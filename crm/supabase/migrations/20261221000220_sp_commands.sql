-- TripNavigate CRM - issues batch 6 (price per service, items 09 and 10),
-- implementer A, migration 3 of 6: the save command of the price per service
-- card (rows and discount lines in one transaction).
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 3 (D4, D12, D13) and 6.4 (frozen
-- 16 December 2026; owner Q1 cost optional, Q2 a separate discount line).
--
-- What changes:
--   1. New public.booking_service_prices_save(uuid, integer, jsonb, jsonb, uuid)
--      for the Deal's commercial readers who may edit the draft, and for the
--      branch Manager filling a change version without an owner
--      (authz.cr_manager_may_edit), as booking_commercials_save
--      (20261205000790:162-170).
--
-- Rules (contract 6.4):
--   - p_lines: every expected row (authz.sp_expected), exactly the keys
--     itemId, basis, costPaise, markupPaise (paise as digit strings, markup
--     signed, null allowed). A different key set is refused (hint "lines"; the
--     screen reloads the card). cost null + markup null: not priced yet. cost
--     null + markup >= 0: the markup is the selling price, no cost stored.
--     cost alone: refused. cost + markup: selling = cost + markup, never below
--     zero. cost_source 'services' when the cost equals the suggestion, else
--     'typed'. Quantities come from the server.
--   - p_discounts: array (may be empty) of exactly itemId, amountPaise (1 or
--     more); at most one per expected service; every row of that service
--     priced; amount not above the service's rows total; the Deal total after
--     discounts above zero once every row is priced. Replace-all.
--   - All bad hints are returned together, sorted, comma separated.
--
-- Refusal tokens: 42501 not_authorized; 22023 invalid_input (hint); PT409
-- version_changed and request_conflict; 55000 already_confirmed, wrong_state
-- (hint pricingModel), service_items_disabled, deal_not_active; the removed-Deal
-- token of authz.refuse_removed_deal; 55000 priced_per_service (deferred check
-- of 20261221000210, at commit).
-- Audit: booking.service_prices_saved, entity booking_version:
-- {dealId, versionNo, rowVersion, lineCount, pricedCount, costCount,
--  discountCount, discountItemNos}. Never an amount (nor in
-- finance_command_results: the replay re-reads the total after the
-- authorization, review A L8 pattern of booking_prices_save).
--
-- Rollback (forward-only): a NEW migration revoking execute from
-- authenticated (the card then refuses every save). Never delete rows.
--
-- Apply history: run on no database yet.

begin;
set local lock_timeout = '15s';

create function public.booking_service_prices_save(p_version_id uuid, p_expected_row_version integer, p_lines jsonb,
  p_discounts jsonb, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ver public.booking_versions%rowtype;
  v_payload jsonb := jsonb_build_object('versionId', p_version_id, 'expectedRowVersion', p_expected_row_version,
    'lines', p_lines, 'discounts', p_discounts);
  v_result jsonb;
  v_line jsonb;
  v_disc jsonb;
  v_key text;
  v_seen text[] := '{}'::text[];
  v_expected text[];
  v_bad text[] := '{}'::text[];
  v_exp record;
  v_c record;
  v_m record;
  v_a record;
  v_selling bigint;
  v_rows jsonb := '[]'::jsonb;
  v_ditems uuid[] := '{}'::uuid[];
  v_discs jsonb := '[]'::jsonb;
  v_item uuid;
  v_no integer;
  v_item_total bigint;
  v_item_priced boolean;
  v_all_priced boolean;
  v_rows_total bigint := 0;
  v_disc_total bigint := 0;
  v_priced integer := 0;
  v_costs integer := 0;
  v_disc_nos integer[];
begin
  v_ver := authz.lock_package_draft(p_version_id);
  if not (authz.can_read_deal_commercial(v_ver.deal_id) or authz.cr_manager_may_edit(v_ver.id)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  v_result := authz.finance_replay(v_ver.legal_entity_id, p_request_id, 'booking_service_prices_save', v_payload);
  if v_result is not null then
    -- The stored result has no amount; the caller passed the commercial check above.
    return v_result || jsonb_build_object(
      'state', authz.sp_state(v_ver.id),
      'sellingTotalPaise', (select c.selling_total_paise::text from public.booking_version_commercials c where c.version_id = v_ver.id),
      'belowCostItemNos', to_jsonb(authz.sp_below_cost(v_ver.id)));
  end if;
  if v_ver.pricing_model <> 2 then
    raise exception 'wrong_state' using errcode = '55000', hint = 'pricingModel';
  end if;
  perform authz.require_row_version(p_expected_row_version, v_ver.row_version);

  -- Rows: shape, then the exact key set of the expected rows.
  if p_lines is null or jsonb_typeof(p_lines) <> 'array' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'lines';
  end if;
  for v_line in select e from jsonb_array_elements(p_lines) e loop
    if jsonb_typeof(v_line) <> 'object'
       or cardinality(authz.b11_unknown_keys(v_line, array['itemId', 'basis', 'costPaise', 'markupPaise'])) > 0
       or not (v_line ?& array['itemId', 'basis', 'costPaise', 'markupPaise'])
       or jsonb_typeof(v_line -> 'itemId') is distinct from 'string'
       or (v_line ->> 'itemId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
       or jsonb_typeof(v_line -> 'basis') is distinct from 'string'
       or (v_line ->> 'basis') not in ('service', 'adult', 'child', 'infant') then
      raise exception 'invalid_input' using errcode = '22023', hint = 'lines';
    end if;
    v_key := lower(v_line ->> 'itemId') || ':' || (v_line ->> 'basis');
    if v_key = any (v_seen) then
      raise exception 'invalid_input' using errcode = '22023', hint = 'lines';
    end if;
    v_seen := v_seen || v_key;
  end loop;
  select coalesce(array_agg(x.service_item_id::text || ':' || x.basis order by x.service_item_id::text || ':' || x.basis), '{}'::text[]) into v_expected
  from authz.sp_expected(v_ver.id) x;
  if (select coalesce(array_agg(s order by s), '{}'::text[]) from unnest(v_seen) s) <> v_expected then
    raise exception 'invalid_input' using errcode = '22023', hint = 'lines';
  end if;

  -- Rows: amounts (owner Q1). Quantity and suggestion from the server.
  for v_exp in
    select x.service_item_id, x.item_no, x.basis, x.quantity, x.suggested_cost_paise, l.value as line
    from authz.sp_expected(v_ver.id) x
    join jsonb_array_elements(p_lines) l on lower(l.value ->> 'itemId') = x.service_item_id::text and (l.value ->> 'basis') = x.basis
    order by x.item_no, array_position(array['service', 'adult', 'child', 'infant'], x.basis)
  loop
    v_key := 'lines[' || v_exp.item_no || '.' || v_exp.basis || ']';
    select * into v_c from authz.bf_paise(v_exp.line -> 'costPaise', false);
    select * into v_m from authz.bf_paise(v_exp.line -> 'markupPaise', true);
    v_selling := null;
    if not v_c.ok then
      v_bad := v_bad || (v_key || '.costPaise');
    end if;
    if not v_m.ok then
      v_bad := v_bad || (v_key || '.markupPaise');
    end if;
    if v_c.ok and v_m.ok then
      if v_c.amount is null and v_m.amount is not null then
        if v_m.amount < 0 then
          v_bad := v_bad || (v_key || '.markupPaise');
        else
          v_selling := v_m.amount;
        end if;
      elsif v_c.amount is not null and v_m.amount is null then
        -- A cost alone prices nothing.
        v_bad := v_bad || (v_key || '.markupPaise');
      elsif v_c.amount is not null then
        v_selling := v_c.amount + v_m.amount;
        if v_selling < 0 or v_selling > 99999999999 then
          v_bad := v_bad || (v_key || '.markupPaise');
          v_selling := null;
        end if;
      end if;
    end if;
    v_rows := v_rows || jsonb_build_object('itemId', v_exp.service_item_id, 'itemNo', v_exp.item_no, 'basis', v_exp.basis,
      'quantity', v_exp.quantity,
      'cost', case when v_selling is not null then v_c.amount end,
      'selling', v_selling,
      'source', case when v_selling is null or v_c.amount is null then null
                     when v_c.amount = v_exp.suggested_cost_paise then 'services' else 'typed' end);
  end loop;

  -- Discount lines (owner Q2).
  if p_discounts is null or jsonb_typeof(p_discounts) <> 'array' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'discounts';
  end if;
  for v_disc in select e from jsonb_array_elements(p_discounts) e loop
    if jsonb_typeof(v_disc) <> 'object'
       or cardinality(authz.b11_unknown_keys(v_disc, array['itemId', 'amountPaise'])) > 0
       or not (v_disc ?& array['itemId', 'amountPaise'])
       or jsonb_typeof(v_disc -> 'itemId') is distinct from 'string'
       or (v_disc ->> 'itemId') !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
      v_bad := v_bad || 'discounts'::text;
      continue;
    end if;
    v_item := (v_disc ->> 'itemId')::uuid;
    select min(x.item_no) into v_no from authz.sp_expected(v_ver.id) x where x.service_item_id = v_item;
    if v_no is null or v_item = any (v_ditems) then
      v_bad := v_bad || 'discounts'::text;
      continue;
    end if;
    v_ditems := v_ditems || v_item;
    select * into v_a from authz.bf_paise(v_disc -> 'amountPaise', false);
    if not v_a.ok or v_a.amount is null or v_a.amount < 1 then
      v_bad := v_bad || ('discounts[' || v_no || '].amountPaise');
      continue;
    end if;
    select coalesce(bool_and((r ->> 'selling') is not null), false),
           sum((r ->> 'quantity')::bigint * (r ->> 'selling')::bigint)
      into v_item_priced, v_item_total
    from jsonb_array_elements(v_rows) r where (r ->> 'itemId')::uuid = v_item;
    if not v_item_priced then
      v_bad := v_bad || ('discounts[' || v_no || '].itemId');
    elsif v_a.amount > v_item_total then
      v_bad := v_bad || ('discounts[' || v_no || '].amountPaise');
    end if;
    v_discs := v_discs || jsonb_build_object('itemId', v_item, 'itemNo', v_no, 'amount', v_a.amount);
    v_disc_total := v_disc_total + v_a.amount;
  end loop;
  select coalesce(bool_and((r ->> 'selling') is not null), false),
         coalesce(sum((r ->> 'quantity')::bigint * (r ->> 'selling')::bigint), 0)
    into v_all_priced, v_rows_total
  from jsonb_array_elements(v_rows) r;
  if jsonb_array_length(v_discs) > 0 and v_all_priced and v_rows_total - v_disc_total <= 0 then
    v_bad := v_bad || 'discounts'::text;
  end if;
  if cardinality(v_bad) > 0 then
    raise exception 'invalid_input' using errcode = '22023',
      hint = array_to_string(array(select distinct b from unnest(v_bad) b order by b), ',');
  end if;

  -- Writes: stale rows out, the rest where a value differs; discounts replace-all.
  -- The statement triggers sync the total; the deferred check runs at commit.
  delete from public.booking_version_service_prices p
  where p.booking_version_id = v_ver.id
    and not exists (select 1 from jsonb_array_elements(v_rows) r
                    where (r ->> 'itemId')::uuid = p.service_item_id and (r ->> 'basis') = p.basis);
  insert into public.booking_version_service_prices as p (booking_version_id, service_item_id, legal_entity_id, deal_id, basis,
    quantity, cost_paise, selling_paise, cost_source, updated_by)
  select v_ver.id, (r ->> 'itemId')::uuid, v_ver.legal_entity_id, v_ver.deal_id, r ->> 'basis', (r ->> 'quantity')::smallint,
    (r ->> 'cost')::bigint, (r ->> 'selling')::bigint, r ->> 'source', (select auth.uid())
  from jsonb_array_elements(v_rows) r
  on conflict (booking_version_id, service_item_id, basis) do update
    set quantity = excluded.quantity, cost_paise = excluded.cost_paise, selling_paise = excluded.selling_paise,
        cost_source = excluded.cost_source, updated_by = excluded.updated_by
    where (p.quantity, p.cost_paise, p.selling_paise, p.cost_source)
          is distinct from (excluded.quantity, excluded.cost_paise, excluded.selling_paise, excluded.cost_source);
  delete from public.booking_version_service_discounts d
  where d.booking_version_id = v_ver.id and not (d.service_item_id = any (v_ditems));
  insert into public.booking_version_service_discounts as d (booking_version_id, service_item_id, legal_entity_id, deal_id,
    amount_paise, updated_by)
  select v_ver.id, (x ->> 'itemId')::uuid, v_ver.legal_entity_id, v_ver.deal_id, (x ->> 'amount')::bigint, (select auth.uid())
  from jsonb_array_elements(v_discs) x
  on conflict (booking_version_id, service_item_id) do update
    set amount_paise = excluded.amount_paise, updated_by = excluded.updated_by
    where d.amount_paise is distinct from excluded.amount_paise;

  select count(*) filter (where (r ->> 'selling') is not null), count(*) filter (where (r ->> 'cost') is not null)
    into v_priced, v_costs
  from jsonb_array_elements(v_rows) r;
  select coalesce(array_agg(distinct (x ->> 'itemNo')::integer order by (x ->> 'itemNo')::integer), '{}'::integer[])
    into v_disc_nos
  from jsonb_array_elements(v_discs) x;

  v_ver := authz.bump_package_version(v_ver.id);
  -- Counts and item numbers only: never an amount.
  perform authz.write_audit('booking.service_prices_saved', v_ver.legal_entity_id, v_ver.branch_id, 'booking_version', v_ver.id,
    null, jsonb_build_object('dealId', v_ver.deal_id, 'versionNo', v_ver.version_no, 'rowVersion', v_ver.row_version,
      'lineCount', jsonb_array_length(v_rows), 'pricedCount', v_priced, 'costCount', v_costs,
      'discountCount', jsonb_array_length(v_discs), 'discountItemNos', to_jsonb(v_disc_nos)));
  v_result := jsonb_build_object('rowVersion', v_ver.row_version, 'contentHash', v_ver.content_hash);
  perform authz.finance_remember(v_ver.legal_entity_id, p_request_id, 'booking_service_prices_save', v_payload, v_result);
  return v_result || jsonb_build_object(
    'state', authz.sp_state(v_ver.id),
    'sellingTotalPaise', (select c.selling_total_paise::text from public.booking_version_commercials c where c.version_id = v_ver.id),
    'belowCostItemNos', to_jsonb(authz.sp_below_cost(v_ver.id)));
end;
$$;
comment on function public.booking_service_prices_save(uuid, integer, jsonb, jsonb, uuid) is
  'Issues batch 6 (20261221000220): saves every price row and the discount lines of a model 2 draft (contract 6.4). Commercial readers who may edit, or authz.cr_manager_may_edit. Audit without amounts.';

revoke all on function public.booking_service_prices_save(uuid, integer, jsonb, jsonb, uuid)
from public, anon, authenticated, service_role;
grant execute on function public.booking_service_prices_save(uuid, integer, jsonb, jsonb, uuid) to authenticated;

commit;
