"use client";

import { useEffect, useId, useRef, useState } from "react";
import {
  PURCHASE_FAILURE_REASONS,
  PURCHASE_FAILURE_REASON_DETAIL_MAX_LENGTH,
  type PurchaseFailureReason,
  type PurchaseFailureReasonInput
} from "@/lib/purchaseFeedbackReasons";

type Props = {
  storeName: string;
  isSubmitting: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (reason: PurchaseFailureReasonInput) => void;
};

/** Mounted only while open; native modal focus handling also makes the map inert. */
export default function PurchaseFailureReasonModal({
  storeName,
  isSubmitting,
  error,
  onClose,
  onSubmit
}: Props) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const headingId = useId();
  const descriptionId = useId();
  const detailId = useId();
  const [reason, setReason] = useState<PurchaseFailureReason | null>(null);
  const [detail, setDetail] = useState("");
  const detailLength = Array.from(detail).length;
  const trimmedDetail = detail.trim();
  const canSubmit = reason !== null &&
    (reason !== "other" || (trimmedDetail.length > 0 && detailLength <= PURCHASE_FAILURE_REASON_DETAIL_MAX_LENGTH));

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    dialog.showModal();
    return () => {
      dialog.close();
      document.body.style.overflow = previousOverflow;
      if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      aria-labelledby={headingId}
      aria-describedby={descriptionId}
      aria-modal="true"
      aria-busy={isSubmitting}
      className="pointer-events-auto fixed inset-x-0 bottom-0 top-auto m-0 mx-auto max-h-[90dvh] w-full max-w-md overflow-y-auto overscroll-contain rounded-t-[20px] border-0 bg-white p-0 text-[#171717] shadow-floating backdrop:bg-neutral-900/40 sm:inset-0 sm:m-auto sm:max-h-[calc(100dvh-48px)] sm:rounded-[20px]"
      onCancel={(event) => {
        event.preventDefault();
        if (!isSubmitting) onClose();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget || isSubmitting) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX > bounds.right ||
          event.clientY < bounds.top || event.clientY > bounds.bottom) onClose();
      }}
    >
      <form
        className="px-5 pb-[max(20px,env(safe-area-inset-bottom))] pt-5"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSubmit || !reason || isSubmitting) return;
          onSubmit({ failureReason: reason, ...(reason === "other" ? { failureReasonDetail: trimmedDetail } : {}) });
        }}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <h2 id={headingId} className="text-[20px] font-bold leading-[1.5]">왜 못 사셨나요?</h2>
            <p id={descriptionId} className="mt-1 text-[14px] leading-[1.5] text-[#666666]">
              선택한 이유는 판매처 상세에 표시돼요.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="이유 선택 닫기"
            className="-mr-2 -mt-2 flex size-11 shrink-0 items-center justify-center rounded-full text-[14px] text-[#666666] outline-none focus-visible:ring-2 focus-visible:ring-brand-500 disabled:opacity-40"
          >닫기</button>
        </div>
        <p className="mt-4 truncate text-[13px] font-medium text-[#666666]">{storeName}</p>
        <fieldset disabled={isSubmitting} className="mt-3 flex min-w-0 flex-col gap-2">
          <legend className="sr-only">구매하지 못한 이유 한 가지</legend>
          {PURCHASE_FAILURE_REASONS.map((option) => (
            <label
              key={option.value}
              className={`flex min-h-14 cursor-pointer items-center gap-3 rounded-[12px] border px-4 py-3 text-[15px] font-medium leading-[1.5] transition-colors focus-within:ring-2 focus-within:ring-brand-500 ${reason === option.value ? "border-[#171717] bg-[#f7fbdf]" : "border-[#dddddd] bg-white"} ${isSubmitting ? "cursor-not-allowed opacity-60" : ""}`}
            >
              <input
                type="radio"
                name="purchase-failure-reason"
                value={option.value}
                checked={reason === option.value}
                onChange={() => setReason(option.value)}
                className="size-[18px] shrink-0 accent-[#171717]"
              />
              <span>{option.label}</span>
            </label>
          ))}
          {reason === "other" ? (
            <div className="mt-1">
              <label htmlFor={detailId} className="mb-2 block text-[14px] font-medium">어떤 이유였는지 알려주세요.</label>
              <textarea
                id={detailId}
                value={detail}
                onChange={(event) => setDetail(Array.from(event.target.value).slice(0, PURCHASE_FAILURE_REASON_DETAIL_MAX_LENGTH).join(""))}
                rows={3}
                required
                data-clarity-mask="true"
                placeholder="구매하지 못한 이유를 입력해주세요."
                aria-describedby={`${detailId}-hint`}
                className="block w-full resize-none rounded-[12px] border border-[#dddddd] px-3 py-3 text-[15px] leading-[1.5] outline-none placeholder:text-[#999999] focus:border-[#171717] focus:ring-2 focus:ring-brand-500"
              />
              <div id={`${detailId}-hint`} className="mt-2 flex items-start justify-between gap-3 text-[12px] leading-[1.5] text-[#777777]">
                <span>입력한 내용은 공개되지 않아요. 이름이나 연락처 등 개인정보는 적지 말아주세요.</span>
                <span className="shrink-0">{detailLength}/{PURCHASE_FAILURE_REASON_DETAIL_MAX_LENGTH}</span>
              </div>
            </div>
          ) : null}
        </fieldset>
        {error ? <p role="alert" className="mt-3 text-[14px] leading-[1.5] text-[#b42318]">{error}</p> : null}
        <button
          type="submit"
          disabled={!canSubmit || isSubmitting}
          className="mt-5 flex h-12 w-full items-center justify-center gap-2 rounded-[8px] bg-[#171717] px-4 text-[16px] font-bold text-[#d4fe1c] outline-none transition-opacity focus-visible:ring-2 focus-visible:ring-brand-500 disabled:cursor-not-allowed disabled:opacity-40"
        >
          {isSubmitting ? <><span aria-hidden className="size-4 animate-spin rounded-full border-2 border-[#d4fe1c]/30 border-t-[#d4fe1c]" />보내는 중…</> : "알려주기"}
        </button>
      </form>
    </dialog>
  );
}
