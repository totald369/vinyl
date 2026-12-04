import fs from "node:fs";
import path from "node:path";

/** Copy CLI code only. Never copy real report rows, environment files or store datasets. */
export function prepareReportCliFixture(root: string, frontendRoot: string): void {
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(root, "lib"), { recursive: true });
  fs.mkdirSync(path.join(root, "public/data"), { recursive: true });
  for (const name of ["exportApprovedReports.ts", "importReportsCsv.ts", "merge-reports-into-stores.mjs", "geocode-reports-rows.mjs"]) {
    fs.copyFileSync(path.join(frontendRoot, "scripts", name), path.join(root, "scripts", name));
  }
  for (const name of ["publicReports.ts", "reportApproval.ts"]) {
    fs.copyFileSync(path.join(frontendRoot, "lib", name), path.join(root, "lib", name));
  }
  fs.symlinkSync(path.join(frontendRoot, "node_modules"), path.join(root, "node_modules"), "dir");
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({
    compilerOptions: { baseUrl: ".", paths: { "@/*": ["./*"] } }
  }));
}
