-- TripNavigate CRM - issues batch 6 (bills, implementer B), 10 of 17: the
-- "Split ticket cost" read.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (frozen 16 December 2026). Ported
-- from branch claude/billing (bc7c8445) file 20261215000360_bill_flight_splits_read.sql.
-- File numbers renumbered (BL 01xx -> 2026122100 04xx, 02xx -> 05xx,
-- 03xx -> 06xx, 05xx -> 07xx); branch lines changed against main carry
-- "Billing (<new number>)".
-- Changes against the branch: none (only the comments). No money for
-- Purchase, Flight or Visa (the read returns null for them).
--
-- Branch header (3 December 2026), renumbered:
--
-- TripNavigate CRM - Billing (release 2), S2: the "Split ticket cost" read.
-- Contract: implementation/billing-2026-11-19/build-contract.md (frozen,
-- 3 Dec 2026) section 2.1, row "Read for the UI agent". Run on no database yet.
--
-- New:
--   public.bill_flight_splits(p_deal_id uuid) returns jsonb
--     {dealId, canEdit, batches: [{batchId, batchNo, confirmedAt, costPaise,
--      customerTotalPaise | null, needsSplit, groups: [{billGroupId, groupNo,
--      svcCode, forText, documentId | null, documentStatus | null,
--      sectors: [{from, to, date}]}], split: null | {splitNo, savedAt,
--      lines: [{billGroupId, costPaise, customerTotalPaise | null}]}}]}
--     Shared batches only (two or more flight groups of the approved version).
--     Fence (authz.cdoc_viewer): Accounts of the company without a Purchase,
--     Flight or Visa role (canEdit = customer documents On); the branch
--     Manager read-only (canEdit false); null for everyone else, including
--     the Sales owner and every desk. Money as decimal strings.
--
-- Forward-only. Rollback: a NEW migration revoking the read.

--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

create function public.bill_flight_splits(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_viewer text := authz.cdoc_viewer(p_deal_id);
  v_deal public.deals%rowtype;
  v_version uuid;
  v_on boolean;
  v_batches jsonb := '[]'::jsonb;
begin
  if v_viewer is null or v_viewer not in ('accounts', 'manager') then
    return null;
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_viewer = 'accounts' and authz.refund_pfv(v_deal.legal_entity_id) then
    return null;
  end if;
  select coalesce(s.customer_documents_enabled, false) into v_on
  from public.accounts_settings s where s.legal_entity_id = v_deal.legal_entity_id;
  select b.version_id into v_version from authz.dues_basis(p_deal_id) b where b.basis = 'approved' limit 1;
  if v_version is not null and authz.cdoc_group_mode(p_deal_id) then
    select coalesce(jsonb_agg(jsonb_build_object(
             'batchId', t.id, 'batchNo', t.batch_no, 'confirmedAt', t.confirmed_at,
             'costPaise', t.supplier_cost_paise::text, 'customerTotalPaise', t.customer_total_paise::text,
             'needsSplit', not x.split_ok,
             'groups', (
               select jsonb_agg(jsonb_build_object(
                        'billGroupId', g.id, 'groupNo', g.group_no, 'svcCode', g.svc_code,
                        'forText', authz.cdoc_bill_for_text(g.group_kind),
                        'documentId', doc.id, 'documentStatus', doc.status,
                        'sectors', coalesce((
                          select jsonb_agg(jsonb_build_object('from', s.from_place, 'to', s.to_place,
                                                              'date', to_char(s.depart_date, 'YYYY-MM-DD'))
                                           order by s.depart_date, s.from_place)
                          from public.flight_sectors s
                          where s.id = any (t.sector_ids) and s.status = 'active'
                            and s.service_item_id in (select authz.cdoc_group_items(g.id, v_version))), '[]'::jsonb))
                      order by g.group_no)
               from authz.cdoc_flight_batch_groups(p_deal_id, v_version) f
               join public.deal_bill_groups g on g.id = f.group_id
               left join lateral (
                 select c.id, c.status from public.customer_documents c
                 where c.bill_group_id = g.id and c.kind = 'invoice' and c.status in ('draft', 'released')
                 order by (c.status = 'draft') desc, c.released_at desc nulls last, c.id desc limit 1) doc on true
               where f.batch_id = t.id),
             'split', (
               select jsonb_build_object('splitNo', max(sp.split_no), 'savedAt', max(sp.created_at),
                        'lines', jsonb_agg(jsonb_build_object('billGroupId', sp.bill_group_id, 'costPaise', sp.cost_paise::text,
                                                              'customerTotalPaise', sp.customer_total_paise::text)
                                           order by sp.bill_group_id))
               from public.bill_flight_batch_splits sp
               where sp.batch_id = t.id and sp.status = 'active'
               having count(*) > 0))
           order by t.batch_no), '[]'::jsonb)
      into v_batches
    from (select f.batch_id, bool_and(f.split_ok) as split_ok
          from authz.cdoc_flight_batch_groups(p_deal_id, v_version) f
          where f.shared
          group by f.batch_id) x
    join public.flight_ticket_batches t on t.id = x.batch_id;
  end if;
  return jsonb_build_object('dealId', p_deal_id, 'canEdit', v_viewer = 'accounts' and coalesce(v_on, false),
    'batches', v_batches);
end;
$$;

revoke all on function public.bill_flight_splits(uuid) from public, anon, authenticated, service_role;
grant execute on function public.bill_flight_splits(uuid) to authenticated;

commit;
