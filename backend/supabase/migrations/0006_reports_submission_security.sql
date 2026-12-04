-- Keep anonymous report submission, but only administrators may approve or read
-- raw reports. Existing records and their review status are left untouched.
begin;

alter table public.reports enable row level security;

-- Revoke broad/legacy grants (including column grants). The browser supplies only
-- these fields: UUID and creation time must always come from the database defaults.
revoke all on public.reports from public, anon, authenticated;
grant insert (
  report_type, store_id, name, road_address, detail_address, lat, lng,
  has_trash_bag, has_special_bag, has_large_waste_sticker, message, status
) on public.reports to anon;
grant select, insert, update, delete on public.reports to service_role;

drop policy if exists "anon can insert reports" on public.reports;
drop policy if exists "reports_anon_submit_pending" on public.reports;
create policy "reports_anon_submit_pending"
  on public.reports as permissive for insert to anon
  with check (status = 'pending' and report_type in ('new_store', 'edit_request'));

-- Restrictive policies are ANDed with every applicable permissive policy, so a
-- legacy or subsequently added WITH CHECK (true) policy cannot bypass approval.
-- Do not grant authenticated clients new submission rights: the existing app
-- submits with anon, while administrative service_role access bypasses RLS.
drop policy if exists "reports_client_insert_pending_only" on public.reports;
create policy "reports_client_insert_pending_only"
  on public.reports as restrictive for insert to anon, authenticated
  with check (status = 'pending' and report_type in ('new_store', 'edit_request'));

drop policy if exists "reports_client_no_raw_select" on public.reports;
create policy "reports_client_no_raw_select"
  on public.reports as restrictive for select to anon, authenticated
  using (false);

drop policy if exists "reports_client_no_update" on public.reports;
create policy "reports_client_no_update"
  on public.reports as restrictive for update to anon, authenticated
  using (false) with check (false);

drop policy if exists "reports_client_no_delete" on public.reports;
create policy "reports_client_no_delete"
  on public.reports as restrictive for delete to anon, authenticated
  using (false);

commit;
