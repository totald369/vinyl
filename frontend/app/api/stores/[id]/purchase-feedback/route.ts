import { getMergedStoreById } from "@/lib/server/getMergedStoreById";
import {
  createPurchaseFeedbackHandlers,
  getPurchaseFeedbackRequestSource
} from "@/lib/server/purchaseFeedbackService";
import { getPurchaseFeedbackBackend } from "@/lib/supabase/purchaseFeedbackServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const handlers = createPurchaseFeedbackHandlers({
  getBackend: getPurchaseFeedbackBackend,
  storeExists: (id) => Boolean(getMergedStoreById(id)),
  getRequestSource: (request) => getPurchaseFeedbackRequestSource(request, process.env),
  logError: (code) => console.error("[purchase-feedback]", code)
});

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return handlers.GET(request, (await params).id);
}

export async function POST(request: Request, { params }: Context) {
  return handlers.POST(request, (await params).id);
}
