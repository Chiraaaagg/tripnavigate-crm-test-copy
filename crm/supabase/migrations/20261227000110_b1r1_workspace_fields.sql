-- TripNavigate CRM - Batch 1 release 1 (B1R1), file 2 of 4: the Purchase task
-- read and the Flight Deal read say when booked or finished work can be moved,
-- and the Purchase read names the approved change a service waits for.
--
-- Contract: batch 1 release 1, section 4.
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "B1R1 (20261227000110)"; additive keys only):
--   public.purchase_workspace(uuid): body copied from
--     20261217000130_pu2_workspace_read.sql:36-190. New keys canMoveFinished
--     (boolean), moveCandidates (array of userId and name) and changeWaiting (an
--     object with refNo, or JSON null).
--   public.flight_workspace(uuid): body copied from
--     20261205000770_removed_flight_visa_work.sql:189-366. New keys
--     canMoveFinished (boolean), moveAssigneeUserId (uuid or JSON null) and
--     moveCandidates (array of userId and name).
--   Access is unchanged. The new keys carry no amount.
--
-- No refusal tokens change.
--
-- Rollback (forward-only): a NEW migration restoring the two bodies from the lines
-- above. The app is rolled back first (it reads missing keys as "off").
-- Apply history: run on no database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- Replaces 20261217000130_pu2_workspace_read.sql:36 (latest body; changed lines marked).
create or replace function public.purchase_workspace(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_uid uuid := (select auth.uid());
  v_manager boolean;
  v_latest public.purchase_cost_versions;
  v_budget bigint;
  v_hotel_id uuid;  -- Accounts phase 2
  v_counts record;  -- PU2 (4)
  v_stay jsonb;     -- PU2 (4)
  v_can_move boolean;  -- B1R1 (20261227000110)
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id;
  if v_task.id is null or not authz.can_read_purchase_workspace(v_task.id) then
    return null;
  end if;
  v_manager := authz.can_manage_purchase_task(v_task.id);
  v_can_move := coalesce(v_manager and v_task.department = 'purchase' and v_task.status = 'supplier_confirmed'
                         and v_task.closed_state is null, false);  -- B1R1 (20261227000110)
  v_latest := authz.purchase_latest_cost(v_task.id);
  v_budget := authz.task_budget(v_task.id);
  -- Accounts phase 2: hotel tasks carry the booking's catalogue hotel (service_item_facts column).
  if v_task.service_purpose = 'hotel' then
    select f.catalogue_hotel_id into v_hotel_id from public.service_item_facts f
    where f.service_item_id = v_task.service_item_id and f.booking_version_id = authz.task_current_version(v_task.id);
    -- PU2 (4): the counts purchase_quote_add multiplies (null when the booking has no room count or dates).
    select * into v_counts from authz.pu2_hotel_counts(v_task.id);
    -- Only counts the rate command accepts (rooms >= 1, nights 1..366); null otherwise.
    if v_counts.rooms >= 1 and v_counts.nights between 1 and 366 then
      v_stay := jsonb_build_object('rooms', v_counts.rooms, 'nights', v_counts.nights,
        'extraBeds', v_counts.extra_beds, 'childrenWithoutBed', v_counts.no_bed);
    end if;
  end if;
  return jsonb_build_object(
    'task', authz.purchase_task_json(v_task.id, true),
    'canWork', authz.can_work_purchase_task(v_task.id) and v_task.status = 'in_progress',
    'canRelease', authz.can_work_purchase_task(v_task.id) and v_task.status = 'in_progress',
    'canReassign', v_manager and v_task.status = 'in_progress',
    'canApproveOverBudget', v_manager and v_task.status = 'in_progress' and v_latest.id is not null
      and v_latest.stage = 'proposed' and (v_budget is null or v_latest.amount_paise > v_budget)
      and not authz.cost_version_approved(v_task.id, v_latest.version_no)
      and v_latest.created_by is distinct from v_uid
      and authz.procurement_gate_issue(v_task.id) is null,
    'assigneeUserId', v_task.assignee_user_id,
    'reassignCandidates', case when v_manager and v_task.status = 'in_progress' then coalesce((
      select jsonb_agg(jsonb_build_object('userId', p.user_id, 'name', p.display_name) order by p.display_name, p.user_id)
      from public.staff_profiles p
      where p.user_id is distinct from v_task.assignee_user_id
        -- Batch 6: candidates of the task's department (same rule as purchase_task_reassign).
        and authz.is_active_department_person(p.user_id, v_task.legal_entity_id, v_task.department)), '[]'::jsonb)
      else '[]'::jsonb end,
    -- B1R1 (20261227000110): booked open Purchase work the branch Manager can move, the people it can
    -- move to, and the approved change this service waits for (its reference only).
    'canMoveFinished', v_can_move,
    'moveCandidates', case when v_can_move then coalesce((
      select jsonb_agg(jsonb_build_object('userId', p.user_id, 'name', p.display_name) order by p.display_name, p.user_id)
      from public.staff_profiles p
      where p.user_id is distinct from v_task.assignee_user_id
        and authz.is_active_department_person(p.user_id, v_task.legal_entity_id, v_task.department)), '[]'::jsonb)
      else '[]'::jsonb end,
    'changeWaiting', (
      select jsonb_build_object('refNo', r.ref_no) from public.booking_change_requests r
      where r.deal_id = v_task.deal_id and r.kind = 'change' and r.status = 'approved' and r.change_version_id is not null
        and v_task.service_item_id = any (authz.cr_changed_item_ids(r.change_version_id))
      order by r.requested_at limit 1),
    'gateIssue', authz.procurement_gate_issue(v_task.id),
    'issues', case when v_task.status = 'in_progress' then to_jsonb(authz.procurement_issues(v_task.id))
                   else '[]'::jsonb end,
    'supplierReference', v_task.supplier_reference,
    'selectedQuoteId', v_task.selected_quote_id,
    'supplierConfirmedByName', (select p.display_name from public.staff_profiles p
                                where p.user_id = v_task.supplier_confirmed_by),
    'quotes', coalesce((
      select jsonb_agg(jsonb_build_object(
        'quoteId', q.id,
        'supplierId', q.supplier_id,
        'supplierName', s.name,
        'supplierVerification', s.verification_status,
        'hotelName', q.hotel_name,
        'roomType', q.room_type,
        'mealPlan', q.meal_plan,
        'quotedCostPaise', q.quoted_cost_paise::text,
        'holdUntil', to_char(q.hold_until, 'YYYY-MM-DD'),
        'cancellationTerms', q.cancellation_terms,
        'status', q.status,
        'createdAt', q.created_at,
        'createdByName', p.display_name,
        -- Purchase build.
        'perRoomNightPaise', q.per_room_night_paise::text,
        'note', q.note,
        -- PU2 (4): the per-night split and the counts it was worked out from (null for a whole-stay amount).
        'roomNightPaise', q.room_night_paise::text,
        'extraBedNightPaise', q.extra_bed_night_paise::text,
        'noBedNightPaise', q.no_bed_night_paise::text,
        'nightCounts', case when q.room_night_paise is null then null
                            else jsonb_build_object('rooms', q.night_rooms, 'nights', q.night_nights,
                                                    'extraBeds', q.night_extra_beds, 'childrenWithoutBed', q.night_no_bed) end)
        order by q.created_at, q.id)
      from public.purchase_quotes q
      join public.suppliers s on s.id = q.supplier_id
      left join public.staff_profiles p on p.user_id = q.created_by
      where q.task_id = v_task.id), '[]'::jsonb),
    'costVersions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'versionNo', c.version_no,
        'quoteId', c.quote_id,
        'stage', c.stage,
        'amountPaise', c.amount_paise::text,
        'dueDate', to_char(c.due_date, 'YYYY-MM-DD'),
        'note', c.note,
        'payableStatus', c.payable_status,
        'createdAt', c.created_at,
        'createdByName', p.display_name,
        'overBudgetApprovedAt', a.approved_at,
        'overBudgetApprovedByName', ap.display_name) order by c.version_no desc)
      from public.purchase_cost_versions c
      left join public.staff_profiles p on p.user_id = c.created_by
      left join public.purchase_cost_approvals a on a.task_id = c.task_id and a.version_no = c.version_no
      left join public.staff_profiles ap on ap.user_id = a.approved_by
      where c.task_id = v_task.id), '[]'::jsonb),
    'evidence', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', e.id,
        'kind', e.kind,
        'fileName', e.file_name,
        'mime', e.mime,
        'sizeBytes', e.size_bytes,
        'status', e.status,
        'createdAt', e.created_at,
        'uploadedByName', p.display_name,
        -- Accounts phase 3 (20261205000690): the reconfirmation a proof was uploaded for (null = any other file).
        'reconfirmationId', e.reconfirmation_id) order by e.created_at, e.id)
      from public.purchase_evidence e
      left join public.staff_profiles p on p.user_id = e.uploaded_by
      where e.task_id = v_task.id and e.status <> 'removed'), '[]'::jsonb),
    -- Purchase build: go-ahead, e-mails (no provider details), trip cancellation, e-mail switch.
    'goAhead', authz.purchase_go_ahead_json(v_task.id),
    'emails', coalesce((
      select jsonb_agg(jsonb_build_object(
        'emailId', m.id,
        'kind', m.kind,
        'supplierId', m.supplier_id,
        'supplierName', s.name,
        'toEmail', m.to_email,
        'ccEmails', to_jsonb(m.cc_emails),
        'subject', m.subject,
        'body', m.body,
        'status', m.status,
        'costVersionNo', m.cost_version_no,
        'sentAt', m.sent_at,
        'sentByName', p.display_name,
        'failed', m.status = 'failed') order by m.sent_at desc, m.id desc)
      from public.purchase_supplier_emails m
      join public.suppliers s on s.id = m.supplier_id
      left join public.staff_profiles p on p.user_id = m.sent_by
      where m.task_id = v_task.id), '[]'::jsonb),
    'cancellation', authz.task_cancellation_json(v_task.id),
    'emailSendingEnabled', authz.supplier_email_sending_enabled())
    -- Accounts phase 2 (20261204000130, 13.4): the booking's catalogue hotel and who sells it.
    || jsonb_build_object(
      'catalogueHotelId', v_hotel_id,
      'catalogueHotelName', (select h.name from public.hotel_catalogue h where h.id = v_hotel_id),
      'hotelSuppliers', case when v_hotel_id is null then '[]'::jsonb
                             else coalesce(authz.hotel_supplier_rows(v_hotel_id), '[]'::jsonb) end,
      -- PU2 (4): hotel tasks: the booking's stay counts; JSON null otherwise or when incomplete.
      'stayCounts', v_stay);
end;
$$;

-- Replaces 20261205000770_removed_flight_visa_work.sql:189 (latest body; changed lines marked).
create or replace function public.flight_workspace(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
  -- Accounts phase 3 (20261205000770): a task closed by a service removal is not open work.
declare
  v_uid uuid := (select auth.uid());
  v_deal public.deals%rowtype;
  v_is_f boolean;
  v_is_m boolean;
  v_assignee uuid;
  v_can_work boolean;
  v_can_correct boolean;
  v_can_reassign boolean;
  v_can_move boolean;  -- B1R1 (20261227000110)
  v_move_from uuid;    -- B1R1 (20261227000110)
  v_first_version uuid;
  v_issues text[];
  v_flights jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null then
    return null;
  end if;
  v_is_f := authz.holds_active_role('flight', v_deal.legal_entity_id);
  v_is_m := authz.is_branch_sales_manager(p_deal_id);
  if not (v_is_f or v_is_m)
     or not exists (select 1 from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t where t.deal_id = p_deal_id and t.department = 'flight') then
    return null;
  end if;
  v_assignee := authz.flight_group_assignee(p_deal_id);
  v_can_work := authz.flight_can_work(p_deal_id);
  v_can_correct := coalesce(v_is_f and v_assignee = v_uid, false) or v_is_m;
  v_can_reassign := v_is_m and not authz.holds_role('flight', v_deal.legal_entity_id)
                    and exists (select 1 from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
                                where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'in_progress');
  -- B1R1 (20261227000110): finished flights with none in progress can be moved by the Manager.
  v_can_move := v_is_m and not authz.holds_role('flight', v_deal.legal_entity_id)
    and not exists (select 1 from public.fulfilment_tasks t
                    where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'in_progress')
    and exists (select 1 from public.fulfilment_tasks t
                where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'completed' and t.closed_state is null);
  if v_can_move then
    select t.assignee_user_id into v_move_from
    from public.fulfilment_tasks t join public.service_items i on i.id = t.service_item_id
    where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'completed' and t.closed_state is null
    order by i.item_no, t.id limit 1;
  end if;
  select authz.task_current_version(t.id) into v_first_version
  from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t join public.service_items i on i.id = t.service_item_id
  where t.deal_id = p_deal_id and t.department = 'flight' order by i.item_no, t.id limit 1;
  v_issues := case when v_can_work then authz.flight_done_issues(p_deal_id) end;

  select coalesce(jsonb_agg(x.j order by x.item_no, x.task_id), '[]'::jsonb) into v_flights
  from (
    select t.id as task_id, i.item_no, jsonb_build_object(
      'taskId', t.id, 'itemNo', i.item_no, 'title', authz.flight_task_title(t.id),
      'status', authz.flight_task_status_json(t.id),
      'entryMode', coalesce(f.facts ->> 'entryMode', 'typed'),
      'screenshotNote', f.facts ->> 'screenshotNote',
      'screenshots', case when (v_is_f and t.assignee_user_id = v_uid) or v_is_m then (
          select coalesce(jsonb_agg(jsonb_build_object('fileId', sf.id, 'fileName', sf.file_name, 'mime', sf.mime,
                   'sizeBytes', sf.size_bytes) order by sf.created_at, sf.id), '[]'::jsonb)
          from public.service_item_files sf
          where sf.service_item_id = t.service_item_id and sf.booking_version_id = dv.vid and sf.status = 'stored')
        else '[]'::jsonb end,
      'basisVersionNo', bv.version_no,
      'currentVersionNo', cv.version_no,
      'stateRowVersion', s.row_version,
      'bookingChanged', authz.flight_booking_diff(t.id),
      'booked', jsonb_build_object(
        'legs', authz.flight_facts_legs(f.facts), 'cabin', f.facts ->> 'cabin', 'preferredTime', f.facts ->> 'preferredTime',
        'notes', f.facts ->> 'notes', 'preferences', f.facts ->> 'preferences', 'assistance', f.facts ->> 'assistance',
        'tripType', f.facts ->> 'tripType',
        'isReturn', case when jsonb_typeof(f.facts -> 'isReturn') = 'boolean' then (f.facts ->> 'isReturn')::boolean end),
      'travellers', authz.flight_travellers_json(t.id, dv.vid,
                      coalesce(v_is_f and t.assignee_user_id = v_uid and t.status = 'in_progress' and cv.trip_scope = 'international', false)),
      'unnamedCount', authz.flight_unnamed_count(t.id),
      -- 20261201000140: the Sales fare estimate of this flight (Details "Sales fare breakup").
      -- 20261201000160: the Sales estimate is selling-side for Purchase holders: never to anyone holding Purchase.
      'salesFare', case when not authz.holds_role('purchase', v_deal.legal_entity_id)
                        then authz.flight_sales_fare_json(t.id, dv.vid) end,
      'sectors', (select coalesce(jsonb_agg(authz.flight_sector_json(x.id,
                     coalesce(v_can_work and t.status = 'in_progress' and t.assignee_user_id = v_uid
                       and s.basis_version_id = authz.task_current_version(t.id), false),
                     v_can_correct, v_assignee)
                     order by x.depart_date, x.depart_time nulls last, x.created_at, x.id), '[]'::jsonb)
                  from public.flight_sectors x where x.task_id = t.id),
      'changes', (select coalesce(jsonb_agg(authz.flight_change_json(c.id, coalesce(v_can_work and t.assignee_user_id = v_uid, false), v_assignee)
                     order by c.change_no), '[]'::jsonb)
                  from public.flight_changes c where c.task_id = t.id)) as j
    from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
    join public.service_items i on i.id = t.service_item_id
    left join public.flight_task_state s on s.task_id = t.id
    cross join lateral (select authz.flight_display_version(t.id) as vid) dv
    left join public.service_item_facts f on f.service_item_id = t.service_item_id and f.booking_version_id = dv.vid
    left join public.booking_versions bv on bv.id = s.basis_version_id
    join public.booking_versions cv on cv.id = authz.task_current_version(t.id)
    where t.deal_id = p_deal_id and t.department = 'flight'
  ) x;

  return jsonb_build_object(
    'dealId', v_deal.id, 'dealReference', v_deal.reference,
    'branchName', (select b.name from public.branches b where b.id = v_deal.branch_id),
    'dealKind', authz.flight_deal_kind(p_deal_id),
    'tripScope', (select v.trip_scope from public.booking_versions v where v.id = v_first_version),
    'assignee', jsonb_build_object('name', authz.flight_staff_name(v_assignee), 'isYou', v_assignee is not distinct from v_uid
                                   and v_assignee is not null),
    'canWork', v_can_work,
    'canTake', v_is_f
               and exists (select 1 from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
                           where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'not_started')
               and not exists (select 1 from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
                               where t.deal_id = p_deal_id and t.department = 'flight' and t.status in ('in_progress', 'completed')
                                 and t.assignee_user_id is distinct from v_uid),
    'canReassign', v_can_reassign,
    -- 20261201000140: the current Flight person, for the Manager's reassign form only.
    'assigneeUserId', case when v_can_reassign then v_assignee end,
    'reassignCandidates', case when v_can_reassign then (
        select coalesce(jsonb_agg(jsonb_build_object('userId', p.user_id, 'name', p.display_name) order by p.display_name, p.user_id),
                        '[]'::jsonb)
        from public.staff_profiles p
        where p.user_id is distinct from v_assignee
          and authz.is_active_department_person(p.user_id, v_deal.legal_entity_id, 'flight'))
      else '[]'::jsonb end,
    -- B1R1 (20261227000110): the finished-flights move, for the Manager's form only.
    'canMoveFinished', v_can_move,
    'moveAssigneeUserId', case when v_can_move then v_move_from end,
    'moveCandidates', case when v_can_move then (
        select coalesce(jsonb_agg(jsonb_build_object('userId', p.user_id, 'name', p.display_name) order by p.display_name, p.user_id),
                        '[]'::jsonb)
        from public.staff_profiles p
        where p.user_id is distinct from v_move_from
          and authz.is_active_department_person(p.user_id, v_deal.legal_entity_id, 'flight'))
      else '[]'::jsonb end,
    'status', authz.flight_group_status_json(p_deal_id),
    'progress', authz.flight_progress_json(p_deal_id),
    'doneIssues', to_jsonb(v_issues),
    'canComplete', v_can_work and cardinality(v_issues) = 0,
    'completedAt', (select max(t.completed_at) from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
                    where t.deal_id = p_deal_id and t.department = 'flight'
                      and not exists (select 1 from (select x.* from public.fulfilment_tasks x where x.closed_state is null) o
                                      where o.deal_id = p_deal_id and o.department = 'flight' and o.status <> 'completed')),
    'completedByName', (select authz.flight_staff_name(t.completed_by) from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
                        where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'completed'
                          and not exists (select 1 from (select x.* from public.fulfilment_tasks x where x.closed_state is null) o
                                          where o.deal_id = p_deal_id and o.department = 'flight' and o.status <> 'completed')
                        order by t.completed_at desc limit 1),
    'flights', v_flights,
    'ticketsByPnr', (
      with cur as (
        select distinct on (r.sector_id, r.traveller_seq) r.*
        from public.flight_ticket_revisions r where r.deal_id = p_deal_id
        order by r.sector_id, r.traveller_seq, r.revision_no desc
      ), x as (
        select cur.*, s.depart_date, s.depart_time, s.flight_no, s.from_place, s.to_place,
               (s.status = 'active' and exists (select 1 from public.flight_sector_passengers p
                                                where p.sector_id = cur.sector_id and p.traveller_seq = cur.traveller_seq
                                                  and p.ended_at is null)) as active,
               (select r1.created_at from public.flight_ticket_revisions r1
                where r1.sector_id = cur.sector_id and r1.traveller_seq = cur.traveller_seq and r1.revision_no = 1) as first_at
        from cur join public.flight_sectors s on s.id = cur.sector_id
      ), grp as (
        -- One group per Airline PNR (active / no longer active); CRS type and
        -- CRS PNR of its first confirmed ticket.
        select x.airline_pnr, x.active,
               (array_agg(x.crs_type order by x.first_at, x.sector_id, x.traveller_seq))[1] as crs_type,
               (array_agg(x.crs_pnr order by x.first_at, x.sector_id, x.traveller_seq))[1] as crs_pnr,
               min(x.first_at) as confirmed_at, min(x.depart_date) as first_date,
               jsonb_agg(distinct jsonb_build_object('sectorId', x.sector_id, 'departDate', to_char(x.depart_date, 'YYYY-MM-DD'),
                 'departTime', x.depart_time, 'flightNo', x.flight_no, 'from', x.from_place, 'to', x.to_place)) as sectors
        from x group by x.airline_pnr, x.active
      )
      select coalesce(jsonb_agg(jsonb_build_object(
          'airlinePnr', g.airline_pnr, 'crsType', g.crs_type, 'crsPnr', g.crs_pnr, 'active', g.active,
          'sectors', (select jsonb_agg(e order by e ->> 'departDate', e ->> 'departTime' nulls last, e ->> 'sectorId')
                      from jsonb_array_elements(g.sectors) e),
          'confirmedAt', g.confirmed_at,
          'travellers', (select jsonb_agg(jsonb_build_object('seq', tr.traveller_seq, 'name', tr.name, 'type', tr.type,
                            'ticketNumbers', tr.numbers) order by tr.traveller_seq)
                         from (select y.traveller_seq,
                                      (array_agg(y.traveller_name order by y.created_at desc))[1] as name,
                                      (array_agg(y.traveller_type order by y.created_at desc))[1] as type,
                                      to_jsonb(array(select distinct on (z.ticket_number) z.ticket_number from x z
                                                     where z.airline_pnr = g.airline_pnr and z.active = g.active
                                                       and z.traveller_seq = y.traveller_seq
                                                     order by z.ticket_number)) as numbers
                               from x y
                               where y.airline_pnr = g.airline_pnr and y.active = g.active
                               group by y.traveller_seq) tr))
          order by g.active desc, g.first_date, g.airline_pnr), '[]'::jsonb)
      from grp g),
    'eTickets', (select coalesce(jsonb_agg(jsonb_build_object('evidenceId', e.id, 'taskId', e.task_id, 'fileName', e.file_name,
                    'mime', e.mime, 'sizeBytes', e.size_bytes, 'storedAt', e.stored_at,
                    'uploadedByName', case when e.uploaded_by = v_assignee then authz.flight_staff_name(e.uploaded_by) end)
                    order by e.stored_at, e.id), '[]'::jsonb)
                 from public.department_evidence e join (select x.* from public.fulfilment_tasks x where x.closed_state is null) t on t.id = e.task_id
                 where t.deal_id = p_deal_id and t.department = 'flight' and e.kind = 'e_ticket' and e.status = 'stored'),
    'canUploadETicket', v_can_work);
end;
$$;

commit;
