-- TripNavigate CRM - issues batch 6 (bills, implementer B), 4 of 17: bills
-- per group, schema.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (rows "…0600 to …0660", from BL 0300
-- to 0360; frozen 16 December 2026). Ported unchanged from branch
-- claude/billing (bc7c8445) file 20261215000300_bill_docs_schema.sql
-- (billing build plan sections 1.2, 1.3, 1.4, 1.7, revised by
-- declutter-build-2026-12-03/bl-brief.md; billing build contract sections 1.3
-- and 4 "Agent B", 3 December 2026). Only the file numbers in comments and
-- marks are renumbered (BL 01xx -> 04xx, BL 02xx -> 05xx, BL 03xx -> 06xx,
-- BL 05xx -> 07xx); lines changed against main carry "Billing (<new number>)".
--
-- Needs (earlier in the same release): the lead's 20261221000400..0430
-- (accounts_settings.bill_pilot_branch_ids, authz.bill_pilot_branch_ids, the
-- hold_reasons check) and 20261221000500 (public.deal_bill_groups; the
-- foreign key below needs deal_bill_groups(id)).
--
-- What changes:
--   1. customer_documents columns: bill_group_id, svc_code, cost_paise,
--      cost_state (known | not_known | not_shown), cost_checked_by,
--      cost_checked_at, service_change_id (credit notes of a service removal;
--      kept as built, unused until the credit note screens are built). All
--      nullable, no default: no table rewrite, every existing row stays a
--      Deal-level document (bill_group_id null) and passes every new check.
--   2. Number check widened: <prefix>-ADV-<n> | <prefix>-INV-<n> |
--      <prefix>-CN-<n> (as before) | <prefix>-<SVC>-INV-<n> | <prefix>-<SVC>-CN-<n>.
--      Every existing number still matches.
--   3. One Invoice draft per Deal (customer_documents_one_invoice_draft,
--      20261204000200:156) becomes: one Deal-level Invoice draft per Deal
--      (bill_group_id is null, as before), one Invoice draft per bill group,
--      one released Invoice per bill group.
--   4. (none) The hold_reasons check is the lead's 20261221000430.
--   5. customer_document_group_counters (last number per Deal, service code
--      and kind; forward-only guard like customer_document_counters).
--   6. customer_document_cost_checks (append-only "Mark cost as checked" rows).
--   7. authz.customer_documents_guard replaced. Body from
--      20261204000200_customer_documents_schema.sql:182 (the newest
--      definition; sorted search of all migrations on 17 December 2026): the
--      new identity columns are fixed; on a released document only the cost
--      columns may change besides the Tally link (the bill total never
--      changes).
--
-- Not behind a switch: a schema only; nothing writes the new columns while
-- the bill pilot list is empty (every bill switch Off).
--
-- Refusal tokens: none (guards raise 42501 with a plain message).
-- Audit: none here (the commands of 20261221000620 audit).
-- Rollback (forward-only): a NEW migration restoring
-- authz.customer_documents_guard from 20261204000200:182 and the old draft
-- index; columns and tables stay (never read by older code). Never delete
-- rows.
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. customer_documents columns
-- ===========================================================================

alter table public.customer_documents
  add column bill_group_id uuid,
  add column svc_code text constraint customer_documents_svc_code_check
    check (svc_code is null or svc_code in ('PKG', 'FLT', 'HTL', 'VIS', 'PPT', 'TRF', 'ACT')),
  add column cost_paise bigint constraint customer_documents_cost_paise_check
    check (cost_paise is null or cost_paise between 0 and 999999999999),
  add column cost_state text constraint customer_documents_cost_state_check
    check (cost_state is null or cost_state in ('known', 'not_known', 'not_shown')),
  add column cost_checked_by uuid references public.staff_profiles (user_id),
  add column cost_checked_at timestamptz,
  add column service_change_id uuid;

alter table public.customer_documents
  add constraint customer_documents_bill_group_fk foreign key (bill_group_id) references public.deal_bill_groups (id),
  add constraint customer_documents_group_code
    check ((bill_group_id is null) = (svc_code is null)),
  add constraint customer_documents_group_kind
    check (bill_group_id is null or kind in ('invoice', 'credit_note')),
  add constraint customer_documents_group_cost
    check (bill_group_id is not null or (cost_state is null and cost_paise is null and cost_checked_at is null)),
  add constraint customer_documents_group_invoice_cost
    check (bill_group_id is null or kind <> 'invoice' or cost_state is not null),
  add constraint customer_documents_cost_known
    check ((cost_paise is not null) = (cost_state is not distinct from 'known')),
  add constraint customer_documents_cost_checked
    check ((cost_checked_by is null) = (cost_checked_at is null)),
  add constraint customer_documents_service_change_cn
    check (service_change_id is null or kind = 'credit_note');

-- 2. Number check (20261204000200:94, auto-named customer_documents_number_check).
alter table public.customer_documents drop constraint customer_documents_number_check;
alter table public.customer_documents
  add constraint customer_documents_number_check
    check (number ~ '^.{1,40}-(ADV|((PKG|FLT|HTL|VIS|PPT|TRF|ACT)-)?(INV|CN))-[0-9]{1,4}$'),
  add constraint customer_documents_group_number
    check (bill_group_id is null or number is null or number ~ ('-' || svc_code || '-(INV|CN)-[0-9]{1,4}$'));

-- 3. Draft and release uniqueness.
drop index public.customer_documents_one_invoice_draft;
create unique index customer_documents_one_invoice_draft on public.customer_documents (deal_id)
  where kind = 'invoice' and status = 'draft' and bill_group_id is null;
create unique index customer_documents_one_group_draft on public.customer_documents (bill_group_id)
  where kind = 'invoice' and status = 'draft' and bill_group_id is not null;
create unique index customer_documents_one_group_released on public.customer_documents (bill_group_id)
  where kind = 'invoice' and status = 'released' and bill_group_id is not null;
create index customer_documents_bill_group_idx on public.customer_documents (bill_group_id, kind, status)
  where bill_group_id is not null;
create index customer_documents_service_change_idx on public.customer_documents (service_change_id)
  where service_change_id is not null;
create index customer_documents_cost_checked_by_idx on public.customer_documents (cost_checked_by)
  where cost_checked_by is not null;

comment on column public.customer_documents.bill_group_id is
  'Billing (20261221000600): the bill group of a per-service Invoice / Credit Note (null = Deal-level document, Phase 2/3 rule).';
comment on column public.customer_documents.cost_paise is
  'Billing (20261221000600): the desks'' agreed or committed cost of the group when the bill was made, or as last checked by Accounts. Staff-only; never in the content, the PDF or a desk read.';
comment on column public.customer_documents.cost_state is
  'Billing (20261221000600): known | not_known (not recorded when the bill was made) | not_shown (package bill).';

-- ===========================================================================
-- 4. Hold reasons: moved to the lead's 20261221000430_bill_hold_codes.sql
--    (14 codes; batch 6 drops prices_do_not_add_up). Nothing here.
-- ===========================================================================

-- ===========================================================================
-- 5. Group counters
-- ===========================================================================

create table public.customer_document_group_counters (
  deal_id uuid not null references public.deals (id),
  svc_code text not null check (svc_code in ('PKG', 'FLT', 'HTL', 'VIS', 'PPT', 'TRF', 'ACT')),
  kind text not null check (kind in ('invoice', 'credit_note')),
  last_no integer not null default 0 check (last_no between 0 and 9999),
  primary key (deal_id, svc_code, kind)
);
comment on table public.customer_document_group_counters is
  'Billing (20261221000600): last released bill number per Deal, service code and kind (row locked at release). The Deal''s number prefix stays on customer_document_counters. No table grant.';

create function authz.customer_document_group_counters_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'document counters cannot be deleted' using errcode = '42501';
  end if;
  if new.deal_id is distinct from old.deal_id or new.svc_code is distinct from old.svc_code
     or new.kind is distinct from old.kind or new.last_no < old.last_no then
    raise exception 'document counters only move forward' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger customer_document_group_counters_a_guard before update or delete on public.customer_document_group_counters
  for each row execute function authz.customer_document_group_counters_guard();

-- ===========================================================================
-- 6. "Mark cost as checked" rows
-- ===========================================================================

create table public.customer_document_cost_checks (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null,
  deal_id uuid not null,
  document_id uuid not null,
  cost_state text not null check (cost_state in ('known', 'not_known')),
  cost_paise bigint check (cost_paise is null or cost_paise between 0 and 999999999999),
  checked_by uuid not null references public.staff_profiles (user_id),
  checked_at timestamptz not null default now(),
  request_id uuid not null,
  foreign key (legal_entity_id, deal_id, document_id) references public.customer_documents (legal_entity_id, deal_id, id),
  unique (legal_entity_id, request_id),
  check ((cost_paise is not null) = (cost_state = 'known'))
);
create index customer_document_cost_checks_document_idx on public.customer_document_cost_checks
  (legal_entity_id, deal_id, document_id, checked_at desc);
create index customer_document_cost_checks_checked_by_idx on public.customer_document_cost_checks (checked_by);
comment on table public.customer_document_cost_checks is
  'Billing (20261221000600): who marked a bill''s cost as checked, when, and the cost seen. Append-only. No table grant.';

create trigger customer_document_cost_checks_append_only before update or delete on public.customer_document_cost_checks
  for each row execute function authz.finance_append_only();

-- ===========================================================================
-- 7. Guard (replaces 20261204000200_customer_documents_schema.sql:181)
-- ===========================================================================

create or replace function authz.customer_documents_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_fixed text[] := array['id', 'legal_entity_id', 'branch_id', 'deal_id', 'kind', 'receipt_id', 'refund_request_id',
    'credits_document_id', 'replaces_document_id', 'created_by', 'created_at', 'request_id',
    -- Billing (20261221000600): the bill group, its code and the removal are identity.
    'bill_group_id', 'svc_code', 'service_change_id'];
  v_frozen text[] := array['number', 'seq', 'content', 'content_sha256', 'source_hash', 'total_paise', 'warnings', 'issue_date',
    'basis_version_id', 'released_by', 'released_at', 'release_request_id', 'refreshed_at', 'replace_reason'];
  -- Billing (20261221000600): what "Mark cost as checked" may change on a released bill.
  v_cost text[] := array['cost_paise', 'cost_state', 'cost_checked_by', 'cost_checked_at'];
  v_old jsonb := to_jsonb(old);
  v_new jsonb := to_jsonb(new);
  k text;
begin
  if tg_op = 'DELETE' then
    raise exception 'customer documents cannot be deleted' using errcode = '42501';
  end if;
  foreach k in array v_fixed loop
    if (v_old -> k) is distinct from (v_new -> k) then
      raise exception 'customer document identity is immutable' using errcode = '42501';
    end if;
  end loop;
  if new.row_version <> old.row_version + 1 then
    raise exception 'customer document row version must step by one' using errcode = '42501';
  end if;
  if new.status is distinct from old.status and not (
       (old.status = 'draft' and new.status in ('released', 'discarded'))
       or (old.status = 'released' and new.status in ('replaced', 'cancelled'))) then
    raise exception 'customer document status move not allowed' using errcode = '42501';
  end if;
  if old.status <> 'draft' then
    foreach k in array v_frozen loop
      if (v_old -> k) is distinct from (v_new -> k) then
        raise exception 'released customer document content is immutable' using errcode = '42501';
      end if;
    end loop;
    -- LD18: after release the Tally GST invoice link only goes from none to one, on a released document.
    if new.tally_invoice_id is distinct from old.tally_invoice_id
       and not (old.status = 'released' and new.status = 'released' and old.tally_invoice_id is null and new.tally_invoice_id is not null) then
      raise exception 'released customer document Tally link may only be added once' using errcode = '42501';
    end if;
    if old.status in ('replaced', 'cancelled', 'discarded')
       and (v_new - array['updated_at', 'row_version']) is distinct from (v_old - array['updated_at', 'row_version']) then
      raise exception 'ended customer documents are final' using errcode = '42501';
    end if;
    -- Billing (20261221000600): the cost columns may also change while released (never the total or content).
    if old.status = 'released' and new.status = 'released'
       and (v_new - (array['updated_at', 'row_version', 'tally_invoice_id'] || v_cost))
           is distinct from (v_old - (array['updated_at', 'row_version', 'tally_invoice_id'] || v_cost)) then
      raise exception 'released customer document is immutable' using errcode = '42501';
    end if;
  end if;
  return new;
end;
$$;

-- ===========================================================================
-- 8. Row level security: no permissive policy, no table privilege
-- ===========================================================================

do $$
declare
  t text;
begin
  foreach t in array array['customer_document_group_counters', 'customer_document_cost_checks'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy require_valid_session on public.%I as restrictive for all to authenticated
         using ((select authz.session_valid())) with check ((select authz.session_valid()))', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
  end loop;
end;
$$;

revoke all on function authz.customer_document_group_counters_guard() from public, anon, authenticated, service_role;

commit;
