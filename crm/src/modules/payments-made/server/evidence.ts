import 'server-only';
import { z } from 'zod';
import { getAppConfig } from '@/lib/config';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { requireStaff } from '@/modules/identity/server/session';
import { proofAuthorizeDownload } from '../commands';
import { PAYMENTS_MADE_BUCKET, PAYMENTS_MADE_SIGNED_URL_SECONDS } from '../contracts';

/**
 * Route helper for GET <route>/[id] (the desk owner mounts it, for example
 * /app/purchase/files/payment-made/[id]): authorize under the staff session
 * (the task's department, the branch Manager, Accounts, Super Admin; stored
 * files only; every view audited as supplier.payment_made_proof_viewed), then
 * the privileged client signs a 60 s download URL and the route answers 302.
 * Every refusal is an indistinguishable 404; nothing is cached or logged.
 * Same steps as supplierMoneyEvidenceDownloadResponse.
 */

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0', 'Referrer-Policy': 'no-referrer' };

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' } });
}

export async function paymentMadeProofDownloadResponse(rawId: string): Promise<Response> {
  const staff = await requireStaff();
  const id = z.uuid().safeParse(rawId);
  if (!id.success) return notFound();

  let file;
  try {
    file = await proofAuthorizeDownload(asRpcClient(staff.supabase), id.data);
  } catch {
    return notFound();
  }

  let signedUrl: string | null = null;
  try {
    const { data, error } = await createSupabaseAdminClient()
      .storage.from(PAYMENTS_MADE_BUCKET)
      .createSignedUrl(file.objectPath, PAYMENTS_MADE_SIGNED_URL_SECONDS, { download: file.fileName });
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
