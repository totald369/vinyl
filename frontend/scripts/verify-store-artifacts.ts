import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { pathToFileURL } from "node:url";

function distance(lat: number, lng: number, row: any): number {
  const rad = Math.PI / 180;
  const dLat = (row.lat - lat) * rad;
  const dLng = (row.lng - lng) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat * rad) * Math.cos(row.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(Math.min(1, a)), Math.sqrt(Math.max(0, 1 - a)));
}
function equalIds(actual: any[], expected: any[], label: string, sorted = false) {
  const ids = (rows: any[]) => {
    const result = rows.map(row => row.id);
    return sorted ? result.sort() : result;
  };
  assert.deepEqual(ids(actual), ids(expected), label);
}

async function main() {
  // Run through tsx with Next's server-only package alias available:
  // NODE_PATH=./node_modules/next/dist/compiled node --conditions=react-server
  //   --import ./node_modules/tsx/dist/loader.mjs scripts/verify-store-artifacts.ts
  const option = (name: string) => process.argv.slice(2).find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  const root = path.resolve(option("root") ?? process.cwd());
  const artifactRoot = path.resolve(option("artifacts") ?? path.join(root, "data/store-index"));
  const source = path.resolve(option("source") ?? path.join(root, "public/data/_merged_cache.json"));
  process.chdir(root);
  process.env.STORE_INDEX_DIR = artifactRoot;
  const load = (file: string) => import(pathToFileURL(path.join(root, file)).href);
  const reader = await load("lib/server/storeArtifactReader.ts");
  const { enumerateRegionIndexEntries } = await load("lib/koreaRegions.ts");
  const { DISTRICT_TRASHBAG_PAGES } = await load("lib/districtTrashbagSeo.ts");
  const { expandProvinceAliasesForSearch } = await load("lib/koreaProvinceAliases.ts");
  const rows: any[] = JSON.parse(fs.readFileSync(source, "utf8"));
  const byId = new Map<string, any>();
  const firstOrdinal = new Map<string, number>();
  const lastOrdinal = new Map<string, number>();
  const byShort = new Map<string, any>();
  const blobsById = new Map<string, { searchBlobLower: string; addressBlobLower: string }>();
  const norm = (text: string) => text.toLowerCase().replace(/\s+/g, " ").trim();
  rows.forEach((row, ordinal) => {
    byId.set(row.id, row);
    if (!firstOrdinal.has(row.id)) firstOrdinal.set(row.id, ordinal);
    lastOrdinal.set(row.id, ordinal);
    const short = row.shortCode?.trim();
    if (/^[A-Za-z0-9]{6}$/.test(short ?? "") && !byShort.has(short)) byShort.set(short, row);
    const name = (row.name ?? "").trim(), road = (row.roadAddress ?? "").trim(), addr = (row.address ?? "").trim();
    blobsById.set(row.id, { searchBlobLower: expandProvinceAliasesForSearch(norm(`${name} ${road} ${addr}`)), addressBlobLower: expandProvinceAliasesForSearch(norm(`${road} ${addr}`)) });
  });
  const canonicalRows = [...byId.values()];
  const manifest = JSON.parse(fs.readFileSync(path.join(artifactRoot, "manifest.json"), "utf8"));
  assert.equal(manifest.rowCount, rows.length);
  assert.equal(manifest.uniqueIdCount, byId.size);
  const tiles = new Map<string, any>();
  const seenOrdinals = new Set<number>();
  for (const [tileKey, meta] of Object.entries<any>(manifest.tiles)) {
    const tile = JSON.parse(fs.readFileSync(path.join(artifactRoot, meta.file), "utf8"));
    tiles.set(tileKey, tile);
    const seenPositions = new Set<number>();
    for (const [gridKey, positions] of Object.entries<number[]>(tile.grid)) {
      for (const position of positions) {
        assert(!seenPositions.has(position), `duplicate grid position ${tileKey}/${position}`);
        seenPositions.add(position);
        const row = tile.entries[position].store;
        assert.equal(gridKey, `${Math.floor(row.lat / .01)},${Math.floor(row.lng / .01)}`);
      }
    }
    assert.equal(seenPositions.size, tile.entries.length);
    for (const entry of tile.entries) {
      assert(!seenOrdinals.has(entry.ordinal));
      seenOrdinals.add(entry.ordinal);
      assert.deepEqual(entry.store, rows[entry.ordinal], `row ${entry.ordinal} content`);
      assert.equal(entry.canonicalOrdinal, lastOrdinal.get(entry.store.id) === entry.ordinal ? firstOrdinal.get(entry.store.id) : -1);
      assert.equal(tileKey, `${Math.floor(entry.store.lat / .1)},${Math.floor(entry.store.lng / .1)}`);
    }
  }
  assert.equal(seenOrdinals.size, rows.length);
  const resolve = (ref: [string, number]) => tiles.get(ref[0]).entries[ref[1]].store;
  for (const [kind, expected] of [["idLocators", byId], ["shortLocators", byShort]] as const) {
    const keys = new Set<string>();
    for (const file of Object.values<string>(manifest[kind])) {
      const locator = JSON.parse(fs.readFileSync(path.join(artifactRoot, file), "utf8"));
      for (const [key, ref] of Object.entries<[string, number]>(locator)) {
        assert(!keys.has(key)); keys.add(key);
        assert.deepEqual(resolve(ref), expected.get(key), `${kind}/${key}`);
      }
    }
    assert.equal(keys.size, expected.size, kind);
  }
  console.log(`artifact integrity: ${rows.length} rows, ${byId.size} IDs, ${byShort.size} short codes`);
  let lookupSamples = 0;
  for (let i = 0; i < rows.length; i += Math.ceil(rows.length / 48)) {
    const row = rows[i];
    assert.deepEqual(reader.getStoreById(row.id), byId.get(row.id));
    lookupSamples++;
    if (/^[A-Za-z0-9]{6}$/.test(row.shortCode ?? "")) assert.deepEqual(reader.getStoreByShortCode(row.shortCode), byShort.get(row.shortCode));
  }
  for (const invalid of ["", "does-not-exist", "__proto__", "constructor"]) assert.equal(reader.getStoreById(invalid), undefined);
  for (const invalid of ["", "abc", "!@#$%^", "000000"]) assert.equal(reader.getStoreByShortCode(invalid), byShort.get(invalid));
  const regionCounts: Record<string, number> = {};
  for (const region of enumerateRegionIndexEntries()) {
    const expected = canonicalRows.filter(row => region.needles.every((needle: string) => blobsById.get(row.id)!.addressBlobLower.includes(needle.trim().toLowerCase())));
    const actual = reader.getRegionStores(region.pathKey, region.needles);
    equalIds(actual, expected, `region/${region.pathKey}`);
    regionCounts[region.pathKey] = actual.length;
  }
  for (const district of DISTRICT_TRASHBAG_PAGES) {
    const keyword = district.addressKeyword.trim().toLowerCase();
    equalIds(reader.getDistrictStores(keyword), canonicalRows.filter(row => blobsById.get(row.id)!.addressBlobLower.includes(keyword)), `district/${keyword}`);
  }
  const globalEntries = [...reader.iterateSearchEntries()].sort((a,b)=>a.canonicalOrdinal-b.canonicalOrdinal);
  equalIds(globalEntries.map(entry => entry.store), canonicalRows, "global iterator canonical order");
  globalEntries.forEach(entry => {
    assert.deepEqual({ searchBlobLower: entry.searchBlobLower, addressBlobLower: entry.addressBlobLower }, blobsById.get(entry.store.id));
    assert.equal(entry.ordinal, lastOrdinal.get(entry.store.id));
  });
  equalIds(reader.getRegionStores("__validation_unknown__", ["강남구"]), canonicalRows.filter(row => blobsById.get(row.id)!.addressBlobLower.includes("강남구")), "unknown region fallback order");
  equalIds(reader.getDistrictStores("서울"), canonicalRows.filter(row => blobsById.get(row.id)!.addressBlobLower.includes("서울")), "unknown district fallback order");
  console.log(`runtime contracts: ${lookupSamples} ID samples, ${Object.keys(regionCounts).length} regions, ${DISTRICT_TRASHBAG_PAGES.length} districts, global search blobs/order`);
  const centers = [
    [37.4979,127.0276], [37.5,127.03], [37.6,127.0], [35.1796,129.0756],
    [33.4996,126.5312], [38.207,128.5918], [36.3504,127.3845], [35.1595,126.8526]
  ];
  const radiusCounts: any[] = [];
  for (const [lat,lng] of centers) for (const radiusKm of [.1, 1, 2, 30]) {
    const expected = [...new Map(rows.filter(row => distance(lat,lng,row) <= radiusKm).map(row => [row.id,row])).values()];
    const candidates = reader.getRadiusCandidates(lat,lng,radiusKm);
    const actual = candidates.filter((row: any) => distance(lat,lng,row) <= radiusKm);
    equalIds(actual, expected, `radius/${lat},${lng}/${radiusKm}`, true);
    const entries = reader.getSearchEntriesWithinRadius(lat,lng,radiusKm);
    equalIds(entries.map((entry: any) => entry.store), candidates, "radius entry/store adapters");
    radiusCounts.push({lat,lng,radiusKm,matches:actual.length,candidates:candidates.length});
  }
  for (const invalid of [[91,0,1],[0,181,1],[0,0,-1],[NaN,0,1],[0,0,Infinity]]) assert.throws(() => reader.getRadiusCandidates(...invalid), RangeError);
  console.log(`real-data spatial oracle: ${radiusCounts.length} cases, Gangnam 2km = ${radiusCounts.find(x => x.lat === 37.4979 && x.radiusKm === 2).matches}`);
  const { buildStoreArtifacts } = await load("lib/buildStoreArtifacts.ts");
  const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trashbagmap-store-index-test-"));
  try {
  const make = (id: string, lat: number, lng: number, extra = {}) => ({...rows[0],id,name:id,lat,lng,shortCode:undefined,address:"서울 강남구",roadAddress:"서울 강남구",...extra});
  const fixture = [make("dateline-east",0,179.99),make("dateline-west",0,-179.99),make("north",89.99,150),make("north-other",89.99,-30),make("south",-89.99,60),make("south-other",-89.99,-120),make("dup",1,1,{name:"old",shortCode:"ABC123"}),make("dup",1,1,{name:"new",shortCode:"DEF456",address:"부산 해운대구",roadAddress:"부산 해운대구"}),make("another",1,1,{shortCode:"ABC123"}),make("boundary",37.5,127.0)];
  buildStoreArtifacts(fixture, fixtureRoot);
  process.env.STORE_INDEX_DIR = fixtureRoot;
  assert.equal(reader.getStoreById("dup").name,"new");
  assert.equal(reader.getStoreByShortCode("ABC123").name,"old");
  const duplicateSearch = reader.getSearchEntriesWithinRadius(1,1,1).find((entry:any)=>entry.store.id === "dup");
  assert.equal(duplicateSearch.store.name,"old");
  assert.equal(duplicateSearch.searchBlobLower,"new 부산 해운대구 부산 해운대구");
  assert.equal(duplicateSearch.addressBlobLower,"부산 해운대구 부산 해운대구");
  equalIds([...reader.iterateSearchEntries()].sort((a,b)=>a.canonicalOrdinal-b.canonicalOrdinal).map((entry: any)=>entry.store), [...new Map(fixture.map(row=>[row.id,row])).values()], "duplicate canonical order");
  for (const [lat,lng,radiusKm] of [[0,180,3],[0,-180,3],[90,0,3],[-90,0,3],[37.5,127,0],[0,0,21000]]) {
    const expected = [...new Map(fixture.filter(row=>distance(lat,lng,row)<=radiusKm).map(row=>[row.id,row])).values()];
    const actual = reader.getRadiusCandidates(lat,lng,radiusKm).filter((row:any)=>distance(lat,lng,row)<=radiusKm);
    equalIds(actual, expected, `synthetic radius ${lat},${lng}/${radiusKm}`, true);
  }
  const refresh = fixture.map(row=>row.id === "dup" ? {...row,name:"refreshed"}:row);
  buildStoreArtifacts(refresh,fixtureRoot);
  assert.equal(reader.getStoreById("dup").name,"refreshed", "manifest refresh invalidates reader caches");
  } finally {
    fs.rmSync(fixtureRoot,{recursive:true,force:true});
    process.env.STORE_INDEX_DIR = artifactRoot;
  }
  // A nationwide scan must read every occupied tile at most once, even with LRU eviction.
  // Switching back from the fixture invalidates the context, giving this check empty caches.
  const originalRead = fs.readFileSync;
  const tileReads = new Map<string,number>();
  const tileFiles = new Set<string>(Object.values<any>(manifest.tiles).map(meta=>path.join(artifactRoot,meta.file)));
  try {
    fs.readFileSync = ((file:any,...args:any[])=>{
      if(typeof file === "string" && tileFiles.has(file)) tileReads.set(file,(tileReads.get(file)??0)+1);
      return (originalRead as any)(file,...args);
    }) as typeof fs.readFileSync;
    let streamed = 0;
    for(const _entry of reader.iterateSearchEntries()) streamed++;
    assert.equal(streamed,byId.size);
    assert.equal(tileReads.size,tileFiles.size);
    for(const [file,count] of tileReads) assert.equal(count,1,`Repeated tile IO during global scan: ${file}`);
  } finally { fs.readFileSync = originalRead; }
  console.log("synthetic contracts: duplicate ID/short code, date line, poles, zero radius, whole globe, manifest refresh");
  const report = { status:"passed", rowCount:rows.length, uniqueIds:byId.size, uniqueShortCodes:byShort.size, lookupSamples, regionCount:Object.keys(regionCounts).length, districtCount:DISTRICT_TRASHBAG_PAGES.length, radiusCounts, regionCounts };
  const reportPath = option("report");
  if(reportPath) fs.writeFileSync(path.resolve(reportPath),JSON.stringify(report,null,2)+"\n");
  console.log(`PASS: ${rows.length} source rows, ${Object.keys(regionCounts).length} regions, ${tileReads.size} tiles read once in global scan`);
}
main().catch(error=>{console.error(error);process.exitCode=1;});
