'use server';

import { revalidatePath } from 'next/cache';
import { type FormState, fieldValue } from '@/lib/forms';
import { createSupabaseAdminClient } from '@/lib/supabase/admin';
import { type RpcClient, asRpcClient } from '@/modules/fulfilment/commands';
import { requireStaff } from '@/modules/identity/server/session';
import {
  FILES_DONE_BATCH,
  type FileRemoval,
  PURGE_CONFIRM,
  PURGE_PATH,
  PURGE_REASON_MAX,
  PURGE_REASON_MIN,
  PURGE_REFUSAL_TEXT,
  type PurgeReply,
  type StoredObject,
  goneObjects,
  purgeDoneText,
} from '../purge';
import { PurgeError, removeStoredObjects, runPurge } from './purge';

/**
 * Declutter release step 9: "Delete permanently" on
 * /app/admin/maintenance/purge-quotations. Order, each step only if the one
 * before passed:
 *   1. requireStaff(), then the person must hold Super Admin somewhere (server
 *      check, before any database call).
 *   2. The reason (10 to 300 characters) and the typed words, exactly.
 *   3. public.admin_purge_quotations(..., p_dry_run => false) under the
 *      person's OWN session: it re-checks Super Admin at aal2 for every company
 *      it touches, deletes the rows and writes the one audit row.
 *   4. Only after that succeeded: the returned stored files are deleted through
 *      the Storage API with the server's privileged client (never sent to the
 *      browser). A file that cannot be deleted is listed, not hidden.
 *   5. The files that are gone now are marked done in the database
 *      (public.admin_purge_quotation_files_done, the person's OWN session).
 *      The command saved the full list before it deleted any row (review 1
 *      finding R1-03), so a file left pending, for example after a timeout,
 *      comes back on the next press of "Delete permanently": once the purge
 *      has run, that press deletes no row and only retries the files (R1-10).
 */

/**
 * Marks the deleted files done, in batches. A failure here leaves them pending:
 * the next run hands them back, and Storage then reports them already gone.
 */
async function markFilesDone(client: RpcClient, objects: readonly StoredObject[]): Promise<void> {
  for (let i = 0; i < objects.length; i += FILES_DONE_BATCH) {
    const batch = objects.slice(i, i + FILES_DONE_BATCH);
    const result = await client.rpc('admin_purge_quotation_files_done', { p_objects: batch });
    if (result.error) return;
  }
}

export interface PurgeFormState extends FormState {
  values?: { reason: string; confirm: string };
  /** After a real run: what the command removed and what the file clean-up did. */
  done?: { reply: PurgeReply; files: FileRemoval };
}

export async function purgeQuotationsAction(_prev: PurgeFormState, formData: FormData): Promise<PurgeFormState> {
  const staff = await requireStaff();
  const reasonRaw = fieldValue(formData, 'reason') ?? '';
  const confirm = fieldValue(formData, 'confirm') ?? '';
  const values = { reason: reasonRaw, confirm };

  if (!staff.memberships.some((m) => m.roleCode === 'super_admin')) {
    return { status: 'error', message: PURGE_REFUSAL_TEXT.not_super_admin, values };
  }
  const reason = reasonRaw.trim();
  if (reason.length < PURGE_REASON_MIN || reason.length > PURGE_REASON_MAX) {
    return { status: 'error', message: PURGE_REFUSAL_TEXT.reason, values };
  }
  if (confirm.trim() !== PURGE_CONFIRM) {
    return { status: 'error', message: PURGE_REFUSAL_TEXT.confirm, values };
  }

  let reply: PurgeReply;
  try {
    reply = await runPurge(asRpcClient(staff.supabase), reason);
  } catch (error) {
    const refusal = error instanceof PurgeError ? error.refusal : 'failed';
    return { status: 'error', message: PURGE_REFUSAL_TEXT[refusal], values };
  }

  let files: FileRemoval;
  try {
    files = await removeStoredObjects(createSupabaseAdminClient().storage, reply.storageObjects);
  } catch {
    // The privileged client could not start (for example no secret key): every file stays listed.
    files = { removed: 0, notFound: 0, failed: [...reply.storageObjects] };
  }
  const gone = goneObjects(reply.storageObjects, files.failed);
  if (gone.length > 0) {
    try {
      await markFilesDone(asRpcClient(staff.supabase), gone);
    } catch {
      // Left pending: the next run retries them (Storage answers "already gone").
    }
  }
  revalidatePath(PURGE_PATH);
  return {
    status: 'success',
    message: purgeDoneText(reply, files),
    values: { reason: '', confirm: '' },
    done: { reply, files },
  };
}
