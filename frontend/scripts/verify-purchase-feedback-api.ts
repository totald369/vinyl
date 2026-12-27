/** No live requests. Run: node --conditions=react-server --import tsx scripts/verify-purchase-feedback-api.ts */
import assert from "node:assert/strict";
import {
  createPurchaseFeedbackHandlers,
  getPurchaseFeedbackRequestSource,
  type PurchaseFeedbackBackend
} from "../lib/server/purchaseFeedbackService";
import { getPurchaseFeedbackBackend } from "../lib/supabase/purchaseFeedbackServer";
import { submitPurchaseFeedback } from "../lib/purchaseFeedbackClient";
import { getOrCreateDeviceKey } from "../lib/purchaseFeedbackDeviceKey";
import {
  hasSubmittedPurchaseFeedback,
  markPurchaseFeedbackSubmitted,
  readPurchaseFeedbackSubmission
} from "../lib/purchaseFeedbackStorage";

const url = "https://www.trashbagmap.com/api/stores/valid/purchase-feedback";
const validBody = { feedbackType: "success", deviceKey: "test-device-key" };
const submittedAt = "2026-12-05T01:02:03.000Z";
const created = { status: "created", successCount: 3, failureCount: 1, submittedAt, feedbackType: "success" };

function request(body: unknown = validBody, headers: Record<string, string> = {}) {
  return new Request(url, {
    method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body)
  });
}

function harness(result: unknown = created) {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const backend: PurchaseFeedbackBackend = {
    rateLimitSecret: "local-test-only-secret",
    rpc: async (name, args) => { calls.push({ name, args }); return { data: result, error: null }; }
  };
  const handlers = createPurchaseFeedbackHandlers({
    getBackend: () => backend,
    getStore: (id) => id === "valid" ? { name: "테스트점", roadAddress: "테스트로 1", address: "테스트동 2" } : undefined,
    getRequestSource: () => "203.0.113.42"
  });
  return { calls, backend, handlers };
}

async function main() {
  let passed = 0;
  const verify = async (name: string, run: () => Promise<void>) => {
    await run(); passed++; console.log(`PASS ${name}`);
  };

  await verify("a missing server key fails closed instead of falling back to a public key", async () => {
    const keys = ["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY", "SUPABASE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"] as const;
    const previous = keys.map((key) => process.env[key]);
    try {
      process.env.NEXT_PUBLIC_SUPABASE_URL = "https://test.supabase.co";
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY = "sb_publishable_test-only-public-key";
      delete process.env.SUPABASE_SECRET_KEY;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      assert.equal(getPurchaseFeedbackBackend(), null);
      process.env.SUPABASE_SECRET_KEY = "sb_publishable_not-a-secret";
      assert.equal(getPurchaseFeedbackBackend(), null);
      process.env.SUPABASE_SECRET_KEY = `sb_secret_${"x".repeat(40)}`;
      assert.ok(getPurchaseFeedbackBackend());
    } finally {
      keys.forEach((key, index) => {
        if (previous[index] === undefined) delete process.env[key];
        else process.env[key] = previous[index];
      });
    }
    const handlers = createPurchaseFeedbackHandlers({
      getBackend: () => null,
      getStore: () => { throw new Error("must not reach dataset or database"); },
      getRequestSource: () => "203.0.113.42"
    });
    for (const response of [await handlers.GET(new Request(url), "valid"), await handlers.POST(request(), "valid")]) {
      assert.equal(response.status, 503);
      assert.deepEqual(await response.json(), { error: "feedback_unavailable" });
    }
  });

  await verify("invalid or missing inputs and unknown stores do not call the database", async () => {
    const { handlers, calls } = harness();
    for (const body of [null, [], {}, { feedbackType: "other", deviceKey: "valid-device" },
      { feedbackType: "success" }, { ...validBody, deviceKey: "" },
      { ...validBody, deviceKey: "x".repeat(129) }, { ...validBody, deviceKey: "contains spaces" }]) {
      assert.equal((await handlers.POST(request(body), "valid")).status, 400);
    }
    assert.equal((await handlers.POST(request(), "missing")).status, 404);
    assert.equal((await handlers.POST(request(), " ")).status, 400);
    assert.equal((await handlers.GET(new Request(url), "missing")).status, 404);
    assert.equal(calls.length, 0);
  });

  await verify("content type, origin, malformed JSON and both body-size paths are checked", async () => {
    const { handlers, calls } = harness();
    assert.equal((await handlers.POST(request(validBody, { "content-type": "text/plain" }), "valid")).status, 415);
    assert.equal((await handlers.POST(request(validBody, { origin: "https://other.example" }), "valid")).status, 403);
    assert.equal((await handlers.POST(new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body: "{" }), "valid")).status, 400);
    assert.equal((await handlers.POST(request(validBody, { "content-length": "4097" }), "valid")).status, 413);
    assert.equal((await handlers.POST(request({ ...validBody, extra: "가".repeat(2000) }), "valid")).status, 413);
    const body = new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(4097)); controller.close(); } });
    const streamed = new Request(url, { method: "POST", headers: { "content-type": "application/json" }, body, duplex: "half" } as RequestInit & { duplex: string });
    assert.equal((await handlers.POST(streamed, "valid")).status, 413);
    assert.equal(calls.length, 0);
  });

  await verify("GET exposes only aggregates even when the backend contains private fields", async () => {
    const { handlers, calls } = harness({ successCount: 8, failureCount: 2, device_key: "private", store_id: "private", created_at: "private" });
    const response = await handlers.GET(new Request(url), "valid");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { successCount: 8, failureCount: 2 });
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(calls[0].name, "purchase_feedback_stats");
  });

  await verify("successful submission hashes the request source and returns only allowed fields", async () => {
    const { handlers, calls } = harness({ ...created, device_key: "private", source_hash: "private", other: "private" });
    const response = await handlers.POST(request(validBody, { origin: "https://www.trashbagmap.com" }), "valid");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      successCount: 3, failureCount: 1, persisted: true, duplicate: false, submittedAt, feedbackType: "success"
    });
    assert.equal(calls[0].name, "submit_purchase_feedback_with_reason");
    assert.equal(calls[0].args.p_failure_reason, null);
    assert.equal(calls[0].args.p_failure_reason_detail, null);
    assert.match(String(calls[0].args.p_source_hash), /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(calls).includes("203.0.113.42"));
    assert.ok(!JSON.stringify(calls).includes("local-test-only-secret"));
    assert.equal(calls[0].args.p_device_key, validBody.deviceKey);
  });

  await verify("GET, created and duplicate responses expose only distinct visible categories", async () => {
    const expiresAt = new Date(Date.now() + 3600000).toISOString();
    const failureReasons = [
      { reason: "other", expiresAt, count: 2, failure_reason_detail: "private" },
      { reason: "closed", expiresAt: null, count: 4, store_id: "private", device_key: "private" },
      { reason: "closed", expiresAt: null, count: 4 },
      { reason: "out_of_stock", expiresAt: new Date(Date.now() - 5000).toISOString(), count: 3 },
      { reason: "size_or_district_mismatch", expiresAt: null },
      { reason: "untrusted", expiresAt: null }
    ];
    for (const status of ["created", "duplicate"]) {
      const { handlers } = harness({ ...created, status, failureReasons });
      for (const res of [await handlers.GET(new Request(url), "valid"), await handlers.POST(request(), "valid")]) {
        const body = await res.json();
        assert.deepEqual(body.failureReasons, [
          { reason: "closed", expiresAt: null, count: 4 },
          { reason: "other", expiresAt, count: 2 }
        ]);
        assert.ok(!JSON.stringify(body).includes("private"));
      }
    }
  });

  await verify("legacy and invalid reason counts never invent a headcount or hide valid notices", async () => {
    const expiresAt = new Date(Date.now() + 3600000).toISOString();
    for (const count of [undefined, null, -1, 0, 1.5, "2", Number.MAX_SAFE_INTEGER + 1, { device_key: "private" }]) {
      const { handlers } = harness({ ...created, failureReasons: [
        { reason: "not_sold", expiresAt: null, count }, { reason: "out_of_stock", expiresAt, count }
      ] });
      const response = await handlers.GET(new Request(url), "valid");
      assert.deepEqual((await response.json()).failureReasons, [
        { reason: "not_sold", expiresAt: null }, { reason: "out_of_stock", expiresAt }
      ]);
    }
  });

  await verify("each failure reason reaches the private RPC and detail is trimmed only for other", async () => {
    for (const reason of ["out_of_stock", "not_sold", "closed", "size_or_district_mismatch", "other"]) {
      const { handlers, calls } = harness({ ...created, feedbackType: "failure", failure_reason_detail: "private" });
      const response = await handlers.POST(request({
        ...validBody, feedbackType: "failure", failureReason: reason, storeName: "spoof", roadAddress: "spoof",
        ...(reason === "other" ? { failureReasonDetail: "  결제가 안 됐어요  " } : {})
      }), "valid");
      assert.equal(response.status, 200);
      assert.equal(calls.length, 1);
      const needsReport = reason === "closed" || reason === "not_sold";
      assert.equal(calls[0].name, needsReport ? "submit_purchase_feedback_report" : "submit_purchase_feedback_with_reason");
      assert.equal(calls[0].args.p_failure_reason, reason);
      if (needsReport) {
        assert.equal(calls[0].args.p_store_name, "테스트점");
        assert.equal(calls[0].args.p_store_address, "테스트로 1");
        assert.ok(!("p_failure_reason_detail" in calls[0].args));
      } else {
        assert.equal(calls[0].args.p_failure_reason_detail, reason === "other" ? "결제가 안 됐어요" : null);
        assert.ok(!("p_store_name" in calls[0].args));
      }
      assert.deepEqual(await response.json(), {
        successCount: 3, failureCount: 1, persisted: true, duplicate: false, submittedAt, feedbackType: "failure"
      });
    }
  });

  await verify("failure reasons are required, constrained and never accepted on successful purchases", async () => {
    const { handlers, calls } = harness();
    const failure = { ...validBody, feedbackType: "failure" };
    const invalid = [
      failure, { ...failure, failureReason: null }, { ...failure, failureReason: "unknown" },
      { ...failure, failureReason: ["closed"] },
      { ...failure, failureReason: "other" },
      { ...failure, failureReason: "other", failureReasonDetail: "   " },
      { ...failure, failureReason: "other", failureReasonDetail: 7 },
      { ...failure, failureReason: "other", failureReasonDetail: "가".repeat(201) },
      { ...failure, failureReason: "other", failureReasonDetail: "hello\u0000world" },
      { ...failure, failureReason: "closed", failureReasonDetail: "extra" },
      { ...validBody, failureReason: "closed" },
      { ...validBody, failureReasonDetail: "extra" },
      { ...validBody, failureReason: null }
    ];
    for (const body of invalid) assert.equal((await handlers.POST(request(body), "valid")).status, 400);
    assert.equal(calls.length, 0);
    const boundary = await handlers.POST(request({ ...failure, failureReason: "other", failureReasonDetail: "가".repeat(200) }), "valid");
    assert.equal(boundary.status, 200);
    assert.equal(calls.length, 1);
  });

  await verify("server duplicates carry the original time/type and authoritative counts", async () => {
    const { handlers } = harness({ ...created, status: "duplicate", feedbackType: "failure" });
    const response = await handlers.POST(request(), "valid");
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), {
      error: "already_submitted", persisted: false, duplicate: true,
      successCount: 3, failureCount: 1, submittedAt, feedbackType: "failure"
    });
  });

  await verify("rate limiting returns 429 and retry timing without claiming persistence", async () => {
    const { handlers } = harness({ status: "rate_limited", retryAfter: 22 });
    const response = await handlers.POST(request(), "valid");
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("retry-after"), "22");
    assert.deepEqual(await response.json(), { error: "rate_limited", retryAfter: 22 });
  });

  await verify("database failures and malformed responses cannot be reported as saved", async () => {
    for (const result of [null, { status: "created" }, { ...created, submittedAt: "bad" }, { ...created, successCount: -1 }]) {
      assert.equal((await harness(result).handlers.POST(request(), "valid")).status, 503);
    }
    const { backend } = harness();
    backend.rpc = async () => ({ data: null, error: { code: "private_database_error" } });
    const handlers = createPurchaseFeedbackHandlers({ getBackend: () => backend, getStore: () => ({ name: "test" }), getRequestSource: () => "203.0.113.42" });
    const response = await handlers.POST(request(), "valid");
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "feedback_unavailable" });
  });

  await verify("only configured trusted IP headers can define production rate buckets", async () => {
    const req = new Request(url, { headers: { "x-forwarded-for": "198.51.100.2", "x-vercel-forwarded-for": "203.0.113.42" } });
    assert.equal(getPurchaseFeedbackRequestSource(req, { NODE_ENV: "production" }), null);
    assert.equal(getPurchaseFeedbackRequestSource(req, { NODE_ENV: "production", VERCEL: "1" }), "203.0.113.42");
    assert.equal(getPurchaseFeedbackRequestSource(req, { NODE_ENV: "production", PURCHASE_FEEDBACK_TRUSTED_IP_HEADER: "x-forwarded-for" }), "198.51.100.2");
    assert.equal(getPurchaseFeedbackRequestSource(new Request(url), { NODE_ENV: "production", VERCEL: "1" }), null);
    assert.equal(getPurchaseFeedbackRequestSource(req, { NODE_ENV: "development" }), "local-development");
    const v6 = new Request(url, { headers: { "x-vercel-forwarded-for": "2001:0db8:0:0:0:0:0:1" } });
    assert.equal(getPurchaseFeedbackRequestSource(v6, { NODE_ENV: "production", VERCEL: "1" }), "2001:db8::1");
  });

  await verify("client parses duplicate responses as a known outcome and rejects backend failures", async () => {
    const originalFetch = globalThis.fetch;
    try {
      globalThis.fetch = async () => Response.json({ ...created, status: undefined, error: "already_submitted", duplicate: true, persisted: false }, { status: 409 });
      const duplicate = await submitPurchaseFeedback("valid", "failure", "test-device");
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.persisted, false);
      assert.equal(duplicate.feedbackType, "success");
      assert.equal(duplicate.submittedAt, submittedAt);
      globalThis.fetch = async () => Response.json({ error: "feedback_unavailable" }, { status: 503 });
      await assert.rejects(submitPurchaseFeedback("valid", "success", "test-device"), /feedback_unavailable/);
      globalThis.fetch = async () => Response.json({ successCount: 0, failureCount: 0, persisted: false });
      await assert.rejects(submitPurchaseFeedback("valid", "success", "test-device"), /invalid response/);
    } finally { globalThis.fetch = originalFetch; }
  });

  await verify("local cooldown preserves server submission time instead of extending it on duplicates", async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    const originalNow = Date.now;
    const values = new Map<string, string>();
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      localStorage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value) }
    } });
    try {
      const now = originalNow();
      const originalSubmission = new Date(now - 23 * 60 * 60 * 1000).toISOString();
      markPurchaseFeedbackSubmitted("clock-test", "failure", originalSubmission);
      assert.equal(readPurchaseFeedbackSubmission("clock-test")?.submittedAt, originalSubmission);
      assert.equal(hasSubmittedPurchaseFeedback("clock-test"), true);
      Date.now = () => now + 2 * 60 * 60 * 1000;
      assert.equal(hasSubmittedPurchaseFeedback("clock-test"), false);
    } finally {
      Date.now = originalNow;
      if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  await verify("blocked browser storage still supports a stable session device and cooldown", async () => {
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
    Object.defineProperty(globalThis, "window", { configurable: true, value: {
      localStorage: { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } }
    } });
    try {
      const first = getOrCreateDeviceKey();
      assert.match(first, /^[A-Za-z0-9_-]{8,128}$/);
      assert.equal(getOrCreateDeviceKey(), first);
      markPurchaseFeedbackSubmitted("storage-test", "success");
      assert.equal(hasSubmittedPurchaseFeedback("storage-test"), true);
    } finally {
      if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });

  console.log(`PASS: ${passed} purchase-feedback API/client contracts (no live requests)`);
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
