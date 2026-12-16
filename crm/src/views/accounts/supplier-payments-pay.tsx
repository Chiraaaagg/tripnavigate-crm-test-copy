'use client';

import { BadgeCheck, CircleCheck, Download, FileText, Landmark, Search, TriangleAlert } from 'lucide-react';
import { unstable_rethrow } from 'next/navigation';
import { useId, useRef, useState } from 'react';
import { StatusBadge } from '@/components/ui/badge';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { ConfirmChange, type ConfirmResult } from '@/components/ui/confirm-change';
import { EmptyState } from '@/components/ui/empty-state';
import { Field } from '@/components/ui/field';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { PageHeader } from '@/components/ui/page-header';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { formatPaise } from '@/modules/deals/dto';
import {
  PA_ACCOUNTS_PATH,
  PA_ACCOUNTS_TEXT,
  PA_BANK_TO_CHECK_ID,
  PA_EXPORT_PATH,
  PA_FIELD,
  PA_PAID_TEXT,
  PA_PART_LABEL,
  PA_PAY_MODE_LABEL,
  PA_UNKNOWN_OUTCOME_TEXT,
  PA_VOID_REASON_MAX,
  paBillHref,
  paProofHref,
  paSupplierBankHref,
  type PaAccountsRowBase,
  type PaAccountsTab,
  type PaPaid,
  type PaPaidRow,
  type PaToPay,
  type PaToPayRow,
} from '@/modules/payment-approval/contracts';
import { matchesSearch } from '@/modules/payment-approval/forms';
import { dateText, ListTabs } from './supplier-kit';
import { RecordPaymentsDialog, type PaClientAction, type RecordPaymentsActions, type RecordProblem } from './record-payments-dialog';

/*
 * Accounts · Supplier payments (issues batch 3, contract 8.3). Payments the
 * branch Manager has approved: Accounts pays them from the bank (the CRM
 * sends no money), then records them here one at a time or several at once.
 * Tabs "To pay" and "Paid" (?tab=). A supplier whose newest bank details are
 * not checked is shown as "Bank details to check": it is not in the download
 * and cannot be ticked or recorded. Every rule is the database's; this screen
 * only offers what the read says is possible.
 *
 * Status is never colour alone (icon and words). Amounts are tabular. Both
 * tables become stacked rows under the sm width. The search filters the rows
 * already loaded (Deal reference, request ID or supplier name).
 */

export interface SupplierPaymentsPayActions extends RecordPaymentsActions {
  /** Cancel a recorded request payment (supplier_payment_made_void). */
  void: PaClientAction;
}

const dayText = dateText;

/** Preview gallery only: the dialog open on first load with these requests, values and refusal. */
export interface SupplierPaymentsPreview {
  selected?: string[];
  dialogIds?: string[];
  dialogValues?: Array<{ paidOn?: string; paymentMode?: string; reference?: string }>;
  dialogProblem?: RecordProblem | null;
  done?: string;
  search?: string;
}

export function SupplierPaymentsPayPage({
  tab,
  toPay,
  paid,
  toPayCount,
  today,
  actions,
  preview,
}: {
  tab: PaAccountsTab;
  /** Loaded on the To pay tab. */
  toPay: PaToPay | null;
  /** Loaded on the Paid tab. */
  paid: PaPaid | null;
  /** The To pay count for the tab label (null: not known, the label has no number). */
  toPayCount: number | null;
  /** YYYY-MM-DD (India). */
  today: string;
  actions: SupplierPaymentsPayActions;
  preview?: SupplierPaymentsPreview;
}) {
  const T = PA_ACCOUNTS_TEXT;
  const searchId = useId();
  const [query, setQuery] = useState(preview?.search ?? '');
  return (
    <div className="font-sans text-base text-copy">
      <PageHeader eyebrow={T.eyebrow} title={T.title} description={T.description} />
      <ListTabs<PaAccountsTab>
        label={T.tabsLabel}
        basePath={PA_ACCOUNTS_PATH}
        current={tab}
        defaultTab="to_pay"
        tabs={[
          { key: 'to_pay', label: toPayCount === null ? 'To pay' : T.tabToPay(toPayCount) },
          { key: 'paid', label: T.tabPaid },
        ]}
      />
      <div className="mb-4 max-w-md">
        <Field htmlFor={searchId} label={T.search}>
          <div className="relative">
            <Search aria-hidden="true" className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-faint" />
            <Input
              id={searchId}
              type="search"
              placeholder={T.searchPlaceholder}
              autoComplete="off"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              className="pl-9"
            />
          </div>
        </Field>
      </div>
      {tab === 'to_pay' ? (
        <ToPaySection data={toPay ?? { rows: [], counts: { toPay: 0, bankToCheck: 0 } }} query={query} today={today} actions={actions} preview={preview} />
      ) : (
        <PaidSection data={paid ?? { rows: [] }} query={query} voidAction={actions.void} />
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// To pay
// ---------------------------------------------------------------------------

function ToPaySection({
  data,
  query,
  today,
  actions,
  preview,
}: {
  data: PaToPay;
  query: string;
  today: string;
  actions: RecordPaymentsActions;
  preview?: SupplierPaymentsPreview;
}) {
  const T = PA_ACCOUNTS_TEXT;
  const base = useId();
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(preview?.selected ?? []));
  const [dialogIds, setDialogIds] = useState<string[] | null>(preview?.dialogIds ?? null);
  const [done, setDone] = useState<string | null>(preview?.done ?? null);
  // Review fix: the last live payment recorded with approval Off closes the page. The action then does not
  // refresh it (that would answer "not found" mid-action); the page keeps the confirmation and says it has closed.
  const [closed, setClosed] = useState(false);
  const opener = useRef<HTMLElement | null>(null);

  const payable = new Set(data.rows.filter((r) => r.canPay).map((r) => r.id));
  // Rows paid or changed elsewhere drop out of the selection when the page refreshes.
  const ticked = data.rows.filter((r) => selected.has(r.id) && payable.has(r.id));
  const shown = data.rows.filter((r) => matchesSearch(r, query));
  const dialogRows = dialogIds ? data.rows.filter((r) => dialogIds.includes(r.id) && payable.has(r.id)) : [];
  const downloadHintId = `${base}-download-hint`;
  const recordHintId = `${base}-record-hint`;

  const toggle = (id: string, on: boolean) =>
    setSelected((s) => {
      const next = new Set(s);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const openDialog = (ids: string[]) => {
    opener.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setDone(null);
    setDialogIds(ids);
  };

  return (
    <section aria-label="To pay">
      {!closed && data.counts.bankToCheck > 0 ? (
        <Notice tone="warning" id={PA_BANK_TO_CHECK_ID} className="mb-4">
          <p>{T.bankNotice(data.counts.bankToCheck)}</p>
        </Notice>
      ) : null}
      <div className={cn('mb-4 flex flex-wrap items-start justify-between gap-3', closed && 'hidden')} data-slot="pay-toolbar">
        <div className="flex max-w-xl flex-col items-start gap-1">
          <a href={PA_EXPORT_PATH} download className={buttonVariants({ variant: 'secondary' })} aria-describedby={downloadHintId}>
            <Download aria-hidden="true" />
            {T.download}
          </a>
          <p id={downloadHintId} className="m-0 text-sm text-quiet">
            {T.downloadHint}
          </p>
        </div>
        <div className="flex flex-col items-start gap-1">
          <Button
            variant="primary"
            aria-disabled={ticked.length === 0 || undefined}
            aria-describedby={ticked.length === 0 ? recordHintId : undefined}
            onClick={() => {
              if (ticked.length > 0) openDialog(ticked.map((r) => r.id));
            }}
          >
            {ticked.length === 0 ? T.recordSelected : T.recordN(ticked.length)}
          </Button>
          <p id={recordHintId} className={cn('m-0 text-sm text-quiet', ticked.length > 0 && 'sr-only')}>
            Tick the payments you have paid first.
          </p>
        </div>
      </div>
      {/* One live region that stays in the page, so the done message is announced. */}
      <div role="status" className={done ? 'mb-4' : 'sr-only'}>
        {done ? (
          <Notice tone="success" role="none">
            <p>{done}</p>
            {closed ? <p>{T.closedLine}</p> : null}
          </Notice>
        ) : null}
      </div>
      {closed ? (
        <a href="/app" className={buttonVariants({ variant: 'secondary' })}>
          {T.closedLink}
        </a>
      ) : data.rows.length === 0 ? (
        <Card role="status">
          <EmptyState icon={CircleCheck} headingLevel={2} title={T.emptyTitle} description={T.emptyText} />
        </Card>
      ) : shown.length === 0 ? (
        <p className="m-0 text-base text-quiet" role="status">
          {T.noMatch}
        </p>
      ) : (
        <Card>
          <Table stackOnMobile label="Supplier payments to pay" wrapperClassName="rounded-card">
            <TableHeader>
              <TableRow>
                <TableHead>
                  <span className="sr-only">{T.columns.select}</span>
                </TableHead>
                <TableHead>{T.columns.request}</TableHead>
                <TableHead>{T.columns.deal}</TableHead>
                <TableHead>{T.columns.supplier}</TableHead>
                <TableHead>{T.columns.for}</TableHead>
                <TableHead numeric>{T.columns.amount}</TableHead>
                <TableHead>{T.columns.payBy}</TableHead>
                <TableHead>{T.columns.bank}</TableHead>
                <TableHead>
                  <span className="sr-only">{T.columns.action}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((row) => (
                <ToPayRowView
                  key={row.id}
                  row={row}
                  checked={selected.has(row.id) && row.canPay}
                  onToggle={(on) => toggle(row.id, on)}
                  onRecord={() => openDialog([row.id])}
                />
              ))}
            </TableBody>
          </Table>
          <p className="m-0 border-t border-line px-4.5 py-2.5 text-sm text-quiet" aria-live="polite">
            {ticked.length} of {payable.size} payable {payable.size === 1 ? 'payment' : 'payments'} ticked.
          </p>
        </Card>
      )}
      <RecordPaymentsDialog
        open={dialogRows.length > 0}
        onOpenChange={(open) => {
          if (!open) setDialogIds(null);
        }}
        rows={dialogRows}
        actions={actions}
        today={today}
        onRecorded={(message, nowClosed) => {
          setDone(message);
          if (nowClosed) setClosed(true);
          setSelected((s) => {
            const next = new Set(s);
            for (const id of dialogIds ?? []) next.delete(id);
            return next;
          });
          setDialogIds(null);
        }}
        onCloseFocus={() => opener.current?.focus()}
        initialValues={preview?.dialogValues}
        initialProblem={preview?.dialogProblem}
      />
    </section>
  );
}

function ToPayRowView({ row, checked, onToggle, onRecord }: { row: PaToPayRow; checked: boolean; onToggle: (on: boolean) => void; onRecord: () => void }) {
  const T = PA_ACCOUNTS_TEXT;
  const base = useId();
  const reasonId = `${base}-bank-reason`;
  return (
    <TableRow data-bank={row.bankState}>
      <TableCell label={T.columns.select}>
        <input
          type="checkbox"
          aria-label={T.selectRow(row.refNo)}
          checked={checked}
          aria-disabled={row.canPay ? undefined : true}
          aria-describedby={row.canPay ? undefined : reasonId}
          onChange={(e) => {
            if (row.canPay) onToggle(e.target.checked);
          }}
          onClick={(e) => {
            if (!row.canPay) e.preventDefault();
          }}
          className={cn('size-5 cursor-pointer accent-brand-strong aria-disabled:cursor-not-allowed aria-disabled:opacity-55', focusRing)}
        />
      </TableCell>
      <TableCell label={T.columns.request}>
        <span className="font-semibold whitespace-nowrap text-ink">{row.refNo}</span>
        <RowDetails row={row} />
      </TableCell>
      <TableCell label={T.columns.deal}>
        <span className="whitespace-nowrap">{row.dealReference}</span>
        {row.branchName ? <span className="block text-sm text-quiet">{row.branchName}</span> : null}
      </TableCell>
      <TableCell label={T.columns.supplier}>
        <span className="wrap-anywhere">{row.supplierName}</span>
      </TableCell>
      <TableCell label={T.columns.for}>
        <span className="wrap-anywhere">{purposeOf(row)}</span>
      </TableCell>
      <TableCell label={T.columns.amount} numeric>
        {formatPaise(row.amountPaise)}
      </TableCell>
      <TableCell label={T.columns.payBy}>
        <span className="whitespace-nowrap">{dayText(row.dueDate)}</span>
      </TableCell>
      <TableCell label={T.columns.bank}>
        <BankCell row={row} reasonId={reasonId} />
      </TableCell>
      <TableCell label={T.columns.action}>
        {row.canPay ? (
          <Button variant="secondary" size="sm" onClick={onRecord}>
            {T.recordOne}
            <span className="sr-only"> {row.refNo}</span>
          </Button>
        ) : (
          <Button variant="secondary" size="sm" aria-disabled="true" aria-describedby={reasonId} onClick={(e) => e.preventDefault()}>
            {T.recordOne}
            <span className="sr-only"> {row.refNo}</span>
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
}

function purposeOf(row: PaAccountsRowBase): string {
  return row.purpose || `${PA_PART_LABEL[row.part]} for ${row.serviceTitle}`;
}

function BankCell({ row, reasonId }: { row: PaToPayRow; reasonId: string }) {
  const T = PA_ACCOUNTS_TEXT;
  // Review fix: a request the pay command would refuse shows why and no bank values (it is not in the download).
  if (row.blockedReason) {
    return (
      <span className="flex flex-col items-start gap-1 text-left">
        <StatusBadge tone="warning" icon={TriangleAlert} wrap>
          {T.blocked}
        </StatusBadge>
        <span id={reasonId} className="text-sm text-copy">
          {T.blockedLine[row.blockedReason]}
        </span>
      </span>
    );
  }
  if (row.bankState === 'checked' && row.bank) {
    return (
      <span className="flex min-w-0 items-start gap-2 text-left">
        <Landmark aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-faint" />
        <span className="min-w-0 wrap-anywhere">
          <span className="block">{row.bank.accountHolder}</span>
          <span className="block text-sm">{row.bank.bankName}</span>
          <span className="block text-sm tabular-nums">{T.accountShort(row.bank.accountNumber)}</span>
          <span className="block text-sm">{T.ifscShort(row.bank.ifsc)}</span>
        </span>
      </span>
    );
  }
  if (row.bankState === 'to_check') {
    return (
      <span className="flex flex-col items-start gap-1 text-left">
        <StatusBadge tone="warning" icon={TriangleAlert} wrap>
          {T.bankToCheck}
        </StatusBadge>
        <a
          id={reasonId}
          href={paSupplierBankHref(row.supplierId)}
          className={cn('rounded-chip text-sm font-medium text-brand-strong underline underline-offset-4 hover:text-brand-deep', focusRing)}
        >
          {T.checkBank}
          <span className="sr-only"> of {row.supplierName}</span>
        </a>
      </span>
    );
  }
  return (
    <span className="flex flex-col items-start gap-1 text-left">
      <StatusBadge tone="neutral" icon={Landmark} wrap>
        {T.noBank}
      </StatusBadge>
      <span id={reasonId} className="text-sm text-quiet">
        {T.noBankLine}
      </span>
    </span>
  );
}

function RowDetails({ row }: { row: PaAccountsRowBase }) {
  const T = PA_ACCOUNTS_TEXT;
  return (
    <details className="mt-1 text-sm">
      <summary className={cn('cursor-pointer rounded-chip font-medium text-brand-strong', focusRing)}>
        {T.showDetails}
        <span className="sr-only"> of {row.refNo}</span>
      </summary>
      <dl className="m-0 mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-left">
        {row.note ? (
          <>
            <dt className="text-quiet">{T.note}</dt>
            <dd className="m-0 whitespace-pre-wrap wrap-anywhere text-ink">{row.note}</dd>
          </>
        ) : null}
        <dt className="text-quiet">{T.askedBy}</dt>
        <dd className="m-0 text-ink">{row.requestedByName ?? 'A colleague'}</dd>
        <dt className="text-quiet">{T.approvedBy}</dt>
        <dd className="m-0 text-ink">
          {row.approvedByName ?? 'The branch Manager'}
          {row.approvedAt ? ` on ${dayText(row.approvedAt.slice(0, 10))}` : ''}
        </dd>
        {row.billEvidenceId ? (
          <>
            <dt className="text-quiet">{T.bill}</dt>
            <dd className="m-0">
              <a href={paBillHref(row.billEvidenceId)} rel="noopener" className={cn('inline-flex items-center gap-1 rounded-chip font-medium text-brand-strong underline underline-offset-4', focusRing)}>
                <FileText aria-hidden="true" className="size-3.5" />
                {T.bill}
                <span className="sr-only"> for {row.refNo}</span>
              </a>
            </dd>
          </>
        ) : null}
      </dl>
    </details>
  );
}

// ---------------------------------------------------------------------------
// Paid
// ---------------------------------------------------------------------------

function PaidSection({ data, query, voidAction }: { data: PaPaid; query: string; voidAction: PaClientAction }) {
  const T = PA_PAID_TEXT;
  const shown = data.rows.filter((r) => matchesSearch(r, query));
  // Review fix: cancelling an entry refreshes the list, which removes the row's "Cancel this entry" (and the line
  // it showed) in the same commit as the result. The section reads the result from the action itself and keeps
  // the confirmation in its own live region.
  const [done, setDone] = useState<string | null>(null);
  const keptVoid: PaClientAction = async (prev, formData) => {
    const result = await voidAction(prev, formData);
    if (result.ok) setDone(result.message);
    return result;
  };
  return (
    <section aria-label="Paid">
      <p className="m-0 mb-3 text-sm text-quiet">{T.subLine}</p>
      <div role="status" className={done ? 'mb-4' : 'sr-only'} data-slot="paid-done">
        {done ? (
          <Notice tone="success" role="none">
            <p>{done}</p>
          </Notice>
        ) : null}
      </div>
      {data.rows.length === 0 ? (
        <Card role="status">
          <EmptyState icon={BadgeCheck} headingLevel={2} title={T.empty} description={PA_ACCOUNTS_TEXT.emptyText} />
        </Card>
      ) : shown.length === 0 ? (
        <p className="m-0 text-base text-quiet" role="status">
          {PA_ACCOUNTS_TEXT.noMatch}
        </p>
      ) : (
        <Card>
          <Table stackOnMobile label="Supplier payments paid" wrapperClassName="rounded-card">
            <TableHeader>
              <TableRow>
                <TableHead>{T.columns.request}</TableHead>
                <TableHead>{T.columns.deal}</TableHead>
                <TableHead>{T.columns.supplier}</TableHead>
                <TableHead>{T.columns.for}</TableHead>
                <TableHead numeric>{T.columns.amount}</TableHead>
                <TableHead>{T.columns.paidOn}</TableHead>
                <TableHead>{T.columns.paidBy}</TableHead>
                <TableHead>{T.columns.reference}</TableHead>
                <TableHead>{T.columns.recordedBy}</TableHead>
                <TableHead>{T.columns.proof}</TableHead>
                <TableHead>
                  <span className="sr-only">{T.columns.action}</span>
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {shown.map((row) => (
                <PaidRowView key={row.paymentMadeId} row={row} voidAction={keptVoid} />
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </section>
  );
}

function PaidRowView({ row, voidAction }: { row: PaPaidRow; voidAction: PaClientAction }) {
  const T = PA_PAID_TEXT;
  return (
    <TableRow>
      <TableCell label={T.columns.request}>
        <span className="font-semibold whitespace-nowrap text-ink">{row.refNo}</span>
        <RowDetails row={row} />
      </TableCell>
      <TableCell label={T.columns.deal}>
        <span className="whitespace-nowrap">{row.dealReference}</span>
        {row.branchName ? <span className="block text-sm text-quiet">{row.branchName}</span> : null}
      </TableCell>
      <TableCell label={T.columns.supplier}>
        <span className="wrap-anywhere">{row.supplierName}</span>
      </TableCell>
      <TableCell label={T.columns.for}>
        <span className="wrap-anywhere">{purposeOf(row)}</span>
      </TableCell>
      <TableCell label={T.columns.amount} numeric>
        {formatPaise(row.amountPaise)}
      </TableCell>
      <TableCell label={T.columns.paidOn}>
        <span className="whitespace-nowrap">{dayText(row.paidOn)}</span>
      </TableCell>
      <TableCell label={T.columns.paidBy}>{PA_PAY_MODE_LABEL[row.paymentMode]}</TableCell>
      <TableCell label={T.columns.reference}>
        <span className="wrap-anywhere tabular-nums">{row.reference}</span>
      </TableCell>
      <TableCell label={T.columns.recordedBy}>{row.recordedByName ?? 'A colleague'}</TableCell>
      <TableCell label={T.columns.proof}>
        {row.proofEvidenceId ? (
          <a href={paProofHref(row.proofEvidenceId)} rel="noopener" className={cn('inline-flex items-center gap-1 rounded-chip font-medium text-brand-strong underline underline-offset-4', focusRing)}>
            <FileText aria-hidden="true" className="size-4" />
            {T.proofFile}
            <span className="sr-only"> for {row.refNo}</span>
          </a>
        ) : (
          <span className="text-quiet">{T.none}</span>
        )}
      </TableCell>
      <TableCell label={T.columns.action}>{row.canVoid ? <VoidEntry row={row} action={voidAction} /> : null}</TableCell>
    </TableRow>
  );
}

/** "Cancel this entry": the shared confirm dialog with a required reason (10 to 300). The request goes back to To pay. */
function VoidEntry({ row, action }: { row: PaPaidRow; action: PaClientAction }) {
  const T = PA_PAID_TEXT;
  const [requestId] = useState(() => crypto.randomUUID());
  const run = async (_prev: ConfirmResult | null, formData: FormData): Promise<ConfirmResult> => {
    const reason = String(formData.get(PA_FIELD.reason) ?? '').trim();
    if (reason.length > PA_VOID_REASON_MAX) {
      return { ok: false, message: `Shorten the reason to ${PA_VOID_REASON_MAX} characters or fewer. Nothing was changed.`, fields: [PA_FIELD.reason] };
    }
    try {
      const result = await action(null as never, formData);
      return result.ok ? { ok: true, message: result.message } : { ok: false, message: result.message, fields: result.field ? [result.field] : [] };
    } catch (error) {
      unstable_rethrow(error);
      return { ok: false, message: PA_UNKNOWN_OUTCOME_TEXT };
    }
  };
  return (
    <ConfirmChange
      title={T.voidTitle}
      effect={T.voidEffect}
      confirmLabel={T.voidConfirm}
      tone="danger"
      reason="required"
      reasonName={PA_FIELD.reason}
      reasonLabel={T.voidReason}
      reasonHint={T.voidHint}
      formAction={run}
      hiddenFields={{
        [PA_FIELD.paymentMadeId]: row.paymentMadeId,
        [PA_FIELD.rowVersion]: String(row.paymentMadeRowVersion),
        [PA_FIELD.requestId]: requestId,
        [PA_FIELD.taskId]: row.taskId,
      }}
      trigger={{ label: <>{T.voidTrigger}<span className="sr-only"> {row.refNo}</span></>, variant: 'secondary', size: 'sm' }}
    />
  );
}
