import 'server-only';
import { notFound } from 'next/navigation';
import { cache } from 'react';
import { isHiddenArea } from '@/app/app/hidden-areas';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';

/**
 * The gate of Accounts › Bills (issues batch 6, lead decision of 17 December
 * 2026; migration 20261221000760). The area is open to a person only while
 * customer documents (the existing Settings › Accounts switch) is On for a
 * company where they read bills: Accounts of that company, or the Manager of
 * one of its branches who holds no desk role there. public.bills_area_open()
 * decides; it is read once per request (cached per staff context) and shared
 * by the menu, Home and the page gate. Any read error counts as closed, so with
 * every switch Off the menu, pages and actions stay as they were before batch 6.
 * Navigation only: every Bills read and command is decided by the database again.
 */

type Staff = Pick<StaffContext, 'supabase'>;

/** True while the Bills area is open for this person. Never throws: a failed read is "closed". */
export const billsOpenFor = cache(async (staff: Staff): Promise<boolean> => {
  if (isHiddenArea('customer_documents')) return false;
  try {
    const { data, error } = await asRpcClient(staff.supabase).rpc('bills_area_open');
    return !error && data === true;
  } catch {
    return false;
  }
});

/** Next "not found" unless billsOpenFor(staff). The first call of every Bills page, layout and route. */
export async function assertBillsOpen(staff: Staff): Promise<void> {
  if (!(await billsOpenFor(staff))) notFound();
}

/** The refusal of a Bills server action while the area is closed; null while it is open. */
export async function billsClosedRefusal(staff: Staff): Promise<'not_authorized' | null> {
  return (await billsOpenFor(staff)) ? null : 'not_authorized';
}
