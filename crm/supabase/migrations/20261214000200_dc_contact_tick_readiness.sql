-- TripNavigate CRM - declutter: no contact tick in readiness (DC0, DB-L).
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-plan.md section 4,
-- dc0-brief.md "Migrations (DB-L)" and build-contract.md section 6.1.
--
-- What changes: the booking contact no longer needs a "contact confirmed"
-- tick before Book now. The readiness code contact_not_confirmed is removed
-- from the two functions that produce it; every other code is unchanged,
-- including contact_missing, billing_missing, gstin_missing, prefill_unchecked
-- and billing_unverified. This change is not behind a switch (the brief names
-- it as an unconditional change; the screen drops the tick in DC2).
--
-- Replaced bodies (same signatures and attributes; newest definitions
-- re-confirmed with a sorted search for "function <schema>.<name>("):
--   authz.booking_issues(uuid)     replaces 20261210000100_age_from_date_of_birth.sql:358
--                                  (the predicate at line 368-369 removed)
--   public.intake_checklist(uuid)  replaces 20261210000100_age_from_date_of_birth.sql:476
--                                  (the branch at line 516-517 removed)
-- The removed lines are replaced by one comment marked "DC (20261214000200)";
-- nothing else changes. Only these two functions produced the code (the other
-- occurrences in 20261124000120 and 20261129000120 are older bodies of the
-- same two functions).
--
-- Customer messages (owner decision 24 Nov 2026: "saved contact details count
-- as confirmed"; lead message 3 Dec 2026): without the tick a saved contact
-- stays contact_confirmed = false, so the two readers that required the tick
-- now treat a saved contact row as confirmed:
--   authz.cmsg_contact(uuid)  replaces 20261205000110_customer_message_schema.sql:498
--                             (lines 503, 505-506: contact_confirmed tests)
--   public.customer_message_event_record(text, text, text, text, text, text)
--                             replaces 20261205000190_customer_message_unknown_outcome.sql:106
--                             (line 195: "and bc.contact_confirmed" removed)
-- plus a partial index on booking_version_contacts (mobile) for the STOP / START
-- lookup. The column contact_confirmed, its commands and the screens that show
-- it are unchanged; Deal message cards now report contactConfirmed true for a
-- saved contact (they read authz.cmsg_contact).
--
-- Refusal tokens: unchanged.
-- Rollback (forward-only): a NEW migration restoring the cited bodies of
-- 20261210000100, 20261205000110 and 20261205000190.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Readiness (replaces 20261210000100_age_from_date_of_birth.sql:358)
-- ===========================================================================

create or replace function authz.booking_issues(p_version uuid) returns text[]
language sql stable security definer set search_path = '' as $$
  select case when v.service_type = 'package' then array_remove(array[
    -- B1.1 revision: a revision does not need the trigger stage (tasks exist already).
    case when v.revises_version_id is null and not authz.deal_in_trigger_stage(d.id) then 'stage_not_confirmed' end,
    case when not exists (select 1 from public.service_item_facts f where f.booking_version_id = v.id) then 'no_services' end,
    case when cardinality(authz.service_item_invalid_nos(v.id)) > 0 then 'service_facts_invalid' end,
    -- B1.1: customer and billing.
    case when not exists (select 1 from public.booking_version_contacts c where c.booking_version_id = v.id)
      then 'contact_missing' end,
    -- DC (20261214000200): contact_not_confirmed removed (no contact tick before Book now).
    case when not exists (select 1 from public.customer_billing_profiles b where b.deal_id = d.id) then 'billing_missing' end,
    -- Booking form: a GST-registered business needs its GSTIN; an
    -- unregistered one does not (its reason is checked below). Profiles saved
    -- before the booking form keep today's rule (business without GSTIN).
    case when 'gstin_missing' = any (authz.bf_billing_codes(d.id, v.id)) then 'gstin_missing' end,
    -- B1.1: trip.
    case when v.trip_destination is null or v.trip_scope is null or v.trip_start is null or v.trip_end is null
      then 'trip_missing' end,
    case when authz.version_travellers_needed(v.id) > 0
          and not exists (select 1 from public.deal_travellers t where t.deal_id = d.id) then 'traveller_missing' end,
    case when exists (select 1 from public.deal_travellers t where t.deal_id = d.id)
          and (select count(*) from public.deal_travellers t where t.deal_id = d.id) < authz.version_travellers_needed(v.id)
          then 'traveller_count_mismatch' end,
    -- B1.1: travellers, participation, identity.
    -- Booking reliability B2-1 (20261210000100): a saved date of birth counts as the age source.
    case when authz.child_age_missing(d.id) then 'child_age_missing' end,
    case when cardinality(authz.b11_participation_missing_nos(v.id)) > 0 then 'participation_missing' end,
    case when cardinality(authz.b11_identity_missing_seqs(v.id)) > 0 then 'identity_missing' end,
    -- B1.2 (DEC-38): every adult traveller needs a stored identity proof; drafts
    -- only (first and revision drafts), so confirmed versions are not re-checked.
    -- Accounts phase (20261203000100): a flight-only version needs no ID proof.
    case when v.status = 'draft' and not authz.version_flight_only(v.id) and exists (
           select 1 from public.deal_travellers t
           where t.deal_id = d.id and t.traveller_type = 'adult'
             and not exists (select 1 from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored'))
      then 'id_proof_missing' end,
    case when not exists (select 1 from public.booking_version_commercials c where c.version_id = v.id)
      then 'missing_selling_total' end,
    -- B1.1: payment plan (DEC-29).
    case when not exists (select 1 from public.booking_version_instalments p where p.booking_version_id = v.id)
      then 'plan_missing' end,
    case when exists (select 1 from public.booking_version_instalments p where p.booking_version_id = v.id)
          and exists (select 1 from public.booking_version_commercials c where c.version_id = v.id)
          and (select sum(p.amount_paise) from public.booking_version_instalments p where p.booking_version_id = v.id)
              <> (select c.selling_total_paise from public.booking_version_commercials c where c.version_id = v.id)
      then 'plan_total_mismatch' end,
    -- Package versions need the customer's acceptance message itself (contract section 5.1 and 9; review E5).
    case when v.revises_version_id is null and not exists (select 1 from public.booking_evidence e
                          where e.version_id = v.id and e.kind = 'acceptance_message' and e.status = 'stored')
          -- B1.2: a draft converted from an accepted quotation carries the customer's written acceptance.
          and not authz.booking_quote_acceptance_ok(v.id)
      then 'missing_acceptance_proof' end,
    -- B1.2 (freeze part 2 section 2.8/2.9): money or material facts changed since conversion.
    case when authz.booking_quote_change(v.id) = 'stale' or authz.booking_quote_party_stale(v.id) then 'quote_acceptance_stale' end,
    -- B1.1 revision (Stage 3 section 8.2).
    -- Review R1: a class is valid only for the changes it was recorded for and
    -- only when the live changes allow it (any later change needs a new class).
    -- Accounts phase 3 (20261205000640): a change version's class is set by booking_change_submit.
    case when v.revises_version_id is not null and v.change_request_id is null
          and (v.change_class is null
               or v.changed_fields is distinct from authz.revision_changed_fields(v.id)
               or not (v.change_class = any (authz.revision_allowed_classes(authz.revision_changed_fields(v.id)))))
      then 'revision_class_missing' end,
    -- Accounts phase 3 (20261205000640): a change version needs no fresh customer acceptance (Q7).
    case when v.revises_version_id is not null and v.change_request_id is null and v.change_class = 'customer_material'
          and not exists (select 1 from public.booking_evidence e
                          where e.version_id = v.id and e.kind = 'acceptance_message' and e.status = 'stored')
      then 'customer_acceptance_required' end,
    case when v.revises_version_id is not null and cardinality(authz.revision_changed_fields(v.id)) = 0 then 'no_changes' end,
    -- Accounts phase 3 (20261205000640): a change version's base stays approved (checked by the change flow).
    case when v.revises_version_id is not null and v.change_request_id is null and not exists (
           select 1 from public.booking_versions b
           join public.accounts_booking_reviews rv on rv.booking_version_id = b.id and rv.status = 'returned'
           where b.id = v.revises_version_id and b.status = 'confirmed')
      then 'base_no_longer_returned' end,
    case when exists (select 1 from public.booking_evidence e where e.version_id = v.id and e.status = 'pending_upload')
      then 'evidence_upload_incomplete' end,
    case when not d.is_synthetic
      and (d.last_verified_at is null or d.last_verified_at < now() - interval '24 hours')
      then 'source_not_recently_verified' end,
    case when authz.booking_gate_issue(d.id) = 'booking_disabled' then 'booking_disabled' end,
    case when authz.booking_gate_issue(d.id) = 'environment_unset' then 'environment_unset' end
  ], null)
  -- Booking form (20261124000120): Bill To and form checks.
  || array_remove(array_remove(authz.bf_billing_codes(d.id, v.id), 'gstin_missing'), 'billing_missing')
  || authz.bf_form_codes(v.id)
  else array_remove(array[
    case when v.hotel_name is null then 'missing_hotel_name' end,
    case when v.city is null then 'missing_city' end,
    case when v.check_in is null or v.check_out is null then 'missing_dates' end,
    case when v.check_out <= v.check_in then 'check_out_not_after_check_in' end,
    case when v.rooms is null then 'missing_rooms' end,
    case when v.adults is null then 'missing_travellers' end,
    case when v.purchase_budget_paise is null then 'missing_purchase_budget' end,
    case when not exists (select 1 from public.booking_version_commercials c where c.version_id = v.id)
      then 'missing_selling_total' end,
    case when not exists (select 1 from public.booking_evidence e where e.version_id = v.id and e.status = 'stored')
      then 'missing_acceptance_proof' end,
    case when exists (select 1 from public.booking_evidence e where e.version_id = v.id and e.status = 'pending_upload')
      then 'evidence_upload_incomplete' end,
    -- STALE_SYNC_HOURS_PROPOSED = 24
    case when not d.is_synthetic
      and (d.last_verified_at is null or d.last_verified_at < now() - interval '24 hours')
      then 'source_not_recently_verified' end,
    case when authz.booking_gate_issue(d.id) = 'booking_disabled' then 'booking_disabled' end,
    case when authz.booking_gate_issue(d.id) = 'environment_unset' then 'environment_unset' end
  ], null) end
  from public.booking_versions v
  join public.deals d on d.id = v.deal_id
  where v.id = p_version
$$;

-- ===========================================================================
-- 2. Checklist (replaces 20261210000100_age_from_date_of_birth.sql:476)
-- ===========================================================================

create or replace function public.intake_checklist(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_ver public.booking_versions;
  v_items jsonb := '[]'::jsonb;
  v_needed integer := 0;
  v_travellers integer := 0;
  v_nos integer[];
  v_seqs integer[];
  v_text text;
  v_contact public.booking_version_contacts;
  v_billing public.customer_billing_profiles;
  v_total bigint;
  v_plan bigint;
  v_commercial boolean;
  v_form text[];  -- booking form
begin
  -- Booking readers who hold no department role (review E1).
  if p_deal_id is null or not authz.can_read_service_rows(p_deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_ver := authz.deal_current_version(p_deal_id);
  if v_ver.service_type is distinct from 'package' then
    v_ver := null;
  end if;

  -- B1.1 revision: a revision needs neither the trigger stage nor (for
  -- format-only and internal-only changes) a new acceptance message.
  if v_ver.revises_version_id is null and not authz.deal_in_trigger_stage(p_deal_id) then
    v_items := v_items || jsonb_build_object('code', 'stage_not_confirmed', 'blocking', true, 'owner', 'bitrix', 'itemNos', '[]'::jsonb);
  end if;
  if v_ver.id is null or not exists (select 1 from public.service_item_facts f where f.booking_version_id = v_ver.id) then
    v_items := v_items || jsonb_build_object('code', 'no_services', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;
  -- B1.1: customer, billing and trip.
  select * into v_billing from public.customer_billing_profiles b where b.deal_id = p_deal_id;
  if v_ver.id is not null then
    select * into v_contact from public.booking_version_contacts c where c.booking_version_id = v_ver.id;
    if v_contact.booking_version_id is null then
      v_items := v_items || jsonb_build_object('code', 'contact_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    -- DC (20261214000200): contact_not_confirmed removed (no contact tick before Book now).
    end if;
    if v_billing.deal_id is null then
      v_items := v_items || jsonb_build_object('code', 'billing_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
    -- Booking form: Bill To codes (gstin_missing keeps today's rule for profiles saved before it).
    v_items := v_items || coalesce((
      select jsonb_agg(jsonb_build_object('code', x, 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb) order by n)
      from unnest(authz.bf_billing_codes(p_deal_id, v_ver.id)) with ordinality as u(x, n)
      where x <> 'billing_missing'), '[]'::jsonb);
    if v_ver.trip_destination is null or v_ver.trip_scope is null or v_ver.trip_start is null or v_ver.trip_end is null then
      v_items := v_items || jsonb_build_object('code', 'trip_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
  end if;
  if v_ver.id is not null and (v_ver.revises_version_id is null or v_ver.change_class = 'customer_material') and not exists (
       select 1 from public.booking_evidence e
       where e.version_id = v_ver.id and e.kind = 'acceptance_message' and e.status = 'stored')
     -- B1.2: a draft converted from an accepted quotation carries the customer's written acceptance.
     and not (v_ver.revises_version_id is null and authz.booking_quote_acceptance_ok(v_ver.id)) then
    v_items := v_items || jsonb_build_object('code', 'acceptance_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;
  if v_ver.revises_version_id is not null then
    if cardinality(authz.revision_changed_fields(v_ver.id)) = 0 then
      v_items := v_items || jsonb_build_object('code', 'no_changes', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    elsif v_ver.change_class is null or v_ver.changed_fields is distinct from authz.revision_changed_fields(v_ver.id)
          or not (v_ver.change_class = any (authz.revision_allowed_classes(authz.revision_changed_fields(v_ver.id)))) then
      -- Review R1: missing, stale or no longer allowed.
      v_items := v_items || jsonb_build_object('code', 'revision_class_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
  end if;
  if v_ver.id is not null then
    v_needed := authz.version_travellers_needed(v_ver.id);
  end if;
  select count(*) into v_travellers from public.deal_travellers t where t.deal_id = p_deal_id;
  if v_travellers < v_needed then
    v_items := v_items || jsonb_build_object('code', 'traveller_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;
  if exists (select 1 from public.deal_travellers t where t.deal_id = p_deal_id and btrim(t.full_name, E' \t\r\n') = '') then
    v_items := v_items || jsonb_build_object('code', 'traveller_name_incomplete', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;
  -- B1.1: child ages.
  -- Booking reliability B2-1 (20261210000100): a saved date of birth counts as the age source.
  v_seqs := authz.child_age_missing_seqs(p_deal_id);
  if cardinality(v_seqs) > 0 then
    v_items := v_items || jsonb_build_object('code', 'child_age_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb,
      'travellerSeqs', to_jsonb(v_seqs));
  end if;
  -- B1.2 (DEC-38): travellers without a stored identity proof. Adults block
  -- submission; children and infants are a warning. Package drafts only (a
  -- confirmed version is not re-checked).
  -- Accounts phase (20261203000100): neither the adult block nor the child
  -- warning on a flight-only version (AL2).
  if v_ver.status = 'draft' and not authz.version_flight_only(v_ver.id) then
  select coalesce(array_agg(t.seq order by t.seq), '{}'::integer[]) into v_seqs
  from public.deal_travellers t
  where t.deal_id = p_deal_id and t.traveller_type = 'adult'
    and not exists (select 1 from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored');
  if cardinality(v_seqs) > 0 then
    v_items := v_items || jsonb_build_object('code', 'id_proof_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb,
      'travellerSeqs', to_jsonb(v_seqs));
  end if;
  select coalesce(array_agg(t.seq order by t.seq), '{}'::integer[]) into v_seqs
  from public.deal_travellers t
  where t.deal_id = p_deal_id and t.traveller_type in ('child', 'infant')
    and not exists (select 1 from public.traveller_id_proofs f where f.traveller_id = t.id and f.status = 'stored');
  if cardinality(v_seqs) > 0 then
    v_items := v_items || jsonb_build_object('code', 'id_proof_missing_child', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb,
      'travellerSeqs', to_jsonb(v_seqs));
  end if;
  end if;
  -- B1.2 0600: values taken from Bitrix and not yet checked (warning only).
  -- Batch 2 (F.2 item 4): kept still counts until a genuine check.
  if v_ver.id is not null and v_ver.status = 'draft' and exists (
       select 1 from public.prefill_marks m
       where m.target_kind = 'booking_version' and m.target_id = v_ver.id and m.state in ('from_bitrix', 'kept')) then
    v_items := v_items || jsonb_build_object('code', 'prefill_unchecked', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb,
      'fields', (select jsonb_agg(m.field_code order by m.field_code) from public.prefill_marks m
                 where m.target_kind = 'booking_version' and m.target_id = v_ver.id and m.state in ('from_bitrix', 'kept')));
  end if;
  -- B1.2 (freeze part 2 section 2.8/2.9): changes since the quotation was converted.
  if v_ver.id is not null then
    if authz.booking_quote_change(v_ver.id) = 'stale' then
      v_items := v_items || jsonb_build_object('code', 'quote_acceptance_stale', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    elsif authz.booking_quote_change(v_ver.id) = 'details' then
      v_items := v_items || jsonb_build_object('code', 'quote_details_changed', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
    -- Review E5-6: named travellers differ from the accepted party (warning while typing;
    -- readiness blocks with quote_acceptance_stale).
    if authz.booking_quote_party_stale(v_ver.id) then
      v_items := v_items || jsonb_build_object('code', 'quote_party_differs', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
  end if;
  if v_ver.id is not null then
    v_nos := authz.service_item_invalid_nos(v_ver.id);
    if cardinality(v_nos) > 0 then
      v_items := v_items || jsonb_build_object('code', 'service_facts_invalid', 'blocking', true, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    -- B1.1: participation and identity.
    v_nos := authz.b11_participation_missing_nos(v_ver.id);
    if cardinality(v_nos) > 0 then
      v_items := v_items || jsonb_build_object('code', 'participation_missing', 'blocking', true, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    v_seqs := authz.b11_identity_missing_seqs(v_ver.id);
    if cardinality(v_seqs) > 0 then
      v_items := v_items || jsonb_build_object('code', 'identity_missing', 'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb,
        'travellerSeqs', to_jsonb(v_seqs));
    end if;
    -- B1.1: selling total and plan.
    select c.selling_total_paise into v_total from public.booking_version_commercials c where c.version_id = v_ver.id;
    select sum(p.amount_paise) into v_plan from public.booking_version_instalments p where p.booking_version_id = v_ver.id;
    -- Review A3: without commercial scope the codes read "ask the owner".
    v_commercial := authz.can_read_deal_commercial(p_deal_id);
    if v_total is null then
      v_items := v_items || jsonb_build_object('code', case when v_commercial then 'selling_total_missing' else 'selling_total_ask_owner' end,
        'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
    if v_plan is null or (v_total is not null and v_plan <> v_total) then
      v_items := v_items || jsonb_build_object('code', case when not v_commercial then 'plan_ask_owner'
                                                            when v_plan is null then 'plan_missing' else 'plan_total_mismatch' end,
        'blocking', true, 'owner', 'sales', 'itemNos', '[]'::jsonb);
    end if;
    -- Booking form (20261124000120): party, prices, hotel nights and service dates.
    v_form := authz.bf_form_codes(v_ver.id);
    if not v_commercial then
      v_form := array_replace(array_replace(array_replace(v_form, 'price_missing', 'prices_ask_owner'),
        'price_count_mismatch', 'prices_ask_owner'), 'price_below_purchase', 'prices_ask_owner');
    end if;
    v_items := v_items || coalesce((
      select jsonb_agg(jsonb_build_object('code', x, 'blocking', true, 'owner', 'sales',
          'itemNos', case x when 'hotel_outside_trip' then to_jsonb(authz.bf_hotel_outside_nos(v_ver.id))
                            when 'service_dates_outside_trip' then to_jsonb(authz.bf_dates_outside_nos(v_ver.id))
                            -- BF2
                            when 'flight_screenshot_missing' then to_jsonb(authz.bf2_screenshot_missing_nos(v_ver.id))
                            else '[]'::jsonb end) order by n)
      from (select x, min(n) as n from unnest(v_form) with ordinality as u(x, n) group by x) s), '[]'::jsonb);
    -- An item whose dates fall more than a day outside the trip dates (when
    -- set), else outside the other items' dates.
    with d as (
      select i.item_no, authz.sf_date(x.d) as day
      from public.service_item_facts f
      join public.service_items i on i.id = f.service_item_id
      cross join lateral (
        select f.facts -> 'checkIn' as d union all select f.facts -> 'checkOut'
        union all select f.facts -> 'date'
        union all select s -> 'date' from jsonb_array_elements(
          case when jsonb_typeof(f.facts -> 'segments') = 'array' then f.facts -> 'segments' else '[]'::jsonb end) s
      ) x
      where f.booking_version_id = v_ver.id and authz.sf_date(x.d) is not null
    )
    select coalesce(array_agg(distinct a.item_no order by a.item_no), '{}'::integer[]) into v_nos
    from d a
    where case when v_ver.trip_start is not null and v_ver.trip_end is not null
      then a.day < v_ver.trip_start - 1 or a.day > v_ver.trip_end + 1
      else exists (select 1 from d b where b.item_no <> a.item_no)
        and (a.day < (select min(b.day) from d b where b.item_no <> a.item_no) - 1
          or a.day > (select max(b.day) from d b where b.item_no <> a.item_no) + 1) end;
    -- Booking form: form-rules-2 drafts block instead (service_dates_outside_trip).
    if cardinality(v_nos) > 0 and v_ver.form_rules = 1 then
      v_items := v_items || jsonb_build_object('code', 'dates_outside_trip', 'blocking', false, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    select coalesce(array_agg(i.item_no order by i.item_no), '{}'::integer[]) into v_nos
    from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
    where f.booking_version_id = v_ver.id and f.purchase_budget_paise = 0;
    -- BF2 (owner decision D2): booking-form drafts take the budget from the
    -- estimate (no estimate = no budget), so the warning stays for older drafts only.
    if cardinality(v_nos) > 0 and v_ver.form_rules = 1 then
      v_items := v_items || jsonb_build_object('code', 'budget_missing', 'blocking', false, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    -- B1.1 warnings.
    select coalesce(array_agg(i.item_no order by i.item_no), '{}'::integer[]) into v_nos
    from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
    where f.booking_version_id = v_ver.id
      and authz.service_item_travellers_needed(i.service_type, f.facts) > 0
      and cardinality(authz.item_participant_seqs(i.id, v_ver.id)) > 0
      and cardinality(authz.item_participant_seqs(i.id, v_ver.id)) <> authz.service_item_travellers_needed(i.service_type, f.facts);
    if cardinality(v_nos) > 0 then
      v_items := v_items || jsonb_build_object('code', 'participation_count_mismatch', 'blocking', false, 'owner', 'sales', 'itemNos', to_jsonb(v_nos));
    end if;
    select coalesce(array_agg(s order by s), '{}'::integer[]) into v_seqs
    from unnest(authz.b11_identity_needed_seqs(v_ver.id)) s
    where not exists (select 1 from authz.b11_identity_row(v_ver.id, s) r
                      where r.passport_number is not null and r.passport_expiry is not null);
    if cardinality(v_seqs) > 0 then
      v_items := v_items || jsonb_build_object('code', 'passport_details_later', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb,
        'travellerSeqs', to_jsonb(v_seqs));
    end if;
    if v_ver.trip_end is not null then
      select coalesce(array_agg(s order by s), '{}'::integer[]) into v_seqs
      from unnest(authz.b11_identity_needed_seqs(v_ver.id)) s
      where exists (select 1 from authz.b11_identity_row(v_ver.id, s) r where r.passport_expiry <= v_ver.trip_end);
      if cardinality(v_seqs) > 0 then
        v_items := v_items || jsonb_build_object('code', 'passport_expiry_before_trip_end', 'blocking', false, 'owner', 'sales',
          'itemNos', '[]'::jsonb, 'travellerSeqs', to_jsonb(v_seqs));
      end if;
    end if;
    if not authz.visa_passport_tasks_enabled() then
      select coalesce(array_agg(i.item_no order by i.item_no), '{}'::integer[]) into v_nos
      from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
      where f.booking_version_id = v_ver.id and i.service_type in ('visa', 'passport');
      if cardinality(v_nos) > 0 then
        v_items := v_items || jsonb_build_object('code', 'visa_waiting_for_launch', 'blocking', false, 'owner', 'admin', 'itemNos', to_jsonb(v_nos));
      end if;
    end if;
    if v_billing.deal_id is not null and v_billing.status <> 'verified' then
      v_items := v_items || jsonb_build_object('code', 'billing_unverified', 'blocking', false, 'owner', 'accounts', 'itemNos', '[]'::jsonb);
    end if;
    select string_agg(coalesce(f.facts ->> 'notes', '') || ' ' || coalesce(f.facts ->> 'specialRequests', '')
      || ' ' || coalesce(f.facts ->> 'inclusions', ''), ' ') into v_text
    from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
    -- B1.1: a sold visa/passport item's own notes do not count as a mention.
    where f.booking_version_id = v_ver.id and i.service_type not in ('visa', 'passport');
  end if;
  v_text := coalesce(v_text, '') || ' ' || coalesce((select d.title from public.deals d where d.id = p_deal_id), '');
  if v_text ~* '\m(visa|passport|train)\M'
     and not (v_text !~* '\mtrain\M' and v_ver.id is not null and exists (
       select 1 from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
       where f.booking_version_id = v_ver.id and i.service_type in ('visa', 'passport'))) then
    v_items := v_items || jsonb_build_object('code', 'visa_mentioned', 'blocking', false, 'owner', 'sales', 'itemNos', '[]'::jsonb);
  end if;

  return jsonb_build_object(
    'items', v_items,
    'canConfirm', coalesce(v_ver.status = 'draft', false) and authz.can_confirm_booking(p_deal_id)
      and not exists (select 1 from jsonb_array_elements(v_items) e where (e ->> 'blocking')::boolean));
end;
$$;

-- ===========================================================================
-- 3. Customer messages: saved contact details count as confirmed
--    (owner decision 24 Nov 2026; lead message 3 Dec 2026)
-- ===========================================================================

-- Replaces 20261205000110_customer_message_schema.sql:498 (the only body).
-- Lines 503, 505 and 506 tested c.contact_confirmed; now a saved contact row of
-- the Deal's newest confirmed booking version counts as confirmed. Everything
-- else (message preferences overlay, language, channel switches) is unchanged.
create or replace function authz.cmsg_contact(p_deal uuid)
returns table (version_id uuid, confirmed boolean, customer_name text, email text, mobile text, language text,
               email_off boolean, whatsapp_off boolean)
language sql stable security definer set search_path = '' as $$
  select v.id,
         -- DC (20261214000200): a saved contact row counts as confirmed (the tick column is no longer read).
         c.booking_version_id is not null,
         c.contact_name,
         case when c.booking_version_id is not null then coalesce(p.email_override, c.email) end,
         case when c.booking_version_id is not null then coalesce(p.whatsapp_mobile, c.mobile) end,
         coalesce(p.language, 'en'),
         coalesce(p.email_off, false),
         coalesce(p.whatsapp_off, false)
  from (select 1) one
  left join lateral (select bv.id from public.booking_versions bv
                     where bv.deal_id = p_deal and bv.status = 'confirmed'
                     order by bv.version_no desc limit 1) v on true
  left join public.booking_version_contacts c on c.booking_version_id = v.id
  left join public.deal_message_prefs p on p.deal_id = p_deal
$$;

-- STOP / START replies are matched to Deals by any saved booking contact mobile
-- (the existing index 20261205000120:35 covers confirmed contacts only).
create index booking_version_contacts_saved_mobile_idx on public.booking_version_contacts (mobile)
  where mobile is not null;

-- Replaces 20261205000190_customer_message_unknown_outcome.sql:106 (newest body;
-- 20261205000120:596 is older). One change, marked "DC (20261214000200)": the
-- STOP / START lookup no longer requires bc.contact_confirmed (was line 195).
create or replace function public.customer_message_event_record(
  p_provider text, p_provider_event_id text, p_message_ref text, p_kind text, p_error_code text, p_mobile text
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_msg public.customer_messages%rowtype;
  v_event uuid;
  v_code text;
  v_deals uuid[];
  v_entities uuid[];
  v_entity uuid;
  v_new_entities uuid[] := '{}';
  v_id uuid;
  v_n integer := 0;
begin
  if p_provider is null or p_provider not in ('resend', 'interakt') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'provider';
  end if;
  if p_provider_event_id is null or length(p_provider_event_id) not between 1 and 200 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'providerEventId';
  end if;
  if p_kind is null or p_kind not in ('sent', 'delivered', 'read', 'failed', 'bounced', 'complained', 'inbound_stop',
                                      'inbound_start', 'inbound_other') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'kind';
  end if;
  if p_kind in ('inbound_stop', 'inbound_start') and (p_mobile is null or p_mobile !~ '^[6-9][0-9]{9}$') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'mobile';
  end if;
  v_code := case
    when p_kind = 'bounced' then 'bounced'
    when p_error_code in ('rejected', 'provider_error', 'bounced', 'invalid_number', 'expired') then p_error_code
    when p_kind = 'failed' then 'provider_error' end;

  if p_kind not like 'inbound_%' and p_message_ref is not null then
    if p_message_ref ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      select * into v_msg from public.customer_messages m where m.id = p_message_ref::uuid for update;
    end if;
    if v_msg.id is null then
      select * into v_msg from public.customer_messages m
      where m.provider_message_id = p_message_ref and m.channel = case p_provider when 'resend' then 'email' else 'whatsapp' end
      for update;
    end if;
  end if;

  insert into public.customer_message_events (provider, provider_event_id, message_id, kind, error_code)
  values (p_provider, p_provider_event_id, v_msg.id, p_kind, v_code)
  on conflict (provider, provider_event_id) do nothing
  returning id into v_event;
  if v_event is null then
    return jsonb_build_object('outcome', 'existing');
  end if;

  if v_msg.id is not null then
    -- Accounts phase 3 (20261205000190): a report for a queued (retry waiting) or unknown
    -- row means it was sent after all: sent, the retry is cleared.
    if p_kind in ('sent', 'delivered', 'read') and v_msg.status in ('queued', 'sending', 'unknown') then
      update public.customer_messages m
      set status = 'sent', sent_at = coalesce(m.sent_at, now()), lease_owner = null, lease_until = null,
          last_error_code = null, failed_at = null
      where m.id = v_msg.id returning * into v_msg;
    end if;
    if p_kind = 'delivered' and v_msg.status = 'sent' then
      update public.customer_messages m set status = 'delivered', delivered_at = now() where m.id = v_msg.id;
    elsif p_kind = 'read' and v_msg.status in ('sent', 'delivered') then
      update public.customer_messages m set status = 'read', read_at = now(),
        delivered_at = coalesce(m.delivered_at, now()) where m.id = v_msg.id;
    elsif p_kind in ('failed', 'bounced') and v_msg.status in ('queued', 'sending', 'sent') then
      -- Bounced or invalid: failed at once, no retry.
      update public.customer_messages m
      set status = 'failed', failed_at = now(), last_error_code = v_code, lease_owner = null, lease_until = null
      where m.id = v_msg.id;
      perform authz.cmsg_alert_failed(v_msg.id);
      perform authz.write_system_audit('messages.failed', v_msg.legal_entity_id, v_msg.branch_id, 'customer_message', v_msg.id,
        'customer_message_dispatch', jsonb_build_object('messageId', v_msg.id, 'type', v_msg.message_type,
          'channel', v_msg.channel, 'dealId', v_msg.deal_id, 'errorCode', v_code));
    end if;
    return jsonb_build_object('outcome', 'recorded', 'kind', p_kind, 'messageId', v_msg.id);
  end if;

  if p_kind in ('inbound_stop', 'inbound_start') then
    -- Deals whose WhatsApp number this is (Deal setting, else the confirmed booking contact).
    -- DC (20261214000200): a saved booking contact counts as confirmed (owner, 24 Nov 2026).
    select coalesce(array_agg(distinct d.id), '{}'), coalesce(array_agg(distinct d.legal_entity_id), '{}')
      into v_deals, v_entities
    from public.deals d
    cross join lateral authz.cmsg_contact(d.id) c
    where d.id in (select p.deal_id from public.deal_message_prefs p where p.whatsapp_mobile = p_mobile
                   union
                   select bc.deal_id from public.booking_version_contacts bc
                   join public.booking_versions v on v.id = bc.booking_version_id and v.status = 'confirmed'
                   where bc.mobile = p_mobile)
      and c.mobile = p_mobile;
    if cardinality(v_entities) = 0 then
      select coalesce(array_agg(s.legal_entity_id), '{}') into v_entities from public.customer_message_settings s;
    end if;

    if p_kind = 'inbound_stop' then
      foreach v_entity in array v_entities loop
        v_id := null;
        insert into public.customer_whatsapp_optouts (legal_entity_id, mobile, source, event_id)
        values (v_entity, p_mobile, 'stop_reply', v_event)
        on conflict (legal_entity_id, mobile) do update
          set opted_out_at = now(), source = 'stop_reply', event_id = excluded.event_id, restarted_at = null,
              restart_source = null, restarted_by = null, restart_event_id = null, updated_at = now()
          where public.customer_whatsapp_optouts.restarted_at is not null
        returning id into v_id;
        if v_id is not null then
          v_new_entities := v_new_entities || v_entity;
        end if;
      end loop;
      update public.customer_messages m set status = 'stopped', skip_reason = 'opted_out'
      where m.deal_id = any (v_deals) and m.channel = 'whatsapp' and m.status = 'queued';
      insert into public.customer_message_alerts (legal_entity_id, branch_id, deal_id, kind, event_id)
      select d.legal_entity_id, d.branch_id, d.id, 'whatsapp_stopped', v_event
      from public.deals d
      where d.id = any (v_deals)
        -- A repeated STOP while already opted out tells nobody again.
        and d.legal_entity_id = any (v_new_entities)
        and coalesce((select v.trip_end from public.booking_versions v where v.deal_id = d.id and v.status = 'confirmed'
                       order by v.version_no desc limit 1), authz.finance_today()) >= authz.finance_today()
      on conflict do nothing;
      get diagnostics v_n = row_count;
    else
      update public.customer_whatsapp_optouts o
      set restarted_at = now(), restart_source = 'start_reply', restart_event_id = v_event, updated_at = now()
      where o.mobile = p_mobile and o.restarted_at is null and o.legal_entity_id = any (v_entities);
    end if;
    return jsonb_build_object('outcome', 'recorded', 'kind', p_kind, 'deals', cardinality(v_deals), 'alerts', v_n);
  end if;
  return jsonb_build_object('outcome', 'recorded', 'kind', p_kind);
end;
$$;


commit;
