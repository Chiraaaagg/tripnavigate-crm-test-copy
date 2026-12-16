-- TripNavigate CRM - issues batch 6 (price per service, hotel voucher by
-- Sales, bills at Completed), lead migration 1 of 5: the two switches.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 4 and 6.1 (frozen 16 December 2026;
-- the owner approved plan-batch6-billing.md and answered its questions that day).
--
-- What changes:
--   1. public.workflow_settings.service_prices and .sales_sends_voucher
--      (boolean, not null, default false; constant default, no table rewrite).
--      Both stay Off until the owner approves each switch.
--   2. authz.dc_switch_on(text): re-created from
--      20261218000100_pa_switch.sql:51-62 with the two new keys.
--   3. New authz.sp_on() and authz.hv_on(): the two switches as read by the
--      batch 6 functions (authz.sp_version_model; purchase_voucher_mark_ready
--      and deal_hotel_voucher_send). Internal, no grant.
--   4. Trigger workflow_settings_audit: the column list of
--      20261218000100_pa_switch.sql:77-83 plus the two columns.
--   5. public.admin_set_workflow_setting: re-created from
--      20261218000100_pa_switch.sql:90-232. Changed: the key allowlist, the
--      update set list, v_was and v_now. No dependency refusal for the new
--      keys; the payment approval switch_dependency rules stay as they are.
--   6. public.dc_switches_get(): re-created from 20261218000100:238-250 with
--      'servicePrices' and 'salesSendsVoucher'.
--   7. public.dc_switch_states(): re-created from 20261218000100:252-279; the
--      key array gains 'service_prices' and 'sales_sends_voucher' at the end.
-- Every body is copied from the newest definition at build time (sorted search
-- of all migrations on 17 December 2026: 20261218000100 is the newest for all
-- five objects); changed lines are marked "B6 (20261221000100)".
--
-- Refusal tokens (unchanged): 42501 not_authorized; 22023 invalid_input; 55P03
-- settings_busy; 55000 switch_dependency (payment approval only).
-- Audit: one settings.workflow_changed row per change (existing trigger, names
-- the key; never an amount).
--
-- Rollback (forward-only): switch the key Off with admin_set_workflow_setting
-- (contract section 4: every state is a working state; versions already priced
-- per service keep their card, and a voucher marked ready while On is sent by
-- the Off rule); or a NEW migration restoring the bodies of 20261218000100.
-- The columns stay. Never delete rows.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Switch columns
-- ===========================================================================

alter table public.workflow_settings
  add column service_prices boolean not null default false,
  add column sales_sends_voucher boolean not null default false;
comment on column public.workflow_settings.service_prices is
  'Price per service (issues batch 6, item 09). On: new first drafts started in the booking form, not from a quotation, are priced service by service (booking_versions.pricing_model = 2). Off: new first drafts use the Package price card. Versions already priced per service keep their card either way. Switching on needs the owner''s APPROVE.';
comment on column public.workflow_settings.sales_sends_voucher is
  'Sales sends hotel voucher (issues batch 6, item 25). On: Purchase marks the hotel''s voucher file ready and the Deal''s Sales owner or branch Manager sends it once the Deal is fully paid and checked. Off: marking the file ready queues the hotel voucher message as before. Switching on needs the owner''s APPROVE.';

-- ===========================================================================
-- 2. The switch helper (from 20261218000100:51-62)
-- ===========================================================================

create or replace function authz.dc_switch_on(p_key text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select case p_key
             when 'package_single_approval' then s.package_single_approval
             when 'payments_tracking' then s.payments_tracking
             when 'receipt_one_person' then s.receipt_one_person
             when 'supplier_payment_approval' then s.supplier_payment_approval  -- PA (20261218000100)
             when 'service_prices' then s.service_prices  -- B6 (20261221000100)
             when 'sales_sends_voucher' then s.sales_sends_voucher  -- B6 (20261221000100)
           end
    from public.workflow_settings s
    where s.id), false);
$$;

-- New: price per service for new first drafts (contract 6.1 item 6).
create function authz.sp_on() returns boolean
language sql stable security definer set search_path = '' as $$
  select authz.dc_switch_on('service_prices');
$$;
comment on function authz.sp_on() is
  'Issues batch 6 (20261221000100): workflow_settings.service_prices. Read only when a first draft is inserted (authz.sp_version_model); commands test the version''s pricing_model, never this switch. No grant.';

-- New: Sales sends the hotel voucher (contract 6.1 item 6).
create function authz.hv_on() returns boolean
language sql stable security definer set search_path = '' as $$
  select authz.dc_switch_on('sales_sends_voucher');
$$;
comment on function authz.hv_on() is
  'Issues batch 6 (20261221000100): workflow_settings.sales_sends_voucher. No grant.';

-- ===========================================================================
-- 3. Settings audit (column list of 20261218000100:77-83 plus the two columns)
-- ===========================================================================

drop trigger workflow_settings_audit on public.workflow_settings;
create trigger workflow_settings_audit
  after insert or update or delete on public.workflow_settings
  for each row execute function authz.audit_settings_change(
    'settings.workflow_changed', 'intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled',
    'prefill_auto_fill', 'referral_drafts', 'referral_auto_close_resumed_at', 'deals_work_filters', 'phone_search',
    'staff_walkthrough', 'package_single_approval', 'payments_tracking', 'receipt_one_person',
    'supplier_payment_approval',  -- PA (20261218000100)
    'service_prices', 'sales_sends_voucher');  -- B6 (20261221000100)

-- ===========================================================================
-- 4. Switch command (from 20261218000100:90-232)
-- ===========================================================================

-- public.admin_set_workflow_setting (replaces 20261218000100_pa_switch.sql:90-232). B6: the two keys, no dependency.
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
                                    'package_single_approval', 'payments_tracking', 'receipt_one_person',  -- DC (20261214000100)
                                    'supplier_payment_approval',  -- PA (20261218000100)
                                    'service_prices', 'sales_sends_voucher')  -- B6 (20261221000100)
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
  -- PA (20261218000100): supplier payment approval needs payments made tracking
  -- and one approval per package; neither may go Off while approval is On.
  if p_key = 'supplier_payment_approval' and p_value
     and not (v_before.payments_tracking and v_before.package_single_approval) then  -- PA (20261218000100)
    raise exception 'switch_dependency' using errcode = '55000';  -- PA (20261218000100)
  end if;  -- PA (20261218000100)
  if p_key in ('payments_tracking', 'package_single_approval') and not p_value
     and v_before.supplier_payment_approval then  -- PA (20261218000100)
    raise exception 'switch_dependency' using errcode = '55000';  -- PA (20261218000100)
  end if;  -- PA (20261218000100)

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
      receipt_one_person = case when p_key = 'receipt_one_person' then p_value else s.receipt_one_person end,  -- DC (20261214000100)
      supplier_payment_approval = case when p_key = 'supplier_payment_approval' then p_value
                                       else s.supplier_payment_approval end,  -- PA (20261218000100); B6: comma added
      service_prices = case when p_key = 'service_prices' then p_value else s.service_prices end,  -- B6 (20261221000100)
      sales_sends_voucher = case when p_key = 'sales_sends_voucher' then p_value else s.sales_sends_voucher end  -- B6 (20261221000100)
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
                      when 'supplier_payment_approval' then v_before.supplier_payment_approval  -- PA (20261218000100)
                      when 'service_prices' then v_before.service_prices  -- B6 (20261221000100)
                      when 'sales_sends_voucher' then v_before.sales_sends_voucher  -- B6 (20261221000100)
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
                      when 'supplier_payment_approval' then v_after.supplier_payment_approval  -- PA (20261218000100)
                      when 'service_prices' then v_after.service_prices  -- B6 (20261221000100)
                      when 'sales_sends_voucher' then v_after.sales_sends_voucher  -- B6 (20261221000100)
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
-- 5. Reads for the app (from 20261218000100:238-250 and 252-279)
-- ===========================================================================

create or replace function public.dc_switches_get() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'packageSingleApproval', authz.dc_switch_on('package_single_approval'),
    'paymentsTracking', authz.dc_switch_on('payments_tracking'),
    'receiptOnePerson', authz.dc_switch_on('receipt_one_person'),
    'supplierPaymentApproval', authz.dc_switch_on('supplier_payment_approval'),  -- PA (20261218000100); B6: comma added
    'servicePrices', authz.dc_switch_on('service_prices'),  -- B6 (20261221000100)
    'salesSendsVoucher', authz.dc_switch_on('sales_sends_voucher'));  -- B6 (20261221000100)
end;
$$;

create or replace function public.dc_switch_states() returns jsonb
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
  foreach k in array array['package_single_approval', 'payments_tracking', 'receipt_one_person',
                           'supplier_payment_approval',  -- PA (20261218000100)
                           'service_prices', 'sales_sends_voucher'] loop  -- B6 (20261221000100)
    v_items := v_items || jsonb_build_object(
      'key', k,
      'state', authz.switch_state(case when v_wf.id is null then null else (to_jsonb(v_wf) ->> k)::boolean end),
      'lastChange', authz.settings_last_change('settings.workflow_changed', null, null, array[k], 'bool'));
  end loop;
  return jsonb_build_object('readable', v_wf.id is not null, 'canSwitch', v_super, 'switches', v_items);
end;
$$;

-- ===========================================================================
-- 6. Privileges (new functions only; replaced bodies keep their grants)
-- ===========================================================================

revoke all on function authz.sp_on(), authz.hv_on() from public, anon, authenticated, service_role;

commit;
