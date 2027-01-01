-- TripNavigate CRM - payment approval (PA), migration 2 of 7: schema.
--
-- Contract: docs/implementation/crm-issues-2026-12-12/contract-batch3-payments.md
-- sections 3, 5.1 and 6.2.
--
-- What changes (all loosen or add; no row is rewritten):
--   1. public.supplier_payment_requests
--      - approval_flow boolean not null default false (constant default): the
--        request knows its own model, fixed at create (drain rule).
--      - proforma_evidence_id: drop not null (already nullable since
--        20261201000200_flight_money.sql:200; kept for the record).
--      - supplier_payment_requests_proforma_basis (20261201000200:204) is
--        replaced: an approval_flow request may have no bill. Deviation from
--        the contract text, which did not name this flight-era check; without
--        it "bill optional" (contract 6.3) cannot hold.
--      - The old unnamed "paid facts" check (20261130000200:156-158) is found
--        by its definition and dropped (raises if none or more than one), and
--        supplier_payment_requests_paid_facts takes its place: the old rule for
--        legacy rows; approval_flow rows keep their payment facts on the
--        linked supplier_payments_made row.
--      - supplier_payment_requests_flow_shape: approval_flow rows are routed to
--        the Manager, are never Flight batches and are never verified.
--      - Index supplier_payment_requests_flow_idx for the new lists.
--   2. authz.sm_payment_guard(): re-created from
--      20261130000200_supplier_money.sql:263-281 (never re-created since).
--      approval_flow rows: paid only with a live linked payment made; paid
--      back to approved (a void) only without one. Changed lines are marked
--      "PA (20261218000200)".
--   3. public.supplier_payments_made.payment_request_id (+ live unique key,
--      index, shape check) and public.supplier_payment_made_evidence
--      .payment_request_id (+ index). Null on every existing row.
--
-- The existing guards of both payment-made tables compare whole rows, so the
-- new columns are fixed at insert with no guard change.
--
-- Rollback (forward-only): a NEW migration. With the switch Off no row gets
-- approval_flow = true or a payment_request_id.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Supplier payment requests
-- ===========================================================================

alter table public.supplier_payment_requests
  add column approval_flow boolean not null default false;
comment on column public.supplier_payment_requests.approval_flow is
  'True: created under supplier payment approval (the Manager approves, Accounts pays through supplier_payment_request_pay). Fixed at create.';

alter table public.supplier_payment_requests alter column proforma_evidence_id drop not null;

alter table public.supplier_payment_requests drop constraint supplier_payment_requests_proforma_basis;
alter table public.supplier_payment_requests add constraint supplier_payment_requests_proforma_basis
  check (flight_batch_id is not null or proforma_evidence_id is not null or approval_flow);

do $$
declare
  v_names text[];
begin
  select array_agg(con.conname) into v_names
  from pg_constraint con
  where con.conrelid = 'public.supplier_payment_requests'::regclass and con.contype = 'c'
    and pg_get_constraintdef(con.oid) like '%payment_proof_evidence_id IS NOT NULL%'
    and pg_get_constraintdef(con.oid) like '%recorded_by IS NOT NULL%';
  if coalesce(array_length(v_names, 1), 0) <> 1 then
    raise exception 'PA: expected one paid-facts check on supplier_payment_requests, found %', coalesce(array_length(v_names, 1), 0);
  end if;
  execute format('alter table public.supplier_payment_requests drop constraint %I', v_names[1]);
end;
$$;

alter table public.supplier_payment_requests
  add constraint supplier_payment_requests_paid_facts check (
    (status in ('paid', 'verified')) = (recorded_by is not null and recorded_at is not null)
    and (approval_flow or status not in ('paid', 'verified')
         or (paid_on is not null and payment_mode is not null and bank_reference is not null
             and payment_proof_evidence_id is not null and bank_revision_no is not null))),
  add constraint supplier_payment_requests_flow_shape check (
    not approval_flow or (route = 'manager' and flight_batch_id is null and status <> 'verified' and verified_by is null));

create index supplier_payment_requests_flow_idx on public.supplier_payment_requests (legal_entity_id, status, due_date)
  where approval_flow;

-- ===========================================================================
-- 2. Request guard (from 20261130000200_supplier_money.sql:263-281)
-- ===========================================================================

create or replace function authz.sm_payment_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_mutable text[] := array['status', 'return_reason', 'decided_by', 'decided_at', 'approved_by', 'approved_at',
    'cancelled_by', 'cancelled_at', 'paid_on', 'payment_mode', 'bank_reference', 'payment_proof_evidence_id',
    'bank_revision_no', 'recorded_by', 'recorded_at', 'verified_by', 'verified_at', 'row_version', 'updated_at'];
  v_live boolean;  -- PA (20261218000200)
begin
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception 'supplier payment request facts are immutable' using errcode = '42501';
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'pending' and new.status in ('approved', 'returned', 'cancelled'))
    or (old.status = 'approved' and new.status in ('paid', 'returned'))
    or (old.status = 'paid' and new.status = 'approved' and new.approval_flow)  -- PA (20261218000200): a voided payment returns the request
    or (old.status = 'paid' and new.status = 'verified')) then
    raise exception 'supplier payment request status cannot move this way' using errcode = '42501';
  end if;
  -- PA (20261218000200): an approval-flow request is paid only through its
  -- linked payment made, and goes back to approved only when that is voided.
  if new.approval_flow and new.status is distinct from old.status
     and (new.status = 'paid' or (old.status = 'paid' and new.status = 'approved')) then  -- PA (20261218000200)
    v_live := exists (select 1 from public.supplier_payments_made m
                      where m.payment_request_id = new.id and m.voided_at is null);  -- PA (20261218000200)
    if (new.status = 'paid') <> v_live then  -- PA (20261218000200)
      raise exception 'supplier payment request status cannot move this way' using errcode = '42501';  -- PA (20261218000200)
    end if;  -- PA (20261218000200)
  end if;  -- PA (20261218000200)
  return new;
end;
$$;

-- ===========================================================================
-- 3. Payments made and their proof files
-- ===========================================================================

alter table public.supplier_payments_made
  add column payment_request_id uuid references public.supplier_payment_requests (id),
  add constraint supplier_payments_made_request_purchase check (payment_request_id is null
    or (department = 'purchase' and supplier_id is not null
        and coalesce(char_length(btrim(reference)), 0) between 4 and 120
        and payment_mode in ('bank_transfer', 'upi', 'cheque')));
comment on column public.supplier_payments_made.payment_request_id is
  'Payment approval (PA): the approved Purchase payment request this payment pays (recorded by Accounts). Null for a payment the desk recorded itself.';
create unique index supplier_payments_made_request_live_key on public.supplier_payments_made (payment_request_id)
  where payment_request_id is not null and voided_at is null;
create index supplier_payments_made_request_idx on public.supplier_payments_made (payment_request_id)
  where payment_request_id is not null;

alter table public.supplier_payment_made_evidence
  add column payment_request_id uuid references public.supplier_payment_requests (id);
comment on column public.supplier_payment_made_evidence.payment_request_id is
  'Payment approval (PA): a proof uploaded by Accounts for this approved payment request. Read only by Accounts, the branch Manager and Super Admin.';
create index supplier_payment_made_evidence_request_idx on public.supplier_payment_made_evidence (payment_request_id)
  where payment_request_id is not null;

commit;
