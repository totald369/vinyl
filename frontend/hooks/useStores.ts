"use client";

/**
 * Store lists use complete API responses cached for 60 seconds.
 * Identical pending requests share one fetch; obsolete consumers ignore the result.
 * The partial SSR list only seeds the UI, so the first full API request is preserved.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { expandProvinceAliasesForSearch } from "@/lib/koreaProvinceAliases";
import { parseSearchTokens, precomputeHangulTokens, textMatchesAllTokens } from "@/lib/searchTokens";
import type { StoreData } from "@/lib/storeData";
import { storeRequestCache, type StoresPayload } from "@/lib/storeRequestCache";
import { perfTimeEnd, perfTimeStart } from "@/lib/perfMarks";
import { DEFAULT_REGION, LatLng } from "@/lib/types";

/** 변경 전 100 → 변경 후 30: 페이지 크기 축소로 페이로드 감소, 무한스크롤로 보충 */
export const SEARCH_PAGE_SIZE = 30;

const LIST_RADIUS_KM = 2;

export type StoreListFilter = "payBag" | "nonBurnable" | "largeSticker";

export type DistrictListScope = {
  addressContains: string;
  sortFrom: LatLng;
  listRadiusKm?: number | null;
};

export type { StoreData };

function toRadians(value: number) {
  return (value * Math.PI) / 180;
}

function haversineKm(from: LatLng, to: LatLng) {
  const earthRadiusKm = 6371;
  const dLat = toRadians(to.lat - from.lat);
  const dLng = toRadians(to.lng - from.lng);
  const lat1 = toRadians(from.lat);
  const lat2 = toRadians(to.lat);

  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return earthRadiusKm * c;
}

function useDebounced<T>(value: T, ms: number): T {
  const [d, setD] = useState(value);
  useEffect(() => {
    if (ms <= 0) {
      setD(value);
      return;
    }
    const t = setTimeout(() => setD(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return ms <= 0 ? value : d;
}

function coordsMatch(a: LatLng, b: LatLng, eps = 1e-5): boolean {
  return Math.abs(a.lat - b.lat) < eps && Math.abs(a.lng - b.lng) < eps;
}

export function useStores(
  userLocation: LatLng | null,
  options?: {
    activeFilter: StoreListFilter;
    listReference?: LatLng | null;
    districtScope?: DistrictListScope | null;
    districtSlug?: string;
    searchQuery?: string;
    /**
     * 서버 prefetch 결과(DEFAULT_REGION·geo 쿠키 기준). 첫 렌더 시 빈 배열 대신 사용해
     * 빈 화면 지속 시간을 줄임. 사용자 위치가 잡히는 즉시 useStores 가 자체 fetch 로 갱신.
     */
    initialStores?: StoreData[];
    /** SSR 과 동일한 반경 검색 중심 — userLocation·exploreAnchor 확정 전 fetch 좌표 정렬 */
    initialListCenter?: LatLng | null;
  }
) {
  const initialStoresProp = options?.initialStores;
  const initialListCenter = options?.initialListCenter ?? null;
  const initialFromServer = useMemo(
    () => (Array.isArray(initialStoresProp) ? initialStoresProp : []),
    [initialStoresProp]
  );
  const [stores, setStores] = useState<StoreData[]>(initialFromServer);
  // SSR can use rounded coordinates. Only trust API distances for their actual request center.
  const [distanceOrigin, setDistanceOrigin] = useState<LatLng | null>(null);
  /** 백그라운드 refetch 시 loading=true 로 마커·리스트를 비우지 않기 위함 */
  const storesCountRef = useRef(initialFromServer.length);
  storesCountRef.current = stores.length;
  const [selectedStore, setSelectedStore] = useState<StoreData | null>(null);
  const [loading, setLoading] = useState(initialFromServer.length === 0);
  const [error, setError] = useState<string | null>(null);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchHasMore, setSearchHasMore] = useState(false);
  const [searchLoadingMore, setSearchLoadingMore] = useState(false);
  const searchFetchGen = useRef(0);
  const moreRequestRef = useRef<{ generation: number; url: string } | null>(null);

  const searchQuery = options?.searchQuery ?? "";
  const debouncedSearch = useDebounced(searchQuery.trim(), 320);

  const districtSlug = options?.districtSlug;
  const districtScope = options?.districtScope;

  const listRef = options?.listReference ?? null;

  const fetchCenter = useMemo((): LatLng => {
    if (districtSlug && districtScope) {
      return districtScope.sortFrom;
    }
    return (
      listRef ??
      userLocation ??
      initialListCenter ?? {
        lat: DEFAULT_REGION.lat,
        lng: DEFAULT_REGION.lng
      }
    );
  }, [
    districtSlug,
    districtScope,
    listRef?.lat,
    listRef?.lng,
    userLocation?.lat,
    userLocation?.lng,
    initialListCenter?.lat,
    initialListCenter?.lng
  ]);

  const isRadiusMode = !districtSlug && !debouncedSearch;
  const debouncedRadiusCenter = useDebounced(fetchCenter, isRadiusMode ? 200 : 0);

  const centerForFetch =
    districtSlug || debouncedSearch ? fetchCenter : debouncedRadiusCenter;

  const { fetchDepsKey, listUrl } = useMemo(() => {
    let fetchDepsKeyInner: string;
    if (districtSlug && districtScope) {
      fetchDepsKeyInner = `district:${districtSlug}:${districtScope.sortFrom.lat}:${districtScope.sortFrom.lng}`;
    } else if (debouncedSearch) {
      const f = options?.activeFilter ?? "payBag";
      fetchDepsKeyInner = `search:${fetchCenter.lat}:${fetchCenter.lng}:q:${debouncedSearch}:f:${f}`;
    } else {
      fetchDepsKeyInner = `home:${centerForFetch.lat}:${centerForFetch.lng}:radius`;
    }

    const params = new URLSearchParams();
    params.set("lat", String(centerForFetch.lat));
    params.set("lng", String(centerForFetch.lng));

    if (districtSlug && districtScope) {
      params.set("district", districtSlug);
    } else if (debouncedSearch) {
      params.set("q", debouncedSearch);
      params.set("offset", "0");
      params.set("limit", String(SEARCH_PAGE_SIZE));
      params.set("filter", options?.activeFilter ?? "payBag");
    } else {
      params.set("radiusKm", String(LIST_RADIUS_KM));
    }
    const listUrlInner = `/api/stores?${params.toString()}`;

    return { fetchDepsKey: fetchDepsKeyInner, listUrl: listUrlInner };
  }, [
    districtSlug,
    districtScope?.sortFrom.lat,
    districtScope?.sortFrom.lng,
    debouncedSearch,
    fetchCenter.lat,
    fetchCenter.lng,
    centerForFetch.lat,
    centerForFetch.lng,
    options?.activeFilter
  ]);

  useEffect(() => {
    let active = true;
    const gen = ++searchFetchGen.current;
    moreRequestRef.current = null;
    setError(null);
    setSearchLoadingMore(false);
    setSearchTotal(0);
    setSearchHasMore(false);

    const perfLabel = `[perf] stores-list:${fetchDepsKey}:${gen}`;
    perfTimeStart(perfLabel);
    let timing = true;
    const finishTiming = () => {
      if (!timing) return;
      timing = false;
      perfTimeEnd(perfLabel);
    };
    const applyPayload = (payload: StoresPayload) => {
      if (!active || gen !== searchFetchGen.current) return;
      storesCountRef.current = payload.stores.length;
      setDistanceOrigin({ lat: centerForFetch.lat, lng: centerForFetch.lng });
      setStores(payload.stores);
      if (debouncedSearch) {
        setSearchTotal(typeof payload.total === "number" ? payload.total : payload.stores.length);
        setSearchHasMore(Boolean(payload.hasMore));
      }
      setLoading(false);
    };

    const cached = storeRequestCache.peek(listUrl);
    if (cached !== undefined) {
      applyPayload(cached);
      finishTiming();
    } else {
      // SSR's initial 60 rows are a partial UI preview, never a complete cache entry.
      // Keep them visible while the first request retrieves the full nearby list.
      setLoading(storesCountRef.current === 0);
      void storeRequestCache.request(listUrl)
        .then((payload) => {
          applyPayload(payload);
        })
        .catch((error: unknown) => {
          if (!active || gen !== searchFetchGen.current) return;
          setError(error instanceof Error ? error.message : "데이터 로드 오류");
          storesCountRef.current = 0;
          setStores([]);
          setSearchTotal(0);
          setSearchHasMore(false);
          setLoading(false);
        })
        .finally(finishTiming);
    }

    return () => {
      active = false;
      // This invalidates both the list and its pagination, without cancelling a shared fetch.
      if (searchFetchGen.current === gen) searchFetchGen.current++;
      if (moreRequestRef.current?.generation === gen) moreRequestRef.current = null;
      finishTiming();
    };
  }, [fetchDepsKey, listUrl, debouncedSearch, centerForFetch.lat, centerForFetch.lng]);

  const loadMoreSearchStores = useCallback(async () => {
    if (districtSlug || !debouncedSearch.trim() || !searchHasMore) return;
    if (searchLoadingMore || moreRequestRef.current !== null) return;

    const gen = searchFetchGen.current;
    const params = new URLSearchParams();
    params.set("lat", String(fetchCenter.lat));
    params.set("lng", String(fetchCenter.lng));
    params.set("q", debouncedSearch);
    params.set("offset", String(stores.length));
    params.set("limit", String(SEARCH_PAGE_SIZE));
    params.set("filter", options?.activeFilter ?? "payBag");
    const url = `/api/stores?${params.toString()}`;
    // Ref locking is synchronous, so two scroll callbacks cannot append the same page twice.
    const request = { generation: gen, url };
    moreRequestRef.current = request;
    setSearchLoadingMore(true);
    const moreLabel = `[perf] stores-search-more:${url}:${gen}`;
    perfTimeStart(moreLabel);

    try {
      const data = await storeRequestCache.request(url);
      if (gen !== searchFetchGen.current || moreRequestRef.current !== request) return;
      setStores((prev) => {
        if (gen !== searchFetchGen.current) return prev;
        const seen = new Set(prev.map((s) => s.id));
        const merged = [...prev];
        for (const store of data.stores) {
          if (!seen.has(store.id)) {
            seen.add(store.id);
            merged.push(store);
          }
        }
        return merged;
      });
      setSearchHasMore(Boolean(data.hasMore));
    } catch {
      if (gen === searchFetchGen.current && moreRequestRef.current === request) {
        setSearchHasMore(false);
      }
    } finally {
      perfTimeEnd(moreLabel);
      // An older request must not release a newer query's pagination lock.
      if (moreRequestRef.current === request) {
        moreRequestRef.current = null;
        if (gen === searchFetchGen.current) setSearchLoadingMore(false);
      }
    }
  }, [
    debouncedSearch,
    districtSlug,
    fetchCenter.lat,
    fetchCenter.lng,
    options?.activeFilter,
    searchHasMore,
    searchLoadingMore,
    stores.length
  ]);

  const sortedStores = useMemo(() => {
    if (!stores.length) return [];

    const referencePoint =
      options?.listReference ??
      userLocation ??
      options?.districtScope?.sortFrom ??
      initialListCenter ??
      DEFAULT_REGION;

    const filter = options?.activeFilter ?? "payBag";
    const ds = options?.districtScope;
    const addrTokens = ds ? parseSearchTokens(ds.addressContains) : [];
    const addrHangulTokens = addrTokens.length ? precomputeHangulTokens(addrTokens) : undefined;
    const maxRadiusKm =
      ds != null
        ? ds.listRadiusKm == null
          ? Number.POSITIVE_INFINITY
          : ds.listRadiusKm
        : LIST_RADIUS_KM;

    /**
     * 서버가 distance를 내려준 경우(반경·검색·구), 기준점이 API 기준점과 같을 때
     * 클라이언트 haversine 재계산 생략 — 메인 스레드 CPU·배터리 절감.
     */
    const canReuseApiDistance =
      distanceOrigin !== null &&
      coordsMatch(referencePoint, distanceOrigin) &&
      stores.every((s) => typeof s.distance === "number");

    return [...stores]
      .map((store) => ({
        ...store,
        distance: canReuseApiDistance
          ? (store.distance as number)
          : haversineKm(referencePoint, { lat: store.lat, lng: store.lng })
      }))
      .filter((store) => {
        if (!addrTokens.length) return true;
        const blob = expandProvinceAliasesForSearch(
          `${store.roadAddress ?? ""} ${store.address ?? ""}`.toLowerCase().replace(/\s+/g, " ").trim()
        );
        return textMatchesAllTokens(blob, addrTokens, addrHangulTokens);
      })
      .filter((store) => {
        if (filter === "nonBurnable") return store.hasSpecialBag;
        if (filter === "largeSticker") return store.hasLargeWasteSticker;
        return store.hasTrashBag;
      })
      .filter((store) => (store.distance ?? Infinity) <= maxRadiusKm)
      .sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0));
  }, [
    options?.activeFilter,
    options?.districtScope,
    options?.listReference,
    stores,
    userLocation,
    initialListCenter,
    distanceOrigin
  ]);

  const defaultCenter = useMemo(
    () => ({ lat: DEFAULT_REGION.lat, lng: DEFAULT_REGION.lng }),
    []
  );

  return {
    stores,
    selectedStore,
    setSelectedStore,
    userLocation,
    sortedStores,
    defaultCenter,
    loading,
    error,
    searchTotal,
    searchHasMore,
    searchLoadingMore,
    loadMoreSearchStores
  };
}
