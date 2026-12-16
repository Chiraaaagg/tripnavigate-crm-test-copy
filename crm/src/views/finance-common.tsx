import type { ReactNode } from 'react';
import { StatusPill, type StatusTone } from '@/components/StatusPill';
import { PageHeader } from '@/components/ui/page-header';
import {
  ACTION_BLOCK_TEXT,
  type ActionBlock,
  CASH_PROOF_TEXT,
  type BillingStatus,
  type DestinationKind,
  FINANCE_DISCLAIMER,
  FINANCE_ERROR_TEXT,
  type FinanceEvidenceKind,
  type MoneySummary,
  type Paise,
  RECEIPT_STATUS_LABEL,
  type ReceiptMode,
  type ReceiptStatus,
  type ReceiptEvidenceView,
  type RejectionKind,
  type ReversalKind,
  type ReviewStatus,
} from '@/modules/finance/contracts';

/*
 * Phase 5A Accounts: shared pieces used by server views and client forms.
 * No server-only imports here, so client components can use it too.
 * Money arrives as whole-paise digit strings and is formatted with BigInt
 * only (never a JS number), using Indian digit grouping.
 */

// ---------------------------------------------------------------------------
// Money
// ---------------------------------------------------------------------------

function groupIndian(digits: string): string {
  if (digits.length <= 3) return digits;
  const last3 = digits.slice(-3);
  const rest = digits.slice(0, -3).replace(/\B(?=(\d{2})+(?!\d))/g, ',');
  return `${rest},${last3}`;
}

/** "₹12,34,567.89" from paise digits. Invalid input shows as "—" rather than a wrong number. */
export function formatInr(paise: Paise | null | undefined): string {
  if (paise === null || paise === undefined || !/^-?\d+$/.test(paise)) return '—';
  const value = BigInt(paise);
  const negative = value < BigInt(0);
  const abs = negative ? -value : value;
  const hundred = BigInt(100);
  const rupees = groupIndian((abs / hundred).toString());
  const rem = (abs % hundred).toString().padStart(2, '0');
  return `${negative ? '−' : ''}₹${rupees}.${rem}`;
}

/** Paise digits as a rupee input value ("125000.50"), for prefilled forms. */
export function paiseToRupeesField(paise: Paise | null | undefined): string {
  if (!paise || !/^\d+$/.test(paise)) return '';
  const value = BigInt(paise);
  const hundred = BigInt(100);
  const rem = value % hundred;
  return rem === BigInt(0) ? (value / hundred).toString() : `${value / hundred}.${rem.toString().padStart(2, '0')}`;
}

export function isZero(paise: Paise | null | undefined): boolean {
  return !paise || /^0+$/.test(paise);
}

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

const DATE_ONLY = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const DATE_TIME = new Intl.DateTimeFormat('en-IN', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  timeZone: 'Asia/Kolkata',
});

/** "14 Nov 2026" from "2026-11-14" (a calendar date, no time zone shift). */
export function finDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const t = Date.parse(`${iso.slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(t) ? iso : DATE_ONLY.format(t);
}

/** "6 Oct 2026, 10:15 am IST" from an ISO timestamp. */
export function finDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : `${DATE_TIME.format(t)} IST`;
}

// ---------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------

export const REJECTION_KIND_LABEL: Record<RejectionKind, string> = {
  not_received: 'money not received',
  data_error: 'details entered wrongly',
};

export const REVERSAL_KIND_LABEL: Record<ReversalKind, string> = {
  bank_return: 'returned by the bank',
  not_received: 'money not received',
  data_error: 'details entered wrongly',
};

/** Declutter DC4 (fixes-accounts.md, Packages to approve): the billing words. */
export const BILLING_STATUS_LABEL: Record<BillingStatus, string> = {
  draft: 'Billing not checked yet',
  verified: 'Billing checked',
};

export const BILLING_MISSING_LABEL = 'Billing not entered yet';

/** Declutter DC4: the package words ("Waiting for approval", "Approved", "Returned to Sales"). */
export const REVIEW_STATUS_LABEL: Record<ReviewStatus, string> = {
  pending: 'Waiting for approval',
  returned: 'Returned to Sales',
  approved: 'Approved',
};

/**
 * Declutter DC4: the two changeover switches the Accounts screens read
 * (public.dc_switches_get). Off = the new action is shown disabled with one
 * plain line; the database refuses it anyway (feature_off).
 */
export interface DcAccountsSwitches {
  packageSingleApproval: boolean;
  receiptOnePerson: boolean;
}

/** Previews and callers that pass nothing see the released state (both On). Routes always pass the real state. */
export const DC_SWITCHES_ON: DcAccountsSwitches = { packageSingleApproval: true, receiptOnePerson: true };

/** The one plain line under a new action while its switch is Off (build contract, feature_off). */
export const DC_OFF_TEXT = 'Not switched on yet.';

/** Reason text for a blocked action. `billing_not_verified` comes from the review approval block. */
export function blockText(block: Exclude<ActionBlock, null> | 'billing_not_verified' | 'billing_missing'): string {
  if (block === 'billing_not_verified' || block === 'billing_missing') return FINANCE_ERROR_TEXT[block];
  return ACTION_BLOCK_TEXT[block];
}

/**
 * Declutter DC4 (fixes-accounts.md, "Cheque blocked"): the reason under a blocked receipt action; a cheque's
 * missing bank proof gets the short line. Review 2 A4: only "Record cheque cleared" waits for the bank proof;
 * another named action (Verify needs the cheque image) keeps the general line.
 */
export function receiptBlockText(block: Exclude<ActionBlock, null>, mode: ReceiptMode, action?: string): string {
  if (block === 'evidence_required' && mode === 'cheque' && (action === undefined || action === 'cheque_clear')) return 'Upload the bank proof first, in Details.';
  // Review 3 R3-02: an unproven cash receipt cannot get proof afterwards, so
  // "upload the proof first" would mislead; it must be rejected and recorded again.
  if (block === 'evidence_required' && mode === 'cash' && (action === undefined || action === 'verify')) return CASH_PROOF_TEXT.verify;
  return ACTION_BLOCK_TEXT[block];
}

// ---------------------------------------------------------------------------
// Company accounts (Stage 2)
// ---------------------------------------------------------------------------

/** "Bank name XXXX6789" or "Payee s***@handle": the masked form used in lists and selectors. */
export function maskedDestination(d: { kind: DestinationKind; bankName: string | null; accountMasked: string | null; payeeName?: string | null; upiMasked: string | null }): string {
  if (d.kind === 'bank') return [d.bankName, d.accountMasked].filter(Boolean).join(' ') || 'Bank account';
  return [d.payeeName, d.upiMasked].filter(Boolean).join(' ') || 'UPI ID';
}

// ---------------------------------------------------------------------------
// Small display components
// ---------------------------------------------------------------------------

/** The disclaimer every finance screen carries (contract §15). */
export function FinanceDisclaimer() {
  return (
    <p className="fin-disclaimer" role="note">
      <span aria-hidden="true">ⓘ </span>
      {FINANCE_DISCLAIMER}
    </p>
  );
}

/**
 * Declutter DC4 (fixes-accounts.md, Customer payments and receipts): the
 * receipt words on the Accounts deal page. The contract labels stay for the
 * other screens.
 */
const RECEIPT_WORDS: Partial<Record<ReceiptStatus, string>> = {
  recorded: 'Not checked yet',
  verified: 'Received',
  pending_clearance: 'Cheque waiting for the bank',
  cleared: 'Received',
};

const RECEIPT_TONE: Record<ReceiptStatus, { tone: StatusTone; glyph: string }> = {
  recorded: { tone: 'info', glyph: '◐' },
  verified: { tone: 'ok', glyph: '●' },
  pending_clearance: { tone: 'info', glyph: '◔' },
  cleared: { tone: 'ok', glyph: '●' },
  bounced: { tone: 'danger', glyph: '✕' },
  stopped: { tone: 'danger', glyph: '✕' },
  cancelled: { tone: 'neutral', glyph: '–' },
  rejected: { tone: 'danger', glyph: '✕' },
  reversed: { tone: 'warn', glyph: '↺' },
};

export function receiptStatusText(status: ReceiptStatus, isCheque: boolean, rejection: RejectionKind | null, reversal: ReversalKind | null): string {
  if (status === 'recorded' && isCheque) return 'Cheque not checked yet';
  if (status === 'rejected' && rejection) return `${RECEIPT_STATUS_LABEL.rejected} (${REJECTION_KIND_LABEL[rejection]})`;
  if (status === 'reversed' && reversal) return `${RECEIPT_STATUS_LABEL.reversed} (${REVERSAL_KIND_LABEL[reversal]})`;
  return RECEIPT_WORDS[status] ?? RECEIPT_STATUS_LABEL[status];
}

export function ReceiptStatusPill({
  status,
  isCheque,
  rejection = null,
  reversal = null,
}: {
  status: ReceiptStatus;
  isCheque: boolean;
  rejection?: RejectionKind | null;
  reversal?: ReversalKind | null;
}) {
  const t = RECEIPT_TONE[status];
  return (
    <StatusPill tone={t.tone} glyph={t.glyph} label="Receipt status:">
      {receiptStatusText(status, isCheque, rejection, reversal)}
    </StatusPill>
  );
}

/** The billing words of a deal: checked, not checked yet, or not entered yet. */
export function billingText(status: BillingStatus | null): string {
  return status ? BILLING_STATUS_LABEL[status] : BILLING_MISSING_LABEL;
}

export function BillingPill({ status }: { status: BillingStatus | null }) {
  if (!status) {
    return (
      <StatusPill tone="warn" glyph="○">
        {BILLING_MISSING_LABEL}
      </StatusPill>
    );
  }
  return (
    <StatusPill tone={status === 'verified' ? 'ok' : 'info'} glyph={status === 'verified' ? '●' : '◐'}>
      {BILLING_STATUS_LABEL[status]}
    </StatusPill>
  );
}

/** The package status (the Accounts review of the confirmed booking version). */
export function ReviewPill({ status }: { status: ReviewStatus | null }) {
  if (!status) {
    return (
      <StatusPill tone="neutral" glyph="–" label="Package:">
        No package submitted yet
      </StatusPill>
    );
  }
  const tone: StatusTone = status === 'approved' ? 'ok' : status === 'returned' ? 'warn' : 'info';
  const glyph = status === 'approved' ? '●' : status === 'returned' ? '↩' : '◐';
  return (
    <StatusPill tone={tone} glyph={glyph} label="Package:">
      {REVIEW_STATUS_LABEL[status]}
    </StatusPill>
  );
}

/**
 * Declutter DC4 (fixes-accounts.md, money figures): one figure, "Customer
 * money received", plus "Cheques waiting for the bank" only when not zero.
 * Receipts recorded but not checked yet (for example after a failed proof
 * upload) show as their own figure only when not zero, so the figure never
 * hides money that does not count yet. Figures are never added together.
 */
export function MoneyFigures({ money, compact = false, headingId }: { money: MoneySummary; compact?: boolean; headingId?: string }) {
  return (
    <dl className={`fin-money${compact ? ' is-compact' : ''}`} aria-labelledby={headingId}>
      <div className="fin-money-item is-available">
        <dt>Customer money received</dt>
        <dd>{formatInr(money.availablePaise)}</dd>
      </div>
      {isZero(money.chequesAwaitingClearancePaise) ? null : (
        <div className="fin-money-item is-cheque">
          <dt>Cheques waiting for the bank</dt>
          <dd>{formatInr(money.chequesAwaitingClearancePaise)}</dd>
        </div>
      )}
      {isZero(money.awaitingVerificationPaise) ? null : (
        <div className="fin-money-item is-waiting">
          <dt>Recorded, not checked yet</dt>
          <dd>{formatInr(money.awaitingVerificationPaise)}</dd>
        </div>
      )}
    </dl>
  );
}

/** One line saying why an action is not available to this viewer. Text carries the meaning. */
export function BlockedReason({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <p id={id} className="fin-blocked">
      <span aria-hidden="true">⊘ </span>
      {children}
    </p>
  );
}

/**
 * Finance-page header (Direction A P-HEADER): eyebrow, the one h1, status
 * near the top, at most one primary action, then the page's own lines and
 * the disclaimer. Built on the design-system PageHeader.
 */
export function FinanceHeader({
  eyebrow,
  title,
  children,
  status,
  actions,
}: {
  eyebrow: string;
  title: ReactNode;
  children?: ReactNode;
  /** Status pills and owner, shown under the title. */
  status?: ReactNode;
  /** The page's ONE primary action. */
  actions?: ReactNode;
}) {
  return (
    <>
      <PageHeader eyebrow={eyebrow} title={title} status={status} actions={actions} className="mb-3" />
      <div className="mb-5 flex flex-col gap-2 font-sans text-base text-copy [&_p]:m-0" data-slot="finance-header-lines">
        {children}
        <FinanceDisclaimer />
      </div>
    </>
  );
}

// ---------------------------------------------------------------------------
// Private proof files (receipts and bank deposits)
// ---------------------------------------------------------------------------

export const EVIDENCE_KIND_LABEL: Record<FinanceEvidenceKind, string> = {
  bank_proof: 'Bank proof (statement line or credit advice)',
  cheque_image: 'Cheque image',
  deposit_slip: 'Bank deposit slip',
};

/**
 * Stored files link to /app/accounts/files/[id], which authorizes the viewer
 * again (Accounts in the file's entity, audited) and then redirects to a
 * 60-second signed Storage URL. A refusal is a plain 404 and a Storage
 * problem a 503; the page never holds a Storage URL itself, so an expired
 * link is fixed by opening the file again from here.
 */
/**
 * The kind label of one proof file. A cash receipt's proof is stored as bank_proof (owner decision 4 Dec
 * 2026, 20261214000410), so for cash it reads "Payment proof", never the bank-only wording.
 */
export function evidenceKindLabel(kind: FinanceEvidenceKind, receiptMode?: ReceiptMode): string {
  return kind === 'bank_proof' && receiptMode === 'cash' ? 'Payment proof' : EVIDENCE_KIND_LABEL[kind];
}

export function EvidenceList({
  evidence,
  label = 'Proof files',
  emptyText = 'No proof uploaded.',
  describedBy,
  receiptMode,
  hasPaymentReference = false,
}: {
  evidence: ReceiptEvidenceView[];
  label?: string;
  emptyText?: string;
  /** Id of a hint that applies to every stored file link. */
  describedBy?: string;
  /** The receipt's mode, when the files belong to a receipt: cash names its proof "Payment proof". */
  receiptMode?: ReceiptMode;
  /** The receipt's proof is (also) a payment reference: said in words; the reference text is never shown. */
  hasPaymentReference?: boolean;
}) {
  const visible = evidence.filter((e) => e.status !== 'removed');
  const referenceLine = hasPaymentReference ? <p className="offer-meta">{`${CASH_PROOF_TEXT.referenceGiven}.`}</p> : null;
  if (visible.length === 0) return referenceLine ?? <p className="offer-meta">{emptyText}</p>;
  return (
    <>
      {referenceLine}
      <ul className="file-list fin-files" aria-label={label}>
        {visible.map((e) => (
          <li key={e.id} className={`file-row ${e.status === 'stored' ? 'is-stored' : 'is-problem'}`}>
            <span className="file-glyph" aria-hidden="true">
              {e.status === 'stored' ? '✓' : '!'}
            </span>
            <span>
              {e.status === 'stored' ? (
                <a className="file-name" href={`/app/accounts/files/${e.id}`} aria-describedby={describedBy}>
                  {e.fileName}
                </a>
              ) : (
                <span className="file-name">{e.fileName}</span>
              )}
              <span className="file-meta">
                {' '}
                · {evidenceKindLabel(e.kind, receiptMode)} ·{' '}
                {e.status === 'stored' ? 'Stored' : e.status === 'pending_upload' ? 'Upload not finished — does not count' : 'Upload failed — does not count'}
              </span>
            </span>
          </li>
        ))}
      </ul>
    </>
  );
}

// ---------------------------------------------------------------------------
// Accounts view of a Deal: tabs (UX redesign R4, design plan 2.3 "Accounts
// view of a Deal")
// ---------------------------------------------------------------------------

/**
 * id of a receipt's Verify button, so the page header's "Next:" can jump to it.
 * Here, not in the client form file: the server-rendered deal page calls it.
 */
export const verifyButtonId = (receiptId: string) => `verify-${receiptId}`;

/**
 * Declutter DC4 (dc4-brief.md, "Accounts view of a Deal"): the three tabs of
 * the Accounts deal page, in screen order. The Batch 4 tab list in
 * settings/contracts.ts stays as it is for the old contract tests; this list
 * is what the page shows now.
 */
export const ACCOUNTS_DEAL_PAGE_TABS = ['package', 'receipts', 'documents'] as const;
export type AccountsDealPageTab = (typeof ACCOUNTS_DEAL_PAGE_TABS)[number];

export const ACCOUNTS_DEAL_PAGE_TAB_LABEL: Record<AccountsDealPageTab, string> = {
  package: 'Package',
  receipts: 'Receipts',
  documents: 'Documents',
};

/**
 * Old addresses keep working. `?tab=review` (R4) held the booking review and
 * the billing details: Package. `?tab=money` (Batch 4) held the money figures
 * and the reported payments: Receipts. Dues and Refunds are closed areas
 * (3 December 2026); their old tab addresses open Receipts, where the money
 * of the deal is.
 */
export const ACCOUNTS_DEAL_TAB_ALIAS: Readonly<Record<string, AccountsDealPageTab>> = {
  review: 'package',
  money: 'receipts',
  dues: 'receipts',
  refunds: 'receipts',
};

/**
 * The open tab of the Accounts deal page: an allowed `?tab=` value, an old
 * value through its alias, otherwise `fallback` (the tab of the next action).
 * `fromAddress` is true only when the address already names the open tab
 * exactly, so the page does not need to write it into the address.
 */
export function parseAccountsDealPageTab(raw: unknown, fallback: AccountsDealPageTab): { tab: AccountsDealPageTab; fromAddress: boolean } {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return { tab: fallback, fromAddress: false };
  if ((ACCOUNTS_DEAL_PAGE_TABS as readonly string[]).includes(value)) return { tab: value as AccountsDealPageTab, fromAddress: true };
  // Own keys only: "constructor" or "toString" in the address must not reach the object's prototype.
  const alias = Object.hasOwn(ACCOUNTS_DEAL_TAB_ALIAS, value) ? ACCOUNTS_DEAL_TAB_ALIAS[value] : undefined;
  return { tab: alias ?? fallback, fromAddress: false };
}

/**
 * The tab of the next action: a receipt not checked yet opens Receipts, a
 * package waiting for approval opens Package, otherwise Receipts.
 */
export function accountsDealNextTab(d: { receiptsNotChecked: number; packageWaiting: boolean }): AccountsDealPageTab {
  if (d.receiptsNotChecked > 0) return 'receipts';
  if (d.packageWaiting) return 'package';
  return 'receipts';
}
