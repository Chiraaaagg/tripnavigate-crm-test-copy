import { CONFLICT_STATES } from '@/lib/sqlstate';

/**
 * Supplier payment approval (issues batch 3, contract-batch3-payments.md,
 * owner-approved 16 December 2026). SHARED CONTRACT: frozen before the
 * parallel work; implementers A (database), B (Accounts and money module) and
 * C (Purchase, Manager, supplier and Flight screens) code against these names
 * and shapes. Change only through the lead.
 *
 * For Purchase tasks (hotel, transfer, activity) only, while the switch
 * supplier_payment_approval is On (with payments_tracking and
 * package_single_approval On): the task holder asks for each payment, the
 * branch Manager approves or returns every request (never their own), Accounts
 * pays from the bank and records it (one or many at once), and the request
 * reads "Paid". The payment itself is one row of supplier_payments_made
 * linked by payment_request_id. Flight and Visa keep recording their own
 * payments. The CRM never sends money.
 *
 * Migrations (implementer A): crm/supabase/migrations/20261218000100_pa_switch.sql
 * to 20261218000500_pa_notices.sql. Every read filters approval_flow = true,
 * so legacy requests (SP-2026-000001) never appear.
 *
 * Amounts are whole paise as decimal digit strings (never JS numbers). No
 * shape here carries a selling price, margin, customer payment or customer
 * money figure. Full bank account numbers reach Accounts only.
 */

export type Paise = string;

// ---------------------------------------------------------------------------
// Limits and fixed values (mirrors of the database rules)
// ---------------------------------------------------------------------------

/** Supplier's bill and payment proof: the supplier-money bucket, PDF/JPG/PNG/WebP, at most 4 MB. */
export const PA_BUCKET = 'supplier-money';
export const PA_FILE_MAX_BYTES = 4 * 1024 * 1024;
export const PA_FILE_ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp';
/** Largest amount the database takes: 15 paise digits. */
export const PA_MAX_PAISE = 999_999_999_999_999n;
export const PA_NOTE_MAX = 500;
export const PA_REFERENCE_MIN = 4;
export const PA_REFERENCE_MAX = 120;
/** Bulk recording: at most this many requests in one action (too_many_rows above). */
export const PA_BULK_MAX = 50;
/** Manager's return reason (shared reason dialog). */
export const PA_RETURN_REASON_MIN = 10;
export const PA_RETURN_REASON_MAX = 500;
/** Accounts' "Cancel this entry" reason (supplier_payment_made_void). */
export const PA_VOID_REASON_MIN = 10;
export const PA_VOID_REASON_MAX = 300;
/** The Paid tab reads this many days back (supplier_payments_paid accepts 1 to 365). */
export const PA_PAID_DAYS = 90;
export const PA_PAID_DAYS_MAX = 365;
/** Bank details form. */
export const PA_BANK_HOLDER_MAX = 120;
export const PA_BANK_NAME_MAX = 120;
export const PA_IFSC_PATTERN = /^[A-Z]{4}0[A-Z0-9]{6}$/;
export const PA_ACCOUNT_NUMBER_PATTERN = /^[0-9]{6,18}$/;

// ---------------------------------------------------------------------------
// Enumerations
// ---------------------------------------------------------------------------

export type PaPart = 'deposit' | 'balance' | 'full';
export const PA_PARTS: readonly PaPart[] = ['deposit', 'balance', 'full'];
export const PA_PART_LABEL: Readonly<Record<PaPart, string>> = { deposit: 'Deposit', balance: 'Balance', full: 'Full payment' };

/** Statuses an approval_flow request can have ('verified' is impossible: supplier_payment_requests_flow_shape). */
export type PaRequestStatus = 'pending' | 'approved' | 'returned' | 'cancelled' | 'paid';
export const PA_REQUEST_STATUSES: readonly PaRequestStatus[] = ['pending', 'approved', 'returned', 'cancelled', 'paid'];

/** Who the request waits on now, from the task holder's side. */
export type PaWaitingOn = 'manager' | 'accounts' | 'you';

export type PaCannotAskReason = 'no_final_rate' | 'task_closed' | 'trip_cancelled' | 'nothing_left';

/** The supplier's newest bank details: none typed, typed and not checked, checked. */
export type PaBankState = 'none' | 'to_check' | 'checked';

/** Ways Accounts may pay a request (cash and card are refused for request payments). */
export type PaPayMode = 'bank_transfer' | 'upi' | 'cheque';
export const PA_PAY_MODES: readonly PaPayMode[] = ['bank_transfer', 'upi', 'cheque'];
export const PA_PAY_MODE_LABEL: Readonly<Record<PaPayMode, string>> = { bank_transfer: 'Bank transfer', upi: 'UPI', cheque: 'Cheque' };

export type PaDecision = 'approve' | 'return';

/** Accounts page tabs (?tab=). Legacy values to_approve, to_record, to_verify and all open to_pay. */
export type PaAccountsTab = 'to_pay' | 'paid';
export const PA_ACCOUNTS_TABS: readonly PaAccountsTab[] = ['to_pay', 'paid'];
export const PA_LEGACY_TABS: readonly string[] = ['to_approve', 'to_record', 'to_verify', 'all'];

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

export const PA_ACCOUNTS_PATH = '/app/accounts/supplier-payments';
export const PA_EXPORT_PATH = '/app/accounts/supplier-payments/export';
/**
 * The supplier's bill (supplier_money_evidence). Lead integration: through
 * /app/purchase/files/supplier-money/[id], open to everyone the database lets
 * read it (Purchase, the branch Manager, Accounts), not the Accounts-only
 * /app/accounts/supplier-payments/files/[id] (which stays for older links).
 */
export const paBillHref = (evidenceId: string) => `/app/purchase/files/supplier-money/${evidenceId}`;
/** A request payment's proof (supplier_payment_made_evidence) through the existing Purchase route; the database decides the reader. */
export const paProofHref = (evidenceId: string) => `/app/purchase/files/payment-made/${evidenceId}`;
/** Supplier page, Details tab, bank details card. */
export const paSupplierBankHref = (supplierId: string) => `/app/purchase/suppliers/${supplierId}?tab=details#bank-details`;
export const paTaskHref = (taskId: string) => `/app/purchase/${taskId}#payment-requests`;
/** Anchors. */
export const PA_TASK_CARD_ID = 'payment-requests';
export const PA_BANK_TO_CHECK_ID = 'bank-to-check';
export const PA_BANK_CARD_ID = 'bank-details';

// ---------------------------------------------------------------------------
// Form field names (FormData keys)
// ---------------------------------------------------------------------------

export const PA_FIELD = {
  taskId: 'taskId',
  requestId: 'requestId',
  paymentId: 'paymentId',
  /** The request's row version the screen showed. */
  rowVersion: 'rowVersion',
  expectedCostVersionNo: 'expectedCostVersionNo',
  part: 'part',
  amountRupees: 'amountRupees',
  dueDate: 'dueDate',
  note: 'note',
  /** The supplier's bill, uploaded first with uploadSupplierMoneyFileAction (kind proforma). */
  billEvidenceId: 'proformaEvidenceId',
  file: 'file',
  decision: 'decision',
  reason: 'reason',
  paidOn: 'paidOn',
  paymentMode: 'paymentMode',
  reference: 'reference',
  proofEvidenceId: 'proofEvidenceId',
  /** The approved amount the screen showed (paise); the database refuses amount_mismatch. */
  amountPaise: 'amountPaise',
  /** A payment made row (void). */
  paymentMadeId: 'paymentMadeId',
  supplierId: 'supplierId',
  revisionNo: 'revisionNo',
  accountHolder: 'accountHolder',
  bankName: 'bankName',
  ifsc: 'ifsc',
  accountNumber: 'accountNumber',
  accountNumberAgain: 'accountNumberAgain',
  /** Bulk: number of rows posted (row[0] .. row[count-1]). */
  rowCount: 'rowCount',
} as const;

/** Keys of one bulk row; posted as row[i].<key> (i from 0). */
export type PaBulkRowKey = 'paymentId' | 'rowVersion' | 'amountPaise' | 'paidOn' | 'paymentMode' | 'reference' | 'proofEvidenceId';
export const paRowField = (index: number, key: PaBulkRowKey) => `row[${index}].${key}`;

// ---------------------------------------------------------------------------
// Refusals: token -> SQLSTATE(s). The message of every refusal is exactly the token.
// ---------------------------------------------------------------------------

export type PaymentApprovalErrorCode =
  // New in this batch (contract 6.9).
  | 'approval_required'
  | 'switch_dependency'
  | 'reference_required'
  | 'amount_mismatch'
  | 'too_many_rows'
  // Reused with their existing meaning.
  | 'feature_off'
  | 'not_authorized'
  | 'not_self_approval'
  | 'not_found'
  | 'invalid_input'
  | 'date_invalid'
  | 'evidence_rejected'
  // Review fix: the proof file belongs to an earlier (cancelled) payment of the request.
  | 'proof_used'
  | 'already_decided'
  | 'already_voided'
  | 'version_changed'
  | 'duplicate_request'
  | 'bank_details_on_hold'
  | 'over_agreed_cost'
  | 'not_ready'
  | 'over_budget'
  | 'go_ahead_missing'
  | 'booking_request_not_sent'
  | 'trip_cancelled'
  | 'change_in_progress'
  | 'service_removed'
  | 'payment_in_progress'
  | 'task_closed'
  | 'environment_unset'
  | 'not_configured'
  | 'settings_busy';

export const PA_ERROR_STATES: Readonly<Record<PaymentApprovalErrorCode, string | readonly string[]>> = {
  approval_required: '55000',
  switch_dependency: '55000',
  reference_required: '22023',
  amount_mismatch: '22023',
  too_many_rows: '22023',
  feature_off: '55000',
  not_authorized: '42501',
  not_self_approval: '42501',
  not_found: 'P0002',
  invalid_input: '22023',
  date_invalid: '22023',
  evidence_rejected: '22023',
  proof_used: '22023',
  already_decided: '55000',
  already_voided: '55000',
  version_changed: CONFLICT_STATES,
  duplicate_request: ['23505', ...CONFLICT_STATES],
  bank_details_on_hold: '55000',
  over_agreed_cost: '55000',
  not_ready: '55000',
  over_budget: '55000',
  go_ahead_missing: '55000',
  booking_request_not_sent: '55000',
  trip_cancelled: '55000',
  change_in_progress: '55000',
  service_removed: '55000',
  payment_in_progress: '55000',
  task_closed: '55000',
  environment_unset: '55000',
  not_configured: '55000',
  settings_busy: '55P03',
};

export type PaFailureCode = PaymentApprovalErrorCode | 'upload_failed' | 'session';

/** The shared refusal wording ("others from the shared map"). Screen-specific overrides follow. */
export const PA_ERROR_TEXT: Readonly<Record<PaFailureCode, string>> = {
  approval_required: 'Payments for this task go through a payment request. Ask for payment above.',
  switch_dependency: 'Turn on payments made tracking and one approval per package first.',
  reference_required: 'Enter the bank reference (4 to 120 characters).',
  amount_mismatch: 'The approved amount changed. Reload the page.',
  too_many_rows: 'Record at most 50 payments at a time.',
  feature_off: 'New payment requests are switched off.',
  not_authorized: 'You cannot do this.',
  not_self_approval: 'Your own request. Another Manager decides.',
  not_found: 'This payment request was not found.',
  invalid_input: 'Check the highlighted fields.',
  date_invalid: 'Enter the date it was paid: today or earlier.',
  evidence_rejected: 'Upload a PDF, JPG, PNG or WebP file of at most 4 MB.',
  proof_used: 'This proof file belongs to the cancelled payment. Upload the proof again to record this payment.',
  already_decided: 'This payment was already recorded or returned. The page now shows the latest.',
  already_voided: 'This entry is already cancelled.',
  version_changed: 'Someone changed this request. The page now shows the latest.',
  duplicate_request: 'This was already sent with different details. Please start again.',
  bank_details_on_hold: 'This supplier’s bank details are not checked yet.',
  over_agreed_cost: 'This is more than what is left of the agreed cost.',
  not_ready: 'This part cannot be asked for yet. Balance and full payment come after the supplier confirms.',
  over_budget: 'The cost is above budget. It needs the Manager’s approval first.',
  go_ahead_missing: 'Accounts has not approved the package yet.',
  booking_request_not_sent: 'Send the booking request to the supplier first.',
  trip_cancelled: 'The trip was cancelled. Ask the Manager to return this request.',
  change_in_progress: 'A booking change is in progress on this service.',
  service_removed: 'This service was cancelled or removed.',
  payment_in_progress: 'A payment request is waiting or approved. The final rate cannot change until it is paid or returned.',
  task_closed: 'This service was cancelled or removed.',
  environment_unset: 'The CRM is not set up for this yet. Ask the Super Admin.',
  not_configured: 'The CRM is not set up for this yet. Ask the Super Admin.',
  settings_busy: 'Someone else is changing settings. Please try again.',
  upload_failed: 'The file did not upload. Please try again.',
  session: 'Your session ended. Please sign in again.',
};

/** Purchase "Ask for payment" (8.1): overrides of the shared wording. */
export const PA_ASK_ERROR_TEXT: Readonly<Partial<Record<PaFailureCode, string>>> = {
  feature_off: 'New payment requests are switched off.',
  version_changed: 'The final rate changed. The page now shows the latest.',
  trip_cancelled: 'The trip was cancelled.',
};

/** Accounts "Record payment(s)" (8.3): overrides of the shared wording. */
export const PA_PAY_ERROR_TEXT: Readonly<Partial<Record<PaFailureCode, string>>> = {
  version_changed: 'Someone changed this request. The page now shows the latest.',
  trip_cancelled: 'The trip was cancelled. Ask the Manager to return this request.',
};

export type PaErrorScreen = 'ask' | 'pay' | 'shared';

export function paErrorText(code: PaFailureCode, screen: PaErrorScreen = 'shared'): string {
  const own = screen === 'ask' ? PA_ASK_ERROR_TEXT[code] : screen === 'pay' ? PA_PAY_ERROR_TEXT[code] : undefined;
  return own ?? PA_ERROR_TEXT[code];
}

export const PA_UNKNOWN_OUTCOME_TEXT = 'We could not confirm this. Reload the page to check before trying again.';

/** The two setter refusals (section 4), shown by Settings (lead). */
export const PA_SWITCH_DEPENDENCY_TEXT = {
  turnOn: 'Turn on payments made tracking and one approval per package first.',
  turnOff: 'Turn off supplier payment approval first.',
} as const;

// ---------------------------------------------------------------------------
// Action results
// ---------------------------------------------------------------------------

export type PaActionResult<T> =
  | {
      ok: true;
      data: T;
      message: string;
      /**
       * Recording: this payment was the last live one and approval is Off, so the Accounts page has closed. The
       * action does not refresh the open page (it would answer "not found" mid-action); the page shows the
       * confirmation and says it has closed. A fresh visit answers "not found".
       */
      closed?: boolean;
    }
  | {
      ok: false;
      code: PaFailureCode;
      message: string;
      /** What the person typed, returned so a refused form can show it again. */
      values?: Record<string, string>;
      /** The input to highlight (the database's hint, for example reference or paidOn). */
      field?: string;
      /** Bulk recording: the refused row's position as sent, from 1 (database hint row:<n>[:field]). */
      row?: number;
    };

// ---------------------------------------------------------------------------
// Command results
// ---------------------------------------------------------------------------

export type PaOutcome = 'created' | 'existing';

/** supplier_payment_request_create / _resubmit. */
export interface PaRequestCreated {
  outcome: PaOutcome;
  id: string;
  refNo: string;
  route: 'manager';
  status: PaRequestStatus;
}

/** supplier_payment_decide / supplier_payment_request_cancel. */
export interface PaRequestDecided {
  outcome: PaOutcome;
  id: string;
  status: string;
  rowVersion: number;
}

/** supplier_payment_request_pay. */
export interface PaRequestPaid {
  outcome: PaOutcome;
  id: string;
  refNo: string;
  status: 'paid';
  rowVersion: number;
  paymentMadeId: string;
}

/** supplier_payment_requests_pay_bulk. */
export interface PaBulkPaid {
  outcome: PaOutcome;
  count: number;
  payments: Array<{ id: string; refNo: string; rowVersion: number; paymentMadeId: string }>;
}

/** supplier_payment_request_proof_begin. */
export interface PaProofBegun {
  outcome: PaOutcome;
  evidenceId: string;
  objectPath: string;
}

/** supplier_payment_made_void on a request payment. */
export interface PaPaymentVoided {
  outcome: 'updated' | 'existing';
  id: string;
  rowVersion: number;
}

/** supplier_add_beneficiary. */
export interface PaBankAdded {
  revisionId: string;
  revisionNo: number;
  created: boolean;
}

/** supplier_approve_beneficiary. */
export interface PaBankChecked {
  revisionNo: number;
  status: 'approved';
  outcome: PaOutcome;
}

/** p_fields of the create and resubmit commands (camelCase, exactly these keys). */
export interface PaAskFields {
  expectedCostVersionNo: number;
  part: PaPart;
  amountPaise: Paise;
  dueDate: string | null;
  note: string | null;
  /** Optional under approval: a stored proforma file of this task. */
  proformaEvidenceId?: string;
}

/** p_fields of supplier_payment_request_pay. */
export interface PaPayFields {
  paidOn: string;
  paymentMode: PaPayMode;
  reference: string;
  proofEvidenceId?: string;
  amountPaise?: Paise;
}

/** One element of p_rows of supplier_payment_requests_pay_bulk. */
export interface PaBulkRow extends PaPayFields {
  paymentId: string;
  expectedRowVersion: number;
}

/** p_fields of supplier_add_beneficiary. */
export interface PaBankFields {
  accountHolder: string;
  bankName: string;
  ifsc: string;
  accountNumber: string;
}

// ---------------------------------------------------------------------------
// Read shapes (6.5 to 6.7)
// ---------------------------------------------------------------------------

/** One request in supplier_payment_requests_for_task (newest first). Never customer money, bank values or proof ids. */
export interface PaTaskRequest {
  id: string;
  refNo: string;
  rowVersion: number;
  part: PaPart;
  amountPaise: Paise;
  dueDate: string | null;
  note: string | null;
  status: PaRequestStatus;
  waitingOn: PaWaitingOn | null;
  /** Approved and the supplier's newest bank details are not checked. */
  bankToCheck: boolean;
  returnReason: string | null;
  billEvidenceId: string | null;
  requestedByName: string | null;
  requestedAt: string;
  decidedByName: string | null;
  decidedAt: string | null;
  /** From the linked, non-voided payment made. */
  paidOn: string | null;
  /** Ref no of the request that re-sent this returned one. */
  resubmittedAs: string | null;
  /** Cancelled rows (lead note: added for the "Cancelled by <name> on <day>." line; null when the read does not send them). */
  cancelledByName?: string | null;
  cancelledAt?: string | null;
  canCancel: boolean;
  canResubmit: boolean;
}

/** public.supplier_payment_requests_for_task(p_task_id). */
export interface PaTaskRequests {
  /** authz.pa_effective(). */
  approvalOn: boolean;
  /** approvalOn, or at least one request below: mount the card. */
  show: boolean;
  /** approvalOn and the caller may work the open task. */
  canAsk: boolean;
  cannotAskReason: PaCannotAskReason | null;
  costVersionNo: number | null;
  agreedPaise: Paise | null;
  supplierId: string | null;
  supplierName: string | null;
  committedPaise: Paise;
  /** agreed - committed, not below 0; null without a final rate. */
  leftToAskPaise: Paise | null;
  /** Booking confirmed: balance and full payment need it. */
  confirmed: boolean;
  requests: PaTaskRequest[];
}

export interface PaBankAccount {
  accountHolder: string;
  bankName: string;
  accountNumber: string;
  ifsc: string;
}

/** Shared row fields of the Accounts lists. */
export interface PaAccountsRowBase {
  id: string;
  refNo: string;
  rowVersion: number;
  dealId: string;
  dealReference: string;
  branchName: string;
  taskId: string;
  serviceTitle: string;
  serviceType: string;
  supplierId: string;
  supplierName: string;
  part: PaPart;
  amountPaise: Paise;
  dueDate: string | null;
  note: string | null;
  /** "<Deposit|Balance|Full payment> for <serviceTitle>". */
  purpose: string;
  requestedByName: string | null;
  approvedByName: string | null;
  approvedAt: string | null;
  billEvidenceId: string | null;
  bankState: PaBankState;
}

/** Why an approved request cannot be paid now (authz.pa_pay_block): the checks the pay command makes. */
export type PaPayBlock = 'trip_cancelled' | 'version_changed';
export const PA_PAY_BLOCKS: readonly PaPayBlock[] = ['trip_cancelled', 'version_changed'];

/** One row of public.supplier_payments_to_pay(). */
export interface PaToPayRow extends PaAccountsRowBase {
  /** Only when bankState = 'checked' and the row is not blocked. */
  bank: PaBankAccount | null;
  /** Set when the request cannot be paid now; the row carries no bank values then. */
  blockedReason: PaPayBlock | null;
  /** bankState = 'checked' and not blocked. */
  canPay: boolean;
}

export interface PaToPay {
  rows: PaToPayRow[];
  counts: { toPay: number; bankToCheck: number };
}

/** One row of public.supplier_payments_paid(p_days). */
export interface PaPaidRow extends PaAccountsRowBase {
  paymentMadeId: string;
  paymentMadeRowVersion: number;
  paidOn: string;
  paymentMode: PaPayMode;
  reference: string;
  proofEvidenceId: string | null;
  recordedByName: string | null;
  recordedAt: string;
  canVoid: boolean;
}

/** public.supplier_payments_paid(p_days): newest first, at most 500. */
export interface PaPaid {
  rows: PaPaidRow[];
}

export interface PaExportRow {
  refNo: string;
  dealReference: string;
  supplierName: string;
  accountHolder: string;
  bankName: string;
  accountNumber: string;
  ifsc: string;
  amountPaise: Paise;
  dueDate: string | null;
  purpose: string;
}

/** public.supplier_payments_export_rows(p_request_id). */
export interface PaExport {
  exportedAt: string;
  rows: PaExportRow[];
  /** Approved requests left out because the supplier's bank details are not checked. */
  heldBack: number;
}

/** public.supplier_payment_counts(). A key is null when it is not for the caller. */
export interface SupplierPaymentCounts {
  approvalOn: boolean;
  /** approvalOn, or a pending or approved approval_flow request exists where the caller holds a role. */
  open: boolean;
  accountsToPay: number | null;
  accountsBankToCheck: number | null;
  purchaseReturned: number | null;
  purchaseReturnedTaskId: string | null;
  managerToApprove: number | null;
}

/** public.supplier_bank_card(p_supplier_id); null for a caller who may not read the supplier, or a flight-only supplier. */
export interface PaBankCard {
  /** The bank gate is open for this supplier: show the card. */
  open: boolean;
  state: PaBankState;
  revisionNo: number | null;
  accountHolder: string | null;
  bankName: string | null;
  ifsc: string | null;
  accountLast4: string | null;
  /** Full number for Accounts only; null for everyone else. */
  accountNumber: string | null;
  addedByName: string | null;
  addedAt: string | null;
  checkedByName: string | null;
  checkedAt: string | null;
  /** Approved approval_flow requests for this supplier; Accounts and Manager only, else null. */
  waitingPayments: number | null;
  /** The caller typed the newest revision (lead note: optional; when absent the screen infers it from can.check). */
  typedByYou?: boolean;
  can: { add: boolean; check: boolean };
}

/** One row of manager_approvals_kept().supplierPayments (pending requests, the Manager's branch, oldest first, at most 50). */
export interface ManagerSupplierPaymentRow {
  id: string;
  refNo: string;
  rowVersion: number;
  dealId: string;
  dealReference: string;
  taskId: string;
  serviceTitle: string;
  serviceType: string;
  supplierName: string;
  part: PaPart;
  amountPaise: Paise;
  agreedCostPaise: Paise | null;
  alreadyPaidPaise: Paise;
  dueDate: string | null;
  note: string | null;
  billEvidenceId: string | null;
  /** Information only; blocks nothing. Never a figure. */
  customerMoneyCovers: boolean;
  requestedByName: string | null;
  requestedAt: string;
  /** Not the caller's own request, and the caller is the branch Manager who may decide. */
  canDecide: boolean;
  /** Why canDecide is false (authz.pa_manager_cannot_decide); null when the caller may decide. */
  cannotDecideReason: PaCannotDecideReason | null;
}

export type PaCannotDecideReason = 'own_request' | 'holds_purchase' | 'finance_gate' | 'not_branch_manager';
export const PA_CANNOT_DECIDE_REASONS: readonly PaCannotDecideReason[] = ['own_request', 'holds_purchase', 'finance_gate', 'not_branch_manager'];

// ---------------------------------------------------------------------------
// Text (section 8). Normal English, no em dashes.
// ---------------------------------------------------------------------------

/** 8.1 Purchase task, Work tab: card "Payment requests". */
export const PA_TASK_TEXT = {
  title: 'Payment requests',
  description: 'Ask for each payment. The branch Manager approves it, then Accounts pays the supplier.',
  agreed: 'Agreed cost',
  committed: 'Asked or paid so far',
  left: 'Left to ask for',
  notKnown: 'Not known yet',
  ask: 'Ask for payment',
  drawerTitle: 'Ask for payment',
  paidTo: 'Paid to',
  part: 'Part',
  amount: 'Amount (₹)',
  payBy: 'Pay by',
  note: 'Note for the Manager and Accounts',
  bill: 'Supplier’s bill (optional)',
  billHint: 'PDF, JPG, PNG or WebP, at most 4 MB.',
  partHint: 'Balance and full payment can be asked for after the supplier confirms.',
  submit: 'Send to the branch Manager',
  pending: 'Sending…',
  footNote: 'Nothing is paid yet. The CRM does not send money.',
  empty: 'No payment asked for yet.',
  switchedOff: 'New payment requests are switched off. The requests below still finish.',
  cancel: 'Cancel request',
  cancelTitle: 'Cancel this payment request?',
  cancelEffect: 'Nothing was paid.',
  cancelConfirm: 'Cancel request',
  goBack: 'Go back',
  resubmit: 'Change and send again',
  openSupplier: 'Open the supplier',
  done: 'Sent to the branch Manager. Nothing is paid yet.',
  cancelled: 'Payment request cancelled. Nothing was paid.',
  replay: 'This was already sent. Nothing changed.',
} as const;

/** "<service> · <Deal reference>" under the drawer title. */
export const paDrawerDescription = (service: string, dealReference: string) => `${service} · ${dealReference}`;

export const PA_CANNOT_ASK_TEXT: Readonly<Record<PaCannotAskReason, string>> = {
  no_final_rate: 'Set the final rate first.',
  task_closed: 'This service was cancelled or removed.',
  trip_cancelled: 'The trip was cancelled.',
  nothing_left: 'The whole agreed cost is already asked for or paid.',
};

/** Row badge and line per status (8.1). Day and name are filled by the screen. */
export const PA_STATUS_TEXT = {
  pending: { badge: 'Waiting for the branch Manager', line: (name: string, day: string) => `Asked by ${name} on ${day}.` },
  approved: { badge: 'Approved, Accounts will pay', line: (name: string, day: string) => `Approved by ${name} on ${day}.` },
  approvedBankToCheck: {
    badge: 'Approved, bank details to check',
    line: 'Accounts cannot pay until the supplier’s bank details are checked.',
  },
  paid: { badge: (day: string) => `Paid on ${day}`, line: 'The payment is listed under Payments made.' },
  returned: { badge: 'Returned', line: (reason: string) => `Reason: ${reason}`, sentAgain: (ref: string) => `Sent again as ${ref}.` },
  cancelled: { badge: 'Cancelled', line: (name: string, day: string) => `Cancelled by ${name} on ${day}.` },
} as const;

/** "SP-2026-000123 · Deposit · ₹25,000.00 · pay by 18 Dec 2026". */
export function paRequestLine(refNo: string, part: PaPart, amount: string, payBy: string | null): string {
  return [refNo, PA_PART_LABEL[part], amount, payBy ? `pay by ${payBy}` : null].filter(Boolean).join(' · ');
}

/** "Payments made" card (frozen file, PA slice). */
export const PA_PAYMENTS_MADE_TEXT = {
  requestSuffix: (refNo: string) => ` · request ${refNo}`,
  accountsRecords: 'Accounts records these payments after the Manager approves a request.',
} as const;

/** 8.2 Manager, Approvals: group "Supplier payments". */
export const PA_MANAGER_TEXT = {
  heading: 'Supplier payments',
  columns: ['Request', 'Deal', 'Supplier and service', 'Part', 'Amount', 'Agreed cost', 'Already paid', 'Customer money', 'Asked by', 'Decision'],
  covers: 'Covers this',
  notCovers: 'Does not cover this yet',
  approve: 'Approve',
  ret: 'Return',
  returnTitle: 'Return this payment request?',
  returnReason: 'Reason for Purchase',
  returnConfirm: 'Return request',
  ownRequest: 'Your own request. Another Manager decides.',
  // Review fix: the reason behind a false canDecide (authz.pa_manager_cannot_decide).
  cannotDecide: {
    own_request: 'Your own request. Another Manager decides.',
    holds_purchase: 'You also hold Purchase, so another Manager decides.',
    finance_gate: 'Money actions are not set up for this Deal, so it cannot be decided here yet.',
    not_branch_manager: 'Only a Manager of this branch decides.',
  },
  cannotDecideOther: 'Another Manager decides.',
  bill: 'Supplier’s bill',
  approved: 'Payment approved. Accounts pays the supplier and records it.',
  returned: 'Payment request returned with your reason.',
  nothing: 'supplier payments',
} as const;

/** 8.3 Accounts: Supplier payments page. */
export const PA_ACCOUNTS_TEXT = {
  eyebrow: 'Accounts',
  title: 'Supplier payments',
  description: 'Payments the branch Manager has approved. Pay them from the bank, then record them here. The CRM does not send money.',
  tabsLabel: 'Supplier payment lists',
  tabToPay: (n: number) => `To pay (${n})`,
  tabPaid: 'Paid',
  search: 'Search',
  searchPlaceholder: 'Deal, request or supplier',
  download: 'Download for Excel',
  downloadHint: 'A CSV file that opens in Excel. Suppliers whose bank details are not checked, and requests that cannot be paid now, are left out.',
  recordSelected: 'Record payments',
  recordN: (n: number) => (n === 1 ? 'Record 1 payment' : `Record ${n} payments`),
  columns: { select: 'Select', request: 'Request', deal: 'Deal', supplier: 'Supplier', for: 'For', amount: 'Amount', payBy: 'Pay by', bank: 'Bank details', action: 'Action' },
  selectRow: (refNo: string) => `Select ${refNo}`,
  accountShort: (n: string) => `A/c ${n}`,
  ifscShort: (c: string) => `IFSC ${c}`,
  bankToCheck: 'Bank details to check',
  checkBank: 'Check bank details',
  noBank: 'No bank details yet',
  noBankLine: 'Purchase adds them on the supplier page.',
  // Review fix: an approved request the pay command would refuse (authz.pa_pay_block).
  blocked: 'Do not pay',
  blockedLine: {
    trip_cancelled: 'The trip was cancelled after approval. The Manager can return this request.',
    version_changed: 'The agreed cost or go-ahead changed after approval. The Manager can return this request.',
  },
  recordOne: 'Record payment',
  showDetails: 'Show details',
  note: 'Note',
  askedBy: 'Asked by',
  approvedBy: 'Approved by',
  bill: 'Supplier’s bill',
  bankNotice: (n: number) =>
    `${n === 1 ? '1 supplier has' : `${n} suppliers have`} bank details to check. Their payments are not in the download and cannot be recorded yet.`,
  emptyTitle: 'Nothing to pay',
  emptyText: 'Payments approved by the branch Manager appear here.',
  noMatch: 'No payment matches your search.',
  closedLine: 'Nothing is left to pay, so this page has closed.',
  closedLink: 'Go to the CRM home page',
} as const;

/** 8.3 Record payments dialog (single and bulk). */
export const PA_RECORD_TEXT = {
  titleOne: 'Record payment',
  titleN: (n: number) => (n === 1 ? 'Record payment' : `Record ${n} payments`),
  intro: 'Record only what has already left the bank. The amount is the approved amount.',
  paidOn: 'Paid on',
  paidBy: 'Paid by',
  choose: 'Choose',
  applyAll: 'Apply to all rows',
  amount: 'Amount',
  reference: 'Bank reference',
  referenceHint: 'UTR, transaction or cheque number',
  proof: 'Proof file (optional)',
  confirmOne: 'Record payment',
  confirmN: (n: number) => (n === 1 ? 'Record payment' : `Record ${n} payments`),
  pending: 'Recording…',
  cancel: 'Go back',
  rowLegend: (refNo: string, supplier: string) => `${refNo} · ${supplier}`,
  rowError: (n: number, refNo: string, message: string) => `Row ${n} (${refNo}): ${message}`,
  nothingSaved: 'Nothing was recorded. Fix the row and try again.',
  doneOne: 'Payment recorded.',
  doneN: (n: number) => (n === 1 ? 'Payment recorded.' : `${n} payments recorded.`),
  replay: 'Already recorded. Nothing changed.',
  dateMissing: 'Enter the date it was paid: today or earlier.',
  modeMissing: 'Choose how it was paid.',
  referenceMissing: 'Enter the bank reference (4 to 120 characters).',
  fileTooBig: 'Upload a PDF, JPG, PNG or WebP file of at most 4 MB.',
} as const;

/** 8.3 Paid tab. */
export const PA_PAID_TEXT = {
  columns: { request: 'Request', deal: 'Deal', supplier: 'Supplier', for: 'For', amount: 'Amount', paidOn: 'Paid on', paidBy: 'Paid by', reference: 'Reference', recordedBy: 'Recorded by', proof: 'Proof', action: 'Action' },
  proofFile: 'Proof file',
  none: 'None',
  voidTrigger: 'Cancel this entry',
  voidTitle: 'Cancel this recorded payment?',
  voidEffect: 'Use this only when the payment was recorded by mistake. The request goes back to To pay.',
  voidReason: 'Reason',
  voidHint: '10 to 300 characters. The entry stays in the list of payments made, marked cancelled.',
  voidConfirm: 'Cancel entry',
  voided: 'Entry cancelled. The request is back under To pay.',
  subLine: 'Payments recorded in the last 90 days.',
  empty: 'No payment recorded in the last 90 days.',
} as const;

/** 8.4 Supplier page: "Bank details" card. */
export const PA_BANK_TEXT = {
  title: 'Bank details',
  none: 'No bank details yet.',
  toCheckBadge: 'To check by Accounts',
  typedBy: (name: string, day: string) => `Typed by ${name} on ${day}.`,
  checkedBadge: 'Checked',
  checkedBy: (name: string, day: string) => `Checked by ${name} on ${day}.`,
  holder: 'Account holder',
  bank: 'Bank',
  ifsc: 'IFSC',
  accountNumber: 'Account number',
  ending: (last4: string) => `ending ${last4}`,
  add: 'Add bank details',
  change: 'Change bank details',
  holderField: 'Account holder name',
  bankField: 'Bank name',
  ifscField: 'IFSC',
  accountField: 'Account number',
  accountAgainField: 'Account number again',
  formNote: 'Accounts checks new details before any payment. Changing them puts payments to this supplier on hold until they are checked again.',
  save: 'Save bank details',
  saving: 'Saving…',
  ifscInvalid: 'Enter a valid IFSC (for example HDFC0001234).',
  accountInvalid: 'Enter the account number: 6 to 18 digits.',
  accountMismatch: 'The two account numbers do not match.',
  holderMissing: 'Enter the account holder name.',
  bankMissing: 'Enter the bank name.',
  check: 'Mark as checked',
  checkTitle: 'Mark these bank details as checked?',
  checkEffect: 'Check them against the supplier’s cancelled cheque or bank letter first.',
  checkConfirm: 'Mark as checked',
  goBack: 'Go back',
  typedByYou: 'Typed by you. Another person in Accounts checks them.',
  waiting: (n: number) => (n === 1 ? '1 approved payment waits for this check.' : `${n} approved payments wait for this check.`),
  saved: 'Bank details saved. Accounts will check them.',
  checked: 'Bank details checked.',
} as const;

/** 8.5 Flight task layout (screens only). */
export const PA_FLIGHT_TEXT = {
  ticketDetails: 'Ticket details',
  farePayment: 'Fare payment',
  foldTitle: 'Fare breakup and supplier invoices',
  whyPayment: 'Record the fare paid to the supplier under “Fare payment”.',
} as const;

/** 8.6 Notices wording (implemented in src/modules/notices/contracts.ts). */
export const PA_NOTICE_TEXT = {
  paymentToApprove: (ref: string) => `Payment request ${ref} waiting for approval`,
  paymentToRecord: (ref: string) => `Payment request ${ref} approved. Pay the supplier, then record it.`,
  paymentPaid: (ref: string) => `Payment request ${ref} paid`,
  bankToCheck: 'Supplier bank details to check',
  bankToCheckOnHold: 'Supplier bank details to check. A payment is waiting.',
} as const;

/** 8.7 Settings, Features (lead). */
export const PA_SETTINGS_TEXT = {
  label: 'Supplier payment approval',
  help: 'Purchase asks for each supplier payment, the branch Manager approves it, then Accounts pays and records it. Flight and Visa keep recording their own payments. Off: each desk records its own payments.',
} as const;

/** Home rows (lead, 9.2). */
export const PA_HOME_TEXT = {
  accountsToPay: 'Supplier payments to pay',
  accountsToPayButton: (n: number) => (n === 1 ? 'Pay 1 payment' : `Pay ${n} payments`),
  accountsBank: 'Supplier bank details to check',
  accountsBankButton: (n: number) => (n === 1 ? 'Check 1 supplier' : `Check ${n} suppliers`),
  purchaseReturned: 'Payment requests returned to you',
  purchaseReturnedButton: 'Open the request',
} as const;
