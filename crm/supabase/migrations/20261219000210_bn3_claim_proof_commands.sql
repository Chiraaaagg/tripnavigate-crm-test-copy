-- TripNavigate CRM - issues batch 4 (BN3), item 12: proof files on a reported payment, commands.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/contract-batch4-booknow.md
-- section 2.3. Forward-only. Applied after 20261219000200.
--
-- New commands (language plpgsql, volatile, security definer, empty
-- search_path; execute for authenticated only; each writes its audit row in
-- the same transaction; no audit row carries a file name, an amount or a
-- payment reference; the message of every refusal is exactly the token):
--
--   public.payment_claim_proof_begin(p_claim_id uuid, p_file_name text, p_mime text, p_size_bytes integer,
--                                    p_sha256 text, p_request_id uuid) returns jsonb
--     The Deal's Sales person or the branch Manager (authz.finance_claim_sales_ok)
--     starts a proof upload on a claim that is still 'reported'. Same gates as
--     payment_claim_report (removed Deal, finance gate, service items switch).
--     Lock order of 20261119000200: Deal head (authz.finance_lock_deal), then
--     the claim row FOR SHARE. Replays by request id (finance_replay /
--     finance_remember). At most 3 stored proofs and 20 rows of any status per
--     claim. Returns { outcome: created | existing, proofId, objectPath }.
--     Audit finance.claim_proof_started.
--   public.payment_claim_proof_finish(p_proof_id uuid, p_ok boolean) returns jsonb
--     Copy of public.supplier_payment_made_proof_finish
--     (20261214000310_dc_payments_made_commands.sql:391-430) on this table and
--     the bucket finance-evidence: the uploader only; 'stored' only when
--     storage.objects holds the object at object_path with the declared size,
--     else 'failed'. Audit finance.claim_proof_stored or finance.claim_proof_failed.
--     Returns { proofId, status }. Review: locks the Deal head then the row (the
--     order of begin and remove); a row removed meanwhile answers status
--     'removed' (the app deletes the object); a finish(true) on a claim that is
--     no longer 'reported', or with 3 files already stored, ends the row as
--     'failed' with reason 'wrong_state' or 'stored_limit' (the app deletes the
--     object). Begin's evidence_rejected carries hint file, stored_limit or
--     row_limit.
--   public.payment_claim_proof_remove(p_proof_id uuid) returns jsonb
--     Sales on the Deal or the branch Manager, while the claim is 'reported'.
--     Safe to repeat. Returns { proofId, status: 'removed', objectPath } (objectPath
--     null when it was already removed); the server action then deletes the
--     Storage object with the privileged client (best effort; the row is the
--     record). Audit finance.claim_proof_removed.
--   public.payment_claim_proof_authorize_download(p_proof_id uuid) returns jsonb
--     Sales on the Deal, the branch Manager, or Accounts of the company who does
--     not also hold Purchase (authz.finance_require_accounts). Stored files only.
--     Audit finance.claim_proof_viewed. Returns { objectPath, fileName, mime }.
--
-- Error contract: 42501 not_authorized | 55000 deal_removed, environment_unset,
-- not_configured, service_items_disabled, wrong_state | 22023 invalid_input,
-- evidence_rejected | PT409 request_conflict | P0002 not_found.
--
-- The claim row (customer_payment_claims) is read, never written.
-- Rollback: forward-only; a new migration revoking execute from authenticated.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Begin
-- ===========================================================================

create function public.payment_claim_proof_begin(
  p_claim_id uuid, p_file_name text, p_mime text, p_size_bytes integer, p_sha256 text, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_claim public.customer_payment_claims%rowtype;
  v_deal public.deals%rowtype;
  v_issue text;
  v_id uuid := gen_random_uuid();
  v_path text;
  v_name text := btrim(coalesce(p_file_name, ''));
  v_sha text := lower(coalesce(p_sha256, ''));
  v_payload jsonb := jsonb_build_object('claimId', p_claim_id, 'fileName', p_file_name, 'mime', p_mime,
    'sizeBytes', p_size_bytes, 'sha256', p_sha256);
  v_result jsonb;
begin
  -- 1. Session.
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- 2. A missing claim and a refused caller look the same.
  select * into v_claim from public.customer_payment_claims c where c.id = p_claim_id;
  if v_claim.id is null or not authz.finance_claim_sales_ok(v_claim.deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- 3. The gates of payment_claim_report (20261206000200:5358-5370).
  perform authz.refuse_removed_deal(v_claim.deal_id);
  select * into v_deal from public.deals d where d.id = v_claim.deal_id;
  v_issue := authz.finance_gate_issue(v_deal.legal_entity_id, v_deal.is_synthetic);
  if v_issue is not null then
    raise exception '%', v_issue using errcode = '55000';
  end if;
  if not authz.service_items_enabled() then
    raise exception 'service_items_disabled' using errcode = '55000';
  end if;
  -- 4. Request id.
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- 5. Lock order of 20261119000200: Deal head, then the claim row.
  perform authz.finance_lock_deal(v_claim.deal_id);
  select * into v_claim from public.customer_payment_claims c where c.id = p_claim_id for share;
  -- 6. Replay.
  v_result := authz.finance_replay(v_claim.legal_entity_id, p_request_id, 'payment_claim_proof_begin', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  -- 7. Only while Accounts has not handled the report.
  if v_claim.status <> 'reported' then
    raise exception 'wrong_state' using errcode = '55000';
  end if;
  -- 8. File facts (the table checks), at most 3 stored files and 20 rows per claim.
  if p_mime is null or p_mime not in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')
     or p_size_bytes is null or p_size_bytes not between 1 and 4194304
     or v_sha !~ '^[0-9a-f]{64}$'
     or length(v_name) not between 1 and 120 or v_name !~ '^[A-Za-z0-9._ -]+$' then
    raise exception 'evidence_rejected' using errcode = '22023', hint = 'file';
  end if;
  -- The hint (one plain word) says which limit refused, so the app can say so (review).
  if (select count(*) from public.customer_payment_claim_proofs p where p.claim_id = v_claim.id and p.status = 'stored') >= 3 then
    raise exception 'evidence_rejected' using errcode = '22023', hint = 'stored_limit';
  end if;
  if (select count(*) from public.customer_payment_claim_proofs p where p.claim_id = v_claim.id) >= 20 then
    raise exception 'evidence_rejected' using errcode = '22023', hint = 'row_limit';
  end if;

  -- 9. Insert; the same request sent twice at once replays (as 20261214000310:364-378).
  v_path := v_claim.legal_entity_id::text || '/claim-proof/' || v_claim.id::text || '/' || v_id::text;
  begin
    insert into public.customer_payment_claim_proofs (id, legal_entity_id, deal_id, claim_id, object_path, file_name, mime,
      size_bytes, sha256, uploaded_by, request_id)
    values (v_id, v_claim.legal_entity_id, v_claim.deal_id, v_claim.id, v_path, v_name, p_mime,
      p_size_bytes, v_sha, (select auth.uid()), p_request_id);
  exception when unique_violation then
    v_result := authz.finance_replay(v_claim.legal_entity_id, p_request_id, 'payment_claim_proof_begin', v_payload);
    if v_result is not null then
      return v_result;
    end if;
    raise exception 'request_conflict' using errcode = 'PT409';
  end;

  -- 10. Audit (no file name, amount or reference).
  perform authz.write_audit('finance.claim_proof_started', v_claim.legal_entity_id, v_deal.branch_id,
    'payment_claim', v_claim.id, null,
    jsonb_build_object('proofId', v_id, 'dealId', v_claim.deal_id, 'mime', p_mime, 'sizeBytes', p_size_bytes));
  -- 11. Result, remembered for replay.
  v_result := jsonb_build_object('outcome', 'created', 'proofId', v_id, 'objectPath', v_path);
  return authz.finance_remember(v_claim.legal_entity_id, p_request_id, 'payment_claim_proof_begin', v_payload, v_result);
end;
$$;
comment on function public.payment_claim_proof_begin(uuid, text, text, integer, text, uuid) is
  'Batch 4 (BN3): Sales on the Deal or the branch Manager starts a proof upload on a reported payment (bucket finance-evidence, path <entity>/claim-proof/<claim>/<id>). Never money.';

-- ===========================================================================
-- 2. Finish (copied from public.supplier_payment_made_proof_finish,
--    20261214000310_dc_payments_made_commands.sql:391-430; changed lines
--    marked "-- BN3")
-- ===========================================================================

create function public.payment_claim_proof_finish(p_proof_id uuid, p_ok boolean) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.customer_payment_claim_proofs%rowtype;                                   -- BN3
  v_branch uuid;                                                                         -- BN3
  v_status text;
  v_missing boolean := false;
  v_claim_status text;                                                                   -- BN3 review
  v_reason text;                                                                         -- BN3 review
begin
  select * into v_ev from public.customer_payment_claim_proofs e where e.id = p_proof_id;  -- BN3 review
  if v_ev.id is null or not coalesce(authz.session_ok(), false) or v_ev.uploaded_by is distinct from (select auth.uid()) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_ok is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- BN3 review: lock order of begin and remove (Deal head, then the proof row), so a finish runs
  -- after any begin, remove or Accounts decision on the same Deal, never beside it.
  perform authz.finance_lock_deal(v_ev.deal_id);                                         -- BN3 review
  select * into v_ev from public.customer_payment_claim_proofs e where e.id = p_proof_id for update;  -- BN3 review
  -- BN3 review: removed while the file was uploading. Nothing to finish; the app deletes the object.
  if v_ev.status = 'removed' then                                                        -- BN3 review
    return jsonb_build_object('proofId', v_ev.id, 'status', 'removed');                  -- BN3 review
  end if;                                                                                -- BN3 review
  v_status := case when p_ok then 'stored' else 'failed' end;
  if v_ev.status <> 'pending_upload' then
    if v_ev.status = v_status or (p_ok and v_ev.status = 'failed') then
      return jsonb_build_object('proofId', v_ev.id, 'status', v_ev.status);            -- BN3
    end if;
    raise exception 'invalid_input' using errcode = '22023';
  end if;

  -- BN3 review: begin checked the claim and the count of stored files when the upload started. Checked
  -- again here, under the Deal lock: the claim must still be 'reported' (Accounts may have handled it
  -- meanwhile) and fewer than 3 files stored (parallel uploads). Otherwise the row ends as 'failed'
  -- with the reason, and the app deletes the object.
  if p_ok then                                                                           -- BN3 review
    select c.status into v_claim_status from public.customer_payment_claims c where c.id = v_ev.claim_id for share;  -- BN3 review
    if v_claim_status is distinct from 'reported' then                                   -- BN3 review
      v_reason := 'wrong_state';                                                         -- BN3 review
    elsif (select count(*) from public.customer_payment_claim_proofs p                   -- BN3 review
           where p.claim_id = v_ev.claim_id and p.status = 'stored') >= 3 then            -- BN3 review
      v_reason := 'stored_limit';                                                        -- BN3 review
    end if;                                                                              -- BN3 review
    if v_reason is not null then                                                         -- BN3 review
      v_status := 'failed';                                                              -- BN3 review
    end if;                                                                              -- BN3 review
  end if;                                                                                -- BN3 review

  -- 'stored' only when Storage holds the object at the generated path with the declared size.
  if v_status = 'stored' and (to_regclass('storage.objects') is null or not exists (     -- BN3 review
       select 1 from storage.objects o
       where o.bucket_id = 'finance-evidence' and o.name = v_ev.object_path              -- BN3
         and (o.metadata ->> 'size') ~ '^[0-9]{1,18}$'
         and (o.metadata ->> 'size')::bigint = v_ev.size_bytes)) then
    v_status := 'failed';
    v_missing := true;
  end if;

  update public.customer_payment_claim_proofs e                                         -- BN3
  set status = v_status, stored_at = case when v_status = 'stored' then now() else null end, updated_at = now()
  where e.id = v_ev.id;
  select d.branch_id into v_branch from public.deals d where d.id = v_ev.deal_id;       -- BN3
  perform authz.write_audit(case when v_status = 'stored' then 'finance.claim_proof_stored'  -- BN3
                                 else 'finance.claim_proof_failed' end,                -- BN3
    v_ev.legal_entity_id, v_branch, 'payment_claim', v_ev.claim_id, null,               -- BN3
    jsonb_build_object('proofId', v_ev.id, 'dealId', v_ev.deal_id, 'objectMissing', v_missing)
      || case when v_reason is null then '{}'::jsonb else jsonb_build_object('refused', v_reason) end);  -- BN3 review
  return jsonb_build_object('proofId', v_ev.id, 'status', v_status)                     -- BN3
    || case when v_reason is null then '{}'::jsonb else jsonb_build_object('reason', v_reason) end;  -- BN3 review
end;
$$;
comment on function public.payment_claim_proof_finish(uuid, boolean) is
  'Batch 4 (BN3): the uploader finishes a reported-payment proof upload; stored only when Storage holds the object with the declared size.';

-- ===========================================================================
-- 3. Remove
-- ===========================================================================

create function public.payment_claim_proof_remove(p_proof_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.customer_payment_claim_proofs%rowtype;
  v_claim_status text;
  v_branch uuid;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_ev from public.customer_payment_claim_proofs e where e.id = p_proof_id;
  if v_ev.id is null or not authz.finance_claim_sales_ok(v_ev.deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Lock order: Deal head, then the proof row.
  perform authz.finance_lock_deal(v_ev.deal_id);
  select * into v_ev from public.customer_payment_claim_proofs e where e.id = p_proof_id for update;
  select c.status into v_claim_status from public.customer_payment_claims c where c.id = v_ev.claim_id;
  if v_claim_status is distinct from 'reported' then
    raise exception 'wrong_state' using errcode = '55000';
  end if;
  -- Safe to repeat.
  if v_ev.status = 'removed' then
    return jsonb_build_object('proofId', v_ev.id, 'status', 'removed', 'objectPath', null);
  end if;

  update public.customer_payment_claim_proofs e set status = 'removed', updated_at = now() where e.id = v_ev.id;
  select d.branch_id into v_branch from public.deals d where d.id = v_ev.deal_id;
  perform authz.write_audit('finance.claim_proof_removed', v_ev.legal_entity_id, v_branch, 'payment_claim', v_ev.claim_id, null,
    jsonb_build_object('proofId', v_ev.id, 'dealId', v_ev.deal_id));
  return jsonb_build_object('proofId', v_ev.id, 'status', 'removed', 'objectPath', v_ev.object_path);
end;
$$;
comment on function public.payment_claim_proof_remove(uuid) is
  'Batch 4 (BN3): Sales on the Deal or the branch Manager removes a proof while the payment is still reported. Safe to repeat; the row stays as removed.';

-- ===========================================================================
-- 4. Download authorization
-- ===========================================================================

create function public.payment_claim_proof_authorize_download(p_proof_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.customer_payment_claim_proofs%rowtype;
  v_deal public.deals%rowtype;
begin
  select * into v_ev from public.customer_payment_claim_proofs e where e.id = p_proof_id;
  if v_ev.id is null then
    if coalesce(authz.session_ok(), false) then
      raise exception 'not_found' using errcode = 'P0002';
    end if;
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_deal from public.deals d where d.id = v_ev.deal_id;
  if not authz.finance_claim_sales_ok(v_ev.deal_id) then
    -- Raises not_authorized (or the gate token) for everyone who is not Accounts of that company.
    perform authz.finance_require_accounts(v_ev.legal_entity_id, v_deal.is_synthetic);
  end if;
  if v_ev.status <> 'stored' then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform authz.write_audit('finance.claim_proof_viewed', v_ev.legal_entity_id, v_deal.branch_id, 'payment_claim', v_ev.claim_id, null,
    jsonb_build_object('proofId', v_ev.id, 'dealId', v_ev.deal_id));
  return jsonb_build_object('objectPath', v_ev.object_path, 'fileName', v_ev.file_name, 'mime', v_ev.mime);
end;
$$;
comment on function public.payment_claim_proof_authorize_download(uuid) is
  'Batch 4 (BN3): may the caller open this reported-payment proof (Sales on the Deal, the branch Manager, Accounts of the company)? Stored files only; audit claim_proof_viewed.';

revoke all on function
  public.payment_claim_proof_begin(uuid, text, text, integer, text, uuid),
  public.payment_claim_proof_finish(uuid, boolean),
  public.payment_claim_proof_remove(uuid),
  public.payment_claim_proof_authorize_download(uuid)
from public, anon, authenticated, service_role;
grant execute on function
  public.payment_claim_proof_begin(uuid, text, text, integer, text, uuid),
  public.payment_claim_proof_finish(uuid, boolean),
  public.payment_claim_proof_remove(uuid),
  public.payment_claim_proof_authorize_download(uuid)
to authenticated;

commit;
