/** Shared on-disk format. Keep filesystem and server-only imports out of this module. */
import type { StoreData } from "./storeData";
import { expandProvinceAliasesForSearch } from "./koreaProvinceAliases";

/** Increment when serialization or normalization semantics change, even if input rows do not. */
export const STORE_ARTIFACT_VERSION = 1;
export const STORE_TILE_STEP = 0.1;
export const STORE_GRID_STEP = 0.01;
export const STORE_LOCATOR_BUCKETS = 256;
export const STORE_EARTH_RADIUS_KM = 6371;

export type IndexedStore = {
  store: StoreData;
  searchBlobLower: string;
  addressBlobLower: string;
  /** Position in the original merged array, including duplicate IDs. */
  ordinal: number;
  /** First insertion order in the old byId Map; -1 for superseded ID rows. */
  canonicalOrdinal: number;
};

export type StoreReference = [tileKey: string, position: number];
export type StoreReferenceGroups = Record<string, number[]>;
export type StoreLocatorFile = Record<string, StoreReference>;
export type StoreTile = {
  version: number;
  entries: IndexedStore[];
  grid: Record<string, number[]>;
};
export type StoreArtifactManifest = {
  version: number;
  buildId: string;
  source: { sha256: string; bytes: number };
  tileStep: number;
  gridStep: number;
  rowCount: number;
  uniqueIdCount: number;
  tiles: Record<string, { file: string; rows: number; bytes: number }>;
  idLocators: Record<string, string>;
  shortLocators: Record<string, string>;
  regions: Record<string, { file: string; needles: string[] }>;
  districts: Record<string, string>;
};

export function storeGridKey(lat: number, lng: number, step = STORE_GRID_STEP): string {
  return `${Math.floor(lat / step)},${Math.floor(lng / step)}`;
}

/** Bucketing only: exact keys in the locator file still resolve hash collisions. */
export function storeLocatorBucket(key: string): string {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return ((hash >>> 0) % STORE_LOCATOR_BUCKETS).toString(16).padStart(2, "0");
}

export function normalizeStoreSearchBlobs(store: StoreData): {
  searchBlobLower: string;
  addressBlobLower: string;
} {
  const road = (store.roadAddress ?? "").trim();
  const addr = (store.address ?? "").trim();
  const name = (store.name ?? "").trim();
  const normalize = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
  return {
    searchBlobLower: expandProvinceAliasesForSearch(normalize(`${name} ${road} ${addr}`)),
    addressBlobLower: expandProvinceAliasesForSearch(normalize(`${road} ${addr}`))
  };
}

export function matchesStoreAddressNeedles(blob: string, needles: readonly string[]): boolean {
  return needles.every((needle) => blob.includes(needle.trim().toLowerCase()));
}

export type StoreRadiusBounds = {
  minLat: number;
  maxLat: number;
  /** One interval normally, two when the bounding box crosses the date line. */
  longitudeRanges: [number, number][];
};

/** Conservative spherical bounds; the caller applies the exact haversine distance. */
export function storeRadiusBounds(lat: number, lng: number, radiusKm: number): StoreRadiusBounds {
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || !Number.isFinite(radiusKm) ||
      lat < -90 || lat > 90 || lng < -180 || lng > 180 || radiusKm < 0) {
    throw new RangeError("Invalid store radius coordinates or distance");
  }
  const radians = Math.PI / 180;
  const angular = Math.min(Math.PI, radiusKm / STORE_EARTH_RADIUS_KM);
  const phi = lat * radians;
  const minPhi = Math.max(-Math.PI / 2, phi - angular);
  const maxPhi = Math.min(Math.PI / 2, phi + angular);
  const minLat = minPhi / radians;
  const maxLat = maxPhi / radians;
  if (minPhi <= -Math.PI / 2 || maxPhi >= Math.PI / 2) {
    return { minLat, maxLat, longitudeRanges: [[-180, 180]] };
  }
  // Padding prevents a rounding error from excluding a cell touching the circle.
  const deltaLng = Math.asin(Math.min(1, Math.sin(angular) / Math.cos(phi))) / radians + 1e-10;
  const west = lng - deltaLng;
  const east = lng + deltaLng;
  const longitudeRanges: [number, number][] = west < -180
    ? [[west + 360, 180], [-180, east]]
    : east > 180
      ? [[west, 180], [-180, east - 360]]
      : [[west, east]];
  return { minLat: minLat - 1e-10, maxLat: maxLat + 1e-10, longitudeRanges };
}

/** Cell-vs-bounds check avoids enumerating millions of empty cells near the poles. */
export function storeCellIntersectsBounds(key: string, step: number, bounds: StoreRadiusBounds): boolean {
  const [latCell, lngCell] = key.split(",").map(Number);
  const south = latCell * step;
  const north = (latCell + 1) * step;
  if (north < bounds.minLat || south > bounds.maxLat) return false;
  const west = lngCell * step;
  const east = (lngCell + 1) * step;
  return bounds.longitudeRanges.some(([min, max]) => east >= min && west <= max);
}
