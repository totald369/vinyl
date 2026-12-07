/** In-memory HTTP responses only; never writes a real purchase feedback row. */
import assert from "node:assert/strict";
import {
  getCachedPurchaseFeedbackStats,
  getPurchaseFeedbackStats,
  primePurchaseFeedbackStats,
  submitPurchaseFeedback
} from "../lib/purchaseFeedbackClient";

async function main() {
  const originalFetch = globalThis.fetch;
  let passed = 0;
  const verify = async (name: string, run: () => Promise<void>) => {
    await run();
    passed++;
    console.log(`PASS ${name}`);
  };
  const result = {
    successCount: 0,
    failureCount: 1,
    persisted: true,
    duplicate: false,
    submittedAt: "2026-12-07T00:00:00Z",
    feedbackType: "failure"
  };
  try {
    await verify("failure submission sends the reason and optional private detail together", async () => {
      let payload: Record<string, unknown> | null = null;
      globalThis.fetch = async (_url, init) => {
        payload = JSON.parse(String(init?.body));
        return Response.json(result);
      };
      const saved = await submitPurchaseFeedback("store-1", "failure", "test-device", {
        failureReason: "other", failureReasonDetail: "원하는 봉투를 찾지 못했어요"
      });
      assert.deepEqual(payload, {
        feedbackType: "failure", deviceKey: "test-device",
        failureReason: "other", failureReasonDetail: "원하는 봉투를 찾지 못했어요"
      });
      assert.equal(saved.persisted, true);
      assert.equal(saved.failureCount, 1);
    });
    await verify("success submission never sends failure metadata", async () => {
      let payload: Record<string, unknown> | null = null;
      globalThis.fetch = async (_url, init) => {
        payload = JSON.parse(String(init?.body));
        return Response.json({ ...result, feedbackType: "success", successCount: 1, failureCount: 0 });
      };
      await submitPurchaseFeedback("store-1", "success", "test-device", { failureReason: "closed" });
      assert.deepEqual(payload, { feedbackType: "success", deviceKey: "test-device" });
    });
    await verify("a database duplicate is represented without pretending it is a new answer", async () => {
      globalThis.fetch = async () => Response.json({
        ...result, error: "already_submitted", duplicate: true, persisted: false
      }, { status: 409 });
      const duplicate = await submitPurchaseFeedback("store-1", "failure", "test-device", { failureReason: "not_sold" });
      assert.equal(duplicate.persisted, false);
      assert.equal(duplicate.duplicate, true);
      assert.equal(duplicate.failureCount, 1);
    });
    await verify("failed or malformed responses cannot be mistaken for saved feedback", async () => {
      globalThis.fetch = async () => Response.json({ error: "feedback_unavailable" }, { status: 503 });
      await assert.rejects(submitPurchaseFeedback("store-1", "failure", "test-device", { failureReason: "out_of_stock" }), /feedback_unavailable/);
      globalThis.fetch = async () => Response.json({ ...result, persisted: false });
      await assert.rejects(submitPurchaseFeedback("store-1", "failure", "test-device", { failureReason: "out_of_stock" }), /invalid response/);
    });
    await verify("simultaneous aggregate requests share one network call", async () => {
      let requests = 0;
      let resolveResponse: ((response: Response) => void) | undefined;
      globalThis.fetch = () => {
        requests++;
        return new Promise<Response>((resolve) => { resolveResponse = resolve; });
      };
      const first = getPurchaseFeedbackStats("client-dedup-store");
      const second = getPurchaseFeedbackStats("client-dedup-store");
      assert.equal(requests, 1);
      assert.ok(resolveResponse);
      resolveResponse(Response.json({ successCount: 2, failureCount: 1 }));
      assert.deepEqual(await first, await second);
    });
    await verify("an older aggregate response cannot overwrite the just-saved counts", async () => {
      let resolveResponse: ((response: Response) => void) | undefined;
      globalThis.fetch = () => new Promise<Response>((resolve) => { resolveResponse = resolve; });
      const oldRequest = getPurchaseFeedbackStats("client-race-store");
      const savedCounts = { successCount: 2, failureCount: 3 };
      primePurchaseFeedbackStats("client-race-store", savedCounts);
      assert.ok(resolveResponse);
      resolveResponse(Response.json({ successCount: 2, failureCount: 2 }));
      assert.deepEqual(await oldRequest, savedCounts);
      assert.deepEqual(getCachedPurchaseFeedbackStats("client-race-store"), savedCounts);
    });
    console.log(`PASS: ${passed} purchase-feedback client contracts`);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
