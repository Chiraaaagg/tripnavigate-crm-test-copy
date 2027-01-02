-- TripNavigate CRM - phase 0, track 1 (1 of 2): hold or start one timer job.
-- Work order: ai-first-crm-2026-12-30/phase-0-work-order.md, track 1. Runbook: ops/timer/start-runbook.md.
--
-- Why: every registered timer job was On by default and no command could hold one. Switching the
-- timer on would have started all seven at once, customer trip reminders included.
--
-- What changes:
--   1. Every change of timer_tasks.enabled writes one audit row, settings.timer_task_changed:
--      {operation, task, enabled: {from, to}, via, command, reasonGiven}. It is a trigger, so owner
--      SQL is recorded as well. The bookkeeping of a run writes none.
--   2. Every job that is not a health check is switched Off: customer_trip_reminders,
--      flight_boarding_pass_due, customer_documents_auto_sweep, push_cleanup, rate_contract_expiry.
--      timer_health and customer_message_health stay On. The timer has never run on live, so nothing
--      that works today stops.
--   3. A job registered from now on starts Off, as does a row added without naming the switch.
--      Registering a job again still changes only its interval.
--   4. public.admin_set_timer_task_enabled(name, enabled, reason): Super Admin, reason 10 to 500
--      characters. Same shape as admin_set_timer_enabled. Starting a job here starts nothing while
--      the timer itself is Off.
--
-- Not covered: the timer call has three more steps that are not jobs (customer messages, closed-browser
-- alerts, one PDF). Their own switches stop them; see the runbook.
--
-- A hold does not stop a timer call that is already running: that call may still run the job once.
--
-- Refusal tokens: not_authorized (42501), invalid_input (22023, hint reason | enabled | name).
--
-- Undo (forward only): start a job again with the new command, or a new migration that switches the
-- five On and brings back the 20261205000100 body of authz.timer_task_register and the column default.
--
-- Generated types: one new function, admin_set_timer_task_enabled (the lead regenerates them).
-- Apply history: run on no kept database yet.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Audit of the switch of one job (any writer)
-- ===========================================================================

-- authz.audit_settings_columns cannot name the job (the key is a text name, not an id), so this table
-- has its own trigger. Same setting names and the same "via" rule.
create function authz.audit_timer_task_switch() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_reason text := left(nullif(btrim(coalesce(current_setting('tripnavigate.change_reason', true), ''), E' \t\r\n'), ''), 500);
  v_command text := left(nullif(btrim(coalesce(current_setting('tripnavigate.change_command', true), ''), E' \t\r\n'), ''), 100);
  v_role text := nullif(current_setting('role', true), 'none');
  v_jwt_role text := (select auth.jwt()) ->> 'role';
begin
  perform authz.write_audit('settings.timer_task_changed', null, null, tg_table_name, null, v_reason,
    jsonb_build_object(
      'operation', lower(tg_op),
      'task', new.name,
      'enabled', jsonb_build_object('from', old.enabled, 'to', new.enabled),
      'via', case
        when v_command is not null then 'command'
        when v_role in ('authenticated', 'anon', 'service_role') or v_jwt_role is not null then 'api'
        else 'direct_sql' end,
      'command', v_command,
      'reasonGiven', v_reason is not null));
  return null;
end;
$$;

create trigger timer_tasks_audit after update on public.timer_tasks
  for each row when (new.enabled is distinct from old.enabled)
  execute function authz.audit_timer_task_switch();

-- ===========================================================================
-- 2. Hold every job that is not a health check
-- ===========================================================================

select set_config('tripnavigate.change_reason',
  'Phase 0: only the two health jobs may start with the timer', true);

update public.timer_tasks t
set enabled = false
where t.enabled and t.name not in ('timer_health', 'customer_message_health');

select set_config('tripnavigate.change_reason', '', true);

-- ===========================================================================
-- 3. New jobs start Off
-- ===========================================================================

alter table public.timer_tasks alter column enabled set default false;

comment on table public.timer_tasks is
  'Timer task registry (contract 5.2). Each track registers its own tasks in its own migration with authz.timer_task_register; nobody edits another track''s task. function_name: a no-argument function returning a jsonb object of counts. A new task starts Off; enabled changes through public.admin_set_timer_task_enabled (Super Admin, reason) or owner SQL, audited by trigger (settings.timer_task_changed).';

-- Replaces 20261205000100_foundation_timer_actor.sql (the only earlier body; the changed line is marked).
-- Registers a task, or changes every_minutes of a task the same function
-- already owns. Refuses a function that does not exist, takes arguments or
-- does not return jsonb, and a name already taken by another function.
create or replace function authz.timer_task_register(p_name text, p_function_name text, p_every_minutes integer) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_proc regprocedure;
  v_existing text;
begin
  if p_name is null or p_name !~ '^[a-z_]{3,40}$' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'name';
  end if;
  if p_function_name is null or p_function_name !~ '^(authz|public)\.[a-z_]+$' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'function_name';
  end if;
  v_proc := to_regprocedure(p_function_name || '()');
  if v_proc is null
     or (select p.prorettype from pg_catalog.pg_proc p where p.oid = v_proc) <> 'jsonb'::regtype then
    raise exception 'invalid_input' using errcode = '22023', hint = 'function_name';
  end if;
  if p_every_minutes is null or p_every_minutes not between 1 and 1440 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'every_minutes';
  end if;
  select t.function_name into v_existing from public.timer_tasks t where t.name = p_name for update;
  if v_existing is null then
    -- Phase 0 (20270103000100): a new task starts Off; a Super Admin starts it.
    insert into public.timer_tasks (name, function_name, every_minutes, enabled) values (p_name, p_function_name, p_every_minutes, false);
  elsif v_existing <> p_function_name then
    raise exception 'invalid_input' using errcode = '22023', hint = 'name';
  else
    update public.timer_tasks t set every_minutes = p_every_minutes where t.name = p_name;
  end if;
end;
$$;

-- ===========================================================================
-- 4. Hold or start one job (Super Admin)
-- ===========================================================================

create function public.admin_set_timer_task_enabled(p_name text, p_enabled boolean, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_before boolean;
  v_reason text := btrim(coalesce(p_reason, ''), E' \t\r\n');
  v_prev text[];
begin
  if not authz.can_switch_live_settings(null) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if char_length(v_reason) < 10 or char_length(v_reason) > 500 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end if;
  if p_enabled is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'enabled';
  end if;
  select t.enabled into v_before from public.timer_tasks t where t.name = p_name for update;
  if not found then
    raise exception 'invalid_input' using errcode = '22023', hint = 'name';
  end if;

  if v_before is distinct from p_enabled then
    v_prev := authz.settings_begin_change('admin_set_timer_task_enabled', v_reason);
    update public.timer_tasks t set enabled = p_enabled where t.name = p_name;
    perform authz.settings_end_change(v_prev);
  end if;

  return jsonb_build_object('changed', v_before is distinct from p_enabled,
    'name', p_name, 'before', v_before, 'after', p_enabled);
end;
$$;

-- ===========================================================================
-- 5. Privileges
-- ===========================================================================

revoke all on function
  authz.audit_timer_task_switch(),
  public.admin_set_timer_task_enabled(text, boolean, text)
from public, anon, authenticated, service_role;
-- Super Admin command (it checks the role itself).
grant execute on function public.admin_set_timer_task_enabled(text, boolean, text) to authenticated;

commit;
