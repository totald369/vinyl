import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

import {
  collectClosedStoreIdsFromReports,
  collectProductFlagUpdatesFromReports,
  collectVerifiedStoreIdsFromReports,
  isApprovedReport,
  reportRowsToExtraRawStores,
  type RawReportRow
} from "../lib/reportStores";
import { mergeStoreSources, type RawStoreRow } from "../lib/storeData";
import {
  isReportReflectable,
  readActivitiesFromDisk,
  syncReportActivitiesFromRows
} from "../lib/activityFeedWriter";
import { stableShortCodeFromSeed } from "../lib/shortLink";
import { prepareReportCliFixture } from "./lib/reportCliFixture";

const frontendRoot = path.resolve(__dirname, "..");
const baseStore: RawStoreRow = {
  id: "fixture-existing", name: "Fixture Existing Shop", lat: 37.5, lng: 127,
  roadAddress: "서울특별시 강남구 테스트로 1", hasTrashBag: true,
  hasSpecialBag: false, hasLargeWasteSticker: false,
  adminVerified: false, shortCode: "Abc123"
};
const newReport: RawReportRow = {
  id: "fixture-new", report_type: "new_store", store_id: null,
  name: "Fixture New Shop", lat: 35.8, lng: 128.6,
  road_address: "대구광역시 수성구 테스트로 2", has_trash_bag: true,
  status: "approved", created_at: "2026-01-01T12:00:00Z"
};
const editReport: RawReportRow = {
  id: "fixture-edit", report_type: "edit_request", store_id: baseStore.id,
  road_address: baseStore.roadAddress, has_special_bag: true, status: "approved"
};
const closedReport: RawReportRow = {
  ...editReport, id: "fixture-closed", message: "[closed] fixture"
};
let passed = 0;
function verify(name: string, run: () => void) {
  run();
  passed++;
  console.log(`PASS ${name}`);
}
function fixtureRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "vinyl-report-approval-"));
  fs.mkdirSync(path.join(root, "public/data"), { recursive: true });
  return root;
}

verify("pending, rejected, unknown and absent states cannot publish any report effect", () => {
  for (const status of ["pending", "rejected", "unknown", "", null, undefined]) {
    const rows = [newReport, editReport, closedReport].map((row) => ({ ...row, status }));
    assert.equal(isApprovedReport({ status }), false);
    assert.equal(collectVerifiedStoreIdsFromReports(rows).size, 0);
    assert.equal(collectClosedStoreIdsFromReports(rows).size, 0);
    assert.equal(collectProductFlagUpdatesFromReports(rows).size, 0);
    assert.equal(reportRowsToExtraRawStores(rows).length, 0);
    assert.ok(rows.every((row) => !isReportReflectable(row)));
    assert.deepEqual(mergeStoreSources(rows, [baseStore]), mergeStoreSources([], [baseStore]));
  }
});

verify("approved edits update only the intended store and retain its share code", () => {
  const rows = mergeStoreSources([editReport], [baseStore]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.hasSpecialBag, true);
  assert.equal(rows[0]!.hasTrashBag, true);
  assert.equal(rows[0]!.adminVerified, true);
  assert.equal(rows[0]!.shortCode, baseStore.shortCode);
  assert.equal(baseStore.hasSpecialBag, false);
});

verify("approved new stores retain deterministic IDs, share codes and verification", () => {
  const [row] = mergeStoreSources([newReport]);
  assert.equal(row?.id, `report:${newReport.id}`);
  assert.equal(row?.shortCode, stableShortCodeFromSeed(`report:${newReport.id}`));
  assert.equal(row?.adminVerified, true);
  assert.deepEqual(mergeStoreSources([newReport]), [row]);
});

verify("approved closures remove existing stores without verification or product updates", () => {
  assert.equal(mergeStoreSources([closedReport], [baseStore]).length, 0);
  assert.equal(collectVerifiedStoreIdsFromReports([closedReport]).size, 0);
  assert.equal(collectProductFlagUpdatesFromReports([closedReport]).size, 0);
});

verify("approved closures and edits also apply to stores originally created by reports", () => {
  const storeId = `report:${newReport.id}`;
  const updated = mergeStoreSources([newReport, { ...editReport, store_id: storeId }]);
  assert.equal(updated[0]?.hasSpecialBag, true);
  assert.equal(mergeStoreSources([newReport, { ...closedReport, store_id: storeId }]).length, 0);
});

verify("legacy source report rows cannot bypass pending, revoked or missing approval", () => {
  const legacy: RawStoreRow = { ...baseStore, id: `report:${newReport.id}`, name: newReport.name!,
    lat: newReport.lat!, lng: newReport.lng!, shortCode: "Legacy" };
  for (const status of ["pending", "rejected", "", undefined]) {
    assert.equal(mergeStoreSources([{ ...newReport, status }], [legacy]).length, 0);
  }
  assert.equal(mergeStoreSources([], [legacy]).length, 0);
  const approved = mergeStoreSources([newReport], [legacy]);
  assert.equal(approved.length, 1);
  assert.equal(approved[0]?.shortCode, "Legacy");
  assert.equal(mergeStoreSources([{ ...newReport, status: "pending" }], [legacy]).length, 0);
});

verify("missing coordinates do not turn an approved report into a zero-coordinate store", () => {
  for (const coords of [{ lat: null, lng: null }, { lat: undefined, lng: undefined }]) {
    const row = { ...newReport, ...coords };
    assert.equal(reportRowsToExtraRawStores([row]).length, 0);
    assert.equal(isReportReflectable(row), false);
  }
});

verify("activity feed waits for approval and records each approved report only once", () => {
  const root = fixtureRoot();
  try {
    syncReportActivitiesFromRows([{ ...newReport, status: "pending" }], root);
    assert.equal(readActivitiesFromDisk(root).length, 0);
    syncReportActivitiesFromRows([newReport], root);
    const activities = readActivitiesFromDisk(root);
    assert.equal(activities.length, 1);
    assert.equal(activities[0]?.type, "USER_REPORT_REFLECTED");
    assert.equal(activities[0]?.count, 1);
    syncReportActivitiesFromRows([newReport], root);
    assert.deepEqual(readActivitiesFromDisk(root), activities);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

verify("standalone merge script leaves source stores unchanged for pending reports and closures", () => {
  const root = fixtureRoot();
  try {
    prepareReportCliFixture(root, frontendRoot);
    const storesFile = path.join(root, "public/data/stores.sample.json");
    fs.writeFileSync(storesFile, JSON.stringify([baseStore]));
    const rows = [
      { ...newReport, status: "pending", lat: null, lng: null },
      { ...editReport, status: "pending" },
      { ...closedReport, status: "pending" },
      closedReport
    ];
    const input = path.join(root, "reports-input.json");
    fs.writeFileSync(input, JSON.stringify(rows));
    const result = spawnSync(process.execPath, [path.join(root, "scripts/merge-reports-into-stores.mjs"), input],
      { cwd: root, encoding: "utf8", timeout: 15_000, env: { ...process.env, KAKAO_REST_API_KEY: "" } });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(fs.readFileSync(storesFile, "utf8")), [baseStore]);
    assert.equal(fs.existsSync(path.join(root, "public/data/activities.json")), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

console.log(`PASS: ${passed} report approval contracts`);
