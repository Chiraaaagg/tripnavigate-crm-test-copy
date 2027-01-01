import { requireStaff } from '@/modules/identity/server/session';
import { loadSupplierPaymentCounts } from '@/modules/payment-approval/server/queries';
import { supplierMoneyEvidenceDownloadResponse } from '@/modules/supplier-money/server/evidence';

/**
 * Payment approval (issues batch 3, lead integration): the supplier's bill
 * attached to a payment request, for everyone the database lets read it
 * (Purchase of the entity, the branch Manager, Accounts, Super Admin), not
 * only Accounts. The Accounts-only address /app/accounts/supplier-payments
 * is closed to the Manager and Purchase, so the Approvals row and the Accounts
 * page both link here.
 *
 * Gate: open only while supplier payment approval is On or a request of the
 * person's company still waits (counts.open, the drain rule), so files of the
 * closed old supplier money pages stay closed. Then authorize under the staff
 * session (supplier_money_evidence, unchanged) and 302 to a 60-second signed
 * Storage URL. 404 for every refusal. Dynamic, never cached.
 */
const NOT_FOUND_HEADERS = {
  'Cache-Control': 'private, no-store, max-age=0',
  'Referrer-Policy': 'no-referrer',
  'Content-Type': 'text/plain; charset=utf-8',
};

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const staff = await requireStaff();
  let open = false;
  try {
    open = (await loadSupplierPaymentCounts(staff))?.open === true;
  } catch {
    open = false;
  }
  if (!open) return new Response('Not found', { status: 404, headers: NOT_FOUND_HEADERS });
  const { id } = await ctx.params;
  return supplierMoneyEvidenceDownloadResponse(id);
}
