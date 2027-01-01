import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PILOT_EXTRA_REASON_TEXT } from '@/modules/customer-documents/server/official-refs';
import { PA_PAID_TEXT } from '@/modules/payment-approval/contracts';
import { BENEFICIARY_NOTICE } from '@/modules/procurement/contracts';
import { fieldWord as changeFieldWord } from '@/views/booking-changes/labels';
import { fieldWord } from '@/views/suppliers/labels';

/**
 * Screen words, independent review (1 January 2027): words that must keep
 * their own meaning, states that must read differently, and facts that the
 * shorter texts must still say.
 */

const CRM = join(__dirname, '..', '..');
const source = (path: string) => readFileSync(join(CRM, path), 'utf8');

describe('words with their own meaning (M4, M5)', () => {
  it('the supplier history names the GST state "State" and the record status "Status"', () => {
    expect(fieldWord('state_code')).toBe('State');
    expect(fieldWord('status')).toBe('Status');
  });

  it('the reason written into the CSV file keeps its text', () => {
    expect(PILOT_EXTRA_REASON_TEXT.before_pilot).toBe('Booked before the pilot');
  });
});

describe('an unfinished upload and a failed one are told apart (L3)', () => {
  it.each(['src/views/booking-views.tsx', 'src/views/intake-views.tsx'])('%s', (path) => {
    expect(source(path)).toContain("pending_upload: 'Upload not finished'");
    expect(source(path)).toContain("failed: 'Upload failed'");
  });
});

describe('two things on one screen have two names (L3)', () => {
  it('remarks and a note of a booking change', () => {
    expect(changeFieldWord('notes')).toBe('Remarks');
    expect(changeFieldWord('note')).toBe('Note');
  });

  it('the button that opens the cancel form and the one that cancels', () => {
    expect(PA_PAID_TEXT.voidTrigger).toBe('Cancel this entry');
  });
});

describe('facts stay in the short texts (L5)', () => {
  it('bank details: Accounts pays, the CRM never sends money', () => {
    expect(BENEFICIARY_NOTICE).toContain('Accounts pays only to approved details, and the CRM never sends money');
  });

  it.each([
    ['src/modules/fulfilment/contracts.ts', 'The customer never sees it'],
    ['src/modules/fulfilment/contracts.ts', 'Switching on closes any open automatic stops.'],
    ['src/modules/fulfilment/contracts.ts', 'Any open automatic stops are now closed.'],
    ['src/views/booking-changes/fields.tsx', 'The Manager sees it before approving.'],
    ['src/views/finance-views.tsx', 'Purchase never sees selling prices.'],
    ['src/views/rate-contracts/import-details.tsx', 'they do not stop the import'],
    ['src/views/suppliers/import-rows.tsx', 'they do not stop the import'],
  ])('%s says: %s', (path, fact) => {
    expect(source(path)).toContain(fact);
  });
});

describe('the small line above a page title (L6)', () => {
  it('never repeats the title', () => {
    const files = readdirSync(join(CRM, 'src'), { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.tsx'));
    let seen = 0;
    for (const f of files) {
      for (const m of source(join('src', f)).matchAll(/<PageHeader eyebrow="([^"]*)"\s+title="([^"]*)"/g)) {
        seen += 1;
        expect(m[1], f).not.toBe(m[2]);
      }
    }
    expect(seen).toBeGreaterThan(5);
  });
});
