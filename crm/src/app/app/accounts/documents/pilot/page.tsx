import { assertBillsOpen } from '@/modules/customer-documents/server/bills-gate';
import type { Metadata } from 'next';
import { istDate } from '@/lib/dates';
import { addPilotExtraAction, withdrawPilotExtraAction } from '@/modules/customer-documents/server/official-refs-actions';
import { loadPilotCheck } from '@/modules/customer-documents/server/pilot-check';
import { requireStaff } from '@/modules/identity/server/session';
import type { DecisionAction } from '@/views/accounts/supplier-forms';
import { PILOT_MONTH_RE, pilotMonths } from '@/views/customer-documents/bill-labels';
import type { PilotCheckView } from '@/views/customer-documents/bill-types';
import { BillsNoAccess } from '@/views/customer-documents/bills-list';
import { PilotCheckScreen, type PilotActions } from '@/views/customer-documents/pilot-check';
import { branchChoices } from '../../records/desk-glue';

export const metadata: Metadata = { title: 'Pilot check' };

/**
 * Accounts › Bills › Pilot check (billing plan 3.4; bl-brief item 8): one
 * branch and one month of CRM bills beside the official invoices.
 * public.bill_pilot_check decides who reads (Accounts of the company, the
 * branch Manager read only); null for anyone else. Branch and month live in
 * the address (`?branch=<uuid>&month=YYYY-MM`); the default is the viewer's
 * first branch and the current IST month.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ACTIONS: PilotActions = {
  addExtra: addPilotExtraAction as unknown as DecisionAction,
  withdrawExtra: withdrawPilotExtraAction as unknown as DecisionAction,
};

export default async function PilotCheckRoute({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const staff = await requireStaff();
  await assertBillsOpen(staff);
  const sp = await searchParams;
  const mode = staff.memberships.some((m) => m.roleCode === 'accounts') ? 'accounts' : 'manager';
  const branches = branchChoices(staff, mode);
  const months = pilotMonths(istDate(new Date().toISOString()));
  const asked = typeof sp.branch === 'string' && UUID.test(sp.branch) ? sp.branch.toLowerCase() : null;
  const branchId = asked ?? branches[0]?.id ?? null;
  const month = typeof sp.month === 'string' && PILOT_MONTH_RE.test(sp.month) ? sp.month : (months[0]?.value ?? '');
  if (!branchId) return <BillsNoAccess />;
  const read = await loadPilotCheck(staff, branchId, month).catch(() => 'error' as const);
  if (read === null) return <BillsNoAccess />;
  const check: PilotCheckView | 'error' = read;
  const choices = check !== 'error' && !branches.some((b) => b.id === check.branchId) ? [...branches, { id: check.branchId, name: check.branchName }] : branches;
  const monthChoices = check !== 'error' && !months.some((m) => m.value === check.month) ? [{ value: check.month, label: check.month }, ...months] : months;
  return <PilotCheckScreen check={check} months={monthChoices} branches={choices} actions={mode === 'accounts' ? ACTIONS : null} />;
}
