-- TripNavigate CRM - notices of closed areas (issues batch 1, QF "Dead notices").
--
-- Plan: docs/implementation/crm-issues-2026-12-12/plan.md, Batch 1 row
-- "Dead notices"; findings in verify-queues.md (live: 4 open notices for 2
-- Accounts people from 19 November, 2 payment requests and 2 funding
-- requests, whose links open pages the declutter closed).
--
-- What changes:
--   1. staff_notices.resolved_reason allows one more value, 'area_closed' (the
--      notice was closed because its page is a hidden area). The inline check
--      of 20261203000400_notices_schema.sql:162 is replaced by a named check
--      with the same six values plus 'area_closed'. The table guard
--      (authz.staff_notices_guard) already allows resolved_at and
--      resolved_reason to be set once.
--   2. One data change: every open notice (resolved_at is null) of a kind
--      whose page is a hidden area is resolved now with reason 'area_closed':
--      payment_to_record, payment_to_verify, go_ahead_to_approve (link kinds
--      'supplier_payment', 'go_ahead'), and payment_to_approve and
--      funding_to_approve on every route (link kinds 'supplier_payment',
--      'funding'; routed to the Manager they link to Approvals, which no longer
--      lists supplier payments or funding since
--      20261214000500_dc_manager_approvals_narrow.sql, so that link is dead
--      too). Nothing else of the row changes; no row is deleted. One
--      notice.resolved audit row per resolved group (company, branch, subject,
--      kind), with details {kind, reason, count}, the shape the resolvers write
--      (authz.notice_resolve, 20261203000450_notices_review_fixes.sql:116), and
--      the reason text below.
--   3. From now on such notices are never shown, counted, pushed or marked:
--      authz.notice_row_visible (replaces 20261214000110_dc_notice_kinds.sql:192;
--      body copied, changed lines marked "QF (20261216000100)") refuses the
--      same five kinds. That one function is the access
--      re-check of every read: public.notice_inbox, authz.notice_visible_unread
--      (the bell counts), public.notice_history, authz.staff_notice_visible
--      (own-row select policy, push dispatch, notice_mark). No other body changes.
--      The writers are unchanged: while the old money-out commands still run
--      (payments_tracking Off) their notices are written and stay hidden.
--
-- Why in the database and not only in the app: the bell counts (unreadCount,
-- urgentCount) come from authz.notice_counts on every inbox answer; a filter in
-- the app could hide the rows but not the numbers.
--
-- Hidden areas are listed in src/app/app/hidden-areas.ts (app). The kinds above
-- are the notice kinds authz.notice_link sends to /app/accounts/supplier-payments,
-- /app/accounts/funding and /app/accounts/go-ahead. Reopening one of those
-- areas needs a NEW migration that takes its kinds out of the rule.
--
-- Records: the resolved rows keep every other column; their audit history
-- gains the notice.resolved rows. Reading never wrote audit rows and still does not.
--
-- Rollback (forward-only): a NEW migration restoring the notice_row_visible
-- body of 20261214000110 brings unresolved notices of these kinds back; the
-- rows resolved here stay resolved (this migration is not undone). While the
-- areas stay closed the old commands may still write these kinds; they stay
-- unresolved and hidden, so a migration that reopens an area must first
-- resolve or age out what piled up, or every one of them shows at once.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Resolved reason 'area_closed'
-- ===========================================================================

do $$
declare
  v_name text;
begin
  -- The inline check of 20261203000400 has a generated name: find it by its definition.
  for v_name in
    select c.conname from pg_constraint c
    where c.conrelid = 'public.staff_notices'::regclass and c.contype = 'c'
      and pg_get_constraintdef(c.oid) like '%resolved_reason%'
      and pg_get_constraintdef(c.oid) like '%handled_by_other%'
  loop
    execute format('alter table public.staff_notices drop constraint %I', v_name);
  end loop;
end;
$$;

alter table public.staff_notices add constraint staff_notices_resolved_reason_check
  check (resolved_reason in ('acted', 'taken', 'handled_by_other', 'reassigned', 'revised', 'superseded',
                             'area_closed'));  -- QF (20261216000100)

-- ===========================================================================
-- 2. Resolve the open notices of closed areas (one audit row per group)
-- ===========================================================================

do $$
declare
  v_groups jsonb;
  g jsonb;
begin
  -- One statement (a data-modifying WITH cannot feed a loop cursor): resolve, then group what was resolved.
  with target as (
    select n.id from public.staff_notices n
    where n.resolved_at is null
      -- The same five kinds as the access re-check in section 3 (every route).
      and n.kind in ('payment_to_record', 'payment_to_verify', 'go_ahead_to_approve', 'payment_to_approve', 'funding_to_approve')
    order by n.id for update),
  done as (
    update public.staff_notices n set resolved_at = now(), resolved_reason = 'area_closed'
    from target where n.id = target.id
    returning n.legal_entity_id, n.branch_id, n.subject_kind, n.subject_id, n.kind),
  grouped as (
    select d.legal_entity_id, d.branch_id, d.subject_kind, d.subject_id, d.kind, count(*)::integer as n
    from done d
    group by d.legal_entity_id, d.branch_id, d.subject_kind, d.subject_id, d.kind)
  select coalesce(jsonb_agg(to_jsonb(x) order by x.legal_entity_id, x.subject_kind, x.subject_id, x.kind), '[]'::jsonb)
  into v_groups from grouped x;

  for g in select e from jsonb_array_elements(v_groups) e loop
    perform authz.write_audit('notice.resolved', (g ->> 'legal_entity_id')::uuid, (g ->> 'branch_id')::uuid,
      g ->> 'subject_kind', (g ->> 'subject_id')::uuid,
      'Issues batch 1 (QF): the notice links to an area the declutter closed; resolved by migration 20261216000100',
      jsonb_build_object('kind', g ->> 'kind', 'reason', 'area_closed', 'count', (g ->> 'n')::integer));
  end loop;
end;
$$;

-- ===========================================================================
-- 3. Access re-check (body of 20261214000110; lines marked "QF (20261216000100)")
-- ===========================================================================

-- authz.notice_row_visible (replaces 20261214000110_dc_notice_kinds.sql:192).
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
                        'payment_to_approve', 'funding_to_approve'))                       -- QF (20261216000100)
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
      case when p_route = 'manager'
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
      (p_entity::text || ':manager') = any (c.dept)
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
