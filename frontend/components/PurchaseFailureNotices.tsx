"use client";

import { useEffect, useReducer, useState } from "react";
import { getCachedPurchaseFeedbackStats, getPurchaseFeedbackStats } from "@/lib/purchaseFeedbackClient";
import {
  parsePurchaseFailureNotices,
  PURCHASE_FAILURE_REASONS,
  type PurchaseFailureNotice
} from "@/lib/purchaseFeedbackReasons";

/** Notices have their own lifetime, independent of the three-day counts and voting state. */
export function PurchaseFailureNotices({ notices, className = "" }: { notices: PurchaseFailureNotice[]; className?: string }) {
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

  if (!visible.length) return null;
  return (
    <section className={`flex w-full flex-col gap-2 rounded-[12px] border border-[#eeeeee] p-4 ${className}`} aria-label="방문자 제보">
      <h3 className="text-[16px] font-bold leading-[1.5] text-[#171717]">방문자가 알려준 구매 실패 이유</h3>
      <ul className="flex flex-col gap-2 text-[14px] leading-[1.5] text-[#171717]">
        {visible.map(({ reason, expiresAt }) => (
          <li key={reason} className="flex items-start gap-2">
            {expiresAt === null ? (
              <span className="shrink-0 rounded bg-[#fff0ed] px-2 py-0.5 text-[12px] font-semibold text-[#ad3524]">
                확인 필요
              </span>
            ) : (
              <span className="shrink-0 rounded bg-[#f3f3f3] px-2 py-0.5 text-[12px] font-semibold text-[#555555]">
                최근 7일
              </span>
            )}
            <span className="break-keep">
              {reason === "other" ? "기타 사유로 구매하지 못했어요" : PURCHASE_FAILURE_REASONS.find((r) => r.value === reason)?.label}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The standalone page is cached for a day. Load notices separately using the same store cache as the map. */
export function StorePageFailureNotices({ storeId }: { storeId: string }) {
  const [notices, setNotices] = useState<PurchaseFailureNotice[]>([]);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const stats = getCachedPurchaseFeedbackStats(storeId) ?? await getPurchaseFeedbackStats(storeId);
      if (active) setNotices(stats.failureReasons ?? []);
    };
    void load().catch(() => { /* Store information remains available when feedback is offline. */ });
    return () => { active = false; };
  }, [storeId]);
  return notices.length ? <PurchaseFailureNotices notices={notices} className="mt-4" /> : null;
}
