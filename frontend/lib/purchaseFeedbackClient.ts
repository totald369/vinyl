import type { PurchaseFeedbackType } from "@/lib/purchaseFeedbackStorage";
import {
  parsePurchaseFailureNotices,
  type PurchaseFailureNotice,
  type PurchaseFailureReasonInput
} from "./purchaseFeedbackReasons";

export type PurchaseFeedbackStats = {
  successCount: number;
  failureCount: number;
  failureReasons?: PurchaseFailureNotice[];
};

export type PurchaseFeedbackSubmitResult = PurchaseFeedbackStats & {
  /** True only when this request inserted a new feedback row. */
  persisted: boolean;
  duplicate: boolean;
  submittedAt: string;
  feedbackType: PurchaseFeedbackType;
};

/**
 * 변경 전: 시트가 열릴 때마다 stats 를 매번 fetch (cache: no-store) → 동일 매장 재오픈에도 RTT.
 * 변경 후: storeId 키로 30초 TTL 메모리 캐시 + in-flight 디듀프.
 *          `getCachedPurchaseFeedbackStats` 가 있으면 시트는 즉시 카운트 표시,
 *          submit 시 stats 도 즉시 갱신해 정합성 유지(`primePurchaseFeedbackStats`).
 */
type StatsCacheEntry = { ts: number; data: PurchaseFeedbackStats };
const STATS_TTL_MS = 30_000;
const statsCache = new Map<string, StatsCacheEntry>();
const statsInflight = new Map<string, Promise<PurchaseFeedbackStats>>();
const statsEpoch = new Map<string, number>();

export function getCachedPurchaseFeedbackStats(storeId: string): PurchaseFeedbackStats | null {
  const e = statsCache.get(storeId);
  if (!e) return null;
  if (Date.now() - e.ts > STATS_TTL_MS) return null;
  // A notice can expire during the 30-second cache lifetime.
  return e.data.failureReasons
    ? { ...e.data, failureReasons: parsePurchaseFailureNotices(e.data.failureReasons) }
    : e.data;
}

export function primePurchaseFeedbackStats(storeId: string, data: PurchaseFeedbackStats): void {
  statsEpoch.set(storeId, (statsEpoch.get(storeId) ?? 0) + 1);
  statsCache.set(storeId, { ts: Date.now(), data });
}

async function fetchPurchaseFeedbackStatsRaw(storeId: string): Promise<PurchaseFeedbackStats> {
  const res = await fetch(`/api/stores/${encodeURIComponent(storeId)}/purchase-feedback`, {
    method: "GET",
    cache: "no-store"
  });
  // A failed refresh must not replace previously loaded notices with empty stats.
  if (!res.ok) throw new Error("feedback_unavailable");
  const json = (await res.json()) as unknown;
  if (!json || typeof json !== "object") throw new Error("invalid response");
  const row = json as Record<string, unknown>;
  const successCount = Number(row.successCount);
  const failureCount = Number(row.failureCount);
  return {
    successCount: Number.isFinite(successCount) ? Math.max(0, Math.floor(successCount)) : 0,
    failureCount: Number.isFinite(failureCount) ? Math.max(0, Math.floor(failureCount)) : 0,
    failureReasons: parsePurchaseFailureNotices(row.failureReasons)
  };
}

export async function getPurchaseFeedbackStats(storeId: string): Promise<PurchaseFeedbackStats> {
  const pending = statsInflight.get(storeId);
  if (pending) return pending;
  const epoch = statsEpoch.get(storeId) ?? 0;
  const p = fetchPurchaseFeedbackStatsRaw(storeId)
    .then((data) => {
      if ((statsEpoch.get(storeId) ?? 0) !== epoch) return statsCache.get(storeId)?.data ?? data;
      primePurchaseFeedbackStats(storeId, data);
      return data;
    })
    .finally(() => {
      statsInflight.delete(storeId);
    });
  statsInflight.set(storeId, p);
  return p;
}

/**
 * [INP/UX] 사용자가 row 를 hover/touch 한 시점(=prefetchStoreDetail 와 같은 timing)에 호출.
 * - 30s TTL cache + in-flight dedup 로 트래픽 폭증 방지(같은 매장 hover 연쇄 → 1회 fetch).
 * - 시트가 열리는 순간 `getCachedPurchaseFeedbackStats` 가 hit 되어 placeholder 깜빡임 제거.
 * - 캐시 hit 이거나 in-flight 중이면 즉시 return (fire-and-forget).
 */
export function prefetchPurchaseFeedbackStats(storeId: string): void {
  if (!storeId) return;
  if (getCachedPurchaseFeedbackStats(storeId) != null) return;
  if (statsInflight.has(storeId)) return;
  void getPurchaseFeedbackStats(storeId).catch(() => {
    /* 네트워크·서버 일시 오류 — 무시. 시트 열 때 자체 fetch 가 다시 시도. */
  });
}

export async function submitPurchaseFeedback(
  storeId: string,
  feedbackType: PurchaseFeedbackType,
  deviceKey: string,
  reason?: PurchaseFailureReasonInput
): Promise<PurchaseFeedbackSubmitResult> {
  const res = await fetch(`/api/stores/${encodeURIComponent(storeId)}/purchase-feedback`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ feedbackType, deviceKey, ...(feedbackType === "failure" ? reason : {}) })
  });
  const json = (await res.json().catch(() => null)) as unknown;
  const row = json && typeof json === "object" ? json as Record<string, unknown> : null;
  const duplicate = res.status === 409 && row?.error === "already_submitted" && row.duplicate === true;
  if (!res.ok && !duplicate) throw new Error(typeof row?.error === "string" ? row.error : "request failed");
  if (!row) throw new Error("invalid response");
  const successCount = Number(row.successCount);
  const failureCount = Number(row.failureCount);
  const submittedAt = typeof row.submittedAt === "string" ? Date.parse(row.submittedAt) : NaN;
  if (!Number.isSafeInteger(successCount) || successCount < 0 ||
    !Number.isSafeInteger(failureCount) || failureCount < 0 || !Number.isFinite(submittedAt) ||
    (row.feedbackType !== "success" && row.feedbackType !== "failure") ||
    (!duplicate && row.persisted !== true)) throw new Error("invalid response");
  return {
    successCount,
    failureCount,
    failureReasons: parsePurchaseFailureNotices(row.failureReasons),
    persisted: !duplicate,
    duplicate,
    submittedAt: new Date(submittedAt).toISOString(),
    feedbackType: row.feedbackType
  };
}
