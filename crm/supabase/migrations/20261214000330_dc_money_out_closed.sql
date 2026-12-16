-- TripNavigate CRM - declutter: the old money-out commands close behind the
-- payments_tracking switch (DC3, DB-P).
--
-- Plan: build-contract.md section 6.2, dc3-brief.md (DB-P, 0330), owner
-- answers of 3 December 2026.
--
-- While the switch payments_tracking is On, each command below refuses with
-- one code: feature_off (55000); a caller without a valid session gets
-- not_authorized (42501) first. While the switch is Off each command behaves
-- exactly as before: the only change in each body is one added line right
-- after its top-level "begin":
--     perform authz.dc_money_out_refuse(); -- DC (20261214000330)
-- Everything else is copied byte for byte from the newest body (file:line
-- below); "create function" became "create or replace function". create or
-- replace keeps each function's grants, owner and comment.
--
-- Replaced bodies (newest definition, lines):
--   public.supplier_payment_request_create    20261130000200_supplier_money.sql:947-952
--   public.supplier_payment_request_resubmit  20261130000200_supplier_money.sql:954-966
--   public.supplier_payment_decide            20261206000200_conflict_code_all.sql:7086-7149
--   public.supplier_payment_record            20261206000200_conflict_code_all.sql:7152-7213
--   public.supplier_payment_verify            20261206000200_conflict_code_all.sql:7255-7286
--   public.company_funding_decide             20261206000200_conflict_code_all.sql:2556-2606
--   public.company_funding_mark_recovered     20261206000200_conflict_code_all.sql:2609-2647
--   public.supplier_document_review           20261206000200_conflict_code_all.sql:7026-7083
--   public.flight_direct_payment_save         20261206000200_conflict_code_all.sql:3713-3849
--   public.flight_payment_request_create      20261201000210_flight_money_commands.sql:934-949
--   public.visa_fee_send                      20261204000330_cancellation_flight_visa.sql:703-806
--   public.expense_record_accept              20261119000500_b11_department_forms.sql:1250-1256
--   public.expense_record_return              20261119000500_b11_department_forms.sql:1258-1264
--   public.supplier_verify                    20261206000200_conflict_code_all.sql:7392-7427
--   public.supplier_add_beneficiary           20261005000100_purchase_hotel_procurement.sql:659-711
--   public.flight_supplier_add_beneficiary    20261201000210_flight_money_commands.sql:1601-1654
--   public.supplier_approve_beneficiary       20261206000200_conflict_code_all.sql:6805-6843
--   authz.purchase_has_live_payment           20261130000200_supplier_money.sql:569-577
--     (While the switch is On, old payment requests no longer block a new
--     cost: the function answers false. Off: the same query as before.)
--
-- Left open on purpose:
--   public.supplier_payment_request_cancel stays callable in both states
--     (build-contract.md 6.2; release step 4b cancels open requests with it).
--   Supplier invoice and credit note upload (supplier_document_upload,
--     supplier_money_evidence_begin/finish) stay open: billing reads them.
--   Reads of the old tables stay as they are (history).
--
-- New helper (no grant): authz.dc_money_out_refuse().
--
-- Rollback (forward-only): turn the switch Off (each command behaves as
-- before); a NEW migration re-creating the bodies above without the added line.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helper
-- ===========================================================================

create function authz.dc_money_out_refuse() returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if authz.dc_switch_on('payments_tracking') then
    if not coalesce(authz.session_ok(), false) then
      raise exception 'not_authorized' using errcode = '42501';
    end if;
    raise exception 'feature_off' using errcode = '55000';
  end if;
end;
$$;
comment on function authz.dc_money_out_refuse() is
  'Declutter (DC3): while payments_tracking is On the old money-out commands refuse feature_off (not_authorized without a session); Off: nothing.';
revoke all on function authz.dc_money_out_refuse() from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Replaced bodies (one added line each)
-- ===========================================================================

-- Newest body: 20261130000200_supplier_money.sql:947-952
create or replace function public.supplier_payment_request_create(p_task_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  return authz.sm_payment_create(p_task_id, p_fields, p_request_id, null, 'supplier_payment_request_create');
end;
$$;

-- Newest body: 20261130000200_supplier_money.sql:954-966
create or replace function public.supplier_payment_request_resubmit(p_payment_id uuid, p_fields jsonb, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_task uuid;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  select p.task_id into v_task from public.supplier_payment_requests p where p.id = p_payment_id;
  if v_task is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return authz.sm_payment_create(v_task, p_fields, p_request_id, p_payment_id, 'supplier_payment_request_resubmit');
end;
$$;

-- Newest body: 20261206000200_conflict_code_all.sql:7086-7149
create or replace function public.supplier_payment_decide(
  p_payment_id uuid, p_decision text, p_reason text, p_expected_row_version integer, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.supplier_payment_requests%rowtype;
  v_reason text;
  v_payload jsonb := jsonb_build_object('paymentId', p_payment_id, 'decision', p_decision, 'reason', p_reason,
    'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  v := authz.sm_payment_for_command(p_payment_id, 'decider');
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'supplier_payment_decide', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if p_decision is null or p_decision not in ('approve', 'return') then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- Never the requester, the Deal's owner or its Sales assignee (review F6).
  if v.requested_by = v_uid or authz.finance_deal_conflict(v.deal_id) then
    raise exception 'not_self_approval' using errcode = '42501';
  end if;
  -- Flight build: never the Deal's Flight person for a flight payment.
  if v.flight_batch_id is not null and authz.flight_is_deal_assignee(v.deal_id) then
    raise exception 'not_self_approval' using errcode = '42501';
  end if;
  -- Decisions are final, except that an approved request still on hold
  -- (bank details or company funding) may be returned so it stops blocking.
  if not (v.status = 'pending'
          or (p_decision = 'return' and v.status = 'approved' and authz.sm_hold_reason(v.id) is not null)) then
    raise exception 'already_decided' using errcode = '55000';
  end if;
  if p_expected_row_version is distinct from v.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;

  if p_decision = 'approve' then
    perform authz.sm_payment_still_valid(v.id);
    if v.customer_money_paise > authz.sm_customer_money_available(v.deal_id, v.id) then
      raise exception 'customer_money_short' using errcode = '55000';
    end if;
    update public.supplier_payment_requests p
    set status = 'approved', decided_by = v_uid, decided_at = now(), approved_by = v_uid, approved_at = now(),
        row_version = p.row_version + 1, updated_at = now()
    where p.id = v.id returning * into v;
  else
    v_reason := authz.finance_reason(p_reason);
    update public.supplier_payment_requests p
    set status = 'returned', return_reason = v_reason, decided_by = v_uid, decided_at = now(),
        approved_by = null, approved_at = null,
        row_version = p.row_version + 1, updated_at = now()
    where p.id = v.id returning * into v;
  end if;

  perform authz.write_audit(case when p_decision = 'approve' then 'finance.supplier_payment_approved'
                                 else 'finance.supplier_payment_returned' end,
    v.legal_entity_id, v.branch_id, 'fulfilment_task', v.task_id, null,
    jsonb_build_object('paymentRequestId', v.id, 'refNo', v.ref_no, 'route', v.route));
  v_result := jsonb_build_object('outcome', 'created', 'id', v.id, 'status', v.status, 'rowVersion', v.row_version);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'supplier_payment_decide', v_payload, v_result);
end;
$$;

-- Newest body: 20261206000200_conflict_code_all.sql:7152-7213
create or replace function public.supplier_payment_record(
  p_payment_id uuid, p_paid_on date, p_mode text, p_bank_reference text, p_proof_evidence_id uuid,
  p_expected_row_version integer, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.supplier_payment_requests%rowtype;
  v_funding text;
  v_revision integer;
  v_ref text;
  v_payload jsonb := jsonb_build_object('paymentId', p_payment_id, 'paidOn', p_paid_on, 'mode', p_mode,
    'bankReference', p_bank_reference, 'proofEvidenceId', p_proof_evidence_id,
    'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  v := authz.sm_payment_for_command(p_payment_id, 'accounts');
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'supplier_payment_record', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if v.status <> 'approved' then
    raise exception 'already_decided' using errcode = '55000';
  end if;
  if p_expected_row_version is distinct from v.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  v_ref := authz.finance_text(p_bank_reference, 4, 40, false);
  if p_paid_on is null or p_paid_on not between date '2000-01-01' and authz.finance_today()
     or p_mode is null or p_mode not in ('bank_transfer', 'upi', 'cheque')
     or v_ref is null or v_ref !~ '^[A-Za-z0-9/. -]+$' or p_proof_evidence_id is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  perform authz.sm_payment_still_valid(v.id);
  select r.revision_no into v_revision from public.supplier_beneficiary_revisions r
  where r.supplier_id = v.supplier_id order by r.revision_no desc limit 1;
  if not authz.sm_bank_approved(v.supplier_id) then
    raise exception 'bank_details_on_hold' using errcode = '55000';
  end if;
  select f.status into v_funding from public.company_funding_requests f where f.payment_request_id = v.id for update;
  if v_funding is not null and v_funding not in ('approved', 'recovered') then
    raise exception 'funding_pending' using errcode = '55000';
  end if;
  if not exists (select 1 from public.supplier_money_evidence e
                 where e.id = p_proof_evidence_id and e.payment_request_id = v.id
                   and e.kind = 'payment_proof' and e.status = 'stored') then
    raise exception 'evidence_rejected' using errcode = '22023';
  end if;

  update public.supplier_payment_requests p
  set status = 'paid', paid_on = p_paid_on, payment_mode = p_mode, bank_reference = v_ref,
      payment_proof_evidence_id = p_proof_evidence_id, bank_revision_no = v_revision,
      recorded_by = v_uid, recorded_at = now(), row_version = p.row_version + 1, updated_at = now()
  where p.id = v.id returning * into v;
  -- No bank values or amounts in the audit trail.
  perform authz.write_audit('finance.supplier_payment_recorded', v.legal_entity_id, v.branch_id, 'fulfilment_task',
    v.task_id, null, jsonb_build_object('paymentRequestId', v.id, 'refNo', v.ref_no, 'mode', p_mode,
      'bankRevisionNo', v_revision));
  v_result := jsonb_build_object('outcome', 'created', 'id', v.id, 'status', v.status, 'rowVersion', v.row_version);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'supplier_payment_record', v_payload, v_result);
end;
$$;

-- Newest body: 20261206000200_conflict_code_all.sql:7255-7286
create or replace function public.supplier_payment_verify(p_payment_id uuid, p_expected_row_version integer, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.supplier_payment_requests%rowtype;
  v_payload jsonb := jsonb_build_object('paymentId', p_payment_id, 'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  v := authz.sm_payment_for_command(p_payment_id, 'accounts');
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'supplier_payment_verify', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if v.status <> 'paid' then
    raise exception 'already_decided' using errcode = '55000';
  end if;
  if v.recorded_by = v_uid then
    raise exception 'not_self_verification' using errcode = '42501';
  end if;
  if p_expected_row_version is distinct from v.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  update public.supplier_payment_requests p
  set status = 'verified', verified_by = v_uid, verified_at = now(), row_version = p.row_version + 1, updated_at = now()
  where p.id = v.id returning * into v;
  perform authz.write_audit('finance.supplier_payment_verified', v.legal_entity_id, v.branch_id, 'fulfilment_task',
    v.task_id, null, jsonb_build_object('paymentRequestId', v.id, 'refNo', v.ref_no));
  v_result := jsonb_build_object('outcome', 'created', 'id', v.id, 'status', v.status, 'rowVersion', v.row_version);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'supplier_payment_verify', v_payload, v_result);
end;
$$;

-- Newest body: 20261206000200_conflict_code_all.sql:2556-2606
create or replace function public.company_funding_decide(
  p_funding_id uuid, p_decision text, p_reason text, p_expected_row_version integer, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.company_funding_requests%rowtype;
  v_pay public.supplier_payment_requests%rowtype;
  v_reason text;
  v_payload jsonb := jsonb_build_object('fundingId', p_funding_id, 'decision', p_decision, 'reason', p_reason,
    'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  v := authz.sm_funding_for_command(p_funding_id, 'decider');
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'company_funding_decide', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if p_decision is null or p_decision not in ('approve', 'return') then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  if v.requested_by = v_uid or authz.finance_deal_conflict(v.deal_id) then
    raise exception 'not_self_approval' using errcode = '42501';
  end if;
  select * into v_pay from public.supplier_payment_requests p where p.id = v.payment_request_id;
  if v.status <> 'pending' or v_pay.status in ('returned', 'cancelled') then
    raise exception 'already_decided' using errcode = '55000';
  end if;
  if p_expected_row_version is distinct from v.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  if p_decision = 'approve' then
    update public.company_funding_requests f
    set status = 'approved', decided_by = v_uid, decided_at = now(), row_version = f.row_version + 1, updated_at = now()
    where f.id = v.id returning * into v;
  else
    v_reason := authz.finance_reason(p_reason);
    update public.company_funding_requests f
    set status = 'returned', return_reason = v_reason, decided_by = v_uid, decided_at = now(),
        row_version = f.row_version + 1, updated_at = now()
    where f.id = v.id returning * into v;
  end if;
  -- Funding audits target the funding row: Purchase's task history never shows them.
  perform authz.write_audit(case when p_decision = 'approve' then 'finance.company_funding_approved'
                                 else 'finance.company_funding_returned' end,
    v.legal_entity_id, v.branch_id, 'company_funding_request', v.id, null,
    jsonb_build_object('paymentRequestId', v.payment_request_id, 'route', v.route));
  v_result := jsonb_build_object('outcome', 'created', 'id', v.id, 'status', v.status, 'rowVersion', v.row_version);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'company_funding_decide', v_payload, v_result);
end;
$$;

-- Newest body: 20261206000200_conflict_code_all.sql:2609-2647
create or replace function public.company_funding_mark_recovered(
  p_funding_id uuid, p_note text, p_expected_row_version integer, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.company_funding_requests%rowtype;
  v_pay_status text;
  v_note text;
  v_payload jsonb := jsonb_build_object('fundingId', p_funding_id, 'note', p_note,
    'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  v := authz.sm_funding_for_command(p_funding_id, 'accounts');
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'company_funding_mark_recovered', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if v.status <> 'approved' then
    raise exception 'already_decided' using errcode = '55000';
  end if;
  if p_expected_row_version is distinct from v.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  select p.status into v_pay_status from public.supplier_payment_requests p where p.id = v.payment_request_id;
  if v_pay_status not in ('paid', 'verified') then
    raise exception 'not_ready' using errcode = '55000';
  end if;
  v_note := authz.finance_reason(p_note);
  update public.company_funding_requests f
  set status = 'recovered', recovered_by = v_uid, recovered_at = now(), recovery_note = v_note,
      row_version = f.row_version + 1, updated_at = now()
  where f.id = v.id returning * into v;
  perform authz.write_audit('finance.company_funding_recovered', v.legal_entity_id, v.branch_id,
    'company_funding_request', v.id, null, jsonb_build_object('paymentRequestId', v.payment_request_id));
  v_result := jsonb_build_object('outcome', 'created', 'id', v.id, 'status', v.status, 'rowVersion', v.row_version);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'company_funding_mark_recovered', v_payload, v_result);
end;
$$;

-- Newest body: 20261206000200_conflict_code_all.sql:7026-7083
create or replace function public.supplier_document_review(
  p_document_id uuid, p_decision text, p_reason text, p_expected_row_version integer, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.supplier_documents%rowtype;
  v_synthetic boolean;
  v_reason text;
  v_payload jsonb := jsonb_build_object('documentId', p_document_id, 'decision', p_decision, 'reason', p_reason,
    'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  select * into v from public.supplier_documents s where s.id = p_document_id;
  if v.id is null then
    if coalesce(authz.session_ok(), false) then
      raise exception 'not_found' using errcode = 'P0002';
    end if;
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select d.is_synthetic into v_synthetic from public.deals d where d.id = v.deal_id;
  perform authz.finance_require_accounts(v.legal_entity_id, v_synthetic);
  select * into v from public.supplier_documents s where s.id = p_document_id for update;
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'supplier_document_review', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if p_decision is null or p_decision not in ('accept', 'return') then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  if v.uploaded_by = v_uid then
    raise exception 'not_self_approval' using errcode = '42501';
  end if;
  if v.status <> 'uploaded' then
    raise exception 'already_decided' using errcode = '55000';
  end if;
  if p_expected_row_version is distinct from v.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  if p_decision = 'accept' then
    update public.supplier_documents s
    set status = 'accepted', reviewed_by = v_uid, reviewed_at = now(), row_version = s.row_version + 1, updated_at = now()
    where s.id = v.id returning * into v;
  else
    v_reason := authz.finance_reason(p_reason);
    update public.supplier_documents s
    set status = 'returned', return_reason = v_reason, reviewed_by = v_uid, reviewed_at = now(),
        row_version = s.row_version + 1, updated_at = now()
    where s.id = v.id returning * into v;
  end if;
  perform authz.write_audit(case when p_decision = 'accept' then 'finance.supplier_document_accepted'
                                 else 'finance.supplier_document_returned' end,
    v.legal_entity_id, v.branch_id, 'fulfilment_task', v.task_id, null,
    jsonb_build_object('documentId', v.id, 'kind', v.kind));
  v_result := jsonb_build_object('outcome', 'created', 'id', v.id, 'status', v.status, 'rowVersion', v.row_version);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'supplier_document_review', v_payload, v_result);
end;
$$;

-- Newest body: 20261206000200_conflict_code_all.sql:3713-3849
create or replace function public.flight_direct_payment_save(p_batch_id uuid, p_expected_row_version integer, p_fields jsonb,
  p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_batch public.flight_ticket_batches%rowtype;
  v_task public.fulfilment_tasks%rowtype;
  v_old public.department_cost_entries%rowtype;
  v_entry public.department_cost_entries%rowtype;
  v_mode text;
  v_on date;
  v_ref text;
  v_proof uuid;
  v_payload jsonb := jsonb_build_object('batchId', p_batch_id, 'expectedRowVersion', p_expected_row_version,
    'fields', p_fields);
  v_result jsonb;
  v_outcome text;
  v_due bigint;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  select * into v_batch from public.flight_ticket_batches b where b.id = p_batch_id;
  -- Accounts phase 3 (20261205000770): a removed flight takes no new payment (its assignee hears why).
  if exists (select 1 from public.fulfilment_tasks t where t.id = v_batch.cost_task_id and t.closed_state is not null)
     and authz.flight_owns_task_record(v_batch.cost_task_id) then
    raise exception 'service_removed' using errcode = '55000';
  end if;
  if v_batch.id is null or not authz.flight_owns_task(v_batch.cost_task_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  perform authz.finance_lock_deal(v_batch.deal_id);
  perform authz.flight_lock_group(v_batch.deal_id);
  select * into v_task from public.fulfilment_tasks t where t.id = v_batch.cost_task_id;
  if not authz.flight_owns_task(v_task.id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  perform authz.flight_money_gate(v_batch.deal_id);
  v_result := authz.flight_replay(v_batch.legal_entity_id, p_request_id, 'flight_direct_payment_save', v_payload);
  if v_result is not null then
    return v_result;
  end if;

  if p_fields is null or jsonb_typeof(p_fields) <> 'object'
     or (p_fields - array['paymentMode', 'paidOn', 'reference', 'proofEvidenceId']) <> '{}'::jsonb then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;
  begin
    v_mode := authz.finance_field(p_fields, 'paymentMode');
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'paymentMode';
  end;
  if v_mode is null or v_mode not in ('bank_transfer', 'upi', 'card', 'cash', 'other') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'paymentMode';
  end if;
  begin
    v_on := authz.finance_date(authz.finance_field(p_fields, 'paidOn'));
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'paidOn';
  end;
  if v_on is null or v_on < date '2000-01-01' or v_on > authz.finance_today() then
    raise exception 'invalid_input' using errcode = '22023', hint = 'paidOn';
  end if;
  begin
    v_ref := authz.finance_text(authz.finance_field(p_fields, 'reference'), 1, 120, false);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reference';
  end;
  begin
    v_proof := authz.finance_uuid(authz.finance_field(p_fields, 'proofEvidenceId'));
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'proofEvidenceId';
  end;

  if authz.deal_trip_cancelled(v_batch.deal_id) then
    raise exception 'trip_cancelled' using errcode = '55000';
  end if;
  if exists (select 1 from public.supplier_payment_requests p
             where p.flight_batch_id = v_batch.id and p.status in ('pending', 'approved', 'paid', 'verified')) then
    raise exception 'payment_in_progress' using errcode = '55000';
  end if;
  select * into v_old from public.department_cost_entries c where c.flight_batch_id = v_batch.id for update;
  if v_old.id is not null then
    if v_old.expense_status in ('submitted', 'accepted') then
      raise exception 'cost_locked' using errcode = '55000';
    end if;
    if p_expected_row_version is distinct from v_old.row_version then
      raise exception 'version_changed' using errcode = 'PT409';
    end if;
  end if;
  -- 20261201000250: less what old-form payments linked to the batch already cover.
  v_due := authz.flight_batch_due(v_batch.id);
  if v_due <= 0 then
    raise exception 'not_ready' using errcode = '55000';
  end if;
  if v_proof is null or not exists (
       select 1 from public.department_evidence e
       where e.id = v_proof and e.task_id = v_task.id and e.kind = 'direct_payment_proof' and e.status = 'stored') then
    raise exception 'receipt_required' using errcode = '55000';
  end if;
  -- C1: cumulative per (Deal, supplier), this payment included; exactly INR 50,000 is direct.
  if authz.sm_supplier_running_total(v_batch.deal_id, v_batch.supplier_id) + v_due > 5000000 then
    raise exception 'direct_payment_over_limit' using errcode = '22023';
  end if;

  if v_old.id is null then
    insert into public.department_cost_entries (task_id, deal_id, legal_entity_id, branch_id, department, cost_kind,
      amount_paise, paid_by, payment_mode, paid_on, reference, receipt_evidence_id, expense_status, submitted_by,
      submitted_at, request_id, created_by, supplier_id, flight_batch_id)
    values (v_task.id, v_batch.deal_id, v_batch.legal_entity_id, v_batch.branch_id, 'flight', 'fare',
      v_due, 'company', v_mode, v_on, v_ref, v_proof, 'submitted', v_uid,
      now(), p_request_id, v_uid, v_batch.supplier_id, v_batch.id)
    returning * into v_entry;
    v_outcome := 'created';
  else
    update public.department_cost_entries c
    set amount_paise = v_due, payment_mode = v_mode, paid_on = v_on, reference = v_ref,
        receipt_evidence_id = v_proof, expense_status = 'submitted', submitted_by = v_uid, submitted_at = now(),
        reviewed_by = null, reviewed_at = null, return_reason = null,
        row_version = c.row_version + 1, updated_at = now()
    where c.id = v_old.id
    returning * into v_entry;
    v_outcome := 'updated';
  end if;

  -- The existing cost audits (History, Accounts) plus the flight one; no amounts.
  perform authz.write_audit('department.cost_saved', v_task.legal_entity_id, v_task.branch_id, 'department_cost_entry',
    v_entry.id, null, jsonb_build_object('taskId', v_task.id, 'department', 'flight', 'costKind', 'fare',
      'paidBy', 'company', 'rowVersion', v_entry.row_version));
  perform authz.write_audit('department.cost_submitted', v_task.legal_entity_id, v_task.branch_id, 'department_cost_entry',
    v_entry.id, null, jsonb_build_object('taskId', v_task.id, 'department', 'flight', 'costKind', 'fare',
      'rowVersion', v_entry.row_version));
  perform authz.write_audit('flight.direct_payment_recorded', v_task.legal_entity_id, v_task.branch_id, 'fulfilment_task',
    v_task.id, null, jsonb_build_object('dealId', v_batch.deal_id, 'batchId', v_batch.id, 'entryId', v_entry.id));
  v_result := jsonb_build_object('outcome', v_outcome, 'batchId', v_batch.id, 'entryId', v_entry.id,
    'rowVersion', v_entry.row_version, 'expenseStatus', v_entry.expense_status);
  return authz.flight_remember(v_batch.legal_entity_id, p_request_id, 'flight_direct_payment_save', v_payload, v_result);
end;
$$;

-- Newest body: 20261201000210_flight_money_commands.sql:934-949
create or replace function public.flight_payment_request_create(p_batch_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_task uuid;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  select b.cost_task_id into v_task from public.flight_ticket_batches b where b.id = p_batch_id;
  if v_task is null or not authz.flight_owns_task(v_task) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;
  return authz.sm_payment_create(v_task, p_fields || jsonb_build_object('batchId', p_batch_id::text), p_request_id, null,
    'flight_payment_request_create');
end;
$$;

-- Newest body: 20261204000330_cancellation_flight_visa.sql:703-806
create or replace function public.visa_fee_send(p_entry_id uuid, p_expected_row_version integer, p_fields jsonb, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_entry public.department_cost_entries%rowtype;
  v_task public.fulfilment_tasks%rowtype;
  v_command text := 'visa_fee_send';
  v_payload jsonb := jsonb_build_object('entryId', p_entry_id, 'expectedRowVersion', p_expected_row_version, 'fields', p_fields);
  v_result jsonb;
  v_bad text[] := '{}';
  v_amount bigint;
  v_receipt uuid;
  v_remark text;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_entry from public.department_cost_entries c where c.id = p_entry_id;
  if v_entry.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform authz.refuse_removed_deal(v_entry.deal_id);
  -- Lock order: deal head, task, entry (as Accounts review).
  perform authz.finance_lock_deal(v_entry.deal_id);
  select * into v_task from public.fulfilment_tasks t where t.id = v_entry.task_id for update;
  select * into v_entry from public.department_cost_entries c where c.id = p_entry_id for update;
  v_result := authz.visa_replay(v_entry.legal_entity_id, p_request_id, v_command, v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if v_entry.department <> 'visa' then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- 20261202000140: also after the task completed (money follows separately).
  if not authz.visa_can_manage_fees(v_task.id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
-- Accounts phase 2 (20261204000330, LD12): no fee sent after the cancellation is approved.
  if authz.deal_cancellation_approved(v_entry.deal_id) then
    raise exception 'trip_cancelled' using errcode = '55000';
  end if;
  perform authz.require_row_version(p_expected_row_version, v_entry.row_version);
  if v_entry.expense_status in ('submitted', 'accepted') then
    raise exception 'cost_locked' using errcode = '55000';
  end if;
  if v_entry.paid_by <> 'company' or v_entry.expense_status is null or v_entry.expense_status not in ('draft', 'returned') then
    raise exception 'wrong_state' using errcode = '55000';
  end if;
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;
  v_bad := authz.b11_unknown_keys(p_fields, array['amountPaise', 'receiptEvidenceId', 'remark']);
  v_amount := v_entry.amount_paise;
  if p_fields ? 'amountPaise' then
    if jsonb_typeof(p_fields -> 'amountPaise') in ('string', 'number') and (p_fields ->> 'amountPaise') ~ '^[1-9][0-9]{0,14}$' then
      v_amount := (p_fields ->> 'amountPaise')::bigint;
    else
      v_bad := v_bad || 'amountPaise'::text;
    end if;
  end if;
  v_receipt := v_entry.receipt_evidence_id;
  if coalesce(jsonb_typeof(p_fields -> 'receiptEvidenceId'), 'null') <> 'null' then
    if jsonb_typeof(p_fields -> 'receiptEvidenceId') <> 'string'
       or (p_fields ->> 'receiptEvidenceId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or not exists (select 1 from public.department_evidence e
                      where e.id = (p_fields ->> 'receiptEvidenceId')::uuid and e.task_id = v_task.id
                        and e.kind = 'fee_receipt' and e.status = 'stored') then
      v_bad := v_bad || 'receiptEvidenceId'::text;
    else
      v_receipt := (p_fields ->> 'receiptEvidenceId')::uuid;
    end if;
  end if;
  if not authz.sf_text_ok(p_fields -> 'remark', 300, false) then
    v_bad := v_bad || 'remark'::text;
  end if;
  v_remark := authz.b11_text(p_fields -> 'remark');
  if cardinality(v_bad) > 0 then
    raise exception 'invalid_input' using errcode = '22023', hint = array_to_string(v_bad, ',');
  end if;
  if v_receipt is null or not exists (select 1 from public.department_evidence e
                                      where e.id = v_receipt and e.task_id = v_task.id and e.kind = 'fee_receipt'
                                        and e.status = 'stored') then
    raise exception 'receipt_required' using errcode = '55000';
  end if;
  update public.department_cost_entries c
  set amount_paise = v_amount, receipt_evidence_id = v_receipt, expense_status = 'submitted',
      submitted_by = (select auth.uid()), submitted_at = now(), reviewed_by = null, reviewed_at = null, return_reason = null,
      row_version = c.row_version + 1, updated_at = now()
  where c.id = v_entry.id
  returning * into v_entry;
  perform authz.write_audit('department.cost_saved', v_task.legal_entity_id, v_task.branch_id, 'department_cost_entry',
    v_entry.id, null, jsonb_build_object('taskId', v_task.id, 'department', 'visa', 'costKind', v_entry.cost_kind,
      'paidBy', v_entry.paid_by, 'rowVersion', v_entry.row_version));
  perform authz.write_audit('department.cost_submitted', v_task.legal_entity_id, v_task.branch_id, 'department_cost_entry',
    v_entry.id, null, jsonb_build_object('taskId', v_task.id, 'department', 'visa', 'costKind', v_entry.cost_kind,
      'rowVersion', v_entry.row_version));
  perform authz.write_audit('visa.fee_sent', v_task.legal_entity_id, v_task.branch_id, 'department_cost_entry', v_entry.id,
    v_remark, jsonb_build_object('taskId', v_task.id, 'entryId', v_entry.id, 'applicationId', v_entry.application_id,
      'costKind', v_entry.cost_kind, 'seq', (select a.traveller_seq from public.visa_applications a where a.id = v_entry.application_id)));
  v_result := jsonb_build_object('outcome', 'updated', 'entryId', v_entry.id, 'rowVersion', v_entry.row_version,
    'expenseStatus', v_entry.expense_status, 'taskCompleted', false);
  return authz.visa_remember(v_entry.legal_entity_id, p_request_id, v_command, v_payload, v_result);
end;
$$;

-- Newest body: 20261119000500_b11_department_forms.sql:1250-1256
create or replace function public.expense_record_accept(p_entry_id uuid, p_expected_row_version integer, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  return authz.finance_expense_review(p_entry_id, p_expected_row_version, null, p_request_id, true);
end;
$$;

-- Newest body: 20261119000500_b11_department_forms.sql:1258-1264
create or replace function public.expense_record_return(p_entry_id uuid, p_expected_row_version integer, p_reason text, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  return authz.finance_expense_review(p_entry_id, p_expected_row_version, p_reason, p_request_id, false);
end;
$$;

-- Newest body: 20261206000200_conflict_code_all.sql:7392-7427
create or replace function public.supplier_verify(p_supplier_id uuid, p_expected_row_version integer) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_s public.suppliers%rowtype;
  v_uid uuid := (select auth.uid());
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  select * into v_s from public.suppliers s where s.id = p_supplier_id for update;
  if v_s.id is null or not authz.can_verify_suppliers(v_s.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if authz.deployment_environment() = 'unset' then
    raise exception 'environment_unset' using errcode = '55000';
  end if;
  if v_s.verification_status = 'verified' then
    return jsonb_build_object('supplierId', v_s.id, 'rowVersion', v_s.row_version, 'outcome', 'existing');
  end if;
  if p_expected_row_version is distinct from v_s.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  -- Separation of duties: the person who created the supplier or last entered the
  -- details does not verify them (review L2).
  if v_s.updated_by = v_uid or v_s.created_by = v_uid then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_s.status <> 'active' then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  update public.suppliers s
  set verification_status = 'verified', verified_by = v_uid, verified_at = now(), row_version = s.row_version + 1
  where s.id = v_s.id
  returning * into v_s;
  perform authz.write_audit('supplier.verified', v_s.legal_entity_id, null, 'supplier', v_s.id, null,
    jsonb_build_object('rowVersion', v_s.row_version));
  return jsonb_build_object('supplierId', v_s.id, 'rowVersion', v_s.row_version, 'outcome', 'created');
end;
$$;

-- Newest body: 20261005000100_purchase_hotel_procurement.sql:659-711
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
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  select * into v_s from public.suppliers s where s.id = p_supplier_id for update;
  if v_s.id is null or not authz.can_manage_suppliers(v_s.legal_entity_id) then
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

-- Newest body: 20261201000210_flight_money_commands.sql:1601-1654
create or replace function public.flight_supplier_add_beneficiary(p_supplier_id uuid, p_request_id uuid, p_fields jsonb)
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
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  select * into v_s from public.suppliers s where s.id = p_supplier_id for update;
  if v_s.id is null or not coalesce(authz.session_ok(), false)
     or not authz.holds_active_role('flight', v_s.legal_entity_id) or v_s.service_types <> array['flight'] then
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

-- Newest body: 20261206000200_conflict_code_all.sql:6805-6843
create or replace function public.supplier_approve_beneficiary(p_supplier_id uuid, p_revision_no integer) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_s public.suppliers%rowtype;
  v_r public.supplier_beneficiary_revisions%rowtype;
  v_uid uuid := (select auth.uid());
  v_latest integer;
begin
  perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  select * into v_s from public.suppliers s where s.id = p_supplier_id for update;
  if v_s.id is null or not authz.can_verify_suppliers(v_s.legal_entity_id) then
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

-- Newest body: 20261130000200_supplier_money.sql:569-577. While the switch is
-- On old payment requests no longer block a new cost (the Payments made
-- tracking never locks the final rate).
create or replace function authz.purchase_has_live_payment(p_task uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select not authz.dc_switch_on('payments_tracking') and exists (
    select 1 from public.supplier_payment_requests p
    where p.task_id = p_task and p.status in ('pending', 'approved', 'paid', 'verified')
      and p.cost_version_no = (select c.version_no from public.purchase_cost_versions c
                               where c.task_id = p_task and c.stage = 'proposed'
                               order by c.version_no desc limit 1))
$$;

commit;
