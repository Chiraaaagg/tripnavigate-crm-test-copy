-- TripNavigate CRM - billing S1 (slice A): the Book now price box commands.
--
-- Plan: docs/implementation/billing-2026-11-19/build-plan.md sections 1.4,
-- 2 and 3.1 (Sales types the selling price of each separately billed
-- service; the package total is the Deal total less those prices; after
-- Accounts approved the booking a price changes only through a change
-- request), owner answers of 24 November 2026 (answer 1: the price is typed
-- on Book now; answer 2: flights sold as one ticket booking or one per flight
-- row; 3 b: flight-only Deals are billed on the Flight desk's ticket total)
-- and docs/implementation/declutter-build-2026-12-03/bl-brief.md (3 December
-- 2026).
--
-- New functions:
--
--   authz.bill_card_json(p_version uuid) returns jsonb   (internal, no grant)
--     The price box card of a booking version, from the grouping plan (no
--     writes). Shared by the commands below and the read of 20261215000230.
--     Money is text (paise), as every money read. Shape:
--       { versionId, versionNo, versionStatus, rowVersion, switchOn,
--         flightOnly, show, showFlightChoice, canEdit, hasPackage,
--         flightsSeparate, flightItemCount, sellingTotalPaise, typedSumPaise,
--         packagePaise, leftToSplitPaise, state,
--         groups: [{ ref, id, groupNo, kind, svcCode, typed, sellingPaise,
--                    ownPrice, totalPaise,
--                    items: [{ itemId, itemNo, serviceType, title, route,
--                              place, travellers, nights }] }] }
--     show: the switch is On for the branch, the version has two or more
--     bill groups and is not flight-only. showFlightChoice: the switch is On
--     and the version has two or more live flight items. canEdit: the
--     version is a package draft and the caller may save the prices.
--     Item facts for the row labels of plan 3.1: route ("JDH – BOM, ..."),
--     place (visa country; hotel name and city), travellers (the item's
--     chosen travellers, else the count in its facts), nights (hotels).
--
--   public.bill_group_price_save(p_version_id uuid, p_expected_row_version integer,
--                                p_group_ref text, p_selling_paise bigint) returns jsonb
--     Types (or clears, with null) the selling price of one separately billed
--     group of a package draft. p_group_ref is a group id, or 'new:<key>' for
--     a group the card showed before it was made (the command makes it).
--     0 is allowed ("0 or more", plan 3.1). Same gate as
--     public.booking_commercials_save (20261205000790:162): the Book now
--     editors (authz.lock_package_draft) who may read the selling total, or
--     a Manager filling a change for an absent owner
--     (authz.cr_manager_may_edit). Bumps row_version like every draft change.
--     Returns { rowVersion, contentHash, card }.
--
--   public.bill_flights_separate_save(p_version_id uuid, p_expected_row_version integer,
--                                     p_separate boolean) returns jsonb
--     On a package draft: the Deal's flights are one ticket booking (false,
--     the default) or one ticket booking per flight row (true, two or more
--     live flight items). Regroups the version, bumps row_version. Allowed on
--     a flight-only draft too (one bill per ticket booking). Returns
--     { rowVersion, contentHash, card }.
--
-- Fence: refused (42501) for anyone holding a Purchase, Flight or Visa role
-- in the Deal's company (authz.refund_pfv) and for anyone who may not read
-- the Deal's selling total. No amount in any audit record.
--
-- Behind a switch: both commands refuse feature_off (55000) unless
-- authz.bill_service_prices_on is true for the version's company and branch
-- (accounts_settings.service_prices_enabled and bill_pilot_branch_ids,
-- lead's migration 20261215000100). The switch stays Off.
--
-- Audit actions: booking.bill_price_saved, booking.bill_flights_split_saved
-- (target booking_version; details without amounts).
--
-- Refusal tokens: not_authorized (42501), feature_off (55000),
-- already_confirmed (55000), deal_not_active (55000), deal_removed (55000),
-- service_items_disabled (55000), version_changed (PT409), invalid_input
-- (22023, hint billGroupRef, sellingPaise, flightsSeparate or version).
-- Rollback (forward-only): a NEW migration revoking execute on the two
-- commands.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. The card (internal)
-- ===========================================================================

create function authz.bill_card_json(p_version uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_on boolean;
  v_flight_only boolean;
  v_flights integer;
  v_total bigint;
  v_lines jsonb;
  v_groups integer;
  v_has_pkg boolean;
  v_typed_sum bigint;
  v_pkg_total bigint;
  v_can_edit boolean;
begin
  select * into v_ver from public.booking_versions v where v.id = p_version;
  if v_ver.id is null then
    return null;
  end if;
  v_on := authz.bill_service_prices_on(v_ver.legal_entity_id, v_ver.branch_id);
  v_flight_only := authz.version_flight_only(v_ver.id);
  select count(*)::integer into v_flights
  from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
  where f.booking_version_id = v_ver.id and i.state <> 'cancelled' and i.service_type = 'flight';
  select c.selling_total_paise into v_total from public.booking_version_commercials c where c.version_id = v_ver.id;
  v_can_edit := v_on and v_ver.status = 'draft' and v_ver.service_type = 'package'
    and not coalesce(authz.refund_pfv(v_ver.legal_entity_id), false)
    and coalesce(authz.can_edit_booking_draft(v_ver.deal_id), false)
    and (coalesce(authz.can_read_deal_commercial(v_ver.deal_id), false)
         or coalesce(authz.cr_manager_may_edit(v_ver.id), false));

  select count(*)::integer, coalesce(bool_or(l.group_kind = 'package'), false),
         coalesce(sum(l.selling_paise) filter (where l.typed), 0),
         max(l.total_paise) filter (where l.group_kind = 'package'),
         coalesce(jsonb_agg(jsonb_build_object(
           'ref', l.group_ref,
           'id', l.group_id,
           'groupNo', l.group_no,
           'kind', l.group_kind,
           'svcCode', l.svc_code,
           'typed', l.typed,
           'sellingPaise', l.selling_paise::text,
           'ownPrice', l.own_price,
           'totalPaise', l.total_paise::text,
           'items', (select coalesce(jsonb_agg(jsonb_build_object(
                              'itemId', i.id,
                              'itemNo', i.item_no,
                              'serviceType', i.service_type,
                              'title', authz.service_item_title(i.service_type, f.facts),
                              'route', case when i.service_type = 'flight' then (
                                  select string_agg(concat_ws(' – ', s ->> 'from', s ->> 'to'), ', ' order by n)
                                  from jsonb_array_elements(case when jsonb_typeof(f.facts -> 'segments') = 'array'
                                                                 then f.facts -> 'segments' else '[]'::jsonb end)
                                       with ordinality as e(s, n)) end,
                              'place', case i.service_type
                                  when 'visa' then nullif(f.facts ->> 'country', '')
                                  when 'hotel' then nullif(concat_ws(', ', nullif(f.facts ->> 'hotelName', ''),
                                                                     nullif(f.facts ->> 'city', '')), '') end,
                              'travellers', coalesce(nullif(cardinality(authz.item_participant_seqs(i.id, v_ver.id)), 0),
                                                     authz.service_item_travellers_needed(i.service_type, f.facts)),
                              'nights', case when i.service_type = 'hotel'
                                  then authz.sf_date(f.facts -> 'checkOut') - authz.sf_date(f.facts -> 'checkIn') end)
                            order by i.item_no), '[]'::jsonb)
                     from public.service_items i
                     join public.service_item_facts f on f.service_item_id = i.id and f.booking_version_id = v_ver.id
                     where i.id = any (l.item_ids)))
           order by l.group_no nulls last, l.item_nos[1]), '[]'::jsonb)
  into v_groups, v_has_pkg, v_typed_sum, v_pkg_total, v_lines
  from authz.bill_price_lines(v_ver.id, false) l;

  return jsonb_build_object(
    'versionId', v_ver.id,
    'versionNo', v_ver.version_no,
    'versionStatus', v_ver.status,
    'rowVersion', v_ver.row_version,
    'switchOn', v_on,
    'flightOnly', v_flight_only,
    'show', v_on and v_groups > 1 and not v_flight_only,
    'showFlightChoice', v_on and v_flights >= 2,
    'canEdit', v_can_edit,
    'hasPackage', v_has_pkg,
    'flightsSeparate', authz.bill_flights_separate(v_ver.id),
    'flightItemCount', v_flights,
    'sellingTotalPaise', v_total::text,
    'typedSumPaise', v_typed_sum::text,
    'packagePaise', v_pkg_total::text,
    'leftToSplitPaise', case when v_total is not null and v_groups > 1 then (v_total - v_typed_sum)::text end,
    'state', authz.bill_price_state(v_ver.id, false),
    'groups', v_lines);
end;
$$;

comment on function authz.bill_card_json(uuid) is
  'Billing S1: the Book now price box card of a booking version (plan only, no writes; money as text paise). Callers check who may read it. Internal; no grant.';

-- ===========================================================================
-- 2. Saving a typed price
-- ===========================================================================

create function public.bill_group_price_save(p_version_id uuid, p_expected_row_version integer,
  p_group_ref text, p_selling_paise bigint)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_gid uuid;
  v_line record;
begin
  if not coalesce(authz.session_ok(), false) or p_version_id is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Same gate as public.booking_commercials_save (20261205000790:162), plus
  -- the Purchase, Flight and Visa fence.
  v_ver := authz.lock_package_draft(p_version_id);
  if not (authz.can_read_deal_commercial(v_ver.deal_id) or authz.cr_manager_may_edit(v_ver.id))
     or authz.refund_pfv(v_ver.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not authz.bill_service_prices_on(v_ver.legal_entity_id, v_ver.branch_id) then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  perform authz.require_row_version(p_expected_row_version, v_ver.row_version);
  if authz.version_flight_only(v_ver.id) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'billGroupRef';
  end if;
  if p_selling_paise is not null and (p_selling_paise < 0 or p_selling_paise > 99999999999) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'sellingPaise';
  end if;

  perform authz.bill_groups_sync(v_ver.id);

  -- The group: an id, or 'new:<key>' for a group the card showed before it
  -- was made (made by the sync above).
  if p_group_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_gid := p_group_ref::uuid;
  elsif p_group_ref ~ '^new:(PKG|FLT|HTL|VIS|PPT|TRF|ACT)(:[0-9a-f-]{36})?$' then
    select g.id into v_gid
    from public.bill_group_members m join public.deal_bill_groups g on g.id = m.bill_group_id
    where m.booking_version_id = v_ver.id and g.group_key = substr(p_group_ref, 5)
    order by g.group_no desc limit 1;
  end if;
  if v_gid is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'billGroupRef';
  end if;
  -- Only a typed group of this version (never the package, never a Deal
  -- with one bill).
  select l.* into v_line from authz.bill_price_lines(v_ver.id, true) l where l.group_id = v_gid;
  if not found or not v_line.typed then
    raise exception 'invalid_input' using errcode = '22023', hint = 'billGroupRef';
  end if;

  insert into public.bill_group_prices (legal_entity_id, deal_id, booking_version_id, bill_group_id, selling_paise, set_by)
  values (v_ver.legal_entity_id, v_ver.deal_id, v_ver.id, v_gid, p_selling_paise, (select auth.uid()))
  on conflict (booking_version_id, bill_group_id) do update
    set selling_paise = excluded.selling_paise, set_by = excluded.set_by, set_at = now();
  v_ver := authz.bump_package_version(v_ver.id);

  -- No amounts in the audit record.
  perform authz.write_audit('booking.bill_price_saved', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version', v_ver.id,
    null, jsonb_build_object('dealId', v_ver.deal_id, 'versionId', v_ver.id, 'versionNo', v_ver.version_no,
      'billGroupId', v_gid, 'groupNo', v_line.group_no, 'svcCode', v_line.svc_code,
      'cleared', p_selling_paise is null, 'rowVersion', v_ver.row_version));
  return jsonb_build_object('rowVersion', v_ver.row_version, 'contentHash', v_ver.content_hash,
    'card', authz.bill_card_json(v_ver.id));
end;
$$;

comment on function public.bill_group_price_save(uuid, integer, text, bigint) is
  'Billing S1: Sales types or clears the selling price of one separately billed group on a Book now package draft. Readers of the selling total only; never Purchase, Flight or Visa. Behind accounts_settings.service_prices_enabled for the branch. Audit booking.bill_price_saved, no amounts.';

-- ===========================================================================
-- 3. Flights: one ticket booking or one per flight row
-- ===========================================================================

create function public.bill_flights_separate_save(p_version_id uuid, p_expected_row_version integer,
  p_separate boolean)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_flights integer;
begin
  if not coalesce(authz.session_ok(), false) or p_version_id is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_ver := authz.lock_package_draft(p_version_id);
  if not (authz.can_read_deal_commercial(v_ver.deal_id) or authz.cr_manager_may_edit(v_ver.id))
     or authz.refund_pfv(v_ver.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not authz.bill_service_prices_on(v_ver.legal_entity_id, v_ver.branch_id) then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  perform authz.require_row_version(p_expected_row_version, v_ver.row_version);
  if p_separate is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'flightsSeparate';
  end if;
  select count(*)::integer into v_flights
  from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
  where f.booking_version_id = v_ver.id and i.state <> 'cancelled' and i.service_type = 'flight';
  if p_separate and v_flights < 2 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'flightsSeparate';
  end if;

  insert into public.bill_version_options as o (booking_version_id, legal_entity_id, deal_id, flights_separate,
    flights_set_by, flights_set_at)
  values (v_ver.id, v_ver.legal_entity_id, v_ver.deal_id, p_separate, (select auth.uid()), now())
  on conflict (booking_version_id) do update
    set flights_separate = excluded.flights_separate, flights_set_by = excluded.flights_set_by,
        flights_set_at = excluded.flights_set_at, updated_at = now();
  perform authz.bill_groups_sync(v_ver.id);
  v_ver := authz.bump_package_version(v_ver.id);

  perform authz.write_audit('booking.bill_flights_split_saved', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version',
    v_ver.id, null, jsonb_build_object('dealId', v_ver.deal_id, 'versionId', v_ver.id, 'versionNo', v_ver.version_no,
      'separate', p_separate, 'flightCount', v_flights, 'rowVersion', v_ver.row_version));
  return jsonb_build_object('rowVersion', v_ver.row_version, 'contentHash', v_ver.content_hash,
    'card', authz.bill_card_json(v_ver.id));
end;
$$;

comment on function public.bill_flights_separate_save(uuid, integer, boolean) is
  'Billing S1: on a Book now package draft, the Deal''s flights are one ticket booking (false) or one per flight row (true); regroups the bills. Readers of the selling total only; never Purchase, Flight or Visa. Behind accounts_settings.service_prices_enabled for the branch. Audit booking.bill_flights_split_saved.';

revoke all on function authz.bill_card_json(uuid) from public, anon, authenticated, service_role;
revoke all on function public.bill_group_price_save(uuid, integer, text, bigint) from public, anon, authenticated, service_role;
revoke all on function public.bill_flights_separate_save(uuid, integer, boolean) from public, anon, authenticated, service_role;
grant execute on function public.bill_group_price_save(uuid, integer, text, bigint) to authenticated;
grant execute on function public.bill_flights_separate_save(uuid, integer, boolean) to authenticated;

commit;
