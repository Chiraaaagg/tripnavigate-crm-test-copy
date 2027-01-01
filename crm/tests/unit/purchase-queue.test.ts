import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type FunctionComponent } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { PurchaseTaskSummary, PurchaseTaskView } from '@/modules/fulfilment/contracts';
import type { PretourSummary, PurchaseQueueFlags } from '@/modules/procurement/contracts';
import type { PurchasePaymentRequestView } from '@/modules/supplier-money/contracts';
import { taskTabsFor, type TaskTab } from '@/modules/settings/contracts';
import { matchesSearch, parseQueueQuery, parseQueueShow, queueAddress, QUEUE_SEARCH_MAX, sortQueue } from '@/views/department/queue-show';
import { filterPayments, parsePaymentsQuery, parsePaymentsShow, paymentNext, paymentsRows, PurchasePaymentsPage } from '@/views/purchase/payments-page';
import { bookingWaitsForPackage, GO_AHEAD_LABEL, waitingForPackage } from '@/views/purchase/go-ahead';
import {
  isSomeoneElseNext,
  purchaseChipMatches,
  purchaseNextStep,
  purchaseNextTargetId,
  PURCHASE_NEXT_STEPS,
  PURCHASE_QUEUE_CHIPS,
  purchaseQueueModel,
  purchaseRowNext,
  purchaseSecondFact,
  purchaseTravelDays,
  PurchaseQueuePage,
  PurchaseTaskPage,
} from '@/views/purchase-views';

/**
 * R3 helper C1 (build plan 4.6), declutter DC3: the Purchase queue pattern
 * (search, chips, sort over the rows already returned; no Payment requests
 * tab; "Take" in the row), the old Payment requests page helpers (the page is
 * a hidden area now), and the task page's record header with the O6 "Next:"
 * jump. Pure functions and static renders only; the browser half is
 * tests/e2e/pb-screens.e2e.ts and tests/e2e/dc-payments-made.e2e.ts.
 */

const render = <P extends object>(c: FunctionComponent<P>, props: P) => renderToStaticMarkup(createElement(c as FunctionComponent<P>, props));

function task(over: Partial<PurchaseTaskSummary> = {}): PurchaseTaskSummary {
  return {
    taskId: 'f0000000-0000-4000-8000-000000000001',
    dealReference: 'SYN-DEL-010',
    serviceType: 'hotel',
    itemTitle: 'Synthetic Lakeside Hotel, Udaipur',
    facts: { type: 'hotel', facts: { hotelName: 'Synthetic Lakeside Hotel', city: 'Udaipur', checkIn: '2026-12-14', checkOut: '2026-12-17', rooms: 1, adults: 2, children: 0 } } as PurchaseTaskSummary['facts'],
    hotelName: 'Synthetic Lakeside Hotel',
    city: 'Udaipur',
    checkIn: '2026-12-14',
    checkOut: '2026-12-17',
    nights: 3,
    rooms: 1,
    travellers: { adults: 2, children: 0 },
    purchaseBudgetPaise: '4500000',
    status: 'not_started',
    assigneeName: null,
    assignedToYou: false,
    branchName: 'Delhi',
    createdAt: '2026-10-02T07:05:00Z',
    supplierConfirmedAt: null,
    ...over,
  };
}

const transfer = (over: Partial<PurchaseTaskSummary> = {}) =>
  task({
    taskId: 'f0000000-0000-4000-8000-000000000009',
    serviceType: 'transfer',
    itemTitle: 'Synthetic airport coach',
    facts: { type: 'transfer', facts: { route: 'Airport to hotel', date: '2026-12-01', vehicleType: 'Coach', passengers: 2 } } as PurchaseTaskSummary['facts'],
    hotelName: null,
    city: null,
    checkIn: null,
    checkOut: null,
    nights: 0,
    rooms: 0,
    ...over,
  });

const flag = (over: Partial<PurchaseQueueFlags> = {}): PurchaseQueueFlags => ({ goAheadState: 'not_requested', tripCancelled: false, pretour: null, ...over });

// PU2 (item 21): the list summary of a check before travel (no driver field).
const pretour = (over: Partial<PretourSummary> = {}): PretourSummary => ({
  kind: 'hotel_reconfirm',
  startOn: '2026-12-20',
  dueOn: '2026-12-17',
  state: 'due',
  doneAt: null,
  doneByName: null,
  rowVersion: 0,
  canDo: true,
  ...over,
});

describe('queue address values (server allowlist)', () => {
  it('reads q, chip and sort; unknown values fall back, never an error', () => {
    expect(parseQueueQuery({}, PURCHASE_QUEUE_CHIPS)).toEqual({ q: '', chip: null, sort: 'soonest' });
    expect(parseQueueQuery({ q: '  Udaipur   lake ', chip: 'goahead', sort: 'deal' }, PURCHASE_QUEUE_CHIPS)).toEqual({ q: 'Udaipur lake', chip: 'goahead', sort: 'deal' });
    expect(parseQueueQuery({ q: ['first', 'second'], chip: ['confirmed'], sort: ['latest'] }, PURCHASE_QUEUE_CHIPS)).toEqual({ q: 'first', chip: 'confirmed', sort: 'latest' });
    expect(parseQueueQuery({ chip: '<script>', sort: 'price' }, PURCHASE_QUEUE_CHIPS)).toEqual({ q: '', chip: null, sort: 'soonest' });
    expect(parseQueueQuery({ q: 'x'.repeat(500) }, PURCHASE_QUEUE_CHIPS).q).toHaveLength(QUEUE_SEARCH_MAX);
  });

  it('every old ?show= value keeps meaning the same tab', () => {
    expect(parseQueueShow(undefined, true)).toBe('not_taken');
    expect(parseQueueShow('mine', true)).toBe('mine');
    expect(parseQueueShow('all', true)).toBe('all');
    expect(parseQueueShow('not_taken', false)).toBe('not_taken');
    expect(parseQueueShow(undefined, false)).toBe('all');
    for (const v of ['open', 'returned', 'paid', 'all'] as const) expect(parsePaymentsShow(v)).toBe(v);
    expect(parsePaymentsShow(undefined)).toBe('open');
    expect(parsePaymentsShow('nonsense')).toBe('open');
  });

  it('builds one address: defaults left out, keys in a fixed order', () => {
    expect(queueAddress('/app/purchase', {})).toBe('/app/purchase');
    expect(queueAddress('/app/purchase', { show: 'all', q: 'Goa beach', chip: 'confirmed', sort: 'deal' })).toBe('/app/purchase?show=all&q=Goa+beach&chip=confirmed&sort=deal');
    expect(queueAddress('/app/purchase', { show: null, q: '', chip: null, sort: 'soonest' })).toBe('/app/purchase');
  });
});

describe('search and sort (pure)', () => {
  it('every word must appear; case does not matter; empty search keeps every row', () => {
    expect(matchesSearch('', ['anything'])).toBe(true);
    expect(matchesSearch('udaipur LAKE', ['Synthetic Lakeside Hotel, Udaipur'])).toBe(true);
    expect(matchesSearch('udaipur goa', ['Synthetic Lakeside Hotel, Udaipur'])).toBe(false);
    expect(matchesSearch('del-010', [null, undefined, 'SYN-DEL-010'])).toBe(true);
  });

  it('soonest and latest travel first; rows with no date always last; the same day by Deal reference; Deal reference in number order', () => {
    const rows = [
      { id: 'a', day: '2026-12-10', deal: 'SYN-10' },
      { id: 'b', day: null, deal: 'SYN-2' },
      { id: 'c', day: '2026-11-01', deal: 'SYN-9' },
      { id: 'd', day: '2026-12-10', deal: 'SYN-1' },
    ];
    const ids = (sort: 'soonest' | 'latest' | 'deal') => sortQueue(rows, sort, (r) => r.day, (r) => r.deal).map((r) => r.id);
    // a and d share a day: one rule for every desk queue (R3 integration) orders them by Deal reference, SYN-1 before SYN-10.
    expect(ids('soonest')).toEqual(['c', 'd', 'a', 'b']);
    expect(ids('latest')).toEqual(['d', 'a', 'c', 'b']);
    expect(ids('deal')).toEqual(['d', 'b', 'c', 'a']);
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('travel days come from the row itself: hotel stay, transfer date (and end), activity date', () => {
    expect(purchaseTravelDays(task())).toEqual({ from: '2026-12-14', to: '2026-12-17' });
    expect(purchaseTravelDays(transfer())).toEqual({ from: '2026-12-01', to: null });
  });
});

describe('Purchase chips and rows', () => {
  const mine = task({ taskId: 'm', status: 'in_progress', assignedToYou: true, assigneeName: 'Synthetic Purchase' });
  const other = task({ taskId: 'o', status: 'in_progress', assigneeName: 'Synthetic Colleague' });
  const done = task({ taskId: 'd', status: 'supplier_confirmed', assignedToYou: true, assigneeName: 'Synthetic Purchase' });
  const open = task({ taskId: 'n' });
  const flags: Record<string, PurchaseQueueFlags> = { m: flag({ goAheadState: 'pending' }), o: flag({ goAheadState: 'stale' }), d: flag({ goAheadState: 'approved', tripCancelled: true }) };
  // DC3: an over-budget flag the flag read may send later (the chip reads it when present).
  const overBudget = { ...flag({ goAheadState: 'approved' }), overBudgetWaiting: true } as PurchaseQueueFlags;

  it('chips test only the row and its queue flags', () => {
    expect(purchaseChipMatches('goahead', mine, flags)).toBe(true);
    // An old value (stale, returned, not_requested) reads as "Waiting for package approval".
    expect(purchaseChipMatches('goahead', other, flags)).toBe(true);
    expect(purchaseChipMatches('goahead', transfer({ taskId: 'x' }), { x: flag({ goAheadState: 'pending' }) })).toBe(false);
    expect(purchaseChipMatches('budget', mine, { m: overBudget })).toBe(true);
    expect(purchaseChipMatches('budget', mine, flags)).toBe(false);
    expect(purchaseChipMatches('open', mine, flags)).toBe(true);
    expect(purchaseChipMatches('open', open, flags)).toBe(false);
    expect(purchaseChipMatches('confirmed', done, flags)).toBe(true);
    expect(purchaseChipMatches('cancelled', done, flags)).toBe(true);
    // A confirmed task never waits for a go-ahead.
    expect(purchaseChipMatches('goahead', { ...done }, { d: flag({ goAheadState: 'pending' }) })).toBe(false);
  });

  it('the model filters the open tab, then search, then chip; chip counts follow the search', () => {
    const all = [mine, other, done, open];
    const m = purchaseQueueModel(all, 'all', { q: 'synthetic colleague', chip: null, sort: 'soonest' }, flags);
    expect(m.rows.map((r) => r.taskId)).toEqual(['o']);
    expect(m.chipCounts.goahead).toBe(1);
    expect(m.chipCounts.budget).toBe(0);
    // QF desk counts: Mine is open work plus a confirmed task a flag still marks (here: trip cancelled); a plain confirmed task is under All only.
    expect(purchaseQueueModel(all, 'mine', { q: '', chip: 'confirmed', sort: 'soonest' }, flags).rows.map((r) => r.taskId)).toEqual(['d']);
    expect(purchaseQueueModel(all, 'mine', { q: '', chip: 'confirmed', sort: 'soonest' }, { ...flags, d: flag({ goAheadState: 'approved' }) }).rows.map((r) => r.taskId)).toEqual([]);
    expect(purchaseQueueModel(all, 'all', { q: '', chip: 'confirmed', sort: 'soonest' }, flags).rows.map((r) => r.taskId)).toEqual(['d']);
    expect(purchaseQueueModel(all, 'not_taken', { q: '', chip: null, sort: 'soonest' }, flags).tabRows.map((r) => r.taskId)).toEqual(['n']);
  });

  it('one plain second fact; trip cancelled first', () => {
    expect(purchaseSecondFact(done, flags)).toBe('Trip cancelled');
    expect(purchaseSecondFact(mine, flags)).toBe('Waiting for Accounts');
    expect(purchaseSecondFact(mine, { m: flag({ goAheadState: 'approved' }) })).toBe('Package approved');
    expect(purchaseSecondFact(mine, { m: overBudget })).toBe('Price above budget · waiting for Manager');
    expect(purchaseSecondFact(mine, { m: overBudget }, false)).toBe('Price above budget · your approval');
    expect(purchaseSecondFact(open, {})).toBeNull();
  });

  it('row Next step: a button only when the viewer can act; "Take" takes the task in the row', () => {
    expect(purchaseRowNext(open, flags, true)).toEqual({ text: 'Take task', take: true, button: { label: 'Take task', href: '/app/purchase/n', primary: true } });
    expect(purchaseRowNext(open, flags, false)).toEqual({ text: 'Purchase takes this task' });
    expect(purchaseRowNext(other, flags, true)).toEqual({ text: 'Synthetic Colleague works on it' });
    // Rates and the final rate stay open while the package waits, so the row still offers Continue.
    expect(purchaseRowNext(mine, flags, true)).toEqual({ text: 'Wait for Accounts to approve the package, then send the booking request', button: { label: 'Continue', href: '/app/purchase/m?tab=work' } });
    expect(purchaseRowNext(mine, {}, true).button).toEqual({ label: 'Continue', href: '/app/purchase/m?tab=work' });
    // Package switch Off (the database still says not_requested): the old order stays, the booking request is not blocked.
    expect(purchaseRowNext(mine, { m: flag() }, true)).toEqual({ text: 'Continue on the Work tab', button: { label: 'Continue', href: '/app/purchase/m?tab=work' } });
    expect(purchaseRowNext(done, flags, true)).toEqual({ text: 'Nothing waiting' });
  });

  it('the list page: pill tabs without Payment requests, no description, Who column, one toolbar, no money words', () => {
    const html = render(PurchaseQueuePage, { queue: { tasks: [mine, other, done, open] }, canTakeTasks: true, show: 'all', flags, query: { q: 'Udaipur', chip: null, sort: 'deal' } });
    expect(html).not.toContain('/app/purchase/payments');
    expect(html).not.toContain('Payment requests');
    expect(html).not.toMatch(/from submitted bookings|Issue tickets outside the CRM|after Sales submits/);
    expect(html).toContain('>Who<');
    expect(html).not.toContain('>Taken by<');
    expect(html).toContain('placeholder="Deal, hotel, supplier, place"');
    expect(html).toContain('href="/app/purchase?show=mine&amp;q=Udaipur&amp;sort=deal"');
    expect(html).toContain('data-variant="pill"');
    expect(html).toContain('role="search"');
    for (const word of [/selling/i, /margin/i, /payment proof/i, /receipt/i]) expect(html).not.toMatch(word);
    const manager = render(PurchaseQueuePage, { queue: { tasks: [open] }, canTakeTasks: false });
    expect(manager).not.toContain('/app/purchase/payments');
    expect(manager).not.toContain('Open to take');
    expect(manager).not.toMatch(/>Take<span/);
  });

  it('PU2: the "Reconfirm before travel" chip counts confirmed rows whose check is due now', () => {
    expect(PURCHASE_QUEUE_CHIPS).toEqual(['goahead', 'budget', 'open', 'pretour', 'confirmed', 'cancelled']);
    const due = { d: flag({ goAheadState: 'approved', pretour: pretour() }) };
    expect(purchaseChipMatches('pretour', done, due)).toBe(true);
    for (const state of ['upcoming', 'done', 'missed'] as const) {
      expect(purchaseChipMatches('pretour', done, { d: flag({ pretour: pretour({ state }) }) }), state).toBe(false);
    }
    expect(purchaseChipMatches('pretour', done, flags)).toBe(false);
    expect(purchaseChipMatches('pretour', done, {})).toBe(false);
    const m = purchaseQueueModel([mine, other, done, open], 'all', { q: '', chip: 'pretour', sort: 'soonest' }, due);
    expect(m.rows.map((r) => r.taskId)).toEqual(['d']);
    expect(m.chipCounts.pretour).toBe(1);
    // A confirmed task of yours whose check is due stays under Mine; once done it leaves.
    expect(purchaseQueueModel([done], 'mine', { q: '', chip: null, sort: 'soonest' }, due).rows.map((r) => r.taskId)).toEqual(['d']);
    expect(purchaseQueueModel([done], 'mine', { q: '', chip: null, sort: 'soonest' }, { d: flag({ pretour: pretour({ state: 'done' }) }) }).rows).toEqual([]);
  });

  it('PU2: row Next step for a check before travel; the status cell stays "Confirmed"', () => {
    const due = { d: flag({ goAheadState: 'approved', pretour: pretour() }) };
    expect(purchaseRowNext(done, due, true)).toEqual({
      text: 'Reconfirm with the hotel by 20 Dec 2026',
      button: { label: 'Continue', href: '/app/purchase/d?tab=work#work-pretour' },
    });
    // Not the holder, or a viewer who cannot take tasks: words only.
    expect(purchaseRowNext({ ...done, assignedToYou: false, assigneeName: 'Synthetic Colleague' }, due, true)).toEqual({ text: 'Reconfirm with the hotel by 20 Dec 2026' });
    expect(purchaseRowNext(done, due, false)).toEqual({ text: 'Reconfirm with the hotel by 20 Dec 2026' });
    const car = transfer({ taskId: 'd', status: 'supplier_confirmed', assignedToYou: true, assigneeName: 'Synthetic Purchase' });
    expect(purchaseRowNext(car, { d: flag({ pretour: pretour({ kind: 'driver_details' }) }) }, true).text).toBe('Save the driver’s details by 20 Dec 2026');
    expect(purchaseRowNext(done, { d: flag({ pretour: pretour({ state: 'done', doneAt: '2026-12-18T05:30:00+00:00' }) }) }, true)).toEqual({ text: 'Reconfirmed on 18 Dec 2026' });
    expect(purchaseRowNext(car, { d: flag({ pretour: pretour({ kind: 'driver_details', state: 'done', doneAt: '2026-12-18T05:30:00+00:00' }) }) }, true)).toEqual({ text: 'Driver details saved' });
    // Upcoming and missed read as today.
    for (const state of ['upcoming', 'missed'] as const) {
      expect(purchaseRowNext(done, { d: flag({ pretour: pretour({ state }) }) }, true)).toEqual({ text: 'Nothing waiting' });
    }
    const html = render(PurchaseQueuePage, { queue: { tasks: [done] }, canTakeTasks: true, show: 'all', flags: due, query: { q: '', chip: null, sort: 'soonest' } });
    expect(html).toContain('Confirmed');
    expect(html).toContain('Reconfirm before travel');
    expect(html).toContain('href="/app/purchase/d?tab=work#work-pretour"');
  });

  it('a not-taken row shows "Take" only, without the words beside it (no take action here: a link to the task)', () => {
    const html = render(PurchaseQueuePage, { queue: { tasks: [open] }, canTakeTasks: true, show: 'not_taken' });
    expect(html).toMatch(/href="\/app\/purchase\/n"[^>]*>Take task<span class="sr-only"> Synthetic Lakeside Hotel, Udaipur<\/span>/);
    // The button already says "Take task": the words appear once in the row, never beside the button too.
    expect(html.split('Take task')).toHaveLength(2);
  });
});

describe('package approval words and the booking gate (declutter DC3, contract section 5)', () => {
  it('every state but not_needed and approved reads "Waiting for package approval"', () => {
    expect(GO_AHEAD_LABEL.pending).toBe('Waiting for Accounts');
    expect(GO_AHEAD_LABEL.approved).toBe('Package approved');
    for (const s of ['not_requested', 'pending', 'returned', 'stale'] as const) {
      expect(GO_AHEAD_LABEL[s]).toBe('Waiting for Accounts');
      expect(waitingForPackage(s)).toBe(true);
    }
    expect(waitingForPackage('approved')).toBe(false);
    expect(waitingForPackage('not_needed')).toBe(false);
  });
  it('the booking request waits only while the database says the package is pending (switch On); not_requested keeps the old order', () => {
    for (const s of ['pending', 'returned', 'stale'] as const) expect(bookingWaitsForPackage(s)).toBe(true);
    for (const s of ['not_requested', 'approved', 'not_needed'] as const) expect(bookingWaitsForPackage(s)).toBe(false);
    expect(bookingWaitsForPackage(null)).toBe(false);
  });
});

describe('old Payment requests page helpers (hidden area since DC3)', () => {
  const pay = (over: Partial<PurchasePaymentRequestView>): PurchasePaymentRequestView =>
    ({
      id: 'p1',
      refNo: 'SP-2026-000001',
      dealId: 'd1',
      dealReference: 'SYN-DEL-010',
      taskId: 't1',
      serviceTitle: 'Synthetic Lakeside Hotel, Udaipur',
      serviceType: 'hotel',
      supplierId: 's1',
      supplierName: 'Synthetic Stays',
      part: 'deposit',
      amountPaise: '3000000',
      dueDate: '2026-12-01',
      note: null,
      route: 'accounts',
      status: 'pending',
      costVersionNo: 1,
      proformaEvidenceId: 'e1',
      returnReason: null,
      requestedAt: '2026-11-01T05:00:00Z',
      requestedByName: null,
      decidedAt: null,
      decidedByName: null,
      paidOn: null,
      paymentMode: null,
      bankReference: null,
      verifiedAt: null,
      companyFundingAsked: false,
      onHold: false,
      holdReason: null,
      resubmittedAs: null,
      resubmitsRefNo: null,
      canCancel: true,
      canResubmit: false,
      rowVersion: 1,
      ...over,
    }) as PurchasePaymentRequestView;

  it('search and sort: due soonest (no date last) or newest request first', () => {
    const rows = [pay({ id: 'a', dueDate: null }), pay({ id: 'b', dueDate: '2026-11-20', supplierName: 'Example Desert Camp' }), pay({ id: 'c', requestedAt: '2026-11-05T05:00:00Z' })];
    expect(paymentsRows(rows, { q: '', sort: 'due' }).map((r) => r.id)).toEqual(['b', 'c', 'a']);
    expect(paymentsRows(rows, { q: '', sort: 'newest' }).map((r) => r.id)[0]).toBe('c');
    expect(paymentsRows(rows, { q: 'desert', sort: 'due' }).map((r) => r.id)).toEqual(['b']);
    expect(parsePaymentsQuery({ q: ' x ', sort: 'bogus' })).toEqual({ q: 'x', sort: 'due' });
  });

  it('the chips keep the old ?show= groups', () => {
    const rows = [pay({ id: 'a' }), pay({ id: 'b', status: 'approved' }), pay({ id: 'c', status: 'returned' }), pay({ id: 'd', status: 'verified' }), pay({ id: 'e', status: 'cancelled' })];
    expect(filterPayments(rows, 'open').map((r) => r.id)).toEqual(['a', 'b']);
    expect(filterPayments(rows, 'returned').map((r) => r.id)).toEqual(['c']);
    expect(filterPayments(rows, 'paid').map((r) => r.id)).toEqual(['d']);
    expect(filterPayments(rows, 'all')).toHaveLength(5);
  });

  it('next step names who acts; a returned request offers "Change and send again"', () => {
    expect(paymentNext(pay({ status: 'returned', canResubmit: true })).button.label).toBe('Fix and resend');
    expect(paymentNext(pay({ route: 'manager' })).text).toBe('The Manager approves or returns it.');
    expect(paymentNext(pay({})).text).toBe('Accounts approves or returns it.');
  });

  it('the page: Payment requests tab current, never a funding word; a failed read is an alert', () => {
    const html = render(PurchasePaymentsPage, { rows: [pay({})], show: 'open' });
    expect(html).toMatch(/aria-current="page"[^>]*href="\/app\/purchase\/payments"|href="\/app\/purchase\/payments"[^>]*aria-current="page"/);
    expect(html).not.toMatch(/funding/i);
    expect(render(PurchasePaymentsPage, { rows: [], show: 'open', failed: true })).toContain('role="alert"');
  });
});

describe('task record header and O6 "Next:" jump', () => {
  const view = (over: Partial<PurchaseTaskView> = {}): PurchaseTaskView => ({
    ...task({ status: 'in_progress', assignedToYou: true, assigneeName: 'Synthetic Purchase' }),
    roomType: null,
    mealPlan: null,
    inclusions: null,
    specialRequests: null,
    confirmedAt: '2026-10-02T07:05:00Z',
    confirmedByName: 'Synthetic Sales',
    versionNo: 1,
    canClaim: false,
    ...over,
  });
  const tabsOf = (current: TaskTab) => ({ tabs: taskTabsFor({ work: true, files: true, history: true }), current });

  it('ids agreed with helper F: purchase-next-<step>', () => {
    expect(PURCHASE_NEXT_STEPS.map(purchaseNextTargetId)).toEqual([
      'purchase-next-charges',
      'purchase-next-add-rate',
      'purchase-next-final-rate',
      'purchase-next-booking-request',
      'purchase-next-confirmation',
    ]);
  });

  it('every line purchaseNextText can return maps to a step, a wait, someone else, or nothing waiting', () => {
    // Read the frozen Work form's own lines so a new wording there fails here instead of losing its button silently.
    const src = readFileSync(join(process.cwd(), 'src/views/purchase/work-tab.tsx'), 'utf8');
    const body = src.slice(src.indexOf('export function purchaseNextText'), src.indexOf('\n}\n', src.indexOf('export function purchaseNextText')));
    const lines = [...body.matchAll(/'([^']+)'/g)].map((m) => m[1]!).filter((t) => /^[a-zA-Z]/.test(t) && t.includes(' '));
    expect(lines.length).toBeGreaterThan(8);
    for (const line of lines) {
      const ok = purchaseNextStep(line) !== null || line.startsWith('wait for') || isSomeoneElseNext(line) || line === 'Nothing waiting.' || line === 'take this task';
      expect(ok, line).toBe(true);
    }
    expect(purchaseNextStep('save the supplier’s confirmation')).toBe('confirmation');
    expect(purchaseNextStep('wait for Accounts to approve the package, then send the booking request')).toBeNull();
    expect(purchaseNextStep('wait for Accounts to approve the package, then save the supplier’s confirmation')).toBeNull();
    expect(purchaseNextStep('send the booking request again')).toBeNull();
  });

  it('on Work the button jumps; elsewhere it opens Work at the control; D6 default tab keeps the bare address', () => {
    const onWork = render(PurchaseTaskPage, { task: view(), tabs: tabsOf('work'), work: 'WORK', nextText: 'choose the final rate' });
    expect(onWork).toContain('href="#purchase-next-final-rate"');
    const onDetails = render(PurchaseTaskPage, { task: view(), tabs: tabsOf('details'), defaultTab: 'work', nextText: 'choose the final rate' });
    expect(onDetails).toContain('href="/app/purchase/f0000000-0000-4000-8000-000000000001#purchase-next-final-rate"');
    expect(onDetails).toContain('href="/app/purchase/f0000000-0000-4000-8000-000000000001?tab=details"');
    const waiting = render(PurchaseTaskPage, { task: view(), tabs: tabsOf('work'), work: 'WORK', nextText: 'wait for Manager to approve the final rate above budget' });
    expect(waiting).not.toContain('#purchase-next-');
  });

  it('a viewer without Work, or someone else working, gets no button; who acts is said in words', () => {
    const other = render(PurchaseTaskPage, { task: view({ assignedToYou: false, assigneeName: 'Synthetic Colleague' }), tabs: tabsOf('details'), managerReadOnly: true });
    expect(other).toContain('Synthetic Colleague works on this task.');
    expect(other).not.toContain('#purchase-next-');
    const sales = render(PurchaseTaskPage, { task: view(), tabs: { tabs: [], current: 'details' } });
    expect(sales).not.toContain('#purchase-next-');
    expect(sales).toContain('View only. Purchase in Delhi can change it.');
  });

  it('the header keeps Taken by and the Deal; no "About this task" fold (DC3)', () => {
    const html = render(PurchaseTaskPage, { task: view(), tabs: tabsOf('details') });
    expect(html).toContain('data-slot="record-header"');
    expect(html).toContain('Hotel task · SYN-DEL-010');
    expect(html).toMatch(/Taken by: <span[^>]*>You<\/span>/);
    expect(html).not.toContain('About this task');
    expect(html).not.toContain('Internal task');
  });

  it('the header shows the package badge for a hotel until the supplier confirms', () => {
    const waiting = render(PurchaseTaskPage, { task: view(), tabs: tabsOf('details'), goAheadState: 'pending' });
    expect(waiting).toContain('Waiting for Accounts');
    const approved = render(PurchaseTaskPage, { task: view(), tabs: tabsOf('details'), goAheadState: 'approved' });
    expect(approved).toContain('Package approved');
    const confirmed = render(PurchaseTaskPage, { task: view({ status: 'supplier_confirmed' }), tabs: tabsOf('details'), goAheadState: 'approved' });
    expect(confirmed).not.toContain('Package approved');
  });

  it('Details: What Sales booked, then Where this came from with Deal, Branch and Task created only', () => {
    const html = render(PurchaseTaskPage, { task: view(), tabs: tabsOf('details') });
    expect(html).toContain('Entered by Synthetic Sales in Book now.');
    expect(html).not.toContain('cost estimate');
    expect(html.indexOf('Sales booked for')).toBeLessThan(html.indexOf('Source'));
    expect(html).toContain('Task created');
    expect(html).not.toContain('Booking version');
  });
});
