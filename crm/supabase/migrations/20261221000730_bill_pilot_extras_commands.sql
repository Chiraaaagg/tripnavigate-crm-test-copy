-- TripNavigate CRM - issues batch 6 (bills, implementer B), 15 of 17: pilot
-- check extras, commands.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (frozen 16 December 2026). Ported
-- from branch claude/billing (bc7c8445) file 20261215000530_bill_pilot_extras_commands.sql.
-- File numbers renumbered (BL 01xx -> 2026122100 04xx, 02xx -> 05xx,
-- 03xx -> 06xx, 05xx -> 07xx); branch lines changed against main carry
-- "Billing (<new number>)".
-- Changes against the branch: none (only the comments).
--
-- Branch header (3 December 2026), renumbered:
--
-- TripNavigate CRM - billing (release 2), S4 agent D: pilot list "Official
-- invoices without a CRM bill".
--
-- Plan: implementation/billing-2026-11-19/build-plan.md section 5 (pilot
-- method: every official invoice of the pilot branch has a CRM bill or a
-- reason); owner answers in owner-questions-2026-11-24.md; prototype
-- 72-billing.js (reasons "Train, bus, insurance or miscellaneous", "Deal not
-- in the CRM", "Booked before the pilot", "Other");
-- implementation/declutter-build-2026-12-03/bl-brief.md.
--
-- What changes: two commands, Accounts only, behind the customer documents
-- switch:
--
--   public.bill_pilot_extra_add(p_branch_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
--     p_fields: invoiceRef (1 to 40, letters, digits, '/', ' ', '.', '-'),
--     invoiceDate (2000-01-01 to today in India), totalPaise (required, whole
--     paise >= 0), reasonCode ('other_service' | 'deal_not_in_crm' |
--     'before_pilot' | 'other'), note (1 to 300; required for 'other').
--     One active row per company, number and financial year. A number that is
--     already an official invoice of a Deal (public.deal_tally_invoices,
--     active) is refused (official_invoice_on_deal): it belongs to a bill.
--     The row is synthetic in the test environment and real in the
--     operational one (authz.acct_synthetic), so test rows never mix with
--     real ones.
--     Result: { outcome: 'created', id, rowVersion }.
--
--   public.bill_pilot_extra_withdraw(p_id uuid, p_expected_row_version integer, p_reason text, p_request_id uuid) returns jsonb
--     Withdraws a row typed by mistake (reason 10 to 500); the row stays.
--     Result: { outcome: 'updated', id, status, rowVersion }.
--
-- Who: an active Accounts person of the branch's company (authz.
-- finance_require_accounts: no Purchase, environment gate) who holds no
-- Purchase, Flight or Visa role in that company (authz.refund_pfv). 42501
-- otherwise. Safe retries: finance_command_results. Audit:
-- accounts.bill_pilot.extra_added, accounts.bill_pilot.extra_withdrawn (no
-- amounts, no numbers in details).
--
-- Refusal tokens: 42501 not_authorized; P0002 not_found; 22023 invalid_input
-- (hint = field); 55000 documents_off, wrong_state, environment_unset,
-- not_configured; 23505 official_invoice_on_deal, official_invoice_listed;
-- PT409 version_changed, request_conflict.
--
-- Rollback (forward-only): a NEW migration revoking execute on both commands.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

create function public.bill_pilot_extra_add(p_branch_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_branch public.branches%rowtype;
  v_syn boolean;
  v_payload jsonb := jsonb_build_object('branchId', p_branch_id, 'fields', p_fields);
  v_result jsonb;
  v_ref text;
  v_norm text;
  v_date date;
  v_fy text;
  v_total bigint;
  v_code text;
  v_note text;
  v_row public.bill_pilot_official_extras%rowtype;
  v_constraint text;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  if p_branch_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'branchId';
  end if;
  select * into v_branch from public.branches b where b.id = p_branch_id;
  if v_branch.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  v_syn := authz.acct_synthetic();
  perform authz.finance_require_accounts(v_branch.legal_entity_id, v_syn);
  if authz.refund_pfv(v_branch.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_result := authz.finance_replay(v_branch.legal_entity_id, p_request_id, 'bill_pilot_extra_add', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v_branch.legal_entity_id);
  if v_syn is null then
    raise exception 'environment_unset' using errcode = '55000';
  end if;
  if p_fields is null or jsonb_typeof(p_fields) <> 'object'
     or (p_fields - array['invoiceRef', 'invoiceDate', 'totalPaise', 'reasonCode', 'note']) <> '{}'::jsonb then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;
  v_ref := authz.bill_official_ref_text(p_fields);
  v_date := authz.bill_official_date(p_fields);
  begin
    v_total := authz.finance_paise(p_fields, 'totalPaise', 0);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'totalPaise';
  end;
  if v_total is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'totalPaise';
  end if;
  begin
    v_code := authz.finance_field(p_fields, 'reasonCode');
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reasonCode';
  end;
  if v_code is null or v_code not in ('other_service', 'deal_not_in_crm', 'before_pilot', 'other') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reasonCode';
  end if;
  begin
    v_note := authz.finance_text(authz.finance_field(p_fields, 'note'), 1, 300, false);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'note';
  end;
  if v_code = 'other' and v_note is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'note';
  end if;

  v_norm := authz.sm_number_norm(v_ref);
  v_fy := authz.finance_fiscal_year(v_date);
  perform authz.bill_official_number_lock(v_branch.legal_entity_id, v_norm, v_fy);
  if exists (select 1 from public.deal_tally_invoices g
             where g.legal_entity_id = v_branch.legal_entity_id and g.status = 'active' and g.ref_norm = v_norm and g.fiscal_year = v_fy) then
    raise exception 'official_invoice_on_deal' using errcode = '23505', hint = 'invoiceRef';
  end if;
  begin
    insert into public.bill_pilot_official_extras (legal_entity_id, branch_id, is_synthetic, invoice_ref, invoice_date, total_paise,
      reason_code, note, created_by, request_id)
    values (v_branch.legal_entity_id, v_branch.id, v_syn, v_ref, v_date, v_total, v_code, v_note, (select auth.uid()), p_request_id)
    returning * into v_row;
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'bill_pilot_official_extras_active_ref_key' then
      raise exception 'official_invoice_listed' using errcode = '23505', hint = 'invoiceRef';
    end if;
    raise;
  end;
  perform authz.write_audit('accounts.bill_pilot.extra_added', v_branch.legal_entity_id, v_branch.id, 'bill_pilot_official_extra', v_row.id,
    null, jsonb_build_object('id', v_row.id, 'reasonCode', v_code));
  v_result := jsonb_build_object('outcome', 'created', 'id', v_row.id, 'rowVersion', v_row.row_version);
  return authz.finance_remember(v_branch.legal_entity_id, p_request_id, 'bill_pilot_extra_add', v_payload, v_result);
end;
$$;

create function public.bill_pilot_extra_withdraw(p_id uuid, p_expected_row_version integer, p_reason text, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_row public.bill_pilot_official_extras%rowtype;
  v_payload jsonb := jsonb_build_object('id', p_id, 'expectedRowVersion', p_expected_row_version, 'reason', p_reason);
  v_result jsonb;
  v_reason text;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  if p_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'id';
  end if;
  select * into v_row from public.bill_pilot_official_extras x where x.id = p_id;
  if v_row.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform authz.finance_require_accounts(v_row.legal_entity_id, v_row.is_synthetic);
  if authz.refund_pfv(v_row.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_row from public.bill_pilot_official_extras x where x.id = p_id for update;
  v_result := authz.finance_replay(v_row.legal_entity_id, p_request_id, 'bill_pilot_extra_withdraw', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v_row.legal_entity_id);
  if p_expected_row_version is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'expectedRowVersion';
  end if;
  begin
    v_reason := authz.finance_reason(p_reason);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end;
  if v_row.row_version <> p_expected_row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  if v_row.status <> 'active' then
    raise exception 'wrong_state' using errcode = '55000', hint = 'status';
  end if;
  update public.bill_pilot_official_extras x
  set status = 'withdrawn', withdrawn_by = (select auth.uid()), withdrawn_at = now(), withdraw_reason = v_reason,
      row_version = x.row_version + 1, updated_at = now()
  where x.id = v_row.id
  returning * into v_row;
  perform authz.write_audit('accounts.bill_pilot.extra_withdrawn', v_row.legal_entity_id, v_row.branch_id, 'bill_pilot_official_extra',
    v_row.id, v_reason, jsonb_build_object('id', v_row.id, 'rowVersion', v_row.row_version));
  v_result := jsonb_build_object('outcome', 'updated', 'id', v_row.id, 'status', v_row.status, 'rowVersion', v_row.row_version);
  return authz.finance_remember(v_row.legal_entity_id, p_request_id, 'bill_pilot_extra_withdraw', v_payload, v_result);
end;
$$;

comment on function public.bill_pilot_extra_add(uuid, jsonb, uuid) is
  'Billing S4 pilot: list an official invoice that has no CRM bill, with a reason; Accounts only; behind customer documents.';
comment on function public.bill_pilot_extra_withdraw(uuid, integer, text, uuid) is
  'Billing S4 pilot: withdraw a row of the official-invoices-without-a-bill list, with a reason; Accounts only.';

revoke all on function
  public.bill_pilot_extra_add(uuid, jsonb, uuid),
  public.bill_pilot_extra_withdraw(uuid, integer, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function
  public.bill_pilot_extra_add(uuid, jsonb, uuid),
  public.bill_pilot_extra_withdraw(uuid, integer, text, uuid)
  to authenticated;

commit;
