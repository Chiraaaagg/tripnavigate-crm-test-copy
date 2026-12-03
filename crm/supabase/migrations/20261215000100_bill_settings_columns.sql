-- TripNavigate CRM - Billing (release 2), S0 lead setup (1 of 4): the two
-- billing switches on accounts_settings.
-- Plan: Tripnavigate-docs implementation/billing-2026-11-19/build-plan.md
-- section 1.2, as revised by implementation/declutter-build-2026-12-03/bl-brief.md
-- (owner, 3 Dec 2026). Contract: implementation/billing-2026-11-19/build-contract.md
-- (frozen, 3 Dec 2026) sections 1.1, 2 (D1, D2, D9) and 3. Run on no database yet.
-- Written by hand with the exact name the contract freezes (section 7 item 2).
--
-- 1. accounts_settings.service_prices_enabled (boolean, Off): the Book now
--    "Services billed separately" box. On for a branch only when the branch is
--    also in bill_pilot_branch_ids (contract D2; read by agent A's
--    authz.bill_service_prices_on).
-- 2. accounts_settings.bill_pilot_branch_ids (uuid[], empty): branches in the
--    billing pilot. Their Deals are billed per bill group; empty = no pilot
--    (Phase 2 and 3 rules). Decision D1: uuid[]. Check: no null element, no
--    duplicate, at most 50 (authz.bill_branch_ids_ok, new here because a check
--    constraint cannot hold a subquery). Whether each id is a branch of the
--    company is checked by the setter (20261215000110), not by the column.
-- 3. authz.accounts_settings_audit() re-created. Body copied from
--    20261205000270_auto_bills_since.sql:30-58 (the newest body; nothing later
--    replaces it) with the two column names added to the list (names only,
--    never values).
--
-- Both switches are Off through build and deploy; each On is its own owner
-- APPROVE (bl-brief "Switches").
--
-- Refusal tokens: none (column checks raise 23514).
-- Rollback (forward-only): a NEW migration restoring authz.accounts_settings_audit
-- from 20261205000270:30; the columns stay (older code never reads them) and
-- stay Off. Never delete rows.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Column check helper
-- ===========================================================================

-- True for a list without null elements, without duplicates and with at most
-- 50 entries. Immutable: used by the column check below.
create function authz.bill_branch_ids_ok(p_ids uuid[]) returns boolean
language sql immutable security definer set search_path = '' as $$
  select p_ids is not null
    and cardinality(p_ids) <= 50
    and array_position(p_ids, null) is null
    and cardinality(p_ids) = (select count(distinct e) from unnest(p_ids) e)
$$;
comment on function authz.bill_branch_ids_ok(uuid[]) is
  'Billing (20261215000100): the accounts_settings.bill_pilot_branch_ids check (no null, no duplicate, at most 50). No grant.';

-- ===========================================================================
-- 2. Columns
-- ===========================================================================

alter table public.accounts_settings
  add column service_prices_enabled boolean not null default false,
  add column bill_pilot_branch_ids uuid[] not null default '{}'::uuid[]
    constraint accounts_settings_bill_pilot_branch_ids_check check (authz.bill_branch_ids_ok(bill_pilot_branch_ids));

comment on column public.accounts_settings.service_prices_enabled is
  'Billing: the Book now ''Services billed separately'' box. On for a branch only when the branch is also in bill_pilot_branch_ids.';
comment on column public.accounts_settings.bill_pilot_branch_ids is
  'Billing: branches in the billing pilot. Their Deals are billed per bill group; empty = no pilot (Phase 2 and 3 rules).';

-- ===========================================================================
-- 3. Settings audit: the two new column names (body from 20261205000270:30)
-- ===========================================================================

create or replace function authz.accounts_settings_audit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_cols text[] := array[]::text[];
  v_col text;
  v_old jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) end;
  v_new jsonb := to_jsonb(new);
  v_reason text := left(nullif(btrim(coalesce(current_setting('tripnavigate.change_reason', true), ''), E' \t\r\n'), ''), 500);
  v_command text := left(nullif(btrim(coalesce(current_setting('tripnavigate.change_command', true), ''), E' \t\r\n'), ''), 100);
begin
  foreach v_col in array array['exception_owner_user_id', 'tally_export_enabled',
                               'customer_documents_enabled', 'refunds_enabled',
                               -- Accounts phase 3 (20261205000200)
                               'auto_bills_enabled', 'auto_bill_release_enabled', 'write_off_enabled',
                               'write_off_limit_paise', 'tally_xml_enabled', 'tally_company_name',
                               'auto_bills_since',  -- Accounts phase 3 (20261205000270)
                               -- Billing (20261215000100)
                               'service_prices_enabled', 'bill_pilot_branch_ids'] loop
    if tg_op = 'INSERT' or (v_old -> v_col) is distinct from (v_new -> v_col) then
      v_cols := v_cols || v_col;
    end if;
  end loop;
  if tg_op = 'UPDATE' and cardinality(v_cols) = 0 then
    return null;
  end if;
  perform authz.write_audit('settings.accounts_changed', new.legal_entity_id, null, 'accounts_settings', new.legal_entity_id,
    v_reason, jsonb_build_object('operation', lower(tg_op), 'columns', to_jsonb(v_cols), 'command', v_command,
      'rowVersion', new.row_version));
  return null;
end;
$$;

revoke all on function authz.bill_branch_ids_ok(uuid[]) from public, anon, authenticated, service_role;

commit;
