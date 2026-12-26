-- TripNavigate CRM - issues batch 6 (bills, implementer B), 8 of 17: "No bill
-- yet" rows, and the bill grouping frozen at "Approve package".
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 7 (rows "…0600 to …0660") and 7.2
-- (D9; frozen 16 December 2026). Ported from branch claude/billing
-- (bc7c8445) file 20261215000340_bill_docs_candidates.sql (billing build
-- contract section 1.3 and D4, 3 December 2026). File numbers in comments
-- renumbered; the one line changed by this port carries "B6 (20261221000640)".
--
-- Change against BL 0340 (issues batch 6, D9): authz.cdoc_bill_candidates
-- returns an empty array when the approved version is priced as one package
-- and its services fall into two or more bill groups (no group bill, no
-- hold, so no "No bill yet" row either).
--
-- New (security definer, search_path '', no grant):
--   authz.cdoc_bill_candidates(p_deal uuid) returns jsonb
--     [{billGroupId, svcCode, groupNo, forText, totalPaise, holds: text[]}]:
--     the bill groups of the approved version without a draft or released
--     Invoice. Syncs nothing; an empty array when the Deal is not in group
--     mode, has no approved version, has a cancellation settlement, its
--     groups are not made yet, or (D9) it is not priced per service over
--     several groups. Callers (the reads of 20261221000750) check access.
--   authz.cdoc_bill_groups_on_approval() trigger function, triggers
--     accounts_booking_reviews_y_bill_groups_insert / _update: when Accounts
--     approves a booking ("Approve package") of a Deal in group mode while
--     customer documents are On, the approved version's grouping is frozen
--     (authz.bill_groups_freeze, 20261221000510), so a manual "Create bill"
--     has its group id even with automatic bills Off. With the pilot list
--     empty or documents Off it does nothing.
--
-- Lock order: the approval command holds the Deal's finance head; the
-- freeze then locks the version row and the grouping lock.
--
-- Review M3 (review-batch6-db.md, 17 December 2026): the freeze runs in its
-- own exception block. An error there never fails "Approve package"
-- (public.accounts_review_approve stays untouched, contract section 0): it
-- raises a WARNING (SQLSTATE only) and, while automatic bills are On, puts
-- the Deal in cdoc_auto_pending so the sweep runs the bill rule (which
-- freezes again) once more.
--
-- Not behind a switch of its own (documents On and the bill pilot list).
-- Refusal tokens: none. Audit: none (grouping rows only).
-- Rollback (forward-only): a NEW migration dropping the two triggers and the
-- two functions (no data is created except the bill group rows).
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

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
  if v_version is null
     or authz.bill_price_state(v_version, true) = 'not_priced_per_service' then  -- B6 (20261221000640, D9)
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
  -- Review M3 (17 December 2026): guarded like authz.cdoc_auto_run, so a
  -- grouping error never fails "Approve package". The block's own work is
  -- rolled back; nothing is lost: authz.cdoc_auto_run_inner and
  -- authz.cdoc_new_group_draft freeze again before they read the groups.
  begin
    perform authz.bill_groups_freeze(new.booking_version_id);
  exception when others then
    raise warning 'bill grouping not frozen at approval (deal %, SQLSTATE %)', new.deal_id, sqlstate;
    begin
      if authz.cdoc_auto_on(new.legal_entity_id) then
        insert into public.cdoc_auto_pending as p (deal_id, reason_code)
        values (new.deal_id, left(coalesce(nullif(sqlstate, ''), 'error'), 40))
        on conflict (deal_id) do update
          set reason_code = excluded.reason_code, attempts = p.attempts + 1, updated_at = now();
      end if;
    exception when others then
      raise warning 'bill grouping retry not queued (deal %, SQLSTATE %)', new.deal_id, sqlstate;
    end;
  end;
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
