-- TripNavigate CRM - billing (release 2), S4 agent D: Bills list by Deal and
-- the Deal bill summary.
--
-- Plan: implementation/billing-2026-11-19/build-plan.md sections 1.6 (Paid
-- and balance once per Deal) and 3.2 (bill list, Deal line, Deal Bills tab,
-- Sales owner's Bills card); prototype 72-billing.js billsPage, dealGroup,
-- dealBillsPage, dealSummaryCard; implementation/declutter-build-2026-12-03/
-- bl-brief.md change 8 ("Money received on this Deal", payment plan line, no
-- Dues links).
--
-- What changes:
--
--   authz.bill_row_json(p_doc public.customer_documents, p_viewer text) returns jsonb
--     One bill row: documentId, kind, status, number, svcCode, forText,
--     totalPaise, issueDate, holdReasons (Accounts only), and the cost facts
--     of agent B (cost_state, cost_paise, difference_paise; read through
--     to_jsonb so this file does not depend on the order in which the
--     columns are created; null until they exist), plus the official invoice
--     result for released bills (authz.bill_official_state).
--
--   public.deal_bill_summary(p_deal_id uuid) returns jsonb
--     { dealId, dealReference, viewer, bills[] (released Invoices and Credit
--       Notes), billedPaise (Invoices less Credit Notes), receivedPaise
--       ("Money received on this Deal": the customer money held,
--       authz.cdoc_money_held, never below 0), balancePaise (billed less
--       received, never below 0), plan: { basis, instalments[]: { seq,
--       label, dueDate, amountPaise, paidPaise, state 'paid' | 'part_paid' |
--       'not_paid' } } }
--     Money received is applied to the instalments in order. Advance
--     Invoices are not bills and are not counted. Readers: Accounts, the
--     branch Manager and the Deal's Sales owner (authz.cdoc_viewer), never a
--     holder of Purchase, Flight or Visa in the company. Null otherwise.
--
--   public.bills_by_deal(p_filter jsonb, p_after text, p_limit integer) returns jsonb
--     The Bills screen: one group per Deal, newest bill activity first.
--     p_filter keys: show ('all' | 'not_paired' | 'no_cost' | 'held'), q (1
--     to 60 characters: bill number, official invoice number, Deal
--     reference or the Bitrix Deal id; never a customer name), branchId.
--     { items[]: { dealId, dealReference, branchId, branchName, viewer,
--       billedPaise, receivedPaise, balancePaise, bills[] }, hasMore,
--       nextAfter }
--     Accounts see every bill of their companies (drafts included); the
--     branch Manager sees released, replaced and cancelled bills, read-only.
--     Deals of the caller's environment only. Null for anyone else.
--
-- Rollback (forward-only): a NEW migration revoking execute on both reads.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

create function authz.bill_row_json(p_doc public.customer_documents, p_viewer text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_extra jsonb := to_jsonb(p_doc);
  v_state jsonb;
begin
  if p_doc.status = 'released' then
    v_state := authz.bill_official_state(p_doc);
  end if;
  return jsonb_build_object(
    'documentId', p_doc.id, 'kind', p_doc.kind, 'status', p_doc.status, 'number', p_doc.number,
    'svcCode', coalesce(v_extra ->> 'svc_code', substring(p_doc.number from '-([A-Z]{3})-(?:INV|CN)-[0-9]+$')),
    'forText', coalesce(p_doc.content ->> 'forText', p_doc.content -> 'lines' -> 0 ->> 'label'),
    'totalPaise', p_doc.total_paise::text, 'issueDate', p_doc.issue_date,
    'creditsDocumentId', p_doc.credits_document_id, 'replacesDocumentId', p_doc.replaces_document_id,
    'holdReasons', case when p_viewer = 'accounts' then to_jsonb(p_doc.hold_reasons) end,
    'costState', v_extra ->> 'cost_state',
    'costPaise', v_extra ->> 'cost_paise',
    'differencePaise', v_extra ->> 'difference_paise',
    'official', case when v_state is not null and p_viewer in ('accounts', 'manager') then jsonb_build_object(
      'result', v_state ->> 'result',
      'invoiceRefs', coalesce((select jsonb_agg(l ->> 'invoiceRef') from jsonb_array_elements(v_state -> 'links') l), '[]'::jsonb),
      'differencePaise', v_state ->> 'differencePaise', 'daysWaiting', v_state -> 'daysWaiting') end);
end;
$$;

create function public.deal_bill_summary(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_viewer text := authz.cdoc_viewer(p_deal_id);
  v_bills jsonb;
  v_billed bigint;
  v_received bigint;
  v_version uuid;
  v_basis text;
  v_plan jsonb;
begin
  if v_viewer is null or v_viewer not in ('accounts', 'manager', 'sales') then
    return null;
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null or authz.refund_pfv(v_deal.legal_entity_id) then
    return null;
  end if;
  select coalesce(jsonb_agg(authz.bill_row_json(c, v_viewer) order by c.issue_date, c.number), '[]'::jsonb),
         coalesce(sum(case when c.kind = 'invoice' then c.total_paise else -c.total_paise end), 0)::bigint
    into v_bills, v_billed
  from public.customer_documents c
  where c.deal_id = v_deal.id and c.kind in ('invoice', 'credit_note') and c.status = 'released';
  v_received := greatest(authz.cdoc_money_held(v_deal.id), 0);

  select b.version_id, b.basis into v_version, v_basis from authz.dues_basis(v_deal.id) b;
  with inst as (
    select i.seq, i.label, i.due_date, i.amount_paise,
      coalesce(sum(i.amount_paise) over (order by i.due_date, i.seq rows between unbounded preceding and 1 preceding), 0) as before
    from public.booking_version_instalments i
    where i.booking_version_id = v_version
  ), paid as (
    select s.*, least(greatest(v_received - s.before, 0), s.amount_paise)::bigint as paid from inst s
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'seq', p.seq, 'label', p.label, 'dueDate', p.due_date, 'amountPaise', p.amount_paise::text, 'paidPaise', p.paid::text,
           'state', case when p.paid >= p.amount_paise then 'paid' when p.paid > 0 then 'part_paid' else 'not_paid' end)
           order by p.due_date, p.seq), '[]'::jsonb)
    into v_plan
  from paid p;

  return jsonb_build_object('dealId', v_deal.id, 'dealReference', v_deal.reference, 'viewer', v_viewer,
    'bills', v_bills, 'billedPaise', v_billed::text, 'receivedPaise', v_received::text,
    'balancePaise', greatest(v_billed - v_received, 0)::text,
    'plan', jsonb_build_object('basis', v_basis, 'instalments', v_plan));
end;
$$;

create function public.bills_by_deal(p_filter jsonb, p_after text default null, p_limit integer default 25) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_f jsonb := coalesce(p_filter, '{}'::jsonb);
  v_a uuid[];
  v_m uuid[];
  v_syn boolean;
  v_limit integer := least(greatest(coalesce(p_limit, 25), 1), 50);
  v_show text;
  v_q text;
  v_q_norm text;
  v_branch uuid;
  v_after_ts timestamptz;
  v_after_id uuid;
  v_items jsonb;
  v_count integer;
  v_next text;
begin
  if not coalesce(authz.session_ok(), false) then
    return null;
  end if;
  v_syn := authz.acct_synthetic();
  select coalesce(array_agg(e), array[]::uuid[]) into v_a from unnest(authz.acct_a_entities()) e where not authz.refund_pfv(e);
  v_m := authz.acct_m_branches();
  if v_syn is null or (cardinality(v_a) = 0 and cardinality(v_m) = 0) then
    return null;
  end if;
  if jsonb_typeof(v_f) <> 'object' or (v_f - array['show', 'q', 'branchId']) <> '{}'::jsonb then
    raise exception 'invalid_input' using errcode = '22023', hint = 'filter';
  end if;
  v_show := coalesce(v_f ->> 'show', 'all');
  if v_show not in ('all', 'not_paired', 'no_cost', 'held') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'show';
  end if;
  begin
    v_q := authz.finance_text(v_f ->> 'q', 1, 60, false);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'q';
  end;
  v_q_norm := nullif(authz.sm_number_norm(v_q), '');
  begin
    v_branch := authz.finance_uuid(v_f ->> 'branchId');
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'branchId';
  end;
  if p_after is not null then
    begin
      v_after_ts := split_part(p_after, '|', 1)::timestamptz;
      v_after_id := split_part(p_after, '|', 2)::uuid;
    exception when others then
      raise exception 'invalid_input' using errcode = '22023', hint = 'after';
    end;
    if v_after_ts is null or v_after_id is null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'after';
    end if;
  end if;

  with visible as (
    select c.*, case when c.legal_entity_id = any(v_a) then 'accounts' else 'manager' end as viewer
    from public.customer_documents c
    join public.deals d on d.id = c.deal_id
    where d.is_synthetic = v_syn
      and c.kind in ('invoice', 'credit_note')
      and (c.legal_entity_id = any(v_a)
           or (c.branch_id = any(v_m) and c.status in ('released', 'replaced', 'cancelled')))
      and (v_branch is null or c.branch_id = v_branch)
  ), deals_in as (
    select v.deal_id, max(coalesce(v.released_at, v.created_at)) as sort_at
    from visible v
    group by v.deal_id
    having (v_show = 'all'
            or (v_show = 'not_paired' and bool_or(v.status = 'released'
                and not exists (select 1 from public.customer_document_official_refs r
                                join public.deal_tally_invoices g on g.id = r.tally_invoice_id and g.status = 'active'
                                where r.document_id = v.id and r.kind = 'linked' and r.status = 'active')
                and not exists (select 1 from public.customer_document_official_refs r
                                where r.document_id = v.id and r.kind = 'no_official' and r.status = 'active')))
            or (v_show = 'no_cost' and bool_or(v.status in ('draft', 'released') and to_jsonb(v) ->> 'cost_state' = 'not_known'))
            or (v_show = 'held' and bool_or(v.status = 'draft' and v.auto_state = 'held')))
       and (v_q is null
            or bool_or(v.number is not null and authz.sm_number_norm(v.number) like '%' || v_q_norm || '%')
            or exists (select 1 from public.deals d2 where d2.id = v.deal_id
                       and (lower(d2.reference) like '%' || replace(replace(replace(lower(v_q), '\', '\\'), '%', '\%'), '_', '\_') || '%'
                            or d2.source_deal_id::text = v_q))
            or exists (select 1 from public.customer_document_official_refs r
                       join public.deal_tally_invoices g on g.id = r.tally_invoice_id
                       where r.deal_id = v.deal_id and r.kind = 'linked' and r.status = 'active' and g.status = 'active'
                         and g.ref_norm like '%' || v_q_norm || '%'))
  ), page as (
    select di.* from deals_in di
    where v_after_ts is null or (di.sort_at, di.deal_id) < (v_after_ts, v_after_id)
    order by di.sort_at desc, di.deal_id desc
    limit v_limit + 1
  ), numbered as (
    select p.*, row_number() over (order by p.sort_at desc, p.deal_id desc) as rn from page p
  )
  select coalesce(jsonb_agg(
           (select jsonb_build_object(
              'dealId', d.id, 'dealReference', d.reference, 'branchId', d.branch_id, 'branchName', b.name,
              'viewer', case when d.legal_entity_id = any(v_a) then 'accounts' else 'manager' end,
              'billedPaise', coalesce((select sum(case when c.kind = 'invoice' then c.total_paise else -c.total_paise end)
                                       from public.customer_documents c
                                       where c.deal_id = d.id and c.kind in ('invoice', 'credit_note') and c.status = 'released'), 0)::text,
              'receivedPaise', greatest(authz.cdoc_money_held(d.id), 0)::text,
              'balancePaise', greatest(coalesce((select sum(case when c.kind = 'invoice' then c.total_paise else -c.total_paise end)
                                                 from public.customer_documents c
                                                 where c.deal_id = d.id and c.kind in ('invoice', 'credit_note') and c.status = 'released'), 0)
                                       - greatest(authz.cdoc_money_held(d.id), 0), 0)::text,
              'bills', coalesce((select jsonb_agg(authz.bill_row_json(c,
                                   case when c.legal_entity_id = any(v_a) then 'accounts' else 'manager' end)
                                   order by c.kind desc, c.issue_date nulls last, c.number nulls last, c.created_at)
                                 from public.customer_documents c
                                 where c.deal_id = d.id and c.kind in ('invoice', 'credit_note')
                                   and (c.legal_entity_id = any(v_a) or c.status in ('released', 'replaced', 'cancelled'))), '[]'::jsonb))
            from public.deals d join public.branches b on b.id = d.branch_id where d.id = n.deal_id)
           order by n.rn) filter (where n.rn <= v_limit), '[]'::jsonb),
         count(*),
         max(case when n.rn = v_limit then to_char(n.sort_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '|' || n.deal_id::text end)
    into v_items, v_count, v_next
  from numbered n;

  return jsonb_build_object('items', v_items, 'hasMore', v_count > v_limit,
    'nextAfter', case when v_count > v_limit then v_next end);
end;
$$;

comment on function public.deal_bill_summary(uuid) is
  'Billing S4: the Deal bill summary (bills, billed total, money received, balance, payment plan); Accounts, branch Manager, Sales owner.';
comment on function public.bills_by_deal(jsonb, text, integer) is
  'Billing S4: the Bills screen, one group per Deal; Accounts and branch Manager only.';

revoke all on function authz.bill_row_json(public.customer_documents, text) from public, anon, authenticated, service_role;
revoke all on function public.deal_bill_summary(uuid), public.bills_by_deal(jsonb, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.deal_bill_summary(uuid), public.bills_by_deal(jsonb, text, integer) to authenticated;

commit;
