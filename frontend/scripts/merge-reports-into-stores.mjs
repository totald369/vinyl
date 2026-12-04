#!/usr/bin/env node
/**
 * 제보 JSON을 .private/reports_rows.json에 비공개 병합하고 승인된 공개 snapshot을 갱신합니다.
 * 기존 위치 매칭·승인 제보 지오코딩은 유지하며 공공 원본은 수정하지 않습니다.
 * 실제 매장/활동 반영은 npm run data:build-cache 또는 npm run build에서 수행합니다.
 *
 * 실행 (frontend 디렉터리):
 *   node scripts/merge-reports-into-stores.mjs [제보.json 경로]
 *
 * 기본 입력: ~/Downloads/reports_rows.json
 * 필요: .env.local 의 KAKAO_REST_API_KEY (좌표가 없는 제보만 API 호출)
 *
 * 제보 status 가 approved 일 때만 매장 정보에 반영합니다.
 * 승인된 폐업은 제보 스냅샷을 통한 빌드 단계에서 제외하고, 원본 매장을 직접 삭제하지 않습니다.
 * 중복: 동일 report id, 또는 상호(공백 무시)·좌표 50m 이내 기존 행이 있으면 신규 추가를 건너뜁니다.
 */

import fs from "fs";
import path from "path";
import os from "os";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, "..");
const STORES_PATH = path.join(ROOT, "public/data/stores.sample.json");
const PRIVATE_DIR = path.join(ROOT, ".private");
const REPORTS_OUT = path.join(PRIVATE_DIR, "reports_rows.json");
const CACHE_PATH = path.join(PRIVATE_DIR, "geocode-cache.json");
const PUBLIC_REPORTS_PATH = path.join(ROOT, "data/reports-approved.json");

const DEFAULT_IN = path.join(os.homedir(), "Downloads/reports_rows.json");

function loadEnvLocal() {
  try {
    const p = path.join(ROOT, ".env.local");
    const text = fs.readFileSync(p, "utf8");
    for (const line of text.split("\n")) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq < 1) continue;
      const key = t.slice(0, eq).trim();
      let val = t.slice(eq + 1).trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      if (key === "KAKAO_REST_API_KEY" && !process.env.KAKAO_REST_API_KEY) {
        process.env.KAKAO_REST_API_KEY = val;
      }
    }
  } catch {
    /* no .env.local */
  }
}

function haversineKm(a, b) {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(x), Math.sqrt(1 - x));
}

/** 예: "서울 마포구 마포대로 109" → "마포구마포대로109" */
function locationKeyFromRoad(road) {
  if (!road || typeof road !== "string") return "";
  const gu = road.match(/([가-힣]+구)\s+/);
  const rm = road.match(/([가-힣]+(?:대로|로|길))\s*(\d{1,5})(?:-\d+)?/);
  if (gu && rm) return `${gu[1]}${rm[1]}${rm[2]}`.replace(/\s/g, "");
  return road.replace(/\s/g, "").replace(/[(),]/g, "").toLowerCase();
}

function fullRoadForGeocode(road, detail) {
  let r = (road || "").trim();
  if (!r) return "";
  if (/^서울\s/.test(r) && !/특별시/.test(r)) r = r.replace(/^서울\s/, "서울특별시 ");
  if (/^부산\s/.test(r) && !/광역시/.test(r)) r = r.replace(/^부산\s/, "부산광역시 ");
  if (/^대구\s/.test(r) && !/광역시/.test(r)) r = r.replace(/^대구\s/, "대구광역시 ");
  if (/^인천\s/.test(r) && !/광역시/.test(r)) r = r.replace(/^인천\s/, "인천광역시 ");
  if (/^광주\s/.test(r) && !/광역시/.test(r)) r = r.replace(/^광주\s/, "광주광역시 ");
  if (/^대전\s/.test(r) && !/광역시/.test(r)) r = r.replace(/^대전\s/, "대전광역시 ");
  if (/^울산\s/.test(r) && !/광역시/.test(r)) r = r.replace(/^울산\s/, "울산광역시 ");
  const d = (detail || "").trim();
  return d ? `${r} ${d}` : r;
}

function loadCache() {
  try {
    return JSON.parse(fs.readFileSync(CACHE_PATH, "utf8"));
  } catch {
    return {};
  }
}

function saveCache(c) {
  fs.writeFileSync(CACHE_PATH, `${JSON.stringify(c)}\n`, { mode: 0o600 });
  fs.chmodSync(CACHE_PATH, 0o600);
}

async function kakaoAddressCoords(query, restKey) {
  const url = new URL("https://dapi.kakao.com/v2/local/search/address.json");
  url.searchParams.set("query", query);
  url.searchParams.set("size", "1");
  const res = await fetch(url.toString(), {
    headers: { Authorization: `KakaoAK ${restKey}` }
  });
  if (!res.ok) return null;
  const json = await res.json();
  const doc = json.documents?.[0];
  if (!doc) return null;
  const lat = Number(doc.y);
  const lng = Number(doc.x);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return { lat, lng };
}

async function resolveCoordsForReport(row, restKey, cache) {
  const lat0 = row.lat == null ? NaN : Number(row.lat);
  const lng0 = row.lng == null ? NaN : Number(row.lng);
  if (Number.isFinite(lat0) && Math.abs(lat0) <= 90 && Number.isFinite(lng0) && Math.abs(lng0) <= 180) {
    return { lat: lat0, lng: lng0 };
  }
  const q = fullRoadForGeocode(row.road_address, row.detail_address);
  if (!q) return null;
  if (cache[q]) {
    const { lat, lng } = cache[q];
    if (Number.isFinite(lat) && Number.isFinite(lng)) return { lat, lng };
  }
  if (!restKey) {
    console.error("승인 제보 좌표가 없으며 KAKAO_REST_API_KEY가 설정되지 않았습니다.");
    return null;
  }
  let c = await kakaoAddressCoords(q, restKey);
  if (!c && row.road_address) c = await kakaoAddressCoords(row.road_address.trim(), restKey);
  if (c) {
    cache[q] = c;
    return c;
  }
  return null;
}

const BRAND_KEYWORDS = [
  "롯데",
  "씨유",
  "CU",
  "GS25",
  "GS",
  "이마트",
  "세븐일레븐",
  "홈플러스",
  "코사마트",
  "농협",
  "하나로"
];

function nameAffinity(reportName, storeName) {
  const a = (reportName || "").replace(/\s/g, "");
  const b = (storeName || "").replace(/\s/g, "");
  if (!a || !b) return 0;
  let score = 0;
  if (b.includes(a.slice(0, Math.min(4, a.length)))) score += 3;
  const tokens = reportName.split(/[\s()·,/]+/).filter((t) => t.length >= 2);
  for (const t of tokens) {
    if (t.length >= 2 && b.includes(t.replace(/\s/g, ""))) score += 1;
  }
  const r = reportName || "";
  const s = storeName || "";
  for (const kw of BRAND_KEYWORDS) {
    if (r.includes(kw) && s.includes(kw)) score += 12;
  }
  return score;
}

function pickBestMatch(stores, reportKey, point, reportName) {
  if (!reportKey || !point) return null;
  const MAX_KM = 0.22;
  const candidates = [];
  for (const s of stores) {
    const sk = locationKeyFromRoad(s.roadAddress || "");
    if (sk !== reportKey) continue;
    const lat = Number(s.lat);
    const lng = Number(s.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const km = haversineKm(point, { lat, lng });
    if (km > MAX_KM) continue;
    candidates.push({ s, km, aff: nameAffinity(reportName, s.name) });
  }
  if (candidates.length === 0) return null;
  /** 동일 도로번지 후보가 여럿이면 상호·브랜드 유사도 우선, 그다음 거리 */
  candidates.sort((a, b) => {
    if (b.aff !== a.aff) return b.aff - a.aff;
    return a.km - b.km;
  });
  return candidates[0].s;
}

async function main() {
  loadEnvLocal();
  const input = process.argv[2] ? path.resolve(process.argv[2]) : DEFAULT_IN;
  const incoming = JSON.parse(fs.readFileSync(input, "utf8"));
  if (!Array.isArray(incoming)) throw new Error("Report input must be an array");
  let existing = [];
  if (fs.existsSync(REPORTS_OUT)) existing = JSON.parse(fs.readFileSync(REPORTS_OUT, "utf8"));
  if (!Array.isArray(existing)) throw new Error("Private report archive must be an array");
  const byId = new Map(existing.filter((row) => row && row.id).map((row) => [String(row.id), row]));
  const stores = JSON.parse(fs.readFileSync(STORES_PATH, "utf8"));
  if (!Array.isArray(stores)) throw new Error("Store source must be an array");
  // Reports now live in the snapshot rather than stores.sample.json. Reimporting
  // a published new store must not turn it into an edit of a new address match.
  const publishedReports = fs.existsSync(PUBLIC_REPORTS_PATH)
    ? JSON.parse(fs.readFileSync(PUBLIC_REPORTS_PATH, "utf8")) : [];
  if (!Array.isArray(publishedReports)) throw new Error("Public report snapshot must be an array");
  const publishedNewReportIds = new Set(publishedReports.filter((row) =>
    row && row.status === "approved" && row.report_type === "new_store" &&
    typeof row.id === "string" && row.id &&
    (row.store_id == null || String(row.store_id).trim() === "")
  ).map((row) => row.id));
  const cache = loadCache();
  let approved = 0;
  let matched = 0;
  for (const value of incoming) {
    if (!value || typeof value !== "object" || !value.id) continue;
    const row = { ...value };
    byId.set(String(row.id), row);
    if (String(row.status ?? "").trim().toLowerCase() !== "approved") continue;
    approved++;
    // An explicit store reference is kept as an overlay, including approved closures.
    if (row.store_id != null && String(row.store_id).trim()) {
      row.report_type = "edit_request";
      continue;
    }
    const coords = await resolveCoordsForReport(row, process.env.KAKAO_REST_API_KEY ?? "", cache);
    if (!coords) continue; // Export fails closed if an approved new store lacks coordinates.
    row.lat = coords.lat;
    row.lng = coords.lng;
    // Keep existing report IDs/share links. Match only public source stores, not report-derived rows.
    const alreadyPublishedReport = publishedNewReportIds.has(String(row.id)) ||
      stores.some((store) => String(store.id) === `report:${row.id}`);
    const match = alreadyPublishedReport ? null : pickBestMatch(
      stores.filter((store) => !String(store.id).startsWith("report:")),
      locationKeyFromRoad(row.road_address || ""), coords, row.name || ""
    );
    if (match) {
      row.store_id = String(match.id);
      row.report_type = "edit_request";
      matched++;
    }
  }
  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(PRIVATE_DIR, 0o700);
  const rows = [...byId.values()].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  fs.writeFileSync(`${REPORTS_OUT}.tmp`, `${JSON.stringify(rows, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(`${REPORTS_OUT}.tmp`, 0o600);
  fs.renameSync(`${REPORTS_OUT}.tmp`, REPORTS_OUT);
  saveCache(cache);
  const exported = spawnSync(process.execPath,
    ["--import", "tsx", path.join(ROOT, "scripts/exportApprovedReports.ts")],
    { cwd: ROOT, stdio: "inherit" });
  if (exported.status !== 0) process.exit(exported.status ?? 1);
  console.log(`[reports] retained ${rows.length} private rows; ${approved} approved input rows, ${matched} source matches; source stores unchanged`);
}

main().catch(() => {
  console.error("제보 병합 실패: 입력 JSON, 파일 권한, 지오코딩 설정을 확인하세요.");
  process.exitCode = 1;
});
