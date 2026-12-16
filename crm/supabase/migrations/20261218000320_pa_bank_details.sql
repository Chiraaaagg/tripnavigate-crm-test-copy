-- TripNavigate CRM - payment approval (PA), migration 5 of 7: supplier bank details.
--
-- Contract: docs/implementation/crm-issues-2026-12-12/contract-batch3-payments.md
-- section 6.5 (owner answer 4: bank details typed by Purchase or Accounts,
-- checked by Accounts or the Manager, never by the person who typed them,
-- again after any change).
--
-- New:
--   authz.pa_bank_gate(p_supplier uuid)          (no grant) the bank commands are open while
--     approval is effective, or while an approval-flow request for the supplier
--     is pending or approved (drain); otherwise the declutter rule
--     (feature_off while payments_tracking is On; Off: the old rules).
--   public.supplier_bank_card(p_supplier_id uuid) returns jsonb (stable)
--     { open, state: none | to_check | checked, revisionNo, accountHolder, bankName, ifsc,
--       accountLast4, accountNumber (Accounts only), addedByName, addedAt, checkedByName,
--       checkedAt, waitingPayments (Accounts and Manager only), can: { add, check } }
--     Readers: authz.supplier_visible(authz.supplier_reader(entity), service_types);
--     a flight-only supplier or any other caller: null.
-- Re-created (copied from the newest definition at build time; changed lines
-- marked "PA (20261218000320)"):
--   public.supplier_add_beneficiary      from 20261214000330_dc_money_out_closed.sql:755-807
--     caller: Purchase or Accounts; a flight-only supplier is refused (Flight
--     keeps flight_supplier_add_beneficiary).
--   public.supplier_approve_beneficiary  from 20261214000330_dc_money_out_closed.sql:868-906
--     caller: Manager or Accounts; never the person who typed the revision.
--
-- Refusal tokens: 42501 not_authorized | 55000 feature_off, environment_unset |
-- 22023 invalid_input | P0002 not_found | PT409 version_changed.
-- Audit unchanged: supplier.beneficiary_recorded { revisionNo, status },
-- supplier.beneficiary_approved { revisionNo }. No bank value in any audit row.
--
-- Rollback (forward-only): a NEW migration restoring the earlier bodies.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Gate
-- ===========================================================================

create function authz.pa_bank_gate(p_supplier uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if authz.pa_effective()
     or exists (select 1 from public.supplier_payment_requests p
                where p.supplier_id = p_supplier and p.approval_flow and p.status in ('pending', 'approved')) then
    return;
  end if;
  perform authz.dc_money_out_refuse();
end;
$$;
comment on function authz.pa_bank_gate(uuid) is
  'Payment approval (PA): supplier bank details may be typed and checked while approval is effective, or while an approval-flow request for the supplier is still pending or approved (drain).';
revoke all on function authz.pa_bank_gate(uuid) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Commands
-- ===========================================================================

-- Replaces 20261214000330_dc_money_out_closed.sql:755-807.
create or replace function public.supplier_add_beneficiary(p_supplier_id uuid, p_request_id uuid, p_fields jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_s public.suppliers%rowtype;
  v_existing public.supplier_beneficiary_revisions%rowtype;
  v_no integer;
  v_id uuid;
  v_ifsc text;
  v_account text;
begin
  perform authz.pa_bank_gate(p_supplier_id);  -- PA (20261218000320)
  select * into v_s from public.suppliers s where s.id = p_supplier_id for update;
  if v_s.id is null  -- PA (20261218000320)
     or not (authz.can_manage_suppliers(v_s.legal_entity_id) or authz.can_accounts(v_s.legal_entity_id))  -- PA (20261218000320)
     or v_s.service_types <@ array['flight'] then  -- PA (20261218000320): Flight keeps its own command
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if authz.deployment_environment() = 'unset' then
    raise exception 'environment_unset' using errcode = '55000';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  select * into v_existing from public.supplier_beneficiary_revisions r
  where r.supplier_id = v_s.id and r.request_id = p_request_id;
  if v_existing.id is not null then
    return jsonb_build_object('revisionId', v_existing.id, 'revisionNo', v_existing.revision_no, 'created', false);
  end if;
  if p_fields is null or jsonb_typeof(p_fields) <> 'object'
     or (p_fields - array['accountHolder', 'bankName', 'ifsc', 'accountNumber']) <> '{}'::jsonb then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  v_ifsc := upper(authz.booking_fact_text(p_fields, 'ifsc', 11, false));
  v_account := authz.booking_fact_text(p_fields, 'accountNumber', 18, false);
  select coalesce(max(r.revision_no), 0) + 1 into v_no
  from public.supplier_beneficiary_revisions r where r.supplier_id = v_s.id;

  begin
    insert into public.supplier_beneficiary_revisions (supplier_id, legal_entity_id, revision_no, request_id,
      account_holder, bank_name, ifsc, account_number, created_by)
    values (v_s.id, v_s.legal_entity_id, v_no, p_request_id,
      authz.booking_fact_text(p_fields, 'accountHolder', 120, false),
      authz.booking_fact_text(p_fields, 'bankName', 120, false),
      v_ifsc, v_account, (select auth.uid()))
    returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_input' using errcode = '22023';
  end;

  -- No bank values in the audit trail.
  perform authz.write_audit('supplier.beneficiary_recorded', v_s.legal_entity_id, null, 'supplier', v_s.id, null,
    jsonb_build_object('revisionNo', v_no, 'status', 'unverified'));
  return jsonb_build_object('revisionId', v_id, 'revisionNo', v_no, 'created', true);
end;
$$;

-- Replaces 20261214000330_dc_money_out_closed.sql:868-906.
create or replace function public.supplier_approve_beneficiary(p_supplier_id uuid, p_revision_no integer) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_s public.suppliers%rowtype;
  v_r public.supplier_beneficiary_revisions%rowtype;
  v_uid uuid := (select auth.uid());
  v_latest integer;
begin
  perform authz.pa_bank_gate(p_supplier_id);  -- PA (20261218000320)
  select * into v_s from public.suppliers s where s.id = p_supplier_id for update;
  if v_s.id is null  -- PA (20261218000320)
     or not (authz.can_verify_suppliers(v_s.legal_entity_id) or authz.can_accounts(v_s.legal_entity_id)) then  -- PA (20261218000320)
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if authz.deployment_environment() = 'unset' then
    raise exception 'environment_unset' using errcode = '55000';
  end if;
  select * into v_r from public.supplier_beneficiary_revisions r
  where r.supplier_id = v_s.id and r.revision_no = p_revision_no for update;
  if v_r.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_r.status = 'approved' then
    return jsonb_build_object('revisionNo', v_r.revision_no, 'status', 'approved', 'outcome', 'existing');
  end if;
  if v_r.created_by = v_uid then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select max(r.revision_no) into v_latest from public.supplier_beneficiary_revisions r where r.supplier_id = v_s.id;
  if v_r.revision_no <> v_latest then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  update public.supplier_beneficiary_revisions r
  set status = 'approved', approved_by = v_uid, approved_at = now()
  where r.id = v_r.id;
  -- No bank values in the audit trail.
  perform authz.write_audit('supplier.beneficiary_approved', v_s.legal_entity_id, null, 'supplier', v_s.id, null,
    jsonb_build_object('revisionNo', v_r.revision_no));
  return jsonb_build_object('revisionNo', v_r.revision_no, 'status', 'approved', 'outcome', 'created');
end;
$$;

-- ===========================================================================
-- 3. Bank details card
-- ===========================================================================

create function public.supplier_bank_card(p_supplier_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_s public.suppliers%rowtype;
  v_r jsonb;
  v_rev public.supplier_beneficiary_revisions%rowtype;
  v_open boolean;
  v_state text;
  v_full boolean;
  v_am boolean;
begin
  if not coalesce(authz.session_ok(), false) then
    return null;
  end if;
  select * into v_s from public.suppliers s where s.id = p_supplier_id;
  if v_s.id is null or v_s.service_types <@ array['flight'] then
    return null;
  end if;
  v_r := authz.supplier_reader(v_s.legal_entity_id);
  if not authz.supplier_visible(v_r, v_s.service_types) then
    return null;
  end if;
  v_full := coalesce((v_r ->> 'a')::boolean, false);
  v_am := v_full or coalesce((v_r ->> 'm')::boolean, false);
  select * into v_rev from public.supplier_beneficiary_revisions r
  where r.supplier_id = v_s.id order by r.revision_no desc limit 1;
  v_state := case when v_rev.id is null then 'none' when v_rev.status = 'approved' then 'checked' else 'to_check' end;
  v_open := authz.pa_effective()
    or exists (select 1 from public.supplier_payment_requests p
               where p.supplier_id = v_s.id and p.approval_flow and p.status in ('pending', 'approved'));
  return jsonb_build_object(
    'open', v_open,
    'state', v_state,
    'revisionNo', v_rev.revision_no,
    'accountHolder', v_rev.account_holder,
    'bankName', v_rev.bank_name,
    'ifsc', v_rev.ifsc,
    'accountLast4', right(v_rev.account_number, 4),
    'accountNumber', case when v_full then v_rev.account_number end,
    'addedByName', (select sp.display_name from public.staff_profiles sp where sp.user_id = v_rev.created_by),
    'addedAt', v_rev.created_at,
    'checkedByName', (select sp.display_name from public.staff_profiles sp where sp.user_id = v_rev.approved_by),
    'checkedAt', v_rev.approved_at,
    -- Lead (integration): the person who typed the newest details sees "Typed by you" (contract 8.4).
    'typedByYou', v_rev.id is not null and v_rev.created_by is not distinct from v_uid,
    'waitingPayments', case when v_am then (select count(*) from public.supplier_payment_requests p
                                             where p.supplier_id = v_s.id and p.approval_flow and p.status = 'approved') end,
    'can', jsonb_build_object(
      'add', v_open and coalesce(authz.can_manage_suppliers(v_s.legal_entity_id)
                                 or authz.can_accounts(v_s.legal_entity_id), false),
      'check', v_open and v_state = 'to_check' and v_rev.created_by is distinct from v_uid
               and coalesce(authz.can_verify_suppliers(v_s.legal_entity_id)
                            or authz.can_accounts(v_s.legal_entity_id), false)));
end;
$$;
comment on function public.supplier_bank_card(uuid) is
  'Payment approval (PA): the supplier bank details card. Full account number for Accounts only; last 4 digits for Purchase and the Manager; null for flight-only suppliers and other callers.';

revoke all on function public.supplier_bank_card(uuid) from public, anon, authenticated, service_role;
grant execute on function public.supplier_bank_card(uuid) to authenticated;

commit;
