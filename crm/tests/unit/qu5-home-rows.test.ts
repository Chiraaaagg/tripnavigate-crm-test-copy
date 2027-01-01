import { Bell } from 'lucide-react';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { menuCountsFrom, type MenuCountRoles } from '@/app/app/sections';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';
import type { SupplierMoneyHomeCounts } from '@/modules/supplier-money/contracts';
import {
  flightRows,
  HOME_ROW_LABEL,
  homeRowButtonText,
  homeRows,
  homeRowsFor,
  homeSummaryText,
  HomeView,
  NO_HOME_ROLES,
  noticesRow,
  purchaseChangeRows,
  supplierMoneyRows,
  visaRows,
  type HomeRoles,
  type HomeRow,
} from '@/views/home-view';
import { inHomeOrder, withoutCoveredRows } from '@/views/home-rows';
import type { FlightHomeCounts } from '@/views/flight/types';

/*
 * Issues batch 5, QU5 "Queues" (contract-batch5-queues.md section 4.2): the
 * Home row table. The desk rows split into "New … tasks" and "My … tasks",
 * each opening its tab; the two Purchase money rows say "Your" and open My
 * tasks on their chip; the Flight row "Booking changed, review" has no dash;
 * the Notices row is last, never the primary button and not counted in the
 * header line; an older database (no split keys) shows today's rows; nothing
 * is counted twice. Synthetic counts only.
 */

const ZERO: MyWorkCounts = { waitingForMe: 0, returnedToMe: 0, missingDetails: 0, intakeNeeded: 0, receiptsToVerify: null, requestsToApprove: null };
const MONEY_NONE = { purchaseTasksNotTaken: null, purchaseWaitingForGoAhead: null, purchaseCostsWaitingForManager: null, managerApprovals: null, requestsToApprove: null } as unknown as SupplierMoneyHomeCounts;
const money = (over: Partial<SupplierMoneyHomeCounts>) => ({ ...MONEY_NONE, ...over }) as SupplierMoneyHomeCounts;
const FLIGHT_NONE: FlightHomeCounts = {
  flightDealsNotTaken: null,
  flightDealsMine: null,
  flightBookingChanged: null,
  flightChangesDecided: null,
  flightReadyToFinish: null,
  salesFlightChangesToDecide: null,
  salesTravellersToName: null,
};
const roles = (over: Partial<HomeRoles>): HomeRoles => ({ ...NO_HOME_ROLES, ...over });
const shape = (rows: HomeRow[]) => rows.map((r) => [r.key, r.label, r.count, r.href, homeRowButtonText(r)]);

describe('Purchase: two desk rows from the split counts', () => {
  const purchase = roles({ purchase: true });
  const work = { ...ZERO, waitingForMe: 5, purchaseTasksNew: 2, purchaseTasksMine: 3 };

  it('New Purchase tasks and My Purchase tasks, each opening its tab, replace "Purchase tasks to take or finish"', () => {
    expect(shape(homeRows(work, purchase))).toEqual([
      ['purchaseTasksNew', 'New Purchase tasks', 2, '/app/purchase?show=not_taken', 'Open 2 tasks'],
      ['purchaseTasksMine', 'My Purchase tasks', 3, '/app/purchase?show=mine', 'Open 3 tasks'],
    ]);
  });

  it('the money rows say "Your" and open My tasks on their chip; "not taken yet" is not shown twice', () => {
    const rows = homeRowsFor([
      ...homeRows(work, purchase),
      ...supplierMoneyRows(money({ purchaseTasksNotTaken: 2, purchaseWaitingForGoAhead: 1, purchaseCostsWaitingForManager: 1 }), purchase),
    ]);
    expect(shape(rows)).toEqual([
      ['purchaseTasksNew', 'New Purchase tasks', 2, '/app/purchase?show=not_taken', 'Open 2 tasks'],
      ['purchaseTasksMine', 'My Purchase tasks', 3, '/app/purchase?show=mine', 'Open 3 tasks'],
      ['purchaseWaitingForGoAhead', 'Your hotel tasks waiting for package approval', 1, '/app/purchase?show=mine&chip=goahead', 'Open 1 task'],
      ['purchaseCostsWaitingForManager', 'Your costs waiting for the Manager', 1, '/app/purchase?show=mine&chip=budget', 'Open 1 task'],
    ]);
  });

  it('desk order: New, Mine, checks before travel, payments returned, go-ahead, costs, bookings changed', () => {
    const rows = homeRowsFor([
      ...supplierMoneyRows(money({ purchaseWaitingForGoAhead: 1, purchaseCostsWaitingForManager: 1 }), purchase),
      ...purchaseChangeRows({ purchaseBookingChanged: 1, purchaseBookingChangedTaskId: null, purchasePretourDue: 1, purchasePretourTaskId: null }, purchase),
      ...homeRows(work, purchase),
    ]);
    expect(rows.map((r) => r.key)).toEqual([
      'purchaseTasksNew',
      'purchaseTasksMine',
      'purchasePretourDue',
      'purchaseWaitingForGoAhead',
      'purchaseCostsWaitingForManager',
      'purchaseBookingChanged',
    ]);
  });

  it('with another role in waitingForMe, Purchase leaves the combined row (no double counting)', () => {
    const w = { ...work, waitingForMe: 9 }; // 5 Purchase + 4 Accounts reviews
    const rows = homeRows(w, roles({ purchase: true, accounts: true }));
    expect(rows.find((r) => r.key === 'waitingForMe')).toMatchObject({ label: 'Packages to approve', count: 4, href: '/app/accounts' });
    const total = rows.filter((r) => ['waitingForMe', 'purchaseTasksNew', 'purchaseTasksMine'].includes(r.key)).reduce((a, r) => a + r.count, 0);
    expect(total).toBe(9);
  });

  it('the menu badge equals New plus Mine', () => {
    const NONE: MenuCountRoles = { bookings: false, purchase: true, flight: false, visa: false, accounts: false, branchManager: false };
    expect(menuCountsFrom({ myWork: work, supplierMoney: money({ purchaseTasksNotTaken: 2 }) }, NONE)['/app/purchase']).toBe(5);
  });
});

describe('Flight and Visa: two desk rows', () => {
  it('Flight: New Flight tasks and My Flight tasks; "Booking changed, review" without a dash', () => {
    const rows = flightRows({ ...FLIGHT_NONE, flightDealsNotTaken: 1, flightDealsMine: 2, flightBookingChanged: 1 }, null, roles({ flight: true }));
    expect(shape(rows)).toEqual([
      ['flightDealsNotTaken', 'New Flight tasks', 1, '/app/flight?show=not_taken', 'Open 1 task'],
      ['flightDealsMine', 'My Flight tasks', 2, '/app/flight?show=mine', 'Open 2 tasks'],
      ['flightBookingChanged', 'Booking changed, review', 1, '/app/flight?show=mine&only=booking_changed', expect.any(String)],
    ]);
  });

  it('Visa: New and My Visa and passport tasks replace the one Visa row', () => {
    const rows = homeRows({ ...ZERO, waitingForMe: 3, visaTasksWaiting: 3, visaTasksNew: 1, visaTasksMine: 2 }, roles({ visa: true }));
    expect(shape(rows)).toEqual([
      ['visaTasksNew', 'New Visa and passport tasks', 1, '/app/visa?show=not_taken', 'Open 1 task'],
      ['visaTasksMine', 'My Visa and passport tasks', 2, '/app/visa?show=mine', 'Open 2 tasks'],
    ]);
  });

  it('Visa desk rows come first in the Visa group', () => {
    const visa = roles({ visa: true });
    const rows = homeRowsFor([
      ...visaRows({ visaApplicantsWaitingResult: 1, visaHandoverPending: 1, visaTravellerChanged: 1, salesVisaResultsToSee: null } as unknown as Parameters<typeof visaRows>[0], visa),
      ...homeRows({ ...ZERO, waitingForMe: 2, visaTasksWaiting: 2, visaTasksNew: 1, visaTasksMine: 1 }, visa),
    ]);
    expect(rows.map((r) => r.key).slice(0, 2)).toEqual(['visaTasksNew', 'visaTasksMine']);
  });
});

describe('an older database (split keys absent) shows today\'s rows', () => {
  it('Purchase: "Purchase tasks to take or finish"; Visa: the one Visa row', () => {
    expect(shape(homeRows({ ...ZERO, waitingForMe: 4 }, roles({ purchase: true })))).toEqual([
      ['waitingForMe', HOME_ROW_LABEL.purchaseQueue, 4, '/app/purchase', 'Open 4 tasks'],
    ]);
    expect(homeRows({ ...ZERO, waitingForMe: 2, visaTasksWaiting: 2 }, roles({ visa: true })).map((r) => [r.key, r.label])).toEqual([
      ['visaTasksWaiting', HOME_ROW_LABEL.visaQueue],
    ]);
  });

  it('one half null is the same as absent (never shown as zero)', () => {
    const rows = homeRows({ ...ZERO, waitingForMe: 4, purchaseTasksNew: 2, purchaseTasksMine: null }, roles({ purchase: true }));
    expect(rows.map((r) => r.key)).toEqual(['waitingForMe']);
  });

  it('without the Purchase role the split keys never make a row', () => {
    expect(homeRows({ ...ZERO, purchaseTasksNew: 2, purchaseTasksMine: 1 }, roles({ bookings: true })).map((r) => r.key)).not.toContain('purchaseTasksNew');
  });

  it('"not taken yet" still shows on an older database when no Purchase queue row covers it', () => {
    const rows = withoutCoveredRows(supplierMoneyRows(money({ purchaseTasksNotTaken: 2 }), roles({ purchase: true })));
    expect(rows.map((r) => r.key)).toEqual(['purchaseTasksNotTaken']);
  });
});

describe('the Notices row', () => {
  it('opens /app/notices, button "Open N notices"; null or absent count hides it', () => {
    expect(shape(noticesRow(3, Bell))).toEqual([['noticesUnread', 'Notices', 3, '/app/notices', 'Open 3 notices']]);
    expect(homeRowButtonText(noticesRow(1, Bell)[0]!)).toBe('Open 1 notice');
    expect(noticesRow(null, Bell)).toEqual([]);
    expect(noticesRow(undefined, Bell)).toEqual([]);
    expect(noticesRow(0, Bell)).toHaveLength(1);
  });

  it('always last, whatever order the reads come in', () => {
    const rows = inHomeOrder([...noticesRow(2, Bell), ...homeRows({ ...ZERO, waitingForMe: 1, purchaseTasksNew: 1, purchaseTasksMine: 0 }, roles({ purchase: true }))]);
    expect(rows.at(-1)!.key).toBe('noticesUnread');
  });

  it('not counted in the header line', () => {
    expect(homeSummaryText([{ key: 'noticesUnread', count: 4 }])).toBe('Nothing needs you right now.');
    expect(homeSummaryText([{ key: 'purchaseTasksNew', count: 1 }, { key: 'noticesUnread', count: 4 }])).toBe('1 list has work waiting for you.');
  });

  describe('HomeView', () => {
    const render = (props: Partial<Parameters<typeof HomeView>[0]>) => renderToStaticMarkup(createElement(HomeView, { displayName: 'Synthetic Purchase', ...props }));

    it('never the primary button: with work waiting the first work row is primary; Notices is last', () => {
      const html = render({ roles: roles({ purchase: true }), myWork: { ...ZERO, waitingForMe: 2, purchaseTasksNew: 2, purchaseTasksMine: 0 }, noticesUnread: 5 });
      expect(html.match(/data-slot="home-primary"/g)).toHaveLength(1);
      const primary = /<a [^>]*data-slot="home-primary"[^>]*>[^]*?<\/a>/.exec(html)?.[0] ?? '';
      expect(primary).toContain('href="/app/purchase?show=not_taken"');
      expect(html.lastIndexOf('New Purchase tasks')).toBeLessThan(html.indexOf('/app/notices'));
      expect(html).toContain('1 list has work waiting for you.');
    });

    it('with only notices waiting the page keeps its fallback primary and says nothing needs you', () => {
      const html = render({ roles: roles({ purchase: true }), myWork: { ...ZERO, purchaseTasksNew: 0, purchaseTasksMine: 0 }, noticesUnread: 2 });
      expect(html).toContain('Nothing needs you right now.');
      expect(html.match(/data-slot="home-primary"/g)).toHaveLength(1);
      const primary = /<a [^>]*data-slot="home-primary"[^>]*>/.exec(html)?.[0] ?? '';
      expect(primary).not.toContain('/app/notices');
      expect(html).toContain('href="/app/notices"');
    });

    it('a null count shows no Notices row', () => {
      const html = render({ roles: roles({ purchase: true }), myWork: { ...ZERO, waitingForMe: 1, purchaseTasksNew: 1, purchaseTasksMine: 0 }, noticesUnread: null });
      expect(html).not.toContain('/app/notices');
    });
  });
});

describe('labels carry no dash', () => {
  it('every Home label', () => {
    for (const label of Object.values(HOME_ROW_LABEL)) expect(label).not.toContain('—');
  });
});
