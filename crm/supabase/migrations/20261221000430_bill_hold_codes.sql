-- TripNavigate CRM - issues batch 6, lead migration 5 of 5: the hold codes of
-- a held automatic bill (port of the billing branch's S0 setup).
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 7 (row "…0430") and D8 (frozen
-- 16 December 2026). Ported from claude/billing at bc7c8445,
-- 20261215000130_bill_hold_codes.sql (billing build contract of 3 December
-- 2026, sections 1.6, 2.1 D8 and 3).
--
-- customer_documents_hold_reasons_check dropped and re-added with 14 codes, in
-- this order: the eleven of Accounts phase 3
-- (20261205000200_accounts_settings_phase3.sql:232-235, the only definition:
-- sorted search of all migrations on 17 December 2026), then
-- service_price_missing (a service priced per service lost its price through a
-- change), grouping_changed (implementer B) and flight_cost_split_needed
-- (billing contract D8, owner decision 3 December 2026). The codes are raised
-- by implementer B's 20261221000600.. migrations only; nothing here raises
-- them. The new check accepts every row the old one accepted.
-- Same list in src/modules/customer-documents/contracts.ts HOLD_CODES.
--
-- Changed against the billing branch (batch 6 contract D8, owner Q10): the
-- code prices_do_not_add_up is NOT added (no typed split any more).
--
-- Refusal tokens: none (the check raises 23514).
-- Rollback (forward-only): a NEW migration re-adding the eleven-code check,
-- only once no row holds one of the three new codes.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

alter table public.customer_documents drop constraint customer_documents_hold_reasons_check;
alter table public.customer_documents
  add constraint customer_documents_hold_reasons_check
    check (array_position(hold_reasons, null) is null and hold_reasons <@ array['company_identity_missing', 'billing_not_verified',
      'amount_mismatch', 'amount_zero', 'newer_version_waiting', 'receipt_not_money', 'cancellation_open', 'change_open',
      'refund_open', 'duplicate_cover', 'number_conflict',
      -- Billing (20261221000430; batch 6 contract section 7)
      'service_price_missing', 'grouping_changed', 'flight_cost_split_needed']::text[]);

comment on column public.customer_documents.hold_reasons is
  'Why an automatic draft is held, in this order: company_identity_missing, billing_not_verified, amount_mismatch, amount_zero, newer_version_waiting, receipt_not_money, cancellation_open, change_open, refund_open, duplicate_cover, number_conflict, service_price_missing, grouping_changed, flight_cost_split_needed (issues batch 6 contract section 7). Empty unless auto_state = held.';

commit;
