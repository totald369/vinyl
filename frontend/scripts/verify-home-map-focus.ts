/** Run from frontend with node --import tsx scripts/verify-home-map-focus.ts */
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { useStores, type StoreData } from "../hooks/useStores";
import { getHomeFocusCenter, getHomeMapLevel } from "../lib/kakao/homeMapFocus";
import { DEFAULT_REGION, type LatLng } from "../lib/types";

const cookie = { lat: 37.528, lng: 126.932 };
const gps = { lat: 37.529, lng: 126.932 };
function store(id: string, position: LatLng, distance: number): StoreData {
  return { ...position, id, name: id, distance, hasTrashBag: true, hasSpecialBag: false, hasLargeWasteSticker: false };
}

// Simulate a rounded server preview, then a new GPS fix before its own fetch returns.
const initialStores = [
  store("stale", DEFAULT_REGION, 0),
  store("saved", cookie, 0.01),
  store("live", gps, 0.12)
];
function ListPreview({ location, listReference }: { location: LatLng | null; listReference?: LatLng }) {
  const { sortedStores } = useStores(location, { activeFilter: "payBag", initialListCenter: cookie, initialStores, listReference });
  return sortedStores.map(s => s.id).join(",");
}
assert.equal(renderToStaticMarkup(createElement(ListPreview, { location: null })), "saved,live");
assert.equal(renderToStaticMarkup(createElement(ListPreview, { location: gps })), "live,saved");
assert.equal(renderToStaticMarkup(createElement(ListPreview, { location: gps, listReference: cookie })), "saved,live");
assert.equal(getHomeMapLevel(), 2);
assert.equal(getHomeMapLevel(0.098), 2);
assert.equal(getHomeMapLevel(0.21), 3);
assert.equal(getHomeMapLevel(0.35), 4);

const span = { lat: 0.004, lng: 0.002 };
for (const origin of [null, cookie, DEFAULT_REGION, { lat: 37, lng: 125 }, { lat: 38, lng: 128 }]) {
  const center = getHomeFocusCenter(gps, origin, span);
  const x = 0.5 + (gps.lng - center.lng) / span.lng;
  const y = 0.5 - (gps.lat - center.lat) / span.lat;
  assert.ok(x > 0.33 && x < 0.67 && y > 0.28 && y < 0.46, "marker must clear the header and collapsed sheet");
}
console.log("PASS home map focus, distance ordering and visible marker position");
