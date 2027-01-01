import { type Actor, type TestDb, resetActor } from '../helpers/db';
import {
  ACC,
  DEAL2,
  HOTEL,
  HOTEL_ITEM,
  type Item,
  MANAGER,
  PURCHASE,
  SALES_B,
  SQL,
  accHelpers,
  rid,
  sha,
  today,
} from './acc-support';

/**
 * Payment approval (PA), contract crm-issues-2026-12-12/contract-batch3-payments.md
 * (sections 4, 6 and 10.1): shared scenario helpers for tests/db/pa-*.test.ts.
 *
 * Switches (owner SQL; the setter itself is tested in pa-switch):
 *   supplier_payment_approval needs payments_tracking and
 *   package_single_approval, so "approval On" turns all three On.
 *
 * A flow task: package_single_approval On, a hotel booked on DEAL (Delhi) and
 * the package approved by Accounts (accounts_review_approve), Purchase holds
 * the task with a final rate of ₹1,00,000 and its supplier's bank details
 * checked by the Manager, and the booking request sent (the approved package
 * is the go-ahead). No supplier confirmation: a deposit may be asked before.
 *
 * Actors are those of acc-support (synthetic, @example.test):
 *   PURCHASE   Purchase Jodhpur     the task holder and requester
 *   MANAGER    Manager Delhi        branch Manager of DEAL (decides)
 *   ACC        Accounts Jodhpur     pays
 *
 * Every scenario runs inside ONE rolled-back owner transaction (asOwner).
 * Synthetic data only.
 */

export { FIXTURE_USERS as U } from '../helpers/db';

/** Positional signatures of the new and changed commands and reads (contract 6.3 to 6.7). */
export const PA = {
  setting: 'select public.admin_set_workflow_setting($1, $2, $3) as r',
  switchesGet: 'select public.dc_switches_get() as r',
  switchStates: 'select public.dc_switch_states() as r',
  create: 'select public.supplier_payment_request_create($1, $2::jsonb, $3) as r',
  resubmit: 'select public.supplier_payment_request_resubmit($1, $2::jsonb, $3) as r',
  cancel: 'select public.supplier_payment_request_cancel($1, $2, $3) as r',
  decide: 'select public.supplier_payment_decide($1, $2, $3, $4, $5) as r',
  pay: 'select public.supplier_payment_request_pay($1, $2, $3::jsonb, $4) as r',
  payBulk: 'select public.supplier_payment_requests_pay_bulk($1::jsonb, $2) as r',
  proofBegin: 'select public.supplier_payment_request_proof_begin($1, $2, $3, $4, $5, $6) as r',
  proofFinish: 'select public.supplier_payment_made_proof_finish($1, $2) as r',
  proofDownload: 'select public.supplier_payment_made_proof_authorize_download($1) as r',
  record: 'select public.supplier_payment_made_record($1, $2::jsonb, $3) as r',
  void: 'select public.supplier_payment_made_void($1, $2, $3, $4) as r',
  madeForTask: 'select public.supplier_payments_made_for_task($1) as r',
  forTask: 'select public.supplier_payment_requests_for_task($1) as r',
  toPay: 'select public.supplier_payments_to_pay() as r',
  paid: 'select public.supplier_payments_paid($1) as r',
  exportRows: 'select public.supplier_payments_export_rows($1) as r',
  counts: 'select public.supplier_payment_counts() as r',
  bankCard: 'select public.supplier_bank_card($1) as r',
  kept: 'select public.manager_approvals_kept() as r',
  addBank: SQL.supplierBeneficiary,
  checkBank: SQL.supplierApproveBeneficiary,
  costPropose: SQL.costPropose,
  bookingRequestSend: SQL.bookingRequestSend,
} as const;

export const REASON = 'Synthetic reason for the payment approval test';
export const RETURN_REASON = 'Synthetic return: please attach the supplier bill';
export const VOID_REASON = 'Recorded against the wrong request by mistake';
/** The full account number purchaseSupplier() types (acc-support); a leak sentinel. */
export const ACCOUNT_NUMBER = '000011112222';
export const IFSC = 'SYNB0000001';

export type Asked = { outcome: string; id: string; refNo: string; route: string; status: string };
export type Decided = { outcome: string; id: string; status: string; rowVersion: number };
export type Paid = { outcome: string; id: string; refNo: string; status: string; rowVersion: number; paymentMadeId: string };
export type RequestRow = {
  id: string; status: string; route: string; approval_flow: boolean; amount_paise: string; customer_money_paise: string;
  requested_by: string; decided_by: string | null; approved_by: string | null; approved_at: string | null; return_reason: string | null;
  recorded_by: string | null; recorded_at: string | null; paid_on: string | null; payment_mode: string | null; bank_reference: string | null;
  payment_proof_evidence_id: string | null; bank_revision_no: number | null; proforma_evidence_id: string | null; row_version: number;
  ref_no: string; task_id: string; deal_id: string; supplier_id: string; legal_entity_id: string;
};
export type MadeRow = {
  id: string; legal_entity_id: string; task_id: string; deal_id: string; department: string; supplier_id: string | null;
  amount_paise: string; paid_on: string; payment_mode: string; reference: string | null; proof_evidence_id: string | null;
  recorded_by: string; request_id: string; payment_request_id: string | null; voided_at: string | null; row_version: number;
};
export type TaskCard = {
  approvalOn: boolean; show: boolean; canAsk: boolean; cannotAskReason: string | null; costVersionNo: number | null;
  agreedPaise: string | null; supplierId: string | null; supplierName: string | null; committedPaise: string; leftToAskPaise: string | null;
  confirmed: boolean;
  requests: Array<Record<string, unknown> & { id: string; refNo: string; status: string; waitingOn: string | null; bankToCheck: boolean;
    resubmittedAs: string | null; canCancel: boolean; canResubmit: boolean; paidOn: string | null; billEvidenceId: string | null }>;
};
export type MadeCard = {
  agreedPaise: string | null; paidPaise: string; remainingPaise: string | null; canRecord: boolean; approvalOn: boolean; switchOn: boolean;
  taskClosed: boolean;
  payments: Array<Record<string, unknown> & { id: string; amountPaise: string; voided: boolean; canVoid: boolean; rowVersion: number;
    paymentRequestId: string | null; requestRefNo: string | null; proofEvidenceId: string | null; reference: string | null }>;
};
export type PayRow = Record<string, unknown> & { id: string; refNo: string; rowVersion: number; bankState: string; canPay: boolean;
  bank: { accountHolder: string; bankName: string; accountNumber: string; ifsc: string } | null };
export type ToPay = { rows: PayRow[]; counts: { toPay: number; bankToCheck: number } };
export type Counts = { approvalOn: boolean; open: boolean; accountsToPay: number | null; accountsBankToCheck: number | null;
  purchaseReturned: number | null; purchaseReturnedTaskId: string | null; managerToApprove: number | null };
export type BankCard = { open: boolean; state: string; revisionNo: number | null; accountHolder: string | null; bankName: string | null;
  ifsc: string | null; accountLast4: string | null; accountNumber: string | null; addedByName: string | null; checkedByName: string | null;
  waitingPayments: number | null; can: { add: boolean; check: boolean } } | null;
export type Kept = { supplierPayments: Array<Record<string, unknown> & { id: string; canDecide: boolean; customerMoneyCovers: boolean }>;
  counts: { costs: number; fares: number; cancellations: number; changes: number; supplierPayments: number; total: number } } & Record<string, unknown>;

export const askFields = (amount: number | string, extra: Record<string, unknown> = {}) => JSON.stringify({
  expectedCostVersionNo: 1, part: 'deposit', amountPaise: String(amount), dueDate: null, note: null, ...extra });
export const payFields = (over: Record<string, unknown> = {}) => JSON.stringify({
  paidOn: today(), paymentMode: 'bank_transfer', reference: `SYN-UTR-${rid().slice(0, 6)}`, ...over });

export function paHelpers(getDb: () => TestDb) {
  const h = accHelpers(getDb);
  const db = () => getDb();
  const { one, owner } = h;

  /** Owner SQL: the three switches (unnamed ones keep their value). */
  async function switches(s: { tracking?: boolean; pkg?: boolean; approval?: boolean }): Promise<void> {
    await resetActor(db());
    await owner(
      `update public.workflow_settings set
         payments_tracking = coalesce($1, payments_tracking),
         package_single_approval = coalesce($2, package_single_approval),
         supplier_payment_approval = coalesce($3, supplier_payment_approval)
       where id`,
      [s.tracking ?? null, s.pkg ?? null, s.approval ?? null],
    );
  }
  const approvalOn = () => switches({ tracking: true, pkg: true, approval: true });
  const effective = async () => (await owner<{ v: boolean }>('select authz.pa_effective() as v'))[0]!.v;

  /** The real package approval by Accounts (it also checks the billing details). */
  async function approvePackage(versionId: string): Promise<void> {
    const [r] = await owner<{ row_version: number }>(
      'select row_version from public.accounts_booking_reviews where booking_version_id = $1', [versionId]);
    await one(ACC, SQL.reviewApprove, [versionId, r?.row_version ?? 0, rid()]);
  }

  /** Approval On, `hotels` hotels booked on the Deal and the package approved. */
  async function flowDeal(opts: { hotels?: number; budget?: string; deal?: string; actor?: Actor; extra?: Item[] } = {}) {
    await approvalOn();
    const items: Item[] = Array.from({ length: opts.hotels ?? 1 }, (_, i) => ({
      ...HOTEL_ITEM,
      budget: opts.budget ?? HOTEL_ITEM.budget,
      facts: i === 0 ? HOTEL : { ...HOTEL, hotelName: `Synthetic Hotel ${i + 1} (fixture)` },
    }));
    const booked = await h.book([...items, ...(opts.extra ?? [])], { deal: opts.deal, actor: opts.actor });
    await approvePackage(booked.versionId);
    return { booked, hotels: booked.tasks.filter((t) => t.serviceType === 'hotel').map((t) => t.id) };
  }

  /** The holder takes the task, sets the final rate with the supplier's quote and sends the booking request. */
  async function readyTask(task: string, opts: { supplierId?: string; cost?: string; holder?: Actor } = {}): Promise<string> {
    const supplierId = opts.supplierId ?? await h.purchaseSupplier();
    const holder = opts.holder ?? PURCHASE;
    await h.purchaseCost(task, supplierId, opts.cost ?? '10000000', holder);
    await one(holder, PA.bookingRequestSend, [task, 1, 'desk@example.test', [], 'Booking request · SYN · Synthetic', 'Synthetic body.', rid()]);
    return supplierId;
  }

  /** One flow task ready for payment requests (see the header). */
  async function flowTask(opts: { budget?: string; cost?: string; holder?: Actor } = {}) {
    const d = await flowDeal({ budget: opts.budget });
    const task = d.hotels[0]!;
    const supplierId = await readyTask(task, { cost: opts.cost, holder: opts.holder });
    return { ...d, task, supplierId };
  }

  const ask = (task: string, amount: number | string, extra: Record<string, unknown> = {}, actor: Actor = PURCHASE, requestId: string = rid()) =>
    one<Asked>(actor, PA.create, [task, askFields(amount, extra), requestId]);
  const rv = h.paymentRv;
  async function decide(id: string, decision: 'approve' | 'return' = 'approve', actor: Actor = MANAGER, reason: string | null = null) {
    return one<Decided>(actor, PA.decide, [id, decision, decision === 'return' ? (reason ?? RETURN_REASON) : reason, await rv(id), rid()]);
  }
  async function approved(task: string, amount: number | string, actor: Actor = PURCHASE): Promise<Asked> {
    const r = await ask(task, amount, {}, actor);
    await decide(r.id);
    return r;
  }
  async function pay(id: string, over: Record<string, unknown> = {}, actor: Actor = ACC, requestId: string = rid()) {
    return one<Paid>(actor, PA.pay, [id, await rv(id), payFields(over), requestId]);
  }
  const request = async (id: string) => (await owner<{ r: RequestRow }>(
    `select to_jsonb(p) || jsonb_build_object('amount_paise', p.amount_paise::text, 'customer_money_paise', p.customer_money_paise::text) as r
     from public.supplier_payment_requests p where p.id = $1`, [id]))[0]!.r;
  const madeFor = async (id: string) => (await owner<{ r: MadeRow }>(
    `select to_jsonb(m) || jsonb_build_object('amount_paise', m.amount_paise::text) as r
     from public.supplier_payments_made m where m.payment_request_id = $1 order by m.recorded_at, m.id`, [id])).map((x) => x.r);
  const count = async (sql: string, params: unknown[] = []) => (await owner<{ n: number }>(`select count(*)::int as n from (${sql}) x`, params))[0]!.n;

  /** Accounts uploads a proof for an approved request and finishes it (stored). */
  async function requestProof(paymentId: string, actor: Actor = ACC): Promise<string> {
    const ev = await one<{ evidenceId: string; objectPath: string }>(actor, PA.proofBegin,
      [paymentId, 'proof.pdf', 'application/pdf', 2048, sha(), rid()]);
    await owner(`insert into storage.objects (bucket_id, name, metadata) values ('supplier-money', $1, jsonb_build_object('size', 2048::bigint))`,
      [ev.objectPath]);
    await one(actor, PA.proofFinish, [ev.evidenceId, true]);
    return ev.evidenceId;
  }

  /** A supplier whose bank details were typed by Purchase and not checked. */
  async function uncheckedSupplier(): Promise<{ supplierId: string; revisionNo: number }> {
    const { supplierId } = await one<{ supplierId: string }>(PURCHASE, SQL.supplierCreate, [await h.entityId(), JSON.stringify({
      name: `Synthetic Lodge ${rid().slice(0, 8)}`, serviceTypes: ['hotel'], city: 'Synthetic City', contactName: null,
      contactPhone: null, contactEmail: 'lodge@example.test', paymentTerms: null })]);
    const bank = await one<{ revisionNo: number }>(PURCHASE, PA.addBank, [supplierId, rid(), JSON.stringify({
      accountHolder: 'Synthetic Lodge', bankName: 'Synthetic Bank', ifsc: IFSC, accountNumber: '000055556666' })]);
    return { supplierId, revisionNo: bank.revisionNo };
  }

  /** New bank details typed for a supplier (not checked). */
  const typeBank = (supplierId: string, actor: Actor = PURCHASE, accountNumber = '000077778888') =>
    one<{ revisionNo: number; created: boolean }>(actor, PA.addBank, [supplierId, rid(), JSON.stringify({
      accountHolder: 'Synthetic Stays', bankName: 'Synthetic Bank', ifsc: IFSC, accountNumber })]);

  /**
   * A legacy (pre-approval) request: all switches Off, a hotel on `deal` approved by owner SQL, the go-ahead
   * approved by Accounts and a deposit request with a bill (route by amount), left pending.
   */
  async function legacyRequest(opts: { deal?: string; actor?: Actor; amount?: number } = {}) {
    await switches({ tracking: false, pkg: false, approval: false });
    const b = await h.book([HOTEL_ITEM], { deal: opts.deal ?? DEAL2, actor: opts.actor ?? SALES_B });
    await h.approve(b.versionId);
    const task = h.taskOf(b, 'hotel');
    const supplierId = await h.purchaseSupplier();
    await h.purchaseCost(task, supplierId);
    await h.goAhead(task);
    const req = await h.purchaseRequest(task, opts.amount ?? 2_000_000);
    return { task, supplierId, request: req };
  }

  return {
    ...h, switches, approvalOn, effective, approvePackage, flowDeal, readyTask, flowTask, ask, decide, approved, pay, request, madeFor,
    count, requestProof, uncheckedSupplier, typeBank, legacyRequest, rv,
  };
}
