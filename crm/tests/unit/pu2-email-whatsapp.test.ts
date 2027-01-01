import { describe, expect, it, vi } from 'vitest';
import type { PurchaseTaskView } from '@/modules/fulfilment/contracts';
import { PURCHASE_BUILD_TEXT, RATE_REQUEST_FIELD_TEXT, RATE_REQUEST_TEXT, type SupplierChoice } from '@/modules/procurement/contracts';
import { buildSupplierEmailDraft, draftAsText, draftAsWhatsApp, nightRatesLine } from '@/modules/procurement/email-draft';

/**
 * Issues batch 2 (PU2), items 13 and 13b: the supplier e-mail panel. "Copy
 * WhatsApp message" copies the message only (nothing is sent or recorded);
 * the sender line names the fixed mailbox and where replies go; a booking
 * request for a per-night rate says the rate per night. Synthetic data only.
 */

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => ({}) }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn(), refresh: vi.fn() }));

const { initialSupplierId, recordBlockedReason, senderLine } = await import('@/views/purchase/email-drawer');

const MAILBOX = 'notifications@holidaychacha.com';
const REPLY_TO = 'purchase.person@synthetic.example';

const task = {
  dealReference: 'SYN-JOD-547',
  itemTitle: 'Synthetic Haveli, Jodhpur',
  hotelName: 'Synthetic Haveli',
  city: 'Jodhpur',
  checkIn: '2026-12-28',
  checkOut: '2026-12-31',
  nights: 3,
  rooms: 2,
  travellers: { adults: 4, children: 1 },
  roomType: 'Deluxe',
  mealPlan: 'CP',
  specialRequests: null,
  serviceType: 'hotel',
} as unknown as PurchaseTaskView;

describe('draftAsWhatsApp', () => {
  it('keeps the message and has no To, Cc or Subject line', () => {
    const draft = buildSupplierEmailDraft({ kind: 'rate_request', task, greetingName: 'Synthetic Stays team', senderName: 'Synthetic Purchase' });
    const text = draftAsWhatsApp(draft.body);
    expect(text).toBe(draft.body.trim());
    expect(text).not.toMatch(/^(To|Cc|Subject):/m);
    // The e-mail copy keeps its headers.
    expect(draftAsText({ to: 'desk@synthetic.example', cc: ['a@synthetic.example'], subject: draft.subject, body: draft.body })).toMatch(/^To: .*\nCc: .*\nSubject: /);
  });

  it('normalises line endings and trims', () => {
    expect(draftAsWhatsApp('  Dear team,\r\n\r\nPlease confirm.\rThanks  \n')).toBe('Dear team,\n\nPlease confirm.\nThanks');
  });
});

describe('booking request: rate per night', () => {
  const base = { kind: 'booking_request' as const, task, greetingName: 'Synthetic Stays team', senderName: 'Synthetic Purchase', agreedRatePaise: '3900000' };

  it('shows the per-night line directly above the agreed rate when rates are given', () => {
    const body = buildSupplierEmailDraft({ ...base, nightRates: { roomPaise: '600000', extraBedPaise: '100000', noBedPaise: '0' } }).body;
    const lines = body.split('\n');
    const at = lines.indexOf('Rate per night: room ₹6,000, extra bed ₹1,000, child without bed ₹0.');
    expect(at).toBeGreaterThan(0);
    expect(lines[at + 1]).toBe('Agreed rate: ₹39,000 in total.');
  });

  it('leaves out parts that are null, and the whole line without rates', () => {
    expect(nightRatesLine({ roomPaise: '650000', extraBedPaise: null, noBedPaise: null })).toBe('Rate per night: room ₹6,500.');
    expect(buildSupplierEmailDraft(base).body).not.toContain('Rate per night');
    expect(buildSupplierEmailDraft({ ...base, nightRates: null }).body).not.toContain('Rate per night');
    // A rate request never carries the line.
    expect(buildSupplierEmailDraft({ ...base, kind: 'rate_request', nightRates: { roomPaise: '600000', extraBedPaise: null, noBedPaise: null } }).body).not.toContain('Rate per night');
  });
});

describe('sender line', () => {
  it('switch On: from the fixed mailbox, replies to the person', () => {
    expect(senderLine(true, MAILBOX, REPLY_TO)).toBe(`From ${MAILBOX}. Replies come to ${REPLY_TO}.`);
  });

  it('switch Off: send from your own e-mail, then "Mark as sent"; what happens when sending is on', () => {
    expect(senderLine(false, MAILBOX, REPLY_TO)).toBe(
      `E-mails are not sent from the CRM yet. Send it from your own e-mail, then press “Mark as sent”. When sending is switched on, the CRM sends from ${MAILBOX} and replies come to ${REPLY_TO}.`,
    );
    expect(senderLine(false, MAILBOX, REPLY_TO)).not.toContain('—');
  });

  it('WhatsApp wording', () => {
    expect(PURCHASE_BUILD_TEXT.copyWhatsappLabel).toBe('Copy WhatsApp message');
    expect(PURCHASE_BUILD_TEXT.whatsappCopied).toBe('Message copied. Paste it into WhatsApp.');
    expect(PURCHASE_BUILD_TEXT.whatsappNotRecorded).toBe('A WhatsApp copy is not recorded on the task.');
  });
});

describe('rate request supplier (item 13b follow-through)', () => {
  const choice = (supplierId: string): SupplierChoice => ({ supplierId, name: 'Synthetic Stays', verificationStatus: 'verified', email: null, city: null });
  const A = '33333333-3333-4333-8333-333333333333';
  const B = '55555555-5555-4555-8555-555555555555';
  const C = '66666666-6666-4666-8666-666666666666';

  it('starts on the final rate’s supplier, else the first seller of the booked hotel, else the only supplier, else none', () => {
    expect(initialSupplierId(B, [choice(A), choice(B)], [A])).toBe(B);
    expect(initialSupplierId(null, [choice(A), choice(B)], [C, B])).toBe(B);
    expect(initialSupplierId(null, [choice(A)], [])).toBe(A);
    expect(initialSupplierId(null, [choice(A), choice(B)], [])).toBe('');
    expect(initialSupplierId(null, [], [A])).toBe('');
  });

  it('nothing chosen yet: "Mark as sent" says to choose; no supplier at all: add one first', () => {
    expect(recordBlockedReason('rate_request', null, true)).toBe(RATE_REQUEST_FIELD_TEXT.supplierId);
    expect(recordBlockedReason('rate_request', null, false)).toBe(RATE_REQUEST_TEXT.recordBlocked);
    expect(recordBlockedReason('rate_request', choice(A), true)).toBeNull();
    expect(recordBlockedReason('booking_request', null, true)).toBeNull();
  });
});
