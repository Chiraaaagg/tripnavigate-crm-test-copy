import { requireStaff } from '@/modules/identity/server/session';
import { supplierPaymentsOpenFor } from '@/modules/payment-approval/server/gate';
import { supplierMoneyEvidenceDownloadResponse } from '@/modules/supplier-money/server/evidence';

/**
 * Supplier money file download (the supplier's bill, a proforma, and the
 * legacy payment proof, invoice and credit note): the address gate first
 * (contract 7.4), then authorize under the staff session and 302 to a
 * 60-second signed Storage URL. 404 for every refusal. The database check
 * (supplier_money_evidence) is unchanged. GET handlers are dynamic by default; never cached.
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
    open = await supplierPaymentsOpenFor(staff);
  } catch {
    open = false;
  }
  if (!open) return new Response('Not found', { status: 404, headers: NOT_FOUND_HEADERS });
  const { id } = await ctx.params;
  return supplierMoneyEvidenceDownloadResponse(id);
}
