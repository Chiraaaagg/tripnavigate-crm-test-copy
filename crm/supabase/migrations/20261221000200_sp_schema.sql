-- TripNavigate CRM - issues batch 6 (price per service, items 09 and 10),
-- implementer A, migration 1 of 6: the pricing model of a booking version,
-- the service price rows, the discount lines and their guards.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 3 (D1-D4, D12, D13), 5 and 6.2 (frozen
-- 16 December 2026; the owner approved plan-batch6-billing.md and answered its
-- questions that day: cost optional, a separate discount line per service,
-- today's bookings ignored, one release).
--
-- What changes:
--   1. public.booking_versions.pricing_model (smallint, not null, default 1,
--      check 1 or 2; constant default, no table rewrite). Every existing row
--      reads 1 (package price lines or a typed total).
--   2. New trigger function authz.sp_version_model() with two triggers:
--      booking_versions_1_pricing_model (BEFORE INSERT; sorts after
--      booking_versions_0_form_rules, so new.form_rules is already set) and
--      booking_versions_1_pricing_model_keep (BEFORE UPDATE; refuses any
--      change of the column, 42501). authz.booking_versions_guard is not
--      re-created: its confirmed-version comparison already freezes the column.
--   3. New table public.booking_version_service_prices (one row per service
--      and price basis: cost optional, selling price per unit, markup and line
--      total generated).
--   4. New table public.booking_version_service_discounts (at most one
--      discount line per service per version, amount above zero).
--   5. Triggers on both tables: the three of booking_version_price_lines
--      (20261124000100:339-347: child guard, touch, plan revision) plus
--      ..._a_model (new authz.sp_line_guard(): rows only on a model 2 version).
--   6. booking_version_price_lines_0_model (BEFORE INSERT, new
--      authz.sp_no_package_lines()): package price lines are refused on a
--      model 2 version (priced_per_service).
--   7. Row level security on both tables: restrictive require_valid_session,
--      no policy, no grant (section 8 of 20261124000100). Readable only through
--      public.booking_service_prices (20261221000250).
--
-- Deviation from contract 6.2 item 2 (reported to the lead): the quotation
-- conversion sets source_quotation_version_id by an UPDATE after the draft is
-- inserted (20261206000200:6501), so the insert trigger cannot see it. Model 2
-- therefore also needs "no accepted, unconverted quotation on the Deal" (the
-- test booking_start_draft uses, 20261122000100:900-902). A converted draft
-- stays model 1 (D2).
--
-- Refusal tokens: 42501 (pricing model changed; a service price row or
-- discount on a model 1 version); 55000 priced_per_service (package price
-- lines on a model 2 version).
-- Audit: none here (the commands of 20261221000220 audit their saves).
--
-- Rollback (forward-only): switch service_prices Off (no new model 2 version
-- is made); a NEW migration may drop the triggers of this file. The column and
-- the tables stay; never delete rows.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Pricing model of a version
-- ===========================================================================

alter table public.booking_versions
  add column pricing_model smallint not null default 1 check (pricing_model in (1, 2));
comment on column public.booking_versions.pricing_model is
  '1 = package price lines or a typed total; 2 = price per service (booking_version_service_prices). Set when the version is inserted; a revision inherits its base; never changed afterwards.';

-- Model of a new version (D2): a revision or change version follows its base;
-- a first package draft of the booking form (form rules 2), not from a
-- quotation, is model 2 while the switch service_prices is On; else 1. A value
-- supplied by the caller is overwritten. UPDATE: the column never changes.
create function authz.sp_version_model() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if new.pricing_model is distinct from old.pricing_model then
      raise exception 'booking version identity columns are immutable' using errcode = '42501';
    end if;
    return new;
  end if;
  new.pricing_model := case
    when new.revises_version_id is not null then
      coalesce((select b.pricing_model from public.booking_versions b where b.id = new.revises_version_id), 1)
    when new.service_type = 'package' and new.form_rules = 2 and new.source_quotation_version_id is null
         -- B6 deviation: the conversion links the quotation only after the insert.
         and not exists (select 1 from public.quotations q
                         where (q.deal_id = new.deal_id or q.linked_deal_id = new.deal_id)
                           and q.accepted_version_id is not null and q.converted_at is null)
         and authz.sp_on() then 2
    else 1 end;
  return new;
end;
$$;
comment on function authz.sp_version_model() is
  'Issues batch 6 (20261221000200): sets booking_versions.pricing_model on insert (contract D2) and refuses a change on update. Trigger only, no grant.';

create trigger booking_versions_1_pricing_model
  before insert on public.booking_versions
  for each row execute function authz.sp_version_model();
create trigger booking_versions_1_pricing_model_keep
  before update on public.booking_versions
  for each row execute function authz.sp_version_model();

-- ===========================================================================
-- 2. Service price rows
-- ===========================================================================

create table public.booking_version_service_prices (
  booking_version_id uuid not null,
  service_item_id uuid not null,
  legal_entity_id uuid not null,
  deal_id uuid not null,
  basis text not null check (basis in ('service', 'adult', 'child', 'infant')),
  quantity smallint not null check (quantity between 1 and 100),
  -- INR paise per unit. selling null = row not priced yet. cost null = cost not known (never read as zero).
  cost_paise bigint check (cost_paise between 0 and 99999999999),
  selling_paise bigint check (selling_paise between 0 and 99999999999),
  -- Null without a cost. May be negative (below cost): flagged by readiness, never clamped.
  markup_paise bigint generated always as (selling_paise - cost_paise) stored,
  line_total_paise bigint generated always as (quantity::bigint * selling_paise) stored,
  cost_source text check (cost_source in ('services', 'typed')),
  updated_by uuid not null references public.staff_profiles (user_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (booking_version_id, service_item_id, basis),
  foreign key (service_item_id, booking_version_id)
    references public.service_item_facts (service_item_id, booking_version_id) on delete cascade,
  foreign key (legal_entity_id, deal_id, booking_version_id)
    references public.booking_versions (legal_entity_id, deal_id, id),
  foreign key (legal_entity_id, service_item_id) references public.service_items (legal_entity_id, id),
  check (selling_paise is not null or cost_paise is null),
  check ((cost_source is null) = (cost_paise is null)),
  check (basis <> 'service' or quantity = 1)
);
create index booking_version_service_prices_deal_idx on public.booking_version_service_prices (deal_id);
create index booking_version_service_prices_entity_version_idx
  on public.booking_version_service_prices (legal_entity_id, deal_id, booking_version_id);
create index booking_version_service_prices_item_idx on public.booking_version_service_prices (service_item_id);
create index booking_version_service_prices_updated_by_idx on public.booking_version_service_prices (updated_by);
comment on table public.booking_version_service_prices is
  'Price per service (issues batch 6) of one model 2 booking version: one row per service and basis (service for hotels and cars; adult, child, infant per traveller type). Cost optional (owner Q1); selling price per unit as Sales saved it; markup and line total generated. Commercial readers only (public.booking_service_prices); never Purchase, Flight, the Visa desk or Super Admin. No Data API read. Immutable once the version is not a draft.';

-- ===========================================================================
-- 3. Discount lines
-- ===========================================================================

create table public.booking_version_service_discounts (
  booking_version_id uuid not null,
  service_item_id uuid not null,
  legal_entity_id uuid not null,
  deal_id uuid not null,
  -- INR paise off the whole service (not per person). Never above the service's rows total (rule in 20261221000210).
  amount_paise bigint not null check (amount_paise between 1 and 99999999999),
  updated_by uuid not null references public.staff_profiles (user_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (booking_version_id, service_item_id),
  foreign key (service_item_id, booking_version_id)
    references public.service_item_facts (service_item_id, booking_version_id) on delete cascade,
  foreign key (legal_entity_id, deal_id, booking_version_id)
    references public.booking_versions (legal_entity_id, deal_id, id),
  foreign key (legal_entity_id, service_item_id) references public.service_items (legal_entity_id, id)
);
create index booking_version_service_discounts_deal_idx on public.booking_version_service_discounts (deal_id);
create index booking_version_service_discounts_entity_version_idx
  on public.booking_version_service_discounts (legal_entity_id, deal_id, booking_version_id);
create index booking_version_service_discounts_item_idx on public.booking_version_service_discounts (service_item_id);
create index booking_version_service_discounts_updated_by_idx on public.booking_version_service_discounts (updated_by);
comment on table public.booking_version_service_discounts is
  'Discount lines (issues batch 6, owner Q2) of one model 2 booking version: at most one per service, lowering that service''s bill. No free text. Commercial readers only (public.booking_service_prices). No Data API read. Immutable once the version is not a draft.';

-- ===========================================================================
-- 4. Guards
-- ===========================================================================

-- Rows and discounts exist only on a model 2 version.
create function authz.sp_line_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if not exists (select 1 from public.booking_versions v where v.id = new.booking_version_id and v.pricing_model = 2) then
    raise exception '% rows need a version priced per service', tg_table_name using errcode = '42501';
  end if;
  return new;
end;
$$;
comment on function authz.sp_line_guard() is
  'Issues batch 6 (20261221000200): service price rows and discounts only on a model 2 version (42501). Trigger only, no grant.';

-- Package price lines never reach a model 2 version (D3).
create function authz.sp_no_package_lines() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.booking_versions v where v.id = new.booking_version_id and v.pricing_model = 2) then
    raise exception 'priced_per_service' using errcode = '55000';
  end if;
  return new;
end;
$$;
comment on function authz.sp_no_package_lines() is
  'Issues batch 6 (20261221000200): booking_version_price_lines refused on a model 2 version (priced_per_service, 55000). Trigger only, no grant.';

create trigger booking_version_price_lines_0_model
  before insert on public.booking_version_price_lines
  for each row execute function authz.sp_no_package_lines();

-- The three triggers of booking_version_price_lines (20261124000100:339-347) plus the model guard.
create trigger booking_version_service_prices_a_guard
  before insert or update or delete on public.booking_version_service_prices
  for each row execute function authz.b11_version_child_guard();
create trigger booking_version_service_prices_a_model
  before insert or update on public.booking_version_service_prices
  for each row execute function authz.sp_line_guard();
create trigger booking_version_service_prices_a_touch before update on public.booking_version_service_prices
  for each row execute function authz.b11_touch();
-- Prices are commercial: a change draws a new commercial_revision.
create trigger booking_version_service_prices_b_revision
  after insert or update or delete on public.booking_version_service_prices
  for each row execute function authz.b11_plan_revision();

create trigger booking_version_service_discounts_a_guard
  before insert or update or delete on public.booking_version_service_discounts
  for each row execute function authz.b11_version_child_guard();
create trigger booking_version_service_discounts_a_model
  before insert or update on public.booking_version_service_discounts
  for each row execute function authz.sp_line_guard();
create trigger booking_version_service_discounts_a_touch before update on public.booking_version_service_discounts
  for each row execute function authz.b11_touch();
create trigger booking_version_service_discounts_b_revision
  after insert or update or delete on public.booking_version_service_discounts
  for each row execute function authz.b11_plan_revision();

-- ===========================================================================
-- 5. Row level security and privileges (definer functions only)
-- ===========================================================================

do $$
declare
  t text;
begin
  foreach t in array array['booking_version_service_prices', 'booking_version_service_discounts'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format(
      'create policy require_valid_session on public.%I as restrictive for all to authenticated
         using ((select authz.session_valid())) with check ((select authz.session_valid()))', t);
    execute format('revoke all on public.%I from public, anon, authenticated, service_role', t);
  end loop;
end;
$$;

revoke all on function authz.sp_version_model(), authz.sp_line_guard(), authz.sp_no_package_lines()
from public, anon, authenticated, service_role;

commit;
