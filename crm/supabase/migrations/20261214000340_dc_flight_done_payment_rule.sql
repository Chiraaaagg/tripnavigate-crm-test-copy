-- TripNavigate CRM - declutter: one payment made marks the Deal's flights paid
-- (DC3, DB-P).
--
-- Plan: dc3-brief.md (DB-P, 0340), build-contract.md section 6.2; owner answer
-- 10 (3 December 2026): one recorded payment for the Deal's flights is enough
-- to mark the flight done.
--
-- Replaced body: authz.flight_money_issues(p_deal uuid), newest body
-- 20261205000770_removed_flight_visa_work.sql:96-115. Copied as is, with one
-- added condition in each of the two payment cases (marked "DC
-- (20261214000340)"): while the switch payments_tracking is On and the Deal has
-- at least one payment made for its flights that is not cancelled (voided),
-- payment_missing and payment_returned are not raised. Earlier paid states of
-- the old payment requests still count (authz.flight_batch_payment is
-- unchanged). fare_approval_pending is unchanged. With the switch Off the
-- function answers exactly as before.
--
-- Callers (unchanged): authz.flight_done_issues, the flight workspace reads and
-- the flight home links (20261201000120, 20261201000180).
--
-- Rollback (forward-only): turn the switch Off; or a NEW migration re-creating
-- the body of 20261205000770:96 without the added conditions.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- Replaces 20261205000770_removed_flight_visa_work.sql:96 (newest body; changed lines marked).
create or replace function authz.flight_money_issues(p_deal uuid) returns text[]
language sql stable security definer set search_path = '' as $$
  select array_remove(array[
    case when exists (select 1 from public.flight_fare_approvals a where a.deal_id = p_deal and a.status = 'pending')
         then 'fare_approval_pending' end,
    case when exists (select 1 from public.flight_ticket_batches b
                      cross join lateral authz.flight_batch_payment(b.id) x
                      where b.deal_id = p_deal and b.supplier_cost_paise > 0 and not x.paid
                        and x.state not in ('direct_returned', 'request_returned')
                        -- Accounts phase 3 (20261205000770): a batch of a removed flight is settled through its charges
                        and not exists (select 1 from public.fulfilment_tasks ct where ct.id = b.cost_task_id and ct.closed_state is not null))
              -- DC (20261214000340): one payment made for the Deal's flights is enough while payments_tracking is On.
              and not (authz.dc_switch_on('payments_tracking') and exists (select 1 from public.supplier_payments_made m
                       where m.deal_id = p_deal and m.department = 'flight' and m.voided_at is null))
         then 'payment_missing' end,
    case when exists (select 1 from public.flight_ticket_batches b
                      cross join lateral authz.flight_batch_payment(b.id) x
                      where b.deal_id = p_deal and b.supplier_cost_paise > 0 and not x.paid
                        and x.state in ('direct_returned', 'request_returned')
                        and not exists (select 1 from public.fulfilment_tasks ct where ct.id = b.cost_task_id and ct.closed_state is not null))  -- Accounts phase 3 (20261205000770)
              -- DC (20261214000340): one payment made for the Deal's flights is enough while payments_tracking is On.
              and not (authz.dc_switch_on('payments_tracking') and exists (select 1 from public.supplier_payments_made m
                       where m.deal_id = p_deal and m.department = 'flight' and m.voided_at is null))
         then 'payment_returned' end
  ]::text[], null)
$$;

commit;
