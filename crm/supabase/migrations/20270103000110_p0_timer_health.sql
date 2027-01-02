-- TripNavigate CRM - phase 0, track 1 (2 of 2): report a timer that is On but never ran.
-- Work order: ai-first-crm-2026-12-30/phase-0-work-order.md, track 1. Runbook: ops/timer/start-runbook.md.
--
-- Fault (audit finding S-13): authz.timer_health() looked only at the last good run, so a timer that
-- was switched On and never succeeded was never reported. The check also runs inside the timer, so a
-- timer that is not called cannot report itself.
--
-- What changes:
--   1. timer_settings.enabled_at: when the switch last went On; null while it is Off. Set by the
--      table's own trigger, so admin_set_timer_enabled and owner SQL both set it.
--   2. authz.timer_late_alert(): the one late test. Late = the switch is On and neither a good run nor
--      the switch-on happened in the last 15 minutes. Writes the timer_late alert, at most one per
--      India-time hour, as before.
--      The LATER of the two times counts. With "last good run, else the switch-on" a timer switched
--      On again after weeks Off would raise a false alarm in its first minute.
--   3. authz.timer_health() uses it. Its two queue checks are unchanged. New: no timer_late alert
--      while the switch is Off.
--   4. authz.timer_watch(): the same late test for a scheduler job in the database, with no outside
--      call, so it also reports a timer that is never called.
--   5. authz.provision_timer_watch_job(): operator step; makes the job crm-timer-watch PAUSED.
--
-- Nothing is scheduled here and no extension is installed.
--
-- An alert row gives every active Super Admin one urgent notice (existing trigger on timer_alerts). With
-- the watcher active, a timer that stays On and dead gives one notice per hour until it runs or is Off.
--
-- Undo (forward only): pause or unschedule crm-timer-watch, then a new migration with the 20261205000100
-- bodies of authz.timer_health and authz.timer_settings_touch. The column can stay.
--
-- Generated types: timer_settings gains one nullable column (the lead regenerates them).
-- Apply history: run on no kept database yet.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. When the switch went On
-- ===========================================================================

alter table public.timer_settings add column enabled_at timestamptz;
comment on column public.timer_settings.enabled_at is
  'When the switch last went On; null while Off. Set by trigger timer_settings_touch.';

-- A database where the switch is already On (none known): the time of its last change.
update public.timer_settings s set enabled_at = s.updated_at where s.enabled;

-- Replaces 20261205000100_foundation_timer_actor.sql (the only earlier body; the changed line is marked).
-- updated_at / updated_by describe the switch, not the minute bookkeeping.
create or replace function authz.timer_settings_touch() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.enabled is distinct from old.enabled then
    new.updated_at := now();
    -- Phase 0 (20270103000110): the late test counts from here while there is no newer good run.
    new.enabled_at := case when new.enabled then now() end;
  else
    new.updated_at := old.updated_at;
    new.updated_by := old.updated_by;
  end if;
  return new;
end;
$$;

-- ===========================================================================
-- 2. The late test
-- ===========================================================================

-- Returns the number of alert rows written (0 or 1). greatest() ignores a null.
create function authz.timer_late_alert() returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_since timestamptz;
  v_n integer;
begin
  select greatest(s.last_ok_at, s.enabled_at) into v_since from public.timer_settings s where s.id and s.enabled;
  if v_since is null or v_since >= now() - interval '15 minutes' then
    return 0;
  end if;
  insert into public.timer_alerts (kind, oldest_minutes, hour_key)
  values ('timer_late', floor(extract(epoch from now() - v_since) / 60)::integer,
    to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24'))
  on conflict (kind, hour_key) do nothing;
  get diagnostics v_n = row_count;
  return v_n;
end;
$$;

-- Replaces 20261205000100_foundation_timer_actor.sql (the only earlier body; the changed part is marked).
-- Inserts a timer_alerts row (at most one per kind and India-time hour) when
-- the timer is late (authz.timer_late_alert), or the oldest due
-- customer message or push job has waited more than 15 minutes. The queue
-- tables belong to later migrations (customer_messages: track A 0110;
-- staff_push_jobs: track D) and are read only once they exist.
create or replace function authz.timer_health() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_hour text := to_char(now() at time zone 'Asia/Kolkata', 'YYYY-MM-DD"T"HH24');
  v_minutes integer;
  v_alerts integer := 0;
  v_n integer;
begin
  -- Phase 0 (20270103000110): also late when the timer is On and never ran; was "last_ok_at is not null and older than 15 minutes".
  v_alerts := v_alerts + authz.timer_late_alert();

  if to_regclass('public.customer_messages') is not null then
    execute $q$
      select floor(extract(epoch from now() - min(greatest(m.next_attempt_at, m.not_before))) / 60)::integer
      from public.customer_messages m
      where m.status = 'queued' and m.next_attempt_at <= now() and m.not_before <= now()
    $q$ into v_minutes;
    if v_minutes > 15 then
      insert into public.timer_alerts (kind, oldest_minutes, hour_key) values ('message_queue_late', v_minutes, v_hour)
      on conflict (kind, hour_key) do nothing;
      get diagnostics v_n = row_count;
      v_alerts := v_alerts + v_n;
    end if;
  end if;

  v_minutes := null;
  if to_regclass('public.staff_push_jobs') is not null then
    execute $q$
      select floor(extract(epoch from now() - min(j.available_at)) / 60)::integer
      from public.staff_push_jobs j
      where j.status = 'queued' and j.available_at <= now()
    $q$ into v_minutes;
    if v_minutes > 15 then
      insert into public.timer_alerts (kind, oldest_minutes, hour_key) values ('push_queue_late', v_minutes, v_hour)
      on conflict (kind, hour_key) do nothing;
      get diagnostics v_n = row_count;
      v_alerts := v_alerts + v_n;
    end if;
  end if;

  return jsonb_build_object('alerts', v_alerts);
end;
$$;

-- ===========================================================================
-- 3. The watcher (database only, created paused)
-- ===========================================================================

create function authz.timer_watch() returns jsonb
language sql volatile security definer set search_path = '' as $$
  select jsonb_build_object('alerts', authz.timer_late_alert())
$$;

-- Operator step only (needs the owner's approval for the exact database):
--   1. select authz.provision_timer_watch_job();              -- job exists, paused
--   2. select cron.alter_job(j.jobid, active := true) from cron.job j where j.jobname = 'crm-timer-watch';
-- Pause again with step 2 and active := false. Needs pg_cron only: no pg_net, no Vault value.
-- A job that already exists under the name is left exactly as it is.
create function authz.provision_timer_watch_job() returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id bigint;
  v_result jsonb;
begin
  if to_regclass('cron.job') is null then
    raise exception 'pg_cron is not installed' using errcode = '55000';
  end if;
  execute 'select j.jobid from cron.job j where j.jobname = $1' into v_id using 'crm-timer-watch';
  if v_id is null then
    execute 'select cron.schedule($1, $2, $3)' into v_id
      using 'crm-timer-watch', '*/15 * * * *', 'select authz.timer_watch()';
    execute 'select cron.alter_job($1, active := false)' using v_id;
  end if;
  execute $q$
    select coalesce(jsonb_agg(jsonb_build_object('jobname', j.jobname, 'schedule', j.schedule, 'active', j.active)
                              order by j.jobname), '[]'::jsonb)
    from cron.job j where j.jobname = 'crm-timer-watch'
  $q$ into v_result;
  return v_result;
end;
$$;

-- ===========================================================================
-- 4. Privileges
-- ===========================================================================

revoke all on function
  authz.timer_late_alert(),
  authz.timer_watch(),
  authz.provision_timer_watch_job()
from public, anon, authenticated, service_role;

commit;
