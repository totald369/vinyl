"use client";

import { memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { StoreData, StoreListFilter } from "@/hooks/useStores";
import type { KakaoMap, KakaoMarker } from "@/lib/kakao";
import {
  createKakaoMap,
  notifyKakaoMapReady,
  onKakaoMapFirstIdleOnce,
  onKakaoMapTilesLoadedOnce,
  relayoutKakaoMap,
  runKakaoMapsLoad
} from "@/lib/kakao/createKakaoMap";
import { pickStoreAtMapClick } from "@/lib/kakao/pickStoreAtMapClick";
import { getHomeFocusCenter } from "@/lib/kakao/homeMapFocus";
import {
  MAP_CLUSTER_MIN_LEVEL,
  syncMarkersWithClusterer,
  type MarkerClustererLike
} from "@/lib/kakao/markerCluster";
import {
  getStoreMarkerImages,
  isKakaoMapsConstructorsReady
} from "@/lib/kakao/storeMarkerImages";
import {
  ensureKakaoMapsReady,
  KAKAO_MAPS_READY_EVENT,
  startKakaoMapsWarmup
} from "@/lib/kakaoMapSdk";
import { perfTimeEnd, perfTimeStart } from "@/lib/perfMarks";
import { LatLng } from "@/lib/types";
import { getDistanceKm } from "@/lib/utils";

type Props = {
  center: LatLng;
  centerVersion?: number;
  preferredMapLevel?: number | null;
  nearbyFocus?: StoreData;
  stores: StoreData[];
  activeFilter: StoreListFilter;
  selectedStoreId?: string | null;
  onSelectStore: (store: StoreData) => void;
  userMarkerPosition?: LatLng | null;
};

const USER_MARKER_SRC = "/Img/Icon/User_marker.svg";
const USER_MARKER_SIZE = 64;

/** Before first bounds, cap markers so tiles + LCP stay ahead */
const PRIORITIZE_BEFORE_BOUNDS = 40;
/** Cap individual markers; clustered counts include all loaded stores in bounds. */
const MAX_MAP_MARKERS = 240;

type MapBoundsBox = { swLat: number; swLng: number; neLat: number; neLng: number };

function pickStoresForMapMarkers(
  stores: StoreData[],
  mapCenter: LatLng,
  bounds: MapBoundsBox | null,
  clusterMode: boolean
): StoreData[] {
  const inPad = (lat: number, lng: number, b: MapBoundsBox) =>
    lat >= b.swLat && lat <= b.neLat && lng >= b.swLng && lng <= b.neLng;

  let pool =
    bounds == null
      ? stores
      : stores.filter((s) => inPad(Number(s.lat), Number(s.lng), bounds));

  /** bounds 직후·중심 불일치 시 빈 pool 방지 → 가까운 N개라도 표시 */
  if (pool.length === 0 && stores.length > 0) {
    pool = [...stores]
      .map((s) => ({
        s,
        d: getDistanceKm(mapCenter.lat, mapCenter.lng, s.lat, s.lng)
      }))
      .sort((a, b) => a.d - b.d)
      .slice(0, PRIORITIZE_BEFORE_BOUNDS)
      .map((x) => x.s);
  } else if (bounds == null && pool.length > PRIORITIZE_BEFORE_BOUNDS) {
    pool = [...stores]
      .map((s) => ({
        s,
        d: getDistanceKm(mapCenter.lat, mapCenter.lng, s.lat, s.lng)
      }))
      .sort((a, b) => a.d - b.d)
      .slice(0, PRIORITIZE_BEFORE_BOUNDS)
      .map((x) => x.s);
  }

  if (!clusterMode && pool.length > MAX_MAP_MARKERS) {
    pool = [...pool]
      .map((s) => ({
        s,
        d: getDistanceKm(mapCenter.lat, mapCenter.lng, s.lat, s.lng)
      }))
      .sort((a, b) => a.d - b.d)
      .slice(0, MAX_MAP_MARKERS)
      .map((x) => x.s);
  }

  return pool;
}

function MapViewInner({
  center,
  centerVersion = 0,
  preferredMapLevel = null,
  nearbyFocus,
  stores,
  activeFilter,
  selectedStoreId: explicitStoreId,
  onSelectStore,
  userMarkerPosition = null
}: Props) {
  const kakaoAppKey = process.env.NEXT_PUBLIC_KAKAO_MAP_APP_KEY ?? "";

  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapSizeRef = useRef({ w: 360, h: 640 });
  const mapRef = useRef<KakaoMap | null>(null);
  const storeMarkersRef = useRef<Map<string, KakaoMarker>>(new Map());
  /** 생성 순서 — 낮을수록 아래 레이어(겹침 시 탭 우선) */
  const markerStackOrderRef = useRef<Map<string, number>>(new Map());
  const nextMarkerStackOrderRef = useRef(0);
  const clustererRef = useRef<MarkerClustererLike | null>(null);
  const userMarkerRef = useRef<KakaoMarker | null>(null);
  const prevCenterRef = useRef<{ lat: number; lng: number } | null>(null);
  const prevCenterVersionRef = useRef(0);
  const activeFilterRef = useRef<StoreListFilter>(activeFilter);
  activeFilterRef.current = activeFilter;

  const onSelectStoreRef = useRef(onSelectStore);
  onSelectStoreRef.current = onSelectStore;

  const [mapBounds, setMapBounds] = useState<MapBoundsBox | null>(null);
  const [clusterMode, setClusterMode] = useState(false);
  // Highlight only. Do not open the detail sheet or remove the store from a cluster.
  const selectedStoreId = explicitStoreId ?? (clusterMode ? undefined : nearbyFocus?.id);
  const [mapInstanceReady, setMapInstanceReady] = useState(false);
  const [markerSdkReady, setMarkerSdkReady] = useState(false);
  const idleBoundTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const idleHandlerRef = useRef<(() => void) | null>(null);
  const zoomHandlerRef = useRef<(() => void) | null>(null);
  const idleAttachedRef = useRef(false);
  const firstIdleCleanupRef = useRef<(() => void) | null>(null);

  const centerLat = Number(center.lat);
  const centerLng = Number(center.lng);
  const focusLat = nearbyFocus?.lat;
  const focusLng = nearbyFocus?.lng;
  const focusUserLat = nearbyFocus ? userMarkerPosition?.lat : undefined;
  const focusUserLng = nearbyFocus ? userMarkerPosition?.lng : undefined;
  const level = preferredMapLevel != null && Number.isFinite(preferredMapLevel)
    ? Math.max(1, Math.min(14, Math.round(preferredMapLevel)))
    : null;
  // A GPS fix or the full store list can arrive while the Kakao SDK is loading.
  const readInitialView = useEffectEvent(() => ({
    lat: focusLat ?? centerLat,
    lng: focusLng ?? centerLng,
    level: level ?? 5
  }));
  const mbSwLat = mapBounds?.swLat;
  const mbSwLng = mapBounds?.swLng;
  const mbNeLat = mapBounds?.neLat;
  const mbNeLng = mapBounds?.neLng;

  const baseVisibleForMarkers = useMemo(() => {
    const boundsBox =
      mbSwLat != null && mbSwLng != null && mbNeLat != null && mbNeLng != null
        ? { swLat: mbSwLat, swLng: mbSwLng, neLat: mbNeLat, neLng: mbNeLng }
        : null;
    return pickStoresForMapMarkers(stores, { lat: centerLat, lng: centerLng }, boundsBox, clusterMode);
  }, [stores, centerLat, centerLng, mbSwLat, mbSwLng, mbNeLat, mbNeLng, clusterMode]);

  const visibleForMarkers = useMemo(() => {
    if (!selectedStoreId) return baseVisibleForMarkers;
    const selected = stores.find((s) => s.id === selectedStoreId);
    if (!selected) return baseVisibleForMarkers;
    if (baseVisibleForMarkers.some((s) => s.id === selectedStoreId)) return baseVisibleForMarkers;
    const merged = [selected, ...baseVisibleForMarkers];
    return !clusterMode && merged.length > MAX_MAP_MARKERS ? merged.slice(0, MAX_MAP_MARKERS) : merged;
  }, [baseVisibleForMarkers, selectedStoreId, stores, clusterMode]);

  const storesPickRef = useRef<StoreData[]>(visibleForMarkers);
  storesPickRef.current = visibleForMarkers;

  const pickListenerAttachedRef = useRef(false);
  const mapFirstIdleMeasuredRef = useRef(false);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const rect = entries[0]?.contentRect;
      if (!rect) return;
      mapSizeRef.current = {
        w: Math.max(1, Math.round(rect.width)),
        h: Math.max(1, Math.round(rect.height))
      };
      const map = mapRef.current;
      if (map) relayoutKakaoMap(map);
    });
    ro.observe(el);
    const rect = el.getBoundingClientRect();
    mapSizeRef.current = {
      w: Math.max(1, Math.round(rect.width)),
      h: Math.max(1, Math.round(rect.height))
    };
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    if (kakaoAppKey) startKakaoMapsWarmup(kakaoAppKey);
  }, [kakaoAppKey]);

  useEffect(() => {
    if (isKakaoMapsConstructorsReady()) {
      setMarkerSdkReady(true);
      return;
    }
    const onSdkReady = () => {
      if (isKakaoMapsConstructorsReady()) setMarkerSdkReady(true);
    };
    window.addEventListener(KAKAO_MAPS_READY_EVENT, onSdkReady);
    return () => window.removeEventListener(KAKAO_MAPS_READY_EVENT, onSdkReady);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || !containerRef.current) return;

    let cancelled = false;

    const attachMapListeners = (map: KakaoMap) => {
      if (idleAttachedRef.current || !window.kakao?.maps) return;
      const kakao = window.kakao.maps;
      idleAttachedRef.current = true;

      const onZoomChanged = () => setClusterMode(map.getLevel() >= MAP_CLUSTER_MIN_LEVEL);
      zoomHandlerRef.current = onZoomChanged;
      kakao.event.addListener(map, "zoom_changed", onZoomChanged);
      onZoomChanged();

      const onIdle = () => {
        if (idleBoundTimerRef.current) clearTimeout(idleBoundTimerRef.current);
        idleBoundTimerRef.current = setTimeout(() => {
          try {
            const b = map.getBounds();
            const sw = b.getSouthWest();
            const ne = b.getNorthEast();
            const swLat = sw.getLat();
            const swLng = sw.getLng();
            const neLat = ne.getLat();
            const neLng = ne.getLng();
            const pad = 0.11;
            const dLat = (neLat - swLat) * pad;
            const dLng = (neLng - swLng) * pad;
            const round = (v: number) => Math.round(v * 1e5) / 1e5;
            const next: MapBoundsBox = {
              swLat: round(swLat - dLat),
              swLng: round(swLng - dLng),
              neLat: round(neLat + dLat),
              neLng: round(neLng + dLng)
            };
            setMapBounds((prev) => {
              if (
                prev &&
                prev.swLat === next.swLat &&
                prev.swLng === next.swLng &&
                prev.neLat === next.neLat &&
                prev.neLng === next.neLng
              ) {
                return prev;
              }
              return next;
            });
          } catch {
            /* bounds not ready */
          }
        }, 90);
      };
      idleHandlerRef.current = onIdle;
      kakao.event.addListener(map, "idle", onIdle);
      onIdle();

      firstIdleCleanupRef.current = onKakaoMapFirstIdleOnce(map, () => undefined);

      onKakaoMapTilesLoadedOnce(map, () => {
        if (mapFirstIdleMeasuredRef.current) return;
        mapFirstIdleMeasuredRef.current = true;
        perfTimeEnd("[perf] map-first-idle");
      });

      const onMapClick = (...args: unknown[]) => {
        const mouseEvent = args[0] as { latLng: { getLat: () => number; getLng: () => number } };
        if (!mouseEvent?.latLng) return;

        const best = pickStoreAtMapClick(
          map,
          mouseEvent.latLng,
          // Clustered markers are hidden; only visible individual markers can open details.
          storesPickRef.current.filter((store) => storeMarkersRef.current.get(store.id)?.getMap() === map),
          markerStackOrderRef.current,
          mapSizeRef.current
        );
        if (best) onSelectStoreRef.current(best);
      };

      if (!pickListenerAttachedRef.current) {
        pickListenerAttachedRef.current = true;
        kakao.event.addListener(map, "click", onMapClick);
      }
    };

    const createMap = () => {
      if (cancelled || !containerRef.current || !window.kakao?.maps) return;
      if (mapRef.current) {
        // When React replays effects, the map survives but the idle/zoom listeners were detached.
        attachMapListeners(mapRef.current);
        return;
      }
      const kakao = window.kakao.maps;
      perfTimeStart("[perf] map-init");
      perfTimeStart("[perf] map-first-idle");
      const initial = readInitialView();
      mapRef.current = createKakaoMap(containerRef.current, {
        center: new kakao.LatLng(initial.lat, initial.lng),
        level: initial.level
      });
      perfTimeEnd("[perf] map-init");
      prevCenterRef.current = { lat: initial.lat, lng: initial.lng };
      setMapInstanceReady(true);
      if (isKakaoMapsConstructorsReady()) setMarkerSdkReady(true);
      notifyKakaoMapReady();
      attachMapListeners(mapRef.current);
      requestAnimationFrame(() => {
        if (mapRef.current) relayoutKakaoMap(mapRef.current);
      });
    };

    const bootMap = () => {
      if (cancelled || !window.kakao?.maps) return;
      runKakaoMapsLoad(() => createMap());
    };

    if (window.kakao?.maps) {
      bootMap();
    } else if (kakaoAppKey) {
      void ensureKakaoMapsReady(kakaoAppKey).then(() => bootMap());
    }

    const onSdkReady = () => bootMap();
    window.addEventListener(KAKAO_MAPS_READY_EVENT, onSdkReady);
    const pollId = window.setInterval(() => {
      if (window.kakao?.maps) {
        window.clearInterval(pollId);
        bootMap();
      }
    }, 50);

    return () => {
      cancelled = true;
      window.removeEventListener(KAKAO_MAPS_READY_EVENT, onSdkReady);
      window.clearInterval(pollId);
    };
  }, []);

  useEffect(() => {
    return () => {
      if (idleBoundTimerRef.current) clearTimeout(idleBoundTimerRef.current);
      firstIdleCleanupRef.current?.();
      firstIdleCleanupRef.current = null;
      const map = mapRef.current;
      const h = idleHandlerRef.current;
      if (map && h && typeof window !== "undefined" && window.kakao?.maps) {
        window.kakao.maps.event.removeListener(map, "idle", h);
      }
      if (map && zoomHandlerRef.current && window.kakao?.maps) {
        window.kakao.maps.event.removeListener(map, "zoom_changed", zoomHandlerRef.current);
      }
      zoomHandlerRef.current = null;
      idleAttachedRef.current = false;
      idleHandlerRef.current = null;
      clustererRef.current?.clear?.();
      clustererRef.current?.setMap?.(null);
      clustererRef.current = null;
      storeMarkersRef.current.forEach((m) => m.setMap(null));
      storeMarkersRef.current.clear();
      markerStackOrderRef.current.clear();
      nextMarkerStackOrderRef.current = 0;
    };
  }, []);

  useLayoutEffect(() => {
    const map = mapRef.current;
    if (!mapInstanceReady || !map || !window.kakao?.maps) return;
    const focusing = focusLat != null && focusLng != null;
    // Clearing the initial highlight on a gesture must not undo the user's pan or zoom.
    if (
      !focusing &&
      centerVersion === prevCenterVersionRef.current &&
      prevCenterRef.current?.lat === centerLat &&
      prevCenterRef.current.lng === centerLng
    ) return;
    prevCenterRef.current = { lat: centerLat, lng: centerLng };
    prevCenterVersionRef.current = centerVersion;
    if (level != null && map.getLevel() !== level) map.setLevel(level);
    let target = { lat: centerLat, lng: centerLng };
    if (focusing) {
      const bounds = map.getBounds();
      const ne = bounds.getNorthEast();
      const sw = bounds.getSouthWest();
      target = getHomeFocusCenter(
        { lat: focusLat, lng: focusLng },
        focusUserLat != null && focusUserLng != null ? { lat: focusUserLat, lng: focusUserLng } : null,
        { lat: ne.getLat() - sw.getLat(), lng: ne.getLng() - sw.getLng() }
      );
    }
    map.setCenter(new window.kakao.maps.LatLng(target.lat, target.lng));
  }, [mapInstanceReady, centerLat, centerLng, centerVersion, level, focusLat, focusLng, focusUserLat, focusUserLng]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !mapInstanceReady || !markerSdkReady) return;

    perfTimeStart("[perf] map-markers-diff");
    const kakao = window.kakao!.maps;
    const desired = new Set(visibleForMarkers.map((s) => s.id));
    const cur = storeMarkersRef.current;
    const selId = selectedStoreId;
    const images = getStoreMarkerImages(activeFilter);
    if (!images.normal || !images.selected) {
      perfTimeEnd("[perf] map-markers-diff");
      return;
    }
    for (const id of [...cur.keys()]) {
      if (!desired.has(id)) {
        cur.get(id)!.setMap(null);
        cur.delete(id);
        markerStackOrderRef.current.delete(id);
      }
    }

    const markerList: KakaoMarker[] = [];

    for (const store of visibleForMarkers) {
      const lat = Number(store.lat);
      const lng = Number(store.lng);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

      const isSelected = selId != null && store.id === selId;
      const image = isSelected ? images.selected : images.normal;
      let marker = cur.get(store.id);

      if (!markerStackOrderRef.current.has(store.id)) {
        markerStackOrderRef.current.set(store.id, nextMarkerStackOrderRef.current++);
      }

      if (!marker) {
        marker = new kakao.Marker({
          position: new kakao.LatLng(lat, lng),
          image,
          /** 지도 click 으로만 선택 — z-index 상단 마커가 클릭을 가로채지 않음 */
          clickable: false,
          zIndex: isSelected ? 100 : 1
        });
        cur.set(store.id, marker);
      } else {
        marker.setPosition(new kakao.LatLng(lat, lng));
        marker.setImage(image);
        marker.setZIndex(isSelected ? 100 : 1);
      }
      markerList.push(marker);
    }

    // Keep the selected store visible even when its neighbours are clustered.
    const selectedMarker = selId ? cur.get(selId) : undefined;
    syncMarkersWithClusterer(
      map,
      clustererRef,
      selectedMarker ? markerList.filter((marker) => marker !== selectedMarker) : markerList,
      true,
      { minLevel: MAP_CLUSTER_MIN_LEVEL }
    );
    selectedMarker?.setMap(map);

    perfTimeEnd("[perf] map-markers-diff");
  }, [visibleForMarkers, activeFilter, selectedStoreId, mapInstanceReady, markerSdkReady]);

  useEffect(() => {
    if (!mapRef.current || !mapInstanceReady || !markerSdkReady) return;

    const map = mapRef.current;
    const kakao = window.kakao.maps;

    if (!userMarkerPosition) {
      if (userMarkerRef.current) {
        userMarkerRef.current.setMap(null);
        userMarkerRef.current = null;
      }
      return;
    }

    const lat = Number(userMarkerPosition.lat);
    const lng = Number(userMarkerPosition.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;

    const position = new kakao.LatLng(lat, lng);
    const size = new kakao.Size(USER_MARKER_SIZE, USER_MARKER_SIZE);
    const offset = new kakao.Point(USER_MARKER_SIZE / 2, USER_MARKER_SIZE / 2);
    const image = new kakao.MarkerImage(USER_MARKER_SRC, size, { offset });

    if (!userMarkerRef.current) {
      userMarkerRef.current = new kakao.Marker({
        map,
        position,
        image,
        zIndex: 200
      });
    } else {
      userMarkerRef.current.setPosition(position);
      userMarkerRef.current.setZIndex(200);
    }
  }, [userMarkerPosition, mapInstanceReady, markerSdkReady]);

  return (
    <div ref={containerRef} className="kakao-map-root relative z-[1] h-full min-h-0 w-full" />
  );
}

const MapView = memo(MapViewInner);
export default MapView;
