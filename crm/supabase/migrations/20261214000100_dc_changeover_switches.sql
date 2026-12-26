-- TripNavigate CRM - declutter change-over switches (DC0, DB-L).
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-plan.md section 4
-- and build-contract.md section 1 (frozen 3 December 2026). First migration of
-- the declutter build; every later DC migration reads its switch through
-- authz.dc_switch_on() added here.
--
-- What changes:
--   1. Three switches on public.workflow_settings (boolean, not null, default
--      false; constant default, so no table rewrite):
--        package_single_approval  One approval per package: package approval
--                                 is the hotel go-ahead and the billing check.
--        payments_tracking        Payments made tracking: payments made can be
--                                 recorded; the old money-out commands refuse.
--        receipt_one_person       One-person payment check: the recorder may
--                                 check, reverse and clear a receipt.
--      With all three Off nothing behaves differently from today.
--   2. authz.dc_switch_on(p_key text) returns boolean: the only code path that
--      decides a DC switch. False for an unknown key or a missing settings row.
--   3. The settings audit trigger workflow_settings_audit: the column list of
--      20261211000300_staff_walkthrough.sql (line 84) plus the three columns.
--   4. public.admin_set_workflow_setting (replaces
--      20261211000300_staff_walkthrough.sql:227): the three new keys. Lines
--      changed are marked "DC (20261214000100)"; nothing else changes.
--   5. Two new reads for the app (authenticated only):
--        public.dc_switches_get()   any signed-in staff member: the three
--                                   states (camelCase), as workflow_settings_get.
--        public.dc_switch_states()  the Settings "Features" rows for the three
--                                   keys, same item shape and same readers as
--                                   the workflow section of
--                                   public.settings_switch_states().
--      Deviation from build-contract.md section 1 (reported to the lead):
--      public.workflow_settings_get() and public.settings_switch_states() are
--      NOT re-created. Existing database suites compare their answers exactly
--      (b1-workflow-settings.test.ts line 32, batch4-settings.test.ts lines 88
--      and 228, walkthrough.test.ts line 420) and must stay byte-identical, so
--      the three keys come from the two new reads instead.
--
-- Refusal tokens: 42501 not_authorized (admin_set_workflow_setting,
-- dc_switches_get, dc_switch_states); 22023 invalid_input (unknown key, null
-- value, reason outside 10 to 500 characters); 55P03 settings_busy.
-- Audit: every change to the three columns leaves one settings.workflow_changed
-- row through workflow_settings_audit (person, command, reason), whoever runs it.
--
-- Rollback (forward-only): switch the three keys Off with
-- admin_set_workflow_setting; or a NEW migration. The columns are harmless when
-- Off.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Switches
-- ===========================================================================

alter table public.workflow_settings
  add column package_single_approval boolean not null default false,
  add column payments_tracking boolean not null default false,
  add column receipt_one_person boolean not null default false;
comment on column public.workflow_settings.package_single_approval is
  'One approval per package (declutter): Accounts approving the package is the hotel go-ahead and the billing check; the hotel booking request waits for it. Off: today''s separate go-ahead and billing check. Switching on needs the owner''s APPROVE.';
comment on column public.workflow_settings.payments_tracking is
  'Payments made tracking (declutter): Purchase, Flight and Visa record payments made to suppliers; the old money-out request commands refuse with feature_off. Off: today''s money-out commands. Switching on needs the owner''s APPROVE.';
comment on column public.workflow_settings.receipt_one_person is
  'One-person payment check (declutter): the person who records a customer receipt may also check, reverse and clear it. Off: a second person checks. Switching on needs the owner''s APPROVE.';

-- ===========================================================================
-- 2. The switch helper (build-contract.md section 1)
-- ===========================================================================

create function authz.dc_switch_on(p_key text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select case p_key
             when 'package_single_approval' then s.package_single_approval
             when 'payments_tracking' then s.payments_tracking
             when 'receipt_one_person' then s.receipt_one_person
           end
    from public.workflow_settings s
    where s.id), false);
$$;
comment on function authz.dc_switch_on(text) is
  'Declutter: true only when the named DC switch (package_single_approval, payments_tracking, receipt_one_person) is On. False for an unknown key or a missing settings row. The only code path that decides a DC switch.';

-- ===========================================================================
-- 3. Settings audit (column list of 20261211000300 plus the three columns)
-- ===========================================================================

drop trigger workflow_settings_audit on public.workflow_settings;
create trigger workflow_settings_audit
  after insert or update or delete on public.workflow_settings
  for each row execute function authz.audit_settings_change(
    'settings.workflow_changed', 'intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled',
    'prefill_auto_fill', 'referral_drafts', 'referral_auto_close_resumed_at', 'deals_work_filters', 'phone_search',
    'staff_walkthrough', 'package_single_approval', 'payments_tracking', 'receipt_one_person');

-- ===========================================================================
-- 4. Switch command (body of 20261211000300; lines marked "DC (20261214000100)")
-- ===========================================================================

-- public.admin_set_workflow_setting (replaces 20261211000300_staff_walkthrough.sql:227). DC: the three change-over keys.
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
                                    'staff_walkthrough',  -- Staff walkthrough (20261211000300)
                                    'package_single_approval', 'payments_tracking', 'receipt_one_person')  -- DC (20261214000100)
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
      staff_walkthrough = case when p_key = 'staff_walkthrough' then p_value else s.staff_walkthrough end,  -- Staff walkthrough
      package_single_approval = case when p_key = 'package_single_approval' then p_value else s.package_single_approval end,  -- DC (20261214000100)
      payments_tracking = case when p_key = 'payments_tracking' then p_value else s.payments_tracking end,  -- DC (20261214000100)
      receipt_one_person = case when p_key = 'receipt_one_person' then p_value else s.receipt_one_person end  -- DC (20261214000100)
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
                      when 'package_single_approval' then v_before.package_single_approval  -- DC (20261214000100)
                      when 'payments_tracking' then v_before.payments_tracking  -- DC (20261214000100)
                      when 'receipt_one_person' then v_before.receipt_one_person  -- DC (20261214000100)
                      else v_before.visa_passport_tasks_enabled end;
  v_now := case p_key when 'intake_prompt_enabled' then v_after.intake_prompt_enabled
                      when 'service_items_enabled' then v_after.service_items_enabled
                      when 'prefill_auto_fill' then v_after.prefill_auto_fill
                      when 'referral_drafts' then v_after.referral_drafts  -- Batch 3
                      when 'deals_work_filters' then v_after.deals_work_filters  -- Deals work filters
                      when 'phone_search' then v_after.phone_search  -- Phone search
                      when 'staff_walkthrough' then v_after.staff_walkthrough  -- Staff walkthrough
                      when 'package_single_approval' then v_after.package_single_approval  -- DC (20261214000100)
                      when 'payments_tracking' then v_after.payments_tracking  -- DC (20261214000100)
                      when 'receipt_one_person' then v_after.receipt_one_person  -- DC (20261214000100)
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

-- ===========================================================================
-- 5. Reads for the app
-- ===========================================================================

-- The three DC switch states for every signed-in staff member (as
-- public.workflow_settings_get: switch states are not private; staff may
-- already select public.workflow_settings).
create function public.dc_switches_get() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'packageSingleApproval', authz.dc_switch_on('package_single_approval'),
    'paymentsTracking', authz.dc_switch_on('payments_tracking'),
    'receiptOnePerson', authz.dc_switch_on('receipt_one_person'));
end;
$$;

-- The Settings "Features" rows for the three DC keys: the readers, the item
-- shape ({ key, state, lastChange }) and the order rule of the workflow section
-- of public.settings_switch_states() (20261211000300_staff_walkthrough.sql:373).
-- Super Admin at aal2 may change them; integration managers who hold no
-- Purchase role read them; everyone else is refused.
create function public.dc_switch_states() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_super boolean;
  v_integration boolean;
  v_wf public.workflow_settings%rowtype;
  v_items jsonb := '[]'::jsonb;
  k text;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_super := authz.can_switch_live_settings(null);
  v_integration := not authz.holds_purchase_anywhere() and coalesce(authz.can_admin_any('integration.manage'), false);
  if not (v_super or v_integration) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_wf from public.workflow_settings s where s.id;
  foreach k in array array['package_single_approval', 'payments_tracking', 'receipt_one_person'] loop
    v_items := v_items || jsonb_build_object(
      'key', k,
      'state', authz.switch_state(case when v_wf.id is null then null else (to_jsonb(v_wf) ->> k)::boolean end),
      'lastChange', authz.settings_last_change('settings.workflow_changed', null, null, array[k], 'bool'));
  end loop;
  return jsonb_build_object('readable', v_wf.id is not null, 'canSwitch', v_super, 'switches', v_items);
end;
$$;

-- ===========================================================================
-- 6. Privileges (new functions only; the replaced body keeps its grants)
-- ===========================================================================

revoke all on function authz.dc_switch_on(text), public.dc_switches_get(), public.dc_switch_states()
from public, anon, authenticated, service_role;
grant execute on function authz.dc_switch_on(text), public.dc_switches_get(), public.dc_switch_states() to authenticated;

commit;
