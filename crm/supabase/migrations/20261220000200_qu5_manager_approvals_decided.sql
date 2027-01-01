-- TripNavigate CRM - issues batch 5 (QU5): the Manager's "Decided" tab.
--
-- Plan: Tripnavigate-docs implementation/crm-issues-2026-12-12/contract-batch5-queues.md
-- sections 3.2 and 4.4 (owner answer 12, 16 December 2026).
--
-- What changes: one new read for the Decided tab of /app/approvals.
--   public.manager_approvals_decided(p_days integer default 30) returns jsonb
--     { days, truncated, items: [ { kind, id, dealId, dealReference, title,
--       refNo, decision, decidedAt, decidedByName, decidedByYou,
--       raisedByName, raisedByYou, taskId } ] }
--   Five sources, each limited to decisions taken in the last p_days days,
--   each scoped to the caller's branches, Deals with removed_at set left out:
--     cost              purchase_cost_approvals (approve only; approved_by,
--                       approved_at; raised by purchase_cost_versions.created_by
--                       of the same task and version); branch scope
--                       authz.is_branch_sales_manager(deal)
--     fare              flight_fare_approvals with status approved, returned
--                       or used ('used' = approved); decided_by, decided_at;
--                       raised by requested_by; is_branch_sales_manager(deal)
--     cancellation      deal_cancellations with decided_by and decided_at set
--                       (approve and return both set them,
--                       public.deal_cancellation_decide, newest
--                       20261206000200_conflict_code_all.sql:2984); status
--                       'approved' = approved, anything else = returned;
--                       raised by sent_by; is_branch_sales_manager(deal)
--     change            booking_change_requests with decided_by set; status
--                       'returned' = returned, else approved; raised by
--                       requested_by; refNo = ref_no (CR-...); branch_id in
--                       authz.manager_branch_ids()
--     supplier_payment  supplier_payment_requests of batch 3
--                       (20261218000200_pa_schema.sql): approval_flow rows
--                       (always route 'manager', never a Flight batch) on a
--                       Purchase task, status approved, paid or returned,
--                       decided_by set. Batch 3's decide command
--                       (20261218000300_pa_request_commands.sql) sets
--                       decided_by and decided_at on approve and on return
--                       (a return after approval overwrites them), so these
--                       are the columns read; no other column is used.
--                       refNo = ref_no (SP-...); is_branch_sales_manager(deal).
--   No amounts, supplier names, bank details, reasons or customer details:
--   the read stays safe for a Manager who also holds a desk role.
--   Order decidedAt desc, id; at most 200 items; truncated = more exist.
--   Changes: returned = returned; approved, submitted, applied and
--   not_possible = approved (each follows an approval); a withdrawn request
--   is left out, because the withdraw keeps decided_by of the earlier
--   decision and the row cannot say whether that was an approval or a return.
--   Known limit: a cancellation or a change keeps only its latest decision
--   on the row, so an earlier "returned" followed by a new decision shows
--   once, as the later decision (a resent cancellation that waits again
--   still shows its last return).
--   Who may read: as public.manager_approvals_kept (a signed-in active
--   Manager); everyone else gets 42501 not_authorized.
--   manager_approvals_kept and manager_approvals are not touched.
--
-- Refusal tokens: 42501 not_authorized; 22023 invalid_input (hint days) when
-- p_days is outside 1 to 90 (null reads as 30).
-- Rollback (forward-only): a NEW migration revoking execute on the read.
--
-- Apply history: written 16 December 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

create function public.manager_approvals_decided(p_days integer default 30) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_days integer := coalesce(p_days, 30);
  v_since timestamptz;
  v_items jsonb;
  v_total bigint;
begin
  -- The reader rule of public.manager_approvals_kept (20261214000500:56-61).
  if not coalesce(authz.session_ok(), false) or not exists (
       select 1 from public.memberships m
       where m.user_id = v_uid and m.status = 'active' and m.role_code = 'manager'
         and authz.holds_active_role('manager', m.legal_entity_id)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_days < 1 or v_days > 90 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'days';
  end if;
  v_since := now() - make_interval(days => v_days);

  with src as materialized (
    -- Cost above budget: approve only.
    select 'cost'::text as kind, a.id, d.id as deal_id, a.task_id, null::text as ref_no,
           'approved'::text as decision, a.approved_at as decided_at, a.approved_by as decided_by,
           cv.created_by as raised_by
    from public.purchase_cost_approvals a
    join public.fulfilment_tasks t on t.id = a.task_id
    join public.deals d on d.id = t.deal_id
    left join public.purchase_cost_versions cv on cv.task_id = a.task_id and cv.version_no = a.version_no
    where a.approved_at >= v_since and d.removed_at is null
      and authz.is_branch_sales_manager(d.id)
    union all
    -- Flight fares: 'used' is an approval that was used by a ticket batch.
    select 'fare', a.id, a.deal_id, null::uuid, null::text,
           case when a.status = 'returned' then 'returned' else 'approved' end,
           a.decided_at, a.decided_by, a.requested_by
    from public.flight_fare_approvals a
    join public.deals d on d.id = a.deal_id
    where a.status in ('approved', 'returned', 'used') and a.decided_by is not null
      and a.decided_at >= v_since and d.removed_at is null
      and authz.is_branch_sales_manager(a.deal_id)
    union all
    -- Trip cancellation charges: approve and return both set decided_by and decided_at.
    select 'cancellation', c.id, c.deal_id, null::uuid, null::text,
           case when c.status = 'approved' then 'approved' else 'returned' end,
           c.decided_at, c.decided_by, c.sent_by
    from public.deal_cancellations c
    join public.deals d on d.id = c.deal_id
    where c.decided_by is not null and c.decided_at is not null
      and c.decided_at >= v_since and d.removed_at is null
      and authz.is_branch_sales_manager(c.deal_id)
    union all
    -- Changes after confirmation.
    select 'change', r.id, r.deal_id, null::uuid, r.ref_no,
           case when r.status = 'returned' then 'returned' else 'approved' end,
           r.decided_at, r.decided_by, r.requested_by
    from public.booking_change_requests r
    join public.deals d on d.id = r.deal_id
    -- Decided from the status, never from decided_by alone: a withdrawn request keeps the
    -- decided_by of an earlier approval or return and cannot say which it was, so it is left out.
    where r.decided_by is not null and r.decided_at >= v_since and d.removed_at is null
      and r.status in ('returned', 'approved', 'submitted', 'applied', 'not_possible')
      and r.branch_id = any (authz.manager_branch_ids())
    union all
    -- Supplier payments (batch 3): approval-flow requests on Purchase tasks only.
    select 'supplier_payment', p.id, p.deal_id, p.task_id, p.ref_no,
           case when p.status = 'returned' then 'returned' else 'approved' end,
           p.decided_at, p.decided_by, p.requested_by
    from public.supplier_payment_requests p
    join public.fulfilment_tasks t on t.id = p.task_id
    join public.deals d on d.id = p.deal_id
    where p.approval_flow and p.route = 'manager' and t.department = 'purchase'
      and p.status in ('approved', 'paid', 'returned') and p.decided_by is not null
      and p.decided_at >= v_since and d.removed_at is null
      and authz.is_branch_sales_manager(p.deal_id)
  ), top as (
    select s.*, row_number() over (order by s.decided_at desc, s.id) as n
    from (select * from src order by decided_at desc, id limit 201) s
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'kind', t.kind,
           'id', t.id,
           'dealId', t.deal_id,
           'dealReference', d.reference,
           'title', case t.kind
             when 'cost' then coalesce(authz.sm_task_title(t.task_id), 'Service')
             when 'supplier_payment' then coalesce(authz.sm_task_title(t.task_id), 'Service')
             when 'fare' then 'Flight fares'
             when 'cancellation' then 'Trip cancellation charges'
             else 'Change after confirmation' end,
           'refNo', t.ref_no,
           'decision', t.decision,
           'decidedAt', t.decided_at,
           'decidedByName', (select p.display_name from public.staff_profiles p where p.user_id = t.decided_by),
           'decidedByYou', coalesce(t.decided_by = v_uid, false),
           'raisedByName', (select p.display_name from public.staff_profiles p where p.user_id = t.raised_by),
           'raisedByYou', coalesce(t.raised_by = v_uid, false),
           'taskId', t.task_id)
         order by t.n) filter (where t.n <= 200), '[]'::jsonb),
         count(*)
  into v_items, v_total
  from top t
  join public.deals d on d.id = t.deal_id;

  return jsonb_build_object('days', v_days, 'truncated', v_total > 200, 'items', v_items);
end;
$$;

comment on function public.manager_approvals_decided(integer) is
  'QU5: decisions on the caller''s branches in the last p_days days (cost, fare, cancellation, change, supplier payment), newest first, at most 200. No amounts, names of suppliers, reasons or bank details.';

revoke all on function public.manager_approvals_decided(integer) from public, anon, authenticated, service_role;
grant execute on function public.manager_approvals_decided(integer) to authenticated;

commit;
