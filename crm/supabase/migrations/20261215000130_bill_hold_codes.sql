-- TripNavigate CRM - Billing (release 2), S0 lead setup (4 of 4): the hold
-- codes of a held automatic bill.
-- Plan: Tripnavigate-docs implementation/billing-2026-11-19/build-plan.md
-- section 1.7, as revised by implementation/declutter-build-2026-12-03/bl-brief.md
-- (owner, 3 Dec 2026). Contract: implementation/billing-2026-11-19/build-contract.md
-- (frozen, 3 Dec 2026) sections 1.6, 2.1 (D8) and 3. Run on no database yet.
-- Written by hand with the exact name the contract freezes (section 7 item 5).
--
-- customer_documents_hold_reasons_check dropped and re-added with the 15
-- codes of contract 1.6, in this order: the eleven of Accounts phase 3
-- (20261205000200_accounts_settings_phase3.sql:232-235), then
-- service_price_missing / prices_do_not_add_up / grouping_changed (agent B)
-- and flight_cost_split_needed (contract D8, owner decision 3 Dec 2026).
-- Statement moved from agent B's 20261215000300:117-125 (contract section 4
-- "Agent B"), with the fifteenth code added. The codes are raised by agent B's
-- 20261215000310 and 0330 only; nothing here raises them. The new check
-- accepts every row the old one accepted.
-- Same list in src/modules/customer-documents/contracts.ts HOLD_CODES.
--
-- Refusal tokens: none (the check raises 23514).
-- Rollback (forward-only): a NEW migration re-adding the eleven-code check,
-- only once no row holds one of the four new codes.

begin;
set local lock_timeout = '15s';

alter table public.customer_documents drop constraint customer_documents_hold_reasons_check;
alter table public.customer_documents
  add constraint customer_documents_hold_reasons_check
    check (array_position(hold_reasons, null) is null and hold_reasons <@ array['company_identity_missing', 'billing_not_verified',
      'amount_mismatch', 'amount_zero', 'newer_version_waiting', 'receipt_not_money', 'cancellation_open', 'change_open',
      'refund_open', 'duplicate_cover', 'number_conflict',
      -- Billing (20261215000130, contract 1.6)
      'service_price_missing', 'prices_do_not_add_up', 'grouping_changed', 'flight_cost_split_needed']::text[]);

comment on column public.customer_documents.hold_reasons is
  'Why an automatic draft is held, in this order: company_identity_missing, billing_not_verified, amount_mismatch, amount_zero, newer_version_waiting, receipt_not_money, cancellation_open, change_open, refund_open, duplicate_cover, number_conflict, service_price_missing, prices_do_not_add_up, grouping_changed, flight_cost_split_needed (billing contract 1.6). Empty unless auto_state = held.';

commit;
