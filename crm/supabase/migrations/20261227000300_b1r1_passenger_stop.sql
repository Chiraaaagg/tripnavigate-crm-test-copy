-- TripNavigate CRM - Batch 1 release 1 (B1R1), file 4 of 4: accepted
-- passengers in a draft that follows a confirmed booking version.
--
-- Contract: Tripnavigate-docs implementation/batch1-workflow-repair-2026-12-27/contract-release1.md
-- section 2 (corrections: contract-release1-corrections.md).
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "B1R1 (20261227000300)"):
--   public.deal_travellers_save(uuid, integer, jsonb): body copied from
--     20261202000200_visa_booking_form.sql:381-520. Accepted passengers are the
--     passengers of the version the draft follows (revises_version_id):
--       * a change after confirmation (change_request_id set) keeps each
--         accepted number with the same name (authz.traveller_name_key:
--         capital letters and spacing may be corrected);
--       * a fix of a returned booking (no change_request_id) keeps each
--         accepted number; the name may be corrected;
--       * a first draft reaches neither rule.
--     Other details stay editable and passengers can be added. Both rules
--     are checked before anything is written.
--
-- No refusal tokens change. New hints of traveller_identity_locked (55000):
-- 'change_draft' and 'fix_draft'.
--
-- Rollback (forward-only): a NEW migration restoring the body from the lines
-- named above.
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

create or replace function public.deal_travellers_save(p_deal_id uuid, p_expected_row_version integer, p_travellers jsonb)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_draft uuid;
  v_row jsonb;
  v_seq integer;
  v_seqs integer[] := '{}'::integer[];
  v_count integer := 0;
  v_removed integer := 0;
  v_over text[];  -- VN
  v_high integer;  -- Visa build (20261202000200)
  v_reused integer;  -- Visa build (20261202000200)
begin
  perform authz.refuse_removed_deal(p_deal_id);
  if p_deal_id is null or not authz.can_edit_booking_draft(p_deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if not authz.service_items_enabled() then
    raise exception 'service_items_disabled' using errcode = '55000';
  end if;
  if authz.deal_not_active(p_deal_id) then
    raise exception 'deal_not_active' using errcode = '55000';
  end if;
  select v.id into v_draft from public.booking_versions v
  where v.deal_id = p_deal_id and v.status = 'draft' and v.service_type = 'package';
  if v_draft is null then
    if exists (select 1 from public.booking_versions v where v.deal_id = p_deal_id and v.status = 'draft') then
      raise exception 'invalid_input' using errcode = '22023', hint = 'version';
    end if;
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  v_ver := authz.lock_package_draft(v_draft);
  perform authz.require_row_version(p_expected_row_version, v_ver.row_version);
  if p_travellers is null or jsonb_typeof(p_travellers) <> 'array' or jsonb_array_length(p_travellers) > 100 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'travellers';
  end if;

  -- Validate every row before writing anything.
  for v_row in select e from jsonb_array_elements(p_travellers) e loop
    v_count := v_count + 1;
    if jsonb_typeof(v_row) <> 'object'
       -- B1.1: ageYears, specialNeeds
       or exists (select 1 from jsonb_object_keys(v_row) k where k not in ('fullName', 'type', 'seq', 'ageYears', 'specialNeeds',
                                                                          'specialRequests'))  -- VN
       or not authz.sf_text_ok(v_row -> 'fullName', 120, true)
       or not authz.sf_int_ok(v_row -> 'seq', 1, 100, true)
       or jsonb_typeof(v_row -> 'type') <> 'string' or (v_row #>> '{type}') not in ('adult', 'child', 'infant')
       or not authz.sf_int_ok(v_row -> 'ageYears', 0, 17, false)
       or not authz.sf_text_ok(v_row -> 'specialNeeds', 500, false)
       -- VN: special request codes (absent = unchanged; null or [] = none).
       or (v_row ? 'specialRequests' and jsonb_typeof(v_row -> 'specialRequests') not in ('array', 'null'))
       or (jsonb_typeof(v_row -> 'specialRequests') = 'array' and (
             exists (select 1 from jsonb_array_elements(v_row -> 'specialRequests') c where jsonb_typeof(c) <> 'string')
             or not authz.vn_codes_ok(array(select jsonb_array_elements_text(v_row -> 'specialRequests'))))) then
      raise exception 'invalid_input' using errcode = '22023', hint = 'travellers[' || v_count::text || ']';
    end if;
    v_seq := (v_row #>> '{seq}')::integer;
    if v_seq = any (v_seqs) then
      raise exception 'invalid_input' using errcode = '22023', hint = 'travellers[' || v_count::text || '].seq';
    end if;
    v_seqs := v_seqs || v_seq;
  end loop;

  -- Visa build (20261202000200) (QB1): a traveller number is never reused on a Deal. A
  -- posted seq that is not a current traveller must be above every seq the
  -- Deal has ever used (computed before this save writes anything).
  v_high := authz.deal_traveller_seq_high(p_deal_id);
  select e.n into v_reused
  from jsonb_array_elements(p_travellers) with ordinality as e(v, n)
  where (e.v #>> '{seq}')::integer <= v_high
    and not exists (select 1 from public.deal_travellers t
                    where t.deal_id = p_deal_id and t.seq = (e.v #>> '{seq}')::integer)
  order by e.n limit 1;
  if found then
    raise exception 'traveller_seq_reused' using errcode = '22023', hint = 'travellers[' || v_reused::text || '].seq';
  end if;

  -- VN: on a draft with recorded adults, rows of a type never exceed the declared count.
  if v_ver.adults_count is not null then
    select array_remove(array[
      case when count(*) filter (where e #>> '{type}' = 'adult') > v_ver.adults_count then 'adult' end,
      case when count(*) filter (where e #>> '{type}' = 'child') > coalesce(v_ver.children_count, 0) then 'child' end,
      case when count(*) filter (where e #>> '{type}' = 'infant') > coalesce(v_ver.infants_count, 0) then 'infant' end], null)
    into v_over
    from jsonb_array_elements(p_travellers) e;
    if cardinality(v_over) > 0 then
      raise exception 'traveller_count_exceeded' using errcode = '22023', hint = array_to_string(v_over, ',');
    end if;
  end if;

  -- Names frozen in a confirmed version cannot change through this command
  -- (B1.1 revision: a revision draft may change them; customer_material).
  if v_ver.revises_version_id is null and exists (
    select 1 from public.booking_versions v
    join public.booking_version_travellers s on s.booking_version_id = v.id
    where v.deal_id = p_deal_id and v.status = 'confirmed'
      and not exists (
        select 1 from jsonb_array_elements(p_travellers) e
        where (e #>> '{seq}')::integer = s.seq and btrim(e #>> '{fullName}', E' \t\r\n') = s.full_name)
  ) then
    raise exception 'traveller_identity_locked' using errcode = '55000';
  end if;
  -- B1R1 (20261227000300): in a change after confirmation an accepted passenger keeps
  -- their place and name (capital letters and spacing may be corrected).
  if v_ver.change_request_id is not null and exists (
    select 1 from public.booking_version_travellers s
    where s.booking_version_id = v_ver.revises_version_id
      and not exists (
        select 1 from jsonb_array_elements(p_travellers) e
        where (e #>> '{seq}')::integer = s.seq
          and authz.traveller_name_key(e #>> '{fullName}') = authz.traveller_name_key(s.full_name))
  ) then
    raise exception 'traveller_identity_locked' using errcode = '55000', hint = 'change_draft';
  end if;
  -- B1R1 (20261227000300): in a fix of a returned booking an accepted passenger keeps their place.
  if v_ver.revises_version_id is not null and v_ver.change_request_id is null and exists (
    select 1 from public.booking_version_travellers s
    where s.booking_version_id = v_ver.revises_version_id
      and not exists (
        select 1 from jsonb_array_elements(p_travellers) e
        where (e #>> '{seq}')::integer = s.seq)
  ) then
    raise exception 'traveller_identity_locked' using errcode = '55000', hint = 'fix_draft';
  end if;

  -- B1.1: upsert by seq.
  delete from public.service_item_travellers p
  where p.booking_version_id = v_ver.id and p.traveller_seq <> all (v_seqs);
  delete from public.deal_travellers t where t.deal_id = p_deal_id and t.seq <> all (v_seqs);
  get diagnostics v_removed = row_count;
  insert into public.deal_travellers as t (deal_id, legal_entity_id, seq, full_name, traveller_type, age_years, special_needs,
    special_requests)  -- VN
  select p_deal_id, v_ver.legal_entity_id, (e #>> '{seq}')::integer, btrim(e #>> '{fullName}', E' \t\r\n'), e #>> '{type}',
    authz.sf_int_value(e -> 'ageYears'), authz.b11_text(e -> 'specialNeeds'),
    -- VN: absent = the stored codes of that seq (none for a new row).
    case when e ? 'specialRequests'
         then case when jsonb_typeof(e -> 'specialRequests') = 'array'
                   then array(select c from jsonb_array_elements_text(e -> 'specialRequests') c order by c)
                   else '{}'::text[] end
         else coalesce((select o.special_requests from public.deal_travellers o
                        where o.deal_id = p_deal_id and o.seq = (e #>> '{seq}')::integer), '{}'::text[]) end
  from jsonb_array_elements(p_travellers) e
  on conflict (deal_id, seq) do update
    set full_name = excluded.full_name, traveller_type = excluded.traveller_type, age_years = excluded.age_years,
        special_needs = excluded.special_needs, special_requests = excluded.special_requests
    where (t.full_name, t.traveller_type, t.age_years, t.special_needs, t.special_requests)
          is distinct from (excluded.full_name, excluded.traveller_type, excluded.age_years, excluded.special_needs,
                            excluded.special_requests);
  -- VN (lead ruling Q5): hotels following the booking adults (adult travellers count when no party is recorded).
  perform authz.vn_refresh_hotel_adults(v_ver.id);
  v_ver := authz.bump_package_version(v_ver.id);

  -- Count only; no names.
  perform authz.write_audit('booking.travellers_saved', v_ver.legal_entity_id, v_ver.branch_id,
    'booking_version', v_ver.id, null,
    jsonb_build_object('dealId', p_deal_id, 'versionNo', v_ver.version_no, 'travellerCount', v_count,
      'removedCount', v_removed, 'rowVersion', v_ver.row_version));
  return jsonb_build_object('rowVersion', v_ver.row_version, 'contentHash', v_ver.content_hash);
end;
$$;

commit;
