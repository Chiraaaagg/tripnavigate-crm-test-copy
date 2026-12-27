import { describe, expect, it } from 'vitest';
import {
  billAttention,
  billCompletedLine,
  billName,
  billsQuery,
  billStatusWords,
  completedLine,
  costFacts,
  discountLine,
  isEmptyBillsFilter,
  isReadyToRelease,
  leftToSplit,
  leftToSplitText,
  nextStepText,
  officialTotalCompare,
  parseBillsFilter,
  pilotMonths,
  pilotPaired,
  pilotTiles,
  quickOf,
  readFilterOf,
  resultWords,
  rupees,
} from '@/views/customer-documents/bill-labels';
import type { BillRow } from '@/views/customer-documents/bill-types';

/*
 * Issues batch 6, Bills screens (contract 10.6, 13.4): the pure words and
 * address rules behind the Bills list, the bill panel, the Pilot check and
 * the Deal bills card. Synthetic values only.
 */

const DOC = 'b6000000-0000-4000-8000-000000000101';
const BRANCH = 'a0000011-0000-4000-8000-000000000011';

const row = (o: Partial<BillRow> = {}): BillRow => ({
  documentId: DOC,
  kind: 'invoice',
  status: 'released',
  number: 'SYN101-PKG-INV-1',
  svcCode: 'PKG',
  forText: 'Package · Synthetic Coast 5N',
  totalPaise: '35800000',
  issueDate: '2026-12-18',
  creditsDocumentId: null,
  replacesDocumentId: null,
  holdReasons: null,
  costState: 'not_shown',
  costPaise: null,
  differencePaise: null,
  official: null,
  ...o,
});

describe('Bills address', () => {
  it('round-trips every key it writes', () => {
    const f = { show: 'not_paired' as const, q: 'SYN-JOD-101', branchId: BRANCH };
    const qs = billsQuery(f, { after: 'cursor-1', doc: DOC });
    const parsed = parseBillsFilter(Object.fromEntries(new URLSearchParams(qs.slice(1))));
    expect(parsed).toEqual({ filter: f, after: 'cursor-1', doc: DOC });
  });
  it('writes "ready=1" for Ready to release, and nothing for an empty filter', () => {
    expect(billsQuery({ ready: true })).toBe('?ready=1');
    expect(billsQuery({})).toBe('');
    expect(isEmptyBillsFilter({})).toBe(true);
    expect(isEmptyBillsFilter({ ready: true })).toBe(false);
  });
  it('keeps older Customer documents links working', () => {
    expect(parseBillsFilter({ preset: 'toCheck' }).filter).toEqual({ show: 'held' });
    expect(parseBillsFilter({ toCheck: '1' }).filter).toEqual({ show: 'held' });
    expect(parseBillsFilter({ toRelease: '1' }).filter).toEqual({ ready: true });
    expect(parseBillsFilter({ deal: 'SYN-JOD-101' }).filter).toEqual({ q: 'SYN-JOD-101' });
    expect(parseBillsFilter({ dealReference: 'SYN-JOD-102' }).filter).toEqual({ q: 'SYN-JOD-102' });
  });
  it('drops anything outside the allowlist', () => {
    expect(parseBillsFilter({ show: 'everything', branch: 'not-a-uuid', doc: '1; drop' })).toEqual({ filter: {}, after: null, doc: null });
    expect(parseBillsFilter({ q: 'x'.repeat(100) }).filter.q).toHaveLength(60);
    expect(parseBillsFilter({ q: ['a', 'b'] }).filter).toEqual({});
  });
  it('a show view wins over ready', () => {
    expect(parseBillsFilter({ show: 'held', ready: '1' }).filter).toEqual({ show: 'held' });
  });
  it('sends ready: true to the read and names the chip', () => {
    expect(readFilterOf({ ready: true, q: 'SYN' })).toEqual({ ready: true, q: 'SYN' });
    expect(quickOf({ ready: true })).toBe('ready');
    expect(quickOf({ show: 'no_cost' })).toBe('no_cost');
    expect(quickOf({ q: 'SYN' })).toBe('all');
  });
});

describe('Batch 6 lines', () => {
  it('"Deal completed on 21 Dec" from a date or a timestamp', () => {
    expect(completedLine('2026-12-21')).toBe('Deal completed on 21 Dec');
    expect(completedLine('2026-12-21T05:30:00Z')).toBe('Deal completed on 21 Dec');
    expect(completedLine(true)).toBe('Deal completed');
    expect(completedLine(true, '2026-12-21T05:30:00Z')).toBe('Deal completed on 21 Dec');
    expect(completedLine(true, null)).toBe('Deal completed');
  });
  it('"Waiting for the trip work to finish", and nothing when the read does not say', () => {
    expect(completedLine(false)).toBe('Waiting for the trip work to finish');
    expect(completedLine(null)).toBeNull();
    expect(completedLine(undefined)).toBeNull();
  });
  it('a ready draft that waits reads waiting, a credit note has no line', () => {
    expect(billCompletedLine(row({ status: 'draft', autoState: 'ready', waitingFor: 'completed', dealCompleted: false, dealCompletedAt: null }))).toBe('Waiting for the trip work to finish');
    expect(billCompletedLine(row({ dealCompleted: true, dealCompletedAt: '2026-12-21T06:30:00Z' }))).toBe('Deal completed on 21 Dec');
    expect(billCompletedLine(row({ kind: 'credit_note', dealCompleted: '2026-12-21' }))).toBeNull();
    expect(billCompletedLine(row({ status: 'cancelled', dealCompleted: '2026-12-21' }))).toBeNull();
  });
  it('"Includes a discount of ₹2,000" only when there is a discount', () => {
    expect(discountLine('200000')).toBe('Includes a discount of ₹2,000');
    expect(discountLine('150050')).toBe('Includes a discount of ₹1,500.50');
    expect(discountLine('0')).toBeNull();
    expect(discountLine(null)).toBeNull();
    expect(discountLine('-100')).toBeNull();
  });
  it('rupees prints whole rupees without ".00" and never a minus', () => {
    expect(rupees('9600000')).toBe('₹96,000');
    expect(rupees('-12000')).toBe('₹120');
    expect(rupees(null)).toBe('—');
    expect(rupees('1.5')).toBe('—');
  });
});

describe('Status and next step', () => {
  const ready = row({ status: 'draft', number: null, autoState: 'ready', holdReasons: [], dealCompleted: '2026-12-21' });
  it('Ready to release: draft, checks passed, Deal completed', () => {
    expect(isReadyToRelease(ready)).toBe(true);
    expect(billStatusWords(ready, 'accounts')).toEqual({ word: 'Ready to release', second: 'Draft · checks passed', tone: 'info' });
    expect(nextStepText(ready, 'accounts')).toBe('Release this bill.');
  });
  it('a ready draft that waits for the trip work is not ready to release', () => {
    const waiting = { ...ready, waitingFor: 'completed' as const, dealCompleted: false };
    expect(isReadyToRelease(waiting)).toBe(false);
    expect(billStatusWords(waiting, 'accounts').word).toBe('Draft');
    expect(nextStepText(waiting, 'accounts')).toBe('Nothing to do');
  });
  it('held drafts count their checks; the ticket split comes first', () => {
    const held = row({ status: 'draft', autoState: 'held', holdReasons: ['flight_cost_split_needed', 'billing_not_verified'] });
    expect(billStatusWords(held, 'accounts').word).toBe('Held: 2 checks to fix');
    expect(billAttention(held)).toEqual({ text: 'Split the ticket cost between the flight bills.', button: 'Split ticket cost', focus: 'split' });
    expect(billAttention(row({ status: 'draft', autoState: 'held', holdReasons: ['billing_not_verified'] }))?.focus).toBe('held');
  });
  it('released: the official result as the second line; "Accounts: " for the branch Manager', () => {
    const notPaired = row({ official: { result: 'not_paired', invoiceRefs: [], differencePaise: null, daysWaiting: 3 } });
    expect(billStatusWords(notPaired, 'accounts')).toEqual({ word: 'Released', second: 'Not paired yet', tone: 'success' });
    expect(nextStepText(notPaired, 'accounts')).toBe('Add the official invoice number.');
    expect(nextStepText(notPaired, 'manager')).toBe('Accounts: Add the official invoice number.');
    const matched = row({ official: { result: 'matched', invoiceRefs: ['SYN/2627/0214'], differencePaise: '0', daysWaiting: null } });
    expect(billStatusWords(matched, 'accounts').second).toBe('Matched · SYN/2627/0214');
    expect(billStatusWords(matched, 'sales')).toEqual({ word: 'Released', second: null, tone: 'success' });
  });
  it('a changed cost asks for a check', () => {
    expect(billAttention(row({ costChanged: true }))).toEqual({ text: 'Check the changed cost.', button: 'Check cost', focus: 'cost' });
  });
  it('result words carry the difference and the days waiting', () => {
    expect(resultWords({ result: 'total_differs', differencePaise: '12000', reason: null })).toEqual({ word: 'Total differs by ₹120', second: 'No reason typed yet', tone: 'warning' });
    expect(resultWords({ result: 'not_paired', daysWaiting: 1 }).second).toBe('1 day');
  });
  it('bill names', () => {
    expect(billName({ kind: 'invoice', number: 'SYN101-FLT-INV-1' })).toBe('Invoice SYN101-FLT-INV-1');
    expect(billName({ kind: 'credit_note', number: null })).toBe('Credit Note draft');
  });
});

describe('Cost facts', () => {
  it('known cost: customer total, cost, difference', () => {
    expect(costFacts(row({ costState: 'known', totalPaise: '9600000', costPaise: '8846000', differencePaise: '754000' }))).toEqual([
      { label: 'Customer total', value: '₹96,000' },
      { label: 'Cost', value: '₹88,460' },
      { label: 'Difference (our fee, including its GST)', value: '₹7,540' },
    ]);
  });
  it('a negative difference says minus', () => {
    expect(costFacts(row({ costState: 'known', costPaise: '200', differencePaise: '-100', totalPaise: '100' }))[2]?.value).toBe('minus ₹1');
  });
  it('cost not recorded, not shown, credit note', () => {
    expect(costFacts(row({ costState: 'not_known' }))[1]).toEqual({ label: 'Cost', value: 'Not recorded yet', quiet: true });
    expect(costFacts(row({ costState: 'not_shown' }))).toEqual([{ label: 'Total', value: '₹3,58,000' }]);
    expect(costFacts(row({ kind: 'credit_note' }))).toEqual([]);
  });
});

describe('Official invoice and ticket split', () => {
  it('compares the typed official total with the CRM total', () => {
    expect(officialTotalCompare('', '9600000')).toEqual({ state: 'empty' });
    expect(officialTotalCompare('abc', '9600000')).toEqual({ state: 'invalid' });
    expect(officialTotalCompare('96000', '9600000')).toEqual({ state: 'matches' });
    expect(officialTotalCompare('96120', '9600000')).toEqual({ state: 'differs', differencePaise: '12000' });
    expect(officialTotalCompare('95880', '9600000')).toEqual({ state: 'differs', differencePaise: '12000' });
  });
  it('keeps a running left-to-split', () => {
    expect(leftToSplit('3200000', ['16000', ''])).toEqual({ leftPaise: '1600000', lines: ['1600000', null] });
    expect(leftToSplit('3200000', ['16000', '16000']).leftPaise).toBe('0');
    expect(leftToSplit('3200000', ['16000', 'x']).leftPaise).toBeNull();
    expect(leftToSplitText('1600000')).toBe('₹16,000 is left to split.');
    expect(leftToSplitText('0')).toBe('The whole ticket cost is split.');
    expect(leftToSplitText('-100')).toBe('The shares are ₹1 more than the ticket cost.');
    expect(leftToSplitText(null)).toBe('Type each share in rupees, with up to 2 decimals.');
  });
});

describe('Pilot check', () => {
  const counts = { total: 4, matched: 1, totalDiffers: 1, notPaired: 1, groupedDifferently: 1, noOfficial: 0, totalNotTyped: 0 };
  it('hides tiles with zero', () => {
    expect(pilotTiles(counts).map((t) => t.label)).toEqual(['Matched', 'Total differs', 'Not paired yet', 'Grouped differently']);
  });
  it('"Paired or marked" with its note', () => {
    expect(pilotPaired({ counts, pairedPercent: '75.0' })).toEqual({ value: '75.0%', note: '3 of 4 released bills' });
    expect(pilotPaired({ counts: { ...counts, total: 0, notPaired: 0 }, pairedPercent: null })).toEqual({ value: '—', note: '0 of 0 released bills' });
  });
  it('offers twelve months, newest first, across a year end', () => {
    const m = pilotMonths('2027-01-05');
    expect(m).toHaveLength(12);
    expect(m[0]).toEqual({ value: '2027-01', label: 'January 2027' });
    expect(m[1]?.value).toBe('2026-12');
    expect(pilotMonths('not a date')).toEqual([]);
  });
});

describe('signed amounts (review minor 20)', () => {
  it('rupees() drops the minus sign, so every signed amount reaches the screen with words that say which way', () => {
    // rupees() alone never shows a sign: a caller that may pass a negative amount must add the words itself.
    expect(rupees('-250000')).toBe('₹2,500');
    expect(rupees('250000')).toBe('₹2,500');
    // The difference below cost reads "minus".
    const below = costFacts({ kind: 'invoice', costState: 'known', costPaise: '1200000', differencePaise: '-200000', totalPaise: '1000000' });
    expect(below.find((f) => f.label.startsWith('Difference'))?.value).toBe('minus ₹2,000');
    const above = costFacts({ kind: 'invoice', costState: 'known', costPaise: '800000', differencePaise: '200000', totalPaise: '1000000' });
    expect(above.find((f) => f.label.startsWith('Difference'))?.value).toBe('₹2,000');
    // Shares over the ticket cost say "more than"; a share left says "left to split".
    expect(leftToSplitText('-50000')).toBe('The shares are ₹500 more than the ticket cost.');
    expect(leftToSplitText('50000')).toBe('₹500 is left to split.');
    // A discount is shown only when it is above zero.
    expect(discountLine('-50000')).toBeNull();
    expect(discountLine('0')).toBeNull();
  });
});
