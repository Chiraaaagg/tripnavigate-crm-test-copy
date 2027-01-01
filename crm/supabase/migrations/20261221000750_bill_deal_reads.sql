-- TripNavigate CRM - issues batch 6 (bills, implementer B), 17 of 17: the
-- Bills list by Deal and the Deal bill summary.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (frozen 16 December 2026). Ported
-- from branch claude/billing (bc7c8445) file 20261215000550_bill_deal_reads.sql.
-- File numbers renumbered (BL 01xx -> 2026122100 04xx, 02xx -> 05xx,
-- 03xx -> 06xx, 05xx -> 07xx); branch lines changed against main carry
-- "Billing (<new number>)".
-- Changes against the branch (issues batch 6, contract rows "…0700 to
-- …0750", 7.2 and D14; lines marked "B6 (20261221000750)"):
--   * authz.bill_row_json gains discountPaise (text; the discount lines of the
--     bill group's services in the bill's basis version,
--     authz.bill_group_discount, 20261221000510; "0" when none or for a
--     Deal-level document; every viewer of the row also gets totalPaise),
--     dealCompleted / dealCompletedAt (authz.deal_completed and
--     deal_completions, 20261221000670), autoState (Accounts only, like
--     holdReasons) and waitingFor ('completed' for an automatic group
--     Invoice draft that is ready but waits for the Deal to complete, D10;
--     else null).
--   * authz.bill_row_json: differencePaise is worked out as total less the
--     recorded cost (the branch read a column difference_paise that was never
--     created, so it was always null; the cost columns of 20261221000600 are
--     read directly now that they exist in the same release).
--   * public.deal_bill_summary gains dealCompleted, dealCompletedAt.
--   * public.bills_by_deal: filter key ready (boolean; true = Deals that are
--     completed and have an Invoice draft of a bill group with auto_state
--     'ready', the chip "Ready to release"); allowed keys show, q,
--     branchId, ready. Refusal invalid_input hint ready for a value that is
--     not a boolean.
--   * authz.bill_row_json: forText also from content.bill.forText (cdoc-2).
--   * Integration (lead, 17 December 2026; lines marked "B6 integration"):
--     authz.bill_row_json gains billGroupId, costChanged, costCheckedAt and
--     recordedCostPaise, and its cost keys come from authz.cdoc_bill_cost_view
--     (20261221000610) for a group Invoice; every cost key is null (costChanged
--     false) unless the viewer is Accounts or the branch Manager (contract
--     5.3: cost keys only for Accounts and the Manager). public.deal_bill_summary
--     and each item of public.bills_by_deal gain missing[] (the "No bill yet"
--     rows of authz.cdoc_bill_candidates, 20261221000640; Accounts only, an
--     empty array for others). Billing build contract section 4 reconcile.
--   * public.deal_customer_documents (R-B1) re-created from
--     20261205000210_auto_bills.sql:789 (the newest definition; sorted search
--     on 17 December 2026). The branch's TypeScript (dto.ts) expects bill
--     fields on the rows and candidates.bills, but no branch migration
--     returned them, so a person had no bill group id for "Create bill".
--     Added (marked B6): in group mode the Deal-level Invoice candidate is
--     null and candidates.bills = authz.cdoc_bill_candidates (20261221000640);
--     each row of a bill group gains billGroupId, svcCode and, for Accounts
--     and the branch Manager, the cost block of authz.cdoc_bill_cost_view
--     (costState, costPaise, differencePaise, costChanged, costCheckedAt);
--     can.linkTally is false for a bill group (official numbers live in
--     customer_document_official_refs). Everything else is unchanged.
-- Not behind a switch: reads only; a Deal without bills shows nothing new.
--
-- Branch header (3 December 2026), renumbered:
--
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
-- Rollback (forward-only): a NEW migration revoking execute on both reads
-- and restoring public.deal_customer_documents from 20261205000210:789.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

create function authz.bill_row_json(p_doc public.customer_documents, p_viewer text) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_extra jsonb := to_jsonb(p_doc);
  v_state jsonb;
  v_completed boolean := coalesce(authz.deal_completed(p_doc.deal_id), false);  -- B6 (20261221000750)
  -- B6 integration (20261221000750): cost keys for Accounts and the branch Manager only (contract 5.3);
  -- a group Invoice reads them through authz.cdoc_bill_cost_view (billing build contract section 4).
  v_staff boolean := p_viewer in ('accounts', 'manager');
  v_cost jsonb;
begin
  if p_doc.status = 'released' then
    v_state := authz.bill_official_state(p_doc);
  end if;
  if v_staff then  -- B6 integration (20261221000750)
    v_cost := case when p_doc.bill_group_id is not null and p_doc.kind = 'invoice' then authz.cdoc_bill_cost_view(p_doc.id) end;
    v_cost := coalesce(v_cost, jsonb_build_object(
      'costState', v_extra ->> 'cost_state', 'costPaise', v_extra ->> 'cost_paise',
      'differencePaise', case when p_doc.cost_paise is not null then (p_doc.total_paise - p_doc.cost_paise)::text end,
      'recordedCostPaise', p_doc.cost_paise::text, 'costChanged', false, 'costCheckedAt', v_extra -> 'cost_checked_at'));
  end if;
  return jsonb_build_object(
    'documentId', p_doc.id, 'kind', p_doc.kind, 'status', p_doc.status, 'number', p_doc.number,
    'svcCode', coalesce(v_extra ->> 'svc_code', substring(p_doc.number from '-([A-Z]{3})-(?:INV|CN)-[0-9]+$')),
    -- B6 (20261221000750): a cdoc-2 bill keeps it under content.bill.forText.
    'forText', coalesce(p_doc.content -> 'bill' ->> 'forText', p_doc.content ->> 'forText', p_doc.content -> 'lines' -> 0 ->> 'label'),
    'totalPaise', p_doc.total_paise::text, 'issueDate', p_doc.issue_date,
    'creditsDocumentId', p_doc.credits_document_id, 'replacesDocumentId', p_doc.replaces_document_id,
    'holdReasons', case when p_viewer = 'accounts' then to_jsonb(p_doc.hold_reasons) end,
    -- B6 integration (20261221000750): billGroupId, costChanged, costCheckedAt, recordedCostPaise (billing
    -- build contract section 4 reconcile keys; the screens' "Check the changed cost" line); every cost key
    -- null (costChanged false) for the Deal's Sales owner.
    'billGroupId', p_doc.bill_group_id,
    'costState', v_cost ->> 'costState',
    'costPaise', v_cost ->> 'costPaise',
    'differencePaise', v_cost ->> 'differencePaise',
    'recordedCostPaise', v_cost ->> 'recordedCostPaise',
    'costChanged', coalesce((v_cost ->> 'costChanged')::boolean, false),
    'costCheckedAt', v_cost -> 'costCheckedAt',
    -- B6 (20261221000750): D14, D10, contract 7.2.
    'discountPaise', coalesce(authz.bill_group_discount(p_doc.bill_group_id, p_doc.basis_version_id), 0)::text,
    'dealCompleted', v_completed,
    'dealCompletedAt', case when v_completed
                            then (select c.completed_at from public.deal_completions c where c.deal_id = p_doc.deal_id) end,
    'autoState', case when p_viewer = 'accounts' and p_doc.status = 'draft' then p_doc.auto_state end,
    'waitingFor', case when p_doc.status = 'draft' and p_doc.kind = 'invoice' and p_doc.bill_group_id is not null
                            and p_doc.auto_state = 'ready' and not v_completed then 'completed' end,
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
  v_completed boolean;  -- B6 (20261221000750)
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

  v_completed := coalesce(authz.deal_completed(v_deal.id), false);  -- B6 (20261221000750)
  return jsonb_build_object('dealId', v_deal.id, 'dealReference', v_deal.reference, 'viewer', v_viewer,
    'dealCompleted', v_completed,  -- B6 (20261221000750)
    'dealCompletedAt', case when v_completed
                            then (select c.completed_at from public.deal_completions c where c.deal_id = v_deal.id) end,
    'bills', v_bills, 'billedPaise', v_billed::text, 'receivedPaise', v_received::text,
    'balancePaise', greatest(v_billed - v_received, 0)::text,
    'plan', jsonb_build_object('basis', v_basis, 'instalments', v_plan),
    -- B6 integration (20261221000750): "No bill yet" rows, Accounts only (billing build contract section 4).
    'missing', case when v_viewer = 'accounts' then authz.cdoc_bill_candidates(v_deal.id) else '[]'::jsonb end);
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
  v_ready boolean := false;  -- B6 (20261221000750)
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
  if jsonb_typeof(v_f) <> 'object' or (v_f - array['show', 'q', 'branchId', 'ready']) <> '{}'::jsonb then  -- B6 (20261221000750)
    raise exception 'invalid_input' using errcode = '22023', hint = 'filter';
  end if;
  -- B6 (20261221000750): the chip "Ready to release".
  if v_f ? 'ready' then
    if jsonb_typeof(v_f -> 'ready') <> 'boolean' then
      raise exception 'invalid_input' using errcode = '22023', hint = 'ready';
    end if;
    v_ready := (v_f ->> 'ready')::boolean;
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
       -- B6 (20261221000750): Deal completed and a group Invoice draft ready.
       and (not v_ready
            or (bool_or(v.status = 'draft' and v.kind = 'invoice' and v.bill_group_id is not null and v.auto_state = 'ready')
                and coalesce(authz.deal_completed(v.deal_id), false)))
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
                                   and (c.legal_entity_id = any(v_a) or c.status in ('released', 'replaced', 'cancelled'))), '[]'::jsonb),
              -- B6 integration (20261221000750): "No bill yet" rows, Accounts only (billing build contract section 4).
              'missing', case when d.legal_entity_id = any(v_a) then authz.cdoc_bill_candidates(d.id) else '[]'::jsonb end)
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

-- ===========================================================================
-- B6 (20261221000750): R-B1 with the bill group fields (from
-- 20261205000210_auto_bills.sql:789; changed lines marked).
-- ===========================================================================

create or replace function public.deal_customer_documents(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_viewer text := authz.cdoc_viewer(p_deal_id);
  v_enabled boolean;
  v_billing public.customer_billing_profiles%rowtype;
  v_verified boolean;
  v_candidates jsonb;
  v_invoice jsonb;
  v_build jsonb;
  v_cn jsonb := '[]'::jsonb;
  v_ids uuid[];
  v_id uuid;
  v_src jsonb;
  v_ref text;
  v_docs jsonb;
  v_group_mode boolean;  -- B6 (20261221000750)
begin
  if v_viewer is null then
    return null;
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  v_enabled := authz.cdoc_enabled(v_deal.legal_entity_id);
  select * into v_billing from public.customer_billing_profiles b where b.deal_id = v_deal.id;
  v_verified := coalesce(v_billing.status = 'verified', false);
  v_group_mode := coalesce(authz.cdoc_group_mode(v_deal.id), false);  -- B6 (20261221000750)

  if v_viewer = 'accounts' then
    if not v_group_mode  -- B6 (20261221000750): bills per group replace the Deal-level Invoice
       and not exists (select 1 from public.customer_documents c where c.deal_id = v_deal.id and c.kind = 'invoice'
                   and c.status in ('draft', 'released')) then
      v_build := authz.cdoc_build(v_deal.id, 'invoice', null, null, null, null);
      if v_build ->> 'issue' is null then
        v_invoice := jsonb_build_object(
          'basisVersionNo', (select v.version_no from public.booking_versions v where v.id = nullif(v_build ->> 'basisVersionId', '')::uuid),
          'totalPaise', v_build ->> 'totalPaise',
          'lines', v_build -> 'content' -> 'lines',
          'warnings', v_build -> 'warnings');
      end if;
    end if;
    if to_regclass('public.customer_refund_requests') is not null then
      execute $q$
        select coalesce(array_agg(r.id order by r.requested_at, r.id), array[]::uuid[]) from public.customer_refund_requests r
        where r.deal_id = $1 and r.status in ('approved', 'paid') $q$
      into v_ids using v_deal.id;
      foreach v_id in array v_ids loop
        if not exists (select 1 from public.customer_documents c where c.refund_request_id = v_id and c.kind = 'credit_note'
                       and c.status in ('draft', 'released')) then
          v_src := authz.cdoc_credit_note_source(v_id);
          if v_src is not null and coalesce(v_src ->> 'amountPaise', '') ~ '^[1-9][0-9]{0,17}$' then
            execute 'select r.ref_no from public.customer_refund_requests r where r.id = $1' into v_ref using v_id;
            v_cn := v_cn || jsonb_build_array(jsonb_build_object('refundRequestId', v_id, 'refNo', v_ref,
              'amountPaise', v_src ->> 'amountPaise'));
          end if;
        end if;
      end loop;
    end if;
    v_candidates := jsonb_build_object(
      'advances', coalesce((
        select jsonb_agg(jsonb_build_object('receiptId', r.id, 'receiptNo', r.receipt_no, 'amountPaise', r.amount_paise::text,
                 'receivedOn', to_char(r.received_on, 'YYYY-MM-DD')) order by r.received_on, r.receipt_no)
        from public.customer_receipts r
        where r.deal_id = v_deal.id and r.status in ('verified', 'cleared')
          and not exists (select 1 from public.customer_documents c where c.receipt_id = r.id and c.kind = 'advance_invoice'
                          and c.status in ('draft', 'released'))), '[]'::jsonb),
      'invoice', v_invoice,
      'creditNotes', v_cn);
    -- B6 (20261221000750): the bill groups without a live Invoice (group mode only).
    if v_group_mode then
      v_candidates := v_candidates || jsonb_build_object('bills', authz.cdoc_bill_candidates(v_deal.id));
    end if;
  end if;

  select coalesce(jsonb_agg(authz.cdoc_doc_json(c, v_viewer, v_enabled, v_verified)
           -- Accounts phase 3 (20261205000210): automatic fields.
           || jsonb_build_object('autoRule', c.auto_rule, 'autoState', c.auto_state, 'holdReasons', to_jsonb(c.hold_reasons),
                'releasedByCrm', c.release_rule is not null)
           -- B6 (20261221000750): bill group fields; cost for Accounts and the branch Manager only.
           || case when c.bill_group_id is null then '{}'::jsonb else
                jsonb_build_object('billGroupId', c.bill_group_id, 'svcCode', c.svc_code)
                || case when v_viewer in ('accounts', 'manager') and c.kind = 'invoice' then
                     coalesce((select jsonb_build_object('costState', x ->> 'costState', 'costPaise', x ->> 'costPaise',
                                 'differencePaise', x ->> 'differencePaise', 'costChanged', coalesce((x ->> 'costChanged')::boolean, false),
                                 'costCheckedAt', x -> 'costCheckedAt')
                               from (select authz.cdoc_bill_cost_view(c.id) as x) cv where cv.x is not null), '{}'::jsonb)
                   else '{}'::jsonb end
                || jsonb_build_object('can', (authz.cdoc_doc_json(c, v_viewer, v_enabled, v_verified) -> 'can')
                                             || jsonb_build_object('linkTally', false)) end
           order by coalesce(c.released_at, c.created_at) desc, c.id desc), '[]'::jsonb)
    into v_docs
  from public.customer_documents c
  where c.deal_id = v_deal.id
    and (v_viewer = 'accounts' or c.status in ('released', 'replaced', 'cancelled'));

  return jsonb_build_object(
    'dealId', v_deal.id,
    'viewer', v_viewer,
    'enabled', v_enabled,
    -- Accounts phase 3 (20261205000210): the automatic bill switches (release has effect only with drafts on).
    'autoBills', jsonb_build_object('drafts', authz.cdoc_auto_on(v_deal.legal_entity_id),
                                    'release', authz.cdoc_auto_release_on(v_deal.legal_entity_id)),
    'billing', jsonb_build_object('verified', v_verified, 'missing', v_billing.deal_id is null),
    'candidates', v_candidates,
    'documents', v_docs);
end;
$$;

comment on function public.deal_bill_summary(uuid) is
  'Billing (issues batch 6, 20261221000750): the Deal bill summary (bills, billed total, money received, balance, payment plan, Deal completed); Accounts, branch Manager, Sales owner. Never Purchase, Flight or Visa.';
comment on function public.bills_by_deal(jsonb, text, integer) is
  'Billing (issues batch 6, 20261221000750): the Bills screen, one group per Deal (filters show, q, branchId, ready); Accounts and branch Manager only.';

revoke all on function authz.bill_row_json(public.customer_documents, text) from public, anon, authenticated, service_role;
revoke all on function public.deal_bill_summary(uuid), public.bills_by_deal(jsonb, text, integer)
  from public, anon, authenticated, service_role;
grant execute on function public.deal_bill_summary(uuid), public.bills_by_deal(jsonb, text, integer) to authenticated;

commit;
