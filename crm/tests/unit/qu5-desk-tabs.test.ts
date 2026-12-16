import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PurchaseTaskSummary } from '@/modules/fulfilment/contracts';
import type { PretourSummary, PurchaseQueueFlags } from '@/modules/procurement/contracts';
import {
  deskQueueHref,
  deskToolbarKeep,
  parseQueueShow,
  QUEUE_SHOW_LABEL,
  queueShowHref,
  queueShowsFor,
  resolveCompletedChip,
} from '@/views/department/queue-show';
import { QUEUE_EMPTY_TEXT } from '@/views/department/task-frame';
import { FLIGHT_TAB_RULES, flightQueueModel } from '@/views/flight/queue';
import type { FlightQueueGroup, FlightStatus } from '@/views/flight/types';
import {
  PURCHASE_OFFERED_CHIPS,
  PURCHASE_QUEUE_CHIPS,
  parsePurchaseQueueAddress,
  purchaseCompleted,
  purchaseQueueModel,
  purchaseTabRules,
  PurchaseQueuePage,
} from '@/views/purchase-views';
import { parseVisaQueueAddress, VISA_TAB_RULES, visaQueueModel } from '@/views/visa/queue';
import type { VisaQueueTask, VisaQueueView } from '@/views/visa/types';

/*
 * Issues batch 5, QU5 "Queues" (contract-batch5-queues.md section 4.1): the
 * desk lists on Purchase, Flight and Visa have four tabs, "New tasks · My
 * tasks · Completed · All" (the branch Manager: New tasks · Completed · All).
 * Old addresses keep working (the table of section 4.1, row by row, for a
 * taker and for a Manager); every tab link names its tab; `q` and `sort` stay
 * across tabs; My tasks leaves out finished work; counts come from the rows on
 * the page. Synthetic rows only.
 */

const render = <P extends object>(c: FunctionComponent<P>, props: P) => renderToStaticMarkup(createElement(c as FunctionComponent<P>, props));

// ---------------------------------------------------------------------------
// Fixtures (shapes follow purchase-queue.test.ts and r3-desk-queues.test.ts)
// ---------------------------------------------------------------------------

function task(over: Partial<PurchaseTaskSummary> = {}): PurchaseTaskSummary {
  return {
    taskId: 'f0000000-0000-4000-8000-000000000001',
    dealReference: 'SYN-QU5-001',
    serviceType: 'hotel',
    itemTitle: 'Synthetic Lakeside Hotel, Udaipur',
    facts: { type: 'hotel', facts: { hotelName: 'Synthetic Lakeside Hotel', city: 'Udaipur', checkIn: '2026-12-24', checkOut: '2026-12-27', rooms: 1, adults: 2, children: 0 } } as PurchaseTaskSummary['facts'],
    hotelName: 'Synthetic Lakeside Hotel',
    city: 'Udaipur',
    checkIn: '2026-12-24',
    checkOut: '2026-12-27',
    nights: 3,
    rooms: 1,
    travellers: { adults: 2, children: 0 },
    purchaseBudgetPaise: '4500000',
    status: 'not_started',
    assigneeName: null,
    assignedToYou: false,
    branchName: 'Delhi',
    createdAt: '2026-12-02T07:05:00Z',
    supplierConfirmedAt: null,
    ...over,
  };
}

const flag = (over: Partial<PurchaseQueueFlags> = {}): PurchaseQueueFlags => ({ goAheadState: 'approved', tripCancelled: false, pretour: null, ...over });
const pretour = (state: PretourSummary['state']): PretourSummary => ({
  kind: 'hotel_reconfirm',
  startOn: '2026-12-24',
  dueOn: '2026-12-21',
  state,
  doneAt: null,
  doneByName: null,
  rowVersion: 0,
  canDo: true,
});

// Purchase: one new, one of mine open, one of mine confirmed (finished), one of mine confirmed with a check due,
// one of a colleague's open, one of a colleague's confirmed.
const P_NEW = task({ taskId: 'p-new', dealReference: 'SYN-QU5-P1' });
const P_MINE = task({ taskId: 'p-mine', dealReference: 'SYN-QU5-P2', status: 'in_progress', assignedToYou: true, assigneeName: 'Synthetic Purchase' });
const P_DONE = task({ taskId: 'p-done', dealReference: 'SYN-QU5-P3', status: 'supplier_confirmed', assignedToYou: true, assigneeName: 'Synthetic Purchase' });
const P_DUE = task({ taskId: 'p-due', dealReference: 'SYN-QU5-P4', status: 'supplier_confirmed', assignedToYou: true, assigneeName: 'Synthetic Purchase' });
const P_OTHER = task({ taskId: 'p-other', dealReference: 'SYN-QU5-P5', status: 'in_progress', assigneeName: 'Synthetic Colleague' });
const P_OTHER_DONE = task({ taskId: 'p-other-done', dealReference: 'SYN-QU5-P6', status: 'supplier_confirmed', assigneeName: 'Synthetic Colleague' });
const PURCHASE = [P_NEW, P_MINE, P_DONE, P_DUE, P_OTHER, P_OTHER_DONE];
const P_FLAGS: Record<string, PurchaseQueueFlags> = { 'p-done': flag({ pretour: pretour('done') }), 'p-due': flag({ pretour: pretour('due') }) };

const st = (code: FlightStatus['code']): FlightStatus => ({ code, text: code, confirmed: 0, required: 0 });
const noChips = { bookingChanged: false, unnamed: 0, changesWaiting: 0, faresWaiting: false, paymentNeeded: false };
function group(ref: string, over: Partial<FlightQueueGroup> = {}): FlightQueueGroup {
  return {
    dealId: `deal-${ref}`,
    dealReference: ref,
    branchName: 'Jodhpur',
    status: st('waiting'),
    assigneeName: null,
    assignedToYou: false,
    canTake: true,
    firstDate: null,
    chips: noChips,
    budgetPaise: null,
    flights: [{ taskId: `t-${ref}`, itemNo: 1, title: 'JDH → DEL', route: 'JDH → DEL', firstDate: null, status: st('waiting'), entryMode: 'typed' }],
    ...over,
  };
}
const FLIGHT: FlightQueueGroup[] = [
  group('SYN-QU5-F1'),
  group('SYN-QU5-F2', { assigneeName: 'Me', assignedToYou: true, canTake: false, status: st('in_progress') }),
  group('SYN-QU5-F3', { assigneeName: 'Me', assignedToYou: true, canTake: false, status: st('done') }),
  group('SYN-QU5-F4', { assigneeName: 'Colleague', canTake: false, status: st('in_progress') }),
];

function visaTask(ref: string, over: Partial<VisaQueueTask> = {}): VisaQueueTask {
  return {
    taskId: `v-${ref}`,
    serviceType: 'visa',
    dealReference: ref,
    branchName: 'Jodhpur',
    title: 'France · Tourism',
    factsLine: 'France · Tourism',
    travelDate: null,
    status: { code: 'not_taken', step: null, text: 'Not taken' },
    applicantCount: 2,
    readyCount: 0,
    appliedCount: 0,
    decidedCount: 0,
    closedCount: 0,
    assigneeName: null,
    assignedToYou: false,
    createdAt: '2026-12-01T09:00:00Z',
    canTake: true,
    isManagerView: false,
    ...over,
  } as VisaQueueTask;
}
const VISA: VisaQueueView = {
  isManagerView: false,
  canTake: true,
  launch: 'on',
  waitingCount: null,
  tasks: [
    visaTask('SYN-QU5-V1'),
    visaTask('SYN-QU5-V2', { assigneeName: 'Me', assignedToYou: true, canTake: false, status: { code: 'in_progress', step: 'ready', text: 'Documents and date pending' } }),
    visaTask('SYN-QU5-V3', { assigneeName: 'Me', assignedToYou: true, canTake: false, status: { code: 'completed', step: null, text: 'Completed' } }),
    visaTask('SYN-QU5-V4', { assigneeName: 'Colleague', canTake: false, status: { code: 'in_progress', step: 'decision', text: 'Waiting for decision' } }),
  ],
} as VisaQueueView;
const VISA_MANAGER = {
  ...VISA,
  isManagerView: true,
  canTake: false,
  tasks: VISA.tasks.map((t) => ({ ...t, assignedToYou: false, canTake: false, isManagerView: true })),
} as VisaQueueView;

const ids = (rows: Array<{ taskId: string }>) => rows.map((r) => r.taskId);
const refs = (rows: Array<{ dealReference: string }>) => rows.map((r) => r.dealReference);

// ---------------------------------------------------------------------------

describe('tab labels and order', () => {
  it('New tasks · My tasks · Completed · All; the Manager has no My tasks', () => {
    expect(QUEUE_SHOW_LABEL).toEqual({ not_taken: 'New tasks', mine: 'My tasks', completed: 'Completed', all: 'All' });
    expect(queueShowsFor(true).map((s) => QUEUE_SHOW_LABEL[s])).toEqual(['New tasks', 'My tasks', 'Completed', 'All']);
    expect(queueShowsFor(false).map((s) => QUEUE_SHOW_LABEL[s])).toEqual(['New tasks', 'Completed', 'All']);
  });

  it('empty tab words name the tabs by their new words, never an em dash', () => {
    expect(QUEUE_EMPTY_TEXT.not_taken.title).toBe('No new tasks');
    expect(QUEUE_EMPTY_TEXT.mine.title).toBe('You have no open tasks');
    expect(QUEUE_EMPTY_TEXT.mine.description).toContain('New tasks');
    expect(QUEUE_EMPTY_TEXT.completed.title).toBe('Nothing completed yet');
    for (const { title, description } of Object.values(QUEUE_EMPTY_TEXT)) {
      expect(`${title} ${description}`).not.toContain('—');
      expect(`${title} ${description}`).not.toMatch(/\bNot taken\b|\bMine\b/);
    }
  });
});

describe('old addresses (contract 4.1 table), every desk', () => {
  // [raw show, taker holding open work, taker holding nothing, Manager]
  const ROWS: Array<[string | undefined, string, string, string]> = [
    [undefined, 'mine', 'not_taken', 'all'],
    ['not_taken', 'not_taken', 'not_taken', 'not_taken'],
    ['mine', 'mine', 'mine', 'all'],
    ['all', 'all', 'all', 'all'],
    ['completed', 'completed', 'completed', 'completed'],
    ['everything', 'mine', 'not_taken', 'all'],
    ['<script>', 'mine', 'not_taken', 'all'],
  ];

  it.each(ROWS)('?show=%s', (raw, holding, free, manager) => {
    expect(parseQueueShow(raw, true, true)).toBe(holding);
    expect(parseQueueShow(raw, true, false)).toBe(free);
    expect(parseQueueShow(raw, false)).toBe(manager);
    // Purchase and Visa parse their whole address through the same rule.
    expect(parsePurchaseQueueAddress({ show: raw }, true, true).show).toBe(holding);
    expect(parsePurchaseQueueAddress({ show: raw }, false).show).toBe(manager);
    expect(parseVisaQueueAddress({ show: raw }, true, false).show).toBe(free);
    expect(parseVisaQueueAddress({ show: raw }, false).show).toBe(manager);
  });

  it('Purchase ?chip=confirmed with no tab, All or Mine opens Completed and clears the chip', () => {
    for (const show of [undefined, 'all', 'mine']) {
      for (const canTake of [true, false]) {
        const a = parsePurchaseQueueAddress({ show, chip: 'confirmed', q: 'Udaipur', sort: 'deal' }, canTake, true);
        expect(a.show, `${show} ${canTake}`).toBe('completed');
        expect(a.query).toEqual({ q: 'Udaipur', chip: null, sort: 'deal' });
      }
    }
    // Another tab keeps its tab; the retired chip is still dropped (it is no longer offered).
    expect(parsePurchaseQueueAddress({ show: 'not_taken', chip: 'confirmed' }, true)).toEqual({ show: 'not_taken', query: { q: '', chip: null, sort: 'soonest' } });
  });

  it('Purchase ?chip=goahead|budget|open|cancelled are unchanged', () => {
    for (const chip of ['goahead', 'budget', 'open', 'cancelled', 'pretour'] as const) {
      expect(parsePurchaseQueueAddress({ show: 'mine', chip }, true, true)).toEqual({ show: 'mine', query: { q: '', chip, sort: 'soonest' } });
    }
    // The key stays in the parse allowlist; only the chip row drops it.
    expect(PURCHASE_QUEUE_CHIPS).toContain('confirmed');
    expect(PURCHASE_OFFERED_CHIPS).not.toContain('confirmed');
  });

  it('Visa ?only=completed with no tab, All or Mine opens Completed and clears `only`; other chips unchanged', () => {
    for (const show of [undefined, 'all', 'mine']) {
      expect(parseVisaQueueAddress({ show, only: 'completed' }, true, true), String(show)).toEqual({ show: 'completed', only: null });
    }
    expect(parseVisaQueueAddress({ show: 'not_taken', only: 'completed' }, true)).toEqual({ show: 'not_taken', only: null });
    for (const only of ['ready', 'applied', 'decision', 'handover'] as const) {
      expect(parseVisaQueueAddress({ show: 'mine', only }, true, true)).toEqual({ show: 'mine', only });
    }
  });

  it('resolveCompletedChip: only a "finished" chip moves the tab', () => {
    expect(resolveCompletedChip('all', false)).toEqual({ show: 'all', dropChip: false });
    expect(resolveCompletedChip(['mine'], true)).toEqual({ show: 'completed', dropChip: true });
    expect(resolveCompletedChip('completed', true)).toEqual({ show: 'completed', dropChip: true });
  });

  it("Flight ?show=mine&only=… (Home's rows) give the same rows as before", () => {
    const changed = [...FLIGHT, group('SYN-QU5-F5', { assigneeName: 'Me', assignedToYou: true, canTake: false, status: st('in_progress'), chips: { ...noChips, bookingChanged: true } })];
    expect(refs(flightQueueModel(changed, { canTakeTasks: true, show: 'mine', only: 'booking_changed' }).rows)).toEqual(['SYN-QU5-F5']);
  });
});

describe('tab links always name their tab and keep q and sort', () => {
  it('queueShowHref and deskQueueHref carry ?show= for a taker and for the Manager', () => {
    for (const canTake of [true, false]) {
      for (const show of queueShowsFor(canTake)) {
        expect(queueShowHref('/app/purchase', show, canTake)).toBe(`/app/purchase?show=${show}`);
        expect(deskQueueHref('/app/visa', canTake, { show })).toBe(`/app/visa?show=${show}`);
        expect(deskToolbarKeep(canTake, { show })).toEqual({ show });
      }
    }
    expect(deskQueueHref('/app/flight', true, { show: 'completed', q: 'goa trip', sort: 'latest' })).toBe('/app/flight?show=completed&q=goa+trip&sort=latest');
  });

  it('the Purchase list: four tab links, each keeping the search and sort', () => {
    const html = render(PurchaseQueuePage, { queue: { tasks: PURCHASE }, canTakeTasks: true, show: 'mine', flags: P_FLAGS, query: { q: 'Udaipur', chip: null, sort: 'deal' } });
    for (const show of ['not_taken', 'mine', 'completed', 'all']) {
      expect(html).toContain(`href="/app/purchase?show=${show}&amp;q=Udaipur&amp;sort=deal"`);
    }
    for (const word of ['New tasks', 'My tasks', 'Completed', 'All']) expect(html).toContain(word);
    expect(html).not.toMatch(/>Not taken<|>Mine</);
    // The "Confirmed" chip left the chip row.
    expect(html).not.toContain('chip=confirmed');
  });

  it('the Manager list: three tab links, no My tasks', () => {
    const html = render(PurchaseQueuePage, { queue: { tasks: PURCHASE }, canTakeTasks: false, show: 'all', flags: P_FLAGS });
    expect(html).toContain('href="/app/purchase?show=not_taken"');
    expect(html).toContain('href="/app/purchase?show=completed"');
    expect(html).toContain('href="/app/purchase?show=all"');
    expect(html).not.toContain('href="/app/purchase?show=mine"');
  });
});

describe('what each tab holds; My tasks never holds finished work', () => {
  it('Purchase: a confirmed task with a check before travel due stays in My tasks and is not Completed', () => {
    const tab = (show: 'not_taken' | 'mine' | 'completed' | 'all') => ids(purchaseQueueModel(PURCHASE, show, { q: '', chip: null, sort: 'soonest' }, P_FLAGS).tabRows);
    expect(tab('not_taken')).toEqual(['p-new']);
    expect(tab('mine').sort()).toEqual(['p-due', 'p-mine']);
    expect(tab('completed').sort()).toEqual(['p-done', 'p-other-done']);
    expect(tab('all')).toHaveLength(PURCHASE.length);
    expect(purchaseCompleted(P_DUE, P_FLAGS)).toBe(false);
    expect(purchaseCompleted(P_DUE, {})).toBe(true);
    // A missing or null pretour summary reads as "not due".
    expect(purchaseCompleted(P_DONE, { 'p-done': flag({ pretour: null }) })).toBe(true);
  });

  it('Flight: done groups leave My tasks for Completed', () => {
    const m = (show: 'not_taken' | 'mine' | 'completed' | 'all') => refs(flightQueueModel(FLIGHT, { canTakeTasks: true, show }).tabRows);
    expect(m('not_taken')).toEqual(['SYN-QU5-F1']);
    expect(m('mine')).toEqual(['SYN-QU5-F2']);
    expect(m('completed')).toEqual(['SYN-QU5-F3']);
    expect(m('all')).toHaveLength(FLIGHT.length);
  });

  it('Visa: completed tasks leave My tasks for Completed', () => {
    const m = (show: 'not_taken' | 'mine' | 'completed' | 'all') => refs(visaQueueModel(VISA, { show }).tabRows);
    expect(m('not_taken')).toEqual(['SYN-QU5-V1']);
    expect(m('mine')).toEqual(['SYN-QU5-V2']);
    expect(m('completed')).toEqual(['SYN-QU5-V3']);
    expect(m('all')).toHaveLength(VISA.tasks.length);
  });
});

describe('counts per tab come from the rows on the page', () => {
  it('Purchase, Flight and Visa', () => {
    expect(purchaseQueueModel(PURCHASE, 'all', { q: '', chip: null, sort: 'soonest' }, P_FLAGS).tabRows).toHaveLength(6);
    const purchaseRules = purchaseTabRules(P_FLAGS);
    expect(PURCHASE.filter(purchaseRules.isNew)).toHaveLength(1);
    expect(PURCHASE.filter(purchaseRules.isMine)).toHaveLength(2);
    expect(PURCHASE.filter(purchaseRules.isCompleted)).toHaveLength(2);
    expect(flightQueueModel(FLIGHT, { canTakeTasks: true, show: 'all' }).counts).toEqual({ not_taken: 1, mine: 1, completed: 1, all: 4 });
    expect(visaQueueModel(VISA, { show: 'all' }).counts).toEqual({ not_taken: 1, mine: 1, completed: 1, all: 4 });
    // The rule objects themselves agree with the models.
    expect(FLIGHT.filter(FLIGHT_TAB_RULES.isCompleted)).toHaveLength(1);
    expect(VISA.tasks.filter(VISA_TAB_RULES.isMine)).toHaveLength(1);
  });

  it('the Manager: an old ?show=mine opens All; New tasks and Completed work; no row is "mine"', () => {
    const f = flightQueueModel(FLIGHT, { canTakeTasks: false, show: 'mine' });
    expect(f.current).toBe('all');
    expect(flightQueueModel(FLIGHT, { canTakeTasks: false, show: 'completed' }).current).toBe('completed');
    const v = visaQueueModel(VISA_MANAGER, { show: 'mine' });
    expect(v.current).toBe('all');
    expect(v.counts.mine).toBe(0);
    expect(refs(visaQueueModel(VISA_MANAGER, { show: 'completed' }).rows)).toEqual(['SYN-QU5-V3']);
  });
});
