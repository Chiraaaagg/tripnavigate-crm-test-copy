-- TripNavigate CRM - issues batch 6 (bills, implementer B), 14 of 17: official
-- invoice numbers of bills, reads.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (frozen 16 December 2026). Ported
-- from branch claude/billing (bc7c8445) file 20261215000520_bill_official_refs_reads.sql.
-- File numbers renumbered (BL 01xx -> 2026122100 04xx, 02xx -> 05xx,
-- 03xx -> 06xx, 05xx -> 07xx); branch lines changed against main carry
-- "Billing (<new number>)".
-- Changes against the branch: none (only the comments). Reads return null for
-- Purchase, Flight and Visa.
--
-- Branch header (3 December 2026), renumbered:
--
-- TripNavigate CRM - billing (release 2), S4 agent D: official invoice number
-- read for the bill panel.
--
-- Plan: implementation/billing-2026-11-19/build-plan.md section 3.3 (bill
-- panel "Official invoice" block) and section 5 (pilot results);
-- implementation/declutter-build-2026-12-03/bl-brief.md.
--
-- What changes:
--
--   authz.bill_official_state(p_doc public.customer_documents) returns jsonb
--     The pairing result of one bill, used by this read and by the pilot
--     check (20261221000740):
--       result: 'no_official'          marked "no official invoice" (reason)
--               'not_paired'           released, nothing linked yet (daysWaiting)
--               'grouped_differently'  more than one official invoice on this
--                                      bill, or one official invoice shared by
--                                      several bills
--               'total_not_typed'      one-to-one, official total not typed
--               'matched'              one-to-one, totals equal
--               'total_differs'        one-to-one, totals differ (reason kept)
--       officialTotalPaise / crmTotalPaise / differencePaise (text, official
--       minus CRM side; null when an official total is missing), reason,
--       daysWaiting (not_paired only), links[], noOfficial.
--     A link counts only while the link AND its official invoice row
--     (public.deal_tally_invoices) are active: an official invoice withdrawn
--     from the Tally screen drops out of the result (the bill becomes
--     not_paired again) while the link row stays as history.
--
--   public.bill_official_refs(p_document_id uuid) returns jsonb
--     For the bill panel: { documentId, kind, status, number, totalPaise,
--     issueDate, viewer, canEdit, state (as above), history[] (withdrawn
--     links and marks, newest first) }. Null for anyone who may not read
--     the bill, for drafts and discarded bills (official numbers belong to
--     released bills only), and for a holder of Purchase, Flight or Visa in
--     the company (money fence). Accounts: canEdit true while the customer
--     documents switch is On. Branch Manager: read-only.
--
-- Rollback (forward-only): a NEW migration revoking execute on the read.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

create function authz.bill_official_state(p_doc public.customer_documents) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_links jsonb;
  v_link_count integer;
  v_inv_ids uuid[];
  v_shared boolean;
  v_none public.customer_document_official_refs%rowtype;
  v_official bigint;
  v_official_missing boolean;
  v_crm bigint;
  v_reason text;
  v_result text;
begin
  select * into v_none from public.customer_document_official_refs r
  where r.document_id = p_doc.id and r.kind = 'no_official' and r.status = 'active';

  select coalesce(jsonb_agg(jsonb_build_object(
           'refId', r.id, 'tallyInvoiceId', g.id, 'invoiceRef', g.invoice_ref, 'invoiceDate', g.invoice_date,
           'officialTotalPaise', g.official_total_paise::text, 'sourceNote', g.source_note,
           'differenceReason', r.difference_reason, 'rowVersion', r.row_version, 'createdAt', r.created_at,
           'createdByName', authz.finance_name(r.created_by))
           order by g.invoice_date, g.invoice_ref), '[]'::jsonb),
         count(*)::integer,
         coalesce(array_agg(g.id), array[]::uuid[]),
         (array_agg(r.difference_reason order by r.created_at desc) filter (where r.difference_reason is not null))[1]
    into v_links, v_link_count, v_inv_ids, v_reason
  from public.customer_document_official_refs r
  join public.deal_tally_invoices g on g.id = r.tally_invoice_id and g.status = 'active'
  where r.document_id = p_doc.id and r.kind = 'linked' and r.status = 'active';

  if v_none.id is not null then
    return jsonb_build_object('result', 'no_official', 'links', '[]'::jsonb,
      'noOfficial', jsonb_build_object('refId', v_none.id, 'reason', v_none.no_official_reason, 'rowVersion', v_none.row_version,
        'createdAt', v_none.created_at, 'createdByName', authz.finance_name(v_none.created_by)),
      'officialTotalPaise', null, 'crmTotalPaise', p_doc.total_paise::text, 'differencePaise', null,
      'reason', v_none.no_official_reason, 'daysWaiting', null);
  end if;

  if v_link_count = 0 then
    return jsonb_build_object('result', 'not_paired', 'links', '[]'::jsonb, 'noOfficial', null,
      'officialTotalPaise', null, 'crmTotalPaise', p_doc.total_paise::text, 'differencePaise', null, 'reason', null,
      'daysWaiting', greatest(authz.finance_today() - p_doc.issue_date, 0));
  end if;

  -- Official side: the official invoices of this bill. CRM side: every
  -- released bill actively linked to any of them.
  select coalesce(sum(g.official_total_paise), 0)::bigint, bool_or(g.official_total_paise is null)
    into v_official, v_official_missing
  from public.deal_tally_invoices g where g.id = any(v_inv_ids);
  select coalesce(sum(c.total_paise), 0)::bigint + p_doc.total_paise, count(*) > 0
    into v_crm, v_shared
  from public.customer_documents c
  where c.status = 'released' and c.id <> p_doc.id
    and exists (select 1 from public.customer_document_official_refs r
                where r.document_id = c.id and r.kind = 'linked' and r.status = 'active' and r.tally_invoice_id = any(v_inv_ids));

  if v_link_count > 1 or v_shared then
    v_result := 'grouped_differently';
  elsif v_official_missing then
    v_result := 'total_not_typed';
  elsif v_official = v_crm then
    v_result := 'matched';
  else
    v_result := 'total_differs';
  end if;

  return jsonb_build_object('result', v_result, 'links', v_links, 'noOfficial', null,
    'officialTotalPaise', case when v_official_missing then null else v_official::text end,
    'crmTotalPaise', v_crm::text,
    'differencePaise', case when v_official_missing or v_official = v_crm then null else (v_official - v_crm)::text end,
    'reason', case when not v_official_missing and v_official <> v_crm then v_reason end,
    'daysWaiting', null);
end;
$$;

create function public.bill_official_refs(p_document_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_viewer text;
  v_history jsonb;
begin
  if p_document_id is null then
    return null;
  end if;
  select * into v from public.customer_documents c where c.id = p_document_id;
  if v.id is null or v.kind not in ('invoice', 'credit_note') or v.status not in ('released', 'replaced', 'cancelled') then
    return null;
  end if;
  v_viewer := authz.cdoc_viewer(v.deal_id);
  if v_viewer is null or v_viewer not in ('accounts', 'manager') or authz.refund_pfv(v.legal_entity_id) then
    return null;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'refId', r.id, 'kind', r.kind, 'invoiceRef', g.invoice_ref, 'invoiceDate', g.invoice_date,
           'reason', coalesce(r.no_official_reason, r.difference_reason),
           'createdAt', r.created_at, 'createdByName', authz.finance_name(r.created_by),
           'withdrawnAt', r.withdrawn_at, 'withdrawnByName', authz.finance_name(r.withdrawn_by), 'withdrawReason', r.withdraw_reason)
           order by r.withdrawn_at desc nulls last, r.created_at desc), '[]'::jsonb)
    into v_history
  from public.customer_document_official_refs r
  left join public.deal_tally_invoices g on g.id = r.tally_invoice_id
  where r.document_id = v.id and r.status = 'withdrawn';
  return jsonb_build_object('documentId', v.id, 'dealId', v.deal_id, 'kind', v.kind, 'status', v.status, 'number', v.number,
    'totalPaise', v.total_paise::text, 'issueDate', v.issue_date, 'viewer', v_viewer,
    'canEdit', v_viewer = 'accounts' and v.status = 'released' and authz.cdoc_enabled(v.legal_entity_id),
    'state', authz.bill_official_state(v), 'history', v_history);
end;
$$;

comment on function public.bill_official_refs(uuid) is
  'Billing S4: official invoice links, mark and history of one bill; Accounts and branch Manager only (no Purchase, Flight or Visa).';

revoke all on function authz.bill_official_state(public.customer_documents) from public, anon, authenticated, service_role;
revoke all on function public.bill_official_refs(uuid) from public, anon, authenticated, service_role;
grant execute on function public.bill_official_refs(uuid) to authenticated;

commit;
