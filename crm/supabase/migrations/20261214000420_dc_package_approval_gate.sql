-- TripNavigate CRM - declutter DC4 (DB-A): one "Approve package" for every hotel and the billing check.
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-plan.md (DC4),
-- build-contract.md sections 5 and 6.3; owner answer 5 of 3 December 2026.
--
-- What changes, only while the switch package_single_approval is On
-- (authz.dc_switch_on('package_single_approval'), 20261214000100); with it Off
-- every function below answers exactly as before:
--   1. Approve package marks the billing details as checked, in the same
--      transaction. authz.finance_approve_block no longer answers
--      billing_not_verified; it answers billing_missing (new, raised as itself,
--      55000) when the Deal has no billing details at all. Every other block is
--      unchanged: wrong_state once approved; deal_conflict for the person who
--      confirmed the booking and for the Deal's Sales person ("nobody approves
--      their own request"). public.accounts_review_approve performs the step
--      of public.accounts_billing_verify (same row update, same
--      finance.billing_verified audit row plus "byPackageApproval": true) when
--      the billing details are not yet checked, then approves. The
--      finance.review_approved audit row gains "billingCheckedByApproval"
--      (true when this approval checked them) and "hotelTaskIds" (the open
--      hotel tasks of the version). Then authz.notices_on_package_approved
--      (DC0, 20261214000110) tells the Purchase holder of each open hotel task,
--      no amount.
--   2. Returning a package (public.accounts_review_return, unchanged) takes the
--      release away: the go-ahead below reads the review, and the
--      package_approved notices of the version are resolved ("superseded") by
--      the review trigger. A return is still refused once a supplier confirmed
--      (review_return_committed, 20261203000110).
--   3. Go-ahead. authz.purchase_go_ahead_valid(task) is also true when the
--      review of the task's current booking version is approved (the existing
--      branches are kept: an approved current go-ahead request; an applied
--      change). authz.purchase_go_ahead_state answers only not_needed,
--      approved or pending. public.purchase_booking_request_send refuses a
--      hotel with go_ahead_missing (55000) until the package is approved and
--      inserts no go-ahead request.
--
-- Replaced bodies (same signatures and attributes; changed lines marked
-- "DC (20261214000420)"; newest definitions confirmed with a sorted search):
--   authz.finance_approve_block(uuid)          20261101000100_accounts_receipts.sql:1429 (only definition)
--   authz.finance_raise_block(text)            20261101000100_accounts_receipts.sql:1188 (only definition)
--   public.accounts_review_approve(uuid,integer,uuid)  20261206000200_conflict_code_all.sql:1205
--     (billing step copied from public.accounts_billing_verify, 20261206000200_conflict_code_all.sql:1159)
--   authz.notices_on_review()                  20261203000450_notices_review_fixes.sql:400
--   authz.purchase_go_ahead_valid(uuid)        20261205000630_change_apply.sql:397
--   authz.purchase_go_ahead_state(uuid)        20261130000100_purchase_workflow.sql:403 (only definition)
--   public.purchase_booking_request_send(uuid,integer,text,text[],text,text,uuid)
--                                              20261206000200_conflict_code_all.sql:5615
-- New: authz.dc_package_hotel_tasks(uuid) (no API role).
-- Billing (S2) replaces accounts_review_approve, finance_approve_block and
-- purchase_booking_request_send again later and must copy these bodies.
--
-- Refusal tokens: billing_missing (55000) from accounts_review_approve while
-- the switch is On and the Deal has no billing details; go_ahead_missing
-- (55000) from purchase_booking_request_send for a hotel before the package is
-- approved. Both existing names.
-- Rollback (forward-only): switch package_single_approval Off; or a NEW
-- migration restoring the seven bodies named above.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helper (no API role)
-- ===========================================================================

-- The open hotel tasks of a booking version: Purchase hotel tasks of its Deal,
-- not closed (closed_state null), whose current version is this one. The set
-- authz.notices_on_package_approved counts as N.
create function authz.dc_package_hotel_tasks(p_version uuid) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(array_agg(t.id order by t.id), '{}'::uuid[])
  from public.booking_versions v
  join public.fulfilment_tasks t on t.deal_id = v.deal_id
  where v.id = p_version and t.department = 'purchase' and t.service_purpose = 'hotel'
    and t.closed_state is null and authz.task_current_version(t.id) = p_version
$$;

-- ===========================================================================
-- 2. Approval decision and refusal map
-- ===========================================================================

-- Approval decision for a booking review (null = may approve).
-- authz.finance_approve_block (replaces 20261101000100_accounts_receipts.sql:1429).
create or replace function authz.finance_approve_block(p_version uuid) returns text
language sql stable security definer set search_path = '' as $$
  select case
    when coalesce(rv.status, 'pending') = 'approved' then 'wrong_state'
    when v.confirmed_by = (select auth.uid()) or authz.finance_deal_conflict(v.deal_id) then 'deal_conflict'
    -- DC (20261214000420): the approval checks the billing details itself; only missing ones block.
    when authz.dc_switch_on('package_single_approval') then
      case when not exists (select 1 from public.customer_billing_profiles bp where bp.deal_id = v.deal_id)
        then 'billing_missing' end
    when coalesce((select bp.status from public.customer_billing_profiles bp where bp.deal_id = v.deal_id), 'draft') <> 'verified'
      then 'billing_not_verified'
    else null
  end
  from public.booking_versions v
  left join public.accounts_booking_reviews rv on rv.booking_version_id = v.id
  where v.id = p_version
$$;

-- authz.finance_raise_block (replaces 20261101000100_accounts_receipts.sql:1188).
create or replace function authz.finance_raise_block(p_block text) returns void
language plpgsql volatile set search_path = '' as $$
begin
  if p_block is null then
    return;
  elsif p_block in ('own_record', 'own_verification', 'own_clearance', 'deal_conflict') then
    raise exception 'not_self_approval' using errcode = '42501';
  elsif p_block in ('wrong_state', 'in_unverified_deposit') then
    raise exception 'wrong_state' using errcode = '55000';
  elsif p_block in ('evidence_required', 'mode_not_live', 'billing_not_verified',
                    'billing_missing') then  -- DC (20261214000420)
    raise exception '%', p_block using errcode = '55000';
  end if;
  raise exception 'wrong_state' using errcode = '55000';
end;
$$;

-- ===========================================================================
-- 3. Approve package (body of 20261206000200_conflict_code_all.sql:1205)
-- ===========================================================================

create or replace function public.accounts_review_approve(p_booking_version_id uuid, p_expected_row_version integer, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_review public.accounts_booking_reviews%rowtype;
  v_payload jsonb := jsonb_build_object('bookingVersionId', p_booking_version_id, 'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
  -- DC (20261214000420): one approval for every hotel and the billing check.
  v_single boolean := authz.dc_switch_on('package_single_approval');
  v_billing public.customer_billing_profiles%rowtype;
  v_billing_row integer;
  v_billing_checked boolean := false;
  v_hotels uuid[];
begin
  v_ver := authz.finance_confirmed_version(p_booking_version_id);
  if p_request_id is null or p_expected_row_version is null then
    perform authz.finance_invalid();
  end if;
  perform authz.finance_lock_deal(v_ver.deal_id);
  v_result := authz.finance_replay(v_ver.legal_entity_id, p_request_id, 'accounts_review_approve', v_payload);
  if v_result is not null then
    return v_result;
  end if;

  select * into v_review from public.accounts_booking_reviews rv where rv.booking_version_id = v_ver.id for update;
  if coalesce(v_review.row_version, 0) <> p_expected_row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  perform authz.finance_raise_block(authz.finance_approve_block(v_ver.id));

  -- DC (20261214000420): the step of public.accounts_billing_verify
  -- (20261206000200_conflict_code_all.sql:1159), in this transaction, when the
  -- billing details are not checked yet. Lock order as there: deal head, then
  -- the profile row.
  if v_single then
    select * into v_billing from public.customer_billing_profiles b where b.deal_id = v_ver.deal_id for update;
    if v_billing.deal_id is null then
      raise exception 'billing_missing' using errcode = '55000';
    end if;
    if v_billing.status <> 'verified' then
      update public.customer_billing_profiles b
      set status = 'verified', verified_by = (select auth.uid()), verified_at = now(), row_version = b.row_version + 1
      where b.deal_id = v_ver.deal_id
      returning row_version into v_billing_row;
      v_billing_checked := true;
      perform authz.write_audit('finance.billing_verified', v_ver.legal_entity_id, v_ver.branch_id, 'deal', v_ver.deal_id, null,
        jsonb_build_object('editedBy', v_billing.updated_by, 'verifiedBy', (select auth.uid()), 'rowVersion', v_billing_row,
          'byPackageApproval', true));
    end if;
    v_hotels := authz.dc_package_hotel_tasks(v_ver.id);
  end if;

  -- Approval posts no money, issues no document and never changes the booking.
  if v_review.id is null then
    insert into public.accounts_booking_reviews (booking_version_id, deal_id, legal_entity_id, status, reviewed_by, reviewed_at)
    values (v_ver.id, v_ver.deal_id, v_ver.legal_entity_id, 'approved', (select auth.uid()), now())
    returning * into v_review;
  else
    update public.accounts_booking_reviews rv
    set status = 'approved', reviewed_by = (select auth.uid()), reviewed_at = now(),
        row_version = rv.row_version + 1, updated_at = now()
    where rv.id = v_review.id
    returning * into v_review;
  end if;

  v_result := jsonb_build_object('outcome', 'updated', 'id', v_review.id, 'status', 'approved', 'rowVersion', v_review.row_version);
  perform authz.finance_remember(v_ver.legal_entity_id, p_request_id, 'accounts_review_approve', v_payload, v_result);
  perform authz.write_audit('finance.review_approved', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version', v_ver.id,
    null, jsonb_build_object('reviewId', v_review.id)
    -- DC (20261214000420)
    || case when v_single then jsonb_build_object('billingCheckedByApproval', v_billing_checked, 'hotelTaskIds', to_jsonb(v_hotels))
            else '{}'::jsonb end);
  -- DC (20261214000420): "Package approved" to the Purchase holder of each open hotel task (no amount).
  if v_single then
    perform authz.notices_on_package_approved(v_ver.id);
  end if;
  return v_result;
end;
$$;

-- ===========================================================================
-- 4. Review notices (body of 20261203000450_notices_review_fixes.sql:400)
-- ===========================================================================

create or replace function authz.notices_on_review() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_version_no integer;
begin
  select * into v_deal from public.deals d where d.id = new.deal_id;
  select v.version_no into v_version_no from public.booking_versions v where v.id = new.booking_version_id;
  if new.status = 'returned' then
    perform authz.notice_write('review_returned', array(select authz.notice_so_star_recipients(new.deal_id)),
      new.legal_entity_id, v_deal.branch_id, new.deal_id, null, 'booking_version', new.booking_version_id,
      jsonb_build_object('versionNo', v_version_no),
      'review:' || new.id || ':returned:' || new.row_version, 'review_returned:' || new.deal_id);
    -- DC (20261214000420): a returned package no longer releases its hotels.
    perform authz.notice_resolve('package_approved:' || new.booking_version_id, 'superseded');
  elsif new.status = 'approved' then
    perform authz.notice_write('review_approved', array(select authz.notice_so_star_recipients(new.deal_id)),
      new.legal_entity_id, v_deal.branch_id, new.deal_id, null, 'booking_version', new.booking_version_id,
      jsonb_build_object('versionNo', v_version_no),
      'review:' || new.id || ':approved:' || new.row_version, null);
  end if;
  return null;
end;
$$;

-- ===========================================================================
-- 5. Go-ahead
-- ===========================================================================

-- authz.purchase_go_ahead_valid (replaces 20261205000630_change_apply.sql:397).
create or replace function authz.purchase_go_ahead_valid(p_task uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.purchase_go_ahead_requests r
    where r.task_id = p_task and r.status = 'approved' and authz.purchase_go_ahead_request_current(r.id)
      and exists (select 1 from public.accounts_booking_reviews b
                  where b.booking_version_id = r.booking_version_id and b.status = 'approved'))
  -- Accounts phase 3 (20261205000630): the Manager's approval of an applied
  -- change stands in for the go-ahead of the task's current version (LD24).
  or exists (
    select 1
    from (select c.change_request_id, c.booking_version_id from public.task_confirmations c
          where c.task_id = p_task order by c.confirmation_no desc limit 1) c
    join public.booking_change_requests q on q.id = c.change_request_id and q.status = 'applied'
    where c.booking_version_id = authz.task_current_version(p_task))
  -- DC (20261214000420): while package_single_approval is On, the approved
  -- package (the review of the task's current version) is the go-ahead.
  or (authz.dc_switch_on('package_single_approval') and exists (
    select 1 from public.accounts_booking_reviews b
    where b.booking_version_id = authz.task_current_version(p_task) and b.status = 'approved'))
$$;

-- not_needed | not_requested | pending | approved | returned | stale
-- (while package_single_approval is On: not_needed | pending | approved)
-- authz.purchase_go_ahead_state (replaces 20261130000100_purchase_workflow.sql:403).
create or replace function authz.purchase_go_ahead_state(p_task uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v public.purchase_go_ahead_requests%rowtype;
begin
  if not authz.purchase_go_ahead_needed(p_task) then
    return 'not_needed';
  end if;
  if authz.purchase_go_ahead_valid(p_task) then
    return 'approved';
  end if;
  -- DC (20261214000420): the hotel waits for the package approval.
  if authz.dc_switch_on('package_single_approval') then
    return 'pending';
  end if;
  -- The latest request; a pending one is always the newest (a new request
  -- supersedes the pending one), also within one transaction.
  select * into v from public.purchase_go_ahead_requests r
  where r.task_id = p_task and r.status <> 'superseded'
  order by (r.status = 'pending') desc, r.requested_at desc, r.id desc limit 1;
  if v.id is null then
    return 'not_requested';
  end if;
  if not authz.purchase_go_ahead_request_current(v.id) then
    return 'stale';
  end if;
  return case v.status when 'pending' then 'pending' when 'returned' then 'returned' else 'stale' end;
end;
$$;

-- public.purchase_booking_request_send (replaces 20261206000200_conflict_code_all.sql:5615).
create or replace function public.purchase_booking_request_send(
  p_task_id uuid, p_expected_cost_version_no integer, p_to text, p_cc text[], p_subject text, p_body text,
  p_request_id uuid
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_task public.fulfilment_tasks%rowtype;
  v_existing public.purchase_supplier_emails%rowtype;
  v_cost public.purchase_cost_versions;
  v_quote public.purchase_quotes%rowtype;
  v_budget bigint;
  v_mail jsonb;
  v_status text;
  v_email uuid;
  v_version uuid;
  v_req uuid;
  v_superseded uuid[];
  v_single boolean := authz.dc_switch_on('package_single_approval');  -- DC (20261214000420)
begin
  v_task := authz.lock_workable_task(p_task_id);
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  select * into v_existing from public.purchase_supplier_emails e
  where e.legal_entity_id = v_task.legal_entity_id and e.request_id = p_request_id;
  if v_existing.id is not null then
    if v_existing.task_id = v_task.id and v_existing.kind = 'booking_request' and v_existing.sent_by = v_uid
       and v_existing.cost_version_no is not distinct from p_expected_cost_version_no then
      return jsonb_build_object('emailId', v_existing.id, 'status', v_existing.status, 'outcome', 'existing',
        'goAheadRequestId', (select r.id from public.purchase_go_ahead_requests r
                             where r.task_id = v_task.id and r.email_id = v_existing.id),
        'goAheadState', authz.purchase_go_ahead_state(v_task.id));
    end if;
    raise exception 'duplicate_request' using errcode = '23505';
  end if;
  if authz.deal_trip_cancelled(v_task.deal_id) then
    raise exception 'trip_cancelled' using errcode = '55000';
  end if;
  -- DC (20261214000420): a hotel is booked only once its package is approved.
  if v_single and authz.purchase_go_ahead_needed(v_task.id) and not authz.purchase_go_ahead_valid(v_task.id) then
    raise exception 'go_ahead_missing' using errcode = '55000';
  end if;
  v_cost := authz.purchase_latest_cost(v_task.id);
  if v_cost.id is null then
    raise exception 'not_ready' using errcode = '55000';
  end if;
  if p_expected_cost_version_no is distinct from v_cost.version_no then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  select * into v_quote from public.purchase_quotes q where q.id = v_cost.quote_id;
  if v_cost.stage <> 'proposed' or v_quote.status <> 'open' then
    raise exception 'not_ready' using errcode = '55000';
  end if;
  v_budget := authz.task_budget(v_task.id);
  if (v_budget is null or v_cost.amount_paise > v_budget)
     and not authz.cost_version_approved(v_task.id, v_cost.version_no) then
    raise exception 'over_budget' using errcode = '55000';
  end if;
  v_mail := authz.supplier_email_normalize(p_to, p_cc, p_subject, p_body);
  v_status := case when authz.supplier_email_sending_enabled() then 'queued' else 'marked_sent' end;

  insert into public.purchase_supplier_emails (legal_entity_id, task_id, deal_id, kind, supplier_id, to_email,
    cc_emails, subject, body, quote_id, cost_version_no, amount_paise, status, sent_by, request_id)
  values (v_task.legal_entity_id, v_task.id, v_task.deal_id, 'booking_request', v_quote.supplier_id, v_mail ->> 'to',
    array(select jsonb_array_elements_text(v_mail -> 'cc')), v_mail ->> 'subject', v_mail ->> 'body',
    v_cost.quote_id, v_cost.version_no, v_cost.amount_paise, v_status, v_uid, p_request_id)
  returning id into v_email;

  -- DC (20261214000420): no go-ahead request while the package approval is the go-ahead.
  if not v_single and authz.purchase_go_ahead_needed(v_task.id) then
    v_version := authz.task_current_version(v_task.id);
    -- An approved request whose booking review was since returned no longer
    -- counts (authz.purchase_go_ahead_valid): a new pending request is made.
    -- A pending request whose booking e-mail is still queued or failed is
    -- superseded below by a new pending request linked to this e-mail, so
    -- Accounts always decides on a booking request that went out.
    select r.id into v_req from public.purchase_go_ahead_requests r
    where r.task_id = v_task.id
      and ((r.status = 'pending' and exists (select 1 from public.purchase_supplier_emails e
                                             where e.id = r.email_id and e.status in ('sent', 'marked_sent')))
           or (r.status = 'approved' and exists (select 1 from public.accounts_booking_reviews b
                                                 where b.booking_version_id = r.booking_version_id and b.status = 'approved')))
      and r.booking_version_id = v_version and r.cost_version_no = v_cost.version_no and r.quote_id = v_cost.quote_id
    order by (r.status = 'pending') desc, r.requested_at desc, r.id desc limit 1;
    if v_req is null then
      with s as (
        update public.purchase_go_ahead_requests r set status = 'superseded', row_version = r.row_version + 1
        where r.task_id = v_task.id and r.status = 'pending'
        returning r.id)
      select coalesce(array_agg(s.id), '{}'::uuid[]) into v_superseded from s;
      insert into public.purchase_go_ahead_requests (legal_entity_id, branch_id, deal_id, task_id, booking_version_id,
        quote_id, cost_version_no, amount_paise, requested_by, email_id, request_id)
      values (v_task.legal_entity_id, v_task.branch_id, v_task.deal_id, v_task.id, v_version,
        v_cost.quote_id, v_cost.version_no, v_cost.amount_paise, v_uid, v_email, p_request_id)
      returning id into v_req;
      perform authz.write_audit('purchase.go_ahead_requested', v_task.legal_entity_id, v_task.branch_id,
        'fulfilment_task', v_task.id, null,
        jsonb_build_object('goAheadRequestId', v_req, 'costVersionNo', v_cost.version_no,
          'bookingVersionId', v_version, 'supersededRequestIds', to_jsonb(v_superseded)));
    end if;
  end if;

  perform authz.write_audit('purchase.booking_request_recorded', v_task.legal_entity_id, v_task.branch_id,
    'fulfilment_task', v_task.id, null,
    jsonb_build_object('emailId', v_email, 'supplierId', v_quote.supplier_id, 'costVersionNo', v_cost.version_no,
      'status', v_status, 'goAheadRequestId', v_req));
  return jsonb_build_object('emailId', v_email, 'status', v_status, 'outcome', 'created',
    'goAheadRequestId', v_req, 'goAheadState', authz.purchase_go_ahead_state(v_task.id));
end;
$$;

-- ===========================================================================
-- 6. Grants (new function only; replaced bodies keep their grants)
-- ===========================================================================

revoke all on function authz.dc_package_hotel_tasks(uuid) from public, anon, authenticated, service_role;

commit;
