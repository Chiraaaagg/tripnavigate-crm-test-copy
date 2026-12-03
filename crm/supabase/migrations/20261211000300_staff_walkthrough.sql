-- TripNavigate CRM - staff walkthrough (redesign leftovers, item 3).
--
-- Plan: docs/implementation/redesign-leftovers-2026-11-28/plan.md section 5
-- (5.1 what staff see, 5.2 changes, 5.4 tests) and the owner answers at its
-- end (answer 5: a tour shows once by itself, can be skipped, can be replayed
-- from "Show me around"). Wording: walkthrough-wording.md in the same folder
-- (owner APPROVED 28 November 2026). Slice W1 (database and server); the only
-- migration of this work.
--
-- What changes:
--   1. Switch workflow_settings.staff_walkthrough (boolean, not null, default
--      false). On: each person sees their tours once by themselves and may
--      replay them. Off: no tour shows, the walkthrough read answers
--      enabled false with no rows and a mark is refused (nothing stored).
--      Constant default, so no table rewrite.
--   2. public.staff_walkthrough_state: one row per person and tour (primary
--      key user_id, tour_key): the tour version seen, what the person did
--      ('done', 'skipped' or 'later'), how many times it was put off at that
--      version, and the sign-in time of the last 'later'. No customer data,
--      no branch data, no step-by-step tracking. Row level security with the
--      restrictive session policy only; no privilege for any API role
--      (definer commands only, each on the caller's own rows).
--   3. Commands for the app (authenticated only, security definer, empty
--      search_path, the session user only):
--      public.walkthrough_state()    the caller's own rows and the three switch
--                                    facts the tour wording depends on;
--      public.walkthrough_mark(tour_key, tour_version, state)
--                                    one upsert of the caller's own row.
--   4. Switch plumbing, copied from the phone search migration
--      20261211000200_phone_search.sql (the newest definitions, so
--      deals_work_filters and phone_search survive): the audit trigger
--      workflow_settings_audit (its column list, line 94) plus
--      staff_walkthrough; public.admin_set_workflow_setting (line 494),
--      public.workflow_settings_get (line 610, new key staffWalkthrough) and
--      public.settings_switch_states (line 634, new key staff_walkthrough last
--      in the Features list). Lines changed are marked "Staff walkthrough";
--      nothing else changes.
--
-- Rules of a mark (walkthrough_mark):
--   - A newer version than the stored one replaces the row (the tour changed;
--     its count of 'later' starts again).
--   - An older version than the stored one changes nothing (an older screen
--     still open).
--   - At the same version: 'later' never replaces 'done' or 'skipped' (a
--     replay from "Show me around" closed by a click outside does not bring
--     the tour back by itself); otherwise the state is replaced, and each
--     'later' adds one to the count (at most 100) and keeps the sign-in time.
--   The app shows a tour by itself when there is no row, the row is for an
--   older version, or the state is 'later' with a count of 1 marked in an
--   earlier sign-in (offered once more); never otherwise.
--
-- Refusal tokens: 42501 not_authorized (walkthrough_state and
-- walkthrough_mark); 22023 invalid_input with hint tour_key | tour_version |
-- state (walkthrough_mark). Switched off is a reply ({"status":"switched_off"}).
-- No audit row: a tour mark is a screen preference, not a business change
-- (plan 5.2 "Privacy": the only stored fact is what the person did with each
-- tour). The switch itself is audited by workflow_settings_audit.
--
-- Rollback (forward-only): switch staff_walkthrough off; or a NEW migration
-- that revokes execute on the two commands (the server then treats the
-- walkthrough as not installed and shows nothing). The column and the table
-- are harmless when unused.
--
-- Apply history: written 29 November 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Switch
-- ===========================================================================

alter table public.workflow_settings
  add column staff_walkthrough boolean not null default false;
comment on column public.workflow_settings.staff_walkthrough is
  'Staff walkthrough: each person sees a short tour of their own screens once by itself (shared tour on Home, one per role on that role''s page), can skip it and can replay it from "Show me around". Off: no tour shows and nothing is stored. Switching on needs the owner''s APPROVE.';

-- ===========================================================================
-- 2. Settings audit (column list of 20261211000200 plus the new column)
-- ===========================================================================

drop trigger workflow_settings_audit on public.workflow_settings;
create trigger workflow_settings_audit
  after insert or update or delete on public.workflow_settings
  for each row execute function authz.audit_settings_change(
    'settings.workflow_changed', 'intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled',
    'prefill_auto_fill', 'referral_drafts', 'referral_auto_close_resumed_at', 'deals_work_filters', 'phone_search',
    'staff_walkthrough');

-- ===========================================================================
-- 3. Walkthrough state (one row per person and tour)
-- ===========================================================================

create table public.staff_walkthrough_state (
  -- staff_profiles rows are never deleted today (offboarding sets status
  -- inactive); cascade as public.phone_search_log (20261211000200 line 109).
  user_id uuid not null references public.staff_profiles (user_id) on delete cascade,
  -- The eight tours of walkthrough-wording.md (src/modules/walkthrough/contracts.ts TOUR_KEYS).
  tour_key text not null
    check (tour_key in ('everyone', 'sales', 'manager', 'accounts', 'purchase', 'flight', 'visa', 'super_admin')),
  tour_version integer not null check (tour_version between 1 and 1000),
  state text not null check (state in ('done', 'skipped', 'later')),
  later_count smallint not null default 0 check (later_count between 0 and 100),
  -- Sign-in time (authz.session_auth_time()) of the session that marked the last 'later'.
  later_session_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (user_id, tour_key),
  constraint staff_walkthrough_state_later_check
    check (state <> 'later' or (later_count >= 1 and later_session_at is not null))
);
comment on table public.staff_walkthrough_state is
  'Staff walkthrough: what each person did with each tour (done, skipped or put off for later), at which tour version, how often it was put off and in which sign-in. No customer or branch data, no step tracking. Read and written only by public.walkthrough_state() and public.walkthrough_mark(), each on the caller''s own rows; no API access.';

alter table public.staff_walkthrough_state enable row level security;
create policy require_valid_session on public.staff_walkthrough_state as restrictive for all to authenticated
  using ((select authz.session_valid())) with check ((select authz.session_valid()));
revoke all on public.staff_walkthrough_state from public, anon, authenticated, service_role;

-- ===========================================================================
-- 4. Commands for the app
-- ===========================================================================

-- The caller's own rows (in tour key order) and the three switch facts the
-- tour wording depends on (the Deals work filters, the "Needs booking" chip's
-- switch and phone search; all three are also in workflow_settings_get for
-- every staff member; owner decisions 29 November 2026). Switch Off: enabled false and no rows, whatever is stored.
create function public.walkthrough_state() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_auth timestamptz;
  v_wf public.workflow_settings%rowtype;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_wf from public.workflow_settings s where s.id;
  if not coalesce(v_wf.staff_walkthrough, false) then
    return jsonb_build_object('enabled', false, 'dealsWorkFilters', false, 'intakePrompt', false, 'phoneSearch', false,
      'tours', '[]'::jsonb);
  end if;
  v_auth := authz.session_auth_time();
  return jsonb_build_object(
    'enabled', true,
    'dealsWorkFilters', coalesce(v_wf.deals_work_filters, false),
    'intakePrompt', coalesce(v_wf.intake_prompt_enabled, false),
    'phoneSearch', coalesce(v_wf.phone_search, false),
    'tours', coalesce((
      select jsonb_agg(jsonb_build_object(
               'tourKey', w.tour_key,
               'tourVersion', w.tour_version,
               'state', w.state,
               'laterCount', w.later_count,
               -- The last 'later' was marked in this sign-in: the second offer waits for the next one.
               'laterThisSession', w.state = 'later' and v_auth is not null and w.later_session_at >= v_auth)
             order by w.tour_key)
      from public.staff_walkthrough_state w
      where w.user_id = v_uid), '[]'::jsonb));
end;
$$;

-- One upsert of the caller's own row (rules in the header). Answers the row
-- as stored after the call and whether this call changed it.
create function public.walkthrough_mark(p_tour_key text, p_tour_version integer, p_state text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_row public.staff_walkthrough_state%rowtype;
  v_changed boolean := false;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_tour_key is null
     or p_tour_key not in ('everyone', 'sales', 'manager', 'accounts', 'purchase', 'flight', 'visa', 'super_admin') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'tour_key';
  end if;
  if p_tour_version is null or p_tour_version < 1 or p_tour_version > 1000 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'tour_version';
  end if;
  if p_state is null or p_state not in ('done', 'skipped', 'later') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'state';
  end if;
  if not coalesce((select s.staff_walkthrough from public.workflow_settings s where s.id), false) then
    return jsonb_build_object('status', 'switched_off');
  end if;

  insert into public.staff_walkthrough_state as w
    (user_id, tour_key, tour_version, state, later_count, later_session_at, updated_at)
  values (v_uid, p_tour_key, p_tour_version, p_state,
          case when p_state = 'later' then 1 else 0 end,
          case when p_state = 'later' then authz.session_auth_time() end,
          now())
  on conflict (user_id, tour_key) do update
  set tour_version = excluded.tour_version,
      state = excluded.state,
      later_count = case when excluded.tour_version > w.tour_version then excluded.later_count
                         when excluded.state = 'later' then least(w.later_count + 1, 100)
                         else w.later_count end,
      later_session_at = case when excluded.state = 'later' then excluded.later_session_at end,
      updated_at = now()
  where excluded.tour_version > w.tour_version
     or (excluded.tour_version = w.tour_version
         and not (excluded.state = 'later' and w.state in ('done', 'skipped')))
  returning w.* into v_row;
  v_changed := v_row.user_id is not null;
  if not v_changed then
    select * into v_row from public.staff_walkthrough_state w where w.user_id = v_uid and w.tour_key = p_tour_key;
  end if;

  return jsonb_build_object(
    'status', 'ok',
    'changed', v_changed,
    'tourKey', v_row.tour_key,
    'tourVersion', v_row.tour_version,
    'state', v_row.state,
    'laterCount', v_row.later_count);
end;
$$;

-- ===========================================================================
-- 5. Switch command and reads (bodies of 20261211000200; lines marked "Staff walkthrough")
-- ===========================================================================

-- public.admin_set_workflow_setting (replaces 20261211000200_phone_search.sql:494). Staff walkthrough: key staff_walkthrough.
create or replace function public.admin_set_workflow_setting(p_key text, p_value boolean, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_before public.workflow_settings%rowtype;
  v_after public.workflow_settings%rowtype;
  v_reason text;
  v_prev text[];
  v_was boolean;
  v_now boolean;
  -- B1.1c
  v_created integer := 0;
  v_skipped integer := 0;
  v_item record;
  v_task uuid;
  v_timeout text;  -- Batch 2
begin
  if not authz.can_switch_live_settings(null) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_reason := authz.settings_change_reason(p_reason);
  if p_key is null or p_key not in ('intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled',
                                    'prefill_auto_fill', 'referral_drafts',  -- Batch 3
                                    'deals_work_filters',  -- Deals work filters (20261211000100)
                                    'phone_search',  -- Phone search (20261211000200)
                                    'staff_walkthrough')  -- Staff walkthrough (20261211000300)
     or p_value is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- Batch 2 (Echo L11, F.6 N5): wait at most 5 s for the settings row only;
  -- a held row (55P03 here and only here) is settings_busy.
  v_timeout := current_setting('lock_timeout');
  begin
    perform set_config('lock_timeout', '5s', true);
    select * into v_before from public.workflow_settings s where s.id for update;
    perform set_config('lock_timeout', v_timeout, true);
  exception when lock_not_available then
    raise exception 'settings_busy' using errcode = '55P03';
  end;
  if v_before.id is null then
    raise exception 'settings row missing' using errcode = '55000';
  end if;

  v_prev := authz.settings_begin_change('admin_set_workflow_setting', v_reason);
  update public.workflow_settings s
  set intake_prompt_enabled = case when p_key = 'intake_prompt_enabled' then p_value else s.intake_prompt_enabled end,
      service_items_enabled = case when p_key = 'service_items_enabled' then p_value else s.service_items_enabled end,
      visa_passport_tasks_enabled = case when p_key = 'visa_passport_tasks_enabled' then p_value
                                         else s.visa_passport_tasks_enabled end,
      prefill_auto_fill = case when p_key = 'prefill_auto_fill' then p_value else s.prefill_auto_fill end,
      referral_drafts = case when p_key = 'referral_drafts' then p_value else s.referral_drafts end,  -- Batch 3
      deals_work_filters = case when p_key = 'deals_work_filters' then p_value else s.deals_work_filters end,  -- Deals work filters
      phone_search = case when p_key = 'phone_search' then p_value else s.phone_search end,  -- Phone search
      staff_walkthrough = case when p_key = 'staff_walkthrough' then p_value else s.staff_walkthrough end  -- Staff walkthrough
  where s.id
  returning * into v_after;
  perform authz.settings_end_change(v_prev);

  v_was := case p_key when 'intake_prompt_enabled' then v_before.intake_prompt_enabled
                      when 'service_items_enabled' then v_before.service_items_enabled
                      when 'prefill_auto_fill' then v_before.prefill_auto_fill
                      when 'referral_drafts' then v_before.referral_drafts  -- Batch 3
                      when 'deals_work_filters' then v_before.deals_work_filters  -- Deals work filters
                      when 'phone_search' then v_before.phone_search  -- Phone search
                      when 'staff_walkthrough' then v_before.staff_walkthrough  -- Staff walkthrough
                      else v_before.visa_passport_tasks_enabled end;
  v_now := case p_key when 'intake_prompt_enabled' then v_after.intake_prompt_enabled
                      when 'service_items_enabled' then v_after.service_items_enabled
                      when 'prefill_auto_fill' then v_after.prefill_auto_fill
                      when 'referral_drafts' then v_after.referral_drafts  -- Batch 3
                      when 'deals_work_filters' then v_after.deals_work_filters  -- Deals work filters
                      when 'phone_search' then v_after.phone_search  -- Phone search
                      when 'staff_walkthrough' then v_after.staff_walkthrough  -- Staff walkthrough
                      else v_after.visa_passport_tasks_enabled end;
  -- B1.1c: switching the desk on creates each missing task once (accepted
  -- visa/passport items); removed and lost Deals are skipped and counted.
  -- Review V3: also when already on (repair: Deals active again, a confirm that
  -- raced the first switch-on). Idempotent by task key.
  if p_key = 'visa_passport_tasks_enabled' and v_now then
    for v_item in
      -- Batch 4: one predicate source with workflow_visa_task_preview().
      select x.id, x.deal_id, x.service_type, x.department, x.version_id, x.version_no, x.legal_entity_id,
        x.branch_id, x.skip
      from authz.visa_desk_launch_items() x
      order by x.deal_id, x.item_no
    loop
      if v_item.skip then
        v_skipped := v_skipped + 1;
        continue;
      end if;
      v_task := null;
      insert into public.fulfilment_tasks (deal_id, legal_entity_id, branch_id, booking_version_id, service_purpose, task_key,
        created_by, service_item_id, department)
      values (v_item.deal_id, v_item.legal_entity_id, v_item.branch_id, v_item.version_id, v_item.service_type,
        'item:' || v_item.id::text || ':' || v_item.service_type, (select auth.uid()), v_item.id, 'visa')
      on conflict (task_key) do nothing
      returning id into v_task;
      if v_task is null then
        continue;
      end if;
      v_created := v_created + 1;
      insert into public.outbox_events (legal_entity_id, aggregate_type, aggregate_id, event_type, payload)
      values (v_item.legal_entity_id, 'fulfilment_task', v_task, 'fulfilment.task_created',
        jsonb_build_object('task_id', v_task, 'version_id', v_item.version_id, 'deal_id', v_item.deal_id,
          'version_no', v_item.version_no, 'service_purpose', v_item.service_type,
          'service_item_id', v_item.id, 'service_type', v_item.service_type))
      on conflict (event_type, aggregate_id) do nothing;
      perform authz.write_audit('fulfilment.task_created', v_item.legal_entity_id, v_item.branch_id,
        'fulfilment_task', v_task, null,
        jsonb_build_object('dealId', v_item.deal_id, 'versionId', v_item.version_id, 'versionNo', v_item.version_no,
          'serviceItemId', v_item.id, 'serviceType', v_item.service_type, 'cause', 'desk_launch'));
    end loop;
  end if;
  return jsonb_build_object('key', p_key, 'changed', v_was is distinct from v_now, 'before', v_was, 'after', v_now,
    'updatedAt', v_after.updated_at)
    || case when p_key = 'visa_passport_tasks_enabled' then jsonb_build_object('tasksCreated', v_created, 'skipped', v_skipped)
            else '{}'::jsonb end;
end;
$$;

-- public.workflow_settings_get (replaces 20261211000200_phone_search.sql:610). Staff walkthrough: staffWalkthrough.
create or replace function public.workflow_settings_get() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return (select jsonb_build_object('intakePromptEnabled', s.intake_prompt_enabled,
    'serviceItemsEnabled', s.service_items_enabled,
    -- B1.1
    'visaPassportTasksEnabled', s.visa_passport_tasks_enabled,
    -- Batch 2
    'prefillAutoFill', s.prefill_auto_fill,
    -- Batch 3
    'referralDrafts', s.referral_drafts,
    -- Deals work filters (20261211000100)
    'dealsWorkFilters', s.deals_work_filters,
    -- Phone search (20261211000200)
    'phoneSearch', s.phone_search,
    -- Staff walkthrough (20261211000300)
    'staffWalkthrough', s.staff_walkthrough,
    'updatedAt', s.updated_at)
    from public.workflow_settings s where s.id);
end;
$$;

-- public.settings_switch_states (replaces 20261211000200_phone_search.sql:634). Staff walkthrough: the new key last in the Features list.
create or replace function public.settings_switch_states() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_super boolean;
  v_wf public.workflow_settings%rowtype;
  v_workflow jsonb;
  v_n integer;
  v_cfg public.integration_intake_config%rowtype;
  v_bitrix jsonb;
  v_sync boolean;
  v_saved public.audit_events%rowtype;
  v_live jsonb;
  v_booking boolean;
  v_procurement boolean;
  k text;
  v_items jsonb;
  v_purchase boolean;  -- Echo-A M1
  v_integration boolean;  -- Echo-A L9
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_super := authz.can_switch_live_settings(null);
  v_purchase := authz.holds_purchase_anywhere();
  v_integration := not v_purchase and coalesce(authz.can_admin_any('integration.manage'), false);

  -- Workflow switches: Super Admin at aal2 (may change), and integration
  -- managers who hold no Purchase role (read only, as workflow_settings_get
  -- showed them before; Echo-A L9).
  if v_super or v_integration then
    select * into v_wf from public.workflow_settings s where s.id;
    v_items := '[]'::jsonb;
    foreach k in array array['service_items_enabled', 'intake_prompt_enabled', 'visa_passport_tasks_enabled',
                             'prefill_auto_fill', 'referral_drafts',
                             'deals_work_filters' /* Deals work filters */,
                             'phone_search' /* Phone search */,
                             'staff_walkthrough' /* Staff walkthrough */] loop
      v_items := v_items || jsonb_build_object(
        'key', k,
        'state', authz.switch_state(case when v_wf.id is null then null else (to_jsonb(v_wf) ->> k)::boolean end),
        'lastChange', authz.settings_last_change('settings.workflow_changed', null, null, array[k], 'bool'));
    end loop;
    v_workflow := jsonb_build_object('readable', v_wf.id is not null, 'canSwitch', v_super, 'switches', v_items);
  end if;

  -- Bitrix connection (integration.manage or Super Admin of the config's
  -- company); never a Purchase holder (Echo-A M1, money-privacy-settings 6.4).
  select count(*) into v_n from public.integration_intake_config;
  if v_n = 1 and not v_purchase then
    select * into v_cfg from public.integration_intake_config;
    if coalesce(authz.can_admin('integration.manage', v_cfg.pilot_legal_entity_id), false)
       or authz.can_switch_live_settings(v_cfg.pilot_legal_entity_id) then
      v_items := '[]'::jsonb;
      foreach k in array array['bitrix_trip_facts_read', 'lead_intake_unowned', 'bitrix_id_proof_copy',
                               'bitrix_name_read'] loop
        v_items := v_items || jsonb_build_object(
          'key', k,
          'state', authz.switch_state((to_jsonb(v_cfg) ->> k)::boolean),
          'lastChange', authz.settings_last_change('settings.intake_config_changed', v_cfg.id, null, array[k], 'bool'));
      end loop;
      v_items := v_items || jsonb_build_object(
        'key', 'won_only_intake',
        'state', authz.switch_state(v_cfg.deal_entry_stage_ids is not null),
        'lastChange', authz.settings_last_change('settings.intake_config_changed', v_cfg.id, null,
                                                 array['deal_entry_stage_ids'], 'not_null'));
      -- VN: the trip details switch, after the existing list (order kept).
      v_items := v_items || jsonb_build_object(
        'key', 'bitrix_trip_details_read',
        'state', authz.switch_state(v_cfg.bitrix_trip_details_read),
        'lastChange', authz.settings_last_change('settings.intake_config_changed', v_cfg.id, null,
                                                 array['bitrix_trip_details_read'], 'bool'));
      select s.enabled into v_sync from public.integration_sync_schedule s where s.id;
      select a.* into v_saved from public.audit_events a
      where a.action = 'integration.settings_updated' and a.target_id = v_cfg.id
      order by a.occurred_at desc, a.id desc limit 1;
      v_bitrix := jsonb_build_object(
        'readable', true,
        'canSwitch', authz.can_switch_live_settings(v_cfg.pilot_legal_entity_id),
        'canManageSync', coalesce(authz.can_admin('integration.manage', v_cfg.pilot_legal_entity_id), false),
        'connectionEnabled', v_cfg.enabled,
        'pilotLegalEntityId', v_cfg.pilot_legal_entity_id,
        'pilotBranchId', v_cfg.pilot_branch_id,
        'pilotBranchName', (select b.name from public.branches b where b.id = v_cfg.pilot_branch_id),
        'switches', v_items,
        'syncSettings', jsonb_build_object(
          'categoryIds', to_jsonb(authz.intake_categories(v_cfg)),
          'stageIds', to_jsonb(v_cfg.eligible_stage_ids),
          'cutoffAt', v_cfg.cutoff_at,
          'leadIntakeMode', v_cfg.lead_intake_mode,
          'dealIntakeMode', v_cfg.deal_intake_mode,
          'autoSync', authz.switch_state(v_sync),
          'lastScopeChange', authz.settings_last_change('settings.intake_config_changed', v_cfg.id, null,
            array['eligible_category_ids', 'category_id', 'eligible_stage_ids', 'cutoff_at', 'lead_intake_mode',
                  'deal_intake_mode'], null),
          'lastSaved', case when v_saved.id is null then null else jsonb_build_object(
            'at', v_saved.occurred_at,
            'byName', (select p.display_name from public.staff_profiles p where p.user_id = v_saved.actor_user_id),
            'byYou', v_saved.actor_user_id is not null and v_saved.actor_user_id = (select auth.uid()),
            'reason', v_saved.reason,
            'autoSync', case when jsonb_typeof(v_saved.details -> 'syncEnabled') = 'boolean'
                             then v_saved.details -> 'syncEnabled' else 'null'::jsonb end,
            'hidden', case when jsonb_typeof(v_saved.details -> 'removed') = 'number'
                           then v_saved.details -> 'removed' else 'null'::jsonb end,
            'broughtBack', case when jsonb_typeof(v_saved.details -> 'restored') = 'number'
                                then v_saved.details -> 'restored' else 'null'::jsonb end) end));
    end if;
  elsif v_n <> 1 and not v_purchase and (v_integration or v_super) then
    -- No or several configurations: everything Unknown, never Off.
    v_bitrix := jsonb_build_object(
      'readable', false, 'canSwitch', false, 'canManageSync', false, 'connectionEnabled', null,
      'pilotLegalEntityId', null, 'pilotBranchId', null, 'pilotBranchName', null,
      'switches', (select jsonb_agg(jsonb_build_object('key', x, 'state', 'unknown', 'lastChange', null) order by o)
                   from unnest(array['bitrix_trip_facts_read', 'lead_intake_unowned', 'bitrix_id_proof_copy',
                                     'bitrix_name_read', 'won_only_intake',
                                     'bitrix_trip_details_read' /* VN */]) with ordinality u (x, o)),
      'syncSettings', jsonb_build_object('categoryIds', null, 'stageIds', null, 'cutoffAt', null,
        'leadIntakeMode', null, 'dealIntakeMode', null, 'autoSync', 'unknown', 'lastScopeChange', null,
        'lastSaved', null));
  end if;

  -- Read-only live switches (Super Admin at aal2; no control anywhere).
  if v_super then
    select s.real_booking_enabled into v_booking from public.booking_settings s where s.id;
    select s.live_supplier_confirmation_enabled into v_procurement from public.procurement_settings s where s.id;
    v_live := jsonb_build_object(
      'realBooking', jsonb_build_object('state', authz.switch_state(v_booking),
        'lastChange', authz.settings_last_change('settings.booking_changed', null, null,
                                                 array['real_booking_enabled'], 'bool')),
      'supplierConfirmation', jsonb_build_object('state', authz.switch_state(v_procurement),
        'lastChange', authz.settings_last_change('settings.procurement_changed', null, null,
                                                 array['live_supplier_confirmation_enabled'], 'bool')),
      'financeModes', coalesce((
        select jsonb_agg(jsonb_build_object(
          'legalEntityId', e.id, 'legalName', e.legal_name,
          'modes', (select jsonb_agg(jsonb_build_object(
                      'key', m.key,
                      'state', authz.switch_state((to_jsonb(f) ->> (m.key || '_live'))::boolean),
                      'lastChange', authz.settings_last_change('settings.finance_live_changed', e.id, e.id,
                                                               array[m.key || '_live'], 'bool'))
                      order by m.o)
                    from unnest(array['bank_transfer', 'upi', 'cash', 'cheque']) with ordinality m (key, o)))
          order by e.legal_name)
        from public.finance_live_settings f
        join public.legal_entities e on e.id = f.legal_entity_id
        where authz.holds_active_role('super_admin', e.id)), '[]'::jsonb));
  end if;

  if v_workflow is null and v_bitrix is null and v_live is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return jsonb_build_object('workflow', v_workflow, 'bitrix', v_bitrix, 'live', v_live);
end;
$$;

-- ===========================================================================
-- 6. Privileges (new functions only; replaced bodies keep their grants)
-- ===========================================================================

revoke all on function public.walkthrough_state(), public.walkthrough_mark(text, integer, text)
from public, anon, authenticated, service_role;
grant execute on function public.walkthrough_state(), public.walkthrough_mark(text, integer, text) to authenticated;

commit;
