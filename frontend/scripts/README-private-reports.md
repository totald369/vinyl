# Private report imports and public store data

Report forms still submit reports for review. Administrator approval is required
before a report can affect a store, product flag, verification badge or closure.
The map and public APIs use a reviewed snapshot; they never read the raw archive.

## Files and responsibilities

- `.private/reports_rows.json` is the local raw archive. It retains pending,
  rejected and approved rows, detailed addresses and messages. It is ignored by
  Git, stored outside `public/`, and written with directory/file modes 0700/0600.
- `data/reports-approved.json` is the versioned publication snapshot. It contains
  approved rows and an explicit allowlist of public store fields only. Free-text
  messages, detailed-address fields, unknown fields and exact submission times
  are omitted. Approved closures contain only the fixed `[closed]` marker.
- Existing approved report IDs are preserved so deterministic store IDs and share
  codes continue to work.
- `public/data/stores.*.json` remains public-source data. Report import commands
  do not permanently change those files. Reports are combined with them at build
  time, so changing approval back to pending/rejected also removes the overlay.
- `_activity_reflected_reports.json` contains only already-reflected report IDs;
  `activities.json` keeps the existing public aggregate activity feed.

Raw archives belong in the private database or a private local backup. Do not
upload them to GitHub, Vercel assets, issue attachments or logs. This setup does
not require the raw archive to be available in a deployment.

## Import and publish

Run these commands in `frontend` after reviewing statuses in the source export:

```sh
npm run data:import-reports-csv -- /private/path/reports_rows.csv
# Or keep the existing JSON import command:
node scripts/merge-reports-into-stores.mjs /private/path/reports_rows.json
```

Both commands upsert the private archive by report ID and regenerate the approved
snapshot. They keep unapproved records private. JSON import retains existing
address matching and fills missing coordinates for approved reports when the
Kakao REST key is configured. A match is stored as an approved reference to the
existing store, rather than overwriting the public source.

If an approved new store still lacks required coordinates, export stops and the
previous public snapshot remains intact. The newly imported raw rows remain in
the private archive so the issue can be fixed without re-entering data.

```sh
# Only approved rows with missing coordinates are geocoded.
node scripts/geocode-reports-rows.mjs

# Refresh after a local administrative status update.
node --import tsx scripts/exportApprovedReports.ts

# Rebuild public data, region summaries, lookup indexes and aggregate activities.
npm run data:build-cache
```

Review and commit `data/reports-approved.json` and intended public activity
changes. A clean deployment can run `npm run build` with no `.private` directory.
The build deliberately does not automatically import local raw files: the
reviewed snapshot is the publication boundary. Invalid snapshots fail the build
instead of silently dropping or exposing reports.

The imports are upserts, not full replacements. A report removed from an export
is not automatically revoked; explicitly import its pending/rejected status.
After revoking approval, export and rebuild to remove its effects.

## Moving an existing raw archive

Before removing the legacy `public/data/reports_rows.json`, copy its exact bytes
to `.private/reports_rows.json`, verify the copy and set the permissions above.
Never overwrite a different existing private archive. Export the approved
snapshot and verify shared links before deleting the old public copy.

`.gitignore` prevents normal future additions of `.private/`, `reports_rows*.csv`,
`reports_rows*.json` and environment files, while keeping `.env.example` tracked.
It does not erase previously committed files or protect forced additions.
Deleting the old file in a commit removes it from the current branch after that
commit is pushed. Historical commits, forks and existing clones need separate
review if sensitive contents are found; local migration does not remove them.

## Verification

```sh
node --import tsx scripts/verify-report-approval.ts
node --import tsx scripts/verify-report-privacy.ts
```

Tests use synthetic records only. They check approval transitions, redaction,
fixed closure markers, stable share codes, unchanged source data, private file
permissions, CSV/JSON imports, geocoding skips and revocation of matched overlays.
After a production build, verify that server trace files do not include
`.private/` or the old raw `reports_rows.json`.
