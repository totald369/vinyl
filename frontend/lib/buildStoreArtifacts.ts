/** Build-time writer; never import this Node module from browser code. */
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

import { DISTRICT_TRASHBAG_PAGES } from "./districtTrashbagSeo";
import { enumerateRegionIndexEntries } from "./koreaRegions";
import { isValidShortCode } from "./shortLink";
import type { StoreData } from "./storeData";
import {
  STORE_ARTIFACT_VERSION,
  STORE_GRID_STEP,
  STORE_TILE_STEP,
  matchesStoreAddressNeedles,
  normalizeStoreSearchBlobs,
  storeGridKey,
  storeLocatorBucket,
  type IndexedStore,
  type StoreArtifactManifest,
  type StoreLocatorFile,
  type StoreReference,
  type StoreReferenceGroups,
  type StoreTile
} from "./storeArtifacts";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

function writeJson(file: string, value: unknown): number {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = JSON.stringify(value);
  fs.writeFileSync(file, data, "utf8");
  return Buffer.byteLength(data);
}

export function buildStoreArtifacts(
  stores: StoreData[],
  outputRoot = path.join(process.cwd(), "data", "store-index")
): StoreArtifactManifest {
  const sourceJson = JSON.stringify(stores);
  const sourceHash = hash(sourceJson);
  const sourceBytes = Buffer.byteLength(sourceJson);
  const regionDefinitions = enumerateRegionIndexEntries();
  const districtKeywords = DISTRICT_TRASHBAG_PAGES.map((district) => district.addressKeyword.trim().toLowerCase());
  // Keep completed generations available to requests still using the old manifest.
  const buildId = hash(JSON.stringify([STORE_ARTIFACT_VERSION, STORE_TILE_STEP, STORE_GRID_STEP,
    sourceHash, regionDefinitions, districtKeywords])).slice(0, 20);
  const generation = `generations/${buildId}`;
  const staging = path.join(outputRoot, `.building-${process.pid}-${Date.now()}`);

  const manifest: StoreArtifactManifest = {
    version: STORE_ARTIFACT_VERSION,
    buildId,
    source: { sha256: sourceHash, bytes: sourceBytes },
    tileStep: STORE_TILE_STEP,
    gridStep: STORE_GRID_STEP,
    rowCount: stores.length,
    uniqueIdCount: 0,
    tiles: emptyRecord(),
    idLocators: emptyRecord(),
    shortLocators: emptyRecord(),
    regions: emptyRecord(),
    districts: emptyRecord()
  };
  const firstOrdinalById = new Map<string, number>();
  const lastOrdinalById = new Map<string, number>();
  stores.forEach((store, ordinal) => {
    if (typeof store.id !== "string" || !store.id || !Number.isFinite(store.lat) || !Number.isFinite(store.lng) ||
        store.lat < -90 || store.lat > 90 || store.lng < -180 || store.lng > 180) {
      throw new Error(`Invalid store row at position ${ordinal}`);
    }
    if (!firstOrdinalById.has(store.id)) firstOrdinalById.set(store.id, ordinal);
    lastOrdinalById.set(store.id, ordinal);
  });
  manifest.uniqueIdCount = lastOrdinalById.size;

  const tiles = new Map<string, StoreTile>();
  const referenceByOrdinal: StoreReference[] = [];
  const canonicalEntries: IndexedStore[] = [];
  const idBuckets = new Map<string, StoreLocatorFile>();
  const shortBuckets = new Map<string, StoreLocatorFile>();

  const putLocator = (buckets: Map<string, StoreLocatorFile>, key: string, ref: StoreReference, firstOnly: boolean) => {
    const bucketKey = storeLocatorBucket(key);
    let bucket = buckets.get(bucketKey);
    if (!bucket) { bucket = emptyRecord(); buckets.set(bucketKey, bucket); }
    if (!firstOnly || !Object.prototype.hasOwnProperty.call(bucket, key)) bucket[key] = ref;
  };

  try {
    fs.mkdirSync(staging, { recursive: true });
    stores.forEach((store, ordinal) => {
      const tileKey = storeGridKey(store.lat, store.lng, STORE_TILE_STEP);
      let tile = tiles.get(tileKey);
      if (!tile) {
        tile = { version: STORE_ARTIFACT_VERSION, entries: [], grid: emptyRecord() };
        tiles.set(tileKey, tile);
      }
      const position = tile.entries.length;
      const entry: IndexedStore = {
        store,
        // Existing search maps are keyed by ID, so duplicate raw grid rows use the last ID row's blob.
        ...normalizeStoreSearchBlobs(stores[lastOrdinalById.get(store.id)!]!),
        ordinal,
        canonicalOrdinal: lastOrdinalById.get(store.id) === ordinal ? firstOrdinalById.get(store.id)! : -1
      };
      tile.entries.push(entry);
      const gridKey = storeGridKey(store.lat, store.lng);
      (tile.grid[gridKey] ??= []).push(position);
      const ref: StoreReference = [tileKey, position];
      referenceByOrdinal[ordinal] = ref;
      putLocator(idBuckets, store.id, ref, false);
      const shortCode = store.shortCode?.trim();
      if (isValidShortCode(shortCode)) putLocator(shortBuckets, shortCode, ref, true);
      if (entry.canonicalOrdinal >= 0) canonicalEntries.push(entry);
    });
    canonicalEntries.sort((a, b) => a.canonicalOrdinal - b.canonicalOrdinal);

    for (const [key, tile] of tiles) {
      const file = `tiles/${key.replace(",", "_")}.json`;
      const bytes = writeJson(path.join(staging, file), tile);
      manifest.tiles[key] = { file: `${generation}/${file}`, rows: tile.entries.length, bytes };
    }
    for (const [key, bucket] of idBuckets) {
      const file = `id/${key}.json`;
      writeJson(path.join(staging, file), bucket);
      manifest.idLocators[key] = `${generation}/${file}`;
    }
    for (const [key, bucket] of shortBuckets) {
      const file = `short/${key}.json`;
      writeJson(path.join(staging, file), bucket);
      manifest.shortLocators[key] = `${generation}/${file}`;
    }

    const buildGroups = (predicate: (entry: IndexedStore) => boolean): StoreReferenceGroups => {
      const groups: StoreReferenceGroups = emptyRecord();
      for (const entry of canonicalEntries) {
        if (!predicate(entry)) continue;
        const [tileKey, position] = referenceByOrdinal[entry.ordinal]!;
        (groups[tileKey] ??= []).push(position);
      }
      return groups;
    };
    for (const region of regionDefinitions) {
      const file = `regions/${hash(region.pathKey).slice(0, 24)}.json`;
      writeJson(path.join(staging, file), buildGroups((entry) => matchesStoreAddressNeedles(entry.addressBlobLower, region.needles)));
      manifest.regions[region.pathKey] = { file: `${generation}/${file}`, needles: [...region.needles] };
    }
    for (const keyword of districtKeywords) {
      const file = `districts/${hash(keyword).slice(0, 24)}.json`;
      writeJson(path.join(staging, file), buildGroups((entry) => entry.addressBlobLower.includes(keyword)));
      manifest.districts[keyword] = `${generation}/${file}`;
    }

    const destination = path.join(outputRoot, generation);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    // Identical inputs yield identical generations; existing readers keep stable paths.
    if (fs.existsSync(destination)) fs.rmSync(staging, { recursive: true });
    else fs.renameSync(staging, destination);
    const manifestTemp = path.join(outputRoot, `.manifest-${process.pid}-${Date.now()}.json`);
    writeJson(manifestTemp, manifest);
    fs.renameSync(manifestTemp, path.join(outputRoot, "manifest.json"));
    return manifest;
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}
