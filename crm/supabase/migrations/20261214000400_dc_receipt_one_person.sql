-- TripNavigate CRM - declutter DC4 (DB-A): one Accounts person records and checks a payment.
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-plan.md (DC4) and
-- build-contract.md section 6.3; owner answers of 3 December 2026.
--
-- What changes, only while the switch receipt_one_person is On
-- (authz.dc_switch_on('receipt_one_person'), 20261214000100):
--   1. authz.finance_receipt_actions(p_receipt) no longer answers own_record,
--      own_verification or own_clearance. The person who recorded a receipt may
--      verify or reject it, clear, mark or present a cheque again, and reverse a
--      receipt they verified or cleared. deal_conflict (the Deal's Sales person:
--      owner, active Sales assignee, or owner or Sales assignee at removal),
--      wrong_state, evidence_required, mode_not_live and in_unverified_deposit
--      are unchanged. "Nobody approves their own request" stays for the Deal's
--      Sales person. Every command that reads these decisions
--      (receipt_verify, receipt_reject, cheque_clear, cheque_mark,
--      cheque_represent, receipt_reverse) follows without a body change.
--   2. public.my_work_counts(): receiptsToVerify also counts the viewer's own
--      recorded receipts, so the count matches the "Verify" buttons.
--   3. Cash proof (review 1 finding R1-02, owner decision of 4 December 2026,
--      edited in place): authz.finance_receipt_actions answers
--      verify = evidence_required for a cash receipt (a correcting one too,
--      review 3 finding R3-01) with neither a row in
--      public.customer_receipt_cash_references nor a
--      stored bank_proof file linked to it, so no "Verify" is offered and
--      public.receipt_verify refuses it (20261214000410 item 7). The table is
--      created by 20261214000410; a PL/pgSQL body resolves it when it runs.
--      Like a bank receipt without its proof, such a receipt is still counted
--      in receiptsToVerify (the count never looked at proof).
--   With the switch Off both functions answer exactly as before.
--
-- Replaced bodies (same signatures and attributes; changed lines marked
-- "DC (20261214000400)"; newest definitions confirmed with a sorted search for
-- "function <name>(" over supabase/migrations):
--   authz.finance_receipt_actions(uuid)  20261101000100_accounts_receipts.sql:1127 (only definition)
--   public.my_work_counts()              20261211000150_work_list_speed.sql:266
--     (the contract names 20261205000750:323; 20261211000150 replaced that body
--     later. The older copies 20261130000210:930 and 20261201000150:135 are
--     superseded bodies of the same function. No other reader counts customer
--     receipts recorded by someone else.)
--
-- Refusal tokens: none new.
-- Rollback (forward-only): switch receipt_one_person Off; or a NEW migration
-- restoring the two bodies named above.
--
-- Apply history: written 3 December 2026; edited in place on 4 December 2026
-- (item 3, cash proof, review 1 finding R1-02; correcting receipts included,
-- review 3 finding R3-01); run on no database yet (live
-- main 943840c9 has no 20261214 migration; tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Receipt actions (body of 20261101000100_accounts_receipts.sql:1127)
-- ===========================================================================

-- What this viewer may do with a receipt (ActionBlock per action; null = allowed).
-- Commands raise from the same decisions (authz.finance_raise_block).
create or replace function authz.finance_receipt_actions(p_receipt uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  r public.customer_receipts%rowtype;
  v_me uuid := (select auth.uid());
  v_conflict boolean;
  v_deposit text;
  -- DC (20261214000400): one Accounts person records and checks (switch receipt_one_person).
  v_one boolean := authz.dc_switch_on('receipt_one_person');
begin
  select * into r from public.customer_receipts x where x.id = p_receipt;
  if r.id is null then
    return null;
  end if;
  v_conflict := authz.finance_deal_conflict(r.deal_id);
  v_deposit := authz.finance_receipt_deposit_status(r.id);
  return jsonb_build_object(
    'verify', case
      when r.status <> 'recorded' then 'wrong_state'
      when not v_one and r.recorded_by = v_me then 'own_record'  -- DC (20261214000400)
      when v_conflict then 'deal_conflict'
      when r.mode in ('bank_transfer', 'upi') and not authz.finance_has_evidence(r.id, array['bank_proof'], 0) then 'evidence_required'
      when r.mode = 'cheque' and not authz.finance_has_evidence(r.id, array['cheque_image'], 0) then 'evidence_required'
      -- DC (20261214000400, item 3): with the switch On, cash needs its reference or a stored proof file.
      when v_one and r.mode = 'cash'
           and not exists (select 1 from public.customer_receipt_cash_references c where c.receipt_id = r.id)
           and not exists (select 1 from public.finance_evidence e
                           where e.receipt_id = r.id and e.kind = 'bank_proof' and e.status = 'stored') then 'evidence_required'
      else null end,
    'reject', case
      when r.status <> 'recorded' then 'wrong_state'
      when not v_one and r.recorded_by = v_me then 'own_record'  -- DC (20261214000400)
      when v_conflict then 'deal_conflict'
      else null end,
    'cheque_clear', case
      when r.mode <> 'cheque' or r.status <> 'pending_clearance' then 'wrong_state'
      when not v_one and r.recorded_by = v_me then 'own_record'  -- DC (20261214000400)
      when v_conflict then 'deal_conflict'
      when not authz.finance_has_evidence(r.id, array['bank_proof'], r.evidence_watermark) then 'evidence_required'
      else null end,
    'cheque_mark', case
      when r.mode <> 'cheque' or r.status <> 'pending_clearance' then 'wrong_state'
      when not v_one and r.recorded_by = v_me then 'own_record'  -- DC (20261214000400)
      when v_conflict then 'deal_conflict'
      else null end,
    'cheque_represent', case
      when r.mode <> 'cheque' or r.status <> 'bounced' then 'wrong_state'
      when not v_one and r.recorded_by = v_me then 'own_record'  -- DC (20261214000400)
      when v_conflict then 'deal_conflict'
      when not authz.finance_mode_allowed(r.legal_entity_id, r.mode) then 'mode_not_live'
      when not authz.finance_has_evidence(r.id, array['cheque_image', 'bank_proof'], r.evidence_watermark) then 'evidence_required'
      else null end,
    'reverse', case
      when not ((r.mode <> 'cheque' and r.status = 'verified') or (r.mode = 'cheque' and r.status = 'cleared')) then 'wrong_state'
      when not v_one and r.verified_by = v_me then 'own_verification'  -- DC (20261214000400)
      when not v_one and r.mode = 'cheque' and r.cleared_by = v_me then 'own_clearance'  -- DC (20261214000400)
      when v_conflict then 'deal_conflict'
      when v_deposit = 'recorded' then 'in_unverified_deposit'
      else null end,
    'correct', case
      when r.corrected_by_receipt_id is not null
        or not ((r.status = 'rejected' and r.rejection_kind = 'data_error')
                or (r.status = 'reversed' and r.reversal_kind = 'data_error')) then 'wrong_state'
      when not authz.finance_mode_allowed(r.legal_entity_id, r.mode) then 'mode_not_live'
      else null end);
end;
$$;

-- ===========================================================================
-- 2. Home counts (body of 20261211000150_work_list_speed.sql:266)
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
    select count(*) into v_n from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
    where ((t.department = 'purchase' and t.status = 'not_started' and authz.can_read_purchase_task(t.id))
        or (t.status = 'in_progress' and t.assignee_user_id = v_uid and t.department = 'purchase'));
    v_waiting := v_waiting + v_n;
  end if;
  -- Flight build (20261201000150): flight work is counted only by
  -- flight_home_counts() (its own Home rows), never in waitingForMe.

  -- B1.1c Visa & Passport desk: readable not-started desk tasks plus own in-progress ones.
  if coalesce(v_visa, false) then
    select count(*) into v_visa_waiting from (select x.* from public.fulfilment_tasks x where x.closed_state is null) t
    where ((t.department = 'visa' and t.status = 'not_started' and authz.can_read_visa_task(t.id))
        or (t.status = 'in_progress' and t.assignee_user_id = v_uid and t.department = 'visa'));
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
    'acceptedQuotesToLink', v_to_link);
end;
$$;

commit;
