import { describe, expect, it } from 'vitest';
import {
  DEFAULT_WHY,
  READY_FALLBACK_HEADING,
  READY_FOCUS_ID,
  READY_LABEL,
  READY_STEP,
  readyBucket,
  readyItems,
  readyLeftLine,
  readyNextLine,
  type ReadyClientState,
  type ReadyItem,
  type ReadyKey,
} from '@/views/booking-form/ready-list';
import { idProofStillNeededText } from '@/views/booking-form/passengers-card';
import { customerFirstFieldId, customerIssues, DEAL_FIELDS_NOTE, DEAL_FIELDS_REFRESH_NOTE, type CustomerValues } from '@/views/booking-form/customer-trip-card';
import type { DealTripFactsView } from '@/views/booking-form/vn-types';
import { BOOK_SUBMIT_DIALOG_TEXT, CHECKLIST_TEXT, ISSUE_TEXT } from '@/modules/fulfilment/contracts';

/*
 * Book now declutter (slice DC2, 3 December 2026; build contract section 7;
 * fixes-booknow.md): the pure rules behind "Before you submit", its focus
 * targets, the shorter passenger footer and the customer card without the
 * contact tick. Synthetic data only.
 */

type Row = { code: string; blocking: boolean; section: string; text: string };
const row = (code: string, section: string, text: string, blocking = true): Row => ({ code, blocking, section, text });
const asChecklist = (rows: Row[]) => rows as never;

const done: ReadyClientState = { done: true, why: null };
const todo = (why: string, focusId?: string): ReadyClientState => ({ done: false, why, ...(focusId ? { focusId } : {}) });
const allDone = {
  passengers: done,
  'id-proofs': done,
  services: done,
  'package-price': done,
  'bill-to': done,
  'payment-plan': done,
  'customer-ok': done,
} satisfies Record<Exclude<ReadyKey, 'separate-prices' | 'service-prices'>, ReadyClientState>;

const item = (key: ReadyKey, isDone: boolean, why = DEFAULT_WHY[key]): ReadyItem => ({ key, label: READY_LABEL[key], done: isDone, why, focusId: READY_FOCUS_ID[key] });

describe('"Before you submit" rows (contract section 7)', () => {
  it('keeps the seven rows in step order; "Separately billed prices" is the eighth only when the screen passes it', () => {
    expect(readyItems(asChecklist([]), allDone).map((i) => i.key)).toEqual(['passengers', 'id-proofs', 'services', 'package-price', 'bill-to', 'payment-plan', 'customer-ok']);
    const eight = readyItems(asChecklist([]), { ...allDone, 'separate-prices': todo('Type the price of the visa') });
    expect(eight.map((i) => i.key)).toEqual(['passengers', 'id-proofs', 'services', 'package-price', 'separate-prices', 'bill-to', 'payment-plan', 'customer-ok']);
    expect(eight.find((i) => i.key === 'separate-prices')).toMatchObject({ done: false, why: 'Type the price of the visa', label: 'Separately billed prices' });
  });

  it('each row opens its own step and names its field target', () => {
    expect(READY_STEP).toEqual({
      passengers: 'travellers',
      'id-proofs': 'travellers',
      services: 'stay',
      'package-price': 'finish',
      // Issues batch 6 (contract 10.1): the Price per service card's row, on the last step like the package price.
      'service-prices': 'finish',
      'separate-prices': 'finish',
      'bill-to': 'finish',
      'payment-plan': 'finish',
      'customer-ok': 'finish',
    });
    expect(READY_FOCUS_ID).toEqual({
      passengers: 'bf-focus-passenger-name',
      contact: 'bf-focus-contact',
      'id-proofs': 'bf-focus-id-proof',
      services: 'bf-focus-add-service',
      'flight-times': 'bf-focus-flight-times',
      'package-price': 'bf-focus-package-price',
      'service-prices': 'bf-focus-service-prices',
      'separate-prices': 'bf-focus-separate-prices',
      'bill-to': 'bf-focus-bill-to',
      'payment-plan': 'bf-focus-payment-plan',
      'customer-ok': 'bf-focus-customer-ok',
    });
    // Every row also has a heading to fall back on when its field is not on screen.
    for (const key of Object.keys(READY_STEP) as ReadyKey[]) expect(READY_FALLBACK_HEADING[key]).toMatch(/\S/);
    // The screen may point a row somewhere more exact (the customer card's first problem).
    const items = readyItems(asChecklist([]), { ...allDone, passengers: todo('Enter the destination.', 'bf-focus-contact') });
    expect(items[0]).toMatchObject({ key: 'passengers', done: false, focusId: 'bf-focus-contact' });
    expect(items[1]!.focusId).toBe('bf-focus-id-proof');
  });

  it('routes server rows to the rows and never hides a blocking one; warnings never block', () => {
    expect(readyBucket({ code: 'id_proof_missing', section: 'passengers' } as never)).toBe('id-proofs');
    expect(readyBucket({ code: 'contact_missing', section: 'customer' } as never)).toBe('passengers');
    expect(readyBucket({ code: 'hotel_nights_missing', section: 'services' } as never)).toBe('services');
    expect(readyBucket({ code: 'missing_selling_total', section: 'price' } as never)).toBe('package-price');
    expect(readyBucket({ code: 'billing_missing', section: 'billTo' } as never)).toBe('bill-to');
    expect(readyBucket({ code: 'plan_total_mismatch', section: 'submit' } as never)).toBe('payment-plan');
    expect(readyBucket({ code: 'missing_acceptance_proof', section: 'submit' } as never)).toBe('customer-ok');
    const items = readyItems(
      asChecklist([row('billing_missing', 'billTo', 'Choose or type the Bill To details.'), row('billing_unverified', 'billTo', 'Accounts still needs to check the Bill To details.', false)]),
      allDone,
    );
    expect(items.filter((i) => !i.done).map((i) => i.key)).toEqual(['bill-to']);
    expect(items.find((i) => i.key === 'bill-to')!.why).toBe('Choose or type the Bill To details.');
  });

  it('the screen’s own reason comes first; with neither, the row says what to do', () => {
    const items = readyItems(asChecklist([row('no_services', 'services', 'Add at least one service.')]), { ...allDone, services: todo('Add a hotel for 28 Oct.') });
    expect(items.find((i) => i.key === 'services')!.why).toBe('Add a hotel for 28 Oct.');
    const bare = readyItems(asChecklist([]), { ...allDone, 'customer-ok': { done: false, why: null } });
    expect(bare.find((i) => i.key === 'customer-ok')).toMatchObject({ done: false, why: 'Upload the customer’s yes' });
  });
});

describe('the plain lines (fixes-booknow.md item 2 and the header)', () => {
  const all = (['passengers', 'id-proofs', 'services', 'package-price', 'bill-to', 'payment-plan', 'customer-ok'] as const).map((k) => item(k, true));
  const leaving = (...keys: ReadyKey[]) => all.map((i) => (keys.includes(i.key) ? { ...i, done: false } : i));

  it('"Left to do" names up to three rows; more than three counts them and names the first', () => {
    expect(readyLeftLine(all)).toBe('All checks are done.');
    expect(readyLeftLine(leaving('bill-to'))).toBe('Left to do: Bill To.');
    expect(readyLeftLine(leaving('bill-to', 'payment-plan'))).toBe('Left to do: Bill To and Payment plan.');
    expect(readyLeftLine(leaving('services', 'bill-to', 'payment-plan'))).toBe('Left to do: Trip & services, Bill To and Payment plan.');
    expect(readyLeftLine(leaving('passengers', 'id-proofs', 'services', 'package-price', 'bill-to', 'payment-plan'))).toBe('6 things left. Start with Customer & passengers.');
  });

  it('"Next" names the first task, the step when it is elsewhere, and how many follow', () => {
    const items = leaving('passengers', 'id-proofs', 'services', 'package-price', 'bill-to', 'payment-plan', 'customer-ok').map((i) => (i.key === 'passengers' ? { ...i, why: 'Name 4 passengers' } : i));
    expect(readyNextLine(items, 'finish')).toBe('Next: name 4 passengers (step 1) · 6 more after that');
    expect(readyNextLine(items, 'travellers')).toBe('Next: name 4 passengers · 6 more after that');
    // An abbreviation keeps its capitals; a full stop is dropped mid-line.
    expect(readyNextLine(leaving('id-proofs').map((i) => (i.key === 'id-proofs' ? { ...i, why: 'ID proof needed for 2 adults.' } : i)), 'stay')).toBe('Next: ID proof needed for 2 adults (step 1)');
    expect(readyNextLine(all, 'finish')).toBe('Everything is done. Submit at the bottom of this page.');
    expect(readyNextLine(all, 'stay')).toBe('Everything is done. Submit on step 3.');
  });
});

describe('passengers footer (fixes-booknow.md "Passengers")', () => {
  it('counts the adults still without ID proof and says what to do', () => {
    expect(idProofStillNeededText(1)).toBe('1 adult still needs ID proof. Type the name first, then attach it.');
    expect(idProofStillNeededText(2)).toBe('2 adults still need ID proof. Type the name first, then attach it.');
  });
});

describe('customer card without the contact tick (owner, 24 November 2026)', () => {
  const customer = (over: Partial<CustomerValues> = {}): CustomerValues => ({
    contactName: 'Sample Customer',
    mobile: '9876500012',
    email: '',
    destination: 'Himachal',
    scope: 'domestic',
    start: '2026-11-03',
    end: '2026-11-09',
    paxTotal: '',
    adults: '2',
    children: '0',
    infants: '0',
    customerType: '',
    market: '',
    ...over,
  });
  const deal = (over: Partial<DealTripFactsView> = {}): DealTripFactsView => ({ destination: 'Himachal', start: '2026-11-03', end: '2026-11-09', total: 2, adults: 2, children: 0, infants: 0, scope: 'domestic', readAt: null, ...over });

  it('a filled card has no issue: nothing asks for a tick', () => {
    expect(customerIssues(customer(), null)).toEqual([]);
    expect(customerIssues(customer(), deal())).toEqual([]);
    expect(Object.keys(customer())).not.toContain('contactConfirmed');
  });

  it('the first problem decides where the cursor goes, in the order of the card', () => {
    expect(customerFirstFieldId(customer({ contactName: ' ' }), null)).toBe('bf-contact-name');
    expect(customerFirstFieldId(customer({ mobile: '', email: '' }), null)).toBe('bf-contact-mobile');
    expect(customerFirstFieldId(customer({ mobile: '12345' }), null)).toBe('bf-contact-mobile');
    expect(customerFirstFieldId(customer({ email: 'nope' }), null)).toBe('bf-contact-email');
    expect(customerFirstFieldId(customer({ destination: '' }), null)).toBe('bf-destination');
    expect(customerFirstFieldId(customer({ start: '' }), null)).toBe('bf-trip-start');
    expect(customerFirstFieldId(customer({ end: '2026-11-01' }), null)).toBe('bf-trip-end');
    expect(customerFirstFieldId(customer({ scope: '' }), null)).toBe('bf-trip-scope');
    expect(customerFirstFieldId(customer({ adults: '0' }), null)).toBe('bf-adults');
    // The Deal gives a total without a split: a split that does not add up is fixed in the adults box.
    expect(customerFirstFieldId(customer({ paxTotal: '4', adults: '5' }), deal({ total: 4, adults: null, children: null, infants: null }))).toBe('bf-adults');
    // Nothing wrong: the name box.
    expect(customerFirstFieldId(customer(), null)).toBe('bf-contact-name');
  });

  it('the note under the grey Deal fields', () => {
    expect(`${DEAL_FIELDS_NOTE} ${DEAL_FIELDS_REFRESH_NOTE}`).toBe('Grey fields come from the Deal. To change them, change the Deal. Changes made on the Deal show here within a few minutes.');
  });
});

describe('shorter texts that name no quotation (fixes-booknow.md "Submit dialog", brief "Quotations")', () => {
  it('the submit dialog is two plain lines', () => {
    expect(BOOK_SUBMIT_DIALOG_TEXT.title).toBe('Submit this booking?');
    expect(BOOK_SUBMIT_DIALOG_TEXT.body).toEqual(['The details lock and each team gets a task for its service.', 'Nothing is booked or paid yet, and the customer is not contacted.']);
    expect(BOOK_SUBMIT_DIALOG_TEXT.confirmLabel).toBe('Submit booking and create tasks');
  });
  it('the acceptance warnings no longer mention a quotation', () => {
    for (const text of [ISSUE_TEXT.quote_acceptance_stale, CHECKLIST_TEXT.quote_details_changed, CHECKLIST_TEXT.quote_party_differs]) expect(text).not.toMatch(/quotation/i);
    expect(ISSUE_TEXT.quote_acceptance_stale).toBe('The booking changed after the customer’s OK. Upload their new written OK.');
  });
});
