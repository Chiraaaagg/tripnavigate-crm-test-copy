-- TripNavigate CRM - payment approval (PA), migration 3 of 7: request commands.
--
-- Contract: docs/implementation/crm-issues-2026-12-12/contract-batch3-payments.md
-- sections 3, 4 and 6.3. Owner answer, 16 December 2026: the Branch Manager
-- may approve supplier payments on Deals they sell, never their own request.
--
-- New helpers (authz, no grant):
--   authz.pa_is_flow(p_payment uuid)        the request was created under the approval flow.
--   authz.pa_create_gate(p_task uuid)       who may create a request now (switch rule of section 4).
--   authz.pa_task_committed(p_task uuid)    live requests plus the desk's own payments made (rule C2).
--
-- Re-created bodies (copied from the newest definition at build time; sorted
-- search of all migrations on 16 December 2026; changed lines marked
-- "PA (20261218000300)"):
--   public.supplier_payment_request_create    from 20261214000330_dc_money_out_closed.sql:81-87
--   public.supplier_payment_request_resubmit  from 20261214000330_dc_money_out_closed.sql:90-103
--   authz.sm_payment_create                   from 20261206000200_conflict_code_all.sql:795-1000
--   public.supplier_payment_decide            from 20261214000330_dc_money_out_closed.sql:106-170
--   authz.purchase_has_live_payment           from 20261214000330_dc_money_out_closed.sql:912-920
--   public.supplier_payment_made_record       from 20261214000310_dc_payments_made_commands.sql:92-257
--     (also: a proof Accounts uploaded for a request cannot be used by the
--     desk for a payment of its own; one extra marked line)
--
-- Drain rule: creating depends on the switches; every later step depends on
-- the row (approval_flow). Legacy rows (approval_flow false) behave exactly as
-- before.
--
-- Refusal tokens: as before, plus 55000 approval_required, payment_request_open
-- (supplier_payment_made_record: Purchase while approval is On; payment_request_open while a
-- request of the task is pending or approved, also after approval is Off).
-- Audit: unchanged names; purchase.payment_requested/_resubmitted details gain
-- approvalFlow true for approval-flow requests. No amount in any audit row.
--
-- Rollback (forward-only): switch supplier_payment_approval Off; or a NEW
-- migration restoring the earlier bodies.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helpers
-- ===========================================================================

create function authz.pa_is_flow(p_payment uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((select p.approval_flow from public.supplier_payment_requests p where p.id = p_payment), false)
$$;
comment on function authz.pa_is_flow(uuid) is
  'Payment approval (PA): the request was created under supplier payment approval (approval_flow).';

create function authz.pa_create_gate(p_task uuid) returns void
language plpgsql stable security definer set search_path = '' as $$
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if authz.pa_effective()
     and exists (select 1 from public.fulfilment_tasks t where t.id = p_task and t.department = 'purchase') then
    return;
  end if;
  -- payments_tracking On: feature_off; Off: the old rules, unchanged.
  perform authz.dc_money_out_refuse();
end;
$$;
comment on function authz.pa_create_gate(uuid) is
  'Payment approval (PA): a new supplier payment request may be created for a Purchase task while approval is effective; otherwise the declutter rule applies (feature_off while payments_tracking is On).';

create function authz.pa_task_committed(p_task uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select (coalesce((select sum(p.amount_paise) from public.supplier_payment_requests p
                    where p.task_id = p_task and p.status in ('pending', 'approved', 'paid', 'verified')), 0)
        + coalesce((select sum(m.amount_paise) from public.supplier_payments_made m
                    where m.task_id = p_task and m.payment_request_id is null and m.voided_at is null), 0))::bigint
$$;
comment on function authz.pa_task_committed(uuid) is
  'Payment approval (PA): paise already asked or paid on a task: live payment requests plus payments made the desk recorded itself (not voided).';

create function authz.pa_task_has_live_request(p_task uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.supplier_payment_requests p
                 where p.task_id = p_task and p.approval_flow and p.status in ('pending', 'approved'))
$$;
comment on function authz.pa_task_has_live_request(uuid) is
  'Payment approval (PA, review fix): an approval-flow request of the task waits or is approved (Accounts still pays it), so Purchase records no payment of the task directly.';

revoke all on function authz.pa_is_flow(uuid), authz.pa_create_gate(uuid), authz.pa_task_committed(uuid),
  authz.pa_task_has_live_request(uuid)
from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Create and resubmit
-- ===========================================================================

-- Replaces 20261214000330_dc_money_out_closed.sql:81-87.
create or replace function public.supplier_payment_request_create(p_task_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
begin
  perform authz.pa_create_gate(p_task_id);  -- PA (20261218000300)
  return authz.sm_payment_create(p_task_id, p_fields, p_request_id, null, 'supplier_payment_request_create');
end;
$$;

-- Replaces 20261214000330_dc_money_out_closed.sql:90-103.
create or replace function public.supplier_payment_request_resubmit(p_payment_id uuid, p_fields jsonb, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_task uuid;
begin
  select p.task_id into v_task from public.supplier_payment_requests p where p.id = p_payment_id;  -- PA (20261218000300)
  -- PA (20261218000300): the gate first (an unknown id meets the closed gate as before: feature_off).
  perform authz.pa_create_gate(v_task);  -- PA (20261218000300)
  if v_task is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return authz.sm_payment_create(v_task, p_fields, p_request_id, p_payment_id, 'supplier_payment_request_resubmit');
end;
$$;

-- Replaces 20261206000200_conflict_code_all.sql:795-1000.
create or replace function authz.sm_payment_create(p_task_id uuid, p_fields jsonb, p_request_id uuid, p_resubmits uuid, p_command text)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_task public.fulfilment_tasks%rowtype;
  v_old public.supplier_payment_requests%rowtype;
  v_cost public.purchase_cost_versions;
  v_supplier uuid;
  v_quote_status text;
  v_gate text;
  v_payload jsonb;
  v_result jsonb;
  v_part text;
  v_amount bigint;
  v_due date;
  v_note text;
  v_proforma uuid;
  v_reason text;
  v_expected integer;
  v_budget bigint;
  v_live bigint;
  v_available bigint;
  v_funding bigint;
  v_route text;
  v_funding_route text;
  v_go_ahead uuid;
  v_id uuid := gen_random_uuid();
  v_ref text;
  v_flow boolean;  -- PA (20261218000300)
begin
  -- Flight build (20261201000210): flight tasks pay per ticket batch.
  if exists (select 1 from public.fulfilment_tasks t where t.id = p_task_id and t.department = 'flight') then
    -- Accounts phase 3 (20261205000730): a removed Flight service takes no new payment.
    if exists (select 1 from public.fulfilment_tasks t where t.id = p_task_id and t.closed_state is not null)
       and authz.flight_owns_task(p_task_id) then
      raise exception 'service_removed' using errcode = '55000';
    end if;
    return authz.sm_payment_create_flight(p_task_id, p_fields, p_request_id, p_resubmits, p_command);
  end if;
  -- PA (20261218000300): under supplier payment approval every new Purchase
  -- request goes to the branch Manager; the row keeps approval_flow for good.
  v_flow := coalesce(authz.pa_effective(), false);  -- PA (20261218000300)

  -- 1. Who: the assignee of this Purchase task (unlocked read, then locks).
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id;
  -- Accounts phase 3 (20261205000750): its assignee hears service_removed (can_work_purchase_task
  -- is false for a closed task, so this is checked first).
  if v_task.closed_state is not null and v_task.department = 'purchase' and v_task.assignee_user_id = (select auth.uid())
     and authz.holds_active_role('purchase', v_task.legal_entity_id) then
    raise exception 'service_removed' using errcode = '55000';
  end if;
  if v_task.id is null or v_task.department is distinct from 'purchase' or not authz.can_work_purchase_task(v_task.id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  perform authz.finance_lock_deal(v_task.deal_id);
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id for update;
  -- Wait for an in-flight removal of the Deal so the gate reads its result.
  perform 1 from public.deals d where d.id = v_task.deal_id for key share;
  if not authz.can_work_purchase_task(v_task.id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Accounts phase 3 (20261205000730): a removed service takes no new payment (11.1); one
  -- being removed waits until the removal is settled.
  if v_task.closed_state is not null then
    raise exception 'service_removed' using errcode = '55000';
  end if;
  if exists (select 1 from public.booking_change_requests r
             where r.deal_id = v_task.deal_id and r.kind = 'remove_service' and v_task.service_item_id = any (r.item_ids)
               and r.status in ('draft', 'requested', 'returned', 'approved', 'submitted')) then
    raise exception 'change_in_progress' using errcode = '55000';
  end if;
  v_gate := authz.procurement_gate_issue(v_task.id);
  if v_gate is not null then
    raise exception '%', v_gate using errcode = '55000';
  end if;

  v_payload := jsonb_build_object('taskId', p_task_id, 'resubmitsId', p_resubmits, 'fields', p_fields);
  v_result := authz.sm_replay(v_task.legal_entity_id, p_request_id, p_command, v_payload);
  if v_result is not null then
    return v_result;
  end if;

  -- 2. Input.
  if p_fields is null or jsonb_typeof(p_fields) <> 'object'
     or (p_fields - array['expectedCostVersionNo', 'part', 'amountPaise', 'dueDate', 'note', 'proformaEvidenceId',
                          'askFunding', 'fundingReason']) <> '{}'::jsonb
     or jsonb_typeof(p_fields -> 'expectedCostVersionNo') is distinct from 'number'
     or (p_fields ->> 'expectedCostVersionNo') !~ '^[0-9]{1,9}$'
     or (p_fields ? 'askFunding' and jsonb_typeof(p_fields -> 'askFunding') not in ('boolean', 'null')) then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  v_expected := (p_fields ->> 'expectedCostVersionNo')::integer;
  v_part := authz.finance_field(p_fields, 'part');
  v_amount := authz.finance_paise(p_fields, 'amountPaise', 1);
  v_due := authz.finance_date(authz.finance_field(p_fields, 'dueDate'));
  v_note := authz.finance_text(authz.finance_field(p_fields, 'note'), 1, 500, true);
  v_proforma := authz.finance_uuid(authz.finance_field(p_fields, 'proformaEvidenceId'));
  -- Optional note for Accounts (10-500), stored as the company funding
  -- reason only when funding is needed. askFunding is accepted and ignored
  -- (earlier clients): Purchase gets no customer money signal at all.
  v_reason := authz.finance_text(authz.finance_field(p_fields, 'fundingReason'), 10, 500, true);
  if v_part is null or v_part not in ('deposit', 'balance', 'full') or v_amount is null
     or v_amount > 999999999999999 or (v_proforma is null and not v_flow)  -- PA (20261218000300)
     or (v_due is not null and v_due not between date '2000-01-01' and date '2100-12-31') then
    raise exception 'invalid_input' using errcode = '22023';
  end if;

  -- 3. The returned request being sent again.
  if p_resubmits is not null then
    select * into v_old from public.supplier_payment_requests p where p.id = p_resubmits for update;
    if v_old.id is null or v_old.task_id <> v_task.id then
      raise exception 'invalid_input' using errcode = '22023';
    end if;
    if v_old.status <> 'returned'
       or exists (select 1 from public.supplier_payment_requests p where p.resubmits_id = v_old.id) then
      raise exception 'already_decided' using errcode = '55000';
    end if;
  end if;

  -- 4. Business checks, in contract order.
  if authz.deal_trip_cancelled(v_task.deal_id) then
    raise exception 'trip_cancelled' using errcode = '55000';
  end if;
  -- Accounts phase 3 (20261205000640): a change waiting for this supplier
  -- (pending or recorded reconfirmation) takes no new payment request.
  if exists (select 1 from public.task_reconfirmations x
             where x.task_id = v_task.id and x.status in ('pending', 'recorded')) then
    raise exception 'change_in_progress' using errcode = '55000';
  end if;
  v_cost := authz.purchase_agreed_cost(v_task.id);
  if v_cost.id is null then
    raise exception 'not_ready' using errcode = '55000';
  end if;
  if v_expected is distinct from v_cost.version_no then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  select q.supplier_id, q.status into v_supplier, v_quote_status
  from public.purchase_quotes q where q.id = v_cost.quote_id;
  if v_part in ('balance', 'full') and not authz.sm_task_confirmed(v_task.status) then
    raise exception 'not_ready' using errcode = '55000';
  end if;
  if not authz.sm_task_confirmed(v_task.status) then
    if v_quote_status is distinct from 'open' then
      raise exception 'not_ready' using errcode = '55000';
    end if;
    v_budget := authz.task_budget(v_task.id);
    if (v_budget is null or v_cost.amount_paise > v_budget)
       and not authz.cost_version_approved(v_task.id, v_cost.version_no) then
      raise exception 'over_budget' using errcode = '55000';
    end if;
    if authz.purchase_go_ahead_needed(v_task.id) then
      -- The booking request e-mail must have gone (sent or marked sent), not
      -- merely be queued or failed.
      if not authz.purchase_booking_request_sent(v_task.id) then
        raise exception 'booking_request_not_sent' using errcode = '55000';
      end if;
      if not authz.purchase_go_ahead_valid(v_task.id) then
        raise exception 'go_ahead_missing' using errcode = '55000';
      end if;
    end if;
  end if;
  if (v_proforma is not null or not v_flow)  -- PA (20261218000300)
     and not exists (select 1 from public.supplier_money_evidence e
                     where e.id = v_proforma and e.task_id = v_task.id and e.kind = 'proforma' and e.status = 'stored') then
    raise exception 'evidence_rejected' using errcode = '22023';
  end if;
  if v_flow then  -- PA (20261218000300)
    -- Requests on the task plus payments the desk recorded itself (rule C2).
    v_live := authz.pa_task_committed(v_task.id);  -- PA (20261218000300)
  else  -- PA (20261218000300)
    select coalesce(sum(p.amount_paise), 0) into v_live from public.supplier_payment_requests p
    where p.task_id = v_task.id and p.status in ('pending', 'approved', 'paid', 'verified');
  end if;  -- PA (20261218000300)
  if v_live + v_amount > v_cost.amount_paise then
    raise exception 'over_agreed_cost' using errcode = '55000';
  end if;
  if v_flow then  -- PA (20261218000300)
    -- No customer money is read and no company funding is asked for.
    v_funding := 0;  -- PA (20261218000300)
    v_route := 'manager';  -- PA (20261218000300)
  else  -- PA (20261218000300)
    -- Customer money (lead decision, review F1): Purchase gets no signal and
    -- no refusal. When the Deal's available customer money does not cover the
    -- amount, the company funding request for the difference is created here
    -- automatically; nothing in the reply depends on it.
    v_available := greatest(authz.sm_customer_money_available(v_task.deal_id, null), 0);
    v_funding := greatest(v_amount - v_available, 0);

    -- 5. Route: every live request for this supplier on this Deal, this one included.
    v_route := authz.sm_route(authz.sm_supplier_running_total(v_task.deal_id, v_supplier) + v_amount);
  end if;  -- PA (20261218000300)
  select g.id into v_go_ahead from public.purchase_go_ahead_requests g
  where g.task_id = v_task.id and g.status = 'approved'
  order by g.decided_at desc nulls last, g.requested_at desc limit 1;

  v_ref := authz.sm_next_ref(v_task.legal_entity_id);
  insert into public.supplier_payment_requests (id, legal_entity_id, branch_id, deal_id, task_id, supplier_id, ref_no,
    cost_version_no, go_ahead_request_id, part, amount_paise, customer_money_paise, due_date, note,
    proforma_evidence_id, route, resubmits_id, request_id, requested_by, approval_flow)  -- PA (20261218000300)
  values (v_id, v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_task.id, v_supplier, v_ref,
    v_cost.version_no, v_go_ahead, v_part, v_amount, v_amount - v_funding, v_due, v_note,
    v_proforma, v_route, p_resubmits, p_request_id, v_uid, v_flow);  -- PA (20261218000300)

  if v_funding > 0 then
    v_funding_route := authz.sm_route(authz.sm_funding_running_total(v_task.deal_id) + v_funding);
    insert into public.company_funding_requests (legal_entity_id, branch_id, deal_id, payment_request_id, amount_paise,
      reason, route, requested_by)
    values (v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_id, v_funding,
      coalesce(v_reason, 'No note from Purchase'), v_funding_route, v_uid);
  end if;

  perform authz.write_audit(case when p_resubmits is null then 'purchase.payment_requested' else 'purchase.payment_resubmitted' end,
    v_task.legal_entity_id, v_task.branch_id, 'fulfilment_task', v_task.id, null,
    jsonb_build_object('paymentRequestId', v_id, 'refNo', v_ref, 'part', v_part, 'route', v_route,
      'costVersionNo', v_cost.version_no, 'resubmitsId', p_resubmits)
    || case when v_flow then jsonb_build_object('approvalFlow', true) else '{}'::jsonb end);  -- PA (20261218000300)

  v_result := jsonb_build_object('outcome', 'created', 'id', v_id, 'refNo', v_ref, 'route', v_route,
    'status', 'pending');
  return authz.sm_remember(v_task.legal_entity_id, p_request_id, p_command, v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 3. Decide (Manager)
-- ===========================================================================

-- Replaces 20261214000330_dc_money_out_closed.sql:106-170.
create or replace function public.supplier_payment_decide(
  p_payment_id uuid, p_decision text, p_reason text, p_expected_row_version integer, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v public.supplier_payment_requests%rowtype;
  v_reason text;
  v_payload jsonb := jsonb_build_object('paymentId', p_payment_id, 'decision', p_decision, 'reason', p_reason,
    'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
begin
  if not authz.pa_is_flow(p_payment_id) then  -- PA (20261218000300)
    perform authz.dc_money_out_refuse(); -- DC (20261214000330)
  end if;  -- PA (20261218000300)
  v := authz.sm_payment_for_command(p_payment_id, 'decider');
  v_result := authz.sm_replay(v.legal_entity_id, p_request_id, 'supplier_payment_decide', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  if p_decision is null or p_decision not in ('approve', 'return') then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- Never the requester, the Deal's owner or its Sales assignee (review F6).
  -- PA (20261218000300): an approval-flow request: never the requester only
  -- (a branch has one Manager, who may sell the Deal; contract decision 5).
  if v.requested_by = v_uid or (not v.approval_flow and authz.finance_deal_conflict(v.deal_id)) then  -- PA (20261218000300)
    raise exception 'not_self_approval' using errcode = '42501';
  end if;
  -- Flight build: never the Deal's Flight person for a flight payment.
  if v.flight_batch_id is not null and authz.flight_is_deal_assignee(v.deal_id) then
    raise exception 'not_self_approval' using errcode = '42501';
  end if;
  -- Decisions are final, except that an approved request still on hold
  -- (bank details or company funding) may be returned so it stops blocking.
  -- PA (20261218000300): an approved, unpaid approval-flow request may always be returned.
  if not (v.status = 'pending'
          or (p_decision = 'return' and v.status = 'approved'
              and (v.approval_flow or authz.sm_hold_reason(v.id) is not null))) then  -- PA (20261218000300)
    raise exception 'already_decided' using errcode = '55000';
  end if;
  if p_expected_row_version is distinct from v.row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;

  if p_decision = 'approve' then
    perform authz.sm_payment_still_valid(v.id);
    if not v.approval_flow  -- PA (20261218000300)
       and v.customer_money_paise > authz.sm_customer_money_available(v.deal_id, v.id) then
      raise exception 'customer_money_short' using errcode = '55000';
    end if;
    update public.supplier_payment_requests p
    set status = 'approved', decided_by = v_uid, decided_at = now(), approved_by = v_uid, approved_at = now(),
        row_version = p.row_version + 1, updated_at = now()
    where p.id = v.id returning * into v;
  else
    v_reason := authz.finance_reason(p_reason);
    update public.supplier_payment_requests p
    set status = 'returned', return_reason = v_reason, decided_by = v_uid, decided_at = now(),
        approved_by = null, approved_at = null,
        row_version = p.row_version + 1, updated_at = now()
    where p.id = v.id returning * into v;
  end if;

  perform authz.write_audit(case when p_decision = 'approve' then 'finance.supplier_payment_approved'
                                 else 'finance.supplier_payment_returned' end,
    v.legal_entity_id, v.branch_id, 'fulfilment_task', v.task_id, null,
    jsonb_build_object('paymentRequestId', v.id, 'refNo', v.ref_no, 'route', v.route));
  v_result := jsonb_build_object('outcome', 'created', 'id', v.id, 'status', v.status, 'rowVersion', v.row_version);
  return authz.sm_remember(v.legal_entity_id, p_request_id, 'supplier_payment_decide', v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 4. Final rate lock
-- ===========================================================================

-- Replaces 20261214000330_dc_money_out_closed.sql:912-920. A waiting or
-- approved approval-flow request locks the final rate (payment_in_progress);
-- a paid one does not. With payments_tracking Off the old rule applies.
create or replace function authz.purchase_has_live_payment(p_task uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.supplier_payment_requests p
    where p.task_id = p_task
      and p.cost_version_no = (select c.version_no from public.purchase_cost_versions c
                               where c.task_id = p_task and c.stage = 'proposed'
                               order by c.version_no desc limit 1)
      and ((p.approval_flow and p.status in ('pending', 'approved'))  -- PA (20261218000300)
        or (not authz.dc_switch_on('payments_tracking') and p.status in ('pending', 'approved', 'paid', 'verified'))))  -- PA (20261218000300)
$$;

-- ===========================================================================
-- 5. Direct record of a payment made
-- ===========================================================================

-- Replaces 20261214000310_dc_payments_made_commands.sql:92-257 (grants kept).
create or replace function public.supplier_payment_made_record(p_task_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_task public.fulfilment_tasks%rowtype;
  v_removed timestamptz;
  v_payload jsonb := jsonb_build_object('taskId', p_task_id, 'fields', p_fields);
  v_result jsonb;
  v_text text;
  v_supplier public.suppliers%rowtype;
  v_payee text;
  v_amount bigint;
  v_paid_on date;
  v_mode text;
  v_reference text;
  v_proof public.supplier_payment_made_evidence%rowtype;
  v_batch public.flight_ticket_batches%rowtype;
  v_id uuid := gen_random_uuid();
  v_constraint text;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Authorization first: only the person holding the task, in its department.
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id for share;
  if v_task.id is null or v_task.department not in ('purchase', 'flight', 'visa')
     or v_task.assignee_user_id is distinct from v_uid
     or not authz.holds_active_role(v_task.department, v_task.legal_entity_id) then
    raise exception 'not_task_holder' using errcode = '42501';
  end if;
  if not authz.dc_switch_on('payments_tracking') then
    raise exception 'feature_off' using errcode = '55000';
  end if;
  if v_task.department = 'purchase' and authz.pa_effective() then  -- PA (20261218000300)
    raise exception 'approval_required' using errcode = '55000';  -- PA (20261218000300)
  end if;  -- PA (20261218000300)
  -- PA (20261218000300, review fix): while a payment request of the task waits or is approved (Accounts pays it,
  -- also after approval is switched Off), Purchase does not record the same bill directly: no double payment.
  if v_task.department = 'purchase' and authz.pa_task_has_live_request(v_task.id) then  -- PA (20261218000300)
    raise exception 'payment_request_open' using errcode = '55000';  -- PA (20261218000300)
  end if;  -- PA (20261218000300)
  v_result := authz.sm_replay(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_record', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  -- A withdrawn or cancelled service, or a Deal removed by the sync, takes no new payment.
  select d.removed_at into v_removed from public.deals d where d.id = v_task.deal_id;
  if v_task.closed_state is not null or v_removed is not null then
    raise exception 'task_closed' using errcode = '55000';
  end if;
  if p_fields is null or jsonb_typeof(p_fields) <> 'object' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;

  -- Paid to: a supplier of this company, or a typed name; exactly one.
  v_text := nullif(btrim(coalesce(p_fields ->> 'supplierId', '')), '');
  v_payee := nullif(btrim(coalesce(p_fields ->> 'payeeName', '')), '');
  if (v_text is null) = (v_payee is null) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'payeeName';
  end if;
  if v_text is not null then
    if v_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'supplier_invalid' using errcode = '22023', hint = 'supplierId';
    end if;
    select * into v_supplier from public.suppliers s
    where s.id = v_text::uuid and s.legal_entity_id = v_task.legal_entity_id and s.status = 'active';
    if v_supplier.id is null then
      raise exception 'supplier_invalid' using errcode = '22023', hint = 'supplierId';
    end if;
  elsif char_length(v_payee) > 120 or v_payee ~ '[[:cntrl:]]' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'payeeName';
  end if;

  -- Whole paise above 0.
  v_text := btrim(coalesce(p_fields ->> 'amountPaise', ''));
  if jsonb_typeof(p_fields -> 'amountPaise') not in ('string', 'number') or v_text !~ '^[1-9][0-9]{0,14}$' then
    raise exception 'amount_invalid' using errcode = '22023', hint = 'amountPaise';
  end if;
  v_amount := v_text::bigint;

  -- Paid on: a real date, today or earlier (India date).
  v_text := btrim(coalesce(p_fields ->> 'paidOn', ''));
  if v_text !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    raise exception 'date_invalid' using errcode = '22023', hint = 'paidOn';
  end if;
  begin
    v_paid_on := v_text::date;
  exception when invalid_datetime_format or datetime_field_overflow then
    raise exception 'date_invalid' using errcode = '22023', hint = 'paidOn';
  end;
  if to_char(v_paid_on, 'YYYY-MM-DD') <> v_text or v_paid_on < date '2000-01-01' or v_paid_on > authz.finance_today() then
    raise exception 'date_invalid' using errcode = '22023', hint = 'paidOn';
  end if;

  v_mode := p_fields ->> 'paymentMode';
  if v_mode is null or v_mode not in ('bank_transfer', 'upi', 'cheque', 'cash', 'card') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'paymentMode';
  end if;

  v_reference := nullif(btrim(coalesce(p_fields ->> 'reference', '')), '');
  if v_reference is not null and (char_length(v_reference) > 120 or v_reference ~ '[[:cntrl:]]') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reference';
  end if;

  -- Proof file: a stored proof of this task, not used by another payment.
  v_text := nullif(btrim(coalesce(p_fields ->> 'proofEvidenceId', '')), '');
  if v_text is not null then
    if v_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'proofEvidenceId';
    end if;
    select * into v_proof from public.supplier_payment_made_evidence e
    where e.id = v_text::uuid and e.legal_entity_id = v_task.legal_entity_id and e.task_id = v_task.id
      and e.payment_request_id is null  -- PA (20261218000300): a proof Accounts uploaded for a request is not the desk's
    for update;
    if v_proof.id is null or v_proof.status <> 'stored'
       or exists (select 1 from public.supplier_payments_made m where m.proof_evidence_id = v_proof.id) then
      -- DC (review 1 finding R1-13): the same request sent twice at once waits on the proof
      -- lock above; once the first has committed, the second answers with its result.
      v_result := authz.sm_replay(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_record', v_payload);
      if v_result is not null then
        return v_result;
      end if;
      raise exception 'invalid_input' using errcode = '22023', hint = 'proofEvidenceId';
    end if;
  end if;

  -- Owner, 3 December 2026: a proof file or a reference of 4 to 120 characters.
  if v_proof.id is null and coalesce(char_length(v_reference), 0) < 4 then
    raise exception 'proof_required' using errcode = '22023', hint = 'proof';
  end if;

  -- Flight only: the ticket batch the payment is for (a batch of this Deal).
  v_text := nullif(btrim(coalesce(p_fields ->> 'flightBatchId', '')), '');
  if v_text is not null then
    if v_task.department <> 'flight' or v_text !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'flightBatchId';
    end if;
    select * into v_batch from public.flight_ticket_batches b
    where b.id = v_text::uuid and b.legal_entity_id = v_task.legal_entity_id and b.deal_id = v_task.deal_id;
    if v_batch.id is null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'flightBatchId';
    end if;
  end if;

  -- DC (review 1 finding R1-13): two sends of the same request at once both pass the replay
  -- check above; the second waits on the request key here and, once the first has
  -- committed, answers with the first one's result instead of a raw unique-key error.
  begin
    insert into public.supplier_payments_made (id, legal_entity_id, branch_id, deal_id, task_id, department, supplier_id,
      payee_name, amount_paise, paid_on, payment_mode, reference, proof_evidence_id, flight_batch_id, recorded_by, request_id)
    values (v_id, v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_task.id, v_task.department, v_supplier.id,
      case when v_supplier.id is null then v_payee end, v_amount, v_paid_on, v_mode, v_reference, v_proof.id, v_batch.id,
      v_uid, p_request_id);
  exception when unique_violation then
    get stacked diagnostics v_constraint = constraint_name;
    if v_constraint = 'supplier_payments_made_proof_key' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'proofEvidenceId';
    end if;
    v_result := authz.sm_replay(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_record', v_payload);
    if v_result is not null then
      return v_result;
    end if;
    raise exception 'duplicate_request' using errcode = 'PT409';
  end;

  -- Never an amount in the audit row.
  perform authz.write_audit('supplier.payment_made_recorded', v_task.legal_entity_id, v_task.branch_id,
    'fulfilment_task', v_task.id, null,
    jsonb_build_object('paymentMadeId', v_id, 'department', v_task.department, 'dealId', v_task.deal_id,
      'supplierId', v_supplier.id, 'payee', coalesce(v_supplier.name, v_payee), 'paymentMode', v_mode,
      'proofFile', v_proof.id is not null, 'flightBatchId', v_batch.id));
  v_result := jsonb_build_object('outcome', 'created', 'id', v_id, 'rowVersion', 1);
  return authz.sm_remember(v_task.legal_entity_id, p_request_id, 'supplier_payment_made_record', v_payload, v_result);
end;
$$;

commit;
