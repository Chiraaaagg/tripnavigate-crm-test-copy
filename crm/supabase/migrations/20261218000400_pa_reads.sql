-- TripNavigate CRM - payment approval (PA), migration 6 of 7: reads and counts.
--
-- Contract: docs/implementation/crm-issues-2026-12-12/contract-batch3-payments.md
-- sections 5.3, 6.6 and 6.7.
--
-- Every new read lists approval_flow rows only (the legacy SP rows never show).
-- Amounts as strings of paise; names from staff_profiles.display_name. No new
-- read returns a selling price, margin, customer payment or customer money
-- figure to a person who holds only Purchase, Flight, Visa or Sales. Bank
-- account number and IFSC leave only through supplier_payments_to_pay and
-- supplier_payments_export_rows (Accounts) and supplier_bank_card (20261218000320).
--
-- New helpers (authz, no grant):
--   authz.pa_customer_money_covers(p_payment uuid)  Manager information only; blocks nothing.
--   authz.pa_manager_can_decide(p_entity, p_deal, p_synthetic, p_requested_by)
--     the manager route of authz.sm_can_decide_route without its Deal-owner
--     clause, and never the requester (owner answer, 16 December 2026).
--   authz.pa_manager_cannot_decide(p_entity, p_deal, p_synthetic, p_requested_by)
--     why the caller may not decide (own_request, holds_purchase, finance_gate,
--     not_branch_manager), else null; the reason behind a false canDecide.
--   authz.pa_manager_row(p_payment uuid)            one supplierPayments item.
--   authz.pa_pay_row(p_payment uuid)                one Accounts list item (no bank values).
--   authz.pa_pay_block(p_payment uuid)              why an approved request cannot be paid now
--     (trip_cancelled, version_changed: the checks of authz.sm_payment_still_valid that
--     authz.pa_pay_one applies), else null. To pay shows it; the download leaves the row out.
-- New reads (security definer, execute for authenticated only):
--   public.supplier_payment_requests_for_task(p_task_id uuid)  stable
--   public.supplier_payments_to_pay()                          stable
--   public.supplier_payments_paid(p_days integer)              stable
--   public.supplier_payments_export_rows(p_request_id uuid)    volatile (audit finance.supplier_payments_exported)
--   public.supplier_payment_counts()                           stable
-- Re-created (copied from the newest definition at build time; changed lines
-- marked "PA (20261218000400)"):
--   public.supplier_payments_made_for_task                from 20261214000320_dc_payments_made_reads.sql:96-145
--   public.supplier_payment_made_proof_authorize_download from 20261214000320_dc_payments_made_reads.sql:229-251
--   public.manager_approvals_kept                         from 20261214000500_dc_manager_approvals_narrow.sql:44-89
--
-- Refusal tokens: 42501 not_authorized | 22023 invalid_input | P0002 not_found |
-- 55000 environment_unset, not_configured.
--
-- Rollback (forward-only): a NEW migration revoking execute on the new reads
-- and restoring the earlier bodies.

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helpers
-- ===========================================================================

create function authz.pa_customer_money_covers(p_payment uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce((
    select coalesce((select sum(c.amount_paise) from public.customer_receipts c
                     where c.deal_id = p.deal_id and c.status in ('verified', 'cleared')), 0)
         - coalesce((select sum(x.amount_paise) from public.customer_refund_payouts x where x.deal_id = p.deal_id), 0)
         - coalesce((select sum(m.amount_paise) from public.supplier_payments_made m
                     where m.deal_id = p.deal_id and m.voided_at is null), 0)
         - coalesce((select sum(o.amount_paise) from public.supplier_payment_requests o
                     where o.deal_id = p.deal_id and o.approval_flow and o.status = 'approved' and o.id <> p.id), 0)
         >= p.amount_paise
    from public.supplier_payment_requests p where p.id = p_payment), false)
$$;
comment on function authz.pa_customer_money_covers(uuid) is
  'Payment approval (PA): the Deal''s checked customer money, less refunds paid, payments made and other approved requests, covers this request. Information for the Manager only.';

create function authz.pa_manager_can_decide(p_entity uuid, p_deal uuid, p_synthetic boolean, p_requested_by uuid)
returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.session_ok() and p_requested_by is distinct from (select auth.uid())
    and authz.is_branch_sales_manager(p_deal)
    and not authz.holds_role('purchase', p_entity)
    and authz.finance_gate_issue(p_entity, p_synthetic) is null, false)
$$;
comment on function authz.pa_manager_can_decide(uuid, uuid, boolean, uuid) is
  'Payment approval (PA): the caller may approve or return this approval-flow request: the Deal''s branch Manager, not holding Purchase, finance gate clear, never the requester.';

create function authz.pa_manager_cannot_decide(p_entity uuid, p_deal uuid, p_synthetic boolean, p_requested_by uuid)
returns text
language sql stable security definer set search_path = '' as $$
  select case
    when authz.pa_manager_can_decide(p_entity, p_deal, p_synthetic, p_requested_by) then null
    when p_requested_by = (select auth.uid()) then 'own_request'
    when authz.holds_role('purchase', p_entity) then 'holds_purchase'
    when coalesce(authz.is_branch_sales_manager(p_deal), false)
         and authz.finance_gate_issue(p_entity, p_synthetic) is not null then 'finance_gate'
    else 'not_branch_manager' end
$$;
comment on function authz.pa_manager_cannot_decide(uuid, uuid, boolean, uuid) is
  'Payment approval (PA): why the caller may not decide this request (own_request, holds_purchase, finance_gate, not_branch_manager), or null when they may.';

create function authz.pa_manager_row(p_payment uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', p.id, 'refNo', p.ref_no, 'rowVersion', p.row_version,
    'dealId', p.deal_id, 'dealReference', d.reference, 'taskId', p.task_id,
    'serviceTitle', authz.sm_task_title(p.task_id), 'serviceType', coalesce(i.service_type, t.service_purpose),
    'supplierName', s.name, 'part', p.part, 'amountPaise', p.amount_paise::text,
    'agreedCostPaise', (select c.amount_paise::text from public.purchase_cost_versions c
                        where c.task_id = p.task_id and c.stage = 'proposed' and c.version_no = p.cost_version_no
                        order by c.created_at desc limit 1),
    'alreadyPaidPaise', coalesce((select sum(m.amount_paise) from public.supplier_payments_made m
                                  where m.task_id = p.task_id and m.voided_at is null), 0)::text,
    'dueDate', p.due_date, 'note', p.note, 'billEvidenceId', p.proforma_evidence_id,
    'customerMoneyCovers', authz.pa_customer_money_covers(p.id),
    'requestedByName', rb.display_name, 'requestedAt', p.requested_at,
    'canDecide', authz.pa_manager_can_decide(p.legal_entity_id, p.deal_id, d.is_synthetic, p.requested_by),
    'cannotDecideReason', authz.pa_manager_cannot_decide(p.legal_entity_id, p.deal_id, d.is_synthetic, p.requested_by))
  from public.supplier_payment_requests p
  join public.deals d on d.id = p.deal_id
  join public.fulfilment_tasks t on t.id = p.task_id
  left join public.service_items i on i.id = t.service_item_id
  left join public.suppliers s on s.id = p.supplier_id
  left join public.staff_profiles rb on rb.user_id = p.requested_by
  where p.id = p_payment
$$;

-- Why an approved request cannot be paid now: the same checks authz.pa_pay_one runs through
-- authz.sm_payment_still_valid (a cancelled trip; a changed agreed cost or go-ahead). Null: payable.
create function authz.pa_pay_block(p_payment uuid) returns text
language plpgsql stable security definer set search_path = '' as $$
declare
  v_message text;
begin
  perform authz.sm_payment_still_valid(p_payment);
  return null;
exception when sqlstate '55000' or sqlstate 'PT409' then
  get stacked diagnostics v_message = message_text;
  if v_message in ('trip_cancelled', 'version_changed') then
    return v_message;
  end if;
  raise;
end;
$$;
comment on function authz.pa_pay_block(uuid) is
  'Payment approval (PA): trip_cancelled or version_changed when an approved request cannot be paid now (the checks of authz.sm_payment_still_valid), else null.';

-- One Accounts list item without bank values (to pay, paid).
create function authz.pa_pay_row(p_payment uuid) returns jsonb
language sql stable security definer set search_path = '' as $$
  select jsonb_build_object(
    'id', p.id, 'refNo', p.ref_no, 'rowVersion', p.row_version,
    'dealId', p.deal_id, 'dealReference', d.reference, 'branchName', b.name,
    'taskId', p.task_id, 'serviceTitle', authz.sm_task_title(p.task_id),
    'serviceType', coalesce(i.service_type, t.service_purpose),
    'supplierId', p.supplier_id, 'supplierName', s.name, 'part', p.part, 'amountPaise', p.amount_paise::text,
    'dueDate', p.due_date, 'note', p.note,
    'purpose', case p.part when 'deposit' then 'Deposit' when 'balance' then 'Balance' else 'Full payment' end
               || ' for ' || coalesce(authz.sm_task_title(p.task_id), 'service'),
    'requestedByName', rb.display_name, 'approvedByName', ab.display_name, 'approvedAt', p.approved_at,
    'billEvidenceId', p.proforma_evidence_id,
    'bankState', case authz.supplier_bank_state(p.supplier_id) when 'approved' then 'checked'
                                                               when 'on_hold' then 'to_check' else 'none' end)
  from public.supplier_payment_requests p
  join public.deals d on d.id = p.deal_id
  join public.branches b on b.id = p.branch_id
  join public.fulfilment_tasks t on t.id = p.task_id
  left join public.service_items i on i.id = t.service_item_id
  left join public.suppliers s on s.id = p.supplier_id
  left join public.staff_profiles rb on rb.user_id = p.requested_by
  left join public.staff_profiles ab on ab.user_id = p.approved_by
  where p.id = p_payment
$$;

revoke all on function authz.pa_customer_money_covers(uuid), authz.pa_manager_can_decide(uuid, uuid, boolean, uuid),
  authz.pa_manager_cannot_decide(uuid, uuid, boolean, uuid), authz.pa_manager_row(uuid), authz.pa_pay_row(uuid),
  authz.pa_pay_block(uuid)
from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Purchase task: payment requests card
-- ===========================================================================

create function public.supplier_payment_requests_for_task(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_task public.fulfilment_tasks%rowtype;
  v_removed timestamptz;
  v_on boolean;
  v_work boolean;
  v_cost public.purchase_cost_versions;
  v_supplier public.suppliers%rowtype;
  v_committed bigint;
  v_left bigint;
  v_reason text;
  v_rows jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id;
  if v_task.id is null or v_task.department is distinct from 'purchase'
     or not authz.spm_can_read(v_task.legal_entity_id, v_task.deal_id, 'purchase') then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select d.removed_at into v_removed from public.deals d where d.id = v_task.deal_id;
  v_on := authz.pa_effective();
  v_work := coalesce(authz.can_work_purchase_task(v_task.id), false) and v_removed is null;
  v_cost := authz.purchase_agreed_cost(v_task.id);
  if v_cost.id is not null then
    select s.* into v_supplier from public.purchase_quotes q join public.suppliers s on s.id = q.supplier_id
    where q.id = v_cost.quote_id;
  end if;
  v_committed := authz.pa_task_committed(v_task.id);
  v_left := case when v_cost.id is null then null else greatest(v_cost.amount_paise - v_committed, 0) end;
  v_reason := case
    when not v_on then null
    when v_task.closed_state is not null or v_removed is not null then 'task_closed'
    when authz.deal_trip_cancelled(v_task.deal_id) then 'trip_cancelled'
    when v_cost.id is null then 'no_final_rate'
    when v_left <= 0 then 'nothing_left'
    else null end;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', p.id, 'refNo', p.ref_no, 'rowVersion', p.row_version, 'part', p.part,
           'amountPaise', p.amount_paise::text, 'dueDate', p.due_date, 'note', p.note, 'status', p.status,
           'waitingOn', case
             when p.status = 'pending' then 'manager'
             when p.status = 'approved' then 'accounts'
             when p.status = 'returned' and nx.id is null
                  and (p.requested_by = v_uid or v_task.assignee_user_id = v_uid) then 'you'
             else null end,
           'bankToCheck', p.status = 'approved' and not authz.sm_bank_approved(p.supplier_id),
           'returnReason', p.return_reason, 'billEvidenceId', p.proforma_evidence_id,
           'requestedByName', rb.display_name, 'requestedAt', p.requested_at,
           'decidedByName', db.display_name, 'decidedAt', p.decided_at,
           -- Lead (integration): the "Cancelled by <name> on <day>." line of contract 8.1.
           'cancelledByName', cb.display_name, 'cancelledAt', p.cancelled_at,
           'paidOn', (select m.paid_on from public.supplier_payments_made m
                      where m.payment_request_id = p.id and m.voided_at is null limit 1),
           'resubmittedAs', nx.ref_no,
           'canCancel', p.status = 'pending' and p.requested_by = v_uid
                        and authz.holds_active_role('purchase', p.legal_entity_id),
           'canResubmit', p.status = 'returned' and nx.id is null and v_on and v_work)
           -- Newest first. Requests sent in one transaction share requested_at (now()), so the
           -- reference number (SP-YYYY-NNNNNN, issued in order) breaks the tie before the id.
           order by p.requested_at desc, p.ref_no desc, p.id desc), '[]'::jsonb)
  into v_rows
  from public.supplier_payment_requests p
  left join public.supplier_payment_requests nx on nx.resubmits_id = p.id
  left join public.staff_profiles rb on rb.user_id = p.requested_by
  left join public.staff_profiles db on db.user_id = p.decided_by
  left join public.staff_profiles cb on cb.user_id = p.cancelled_by
  where p.task_id = v_task.id and p.approval_flow;

  return jsonb_build_object(
    'approvalOn', v_on,
    'show', v_on or jsonb_array_length(v_rows) > 0,
    'canAsk', v_on and v_work and v_reason is null,
    'cannotAskReason', v_reason,
    'costVersionNo', v_cost.version_no,
    'agreedPaise', v_cost.amount_paise::text,
    'supplierId', v_supplier.id,
    'supplierName', v_supplier.name,
    'committedPaise', v_committed::text,
    'leftToAskPaise', v_left::text,
    'confirmed', authz.sm_task_confirmed(v_task.status),
    'requests', v_rows);
end;
$$;
comment on function public.supplier_payment_requests_for_task(uuid) is
  'Payment approval (PA): the payment requests card of a Purchase task. Never customer money, bank values or proof ids.';

-- ===========================================================================
-- 3. Accounts: to pay, paid, download
-- ===========================================================================

create function public.supplier_payments_to_pay() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_rows jsonb;
  v_to_pay bigint;
  v_bank bigint;
begin
  perform authz.finance_require_accounts_anywhere();
  -- A row that cannot be paid now (authz.pa_pay_block) carries its reason and no bank values.
  select coalesce(jsonb_agg(authz.pa_pay_row(x.id) || jsonb_build_object(
           'bank', case when x.checked and x.block is null
                        then jsonb_build_object('accountHolder', x.account_holder, 'bankName', x.bank_name,
                                                'accountNumber', x.account_number, 'ifsc', x.ifsc) end,
           'blockedReason', x.block,
           'canPay', x.checked and x.block is null)
           order by x.due_date nulls last, x.approved_at, x.id), '[]'::jsonb)
  into v_rows
  from (select p.id, p.due_date, p.approved_at, coalesce(br.status = 'approved', false) as checked,
               authz.pa_pay_block(p.id) as block,
               br.account_holder, br.bank_name, br.account_number, br.ifsc
        from public.supplier_payment_requests p
        join public.deals d on d.id = p.deal_id
        left join lateral (select r.* from public.supplier_beneficiary_revisions r
                           where r.supplier_id = p.supplier_id order by r.revision_no desc limit 1) br on true
        where p.approval_flow and p.status = 'approved'
          and authz.sm_accounts_sees(p.legal_entity_id, d.is_synthetic)
        order by p.due_date nulls last, p.approved_at, p.id
        limit 500) x;
  select count(*), count(distinct p.supplier_id) filter (where not authz.sm_bank_approved(p.supplier_id))
  into v_to_pay, v_bank
  from public.supplier_payment_requests p
  join public.deals d on d.id = p.deal_id
  where p.approval_flow and p.status = 'approved'
    and authz.sm_accounts_sees(p.legal_entity_id, d.is_synthetic);
  return jsonb_build_object('rows', v_rows, 'counts', jsonb_build_object('toPay', v_to_pay, 'bankToCheck', v_bank));
end;
$$;
comment on function public.supplier_payments_to_pay() is
  'Payment approval (PA): approved supplier payment requests Accounts may pay (bank details only when checked). Accounts only.';

create function public.supplier_payments_paid(p_days integer) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
begin
  perform authz.finance_require_accounts_anywhere();
  if p_days is null or p_days not between 1 and 365 then
    raise exception 'invalid_input' using errcode = '22023';
  end if;
  return jsonb_build_object('rows', coalesce((
    select jsonb_agg(authz.pa_pay_row(x.pid) || jsonb_build_object(
             'paymentMadeId', x.mid, 'paymentMadeRowVersion', x.row_version, 'paidOn', x.paid_on,
             'paymentMode', x.payment_mode, 'reference', x.reference, 'proofEvidenceId', x.proof_evidence_id,
             'recordedByName', x.display_name, 'recordedAt', x.recorded_at,
             'canVoid', true)
             order by x.recorded_at desc, x.mid desc)
    from (select p.id as pid, m.id as mid, m.row_version, m.paid_on, m.payment_mode, m.reference, m.proof_evidence_id,
                 sp.display_name, m.recorded_at
          from public.supplier_payment_requests p
          join public.deals d on d.id = p.deal_id
          join public.supplier_payments_made m on m.payment_request_id = p.id and m.voided_at is null
          left join public.staff_profiles sp on sp.user_id = m.recorded_by
          where p.approval_flow and p.status = 'paid'
            and m.recorded_at >= now() - make_interval(days => p_days)
            and authz.sm_accounts_sees(p.legal_entity_id, d.is_synthetic)
          order by m.recorded_at desc, m.id desc
          limit 500) x), '[]'::jsonb));
end;
$$;
comment on function public.supplier_payments_paid(integer) is
  'Payment approval (PA): approval-flow requests Accounts paid in the last p_days days (1 to 365), newest first. Accounts only.';

create function public.supplier_payments_export_rows(p_request_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_rows jsonb;
  v_held bigint;
  v_entity record;
begin
  perform authz.finance_require_accounts_anywhere();
  if p_request_id is null then
    raise exception 'invalid_input' using errcode = '22023';
  end if;

  -- Approved requests the caller may pay whose supplier's newest bank details are checked and that can be
  -- paid now (authz.pa_pay_block null: no cancelled trip, no changed agreed cost or go-ahead).
  select coalesce(jsonb_agg(jsonb_build_object(
           'refNo', p.ref_no, 'dealReference', d.reference, 'supplierName', s.name,
           'accountHolder', br.account_holder, 'bankName', br.bank_name, 'accountNumber', br.account_number,
           'ifsc', br.ifsc, 'amountPaise', p.amount_paise::text, 'dueDate', p.due_date,
           'purpose', case p.part when 'deposit' then 'Deposit' when 'balance' then 'Balance' else 'Full payment' end
                      || ' for ' || coalesce(authz.sm_task_title(p.task_id), 'service'))
           order by p.due_date nulls last, p.approved_at, p.id), '[]'::jsonb)
  into v_rows
  from public.supplier_payment_requests p
  join public.deals d on d.id = p.deal_id
  left join public.suppliers s on s.id = p.supplier_id
  join lateral (select r.* from public.supplier_beneficiary_revisions r
                where r.supplier_id = p.supplier_id order by r.revision_no desc limit 1) br on br.status = 'approved'
  where p.approval_flow and p.status = 'approved'
    and authz.sm_accounts_sees(p.legal_entity_id, d.is_synthetic)
    and authz.pa_pay_block(p.id) is null;

  select count(*) into v_held
  from public.supplier_payment_requests p
  join public.deals d on d.id = p.deal_id
  where p.approval_flow and p.status = 'approved'
    and (not authz.sm_bank_approved(p.supplier_id) or authz.pa_pay_block(p.id) is not null)
    and authz.sm_accounts_sees(p.legal_entity_id, d.is_synthetic);

  -- One audit row per company in the answer: counts only (no bank value, amount or reference).
  for v_entity in
    select p.legal_entity_id,
           count(*) filter (where authz.sm_bank_approved(p.supplier_id) and authz.pa_pay_block(p.id) is null) as n,
           count(*) filter (where not authz.sm_bank_approved(p.supplier_id) or authz.pa_pay_block(p.id) is not null) as held
    from public.supplier_payment_requests p
    join public.deals d on d.id = p.deal_id
    where p.approval_flow and p.status = 'approved'
      and authz.sm_accounts_sees(p.legal_entity_id, d.is_synthetic)
    group by p.legal_entity_id order by p.legal_entity_id
  loop
    perform authz.write_audit('finance.supplier_payments_exported', v_entity.legal_entity_id, null, 'legal_entity',
      v_entity.legal_entity_id, null, jsonb_build_object('count', v_entity.n, 'heldBack', v_entity.held));
  end loop;
  return jsonb_build_object('exportedAt', now(), 'rows', v_rows, 'heldBack', v_held);
end;
$$;
comment on function public.supplier_payments_export_rows(uuid) is
  'Payment approval (PA): the rows of the Accounts download (approved requests whose supplier bank details are checked) and the number held back. Audit finance.supplier_payments_exported per company. Accounts only.';

-- ===========================================================================
-- 4. Counts for menus and Home
-- ===========================================================================

create function public.supplier_payment_counts() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_on boolean;
  v_open boolean;
  v_accounts boolean;
  v_purchase boolean;
  v_manager boolean;
  v_to_pay bigint;
  v_bank bigint;
  v_returned bigint;
  v_returned_task uuid;
  v_approve bigint;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  v_on := authz.pa_effective();
  v_open := v_on or exists (
    select 1 from public.supplier_payment_requests p
    where p.approval_flow and p.status in ('pending', 'approved')
      and exists (select 1 from public.memberships m
                  where m.user_id = v_uid and m.status = 'active' and m.legal_entity_id = p.legal_entity_id));
  v_accounts := exists (select 1 from public.memberships m
                        where m.user_id = v_uid and m.status = 'active' and m.role_code = 'accounts'
                          and authz.can_accounts(m.legal_entity_id));
  v_purchase := exists (select 1 from public.memberships m
                        where m.user_id = v_uid and m.status = 'active' and m.role_code = 'purchase'
                          and authz.holds_active_role('purchase', m.legal_entity_id));
  v_manager := exists (select 1 from public.memberships m
                       where m.user_id = v_uid and m.status = 'active' and m.role_code = 'manager'
                         and authz.holds_active_role('manager', m.legal_entity_id));
  if v_accounts then
    select count(*), count(distinct p.supplier_id) filter (where not authz.sm_bank_approved(p.supplier_id))
    into v_to_pay, v_bank
    from public.supplier_payment_requests p
    join public.deals d on d.id = p.deal_id
    where p.approval_flow and p.status = 'approved'
      and authz.sm_accounts_sees(p.legal_entity_id, d.is_synthetic);
  end if;
  if v_purchase then
    select count(*) into v_returned
    from public.supplier_payment_requests p
    where p.approval_flow and p.status = 'returned' and p.requested_by = v_uid
      and not exists (select 1 from public.supplier_payment_requests n where n.resubmits_id = p.id)
      and authz.can_work_purchase_task(p.task_id);
    select p.task_id into v_returned_task
    from public.supplier_payment_requests p
    where p.approval_flow and p.status = 'returned' and p.requested_by = v_uid
      and not exists (select 1 from public.supplier_payment_requests n where n.resubmits_id = p.id)
      and authz.can_work_purchase_task(p.task_id)
    order by p.decided_at nulls last, p.requested_at, p.id
    limit 1;
  end if;
  if v_manager then
    select count(*) into v_approve
    from public.supplier_payment_requests p
    join public.deals d on d.id = p.deal_id
    where p.approval_flow and p.status = 'pending'
      and authz.pa_manager_can_decide(p.legal_entity_id, p.deal_id, d.is_synthetic, p.requested_by);
  end if;
  return jsonb_build_object(
    'approvalOn', v_on,
    'open', v_open,
    'accountsToPay', v_to_pay,
    'accountsBankToCheck', v_bank,
    'purchaseReturned', v_returned,
    'purchaseReturnedTaskId', v_returned_task,
    'managerToApprove', v_approve);
end;
$$;
comment on function public.supplier_payment_counts() is
  'Payment approval (PA): counts for menus and Home (a key is null when it is not for the caller). open: approval is On or a pending or approved request exists in a company where the caller holds a role.';

-- ===========================================================================
-- 5. Re-created reads
-- ===========================================================================

-- Replaces 20261214000320_dc_payments_made_reads.sql:96-145 (grants kept).
create or replace function public.supplier_payments_made_for_task(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_removed timestamptz;
  v_switch boolean := authz.dc_switch_on('payments_tracking');
  v_agreed bigint;
  v_paid bigint;
  v_rows jsonb;
  v_privileged boolean;  -- PA (20261218000400)
  v_accounts boolean;  -- PA (20261218000400)
  v_approval boolean;  -- PA (20261218000400)
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_task from public.fulfilment_tasks t where t.id = p_task_id;
  if v_task.id is null or not authz.spm_can_read(v_task.legal_entity_id, v_task.deal_id, v_task.department) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select d.removed_at into v_removed from public.deals d where d.id = v_task.deal_id;
  v_agreed := authz.spm_agreed_paise(v_task.id, v_task.department, v_task.deal_id);
  -- PA (20261218000400): a payment Accounts recorded for a request: its proof file is for Accounts,
  -- the branch Manager and Super Admin only; Accounts alone may cancel it (every switch state).
  v_accounts := coalesce(authz.sm_accounts_sees(v_task.legal_entity_id,
    (select d.is_synthetic from public.deals d where d.id = v_task.deal_id)), false);  -- PA (20261218000400)
  v_privileged := v_accounts or coalesce(authz.is_branch_sales_manager(v_task.deal_id), false)
    or authz.holds_active_role('super_admin', v_task.legal_entity_id);  -- PA (20261218000400)
  v_approval := v_task.department = 'purchase' and authz.pa_effective();  -- PA (20261218000400)

  select coalesce(sum(m.amount_paise) filter (where m.voided_at is null), 0)::bigint,
         coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'rowVersion', m.row_version, 'taskId', m.task_id,
           'amountPaise', m.amount_paise::text, 'paymentMode', m.payment_mode, 'paidOn', m.paid_on,
           'payee', coalesce(s.name, m.payee_name), 'supplierId', m.supplier_id, 'reference', m.reference,
           'proofEvidenceId', case when m.payment_request_id is null or v_privileged then m.proof_evidence_id end,  -- PA (20261218000400)
           'flightBatchId', m.flight_batch_id,
           'recordedBy', sp.display_name, 'recordedAt', m.recorded_at,
           'voided', m.voided_at is not null, 'voidReason', m.void_reason,
           'paymentRequestId', m.payment_request_id, 'requestRefNo', r.ref_no,  -- PA (20261218000400)
           'canVoid', case when m.payment_request_id is not null then m.voided_at is null and v_accounts  -- PA (20261218000400)
                           else v_switch and m.voided_at is null
                      and (authz.spm_holds_open_task(m.task_id) or coalesce(authz.is_branch_sales_manager(m.deal_id), false)) end)  -- PA (20261218000400)
           order by m.paid_on desc, m.recorded_at desc), '[]'::jsonb)
  into v_paid, v_rows
  from public.supplier_payments_made m
  left join public.suppliers s on s.id = m.supplier_id
  left join public.staff_profiles sp on sp.user_id = m.recorded_by
  left join public.supplier_payment_requests r on r.id = m.payment_request_id  -- PA (20261218000400)
  where m.legal_entity_id = v_task.legal_entity_id
    and case when v_task.department = 'flight' then m.deal_id = v_task.deal_id and m.department = 'flight'
             else m.task_id = v_task.id end;

  return jsonb_build_object(
    'agreedPaise', v_agreed::text,
    'paidPaise', v_paid::text,
    'remainingPaise', case when v_agreed is null then null else (v_agreed - v_paid)::text end,
    -- PA (20261218000400, review fix): not while a payment request of a Purchase task waits or is approved.
    'canRecord', v_switch and authz.spm_holds_open_task(v_task.id) and not v_approval  -- PA (20261218000400)
                 and not (v_task.department = 'purchase' and authz.pa_task_has_live_request(v_task.id)),  -- PA (20261218000400)
    'approvalOn', v_approval,  -- PA (20261218000400)
    'switchOn', v_switch,
    'taskClosed', v_task.closed_state is not null or v_removed is not null,
    'payments', v_rows);
end;
$$;

-- Replaces 20261214000320_dc_payments_made_reads.sql:229-251 (grants kept).
create or replace function public.supplier_payment_made_proof_authorize_download(p_evidence_id uuid) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_ev public.supplier_payment_made_evidence%rowtype;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_ev from public.supplier_payment_made_evidence e where e.id = p_evidence_id;
  if v_ev.id is null then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  if not authz.spm_can_read(v_ev.legal_entity_id, v_ev.deal_id, v_ev.department) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  -- PA (20261218000400): a proof Accounts uploaded for a request: Accounts, the branch Manager, Super Admin.
  if v_ev.payment_request_id is not null and not (  -- PA (20261218000400)
       coalesce(authz.sm_accounts_sees(v_ev.legal_entity_id,
         (select d.is_synthetic from public.deals d where d.id = v_ev.deal_id)), false)  -- PA (20261218000400)
       or coalesce(authz.is_branch_sales_manager(v_ev.deal_id), false)  -- PA (20261218000400)
       or authz.holds_active_role('super_admin', v_ev.legal_entity_id)) then  -- PA (20261218000400)
    raise exception 'not_authorized' using errcode = '42501';  -- PA (20261218000400)
  end if;  -- PA (20261218000400)
  if v_ev.status <> 'stored' then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform authz.write_audit('supplier.payment_made_proof_viewed', v_ev.legal_entity_id, v_ev.branch_id,
    'fulfilment_task', v_ev.task_id, null, jsonb_build_object('evidenceId', v_ev.id, 'department', v_ev.department));
  return jsonb_build_object('objectPath', v_ev.object_path, 'fileName', v_ev.file_name, 'mime', v_ev.mime);
end;
$$;

-- Replaces 20261214000500_dc_manager_approvals_narrow.sql:44-89 (grants kept).
create or replace function public.manager_approvals_kept() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_uid uuid := (select auth.uid());
  v_all jsonb;
  v_m uuid[];
  v_costs bigint;
  v_fares bigint;
  v_cancellations bigint;
  v_changes bigint;
  v_payments jsonb;  -- PA (20261218000400)
  v_payments_count bigint;  -- PA (20261218000400)
begin
  -- The reader rule of public.manager_approvals (20261205000520:310).
  if not coalesce(authz.session_ok(), false) or not exists (
       select 1 from public.memberships m
       where m.user_id = v_uid and m.status = 'active' and m.role_code = 'manager'
         and authz.holds_active_role('manager', m.legal_entity_id)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;

  -- The two kept lists, exactly as today's page shows them.
  v_all := public.manager_approvals();

  select count(*) into v_costs from authz.sm_manager_cost_rows() r where r.created_by <> v_uid;
  select count(*) into v_fares from authz.flight_manager_fare_rows() r where r.can_approve;
  select count(*) into v_cancellations
  from jsonb_array_elements(coalesce(authz.sm_manager_cancellations_json(), '[]'::jsonb)) c
  where (c ->> 'canDecide')::boolean;
  v_m := array(select b.id from public.branches b
               where b.id = any (authz.manager_branch_ids()) and not authz.refund_pfv(b.legal_entity_id));
  select count(*) into v_changes
  from public.booking_change_requests r
  where r.status = 'requested' and r.requested_by <> v_uid
    and (r.branch_id = any (v_m) or r.requested_as = 'manager')
    and authz.cr_is_approver(r.id);

  -- PA (20261218000400): approval-flow supplier payments waiting on the caller's branches.
  select coalesce(jsonb_agg(x.j order by x.requested_at, x.id), '[]'::jsonb) into v_payments  -- PA (20261218000400)
  from (select r.requested_at, r.id, authz.pa_manager_row(r.id) as j  -- PA (20261218000400)
        from public.supplier_payment_requests r  -- PA (20261218000400)
        where r.approval_flow and r.status = 'pending' and authz.is_branch_sales_manager(r.deal_id)  -- PA (20261218000400)
        order by r.requested_at, r.id limit 50) x;  -- PA (20261218000400)
  select count(*) into v_payments_count  -- PA (20261218000400)
  from public.supplier_payment_requests r join public.deals d on d.id = r.deal_id  -- PA (20261218000400)
  where r.approval_flow and r.status = 'pending'  -- PA (20261218000400)
    and authz.pa_manager_can_decide(r.legal_entity_id, r.deal_id, d.is_synthetic, r.requested_by);  -- PA (20261218000400)

  return jsonb_build_object(
    'costsAboveBudget', coalesce(v_all -> 'costsAboveBudget', '[]'::jsonb),
    'flightFares', coalesce(v_all -> 'flightFares', '[]'::jsonb),
    'supplierPayments', v_payments,  -- PA (20261218000400)
    'counts', jsonb_build_object(
      'costs', v_costs,
      'fares', v_fares,
      'cancellations', v_cancellations,
      'changes', v_changes,
      'supplierPayments', v_payments_count,  -- PA (20261218000400)
      'total', v_costs + v_fares + v_cancellations + v_changes + v_payments_count));  -- PA (20261218000400)
end;
$$;

-- ===========================================================================
-- 6. Privileges (new reads only; replaced bodies keep their grants)
-- ===========================================================================

revoke all on function
  public.supplier_payment_requests_for_task(uuid),
  public.supplier_payments_to_pay(),
  public.supplier_payments_paid(integer),
  public.supplier_payments_export_rows(uuid),
  public.supplier_payment_counts()
from public, anon, authenticated, service_role;
grant execute on function
  public.supplier_payment_requests_for_task(uuid),
  public.supplier_payments_to_pay(),
  public.supplier_payments_paid(integer),
  public.supplier_payments_export_rows(uuid),
  public.supplier_payment_counts()
to authenticated;

commit;
