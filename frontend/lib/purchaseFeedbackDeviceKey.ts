import { PURCHASE_FEEDBACK_DEVICE_KEY } from "@/lib/purchaseFeedbackConstants";

let sessionDeviceKey = "";

function createDeviceKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`;
}

/** API `device_key` 및 중복 완화용 — 기기당 1회 생성해 localStorage에 유지 */
export function getOrCreateDeviceKey(): string {
  if (typeof window === "undefined") return "";
  try {
    let v = window.localStorage.getItem(PURCHASE_FEEDBACK_DEVICE_KEY);
    if (!v || !/^[A-Za-z0-9_-]{8,128}$/.test(v)) {
      v = sessionDeviceKey || createDeviceKey();
      sessionDeviceKey = v;
      window.localStorage.setItem(PURCHASE_FEEDBACK_DEVICE_KEY, v);
    }
    sessionDeviceKey = v;
    return v;
  } catch {
    sessionDeviceKey ||= createDeviceKey();
    return sessionDeviceKey;
  }
}
