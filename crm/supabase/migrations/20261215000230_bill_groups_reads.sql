-- TripNavigate CRM - billing S1 (slice A): the Book now price box read.
--
-- Plan: docs/implementation/billing-2026-11-19/build-plan.md section 3.1 and
-- docs/implementation/declutter-build-2026-12-03/bl-brief.md (3 December
-- 2026).
--
-- New read:
--   public.bill_prices_card(p_deal_id uuid) returns jsonb
--     The price box card (authz.bill_card_json, 20261215000220) of the
--     Deal's open booking draft, else of its confirmed booking; null when
--     the Deal has neither, or the booking is not a package. Plan only: no
--     writes (a group not made yet shows ref 'new:<key>' and id null).
--     Who may read: a signed-in staff member who may read the Deal's selling
--     total (authz.can_read_deal_commercial), or a Manager filling a change
--     for an absent owner (authz.cr_manager_may_edit on the draft), and who
--     holds no Purchase, Flight or Visa role in the Deal's company
--     (authz.refund_pfv). Everyone else, and an unknown Deal, gets 42501
--     not_authorized (no existence leak). Purchase, Flight and Visa never
--     see selling prices.
-- Not behind a switch: the card says switchOn and show; the screen shows the
-- price box only when show is true. With the switch Off nothing behaves
-- differently.
--
-- Refusal tokens: 42501 not_authorized.
-- Rollback (forward-only): a NEW migration revoking execute on the read.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

create function public.bill_prices_card(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_entity uuid;
  v_ver public.booking_versions%rowtype;
begin
  if not coalesce(authz.session_ok(), false) or p_deal_id is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select d.legal_entity_id into v_entity from public.deals d where d.id = p_deal_id;
  if v_entity is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_ver from public.booking_versions v
  where v.deal_id = p_deal_id and v.status in ('draft', 'confirmed')
  order by (v.status = 'draft') desc, v.version_no desc
  limit 1;
  if not (coalesce(authz.can_read_deal_commercial(p_deal_id), false)
          or (coalesce(v_ver.status = 'draft', false) and coalesce(authz.cr_manager_may_edit(v_ver.id), false)))
     or authz.refund_pfv(v_entity) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if v_ver.id is null or v_ver.service_type <> 'package' then
    return null;
  end if;
  return authz.bill_card_json(v_ver.id);
end;
$$;

comment on function public.bill_prices_card(uuid) is
  'Billing S1: the Book now price box card of the Deal''s draft, else its confirmed booking (money as text paise). Readers of the selling total only; never Purchase, Flight or Visa.';

revoke all on function public.bill_prices_card(uuid) from public, anon, authenticated, service_role;
grant execute on function public.bill_prices_card(uuid) to authenticated;

commit;
