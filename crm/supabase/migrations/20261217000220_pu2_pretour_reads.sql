-- TripNavigate CRM - issues batch 2 (Purchase, PU2), item 21: pre-tour checks, reads.
--
-- Plan: Tripnavigate-docs implementation/crm-issues-2026-12-12/plan.md
-- (Batch 2), contract-batch2-purchase.md section 3.7. Owner approved the plan
-- with all recommended answers on 16 December 2026.
--
-- New reads (security definer, empty search_path, execute for authenticated
-- only):
--   public.purchase_pretour_get(p_task_id uuid) returns jsonb
--     The check of one task with its details (authz.pretour_json(task, true)):
--     null when no check applies or the caller may not read it (Purchase of
--     the company, the Deal's branch Manager, the Deal's Sales person may).
--   public.deal_pretour_checks(p_deal_id uuid) returns jsonb
--     The Deal page's Services tab: an array, [] unless the caller is the
--     Deal's branch Manager or its Sales person (owner or assignee holding
--     Sales). One object per open Purchase task of the Deal that carries a
--     check: the detail JSON without canDo, plus taskId and serviceItemId;
--     ordered by startOn, taskId. No money, no supplier cost, no supplier
--     name.
--
-- Bodies replaced (copied from the newest definition; changed lines marked
-- "-- PU2 (0220)"):
--   public.purchase_task_list()   from 20261205000740_service_change_reads.sql:113-131
--     Each row gains 'pretour': authz.pretour_json(t.id, false) (null when no
--     check applies; never a driver field).
--   public.purchase_home_counts() from 20261205000740_service_change_reads.sql:133-162
--     The object gains 'purchasePretourDue' (the caller's own open Purchase
--     tasks whose check is due today) and 'purchasePretourTaskId' (the one
--     with the earliest start date, ties by task id; null when none). The
--     early "return null" for people without the Purchase role stays.
-- Signatures, attributes and grants unchanged.
--
-- Refusal tokens: not_authorized (42501) when the session is not valid.
--
-- Rollback (forward-only): a NEW migration restoring the two replaced bodies
-- from 20261205000740 and revoking execute on the two new reads.
--
-- Apply history: written 16 December 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. New reads
-- ===========================================================================

create function public.purchase_pretour_get(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_task_id is null or not authz.pretour_can_read(p_task_id) then
    return null;
  end if;
  return authz.pretour_json(p_task_id, true);
end;
$$;

create function public.deal_pretour_checks(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_entity uuid;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select d.legal_entity_id into v_entity from public.deals d where d.id = p_deal_id;
  if v_entity is null
     or not (authz.is_branch_sales_manager(p_deal_id)
             or (authz.is_owner_or_assignee(p_deal_id) and authz.holds_active_role('sales', v_entity))) then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(x.j - 'canDo' order by x.j ->> 'startOn', x.task_id)
    from (
      select authz.pretour_json(t.id, true) || jsonb_build_object('taskId', t.id, 'serviceItemId', t.service_item_id) as j,
             t.id as task_id
      from public.fulfilment_tasks t
      where t.deal_id = p_deal_id
        and t.department = 'purchase'
        and t.closed_state is null
        and (authz.pretour_base(t.id)).kind is not null
    ) x
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.purchase_pretour_get(uuid), public.deal_pretour_checks(uuid)
from public, anon, authenticated, service_role;
grant execute on function public.purchase_pretour_get(uuid), public.deal_pretour_checks(uuid) to authenticated;

-- ===========================================================================
-- 2. Replaced reads
-- ===========================================================================

-- Replaces 20261205000740_service_change_reads.sql:113 (latest body; changed lines marked).
create or replace function public.purchase_task_list() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  if not authz.session_ok() then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(authz.purchase_task_json(t.id, false)
      -- Purchase build: computed go-ahead state and the trip cancellation flag (no amounts).
      || jsonb_build_object('goAheadState', authz.purchase_go_ahead_state(t.id),
                            'tripCancelled', authz.deal_trip_cancelled(t.deal_id),
                            'pretour', authz.pretour_json(t.id, false))  -- PU2 (0220): the pre-tour check, no driver field
      order by t.created_at desc, t.id)
    from public.fulfilment_tasks t
    where t.closed_state is null  -- Accounts phase 3 (20261205000740): a removed service is not open work
      and authz.can_read_purchase_task(t.id)
  ), '[]'::jsonb);
end;
$$;

-- Replaces 20261205000740_service_change_reads.sql:133 (latest body; changed lines marked).
create or replace function public.purchase_home_counts() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_count integer;
  v_oldest uuid;
  v_pretour integer;  -- PU2 (0220)
  v_pretour_task uuid;  -- PU2 (0220)
begin
  if not coalesce(authz.session_ok(), false) or not exists (
       select 1 from public.memberships m
       where m.user_id = v_uid and m.role_code = 'purchase' and m.status = 'active'
         and authz.holds_active_role('purchase', m.legal_entity_id)) then
    return null;
  end if;
  with changed as (
    select t.id, v.confirmed_at
    from public.fulfilment_tasks t
    join public.purchase_task_basis b on b.task_id = t.id
    join public.booking_versions v on v.id = authz.task_current_version(t.id)
    where t.assignee_user_id = v_uid and t.department = 'purchase' and t.status = 'in_progress'
      and t.closed_state is null  -- Accounts phase 3 (20261205000740)
      and authz.holds_active_role('purchase', t.legal_entity_id)
      and b.basis_version_id <> v.id
      -- 20261203000450: the same rule as the banner (changed item, non-empty diff).
      and authz.purchase_booking_diff(t.id) is not null)
  select count(*)::integer, (select c.id from changed c order by c.confirmed_at nulls last, c.id limit 1)
  into v_count, v_oldest from changed;
  -- PU2 (0220): the caller's own pre-tour checks due today; the one with the earliest start date first.
  with due as (  -- PU2 (0220)
    select t.id, (authz.pretour_base(t.id)).start_on as start_on  -- PU2 (0220)
    from public.fulfilment_tasks t  -- PU2 (0220)
    where t.assignee_user_id = v_uid and t.department = 'purchase'  -- PU2 (0220)
      and t.closed_state is null  -- PU2 (0220)
      and t.status in ('supplier_confirmed', 'completed') and t.service_purpose in ('hotel', 'transfer')  -- PU2 (0220)
      and authz.holds_active_role('purchase', t.legal_entity_id)  -- PU2 (0220)
      and authz.pretour_state(t.id) = 'due')  -- PU2 (0220)
  select count(*)::integer, (select d.id from due d order by d.start_on, d.id limit 1)  -- PU2 (0220)
  into v_pretour, v_pretour_task from due;  -- PU2 (0220)
  return jsonb_build_object('purchaseBookingChanged', v_count, 'purchaseBookingChangedTaskId', v_oldest,
                            'purchasePretourDue', v_pretour, 'purchasePretourTaskId', v_pretour_task);  -- PU2 (0220)
end;
$$;

commit;
