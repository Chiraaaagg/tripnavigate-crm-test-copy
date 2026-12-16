'use client';

import { Plus } from 'lucide-react';
import { useActionState, useId, useRef, useState } from 'react';
import { HandForm, useSavedKey } from '@/components/hand-form';
import { Button } from '@/components/ui/button';
import { Drawer, DrawerBody, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle, DrawerTrigger } from '@/components/ui/drawer';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { MoneyInput } from '@/components/ui/money-input';
import { Notice } from '@/components/ui/notice';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { formatPaise } from '@/modules/deals/dto';
import {
  PAYEE_NAME_MAX,
  PAYMENT_MADE_MODE_LABEL,
  PAYMENT_MADE_MODES,
  PAYMENTS_MADE_ERROR_TEXT,
  PAYMENTS_MADE_MAX_BYTES,
  PAYMENTS_MADE_NOTE,
  PAYMENTS_MADE_UNKNOWN_OUTCOME_TEXT,
  PM_FIELD,
  REFERENCE_MAX,
  VOID_REASON_MAX,
  VOID_REASON_MIN,
} from '@/modules/payments-made/contracts';
import { hasProof, indiaToday, isPaidOnValid } from '@/modules/payments-made/forms';
import { rupeesToPaise } from '@/lib/money';
import { guard, Hidden, ResultLine, Submit, useRequestId, type DecisionAction, type UiResult } from '../accounts/supplier-forms';

/*
 * "Record a payment made" drawer and "Cancel this entry" form of the shared
 * Payments made card (declutter DC3; prototype 40-purchase.js
 * paymentsMadeCard, owner answer 9). Client only; every action arrives as a
 * prop (the route passes the real server action, the preview gallery a
 * stub), so this file never imports server code. The proof file is uploaded
 * first and its id sent with the payment; a refusal keeps everything typed
 * and an uploaded file is not uploaded twice. The database checks every rule
 * again (only the task holder records; proof is a file or a reference).
 */

const ACCEPT = 'application/pdf,image/jpeg,image/png,image/webp';
const OTHER = '';

export const PAYMENT_MADE_FORM_TEXT = {
  trigger: 'Record a payment made',
  title: 'Record a payment made',
  submit: 'Save payment',
  pending: 'Saving…',
  paidTo: 'Paid to',
  someoneElse: 'Someone else (type the name below)',
  typeName: 'Type the name below',
  name: 'Name, if not in the list',
  amount: 'Amount (₹)',
  paidOn: 'Paid on',
  how: 'How it was paid',
  choose: 'Choose',
  reference: 'Reference',
  referenceHint: 'Bank, UPI or cheque number.',
  proof: 'Proof of payment',
  proofHint: 'Bank slip, UPI screenshot or receipt. PDF, JPG, PNG or WebP, up to 4 MB.',
  proofRule: 'Add a proof file or a payment reference.',
  proofUploaded: 'Proof file uploaded. Press “Save payment” again to finish.',
  close: 'Close',
  closeWithout: 'Close without saving',
  nameMissing: 'Type the name of who was paid.',
  amountMissing: 'Enter the amount paid in rupees, above zero.',
  dateMissing: 'Enter the date it was paid: today or earlier.',
  howMissing: 'Choose how it was paid.',
  fileTooBig: 'Upload a PDF, JPG, PNG or WebP file of at most 4 MB.',
  voidSummary: 'Cancel this entry',
  voidReason: 'Why is this entry cancelled?',
  voidHint: `${VOID_REASON_MIN} to ${VOID_REASON_MAX} characters. The entry stays in the list, marked cancelled.`,
  voidSubmit: 'Cancel this entry',
  voidPending: 'Cancelling…',
  voidReasonMissing: `Write ${VOID_REASON_MIN} to ${VOID_REASON_MAX} characters.`,
} as const;

/** One supplier the drawer offers under "Paid to". */
export interface PaymentMadePayeeOption {
  id: string;
  name: string;
}

/** Actions of the card. `upload` runs first and returns `{ data: { evidenceId } }`. */
export interface PaymentsMadeActions {
  upload: DecisionAction;
  record: DecisionAction;
  void: DecisionAction;
}

type Problems = Partial<Record<'supplier' | 'name' | 'amount' | 'paidOn' | 'how' | 'reference' | 'file', string>>;

/** The database's hint (the refused input) to the field it highlights. */
const HINT_TO_FIELD: Readonly<Record<string, keyof Problems>> = {
  supplierId: 'supplier',
  payeeName: 'name',
  amountPaise: 'amount',
  amountRupees: 'amount',
  paidOn: 'paidOn',
  paymentMode: 'how',
  reference: 'reference',
  proof: 'reference',
  proofEvidenceId: 'file',
  file: 'file',
};

function refusedField(state: UiResult | null): keyof Problems | null {
  if (!state || state.ok) return null;
  const hint = (state as { field?: unknown }).field;
  return typeof hint === 'string' ? (HINT_TO_FIELD[hint] ?? null) : null;
}

type PaymentMadeDrawerProps = {
  taskId: string;
  /** Drawer description, for example "Hotel · SYN-DEL-010". */
  context: string;
  /** Suppliers of this task (the final rate's supplier first). Empty: "Paid to" asks for a typed name. */
  payees: PaymentMadePayeeOption[];
  defaultSupplierId?: string | null;
  /** Agreed minus paid (paise); null when nothing is agreed. Shown as the amount hint when above zero. */
  remainingPaise: string | null;
  /** Flight only: ticket batches the payment can be tied to (optional). */
  flightBatches?: Array<{ id: string; label: string }>;
  actions: Pick<PaymentsMadeActions, 'upload' | 'record'>;
  /** Preview gallery only: open on load. */
  initialOpen?: boolean;
};

/**
 * "Record a payment made". Part payments are the normal case (an advance, then the balance), so after a
 * save the next opening starts a fresh form: the drawer's inner part is remounted (new key) when it opens
 * again after a recorded payment, instead of showing the last "Payment recorded." line.
 */
export function PaymentMadeDrawer(props: PaymentMadeDrawerProps) {
  const [open, setOpen] = useState(props.initialOpen ?? false);
  const [round, setRound] = useState(0);
  const saved = useRef(false);
  const onOpenChange = (next: boolean) => {
    if (next && saved.current) {
      saved.current = false;
      setRound((r) => r + 1);
    }
    setOpen(next);
  };
  return (
    <PaymentMadeDrawerRound
      key={round}
      {...props}
      open={open}
      onOpenChange={onOpenChange}
      onSaved={() => {
        saved.current = true;
      }}
    />
  );
}

function PaymentMadeDrawerRound({
  taskId,
  context,
  payees,
  defaultSupplierId,
  remainingPaise,
  flightBatches,
  actions,
  open,
  onOpenChange,
  onSaved,
}: PaymentMadeDrawerProps & { open: boolean; onOpenChange: (open: boolean) => void; onSaved: () => void }) {
  const base = useId();
  const T = PAYMENT_MADE_FORM_TEXT;
  const setOpen = onOpenChange;
  const firstSupplier = defaultSupplierId && payees.some((p) => p.id === defaultSupplierId) ? defaultSupplierId : (payees[0]?.id ?? OTHER);
  const [supplierId, setSupplierId] = useState<string>(firstSupplier);
  const [name, setName] = useState('');
  const [amount, setAmount] = useState('');
  const [paidOn, setPaidOn] = useState('');
  const [how, setHow] = useState('');
  const [reference, setReference] = useState('');
  const [batch, setBatch] = useState('');
  const [proofId, setProofId] = useState<string | null>(null);
  const [problems, setProblems] = useState<Problems>({});
  const [uploadRequestId, setUploadRequestId] = useState(() => crypto.randomUUID());
  const today = indiaToday();

  const [state, run] = useActionState(async (prev: UiResult | null, fd: FormData): Promise<UiResult> => {
    let evidenceId = proofId;
    const file = fd.get(PM_FIELD.file);
    if (!evidenceId && file instanceof File && file.size > 0) {
      const up = new FormData();
      up.set(PM_FIELD.taskId, taskId);
      up.set(PM_FIELD.requestId, uploadRequestId);
      up.set(PM_FIELD.file, file);
      const uploaded = await guard(actions.upload)(prev as never, up);
      if (!uploaded.ok) {
        // The refusal of the upload is shown on the file field.
        const refused: UiResult & { field: string } = { ...uploaded, field: 'file' };
        return refused;
      }
      const data = (uploaded as { data?: { evidenceId?: string } }).data;
      if (!data?.evidenceId) return { ok: false, code: 'unexpected', message: PAYMENTS_MADE_UNKNOWN_OUTCOME_TEXT };
      evidenceId = data.evidenceId;
    }
    fd.delete(PM_FIELD.file);
    if (evidenceId) fd.set(PM_FIELD.proofEvidenceId, evidenceId);
    // Exactly one payee: a listed supplier, or the typed name.
    if (fd.get(PM_FIELD.supplierId)) fd.delete(PM_FIELD.payeeName);
    else fd.delete(PM_FIELD.supplierId);
    const result = await guard(actions.record)(prev as never, fd);
    // The proof is remembered only when the save is refused, so a second press does not upload it
    // again. No state changes while the two calls run: the drawer shows one result, once.
    if (!result.ok) setProofId(evidenceId);
    if (result.ok) {
      onSaved();
      setProofId(null);
      setUploadRequestId(crypto.randomUUID());
      setName('');
      setAmount('');
      setPaidOn('');
      setHow('');
      setReference('');
      setBatch('');
    }
    return result;
  }, null);
  const requestId = useRequestId(state);
  const savedKey = useSavedKey(state && state.ok ? state : null);
  const field = (n: string) => `${base}-${n}`;
  const refused = refusedField(state);
  const shown: Problems = refused && state && !state.ok && !problems[refused] ? { ...problems, [refused]: state.message } : problems;

  let stillToPay: string | null = null;
  try {
    stillToPay = remainingPaise !== null && BigInt(remainingPaise) > 0n ? formatPaise(remainingPaise) : null;
  } catch {
    stillToPay = null;
  }

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setProblems({});
      }}
    >
      <DrawerTrigger asChild>
        <Button variant="secondary">
          <Plus aria-hidden="true" />
          {T.trigger}
        </Button>
      </DrawerTrigger>
      <DrawerContent className="w-[min(36rem,100vw)] max-sm:rounded-none" closeLabel={T.closeWithout}>
        <DrawerHeader>
          <DrawerTitle className="m-0 text-lg font-semibold text-ink">{T.title}</DrawerTitle>
          <DrawerDescription className="m-0 text-sm text-quiet">{context}</DrawerDescription>
        </DrawerHeader>
        <DrawerBody className="flex flex-col gap-4">
          {state?.ok ? (
            <>
              <ResultLine state={state} />
              <div>
                <Button variant="secondary" onClick={() => setOpen(false)}>
                  {T.close}
                </Button>
              </div>
            </>
          ) : (
            <HandForm
              action={run}
              noValidate
              aria-label={T.title}
              className="flex flex-col gap-4"
              encType="multipart/form-data"
              onSubmit={(e) => {
                const p: Problems = {};
                if (supplierId === OTHER && name.trim() === '') p.name = T.nameMissing;
                const paise = rupeesToPaise(amount);
                if (!paise || paise === '0') p.amount = T.amountMissing;
                if (!isPaidOnValid(paidOn, today)) p.paidOn = T.dateMissing;
                if (!(PAYMENT_MADE_MODES as readonly string[]).includes(how)) p.how = T.howMissing;
                const fileInput = document.getElementById(field('file')) as HTMLInputElement | null;
                const chosen = fileInput?.files && fileInput.files.length > 0 ? fileInput.files[0]! : null;
                if (chosen && chosen.size > PAYMENTS_MADE_MAX_BYTES) p.file = T.fileTooBig;
                else if (!hasProof(proofId ?? (chosen ? 'chosen' : null), reference)) {
                  p.reference = PAYMENTS_MADE_ERROR_TEXT.proof_required;
                }
                setProblems(p);
                const first = (['name', 'amount', 'paidOn', 'how', 'reference', 'file'] as const).find((k) => p[k]);
                if (first) {
                  e.preventDefault();
                  document.getElementById(field(first))?.focus();
                }
              }}
            >
              <ResultLine state={state} />
              <Hidden fields={{ [PM_FIELD.taskId]: taskId, [PM_FIELD.requestId]: requestId }} />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field htmlFor={field('supplier')} label={T.paidTo} error={shown.supplier}>
                  <Select
                    id={field('supplier')}
                    name={PM_FIELD.supplierId}
                    value={supplierId}
                    onChange={(e) => setSupplierId(e.target.value)}
                    invalid={!!shown.supplier}
                    aria-describedby={fieldDescribedBy(field('supplier'), { error: shown.supplier })}
                  >
                    {payees.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                    <option value={OTHER}>{payees.length > 0 ? T.someoneElse : T.typeName}</option>
                  </Select>
                </Field>
                <Field htmlFor={field('name')} label={T.name} optional={supplierId !== OTHER} error={shown.name}>
                  <Input
                    id={field('name')}
                    name={PM_FIELD.payeeName}
                    maxLength={PAYEE_NAME_MAX}
                    autoComplete="off"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={supplierId !== OTHER}
                    aria-invalid={shown.name ? true : undefined}
                    aria-describedby={fieldDescribedBy(field('name'), { error: shown.name })}
                  />
                </Field>
                <Field htmlFor={field('amount')} label={T.amount} hint={stillToPay ? `Still to pay: ${stillToPay}.` : undefined} error={shown.amount}>
                  <MoneyInput
                    id={field('amount')}
                    name={PM_FIELD.amountRupees}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    invalid={!!shown.amount}
                    aria-describedby={fieldDescribedBy(field('amount'), { hint: !!stillToPay, error: shown.amount })}
                  />
                </Field>
                <Field htmlFor={field('paidOn')} label={T.paidOn} error={shown.paidOn}>
                  <Input
                    id={field('paidOn')}
                    name={PM_FIELD.paidOn}
                    type="date"
                    max={today}
                    min="2000-01-01"
                    value={paidOn}
                    onChange={(e) => setPaidOn(e.target.value)}
                    aria-invalid={shown.paidOn ? true : undefined}
                    aria-describedby={fieldDescribedBy(field('paidOn'), { error: shown.paidOn })}
                  />
                </Field>
                <Field htmlFor={field('how')} label={T.how} error={shown.how}>
                  <Select
                    id={field('how')}
                    name={PM_FIELD.paymentMode}
                    value={how}
                    onChange={(e) => setHow(e.target.value)}
                    invalid={!!shown.how}
                    aria-describedby={fieldDescribedBy(field('how'), { error: shown.how })}
                  >
                    <option value="">{T.choose}</option>
                    {PAYMENT_MADE_MODES.map((m) => (
                      <option key={m} value={m}>
                        {PAYMENT_MADE_MODE_LABEL[m]}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field htmlFor={field('reference')} label={T.reference} optional hint={T.referenceHint} error={shown.reference}>
                  <Input
                    id={field('reference')}
                    name={PM_FIELD.reference}
                    maxLength={REFERENCE_MAX}
                    autoComplete="off"
                    value={reference}
                    onChange={(e) => setReference(e.target.value)}
                    aria-invalid={shown.reference ? true : undefined}
                    aria-describedby={[fieldDescribedBy(field('reference'), { hint: true, error: shown.reference }), field('proof-rule')].filter(Boolean).join(' ')}
                  />
                </Field>
                {flightBatches && flightBatches.length > 0 ? (
                  <Field htmlFor={field('batch')} label="For tickets" optional>
                    <Select id={field('batch')} name={PM_FIELD.flightBatchId} value={batch} onChange={(e) => setBatch(e.target.value)}>
                      <option value="">All flights of this Deal</option>
                      {flightBatches.map((b) => (
                        <option key={b.id} value={b.id}>
                          {b.label}
                        </option>
                      ))}
                    </Select>
                  </Field>
                ) : null}
              </div>
              {proofId ? (
                // Not a live region: the refusal above (role="alert") is the one announcement.
                <Notice tone="success">
                  <p>{T.proofUploaded}</p>
                </Notice>
              ) : (
                <Field htmlFor={field('file')} label={T.proof} optional hint={T.proofHint} error={shown.file}>
                  <input
                    key={savedKey}
                    id={field('file')}
                    name={PM_FIELD.file}
                    type="file"
                    accept={ACCEPT}
                    aria-invalid={shown.file ? true : undefined}
                    aria-describedby={[fieldDescribedBy(field('file'), { hint: true, error: shown.file }), field('proof-rule')].filter(Boolean).join(' ')}
                    className="block w-full max-w-full text-base"
                  />
                </Field>
              )}
              {/* Review 2 D5: both "optional" inputs name this rule (one of the two is needed). */}
              <p id={field('proof-rule')} className="m-0 text-sm text-copy" data-slot="proof-rule">
                {T.proofRule}
              </p>
              <Notice tone="locked">
                <p>{PAYMENTS_MADE_NOTE}</p>
              </Notice>
              <div>
                <Submit label={T.submit} pendingLabel={T.pending} />
              </div>
            </HandForm>
          )}
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}

/** "Cancel this entry" with a reason (the holder of the open task or the branch Manager; the database decides). */
export function PaymentMadeVoidForm({
  paymentId,
  rowVersion,
  taskId,
  label,
  action,
}: {
  paymentId: string;
  rowVersion: number;
  taskId: string;
  /** Names the entry for screen readers, for example "₹25,000.00 paid 3 Dec 2026". */
  label: string;
  action: DecisionAction;
}) {
  const base = useId();
  const T = PAYMENT_MADE_FORM_TEXT;
  const [reason, setReason] = useState('');
  const [problem, setProblem] = useState<string | undefined>();
  const [state, run] = useActionState((prev: UiResult | null, fd: FormData) => guard(action)(prev as never, fd), null);
  const requestId = useRequestId(state);
  const id = `${base}-reason`;
  return (
    <details className="rounded-control border border-line bg-card px-3 py-2">
      <summary className="cursor-pointer rounded-chip text-sm font-medium text-brand-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-strong">
        {T.voidSummary}
        <span className="sr-only">: {label}</span>
      </summary>
      <HandForm
        action={run}
        noValidate
        aria-label={`${T.voidSummary}: ${label}`}
        className="mt-3 flex flex-col gap-3"
        onSubmit={(e) => {
          const len = reason.trim().length;
          const p = len < VOID_REASON_MIN || len > VOID_REASON_MAX ? T.voidReasonMissing : undefined;
          setProblem(p);
          if (p) {
            e.preventDefault();
            document.getElementById(id)?.focus();
          }
        }}
      >
        <ResultLine state={state} />
        <Hidden fields={{ [PM_FIELD.paymentId]: paymentId, [PM_FIELD.rowVersion]: rowVersion, [PM_FIELD.taskId]: taskId, [PM_FIELD.requestId]: requestId }} />
        <Field htmlFor={id} label={T.voidReason} hint={T.voidHint} error={problem}>
          <Textarea
            id={id}
            name={PM_FIELD.reason}
            rows={2}
            maxLength={VOID_REASON_MAX}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            invalid={!!problem}
            aria-describedby={fieldDescribedBy(id, { hint: true, error: problem })}
          />
        </Field>
        <div>
          <Submit label={T.voidSubmit} pendingLabel={T.voidPending} variant="secondary" />
        </div>
      </HandForm>
    </details>
  );
}
