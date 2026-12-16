'use client';

import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { HandForm } from '@/components/hand-form';
import { StatusBadge, type StatusTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { cn, focusRing } from '@/components/ui/cn';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { Fieldset } from '@/components/ui/fieldset';
import { Notice } from '@/components/ui/notice';
import { NotEntered, SummaryList, SummaryRow } from '@/components/ui/summary-list';
import { CLAIM_PROOF_TEXT, CLAIM_SALES_LABEL_ONE_PERSON, CLAIM_TEXT, type ReceiptMode } from '@/modules/finance/contracts';
import { EVIDENCE_MIME_TYPES } from '@/modules/fulfilment/contracts';
import { ADVANCE_ASK_TEXT } from '../booking-form/advance-ask';
import { claimProofFileOk, SalesClaimProofs } from './claim-proofs';
import { CLAIM_DISCLAIMER, CLAIM_STATUS_SALES_LABEL, RECEIPT_MODE_TEXT, dateText, inr } from './book-fields';
import { AreaField, MoneyField, SelectField, TextField, problemFor } from './controls';
import { type FieldRef, newRequestId, PendingButton, refusedFields, ResultBox, useB11Action, type UiResult } from './form-kit';
import type { B11Action, ClaimDisplayStatus, SalesClaim, SalesClaims } from './shapes';

/*
 * Reported payments (B1.1b, freeze §3.2 M1): Sales tells Accounts what the
 * customer says they paid, at any time while the Deal has a draft or an
 * accepted version. A report is never money: Accounts records the receipt
 * and a different Accounts person verifies it. Shown on step 5 and on the
 * submitted booking.
 */

export const CLAIM_TONE: Record<ClaimDisplayStatus, StatusTone> = {
  reported: 'warning',
  recorded: 'info',
  verified: 'success',
  pending_clearance: 'info',
  cleared: 'success',
  bounced: 'danger',
  rejected: 'danger',
  reversed: 'danger',
  not_received: 'danger',
  withdrawn: 'neutral',
};

const REPORT_BLOCK_TEXT: Record<string, string> = {
  service_items_disabled: 'Book now is switched off, so payments cannot be reported here yet.',
  deal_not_active: 'This deal is lost or rejected in Bitrix, so new booking work is paused.',
  finance_not_ready: 'Accounts is not set up for this company yet, so payments cannot be reported here.',
  no_booking: 'Save the booking draft first; then you can report a payment.',
};

/**
 * Declutter: the switch receipt_one_person (dc_switches_get), set by the page. On: one Accounts person
 * records and checks a receipt, so the Sales words never mention a second check. Off (and the default,
 * for example a preview without the provider): the words as before.
 */
const OnePersonCheckContext = createContext(false);

export function OnePersonCheckProvider({ value, children }: { value: boolean; children: ReactNode }) {
  return <OnePersonCheckContext.Provider value={value}>{children}</OnePersonCheckContext.Provider>;
}

/** The Sales words of a reported payment's status, following receipt_one_person. */
export function claimSalesLabel(status: ClaimDisplayStatus, onePerson: boolean): string {
  return (onePerson ? CLAIM_SALES_LABEL_ONE_PERSON[status] : undefined) ?? CLAIM_STATUS_SALES_LABEL[status];
}

/** The status words alone (for a line such as the Deal History title). */
export function ClaimStatusText({ status }: { status: ClaimDisplayStatus }) {
  return <>{claimSalesLabel(status, useContext(OnePersonCheckContext))}</>;
}

export function ClaimStatusPill({ status }: { status: ClaimDisplayStatus }) {
  const onePerson = useContext(OnePersonCheckContext);
  return (
    <StatusBadge tone={CLAIM_TONE[status]} wrap>
      <span className="sr-only">Payment status: </span>
      {claimSalesLabel(status, onePerson)}
    </StatusBadge>
  );
}

export function ClaimsSummary({ claims }: { claims: SalesClaims }) {
  return (
    <SummaryList>
      <SummaryRow label="Final selling total" numeric>
        {inr(claims.sellingTotalPaise) ?? <NotEntered />}
      </SummaryRow>
      <SummaryRow label="Reported, not checked (not money)" numeric>
        {inr(claims.reportedPaise)}
      </SummaryRow>
      <SummaryRow label="Checked by Accounts" numeric>
        {inr(claims.confirmedPaise)}
      </SummaryRow>
      <SummaryRow label="Still to pay (based on checked money)" numeric total>
        {inr(claims.balancePaise) ?? <NotEntered>Not known until the total is entered</NotEntered>}
      </SummaryRow>
    </SummaryList>
  );
}

/** Batch 4 (BN3): an amount to put in the report form once (the advance question's "Yes"); a new nonce fills it again. */
export interface ClaimPrefill {
  amountRupees: string;
  nonce: number;
}

export function SalesClaimsPanel({
  dealId,
  claims,
  reportAction,
  withdrawAction,
  reportInitialState,
  headingLevel = 3,
  plainIntro = false,
  attachProofAction,
  removeProofAction,
  prefill = null,
  onPrefillUsed,
}: {
  dealId: string;
  claims: SalesClaims | null | undefined;
  reportAction: B11Action;
  withdrawAction: B11Action;
  reportInitialState?: UiResult | null;
  headingLevel?: 2 | 3 | 4;
  /** Book now declutter (3 December 2026): one plain line instead of the notice about Bitrix stages. */
  plainIntro?: boolean;
  /** Batch 4 (BN3): "Attach proof" and "Remove" on a reported payment. Absent: proofs show as links only. */
  attachProofAction?: B11Action;
  removeProofAction?: B11Action;
  /** Batch 4 (BN3): the advance question fills the amount (Book now only). */
  prefill?: ClaimPrefill | null;
  /** Called once the report form has taken the prefill (the store then clears it). */
  onPrefillUsed?: () => void;
}) {
  const H = `h${headingLevel}` as const;
  const onePerson = useContext(OnePersonCheckContext);
  if (claims === undefined || claims === null) {
    return (
      <section aria-labelledby="bk-claims-heading" className="flex flex-col gap-3">
        <H id="bk-claims-heading" className="m-0 text-lg font-semibold text-ink">
          Payments the customer told you about
        </H>
        <Notice tone="locked">Reported payments are not available here yet. Tell Accounts directly until they are.</Notice>
      </section>
    );
  }
  return (
    <section aria-labelledby="bk-claims-heading" className="flex flex-col gap-4">
      <H id="bk-claims-heading" className="m-0 text-lg font-semibold text-ink">
        Payments the customer told you about
      </H>
      {plainIntro ? (
        <p className="m-0 text-sm text-quiet">{CLAIM_PLAIN_INTRO}</p>
      ) : (
        <Notice tone="info">
          <p>{onePerson ? CLAIM_TEXT.disclaimerOnePerson : CLAIM_DISCLAIMER}</p>
          <p>No advance is required. A Bitrix stage does not prove payment.</p>
        </Notice>
      )}
      <ClaimsSummary claims={claims} />
      {claims.claims.length === 0 ? (
        <p className="m-0 text-quiet">No payment reported yet.</p>
      ) : (
        <ol className="m-0 flex list-none flex-col gap-3 p-0" aria-label="Reported payments, newest first">
          {claims.claims.map((c) => (
            <li key={c.claimId} className="m-0">
              <ClaimRow claim={c} dealId={dealId} withdrawAction={withdrawAction} attachProofAction={attachProofAction} removeProofAction={removeProofAction} />
            </li>
          ))}
        </ol>
      )}
      {claims.canReport ? (
        <ReportClaimForm dealId={dealId} claims={claims} action={reportAction} initialState={reportInitialState} plainHints={plainIntro} prefill={prefill} onPrefillUsed={onPrefillUsed} />
      ) : claims.reportBlock ? (
        <Notice tone="locked">{REPORT_BLOCK_TEXT[claims.reportBlock] ?? 'Payments cannot be reported right now.'}</Notice>
      ) : null}
    </section>
  );
}

/** The one line at the top of "Payment already received?" in Book now. */
export const CLAIM_PLAIN_INTRO = 'Tell Accounts about money the customer already paid. It counts once Accounts checks the receipt.';

function ClaimRow({
  claim,
  dealId,
  withdrawAction,
  attachProofAction,
  removeProofAction,
}: {
  claim: SalesClaim;
  dealId: string;
  withdrawAction: B11Action;
  attachProofAction?: B11Action;
  removeProofAction?: B11Action;
}) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState('');
  const [requestId] = useState(() => newRequestId());
  const [state, formAction] = useB11Action(withdrawAction, {});
  return (
    <article className="flex flex-col gap-2 rounded-card border border-line bg-card px-4 py-3" aria-label={`Payment of ${inr(claim.amountPaise)} on ${dateText(claim.paidOn)}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="m-0 text-base font-semibold text-ink tabular-nums">
          {inr(claim.amountPaise)} · {RECEIPT_MODE_TEXT[claim.mode]}
        </p>
        <ClaimStatusPill status={claim.displayStatus} />
      </div>
      <p className="m-0 text-sm text-copy">
        Paid on {dateText(claim.paidOn)} by {claim.payerName}
        {claim.reference ? ` · reference ${claim.reference}` : ''}
        {claim.chequeNumber ? ` · cheque ${claim.chequeNumber}${claim.chequeDate ? ` dated ${dateText(claim.chequeDate)}` : ''}` : ''}
        {claim.destinationLabel ? ` · into ${claim.destinationLabel}` : ''}
      </p>
      <p className="m-0 text-sm text-quiet">
        Reported{claim.reportedByName ? ` by ${claim.reportedByName}` : ''} on {dateText(claim.reportedAt)}
        {claim.receiptAmountPaise && claim.receiptAmountPaise !== claim.amountPaise ? ` · Accounts recorded ${inr(claim.receiptAmountPaise)}` : ''}
      </p>
      {claim.notReceivedReason ? <p className="m-0 text-sm text-copy">Accounts: {claim.notReceivedReason}</p> : null}
      <SalesClaimProofs
        claimId={claim.claimId}
        dealId={dealId}
        proofs={claim.proofs ?? []}
        canAttach={claim.canAttachProof ?? false}
        editable={claim.status === 'reported'}
        attachAction={attachProofAction}
        removeAction={removeProofAction}
      />
      {claim.canWithdraw ? (
        <form action={formAction} noValidate className="flex flex-col gap-2">
          <ResultBox result={state} successText="Report withdrawn." />
          <input type="hidden" name="claimId" value={claim.claimId} />
          <input type="hidden" name="rowVersion" value={claim.rowVersion} />
          <input type="hidden" name="requestId" value={requestId} />
          {open ? (
            <>
              <AreaField
                id={`bk-claim-${claim.claimId}-reason`}
                name="reason"
                label="Why are you withdrawing this report?"
                hint="10 to 500 characters. Accounts sees it."
                value={reason}
                onChange={setReason}
                rows={2}
                maxLength={500}
                error={problemFor(refusedFields(state), 'reason', 'Write 10 to 500 characters.')}
              />
              <div className="flex flex-wrap gap-2">
                <PendingButton pendingLabel="Withdrawing…" variant="secondary">
                  Withdraw report
                </PendingButton>
                <Button variant="ghost" onClick={() => setOpen(false)}>
                  Keep it
                </Button>
              </div>
            </>
          ) : (
            <div>
              <Button variant="ghost" size="sm" onClick={() => setOpen(true)}>
                Withdraw this report
              </Button>
            </div>
          )}
        </form>
      ) : null}
    </article>
  );
}

const MODES: ReceiptMode[] = ['bank_transfer', 'upi', 'cash', 'cheque'];

function ReportClaimForm({
  dealId,
  claims,
  action,
  initialState,
  plainHints = false,
  prefill = null,
  onPrefillUsed,
}: {
  dealId: string;
  claims: SalesClaims;
  action: B11Action;
  initialState?: UiResult | null;
  plainHints?: boolean;
  prefill?: ClaimPrefill | null;
  onPrefillUsed?: () => void;
}) {
  const blank = { mode: 'bank_transfer' as ReceiptMode, amount: '', paidOn: '', payer: '', reference: '', destination: '', chequeNumber: '', chequeDate: '', note: '' };
  const [v, setV] = useState(blank);
  const [requestId, setRequestId] = useState(() => newRequestId());
  // Batch 4 (BN3): the optional proof file (uncontrolled; a new key empties it) and the advance prefill.
  const [fileKey, setFileKey] = useState(0);
  const [fileProblem, setFileProblem] = useState<string | null>(null);
  const [seenNonce, setSeenNonce] = useState<number | null>(null);
  const [prefilled, setPrefilled] = useState(false);
  if (prefill && prefill.nonce !== seenNonce) {
    // Adjusting state to a new prop during render (no effect): the amount is filled once per nonce.
    setSeenNonce(prefill.nonce);
    setV((cur) => ({ ...cur, amount: prefill.amountRupees }));
    setPrefilled(true);
  }
  useEffect(() => {
    if (seenNonce !== null) onPrefillUsed?.();
  }, [seenNonce, onPrefillUsed]);
  const [state, formAction] = useB11Action(action, {
    initialState,
    onSuccess: () => {
      setV(blank);
      setRequestId(newRequestId());
      setFileKey((k) => k + 1);
      setFileProblem(null);
      setPrefilled(false);
    },
  });
  const fields = refusedFields(state);
  const refs: FieldRef[] = [
    { field: 'claimMode', id: 'bk-claim-mode', label: 'How they paid' },
    { field: 'claimAmountRupees', id: 'bk-claim-amount', label: 'Amount: rupees, not more than the final total' },
    { field: 'claimPaidOn', id: 'bk-claim-paid-on', label: 'Paid on: today or earlier (up to a year back)' },
    { field: 'claimPayerName', id: 'bk-claim-payer', label: 'Paid by' },
    { field: 'claimReference', id: 'bk-claim-reference', label: 'Reference or UTR: 6 to 40 letters, digits, / or -' },
    { field: 'claimDestinationVersionId', id: 'bk-claim-destination', label: 'Company account that received it' },
    { field: 'claimChequeNumber', id: 'bk-claim-cheque-number', label: 'Cheque number: 6 digits' },
    { field: 'claimChequeDate', id: 'bk-claim-cheque-date', label: 'Cheque date: within 90 days of today' },
    { field: 'claimNote', id: 'bk-claim-note', label: 'Note: up to 500 characters' },
    { field: 'claimProofFile', id: 'bk-claim-proof', label: CLAIM_PROOF_TEXT.fileRefused },
  ];
  const err = (name: string) => problemFor(fields, name, refs.find((r) => r.field === name)?.label ?? 'Check this field.');
  const electronic = v.mode === 'bank_transfer' || v.mode === 'upi';
  const destinations = claims.destinations.filter((d) => (v.mode === 'upi' ? d.kind === 'upi' : d.kind === 'bank'));
  // Batch 4 (BN3): the answer names the proof when a file was sent (with it, or "the proof file did not upload").
  const proofLine =
    state?.ok && (state.message.startsWith(CLAIM_PROOF_TEXT.sentWithProof) || state.message.startsWith(CLAIM_PROOF_TEXT.sentProofFailed)) ? state.message : null;
  const fileError = fileProblem ?? err('claimProofFile');
  const pickFile = (file: File | undefined) => {
    if (file && !claimProofFileOk(file)) {
      setFileProblem(CLAIM_PROOF_TEXT.fileRefused);
      setFileKey((k) => k + 1);
      return;
    }
    setFileProblem(null);
  };
  return (
    <HandForm action={formAction} noValidate aria-labelledby="bk-claim-form-heading" className="flex flex-col gap-3">
      <h4 id="bk-claim-form-heading" className="m-0 text-base font-semibold text-ink">
        Tell Accounts about a payment
      </h4>
      {prefilled ? (
        <p role="status" className="m-0 text-sm text-copy">
          {ADVANCE_ASK_TEXT.prefilled}
        </p>
      ) : null}
      <ResultBox result={state} fields={refs} successText={proofLine ?? 'Sent to Accounts. It is not money until Accounts checks it.'} />
      <input type="hidden" name="dealId" value={dealId} />
      <input type="hidden" name="requestId" value={requestId} />
      <Fieldset legend="What the customer says they paid" columns={2}>
        <SelectField id="bk-claim-mode" name="claimMode" label="How they paid" value={v.mode} onChange={(x) => setV({ ...v, mode: x as ReceiptMode })} options={MODES.map((m) => ({ value: m, label: RECEIPT_MODE_TEXT[m] }))} error={err('claimMode')} />
        <MoneyField id="bk-claim-amount" name="claimAmountRupees" label="Amount ₹" value={v.amount} onChange={(x) => setV({ ...v, amount: x })} error={err('claimAmountRupees')} />
        <TextField id="bk-claim-paid-on" name="claimPaidOn" label="Paid on" type="date" value={v.paidOn} onChange={(x) => setV({ ...v, paidOn: x })} error={err('claimPaidOn')} />
        <TextField id="bk-claim-payer" name="claimPayerName" label="Paid by" value={v.payer} onChange={(x) => setV({ ...v, payer: x })} error={err('claimPayerName')} maxLength={200} />
        {electronic ? (
          <>
            <TextField id="bk-claim-reference" name="claimReference" label="Reference or UTR" hint={plainHints ? 'Identifies the payment.' : 'Identifies the payment. It is not proof that money arrived.'} value={v.reference} onChange={(x) => setV({ ...v, reference: x })} error={err('claimReference')} maxLength={40} />
            <SelectField
              id="bk-claim-destination"
              name="claimDestinationVersionId"
              label="Company account that received it"
              value={v.destination}
              onChange={(x) => setV({ ...v, destination: x })}
              options={[{ value: '', label: destinations.length === 0 ? 'No approved account for this mode' : 'Choose the account' }, ...destinations.map((d) => ({ value: d.versionId, label: d.label }))]}
              error={err('claimDestinationVersionId')}
            />
          </>
        ) : null}
        {v.mode === 'cheque' ? (
          <>
            <TextField id="bk-claim-cheque-number" name="claimChequeNumber" label="Cheque number" inputMode="numeric" value={v.chequeNumber} onChange={(x) => setV({ ...v, chequeNumber: x })} error={err('claimChequeNumber')} maxLength={6} />
            <TextField id="bk-claim-cheque-date" name="claimChequeDate" label="Cheque date" type="date" value={v.chequeDate} onChange={(x) => setV({ ...v, chequeDate: x })} error={err('claimChequeDate')} />
          </>
        ) : null}
        <AreaField id="bk-claim-note" name="claimNote" label="Note for Accounts" optional className="sm:col-span-2" value={v.note} onChange={(x) => setV({ ...v, note: x })} error={err('claimNote')} rows={2} maxLength={500} />
        <Field htmlFor="bk-claim-proof" label={CLAIM_PROOF_TEXT.fileLabel} optional hint={CLAIM_PROOF_TEXT.fileHint} error={fileError ?? undefined} className="sm:col-span-2">
          <input
            key={fileKey}
            id="bk-claim-proof"
            name="claimProofFile"
            type="file"
            accept={EVIDENCE_MIME_TYPES.join(',')}
            aria-describedby={fieldDescribedBy('bk-claim-proof', { hint: CLAIM_PROOF_TEXT.fileHint, error: fileError })}
            aria-invalid={fileError ? true : undefined}
            onChange={(e) => pickFile(e.target.files?.[0])}
            className={cn('block w-full text-base text-ink file:mr-3 file:cursor-pointer file:rounded-control file:border file:border-line-strong file:bg-card file:px-3 file:py-1.5 file:font-semibold file:text-ink', focusRing)}
          />
        </Field>
      </Fieldset>
      {v.mode === 'cash' ? <Notice tone="warning">Accounts cannot accept cash above the daily limit per payer.</Notice> : null}
      {v.mode === 'cheque' ? <Notice tone="info">A cheque counts only after the bank clears it.</Notice> : null}
      <div>
        <PendingButton pendingLabel="Sending…" variant="secondary">
          Send to Accounts
        </PendingButton>
      </div>
    </HandForm>
  );
}
