import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { projectApprovedReports, parseApprovedReportSnapshot } from "../lib/publicReports";
import { mergeStoreSources, type RawStoreRow } from "../lib/storeData";
import { stableShortCodeFromSeed } from "../lib/shortLink";
import { prepareReportCliFixture } from "./lib/reportCliFixture";

const frontendRoot = path.resolve(__dirname, "..");
const privateText = "PRIVATE_FIXTURE_CONTENT_MUST_NOT_BE_PUBLISHED";
const approved = {
  id: "fixture-public", report_type: "new_store", store_id: null, status: "approved",
  name: "Fixture Shop", road_address: "대구광역시 수성구 테스트로 1", lat: 35.8, lng: 128.6,
  has_trash_bag: true, has_special_bag: false, has_large_waste_sticker: true,
  created_at: "2026-01-02T13:45:00Z", detail_address: privateText, message: privateText,
  email: privateText, phone: privateText, reviewer_notes: privateText
};
const baseStore: RawStoreRow = {
  id: "fixture-existing", name: "Existing Shop", roadAddress: "서울특별시 강남구 테스트로 1",
  lat: 37.5, lng: 127, hasTrashBag: true, hasSpecialBag: false, adminVerified: false, shortCode: "Abc123"
};
let passed = 0;
function verify(name: string, run: () => void) {
  run(); passed++; console.log(`PASS ${name}`);
}
function fixture(run: (root: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinyl-report-privacy-"));
  try {
    prepareReportCliFixture(root, frontendRoot);
    fs.writeFileSync(path.join(root, "public/data/stores.sample.json"), JSON.stringify([baseStore]));
    run(root);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function cli(root: string, script: string, args: string[] = []) {
  const runner = script.endsWith(".ts") ? ["--import", "tsx"] : [];
  const result = spawnSync(process.execPath, [...runner, path.join(root, "scripts", script), ...args], {
    cwd: root, encoding: "utf8", timeout: 15_000,
    env: { ...process.env, KAKAO_REST_API_KEY: "fixture-no-network-expected" }
  });
  assert.equal(result.status, 0, `${script} failed: ${result.stderr}`);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(privateText), "CLI logged private text");
}
function snapshot(root: string) {
  return parseApprovedReportSnapshot(JSON.parse(fs.readFileSync(path.join(root, "data/reports-approved.json"), "utf8")));
}
function importJson(root: string, rows: unknown[]) {
  const input = path.join(root, "private-input.json");
  fs.writeFileSync(input, JSON.stringify(rows));
  cli(root, "merge-reports-into-stores.mjs", [input]);
}

verify("only approved allowlisted fields are published and exact submission times are omitted", () => {
  const rows = projectApprovedReports([approved, { ...approved, id: "pending", status: "pending" },
    { ...approved, id: "rejected", status: "rejected" }, { ...approved, id: "missing", status: undefined }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.created_at, "2026-01-02");
  assert.ok(!JSON.stringify(rows).includes(privateText));
  assert.ok(!("detail_address" in rows[0]!));
  assert.deepEqual(parseApprovedReportSnapshot(rows), rows);
});

verify("approved closures retain only the fixed marker, never the user's explanation", () => {
  const rows = projectApprovedReports([{ ...approved, report_type: "edit_request", store_id: baseStore.id,
    message: `[closed] ${privateText}` }]);
  assert.equal(rows[0]?.message, "[closed]");
  assert.equal(mergeStoreSources(rows, [baseStore]).length, 0);
  assert.ok(!JSON.stringify(rows).includes(privateText));
});

verify("public snapshots preserve deterministic store IDs, share codes and product flags", () => {
  const [store] = mergeStoreSources(projectApprovedReports([approved]));
  assert.equal(store?.id, `report:${approved.id}`);
  assert.equal(store?.shortCode, stableShortCodeFromSeed(`report:${approved.id}`));
  assert.equal(store?.hasLargeWasteSticker, true);
  assert.equal(store?.adminVerified, true);
});

verify("invalid approved rows and raw/private snapshots fail closed", () => {
  for (const row of [{ ...approved, lat: 999 }, { ...approved, lat: null },
    { ...approved, id: "" }, { ...approved, report_type: "invalid" }]) {
    assert.throws(() => projectApprovedReports([row]));
  }
  assert.throws(() => projectApprovedReports([approved, approved]));
  const clean = projectApprovedReports([approved])[0]!;
  for (const row of [{ ...clean, status: "pending" }, { ...clean, detail_address: privateText },
    { ...clean, message: privateText }, { ...clean, secret: privateText }]) {
    assert.throws(() => parseApprovedReportSnapshot([row]));
  }
});

verify("JSON import retains private rows with restricted permissions and leaves source stores unchanged", () => fixture((root) => {
  const source = path.join(root, "public/data/stores.sample.json");
  const before = fs.readFileSync(source, "utf8");
  const pending = { ...approved, id: "pending-fixture", status: "pending", lat: null, lng: null };
  importJson(root, [approved, pending]);
  const archivePath = path.join(root, ".private/reports_rows.json");
  const archive = JSON.parse(fs.readFileSync(archivePath, "utf8"));
  assert.equal(archive.length, 2);
  assert.ok(JSON.stringify(archive).includes(privateText));
  assert.equal(fs.statSync(path.dirname(archivePath)).mode & 0o777, 0o700);
  assert.equal(fs.statSync(archivePath).mode & 0o777, 0o600);
  assert.equal(snapshot(root).length, 1);
  assert.equal(fs.readFileSync(source, "utf8"), before);
  assert.equal(fs.existsSync(path.join(root, "public/data/reports_rows.json")), false);
  const first = fs.readFileSync(path.join(root, "data/reports-approved.json"), "utf8");
  cli(root, "exportApprovedReports.ts");
  assert.equal(fs.readFileSync(path.join(root, "data/reports-approved.json"), "utf8"), first);
}));

verify("source matching is a reversible overlay and revoked approval removes its effects", () => fixture((root) => {
  const matching = { ...approved, id: "matching-fixture", name: baseStore.name, lat: baseStore.lat,
    lng: baseStore.lng, road_address: baseStore.roadAddress, has_special_bag: true };
  const source = path.join(root, "public/data/stores.sample.json");
  const before = fs.readFileSync(source, "utf8");
  importJson(root, [matching]);
  const publicRows = snapshot(root);
  assert.equal(publicRows[0]?.store_id, baseStore.id);
  const [store] = mergeStoreSources(publicRows, [baseStore]);
  assert.equal(store?.shortCode, baseStore.shortCode);
  assert.equal(store?.hasSpecialBag, true);
  assert.equal(store?.adminVerified, true);
  assert.equal(fs.readFileSync(source, "utf8"), before);
  importJson(root, [{ ...matching, status: "rejected" }]);
  assert.equal(snapshot(root).length, 0);
  assert.deepEqual(mergeStoreSources(snapshot(root), [baseStore]), mergeStoreSources([], [baseStore]));
}));

verify("reimport preserves a published new report ID when another store later matches its address", () => fixture((root) => {
  importJson(root, [approved]);
  const original = mergeStoreSources(snapshot(root))[0]!;
  const sameBuildingStore: RawStoreRow = {
    ...baseStore, id: "same-building-fixture", name: "Other Tenant", shortCode: "Bcd234",
    roadAddress: approved.road_address, lat: approved.lat, lng: approved.lng
  };
  const source = path.join(root, "public/data/stores.sample.json");
  const sourceRows = [baseStore, sameBuildingStore];
  fs.writeFileSync(source, JSON.stringify(sourceRows));
  const before = fs.readFileSync(source, "utf8");
  importJson(root, [approved]);
  const publicRows = snapshot(root);
  assert.equal(publicRows[0]?.report_type, "new_store");
  assert.equal(publicRows[0]?.store_id, null);
  const retained = mergeStoreSources(publicRows, sourceRows).find((store) => store.id === original.id);
  assert.ok(retained, "published report store disappeared after reimport");
  assert.equal(retained.shortCode, original.shortCode);
  assert.equal(fs.readFileSync(source, "utf8"), before);
}));

verify("CSV import keeps free text private and exports approval transitions", () => fixture((root) => {
  const columns = ["id", "report_type", "store_id", "name", "road_address", "detail_address", "lat", "lng",
    "has_trash_bag", "has_special_bag", "has_large_waste_sticker", "message", "status", "created_at"];
  const input = path.join(root, "private-input.csv");
  const write = (status: string) => {
    const row = { ...approved, status } as Record<string, unknown>;
    const cells = columns.map((key) => `"${String(row[key] ?? "").replace(/"/g, '""')}"`);
    fs.writeFileSync(input, `${columns.join(",")}\n${cells.join(",")}\n`);
    cli(root, "importReportsCsv.ts", [input]);
  };
  write("pending"); assert.equal(snapshot(root).length, 0);
  write("approved"); assert.equal(snapshot(root).length, 1);
  write("rejected"); assert.equal(snapshot(root).length, 0);
  assert.ok(fs.readFileSync(path.join(root, ".private/reports_rows.json"), "utf8").includes(privateText));
}));

verify("geocode CLI ignores pending rows and refreshes only the public approved snapshot", () => fixture((root) => {
  importJson(root, [approved, { ...approved, id: "pending-geocode", status: "pending", lat: null, lng: null }]);
  cli(root, "geocode-reports-rows.mjs");
  assert.equal(snapshot(root).length, 1);
  const archive = JSON.parse(fs.readFileSync(path.join(root, ".private/reports_rows.json"), "utf8"));
  assert.equal(archive.find((row: { id: string }) => row.id === "pending-geocode").lat, null);
}));

verify("failed publication preserves the last public snapshot and the imported private source", () => fixture((root) => {
  importJson(root, [approved]);
  const file = path.join(root, "data/reports-approved.json");
  const before = fs.readFileSync(file, "utf8");
  const input = path.join(root, "invalid-approved-input.json");
  fs.writeFileSync(input, JSON.stringify([{ ...approved, lat: 999 }]));
  const result = spawnSync(process.execPath, [path.join(root, "scripts/merge-reports-into-stores.mjs"), input], {
    cwd: root, encoding: "utf8", timeout: 15_000, env: { ...process.env, KAKAO_REST_API_KEY: "" }
  });
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".private/reports_rows.json"), "utf8"))[0].lat, 999);
  assert.ok(!`${result.stdout}${result.stderr}`.includes(privateText));
}));

console.log(`PASS: ${passed} report privacy contracts`);
