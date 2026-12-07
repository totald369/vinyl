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
