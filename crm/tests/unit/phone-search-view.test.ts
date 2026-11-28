import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PhoneSearchFlagProvider, usePhoneSearchEnabled } from '@/components/ui/phone-search-flag';
import type { LeadListFilter, ListFiltersVM, ListPagerVM } from '@/modules/deals/workspace-contract';
import { SEARCH_TEXT } from '@/modules/search/text';
import { type LeadListRowVM, LeadsListScreen } from '@/views/lead-views';
import { SEARCH_TEXT as VIEW_SEARCH_TEXT } from '@/views/list-search-text';

/**
 * Phone search, screen side (phone-search-contract.md sections 7.3, 8, 9 and
 * 10; P3). The switch provider, the words the screens use, the field
 * attributes, the Bill To hint (T-E-9), and the privacy rules the screens
 * must keep (nothing in storage, no logging, no address built from the
 * words). Behaviour in the browser: tests/e2e/phone-search.e2e.ts.
 */

const src = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const read = (path: string) => readFileSync(resolve(src, path), 'utf8');

const SCREEN_FILES = ['components/ui/quick-search.tsx', 'components/ui/phone-search-flag.tsx', 'views/list-search.tsx', 'views/list-search-text.ts'];

function FlagProbe() {
  return createElement('output', null, usePhoneSearchEnabled() ? 'on' : 'off');
}

const lead: LeadListRowVM = {
  id: 'l1',
  reference: 'BXL-9100',
  title: 'Sample Customer A · Goa beach week',
  status: { code: 'NEW', name: null, labelState: 'switched_off' },
  source: { code: 'WEB', name: 'Website', labelState: 'named' },
  owner: { kind: 'you' },
  branchName: 'Delhi',
  createdInBitrixAt: '2026-10-01T06:00:00Z',
  late: false,
  details: { sourceLeadId: '9100', lastCheckedAt: '2026-10-23T05:00:00Z', relation: 'owner' },
};
const pager: ListPagerVM = { from: 1, to: 1, total: 1, previousHref: null, nextHref: null };
const filters: ListFiltersVM<LeadListFilter> = {
  chips: [{ filter: 'all', label: 'All', count: 1, href: '/app/leads', current: true }],
  scopeText: 'Counts include all pages.',
};
const leadSearch = async () => ({
  ok: true as const,
  kind: 'lead' as const,
  query: '',
  rows: [lead],
  nextAfter: null,
  titlesSearched: false,
  matchedBy: 'phone' as const,
  more: false,
  leadCheck: 'checked' as const,
});

describe('phone search switch provider (contract 7.3)', () => {
  it('is Off without a provider and follows the provider', () => {
    expect(renderToStaticMarkup(createElement(FlagProbe))).toBe('<output>off</output>');
    expect(renderToStaticMarkup(createElement(PhoneSearchFlagProvider, { enabled: true, children: createElement(FlagProbe) }))).toBe('<output>on</output>');
    expect(renderToStaticMarkup(createElement(PhoneSearchFlagProvider, { enabled: false, children: createElement(FlagProbe) }))).toBe('<output>off</output>');
  });

  it('carries a yes/no only', () => {
    const flag = read('components/ui/phone-search-flag.tsx');
    expect(flag.startsWith("'use client';")).toBe(true);
    expect(flag).toMatch(/createContext\(false\)/);
    expect(flag).not.toMatch(/mobile:|phone:|number:/);
  });

  it('switch On does not change the list without script: no box, the list as before', () => {
    const html = renderToStaticMarkup(
      createElement(
        PhoneSearchFlagProvider,
        // children in the props object: the provider's props require them (createElement's typing).
        { enabled: true, children: createElement(LeadsListScreen, { rows: [lead], filters, freshness: { state: 'unknown' }, pager, search: leadSearch }) },
      ),
    );
    expect(html).toContain('id="leads-table"');
    expect(html).toContain('data-search-state="no-script"');
    expect(html).not.toMatch(/type="search"/);
  });
});

describe('words the screens use (contract section 9, exact)', () => {
  const P = SEARCH_TEXT.phone;

  it('find box: QS-1 to QS-3, and today\'s sentence kept for switch Off', () => {
    expect(P.findLabel).toBe('Search');
    expect(P.findHint).toBe('Reference, Bitrix number, customer and trip, or a full mobile number.');
    expect(P.findKeys).toBe('Arrow keys move, Enter opens.');
    // C12 splits today's hint from its keyboard line; read together they are today's words.
    const qs = read('components/ui/quick-search.tsx');
    const off = qs.match(/const TEXT_HINT = '([^']+)';/)?.[1];
    expect(`${off} ${P.findKeys}`).toBe('By reference, Bitrix number, or customer and trip. Not by phone or e-mail. Arrow keys move, Enter opens.');
  });

  it('lists: LS-1 On, today\'s hint Off; the views read the one source', () => {
    expect(P.listHint('deals')).toBe(
      'Searches all deals you can see, not just this page, by reference, Bitrix number, Customer and trip, or a full mobile number. Not by e-mail.',
    );
    expect(VIEW_SEARCH_TEXT).toBe(SEARCH_TEXT);
    expect(SEARCH_TEXT.hint('leads')).toBe('Searches all leads you can see, not just this page, by reference, Bitrix number or Customer and trip. Not by phone or e-mail.');
    expect(SEARCH_TEXT.placeholder).toBe('Reference, Bitrix number, customer or trip');
  });

  it('MI and PH texts', () => {
    expect(P.incomplete).toBe('Type the full 10-digit mobile number.');
    expect(P.invalid).toBe('This is not a 10-digit Indian mobile number. Check the digits.');
    expect(P.matched).toBe('Matched by mobile number');
    expect(P.caption('leads')).toBe('Leads matched by mobile number');
    expect([P.found(1, false), P.found(3, false), P.found(20, true)]).toEqual([
      '1 match by mobile number.',
      '3 matches by mobile number.',
      'Showing the first 20 matches by mobile number.',
    ]);
    expect(P.noResultsTitle('deals')).toBe('No deal you can see has this mobile number.');
    expect(P.noResultsTitleFind).toBe('Nothing you can see has this mobile number.');
    expect(P.noResultsBody).toBe(
      'Search checks the full number against booking, quotation and WhatsApp contacts, and Leads in Bitrix. Check the number, or find it in Bitrix.',
    );
    expect(P.leadsUnavailable).toBe('Leads could not be checked in Bitrix just now. Try again in a minute.');
    expect(P.rateLimited(21)).toBe('Too many searches by mobile number. Try again in about 21 minutes.');
    expect(P.rateLimited(1)).toBe('Too many searches by mobile number. Try again in about 1 minute.');
  });

  it('the screens print phone results only through the phone words, never the query', () => {
    const qs = read('components/ui/quick-search.tsx');
    const list = read('views/list-search.tsx');
    // Phone results keep an empty query in the list view (the number stays only in the field).
    expect(list).toMatch(/matchedBy === 'phone'\) \{[^]*?query: '',/);
    // Every phone word call takes a noun, a count or minutes, never the words typed.
    for (const file of [qs, list]) {
      for (const call of file.matchAll(/\b(?:PHONE|SEARCH_TEXT\.phone)\.(\w+)\(([^)]*)\)/g)) {
        expect(call[2], `${call[1]}(${call[2]})`).not.toMatch(/query|\bq\b|words|value/);
      }
    }
  });
});

describe('Bill To picker hint (BT-1, T-E-9)', () => {
  it('says full phone number, the one string changed', () => {
    expect(SEARCH_TEXT.phone.billToHint).toBe('Name, company, full phone number or GSTIN. Type 2 letters.');
    const billTo = read('views/booking-form/bill-to-parties.tsx');
    expect(billTo).toContain(SEARCH_TEXT.phone.billToHint);
    expect(billTo).not.toContain('Name, company, phone or GSTIN. Type 2 letters.');
  });
});

describe('field attributes (contract 8.1)', () => {
  it('both boxes: search type, no autocomplete, search keyboard, no spelling or capital help', () => {
    for (const file of ['components/ui/quick-search.tsx', 'views/list-search.tsx']) {
      const text = read(file);
      for (const attr of ['type="search"', 'autoComplete="off"', 'inputMode="search"', 'spellCheck={false}', 'autoCorrect="off"', 'autoCapitalize="off"']) {
        expect(text, `${file} ${attr}`).toContain(attr);
      }
    }
  });

  it('find box: a visible label (C12), the hint and keyboard line linked to the field', () => {
    const qs = read('components/ui/quick-search.tsx');
    expect(qs).toMatch(/<label htmlFor=\{inputId\} className="text-sm font-semibold text-ink">\s*\{PHONE\.findLabel\}/);
    expect(qs).not.toMatch(/<label htmlFor=\{inputId\} className="sr-only"/);
    expect(qs).toMatch(/aria-describedby=\{mobileHint \? `\$\{mobileHintId\} \$\{hintId\} \$\{keysId\}` : `\$\{hintId\} \$\{keysId\}`\}/);
    expect(qs).toMatch(/invalid=\{mobileHint !== null\}/);
  });
});

describe('privacy on the screens (contract section 10)', () => {
  it('no logging, no browser storage, no address built from the words', () => {
    for (const file of SCREEN_FILES) {
      const text = read(file);
      expect(text, file).not.toMatch(/\bconsole\./);
      expect(text, file).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie|caches\.|serviceWorker/);
      expect(text, file).not.toMatch(/\bredirect\(/);
      expect(text, file).not.toMatch(/router\.(push|replace)\((?!hit\.href\))/);
      expect(text, file).not.toMatch(/history\.(push|replace)State/);
      expect(text, file).not.toMatch(/searchParams|URLSearchParams/);
    }
  });

  it('the client bundle stays free of server-only modules', () => {
    for (const file of SCREEN_FILES) {
      const imports = [...read(file).matchAll(/^import[^;]*?from '([^']+)'/gms)].map((m) => m[1]!);
      for (const spec of imports) expect(spec, `${file} imports ${spec}`).not.toMatch(/zod|server-only|\/server\/|supabase|next\/headers|integration/);
    }
  });

  it('switch Off never consults the number rules', () => {
    // queryShape runs only behind the switch in both boxes (contract 8.2).
    expect(read('components/ui/quick-search.tsx')).toMatch(/const shape = phoneOn \? queryShape\(q\) : 'text';/);
    expect(read('views/list-search.tsx')).toMatch(/const shape = phoneOn && normalised !== '' \? queryShape\(normalised\) : 'text';/);
  });
});
