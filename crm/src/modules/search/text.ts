import { isPhoneLike, PHONE_SEARCH, type SearchErrorCode, type SearchKind, SEARCH_LIMITS, searchQueryLength } from './contracts';

/*
 * Batch 5 search: every word the search box and the search actions use, in
 * one place (contracts.md §E; Mercury's final words, mercury-redesign-batch5.md
 * DA-300 to DA-315 and DA-319; copy-catalogue §16.15). The server's refusal
 * `message` (searchMessage) and the screen (SEARCH_TEXT, re-exported by
 * src/views/list-search-text.ts) derive from the same strings, so they cannot
 * drift. Plain words and pure functions only: safe for the browser bundle.
 * No message ever contains the search words, except the on-screen echo of
 * “{q}”, which is the person's own words in their own page (never an address).
 * Phone search words (SEARCH_TEXT.phone, phone-search-contract.md section 9)
 * never contain the number: no message takes it as an argument.
 */

export type SearchNoun = 'leads' | 'deals';

const ONE: Record<SearchNoun, string> = { leads: 'lead', deals: 'deal' };
const CAPITAL: Record<SearchNoun, string> = { leads: 'Leads', deals: 'Deals' };
/** Looked up, never interpolated as given, so a phone text can only ever say "leads" or "deals". */
const PLURAL: Record<SearchNoun, string> = { leads: 'leads', deals: 'deals' };
const NOUN: Record<SearchKind, SearchNoun> = { lead: 'leads', deal: 'deals' };

/**
 * Why only references and Bitrix numbers were searched (titlesSearched false):
 * too short (2 characters), digits only, or an "@" (contracts E.4, Echo-A L1).
 */
function referencesOnlyReason(query: string): 'short' | 'number' | 'at' {
  if (isPhoneLike(query) && searchQueryLength(query) >= SEARCH_LIMITS.minTitleLength) return 'number';
  if (query.includes('@')) return 'at';
  return 'short';
}

const TOO_SHORT = 'Type at least 2 characters to search.';
const NOT_INSTALLED = (noun: SearchNoun) => `Searching all ${noun} is not installed in this CRM yet.`;
const NOT_AUTHORIZED = (noun: SearchNoun) => `Not searched: your access does not include the ${noun} list. If you need it, ask your admin.`;
const FAILED = 'Search did not finish. Nothing was changed. Your words are still in the box, so you can try again.';

/** A whole number between min and max for a phone text; anything else (never a typed value) becomes min. */
function wholeIn(value: unknown, min: number, max: number): number {
  return typeof value === 'number' && Number.isInteger(value) ? Math.min(max, Math.max(min, value)) : min;
}

/** Most phone matches one screen shows (Deals plus Leads in the find box). */
const MAX_PHONE_MATCHES = PHONE_SEARCH.maxHits * 2;
/** The database's hour window, in whole minutes. */
const MAX_RETRY_MINUTES = 60;

/** MI-2. */
const PHONE_INVALID = 'This is not a 10-digit Indian mobile number. Check the digits.';

/** PH-7 (n = 1: "about 1 minute"). */
function phoneRateLimited(minutes: number): string {
  const n = wholeIn(minutes, 1, MAX_RETRY_MINUTES);
  return `Too many searches by mobile number. Try again in about ${n === 1 ? '1 minute' : `${n} minutes`}.`;
}

/**
 * Phone search words, exact and frozen (phone-search-contract.md section 9).
 * Ids in the comments are the contract's. Settings texts (ST-1 to ST-3) live
 * in src/modules/settings/text.ts.
 */
const PHONE_TEXT = {
  /** QS-1: find box, visible field label. */
  findLabel: 'Search',
  /** QS-2: find box hint (switch On). */
  findHint: 'Reference, Bitrix number, customer and trip, or a full mobile number.',
  /** QS-3: find box keyboard line. */
  findKeys: 'Arrow keys move, Enter opens.',
  /** LS-1: Deals / Leads list hint (switch On). */
  listHint: (noun: SearchNoun) =>
    `Searches all ${PLURAL[noun]} you can see, not just this page, by reference, Bitrix number, Customer and trip, or a full mobile number. Not by e-mail.`,
  /** MI-1: number not complete. */
  incomplete: 'Type the full 10-digit mobile number.',
  /** MI-2: ten or more digits that are not a mobile. */
  invalid: PHONE_INVALID,
  /** PH-1: find box, line above phone results. */
  matched: 'Matched by mobile number',
  /** PH-2: list results table caption. */
  caption: (noun: SearchNoun) => `${CAPITAL[noun]} matched by mobile number`,
  /** PH-3: count line and polite announcement; `more` when more than PHONE_SEARCH.maxHits matched. */
  found: (n: number, more: boolean) => {
    const count = wholeIn(n, 0, MAX_PHONE_MATCHES);
    if (more) return `Showing the first ${count} matches by mobile number.`;
    return count === 1 ? '1 match by mobile number.' : `${count} matches by mobile number.`;
  },
  /** PH-4, lists: no result, heading. */
  noResultsTitle: (noun: SearchNoun) => `No ${ONE[noun]} you can see has this mobile number.`,
  /** PH-4, find box: no result, heading. */
  noResultsTitleFind: 'Nothing you can see has this mobile number.',
  /** PH-5: no result, body. */
  noResultsBody:
    'Search checks the full number against booking, quotation and WhatsApp contacts, and Leads in Bitrix. Check the number, or find it in Bitrix.',
  /** PH-6: Bitrix not reachable (one line). */
  leadsUnavailable: 'Leads could not be checked in Bitrix just now. Try again in a minute.',
  /** PH-7: limit reached; minutes = PhoneSearchResult / list result retryAfterMinutes. */
  rateLimited: phoneRateLimited,
  /** BT-1: Bill To picker hint. */
  billToHint: 'Name, company, full phone number or GSTIN. Type 2 letters.',
} as const;

/** DA-305 and its two variants. */
function referencesOnly(query: string): string {
  switch (referencesOnlyReason(query)) {
    case 'number':
      // DA-320 (lead ruling 23 Oct, Echo-A L1): digits never search titles at any length.
      return 'Numbers search references and Bitrix numbers only.';
    case 'at':
      // DA-321 (lead ruling 23 Oct, Echo-A L1): "@" queries never search titles.
      return 'Words with “@” search references and Bitrix numbers only. E-mails are not searched.';
    case 'short':
      return 'Two characters search references and Bitrix numbers only. Type 3 or more to also search Customer and trip.';
  }
}

export const SEARCH_TEXT = {
  /** DA-300. */
  label: (noun: SearchNoun) => `Search ${noun}`,
  /** DA-301. */
  placeholder: 'Reference, Bitrix number, customer or trip',
  /** DA-302: visible, linked by aria-describedby. */
  hint: (noun: SearchNoun) => `Searches all ${noun} you can see, not just this page, by reference, Bitrix number or Customer and trip. Not by phone or e-mail.`,
  /** DA-303. */
  submit: 'Search',
  submitting: 'Searching…',
  /** DA-306 (status region). */
  searching: (noun: SearchNoun) => `Searching ${noun}…`,
  /** DA-304. */
  tooShort: TOO_SHORT,
  /** DA-307. */
  resultsHeading: 'Search results',
  caption: (query: string, noun: SearchNoun) => `${CAPITAL[noun]} matching “${query}”`,
  found: (n: number, query: string, more: boolean) =>
    more ? `Showing ${n} matches for “${query}”. More are available.` : n === 1 ? `1 match for “${query}”.` : `${n} matches for “${query}”.`,
  /** DA-308: the second sentence only when a filter other than All is chosen (it stays in the address, so it really comes back). */
  filtersNote: (filterActive: boolean) =>
    filterActive ? 'Filters do not apply to search results. Your filter comes back when you clear search.' : 'Filters do not apply to search results.',
  /** DA-319 (Deals only: search results carry no service summary). */
  dealsNoServices: 'Services and progress are not shown in search results. Open the deal to see them.',
  /** DA-305, DA-320 (numbers), DA-321 ("@"): shown when titlesSearched is false. */
  referencesOnly,
  /** DA-310 and DA-322, split into the empty-state heading (first sentence) and its text (the rest). */
  noResultsTitle: (query: string, noun: SearchNoun, titlesSearched: boolean) =>
    titlesSearched ? `No ${ONE[noun]} you can see matches “${query}”.` : `No ${ONE[noun]} you can see has a reference or Bitrix number starting with “${query}”.`,
  noResultsBody: (query: string, noun: SearchNoun, titlesSearched: boolean) => {
    if (titlesSearched) return `Search checks the reference, Bitrix number and Customer and trip only. Check the spelling, or find the ${ONE[noun]} in Bitrix.`;
    if (referencesOnlyReason(query) === 'short') return `Type 3 or more characters to also search Customer and trip, or find the ${ONE[noun]} in Bitrix.`;
    // DA-322 (lead ruling 23 Oct, Echo-A L1): numbers and "@" never search Customer and trip, at any length.
    return `${referencesOnly(query)} Check the reference, or find the ${ONE[noun]} in Bitrix.`;
  },
  /** DA-309. */
  showMore: (noun: SearchNoun) => `Show more ${noun}`,
  showingMore: 'Loading more…',
  moreFailed: (noun: SearchNoun) => `More matches could not be loaded. The matches above are unchanged. Try Show more ${noun} again.`,
  /** DA-314. */
  clear: 'Clear search',
  cleared: 'Search cleared. The list is shown again.',
  /** DA-311: honest fallback to today's page-only search (DA-100, DA-101a, DA-102). */
  notInstalled: (noun: SearchNoun) => `${NOT_INSTALLED(noun)} This box searches this page only.`,
  /** DA-312. */
  notAuthorized: NOT_AUTHORIZED,
  /** DA-313. */
  failed: FAILED,
  /** Phone search (phone-search-contract.md section 9). */
  phone: PHONE_TEXT,
} as const;

/**
 * The plain message a refused search carries (DA-304, DA-311 first sentence,
 * DA-312, DA-313; phone search: PH-7 for rate_limited, with the minutes).
 */
export function searchMessage(kind: SearchKind, code: SearchErrorCode, retryAfterMinutes?: number): string {
  switch (code) {
    case 'too_short':
      return TOO_SHORT;
    case 'not_installed':
      return NOT_INSTALLED(NOUN[kind]);
    case 'not_authorized':
      return NOT_AUTHORIZED(NOUN[kind]);
    case 'unexpected':
      return FAILED;
    case 'rate_limited':
      return phoneRateLimited(retryAfterMinutes ?? MAX_RETRY_MINUTES);
  }
}

export type PhoneSearchRefusalCode = 'switched_off' | 'rate_limited' | 'invalid_number' | 'not_installed' | 'not_authorized' | 'unexpected';

/**
 * The message of a refused find-box phone search (PhoneSearchResult). The
 * find box falls back to today's search on switched_off and not_installed, so
 * those reuse today's Deals wording (every staff member has the Deals list).
 */
export function phoneSearchMessage(code: PhoneSearchRefusalCode, retryAfterMinutes?: number): string {
  switch (code) {
    case 'rate_limited':
      return phoneRateLimited(retryAfterMinutes ?? MAX_RETRY_MINUTES);
    case 'invalid_number':
      return PHONE_INVALID;
    case 'switched_off':
    case 'not_installed':
      return NOT_INSTALLED('deals');
    case 'not_authorized':
      return NOT_AUTHORIZED('deals');
    case 'unexpected':
      return FAILED;
  }
}
