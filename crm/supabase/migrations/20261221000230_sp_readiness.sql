-- TripNavigate CRM - issues batch 6 (price per service, items 09 and 10),
-- implementer A, migration 4 of 6: readiness of a model 2 version.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 3 (D5) and 6.5 (frozen 16 December 2026).
--
-- What changes (both bodies copied from their newest definition on main, found
-- by a sorted search of every migration on 17 December 2026; changed lines are
-- marked "B6 (20261221000230)"):
--   1. authz.bf_lines_required(uuid): replaces
--      20261124000110_booking_form_commands.sql:758-765. The whole case is
--      wrapped so that a model 2 version returns false (v.pricing_model = 1 and ...).
--   2. authz.bf_form_codes(uuid): replaces
--      20261129000120_bf2_readiness_reads.sql:54-112. price_missing also when
--      v.pricing_model = 2 and authz.sp_state(v.id) <> 'complete';
--      price_below_purchase also when v.pricing_model = 2 and
--      cardinality(authz.sp_below_cost(v.id)) > 0. price_count_mismatch is
--      unchanged (no package lines on model 2, and bf_lines_required is false).
--      Every form_rules = 2 line stays as it is.
-- Not re-created: authz.booking_issues, public.intake_checklist,
-- authz.booking_issues_for_viewer (they pass the codes through and already mask
-- them as prices_ask_owner for readers without the commercial right).
--
-- Refusal tokens: none. Audit: none.
-- Rollback (forward-only): a NEW migration restoring the two cited bodies.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

-- authz.bf_lines_required (replaces 20261124000110:758-765).
create or replace function authz.bf_lines_required(p_version uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select v.pricing_model = 1 and (  -- B6 (20261221000230)
           case when v.revises_version_id is not null then authz.prices_in_use(v.revises_version_id)
                else v.form_rules = 2 and v.source_quotation_version_id is null end)  -- B6 (20261221000230): closing bracket
    from public.booking_versions v where v.id = p_version), false)
$$;

-- authz.bf_form_codes (replaces 20261129000120:54-112).
create or replace function authz.bf_form_codes(p_version uuid) returns text[]
language plpgsql stable security definer set search_path = '' as $$
declare
  v public.booking_versions%rowtype;
  v_required boolean;
  v_in_use boolean;
  v_adults integer;
  v_hotels boolean;
  v_cov jsonb;
  v_q jsonb;
begin
  select * into v from public.booking_versions x where x.id = p_version;
  if v.id is null or v.service_type <> 'package' then
    return '{}'::text[];
  end if;
  v_required := authz.bf_lines_required(v.id);
  v_in_use := authz.prices_in_use(v.id);
  v_adults := v.pax_total - coalesce(v.children_count, 0) - coalesce(v.infants_count, 0);
  select coalesce(jsonb_object_agg(l.category, l.quantity), '{}'::jsonb) into v_q
  from public.booking_version_price_lines l where l.booking_version_id = v.id;
  v_hotels := exists (select 1 from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
                      where f.booking_version_id = v.id and i.service_type = 'hotel' and i.state <> 'cancelled');
  if v.form_rules = 2 and v_hotels then
    v_cov := authz.bf_hotel_coverage(v.id);
  end if;
  return array_remove(array[
    case when v.form_rules = 2 and v.pax_total is null then 'pax_missing' end,
    case when v.form_rules = 2 and v.pax_total is not null and (
           (select count(*) from public.deal_travellers t where t.deal_id = v.deal_id) > v.pax_total
           or (select count(*) from public.deal_travellers t where t.deal_id = v.deal_id and t.traveller_type = 'adult') > v_adults
           or (select count(*) from public.deal_travellers t where t.deal_id = v.deal_id and t.traveller_type = 'child')
              > coalesce(v.children_count, 0)
           or (select count(*) from public.deal_travellers t where t.deal_id = v.deal_id and t.traveller_type = 'infant')
              > coalesce(v.infants_count, 0)) then 'pax_types_exceeded' end,
    case when (v_required and not v_in_use)
           or (v_in_use and exists (select 1 from public.booking_version_price_lines l
                                    where l.booking_version_id = v.id and l.quantity > 0 and l.sale_paise is null))
           or (v.pricing_model = 2 and authz.sp_state(v.id) <> 'complete')  -- B6 (20261221000230)
      then 'price_missing' end,
    -- Review A L2: only once a line exists (price_missing covers an empty table).
    case when (v_required or v_in_use) and v.pax_total is not null and v_q <> '{}'::jsonb and (
           coalesce((v_q ->> 'adult')::integer, 0) <> v_adults
           or coalesce((v_q ->> 'infant')::integer, 0) <> coalesce(v.infants_count, 0)
           or coalesce((v_q ->> 'child_bed')::integer, 0) + coalesce((v_q ->> 'child_no_bed')::integer, 0)
              <> coalesce(v.children_count, 0)) then 'price_count_mismatch' end,
    case when exists (select 1 from public.booking_version_price_lines l
                      where l.booking_version_id = v.id and l.quantity > 0 and l.markup_paise < 0)
           or (v.pricing_model = 2 and cardinality(authz.sp_below_cost(v.id)) > 0)  -- B6 (20261221000230)
      then 'price_below_purchase' end,
    case when v_cov is not null and coalesce((v_cov ->> 'nights')::integer, 0) > 0
          and jsonb_array_length(v_cov -> 'missing') > 0 then 'hotel_nights_missing' end,
    case when v_cov is not null and jsonb_array_length(v_cov -> 'outside') > 0 then 'hotel_outside_trip' end,
    case when v.form_rules = 2 and v_hotels and v.trip_start is not null and v.trip_start = v.trip_end
      then 'hotel_same_day_trip' end,
    case when v.form_rules = 2 and cardinality(authz.bf_dates_outside_nos(v.id)) > 0 then 'service_dates_outside_trip' end,
    -- BF2: a screenshot flight needs at least one stored screenshot.
    case when cardinality(authz.bf2_screenshot_missing_nos(v.id)) > 0 then 'flight_screenshot_missing' end
  ], null);
end;
$$;

commit;
