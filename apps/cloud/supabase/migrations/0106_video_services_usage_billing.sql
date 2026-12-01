insert into public.service_costs(service, unit_cost, pricing_version, active, parameters) values
  ('library_file_speech', 26, 20261201, false,
   '{"pricing_ready":false,"pilot_only":false,"billing_mode":"actual_usage_1_6x","milli_per_hour":25600,"ceiling_credits_per_hour":26}'),
  ('library_video_analysis', 12, 20261201, false,
   '{"pricing_ready":false,"billing_unit":"source_hour","billing_mode":"actual_token_1_6x","provider_model":"doubao-seed-2-1-lite-260915","rates_nano":{"input":25600,"cached":5120,"output":86400}}'),
  ('library_video_text_tags', 1, 20261201, false,
   '{"pricing_ready":false,"billing_mode":"actual_token_1_6x","provider_model":"doubao-seed-2-1-lite-260915","rates_nano":{"input":25600,"cached":5120,"output":86400}}')
on conflict (service) do update set unit_cost = excluded.unit_cost, pricing_version = excluded.pricing_version,
  active = excluded.active, parameters = excluded.parameters;

alter table public.understand_jobs add column provider_receipt jsonb,
  add column file_speech_verified_duration_ms integer,
  add column actual_milli integer check (actual_milli >= 0);
alter table public.library_visual_jobs add column actual_milli integer check (actual_milli >= 0),
  add column usage_summary jsonb;

create function public.settle_milli_hold(p_hold_id uuid, p_actual_milli bigint, p_reason text default null)
returns table (actual_amount integer, actual_milli bigint, refund_milli bigint)
language plpgsql security definer set search_path = '' as $$
declare
  account_id uuid;
  held public.credit_holds;
  allocation record;
  held_milli bigint;
  unreturned bigint;
  returned bigint;
  units integer;
  refunded_units integer := 0;
begin
  select h.user_id into strict account_id from public.credit_holds h where h.id = p_hold_id;
  perform 1 from public.user_credits where user_id = account_id for update;
  select h.* into strict held from public.credit_holds h where h.id = p_hold_id for update;
  if held.estimated_amount <= 0 or held.estimated_milli is not null then
    raise exception 'settlement requires a whole-unit hold' using errcode = '22023';
  end if;
  held_milli := held.estimated_amount::bigint * 1000;
  if held.status = 'confirmed' then
    select coalesce((t.meta->>'actual_milli')::bigint, held.actual_amount::bigint * 1000)
      into actual_milli from public.credit_transactions t
      where t.hold_id = held.id and t.kind = 'confirm' and t.lot_id is null;
    actual_milli := coalesce(actual_milli, held.actual_amount::bigint * 1000);
    actual_amount := held.actual_amount;
    refund_milli := greatest(0, held_milli - actual_milli);
    return next;
    return;
  end if;
  if held.status not in ('held', 'pending_settlement') or p_actual_milli is null then
    raise exception 'invalid hold settlement' using errcode = '55000';
  end if;

  actual_milli := greatest(0, least(held_milli, p_actual_milli));
  refund_milli := held_milli - actual_milli;
  unreturned := refund_milli;
  -- Allocations have a (hold_id, lot_id) key. Reverse the original lot allocation order.
  for allocation in
    select a.lot_id, a.amount, l.remaining_milli
    from public.credit_hold_allocations a join public.credit_lots l on l.id = a.lot_id
    where a.hold_id = held.id
    order by case l.bucket when 'daily' then 0 when 'sub' then 1 else 2 end desc,
      l.expires_at desc, l.created_at desc, l.id desc
    for update of a, l
  loop
    exit when unreturned = 0;
    returned := least(unreturned, allocation.amount::bigint * 1000);
    units := (allocation.remaining_milli + returned) / 1000;
    update public.credit_lots
      set remaining_amount = remaining_amount + units, remaining_milli = (allocation.remaining_milli + returned) % 1000
      where id = allocation.lot_id;
    if units = allocation.amount then
      delete from public.credit_hold_allocations where hold_id = held.id and lot_id = allocation.lot_id;
    elsif units > 0 then
      update public.credit_hold_allocations set amount = amount - units where hold_id = held.id and lot_id = allocation.lot_id;
    end if;
    insert into public.credit_transactions(user_id, hold_id, lot_id, kind, amount, service, meta)
      values (account_id, held.id, allocation.lot_id, 'confirm', units, held.service,
        jsonb_build_object('adjustment', 'estimate_refund', 'amount_milli', returned));
    refunded_units := refunded_units + units;
    unreturned := unreturned - returned;
  end loop;
  if unreturned <> 0 then raise exception 'incomplete hold allocations' using errcode = 'XX000'; end if;

  actual_amount := held.estimated_amount - refunded_units;
  insert into public.credit_transactions(user_id, hold_id, kind, amount, service, meta)
    values (account_id, held.id, 'confirm', 0, held.service,
      jsonb_build_object('actual_milli', actual_milli, 'refund_milli', refund_milli, 'reason', p_reason));
  update public.credit_holds h set status = 'confirmed', actual_amount = settle_milli_hold.actual_amount,
    reason = p_reason, updated_at = now() where h.id = held.id;
  perform public.refresh_user_credit_snapshot(account_id);
  return next;
end $$;
revoke all on function public.settle_milli_hold(uuid,bigint,text) from public,anon,authenticated;
grant execute on function public.settle_milli_hold(uuid,bigint,text) to service_role;

create function public.video_token_usage(p_receipt jsonb) returns table (
  prompt_tokens bigint, cached_tokens bigint, completion_tokens bigint
) language plpgsql immutable set search_path = '' as $$
declare
  prompt jsonb := p_receipt #> '{usage,prompt_tokens}';
  cached jsonb := p_receipt #> '{usage,prompt_tokens_details,cached_tokens}';
  completion jsonb := p_receipt #> '{usage,completion_tokens}';
begin
  if jsonb_typeof(prompt) is distinct from 'number' or prompt::text !~ '^[0-9]+$'
      or jsonb_typeof(completion) is distinct from 'number' or completion::text !~ '^[0-9]+$'
      or prompt::numeric > 9007199254740991 or completion::numeric > 9007199254740991 then
    raise exception 'invalid video usage receipt' using errcode = '22023';
  end if;
  prompt_tokens := prompt::bigint;
  completion_tokens := completion::bigint;
  cached_tokens := case when jsonb_typeof(cached) = 'number' and cached::text ~ '^-?[0-9]+$'
    then greatest(0, least(prompt_tokens, cached::numeric))::bigint else 0 end;
  return next;
end $$;
revoke all on function public.video_token_usage(jsonb) from public,anon,authenticated,service_role;

create function public.video_token_charge_milli(p_rates jsonb, p_prompt numeric, p_cached numeric, p_completion numeric, p_cap bigint)
returns bigint language sql immutable set search_path = '' as $$
  select least(p_cap, greatest(1, ceil(
    ((p_prompt - p_cached) * (p_rates->>'input')::bigint + p_cached * (p_rates->>'cached')::bigint
      + p_completion * (p_rates->>'output')::bigint) / 1000000)))::bigint
$$;
revoke all on function public.video_token_charge_milli(jsonb,numeric,numeric,numeric,bigint) from public,anon,authenticated,service_role;


create function public.reserve_video_usage_credits(
  p_user_id uuid, p_key text, p_amount integer, p_pricing_version integer, p_expiry timestamptz,
  p_service text, p_parameters jsonb
) returns uuid language plpgsql security definer set search_path = '' as $$
declare
  hold uuid;
  lot record;
  needed integer := p_amount;
  taken integer;
begin
  if needed is null or needed < 1 then raise exception 'invalid video quote' using errcode = '22023'; end if;
  perform public.ensure_daily_credits(p_user_id, 0);
  perform 1 from public.user_credits where user_id = p_user_id for update;
  if not found then raise exception 'missing credit account' using errcode = '22023'; end if;
  insert into public.credit_holds(user_id,idempotency_key,service,pricing_version,estimated_amount,expires_at,billing_snapshot)
    values (p_user_id,p_key,p_service,p_pricing_version,p_amount,p_expiry,p_parameters)
    returning id into hold;

  for lot in
    select id,remaining_amount from public.credit_lots where user_id = p_user_id
      and remaining_amount > 0 and expires_at > now()
    order by case bucket when 'daily' then 0 when 'sub' then 1 else 2 end,
      expires_at,created_at,id for update
  loop
    exit when needed = 0;
    taken := least(needed, lot.remaining_amount);
    update public.credit_lots set remaining_amount = remaining_amount - taken where id = lot.id;
    insert into public.credit_hold_allocations(user_id,hold_id,lot_id,amount) values (p_user_id,hold,lot.id,taken);
    insert into public.credit_transactions(user_id,hold_id,lot_id,kind,amount,service,meta)
      values (p_user_id,hold,lot.id,'hold',-taken,p_service,jsonb_build_object('amount_milli',-taken::bigint * 1000));
    needed := needed - taken;
  end loop;

  if needed <> 0 then raise exception 'insufficient credits' using detail = 'insufficient_credits'; end if;
  perform public.refresh_user_credit_snapshot(p_user_id);
  return hold;
end $$;
revoke all on function public.reserve_video_usage_credits(uuid,text,integer,integer,timestamptz,text,jsonb) from public,anon,authenticated,service_role;

create or replace function public.begin_file_speech_upload(
  p_user_id uuid, p_key text, p_hash text, p_expected_credits integer,
  p_unit_cost_micros numeric, p_daily_limit bigint, p_per_minute integer,
  p_source_duration_ms integer, p_pilot boolean
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  existing public.understand_jobs;
  held record;
  job_id uuid := extensions.gen_random_uuid();
  accepted public.understand_jobs;
  price public.service_costs;
  expected_hold integer;
  reserved_id uuid;
begin
  if p_key is null or char_length(p_key) not between 13 and 200 or not starts_with(p_key, 'file-speech:')
      or p_hash is null or p_hash !~ '^[0-9a-f]{64}$'
      or p_source_duration_ms is null or p_source_duration_ms not between 1 and 7200000 then
    raise exception 'invalid file speech input identity' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_key, 0));
  select job.* into existing from public.understand_jobs as job
    where job.user_id = p_user_id and job.idempotency_key = p_key;
  if found then
    if existing.operation <> 'file-speech-transcription' or existing.input_manifest_hash is distinct from p_hash
        or existing.file_speech_source_duration_ms is distinct from p_source_duration_ms then
      raise exception 'different content' using errcode = '22023', detail = 'manifest_conflict';
    end if;
    if existing.status = 'uploading' then
      return public.transition_text_upload('public.understand_jobs'::regclass, existing.id, p_hash, false);
    end if;
    return to_jsonb(existing);
  end if;

  if p_pilot is null then
    raise exception 'file speech closed' using detail = 'file_speech_closed';
  end if;

  select cost.* into price from public.service_costs as cost
    where cost.service = 'library_file_speech' and cost.active and cost.unit_cost > 0
      and cost.parameters->'pricing_ready' = 'true'::jsonb
      and (cost.parameters->'pilot_only' is not distinct from 'true'::jsonb) = p_pilot for share;
  if not found then
    raise exception 'file speech price unavailable' using detail = 'price_unavailable';
  end if;
  expected_hold := price.unit_cost;
  if price.parameters->>'billing_mode' = 'actual_usage_1_6x' then
    expected_hold := greatest(1, ceil(p_source_duration_ms::numeric *
      (price.parameters->>'ceiling_credits_per_hour')::integer / 3600000));
  end if;
  if p_expected_credits is distinct from expected_hold then
    raise exception 'stale file speech quote' using errcode = '22023', detail = 'stale_quote';
  end if;

  if price.parameters->>'billing_mode' = 'actual_usage_1_6x' then
    reserved_id := public.reserve_video_usage_credits(p_user_id, p_key, expected_hold, price.pricing_version,
      now() + interval '24 hours', 'library_file_speech', price.parameters);
  else
    perform public.ensure_daily_credits(p_user_id, 0);
    select * into strict held from public.credit_hold(p_user_id, p_key, 'library_file_speech', expected_hold);
    if held.status <> 'held' or exists(
      select 1 from public.credit_holds where id = held.hold_id and reserved_cost_micros is not null
    ) then
      raise exception 'key already accepted' using detail = 'key_in_use';
    end if;
    reserved_id := held.hold_id;
  end if;
  perform public.reserve_managed_usage(p_user_id, reserved_id,
    case when p_pilot then 2000000 else ceil(expected_hold * p_unit_cost_micros)::bigint end,
    p_daily_limit, p_per_minute);
  insert into public.understand_jobs as job(
    id, user_id, idempotency_key, input_manifest_hash, operation, request_object_key,
    hold_id, estimated_credits, pricing_version, content_expires_at, file_speech_source_duration_ms, file_speech_pilot
  ) values (
    job_id, p_user_id, p_key, p_hash, 'file-speech-transcription', 'understand/' || job_id::text || '/inputs/request.json',
    reserved_id, expected_hold, price.pricing_version, now() + interval '24 hours', p_source_duration_ms, p_pilot
  ) returning job.* into accepted;
  return to_jsonb(accepted);
end $$;

create function public.mark_understand_job_submitted(
  p_job_id uuid, p_lease_id uuid, p_verified_duration_ms integer
) returns public.understand_jobs
language plpgsql security definer set search_path = '' as $$
declare
  locked public.understand_jobs;
  result public.understand_jobs;
begin
  select job.* into locked from public.understand_jobs as job where job.id = p_job_id for update;
  if not found then
    raise exception 'unknown understand job' using errcode = 'P0002';
  end if;
  if locked.lease_id is distinct from p_lease_id or locked.lease_expires_at is null
      or locked.lease_expires_at <= now() or locked.status not in ('leased', 'running', 'cancel_requested') then
    raise exception 'invalid understand lease or status' using errcode = '55000';
  end if;
  if locked.operation = 'file-speech-transcription' and (
      locked.upstream_submitted_at is not null or locked.content_expires_at <= now()
      or locked.deleted_at is not null or locked.status = 'cancel_requested'
  ) then
    raise exception 'file speech already submitted, expired or cancelled' using errcode = '55000';
  end if;

  if p_verified_duration_ms is not null and (
      locked.operation <> 'file-speech-transcription' or
      p_verified_duration_ms not between 1 and locked.file_speech_source_duration_ms + 250
  ) then
    raise exception 'invalid verified speech duration' using errcode = '22023';
  end if;
  perform public.mark_hold_pending_settlement(locked.hold_id, 'ark request submitted');
  update public.understand_jobs as job
  set status = case when job.status = 'cancel_requested' then job.status else 'running' end,
      file_speech_verified_duration_ms = p_verified_duration_ms,
      upstream_submitted_at = coalesce(job.upstream_submitted_at, now()), heartbeat_at = now()
  where job.id = p_job_id
  returning job.* into result;
  return result;
end $$;


revoke all on function public.mark_understand_job_submitted(uuid,uuid,integer) from public,anon,authenticated;
grant execute on function public.mark_understand_job_submitted(uuid,uuid,integer) to service_role;
create or replace function public.mark_understand_job_submitted(p_job_id uuid, p_lease_id uuid)
returns public.understand_jobs language sql security definer set search_path = '' as $$
  select public.mark_understand_job_submitted(p_job_id,p_lease_id,null)
$$;

drop function public.complete_understand_job(uuid,uuid,text,text,text,text,boolean);
create function public.complete_understand_job(
  p_job_id uuid, p_lease_id uuid, p_status text, p_result_text text,
  p_error_code text, p_safe_message text, p_file_speech_capable boolean, p_receipt jsonb default null
) returns public.understand_jobs
language plpgsql security definer set search_path = '' as $$
declare
  locked public.understand_jobs;
  result public.understand_jobs;
  billing jsonb;
  duration_ms bigint;
  metered record;
begin
  if p_status not in ('succeeded', 'failed', 'cancelled', 'outcome_unknown') then
    raise exception 'invalid terminal understand status' using errcode = '22023';
  end if;
  select job.* into locked from public.understand_jobs as job where job.id = p_job_id for update;
  if not found then
    raise exception 'unknown understand job' using errcode = 'P0002';
  end if;
  if (locked.operation = 'file-speech-transcription') is distinct from coalesce(p_file_speech_capable, false) then
    raise exception 'worker cannot settle this understand operation' using errcode = '55000';
  end if;
  if p_status = 'succeeded' and (p_result_text is null or btrim(p_result_text) = '' or case
      when locked.operation = 'file-speech-transcription' then octet_length(p_result_text) > 4194304
      else char_length(p_result_text) > 65536
  end) then
    raise exception 'successful understand requires bounded result text' using errcode = '22023';
  end if;
  if locked.status in ('succeeded', 'failed', 'cancelled', 'outcome_unknown') then
    if locked.status <> p_status then
      raise exception 'understand job already completed as %', locked.status using errcode = '55000';
    end if;
    return locked;
  end if;
  if locked.lease_id is distinct from p_lease_id or locked.lease_expires_at is null
      or locked.lease_expires_at <= now() or locked.status not in ('leased', 'running', 'cancel_requested') then
    raise exception 'invalid understand lease or status' using errcode = '55000';
  end if;
  if locked.operation = 'file-speech-transcription' and (
      (p_status = 'succeeded' and (locked.upstream_submitted_at is null or locked.content_expires_at <= now()))
      or (p_status = 'outcome_unknown' and locked.content_expires_at > now())
  ) then
    raise exception 'invalid file speech terminal state' using errcode = '55000';
  end if;

  if p_status = 'succeeded' then
    select h.billing_snapshot into billing from public.credit_holds h where h.id = locked.hold_id;
    if locked.operation = 'file-speech-transcription' and billing->>'billing_mode' = 'actual_usage_1_6x' then
      if p_receipt is not null and (jsonb_typeof(p_receipt) <> 'object' or octet_length(p_receipt::text) > 1024
          or (p_receipt->>'actual_duration_ms' is not null and
            (jsonb_typeof(p_receipt->'actual_duration_ms') <> 'number'
              or p_receipt->>'actual_duration_ms' !~ '^[1-9][0-9]{0,11}$'))) then
        raise exception 'invalid file speech receipt' using errcode = '22023';
      end if;
      duration_ms := coalesce((p_receipt->>'actual_duration_ms')::bigint,
        locked.file_speech_verified_duration_ms, locked.file_speech_source_duration_ms);
      select * into metered from public.settle_milli_hold(locked.hold_id,
        greatest(1, ceil(duration_ms::numeric * (billing->>'milli_per_hour')::bigint / 3600000))::bigint);
    else
      perform public.credit_confirm(locked.hold_id, locked.estimated_credits);
      select locked.estimated_credits as actual_amount, null::bigint as actual_milli into metered;
    end if;
  elsif p_status in ('failed', 'cancelled') then
    perform public.credit_rollback(locked.hold_id, coalesce(p_error_code, p_status));
    if locked.quota_consumed then
      perform public.undo_understand_quota(locked.user_id);
    end if;
  else
    perform public.mark_hold_pending_settlement(locked.hold_id, coalesce(p_error_code, 'outcome_unknown'));
  end if;
  if p_status <> 'succeeded' then
    select null::integer as actual_amount, null::bigint as actual_milli into metered;
  end if;

  update public.understand_jobs as job
  set status = p_status, actual_credits = metered.actual_amount, actual_milli = metered.actual_milli,
      provider_receipt = case when duration_ms is not null then jsonb_build_object('actual_duration_ms', duration_ms) end,
      result_text = case when p_status = 'succeeded' then p_result_text else null end,
      error_code = left(p_error_code, 80), safe_message = left(p_safe_message, 500), finished_at = now(),
      lease_id = null, lease_owner = null, lease_expires_at = null
  where job.id = p_job_id
  returning job.* into result;
  return result;
end $$;

revoke all on function public.complete_understand_job(uuid,uuid,text,text,text,text,boolean,jsonb) from public, anon, authenticated;
grant execute on function public.complete_understand_job(uuid,uuid,text,text,text,text,boolean,jsonb) to service_role;

create or replace function public.begin_library_visual_segment(
  p_user_id uuid, p_parent_key text, p_segment_key text, p_hash text,
  p_video jsonb, p_expected_credits integer, p_pricing_version integer, p_admission_enabled boolean,
  p_unit_cost_micros numeric, p_daily_limit bigint, p_per_minute integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  parent public.library_visual_jobs;
  segment public.library_visual_segments;
  previous public.library_visual_segments;
  price record;
  quoted numeric;
  hold uuid;
  source_ms bigint := (p_video->>'source_duration_ms')::bigint;
  start_ms bigint := (p_video->>'start_ms')::bigint;
  end_ms bigint := (p_video->>'end_ms')::bigint;
  expiry timestamptz := now() + interval '24 hours';
begin
  if p_parent_key is null or p_segment_key is null or p_parent_key = p_segment_key
      or not starts_with(p_parent_key, 'library-visual:') or not starts_with(p_segment_key, 'library-visual:')
      or length(p_parent_key) not between 16 and 200 or length(p_segment_key) not between 16 and 200
      or p_hash is null or p_hash !~ '^[a-f0-9]{64}$'
      or source_ms is null or start_ms is null or end_ms is null
      or start_ms < 0 or end_ms <= start_ms or end_ms > source_ms or mod(start_ms,7200000) <> 0
      or end_ms <> least(start_ms::numeric + 7200000,source_ms) then
    raise exception 'invalid video identity' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':' || p_parent_key, 0));
  select * into parent from public.library_visual_jobs where user_id = p_user_id and parent_key = p_parent_key for update;
  select * into segment from public.library_visual_segments where user_id = p_user_id and idempotency_key = p_segment_key;
  if found then
    if segment.parent_id is distinct from parent.id or segment.input_manifest_hash is distinct from p_hash then
      raise exception 'different content' using detail = 'manifest_conflict';
    end if;
    return jsonb_build_object('segment', to_jsonb(segment), 'parent', to_jsonb(parent));
  end if;

  if parent.id is null then
    if not coalesce(p_admission_enabled,false) then raise exception 'video analysis closed' using detail = 'library_visual_closed'; end if;
    if start_ms <> 0 then raise exception 'first segment must start at zero' using errcode = '22023'; end if;
    select cost.unit_cost, cost.pricing_version, cost.parameters into price from public.service_costs cost
      where cost.service = 'library_video_analysis' and cost.active and cost.unit_cost > 0
        and cost.parameters->'pricing_ready' = 'true'::jsonb for share;
    if not found then raise exception 'video analysis price unavailable' using detail = 'price_unavailable'; end if;
    quoted := ceil(source_ms::numeric * price.unit_cost / 3600000);
    if quoted > 2147483647 or p_expected_credits is distinct from quoted
        or p_pricing_version is distinct from price.pricing_version then
      raise exception 'stale video analysis quote' using detail = 'stale_quote';
    end if;
    hold := public.reserve_video_usage_credits(p_user_id,p_parent_key,quoted::integer,p_pricing_version,expiry,
      'library_video_analysis',price.parameters);
    perform public.reserve_managed_usage(p_user_id,hold,ceil(quoted*p_unit_cost_micros)::bigint,p_daily_limit,p_per_minute);
    insert into public.library_visual_jobs(user_id,parent_key,source_duration_ms,hold_id,credits,pricing_version,expires_at)
      values (p_user_id,p_parent_key,source_ms,hold,quoted::integer,p_pricing_version,expiry)
      returning * into parent;
    perform public.mark_hold_pending_settlement(parent.hold_id, 'video analysis accepted');
  else
    if parent.expires_at <= now() or parent.finished_status is not null then raise exception 'video analysis not accepting segments' using detail = 'manifest_conflict'; end if;
    if parent.source_duration_ms is distinct from source_ms or parent.credits is distinct from p_expected_credits
        or parent.pricing_version is distinct from p_pricing_version then
      raise exception 'video analysis quote mismatch' using detail = 'manifest_conflict';
    end if;
    select s.* into previous from public.library_visual_segments s where s.parent_id = parent.id order by s.start_ms desc limit 1;
    if not found or previous.status <> 'succeeded' or previous.end_ms <> start_ms then
      raise exception 'video analysis requires consecutive successful segments' using detail = 'manifest_conflict';
    end if;
  end if;
  insert into public.library_visual_segments(parent_id,user_id,idempotency_key,input_manifest_hash,video,start_ms,end_ms)
    values (parent.id,p_user_id,p_segment_key,p_hash,p_video,start_ms,end_ms)
    returning * into segment;
  return jsonb_build_object('segment', to_jsonb(segment), 'parent', to_jsonb(parent));
end $$;
revoke all on function public.begin_library_visual_segment(uuid,text,text,text,jsonb,integer,integer,boolean,numeric,bigint,integer) from public,anon,authenticated;
grant execute on function public.begin_library_visual_segment(uuid,text,text,text,jsonb,integer,integer,boolean,numeric,bigint,integer) to service_role;

create table public.video_text_tag_requests (
  id uuid primary key default extensions.gen_random_uuid(),
  user_id uuid not null references public.billing_accounts(id),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 100),
  input_hash text not null check (input_hash ~ '^[a-f0-9]{64}$'),
  hold_id uuid not null unique references public.credit_holds(id),
  pricing_version integer not null,
  status text not null default 'processing' check (status in ('processing','succeeded','failed')),
  result jsonb,
  provider_receipt jsonb,
  actual_milli integer check (actual_milli >= 0),
  error_code text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (user_id, idempotency_key)
);
create index video_text_tag_processing on public.video_text_tag_requests(created_at, id) where status = 'processing';
alter table public.video_text_tag_requests enable row level security;
revoke all on public.video_text_tag_requests from public,anon,authenticated;
grant select on public.video_text_tag_requests to service_role;

create function public.begin_video_text_tag_request(
  p_user_id uuid, p_key text, p_input_hash text, p_expected_credits integer, p_pricing_version integer,
  p_enabled boolean, p_unit_cost_micros numeric, p_daily_limit bigint, p_per_minute integer
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  request public.video_text_tag_requests;
  price public.service_costs;
  hold uuid;
begin
  if p_key is null or length(btrim(p_key)) not between 1 and 100
      or p_input_hash is null or p_input_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'invalid video text input identity' using errcode = '22023';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_user_id::text || ':video-text:' || p_key, 0));
  select r.* into request from public.video_text_tag_requests r
    where r.user_id = p_user_id and r.idempotency_key = p_key for update;
  if found then
    if request.input_hash is distinct from p_input_hash then
      raise exception 'different video text content' using detail = 'manifest_conflict';
    end if;
    if request.status = 'processing' and exists (
      select 1 from public.credit_holds h where h.id = request.hold_id
        and (h.expires_at <= now() or h.status in ('rolled_back','expired'))
    ) then
      request := public.finish_video_text_tag_request(p_user_id,request.id,'failed',null,null,'video_text_expired');
    end if;
    return jsonb_build_object('claimed', false, 'request', to_jsonb(request));
  end if;
  if p_enabled is distinct from true then
    raise exception 'video text tagging closed' using detail = 'video_text_closed';
  end if;
  select c.* into price from public.service_costs c where c.service = 'library_video_text_tags'
    and c.active and c.unit_cost = 1 and c.parameters->'pricing_ready' = 'true'::jsonb
    and c.parameters->>'billing_mode' = 'actual_token_1_6x' for share;
  if not found then raise exception 'video text price unavailable' using detail = 'price_unavailable'; end if;
  if p_expected_credits is distinct from price.unit_cost or p_pricing_version is distinct from price.pricing_version then
    raise exception 'stale video text quote' using errcode = '22023', detail = 'stale_quote';
  end if;
  hold := public.reserve_video_usage_credits(p_user_id,'video-text:' || p_key,price.unit_cost,price.pricing_version,
    now() + interval '15 minutes',price.service,price.parameters);
  perform public.reserve_managed_usage(p_user_id,hold,ceil(p_unit_cost_micros*price.unit_cost)::bigint,p_daily_limit,p_per_minute);
  insert into public.video_text_tag_requests(user_id,idempotency_key,input_hash,hold_id,pricing_version)
    values (p_user_id,p_key,p_input_hash,hold,price.pricing_version) returning * into request;
  return jsonb_build_object('claimed', true, 'request', to_jsonb(request),
    'provider_model', price.parameters->>'provider_model');
end $$;
revoke all on function public.begin_video_text_tag_request(uuid,text,text,integer,integer,boolean,numeric,bigint,integer) from public,anon,authenticated;
grant execute on function public.begin_video_text_tag_request(uuid,text,text,integer,integer,boolean,numeric,bigint,integer) to service_role;

create function public.finish_video_text_tag_request(
  p_user_id uuid, p_request_id uuid, p_status text, p_result jsonb, p_receipt jsonb, p_error_code text
) returns public.video_text_tag_requests language plpgsql security definer set search_path = '' as $$
declare
  request public.video_text_tag_requests;
  held public.credit_holds;
  usage record;
  settled_milli bigint;
begin
  if p_status is null or p_status not in ('succeeded','failed') then
    raise exception 'invalid video text status' using errcode = '22023';
  end if;
  select r.* into strict request from public.video_text_tag_requests r
    where r.id = p_request_id and r.user_id = p_user_id for update;
  if request.status <> 'processing' then return request; end if;
  select h.* into strict held from public.credit_holds h where h.id = request.hold_id;
  if held.expires_at <= now() or held.status in ('rolled_back','expired') then
    p_status := 'failed';
    p_error_code := 'video_text_expired';
  end if;
  if p_status = 'succeeded' then
    if jsonb_typeof(p_result->'matched_label_ids') is distinct from 'array' or octet_length(p_result::text) > 16000
        or octet_length(p_receipt::text) > 32000 then
      raise exception 'invalid video text result' using errcode = '22023';
    end if;
    select * into strict usage from public.video_token_usage(p_receipt);
    select s.actual_milli into settled_milli from public.settle_milli_hold(request.hold_id,
      public.video_token_charge_milli(held.billing_snapshot->'rates_nano',usage.prompt_tokens,
        usage.cached_tokens,usage.completion_tokens,1000)) s;
  elsif held.status not in ('rolled_back','expired') then
    perform public.credit_rollback(request.hold_id, coalesce(p_error_code, 'video_text_failed'));
  end if;
  update public.video_text_tag_requests set status = p_status, actual_milli = settled_milli,
    result = case when p_status = 'succeeded' then p_result end,
    provider_receipt = case when p_status = 'succeeded' then p_receipt end,
    error_code = left(p_error_code,80), finished_at = now() where id = request.id returning * into request;
  return request;
end $$;
revoke all on function public.finish_video_text_tag_request(uuid,uuid,text,jsonb,jsonb,text) from public,anon,authenticated;
grant execute on function public.finish_video_text_tag_request(uuid,uuid,text,jsonb,jsonb,text) to service_role;

create function public.reconcile_video_text_tag_requests(p_limit integer default 100)
returns integer language plpgsql security definer set search_path = '' as $$
declare
  stale record;
  reconciled integer := 0;
begin
  if p_limit is null or p_limit not between 1 and 1000 then
    raise exception 'invalid video text cleanup limit' using errcode = '22023';
  end if;
  for stale in
    select r.id,r.user_id from public.video_text_tag_requests r join public.credit_holds h on h.id = r.hold_id
    where r.status = 'processing' and (h.expires_at <= now() or h.status in ('rolled_back','expired'))
    order by r.created_at,r.id for update of r skip locked limit p_limit
  loop
    perform public.finish_video_text_tag_request(stale.user_id,stale.id,'failed',null,null,'video_text_expired');
    reconciled := reconciled + 1;
  end loop;
  return reconciled;
end $$;
revoke all on function public.reconcile_video_text_tag_requests(integer) from public,anon,authenticated;
grant execute on function public.reconcile_video_text_tag_requests(integer) to service_role;

create or replace function public.control_library_visual_segment(
  p_action text, p_segment_id uuid default null, p_user_id uuid default null, p_lease_id uuid default null,
  p_result_text text default null, p_receipt jsonb default null, p_error_code text default null, p_safe_message text default null
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  segment public.library_visual_segments;
  parent public.library_visual_jobs;
  next_status text;
  billing jsonb;
  usage record;
  summary jsonb;
  settled_milli bigint;
begin
  if p_action = 'claim' then
    select s.* into segment from public.library_visual_segments s
      join public.library_visual_jobs j on j.id = s.parent_id
      where j.finished_status is null and j.expires_at > now() and s.submitted_at is null and
        (s.status = 'queued' or (s.status = 'leased' and s.lease_expires_at <= now()))
      order by s.created_at, s.id for update of s skip locked limit 1;
    if not found then return null; end if;
    update public.library_visual_segments set status = 'leased', lease_id = extensions.gen_random_uuid(),
      lease_expires_at = now() + interval '90 seconds' where id = segment.id returning * into segment;
    return to_jsonb(segment);
  end if;

  select s.* into segment from public.library_visual_segments s where s.id = p_segment_id;
  if not found then raise exception 'missing segment' using errcode = 'P0002'; end if;
  select j.* into parent from public.library_visual_jobs j where j.id = segment.parent_id for update;
  select s.* into segment from public.library_visual_segments s where s.id = p_segment_id for update;
  if p_action in ('commit','reject-upload') then
    if segment.user_id is distinct from p_user_id then raise exception 'missing segment' using errcode = 'P0002'; end if;
    if segment.status = 'uploading' and parent.finished_status is null and parent.expires_at > now() then
      if p_action = 'commit' then
        update public.library_visual_segments set status = 'queued' where id = segment.id returning * into segment;
      else
        perform public.credit_rollback(parent.hold_id, 'library_visual_upload_mismatch');
        update public.library_visual_jobs set finished_status = 'failed' where id = parent.id returning * into parent;
        update public.library_visual_segments set status = 'failed', error_code = 'library_visual_upload_mismatch',
          safe_message = '画面代理文件与原任务不一致' where id = segment.id returning * into segment;
      end if;
    end if;
  elsif p_action = 'expire' then
    if parent.finished_status is null and (parent.expires_at <= now() or
       (segment.status = 'running' and segment.lease_expires_at <= now())) then
      next_status := case when segment.status = 'running' then 'outcome_unknown' else 'failed' end;
      if next_status = 'failed' then perform public.credit_rollback(parent.hold_id, 'library_visual_expired'); end if;
      update public.library_visual_jobs set finished_status = next_status where id = parent.id returning * into parent;
      if segment.status not in ('succeeded','failed','outcome_unknown') then
        update public.library_visual_segments set status = next_status, lease_id = null, lease_expires_at = null,
          error_code = 'library_visual_expired' where id = segment.id returning * into segment;
      end if;
    end if;
  else
    if p_action = 'finish' and p_lease_id is not null and segment.status = 'succeeded'
        and segment.result_text is not distinct from p_result_text
        and segment.provider_receipt is not distinct from p_receipt then
      return jsonb_build_object('segment', to_jsonb(segment), 'parent', to_jsonb(parent));
    end if;
    if parent.finished_status is not null or parent.expires_at <= now() or
        segment.lease_id is distinct from p_lease_id or p_lease_id is null or
        segment.lease_expires_at <= now() or segment.status not in ('leased','running') then
      raise exception 'invalid video analysis lease' using errcode = '55000';
    end if;
    if p_action = 'heartbeat' then
      update public.library_visual_segments set lease_expires_at = now() + interval '90 seconds'
        where id = segment.id returning * into segment;
    elsif p_action = 'submitted' and segment.status = 'leased' and segment.submitted_at is null then
      update public.library_visual_segments set status = 'running', submitted_at = now()
        where id = segment.id returning * into segment;
    elsif p_action in ('finish','fail','unknown') then
      if p_action = 'finish' and (segment.submitted_at is null or p_result_text is null or
          length(btrim(p_result_text)) not between 1 and 16000) then raise exception 'invalid video analysis result' using errcode = '22023'; end if;
      if p_receipt is not null and (jsonb_typeof(p_receipt) <> 'object' or octet_length(p_receipt::text) > 32000) then
        raise exception 'invalid video usage receipt' using errcode = '22023';
      end if;
      select h.billing_snapshot into billing from public.credit_holds h where h.id = parent.hold_id;
      if p_action = 'finish' and billing->>'billing_mode' = 'actual_token_1_6x' then
        perform public.video_token_usage(p_receipt);
      end if;
      next_status := case p_action when 'finish' then 'succeeded' when 'fail' then 'failed' else 'outcome_unknown' end;
      update public.library_visual_segments set status = next_status, result_text = p_result_text,
        provider_receipt = p_receipt, error_code = left(p_error_code,80), safe_message = left(p_safe_message,500),
        lease_id = null, lease_expires_at = null where id = segment.id returning * into segment;
      if next_status = 'failed' then perform public.credit_rollback(parent.hold_id, coalesce(p_error_code, 'library_visual_failed')); end if;
      if next_status <> 'succeeded' or segment.end_ms = parent.source_duration_ms then
        if next_status = 'succeeded' then
          if billing->>'billing_mode' = 'actual_token_1_6x' then
            select sum(u.prompt_tokens) as prompt, sum(u.cached_tokens) as cached, sum(u.completion_tokens) as completion
              into usage from public.library_visual_segments s
              cross join lateral public.video_token_usage(s.provider_receipt) u
              where s.parent_id = parent.id and s.status = 'succeeded';
            select t.actual_milli into settled_milli from public.settle_milli_hold(parent.hold_id,
              public.video_token_charge_milli(billing->'rates_nano', usage.prompt, usage.cached,
                usage.completion, parent.credits::bigint * 1000)) t;
            summary := jsonb_build_object('prompt_tokens', usage.prompt, 'cached_tokens', usage.cached,
              'completion_tokens', usage.completion);
          else
            perform public.credit_confirm(parent.hold_id, parent.credits);
          end if;
        end if;
        update public.library_visual_jobs set finished_status = next_status, actual_milli = settled_milli,
          usage_summary = summary where id = parent.id returning * into parent;
      end if;
    else raise exception 'invalid video analysis action' using errcode = '22023';
    end if;
  end if;
  return jsonb_build_object('segment', to_jsonb(segment), 'parent', to_jsonb(parent));
end $$;
