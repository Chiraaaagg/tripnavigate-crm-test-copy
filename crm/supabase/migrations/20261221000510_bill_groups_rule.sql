-- TripNavigate CRM - issues batch 6 (bills, implementer B), 2 of 17: the
-- grouping rule and the money rule of bill groups.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 7 (row "…0510", from BL 0210), 7.1
-- (totals from the selling lines), D8, D9 and D14 (frozen 16 December 2026).
-- Ported from branch claude/billing (bc7c8445) file
-- 20261215000210_bill_groups_rule.sql (billing plan sections 1.4, 1.7 and 2,
-- owner answers of 24 November 2026, bl-brief.md of 3 December 2026).
--
-- Changes against BL 0210 (issues batch 6; owner Q10 and Q2 of 16 December
-- 2026: the Deal total is the sum of the per-service selling prices less the
-- discount lines; each discount names one service and lowers that service's
-- bill):
--   * authz.bill_group_price_at and authz.bill_price_issue are NOT created
--     (D8: no typed price, no Book now readiness item of its own; readiness
--     of the selling lines is implementer A's price_missing).
--   * authz.bill_price_lines: same signature and result columns as BL
--     0210:304; body REWRITTEN over the selling lines (7.1). typed is always
--     false, selling_paise and own_price always null / false. total_paise:
--       - model 2 (authz.sp_model = 2): the sum of authz.sp_item_net(version,
--         item) over the group's live member items (the item's rows less its
--         discount, owner Q2); null when any member's net is null;
--       - model 1 with exactly one group: the version's selling total;
--       - model 1 with two or more groups: null (D9: never split by cost).
--     The persisted source (p_persisted) leaves out cancelled items, like
--     authz.cdoc_group_items does, so the group totals and the bills agree.
--   * authz.bill_price_state: same signature; body REWRITTEN (7.1):
--       'not_needed'             model 1, one group (or no group at all);
--       'total_missing'          model 1, one group, no Deal selling total;
--       'not_priced_per_service' model 1, two or more groups (D9);
--       'service_price_missing'  model 2, a group total is null;
--       'complete'               model 2, every group total known.
--     The BL code 'prices_do_not_add_up' is gone: for model 2 the group
--     totals add up to the Deal total by construction (the Deal total is
--     authz.sp_total, written only by authz.sp_total_sync, implementer A).
--   * New authz.bill_group_discount(p_group, p_version) returns bigint: the
--     discounts (booking_version_service_discounts, implementer A, contract
--     6.2) of the group's live member items in the version; 0 when none or
--     for a model 1 version. For the bill reads (discountPaise, D14). Staff
--     only through its callers; never in a printed bill.
--   * authz.bill_service_prices_on is not read anywhere (D7).
--   Unchanged from BL 0210: authz.bill_flights_separate,
--   authz.bill_group_is_billed (to_jsonb read; 20261221000610 replaces it
--   with the direct column read once the column exists), authz.bill_groups_plan,
--   authz.bill_groups_sync, authz.bill_groups_freeze. Changed lines carry
--   "B6 (20261221000510)".
--
-- Names of implementer A read here (frozen by contract 6.3 and 6.2; plpgsql
-- bodies, so they are resolved when the functions run): authz.sp_model(uuid)
-- returns smallint, authz.sp_item_net(uuid, uuid) returns bigint, table
-- public.booking_version_service_discounts (booking_version_id,
-- service_item_id, amount_paise).
--
-- New internal functions (security definer, empty search_path, no grant):
--
--   authz.bill_flights_separate(p_version uuid) returns boolean
--     How the version's flights were sold: the version's own choice, else the
--     nearest earlier version it revises, else false (one ticket booking).
--   authz.bill_group_is_billed(p_group uuid) returns boolean
--     The group has an Invoice that was released at some time (released_at
--     set: released, replaced or cancelled after release).
--   authz.bill_groups_plan(p_version uuid) returns table
--     (service_item_id, item_no, service_type, group_kind, svc_code,
--      group_key, group_id)
--     The grouping rule (billing plan section 2) for the version's live items
--     (items with facts in the version, not cancelled). No writes. group_id is
--     the existing group the item belongs to, or null when a new group must be
--     made. Rules:
--       * Land services (hotel, transfer, activity) of two or more types form
--         the package (PKG), one group per Deal.
--       * Hotels as the only land type: one group per hotel item (HTL:<item>).
--         Transfers alone: one TRF group. Activities alone: one ACT group.
--       * Flights: one FLT group, or one per flight item (FLT:<item>) when the
--         version's flights are separate ticket bookings.
--       * Visa: one VIS group. Passport: one PPT group.
--       * An item stays in the group it was in (this version first, else the
--         newest version), while its key still applies.
--       * A new item joins the open group of its key: a group not billed yet.
--         When every group of the key was billed, a new group is made (a
--         service added after its bill was released gets a new bill), except
--         the package.
--   authz.bill_groups_sync(p_version uuid) returns void
--     Writes the plan: makes the missing groups (numbered per Deal in the
--     order of their first item) and sets the version's members. Locks the
--     booking version row, then a transaction advisory lock per Deal. A
--     no-op once the version's grouping is frozen.
--   authz.bill_groups_freeze(p_version uuid) returns void
--     Sync, then freeze the version's members for good (bill engine). Refuses
--     a draft (wrong_state, 55000): a draft keeps changing.
--   authz.bill_price_lines(p_version uuid, p_persisted boolean default false)
--   authz.bill_price_state(p_version uuid, p_persisted boolean default false)
--   authz.bill_group_discount(p_group uuid, p_version uuid) returns bigint
--     As above.
--
-- Not behind a switch: internal functions only; nothing calls them until a
-- billing command, read or the bill engine does.
--
-- Refusal tokens: not_found (P0002), wrong_state (55000).
-- Rollback (forward-only): a NEW migration re-creating the functions with
-- corrected bodies; nothing outside billing calls them.
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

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

-- Reads customer_documents.bill_group_id (20261221000600) through to_jsonb, so
-- it is false until that column exists; 20261221000610 replaces this body
-- with the direct column read (same meaning).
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
-- 5. The money rule: totals from the selling lines (contract 7.1)
-- ===========================================================================

-- B6 (20261221000510): authz.bill_group_price_at of BL 0210 is not created (D8).

-- Same signature and result columns as BL 0210:304; body rewritten (contract 7.1).
create function authz.bill_price_lines(p_version uuid, p_persisted boolean default false)
returns table (group_ref text, group_id uuid, group_no integer, group_kind text, svc_code text, group_key text,
               item_ids uuid[], item_nos integer[], typed boolean, selling_paise bigint, own_price boolean,
               total_paise bigint)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_total bigint;
  v_model smallint;  -- B6 (20261221000510)
begin
  select c.selling_total_paise into v_total from public.booking_version_commercials c where c.version_id = p_version;
  v_model := coalesce(authz.sp_model(p_version), 1);  -- B6 (20261221000510): 1 package price, 2 price per service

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
      and i.state <> 'cancelled'  -- B6 (20261221000510): as authz.cdoc_group_items
  ), grp as (
    select coalesce(s.gid::text, 'new:' || s.gkey) as ref, s.gid, s.kind, s.code, s.gkey,
           array_agg(s.item_id order by s.ino) as ids, array_agg(s.ino order by s.ino) as nos, min(s.ino) as first_no
    from src s
    group by coalesce(s.gid::text, 'new:' || s.gkey), s.gid, s.kind, s.code, s.gkey
  ), counted as (
    select g.*, count(*) over () as n_groups from grp g
  ), netted as (
    -- B6 (20261221000510): model 2, the group's member items' nets (rows less
    -- their discount); null as soon as one member's net is null.
    select c.*,
           case when v_model = 2 then (
             select case when count(*) = count(n.net) then sum(n.net)::bigint end
             from unnest(c.ids) x(item_id)
             cross join lateral (select authz.sp_item_net(p_version, x.item_id) as net) n) end as net_total
    from counted c
  )
  -- B6 (20261221000510): nothing is typed any more (D8).
  select p.ref, p.gid, dg.group_no, p.kind, p.code, p.gkey, p.ids, p.nos, false, null::bigint, false,
         case when v_model = 2 then p.net_total
              when p.n_groups = 1 then v_total
              else null::bigint end
  from netted p
  left join public.deal_bill_groups dg on dg.id = p.gid
  order by dg.group_no nulls last, p.first_no;
end;
$$;

-- Same signature as BL 0210; body rewritten (contract 7.1).
create function authz.bill_price_state(p_version uuid, p_persisted boolean default false) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_groups integer;
  v_missing boolean;
  v_total bigint;
  v_model smallint;
begin
  v_model := coalesce(authz.sp_model(p_version), 1);
  select count(*)::integer, coalesce(bool_or(l.total_paise is null), false)
  into v_groups, v_missing
  from authz.bill_price_lines(p_version, p_persisted) l;
  if v_groups = 0 then
    return 'not_needed';
  end if;
  if v_model = 2 then
    return case when v_missing then 'service_price_missing' else 'complete' end;
  end if;
  if v_groups > 1 then
    return 'not_priced_per_service';
  end if;
  select c.selling_total_paise into v_total from public.booking_version_commercials c where c.version_id = p_version;
  return case when v_total is null then 'total_missing' else 'not_needed' end;
end;
$$;

-- B6 (20261221000510): authz.bill_price_issue of BL 0210 is not created (D8).

-- The discount lines (contract 6.2, D13) of a group's live member items in one
-- version: what the bill reads show as "Includes a discount of ..." (D14).
-- 0 when none, for a model 1 version, or before the grouping is stored.
create function authz.bill_group_discount(p_group uuid, p_version uuid) returns bigint
language plpgsql stable security definer set search_path = '' as $$
begin
  if p_group is null or p_version is null or coalesce(authz.sp_model(p_version), 1) <> 2 then
    return 0;
  end if;
  return coalesce((
    select sum(d.amount_paise)::bigint
    from public.bill_group_members m
    join public.service_items i on i.id = m.service_item_id and i.state <> 'cancelled'
    join public.booking_version_service_discounts d
      on d.booking_version_id = m.booking_version_id and d.service_item_id = m.service_item_id
    where m.bill_group_id = p_group and m.booking_version_id = p_version), 0);
end;
$$;

comment on function authz.bill_groups_plan(uuid) is
  'Billing (issues batch 6, 20261221000510): the bill grouping rule (billing plan section 2) for a booking version''s live items; group_id null = a group still to be made. No writes. Internal; no grant.';
comment on function authz.bill_groups_sync(uuid) is
  'Billing (issues batch 6, 20261221000510): makes missing bill groups and sets the version''s members from authz.bill_groups_plan. Locks the version row, then the Deal''s grouping lock. No-op once frozen. Internal; no grant.';
comment on function authz.bill_groups_freeze(uuid) is
  'Billing (issues batch 6, 20261221000510): sync, then freeze a non-draft version''s bill grouping for good (bill engine). Internal; no grant.';
comment on function authz.bill_price_lines(uuid, boolean) is
  'Billing (issues batch 6, 20261221000510): one line per bill group of a version with its bill total: model 2 = the members'' selling lines less their discounts (authz.sp_item_net); model 1 = the Deal total for one group, null for several (never split). Internal; no grant.';
comment on function authz.bill_price_state(uuid, boolean) is
  'Billing (issues batch 6, 20261221000510): not_needed, total_missing, not_priced_per_service, service_price_missing or complete. Internal; no grant.';
comment on function authz.bill_group_discount(uuid, uuid) is
  'Billing (issues batch 6, 20261221000510): the discount lines of a bill group''s members in one version (whole paise; 0 when none). Staff reads only. Internal; no grant.';
comment on function authz.bill_group_is_billed(uuid) is
  'Billing (issues batch 6, 20261221000510): the group has an Invoice released at some time (customer_documents.bill_group_id). Internal; no grant.';

revoke all on function authz.bill_flights_separate(uuid), authz.bill_group_is_billed(uuid), authz.bill_groups_plan(uuid),
  authz.bill_groups_sync(uuid), authz.bill_groups_freeze(uuid), authz.bill_price_lines(uuid, boolean),
  authz.bill_price_state(uuid, boolean), authz.bill_group_discount(uuid, uuid)
from public, anon, authenticated, service_role;

commit;
