-- TripNavigate CRM - issues batch 6, lead migration 4 of 5: the billing pilot
-- branch list helper (port of the billing branch's S0 setup).
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (row "…0420": no change; frozen
-- 16 December 2026). Ported unchanged from claude/billing at bc7c8445,
-- 20261215000120_bill_pilot_helper.sql (billing build contract of 3 December
-- 2026, sections 1.1 and 3).
--
-- authz.bill_pilot_branch_ids(p_entity uuid) returns uuid[]: the company's
-- billing pilot branches, read straight from
-- accounts_settings.bill_pilot_branch_ids (20261221000400); an empty array
-- when the company has no settings row. New body; nothing copied.
-- Callers: implementer B's bill migrations (authz.cdoc_group_mode, the pilot
-- check reads).
--
-- Refusal tokens: none.
-- Grants: none (internal helper; revoked from every API role).
-- Rollback (forward-only): a NEW migration with a replacement body of the same
-- signature; never drop it while the 20261221000600.. functions call it.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

create function authz.bill_pilot_branch_ids(p_entity uuid) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select s.bill_pilot_branch_ids from public.accounts_settings s where s.legal_entity_id = p_entity),
    '{}'::uuid[])
$$;
comment on function authz.bill_pilot_branch_ids(uuid) is
  'Billing (20261221000420): branches in the company''s billing pilot (accounts_settings.bill_pilot_branch_ids); empty when none. No grant.';

revoke all on function authz.bill_pilot_branch_ids(uuid) from public, anon, authenticated, service_role;

commit;
