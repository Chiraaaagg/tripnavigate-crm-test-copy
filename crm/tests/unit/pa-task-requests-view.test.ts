import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PA_CANNOT_ASK_TEXT, PA_TASK_TEXT, paRequestLine, type PaTaskRequest, type PaTaskRequests } from '@/modules/payment-approval/contracts';
import type { PaymentMadeRow, PaymentsMadeForTask } from '@/modules/payments-made/contracts';
import { PaymentsMadeCard, PAYMENTS_MADE_CARD_TEXT, type PaymentsMadeActions } from '@/views/department/payments-made';
import type { PaymentRequestActions } from '@/views/purchase/payment-request-form';
import { paAskBlockedText, paRequestState, PaymentRequestsCard } from '@/views/purchase/payment-requests';

/*
 * Payment approval (contract batch 3, section 8.1 and 10.3): the Purchase
 * "Payment requests" card and the two "Payments made" changes. Pure and
 * server-rendered markup only; synthetic values.
 */

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TASK = uuid(1);
const noop = async () => ({ ok: true as const, data: null, message: 'ok' });
const actions = { upload: noop, ask: noop, resubmit: noop, cancel: noop } as unknown as PaymentRequestActions;
const pmActions = { upload: noop, record: noop, void: noop } as unknown as PaymentsMadeActions;

const req = (over: Partial<PaTaskRequest> = {}): PaTaskRequest => ({
  id: uuid(10),
  refNo: 'SP-2026-000123',
  rowVersion: 1,
  part: 'deposit',
  amountPaise: '2500000',
  dueDate: '2026-12-18',
  note: null,
  status: 'pending',
  waitingOn: 'manager',
  bankToCheck: false,
  returnReason: null,
  billEvidenceId: null,
  requestedByName: 'Synthetic Purchase',
  requestedAt: '2026-12-14T06:30:00Z',
  decidedByName: null,
  decidedAt: null,
  paidOn: null,
  resubmittedAs: null,
  canCancel: false,
  canResubmit: false,
  ...over,
});

const data = (over: Partial<PaTaskRequests> = {}): PaTaskRequests => ({
  approvalOn: true,
  show: true,
  canAsk: true,
  cannotAskReason: null,
  costVersionNo: 2,
  agreedPaise: '8400000',
  supplierId: uuid(2),
  supplierName: 'Example Supplier',
  committedPaise: '0',
  leftToAskPaise: '8400000',
  confirmed: false,
  requests: [],
  ...over,
});

const render = (d: PaTaskRequests | 'error') =>
  renderToStaticMarkup(createElement(PaymentRequestsCard, { taskId: TASK, data: d, serviceTitle: 'Hotel · Example', dealReference: 'SYN-UDR-301', actions }));

describe('paRequestState: badge and line per status (8.1)', () => {
  it('pending: waiting for the branch Manager, asked by name on day', () => {
    const s = paRequestState(req());
    expect(s.badge).toBe('Waiting for the branch Manager');
    expect(s.line).toBe('Asked by Synthetic Purchase on 14 Dec 2026.');
  });
  it('approved: Accounts will pay; with bank details to check, the hold line', () => {
    expect(paRequestState(req({ status: 'approved', decidedByName: 'M', decidedAt: '2026-12-14T09:00:00Z' }))).toMatchObject({
      badge: 'Approved, Accounts will pay',
      line: 'Approved by M on 14 Dec 2026.',
    });
    expect(paRequestState(req({ status: 'approved', bankToCheck: true }))).toMatchObject({
      badge: 'Approved, bank details to check',
      line: 'Accounts cannot pay until the supplier’s bank details are checked.',
    });
  });
  it('paid, returned and cancelled', () => {
    expect(paRequestState(req({ status: 'paid', paidOn: '2026-12-13' }))).toMatchObject({ badge: 'Paid on 13 Dec 2026', line: 'The payment is listed under Payments made.' });
    expect(paRequestState(req({ status: 'returned', returnReason: 'Wrong part.' }))).toMatchObject({ badge: 'Returned', line: 'Reason: Wrong part.' });
    expect(paRequestState(req({ status: 'cancelled', cancelledByName: 'P', cancelledAt: '2026-12-11T05:00:00Z' }))).toMatchObject({
      badge: 'Cancelled',
      line: 'Cancelled by P on 11 Dec 2026.',
    });
  });
});

describe('paAskBlockedText', () => {
  it('open: no line; each refusal reason has its line; approval Off says so', () => {
    expect(paAskBlockedText(data())).toBeNull();
    for (const reason of ['no_final_rate', 'task_closed', 'trip_cancelled', 'nothing_left'] as const) {
      expect(paAskBlockedText(data({ canAsk: false, cannotAskReason: reason }))).toBe(PA_CANNOT_ASK_TEXT[reason]);
    }
    expect(paAskBlockedText(data({ approvalOn: false, canAsk: false }))).toBe('New payment requests are switched off. The requests below still finish.');
    // Not the holder: no button and no line.
    expect(paAskBlockedText(data({ canAsk: false }))).toBeNull();
  });
});

describe('PaymentRequestsCard', () => {
  it('title, description, the three figures and the Ask for payment button; empty text', () => {
    const html = render(data({ committedPaise: '2500000', leftToAskPaise: '5900000' }));
    expect(html).toContain('id="payment-requests"');
    expect(html).toContain('>Payment requests</h2>');
    expect(html).toContain(PA_TASK_TEXT.description);
    expect(html).toContain('Agreed cost');
    expect(html).toContain('₹84,000.00');
    expect(html).toContain('Asked or paid so far');
    expect(html).toContain('₹25,000.00');
    expect(html).toContain('Left to ask for');
    expect(html).toContain('₹59,000.00');
    expect(html).toMatch(/<button[^>]*>.*Ask for payment<\/button>/);
    expect(html).not.toContain('aria-disabled="true"');
    expect(html).toContain('No payment asked for yet.');
  });

  it('without a final rate: "Not known yet" and the disabled button with its reason', () => {
    const html = render(data({ canAsk: false, cannotAskReason: 'no_final_rate', costVersionNo: null, agreedPaise: null, leftToAskPaise: null }));
    expect(html.match(/Not known yet/g)).toHaveLength(2);
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain('Set the final rate first.');
  });

  it('approval Off with live requests: disabled button with the Off line, rows still listed', () => {
    const html = render(data({ approvalOn: false, canAsk: false, requests: [req()] }));
    expect(html).toContain('aria-disabled="true"');
    expect(html).toContain(PA_TASK_TEXT.switchedOff);
    expect(html).toContain('SP-2026-000123');
  });

  it('not the holder: no button at all', () => {
    const html = render(data({ canAsk: false }));
    expect(html).not.toContain('Ask for payment</button>');
  });

  it('a row reads "ref · part · amount · pay by day", then the badge and one line', () => {
    expect(paRequestLine('SP-2026-000123', 'deposit', '₹25,000.00', '18 Dec 2026')).toBe('SP-2026-000123 · Deposit · ₹25,000.00 · pay by 18 Dec 2026');
    const html = render(data({ requests: [req()] }));
    expect(html).toContain('SP-2026-000123 · Deposit · ₹25,000.00 · pay by 18 Dec 2026');
    expect(html).toContain('Waiting for the branch Manager');
    expect(html).toContain('Asked by Synthetic Purchase on 14 Dec 2026.');
  });

  it('Cancel request only on a pending request the read lets this person cancel', () => {
    expect(render(data({ requests: [req({ canCancel: true })] }))).toContain('Cancel request');
    expect(render(data({ requests: [req({ canCancel: false })] }))).not.toContain('Cancel request');
    expect(render(data({ requests: [req({ status: 'approved', canCancel: true })] }))).not.toContain('Cancel request');
  });

  it('returned: the reason and "Change and send again"; once sent again, "Sent again as <ref>." and no button', () => {
    const html = render(data({ requests: [req({ status: 'returned', returnReason: 'Ask after the supplier confirms.', canResubmit: true })] }));
    expect(html).toContain('Reason: Ask after the supplier confirms.');
    expect(html).toContain('Change and send again');
    const resent = render(data({ requests: [req({ status: 'returned', returnReason: 'x', canResubmit: false, resubmittedAs: 'SP-2026-000124' })] }));
    expect(resent).toContain('Sent again as SP-2026-000124.');
    expect(resent).not.toContain('Change and send again');
  });

  it('approved with bank details to check links to the supplier bank details', () => {
    const html = render(data({ requests: [req({ status: 'approved', bankToCheck: true })] }));
    expect(html).toContain(`href="/app/purchase/suppliers/${uuid(2)}?tab=details#bank-details"`);
    expect(html).toContain('Open the supplier');
  });

  it('status is never by colour alone: every badge carries an icon and words', () => {
    const html = render(data({ requests: [req(), req({ id: uuid(11), status: 'paid', paidOn: '2026-12-13' })] }));
    expect(html.match(/<svg/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
  });

  it('a failed read says so; no money figure of the customer is ever shown', () => {
    expect(render('error')).toContain('Payment requests could not be loaded.');
    const html = render(data({ requests: [req()] }));
    expect(html).not.toMatch(/selling|margin|customer paid|received from/i);
  });
});

describe('Payments made card while approval is On (8.1, frozen file PA slice)', () => {
  const row = (over: Partial<PaymentMadeRow> = {}): PaymentMadeRow => ({
    id: uuid(20),
    rowVersion: 1,
    taskId: TASK,
    amountPaise: '2500000',
    paymentMode: 'bank_transfer',
    paidOn: '2026-12-13',
    payee: 'Example Supplier',
    supplierId: uuid(2),
    reference: 'SYNUTR1',
    proofEvidenceId: null,
    flightBatchId: null,
    recordedBy: 'Synthetic Accounts',
    recordedAt: '2026-12-13T08:00:00Z',
    voided: false,
    voidReason: null,
    canVoid: false,
    ...over,
  });
  const pm = (over: Partial<PaymentsMadeForTask> = {}): PaymentsMadeForTask => ({
    agreedPaise: '8400000',
    paidPaise: '2500000',
    remainingPaise: '5900000',
    canRecord: false,
    switchOn: true,
    taskClosed: false,
    payments: [row({ paymentRequestId: uuid(10), requestRefNo: 'SP-2026-000123' })],
    approvalOn: true,
    ...over,
  });
  const html = (d: PaymentsMadeForTask) => renderToStaticMarkup(createElement(PaymentsMadeCard, { taskId: TASK, data: d, context: 'x', payees: [], actions: pmActions, viewerHolds: true }));

  it('a request-linked payment names the request after the date', () => {
    expect(html(pm())).toContain('· request SP-2026-000123');
  });

  it('approval On: one line in place of the record button', () => {
    const out = html(pm());
    expect(out).toContain('Accounts records these payments after the Manager approves a request.');
    expect(out).not.toContain('Record a payment made');
    expect(out).toContain(`>${PAYMENTS_MADE_CARD_TEXT.title}</h2>`);
  });

  it('approval Off: unchanged (no request suffix without a request, no approval line)', () => {
    const out = html(pm({ approvalOn: false, canRecord: true, payments: [row()] }));
    expect(out).not.toContain('· request');
    expect(out).not.toContain('Accounts records these payments');
    expect(out).toContain('Record a payment made');
  });
});
