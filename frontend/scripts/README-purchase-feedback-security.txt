Purchase feedback: private records and atomic duplicate limits

Behavior
- The existing anonymous purchase success/failure buttons and layout are retained.
- GET returns only successCount/failureCount for the last 3 days.
- POST requires a valid device key and a store present in the generated store dataset.
- A successful POST stores the database timestamp. The same device/store cannot
  submit again during the next 24 hours, including changing success to failure.
- A duplicate is HTTP 409 with the original submittedAt/feedbackType and current
  aggregate counts. The UI uses the existing "이미 알려주셨어요." toast, corrects
  its optimistic count and preserves that original timestamp in local storage.
- A device can make at most 6 submission attempts per 60-second window; a request
  source can make at most 30. Limits live in PostgreSQL and are shared by instances.
  429 includes Retry-After. They mitigate abuse; anonymous identity is still
  resettable and does not prove one human/one vote.
- Source IPs are HMACed server-side before reaching the DB. Only the keyed hashes
  enter the rate bucket table. Buckets older than one day are eligible for bounded
  cleanup on subsequent submissions; this is not an exact timed deletion job.
- Existing feedback rows, including null created_at/device_key values, are kept.
  Null timestamps cannot be assigned an invented submission time and are not
  counted in recent totals or the rolling limit. New API writes always include
  the database time and a valid non-null device key.

Server configuration
Set NEXT_PUBLIC_SUPABASE_URL and one of:
  SUPABASE_SECRET_KEY          (sb_secret_..., preferred)
  SUPABASE_SERVICE_ROLE_KEY    (legacy JWT whose role is service_role)
The purchase feedback backend never falls back to anon/publishable keys. Missing
configuration, missing RPCs or database failures return 503, not a pretend success.
Keys belong in local ignored environment files and Vercel server environment
settings. Never use a NEXT_PUBLIC_ prefix for a server key or commit its value.

PURCHASE_FEEDBACK_RATE_LIMIT_SECRET is optional. It can provide a separate HMAC
secret; otherwise the server key is used with a purpose-specific HMAC message.
Changing this secret resets source rate buckets, not existing device/store history.

On Vercel, VERCEL=1 selects x-vercel-forwarded-for, which the platform supplies.
Do not trust caller-supplied X-Forwarded-For on an arbitrary direct server.
https://vercel.com/docs/headers/request-headers#x-vercel-forwarded-for
For self-hosting, configure PURCHASE_FEEDBACK_TRUSTED_IP_HEADER only when the
network restricts origin access to a trusted proxy that overwrites that header.
Without a verified production source header, POST fails closed. Local development
uses a single local-development source bucket and ignores forwarded headers.

Rollout order: do not interrupt the old anonymous-key API
1. Run 0004_purchase_feedback_secure_api.sql. It creates private rate buckets and
   service-role-only aggregate/submit RPCs. It intentionally leaves the old raw
   feedback grants/policies in place until the new server is deployed.
2. Set the server-only key on the target deployment and deploy the new API/client.
3. Check the new GET aggregate route and configuration. Use local PostgreSQL for
   write/duplicate tests. Do not create test feedback in the production database.
4. Run 0005_purchase_feedback_private.sql only after the new API is live. It drops
   both known sets of old public policy names and revokes all raw-table privileges
   from PUBLIC/anon/authenticated, including column privileges. This also protects
   the table if an unknown permissive policy remains.
5. Verify public raw SELECT/INSERT and public RPC execution are denied, while the
   deployed GET endpoint still returns counts. Verify grants/policies as metadata
   or with a bounded read; do not export original feedback or device keys.

Applying only 0004 is a preparation step, not a completed raw-data access fix.
Applying 0005 before the new API is deployed would break the old anon-key backend.
Do not run all pending migrations automatically before following this rollout.
For a fresh environment, run 0003, 0004, 0005 before first deployment with the key.

Rollback
Keep raw access private. Restore/fix the server-backed API/key if there is an issue;
do not restore anonymous raw SELECT/INSERT policies as a routine rollback.
0004 and 0005 are rerunnable, preserve feedback rows, and do not backfill invented
timestamps or delete historical feedback.

Atomicity
consume_purchase_feedback_limit uses INSERT ... ON CONFLICT DO UPDATE on one
device bucket row. PostgreSQL holds that row lock until the entire submit RPC
transaction commits, so checking the last submission and inserting happen while
other requests for that device wait. The source bucket is always locked first,
followed by the device bucket. Different client IPs cannot avoid the device lock.
Only service_role can execute these functions. Browser roles have no direct RPC
path around API validation, source hashing or the store-existence check.

Local verification (run from frontend)
  node --import tsx scripts/verify-purchase-feedback-db.ts
  node --conditions=react-server --import tsx scripts/verify-purchase-feedback-api.ts

The first script uses PGlite, no network or production data. It exercises actual
PostgreSQL functions, grants, RLS and time windows. PGlite queues one connection;
its batched-request check is not a separate-session concurrency stress test.
The second script injects a fake backend and fetch for HTTP/client contracts.
The react-server condition allows importing the server-only backend module for
configuration tests outside Next. It makes no live requests.
