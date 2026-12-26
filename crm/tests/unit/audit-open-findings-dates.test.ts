import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendWhatsAppTemplate } from '@/lib/whatsapp/interakt';
import { parseDepartmentCostForm } from '@/modules/fulfilment/b11-forms';
import { FIELD } from '@/modules/fulfilment/forms';

/** Audit checks (branch claude/bug-audit-tests): the India day of a cost, and an unclear provider answer. No network. */

const cost = (paidOn: string) => {
  const f = new FormData();
  const values: Record<string, string> = {
    taskId: 'c0000000-0000-4000-8000-000000000001', rowVersion: '0', requestId: 'c0000000-0000-4000-8000-000000000002',
    costKind: 'government_fee', amountRupees: '2,500', paidBy: 'company', paymentMode: 'upi', paidOn, reference: '',
  };
  for (const [k, v] of Object.entries(values)) f.set(FIELD[k as keyof typeof FIELD] ?? k, v);
  return f;
};
const at = (iso: string) => vi.useFakeTimers({ now: new Date(iso) });
afterEach(() => vi.useRealTimers());

describe('a cost paid today (India time)', () => {
  it('control: at 10:00 India time today is accepted and tomorrow is refused', () => {
    at('2026-12-27T04:30:00Z');
    expect(parseDepartmentCostForm(cost('2026-12-27')).ok).toBe(true);
    expect(parseDepartmentCostForm(cost('2026-12-28'))).toEqual({ ok: false, fields: [FIELD.paidOn] });
  });
  it('today: at 01:30 India time the same day is refused as a future day', () => {
    at('2026-12-26T20:00:00Z');
    expect(parseDepartmentCostForm(cost('2026-12-27'))).toEqual({ ok: false, fields: [FIELD.paidOn] });
  });
  it.fails('expected: at 01:30 India time a cost paid today is accepted', () => {
    at('2026-12-26T20:00:00Z');
    expect(parseDepartmentCostForm(cost('2026-12-27')).ok).toBe(true);
  });
});

describe('a gateway answer that does not say whether the message was accepted', () => {
  const send = (status: number) => sendWhatsAppTemplate(
    { messageId: 'c0000000-0000-4000-8000-000000000003', phoneNumber: ['98', '000', '00000'].join(''), templateName: 'synthetic', languageCode: 'en', bodyValues: ['1'] },
    { apiKey: 'synthetic', fetchImpl: async () => ({ ok: false, status, json: async () => ({}) }) },
  );
  it('today: 502 and 504 are reported as "provider_error", which the queue sends again by itself', async () => {
    expect(await send(502)).toEqual({ ok: false, reason: 'provider_error' });
    expect(await send(504)).toEqual({ ok: false, reason: 'provider_error' });
  });
  it.fails('expected: 504 is an unknown outcome, like a time-out', async () => {
    expect(await send(504)).toEqual({ ok: false, reason: 'unknown_outcome' });
  });
});
