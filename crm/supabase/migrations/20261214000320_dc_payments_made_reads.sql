-- TripNavigate CRM - declutter: payments made to suppliers, reads (DC3, DB-P).
--
-- Plan: build-contract.md section 6.2, dc3-brief.md (DB-P), inspect-desks.md
-- 2.1 and question 4 (frozen 3 December 2026).
--
-- New reads (security definer, empty search_path, execute for authenticated
-- only; amounts as strings of whole paise):
--   public.supplier_payments_made_for_task(p_task_id uuid) returns jsonb
--     { agreedPaise, paidPaise, remainingPaise, canRecord, switchOn, taskClosed,
--       payments: [{ id, rowVersion, taskId, amountPaise, paymentMode, paidOn,
--                    payee, supplierId, reference, proofEvidenceId, flightBatchId,
--                    recordedBy, recordedAt, voided, voidReason, canVoid }] }
--     Agreed cost (inspect-desks.md question 4 default): Purchase the final
--     rate (authz.purchase_agreed_cost, the newest proposed cost version);
--     Flight the Deal's approved flight budget (authz.flight_deal_budget);
--     Visa the task's fees (government and service fee entries). Null when
--     not known yet. paidPaise leaves out cancelled (voided) entries;
--     remainingPaise = agreed - paid (negative when paid above the agreed cost;
--     null when the agreed cost is not known). For Flight any flight task of
--     the Deal answers for all the Deal's flight payments.
--     Readers: the task's department (active role), the Deal's branch Manager,
--     Accounts, Super Admin. canRecord: switch On and the caller holds the
--     open task.
--   public.supplier_payments_made_for_supplier(p_supplier_id uuid) returns jsonb
--     [{ id, taskId, dealId, dealReference, department, amountPaise, paymentMode,
--        paidOn }], newest first, at most 200, not voided; only rows of
--     departments the viewer may read (same rule as above).
--   public.supplier_payments_made_for_deal(p_deal_id uuid) returns jsonb
--     { paidPaise, payments: [...] } for Accounts, the branch Manager and
--     Super Admin only.
--   public.supplier_payment_made_proof_authorize_download(p_evidence_id uuid) returns jsonb
--     { objectPath, fileName, mime } for the same readers; stored files only;
--     audit supplier.payment_made_proof_viewed.
--   Internal helpers (no grant): authz.spm_can_read(entity, deal, department),
--   authz.spm_agreed_paise(task, department, deal).
--   Replaced body (review 1 finding R1-06, added 4 December 2026):
--   public.department_task_history(p_task_id uuid) (20261202000120_visa_desk_reads.sql:650)
--     gains the kinds payment_made_recorded (supplier.payment_made_recorded)
--     and payment_made_cancelled (supplier.payment_made_voided, with the
--     reason as its note), on every department. No amount. The History screen
--     drops kinds it does not know until src/modules/fulfilment/task-history.ts
--     lists them (lead).
--
-- Not behind the switch: the reads answer in both states (with the switch Off
-- there are no rows; switchOn tells the screen to disable the button).
-- Selling price, margin and customer payments are never read here.
--
-- Rollback (forward-only): a NEW migration revoking execute on the reads.
--
-- Rollback of the History change: a NEW migration restoring the body of
-- 20261202000120_visa_desk_reads.sql:650.
--
-- Apply history: written 3 December 2026; edited in place on 4 December 2026
-- (review 1 finding R1-06, the History kinds), allowed because this file has
-- run on no kept database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helpers
-- ===========================================================================

-- Who may read payments made of a department on a Deal.
create function authz.spm_can_read(p_entity uuid, p_deal uuid, p_department text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.session_ok(), false) and p_department in ('purchase', 'flight', 'visa') and coalesce(
    authz.holds_active_role(p_department, p_entity)
    or authz.is_branch_sales_manager(p_deal)
    or authz.holds_active_role('super_admin', p_entity)
    or authz.sm_accounts_sees(p_entity, (select d.is_synthetic from public.deals d where d.id = p_deal)), false)
$$;
comment on function authz.spm_can_read(uuid, uuid, text) is
  'Declutter (DC3): the caller may read payments made of this department on this Deal (department role, branch Manager, Super Admin, Accounts).';

-- The agreed cost of a task (inspect-desks.md question 4 default).
create function authz.spm_agreed_paise(p_task uuid, p_department text, p_deal uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select case p_department
    when 'purchase' then (select c.amount_paise from authz.purchase_agreed_cost(p_task) c)
    when 'flight' then authz.flight_deal_budget(p_deal)
    when 'visa' then (select sum(c.amount_paise)::bigint from public.department_cost_entries c
                      where c.task_id = p_task and c.department = 'visa' and c.cost_kind in ('government_fee', 'service_fee'))
  end
$$;
comment on function authz.spm_agreed_paise(uuid, text, uuid) is
  'Declutter (DC3): agreed cost for the Payments made card: Purchase final rate, Flight approved Deal budget, Visa total fees. Null when not known.';

revoke all on function authz.spm_can_read(uuid, uuid, text), authz.spm_agreed_paise(uuid, text, uuid)
from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Payments made of one task (Flight: of the Deal's flights)
-- ===========================================================================

create function public.supplier_payments_made_for_task(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_removed timestamptz;
  v_switch boolean := authz.dc_switch_on('payments_tracking');
  v_agreed bigint;
  v_paid bigint;
  v_rows jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id;
  if v_task.id is null or not authz.spm_can_read(v_task.legal_entity_id, v_task.deal_id, v_task.department) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select d.removed_at into v_removed from public.deals d where d.id = v_task.deal_id;
  v_agreed := authz.spm_agreed_paise(v_task.id, v_task.department, v_task.deal_id);

  select coalesce(sum(m.amount_paise) filter (where m.voided_at is null), 0)::bigint,
         coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'rowVersion', m.row_version, 'taskId', m.task_id,
           'amountPaise', m.amount_paise::text, 'paymentMode', m.payment_mode, 'paidOn', m.paid_on,
           'payee', coalesce(s.name, m.payee_name), 'supplierId', m.supplier_id, 'reference', m.reference,
           'proofEvidenceId', m.proof_evidence_id, 'flightBatchId', m.flight_batch_id,
           'recordedBy', sp.display_name, 'recordedAt', m.recorded_at,
           'voided', m.voided_at is not null, 'voidReason', m.void_reason,
           'canVoid', v_switch and m.voided_at is null
                      and (authz.spm_holds_open_task(m.task_id) or coalesce(authz.is_branch_sales_manager(m.deal_id), false)))
           order by m.paid_on desc, m.recorded_at desc), '[]'::jsonb)
  into v_paid, v_rows
  from public.supplier_payments_made m
  left join public.suppliers s on s.id = m.supplier_id
  left join public.staff_profiles sp on sp.user_id = m.recorded_by
  where m.legal_entity_id = v_task.legal_entity_id
    and case when v_task.department = 'flight' then m.deal_id = v_task.deal_id and m.department = 'flight'
             else m.task_id = v_task.id end;

  return jsonb_build_object(
    'agreedPaise', v_agreed::text,
    'paidPaise', v_paid::text,
    'remainingPaise', case when v_agreed is null then null else (v_agreed - v_paid)::text end,
    'canRecord', v_switch and authz.spm_holds_open_task(v_task.id),
    'switchOn', v_switch,
    'taskClosed', v_task.closed_state is not null or v_removed is not null,
    'payments', v_rows);
end;
$$;
comment on function public.supplier_payments_made_for_task(uuid) is
  'Declutter (DC3): the Payments made card of a task (Flight: the Deal''s flights). Readers: department, branch Manager, Accounts, Super Admin.';

-- ===========================================================================
-- 3. Payments made to one supplier (supplier page)
-- ===========================================================================

create function public.supplier_payments_made_for_supplier(p_supplier_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_entity uuid;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select s.legal_entity_id into v_entity from public.suppliers s where s.id = p_supplier_id;
  if v_entity is null or not (authz.holds_active_role('purchase', v_entity) or authz.holds_active_role('flight', v_entity)
      or authz.holds_active_role('visa', v_entity) or authz.holds_active_role('manager', v_entity)
      or authz.holds_active_role('super_admin', v_entity) or authz.can_accounts(v_entity)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', x.id, 'taskId', x.task_id, 'dealId', x.deal_id, 'dealReference', x.reference,
             'department', x.department, 'amountPaise', x.amount_paise::text, 'paymentMode', x.payment_mode,
             'paidOn', x.paid_on) order by x.paid_on desc, x.recorded_at desc)
    from (
      select m.id, m.task_id, m.deal_id, d.reference, m.department, m.amount_paise, m.payment_mode, m.paid_on, m.recorded_at
      from public.supplier_payments_made m
      join public.deals d on d.id = m.deal_id
      where m.legal_entity_id = v_entity and m.supplier_id = p_supplier_id and m.voided_at is null
        and authz.spm_can_read(m.legal_entity_id, m.deal_id, m.department)
      order by m.paid_on desc, m.recorded_at desc
      limit 200) x), '[]'::jsonb);
end;
$$;
comment on function public.supplier_payments_made_for_supplier(uuid) is
  'Declutter (DC3): payments made to this supplier (newest 200, not cancelled), only rows of departments the viewer may read.';

-- ===========================================================================
-- 4. Payments made on one Deal (Accounts, Manager, Super Admin)
-- ===========================================================================

create function public.supplier_payments_made_for_deal(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_paid bigint;
  v_rows jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null or not (coalesce(authz.sm_accounts_sees(v_deal.legal_entity_id, v_deal.is_synthetic), false)
      or coalesce(authz.is_branch_sales_manager(v_deal.id), false)
      or authz.holds_active_role('super_admin', v_deal.legal_entity_id)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select coalesce(sum(m.amount_paise) filter (where m.voided_at is null), 0)::bigint,
         coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'rowVersion', m.row_version, 'taskId', m.task_id, 'department', m.department,
           'amountPaise', m.amount_paise::text, 'paymentMode', m.payment_mode, 'paidOn', m.paid_on,
           'payee', coalesce(s.name, m.payee_name), 'supplierId', m.supplier_id, 'reference', m.reference,
           'proofEvidenceId', m.proof_evidence_id, 'flightBatchId', m.flight_batch_id,
           'recordedBy', sp.display_name, 'recordedAt', m.recorded_at,
           'voided', m.voided_at is not null, 'voidReason', m.void_reason)
           order by m.paid_on desc, m.recorded_at desc), '[]'::jsonb)
  into v_paid, v_rows
  from public.supplier_payments_made m
  left join public.suppliers s on s.id = m.supplier_id
  left join public.staff_profiles sp on sp.user_id = m.recorded_by
  where m.legal_entity_id = v_deal.legal_entity_id and m.deal_id = v_deal.id;
  return jsonb_build_object('paidPaise', v_paid::text, 'payments', v_rows);
end;
$$;
comment on function public.supplier_payments_made_for_deal(uuid) is
  'Declutter (DC3): every payment made on a Deal, for Accounts, the branch Manager and Super Admin.';

-- ===========================================================================
-- 5. Proof file download check (same steps as
--    public.supplier_money_evidence_authorize_download, 20261201000210_flight_money_commands.sql:1150)
-- ===========================================================================

create function public.supplier_payment_made_proof_authorize_download(p_evidence_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.supplier_payment_made_evidence%rowtype;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_ev from public.supplier_payment_made_evidence e where e.id = p_evidence_id;
  if v_ev.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not authz.spm_can_read(v_ev.legal_entity_id, v_ev.deal_id, v_ev.department) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_ev.status <> 'stored' then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform authz.write_audit('supplier.payment_made_proof_viewed', v_ev.legal_entity_id, v_ev.branch_id,
    'fulfilment_task', v_ev.task_id, null, jsonb_build_object('evidenceId', v_ev.id, 'department', v_ev.department));
  return jsonb_build_object('objectPath', v_ev.object_path, 'fileName', v_ev.file_name, 'mime', v_ev.mime);
end;
$$;
comment on function public.supplier_payment_made_proof_authorize_download(uuid) is
  'Declutter (DC3): may the caller download this proof of payment? Returns the storage path for a stored file; audit proof_viewed.';

-- ===========================================================================
-- 5. Task History (replaces 20261202000120_visa_desk_reads.sql:650)
-- ===========================================================================

-- Review 1 finding R1-06 (4 December 2026): the column comment of
-- supplier_payments_made.voided_at promises that a payment made and its
-- cancellation show in the task's History. The body below is the newest
-- earlier definition, copied unchanged except the lines marked
-- "DC (20261214000320)": two more audit actions (both written with target
-- fulfilment_task and the task id, which the targets list already covers) and
-- the cancellation reason as the note. No amount is in either audit row, so
-- History shows none. Execute privileges are kept (create or replace).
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
           ('supplier.payment_made_voided', 'payment_made_cancelled')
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

revoke all on function
  public.supplier_payments_made_for_task(uuid),
  public.supplier_payments_made_for_supplier(uuid),
  public.supplier_payments_made_for_deal(uuid),
  public.supplier_payment_made_proof_authorize_download(uuid)
from public, anon, authenticated, service_role;
grant execute on function
  public.supplier_payments_made_for_task(uuid),
  public.supplier_payments_made_for_supplier(uuid),
  public.supplier_payments_made_for_deal(uuid),
  public.supplier_payment_made_proof_authorize_download(uuid)
to authenticated;

commit;
