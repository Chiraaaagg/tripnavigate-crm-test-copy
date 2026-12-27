-- TripNavigate CRM - issues batch 2 (PU2): task History kinds of the pre-tour
-- checks (item 21). Contract: contract-batch2-purchase.md section 3.8.
--
-- Replaced body:
--   public.department_task_history(p_task_id uuid), copied from its newest
--   definition 20261214000320_dc_payments_made_reads.sql:267. Same signature,
--   attributes and execute privileges (create or replace). The only change is
--   two rows in the kinds list, marked "PU2 (8)":
--     purchase.pretour_reconfirmed   -> pretour_reconfirmed
--     purchase.pretour_driver_saved  -> pretour_driver_saved
--   on every department (the actions exist only on Purchase tasks). No note,
--   no hotel contact name and no driver value is returned: the audit rows of
--   20261217000210 carry none, and the note column stays limited to the kinds
--   listed before.
--
-- Refusal tokens: unchanged (not_authorized 42501 when the session is not
-- valid; null when the caller may not read the task's history).
--
-- Rollback (forward-only): a NEW migration restoring the body of
-- 20261214000320_dc_payments_made_reads.sql:267. Batch 3 (payments) may also
-- re-create this function; whichever batch ships second copies from the first.

begin;
set local lock_timeout = '15s';

create or replace function public.department_task_history(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_uid uuid := (select auth.uid());
  v_events jsonb;
  v_n integer;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_task_id is null or not authz.can_read_task_history(p_task_id) then
    return null;
  end if;
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id;

  with targets (target_type, target_id) as (
    select 'fulfilment_task', p_task_id
    union all select 'purchase_evidence', e.id from public.purchase_evidence e where e.task_id = p_task_id
    union all select 'department_evidence', e.id from public.department_evidence e where e.task_id = p_task_id
    union all select 'department_cost_entry', c.id from public.department_cost_entries c where c.task_id = p_task_id
    union all select 'visa_application', a.id from public.visa_applications a where a.task_id = p_task_id
  ), kinds (action, kind) as (
    values ('fulfilment.task_created', 'created'), ('fulfilment.task_claimed', 'taken'),
           ('fulfilment.task_released', 'released'), ('fulfilment.task_reassigned', 'reassigned'),
           ('fulfilment.task_completed', 'completed'),
           ('purchase.quote_added', 'offer_added'), ('purchase.quote_withdrawn', 'offer_withdrawn'),
           ('purchase.cost_proposed', 'cost_recorded'), ('purchase.cost_over_budget_approved', 'over_budget_approved'),
           ('purchase.supplier_confirmed', 'supplier_confirmed'),
           ('purchase.evidence_stored', 'file_added'), ('purchase.evidence_removed', 'file_removed'),
           ('department.evidence_stored', 'file_added'), ('department.evidence_removed', 'file_removed'),
           ('department.cost_saved', 'cost_recorded'), ('department.cost_submitted', 'sent_to_accounts'),
           ('finance.expense_record_accepted', 'accounts_accepted'),
           ('finance.expense_record_returned', 'accounts_returned'),
           ('visa.application_updated', 'applicant_updated'),
           ('visa.application_state_changed', 'applicant_stage'),
           ('visa.application_withdrawn_by_revision', 'applicant_withdrawn'),
           -- Purchase build (20261130000120).
           ('purchase.rate_request_recorded', 'rate_request_sent'),
           ('purchase.booking_request_recorded', 'booking_request_sent'),
           ('purchase.supplier_email_sent', 'email_sent'),
           ('purchase.supplier_email_failed', 'email_failed'),
           ('purchase.go_ahead_requested', 'go_ahead_requested'),
           ('purchase.go_ahead_approved', 'go_ahead_approved'),
           ('purchase.go_ahead_returned', 'go_ahead_returned'),
           ('purchase.cancellation_charge_set', 'cancellation_charge_saved'),
           -- DC (20261214000320, review 1 finding R1-06): payments made to suppliers and their
           -- cancellation, on every department. The audit rows carry no amount; the
           -- cancellation shows its reason as the note.
           ('supplier.payment_made_recorded', 'payment_made_recorded'),
           ('supplier.payment_made_voided', 'payment_made_cancelled'),
           -- PU2 (8): pre-tour checks on Purchase tasks (20261217000210). The audit rows carry
           -- no hotel contact, note or driver value; History shows the title only.
           ('purchase.pretour_reconfirmed', 'pretour_reconfirmed'),            -- PU2 (8)
           ('purchase.pretour_driver_saved', 'pretour_driver_saved')           -- PU2 (8)
  ), flight_kinds (action, kind) as (
    -- Flight build (20261201000120), flight tasks only.
    values ('flight.booking_change_applied', 'booking_change_applied'),
           ('flight.screenshot_sectors_saved', 'sectors_entered'),
           ('flight.sector_details_filled', 'sector_details_filled'),
           ('flight.change_submitted', 'change_submitted'), ('flight.change_approved', 'change_approved'),
           ('flight.change_rejected', 'change_rejected'), ('flight.change_withdrawn', 'change_withdrawn'),
           ('flight.tickets_confirmed', 'tickets_confirmed'), ('flight.ticket_corrected', 'ticket_corrected'),
           ('flight.fare_approval_requested', 'fare_approval_requested'),
           ('flight.fare_approval_approved', 'fare_approval_approved'),
           ('flight.fare_approval_returned', 'fare_approval_returned'),
           ('flight.fare_approval_withdrawn', 'fare_approval_withdrawn'),
           ('flight.direct_payment_recorded', 'direct_payment_recorded'),
           ('flight.payment_requested', 'payment_requested'), ('flight.payment_resubmitted', 'payment_resubmitted'),
           ('flight.payment_cancelled', 'payment_cancelled'),
           ('finance.supplier_payment_approved', 'payment_approved'),
           ('finance.supplier_payment_returned', 'payment_returned'),
           ('finance.supplier_payment_recorded', 'payment_recorded'),
           ('finance.supplier_payment_verified', 'payment_verified')
  ), visa_kinds (action, kind) as (
    -- Visa build (20261202000120), visa tasks only. booking.traveller_identity_saved is not shown.
    values ('visa.application_row_saved', 'applicant_row_saved'),
           ('visa.document_added', 'document_added'), ('visa.document_removed', 'document_removed'),
           ('visa.application_applied', 'applied'), ('visa.application_approved', 'approved'),
           ('visa.application_rejected', 'rejected'), ('visa.application_withdrawn', 'withdrawn'),
           ('visa.evisa_sent', 'evisa_sent'), ('visa.handover_set', 'handover_set'),
           ('visa.handover_delivered', 'delivered'), ('visa.application_closed', 'applicant_closed'),
           ('visa.application_reapplied', 'reapplied'), ('visa.traveller_change_confirmed', 'traveller_confirmed'),
           ('visa.fee_sent', 'fee_sent'), ('visa.booking_synced', 'booking_synced'),
           ('visa.application_relinked', 'applicant_back')
  ), all_kinds (action, kind) as (
    select k.action, k.kind from kinds k
    union all
    select f.action, f.kind from flight_kinds f where v_task.department = 'flight'
    union all
    select v.action, v.kind from visa_kinds v where v_task.department = 'visa'
  ), picked as (
    select a.id, a.occurred_at, a.actor_user_id, a.action, a.reason, a.details, k.kind
    from targets t
    join public.audit_events a
      on a.target_id = t.target_id and a.target_type = t.target_type
     and a.target_type in ('fulfilment_task', 'purchase_evidence', 'department_evidence', 'department_cost_entry',
                           'visa_application')
    join all_kinds k on k.action = a.action
    order by a.occurred_at desc, a.id desc
    limit 201
  )
  select count(*)::integer,
         coalesce(jsonb_agg(jsonb_build_object(
           'at', p.occurred_at,
           'kind', p.kind,
           -- Names only where the task page already shows that person to its
           -- readers ("Taken by": the current assignee); yourself = byYou.
           'byName', case when p.actor_user_id is not null and p.actor_user_id = v_task.assignee_user_id then
                       (select s.display_name from public.staff_profiles s where s.user_id = p.actor_user_id) end,
           'byYou', p.actor_user_id is not null and p.actor_user_id = v_uid,
           'toName', case when p.kind = 'reassigned' and v_task.assignee_user_id is not null
                           and p.details ->> 'toUserId' = v_task.assignee_user_id::text then
                       (select s.display_name from public.staff_profiles s where s.user_id = v_task.assignee_user_id) end,
           'toYou', p.kind = 'reassigned' and p.details ->> 'toUserId' = v_uid::text,
           'applicantSeq', case when (p.kind like 'applicant\_%' or p.kind like 'document\_%'
                                      -- Visa build: per-passenger kinds.
                                      or p.kind in ('applied', 'approved', 'rejected', 'withdrawn', 'evisa_sent',
                                                    'handover_set', 'delivered', 'reapplied', 'traveller_confirmed'))
                                     and jsonb_typeof(p.details -> 'seq') = 'number'
                                then p.details -> 'seq' end,
           'state', case when p.kind = 'applicant_stage' and jsonb_typeof(p.details -> 'to') = 'string'
                         then p.details ->> 'to' end,
           'note', case when p.kind in ('accounts_returned', 'applicant_withdrawn', 'go_ahead_returned',
                                        -- DC (20261214000320): the reason a payment made was cancelled.
                                        'payment_made_cancelled',
                                        -- Flight build: reasons of rejected changes, corrections and returns.
                                        'change_rejected', 'ticket_corrected', 'fare_approval_returned', 'payment_returned')
                          or (p.kind = 'reassigned' and v_task.department = 'flight')
                          -- Visa build: refusal and withdrawal reasons, fee-send remark.
                          or (v_task.department = 'visa' and p.kind in ('rejected', 'withdrawn', 'fee_sent'))
                        then p.reason end)
           -- Flight build: flight tasks also carry the change number of change events.
           || case when v_task.department = 'flight' then jsonb_build_object('changeNo',
                case when p.kind like 'change\_%' and jsonb_typeof(p.details -> 'changeNo') = 'number'
                     then p.details -> 'changeNo' end) else '{}'::jsonb end
           -- Visa build: club size of applied events, method of handover events.
           || case when v_task.department = 'visa' then jsonb_build_object(
                'clubSize', case when p.kind = 'applied' and jsonb_typeof(p.details -> 'clubSize') = 'number'
                                 then p.details -> 'clubSize' end,
                'method', case when p.kind = 'handover_set' and jsonb_typeof(p.details -> 'method') = 'string'
                               then p.details ->> 'method' end) else '{}'::jsonb end
           order by p.occurred_at desc, p.id desc) filter (where p.rn <= 200), '[]'::jsonb)
  into v_n, v_events
  from (select x.*, row_number() over (order by x.occurred_at desc, x.id desc) rn from picked x) p;

  return jsonb_build_object('taskId', v_task.id, 'department', v_task.department,
    'events', v_events, 'truncated', v_n > 200);
end;
$$;

commit;
