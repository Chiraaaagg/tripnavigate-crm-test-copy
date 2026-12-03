-- TripNavigate CRM - declutter: payments made to suppliers, reads (DC3, DB-P).
--
-- Plan: build-contract.md section 6.2, dc3-brief.md (DB-P), inspect-desks.md
-- 2.1 and question 4 (frozen 3 December 2026).
--
-- New reads (security definer, empty search_path, execute for authenticated
-- only; amounts as strings of whole paise):
--   public.supplier_payments_made_for_task(p_task_id uuid) returns jsonb
--     { agreedPaise, paidPaise, remainingPaise, canRecord, switchOn, taskClosed,
--       payments: [{ id, rowVersion, taskId, amountPaise, paymentMode, paidOn,
--                    payee, supplierId, reference, proofEvidenceId, flightBatchId,
--                    recordedBy, recordedAt, voided, voidReason, canVoid }] }
--     Agreed cost (inspect-desks.md question 4 default): Purchase the final
--     rate (authz.purchase_agreed_cost, the newest proposed cost version);
--     Flight the Deal's approved flight budget (authz.flight_deal_budget);
--     Visa the task's fees (government and service fee entries). Null when
--     not known yet. paidPaise leaves out cancelled (voided) entries;
--     remainingPaise = agreed - paid (negative when paid above the agreed cost;
--     null when the agreed cost is not known). For Flight any flight task of
--     the Deal answers for all the Deal's flight payments.
--     Readers: the task's department (active role), the Deal's branch Manager,
--     Accounts, Super Admin. canRecord: switch On and the caller holds the
--     open task.
--   public.supplier_payments_made_for_supplier(p_supplier_id uuid) returns jsonb
--     [{ id, taskId, dealId, dealReference, department, amountPaise, paymentMode,
--        paidOn }], newest first, at most 200, not voided; only rows of
--     departments the viewer may read (same rule as above).
--   public.supplier_payments_made_for_deal(p_deal_id uuid) returns jsonb
--     { paidPaise, payments: [...] } for Accounts, the branch Manager and
--     Super Admin only.
--   public.supplier_payment_made_proof_authorize_download(p_evidence_id uuid) returns jsonb
--     { objectPath, fileName, mime } for the same readers; stored files only;
--     audit supplier.payment_made_proof_viewed.
--   Internal helpers (no grant): authz.spm_can_read(entity, deal, department),
--   authz.spm_agreed_paise(task, department, deal).
--
-- Not behind the switch: the reads answer in both states (with the switch Off
-- there are no rows; switchOn tells the screen to disable the button).
-- Selling price, margin and customer payments are never read here.
--
-- Rollback (forward-only): a NEW migration revoking execute on the reads.
--
-- Apply history: written 3 December 2026; run on no database yet (tests run in
-- CI only, on the public test copy).

begin;
set local lock_timeout = '15s';

-- ===========================================================================
-- 1. Helpers
-- ===========================================================================

-- Who may read payments made of a department on a Deal.
create function authz.spm_can_read(p_entity uuid, p_deal uuid, p_department text) returns boolean
language sql stable security definer set search_path = '' as $$
  select coalesce(authz.session_ok(), false) and p_department in ('purchase', 'flight', 'visa') and coalesce(
    authz.holds_active_role(p_department, p_entity)
    or authz.is_branch_sales_manager(p_deal)
    or authz.holds_active_role('super_admin', p_entity)
    or authz.sm_accounts_sees(p_entity, (select d.is_synthetic from public.deals d where d.id = p_deal)), false)
$$;
comment on function authz.spm_can_read(uuid, uuid, text) is
  'Declutter (DC3): the caller may read payments made of this department on this Deal (department role, branch Manager, Super Admin, Accounts).';

-- The agreed cost of a task (inspect-desks.md question 4 default).
create function authz.spm_agreed_paise(p_task uuid, p_department text, p_deal uuid) returns bigint
language sql stable security definer set search_path = '' as $$
  select case p_department
    when 'purchase' then (select c.amount_paise from authz.purchase_agreed_cost(p_task) c)
    when 'flight' then authz.flight_deal_budget(p_deal)
    when 'visa' then (select sum(c.amount_paise)::bigint from public.department_cost_entries c
                      where c.task_id = p_task and c.department = 'visa' and c.cost_kind in ('government_fee', 'service_fee'))
  end
$$;
comment on function authz.spm_agreed_paise(uuid, text, uuid) is
  'Declutter (DC3): agreed cost for the Payments made card: Purchase final rate, Flight approved Deal budget, Visa total fees. Null when not known.';

revoke all on function authz.spm_can_read(uuid, uuid, text), authz.spm_agreed_paise(uuid, text, uuid)
from public, anon, authenticated, service_role;

-- ===========================================================================
-- 2. Payments made of one task (Flight: of the Deal's flights)
-- ===========================================================================

create function public.supplier_payments_made_for_task(p_task_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_task public.fulfilment_tasks%rowtype;
  v_removed timestamptz;
  v_switch boolean := authz.dc_switch_on('payments_tracking');
  v_agreed bigint;
  v_paid bigint;
  v_rows jsonb;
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

  select coalesce(sum(m.amount_paise) filter (where m.voided_at is null), 0)::bigint,
         coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'rowVersion', m.row_version, 'taskId', m.task_id,
           'amountPaise', m.amount_paise::text, 'paymentMode', m.payment_mode, 'paidOn', m.paid_on,
           'payee', coalesce(s.name, m.payee_name), 'supplierId', m.supplier_id, 'reference', m.reference,
           'proofEvidenceId', m.proof_evidence_id, 'flightBatchId', m.flight_batch_id,
           'recordedBy', sp.display_name, 'recordedAt', m.recorded_at,
           'voided', m.voided_at is not null, 'voidReason', m.void_reason,
           'canVoid', v_switch and m.voided_at is null
                      and (authz.spm_holds_open_task(m.task_id) or coalesce(authz.is_branch_sales_manager(m.deal_id), false)))
           order by m.paid_on desc, m.recorded_at desc), '[]'::jsonb)
  into v_paid, v_rows
  from public.supplier_payments_made m
  left join public.suppliers s on s.id = m.supplier_id
  left join public.staff_profiles sp on sp.user_id = m.recorded_by
  where m.legal_entity_id = v_task.legal_entity_id
    and case when v_task.department = 'flight' then m.deal_id = v_task.deal_id and m.department = 'flight'
             else m.task_id = v_task.id end;

  return jsonb_build_object(
    'agreedPaise', v_agreed::text,
    'paidPaise', v_paid::text,
    'remainingPaise', case when v_agreed is null then null else (v_agreed - v_paid)::text end,
    'canRecord', v_switch and authz.spm_holds_open_task(v_task.id),
    'switchOn', v_switch,
    'taskClosed', v_task.closed_state is not null or v_removed is not null,
    'payments', v_rows);
end;
$$;
comment on function public.supplier_payments_made_for_task(uuid) is
  'Declutter (DC3): the Payments made card of a task (Flight: the Deal''s flights). Readers: department, branch Manager, Accounts, Super Admin.';

-- ===========================================================================
-- 3. Payments made to one supplier (supplier page)
-- ===========================================================================

create function public.supplier_payments_made_for_supplier(p_supplier_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_entity uuid;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select s.legal_entity_id into v_entity from public.suppliers s where s.id = p_supplier_id;
  if v_entity is null or not (authz.holds_active_role('purchase', v_entity) or authz.holds_active_role('flight', v_entity)
      or authz.holds_active_role('visa', v_entity) or authz.holds_active_role('manager', v_entity)
      or authz.holds_active_role('super_admin', v_entity) or authz.can_accounts(v_entity)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'id', x.id, 'taskId', x.task_id, 'dealId', x.deal_id, 'dealReference', x.reference,
             'department', x.department, 'amountPaise', x.amount_paise::text, 'paymentMode', x.payment_mode,
             'paidOn', x.paid_on) order by x.paid_on desc, x.recorded_at desc)
    from (
      select m.id, m.task_id, m.deal_id, d.reference, m.department, m.amount_paise, m.payment_mode, m.paid_on, m.recorded_at
      from public.supplier_payments_made m
      join public.deals d on d.id = m.deal_id
      where m.legal_entity_id = v_entity and m.supplier_id = p_supplier_id and m.voided_at is null
        and authz.spm_can_read(m.legal_entity_id, m.deal_id, m.department)
      order by m.paid_on desc, m.recorded_at desc
      limit 200) x), '[]'::jsonb);
end;
$$;
comment on function public.supplier_payments_made_for_supplier(uuid) is
  'Declutter (DC3): payments made to this supplier (newest 200, not cancelled), only rows of departments the viewer may read.';

-- ===========================================================================
-- 4. Payments made on one Deal (Accounts, Manager, Super Admin)
-- ===========================================================================

create function public.supplier_payments_made_for_deal(p_deal_id uuid) returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare
  v_deal public.deals%rowtype;
  v_paid bigint;
  v_rows jsonb;
begin
  if not coalesce(authz.session_ok(), false) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select * into v_deal from public.deals d where d.id = p_deal_id;
  if v_deal.id is null or not (coalesce(authz.sm_accounts_sees(v_deal.legal_entity_id, v_deal.is_synthetic), false)
      or coalesce(authz.is_branch_sales_manager(v_deal.id), false)
      or authz.holds_active_role('super_admin', v_deal.legal_entity_id)) then
    raise exception 'not_authorized' using errcode = '42501';
  end if;
  select coalesce(sum(m.amount_paise) filter (where m.voided_at is null), 0)::bigint,
         coalesce(jsonb_agg(jsonb_build_object(
           'id', m.id, 'rowVersion', m.row_version, 'taskId', m.task_id, 'department', m.department,
           'amountPaise', m.amount_paise::text, 'paymentMode', m.payment_mode, 'paidOn', m.paid_on,
           'payee', coalesce(s.name, m.payee_name), 'supplierId', m.supplier_id, 'reference', m.reference,
           'proofEvidenceId', m.proof_evidence_id, 'flightBatchId', m.flight_batch_id,
           'recordedBy', sp.display_name, 'recordedAt', m.recorded_at,
           'voided', m.voided_at is not null, 'voidReason', m.void_reason)
           order by m.paid_on desc, m.recorded_at desc), '[]'::jsonb)
  into v_paid, v_rows
  from public.supplier_payments_made m
  left join public.suppliers s on s.id = m.supplier_id
  left join public.staff_profiles sp on sp.user_id = m.recorded_by
  where m.legal_entity_id = v_deal.legal_entity_id and m.deal_id = v_deal.id;
  return jsonb_build_object('paidPaise', v_paid::text, 'payments', v_rows);
end;
$$;
comment on function public.supplier_payments_made_for_deal(uuid) is
  'Declutter (DC3): every payment made on a Deal, for Accounts, the branch Manager and Super Admin.';

-- ===========================================================================
-- 5. Proof file download check (same steps as
--    public.supplier_money_evidence_authorize_download, 20261201000210_flight_money_commands.sql:1150)
-- ===========================================================================

create function public.supplier_payment_made_proof_authorize_download(p_evidence_id uuid) returns jsonb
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
  if v_ev.status <> 'stored' then
    raise exception 'not_found' using errcode = 'P0002';
  end if;
  perform authz.write_audit('supplier.payment_made_proof_viewed', v_ev.legal_entity_id, v_ev.branch_id,
    'fulfilment_task', v_ev.task_id, null, jsonb_build_object('evidenceId', v_ev.id, 'department', v_ev.department));
  return jsonb_build_object('objectPath', v_ev.object_path, 'fileName', v_ev.file_name, 'mime', v_ev.mime);
end;
$$;
comment on function public.supplier_payment_made_proof_authorize_download(uuid) is
  'Declutter (DC3): may the caller download this proof of payment? Returns the storage path for a stored file; audit proof_viewed.';

revoke all on function
  public.supplier_payments_made_for_task(uuid),
  public.supplier_payments_made_for_supplier(uuid),
  public.supplier_payments_made_for_deal(uuid),
  public.supplier_payment_made_proof_authorize_download(uuid)
from public, anon, authenticated, service_role;
grant execute on function
  public.supplier_payments_made_for_task(uuid),
  public.supplier_payments_made_for_supplier(uuid),
  public.supplier_payments_made_for_deal(uuid),
  public.supplier_payment_made_proof_authorize_download(uuid)
to authenticated;

commit;
