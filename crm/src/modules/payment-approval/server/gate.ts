import 'server-only';
import { notFound } from 'next/navigation';
import { canUseAccounts } from '@/modules/access/policy';
import { financeEnabledEntityIds } from '@/modules/finance/server/queries';
import type { StaffContext } from '@/modules/identity/server/session';
import { loadSupplierPaymentCounts } from './queries';

/**
 * The address gate of /app/accounts/supplier-payments (contract 7.4). The
 * area is no longer statically hidden: it is open to a person who may use
 * Accounts while supplier payment approval is On, or while any approval
 * request is still waiting or approved (the drain rule: switching off never
 * strands a request). Everyone else gets "not found". Navigation only: every
 * read and command below is decided by the database again.
 */

type Staff = Pick<StaffContext, 'supabase' | 'access'>;

/** True when the person may use Accounts and counts.open. Throws when the counts cannot be read. */
export async function supplierPaymentsOpenFor(staff: Staff): Promise<boolean> {
  const financeEntities = await financeEnabledEntityIds(staff);
  if (!canUseAccounts(staff.access, financeEntities)) return false;
  const counts = await loadSupplierPaymentCounts(staff);
  return counts?.open === true;
}

/** Next "not found" unless supplierPaymentsOpenFor(staff). */
export async function assertSupplierPaymentsOpen(staff: Staff): Promise<void> {
  if (!(await supplierPaymentsOpenFor(staff))) notFound();
}
