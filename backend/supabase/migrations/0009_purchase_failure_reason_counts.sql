-- Add a public count to each category, without exposing device keys or free text.
-- Preserve the old three-day totals and the report queue introduced in 0008.
begin;
create or replace function public.purchase_feedback_stats(p_store_id text)
returns jsonb language sql volatile security invoker set search_path = ''
as $$
  with reasons as (
    select failure_reason as reason, max(created_at) as last_at,
           count(distinct device_key) + count(*) filter (where device_key is null) as reporters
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
        'reason', reason, 'count', reporters,
        'expiresAt', case when reason not in ('not_sold', 'closed')
          then last_at + interval '168 hours' end
      ) order by reason) from reasons
    ), '[]'::jsonb)
  )
  from public.purchase_feedbacks
  where store_id = p_store_id and created_at >= statement_timestamp() - interval '3 days';
$$;
revoke all on function public.purchase_feedback_stats(text) from public, anon, authenticated;
grant execute on function public.purchase_feedback_stats(text) to service_role;
commit;
