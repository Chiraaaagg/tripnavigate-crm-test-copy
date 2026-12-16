-- TripNavigate CRM - issues batch 6 (bills, implementer B), 13 of 17: official
-- invoice numbers of bills, commands.
--
-- Contract: Tripnavigate-docs implementation/crm-issues-2026-12-12/
-- contract-batch6-billing.md section 7 (frozen 16 December 2026). Ported
-- from branch claude/billing (bc7c8445) file 20261215000510_bill_official_refs_commands.sql.
-- File numbers renumbered (BL 01xx -> 2026122100 04xx, 02xx -> 05xx,
-- 03xx -> 06xx, 05xx -> 07xx); branch lines changed against main carry
-- "Billing (<new number>)".
-- Changes against the branch: none (only the comments). Not behind a switch
-- of its own: the official-number commands refuse while customer documents
-- are Off and act only on bills of a bill group.
--
-- Branch header (3 December 2026), renumbered:
--
-- TripNavigate CRM - billing (release 2), S4 agent D: official invoice number
-- commands (the "Official invoice" block of the bill panel).
--
-- Plan: implementation/billing-2026-11-19/build-plan.md section 3.3 and the
-- pilot method of section 5 (step 4); owner decision of 24 November 2026
-- (button "Add invoice number from billing tool": number, date, total);
-- implementation/declutter-build-2026-12-03/bl-brief.md.
--
-- What changes: three new commands, Accounts only, behind the customer
-- documents switch (documents_off while it is Off, as every bill command):
--
--   public.bill_official_ref_add(p_document_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
--     p_fields: invoiceRef (1 to 40, letters, digits, '/', ' ', '.', '-'),
--     invoiceDate (YYYY-MM-DD, 2000-01-01 to today in India), totalPaise
--     (optional, whole paise >= 0), differenceReason (10 to 300; required
--     when the typed official total differs from the CRM side), sourceNote
--     (optional, 1 to 300).
--     Links a RELEASED Invoice or Credit Note to an official invoice. The
--     official invoice is the existing Deal store public.deal_tally_invoices
--     (unique per company, number and financial year while active): an
--     active row of the same Deal with the same number and year is reused
--     (one official invoice for several bills, "grouped differently"); a new
--     number creates the row and its matched Tally record exactly as
--     public.accounts_tally_invoice_add does (body copied from
--     20261203000250_accounts_tally_commands.sql:396-418). A number active on
--     another Deal is refused (official_invoice_on_deal); a number in the
--     pilot list "Official invoices without a CRM bill" is refused
--     (official_invoice_listed). Every bill linked to one official invoice has
--     the same kind (an Invoice never shares an official number with a Credit
--     Note).
--     Totals: the CRM side is the sum of the totals of the released bills
--     linked to that official invoice (this one included). When an official
--     total is known and differs, differenceReason is required
--     (invalid_input, hint differenceReason) and stored on the link.
--     Result: { outcome, refId, documentId, tallyInvoiceId, rowVersion,
--     invoiceCreated, comparison: 'matches' | 'differs' | 'not_typed',
--     differencePaise (official minus CRM side, text, null unless differs) }.
--
--   public.bill_official_none_mark(p_document_id uuid, p_reason text, p_request_id uuid) returns jsonb
--     "No official invoice for this bill" with a reason of 10 to 500
--     characters. Released Invoice or Credit Note without an active link.
--
--   public.bill_official_ref_withdraw(p_ref_id uuid, p_expected_row_version integer, p_reason text, p_request_id uuid) returns jsonb
--     Withdraws one link or one "no official invoice" mark with a reason of
--     10 to 500 characters; the row stays (history). When the last active
--     link of an official invoice is withdrawn and no older single Tally link
--     of a bill (customer_documents.tally_invoice_id) points at it, the
--     official invoice row is withdrawn too, with the same reason, exactly as
--     public.accounts_tally_invoice_withdraw does (update copied from its
--     newest body, 20261206000200_conflict_code_all.sql:1350-1355; first
--     written in 20261203000250_accounts_tally_commands.sql:468-473), so the
--     number can be typed again.
--
-- Who: an active Accounts person of the bill's company (authz.cdoc_lock:
-- session, Accounts without Purchase, environment gate, the Deal's finance
-- lock, the bill row FOR UPDATE) who holds no Purchase, Flight or Visa role in
-- that company (money fence, authz.refund_pfv). Everyone else: 42501.
-- Safe retries: finance_command_results (request id per company).
-- Audit (no amounts, no numbers in details): accounts.bill_official.linked,
-- accounts.bill_official.none_marked, accounts.bill_official.withdrawn; plus
-- accounts.tally_invoice_added / accounts.tally_invoice_withdrawn when the
-- official invoice row is created or withdrawn, as the Tally commands write.
--
-- The single Tally link of the Phase 2 engine (customer_documents.
-- tally_invoice_id, public.customer_document_link_tally) is not touched: it
-- can be set only once and never cleared, so it cannot follow a withdrawn
-- link. The new bill screens read the links of this file instead.
--
-- Refusal tokens: 42501 not_authorized; P0002 not_found; 22023 invalid_input
-- (hint = field); 55000 documents_off, wrong_state (hint status | kind |
-- noOfficial | linked), already_recorded, official_invoice_differs (hint
-- invoiceDate | totalPaise), environment_unset, not_configured; 23505
-- official_invoice_on_deal, official_invoice_listed; PT409 version_changed,
-- request_conflict.
--
-- Rollback (forward-only): a NEW migration revoking execute on the three
-- commands.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

--
-- Apply history: run on no database yet (tests run in CI only, on the public
-- test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helpers
-- ===========================================================================

-- Serialises every command that writes an official number of one company,
-- number and financial year (bills and the pilot list), so the cross-table
-- duplicate checks cannot race. Pattern of authz.tally_lock (20261203000250:56).
create function authz.bill_official_number_lock(p_entity uuid, p_ref_norm text, p_fiscal_year text) returns void
language sql volatile set search_path = '' as $$
  select pg_advisory_xact_lock(hashtextextended('bill_official:' || p_entity::text || ':' || p_ref_norm || ':' || p_fiscal_year, 0))
$$;

-- The bill row locked for an official-number command: authz.cdoc_lock, then
-- the money fence (no Purchase, Flight or Visa role in the company).
create function authz.bill_official_lock(p_document uuid) returns public.customer_documents
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
begin
  v := authz.cdoc_lock(p_document);
  if authz.refund_pfv(v.legal_entity_id) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return v;
end;
$$;

-- Parsed and checked official invoice fields (number, date) of p_fields.
create function authz.bill_official_ref_text(p_fields jsonb) returns text
language plpgsql stable set search_path = '' as $$
declare
  v text;
begin
  begin
    v := authz.finance_text(authz.finance_field(p_fields, 'invoiceRef'), 1, 40, false);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'invoiceRef';
  end;
  if v is null or v !~ '^[A-Za-z0-9/ .-]+$' or authz.sm_number_norm(v) = '' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'invoiceRef';
  end if;
  return v;
end;
$$;

create function authz.bill_official_date(p_fields jsonb) returns date
language plpgsql stable set search_path = '' as $$
declare
  v date;
begin
  begin
    v := authz.finance_date(authz.finance_field(p_fields, 'invoiceDate'));
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'invoiceDate';
  end;
  if v is null or v < date '2000-01-01' or v > authz.finance_today() then
    raise exception 'invalid_input' using errcode = '22023', hint = 'invoiceDate';
  end if;
  return v;
end;
$$;

-- ===========================================================================
-- 2. bill_official_ref_add
-- ===========================================================================

create function public.bill_official_ref_add(p_document_id uuid, p_fields jsonb, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_payload jsonb := jsonb_build_object('documentId', p_document_id, 'fields', p_fields);
  v_result jsonb;
  v_ref text;
  v_norm text;
  v_date date;
  v_fy text;
  v_total bigint;
  v_reason text;
  v_note text;
  v_inv public.deal_tally_invoices%rowtype;
  v_tr public.tally_records%rowtype;
  v_link public.customer_document_official_refs%rowtype;
  v_created boolean := false;
  v_crm bigint;
  v_comparison text;
  v_constraint text;
begin
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  v := authz.bill_official_lock(p_document_id);
  v_result := authz.finance_replay(v.legal_entity_id, p_request_id, 'bill_official_ref_add', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v.legal_entity_id);
  if p_fields is null or jsonb_typeof(p_fields) <> 'object'
     or (p_fields - array['invoiceRef', 'invoiceDate', 'totalPaise', 'differenceReason', 'sourceNote']) <> '{}'::jsonb then
    raise exception 'invalid_input' using errcode = '22023', hint = 'fields';
  end if;
  v_ref := authz.bill_official_ref_text(p_fields);
  v_date := authz.bill_official_date(p_fields);
  begin
    v_total := authz.finance_paise(p_fields, 'totalPaise', 0);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'totalPaise';
  end;
  begin
    v_reason := authz.finance_text(authz.finance_field(p_fields, 'differenceReason'), 10, 300, false);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'differenceReason';
  end;
  begin
    v_note := authz.finance_text(authz.finance_field(p_fields, 'sourceNote'), 1, 300, false);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'sourceNote';
  end;
  if v.kind not in ('invoice', 'credit_note') then
    raise exception 'wrong_state' using errcode = '55000', hint = 'kind';
  end if;
  if v.status <> 'released' then
    raise exception 'wrong_state' using errcode = '55000', hint = 'status';
  end if;
  if exists (select 1 from public.customer_document_official_refs r
             where r.document_id = v.id and r.kind = 'no_official' and r.status = 'active') then
    raise exception 'wrong_state' using errcode = '55000', hint = 'noOfficial';
  end if;

  v_norm := authz.sm_number_norm(v_ref);
  v_fy := authz.finance_fiscal_year(v_date);
  perform authz.bill_official_number_lock(v.legal_entity_id, v_norm, v_fy);
  if exists (select 1 from public.bill_pilot_official_extras x
             where x.legal_entity_id = v.legal_entity_id and x.status = 'active' and x.ref_norm = v_norm and x.fiscal_year = v_fy) then
    raise exception 'official_invoice_listed' using errcode = '23505', hint = 'invoiceRef';
  end if;
  select * into v_inv from public.deal_tally_invoices g
  where g.legal_entity_id = v.legal_entity_id and g.status = 'active' and g.ref_norm = v_norm and g.fiscal_year = v_fy;
  if v_inv.id is not null and v_inv.deal_id <> v.deal_id then
    raise exception 'official_invoice_on_deal' using errcode = '23505', hint = 'invoiceRef';
  end if;

  if v_inv.id is not null then
    -- Reuse: the saved facts of the official invoice win; a different date or total is refused.
    if v_inv.invoice_date <> v_date then
      raise exception 'official_invoice_differs' using errcode = '55000', hint = 'invoiceDate';
    end if;
    if v_total is not null and v_inv.official_total_paise is distinct from v_total then
      raise exception 'official_invoice_differs' using errcode = '55000', hint = 'totalPaise';
    end if;
    if exists (select 1 from public.customer_document_official_refs r
               where r.document_id = v.id and r.tally_invoice_id = v_inv.id and r.kind = 'linked' and r.status = 'active') then
      raise exception 'already_recorded' using errcode = '55000';
    end if;
    if exists (select 1 from public.customer_document_official_refs r
               join public.customer_documents c on c.id = r.document_id
               where r.tally_invoice_id = v_inv.id and r.kind = 'linked' and r.status = 'active' and c.kind <> v.kind) then
      raise exception 'wrong_state' using errcode = '55000', hint = 'kind';
    end if;
  else
    -- New official invoice (copied from 20261203000250_accounts_tally_commands.sql:396-418,
    -- with the two optional facts of 20261221000700 added).
    begin
      insert into public.deal_tally_invoices (legal_entity_id, branch_id, deal_id, invoice_ref, invoice_date, note, created_by, request_id,
        official_total_paise, source_note)
      values (v.legal_entity_id, v.branch_id, v.deal_id, v_ref, v_date, null, (select auth.uid()), p_request_id,
        v_total, v_note)
      returning * into v_inv;
    exception when unique_violation then
      get stacked diagnostics v_constraint = constraint_name;
      if v_constraint = 'deal_tally_invoices_active_ref_key' then
        raise exception 'official_invoice_on_deal' using errcode = '23505', hint = 'invoiceRef';
      end if;
      raise;
    end;
    -- The reference is itself the Tally voucher: matched at creation.
    perform authz.tally_lock('tally_gst_invoice', v_inv.id);
    insert into public.tally_records (legal_entity_id, branch_id, deal_id, record_kind, record_id, status, voucher_ref, voucher_date,
      matched_by, matched_at, updated_by)
    values (v.legal_entity_id, v.branch_id, v.deal_id, 'tally_gst_invoice', v_inv.id, 'matched', v_ref, v_date,
      (select auth.uid()), now(), (select auth.uid()))
    returning * into v_tr;
    perform authz.write_audit('accounts.tally_invoice_added', v.legal_entity_id, v.branch_id, 'deal', v.deal_id, null,
      jsonb_build_object('dealId', v.deal_id, 'tallyInvoiceId', v_inv.id, 'tallyRecordId', v_tr.id));
    v_created := true;
  end if;

  -- CRM side of the comparison: every released bill linked to this official invoice, this one included.
  select coalesce(sum(c.total_paise), 0)::bigint + v.total_paise into v_crm
  from public.customer_document_official_refs r
  join public.customer_documents c on c.id = r.document_id
  where r.tally_invoice_id = v_inv.id and r.kind = 'linked' and r.status = 'active' and c.status = 'released' and c.id <> v.id;
  if v_inv.official_total_paise is null then
    v_comparison := 'not_typed';
    v_reason := null;
  elsif v_inv.official_total_paise = v_crm then
    v_comparison := 'matches';
    v_reason := null;
  else
    v_comparison := 'differs';
    if v_reason is null then
      raise exception 'invalid_input' using errcode = '22023', hint = 'differenceReason';
    end if;
  end if;

  insert into public.customer_document_official_refs (legal_entity_id, branch_id, deal_id, document_id, kind, tally_invoice_id,
    difference_reason, created_by, request_id)
  values (v.legal_entity_id, v.branch_id, v.deal_id, v.id, 'linked', v_inv.id, v_reason, (select auth.uid()), p_request_id)
  returning * into v_link;
  perform authz.write_audit('accounts.bill_official.linked', v.legal_entity_id, v.branch_id, 'customer_document', v.id, v_reason,
    jsonb_build_object('documentId', v.id, 'refId', v_link.id, 'tallyInvoiceId', v_inv.id, 'invoiceCreated', v_created,
      'comparison', v_comparison));
  v_result := jsonb_build_object('outcome', 'created', 'refId', v_link.id, 'documentId', v.id, 'tallyInvoiceId', v_inv.id,
    'rowVersion', v_link.row_version, 'invoiceCreated', v_created, 'comparison', v_comparison,
    'differencePaise', case when v_comparison = 'differs' then (v_inv.official_total_paise - v_crm)::text end);
  return authz.finance_remember(v.legal_entity_id, p_request_id, 'bill_official_ref_add', v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 3. bill_official_none_mark
-- ===========================================================================

create function public.bill_official_none_mark(p_document_id uuid, p_reason text, p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_payload jsonb := jsonb_build_object('documentId', p_document_id, 'reason', p_reason);
  v_result jsonb;
  v_reason text;
  v_mark public.customer_document_official_refs%rowtype;
begin
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  v := authz.bill_official_lock(p_document_id);
  v_result := authz.finance_replay(v.legal_entity_id, p_request_id, 'bill_official_none_mark', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v.legal_entity_id);
  begin
    v_reason := authz.finance_reason(p_reason);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end;
  if v.kind not in ('invoice', 'credit_note') then
    raise exception 'wrong_state' using errcode = '55000', hint = 'kind';
  end if;
  if v.status <> 'released' then
    raise exception 'wrong_state' using errcode = '55000', hint = 'status';
  end if;
  if exists (select 1 from public.customer_document_official_refs r
             where r.document_id = v.id and r.kind = 'no_official' and r.status = 'active') then
    raise exception 'already_recorded' using errcode = '55000';
  end if;
  if exists (select 1 from public.customer_document_official_refs r
             where r.document_id = v.id and r.kind = 'linked' and r.status = 'active') then
    raise exception 'wrong_state' using errcode = '55000', hint = 'linked';
  end if;
  insert into public.customer_document_official_refs (legal_entity_id, branch_id, deal_id, document_id, kind, no_official_reason,
    created_by, request_id)
  values (v.legal_entity_id, v.branch_id, v.deal_id, v.id, 'no_official', v_reason, (select auth.uid()), p_request_id)
  returning * into v_mark;
  perform authz.write_audit('accounts.bill_official.none_marked', v.legal_entity_id, v.branch_id, 'customer_document', v.id, v_reason,
    jsonb_build_object('documentId', v.id, 'refId', v_mark.id));
  v_result := jsonb_build_object('outcome', 'created', 'refId', v_mark.id, 'documentId', v.id, 'rowVersion', v_mark.row_version);
  return authz.finance_remember(v.legal_entity_id, p_request_id, 'bill_official_none_mark', v_payload, v_result);
end;
$$;

-- ===========================================================================
-- 4. bill_official_ref_withdraw
-- ===========================================================================

create function public.bill_official_ref_withdraw(p_ref_id uuid, p_expected_row_version integer, p_reason text, p_request_id uuid)
returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v public.customer_documents%rowtype;
  v_ref public.customer_document_official_refs%rowtype;
  v_inv public.deal_tally_invoices%rowtype;
  v_payload jsonb := jsonb_build_object('refId', p_ref_id, 'expectedRowVersion', p_expected_row_version, 'reason', p_reason);
  v_result jsonb;
  v_reason text;
  v_inv_withdrawn boolean := false;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'requestId';
  end if;
  if p_ref_id is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'refId';
  end if;
  select * into v_ref from public.customer_document_official_refs r where r.id = p_ref_id;
  if v_ref.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  v := authz.bill_official_lock(v_ref.document_id);
  select * into v_ref from public.customer_document_official_refs r where r.id = p_ref_id for update;
  v_result := authz.finance_replay(v.legal_entity_id, p_request_id, 'bill_official_ref_withdraw', v_payload);
  if v_result is not null then
    return v_result;
  end if;
  perform authz.cdoc_require_enabled(v.legal_entity_id);
  if p_expected_row_version is null then
    raise exception 'invalid_input' using errcode = '22023', hint = 'expectedRowVersion';
  end if;
  begin
    v_reason := authz.finance_reason(p_reason);
  exception when sqlstate '22023' then
    raise exception 'invalid_input' using errcode = '22023', hint = 'reason';
  end;
  if v_ref.row_version <> p_expected_row_version then
    raise exception 'version_changed' using errcode = 'PT409';
  end if;
  if v_ref.status <> 'active' then
    raise exception 'wrong_state' using errcode = '55000', hint = 'status';
  end if;
  update public.customer_document_official_refs r
  set status = 'withdrawn', withdrawn_by = (select auth.uid()), withdrawn_at = now(), withdraw_reason = v_reason,
      row_version = r.row_version + 1, updated_at = now()
  where r.id = v_ref.id
  returning * into v_ref;

  if v_ref.kind = 'linked' then
    select * into v_inv from public.deal_tally_invoices g where g.id = v_ref.tally_invoice_id for update;
    if v_inv.status = 'active'
       and not exists (select 1 from public.customer_document_official_refs r
                       where r.tally_invoice_id = v_inv.id and r.kind = 'linked' and r.status = 'active')
       and not exists (select 1 from public.customer_documents c where c.tally_invoice_id = v_inv.id) then
      -- Copied from 20261206000200_conflict_code_all.sql:1350-1355 (newest accounts_tally_invoice_withdraw).
      update public.deal_tally_invoices g
      set status = 'withdrawn', withdrawn_by = (select auth.uid()), withdrawn_at = now(), withdraw_reason = v_reason,
          row_version = g.row_version + 1, updated_at = now()
      where g.id = v_inv.id
      returning * into v_inv;
      perform authz.write_audit('accounts.tally_invoice_withdrawn', v_inv.legal_entity_id, v_inv.branch_id, 'deal', v_inv.deal_id,
        v_reason, jsonb_build_object('dealId', v_inv.deal_id, 'tallyInvoiceId', v_inv.id, 'rowVersion', v_inv.row_version));
      v_inv_withdrawn := true;
    end if;
  end if;

  perform authz.write_audit('accounts.bill_official.withdrawn', v.legal_entity_id, v.branch_id, 'customer_document', v.id, v_reason,
    jsonb_build_object('documentId', v.id, 'refId', v_ref.id, 'kind', v_ref.kind, 'tallyInvoiceId', v_ref.tally_invoice_id,
      'invoiceWithdrawn', v_inv_withdrawn, 'rowVersion', v_ref.row_version));
  v_result := jsonb_build_object('outcome', 'updated', 'refId', v_ref.id, 'documentId', v.id, 'status', v_ref.status,
    'rowVersion', v_ref.row_version, 'invoiceWithdrawn', v_inv_withdrawn);
  return authz.finance_remember(v.legal_entity_id, p_request_id, 'bill_official_ref_withdraw', v_payload, v_result);
end;
$$;

comment on function public.bill_official_ref_add(uuid, jsonb, uuid) is
  'Billing S4: link a released bill to an official invoice (number, date, optional total); Accounts only; behind customer documents.';
comment on function public.bill_official_none_mark(uuid, text, uuid) is
  'Billing S4: mark a released bill as having no official invoice, with a reason; Accounts only; behind customer documents.';
comment on function public.bill_official_ref_withdraw(uuid, integer, text, uuid) is
  'Billing S4: withdraw an official invoice link or mark with a reason (kept as history); Accounts only; behind customer documents.';

revoke all on function authz.bill_official_number_lock(uuid, text, text), authz.bill_official_lock(uuid),
  authz.bill_official_ref_text(jsonb), authz.bill_official_date(jsonb)
  from public, anon, authenticated, service_role;
revoke all on function
  public.bill_official_ref_add(uuid, jsonb, uuid),
  public.bill_official_none_mark(uuid, text, uuid),
  public.bill_official_ref_withdraw(uuid, integer, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function
  public.bill_official_ref_add(uuid, jsonb, uuid),
  public.bill_official_none_mark(uuid, text, uuid),
  public.bill_official_ref_withdraw(uuid, integer, text, uuid)
  to authenticated;

commit;
