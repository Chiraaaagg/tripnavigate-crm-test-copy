import 'server-only';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { requireStaff } from '@/modules/identity/server/session';
import { exportRows } from '../commands';
import { supplierPaymentsCsv, supplierPaymentsCsvFileName } from '../csv';
import { supplierPaymentsOpenFor } from './gate';

/**
 * GET handler body for /app/accounts/supplier-payments/export (contract 7.3):
 *   1. requireStaff() (sign-in and MFA);
 *   2. the address gate (Accounts, while the area is open);
 *   3. supplier_payments_export_rows under the staff member's own session:
 *      the database decides Accounts, returns every approved request whose
 *      supplier's bank details are checked, and writes one audit row per
 *      company (count only; no bank value, amount or reference);
 *   4. the rows as a CSV that opens in Excel (not an .xlsx).
 * Every refusal or failure is an indistinguishable 404; the response is never
 * cached and nothing is logged.
 */

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' } });
}

export async function supplierPaymentsCsvResponse(): Promise<Response> {
  const staff = await requireStaff();
  let open = false;
  try {
    open = await supplierPaymentsOpenFor(staff);
  } catch {
    open = false;
  }
  if (!open) return notFound();

  let file;
  try {
    file = await exportRows(asRpcClient(staff.supabase), crypto.randomUUID());
  } catch {
    return notFound();
  }

  return new Response(supplierPaymentsCsv(file.rows), {
    status: 200,
    headers: {
      ...NO_STORE,
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="${supplierPaymentsCsvFileName()}"`,
    },
  });
}
