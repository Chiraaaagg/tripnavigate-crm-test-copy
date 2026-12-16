-- TripNavigate CRM - issues batch 6 (lead decision, 17 December 2026): the
-- Accounts › Bills area gate.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 9 (Bills reopened) and the lead's
-- decision of 17 December 2026: with every batch 6 switch Off, today's
-- screens stay as they are. The Bills menu entry, the Bills pages and the
-- Bills actions open only while customer documents
-- (accounts_settings.customer_documents_enabled, the existing switch) is On
-- for a company the person reads bills in.
--
-- New object:
--   public.bills_area_open() returns boolean
--     False unless authz.session_ok(). True when the caller's environment is
--     known (authz.acct_synthetic() not null) and customer documents is On
--     (authz.cdoc_enabled) for at least one of:
--       * a company where the caller is Accounts (authz.acct_a_entities(),
--         less the companies where the caller also holds Purchase, Flight or
--         Visa: authz.refund_pfv), the same set public.bills_by_deal reads;
--       * the company of a branch the caller manages without a desk role
--         (authz.acct_m_branches()), the same set public.bills_by_deal reads.
--     Everyone else (Sales, Purchase, Flight, Visa, a Manager whose company
--     has customer documents Off) gets false. Navigation only: every Bills
--     read and command still decides on its own.
--
-- Rollback (forward-only): a NEW migration revoking execute on
-- public.bills_area_open() and dropping it; the app then treats the failed
-- read as "closed".
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

create function public.bills_area_open() returns boolean
language plpgsql stable security definer set search_path = '' as $$
declare
  v_a uuid[];
  v_m uuid[];
begin
  if not coalesce(authz.session_ok(), false) then
    return false;
  end if;
  if authz.acct_synthetic() is null then
    return false;
  end if;
  select coalesce(array_agg(e), array[]::uuid[]) into v_a from unnest(authz.acct_a_entities()) e where not authz.refund_pfv(e);
  v_m := authz.acct_m_branches();
  return exists (select 1 from unnest(v_a) e(id) where authz.cdoc_enabled(e.id))
      or exists (select 1 from public.branches b where b.id = any(v_m) and authz.cdoc_enabled(b.legal_entity_id));
end;
$$;

comment on function public.bills_area_open() is
  'Issues batch 6 (20261221000760): true while customer documents is On for a company where the caller reads bills (Accounts, or the branch Manager without a desk role); false for everyone else. Navigation only.';

revoke all on function public.bills_area_open() from public, anon, authenticated, service_role;
grant execute on function public.bills_area_open() to authenticated;

commit;
