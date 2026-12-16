import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DealPretourRow, PretourDetail, PretourSummary, PurchaseQueueFlags } from '@/modules/procurement/contracts';
import { DealPretourLine } from '@/views/deal-workspace/pretour-line';
import { PretourCard } from '@/views/purchase/pretour-card';
import {
  PRETOUR_UNKNOWN_PERSON,
  pretourCardModel,
  pretourChipMatches,
  pretourDate,
  pretourDealLineText,
  pretourDueLabel,
  pretourRowText,
} from '@/views/purchase/pretour-vm';

/**
 * Issues batch 2 (PU2), item 21: the wording of the pre-tour check in the
 * Purchase list, on the Work tab card and on the Deal page (contract sections
 * 5.4 and 5.5), per kind and state; the chip rule; who gets the form. Pure
 * functions and static renders only. Synthetic values.
 */

const TASK = 'f0000000-0000-4000-8000-000000000001';
const ITEM = 'e0000000-0000-4000-8000-000000000001';

function summary(over: Partial<PretourSummary> = {}): PretourSummary {
  return { kind: 'hotel_reconfirm', startOn: '2026-12-20', dueOn: '2026-12-17', state: 'due', doneAt: null, doneByName: null, rowVersion: 0, canDo: true, ...over };
}

function detail(over: Partial<PretourDetail> = {}): PretourDetail {
  return { ...summary(), confirmedWith: null, note: null, driverName: null, driverMobile: null, vehicleNumber: null, savedForOtherDate: false, ...over };
}

const flags = (pretour: PretourSummary | null): PurchaseQueueFlags => ({ goAheadState: 'approved', tripCancelled: false, pretour });

const DONE_AT = '2026-12-18T05:30:00+00:00';

describe('list row and chip', () => {
  it('the chip matches only a check that is due now', () => {
    expect(pretourChipMatches(flags(summary({ state: 'due' })))).toBe(true);
    for (const state of ['upcoming', 'done', 'missed'] as const) expect(pretourChipMatches(flags(summary({ state }))), state).toBe(false);
    expect(pretourChipMatches(flags(null))).toBe(false);
    expect(pretourChipMatches(undefined)).toBe(false);
  });

  it('row words per kind and state; upcoming and missed read as today (null)', () => {
    expect(pretourRowText(summary())).toBe('Reconfirm with the hotel by 20 Dec 2026');
    expect(pretourRowText(summary({ kind: 'driver_details' }))).toBe('Save the driver’s details by 20 Dec 2026');
    expect(pretourRowText(summary({ state: 'done', doneAt: DONE_AT }))).toBe('Reconfirmed on 18 Dec 2026');
    expect(pretourRowText(summary({ kind: 'driver_details', state: 'done', doneAt: DONE_AT }))).toBe('Driver details saved');
    for (const state of ['upcoming', 'missed'] as const) {
      expect(pretourRowText(summary({ state }))).toBeNull();
      expect(pretourRowText(summary({ kind: 'driver_details', state }))).toBeNull();
    }
    expect(pretourRowText(null)).toBeNull();
  });

  it('a done time is shown on its India day', () => {
    expect(pretourDate('2026-12-17T20:00:00Z')).toBe('18 Dec 2026');
    expect(pretourDate('2026-12-17')).toBe('17 Dec 2026');
  });
});

describe('card badge: icon and words from the shared table, never colour alone', () => {
  it('hotel', () => {
    expect(pretourDueLabel(summary({ state: 'upcoming' }))).toEqual({ kind: 'due', label: 'Due from 17 Dec 2026' });
    expect(pretourDueLabel(summary({ state: 'due' }))).toEqual({ kind: 'due_today', label: 'Due now, check-in 20 Dec 2026' });
    expect(pretourDueLabel(summary({ state: 'done', doneAt: DONE_AT, doneByName: 'Synthetic Purchase' })))
      .toEqual({ kind: 'done', label: 'Reconfirmed on 18 Dec 2026 by Synthetic Purchase' });
    expect(pretourDueLabel(summary({ state: 'missed' }))).toEqual({ kind: 'overdue', label: 'Not reconfirmed before check-in' });
    expect(pretourDueLabel(summary({ state: 'done', doneAt: DONE_AT })).label).toBe(`Reconfirmed on 18 Dec 2026 by ${PRETOUR_UNKNOWN_PERSON}`);
  });

  it('transfer', () => {
    const t = (over: Partial<PretourSummary>) => pretourDueLabel(summary({ kind: 'driver_details', ...over }));
    expect(t({ state: 'upcoming' })).toEqual({ kind: 'due', label: 'Due from 17 Dec 2026' });
    expect(t({ state: 'due' })).toEqual({ kind: 'due_today', label: 'Due now, transfer on 20 Dec 2026' });
    expect(t({ state: 'done', doneAt: DONE_AT, doneByName: 'Synthetic Purchase' })).toEqual({ kind: 'done', label: 'Saved on 18 Dec 2026 by Synthetic Purchase' });
    expect(t({ state: 'missed' })).toEqual({ kind: 'overdue', label: 'Not saved before the transfer' });
  });
});

describe('card model: who gets the form', () => {
  it('hotel: the form only while due or missed and the viewer may act; upcoming says when; done says with whom', () => {
    expect(pretourCardModel(detail({ state: 'due' }))).toMatchObject({ showForm: true, upcomingLine: null, submitLabel: 'Mark as reconfirmed',
      title: 'Reconfirm before travel', description: 'Call or write to the hotel 3 days before check-in and confirm the booking still stands.' });
    expect(pretourCardModel(detail({ state: 'missed' })).showForm).toBe(true);
    expect(pretourCardModel(detail({ state: 'upcoming', canDo: false }))).toMatchObject({ showForm: false, upcomingLine: 'You can tick this from 17 Dec 2026.' });
    expect(pretourCardModel(detail({ state: 'due', canDo: false })).showForm).toBe(false);
    expect(pretourCardModel(detail({ state: 'done', canDo: false, confirmedWith: 'Synthetic Desk Clerk', note: 'Early check-in agreed.', doneAt: DONE_AT })))
      .toMatchObject({ showForm: false, doneLines: ['Confirmed with Synthetic Desk Clerk', 'Early check-in agreed.'] });
  });

  it('transfer: the form in any state for the holder; "Save changes" once saved; the earlier-date notice; read-only viewers see the details', () => {
    const t = (over: Partial<PretourDetail>) => pretourCardModel(detail({ kind: 'driver_details', ...over }));
    expect(t({ state: 'upcoming' })).toMatchObject({ showForm: true, submitLabel: 'Save driver details', otherDateNotice: null, driverLines: [] });
    expect(t({ state: 'done', rowVersion: 2, driverName: 'Synthetic Driver' }).submitLabel).toBe('Save changes');
    expect(t({ state: 'due', rowVersion: 1, savedForOtherDate: true, driverName: 'Synthetic Driver' }).otherDateNotice)
      .toBe('These details were saved for an earlier date. Check they still apply and save again.');
    expect(t({ state: 'done', canDo: false, driverName: 'Synthetic Driver', driverMobile: '9876500011', vehicleNumber: 'RJ19 CA 1234' }))
      .toMatchObject({ showForm: false, driverLines: ['Driver’s name: Synthetic Driver', 'Driver’s mobile: 9876500011', 'Vehicle number: RJ19 CA 1234'] });
  });

  it('a branch Manager acting for a holder who left is told why', () => {
    expect(pretourCardModel(detail(), false).managerLine).toBe('The person who held this task is no longer active, so you can complete this check.');
    expect(pretourCardModel(detail(), true).managerLine).toBeNull();
    expect(pretourCardModel(detail({ canDo: false }), false).managerLine).toBeNull();
  });
});

describe('Deal page line (section 5.5)', () => {
  const row = (over: Partial<DealPretourRow>): DealPretourRow => {
    const { canDo: _canDo, ...rest } = detail();
    return { ...rest, taskId: TASK, serviceItemId: ITEM, ...over };
  };

  it('hotel', () => {
    expect(pretourDealLineText(row({ state: 'done', doneAt: DONE_AT }))).toBe('Reconfirmed with the hotel on 18 Dec 2026');
    expect(pretourDealLineText(row({ state: 'upcoming' }))).toBe('Hotel reconfirmation due 17 Dec 2026');
    expect(pretourDealLineText(row({ state: 'due' }))).toBe('Hotel reconfirmation due 17 Dec 2026');
    expect(pretourDealLineText(row({ state: 'missed' }))).toBe('Not reconfirmed before check-in');
  });

  it('transfer: the driver only once saved for the current date', () => {
    const driver = { kind: 'driver_details' as const, driverName: 'Synthetic Driver', driverMobile: '9876500011', vehicleNumber: 'RJ19 CA 1234' };
    expect(pretourDealLineText(row({ ...driver, state: 'done', doneAt: DONE_AT }))).toBe('Driver: Synthetic Driver, 9876500011, RJ19 CA 1234');
    expect(pretourDealLineText(row({ ...driver, state: 'due', savedForOtherDate: true }))).toBe('Driver details due 17 Dec 2026');
    expect(pretourDealLineText(row({ kind: 'driver_details', state: 'missed' }))).toBe('Driver details not saved before the transfer');
  });

  it('renders one read-only line, no button', () => {
    const html = renderToStaticMarkup(createElement(DealPretourLine, { row: row({ state: 'missed' }) }));
    expect(html).toContain('Not reconfirmed before check-in');
    expect(html).not.toContain('<button');
    expect(html).toContain('aria-hidden="true"');
  });
});

describe('card render', () => {
  const stub = async () => ({ ok: true as const, message: 'ok' });
  const actions = { reconfirm: stub, saveDriver: stub };
  const render = (check: PretourDetail, withActions = true, viewerIsHolder = true) =>
    renderToStaticMarkup(createElement(PretourCard, { taskId: TASK, check, actions: withActions ? actions : null, viewerIsHolder }));

  it('hotel due: anchor id, title, badge words, labelled fields, the button; no driver field', () => {
    const html = render(detail());
    expect(html).toContain('id="work-pretour"');
    expect(html).toContain('Reconfirm before travel');
    expect(html).toContain('Due now, check-in 20 Dec 2026');
    expect(html).toContain('Who confirmed at the hotel');
    expect(html).toContain('Name of the person you spoke to.');
    expect(html).toContain('For example: early check-in agreed.');
    expect(html).toContain('Mark as reconfirmed');
    expect(html).not.toContain('Driver’s');
    expect(html).not.toContain('—');
  });

  it('read-only viewers get the same card without a form', () => {
    for (const html of [render(detail({ canDo: false })), render(detail(), false)]) {
      expect(html).toContain('Reconfirm before travel');
      expect(html).not.toContain('<form');
      expect(html).not.toContain('<input');
    }
  });

  it('transfer saved for an earlier date: the notice, the saved details in the fields, "Save changes", a phone field', () => {
    const html = render(detail({ kind: 'driver_details', rowVersion: 1, savedForOtherDate: true, driverName: 'Synthetic Driver', driverMobile: '9876500011',
      vehicleNumber: 'RJ19 CA 1234' }));
    expect(html).toContain('These details were saved for an earlier date. Check they still apply and save again.');
    expect(html).toContain('value="Synthetic Driver"');
    expect(html).toContain('type="tel"');
    expect(html).toContain('Save changes');
    expect(html).toMatch(/name="rowVersion" value="1"/);
  });

  it('a Manager acting for a holder who left sees the reason above the form', () => {
    expect(render(detail(), true, false)).toContain('The person who held this task is no longer active, so you can complete this check.');
  });
});
