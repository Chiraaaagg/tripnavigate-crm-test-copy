-- TripNavigate CRM - Batch 1 release 1 (B1R1), file 3 of 4: the supplier
-- confirmation and an approved change of the same service.
--
-- Contract: Tripnavigate-docs implementation/batch1-workflow-repair-2026-12-27/contract-release1.md
-- section 3 (corrections: contract-release1-corrections.md).
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "B1R1 (20261227000200)"):
--   public.purchase_supplier_confirm(uuid, integer, text): body copied from
--     20261206000200_conflict_code_all.sql:6006-6113. A service that an approved
--     change alters is confirmed after that change is applied or closed.
--     The answer to a repeated, already committed confirmation comes first
--     and stays 'existing'.
--   authz.cr_lock_h(uuid): body copied from
--     20261205000780_manager_approves_final.sql:152-173. A change also locks
--     the Deal's open Purchase tasks, by id, before the request row. The two
--     versions are locked FOR NO KEY UPDATE before the tasks: other writers of
--     the versions wait, and a command that holds a task may still add a row
--     that names a version. authz.cr_lock_apply (unchanged) takes them FOR
--     UPDATE after the tasks.
--   authz.purchase_booking_request_sent(uuid): body copied from
--     20261130000100_purchase_workflow.sql:431-438. A booking request counts
--     when it was recorded after the last applied change of the service
--     (purchase_supplier_emails.sent_at strictly later than
--     booking_change_requests.applied_at).
--
-- No refusal tokens change. New hint: not_ready with hint 'change_waiting'
-- (purchase_supplier_confirm).
--
-- Rollback (forward-only): a NEW migration restoring the three bodies from
-- the lines named above.
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Supplier confirmation (contract 3.1)
-- ===========================================================================

create or replace function public.purchase_supplier_confirm(p_task_id uuid, p_expected_version_no integer, p_reference text)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_cost public.purchase_cost_versions;
  v_proposal public.purchase_cost_versions;
  v_ref text := btrim(coalesce(p_reference, ''));
  v_issues text[];
begin
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id for update;
  if v_task.id is null or not authz.can_work_purchase_task(v_task.id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- Stage 0: wait for an in-flight removal of the Deal (it holds FOR UPDATE)
  -- so the gate below reads its committed result.
  perform 1 from public.deals d where d.id = v_task.deal_id for key share;
  -- The first confirmation already stores its identity in immutable cost history.
  -- The committed version is NEW: retries must name the accepted PROPOSED
  -- version, not the current committed version. That proposal also fixes the offer.
  if v_task.status = 'supplier_confirmed' then
    v_cost := authz.purchase_latest_cost(v_task.id);
    select * into v_proposal from public.purchase_cost_versions c
      where c.task_id = v_task.id and c.version_no = p_expected_version_no;
    if v_task.supplier_reference = v_ref
       and v_cost.stage = 'committed'
       and p_expected_version_no = v_cost.version_no - 1
       and v_proposal.stage = 'proposed'
       and v_proposal.quote_id = v_cost.quote_id
       and v_proposal.quote_id = v_task.selected_quote_id then
      return jsonb_build_object('outcome', 'existing', 'taskId', v_task.id);
    end if;
    raise exception 'task_conflict' using errcode = 'PT409';
  end if;
  -- Accounts phase 3 (20261205000750): a service removed, or being removed, is not confirmed (11.1, 11.3).
  if exists (select 1 from public.fulfilment_tasks t2 where t2.id = v_task.id and (t2.closed_state is not null or exists (
         select 1 from public.booking_change_requests r
         where r.deal_id = t2.deal_id and r.kind = 'remove_service' and t2.service_item_id = any (r.item_ids)
           and r.status in ('draft', 'requested', 'returned', 'approved', 'submitted')))) then
    raise exception 'service_removed' using errcode = '55000';
  end if;
  -- B1R1 (20261227000200): a service changed by an approved change is confirmed after
  -- that change is applied or closed.
  if exists (
    select 1 from public.booking_change_requests r
    where r.deal_id = v_task.deal_id and r.kind = 'change' and r.status = 'approved'
      and r.change_version_id is not null
      and v_task.service_item_id = any (authz.cr_changed_item_ids(r.change_version_id))) then
    raise exception 'not_ready' using errcode = '55000', hint = 'change_waiting';
  end if;
  if length(v_ref) not between 1 and 120 or v_ref ~ E'[\\x01-\\x1f\\x7f]' then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  v_cost := authz.purchase_latest_cost(v_task.id);
  if v_cost.id is not null and p_expected_version_no is distinct from v_cost.version_no then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;

  v_issues := authz.procurement_issues(v_task.id);
  if 'environment_unset' = any (v_issues) then
    raise exception 'environment_unset' using errcode = '55000';
  end if;
  -- Stage 0: a Deal removed by the Bitrix sync takes no new commitment.
  if 'deal_removed' = any (v_issues) then
    raise exception 'deal_removed' using errcode = '55000';
  end if;
  if 'procurement_disabled' = any (v_issues) then
    raise exception 'procurement_disabled' using errcode = '55000';
  end if;
  -- Purchase build: a cancelled trip takes no new commitment.
  if 'trip_cancelled' = any (v_issues) then
    raise exception 'trip_cancelled' using errcode = '55000';
  end if;
  if v_issues = array['over_budget'] then
    raise exception 'over_budget' using errcode = '55000';
  end if;
  -- Purchase build: when only the booking request or the Accounts go-ahead is
  -- missing, name it (booking request first: it starts the go-ahead).
  if cardinality(v_issues) > 0 and v_issues <@ array['booking_request_not_sent', 'go_ahead_missing'] then
    if 'booking_request_not_sent' = any (v_issues) then
      raise exception 'booking_request_not_sent' using errcode = '55000';
    end if;
    raise exception 'go_ahead_missing' using errcode = '55000';
  end if;
  if cardinality(v_issues) > 0 then
    raise exception 'not_ready' using errcode = '55000';
  end if;

  insert into public.purchase_cost_versions (task_id, legal_entity_id, version_no, quote_id, request_id, stage,
    amount_paise, due_date, note, created_by)
  values (v_task.id, v_task.legal_entity_id, v_cost.version_no + 1, v_cost.quote_id, gen_random_uuid(), 'committed',
    v_cost.amount_paise, v_cost.due_date, v_cost.note, (select auth.uid()));
  update public.purchase_quotes q set status = 'selected', updated_at = now() where q.id = v_cost.quote_id;
  update public.fulfilment_tasks t
  set status = 'supplier_confirmed', selected_quote_id = v_cost.quote_id, supplier_reference = v_ref,
      supplier_confirmed_by = (select auth.uid()), supplier_confirmed_at = now(), updated_at = now()
  where t.id = v_task.id;
  -- Accounts phase 3 (20261205000630): confirmation 1 of the task's history.
  insert into public.task_confirmations (legal_entity_id, task_id, confirmation_no, quote_id, committed_version_no, amount_paise,
    supplier_reference, evidence_ids, booking_version_id, confirmed_by, confirmed_at)
  values (v_task.legal_entity_id, v_task.id, 1, v_cost.quote_id, v_cost.version_no + 1, v_cost.amount_paise, v_ref,
    coalesce((select array_agg(e.id order by e.created_at, e.id) from public.purchase_evidence e
              where e.task_id = v_task.id and e.kind = 'supplier_confirmation' and e.status = 'stored'), '{}'::uuid[]),
    authz.task_current_version(v_task.id), (select auth.uid()), now())
  on conflict (task_id, confirmation_no) do nothing;

  insert into public.outbox_events (legal_entity_id, aggregate_type, aggregate_id, event_type, payload)
  values (v_task.legal_entity_id, 'fulfilment_task', v_task.id, 'fulfilment.supplier_confirmed',
    jsonb_build_object('task_id', v_task.id, 'deal_id', v_task.deal_id, 'service_purpose', v_task.service_purpose))
  on conflict (event_type, aggregate_id) do nothing;

  perform authz.write_audit('purchase.supplier_confirmed', v_task.legal_entity_id, v_task.branch_id,
    'fulfilment_task', v_task.id, null,
    jsonb_build_object('quoteId', v_cost.quote_id, 'committedVersionNo', v_cost.version_no + 1));
  return jsonb_build_object('outcome', 'created', 'taskId', v_task.id);
end;
$$;

-- ===========================================================================
-- 2. Locks of a decision (contract 3.2)
-- ===========================================================================

-- 17.1 for decide and apply: finance head, Deal, base, change version, the
-- Deal's open Purchase tasks by id (a change) or the removed service's tasks
-- by id (a removal), then authz.cr_lock_apply (reconfirmation tasks,
-- reconfirmations, the request).
create or replace function authz.cr_lock_h(p_change_request uuid) returns public.booking_change_requests
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.booking_change_requests%rowtype;
begin
  select * into v from public.booking_change_requests q where q.id = p_change_request;
  if v.id is null then
    return null;
  end if;
  perform authz.finance_lock_deal(v.deal_id);
  perform 1 from public.deals d where d.id = v.deal_id for no key update;
  -- B1R1 (20261227000200): the versions are locked against other writers; rows that name
  -- the version may still be added until the tasks below are held.
  perform 1 from public.booking_versions b where b.id = v.base_version_id for no key update;  -- B1R1 (20261227000200)
  if v.change_version_id is not null then
    perform 1 from public.booking_versions b where b.id = v.change_version_id for no key update;  -- B1R1 (20261227000200)
  end if;
  -- B1R1 (20261227000200): a change locks the Deal's open Purchase tasks (order 17.1:
  -- versions, then tasks by id, then the request row), so a supplier confirmation
  -- either commits before the decision reads the tasks or reads the decision.
  if v.kind = 'change' then
    perform 1 from public.fulfilment_tasks t
    where t.deal_id = v.deal_id and t.department = 'purchase' and t.closed_state is null
    order by t.id for update;
  end if;
  if v.kind = 'remove_service' then
    perform 1 from public.fulfilment_tasks t
    where t.deal_id = v.deal_id and t.service_item_id = any (v.item_ids) order by t.id for update;
  end if;
  return authz.cr_lock_apply(p_change_request);
end;
$$;

-- ===========================================================================
-- 3. Booking request of the current details (contract 3.3)
-- ===========================================================================

-- A booking request for the agreed cost version was sent (by the CRM) or
-- marked as sent, after the last applied change of the service. A queued or
-- failed send does not count.
create or replace function authz.purchase_booking_request_sent(p_task uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.purchase_supplier_emails e
    cross join lateral (select * from authz.purchase_agreed_cost(p_task)) a
    where e.task_id = p_task and e.kind = 'booking_request' and e.status in ('marked_sent', 'sent')
      and e.cost_version_no = a.version_no
      -- B1R1 (20261227000200): the request is newer than the last applied change of this service.
      and e.sent_at > coalesce((
        select max(r.applied_at)
        from public.booking_change_requests r
        join public.fulfilment_tasks t on t.id = p_task
        where r.deal_id = t.deal_id and r.status = 'applied' and r.change_version_id is not null
          and t.service_item_id = any (authz.cr_changed_item_ids(r.change_version_id))), '-infinity'::timestamptz))
$$;

commit;
