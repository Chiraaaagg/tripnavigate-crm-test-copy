'use client';

import { useRouter } from 'next/navigation';
import { useId, useState, type FormEvent, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox, ChoiceGroup } from '@/components/ui/choice';
import { Drawer, DrawerBody, DrawerContent, DrawerDescription, DrawerHeader, DrawerTitle } from '@/components/ui/drawer';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { MoneyInput } from '@/components/ui/money-input';
import { Select } from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { DeskResultLine, useDeskCommand, useRefusedControl, type DeskResult } from '@/views/accounts-desk/desk-kit';
import { leftToSplit, leftToSplitText, officialTotalCompare, PILOT_EXTRA_REASON_WORDS, rupees } from './bill-labels';
import type { FlightSplitBatch } from './bill-types';

/*
 * Bills screens, client parts (issues batch 6, contract 10.6): the bill
 * drawer frame, the official invoice form, the Split ticket cost card's
 * form, the Pilot check "Add an official invoice" form and the Settings
 * "Bills" pilot branch form. Same rules as the Accounts desk kit: one
 * request id per form, renewed only after a confirmed success; a refusal
 * keeps every typed value, marks and focuses the field it names and is
 * announced; the button never hides, it says "Saving…" while pending. Field
 * names are agent B's (official-refs-actions.ts, flight-split-actions.ts,
 * bill-settings-actions.ts).
 */

const WRAP = 'h-auto min-h-9 max-w-full py-1 whitespace-normal text-left';

function Hidden({ fields, requestId }: { fields: Record<string, string | number | null | undefined>; requestId?: string }) {
  return (
    <>
      {Object.entries(fields).map(([name, value]) => (value === null || value === undefined ? null : <input key={name} type="hidden" name={name} value={String(value)} />))}
      {requestId ? <input type="hidden" name="requestId" value={requestId} /> : null}
    </>
  );
}

/** One inline form: the shared command hook, refusal focus and the result line under the button. */
function useInlineForm(action: DecisionAction, initialState: DeskResult | null) {
  const cmd = useDeskCommand(action, initialState);
  const [form, setForm] = useState<HTMLFormElement | null>(null);
  const resultId = useId();
  const refused = cmd.state && !cmd.state.ok ? cmd.state : null;
  useRefusedControl(form, refused, resultId);
  return { cmd, setForm, resultId };
}

function Submit({ pending, label, pendingLabel, variant = 'primary' }: { pending: boolean; label: string; pendingLabel: string; variant?: 'primary' | 'secondary' }) {
  return (
    <Button
      type="submit"
      variant={variant}
      size="sm"
      className={WRAP}
      aria-disabled={pending || undefined}
      onClick={(e) => {
        if (pending) e.preventDefault();
      }}
    >
      {pending ? pendingLabel : label}
    </Button>
  );
}

function ResultLine({ id, state, okTitle }: { id: string; state: DeskResult | null; okTitle: string }) {
  return state ? <DeskResultLine id={id} state={state} okTitle={okTitle} /> : <div id={id} role="status" aria-live="polite" className="contents" />;
}

// ---------------------------------------------------------------------------
// Drawer
// ---------------------------------------------------------------------------

/**
 * The bill panel as a side drawer over the Bills list (`?doc=`). Closing it
 * goes back to the list address without `doc`. With `focus`, the element
 * `#bill-<focus>` gets focus when it opens (the row's "Add invoice number",
 * "Check cost" or "Split ticket cost" button).
 */
export function BillDrawer({ title, description, closeHref, focus, children }: { title: string; description: ReactNode; closeHref: string; focus?: string | null; children: ReactNode }) {
  const router = useRouter();
  const [open, setOpen] = useState(true);
  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) router.push(closeHref, { scroll: false });
      }}
    >
      <DrawerContent
        className="w-[min(42rem,calc(100vw-1rem))]"
        closeLabel="Close the bill"
        onOpenAutoFocus={(e) => {
          const el = focus ? document.getElementById(`bill-${focus}`) : null;
          if (el) {
            e.preventDefault();
            el.focus();
          }
        }}
      >
        <DrawerHeader>
          <DrawerTitle className="m-0 text-xl font-semibold text-ink">{title}</DrawerTitle>
          <DrawerDescription className="m-0 text-sm text-quiet">{description}</DrawerDescription>
        </DrawerHeader>
        <DrawerBody className="flex flex-col gap-4">{children}</DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}

// ---------------------------------------------------------------------------
// Official invoice number
// ---------------------------------------------------------------------------

/**
 * "Official invoice number" form (billing plan 3.3; fixes-accounts.md
 * shortened hint): number, date, optional total. A typed total that differs
 * from the bill opens the required "Why the totals differ" box before the
 * save (the database refuses a differing total without a reason).
 */
export function OfficialInvoiceForm({
  action,
  documentId,
  dealId,
  crmTotalPaise,
  initialState = null,
}: {
  action: DecisionAction;
  documentId: string;
  dealId: string;
  crmTotalPaise: string;
  initialState?: DeskResult | null;
}) {
  const { cmd, setForm, resultId } = useInlineForm(action, initialState);
  const [total, setTotal] = useState('');
  const cmp = officialTotalCompare(total, crmTotalPaise);
  const uid = useId();
  return (
    <form ref={setForm} noValidate onSubmit={(e) => cmd.submit(e)} className="flex flex-col gap-3" aria-label="Add the official invoice number">
      <Hidden fields={{ documentId, dealId }} requestId={cmd.requestId} />
      <Field htmlFor="bill-official" label="Official invoice number" hint="As printed on the customer’s invoice, for example DTI/2627/06.">
        <Input id="bill-official" name="invoiceRef" required maxLength={40} autoComplete="off" spellCheck={false} aria-describedby="bill-official-hint" />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field htmlFor={`${uid}-date`} label="Invoice date">
          <Input id={`${uid}-date`} name="invoiceDate" type="date" required />
        </Field>
        <Field htmlFor={`${uid}-total`} label="Total on that invoice" optional hint={cmp.state === 'differs' ? `Differs from this bill by ${rupees(cmp.differencePaise)}.` : cmp.state === 'matches' ? 'Matches this bill.' : undefined}>
          <MoneyInput id={`${uid}-total`} name="officialTotal" value={total} onChange={(e) => setTotal(e.target.value)} aria-describedby={cmp.state === 'differs' || cmp.state === 'matches' ? `${uid}-total-hint` : undefined} />
        </Field>
      </div>
      {cmp.state === 'differs' ? (
        <Field htmlFor={`${uid}-why`} label="Why the totals differ" hint="10 to 300 characters. Accounts and the branch Manager see it; the Pilot check counts it as “Total differs”.">
          <Textarea id={`${uid}-why`} name="differenceReason" required minLength={10} maxLength={300} rows={2} aria-describedby={`${uid}-why-hint`} />
        </Field>
      ) : null}
      <div className="flex flex-wrap items-start gap-2">
        <Submit pending={cmd.pending} label="Save invoice number" pendingLabel="Saving…" />
      </div>
      <ResultLine id={resultId} state={cmd.state} okTitle="Saved" />
    </form>
  );
}

// ---------------------------------------------------------------------------
// Split ticket cost
// ---------------------------------------------------------------------------

/**
 * "Split ticket cost" (billing contract 2.1): one rupee box per flight bill
 * of the ticket confirmation, the running "left to split", the reason and
 * Save. A flight-only batch also asks each bill's customer total. The lines
 * go to the server as one JSON field (whole paise).
 */
export function FlightSplitForm({ action, dealId, batch, initialState = null }: { action: DecisionAction; dealId: string; batch: FlightSplitBatch; initialState?: DeskResult | null }) {
  const { cmd, setForm, resultId } = useInlineForm(action, initialState);
  const saved = (id: string) => batch.split?.lines.find((l) => l.billGroupId === id) ?? null;
  const toRupees = (p: string | null | undefined) => (p && /^\d+$/.test(p) ? (BigInt(p) % 100n === 0n ? (BigInt(p) / 100n).toString() : `${BigInt(p) / 100n}.${(BigInt(p) % 100n).toString().padStart(2, '0')}`) : '');
  const [costs, setCosts] = useState<string[]>(() => batch.groups.map((g) => toRupees(saved(g.billGroupId)?.costPaise)));
  const [totals, setTotals] = useState<string[]>(() => batch.groups.map((g) => toRupees(saved(g.billGroupId)?.customerTotalPaise)));
  const flightOnly = batch.customerTotalPaise !== null;
  const sum = leftToSplit(batch.costPaise, costs);
  const totalSum = flightOnly ? leftToSplit(batch.customerTotalPaise ?? '0', totals) : null;
  const uid = useId();
  const linesJson = JSON.stringify(
    batch.groups.map((g, i) => ({
      billGroupId: g.billGroupId,
      costPaise: sum.lines[i] ?? '',
      ...(flightOnly ? { customerTotalPaise: totalSum?.lines[i] ?? '' } : {}),
    })),
  );
  const submit = (e: FormEvent<HTMLFormElement>) => cmd.submit(e);
  return (
    <form ref={setForm} noValidate onSubmit={submit} className="flex flex-col gap-3" aria-label={`Split ticket cost of ticket confirmation ${batch.batchNo}`}>
      <Hidden fields={{ dealId, batchId: batch.batchId, lines: linesJson }} requestId={cmd.requestId} />
      <ul className="m-0 flex list-none flex-col gap-3 p-0">
        {batch.groups.map((g, i) => (
          <li key={g.billGroupId} className="m-0 grid gap-2 sm:grid-cols-2">
            <Field htmlFor={`${uid}-cost-${i}`} label={`Cost of flight bill ${g.groupNo}`} hint={g.forText}>
              <MoneyInput
                id={`${uid}-cost-${i}`}
                value={costs[i] ?? ''}
                onChange={(e) => setCosts((c) => c.map((v, j) => (j === i ? e.target.value : v)))}
                aria-describedby={`${uid}-cost-${i}-hint ${uid}-left`}
                disabled={g.documentStatus === 'released'}
              />
            </Field>
            {flightOnly ? (
              <Field htmlFor={`${uid}-total-${i}`} label={`Customer total of flight bill ${g.groupNo}`}>
                <MoneyInput id={`${uid}-total-${i}`} value={totals[i] ?? ''} onChange={(e) => setTotals((c) => c.map((v, j) => (j === i ? e.target.value : v)))} aria-describedby={`${uid}-tleft`} disabled={g.documentStatus === 'released'} />
              </Field>
            ) : null}
          </li>
        ))}
      </ul>
      <p id={`${uid}-left`} className="m-0 text-sm font-medium text-ink" aria-live="polite">
        Ticket cost {rupees(batch.costPaise)}. {leftToSplitText(sum.leftPaise)}
      </p>
      {totalSum ? (
        <p id={`${uid}-tleft`} className="m-0 text-sm font-medium text-ink" aria-live="polite">
          Customer total {rupees(batch.customerTotalPaise)}. {leftToSplitText(totalSum.leftPaise)}
        </p>
      ) : null}
      <Field htmlFor={`${uid}-reason`} label="Reason" hint="10 to 300 characters. Saved with the split and shown in the history.">
        <Textarea id={`${uid}-reason`} name="reason" required minLength={10} maxLength={300} rows={2} aria-describedby={`${uid}-reason-hint`} />
      </Field>
      <div>
        <Submit pending={cmd.pending} label="Save split" pendingLabel="Saving…" />
      </div>
      <ResultLine id={resultId} state={cmd.state} okTitle="Saved" />
    </form>
  );
}

// ---------------------------------------------------------------------------
// Pilot check: official invoice without a CRM bill
// ---------------------------------------------------------------------------

export function PilotExtraForm({ action, branchId, initialState = null }: { action: DecisionAction; branchId: string; initialState?: DeskResult | null }) {
  const { cmd, setForm, resultId } = useInlineForm(action, initialState);
  const uid = useId();
  return (
    <form ref={setForm} noValidate onSubmit={(e) => cmd.submit(e)} className="flex flex-col gap-3" aria-label="Add an official invoice">
      <Hidden fields={{ branchId }} requestId={cmd.requestId} />
      <div className="grid gap-3 sm:grid-cols-3">
        <Field htmlFor={`${uid}-no`} label="Official invoice number">
          <Input id={`${uid}-no`} name="invoiceRef" required maxLength={40} autoComplete="off" spellCheck={false} />
        </Field>
        <Field htmlFor={`${uid}-date`} label="Invoice date">
          <Input id={`${uid}-date`} name="invoiceDate" type="date" required />
        </Field>
        <Field htmlFor={`${uid}-total`} label="Total on that invoice">
          <MoneyInput id={`${uid}-total`} name="officialTotal" required />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field htmlFor={`${uid}-reason`} label="Reason">
          <Select id={`${uid}-reason`} name="reasonCode" required defaultValue="">
            <option value="" disabled>
              Choose a reason
            </option>
            {Object.entries(PILOT_EXTRA_REASON_WORDS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field htmlFor={`${uid}-note`} label="Note" optional>
          <Input id={`${uid}-note`} name="note" maxLength={300} autoComplete="off" />
        </Field>
      </div>
      <div>
        <Submit pending={cmd.pending} label="Add to the list" pendingLabel="Adding…" variant="secondary" />
      </div>
      <ResultLine id={resultId} state={cmd.state} okTitle="Added" />
    </form>
  );
}

// ---------------------------------------------------------------------------
// Settings: billing pilot branches
// ---------------------------------------------------------------------------

/** One checkbox per branch, the reason and Save (fields entityId, branchIds per branch, reason). */
export function BillPilotBranchesForm({
  action,
  entityId,
  branches,
  current,
  initialState = null,
}: {
  action: DecisionAction;
  entityId: string;
  branches: Array<{ id: string; name: string }>;
  current: string[];
  initialState?: DeskResult | null;
}) {
  const { cmd, setForm, resultId } = useInlineForm(action, initialState);
  const uid = useId();
  return (
    <form ref={setForm} noValidate onSubmit={(e) => cmd.submit(e)} className="flex flex-col gap-4" aria-label="Billing pilot branches">
      <Hidden fields={{ entityId }} requestId={cmd.requestId} />
      <ChoiceGroup id={`${uid}-branches`} legend="Branches in the billing pilot" hint="Bills are made only for these branches. Every other branch keeps the Customer documents it has today.">
        {branches.map((b) => (
          <Checkbox key={b.id} id={`${uid}-b-${b.id}`} name="branchIds" value={b.id} defaultChecked={current.includes(b.id)} label={b.name} />
        ))}
      </ChoiceGroup>
      <Field htmlFor={`${uid}-reason`} label="Reason" hint="10 to 500 characters. Saved with the change and shown in the history.">
        <Textarea id={`${uid}-reason`} name="reason" required minLength={10} maxLength={500} rows={2} aria-describedby={`${uid}-reason-hint`} />
      </Field>
      <div>
        <Submit pending={cmd.pending} label="Save pilot branches" pendingLabel="Saving…" />
      </div>
      <ResultLine id={resultId} state={cmd.state} okTitle="Saved" />
    </form>
  );
}
