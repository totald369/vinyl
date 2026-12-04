-- Phase 1: prepare the secure API without interrupting the currently deployed API.
-- Deploy the server-key-backed API before applying 0005_purchase_feedback_private.sql.
begin;

create index if not exists idx_purchase_feedbacks_device_store_created
  on public.purchase_feedbacks (device_key, store_id, created_at desc);

-- Contains only keyed IP hashes / hashed device buckets, never raw IP addresses.
create table if not exists public.purchase_feedback_rate_limits (
  scope text primary key,
  window_started_at timestamptz not null,
  request_count integer not null check (request_count > 0)
);
create index if not exists idx_purchase_feedback_rate_limits_window
  on public.purchase_feedback_rate_limits (window_started_at);
alter table public.purchase_feedback_rate_limits enable row level security;
revoke all on public.purchase_feedback_rate_limits from public, anon, authenticated;
grant select, insert, update, delete on public.purchase_feedback_rate_limits to service_role;

create or replace function public.purchase_feedback_stats(p_store_id text)
returns jsonb
-- VOLATILE lets the submit RPC see its own just-inserted feedback in this count.
language sql volatile security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'successCount', count(*) filter (where feedback_type = 'success'),
    'failureCount', count(*) filter (where feedback_type = 'failure')
  )
  from public.purchase_feedbacks
  where store_id = p_store_id
    and created_at >= statement_timestamp() - interval '3 days';
$$;
revoke all on function public.purchase_feedback_stats(text) from public, anon, authenticated;
grant execute on function public.purchase_feedback_stats(text) to service_role;

-- The UPSERT locks one shared row until the surrounding RPC transaction finishes.
-- In particular, the device bucket serializes all requests for the same device,
-- even when requests arrive on different server instances or from different IPs.
create or replace function public.consume_purchase_feedback_limit(
  p_scope text, p_limit integer
)
returns integer
language plpgsql volatile security invoker
set search_path = ''
as $$
declare
  v_now timestamptz := clock_timestamp();
  v_window timestamptz;
  v_count integer;
begin
  insert into public.purchase_feedback_rate_limits as limits
    (scope, window_started_at, request_count)
  values (p_scope, v_now, 1)
  on conflict (scope) do update set
    window_started_at = case
      when limits.window_started_at <= v_now - interval '1 minute'
      then v_now else limits.window_started_at end,
    request_count = case
      when limits.window_started_at <= v_now - interval '1 minute'
      then 1 else least(limits.request_count + 1, p_limit + 1) end
  returning window_started_at, request_count into v_window, v_count;

  if v_count > p_limit then
    return greatest(1, ceil(extract(epoch from
      v_window + interval '1 minute' - clock_timestamp()))::integer);
  end if;
  return 0;
end;
$$;
revoke all on function public.consume_purchase_feedback_limit(text, integer)
  from public, anon, authenticated;
grant execute on function public.consume_purchase_feedback_limit(text, integer) to service_role;

create or replace function public.submit_purchase_feedback(
  p_store_id text,
  p_feedback_type text,
  p_device_key text,
  p_source_hash text
)
returns jsonb
language plpgsql volatile security invoker
set search_path = ''
set lock_timeout = '3s'
as $$
declare
  v_retry integer;
  v_now timestamptz;
  v_previous_at timestamptz;
  v_previous_type text;
begin
  if p_store_id is null or length(p_store_id) not between 1 and 128
    or p_store_id <> btrim(p_store_id)
    or p_feedback_type is null or p_feedback_type not in ('success', 'failure')
    or p_device_key is null or p_device_key !~ '^[A-Za-z0-9_-]{8,128}$'
    or p_source_hash is null or p_source_hash !~ '^[a-f0-9]{64}$' then
    raise exception using errcode = '22023', message = 'invalid_feedback_input';
  end if;

  -- At most 1,000 expired buckets per call: bounded work, no raw-IP history.
  delete from public.purchase_feedback_rate_limits
  where scope in (
    select scope from public.purchase_feedback_rate_limits
    where window_started_at < clock_timestamp() - interval '1 day'
    order by window_started_at limit 1000
    for update skip locked
  );

  v_retry := public.consume_purchase_feedback_limit('source:' || p_source_hash, 30);
  if v_retry > 0 then
    return jsonb_build_object('status', 'rate_limited', 'retryAfter', v_retry);
  end if;
  v_retry := public.consume_purchase_feedback_limit('device:' || md5(p_device_key), 6);
  if v_retry > 0 then
    return jsonb_build_object('status', 'rate_limited', 'retryAfter', v_retry);
  end if;

  -- The device bucket's row lock remains held here until RPC commit, making the
  -- following read + insert atomic for this device across concurrent requests.
  v_now := clock_timestamp();
  select created_at, feedback_type into v_previous_at, v_previous_type
  from public.purchase_feedbacks
  where device_key = p_device_key and store_id = p_store_id
    and created_at > v_now - interval '24 hours'
  order by created_at desc limit 1;
  if found then
    return public.purchase_feedback_stats(p_store_id) || jsonb_build_object(
      'status', 'duplicate', 'submittedAt', v_previous_at,
      'feedbackType', v_previous_type,
      'retryAfter', greatest(1, ceil(extract(epoch from
        v_previous_at + interval '24 hours' - v_now))::integer)
    );
  end if;

  -- Existing nullable created_at rows remain untouched. New writes always use
  -- the database clock and a validated non-null device key.
  insert into public.purchase_feedbacks (store_id, feedback_type, device_key, created_at)
  values (p_store_id, p_feedback_type, p_device_key, v_now);
  return public.purchase_feedback_stats(p_store_id) || jsonb_build_object(
    'status', 'created', 'submittedAt', v_now, 'feedbackType', p_feedback_type
  );
end;
$$;
revoke all on function public.submit_purchase_feedback(text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.submit_purchase_feedback(text, text, text, text) to service_role;
grant select, insert on public.purchase_feedbacks to service_role;

commit;
