import {
  CircleCheck,
  CircleDashed,
  ClipboardCheck,
  Clock,
  FlaskConical,
  Hotel,
  Hourglass,
  ListChecks,
  type LucideIcon,
  PencilLine,
  RefreshCw,
  Send,
  Truck,
  Undo2,
  XCircle,
} from 'lucide-react';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { StatusBadge, type StatusTone } from '@/components/ui/badge';
import { buttonVariants } from '@/components/ui/button';
import { cn } from '@/components/ui/cn';
import { Notice } from '@/components/ui/notice';
import { JumpButton } from '@/components/ui/jump-links';
import { RecordHeader } from '@/components/ui/record-header';
import type { DealHeaderVM, DealPrimaryAction, DealStatusWord, DealTab } from '@/modules/deals/workspace-contract';
import { formatIst, recordOwnerText } from '../deal-labels';
import { LateRecordNotice, OwnerValue } from '../list-parts';

/*
 * Deal record header (P-HEADER, DE-02, copy §16.3): customer and trip, status
 * word with an icon (never colour alone), owner, one "Next:" line and exactly
 * ONE primary action (or none, when the viewer does not act next). Catalog gap
 * G9 (composition of the design-system page header, badge, notice and button).
 * Never carries money. Declutter DC1: no "· You", no hint under the button, no
 * "From lead" (now on Overview) and no "Details" fold (stage and lead are on
 * Overview); the live-update indicator is kept mounted but not shown.
 */

const STATUS_LOOK: Record<DealStatusWord, { tone: StatusTone; icon: LucideIcon }> = {
  'Not started': { tone: 'neutral', icon: CircleDashed },
  'Booking in progress': { tone: 'info', icon: PencilLine },
  'Ready to submit': { tone: 'info', icon: ClipboardCheck },
  'Waiting for Accounts': { tone: 'neutral', icon: Send },
  'Returned by Accounts': { tone: 'warning', icon: Undo2 },
  'Being arranged': { tone: 'info', icon: Truck },
  'All services confirmed': { tone: 'success', icon: CircleCheck },
  'Lost in Bitrix': { tone: 'danger', icon: XCircle },
  'Hotel booking': { tone: 'neutral', icon: Hotel },
  'Could not load': { tone: 'danger', icon: RefreshCw },
  // DA-44 words of the viewer's own task (department roles), and "Booking submitted".
  'Waiting to be taken': { tone: 'neutral', icon: Hourglass },
  'In progress': { tone: 'info', icon: PencilLine },
  'Confirmed by supplier': { tone: 'success', icon: CircleCheck },
  Completed: { tone: 'success', icon: CircleCheck },
  'Waiting for the Visa desk to start': { tone: 'neutral', icon: Hourglass },
  'Booking submitted': { tone: 'neutral', icon: Send },
};

/** Booking status word with its icon (DA-40). */
export function DealStatusBadge({ word }: { word: DealStatusWord }) {
  const look = STATUS_LOOK[word];
  return (
    <StatusBadge tone={look.tone} icon={look.icon}>
      <span className="sr-only">Booking status: </span>
      {word}
    </StatusBadge>
  );
}

/** The one primary action as a link (every kind except Start booking, which is the route's server-action form). */
function PrimaryLink({ action, onServicesTab }: { action: Exclude<DealPrimaryAction, { kind: 'start_booking' }>; onServicesTab: boolean }) {
  // On Services and tasks, "See team tasks" moves to the services list instead of reloading the page (R2).
  if (action.kind === 'see_team_tasks' && onServicesTab) return <JumpButton targetId="services-sold">{action.label}</JumpButton>;
  return (
    <Link href={action.href} className={cn(buttonVariants({ variant: 'primary' }), 'h-auto min-h-10 max-w-full py-2 text-left whitespace-normal')}>
      {action.label}
    </Link>
  );
}

/** "Next:" text as a sentence: first letter capital, one final full stop ("Waiting for Purchase to arrange the services."). */
export function nextSentence(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return trimmed;
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}

/**
 * Deal record header (C4 RecordHeader, R2): line 1 back link and Deal
 * reference; line 2 customer and trip (the one h1), booking status, services
 * progress, owner; line 3 "Next:" with the ONE primary action (the Start
 * booking form is the route's server-action form, so this row is drawn here
 * with the RecordHeader look). Never carries money.
 */
export function DealWorkspaceHeader({
  header,
  startBookingForm,
  live,
  currentTab,
  statusExtra,
}: {
  header: DealHeaderVM;
  startBookingForm?: ReactNode;
  live?: ReactNode;
  currentTab?: DealTab;
  /** Issues batch 6 (contract 10.5): the "Completed" chip, after the status badge (absent = nothing). */
  statusExtra?: ReactNode;
}) {
  const primary = header.primary;
  const action =
    primary === null ? undefined : primary.kind === 'start_booking' ? (startBookingForm ?? undefined) : <PrimaryLink action={primary} onServicesTab={currentTab === 'services'} />;
  const owner = recordOwnerText(header.owner);
  return (
    <div className="mb-4" data-slot="deal-header">
      <RecordHeader
        className="mb-0"
        back={{ href: '/app/deals', label: 'Back to deals' }}
        recordId={<span className="wrap-anywhere">{header.reference}</span>}
        title={<span className="block wrap-anywhere">{header.title}</span>}
        owner={owner ?? undefined}
        status={
          <>
            {header.status ? <DealStatusBadge word={header.status.word} /> : null}
            {statusExtra ?? null}
            {header.servicesProgressText ? (
              <span className="inline-flex items-center gap-1.5 text-copy">
                <ListChecks aria-hidden="true" className="size-4 shrink-0 text-faint" />
                {header.servicesProgressText}
              </span>
            ) : null}
            {header.testRecord ? (
              <StatusBadge tone="warning" icon={FlaskConical}>
                Test record (not from Bitrix)
              </StatusBadge>
            ) : null}
            {/* Waiting for an owner is a status word with an icon (never a name). */}
            {owner === null ? <OwnerValue owner={header.owner} /> : null}
          </>
        }
      />
      <div
        className="mt-3 flex flex-col gap-2.5 rounded-control border border-line bg-card px-3.5 py-2.5 sm:flex-row sm:items-center sm:justify-between"
        data-slot="next-step"
      >
        <p className="m-0 min-w-0 text-base text-copy" data-slot="deal-next">
          <span className="font-semibold text-ink">Next: </span>
          {nextSentence(header.next.text)}
        </p>
        {action ? (
          <div className="shrink-0 max-sm:[&>*]:w-full max-sm:[&_button]:w-full" data-slot="deal-primary">
            {action}
          </div>
        ) : null}
      </div>
      <div className="mt-2.5 flex flex-col gap-2.5">
        {header.waitsForWon ? (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <StatusBadge tone="neutral" icon={Clock}>
              Waiting for Won - Payment Received
            </StatusBadge>
          </div>
        ) : null}
        {header.returnNotice ? (
          <Notice tone="warning" icon={Undo2} title="Returned by Accounts">
            {header.returnNotice.reviewedAt ? <p>Returned {formatIst(header.returnNotice.reviewedAt)}.</p> : null}
            {header.returnNotice.reason ? (
              <p>
                Reason: <span className="wrap-break-word">{header.returnNotice.reason}</span>
              </p>
            ) : header.returnNotice.reasonHidden ? (
              <p>Accounts did not share the reason for this return with Sales. Ask Accounts what to fix.</p>
            ) : null}
          </Notice>
        ) : null}
        {header.lostInBitrix ? (
          <Notice tone="locked" icon={XCircle}>
            {/* DA-29a: with a booking it stays readable; without one, none can be started. */}
            <p>
              {primary?.kind === 'view_booking'
                ? 'This deal is lost or rejected in Bitrix. You can read the booking; you cannot change it.'
                : 'This deal is lost or rejected in Bitrix, so a booking cannot be started.'}
            </p>
          </Notice>
        ) : null}
        {header.bitrixLate ? <LateRecordNotice thing="deal" /> : null}
        {/* Declutter DC1: the live refresh keeps running (the page still updates itself), but its
            "Live updates on" line is not shown, as on the Deals list. */}
        {live ? (
          <div hidden data-slot="deal-live">
            {live}
          </div>
        ) : null}
      </div>
    </div>
  );
}
