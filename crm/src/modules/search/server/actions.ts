'use server';

import { requireStaff } from '@/modules/identity/server/session';
import type { DealSearchResult, LeadSearchResult, PhoneSearchResult } from '../contracts';
import { searchByPhone, searchDeals, searchLeads } from './search';

/*
 * Batch 5 search actions (contracts.md §E; view shape luna-batch5-props.md:
 * plain (formData) => result, the view keeps its own state and appends
 * "Show more" pages). Every call runs requireStaff() first (active staff at
 * aal2), then the search under the person's own session; the database list
 * policies decide every row. Fields: q (words), kind (ignored: each action
 * has one kind), after (cursor from the previous result, "Show more" only).
 * The words travel only in this POST body: never in an address, a log line,
 * an audit row or an error message.
 *
 * Phone search (phone-search-contract.md 7.2): a full 10-digit mobile posted
 * to the two list actions is routed to the phone search by the server;
 * searchPhoneAction is the find box's one call for both kinds (one count).
 * The number is posted in the same `q` field and is never echoed back.
 */

export async function searchLeadsAction(formData: FormData): Promise<LeadSearchResult> {
  const staff = await requireStaff();
  return searchLeads(staff, formData);
}

export async function searchDealsAction(formData: FormData): Promise<DealSearchResult> {
  const staff = await requireStaff();
  return searchDeals(staff, formData);
}

export async function searchPhoneAction(formData: FormData): Promise<PhoneSearchResult> {
  const staff = await requireStaff();
  return searchByPhone(staff, formData);
}
