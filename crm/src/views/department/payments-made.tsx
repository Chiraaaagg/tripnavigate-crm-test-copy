import { Ban, CircleCheck, CircleDashed, CircleDot, FileText, type LucideIcon } from 'lucide-react';
import { StatusBadge, type StatusTone } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { dayText } from '@/lib/format';
import { formatPaise } from '@/modules/deals/dto';
import {
  PAYMENT_MADE_MODE_LABEL,
  PAYMENTS_MADE_BADGE_TEXT,
  PAYMENTS_MADE_OFF_TEXT,
  type PaymentMadeRow,
  type PaymentsMadeBadge,
  type PaymentsMadeForTask,
} from '@/modules/payments-made/contracts';
import { PA_PAYMENTS_MADE_TEXT } from '@/modules/payment-approval/contracts';
import { paymentsMadeBadge } from '@/modules/payments-made/forms';
import { formatIst } from '../staff-views';
import { PaymentMadeDrawer, PaymentMadeVoidForm, type PaymentMadePayeeOption, type PaymentsMadeActions } from './payments-made-form';

/*
 * Shared "Payments made" card (declutter DC3; prototype 40-purchase.js
 * paymentsMadeCard). Purchase builds it; Flight and Visa mount the same card
 * with their own agreed-cost label. It records payments already made to a
 * supplier: nothing here approves or sends money, and nothing shows a
 * selling price, margin or customer payment. Only the task holder sees
 * "Record a payment made"; with the switch Off the holder sees it disabled
 * with one plain line. The database decides every rule again.
 *
 * Payment approval (PA, contract batch 3 sections 8.1 and 8.5): a payment
 * Accounts recorded for a payment request names the request after its date
 * ("· request SP-2026-000123"); while supplier payment approval is On for a
 * Purchase task (data.approvalOn) the record button gives way to one line,
 * because Accounts records those payments. `embedded` draws the same content
 * as a plain section with an h3 heading and no card frame (the Flight
 * "Finish this flight" card holds it under "Fare payment").
 */

export const PAYMENTS_MADE_CARD_TEXT = {
  title: 'Payments made',
  agreedDefault: 'Agreed cost',
  totalPaid: 'Total paid',
  stillToPay: 'Still to pay',
  paidAbove: 'Paid above the agreed cost',
  notKnown: 'Not known yet',
  loadFailed: 'Payments made could not be loaded. Reload the page to try again.',
  proofFile: 'Proof: file',
  proofReference: 'Proof: reference',
  recordedBy: 'Recorded by',
  cancelled: 'Cancelled',
  cancelledReason: 'Reason:',
  someone: 'someone',
  approvalOn: PA_PAYMENTS_MADE_TEXT.accountsRecords,
} as const;

const BADGE_LOOK: Record<PaymentsMadeBadge, { tone: StatusTone; icon: LucideIcon }> = {
  nothing_paid: { tone: 'neutral', icon: CircleDashed },
  part_paid: { tone: 'warning', icon: CircleDot },
  paid_in_full: { tone: 'success', icon: CircleCheck },
};

/** Proof download address; the route checks the reader again. */
export function paymentMadeProofHref(evidenceId: string): string {
  return `/app/purchase/files/payment-made/${encodeURIComponent(evidenceId)}`;
}

function money(paise: string | null): string | null {
  if (paise === null) return null;
  try {
    return formatPaise(paise);
  } catch {
    return null;
  }
}

function abs(paise: string): string {
  const v = BigInt(paise);
  return (v < 0n ? -v : v).toString();
}

/** "₹25,000.00 paid 3 Dec 2026": names one entry for screen readers. */
export function paymentMadeLabel(p: Pick<PaymentMadeRow, 'amountPaise' | 'paidOn'>): string {
  return `${money(p.amountPaise) ?? p.amountPaise} paid ${dayText(p.paidOn)}`;
}

function Figure({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="min-w-0">
      <dt className="text-sm text-quiet">{label}</dt>
      <dd className={strong ? 'm-0 text-base font-semibold text-ink tabular-nums' : 'm-0 text-base text-ink tabular-nums'}>{value}</dd>
    </div>
  );
}

function PaymentLine({ p, taskId, voidAction }: { p: PaymentMadeRow; taskId: string; voidAction?: PaymentsMadeActions['void'] }) {
  const T = PAYMENTS_MADE_CARD_TEXT;
  const amount = money(p.amountPaise) ?? p.amountPaise;
  const label = paymentMadeLabel(p);
  return (
    <li className="flex flex-col gap-1 border-b border-line py-3 last:border-b-0" data-voided={p.voided || undefined}>
      <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className={p.voided ? 'font-semibold text-quiet line-through tabular-nums' : 'font-semibold text-ink tabular-nums'}>{amount}</span>
        <span className="text-copy">· {PAYMENT_MADE_MODE_LABEL[p.paymentMode] ?? p.paymentMode}</span>
        <span className="text-copy">· {dayText(p.paidOn)}</span>
        {p.requestRefNo ? <span className="text-copy">{PA_PAYMENTS_MADE_TEXT.requestSuffix(p.requestRefNo).trimStart()}</span> : null}
        {p.voided ? (
          <StatusBadge tone="neutral" icon={Ban}>
            {T.cancelled}
          </StatusBadge>
        ) : null}
      </p>
      {/* Review 2 D7: payee, reference and reason can be long unbroken strings; they wrap, never scroll sideways. */}
      <p className="m-0 text-sm wrap-anywhere text-copy">
        {p.payee}
        {p.proofEvidenceId && p.reference ? ` · reference ${p.reference}` : ''}
      </p>
      <p className="m-0 text-sm wrap-anywhere text-copy">
        {p.proofEvidenceId ? (
          <a className="inline-flex items-center gap-1 font-medium text-brand-strong underline underline-offset-2" href={paymentMadeProofHref(p.proofEvidenceId)}>
            <FileText aria-hidden="true" className="size-4" />
            {T.proofFile}
            <span className="sr-only"> for {label}</span>
          </a>
        ) : p.reference ? (
          `${T.proofReference} ${p.reference}`
        ) : null}
      </p>
      <p className="m-0 text-sm text-quiet">
        {T.recordedBy} {p.recordedBy ?? T.someone} · {formatIst(p.recordedAt)}
      </p>
      {p.voided && p.voidReason ? (
        <p className="m-0 text-sm wrap-anywhere text-copy">
          {T.cancelledReason} {p.voidReason}
        </p>
      ) : null}
      {!p.voided && p.canVoid && voidAction ? (
        <div className="mt-1">
          <PaymentMadeVoidForm paymentId={p.id} rowVersion={p.rowVersion} taskId={taskId} label={label} action={voidAction} />
        </div>
      ) : null}
    </li>
  );
}

export function PaymentsMadeCard({
  id = 'payments',
  taskId,
  data,
  agreedLabel = PAYMENTS_MADE_CARD_TEXT.agreedDefault,
  context,
  payees,
  defaultSupplierId,
  flightBatches,
  actions,
  viewerHolds,
  headingLevel = 2,
  initialOpen,
  embedded = false,
  title,
}: {
  /** Anchor for the jump link. */
  id?: string;
  taskId: string;
  /** Null when the read was refused or failed. */
  data: PaymentsMadeForTask | null;
  /** "Agreed cost" on Purchase (the final rate); Flight and Visa pass their own words. */
  agreedLabel?: string;
  /** Drawer description, for example "Hotel · SYN-DEL-010". */
  context: string;
  payees: PaymentMadePayeeOption[];
  defaultSupplierId?: string | null;
  flightBatches?: Array<{ id: string; label: string }>;
  actions: PaymentsMadeActions;
  /** The viewer holds this open task (shows the disabled button with the Off line when the switch is Off). */
  viewerHolds: boolean;
  headingLevel?: 2 | 3;
  /** Preview gallery only: open the drawer on load. */
  initialOpen?: boolean;
  /** PA (8.5): the same content as a section with an h3 heading and no card frame; the anchor id stays on the section. */
  embedded?: boolean;
  /** Heading text (default "Payments made"; the Flight Finish card says "Fare payment"). */
  title?: string;
}) {
  const T = PAYMENTS_MADE_CARD_TEXT;
  const headingId = `${id}-title`;
  const heading = title ?? T.title;

  if (!data) {
    const failed = (
      <Notice tone="warning" role="status">
        <p>{T.loadFailed}</p>
      </Notice>
    );
    if (embedded) {
      return (
        <section id={id} aria-labelledby={headingId} className="flex min-w-0 flex-col gap-3">
          <h3 id={headingId} className="m-0 text-base font-semibold text-ink">
            {heading}
          </h3>
          {failed}
        </section>
      );
    }
    return (
      <Card id={id} aria-labelledby={headingId} role="region">
        <CardHeader>
          <CardTitle id={headingId} level={headingLevel}>
            {heading}
          </CardTitle>
        </CardHeader>
        <CardBody>{failed}</CardBody>
      </Card>
    );
  }

  const badge = paymentsMadeBadge(data.agreedPaise, data.paidPaise);
  const look = BADGE_LOOK[badge];
  const remaining = data.remainingPaise;
  const over = remaining !== null && BigInt(remaining) < 0n;
  const showOff = !data.switchOn && viewerHolds && !data.taskClosed;
  const offLineId = `${id}-off`;
  // PA: while approval is On for this Purchase task, Accounts records the payments (the database refuses the holder).
  const approvalLine = data.approvalOn && !data.canRecord;
  const badgeEl = (
    <StatusBadge tone={look.tone} icon={look.icon} wrap>
      {PAYMENTS_MADE_BADGE_TEXT[badge]}
    </StatusBadge>
  );

  const body = (
    <>
        <dl className={embedded ? 'm-0 grid grid-cols-1 gap-3 sm:grid-cols-3 lg:grid-cols-1 xl:grid-cols-3' : 'm-0 grid grid-cols-1 gap-3 sm:grid-cols-3'}>
          <Figure label={agreedLabel} value={money(data.agreedPaise) ?? T.notKnown} />
          <Figure label={T.totalPaid} value={money(data.paidPaise) ?? data.paidPaise} strong />
          {remaining !== null ? (
            <Figure label={over ? T.paidAbove : T.stillToPay} value={money(abs(remaining)) ?? remaining} />
          ) : null}
        </dl>

        {/* No empty line: the "Nothing paid yet" badge already says it (fixes-desks, Payments made). */}
        {data.payments.length > 0 ? (
          <ul className="m-0 list-none p-0" aria-label={T.title}>
            {data.payments.map((p) => (
              <PaymentLine key={p.id} p={p} taskId={taskId} voidAction={actions.void} />
            ))}
          </ul>
        ) : null}

        {data.canRecord ? (
          <div>
            <PaymentMadeDrawer
              taskId={taskId}
              context={context}
              payees={payees}
              defaultSupplierId={defaultSupplierId}
              remainingPaise={remaining}
              flightBatches={flightBatches}
              actions={{ upload: actions.upload, record: actions.record }}
              initialOpen={initialOpen}
            />
          </div>
        ) : approvalLine ? (
          <p className="m-0 text-sm text-copy" data-slot="payments-made-approval">
            {T.approvalOn}
          </p>
        ) : showOff ? (
          <div className="flex flex-col items-start gap-2">
            {/* aria-disabled, not disabled: the button stays focusable so keyboard and screen reader users
                reach it and hear the reason (the UnavailableAction pattern). type="button" outside a form does nothing. */}
            <Button type="button" variant="secondary" aria-disabled="true" aria-describedby={offLineId}>
              Record a payment made
            </Button>
            <p id={offLineId} className="m-0 text-sm text-copy">
              {PAYMENTS_MADE_OFF_TEXT}
            </p>
          </div>
        ) : null}
    </>
  );

  if (embedded) {
    return (
      <section id={id} aria-labelledby={headingId} className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={headingId} className="m-0 text-base font-semibold text-ink">
            {heading}
          </h3>
          {badgeEl}
        </div>
        {body}
      </section>
    );
  }

  return (
    <Card id={id} aria-labelledby={headingId} role="region">
      <CardHeader>
        <CardTitle id={headingId} level={headingLevel}>
          {heading}
        </CardTitle>
        {badgeEl}
      </CardHeader>
      <CardBody className="flex flex-col gap-4">{body}</CardBody>
    </Card>
  );
}

export type { PaymentMadePayeeOption, PaymentsMadeActions } from './payments-made-form';
