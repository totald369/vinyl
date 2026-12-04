import "server-only";
import { createClient } from "@supabase/supabase-js";
import type { PurchaseFeedbackBackend } from "@/lib/server/purchaseFeedbackService";

let cached: { url: string; key: string; backend: PurchaseFeedbackBackend } | null = null;

function isServerKey(key: string): boolean {
  if (key.startsWith("sb_secret_")) return key.length > 24;
  try {
    const payload = JSON.parse(Buffer.from(key.split(".")[1] ?? "", "base64url").toString("utf8"));
    return payload.role === "service_role";
  } catch {
    return false;
  }
}

/** No publishable/anon fallback: this client may access private feedback data. */
export function getPurchaseFeedbackBackend(): PurchaseFeedbackBackend | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SECRET_KEY?.trim() || process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key || !isServerKey(key)) return null;
  const rateLimitSecret = process.env.PURCHASE_FEEDBACK_RATE_LIMIT_SECRET?.trim() || key;
  if (cached?.url === url && cached.key === key && cached.backend.rateLimitSecret === rateLimitSecret) {
    return cached.backend;
  }
  const client = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false }
  });
  const backend: PurchaseFeedbackBackend = {
    rpc: (name, args) => client.rpc(name, args),
    rateLimitSecret
  };
  cached = { url, key, backend };
  return backend;
}
