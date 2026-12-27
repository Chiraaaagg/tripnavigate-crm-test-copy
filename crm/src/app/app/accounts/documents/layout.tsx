import type { ReactNode } from 'react';
import { assertBillsOpen } from '@/modules/customer-documents/server/bills-gate';
import { requireStaff } from '@/modules/identity/server/session';

/**
 * Accounts › Bills gate (issues batch 6, lead decision of 17 December 2026):
 * the address opens only while customer documents is On for a company where
 * the person reads bills (public.bills_area_open); everyone else, and everyone
 * while the switch is Off, gets "not found", as before batch 6. Each page and
 * route handler below also calls the gate itself, because a layout check does
 * not stop a page from rendering.
 */
export default async function BillsGate({ children }: { children: ReactNode }) {
  const staff = await requireStaff();
  await assertBillsOpen(staff);
  return children;
}
