-- TripNavigate CRM - Batch 1 release 1 (B1R1), file 1 of 4: the branch Manager
-- moves booked or finished work to another person of the same desk.
--
-- Contract: batch 1 release 1, section 1 (with corrections K2 and K3).
--
-- Replaced (same signature, attributes and grants; changed lines marked
-- "B1R1 (20261227000100)"):
--   authz.fulfilment_tasks_state_guard(): body copied from
--     20261205000700_service_change_schema.sql:101-156. Under
--     authz.task_transition = 'reassign' the assignee, and nothing else, of an
--     open booked or completed task may change.
--   public.flight_group_reassign(uuid, uuid, uuid, text, uuid): body copied from
--     20261206000200_conflict_code_all.sql:4136-4233. A group with no flight in
--     progress whose open flights are completed moves those; when a group in
--     progress moves, the open completed flights of the expected person move with
--     it. Both audit rows carry 'status'.
--
-- New:
--   public.purchase_task_reassign(uuid, uuid, uuid, text): the three-argument
--     function (20261206000200_conflict_code_all.sql:6157-6224, not changed by this
--     file) with a reason. A booked Purchase task and a completed Visa task move
--     with a reason of 10 to 300 characters; a task in progress moves as with
--     three arguments, the reason optional. The reason is kept in the audit row.
--
-- No refusal tokens change. New hints: invalid_input 'reason' and not_ready
-- 'task_closed' (purchase_task_reassign with four arguments).
--
-- Rollback (forward-only): a NEW migration restoring the two bodies from the lines
-- above and dropping public.purchase_task_reassign(uuid, uuid, uuid, text). The app
-- is rolled back first. Moves already made stay valid.
-- Apply history: run on no database yet (tests run in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- Replaces 20261205000700_service_change_schema.sql:101 (latest body; changed lines marked).
create or replace function authz.fulfilment_tasks_state_guard() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_transition text := coalesce(current_setting('authz.task_transition', true), '');
begin
  -- Accounts phase 3 (20261205000700): closing a task (LD31) sets the four closed columns together, once,
  -- under authz.task_transition = 'close' (an applied service removal), and
  -- changes nothing else - whatever the task's status. They never change again.
  if old.closed_state is null and new.closed_state is not null then
    if v_transition = 'close'
       and (to_jsonb(new) - array['closed_state', 'closed_at', 'closed_by', 'closed_change_request_id', 'updated_at'])
           = (to_jsonb(old) - array['closed_state', 'closed_at', 'closed_by', 'closed_change_request_id', 'updated_at']) then
      return new;
    end if;
    raise exception 'fulfilment tasks are closed only by an applied service removal' using errcode = '42501';
  end if;
  if (new.closed_state, new.closed_at, new.closed_by, new.closed_change_request_id)
     is distinct from (old.closed_state, old.closed_at, old.closed_by, old.closed_change_request_id) then
    raise exception 'a closed task stays closed' using errcode = '42501';
  end if;
  -- B1R1 (20261227000100): booked or finished open work moves to another person
  -- only under authz.task_transition = 'reassign', and only the assignee changes.
  if v_transition = 'reassign' and old.status in ('supplier_confirmed', 'completed')
     and old.closed_state is null
     and new.assignee_user_id is not null
     and new.assignee_user_id is distinct from old.assignee_user_id
     and (to_jsonb(new) - array['assignee_user_id', 'updated_at'])
         = (to_jsonb(old) - array['assignee_user_id', 'updated_at']) then
    return new;
  end if;
  if old.status = 'supplier_confirmed' then
    -- Accounts phase 3 (20261205000630): an applied reconfirmation moves the
    -- supplier reference and the confirming person / time, nothing else.
    if v_transition = 'reconfirm'
       and (to_jsonb(new) - array['supplier_reference', 'supplier_confirmed_by', 'supplier_confirmed_at', 'updated_at'])
           = (to_jsonb(old) - array['supplier_reference', 'supplier_confirmed_by', 'supplier_confirmed_at', 'updated_at']) then
      return new;
    end if;
    raise exception 'supplier-confirmed tasks are immutable' using errcode = '42501';
  end if;
  -- B1.1c: completed visa work is final; only in_progress -> completed.
  if old.status = 'completed' then
    raise exception 'completed tasks are immutable' using errcode = '42501';
  end if;
  if new.status = 'completed' and (old.status <> 'in_progress' or new.assignee_user_id is distinct from old.assignee_user_id) then
    raise exception 'fulfilment task status cannot move this way' using errcode = '42501';
  end if;
  if old.status = 'not_started' and new.status = 'supplier_confirmed' then
    raise exception 'fulfilment task status cannot move this way' using errcode = '42501';
  end if;
  if old.status = 'in_progress' and new.status = 'not_started' and v_transition <> 'release' then
    raise exception 'fulfilment task status cannot move this way' using errcode = '42501';
  end if;
  -- Review L1: the assignee may change only by reassignment (in_progress -> in_progress);
  -- never together with supplier confirmation.
  if old.status = 'in_progress' and new.status = 'supplier_confirmed'
     and new.assignee_user_id is distinct from old.assignee_user_id then
    raise exception 'fulfilment task assignee cannot change at supplier confirmation' using errcode = '42501';
  end if;
  if old.status = 'in_progress' and new.status = 'in_progress'
     and new.assignee_user_id is distinct from old.assignee_user_id and v_transition <> 'reassign' then
    raise exception 'fulfilment task assignee changes only through reassignment' using errcode = '42501';
  end if;
  return new;
end;
$$;

-- public.purchase_task_reassign(uuid, uuid, uuid, text): new, from the three-argument body (changed lines marked).
create function public.purchase_task_reassign(p_task_id uuid, p_expected_assignee uuid, p_to_user_id uuid, p_reason text)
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

  perform authz.write_audit('fulfilment.task_reassigned', v_task.legal_entity_id, v_task.branch_id,
    -- B1R1 (20261227000100): the reason and the status the task has.
    'fulfilment_task', v_task.id, v_reason,
    jsonb_build_object('dealId', v_task.deal_id, 'fromUserId', v_from, 'toUserId', p_to_user_id, 'status', v_task.status));
  return jsonb_build_object('taskId', v_task.id, 'outcome', 'created');
end;
$$;

revoke all on function public.purchase_task_reassign(uuid, uuid, uuid, text) from public, anon, authenticated, service_role;
grant execute on function public.purchase_task_reassign(uuid, uuid, uuid, text) to authenticated;

-- Replaces 20261206000200_conflict_code_all.sql:4136 (latest body; changed lines marked).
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
