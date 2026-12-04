import { isApprovedReport } from "./reportApproval";
import type { RawReportRow } from "./reportStores";

/** Only fields deliberately approved for the public store dataset may leave the private export. */
export type PublicApprovedReport = {
  id: string;
  report_type: "new_store" | "edit_request";
  store_id: string | null;
  name: string;
  road_address: string;
  lat: number | null;
  lng: number | null;
  has_trash_bag: boolean;
  has_special_bag: boolean;
  has_large_waste_sticker: boolean;
  status: "approved";
  created_at: string;
  message?: "[closed]";
};

const PUBLIC_FIELDS = new Set([
  "id", "report_type", "store_id", "name", "road_address", "lat", "lng",
  "has_trash_bag", "has_special_bag", "has_large_waste_sticker", "status", "created_at", "message"
]);

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function coordinate(value: unknown, limit: number): number | null {
  if (value == null || value === "") return null;
  const number = Number(value);
  if (!Number.isFinite(number) || Math.abs(number) > limit) return null;
  return number;
}

/** Free-text messages, detailed addresses and unknown fields are never copied. */
export function projectApprovedReports(input: unknown): PublicApprovedReport[] {
  if (!Array.isArray(input)) throw new Error("Private reports must be an array");
  const result: PublicApprovedReport[] = [];
  const ids = new Set<string>();
  for (const value of input) {
    if (!value || typeof value !== "object" || !isApprovedReport(value as RawReportRow)) continue;
    const row = value as RawReportRow;
    const id = text(row.id);
    const reportType = text(row.report_type) || "new_store";
    const storeId = text(row.store_id) || null;
    const lat = coordinate(row.lat, 90);
    const lng = coordinate(row.lng, 180);
    if (!id || ids.has(id) || (reportType !== "new_store" && reportType !== "edit_request")) {
      throw new Error("Approved report has an invalid or duplicate ID/type");
    }
    if ((reportType === "edit_request" && !storeId) ||
      (!storeId && (!text(row.name) || !text(row.road_address) || lat == null || lng == null))) {
      throw new Error("Approved report is missing required public store fields");
    }
    ids.add(id);
    const created = text(row.created_at);
    const published: PublicApprovedReport = {
      id, report_type: reportType, store_id: storeId,
      name: text(row.name), road_address: text(row.road_address), lat, lng,
      has_trash_bag: row.has_trash_bag === true,
      has_special_bag: row.has_special_bag === true,
      has_large_waste_sticker: row.has_large_waste_sticker === true,
      status: "approved", created_at: /^\d{4}-\d{2}-\d{2}/.test(created) ? created.slice(0, 10) : ""
    };
    if (reportType === "edit_request" && text(row.message).toLowerCase().startsWith("[closed]")) {
      published.message = "[closed]";
    }
    result.push(published);
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}

/** A deployment must not silently accept a raw export in place of the public snapshot. */
export function parseApprovedReportSnapshot(input: unknown): PublicApprovedReport[] {
  if (!Array.isArray(input)) throw new Error("Approved reports snapshot must be an array");
  for (const row of input) {
    if (!row || typeof row !== "object" || row.status !== "approved" ||
      Object.keys(row).some((key) => !PUBLIC_FIELDS.has(key)) ||
      (row.message !== undefined && row.message !== "[closed]")) {
      throw new Error("Approved reports snapshot contains non-public fields or an unapproved row");
    }
  }
  return projectApprovedReports(input);
}
