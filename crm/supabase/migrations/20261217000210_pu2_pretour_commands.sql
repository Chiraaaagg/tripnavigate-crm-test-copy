-- TripNavigate CRM - issues batch 2 (Purchase, PU2), item 21: pre-tour checks, helpers and commands.
--
-- Plan: Tripnavigate-docs implementation/crm-issues-2026-12-12/plan.md
-- (Batch 2), contract-batch2-purchase.md section 3.6. Owner approved the plan
-- with all recommended answers on 16 December 2026: a check on
-- supplier-confirmed hotel and transfer tasks, due 3 days before that
-- service's own start date; no timer and no reminder.
--
-- New internal helpers (security definer, empty search_path, no grant):
--   authz.pretour_today() returns date
--     The India business date.
--   authz.pretour_base(p_task uuid, out kind text, out start_on date)
--     The check a task carries, or both null: a Purchase task, not closed,
--     supplier-confirmed or completed, a hotel (hotel_reconfirm, start =
--     check-in) or a transfer (driver_details, start = transfer date), its
--     trip not cancelled, the start date present. Facts are read as
--     authz.purchase_task_json reads them (the task's current version; for a
--     hotel the version's own columns as the fallback).
--   authz.pretour_state(p_task uuid, p_today date default null) returns text
--     null (no check) | done (a row for the current start date) | upcoming
--     (today before start - 3) | due (start - 3 to start) | missed (after
--     start). p_today null = authz.pretour_today(); tests pass a fixed date.
--   authz.pretour_can_read(p_task uuid) returns boolean
--     Purchase of the company, the Deal's branch Manager, or the Deal's Sales
--     person (owner or assignee holding Sales).
--   authz.pretour_can_do(p_task uuid) returns boolean
--     The task holder (authz.can_work_purchase_task), or the Deal's branch
--     Manager when the holder is no longer an active Purchase person (or the
--     task has no holder), so a check is never stranded.
--   authz.pretour_json(p_task uuid, p_detail boolean) returns jsonb
--     { kind, startOn, dueOn, state, doneAt, doneByName, rowVersion (0 when
--     no row), canDo } plus, when p_detail, { confirmedWith, note,
--     driverName, driverMobile, vehicleNumber, savedForOtherDate }. null when
--     no check applies. canDo is false for a hotel that is upcoming (too
--     early) or done.
--   authz.pretour_text(p_fields jsonb, p_key text, p_min integer, p_max integer, p_multiline boolean) returns text
--     authz.booking_fact_text with the field named in the hint.
--   authz.pretour_save(p_kind text, p_task_id uuid, p_expected_row_version integer, p_fields jsonb, p_request_id uuid) returns jsonb
--     The shared body of the two commands below.
--
-- New commands (security definer, empty search_path, execute for
-- authenticated only; each writes its audit row in the same transaction):
--   public.purchase_pretour_reconfirm(p_task_id uuid, p_expected_row_version integer, p_fields jsonb, p_request_id uuid) returns jsonb
--     p_fields: confirmedWith (required, 2 to 120, one line), note (optional,
--     up to 300). From 3 days before check-in; once per check-in date.
--     Audit purchase.pretour_reconfirmed.
--   public.purchase_pretour_driver_save(p_task_id uuid, p_expected_row_version integer, p_fields jsonb, p_request_id uuid) returns jsonb
--     p_fields: driverName (required, 2 to 120), driverMobile (required,
--     ^[0-9+() -]{6,20}$ after trim), vehicleNumber (required; upper-cased,
--     inner spaces collapsed, then ^[A-Z0-9][A-Z0-9 -]{2,18}[A-Z0-9]$), note
--     (optional). Any time after supplier confirmation; may be corrected.
--     Audit purchase.pretour_driver_saved.
--   Both return { outcome: created | updated | existing, checkId, rowVersion, state }.
--   Audit details are { checkId, kind, startOn, rowVersion, first }: never a
--   driver name, mobile, vehicle number, hotel contact name or note.
--   Neither command changes the task, its status, its cost or any other table.
--
-- Order of work in both: session; request id; the task locked FOR UPDATE and
-- the caller authorized (holder, or the branch Manager when the holder has
-- left); replay by request id; the check applies to this task; (reconfirm)
-- not too early and not already done for this date; fields; row version;
-- write; audit. authz.lock_workable_task is NOT used: it refuses a
-- supplier-confirmed task (already_confirmed).
--
-- Refusal tokens (the message is exactly the token):
--   42501 not_authorized | 55000 service_removed, not_ready (hint
--   not_confirmed, trip_cancelled, no_date, too_early) | 22023 invalid_input
--   (hint: requestId, fields, kind, confirmedWith, driverName, driverMobile,
--   vehicleNumber, note) | PT409 version_changed, duplicate_request.
--   No class-40 code (tests/db/br-no-class40.test.ts).
--
-- Bodies replaced: none.
--
-- Rollback (forward-only): a NEW migration revoking execute on the two
-- commands. Stored checks stay (valid rows, read by nothing else).
--
-- Apply history: written 16 December 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helpers
-- ===========================================================================

create function authz.pretour_today() returns date
language sql stable security definer set search_path = '' as $$
  select (now() at time zone 'Asia/Kolkata')::date
$$;

-- The check a task carries (kind and service start date), or both null.
create function authz.pretour_base(p_task uuid, out kind text, out start_on date)
language sql stable security definer set search_path = '' as $$
  with x as (
    select t.service_purpose,
      case when t.service_purpose = 'hotel'
        then coalesce(f.facts, authz.hotel_facts_of_version(v.id)) else coalesce(f.facts, '{}'::jsonb) end as facts
    from public.fulfilment_tasks t
    join public.booking_versions v on v.id = authz.task_current_version(t.id)
    left join public.service_item_facts f on f.service_item_id = t.service_item_id and f.booking_version_id = v.id
    where t.id = p_task
      and t.department = 'purchase'
      and t.closed_state is null
      and t.status in ('supplier_confirmed', 'completed')
      and t.service_purpose in ('hotel', 'transfer')
      and not authz.deal_trip_cancelled(t.deal_id)
  ), y as (
    select case x.service_purpose when 'hotel' then 'hotel_reconfirm' else 'driver_details' end as kind,
      authz.sf_date(x.facts -> case x.service_purpose when 'hotel' then 'checkIn' else 'date' end) as start_on
    from x
  )
  select y.kind, y.start_on from y where y.start_on is not null
$$;

-- null | done | upcoming | due | missed (contract 3.6). The India date unless p_today is given (tests).
create function authz.pretour_state(p_task uuid, p_today date default null) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when b.kind is null then null
    when c.id is not null and c.service_start_on = b.start_on then 'done'
    when coalesce(p_today, authz.pretour_today()) < b.start_on - 3 then 'upcoming'
    when coalesce(p_today, authz.pretour_today()) <= b.start_on then 'due'
    else 'missed'
  end
  from authz.pretour_base(p_task) b
  left join public.task_pretour_checks c on c.task_id = p_task and c.kind = b.kind
$$;

-- Who may read a task's check (driver details included): Purchase of the company, the Deal's branch
-- Manager, the Deal's Sales person.
create function authz.pretour_can_read(p_task uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.session_ok(), false) and exists (
    select 1 from public.fulfilment_tasks t
    where t.id = p_task
      and t.department = 'purchase'
      and (authz.holds_active_role('purchase', t.legal_entity_id)
           or authz.is_branch_sales_manager(t.deal_id)
           or (authz.is_owner_or_assignee(t.deal_id) and authz.holds_active_role('sales', t.legal_entity_id)))
  )
$$;

-- Who may do a task's check: the holder; or the Deal's branch Manager once the holder is no longer an
-- active Purchase person (a supplier-confirmed task cannot be reassigned today).
create function authz.pretour_can_do(p_task uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.session_ok(), false) and (
    authz.can_work_purchase_task(p_task)
    or exists (
      select 1 from public.fulfilment_tasks t
      where t.id = p_task
        and t.department = 'purchase'
        and t.closed_state is null
        and authz.is_branch_sales_manager(t.deal_id)
        and (t.assignee_user_id is null
             or not authz.is_active_department_person(t.assignee_user_id, t.legal_entity_id, 'purchase'))
    )
  )
$$;

-- The check of a task as JSON (null when none applies). Driver fields only when p_detail.
create function authz.pretour_json(p_task uuid, p_detail boolean) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when b.kind is null then null else
    jsonb_build_object(
      'kind', b.kind,
      'startOn', to_char(b.start_on, 'YYYY-MM-DD'),
      'dueOn', to_char(b.start_on - 3, 'YYYY-MM-DD'),
      'state', s.state,
      'doneAt', c.done_at,
      'doneByName', p.display_name,
      'rowVersion', coalesce(c.row_version, 0),
      'canDo', authz.pretour_can_do(p_task)
               and not (b.kind = 'hotel_reconfirm' and s.state in ('upcoming', 'done'))
    ) || case when p_detail then jsonb_build_object(
      'confirmedWith', c.confirmed_with,
      'note', c.note,
      'driverName', c.driver_name,
      'driverMobile', c.driver_mobile,
      'vehicleNumber', c.vehicle_number,
      'savedForOtherDate', c.id is not null and c.service_start_on <> b.start_on
    ) else '{}'::jsonb end
  end
  from authz.pretour_base(p_task) b
  cross join lateral (select authz.pretour_state(p_task) as state) s
  left join public.task_pretour_checks c on c.task_id = p_task and c.kind = b.kind
  left join public.staff_profiles p on p.user_id = c.done_by
$$;

-- One text field of p_fields (authz.booking_fact_text), refused with the field named in the hint.
-- A multi-line value may hold line breaks but no tab.
create function authz.pretour_text(p_fields jsonb, p_key text, p_min integer, p_max integer, p_multiline boolean)
returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_text text;
begin
  begin
    v_text := authz.booking_fact_text(p_fields, p_key, p_max, p_multiline);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = p_key;
  end;
  if v_text is not null and (char_length(v_text) < p_min or (p_multiline and v_text ~ E'\\t')) then
    raise exception 'invalid_input' using errcode = '22023', hint = p_key;
  end if;
  return v_text;
end;
$$;

-- ===========================================================================
-- 2. Shared body of the two commands
-- ===========================================================================

create function authz.pretour_save(p_kind text, p_task_id uuid, p_expected_row_version integer, p_fields jsonb, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_task public.fulfilment_tasks%rowtype;
  v_row public.task_pretour_checks%rowtype;
  v_prior public.task_pretour_checks%rowtype;
  v_kind text;
  v_start date;
  v_allowed text[];
  v_key text;
  v_confirmed text;
  v_name text;
  v_mobile text;
  v_vehicle text;
  v_note text;
  v_first boolean;
begin
  -- 1. Session.
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('hotel_reconfirm', 'driver_details') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'kind';
  end if;
  -- 2. Request id.
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;

  -- 3. The task, locked, and the caller authorized.
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id for update;
  if v_task.id is null or v_task.department <> 'purchase' or not authz.pretour_can_do(v_task.id) then
    if v_task.id is not null and v_task.department = 'purchase' and v_task.closed_state is not null
       and v_task.assignee_user_id = v_uid and authz.holds_active_role('purchase', v_task.legal_entity_id) then
      raise exception 'service_removed' using errcode = '55000';
    end if;
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  -- 4. Replay by request id (the latest request that wrote the row).
  select * into v_prior from public.task_pretour_checks c
  where c.legal_entity_id = v_task.legal_entity_id and c.request_id = p_request_id;
  if v_prior.id is not null then
    if v_prior.task_id = v_task.id and v_prior.kind = p_kind and v_prior.done_by = v_uid then
      return jsonb_build_object('outcome', 'existing', 'checkId', v_prior.id, 'rowVersion', v_prior.row_version,
                                'state', authz.pretour_state(v_task.id));
    end if;
    raise exception 'duplicate_request' using errcode = 'PT409';
  end if;

  -- 5. The check applies to this task.
  select b.kind, b.start_on into v_kind, v_start from authz.pretour_base(v_task.id) b;
  if v_kind is distinct from p_kind then
    if v_task.status not in ('supplier_confirmed', 'completed') then
      raise exception 'not_ready' using errcode = '55000', hint = 'not_confirmed';
    elsif authz.deal_trip_cancelled(v_task.deal_id) then
      raise exception 'not_ready' using errcode = '55000', hint = 'trip_cancelled';
    elsif v_task.service_purpose is distinct from (case p_kind when 'hotel_reconfirm' then 'hotel' else 'transfer' end) then
      raise exception 'invalid_input' using errcode = '22023', hint = 'kind';
    else
      raise exception 'not_ready' using errcode = '55000', hint = 'no_date';
    end if;
  end if;

  select * into v_row from public.task_pretour_checks c where c.task_id = v_task.id and c.kind = p_kind for update;

  -- 6. Reconfirm: from 3 days before check-in; once per check-in date.
  if p_kind = 'hotel_reconfirm' then
    if authz.pretour_today() < v_start - 3 then
      raise exception 'not_ready' using errcode = '55000', hint = 'too_early';
    end if;
    if v_row.id is not null and v_row.service_start_on = v_start then
      return jsonb_build_object('outcome', 'existing', 'checkId', v_row.id, 'rowVersion', v_row.row_version,
                                'state', authz.pretour_state(v_task.id));
    end if;
  end if;

  -- 7. Fields: an object with only the allowed keys.
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;
  v_allowed := case p_kind when 'hotel_reconfirm' then array['confirmedWith', 'note']
                           else array['driverName', 'driverMobile', 'vehicleNumber', 'note'] end;
  for v_key in select jsonb_object_keys(p_fields) loop
    if not (v_key = any (v_allowed)) then
      raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
    end if;
  end loop;
  v_note := authz.pretour_text(p_fields, 'note', 1, 300, true);
  if p_kind = 'hotel_reconfirm' then
    v_confirmed := authz.pretour_text(p_fields, 'confirmedWith', 2, 120, false);
    if v_confirmed is null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'confirmedWith';
    end if;
  else
    v_name := authz.pretour_text(p_fields, 'driverName', 2, 120, false);
    if v_name is null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'driverName';
    end if;
    v_mobile := authz.pretour_text(p_fields, 'driverMobile', 6, 20, false);
    if v_mobile is null or v_mobile !~ '^[0-9+() -]{6,20}$' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'driverMobile';
    end if;
    v_vehicle := regexp_replace(upper(authz.pretour_text(p_fields, 'vehicleNumber', 1, 60, false)), ' +', ' ', 'g');
    if v_vehicle is null or v_vehicle !~ '^[A-Z0-9][A-Z0-9 -]{2,18}[A-Z0-9]$' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'vehicleNumber';
    end if;
  end if;

  -- 8. Row version.
  if v_row.id is not null then
    if p_expected_row_version is distinct from v_row.row_version then
      raise exception 'version_changed' using errcode = 'PT409';
    end if;
  elsif p_expected_row_version is distinct from 0 then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;

  -- 9. Write.
  begin
    if v_row.id is null then
      insert into public.task_pretour_checks
        (legal_entity_id, branch_id, deal_id, task_id, kind, service_start_on, confirmed_with, driver_name, driver_mobile,
         vehicle_number, note, done_by, request_id)
      values
        (v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_task.id, p_kind, v_start, v_confirmed, v_name, v_mobile,
         v_vehicle, v_note, v_uid, p_request_id)
      returning * into v_row;
      v_first := true;
    else
      update public.task_pretour_checks c
      set service_start_on = v_start,
          confirmed_with = v_confirmed,
          driver_name = v_name,
          driver_mobile = v_mobile,
          vehicle_number = v_vehicle,
          note = v_note,
          done_by = v_uid,
          done_at = now(),
          request_id = p_request_id,
          row_version = c.row_version + 1,
          updated_at = now()
      where c.id = v_row.id
      returning * into v_row;
      v_first := false;
    end if;
  exception
    when check_violation then
      raise exception 'invalid_input' using errcode = '22023';
    when unique_violation then
      raise exception 'duplicate_request' using errcode = 'PT409';
  end;

  -- 10. Audit, same transaction. Never a name, mobile, vehicle number or note.
  perform authz.write_audit(
    case p_kind when 'hotel_reconfirm' then 'purchase.pretour_reconfirmed' else 'purchase.pretour_driver_saved' end,
    v_task.legal_entity_id, v_task.branch_id, 'fulfilment_task', v_task.id, null,
    jsonb_build_object('checkId', v_row.id, 'kind', p_kind, 'startOn', to_char(v_start, 'YYYY-MM-DD'),
                       'rowVersion', v_row.row_version, 'first', v_first));

  -- 11. Answer.
  return jsonb_build_object('outcome', case when v_first then 'created' else 'updated' end, 'checkId', v_row.id,
                            'rowVersion', v_row.row_version, 'state', authz.pretour_state(v_task.id));
end;
$$;

-- ===========================================================================
-- 3. Commands
-- ===========================================================================

create function public.purchase_pretour_reconfirm(p_task_id uuid, p_expected_row_version integer, p_fields jsonb, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  return authz.pretour_save('hotel_reconfirm', p_task_id, p_expected_row_version, p_fields, p_request_id);
end;
$$;

create function public.purchase_pretour_driver_save(p_task_id uuid, p_expected_row_version integer, p_fields jsonb, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  return authz.pretour_save('driver_details', p_task_id, p_expected_row_version, p_fields, p_request_id);
end;
$$;

-- ===========================================================================
-- 4. Privileges
-- ===========================================================================

revoke all on function
  authz.pretour_today(), authz.pretour_base(uuid), authz.pretour_state(uuid, date), authz.pretour_can_read(uuid),
  authz.pretour_can_do(uuid), authz.pretour_json(uuid, boolean), authz.pretour_text(jsonb, text, integer, integer, boolean),
  authz.pretour_save(text, uuid, integer, jsonb, uuid)
from public, anon, authenticated, service_role;

revoke all on function
  public.purchase_pretour_reconfirm(uuid, integer, jsonb, uuid), public.purchase_pretour_driver_save(uuid, integer, jsonb, uuid)
from public, anon, authenticated, service_role;
grant execute on function
  public.purchase_pretour_reconfirm(uuid, integer, jsonb, uuid), public.purchase_pretour_driver_save(uuid, integer, jsonb, uuid)
to authenticated;

commit;
