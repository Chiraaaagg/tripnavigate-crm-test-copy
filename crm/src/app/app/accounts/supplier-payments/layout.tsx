import type { ReactNode } from 'react';
import { requireStaff } from '@/modules/identity/server/session';
import { assertSupplierPaymentsOpen } from '@/modules/payment-approval/server/gate';

/**
 * Supplier payments gate (issues batch 3, contract 7.4): the address is no
 * longer statically hidden. It opens for a person who may use Accounts while
 * supplier payment approval is On, or while an approval request is still
 * waiting or approved (drain); everyone else gets "not found". The page and
 * every route handler below also call the gate themselves, because a layout
 * check does not stop a page from rendering.
 */
export default async function SupplierPaymentsGate({ children }: { children: ReactNode }) {
  const staff = await requireStaff();
  await assertSupplierPaymentsOpen(staff);
  return children;
}
