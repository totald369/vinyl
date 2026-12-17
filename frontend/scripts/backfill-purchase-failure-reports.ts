/**
 * Run from frontend after applying 0008 and deploying the new API.
 * node --conditions=react-server --env-file=.env.local --import tsx scripts/backfill-purchase-failure-reports.ts [--apply]
 */
import { createClient } from "@supabase/supabase-js";
import { getMergedStoreById } from "../lib/server/getMergedStoreById";

async function main() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SECRET_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Missing server credentials");
  const db = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
  const apply = process.argv.includes("--apply");
  const storeIds = new Set<string>();
  let lastId: string | undefined;
  for (;;) {
    let query = db.from("purchase_feedbacks").select("id,store_id")
      .eq("feedback_type", "failure").in("failure_reason", ["closed", "not_sold"])
      .order("id").limit(500);
    if (lastId) query = query.gt("id", lastId);
    const { data, error } = await query;
    if (error) throw new Error(`Feedback read failed: ${error.code}`);
    if (!data.length) break;
    for (const row of data) storeIds.add(row.store_id);
    lastId = data[data.length - 1].id;
  }

  let inserted = 0;
  let unresolved = 0;
  for (const storeId of storeIds) {
    const store = getMergedStoreById(storeId);
    const address = store?.roadAddress?.trim() || store?.address?.trim();
    if (!store?.name.trim() || !address) {
      unresolved++;
      continue;
    }
    if (!apply) continue;
    const { data, error } = await db.rpc("queue_purchase_feedback_reports", {
      p_store_id: storeId, p_store_name: store.name.trim(), p_store_address: address
    });
    if (error) throw new Error(`Report creation failed: ${error.code}`);
    inserted += data;
  }
  console.log({ mode: apply ? "apply" : "dry-run", stores: storeIds.size, unresolved, inserted });
  if (unresolved > 0) process.exitCode = 1;
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
