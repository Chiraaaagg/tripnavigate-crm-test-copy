import { z } from 'zod';

/**
 * Declutter release step 9: the quotation and itinerary purge (build contract
 * section 6.1; DB-L migration 20261214000600, public.admin_purge_quotations).
 * Pure module: the reply shape, the limits and the screen words. The server
 * calls live in ./server/purge.ts and ./server/purge-actions.ts.
 */

/** The exact words the command asks for, on a dry run and on the real run. */
export const PURGE_CONFIRM = 'DELETE QUOTATIONS AND ITINERARIES';
export const PURGE_REASON_MIN = 10;
export const PURGE_REASON_MAX = 300;
/** The page's own dry run: it changes nothing and writes no audit row, so a fixed reason is enough. */
export const PURGE_PREVIEW_REASON = 'Count before the quotation purge (dry run)';
/** Storage API removes at most this many paths per call. */
export const STORAGE_BATCH = 100;

export const PURGE_PATH = '/app/admin/maintenance/purge-quotations';

/** The command marks at most this many stored files done per call (admin_purge_quotation_files_done). */
export const FILES_DONE_BATCH = 1000;

const Count = z.number().int().nonnegative();

const LinkedBooking = z.object({
  bookingVersionId: z.string(),
  dealId: z.string(),
  dealReference: z.string(),
  versionNo: z.number().int(),
  status: z.string(),
});

export const PurgeReplySchema = z.object({
  dryRun: z.boolean(),
  /**
   * Review 1 finding R1-10: a purge has already run. The command never deletes
   * again; it only hands back stored files still waiting to be deleted.
   */
  completed: z.boolean().optional(),
  /** A real run after the purge: nothing was deleted, only the pending files came back for another try. */
  retry: z.boolean().optional(),
  quotations: Count,
  quotationVersions: Count,
  itineraries: Count,
  referralDrafts: Count,
  /** Stored files still to delete (saved in the database before the rows went, review 1 finding R1-03). */
  files: Count,
  /** Booking drafts whose quotation link is cleared. */
  bookingLinksCleared: Count,
  /** The booking drafts whose quotation link is cleared (confirmed bookings keep theirs, see kept). */
  linkedBookings: z.array(LinkedBooking),
  storageObjects: z.array(z.object({ bucket: z.string().min(1), path: z.string().min(1) })),
  /**
   * Review 1 finding R1-01: quotations linked to a booking that is not a draft
   * are kept whole (with their itineraries, files and referral draft), and so
   * is that booking's link. Counted and listed here; never deleted.
   */
  kept: z
    .object({
      quotations: Count,
      quotationVersions: Count,
      itineraries: Count,
      referralDrafts: Count,
      files: Count,
      bookings: z.array(LinkedBooking.extend({ quotationId: z.string() })),
    })
    .optional(),
});

export type PurgeReply = z.infer<typeof PurgeReplySchema>;
export type StoredObject = PurgeReply['storageObjects'][number];
export type KeptBooking = NonNullable<PurgeReply['kept']>['bookings'][number];

/**
 * After the Storage clean-up: the listed files that are gone now (deleted, or
 * already missing), which the database may mark done. A failed file stays pending.
 */
export function goneObjects(listed: readonly StoredObject[], failed: readonly StoredObject[]): StoredObject[] {
  const left = new Set(failed.map((f) => `${f.bucket}/${f.path}`));
  const seen = new Set<string>();
  const out: StoredObject[] = [];
  for (const o of listed) {
    const key = `${o.bucket}/${o.path}`;
    if (left.has(key) || seen.has(key)) continue;
    seen.add(key);
    out.push({ bucket: o.bucket, path: o.path });
  }
  return out;
}

/** What the storage clean-up did after a real run. */
export interface FileRemoval {
  removed: number;
  /** Listed by the command but already gone from storage. */
  notFound: number;
  /** Storage refused or did not answer: the owner removes these by hand. */
  failed: StoredObject[];
}

export type PurgeRefusal = 'not_super_admin' | 'not_authorized' | 'confirm' | 'reason' | 'busy' | 'done' | 'not_installed' | 'failed';

/** Why a quotation is kept, per booking in kept.bookings (status confirmed, superseded or discarded). */
export function keptBookingText(status: string): string {
  return status === 'discarded' ? 'Kept: linked to a discarded booking' : PURGE_TEXT.keptTitle;
}

export function isNothingToDelete(r: Pick<PurgeReply, 'quotations' | 'quotationVersions' | 'itineraries' | 'referralDrafts' | 'files' | 'bookingLinksCleared'>): boolean {
  return r.quotations + r.quotationVersions + r.itineraries + r.referralDrafts + r.files + r.bookingLinksCleared === 0;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const PURGE_TEXT = {
  title: 'Delete old quotations and itineraries',
  intro:
    'Release step 9. This deletes every quotation, itinerary and referral draft, and their stored files, except those linked to a confirmed booking, which are kept. Bookings stay. Only their link to a quotation is cleared. This cannot be undone.',
  dryRunTitle: 'What will be deleted',
  dryRunNote: 'Counted when this page opened. Nothing has been deleted yet.',
  nothing: 'Nothing to delete. Anything still in the CRM is kept because it is linked to a confirmed booking.',
  keptTitle: 'Kept: linked to a confirmed booking',
  keptNote: 'These quotations, with their itineraries and stored files, stay because a confirmed booking points at them. The owner decides about them at the release.',
  keptBookingsTitle: 'Bookings that keep their quotation',
  keptWhy: 'Why kept',
  /** Review 1 finding R1-01: only booking drafts are listed here; confirmed bookings keep their link (see kept). */
  bookingsTitle: 'Bookings whose quotation link will be cleared',
  bookingsNone: 'No booking draft points at a quotation.',
  /** Review 1 finding R1-10: the purge has run and no stored file is pending. */
  completedNothing: 'The purge has already run. Nothing is left to delete.',
  /** R1-10: the purge has run and stored files from it are still pending. */
  retryNote: 'The purge has already run, so no row is deleted again. Delete permanently only tries these stored files again.',
  filesTitle: 'Stored files that will be deleted',
  filesNone: 'No stored files.',
  formTitle: 'Delete permanently',
  formNote: 'Only after the owner approved these numbers. One audit record is saved with your name and reason.',
  reasonLabel: 'Reason, with the owner’s approval',
  reasonHint: `${PURGE_REASON_MIN} to ${PURGE_REASON_MAX} characters. Saved in the audit record.`,
  confirmLabel: `Type ${PURGE_CONFIRM} to confirm`,
  button: 'Delete permanently',
  pending: 'Deleting…',
  noAccess: 'Only a Super Admin can open this page.',
  noAccessSecondStep: 'Only a Super Admin of every company, signed in with the second step, can open this page.',
  readFailed: 'The counts could not be read just now. Nothing was deleted. Reload the page.',
  notInstalled: 'The delete command is not installed on this database yet.',
  failedFilesTitle: 'Files that could not be deleted',
  failedFilesNote:
    'The rows are gone. The CRM keeps this list: open this page again and press Delete permanently to try these files again. Delete these files in Supabase Storage, then tell the CRM team, only if that keeps failing.',
} as const;

export const PURGE_REFUSAL_TEXT: Record<PurgeRefusal, string> = {
  not_super_admin: 'Only a Super Admin can do this. Nothing was deleted.',
  not_authorized: 'Only a Super Admin of every company, signed in with the second step, can do this. Nothing was deleted.',
  confirm: `Type ${PURGE_CONFIRM} exactly. Nothing was deleted.`,
  reason: `Write a reason of ${PURGE_REASON_MIN} to ${PURGE_REASON_MAX} characters. Nothing was deleted.`,
  busy: 'Another delete is running or the CRM is busy. Nothing was deleted. Try again in a minute.',
  done: 'The purge has already run and no stored file is left to delete. Nothing was deleted.',
  not_installed: 'The delete command is not installed on this database yet. Nothing was deleted.',
  failed: 'The CRM could not confirm the delete. Reload this page to see what is left.',
};

/** The success line after a real run. */
export function purgeDoneText(r: PurgeReply, files: FileRemoval): string {
  const total = files.removed + files.notFound + files.failed.length;
  const gone = files.notFound > 0 ? ` ${plural(files.notFound, 'file was', 'files were')} already gone.` : '';
  const failed = files.failed.length > 0 ? ` ${plural(files.failed.length, 'file', 'files')} could not be deleted (listed below).` : '';
  if (r.retry) {
    // R1-10: a run after the purge deletes no row; it only retries the stored files left over.
    return `No rows deleted: the purge ran before. Stored files left from it: ${files.removed} of ${total} deleted.${gone}${failed}`;
  }
  const rows = [
    plural(r.quotations, 'quotation', 'quotations'),
    plural(r.quotationVersions, 'quotation version', 'quotation versions'),
    plural(r.itineraries, 'itinerary', 'itineraries'),
    plural(r.referralDrafts, 'referral draft', 'referral drafts'),
  ].join(', ');
  const links = `${plural(r.bookingLinksCleared, 'booking link', 'booking links')} to a quotation cleared.`;
  const stored = `${files.removed} of ${plural(total, 'stored file', 'stored files')} deleted.`;
  const kept = r.kept && r.kept.quotations > 0 ? ` Kept: ${plural(r.kept.quotations, 'quotation', 'quotations')} linked to a confirmed booking.` : '';
  return `Deleted: ${rows}. ${links} ${stored}${gone}${failed}${kept}`;
}
