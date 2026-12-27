-- TripNavigate CRM - Batch 1 release 2 (B1R2), file 6 of 6: passengers of a draft that
-- follows a confirmed booking version can be renamed, removed and added.
--
-- Contract: batch 1 release 2 (contract-release2.md), sections 2.1 and 2.4.
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "B1R2 (20261228000700)"):
--   public.deal_travellers_save(uuid, integer, jsonb): body copied from
--     20261227000300_b1r1_passenger_stop.sql:33-194. The two rules of that file
--     (hints 'change_draft' and 'fix_draft' of traveller_identity_locked) are taken out.
--     In a draft that revises a version the save keeps the accepted row of each passenger
--     it changes or removes as an image, marks each passenger it adds, and records whether
--     the name differs from the accepted one. The accepted name typed back brings the
--     accepted passport row back. A number once used is refused as before, also in the
--     draft that removed it. A first draft runs the same statements as before.
--   public.deal_traveller_name_fill(uuid, uuid, integer, text, text, uuid): body copied from
--     20261206000200_conflict_code_all.sql:3215-3353. An open draft's row version moves.
--
-- New: no object, no refusal token, no hint. The history row booking.travellers_saved
-- carries two more counts, imagesTaken and added.
--
-- Rollback (forward-only): a NEW migration restoring the two bodies from the lines above,
-- once no image row and no open draft file exists.
-- Apply history: run on no database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Passengers save (contract 2.1)
-- ===========================================================================

-- Replaces 20261227000300_b1r1_passenger_stop.sql:33 (latest body; changed lines marked).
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
  -- B1R2 (20261228000700)
  v_images integer := 0;
  v_new integer[] := '{}'::integer[];
  v_image record;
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

  -- B1R2 (20261228000700): in a draft that revises a version, the accepted row of every passenger
  -- this save removes or changes is kept as an image first (the values the upsert below writes).
  if v_ver.revises_version_id is not null then
    perform set_config('authz.passenger_draft', 'on:' || txid_current()::text, true);
    for v_seq in
      select t.seq from public.deal_travellers t
      left join lateral (
        select btrim(e #>> '{fullName}', E' \t\r\n') as full_name, e #>> '{type}' as traveller_type,
          authz.sf_int_value(e -> 'ageYears') as age_years, authz.b11_text(e -> 'specialNeeds') as special_needs,
          case when e ? 'specialRequests'
               then case when jsonb_typeof(e -> 'specialRequests') = 'array'
                         then array(select c from jsonb_array_elements_text(e -> 'specialRequests') c order by c)
                         else '{}'::text[] end
               else t.special_requests end as special_requests
        from jsonb_array_elements(p_travellers) e where (e #>> '{seq}')::integer = t.seq) n on true
      where t.deal_id = p_deal_id
        and (t.seq <> all (v_seqs)
             or (t.full_name, t.traveller_type, t.age_years, t.special_needs, t.special_requests)
                is distinct from (n.full_name, n.traveller_type, n.age_years, n.special_needs, n.special_requests))
      order by t.seq
    loop
      if authz.draft_passenger_image_take(v_ver, v_seq) then
        v_images := v_images + 1;
      end if;
    end loop;
    v_new := array(select s.n from unnest(v_seqs) as s(n)
                   where not exists (select 1 from public.deal_travellers t where t.deal_id = p_deal_id and t.seq = s.n)
                   order by s.n);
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
  -- B1R2 (20261228000700): the passengers this draft added, and whose name it changed or place it emptied.
  if v_ver.revises_version_id is not null then
    insert into authz.booking_draft_passenger_images (booking_version_id, deal_id, legal_entity_id, seq, kind, traveller_id, created_by)
    select v_ver.id, t.deal_id, t.legal_entity_id, t.seq, 'added', t.id, (select auth.uid())
    from public.deal_travellers t where t.deal_id = p_deal_id and t.seq = any (v_new);
    for v_image in
      select m.seq, m.traveller_id, m.name_changed, m.passport,
        (t.id is null or authz.traveller_name_key(t.full_name)
                         is distinct from authz.traveller_name_key(m.passenger ->> 'full_name')) as now_changed
      from authz.booking_draft_passenger_images m
      left join public.deal_travellers t on t.deal_id = m.deal_id and t.seq = m.seq
      where m.booking_version_id = v_ver.id and m.kind = 'touched' order by m.seq
    loop
      if v_image.now_changed is distinct from v_image.name_changed then
        update authz.booking_draft_passenger_images m set name_changed = v_image.now_changed, updated_at = now()
        where m.booking_version_id = v_ver.id and m.seq = v_image.seq;
        -- The accepted name typed back: the accepted passport row comes back with it.
        if not v_image.now_changed then
          delete from public.traveller_identities x where x.traveller_id = v_image.traveller_id;
          if v_image.passport is not null then
            insert into public.traveller_identities (traveller_id, deal_id, legal_entity_id, date_of_birth, nationality,
              passport_number, passport_expiry, row_version, updated_by, created_at, updated_at, date_of_marriage, phone, email,
              extra_phones)
            select x.traveller_id, x.deal_id, x.legal_entity_id, x.date_of_birth, x.nationality,
              x.passport_number, x.passport_expiry, x.row_version, x.updated_by, x.created_at, x.updated_at, x.date_of_marriage,
              x.phone, x.email, x.extra_phones
            from jsonb_populate_record(null::public.traveller_identities, v_image.passport) x;
          end if;
        end if;
      end if;
    end loop;
  end if;
  -- VN (lead ruling Q5): hotels following the booking adults (adult travellers count when no party is recorded).
  perform authz.vn_refresh_hotel_adults(v_ver.id);
  v_ver := authz.bump_package_version(v_ver.id);
  perform set_config('authz.passenger_draft', '', true);  -- B1R2 (20261228000700)

  -- Count only; no names.
  perform authz.write_audit('booking.travellers_saved', v_ver.legal_entity_id, v_ver.branch_id,
    'booking_version', v_ver.id, null,
    jsonb_build_object('dealId', p_deal_id, 'versionNo', v_ver.version_no, 'travellerCount', v_count,
      'removedCount', v_removed, 'rowVersion', v_ver.row_version,
      'imagesTaken', v_images, 'added', cardinality(v_new)));  -- B1R2 (20261228000700)
  return jsonb_build_object('rowVersion', v_ver.row_version, 'contentHash', v_ver.content_hash);
end;
$$;

-- ===========================================================================
-- 2. Flight name fill (contract 2.4)
-- ===========================================================================

-- Replaces 20261206000200_conflict_code_all.sql:3215 (latest body; changed lines marked).
create or replace function public.deal_traveller_name_fill(
  p_deal_id uuid, p_version_id uuid, p_seq integer, p_full_name text, p_traveller_type text, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_ver public.booking_versions%rowtype;
  v_uid uuid := (select auth.uid());
  v_name text := btrim(coalesce(p_full_name, ''), E' \t\r\n');
  v_payload jsonb;
  v_replay jsonb;
  v_result jsonb;
  v_slots jsonb;
  v_flight_items uuid[];
  v_item record;
  v_task record;
  v_sectors integer := 0;
  v_n integer;
  v_cap integer;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null or not authz.flight_can_fill_names(p_deal_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  perform authz.flight_refuse_gate(p_deal_id);
  -- Book now's traveller name rule (authz.sf_text_ok, 120 characters, trimmed).
  if p_full_name is null or not authz.sf_text_ok(to_jsonb(p_full_name), 120, true) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fullName';
  end if;
  if p_traveller_type is null or p_traveller_type not in ('adult', 'child', 'infant') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'type';
  end if;
  if p_seq is null or p_seq not between 1 and 100 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'seq';
  end if;
  if p_version_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'versionId';
  end if;
  v_payload := jsonb_build_object('dealId', p_deal_id, 'versionId', p_version_id, 'seq', p_seq, 'fullName', v_name,
    'type', p_traveller_type);
  v_replay := authz.flight_replay(v_deal.legal_entity_id, p_request_id, 'deal_traveller_name_fill', v_payload);
  if v_replay is not null then
    return v_replay;
  end if;
  perform authz.flight_lock_group(p_deal_id);
  v_replay := authz.flight_replay(v_deal.legal_entity_id, p_request_id, 'deal_traveller_name_fill', v_payload);
  if v_replay is not null then
    return v_replay;
  end if;
  select * into v_ver from public.booking_versions v where v.deal_id = p_deal_id and v.status = 'confirmed' for update;
  if v_ver.id is distinct from p_version_id then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  -- Only a blank: the seq is free and a name is still missing.
  if exists (select 1 from public.booking_version_travellers s where s.booking_version_id = v_ver.id and s.seq = p_seq)
     or exists (select 1 from public.deal_travellers t where t.deal_id = p_deal_id and t.seq = p_seq) then
    raise exception 'name_already_set' using errcode = '55000';
  end if;
  v_slots := authz.flight_name_slots(p_deal_id);
  if jsonb_array_length(v_slots) = 0 then
    raise exception 'name_already_set' using errcode = '55000';
  end if;
  if not exists (select 1 from jsonb_array_elements(v_slots) e where (e ->> 'seq')::integer = p_seq) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'seq';
  end if;
  -- The type must still be missing when the party counts are recorded.
  if coalesce(v_ver.adults_count, v_ver.pax_total) is not null then
    select count(*) into v_n from public.booking_version_travellers s
    where s.booking_version_id = v_ver.id and s.traveller_type = p_traveller_type;
    v_cap := case p_traveller_type
                  when 'adult' then coalesce(v_ver.adults_count,
                                             v_ver.pax_total - coalesce(v_ver.children_count, 0) - coalesce(v_ver.infants_count, 0))
                  when 'child' then coalesce(v_ver.children_count, 0)
                  else coalesce(v_ver.infants_count, 0) end;
    if v_n >= v_cap then
      raise exception 'invalid_input' using errcode = '22023', hint = 'type';
    end if;
  end if;

  -- Flight items that miss a name get the traveller.
  select coalesce(array_agg(t.service_item_id), '{}'::uuid[]) into v_flight_items
  from public.fulfilment_tasks t
  where t.deal_id = p_deal_id and t.department = 'flight' and t.status <> 'completed'
    and authz.task_current_version(t.id) = v_ver.id and authz.flight_unnamed_count(t.id) > 0;

  perform set_config('authz.traveller_fill', 'fill:' || txid_current()::text, true);
  -- Every other item that follows "every traveller" keeps exactly its current participants.
  for v_item in
    select f.service_item_id, f.legal_entity_id from public.service_item_facts f
    where f.booking_version_id = v_ver.id and not (f.service_item_id = any (v_flight_items))
      and not exists (select 1 from public.service_item_travellers p
                      where p.booking_version_id = v_ver.id and p.service_item_id = f.service_item_id)
  loop
    insert into public.service_item_travellers (booking_version_id, service_item_id, legal_entity_id, traveller_seq)
    select v_ver.id, v_item.service_item_id, v_item.legal_entity_id, s.seq
    from public.booking_version_travellers s where s.booking_version_id = v_ver.id;
  end loop;
  insert into public.deal_travellers (deal_id, legal_entity_id, seq, full_name, traveller_type)
  values (p_deal_id, v_deal.legal_entity_id, p_seq, v_name, p_traveller_type);
  -- B1R2 (20261228000700): an open draft is told that the passenger list changed.
  perform authz.bump_package_version(v.id)
  from public.booking_versions v
  where v.deal_id = p_deal_id and v.status = 'draft' and v.service_type = 'package';
  insert into public.booking_version_travellers (booking_version_id, legal_entity_id, seq, full_name, traveller_type)
  values (v_ver.id, v_ver.legal_entity_id, p_seq, v_name, p_traveller_type);
  insert into public.service_item_travellers (booking_version_id, service_item_id, legal_entity_id, traveller_seq)
  select v_ver.id, p.service_item_id, p.legal_entity_id, p_seq
  from (select distinct pp.service_item_id, pp.legal_entity_id from public.service_item_travellers pp
        where pp.booking_version_id = v_ver.id and pp.service_item_id = any (v_flight_items)) p;
  perform set_config('authz.traveller_fill', '', true);

  -- Taken flights whose itinerary reflects this version: on every active booking / screenshot sector.
  for v_task in
    select t.id, t.legal_entity_id, t.deal_id, t.service_item_id from public.fulfilment_tasks t
    join public.flight_task_state s on s.task_id = t.id and s.basis_version_id = v_ver.id
    where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'in_progress'
      and p_seq = any (authz.item_participant_seqs(t.service_item_id, v_ver.id))
  loop
    insert into public.flight_sector_passengers (legal_entity_id, deal_id, task_id, sector_id, traveller_seq, created_by)
    select v_task.legal_entity_id, v_task.deal_id, v_task.id, x.id, p_seq, v_uid
    from public.flight_sectors x
    where x.task_id = v_task.id and x.status = 'active' and x.origin in ('booking', 'screenshot')
      and not exists (select 1 from public.flight_sector_passengers p
                      where p.sector_id = x.id and p.traveller_seq = p_seq and p.ended_at is null);
    get diagnostics v_n = row_count;
    v_sectors := v_sectors + v_n;
  end loop;

  insert into public.deal_traveller_fills (legal_entity_id, deal_id, booking_version_id, traveller_seq, traveller_type, filled_by,
    request_id)
  values (v_deal.legal_entity_id, p_deal_id, v_ver.id, p_seq, p_traveller_type, v_uid, p_request_id);
  perform authz.write_audit('booking.traveller_name_filled', v_deal.legal_entity_id, v_deal.branch_id,
    'booking_version', v_ver.id, null,
    jsonb_build_object('dealId', p_deal_id, 'versionId', v_ver.id, 'versionNo', v_ver.version_no, 'seq', p_seq,
      'type', p_traveller_type, 'flightItemCount', cardinality(v_flight_items), 'sectorCount', v_sectors));
  v_result := jsonb_build_object('dealId', p_deal_id, 'versionId', v_ver.id, 'seq', p_seq, 'type', p_traveller_type,
    'flightItemCount', cardinality(v_flight_items), 'outcome', 'created');
  return authz.flight_remember(v_deal.legal_entity_id, p_request_id, 'deal_traveller_name_fill', v_payload, v_result);
end;
$$;

commit;
