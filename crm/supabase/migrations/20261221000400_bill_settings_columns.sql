-- TripNavigate CRM - issues batch 6, lead migration 2 of 5: the billing pilot
-- branch list on accounts_settings (port of the billing branch's S0 setup).
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 5.1, 7 (row "…0400") and D7 (frozen
-- 16 December 2026). Ported from claude/billing at bc7c8445,
-- 20261215000100_bill_settings_columns.sql (billing build contract of
-- 3 December 2026, sections 1.1, 2 D1 and 3).
--
-- What changes:
--   1. New authz.bill_branch_ids_ok(uuid[]) (as on the branch): true for a list
--      without null elements, without duplicates and with at most 50 entries.
--      Immutable; used by the column check (a check constraint cannot hold a
--      subquery). Internal, no grant.
--   2. accounts_settings.bill_pilot_branch_ids (uuid[], not null, default
--      empty; constant default, no table rewrite): branches in the billing
--      pilot. Their Deals are billed per bill group; empty = no pilot (Phase 2
--      and 3 rules). Whether each id is a branch of the company is checked by
--      the setter (20261221000410), not by the column.
--   3. authz.accounts_settings_audit() re-created. Body copied from
--      20261205000270_auto_bills_since.sql:30-58 (the newest body: sorted
--      search of all migrations on 17 December 2026) with the one column name
--      added to the list (names only, never values).
--
-- Changed against the billing branch (batch 6 contract D7): the column
-- service_prices_enabled and its audit key are NOT ported. Price per service
-- is the company-wide workflow switch service_prices (20261221000100).
--
-- Refusal tokens: none (the column check raises 23514).
-- Audit: settings.accounts_changed by the existing trigger (column names only).
-- Rollback (forward-only): a NEW migration restoring
-- authz.accounts_settings_audit from 20261205000270:30; the column stays empty
-- (older code never reads it). Never delete rows.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Column check helper (as 20261215000100 of the billing branch)
-- ===========================================================================

create function authz.bill_branch_ids_ok(p_ids uuid[]) returns boolean
language sql immutable security definer set search_path = '' as $$
  select p_ids is not null
    and cardinality(p_ids) <= 50
    and array_position(p_ids, null) is null
    and cardinality(p_ids) = (select count(distinct e) from unnest(p_ids) e)
$$;
comment on function authz.bill_branch_ids_ok(uuid[]) is
  'Billing (20261221000400): the accounts_settings.bill_pilot_branch_ids check (no null, no duplicate, at most 50). No grant.';

-- ===========================================================================
-- 2. Column
-- ===========================================================================

alter table public.accounts_settings
  add column bill_pilot_branch_ids uuid[] not null default '{}'::uuid[]
    constraint accounts_settings_bill_pilot_branch_ids_check check (authz.bill_branch_ids_ok(bill_pilot_branch_ids));

comment on column public.accounts_settings.bill_pilot_branch_ids is
  'Billing: branches in the billing pilot. Their Deals are billed per bill group; empty = no pilot (Phase 2 and 3 rules).';

-- ===========================================================================
-- 3. Settings audit: the new column name (body from 20261205000270:30-58)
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
                               'auto_bills_since',  -- Accounts phase 3 (20261205000270); B6: comma added
                               'bill_pilot_branch_ids'] loop  -- B6 (20261221000400)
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
