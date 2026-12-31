import type { LatLng } from "@/lib/types";

// Keep a tight view in dense areas. Leave more room for the GPS dot when stores are sparse.
export function getHomeMapLevel(distanceKm?: number): number {
  if (distanceKm == null || distanceKm <= 0.1) return 2;
  return distanceKm <= 0.22 ? 3 : 4;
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
