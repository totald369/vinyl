import "server-only";

import fs from "node:fs";
import path from "node:path";
import type { StoreData } from "@/lib/storeData";
import { isValidShortCode } from "@/lib/shortLink";
import {
  STORE_ARTIFACT_VERSION,
  STORE_GRID_STEP,
  STORE_TILE_STEP,
  matchesStoreAddressNeedles,
  normalizeStoreSearchBlobs,
  storeCellIntersectsBounds,
  storeGridKey,
  storeLocatorBucket,
  storeRadiusBounds,
  type IndexedStore,
  type StoreArtifactManifest,
  type StoreLocatorFile,
  type StoreReference,
  type StoreReferenceGroups,
  type StoreTile
} from "@/lib/storeArtifacts";

export type { IndexedStore } from "@/lib/storeArtifacts";

/** Byte budgets refer to JSON bytes; unlike an unbounded Map, memory stays bounded as users pan. */
class JsonLru<T> {
  private values = new Map<string, { value: T; bytes: number }>();
  private bytes = 0;
  constructor(private maxBytes: number) {}

  read(file: string): T {
    const existing = this.values.get(file);
    if (existing) {
      this.values.delete(file);
      this.values.set(file, existing);
      return existing.value;
    }
    const raw = fs.readFileSync(file, "utf8");
    const value = JSON.parse(raw) as T;
    const bytes = Buffer.byteLength(raw);
    if (bytes <= this.maxBytes) {
      while (this.bytes + bytes > this.maxBytes) {
        const oldest = this.values.keys().next().value as string | undefined;
        if (oldest === undefined) break;
        this.bytes -= this.values.get(oldest)!.bytes;
        this.values.delete(oldest);
      }
      this.values.set(file, { value, bytes });
      this.bytes += bytes;
    }
    return value;
  }
}

type ArtifactContext = {
  root: string;
  stamp: string;
  manifest: StoreArtifactManifest;
  tiles: JsonLru<StoreTile>;
  locators: JsonLru<StoreLocatorFile>;
  references: JsonLru<StoreReferenceGroups>;
};
let cachedContext: ArtifactContext | undefined;
let fallbackEntries: IndexedStore[] | undefined;

function artifactContext(): ArtifactContext | null {
  const root = path.resolve(process.env.STORE_INDEX_DIR ?? path.join(process.cwd(), "data", "store-index"));
  const manifestPath = path.join(root, "manifest.json");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(manifestPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && process.env.NODE_ENV !== "production") {
      return null;
    }
    throw new Error("Store index is missing. Run scripts/build-store-artifacts.ts or the normal build.", { cause: error });
  }
  const stamp = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  if (cachedContext?.root === root && cachedContext.stamp === stamp) return cachedContext;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as StoreArtifactManifest;
  if (manifest.version !== STORE_ARTIFACT_VERSION || manifest.gridStep !== STORE_GRID_STEP ||
      manifest.tileStep !== STORE_TILE_STEP || !manifest.tiles || !manifest.idLocators || !manifest.shortLocators ||
      !manifest.regions || !manifest.districts) {
    throw new Error("Unsupported or corrupt store index manifest; rebuild store artifacts.");
  }
  cachedContext = {
    root, stamp, manifest,
    tiles: new JsonLru<StoreTile>(16 * 1024 * 1024),
    locators: new JsonLru<StoreLocatorFile>(2 * 1024 * 1024),
    references: new JsonLru<StoreReferenceGroups>(1024 * 1024)
  };
  return cachedContext;
}

/** Cache identity changes atomically with a rebuilt dataset. */
export function getStoreDatasetVersion(): string {
  return artifactContext()?.manifest.buildId ?? "development-merged-fallback";
}

function artifactPath(context: ArtifactContext, relative: string): string {
  const full = path.resolve(context.root, relative);
  if (!full.startsWith(`${context.root}${path.sep}`)) throw new Error("Invalid store artifact path");
  return full;
}

function loadTile(context: ArtifactContext, key: string): StoreTile {
  const metadata = context.manifest.tiles[key];
  if (!metadata) throw new Error(`Store index references an unknown tile: ${key}`);
  const tile = context.tiles.read(artifactPath(context, metadata.file));
  if (tile.version !== STORE_ARTIFACT_VERSION || !Array.isArray(tile.entries) || !tile.grid) {
    throw new Error(`Corrupt store tile: ${key}`);
  }
  return tile;
}

function resolveReference(context: ArtifactContext, ref: StoreReference): StoreData {
  const entry = loadTile(context, ref[0]).entries[ref[1]];
  if (!entry) throw new Error("Store index references a missing row");
  return entry.store;
}

function legacyEntries(): IndexedStore[] {
  // Next replaces NODE_ENV at build time, removing this entire development-only dependency.
  // A top-level import would trace the legacy nationwide datasets into every production lookup route.
  if (process.env.NODE_ENV !== "production") {
    if (fallbackEntries) return fallbackEntries;
    // Keep this synchronous fallback out of production dependency tracing.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { getMergedStores } = require("@/lib/server/storeDataset") as typeof import("@/lib/server/storeDataset");
    const stores = getMergedStores();
    const first = new Map<string, number>();
    const last = new Map<string, number>();
    stores.forEach((store, ordinal) => {
      if (!first.has(store.id)) first.set(store.id, ordinal);
      last.set(store.id, ordinal);
    });
    fallbackEntries = stores.map((store, ordinal) => ({
      store, ordinal,
      canonicalOrdinal: last.get(store.id) === ordinal ? first.get(store.id)! : -1,
      ...normalizeStoreSearchBlobs(stores[last.get(store.id)!]!)
    }));
    return fallbackEntries;
  }
  throw new Error("Production store lookups require generated store artifacts.");
}

export function getStoreById(id: string): StoreData | undefined {
  const key = id?.trim() ?? "";
  if (!key) return undefined;
  const context = artifactContext();
  if (!context) return legacyEntries().find((entry) => entry.canonicalOrdinal >= 0 && entry.store.id === key)?.store;
  const file = context.manifest.idLocators[storeLocatorBucket(key)];
  if (!file) return undefined;
  const bucket = context.locators.read(artifactPath(context, file));
  const ref = Object.prototype.hasOwnProperty.call(bucket, key) ? bucket[key] : undefined;
  return ref ? resolveReference(context, ref) : undefined;
}

export function getStoreByShortCode(shortCode: string): StoreData | undefined {
  const key = shortCode?.trim() ?? "";
  if (!isValidShortCode(key)) return undefined;
  const context = artifactContext();
  if (!context) return legacyEntries().find((entry) => entry.store.shortCode?.trim() === key)?.store;
  const file = context.manifest.shortLocators[storeLocatorBucket(key)];
  if (!file) return undefined;
  const bucket = context.locators.read(artifactPath(context, file));
  const ref = Object.prototype.hasOwnProperty.call(bucket, key) ? bucket[key] : undefined;
  return ref ? resolveReference(context, ref) : undefined;
}

/** Bounded by occupied tiles/cells, including date-line crossing and polar searches. */
export function getSearchEntriesWithinRadius(lat: number, lng: number, radiusKm: number): IndexedStore[] {
  const bounds = storeRadiusBounds(lat, lng, radiusKm);
  const context = artifactContext();
  const candidates: IndexedStore[] = [];
  if (!context) {
    for (const entry of legacyEntries()) {
      if (storeCellIntersectsBounds(storeGridKey(entry.store.lat, entry.store.lng), STORE_GRID_STEP, bounds)) {
        candidates.push(entry);
      }
    }
  } else {
    for (const tileKey of Object.keys(context.manifest.tiles)) {
      if (!storeCellIntersectsBounds(tileKey, STORE_TILE_STEP, bounds)) continue;
      const tile = loadTile(context, tileKey);
      for (const [gridKey, positions] of Object.entries(tile.grid)) {
        if (!storeCellIntersectsBounds(gridKey, STORE_GRID_STEP, bounds)) continue;
        for (const position of positions) candidates.push(tile.entries[position]!);
      }
    }
  }
  // Stable order is independent of tile file iteration and build enumeration order.
  candidates.sort((a, b) => a.ordinal - b.ordinal);
  const seen = new Set<string>();
  return candidates.filter((entry) => {
    if (seen.has(entry.store.id)) return false;
    seen.add(entry.store.id);
    return true;
  });
}

/** Grid candidates only. The caller must apply its exact distance test. */
export function getRadiusCandidates(lat: number, lng: number, radiusKm: number): StoreData[] {
  return getSearchEntriesWithinRadius(lat, lng, radiusKm).map((entry) => entry.store);
}

function readReferenceGroups(context: ArtifactContext, file: string): StoreData[] {
  const groups = context.references.read(artifactPath(context, file));
  const entries: IndexedStore[] = [];
  for (const [tileKey, positions] of Object.entries(groups)) {
    const tile = loadTile(context, tileKey);
    for (const position of positions) {
      const entry = tile.entries[position];
      if (!entry) throw new Error("Region store index references a missing row");
      entries.push(entry);
    }
  }
  entries.sort((a, b) => a.canonicalOrdinal - b.canonicalOrdinal);
  return entries.map((entry) => entry.store);
}

export function getRegionStores(pathKey: string, needles: readonly string[]): StoreData[] {
  const context = artifactContext();
  const region = context && Object.prototype.hasOwnProperty.call(context.manifest.regions, pathKey)
    ? context.manifest.regions[pathKey] : undefined;
  if (context && region && region.needles.length === needles.length &&
      region.needles.every((needle, index) => needle === needles[index])) {
    return readReferenceGroups(context, region.file);
  }
  // Unknown/new development region definitions still use the exact original matching rule.
  const out: IndexedStore[] = [];
  for (const entry of iterateSearchEntries()) {
    if (matchesStoreAddressNeedles(entry.addressBlobLower, needles)) out.push(entry);
  }
  out.sort((a, b) => a.canonicalOrdinal - b.canonicalOrdinal);
  return out.map((entry) => entry.store);
}

export function getDistrictStores(keyword: string): StoreData[] {
  const key = keyword.trim().toLowerCase();
  if (!key) return [];
  const context = artifactContext();
  const file = context && Object.prototype.hasOwnProperty.call(context.manifest.districts, key)
    ? context.manifest.districts[key] : undefined;
  if (context && file) return readReferenceGroups(context, file);
  const out: IndexedStore[] = [];
  for (const entry of iterateSearchEntries()) {
    if (entry.addressBlobLower.includes(key)) out.push(entry);
  }
  out.sort((a, b) => a.canonicalOrdinal - b.canonicalOrdinal);
  return out.map((entry) => entry.store);
}

/**
 * Global text fallback streams each occupied tile once, without a nationwide Map.
 * Consumers needing old byId insertion order sort the matched subset by canonicalOrdinal.
 */
export function* iterateSearchEntries(): IterableIterator<IndexedStore> {
  const context = artifactContext();
  if (!context) {
    const entries = legacyEntries().filter((entry) => entry.canonicalOrdinal >= 0);
    entries.sort((a, b) => a.canonicalOrdinal - b.canonicalOrdinal);
    yield* entries;
    return;
  }
  for (const tileKey of Object.keys(context.manifest.tiles)) {
    const tile = loadTile(context, tileKey);
    for (const entry of tile.entries) if (entry.canonicalOrdinal >= 0) yield entry;
  }
}
