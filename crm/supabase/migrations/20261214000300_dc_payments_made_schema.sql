-- TripNavigate CRM - declutter: payments made to suppliers, schema (DC3, DB-P).
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-plan.md (DC3 and
-- section 4), build-contract.md section 6.2, dc3-brief.md, inspect-desks.md
-- 2.1 (frozen 3 December 2026). Owner answer 9 (3 December 2026): every
-- payment made needs proof, a file or a payment reference of 4 to 120
-- characters, at least one. Only the person holding the task records it; it
-- is never edited or deleted; it may be cancelled ("voided") with a reason;
-- it does not lock the final rate.
--
-- What changes (additive only; nothing existing is altered):
--   1. public.supplier_payment_made_evidence: private proof files of payments
--      made (one kind, payment_proof), in the existing private bucket
--      'supplier-money' under <entity>/<task>/payment-made/<id>. The
--      department, Deal and branch are stored on the row so reads and the
--      download check never need the task row.
--   2. public.supplier_payments_made: one row per payment already made outside
--      the CRM (Purchase, Flight, Visa). Paid to a supplier of the same
--      company or a typed name (exactly one); whole paise above 0; paid on a
--      date not in the future (India date); how it was paid (bank transfer,
--      UPI, cheque, cash, card); optional reference (1 to 120); optional proof
--      file; at least one of a proof file or a reference of 4 to 120
--      characters (check constraint supplier_payments_made_proof_required);
--      optional flight ticket batch (Flight only); recorder, time, request id
--      (unique per company, safe retries), row version; void columns with a
--      10 to 300 character reason.
--   3. Guards: no row is ever deleted; the facts of a payment never change;
--      only the void columns move, once. Evidence identity is immutable.
--   4. Row level security on, the restrictive valid-session policy, no table
--      privilege for anyone: every read and write goes through the security
--      definer functions of 20261214000310 and 20261214000320.
--   5. Indexes on every foreign key and the read paths (task, Deal, supplier).
--
-- Not behind the switch: a schema only. Nothing writes these tables while the
-- payments_tracking switch is Off (the commands refuse), so with the switch
-- Off nothing behaves differently.
--
-- Rollback (forward-only): leave the tables (empty while the switch is Off);
-- a NEW migration revoking execute on the commands of 20261214000310.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Proof files
-- ===========================================================================

create table public.supplier_payment_made_evidence (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null references public.legal_entities (id),
  branch_id uuid not null,
  deal_id uuid not null,
  task_id uuid not null,
  department text not null check (department in ('purchase', 'flight', 'visa')),
  kind text not null default 'payment_proof' check (kind = 'payment_proof'),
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
  foreign key (legal_entity_id, task_id) references public.fulfilment_tasks (legal_entity_id, id),
  foreign key (legal_entity_id, branch_id, deal_id) references public.deals (legal_entity_id, branch_id, id),
  unique (legal_entity_id, id),
  unique (legal_entity_id, request_id),
  check (object_path = legal_entity_id::text || '/' || task_id::text || '/payment-made/' || id::text),
  check (status <> 'stored' or stored_at is not null)
);
create index supplier_payment_made_evidence_task_idx on public.supplier_payment_made_evidence (task_id, status);
create index supplier_payment_made_evidence_deal_idx on public.supplier_payment_made_evidence (legal_entity_id, branch_id, deal_id);
create index supplier_payment_made_evidence_uploaded_by_idx on public.supplier_payment_made_evidence (uploaded_by);
comment on table public.supplier_payment_made_evidence is
  'Declutter (DC3): proof files of payments made to suppliers (bucket supplier-money, path <entity>/<task>/payment-made/<id>). Uploaded by the task holder; read by the task''s department, the branch Manager, Accounts and Super Admin. No table grant.';

-- ===========================================================================
-- 2. Payments made
-- ===========================================================================

create table public.supplier_payments_made (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null references public.legal_entities (id),
  branch_id uuid not null,
  deal_id uuid not null,
  -- The task the payment was recorded on. For Flight the payment belongs to
  -- the Deal's flights; the task is the one it was recorded on.
  task_id uuid not null,
  department text not null check (department in ('purchase', 'flight', 'visa')),
  supplier_id uuid,
  payee_name text check (payee_name is null
    or (char_length(payee_name) between 1 and 120 and payee_name = btrim(payee_name) and payee_name !~ '[[:cntrl:]]')),
  amount_paise bigint not null check (amount_paise > 0 and amount_paise <= 999999999999999),
  -- Not in the future: the India business date (as authz.finance_today()).
  paid_on date not null check (paid_on >= date '2000-01-01' and paid_on <= (now() at time zone 'Asia/Kolkata')::date),
  payment_mode text not null check (payment_mode in ('bank_transfer', 'upi', 'cheque', 'cash', 'card')),
  reference text check (reference is null
    or (char_length(reference) between 1 and 120 and reference = btrim(reference) and reference !~ '[[:cntrl:]]')),
  proof_evidence_id uuid,
  flight_batch_id uuid,
  recorded_by uuid not null references public.staff_profiles (user_id),
  recorded_at timestamptz not null default now(),
  request_id uuid not null,
  row_version integer not null default 1 check (row_version >= 1),
  voided_by uuid references public.staff_profiles (user_id),
  voided_at timestamptz,
  void_reason text check (void_reason is null
    or (char_length(void_reason) between 10 and 300 and void_reason = btrim(void_reason))),
  updated_at timestamptz not null default now(),
  foreign key (legal_entity_id, task_id) references public.fulfilment_tasks (legal_entity_id, id),
  foreign key (legal_entity_id, branch_id, deal_id) references public.deals (legal_entity_id, branch_id, id),
  foreign key (legal_entity_id, supplier_id) references public.suppliers (legal_entity_id, id),
  foreign key (legal_entity_id, proof_evidence_id) references public.supplier_payment_made_evidence (legal_entity_id, id),
  foreign key (legal_entity_id, flight_batch_id) references public.flight_ticket_batches (legal_entity_id, id),
  unique (legal_entity_id, request_id),
  -- Paid to a supplier of the company or a typed name: exactly one.
  constraint supplier_payments_made_one_payee check (num_nonnulls(supplier_id, payee_name) = 1),
  -- Owner, 3 December 2026 (answer 9): a proof file or a reference of 4 to 120
  -- characters, at least one. coalesce: a CHECK passes on null.
  constraint supplier_payments_made_proof_required
    check (proof_evidence_id is not null or coalesce(char_length(btrim(reference)), 0) between 4 and 120),
  constraint supplier_payments_made_batch_flight_only check (flight_batch_id is null or department = 'flight'),
  constraint supplier_payments_made_void_together check (
    (voided_at is null) = (voided_by is null) and (voided_at is null) = (void_reason is null))
);
create index supplier_payments_made_task_idx on public.supplier_payments_made (task_id, paid_on desc);
create index supplier_payments_made_deal_idx on public.supplier_payments_made (deal_id, department);
create index supplier_payments_made_entity_deal_idx on public.supplier_payments_made (legal_entity_id, branch_id, deal_id);
create index supplier_payments_made_supplier_idx on public.supplier_payments_made (legal_entity_id, supplier_id, paid_on desc)
  where supplier_id is not null;
create unique index supplier_payments_made_proof_key on public.supplier_payments_made (proof_evidence_id)
  where proof_evidence_id is not null;
create index supplier_payments_made_entity_proof_idx on public.supplier_payments_made (legal_entity_id, proof_evidence_id)
  where proof_evidence_id is not null;
create index supplier_payments_made_batch_idx on public.supplier_payments_made (legal_entity_id, flight_batch_id)
  where flight_batch_id is not null;
create index supplier_payments_made_recorded_by_idx on public.supplier_payments_made (recorded_by);
create index supplier_payments_made_voided_by_idx on public.supplier_payments_made (voided_by) where voided_by is not null;
comment on table public.supplier_payments_made is
  'Declutter (DC3): payments already made to suppliers outside the CRM, recorded for tracking by the Purchase, Flight or Visa task holder. Not an approval and not a payout. Proof required (a file or a reference of 4 to 120 characters). Never edited or deleted; voided with a reason. No table grant.';
comment on column public.supplier_payments_made.voided_at is
  'A voided payment leaves the totals and stays in the list and in History, with its reason.';

-- ===========================================================================
-- 3. Guards
-- ===========================================================================

create function authz.spm_no_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  raise exception '% rows cannot be deleted', tg_table_name using errcode = '42501';
end;
$$;

-- Facts are fixed at create; only the void columns move, once.
create function authz.spm_payment_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_mutable text[] := array['voided_by', 'voided_at', 'void_reason', 'row_version', 'updated_at'];
begin
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception 'payment made facts are immutable' using errcode = '42501';
  end if;
  if old.voided_at is not null and (new.voided_at is distinct from old.voided_at or new.voided_by is distinct from old.voided_by
                                    or new.void_reason is distinct from old.void_reason) then
    raise exception 'a voided payment made stays voided' using errcode = '42501';
  end if;
  return new;
end;
$$;

create function authz.spm_evidence_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if (to_jsonb(new) - array['status', 'updated_at', 'stored_at'])
     is distinct from (to_jsonb(old) - array['status', 'updated_at', 'stored_at'])
     or (old.status in ('stored', 'removed') and new.status is distinct from old.status and new.status <> 'removed') then
    raise exception 'payment made evidence identity is immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger supplier_payment_made_evidence_a_no_delete before delete on public.supplier_payment_made_evidence
  for each row execute function authz.spm_no_delete();
create trigger supplier_payment_made_evidence_b_guard before update on public.supplier_payment_made_evidence
  for each row execute function authz.spm_evidence_guard();
create trigger supplier_payments_made_a_no_delete before delete on public.supplier_payments_made
  for each row execute function authz.spm_no_delete();
create trigger supplier_payments_made_b_guard before update on public.supplier_payments_made
  for each row execute function authz.spm_payment_guard();

revoke all on function authz.spm_no_delete(), authz.spm_payment_guard(), authz.spm_evidence_guard()
from public, anon, authenticated, service_role;

-- ===========================================================================
-- 4. Row level security: no permissive policy, no table privilege.
-- ===========================================================================

do $$
declare
  t text;
begin
  foreach t in array array['supplier_payment_made_evidence', 'supplier_payments_made'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy require_valid_session on public.%I as restrictive for all to authenticated
         using ((select authz.session_valid())) with check ((select authz.session_valid()))', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
  end loop;
end;
$$;

commit;
