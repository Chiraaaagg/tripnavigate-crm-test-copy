import { Plane } from 'lucide-react';
import Link from 'next/link';
import { Card } from '@/components/ui/card';
import { cn, focusRing } from '@/components/ui/cn';
import { PageHeader } from '@/components/ui/page-header';
import { QueueToolbar, type QueueChip } from '@/components/ui/queue-toolbar';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { dateRangeText, plural } from '@/lib/format';
import { parseTab } from '@/lib/parse-tab';
import { flightStatusWords } from '@/modules/flight/status';
import type { DecisionAction } from '../accounts/supplier-forms';
import { QueueNothingMatches, QueueRowButton } from '../department/queue-parts';
import {
  DEFAULT_QUEUE_SORT,
  deskQueueHref,
  deskToolbarKeep,
  filterQueueBy,
  matchesSearch,
  QUEUE_SORT_OPTIONS,
  queueTabCounts,
  sortQueue,
  type DeskQueueQuery,
  type QueueShow,
  type QueueSort,
  type QueueTabRules,
  type RowNext,
} from '../department/queue-show';
import { QueueTakeButton } from '../department/queue-take';
import { budgetText, QueueEmpty, QueueShowTabs, takenByText } from '../department/task-frame';
import { chipsOf, FlightStatusBadge } from './bits';
import { shortDate } from './format';
import type { FlightQueueGroup, FlightQueueView } from './types';

/*
 * Flight queue (contract 9.1 / 11.1; UX redesign R3, C2): one row per Deal,
 * in the shared work-queue pattern (design plan 1.2): pill tabs Not taken ·
 * Mine · All with counts, one toolbar row (search, filter chips, sort), rows
 * What · Dates · Budget · Status · Next step · Who · Deal, and one
 * row button when the viewer can act. A Deal with two or more flights keeps
 * its native disclosure ("Show N flights"). Everything filters, searches and
 * sorts the rows the database already returned (flight_queue under the
 * viewer's session): no extra read, nothing hidden is sent, no customer price.
 *
 * Every old address keeps its rows: `?show=` (tabs) and `?only=` (Home rows,
 * now the filter chips) mean what they meant; `?q=` and `?sort=` are new.
 * The search, sort, address and row parts are shared with Purchase and Visa
 * (department/queue-show.ts, department/queue-parts.tsx).
 *
 * Declutter DC3 (fixes-desks, Flight desk): no page description; a row the
 * viewer can take has a "Take" button that takes every open flight of the Deal
 * and opens the Work tab (the words "Take these flights" are not repeated
 * beside it); no "Payment needed" label or filter chip and no "pay or request
 * payment" next step, since the fare is paid outside the CRM and recorded
 * under "Payments made". `?only=payment` still parses (Home links to it) and
 * still narrows Mine, but no chip offers it.
 *
 * Queues (issues batch 5, QU5): tabs New tasks · My tasks · Completed · All;
 * the branch Manager gets tabs for the first time (New tasks · Completed ·
 * All, landing on All) and still no row button.
 */

/* ---------- Flight ---------- */

export function workspaceHref(dealId: string, extra?: string): string {
  return `/app/flight/deals/${dealId}${extra ? `?${extra}` : ''}`;
}

function isNotTakenGroup(g: FlightQueueGroup): boolean {
  return !g.assignedToYou && !g.assigneeName && g.status.code === 'waiting';
}

/** Filter chips (`?only=`, server allowlist). Home rows open Mine with one of them. */
export type QueueOnly = 'booking_changed' | 'payment' | 'change_decision' | 'ready';
export const QUEUE_ONLY_LABEL: Record<QueueOnly, string> = {
  booking_changed: 'Booking changed',
  payment: 'Payment needed',
  change_decision: 'Change decisions to see',
  ready: 'Ready to mark done',
};
const QUEUE_ONLY_KEYS = Object.keys(QUEUE_ONLY_LABEL) as QueueOnly[];
/** DC3: the filter chips offered in the toolbar ("Payment needed" is no longer one). */
const QUEUE_CHIP_KEYS: QueueOnly[] = QUEUE_ONLY_KEYS.filter((k) => k !== 'payment');

export function parseQueueOnly(raw: string | string[] | undefined): QueueOnly | null {
  return parseTab<QueueOnly | ''>(raw, QUEUE_ONLY_KEYS, '') || null;
}

const ONLY_TEST: Record<QueueOnly, (g: FlightQueueGroup) => boolean> = {
  booking_changed: (g) => g.chips.bookingChanged,
  payment: (g) => g.chips.paymentNeeded,
  change_decision: (g) => !!g.hasChangeDecision,
  ready: (g) => !!g.readyToFinish,
};

/**
 * QU5: the four Flight tabs. Mine = your flights still to finish, so it matches Home's "My Flight tasks";
 * Completed = Done groups.
 */
export const FLIGHT_TAB_RULES: QueueTabRules<FlightQueueGroup> = {
  isNew: isNotTakenGroup,
  isMine: (g) => g.assignedToYou && g.status.code !== 'done',
  isCompleted: (g) => g.status.code === 'done',
};

export function filterGroups(groups: FlightQueueGroup[], show: QueueShow): FlightQueueGroup[] {
  return filterQueueBy(groups, show, FLIGHT_TAB_RULES);
}

function routeOf(g: FlightQueueGroup): string {
  return g.flights.length === 1 ? g.flights[0]!.route : g.flights.map((f) => f.route).join(' · ');
}

/** The words the search looks in: Deal, branch, who holds it, routes and flight titles. */
export function flightSearchText(g: FlightQueueGroup): Array<string | null> {
  return [g.dealReference, g.branchName, g.assigneeName, ...g.flights.flatMap((f) => [f.route, f.title])];
}

/** First and last typed travel date of the Deal's flights, or the group's first date. */
export function flightDates(g: FlightQueueGroup): { from: string | null; to: string | null } {
  const dates = g.flights.map((f) => f.firstDate).filter((d): d is string => !!d).sort();
  return { from: dates[0] ?? g.firstDate ?? null, to: dates[dates.length - 1] ?? g.firstDate ?? null };
}

export interface FlightQueueModel {
  current: QueueShow;
  only: QueueOnly | null;
  q: string;
  sort: QueueSort;
  /** Rows of the current tab before search and chip. */
  tabRows: FlightQueueGroup[];
  /** Rows shown, in order. */
  rows: FlightQueueGroup[];
  counts: Record<QueueShow, number>;
  /** Rows behind each chip, within the current tab and search. */
  chipCounts: Record<QueueOnly, number>;
}

/** Tab, then search, then chip, then sort, over the rows already returned. Pure. */
export function flightQueueModel(
  groups: FlightQueueGroup[],
  { canTakeTasks, show, only = null, q = '', sort = DEFAULT_QUEUE_SORT }: { canTakeTasks: boolean; show: QueueShow; only?: QueueOnly | null; q?: string; sort?: QueueSort },
): FlightQueueModel {
  // QU5: a branch Manager has New tasks, Completed and All (no My tasks); an old `?show=mine` opens All.
  const current: QueueShow = !canTakeTasks && show === 'mine' ? 'all' : show;
  const tabRows = filterGroups(groups, current);
  const searched = tabRows.filter((g) => matchesSearch(q, flightSearchText(g)));
  const chipCounts = Object.fromEntries(QUEUE_ONLY_KEYS.map((k) => [k, searched.filter(ONLY_TEST[k]).length])) as Record<QueueOnly, number>;
  // `?only=` narrows Mine only, as before R3 (review P3-5): "/app/flight?only=ready" still shows every Not taken row.
  const narrowed = canTakeTasks && current === 'mine' ? only : null;
  const chipped = narrowed ? searched.filter(ONLY_TEST[narrowed]) : searched;
  const rows = sortQueue(chipped, sort, (g) => flightDates(g).from, (g) => g.dealReference);
  const counts = queueTabCounts(groups, FLIGHT_TAB_RULES);
  return { current, only: narrowed, q, sort, tabRows, rows, counts, chipCounts };
}

/** The row's "Next step", from the queue facts (the workspace's "Next:" line says the same in more detail). */
export function flightRowNext(g: FlightQueueGroup, canTakeTasks = true): RowNext {
  const next = flightRowNextFor(g);
  // A viewer who cannot take tasks (the branch Manager) only follows progress: words, never a row button.
  return canTakeTasks ? next : { text: next.text };
}

function flightRowNextFor(g: FlightQueueGroup): RowNext {
  if (g.status.code === 'done') return { text: 'Nothing waiting' };
  if (!g.assignedToYou && !g.assigneeName) {
    return g.canTake
      ? { text: 'Take task', take: true, button: { label: 'Take task', href: workspaceHref(g.dealId), primary: true } }
      : { text: 'Flight takes these flights' };
  }
  if (!g.assignedToYou) return { text: `${g.assigneeName} works on these flights` };
  const go = (text: string): RowNext => ({ text, button: { label: 'Continue', href: workspaceHref(g.dealId, 'tab=work') } });
  if (g.chips.bookingChanged) return go('Review the booking change Sales sent');
  if (g.hasChangeDecision) return go('Open the decided change');
  if (g.readyToFinish) return go('Mark the flights done');
  if (g.status.code === 'in_progress') return go('Confirm each passenger’s ticket');
  return go('Finish the steps under “Finish flight”');
}

export function FlightQueuePage({
  queue,
  canTakeTasks,
  show,
  only = null,
  q = '',
  sort = DEFAULT_QUEUE_SORT,
  takeAction,
}: {
  queue: FlightQueueView;
  canTakeTasks: boolean;
  show: QueueShow;
  only?: QueueOnly | null;
  q?: string;
  sort?: QueueSort;
  /** DC3: the action behind the row's "Take" (the route passes the real one, the gallery a stub). Absent = "Take" is a link to the workspace. */
  takeAction?: DecisionAction;
}) {
  const all = queue.groups;
  const m = flightQueueModel(all, { canTakeTasks, show, only, q, sort });
  const query: DeskQueueQuery = { show: m.current, only: m.only, q: m.q, sort: m.sort };
  const base = '/app/flight';
  const chips: QueueChip[] = QUEUE_CHIP_KEYS.map((k) => ({
    label: QUEUE_ONLY_LABEL[k],
    count: m.chipCounts[k],
    current: m.only === k,
    href: deskQueueHref(base, canTakeTasks, { ...query, only: m.only === k ? null : k }),
  }));
  const filtered = !!(m.q || m.only);
  return (
    <div className="font-sans text-base text-copy">
      <PageHeader eyebrow="Flight" title="Flight tasks" />
      <QueueShowTabs basePath={base} show={m.current} canTakeTasks={canTakeTasks} counts={m.counts} label="Flight task filters" keep={{ q: m.q, sort: m.sort }} variant="pill" />
      <QueueToolbar
        action={base}
        label="Search and filter Flight tasks"
        chipsLabel="Show only"
        keep={deskToolbarKeep(canTakeTasks, query)}
        search={{ name: 'q', value: m.q, label: 'Search Flight tasks', placeholder: 'Deal, route, branch, colleague', tour: 'queue-search' }}
        chips={m.current === 'mine' && canTakeTasks ? chips : []}
        sort={{ name: 'sort', value: m.sort, options: QUEUE_SORT_OPTIONS }}
      />
      <Card>
        {m.rows.length === 0 ? (
          <div role="status">
            {filtered && m.tabRows.length > 0 ? (
              <QueueNothingMatches clearHref={deskQueueHref(base, canTakeTasks, { show: m.current, sort: m.sort })} />
            ) : (
              <QueueEmpty icon={Plane} anyTasks={all.length > 0} show={m.current} serviceWords="a flight" />
            )}
          </div>
        ) : (
          <Table stackOnMobile label="Flight tasks table" wrapperClassName="rounded-card">
            <TableCaption className="caption-top border-b border-line py-3 font-medium text-copy max-sm:block">
              {plural(m.rows.length, 'Deal')} with flights{filtered ? ` (of ${m.tabRows.length} on this tab)` : ''}
            </TableCaption>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>What</TableHead>
                <TableHead>Dates</TableHead>
                <TableHead numeric>Budget</TableHead>
                <TableHead data-tour="queue-status" data-tour-fallback="queue-first-row">Status</TableHead>
                <TableHead data-tour="queue-next-step" data-tour-fallback="queue-first-row">
                  Next step
                </TableHead>
                <TableHead>Who</TableHead>
                <TableHead>Deal</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {m.rows.map((g, i) => (
                <FlightRow key={g.dealId} g={g} canTakeTasks={canTakeTasks} takeAction={takeAction} tour={i === 0 ? 'queue-first-row' : undefined} />
              ))}
            </TableBody>
          </Table>
        )}
      </Card>
    </div>
  );
}

function FlightRow({
  g,
  canTakeTasks,
  takeAction,
  tour,
}: {
  g: FlightQueueGroup;
  canTakeTasks: boolean;
  takeAction?: DecisionAction;
  /** Staff walkthrough: `data-tour` of the first row. */ tour?: string;
}) {
  const { from, to } = flightDates(g);
  const onlyScreenshots = g.flights.length > 0 && g.flights.every((f) => f.entryMode === 'screenshot');
  const next = flightRowNext(g, canTakeTasks);
  // One status badge; the other facts as plain words beside it (design plan 1.2), not more stacked badges.
  // DC3: no "Payment needed" label (the fare is recorded under "Payments made").
  const second = chipsOf({ ...g.chips, paymentNeeded: false }).map((c) => c.text).join(' · ');
  return (
    <TableRow className="align-top" data-tour={tour}>
      <TableCell label="What" className="align-top">
        <span className="flex flex-col items-start gap-0.5">
          <Link href={workspaceHref(g.dealId)} className={cn('rounded-chip font-semibold wrap-anywhere text-brand-strong underline-offset-4 hover:text-brand-deep', focusRing)}>
            {routeOf(g)}
            <span className="sr-only"> : open flights of {g.dealReference}</span>
          </Link>
          {g.flights.length > 1 ? (
            <details className="text-sm">
              <summary className={cn('cursor-pointer rounded-chip font-medium text-brand-strong underline-offset-4 hover:underline', focusRing)}>Show {g.flights.length} flights</summary>
              <ul className="m-0 mt-1.5 flex list-none flex-col gap-1 p-0">
                {g.flights.map((f) => (
                  <li key={f.taskId} className="m-0">
                    <Link href={workspaceHref(g.dealId, `tab=work&flight=${f.taskId}`)} className={cn('rounded-chip text-copy underline underline-offset-4 hover:text-ink', focusRing)}>
                      {f.route}
                    </Link>
                    <span className="block text-quiet">
                      {f.firstDate ? shortDate(f.firstDate) : 'Date not typed yet'} · {f.status.required > 0 ? `${f.status.confirmed} of ${f.status.required} tickets` : flightStatusWords(f.status)}
                    </span>
                  </li>
                ))}
              </ul>
            </details>
          ) : (
            <span className="text-sm text-quiet">1 flight</span>
          )}
        </span>
      </TableCell>
      <TableCell label="Dates" className="align-top">
        <span className="block whitespace-nowrap">{from ? dateRangeText(from, to) : onlyScreenshots ? 'From screenshot' : 'Date not typed yet'}</span>
        {typeof g.travellerCount === 'number' ? <span className="block text-sm text-quiet">{plural(g.travellerCount, 'traveller')}</span> : null}
      </TableCell>
      <TableCell label="Budget" numeric className="align-top whitespace-nowrap">
        {budgetText(g.budgetPaise)}
      </TableCell>
      <TableCell label="Status" className="align-top">
        <span className="flex flex-col items-start gap-1 max-sm:items-end">
          <FlightStatusBadge status={g.status} />
          {second ? <span className="text-sm text-copy">{second}</span> : null}
        </span>
      </TableCell>
      <TableCell label="Next step" className="align-top max-sm:flex-col max-sm:items-stretch max-sm:text-left">
        <span className="flex flex-col items-start gap-2 max-sm:items-stretch">
          {/* DC3: a "Take" button speaks for itself; the words are not repeated beside it. */}
          {next.take && next.button ? null : <span className="text-sm text-copy">{next.text}</span>}
          {next.take && takeAction ? (
            <QueueTakeButton
              taskId={g.dealId}
              fieldName="dealId"
              context={`flights of ${g.dealReference}`}
              action={takeAction}
              workHref={workspaceHref(g.dealId, 'tab=work')}
            />
          ) : next.button ? (
            <QueueRowButton href={next.button.href} label={next.button.label} context={`flights of ${g.dealReference}`} primary={next.button.primary} />
          ) : null}
        </span>
      </TableCell>
      <TableCell label="Who" className="align-top">
        {takenByText(g)}
      </TableCell>
      <TableCell label="Deal" className="align-top text-sm">
        <span className="block whitespace-nowrap">{g.dealReference}</span>
        <span className="block text-quiet">{g.branchName}</span>
      </TableCell>
    </TableRow>
  );
}
