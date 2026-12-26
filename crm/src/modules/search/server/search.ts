import 'server-only';
import { type DealListRowModel, type LeadListRowModel, toDealListRow } from '@/modules/deals/list-model';
import { listVisibleDealsByIds, loadBitrixNameLookup } from '@/modules/deals/server/queries';
import type { StaffContext } from '@/modules/identity/server/session';
import { leadAccessDenied, loadLeadRowsByIds, NO_PERMISSION } from '@/modules/leads/server/queries';
import {
  type DealSearchResult,
  type LeadCheck,
  type LeadSearchResult,
  normaliseMobile,
  normaliseSearchQuery,
  PHONE_SEARCH,
  type PhoneSearchResult,
  SEARCH_FIELD,
  SEARCH_LIMITS,
  type SearchErrorCode,
  type SearchHitRecord,
  type SearchKind,
  searchQueryLength,
} from '../contracts';
import { phoneSearchMessage, searchMessage } from '../text';
import { runCrmSearch } from './crm-search';
import { type PhoneSearchOutcome, runPhoneSearch } from './crm-search-phone';
import { lookupLeadsByMobile } from './lead-phone-lookup';

/*
 * Batch 5 search (contracts.md §E, DEC-58). The steps behind the server
 * actions, kept out of the 'use server' file so they can be tested with a
 * fake session client:
 *
 *   1. authorization first: Purchase (anywhere) and role-less viewers get
 *      not_authorized on Leads without any query, as on the Leads page;
 *   2. the words are normalised; fewer than 2 characters is too_short and
 *      never reaches the database;
 *   3. phone search (phone-search-contract.md 7.2): a full 10-digit mobile
 *      goes to public.crm_search_phone under the person's own session, which
 *      checks the switch, counts the search and applies the open rules.
 *      Switched off or not installed: today's search below, unchanged;
 *   4. crm_search runs as the caller (Atlas's runCrmSearch, the person's own
 *      session client), so the list policies decide what can match;
 *   5. the found ids are loaded through the existing list reads (same
 *      columns, row mappers, Bitrix names and owner names) and kept in
 *      search order; a hit whose row is no longer visible is dropped.
 *
 * Privacy: the words travel only in the POST body. Nothing here logs. No
 * returned message contains the words or the cursor (a text result echoes
 * the normalised words back only to the person who typed them, for the box).
 * A phone result, refused or not, never echoes the number: its query is ''.
 */

function refuse<K extends SearchKind>(kind: K, query: string, code: SearchErrorCode, retryAfterMinutes?: number) {
  const base = { ok: false as const, kind, query, code, message: searchMessage(kind, code, retryAfterMinutes) };
  return retryAfterMinutes === undefined ? base : { ...base, retryAfterMinutes };
}

/** The posted words, normalised (the cursor is passed to runCrmSearch unread). */
function postedQuery(formData: FormData): string {
  return normaliseSearchQuery(formData.get(SEARCH_FIELD.query));
}

/** Contract 7.2: whole minutes, at least 1. */
function retryMinutes(retryAfterSeconds: number): number {
  return Math.max(1, Math.ceil(retryAfterSeconds / 60));
}

function bitrixNumber(row: LeadListRowModel): bigint {
  try {
    return BigInt(row.details.sourceLeadId);
  } catch {
    return BigInt(0);
  }
}

/** Lead rows highest Bitrix number first, then id (the Leads list order). */
function byBitrixNumberDesc(a: LeadListRowModel, b: LeadListRowModel): number {
  const na = bitrixNumber(a);
  const nb = bitrixNumber(b);
  if (na !== nb) return na > nb ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Deal hits as list rows through the existing list read, in hit order. Throws on a failed read. */
async function dealRowsFor(staff: StaffContext, hits: SearchHitRecord[]): Promise<DealListRowModel[]> {
  const [items, names] = await Promise.all([
    listVisibleDealsByIds(
      staff,
      hits.map((h) => h.id),
    ),
    loadBitrixNameLookup(staff),
  ]);
  return items.map((d) => toDealListRow(d, names));
}

interface PhoneLeads {
  rows: LeadListRowModel[];
  more: boolean;
  leadCheck: LeadCheck;
}

const NO_PHONE_LEADS: PhoneLeads = { rows: [], more: false, leadCheck: 'not_needed' };

/**
 * Lead rows of an ok phone search (contract 6.4 steps 6 and 7): the database
 * hits plus, only when the database said leadLookup, the Bitrix look-up
 * mapped to Leads the person can open; de-duplicated, highest Bitrix number
 * first, at most PHONE_SEARCH.maxHits. Bitrix is never asked for a person the
 * app also refuses the Leads list (defence in depth; the database said no
 * already). NO_PERMISSION when the Leads read refused the person. Throws only
 * for an unexplained Leads read failure.
 */
async function phoneLeadRows(
  staff: StaffContext,
  mobile: string,
  outcome: Extract<PhoneSearchOutcome, { status: 'ok' }>,
): Promise<PhoneLeads | typeof NO_PERMISSION> {
  if (leadAccessDenied(staff.access)) return NO_PHONE_LEADS;
  let leadCheck: LeadCheck = 'not_needed';
  let bitrixIds: string[] = [];
  let capped = false;
  if (outcome.leadLookup) {
    const lookup = await lookupLeadsByMobile(staff, mobile);
    if (lookup.state === 'checked') {
      leadCheck = 'checked';
      bitrixIds = lookup.leadIds;
      capped = lookup.capped;
    } else {
      leadCheck = 'unavailable';
    }
  }
  const ids = [...new Set([...outcome.leads.map((h) => h.id), ...bitrixIds])];
  if (ids.length === 0) return { rows: [], more: outcome.leadsMore || capped, leadCheck };
  const loaded = await loadLeadRowsByIds(staff, ids);
  if (loaded === NO_PERMISSION) return NO_PERMISSION;
  const sorted = [...loaded].sort(byBitrixNumberDesc);
  const cut = sorted.length > PHONE_SEARCH.maxHits;
  return { rows: sorted.slice(0, PHONE_SEARCH.maxHits), more: outcome.leadsMore || capped || cut, leadCheck };
}

/** The phone path of the Deals list search; 'fall_through' means today's search runs instead. */
async function phoneSearchDeals(staff: StaffContext, mobile: string): Promise<DealSearchResult | 'fall_through'> {
  const outcome = await runPhoneSearch(staff, 'deal', mobile);
  switch (outcome.status) {
    case 'switched_off':
    case 'not_installed':
      return 'fall_through';
    case 'rate_limited':
      return refuse('deal', '', 'rate_limited', retryMinutes(outcome.retryAfterSeconds));
    case 'not_authorized':
      return refuse('deal', '', 'not_authorized');
    case 'invalid_number':
    case 'unexpected':
      return refuse('deal', '', 'unexpected');
    case 'ok':
      break;
  }
  try {
    const rows = await dealRowsFor(staff, outcome.deals);
    return { ok: true, kind: 'deal', query: '', rows, nextAfter: null, titlesSearched: false, matchedBy: 'phone', more: outcome.dealsMore };
  } catch {
    return refuse('deal', '', 'unexpected');
  }
}

/** The phone path of the Leads list search; 'fall_through' means today's search runs instead. */
async function phoneSearchLeads(staff: StaffContext, mobile: string): Promise<LeadSearchResult | 'fall_through'> {
  const outcome = await runPhoneSearch(staff, 'lead', mobile);
  switch (outcome.status) {
    case 'switched_off':
    case 'not_installed':
      return 'fall_through';
    case 'rate_limited':
      return refuse('lead', '', 'rate_limited', retryMinutes(outcome.retryAfterSeconds));
    case 'not_authorized':
      return refuse('lead', '', 'not_authorized');
    case 'invalid_number':
    case 'unexpected':
      return refuse('lead', '', 'unexpected');
    case 'ok':
      break;
  }
  try {
    const leads = await phoneLeadRows(staff, mobile, outcome);
    if (leads === NO_PERMISSION) return refuse('lead', '', 'not_authorized');
    return {
      ok: true,
      kind: 'lead',
      query: '',
      rows: leads.rows,
      nextAfter: null,
      titlesSearched: false,
      matchedBy: 'phone',
      more: leads.more,
      leadCheck: leads.leadCheck,
    };
  } catch {
    return refuse('lead', '', 'unexpected');
  }
}

export async function searchLeads(staff: StaffContext, formData: FormData): Promise<LeadSearchResult> {
  const query = postedQuery(formData);
  // Pure: decides only whether the refusal may echo the words (a number never is).
  const mobile = normaliseMobile(query);
  if (leadAccessDenied(staff.access)) return refuse('lead', mobile === null ? query : '', 'not_authorized');
  if (searchQueryLength(query) < SEARCH_LIMITS.minLength) return refuse('lead', query, 'too_short');
  if (mobile !== null) {
    const phone = await phoneSearchLeads(staff, mobile);
    if (phone !== 'fall_through') return phone;
  }
  const outcome = await runCrmSearch(staff, 'lead', formData.get(SEARCH_FIELD.query), formData.get(SEARCH_FIELD.after));
  if (!outcome.ok) return refuse('lead', outcome.query, outcome.code);
  try {
    const rows = await loadLeadRowsByIds(
      staff,
      outcome.page.hits.map((h) => h.id),
    );
    if (rows === NO_PERMISSION) return refuse('lead', outcome.query, 'not_authorized');
    return {
      ok: true,
      kind: 'lead',
      query: outcome.query,
      rows,
      nextAfter: outcome.page.nextAfter,
      titlesSearched: outcome.titlesSearched,
      matchedBy: 'text',
      more: outcome.page.nextAfter !== null,
      leadCheck: 'not_needed',
    };
  } catch {
    return refuse('lead', outcome.query, 'unexpected');
  }
}

export async function searchDeals(staff: StaffContext, formData: FormData): Promise<DealSearchResult> {
  const query = postedQuery(formData);
  if (searchQueryLength(query) < SEARCH_LIMITS.minLength) return refuse('deal', query, 'too_short');
  const mobile = normaliseMobile(query);
  if (mobile !== null) {
    const phone = await phoneSearchDeals(staff, mobile);
    if (phone !== 'fall_through') return phone;
  }
  const outcome = await runCrmSearch(staff, 'deal', formData.get(SEARCH_FIELD.query), formData.get(SEARCH_FIELD.after));
  if (!outcome.ok) return refuse('deal', outcome.query, outcome.code);
  try {
    const rows = await dealRowsFor(staff, outcome.page.hits);
    return {
      ok: true,
      kind: 'deal',
      query: outcome.query,
      rows,
      nextAfter: outcome.page.nextAfter,
      titlesSearched: outcome.titlesSearched,
      matchedBy: 'text',
      more: outcome.page.nextAfter !== null,
    };
  } catch {
    return refuse('deal', outcome.query, 'unexpected');
  }
}

type PhoneRefusalCode = Extract<PhoneSearchResult, { ok: false }>['code'];

function phoneRefuse(code: PhoneRefusalCode, retryAfterMinutes?: number): PhoneSearchResult {
  const base = { ok: false as const, code, message: phoneSearchMessage(code, retryAfterMinutes) };
  return retryAfterMinutes === undefined ? base : { ...base, retryAfterMinutes };
}

/**
 * The find box's phone search (contract 7.2): both kinds, one count. The
 * posted `q` must be a full mobile, else invalid_number without a database
 * call. Deal rows and Lead rows load under the person's own session, Deals in
 * reply order, Leads highest Bitrix number first. The Deal rows and the
 * Bitrix Lead look-up run side by side; the look-up waits at most 3 s.
 * Never echoes the number. Never throws for a refusal.
 */
export async function searchByPhone(staff: StaffContext, formData: FormData): Promise<PhoneSearchResult> {
  const mobile = normaliseMobile(postedQuery(formData));
  if (mobile === null) return phoneRefuse('invalid_number');
  const outcome = await runPhoneSearch(staff, 'all', mobile);
  switch (outcome.status) {
    case 'switched_off':
    case 'not_installed':
    case 'not_authorized':
    case 'invalid_number':
    case 'unexpected':
      return phoneRefuse(outcome.status);
    case 'rate_limited':
      return phoneRefuse('rate_limited', retryMinutes(outcome.retryAfterSeconds));
    case 'ok':
      break;
  }
  try {
    const [deals, leads] = await Promise.all([dealRowsFor(staff, outcome.deals), phoneLeadRows(staff, mobile, outcome)]);
    const leadPart = leads === NO_PERMISSION ? NO_PHONE_LEADS : leads;
    return { ok: true, deals, leads: leadPart.rows, moreDeals: outcome.dealsMore, moreLeads: leadPart.more, leadCheck: leadPart.leadCheck };
  } catch {
    return phoneRefuse('unexpected');
  }
}
