'use client';

import { Send } from 'lucide-react';
import { useActionState, useEffect, useId, useRef, useState } from 'react';
import { HandForm, useSavedKey } from '@/components/hand-form';
import {
  AlertDialog,
  AlertDialogBody,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';
import { Drawer, DrawerBody, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle, DrawerTrigger } from '@/components/ui/drawer';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { MoneyInput } from '@/components/ui/money-input';
import { Notice } from '@/components/ui/notice';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import { rupeesToPaise } from '@/lib/money';
import { formatPaise } from '@/modules/deals/dto';
import { paiseToRupeesInput } from '@/modules/fulfilment/forms';
import {
  PA_ERROR_TEXT,
  PA_FIELD,
  PA_FILE_ACCEPT,
  PA_FILE_MAX_BYTES,
  PA_MAX_PAISE,
  PA_NOTE_MAX,
  PA_PART_LABEL,
  PA_PARTS,
  PA_TASK_TEXT,
  PA_UNKNOWN_OUTCOME_TEXT,
  type PaPart,
} from '@/modules/payment-approval/contracts';
import { isDueDateValid } from '@/modules/payment-approval/forms';
import { SM_FIELD } from '@/modules/supplier-money/contracts';
import { guard, Hidden, ResultLine, Submit, useRequestId, type DecisionAction, type UiResult } from '../accounts/supplier-forms';

/*
 * Payment approval (contract batch 3, section 8.1): the "Ask for payment"
 * drawer (also "Change and send again" on a returned request) and the
 * "Cancel request" confirm dialog of the Purchase "Payment requests" card.
 * Client only; every action arrives as a prop (the route passes the real
 * server action, the preview gallery a stub), so this file never imports
 * server code. The supplier's bill is uploaded first with the existing
 * supplier-money upload (kind proforma) and its id sent with the request; a
 * refusal keeps everything typed and an uploaded bill is not uploaded twice.
 * Nothing here sends money: the branch Manager approves, Accounts pays. The
 * database checks every rule again (holder, final rate, parts, amounts left).
 */

export const PA_FORM_TEXT = {
  choose: 'Choose',
  close: 'Close',
  closeWithout: 'Close without sending',
  leftHint: (amount: string) => `Left to ask for: ${amount}.`,
  partMissing: 'Choose the part.',
  amountMissing: 'Enter the amount in rupees, above zero.',
  dueInvalid: 'Enter a real date, or leave it empty.',
  noteTooLong: `Shorten the note to ${PA_NOTE_MAX} characters or fewer.`,
  fileTooBig: PA_ERROR_TEXT.evidence_rejected,
  billUploaded: 'The bill is uploaded. Press “Send to the branch Manager” again to finish.',
  cancelling: 'Cancelling…',
} as const;

type Problems = Partial<Record<'part' | 'amount' | 'dueDate' | 'note' | 'file', string>>;

/** The database's hint (the refused input) to the field it highlights. */
const HINT_TO_FIELD: Readonly<Record<string, keyof Problems>> = {
  [PA_FIELD.part]: 'part',
  [PA_FIELD.amountRupees]: 'amount',
  [PA_FIELD.amountPaise]: 'amount',
  amount: 'amount',
  [PA_FIELD.dueDate]: 'dueDate',
  [PA_FIELD.note]: 'note',
  [PA_FIELD.billEvidenceId]: 'file',
  [PA_FIELD.file]: 'file',
};

function refusedField(state: UiResult | null): keyof Problems | null {
  if (!state || state.ok) return null;
  const hint = (state as { field?: unknown }).field;
  return typeof hint === 'string' ? (HINT_TO_FIELD[hint] ?? null) : null;
}

export interface PaymentRequestActions {
  /** uploadSupplierMoneyFileAction (kind proforma): returns `{ data: { evidenceId } }`. */
  upload: DecisionAction;
  /** askPaymentAction. */
  ask: DecisionAction;
  /** resubmitPaymentAction. */
  resubmit: DecisionAction;
  /** cancelPaymentRequestAction. */
  cancel: DecisionAction;
}

export interface AskPaymentDrawerProps {
  taskId: string;
  /** Change and send again: the returned request. Absent: a new request. */
  paymentId?: string;
  /** The final rate version the screen showed (the database refuses a changed one). */
  costVersionNo: number;
  supplierName: string | null;
  /** "<service> · <Deal reference>". */
  context: string;
  /** What is left to ask for (paise); prefills the amount of a new request. */
  leftToAskPaise: string | null;
  /** Booking confirmed: balance and full payment can be asked for. */
  confirmed: boolean;
  /** Change and send again: the returned request's values. */
  initial?: { part: PaPart; amountPaise: string; dueDate: string | null; note: string | null };
  action: DecisionAction;
  upload: DecisionAction;
  /** Preview gallery only: open on load. */
  initialOpen?: boolean;
  /** Preview gallery only: a reply already received. */
  initialResult?: UiResult | null;
}

export function AskPaymentDrawer(props: AskPaymentDrawerProps) {
  const { taskId, paymentId, costVersionNo, supplierName, context, leftToAskPaise, confirmed, initial, action, upload } = props;
  const T = PA_TASK_TEXT;
  const F = PA_FORM_TEXT;
  const resubmit = !!paymentId;
  const base = useId();
  const field = (n: string) => `${base}-${n}`;
  const [open, setOpen] = useState(props.initialOpen ?? false);
  const [part, setPart] = useState<string>(initial?.part ?? '');
  const [amount, setAmount] = useState(paiseToRupeesInput(initial ? initial.amountPaise : leftToAskPaise));
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? '');
  const [note, setNote] = useState(initial?.note ?? '');
  const [billId, setBillId] = useState<string | null>(null);
  const [problems, setProblems] = useState<Problems>({});
  const [uploadRequestId] = useState(() => crypto.randomUUID());

  const [state, run] = useActionState(async (prev: UiResult | null, fd: FormData): Promise<UiResult> => {
    let evidenceId = billId;
    const file = fd.get(PA_FIELD.file);
    if (!evidenceId && file instanceof File && file.size > 0) {
      const up = new FormData();
      up.set(SM_FIELD.kind, 'proforma');
      up.set(SM_FIELD.taskId, taskId);
      up.set(SM_FIELD.requestId, uploadRequestId);
      up.set(SM_FIELD.file, file);
      const uploaded = await guard(upload)(prev as never, up);
      if (!uploaded.ok) {
        const refused: UiResult & { field: string } = { ...uploaded, field: PA_FIELD.file };
        return refused;
      }
      const data = (uploaded as { data?: { evidenceId?: string } }).data;
      if (!data?.evidenceId) return { ok: false, code: 'unexpected', message: PA_UNKNOWN_OUTCOME_TEXT };
      evidenceId = data.evidenceId;
    }
    fd.delete(PA_FIELD.file);
    if (evidenceId) fd.set(PA_FIELD.billEvidenceId, evidenceId);
    const result = await guard(action)(prev as never, fd);
    // Remembered only after a refusal, so a second press does not upload the bill again.
    if (!result.ok) setBillId(evidenceId);
    return result;
  }, props.initialResult ?? null);
  const requestId = useRequestId(state);
  const savedKey = useSavedKey(state && state.ok ? state : null);
  const refused = refusedField(state);
  const shown: Problems = refused && state && !state.ok && !problems[refused] ? { ...problems, [refused]: state.message } : problems;
  const leftText = leftToAskPaise && leftToAskPaise !== '0' && !resubmit ? F.leftHint(formatPaise(leftToAskPaise)) : undefined;
  const partHint = confirmed ? undefined : T.partHint;

  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setProblems({});
      }}
    >
      <DrawerTrigger asChild>
        <Button variant={resubmit ? 'secondary' : 'primary'} size={resubmit ? 'sm' : undefined}>
          {resubmit ? null : <Send aria-hidden="true" />}
          {resubmit ? T.resubmit : T.ask}
        </Button>
      </DrawerTrigger>
      <DrawerContent className="w-[min(36rem,100vw)] max-sm:rounded-none" closeLabel={F.closeWithout}>
        <DrawerHeader>
          <DrawerTitle className="m-0 text-lg font-semibold text-ink">{resubmit ? T.resubmit : T.drawerTitle}</DrawerTitle>
          <DrawerDescription className="m-0 text-sm text-quiet">{context}</DrawerDescription>
        </DrawerHeader>
        <DrawerBody className="flex flex-col gap-4">
          {state?.ok ? (
            <>
              <ResultLine state={state} />
              <div>
                <Button variant="secondary" onClick={() => setOpen(false)}>
                  {F.close}
                </Button>
              </div>
            </>
          ) : (
            <HandForm
              action={run}
              noValidate
              aria-label={resubmit ? T.resubmit : T.drawerTitle}
              className="flex flex-col gap-4"
              encType="multipart/form-data"
              onSubmit={(e) => {
                const p: Problems = {};
                if (!(PA_PARTS as readonly string[]).includes(part)) p.part = F.partMissing;
                const paise = rupeesToPaise(amount, { max: PA_MAX_PAISE });
                if (!paise || paise === '0') p.amount = F.amountMissing;
                if (dueDate !== '' && !isDueDateValid(dueDate)) p.dueDate = F.dueInvalid;
                if (note.trim().length > PA_NOTE_MAX) p.note = F.noteTooLong;
                const fileInput = document.getElementById(field('file')) as HTMLInputElement | null;
                const chosen = fileInput?.files && fileInput.files.length > 0 ? fileInput.files[0]! : null;
                if (chosen && chosen.size > PA_FILE_MAX_BYTES) p.file = F.fileTooBig;
                setProblems(p);
                const first = (['part', 'amount', 'dueDate', 'note', 'file'] as const).find((k) => p[k]);
                if (first) {
                  e.preventDefault();
                  document.getElementById(field(first))?.focus();
                }
              }}
            >
              <ResultLine state={state} />
              <Hidden
                fields={{
                  ...(resubmit ? { [PA_FIELD.paymentId]: paymentId! } : { [PA_FIELD.taskId]: taskId }),
                  [PA_FIELD.requestId]: requestId,
                  [PA_FIELD.expectedCostVersionNo]: costVersionNo,
                }}
              />
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field htmlFor={field('paidTo')} label={T.paidTo}>
                  <Input id={field('paidTo')} value={supplierName ?? ''} readOnly aria-readonly="true" />
                </Field>
                <Field htmlFor={field('part')} label={T.part} hint={partHint} error={shown.part}>
                  <Select
                    id={field('part')}
                    name={PA_FIELD.part}
                    value={part}
                    onChange={(e) => setPart(e.target.value)}
                    invalid={!!shown.part}
                    aria-describedby={fieldDescribedBy(field('part'), { hint: !!partHint, error: shown.part })}
                  >
                    <option value="">{F.choose}</option>
                    {PA_PARTS.map((p) => (
                      <option key={p} value={p}>
                        {PA_PART_LABEL[p]}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field htmlFor={field('amount')} label={T.amount} hint={leftText} error={shown.amount}>
                  <MoneyInput
                    id={field('amount')}
                    name={PA_FIELD.amountRupees}
                    value={amount}
                    onChange={(e) => setAmount(e.target.value)}
                    invalid={!!shown.amount}
                    aria-describedby={fieldDescribedBy(field('amount'), { hint: !!leftText, error: shown.amount })}
                  />
                </Field>
                <Field htmlFor={field('dueDate')} label={T.payBy} optional error={shown.dueDate}>
                  <Input
                    id={field('dueDate')}
                    name={PA_FIELD.dueDate}
                    type="date"
                    min="2000-01-01"
                    max="2100-12-31"
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                    aria-invalid={shown.dueDate ? true : undefined}
                    aria-describedby={fieldDescribedBy(field('dueDate'), { error: shown.dueDate })}
                  />
                </Field>
              </div>
              <Field htmlFor={field('note')} label={T.note} optional error={shown.note}>
                <Textarea
                  id={field('note')}
                  name={PA_FIELD.note}
                  rows={3}
                  maxLength={PA_NOTE_MAX}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                  invalid={!!shown.note}
                  aria-describedby={fieldDescribedBy(field('note'), { error: shown.note })}
                />
              </Field>
              {billId ? (
                // Not a live region: the refusal above (role="alert") is the one announcement.
                <Notice tone="success">
                  <p>{F.billUploaded}</p>
                </Notice>
              ) : (
                <Field htmlFor={field('file')} label={T.bill} hint={T.billHint} error={shown.file}>
                  <input
                    key={savedKey}
                    id={field('file')}
                    name={PA_FIELD.file}
                    type="file"
                    accept={PA_FILE_ACCEPT}
                    aria-invalid={shown.file ? true : undefined}
                    aria-describedby={fieldDescribedBy(field('file'), { hint: true, error: shown.file })}
                    className="block w-full max-w-full text-base"
                  />
                </Field>
              )}
              <Notice tone="locked">
                <p>{T.footNote}</p>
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

/** "Cancel request" on a pending request of the requester: confirm first, nothing was paid. */
export function CancelRequestButton({
  paymentId,
  rowVersion,
  taskId,
  refNo,
  action,
  initialOpen = false,
}: {
  paymentId: string;
  rowVersion: number;
  taskId: string;
  /** Names the request for screen readers ("SP-2026-000123"). */
  refNo: string;
  action: DecisionAction;
  /** Preview gallery only. */
  initialOpen?: boolean;
}) {
  const T = PA_TASK_TEXT;
  const [open, setOpen] = useState(initialOpen);
  const [state, run, pending] = useActionState((prev: UiResult | null, fd: FormData) => guard(action)(prev as never, fd), null);
  const requestId = useRequestId(state);
  const [seen, setSeen] = useState(state);
  const refusalRef = useRef<HTMLDivElement>(null);
  if (state !== seen) {
    setSeen(state);
    if (state?.ok) setOpen(false);
  }
  useEffect(() => {
    if (state && !state.ok) refusalRef.current?.focus();
  }, [state]);

  return (
    <div className="flex flex-col items-start gap-1.5" data-slot="cancel-request">
      <AlertDialog open={open} onOpenChange={(next) => (pending ? null : setOpen(next))}>
        <AlertDialogTrigger asChild>
          <Button variant="secondary" size="sm">
            {T.cancel}
            <span className="sr-only"> {refNo}</span>
          </Button>
        </AlertDialogTrigger>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{T.cancelTitle}</AlertDialogTitle>
            <AlertDialogDescription>
              {refNo}. {T.cancelEffect}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <HandForm action={run} noValidate aria-label={T.cancelTitle}>
            <AlertDialogBody>
              {state && !state.ok ? (
                <div ref={refusalRef} tabIndex={-1} className="outline-none">
                  <Notice tone="danger" role="alert" title="Not changed">
                    <p>{state.message}</p>
                  </Notice>
                </div>
              ) : null}
              <Hidden fields={{ [PA_FIELD.paymentId]: paymentId, [PA_FIELD.rowVersion]: rowVersion, [PA_FIELD.taskId]: taskId, [PA_FIELD.requestId]: requestId }} />
            </AlertDialogBody>
            <AlertDialogFooter>
              <AlertDialogCancel asChild>
                <Button variant="secondary" disabled={pending}>
                  {T.goBack}
                </Button>
              </AlertDialogCancel>
              <Button type="submit" variant="danger" loading={pending}>
                {T.cancelConfirm}
              </Button>
            </AlertDialogFooter>
          </HandForm>
        </AlertDialogContent>
      </AlertDialog>
      {/* Always in the page, so screen readers announce the words when they appear. */}
      <p role="status" className="m-0 text-sm text-copy">
        {state?.ok ? state.message : null}
      </p>
    </div>
  );
}

