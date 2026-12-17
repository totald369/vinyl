import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import {
  isPinnedFailureReason, isPurchaseFailureReason, parsePurchaseFailureNotices,
  PURCHASE_FAILURE_REASON_DETAIL_MAX_LENGTH
} from "../purchaseFeedbackReasons";
import type { StoreData } from "../storeData";

type RpcResult = { data: unknown; error: { code?: string } | null };
export type PurchaseFeedbackBackend = {
  rpc: (name: string, args: Record<string, unknown>) => PromiseLike<RpcResult>;
  rateLimitSecret: string;
};

type FeedbackStore = Pick<StoreData, "name" | "roadAddress" | "address">;

type Dependencies = {
  getBackend: () => PurchaseFeedbackBackend | null;
  getStore: (id: string) => FeedbackStore | undefined;
  getRequestSource: (request: Request) => string | null;
  logError?: (code: string) => void;
};

const MAX_BODY_BYTES = 4096;
const BODY_TIMEOUT_MS = 5000;
const NO_STORE = { "Cache-Control": "no-store" };

class RequestError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return Response.json(body, { status, headers: { ...NO_STORE, ...headers } });
}

function validStoreId(id: string) {
  return typeof id === "string" && id.length > 0 && id.length <= 128 &&
    id === id.trim() && !/[\u0000-\u001f\u007f]/u.test(id);
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    throw new RequestError(415, "unsupported_media_type");
  }
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_BODY_BYTES)) {
    throw new RequestError(413, "body_too_large");
  }
  if (!request.body) throw new RequestError(400, "invalid_json");
  const reader = request.body.getReader();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => reject(new RequestError(408, "request_timeout")), BODY_TIMEOUT_MS);
  });
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { value, done } = await Promise.race([reader.read(), deadline]);
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BODY_BYTES) throw new RequestError(413, "body_too_large");
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      throw new RequestError(400, "invalid_json");
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new RequestError(400, "invalid_json");
    }
    return body as Record<string, unknown>;
  } finally {
    clearTimeout(timeout);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

function publicStats(data: unknown) {
  if (!data || typeof data !== "object") return null;
  const row = data as Record<string, unknown>;
  const successCount = Number(row.successCount);
  const failureCount = Number(row.failureCount);
  if (!Number.isSafeInteger(successCount) || successCount < 0 ||
    !Number.isSafeInteger(failureCount) || failureCount < 0) return null;
  const failureReasons = parsePurchaseFailureNotices(row.failureReasons);
  return { successCount, failureCount, ...(failureReasons.length ? { failureReasons } : {}) };
}

/** Read an IP only when the hosting platform/proxy is explicitly trusted. */
export function getPurchaseFeedbackRequestSource(
  request: Request,
  environment: { VERCEL?: string; NODE_ENV?: string; PURCHASE_FEEDBACK_TRUSTED_IP_HEADER?: string }
): string | null {
  if (environment.NODE_ENV !== "production" && environment.VERCEL !== "1") return "local-development";
  const header = environment.VERCEL === "1"
    ? "x-vercel-forwarded-for"
    : environment.PURCHASE_FEEDBACK_TRUSTED_IP_HEADER?.trim().toLowerCase();
  if (!header) return null;
  const source = request.headers.get(header)?.trim();
  if (!source || !isIP(source)) return null;
  return isIP(source) === 6
    ? new URL(`http://[${source}]/`).hostname.slice(1, -1)
    : source;
}

/** Dependencies isolate HTTP/security contracts from live Supabase writes. */
export function createPurchaseFeedbackHandlers(dependencies: Dependencies) {
  function prepare(storeId: string) {
    if (!validStoreId(storeId)) throw new RequestError(400, "invalid_store_id");
    const backend = dependencies.getBackend();
    if (!backend) throw new RequestError(503, "feedback_unavailable");
    const store = dependencies.getStore(storeId);
    if (!store) throw new RequestError(404, "store_not_found");
    return { backend, store };
  }

  function fail(error: unknown) {
    if (error instanceof RequestError) return json({ error: error.code }, error.status);
    dependencies.logError?.("feedback_backend_failed");
    return json({ error: "feedback_unavailable" }, 503);
  }

  return {
    async GET(_request: Request, storeId: string) {
      try {
        const { backend } = prepare(storeId);
        const result = await backend.rpc("purchase_feedback_stats", { p_store_id: storeId });
        const aggregate = publicStats(result.data);
        if (result.error || !aggregate) throw new Error("stats_failed");
        return json(aggregate);
      } catch (error) {
        return fail(error);
      }
    },

    async POST(request: Request, storeId: string) {
      try {
        const origin = request.headers.get("origin");
        if (origin && origin !== new URL(request.url).origin) {
          throw new RequestError(403, "invalid_origin");
        }
        const body = await readBody(request);
        const feedbackType = body.feedbackType;
        const deviceKey = body.deviceKey;
        if (feedbackType !== "success" && feedbackType !== "failure") {
          throw new RequestError(400, "invalid_feedback_type");
        }
        if (typeof deviceKey !== "string" || !/^[A-Za-z0-9_-]{8,128}$/.test(deviceKey)) {
          throw new RequestError(400, "invalid_device_key");
        }
        let failureReason: string | null = null;
        let failureReasonDetail: string | null = null;
        if (feedbackType === "success") {
          if (body.failureReason !== undefined || body.failureReasonDetail !== undefined) {
            throw new RequestError(400, "unexpected_failure_reason");
          }
        } else {
          if (!isPurchaseFailureReason(body.failureReason)) {
            throw new RequestError(400, "invalid_failure_reason");
          }
          failureReason = body.failureReason;
          if (failureReason === "other") {
            if (typeof body.failureReasonDetail !== "string") {
              throw new RequestError(400, "invalid_failure_reason_detail");
            }
            failureReasonDetail = body.failureReasonDetail.trim();
            if (!failureReasonDetail ||
              Array.from(failureReasonDetail).length > PURCHASE_FAILURE_REASON_DETAIL_MAX_LENGTH ||
              /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(failureReasonDetail)) {
              throw new RequestError(400, "invalid_failure_reason_detail");
            }
          } else if (body.failureReasonDetail !== undefined) {
            throw new RequestError(400, "unexpected_failure_reason_detail");
          }
        }
        const { backend, store } = prepare(storeId);
        const source = dependencies.getRequestSource(request);
        if (!source || !backend.rateLimitSecret) throw new RequestError(503, "feedback_unavailable");
        const sourceHash = createHmac("sha256", backend.rateLimitSecret)
          .update(`purchase-feedback:source:v1:${source}`).digest("hex");
        const common = {
          p_store_id: storeId,
          p_device_key: deviceKey,
          p_source_hash: sourceHash,
          p_failure_reason: failureReason
        };
        const result = isPinnedFailureReason(failureReason)
          ? await backend.rpc("submit_purchase_feedback_report", {
              ...common, p_store_name: store.name.trim(),
              p_store_address: store.roadAddress?.trim() || store.address?.trim() || ""
            })
          : await backend.rpc("submit_purchase_feedback_with_reason", {
              ...common, p_feedback_type: feedbackType, p_failure_reason_detail: failureReasonDetail
            });
        if (result.error || !result.data || typeof result.data !== "object") throw new Error("submit_failed");
        const row = result.data as Record<string, unknown>;
        if (row.status === "rate_limited") {
          const retryAfter = Math.max(1, Math.min(60, Math.ceil(Number(row.retryAfter) || 60)));
          return json({ error: "rate_limited", retryAfter }, 429, { "Retry-After": String(retryAfter) });
        }
        const aggregate = publicStats(row);
        const submittedAt = typeof row.submittedAt === "string" ? Date.parse(row.submittedAt) : NaN;
        if (!aggregate || !Number.isFinite(submittedAt) ||
          (row.feedbackType !== "success" && row.feedbackType !== "failure") ||
          (row.status !== "created" && row.status !== "duplicate")) throw new Error("invalid_submit_response");
        const response = {
          ...aggregate,
          persisted: row.status === "created",
          duplicate: row.status === "duplicate",
          submittedAt: new Date(submittedAt).toISOString(),
          feedbackType: row.feedbackType
        };
        if (row.status === "duplicate") return json({ ...response, error: "already_submitted" }, 409);
        return json(response);
      } catch (error) {
        return fail(error);
      }
    }
  };
}
