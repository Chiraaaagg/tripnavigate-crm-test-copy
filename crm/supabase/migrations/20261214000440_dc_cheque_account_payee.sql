-- TripNavigate CRM - declutter DC4 (DB-A): the cheque "Account payee" tick is no longer required.
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-plan.md (DC4) and
-- build-contract.md section 6.3; owner answer of 3 December 2026.
--
-- What changes:
--   1. The customer_receipts check of 20261101000100_accounts_receipts.sql:278-280
--      (unnamed; found by its definition, exactly one must match) is replaced
--      by the named check customer_receipts_cheque_fields: a cheque still needs
--      its MICR code, number and date; account_payee may be true, false or
--      null; every other mode still keeps all four null. The column is kept.
--      Existing rows satisfy the new check (it is weaker for cheques only).
--   2. public.receipt_record: while receipt_one_person is On (the switch of the
--      one-person receipt flow, 20261214000100), a cheque accepts accountPayee
--      absent, null, true or false and stores it as given (null when absent).
--      With the switch Off the old rule stays: a cheque needs accountPayee =
--      true (tests/db/finance-receipts.test.ts:120), stored as true. Every
--      other rule, the lock order (tests/db/finance-race-caps.test.ts:360) and
--      the result are unchanged. receipt_record_from_claim and the DC4
--      one-command record pass accountPayee through unchanged.
--
-- Replaced body (same signature and attributes; changed lines marked
-- "DC (20261214000440)"):
--   public.receipt_record(uuid, jsonb, uuid)  20261119000300_b11_revision.sql:1498
--
-- Refusal tokens: none new (invalid_input for an accountPayee that is not a
-- boolean or null).
-- Rollback (forward-only): switch receipt_one_person Off (the record rule is
-- the old one again); or a NEW migration restoring the body named above. The
-- old check can be restored only after any cheque without account_payee = true
-- is corrected.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. The cheque check
-- ===========================================================================

do $$
declare
  r record;
  v_n integer := 0;
begin
  for r in
    select c.conname, pg_get_constraintdef(c.oid) as def from pg_constraint c
    where c.conrelid = 'public.customer_receipts'::regclass and c.contype = 'c'
  loop
    if r.def like '%account_payee%' and r.def like '%micr_code%' then
      execute format('alter table public.customer_receipts drop constraint %I', r.conname);
      v_n := v_n + 1;
    end if;
  end loop;
  if v_n <> 1 then
    raise exception 'customer_receipts cheque check: expected 1, found %', v_n;
  end if;
end;
$$;

alter table public.customer_receipts
  add constraint customer_receipts_cheque_fields check (case when mode = 'cheque'
    then micr_code is not null and cheque_number is not null and cheque_date is not null
    else micr_code is null and cheque_number is null and cheque_date is null and account_payee is null end);

-- ===========================================================================
-- 2. Record a receipt (body of 20261119000300_b11_revision.sql:1498)
-- ===========================================================================


-- public.receipt_record (replaces 20261119000300_b11_revision.sql:1498).
-- Replaces 20261110000100: version_superseded for a superseded bookingVersionId.
create or replace function public.receipt_record(p_deal_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_entity uuid;
  v_payload jsonb := jsonb_build_object('dealId', p_deal_id, 'fields', p_fields);
  v_result jsonb;
  v_t timestamptz := now();
  v_today date := authz.finance_today();
  v_policy public.finance_policy_versions%rowtype;
  v_mode text;
  v_amount_text text;
  v_amount bigint;
  v_received date;
  v_branch uuid;
  v_collector uuid;
  v_payer text;
  v_pan text;
  v_mobile text;
  v_reference text;
  v_norm text;
  v_micr text;
  v_cheque_no text;
  v_cheque_date date;
  v_payee jsonb;
  v_booking uuid;
  v_corrects uuid;
  v_note text;
  v_orig public.customer_receipts%rowtype;
  v_id uuid := gen_random_uuid();
  v_keys text[] := '{}';
  v_hash bigint;
  v_sum bigint;
  v_fy text;
  v_seq integer;
  v_no text;
  v_dest_version uuid;
  v_dv public.company_destination_versions%rowtype;
  v_dest public.company_destinations%rowtype;
  v_snapshot jsonb;
  v_one boolean := authz.dc_switch_on('receipt_one_person');  -- DC (20261214000440)
begin
  select * into v_deal from public.deals d where d.id = p_deal_id;
  perform authz.finance_require_accounts(v_deal.legal_entity_id, v_deal.is_synthetic);
  v_entity := v_deal.legal_entity_id;
  if p_request_id is null then
    perform authz.finance_invalid();
  end if;
  perform authz.finance_lock_policy(v_entity, false);   -- lock 1
  perform authz.finance_lock_deal(v_deal.id);           -- lock 2
  v_result := authz.finance_replay(v_entity, p_request_id, 'receipt_record', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  -- Stage 0 (20261107000300, kept here): a Deal removed by the Bitrix sync takes
  -- no new receipt (an exact retry of a receipt recorded before the removal
  -- replays above). The KEY SHARE lock waits for an in-flight removal, which
  -- holds FOR UPDATE on the Deal.
  perform 1 from public.deals d where d.id = v_deal.id for key share;
  if exists (select 1 from public.deals d where d.id = v_deal.id and d.removed_at is not null) then
    raise exception 'deal_removed' using errcode = '55000';
  end if;

  if p_fields is null or jsonb_typeof(p_fields) <> 'object'
     or (p_fields - array['mode', 'amountPaise', 'receivedOn', 'branchId', 'collectorUserId', 'payerName', 'payerPan',
                          'payerMobile', 'reference', 'micrCode', 'chequeNumber', 'chequeDate', 'accountPayee',
                          'bookingVersionId', 'correctsReceiptId', 'note', 'destinationVersionId']) <> '{}'::jsonb then
    perform authz.finance_invalid();
  end if;
  v_mode := authz.finance_field(p_fields, 'mode');
  if v_mode is null or v_mode not in ('bank_transfer', 'upi', 'cash', 'cheque') then
    perform authz.finance_invalid();
  end if;
  if not authz.finance_mode_allowed(v_entity, v_mode) then
    raise exception 'mode_not_live' using errcode = '55000';
  end if;

  -- The policy is read once: this version and v_t for every check.
  v_policy := authz.finance_policy_at(v_entity, v_t);
  if v_policy.id is null then
    raise exception 'not_configured' using errcode = '55000';
  end if;

  v_amount_text := authz.finance_field(p_fields, 'amountPaise');
  if v_amount_text is null or v_amount_text !~ '^[1-9][0-9]{0,17}$' then
    perform authz.finance_invalid();
  end if;
  v_amount := v_amount_text::bigint;
  if v_amount > v_policy.receipt_max_paise then
    perform authz.finance_invalid();
  end if;

  v_received := authz.finance_date(authz.finance_field(p_fields, 'receivedOn'));
  if v_received is null or v_received not between v_today - 30 and v_today then
    perform authz.finance_invalid();
  end if;

  v_branch := authz.finance_uuid(authz.finance_field(p_fields, 'branchId'));
  if v_branch is null or not exists (
       select 1 from public.branches b where b.id = v_branch and b.legal_entity_id = v_entity and b.status = 'enabled') then
    perform authz.finance_invalid();
  end if;

  v_collector := authz.finance_uuid(authz.finance_field(p_fields, 'collectorUserId'));
  if v_mode = 'cash' then
    if v_collector is null or not exists (
         select 1 from public.staff_profiles p
         join public.memberships m on m.user_id = p.user_id
         where p.user_id = v_collector and p.status = 'active' and m.status = 'active' and m.legal_entity_id = v_entity) then
      perform authz.finance_invalid();
    end if;
  elsif v_collector is not null then
    perform authz.finance_invalid();
  end if;

  v_payer := authz.finance_text(authz.finance_field(p_fields, 'payerName'), 1, 200, false);
  v_pan := upper(authz.finance_text(authz.finance_field(p_fields, 'payerPan'), 1, 10, false));
  v_mobile := authz.finance_mobile(authz.finance_field(p_fields, 'payerMobile'));
  if v_payer is null or (v_pan is not null and v_pan !~ '^[A-Z]{5}[0-9]{4}[A-Z]$') or (v_pan is null and v_mobile is null) then
    perform authz.finance_invalid();
  end if;

  v_reference := authz.finance_text(authz.finance_field(p_fields, 'reference'), 1, 40, false);
  if v_mode in ('bank_transfer', 'upi') then
    if v_reference is null or v_reference !~ '^[A-Za-z0-9/-]{6,40}$' then
      perform authz.finance_invalid();
    end if;
    v_norm := upper(replace(replace(v_reference, ' ', ''), '-', ''));
  elsif v_reference is not null then
    perform authz.finance_invalid();
  end if;

  v_micr := authz.finance_text(authz.finance_field(p_fields, 'micrCode'), 1, 9, false);
  v_cheque_no := authz.finance_text(authz.finance_field(p_fields, 'chequeNumber'), 1, 6, false);
  v_cheque_date := authz.finance_date(authz.finance_field(p_fields, 'chequeDate'));
  v_payee := p_fields -> 'accountPayee';
  if v_payee is not null and jsonb_typeof(v_payee) = 'null' then
    v_payee := null;
  end if;
  if v_mode = 'cheque' then
    if v_micr is null or v_micr !~ '^[0-9]{9}$' or v_cheque_no is null or v_cheque_no !~ '^[0-9]{6}$'
       or v_cheque_date is null or v_cheque_date not between v_today - 90 and v_today + 90
       -- DC (20261214000440): the "Account payee" tick is optional while receipt_one_person is On.
       or (not v_one and v_payee is distinct from 'true'::jsonb)
       or (v_one and v_payee is not null and jsonb_typeof(v_payee) <> 'boolean') then
      perform authz.finance_invalid();
    end if;
  elsif v_micr is not null or v_cheque_no is not null or v_cheque_date is not null or v_payee is not null then
    perform authz.finance_invalid();
  end if;

  v_booking := authz.finance_uuid(authz.finance_field(p_fields, 'bookingVersionId'));
  -- B1.1 revision: a superseded version is named as such.
  if v_booking is not null and exists (
       select 1 from public.booking_versions v where v.id = v_booking and v.deal_id = v_deal.id and v.status = 'superseded') then
    raise exception 'version_superseded' using errcode = '55000';
  end if;
  if v_booking is not null and not exists (
       select 1 from public.booking_versions v where v.id = v_booking and v.deal_id = v_deal.id and v.status = 'confirmed') then
    perform authz.finance_invalid();
  end if;
  v_corrects := authz.finance_uuid(authz.finance_field(p_fields, 'correctsReceiptId'));
  v_note := authz.finance_text(authz.finance_field(p_fields, 'note'), 1, 500, true);

  -- Lock 3: the receipt being corrected. Its link is set first so the
  -- correction may reuse the genuine reference and the caps exclude it.
  if v_corrects is not null then
    select * into v_orig from public.customer_receipts r where r.id = v_corrects for update;
    if v_orig.id is null or v_orig.deal_id <> v_deal.id or v_orig.mode <> v_mode then
      perform authz.finance_invalid();
    end if;
    if v_orig.corrected_by_receipt_id is not null
       or not ((v_orig.status = 'rejected' and v_orig.rejection_kind = 'data_error')
               or (v_orig.status = 'reversed' and v_orig.reversal_kind = 'data_error')) then
      raise exception 'wrong_state' using errcode = '55000';
    end if;
    update public.customer_receipts r set corrected_by_receipt_id = v_id, updated_at = now() where r.id = v_orig.id;
  end if;

  -- Lock 4 (Stage 2): the company destination of a bank-transfer or UPI
  -- receipt, read under a share lock so retirement or replacement cannot
  -- interleave. A correction selects the current version too; it never
  -- inherits the original receipt's version. A mismatch is refused, never
  -- replaced by another version.
  v_dest_version := authz.finance_uuid(authz.finance_field(p_fields, 'destinationVersionId'));
  if v_mode in ('bank_transfer', 'upi') then
    if v_dest_version is null then
      perform authz.finance_invalid();
    end if;
    select * into v_dv from public.company_destination_versions dv
    where dv.id = v_dest_version and dv.legal_entity_id = v_entity;
    if v_dv.id is not null then
      select * into v_dest from public.company_destinations d where d.id = v_dv.destination_id for share;
    end if;
    if v_dv.id is null or v_dest.retired_at is not null or v_dest.current_version_id is distinct from v_dv.id
       or v_dv.status <> 'approved'
       or v_dest.kind <> (case v_mode when 'bank_transfer' then 'bank' else 'upi' end)
       or v_dest.is_synthetic is distinct from v_deal.is_synthetic then
      raise exception 'destination_changed' using errcode = '55000';
    end if;
    v_snapshot := jsonb_build_object('destinationId', v_dest.id, 'versionId', v_dv.id, 'versionNo', v_dv.version_no,
      'kind', v_dest.kind, 'label', v_dest.label, 'holderName', v_dv.holder_name, 'bankName', v_dv.bank_name,
      'accountNumber', v_dv.account_number, 'ifsc', v_dv.ifsc, 'payeeName', v_dv.payee_name, 'upiId', v_dv.upi_id);
  elsif v_dest_version is not null then
    perform authz.finance_invalid();
  end if;

  -- Lock 5: cash caps (contract 9.2). Counted cash: recorded, verified,
  -- reversed or rejected, except not_received outcomes and receipts
  -- superseded by a correction (a correction can never be not_received, so
  -- the end of a correction chain always counts and the cash counts once).
  if v_mode = 'cash' then
    if v_pan is not null then
      v_keys := v_keys || ('cash-payer|' || v_entity::text || '|pan:' || v_pan || '|' || to_char(v_received, 'YYYY-MM-DD'));
    end if;
    if v_mobile is not null then
      v_keys := v_keys || ('cash-payer|' || v_entity::text || '|mobile:' || v_mobile || '|' || to_char(v_received, 'YYYY-MM-DD'));
    end if;
    v_keys := v_keys || ('cash-trip|' || v_entity::text || '|' || v_deal.id::text);
    for v_hash in select distinct hashtextextended(k, 0) from unnest(v_keys) as k order by 1 loop
      perform pg_advisory_xact_lock(v_hash);
    end loop;

    if v_pan is not null then
      select coalesce(sum(r.amount_paise), 0) into v_sum from public.customer_receipts r
      where r.legal_entity_id = v_entity and r.mode = 'cash' and r.received_on = v_received and r.payer_pan = v_pan
        and r.status in ('recorded', 'verified', 'reversed', 'rejected')
        and not (r.status = 'rejected' and r.rejection_kind = 'not_received')
        and not (r.status = 'reversed' and r.reversal_kind = 'not_received')
        and r.corrected_by_receipt_id is null;
      if v_sum + v_amount > v_policy.cash_payer_day_cap_paise then
        raise exception 'cash_cap_exceeded' using errcode = '55000', detail = 'payer_day';
      end if;
    end if;
    if v_mobile is not null then
      select coalesce(sum(r.amount_paise), 0) into v_sum from public.customer_receipts r
      where r.legal_entity_id = v_entity and r.mode = 'cash' and r.received_on = v_received and r.payer_mobile = v_mobile
        and r.status in ('recorded', 'verified', 'reversed', 'rejected')
        and not (r.status = 'rejected' and r.rejection_kind = 'not_received')
        and not (r.status = 'reversed' and r.reversal_kind = 'not_received')
        and r.corrected_by_receipt_id is null;
      if v_sum + v_amount > v_policy.cash_payer_day_cap_paise then
        raise exception 'cash_cap_exceeded' using errcode = '55000', detail = 'payer_day';
      end if;
    end if;
    select coalesce(sum(r.amount_paise), 0) into v_sum from public.customer_receipts r
    where r.deal_id = v_deal.id and r.mode = 'cash'
      and r.status in ('recorded', 'verified', 'reversed', 'rejected')
      and not (r.status = 'rejected' and r.rejection_kind = 'not_received')
      and not (r.status = 'reversed' and r.reversal_kind = 'not_received')
      and r.corrected_by_receipt_id is null;
    if v_sum + v_amount > v_policy.cash_trip_cap_paise then
      raise exception 'cash_cap_exceeded' using errcode = '55000', detail = 'trip';
    end if;
  end if;

  -- Duplicate references (the unique indexes also refuse concurrent races).
  if v_mode in ('bank_transfer', 'upi') and exists (
       select 1 from public.customer_receipts r
       where r.legal_entity_id = v_entity and r.mode in ('bank_transfer', 'upi') and r.reference_norm = v_norm
         and r.corrected_by_receipt_id is null) then
    raise exception 'duplicate_reference' using errcode = '23505';
  end if;
  if v_mode = 'cheque' and exists (
       select 1 from public.customer_receipts r
       where r.legal_entity_id = v_entity and r.mode = 'cheque' and r.micr_code = v_micr and r.cheque_number = v_cheque_no
         and r.corrected_by_receipt_id is null) then
    raise exception 'duplicate_reference' using errcode = '23505';
  end if;

  -- Lock 6: the receipt counter of the recording date's fiscal year (IST).
  v_fy := authz.finance_fiscal_year(v_today);
  insert into public.finance_receipt_counters (legal_entity_id, fiscal_year) values (v_entity, v_fy) on conflict do nothing;
  update public.finance_receipt_counters c set last_no = c.last_no + 1
  where c.legal_entity_id = v_entity and c.fiscal_year = v_fy
  returning c.last_no into v_seq;
  v_no := 'R-' || v_fy || '-' || lpad(v_seq::text, 6, '0');

  begin
    insert into public.customer_receipts (id, legal_entity_id, deal_id, branch_id, receipt_no, fiscal_year, mode, status,
      amount_paise, received_on, collector_user_id, payer_name, payer_pan, payer_mobile, reference, reference_norm,
      micr_code, cheque_number, cheque_date, account_payee, booking_version_id, corrects_receipt_id, note,
      policy_version_id, request_id, recorded_by, recorded_at, destination_version_id, destination_snapshot)
    values (v_id, v_entity, v_deal.id, v_branch, v_no, v_fy, v_mode, 'recorded',
      v_amount, v_received, v_collector, v_payer, v_pan, v_mobile, v_reference, v_norm,
      v_micr, v_cheque_no, v_cheque_date,
      case when v_mode = 'cheque' then case when v_one then (v_payee)::boolean else true end end,  -- DC (20261214000440)
      v_booking, v_corrects, v_note,
      v_policy.id, p_request_id, (select auth.uid()), v_t, v_dv.id, v_snapshot);
  exception
    when unique_violation then
      raise exception 'duplicate_reference' using errcode = '23505';
    -- Stage 2: the row now carries a destination snapshot; never let a
    -- constraint error echo it ("Failing row contains ...").
    when check_violation or not_null_violation or foreign_key_violation then
      raise exception 'invalid_input' using errcode = '22023';
  end;

  v_result := jsonb_build_object('outcome', 'created', 'id', v_id, 'receiptNo', v_no, 'status', 'recorded');
  perform authz.finance_remember(v_entity, p_request_id, 'receipt_record', v_payload, v_result);
  perform authz.write_audit('finance.receipt_recorded', v_entity, v_branch, 'customer_receipt', v_id, null,
    jsonb_build_object('dealId', v_deal.id, 'receiptNo', v_no, 'mode', v_mode, 'policyVersionNo', v_policy.version_no,
      'correctsReceiptId', v_corrects, 'destinationVersionId', v_dv.id));
  return v_result;
end;
$$;

commit;
