-- TripNavigate CRM - issues batch 6 (price per service, items 09 and 10),
-- implementer A, migration 5 of 6: revisions and change versions carry the
-- price per service rows and discount lines; their changes are classified.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 5.3 and 6.6 (frozen 16 December 2026).
--
-- What changes (bodies copied from their newest definition on main, found by a
-- sorted search of every migration on 17 December 2026; changed lines are
-- marked "B6 (20261221000240)"):
--   1. authz.booking_revision_copy(uuid, uuid): replaces
--      20261205000620_change_request_commands.sql:234-292 (the only definition;
--      called by booking_open_revision, booking_change_open_version and the
--      service change and Manager approval paths, 20261205000620:346, :788,
--      20261205000710:453, 20261205000780:321). After the estimates and the
--      flight fares: copy booking_version_service_prices, then
--      booking_version_service_discounts (every column except the generated
--      ones; updated_by kept). The direct copy of booking_version_commercials
--      runs only when the base is model 1: for model 2 the rows' sync trigger
--      writes the total (a direct insert would hit the primary key and the
--      deferred check). The package price lines copy stays (empty for model 2).
--   2. authz.revision_changed_fields(uuid): replaces
--      20261129000110_bf2_commands.sql:1170-1300. Three new branches over the
--      items CTE: prices.items.<n>.sale (set of basis, quantity, selling price
--      differs), prices.items.<n>.cost (set of basis, cost differs),
--      prices.items.<n>.discount (discount amount differs; present against
--      absent counts). sellingTotal stays as it is.
--   3. authz.revision_field_class(text): replaces
--      20261219000100_bn3_car_rate_basis.sql:378-401. prices.items.<n>.cost is
--      internal; .sale and .discount fall to the default material (a discount
--      given after approval is a change request).
-- Not re-created: authz.revision_department_fields (its pattern already hides
-- every prices. field from desks), authz.revision_allowed_classes, the
-- revision and change request commands.
--
-- Refusal tokens: none new. Audit: unchanged.
-- Rollback (forward-only): a NEW migration restoring the three cited bodies.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

-- authz.booking_revision_copy (replaces 20261205000620:234-292).
create or replace function authz.booking_revision_copy(p_base uuid, p_change_request uuid) returns public.booking_versions
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_base public.booking_versions%rowtype;
  v_ver public.booking_versions%rowtype;
begin
  select * into v_base from public.booking_versions v where v.id = p_base;
  -- Booking form: party counts copied; form rules follow the base (trigger).
  insert into public.booking_versions (deal_id, legal_entity_id, branch_id, version_no, created_by, service_type,
    trip_destination, trip_scope, trip_start, trip_end, revises_version_id, updated_by,
    pax_total, children_count, infants_count,
    change_request_id)  -- Accounts phase 3 (20261205000620)
  values (v_base.deal_id, v_base.legal_entity_id, v_base.branch_id,
    (select max(v.version_no) from public.booking_versions v where v.deal_id = v_base.deal_id) + 1,
    (select auth.uid()), 'package', v_base.trip_destination, v_base.trip_scope, v_base.trip_start, v_base.trip_end,
    v_base.id, (select auth.uid()), v_base.pax_total, v_base.children_count, v_base.infants_count,
    p_change_request)
  returning * into v_ver;
  -- BF2: the automatic budget flag is copied too.
  insert into public.service_item_facts (service_item_id, booking_version_id, legal_entity_id, facts, purchase_budget_paise, facts_hash,
    purchase_budget_auto)
  select f.service_item_id, v_ver.id, f.legal_entity_id, f.facts, f.purchase_budget_paise, f.facts_hash, f.purchase_budget_auto
  from public.service_item_facts f where f.booking_version_id = v_base.id;
  insert into public.service_item_travellers (booking_version_id, service_item_id, legal_entity_id, traveller_seq)
  select v_ver.id, f.service_item_id, f.legal_entity_id, s
  from public.service_item_facts f cross join unnest(authz.item_participant_seqs(f.service_item_id, v_base.id)) s
  where f.booking_version_id = v_base.id;
  insert into public.booking_version_contacts (booking_version_id, legal_entity_id, deal_id, contact_name, mobile, email,
    contact_confirmed, confirmed_by, confirmed_at, booking_for, payer_different, payer_name, updated_by,
    customer_type, market)
  select v_ver.id, c.legal_entity_id, c.deal_id, c.contact_name, c.mobile, c.email, c.contact_confirmed, c.confirmed_by,
    c.confirmed_at, c.booking_for, c.payer_different, c.payer_name, c.updated_by, c.customer_type, c.market
  from public.booking_version_contacts c where c.booking_version_id = v_base.id;
  insert into public.booking_version_commercials (version_id, legal_entity_id, selling_total_paise, list_price_paise, discount_paise)
  select v_ver.id, c.legal_entity_id, c.selling_total_paise, c.list_price_paise, c.discount_paise
  from public.booking_version_commercials c where c.version_id = v_base.id
    and v_base.pricing_model = 1;  -- B6 (20261221000240): model 2 totals follow from the copied rows (sync)
  insert into public.booking_version_instalments (booking_version_id, deal_id, legal_entity_id, seq, label, amount_paise, due_date)
  select v_ver.id, p.deal_id, p.legal_entity_id, p.seq, p.label, p.amount_paise, p.due_date
  from public.booking_version_instalments p where p.booking_version_id = v_base.id;
  -- Booking form: per-person prices and supplier estimates.
  insert into public.booking_version_price_lines (booking_version_id, legal_entity_id, deal_id, category, quantity,
    purchase_paise, sale_paise, updated_by)
  select v_ver.id, l.legal_entity_id, l.deal_id, l.category, l.quantity, l.purchase_paise, l.sale_paise, l.updated_by
  from public.booking_version_price_lines l where l.booking_version_id = v_base.id;
  -- BF2: fare per person.
  insert into public.service_item_cost_estimates (booking_version_id, service_item_id, legal_entity_id, room_rate_paise,
    extra_bed_rate_paise, no_bed_rate_paise, vehicle_rate_paise, fare_total_paise,
    fare_adult_paise, fare_child_paise, fare_infant_paise, updated_by)
  select v_ver.id, e.service_item_id, e.legal_entity_id, e.room_rate_paise, e.extra_bed_rate_paise, e.no_bed_rate_paise,
    e.vehicle_rate_paise, e.fare_total_paise, e.fare_adult_paise, e.fare_child_paise, e.fare_infant_paise, e.updated_by
  from public.service_item_cost_estimates e where e.booking_version_id = v_base.id;
  -- BF2: typed total fare per person of all flights.
  insert into public.booking_version_flight_fares (booking_version_id, legal_entity_id, adult_paise, child_paise, infant_paise,
    updated_by)
  select v_ver.id, x.legal_entity_id, x.adult_paise, x.child_paise, x.infant_paise, x.updated_by
  from public.booking_version_flight_fares x where x.booking_version_id = v_base.id;
  -- B6 (20261221000240): price per service rows, then discount lines (generated columns left out; updated_by kept).
  insert into public.booking_version_service_prices (booking_version_id, service_item_id, legal_entity_id, deal_id, basis,  -- B6 (20261221000240)
    quantity, cost_paise, selling_paise, cost_source, updated_by)  -- B6 (20261221000240)
  select v_ver.id, p.service_item_id, p.legal_entity_id, p.deal_id, p.basis, p.quantity, p.cost_paise, p.selling_paise,  -- B6 (20261221000240)
    p.cost_source, p.updated_by  -- B6 (20261221000240)
  from public.booking_version_service_prices p where p.booking_version_id = v_base.id;  -- B6 (20261221000240)
  insert into public.booking_version_service_discounts (booking_version_id, service_item_id, legal_entity_id, deal_id,  -- B6 (20261221000240)
    amount_paise, updated_by)  -- B6 (20261221000240)
  select v_ver.id, d.service_item_id, d.legal_entity_id, d.deal_id, d.amount_paise, d.updated_by  -- B6 (20261221000240)
  from public.booking_version_service_discounts d where d.booking_version_id = v_base.id;  -- B6 (20261221000240)
  select * into v_ver from public.booking_versions v where v.id = v_ver.id;
  return v_ver;
end;
$$;

-- authz.revision_changed_fields (replaces 20261129000110:1170-1300).
create or replace function authz.revision_changed_fields(p_version uuid) returns text[]
language sql stable security definer set search_path = '' as $$
  with v as (
    select x.* from public.booking_versions x where x.id = p_version and x.revises_version_id is not null
  ), b as (
    select x.* from public.booking_versions x join v on x.id = v.revises_version_id
  ), items as (
    select i.id, i.item_no, fv.facts as vf, fb.facts as bf, fv.purchase_budget_paise as vb, fb.purchase_budget_paise as bb
    from public.service_items i
    cross join v cross join b
    left join public.service_item_facts fv on fv.service_item_id = i.id and fv.booking_version_id = v.id
    left join public.service_item_facts fb on fb.service_item_id = i.id and fb.booking_version_id = b.id
    where i.deal_id = v.deal_id and (fv.id is not null or fb.id is not null)
  ), fields as (
    select 'items.' || it.item_no || '.' || k as f
    from items it
    cross join lateral (select jsonb_object_keys(coalesce(it.vf, '{}'::jsonb)) union select jsonb_object_keys(coalesce(it.bf, '{}'::jsonb))) as kk(k)
    where it.vf -> k is distinct from it.bf -> k
    union all
    select 'items.' || it.item_no || '.purchaseBudgetPaise' from items it where it.vb is distinct from it.bb
    union all
    select 'participation.' || it.item_no from items it cross join v cross join b
    where authz.item_participant_seqs(it.id, v.id) is distinct from authz.item_participant_seqs(it.id, b.id)
    union all
    select 'travellers' from v cross join b
    where (select coalesce(jsonb_agg(jsonb_build_array(t.seq, t.full_name, t.traveller_type, t.age_years) order by t.seq), '[]'::jsonb)
           from public.deal_travellers t where t.deal_id = v.deal_id)
       is distinct from
          (select coalesce(jsonb_agg(jsonb_build_array(s.seq, s.full_name, s.traveller_type, s.age_years) order by s.seq), '[]'::jsonb)
           from public.booking_version_travellers s where s.booking_version_id = b.id)
    union all
    select 'travellers.specialNeeds' from v cross join b
    where (select coalesce(jsonb_agg(jsonb_build_array(t.seq, t.special_needs) order by t.seq), '[]'::jsonb)
           from public.deal_travellers t where t.deal_id = v.deal_id)
       is distinct from
          (select coalesce(jsonb_agg(jsonb_build_array(s.seq, s.special_needs) order by s.seq), '[]'::jsonb)
           from public.booking_version_travellers s where s.booking_version_id = b.id)
    union all
    -- VN (lead ruling): special request codes, classified like special needs.
    select 'travellers.specialRequests' from v cross join b
    where (select coalesce(jsonb_agg(jsonb_build_array(t.seq, to_jsonb(t.special_requests)) order by t.seq), '[]'::jsonb)
           from public.deal_travellers t where t.deal_id = v.deal_id)
       is distinct from
          (select coalesce(jsonb_agg(jsonb_build_array(s.seq, to_jsonb(s.special_requests)) order by s.seq), '[]'::jsonb)
           from public.booking_version_travellers s where s.booking_version_id = b.id)
    union all
    select 'travellers.' || t.seq || '.identity'
    from v cross join b
    join public.deal_travellers t on t.deal_id = v.deal_id
    left join public.traveller_identities x on x.traveller_id = t.id
    left join public.booking_version_traveller_identities s on s.booking_version_id = b.id and s.seq = t.seq
    where t.seq = any (authz.b11_identity_needed_seqs(v.id) || authz.b11_identity_needed_seqs(b.id))
      and (x.date_of_birth, x.nationality) is distinct from (s.date_of_birth, s.nationality)
    union all
    select 'trip.' || k from v cross join b
    cross join lateral (values
      ('destination', v.trip_destination is distinct from b.trip_destination),
      ('scope', v.trip_scope is distinct from b.trip_scope),
      ('start', v.trip_start is distinct from b.trip_start),
      ('end', v.trip_end is distinct from b.trip_end),
      -- Booking form: party counts.
      ('paxTotal', v.pax_total is distinct from b.pax_total),
      ('children', v.children_count is distinct from b.children_count),
      ('infants', v.infants_count is distinct from b.infants_count)) as t(k, changed)
    where changed
    union all
    select 'contacts.' || k from v cross join b
    left join public.booking_version_contacts cv on cv.booking_version_id = v.id
    left join public.booking_version_contacts cb on cb.booking_version_id = b.id
    cross join lateral (values
      ('contactName', cv.contact_name is distinct from cb.contact_name),
      ('mobile', cv.mobile is distinct from cb.mobile),
      ('email', cv.email is distinct from cb.email),
      ('contactConfirmed', cv.contact_confirmed is distinct from cb.contact_confirmed),
      ('bookingFor', cv.booking_for is distinct from cb.booking_for),
      ('payerDifferent', cv.payer_different is distinct from cb.payer_different),
      ('payerName', cv.payer_name is distinct from cb.payer_name),
      -- Booking form: plain labels.
      ('customerType', cv.customer_type is distinct from cb.customer_type),
      ('market', cv.market is distinct from cb.market)) as t(k, changed)
    where changed
    union all
    select k from v cross join b
    left join public.booking_version_commercials cv on cv.version_id = v.id
    left join public.booking_version_commercials cb on cb.version_id = b.id
    cross join lateral (values
      ('sellingTotal', cv.selling_total_paise is distinct from cb.selling_total_paise),
      ('listPrice', cv.list_price_paise is distinct from cb.list_price_paise),
      ('discount', cv.discount_paise is distinct from cb.discount_paise)) as t(k, changed)
    where changed
    union all
    select 'plan' from v cross join b
    where (select coalesce(jsonb_agg(jsonb_build_array(p.seq, p.label, p.amount_paise, p.due_date) order by p.seq), '[]'::jsonb)
           from public.booking_version_instalments p where p.booking_version_id = v.id)
       is distinct from
          (select coalesce(jsonb_agg(jsonb_build_array(p.seq, p.label, p.amount_paise, p.due_date) order by p.seq), '[]'::jsonb)
           from public.booking_version_instalments p where p.booking_version_id = b.id)
    -- Booking form: per-person prices (sale side material, purchase internal)
    -- and supplier estimates (internal).
    union all
    select 'prices.sale' from v cross join b
    where (select coalesce(jsonb_agg(jsonb_build_array(l.category, l.quantity, l.sale_paise) order by l.category), '[]'::jsonb)
           from public.booking_version_price_lines l where l.booking_version_id = v.id and l.sale_paise is not null)
       is distinct from
          (select coalesce(jsonb_agg(jsonb_build_array(l.category, l.quantity, l.sale_paise) order by l.category), '[]'::jsonb)
           from public.booking_version_price_lines l where l.booking_version_id = b.id and l.sale_paise is not null)
    union all
    select 'prices.cost' from v cross join b
    where (select coalesce(jsonb_agg(jsonb_build_array(l.category, l.purchase_paise) order by l.category), '[]'::jsonb)
           from public.booking_version_price_lines l where l.booking_version_id = v.id and l.purchase_paise is not null)
       is distinct from
          (select coalesce(jsonb_agg(jsonb_build_array(l.category, l.purchase_paise) order by l.category), '[]'::jsonb)
           from public.booking_version_price_lines l where l.booking_version_id = b.id and l.purchase_paise is not null)
    union all
    select 'items.' || it.item_no || '.estimate'
    from items it cross join v cross join b
    left join public.service_item_cost_estimates ev on ev.booking_version_id = v.id and ev.service_item_id = it.id
    left join public.service_item_cost_estimates eb on eb.booking_version_id = b.id and eb.service_item_id = it.id
    where (ev.room_rate_paise, ev.extra_bed_rate_paise, ev.no_bed_rate_paise, ev.vehicle_rate_paise, ev.fare_total_paise,
           ev.fare_adult_paise, ev.fare_child_paise, ev.fare_infant_paise)  -- BF2
          is distinct from
          (eb.room_rate_paise, eb.extra_bed_rate_paise, eb.no_bed_rate_paise, eb.vehicle_rate_paise, eb.fare_total_paise,
           eb.fare_adult_paise, eb.fare_child_paise, eb.fare_infant_paise)
    union all
    -- BF2: typed total fare per person of all flights (internal).
    select 'flightFares' from v cross join b
    left join public.booking_version_flight_fares xv on xv.booking_version_id = v.id
    left join public.booking_version_flight_fares xb on xb.booking_version_id = b.id
    where (xv.adult_paise, xv.child_paise, xv.infant_paise) is distinct from (xb.adult_paise, xb.child_paise, xb.infant_paise)
    -- B6 (20261221000240): price per service. Sale side (basis, quantity, selling) material, cost internal,
    -- discount (present against absent counts) material.
    union all  -- B6 (20261221000240)
    select 'prices.items.' || it.item_no || '.sale' from items it cross join v cross join b  -- B6 (20261221000240)
    where (select coalesce(jsonb_agg(jsonb_build_array(p.basis, p.quantity, p.selling_paise) order by p.basis), '[]'::jsonb)  -- B6 (20261221000240)
           from public.booking_version_service_prices p where p.booking_version_id = v.id and p.service_item_id = it.id)  -- B6 (20261221000240)
       is distinct from  -- B6 (20261221000240)
          (select coalesce(jsonb_agg(jsonb_build_array(p.basis, p.quantity, p.selling_paise) order by p.basis), '[]'::jsonb)  -- B6 (20261221000240)
           from public.booking_version_service_prices p where p.booking_version_id = b.id and p.service_item_id = it.id)  -- B6 (20261221000240)
    union all  -- B6 (20261221000240)
    select 'prices.items.' || it.item_no || '.cost' from items it cross join v cross join b  -- B6 (20261221000240)
    where (select coalesce(jsonb_agg(jsonb_build_array(p.basis, p.cost_paise) order by p.basis), '[]'::jsonb)  -- B6 (20261221000240)
           from public.booking_version_service_prices p where p.booking_version_id = v.id and p.service_item_id = it.id)  -- B6 (20261221000240)
       is distinct from  -- B6 (20261221000240)
          (select coalesce(jsonb_agg(jsonb_build_array(p.basis, p.cost_paise) order by p.basis), '[]'::jsonb)  -- B6 (20261221000240)
           from public.booking_version_service_prices p where p.booking_version_id = b.id and p.service_item_id = it.id)  -- B6 (20261221000240)
    union all  -- B6 (20261221000240)
    select 'prices.items.' || it.item_no || '.discount' from items it cross join v cross join b  -- B6 (20261221000240)
    left join public.booking_version_service_discounts dv on dv.booking_version_id = v.id and dv.service_item_id = it.id  -- B6 (20261221000240)
    left join public.booking_version_service_discounts db on db.booking_version_id = b.id and db.service_item_id = it.id  -- B6 (20261221000240)
    where dv.amount_paise is distinct from db.amount_paise  -- B6 (20261221000240)
  )
  select coalesce(array_agg(distinct f order by f), '{}'::text[]) from fields
$$;

-- authz.revision_field_class (replaces 20261219000100:378-401).
create or replace function authz.revision_field_class(p_field text) returns text
language sql immutable set search_path = '' as $$
  select case
    when p_field ~ '^items\.[0-9]+\.purchaseBudgetPaise$' then 'internal'
    -- Booking form: supplier estimates and per-person purchase are internal; the
    -- final sale (prices.sale) stays material.
    when p_field ~ '^items\.[0-9]+\.estimate$' or p_field = 'prices.cost' then 'internal'
    -- B6 (20261221000240): the cost of a priced service is internal; its sale and discount stay material.
    when p_field ~ '^prices\.items\.[0-9]+\.cost$' then 'internal'  -- B6 (20261221000240)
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

commit;
