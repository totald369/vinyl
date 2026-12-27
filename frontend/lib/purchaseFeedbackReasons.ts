/** Stable codes for ongoing purchase-failure reporting. Keep labels separate from stored values. */
export const PURCHASE_FAILURE_REASONS = [
  { value: "out_of_stock", label: "다 팔려서 없었어요", category: "일시 품절" },
  { value: "not_sold", label: "원래 안 판대요", category: "데이터 오류" },
  { value: "closed", label: "가게가 없어졌거나 문을 닫았어요", category: "데이터 오류" },
  { value: "size_or_district_mismatch", label: "우리 구 봉투나 원하는 크기가 없었어요", category: "규격 불일치" },
  { value: "other", label: "기타", category: "직접 입력" }
] as const;

export type PurchaseFailureReason = typeof PURCHASE_FAILURE_REASONS[number]["value"];
export type PurchaseFailureReasonInput = {
  failureReason: PurchaseFailureReason;
  failureReasonDetail?: string;
};

export const PURCHASE_FAILURE_REASON_DETAIL_MAX_LENGTH = 200;

export function isPurchaseFailureReason(value: unknown): value is PurchaseFailureReason {
  return typeof value === "string" && PURCHASE_FAILURE_REASONS.some((reason) => reason.value === value);
}

export type PurchaseFailureNotice = {
  reason: PurchaseFailureReason;
  expiresAt: string | null;
  count?: number;
};

export function isPinnedFailureReason(reason: unknown): reason is "not_sold" | "closed" {
  return reason === "not_sold" || reason === "closed";
}

/** Never forward private fields from the RPC. Older responses may omit the count. */
export function parsePurchaseFailureNotices(value: unknown, now = Date.now()): PurchaseFailureNotice[] {
  if (!Array.isArray(value)) return [];
  const byReason = new Map<PurchaseFailureReason, PurchaseFailureNotice>();
  for (const entry of value) {
    if (!entry || typeof entry !== "object") continue;
    const { reason, expiresAt, count } = entry;
    if (!isPurchaseFailureReason(reason)) continue;
    const headcount = Number.isSafeInteger(count) && count > 0 ? { count } : {};
    if (isPinnedFailureReason(reason)) {
      byReason.set(reason, { reason, expiresAt: null, ...headcount });
      continue;
    }
    const deadline = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
    if (!Number.isFinite(deadline) || deadline <= now) continue;
    const prior = byReason.get(reason)?.expiresAt;
    if (!prior || deadline > Date.parse(prior)) {
      byReason.set(reason, { reason, expiresAt: new Date(deadline).toISOString(), ...headcount });
    }
  }
  return [...byReason.values()].sort((a, b) =>
    Number(isPinnedFailureReason(b.reason)) - Number(isPinnedFailureReason(a.reason))
  );
}
