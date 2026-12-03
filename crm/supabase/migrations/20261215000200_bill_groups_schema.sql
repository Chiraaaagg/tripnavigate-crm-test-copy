-- TripNavigate CRM - billing S1 (slice A): bill groups and separately billed prices, schema.
--
-- Plan: docs/implementation/billing-2026-11-19/build-plan.md sections 1.2,
-- 1.4, 2 and 3.1, as revised by
-- docs/implementation/declutter-build-2026-12-03/bl-brief.md (owner,
-- 3 December 2026). Words: a "bill group" is the thing one bill covers: the
-- Deal's package, or one separately billed service (one ticket booking, one
-- hotel booking, the Deal's visa applicants, ...).
--
-- What changes (additive only; nothing existing is altered):
--   1. public.deal_bill_groups: identity of one bill group of a Deal. Number
--      per Deal (group_no), kind (package, flight, hotel, visa, passport,
--      transfer, activity), service code (PKG, FLT, HTL, VIS, PPT, TRF, ACT),
--      grouping key (section 2 of the plan: 'PKG', 'FLT', 'FLT:<item>',
--      'HTL:<item>', 'VIS', 'PPT', 'TRF', 'ACT'), who and when. No money.
--      Never deleted, never changed.
--   2. public.bill_group_members: which service items a group covers in one
--      booking version. Unique on (booking version, service item): a service
--      item is in exactly one group per version. This is the structural rule
--      that stops one service being billed twice (plan 1.2, risk R1).
--   3. public.bill_group_prices: the selling price Sales typed for a
--      separately billed group, per booking version (whole paise; null means
--      "cleared"). The package group never has a row: its total is the Deal
--      total less the typed prices (plan 1.4). Never part of
--      service_item_facts; never in any Purchase, Flight or Visa read.
--   4. public.bill_version_options: per booking version, whether the Deal's
--      flights are one ticket booking (default) or one ticket booking per
--      flight row (owner answer 2, 24 November 2026), and the moment the
--      version's grouping was frozen by the bill engine (set by
--      authz.bill_groups_freeze, 20261215000210).
--   5. Guards: groups and options identity never change; members change only
--      while the version's grouping is not frozen; prices change only while
--      the version is a draft (after Accounts approved a booking, a price
--      changes only through a change request, which is a new draft version;
--      billing plan 3.1). Nothing is deleted except members of an unfrozen
--      version and price rows of a draft.
--   6. Row level security on, the restrictive valid-session policy, no table
--      privilege for anyone: every read and write goes through the security
--      definer functions of 20261215000210 to 20261215000240.
--   7. authz.bill_service_prices_on(p_entity uuid, p_branch uuid): the one
--      place that decides whether the Book now price box is On for a branch.
--      On = accounts_settings.service_prices_enabled is true for the company
--      AND the branch is listed in accounts_settings.bill_pilot_branch_ids
--      (billing plan 1.2 and 5; bl-brief "On for the branch"). Both columns
--      belong to the lead's migration 20261215000100; they are read through
--      to_jsonb so a missing column or row reads as Off (never an error).
--      Lead: if the S0 contract fixes another rule, replace this one body.
--
-- Not behind a switch: a schema only. Nothing writes these tables until a
-- billing command or the bill engine runs; with every bill switch Off nothing
-- behaves differently.
--
-- Refusal tokens: none (guards raise 42501 with a plain message).
-- Rollback (forward-only): leave the tables; a NEW migration revoking execute
-- on the commands of 20261215000220.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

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
  -- Grouping key (plan section 2): one key per kind, or one per item for
  -- hotels billed alone and for flights sold as separate ticket bookings.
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
  'Billing S1: one bill group of a Deal (the package, or one separately billed service). Identity only, no money. Never changed or deleted. No table grant.';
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
  'Billing S1: the service items a bill group covers in one booking version. One group per item per version (unique). Derived by authz.bill_groups_sync; fixed once the version''s grouping is frozen by the bill engine. No table grant.';

-- ===========================================================================
-- 3. Typed selling prices of separately billed groups
-- ===========================================================================

create table public.bill_group_prices (
  id uuid primary key default gen_random_uuid(),
  legal_entity_id uuid not null,
  deal_id uuid not null,
  booking_version_id uuid not null,
  bill_group_id uuid not null,
  -- Whole paise, 0 or more, at most Book now's largest amount
  -- (src/lib/money.ts DEFAULT_MAX_PAISE). Null: the price was cleared on this
  -- version (it does not fall back to an earlier version's price).
  selling_paise bigint check (selling_paise is null or selling_paise between 0 and 99999999999),
  set_by uuid not null references public.staff_profiles (user_id),
  set_at timestamptz not null default now(),
  foreign key (legal_entity_id, deal_id, booking_version_id) references public.booking_versions (legal_entity_id, deal_id, id),
  foreign key (legal_entity_id, deal_id, bill_group_id) references public.deal_bill_groups (legal_entity_id, deal_id, id),
  constraint bill_group_prices_one_per_group unique (booking_version_id, bill_group_id)
);
create index bill_group_prices_group_idx on public.bill_group_prices (bill_group_id);
create index bill_group_prices_entity_deal_version_idx on public.bill_group_prices (legal_entity_id, deal_id, booking_version_id);
create index bill_group_prices_entity_deal_group_idx on public.bill_group_prices (legal_entity_id, deal_id, bill_group_id);
create index bill_group_prices_set_by_idx on public.bill_group_prices (set_by);
comment on table public.bill_group_prices is
  'Billing S1: selling price Sales typed for a separately billed group, per booking version, out of the Deal total (owner answer 1, 24 November 2026). A version without its own row uses the nearest earlier version it revises. Read only by people who may read the Deal''s selling total and hold no Purchase, Flight or Visa role. Never in any desk read. No table grant.';

-- ===========================================================================
-- 4. Per-version options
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
  'Billing S1: per booking version, how the flights were sold (one ticket booking or one per flight row) and when the version''s bill grouping was frozen by the bill engine. No table grant.';

-- ===========================================================================
-- 5. Guards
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

-- Prices move only on a draft.
create function authz.bill_prices_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_status text;
begin
  select v.status into v_status from public.booking_versions v
  where v.id = case when tg_op = 'DELETE' then old.booking_version_id else new.booking_version_id end;
  if tg_op = 'UPDATE' and ((to_jsonb(new) - array['selling_paise', 'set_by', 'set_at'])
                           is distinct from (to_jsonb(old) - array['selling_paise', 'set_by', 'set_at'])) then
    raise exception 'bill price identity is immutable' using errcode = '42501';
  end if;
  -- After Accounts approved a booking a price changes only through a change
  -- request (a new draft version; billing plan 3.1).
  if v_status is distinct from 'draft' then
    raise exception 'bill prices change only on a booking draft' using errcode = '42501';
  end if;
  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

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
create trigger bill_group_prices_a_guard before insert or update or delete on public.bill_group_prices
  for each row execute function authz.bill_prices_guard();
create trigger bill_version_options_a_guard before update or delete on public.bill_version_options
  for each row execute function authz.bill_options_guard();

revoke all on function authz.bill_groups_guard(), authz.bill_members_guard(), authz.bill_prices_guard(),
  authz.bill_options_guard()
from public, anon, authenticated, service_role;

-- ===========================================================================
-- 6. Row level security: no permissive policy, no table privilege.
-- ===========================================================================

do $$
declare
  t text;
begin
  foreach t in array array['deal_bill_groups', 'bill_group_members', 'bill_group_prices', 'bill_version_options'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy require_valid_session on public.%I as restrictive for all to authenticated
         using ((select authz.session_valid())) with check ((select authz.session_valid()))', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
  end loop;
end;
$$;

-- ===========================================================================
-- 7. The price box switch for a branch
-- ===========================================================================

-- On = the company's service_prices_enabled is true and the branch is in
-- bill_pilot_branch_ids (lead's 20261215000100). Read through to_jsonb: a
-- missing row or column reads as Off, never as an error.
create function authz.bill_service_prices_on(p_entity uuid, p_branch uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select (j ->> 'service_prices_enabled') = 'true'
       and jsonb_typeof(j -> 'bill_pilot_branch_ids') = 'array'
       and (j -> 'bill_pilot_branch_ids') @> to_jsonb(array[p_branch::text])
    from (select to_jsonb(s) as j from public.accounts_settings s where s.legal_entity_id = p_entity) x), false)
$$;
comment on function authz.bill_service_prices_on(uuid, uuid) is
  'Billing S1: the Book now "Services billed separately" box is On for this branch (accounts_settings.service_prices_enabled and the branch in bill_pilot_branch_ids). Off for a missing row or column. Internal; no grant.';
revoke all on function authz.bill_service_prices_on(uuid, uuid) from public, anon, authenticated, service_role;

commit;
