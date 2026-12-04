import { leafToRegionPath, type ResolvedRegionLeaf } from "@/lib/koreaRegions";
import type { StoreData } from "@/lib/storeData";
import { getRegionStores, getDistrictStores } from "@/lib/server/storeArtifactReader";

/** 지역 leaf에 속한 판매처 전체 (SEO 집계용) */
export function getStoresForRegionLeaf(leaf: ResolvedRegionLeaf): StoreData[] {
  try {
    return getRegionStores(leafToRegionPath(leaf), leaf.needles);
  } catch {
    return [];
  }
}

/** 주소 키워드(예: 강남구)로 판매처 필터 — district trashbag SEO용 */
export function getStoresForDistrictKeyword(keyword: string): StoreData[] {
  const kw = keyword.trim().toLowerCase();
  if (!kw) return [];
  try {
    return getDistrictStores(kw);
  } catch {
    return [];
  }
}
