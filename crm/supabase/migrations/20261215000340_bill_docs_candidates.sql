-- TripNavigate CRM - Billing (release 2), S2 bills per group: "No bill yet"
-- rows, and the bill grouping frozen at "Approve package".
-- Contract: implementation/billing-2026-11-19/build-contract.md (frozen,
-- 3 Dec 2026) section 1.3 (authz.cdoc_bill_candidates; agent D findings 6, 7)
-- and D4. Run on no database yet.
--
-- New (security definer, search_path '', no grant):
--   authz.cdoc_bill_candidates(p_deal uuid) returns jsonb
--     [{billGroupId, svcCode, groupNo, forText, totalPaise, holds: text[]}]:
--     the bill groups of the approved version without a draft or released
--     Invoice. Syncs nothing; an empty array when the Deal is not in group
--     mode, has no approved version, has a cancellation settlement, or its
--     groups are not made yet. Callers (agent D's reads) check access first.
--   authz.cdoc_bill_groups_on_approval() trigger function, triggers
--     accounts_booking_reviews_z_bill_groups_insert / _update: when Accounts
--     approves a booking ("Approve package") of a Deal in group mode while
--     customer documents are On, the approved version's grouping is frozen
--     (agent A's authz.bill_groups_freeze). Reason (contract D4): a manual
--     "Create bill" needs the group id, and with automatic bills Off nothing
--     else makes the groups of a Deal whose prices were never typed (one
--     group). REPORTED TO THE LEAD as an addition to section 4 "Agent B".
--     With the pilot list empty or documents Off it does nothing.
--
-- Lock order (contract D5): the approval command holds the Deal's finance
-- head; the freeze then locks the version row and the grouping lock.
-- Forward-only. Rollback: a NEW migration dropping the two triggers and the
-- two functions (no data is created except agent A's group rows).

begin;
set local lock_timeout = '15s';

create function authz.cdoc_bill_candidates(p_deal uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_version uuid;
begin
  if p_deal is null or not authz.cdoc_group_mode(p_deal) or authz.cdoc_settlement_charge(p_deal) is not null then
    return '[]'::jsonb;
  end if;
  select b.version_id into v_version from authz.dues_basis(p_deal) b where b.basis = 'approved' limit 1;
  if v_version is null then
    return '[]'::jsonb;
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'billGroupId', g.id, 'svcCode', g.svc_code, 'groupNo', g.group_no,
             'forText', authz.cdoc_bill_for_text(g.group_kind), 'totalPaise', t.total_paise::text,
             'holds', case when t.hold_code is null then '[]'::jsonb else jsonb_build_array(t.hold_code) end)
           order by g.group_no)
    from authz.cdoc_group_totals(p_deal, v_version) t
    join public.deal_bill_groups g on g.id = t.group_id
    where not exists (select 1 from public.customer_documents c
                      where c.bill_group_id = g.id and c.kind = 'invoice' and c.status in ('draft', 'released'))),
    '[]'::jsonb);
end;
$$;

create function authz.cdoc_bill_groups_on_approval() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.last_approved_at is null
     or not coalesce((select s.customer_documents_enabled from public.accounts_settings s
                      where s.legal_entity_id = new.legal_entity_id), false)
     or not authz.cdoc_group_mode(new.deal_id) then
    return null;
  end if;
  -- An approved booking version is never a draft, so the freeze does not refuse.
  perform authz.bill_groups_freeze(new.booking_version_id);
  return null;
end;
$$;

-- "y" sorts before the automatic bills triggers ("z_auto_bills"), so the groups
-- exist when the automatic rule runs (it freezes again: a no-op).
create trigger accounts_booking_reviews_y_bill_groups_insert after insert on public.accounts_booking_reviews
  for each row when (new.last_approved_at is not null)
  execute function authz.cdoc_bill_groups_on_approval();
create trigger accounts_booking_reviews_y_bill_groups_update after update on public.accounts_booking_reviews
  for each row when (new.last_approved_at is not null and old.last_approved_at is distinct from new.last_approved_at)
  execute function authz.cdoc_bill_groups_on_approval();

revoke all on function authz.cdoc_bill_candidates(uuid), authz.cdoc_bill_groups_on_approval()
  from public, anon, authenticated, service_role;

commit;
