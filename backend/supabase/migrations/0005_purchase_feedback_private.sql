-- Phase 2: apply ONLY after the secure API and its server-only key are deployed.
-- See frontend/scripts/README-purchase-feedback-security.txt for rollout checks.
-- Do not apply this before deploying: the previous API falls back to anon.
begin;

alter table public.purchase_feedbacks enable row level security;
-- Policy names differ between existing production and the original migration.
drop policy if exists "Anon select purchase_feedbacks" on public.purchase_feedbacks;
drop policy if exists "Anon insert purchase_feedbacks" on public.purchase_feedbacks;
drop policy if exists "Allow public read purchase feedbacks" on public.purchase_feedbacks;
drop policy if exists "Allow public insert purchase feedbacks" on public.purchase_feedbacks;
-- Privilege revocation also closes access granted by any differently named policy.
revoke all on public.purchase_feedbacks from public, anon, authenticated;
grant select, insert on public.purchase_feedbacks to service_role;

commit;
