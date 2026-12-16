-- TripNavigate CRM - issues batch 6 (price per service, items 09 and 10),
-- implementer A, migration 2 of 6: the rule of a model 2 version (expected
-- rows, state, totals) and the triggers that keep the Deal total equal to the
-- sum of the rows less the discounts.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 3 (D3, D4, D12, D13) and 6.3 (frozen
-- 16 December 2026).
--
-- What changes (all new, all internal, no grant):
--   1. authz.sp_model(uuid): the version's pricing_model.
--   2. authz.sp_expected(uuid): the rows a model 2 version needs (service,
--      basis, quantity) and the suggested cost per unit.
--   3. authz.sp_state(uuid): not_used, no_services, participants_missing,
--      missing, out_of_date, discount_too_high or complete (first match).
--   4. authz.sp_item_gross, authz.sp_item_discount, authz.sp_item_net (FROZEN
--      name: the bills port reads only sp_model and sp_item_net), authz.sp_total,
--      authz.sp_below_cost.
--   5. authz.sp_total_sync(uuid): writes or removes the commercials row of a
--      draft model 2 version; never raises on another version.
--   6. Statement-level sync triggers with transition tables on both tables
--      (one trigger per event, as PostgreSQL requires: ..._z_sync_ins, _upd,
--      _del) and service_item_facts_z_sp_sync (row level).
--   7. Deferred constraint triggers booking_version_commercials_sp_check,
--      booking_version_service_prices_sp_check and
--      booking_version_service_discounts_sp_check (authz.sp_total_check()):
--      the commercials row of a model 2 version equals authz.sp_total with list
--      price and discount null, else priced_per_service.
--   8. Review minor 1 (review-batch6-db.md, 17 December 2026): trigger
--      booking_version_commercials_sp_delete_guard (authz.sp_total_delete_guard(),
--      BEFORE DELETE, immediate): the total of a draft model 2 version cannot
--      be removed while its rows give one (sp_state complete or out_of_date
--      and sp_total above zero): priced_per_service. This closes the old path
--      booking_save_draft(..., null, true). The sync removes the row only when
--      that condition is false, so it is never refused. Model 1 and
--      confirmed versions: unchanged. Checked at once (not deferred), so a
--      later traveller change in the same transaction cannot turn a correct
--      sync removal into a refusal at commit.
--
-- Deviations from contract 6.3 (reported to the lead):
--   - The sync trigger names carry the event (_ins, _upd, _del): PostgreSQL
--     allows transition tables only on a single-event trigger.
--   - service_item_facts_z_sp_sync fires AFTER INSERT OR DELETE (contract:
--     INSERT). Removing a service that had no price row cascades nothing, so
--     without the DELETE event the total of the remaining, fully priced
--     services would not come back until the next save.
--   - sp_item_gross and sp_total read the stored rows only (an item with no
--     stored row has no gross); the comparison with the expected rows is
--     sp_state's job. This keeps the deferred check stable when travellers
--     change between two saves.
--
-- Refusal tokens: 55000 priced_per_service (deferred check, at commit; the
-- delete guard of review minor 1, at once).
-- Audit: none (the commands audit; the sync is part of their transaction).
-- Lock order: unchanged; the sync runs inside commands that already hold the
-- version row (authz.lock_package_draft) and takes no finance head.
--
-- Rollback (forward-only): a NEW migration dropping the triggers of this file
-- (the functions are internal and harmless). Never delete rows.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Model and expected rows
-- ===========================================================================

create function authz.sp_model(p_version uuid) returns smallint
language sql stable security definer set search_path = '' as $$
  select v.pricing_model from public.booking_versions v where v.id = p_version
$$;
comment on function authz.sp_model(uuid) is
  'Issues batch 6 (20261221000210), FROZEN name (bills port): booking_versions.pricing_model of the version (null when unknown). No grant.';

-- One row per expected price line of the version: every service with facts in
-- the version that is not cancelled. Hotels and cars: one row, basis
-- 'service', quantity 1, suggested cost = the step 2 estimate total. Flights,
-- visas, passports, activities: one row per traveller type with at least one
-- participant, quantity = participants of that type; a flight's suggested cost
-- per person is its own fare of the type, else the typed all-flights fare of
-- the type on the lowest-numbered fare-less flight carrying the type and 0 on
-- the other fare-less flights carrying it; visa, passport, activity: null.
create function authz.sp_expected(p_version uuid)
returns table (service_item_id uuid, item_no integer, service_type text, basis text, quantity integer, suggested_cost_paise bigint)
language sql stable security definer set search_path = '' as $$
  with v as (
    select x.id, x.deal_id, x.status from public.booking_versions x where x.id = p_version
  ), items as (
    select i.id, i.item_no, i.service_type
    from v
    join public.service_item_facts f on f.booking_version_id = v.id
    join public.service_items i on i.id = f.service_item_id
    where i.state <> 'cancelled'
  ), people as (
    select it.id as item_id, it.item_no, it.service_type, tt.traveller_type as basis, count(*)::integer as quantity
    from items it
    cross join v
    cross join lateral unnest(authz.item_participant_seqs(it.id, v.id)) as s(seq)
    cross join lateral (
      select case when v.status = 'draft'
               then (select t.traveller_type from public.deal_travellers t where t.deal_id = v.deal_id and t.seq = s.seq)
               else (select b.traveller_type from public.booking_version_travellers b
                     where b.booking_version_id = v.id and b.seq = s.seq) end as traveller_type
    ) as tt
    where it.service_type in ('flight', 'visa', 'passport', 'activity') and tt.traveller_type is not null
    group by it.id, it.item_no, it.service_type, tt.traveller_type
  ), typed as (
    select ff.adult_paise, ff.child_paise, ff.infant_paise
    from public.booking_version_flight_fares ff where ff.booking_version_id = p_version
  ), per_type as (
    select p.item_id, p.item_no, p.service_type, p.basis, p.quantity,
      case p.basis when 'adult' then e.fare_adult_paise when 'child' then e.fare_child_paise else e.fare_infant_paise end as own_fare,
      (select case p.basis when 'adult' then t.adult_paise when 'child' then t.child_paise else t.infant_paise end from typed t) as typed_fare
    from people p
    left join public.service_item_cost_estimates e on e.booking_version_id = p_version and e.service_item_id = p.item_id
  ), ranked as (
    select pt.*,
      min(pt.item_no) filter (where pt.service_type = 'flight' and pt.own_fare is null) over (partition by pt.basis) as first_fareless
    from per_type pt
  )
  select it.id, it.item_no, it.service_type, 'service'::text, 1, authz.bf2_estimate_total(it.id, p_version)
  from items it
  where it.service_type in ('hotel', 'transfer')
  union all
  select r.item_id, r.item_no, r.service_type, r.basis, r.quantity,
    case when r.service_type <> 'flight' then null::bigint
         when r.own_fare is not null then r.own_fare
         when r.typed_fare is null then null::bigint
         when r.item_no = r.first_fareless then r.typed_fare
         else 0::bigint end
  from ranked r
$$;
comment on function authz.sp_expected(uuid) is
  'Issues batch 6 (20261221000210): expected price rows of a version (contract 6.3) with the suggested cost per unit. Cost side: never returned to a desk. No grant.';

-- ===========================================================================
-- 2. Totals
-- ===========================================================================

-- Σ line totals of the item's stored rows; null when it has none or one is unpriced.
create function authz.sp_item_gross(p_version uuid, p_item uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select case when count(*) > 0 and bool_and(p.selling_paise is not null) then sum(p.line_total_paise)::bigint end
  from public.booking_version_service_prices p
  where p.booking_version_id = p_version and p.service_item_id = p_item
$$;

-- The item's discount (0 when none).
create function authz.sp_item_discount(p_version uuid, p_item uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select coalesce((select d.amount_paise from public.booking_version_service_discounts d
                   where d.booking_version_id = p_version and d.service_item_id = p_item), 0::bigint)
$$;

-- FROZEN name (bills port): gross less discount; null when gross is null or the discount is above it.
create function authz.sp_item_net(p_version uuid, p_item uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select case when g.gross is null or g.discount > g.gross then null else g.gross - g.discount end
  from (select authz.sp_item_gross(p_version, p_item) as gross, authz.sp_item_discount(p_version, p_item) as discount) g
$$;

-- Σ line totals less Σ discounts; null when there is no row, a row is unpriced or a service's net is null.
create function authz.sp_total(p_version uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select case
    when not exists (select 1 from public.booking_version_service_prices p where p.booking_version_id = p_version) then null
    when exists (select 1 from public.booking_version_service_prices p
                 where p.booking_version_id = p_version and p.selling_paise is null) then null
    when exists (select 1 from public.booking_version_service_discounts d
                 where d.booking_version_id = p_version and authz.sp_item_net(p_version, d.service_item_id) is null) then null
    else (select sum(p.line_total_paise) from public.booking_version_service_prices p where p.booking_version_id = p_version)::bigint
         - coalesce((select sum(d.amount_paise) from public.booking_version_service_discounts d
                     where d.booking_version_id = p_version), 0)::bigint end
$$;

-- Item numbers with a row priced below its cost (a row without a cost has a null markup and is never listed: owner Q1).
create function authz.sp_below_cost(p_version uuid) returns integer[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(distinct i.item_no order by i.item_no), '{}'::integer[])
  from public.booking_version_service_prices p
  join public.service_items i on i.id = p.service_item_id
  where p.booking_version_id = p_version and p.markup_paise < 0
$$;

-- ===========================================================================
-- 3. State
-- ===========================================================================

create function authz.sp_state(p_version uuid) returns text
language sql stable security definer set search_path = '' as $$
  with v as (
    select x.id, x.pricing_model from public.booking_versions x where x.id = p_version
  ), items as (
    select i.id, i.service_type
    from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
    where f.booking_version_id = p_version and i.state <> 'cancelled'
  ), e as materialized (
    select x.service_item_id, x.basis, x.quantity from authz.sp_expected(p_version) x
  ), s as (
    select p.service_item_id, p.basis, p.quantity, p.selling_paise
    from public.booking_version_service_prices p where p.booking_version_id = p_version
  )
  select case
    when (select v.pricing_model from v) is distinct from 2 then 'not_used'
    when not exists (select 1 from items) then 'no_services'
    when exists (select 1 from items it
                 where it.service_type in ('flight', 'visa', 'passport', 'activity')
                   and not exists (select 1 from e where e.service_item_id = it.id)) then 'participants_missing'
    when exists (select 1 from e where not exists (select 1 from s where s.service_item_id = e.service_item_id and s.basis = e.basis))
      or exists (select 1 from s where s.selling_paise is null) then 'missing'
    when exists (select 1 from s where not exists (select 1 from e where e.service_item_id = s.service_item_id and e.basis = s.basis))
      or exists (select 1 from s join e on e.service_item_id = s.service_item_id and e.basis = s.basis where s.quantity <> e.quantity)
      then 'out_of_date'
    when exists (select 1 from public.booking_version_service_discounts d
                 where d.booking_version_id = p_version
                   and d.amount_paise > coalesce(authz.sp_item_gross(p_version, d.service_item_id), 0)) then 'discount_too_high'
    else 'complete' end
$$;
comment on function authz.sp_state(uuid) is
  'Issues batch 6 (20261221000210): state of the price per service of a version (contract 6.3, first match). No amount. No grant.';

-- ===========================================================================
-- 4. Total sync
-- ===========================================================================

-- A draft model 2 version's commercials row: the total while the rows are
-- complete or out of date and the total is above zero; else no row. Writes
-- only when the value differs. Returns at once for any other version.
create function authz.sp_total_sync(p_version uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.booking_versions%rowtype;
  v_state text;
  v_total bigint;
begin
  select * into v from public.booking_versions x where x.id = p_version;
  if v.id is null or v.status <> 'draft' or v.pricing_model <> 2 then
    return;
  end if;
  v_state := authz.sp_state(v.id);
  v_total := authz.sp_total(v.id);
  if v_state in ('complete', 'out_of_date') and v_total > 0 then
    insert into public.booking_version_commercials as c (version_id, legal_entity_id, selling_total_paise, list_price_paise,
      discount_paise)
    values (v.id, v.legal_entity_id, v_total, null, null)
    on conflict (version_id) do update
      set selling_total_paise = excluded.selling_total_paise, list_price_paise = null, discount_paise = null, updated_at = now()
      where (c.selling_total_paise, c.list_price_paise, c.discount_paise) is distinct from (excluded.selling_total_paise, null, null);
  else
    delete from public.booking_version_commercials c where c.version_id = v.id;
  end if;
end;
$$;
comment on function authz.sp_total_sync(uuid) is
  'Issues batch 6 (20261221000210): keeps the commercials row of a draft model 2 version equal to the rows less the discounts (contract D3). No grant.';

-- Statement level: once per distinct version touched by the statement.
create function authz.sp_sync_statement() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_version uuid;
begin
  if tg_op = 'INSERT' then
    for v_version in select distinct n.booking_version_id from sp_new n loop
      perform authz.sp_total_sync(v_version);
    end loop;
  elsif tg_op = 'UPDATE' then
    for v_version in select n.booking_version_id from sp_new n union select o.booking_version_id from sp_old o loop
      perform authz.sp_total_sync(v_version);
    end loop;
  else
    for v_version in select distinct o.booking_version_id from sp_old o loop
      perform authz.sp_total_sync(v_version);
    end loop;
  end if;
  return null;
end;
$$;

create trigger booking_version_service_prices_z_sync_ins
  after insert on public.booking_version_service_prices
  referencing new table as sp_new
  for each statement execute function authz.sp_sync_statement();
create trigger booking_version_service_prices_z_sync_upd
  after update on public.booking_version_service_prices
  referencing old table as sp_old new table as sp_new
  for each statement execute function authz.sp_sync_statement();
create trigger booking_version_service_prices_z_sync_del
  after delete on public.booking_version_service_prices
  referencing old table as sp_old
  for each statement execute function authz.sp_sync_statement();

create trigger booking_version_service_discounts_z_sync_ins
  after insert on public.booking_version_service_discounts
  referencing new table as sp_new
  for each statement execute function authz.sp_sync_statement();
create trigger booking_version_service_discounts_z_sync_upd
  after update on public.booking_version_service_discounts
  referencing old table as sp_old new table as sp_new
  for each statement execute function authz.sp_sync_statement();
create trigger booking_version_service_discounts_z_sync_del
  after delete on public.booking_version_service_discounts
  referencing old table as sp_old
  for each statement execute function authz.sp_sync_statement();

-- A new service removes the total until it is priced; a removed service (B6
-- deviation: DELETE too) brings back the total of the rest. Returns at once
-- for a model 1 version or a version that is not a draft (hot table).
create function authz.sp_facts_sync() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    perform authz.sp_total_sync(old.booking_version_id);
  else
    perform authz.sp_total_sync(new.booking_version_id);
  end if;
  return null;
end;
$$;

create trigger service_item_facts_z_sp_sync
  after insert or delete on public.service_item_facts
  for each row execute function authz.sp_facts_sync();

-- ===========================================================================
-- 5. Deferred check: the total of a model 2 version is the sum of its rows
-- ===========================================================================

create function authz.sp_total_check() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_version uuid;
  v_model smallint;
  c record;
begin
  if tg_table_name = 'booking_version_commercials' then
    v_version := new.version_id;
  elsif tg_op = 'DELETE' then
    v_version := old.booking_version_id;
  else
    v_version := new.booking_version_id;
  end if;
  select v.pricing_model into v_model from public.booking_versions v where v.id = v_version;
  if v_model is null or v_model <> 2 then
    return null;
  end if;
  select x.selling_total_paise, x.list_price_paise, x.discount_paise into c
  from public.booking_version_commercials x where x.version_id = v_version;
  if not found then
    return null;
  end if;
  if c.list_price_paise is not null or c.discount_paise is not null
     or c.selling_total_paise is distinct from authz.sp_total(v_version) then
    raise exception 'priced_per_service' using errcode = '55000';
  end if;
  return null;
end;
$$;
comment on function authz.sp_total_check() is
  'Issues batch 6 (20261221000210): deferred check that the commercials row of a model 2 version equals authz.sp_total with list price and discount null (priced_per_service). Trigger only, no grant.';

create constraint trigger booking_version_commercials_sp_check
  after insert or update on public.booking_version_commercials
  deferrable initially deferred
  for each row execute function authz.sp_total_check();
create constraint trigger booking_version_service_prices_sp_check
  after insert or update or delete on public.booking_version_service_prices
  deferrable initially deferred
  for each row execute function authz.sp_total_check();
create constraint trigger booking_version_service_discounts_sp_check
  after insert or update or delete on public.booking_version_service_discounts
  deferrable initially deferred
  for each row execute function authz.sp_total_check();

-- Review minor 1: the old "no total" path cannot empty a priced model 2 draft.
create function authz.sp_total_delete_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.booking_versions v
             where v.id = old.version_id and v.status = 'draft' and v.pricing_model = 2)
     and authz.sp_state(old.version_id) in ('complete', 'out_of_date')
     and coalesce(authz.sp_total(old.version_id), 0) > 0 then
    raise exception 'priced_per_service' using errcode = '55000';
  end if;
  return old;
end;
$$;
comment on function authz.sp_total_delete_guard() is
  'Issues batch 6 (20261221000210, review minor 1): refuses removing the total of a draft model 2 version whose rows give one (priced_per_service). Trigger only, no grant.';

create trigger booking_version_commercials_sp_delete_guard
  before delete on public.booking_version_commercials
  for each row execute function authz.sp_total_delete_guard();

-- ===========================================================================
-- 6. Privileges (internal only)
-- ===========================================================================

revoke all on function authz.sp_model(uuid), authz.sp_expected(uuid), authz.sp_item_gross(uuid, uuid),
  authz.sp_item_discount(uuid, uuid), authz.sp_item_net(uuid, uuid), authz.sp_total(uuid), authz.sp_below_cost(uuid),
  authz.sp_state(uuid), authz.sp_total_sync(uuid), authz.sp_sync_statement(), authz.sp_facts_sync(), authz.sp_total_check(),
  authz.sp_total_delete_guard()
from public, anon, authenticated, service_role;

commit;
