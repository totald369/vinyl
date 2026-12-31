"use client";

/**
 * 검색 반경의 기준점과 사용자가 직접 이동한 지도 중심을 분리한다.
 */
import { useState } from "react";
import type { LatLng } from "@/lib/types";

export function useMapCenterController() {
  const [exploreAnchor, setExploreAnchor] = useState<LatLng | null>(null);
  const [mapCenterOverride, setMapCenterOverride] = useState<LatLng | null>(null);

  return {
    exploreAnchor,
    setExploreAnchor,
    mapCenterOverride,
    setMapCenterOverride
  };
}
