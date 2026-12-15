-- TripNavigate CRM - write-offs Off (issues batch 1, QF "Write-offs Off").
--
-- Plan: docs/implementation/crm-issues-2026-12-12/plan.md, Batch 1 row
-- "Write-offs Off". Owner APPROVE 5 December 2026 (declutter step 4).
--
-- What changes:
--   One data change: public.accounts_settings.write_off_enabled = false on every
--   row where it is true. No schema change, no function change.
--   It goes through the same audit path as the settings commands
--   (public.admin_set_write_off, 20261205000200_accounts_settings_phase3.sql):
--   authz.settings_begin_change sets the change command and reason for this
--   transaction, the settings audit trigger authz.accounts_settings_audit
--   (newest body 20261205000270_auto_bills_since.sql:30) writes one
--   settings.accounts_changed row per changed company with columns
--   ["write_off_enabled"], the command and the reason, and
--   authz.settings_end_change restores the previous values. The guard
--   authz.accounts_settings_guard requires row_version + 1, which is set here.
--   updated_by is cleared (no signed-in person makes this change); the audit row
--   names the migration as the command.
--
-- Records: no write-off exists (verified 12 December 2026, verify-queues.md), so
-- no request or balance is touched. write_off_limit_paise is kept.
--
-- Rollback (forward-only): a Super Admin switches write-offs back On in
-- Settings (public.admin_set_write_off, with a reason). This migration is not
-- undone.

begin;
set local lock_timeout = '15s';

do $$
declare
  v_prev text[];
begin
  v_prev := authz.settings_begin_change('migration 20261216000110_qf_write_offs_off',
    'Owner APPROVE 5 December 2026 (declutter step 4): write-offs Off; applied by migration');
  update public.accounts_settings s
  set write_off_enabled = false, updated_by = null, updated_at = now(), row_version = s.row_version + 1
  where s.write_off_enabled;
  perform authz.settings_end_change(v_prev);
end;
$$;

commit;
