import { describe, expect, it, vi } from 'vitest';
import { ADVANCE_ASK_TEXT, advanceAskedKey, advancePrefill, shouldAskAdvance, type AdvanceAskInput } from '@/views/booking-form/advance-ask';

/*
 * Batch 4 (BN3, owner issue 12, contract 3.6): the advance question opens only
 * right after the first payment plan of a draft is saved, when Sales can report
 * a payment and none is open, outside a change to a confirmed booking, and only
 * once per draft. Each single condition flipped keeps it closed. The prefill
 * store fills the report form once per "Yes". Synthetic values only.
 */

const ASK: AdvanceAskInput = {
  storedRowsAtOpen: 0,
  justSaved: true,
  firstRowComplete: true,
  canReport: true,
  openReports: 0,
  changeMode: false,
  askedBefore: false,
};

describe('shouldAskAdvance', () => {
  it('is true for the one combination of contract 3.6', () => {
    expect(shouldAskAdvance(ASK)).toBe(true);
  });

  it.each<[string, Partial<AdvanceAskInput>]>([
    ['a plan was already stored when the card opened', { storedRowsAtOpen: 1 }],
    ['a plan with two stored rows', { storedRowsAtOpen: 2 }],
    ['no save has just finished (resting state)', { justSaved: false }],
    ['row 1 is not complete (label, amount above zero, due date)', { firstRowComplete: false }],
    ['Sales cannot report a payment here', { canReport: false }],
    ['a reported or linked payment is already open', { openReports: 1 }],
    ['the form is a change to a confirmed booking', { changeMode: true }],
    ['the question was already asked for this draft', { askedBefore: true }],
  ])('is false when %s', (_name, flip) => {
    expect(shouldAskAdvance({ ...ASK, ...flip })).toBe(false);
  });
});

describe('advance question words and the asked-once key', () => {
  it('uses the contract words (no em dashes)', () => {
    expect(ADVANCE_ASK_TEXT.titleAdvance).toBe('Has this advance been received?');
    expect(ADVANCE_ASK_TEXT.titleSingle).toBe('Has this payment been received?');
    expect(ADVANCE_ASK_TEXT.yes).toBe('Yes, tell Accounts');
    expect(ADVANCE_ASK_TEXT.no).toBe('Not yet');
    expect(ADVANCE_ASK_TEXT.prefilled).toBe('Amount filled in from instalment 1. Check it against what the customer actually paid.');
    for (const text of Object.values(ADVANCE_ASK_TEXT)) expect(text).not.toContain('—');
  });

  it('keys the asked-once mark by draft version', () => {
    expect(advanceAskedKey('v0000000-0000-4000-8000-000000000001')).toBe('tn:bf:advance-asked:v0000000-0000-4000-8000-000000000001');
  });
});

describe('advancePrefill store', () => {
  it('sets a new nonce each time, notifies listeners, keeps the same snapshot until changed, and clears', () => {
    const listener = vi.fn();
    const stop = advancePrefill.subscribe(listener);
    advancePrefill.set('10,000');
    const first = advancePrefill.get();
    expect(first).toEqual({ amountRupees: '10,000', nonce: expect.any(Number) });
    expect(advancePrefill.get()).toBe(first);
    advancePrefill.set('10,000');
    expect(advancePrefill.get()!.nonce).toBe(first!.nonce + 1);
    advancePrefill.clear();
    expect(advancePrefill.get()).toBeNull();
    // Clearing twice does not notify again.
    advancePrefill.clear();
    expect(listener).toHaveBeenCalledTimes(3);
    stop();
    advancePrefill.set('1');
    expect(listener).toHaveBeenCalledTimes(3);
    advancePrefill.clear();
  });
});
