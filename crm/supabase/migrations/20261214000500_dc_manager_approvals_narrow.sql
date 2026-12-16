-- TripNavigate CRM - declutter: the Manager's kept approvals (DC0, DB-L).
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-contract.md
-- section 6.1 and build-plan.md section 4.
--
-- What changes: one new read for the narrowed Manager Approvals page.
--   public.manager_approvals_kept() returns jsonb
--     { costsAboveBudget: [...], flightFares: [...],
--       counts: { costs, fares, cancellations, changes, total } }
--   The two arrays are taken from public.manager_approvals() (newest body
--   20261205000520_rate_contract_quote.sql:310; the contract's "0780" is an
--   older guess: 20261205000780 does not re-create it), so their item shape,
--   order and cap (50) are exactly today's. The cancellation and change rows
--   stay with their own reads (loadManagerCancellations,
--   loadChangeRequests); only their counts are here:
--     costs          authz.sm_manager_cost_rows() rows not proposed by the
--                    caller (as authz.sm_home_counts,
--                    20261205000750_closed_tasks_work_lists.sql:471)
--     fares          authz.flight_manager_fare_rows() the caller may approve
--                    (20261205000750:469)
--     cancellations  authz.sm_manager_cancellations_json() rows with
--                    canDecide (20261205000750:484)
--     changes        change requests the caller may decide: the to_approve
--                    rule of public.change_requests_list
--                    (20261205000780_manager_approves_final.sql:1227):
--                    requested, not the caller's own, in a branch the caller
--                    manages without a Purchase, Flight or Visa role (or asked
--                    as a Manager), and authz.cr_is_approver
--     total          the sum of the four.
--   Who may read: as public.manager_approvals (a signed-in active Manager);
--   everyone else gets 42501 not_authorized. Supplier payments, funding, bank
--   details and supplier checks are not in this read (they leave the page).
-- Not behind a switch: a read only; public.manager_approvals() is unchanged.
--
-- Refusal tokens: 42501 not_authorized.
-- Rollback (forward-only): a NEW migration revoking execute on the read.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

create function public.manager_approvals_kept() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_all jsonb;
  v_m uuid[];
  v_costs bigint;
  v_fares bigint;
  v_cancellations bigint;
  v_changes bigint;
begin
  -- The reader rule of public.manager_approvals (20261205000520:310).
  if not coalesce(authz.session_ok(), false) or not exists (
       select 1 from public.memberships m
       where m.user_id = v_uid and m.status = 'active' and m.role_code = 'manager'
         and authz.holds_active_role('manager', m.legal_entity_id)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  -- The two kept lists, exactly as today's page shows them.
  v_all := public.manager_approvals();

  select count(*) into v_costs from authz.sm_manager_cost_rows() r where r.created_by <> v_uid;
  select count(*) into v_fares from authz.flight_manager_fare_rows() r where r.can_approve;
  select count(*) into v_cancellations
  from jsonb_array_elements(coalesce(authz.sm_manager_cancellations_json(), '[]'::jsonb)) c
  where (c ->> 'canDecide')::boolean;
  v_m := array(select b.id from public.branches b
               where b.id = any (authz.manager_branch_ids()) and not authz.refund_pfv(b.legal_entity_id));
  select count(*) into v_changes
  from public.booking_change_requests r
  where r.status = 'requested' and r.requested_by <> v_uid
    and (r.branch_id = any (v_m) or r.requested_as = 'manager')
    and authz.cr_is_approver(r.id);

  return jsonb_build_object(
    'costsAboveBudget', coalesce(v_all -> 'costsAboveBudget', '[]'::jsonb),
    'flightFares', coalesce(v_all -> 'flightFares', '[]'::jsonb),
    'counts', jsonb_build_object(
      'costs', v_costs,
      'fares', v_fares,
      'cancellations', v_cancellations,
      'changes', v_changes,
      'total', v_costs + v_fares + v_cancellations + v_changes));
end;
$$;
comment on function public.manager_approvals_kept() is
  'Declutter: the Manager Approvals page after the change-over - costs above budget and flight fares (items as public.manager_approvals) and the counts of costs, fares, cancellations and change requests the caller may decide.';

revoke all on function public.manager_approvals_kept() from public, anon, authenticated, service_role;
grant execute on function public.manager_approvals_kept() to authenticated;

commit;
