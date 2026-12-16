-- TripNavigate CRM - declutter DC4 (DB-A): hotel count on "Packages to approve".
--
-- Plan: docs/implementation/declutter-build-2026-12-03/build-plan.md (DC4) and
-- build-contract.md section 6.3.
--
-- What changes, only while the switch package_single_approval is On: each item
-- of public.accounts_queue gains hotelCount, the number of open hotel tasks of
-- the Deal's confirmed booking version (authz.dc_package_hotel_tasks, the set
-- the package approval covers; 0 without a confirmed version or hotels).
-- Filters, order, paging, cursor, totalCount, search (exact reference, as
-- before), errors and grants are unchanged. With the switch Off the answer is
-- exactly the previous one (tests/db/speed-accounts-queue.test.ts compares it
-- with the 20261103000100 definition), which is why the key is not added
-- unconditionally as the contract table says. The count is computed only for
-- the items of the page and never inside the matched CTE.
--
-- Replaced body (same signature and attributes; changed lines marked
-- "DC (20261214000430)"):
--   public.accounts_queue(text, text, integer)  20261117000100_accounts_queue_entity_gate.sql:21
-- New: authz.dc_deal_hotel_count(uuid) (no API role).
--
-- Refusal tokens: none new.
-- Rollback (forward-only): switch package_single_approval Off; or a NEW
-- migration restoring the body named above.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- Open hotel tasks of the Deal's confirmed booking version (0 when none).
create function authz.dc_deal_hotel_count(p_deal uuid) returns integer
language sql stable security definer set search_path = '' as $$
  select coalesce(cardinality(authz.dc_package_hotel_tasks(
    (select v.id from public.booking_versions v where v.deal_id = p_deal and v.status = 'confirmed' order by v.id limit 1))), 0)
$$;

-- public.accounts_queue (replaces 20261117000100_accounts_queue_entity_gate.sql:21).
create or replace function public.accounts_queue(p_filter text, p_after text default null, p_limit integer default 50)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_after_id uuid;
  v_after_ref text;
  v_result jsonb;
  v_hotels boolean := authz.dc_switch_on('package_single_approval');  -- DC (20261214000430)
begin
  perform authz.finance_require_accounts_anywhere();
  if p_filter is null or p_filter not in ('all', 'needs_review', 'returned', 'awaiting_verification', 'cheques_pending') then
    perform authz.finance_invalid();
  end if;
  if p_after is not null then
    -- "<dealId>:<dealReference>" of the previous page's last item.
    if length(p_after) < 38 or substr(p_after, 37, 1) <> ':'
       or substr(p_after, 1, 36) !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      perform authz.finance_invalid();
    end if;
    v_after_id := substr(p_after, 1, 36)::uuid;
    v_after_ref := substr(p_after, 38);
  end if;

  with gate as materialized (
    -- The caller's Accounts access and the finance gate, once per entity and
    -- synthetic flag instead of once per deal.
    select e.id as legal_entity_id, s.is_synthetic
    from public.legal_entities e
    cross join (values (true), (false)) as s(is_synthetic)
    where authz.can_accounts(e.id)
      and authz.finance_gate_issue(e.id, s.is_synthetic) is null
  ), matched as (
    select d.id, d.reference
    from public.deals d
    join gate g on g.legal_entity_id = d.legal_entity_id and g.is_synthetic = d.is_synthetic
    left join public.booking_versions v on v.deal_id = d.id and v.status = 'confirmed'
    left join public.accounts_booking_reviews rv on rv.booking_version_id = v.id
    where (v.id is not null or exists (select 1 from public.customer_receipts r where r.deal_id = d.id))
      and case p_filter
        when 'all' then true
        when 'needs_review' then v.id is not null and coalesce(rv.status, 'pending') = 'pending'
        when 'returned' then rv.status is not distinct from 'returned'
        when 'awaiting_verification' then exists (
          select 1 from public.customer_receipts r where r.deal_id = d.id and r.status = 'recorded')
        else exists (
          select 1 from public.customer_receipts r
          where r.deal_id = d.id and r.mode = 'cheque' and r.status in ('recorded', 'pending_clearance'))
      end
  ), page as (
    -- One extra row tells whether another page exists.
    select m.id, m.reference, row_number() over (order by m.reference, m.id) as n
    from (select m.id, m.reference from matched m
          where v_after_id is null or (m.reference, m.id) > (v_after_ref, v_after_id)
          order by m.reference, m.id
          limit v_limit + 1) m
  )
  select jsonb_build_object(
    -- DC (20261214000430): + hotelCount while package_single_approval is On.
    'items', coalesce((select jsonb_agg(case when v_hotels
                                           then authz.finance_queue_item_json(p.id)
                                                || jsonb_build_object('hotelCount', authz.dc_deal_hotel_count(p.id))
                                           else authz.finance_queue_item_json(p.id) end order by p.n)
                       from page p where p.n <= v_limit),
                      '[]'::jsonb),
    'hasMore', exists (select 1 from page p where p.n > v_limit),
    'nextAfter', case when exists (select 1 from page p where p.n > v_limit)
      then (select p.id::text || ':' || p.reference from page p where p.n = v_limit) end,
    'totalCount', (select count(*) from matched))
  into v_result;
  return v_result;
end;
$$;

revoke all on function authz.dc_deal_hotel_count(uuid) from public, anon, authenticated, service_role;

commit;
