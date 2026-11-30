-- Keep the negotiated tool set with the original job and its lease. Old jobs
-- and clients continue through the existing four-argument poll RPC.
alter table public.chat_completion_jobs
  add column video_sequence_tools boolean not null default false;

create function public.begin_chat_sequence_turn(
  p_user_id uuid,p_key text,p_hash text,p_object_key text,p_daily_cost_limit bigint,p_per_minute integer,
  p_dsh_tools boolean,p_conversation text,p_model text default null,p_pricing_version integer default null,
  p_max_credits integer default null,p_max_output_tokens integer default null)
returns public.chat_completion_jobs language plpgsql security definer set search_path='' as $$
declare job public.chat_completion_jobs;
begin
  if p_dsh_tools is not true or p_conversation is null then raise exception 'invalid sequence turn'; end if;
  if p_model is null then
    job:=public.begin_chat_session_turn(p_user_id,p_key,p_hash,p_object_key,p_daily_cost_limit,p_per_minute,true,p_conversation);
  else
    job:=public.begin_chat_paid_turn(p_user_id,p_key,p_hash,p_object_key,p_daily_cost_limit,p_per_minute,true,p_conversation,
      p_model,p_pricing_version,p_max_credits,p_max_output_tokens);
  end if;
  if not job.video_sequence_tools then
    if job.status<>'uploading' then raise exception 'sequence capability differs from original turn'; end if;
    update public.chat_completion_jobs set video_sequence_tools=true where id=job.id returning * into job;
  end if;
  return job;
end $$;

create function public.poll_chat_named_tool(p_id uuid,p_lease uuid,p_call text,p_arguments jsonb,p_tool text)
returns jsonb language plpgsql security definer set search_path='' as $$
declare job public.chat_completion_jobs; receipt jsonb; digest text;
begin
  select * into job from public.chat_completion_jobs where id=p_id for update;
  if not found or job.dsh_tools_enabled is null or p_lease is null or job.lease_id is distinct from p_lease
    or job.status<>'running' or least(job.content_expires_at,job.lease_expires_at)<=clock_timestamp()
    then return '{"active":false}'; end if;
  if p_call is not null and p_call !~ '^[a-zA-Z0-9_-]{1,120}$' then raise exception 'invalid call id'; end if;
  receipt:=job.dsh_receipts->p_call;
  if p_call is not null and (
    (receipt is not null and coalesce(receipt->>'tool','create_canvas_cards') is distinct from p_tool)
    or (job.pending_tool->>'id'=p_call and job.pending_tool->>'name' is distinct from p_tool))
    then raise exception 'chat tool call conflict'; end if;
  if p_arguments is not null then
    if job.dsh_tools_enabled is not true or p_call is null or jsonb_typeof(p_arguments)<>'object' or
      p_tool is null or (p_tool<>'create_canvas_cards' and (not job.video_sequence_tools or
        p_tool not in ('search_library_video_segments','assemble_video_sequence','get_canvas_sequence','edit_canvas_sequence')))
      then raise exception 'chat tool disabled or invalid'; end if;
    digest:=encode(sha256(convert_to(p_arguments::text,'UTF8')),'hex');
    if receipt is not null then
      if coalesce(receipt->>'tool','create_canvas_cards')<>p_tool or receipt->>'hash'<>digest then
        raise exception 'chat tool call conflict'; end if;
    elsif job.pending_tool is not null then
      if job.pending_tool->>'id'<>p_call or job.pending_tool->>'name'<>p_tool or job.pending_tool->'arguments'<>p_arguments then
        raise exception 'pending chat tool conflict'; end if;
    else
      job.pending_tool:=jsonb_build_object('id',p_call,'name',p_tool,'arguments',p_arguments);
    end if;
  end if;
  update public.chat_completion_jobs set lease_expires_at=least(content_expires_at,clock_timestamp()+interval '180 seconds'),
    pending_tool=job.pending_tool where id=p_id;
  return jsonb_strip_nulls(jsonb_build_object('active',true,'result',receipt->'result'));
end $$;

create or replace function public.poll_chat_dsh(p_id uuid,p_lease uuid,p_call text,p_arguments jsonb)
returns jsonb language sql security definer set search_path='' as $$
  select public.poll_chat_named_tool(p_id,p_lease,p_call,p_arguments,'create_canvas_cards')
$$;

create or replace function public.ack_chat_dsh(p_user uuid,p_id uuid,p_call text,p_result jsonb)
returns boolean language plpgsql security definer set search_path='' as $$
declare job public.chat_completion_jobs; digest text; receipt jsonb; tool text;
begin
  select * into job from public.chat_completion_jobs where id=p_id and user_id=p_user for update;
  if not found or job.dsh_tools_enabled is not true or job.status<>'running'
    or least(job.content_expires_at,job.lease_expires_at)<=clock_timestamp() then return false; end if;
  receipt:=job.dsh_receipts->p_call;
  if receipt is not null then return receipt->'result'=p_result; end if;
  if job.pending_tool is null or job.pending_tool->>'id' is distinct from p_call then return false; end if;
  tool:=job.pending_tool->>'name';
  if tool is distinct from coalesce(p_result->>'tool','create_canvas_cards') then return false; end if;
  digest:=encode(sha256(convert_to((job.pending_tool->'arguments')::text,'UTF8')),'hex');
  update public.chat_completion_jobs set pending_tool=null,
    dsh_receipts=dsh_receipts||jsonb_build_object(p_call,jsonb_build_object('hash',digest,'tool',tool,'result',p_result)) where id=p_id;
  return true;
end $$;

revoke all on function public.begin_chat_sequence_turn(uuid,text,text,text,bigint,integer,boolean,text,text,integer,integer,integer),
  public.poll_chat_named_tool(uuid,uuid,text,jsonb,text) from public,anon,authenticated;
grant execute on function public.begin_chat_sequence_turn(uuid,text,text,text,bigint,integer,boolean,text,text,integer,integer,integer),
  public.poll_chat_named_tool(uuid,uuid,text,jsonb,text) to service_role;
