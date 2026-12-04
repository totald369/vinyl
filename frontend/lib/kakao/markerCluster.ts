import type { KakaoMap, KakaoMarker } from "@/lib/kakao";

export type MarkerClustererLike = {
  clear: () => void;
  addMarkers: (markers: KakaoMarker[], nodraw?: boolean) => void;
  setMap: (map: KakaoMap | null) => void;
  redraw?: () => void;
};

export const CLUSTER_MIN_MARKERS = 2;
/** Kakao levels increase when zooming out; initial level 5 remains individual. */
export const MAP_CLUSTER_MIN_LEVEL = 7;

type ClustererCtor = new (opts: Record<string, unknown>) => MarkerClustererLike;

export function getMarkerClustererCtor(): ClustererCtor | null {
  if (typeof window === "undefined" || !window.kakao?.maps) return null;
  return (
    window.kakao.maps as typeof window.kakao.maps & {
      MarkerClusterer?: ClustererCtor;
    }
  ).MarkerClusterer ?? null;
}

type SyncOptions = {
  minLevel?: number;
  gridSize?: number;
};

/**
 * minLevel 이상에서 가까운 마커를 묶고, 확대하면 SDK가 개별 마커로 복원한다.
 * clusterer 라이브러리 미로드 시 개별 Marker.setMap(map) 폴백.
 */
export function syncMarkersWithClusterer(
  map: KakaoMap,
  clustererRef: { current: MarkerClustererLike | null },
  markers: KakaoMarker[],
  useCluster: boolean,
  options: SyncOptions = {}
): void {
  const minLevel = options.minLevel ?? MAP_CLUSTER_MIN_LEVEL;
  const gridSize = options.gridSize ?? 50;

  if (!useCluster || markers.length < CLUSTER_MIN_MARKERS) {
    clustererRef.current?.clear?.();
    clustererRef.current?.setMap?.(null);
    for (const marker of markers) {
      marker.setMap(map);
    }
    return;
  }

  const ClustererCtor = getMarkerClustererCtor();
  if (!ClustererCtor) {
    clustererRef.current?.clear?.();
    clustererRef.current?.setMap?.(null);
    for (const marker of markers) {
      marker.setMap(map);
    }
    return;
  }

  for (const marker of markers) {
    marker.setMap(null);
  }

  if (!clustererRef.current) {
    clustererRef.current = new ClustererCtor({
      map,
      averageCenter: true,
      minLevel,
      gridSize,
      disableClickZoom: false,
      styles: [{
        width: "44px",
        height: "44px",
        background: "#2D74FF",
        border: "2px solid #fff",
        borderRadius: "50%",
        boxSizing: "border-box",
        color: "#fff",
        textAlign: "center",
        lineHeight: "40px",
        fontSize: "14px",
        fontWeight: "700",
        boxShadow: "0 2px 6px rgba(0,0,0,0.2)"
      }],
      minClusterSize: 2,
      markers: []
    });
  }

  clustererRef.current.clear?.();
  clustererRef.current.setMap?.(map);
  clustererRef.current.addMarkers?.(markers, true);
  clustererRef.current.redraw?.();
}
