-- TripNavigate CRM - payment approval (PA), migration 4 of 7: Accounts pays.
--
-- Contract: docs/implementation/crm-issues-2026-12-12/contract-batch3-payments.md
-- sections 3 and 6.4 (owner answer 3: Accounts' record finishes the payment,
-- amount = the approved amount, bank reference 4 to 120, proof file optional).
--
-- New (security definer, empty search_path):
--   authz.pa_pay_one(p_payment_id uuid, p_expected_row_version integer, p_fields jsonb,
--                    p_made_request_id uuid, p_bulk boolean) returns jsonb          (no grant)
--   public.supplier_payment_request_pay(p_payment_id uuid, p_expected_row_version integer,
--                                       p_fields jsonb, p_request_id uuid) returns jsonb
--     -> { outcome: created | existing, id, refNo, status, rowVersion, paymentMadeId }
--   public.supplier_payment_requests_pay_bulk(p_rows jsonb, p_request_id uuid) returns jsonb
--     -> { outcome, count, payments: [{ id, refNo, rowVersion, paymentMadeId }] }
--   public.supplier_payment_request_proof_begin(p_payment_id uuid, p_file_name text, p_mime text,
--                                               p_size_bytes integer, p_sha256 text, p_request_id uuid) returns jsonb
--     -> { outcome, evidenceId, objectPath }; copy of supplier_payment_made_proof_begin
--        (20261214000310_dc_payments_made_commands.sql:318-386) for Accounts and a request.
--        The upload is finished with the existing supplier_payment_made_proof_finish.
-- Re-created:
--   public.supplier_payment_made_void from 20261214000310_dc_payments_made_commands.sql:265-310
--     (newest body at build time; changed lines marked "PA (20261218000310)"):
--     a request-linked payment is voided by Accounts only, in every switch
--     state, and its request goes back to approved so it can be paid again.
--
-- Fields of a payment: paidOn (YYYY-MM-DD, 2000-01-01 to the India date
-- today), paymentMode (bank_transfer, upi, cheque), reference (4 to 120, no
-- control characters), proofEvidenceId (optional: a stored proof Accounts
-- uploaded for this request, not used by another payment), amountPaise
-- (optional; must equal the approved amount). Payment facts are kept on the
-- supplier_payments_made row, never copied onto the request.
--
-- Lock order: finance_deal_heads (authz.finance_lock_deal) -> request -> proof
-- file -> payment made. Bulk rows are paid in (deal_id, payment id) order, so
-- two bulk calls lock in the same order.
--
-- Refusal tokens: 42501 not_authorized | P0002 not_found | 22023 invalid_input,
-- date_invalid, reference_required, amount_mismatch, evidence_rejected, proof_used,
-- too_many_rows | 55000 already_decided, bank_details_on_hold, trip_cancelled,
-- environment_unset, not_configured, already_voided | PT409 version_changed,
-- duplicate_request. Bulk: the row's token with hint 'row:<n>' (n from 1, as
-- sent; an inner field hint is appended: 'row:3:reference') and detail = the
-- request's reference number when known.
-- Audit (same transaction, no amount, no bank value, no reference text):
-- finance.supplier_payment_paid per request; finance.supplier_payments_bulk_recorded
-- per bulk call; supplier.payment_made_proof_started; supplier.payment_made_voided
-- and finance.supplier_payment_reopened on a void.
--
-- Rollback (forward-only): a NEW migration revoking execute on the new commands.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Pay one approved request (shared by single and bulk)
-- ===========================================================================

create function authz.pa_pay_one(p_payment_id uuid, p_expected_row_version integer, p_fields jsonb,
  p_made_request_id uuid, p_bulk boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.supplier_payment_requests%rowtype;
  v_text text;
  v_paid_on date;
  v_mode text;
  v_reference text;
  v_proof public.supplier_payment_made_evidence%rowtype;
  v_revision integer;
  v_made uuid := gen_random_uuid();
begin
  -- 1. Accounts of the company (finance gate); locks the Deal's money scope, then the request.
  v := authz.sm_payment_for_command(p_payment_id, 'accounts');
  -- 2. Only approval-flow requests are paid here.
  if not v.approval_flow then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- 3. State and version.
  if v.status <> 'approved' then
    raise exception 'already_decided' using errcode = '55000';
  end if;
  if p_expected_row_version is distinct from v.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;

  -- 4. Fields.
  if p_fields is null or jsonb_typeof(p_fields) <> 'object'
     or (p_fields - array['paidOn', 'paymentMode', 'reference', 'proofEvidenceId', 'amountPaise']) <> '{}'::jsonb then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;
  v_text := btrim(coalesce(p_fields ->> 'paidOn', ''));
  if jsonb_typeof(p_fields -> 'paidOn') is distinct from 'string' or v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'date_invalid' using errcode = '22023', hint = 'paidOn';
  end if;
  begin
    v_paid_on := v_text::date;
  exception when invalid_datetime_format or datetime_field_overflow then
    raise exception 'date_invalid' using errcode = '22023', hint = 'paidOn';
  end;
  if to_char(v_paid_on, 'YYYY-MM-DD') <> v_text or v_paid_on < date '2000-01-01' or v_paid_on > authz.finance_today() then
    raise exception 'date_invalid' using errcode = '22023', hint = 'paidOn';
  end if;
  v_mode := case when jsonb_typeof(p_fields -> 'paymentMode') = 'string' then p_fields ->> 'paymentMode' end;
  if v_mode is null or v_mode not in ('bank_transfer', 'upi', 'cheque') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'paymentMode';
  end if;
  v_reference := case when jsonb_typeof(p_fields -> 'reference') = 'string' then btrim(p_fields ->> 'reference') end;
  if v_reference is null or char_length(v_reference) not between 4 and 120 or v_reference ~ '[[:cntrl:]]' then
    raise exception 'reference_required' using errcode = '22023', hint = 'reference';
  end if;
  if p_fields ? 'amountPaise' and jsonb_typeof(p_fields -> 'amountPaise') <> 'null' then
    v_text := p_fields ->> 'amountPaise';
    if jsonb_typeof(p_fields -> 'amountPaise') not in ('string', 'number') or v_text !~ '^[0-9]{1,18}$' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'amountPaise';
    end if;
    if v_text::numeric <> v.amount_paise then
      raise exception 'amount_mismatch' using errcode = '22023', hint = 'amountPaise';
    end if;
  end if;

  -- 5. The request is still valid (trip not cancelled, same final rate, go-ahead).
  perform authz.sm_payment_still_valid(v.id);
  -- 6. The supplier's newest bank details are checked.
  if not authz.sm_bank_approved(v.supplier_id) then
    raise exception 'bank_details_on_hold' using errcode = '55000';
  end if;
  -- 7. Proof file (optional): stored, uploaded for this request, not used by another payment.
  v_text := case when jsonb_typeof(p_fields -> 'proofEvidenceId') = 'string'
                 then nullif(btrim(p_fields ->> 'proofEvidenceId'), '') end;
  if p_fields ? 'proofEvidenceId' and jsonb_typeof(p_fields -> 'proofEvidenceId') not in ('string', 'null') then
    raise exception 'evidence_rejected' using errcode = '22023', hint = 'proofEvidenceId';
  end if;
  if v_text is not null then
    if v_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'evidence_rejected' using errcode = '22023', hint = 'proofEvidenceId';
    end if;
    select * into v_proof from public.supplier_payment_made_evidence e
    where e.id = v_text::uuid and e.payment_request_id = v.id
    for update;
    if v_proof.id is null or v_proof.status <> 'stored' then
      raise exception 'evidence_rejected' using errcode = '22023', hint = 'proofEvidenceId';
    end if;
    -- A proof file stays with the payment it was recorded with, also once that payment is cancelled:
    -- paying again needs a fresh upload (review fix: its own token, so the screen says so).
    if exists (select 1 from public.supplier_payments_made m where m.proof_evidence_id = v_proof.id) then
      raise exception 'proof_used' using errcode = '22023', hint = 'proofEvidenceId';
    end if;
  end if;

  -- 8. The payment made (the one record of money that left).
  select max(r.revision_no) into v_revision from public.supplier_beneficiary_revisions r where r.supplier_id = v.supplier_id;
  insert into public.supplier_payments_made (id, legal_entity_id, branch_id, deal_id, task_id, department, supplier_id,
    amount_paise, paid_on, payment_mode, reference, proof_evidence_id, recorded_by, request_id, payment_request_id)
  values (v_made, v.legal_entity_id, v.branch_id, v.deal_id, v.task_id, 'purchase', v.supplier_id,
    v.amount_paise, v_paid_on, v_mode, v_reference, v_proof.id, v_uid, p_made_request_id, v.id);

  -- 9. The request reads paid; the payment facts stay on the payment made.
  update public.supplier_payment_requests p
  set status = 'paid', recorded_by = v_uid, recorded_at = now(), bank_revision_no = v_revision,
      row_version = p.row_version + 1, updated_at = now()
  where p.id = v.id returning * into v;

  -- 10. Audit: no amount, no bank value, no reference text.
  perform authz.write_audit('finance.supplier_payment_paid', v.legal_entity_id, v.branch_id, 'fulfilment_task', v.task_id, null,
    jsonb_build_object('paymentRequestId', v.id, 'refNo', v.ref_no, 'paymentMadeId', v_made, 'paymentMode', v_mode,
      'bankRevisionNo', v_revision, 'proofFile', v_proof.id is not null, 'bulk', coalesce(p_bulk, false)));
  return jsonb_build_object('id', v.id, 'refNo', v.ref_no, 'status', 'paid', 'rowVersion', v.row_version,
    'paymentMadeId', v_made);
end;
$$;
comment on function authz.pa_pay_one(uuid, integer, jsonb, uuid, boolean) is
  'Payment approval (PA): Accounts records the payment of one approved approval-flow request (one supplier_payments_made row; the request reads paid). The caller has replayed already.';

-- ===========================================================================
-- 2. Single and bulk pay
-- ===========================================================================

create function public.supplier_payment_request_pay(p_payment_id uuid, p_expected_row_version integer, p_fields jsonb,
  p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.supplier_payment_requests%rowtype;
  v_payload jsonb := jsonb_build_object('paymentId', p_payment_id, 'expectedRowVersion', p_expected_row_version,
    'fields', p_fields);
  v_result jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Authorize and lock first, so a repeat sent at the same time waits and then replays.
  v := authz.sm_payment_for_command(p_payment_id, 'accounts');
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'supplier_payment_request_pay', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  v_result := jsonb_build_object('outcome', 'created')
    || authz.pa_pay_one(p_payment_id, p_expected_row_version, p_fields, p_request_id, false);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'supplier_payment_request_pay', v_payload, v_result);
end;
$$;
comment on function public.supplier_payment_request_pay(uuid, integer, jsonb, uuid) is
  'Payment approval (PA): Accounts records that an approved supplier payment request was paid (date, mode, bank reference, optional proof). The amount is the approved amount.';

create function public.supplier_payment_requests_pay_bulk(p_rows jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_payload jsonb := jsonb_build_object('rows', p_rows);
  v_result jsonb;
  v_count integer;
  v_entity uuid;
  v_synthetic boolean;
  v_row record;
  v_one jsonb;
  v_out jsonb := '{}'::jsonb;
  v_payments jsonb := '[]'::jsonb;
  v_state text;
  v_message text;
  v_hint text;
  v_ref text;
  i integer;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null or p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  v_count := jsonb_array_length(p_rows);
  if v_count = 0 then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  if v_count > 50 then
    raise exception 'too_many_rows' using errcode = '22023';
  end if;
  -- Shape of every row: an object with a payment id and an expected row version.
  for i in 0 .. v_count - 1 loop
    if jsonb_typeof(p_rows -> i) <> 'object'
       or jsonb_typeof(p_rows -> i -> 'paymentId') is distinct from 'string'
       or (p_rows -> i ->> 'paymentId') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or jsonb_typeof(p_rows -> i -> 'expectedRowVersion') is distinct from 'number'
       or (p_rows -> i ->> 'expectedRowVersion') !~ '^[0-9]{1,9}$' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'row:' || (i + 1)::text;
    end if;
  end loop;
  -- No repeated request.
  if (select count(distinct lower(e ->> 'paymentId')) from jsonb_array_elements(p_rows) e) <> v_count then
    raise exception 'invalid_input' using errcode = '22023', hint = 'rows';
  end if;
  -- Every request known, all of one company.
  for v_row in
    select x.ord, p.id, p.legal_entity_id
    from jsonb_array_elements(p_rows) with ordinality x(e, ord)
    left join public.supplier_payment_requests p on p.id = (x.e ->> 'paymentId')::uuid
    order by x.ord
  loop
    if v_row.id is null then
      raise exception 'not_found' using errcode = 'P0002', hint = 'row:' || v_row.ord::text;
    end if;
    if v_entity is null then
      v_entity := v_row.legal_entity_id;
    elsif v_entity <> v_row.legal_entity_id then
      raise exception 'invalid_input' using errcode = '22023', hint = 'rows';
    end if;
  end loop;
  -- Accounts of that company before anything is replayed.
  select d.is_synthetic into v_synthetic from public.supplier_payment_requests p join public.deals d on d.id = p.deal_id
  where p.id = (p_rows -> 0 ->> 'paymentId')::uuid;
  perform authz.finance_require_accounts(v_entity, v_synthetic);
  v_result := authz.sm_replay(v_entity, p_request_id, 'supplier_payment_requests_pay_bulk', v_payload);
  if v_result is not null then
    return v_result;
  end if;

  -- Pay in (deal, payment id) order so concurrent calls lock alike.
  for v_row in
    select x.ord, x.e, p.id, p.ref_no
    from jsonb_array_elements(p_rows) with ordinality x(e, ord)
    join public.supplier_payment_requests p on p.id = (x.e ->> 'paymentId')::uuid
    order by p.deal_id, p.id
  loop
    begin
      v_one := authz.pa_pay_one(v_row.id, (v_row.e ->> 'expectedRowVersion')::integer,
        v_row.e - array['paymentId', 'expectedRowVersion'],
        md5(p_request_id::text || ':' || (v_row.e ->> 'paymentId'))::uuid, true);
    exception when others then
      get stacked diagnostics v_state = returned_sqlstate, v_message = message_text, v_hint = pg_exception_hint;
      select p.ref_no into v_ref from public.supplier_payment_requests p where p.id = v_row.id;
      raise exception '%', v_message using errcode = v_state,
        hint = 'row:' || v_row.ord::text || coalesce(':' || nullif(v_hint, ''), ''),
        detail = coalesce(v_ref, '');
    end;
    v_out := v_out || jsonb_build_object(v_row.ord::text,
      jsonb_build_object('id', v_one -> 'id', 'refNo', v_one -> 'refNo', 'rowVersion', v_one -> 'rowVersion',
        'paymentMadeId', v_one -> 'paymentMadeId'));
  end loop;
  for i in 1 .. v_count loop
    v_payments := v_payments || jsonb_build_array(v_out -> i::text);
  end loop;

  perform authz.write_audit('finance.supplier_payments_bulk_recorded', v_entity, null, 'legal_entity', v_entity, null,
    jsonb_build_object('count', v_count, 'batchRequestId', p_request_id));
  v_result := jsonb_build_object('outcome', 'created', 'count', v_count, 'payments', v_payments);
  return authz.sm_remember(v_entity, p_request_id, 'supplier_payment_requests_pay_bulk', v_payload, v_result);
end;
$$;
comment on function public.supplier_payment_requests_pay_bulk(jsonb, uuid) is
  'Payment approval (PA): Accounts records 1 to 50 approved supplier payment requests of one company in one action, all or nothing. A refusal names its row (hint row:<n>).';

-- ===========================================================================
-- 3. Proof upload for a request (copy of supplier_payment_made_proof_begin,
--    20261214000310_dc_payments_made_commands.sql:318-386)
-- ===========================================================================

create function public.supplier_payment_request_proof_begin(
  p_payment_id uuid, p_file_name text, p_mime text, p_size_bytes integer, p_sha256 text, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.supplier_payment_requests%rowtype;
  v_id uuid := gen_random_uuid();
  v_path text;
  v_name text := btrim(coalesce(p_file_name, ''));
  v_sha text := lower(coalesce(p_sha256, ''));
  v_payload jsonb := jsonb_build_object('paymentId', p_payment_id, 'fileName', p_file_name, 'mime', p_mime,
    'sizeBytes', p_size_bytes, 'sha256', p_sha256);
  v_result jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Accounts of the request's company (finance gate); locks Deal then request.
  v := authz.sm_payment_for_command(p_payment_id, 'accounts');
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'supplier_payment_request_proof_begin', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if not v.approval_flow or v.status <> 'approved' then
    raise exception 'already_decided' using errcode = '55000';
  end if;
  if p_mime is null or p_mime not in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
     or p_size_bytes is null or p_size_bytes not between 1 and 4194304
     or v_sha !~ '^[0-9a-f]{64}$'
     or length(v_name) not between 1 and 120 or v_name !~ '^[A-Za-z0-9._ -]+$' then
    raise exception 'evidence_rejected' using errcode = '22023';
  end if;
  if (select count(*) from public.supplier_payment_made_evidence e
      where e.task_id = v.task_id and e.status <> 'removed') >= 100 then
    raise exception 'evidence_rejected' using errcode = '22023';
  end if;

  v_path := v.legal_entity_id::text || '/' || v.task_id::text || '/payment-made/' || v_id::text;
  begin
    insert into public.supplier_payment_made_evidence (id, legal_entity_id, branch_id, deal_id, task_id, department, object_path,
      file_name, mime, size_bytes, sha256, uploaded_by, request_id, payment_request_id)
    values (v_id, v.legal_entity_id, v.branch_id, v.deal_id, v.task_id, 'purchase', v_path,
      v_name, p_mime, p_size_bytes, v_sha, v_uid, p_request_id, v.id);
  exception when unique_violation then
    v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'supplier_payment_request_proof_begin', v_payload);
    if v_result is not null then
      return v_result;
    end if;
    raise exception 'duplicate_request' using errcode = 'PT409';
  end;

  perform authz.write_audit('supplier.payment_made_proof_started', v.legal_entity_id, v.branch_id,
    'fulfilment_task', v.task_id, null,
    jsonb_build_object('evidenceId', v_id, 'department', 'purchase', 'mime', p_mime, 'sizeBytes', p_size_bytes,
      'paymentRequestId', v.id));
  v_result := jsonb_build_object('outcome', 'created', 'evidenceId', v_id, 'objectPath', v_path);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'supplier_payment_request_proof_begin', v_payload, v_result);
end;
$$;
comment on function public.supplier_payment_request_proof_begin(uuid, text, text, integer, text, uuid) is
  'Payment approval (PA): Accounts starts a proof-of-payment upload for an approved request (bucket supplier-money). Finished with supplier_payment_made_proof_finish.';

-- ===========================================================================
-- 4. Void (from 20261214000310_dc_payments_made_commands.sql:265-310)
-- ===========================================================================

create or replace function public.supplier_payment_made_void(p_id uuid, p_expected_row_version integer, p_reason text, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.supplier_payments_made%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_payload jsonb := jsonb_build_object('id', p_id, 'expectedRowVersion', p_expected_row_version, 'reason', p_reason);
  v_result jsonb;
  v_linked uuid;  -- PA (20261218000310)
  v_req public.supplier_payment_requests%rowtype;  -- PA (20261218000310)
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- PA (20261218000310): a payment Accounts recorded for a request: Accounts only, in every switch state.
  select m.payment_request_id into v_linked from public.supplier_payments_made m where m.id = p_id;  -- PA (20261218000310)
  if v_linked is not null then  -- PA (20261218000310)
    select * into v from public.supplier_payments_made m where m.id = p_id;  -- PA (20261218000310)
    if not authz.sm_accounts_sees(v.legal_entity_id, (select d.is_synthetic from public.deals d where d.id = v.deal_id)) then  -- PA (20261218000310)
      raise exception 'not_authorized' using errcode = '42501';  -- PA (20261218000310)
    end if;  -- PA (20261218000310)
    perform authz.finance_lock_deal(v.deal_id);  -- PA (20261218000310)
    select * into v_req from public.supplier_payment_requests p where p.id = v_linked for update;  -- PA (20261218000310)
    select * into v from public.supplier_payments_made m where m.id = p_id for update;  -- PA (20261218000310)
  else  -- PA (20261218000310)
  select * into v from public.supplier_payments_made m where m.id = p_id for update;
  -- The holder of the open task, or the Deal's branch Manager.
  if v.id is null or not (authz.spm_holds_open_task(v.task_id) or coalesce(authz.is_branch_sales_manager(v.deal_id), false)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not authz.dc_switch_on('payments_tracking') then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  end if;  -- PA (20261218000310)
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'supplier_payment_made_void', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if v.voided_at is not null then
    raise exception 'already_voided' using errcode = '55000';
  end if;
  if p_expected_row_version is distinct from v.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  if char_length(v_reason) not between 10 and 300 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end if;

  update public.supplier_payments_made m
  set voided_by = v_uid, voided_at = now(), void_reason = v_reason, row_version = m.row_version + 1, updated_at = now()
  where m.id = v.id returning * into v;

  perform authz.write_audit('supplier.payment_made_voided', v.legal_entity_id, v.branch_id, 'fulfilment_task', v.task_id,
    v_reason, jsonb_build_object('paymentMadeId', v.id, 'department', v.department, 'dealId', v.deal_id)
      || case when v_linked is not null then jsonb_build_object('paymentRequestId', v_linked) else '{}'::jsonb end);  -- PA (20261218000310)
  -- PA (20261218000310): the request goes back to approved and can be paid again.
  if v_linked is not null and v_req.status = 'paid' then  -- PA (20261218000310)
    update public.supplier_payment_requests p  -- PA (20261218000310)
    set status = 'approved', recorded_by = null, recorded_at = null, bank_revision_no = null,  -- PA (20261218000310)
        row_version = p.row_version + 1, updated_at = now()  -- PA (20261218000310)
    where p.id = v_req.id;  -- PA (20261218000310)
    perform authz.write_audit('finance.supplier_payment_reopened', v.legal_entity_id, v.branch_id, 'fulfilment_task',  -- PA (20261218000310)
      v.task_id, null, jsonb_build_object('paymentRequestId', v_req.id, 'refNo', v_req.ref_no, 'paymentMadeId', v.id));  -- PA (20261218000310)
  end if;  -- PA (20261218000310)
  -- DC (review 1 finding R1-13): a cancel changes an existing entry, so it answers 'updated'.
  v_result := jsonb_build_object('outcome', 'updated', 'id', v.id, 'rowVersion', v.row_version);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'supplier_payment_made_void', v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 5. Privileges (new functions only; the replaced body keeps its grants)
-- ===========================================================================

revoke all on function authz.pa_pay_one(uuid, integer, jsonb, uuid, boolean) from public, anon, authenticated, service_role;
revoke all on function
  public.supplier_payment_request_pay(uuid, integer, jsonb, uuid),
  public.supplier_payment_requests_pay_bulk(jsonb, uuid),
  public.supplier_payment_request_proof_begin(uuid, text, text, integer, text, uuid)
from public, anon, authenticated, service_role;
grant execute on function
  public.supplier_payment_request_pay(uuid, integer, jsonb, uuid),
  public.supplier_payment_requests_pay_bulk(jsonb, uuid),
  public.supplier_payment_request_proof_begin(uuid, text, text, integer, text, uuid)
to authenticated;

commit;
