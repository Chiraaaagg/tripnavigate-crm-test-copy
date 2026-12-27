import { billsOpenFor } from '@/modules/customer-documents/server/bills-gate';
import { pilotCheckCsv } from '@/modules/customer-documents/server/pilot-check';
import { requireStaff } from '@/modules/identity/server/session';
import { PILOT_MONTH_RE } from '@/views/customer-documents/bill-labels';

/**
 * Pilot check CSV (billing plan 3.4; agent B's pilotCheckCsv): the released
 * bills of one pilot branch and month beside their official invoices, plus
 * the official invoices without a CRM bill. The database decides who may
 * export (Accounts of the company, the branch Manager) and writes the audit
 * row; every refusal, a bad branch or month included, is an indistinguishable
 * 404. GET handlers are dynamic by default; never cached.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' };

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' } });
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const branch = url.searchParams.get('branch') ?? '';
  const month = url.searchParams.get('month') ?? '';
  if (!UUID.test(branch) || !PILOT_MONTH_RE.test(month)) return notFound();
  const staff = await requireStaff();
  // Issues batch 6: the Bills gate (public.bills_area_open); closed is the same 404 as every other refusal.
  if (!(await billsOpenFor(staff))) return notFound();
  let file: { fileName: string; body: string };
  try {
    file = await pilotCheckCsv(staff, branch.toLowerCase(), month);
  } catch {
    return notFound();
  }
  const safeName = /^[A-Za-z0-9._-]{1,120}$/.test(file.fileName) ? file.fileName : `pilot-check-${month}.csv`;
  return new Response(file.body, {
    status: 200,
    headers: { ...NO_STORE, 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="${safeName}"` },
  });
}
