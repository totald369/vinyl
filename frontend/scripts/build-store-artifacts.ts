/** Generate server shards from the existing merged cache, without mutating source/report data. */
import fs from "node:fs";
import path from "node:path";
import { buildStoreArtifacts } from "../lib/buildStoreArtifacts";
import type { StoreData } from "../lib/storeData";

function argument(name: string, fallback: string): string {
  const args = process.argv.slice(2);
  const equal = args.find((arg) => arg.startsWith(`${name}=`));
  if (equal) return equal.slice(name.length + 1);
  const index = args.indexOf(name);
  if (index >= 0) {
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`${name} requires a path`);
    return value;
  }
  return fallback;
}

const input = path.resolve(argument("--input", path.join(process.cwd(), "public/data/_merged_cache.json")));
const outputRoot = path.resolve(argument("--output-root", path.join(process.cwd(), "data/store-index")));
const started = performance.now();
const stores: unknown = JSON.parse(fs.readFileSync(input, "utf8"));
if (!Array.isArray(stores)) throw new Error("Merged store cache must be an array");
const manifest = buildStoreArtifacts(stores as StoreData[], outputRoot);
console.log(JSON.stringify({ outputRoot, rows: manifest.rowCount, tiles: Object.keys(manifest.tiles).length,
  regions: Object.keys(manifest.regions).length, milliseconds: Math.round(performance.now() - started) }));
