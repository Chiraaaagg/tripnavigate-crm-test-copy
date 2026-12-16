-- TripNavigate CRM - issues batch 5 (QU5): task notices name the service.
--
-- Contract: docs/implementation/crm-issues-2026-12-12/contract-batch5-queues.md
-- section 3.4 (owner answer 12, 16 December 2026).
--
-- What changes: new task notices (task_new, task_assigned, supplier_confirmed,
-- task_completed) carry one more params key, serviceName: a short name built
-- only from non-personal facts of the task's service item (hotel name and city,
-- activity name and city, visa country, flight routes). Never the free-text
-- preferences, pickup or drop, traveller names, amounts or phone numbers.
-- Transfer and passport tasks get no name. The notice text (noticeText, the
-- push and pop-up bodies) is unchanged; the app shows the name as a second line.
--
-- Re-created (copied from the newest definition at build time; sorted search of
-- every migration on 16 December 2026, batches 2 to 4 included: none of them
-- re-creates these three; changed lines marked "QU5 (20261220000400)"):
--   authz.notice_params_ok          from 20261203000400_notices_schema.sql:128-138
--     the allowlist gains serviceName; its value is a string of 1 to 80
--     characters with no control character (the reference rule of the other
--     keys does not apply to it). Every other key keeps its rule. Still
--     immutable. Only widens: existing staff_notices rows all pass and the
--     check on staff_notices.params is not re-validated.
--   authz.notices_on_outbox         from 20261205000800_notices_phase3b.sql:585-667
--     task_new, supplier_confirmed, task_completed params gain serviceName.
--   authz.notices_on_task_assignee  from 20261203000450_notices_review_fixes.sql:387-397
--     task_assigned params gain serviceName.
-- New:
--   authz.notice_service_name(p_task uuid) returns text (stable). Null when
--     there is nothing safe to show; authz.notice_write strips a null value, so
--     such a task writes exactly the old params.
-- Nothing else changes: kinds, recipients, visibility, links, dedup keys,
-- priority. Old notices are not rewritten. No switch.
--
-- Refusal tokens: none (writers and a check function only).
-- Rollback (forward-only): a NEW migration restoring the three bodies named
-- above; rows written meanwhile keep serviceName and stay valid only while the
-- widened notice_params_ok stays (do not narrow it back).
--
-- Apply history: written 16 December 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Params rule (replaces 20261203000400_notices_schema.sql:128-138)
-- ===========================================================================

-- Params: template keys only, short reference-like values (strings of
-- letters, digits, spaces and - _ / . ; or whole numbers). serviceName: a
-- short display name (1 to 80 characters, no control character).
create or replace function authz.notice_params_ok(p jsonb) returns boolean
language sql immutable set search_path = '' as $$
  select jsonb_typeof(p) = 'object'
    and (p - array['dealReference', 'department', 'refNo', 'serviceType', 'versionNo', 'status',
                   'serviceName']) = '{}'::jsonb  -- QU5 (20261220000400)
    and not exists (
      select 1 from jsonb_each(p - 'serviceName') e  -- QU5 (20261220000400): serviceName has its own rule below
      where not ((jsonb_typeof(e.value) = 'string' and length(e.value #>> '{}') between 1 and 60
                  and (e.value #>> '{}') ~ '^[A-Za-z0-9 _./-]+$')
                 or (jsonb_typeof(e.value) = 'number' and (e.value #>> '{}') ~ '^[0-9]{1,6}$')))
    and (not (p ? 'department') or (p ->> 'department') in ('purchase', 'flight', 'visa'))
    -- QU5 (20261220000400): a string of 1 to 80 characters with no control character.
    and (not (p ? 'serviceName')
         or (jsonb_typeof(p -> 'serviceName') = 'string'
             and length(p ->> 'serviceName') between 1 and 80
             and (p ->> 'serviceName') !~ '[[:cntrl:]]'))
$$;

-- ===========================================================================
-- 2. The service name of a task (new)
-- ===========================================================================

-- Built only from non-personal facts of the task's item in its current
-- version (authz.sm_task_facts): hotel name and city (never the free-text
-- preferences), activity name and city, visa country, flight routes (null for
-- a flight added from a screenshot). Transfer (pickup and drop can be a home
-- address) and passport: null. Control characters become a space; trimmed;
-- at most 80 characters; empty is null.
create function authz.notice_service_name(p_task uuid) returns text
language sql stable security definer set search_path = '' as $$
  with src as (
    select coalesce(i.service_type, t.service_purpose) as type, coalesce(authz.sm_task_facts(t.id), '{}'::jsonb) as facts
    from public.fulfilment_tasks t
    left join public.service_items i on i.id = t.service_item_id
    where t.id = p_task
  ), raw as (
    select case s.type
      when 'hotel' then concat_ws(' · ', nullif(s.facts ->> 'hotelName', ''), nullif(s.facts ->> 'city', ''))
      when 'activity' then concat_ws(' · ', nullif(s.facts ->> 'name', ''), nullif(s.facts ->> 'city', ''))
      when 'visa' then nullif(s.facts ->> 'country', '')
      when 'flight' then nullif(nullif(authz.service_item_title('flight', s.facts), ''), 'From screenshot')
      else null end as name
    from src s
  )
  select nullif(btrim(left(btrim(regexp_replace(r.name, '[[:cntrl:]]', ' ', 'g')), 80)), '')
  from raw r
$$;
comment on function authz.notice_service_name(uuid) is
  'QU5: short non-personal name of a task''s service for its notices (hotel name and city, activity name and city, visa country, flight routes); null for transfer, passport or when nothing is known.';

-- ===========================================================================
-- 3. Writers
-- ===========================================================================

-- Replaces 20261205000800_notices_phase3b.sql:585 (latest body; changed lines marked).
create or replace function authz.notices_on_outbox() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_deal uuid;
  v_version uuid;
  v_version_no integer;
  v_change_request uuid;  -- Accounts phase 3 (20261205000800)
  v_entity uuid;
  v_branch uuid;
  r record;
begin
  if new.event_type in ('fulfilment.task_created', 'fulfilment.supplier_confirmed', 'fulfilment.task_completed') then
    select * into v_task from public.fulfilment_tasks t where t.id = new.aggregate_id;
    if v_task.id is null then
      return null;
    end if;
  end if;

  if new.event_type = 'fulfilment.task_created' then
    perform authz.notice_write('task_new',
      array(select authz.notice_department_recipients(v_task.legal_entity_id, v_task.department)),
      v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_task.id, 'task', v_task.id,
      jsonb_build_object('department', v_task.department, 'serviceType', v_task.service_purpose,
                         'serviceName', authz.notice_service_name(v_task.id)),  -- QU5 (20261220000400)
      'task_new:' || v_task.id, 'task_new:' || v_task.id);
  elsif new.event_type = 'fulfilment.supplier_confirmed' then
    perform authz.notice_write('supplier_confirmed', array(select authz.notice_so_star_recipients(v_task.deal_id)),
      v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_task.id, 'task', v_task.id,
      jsonb_build_object('department', v_task.department, 'serviceType', v_task.service_purpose,
                         'serviceName', authz.notice_service_name(v_task.id)),  -- QU5 (20261220000400)
      'supplier_confirmed:' || v_task.id, null);
  elsif new.event_type = 'fulfilment.task_completed' then
    perform authz.notice_write('task_completed', array(select authz.notice_so_star_recipients(v_task.deal_id)),
      v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_task.id, 'task', v_task.id,
      jsonb_build_object('department', v_task.department, 'serviceType', v_task.service_purpose,
                         'serviceName', authz.notice_service_name(v_task.id)),  -- QU5 (20261220000400)
      'task_completed:' || v_task.id, null);
  elsif new.event_type = 'booking.version_revised' then
    v_version := (new.payload ->> 'version_id')::uuid;
    select v.deal_id, v.version_no, v.change_request_id, v.legal_entity_id
    into v_deal, v_version_no, v_change_request, v_entity
    from public.booking_versions v where v.id = v_version;
    if v_deal is null then
      return null;
    end if;
    for r in
      select t.* from public.fulfilment_tasks t
      where authz.notices_enabled() and t.deal_id = v_deal and t.status = 'in_progress' and t.assignee_user_id is not null
        and t.closed_state is null  -- Accounts phase 3 (20261205000800, Addendum L9): a closed task is not open work
        and exists (select 1 from public.service_item_facts f
                    where f.service_item_id = t.service_item_id and f.booking_version_id = v_version)
        -- Accounts phase (20261203000450, L1 review 4): only items whose facts or
        -- participants changed; a Purchase task only when its banner is not empty.
        and authz.notice_item_changed(t.service_item_id, (new.payload ->> 'base_version_id')::uuid, v_version)
        and (t.department <> 'purchase' or authz.purchase_booking_diff(t.id) is not null)
      order by t.id
    loop
      perform authz.notice_write('booking_changed', array[r.assignee_user_id], r.legal_entity_id, r.branch_id,
        r.deal_id, r.id, 'task', r.id,
        jsonb_build_object('department', r.department, 'serviceType', r.service_purpose, 'versionNo', v_version_no),
        'booking_changed:' || v_version || ':' || r.id, null);
    end loop;
    -- Accounts phase 3 (20261205000800, contract 12 kind 3, R5): a version applied by a change request moved dues,
    -- bills and supplier payment gates without an Accounts step - Accounts of the entity are told (no task).
    if v_change_request is not null then
      select d.branch_id into v_branch from public.deals d where d.id = v_deal;
      perform authz.notice_write('booking_changed', array(select authz.notice_accounts_recipients(v_entity)),
        v_entity, v_branch, v_deal, null, 'booking_version', v_version, jsonb_build_object('versionNo', v_version_no),
        'booking_changed:' || v_version || ':accounts', null);
    end if;
    perform authz.notice_resolve('review_returned:' || v_deal, 'revised');
  end if;
  return null;
end;
$$;

-- Replaces 20261203000450_notices_review_fixes.sql:387 (latest body; changed line marked).
create or replace function authz.notices_on_task_assignee() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform authz.notice_resolve('task_new:' || new.id, 'taken');
  perform authz.notice_resolve_task_for_others(new.id, new.assignee_user_id, 'reassigned');
  perform authz.notice_write('task_assigned', array[new.assignee_user_id], new.legal_entity_id, new.branch_id,
    new.deal_id, new.id, 'task', new.id,
    jsonb_build_object('department', new.department, 'serviceType', new.service_purpose,
                       'serviceName', authz.notice_service_name(new.id)),  -- QU5 (20261220000400)
    'task_assigned:' || new.id || ':' || new.assignee_user_id || ':' || pg_current_xact_id()::text, null);
  return null;
end;
$$;

-- ===========================================================================
-- 4. Privileges (authz helpers are never callable by a client)
-- ===========================================================================

revoke all on function authz.notice_service_name(uuid) from public, anon, authenticated, service_role;

commit;
