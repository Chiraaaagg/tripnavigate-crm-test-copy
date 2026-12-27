-- TripNavigate CRM - issues batch 6 (price per service, items 09 and 10),
-- implementer A, migration 6 of 6: the read of the "Price per service" card.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 3 (D6), 5.3 and 6.7 (frozen
-- 16 December 2026).
--
-- What changes:
--   1. New public.booking_service_prices(uuid) (stable). Null without a
--      session, for a Deal the caller cannot read, without a booking version,
--      or when the caller has neither authz.can_read_deal_commercial(deal) nor
--      authz.cr_manager_may_edit(version). A holder of Purchase is refused by
--      can_read_deal_commercial itself; Flight, the Visa desk and Super Admin
--      hold no deal.read_commercial. Version: the open package draft, else the
--      confirmed version. Model 1: {versionId, versionNo, model}. Model 2: the
--      card of contract 6.7 (money as decimal strings; rows ordered by item
--      number, then service, adult, child, infant).
--
-- Refusal tokens: none (null instead). Audit: none (read).
-- Rollback (forward-only): a NEW migration revoking execute from authenticated.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

create function public.booking_service_prices(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v public.booking_versions%rowtype;
  v_commercial boolean;
  v_manager boolean;
  v_state text;
  v_rows jsonb;
  v_stale jsonb;
  v_discounts jsonb;
begin
  if p_deal_id is null or not coalesce(authz.session_ok(), false) or not coalesce(authz.can_read_deal(p_deal_id), false) then
    return null;
  end if;
  select * into v from public.booking_versions x
  where x.deal_id = p_deal_id and x.service_type = 'package' and x.status = 'draft'
  order by x.version_no desc limit 1;
  if v.id is null then
    select * into v from public.booking_versions x
    where x.deal_id = p_deal_id and x.status = 'confirmed'
    order by x.version_no desc limit 1;
  end if;
  if v.id is null then
    return null;
  end if;
  v_commercial := coalesce(authz.can_read_deal_commercial(p_deal_id), false);
  v_manager := coalesce(authz.cr_manager_may_edit(v.id), false);
  if not (v_commercial or v_manager) then
    return null;
  end if;
  if v.pricing_model <> 2 then
    return jsonb_build_object('versionId', v.id, 'versionNo', v.version_no, 'model', 1);
  end if;
  v_state := authz.sp_state(v.id);

  with e as (
    select x.* from authz.sp_expected(v.id) x
  )
  select coalesce(jsonb_agg(jsonb_build_object(
      'itemId', e.service_item_id, 'itemNo', e.item_no, 'serviceType', e.service_type,
      'title', authz.service_item_title(e.service_type, f.facts),
      'basis', e.basis, 'quantity', e.quantity,
      'costPaise', p.cost_paise::text, 'markupPaise', p.markup_paise::text, 'sellingPaise', p.selling_paise::text,
      'lineTotalPaise', p.line_total_paise::text,
      'suggestedCostPaise', e.suggested_cost_paise::text,
      'stored', p.service_item_id is not null,
      'stale', p.service_item_id is not null and p.quantity <> e.quantity)
    order by e.item_no, array_position(array['service', 'adult', 'child', 'infant'], e.basis)), '[]'::jsonb)
    into v_rows
  from e
  join public.service_item_facts f on f.service_item_id = e.service_item_id and f.booking_version_id = v.id
  left join public.booking_version_service_prices p
    on p.booking_version_id = v.id and p.service_item_id = e.service_item_id and p.basis = e.basis;

  select coalesce(jsonb_agg(jsonb_build_object('itemNo', i.item_no, 'basis', p.basis)
    order by i.item_no, array_position(array['service', 'adult', 'child', 'infant'], p.basis)), '[]'::jsonb)
    into v_stale
  from public.booking_version_service_prices p
  join public.service_items i on i.id = p.service_item_id
  where p.booking_version_id = v.id
    and not exists (select 1 from authz.sp_expected(v.id) x where x.service_item_id = p.service_item_id and x.basis = p.basis);

  select coalesce(jsonb_agg(jsonb_build_object(
      'itemId', d.service_item_id, 'itemNo', i.item_no, 'title', authz.service_item_title(i.service_type, f.facts),
      'amountPaise', d.amount_paise::text,
      'itemGrossPaise', authz.sp_item_gross(v.id, d.service_item_id)::text,
      'tooHigh', d.amount_paise > coalesce(authz.sp_item_gross(v.id, d.service_item_id), 0))
    order by i.item_no), '[]'::jsonb)
    into v_discounts
  from public.booking_version_service_discounts d
  join public.service_items i on i.id = d.service_item_id
  join public.service_item_facts f on f.service_item_id = d.service_item_id and f.booking_version_id = v.id
  where d.booking_version_id = v.id;

  return jsonb_build_object(
    'versionId', v.id, 'versionNo', v.version_no, 'rowVersion', v.row_version, 'model', 2,
    'editable', v.status = 'draft' and coalesce(authz.can_edit_booking_draft(p_deal_id), false)
                and not coalesce(authz.deal_not_active(p_deal_id), false),
    'state', v_state,
    'sellingTotalPaise', (select c.selling_total_paise::text from public.booking_version_commercials c where c.version_id = v.id),
    'rows', v_rows,
    'staleRows', v_stale,
    'discounts', v_discounts,
    'grossTotalPaise', case when v_state in ('complete', 'out_of_date', 'discount_too_high') then
      (select sum(p.line_total_paise)::text from public.booking_version_service_prices p where p.booking_version_id = v.id) end,
    'discountTotalPaise', (select coalesce(sum(d.amount_paise), 0)::text from public.booking_version_service_discounts d
                           where d.booking_version_id = v.id),
    'belowCostItemNos', to_jsonb(authz.sp_below_cost(v.id)));
end;
$$;
comment on function public.booking_service_prices(uuid) is
  'Issues batch 6 (20261221000250): the "Price per service" card of the Deal''s open draft, else its confirmed version (contract 6.7). Null for anyone without the commercial right (Purchase, Flight, the Visa desk, Super Admin, other Sales), except authz.cr_manager_may_edit.';

revoke all on function public.booking_service_prices(uuid) from public, anon, authenticated, service_role;
grant execute on function public.booking_service_prices(uuid) to authenticated;

commit;
