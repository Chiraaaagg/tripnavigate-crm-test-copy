-- TripNavigate CRM - payment approval (PA), migration 7 of 7: notices.
--
-- Contract: docs/implementation/crm-issues-2026-12-12/contract-batch3-payments.md
-- section 6.8. No new notice kind; no amount in any notice.
--
-- Re-created (copied from the newest definition at build time; sorted search
-- of all migrations on 16 December 2026; changed lines marked
-- "PA (20261218000500)"):
--   authz.notices_on_supplier_payment  from 20261203000450_notices_review_fixes.sql:478-520
--     approval_flow rows only: approved -> paid writes payment_decided (status
--     paid) to the requester and no payment_to_verify; paid -> approved (a
--     cancelled payment) writes payment_to_record to Accounts again; approved
--     -> returned tells the requester (payment_decided, returned). Their
--     payment_to_approve and payment_to_record params carry status 'approval'
--     (status is an allowed key of authz.notice_params_ok; payment_decided
--     overwrites it with the decision). Legacy rows unchanged.
--   authz.notices_on_bank_revision     from 20261203000450_notices_review_fixes.sql:548-574
--     while approval is effective the recipients are Accounts (not the person
--     who typed the details); otherwise the Managers, as before.
--   authz.notice_link                  from 20261214000110_dc_notice_kinds.sql:84-172
--     bank_details_to_approve opens the supplier ({ kind: 'supplier', id }) while its
--     bank card is open (approval effective or a live request); otherwise no link.
--   authz.notice_row_visible           from 20261216000100_qf_resolve_closed_area_notices.sql:125-250
--     (contract 6.8 names 20261214000110; issues batch 1 re-created it since).
--     bank_details_to_approve is also visible to Accounts of the company.
-- Deviation from contract 6.8 (needed because of batch 1, 20261216000100): that
-- migration hides payment_to_approve, payment_to_record (and three more kinds)
-- on every route, which would hide every notice of the approval flow. Two more
-- bodies are re-created so the route of an approval-flow notice reads
-- 'approval' and those notices stay visible; legacy ones stay hidden:
--   authz.notice_route                 from 20261204000430_notices_phase2.sql:295-299
--   authz.staff_notice_visible         from 20261205000800_notices_phase3b.sql:393-433
--
-- Rollback (forward-only): a NEW migration restoring the earlier bodies.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Writers
-- ===========================================================================

-- Replaces 20261203000450_notices_review_fixes.sql:478-520.
create or replace function authz.notices_on_supplier_payment() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_branch uuid;
  v_department text;
  v_params jsonb;
  v_route uuid[];
begin
  select d.branch_id into v_branch from public.deals d where d.id = new.deal_id;
  select t.department into v_department from public.fulfilment_tasks t where t.id = new.task_id;
  v_params := jsonb_build_object('refNo', new.ref_no, 'department', v_department)
    -- PA (20261218000500): the marker that keeps approval-flow notices visible (authz.notice_route). It is a
    -- status, because authz.notice_params_ok allows only the template keys; payment_decided overwrites it below.
    || case when new.approval_flow then jsonb_build_object('status', 'approval') else '{}'::jsonb end;  -- PA (20261218000500)

  if tg_op = 'UPDATE' then
    if old.status = 'pending' then
      perform authz.notice_resolve('sp:' || new.id || ':approve', 'acted');
    elsif old.status = 'approved' then
      perform authz.notice_resolve('sp:' || new.id || ':record', 'acted');
    elsif old.status = 'paid' then
      perform authz.notice_resolve('sp:' || new.id || ':verify', 'acted');
    end if;
  end if;

  if new.status = 'pending' and tg_op = 'INSERT' then
    v_route := case when new.route = 'manager'
                    then array(select authz.notice_branch_manager_recipients(new.legal_entity_id, v_branch))
                    else array(select authz.notice_accounts_recipients(new.legal_entity_id)) end;
    perform authz.notice_write('payment_to_approve', v_route, new.legal_entity_id, v_branch, new.deal_id, new.task_id,
      'supplier_payment', new.id, v_params, 'sp:' || new.id || ':approve', 'sp:' || new.id || ':approve');
  elsif new.approval_flow and tg_op = 'UPDATE' and old.status = 'paid' and new.status = 'approved' then  -- PA (20261218000500)
    -- PA (20261218000500): the payment was cancelled; Accounts records it again.
    perform authz.notice_write('payment_to_record', array(select authz.notice_accounts_recipients(new.legal_entity_id)),  -- PA (20261218000500)
      new.legal_entity_id, v_branch, new.deal_id, new.task_id, 'supplier_payment', new.id, v_params,  -- PA (20261218000500)
      'sp:' || new.id || ':record:' || new.row_version, 'sp:' || new.id || ':record');  -- PA (20261218000500)
  elsif new.status = 'approved' and tg_op = 'UPDATE' then
    perform authz.notice_write('payment_to_record', array(select authz.notice_accounts_recipients(new.legal_entity_id)),
      new.legal_entity_id, v_branch, new.deal_id, new.task_id, 'supplier_payment', new.id, v_params,
      'sp:' || new.id || ':record', 'sp:' || new.id || ':record');
  elsif new.status = 'paid' and tg_op = 'UPDATE' and not new.approval_flow then  -- PA (20261218000500): Accounts' record finishes it
    perform authz.notice_write('payment_to_verify',
      array_remove(array(select authz.notice_accounts_recipients(new.legal_entity_id)), new.recorded_by),
      new.legal_entity_id, v_branch, new.deal_id, new.task_id, 'supplier_payment', new.id, v_params,
      'sp:' || new.id || ':verify', 'sp:' || new.id || ':verify');
  end if;

  if tg_op = 'UPDATE' and old.status = 'pending' and new.status in ('approved', 'returned') then
    perform authz.notice_write('payment_decided', array[new.requested_by], new.legal_entity_id, v_branch, new.deal_id,
      new.task_id, 'supplier_payment', new.id, v_params || jsonb_build_object('status', new.status),
      'sp:' || new.id || ':' || new.status, null);
  -- PA (20261218000500): an approved request returned by the Manager, and a paid one, tell the requester.
  elsif new.approval_flow and tg_op = 'UPDATE' and old.status = 'approved' and new.status = 'returned' then  -- PA (20261218000500)
    perform authz.notice_write('payment_decided', array[new.requested_by], new.legal_entity_id, v_branch, new.deal_id,  -- PA (20261218000500)
      new.task_id, 'supplier_payment', new.id, v_params || jsonb_build_object('status', 'returned'),  -- PA (20261218000500)
      'sp:' || new.id || ':returned', null);  -- PA (20261218000500)
  elsif new.approval_flow and tg_op = 'UPDATE' and old.status = 'approved' and new.status = 'paid' then  -- PA (20261218000500)
    perform authz.notice_write('payment_decided', array[new.requested_by], new.legal_entity_id, v_branch, new.deal_id,  -- PA (20261218000500)
      new.task_id, 'supplier_payment', new.id, v_params || jsonb_build_object('status', 'paid'),  -- PA (20261218000500)
      'sp:' || new.id || ':paid:' || new.row_version, null);  -- PA (20261218000500)
  end if;
  return null;
end;
$$;

-- Replaces 20261203000450_notices_review_fixes.sql:548-574.
create or replace function authz.notices_on_bank_revision() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  r record;
  v_on_hold boolean;
begin
  if tg_op = 'INSERT' then
    -- A newer revision supersedes the open notices of the older ones.
    for r in
      select x.id from public.supplier_beneficiary_revisions x
      where x.supplier_id = new.supplier_id and x.id <> new.id and x.revision_no < new.revision_no
        and exists (select 1 from public.staff_notices n where n.shared_key = 'bank:' || x.id and n.resolved_at is null)
      order by x.revision_no
    loop
      perform authz.notice_resolve('bank:' || r.id, 'superseded');
    end loop;
    v_on_hold := exists (select 1 from public.supplier_payment_requests p
                         where p.supplier_id = new.supplier_id and p.status in ('pending', 'approved'));
    -- PA (20261218000500): under supplier payment approval Accounts checks bank details.
    perform authz.notice_write('bank_details_to_approve',
      array_remove(case when authz.pa_effective()  -- PA (20261218000500)
                        then array(select authz.notice_accounts_recipients(new.legal_entity_id))  -- PA (20261218000500)
                        else array(select authz.notice_entity_manager_recipients(new.legal_entity_id)) end,  -- PA (20261218000500)
                   new.created_by),
      new.legal_entity_id, null, null, null, 'bank_revision', new.id,
      case when v_on_hold then jsonb_build_object('status', 'on_hold') else '{}'::jsonb end,
      'bank:' || new.id, 'bank:' || new.id);
  else
    perform authz.notice_resolve('bank:' || new.id, 'acted');
  end if;
  return null;
end;
$$;

-- ===========================================================================
-- 2. Link
-- ===========================================================================

-- Replaces 20261214000110_dc_notice_kinds.sql:84-172.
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
                    'flight_charges_to_enter', 'visa_cancel_decide') then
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

-- ===========================================================================
-- 3. Visibility
-- ===========================================================================

-- Replaces 20261204000430_notices_phase2.sql:295-299. An approval-flow payment
-- notice (params status 'approval') has the route 'approval'.
create or replace function authz.notice_route(p_kind text, p_params jsonb, p_sp_route text, p_cf_route text) returns text
language sql immutable as $$
  select case when p_params ->> 'status' = 'approval'  -- PA (20261218000500)
              and p_kind in ('payment_to_approve', 'payment_to_record') then 'approval'  -- PA (20261218000500)
              else coalesce(p_sp_route, p_cf_route,
                            case when p_kind in ('refund_to_approve', 'refund_paid') then p_params ->> 'status' end) end  -- PA (20261218000500)
$$;

-- Replaces 20261205000800_notices_phase3b.sql:393-433.
create or replace function authz.staff_notice_visible(p_user uuid, p_kind text, p_entity uuid, p_deal uuid, p_task uuid,
  p_subject_kind text, p_subject_id uuid) returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  v_ctx authz.notice_context := authz.notice_context(p_user);
  v_deal public.deals%rowtype;
  v_task public.fulfilment_tasks%rowtype;
  v_route text;
begin
  if p_user is null or not coalesce(v_ctx.active, false) then
    return false;
  end if;
  if p_deal is not null then
    select * into v_deal from public.deals d where d.id = p_deal;
  end if;
  if p_task is not null then
    select * into v_task from public.fulfilment_tasks t where t.id = p_task;
    -- Accounts phase 3 (20261205000800, Addendum L9): no work notice for a closed task.
    if v_task.closed_state is not null and authz.notice_task_work_kind(p_kind) then
      return false;
    end if;
  end if;
  if p_subject_kind = 'supplier_payment' then
    select case when r.approval_flow then 'approval' else r.route end into v_route  -- PA (20261218000500)
    from public.supplier_payment_requests r where r.id = p_subject_id;
  elsif p_subject_kind = 'funding' then
    select f.route into v_route from public.company_funding_requests f where f.id = p_subject_id;
  elsif p_kind in ('refund_to_approve', 'refund_paid', 'write_off_to_approve',
                   'change_to_approve') then  -- Accounts phase 3 (20261205000800): + 50
    -- Accounts phase 2 (20261204000430): the marker the row was written with.
    select n.params ->> 'status' into v_route from public.staff_notices n
    where n.recipient_user_id = p_user and n.kind = p_kind and n.subject_kind = p_subject_kind and n.subject_id = p_subject_id
    order by n.seq limit 1;
  end if;
  return authz.notice_row_visible(v_ctx, p_user, p_kind, p_entity,
    p_deal is null or (v_deal.id is not null and v_deal.removed_at is null),
    v_deal.branch_id, v_deal.owner_user_id, v_task.id is not null, v_task.department, v_task.assignee_user_id, v_route,
    case when authz.notice_so_kind(p_kind)
              and v_deal.owner_user_id is distinct from p_user and v_deal.branch_id = any (v_ctx.mgr_branches)
         then authz.notice_deal_has_sales_owner(v_deal.id) end);
end;
$$;

-- Replaces 20261216000100_qf_resolve_closed_area_notices.sql:125-250.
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

commit;
