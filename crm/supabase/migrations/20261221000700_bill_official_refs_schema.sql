-- TripNavigate CRM - issues batch 6 (bills, implementer B), 12 of 17: official
-- invoice numbers of bills, schema.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (frozen 16 December 2026). Ported
-- from branch claude/billing (bc7c8445) file 20261215000500_bill_official_refs_schema.sql.
-- File numbers renumbered (BL 01xx -> 2026122100 04xx, 02xx -> 05xx,
-- 03xx -> 06xx, 05xx -> 07xx); branch lines changed against main carry
-- "Billing (<new number>)".
-- Changes against the branch: none (only the comments). Not behind a switch
-- of its own: the official-number commands refuse while customer documents
-- are Off and act only on bills of a bill group.
--
-- Branch header (3 December 2026), renumbered:
--
-- TripNavigate CRM - billing (release 2), S4 agent D: official invoice numbers
-- and the pilot check, schema.
--
-- Plan: implementation/billing-2026-11-19/build-plan.md sections 1.2 (rows
-- customer_document_official_refs and deal_tally_invoices), 3.3 (the field for
-- the official invoice number) and 3.4 (Pilot check, "Official invoices
-- without a CRM bill"); implementation/declutter-build-2026-12-03/bl-brief.md
-- (numbers 20261215..., D owns 0500..0560). Owner answers of 24 November
-- 2026 (Q2 a, Q10 a) and 3 December 2026 (button "Add invoice number from
-- billing tool").
--
-- What changes (additive only; nothing existing is altered in behaviour):
--   1. public.deal_tally_invoices gains two optional facts of the official
--      invoice: official_total_paise (the total printed on it, typed by
--      Accounts, used only to compare) and source_note (1 to 300 characters).
--      Both are null on every existing row and on rows the existing Tally
--      command writes. The existing guard (20261203000200:270) already makes
--      every column outside its mutable list immutable, so both are fixed at
--      insert. A unique index (legal_entity_id, deal_id, id) is added so a
--      link can prove by foreign key that the official invoice belongs to the
--      bill's Deal.
--   2. public.customer_document_official_refs: one row per link between a
--      released bill (Invoice or Credit Note) and an official invoice
--      (kind 'linked'), or one "No official invoice for this bill" mark with
--      its reason (kind 'no_official'). Many-to-many: several official
--      numbers per bill and one official number for several bills of the same
--      Deal. A wrong link is withdrawn with a reason, never erased.
--   3. public.bill_pilot_official_extras: official invoices of a branch that
--      have no CRM bill (train, bus, insurance or miscellaneous; Deal not in
--      the CRM; booked before the pilot; other), with the total, a reason code
--      and an optional note (required for 'other'). Unique per company and
--      financial year while active, like deal_tally_invoices.
--   4. Guards: no row is ever deleted; facts never change; only the withdraw
--      columns move, once (active -> withdrawn); row_version steps by one.
--   5. Row level security on, the restrictive valid-session policy, no table
--      privilege for anyone: every read and write goes through the security
--      definer functions of 20261221000710..0550.
--   6. Indexes on every foreign key and on the read paths (bill, official
--      invoice, branch and month).
--
-- Not behind a switch: a schema only. The commands that write these tables
-- refuse while customer documents are Off (documents_off), so nothing behaves
-- differently until the owner switches bills on.
--
-- Rollback (forward-only): leave the tables and columns (empty and null while
-- the switch is Off); a NEW migration revoking execute on the commands of
-- 20261221000710 and 20261221000730.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. deal_tally_invoices: official total and source note
-- ===========================================================================

alter table public.deal_tally_invoices
  add column official_total_paise bigint check (official_total_paise is null or official_total_paise >= 0),
  add column source_note text check (source_note is null or (length(source_note) between 1 and 300 and source_note !~ '[[:cntrl:]]'));

comment on column public.deal_tally_invoices.official_total_paise is
  'Billing S4: total printed on the official invoice, typed by Accounts (optional, whole paise). Used only to compare with the CRM bill. Immutable after insert.';
comment on column public.deal_tally_invoices.source_note is
  'Billing S4: optional note on where the official invoice came from (1 to 300 characters). Immutable after insert.';

-- Target of the composite foreign key of customer_document_official_refs.
create unique index deal_tally_invoices_entity_deal_id_key on public.deal_tally_invoices (legal_entity_id, deal_id, id);

-- ===========================================================================
-- 2. customer_document_official_refs
-- ===========================================================================

create table public.customer_document_official_refs (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null,
  branch_id uuid not null,
  deal_id uuid not null,
  document_id uuid not null,
  kind text not null check (kind in ('linked', 'no_official')),
  tally_invoice_id uuid,
  -- Why the official total differs from the CRM bill (kind 'linked' only).
  difference_reason text check (difference_reason is null
    or (length(difference_reason) between 10 and 300 and difference_reason !~ '[[:cntrl:]]')),
  -- "No official invoice for this bill" (kind 'no_official' only).
  no_official_reason text check (no_official_reason is null or length(no_official_reason) between 10 and 500),
  status text not null default 'active' check (status in ('active', 'withdrawn')),
  created_by uuid not null references public.staff_profiles (user_id),
  created_at timestamptz not null default now(),
  request_id uuid not null,
  withdrawn_by uuid references public.staff_profiles (user_id),
  withdrawn_at timestamptz,
  withdraw_reason text check (withdraw_reason is null or length(withdraw_reason) between 10 and 500),
  row_version integer not null default 1 check (row_version >= 1),
  updated_at timestamptz not null default now(),
  foreign key (legal_entity_id, branch_id, deal_id) references public.deals (legal_entity_id, branch_id, id),
  foreign key (legal_entity_id, deal_id, document_id) references public.customer_documents (legal_entity_id, deal_id, id),
  -- The official invoice belongs to the bill's Deal (one official number, one Deal).
  foreign key (legal_entity_id, deal_id, tally_invoice_id) references public.deal_tally_invoices (legal_entity_id, deal_id, id),
  unique (legal_entity_id, request_id),
  check ((kind = 'linked') = (tally_invoice_id is not null)),
  check (kind = 'linked' or difference_reason is null),
  check ((kind = 'no_official') = (no_official_reason is not null)),
  check ((status = 'withdrawn') = (withdrawn_at is not null and withdrawn_by is not null and withdraw_reason is not null))
);

-- One active link per bill and official invoice; one active "no official invoice" mark per bill.
create unique index customer_document_official_refs_one_live_link on public.customer_document_official_refs (document_id, tally_invoice_id)
  where status = 'active' and kind = 'linked';
create unique index customer_document_official_refs_one_live_none on public.customer_document_official_refs (document_id)
  where status = 'active' and kind = 'no_official';

create index customer_document_official_refs_document_idx on public.customer_document_official_refs (document_id, status, created_at);
create index customer_document_official_refs_invoice_idx on public.customer_document_official_refs (tally_invoice_id)
  where tally_invoice_id is not null;
create index customer_document_official_refs_deal_idx on public.customer_document_official_refs (deal_id);
create index customer_document_official_refs_deal_fk_idx on public.customer_document_official_refs (legal_entity_id, branch_id, deal_id);
create index customer_document_official_refs_document_fk_idx on public.customer_document_official_refs (legal_entity_id, deal_id, document_id);
create index customer_document_official_refs_invoice_fk_idx on public.customer_document_official_refs (legal_entity_id, deal_id, tally_invoice_id)
  where tally_invoice_id is not null;
create index customer_document_official_refs_created_by_idx on public.customer_document_official_refs (created_by);
create index customer_document_official_refs_withdrawn_by_idx on public.customer_document_official_refs (withdrawn_by)
  where withdrawn_by is not null;
comment on table public.customer_document_official_refs is
  'Billing S4: links between a released CRM bill and the official invoice(s) made in the billing tool (many-to-many within one Deal), or a "no official invoice" mark with its reason. Withdrawn with a reason, never deleted. No table grant.';

-- ===========================================================================
-- 3. bill_pilot_official_extras
-- ===========================================================================

create table public.bill_pilot_official_extras (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null,
  branch_id uuid not null,
  -- The environment the row was written in (test stacks: synthetic only), like deals.is_synthetic.
  is_synthetic boolean not null,
  invoice_ref text not null check (length(invoice_ref) between 1 and 40 and invoice_ref ~ '^[A-Za-z0-9/ .-]+$'),
  ref_norm text generated always as (upper(regexp_replace(invoice_ref, '[^A-Za-z0-9]', '', 'g'))) stored,
  invoice_date date not null check (invoice_date >= date '2000-01-01'),
  fiscal_year text generated always as (authz.finance_fiscal_year(invoice_date)) stored,
  total_paise bigint not null check (total_paise >= 0),
  reason_code text not null check (reason_code in ('other_service', 'deal_not_in_crm', 'before_pilot', 'other')),
  note text check (note is null or (length(note) between 1 and 300 and note !~ '[[:cntrl:]]')),
  status text not null default 'active' check (status in ('active', 'withdrawn')),
  created_by uuid not null references public.staff_profiles (user_id),
  created_at timestamptz not null default now(),
  request_id uuid not null,
  withdrawn_by uuid references public.staff_profiles (user_id),
  withdrawn_at timestamptz,
  withdraw_reason text check (withdraw_reason is null or length(withdraw_reason) between 10 and 500),
  row_version integer not null default 1 check (row_version >= 1),
  updated_at timestamptz not null default now(),
  foreign key (legal_entity_id, branch_id) references public.branches (legal_entity_id, id),
  unique (legal_entity_id, request_id),
  check (ref_norm <> ''),
  check (reason_code <> 'other' or note is not null),
  check ((status = 'withdrawn') = (withdrawn_at is not null and withdrawn_by is not null and withdraw_reason is not null))
);
create unique index bill_pilot_official_extras_active_ref_key on public.bill_pilot_official_extras (legal_entity_id, ref_norm, fiscal_year)
  where status = 'active';
create index bill_pilot_official_extras_branch_month_idx on public.bill_pilot_official_extras (branch_id, invoice_date)
  where status = 'active';
create index bill_pilot_official_extras_branch_fk_idx on public.bill_pilot_official_extras (legal_entity_id, branch_id);
create index bill_pilot_official_extras_created_by_idx on public.bill_pilot_official_extras (created_by);
create index bill_pilot_official_extras_withdrawn_by_idx on public.bill_pilot_official_extras (withdrawn_by) where withdrawn_by is not null;
comment on table public.bill_pilot_official_extras is
  'Billing S4: official invoices of a pilot branch that have no CRM bill, with a reason. Unique per company and financial year while active. Withdrawn with a reason, never deleted. No table grant.';

-- ===========================================================================
-- 4. Guards (pattern of authz.deal_tally_invoices_guard, 20261203000200:270)
-- ===========================================================================

-- Shared by both tables: no delete; facts immutable; only active -> withdrawn
-- with the three withdraw columns, once; row_version steps by one.
create function authz.bill_official_rows_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  -- ref_norm and fiscal_year are generated (null in NEW of a BEFORE trigger)
  -- and follow invoice_ref / invoice_date, which stay compared.
  v_mutable text[] := array['status', 'withdrawn_by', 'withdrawn_at', 'withdraw_reason', 'row_version', 'updated_at',
    'ref_norm', 'fiscal_year'];
begin
  if tg_op = 'DELETE' then
    raise exception 'official invoice rows cannot be deleted' using errcode = '42501';
  end if;
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable)
     or old.status <> 'active' or new.status <> 'withdrawn'
     or new.row_version <> old.row_version + 1 then
    raise exception 'official invoice facts are immutable' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger customer_document_official_refs_a_guard before update or delete on public.customer_document_official_refs
  for each row execute function authz.bill_official_rows_guard();
create trigger bill_pilot_official_extras_a_guard before update or delete on public.bill_pilot_official_extras
  for each row execute function authz.bill_official_rows_guard();

-- ===========================================================================
-- 5. Row level security: no permissive policy, no table privilege.
-- ===========================================================================

do $$
declare
  t text;
begin
  foreach t in array array['customer_document_official_refs', 'bill_pilot_official_extras'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy require_valid_session on public.%I as restrictive for all to authenticated
         using ((select authz.session_valid())) with check ((select authz.session_valid()))', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
  end loop;
end;
$$;

revoke all on function authz.bill_official_rows_guard() from public, anon, authenticated, service_role;

commit;
