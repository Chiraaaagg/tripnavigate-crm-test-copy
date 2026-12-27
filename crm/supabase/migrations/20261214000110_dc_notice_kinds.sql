-- TripNavigate CRM - declutter notice kind package_approved (DC0, DB-L).
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-contract.md
-- section 6.1 ("Notice kinds") and build-plan.md section 4.
--
-- What changes:
--   1. New notice kind package_approved: "Package approved. You may book all
--      N hotels." (wording lives in src/modules/notices/contracts.ts, lead).
--      Recipients: for each open hotel task of the approved booking version
--      (department purchase, service purpose hotel, closed_state null, not yet
--      supplier confirmed, current version = the approved one), the task
--      assignee, else the Purchase holders of the entity (the department
--      queue, authz.notice_task_or_queue). Params: department 'purchase',
--      serviceType 'hotel', versionNo, status = N (the number of hotel tasks
--      of the version this approval releases: open, not started or in
--      progress, exactly the tasks that are told; a whole number, as
--      contract_ending's days). No
--      amount and no name: Purchase never sees selling price, margin or
--      customer payments. Not a money kind. Normal priority. Links to the
--      task. Dedup package_approved:<version>:<review row version>:<task> (a
--      second approval after a return tells them again); shared key
--      package_approved:<version> (DB-A may resolve it on a return with
--      authz.notice_resolve(key, 'superseded')).
--   2. authz.notices_on_package_approved(p_version uuid) returns integer: the
--      writer. Called by DB-A's 20261214000420 inside
--      public.accounts_review_approve, in the same transaction, after the
--      review is approved. Writes nothing while the package_single_approval
--      switch is Off or notices are off. Not callable by any API role.
--   3. Replaced bodies (same signatures and attributes; changed lines marked
--      "DC (20261214000110)"; newest definitions re-confirmed with a sorted
--      search for "function authz.<name>("):
--        authz.notice_kinds          (20261205000800_notices_phase3b.sql:90)  + package_approved
--        authz.notice_link           (20261205000800_notices_phase3b.sql:181) package_approved -> the task
--        authz.notice_task_work_kind (20261205000800_notices_phase3b.sql:270) + package_approved (hidden once the task closes)
--        authz.notice_row_visible    (20261205000800_notices_phase3b.sql:282) package_approved: still the task
--                                    assignee, or the department queue while unassigned (as 52 and 57)
--   No kind is removed. staff_notices.subject_kind already allows 'task'.
--
-- Refusal tokens: none (the writer never refuses; it writes nothing when it
-- has nobody to tell).
-- Rollback (forward-only): switch package_single_approval Off (the writer then
-- writes nothing); or a NEW migration restoring the four bodies of
-- 20261205000800 (rows of the new kind would then have to be resolved first,
-- because the kind check reads authz.notice_kinds()).
--
-- Apply history: written 3 December 2026; edited in place on 4 December 2026
-- (review 1 finding R1-04: N counts only the hotels the approval releases),
-- allowed because this file has run on no kept database yet (tests run in CI
-- only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Kinds and links (bodies of 20261205000800; lines marked "DC (20261214000110)")
-- ===========================================================================

-- authz.notice_kinds (replaces 20261205000800_notices_phase3b.sql:90).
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
               'package_approved']
$$;

-- authz.notice_link (replaces 20261205000800_notices_phase3b.sql:181).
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
    when p_kind in ('bank_details_to_approve', 'cost_over_budget', 'fare_to_approve') then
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

-- authz.notice_task_work_kind (replaces 20261205000800_notices_phase3b.sql:270; created there without
-- "or replace").
-- Accounts phase 3 (20261205000800, Addendum L9): kinds that are work on their task. A notice of one of these
-- kinds about a closed task (closed_state set) is not shown, re-checked or pushed. Inlined (no SET, no table).
create or replace function authz.notice_task_work_kind(p_kind text) returns boolean
language sql immutable as $$
  select p_kind in ('task_new', 'task_assigned', 'booking_changed', 'trip_cancelled', 'expense_returned',
                    'supplier_bill_returned', 'payment_decided', 'go_ahead_decided', 'cost_over_budget',
                    'flight_charges_to_enter', 'visa_cancel_decide', 'boarding_pass_due',
                    'reconfirm_supplier', 'reconfirm_undo', 'removal_charges_to_enter',
                    'package_approved')  -- DC (20261214000110)
$$;

-- ===========================================================================
-- 2. Access re-check (body of 20261205000800; lines marked "DC (20261214000110)")
-- ===========================================================================

-- authz.notice_row_visible (replaces 20261205000800_notices_phase3b.sql:282).
create or replace function authz.notice_row_visible(c authz.notice_context, p_user uuid, p_kind text, p_entity uuid,
  p_deal_live boolean, p_deal_branch uuid, p_deal_owner uuid, p_has_task boolean, p_task_dept text,
  p_task_assignee uuid, p_route text, p_owner_qualifies boolean) returns boolean
-- No SET clause on purpose (inlining); no table read, no function call.
language sql immutable as $$
  select coalesce(c.active, false) and coalesce(p_deal_live, false) and coalesce(case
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

-- ===========================================================================
-- 3. The writer (called by DB-A's 20261214000420 inside accounts_review_approve)
-- ===========================================================================

-- One notice per open hotel task of the approved booking version, to the task
-- assignee, else the Purchase queue of the entity. N (params.status) is the
-- number of those tasks (the hotels this approval releases). No amount. Returns the number of
-- notice rows written. Nothing while package_single_approval is Off, while
-- notices are off (authz.notice_write), or for a version that is unknown or
-- not approved.
create function authz.notices_on_package_approved(p_version uuid) returns integer
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_version public.booking_versions%rowtype;
  v_review_rv integer;
  v_hotels integer;
  v_count integer := 0;
  r record;
begin
  if p_version is null or not authz.dc_switch_on('package_single_approval') then
    return 0;
  end if;
  select * into v_version from public.booking_versions v where v.id = p_version;
  select b.row_version into v_review_rv from public.accounts_booking_reviews b
  where b.booking_version_id = p_version and b.status = 'approved';
  if v_version.id is null or v_review_rv is null then
    return 0;
  end if;
  -- The hotels this approval releases: the same tasks the loop below tells (open, not started or
  -- in progress). A closed task (closed_state set) or a hotel the supplier already confirmed is not
  -- counted (Addendum L9; review 1 finding R1-04, 4 December 2026).
  select count(*)::integer into v_hotels from public.fulfilment_tasks t
  where t.deal_id = v_version.deal_id and t.department = 'purchase' and t.service_purpose = 'hotel'
    and t.closed_state is null and t.status in ('not_started', 'in_progress')
    and authz.task_current_version(t.id) = p_version;
  for r in
    select t.id, t.legal_entity_id, t.branch_id, t.deal_id from public.fulfilment_tasks t
    where t.deal_id = v_version.deal_id and t.department = 'purchase' and t.service_purpose = 'hotel'
      and t.closed_state is null and t.status in ('not_started', 'in_progress')
      and authz.task_current_version(t.id) = p_version
    order by t.id
  loop
    v_count := v_count + authz.notice_write('package_approved', authz.notice_task_or_queue(r.id),
      r.legal_entity_id, r.branch_id, r.deal_id, r.id, 'task', r.id,
      jsonb_build_object('department', 'purchase', 'serviceType', 'hotel', 'versionNo', v_version.version_no,
        'status', v_hotels),
      'package_approved:' || p_version || ':' || v_review_rv || ':' || r.id, 'package_approved:' || p_version);
  end loop;
  return v_count;
end;
$$;
comment on function authz.notices_on_package_approved(uuid) is
  'Declutter (package_single_approval): tells the Purchase holder of each open hotel task of an approved booking version that the package is approved ("You may book all N hotels"). No amount. Called by accounts_review_approve in the same transaction.';

-- ===========================================================================
-- 4. Grants (new function only; replaced bodies keep their grants)
-- ===========================================================================

revoke all on function authz.notices_on_package_approved(uuid) from public, anon, authenticated, service_role;

commit;
