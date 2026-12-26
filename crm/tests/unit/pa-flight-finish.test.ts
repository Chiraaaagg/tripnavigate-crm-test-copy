import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { money, T1, workspace } from '@/app/preview/[state]/flight-fixtures';
import type { PaymentsMadeForTask } from '@/modules/payments-made/contracts';
import { PaymentsMadeCard, type PaymentsMadeActions } from '@/views/department/payments-made';
import type { FlightWorkActions } from '@/views/flight/actions';
import { FARE_PAYMENT_WHY, FINISH_TEXT, FinishCard } from '@/views/flight/finish';
import { FARE_BREAKUP_TITLE } from '@/views/flight/money';
import { FARE_FOLD_ID, FARE_FOLD_TITLE, fareFoldOpen, FlightWorkTab, PAYMENTS_MADE_ID } from '@/views/flight/work-tab';

/*
 * Payment approval batch, item 24 (owner, 16 December 2026; contract batch 3
 * section 8.5): on the Flight Work tab the fare payment is recorded inside
 * "Finish this flight" (column "Fare payment" beside "Ticket details"), and
 * "Cost and payment" becomes "Fare breakup and supplier invoices", always
 * folded to one line unless something there needs a look. No database,
 * action or data change. Synthetic values only.
 */

const noop = async () => ({ ok: true, message: 'ok' });
// Every action the Work tab may pass on: a callable stand-in whose every property is the same stand-in.
const deep: unknown = new Proxy(noop, { get: (_t, key) => (typeof key === 'symbol' || key === 'then' ? undefined : deep) });
const actions = deep as FlightWorkActions;
const pmActions = deep as PaymentsMadeActions;

const PM: PaymentsMadeForTask = { agreedPaise: '4200000', paidPaise: '0', remainingPaise: '4200000', canRecord: true, switchOn: true, taskClosed: false, payments: [] };

const html = (node: ReactNode) => renderToStaticMarkup(node as never);

describe('fareFoldOpen: the folded fare breakup opens by itself only when it needs a look', () => {
  it('opens when the money read failed', () => {
    expect(fareFoldOpen('error')).toBe(true);
  });

  it('opens when the supplier cost is above budget', () => {
    expect(fareFoldOpen(money({ overBudget: true }))).toBe(true);
  });

  it('opens when a ticket batch is cancelled', () => {
    const m = money();
    const cancelled = money({ batches: [{ ...m.batches[0]!, cancellation: { state: 'open' } } as never] });
    expect(fareFoldOpen(cancelled)).toBe(true);
  });

  it('stays folded otherwise, and when the viewer cannot read the money', () => {
    expect(fareFoldOpen(money())).toBe(false);
    expect(fareFoldOpen(money({ batches: [] }))).toBe(false);
    expect(fareFoldOpen(null)).toBe(false);
  });

  it('the fold line and the card title are the new words', () => {
    expect(FARE_FOLD_TITLE).toBe('Fare breakup and supplier invoices');
    expect(FARE_BREAKUP_TITLE).toBe('Fare breakup and supplier invoices');
    expect(FARE_FOLD_ID).toBe('step-payment');
  });
});

describe('PaymentsMadeCard embedded', () => {
  it('draws a section with an h3 heading and no card frame; the anchor id stays', () => {
    const out = html(createElement(PaymentsMadeCard, { id: PAYMENTS_MADE_ID, embedded: true, title: FINISH_TEXT.farePayment, taskId: T1, data: PM, context: 'Flights · SYN-JOD-901', payees: [], actions: pmActions, viewerHolds: true }));
    expect(out).toMatch(/^<section id="payments" aria-labelledby="payments-title"/);
    expect(out).toContain('<h3 id="payments-title" class="m-0 text-base font-semibold text-ink">Fare payment</h3>');
    expect(out).not.toContain('role="region"');
    expect(out).toContain('Record a payment made');
  });

  it('a failed read still names the section and says so', () => {
    const out = html(createElement(PaymentsMadeCard, { id: PAYMENTS_MADE_ID, embedded: true, title: FINISH_TEXT.farePayment, taskId: T1, data: null, context: 'x', payees: [], actions: pmActions, viewerHolds: true }));
    expect(out).toMatch(/^<section id="payments"/);
    expect(out).toContain('Payments made could not be loaded.');
  });

  it('not embedded: unchanged card with the Payments made title', () => {
    const out = html(createElement(PaymentsMadeCard, { taskId: T1, data: PM, context: 'x', payees: [], actions: pmActions, viewerHolds: true }));
    expect(out).toContain('role="region"');
    expect(out).toContain('>Payments made</h2>');
  });
});

describe('FinishCard with the fare payment column', () => {
  it('two columns from lg: Ticket details, then Fare payment; Mark flight done below both', () => {
    const payment = createElement('section', { id: PAYMENTS_MADE_ID }, createElement('h3', null, FINISH_TEXT.farePayment));
    const out = html(createElement(FinishCard, { ws: workspace(), actions, paymentTarget: PAYMENTS_MADE_ID, payment }));
    expect(out).toContain('lg:grid-cols-2');
    const tickets = out.indexOf('>Ticket details</h3>');
    const fare = out.indexOf('>Fare payment</h3>');
    const done = out.indexOf('Mark flight done');
    expect(tickets).toBeGreaterThan(-1);
    expect(fare).toBeGreaterThan(tickets);
    expect(done).toBeGreaterThan(fare);
    // The e-tickets sit under "Ticket details".
    expect(out).toContain('>E-ticket documents</h4>');
  });

  it('a missing fare payment jumps to the Fare payment column and says where to record it', () => {
    const ws = workspace({ doneIssues: ['payment_missing'] });
    const out = html(createElement(FinishCard, { ws, actions, paymentTarget: PAYMENTS_MADE_ID, payment: createElement('section', { id: PAYMENTS_MADE_ID }) }));
    expect(out).toContain('href="#payments"');
    expect(out).toContain('fare payment');
    expect(FARE_PAYMENT_WHY).toBe('Record the fare paid to the supplier under “Fare payment”.');
  });

  it('without a payment column: one column, no Fare payment heading', () => {
    const out = html(createElement(FinishCard, { ws: workspace(), actions }));
    expect(out).not.toContain('lg:grid-cols-2');
    expect(out).not.toContain('Fare payment');
    expect(out).toContain('>Ticket details</h3>');
  });
});

describe('FlightWorkTab layout (item 24)', () => {
  const render = (m: Parameters<typeof FlightWorkTab>[0]['money'], withPayments = true) =>
    html(
      createElement(FlightWorkTab, {
        ws: workspace({ canWork: false }),
        actions,
        money: m,
        suppliers: [],
        paymentsMade: withPayments ? { data: PM, actions: pmActions } : undefined,
        focusTaskId: null,
      }),
    );

  it('the fare payment is inside Finish this flight; no separate Payments made card', () => {
    const out = render(money());
    const finish = out.indexOf('id="finish"');
    const payments = out.indexOf('id="payments"');
    expect(finish).toBeGreaterThan(-1);
    expect(payments).toBeGreaterThan(finish);
    expect(out.match(/id="payments"/g)).toHaveLength(1);
    expect(out).not.toContain('>Payments made</h2>');
  });

  it('the fare breakup is one folded line before Finish; the card keeps id cost-payment', () => {
    const out = render(money());
    expect(out).toMatch(/<details id="step-payment"[^>]*>/);
    expect(out).not.toMatch(/<details id="step-payment"[^>]*open/);
    expect(out).toContain('id="cost-payment"');
    expect(out.indexOf('id="step-payment"')).toBeLessThan(out.indexOf('id="finish"'));
    expect(out).not.toContain('>Cost and payment<');
  });

  it('the fold is open when above budget or when the money read failed', () => {
    expect(render(money({ overBudget: true }))).toMatch(/<details id="step-payment"[^>]*open/);
    expect(render('error')).toMatch(/<details id="step-payment"[^>]*open/);
  });

  it('the Payments step jumps to the fare payment column; without it, into the fold', () => {
    const withPm = render(money());
    expect(withPm).toContain('href="#payments"');
    const without = render(money(), false);
    expect(without).not.toContain('id="payments"');
    expect(without).toContain('href="#cost-payment"');
  });
});
