-- TripNavigate CRM - declutter DC4 (DB-A): record and check a receipt in one command.
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-plan.md (DC4) and
-- build-contract.md section 6.3; owner answers of 3 December 2026.
--
-- What changes (every new command acts only while receipt_one_person is On;
-- with the switch Off it refuses feature_off and nothing else behaves
-- differently):
--   1. Staged receipt proof. The proof file of a bank transfer, UPI or cheque
--      receipt must be stored before the receipt can be checked, but a receipt
--      id exists only once it is recorded. A proof is therefore uploaded first
--      against the Deal ("staged": finance_evidence.staged_deal_id set,
--      receipt_id null, path <entity>/<deal>/<evidence id>) and is linked to the
--      receipt by the command below, in the same transaction that records and
--      checks it. A staged proof is invisible to every read until linked (all
--      reads select by receipt_id or deposit_id). The evidence guard allows
--      exactly one change of identity: receipt_id from null to a receipt of the
--      staged Deal. The two unnamed checks of 20261101000100:388-391 are
--      replaced by two named checks that also accept a staged row; existing
--      rows satisfy both.
--        public.dc_receipt_proof_begin(p_deal_id, p_kind, p_file_name, p_mime,
--          p_size_bytes, p_sha256, p_request_id): the staged counterpart of
--          public.finance_evidence_begin. Same file rules, duplicate rule and
--          result shape ({ outcome, id, objectPath }); at most 10 unlinked
--          proofs per Deal. public.finance_evidence_finish, _remove and
--          _authorize_download work on a staged row unchanged (Accounts on the
--          entity; a staged row is not behind money, so it may be removed).
--   2. public.dc_receipt_record_checked(p_deal_id, p_fields, p_request_id):
--      p_fields of public.receipt_record plus proofEvidenceId (required for
--      bank_transfer, upi and cheque, refused for cash). One transaction:
--      public.receipt_record (unchanged rules, its own audit row), link the
--      proof, then public.receipt_verify (unchanged rules: deal_conflict refuses
--      the Deal's Sales person, evidence_required without the proof; journal
--      posting, the bill trigger, dues and notice resolution fire as today).
--      Cheques stop at pending_clearance. Returns { outcome, id, receiptId,
--      receiptNo, status } with status verified or pending_clearance.
--   3. public.dc_receipt_record_checked_from_claim(p_claim_id, p_fields,
--      p_request_id): the same through public.receipt_record_from_claim (claim
--      rules unchanged; links the claim). Returns { outcome, id, receiptId,
--      receiptNo, status, claimId }.
--   Contract deviation: the contract names these receipt_record_checked and
--   receipt_record_checked_from_claim. Those names fall under the exact grant
--   list of tests/db/finance-accounts.test.ts (public functions named
--   receipt_%), which must stay byte-identical, so the new commands carry the
--   dc_ prefix.
--   4. No receipt_to_verify notice for a receipt the same command finishes:
--      the two commands set the transaction-local marker
--      authz.dc_receipt_checked around the record step and the receipt insert
--      trigger writes no notice while it is set.
--   5. Audit: the existing finance.receipt_recorded and finance.receipt_verified
--      rows; finance.receipt_verified gains "onePerson": true when the checker
--      is the recorder (possible only while receipt_one_person is On).
--
-- Replaced bodies (same signatures and attributes; changed lines marked
-- "DC (20261214000410)"; newest definitions confirmed with a sorted search):
--   authz.finance_evidence_guard()   20261101000100_accounts_receipts.sql:575 (only definition)
--   authz.notices_on_receipt()       20261203000450_notices_review_fixes.sql:459
--   public.receipt_verify(uuid,uuid) 20261101000100_accounts_receipts.sql:1965 (only definition)
-- New: public.dc_receipt_proof_begin, public.dc_receipt_record_checked,
-- public.dc_receipt_record_checked_from_claim (execute to authenticated);
-- authz.dc_request, authz.dc_receipt_proof_take, authz.dc_receipt_proof_link
-- (no API role).
--
-- Refusal tokens: feature_off (55000) while the switch is Off; evidence_required
-- (55000) without a stored proof; invalid_input (22023) for a proof that is not
-- a stored, unlinked proof of this Deal uploaded by the caller, of the kind the
-- mode needs; every refusal of receipt_record, receipt_record_from_claim and
-- receipt_verify as it is.
-- Rollback (forward-only): switch receipt_one_person Off (the commands refuse);
-- or a NEW migration restoring the three bodies named above. The column and the
-- named checks may stay (unused while nothing is staged).
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Staged proof: column, checks, guard
-- ===========================================================================

alter table public.finance_evidence
  add column staged_deal_id uuid,
  add constraint finance_evidence_staged_deal_fk
    foreign key (legal_entity_id, staged_deal_id) references public.deals (legal_entity_id, id);
comment on column public.finance_evidence.staged_deal_id is
  'Declutter (receipt_one_person): the Deal a receipt proof was uploaded for before its receipt existed. Set once at upload; receipt_id is set once when public.dc_receipt_record_checked links it.';

-- Replace the two unnamed owner checks of 20261101000100:388-391 (found by
-- their definition; exactly two must match).
do $$
declare
  r record;
  v_n integer := 0;
begin
  for r in
    select c.conname, pg_get_constraintdef(c.oid) as def from pg_constraint c
    where c.conrelid = 'public.finance_evidence'::regclass and c.contype = 'c'
  loop
    if r.def like '%object_path%'
       or (r.def like '%deposit_slip%' and r.def like '%receipt_id%' and r.def like '%branch_id%') then
      execute format('alter table public.finance_evidence drop constraint %I', r.conname);
      v_n := v_n + 1;
    end if;
  end loop;
  if v_n <> 2 then
    raise exception 'finance_evidence owner checks: expected 2, found %', v_n;
  end if;
end;
$$;

alter table public.finance_evidence
  add constraint finance_evidence_owner_shape check (case when kind = 'deposit_slip'
    then receipt_id is null and branch_id is not null and staged_deal_id is null
    else deposit_id is null and branch_id is null and (receipt_id is not null or staged_deal_id is not null) end),
  add constraint finance_evidence_object_path check (
    object_path = legal_entity_id::text || '/' || coalesce(staged_deal_id, receipt_id, branch_id)::text || '/' || id::text);

create index finance_evidence_staged_idx on public.finance_evidence (staged_deal_id)
  where staged_deal_id is not null and receipt_id is null;

-- authz.finance_evidence_guard (replaces 20261101000100_accounts_receipts.sql:575).
create or replace function authz.finance_evidence_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_mutable text[] := array['status', 'updated_at', 'stored_at', 'deposit_id', 'released'];
begin
  if tg_op = 'DELETE' then
    raise exception 'finance evidence rows cannot be deleted' using errcode = '42501';
  end if;
  -- DC (20261214000410): a staged proof is linked once, to a receipt of its Deal.
  if old.staged_deal_id is not null and old.receipt_id is null and new.receipt_id is not null then
    if not exists (select 1 from public.customer_receipts r
                   where r.id = new.receipt_id and r.deal_id = old.staged_deal_id) then
      raise exception 'finance evidence identity is immutable' using errcode = '42501';
    end if;
    v_mutable := array_append(v_mutable, 'receipt_id');
  end if;
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable)
     or (old.deposit_id is not null and new.deposit_id is distinct from old.deposit_id)
     or (old.released and not new.released)
     or (old.status = 'removed' and new.status <> 'removed') then
    raise exception 'finance evidence identity is immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;

-- ===========================================================================
-- 2. Helpers (no API role)
-- ===========================================================================

-- Request id of an inner step of a DC command: derived, so the outer command
-- and each inner command keep their own stored result (finance_command_results
-- is keyed by entity and request id regardless of the command).
create function authz.dc_request(p_tag text, p_request uuid) returns uuid
language sql immutable set search_path = '' as $$
  select md5('dc-' || p_tag || ':' || p_request::text)::uuid
$$;

-- The staged proof named by p_fields.proofEvidenceId, checked and locked.
-- Required (stored) for bank_transfer, upi and cheque; refused for cash. Null
-- when the mode needs none. A mode receipt_record would refuse returns null
-- (the record step then refuses it).
create function authz.dc_receipt_proof_take(p_deal uuid, p_fields jsonb) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.finance_evidence%rowtype;
  v_mode text := authz.finance_field(p_fields, 'mode');
  v_proof uuid := authz.finance_uuid(authz.finance_field(p_fields, 'proofEvidenceId'));
begin
  if v_mode in ('bank_transfer', 'upi', 'cheque') then
    if v_proof is null then
      raise exception 'evidence_required' using errcode = '55000';
    end if;
    select * into v from public.finance_evidence e where e.id = v_proof for update;
    if v.id is null or v.staged_deal_id is distinct from p_deal or v.receipt_id is not null
       or v.uploaded_by is distinct from (select auth.uid())
       -- (CASE in parentheses: PL/pgSQL ends an IF condition at the first THEN.)
       or v.kind <> (case when v_mode = 'cheque' then 'cheque_image' else 'bank_proof' end) then
      perform authz.finance_invalid();
    end if;
    if v.status <> 'stored' then
      raise exception 'evidence_required' using errcode = '55000';
    end if;
    return v.id;
  end if;
  if v_proof is not null then
    perform authz.finance_invalid();
  end if;
  return null;
end;
$$;

-- Links a taken staged proof to the receipt just recorded (guard-checked).
create function authz.dc_receipt_proof_link(p_evidence uuid, p_receipt uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
begin
  if p_evidence is not null then
    update public.finance_evidence e set receipt_id = p_receipt, updated_at = now() where e.id = p_evidence;
  end if;
end;
$$;

-- ===========================================================================
-- 3. Commands
-- ===========================================================================

-- Staged receipt proof (pattern and file rules of public.finance_evidence_begin,
-- 20261101000100_accounts_receipts.sql:2573).
create function public.dc_receipt_proof_begin(
  p_deal_id uuid, p_kind text, p_file_name text, p_mime text, p_size_bytes integer, p_sha256 text, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_id uuid := gen_random_uuid();
  v_path text;
  v_name text := btrim(coalesce(p_file_name, ''));
  v_sha text := lower(coalesce(p_sha256, ''));
  v_payload jsonb := jsonb_build_object('dealId', p_deal_id, 'kind', p_kind, 'fileName', p_file_name, 'mime', p_mime,
    'sizeBytes', p_size_bytes, 'sha256', p_sha256);
  v_result jsonb;
begin
  select * into v_deal from public.deals d where d.id = p_deal_id;
  perform authz.finance_require_accounts(v_deal.legal_entity_id, v_deal.is_synthetic);
  if not authz.dc_switch_on('receipt_one_person') then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  if p_request_id is null then
    perform authz.finance_invalid();
  end if;
  perform authz.finance_lock_deal(v_deal.id);
  v_result := authz.finance_replay(v_deal.legal_entity_id, p_request_id, 'dc_receipt_proof_begin', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if exists (select 1 from public.deals d where d.id = v_deal.id and d.removed_at is not null) then
    raise exception 'deal_removed' using errcode = '55000';
  end if;

  if p_kind is null or p_kind not in ('bank_proof', 'cheque_image')
     or p_mime is null or p_mime not in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
     or p_size_bytes is null or p_size_bytes not between 1 and 4194304
     or v_sha !~ '^[0-9a-f]{64}$'
     or length(v_name) not between 1 and 120 or v_name !~ '^[A-Za-z0-9._ -]+$' then
    perform authz.finance_invalid();
  end if;
  if (select count(*) from public.finance_evidence e
      where e.staged_deal_id = v_deal.id and e.receipt_id is null and e.status in ('pending_upload', 'stored')) >= 10 then
    perform authz.finance_invalid();
  end if;
  if exists (select 1 from public.finance_evidence e
             where e.legal_entity_id = v_deal.legal_entity_id and e.kind = p_kind and e.sha256 = v_sha
               and e.status in ('pending_upload', 'stored') and not e.released) then
    raise exception 'duplicate_reference' using errcode = '23505';
  end if;

  v_path := v_deal.legal_entity_id::text || '/' || v_deal.id::text || '/' || v_id::text;
  begin
    insert into public.finance_evidence (id, legal_entity_id, kind, staged_deal_id, object_path, file_name, mime,
      size_bytes, sha256, uploaded_by, request_id)
    values (v_id, v_deal.legal_entity_id, p_kind, v_deal.id, v_path, v_name, p_mime, p_size_bytes, v_sha,
      (select auth.uid()), p_request_id);
  exception when unique_violation then
    raise exception 'duplicate_reference' using errcode = '23505';
  end;

  v_result := jsonb_build_object('outcome', 'created', 'id', v_id, 'objectPath', v_path);
  perform authz.finance_remember(v_deal.legal_entity_id, p_request_id, 'dc_receipt_proof_begin', v_payload, v_result);
  perform authz.write_audit('finance.evidence_started', v_deal.legal_entity_id, v_deal.branch_id, 'finance_evidence', v_id,
    null, jsonb_build_object('targetType', 'deal', 'targetId', v_deal.id, 'kind', p_kind, 'mime', p_mime,
      'sizeBytes', p_size_bytes));
  return v_result;
end;
$$;

-- Record and check a receipt in one transaction.
create function public.dc_receipt_record_checked(p_deal_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_payload jsonb := jsonb_build_object('dealId', p_deal_id, 'fields', p_fields);
  v_result jsonb;
  v_proof uuid;
  v_recorded jsonb;
  v_checked jsonb;
  v_receipt uuid;
begin
  select * into v_deal from public.deals d where d.id = p_deal_id;
  perform authz.finance_require_accounts(v_deal.legal_entity_id, v_deal.is_synthetic);
  if not authz.dc_switch_on('receipt_one_person') then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  if p_request_id is null or p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    perform authz.finance_invalid();
  end if;
  perform authz.finance_lock_policy(v_deal.legal_entity_id, false);   -- lock 1 (as receipt_record)
  perform authz.finance_lock_deal(v_deal.id);                         -- lock 2
  v_result := authz.finance_replay(v_deal.legal_entity_id, p_request_id, 'dc_receipt_record_checked', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  v_proof := authz.dc_receipt_proof_take(v_deal.id, p_fields);

  -- The record step, unchanged; its insert writes no receipt_to_verify notice.
  perform set_config('authz.dc_receipt_checked', 'on', true);
  v_recorded := public.receipt_record(v_deal.id, p_fields - 'proofEvidenceId', authz.dc_request('record', p_request_id));
  perform set_config('authz.dc_receipt_checked', 'off', true);
  v_receipt := (v_recorded ->> 'id')::uuid;

  perform authz.dc_receipt_proof_link(v_proof, v_receipt);
  -- The verify step, unchanged.
  v_checked := public.receipt_verify(v_receipt, authz.dc_request('verify', p_request_id));

  v_result := jsonb_build_object('outcome', 'created', 'id', v_receipt, 'receiptId', v_receipt,
    'receiptNo', v_recorded ->> 'receiptNo', 'status', v_checked ->> 'status');
  perform authz.finance_remember(v_deal.legal_entity_id, p_request_id, 'dc_receipt_record_checked', v_payload, v_result);
  return v_result;
end;
$$;

-- Record and check a receipt from a payment Sales reported, in one transaction.
create function public.dc_receipt_record_checked_from_claim(p_claim_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_entity uuid;
  v_deal uuid;
  v_payload jsonb := jsonb_build_object('claimId', p_claim_id, 'fields', p_fields);
  v_result jsonb;
  v_proof uuid;
  v_linked jsonb;
  v_checked jsonb;
  v_receipt uuid;
begin
  -- Permission and gate on the claim's entity and Deal (refuses as the claim commands do).
  select x.legal_entity_id, x.deal_id into v_entity, v_deal from authz.finance_claim_for_command(p_claim_id) x;
  if not authz.dc_switch_on('receipt_one_person') then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  if p_request_id is null or p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    perform authz.finance_invalid();
  end if;
  perform authz.finance_lock_policy(v_entity, false);   -- lock 1 (as receipt_record_from_claim)
  perform authz.finance_lock_deal(v_deal);              -- lock 2
  v_result := authz.finance_replay(v_entity, p_request_id, 'dc_receipt_record_checked_from_claim', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  v_proof := authz.dc_receipt_proof_take(v_deal, p_fields);

  -- The claim step (and its record step), unchanged; no receipt_to_verify notice.
  perform set_config('authz.dc_receipt_checked', 'on', true);
  v_linked := public.receipt_record_from_claim(p_claim_id, p_fields - 'proofEvidenceId', authz.dc_request('claim', p_request_id));
  perform set_config('authz.dc_receipt_checked', 'off', true);
  v_receipt := (v_linked ->> 'receiptId')::uuid;

  perform authz.dc_receipt_proof_link(v_proof, v_receipt);
  v_checked := public.receipt_verify(v_receipt, authz.dc_request('verify', p_request_id));

  v_result := jsonb_build_object('outcome', 'created', 'id', v_receipt, 'receiptId', v_receipt,
    'receiptNo', v_linked ->> 'receiptNo', 'status', v_checked ->> 'status', 'claimId', p_claim_id);
  perform authz.finance_remember(v_entity, p_request_id, 'dc_receipt_record_checked_from_claim', v_payload, v_result);
  return v_result;
end;
$$;

-- ===========================================================================
-- 4. Replaced bodies: notice on receipt insert, verify audit
-- ===========================================================================

-- authz.notices_on_receipt (replaces 20261203000450_notices_review_fixes.sql:459).
create or replace function authz.notices_on_receipt() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_branch uuid;
begin
  if tg_op = 'INSERT' then
    -- DC (20261214000410): a receipt recorded and checked by one command needs nobody's check.
    if coalesce(current_setting('authz.dc_receipt_checked', true), '') = 'on' then
      return null;
    end if;
    -- The Deal's branch (a receipt collected elsewhere still belongs to the Deal).
    select d.branch_id into v_branch from public.deals d where d.id = new.deal_id;
    perform authz.notice_write('receipt_to_verify',
      array_remove(array(select authz.notice_accounts_recipients(new.legal_entity_id)), new.recorded_by),
      new.legal_entity_id, v_branch, new.deal_id, null, 'receipt', new.id,
      jsonb_build_object('refNo', new.receipt_no), 'receipt:' || new.id || ':verify', 'receipt:' || new.id || ':verify');
  else
    perform authz.notice_resolve('receipt:' || new.id || ':verify', 'acted');
  end if;
  return null;
end;
$$;

-- public.receipt_verify (replaces 20261101000100_accounts_receipts.sql:1965).
create or replace function public.receipt_verify(p_receipt_id uuid, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  r public.customer_receipts%rowtype;
  v_payload jsonb := jsonb_build_object('receiptId', p_receipt_id);
  v_result jsonb;
  v_status text;
begin
  r := authz.finance_receipt_for_command(p_receipt_id);
  v_result := authz.finance_replay(r.legal_entity_id, p_request_id, 'receipt_verify', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.finance_raise_block(authz.finance_receipt_actions(r.id) ->> 'verify');

  -- Cheques wait for bank clearance and post nothing yet.
  v_status := case when r.mode = 'cheque' then 'pending_clearance' else 'verified' end;
  -- A cheque's clearance or bounce proof must be newer than its presentation.
  update public.customer_receipts x
  set status = v_status, verified_by = (select auth.uid()), verified_at = now(), row_version = x.row_version + 1,
      evidence_watermark = case when r.mode = 'cheque' then authz.finance_evidence_seq() else x.evidence_watermark end,
      updated_at = now()
  where x.id = r.id;
  if r.mode <> 'cheque' then
    perform authz.finance_post(case when r.mode = 'cash' then 'receipt_cash' else 'receipt_bank' end,
      r.legal_entity_id, r.id, null, r.deal_id, r.branch_id, r.received_on, null, r.amount_paise);
  end if;

  v_result := jsonb_build_object('outcome', 'updated', 'id', r.id, 'receiptNo', r.receipt_no, 'status', v_status);
  perform authz.finance_remember(r.legal_entity_id, p_request_id, 'receipt_verify', v_payload, v_result);
  perform authz.write_audit('finance.receipt_verified', r.legal_entity_id, r.branch_id, 'customer_receipt', r.id, null,
    jsonb_build_object('receiptNo', r.receipt_no, 'status', v_status, 'recordedBy', r.recorded_by)
    -- DC (20261214000410): the recorder checked it (only while receipt_one_person is On).
    || case when r.recorded_by = (select auth.uid()) then jsonb_build_object('onePerson', true) else '{}'::jsonb end);
  return v_result;
end;
$$;

-- ===========================================================================
-- 5. Grants (new functions only; replaced bodies keep their grants)
-- ===========================================================================

revoke all on function authz.dc_request(text, uuid), authz.dc_receipt_proof_take(uuid, jsonb),
  authz.dc_receipt_proof_link(uuid, uuid)
from public, anon, authenticated, service_role;

revoke all on function public.dc_receipt_proof_begin(uuid, text, text, text, integer, text, uuid),
  public.dc_receipt_record_checked(uuid, jsonb, uuid), public.dc_receipt_record_checked_from_claim(uuid, jsonb, uuid)
from public, anon, authenticated, service_role;
grant execute on function public.dc_receipt_proof_begin(uuid, text, text, text, integer, text, uuid),
  public.dc_receipt_record_checked(uuid, jsonb, uuid), public.dc_receipt_record_checked_from_claim(uuid, jsonb, uuid)
to authenticated;

commit;
