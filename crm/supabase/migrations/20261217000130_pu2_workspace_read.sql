-- TripNavigate CRM - Issues batch 2 (PU2), file 4 of 8: the Purchase task
-- page read carries the per-night split of each rate and the stay counts of
-- a hotel task (item 14).
--
-- Contract: crm-issues-2026-12-12/contract-batch2-purchase.md section 3.4.
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "PU2 (4)"):
--   public.purchase_workspace(uuid): body copied from
--     20261205000690_reconfirmation_proof_pick.sql:19-151 (newest definition).
--     Additive keys only:
--       quotes[]: roomNightPaise, extraBedNightPaise, noBedNightPaise (text
--         paise or null), nightCounts ({rooms, nights, extraBeds,
--         childrenWithoutBed} stored on the quote; null for a whole-stay
--         amount).
--       stayCounts: hotel tasks, {rooms, nights, extraBeds,
--         childrenWithoutBed} from authz.pu2_hotel_counts (the numbers the
--         rate command multiplies, so the form's total and the saved total
--         agree); JSON null for other tasks, for a hotel booking with no
--         room count or dates, and for counts the rate command refuses
--         (rooms below 1, nights outside 1..366). Every key of the object is
--         a whole number.
--     Access is unchanged (authz.can_read_purchase_workspace: Purchase of the
--     company or the Deal's branch Manager). The new keys are supplier-side
--     cost figures, the same class as quotedCostPaise already there; no
--     selling price, margin or customer payment.
--
-- No refusal tokens change.
--
-- Rollback (forward-only): a NEW migration restoring the body of
-- 20261205000690 (the old app ignores the new keys).

begin;
set local lock_timeout = '15s';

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
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id;
  if v_task.id is null or not authz.can_read_purchase_workspace(v_task.id) then
    return null;
  end if;
  v_manager := authz.can_manage_purchase_task(v_task.id);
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

commit;
