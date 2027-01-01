-- TripNavigate CRM - issues batch 6 (bills, implementer B), 1 of 17: bill
-- groups, schema.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 7 (row "…0500", from BL 0200) and D8
-- (frozen 16 December 2026). Ported from branch claude/billing (bc7c8445)
-- file 20261215000200_bill_groups_schema.sql, written 3 December 2026 for
-- implementation/billing-2026-11-19/build-plan.md sections 1.2, 2 and 3.1 as
-- revised by implementation/declutter-build-2026-12-03/bl-brief.md. Words: a
-- "bill group" is the thing one bill covers: the Deal's package, or one
-- separately billed service (one ticket booking, one hotel booking, the
-- Deal's visa applicants, ...).
--
-- Changes against BL 0200 (issues batch 6, owner Q10 of 16 December 2026: the
-- Deal total is the sum of the per-service selling prices; no typed split):
--   * public.bill_group_prices, its guard authz.bill_prices_guard and its
--     indexes are NOT created (D8). A bill group's total now comes from the
--     per-service selling lines of implementer A
--     (booking_version_service_prices, less booking_version_service_discounts;
--     authz.bill_price_lines in 20261221000510).
--   * authz.bill_service_prices_on is NOT created (D7: the company-wide
--     workflow switch service_prices replaces the per-branch price box).
--   Everything else is the BL 0200 text.
--
-- What changes (additive only; nothing existing is altered):
--   1. public.deal_bill_groups: identity of one bill group of a Deal. Number
--      per Deal (group_no), kind (package, flight, hotel, visa, passport,
--      transfer, activity), service code (PKG, FLT, HTL, VIS, PPT, TRF, ACT),
--      grouping key (section 2 of the billing plan: 'PKG', 'FLT', 'FLT:<item>',
--      'HTL:<item>', 'VIS', 'PPT', 'TRF', 'ACT'), who and when. No money.
--      Never deleted, never changed.
--   2. public.bill_group_members: which service items a group covers in one
--      booking version. Unique on (booking version, service item): a service
--      item is in exactly one group per version. This is the structural rule
--      that stops one service being billed twice (billing plan 1.2, risk R1).
--   3. public.bill_version_options: per booking version, whether the Deal's
--      flights are one ticket booking (default) or one ticket booking per
--      flight row (owner answer 2, 24 November 2026), and the moment the
--      version's grouping was frozen by the bill engine (set by
--      authz.bill_groups_freeze, 20261221000510).
--   4. Guards: groups and options identity never change; members change only
--      while the version's grouping is not frozen; the flight choice changes
--      only on a draft. Nothing is deleted except members of an unfrozen
--      version.
--   5. Row level security on, the restrictive valid-session policy, no table
--      privilege for anyone: every read and write goes through the security
--      definer functions of 20261221000510 and later.
--
-- Not behind a switch: a schema only. Nothing writes these tables until a
-- billing command or the bill engine runs; with every bill switch Off nothing
-- behaves differently.
--
-- Refusal tokens: none (guards raise 42501 with a plain message).
-- Rollback (forward-only): leave the tables (empty while the bill switches are
-- Off); a NEW migration revoking execute on public.bill_flights_separate_save
-- (20261221000520).
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Bill groups
-- ===========================================================================

create table public.deal_bill_groups (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null references public.legal_entities (id),
  branch_id uuid not null,
  deal_id uuid not null,
  group_no integer not null check (group_no between 1 and 999),
  group_kind text not null
    check (group_kind in ('package', 'flight', 'hotel', 'visa', 'passport', 'transfer', 'activity')),
  svc_code text not null check (svc_code in ('PKG', 'FLT', 'HTL', 'VIS', 'PPT', 'TRF', 'ACT')),
  -- Grouping key (billing plan section 2): one key per kind, or one per item
  -- for hotels billed alone and for flights sold as separate ticket bookings.
  group_key text not null check (group_key ~ '^(PKG|FLT|HTL|VIS|PPT|TRF|ACT)(:[0-9a-f-]{36})?$'),
  -- Null when the bill engine (a worker without a person) made the group.
  created_by uuid references public.staff_profiles (user_id),
  created_at timestamptz not null default now(),
  foreign key (legal_entity_id, branch_id, deal_id) references public.deals (legal_entity_id, branch_id, id),
  unique (deal_id, group_no),
  unique (legal_entity_id, id),
  unique (legal_entity_id, deal_id, id),
  constraint deal_bill_groups_code_matches_kind check (svc_code = case group_kind
    when 'package' then 'PKG' when 'flight' then 'FLT' when 'hotel' then 'HTL' when 'visa' then 'VIS'
    when 'passport' then 'PPT' when 'transfer' then 'TRF' else 'ACT' end),
  constraint deal_bill_groups_key_matches_code check (split_part(group_key, ':', 1) = svc_code),
  -- Only hotels and flights are ever grouped per item.
  constraint deal_bill_groups_item_key_kinds check (group_key !~ ':' or group_kind in ('hotel', 'flight'))
);
create index deal_bill_groups_deal_key_idx on public.deal_bill_groups (deal_id, group_key, group_no desc);
create index deal_bill_groups_entity_deal_idx on public.deal_bill_groups (legal_entity_id, branch_id, deal_id);
create index deal_bill_groups_created_by_idx on public.deal_bill_groups (created_by) where created_by is not null;
comment on table public.deal_bill_groups is
  'Billing (issues batch 6, 20261221000500): one bill group of a Deal (the package, or one separately billed service). Identity only, no money. Never changed or deleted. No table grant.';
comment on column public.deal_bill_groups.group_key is
  'Grouping key (billing plan section 2): PKG, FLT (all flights as one ticket booking), FLT:<service item> (one ticket booking per flight row), HTL:<service item> (hotels billed alone), VIS, PPT, TRF, ACT. A key may own several groups over time: a service added after its group was billed forms a new group (except the package).';

-- ===========================================================================
-- 2. Members: which items a group covers in one booking version
-- ===========================================================================

create table public.bill_group_members (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null,
  deal_id uuid not null,
  bill_group_id uuid not null,
  booking_version_id uuid not null,
  service_item_id uuid not null,
  created_at timestamptz not null default now(),
  foreign key (legal_entity_id, deal_id, bill_group_id) references public.deal_bill_groups (legal_entity_id, deal_id, id),
  foreign key (legal_entity_id, deal_id, booking_version_id) references public.booking_versions (legal_entity_id, deal_id, id),
  -- A planned item removed from a draft (public.service_item_remove) takes
  -- its draft membership with it; a frozen membership refuses (guard).
  foreign key (legal_entity_id, service_item_id) references public.service_items (legal_entity_id, id) on delete cascade,
  -- The structural rule: a service item is in exactly one group per version.
  constraint bill_group_members_one_group_per_item unique (booking_version_id, service_item_id)
);
create index bill_group_members_group_version_idx on public.bill_group_members (bill_group_id, booking_version_id);
create index bill_group_members_item_idx on public.bill_group_members (service_item_id);
create index bill_group_members_entity_deal_version_idx on public.bill_group_members (legal_entity_id, deal_id, booking_version_id);
create index bill_group_members_entity_item_idx on public.bill_group_members (legal_entity_id, service_item_id);
comment on table public.bill_group_members is
  'Billing (issues batch 6, 20261221000500): the service items a bill group covers in one booking version. One group per item per version (unique). Derived by authz.bill_groups_sync; fixed once the version''s grouping is frozen by the bill engine. No table grant.';

-- B6 (20261221000500): BL 0200 section 3 (public.bill_group_prices, the typed
-- selling price of a separately billed group) is not created (contract D8).

-- ===========================================================================
-- 3. Per-version options
-- ===========================================================================

create table public.bill_version_options (
  booking_version_id uuid primary key,
  legal_entity_id uuid not null,
  deal_id uuid not null,
  -- Null: not chosen on this version (the nearest earlier version's choice,
  -- else one ticket booking for all flights).
  flights_separate boolean,
  flights_set_by uuid references public.staff_profiles (user_id),
  flights_set_at timestamptz,
  -- Set once by authz.bill_groups_freeze (the bill engine); members then stay.
  groups_frozen_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (legal_entity_id, deal_id, booking_version_id) references public.booking_versions (legal_entity_id, deal_id, id),
  constraint bill_version_options_flights_together check ((flights_separate is null) = (flights_set_at is null))
);
create index bill_version_options_entity_deal_idx on public.bill_version_options (legal_entity_id, deal_id, booking_version_id);
create index bill_version_options_flights_set_by_idx on public.bill_version_options (flights_set_by) where flights_set_by is not null;
comment on table public.bill_version_options is
  'Billing (issues batch 6, 20261221000500): per booking version, how the flights were sold (one ticket booking or one per flight row) and when the version''s bill grouping was frozen by the bill engine. No table grant.';

-- ===========================================================================
-- 4. Guards
-- ===========================================================================

create function authz.bill_groups_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'bill groups are never changed or deleted' using errcode = '42501';
end;
$$;

-- Members follow the derived grouping until the bill engine freezes it.
create function authz.bill_members_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    raise exception 'bill group members are never changed' using errcode = '42501';
  end if;
  if exists (select 1 from public.bill_version_options o
             where o.booking_version_id = case when tg_op = 'DELETE' then old.booking_version_id else new.booking_version_id end
               and o.groups_frozen_at is not null) then
    raise exception 'the bill grouping of this booking version is frozen' using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

-- B6 (20261221000500): authz.bill_prices_guard of BL 0200 is not created (no price table).

create function authz.bill_options_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'bill version options are never deleted' using errcode = '42501';
  end if;
  if new.booking_version_id is distinct from old.booking_version_id or new.legal_entity_id is distinct from old.legal_entity_id
     or new.deal_id is distinct from old.deal_id or new.created_at is distinct from old.created_at then
    raise exception 'bill version options identity is immutable' using errcode = '42501';
  end if;
  if old.groups_frozen_at is not null and new.groups_frozen_at is distinct from old.groups_frozen_at then
    raise exception 'a frozen bill grouping stays frozen' using errcode = '42501';
  end if;
  if (new.flights_separate is distinct from old.flights_separate or new.flights_set_at is distinct from old.flights_set_at)
     and not exists (select 1 from public.booking_versions v where v.id = new.booking_version_id and v.status = 'draft') then
    raise exception 'the flight ticket choice changes only on a booking draft' using errcode = '42501';
  end if;
  return new;
end;
$$;

create trigger deal_bill_groups_a_guard before update or delete on public.deal_bill_groups
  for each row execute function authz.bill_groups_guard();
create trigger bill_group_members_a_guard before insert or update or delete on public.bill_group_members
  for each row execute function authz.bill_members_guard();
create trigger bill_version_options_a_guard before update or delete on public.bill_version_options
  for each row execute function authz.bill_options_guard();

revoke all on function authz.bill_groups_guard(), authz.bill_members_guard(), authz.bill_options_guard()
from public, anon, authenticated, service_role;

-- ===========================================================================
-- 5. Row level security: no permissive policy, no table privilege.
-- ===========================================================================

do $$
declare
  t text;
begin
  foreach t in array array['deal_bill_groups', 'bill_group_members', 'bill_version_options'] loop  -- B6 (20261221000500): no bill_group_prices
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy require_valid_session on public.%I as restrictive for all to authenticated
         using ((select authz.session_valid())) with check ((select authz.session_valid()))', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
  end loop;
end;
$$;

-- B6 (20261221000500): BL 0200 section 7 (authz.bill_service_prices_on) is not
-- created (contract D7: the workflow switch service_prices decides pricing).

commit;
