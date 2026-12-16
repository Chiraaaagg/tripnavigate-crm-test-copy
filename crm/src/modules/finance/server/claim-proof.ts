import 'server-only';
import { z } from 'zod';
import { getAppConfig } from '@/lib/config';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { checkEvidenceFile } from '@/modules/fulfilment/evidence';
import { requireStaff, type StaffContext } from '@/modules/identity/server/session';
import {
  FinanceCommandError,
  paymentClaimProofAuthorizeDownload,
  paymentClaimProofBegin,
  paymentClaimProofFinish,
} from '../commands';
import {
  CLAIM_PROOF_BUCKET,
  CLAIM_PROOF_MAX_BYTES,
  CLAIM_PROOF_SIGNED_URL_SECONDS,
  type FinanceErrorCode,
} from '../contracts';

/**
 * Batch 4 (BN3, contract 3.5): proof files Sales attaches to a reported
 * customer payment. Same steps as uploadPaymentMadeProofAction
 * (payments-made/server/actions.ts) and paymentMadeProofDownloadResponse
 * (payments-made/server/evidence.ts): check the file (size, type, content,
 * sha256); begin under the staff session (payment_claim_proof_begin
 * authorizes the actor and generates the path); only then the privileged
 * client uploads to the private bucket finance-evidence with upsert false;
 * finish marks the row stored only when Storage holds the object with the
 * declared size. Downloads are authorized and audited by the database, then
 * signed for 60 seconds. A proof is never money. Nothing here logs file
 * names, file contents, amounts or references.
 */

type Staff = Pick<StaffContext, 'supabase'>;

/** Which limit refused a proof (review): the file facts, 3 stored files, or 20 rows of any status. */
export type ClaimProofLimit = 'file' | 'stored_limit' | 'row_limit';

export type StoreClaimProofResult =
  | { ok: true; proofId: string }
  | { ok: false; code: FinanceErrorCode | 'file_rejected' | 'upload_failed' | 'proof_removed' | 'unknown'; limit?: ClaimProofLimit };

const LIMITS: readonly string[] = ['file', 'stored_limit', 'row_limit'];
function limitOf(error: unknown): ClaimProofLimit | undefined {
  return error instanceof FinanceCommandError && error.hint !== null && LIMITS.includes(error.hint) ? (error.hint as ClaimProofLimit) : undefined;
}

function codeOf(error: unknown): FinanceErrorCode | 'unknown' {
  return error instanceof FinanceCommandError && error.code && error.code !== 'session' ? error.code : 'unknown';
}

type CheckedFile = { bytes: Uint8Array; fileName: string; mime: string; sizeBytes: number; sha256: string };

/** Size, type and content (magic bytes) of a posted proof file; null when it may not be stored. */
async function readClaimProofFile(file: unknown): Promise<CheckedFile | null> {
  if (!(file instanceof Blob) || file.size === 0 || file.size > CLAIM_PROOF_MAX_BYTES) return null;
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
  const check = checkEvidenceFile({
    bytes,
    declaredMime: file.type,
    fileName: 'name' in file && typeof file.name === 'string' ? file.name : '',
  });
  return check.ok ? { bytes, fileName: check.fileName, mime: check.mime, sizeBytes: check.sizeBytes, sha256: check.sha256 } : null;
}

/** True when the posted file is a PDF, JPG, PNG or WebP of at most 4 MB whose content matches its type. */
export async function checkClaimProofFile(file: unknown): Promise<boolean> {
  return (await readClaimProofFile(file)) !== null;
}

/** Server-side upload of one proof file for one reported payment. Never throws. */
export async function storeClaimProof(
  staff: Staff,
  input: { claimId: string; requestId: string; file: unknown },
): Promise<StoreClaimProofResult> {
  const check = await readClaimProofFile(input.file);
  if (!check) return { ok: false, code: 'file_rejected' };
  const bytes = check.bytes;

  const rpc = asRpcClient(staff.supabase);
  let begun;
  try {
    begun = await paymentClaimProofBegin(rpc, {
      claimId: input.claimId,
      fileName: check.fileName,
      mime: check.mime,
      sizeBytes: check.sizeBytes,
      sha256: check.sha256,
      requestId: input.requestId,
    });
  } catch (error) {
    const code = codeOf(error);
    const limit = code === 'evidence_rejected' ? limitOf(error) : undefined;
    return limit ? { ok: false, code, limit } : { ok: false, code };
  }

  // The database authorized the actor and generated the path: only now the privileged client.
  let uploaded = false;
  try {
    const upload = await createSupabaseAdminClient()
      .storage.from(CLAIM_PROOF_BUCKET)
      .upload(begun.objectPath, bytes, { contentType: check.mime, upsert: false });
    uploaded = !upload.error;
  } catch {
    uploaded = false;
  }

  // An exact retry (outcome 'existing') may find the object already stored: finish(true) checks Storage itself.
  if (!uploaded && begun.outcome === 'created') {
    await paymentClaimProofFinish(rpc, begun.proofId, false).catch(() => undefined);
    return { ok: false, code: 'upload_failed' };
  }

  let finished: Awaited<ReturnType<typeof paymentClaimProofFinish>> | null;
  try {
    finished = await paymentClaimProofFinish(rpc, begun.proofId, true);
  } catch {
    finished = null;
  }
  const status = finished?.status ?? null;
  if (status === 'stored') return { ok: true, proofId: begun.proofId };
  // Review: removed while uploading, or refused at the finish (the claim was handled meanwhile, or 3
  // files were stored by parallel uploads): the row is not stored, so the object is deleted.
  if (status === 'removed') {
    await deleteClaimProofObject(begun.objectPath);
    return { ok: false, code: 'proof_removed' };
  }
  if (status === 'failed' && finished?.reason) {
    await deleteClaimProofObject(begun.objectPath);
    return finished.reason === 'wrong_state' ? { ok: false, code: 'wrong_state' } : { ok: false, code: 'evidence_rejected', limit: 'stored_limit' };
  }
  if (status === 'failed') return { ok: false, code: 'upload_failed' };
  // The finish may have committed; the outcome is unknown. Never delete the object.
  return { ok: false, code: 'unknown' };
}

/** Best-effort removal of a Storage object after payment_claim_proof_remove (the row is the record). Never throws. */
export async function deleteClaimProofObject(objectPath: string): Promise<void> {
  try {
    await createSupabaseAdminClient().storage.from(CLAIM_PROOF_BUCKET).remove([objectPath]);
  } catch {
    // The row already says removed; a left-over object is never served (download needs a stored row).
  }
}

const NO_STORE = { 'Cache-Control': 'private, no-store, max-age=0', 'Referrer-Policy': 'no-referrer' };

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { ...NO_STORE, 'Content-Type': 'text/plain; charset=utf-8' } });
}

/**
 * GET /app/bookings/claim-proof/[id]: authorize under the staff session (Sales
 * on the Deal, the branch Manager, Accounts of the company; stored files only;
 * every view audited as finance.claim_proof_viewed), then the privileged
 * client signs a 60 s download URL and the route answers 302. Every refusal
 * is an indistinguishable 404; nothing is cached or logged.
 */
export async function claimProofDownloadResponse(rawId: string): Promise<Response> {
  const staff = await requireStaff();
  const id = z.uuid().safeParse(rawId);
  if (!id.success) return notFound();

  let file;
  try {
    file = await paymentClaimProofAuthorizeDownload(asRpcClient(staff.supabase), id.data);
  } catch {
    return notFound();
  }

  let signedUrl: string | null = null;
  try {
    const { data, error } = await createSupabaseAdminClient()
      .storage.from(CLAIM_PROOF_BUCKET)
      .createSignedUrl(file.objectPath, CLAIM_PROOF_SIGNED_URL_SECONDS, { download: file.fileName });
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
