'use client';

import { unstable_rethrow } from 'next/navigation';
import { useEffect, useId, useRef, useState, type SubmitEvent } from 'react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { ErrorSummary } from '@/components/ui/error-summary';
import { Field, fieldDescribedBy } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Select } from '@/components/ui/select';
import { refusalTitle } from '@/lib/unknown-outcome';
import { formatPaise } from '@/modules/deals/dto';
import {
  PA_FIELD,
  PA_FILE_ACCEPT,
  PA_FILE_MAX_BYTES,
  PA_PAY_MODE_LABEL,
  PA_PAY_MODES,
  PA_RECORD_TEXT,
  PA_REFERENCE_MAX,
  PA_UNKNOWN_OUTCOME_TEXT,
  paRowField,
  type PaActionResult,
  type PaToPayRow,
} from '@/modules/payment-approval/contracts';
import { isPaidOnValid, isReferenceValid } from '@/modules/payment-approval/forms';

/*
 * "Record payment" / "Record N payments" (issues batch 3, contract 8.3).
 * One dialog for a single request and for several ticked requests. Accounts
 * records only what has already left the bank: per row the approved amount
 * (shown, fixed), the date it was paid, how, the bank reference (required)
 * and an optional proof file. Proof files are uploaded first, one per row,
 * and their ids are sent with the payments; an uploaded file is never sent
 * twice. Bulk recording is all or nothing: a refused row saves nothing, the
 * message names the row at the top, everything typed stays, and focus moves
 * to that row's field. Every action arrives as a prop (the route passes the
 * real server action, the preview gallery a stub), so this file never imports
 * server code. The database checks every rule again.
 *
 * Pattern: the shadcn "Data Table" idea on 21st.dev (id 1050: tick boxes, a
 * selection count, one bulk action) built from the live Dialog, Field and
 * ErrorSummary parts; no code copied, no new dependency.
 */

/** A server action (prev, formData) => result; typed loosely on prev so every payment approval action fits. */
export type PaClientAction = (prev: never, formData: FormData) => Promise<PaActionResult<unknown>>;

export interface RecordPaymentsActions {
  /** One request: supplier_payment_request_pay. */
  record: PaClientAction;
  /** Two or more: supplier_payment_requests_pay_bulk. */
  recordBulk: PaClientAction;
  /** Proof file of one request (returns { evidenceId }). */
  upload: PaClientAction;
}

type RowField = 'paidOn' | 'paymentMode' | 'reference' | 'file';

interface RowValues {
  paidOn: string;
  paymentMode: string;
  reference: string;
  /** Proof already uploaded for this row (kept across a refusal). */
  proofId: string | null;
}

/** A refusal shown at the top: the row (index from 0, null for the whole dialog), the field and the message. */
export interface RecordProblem {
  rowIndex: number | null;
  field: RowField | null;
  message: string;
}

const EMPTY_ROW: RowValues = { paidOn: '', paymentMode: '', reference: '', proofId: null };

/** The database's hint (the refused input) to the field of the row. */
const HINT_TO_FIELD: Readonly<Record<string, RowField>> = {
  paidOn: 'paidOn',
  paymentMode: 'paymentMode',
  reference: 'reference',
  proofEvidenceId: 'file',
  file: 'file',
};

async function call(action: PaClientAction, formData: FormData): Promise<PaActionResult<unknown>> {
  try {
    return await action(null as never, formData);
  } catch (error) {
    unstable_rethrow(error);
    return { ok: false, code: 'invalid_input', message: PA_UNKNOWN_OUTCOME_TEXT };
  }
}

export function RecordPaymentsDialog({
  open,
  onOpenChange,
  rows,
  actions,
  today,
  onRecorded,
  onCloseFocus,
  initialValues,
  initialProblem,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The requests to record (one, or the ticked ones), in table order. */
  rows: PaToPayRow[];
  actions: RecordPaymentsActions;
  /** YYYY-MM-DD (India): the latest "Paid on". */
  today: string;
  /** After a confirmed save: the done message for the page; closed when the page has closed (nothing left). */
  onRecorded: (message: string, closed: boolean) => void;
  /** Where focus goes when the dialog closes (the button that opened it). */
  onCloseFocus?: () => void;
  /** Preview gallery only: values already typed. */
  initialValues?: Array<Partial<RowValues>>;
  /** Preview gallery only: a refusal already received. */
  initialProblem?: RecordProblem | null;
}) {
  const n = rows.length;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-3xl"
        closeLabel="Close without recording"
        onCloseAutoFocus={(event) => {
          if (onCloseFocus) {
            event.preventDefault();
            onCloseFocus();
          }
        }}
      >
        <DialogHeader>
          <DialogTitle>{PA_RECORD_TEXT.titleN(n)}</DialogTitle>
          <DialogDescription>{PA_RECORD_TEXT.intro}</DialogDescription>
        </DialogHeader>
        {open && n > 0 ? (
          <RecordPaymentsForm
            key={rows.map((r) => r.id).join(',')}
            rows={rows}
            actions={actions}
            today={today}
            onRecorded={onRecorded}
            initialValues={initialValues}
            initialProblem={initialProblem ?? null}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function RecordPaymentsForm({
  rows,
  actions,
  today,
  onRecorded,
  initialValues,
  initialProblem,
}: {
  rows: PaToPayRow[];
  actions: RecordPaymentsActions;
  today: string;
  onRecorded: (message: string, closed: boolean) => void;
  initialValues?: Array<Partial<RowValues>>;
  initialProblem: RecordProblem | null;
}) {
  const base = useId();
  const T = PA_RECORD_TEXT;
  const bulk = rows.length > 1;
  const [values, setValues] = useState<RowValues[]>(() => rows.map((_, i) => ({ ...EMPTY_ROW, ...(initialValues?.[i] ?? {}) })));
  const [allPaidOn, setAllPaidOn] = useState('');
  const [allMode, setAllMode] = useState('');
  const [problem, setProblem] = useState<RecordProblem | null>(initialProblem);
  const [tick, setTick] = useState(0);
  const [pending, setPending] = useState(false);
  // One request id for this dialog until a confirmed save: a retry after a lost reply is the same request.
  const [requestId] = useState(() => crypto.randomUUID());
  const [uploadIds] = useState(() => rows.map(() => crypto.randomUUID()));
  const focusDone = useRef(-1);

  const fieldId = (i: number, f: RowField | 'amount') => `${base}-r${i}-${f}`;
  const summaryId = `${base}-summary`;

  // After a refusal: focus the refused field, or the summary when the refusal names no field.
  useEffect(() => {
    if (!problem || focusDone.current === tick) return;
    focusDone.current = tick;
    const target = problem.rowIndex !== null && problem.field ? document.getElementById(`${base}-r${problem.rowIndex}-${problem.field}`) : null;
    (target ?? document.getElementById(`${base}-summary`))?.focus();
  }, [problem, tick, base]);

  const set = (i: number, patch: Partial<RowValues>) => setValues((v) => v.map((row, j) => (j === i ? { ...row, ...patch } : row)));

  const show = (p: RecordProblem) => {
    setProblem(p);
    setTick((t) => t + 1);
  };

  const fileOf = (i: number): File | null => {
    const input = document.getElementById(fieldId(i, 'file')) as HTMLInputElement | null;
    return input?.files && input.files.length > 0 ? input.files[0]! : null;
  };

  /** Client mirror of the database checks, first problem in screen order. */
  const check = (): RecordProblem | null => {
    for (let i = 0; i < rows.length; i += 1) {
      const v = values[i]!;
      if (!isPaidOnValid(v.paidOn, today)) return { rowIndex: i, field: 'paidOn', message: T.dateMissing };
      if (!(PA_PAY_MODES as readonly string[]).includes(v.paymentMode)) return { rowIndex: i, field: 'paymentMode', message: T.modeMissing };
      if (!isReferenceValid(v.reference)) return { rowIndex: i, field: 'reference', message: T.referenceMissing };
      const file = v.proofId ? null : fileOf(i);
      if (file && file.size > PA_FILE_MAX_BYTES) return { rowIndex: i, field: 'file', message: T.fileTooBig };
    }
    return null;
  };

  const submit = async (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending) return;
    const local = check();
    if (local) {
      show(local);
      return;
    }
    setPending(true);

    // 1. Proof files first, one per row; an uploaded file is remembered so a retry does not send it again.
    const proofIds = values.map((v) => v.proofId);
    for (let i = 0; i < rows.length; i += 1) {
      const file = proofIds[i] ? null : fileOf(i);
      if (!file) continue;
      const up = new FormData();
      up.set(PA_FIELD.paymentId, rows[i]!.id);
      up.set(PA_FIELD.requestId, uploadIds[i]!);
      up.set(PA_FIELD.file, file);
      const uploaded = await call(actions.upload, up);
      const evidenceId = uploaded.ok ? (uploaded.data as { evidenceId?: string } | undefined)?.evidenceId : undefined;
      if (!uploaded.ok || !evidenceId) {
        setValues((v) => v.map((row, j) => ({ ...row, proofId: proofIds[j] ?? null })));
        setPending(false);
        show({ rowIndex: i, field: 'file', message: uploaded.message });
        return;
      }
      proofIds[i] = evidenceId;
    }
    setValues((v) => v.map((row, j) => ({ ...row, proofId: proofIds[j] ?? null })));

    // 2. The payments: one request, or all of them in one action (all or nothing).
    const fd = new FormData();
    fd.set(PA_FIELD.requestId, requestId);
    if (!bulk) {
      const r = rows[0]!;
      const v = values[0]!;
      fd.set(PA_FIELD.paymentId, r.id);
      fd.set(PA_FIELD.rowVersion, String(r.rowVersion));
      fd.set(PA_FIELD.amountPaise, r.amountPaise);
      fd.set(PA_FIELD.paidOn, v.paidOn);
      fd.set(PA_FIELD.paymentMode, v.paymentMode);
      fd.set(PA_FIELD.reference, v.reference);
      if (proofIds[0]) fd.set(PA_FIELD.proofEvidenceId, proofIds[0]);
    } else {
      rows.forEach((r, i) => {
        const v = values[i]!;
        fd.set(paRowField(i, 'paymentId'), r.id);
        fd.set(paRowField(i, 'rowVersion'), String(r.rowVersion));
        fd.set(paRowField(i, 'amountPaise'), r.amountPaise);
        fd.set(paRowField(i, 'paidOn'), v.paidOn);
        fd.set(paRowField(i, 'paymentMode'), v.paymentMode);
        fd.set(paRowField(i, 'reference'), v.reference);
        if (proofIds[i]) fd.set(paRowField(i, 'proofEvidenceId'), proofIds[i]!);
      });
    }
    const result = await call(bulk ? actions.recordBulk : actions.record, fd);
    setPending(false);
    if (result.ok) {
      setProblem(null);
      onRecorded(result.message, result.closed === true);
      return;
    }
    const rowIndex = bulk ? (result.row ? result.row - 1 : null) : 0;
    const field = result.field ? (HINT_TO_FIELD[result.field] ?? null) : null;
    show({ rowIndex: rowIndex !== null && rowIndex < rows.length ? rowIndex : null, field, message: result.message });
  };

  const summaryLine =
    problem && problem.rowIndex !== null && bulk ? T.rowError(problem.rowIndex + 1, rows[problem.rowIndex]!.refNo, problem.message) : problem?.message;
  const fieldError = (i: number, f: RowField) => (problem && problem.rowIndex === i && problem.field === f ? problem.message : undefined);
  const describe = (i: number, f: RowField, hint: boolean) => fieldDescribedBy(fieldId(i, f), { hint, error: fieldError(i, f) });

  return (
    <form onSubmit={submit} noValidate aria-label={T.titleN(rows.length)} encType="multipart/form-data">
      <DialogBody className="flex flex-col gap-4">
        {problem ? (
          <div id={summaryId} tabIndex={-1} className="outline-none">
            <ErrorSummary
              key={tick}
              title={refusalTitle(problem, T.nothingSaved)}
              focusOnMount={false}
              items={problem.rowIndex !== null && problem.field ? [{ fieldId: fieldId(problem.rowIndex, problem.field), text: summaryLine }] : []}
            >
              {problem.rowIndex !== null && problem.field ? null : <p className="m-0 mt-0.75">{summaryLine}</p>}
            </ErrorSummary>
          </div>
        ) : null}

        {bulk ? (
          <fieldset className="m-0 flex flex-col gap-3 rounded-control border border-line bg-canvas px-4 py-3" data-slot="apply-all">
            <legend className="px-1 text-sm font-semibold text-ink">{T.applyAll}</legend>
            <div className="grid grid-cols-1 items-end gap-3 sm:grid-cols-[1fr_1fr_auto]">
              <Field htmlFor={`${base}-all-paidOn`} label={T.paidOn}>
                <Input id={`${base}-all-paidOn`} type="date" min="2000-01-01" max={today} value={allPaidOn} onChange={(e) => setAllPaidOn(e.target.value)} />
              </Field>
              <Field htmlFor={`${base}-all-mode`} label={T.paidBy}>
                <Select id={`${base}-all-mode`} value={allMode} onChange={(e) => setAllMode(e.target.value)}>
                  <option value="">{T.choose}</option>
                  {PA_PAY_MODES.map((m) => (
                    <option key={m} value={m}>
                      {PA_PAY_MODE_LABEL[m]}
                    </option>
                  ))}
                </Select>
              </Field>
              <Button
                variant="secondary"
                onClick={() =>
                  setValues((v) => v.map((row) => ({ ...row, ...(allPaidOn ? { paidOn: allPaidOn } : {}), ...(allMode ? { paymentMode: allMode } : {}) })))
                }
              >
                {T.applyAll}
              </Button>
            </div>
          </fieldset>
        ) : null}

        {rows.map((r, i) => {
          const v = values[i]!;
          return (
            <fieldset key={r.id} className="m-0 flex min-w-0 flex-col gap-3 rounded-control border border-line px-4 py-3" data-row={i + 1}>
              <legend className="px-1 text-base font-semibold wrap-anywhere text-ink">{T.rowLegend(r.refNo, r.supplierName)}</legend>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field htmlFor={fieldId(i, 'amount')} label={T.amount}>
                  <Input id={fieldId(i, 'amount')} readOnly value={formatPaise(r.amountPaise)} className="tabular-nums" />
                </Field>
                <Field htmlFor={fieldId(i, 'paidOn')} label={T.paidOn} error={fieldError(i, 'paidOn')}>
                  <Input
                    id={fieldId(i, 'paidOn')}
                    type="date"
                    min="2000-01-01"
                    max={today}
                    value={v.paidOn}
                    onChange={(e) => set(i, { paidOn: e.target.value })}
                    aria-invalid={fieldError(i, 'paidOn') ? true : undefined}
                    aria-describedby={describe(i, 'paidOn', false)}
                  />
                </Field>
                <Field htmlFor={fieldId(i, 'paymentMode')} label={T.paidBy} error={fieldError(i, 'paymentMode')}>
                  <Select
                    id={fieldId(i, 'paymentMode')}
                    value={v.paymentMode}
                    onChange={(e) => set(i, { paymentMode: e.target.value })}
                    invalid={!!fieldError(i, 'paymentMode')}
                    aria-describedby={describe(i, 'paymentMode', false)}
                  >
                    <option value="">{T.choose}</option>
                    {PA_PAY_MODES.map((m) => (
                      <option key={m} value={m}>
                        {PA_PAY_MODE_LABEL[m]}
                      </option>
                    ))}
                  </Select>
                </Field>
                <Field htmlFor={fieldId(i, 'reference')} label={T.reference} hint={T.referenceHint} error={fieldError(i, 'reference')}>
                  <Input
                    id={fieldId(i, 'reference')}
                    maxLength={PA_REFERENCE_MAX}
                    autoComplete="off"
                    value={v.reference}
                    onChange={(e) => set(i, { reference: e.target.value })}
                    aria-invalid={fieldError(i, 'reference') ? true : undefined}
                    aria-describedby={describe(i, 'reference', true)}
                  />
                </Field>
                {v.proofId ? (
                  <div className="sm:col-span-2">
                    <Notice tone="success">
                      <p>Proof file uploaded.</p>
                    </Notice>
                  </div>
                ) : (
                  <Field htmlFor={fieldId(i, 'file')} label={T.proof} error={fieldError(i, 'file')} className="sm:col-span-2">
                    <input
                      id={fieldId(i, 'file')}
                      type="file"
                      accept={PA_FILE_ACCEPT}
                      aria-invalid={fieldError(i, 'file') ? true : undefined}
                      aria-describedby={describe(i, 'file', false)}
                      className="block w-full max-w-full text-base"
                    />
                  </Field>
                )}
              </div>
            </fieldset>
          );
        })}
      </DialogBody>
      <DialogFooter>
        <DialogClose asChild>
          <Button variant="secondary" disabled={pending}>
            {T.cancel}
          </Button>
        </DialogClose>
        <Button type="submit" variant="primary" loading={pending}>
          {pending ? T.pending : T.confirmN(rows.length)}
        </Button>
      </DialogFooter>
    </form>
  );
}
