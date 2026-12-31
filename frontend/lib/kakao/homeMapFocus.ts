import type { LatLng } from "@/lib/types";

// At level 2 a phone shows roughly one block on either side. Allow one
// extra step when the location dot would otherwise fall outside the map.
export function getHomeMapLevel(distanceKm?: number): number {
  return distanceKm != null && distanceKm > 0.1 ? 3 : 2;
}

/**
 * The collapsed list covers the bottom 40% of the map. Place the nearest
 * marker between the search controls and the list, using the actual tile span.
 * Leave room for the location dot without pushing the store towards an edge.
 */
export function getHomeFocusCenter(
  store: LatLng,
  location: LatLng | null,
  span: LatLng
): LatLng {
  const clamp = (n: number, max: number) => Math.max(-max, Math.min(n, max));
  const dy = location ? clamp((location.lat - store.lat) / 2, span.lat * 0.08) : 0;
  const dx = location ? clamp((location.lng - store.lng) / 2, span.lng * 0.16) : 0;
  return { lat: store.lat - span.lat * 0.13 + dy, lng: store.lng + dx };
}
