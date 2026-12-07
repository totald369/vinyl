-- Apply before deploying the reason-aware API. Legacy API writes remain valid.
-- Reason text is private, like the existing raw purchase-feedback records.
begin;

alter table public.purchase_feedbacks
  add column if not exists failure_reason text,
  add column if not exists failure_reason_detail text;

-- Existing/legacy failures may lack a reason. New reason-aware writes require one
-- in the RPC below; no historical reason is inferred or backfilled.
alter table public.purchase_feedbacks drop constraint if exists purchase_feedback_failure_reason_valid;
alter table public.purchase_feedbacks add constraint purchase_feedback_failure_reason_valid check (
  (failure_reason is null and failure_reason_detail is null)
  or (feedback_type = 'failure' and failure_reason is not null and (
    (failure_reason in ('out_of_stock', 'not_sold', 'closed', 'size_or_district_mismatch')
      and failure_reason_detail is null)
    or (failure_reason = 'other' and failure_reason_detail is not null
      and length(btrim(failure_reason_detail)) between 1 and 200
      and failure_reason_detail = btrim(failure_reason_detail))
  ))
);

create index if not exists idx_purchase_feedbacks_failure_reason_created
  on public.purchase_feedbacks (created_at, failure_reason)
  where feedback_type = 'failure' and failure_reason is not null;

create or replace function public.submit_purchase_feedback_with_reason(
  p_store_id text,
  p_feedback_type text,
  p_device_key text,
  p_source_hash text,
  p_failure_reason text,
  p_failure_reason_detail text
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

  if p_feedback_type = 'success' then
    if p_failure_reason is not null or p_failure_reason_detail is not null then
      raise exception using errcode = '22023', message = 'invalid_failure_reason';
    end if;
  else
    if p_failure_reason is null or p_failure_reason not in
      ('out_of_stock', 'not_sold', 'closed', 'size_or_district_mismatch', 'other') then
      raise exception using errcode = '22023', message = 'invalid_failure_reason';
    end if;
    if p_failure_reason = 'other' then
      if p_failure_reason_detail is null
        or length(btrim(p_failure_reason_detail)) not between 1 and 200
        or p_failure_reason_detail <> btrim(p_failure_reason_detail)
        or p_failure_reason_detail ~ '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]' then
        raise exception using errcode = '22023', message = 'invalid_failure_reason_detail';
      end if;
    elsif p_failure_reason_detail is not null then
      raise exception using errcode = '22023', message = 'invalid_failure_reason_detail';
    end if;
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
  insert into public.purchase_feedbacks
    (store_id, feedback_type, device_key, created_at, failure_reason, failure_reason_detail)
  values (p_store_id, p_feedback_type, p_device_key, v_now, p_failure_reason, p_failure_reason_detail);
  return public.purchase_feedback_stats(p_store_id) || jsonb_build_object(
    'status', 'created', 'submittedAt', v_now, 'feedbackType', p_feedback_type
  );
end;
$$;
revoke all on function public.submit_purchase_feedback_with_reason(text, text, text, text, text, text)
  from public, anon, authenticated;
grant execute on function public.submit_purchase_feedback_with_reason(text, text, text, text, text, text) to service_role;

-- Neither raw reasons nor direct writes are available to browser API keys.
alter table public.purchase_feedbacks enable row level security;
revoke all on public.purchase_feedbacks from public, anon, authenticated;
grant select, insert on public.purchase_feedbacks to service_role;

commit;
