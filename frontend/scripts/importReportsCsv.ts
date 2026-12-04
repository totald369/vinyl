/**
 * Supabase 등에서 내보낸 reports_rows.csv 를 .private/reports_rows.json 에 비공개로 병합하고 승인된 공개 snapshot을 갱신합니다.
 * 동일 id는 CSV 내용으로 덮어씁니다(upsert).
 *
 * 승인(approved) 제보 activity 는 CSV import 시점이 아니라
 * `npm run data:build-cache` 또는 `npm run build` 반영 시 자동 기록됩니다.
 *
 * 사용 (frontend 디렉터리):
 *   npm run data:import-reports-csv -- /path/to/reports_rows.csv
 *   npx tsx scripts/importReportsCsv.ts   # 기본: ~/Downloads/reports_rows.csv
 */

import fs from "fs";
import os from "os";
import path from "path";
import { spawnSync } from "node:child_process";

const ROOT = path.join(__dirname, "..");
const PRIVATE_DIR = path.join(ROOT, ".private");
const OUT = path.join(PRIVATE_DIR, "reports_rows.json");
const DEFAULT_CSV = path.join(os.homedir(), "Downloads/reports_rows.csv");

type ReportJsonRow = {
  id: string;
  report_type: string;
  store_id: string | null;
  name: string;
  road_address: string;
  detail_address: string;
  lat: number | null;
  lng: number | null;
  has_trash_bag: boolean;
  has_special_bag: boolean;
  has_large_waste_sticker: boolean;
  message?: string;
  status: string;
  created_at: string;
};

const EXPECTED = [
  "id",
  "report_type",
  "store_id",
  "name",
  "road_address",
  "detail_address",
  "lat",
  "lng",
  "has_trash_bag",
  "has_special_bag",
  "has_large_waste_sticker",
  "message",
  "status",
  "created_at"
] as const;

function parseCsv(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let i = 0;
  let inQuotes = false;
  while (i < content.length) {
    const c = content[i]!;
    if (inQuotes) {
      if (c === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"') {
      inQuotes = true;
      i++;
      continue;
    }
    if (c === ",") {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (c === "\n" || c === "\r") {
      row.push(field);
      field = "";
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
      if (c === "\r" && content[i + 1] === "\n") i += 2;
      else i++;
      continue;
    }
    field += c;
    i++;
  }
  row.push(field);
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

/** CSV·제보 입력에서 자주 나오는 화성 봉담 구역 오타 정리 + 경기 → 경기도 */
function normalizeRoadAddress(raw: string): string {
  let s = raw.trim();
  s = s.replace(/경기(?:도)?\s*화성시\s*효행구\s+/gi, "경기도 화성시 ");
  if (/^경기\s/.test(s) && !/^경기도/.test(s)) {
    s = s.replace(/^경기\s/, "경기도 ");
  }
  return s.trim();
}

function parseBool(cell: string): boolean {
  const t = cell.trim().toLowerCase();
  return t === "true" || t === "1" || t === "yes";
}

function parseNum(cell: string): number | null {
  const t = cell.trim();
  if (t === "") return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}

function rowFromCells(
  header: string[],
  cells: string[]
): ReportJsonRow | null {
  const map = new Map<string, string>();
  header.forEach((h, j) => {
    map.set(h.trim().toLowerCase(), cells[j] ?? "");
  });
  const id = (map.get("id") ?? "").trim();
  if (!id) return null;

  const storeRaw = (map.get("store_id") ?? "").trim();
  const lat = parseNum(map.get("lat") ?? "");
  const lng = parseNum(map.get("lng") ?? "");

  const out: ReportJsonRow = {
    id,
    report_type: (map.get("report_type") ?? "").trim() || "new_store",
    store_id: storeRaw === "" ? null : storeRaw,
    name: (map.get("name") ?? "").trim(),
    road_address: normalizeRoadAddress(map.get("road_address") ?? ""),
    detail_address: (map.get("detail_address") ?? "").trim(),
    lat,
    lng,
    has_trash_bag: parseBool(map.get("has_trash_bag") ?? ""),
    has_special_bag: parseBool(map.get("has_special_bag") ?? ""),
    has_large_waste_sticker: parseBool(map.get("has_large_waste_sticker") ?? ""),
    status: (map.get("status") ?? "").trim() || "pending",
    created_at: (map.get("created_at") ?? "").trim() || ""
  };
  const msg = (map.get("message") ?? "").trim();
  if (msg) out.message = msg;
  return out;
}

function loadExisting(): ReportJsonRow[] {
  if (!fs.existsSync(OUT)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(OUT, "utf8")) as unknown;
    if (!Array.isArray(parsed)) throw new Error("Invalid archive");
    return parsed as ReportJsonRow[];
  } catch {
    throw new Error("Private archive is invalid; refusing to replace existing rows");
  }
}

function main() {
  const csvPath = path.resolve(process.argv[2] || DEFAULT_CSV);
  if (!fs.existsSync(csvPath)) {
    console.error(`CSV not found: ${csvPath}`);
    process.exit(1);
  }
  const body = fs.readFileSync(csvPath, "utf8");
  const table = parseCsv(body.replace(/^\uFEFF/, ""));
  if (!table.length) {
    console.error("CSV is empty");
    process.exit(1);
  }
  const header = table[0]!.map((h) => h.trim().toLowerCase());
  for (let k = 0; k < EXPECTED.length; k++) {
    if (header[k] !== EXPECTED[k]) {
      console.warn(
        `Header column ${k}: expected "${EXPECTED[k]}", got "${header[k]}". Matching by name only.`
      );
      break;
    }
  }

  const byHeader = [...EXPECTED].every((col) => header.includes(col));
  if (!byHeader) {
    console.error(
      `CSV header must include: ${EXPECTED.join(", ")}\ngot: ${header.join(", ")}`
    );
    process.exit(1);
  }

  const existing = loadExisting();
  const byId = new Map<string, ReportJsonRow>();
  for (const r of existing) {
    if (r?.id) byId.set(r.id, r);
  }

  let upserted = 0;
  for (let r = 1; r < table.length; r++) {
    const cells = table[r]!;
    if (!cells.some((c) => c.trim() !== "")) continue;
    const row = rowFromCells(header, cells);
    if (!row) {
      console.warn(`Skip row ${r + 1}: missing id`);
      continue;
    }
    byId.set(row.id, row);
    upserted++;
  }

  const merged = [...byId.values()].sort((a, b) =>
    (b.created_at || "").localeCompare(a.created_at || "")
  );

  fs.mkdirSync(PRIVATE_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(PRIVATE_DIR, 0o700);
  fs.writeFileSync(`${OUT}.tmp`, `${JSON.stringify(merged, null, 2)}\n`, { mode: 0o600 });
  fs.chmodSync(`${OUT}.tmp`, 0o600);
  fs.renameSync(`${OUT}.tmp`, OUT);
  console.log(`[reports] retained ${merged.length} private rows (${upserted} imported)`);
  const exported = spawnSync(process.execPath,
    ["--import", "tsx", path.join(ROOT, "scripts/exportApprovedReports.ts")],
    { cwd: ROOT, stdio: "inherit" });
  if (exported.status !== 0) process.exit(exported.status ?? 1);
}

try { main(); } catch {
  console.error("제보 CSV import 실패: 입력 형식과 비공개 원본 파일을 확인하세요. 기존 공개 snapshot은 유지됩니다.");
  process.exitCode = 1;
}
