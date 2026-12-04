# Store query artifacts

`npm run build` and `npm run data:build-cache` merge the source data and build
`data/store-index/`. These server-only generated files are ignored by Git and
included in Next serverless output tracing. Keep the existing merged cache for
sitemap and nationwide overview generation.

Reports are read exclusively from the reviewed `data/reports-approved.json`
snapshot. Raw exports are private and are not required at build or runtime.
See [private report imports](README-private-reports.md) for the approval/export workflow.

To refresh the index from an existing merged cache without changing reports or
source data, run from `frontend`:

```sh
node --import tsx scripts/build-store-artifacts.ts
```

The reader loads only intersecting geographic tiles for nearby searches, small
ID/short-code locators for single stores, and precomputed references for regions.
Search strings and fine grid buckets are computed at build time. Nationwide text
fallback still scans all tiles when nearby matches cannot fill a page.

Repeated global text matches are cached with a limit of 8,000 rows and 16 queries
to avoid rescanning all tiles on pagination. Region response and global match keys
include the dataset generation. Tile/locator/reference caches have byte budgets. Completed generations remain
available while active requests finish; a new manifest replaces the old one
atomically. A clean deployment contains only the freshly built generation.

Development can fall back to the merged cache when artifacts are missing.
Production requires generated artifacts and reports a server error if they are
missing or invalid. Build artifacts together with the code; when preprocessing
or the on-disk format changes, bump `STORE_ARTIFACT_VERSION`.

Verify the generated data (requires the existing Node dependencies):

```sh
NODE_PATH=./node_modules/next/dist/compiled node --conditions=react-server --import tsx scripts/verify-store-artifacts.ts
```
