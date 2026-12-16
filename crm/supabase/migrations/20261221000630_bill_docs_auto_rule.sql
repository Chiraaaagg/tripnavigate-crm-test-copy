-- TripNavigate CRM - issues batch 6 (bills, implementer B), 7 of 17: the
-- automatic rule walks the bill groups; group bills wait for "Completed".
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md sections 7 (rows "…0600 to …0660") and 7.2
-- (D9, D10; frozen 16 December 2026). Ported from branch claude/billing
-- (bc7c8445) file 20261215000330_bill_docs_auto_rule.sql (billing build plan
-- sections 1.7 items 3 and 4, and 4, revised by bl-brief.md change 3: the
-- bill is drafted when Accounts clicks "Approve package", the same
-- accounts_booking_reviews.last_approved_at event and trigger
-- authz.cdoc_auto_on_review, unchanged; billing build contract sections 2
-- (D4, D5, D8, D9) and 2.1, 3 December 2026). File numbers in comments and
-- marks renumbered. Branch lines changed against main carry "Billing (<new
-- number>)"; lines changed by this port carry "B6 (20261221000630)".
--
-- New:
--   authz.cdoc_auto_try_group_draft(p_deal, p_group, p_rule) boolean - one
--     automatic group draft, false when not ready or already covered.
-- Replaced (newest bodies, re-checked by sorted search on 17 December 2026):
--   authz.cdoc_auto_codes (from 20261205000210_auto_bills.sql:335): a group
--     bill is checked against its group build (holds service_price_missing,
--     flight_cost_split_needed; grouping_changed when the group has no live
--     service left), duplicate cover per group, the next group number for
--     number_conflict.
--   authz.cdoc_auto_run_inner (from
--     20261206000210_conflict_code_handlers_final.sql:40): in group mode step
--     1b walks the groups of the approved version - one draft per group, a
--     replacement only when the group's total or its services changed; a
--     discarded or cancelled bill with the same version and total is not made
--     again. The approved version's grouping is frozen first
--     (authz.bill_groups_freeze). With a non-empty pilot list a Deal outside
--     group mode returns {status: 'not_pilot'} before any draft. Outside
--     group mode with an empty list step 1b is exactly as before. Steps 2-4
--     rebuild through authz.cdoc_doc_build; a release refusal not_ready maps
--     to the hold code of its hint.
--
-- Changes against BL 0330 (issues batch 6):
--   * D9: when the approved version is priced as one package and its
--     services fall into two or more bill groups (authz.bill_price_state(
--     version, true) = 'not_priced_per_service'), step 1b makes no group
--     draft and no replacement, so nothing is held. An automatic group draft
--     made earlier (one group then, several now after a change) whose build
--     now answers servicePrice is held grouping_changed (its services
--     changed) in authz.cdoc_auto_codes, like a group with no live service.
--   * D10: step 4 releases an Invoice of a bill group only when
--     authz.deal_completed(deal) (20261221000670; plpgsql, resolved when the
--     function runs). Until then the ready draft stays auto_state 'ready'
--     and counts as ready; the reads say waitingFor 'completed'
--     (20261221000750). Advance Invoices, Credit Notes and Deal-level
--     documents are unchanged. Manual release is unchanged.
--   * D8: the release refusal hint pricesAddUp no longer maps to a hold code
--     (the code prices_do_not_add_up is gone).
-- Frozen signature authz.cdoc_auto_run(uuid, text) is not touched.
--
-- Not behind a switch of its own: the automatic rule runs only while
-- documents and automatic bills are On (authz.cdoc_auto_on); the group paths
-- only for a Deal in group mode (empty pilot list by default).
--
-- Refusal tokens: none (the automatic rule never raises to its caller).
-- Audit: accounts.customer_document.auto_drafted (billGroupId added),
-- .refreshed, .held, .auto_released as before (system rows, ids and codes,
-- never an amount).
-- Rollback (forward-only): a NEW migration restoring the two cited bodies.
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- authz.cdoc_auto_codes: from 20261205000210_auto_bills.sql:335 (same signature).
create or replace function authz.cdoc_auto_codes(p_doc public.customer_documents, p_build jsonb) returns text[]
language plpgsql stable security definer set search_path = '' as $$
declare
  v text[] := array[]::text[];
  v_rec public.customer_receipts%rowtype;
  v_source bigint;
  v_cn jsonb;
  v_issue boolean := p_build ->> 'issue' is not null;
  v_approved_no integer;
  v_prefix text;
  -- Billing (20261221000630): a group bill whose group has no live service left.
  -- B6 (20261221000630): or its booking is now priced as one package over several groups (D9).
  v_group_gone boolean := p_doc.bill_group_id is not null and p_build ->> 'issue' is not null
    and p_build ->> 'hint' in ('billGroup', 'servicePrice');
begin
  if coalesce(p_doc.content -> 'company' ->> 'gstin', '[') like '[%' then
    v := v || 'company_identity_missing'::text;
  end if;
  if not exists (select 1 from public.customer_billing_profiles b where b.deal_id = p_doc.deal_id and b.status = 'verified') then
    v := v || 'billing_not_verified'::text;
  end if;
  -- The amount equals its source: the verified receipt, the approved basis, the credit-note source.
  if p_doc.kind = 'advance_invoice' then
    select * into v_rec from public.customer_receipts r where r.id = p_doc.receipt_id;
    v_source := v_rec.amount_paise;
  elsif p_doc.kind = 'invoice' then
    v_source := case when not v_issue then (p_build ->> 'totalPaise')::bigint end;
  else
    v_cn := authz.cdoc_credit_note_source(p_doc.refund_request_id);
    v_source := case when coalesce(v_cn ->> 'amountPaise', '') ~ '^[0-9]{1,18}$' then (v_cn ->> 'amountPaise')::bigint end;
  end if;
  if not v_group_gone and (v_source is distinct from p_doc.total_paise
     or (not v_issue and authz.cdoc_build_hash(p_build) is distinct from p_doc.source_hash)
     or (v_issue and p_doc.kind <> 'advance_invoice')) then
    v := v || 'amount_mismatch'::text;
  end if;
  if p_doc.total_paise <= 0 then
    v := v || 'amount_zero'::text;
  end if;
  select max(bv.version_no) into v_approved_no
  from public.booking_versions bv join public.accounts_booking_reviews rv on rv.booking_version_id = bv.id
  where bv.deal_id = p_doc.deal_id and bv.status in ('confirmed', 'superseded') and rv.last_approved_at is not null;
  if v_approved_no is not null and exists (select 1 from public.booking_versions bv
       where bv.deal_id = p_doc.deal_id and bv.status = 'confirmed' and bv.version_no > v_approved_no) then
    v := v || 'newer_version_waiting'::text;
  end if;
  if p_doc.kind = 'advance_invoice' and (v_rec.id is null or v_rec.status not in ('verified', 'cleared')) then
    v := v || 'receipt_not_money'::text;
  end if;
  if exists (select 1 from public.deal_cancellations x
             where x.deal_id = p_doc.deal_id and x.status in ('open', 'charges_entered', 'sent_to_manager')) then
    v := v || 'cancellation_open'::text;
  end if;
  if coalesce(authz.deal_change_open(p_doc.deal_id), false) then
    v := v || 'change_open'::text;
  end if;
  if p_doc.kind = 'invoice' and exists (select 1 from public.customer_refund_requests q
       where q.deal_id = p_doc.deal_id and q.status in ('requested', 'returned')) then
    v := v || 'refund_open'::text;
  end if;
  -- No other live document covers the same receipt, basis or refund (a replacement covers what it replaces).
  if exists (select 1 from public.customer_documents c
             where c.deal_id = p_doc.deal_id and c.kind = p_doc.kind and c.id <> p_doc.id
               and c.id is distinct from p_doc.replaces_document_id and c.status in ('draft', 'released')
               and case p_doc.kind
                     when 'advance_invoice' then c.receipt_id = p_doc.receipt_id
                     when 'credit_note' then c.refund_request_id = p_doc.refund_request_id
                     -- Billing (20261221000630): an Invoice covers its bill group (Deal-level: the Deal).
                     else case when p_doc.bill_group_id is null then c.bill_group_id is null
                               else c.bill_group_id = p_doc.bill_group_id end end) then
    v := v || 'duplicate_cover'::text;
  end if;
  v_prefix := authz.cdoc_number_prefix(p_doc.deal_id);
  if p_doc.bill_group_id is null then
    if authz.cdoc_prefix_other_deal(p_doc.deal_id, p_doc.legal_entity_id, v_prefix) is not null
       or exists (select 1 from public.customer_documents x join public.customer_document_counters k
                    on k.deal_id = p_doc.deal_id and k.kind = p_doc.kind
                  where x.legal_entity_id = p_doc.legal_entity_id and x.deal_id <> p_doc.deal_id
                    and x.number = v_prefix || '-' || authz.cdoc_code(p_doc.kind) || '-' || (k.last_no + 1)::text) then
      v := v || 'number_conflict'::text;
    end if;
  -- Billing (20261221000630): the next number of the group counter.
  elsif authz.cdoc_prefix_other_deal(p_doc.deal_id, p_doc.legal_entity_id, v_prefix) is not null
     or exists (select 1 from public.customer_documents x
                where x.legal_entity_id = p_doc.legal_entity_id and x.deal_id <> p_doc.deal_id
                  and x.number = v_prefix || '-' || p_doc.svc_code || '-' || authz.cdoc_code(p_doc.kind) || '-'
                    || (coalesce((select k.last_no from public.customer_document_group_counters k
                                  where k.deal_id = p_doc.deal_id and k.svc_code = p_doc.svc_code and k.kind = p_doc.kind), 0) + 1)::text) then
    v := v || 'number_conflict'::text;
  end if;
  -- Billing (20261221000630): the bill group holds (plan 1.7 item 4; contract
  -- 2.1: flight_cost_split_needed comes from the group build like the others).
  if v_group_gone then
    v := v || 'grouping_changed'::text;
  elsif p_doc.bill_group_id is not null and not v_issue then
    v := v || array(select jsonb_array_elements_text(coalesce(p_build -> 'holds', '[]'::jsonb)));
  end if;
  return v;
end;
$$;

-- One automatic group draft (first draft of a group), or false when the
-- source is not ready or already covered (55000 refusals of the draft).
create function authz.cdoc_auto_try_group_draft(p_deal public.deals, p_group uuid, p_rule text) returns boolean
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_doc public.customer_documents%rowtype;
begin
  begin
    v_doc := authz.cdoc_new_group_draft(p_deal, p_group, null, null, gen_random_uuid(), p_rule);
  exception when sqlstate '55000' then
    return false;
  end;
  perform authz.write_system_audit('accounts.customer_document.auto_drafted', v_doc.legal_entity_id, v_doc.branch_id,
    'customer_document', v_doc.id, p_rule,
    jsonb_build_object('documentId', v_doc.id, 'kind', v_doc.kind, 'dealId', v_doc.deal_id,
      'replacesDocumentId', v_doc.replaces_document_id, 'billGroupId', v_doc.bill_group_id, 'rowVersion', v_doc.row_version));
  return true;
end;
$$;

-- authz.cdoc_auto_run_inner: from 20261206000210_conflict_code_handlers_final.sql:40 (same signature).
create or replace function authz.cdoc_auto_run_inner(p_deal uuid, p_rule text) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_id uuid;
  v_doc public.customer_documents%rowtype;
  v_inv public.customer_documents%rowtype;
  v_exp record;
  v_build jsonb;
  v_codes text[];
  v_state text;
  v_release boolean;
  v_core jsonb;
  v_code text;
  v_budget integer;
  v_since timestamptz;
  v_approved_at timestamptz;
  n_drafted integer := 0;
  n_refreshed integer := 0;
  n_held integer := 0;
  n_ready integer := 0;
  n_released integer := 0;
  -- Billing (20261221000630)
  v_grp record;
  v_hint text;
  v_per_service boolean;  -- B6 (20261221000630)
begin
  -- Lock order 17.1: the finance head of the Deal first.
  v_deal := authz.finance_lock_deal(p_deal);
  if v_deal.id is null then
    return jsonb_build_object('status', 'not_found');
  end if;
  -- Billing (20261221000630, contract D9 c): while a pilot list exists, only
  -- Deals in group mode are billed at all.
  if not authz.cdoc_group_mode(p_deal)
     and cardinality(authz.bill_pilot_branch_ids(v_deal.legal_entity_id)) > 0 then
    delete from public.cdoc_auto_pending p where p.deal_id = p_deal;
    return jsonb_build_object('status', 'not_pilot');
  end if;

  -- Accounts phase 3 (20261205000270, Addendum O3): only sources from switch-on.
  -- Null = drafts never ran: nothing is drafted (existing drafts are still checked).
  select s.auto_bills_since into v_since from public.accounts_settings s where s.legal_entity_id = v_deal.legal_entity_id;

  -- 1a. adv_on_receipt: verified money without any Advance Invoice (a cancelled or discarded one counts: never made again).
  for v_id in
    select r.id from public.customer_receipts r
    where r.deal_id = p_deal and r.status in ('verified', 'cleared')
      and v_since is not null
      and (case when r.status = 'cleared' then r.cleared_at else r.verified_at end) >= v_since
      and not exists (select 1 from public.customer_documents c where c.receipt_id = r.id and c.kind = 'advance_invoice')
    order by r.received_on, r.receipt_no
  loop
    if authz.cdoc_auto_try_draft(v_deal, 'advance_invoice', v_id, null, null, null, 'adv_on_receipt') then
      n_drafted := n_drafted + 1;
    end if;
  end loop;

  -- 1b. inv_on_approval / inv_replace_on_change (LD13).
  select * into v_exp from authz.cdoc_invoice_expected(p_deal) x limit 1;
  -- The Invoice source time: the latest Accounts approval, or an approved / paid cancellation settlement.
  select greatest(
      (select max(rv.last_approved_at) from public.accounts_booking_reviews rv where rv.deal_id = p_deal),
      (select max(q.decided_at) from public.customer_refund_requests q
       where q.deal_id = p_deal and q.kind = 'cancellation' and q.status in ('approved', 'paid')))
    into v_approved_at;
  if authz.cdoc_group_mode(p_deal) then
    -- Billing (20261221000630, plan 1.7 item 3): one bill per group of the approved version.
    if v_exp.total is not null and v_exp.version_id is not null and v_since is not null and v_approved_at >= v_since
       and authz.cdoc_settlement_charge(p_deal) is null then
      -- Contract D4 / D5: freeze the approved version's grouping (20261221000510);
      -- the finance head is already held.
      perform authz.bill_groups_freeze(v_exp.version_id);
      -- B6 (20261221000630, D9): a booking priced as one package over two or
      -- more bill groups gets no group bill: no draft, no replacement, no hold.
      v_per_service := authz.bill_price_state(v_exp.version_id, true) is distinct from 'not_priced_per_service';
      for v_grp in
        select t.group_id, t.total_paise from authz.cdoc_group_totals(p_deal, v_exp.version_id) t
        where v_per_service  -- B6 (20261221000630)
      loop
        select * into v_inv from public.customer_documents c
        where c.bill_group_id = v_grp.group_id and c.kind = 'invoice' and c.status in ('draft', 'released')
        order by (c.status = 'draft') desc, c.released_at desc nulls last, c.id desc limit 1;
        if v_inv.id is null then
          if not exists (select 1 from public.customer_documents c
                         where c.bill_group_id = v_grp.group_id and c.kind = 'invoice' and c.status in ('discarded', 'cancelled')
                           and c.basis_version_id is not distinct from v_exp.version_id and c.total_paise = v_grp.total_paise) then
            if authz.cdoc_auto_try_group_draft(v_deal, v_grp.group_id, 'inv_on_approval') then
              n_drafted := n_drafted + 1;
            end if;
          end if;
        elsif v_inv.status = 'released'
              and (v_inv.total_paise is distinct from v_grp.total_paise
                   or not authz.cdoc_group_members_same(v_grp.group_id, v_inv.basis_version_id, v_exp.version_id))
              and not exists (select 1 from public.customer_documents c
                              where c.replaces_document_id = v_inv.id
                                and (c.status in ('draft', 'released')
                                     or (c.basis_version_id is not distinct from v_exp.version_id and c.total_paise = v_grp.total_paise))) then
          -- authz.cdoc_new_draft hands a group replacement to authz.cdoc_new_group_draft.
          if authz.cdoc_auto_try_draft(v_deal, 'invoice', null, null, v_inv.id, 'Booking changed', 'inv_replace_on_change') then
            n_drafted := n_drafted + 1;
          end if;
        end if;
      end loop;
    end if;
  elsif v_exp.total is not null and v_since is not null and v_approved_at >= v_since then
    select * into v_inv from public.customer_documents c
    where c.deal_id = p_deal and c.kind = 'invoice' and c.status in ('draft', 'released')
    order by (c.status = 'draft') desc, c.released_at desc nulls last, c.id desc limit 1;
    if v_inv.id is null then
      if not exists (select 1 from public.customer_documents c
                     where c.deal_id = p_deal and c.kind = 'invoice' and c.status in ('discarded', 'cancelled')
                       and c.basis_version_id is not distinct from v_exp.version_id and c.total_paise = v_exp.total) then
        if authz.cdoc_auto_try_draft(v_deal, 'invoice', null, null, null, null, 'inv_on_approval') then
          n_drafted := n_drafted + 1;
        end if;
      end if;
    elsif v_inv.status = 'released'
          and authz.cdoc_settlement_charge(p_deal) is null
          and (v_inv.basis_version_id is distinct from v_exp.version_id or v_inv.total_paise is distinct from v_exp.total)
          and not exists (select 1 from public.customer_documents c
                          where c.replaces_document_id = v_inv.id
                            and (c.status in ('draft', 'released')
                                 or (c.basis_version_id is not distinct from v_exp.version_id and c.total_paise = v_exp.total))) then
      if authz.cdoc_auto_try_draft(v_deal, 'invoice', null, null, v_inv.id, 'Booking changed', 'inv_replace_on_change') then
        n_drafted := n_drafted + 1;
      end if;
    end if;
  end if;

  -- 1c. cn_on_refund (LD12): payout paid, or keep-as-credit / charge-only approved.
  for v_id in
    select q.id from public.customer_refund_requests q
    where q.deal_id = p_deal
      and ((q.status = 'paid' and q.outcome = 'payout') or (q.status = 'approved' and q.outcome in ('keep_credit', 'charge_only')))
      and v_since is not null
      and (case when q.status = 'paid' then q.paid_at else q.decided_at end) >= v_since
      and not exists (select 1 from public.customer_documents c where c.refund_request_id = q.id and c.kind = 'credit_note')
    order by q.requested_at, q.id
  loop
    if authz.cdoc_credit_note_source(v_id) is not null
       and authz.cdoc_auto_try_draft(v_deal, 'credit_note', null, v_id, null, null, 'cn_on_refund') then
      n_drafted := n_drafted + 1;
    end if;
  end loop;

  -- 2-4. Refresh, check and release every automatic draft of the Deal.
  v_release := authz.cdoc_auto_release_on(v_deal.legal_entity_id);
  for v_id in
    select c.id from public.customer_documents c
    where c.deal_id = p_deal and c.status = 'draft' and c.auto_rule is not null
    order by c.created_at, c.id
  loop
    select * into v_doc from public.customer_documents c where c.id = v_id for update;
    if v_doc.status <> 'draft' then
      continue;
    end if;
    v_build := authz.cdoc_doc_build(v_doc, v_doc.tally_invoice_id);  -- Billing (20261221000630)
    -- 2. Refresh a stale draft when its source still builds and credits the same document.
    if v_build ->> 'issue' is null
       and nullif(v_build ->> 'creditsDocumentId', '')::uuid is not distinct from v_doc.credits_document_id
       and authz.cdoc_build_hash(v_build) is distinct from v_doc.source_hash then
      update public.customer_documents c
      set content = v_build -> 'content', content_sha256 = authz.finance_payload_hash(v_build -> 'content'),
          source_hash = authz.cdoc_build_hash(v_build), total_paise = (v_build ->> 'totalPaise')::bigint,
          warnings = array(select jsonb_array_elements_text(v_build -> 'warnings')),
          basis_version_id = nullif(v_build ->> 'basisVersionId', '')::uuid,
          -- Billing (20261221000630): a group draft carries the cost as it is now.
          cost_state = case when c.bill_group_id is not null then v_build ->> 'costState' else c.cost_state end,
          cost_paise = case when c.bill_group_id is not null then nullif(v_build ->> 'costPaise', '')::bigint else c.cost_paise end,
          refreshed_at = now(), row_version = c.row_version + 1, updated_at = now()
      where c.id = v_doc.id returning * into v_doc;
      n_refreshed := n_refreshed + 1;
      perform authz.write_system_audit('accounts.customer_document.refreshed', v_doc.legal_entity_id, v_doc.branch_id,
        'customer_document', v_doc.id, p_rule,
        jsonb_build_object('documentId', v_doc.id, 'kind', v_doc.kind, 'rowVersion', v_doc.row_version));
    end if;
    -- 3. The checks.
    v_codes := authz.cdoc_auto_codes(v_doc, v_build);
    v_state := case when cardinality(v_codes) = 0 then 'ready' else 'held' end;
    if v_doc.auto_state is distinct from v_state or v_doc.hold_reasons is distinct from v_codes
       or v_doc.evaluated_at is null or v_doc.evaluated_at < now() - interval '5 minutes' then
      update public.customer_documents c
      set auto_state = v_state, hold_reasons = v_codes, evaluated_at = now(), row_version = c.row_version + 1, updated_at = now()
      where c.id = v_doc.id;
      if v_state = 'held' and (v_doc.auto_state is distinct from 'held' or v_doc.hold_reasons is distinct from v_codes) then
        perform authz.write_system_audit('accounts.customer_document.held', v_doc.legal_entity_id, v_doc.branch_id,
          'customer_document', v_doc.id, p_rule, jsonb_build_object('documentId', v_doc.id, 'codes', to_jsonb(v_codes)));
      end if;
    end if;
    if v_state = 'held' then
      n_held := n_held + 1;
      continue;
    end if;
    if not v_release then
      n_ready := n_ready + 1;
      continue;
    end if;
    -- Accounts phase 3 (20261205000260): the sweep's per-tick release budget
    -- (unset for event runs). Over budget, the draft stays ready for the next tick.
    v_budget := nullif(current_setting('tripnavigate.auto_release_budget', true), '')::integer;
    if v_budget is not null and v_budget <= 0 then
      n_ready := n_ready + 1;
      continue;
    end if;
    -- B6 (20261221000630, D10): an Invoice of a bill group is released
    -- automatically only once the Deal is completed; until then it stays ready.
    if v_doc.kind = 'invoice' and v_doc.bill_group_id is not null and not coalesce(authz.deal_completed(p_deal), false) then
      n_ready := n_ready + 1;
      continue;
    end if;
    -- 4. Automatic release: exactly the manual path (cdoc_release_core).
    begin
      v_core := authz.cdoc_release_core(v_doc.id, null, 'auto_release', gen_random_uuid());
      perform authz.write_system_audit('accounts.customer_document.auto_released', v_doc.legal_entity_id, v_doc.branch_id,
        'customer_document', v_doc.id, 'auto_release',
        jsonb_build_object('documentId', v_doc.id, 'kind', v_doc.kind, 'seq', (v_core ->> 'seq')::integer,
          'replacesDocumentId', v_doc.replaces_document_id, 'renderJobId', v_core ->> 'renderJobId'));
      n_released := n_released + 1;
      if v_budget is not null then
        perform set_config('tripnavigate.auto_release_budget', (v_budget - 1)::text, true);
      end if;
    exception when sqlstate '55000' or sqlstate 'PT409' or sqlstate '23505' then
      get stacked diagnostics v_hint = pg_exception_hint;  -- Billing (20261221000630)
      -- A release refusal the checks did not foresee: held with the nearest code.
      v_code := case sqlerrm
        when 'billing_not_verified' then 'billing_not_verified'
        when 'receipt_not_verified' then 'receipt_not_money'
        when 'company_identity_missing' then 'company_identity_missing'
        when 'number_conflict' then 'number_conflict'
        -- Billing (20261221000630): the group holds and the Deal total guard.
        when 'not_ready' then case v_hint
          when 'servicePrice' then 'service_price_missing'  -- B6 (20261221000630): no pricesAddUp (D8)
          when 'billGroup' then 'grouping_changed'
          when 'flightSplit' then 'flight_cost_split_needed'
          else 'amount_mismatch' end
        else 'amount_mismatch' end;
      update public.customer_documents c
      set auto_state = 'held', hold_reasons = array[v_code], evaluated_at = now(), row_version = c.row_version + 1, updated_at = now()
      where c.id = v_doc.id;
      perform authz.write_system_audit('accounts.customer_document.held', v_doc.legal_entity_id, v_doc.branch_id,
        'customer_document', v_doc.id, p_rule, jsonb_build_object('documentId', v_doc.id, 'codes', jsonb_build_array(v_code)));
      n_held := n_held + 1;
    end;
  end loop;

  delete from public.cdoc_auto_pending p where p.deal_id = p_deal;
  return jsonb_build_object('status', 'ok', 'drafted', n_drafted, 'refreshed', n_refreshed, 'held', n_held, 'ready', n_ready,
    'released', n_released);
end;
$$;

revoke all on function authz.cdoc_auto_try_group_draft(public.deals, uuid, text) from public, anon, authenticated, service_role;

commit;
