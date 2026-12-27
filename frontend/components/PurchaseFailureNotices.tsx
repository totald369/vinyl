"use client";

import { useEffect, useReducer, useState, type ReactNode } from "react";
import { getCachedPurchaseFeedbackStats, getPurchaseFeedbackStats, type PurchaseFeedbackStats } from "@/lib/purchaseFeedbackClient";
import {
  parsePurchaseFailureNotices,
  PURCHASE_FAILURE_REASONS,
  type PurchaseFailureNotice
} from "@/lib/purchaseFeedbackReasons";

/** Notices have their own lifetime, independent of the three-day counts and voting state. */
function useVisibleReasons(notices?: PurchaseFailureNotice[]) {
  const [, refresh] = useReducer((revision: number) => revision + 1, 0);
  const visible = parsePurchaseFailureNotices(notices);
  const nextExpiry = Math.min(...visible.map(({ expiresAt }) => expiresAt ? Date.parse(expiresAt) : Infinity));

  useEffect(() => {
    if (!Number.isFinite(nextExpiry)) return;
    // Timers can be suspended while the tab is in the background or in the back/forward cache.
    let timer: number;
    const checkExpiry = () => {
      window.clearTimeout(timer);
      const remaining = nextExpiry - Date.now();
      if (remaining <= 0) refresh();
      else timer = window.setTimeout(checkExpiry, remaining);
    };
    timer = window.setTimeout(checkExpiry, Math.max(0, nextExpiry - Date.now()));
    document.addEventListener("visibilitychange", checkExpiry);
    window.addEventListener("pageshow", checkExpiry);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", checkExpiry);
      window.removeEventListener("pageshow", checkExpiry);
    };
  }, [nextExpiry]);

  return visible;
}

type SummaryProps = PurchaseFeedbackStats & {
  children?: ReactNode;
  className?: string;
};

/** One summary for the map sheet (before/after voting) and standalone detail page. */
export function PurchaseFeedbackSummary({ successCount, failureCount, failureReasons, children, className = "" }: SummaryProps) {
  const visible = useVisibleReasons(failureReasons);
  const hasRecent = successCount + failureCount > 0;
  const hasSummary = hasRecent || visible.length > 0;
  if (!hasSummary && !children) return null;

  return (
    <section
      className={`flex w-full shrink-0 flex-col gap-4 rounded-[12px] bg-[#f7f7f7] p-4 text-left text-[#171717] ${hasSummary ? "" : "border border-[#eee]"} ${className}`}
      aria-label="최근 구매 확인"
    >
      {hasSummary ? (
        <div className="flex flex-col gap-2">
          <h3 className="text-[16px] font-bold leading-[1.5]">최근 구매 확인</h3>
          <div className="text-[14px] font-normal leading-[1.5]">
            {hasRecent ? (
              <>
                <p>최근 3일 동안 <strong className="font-bold text-[#07c01c]">{successCount}명</strong>이 <strong className="font-bold">구매했어요.</strong></p>
                <p>최근 3일 동안 <strong className="font-bold text-[#fc6363]">{failureCount}명</strong>이 <strong className="font-bold">못 샀다고</strong> 알려줬어요.</p>
              </>
            ) : null}
            {visible.length ? (
              <ul className="list-disc break-keep pl-[1.5em] text-[13px] font-medium leading-[1.5]" aria-label="방문자가 알려준 구매 실패 사유">
                {visible.map(({ reason, count, expiresAt }) => (
                  <li key={reason} title={expiresAt ? "최근 7일 제보" : "전체 기간 제보"}>
                    <span className="sr-only">{expiresAt ? "최근 7일 제보 " : "전체 기간 제보 "}</span>
                    {PURCHASE_FAILURE_REASONS.find((item) => item.value === reason)?.label}
                    {count !== undefined ? <span className="whitespace-nowrap"> (<strong className="font-bold">{count}</strong>명)</span> : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>
      ) : null}
      {hasSummary && children ? <div className="h-px bg-[rgba(17,17,17,0.07)]" aria-hidden /> : null}
      {children}
    </section>
  );
}

/** The standalone page is cached for a day. Load notices separately using the same store cache as the map. */
export function StorePageFailureNotices({ storeId }: { storeId: string }) {
  const [stats, setStats] = useState<PurchaseFeedbackStats | null>(null);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const result = getCachedPurchaseFeedbackStats(storeId) ?? await getPurchaseFeedbackStats(storeId);
      if (active) setStats(result);
    };
    void load().catch(() => { /* Store information remains available when feedback is offline. */ });
    return () => { active = false; };
  }, [storeId]);
  return stats ? <PurchaseFeedbackSummary {...stats} className="mt-3" /> : null;
}
