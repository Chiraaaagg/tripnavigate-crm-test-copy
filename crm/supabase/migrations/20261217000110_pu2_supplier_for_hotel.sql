-- TripNavigate CRM - Issues batch 2 (PU2), file 2 of 8: the supplier for a
-- hotel of the hotel list, and the stay counts of a hotel task (items 14, 16).
--
-- Contract: crm-issues-2026-12-12/contract-batch2-purchase.md section 3.2.
--
-- New (helpers in authz; revoke all, no grant: only purchase_quote_add and
-- purchase_workspace call them, after their own authorization):
--   authz.pu2_hotel_counts(p_task) -> rooms, nights, extra_beds, no_bed
--     From the task's current booking facts, read exactly as
--     authz.purchase_task_json reads them (20261124000120:1235-1243:
--     coalesce(service_item_facts.facts, authz.hotel_facts_of_version(version))):
--     rooms = facts.rooms, nights = checkOut - checkIn, extra_beds =
--     facts.extraBeds (0 when absent), no_bed = facts.childrenWithoutBed
--     (0 when absent). All null for a task that is not a hotel task.
--   authz.supplier_for_hotel(p_entity, p_hotel) -> supplier id
--     1. The hotel must be an active hotel of the hotel list of the company
--        (else invalid_input, hint supplierHotelId).
--     2. A supplier of the company whose source_ref is 'hotel:<hotel id>':
--        returned when active; archived raises supplier_archived.
--     3. Else an active direct hotel supplier with an active link to this
--        hotel and the same name key as the hotel (oldest first).
--     4. Else an active hotel supplier with the hotel's exact name (ignoring
--        case) whose city is empty or the hotel's city.
--     5. Else a new supplier: the hotel's name (or "Name, City" when the name
--        is taken by any supplier of the company; supplier_exists when that
--        is taken too), service hotel, the hotel's city, kind direct,
--        source_ref 'hotel:<hotel id>', unverified, active, no contact and no
--        bank details. Two people at once: the loser of the insert re-runs
--        steps 2 to 4 once and returns what they find.
--     6. Audit supplier.created_from_hotel on a real insert only.
--     Never writes supplier_hotels (purchase_quote_add links the supplier and
--     the hotel after the quote exists, source 'quote', as today). Nothing
--     existing is rewritten. Every lookup is scoped to the company.
--
-- Refusal tokens: invalid_input (22023, hint supplierHotelId),
-- supplier_archived (55000, hint supplierHotelId; new), supplier_exists
-- (23505; existing).
--
-- Rollback (forward-only): leave the helpers (unused under the old app).

begin;
set local lock_timeout = '15s';

create function authz.pu2_hotel_counts(
  p_task uuid, out rooms integer, out nights integer, out extra_beds integer, out no_bed integer
)
language sql stable security definer set search_path = '' as $$
  with x as (
    select coalesce(f.facts, authz.hotel_facts_of_version(v.id)) as facts
    from public.fulfilment_tasks t
    join public.service_items i on i.id = t.service_item_id
    join public.booking_versions v on v.id = authz.task_current_version(t.id)
    left join public.service_item_facts f on f.service_item_id = t.service_item_id and f.booking_version_id = v.id
    where t.id = p_task and i.service_type = 'hotel'
  )
  select authz.sf_int_value(x.facts -> 'rooms'),
         authz.sf_date(x.facts -> 'checkOut') - authz.sf_date(x.facts -> 'checkIn'),
         coalesce(authz.sf_int_value(x.facts -> 'extraBeds'), 0),
         coalesce(authz.sf_int_value(x.facts -> 'childrenWithoutBed'), 0)
  from x
$$;

create function authz.supplier_for_hotel(p_entity uuid, p_hotel uuid) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_hotel public.hotel_catalogue%rowtype;
  v_ref text;
  v_found public.suppliers%rowtype;
  v_name text;
  v_id uuid;
  v_try integer;
begin
  -- 1. An active hotel of the company's hotel list.
  select * into v_hotel from public.hotel_catalogue h
  where h.id = p_hotel and h.legal_entity_id = p_entity and h.status = 'active';
  if v_hotel.id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'supplierHotelId';
  end if;
  v_ref := 'hotel:' || p_hotel::text;

  for v_try in 1 .. 2 loop
    -- 2. The supplier made from this hotel earlier.
    select * into v_found from public.suppliers s
    where s.legal_entity_id = p_entity and s.source_ref = v_ref;
    if v_found.id is not null then
      if v_found.status = 'active' then
        return v_found.id;
      end if;
      raise exception 'supplier_archived' using errcode = '55000', hint = 'supplierHotelId';
    end if;

    -- 3. A supplier that is the hotel itself (direct, sells this hotel, same name key).
    select s.id into v_id from public.suppliers s
    where s.legal_entity_id = p_entity and s.status = 'active' and s.supplier_kind = 'direct'
      and 'hotel' = any (s.service_types)
      and s.name_key = authz.supplier_name_key(v_hotel.name)
      and exists (select 1 from public.supplier_hotels l
                  where l.legal_entity_id = p_entity and l.supplier_id = s.id and l.hotel_id = p_hotel
                    and l.status = 'active')
    order by s.created_at, s.id
    limit 1;
    if v_id is not null then
      return v_id;
    end if;

    -- 4. A hotel supplier with the hotel's exact name, in no city or the hotel's city.
    select s.id into v_id from public.suppliers s
    where s.legal_entity_id = p_entity and s.status = 'active'
      and lower(s.name) = lower(v_hotel.name)
      and 'hotel' = any (s.service_types)
      and (s.city is null or lower(s.city) = lower(v_hotel.city))
    order by s.created_at, s.id
    limit 1;
    if v_id is not null then
      return v_id;
    end if;

    -- Second pass (after losing the insert to someone else): nothing found.
    if v_try = 2 then
      raise exception 'supplier_exists' using errcode = '23505';
    end if;

    -- 5. Create it. The hotel's name; "Name, City" when the name is taken.
    v_name := v_hotel.name;
    if exists (select 1 from public.suppliers s where s.legal_entity_id = p_entity and lower(s.name) = lower(v_name)) then
      v_name := left(v_hotel.name, 198 - char_length(v_hotel.city)) || ', ' || v_hotel.city;
      if exists (select 1 from public.suppliers s where s.legal_entity_id = p_entity and lower(s.name) = lower(v_name)) then
        raise exception 'supplier_exists' using errcode = '23505';
      end if;
    end if;
    begin
      insert into public.suppliers (legal_entity_id, name, service_types, city, supplier_kind, source_ref, created_by, updated_by)
      values (p_entity, v_name, array['hotel'], v_hotel.city, 'direct', v_ref, (select auth.uid()), (select auth.uid()))
      returning id into v_id;
    exception when unique_violation then
      -- Someone else created it at the same moment: look again (steps 2 to 4).
      v_id := null;
      continue;
    end;

    -- 6. Audit the real insert only.
    perform authz.write_audit('supplier.created_from_hotel', p_entity, null, 'supplier', v_id, null,
      jsonb_build_object('hotelId', p_hotel, 'serviceTypes', jsonb_build_array('hotel')));
    return v_id;
  end loop;
  raise exception 'supplier_exists' using errcode = '23505';
end;
$$;

comment on function authz.supplier_for_hotel(uuid, uuid) is
  'PU2: the supplier record for a hotel of the hotel list (reuse by source_ref hotel:<id>, then the direct linked supplier with the same name key, then the exact name in the same city; else a new unverified direct hotel supplier). Called only by purchase_quote_add after it authorized the task holder.';
comment on function authz.pu2_hotel_counts(uuid) is
  'PU2: rooms, nights, extra beds and children without a bed of a hotel task''s current booking facts (the numbers purchase_quote_add multiplies). All null for other tasks.';

revoke all on function authz.pu2_hotel_counts(uuid), authz.supplier_for_hotel(uuid, uuid)
from public, anon, authenticated, service_role;

commit;
