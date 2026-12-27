import Link from "next/link";
import type { ComponentProps } from "react";

type Props = {
  onSearch: () => void;
  onLocate: () => void;
  regionHref: ComponentProps<typeof Link>["href"];
  onRegionClick?: () => void;
};

export default function StoreDetailMapControls({ onSearch, onLocate, regionHref, onRegionClick }: Props) {
  return (
    <section className="pointer-events-none absolute inset-x-4 top-[calc(8px+env(safe-area-inset-top,0px))] z-sheet flex flex-col gap-4">
      <div className="pointer-events-auto flex h-12 gap-1 text-[16px] tracking-[-0.3px]">
        <button
          type="button"
          onClick={onSearch}
          className="min-w-0 flex-1 truncate rounded-lg bg-white px-4 text-left font-normal text-[#999999] shadow-[0_0_1px_rgba(0,0,0,0.08),0_4px_6px_rgba(0,0,0,0.16)] focus-visible:ring-2 focus-visible:ring-brand-500"
        >
          주소나 업체명을 검색해주세요
        </button>
        <Link
          href={regionHref}
          prefetch={false}
          onClick={onRegionClick}
          className="flex shrink-0 items-center rounded-lg bg-[#171717] px-4 font-semibold text-[#d4fe1c] shadow-[0_0_1px_rgba(0,0,0,0.08),0_4px_6px_rgba(0,0,0,0.16)] focus-visible:ring-2 focus-visible:ring-brand-500"
        >
          지역으로 보기
        </Link>
      </div>
      <button
        type="button"
        onClick={onLocate}
        aria-label="내 위치"
        className="pointer-events-auto relative size-11 self-end rounded-full focus-visible:ring-2 focus-visible:ring-brand-500"
      >
        <img src="/Img/Icon/detail/my_location.svg" alt="" width={68} height={68} className="pointer-events-none absolute -left-3 -top-2 max-w-none" />
      </button>
    </section>
  );
}
