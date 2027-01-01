import 'server-only';
import { z } from 'zod';
import { getAppConfig } from '@/lib/config';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { requireStaff } from '@/modules/identity/server/session';
import { PURCHASE_EVIDENCE_BUCKET } from '@/modules/procurement/contracts';

/**
 * Issues batch 6 (contract 6.8 and 10.3; lead integration, 17 December 2026):
 * "Open" on the Deal page "Hotel vouchers" card. Authorized under the staff
 * session by public.deal_hotel_voucher_authorize_download (the Deal's Sales
 * owner or assignee, or its branch Manager; switch "Sales sends hotel
 * voucher" On; a ready, stored customer voucher of a hotel task of this Deal;
 * every view audited as messages.voucher_file_opened). Only then the
 * privileged client signs a 60-second download URL and the route answers 302.
 * Every refusal is the same 404; nothing is cached or logged.
 */

export const HOTEL_VOUCHER_SIGNED_URL_SECONDS = 60;

const AuthorizedSchema = z.object({
  dealId: z.uuid(),
  objectPath: z.string().min(1).max(300),
  fileName: z.string().min(1).max(120),
  mime: z.string().min(1).max(100),
});

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0', 'Referrer-Policy': 'no-referrer' };

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' } });
}

/** The address the card links each file to (fileHrefBase + evidence id). */
export function hotelVoucherFileHrefBase(dealId: string): string {
  return `/app/deals/${dealId}/hotel-vouchers/`;
}

export async function hotelVoucherDownloadResponse(rawDealId: string, rawEvidenceId: string): Promise<Response> {
  const staff = await requireStaff();
  const dealId = z.uuid().safeParse(rawDealId);
  const evidenceId = z.uuid().safeParse(rawEvidenceId);
  if (!dealId.success || !evidenceId.success) return notFound();

  let file: z.infer<typeof AuthorizedSchema>;
  try {
    const { data, error } = await asRpcClient(staff.supabase).rpc('deal_hotel_voucher_authorize_download', { p_evidence_id: evidenceId.data });
    const parsed = error ? null : AuthorizedSchema.safeParse(data);
    if (!parsed?.success) return notFound();
    file = parsed.data;
  } catch {
    return notFound();
  }
  // The file must belong to the Deal in the address (the view is already audited; the answer stays 404).
  if (file.dealId !== dealId.data) return notFound();

  let signedUrl: string | null = null;
  try {
    const { data, error } = await createSupabaseAdminClient()
      .storage.from(PURCHASE_EVIDENCE_BUCKET)
      .createSignedUrl(file.objectPath, HOTEL_VOUCHER_SIGNED_URL_SECONDS, { download: file.fileName });
    signedUrl = error ? null : (data?.signedUrl ?? null);
  } catch {
    signedUrl = null;
  }
  const expectedOrigin = new URL(getAppConfig().supabaseUrl).origin;
  if (!signedUrl || new URL(signedUrl, expectedOrigin).origin !== expectedOrigin) {
    return new Response('This file is not available right now. Please retry.', {
      status: 503,
      headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
  return new Response(null, { status: 302, headers: { ...NO_STORE, Location: new URL(signedUrl, expectedOrigin).toString() } });
}
