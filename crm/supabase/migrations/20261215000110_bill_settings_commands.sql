-- TripNavigate CRM - Billing (release 2), S0 lead setup (2 of 4): the two
-- billing switch setters and the Accounts settings read.
-- Plan: Tripnavigate-docs implementation/billing-2026-11-19/build-plan.md
-- section 1.2, as revised by implementation/declutter-build-2026-12-03/bl-brief.md
-- (owner, 3 Dec 2026). Contract: implementation/billing-2026-11-19/build-contract.md
-- (frozen, 3 Dec 2026) sections 1.1, 2 (D2, D9 d) and 3. Run on no database yet.
-- Written by hand with the exact name the contract freezes (section 7 item 3).
--
-- 1. public.admin_set_service_prices(p_entity, p_enabled, p_reason) returns
--    {changed, servicePricesEnabled, rowVersion, updatedAt}.
-- 2. public.admin_set_bill_pilot_branches(p_entity, p_branch_ids, p_reason)
--    returns {changed, billPilotBranchIds: uuid[], rowVersion, updatedAt}. The
--    list is stored sorted. It cannot become empty while customer documents are
--    On (contract D9 d), so a Deal never drops from group billing back to the
--    Deal-level Invoice while bills are being made.
--    Both setters: body copied from public.admin_set_auto_bills
--    (20261205000270_auto_bills_since.sql:60-106): finance policy managers
--    only (authz.can_manage_finance_policy), reason 10..500 characters
--    (authz.finance_reason), the settings row locked FOR UPDATE,
--    authz.settings_begin_change / settings_end_change around the upsert,
--    row_version + 1 on a real change, changed = false on a no-op. Audit:
--    settings.accounts_changed by the existing trigger (column names only).
-- 3. public.admin_accounts_settings(p_entity) re-created. Body copied from
--    20261205000200_accounts_settings_phase3.sql:98-131 (the newest body;
--    nothing later replaces it) with three keys added: servicePricesEnabled,
--    billPilotBranchIds and branches [{branchId, code, name}] (the company's
--    enabled branches, plus any branch already in the pilot list).
--
-- Refusal tokens: not_authorized (42501); invalid_input (22023, hint reason |
-- enabled | branchIds: null list, null element, duplicate, more than 50, a
-- branch of another company); wrong_state (55000, hint branchIds: the pilot
-- list would become empty while customer documents are On).
-- Grants: the two setters and the read are executable by authenticated only.
-- Rollback (forward-only): a NEW migration revoking the two setters and
-- restoring public.admin_accounts_settings from 20261205000200:98. The
-- switches stay Off. Never delete rows.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Price box switch (body from 20261205000270:60)
-- ===========================================================================

create function public.admin_set_service_prices(p_entity uuid, p_enabled boolean, p_reason text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_before public.accounts_settings%rowtype;
  v_after public.accounts_settings%rowtype;
  v_reason text;
  v_prev text[];
begin
  if p_entity is null or not authz.can_manage_finance_policy(p_entity) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  begin
    v_reason := authz.finance_reason(p_reason);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end;
  if p_enabled is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'enabled';
  end if;
  select * into v_before from public.accounts_settings s where s.legal_entity_id = p_entity for update;
  v_prev := authz.settings_begin_change('admin_set_service_prices', v_reason);
  insert into public.accounts_settings as s (legal_entity_id, service_prices_enabled, updated_by)
  values (p_entity, p_enabled, (select auth.uid()))
  on conflict (legal_entity_id) do update
    set service_prices_enabled = excluded.service_prices_enabled,
        updated_by = excluded.updated_by, updated_at = now(), row_version = s.row_version + 1
    where s.service_prices_enabled is distinct from excluded.service_prices_enabled
  returning * into v_after;
  perform authz.settings_end_change(v_prev);
  if v_after.legal_entity_id is null then
    select * into v_after from public.accounts_settings s where s.legal_entity_id = p_entity;
  end if;
  return jsonb_build_object(
    'changed', coalesce(v_before.service_prices_enabled, false) is distinct from p_enabled,
    'servicePricesEnabled', v_after.service_prices_enabled,
    'rowVersion', v_after.row_version, 'updatedAt', v_after.updated_at);
end;
$$;

-- ===========================================================================
-- 2. Pilot branch list (body from 20261205000270:60)
-- ===========================================================================

create function public.admin_set_bill_pilot_branches(p_entity uuid, p_branch_ids uuid[], p_reason text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_before public.accounts_settings%rowtype;
  v_after public.accounts_settings%rowtype;
  v_reason text;
  v_prev text[];
  v_ids uuid[];
begin
  if p_entity is null or not authz.can_manage_finance_policy(p_entity) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  begin
    v_reason := authz.finance_reason(p_reason);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end;
  -- No null list or element, no duplicate, at most 50, every id a branch of this company.
  if p_branch_ids is null or not authz.bill_branch_ids_ok(p_branch_ids)
     or exists (select 1 from unnest(p_branch_ids) x (branch_id)
                where not exists (select 1 from public.branches b where b.id = x.branch_id and b.legal_entity_id = p_entity)) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'branchIds';
  end if;
  v_ids := array(select x.branch_id from unnest(p_branch_ids) x (branch_id) order by x.branch_id);
  select * into v_before from public.accounts_settings s where s.legal_entity_id = p_entity for update;
  -- Contract D9 (d): the list cannot be emptied while customer documents are On.
  if cardinality(v_ids) = 0 and cardinality(coalesce(v_before.bill_pilot_branch_ids, '{}'::uuid[])) > 0
     and coalesce(v_before.customer_documents_enabled, false) then
    raise exception 'wrong_state' using errcode = '55000', hint = 'branchIds';
  end if;
  v_prev := authz.settings_begin_change('admin_set_bill_pilot_branches', v_reason);
  insert into public.accounts_settings as s (legal_entity_id, bill_pilot_branch_ids, updated_by)
  values (p_entity, v_ids, (select auth.uid()))
  on conflict (legal_entity_id) do update
    set bill_pilot_branch_ids = excluded.bill_pilot_branch_ids,
        updated_by = excluded.updated_by, updated_at = now(), row_version = s.row_version + 1
    where s.bill_pilot_branch_ids is distinct from excluded.bill_pilot_branch_ids
  returning * into v_after;
  perform authz.settings_end_change(v_prev);
  if v_after.legal_entity_id is null then
    select * into v_after from public.accounts_settings s where s.legal_entity_id = p_entity;
  end if;
  return jsonb_build_object(
    'changed', coalesce(v_before.bill_pilot_branch_ids, '{}'::uuid[]) is distinct from v_ids,
    'billPilotBranchIds', to_jsonb(v_after.bill_pilot_branch_ids),
    'rowVersion', v_after.row_version, 'updatedAt', v_after.updated_at);
end;
$$;

-- ===========================================================================
-- 3. Settings read (body from 20261205000200:98): the billing switches added
-- ===========================================================================

create or replace function public.admin_accounts_settings(p_entity uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v public.accounts_settings%rowtype;
begin
  if p_entity is null or not authz.can_manage_finance_policy(p_entity) then
    return null;
  end if;
  select * into v from public.accounts_settings s where s.legal_entity_id = p_entity;
  return jsonb_build_object(
    'entityId', p_entity,
    'exceptionOwnerUserId', v.exception_owner_user_id,
    'exceptionOwnerName', (select p.display_name from public.staff_profiles p where p.user_id = v.exception_owner_user_id),
    'exceptionOwnerActive', authz.acct_exception_owner(p_entity) is not null,
    'tallyExportEnabled', coalesce(v.tally_export_enabled, false),
    -- Accounts phase 3 (20261205000200)
    'customerDocumentsEnabled', coalesce(v.customer_documents_enabled, false),
    'refundsEnabled', coalesce(v.refunds_enabled, false),
    'autoBillsEnabled', coalesce(v.auto_bills_enabled, false),
    'autoBillReleaseEnabled', coalesce(v.auto_bill_release_enabled, true),
    'writeOffEnabled', coalesce(v.write_off_enabled, false),
    'writeOffLimitPaise', coalesce(v.write_off_limit_paise, 500000)::text,
    'tallyXmlEnabled', coalesce(v.tally_xml_enabled, false),
    'tallyCompanyName', v.tally_company_name,
    -- Billing (20261215000110)
    'servicePricesEnabled', coalesce(v.service_prices_enabled, false),
    'billPilotBranchIds', to_jsonb(coalesce(v.bill_pilot_branch_ids, '{}'::uuid[])),
    'branches', coalesce((
      select jsonb_agg(jsonb_build_object('branchId', b.id, 'code', b.code, 'name', b.name) order by b.code, b.id)
      from public.branches b
      where b.legal_entity_id = p_entity
        and (b.status = 'enabled' or b.id = any (coalesce(v.bill_pilot_branch_ids, '{}'::uuid[])))), '[]'::jsonb),
    'rowVersion', coalesce(v.row_version, 0),
    'updatedAt', v.updated_at,
    'candidates', coalesce((
      select jsonb_agg(jsonb_build_object('userId', p.user_id, 'name', p.display_name) order by p.display_name, p.user_id)
      from public.staff_profiles p
      where authz.is_active_department_person(p.user_id, p_entity, 'accounts')
        and not exists (select 1 from public.memberships m where m.user_id = p.user_id and m.legal_entity_id = p_entity
                        and m.role_code = 'purchase' and m.status = 'active')), '[]'::jsonb));
end;
$$;

-- ===========================================================================
-- 4. Grants
-- ===========================================================================

revoke all on function
  public.admin_set_service_prices(uuid, boolean, text),
  public.admin_set_bill_pilot_branches(uuid, uuid[], text),
  public.admin_accounts_settings(uuid)
  from public, anon, authenticated, service_role;
grant execute on function
  public.admin_set_service_prices(uuid, boolean, text),
  public.admin_set_bill_pilot_branches(uuid, uuid[], text),
  public.admin_accounts_settings(uuid)
  to authenticated;

commit;
