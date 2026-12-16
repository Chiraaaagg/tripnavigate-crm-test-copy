-- TripNavigate CRM - issues batch 5 (QU5): Accounts finds a Deal by part of its reference.
--
-- Plan: Tripnavigate-docs implementation/crm-issues-2026-12-12/contract-batch5-queues.md
-- sections 3.3 and 4.5 (owner answer 12, 16 December 2026).
--
-- What changes: two new reads. Nothing existing is re-created:
-- public.accounts_deal_lookup (20261101000100_accounts_receipts.sql:2841) and
-- public.accounts_payment_claims (20261119000200_b11_payment_claims.sql:916)
-- stay exactly as they are.
--
--   public.accounts_deal_search(p_text text) returns jsonb   (volatile: audited)
--     { items: [ { dealId, dealReference, dealTitle, branchName,
--                  hasConfirmedBooking } ], more: boolean }
--     Packages to approve. The item keys are exactly those of
--     accounts_deal_lookup. A Deal matches when its reference contains the
--     typed text (case does not matter; %, _ and \ are matched literally),
--     under the lookup's gates (authz.can_accounts and
--     authz.finance_gate_issue(entity, is_synthetic) is null) and with
--     removed_at null. Exact match first, then by reference; at most 10
--     items, more = true when there are more.
--     Audit: finance.deal_search with { found: <count> } in the same
--     transaction; the typed text is never stored. Entity as the lookup: the
--     first matched Deal's company, else the caller's first Accounts company.
--
--   public.accounts_payment_claims_search(p_filter text, p_reference text,
--                                         p_limit integer default 50) returns jsonb   (stable)
--     Customer payments. A copy of accounts_payment_claims without the cursor:
--     same authorization call, same filter allowlist, same gate CTE, same item
--     function (authz.finance_claim_list_item_json), plus the Deal reference
--     rule above in `matched`. Returns { items, hasMore, nextAfter (always
--     null), totalCount }, oldest report first. No audit (the list read has
--     none).
--
--   Typed text rule (both): trimmed; 2 to 60 characters; no control
--   character; otherwise invalid_input through authz.finance_invalid().
--
-- Refusal tokens: 42501 not_authorized (not an Accounts person, or one who
-- also holds Purchase); 55000 finance gate tokens (as the lookup);
-- 22023 invalid_input.
-- Rollback (forward-only): a NEW migration revoking execute on the two reads.
--
-- Apply history: written 16 December 2026; run on no database yet (tests run
-- in CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- The typed text as an ILIKE pattern body: \, % and _ escaped (escape character \).
create function authz.qu5_like_escape(p_text text) returns text
language sql immutable security definer set search_path = '' as $$
  select replace(replace(replace(p_text, '\', '\\'), '%', '\%'), '_', '\_')
$$;

create function public.accounts_deal_search(p_text text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_text text := btrim(coalesce(p_text, ''));
  v_pattern text;
  v_items jsonb;
  v_found integer;
  v_more boolean;
  v_entity uuid;
begin
  perform authz.finance_require_accounts_anywhere();
  if length(v_text) < 2 or length(v_text) > 60 or v_text ~ E'[\\x01-\\x1f\\x7f]' then
    perform authz.finance_invalid();
  end if;
  v_pattern := '%' || authz.qu5_like_escape(v_text) || '%';

  with matched as materialized (
    select d.id, d.reference, d.title, d.branch_id, d.legal_entity_id,
           (lower(d.reference) = lower(v_text)) as exact
    from public.deals d
    where d.reference ilike v_pattern escape '\'
      and d.removed_at is null
      and authz.can_accounts(d.legal_entity_id)
      and authz.finance_gate_issue(d.legal_entity_id, d.is_synthetic) is null
    order by (lower(d.reference) = lower(v_text)) desc, d.reference, d.id
    limit 11
  ), numbered as (
    select m.*, row_number() over (order by m.exact desc, m.reference, m.id) as n from matched m
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'dealId', m.id,
           'dealReference', m.reference,
           'dealTitle', m.title,
           'branchName', (select b.name from public.branches b where b.id = m.branch_id),
           'hasConfirmedBooking', exists (select 1 from public.booking_versions v where v.deal_id = m.id and v.status = 'confirmed'))
         order by m.n) filter (where m.n <= 10), '[]'::jsonb),
         count(*) filter (where m.n <= 10),
         coalesce(bool_or(m.n > 10), false),
         (array_agg(m.legal_entity_id order by m.n))[1]
  into v_items, v_found, v_more, v_entity
  from numbered m;

  v_entity := coalesce(v_entity, (
    select m.legal_entity_id from public.memberships m
    where m.user_id = (select auth.uid()) and m.status = 'active' and m.role_code = 'accounts'
      and authz.can_accounts(m.legal_entity_id)
    order by m.legal_entity_id limit 1));
  perform authz.write_audit('finance.deal_search', v_entity, null, 'deal', null, null,
    jsonb_build_object('found', v_found));

  return jsonb_build_object('items', v_items, 'more', v_more);
end;
$$;

comment on function public.accounts_deal_search(text) is
  'QU5: Deals whose reference contains the typed text (2 to 60 characters), within the caller''s finance-enabled companies; exact match first, at most 10. Audited as finance.deal_search without the text.';

-- Copy of public.accounts_payment_claims (20261119000200_b11_payment_claims.sql:916)
-- without the cursor; changed lines are marked QU5.
create function public.accounts_payment_claims_search(p_filter text, p_reference text, p_limit integer default 50)
returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 100);
  v_text text := btrim(coalesce(p_reference, ''));  -- QU5 (20261220000300)
  v_pattern text;  -- QU5 (20261220000300)
  v_result jsonb;
begin
  perform authz.finance_require_accounts_anywhere();
  if p_filter is null or p_filter not in ('reported', 'linked', 'closed', 'all') then
    perform authz.finance_invalid();
  end if;
  if length(v_text) < 2 or length(v_text) > 60 or v_text ~ E'[\\x01-\\x1f\\x7f]' then  -- QU5 (20261220000300)
    perform authz.finance_invalid();  -- QU5 (20261220000300)
  end if;  -- QU5 (20261220000300)
  v_pattern := '%' || authz.qu5_like_escape(v_text) || '%';  -- QU5 (20261220000300)

  with gate as materialized (
    select e.id as legal_entity_id, s.is_synthetic
    from public.legal_entities e
    cross join (values (true), (false)) as s(is_synthetic)
    where authz.can_accounts(e.id)
      and authz.finance_gate_issue(e.id, s.is_synthetic) is null
  ), matched as (
    select c.id, c.reported_at
    from public.customer_payment_claims c
    join public.deals d on d.id = c.deal_id
    join gate g on g.legal_entity_id = d.legal_entity_id and g.is_synthetic = d.is_synthetic
    where case p_filter
      when 'all' then true
      when 'reported' then c.status = 'reported'
      when 'linked' then c.status = 'linked'
      else c.status in ('not_received', 'withdrawn')
    end
      and d.reference ilike v_pattern escape '\'  -- QU5 (20261220000300)
  ), page as (
    select m.id, m.reported_at, row_number() over (order by m.reported_at, m.id) as n
    from (select m.id, m.reported_at from matched m
          order by m.reported_at, m.id
          limit v_limit + 1) m
  )
  select jsonb_build_object(
    'items', coalesce((select jsonb_agg(authz.finance_claim_list_item_json(p.id) order by p.n) from page p where p.n <= v_limit),
                      '[]'::jsonb),
    'hasMore', exists (select 1 from page p where p.n > v_limit),
    'nextAfter', null,  -- QU5 (20261220000300): no cursor; type more of the reference instead
    'totalCount', (select count(*) from matched))
  into v_result;
  return v_result;
end;
$$;

comment on function public.accounts_payment_claims_search(text, text, integer) is
  'QU5: accounts_payment_claims for one filter, narrowed to Deal references containing the typed text (2 to 60 characters); no cursor; not audited (as the list read).';

revoke all on function authz.qu5_like_escape(text) from public, anon, authenticated, service_role;
revoke all on function
  public.accounts_deal_search(text),
  public.accounts_payment_claims_search(text, text, integer)
from public, anon, authenticated, service_role;
grant execute on function
  public.accounts_deal_search(text),
  public.accounts_payment_claims_search(text, text, integer)
to authenticated;

commit;
