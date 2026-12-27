"use client";

import { PurchaseFeedbackSummary } from "@/components/PurchaseFailureNotices";
import type { PurchaseFeedbackStats } from "@/lib/purchaseFeedbackClient";
import type { PurchaseFeedbackType } from "@/lib/purchaseFeedbackStorage";

export type PurchaseFeedbackCardProps = PurchaseFeedbackStats & {
  isLoading: boolean;
  /** API 응답 전까지 버튼 비활성·대체 UI — 연타로 중복 insert 방지 */
  isSubmitting?: boolean;
  hasSubmitted: boolean;
  onSubmit: (type: PurchaseFeedbackType) => void;
};

/** Figma 155:703 — 집계 없음·미선택 시 안내 2줄 + 버튼만 */
function EmptyPurchaseFeedbackPrompt({
  isSubmitting,
  onSubmit
}: {
  isSubmitting: boolean;
  onSubmit: (type: PurchaseFeedbackType) => void;
}) {
  return (
    <div className="flex w-full flex-col items-center gap-3 text-center leading-[1.5] not-italic whitespace-nowrap">
      <div className="flex flex-col items-center">
        <p className="text-[16px] font-bold text-black">방문 후 구매 여부를 알려주세요.</p>
        <p className="text-[14px] font-medium text-[#666666]">다른 사용자의 헛걸음을 줄일 수 있어요.</p>
      </div>
      {isSubmitting ? (
        <div
          className="flex h-12 w-full items-center justify-center gap-2 rounded-lg border border-[#dddddd] bg-white text-[14px] font-medium text-[#666666]"
          aria-live="polite"
          aria-busy="true"
          aria-label="구매 여부 보내는 중"
        >
          <span
            className="size-4 shrink-0 animate-spin rounded-full border-2 border-[#dddddd] border-t-[#171717]"
            aria-hidden
          />
          보내는 중…
        </div>
      ) : (
        <div className="flex w-full gap-1 font-bold text-[#171717]">
          <button
            type="button"
            onClick={() => onSubmit("success")}
            className="flex h-12 min-w-[60px] flex-1 items-center justify-center gap-0.5 rounded-lg border border-[#dddddd] bg-white px-4 py-2 text-[16px] leading-[1.5] outline-none transition-opacity disabled:cursor-not-allowed disabled:opacity-40 active:bg-[rgba(23,23,23,0.04)] focus-visible:ring-2 focus-visible:ring-brand-500"
            aria-label="이 판매처에서 구매했어요"
          >
            샀어요<span className="text-[20px] leading-none">👍</span>
          </button>
          <button
            type="button"
            onClick={() => onSubmit("failure")}
            className="flex h-12 min-w-[60px] flex-1 items-center justify-center gap-0.5 rounded-lg border border-[#dddddd] bg-white px-4 py-2 text-[16px] leading-[1.5] outline-none transition-opacity disabled:cursor-not-allowed disabled:opacity-40 active:bg-[rgba(23,23,23,0.04)] focus-visible:ring-2 focus-visible:ring-brand-500"
            aria-label="이 판매처에서 구매하지 못했어요"
          >
            못 샀어요<span className="text-[20px] leading-none">😭</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function PurchaseFeedbackCard({
  isLoading,
  isSubmitting = false,
  hasSubmitted,
  onSubmit,
  ...stats
}: PurchaseFeedbackCardProps) {
  if (isLoading) {
    return (
      <section className="w-full shrink-0 rounded-[12px] border border-[#eee] bg-[#f7f7f7] p-4" aria-label="최근 구매 확인">
        <div className="flex flex-col items-center gap-3" aria-busy="true" aria-label="구매 확인 정보 로딩 중">
          <div className="flex w-full flex-col items-center gap-1">
            <div className="h-5 w-56 max-w-full animate-pulse rounded bg-neutral-200" />
            <div className="h-4 w-48 max-w-full animate-pulse rounded bg-neutral-200" />
          </div>
          <div className="flex w-full gap-1">
            <div className="h-12 flex-1 animate-pulse rounded-lg bg-neutral-200" />
            <div className="h-12 flex-1 animate-pulse rounded-lg bg-neutral-200" />
          </div>
        </div>
      </section>
    );
  }

  return (
    <PurchaseFeedbackSummary {...stats}>
      {!hasSubmitted ? (
        <EmptyPurchaseFeedbackPrompt isSubmitting={isSubmitting} onSubmit={onSubmit} />
      ) : null}
    </PurchaseFeedbackSummary>
  );
}
