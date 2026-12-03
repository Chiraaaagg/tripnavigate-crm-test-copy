import 'server-only';
import { asRpcClient } from '@/modules/fulfilment/commands';
import type { StaffContext } from '@/modules/identity/server/session';
import { PaymentsMadeCommandError, paymentsMadeForDeal, paymentsMadeForSupplier, paymentsMadeForTask } from '../commands';
import type { PaymentMadeSupplierRow, PaymentsMadeForDeal, PaymentsMadeForTask } from '../contracts';

/**
 * Payments made reads, under the staff member's own session. A refusal (not
 * this person's department, branch or role) answers null or an empty list so
 * the page leaves the card out; an unexplained failure throws (never a
 * fabricated empty state).
 */

type Staff = Pick<StaffContext, 'supabase'>;

function isRefusal(error: unknown): boolean {
  return error instanceof PaymentsMadeCommandError && (error.code === 'not_authorized' || error.code === 'not_found');
}

/** The Payments made card of a task (Flight: the Deal's flights; pass any flight task of the Deal). */
export async function loadPaymentsMadeForTask(staff: Staff, taskId: string): Promise<PaymentsMadeForTask | null> {
  try {
    return await paymentsMadeForTask(asRpcClient(staff.supabase), taskId);
  } catch (error) {
    if (isRefusal(error)) return null;
    throw new Error('Could not load payments made. Please retry.');
  }
}

/**
 * The supplier page's "Payments made" card: only rows of departments the viewer may read. A refused read
 * is null (the card is not shown), never an empty list that would read as "nothing paid" (review 2 D11).
 */
export async function loadPaymentsMadeForSupplier(staff: Staff, supplierId: string): Promise<PaymentMadeSupplierRow[] | null> {
  try {
    return await paymentsMadeForSupplier(asRpcClient(staff.supabase), supplierId);
  } catch (error) {
    if (isRefusal(error)) return null;
    throw new Error('Could not load payments made. Please retry.');
  }
}

/** Every payment made on a Deal (Accounts, the branch Manager, Super Admin). */
export async function loadPaymentsMadeForDeal(staff: Staff, dealId: string): Promise<PaymentsMadeForDeal | null> {
  try {
    return await paymentsMadeForDeal(asRpcClient(staff.supabase), dealId);
  } catch (error) {
    if (isRefusal(error)) return null;
    throw new Error('Could not load payments made. Please retry.');
  }
}
