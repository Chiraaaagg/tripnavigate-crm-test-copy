-- TripNavigate CRM - issues batch 4 (BN3), item 12: proof files on a reported payment, reads.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/contract-batch4-booknow.md
-- section 2.4. Forward-only. Applied after 20261219000210.
--
-- Replaces two helpers with supersets of their output. Both bodies are copied
-- whole from their only definition, 20261119000200_b11_payment_claims.sql
-- (finance_claim_sales_json at :329, finance_claim_accounts_json at :357; never
-- re-created since); changed lines are marked "-- BN3":
--   * authz.finance_claim_sales_json(uuid): two keys after canWithdraw:
--       proofs          [{proofId, fileName, status}] of the stored and failed
--                       proof rows, ordered by created_at, id; [] when none;
--       canAttachProof  the claim is 'reported' and has fewer than 3 stored proofs.
--   * authz.finance_claim_accounts_json(uuid): one key after rowVersion:
--       proofs          [{proofId, fileName, mime, sizeBytes, uploadedByName,
--                       storedAt}] of the stored proof rows only.
--
-- Callers pick the keys up unchanged: public.deal_payment_claims (newest
-- 20261205000250, gated by authz.finance_claim_sales_ok) and
-- public.accounts_deal_detail (newest 20261203000110, Accounts only). Neither
-- is re-created. The Accounts list item (finance_claim_list_item_json) and
-- every count are untouched. Purchase, Flight and Visa reads never call these
-- builders. Old app versions drop the extra keys.
--
-- Rollback: a new migration restoring the 20261119000200 bodies.

begin;
set local lock_timeout = '15s';

-- Sales view of one claim: no receipt number, payer identifiers, MICR,
-- account numbers, evidence, Accounts names or receipt reasons.
create or replace function authz.finance_claim_sales_json(p_claim uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'claimId', c.id,
    'status', c.status,
    'displayStatus', authz.finance_claim_display_status(c.id),
    'amountPaise', c.amount_paise::text,
    'mode', c.mode,
    'reference', c.reference,
    'chequeNumber', c.cheque_number,
    'chequeDate', to_char(c.cheque_date, 'YYYY-MM-DD'),
    'paidOn', to_char(c.paid_on, 'YYYY-MM-DD'),
    'payerName', c.payer_name,
    'note', c.note,
    'destinationLabel', (select d.label from public.company_destination_versions v
                         join public.company_destinations d on d.id = v.destination_id
                         where v.id = c.destination_version_id),
    'receiptAmountPaise', (select r.amount_paise::text from public.customer_receipts r
                           where r.id = authz.finance_claim_effective_receipt(c.linked_receipt_id)),
    'notReceivedReason', case when c.status = 'not_received' then c.closed_reason end,
    'reportedByName', authz.finance_name(c.reported_by),
    'reportedAt', c.reported_at,
    'rowVersion', c.row_version,
    'canWithdraw', c.status = 'reported',                                                       -- BN3 (comma only)
    'proofs', coalesce((                                                                        -- BN3
      select jsonb_agg(jsonb_build_object('proofId', p.id, 'fileName', p.file_name, 'status', p.status)  -- BN3
                       order by p.created_at, p.id)                                             -- BN3
      from public.customer_payment_claim_proofs p                                               -- BN3
      where p.claim_id = c.id and p.status in ('stored', 'failed')), '[]'::jsonb),              -- BN3
    'canAttachProof', c.status = 'reported' and (                                               -- BN3
      select count(*) from public.customer_payment_claim_proofs p                               -- BN3
      where p.claim_id = c.id and p.status = 'stored') < 3)                                     -- BN3
  from public.customer_payment_claims c where c.id = p_claim
$$;

-- Accounts view of one claim (accounts_deal_detail.claims).
create or replace function authz.finance_claim_accounts_json(p_claim uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'claimId', c.id,
    'status', c.status,
    'displayStatus', authz.finance_claim_display_status(c.id),
    'amountPaise', c.amount_paise::text,
    'mode', c.mode,
    'reference', c.reference,
    'chequeNumber', c.cheque_number,
    'chequeDate', to_char(c.cheque_date, 'YYYY-MM-DD'),
    'paidOn', to_char(c.paid_on, 'YYYY-MM-DD'),
    'payerName', c.payer_name,
    'note', c.note,
    'destination', authz.finance_claim_destination_json(c.destination_version_id),
    'bookingVersionNo', (select v.version_no from public.booking_versions v where v.id = c.booking_version_id),
    'reportedByName', authz.finance_name(c.reported_by),
    'reportedAt', c.reported_at,
    'linkedReceiptId', c.linked_receipt_id,
    'linkedReceiptNo', (select r.receipt_no from public.customer_receipts r where r.id = c.linked_receipt_id),
    'linkKind', c.link_kind,
    'linkReason', c.link_reason,
    'linkedByName', authz.finance_name(c.linked_by),
    'linkedAt', c.linked_at,
    'closedReason', c.closed_reason,
    'closedByName', authz.finance_name(c.closed_by),
    'closedAt', c.closed_at,
    'rowVersion', c.row_version,
    'proofs', coalesce((                                                                        -- BN3
      select jsonb_agg(jsonb_build_object('proofId', p.id, 'fileName', p.file_name, 'mime', p.mime,  -- BN3
                         'sizeBytes', p.size_bytes, 'uploadedByName', authz.finance_name(p.uploaded_by),  -- BN3
                         'storedAt', p.stored_at)                                               -- BN3
                       order by p.created_at, p.id)                                             -- BN3
      from public.customer_payment_claim_proofs p                                               -- BN3
      where p.claim_id = c.id and p.status = 'stored'), '[]'::jsonb),                           -- BN3
    -- Same-Deal receipts that could back this claim: end of chain, linkable,
    -- not backing a claim, matching reference, cheque number or amount.
    'possibleReceiptIds', case when c.status <> 'reported' then '[]'::jsonb else coalesce((
      select jsonb_agg(r.id order by r.recorded_at, r.id)
      from public.customer_receipts r
      where r.deal_id = c.deal_id and r.corrected_by_receipt_id is null
        and r.status in ('recorded', 'verified', 'pending_clearance', 'cleared', 'bounced')
        and not authz.finance_claim_chain_linked(r.id)
        and ((c.reference_norm is not null and r.reference_norm = c.reference_norm)
             or (c.cheque_number is not null and r.cheque_number = c.cheque_number)
             or r.amount_paise = c.amount_paise)), '[]'::jsonb) end,
    'actions', authz.finance_claim_actions(c.id))
  from public.customer_payment_claims c where c.id = p_claim
$$;

-- Helpers only (deal_payment_claims and accounts_deal_detail call them as definer).
revoke all on function authz.finance_claim_sales_json(uuid), authz.finance_claim_accounts_json(uuid)
from public, anon, authenticated, service_role;

commit;
