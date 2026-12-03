-- TripNavigate CRM - Billing (release 2), S0 lead setup (3 of 4): the pilot
-- branch list helper.
-- Plan: Tripnavigate-docs implementation/billing-2026-11-19/build-plan.md
-- section 1.2, as revised by implementation/declutter-build-2026-12-03/bl-brief.md
-- (owner, 3 Dec 2026). Contract: implementation/billing-2026-11-19/build-contract.md
-- (frozen, 3 Dec 2026) sections 1.1 and 3. Run on no database yet.
-- Written by hand with the exact name the contract freezes (section 7 item 4).
--
-- authz.bill_pilot_branch_ids(p_entity uuid) returns uuid[]: the company's
-- billing pilot branches, read straight from
-- accounts_settings.bill_pilot_branch_ids (20261215000100); an empty array
-- when the company has no settings row. Replaces agent D's copy, which read
-- the column through to_jsonb before it existed (agent D's 20261215000540:60,
-- deleted there by contract section 4 "Agent D"). New body; nothing copied.
-- Callers: agent B (authz.cdoc_group_mode, contract D9), agent D (pilot check).
--
-- Refusal tokens: none.
-- Grants: none (internal helper; revoked from every API role).
-- Rollback (forward-only): a NEW migration with a replacement body of the same
-- signature; never drop it while 20261215000300.. functions call it.

begin;
set local lock_timeout = '15s';

create function authz.bill_pilot_branch_ids(p_entity uuid) returns uuid[]
language sql stable security definer set search_path = '' as $$
  select coalesce(
    (select s.bill_pilot_branch_ids from public.accounts_settings s where s.legal_entity_id = p_entity),
    '{}'::uuid[])
$$;
comment on function authz.bill_pilot_branch_ids(uuid) is
  'Billing (20261215000120): branches in the company''s billing pilot (accounts_settings.bill_pilot_branch_ids); empty when none. No grant.';

revoke all on function authz.bill_pilot_branch_ids(uuid) from public, anon, authenticated, service_role;

commit;
