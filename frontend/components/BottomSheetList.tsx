"use client";

/**
 * 하단 시트 매장 목록.
 *
 * 변경 전: windowing 없이 chunk로 DOM을 늘려 스크롤 시 메인 스레드·레이아웃 비용 증가.
 * 변경 후: @tanstack/react-virtual로 뷰포트 밖 행 DOM 생략 — 스크롤 FPS·INP 개선.
 * 측정: Performance 스레드上的 Scripting/Layout ms, 긴 목록에서 interaction delay.
 */
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode
} from "react";
import { StoreProductChips } from "@/components/StoreProductChips";
import { StoreData, StoreListFilter } from "@/hooks/useStores";
import {
  BOTTOM_SHEET_TAP_VELOCITY_MAX,
  cycleBottomSheetSnap,
  getBottomSheetSnapGeometry,
  resolveSnapTyFromRelease,
  snapToTy,
  tyToSnapExact,
  type BottomSheetSnap
} from "@/lib/bottomSheetSnap";
import { shortRegion } from "@/lib/shortAddress";

type Props = {
  stores: StoreData[];
  selectedStoreId?: string | null;
  onSelectStore: (store: StoreData) => void;
  activeFilter: StoreListFilter;
  onChangeFilter: (value: StoreListFilter) => void;
  snap: BottomSheetSnap;
  onSnapChange: (snap: BottomSheetSnap) => void;
  /** 시트를 드래그하는 동안 true (지도 등 상호작용 차단용) */
  onDragActiveChange?: (active: boolean) => void;
  /** 목록 API 로딩 중(빈 목록일 때 스켈레톤으로 높이 유지) */
  listLoading?: boolean;
  onPrefetchStore?: (store: StoreData) => void;
  /** 있으면 기본 카테고리 칩 행 대신 렌더 (지역 페이지 등) */
  filterRowReplacement?: ReactNode;
  /** 목록 영역 빈 상태 기본 문구 대신 */
  emptyListSlot?: ReactNode;
  /** 스크롤 목록 하단 보조 슬롯 */
  listFooterSlot?: ReactNode;
  /** 시트 목록 바닥 sentinel으로 추가 로드 (지역 무한 스크롤 등) */
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  /** `filterRowReplacement` 래퍼 패딩·클래스 (기본 `px-4 pb-4`) */
  filterReplacementPaddingClassName?: string;
};

/** 접힘 상태에서 화면에 보이는 시트 높이 ≈ 뷰포트 높이의 비율 */
const COLLAPSED_PEEK_VH_RATIO = 0.4;
/** 확장 시 시트 최대 높이: min(90vh, vh - 상단 여백) */
const EXPANDED_TOP_OFFSET_PX = 108;

function readViewportHeight(): number {
  if (typeof window === "undefined") return 640;
  return window.visualViewport?.height ?? window.innerHeight;
}

function peekHeightPx(vh: number): number {
  return Math.round(vh * COLLAPSED_PEEK_VH_RATIO);
}

function sheetFullHeightPx(vh: number): number {
  const peek = peekHeightPx(vh);
  const raw = Math.min(Math.round(vh * 0.9), vh - EXPANDED_TOP_OFFSET_PX);
  return Math.min(Math.max(raw, peek + 80), Math.max(peek + 40, vh - 4));
}

function maxTranslateY(vh: number): number {
  const fullH = sheetFullHeightPx(vh);
  const peekH = peekHeightPx(vh);
  return Math.max(0, fullH - peekH);
}

/** 시트가 최대로 펼쳐진 것으로 보는 translateY 상한 (이하일 때만 리스트 스크롤 허용) */
const SHEET_FULLY_OPEN_EPS = 6;
/** 접힘/중간 상태에서 작은 스와이프로 시트가 먼저 반응 (리스트 스크롤보다 우선) */
const LIST_SHEET_NUDGE_PX = 4;
/** 완전 확장 상태에서 시트 접기 시작 임계값 */
const LIST_DRAG_THRESHOLD_PX = 14;
const LIST_FLICK_UP = -0.52;
const LIST_FLICK_DOWN = 0.52;

/** 펼침 높이(translateY=0) 이상으로는 올라가지 않음; 아래로만 살짝 고무줄 */
function rubberClampTy(ty: number, maxTy: number, rubber: boolean): number {
  if (!rubber) return Math.min(maxTy, Math.max(0, ty));
  if (ty < 0) return 0;
  if (ty > maxTy) return maxTy + (ty - maxTy) * 0.32;
  return ty;
}

const SNAP_ORDER: BottomSheetSnap[] = ["expanded", "collapsed"];

/** 가상 행 추정 높이(px): 실제 카드 높이에 근사, measureElement 미사용 시 스크롤바 보정 목적 */
const EST_ROW_PX = 124;

export type StoreSheetVirtualRowProps = {
  store: StoreData;
  selected: boolean;
  index: number;
  total: number;
  onSelectStore: (store: StoreData) => void;
  onPrefetchStore?: (store: StoreData) => void;
};

function BottomSheetStoreRow({
  store,
  selected,
  index,
  total,
  onSelectStore,
  onPrefetchStore
}: StoreSheetVirtualRowProps) {
  return (
    <Fragment>
      <div
        role="button"
        tabIndex={0}
        aria-current={selected ? "true" : undefined}
        className="cursor-pointer rounded-[8px] bg-transparent px-4 py-4 outline-none transition-colors hover:bg-neutral-50/80 active:bg-neutral-50/80 focus-visible:ring-2 focus-visible:ring-brand-500"
        onClick={() => onSelectStore(store)}
        onPointerEnter={() => onPrefetchStore?.(store)}
        onTouchStart={() => onPrefetchStore?.(store)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSelectStore(store);
          }
        }}
      >
        <div className="flex flex-col gap-3">
          <div className="flex flex-col gap-1.5">
            <div className="flex min-w-0 items-center gap-0.5">
              <p className="min-w-0 text-[16px] font-semibold leading-normal tracking-[0.1px] text-[#171717]">
                {store.name}
              </p>
              {store.adminVerified ? (
                <img
                  src="/Img/Icon/confirm_24.svg"
                  alt="판매여부 확인완료"
                  width={16}
                  height={16}
                  className="size-4 shrink-0"
                />
              ) : null}
            </div>
            <div className="flex min-w-0 items-center gap-2">
              <p className="min-w-0 truncate text-[14px] font-normal leading-normal tracking-[0.1px] text-[#555555]">
                {shortRegion(store.roadAddress || store.address || "")}
              </p>
              {typeof store.distance === "number" ? (
                <>
                  <span
                    className="h-3 w-px shrink-0 bg-[rgba(23,23,23,0.1)]"
                    aria-hidden
                  />
                  <p className="shrink-0 text-[14px] font-normal leading-normal tracking-[0.1px] text-[#999999]">
                    {store.distance.toFixed(1)}km
                  </p>
                </>
              ) : null}
            </div>
          </div>
          <StoreProductChips store={store} />
        </div>
      </div>
      {index < total - 1 ? (
        <div className="h-px w-full shrink-0 bg-[#f5f5f5]" aria-hidden />
      ) : null}
    </Fragment>
  );
}

export const StoreSheetVirtualRow = memo(
  BottomSheetStoreRow,
  (prev, next) =>
    prev.store.id === next.store.id &&
    prev.selected === next.selected &&
    prev.index === next.index &&
    prev.total === next.total &&
    prev.store.distance === next.store.distance &&
    prev.store.name === next.store.name &&
    (prev.store.roadAddress || prev.store.address) ===
      (next.store.roadAddress || next.store.address) &&
    prev.store.adminVerified === next.store.adminVerified &&
    prev.store.hasTrashBag === next.store.hasTrashBag &&
    prev.store.hasSpecialBag === next.store.hasSpecialBag &&
    prev.store.hasLargeWasteSticker === next.store.hasLargeWasteSticker
);

function BottomSheetListInner({
  stores,
  selectedStoreId,
  onSelectStore,
  activeFilter,
  onChangeFilter,
  snap,
  onSnapChange,
  onDragActiveChange,
  listLoading = false,
  onPrefetchStore,
  filterRowReplacement,
  emptyListSlot,
  listFooterSlot,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  filterReplacementPaddingClassName
}: Props) {
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);
  const scrollHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [listScrolling, setListScrolling] = useState(false);
  const suppressListClickRef = useRef(false);

  const dragRef = useRef<{
    pointerId: number;
    startY: number;
    startTy: number;
    lastY: number;
    lastT: number;
    moved: boolean;
  } | null>(null);

  const listGestureRef = useRef<{
    pointerId: number;
    startY: number;
    startT: number;
    lastY: number;
    lastT: number;
    sheetDragStarted: boolean;
  } | null>(null);

  /*
   * [INP 최적화] 드래그 중 translateY를 React state 대신 ref + 직접 DOM 조작으로 처리.
   * setDragTy를 호출하면 전체 리스트가 리렌더되어 INP가 급등했으나,
   * 이제 rAF에서 sectionRef.style.transform만 갱신하므로 React 리렌더가 발생하지 않습니다.
   */
  const [dragTy, setDragTy] = useState<number | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [listSheetTouchLock, setListSheetTouchLock] = useState(false);
  const listScrollRef = useRef<HTMLDivElement | null>(null);

  /**
   * [INP/UX] measureElement 도입: 각 행 ref 를 측정해 실제 높이로 가상화 totalSize 보정.
   * - 스크롤바 thumb 위치 / 무한 스크롤 sentinel 트리거 시점이 정확해짐.
   * - 행이 등록될 때만 1회 측정 → 매 프레임 비용 없음.
   */
  const rowVirtualizer = useVirtualizer({
    count: listLoading && stores.length === 0 ? 0 : stores.length,
    getScrollElement: () => listScrollRef.current,
    estimateSize: () => EST_ROW_PX,
    overscan: 10,
    measureElement: (el) => el.getBoundingClientRect().height
  });
  const sectionRef = useRef<HTMLElement | null>(null);

  const dragTyRafRef = useRef<number | null>(null);
  const pendingDragTyRef = useRef<number | null>(null);
  const liveDragTyRef = useRef<number | null>(null);

  const cancelDragTyRaf = useCallback(() => {
    if (dragTyRafRef.current != null) {
      cancelAnimationFrame(dragTyRafRef.current);
      dragTyRafRef.current = null;
    }
    pendingDragTyRef.current = null;
  }, []);

  const scheduleSetDragTy = useCallback((ty: number) => {
    pendingDragTyRef.current = ty;
    liveDragTyRef.current = ty;
    if (dragTyRafRef.current != null) return;
    dragTyRafRef.current = requestAnimationFrame(() => {
      dragTyRafRef.current = null;
      const v = pendingDragTyRef.current;
      pendingDragTyRef.current = null;
      if (v == null) return;
      /* DOM + state 동기화: state만 쓰면 드래그 중 부모 리렌더 시 잘못된 transform으로 덮어씌워져 접힘 높이가 깨질 수 있음 */
      if (sectionRef.current) {
        sectionRef.current.style.transform = `translate3d(0, ${v}px, 0)`;
      }
      setDragTy(v);
    });
  }, []);

  useEffect(() => () => cancelDragTyRaf(), [cancelDragTyRaf]);

  const setDragging = useCallback(
    (v: boolean) => {
      setIsDragging(v);
      onDragActiveChange?.(v);
    },
    [onDragActiveChange]
  );

  const SCROLLBAR_HIDE_MS = 700;

  const handleListScroll = useCallback(() => {
    setListScrolling(true);
    if (scrollHideTimerRef.current) {
      clearTimeout(scrollHideTimerRef.current);
    }
    scrollHideTimerRef.current = setTimeout(() => {
      setListScrolling(false);
      scrollHideTimerRef.current = null;
    }, SCROLLBAR_HIDE_MS);
  }, []);

  useEffect(() => {
    return () => {
      if (scrollHideTimerRef.current) {
        clearTimeout(scrollHideTimerRef.current);
      }
    };
  }, []);

  /**
   * SSR·첫 클라이언트 페인트는 동일한 기본 높이(640)로 맞춰 하이드레이션 불일치를 방지하고,
   * 마운트 직후 useLayoutEffect에서 실제 뷰포트로 갱신합니다.
   */
  const [viewportHeight, setViewportHeight] = useState(640);

  useLayoutEffect(() => {
    const sync = () => {
      setViewportHeight(readViewportHeight());
    };
    sync();
    window.addEventListener("resize", sync);
    window.visualViewport?.addEventListener("resize", sync);
    return () => {
      window.removeEventListener("resize", sync);
      window.visualViewport?.removeEventListener("resize", sync);
    };
  }, []);

  const fullH = useMemo(() => sheetFullHeightPx(viewportHeight), [viewportHeight]);
  const maxTy = useMemo(() => maxTranslateY(viewportHeight), [viewportHeight]);
  const geom = useMemo(() => getBottomSheetSnapGeometry(maxTy), [maxTy]);

  useEffect(() => {
    if (dragTy == null) return;
    setDragTy((ty) => {
      if (ty == null) return ty;
      return Math.min(geom.maxTy, Math.max(0, ty));
    });
  }, [dragTy, geom.maxTy]);

  const resolveTranslateY = useCallback(() => {
    if (dragTy != null) return dragTy;
    return snapToTy(snap, geom);
  }, [dragTy, geom, snap]);

  const applyPointerTy = useCallback(
    (clientY: number, startY: number, startTy: number, rubber: boolean) => {
      const maxTy = geom.maxTy;
      const next = startTy + (clientY - startY);
      scheduleSetDragTy(rubberClampTy(next, maxTy, rubber));
    },
    [geom.maxTy, scheduleSetDragTy]
  );

  const finishDrag = useCallback(
    (hardTy: number, lastY: number, lastT: number, releaseY: number, moved: boolean) => {
      cancelDragTyRaf();
      const dt = Math.max(1, performance.now() - lastT);
      const vy = (releaseY - lastY) / dt;
      const meaningfulGesture =
        moved || Math.abs(vy) > BOTTOM_SHEET_TAP_VELOCITY_MAX;
      if (!meaningfulGesture) {
        onSnapChange(cycleBottomSheetSnap(snap));
      } else {
        const targetTy = resolveSnapTyFromRelease(hardTy, vy, geom, true);
        onSnapChange(tyToSnapExact(targetTy, geom));
      }
      setDragTy(null);
    },
    [cancelDragTyRaf, geom, onSnapChange, snap]
  );

  const onDragPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return;
      e.currentTarget.setPointerCapture(e.pointerId);
      const startTy = snapToTy(snap, geom);
      dragRef.current = {
        pointerId: e.pointerId,
        startY: e.clientY,
        startTy,
        lastY: e.clientY,
        lastT: performance.now(),
        moved: false
      };
      setDragging(true);
      setDragTy(startTy);
    },
    [geom, setDragging, snap]
  );

  const onDragPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      const dy = e.clientY - d.startY;
      if (Math.abs(dy) > 6) d.moved = true;
      d.lastY = e.clientY;
      d.lastT = performance.now();
      applyPointerTy(e.clientY, d.startY, d.startTy, true);
    },
    [applyPointerTy]
  );

  const onDragPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      try {
        e.currentTarget.releasePointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }

      const maxTy = geom.maxTy;
      const raw = d.startTy + (e.clientY - d.startY);
      const hardTy = Math.min(maxTy, Math.max(0, raw));
      const moved = d.moved;
      const lastY = d.lastY;
      const lastT = d.lastT;

      dragRef.current = null;
      setDragging(false);

      finishDrag(hardTy, lastY, lastT, e.clientY, moved);
    },
    [finishDrag, geom.maxTy, setDragging]
  );

  const onListPointerDown = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (dragRef.current) return;
    const now = performance.now();
    listGestureRef.current = {
      pointerId: e.pointerId,
      startY: e.clientY,
      startT: now,
      lastY: e.clientY,
      lastT: now,
      sheetDragStarted: false
    };
  }, []);

  const onListPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const g = listGestureRef.current;
      if (!g || e.pointerId !== g.pointerId) return;

      g.lastY = e.clientY;
      g.lastT = performance.now();

      const ul = e.currentTarget;
      const currentTy = dragTy ?? snapToTy(snap, geom);
      const EPS = 6;
      const sheetFullyOpen = currentTy <= SHEET_FULLY_OPEN_EPS;

      if (g.sheetDragStarted) {
        const d = dragRef.current;
        if (!d) return;
        e.preventDefault();
        applyPointerTy(e.clientY, d.startY, d.startTy, true);
        d.lastY = e.clientY;
        d.lastT = performance.now();
        if (Math.abs(e.clientY - d.startY) > 6) d.moved = true;
        return;
      }

      const dy = e.clientY - g.startY;
      const canOpenMore = currentTy > EPS;
      const canCloseMore = currentTy < geom.maxTy - EPS;

      /*
       * 시트가 완전히 펼쳐지기 전: 리스트는 스크롤되지 않음(overflow/touch-none).
       * 작은 수직 움직임으로 시트만 따라옴.
       */
      if (!sheetFullyOpen) {
        if (Math.abs(dy) < LIST_SHEET_NUDGE_PX) return;
        if (dy < 0 && !canOpenMore) return;
        if (dy > 0 && !canCloseMore) return;
      } else {
        if (ul.scrollTop > 0) return;
        if (!(dy > LIST_DRAG_THRESHOLD_PX && canCloseMore)) return;
      }

      g.sheetDragStarted = true;
      suppressListClickRef.current = true;
      setListSheetTouchLock(true);
      e.preventDefault();
      try {
        ul.setPointerCapture(e.pointerId);
      } catch {
        /* ignore */
      }

      dragRef.current = {
        pointerId: e.pointerId,
        startY: g.startY,
        startTy: currentTy,
        lastY: e.clientY,
        lastT: performance.now(),
        moved: Math.abs(dy) >= (sheetFullyOpen ? LIST_DRAG_THRESHOLD_PX : LIST_SHEET_NUDGE_PX)
      };
      setDragging(true);
      applyPointerTy(e.clientY, g.startY, currentTy, true);
    },
    [applyPointerTy, dragTy, geom, setDragging, snap]
  );

  const onListPointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const g = listGestureRef.current;
      if (!g || e.pointerId !== g.pointerId) return;

      const ul = e.currentTarget;

      if (g.sheetDragStarted && dragRef.current) {
        try {
          ul.releasePointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        const d = dragRef.current;
        const raw = d.startTy + (e.clientY - d.startY);
        const hardTy = Math.min(geom.maxTy, Math.max(0, raw));
        const lastY = d.lastY;
        const lastT = d.lastT;

        dragRef.current = null;
        setDragging(false);
        setListSheetTouchLock(false);
        listGestureRef.current = null;

        finishDrag(hardTy, lastY, lastT, e.clientY, d.moved);
        return;
      }

      if (ul.scrollTop === 0 && !g.sheetDragStarted) {
        const totalT = performance.now() - g.startT;
        if (totalT > 0 && totalT < 320) {
          const vy = (e.clientY - g.startY) / totalT;
          const idx = SNAP_ORDER.indexOf(snap);
          if (vy < LIST_FLICK_UP && idx > 0) {
            suppressListClickRef.current = true;
            onSnapChange(SNAP_ORDER[idx - 1]);
          } else if (vy > LIST_FLICK_DOWN && idx < SNAP_ORDER.length - 1) {
            suppressListClickRef.current = true;
            onSnapChange(SNAP_ORDER[idx + 1]);
          }
        }
      }

      listGestureRef.current = null;
    },
    [finishDrag, geom, onSnapChange, setDragging, snap]
  );

  const onListPointerCancel = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const g = listGestureRef.current;
      if (!g || e.pointerId !== g.pointerId) return;
      if (g.sheetDragStarted && dragRef.current) {
        try {
          e.currentTarget.releasePointerCapture(e.pointerId);
        } catch {
          /* ignore */
        }
        dragRef.current = null;
        setDragging(false);
        setListSheetTouchLock(false);
        cancelDragTyRaf();
        setDragTy(null);
      }
      listGestureRef.current = null;
    },
    [cancelDragTyRaf, setDragging]
  );

  const onListClickCapture = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (suppressListClickRef.current) {
      e.preventDefault();
      e.stopPropagation();
      suppressListClickRef.current = false;
    }
  }, []);

  const translateY = resolveTranslateY();
  const listScrollEnabled = translateY <= SHEET_FULLY_OPEN_EPS;

  useEffect(() => {
    const el = listScrollRef.current;
    if (!el || listScrollEnabled) return;
    el.scrollTop = 0;
  }, [listScrollEnabled, snap]);

  useEffect(() => {
    if (isDragging) return;
    setDragTy(null);
  }, [isDragging, snap]);

  useEffect(() => {
    const el = listScrollRef.current;
    if (!el || !listSheetTouchLock) return;
    const blockScroll = (ev: TouchEvent) => {
      ev.preventDefault();
    };
    el.addEventListener("touchmove", blockScroll, { passive: false });
    return () => el.removeEventListener("touchmove", blockScroll);
  }, [listSheetTouchLock]);

  useEffect(() => {
    if (!selectedStoreId || !stores.length) return;
    const ix = stores.findIndex((s) => s.id === selectedStoreId);
    if (ix < 0) return;
    rowVirtualizer.scrollToIndex(ix, { align: "center" });
  }, [selectedStoreId, stores, rowVirtualizer]);

  useEffect(() => {
    const root = listScrollRef.current;
    const sentinel = loadMoreSentinelRef.current;
    if (!root || !sentinel || !listScrollEnabled || !onLoadMore || !hasMore || loadingMore) {
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        const hit = entries.some((e) => e.isIntersecting);
        if (hit) onLoadMore();
      },
      { root, rootMargin: "120px", threshold: 0 }
    );
    io.observe(sentinel);
    return () => io.disconnect();
  }, [listScrollEnabled, onLoadMore, hasMore, loadingMore, stores.length, snap]);

  const handleLabel =
    snap === "expanded" ? "목록 · 아래로 내려 접기" : "목록 · 위로 올려 펼치기";

  return (
    <section
      ref={sectionRef}
      style={{
        height: fullH,
        transform: `translate3d(0, ${translateY}px, 0)`,
        transition: isDragging
          ? "none"
          : "transform 360ms cubic-bezier(0.25, 0.1, 0.25, 1)",
        willChange: isDragging ? "transform" : "auto"
      }}
      className="absolute bottom-0 left-0 right-0 z-sheet flex min-h-0 flex-col rounded-t-[16px] border-t border-border-subtle bg-bg-surface shadow-floating"
    >
      <div
        role="button"
        tabIndex={0}
        onPointerDown={onDragPointerDown}
        onPointerMove={onDragPointerMove}
        onPointerUp={onDragPointerUp}
        onPointerCancel={onDragPointerUp}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onSnapChange(cycleBottomSheetSnap(snap));
          }
        }}
        className="flex w-full shrink-0 cursor-grab touch-none select-none flex-col items-center pt-3 pb-4 active:cursor-grabbing"
        aria-label={handleLabel}
      >
        <span className="pointer-events-none h-1 w-11 rounded-full bg-[rgba(17,17,17,0.15)]" />
      </div>

      <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
        {filterRowReplacement ? (
          <div
            className={`shrink-0 overflow-visible ${filterReplacementPaddingClassName ?? "px-4 pb-4"}`}
          >
            {filterRowReplacement}
          </div>
        ) : (
          <div className="flex shrink-0 items-center gap-1 overflow-x-auto px-4 pb-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
            <button
              type="button"
              onClick={() => onChangeFilter("payBag")}
              className={`flex shrink-0 items-center gap-0.5 rounded-[8px] py-2 pl-2 pr-3 text-[14px] font-semibold leading-normal tracking-[0.1px] ${
                activeFilter === "payBag"
                  ? "border-0 bg-[#171717] text-white"
                  : "border border-[#EEEEEE] bg-white text-[#333333]"
              }`}
            >
              <img src="/Img/Icon/trash_bag_24.svg" alt="" width={24} height={24} className="h-6 w-6 shrink-0" />
              <span className="whitespace-nowrap">종량제봉투</span>
            </button>
            <button
              type="button"
              onClick={() => onChangeFilter("nonBurnable")}
              className={`flex shrink-0 items-center gap-0.5 rounded-[8px] py-2 pl-2 pr-3 text-[14px] font-semibold leading-normal tracking-[0.1px] ${
                activeFilter === "nonBurnable"
                  ? "border-0 bg-[#171717] text-white"
                  : "border border-[#EEEEEE] bg-white text-[#333333]"
              }`}
            >
              <img src="/Img/Icon/non-fire_24.svg" alt="" width={24} height={24} className="h-6 w-6 shrink-0" />
              <span className="flex flex-col items-start gap-0 leading-[1.15]">
                <span className="whitespace-nowrap">불연성마대</span>
                <span
                  className={`whitespace-nowrap text-[11px] font-medium ${
                    activeFilter === "nonBurnable" ? "text-white/85" : "text-[#555555]"
                  }`}
                >
                  PP마대(건설마대)
                </span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => onChangeFilter("largeSticker")}
              className={`flex shrink-0 items-center gap-0.5 rounded-[8px] py-2 pl-2 pr-3 text-[14px] font-semibold leading-normal tracking-[0.1px] ${
                activeFilter === "largeSticker"
                  ? "border-0 bg-[#171717] text-white"
                  : "border border-[#EEEEEE] bg-white text-[#333333]"
              }`}
            >
              <img src="/Img/Icon/sticker_24.svg" alt="" width={24} height={24} className="h-6 w-6 shrink-0" />
              <span className="whitespace-nowrap">폐기물 스티커</span>
            </button>
          </div>
        )}

        <div
          ref={listScrollRef}
          role="region"
          aria-label="주변 판매처 목록"
          onScroll={handleListScroll}
          onPointerDown={onListPointerDown}
          onPointerMove={onListPointerMove}
          onPointerUp={onListPointerUp}
          onPointerCancel={onListPointerCancel}
          onClickCapture={onListClickCapture}
          className={`scrollbar-map-list flex min-h-0 flex-1 flex-col overscroll-y-contain px-2 pb-4 ${
            listScrollEnabled ? "overflow-y-auto" : "overflow-y-hidden"
          } ${listScrolling ? "is-scrolling" : ""} ${
            isDragging || !listScrollEnabled ? "touch-none" : ""
          }`}
        >
          {listLoading && stores.length === 0 ? (
            /**
             * [CLS] 스켈레톤 행 높이를 실제 가상 행(EST_ROW_PX=124px)과 일치시켜
             * 데이터 도착 순간 발생하던 큰 layout shift 를 제거.
             * - 행 수도 3 → 6 으로 늘려 첫 페인트가 시트의 가시 영역을 충분히 채움.
             * - 카드 내부 더미 블록 높이도 실제 카드(제목 16px + 주소 14px + chips 24px + gap)에 맞춤.
             */
            Array.from({ length: 6 }, (_, i) => (
              <div
                key={`list-skel-${i}`}
                className="flex flex-col justify-center px-4"
                style={{ height: EST_ROW_PX }}
                aria-hidden
              >
                <div className="flex flex-col gap-3">
                  <div className="flex flex-col gap-1.5">
                    <div className="h-4 w-[72%] animate-pulse rounded-[6px] bg-neutral-200" />
                    <div className="h-[14px] w-[48%] animate-pulse rounded-[6px] bg-neutral-100" />
                  </div>
                  <div className="flex gap-1">
                    <div className="h-6 w-[60px] animate-pulse rounded-full bg-neutral-100" />
                    <div className="h-6 w-[72px] animate-pulse rounded-full bg-neutral-100" />
                  </div>
                </div>
              </div>
            ))
          ) : stores.length === 0 ? (
            emptyListSlot ? (
              <div className="min-h-0 flex-1">{emptyListSlot}</div>
            ) : (
              <div className="min-h-[120px] px-4 py-6 text-center text-[14px] leading-normal tracking-[0.1px] text-[#999999]">
                주변에 표시할 판매처가 없습니다.
              </div>
            )
          ) : (
            <>
              <div className="relative w-full" style={{ height: rowVirtualizer.getTotalSize() }}>
                {rowVirtualizer.getVirtualItems().map((vi) => {
                  const store = stores[vi.index];
                  return (
                    <div
                      key={vi.key}
                      data-index={vi.index}
                      ref={rowVirtualizer.measureElement}
                      className="absolute left-0 top-0 w-full"
                      style={{ transform: `translateY(${vi.start}px)` }}
                    >
                      <StoreSheetVirtualRow
                        store={store}
                        selected={selectedStoreId === store.id}
                        index={vi.index}
                        total={stores.length}
                        onSelectStore={onSelectStore}
                        onPrefetchStore={onPrefetchStore}
                      />
                    </div>
                  );
                })}
              </div>
              {onLoadMore && hasMore ? (
                <div ref={loadMoreSentinelRef} className="h-px w-full shrink-0" aria-hidden />
              ) : null}
              {loadingMore ? (
                <div className="flex justify-center py-4" role="status" aria-busy="true">
                  <span className="text-[13px] tracking-[0.1px] text-[#999999]">불러오는 중…</span>
                </div>
              ) : null}
              {listFooterSlot ?? null}
            </>
          )}
        </div>
      </div>
    </section>
  );
}

export default memo(BottomSheetListInner);

export type { BottomSheetSnap };

/** 가상 스크롤 행 추정 높이 — 지역 풀스크린 목록 등에서 `useVirtualizer`와 동일 값 사용 */
export const STORE_SHEET_VIRTUAL_ROW_EST_PX = EST_ROW_PX;
