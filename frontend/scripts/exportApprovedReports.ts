import fs from "node:fs";
import path from "node:path";
import { projectApprovedReports } from "../lib/publicReports";

const root = path.resolve(__dirname, "..");
const source = path.join(root, ".private", "reports_rows.json");
const destination = path.join(root, "data", "reports-approved.json");

try {
  const rows = JSON.parse(fs.readFileSync(source, "utf8"));
  const approved = projectApprovedReports(rows);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const temporary = `${destination}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(approved, null, 2)}\n`, { mode: 0o644 });
  fs.renameSync(temporary, destination);
  console.log(`[reports] exported ${approved.length} approved public rows; private source retained`);
} catch (error) {
  console.error(`[reports] export failed: ${error instanceof SyntaxError ? "invalid private JSON" : error instanceof Error ? error.message : "invalid input"}`);
  process.exitCode = 1;
}
