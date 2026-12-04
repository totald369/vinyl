import fs from "node:fs";
import path from "node:path";
import { parseApprovedReportSnapshot } from "./publicReports";

/** Build and runtime read only the reviewed public snapshot, never private exports. */
export function readApprovedReports(root = process.cwd()) {
  const filename = path.join(root, "data", "reports-approved.json");
  return parseApprovedReportSnapshot(JSON.parse(fs.readFileSync(filename, "utf8")));
}
