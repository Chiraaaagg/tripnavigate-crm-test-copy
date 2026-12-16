-- TripNavigate CRM - issues batch 6 (bills, implementer B), 6 of 17: bills
-- per group, commands.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (rows "…0600 to …0660"; frozen 16
-- December 2026). Ported unchanged (except the comments) from branch
-- claude/billing (bc7c8445) file 20261215000320_bill_docs_commands.sql
-- (billing build plan sections 1.3, 1.4, 1.7, 4, revised by bl-brief.md
-- changes 3 to 6; billing build contract sections 1.3, 2 (D3, D4, D5, D9) and
-- 4 "Agent B", 3 December 2026). File numbers in comments and marks
-- renumbered (BL 02xx -> 05xx, 03xx -> 06xx). The not_ready hint pricesAddUp
-- of the branch is gone with its hold code (contract D8); D9 (servicePrice
-- for a booking priced as one package with several bill groups) comes from
-- authz.cdoc_build_group (20261221000610) through authz.cdoc_raise_issue.
--
-- Every replaced body was re-checked against the newest definition on main
-- (sorted search of all migrations on 17 December 2026; no migration dated
-- 20261216 to 20261219 touches these functions): the branch bodies differ
-- from main only in the lines marked "Billing (<number>)".
--
-- Not behind a switch of its own: the group paths run only for a Deal in
-- group mode (bill pilot list, empty by default). Outside group mode, with
-- an empty pilot list, every command behaves exactly as before.
--
-- Lock order (contract D5): authz.finance_lock_deal first, then the booking
-- version row and the Deal's bill grouping lock (authz.bill_groups_freeze,
-- 20261221000510), then the document rows FOR UPDATE, then the counters.
--
-- New:
--   authz.cdoc_new_group_draft(p_deal, p_group, p_replaces, p_replace_reason,
--     p_request, p_auto_rule) - a group Invoice draft (first or replacement).
--     First freezes the bill grouping of the approved version
--     (authz.bill_groups_freeze, contract D4), so a Deal whose groups were
--     never synced (no price saved, no automatic run) still gets its groups.
--     A person's draft is refused while the group is held (not_ready, hint
--     servicePrice | flightSplit); an automatic draft is made
--     and then held. A group bill carries no Tally link (contract D3).
--   public.customer_document_mark_cost_checked(p_document_id,
--     p_expected_row_version, p_request_id) - "Mark cost as checked"
--     (bl-brief change 5): Accounts of the entity; records the desks' cost as
--     it is now on the bill (cost columns only, never the total), one
--     customer_document_cost_checks row and the audit row
--     accounts.customer_document.cost_checked. Refusals: not_authorized,
--     not_found, invalid_input, documents_off, wrong_state (hint cost for a
--     package bill), version_changed (PT409).
-- Replaced (newest bodies; changed lines marked "Billing (20261221000620)"):
--   authz.cdoc_new_draft (20261205000210_auto_bills.sql:112): a replacement
--     of a group bill goes to authz.cdoc_new_group_draft; with a non-empty
--     pilot list a Deal outside group mode gets no new document of any kind
--     (not_ready, hint pilotBranch; contract D9 c); in group mode the first
--     Deal-level Invoice is refused not_ready (hint billGroup); the
--     Deal-level "one Invoice" checks count Deal-level Invoices only.
--   public.customer_document_draft_create (20261204000210_customer_documents_commands.sql:467):
--     source {billGroupId} for an Invoice.
--   public.customer_document_refresh (20261204000240_customer_documents_review_fixes.sql:128)
--   public.customer_document_link_tally (20261204000240_customer_documents_review_fixes.sql:279):
--     rebuild through authz.cdoc_doc_build; a group draft also refreshes its
--     cost. link_tally refuses a group bill (wrong_state, hint billGroup;
--     contract D3: official numbers live in customer_document_official_refs).
--   authz.cdoc_release_core (20261206000200_conflict_code_all.sql:501): for a
--     group bill - holds refuse not_ready (servicePrice | billGroup |
--     flightSplit); released group Invoices less group credit notes never
--     exceed the Deal total (not_ready, hint dealTotal); number
--     <prefix>-<SVC>-<CODE>-<n> from customer_document_group_counters (the
--     prefix is still fixed on customer_document_counters); the replaced bill
--     leaves 'released' before the replacement takes it (one released Invoice
--     per group); render template cdoc-2.
--   public.customer_document_render_retry (20261204000220_customer_documents_render.sql:207):
--     template cdoc-2 for a group bill.
--
-- Refusal tokens: unchanged, plus not_ready hints billGroup, servicePrice,
-- dealTotal, pilotBranch, flightSplit, wrong_state hint billGroup
-- (link_tally) and the source key billGroupId (invalid_input hint source /
-- billGroupId). Audit: accounts.customer_document.drafted carries
-- billGroupId; accounts.customer_document.cost_checked (ids and state only).
--
-- Rollback (forward-only): a NEW migration restoring the cited bodies and
-- revoking customer_document_mark_cost_checked.
--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Drafts
-- ===========================================================================

-- A group Invoice draft (first, or a replacement of a released group Invoice).
-- Caller holds the finance head lock of the Deal.
create function authz.cdoc_new_group_draft(p_deal public.deals, p_group uuid, p_replaces uuid, p_replace_reason text, p_request uuid,
  p_auto_rule text default null)
returns public.customer_documents
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_group public.deal_bill_groups%rowtype;
  v_old public.customer_documents%rowtype;
  v_tally uuid;  -- always null: a group bill has no Tally link (contract D3)
  v_build jsonb;
  v_doc public.customer_documents%rowtype;
  v_version uuid;
begin
  if p_auto_rule is not null and not authz.system_rule_ok(p_auto_rule) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'rule';
  end if;
  -- Contract D4 / D5: freeze the approved version's grouping before the group
  -- is read (the caller already holds the Deal's finance head).
  select b.version_id into v_version from authz.dues_basis(p_deal.id) b where b.basis = 'approved' limit 1;
  if v_version is not null then
    perform authz.bill_groups_freeze(v_version);
  end if;
  select * into v_group from public.deal_bill_groups g where g.id = p_group;
  if v_group.id is null or v_group.deal_id <> p_deal.id then
    raise exception 'invalid_input' using errcode = '22023', hint = 'billGroupId';
  end if;
  if p_replaces is not null then
    select * into v_old from public.customer_documents c where c.id = p_replaces for update;
    if v_old.id is null or v_old.deal_id <> p_deal.id or v_old.bill_group_id is distinct from p_group then
      raise exception 'invalid_input' using errcode = '22023', hint = 'replacesDocumentId';
    end if;
    if v_old.kind <> 'invoice' or v_old.status <> 'released' then
      raise exception 'wrong_state' using errcode = '55000', hint = 'replacesDocumentId';
    end if;
    if exists (select 1 from public.customer_documents c where c.replaces_document_id = v_old.id and c.status in ('draft', 'released')) then
      raise exception 'already_recorded' using errcode = '55000';
    end if;
  end if;
  -- One draft per group; a first draft only while the group has no released Invoice.
  if exists (select 1 from public.customer_documents c
             where c.bill_group_id = p_group and c.kind = 'invoice' and c.status = 'draft')
     or (p_replaces is null and exists (select 1 from public.customer_documents c
                                       where c.bill_group_id = p_group and c.kind = 'invoice' and c.status = 'released')) then
    raise exception 'already_recorded' using errcode = '55000';
  end if;
  v_build := authz.cdoc_build_group(p_group, 'invoice', p_replaces, v_tally);
  perform authz.cdoc_raise_issue(v_build);
  if p_auto_rule is null and jsonb_array_length(coalesce(v_build -> 'holds', '[]'::jsonb)) > 0 then
    raise exception 'not_ready' using errcode = '55000', hint = authz.cdoc_hold_hint(v_build -> 'holds' ->> 0);
  end if;
  begin
    insert into public.customer_documents (legal_entity_id, branch_id, deal_id, kind, basis_version_id, replaces_document_id,
      tally_invoice_id, content, content_sha256, source_hash, total_paise, warnings, created_by, request_id, replace_reason, auto_rule,
      bill_group_id, svc_code, cost_state, cost_paise)
    values (p_deal.legal_entity_id, p_deal.branch_id, p_deal.id, 'invoice', nullif(v_build ->> 'basisVersionId', '')::uuid, p_replaces,
      v_tally, v_build -> 'content', authz.finance_payload_hash(v_build -> 'content'), authz.cdoc_build_hash(v_build),
      (v_build ->> 'totalPaise')::bigint, array(select jsonb_array_elements_text(v_build -> 'warnings')),
      case when p_auto_rule is null then (select auth.uid()) end, p_request, p_replace_reason, p_auto_rule,
      p_group, v_group.svc_code, v_build ->> 'costState', nullif(v_build ->> 'costPaise', '')::bigint)
    returning * into v_doc;
  exception when unique_violation then
    raise exception 'already_recorded' using errcode = '55000';
  end;
  return v_doc;
end;
$$;

-- authz.cdoc_new_draft: from 20261205000210_auto_bills.sql:112 (same signature).
create or replace function authz.cdoc_new_draft(p_deal public.deals, p_kind text, p_receipt uuid, p_refund uuid, p_replaces uuid,
  p_replace_reason text, p_request uuid, p_auto_rule text default null)
returns public.customer_documents
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_old public.customer_documents%rowtype;
  v_receipt uuid := p_receipt;
  v_tally uuid;
  v_build jsonb;
  v_doc public.customer_documents%rowtype;
  v_group uuid;
begin
  -- Accounts phase 3 (20261205000210): a rule, when given, must be a valid rule name.
  if p_auto_rule is not null and not authz.system_rule_ok(p_auto_rule) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'rule';
  end if;
  -- Billing (20261221000620): a replacement of a group bill is a group draft.
  if p_replaces is not null then
    select c.bill_group_id into v_group from public.customer_documents c where c.id = p_replaces and c.deal_id = p_deal.id;
    if v_group is not null then
      return authz.cdoc_new_group_draft(p_deal, v_group, p_replaces, p_replace_reason, p_request, p_auto_rule);
    end if;
  end if;
  -- Billing (20261221000620, contract D9 c): while a pilot list exists, a Deal
  -- outside group mode gets no new document of any kind.
  if not authz.cdoc_group_mode(p_deal.id) then
    if cardinality(authz.bill_pilot_branch_ids(p_deal.legal_entity_id)) > 0 then
      raise exception 'not_ready' using errcode = '55000', hint = 'pilotBranch';
    end if;
  -- Billing (20261221000620): in group mode there is no new Deal-level Invoice (plan 1.7 item 2).
  elsif p_kind = 'invoice' and p_replaces is null then
    raise exception 'not_ready' using errcode = '55000', hint = 'billGroup';
  end if;
  if p_replaces is not null then
    select * into v_old from public.customer_documents c where c.id = p_replaces for update;
    if v_old.id is null or v_old.deal_id <> p_deal.id then
      raise exception 'invalid_input' using errcode = '22023', hint = 'replacesDocumentId';
    end if;
    if v_old.kind <> p_kind or v_old.kind not in ('advance_invoice', 'invoice') or v_old.status <> 'released' then
      raise exception 'wrong_state' using errcode = '55000', hint = 'replacesDocumentId';
    end if;
    if exists (select 1 from public.customer_documents c where c.replaces_document_id = v_old.id and c.status in ('draft', 'released')) then
      raise exception 'already_recorded' using errcode = '55000';
    end if;
    v_receipt := v_old.receipt_id;
    -- A replacement prints the linked Tally number (LD18) while that reference is active.
    select g.id into v_tally from public.deal_tally_invoices g where g.id = v_old.tally_invoice_id and g.status = 'active';
  end if;
  if p_kind = 'advance_invoice' then
    if v_receipt is null or not exists (select 1 from public.customer_receipts r where r.id = v_receipt and r.deal_id = p_deal.id) then
      raise exception 'invalid_input' using errcode = '22023', hint = 'receiptId';
    end if;
    if p_replaces is null and exists (select 1 from public.customer_documents c
               where c.receipt_id = v_receipt and c.kind = 'advance_invoice' and c.status in ('draft', 'released')) then
      raise exception 'already_recorded' using errcode = '55000';
    end if;
  elsif p_kind = 'invoice' then
    -- Billing (20261221000620): Deal-level Invoices only (bill_group_id is null).
    if exists (select 1 from public.customer_documents c
               where c.deal_id = p_deal.id and c.kind = 'invoice' and c.status = 'draft' and c.bill_group_id is null)
       or (p_replaces is null and exists (select 1 from public.customer_documents c
                                         where c.deal_id = p_deal.id and c.kind = 'invoice' and c.status = 'released'
                                           and c.bill_group_id is null)) then
      raise exception 'already_recorded' using errcode = '55000';
    end if;
  else
    if exists (select 1 from public.customer_documents c
               where c.refund_request_id = p_refund and c.kind = 'credit_note' and c.status in ('draft', 'released')) then
      raise exception 'already_recorded' using errcode = '55000';
    end if;
  end if;
  v_build := authz.cdoc_build(p_deal.id, p_kind, v_receipt, p_refund, p_replaces, v_tally);
  perform authz.cdoc_raise_issue(v_build);
  begin
    insert into public.customer_documents (legal_entity_id, branch_id, deal_id, kind, basis_version_id, receipt_id, refund_request_id,
      credits_document_id, replaces_document_id, tally_invoice_id, content, content_sha256, source_hash, total_paise, warnings,
      created_by, request_id, replace_reason, auto_rule)
    values (p_deal.legal_entity_id, p_deal.branch_id, p_deal.id, p_kind, nullif(v_build ->> 'basisVersionId', '')::uuid,
      case when p_kind = 'advance_invoice' then v_receipt end, case when p_kind = 'credit_note' then p_refund end,
      nullif(v_build ->> 'creditsDocumentId', '')::uuid, p_replaces, v_tally, v_build -> 'content',
      authz.finance_payload_hash(v_build -> 'content'), authz.cdoc_build_hash(v_build), (v_build ->> 'totalPaise')::bigint,
      array(select jsonb_array_elements_text(v_build -> 'warnings')),
      -- Accounts phase 3 (20261205000210): an automatic draft is made by the CRM, not by a person.
      case when p_auto_rule is null then (select auth.uid()) end, p_request, p_replace_reason, p_auto_rule)
    returning * into v_doc;
  exception when unique_violation then
    raise exception 'already_recorded' using errcode = '55000';
  end;
  return v_doc;
end;
$$;

-- public.customer_document_draft_create: from 20261204000210_customer_documents_commands.sql:467 (same signature).
create or replace function public.customer_document_draft_create(p_deal_id uuid, p_kind text, p_source jsonb, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_payload jsonb := jsonb_build_object('dealId', p_deal_id, 'kind', p_kind, 'source', p_source);
  v_result jsonb;
  v_src jsonb := coalesce(p_source, '{}'::jsonb);
  v_receipt uuid;
  v_refund uuid;
  v_replaces uuid;
  v_group uuid;
  v_doc public.customer_documents%rowtype;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform authz.finance_require_accounts(v_deal.legal_entity_id, v_deal.is_synthetic);
  perform authz.finance_lock_deal(v_deal.id);
  v_result := authz.finance_replay(v_deal.legal_entity_id, p_request_id, 'customer_document_draft_create', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v_deal.legal_entity_id);
  if p_kind is null or p_kind not in ('advance_invoice', 'invoice', 'credit_note') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'kind';
  end if;
  if jsonb_typeof(v_src) <> 'object' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'source';
  end if;
  begin
    v_receipt := authz.finance_uuid(authz.finance_field(v_src, 'receiptId'));
    v_refund := authz.finance_uuid(authz.finance_field(v_src, 'refundRequestId'));
    v_replaces := authz.finance_uuid(authz.finance_field(v_src, 'replacesDocumentId'));
    v_group := authz.finance_uuid(authz.finance_field(v_src, 'billGroupId'));  -- Billing (20261221000620)
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'source';
  end;
  if (p_kind = 'advance_invoice' and not ((v_src - 'receiptId') = '{}'::jsonb and v_receipt is not null)
                                 and not ((v_src - 'replacesDocumentId') = '{}'::jsonb and v_replaces is not null))
     or (p_kind = 'invoice' and not (v_src = '{}'::jsonb or ((v_src - 'replacesDocumentId') = '{}'::jsonb and v_replaces is not null)
                                     -- Billing (20261221000620): the Invoice of one bill group.
                                     or ((v_src - 'billGroupId') = '{}'::jsonb and v_group is not null)))
     or (p_kind = 'credit_note' and not ((v_src - 'refundRequestId') = '{}'::jsonb and v_refund is not null)) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'source';
  end if;
  if v_group is not null then
    v_doc := authz.cdoc_new_group_draft(v_deal, v_group, null, null, p_request_id);
  else
    v_doc := authz.cdoc_new_draft(v_deal, p_kind, v_receipt, v_refund, v_replaces, null, p_request_id);
  end if;
  perform authz.write_audit('accounts.customer_document.drafted', v_deal.legal_entity_id, v_deal.branch_id, 'customer_document', v_doc.id,
    null, jsonb_build_object('documentId', v_doc.id, 'kind', v_doc.kind, 'dealId', v_deal.id,
      'replacesDocumentId', v_doc.replaces_document_id, 'billGroupId', v_doc.bill_group_id, 'rowVersion', v_doc.row_version));
  v_result := authz.cdoc_result('created', v_doc) || jsonb_build_object('warnings', to_jsonb(v_doc.warnings));
  return authz.finance_remember(v_deal.legal_entity_id, p_request_id, 'customer_document_draft_create', v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 2. Refresh and Tally link
-- ===========================================================================

-- public.customer_document_refresh: from 20261204000240_customer_documents_review_fixes.sql:128 (same signature).
create or replace function public.customer_document_refresh(p_document_id uuid, p_expected_row_version integer, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_payload jsonb := jsonb_build_object('documentId', p_document_id, 'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
  v_build jsonb;
begin
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  v := authz.cdoc_lock(p_document_id);
  v_result := authz.finance_replay(v.legal_entity_id, p_request_id, 'customer_document_refresh', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v.legal_entity_id);
  if v.status <> 'draft' then
    raise exception 'wrong_state' using errcode = '55000';
  end if;
  perform authz.cdoc_check_version(v, p_expected_row_version);
  v_build := authz.cdoc_doc_build(v, v.tally_invoice_id);  -- Billing (20261221000620)
  perform authz.cdoc_raise_issue(v_build);
  perform authz.cdoc_require_same_credits(v, v_build);  -- Accounts phase 2 (20261204000240)
  update public.customer_documents c
  set content = v_build -> 'content', content_sha256 = authz.finance_payload_hash(v_build -> 'content'),
      source_hash = authz.cdoc_build_hash(v_build), total_paise = (v_build ->> 'totalPaise')::bigint,
      warnings = array(select jsonb_array_elements_text(v_build -> 'warnings')),
      basis_version_id = nullif(v_build ->> 'basisVersionId', '')::uuid,
      -- Billing (20261221000620): a group draft carries the cost as it is now.
      cost_state = case when c.bill_group_id is not null then v_build ->> 'costState' else c.cost_state end,
      cost_paise = case when c.bill_group_id is not null then nullif(v_build ->> 'costPaise', '')::bigint else c.cost_paise end,
      -- Accounts phase 2 (20261204000240, L7 review 6): credits_document_id is never rewritten.
      refreshed_at = now(), row_version = c.row_version + 1, updated_at = now()
  where c.id = v.id returning * into v;
  perform authz.write_audit('accounts.customer_document.refreshed', v.legal_entity_id, v.branch_id, 'customer_document', v.id, null,
    jsonb_build_object('documentId', v.id, 'kind', v.kind, 'rowVersion', v.row_version));
  v_result := authz.cdoc_result('updated', v) || jsonb_build_object('warnings', to_jsonb(v.warnings));
  return authz.finance_remember(v.legal_entity_id, p_request_id, 'customer_document_refresh', v_payload, v_result);
end;
$$;

-- public.customer_document_link_tally: from 20261204000240_customer_documents_review_fixes.sql:279 (same signature).
create or replace function public.customer_document_link_tally(p_document_id uuid, p_tally_invoice_id uuid, p_expected_row_version integer,
  p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_payload jsonb := jsonb_build_object('documentId', p_document_id, 'tallyInvoiceId', p_tally_invoice_id,
    'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
  v_build jsonb;
begin
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  v := authz.cdoc_lock(p_document_id);
  v_result := authz.finance_replay(v.legal_entity_id, p_request_id, 'customer_document_link_tally', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v.legal_entity_id);
  -- Billing (20261221000620, contract D3): a group bill's official invoice is
  -- added on the bill ("Add invoice number from billing tool"), never linked here.
  if v.bill_group_id is not null then
    raise exception 'wrong_state' using errcode = '55000', hint = 'billGroup';
  end if;
  if v.kind not in ('invoice', 'credit_note') or v.status not in ('draft', 'released') then
    raise exception 'wrong_state' using errcode = '55000';
  end if;
  perform authz.cdoc_check_version(v, p_expected_row_version);
  if p_tally_invoice_id is not null and not exists (
       select 1 from public.deal_tally_invoices g where g.id = p_tally_invoice_id and g.deal_id = v.deal_id and g.status = 'active') then
    raise exception 'invalid_input' using errcode = '22023', hint = 'tallyInvoiceId';
  end if;
  if v.status = 'released' then
    if v.tally_invoice_id is not null then
      raise exception 'already_recorded' using errcode = '55000';
    end if;
    if p_tally_invoice_id is null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'tallyInvoiceId';
    end if;
    update public.customer_documents c set tally_invoice_id = p_tally_invoice_id, row_version = c.row_version + 1, updated_at = now()
    where c.id = v.id returning * into v;
  else
    v_build := authz.cdoc_doc_build(v, p_tally_invoice_id);  -- Billing (20261221000620)
    perform authz.cdoc_raise_issue(v_build);
    perform authz.cdoc_require_same_credits(v, v_build);  -- Accounts phase 2 (20261204000240)
    update public.customer_documents c
    set tally_invoice_id = p_tally_invoice_id, content = v_build -> 'content',
        content_sha256 = authz.finance_payload_hash(v_build -> 'content'), source_hash = authz.cdoc_build_hash(v_build),
        total_paise = (v_build ->> 'totalPaise')::bigint, warnings = array(select jsonb_array_elements_text(v_build -> 'warnings')),
        basis_version_id = nullif(v_build ->> 'basisVersionId', '')::uuid,
        -- Billing (20261221000620): a group draft carries the cost as it is now.
        cost_state = case when c.bill_group_id is not null then v_build ->> 'costState' else c.cost_state end,
        cost_paise = case when c.bill_group_id is not null then nullif(v_build ->> 'costPaise', '')::bigint else c.cost_paise end,
        -- Accounts phase 2 (20261204000240, L7 review 6): credits_document_id is never rewritten.
        refreshed_at = now(), row_version = c.row_version + 1, updated_at = now()
    where c.id = v.id returning * into v;
  end if;
  perform authz.write_audit('accounts.customer_document.tally_linked', v.legal_entity_id, v.branch_id, 'customer_document', v.id, null,
    jsonb_build_object('documentId', v.id, 'tallyInvoiceId', v.tally_invoice_id, 'rowVersion', v.row_version));
  return authz.finance_remember(v.legal_entity_id, p_request_id, 'customer_document_link_tally', v_payload, authz.cdoc_result('updated', v));
end;
$$;

-- ===========================================================================
-- 3. Release core
-- ===========================================================================

-- authz.cdoc_release_core: from 20261206000200_conflict_code_all.sql:501 (same signature).
create or replace function authz.cdoc_release_core(p_doc uuid, p_released_by uuid, p_rule text, p_request uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_old public.customer_documents%rowtype;
  v_seq integer;
  v_number text;
  v_today date := authz.finance_today();
  v_content jsonb;
  v_job uuid;
  v_prefix text;
  v_other text;
  v_rule text := case when p_released_by is null then p_rule end;
  v_build jsonb;
  v_total bigint;
begin
  if p_released_by is null and not authz.system_rule_ok(p_rule) then
    raise exception 'invalid_input' using errcode = '22023', hint = 'rule';
  end if;
  if p_request is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  select * into v from public.customer_documents c where c.id = p_doc for update;
  if v.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if v.status <> 'draft' then
    raise exception 'wrong_state' using errcode = '55000';
  end if;
  if not exists (select 1 from public.customer_billing_profiles b where b.deal_id = v.deal_id and b.status = 'verified') then
    raise exception 'billing_not_verified' using errcode = '55000';
  end if;
  if v.kind = 'advance_invoice' and not exists (
       select 1 from public.customer_receipts r where r.id = v.receipt_id and r.status in ('verified', 'cleared')) then
    raise exception 'receipt_not_verified' using errcode = '55000';
  end if;
  -- L7 review 5: never release with the company GSTIN placeholder.
  if coalesce(v.content -> 'company' ->> 'gstin', '[') like '[%' then
    raise exception 'company_identity_missing' using errcode = '55000';
  end if;
  if authz.cdoc_source_hash(v.id) is distinct from v.source_hash then
    raise exception 'document_stale' using errcode = 'PT409';
  end if;
  -- Billing (20261221000620): a group bill is released only while its group builds without a hold.
  if v.bill_group_id is not null then
    v_build := authz.cdoc_doc_build(v, v.tally_invoice_id);
    perform authz.cdoc_raise_issue(v_build);
    if jsonb_array_length(coalesce(v_build -> 'holds', '[]'::jsonb)) > 0 then
      raise exception 'not_ready' using errcode = '55000', hint = authz.cdoc_hold_hint(v_build -> 'holds' ->> 0);
    end if;
  end if;
  if v.replaces_document_id is not null then
    select * into v_old from public.customer_documents c where c.id = v.replaces_document_id for update;
    if v_old.status <> 'released' then
      raise exception 'wrong_state' using errcode = '55000', hint = 'replacesDocumentId';
    end if;
  end if;
  -- Billing (20261221000620, plan 1.7 item 5): released group Invoices less
  -- group credit notes never exceed the Deal total.
  if v.bill_group_id is not null and v.kind = 'invoice' then
    v_total := authz.cdoc_deal_total(v.deal_id);
    if v_total is null or authz.cdoc_deal_billed(v.deal_id, v_old.id) + v.total_paise > v_total then
      raise exception 'not_ready' using errcode = '55000', hint = 'dealTotal';
    end if;
  end if;

  -- Number (6.3, LD4; L7 review 7): the prefix is fixed at the Deal's first
  -- release and kept on its counter rows; another Deal of the entity holding
  -- the same prefix refuses number_conflict.
  v_prefix := authz.cdoc_number_prefix(v.deal_id);
  v_other := authz.cdoc_prefix_other_deal(v.deal_id, v.legal_entity_id, v_prefix);
  if v_other is not null then
    raise exception 'number_conflict' using errcode = '23505', hint = 'otherDealReference=' || v_other;
  end if;
  insert into public.customer_document_counters (deal_id, kind, prefix) values (v.deal_id, v.kind, v_prefix) on conflict do nothing;
  update public.customer_document_counters k set prefix = v_prefix where k.deal_id = v.deal_id and k.prefix is null;
  if v.bill_group_id is null then
    update public.customer_document_counters k set last_no = k.last_no + 1
    where k.deal_id = v.deal_id and k.kind = v.kind returning k.last_no into v_seq;
    v_number := v_prefix || '-' || authz.cdoc_code(v.kind) || '-' || v_seq::text;
  else
    -- Billing (20261221000620, plan 1.3): <prefix>-<SVC>-<CODE>-<n>, counted per Deal, service code and kind.
    insert into public.customer_document_group_counters (deal_id, svc_code, kind) values (v.deal_id, v.svc_code, v.kind)
    on conflict do nothing;
    update public.customer_document_group_counters k set last_no = k.last_no + 1
    where k.deal_id = v.deal_id and k.svc_code = v.svc_code and k.kind = v.kind returning k.last_no into v_seq;
    v_number := v_prefix || '-' || v.svc_code || '-' || authz.cdoc_code(v.kind) || '-' || v_seq::text;
  end if;
  if exists (select 1 from public.customer_documents x where x.legal_entity_id = v.legal_entity_id and x.number = v_number) then
    raise exception 'number_conflict' using errcode = '23505', hint = 'otherDealReference=' ||
      coalesce((select d.reference from public.customer_documents x join public.deals d on d.id = x.deal_id
                where x.legal_entity_id = v.legal_entity_id and x.number = v_number), '');
  end if;
  v_content := v.content || jsonb_build_object('number', v_number, 'issueDate', to_char(v_today, 'YYYY-MM-DD'));

  -- Billing (20261221000620): one released Invoice per bill group, so the
  -- replaced group bill leaves 'released' before its replacement takes it.
  if v_old.id is not null and v.bill_group_id is not null then
    update public.customer_documents c
    set status = 'replaced', ended_by = p_released_by, end_rule = v_rule, ended_at = now(),
        end_reason = coalesce(v.replace_reason, 'Replaced by ' || v_number), row_version = c.row_version + 1, updated_at = now()
    where c.id = v_old.id;
  end if;

  update public.customer_documents c
  set status = 'released', number = v_number, seq = v_seq, content = v_content,
      content_sha256 = authz.finance_payload_hash(v_content), issue_date = v_today,
      released_by = p_released_by, release_rule = v_rule, released_at = now(), release_request_id = p_request,
      auto_state = null, hold_reasons = array[]::text[],
      row_version = c.row_version + 1, updated_at = now()
  where c.id = v.id returning * into v;

  if v_old.id is not null and v.bill_group_id is null then
    update public.customer_documents c
    set status = 'replaced', ended_by = p_released_by, end_rule = v_rule, ended_at = now(),
        end_reason = coalesce(v.replace_reason, 'Replaced by ' || v.number), row_version = c.row_version + 1, updated_at = now()
    where c.id = v_old.id;
  end if;

  insert into public.customer_document_render_jobs (legal_entity_id, document_id, content_sha256, template_version, requested_by)
  values (v.legal_entity_id, v.id, v.content_sha256,
    case when v.bill_group_id is null then 'cdoc-1' else 'cdoc-2' end,  -- Billing (20261221000620)
    p_released_by)
  returning id into v_job;

  return jsonb_build_object('documentId', v.id, 'kind', v.kind, 'seq', v.seq, 'number', v.number,
    'issueDate', to_char(v.issue_date, 'YYYY-MM-DD'), 'renderJobId', v_job, 'replacedDocumentId', v_old.id,
    'replacesDocumentId', v.replaces_document_id, 'rowVersion', v.row_version);
end;
$$;

-- public.customer_document_render_retry: from 20261204000220_customer_documents_render.sql:207 (same signature).
create or replace function public.customer_document_render_retry(p_document_id uuid, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_payload jsonb := jsonb_build_object('documentId', p_document_id);
  v_result jsonb;
  v_last public.customer_document_render_jobs%rowtype;
  v_job uuid;
begin
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  v := authz.cdoc_lock(p_document_id);
  v_result := authz.finance_replay(v.legal_entity_id, p_request_id, 'customer_document_render_retry', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v.legal_entity_id);
  select * into v_last from public.customer_document_render_jobs j where j.document_id = v.id
  order by j.created_at desc, j.id desc limit 1;
  if v.status <> 'released' or v_last.id is null or v_last.status <> 'failed'
     or exists (select 1 from public.customer_document_files f where f.document_id = v.id) then
    raise exception 'wrong_state' using errcode = '55000';
  end if;
  insert into public.customer_document_render_jobs (legal_entity_id, document_id, content_sha256, template_version, requested_by)
  values (v.legal_entity_id, v.id, v.content_sha256,
    case when v.bill_group_id is null then 'cdoc-1' else 'cdoc-2' end,  -- Billing (20261221000620)
    (select auth.uid()))
  returning id into v_job;
  perform authz.write_audit('accounts.customer_document.render_retried', v.legal_entity_id, v.branch_id, 'customer_document', v.id, null,
    jsonb_build_object('documentId', v.id, 'renderJobId', v_job, 'previousJobId', v_last.id));
  v_result := jsonb_build_object('outcome', 'created', 'documentId', v.id, 'renderJobId', v_job);
  return authz.finance_remember(v.legal_entity_id, p_request_id, 'customer_document_render_retry', v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 4. Mark cost as checked (bl-brief change 5)
-- ===========================================================================

create function public.customer_document_mark_cost_checked(p_document_id uuid, p_expected_row_version integer, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_payload jsonb := jsonb_build_object('documentId', p_document_id, 'expectedRowVersion', p_expected_row_version);
  v_result jsonb;
  v_live jsonb;
begin
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  v := authz.cdoc_lock(p_document_id);
  v_result := authz.finance_replay(v.legal_entity_id, p_request_id, 'customer_document_mark_cost_checked', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v.legal_entity_id);
  if v.bill_group_id is null or v.kind <> 'invoice' or v.status not in ('draft', 'released') then
    raise exception 'wrong_state' using errcode = '55000';
  end if;
  perform authz.cdoc_check_version(v, p_expected_row_version);
  v_live := authz.cdoc_group_cost(v.bill_group_id, v.basis_version_id);
  if v_live ->> 'state' = 'not_shown' then
    raise exception 'wrong_state' using errcode = '55000', hint = 'cost';
  end if;
  -- The cost columns only: the bill total and content never change here.
  update public.customer_documents c
  set cost_state = v_live ->> 'state', cost_paise = nullif(v_live ->> 'paise', '')::bigint,
      cost_checked_by = (select auth.uid()), cost_checked_at = now(), row_version = c.row_version + 1, updated_at = now()
  where c.id = v.id returning * into v;
  insert into public.customer_document_cost_checks (legal_entity_id, deal_id, document_id, cost_state, cost_paise, checked_by, request_id)
  values (v.legal_entity_id, v.deal_id, v.id, v.cost_state, v.cost_paise, (select auth.uid()), p_request_id);
  perform authz.write_audit('accounts.customer_document.cost_checked', v.legal_entity_id, v.branch_id, 'customer_document', v.id, null,
    jsonb_build_object('documentId', v.id, 'costState', v.cost_state, 'rowVersion', v.row_version));
  v_result := authz.cdoc_result('updated', v);
  return authz.finance_remember(v.legal_entity_id, p_request_id, 'customer_document_mark_cost_checked', v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 5. Grants
-- ===========================================================================

revoke all on function authz.cdoc_new_group_draft(public.deals, uuid, uuid, text, uuid, text)
  from public, anon, authenticated, service_role;
revoke all on function public.customer_document_mark_cost_checked(uuid, integer, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.customer_document_mark_cost_checked(uuid, integer, uuid) to authenticated;

commit;
