import "server-only";

import fs from "fs";
import path from "path";

import type { RawStoreRow, StoreData } from "@/lib/storeData";
import { mergeStoreSources } from "@/lib/storeData";
import { STORE_DATA_JSON_FILES } from "@/lib/storeDataSourceFiles";
import { readApprovedReports } from "@/lib/readApprovedReports";

const DATA_DIR = path.join(process.cwd(), "public", "data");
const MERGED_CACHE_FILE = path.join(DATA_DIR, "_merged_cache.json");

function readJsonArray<T>(file: string): T[] {
  const full = path.join(DATA_DIR, file);
  try {
    const raw = fs.readFileSync(full, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

let cached: ReturnType<typeof mergeStoreSources> | null = null;

/**
 * Nationwide dataset for sitemap/overview generation and the development fallback.
 * Interactive radius, region, detail and shared-link requests use storeArtifactReader
 * instead, so those requests do not parse this entire cache or build national indexes.
 */
export function getMergedStores() {
  if (cached) return cached;

  try {
    const raw = fs.readFileSync(MERGED_CACHE_FILE, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (Array.isArray(parsed)) {
      cached = parsed as StoreData[];
      return cached;
    }
  } catch {
    /* 캐시 미존재 → 폴백 */
  }
  return mergeFromSourcesFallback();
}

function mergeFromSourcesFallback(): StoreData[] {
  if (cached) return cached;

  const reportRows = readApprovedReports();
  const storeSources = STORE_DATA_JSON_FILES.map((file) =>
    readJsonArray<RawStoreRow>(file)
  );

  cached = mergeStoreSources(reportRows, ...storeSources);
  return cached as StoreData[];
}
