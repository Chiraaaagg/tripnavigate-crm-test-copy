-- TripNavigate CRM - Issues batch 2 (PU2), file 3 of 8: the rate command takes
-- per-night rates and a hotel of the hotel list as the supplier; suppliers of
-- any Purchase service type are accepted (items 13b, 14, 16; owner Q5).
--
-- Contract: crm-issues-2026-12-12/contract-batch2-purchase.md section 3.3.
--
-- Replaced (same signatures, attributes and grants; changed lines marked
-- "PU2 (3)"):
--   public.purchase_quote_add(uuid, uuid, jsonb): body copied from
--     20261205000520_rate_contract_quote.sql:155-303 (newest definition; not
--     re-created by 20261206000200 or later).
--     1. Allowlist + supplierHotelId, roomNightPaise, extraBedNightPaise,
--        noBedNightPaise. Exactly one of supplierId and supplierHotelId is a
--        uuid string (the other absent or JSON null), else invalid_input
--        hint supplierId.
--     2. supplierHotelId (hotel tasks only, else invalid_input hint
--        supplierHotelId): the supplier is authz.supplier_for_hotel (found or
--        created; runs after lock_workable_task authorized the task holder).
--        The hotel is also the offered catalogue hotel unless
--        catalogueHotelId names another one.
--     3. Supplier rule: active, of the company, not flight-only. The old rule
--        "offers the task's service type" is removed.
--     4. Per-night path (roomNightPaise set; hotel tasks only): total =
--        (room x rooms + extra bed x extra beds + no bed x children without
--        bed) x nights, counts from authz.pu2_hotel_counts. stay_incomplete
--        when rooms or nights are missing; extra bed / no bed rate required
--        when its count is above 0; total above 999999999999 paise refused;
--        quotedCostPaise, when sent, must equal the total (total_changed).
--        per_room_night_paise is filled with the room rate so existing
--        readers keep working. Lump path (roomNightPaise absent) unchanged:
--        quotedCostPaise required, extra bed / no bed rates refused.
--     5. Insert stores the split and the counts (all null on the lump path).
--     6. Audit details + perNight, supplierFromHotel (never an amount).
--     7. Reply + supplierId, quotedCostPaise (additive).
--     Idempotency by (task_id, request_id), the contract comparison, the hotel
--     link and the supplier_changes row stay as they were.
--   public.purchase_email_record(uuid, text, uuid, text, text[], text, text, uuid):
--     body copied from 20261130000110_purchase_workflow_commands.sql:269-320
--     (only definition). One changed condition: the supplier must not be
--     flight-only (was: must offer the task's service type).
--
-- Refusal tokens of purchase_quote_add after this file: not_authorized
-- (42501), service_removed, already_confirmed, stay_incomplete (new),
-- supplier_archived (new) (55000), invalid_input (22023, hints supplierId,
-- supplierHotelId, catalogueHotelId, roomNightPaise, extraBedNightPaise,
-- noBedNightPaise, roomTypeId, mealPlanCode, contractDeviationReason),
-- supplier_exists (23505), total_changed (PT409, new), plus whatever
-- authz.lock_workable_task raises.
--
-- Rollback (forward-only): a NEW migration restoring both bodies named above.
-- Quotes saved per night meanwhile keep their total and split.

begin;
set local lock_timeout = '15s';

create or replace function public.purchase_quote_add(p_task_id uuid, p_request_id uuid, p_fields jsonb) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_existing uuid;
  v_supplier public.suppliers%rowtype;
  v_cost bigint;
  v_per_night bigint;
  v_id uuid;
  v_hotel uuid;          -- Accounts phase 2 (20261204000110)
  v_link uuid;
  -- Accounts phase 3 (20261205000520)
  v_rt public.hotel_room_types%rowtype;
  v_meal text;
  v_stay record;
  v_price jsonb;
  v_state text := 'none';
  v_contract uuid;
  v_total bigint;
  v_reason text;
  -- PU2 (3): supplier from a hotel, per-night rates.
  v_sid_given boolean;
  v_hid_given boolean;
  v_from_hotel boolean := false;
  v_hotel_pick uuid;
  v_hotel_supplier uuid;
  v_room bigint;
  v_extra bigint;
  v_nobed bigint;
  v_rooms integer;
  v_nights integer;
  v_extra_beds integer;
  v_no_bed integer;
  v_night_total numeric;
  v_sent bigint;
begin
  v_task := authz.lock_workable_task(p_task_id);
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  select q.id into v_existing from public.purchase_quotes q where q.task_id = v_task.id and q.request_id = p_request_id;
  if v_existing is not null then
    return jsonb_build_object('quoteId', v_existing, 'created', false);
  end if;
  -- Purchase build: perRoomNightPaise and note are accepted. Accounts phase 2: catalogueHotelId.
  -- Accounts phase 3 (20261205000520): roomTypeId, mealPlanCode, contractDeviationReason.
  -- PU2 (3): supplierHotelId, roomNightPaise, extraBedNightPaise, noBedNightPaise.
  if p_fields is null or jsonb_typeof(p_fields) <> 'object'
     or (p_fields - array['supplierId', 'hotelName', 'roomType', 'mealPlan', 'quotedCostPaise', 'holdUntil',
                          'cancellationTerms', 'perRoomNightPaise', 'note', 'catalogueHotelId',
                          'roomTypeId', 'mealPlanCode', 'contractDeviationReason',
                          'supplierHotelId', 'roomNightPaise', 'extraBedNightPaise', 'noBedNightPaise']) <> '{}'::jsonb then  -- PU2 (3)
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- PU2 (3): exactly one of supplierId and supplierHotelId is a uuid string; the other is absent or JSON null.
  v_sid_given := p_fields ? 'supplierId' and jsonb_typeof(p_fields -> 'supplierId') <> 'null';
  v_hid_given := p_fields ? 'supplierHotelId' and jsonb_typeof(p_fields -> 'supplierHotelId') <> 'null';
  if v_sid_given = v_hid_given
     or (v_sid_given and (jsonb_typeof(p_fields -> 'supplierId') <> 'string'
                          or (p_fields ->> 'supplierId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'))
     or (v_hid_given and (jsonb_typeof(p_fields -> 'supplierHotelId') <> 'string'
                          or (p_fields ->> 'supplierHotelId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$')) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'supplierId';
  end if;
  if v_hid_given then
    -- PU2 (3): a hotel of the hotel list; its supplier record is found or created (hotel tasks only).
    if v_task.service_purpose <> 'hotel' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'supplierHotelId';
    end if;
    v_hotel_pick := (p_fields ->> 'supplierHotelId')::uuid;
    -- Called once, outside the query (volatile: it may insert the supplier).
    v_hotel_supplier := authz.supplier_for_hotel(v_task.legal_entity_id, v_hotel_pick);
    select * into v_supplier from public.suppliers s
    where s.id = v_hotel_supplier and s.legal_entity_id = v_task.legal_entity_id;
    v_from_hotel := true;
  else
    select * into v_supplier from public.suppliers s
    where s.id = (p_fields ->> 'supplierId')::uuid and s.legal_entity_id = v_task.legal_entity_id;
  end if;
  -- PU2 (3): every active supplier of the company that is not flight-only (owner Q5; was: offers the task's service type).
  if v_supplier.id is null or v_supplier.status <> 'active' or v_supplier.service_types <@ array['flight'] then
    raise exception 'invalid_input' using errcode = '22023', hint = 'supplierId';
  end if;
  -- PU2 (3): per-night rates (the hint names the field on a malformed amount).
  begin
    v_room := authz.booking_fact_paise(p_fields, 'roomNightPaise');
  exception when invalid_parameter_value then
    raise exception 'invalid_input' using errcode = '22023', hint = 'roomNightPaise';
  end;
  begin
    v_extra := authz.booking_fact_paise(p_fields, 'extraBedNightPaise');
  exception when invalid_parameter_value then
    raise exception 'invalid_input' using errcode = '22023', hint = 'extraBedNightPaise';
  end;
  begin
    v_nobed := authz.booking_fact_paise(p_fields, 'noBedNightPaise');
  exception when invalid_parameter_value then
    raise exception 'invalid_input' using errcode = '22023', hint = 'noBedNightPaise';
  end;
  if v_room is null then
    -- PU2 (3): the whole-stay path (every older client): no extra bed or no-bed rate without a room rate.
    if v_extra is not null or v_nobed is not null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'roomNightPaise';
    end if;
    v_cost := authz.booking_fact_paise(p_fields, 'quotedCostPaise');
    if v_cost is null or v_cost <= 0 then
      raise exception 'invalid_input' using errcode = '22023';
    end if;
    v_per_night := authz.booking_fact_paise(p_fields, 'perRoomNightPaise');
    if v_per_night is not null and (v_per_night <= 0 or v_task.service_purpose <> 'hotel') then
      raise exception 'invalid_input' using errcode = '22023';
    end if;
  else
    -- PU2 (3): the per-night path: the total is worked out from the booking's counts.
    if v_task.service_purpose <> 'hotel' or v_room <= 0 then
      raise exception 'invalid_input' using errcode = '22023', hint = 'roomNightPaise';
    end if;
    select c.rooms, c.nights, c.extra_beds, c.no_bed into v_rooms, v_nights, v_extra_beds, v_no_bed
    from authz.pu2_hotel_counts(v_task.id) c;
    if v_rooms is null or v_rooms < 1 or v_nights is null or v_nights < 1 or v_nights > 366 then
      raise exception 'stay_incomplete' using errcode = '55000';
    end if;
    if v_extra_beds > 0 and v_extra is null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'extraBedNightPaise';
    end if;
    if v_no_bed > 0 and v_nobed is null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'noBedNightPaise';
    end if;
    v_night_total := (v_room::numeric * v_rooms + coalesce(v_extra, 0)::numeric * v_extra_beds
                      + coalesce(v_nobed, 0)::numeric * v_no_bed) * v_nights;
    if v_night_total > 999999999999 then
      raise exception 'invalid_input' using errcode = '22023', hint = 'roomNightPaise';
    end if;
    v_cost := v_night_total::bigint;
    v_sent := authz.booking_fact_paise(p_fields, 'quotedCostPaise');
    if v_sent is not null and v_sent <> v_cost then
      raise exception 'total_changed' using errcode = 'PT409';
    end if;
    v_per_night := v_room;
  end if;
  -- Accounts phase 2: an active catalogue hotel of the entity, hotel tasks only.
  if p_fields ? 'catalogueHotelId' and jsonb_typeof(p_fields -> 'catalogueHotelId') <> 'null' then
    if jsonb_typeof(p_fields -> 'catalogueHotelId') <> 'string'
       or (p_fields ->> 'catalogueHotelId') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or v_task.service_purpose <> 'hotel'
       or not exists (select 1 from public.hotel_catalogue h
                      where h.id = (p_fields ->> 'catalogueHotelId')::uuid
                        and h.legal_entity_id = v_task.legal_entity_id and h.status = 'active') then
      raise exception 'invalid_input' using errcode = '22023', hint = 'catalogueHotelId';
    end if;
    v_hotel := (p_fields ->> 'catalogueHotelId')::uuid;
  end if;
  -- PU2 (3): the picked hotel is the offered hotel unless catalogueHotelId names another one (validated by supplier_for_hotel).
  if v_from_hotel and v_hotel is null then
    v_hotel := v_hotel_pick;
  end if;

  -- Accounts phase 3 (20261205000520): the pick-lists and the contract
  -- comparison (E9), only while rate contracts are switched on.
  if authz.rate_contracts_enabled() then
    if p_fields ? 'roomTypeId' and jsonb_typeof(p_fields -> 'roomTypeId') <> 'null' then
      select * into v_rt from public.hotel_room_types t
      where t.id = authz.rc_uuid(p_fields -> 'roomTypeId') and t.hotel_id = v_hotel and t.status = 'active';
      if v_rt.id is null or v_task.service_purpose <> 'hotel' then
        raise exception 'invalid_input' using errcode = '22023', hint = 'roomTypeId';
      end if;
    end if;
    if p_fields ? 'mealPlanCode' and jsonb_typeof(p_fields -> 'mealPlanCode') <> 'null' then
      v_meal := case when jsonb_typeof(p_fields -> 'mealPlanCode') = 'string'
                      and (p_fields ->> 'mealPlanCode') in ('EP', 'CP', 'MAP', 'AP', 'AI') then p_fields ->> 'mealPlanCode' end;
      if v_meal is null or v_task.service_purpose <> 'hotel' then
        raise exception 'invalid_input' using errcode = '22023', hint = 'mealPlanCode';
      end if;
    end if;
    if v_rt.id is not null and v_meal is not null then
      select * into v_stay from authz.rc_task_stay(v_task.id);
      if v_stay.check_in is not null and v_stay.check_out is not null then
        v_price := authz.rate_contract_price(v_task.legal_entity_id, v_supplier.id, v_hotel, v_rt.id, v_meal,
          v_stay.check_in, v_stay.check_out, coalesce(v_stay.rooms, 1));
        if v_price ->> 'state' = 'ok' then
          v_total := (v_price ->> 'totalPaise')::bigint;
          v_contract := (v_price -> 'contractIds' ->> 0)::uuid;
          v_state := case when v_cost = v_total then 'matches' else 'differs' end;
        elsif v_price ->> 'state' = 'ended' then
          v_state := 'ended';
        end if;
      end if;
    end if;
    if v_state = 'differs' then
      v_reason := authz.rc_text_field(p_fields, 'contractDeviationReason', 300, false);
      if v_reason is null or char_length(v_reason) < 10 then
        raise exception 'invalid_input' using errcode = '22023', hint = 'contractDeviationReason';
      end if;
    end if;
  end if;

  begin
    insert into public.purchase_quotes (task_id, legal_entity_id, supplier_id, request_id, hotel_name, room_type,
      meal_plan, quoted_cost_paise, hold_until, cancellation_terms, per_room_night_paise, note, catalogue_hotel_id, created_by,
      -- Accounts phase 3 (20261205000520)
      room_type_id, meal_plan_code, rate_contract_id, contract_total_paise, contract_state, contract_deviation_reason,
      -- PU2 (3): the per-night split and the counts it was worked out from (all null on the whole-stay path).
      room_night_paise, extra_bed_night_paise, no_bed_night_paise, night_rooms, night_nights, night_extra_beds, night_no_bed)
    values (v_task.id, v_task.legal_entity_id, v_supplier.id, p_request_id,
      authz.booking_fact_text(p_fields, 'hotelName', 200, false),
      -- Accounts phase 3: free text defaults to the pick-list words.
      coalesce(authz.booking_fact_text(p_fields, 'roomType', 120, false), v_rt.name),
      coalesce(authz.booking_fact_text(p_fields, 'mealPlan', 60, false), authz.rc_meal_label(v_meal)),
      v_cost,
      authz.booking_fact_date(p_fields, 'holdUntil'),
      authz.booking_fact_text(p_fields, 'cancellationTerms', 2000, true),
      v_per_night,
      authz.booking_fact_text(p_fields, 'note', 300, true),
      v_hotel,
      (select auth.uid()),
      v_rt.id, v_meal, v_contract, v_total, v_state, v_reason,
      -- PU2 (3)
      v_room, v_extra, v_nobed, v_rooms, v_nights, v_extra_beds, v_no_bed)
    returning id into v_id;
  exception when check_violation or not_null_violation then
    raise exception 'invalid_input' using errcode = '22023';
  end;

  -- Accounts phase 2: the supplier sells this hotel (first quote wins; nothing when already linked).
  if v_hotel is not null and 'hotel' = any (v_supplier.service_types) then
    insert into public.supplier_hotels (legal_entity_id, supplier_id, hotel_id, source, first_quote_id, created_by)
    values (v_task.legal_entity_id, v_supplier.id, v_hotel, 'quote', v_id, (select auth.uid()))
    on conflict (supplier_id, hotel_id) where status = 'active' do nothing
    returning id into v_link;
    if v_link is not null then
      insert into public.supplier_changes (legal_entity_id, supplier_id, changed_by, source, field, old_value, new_value)
      values (v_task.legal_entity_id, v_supplier.id, (select auth.uid()), 'hotel_link', 'hotel:' || v_hotel, null,
        left('linked (quote): ' || (select h.name || ', ' || h.city from public.hotel_catalogue h where h.id = v_hotel), 1000));
    end if;
  end if;

  perform authz.write_audit('purchase.quote_added', v_task.legal_entity_id, v_task.branch_id,
    'fulfilment_task', v_task.id, null, jsonb_build_object('quoteId', v_id, 'supplierId', v_supplier.id,
      -- Accounts phase 3 (20261205000520): the comparison state only (never an amount).
      'contractState', v_state,
      -- PU2 (3): how the rate was typed and whether the supplier came from a hotel (never an amount).
      'perNight', v_room is not null, 'supplierFromHotel', coalesce(v_from_hotel, false)));
  return jsonb_build_object('quoteId', v_id, 'created', true,
    -- Accounts phase 3 (20261205000520): additive keys.
    'contractState', v_state, 'contractTotalPaise', v_total::text,
    -- PU2 (3): additive keys.
    'supplierId', v_supplier.id, 'quotedCostPaise', v_cost::text);
end;
$$;

-- Records a rate request to a supplier of the task's service type. Switch
-- off: status marked_sent (the person sent it from their own e-mail app).
-- Switch on: status queued; the server then calls the provider and records
-- the result with purchase_email_mark_result. Allowed before the go-ahead.
-- PU2 (3): any active supplier of the company that is not flight-only.
create or replace function public.purchase_email_record(
  p_task_id uuid, p_kind text, p_supplier_id uuid, p_to text, p_cc text[], p_subject text, p_body text,
  p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_existing public.purchase_supplier_emails%rowtype;
  v_supplier public.suppliers%rowtype;
  v_mail jsonb;
  v_status text;
  v_id uuid;
begin
  v_task := authz.lock_workable_task(p_task_id);
  if p_request_id is null or p_kind is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  select * into v_existing from public.purchase_supplier_emails e
  where e.legal_entity_id = v_task.legal_entity_id and e.request_id = p_request_id;
  if v_existing.id is not null then
    if v_existing.task_id = v_task.id and v_existing.kind = p_kind and v_existing.supplier_id = p_supplier_id
       and v_existing.sent_by = (select auth.uid()) then
      return jsonb_build_object('emailId', v_existing.id, 'status', v_existing.status, 'outcome', 'existing');
    end if;
    raise exception 'duplicate_request' using errcode = '23505';
  end if;
  -- Booking requests go through purchase_booking_request_send (go-ahead).
  if p_kind <> 'rate_request' or p_supplier_id is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  select * into v_supplier from public.suppliers s
  where s.id = p_supplier_id and s.legal_entity_id = v_task.legal_entity_id;
  if v_supplier.id is null or v_supplier.status <> 'active' or v_supplier.service_types <@ array['flight'] then  -- PU2 (3)
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  v_mail := authz.supplier_email_normalize(p_to, p_cc, p_subject, p_body);
  v_status := case when authz.supplier_email_sending_enabled() then 'queued' else 'marked_sent' end;

  insert into public.purchase_supplier_emails (legal_entity_id, task_id, deal_id, kind, supplier_id, to_email,
    cc_emails, subject, body, status, sent_by, request_id)
  values (v_task.legal_entity_id, v_task.id, v_task.deal_id, 'rate_request', v_supplier.id, v_mail ->> 'to',
    array(select jsonb_array_elements_text(v_mail -> 'cc')), v_mail ->> 'subject', v_mail ->> 'body', v_status,
    (select auth.uid()), p_request_id)
  returning id into v_id;

  perform authz.write_audit('purchase.rate_request_recorded', v_task.legal_entity_id, v_task.branch_id,
    'fulfilment_task', v_task.id, null,
    jsonb_build_object('emailId', v_id, 'supplierId', v_supplier.id, 'status', v_status));
  return jsonb_build_object('emailId', v_id, 'status', v_status, 'outcome', 'created');
end;
$$;

commit;
