import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Suspense } from "react";
import { unstable_cache } from "next/cache";
import HomePageSkeleton from "@/components/HomePageSkeleton";
import HomeClient from "./HomeClient";
import { GEO_COOKIE_NAME, parseGeoCookieValue } from "@/lib/geoCache";
import { getHomePageMetadata } from "@/lib/storePageMetadata";
import { SITE_BRAND_KO } from "@/lib/seoBrand";
import { getRadiusCandidates, getStoreDatasetVersion } from "@/lib/server/storeArtifactReader";
import { readActivityItems } from "@/lib/server/activityFeed";
import type { StoreData } from "@/lib/storeData";
import { DEFAULT_REGION, type LatLng } from "@/lib/types";
import { getDistanceKm } from "@/lib/utils";

export const metadata: Metadata = getHomePageMetadata();

const INITIAL_RADIUS_KM = 2;
const INITIAL_MAX_STORES = 60;

/**
 * Server Component 에서 DEFAULT_REGION(강남) 기준 초기 매장 목록을 미리 직렬화해 client에 내려줌.
 *
 * 변경 전: HTML → JS hydration → 위치권한 → /api/stores fetch (waterfall) — 빈 화면이 길어짐.
 * 변경 후: 첫 페인트 시점에 강남 기준 반경 데이터가 이미 prop 으로 도착 → 위치 권한 응답 전에도
 *          기본 마커/리스트 렌더 가능. 사용자 위치가 생기면 useStores 가 그 시점에 갱신.
 *
 * 빌드 시 생성한 지역 타일만 읽어 초기 판매처를 찾습니다.
 * unstable_cache 로 동일 중심의 정렬·슬라이스 결과를 재사용합니다.
 */
function buildInitialStoresAt(center: LatLng): StoreData[] {
  try {
    const candidates = getRadiusCandidates(
      center.lat,
      center.lng,
      INITIAL_RADIUS_KM
    );
    return candidates
      .map((store) => ({
        ...store,
        distance: getDistanceKm(center.lat, center.lng, store.lat, store.lng)
      }))
      .filter((s) => (s.distance ?? Infinity) <= INITIAL_RADIUS_KM)
      .sort((a, b) => (a.distance ?? 0) - (b.distance ?? 0))
      .slice(0, INITIAL_MAX_STORES);
  } catch {
    return [];
  }
}

const getInitialStoresCached = unstable_cache(
  async (datasetVersion: string) => {
    // Next includes arguments in the persistent cache key, including across deployments.
    void datasetVersion;
    return buildInitialStoresAt(DEFAULT_REGION);
  },
  ["home-initial-stores-v3"],
  { revalidate: 3600 }
);

const getInitialStoresForCenter = unstable_cache(
  async (latKey: string, lngKey: string, datasetVersion: string) => {
    void datasetVersion;
    return buildInitialStoresAt({ lat: Number(latKey), lng: Number(lngKey) });
  },
  ["home-initial-stores-geo-v2"],
  { revalidate: 3600 }
);

function isDefaultRegion(center: LatLng): boolean {
  return (
    Math.abs(center.lat - DEFAULT_REGION.lat) < 1e-4 &&
    Math.abs(center.lng - DEFAULT_REGION.lng) < 1e-4
  );
}

async function resolveInitialCenter(): Promise<LatLng> {
  const fromCookie = parseGeoCookieValue((await cookies()).get(GEO_COOKIE_NAME)?.value);
  return fromCookie ?? DEFAULT_REGION;
}

export default async function HomePage() {
  const center = await resolveInitialCenter();
  const datasetVersion = getStoreDatasetVersion();
  const initialStores = isDefaultRegion(center)
    ? await getInitialStoresCached(datasetVersion)
    : await getInitialStoresForCenter(center.lat.toFixed(3), center.lng.toFixed(3), datasetVersion);
  const initialActivities = await readActivityItems();
  return (
    <>
      <p className="sr-only">
        {SITE_BRAND_KO}에서 종량제 봉투, 불연성마대, PP마대, 건설마대, 폐기물 스티커 판매처를 위치·주소·업체명으로 검색할
        수 있습니다.
      </p>
      <Suspense fallback={<HomePageSkeleton />}>
        <HomeClient
          initialStores={initialStores}
          initialListCenter={center}
          initialActivities={initialActivities}
        />
      </Suspense>
    </>
  );
}
