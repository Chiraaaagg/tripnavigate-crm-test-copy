import 'server-only';
import { cache } from 'react';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { bankCard, counts, paid, PaymentApprovalCommandError, requestsForTask, toPay } from '../commands';
import { PA_PAID_DAYS, type PaBankCard, type PaPaid, type PaTaskRequests, type PaToPay, type SupplierPaymentCounts } from '../contracts';

/**
 * Payment approval reads, under the staff member's own session. A refusal
 * (not this person's role, company or branch) answers null or an empty list
 * so the page leaves the card or list out; an unexplained failure throws
 * (never a fabricated empty state that would read as "nothing to pay").
 */

type Staff = Pick<StaffContext, 'supabase'>;

function isRefusal(error: unknown): boolean {
  return error instanceof PaymentApprovalCommandError && (error.code === 'not_authorized' || error.code === 'not_found');
}

/** The "Payment requests" card of a Purchase task; null: not shown. */
export async function loadTaskPaymentRequests(staff: Staff, taskId: string): Promise<PaTaskRequests | null> {
  try {
    return await requestsForTask(asRpcClient(staff.supabase), taskId);
  } catch (error) {
    if (isRefusal(error)) return null;
    throw new Error('Could not load payment requests. Please retry.');
  }
}

const EMPTY_TO_PAY: PaToPay = { rows: [], counts: { toPay: 0, bankToCheck: 0 } };

/** Accounts · To pay. A refusal (not Accounts) is an empty list; the page gate already refused such a person. */
export async function loadToPay(staff: Staff): Promise<PaToPay> {
  try {
    return await toPay(asRpcClient(staff.supabase));
  } catch (error) {
    if (isRefusal(error)) return EMPTY_TO_PAY;
    throw new Error('Could not load supplier payments. Please retry.');
  }
}

/** Accounts · Paid (the last 90 days). */
export async function loadPaid(staff: Staff, days: number = PA_PAID_DAYS): Promise<PaPaid> {
  try {
    return await paid(asRpcClient(staff.supabase), days);
  } catch (error) {
    if (isRefusal(error)) return { rows: [] };
    throw new Error('Could not load supplier payments. Please retry.');
  }
}

/**
 * The menu, Home and page-gate counts, read once per request (cached per
 * staff context). null: the read was refused; throws on an unexplained failure.
 */
export const loadSupplierPaymentCounts = cache(async (staff: Staff): Promise<SupplierPaymentCounts | null> => {
  try {
    return await counts(asRpcClient(staff.supabase));
  } catch (error) {
    if (isRefusal(error)) return null;
    throw new Error('Could not load supplier payment counts. Please retry.');
  }
});

/** The supplier page's "Bank details" card; null: not shown (no access, flight-only supplier). */
export async function loadBankCard(staff: Staff, supplierId: string): Promise<PaBankCard | null> {
  try {
    return await bankCard(asRpcClient(staff.supabase), supplierId);
  } catch (error) {
    if (isRefusal(error)) return null;
    throw new Error('Could not load the bank details. Please retry.');
  }
}
