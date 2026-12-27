-- TripNavigate CRM - issues batch 4 (BN3), item 12: proof files on a reported payment, schema.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/contract-batch4-booknow.md
-- section 2.2 (owner approval of 16 December 2026, plan answers Q8 and Q9).
-- Forward-only. Applied after 20261219000100 and before 20261219000210.
--
-- What changes:
--   * new table public.customer_payment_claim_proofs: the proof files Sales
--     attaches to a reported customer payment (customer_payment_claims). The
--     claim row is immutable (authz.customer_payment_claims_guard), so the
--     proof lives in its own table and the claim row is never written here;
--   * two guard triggers copied from authz.spm_no_delete and
--     authz.spm_evidence_guard (20261214000300_dc_payments_made_schema.sql:154-190):
--     no delete; only status, updated_at and stored_at move; a stored or
--     removed row may only become removed;
--   * finance-table convention: RLS on, one RESTRICTIVE session policy, no
--     permissive policy, no table privilege (no Data API read or write).
--
-- Storage: the existing private bucket finance-evidence (4 MB; PDF, JPEG, PNG,
-- WebP; no storage.objects policy, 20261101000100_accounts_receipts.sql:3158),
-- path <entity>/claim-proof/<claim>/<id>. The literal segment claim-proof
-- cannot collide with the existing <entity>/<uuid>/<id> paths. No bucket change.
--
-- A proof is never money. Read by Sales on the Deal, the branch Manager and
-- Accounts of the company only (commands and reads in 0210 and 0220).
--
-- Data safety: a new empty table. No existing row is read, changed or deleted.
-- Rollback: forward-only; the old app never calls the proof commands.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Table
-- ===========================================================================

create table public.customer_payment_claim_proofs (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null references public.legal_entities (id),
  deal_id uuid not null,
  claim_id uuid not null references public.customer_payment_claims (id),
  object_path text not null unique,
  file_name text not null check (length(file_name) between 1 and 120 and file_name ~ '^[A-Za-z0-9._ -]+$'),
  mime text not null check (mime in ('application/pdf', 'image/jpeg', 'image/png', 'image/webp')),
  size_bytes integer not null check (size_bytes between 1 and 4194304),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  status text not null default 'pending_upload' check (status in ('pending_upload', 'stored', 'failed', 'removed')),
  uploaded_by uuid not null references public.staff_profiles (user_id),
  request_id uuid not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  stored_at timestamptz,
  foreign key (legal_entity_id, deal_id) references public.deals (legal_entity_id, id),
  constraint customer_payment_claim_proofs_request_unique unique (legal_entity_id, request_id),
  check (object_path = legal_entity_id::text || '/claim-proof/' || claim_id::text || '/' || id::text),
  check (status <> 'stored' or stored_at is not null)
);
create index customer_payment_claim_proofs_claim_idx on public.customer_payment_claim_proofs (claim_id, status);
create index customer_payment_claim_proofs_deal_idx on public.customer_payment_claim_proofs (legal_entity_id, deal_id);
create index customer_payment_claim_proofs_uploaded_by_idx on public.customer_payment_claim_proofs (uploaded_by);
comment on table public.customer_payment_claim_proofs is
  'Batch 4 (BN3): proof files Sales attaches to a reported customer payment. Never money. Read by Sales on the Deal, the branch Manager and Accounts. No table grant.';

-- ===========================================================================
-- 2. Guards (copied from authz.spm_no_delete and authz.spm_evidence_guard,
--    20261214000300_dc_payments_made_schema.sql:154-190; only the names and
--    the messages differ)
-- ===========================================================================

create function authz.claim_proof_no_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  raise exception '% rows cannot be deleted', tg_table_name using errcode = '42501';
end;
$$;

create function authz.claim_proof_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (to_jsonb(new) - array['status', 'updated_at', 'stored_at'])
     is distinct from (to_jsonb(old) - array['status', 'updated_at', 'stored_at'])
     or (old.status in ('stored', 'removed') and new.status is distinct from old.status and new.status <> 'removed') then
    raise exception 'payment claim proof identity is immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger customer_payment_claim_proofs_a_no_delete before delete on public.customer_payment_claim_proofs
  for each row execute function authz.claim_proof_no_delete();
create trigger customer_payment_claim_proofs_b_guard before update on public.customer_payment_claim_proofs
  for each row execute function authz.claim_proof_guard();

revoke all on function authz.claim_proof_no_delete(), authz.claim_proof_guard()
from public, anon, authenticated, service_role;

-- ===========================================================================
-- 3. Row level security: no permissive policy, no table privilege.
-- ===========================================================================

alter table public.customer_payment_claim_proofs enable row level security;
create policy require_valid_session on public.customer_payment_claim_proofs as restrictive for all to authenticated
  using ((select authz.session_valid())) with check ((select authz.session_valid()));
revoke all on public.customer_payment_claim_proofs from public, anon, authenticated, service_role;

commit;
