-- Requires 0006, 0007 and public.reports (frontend/supabase/reports_schema.sql).
-- The report remains pending. Only the private review queue links to the original submission.
begin;
set local lock_timeout = '3s';

alter table public.reports add column if not exists purchase_feedback_id uuid
  references public.purchase_feedbacks(id) on delete set null;
create unique index if not exists reports_purchase_feedback_id_uidx
  on public.reports (purchase_feedback_id);

-- Keep the existing three-day counts independent of the visibility of each reason.
-- VOLATILE also lets the submission RPCs include the row just written.
create or replace function public.purchase_feedback_stats(p_store_id text)
returns jsonb language sql volatile security invoker set search_path = ''
as $$
  with latest as (
    select failure_reason as reason, max(created_at) as last_at
    from public.purchase_feedbacks
    where store_id = p_store_id and feedback_type = 'failure'
      and (failure_reason in ('not_sold', 'closed')
        or (failure_reason in ('out_of_stock', 'size_or_district_mismatch', 'other')
          and created_at > statement_timestamp() - interval '168 hours'))
    group by failure_reason
  )
  select jsonb_build_object(
    'successCount', count(*) filter (where feedback_type = 'success'),
    'failureCount', count(*) filter (where feedback_type = 'failure'),
    'failureReasons', coalesce((
      select jsonb_agg(jsonb_build_object(
        'reason', reason,
        'expiresAt', case when reason not in ('not_sold', 'closed')
          then last_at + interval '168 hours' end
      ) order by reason) from latest
    ), '[]'::jsonb)
  )
  from public.purchase_feedbacks
  where store_id = p_store_id and created_at >= statement_timestamp() - interval '3 days';
$$;

-- Used both on submission and for a one-off catch-up of existing stores.
-- The server supplies the name and address from its trusted store index.
create or replace function public.queue_purchase_feedback_reports(
  p_store_id text, p_store_name text, p_store_address text
) returns integer language plpgsql volatile security invoker set search_path = ''
as $$
declare
  inserted integer;
begin
  if nullif(btrim(p_store_name), '') is null or nullif(btrim(p_store_address), '') is null then
    raise exception using errcode = '22023', message = 'missing_store_snapshot';
  end if;

  insert into public.reports
    (purchase_feedback_id, report_type, store_id, name, road_address, status, created_at, message)
  select f.id, 'edit_request', f.store_id, btrim(p_store_name), btrim(p_store_address),
    'pending', f.created_at,
    case f.failure_reason
      when 'not_sold' then '[closed] [못 샀어요 · 미판매] 원래 안 판대요'
      when 'closed' then '[closed] [못 샀어요 · 영업 여부] 가게가 없어졌거나 문을 닫았어요'
    end
  from public.purchase_feedbacks f
  where f.store_id = p_store_id and f.feedback_type = 'failure'
    and f.failure_reason in ('not_sold', 'closed')
    and not exists (select 1 from public.reports r where r.purchase_feedback_id = f.id)
  order by f.id
  on conflict (purchase_feedback_id) do nothing;
  get diagnostics inserted = row_count;
  return inserted;
end;
$$;

-- Keep the original rate-limit / device locks and validation in the same transaction.
create or replace function public.submit_purchase_feedback_report(
  p_store_id text, p_device_key text, p_source_hash text, p_failure_reason text,
  p_store_name text, p_store_address text
) returns jsonb language plpgsql volatile security invoker set search_path = '' set lock_timeout = '3s'
as $$
declare
  result jsonb;
begin
  if p_failure_reason is null or p_failure_reason not in ('not_sold', 'closed') then
    raise exception using errcode = '22023', message = 'invalid_failure_reason';
  end if;
  result := public.submit_purchase_feedback_with_reason(
    p_store_id, 'failure', p_device_key, p_source_hash, p_failure_reason, null);
  if result->>'status' = 'created' then
    perform public.queue_purchase_feedback_reports(p_store_id, p_store_name, p_store_address);
  end if;
  return result;
end;
$$;

revoke all on function public.purchase_feedback_stats(text),
  public.queue_purchase_feedback_reports(text,text,text),
  public.submit_purchase_feedback_report(text,text,text,text,text,text)
  from public, anon, authenticated;
grant execute on function public.purchase_feedback_stats(text),
  public.queue_purchase_feedback_reports(text,text,text),
  public.submit_purchase_feedback_report(text,text,text,text,text,text) to service_role;
commit;
