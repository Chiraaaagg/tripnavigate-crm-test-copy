-- TripNavigate CRM - declutter: payments made to suppliers, commands (DC3, DB-P).
--
-- Plan: build-contract.md section 6.2, dc3-brief.md (DB-P), inspect-desks.md
-- 2.1 (frozen 3 December 2026); owner answer 9 (3 December 2026).
--
-- New commands (security definer, empty search_path, execute for
-- authenticated only; each writes its audit row in the same transaction;
-- audit rows never carry an amount):
--   public.supplier_payment_made_record(p_task_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
--     p_fields: supplierId or payeeName (exactly one), amountPaise (whole
--     paise above 0, as a string of digits or an integer), paidOn
--     (YYYY-MM-DD, today or earlier, India date), paymentMode (bank_transfer,
--     upi, cheque, cash, card), reference (optional, 1 to 120), proofEvidenceId
--     (optional, a stored proof of this task not used by another payment),
--     flightBatchId (optional, Flight only, a ticket batch of the task's Deal).
--     Returns { outcome: created | existing, id, rowVersion }.
--     Only the person holding the task (its assignee, with an active role of
--     the task's department); the task not closed (withdrawn or cancelled) and
--     its Deal not removed; a supplier must be active and of the same company.
--     Proof is required: a proof file or a reference of 4 to 120 characters.
--     No go-ahead, bank details, funding, route or budget check; a payment
--     made does not lock the final rate. Audit supplier.payment_made_recorded.
--   public.supplier_payment_made_void(p_id uuid, p_expected_row_version integer, p_reason text, p_request_id uuid) returns jsonb
--     The holder of the open task or the Deal's branch Manager; reason 10 to
--     300 characters; once. Returns { outcome: updated | existing, id,
--     rowVersion } (review 1 finding R1-13: 'updated', not 'created'). Audit
--     supplier.payment_made_voided (the reason in the audit reason column).
--   public.supplier_payment_made_proof_begin(p_task_id uuid, p_file_name text, p_mime text, p_size_bytes integer,
--                                            p_sha256 text, p_request_id uuid) returns jsonb
--     The task holder starts a proof upload: { outcome, evidenceId, objectPath }
--     (bucket supplier-money, path <entity>/<task>/payment-made/<id>).
--   public.supplier_payment_made_proof_finish(p_evidence_id uuid, p_ok boolean) returns jsonb
--     The uploader finishes it: { evidenceId, status } ('stored' only when
--     Storage holds the object with the declared size). Not behind the switch,
--     so an upload begun while the switch was On can always be finished.
--   New internal helper (no grant): authz.spm_holds_open_task(p_task uuid):
--     the caller holds the task, the task is open and its Deal not removed.
--
-- Switch: every command except proof_finish refuses feature_off (55000) while
-- payments_tracking is Off, after the caller's authorization. With the switch
-- Off nothing can be written, so nothing behaves differently.
--
-- Refusal tokens (the message is exactly the token):
--   42501 not_authorized, not_task_holder | 55000 feature_off, task_closed,
--   already_voided | 22023 invalid_input (hint: the field), supplier_invalid,
--   proof_required, amount_invalid, date_invalid, evidence_rejected |
--   PT409 version_changed, duplicate_request.
-- Lock order: task (FOR SHARE) -> proof file (FOR UPDATE); void: payment
-- (FOR UPDATE). Request identity: authz.sm_replay / authz.sm_remember
-- (finance_command_results), as the supplier money commands. Two sends of
-- the same request at once (review 1 finding R1-13): the second waits on the
-- proof lock or the request key and then replays the first one's answer
-- (outcome existing) instead of a raw unique-key error.
--
-- Rollback (forward-only): a NEW migration revoking execute on the commands.
--
-- Apply history: written 3 December 2026; edited in place on 4 December 2026
-- (review 1 finding R1-13: void outcome, concurrent same-request sends),
-- allowed because this file has run on no kept database yet (tests run in CI
-- only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helper
-- ===========================================================================

-- The caller holds the task (assignee with an active role of the task's
-- department) and the task is open: not closed by a service removal
-- (closed_state) and its Deal not removed by the Bitrix sync.
create function authz.spm_holds_open_task(p_task uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.session_ok(), false) and exists (
    select 1 from public.fulfilment_tasks t
    join public.deals d on d.id = t.deal_id
    where t.id = p_task
      and t.department in ('purchase', 'flight', 'visa')
      and t.assignee_user_id = (select auth.uid())
      and t.closed_state is null
      and d.removed_at is null
      and authz.holds_active_role(t.department, t.legal_entity_id))
$$;
comment on function authz.spm_holds_open_task(uuid) is
  'Declutter (DC3): the caller holds this Purchase, Flight or Visa task, the task is open (closed_state null) and its Deal is not removed.';
revoke all on function authz.spm_holds_open_task(uuid) from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Record a payment made
-- ===========================================================================

create function public.supplier_payment_made_record(p_task_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_task public.fulfilment_tasks%rowtype;
  v_removed timestamptz;
  v_payload jsonb := jsonb_build_object('taskId', p_task_id, 'fields', p_fields);
  v_result jsonb;
  v_text text;
  v_supplier public.suppliers%rowtype;
  v_payee text;
  v_amount bigint;
  v_paid_on date;
  v_mode text;
  v_reference text;
  v_proof public.supplier_payment_made_evidence%rowtype;
  v_batch public.flight_ticket_batches%rowtype;
  v_id uuid := gen_random_uuid();
  v_constraint text;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Authorization first: only the person holding the task, in its department.
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id for share;
  if v_task.id is null or v_task.department not in ('purchase', 'flight', 'visa')
     or v_task.assignee_user_id is distinct from v_uid
     or not authz.holds_active_role(v_task.department, v_task.legal_entity_id) then
    raise exception 'not_task_holder' using errcode = '42501';
  end if;
  if not authz.dc_switch_on('payments_tracking') then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  v_result := authz.sm_replay(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_record', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  -- A withdrawn or cancelled service, or a Deal removed by the sync, takes no new payment.
  select d.removed_at into v_removed from public.deals d where d.id = v_task.deal_id;
  if v_task.closed_state is not null or v_removed is not null then
    raise exception 'task_closed' using errcode = '55000';
  end if;
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;

  -- Paid to: a supplier of this company, or a typed name; exactly one.
  v_text := nullif(btrim(coalesce(p_fields ->> 'supplierId', '')), '');
  v_payee := nullif(btrim(coalesce(p_fields ->> 'payeeName', '')), '');
  if (v_text is null) = (v_payee is null) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'payeeName';
  end if;
  if v_text is not null then
    if v_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'supplier_invalid' using errcode = '22023', hint = 'supplierId';
    end if;
    select * into v_supplier from public.suppliers s
    where s.id = v_text::uuid and s.legal_entity_id = v_task.legal_entity_id and s.status = 'active';
    if v_supplier.id is null then
      raise exception 'supplier_invalid' using errcode = '22023', hint = 'supplierId';
    end if;
  elsif char_length(v_payee) > 120 or v_payee ~ '[[:cntrl:]]' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'payeeName';
  end if;

  -- Whole paise above 0.
  v_text := btrim(coalesce(p_fields ->> 'amountPaise', ''));
  if jsonb_typeof(p_fields -> 'amountPaise') not in ('string', 'number') or v_text !~ '^[1-9][0-9]{0,14}$' then
    raise exception 'amount_invalid' using errcode = '22023', hint = 'amountPaise';
  end if;
  v_amount := v_text::bigint;

  -- Paid on: a real date, today or earlier (India date).
  v_text := btrim(coalesce(p_fields ->> 'paidOn', ''));
  if v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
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

  v_mode := p_fields ->> 'paymentMode';
  if v_mode is null or v_mode not in ('bank_transfer', 'upi', 'cheque', 'cash', 'card') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'paymentMode';
  end if;

  v_reference := nullif(btrim(coalesce(p_fields ->> 'reference', '')), '');
  if v_reference is not null and (char_length(v_reference) > 120 or v_reference ~ '[[:cntrl:]]') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reference';
  end if;

  -- Proof file: a stored proof of this task, not used by another payment.
  v_text := nullif(btrim(coalesce(p_fields ->> 'proofEvidenceId', '')), '');
  if v_text is not null then
    if v_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'proofEvidenceId';
    end if;
    select * into v_proof from public.supplier_payment_made_evidence e
    where e.id = v_text::uuid and e.legal_entity_id = v_task.legal_entity_id and e.task_id = v_task.id
    for update;
    if v_proof.id is null or v_proof.status <> 'stored'
       or exists (select 1 from public.supplier_payments_made m where m.proof_evidence_id = v_proof.id) then
      -- DC (review 1 finding R1-13): the same request sent twice at once waits on the proof
      -- lock above; once the first has committed, the second answers with its result.
      v_result := authz.sm_replay(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_record', v_payload);
      if v_result is not null then
        return v_result;
      end if;
      raise exception 'invalid_input' using errcode = '22023', hint = 'proofEvidenceId';
    end if;
  end if;

  -- Owner, 3 December 2026: a proof file or a reference of 4 to 120 characters.
  if v_proof.id is null and coalesce(char_length(v_reference), 0) < 4 then
    raise exception 'proof_required' using errcode = '22023', hint = 'proof';
  end if;

  -- Flight only: the ticket batch the payment is for (a batch of this Deal).
  v_text := nullif(btrim(coalesce(p_fields ->> 'flightBatchId', '')), '');
  if v_text is not null then
    if v_task.department <> 'flight' or v_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'flightBatchId';
    end if;
    select * into v_batch from public.flight_ticket_batches b
    where b.id = v_text::uuid and b.legal_entity_id = v_task.legal_entity_id and b.deal_id = v_task.deal_id;
    if v_batch.id is null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'flightBatchId';
    end if;
  end if;

  -- DC (review 1 finding R1-13): two sends of the same request at once both pass the replay
  -- check above; the second waits on the request key here and, once the first has
  -- committed, answers with the first one's result instead of a raw unique-key error.
  begin
    insert into public.supplier_payments_made (id, legal_entity_id, branch_id, deal_id, task_id, department, supplier_id,
      payee_name, amount_paise, paid_on, payment_mode, reference, proof_evidence_id, flight_batch_id, recorded_by, request_id)
    values (v_id, v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_task.id, v_task.department, v_supplier.id,
      case when v_supplier.id is null then v_payee end, v_amount, v_paid_on, v_mode, v_reference, v_proof.id, v_batch.id,
      v_uid, p_request_id);
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'supplier_payments_made_proof_key' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'proofEvidenceId';
    end if;
    v_result := authz.sm_replay(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_record', v_payload);
    if v_result is not null then
      return v_result;
    end if;
    raise exception 'duplicate_request' using errcode = 'PT409';
  end;

  -- Never an amount in the audit row.
  perform authz.write_audit('supplier.payment_made_recorded', v_task.legal_entity_id, v_task.branch_id,
    'fulfilment_task', v_task.id, null,
    jsonb_build_object('paymentMadeId', v_id, 'department', v_task.department, 'dealId', v_task.deal_id,
      'supplierId', v_supplier.id, 'payee', coalesce(v_supplier.name, v_payee), 'paymentMode', v_mode,
      'proofFile', v_proof.id is not null, 'flightBatchId', v_batch.id));
  v_result := jsonb_build_object('outcome', 'created', 'id', v_id, 'rowVersion', 1);
  return authz.sm_remember(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_record', v_payload, v_result);
end;
$$;
comment on function public.supplier_payment_made_record(uuid, jsonb, uuid) is
  'Declutter (DC3): the task holder records a payment already made to a supplier (tracking only; nothing is paid by the CRM). Proof required: a file or a reference of 4 to 120 characters. Refuses feature_off while payments_tracking is Off.';

-- ===========================================================================
-- 3. Void (cancel an entry with a reason)
-- ===========================================================================

create function public.supplier_payment_made_void(p_id uuid, p_expected_row_version integer, p_reason text, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.supplier_payments_made%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_payload jsonb := jsonb_build_object('id', p_id, 'expectedRowVersion', p_expected_row_version, 'reason', p_reason);
  v_result jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v from public.supplier_payments_made m where m.id = p_id for update;
  -- The holder of the open task, or the Deal's branch Manager.
  if v.id is null or not (authz.spm_holds_open_task(v.task_id) or coalesce(authz.is_branch_sales_manager(v.deal_id), false)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not authz.dc_switch_on('payments_tracking') then
    raise exception 'feature_off' using errcode = '55000';
  end if;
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
    v_reason, jsonb_build_object('paymentMadeId', v.id, 'department', v.department, 'dealId', v.deal_id));
  -- DC (review 1 finding R1-13): a cancel changes an existing entry, so it answers 'updated'.
  v_result := jsonb_build_object('outcome', 'updated', 'id', v.id, 'rowVersion', v.row_version);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'supplier_payment_made_void', v_payload, v_result);
end;
$$;
comment on function public.supplier_payment_made_void(uuid, integer, text, uuid) is
  'Declutter (DC3): the task holder or the branch Manager cancels a payment made entry with a reason (10 to 300). The row stays, leaves the totals and shows as cancelled.';

-- ===========================================================================
-- 4. Proof files (private bucket supplier-money)
-- ===========================================================================

create function public.supplier_payment_made_proof_begin(
  p_task_id uuid, p_file_name text, p_mime text, p_size_bytes integer, p_sha256 text, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_task public.fulfilment_tasks%rowtype;
  v_removed timestamptz;
  v_id uuid := gen_random_uuid();
  v_path text;
  v_name text := btrim(coalesce(p_file_name, ''));
  v_sha text := lower(coalesce(p_sha256, ''));
  v_payload jsonb := jsonb_build_object('taskId', p_task_id, 'fileName', p_file_name, 'mime', p_mime,
    'sizeBytes', p_size_bytes, 'sha256', p_sha256);
  v_result jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id for share;
  if v_task.id is null or v_task.department not in ('purchase', 'flight', 'visa')
     or v_task.assignee_user_id is distinct from v_uid
     or not authz.holds_active_role(v_task.department, v_task.legal_entity_id) then
    raise exception 'not_task_holder' using errcode = '42501';
  end if;
  if not authz.dc_switch_on('payments_tracking') then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  v_result := authz.sm_replay(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_proof_begin', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  select d.removed_at into v_removed from public.deals d where d.id = v_task.deal_id;
  if v_task.closed_state is not null or v_removed is not null then
    raise exception 'task_closed' using errcode = '55000';
  end if;
  if p_mime is null or p_mime not in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
     or p_size_bytes is null or p_size_bytes not between 1 and 4194304
     or v_sha !~ '^[0-9a-f]{64}$'
     or length(v_name) not between 1 and 120 or v_name !~ '^[A-Za-z0-9._ -]+$' then
    raise exception 'evidence_rejected' using errcode = '22023';
  end if;
  if (select count(*) from public.supplier_payment_made_evidence e
      where e.task_id = v_task.id and e.status <> 'removed') >= 100 then
    raise exception 'evidence_rejected' using errcode = '22023';
  end if;

  v_path := v_task.legal_entity_id::text || '/' || v_task.id::text || '/payment-made/' || v_id::text;
  -- DC (review 1 finding R1-13): the same request sent twice at once replays, as in the record command.
  begin
    insert into public.supplier_payment_made_evidence (id, legal_entity_id, branch_id, deal_id, task_id, department, object_path,
      file_name, mime, size_bytes, sha256, uploaded_by, request_id)
    values (v_id, v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_task.id, v_task.department, v_path,
      v_name, p_mime, p_size_bytes, v_sha, v_uid, p_request_id);
  exception when unique_violation then
    v_result := authz.sm_replay(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_proof_begin', v_payload);
    if v_result is not null then
      return v_result;
    end if;
    raise exception 'duplicate_request' using errcode = 'PT409';
  end;

  perform authz.write_audit('supplier.payment_made_proof_started', v_task.legal_entity_id, v_task.branch_id,
    'fulfilment_task', v_task.id, null,
    jsonb_build_object('evidenceId', v_id, 'department', v_task.department, 'mime', p_mime, 'sizeBytes', p_size_bytes));
  v_result := jsonb_build_object('outcome', 'created', 'evidenceId', v_id, 'objectPath', v_path);
  return authz.sm_remember(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_proof_begin', v_payload, v_result);
end;
$$;
comment on function public.supplier_payment_made_proof_begin(uuid, text, text, integer, text, uuid) is
  'Declutter (DC3): the task holder starts a proof-of-payment upload (bucket supplier-money). Refuses feature_off while payments_tracking is Off.';

-- Same steps as public.supplier_money_evidence_finish (20261130000200_supplier_money.sql:684), on this table.
create function public.supplier_payment_made_proof_finish(p_evidence_id uuid, p_ok boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.supplier_payment_made_evidence%rowtype;
  v_status text;
  v_missing boolean := false;
begin
  select * into v_ev from public.supplier_payment_made_evidence e where e.id = p_evidence_id for update;
  if v_ev.id is null or not coalesce(authz.session_ok(), false) or v_ev.uploaded_by is distinct from (select auth.uid()) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_ok is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  v_status := case when p_ok then 'stored' else 'failed' end;
  if v_ev.status <> 'pending_upload' then
    if v_ev.status = v_status or (p_ok and v_ev.status = 'failed') then
      return jsonb_build_object('evidenceId', v_ev.id, 'status', v_ev.status);
    end if;
    raise exception 'invalid_input' using errcode = '22023';
  end if;

  -- 'stored' only when Storage holds the object at the generated path with the declared size.
  if p_ok and (to_regclass('storage.objects') is null or not exists (
       select 1 from storage.objects o
       where o.bucket_id = 'supplier-money' and o.name = v_ev.object_path
         and (o.metadata ->> 'size') ~ '^[0-9]{1,18}$'
         and (o.metadata ->> 'size')::bigint = v_ev.size_bytes)) then
    v_status := 'failed';
    v_missing := true;
  end if;

  update public.supplier_payment_made_evidence e
  set status = v_status, stored_at = case when v_status = 'stored' then now() else null end, updated_at = now()
  where e.id = v_ev.id;
  perform authz.write_audit(case when v_status = 'stored' then 'supplier.payment_made_proof_stored'
                                 else 'supplier.payment_made_proof_failed' end,
    v_ev.legal_entity_id, v_ev.branch_id, 'fulfilment_task', v_ev.task_id, null,
    jsonb_build_object('evidenceId', v_ev.id, 'department', v_ev.department, 'objectMissing', v_missing));
  return jsonb_build_object('evidenceId', v_ev.id, 'status', v_status);
end;
$$;
comment on function public.supplier_payment_made_proof_finish(uuid, boolean) is
  'Declutter (DC3): the uploader finishes a proof-of-payment upload; stored only when Storage holds the object with the declared size.';

revoke all on function
  public.supplier_payment_made_record(uuid, jsonb, uuid),
  public.supplier_payment_made_void(uuid, integer, text, uuid),
  public.supplier_payment_made_proof_begin(uuid, text, text, integer, text, uuid),
  public.supplier_payment_made_proof_finish(uuid, boolean)
from public, anon, authenticated, service_role;
grant execute on function
  public.supplier_payment_made_record(uuid, jsonb, uuid),
  public.supplier_payment_made_void(uuid, integer, text, uuid),
  public.supplier_payment_made_proof_begin(uuid, text, text, integer, text, uuid),
  public.supplier_payment_made_proof_finish(uuid, boolean)
to authenticated;

commit;
