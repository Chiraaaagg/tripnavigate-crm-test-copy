import 'server-only';
import type { RpcClient, RpcError } from '@/modules/fulfilment/commands';
import {
  type FileRemoval,
  PURGE_CONFIRM,
  PURGE_PREVIEW_REASON,
  type PurgeRefusal,
  type PurgeReply,
  PurgeReplySchema,
  STORAGE_BATCH,
  type StoredObject,
} from '../purge';

/**
 * Server calls for the quotation purge page (declutter release step 9).
 * public.admin_purge_quotations runs under the person's OWN session: it checks
 * Super Admin at aal2 for every company it touches, the words and the reason,
 * and writes the audit row. Supabase refuses direct deletes from
 * storage.objects, so the stored files are removed here, through the Storage
 * API, only after a real run succeeded.
 */

const FUNCTION_MISSING = new Set(['42883', 'PGRST202']);

export class PurgeError extends Error {
  override name = 'PurgeError';
  constructor(readonly refusal: PurgeRefusal) {
    // Never the database message verbatim.
    super(`admin_purge_quotations refused: ${refusal}`);
  }
}

export function purgeRefusalOf(error: RpcError): PurgeRefusal {
  const code = error.code ?? '';
  if (code === '42501') return 'not_authorized';
  if (code === '22023') return error.hint === 'confirm' ? 'confirm' : error.hint === 'reason' ? 'reason' : 'failed';
  // purge_busy: another real run is working, or a table stayed locked for 5 seconds.
  if (code === '55P03') return 'busy';
  // purge_done (review 1 finding R1-10): the purge has run and no stored file is pending.
  if (code === '55000') return 'done';
  if (FUNCTION_MISSING.has(code)) return 'not_installed';
  return 'failed';
}

async function callPurge(client: RpcClient, reason: string, dryRun: boolean): Promise<PurgeReply> {
  let result: { data: unknown; error: RpcError | null };
  try {
    result = await client.rpc('admin_purge_quotations', { p_confirm: PURGE_CONFIRM, p_reason: reason, p_dry_run: dryRun });
  } catch {
    throw new PurgeError('failed');
  }
  if (result.error) throw new PurgeError(purgeRefusalOf(result.error));
  const parsed = PurgeReplySchema.safeParse(result.data);
  // A real run that answered but cannot be read: the rows may be gone, so no file is touched.
  if (!parsed.success || parsed.data.dryRun !== dryRun) throw new PurgeError('failed');
  return parsed.data;
}

/** The page's dry run: counts and lists only; no change and no audit row. */
export function previewPurge(client: RpcClient): Promise<PurgeReply> {
  return callPurge(client, PURGE_PREVIEW_REASON, true);
}

/** The real run. The caller has already checked the reason and the typed words. */
export function runPurge(client: RpcClient, reason: string): Promise<PurgeReply> {
  return callPurge(client, reason, false);
}

/** The Storage API surface used here (supabase-js `storage`). */
export interface StorageRemover {
  from(bucket: string): {
    remove(paths: string[]): PromiseLike<{ data: Array<{ name: string }> | null; error: unknown }>;
  };
}

/**
 * Deletes the listed objects, bucket by bucket, in batches. A batch that errors
 * or throws is listed as failed; a path storage did not return was already gone.
 */
export async function removeStoredObjects(storage: StorageRemover, objects: readonly StoredObject[]): Promise<FileRemoval> {
  const byBucket = new Map<string, Set<string>>();
  for (const o of objects) byBucket.set(o.bucket, (byBucket.get(o.bucket) ?? new Set<string>()).add(o.path));
  const out: FileRemoval = { removed: 0, notFound: 0, failed: [] };
  for (const [bucket, pathSet] of byBucket) {
    const paths = [...pathSet];
    for (let i = 0; i < paths.length; i += STORAGE_BATCH) {
      const batch = paths.slice(i, i + STORAGE_BATCH);
      let answer: { data: Array<{ name: string }> | null; error: unknown };
      try {
        answer = await storage.from(bucket).remove(batch);
      } catch {
        answer = { data: null, error: true };
      }
      if (answer.error || !answer.data) {
        out.failed.push(...batch.map((path) => ({ bucket, path })));
        continue;
      }
      const removed = new Set(answer.data.map((d) => d.name));
      for (const path of batch) {
        if (removed.has(path)) out.removed += 1;
        else out.notFound += 1;
      }
    }
  }
  return out;
}
