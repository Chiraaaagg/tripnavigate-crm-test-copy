import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement, type ComponentType } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { FLIGHT_STATUS_WORD } from '@/modules/flight/contracts';
import { flightPassengerName, flightStatusWords } from '@/modules/flight/status';
import { COMPANY_NOT_KNOWN, knownCompanyName } from '@/modules/identity/contracts';
import { messageStatusShort } from '@/views/customer-messages/labels';
import { FlightStatusBadge } from '@/views/flight/bits';
import { asRecords, copyForObject, reasonCopyFor, type ProblemCopy } from '@/views/integration-status';
import { importCheckProblem } from '@/views/settings/import-view';

/**
 * Screen words, independent review (1 January 2027): places where code read a
 * displayed text.
 */

const CRM = join(__dirname, '..', '..');
const source = (path: string) => readFileSync(join(CRM, path), 'utf8');

describe('company name placeholder (M1)', () => {
  it('the placeholder gives no company name; a real name stays', () => {
    expect(knownCompanyName(COMPANY_NOT_KNOWN)).toBeUndefined();
    expect(knownCompanyName('Synthetic Travels Private Limited')).toBe('Synthetic Travels Private Limited');
  });

  it('the session and the staff frame share the one constant', () => {
    expect(source('src/modules/identity/server/session.ts')).toContain('?.legal_name ?? COMPANY_NOT_KNOWN');
    expect(source('src/app/app/layout.tsx')).toContain('companyName: knownCompanyName(m.legalEntityName)');
  });
});

describe('import: the problem carries its own field (M2)', () => {
  it('a missing branch marks the branch; a file problem marks the file', () => {
    expect(importCheckProblem('sample.csv', true)).toMatchObject({ field: 'branchId', message: expect.stringContaining('Choose the branch') });
    expect(importCheckProblem(null, true)).toMatchObject({ field: 'file' });
    expect(importCheckProblem('sample.xlsx', true)).toMatchObject({ field: 'file' });
    expect(importCheckProblem('sample.CSV', false)).toBeNull();
  });
});

describe('"Deal" in the Bitrix problem texts (L1)', () => {
  const copy = (sentence: string, repair = ''): ProblemCopy => ({ sentence, roles: [], actor: 'The Sales owner of the Deal', repair });

  it('a Lead row says Lead, in capitals and in small letters', () => {
    const out = copyForObject(copy('This Deal waits. 2 deals failed.', 'Check the Deals in Bitrix.'), 'lead');
    expect(out).toMatchObject({ sentence: 'This Lead waits. 2 Leads failed.', actor: 'The Sales owner of the Lead', repair: 'Check the Leads in Bitrix.' });
    expect(copyForObject(copy('This Deal waits.'), 'deal').sentence).toBe('This Deal waits.');
  });

  it('the name "Incoming Deals" stays', () => {
    const out = copyForObject(reasonCopyFor('not_configured'), 'lead');
    expect(out.sentence).toContain('Incoming Deals');
    expect(out.repair).toContain('incoming Deals setup');
    expect(asRecords({ key: 'k', tone: 'warn', copy: copy('Incoming Deals is off, so no Bitrix Deal is copied.') }).copy.sentence).toBe('Incoming Deals is off, so no Bitrix record is copied.');
  });

  it('page-level problems say "record" for both writings', () => {
    const out = asRecords({ key: 'k', tone: 'warn', copy: copy('1 deal needs a person.', 'If Deals stay stopped, check Bitrix. Deals are kept.') }).copy;
    expect(out).toMatchObject({ sentence: '1 record needs a person.', repair: 'If records stay stopped, check Bitrix. Records are kept.' });
  });
});

describe('customer message status in a sentence (L2)', () => {
  it('leaves the reason out', () => {
    expect(messageStatusShort({ status: 'failed', skipReason: null, errorCode: 'invalid_number' })).toBe('failed');
    expect(messageStatusShort({ status: 'unknown', skipReason: null, errorCode: 'unknown_outcome' })).toBe('maybe not sent');
    expect(messageStatusShort({ status: 'skipped', skipReason: 'not_in_pilot', errorCode: null })).toBe('skipped');
    expect(messageStatusShort({ status: 'read', skipReason: null, errorCode: null })).toBe('read');
  });
});

describe('Flight words come from the app (L4)', () => {
  it('a known code uses the app’s words; an unknown one the database’s text', () => {
    const untyped = { code: 'in_progress', confirmed: 0, required: 0, text: 'In progress · flight details not typed yet' } as const;
    expect(flightStatusWords(untyped)).toBe(FLIGHT_STATUS_WORD.in_progress_untyped);
    expect(flightStatusWords({ ...untyped, confirmed: 1, required: 4 })).toBe('In progress · 1 of 4 tickets');
    expect(flightStatusWords({ ...untyped, code: 'new_code' as never })).toBe('In progress · flight details not typed yet');
    const html = renderToStaticMarkup(createElement(FlightStatusBadge as ComponentType<Record<string, unknown>>, { status: untyped }));
    expect(html).toContain('flight details missing');
    expect(html).not.toContain('not typed yet');
  });

  it('only the made-up name of an unnamed passenger changes', () => {
    expect(flightPassengerName('Traveller 12')).toBe('Passenger 12');
    expect(flightPassengerName('Sample Traveller A')).toBe('Sample Traveller A');
    expect(flightPassengerName('Traveller 2 Kumar')).toBe('Traveller 2 Kumar');
  });
});

describe('the screens use these helpers, never the words themselves', () => {
  it.each([
    ['src/views/visa/workspace.tsx', '{visaAddedAfterCompletionText(ws.addedAfterCompletion)}.', /\.replace\(\/\^1 /],
    ['src/views/customer-messages/deal-card.tsx', 'messageStatusShort(last!)', /label\.split\(/],
    ['src/views/flight/queue.tsx', 'flightStatusWords(f.status)', /: f\.status\.text\b/],
    ['src/views/flight/deal-flight-card.tsx', '.travellers.map(flightPassengerName)', /\.travellers\.join\(/],
    ['src/views/customer-messages/task-panels.tsx', 'flightPassengerName(s.passengerName)', /[^(]s\.passengerName\b/],
    ['src/views/settings/import-view.tsx', 'fields: [local.field]', /local\.(message\.)?startsWith\(/],
  ])('%s', (path, uses, old) => {
    expect(source(path)).toContain(uses);
    expect(source(path)).not.toMatch(old);
  });
});
