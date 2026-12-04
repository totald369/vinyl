/** Local PostgreSQL engine only; never connects to Supabase or production data. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PGlite } from "@electric-sql/pglite";

async function main() {
  const db = new PGlite();
  let passed = 0;
  const verify = async (name: string, run: () => Promise<void>) => {
    await run();
    passed++;
    console.log(`PASS ${name}`);
  };
  const asRole = async <T>(role: "anon" | "authenticated" | "service_role", run: () => Promise<T>) => {
    await db.exec(`set role ${role}`);
    try { return await run(); } finally { await db.exec("reset role"); }
  };
  const rpc = async (store: string, device: string, source = "a".repeat(64), type = "success") => {
    const result = await db.query<{ result: Record<string, unknown> }>(
      "select public.submit_purchase_feedback($1, $2, $3, $4) as result",
      [store, type, device, source]
    );
    return result.rows[0].result;
  };
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      grant usage on schema public to anon, authenticated, service_role;
      create table public.purchase_feedbacks (
        id uuid primary key default gen_random_uuid(),
        store_id text not null,
        feedback_type text not null check(feedback_type in ('success','failure')),
        device_key text,
        created_at timestamptz default now()
      );
      alter table public.purchase_feedbacks enable row level security;
      grant all on public.purchase_feedbacks to anon, authenticated, service_role;
      grant select (device_key), insert (store_id, feedback_type, device_key) on public.purchase_feedbacks to anon;
      create policy "Allow public read purchase feedbacks" on public.purchase_feedbacks for select to anon using(true);
      create policy "Allow public insert purchase feedbacks" on public.purchase_feedbacks for insert to anon
        with check (feedback_type in ('success','failure') and store_id is not null);
      create policy "Unknown legacy policy" on public.purchase_feedbacks for all to authenticated using(true) with check(true);
      insert into public.purchase_feedbacks(store_id,feedback_type,device_key,created_at) values
        ('legacy','success','legacy-device',now()-interval '2 hours'),
        ('legacy','failure',null,now()-interval '5 days'),
        ('legacy','failure',null,null);
    `);
    await db.exec(readFileSync(resolve("../backend/supabase/migrations/0004_purchase_feedback_secure_api.sql"), "utf8"));

    await verify("prepare migration preserves old API access and existing nullable records", async () => {
      const { rows } = await asRole("anon", () => db.query<{ count: number }>("select count(*)::int as count from public.purchase_feedbacks"));
      assert.equal(rows[0].count, 3);
      const stats = await asRole("service_role", () => db.query<{ result: unknown }>("select public.purchase_feedback_stats('legacy') as result"));
      assert.deepEqual(stats.rows[0].result, { successCount: 1, failureCount: 0 });
    });

    await db.exec(readFileSync(resolve("../backend/supabase/migrations/0005_purchase_feedback_private.sql"), "utf8"));
    await verify("anon and authenticated cannot read raw rows, columns, insert, or call RPCs", async () => {
      for (const role of ["anon", "authenticated"] as const) {
        await asRole(role, async () => {
          for (const query of [
            "select * from public.purchase_feedbacks",
            "select device_key from public.purchase_feedbacks",
            "insert into public.purchase_feedbacks(store_id,feedback_type,device_key) values('x','success','attacker-device')",
            "select public.purchase_feedback_stats('legacy')",
            `select public.submit_purchase_feedback('x','success','attacker-device','${"a".repeat(64)}')`,
            "select public.consume_purchase_feedback_limit('bypass',1000000)",
            "select * from public.purchase_feedback_rate_limits"
          ]) await assert.rejects(db.query(query), /permission denied/i);
        });
      }
      const permissions = await db.query<{ granted: boolean }>(
        "select has_column_privilege('anon', 'public.purchase_feedbacks', 'device_key', 'SELECT') as granted"
      );
      assert.equal(permissions.rows[0].granted, false);
    });

    await verify("server aggregate output contains only recent counts", async () => {
      const result = await asRole("service_role", () => db.query<{ result: unknown }>("select public.purchase_feedback_stats('legacy') as result"));
      assert.deepEqual(result.rows[0].result, { successCount: 1, failureCount: 0 });
    });

    await verify("existing recent records block a second submission and preserve original time/type", async () => {
      const result = await asRole("service_role", () => rpc("legacy", "legacy-device", "b".repeat(64), "failure"));
      assert.equal(result.status, "duplicate");
      assert.equal(result.feedbackType, "success");
      assert.equal(result.successCount, 1);
      assert.equal(result.failureCount, 0);
      assert.ok(typeof result.submittedAt === "string");
    });

    await verify("new insert is counted immediately and repeated submissions insert once", async () => {
      const first = await asRole("service_role", () => rpc("new-store", "new-device"));
      assert.equal(first.status, "created");
      assert.equal(first.successCount, 1);
      const second = await asRole("service_role", () => rpc("new-store", "new-device", "c".repeat(64), "failure"));
      assert.equal(second.status, "duplicate");
      assert.equal(second.submittedAt, first.submittedAt);
      assert.equal(second.successCount, 1);
      assert.equal(second.failureCount, 0);
      const rows = await db.query<{ count: number }>("select count(*)::int as count from public.purchase_feedbacks where store_id='new-store'");
      assert.equal(rows.rows[0].count, 1);
    });

    await verify("24-hour rolling cutoff blocks a recent record and allows an expired one", async () => {
      await db.exec("update public.purchase_feedbacks set created_at=clock_timestamp()-interval '23 hours 59 minutes' where store_id='new-store'");
      assert.equal((await asRole("service_role", () => rpc("new-store", "new-device"))).status, "duplicate");
      await db.exec("update public.purchase_feedbacks set created_at=clock_timestamp()-interval '24 hours' where store_id='new-store'");
      assert.equal((await asRole("service_role", () => rpc("new-store", "new-device"))).status, "created");
    });

    await verify("different stores/devices remain independent", async () => {
      assert.equal((await asRole("service_role", () => rpc("another-store", "new-device"))).status, "created");
      assert.equal((await asRole("service_role", () => rpc("new-store", "another-device"))).status, "created");
    });

    await verify("batched repeated RPC requests create one feedback row", async () => {
      // PGlite queues queries on one connection. This checks repeated results;
      // cross-session serialization relies on PostgreSQL's device-bucket row lock.
      const results = await asRole("service_role", () => Promise.all(
        Array.from({ length: 4 }, () => rpc("batch-store", "batch-device", "d".repeat(64)))
      ));
      assert.equal(results.filter((r) => r.status === "created").length, 1);
      assert.equal(results.filter((r) => r.status === "duplicate").length, 3);
    });

    await verify("shared device limit blocks a seventh attempt across different stores", async () => {
      await asRole("service_role", async () => {
        for (let i = 0; i < 6; i++) assert.equal((await rpc(`device-rate-${i}`, "limited-device", "e".repeat(64))).status, "created");
        const blocked = await rpc("device-rate-7", "limited-device", "f".repeat(64));
        assert.equal(blocked.status, "rate_limited");
        assert.ok(Number(blocked.retryAfter) > 0);
      });
    });

    await verify("source limit survives device-key changes and resumes after its window", async () => {
      await asRole("service_role", async () => {
        for (let i = 0; i < 30; i++) {
          assert.equal((await rpc(`source-rate-${i}`, `source-device-${i}`, "1".repeat(64))).status, "created");
        }
        assert.equal((await rpc("source-rate-31", "source-device-31", "1".repeat(64))).status, "rate_limited");
      });
      await db.exec(`update public.purchase_feedback_rate_limits set window_started_at=clock_timestamp()-interval '61 seconds'
        where scope='source:${"1".repeat(64)}'`);
      assert.equal((await asRole("service_role", () => rpc("source-rate-31", "source-device-31", "1".repeat(64)))).status, "created");
    });

    await verify("invalid database RPC inputs never insert feedback", async () => {
      await asRole("service_role", async () => {
        for (const args of [
          ["x", "success", null, "a".repeat(64)],
          ["x", "success", "", "a".repeat(64)],
          ["x", "other", "valid-device", "a".repeat(64)],
          [" ", "success", "valid-device", "a".repeat(64)],
          ["x", "success", "valid-device", "203.0.113.1"]
        ]) await assert.rejects(db.query("select public.submit_purchase_feedback($1,$2,$3,$4)", args), /invalid_feedback_input/);
      });
    });

    await verify("expired rate buckets are cleaned and final privileges remain closed after reruns", async () => {
      await db.exec("insert into public.purchase_feedback_rate_limits values('expired',now()-interval '2 days',1)");
      await asRole("service_role", () => rpc("cleanup-store", "cleanup-device", "2".repeat(64)));
      const old = await db.query("select scope from public.purchase_feedback_rate_limits where scope='expired'");
      assert.equal(old.rows.length, 0);
      await db.exec(readFileSync(resolve("../backend/supabase/migrations/0004_purchase_feedback_secure_api.sql"), "utf8"));
      await db.exec(readFileSync(resolve("../backend/supabase/migrations/0005_purchase_feedback_private.sql"), "utf8"));
      await asRole("anon", () => assert.rejects(db.query("select device_key from public.purchase_feedbacks"), /permission denied/));
    });
    console.log(`PASS: ${passed} purchase-feedback PostgreSQL contracts (local PGlite)`);
  } finally {
    await db.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
