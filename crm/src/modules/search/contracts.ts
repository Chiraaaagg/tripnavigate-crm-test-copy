import type { DealListRowModel, LeadListRowModel } from '@/modules/deals/list-model';

/*
 * Batch 5 Step 0 (frozen contract, 23 October 2026). Search across Leads and
 * Deals (contracts.md section E; plan.md DEC-58).
 *
 * - Scope: everything the person may already see in that list, and no more.
 *   The database read `crm_search` runs as the caller (security invoker), so
 *   the existing list policies decide what can match.
 * - Fields: reference (BX-<n>, BXL-<n>) and the plain Bitrix number, exact or
 *   prefix from 2 characters; title "contains" from 3 characters. Mobile
 *   numbers only through the phone search of phone-search-contract.md (a full
 *   10-digit Indian mobile, exact match, behind the phone_search switch).
 *   E-mails never.
 * - Privacy: the search words travel only in a POST body (a server action),
 *   never in an address, a log line, an audit row or analytics.
 * - Results reuse the list row models, so a found row looks exactly like the
 *   same row in the list. Filter chips do not apply to search results.
 *
 * Types, constants and pure functions only; nothing here reads or writes.
 */

export type SearchKind = 'lead' | 'deal';

export const SEARCH_LIMITS = {
  /** Longer input is cut to this length before it reaches the database. */
  maxLength: 60,
  /** Shortest search: a reference or Bitrix number prefix. */
  minLength: 2,
  /** Shortest search that also matches titles. */
  minTitleLength: 3,
  /** Results per "Show more" step. */
  pageSize: 20,
} as const;

/** Form field names posted by the search box. */
export const SEARCH_FIELD = {
  query: 'q',
  kind: 'kind',
  /** Opaque continuation cursor from the previous result, or absent for the first page. */
  after: 'after',
} as const;

/** Atlas's parsed database result (one kind per call). `nextAfter` is opaque to the screen. */
export interface SearchHitRecord {
  kind: SearchKind;
  id: string;
  reference: string;
}

export interface SearchPageRecord {
  hits: SearchHitRecord[];
  nextAfter: string | null;
}

export type SearchErrorCode =
  /** Fewer than SEARCH_LIMITS.minLength characters after trimming. Never reaches the database. */
  | 'too_short'
  /** The database has no crm_search yet (older database). */
  | 'not_installed'
  /** The person may not use this list at all (for example Purchase on Leads). */
  | 'not_authorized'
  | 'unexpected'
  /** Phone search only: 30 searches in the last hour. */
  | 'rate_limited';

/*
 * ok branches carry matchedBy; Leads also leadCheck. For matchedBy 'phone':
 * query is '' (the number is never echoed), nextAfter is null, titlesSearched
 * is false, and `more` says whether more than PHONE_SEARCH.maxHits matched.
 * For matchedBy 'text': `more` equals nextAfter !== null and leadCheck is
 * 'not_needed'. In every refused result of a phone search query is ''.
 */
export type LeadSearchResult =
  | {
      ok: true;
      kind: 'lead';
      query: string;
      rows: LeadListRowModel[];
      nextAfter: string | null;
      titlesSearched: boolean;
      matchedBy: SearchMatchedBy;
      more: boolean;
      leadCheck: LeadCheck;
    }
  | { ok: false; kind: 'lead'; query: string; code: SearchErrorCode; message: string; retryAfterMinutes?: number };

export type DealSearchResult =
  | {
      ok: true;
      kind: 'deal';
      query: string;
      rows: DealListRowModel[];
      nextAfter: string | null;
      titlesSearched: boolean;
      matchedBy: SearchMatchedBy;
      more: boolean;
    }
  | { ok: false; kind: 'deal'; query: string; code: SearchErrorCode; message: string; retryAfterMinutes?: number };

export type ListSearchResult = LeadSearchResult | DealSearchResult;

/*
 * Phone search (phone-search-contract.md, sections 3, 7.1 and 10; owner
 * answers 28 November 2026). A full 10-digit Indian mobile, exact match,
 * behind the phone_search switch. The number travels only in a POST body
 * (the server action's `q` field, the rpc body, the Bitrix JSON body) and is
 * never echoed in a reply, shown outside the person's own input field, logged
 * or stored.
 */

/** Phone search limits (contract phone-search-contract.md). */
export const PHONE_SEARCH = {
  /** Rows per kind; one number never needs "Show more". */
  maxHits: 20,
  /** Accepted searches per person per hour (enforced by the database). */
  perHour: 30,
  /** Longest wait for the Bitrix Lead look-up. */
  bitrixTimeoutMs: 3000,
  /** Plain digit strings up to this length are Bitrix numbers, never phone attempts. */
  maxPlainNumberDigits: 7,
} as const;

export type PhoneSearchKind = SearchKind | 'all';
export type SearchMatchedBy = 'text' | 'phone';
/** checked: Bitrix answered. unavailable: Bitrix could not be asked or did not answer in time. not_needed: no Bitrix look-up applies. */
export type LeadCheck = 'checked' | 'unavailable' | 'not_needed';
export type QueryShape = 'text' | 'mobile' | 'mobile_incomplete' | 'mobile_invalid';

/** One call for the find box: both kinds, one count. */
export type PhoneSearchResult =
  | { ok: true; deals: DealListRowModel[]; leads: LeadListRowModel[]; moreDeals: boolean; moreLeads: boolean; leadCheck: LeadCheck }
  | {
      ok: false;
      code: 'switched_off' | 'rate_limited' | 'invalid_number' | 'not_installed' | 'not_authorized' | 'unexpected';
      message: string;
      retryAfterMinutes?: number;
    };

const MOBILE = /^[6-9][0-9]{9}$/;
/** Same input bounds as the database helper authz.search_mobile (10 to 20 characters). */
const MOBILE_INPUT_MIN = 10;
const MOBILE_INPUT_MAX = 20;

/**
 * The ten digits of a full Indian mobile, or null (contract section 3.1; the
 * same rule as the database helper authz.search_mobile):
 *   1. after normalising, the input is 10 to 20 characters and phone-like
 *      (digits, space, + - ( ) . and at least one digit);
 *   2. every non-digit is removed;
 *   3. a leading 91 or 0 is removed only when exactly ten digits follow;
 *   4. the result must be ^[6-9][0-9]{9}$.
 */
export function normaliseMobile(raw: unknown): string | null {
  const query = normaliseSearchQuery(raw);
  const length = searchQueryLength(query);
  if (length < MOBILE_INPUT_MIN || length > MOBILE_INPUT_MAX || !isPhoneLike(query)) return null;
  // Same expression as authz.prefill_mobile / authz.search_mobile.
  const digits = query.replace(/[^0-9]/g, '').replace(/^(91|0)(?=[0-9]{10}$)/, '');
  return MOBILE.test(digits) ? digits : null;
}

/** True when the query is a full 10-digit Indian mobile (normaliseMobile(query) !== null). */
export function isFullMobile(query: string): boolean {
  return normaliseMobile(query) !== null;
}

/**
 * What a query is (contract section 3.2; consulted only when the switch is On).
 * Input is a normalised query (normaliseSearchQuery).
 *   text               not phone-like, or plain digits only of length 1 to 7 (a Bitrix number, as today)
 *   mobile             phone-like and a full mobile: the phone search
 *   mobile_incomplete  phone-like, not text, no mobile, fewer than 10 digits: not sent
 *   mobile_invalid     phone-like, not text, no mobile, 10 or more digits: not sent
 */
export function queryShape(query: string): QueryShape {
  if (!isPhoneLike(query)) return 'text';
  if (/^[0-9]+$/.test(query) && query.length <= PHONE_SEARCH.maxPlainNumberDigits) return 'text';
  if (normaliseMobile(query) !== null) return 'mobile';
  return query.replace(/[^0-9]/g, '').length < 10 ? 'mobile_incomplete' : 'mobile_invalid';
}

/** Length in characters (code points), as the database counts it, not UTF-16 units. */
export function searchQueryLength(query: string): number {
  return Array.from(query).length;
}

/**
 * Trim, collapse inner spaces and cut to the maximum length. The cut counts
 * characters, as the database does, so it never splits a character in two
 * (Echo-A L3).
 */
export function normaliseSearchQuery(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return Array.from(raw.replace(/\s+/g, ' ').trim()).slice(0, SEARCH_LIMITS.maxLength).join('').trim();
}

/** Only digits and phone punctuation (space + - ( ) .), with at least one digit: a possible phone number. */
export function isPhoneLike(query: string): boolean {
  return /^[0-9 +().-]+$/.test(query) && /[0-9]/.test(query);
}

/**
 * True when the query is long enough to also match titles (2 characters match
 * references only). Phone-like queries (digits with spaces, +, -, brackets or
 * dots) and anything with "@" never match titles, so a mobile number or e-mail typed into a Bitrix title is never
 * searchable (contracts E.4; Echo-A L1). The database applies the same rule.
 */
export function searchesTitles(query: string): boolean {
  if (isPhoneLike(query) || query.includes('@')) return false;
  return searchQueryLength(query) >= SEARCH_LIMITS.minTitleLength;
}
