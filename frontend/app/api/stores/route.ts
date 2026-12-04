/** Store queries load only their build-time tiles/locators; global search streams all tiles when needed. */
import { NextResponse, type NextRequest } from "next/server";

import { getDistrictTrashbagConfig } from "@/lib/districtTrashbagSeo";
import { REGION_LIST_PAGE_SIZE } from "@/lib/regionListConfig";
import {
  parseSearchTokens,
  precomputeHangulTokens,
  textMatchesAllTokens
} from "@/lib/searchTokens";
import {
  getStoreDatasetVersion,
  getStoreById,
  getStoreByShortCode,
  getRadiusCandidates,
  getRegionStores,
  getDistrictStores,
  getSearchEntriesWithinRadius,
  iterateSearchEntries,
  type IndexedStore
} from "@/lib/server/storeArtifactReader";
import {
  checkRateLimit,
  checkReferer,
  checkUserAgent,
  getClientIp
} from "@/lib/server/storesApiSecurity";
import {
  matchesProductFilter,
  parseProductFilterValue,
  toListStore,
  type ProductFilter
} from "@/lib/server/storesApiShape";
import { leafToRegionPath, resolveRegionLeafFromSlugPath } from "@/lib/koreaRegions";
import { isValidShortCode } from "@/lib/shortLink";
import type { StoreData } from "@/lib/storeData";
import { getDistanceKm } from "@/lib/utils";

export const runtime = "nodejs";

const DEFAULT_RADIUS_KM = 2;
const MAX_RADIUS_KM = 2;

/**
 * short/detail: 개인화·민감 가능 → private. 그 외 공개 캐시로 엣지 재사용.
 *
 * 변경 전: s-maxage=60 → 트래픽 낮은 시간대에는 거의 매 요청이 origin 도달.
 * 변경 후: 데이터는 배포 시점에만 갱신되므로 10분 캐시 + 1시간 SWR 로 origin 부하/p95 단축.
 *          (배포 즉시 반영이 필요하면 next deploy 시 자동 무효화되거나 max-age 단축으로 회귀 가능)
 */
const CACHE_PRIVATE = "private, max-age=60, stale-while-revalidate=120";
const CACHE_PUBLIC = "public, s-maxage=600, stale-while-revalidate=3600";

/** region 모드 JSON 직렬화·정렬 결과 재사용 (동일 regionPath·offset·필터·정렬기준) */
const REGION_RESPONSE_LRU_MAX = 96;
const regionResponseLru = new Map<string, unknown>();

function regionLruTouch(key: string, val: unknown) {
  if (regionResponseLru.has(key)) regionResponseLru.delete(key);
  regionResponseLru.set(key, val);
  while (regionResponseLru.size > REGION_RESPONSE_LRU_MAX) {
    const first = regionResponseLru.keys().next().value as string | undefined;
    if (first === undefined) break;
    regionResponseLru.delete(first);
  }
}

function regionLruGet(key: string): unknown | undefined {
  const v = regionResponseLru.get(key);
  if (v === undefined) return undefined;
  regionResponseLru.delete(key);
  regionResponseLru.set(key, v);
  return v;
}

/** Reuse nationwide matches across pagination without retaining the whole dataset. */
const GLOBAL_SEARCH_CACHE_ROWS = 8000;
const GLOBAL_SEARCH_CACHE_ENTRIES = 16;
const globalSearchMatches = new Map<string, StoreData[]>();
let globalSearchCachedRows = 0;

function getGlobalSearchMatches(key: string, load: () => StoreData[]): StoreData[] {
  const existing = globalSearchMatches.get(key);
  if (existing !== undefined) {
    globalSearchMatches.delete(key);
    globalSearchMatches.set(key, existing);
    return existing;
  }
  const stores = load();
  if (stores.length > GLOBAL_SEARCH_CACHE_ROWS) return stores;
  while (globalSearchMatches.size >= GLOBAL_SEARCH_CACHE_ENTRIES ||
      globalSearchCachedRows + stores.length > GLOBAL_SEARCH_CACHE_ROWS) {
    const oldest = globalSearchMatches.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    globalSearchCachedRows -= globalSearchMatches.get(oldest)!.length;
    globalSearchMatches.delete(oldest);
  }
  globalSearchMatches.set(key, stores);
  globalSearchCachedRows += stores.length;
  return stores;
}

/** 검색(q) 매칭 후 거리순으로 잘라 보내는 상한. */
function getSearchLimit(): number {
  const raw = process.env.STORES_SEARCH_LIMIT;
  if (raw != null && raw !== "") {
    const n = Number(raw);
    if (Number.isFinite(n)) {
      return Math.min(100000, Math.max(500, Math.floor(n)));
    }
  }
  return 25000;
}

/** 클라이언트 무한 스크롤 페이지 크기( useStores SEARCH_PAGE_SIZE )와 맞춤 */
const SEARCH_PAGE_DEFAULT = 30;
const SEARCH_PAGE_MAX = 200;

/** 지역 목록 무한 스크롤 페이지 크기 */
const REGION_PAGE_DEFAULT = REGION_LIST_PAGE_SIZE;
const REGION_PAGE_MAX = 120;

function parseRegionOffsetLimit(searchParams: URLSearchParams): { offset: number; limit: number } {
  let offset = Number(searchParams.get("offset"));
  let limit = Number(searchParams.get("limit"));
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  if (!Number.isFinite(limit) || limit < 1) limit = REGION_PAGE_DEFAULT;
  limit = Math.min(Math.max(Math.floor(limit), 1), REGION_PAGE_MAX);
  offset = Math.max(0, Math.floor(offset));
  return { offset, limit };
}

function parseSearchOffsetLimit(searchParams: URLSearchParams): { offset: number; limit: number } {
  let offset = Number(searchParams.get("offset"));
  let limit = Number(searchParams.get("limit"));
  if (!Number.isFinite(offset) || offset < 0) offset = 0;
  if (!Number.isFinite(limit) || limit < 1) limit = SEARCH_PAGE_DEFAULT;
  limit = Math.min(Math.max(Math.floor(limit), 1), SEARCH_PAGE_MAX);
  offset = Math.max(0, Math.floor(offset));
  return { offset, limit };
}

function parseProductFilter(searchParams: URLSearchParams): ProductFilter {
  return parseProductFilterValue(searchParams.get("filter"));
}

/** 디테일 응답은 list 와 동일 shape — 별도 augment fetch 가 사라졌지만 short/id 직접 조회는 유지. */
function toDetailStore(s: StoreData, distanceKm?: number) {
  return toListStore(s, distanceKm);
}

function jsonCached(data: unknown, visibility: "private" | "public") {
  return NextResponse.json(data, {
    headers: {
      "Cache-Control": visibility === "public" ? CACHE_PUBLIC : CACHE_PRIVATE
    }
  });
}

function parseLatLng(searchParams: URLSearchParams): { lat: number; lng: number } | null {
  const lat = Number(searchParams.get("lat"));
  const lng = Number(searchParams.get("lng"));
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;
  return { lat, lng };
}

export async function GET(request: NextRequest) {
  const ua = checkUserAgent(request);
  if (!ua.ok) {
    return NextResponse.json({ error: "forbidden" }, { status: 403 });
  }

  const host = request.headers.get("host") ?? "";
  const isLocalDev =
    process.env.NODE_ENV === "development" &&
    (host.startsWith("localhost") || host.startsWith("127.0.0.1"));

  if (!isLocalDev) {
    const ref = checkReferer(request);
    if (!ref.ok) {
      return NextResponse.json({ error: "forbidden" }, { status: 403 });
    }
  }

  const ip = getClientIp(request);
  if (!isLocalDev) {
    const rl = checkRateLimit(ip);
    if (!rl.ok) {
      return NextResponse.json({ error: "rate_limited" }, { status: 429 });
    }
  }

  try {
    return getStoresResponse(new URL(request.url).searchParams);
  } catch (error) {
    console.error("[stores] Failed to load store data", error);
    return NextResponse.json({ error: "server_error" }, { status: 500 });
  }
}

function getStoresResponse(searchParams: URLSearchParams) {
  const districtSlug = searchParams.get("district")?.trim() ?? "";
  const qRaw = searchParams.get("q")?.trim() ?? "";
  const shortParamEarly = searchParams.get("short")?.trim() ?? "";

  /** Short links read only one lookup bucket and its store tile. */
  if (isValidShortCode(shortParamEarly)) {
    const store = getStoreByShortCode(shortParamEarly);
    if (!store) {
      return jsonCached({ mode: "short", stores: [] }, "private");
    }
    const originForDist = parseLatLng(searchParams);
    const d =
      originForDist != null
        ? getDistanceKm(originForDist.lat, originForDist.lng, store.lat, store.lng)
        : undefined;
    return jsonCached(
      {
        mode: "short",
        stores: [{ ...toDetailStore(store, d), shortCode: shortParamEarly }]
      },
      "private"
    );
  }

  const regionPathEncoded = searchParams.get("regionPath")?.trim() ?? "";
  if (regionPathEncoded) {
    const segments = regionPathEncoded
      .split("/")
      .map((s) => decodeURIComponent(s.trim()))
      .filter(Boolean);
    const leaf = resolveRegionLeafFromSlugPath(segments);
    if (!leaf) {
      return NextResponse.json({ error: "invalid_region" }, { status: 400 });
    }
    const productFilter = parseProductFilter(searchParams);
    const { offset, limit } = parseRegionOffsetLimit(searchParams);
    const regionPathKey = leafToRegionPath(leaf);
    const originOpt = parseLatLng(searchParams);
    const lruKey = [
      getStoreDatasetVersion(),
      regionPathKey,
      productFilter,
      String(offset),
      String(limit),
      originOpt ? `${originOpt.lat},${originOpt.lng}` : ""
    ].join("\x1e");
    const lruHit = regionLruGet(lruKey);
    if (lruHit != null) {
      return jsonCached(lruHit, "public");
    }

    const pathBucket = getRegionStores(regionPathKey, leaf.needles);
    const candidates: StoreData[] = [];
    for (const s of pathBucket) {
      if (!matchesProductFilter(s, productFilter)) continue;
      candidates.push(s);
    }

    type SortRow = { store: StoreData; d: number };
    let sorted: SortRow[];
    if (originOpt != null) {
      sorted = candidates.map((store) => ({
        store,
        d: getDistanceKm(originOpt.lat, originOpt.lng, store.lat, store.lng)
      }));
      sorted.sort((a, b) => a.d - b.d);
    } else {
      sorted = candidates
        .map((store) => ({ store, d: NaN }))
        .sort((a, b) =>
          (a.store.name ?? "").localeCompare(b.store.name ?? "", "ko", {
            sensitivity: "base"
          })
        );
    }

    const total = sorted.length;
    const pageSlice = sorted.slice(offset, offset + limit);
    const hasMore = offset + pageSlice.length < total;

    const regionPayload = {
      mode: "region",
      total,
      offset,
      limit,
      hasMore,
      headingLabelKo: leaf.headingLabelKo,
      province: leaf.shortNameKo,
      city:
        leaf.cityNameKo ??
        (!leaf.citySlug && leaf.districtNameKo ? leaf.districtNameKo : ""),
      district: leaf.citySlug ? (leaf.districtNameKo ?? "") : "",
      stores: pageSlice.map(({ store, d }) =>
        toListStore(store, Number.isFinite(d) ? d : undefined)
      )
    };
    regionLruTouch(lruKey, regionPayload);
    return jsonCached(regionPayload, "public");
  }

  const origin = parseLatLng(searchParams);
  if (!origin) {
    return NextResponse.json(
      { error: "invalid_params", message: "lat, lng 가 필요합니다." },
      { status: 400 }
    );
  }

  if (districtSlug) {
    const cfg = getDistrictTrashbagConfig(districtSlug);
    if (!cfg) {
      return NextResponse.json({ error: "invalid_district" }, { status: 400 });
    }
    const filtered = getDistrictStores(cfg.addressKeyword);
    const withDist = filtered.map((s) => ({
      store: s,
      d: getDistanceKm(origin.lat, origin.lng, s.lat, s.lng)
    }));
    withDist.sort((a, b) => a.d - b.d);
    return jsonCached({
      mode: "district",
      stores: withDist.map(({ store, d }) => toListStore(store, d))
    }, "public");
  }

  const detailId = searchParams.get("id")?.trim() ?? "";
  if (detailId) {
    const store = getStoreById(detailId);
    if (!store) {
      return NextResponse.json({ error: "not_found" }, { status: 404 });
    }
    const d = getDistanceKm(origin.lat, origin.lng, store.lat, store.lng);
    return jsonCached({ mode: "detail", store: toDetailStore(store, d) }, "private");
  }

  if (qRaw) {
    const tokens = parseSearchTokens(qRaw);
    if (!tokens.length) {
      return jsonCached(
        {
          mode: "search",
          total: 0,
          offset: 0,
          limit: SEARCH_PAGE_DEFAULT,
          hasMore: false,
          stores: []
        },
        "public"
      );
    }
    const productFilter = parseProductFilter(searchParams);
    const { offset: rawOffset, limit } = parseSearchOffsetLimit(searchParams);
    const maxServe = getSearchLimit();

    /**
     * 변경 전: 99k 전체를 매 검색마다 선형 스캔.
     * 변경 후: 1) 토큰 한글 변환 1회 메모이제이션, 2) 사용자 좌표 주변 반경 후보로 사전 필터,
     *          3) 후보가 너무 적으면 전역 스캔 폴백 (예: "전주" in 서울 origin) — 정확성 유지.
     * 측정: 후보 매장 수, 매칭/정렬 self time, p95 응답 시간.
     */
    const hangulTokens = precomputeHangulTokens(tokens);

    const runMatch = (pool: Iterable<IndexedStore>): StoreData[] => {
      const matches: IndexedStore[] = [];
      for (const entry of pool) {
        if (!matchesProductFilter(entry.store, productFilter)) continue;
        if (!textMatchesAllTokens(entry.searchBlobLower, tokens, hangulTokens)) continue;
        matches.push(entry);
      }
      // Global fallback streams each tile once; restore the old byId insertion order
      // for stable distance-sort ties without retaining every nationwide store.
      matches.sort((a, b) =>
        (a.canonicalOrdinal >= 0 ? a.canonicalOrdinal : a.ordinal) -
        (b.canonicalOrdinal >= 0 ? b.canonicalOrdinal : b.ordinal)
      );
      return matches.map((entry) => entry.store);
    };

    const FAST_RADIUS_KM = 30;
    /**
     * 사용자 좌표 주변에서 한 페이지(30개)를 못 채우면 전역 스캔으로 폴백.
     * 예) 사용자는 서울에 있고 "전주" 검색 — 주변에 매칭이 거의 없으면 전라북도 매장으로 채움.
     */
    const FALLBACK_THRESHOLD = SEARCH_PAGE_DEFAULT;

    let candidates = runMatch(
      getSearchEntriesWithinRadius(origin.lat, origin.lng, FAST_RADIUS_KM)
    );

    if (candidates.length < FALLBACK_THRESHOLD) {
      const globalKey = JSON.stringify([getStoreDatasetVersion(), productFilter, tokens]);
      candidates = getGlobalSearchMatches(globalKey, () => runMatch(iterateSearchEntries()));
    }

    const withDist = candidates.map((s) => ({
      store: s,
      d: getDistanceKm(origin.lat, origin.lng, s.lat, s.lng)
    }));
    withDist.sort((a, b) => a.d - b.d);

    const total = withDist.length;
    const capped = withDist.slice(0, maxServe);
    const offset = Math.min(rawOffset, capped.length);
    const page = capped.slice(offset, offset + limit);
    const hasMore = offset + page.length < capped.length;

    return jsonCached({
      mode: "search",
      total,
      offset,
      limit,
      hasMore,
      stores: page.map(({ store, d }) => toListStore(store, d))
    }, "public");
  }

  let radiusKm = Number(searchParams.get("radiusKm"));
  if (!Number.isFinite(radiusKm)) radiusKm = DEFAULT_RADIUS_KM;
  radiusKm = Math.min(Math.max(radiusKm, 0.1), MAX_RADIUS_KM);

  /** Load every grid cell intersecting the radius, then apply exact distance filtering. */
  const candidates = getRadiusCandidates(origin.lat, origin.lng, radiusKm);
  const inRadius = candidates
    .map((s) => ({
      store: s,
      d: getDistanceKm(origin.lat, origin.lng, s.lat, s.lng)
    }))
    .filter(({ d }) => d <= radiusKm)
    .sort((a, b) => a.d - b.d);

  return jsonCached({
    mode: "radius",
    radiusKm,
    stores: inRadius.map(({ store, d }) => toListStore(store, d))
  }, "public");
}
