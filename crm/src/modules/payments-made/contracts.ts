import { CONFLICT_STATES } from '@/lib/sqlstate';

/**
 * Payments made to suppliers (declutter DC3, owner-approved 3 December 2026).
 *
 * The task holder records a payment ALREADY MADE outside the CRM (tracking
 * only; the CRM never sends money). Proof is required: a proof file or a
 * payment reference of 4 to 120 characters, at least one (owner answer 9). An
 * entry is never edited or deleted; the holder or the branch Manager may
 * cancel ("void") it with a reason. A payment does not lock the final rate.
 * Everything new acts only while the switch payments_tracking is On.
 *
 * Migrations: crm/supabase/migrations/20261214000300_dc_payments_made_schema.sql,
 * …0310_dc_payments_made_commands.sql, …0320_dc_payments_made_reads.sql.
 * Amounts are whole paise as decimal digit strings (never JS numbers).
 * Readers: the task's department, the branch Manager, Accounts, Super Admin.
 * No shape here carries a selling price, margin or customer payment.
 */

export type Paise = string;

/** Proof files share the private supplier money bucket (path <entity>/<task>/payment-made/<id>). */
export const PAYMENTS_MADE_BUCKET = 'supplier-money';
export const PAYMENTS_MADE_MAX_BYTES = 4 * 1024 * 1024;
export const PAYMENTS_MADE_SIGNED_URL_SECONDS = 60;

/** Largest amount the database takes: 15 paise digits (₹9,999,999,999,999.99). */
export const PAYMENT_MADE_MAX_PAISE = 999_999_999_999_999n;
export const REFERENCE_MAX = 120;
/** A reference counts as proof from this many characters (owner answer 9). */
export const REFERENCE_PROOF_MIN = 4;
export const PAYEE_NAME_MAX = 120;
export const VOID_REASON_MIN = 10;
export const VOID_REASON_MAX = 300;

export type PaymentMadeDepartment = 'purchase' | 'flight' | 'visa';

export type PaymentMadeMode = 'bank_transfer' | 'upi' | 'cheque' | 'cash' | 'card';
export const PAYMENT_MADE_MODES: readonly PaymentMadeMode[] = ['bank_transfer', 'upi', 'cheque', 'cash', 'card'];
export const PAYMENT_MADE_MODE_LABEL: Readonly<Record<PaymentMadeMode, string>> = {
  bank_transfer: 'Bank transfer',
  upi: 'UPI',
  cheque: 'Cheque',
  cash: 'Cash',
  card: 'Card',
};

/** Form field names (FormData keys). */
export const PM_FIELD = {
  taskId: 'taskId',
  requestId: 'requestId',
  supplierId: 'supplierId',
  payeeName: 'payeeName',
  amountRupees: 'amountRupees',
  paidOn: 'paidOn',
  paymentMode: 'paymentMode',
  reference: 'reference',
  proofEvidenceId: 'proofEvidenceId',
  flightBatchId: 'flightBatchId',
  paymentId: 'paymentId',
  rowVersion: 'rowVersion',
  reason: 'reason',
  file: 'file',
} as const;

// ---------------------------------------------------------------------------
// Refusals: token -> SQLSTATE(s). The message of every refusal is exactly the token.
// ---------------------------------------------------------------------------

export type PaymentsMadeErrorCode =
  | 'not_authorized'
  | 'not_task_holder'
  | 'not_found'
  | 'feature_off'
  | 'task_closed'
  | 'already_voided'
  | 'invalid_input'
  | 'supplier_invalid'
  | 'proof_required'
  | 'amount_invalid'
  | 'date_invalid'
  | 'evidence_rejected'
  | 'version_changed'
  | 'duplicate_request'
  // PA (contract batch 3, 6.3): Purchase while supplier payment approval is On asks for payment instead.
  | 'approval_required'
  // PA review fix: a payment request of the task waits or is approved; Accounts pays it.
  | 'payment_request_open';

export const PAYMENTS_MADE_ERROR_STATES: Readonly<Record<PaymentsMadeErrorCode, string | readonly string[]>> = {
  not_authorized: '42501',
  not_task_holder: '42501',
  not_found: 'P0002',
  feature_off: '55000',
  task_closed: '55000',
  already_voided: '55000',
  invalid_input: '22023',
  supplier_invalid: '22023',
  proof_required: '22023',
  amount_invalid: '22023',
  date_invalid: '22023',
  evidence_rejected: '22023',
  version_changed: CONFLICT_STATES,
  duplicate_request: CONFLICT_STATES,
  approval_required: '55000',
  payment_request_open: '55000',
};

export type PaymentsMadeFailureCode = PaymentsMadeErrorCode | 'upload_failed' | 'session';

/** Frozen wording (owner's plain style). */
export const PAYMENTS_MADE_ERROR_TEXT: Readonly<Record<PaymentsMadeFailureCode, string>> = {
  not_authorized: 'You cannot do this.',
  not_task_holder: 'Only the person holding this task can record a payment made.',
  not_found: 'This entry was not found.',
  feature_off: 'Recording payments made is not switched on yet.',
  task_closed: 'This service was cancelled or removed. No new payment can be recorded.',
  already_voided: 'This entry is already cancelled.',
  invalid_input: 'Check the highlighted fields.',
  supplier_invalid: 'Choose an active supplier, or type the name of who was paid.',
  proof_required: 'Add a proof file or a payment reference.',
  amount_invalid: 'Enter the amount paid in rupees, above zero.',
  date_invalid: 'Enter the date it was paid: today or earlier.',
  evidence_rejected: 'Upload a PDF, JPG, PNG or WebP file of at most 4 MB.',
  version_changed: 'Someone changed this entry. The page now shows the latest.',
  duplicate_request: 'This was already sent with different details. Please start again.',
  approval_required: 'Payments for this task go through a payment request. Ask for payment above.',
  payment_request_open: 'A payment request for this task is waiting or approved, and Accounts pays it. Cancel it or have it returned before recording a payment here.',
  upload_failed: 'The file did not upload. Please try again.',
  session: 'Your session ended. Please sign in again.',
};

export const PAYMENTS_MADE_UNKNOWN_OUTCOME_TEXT = 'We could not confirm this. Reload the page to check before trying again.';

export const PAYMENTS_MADE_DONE_TEXT = {
  recorded: 'Payment recorded.',
  voided: 'Entry cancelled.',
  existing: 'Already saved.',
  fileUploaded: 'Proof file uploaded.',
} as const;

/** The note on the drawer. */
export const PAYMENTS_MADE_NOTE = 'Records a payment already made. The CRM does not send money.';
/** The one line under the disabled button while the switch is Off. */
export const PAYMENTS_MADE_OFF_TEXT = 'Recording payments made is not switched on yet.';

// ---------------------------------------------------------------------------
// Read shapes
// ---------------------------------------------------------------------------

export interface PaymentMadeRow {
  id: string;
  rowVersion: number;
  taskId: string;
  amountPaise: Paise;
  paymentMode: PaymentMadeMode;
  paidOn: string;
  payee: string;
  supplierId: string | null;
  reference: string | null;
  proofEvidenceId: string | null;
  flightBatchId: string | null;
  recordedBy: string | null;
  recordedAt: string;
  voided: boolean;
  voidReason: string | null;
  canVoid: boolean;
  /**
   * PA (contract batch 3, 6.6): the payment request this payment finished (recorded by Accounts), else null.
   * Optional in the type so fixtures written before PA still fit; the read always sends both keys.
   */
  paymentRequestId?: string | null;
  /** The request's SP number ("SP-2026-000123"), shown after the date. */
  requestRefNo?: string | null;
}

export interface PaymentsMadeForTask {
  /** Null while the agreed cost is not known (no final rate, no budget, no fees yet). */
  agreedPaise: Paise | null;
  paidPaise: Paise;
  /** agreed - paid; negative when paid above the agreed cost; null with no agreed cost. */
  remainingPaise: string | null;
  canRecord: boolean;
  switchOn: boolean;
  taskClosed: boolean;
  payments: PaymentMadeRow[];
  /**
   * PA: true only for a Purchase task while supplier payment approval is On (Accounts records its payments;
   * canRecord is false). Optional in the type for fixtures written before PA; the read always sends it.
   */
  approvalOn?: boolean;
}

export interface PaymentMadeSupplierRow {
  id: string;
  taskId: string;
  dealId: string;
  dealReference: string;
  department: PaymentMadeDepartment;
  amountPaise: Paise;
  paymentMode: PaymentMadeMode;
  paidOn: string;
}

export interface PaymentMadeDealRow extends Omit<PaymentMadeRow, 'canVoid' | 'paymentRequestId' | 'requestRefNo'> {
  department: PaymentMadeDepartment;
}

export interface PaymentsMadeForDeal {
  paidPaise: Paise;
  payments: PaymentMadeDealRow[];
}

/** Badge of the card. */
export type PaymentsMadeBadge = 'nothing_paid' | 'part_paid' | 'paid_in_full';
export const PAYMENTS_MADE_BADGE_TEXT: Readonly<Record<PaymentsMadeBadge, string>> = {
  nothing_paid: 'Nothing paid yet',
  part_paid: 'Part paid',
  paid_in_full: 'Paid in full',
};

// ---------------------------------------------------------------------------
// Action results
// ---------------------------------------------------------------------------

export type PaymentsMadeActionResult<T> =
  | { ok: true; data: T; message: string }
  | {
      ok: false;
      code: PaymentsMadeFailureCode;
      message: string;
      /** What the person typed, returned so a refused form can show it again. */
      values?: Record<string, string>;
      /** The input to highlight (the database's hint for invalid_input and the field refusals). */
      field?: string;
    };

export interface PaymentMadeSaved {
  /** 'created' for a new entry, 'updated' for a cancel (supplier_payment_made_void), 'existing' for a replayed request. */
  outcome: 'created' | 'updated' | 'existing';
  id: string;
  rowVersion: number;
}
