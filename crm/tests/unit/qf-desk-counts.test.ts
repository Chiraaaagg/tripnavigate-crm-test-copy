import { describe, expect, it } from 'vitest';
import { menuCountReads, menuCountsFrom, purchaseWaitingFromMyWork, type MenuCountRoles } from '@/app/app/sections';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';
import type { SupplierMoneyHomeCounts } from '@/modules/supplier-money/contracts';
import { NOTICE_RESOLVED_REASONS } from '@/modules/notices/contracts';
import {
  defaultQueueShow,
  deskQueueHref,
  deskToolbarKeep,
  filterQueue,
  isMine,
  isMineOpen,
  parseQueueShow,
  queueShowHref,
  queueShowParam,
} from '@/views/department/queue-show';
import { flightRows, HOME_ROW_LABEL, homeRows, NO_HOME_ROLES, supplierMoneyRows, type HomeRoles } from '@/views/home-view';
import { withoutCoveredRows } from '@/views/home-rows';
import type { FlightHomeCounts } from '@/views/flight/types';

/*
 * Issues batch 1, QF "Desk counts" (plan.md Batch 1; verify-queues.md): on
 * Purchase, Flight and Visa the Home row count, the menu badge and the landing
 * tab agree. A desk person who holds open work lands on Mine, else on Not
 * taken; the branch Manager lands on All. Mine counts open work only. The badge
 * is not taken plus mine open on all three desks. Old `?show=` addresses keep
 * their meaning. Synthetic rows and counts only.
 */

type Task = { id: string; status: string; assigneeName: string | null; assignedToYou: boolean };
const task = (id: string, status: string, mine: boolean, other = false): Task => ({
  id,
  status,
  assigneeName: mine ? 'Me' : other ? 'A colleague' : null,
  assignedToYou: mine,
});

const TASKS: Task[] = [
  task('free', 'not_started', false),
  task('mine-open', 'in_progress', true),
  task('mine-done', 'supplier_confirmed', true),
  task('mine-visa-done', 'completed', true),
  task('colleague', 'in_progress', false, true),
];

describe('landing tab (defaultQueueShow, parseQueueShow)', () => {
  it('a taker with open work lands on Mine, a taker without on Not taken, the Manager on All', () => {
    expect(defaultQueueShow(true, true)).toBe('mine');
    expect(defaultQueueShow(true, false)).toBe('not_taken');
    expect(defaultQueueShow(true)).toBe('not_taken');
    expect(defaultQueueShow(false, true)).toBe('all');
    expect(defaultQueueShow(false, false)).toBe('all');
  });

  it('the bare address gives the landing tab; old ?show= addresses keep their meaning', () => {
    expect(parseQueueShow(undefined, true, true)).toBe('mine');
    expect(parseQueueShow(undefined, true, false)).toBe('not_taken');
    expect(parseQueueShow('not_taken', true, true)).toBe('not_taken');
    expect(parseQueueShow('all', true, true)).toBe('all');
    expect(parseQueueShow('mine', true, false)).toBe('mine');
    expect(parseQueueShow(['mine', 'all'], true, false)).toBe('mine');
    // Unknown values fall back to the landing tab; the Manager has no Mine tab.
    expect(parseQueueShow('everything', true, true)).toBe('mine');
    expect(parseQueueShow('mine', false, true)).toBe('all');
    expect(parseQueueShow(undefined, false)).toBe('all');
  });
});

describe('Mine is open work only', () => {
  it('isMineOpen leaves out finished tasks (supplier confirmed, completed) and colleagues\' tasks', () => {
    expect(TASKS.filter(isMineOpen).map((t) => t.id)).toEqual(['mine-open']);
    expect(filterQueue(TASKS, 'mine').map((t) => t.id)).toEqual(['mine-open']);
  });

  it('a finished task of yours that a queue flag still marks stays under Mine (review M3)', () => {
    const flagged = (t: Task) => t.id === 'mine-done';
    expect(TASKS.filter((t) => isMine(t, flagged)).map((t) => t.id)).toEqual(['mine-open', 'mine-done']);
    expect(filterQueue(TASKS, 'mine', flagged).map((t) => t.id)).toEqual(['mine-open', 'mine-done']);
    // A flag on a colleague's or a free task never puts it under Mine.
    expect(filterQueue(TASKS, 'mine', () => true).map((t) => t.id)).toEqual(['mine-open', 'mine-done', 'mine-visa-done']);
    expect(TASKS.filter((t) => isMine(t)).map((t) => t.id)).toEqual(['mine-open']);
  });

  it('Not taken and All are unchanged', () => {
    expect(filterQueue(TASKS, 'not_taken').map((t) => t.id)).toEqual(['free']);
    expect(filterQueue(TASKS, 'all')).toHaveLength(TASKS.length);
  });

  it('a desk page lands on Mine exactly when Mine has a row', () => {
    const holds = (rows: Task[]) => rows.some(isMineOpen);
    expect(parseQueueShow(undefined, true, holds(TASKS))).toBe('mine');
    expect(parseQueueShow(undefined, true, holds(TASKS.filter((t) => t.id !== 'mine-open')))).toBe('not_taken');
  });
});

describe('tab links name their tab for a taker', () => {
  it('a taker link always carries ?show= (the bare address now depends on the rows)', () => {
    expect(queueShowParam('not_taken', true)).toBe('not_taken');
    expect(queueShowParam('mine', true)).toBe('mine');
    expect(queueShowParam('all', true)).toBe('all');
    expect(queueShowHref('/app/flight', 'not_taken', true)).toBe('/app/flight?show=not_taken');
    expect(queueShowHref('/app/flight', 'mine', true)).toBe('/app/flight?show=mine');
    expect(deskQueueHref('/app/visa', true, { show: 'not_taken' })).toBe('/app/visa?show=not_taken');
    expect(deskToolbarKeep(true, { show: 'not_taken' })).toEqual({ show: 'not_taken' });
  });

  it('QU5: the Manager\'s tab links name their tab too (All included); the bare address still opens All', () => {
    expect(queueShowParam('all', false)).toBe('all');
    expect(queueShowHref('/app/purchase', 'all', false)).toBe('/app/purchase?show=all');
    expect(queueShowHref('/app/purchase', 'not_taken', false)).toBe('/app/purchase?show=not_taken');
    expect(deskToolbarKeep(false, { show: 'all' })).toEqual({ show: 'all' });
    expect(parseQueueShow(undefined, false)).toBe('all');
  });
});

describe('badge rule: the menu badge equals the Home desk row on all three desks', () => {
  const NONE: MenuCountRoles = { bookings: false, purchase: false, flight: false, visa: false, accounts: false, branchManager: false };
  const work = (extra: Partial<MyWorkCounts>): MyWorkCounts => ({
    waitingForMe: 0,
    returnedToMe: 0,
    missingDetails: 0,
    intakeNeeded: 0,
    receiptsToVerify: null,
    requestsToApprove: null,
    ...extra,
  });
  const money = (extra: Partial<SupplierMoneyHomeCounts>): SupplierMoneyHomeCounts =>
    ({ purchaseTasksNotTaken: null, purchaseWaitingForGoAhead: null, purchaseCostsWaitingForManager: null, managerApprovals: null, requestsToApprove: null, ...extra }) as SupplierMoneyHomeCounts;
  const homeRolesOf = (r: MenuCountRoles): HomeRoles => ({ ...NO_HOME_ROLES, ...r });

  /**
   * The Home row a desk badge must equal: the row that opens that desk's queue and counts only that desk (the
   * "across your roles" row also opens the first desk, but it sums several queues).
   */
  function homeDeskCount(href: string, w: MyWorkCounts, m: SupplierMoneyHomeCounts, flight: FlightHomeCounts | null, roles: MenuCountRoles) {
    const hr = homeRolesOf(roles);
    const rows = withoutCoveredRows([...homeRows(w, hr), ...supplierMoneyRows(m, hr), ...flightRows(flight, null, hr)]);
    const desk = (r: (typeof rows)[number]) =>
      (r.key === 'waitingForMe' && r.label !== HOME_ROW_LABEL.acrossRoles) || r.key === 'purchaseTasksNotTaken' || r.key === 'visaTasksWaiting';
    // QU5: a desk with split counts has two rows, New tasks and My tasks; together they are the desk count.
    const SPLIT = ['purchaseTasksNew', 'purchaseTasksMine', 'visaTasksNew', 'visaTasksMine', 'flightDealsNotTaken', 'flightDealsMine'];
    const split = rows.filter((r) => r.href.split('?')[0] === href && SPLIT.includes(r.key));
    if (split.length > 0) return split.reduce((a, r) => a + r.count, 0);
    const row = rows.find((r) => r.href.split('?')[0] === href && desk(r));
    return row?.count;
  }

  // Purchase person: 2 not taken + 1 own open task = waitingForMe 3; the "not taken" read says 2.
  const PURCHASE_WORK = work({ waitingForMe: 3 });
  const PURCHASE_MONEY = money({ purchaseTasksNotTaken: 2 });

  it('Purchase: not taken plus mine open (the "Purchase tasks to take or finish" row), not the not-taken count', () => {
    const roles = { ...NONE, purchase: true };
    const badge = menuCountsFrom({ myWork: PURCHASE_WORK, supplierMoney: PURCHASE_MONEY }, roles)['/app/purchase'];
    expect(badge).toBe(3);
    expect(badge).toBe(homeDeskCount('/app/purchase', PURCHASE_WORK, PURCHASE_MONEY, null, roles));
    expect(purchaseWaitingFromMyWork(PURCHASE_WORK, roles)).toBe(3);
  });

  it('Purchase with Sales: the drafts are taken out, as on Home', () => {
    const roles = { ...NONE, purchase: true, bookings: true };
    const w = work({ waitingForMe: 7, draftsToContinue: 4 });
    const badge = menuCountsFrom({ myWork: w, supplierMoney: PURCHASE_MONEY }, roles)['/app/purchase'];
    expect(badge).toBe(3);
    expect(badge).toBe(homeDeskCount('/app/purchase', w, PURCHASE_MONEY, null, roles));
  });

  it('Purchase with Visa or Accounts: waitingForMe mixes queues, so the badge is the "not taken yet" row', () => {
    for (const roles of [{ ...NONE, purchase: true, visa: true }, { ...NONE, purchase: true, accounts: true }]) {
      const w = work({ waitingForMe: 9, visaTasksWaiting: 2 });
      const badge = menuCountsFrom({ myWork: w, supplierMoney: PURCHASE_MONEY }, roles)['/app/purchase'];
      expect(badge).toBe(2);
      expect(badge).toBe(homeDeskCount('/app/purchase', w, PURCHASE_MONEY, null, roles));
      expect(purchaseWaitingFromMyWork(w, roles)).toBeNull();
    }
  });

  it('Purchase: a failed my-work read is "count not known"; without that read the old count stays', () => {
    const roles = { ...NONE, purchase: true };
    expect(menuCountsFrom({ myWork: 'failed', supplierMoney: PURCHASE_MONEY }, roles)['/app/purchase']).toBe('unknown');
    expect(menuCountsFrom({ supplierMoney: PURCHASE_MONEY }, roles)['/app/purchase']).toBe(2);
    expect(menuCountReads(roles).myWork).toBe(true);
  });

  it('Flight: not taken plus mine open, the same as the Home Flight row', () => {
    const roles = { ...NONE, flight: true };
    const flight: FlightHomeCounts = {
      flightDealsNotTaken: 0,
      flightDealsMine: 1,
      flightBookingChanged: null,
      flightChangesDecided: null,
      flightReadyToFinish: null,
      salesFlightChangesToDecide: null,
      salesTravellersToName: null,
    };
    const badge = menuCountsFrom({ flight }, roles)['/app/flight'];
    expect(badge).toBe(1);
    expect(badge).toBe(homeDeskCount('/app/flight', work({}), money({}), flight, roles));
  });

  it('Visa: visaTasksWaiting (not taken plus own in progress), the same as the Home Visa row', () => {
    const roles = { ...NONE, visa: true };
    const w = work({ waitingForMe: 2, visaTasksWaiting: 2 });
    const badge = menuCountsFrom({ myWork: w }, roles)['/app/visa'];
    expect(badge).toBe(2);
    expect(badge).toBe(homeDeskCount('/app/visa', w, money({}), null, roles));
  });

  it('QU5: with the split counts the Purchase badge is New tasks plus My tasks, whatever other roles share waitingForMe', () => {
    for (const roles of [{ ...NONE, purchase: true }, { ...NONE, purchase: true, visa: true }, { ...NONE, purchase: true, accounts: true, bookings: true }]) {
      const w = work({ waitingForMe: 12, draftsToContinue: 1, visaTasksWaiting: 2, purchaseTasksNew: 2, purchaseTasksMine: 1 });
      const badge = menuCountsFrom({ myWork: w, supplierMoney: PURCHASE_MONEY }, roles)['/app/purchase'];
      expect(badge).toBe(3);
      expect(badge).toBe(homeDeskCount('/app/purchase', w, PURCHASE_MONEY, null, roles));
    }
  });

  it('Home\'s "not taken yet" Purchase row opens the Not taken tab by name', () => {
    const rows = supplierMoneyRows(PURCHASE_MONEY, homeRolesOf({ ...NONE, purchase: true }));
    expect(rows.find((r) => r.key === 'purchaseTasksNotTaken')?.href).toBe('/app/purchase?show=not_taken');
  });
});

describe('dead notices: the resolved reason of a closed area parses', () => {
  it('area_closed is a known resolved reason', () => {
    expect(NOTICE_RESOLVED_REASONS).toContain('area_closed');
  });
});
