-- TripNavigate CRM - Book now batch 4 (BN3): full-trip car priced per day.
--
-- Contract: docs/implementation/crm-issues-2026-12-12/contract-batch4-booknow.md
-- section 2.1 (owner issue 05; owner approval of 16 December 2026, plan
-- answers Q8 and Q9). Owner of this file: implementer B.
--
-- Decision: the basis is a transfer fact, rateBasis ('trip' | 'day'; absent
-- or null reads as 'trip'), not a column. Facts are already copied whole by
-- every revision, change request, package hash and change detection, so no
-- copy or compare site needs re-creating.
--
-- What changes (each body copied whole from the definition named; changed
-- lines marked "BN3"):
--   1. authz.validate_service_facts (replaces 20261202000200_visa_booking_form.sql:50):
--      transfer allows 'rateBasis'. Present and not JSON null it must be the
--      string 'trip' or 'day', else bad rateBasis. 'day' needs carKind
--      'full_trip' (else bad rateBasis) and an endDate on or after date and at
--      most 365 days after it (else bad endDate). Nothing else changes.
--   2. authz.bf2_estimate_total (replaces 20261129000110_bf2_commands.sql:469):
--      the transfer branch multiplies by the days from first to last day
--      inclusive when rateBasis is 'day' (null when those days cannot be
--      counted). Every row without rateBasis 'day' gives the same figure as
--      before. Largest value 99,999,999,999 x 100 x 366, inside bigint.
--   3. authz.revision_field_class (replaces 20261202000200_visa_booking_form.sql:324):
--      items.N.rateBasis is 'internal' (a cost-side change never asks for a
--      fresh customer acceptance).
--
-- Refusal: an invalid fact still surfaces as invalid_input (22023) with the
-- bad keys in the hint, through the unchanged booking_service_save. No new
-- audit event: the existing service save audit row covers it.
-- Data: none changed. No table, column, policy or grant change; no backfill.
-- Budgets change only when booking_service_save runs.
-- Rollback (forward-only): a NEW migration restoring the three bodies from
-- the files named above.
-- Later copies of validate_service_facts and revision_field_class must start
-- from this file.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Service facts (replaces 20261202000200_visa_booking_form.sql:50; lines marked BN3)
-- ===========================================================================

create or replace function authz.validate_service_facts(p_type text, p_facts jsonb) returns text[]
language plpgsql stable set search_path = '' as $$
declare
  v_bad text[] := '{}'::text[];
  v_allowed text[];
  v_key text;
  v_seg jsonb;
  v_prev date;
  v_date date;
  v_n integer := 0;
  v_seg_ok boolean := true;
  v_mode text;
  v_ages jsonb;
  v_entry text;  -- BF2
  v_min_legs integer;  -- BF2
  v_jur text;  -- Visa build (20261202000200)
  v_basis text;  -- BN3 (20261219000100)
begin
  -- B1.1: visa and passport.
  if p_type is null or p_type not in ('hotel', 'transfer', 'activity', 'flight', 'visa', 'passport') then
    return array['type'];
  end if;
  if p_facts is null or jsonb_typeof(p_facts) <> 'object' then
    return array['facts'];
  end if;
  v_allowed := case p_type
    when 'hotel' then array['hotelName', 'city', 'checkIn', 'checkOut', 'rooms', 'adults', 'roomType', 'mealPlan',
                            'children', 'inclusions', 'specialRequests',
                            'mode', 'preferences', 'area', 'childAges', 'exclusions',
                            -- B1.2 (freeze part 2 section 1): extra beds and children without a bed.
                            'extraBeds', 'childrenWithoutBed', 'bedRemarks',
                            -- VN: hotel catalogue row (format only).
                            'catalogueHotelId',
                            -- BF2: requests "for whom".
                            'requestItems']
    when 'transfer' then array['route', 'date', 'vehicleType', 'passengers', 'pickupTime', 'notes', 'pickup', 'drop',
                               -- Booking form: car end date, vehicles, included kilometres, preferred vendor.
                               'endDate', 'quantity', 'includedKms', 'vendor',
                               -- BF2: car type and the flight it meets.
                               'carKind', 'flightItemId',
                               -- BN3 (20261219000100): whole trip or per day.
                               'rateBasis']
    when 'activity' then array['name', 'city', 'date', 'participants', 'time', 'notes', 'inclusions']
    when 'flight' then array['segments', 'passengers', 'preferredTime', 'cabin', 'notes', 'tripType', 'preferences', 'assistance',
                             -- BF2
                             'entryMode', 'screenshotNote', 'requestItems', 'isReturn']
    when 'visa' then array['country', 'purpose', 'travelDate', 'applyBy', 'feePaidBy', 'notes',
                           -- Visa build (20261202000200): kind, jurisdiction and the documents list.
                           'visaKind', 'jurisdiction', 'jurisdictionPlace', 'documentsNeeded']
    else array['applicationType', 'officeCity', 'neededBy', 'notes'] end;
  for v_key in select k from jsonb_object_keys(p_facts) k loop
    if v_key <> all (v_allowed) then
      v_bad := v_bad || v_key;
    end if;
  end loop;

  -- BF2: requests "for whom" (hotel and flight).
  if p_type in ('hotel', 'flight') and not authz.bf2_request_items_ok(p_facts -> 'requestItems') then
    v_bad := v_bad || 'requestItems'::text;
  end if;

  if p_type = 'hotel' then
    v_mode := case when jsonb_typeof(p_facts -> 'mode') = 'string' then p_facts ->> 'mode' end;
    if p_facts ? 'mode' and jsonb_typeof(p_facts -> 'mode') <> 'null'
       and (v_mode is null or v_mode not in ('specific', 'preferences')) then
      v_bad := v_bad || 'mode'::text;
    end if;
    -- mode absent or 'specific': a named hotel (B1 rule); 'preferences': the
    -- acceptable options instead.
    if not authz.sf_text_ok(p_facts -> 'hotelName', 200, coalesce(v_mode, 'specific') <> 'preferences') then
      v_bad := v_bad || 'hotelName'::text;
    end if;
    if not authz.sf_text_ok(p_facts -> 'preferences', 2000, coalesce(v_mode = 'preferences', false)) then
      v_bad := v_bad || 'preferences'::text;
    end if;
    if not authz.sf_text_ok(p_facts -> 'city', 120, true) then v_bad := v_bad || 'city'::text; end if;
    if authz.sf_date(p_facts -> 'checkIn') is null then v_bad := v_bad || 'checkIn'::text; end if;
    if authz.sf_date(p_facts -> 'checkOut') is null
       or (authz.sf_date(p_facts -> 'checkIn') is not null
           and authz.sf_date(p_facts -> 'checkOut') <= authz.sf_date(p_facts -> 'checkIn')) then
      v_bad := v_bad || 'checkOut'::text;
    end if;
    if not authz.sf_int_ok(p_facts -> 'rooms', 1, 50, true) then v_bad := v_bad || 'rooms'::text; end if;
    -- VN: adults optional (booking_service_save fills them from the booking).
    if not authz.sf_int_ok(p_facts -> 'adults', 1, 100, false) then v_bad := v_bad || 'adults'::text; end if;
    if p_facts ? 'catalogueHotelId' and jsonb_typeof(p_facts -> 'catalogueHotelId') <> 'null'
       and (jsonb_typeof(p_facts -> 'catalogueHotelId') <> 'string'
            or (p_facts ->> 'catalogueHotelId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
      v_bad := v_bad || 'catalogueHotelId'::text;
    end if;
    if not authz.sf_text_ok(p_facts -> 'roomType', 120, false) then v_bad := v_bad || 'roomType'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'mealPlan', 60, false) then v_bad := v_bad || 'mealPlan'::text; end if;
    if not authz.sf_int_ok(p_facts -> 'children', 0, 100, false) then v_bad := v_bad || 'children'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'inclusions', 2000, false) then v_bad := v_bad || 'inclusions'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'specialRequests', 2000, false) then v_bad := v_bad || 'specialRequests'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'area', 120, false) then v_bad := v_bad || 'area'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'exclusions', 2000, false) then v_bad := v_bad || 'exclusions'::text; end if;
    v_ages := p_facts -> 'childAges';
    if v_ages is not null and jsonb_typeof(v_ages) <> 'null' and (
         jsonb_typeof(v_ages) <> 'array'
         or jsonb_array_length(v_ages) <> coalesce(authz.sf_int_value(p_facts -> 'children'), 0)
         or exists (select 1 from jsonb_array_elements(v_ages) a where not authz.sf_int_ok(a, 0, 17, true))) then
      v_bad := v_bad || 'childAges'::text;
    end if;
    -- B1.2: counts and a remark only; never priced or multiplied here (DEC-33).
    if not authz.sf_int_ok(p_facts -> 'extraBeds', 0, 20, false) then v_bad := v_bad || 'extraBeds'::text; end if;
    if not authz.sf_int_ok(p_facts -> 'childrenWithoutBed', 0, 20, false) then v_bad := v_bad || 'childrenWithoutBed'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'bedRemarks', 300, false) then v_bad := v_bad || 'bedRemarks'::text; end if;
  elsif p_type = 'transfer' then
    -- B1.1: route optional when pickup and drop are given; vehicle type and
    -- passengers optional (plan section 3f).
    if not authz.sf_text_ok(p_facts -> 'route', 200,
         not (authz.sf_text_ok(p_facts -> 'pickup', 200, true) and authz.sf_text_ok(p_facts -> 'drop', 200, true))) then
      v_bad := v_bad || 'route'::text;
    end if;
    if not authz.sf_text_ok(p_facts -> 'pickup', 200, false) then v_bad := v_bad || 'pickup'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'drop', 200, false) then v_bad := v_bad || 'drop'::text; end if;
    if authz.sf_date(p_facts -> 'date') is null then v_bad := v_bad || 'date'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'vehicleType', 60, false) then v_bad := v_bad || 'vehicleType'::text; end if;
    if not authz.sf_int_ok(p_facts -> 'passengers', 1, 100, false) then v_bad := v_bad || 'passengers'::text; end if;
    if not authz.sf_time_ok(p_facts -> 'pickupTime', false) then v_bad := v_bad || 'pickupTime'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'notes', 2000, false) then v_bad := v_bad || 'notes'::text; end if;
    -- Booking form.
    if p_facts ? 'endDate' and jsonb_typeof(p_facts -> 'endDate') <> 'null'
       and (authz.sf_date(p_facts -> 'endDate') is null
            or authz.sf_date(p_facts -> 'endDate') < authz.sf_date(p_facts -> 'date')) then
      v_bad := v_bad || 'endDate'::text;
    end if;
    if not authz.sf_int_ok(p_facts -> 'quantity', 1, 100, false) then v_bad := v_bad || 'quantity'::text; end if;
    if not authz.sf_int_ok(p_facts -> 'includedKms', 0, 100000, false) then v_bad := v_bad || 'includedKms'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'vendor', 150, false) then v_bad := v_bad || 'vendor'::text; end if;
    -- BF2: car type (fixed list) and the flight it meets (format only).
    if p_facts ? 'carKind' and jsonb_typeof(p_facts -> 'carKind') <> 'null'
       and (jsonb_typeof(p_facts -> 'carKind') <> 'string'
            or (p_facts ->> 'carKind') not in ('airport_pickup', 'airport_drop', 'full_trip', 'point_to_point')) then
      v_bad := v_bad || 'carKind'::text;
    end if;
    if p_facts ? 'flightItemId' and jsonb_typeof(p_facts -> 'flightItemId') <> 'null'
       and (jsonb_typeof(p_facts -> 'flightItemId') <> 'string'
            or (p_facts ->> 'flightItemId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') then
      v_bad := v_bad || 'flightItemId'::text;
    end if;
    -- BN3 (20261219000100): rate basis, absent or null = whole trip. 'day' only on a
    -- Full trip car whose end date is on or after the start and at most 365 days after it.
    if p_facts ? 'rateBasis' and jsonb_typeof(p_facts -> 'rateBasis') <> 'null' then  -- BN3
      v_basis := case when jsonb_typeof(p_facts -> 'rateBasis') = 'string' then p_facts ->> 'rateBasis' end;  -- BN3
      if v_basis is null or v_basis not in ('trip', 'day') then  -- BN3
        v_bad := v_bad || 'rateBasis'::text;  -- BN3
      elsif v_basis = 'day' then  -- BN3
        if jsonb_typeof(p_facts -> 'carKind') is distinct from 'string' or (p_facts ->> 'carKind') <> 'full_trip' then  -- BN3
          v_bad := v_bad || 'rateBasis'::text;  -- BN3
        end if;  -- BN3
        if (authz.sf_date(p_facts -> 'endDate') is null or authz.sf_date(p_facts -> 'date') is null  -- BN3
            or (authz.sf_date(p_facts -> 'endDate') - authz.sf_date(p_facts -> 'date')) not between 0 and 365)  -- BN3
           and not ('endDate' = any (v_bad)) then  -- BN3
          v_bad := v_bad || 'endDate'::text;  -- BN3
        end if;  -- BN3
      end if;  -- BN3
    end if;  -- BN3
  elsif p_type = 'activity' then
    if not authz.sf_text_ok(p_facts -> 'name', 200, true) then v_bad := v_bad || 'name'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'city', 120, true) then v_bad := v_bad || 'city'::text; end if;
    if authz.sf_date(p_facts -> 'date') is null then v_bad := v_bad || 'date'::text; end if;
    if not authz.sf_int_ok(p_facts -> 'participants', 1, 100, true) then v_bad := v_bad || 'participants'::text; end if;
    if not authz.sf_time_ok(p_facts -> 'time', false) then v_bad := v_bad || 'time'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'notes', 2000, false) then v_bad := v_bad || 'notes'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'inclusions', 2000, false) then v_bad := v_bad || 'inclusions'::text; end if;
  elsif p_type = 'flight' then
    -- BF2: entry mode (absent = typed).
    v_entry := case when coalesce(jsonb_typeof(p_facts -> 'entryMode'), 'null') = 'null' then 'typed'
                    when jsonb_typeof(p_facts -> 'entryMode') = 'string' then p_facts ->> 'entryMode' end;
    if v_entry is null or v_entry not in ('typed', 'screenshot') then
      v_bad := v_bad || 'entryMode'::text;
    end if;
    v_min_legs := case when v_entry = 'screenshot' then 0 else 1 end;
    if p_facts -> 'segments' is null or jsonb_typeof(p_facts -> 'segments') <> 'array'
       -- BF2: a screenshot flight may have no typed leg.
       or jsonb_array_length(p_facts -> 'segments') not between v_min_legs and 8 then
      v_seg_ok := false;
    else
      for v_seg in select s from jsonb_array_elements(p_facts -> 'segments') s loop
        v_n := v_n + 1;
        -- B1.1: IATA code or place name; optional flexibility per leg.
        if jsonb_typeof(v_seg) <> 'object'
           or exists (select 1 from jsonb_object_keys(v_seg) k
                      where k not in ('from', 'to', 'date', 'flex',
                                      -- Booking form: arrival date, airline, flight number, local times.
                                      'arrivalDate', 'airline', 'flightNo', 'departTime', 'arriveTime'))
           or not authz.b11_place_ok(v_seg -> 'from') or not authz.b11_place_ok(v_seg -> 'to')
           or not authz.sf_text_ok(v_seg -> 'flex', 60, false)
           -- Booking form. Local clock times are never compared across time zones.
           or (v_seg ? 'arrivalDate' and jsonb_typeof(v_seg -> 'arrivalDate') <> 'null'
               and (authz.sf_date(v_seg -> 'arrivalDate') is null
                    or authz.sf_date(v_seg -> 'arrivalDate') < authz.sf_date(v_seg -> 'date')))
           or not authz.sf_text_ok(v_seg -> 'airline', 60, false)
           or (not authz.sf_text_ok(v_seg -> 'flightNo', 12, false)
               or (jsonb_typeof(v_seg -> 'flightNo') = 'string' and (v_seg ->> 'flightNo') !~ '^[A-Za-z0-9 -]{1,12}$'))
           or not authz.sf_time_ok(v_seg -> 'departTime', false)
           or not authz.sf_time_ok(v_seg -> 'arriveTime', false) then
          v_seg_ok := false;
        end if;
        v_date := authz.sf_date(v_seg -> 'date');
        if v_date is null or (v_prev is not null and v_date < v_prev) then
          v_seg_ok := false;
        end if;
        v_prev := coalesce(v_date, v_prev);
      end loop;
    end if;
    if not v_seg_ok then v_bad := v_bad || 'segments'::text; end if;
    if not authz.sf_int_ok(p_facts -> 'passengers', 1, 100, true) then v_bad := v_bad || 'passengers'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'preferredTime', 60, false) then v_bad := v_bad || 'preferredTime'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'cabin', 40, false) then v_bad := v_bad || 'cabin'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'notes', 2000, false) then v_bad := v_bad || 'notes'::text; end if;
    if p_facts ? 'tripType' and jsonb_typeof(p_facts -> 'tripType') <> 'null'
       and (jsonb_typeof(p_facts -> 'tripType') <> 'string'
            or (p_facts ->> 'tripType') not in ('one_way', 'return', 'multi_city')) then
      v_bad := v_bad || 'tripType'::text;
    end if;
    if not authz.sf_text_ok(p_facts -> 'preferences', 500, false) then v_bad := v_bad || 'preferences'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'assistance', 500, false) then v_bad := v_bad || 'assistance'::text; end if;
    -- BF2: the note for the Flight team belongs to a screenshot flight only.
    if not authz.sf_text_ok(p_facts -> 'screenshotNote', 200, false)
       or (coalesce(jsonb_typeof(p_facts -> 'screenshotNote'), 'null') <> 'null' and v_entry is distinct from 'screenshot') then
      v_bad := v_bad || 'screenshotNote'::text;
    end if;
    if p_facts ? 'isReturn' and jsonb_typeof(p_facts -> 'isReturn') not in ('boolean', 'null') then
      v_bad := v_bad || 'isReturn'::text;
    end if;
  elsif p_type = 'visa' then
    if not authz.sf_text_ok(p_facts -> 'country', 60, true) then v_bad := v_bad || 'country'::text; end if;
    if not authz.sf_text_ok(p_facts -> 'purpose', 60, true) then v_bad := v_bad || 'purpose'::text; end if;
    if authz.sf_date(p_facts -> 'travelDate') is null then v_bad := v_bad || 'travelDate'::text; end if;
    if p_facts ? 'applyBy' and jsonb_typeof(p_facts -> 'applyBy') <> 'null'
       and (authz.sf_date(p_facts -> 'applyBy') is null
            or (authz.sf_date(p_facts -> 'travelDate') is not null
                and authz.sf_date(p_facts -> 'applyBy') > authz.sf_date(p_facts -> 'travelDate'))) then
      v_bad := v_bad || 'applyBy'::text;
    end if;
    if jsonb_typeof(p_facts -> 'feePaidBy') is distinct from 'string'
       or (p_facts ->> 'feePaidBy') not in ('customer', 'company', 'not_decided') then
      v_bad := v_bad || 'feePaidBy'::text;
    end if;
    if not authz.sf_text_ok(p_facts -> 'notes', 2000, false) then v_bad := v_bad || 'notes'::text; end if;
    -- Visa build (20261202000200) (contract 5.5): all optional; absent or null = not decided yet.
    if p_facts ? 'visaKind' and jsonb_typeof(p_facts -> 'visaKind') <> 'null'
       and (jsonb_typeof(p_facts -> 'visaKind') <> 'string'
            or (p_facts ->> 'visaKind') not in ('e_visa', 'sticker')) then
      v_bad := v_bad || 'visaKind'::text;
    end if;
    v_jur := case when coalesce(jsonb_typeof(p_facts -> 'jurisdiction'), 'null') = 'null' then null
                  when jsonb_typeof(p_facts -> 'jurisdiction') = 'string' then p_facts ->> 'jurisdiction'
                  else '' end;
    if v_jur is not null and v_jur not in ('yes', 'no') then
      v_bad := v_bad || 'jurisdiction'::text;
    end if;
    -- The place is required with 'yes' and must be absent or null otherwise.
    if v_jur = 'yes' then
      if not authz.sf_text_ok(p_facts -> 'jurisdictionPlace', 120, true) then
        v_bad := v_bad || 'jurisdictionPlace'::text;
      end if;
    elsif coalesce(jsonb_typeof(p_facts -> 'jurisdictionPlace'), 'null') <> 'null' then
      v_bad := v_bad || 'jurisdictionPlace'::text;
    end if;
    -- Labels (not codes): 0..30, each trimmed with single spaces, 1..120
    -- characters, distinct by label key (lower case).
    if p_facts ? 'documentsNeeded' and jsonb_typeof(p_facts -> 'documentsNeeded') <> 'null'
       and (jsonb_typeof(p_facts -> 'documentsNeeded') <> 'array'
            or jsonb_array_length(p_facts -> 'documentsNeeded') > 30
            or exists (select 1 from jsonb_array_elements(p_facts -> 'documentsNeeded') d
                       where not authz.sf_text_ok(d, 120, true)
                          or (d #>> '{}') <> regexp_replace(btrim(d #>> '{}'), '\s+', ' ', 'g'))
            or (select count(distinct lower(d #>> '{}')) from jsonb_array_elements(p_facts -> 'documentsNeeded') d)
               <> jsonb_array_length(p_facts -> 'documentsNeeded')) then
      v_bad := v_bad || 'documentsNeeded'::text;
    end if;
  else
    if jsonb_typeof(p_facts -> 'applicationType') is distinct from 'string'
       or (p_facts ->> 'applicationType') not in ('fresh', 'renewal', 'tatkaal', 'minor') then
      v_bad := v_bad || 'applicationType'::text;
    end if;
    if not authz.sf_text_ok(p_facts -> 'officeCity', 120, true) then v_bad := v_bad || 'officeCity'::text; end if;
    if p_facts ? 'neededBy' and jsonb_typeof(p_facts -> 'neededBy') <> 'null' and authz.sf_date(p_facts -> 'neededBy') is null then
      v_bad := v_bad || 'neededBy'::text;
    end if;
    if not authz.sf_text_ok(p_facts -> 'notes', 2000, false) then v_bad := v_bad || 'notes'::text; end if;
  end if;
  return v_bad;
end;
$$;

-- ===========================================================================
-- 2. Estimate total (replaces 20261129000110_bf2_commands.sql:469; lines marked BN3)
-- ===========================================================================

-- Estimate total of one item in one version, the rule the form shows
-- (booking-form-model.ts): hotel = nights x (rooms x room rate + extra beds x
-- extra-bed rate + no-bed guests x no-bed rate), a rate needed only when its
-- count is above 0; car = vehicles (default 1) x rate per vehicle, times the
-- days from first to last day inclusive when the fact rateBasis is 'day'
-- (BN3, 20261219000100). Null =
-- unknown (no estimate, a missing rate, or another service type). The caller
-- authorizes; never returned to a client.
create or replace function authz.bf2_estimate_total(p_item uuid, p_version uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select case i.service_type
    when 'hotel' then case
      when (authz.sf_date(f.facts -> 'checkOut') - authz.sf_date(f.facts -> 'checkIn')) not between 1 and 365 then null
      when coalesce(authz.sf_int_value(f.facts -> 'rooms'), 0) < 1 or e.room_rate_paise is null then null
      when coalesce(authz.sf_int_value(f.facts -> 'extraBeds'), 0) > 0 and e.extra_bed_rate_paise is null then null
      when coalesce(authz.sf_int_value(f.facts -> 'childrenWithoutBed'), 0) > 0 and e.no_bed_rate_paise is null then null
      else (authz.sf_date(f.facts -> 'checkOut') - authz.sf_date(f.facts -> 'checkIn'))::bigint
           * (authz.sf_int_value(f.facts -> 'rooms')::bigint * e.room_rate_paise
              + coalesce(authz.sf_int_value(f.facts -> 'extraBeds'), 0)::bigint * coalesce(e.extra_bed_rate_paise, 0)
              + coalesce(authz.sf_int_value(f.facts -> 'childrenWithoutBed'), 0)::bigint * coalesce(e.no_bed_rate_paise, 0)) end
    when 'transfer' then case
      when e.vehicle_rate_paise is null or coalesce(authz.sf_int_value(f.facts -> 'quantity'), 1) < 1 then null
      when (f.facts ->> 'rateBasis') = 'day' then case  -- BN3
        when authz.sf_date(f.facts -> 'endDate') is null or authz.sf_date(f.facts -> 'date') is null  -- BN3
             or (authz.sf_date(f.facts -> 'endDate') - authz.sf_date(f.facts -> 'date')) not between 0 and 365 then null  -- BN3
        else coalesce(authz.sf_int_value(f.facts -> 'quantity'), 1)::bigint * e.vehicle_rate_paise  -- BN3
             * ((authz.sf_date(f.facts -> 'endDate') - authz.sf_date(f.facts -> 'date')) + 1)::bigint end  -- BN3
      else coalesce(authz.sf_int_value(f.facts -> 'quantity'), 1)::bigint * e.vehicle_rate_paise end
  end
  from public.service_items i
  join public.service_item_facts f on f.service_item_id = i.id and f.booking_version_id = p_version
  left join public.service_item_cost_estimates e on e.service_item_id = i.id and e.booking_version_id = p_version
  where i.id = p_item
$$;

-- ===========================================================================
-- 3. Revision field classes (replaces 20261202000200_visa_booking_form.sql:324; line marked BN3)
-- ===========================================================================

create or replace function authz.revision_field_class(p_field text) returns text
language sql immutable set search_path = '' as $$
  select case
    when p_field ~ '^items\.[0-9]+\.purchaseBudgetPaise$' then 'internal'
    -- Booking form: supplier estimates and per-person purchase are internal; the
    -- final sale (prices.sale) stays material.
    when p_field ~ '^items\.[0-9]+\.estimate$' or p_field = 'prices.cost' then 'internal'
    -- BF2: the typed total fare per person (cost side) and the return-flight flag.
    -- BN3 (20261219000100): the car rate basis is internal, like the estimate it belongs to.
    when p_field = 'flightFares' or p_field ~ '^items\.[0-9]+\.(isReturn|rateBasis)$' then 'internal'  -- BN3
    when p_field ~ '^items\.[0-9]+\.(hotelName|city|area|roomType|mealPlan|inclusions|exclusions|specialRequests|preferences|notes|bedRemarks|route|pickup|drop|vehicleType|name|cabin|preferredTime|assistance|purpose|officeCity|vendor|requestItems|screenshotNote|carKind|flightItemId|entryMode)$'
      then 'choice'
    -- Visa build (20261202000200) (QB6): the visa jurisdiction and documents list need no fresh
    -- acceptance; visaKind (e-visa or sticker) stays material (default branch).
    when p_field ~ '^items\.[0-9]+\.(jurisdiction|jurisdictionPlace|documentsNeeded)$' then 'choice'
    when p_field in ('travellers.specialNeeds', 'travellers.specialRequests' /* VN */, 'trip.destination', 'contacts.contactName', 'contacts.mobile',
                     'contacts.email', 'contacts.contactConfirmed',
                     -- Booking form: plain labels.
                     'contacts.customerType', 'contacts.market') then 'choice'
    else 'material' end
$$;

-- ===========================================================================
-- 4. Privileges (as before, restated: helpers only, no role may call them)
-- ===========================================================================

revoke all on function authz.validate_service_facts(text, jsonb), authz.bf2_estimate_total(uuid, uuid),
  authz.revision_field_class(text)
from public, anon, authenticated, service_role;

commit;
