-- Additive guards for an existing watch-room installation (setup.sql + autoplay).
-- These limits apply to direct table inserts as well as the checked RPCs.
begin;
create table baithak_private.rate_limits (
  user_id uuid not null references auth.users(id) on delete cascade,
  bucket text not null,
  window_started timestamptz not null,
  units integer not null check (units > 0),
  primary key (user_id, bucket)
);
alter table baithak_private.rate_limits enable row level security;
revoke all on baithak_private.rate_limits from public, anon, authenticated;

-- Atomic per-identity windows: concurrent writers serialize on this one row.
-- No caller may choose its own budget or reset its counters.
create function baithak_private.consume_budget(p_bucket text, p_max integer, p_seconds integer, p_units integer default 1)
returns void language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_now timestamptz := clock_timestamp(); v_used integer;
begin
  if v_uid is null then raise exception 'Guest session required.' using errcode='42501'; end if;
  insert into baithak_private.rate_limits as current(user_id,bucket,window_started,units)
  values(v_uid,p_bucket,v_now,p_units)
  on conflict(user_id,bucket) do update set
    window_started=case when current.window_started <= v_now-make_interval(secs=>p_seconds) then v_now else current.window_started end,
    units=case when current.window_started <= v_now-make_interval(secs=>p_seconds) then p_units else current.units+p_units end
  returning units into v_used;
  if v_used>p_max then
    raise exception 'Too many actions. Please wait a moment and try again.' using errcode='P0001';
  end if;
end;
$$;
revoke all on function baithak_private.consume_budget(text,integer,integer,integer) from public,anon,authenticated;

create function baithak_private.guard_insert()
returns trigger language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := auth.uid(); v_payload jsonb; v_kind text;
begin
  if v_uid is null then raise exception 'Guest session required.' using errcode='42501'; end if;
  if tg_table_name='baithak_rooms' then
    if new.owner_id<>v_uid then raise exception 'Room access denied.' using errcode='42501'; end if;
    perform baithak_private.consume_budget('create_room',5,600);
  elsif tg_table_name='baithak_members' then
    if new.user_id<>v_uid then raise exception 'Room access denied.' using errcode='42501'; end if;
    perform baithak_private.consume_budget('join_room',30,60);
  elsif tg_table_name='baithak_queue' then
    if new.added_by<>v_uid or not baithak_private.is_member(new.room_id) then raise exception 'Room access denied.' using errcode='42501'; end if;
    -- Includes up to three 20-item playlist pages; bulk inserts cannot bypass it.
    perform baithak_private.consume_budget('queue_add',60,60);
    new.created_at:=clock_timestamp();
  elsif tg_table_name='baithak_chat' then
    if new.sender_id<>v_uid or not baithak_private.is_member(new.room_id) then raise exception 'Room access denied.' using errcode='42501'; end if;
    perform baithak_private.consume_budget('chat_burst',8,5);
    perform baithak_private.consume_budget('chat_minute',60,60);
    new.created_at:=clock_timestamp();
  elsif tg_table_name='baithak_signals' then
    if new.sender_id<>v_uid or new.sender_id=new.receiver_id or not baithak_private.is_member(new.room_id)
       or not baithak_private.is_member(new.room_id,new.receiver_id) then
      raise exception 'Room access denied.' using errcode='42501';
    end if;
    v_payload:=new.payload;
    if jsonb_typeof(v_payload) is distinct from 'object' then raise exception 'Invalid room signal.'; end if;
    if v_payload->>'scope'='activity' then
      v_kind:=v_payload->>'kind';
      if v_kind='typing' then
        if jsonb_typeof(v_payload->'active') is distinct from 'boolean'
          or v_payload-array['scope','kind','active'] <> '{}'::jsonb then raise exception 'Invalid typing signal.'; end if;
      elsif v_kind='reaction' then
        if not coalesce(v_payload->>'emoji'=any(array['🔥','😂','❤️','🙌','😭','✨']),false)
          or v_payload-array['scope','kind','emoji'] <> '{}'::jsonb then raise exception 'Invalid reaction signal.'; end if;
      else raise exception 'Invalid activity signal.';
      end if;
      -- Each activity fans out to five recipients at the current room limit.
      perform baithak_private.consume_budget('activity_rows',100,10);
    elsif v_payload->>'scope'='voice' then
      if jsonb_typeof(v_payload->'session') is distinct from 'string'
        or length(v_payload->>'session') not between 1 and 128
        or jsonb_typeof(v_payload->'started') is distinct from 'number'
        or v_payload-array['scope','session','started','target','hello','ack','bye','mic','description','candidate'] <> '{}'::jsonb then
        raise exception 'Invalid voice signal.';
      end if;
      if v_payload ? 'target' and (jsonb_typeof(v_payload->'target') is distinct from 'string' or length(v_payload->>'target')>128) then raise exception 'Invalid voice target.'; end if;
      if exists(select 1 from jsonb_each(v_payload) x where x.key=any(array['hello','ack','bye','mic']) and jsonb_typeof(x.value)<>'boolean') then raise exception 'Invalid voice state.'; end if;
      if v_payload ? 'description' and (jsonb_typeof(v_payload->'description') is distinct from 'object'
        or not coalesce(v_payload->'description'->>'type'=any(array['offer','answer','pranswer','rollback']),false)
        or jsonb_typeof(v_payload->'description'->'sdp') is distinct from 'string') then raise exception 'Invalid voice description.'; end if;
      if v_payload ? 'candidate' and (jsonb_typeof(v_payload->'candidate') is distinct from 'object'
        or jsonb_typeof(v_payload->'candidate'->'candidate') is distinct from 'string') then raise exception 'Invalid voice candidate.'; end if;
      perform baithak_private.consume_budget('voice_rows',300,10);
    else raise exception 'Invalid signal scope.';
    end if;
    perform baithak_private.consume_budget('signal_bytes',2097152,10,octet_length(v_payload::text));
    new.created_at:=clock_timestamp();
  else raise exception 'Unsupported insert.';
  end if;
  return new;
end;
$$;
revoke all on function baithak_private.guard_insert() from public,anon,authenticated;

create trigger baithak_guard_room before insert on public.baithak_rooms for each row execute function baithak_private.guard_insert();
create trigger baithak_guard_member before insert on public.baithak_members for each row execute function baithak_private.guard_insert();
create trigger baithak_guard_queue before insert on public.baithak_queue for each row execute function baithak_private.guard_insert();
create trigger baithak_guard_chat before insert on public.baithak_chat for each row execute function baithak_private.guard_insert();
create trigger baithak_guard_signal before insert on public.baithak_signals for each row execute function baithak_private.guard_insert();

-- Match the actual cursor queries and support bounded retention sweeps.
create index baithak_signals_cursor_idx on public.baithak_signals(room_id,receiver_id,id);
create index baithak_chat_cursor_idx on public.baithak_chat(room_id,id desc);
create index baithak_signals_retention_idx on public.baithak_signals(created_at);
create index baithak_rooms_retention_idx on public.baithak_rooms(expires_at);
create index baithak_rate_retention_idx on baithak_private.rate_limits(window_started);

-- Scheduler-only, bounded cleanup. Room deletion cascades only to its own data.
-- Retain expired rooms for one additional day; never delete auth.users here.
create function baithak_private.maintenance()
returns jsonb language plpgsql security invoker set search_path='' as $$
declare v_rooms integer; v_signals integer; v_budgets integer;
begin
  delete from public.baithak_rooms where id in (
    select id from public.baithak_rooms where expires_at < now()-interval '1 day' order by expires_at limit 100
  );
  get diagnostics v_rooms=row_count;
  delete from public.baithak_signals where id in (
    select id from public.baithak_signals where created_at < now()-interval '5 minutes' order by created_at limit 5000
  );
  get diagnostics v_signals=row_count;
  delete from baithak_private.rate_limits where (user_id,bucket) in (
    select user_id,bucket from baithak_private.rate_limits where window_started < now()-interval '1 day' order by window_started limit 5000
  );
  get diagnostics v_budgets=row_count;
  return jsonb_build_object('rooms',v_rooms,'signals',v_signals,'budgets',v_budgets);
end;
$$;
revoke all on function baithak_private.maintenance() from public,anon,authenticated;
commit;
