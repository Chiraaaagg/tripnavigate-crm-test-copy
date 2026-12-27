-- TripNavigate CRM - issues batch 6 (bills, implementer B), 5 of 17: bills
-- per group, content.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 7 (row "…0600 to …0660"), 7.1, 7.2
-- (D9) and D8 (frozen 16 December 2026). Ported from branch claude/billing
-- (bc7c8445) file 20261215000310_bill_docs_content.sql (billing build plan
-- sections 1.3, 1.4, 1.6, 1.7, 2 and 4, revised by bl-brief.md; billing build
-- contract sections 1.3, 2 (D3, D4, D8, D9) and 2.1, 3 December 2026). File
-- numbers in comments and marks renumbered (BL 01xx -> 04xx, 02xx -> 05xx,
-- 03xx -> 06xx). Branch lines changed against main carry "Billing (<new
-- number>)"; lines changed by this port carry "B6 (20261221000610)".
--
-- Changes against BL 0310 (issues batch 6):
--   * authz.cdoc_group_totals, two or more groups: the hold codes come from
--     the rewritten authz.bill_price_state / authz.bill_price_lines
--     (20261221000510, totals from the selling lines less discounts). A
--     group with no total is held service_price_missing; the BL code
--     prices_do_not_add_up is never written (D8; the lead's hold check of
--     20261221000430 no longer allows it). One group on a version priced per
--     service with no Deal total: held service_price_missing too.
--   * authz.cdoc_build_group: a version priced as one package whose services
--     fall into two or more bill groups gets no group bill (D9): not_ready,
--     hint servicePrice (authz.bill_price_state(version, true) =
--     'not_priced_per_service'). The automatic rule (20261221000630) never
--     tries such a group, so it is neither drafted nor held.
--   * authz.cdoc_hold_hint: no pricesAddUp mapping.
--   Everything else is the BL 0310 text.
--
-- Group mode (billing contract D9 a, sticky per Deal): the Deal has a bill
-- with a bill group that is not discarded, OR its branch is in the billing
-- pilot (authz.bill_pilot_branch_ids, lead 20261221000420) and it has no draft
-- or released Deal-level Invoice. Outside group mode every Phase 2 / Phase 3
-- rule runs as before.
--
-- New internal functions (security definer, empty search_path, no grant;
-- the two pure text helpers cdoc_day and cdoc_bill_for_text are not definer):
--   authz.cdoc_group_mode(p_deal) boolean
--   authz.cdoc_group_items(p_group, p_version) setof uuid      live members
--   authz.cdoc_group_members_same(p_group, p_v1, p_v2) boolean
--   authz.cdoc_flight_batch_groups(p_deal, p_version) table   ticket batch ->
--                                     flight group, shared / split
--   authz.cdoc_group_totals(p_deal, p_version) table          totals and holds
--   authz.cdoc_group_cost(p_group, p_version) jsonb           {state, paise}
--   authz.cdoc_bill_for_text(p_group_kind) text               "Air tickets" ...
--   authz.cdoc_day(p_iso text) text                           "5 Jan 2027"
--   authz.cdoc_group_lines(p_group, p_version, p_total, p_destination) jsonb
--   authz.cdoc_build_group(p_group, p_kind, p_replaces, p_tally) jsonb  cdoc-2
--   authz.cdoc_doc_build(p_doc, p_tally) jsonb    Deal-level or group build
--   authz.cdoc_hold_hint(p_code) text             hold code -> not_ready hint
--   authz.cdoc_deal_total(p_deal) bigint          what the bills add up to
--   authz.cdoc_deal_billed(p_deal, p_exclude) bigint  released group Invoices
--                                                     less group credit notes
--   authz.cdoc_bill_cost_view(p_document) jsonb   cost block for reads
-- Replaced:
--   authz.cdoc_source_hash(uuid): body from
--     20261204000210_customer_documents_commands.sql:321 (the newest
--     definition; sorted search of all migrations on 17 December 2026);
--     dispatches through authz.cdoc_doc_build (same signature and result).
--   authz.bill_group_is_billed(uuid) (20261221000510): same meaning, direct
--     read of customer_documents.bill_group_id instead of to_jsonb.
--
-- Totals:
--   * Flight-only Deal (flight class with flight-only ticket batches): the
--     Flight desk's ticket totals (owner answer 3 b, 24 November 2026); one
--     group = every flight-only batch of the Deal, several groups = the
--     batches covering each group's sectors.
--   * One bill group: the Deal total (selling_total_paise of the version;
--     for a version priced per service that is the sum of the selling lines
--     less the discounts, implementer A's authz.sp_total_sync).
--   * Several groups: totals from authz.bill_price_lines(version, true): each
--     group's member items' selling lines less their discounts. A null total
--     is 0 with the hold service_price_missing.
--   * Flight groups: a ticket batch whose sectors belong to two or more flight
--     groups is "shared". While it has no active split
--     (bill_flight_batch_splits, 20261221000650) every flight group it
--     touches is held flight_cost_split_needed. A batch is never counted in
--     two groups.
-- Cost: flight = supplier cost of the ticket batches that cover the group's
-- active sectors; hotel, transfer, activity = authz.purchase_agreed_cost of
-- each item's open Purchase task; visa, passport = the government and service
-- fee entries of each item's open task; package = not_shown. Staff screens
-- only, never on the bill.
--
-- cdoc-2 content (Invoices of a bill group; Advance Invoices stay cdoc-1):
--   schema, kind, title, number, issueDate, company, branch, customer, deal,
--   trip, bill {code, groupNo, forText}, lines [{label, detail, amountPaise |
--   null}], totalPaise (net of discounts; no discount line, contract 7.1),
--   credits, gstInvoiceNumber (always null for a group bill), replaces. No
--   paid, balance, plan, cost or difference.
--
-- The bodies that read bill_flight_batch_splits (created in 0650) and
-- implementer A's names are plpgsql, so they are resolved when they run.
--
-- Not behind a switch: nothing calls the group build while the bill pilot
-- list is empty (authz.cdoc_group_mode is false for every Deal).
--
-- Refusal tokens: none (the build never raises: {issue: 'not_ready', hint}).
-- Audit: none here.
-- Rollback (forward-only): a NEW migration restoring authz.cdoc_source_hash
-- from 20261204000210:321 and authz.bill_group_is_billed from
-- 20261221000510.
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Group mode and members
-- ===========================================================================

-- Contract D9 (a): sticky per Deal, so a branch leaving or joining the pilot
-- never gives one Deal both a Deal-level Invoice and group bills.
create function authz.cdoc_group_mode(p_deal uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
begin
  select * into v_deal from public.deals d where d.id = p_deal;
  if v_deal.id is null then
    return false;
  end if;
  if exists (select 1 from public.customer_documents c
             where c.deal_id = p_deal and c.bill_group_id is not null and c.status <> 'discarded') then
    return true;
  end if;
  return coalesce(v_deal.branch_id = any (authz.bill_pilot_branch_ids(v_deal.legal_entity_id)), false)
    and not exists (select 1 from public.customer_documents c
                    where c.deal_id = p_deal and c.bill_group_id is null and c.kind = 'invoice'
                      and c.status in ('draft', 'released'));
end;
$$;

-- Replaces 20261221000510_bill_groups_rule.sql (same signature and
-- meaning): the group has an Invoice with released_at set. Direct column read.
create or replace function authz.bill_group_is_billed(p_group uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.customer_documents d
                 where d.bill_group_id = p_group and d.kind = 'invoice' and d.released_at is not null)
$$;

-- The live service items of a group in one booking version (a cancelled item leaves its group).
create function authz.cdoc_group_items(p_group uuid, p_version uuid) returns setof uuid
language sql stable security definer set search_path = '' as $$
  select m.service_item_id
  from public.bill_group_members m join public.service_items i on i.id = m.service_item_id
  where m.bill_group_id = p_group and m.booking_version_id = p_version and i.state <> 'cancelled'
$$;

create function authz.cdoc_group_members_same(p_group uuid, p_v1 uuid, p_v2 uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select not exists (
    (select x from authz.cdoc_group_items(p_group, p_v1) x except select y from authz.cdoc_group_items(p_group, p_v2) y)
    union all
    (select y from authz.cdoc_group_items(p_group, p_v2) y except select x from authz.cdoc_group_items(p_group, p_v1) x))
$$;

-- ===========================================================================
-- 2. Totals and cost
-- ===========================================================================

-- Contract 2.1: every ticket batch of the Deal with each flight group of the
-- version it touches (through the active sectors of the group's live items).
-- shared = the batch touches two or more flight groups; split_ok = shared and
-- every touched group has an active split line; split_* = this group's line.
create function authz.cdoc_flight_batch_groups(p_deal uuid, p_version uuid)
returns table (batch_id uuid, group_id uuid, shared boolean, split_ok boolean, split_cost_paise bigint,
               split_customer_paise bigint)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
begin
  return query
  with touch as (
    select distinct t.id as bid, g.id as gid
    from public.flight_ticket_batches t
    join public.flight_sectors s on s.id = any (t.sector_ids) and s.status = 'active'
    join public.bill_group_members m on m.service_item_id = s.service_item_id and m.booking_version_id = p_version
    join public.deal_bill_groups g on g.id = m.bill_group_id and g.group_kind = 'flight'
    join public.service_items i on i.id = m.service_item_id and i.state <> 'cancelled'
    where t.deal_id = p_deal
  ), cnt as (
    select x.bid, count(*)::integer as n from touch x group by x.bid
  ), lines as (
    select sp.batch_id as bid, sp.bill_group_id as gid, sp.cost_paise, sp.customer_total_paise
    from public.bill_flight_batch_splits sp
    where sp.deal_id = p_deal and sp.status = 'active'
  )
  select x.bid, x.gid, c.n >= 2,
         c.n >= 2 and not exists (select 1 from touch y
                                  where y.bid = x.bid
                                    and not exists (select 1 from lines l where l.bid = y.bid and l.gid = y.gid)),
         l.cost_paise, l.customer_total_paise
  from touch x
  join cnt c on c.bid = x.bid
  left join lines l on l.bid = x.bid and l.gid = x.gid;
end;
$$;

create function authz.cdoc_group_totals(p_deal uuid, p_version uuid)
returns table (group_id uuid, group_kind text, total_paise bigint, hold_code text)
language plpgsql stable security definer set search_path = '' as $$
#variable_conflict use_column
declare
  v_ids uuid[];
  v_kinds text[];
  v_selling bigint;
  v_flight_only boolean;
  v_state text;
  v_hold text;
  v_split_held uuid[];
begin
  select array_agg(g.id order by g.group_no, g.id), array_agg(g.group_kind order by g.group_no, g.id)
    into v_ids, v_kinds
  from public.deal_bill_groups g
  where g.deal_id = p_deal and exists (select 1 from authz.cdoc_group_items(g.id, p_version));
  if coalesce(cardinality(v_ids), 0) = 0 then
    return;
  end if;
  select c.selling_total_paise into v_selling from public.booking_version_commercials c where c.version_id = p_version;
  v_selling := coalesce(v_selling, 0);
  v_flight_only := coalesce(authz.deal_service_class(p_version) like 'flight%', false)
    and exists (select 1 from public.flight_ticket_batches t where t.deal_id = p_deal and t.deal_kind = 'flight_only');
  -- Contract 2.1: flight groups touched by a shared batch that is not split yet.
  select coalesce(array_agg(distinct f.group_id), array[]::uuid[]) into v_split_held
  from authz.cdoc_flight_batch_groups(p_deal, p_version) f
  where f.shared and not f.split_ok;

  if v_flight_only then
    -- Owner answer 3 b: the Flight desk's ticket totals (as built, 20261204000210:121).
    if cardinality(v_ids) = 1 then
      return query select v_ids[1], v_kinds[1],
        coalesce((select sum(t.customer_total_paise) from public.flight_ticket_batches t
                  where t.deal_id = p_deal and t.deal_kind = 'flight_only'), 0)::bigint, null::text;
    else
      -- Each batch counts once: in its one group, or by its split lines (contract 2.1).
      return query
      with per_group as (
        select f.group_id as gid,
               sum(case when f.shared then f.split_customer_paise else t.customer_total_paise end)::bigint as amt
        from authz.cdoc_flight_batch_groups(p_deal, p_version) f
        join public.flight_ticket_batches t on t.id = f.batch_id
        where t.deal_kind = 'flight_only'
        group by f.group_id
      )
      select g.id, g.kind,
        case when g.id = any (v_split_held) then 0 else coalesce(pg.amt, 0) end::bigint,
        case when g.id = any (v_split_held) then 'flight_cost_split_needed' end::text
      from unnest(v_ids, v_kinds) with ordinality g(id, kind, n)
      left join per_group pg on pg.gid = g.id
      order by g.n;
    end if;
    return;
  end if;

  if cardinality(v_ids) = 1 then
    -- B6 (20261221000610): a version priced per service whose total is gone
    -- (a line lost its price through a change) is held service_price_missing.
    return query select v_ids[1], v_kinds[1], v_selling,
      case when coalesce(authz.sp_model(p_version), 1) = 2
                and not exists (select 1 from public.booking_version_commercials c
                                where c.version_id = p_version and c.selling_total_paise is not null)
           then 'service_price_missing' end::text;
    return;
  end if;

  -- B6 (20261221000610): totals from the selling lines less discounts
  -- (20261221000510, contract 7.1). A null total is 0 with the hold
  -- service_price_missing; prices_do_not_add_up is never written (D8).
  v_state := authz.bill_price_state(p_version, true);
  v_hold := case
    when v_state in ('service_price_missing', 'not_priced_per_service', 'total_missing') then 'service_price_missing' end;
  return query select g.id, g.kind,
    coalesce(l.total_paise, 0)::bigint,
    coalesce(v_hold,
             case when l.total_paise is null then 'service_price_missing' end,  -- B6 (20261221000610)
             case when g.id = any (v_split_held) then 'flight_cost_split_needed' end)::text
  from unnest(v_ids, v_kinds) with ordinality g(id, kind, n)
  left join authz.bill_price_lines(p_version, true) l on l.group_id = g.id
  order by g.n;
end;
$$;

-- The desks' agreed or committed cost of a group: {state: known | not_known | not_shown, paise}.
create function authz.cdoc_group_cost(p_group uuid, p_version uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_group public.deal_bill_groups%rowtype;
  v_items uuid[];
  v_sectors uuid[];
  v_item uuid;
  v_task uuid;
  v_amount bigint;
  v_cost bigint := 0;
  v_unknown jsonb := jsonb_build_object('state', 'not_known', 'paise', null);
begin
  select * into v_group from public.deal_bill_groups g where g.id = p_group;
  if v_group.id is null then
    return v_unknown;
  end if;
  if v_group.group_kind = 'package' then
    return jsonb_build_object('state', 'not_shown', 'paise', null);
  end if;
  v_items := array(select authz.cdoc_group_items(p_group, p_version));
  if cardinality(v_items) = 0 then
    return v_unknown;
  end if;
  if v_group.group_kind = 'flight' then
    select array_agg(s.id) into v_sectors from public.flight_sectors s
    where s.service_item_id = any (v_items) and s.status = 'active';
    if v_sectors is null or exists (
         select 1 from unnest(v_sectors) x(id)
         where not exists (select 1 from public.flight_ticket_batches t where t.deal_id = v_group.deal_id and x.id = any (t.sector_ids))) then
      return v_unknown;
    end if;
    -- Contract 2.1: not known while a shared batch of this group waits for its split.
    if exists (select 1 from authz.cdoc_flight_batch_groups(v_group.deal_id, p_version) f
               where f.group_id = p_group and f.shared and not f.split_ok) then
      return v_unknown;
    end if;
    -- Own batches in full, shared batches by this group's split line (never counted twice).
    select coalesce(sum(case when f.shared then f.split_cost_paise else t.supplier_cost_paise end), 0)::bigint into v_cost
    from authz.cdoc_flight_batch_groups(v_group.deal_id, p_version) f
    join public.flight_ticket_batches t on t.id = f.batch_id
    where f.group_id = p_group;
    return jsonb_build_object('state', 'known', 'paise', v_cost::text);
  end if;
  foreach v_item in array v_items loop
    select t.id into v_task from public.fulfilment_tasks t
    where t.service_item_id = v_item and t.closed_state is null
      and (v_group.group_kind not in ('hotel', 'transfer', 'activity') or t.department = 'purchase')
    order by t.created_at desc, t.id desc limit 1;
    if v_task is null then
      return v_unknown;
    end if;
    if v_group.group_kind in ('hotel', 'transfer', 'activity') then
      select c.amount_paise into v_amount from authz.purchase_agreed_cost(v_task) c;
    else
      select sum(c.amount_paise)::bigint into v_amount from public.department_cost_entries c
      where c.task_id = v_task and c.department = 'visa' and c.cost_kind in ('government_fee', 'service_fee');
    end if;
    if v_amount is null then
      return v_unknown;
    end if;
    v_cost := v_cost + v_amount;
  end loop;
  return jsonb_build_object('state', 'known', 'paise', v_cost::text);
end;
$$;

-- ===========================================================================
-- 3. Lines
-- ===========================================================================

-- "2027-01-05" -> "5 Jan 2027"; anything else -> null.
create function authz.cdoc_day(p_iso text) returns text
language plpgsql immutable set search_path = '' as $$
begin
  if p_iso is null or p_iso !~ '^\d{4}-\d{2}-\d{2}$' then
    return null;
  end if;
  return to_char(p_iso::date, 'FMDD Mon YYYY');
exception when others then
  return null;
end;
$$;

-- Bill lines of a group (plan section 2). Package: one priced line plus the
-- hotels without prices; every other group: unpriced lines (the total prints
-- once). Labels are never empty; at most 50 lines.
create function authz.cdoc_group_lines(p_group uuid, p_version uuid, p_total bigint, p_destination text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_kind text;
  v_lines jsonb := '[]'::jsonb;
  r record;
  v_legs text;
  v_trav record;
  v_pnr text;
  v_found boolean;
begin
  select g.group_kind into v_kind from public.deal_bill_groups g where g.id = p_group;
  if v_kind = 'package' then
    v_lines := jsonb_build_array(jsonb_build_object('label', left('Holiday package' || coalesce(' · ' || nullif(btrim(p_destination), ''), ''), 200),
      'detail', null, 'amountPaise', p_total::text));
  end if;
  for r in
    select i.id, i.service_type, i.item_no, coalesce(f.facts, '{}'::jsonb) as facts
    from public.service_items i
    left join public.service_item_facts f on f.service_item_id = i.id and f.booking_version_id = p_version
    where i.id in (select authz.cdoc_group_items(p_group, p_version))
    order by i.item_no, i.id
  loop
    if v_kind = 'package' and r.service_type <> 'hotel' then
      continue;
    end if;
    if r.service_type = 'hotel' then
      v_lines := v_lines || jsonb_build_object(
        'label', left(coalesce(nullif(btrim(r.facts ->> 'hotelName'), ''), 'Hotel booking'), 200),
        'detail', left(nullif(concat_ws(' · ',
          nullif(btrim(r.facts ->> 'city'), ''),
          nullif(concat_ws(' to ', authz.cdoc_day(r.facts ->> 'checkIn'), authz.cdoc_day(r.facts ->> 'checkOut')), ''),
          case when coalesce(r.facts ->> 'rooms', '') ~ '^[1-9][0-9]{0,2}$'
               then (r.facts ->> 'rooms') || case when r.facts ->> 'rooms' = '1' then ' room' else ' rooms' end end,
          nullif(btrim(r.facts ->> 'roomType'), ''),
          nullif(btrim(r.facts ->> 'mealPlan'), '')), ''), 300),
        'amountPaise', null);
    elsif r.service_type = 'transfer' then
      v_lines := v_lines || jsonb_build_object(
        'label', left(coalesce(nullif(btrim(r.facts ->> 'route'), ''),
                               nullif(concat_ws(' → ', nullif(btrim(r.facts ->> 'pickup'), ''), nullif(btrim(r.facts ->> 'drop'), '')), ''),
                               'Transfer'), 200),
        'detail', left(nullif(concat_ws(' · ', authz.cdoc_day(r.facts ->> 'date'), nullif(btrim(r.facts ->> 'vehicleType'), ''),
          case when coalesce(r.facts ->> 'quantity', '') ~ '^[1-9][0-9]{0,2}$' then 'Quantity ' || (r.facts ->> 'quantity') end), ''), 300),
        'amountPaise', null);
    elsif r.service_type = 'activity' then
      v_lines := v_lines || jsonb_build_object(
        'label', left(coalesce(nullif(btrim(r.facts ->> 'name'), ''), 'Activity'), 200),
        'detail', left(nullif(concat_ws(' · ', nullif(btrim(r.facts ->> 'city'), ''), authz.cdoc_day(r.facts ->> 'date'),
          case when coalesce(r.facts ->> 'participants', '') ~ '^[1-9][0-9]{0,2}$' then (r.facts ->> 'participants') || ' people' end), ''), 300),
        'amountPaise', null);
    elsif r.service_type = 'flight' then
      select string_agg(concat_ws(', ', concat_ws(' → ', l ->> 'from', l ->> 'to'), authz.cdoc_day(l ->> 'date')), '; ' order by (l ->> 'legNo')::integer)
        into v_legs
      from jsonb_array_elements(authz.flight_facts_legs(r.facts)) l;
      v_found := false;
      for v_trav in
        select t.seq, t.full_name from public.service_item_travellers st
        join public.booking_version_travellers t on t.booking_version_id = st.booking_version_id and t.seq = st.traveller_seq
        where st.booking_version_id = p_version and st.service_item_id = r.id
        order by t.seq
      loop
        v_found := true;
        -- The PNR once the Flight desk has recorded it (plan section 2, owner answer 2 a).
        select string_agg(distinct x.airline_pnr, ', ') into v_pnr
        from public.flight_ticket_revisions x join public.flight_sectors s on s.id = x.sector_id
        where s.service_item_id = r.id and s.status = 'active' and x.traveller_seq = v_trav.seq;
        v_lines := v_lines || jsonb_build_object(
          'label', left(coalesce(nullif(btrim(v_trav.full_name), ''), 'Passenger ' || v_trav.seq), 200),
          'detail', left(nullif(concat_ws(' · ', v_legs, 'PNR ' || v_pnr), ''), 300),
          'amountPaise', null);
      end loop;
      if not v_found then
        v_lines := v_lines || jsonb_build_object('label', 'Air tickets', 'detail', left(v_legs, 300), 'amountPaise', null);
      end if;
    elsif r.service_type in ('visa', 'passport') then
      v_found := false;
      for v_trav in
        select t.seq, t.full_name from public.service_item_travellers st
        join public.booking_version_travellers t on t.booking_version_id = st.booking_version_id and t.seq = st.traveller_seq
        where st.booking_version_id = p_version and st.service_item_id = r.id
        order by t.seq
      loop
        v_found := true;
        v_lines := v_lines || jsonb_build_object(
          'label', left(coalesce(nullif(btrim(v_trav.full_name), ''), 'Applicant ' || v_trav.seq), 200),
          'detail', left(authz.visa_facts_line(r.service_type, r.facts), 300),
          'amountPaise', null);
      end loop;
      if not v_found then
        v_lines := v_lines || jsonb_build_object(
          'label', case r.service_type when 'visa' then 'Visa services' else 'Passport services' end,
          'detail', left(authz.visa_facts_line(r.service_type, r.facts), 300), 'amountPaise', null);
      end if;
    end if;
  end loop;
  if jsonb_array_length(v_lines) = 0 then
    v_lines := jsonb_build_array(jsonb_build_object('label', 'Travel services', 'detail', null, 'amountPaise', null));
  end if;
  if jsonb_array_length(v_lines) > 50 then
    v_lines := (select jsonb_agg(e order by n) from jsonb_array_elements(v_lines) with ordinality x(e, n) where n <= 50);
  end if;
  return v_lines;
end;
$$;

-- ===========================================================================
-- 4. The group build (cdoc-2)
-- ===========================================================================

-- What the bill is for (content bill.forText; the "No bill yet" rows).
create function authz.cdoc_bill_for_text(p_group_kind text) returns text
language sql immutable set search_path = '' as $$
  select case p_group_kind
    when 'package' then 'Holiday package' when 'flight' then 'Air tickets' when 'hotel' then 'Hotel booking'
    when 'visa' then 'Visa services' when 'passport' then 'Passport services' when 'transfer' then 'Transfer services'
    when 'activity' then 'Sightseeing and activities' else 'Travel services' end
$$;

-- What a group's Invoice carries now. Same result keys as authz.cdoc_build
-- (20261204000210:155) plus holds (hold codes), costState, costPaise,
-- billGroupId and svcCode. Never raises: {issue: 'not_ready', hint} instead.
create function authz.cdoc_build_group(p_group uuid, p_kind text, p_replaces uuid, p_tally uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_group public.deal_bill_groups%rowtype;
  v_deal public.deals%rowtype;
  v_branch public.branches%rowtype;
  v_version uuid;
  v_basis text;
  v_tot record;
  v_cost jsonb;
  v_trip jsonb;
  v_dest text;
  v_replaces jsonb;
  v_content jsonb;
begin
  select * into v_group from public.deal_bill_groups g where g.id = p_group;
  if v_group.id is null or p_kind is distinct from 'invoice' then
    return jsonb_build_object('issue', 'not_ready', 'hint', 'billGroup');
  end if;
  select * into v_deal from public.deals d where d.id = v_group.deal_id;
  if v_deal.id is null then
    return jsonb_build_object('issue', 'not_ready', 'hint', 'dealId');
  end if;
  if not authz.cdoc_group_mode(v_deal.id) then
    return jsonb_build_object('issue', 'not_ready', 'hint', 'billGroup');
  end if;
  -- A cancellation settlement is billed by credit notes per bill (plan 1.5, agent C).
  if authz.cdoc_settlement_charge(v_deal.id) is not null then
    return jsonb_build_object('issue', 'not_ready', 'hint', 'basis');
  end if;
  select b.version_id, b.basis into v_version, v_basis from authz.dues_basis(v_deal.id) b limit 1;
  if v_version is null or v_basis <> 'approved' then
    return jsonb_build_object('issue', 'not_ready', 'hint', 'basis');
  end if;
  -- B6 (20261221000610): a booking priced as one package gets one bill only (D9).
  if authz.bill_price_state(v_version, true) = 'not_priced_per_service' then
    return jsonb_build_object('issue', 'not_ready', 'hint', 'servicePrice');
  end if;
  select t.* into v_tot from authz.cdoc_group_totals(v_deal.id, v_version) t where t.group_id = p_group;
  if not found then
    -- No live service of this group in the approved booking.
    return jsonb_build_object('issue', 'not_ready', 'hint', 'billGroup');
  end if;
  if p_replaces is not null then
    select jsonb_build_object('number', r.number) into v_replaces
    from public.customer_documents r where r.id = p_replaces and r.bill_group_id = p_group and r.number is not null;
    if v_replaces is null then
      return jsonb_build_object('issue', 'not_ready', 'hint', 'replacesDocumentId');
    end if;
  end if;
  -- Contract D3: a group bill never prints an official number (p_tally is ignored).
  select * into v_branch from public.branches b where b.id = v_deal.branch_id;
  v_cost := authz.cdoc_group_cost(p_group, v_version);
  v_trip := coalesce(authz.cdoc_trip(v_version),
    jsonb_build_object('destination', null, 'startDate', null, 'endDate', null, 'travellerCount', null));
  v_dest := v_trip ->> 'destination';
  v_content := jsonb_build_object(
    'schema', 'cdoc-2',
    'kind', p_kind,
    'title', authz.cdoc_title(p_kind),
    'number', null,
    'issueDate', null,
    'company', authz.cdoc_company(v_deal.branch_id),
    'branch', jsonb_build_object('code', v_branch.code, 'name', v_branch.name),
    'customer', authz.cdoc_customer(v_deal.id),
    'deal', jsonb_build_object('reference', v_deal.reference, 'dealNumber', v_deal.source_deal_id::text),
    'trip', v_trip,
    'bill', jsonb_build_object('code', v_group.svc_code, 'groupNo', v_group.group_no,
      'forText', authz.cdoc_bill_for_text(v_group.group_kind)),
    'lines', authz.cdoc_group_lines(p_group, v_version, v_tot.total_paise, v_dest),
    'totalPaise', v_tot.total_paise::text,
    'credits', null,
    'gstInvoiceNumber', null,
    'replaces', v_replaces);
  return jsonb_build_object('issue', null, 'hint', null, 'content', v_content, 'totalPaise', v_tot.total_paise::text,
    'warnings', '[]'::jsonb, 'basisVersionId', v_version, 'creditsDocumentId', null,
    'holds', case when v_tot.hold_code is null then '[]'::jsonb else jsonb_build_array(v_tot.hold_code) end,
    'costState', v_cost ->> 'state', 'costPaise', v_cost ->> 'paise',
    'billGroupId', p_group, 'svcCode', v_group.svc_code);
end;
$$;

-- The build of an existing document: Deal-level (authz.cdoc_build) or group.
-- Agent C replaces this for group credit notes (kind credit_note with a bill group).
create function authz.cdoc_doc_build(p_doc public.customer_documents, p_tally uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when p_doc.bill_group_id is null
    then authz.cdoc_build(p_doc.deal_id, p_doc.kind, p_doc.receipt_id, p_doc.refund_request_id, p_doc.replaces_document_id, p_tally)
    else authz.cdoc_build_group(p_doc.bill_group_id, p_doc.kind, p_doc.replaces_document_id, p_tally) end
$$;

-- Replaces 20261204000210_customer_documents_commands.sql:321 (same signature):
-- the source hash of a group document comes from the group build.
create or replace function authz.cdoc_source_hash(p_document uuid) returns text
language sql stable security definer set search_path = '' as $$
  select authz.cdoc_build_hash(authz.cdoc_doc_build(c, c.tally_invoice_id))  -- Billing (20261221000610)
  from public.customer_documents c where c.id = p_document
$$;

-- The not_ready hint of a hold code (manual draft and release refusals).
create function authz.cdoc_hold_hint(p_code text) returns text
language sql immutable set search_path = '' as $$
  select case p_code when 'service_price_missing' then 'servicePrice'  -- B6 (20261221000610): no pricesAddUp
    when 'grouping_changed' then 'billGroup' when 'flight_cost_split_needed' then 'flightSplit' else p_code end
$$;

-- ===========================================================================
-- 5. Deal totals guard inputs (plan 1.7 item 5)
-- ===========================================================================

-- The Deal total the bills must not exceed: what the Deal-level Invoice
-- would carry (approved selling total, or the flight-only ticket totals).
create function authz.cdoc_deal_total(p_deal uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select x.total from authz.cdoc_invoice_expected(p_deal) x limit 1
$$;

-- Released Invoices of the Deal (group and, contract D9 b, Deal-level; less
-- p_exclude, the bill a replacement replaces) less released group credit notes.
create function authz.cdoc_deal_billed(p_deal uuid, p_exclude uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select coalesce(sum(case when c.kind = 'invoice' then c.total_paise else -c.total_paise end), 0)::bigint
  from public.customer_documents c
  where c.deal_id = p_deal and c.status = 'released' and c.id is distinct from p_exclude
    and ((c.bill_group_id is not null and c.kind in ('invoice', 'credit_note'))
         or (c.bill_group_id is null and c.kind = 'invoice'))
$$;

-- ===========================================================================
-- 6. Cost block of a bill for reads (staff-only callers)
-- ===========================================================================

-- {costState, costPaise, differencePaise} as the desks record it now, the
-- recorded (release or last checked) values, costChanged and costCheckedAt.
-- Null for a document without a bill group. The caller has checked access.
create function authz.cdoc_bill_cost_view(p_document uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_live jsonb;
  v_paise bigint;
begin
  select * into v from public.customer_documents c where c.id = p_document;
  if v.id is null or v.bill_group_id is null or v.kind <> 'invoice' then
    return null;
  end if;
  v_live := authz.cdoc_group_cost(v.bill_group_id, v.basis_version_id);
  v_paise := nullif(v_live ->> 'paise', '')::bigint;
  return jsonb_build_object(
    'costState', v_live ->> 'state',
    'costPaise', v_paise::text,
    'differencePaise', case when v_paise is not null then (v.total_paise - v_paise)::text end,
    'recordedCostState', v.cost_state,
    'recordedCostPaise', v.cost_paise::text,
    'costChanged', (v_live ->> 'state') <> 'not_shown'
      and ((v_live ->> 'state') is distinct from v.cost_state or v_paise is distinct from v.cost_paise),
    'costCheckedAt', v.cost_checked_at);
end;
$$;

-- ===========================================================================
-- 7. Grants: internal helpers only
-- ===========================================================================

revoke all on function
  authz.cdoc_group_mode(uuid), authz.bill_group_is_billed(uuid), authz.cdoc_group_items(uuid, uuid),
  authz.cdoc_group_members_same(uuid, uuid, uuid), authz.cdoc_flight_batch_groups(uuid, uuid),
  authz.cdoc_group_totals(uuid, uuid), authz.cdoc_group_cost(uuid, uuid), authz.cdoc_day(text), authz.cdoc_bill_for_text(text),
  authz.cdoc_group_lines(uuid, uuid, bigint, text), authz.cdoc_build_group(uuid, text, uuid, uuid),
  authz.cdoc_doc_build(public.customer_documents, uuid), authz.cdoc_hold_hint(text), authz.cdoc_deal_total(uuid),
  authz.cdoc_deal_billed(uuid, uuid), authz.cdoc_bill_cost_view(uuid)
  from public, anon, authenticated, service_role;

commit;
