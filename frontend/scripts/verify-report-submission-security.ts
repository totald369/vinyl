/** Synthetic local PostgreSQL fixtures only; no Supabase or production writes. */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { PGlite } from "@electric-sql/pglite";
import ts from "typescript";
import { validateAndNormalizeReport } from "../lib/reports";

type Role = "anon" | "authenticated" | "service_role";
const formNew = {
  report_type: "new_store", store_id: null, name: "Synthetic Shop",
  road_address: "Synthetic Street 1", detail_address: "Private fixture note",
  lat: 37.5, lng: 127, has_trash_bag: true, has_special_bag: false,
  has_large_waste_sticker: false, message: "Synthetic product selection"
};
const formEdit = {
  ...formNew, report_type: "edit_request", store_id: "fixture-store",
  detail_address: "", lat: null, lng: null, message: "[closed] Synthetic closure"
};

function actualFormPayloadFields(filename: string): string[] {
  const source = ts.createSourceFile(filename, readFileSync(filename, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let fields: string[] | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === "payload" &&
      node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
      fields = node.initializer.properties.map((property) => {
        assert.ok(ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property));
        assert.ok(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name));
        return property.name.text;
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  assert.ok(fields, `No report payload found in ${filename}`);
  return fields;
}

async function main() {
  const db = new PGlite();
  const migration = readFileSync(resolve("../backend/supabase/migrations/0006_reports_submission_security.sql"), "utf8");
  let passed = 0;
  const verify = async (name: string, run: () => Promise<void>) => {
    await run(); passed++; console.log(`PASS ${name}`);
  };
  const asRole = async <T>(role: Role, run: () => Promise<T>) => {
    await db.exec(`set role ${role}`);
    try { return await run(); } finally { await db.exec("reset role"); }
  };
  const insert = (row: Record<string, unknown>, returning = false) => {
    const keys = Object.keys(row);
    assert.ok(keys.every((key) => /^[a-z_]+$/.test(key)));
    const sql = `insert into public.reports (${keys.join(",")}) values (${keys.map((_, i) => `$${i + 1}`).join(",")})` +
      (returning ? " returning id,status,created_at" : "");
    return db.query(sql, keys.map((key) => row[key]));
  };
  try {
    await db.exec(`
      create role anon;
      create role authenticated;
      create role service_role bypassrls;
      grant usage on schema public to anon, authenticated, service_role;
      create table public.reports (
        id uuid primary key default gen_random_uuid(),
        report_type text not null check (report_type in ('new_store','edit_request')),
        store_id text, name text not null, road_address text not null,
        detail_address text, lat double precision, lng double precision,
        has_trash_bag boolean not null default false,
        has_special_bag boolean not null default false,
        has_large_waste_sticker boolean not null default false,
        message text,
        status text not null default 'pending' check (status in ('pending','approved','rejected')),
        created_at timestamptz not null default now()
      );
      alter table public.reports enable row level security;
      grant all on public.reports to anon, authenticated, service_role;
      grant select(message), insert(id,created_at) on public.reports to anon;
      create policy "anon can insert reports" on public.reports for insert to anon with check (true);
      insert into public.reports(report_type,name,road_address,status,detail_address,message)
      values ('new_store','Existing approved fixture','Fixture Road','approved',null,null);
    `);
    const original = (await db.query("select * from public.reports")).rows;
    await db.exec(migration);

    await verify("migration leaves all existing rows and administrator approvals unchanged", async () => {
      assert.deepEqual((await db.query("select * from public.reports")).rows, original);
    });

    await verify("both actual browser form payloads have INSERT access without ID or timestamp access", async () => {
      for (const filename of ["app/report/page.tsx", "app/edit-request/page.tsx"]) {
        const fields = actualFormPayloadFields(resolve(filename));
        assert.ok(!fields.includes("id") && !fields.includes("created_at"));
        for (const field of fields) {
          const result = await db.query<{ granted: boolean }>(
            "select has_column_privilege('anon','public.reports',$1,'INSERT') as granted", [field]);
          assert.equal(result.rows[0].granted, true, `${filename}: ${field}`);
        }
      }
      for (const field of ["id", "created_at"]) {
        const result = await db.query<{ granted: boolean }>(
          "select has_column_privilege('anon','public.reports',$1,'INSERT') as granted", [field]);
        assert.equal(result.rows[0].granted, false);
      }
    });

    await verify("anonymous new-store and edit-request submissions keep pending defaults and nullable fields", async () => {
      await asRole("anon", () => insert(formNew));
      await asRole("anon", () => insert(formEdit));
      const rows = (await db.query<{ id: string; status: string; created_at: string }>(
        "select id,status,created_at from public.reports where name='Synthetic Shop'")).rows;
      assert.equal(rows.length, 2);
      assert.ok(rows.every((row) => row.status === "pending" &&
        /^[0-9a-f-]{36}$/.test(row.id) && Number.isFinite(Date.parse(row.created_at))));
    });

    await verify("forged review statuses and client-provided UUID/timestamps are rejected", async () => {
      for (const status of ["approved", "rejected", "unknown", null]) {
        await asRole("anon", () => assert.rejects(insert({ ...formNew, status })));
      }
      for (const extra of [{ id: "00000000-0000-4000-8000-000000000001" }, { created_at: "2099-01-01T00:00:00Z" }]) {
        await asRole("anon", () => assert.rejects(insert({ ...formNew, ...extra }), /permission denied/i));
      }
      await asRole("anon", () => insert({ ...formNew, status: "pending" }));
    });

    await verify("anonymous and authenticated clients cannot read, update, delete or return raw reports", async () => {
      for (const role of ["anon", "authenticated"] as const) {
        await asRole(role, async () => {
          for (const sql of ["select * from public.reports", "select message from public.reports",
            "update public.reports set status='approved'", "delete from public.reports"]) {
            await assert.rejects(db.query(sql), /permission denied/i);
          }
          await assert.rejects(insert(formNew, true), /permission denied/i);
        });
      }
      await asRole("authenticated", () => assert.rejects(insert(formNew), /permission denied/i));
    });

    await verify("restrictive policies defeat later permissive rules without enabling authenticated submission", async () => {
      await db.exec(`
        create policy "future permissive fixture" on public.reports for all to anon, authenticated using (true) with check (true);
        grant select,update,delete on public.reports to anon,authenticated;
      `);
      for (const role of ["anon", "authenticated"] as const) {
        await asRole(role, async () => {
          assert.equal((await db.query("select * from public.reports")).rows.length, 0);
          assert.equal((await db.query("update public.reports set status='approved' returning id")).rows.length, 0);
          assert.equal((await db.query("delete from public.reports returning id")).rows.length, 0);
        });
      }
      await asRole("anon", () => assert.rejects(insert({ ...formNew, status: "approved" }), /row-level security/i));
      await asRole("anon", () => insert(formNew));
      await asRole("authenticated", () => assert.rejects(insert(formNew), /permission denied/i));
      await db.exec(migration);
    });

    await verify("API normalization ignores forged authority fields and service-role insert can return receipt", async () => {
      const result = validateAndNormalizeReport({ ...formNew, status: "approved",
        id: "00000000-0000-4000-8000-000000000002", created_at: "2099-01-01T00:00:00Z" });
      assert.ok(result.ok);
      assert.equal(result.data.status, "pending");
      assert.ok(!("id" in result.data) && !("created_at" in result.data));
      const receipt = await asRole("service_role", () => insert(result.data, true));
      assert.equal(receipt.rows.length, 1);
      assert.equal((receipt.rows[0] as Record<string, unknown>).status, "pending");
      await asRole("anon", () => insert(result.data));
    });

    await verify("administrator service role retains raw review and approval rights", async () => {
      await asRole("service_role", async () => {
        const result = await db.query("update public.reports set status='approved' where name='Synthetic Shop' returning id,status");
        assert.ok(result.rows.length > 0);
        assert.ok((await db.query("select message from public.reports")).rows.length > 0);
      });
    });

    await verify("reapplying the migration preserves data and all access boundaries", async () => {
      const before = (await db.query("select * from public.reports order by id")).rows;
      await db.exec(migration);
      assert.deepEqual((await db.query("select * from public.reports order by id")).rows, before);
      await asRole("anon", () => assert.rejects(insert({ ...formNew, status: "approved" }), /row-level security/i));
      await asRole("anon", () => insert(formNew));
      await asRole("authenticated", () => assert.rejects(insert(formNew), /permission denied/i));
    });

    await verify("generic report API client prefers the new server secret without making live requests", async () => {
      const script = `
        const assert = require('node:assert/strict');
        const {getSupabaseServerClient} = require('./lib/supabase/server.ts');
        const key = process.env.SUPABASE_SECRET_KEY;
        let requests = 0;
        global.fetch = async (_url, options) => {
          requests++;
          assert.equal(new Headers(options.headers).get('apikey'), key);
          return new Response('[]', {status:201,headers:{'content-type':'application/json'}});
        };
        (async () => {
          const client = getSupabaseServerClient(); assert.ok(client);
          const result = await client.from('reports').insert({report_type:'new_store',name:'Fixture',road_address:'Fixture',status:'pending'});
          assert.equal(result.error, null); assert.equal(requests, 1);
        })().catch(() => {process.exitCode=1;});
      `;
      const child = spawnSync(process.execPath, ["--import", "tsx", "-e", script], {
        cwd: process.cwd(), encoding: "utf8", timeout: 10_000,
        env: { ...process.env,
          NEXT_PUBLIC_SUPABASE_URL: "https://synthetic-project.supabase.co",
          SUPABASE_SECRET_KEY: "sb_secret_synthetic_test_only_key",
          SUPABASE_SERVICE_ROLE_KEY: "synthetic_legacy_key",
          NEXT_PUBLIC_SUPABASE_ANON_KEY: "synthetic_public_key",
          NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: "synthetic_publishable_key" }
      });
      assert.equal(child.status, 0, "Server-secret compatibility fixture failed");
      assert.ok(!child.stdout.includes("sb_secret_") && !child.stderr.includes("sb_secret_"));
    });

    console.log(`PASS: ${passed} report submission security contracts (synthetic local data only)`);
  } finally { await db.close(); }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
