-- TripNavigate CRM - declutter: checked receipts of a Deal (DC0, DB-L).
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-contract.md
-- section 6.1 and build-plan.md section 4 (money fence).
--
-- What changes: one new read for the Sales Money tab ("Checked by Accounts").
--   public.deal_checked_receipts(p_deal_id uuid) returns jsonb
--     [{ id, receiptNo, amountPaise, mode, receivedOn, status }]
--     Receipts Accounts has checked: status verified (bank transfer, UPI,
--     cash) or cleared (a cheque checked and cleared by the bank); newest
--     first (received on, then recorded at, then id). amountPaise is text
--     (paise, as every money read). No proof file ids, no payer details, no
--     reference, no names. An empty array when there is none.
--   Who may read: a signed-in staff member who may read the Deal's selling
--   total (authz.can_read_deal_commercial: the Sales owner, a branch Manager,
--   Accounts, Super Admin...) and who holds no Purchase, Flight or Visa role in
--   the Deal's company (authz.refund_pfv). Everyone else, and an unknown Deal,
--   gets 42501 not_authorized (no existence leak). Purchase, Flight and Visa
--   never see customer payments.
-- Not behind a switch: a read only; nothing behaves differently until the
-- screen calls it.
--
-- Refusal tokens: 42501 not_authorized.
-- Rollback (forward-only): a NEW migration revoking execute on the read.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

create function public.deal_checked_receipts(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_entity uuid;
begin
  if not coalesce(authz.session_ok(), false) or p_deal_id is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select d.legal_entity_id into v_entity from public.deals d where d.id = p_deal_id;
  if v_entity is null
     or not coalesce(authz.can_read_deal_commercial(p_deal_id), false)
     or authz.refund_pfv(v_entity) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', r.id,
             'receiptNo', r.receipt_no,
             'amountPaise', r.amount_paise::text,
             'mode', r.mode,
             'receivedOn', r.received_on,
             'status', r.status)
           order by r.received_on desc, r.recorded_at desc, r.id desc)
    from public.customer_receipts r
    where r.deal_id = p_deal_id and r.legal_entity_id = v_entity and r.status in ('verified', 'cleared')), '[]'::jsonb);
end;
$$;
comment on function public.deal_checked_receipts(uuid) is
  'Declutter: receipts of a Deal checked by Accounts (verified, or cleared cheques), newest first, for the Sales Money tab. Readers of the Deal''s selling total only; never Purchase, Flight or Visa. No proof file ids.';

revoke all on function public.deal_checked_receipts(uuid) from public, anon, authenticated, service_role;
grant execute on function public.deal_checked_receipts(uuid) to authenticated;

commit;
