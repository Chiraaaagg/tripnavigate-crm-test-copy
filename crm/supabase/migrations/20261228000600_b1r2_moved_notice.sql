-- TripNavigate CRM - Batch 1 release 2 (B1R2), file 6 of 6: the notice to the
-- person whose work the branch Manager moves to somebody else.
--
-- Contract: batch 1 release 2 (contract-release2.md), section 2.11.
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "B1R2 (20261228000600)"):
--   authz.notice_kinds(): body copied from
--     20261214000110_dc_notice_kinds.sql:59-81. + task_moved_away, the last kind.
--   authz.notice_link(text, uuid, uuid, text, uuid): body copied from
--     20261218000500_pa_notices.sql:149-247. task_moved_away opens the task.
--   authz.notice_row_visible(...): body copied from
--     20261218000500_pa_notices.sql:308-428. task_moved_away is shown to its
--     recipient while they hold the role of the task's desk in the company.
--   public.purchase_task_reassign(uuid, uuid, uuid, text): body copied from
--     20261227000100_b1r1_task_move.sql:105-199.
--   public.flight_group_reassign(uuid, uuid, uuid, text, uuid): body copied from
--     20261227000100_b1r1_task_move.sql:205-316. One notice per moved flight.
--
-- The notice names the Deal, the desk, the service type and the service; it
-- carries no customer name, no reason and no amount. authz.notice_write leaves
-- out a person who is not active and the person who makes the move. Priority
-- normal, no push message. The new holder's notice stays as it is. The
-- three-argument public.purchase_task_reassign is not changed by this file.
--
-- New: no object, no refusal token, no hint.
--
-- Rollback (forward-only): a NEW migration restoring the two reassign bodies from
-- the lines above. The kind, its link and its reading rule stay, because rows of
-- the kind may exist and the kind check reads authz.notice_kinds().
-- Apply history: run on no database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- Replaces 20261214000110_dc_notice_kinds.sql:59 (latest body; changed lines marked).
create or replace function authz.notice_kinds() returns text[]
language sql immutable set search_path = '' as $$
  select array['task_new', 'task_assigned', 'booking_changed', 'review_returned', 'review_approved',
               'supplier_confirmed', 'task_completed', 'trip_cancelled', 'payment_reported', 'receipt_to_verify',
               'payment_to_approve', 'payment_to_record', 'payment_to_verify', 'payment_decided',
               'funding_to_approve', 'bank_details_to_approve', 'go_ahead_to_approve', 'go_ahead_decided',
               'cost_over_budget', 'fare_to_approve', 'fare_decided', 'expense_returned', 'supplier_bill_returned',
               'visa_result', 'tally_exception',
               -- Accounts phase 2 (20261204000430): 26-38, 34 dropped (Addendum L1).
               'refund_to_approve', 'refund_decided', 'refund_payout_due', 'refund_paid', 'document_to_release',
               'document_to_check', 'credit_note_to_release', 'supplier_refund_due', 'cancellation_to_approve',
               'flight_charges_to_enter', 'visa_cancel_decide', 'refund_to_request',
               -- Addendum L6 (20261204000440)
               'refund_shortfall',
               -- Accounts phase 3 (20261205000410): 40-46.
               'bill_held', 'write_off_to_approve', 'write_off_decided', 'message_failed', 'whatsapp_stopped',
               'boarding_pass_due', 'timer_stalled',
               -- Accounts phase 3 (20261205000800): 50-60 (53 and 55 unused).
               'change_to_approve', 'change_decided', 'reconfirm_supplier', 'change_not_possible', 'reconfirm_undo',
               'removal_charges_to_enter', 'contract_to_approve', 'contract_decided', 'contract_ending',
               -- DC (20261214000110): package approved, to the Purchase holder of each hotel task.
               'package_approved',
               -- B1R2 (20261228000600): moved work, to the person it was with.
               'task_moved_away']
$$;

-- Replaces 20261218000500_pa_notices.sql:149 (latest body; changed lines marked).
create or replace function authz.notice_link(p_kind text, p_deal uuid, p_task uuid, p_subject_kind text, p_subject_id uuid)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_route text;
begin
  case
    when p_kind = 'trip_cancelled' and p_task is null then
      return jsonb_build_object('kind', 'cancellation', 'id', p_deal);
    -- Accounts phase 3 (20261205000800): the Accounts row of a change applied by a change request (no task)
    -- opens the Deal's changes card.
    when p_kind = 'booking_changed' and p_task is null then
      return jsonb_build_object('kind', 'deal_changes', 'id', p_deal);
    when p_kind in ('task_new', 'task_assigned', 'booking_changed', 'trip_cancelled', 'payment_decided',
                    'go_ahead_decided', 'expense_returned', 'supplier_bill_returned',
                    'flight_charges_to_enter', 'visa_cancel_decide',
                    'task_moved_away') then  -- B1R2 (20261228000600)
      return jsonb_build_object('kind', 'task', 'id', p_task);
    when p_kind in ('review_returned', 'review_approved', 'supplier_confirmed', 'task_completed', 'visa_result') then
      return jsonb_build_object('kind', 'deal', 'id', p_deal);
    when p_kind = 'payment_reported' then
      return jsonb_build_object('kind', 'claim', 'id', p_subject_id);
    when p_kind = 'receipt_to_verify' then
      return jsonb_build_object('kind', 'accounts_deal', 'id', p_deal);
    when p_kind in ('payment_to_approve', 'funding_to_approve') then
      if p_subject_kind = 'supplier_payment' then
        select r.route into v_route from public.supplier_payment_requests r where r.id = p_subject_id;
      else
        select f.route into v_route from public.company_funding_requests f where f.id = p_subject_id;
      end if;
      if v_route = 'manager' then
        return jsonb_build_object('kind', 'approvals', 'id', p_subject_id);
      end if;
      return jsonb_build_object('kind', case when p_kind = 'funding_to_approve' then 'funding' else 'supplier_payment' end,
                                'id', p_subject_id);
    when p_kind in ('payment_to_record', 'payment_to_verify') then
      return jsonb_build_object('kind', 'supplier_payment', 'id', p_subject_id);
    -- Accounts phase 3 (20261205000800): 19 of a reconfirmation is approved on the Purchase task
    -- ("Reconfirm with supplier", R-G3).
    when p_kind = 'cost_over_budget' and p_subject_kind = 'reconfirmation' and p_task is not null then
      return jsonb_build_object('kind', 'task', 'id', p_task);
    -- PA (20261218000500): bank details are checked on the supplier's page, while its bank card is open
    -- (the condition of public.supplier_bank_card: approval effective, or a live approval-flow request of
    -- the supplier). Otherwise no link: the card is hidden there (review fix).
    when p_kind = 'bank_details_to_approve' then  -- PA (20261218000500)
      return (select case when authz.pa_effective()  -- PA (20261218000500)
                            or exists (select 1 from public.supplier_payment_requests p  -- PA (20261218000500)
                                       where p.supplier_id = r.supplier_id and p.approval_flow  -- PA (20261218000500)
                                         and p.status in ('pending', 'approved'))  -- PA (20261218000500)
                          then jsonb_build_object('kind', 'supplier', 'id', r.supplier_id) end  -- PA (20261218000500)
              from public.supplier_beneficiary_revisions r where r.id = p_subject_id);  -- PA (20261218000500)
    when p_kind in ('cost_over_budget', 'fare_to_approve') then  -- PA (20261218000500)
      return jsonb_build_object('kind', 'approvals', 'id', p_subject_id);
    when p_kind = 'go_ahead_to_approve' then
      return jsonb_build_object('kind', 'go_ahead', 'id', p_subject_id);
    when p_kind = 'fare_decided' then
      return jsonb_build_object('kind', 'flight_deal', 'id', p_deal);
    when p_kind = 'tally_exception' then
      return jsonb_build_object('kind', 'workspace_row', 'id', p_subject_id);
    -- Accounts phase 2 (20261204000430)
    when p_kind in ('refund_to_approve', 'refund_decided', 'refund_payout_due', 'refund_paid', 'refund_to_request') then
      return jsonb_build_object('kind', 'refund', 'id', p_subject_id);
    when p_kind in ('document_to_release', 'document_to_check', 'credit_note_to_release') then
      return jsonb_build_object('kind', 'customer_document', 'id', p_subject_id);
    when p_kind = 'supplier_refund_due' then
      return jsonb_build_object('kind', 'supplier_refund', 'id', p_subject_id);
    when p_kind = 'refund_shortfall' then  -- Addendum L6 (20261204000440): the Deal page dues card
      return jsonb_build_object('kind', 'deal', 'id', p_deal);
    -- Accounts phase 3 (20261205000410): 40 the Deal documents card, 41 / 42 small balances, 43 / 44 the Deal
    -- messages card, 45 the Flight task, 46 Settings > Customer messages (timer state).
    when p_kind = 'bill_held' then
      return jsonb_build_object('kind', 'deal_documents', 'id', p_deal);
    when p_kind in ('write_off_to_approve', 'write_off_decided') then
      return jsonb_build_object('kind', 'small_balances', 'id', p_subject_id);
    when p_kind in ('message_failed', 'whatsapp_stopped') then
      return jsonb_build_object('kind', 'deal_messages', 'id', p_deal);
    when p_kind = 'boarding_pass_due' then
      return jsonb_build_object('kind', 'task', 'id', p_task);
    when p_kind = 'timer_stalled' then
      return jsonb_build_object('kind', 'timer', 'id', p_subject_id);
    when p_kind = 'cancellation_to_approve' then
      return jsonb_build_object('kind', 'cancellation', 'id', p_subject_id);
    -- Accounts phase 3 (20261205000800): 50 and 58 the Manager's Approvals page; 51 and 54 the Deal's changes
    -- card; 52, 56 and 57 the department task; 59 and 60 the rate contract.
    when p_kind in ('change_to_approve', 'contract_to_approve') then
      return jsonb_build_object('kind', 'approvals', 'id', p_subject_id);
    when p_kind in ('change_decided', 'change_not_possible') then
      return jsonb_build_object('kind', 'deal_changes', 'id', p_deal);
    when p_kind in ('reconfirm_supplier', 'reconfirm_undo', 'removal_charges_to_enter') then
      return case when p_task is null then null else jsonb_build_object('kind', 'task', 'id', p_task) end;
    when p_kind in ('contract_decided', 'contract_ending') then
      return jsonb_build_object('kind', 'rate_contract', 'id', p_subject_id);
    -- DC (20261214000110): package_approved opens the hotel task.
    when p_kind = 'package_approved' then
      return case when p_task is null then null else jsonb_build_object('kind', 'task', 'id', p_task) end;
    else
      return null;
  end case;
end;
$$;

-- Replaces 20261218000500_pa_notices.sql:308 (latest body; changed lines marked).
create or replace function authz.notice_row_visible(c authz.notice_context, p_user uuid, p_kind text, p_entity uuid,
  p_deal_live boolean, p_deal_branch uuid, p_deal_owner uuid, p_has_task boolean, p_task_dept text,
  p_task_assignee uuid, p_route text, p_owner_qualifies boolean) returns boolean
-- No SET clause on purpose (inlining); no table read, no function call.
language sql immutable as $$
  select coalesce(c.active, false) and coalesce(p_deal_live, false)  -- QF (20261216000100): line split
    -- QF (20261216000100): never a notice whose page is a hidden area: supplier payments, funding and
    -- go-ahead (src/app/app/hidden-areas.ts). payment_to_approve and funding_to_approve routed to the Manager
    -- open Approvals, which no longer lists them (20261214000500), so they are left out on every route.
    and not (p_kind in ('payment_to_record', 'payment_to_verify', 'go_ahead_to_approve',  -- QF (20261216000100)
                        'payment_to_approve', 'funding_to_approve')                        -- QF (20261216000100)
             -- PA (20261218000500): approval-flow payment notices open live pages (Approvals, Accounts
             -- > Supplier payments); authz.notice_route gives them the route 'approval'.
             and p_route is distinct from 'approval')  -- PA (20261218000500)
    and coalesce(case  -- QF (20261216000100): was the end of the select line above
    when p_kind = 'task_new' then
      p_has_task and (p_entity::text || ':' || p_task_dept) = any (c.dept)
    -- Accounts phase 2 (20261204000430): widened trip_cancelled; task rows also reach the
    -- department queue while unassigned; Deal rows go to SO* and Accounts.
    when p_kind = 'trip_cancelled' then
      case when p_has_task then
        (p_task_assignee = p_user or p_task_assignee is null) and (p_entity::text || ':' || p_task_dept) = any (c.dept)
      else p_entity = any (c.acc)
        or (p_deal_branch is not null and not (p_entity = any (c.pfv)) and case
              when p_deal_owner = p_user then (p_entity::text || ':sales') = any (c.dept) or p_deal_branch = any (c.mgr_branches)
              else p_deal_branch = any (c.mgr_branches) and not coalesce(p_owner_qualifies, false) end) end
    -- Accounts phase 3 (20261205000800): 3 widened - the Accounts row of a change applied by a change request
    -- (no task): still Accounts of the entity (A + Purchase is not A).
    when p_kind = 'booking_changed' and not coalesce(p_has_task, false) then
      p_entity = any (c.acc)
    when p_kind in ('task_assigned', 'booking_changed') then
      p_has_task and p_task_assignee = p_user and (p_entity::text || ':' || p_task_dept) = any (c.dept)
    -- B1R2 (20261228000600): the person moved work was with, while they hold the role of the task's desk.
    when p_kind = 'task_moved_away' then  -- B1R2 (20261228000600)
      p_has_task and (p_entity::text || ':' || p_task_dept) = any (c.dept)  -- B1R2 (20261228000600)
    -- Accounts phase 3 (20261205000800): + 52, 57 (the task assignee, or the department queue while unassigned).
    -- DC (20261214000110): + package_approved (the hotel task assignee, or the Purchase queue while unassigned).
    when p_kind in ('expense_returned', 'supplier_bill_returned', 'flight_charges_to_enter', 'visa_cancel_decide',
                    'reconfirm_supplier', 'removal_charges_to_enter',
                    'package_approved') then
      p_has_task and (p_task_assignee = p_user or p_task_assignee is null)
      and (p_entity::text || ':' || p_task_dept) = any (c.dept)
    -- Accounts phase 3 (20261205000800): + 56 (its recorder or the assignee: still in the task's department).
    when p_kind in ('payment_decided', 'go_ahead_decided', 'reconfirm_undo') then
      p_has_task and (p_entity::text || ':' || p_task_dept) = any (c.dept)
    when p_kind = 'fare_decided' then
      (p_entity::text || ':flight') = any (c.dept)
    -- Addendum L6 (20261204000440): the Accounts exception owner (still Accounts of the entity) or SO*.
    when p_kind = 'refund_shortfall' then
      p_entity = any (c.acc)
      or (p_deal_branch is not null and not (p_entity = any (c.pfv)) and case
            when p_deal_owner = p_user then (p_entity::text || ':sales') = any (c.dept) or p_deal_branch = any (c.mgr_branches)
            else p_deal_branch = any (c.mgr_branches) and not coalesce(p_owner_qualifies, false) end)
    when p_kind in ('review_returned', 'review_approved', 'supplier_confirmed', 'task_completed', 'visa_result',
                    'refund_to_request')
         or (p_kind = 'refund_paid' and p_route is distinct from 'requester') then
      p_deal_branch is not null and not (p_entity = any (c.pfv)) and case
        when p_deal_owner = p_user then
          (p_entity::text || ':sales') = any (c.dept) or p_deal_branch = any (c.mgr_branches)
        else p_deal_branch = any (c.mgr_branches) and not coalesce(p_owner_qualifies, false) end
    -- The requester (the Sales owner, or the branch Manager of a Deal without one): still Sales or a branch Manager.
    -- Accounts phase 3 (20261205000800): + 51, 54 (the requester and SO* of a change request).
    when p_kind in ('refund_decided', 'refund_paid', 'change_decided', 'change_not_possible') then
      not (p_entity = any (c.pfv))
      and ((p_entity::text || ':sales') = any (c.dept) or p_deal_branch = any (c.mgr_branches))
    when p_kind in ('payment_reported', 'receipt_to_verify', 'payment_to_record', 'payment_to_verify',
                    'go_ahead_to_approve', 'tally_exception',
                    'refund_payout_due', 'document_to_release', 'document_to_check', 'credit_note_to_release',
                    'supplier_refund_due') then
      p_entity = any (c.acc)
    when p_kind in ('payment_to_approve', 'funding_to_approve') then
      case when p_route in ('manager', 'approval')  -- PA (20261218000500)
           then p_deal_branch = any (c.mgr_branches) and not (p_entity = any (c.purchase))
           else p_entity = any (c.acc) end
    -- Accounts phase 3 (20261205000800): + 50 (still an Approver: a branch Manager of the Deal's branch, or - marker
    -- 'entity', LD37 - a Manager of the entity; never with Purchase / Flight / Visa).
    when p_kind in ('refund_to_approve', 'change_to_approve') then
      not (p_entity = any (c.pfv))
      and (p_deal_branch = any (c.mgr_branches)
           or (p_route = 'entity' and (p_entity::text || ':manager') = any (c.dept)))
    when p_kind = 'cancellation_to_approve' then
      p_deal_branch = any (c.mgr_branches) and not (p_entity = any (c.pfv))
    when p_kind = 'bank_details_to_approve' then
      (p_entity::text || ':manager') = any (c.dept) or p_entity = any (c.acc)  -- PA (20261218000500)
    when p_kind = 'cost_over_budget' then
      p_deal_branch = any (c.mgr_branches)
    when p_kind = 'fare_to_approve' then
      p_deal_branch = any (c.mgr_branches) and not (p_entity = any (c.purchase))
    -- Accounts phase 3 (20261205000410)
    -- 40, 42: still Accounts of the entity (A + Purchase is not A: c.acc excludes it).
    when p_kind in ('bill_held', 'write_off_decided') then
      p_entity = any (c.acc)
    -- 41: still an Approver - a branch Manager of the Deal's branch, or (marker 'entity', LD37) a Manager of the entity.
    when p_kind = 'write_off_to_approve' then
      not (p_entity = any (c.pfv))
      and (p_deal_branch = any (c.mgr_branches)
           or (p_route = 'entity' and (p_entity::text || ':manager') = any (c.dept)))
    -- 43, 44: still SO* of the Deal.
    when p_kind in ('message_failed', 'whatsapp_stopped') then
      p_deal_branch is not null and not (p_entity = any (c.pfv)) and case
        when p_deal_owner = p_user then (p_entity::text || ':sales') = any (c.dept) or p_deal_branch = any (c.mgr_branches)
        else p_deal_branch = any (c.mgr_branches) and not coalesce(p_owner_qualifies, false) end
    -- 45: still the Flight task assignee, or a Flight holder while the task is unassigned.
    when p_kind = 'boarding_pass_due' then
      p_has_task and (p_task_assignee = p_user or p_task_assignee is null)
      and (p_entity::text || ':flight') = any (c.dept)
    -- 46: still a Super Admin of the entity.
    when p_kind = 'timer_stalled' then
      (p_entity::text || ':super_admin') = any (c.dept)
    -- Accounts phase 3 (20261205000800): rate contracts (P, M, A only; Addendum L2: a Manager with Flight or Visa
    -- does not read or approve them).
    -- 58: still a Manager of the entity without Purchase / Flight / Visa.
    when p_kind = 'contract_to_approve' then
      (p_entity::text || ':manager') = any (c.dept) and not (p_entity = any (c.pfv))
    -- 59: the enterer, still Purchase of the entity.
    when p_kind = 'contract_decided' then
      (p_entity::text || ':purchase') = any (c.dept)
    -- 60: still Purchase, or a Manager without Purchase / Flight / Visa.
    when p_kind = 'contract_ending' then
      (p_entity::text || ':purchase') = any (c.dept)
      or ((p_entity::text || ':manager') = any (c.dept) and not (p_entity = any (c.pfv)))
    else false
  end, false)
$$;

-- Replaces 20261227000100_b1r1_task_move.sql:105 (latest body; changed lines marked).
create or replace function public.purchase_task_reassign(p_task_id uuid, p_expected_assignee uuid, p_to_user_id uuid, p_reason text)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_from uuid;
  v_uid uuid := (select auth.uid());
  -- B1R1 (20261227000100): the reason, trimmed of spaces, tabs and line breaks.
  v_reason text := nullif(btrim(coalesce(p_reason, ''), E' \t\r\n'), '');
  v_finished boolean;  -- B1R1 (20261227000100)
begin
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id for update;
  if v_task.id is null or not authz.can_manage_purchase_task(v_task.id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Flight build (20261201000110): flight groups move through flight_group_reassign.
  if v_task.department = 'flight' then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if authz.deployment_environment() = 'unset' then
    raise exception 'environment_unset' using errcode = '55000';
  end if;
  if p_to_user_id is null or p_expected_assignee is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  -- B1R1 (20261227000100): booked Purchase work and completed Visa work move with a
  -- reason; work in progress moves as before, the reason optional.
  v_finished := (v_task.department = 'purchase' and v_task.status = 'supplier_confirmed')
                or (v_task.department = 'visa' and v_task.status = 'completed');
  if v_task.status <> 'in_progress' and not v_finished then
    raise exception 'task_conflict' using errcode = 'PT409';
  end if;
  if v_finished and v_task.closed_state is not null then
    raise exception 'not_ready' using errcode = '55000', hint = 'task_closed';
  end if;
  if (v_finished and v_reason is null) or (v_reason is not null and length(v_reason) not between 10 and 300) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end if;
  -- B1R1 (20261227000100): a repeat of a committed move answers existing, in every state that can move.
  if v_task.assignee_user_id = p_to_user_id then
    return jsonb_build_object('taskId', v_task.id, 'outcome', 'existing');
  end if;
  if v_task.assignee_user_id is distinct from p_expected_assignee then
    raise exception 'task_conflict' using errcode = 'PT409';
  end if;
  -- Batch 6: the new assignee holds the active role of the task's department
  -- (for a Purchase task the same rule as authz.is_active_purchase_person).
  if not authz.is_active_department_person(p_to_user_id, v_task.legal_entity_id, v_task.department) then
    raise exception 'invalid_input' using errcode = '22023';
  end if;

  v_from := v_task.assignee_user_id;
  perform set_config('authz.task_transition', 'reassign', true);
  update public.fulfilment_tasks t set assignee_user_id = p_to_user_id, updated_at = now() where t.id = v_task.id;
  perform set_config('authz.task_transition', '', true);
  -- Batch 6: the Deal assignment follows the task's department (kind
  -- 'purchase', 'flight' or 'visa', as purchase_task_claim, flight_task_claim
  -- and visa_task_claim record it). A Purchase task keeps the previous call.
  if not v_finished then  -- B1R1 (20261227000100)
    if v_task.department = 'purchase' then
      perform authz.end_purchase_assignment(v_task.deal_id, v_from);
    else
      -- The previous assignee's assignment of this department ends unless they
      -- still hold another in-progress task of the same department on the Deal.
      update public.deal_assignments a set ended_at = now()
      where a.deal_id = v_task.deal_id and a.user_id = v_from and a.assignment_kind = v_task.department
        and a.ended_at is null
        and not exists (
          select 1 from public.fulfilment_tasks t
          where t.deal_id = v_task.deal_id and t.assignee_user_id = v_from and t.status = 'in_progress'
            and t.department = v_task.department
        );
    end if;
  else
    -- B1R1 (20261227000100): for booked or finished work the previous holder's assignment
    -- ends when they hold no open task of this department on the Deal.
    update public.deal_assignments a set ended_at = now()
    where a.deal_id = v_task.deal_id and a.user_id = v_from and a.assignment_kind = v_task.department
      and a.ended_at is null
      and not exists (
        select 1 from public.fulfilment_tasks t
        where t.deal_id = v_task.deal_id and t.assignee_user_id = v_from and t.department = v_task.department
          and t.closed_state is null and t.status in ('in_progress', 'supplier_confirmed', 'completed'));
  end if;
  insert into public.deal_assignments (deal_id, legal_entity_id, user_id, assignment_kind, assigned_by)
  values (v_task.deal_id, v_task.legal_entity_id, p_to_user_id, v_task.department, v_uid)
  on conflict (deal_id, user_id, assignment_kind) where ended_at is null do nothing;
  -- B1R2 (20261228000600): the person the work was with is told.
  if v_from is not null then
    perform authz.notice_write('task_moved_away', array[v_from], v_task.legal_entity_id, v_task.branch_id,
      v_task.deal_id, v_task.id, 'task', v_task.id,
      jsonb_build_object('department', v_task.department, 'serviceType', v_task.service_purpose,
                         'serviceName', authz.notice_service_name(v_task.id)),
      'task_moved_away:' || v_task.id || ':' || v_from || ':' || pg_current_xact_id()::text, null);
  end if;

  perform authz.write_audit('fulfilment.task_reassigned', v_task.legal_entity_id, v_task.branch_id,
    -- B1R1 (20261227000100): the reason and the status the task has.
    'fulfilment_task', v_task.id, v_reason,
    jsonb_build_object('dealId', v_task.deal_id, 'fromUserId', v_from, 'toUserId', p_to_user_id, 'status', v_task.status));
  return jsonb_build_object('taskId', v_task.id, 'outcome', 'created');
end;
$$;

-- Replaces 20261227000100_b1r1_task_move.sql:205 (latest body; changed lines marked).
create or replace function public.flight_group_reassign(
  p_deal_id uuid, p_expected_assignee uuid, p_to_user_id uuid, p_reason text, p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_uid uuid := (select auth.uid());
  v_reason text := authz.flight_norm_text(p_reason);
  v_task public.fulfilment_tasks%rowtype;
  v_moved uuid[] := '{}'::uuid[];
  v_from uuid[] := '{}'::uuid[];
  v_payload jsonb;
  v_replay jsonb;
  v_result jsonb;
  v_first uuid;
  v_mode text;  -- B1R1 (20261227000100)
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null or not authz.is_branch_sales_manager(p_deal_id) or authz.holds_role('flight', v_deal.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  perform authz.flight_refuse_gate(p_deal_id);
  if p_expected_assignee is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'expectedAssignee';
  end if;
  if p_to_user_id is null or not authz.is_active_department_person(p_to_user_id, v_deal.legal_entity_id, 'flight') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'toUserId';
  end if;
  if v_reason is null or length(v_reason) not between 10 and 300 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end if;
  v_payload := jsonb_build_object('dealId', p_deal_id, 'expectedAssignee', p_expected_assignee, 'toUserId', p_to_user_id,
    'reason', v_reason);
  v_replay := authz.flight_replay(v_deal.legal_entity_id, p_request_id, 'flight_group_reassign', v_payload);
  if v_replay is not null then
    return v_replay;
  end if;
  perform authz.flight_lock_group(p_deal_id);
  -- 20261201000160: a duplicate that raced the first call returns its stored result.
  v_replay := authz.flight_replay(v_deal.legal_entity_id, p_request_id, 'flight_group_reassign', v_payload);
  if v_replay is not null then
    return v_replay;
  end if;
  -- B1R1 (20261227000100): a group in progress moves as before; a group with no flight
  -- in progress whose open flights are completed moves those.
  v_mode := case
    when exists (select 1 from public.fulfilment_tasks t
                 where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'in_progress') then 'in_progress'
    when exists (select 1 from public.fulfilment_tasks t
                 where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'completed'
                   and t.closed_state is null) then 'completed'
    end;
  if v_mode is null then
    raise exception 'not_ready' using errcode = '55000';
  end if;
  -- Every in-progress task is held by the expected person (or already by the
  -- new one: a group split by the old per-task claims is joined this way).
  if exists (select 1 from public.fulfilment_tasks t
             where t.deal_id = p_deal_id and t.department = 'flight'
               and t.status = v_mode and (v_mode = 'in_progress' or t.closed_state is null)  -- B1R1 (20261227000100)
               and t.assignee_user_id not in (p_expected_assignee, p_to_user_id)) then
    raise exception 'task_conflict' using errcode = 'PT409';
  end if;
  select t.id into v_first from public.fulfilment_tasks t join public.service_items i on i.id = t.service_item_id
  where t.deal_id = p_deal_id and t.department = 'flight' order by i.item_no, t.id limit 1;

  perform set_config('authz.task_transition', 'reassign', true);
  for v_task in
    select t.* from public.fulfilment_tasks t join public.service_items i on i.id = t.service_item_id
    where t.deal_id = p_deal_id and t.department = 'flight'
      and (t.status = v_mode and (v_mode = 'in_progress' or t.closed_state is null)
           -- B1R1 (20261227000100): open finished flights of the expected person move with the group.
           or (v_mode = 'in_progress' and t.status = 'completed' and t.closed_state is null
               and t.assignee_user_id = p_expected_assignee))
      and t.assignee_user_id is distinct from p_to_user_id
    order by i.item_no, t.id
  loop
    update public.fulfilment_tasks t set assignee_user_id = p_to_user_id, updated_at = now() where t.id = v_task.id;
    v_moved := v_moved || v_task.id;
    if not (v_task.assignee_user_id = any (v_from)) then
      v_from := v_from || v_task.assignee_user_id;
    end if;
    perform authz.write_audit('fulfilment.task_reassigned', v_task.legal_entity_id, v_task.branch_id,
      'fulfilment_task', v_task.id, v_reason,
      jsonb_build_object('dealId', p_deal_id, 'fromUserId', v_task.assignee_user_id, 'toUserId', p_to_user_id,
        'group', true, 'status', v_task.status));  -- B1R1 (20261227000100)
    -- B1R2 (20261228000600): the person the work was with is told.
    if v_task.assignee_user_id is not null then
      perform authz.notice_write('task_moved_away', array[v_task.assignee_user_id], v_task.legal_entity_id, v_task.branch_id,
        v_task.deal_id, v_task.id, 'task', v_task.id,
        jsonb_build_object('department', v_task.department, 'serviceType', v_task.service_purpose,
                           'serviceName', authz.notice_service_name(v_task.id)),
        'task_moved_away:' || v_task.id || ':' || v_task.assignee_user_id || ':' || pg_current_xact_id()::text, null);
    end if;
  end loop;
  perform set_config('authz.task_transition', '', true);

  if cardinality(v_moved) > 0 then
    update public.deal_assignments a set ended_at = now()
    where a.deal_id = p_deal_id and a.assignment_kind = 'flight' and a.user_id = any (v_from) and a.ended_at is null
      and not exists (select 1 from public.fulfilment_tasks t
                      where t.deal_id = p_deal_id and t.department = 'flight' and t.status = 'in_progress'
                        and t.assignee_user_id = a.user_id);
    insert into public.deal_assignments (deal_id, legal_entity_id, user_id, assignment_kind, assigned_by)
    values (p_deal_id, v_deal.legal_entity_id, p_to_user_id, 'flight', v_uid)
    on conflict (deal_id, user_id, assignment_kind) where ended_at is null do nothing;
    perform authz.write_audit('flight.group_reassigned', v_deal.legal_entity_id, v_deal.branch_id,
      'fulfilment_task', v_first, v_reason,
      jsonb_build_object('dealId', p_deal_id, 'taskIds', to_jsonb(v_moved), 'fromUserIds', to_jsonb(v_from),
        'toUserId', p_to_user_id, 'status', v_mode));  -- B1R1 (20261227000100)
  end if;

  v_result := jsonb_build_object('dealId', p_deal_id, 'taskIds', to_jsonb(v_moved), 'toUserId', p_to_user_id,
    'outcome', case when cardinality(v_moved) = 0 then 'existing' else 'updated' end);
  return authz.flight_remember(v_deal.legal_entity_id, p_request_id, 'flight_group_reassign', v_payload, v_result);
end;
$$;

commit;
