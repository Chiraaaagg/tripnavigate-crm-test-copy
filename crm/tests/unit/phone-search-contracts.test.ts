import { describe, expect, it } from 'vitest';
import { isFullMobile, normaliseMobile, normaliseSearchQuery, PHONE_SEARCH, queryShape } from '@/modules/search/contracts';
import { phoneSearchMessage, SEARCH_TEXT, searchMessage } from '@/modules/search/text';
import { WORKFLOW_SETTING_KEYS, WORKFLOW_SETTING_LABEL } from '@/modules/fulfilment/contracts';
import { WORKFLOW_SWITCH_KEYS } from '@/modules/access/settings-state';
import { SWITCH_WORDS } from '@/modules/settings/text';
import { switchReasonRule } from '@/modules/settings/reason';

/*
 * Phone search (phone-search-contract.md sections 3, 7.1 and 9; tests T-U-1
 * and T-U-8). Synthetic numbers only (9000000001 upward). The same input
 * table is used by the database helper test (authz.search_mobile, T-DB-1).
 */

const M = '9000000001';

/** Contract 3.1 / T-DB-1: inputs that are one mobile. */
const SAME_MOBILE = ['+91 90000 00001', '09000000001', '90000-00001', '(90000) 00001', '919000000001', '9000000001', '+91-90000-00001', '90000.00001'];

/** Contract 3.1 / T-DB-1: inputs that are no mobile. */
const NO_MOBILE: unknown[] = [
  '900000000', // 9 digits
  '90000000012', // 11 digits not starting 0
  '929000000001', // 12 digits not starting 91
  '5000000001', // starts with 5
  '0091 90000 00001', // 0091 is not supported
  '90000 0000a', // letters
  '9000000%01',
  '9000_000001',
  '',
  null,
  undefined,
  9000000001, // not a string
  '0 9 0 0 0 0 0 0 0 0 1', // 21 characters (database input bound 10 to 20)
];

describe('normaliseMobile (T-U-1, contract 3.1)', () => {
  it.each(SAME_MOBILE)('%j is the ten digits', (raw) => {
    expect(normaliseMobile(raw)).toBe(M);
    expect(isFullMobile(normaliseSearchQuery(raw))).toBe(true);
  });

  it.each(NO_MOBILE)('%j is no mobile', (raw) => {
    expect(normaliseMobile(raw)).toBeNull();
  });

  it('every first digit 6 to 9 is a mobile; 0 to 5 is not', () => {
    for (const d of '6789') expect(normaliseMobile(`${d}000000001`)).toBe(`${d}000000001`);
    for (const d of '012345') expect(normaliseMobile(`${d}000000001`)).toBeNull();
  });

  it('a leading 91 or 0 goes only when exactly ten digits follow', () => {
    expect(normaliseMobile('9191000000001')).toBeNull(); // 13 digits
    expect(normaliseMobile('919100000001')).toBe('9100000001');
    expect(normaliseMobile('00900000001')).toBeNull();
  });
});

describe('queryShape (T-U-1, contract 3.2)', () => {
  it('plain digits of length 1 to 7 are Bitrix numbers (text), as today', () => {
    for (let n = 1; n <= PHONE_SEARCH.maxPlainNumberDigits; n += 1) expect(queryShape('9'.repeat(n)), String(n)).toBe('text');
    expect(queryShape('10101')).toBe('text');
  });

  it('8 or 9 digits, and formatted partial numbers, are mobile_incomplete (never sent)', () => {
    expect(queryShape('90000000')).toBe('mobile_incomplete');
    expect(queryShape('900000000')).toBe('mobile_incomplete');
    expect(queryShape('90000 0000')).toBe('mobile_incomplete');
    expect(queryShape('+91')).toBe('mobile_incomplete');
    expect(queryShape('+91 9000')).toBe('mobile_incomplete');
  });

  it('ten or more digits that are no mobile are mobile_invalid (never sent)', () => {
    expect(queryShape('5000000001')).toBe('mobile_invalid');
    expect(queryShape('90000000012')).toBe('mobile_invalid');
    expect(queryShape('929000000001')).toBe('mobile_invalid');
    expect(queryShape('0000000000')).toBe('mobile_invalid');
  });

  it('a full mobile in any accepted form is mobile', () => {
    for (const raw of SAME_MOBILE) expect(queryShape(normaliseSearchQuery(raw)), raw).toBe('mobile');
  });

  it('references and words are text', () => {
    for (const q of ['BX-12', 'BXL-20202', 'Sharma family', 'Goa trip 2026', 'a@b.example', '9000000001a']) expect(queryShape(q), q).toBe('text');
  });

  it('isFullMobile agrees with queryShape', () => {
    for (const q of ['9000000001', '+91 90000 00001', '900000000', 'BX-12', '10101', '5000000001']) {
      expect(isFullMobile(q), q).toBe(queryShape(q) === 'mobile');
    }
  });
});

/** T-U-8: type level. No phone text takes a free string: only a noun, a count or a flag. */
type PhoneText = typeof SEARCH_TEXT.phone;
type PhoneTextArgs = { [K in keyof PhoneText]: PhoneText[K] extends (...args: infer A) => string ? A[number] : never }[keyof PhoneText];
const TAKES_FREE_STRING: string extends PhoneTextArgs ? true : false = false;

describe('phone texts (T-U-8, contract section 9)', () => {
  it('no phone text takes the number as an argument (type level)', () => {
    expect(TAKES_FREE_STRING).toBe(false);
  });

  it('a marker passed as every argument never comes back (runtime)', () => {
    const MARKER = '9000000099';
    const outputs: string[] = [];
    for (const [key, value] of Object.entries(SEARCH_TEXT.phone)) {
      if (typeof value === 'string') {
        outputs.push(value);
        continue;
      }
      const fn = value as (...args: unknown[]) => string;
      outputs.push(fn(MARKER, MARKER), fn(Number(MARKER), MARKER), fn('deals', true), fn('leads', false), fn(3, true));
      expect(typeof fn(MARKER), key).toBe('string');
    }
    outputs.push(searchMessage('deal', 'rate_limited', Number(MARKER)), searchMessage('lead', 'rate_limited', MARKER as never));
    for (const code of ['switched_off', 'rate_limited', 'invalid_number', 'not_installed', 'not_authorized', 'unexpected'] as const) {
      outputs.push(phoneSearchMessage(code, Number(MARKER)));
    }
    for (const text of outputs) {
      expect(text).not.toContain(MARKER);
      expect(text).not.toMatch(/\d{6,}/);
    }
  });

  it('frozen words', () => {
    const t = SEARCH_TEXT.phone;
    expect(t.findLabel).toBe('Search');
    expect(t.findHint).toBe('Reference, Bitrix number, customer and trip, or a full mobile number.');
    expect(t.findKeys).toBe('Arrow keys move, Enter opens.');
    expect(t.listHint('deals')).toBe(
      'Searches all deals you can see, not just this page, by reference, Bitrix number, Customer and trip, or a full mobile number. Not by e-mail.',
    );
    expect(t.listHint('leads')).toContain('Searches all leads you can see');
    expect(t.incomplete).toBe('Type the full 10-digit mobile number.');
    expect(t.invalid).toBe('This is not a 10-digit Indian mobile number. Check the digits.');
    expect(t.matched).toBe('Matched by mobile number');
    expect(t.caption('deals')).toBe('Deals matched by mobile number');
    expect(t.caption('leads')).toBe('Leads matched by mobile number');
    expect(t.found(1, false)).toBe('1 match by mobile number.');
    expect(t.found(4, false)).toBe('4 matches by mobile number.');
    expect(t.found(20, true)).toBe('Showing the first 20 matches by mobile number.');
    expect(t.noResultsTitle('deals')).toBe('No deal you can see has this mobile number.');
    expect(t.noResultsTitle('leads')).toBe('No lead you can see has this mobile number.');
    expect(t.noResultsTitleFind).toBe('Nothing you can see has this mobile number.');
    expect(t.noResultsBody).toBe(
      'Search checks the full number against booking, quotation and WhatsApp contacts, and Leads in Bitrix. Check the number, or find it in Bitrix.',
    );
    expect(t.leadsUnavailable).toBe('Leads could not be checked in Bitrix just now. Try again in a minute.');
    expect(t.rateLimited(1)).toBe('Too many searches by mobile number. Try again in about 1 minute.');
    expect(t.rateLimited(21)).toBe('Too many searches by mobile number. Try again in about 21 minutes.');
    expect(t.billToHint).toBe('Name, company, full phone number or GSTIN. Type 2 letters.');
  });

  it('refusal messages: rate_limited is PH-7, invalid_number is MI-2, the rest reuse today\'s words', () => {
    expect(searchMessage('deal', 'rate_limited', 21)).toBe(SEARCH_TEXT.phone.rateLimited(21));
    expect(phoneSearchMessage('rate_limited', 1)).toBe(SEARCH_TEXT.phone.rateLimited(1));
    expect(phoneSearchMessage('invalid_number')).toBe(SEARCH_TEXT.phone.invalid);
    expect(phoneSearchMessage('unexpected')).toBe(SEARCH_TEXT.failed);
    // Today's words are unchanged.
    expect(searchMessage('lead', 'too_short')).toBe(SEARCH_TEXT.tooShort);
    expect(searchMessage('deal', 'unexpected')).toBe(SEARCH_TEXT.failed);
    expect(SEARCH_TEXT.hint('deals')).toBe(
      'Searches all deals you can see, not just this page, by reference, Bitrix number or Customer and trip. Not by phone or e-mail.',
    );
    expect(SEARCH_TEXT.placeholder).toBe('Reference, Bitrix number, customer or trip');
  });
});

describe('Settings › Features: the phone_search switch row (contract section 9, ST-1 to ST-3)', () => {
  it('is the seventh workflow switch, with the frozen words and an optional reason', () => {
    expect(WORKFLOW_SETTING_KEYS).toContain('phone_search');
    // Seventh; staff walkthrough (20261211000300) follows it.
    expect(WORKFLOW_SWITCH_KEYS.indexOf('phone_search')).toBe(6);
    expect(SWITCH_WORDS.phone_search.title).toBe('Search by mobile number');
    expect(SWITCH_WORDS.phone_search.on).toBe(
      "Everyone can find a Deal or Lead by typing a customer's full 10-digit mobile number. A person only gets records they can already open, and the number is never shown. Lead numbers are checked in Bitrix at search time (read only). Each person can make 30 such searches an hour. Searches are counted, never the number.",
    );
    expect(SWITCH_WORDS.phone_search.off).toBe('Search works by reference, Bitrix number and Customer and trip only, as before.');
    expect(WORKFLOW_SETTING_LABEL.phone_search.title).toBe(SWITCH_WORDS.phone_search.title);
    expect(WORKFLOW_SETTING_LABEL.phone_search.detail).toMatch(/^On: .*Off: /);
    expect(switchReasonRule('phone_search')).toBe('optional');
  });
});
