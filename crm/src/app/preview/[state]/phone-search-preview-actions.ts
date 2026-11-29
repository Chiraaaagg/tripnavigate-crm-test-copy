'use server';

import { isUiPreviewEnabled } from '@/lib/config';
import type { DealSearchResult, LeadSearchResult, PhoneSearchResult } from '@/modules/search/contracts';
import { normaliseMobile, PHONE_SEARCH, SEARCH_FIELD } from '@/modules/search/contracts';
import { phoneSearchMessage, searchMessage } from '@/modules/search/text';
import { PREVIEW_SEARCH_DEALS, PREVIEW_SEARCH_LEADS } from './batch5-search-fixtures';
import { previewSearchDealsAction, previewSearchLeadsAction } from './batch5-search-preview-actions';

/*
 * LOCAL DESIGN-REVIEW GALLERY ONLY (phone search, phone-search-contract.md
 * section 8). Stand-ins with the real actions' shapes. Synthetic numbers only
 * (9000000001 upward); they decide the answer and are never echoed:
 *
 *   9000000001  2 Deals and 1 Lead, Leads checked in Bitrix
 *   9000000002  nothing found
 *   9000000003  1 Deal, Leads could not be checked (PH-6)
 *   9000000004  limit reached, try again in 21 minutes (PH-7)
 *   9000000005  switch Off at the server (falls back to today's search)
 *   9000000006  25 Deals (more than 20: "Showing the first 20")
 *
 * Anything that is not a full mobile goes to the Batch 5 stand-ins (today's
 * search). They read the posted words only, write nothing, and refuse to run
 * unless the preview gallery is enabled.
 */

function guard() {
  if (!isUiPreviewEnabled(process.env)) throw new Error('Preview only.');
}

type Case = { deals: number; leads: number; leadCheck: 'checked' | 'unavailable' } | 'rate_limited' | 'switched_off';

function caseOf(mobile: string): Case {
  switch (mobile) {
    case '9000000001':
      return { deals: 2, leads: 1, leadCheck: 'checked' };
    case '9000000003':
      return { deals: 1, leads: 0, leadCheck: 'unavailable' };
    case '9000000004':
      return 'rate_limited';
    case '9000000005':
      return 'switched_off';
    case '9000000006':
      return { deals: 25, leads: 0, leadCheck: 'checked' };
    default:
      return { deals: 0, leads: 0, leadCheck: 'checked' };
  }
}

const RETRY_MINUTES = 21;

export async function previewSearchPhone(formData: FormData): Promise<PhoneSearchResult> {
  guard();
  const mobile = normaliseMobile(formData.get(SEARCH_FIELD.query));
  if (!mobile) return { ok: false, code: 'invalid_number', message: phoneSearchMessage('invalid_number') };
  const c = caseOf(mobile);
  if (c === 'rate_limited') return { ok: false, code: 'rate_limited', message: phoneSearchMessage('rate_limited', RETRY_MINUTES), retryAfterMinutes: RETRY_MINUTES };
  if (c === 'switched_off') return { ok: false, code: 'switched_off', message: phoneSearchMessage('switched_off') };
  return {
    ok: true,
    deals: PREVIEW_SEARCH_DEALS.slice(0, Math.min(c.deals, PHONE_SEARCH.maxHits)),
    leads: PREVIEW_SEARCH_LEADS.slice(0, Math.min(c.leads, PHONE_SEARCH.maxHits)),
    moreDeals: c.deals > PHONE_SEARCH.maxHits,
    moreLeads: c.leads > PHONE_SEARCH.maxHits,
    leadCheck: c.leadCheck,
  };
}

export async function previewSearchLeadsPhone(formData: FormData): Promise<LeadSearchResult> {
  guard();
  const mobile = normaliseMobile(formData.get(SEARCH_FIELD.query));
  if (!mobile) return previewSearchLeadsAction(formData);
  const c = caseOf(mobile);
  if (c === 'switched_off') return previewSearchLeadsAction(formData);
  if (c === 'rate_limited')
    return { ok: false, kind: 'lead', query: '', code: 'rate_limited', message: searchMessage('lead', 'rate_limited', RETRY_MINUTES), retryAfterMinutes: RETRY_MINUTES };
  return {
    ok: true,
    kind: 'lead',
    query: '',
    rows: PREVIEW_SEARCH_LEADS.slice(0, Math.min(c.leads, PHONE_SEARCH.maxHits)),
    nextAfter: null,
    titlesSearched: false,
    matchedBy: 'phone',
    more: c.leads > PHONE_SEARCH.maxHits,
    leadCheck: c.leadCheck,
  };
}

export async function previewSearchDealsPhone(formData: FormData): Promise<DealSearchResult> {
  guard();
  const mobile = normaliseMobile(formData.get(SEARCH_FIELD.query));
  if (!mobile) return previewSearchDealsAction(formData);
  const c = caseOf(mobile);
  if (c === 'switched_off') return previewSearchDealsAction(formData);
  if (c === 'rate_limited')
    return { ok: false, kind: 'deal', query: '', code: 'rate_limited', message: searchMessage('deal', 'rate_limited', RETRY_MINUTES), retryAfterMinutes: RETRY_MINUTES };
  return {
    ok: true,
    kind: 'deal',
    query: '',
    rows: PREVIEW_SEARCH_DEALS.slice(0, Math.min(c.deals, PHONE_SEARCH.maxHits)),
    nextAfter: null,
    titlesSearched: false,
    matchedBy: 'phone',
    more: c.deals > PHONE_SEARCH.maxHits,
  };
}
