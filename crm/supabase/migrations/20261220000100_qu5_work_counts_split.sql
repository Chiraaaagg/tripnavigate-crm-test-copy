-- TripNavigate CRM - issues batch 5 (QU5): Home desk rows split into
-- "New tasks" and "My tasks".
--
-- Plan: Tripnavigate-docs implementation/crm-issues-2026-12-12/contract-batch5-queues.md
-- sections 3.1 and 4.2 (owner answer 12, 16 December 2026).
--
-- What changes: public.my_work_counts() is re-created. Body copied from its
-- newest definition, 20261214000400_dc_receipt_one_person.sql:133 (batches 1
-- to 4, 20261216* to 20261219*, do not re-create it). Changed lines are marked
-- "-- QU5 (20261220000100)":
--   1. four new variables v_purchase_new, v_purchase_mine, v_visa_new,
--      v_visa_mine;
--   2. the Purchase block counts its two halves in the same single scan with
--      count(*) filter on status: not-started readable Purchase tasks (new)
--      and the caller's own in-progress ones (mine); the where clause is
--      unchanged, so waitingForMe adds both, the same value as before;
--   3. the same split in the Visa block; visaTasksWaiting = new + mine, the
--      same value as before;
--   4. four keys added to the result: purchaseTasksNew, purchaseTasksMine,
--      visaTasksNew, visaTasksMine; each null when the caller holds no active
--      Purchase (Visa) role.
--   Every existing key keeps its value. Signature, volatility (stable),
--   security definer and grants are unchanged (create or replace keeps them).
--
-- Refusal tokens: 42501 not_authorized (unchanged).
-- Rollback (forward-only): a NEW migration re-creating the body of
-- 20261214000400_dc_receipt_one_person.sql:133; the old app ignores the four
-- new keys.
--
-- Apply history: written 16 December 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- public.my_work_counts() (body of 20261214000400_dc_receipt_one_person.sql:133)
-- ===========================================================================

create or replace function public.my_work_counts() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
  -- Accounts phase 3 (20261205000750): a task closed by a service removal (LD31) is not open work;
  -- every task read below reads open tasks only.
declare
  v_uid uuid := (select auth.uid());
  v_sales boolean;
  v_manager boolean;
  v_purchase boolean;
  v_flight boolean;
  -- B1.1c
  v_visa boolean;
  v_visa_waiting integer;
  v_accounts boolean;
  v_waiting integer := 0;
  v_returned integer := 0;
  v_missing integer := 0;
  v_intake integer := 0;
  v_receipts integer;
  v_requests integer;
  -- Batch 1 B1-3
  v_drafts integer;
  v_n integer;
  -- Batch 3
  v_to_finish integer;
  v_to_link integer;
  -- QU5 (20261220000100): the two halves of the Purchase and Visa desk counts.
  v_purchase_new integer;   -- QU5 (20261220000100)
  v_purchase_mine integer;  -- QU5 (20261220000100)
  v_visa_new integer;       -- QU5 (20261220000100)
  v_visa_mine integer;      -- QU5 (20261220000100)
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select
    bool_or(m.role_code = 'sales' and authz.holds_active_role('sales', m.legal_entity_id)),
    bool_or(m.role_code = 'manager' and authz.holds_active_role('manager', m.legal_entity_id)),
    bool_or(m.role_code = 'purchase' and authz.holds_active_role('purchase', m.legal_entity_id)),
    bool_or(m.role_code = 'flight' and authz.holds_active_role('flight', m.legal_entity_id)),
    bool_or(m.role_code = 'visa' and authz.holds_active_role('visa', m.legal_entity_id)),
    bool_or(m.role_code = 'accounts' and authz.holds_active_role('accounts', m.legal_entity_id)
            and not authz.holds_role('purchase', m.legal_entity_id))
  into v_sales, v_manager, v_purchase, v_flight, v_visa, v_accounts
  from public.memberships m where m.user_id = v_uid and m.status = 'active';

  -- Sales / Manager: drafts the caller may edit, their repair subset,
  -- returned reviews, and (while the prompt is on) confirmed Bitrix Deals
  -- without a booking.
  if coalesce(v_sales, false) or coalesce(v_manager, false) then
    -- Batch 1 B1-3 (Echo L7): one scan gives the existing counts and the
    -- drafts the caller may continue, exactly the rows of
    -- my_work_list('drafts') (Deals removed by the sync are left out; the
    -- deals join is one-to-one, so waitingForMe and missingDetails keep
    -- their values).
    -- Work list speed (20261211000150): the same three numbers with far fewer
    -- function calls. can_edit_booking_draft(deal) reads only the caller, the
    -- Deal's entity, branch, removed_at and owner, and the caller's active
    -- assignments on the Deal (any kind / sales); drafts are grouped by exactly
    -- those facts and the function is called once per group, on one Deal of the
    -- group. booking_issues is called only for drafts where none of the cheap
    -- checks below (each exactly one of its own conditions) already finds an
    -- issue.
    with draft as materialized (
      select v.id as version_id, v.deal_id, d.legal_entity_id, d.branch_id,
             d.removed_at is null as live,
             d.owner_user_id is null as unowned,
             coalesce(d.owner_user_id = v_uid, false) as own,
             exists (select 1 from public.deal_assignments a
                     where a.deal_id = d.id and a.user_id = v_uid and a.ended_at is null) as assigned,
             exists (select 1 from public.deal_assignments a
                     where a.deal_id = d.id and a.user_id = v_uid and a.assignment_kind = 'sales' and a.ended_at is null) as sales_assigned
      from public.booking_versions v
      join public.deals d on d.id = v.deal_id
      where v.status = 'draft'
    ), editable as materialized (
      select x.legal_entity_id, x.branch_id, x.live, x.unowned, x.own, x.assigned, x.sales_assigned
      from draft x
      group by x.legal_entity_id, x.branch_id, x.live, x.unowned, x.own, x.assigned, x.sales_assigned
      having coalesce(authz.can_edit_booking_draft((array_agg(x.deal_id))[1]), false)
    )
    select count(*),
           count(*) filter (where coalesce((not exists (select 1 from public.booking_version_commercials c where c.version_id = v.id)
                                          or (not d.is_synthetic
                                              and (d.last_verified_at is null or d.last_verified_at < now() - interval '24 hours'))
                                          or (v.service_type = 'package'
                                              and (not exists (select 1 from public.service_item_facts f where f.booking_version_id = v.id)
                                                   or not exists (select 1 from public.booking_version_contacts c where c.booking_version_id = v.id)
                                                   or not exists (select 1 from public.booking_version_instalments p where p.booking_version_id = v.id)
                                                   or v.trip_destination is null or v.trip_scope is null or v.trip_start is null or v.trip_end is null))
                                          or (v.service_type is distinct from 'package' and (v.hotel_name is null or v.city is null))), false)
                              or cardinality(authz.booking_issues(v.id)) > 0),
           count(*) filter (where x.live)
    into v_waiting, v_missing, v_drafts
    from draft x
    join editable g on g.legal_entity_id = x.legal_entity_id and g.branch_id = x.branch_id and g.live = x.live
                   and g.unowned = x.unowned and g.own = x.own and g.assigned = x.assigned
                   and g.sales_assigned = x.sales_assigned
    join public.booking_versions v on v.id = x.version_id
    join public.deals d on d.id = x.deal_id;
    select count(distinct d.id) into v_returned
    from public.deals d
    join public.booking_versions v on v.deal_id = d.id and v.status = 'confirmed'
    join public.accounts_booking_reviews rv on rv.booking_version_id = v.id and rv.status = 'returned'
    where d.removed_at is null
      and ((d.owner_user_id = v_uid and authz.holds_active_role('sales', d.legal_entity_id))
           or authz.is_branch_sales_manager(d.id));
    -- Batch 3 (FP-081): exactly the rows of my_work_list('quotation_drafts' / 'accepted_to_link').
    select count(*) filter (where w.to_finish), count(*) filter (where w.accepted_not_linked)
    into v_to_finish, v_to_link
    from authz.work_quotation_rows() w;
    if coalesce((select s.intake_prompt_enabled from public.workflow_settings s where s.id), false) then
      select count(*) into v_intake
      from public.deals d
      where d.source_system = 'bitrix' and d.removed_at is null
        and authz.deal_in_trigger_stage(d.id)
        and not exists (select 1 from public.booking_versions v where v.deal_id = d.id)
        and ((d.owner_user_id = v_uid and authz.holds_active_role('sales', d.legal_entity_id))
             or authz.is_branch_sales_manager(d.id));
    end if;
  end if;

  -- Purchase: readable not-started purchase tasks plus own in-progress tasks.
  if coalesce(v_purchase, false) then
    -- QU5 (20261220000100): one scan, two counts over the same rows; the two branches of the where
    -- clause differ by status (not_started = new, in_progress = mine), so the sum is the old count and
    -- the read check runs once per row as before.
    select count(*) filter (where t.status = 'not_started'),  -- QU5 (20261220000100)
           count(*) filter (where t.status = 'in_progress')   -- QU5 (20261220000100)
    into v_purchase_new, v_purchase_mine  -- QU5 (20261220000100)
    from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
    where ((t.department = 'purchase' and t.status = 'not_started' and authz.can_read_purchase_task(t.id))
        or (t.status = 'in_progress' and t.assignee_user_id = v_uid and t.department = 'purchase'));
    v_waiting := v_waiting + v_purchase_new + v_purchase_mine;  -- QU5 (20261220000100)
  end if;
  -- Flight build (20261201000150): flight work is counted only by
  -- flight_home_counts() (its own Home rows), never in waitingForMe.

  -- B1.1c Visa & Passport desk: readable not-started desk tasks plus own in-progress ones.
  if coalesce(v_visa, false) then
    -- QU5 (20261220000100): as for Purchase, the status tells the two branches apart.
    select count(*) filter (where t.status = 'not_started'),  -- QU5 (20261220000100)
           count(*) filter (where t.status = 'in_progress')   -- QU5 (20261220000100)
    into v_visa_new, v_visa_mine  -- QU5 (20261220000100)
    from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
    where ((t.department = 'visa' and t.status = 'not_started' and authz.can_read_visa_task(t.id))
        or (t.status = 'in_progress' and t.assignee_user_id = v_uid and t.department = 'visa'));
    v_visa_waiting := v_visa_new + v_visa_mine;  -- QU5 (20261220000100)
    v_waiting := v_waiting + v_visa_waiting;
  end if;

  -- Accounts: accounts_queue('needs_review') row count and recorded receipts
  -- by someone else, over the queue's gate (entity x synthetic flag).
  -- DC (20261214000400): while receipt_one_person is On, the viewer's own
  -- recorded receipts count too (they may verify them).
  if coalesce(v_accounts, false) then
    with gate as materialized (
      select e.id as legal_entity_id, s.is_synthetic
      from public.legal_entities e
      cross join (values (true), (false)) as s(is_synthetic)
      where authz.can_accounts(e.id)
        and authz.finance_gate_issue(e.id, s.is_synthetic) is null
    )
    select
      (select count(*)
       from public.deals d
       join gate g on g.legal_entity_id = d.legal_entity_id and g.is_synthetic = d.is_synthetic
       join public.booking_versions v on v.deal_id = d.id and v.status = 'confirmed'
       left join public.accounts_booking_reviews rv on rv.booking_version_id = v.id
       where coalesce(rv.status, 'pending') = 'pending'),
      (select count(*)
       from public.customer_receipts r
       join public.deals d on d.id = r.deal_id
       join gate g on g.legal_entity_id = d.legal_entity_id and g.is_synthetic = d.is_synthetic
       where r.status = 'recorded'
         and (r.recorded_by <> v_uid or authz.dc_switch_on('receipt_one_person')))  -- DC (20261214000400)
    into v_n, v_receipts;
    v_waiting := v_waiting + v_n;
  end if;

  -- Purchase build, Track B: real items waiting for the caller's approval
  -- (Accounts and Manager); null without either role.
  v_requests := (authz.sm_home_counts() ->> 'requestsToApprove')::integer;

  return jsonb_build_object(
    'waitingForMe', v_waiting,
    'returnedToMe', v_returned,
    'missingDetails', v_missing,
    'intakeNeeded', v_intake,
    'receiptsToVerify', v_receipts,
    'requestsToApprove', v_requests,
    -- B1.1c (freeze note 3.1): null when not applicable.
    'visaTasksWaiting', v_visa_waiting,
    'claimsToProcess', authz.finance_claims_to_process_count(),
    'expensesToReview', authz.finance_expenses_to_review_count(),
    -- Batch 1 B1-3: null when the caller holds no active Sales or Manager role.
    'draftsToContinue', v_drafts,
    -- Batch 3 (FP-081): null when the caller holds no active Sales or Manager role.
    'quotationDraftsToFinish', v_to_finish,
    'acceptedQuotesToLink', v_to_link,
    -- QU5 (20261220000100): null when the caller holds no active Purchase (Visa) role.
    'purchaseTasksNew', v_purchase_new,    -- QU5 (20261220000100)
    'purchaseTasksMine', v_purchase_mine,  -- QU5 (20261220000100)
    'visaTasksNew', v_visa_new,            -- QU5 (20261220000100)
    'visaTasksMine', v_visa_mine);         -- QU5 (20261220000100)
end;
$$;

commit;
