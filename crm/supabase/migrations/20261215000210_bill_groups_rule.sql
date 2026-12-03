-- TripNavigate CRM - billing S1 (slice A): the grouping rule and the money rule of bill groups.
--
-- Plan: docs/implementation/billing-2026-11-19/build-plan.md sections 1.4
-- (totals), 1.7 (one released Invoice per group) and 2 (grouping rules), with
-- the owner's answers of 24 November 2026 (Q5 c, Q6 a, 8.1 answers 1 and 2,
-- the six rules) and bl-brief.md (3 December 2026).
--
-- New internal functions (security definer, empty search_path, no grant;
-- called by the billing commands and reads of billing slices A, B, C and D):
--
--   authz.bill_flights_separate(p_version uuid) returns boolean
--     How the version's flights were sold: the version's own choice, else the
--     nearest earlier version it revises, else false (one ticket booking).
--   authz.bill_group_is_billed(p_group uuid) returns boolean
--     The group has an Invoice that was released at some time (released_at
--     set: released, replaced or cancelled after release). Reads
--     customer_documents.bill_group_id (slice B's column, 20261215000300..)
--     through to_jsonb, so it is false until that column exists. Slice B may
--     replace this body with a direct column read; the meaning must stay.
--   authz.bill_groups_plan(p_version uuid) returns table
--     (service_item_id, item_no, service_type, group_kind, svc_code,
--      group_key, group_id)
--     The grouping rule (plan section 2) for the version's live items (items
--     with facts in the version, not cancelled). No writes. group_id is the
--     existing group the item belongs to, or null when a new group must be
--     made (authz.bill_groups_sync makes it). Rules:
--       * Land services (hotel, transfer, activity) of two or more types form
--         the package (PKG), one group per Deal (a change inside the package
--         keeps the replacement rule, so the package never forms a second
--         group).
--       * Hotels as the only land type: one group per hotel item (HTL:<item>).
--         Transfers alone: one TRF group. Activities alone: one ACT group.
--       * Flights: one FLT group, or one per flight item (FLT:<item>) when the
--         version's flights are separate ticket bookings.
--       * Visa: one VIS group. Passport: one PPT group (visa and passport are
--         two bills when a Deal has both).
--       * An item stays in the group it was in (this version first, else the
--         newest version), while its key still applies.
--       * A new item joins the open group of its key: a group not billed yet
--         (authz.bill_group_is_billed). When every group of the key was
--         billed, a new group is made (a service added after its bill was
--         released gets a new bill), except the package.
--   authz.bill_groups_sync(p_version uuid) returns void
--     Writes the plan: makes the missing groups (numbered per Deal in the
--     order of their first item) and sets the version's members. Locks the
--     booking version row, then a transaction advisory lock per Deal
--     (callers: lock the version row before any other row of the Deal). A
--     no-op once the version's grouping is frozen.
--   authz.bill_groups_freeze(p_version uuid) returns void
--     Sync, then freeze the version's members for good (bill engine, slice B,
--     when it drafts the version's bills). Refuses a draft (wrong_state,
--     55000): a draft keeps changing.
--   authz.bill_group_price_at(p_version uuid, p_group uuid)
--     returns table (selling_paise bigint, own boolean)
--     The typed price of a group for a version: the version's own row, else
--     the nearest earlier version it revises (a change or revision draft
--     starts with the approved prices). No row: no result. A row with null:
--     the price was cleared.
--   authz.bill_price_lines(p_version uuid, p_persisted boolean default false)
--     returns table (group_ref, group_id, group_no, group_kind, svc_code,
--                    group_key, item_ids, item_nos, typed, selling_paise,
--                    own_price, total_paise)
--     One line per bill group of the version: from the plan (default; group
--     not made yet: group_id null, group_ref 'new:<key>') or from the stored
--     members (p_persisted, for the bill engine after sync). The money rule
--     (plan 1.4, owner answer 1): with one group the bill total is the Deal
--     selling total and nothing is typed; with several groups every group but
--     the package is typed, and the package total is the Deal total less the
--     typed prices (null while a price is missing or the rest would be
--     negative). Whole paise only.
--   authz.bill_price_state(p_version uuid, p_persisted boolean default false) returns text
--     'not_needed' (one group or none), 'service_price_missing',
--     'total_missing' (no Deal selling total yet), 'prices_do_not_add_up'
--     (more than the Deal total with a package; not equal without one), or
--     'complete'. The two problem codes are the billing hold reasons of plan
--     1.7 item 4.
--   authz.bill_price_issue(p_version uuid) returns text
--     The Book now readiness item (20261215000240): service_price_missing or
--     prices_do_not_add_up, only for a package draft whose branch has the
--     price box On (authz.bill_service_prices_on) and which is not
--     flight-only (owner answer 3 b: flight-only Deals are billed on the
--     Flight desk's ticket total). Null otherwise.
--
-- Not behind a switch: internal functions only; nothing calls them until a
-- billing command, read or the readiness item does.
--
-- Refusal tokens: not_found (P0002), wrong_state (55000).
-- Rollback (forward-only): a NEW migration; the readiness item is removed by
-- re-creating the readiness bodies of 20261214000200.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Flights: one ticket booking or one per flight row
-- ===========================================================================

create function authz.bill_flights_separate(p_version uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  with recursive chain(id, depth) as (
    select p_version, 0
    union all
    select v.revises_version_id, c.depth + 1
    from chain c join public.booking_versions v on v.id = c.id
    where v.revises_version_id is not null and c.depth < 50
  )
  select coalesce((
    select o.flights_separate from chain c
    join public.bill_version_options o on o.booking_version_id = c.id
    where o.flights_separate is not null
    order by c.depth limit 1), false)
$$;

-- ===========================================================================
-- 2. Has the group been billed?
-- ===========================================================================

create function authz.bill_group_is_billed(p_group uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.deal_bill_groups g
    join public.customer_documents d on d.deal_id = g.deal_id and d.legal_entity_id = g.legal_entity_id
    where g.id = p_group and d.kind = 'invoice' and d.released_at is not null
      and to_jsonb(d) ->> 'bill_group_id' = p_group::text)
$$;

-- ===========================================================================
-- 3. The grouping rule (no writes)
-- ===========================================================================

create function authz.bill_groups_plan(p_version uuid)
returns table (service_item_id uuid, item_no integer, service_type text, group_kind text, svc_code text,
               group_key text, group_id uuid)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_ver public.booking_versions%rowtype;
  v_land integer;
  v_split boolean;
begin
  select * into v_ver from public.booking_versions v where v.id = p_version;
  if v_ver.id is null then
    return;
  end if;
  select count(distinct i.service_type)::integer into v_land
  from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
  where f.booking_version_id = p_version and i.state <> 'cancelled' and i.service_type in ('hotel', 'transfer', 'activity');
  v_split := authz.bill_flights_separate(p_version);

  return query
  with items as (
    select i.id, i.item_no, i.service_type,
           case when i.service_type in ('hotel', 'transfer', 'activity') and v_land >= 2 then 'package'
                else i.service_type end as kind
    from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
    where f.booking_version_id = p_version and i.state <> 'cancelled'
  ), coded as (
    select it.id, it.item_no, it.service_type, it.kind,
           case it.kind when 'package' then 'PKG' when 'flight' then 'FLT' when 'hotel' then 'HTL'
                        when 'visa' then 'VIS' when 'passport' then 'PPT' when 'transfer' then 'TRF' else 'ACT' end as code
    from items it
  ), keyed as (
    select c.id, c.item_no, c.service_type, c.kind, c.code,
           case when c.kind = 'hotel' or (c.kind = 'flight' and v_split) then c.code || ':' || c.id::text
                else c.code end as gkey
    from coded c
  ), prior as (
    -- The item's own group while its key still applies: this version's
    -- membership first, else the newest version's.
    select distinct on (k.id) k.id, g.id as gid
    from keyed k
    join public.bill_group_members m on m.service_item_id = k.id
    join public.deal_bill_groups g on g.id = m.bill_group_id and g.group_key = k.gkey
    join public.booking_versions bv on bv.id = m.booking_version_id
    where g.deal_id = v_ver.deal_id and k.kind <> 'package'
    order by k.id, (m.booking_version_id = p_version) desc, bv.version_no desc, g.group_no desc
  ), open_group as (
    -- Where the key's new items go. Package: the Deal's one package group.
    -- Others: a not-yet-billed group already carried in this plan, else the
    -- newest not-yet-billed group of the key, else none (a new group).
    select k.gkey,
           case when k.gkey = 'PKG' then (
                  select g.id from public.deal_bill_groups g
                  where g.deal_id = v_ver.deal_id and g.group_key = 'PKG' order by g.group_no desc limit 1)
                else coalesce(
                  (select g.id from prior p join keyed k2 on k2.id = p.id join public.deal_bill_groups g on g.id = p.gid
                   where k2.gkey = k.gkey and not authz.bill_group_is_billed(g.id)
                   order by g.group_no desc limit 1),
                  (select g.id from public.deal_bill_groups g
                   where g.deal_id = v_ver.deal_id and g.group_key = k.gkey and not authz.bill_group_is_billed(g.id)
                   order by g.group_no desc limit 1)) end as gid
    from (select distinct kk.gkey from keyed kk) k
  )
  select k.id, k.item_no, k.service_type, k.kind, k.code, k.gkey, coalesce(p.gid, o.gid)
  from keyed k
  left join prior p on p.id = k.id
  left join open_group o on o.gkey = k.gkey
  order by k.item_no;
end;
$$;

-- ===========================================================================
-- 4. Writing the plan; freezing it
-- ===========================================================================

create function authz.bill_groups_sync(p_version uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_no integer;
  v_gid uuid;
  v_new_keys text[] := array[]::text[];
  v_new_ids uuid[] := array[]::uuid[];
  v_items uuid[];
  v_groups uuid[];
  r record;
begin
  -- Lock order: the booking version row, then the Deal's grouping lock.
  select * into v_ver from public.booking_versions v where v.id = p_version for update;
  if v_ver.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('bill_groups:' || v_ver.deal_id::text, 0));
  if exists (select 1 from public.bill_version_options o
             where o.booking_version_id = p_version and o.groups_frozen_at is not null) then
    return;
  end if;

  -- New groups, numbered per Deal in the order of their first item.
  for r in
    select p.group_kind, p.svc_code, p.group_key, min(p.item_no) as first_no
    from authz.bill_groups_plan(p_version) p
    where p.group_id is null
    group by p.group_kind, p.svc_code, p.group_key
    order by min(p.item_no)
  loop
    select coalesce(max(g.group_no), 0) + 1 into v_no from public.deal_bill_groups g where g.deal_id = v_ver.deal_id;
    insert into public.deal_bill_groups (legal_entity_id, branch_id, deal_id, group_no, group_kind, svc_code, group_key, created_by)
    values (v_ver.legal_entity_id, v_ver.branch_id, v_ver.deal_id, v_no, r.group_kind, r.svc_code, r.group_key, (select auth.uid()))
    returning id into v_gid;
    v_new_keys := v_new_keys || r.group_key;
    v_new_ids := v_new_ids || v_gid;
  end loop;

  -- The plan once more (every item now has a group), taken once so the
  -- member changes below cannot move it. An item the first plan left without
  -- a group takes the group made for its key just above, so the result never
  -- depends on authz.bill_group_is_billed reading a group made in this call.
  select array_agg(p.service_item_id order by p.item_no), array_agg(coalesce(p.group_id, n.nid) order by p.item_no)
  into v_items, v_groups
  from authz.bill_groups_plan(p_version) p
  left join unnest(v_new_keys, v_new_ids) as n(nkey, nid) on n.nkey = p.group_key;
  if array_position(v_groups, null) is not null then
    raise exception 'bill grouping incomplete' using errcode = 'XX000';
  end if;

  delete from public.bill_group_members m
  where m.booking_version_id = p_version
    and not exists (select 1 from unnest(v_items, v_groups) u(item, grp)
                    where u.item = m.service_item_id and u.grp = m.bill_group_id);
  insert into public.bill_group_members (legal_entity_id, deal_id, bill_group_id, booking_version_id, service_item_id)
  select v_ver.legal_entity_id, v_ver.deal_id, u.grp, p_version, u.item
  from unnest(v_items, v_groups) u(item, grp)
  on conflict (booking_version_id, service_item_id) do nothing;
end;
$$;

create function authz.bill_groups_freeze(p_version uuid) returns void
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
begin
  select * into v_ver from public.booking_versions v where v.id = p_version for update;
  if v_ver.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v_ver.status = 'draft' then
    raise exception 'wrong_state' using errcode = '55000';
  end if;
  perform authz.bill_groups_sync(p_version);
  insert into public.bill_version_options as o (booking_version_id, legal_entity_id, deal_id, groups_frozen_at)
  values (v_ver.id, v_ver.legal_entity_id, v_ver.deal_id, now())
  on conflict (booking_version_id) do update
    set groups_frozen_at = now(), updated_at = now()
    where o.groups_frozen_at is null;
end;
$$;

-- ===========================================================================
-- 5. Prices and the money rule
-- ===========================================================================

create function authz.bill_group_price_at(p_version uuid, p_group uuid)
returns table (selling_paise bigint, own boolean)
language sql stable security definer set search_path = '' as $$
  with recursive chain(id, depth) as (
    select p_version, 0
    union all
    select v.revises_version_id, c.depth + 1
    from chain c join public.booking_versions v on v.id = c.id
    where v.revises_version_id is not null and c.depth < 50
  )
  select p.selling_paise, c.depth = 0
  from chain c
  join public.bill_group_prices p on p.booking_version_id = c.id and p.bill_group_id = p_group
  order by c.depth
  limit 1
$$;

create function authz.bill_price_lines(p_version uuid, p_persisted boolean default false)
returns table (group_ref text, group_id uuid, group_no integer, group_kind text, svc_code text, group_key text,
               item_ids uuid[], item_nos integer[], typed boolean, selling_paise bigint, own_price boolean,
               total_paise bigint)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_total bigint;
begin
  select c.selling_total_paise into v_total from public.booking_version_commercials c where c.version_id = p_version;

  return query
  with src as (
    select p.service_item_id as item_id, p.item_no as ino, p.group_kind as kind, p.svc_code as code,
           p.group_key as gkey, p.group_id as gid
    from authz.bill_groups_plan(p_version) p
    where not coalesce(p_persisted, false)
    union all
    select m.service_item_id, i.item_no, g.group_kind, g.svc_code, g.group_key, g.id
    from public.bill_group_members m
    join public.deal_bill_groups g on g.id = m.bill_group_id
    join public.service_items i on i.id = m.service_item_id
    where coalesce(p_persisted, false) and m.booking_version_id = p_version
  ), grp as (
    select coalesce(s.gid::text, 'new:' || s.gkey) as ref, s.gid, s.kind, s.code, s.gkey,
           array_agg(s.item_id order by s.ino) as ids, array_agg(s.ino order by s.ino) as nos, min(s.ino) as first_no
    from src s
    group by coalesce(s.gid::text, 'new:' || s.gkey), s.gid, s.kind, s.code, s.gkey
  ), counted as (
    select g.*, count(*) over () as n_groups from grp g
  ), priced as (
    select c.*, (c.n_groups > 1 and c.kind <> 'package') as is_typed, pr.selling_paise as price, coalesce(pr.own, false) as own
    from counted c
    left join lateral authz.bill_group_price_at(p_version, c.gid) pr
      on c.n_groups > 1 and c.kind <> 'package' and c.gid is not null
  ), agg as (
    select bool_or(p.is_typed and p.price is null) as missing,
           -- sum(bigint) is numeric; RETURN QUERY needs total_paise to be bigint.
           (sum(p.price) filter (where p.is_typed))::bigint as typed_sum
    from priced p
  )
  select p.ref, p.gid, dg.group_no, p.kind, p.code, p.gkey, p.ids, p.nos, p.is_typed,
         case when p.is_typed then p.price end, p.is_typed and p.own,
         case when p.n_groups = 1 then v_total
              when p.kind = 'package' then
                case when not coalesce(a.missing, true) and v_total is not null and a.typed_sum is not null
                          and v_total >= a.typed_sum then v_total - a.typed_sum end
              else p.price end
  from priced p
  cross join agg a
  left join public.deal_bill_groups dg on dg.id = p.gid
  order by dg.group_no nulls last, p.first_no;
end;
$$;

create function authz.bill_price_state(p_version uuid, p_persisted boolean default false) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_groups integer;
  v_pkg boolean;
  v_missing boolean;
  v_sum bigint;
  v_total bigint;
begin
  select count(*)::integer, coalesce(bool_or(l.group_kind = 'package'), false),
         coalesce(bool_or(l.typed and l.selling_paise is null), false),
         coalesce(sum(l.selling_paise) filter (where l.typed), 0)
  into v_groups, v_pkg, v_missing, v_sum
  from authz.bill_price_lines(p_version, p_persisted) l;
  if v_groups <= 1 then
    return 'not_needed';
  end if;
  if v_missing then
    return 'service_price_missing';
  end if;
  select c.selling_total_paise into v_total from public.booking_version_commercials c where c.version_id = p_version;
  if v_total is null then
    return 'total_missing';
  end if;
  if (v_pkg and v_sum > v_total) or (not v_pkg and v_sum <> v_total) then
    return 'prices_do_not_add_up';
  end if;
  return 'complete';
end;
$$;

-- The Book now readiness item (blocking): only for a package draft whose
-- branch has the price box On and which is not flight-only.
create function authz.bill_price_issue(p_version uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_state text;
begin
  select * into v_ver from public.booking_versions v where v.id = p_version;
  if v_ver.id is null or v_ver.status <> 'draft' or v_ver.service_type <> 'package' then
    return null;
  end if;
  if not authz.bill_service_prices_on(v_ver.legal_entity_id, v_ver.branch_id) then
    return null;
  end if;
  if authz.version_flight_only(v_ver.id) then
    return null;
  end if;
  v_state := authz.bill_price_state(v_ver.id, false);
  return case when v_state in ('service_price_missing', 'prices_do_not_add_up') then v_state end;
end;
$$;

comment on function authz.bill_groups_plan(uuid) is
  'Billing S1: the bill grouping rule (billing plan section 2) for a booking version''s live items; group_id null = a group still to be made. No writes. Internal; no grant.';
comment on function authz.bill_groups_sync(uuid) is
  'Billing S1: makes missing bill groups and sets the version''s members from authz.bill_groups_plan. Locks the version row, then the Deal''s grouping lock. No-op once frozen. Internal; no grant.';
comment on function authz.bill_groups_freeze(uuid) is
  'Billing S1: sync, then freeze a non-draft version''s bill grouping for good (bill engine). Internal; no grant.';
comment on function authz.bill_price_lines(uuid, boolean) is
  'Billing S1: one line per bill group of a version with its typed price and bill total (one group = the Deal total; package = Deal total less the typed prices). Internal; no grant.';
comment on function authz.bill_price_state(uuid, boolean) is
  'Billing S1: not_needed, service_price_missing, total_missing, prices_do_not_add_up or complete. Internal; no grant.';
comment on function authz.bill_price_issue(uuid) is
  'Billing S1: the Book now readiness item (service_price_missing or prices_do_not_add_up) for a package draft with the price box On and not flight-only; null otherwise. Internal; no grant.';
comment on function authz.bill_group_is_billed(uuid) is
  'Billing S1: the group has an Invoice released at some time (customer_documents.bill_group_id, slice B). Internal; no grant.';

revoke all on function authz.bill_flights_separate(uuid), authz.bill_group_is_billed(uuid), authz.bill_groups_plan(uuid),
  authz.bill_groups_sync(uuid), authz.bill_groups_freeze(uuid), authz.bill_group_price_at(uuid, uuid),
  authz.bill_price_lines(uuid, boolean), authz.bill_price_state(uuid, boolean), authz.bill_price_issue(uuid)
from public, anon, authenticated, service_role;

commit;
