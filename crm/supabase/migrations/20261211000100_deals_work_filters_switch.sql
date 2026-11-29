-- TripNavigate CRM - Deals list work filters (redesign leftovers, item 1).
--
-- Plan: docs/implementation/redesign-leftovers-2026-11-28/plan.md section 3,
-- owner answers and component picks of 28 November 2026.
--
-- What changes:
--   1. Switch workflow_settings.deals_work_filters (boolean, not null,
--      default false). On: Sales and branch Managers see the chips Needs
--      booking, Drafts, Missing details and Returned on the Deals list, and
--      the Home rows for those counts open the Deals list with that filter.
--      Off: the Deals list and Home are exactly as before. The column is
--      added with a constant default (no table rewrite); code that does not
--      know it ignores it.
--   2. The settings audit trigger is recreated from its latest column list
--      (20261123000100_referral_drafts.sql) plus the new column, so every
--      writer (command or direct SQL) leaves a settings.workflow_changed row.
--   3. public.admin_set_workflow_setting (latest body
--      20261125000100_settings_preview_audit.sql), public.workflow_settings_get
--      (latest body 20261123000100_referral_drafts.sql) and
--      public.settings_switch_states (latest body
--      20261128000100_vn_bitrix_trip_details.sql) accept / report the new key.
--      Lines changed are marked "Deals work filters"; nothing else changes.
--   4. Read public.my_work_list(p_kind, p_after, p_limit, p_oldest_first):
--      the body of public.my_work_list(text, jsonb, integer) (latest
--      definition 20261123000100_referral_drafts.sql) with the order as a
--      parameter: p_oldest_first = true pages "longest waiting first" (since
--      ascending, then the id), false (or null) keeps the B1-3 order (since
--      descending, then the id). Same predicates, roles, row allowlist, limits
--      and refusals; the cursor follows the chosen order. The three-argument
--      function keeps its signature and grant and now calls the new one with
--      false, so its replies are unchanged and there is one predicate source.
--
-- Permissions: unchanged. The new read is definer with an empty search path,
-- runs the same session and role checks as before, and is executable by
-- authenticated only. Reads write nothing.
--
-- Refusal tokens: unchanged (42501 not_authorized, 22023 invalid_input with
-- hint kind | limit | after, 55P03 settings_busy).
--
-- Rollback (forward-only): switch off with admin_set_workflow_setting; or a
-- NEW migration that restores the four cited bodies and the trigger column
-- list, drops public.my_work_list(text, jsonb, integer, boolean) and then the
-- column. The column holds one boolean and no business record.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Switch
-- ===========================================================================

alter table public.workflow_settings
  add column deals_work_filters boolean not null default false;
comment on column public.workflow_settings.deals_work_filters is
  'Deals work filters: Sales and branch Managers get the chips Needs booking, Drafts, Missing details and Returned on the Deals list, and the Home rows for those counts open the filtered list. Off: Deals list and Home as before. Switching on needs the owner''s APPROVE.';

-- ===========================================================================
-- 2. Settings audit (latest column list, 20261123000100, plus the new column)
-- ===========================================================================

drop trigger workflow_settings_audit on public.workflow_settings;
create trigger workflow_settings_audit
  after insert or update or delete on public.workflow_settings
  for each row execute function authz.audit_settings_change(
    'settings.workflow_changed', 'intake_prompt_enabled', 'service_items_enabled', 'visa_passport_tasks_enabled',
    'prefill_auto_fill', 'referral_drafts', 'referral_auto_close_resumed_at', 'deals_work_filters');

-- ===========================================================================
-- 3. Switch command and reads
-- ===========================================================================

-- public.admin_set_workflow_setting (replaces 20261125000100_settings_preview_audit.sql:374). Deals work filters: key deals_work_filters.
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
                                    'deals_work_filters')  -- Deals work filters (20261211000100)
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
      deals_work_filters = case when p_key = 'deals_work_filters' then p_value else s.deals_work_filters end  -- Deals work filters
  where s.id
  returning * into v_after;
  perform authz.settings_end_change(v_prev);

  v_was := case p_key when 'intake_prompt_enabled' then v_before.intake_prompt_enabled
                      when 'service_items_enabled' then v_before.service_items_enabled
                      when 'prefill_auto_fill' then v_before.prefill_auto_fill
                      when 'referral_drafts' then v_before.referral_drafts  -- Batch 3
                      when 'deals_work_filters' then v_before.deals_work_filters  -- Deals work filters
                      else v_before.visa_passport_tasks_enabled end;
  v_now := case p_key when 'intake_prompt_enabled' then v_after.intake_prompt_enabled
                      when 'service_items_enabled' then v_after.service_items_enabled
                      when 'prefill_auto_fill' then v_after.prefill_auto_fill
                      when 'referral_drafts' then v_after.referral_drafts  -- Batch 3
                      when 'deals_work_filters' then v_after.deals_work_filters  -- Deals work filters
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

-- public.workflow_settings_get (replaces 20261123000100_referral_drafts.sql:2020). Deals work filters: dealsWorkFilters.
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
    'updatedAt', s.updated_at)
    from public.workflow_settings s where s.id);
end;
$$;


-- public.settings_switch_states (replaces 20261128000100_vn_bitrix_trip_details.sql:926). Deals work filters: the new key last in the Features list.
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
                             'deals_work_filters' /* Deals work filters */] loop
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
-- 4. my_work_list with a chosen order (one predicate source)
-- ===========================================================================

-- Body of public.my_work_list(text, jsonb, integer) from 20261123000100_referral_drafts.sql:2189,
-- with the order and the cursor comparison taken from p_oldest_first (lines with v_asc).
create function public.my_work_list(p_kind text, p_after jsonb, p_limit integer, p_oldest_first boolean) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_sales boolean;
  v_manager boolean;
  v_limit integer := coalesce(p_limit, 20);
  v_after_since timestamptz;
  v_after_deal uuid;
  v_page jsonb;
  v_n integer;
  v_last jsonb;
  -- Deals work filters: true = longest waiting first (since asc); false = the B1-3 order (since desc).
  v_asc boolean := coalesce(p_oldest_first, false);
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_kind is null or p_kind not in ('drafts', 'missing_details', 'returned', 'needs_booking', 'quotation_drafts', 'accepted_to_link') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'kind';
  end if;
  if v_limit not between 1 and 50 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'limit';
  end if;
  if p_after is not null and jsonb_typeof(p_after) <> 'null' then
    begin
      if jsonb_typeof(p_after) <> 'object' or jsonb_typeof(p_after -> 'since') is distinct from 'string'
         or jsonb_typeof(p_after -> case when p_kind in ('quotation_drafts', 'accepted_to_link') then 'quotationId' else 'dealId' end) is distinct from 'string'  -- Batch 3
         or exists (select 1 from jsonb_object_keys(p_after) k where k not in ('since', case when p_kind in ('quotation_drafts', 'accepted_to_link') then 'quotationId' else 'dealId' end)) then
        raise exception 'bad cursor';
      end if;
      v_after_since := (p_after ->> 'since')::timestamptz;
      v_after_deal := coalesce(p_after ->> 'dealId', p_after ->> 'quotationId')::uuid;  -- Batch 3
    exception when others then
      raise exception 'invalid_input' using errcode = '22023', hint = 'after';
    end;
  end if;

  -- The same role booleans as my_work_counts.
  select
    bool_or(m.role_code = 'sales' and authz.holds_active_role('sales', m.legal_entity_id)),
    bool_or(m.role_code = 'manager' and authz.holds_active_role('manager', m.legal_entity_id))
  into v_sales, v_manager
  from public.memberships m where m.user_id = v_uid and m.status = 'active';
  if not (coalesce(v_sales, false) or coalesce(v_manager, false)) then
    return jsonb_build_object('applies', false);
  end if;

  -- Batch 3 (FP-081): the quotation rows of work_drafts_list (one predicate
  -- source, authz.work_quotation_rows), so the list length equals the count.
  if p_kind in ('quotation_drafts', 'accepted_to_link') then
    select coalesce(jsonb_agg(jsonb_build_object('quotationId', r.quotation_id, 'versionId', r.version_id, 'since', r.since)
                              order by case when v_asc then r.since end, case when not v_asc then r.since end desc,
                                       r.quotation_id), '[]'::jsonb)
    into v_page
    from (
      select w.quotation_id, w.version_id, w.since
      from authz.work_quotation_rows() w
      where (case when p_kind = 'quotation_drafts' then w.to_finish else w.accepted_not_linked end)
        and (v_after_since is null
             or (case when v_asc then w.since > v_after_since else w.since < v_after_since end)
             or (w.since = v_after_since and w.quotation_id > v_after_deal))
      order by case when v_asc then w.since end, case when not v_asc then w.since end desc, w.quotation_id
      limit v_limit + 1
    ) r;
    v_n := jsonb_array_length(v_page);
    if v_n > v_limit then
      v_last := v_page -> (v_limit - 1);
    end if;
    return jsonb_build_object(
      'applies', true,
      'available', true,
      'rows', coalesce((
        select jsonb_agg(jsonb_build_object('quotationId', q.id, 'versionId', e.x -> 'versionId', 'reference', q.reference,
                   'title', q.title,
                   'subjectKind', case when q.lead_id is not null then 'lead'
                                       when q.referral_draft_id is not null then 'referral' else 'deal' end,
                   'subjectReference', coalesce((select l.reference from public.crm_leads l where l.id = q.lead_id),
                                                (select d.reference from public.deals d where d.id = q.deal_id),
                                                (select rd.reference from public.referral_drafts rd where rd.id = q.referral_draft_id)),
                   'since', e.x -> 'since') order by e.ord)
        from jsonb_array_elements(v_page) with ordinality as e(x, ord)
        join public.quotations q on q.id = (e.x ->> 'quotationId')::uuid
        where e.ord <= v_limit), '[]'::jsonb),
      'hasMore', v_n > v_limit,
      'next', case when v_n > v_limit
                   then jsonb_build_object('since', v_last -> 'since', 'quotationId', v_last -> 'quotationId') end);
  end if;

  if p_kind in ('drafts', 'missing_details') then
    select coalesce(jsonb_agg(jsonb_build_object('dealId', r.deal_id, 'versionNo', r.version_no, 'since', r.since)
                              order by case when v_asc then r.since end, case when not v_asc then r.since end desc,
                                       r.deal_id), '[]'::jsonb)
    into v_page
    from (
      select v.deal_id, v.version_no, v.updated_at as since
      from public.booking_versions v
      join public.deals d on d.id = v.deal_id
      where v.status = 'draft' and d.removed_at is null
        and (v_after_since is null
             or (case when v_asc then v.updated_at > v_after_since else v.updated_at < v_after_since end)
             or (v.updated_at = v_after_since and v.deal_id > v_after_deal))
        and authz.can_edit_booking_draft(v.deal_id)
        and (p_kind = 'drafts' or cardinality(authz.booking_issues(v.id)) > 0)
      order by case when v_asc then v.updated_at end, case when not v_asc then v.updated_at end desc, v.deal_id
      limit v_limit + 1
    ) r;
  elsif p_kind = 'returned' then
    select coalesce(jsonb_agg(jsonb_build_object('dealId', r.deal_id, 'since', r.since)
                              order by case when v_asc then r.since end, case when not v_asc then r.since end desc,
                                       r.deal_id), '[]'::jsonb)
    into v_page
    from (
      select x.deal_id, x.since from (
        select d.id as deal_id, max(coalesce(rv.reviewed_at, rv.updated_at)) as since
        from public.deals d
        join public.booking_versions v on v.deal_id = d.id and v.status = 'confirmed'
        join public.accounts_booking_reviews rv on rv.booking_version_id = v.id and rv.status = 'returned'
        where d.removed_at is null
          and ((d.owner_user_id = v_uid and authz.holds_active_role('sales', d.legal_entity_id))
               or authz.is_branch_sales_manager(d.id))
        group by d.id
      ) x
      where v_after_since is null
         or (case when v_asc then x.since > v_after_since else x.since < v_after_since end)
         or (x.since = v_after_since and x.deal_id > v_after_deal)
      order by case when v_asc then x.since end, case when not v_asc then x.since end desc, x.deal_id
      limit v_limit + 1
    ) r;
  else
    if not coalesce((select s.intake_prompt_enabled from public.workflow_settings s where s.id), false) then
      return jsonb_build_object('applies', true, 'available', false, 'reason', 'switched_off');
    end if;
    select coalesce(jsonb_agg(jsonb_build_object('dealId', r.deal_id, 'since', r.since)
                              order by case when v_asc then r.since end, case when not v_asc then r.since end desc,
                                       r.deal_id), '[]'::jsonb)
    into v_page
    from (
      select d.id as deal_id, coalesce(d.source_modified_at, d.created_at) as since
      from public.deals d
      where d.source_system = 'bitrix' and d.removed_at is null
        and authz.deal_in_trigger_stage(d.id)
        and not exists (select 1 from public.booking_versions v where v.deal_id = d.id)
        and ((d.owner_user_id = v_uid and authz.holds_active_role('sales', d.legal_entity_id))
             or authz.is_branch_sales_manager(d.id))
        and (v_after_since is null
             or (case when v_asc then coalesce(d.source_modified_at, d.created_at) > v_after_since
                      else coalesce(d.source_modified_at, d.created_at) < v_after_since end)
             or (coalesce(d.source_modified_at, d.created_at) = v_after_since and d.id > v_after_deal))
      order by case when v_asc then coalesce(d.source_modified_at, d.created_at) end,
               case when not v_asc then coalesce(d.source_modified_at, d.created_at) end desc, d.id
      limit v_limit + 1
    ) r;
  end if;

  v_n := jsonb_array_length(v_page);
  if v_n > v_limit then
    v_last := v_page -> (v_limit - 1);
  end if;
  return jsonb_build_object(
    'applies', true,
    'available', true,
    'rows', coalesce((
      select jsonb_agg(
               jsonb_build_object('dealId', d.id, 'reference', d.reference, 'title', d.title, 'branchId', d.branch_id,
                                  'since', e.x -> 'since')
               || case when p_kind in ('drafts', 'missing_details')
                       then jsonb_build_object('versionNo', e.x -> 'versionNo') else '{}'::jsonb end
               order by e.ord)
      from jsonb_array_elements(v_page) with ordinality as e(x, ord)
      join public.deals d on d.id = (e.x ->> 'dealId')::uuid
      where e.ord <= v_limit), '[]'::jsonb),
    'hasMore', v_n > v_limit,
    'next', case when v_n > v_limit
                 then jsonb_build_object('since', v_last -> 'since', 'dealId', v_last -> 'dealId') end);
end;
$$;

comment on function public.my_work_list(text, jsonb, integer, boolean) is
  'Deals work filters: one page of a Home work list (same kinds, predicates, roles and row allowlist as my_work_list(text, jsonb, integer)); p_oldest_first = true pages longest waiting first. Reads write nothing.';

-- public.my_work_list(text, jsonb, integer) (replaces 20261123000100_referral_drafts.sql:2189): same
-- signature, grant and replies; the body now lives in the four-argument read (B1-3 order).
create or replace function public.my_work_list(p_kind text, p_after jsonb, p_limit integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  return public.my_work_list(p_kind, p_after, p_limit, false);
end;
$$;

-- ===========================================================================
-- 5. Privileges
-- ===========================================================================

revoke all on function public.my_work_list(text, jsonb, integer, boolean) from public, anon, authenticated, service_role;
grant execute on function public.my_work_list(text, jsonb, integer, boolean) to authenticated;

commit;
