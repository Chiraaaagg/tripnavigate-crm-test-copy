-- TripNavigate CRM - issues batch 6 (bills, implementer B), 3 of 17: the
-- flights tick "Each flight is a separate ticket booking".
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 7 (row "…0520", from BL 0220) and
-- 10.1 (the tick under the flights). Ported from branch claude/billing
-- (bc7c8445) file 20261215000220_bill_price_commands.sql, the lines of
-- public.bill_flights_separate_save only (owner answer 2 of 24 November
-- 2026: Sales marks the flights as one ticket booking or one per flight).
--
-- Changes against BL 0220:
--   * public.bill_group_price_save and authz.bill_card_json are NOT ported (D8:
--     no typed price per bill group; the card is implementer A's "Price per
--     service", public.booking_service_prices).
--   * public.bill_flights_separate_save: the feature_off refusal (the BL
--     per-branch price box switch) is gone. New gate (contract row "…0520"):
--     the version is priced per service (authz.sp_model = 2), or the choice
--     keeps one flight group (p_separate false). A version priced as one
--     package that asks for separate flights is refused invalid_input, hint
--     flightsSeparate: it would need more than one bill (D9). Result
--     {rowVersion, contentHash} (no card). Changed lines carry
--     "B6 (20261221000520)".
--   * New read public.bill_flights_choice(p_deal_id): the state of the tick
--     for the card. The BL card read (bill_prices_card, BL 0230) carried it
--     and is not ported; A's card read (contract 6.7) has no key for it, so
--     this small read gives it without any money.
--
-- Commands and reads (security definer, empty search_path):
--
--   public.bill_flights_separate_save(p_version_id uuid,
--       p_expected_row_version integer, p_separate boolean) returns jsonb
--     Who: the Deal's commercial readers who may edit the draft
--     (authz.lock_package_draft: authz.can_edit_booking_draft), or a Manager
--     filling a change (authz.cr_manager_may_edit). Never Purchase, Flight
--     or Visa (authz.refund_pfv). Order: session, lock the draft, authorize,
--     row version, input, gate, write, regroup (authz.bill_groups_sync),
--     bump the version, audit in the same transaction.
--     Result {rowVersion, contentHash}.
--   public.bill_flights_choice(p_deal_id uuid) returns jsonb
--     The Deal's open draft, else its confirmed version (the choice of A's
--     card read). Null when the caller may not read the Deal's selling
--     prices (the fence of public.booking_service_prices), or there is no
--     package version. Result {versionId, rowVersion, model, flightCount,
--     flightsSeparate, editable}. No money.
--
-- Not behind a switch: the tick is shown only on the "Price per service"
-- card (model 2 versions, made only while the workflow switch
-- service_prices is On). With every switch Off nothing calls these.
--
-- Refusal tokens: 42501 not_authorized; 22023 invalid_input (hint
-- flightsSeparate); 40001 conflict (row version, authz.require_row_version);
-- 55000 already_confirmed / service_items_disabled / deal_not_active (from
-- authz.lock_package_draft).
-- Audit: booking.bill_flights_split_saved (ids, version number, the choice and
-- the number of flights; never an amount).
-- Rollback (forward-only): a NEW migration revoking execute on the command and
-- the read. Stored choices stay (they only change grouping, never money).
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

create function public.bill_flights_separate_save(p_version_id uuid, p_expected_row_version integer,
  p_separate boolean)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_flights integer;
begin
  if not coalesce(authz.session_ok(), false) or p_version_id is null then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_ver := authz.lock_package_draft(p_version_id);
  if not (authz.can_read_deal_commercial(v_ver.deal_id) or authz.cr_manager_may_edit(v_ver.id))
     or authz.refund_pfv(v_ver.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- B6 (20261221000520): no feature_off refusal (contract D7).
  perform authz.require_row_version(p_expected_row_version, v_ver.row_version);
  if p_separate is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'flightsSeparate';
  end if;
  select count(*)::integer into v_flights
  from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
  where f.booking_version_id = v_ver.id and i.state <> 'cancelled' and i.service_type = 'flight';
  if p_separate and v_flights < 2 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'flightsSeparate';
  end if;
  -- B6 (20261221000520): a version priced as one package keeps one flight group (D9).
  if p_separate and coalesce(authz.sp_model(v_ver.id), 1) <> 2 then
    raise exception 'invalid_input' using errcode = '22023', hint = 'flightsSeparate';
  end if;

  insert into public.bill_version_options as o (booking_version_id, legal_entity_id, deal_id, flights_separate,
    flights_set_by, flights_set_at)
  values (v_ver.id, v_ver.legal_entity_id, v_ver.deal_id, p_separate, (select auth.uid()), now())
  on conflict (booking_version_id) do update
    set flights_separate = excluded.flights_separate, flights_set_by = excluded.flights_set_by,
        flights_set_at = excluded.flights_set_at, updated_at = now();
  perform authz.bill_groups_sync(v_ver.id);
  v_ver := authz.bump_package_version(v_ver.id);

  perform authz.write_audit('booking.bill_flights_split_saved', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version',
    v_ver.id, null, jsonb_build_object('dealId', v_ver.deal_id, 'versionId', v_ver.id, 'versionNo', v_ver.version_no,
      'separate', p_separate, 'flightCount', v_flights, 'rowVersion', v_ver.row_version));
  -- B6 (20261221000520): no card in the result.
  return jsonb_build_object('rowVersion', v_ver.row_version, 'contentHash', v_ver.content_hash);
end;
$$;

comment on function public.bill_flights_separate_save(uuid, integer, boolean) is
  'Billing (issues batch 6, 20261221000520): Sales marks the draft''s flights as one ticket booking or one per flight row (regroups the bills). Separate flights only on a version priced per service. Never Purchase, Flight or Visa. Audit booking.bill_flights_split_saved, no amount.';

-- B6 (20261221000520): new read, the tick's state (no money).
create function public.bill_flights_choice(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_entity uuid;
  v_ver public.booking_versions%rowtype;
  v_flights integer;
  v_model smallint;
begin
  if not coalesce(authz.session_ok(), false) or p_deal_id is null then
    return null;
  end if;
  select d.legal_entity_id into v_entity from public.deals d where d.id = p_deal_id;
  if v_entity is null then
    return null;
  end if;
  select * into v_ver from public.booking_versions v
  where v.deal_id = p_deal_id and v.status in ('draft', 'confirmed')
  order by (v.status = 'draft') desc, v.version_no desc
  limit 1;
  if not (coalesce(authz.can_read_deal_commercial(p_deal_id), false)
          or (coalesce(v_ver.status = 'draft', false) and coalesce(authz.cr_manager_may_edit(v_ver.id), false)))
     or authz.refund_pfv(v_entity) then
    return null;
  end if;
  if v_ver.id is null or v_ver.service_type <> 'package' then
    return null;
  end if;
  v_model := coalesce(authz.sp_model(v_ver.id), 1);
  select count(*)::integer into v_flights
  from public.service_item_facts f join public.service_items i on i.id = f.service_item_id
  where f.booking_version_id = v_ver.id and i.state <> 'cancelled' and i.service_type = 'flight';
  return jsonb_build_object(
    'versionId', v_ver.id,
    'rowVersion', v_ver.row_version,
    'model', v_model,
    'flightCount', v_flights,
    'flightsSeparate', authz.bill_flights_separate(v_ver.id),
    'editable', v_ver.status = 'draft' and v_model = 2 and v_flights >= 2
      and (coalesce(authz.can_edit_booking_draft(p_deal_id), false) or coalesce(authz.cr_manager_may_edit(v_ver.id), false)));
end;
$$;

comment on function public.bill_flights_choice(uuid) is
  'Billing (issues batch 6, 20261221000520): the Deal''s draft (else confirmed version) flights tick: flight count, one ticket booking or separate, editable. No money. Null for anyone who may not read the Deal''s selling prices; never Purchase, Flight or Visa.';

revoke all on function public.bill_flights_separate_save(uuid, integer, boolean), public.bill_flights_choice(uuid)
from public, anon, authenticated, service_role;
grant execute on function public.bill_flights_separate_save(uuid, integer, boolean), public.bill_flights_choice(uuid)
to authenticated;

commit;
