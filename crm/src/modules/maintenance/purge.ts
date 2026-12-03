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

const Count = z.number().int().nonnegative();

export const PurgeReplySchema = z.object({
  dryRun: z.boolean(),
  quotations: Count,
  quotationVersions: Count,
  itineraries: Count,
  referralDrafts: Count,
  files: Count,
  bookingLinksCleared: Count,
  linkedBookings: z.array(
    z.object({
      bookingVersionId: z.string(),
      dealId: z.string(),
      dealReference: z.string(),
      versionNo: z.number().int(),
      status: z.string(),
    }),
  ),
  storageObjects: z.array(z.object({ bucket: z.string().min(1), path: z.string().min(1) })),
});

export type PurgeReply = z.infer<typeof PurgeReplySchema>;
export type StoredObject = PurgeReply['storageObjects'][number];

/** What the storage clean-up did after a real run. */
export interface FileRemoval {
  removed: number;
  /** Listed by the command but already gone from storage. */
  notFound: number;
  /** Storage refused or did not answer: the owner removes these by hand. */
  failed: StoredObject[];
}

export type PurgeRefusal = 'not_super_admin' | 'not_authorized' | 'confirm' | 'reason' | 'busy' | 'not_installed' | 'failed';

export function isNothingToDelete(r: Pick<PurgeReply, 'quotations' | 'quotationVersions' | 'itineraries' | 'referralDrafts' | 'files' | 'bookingLinksCleared'>): boolean {
  return r.quotations + r.quotationVersions + r.itineraries + r.referralDrafts + r.files + r.bookingLinksCleared === 0;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

export const PURGE_TEXT = {
  title: 'Delete old quotations and itineraries',
  intro: 'Release step 9. This deletes every quotation, itinerary and referral draft, and their stored files. Bookings stay. Only their link to a quotation is cleared. This cannot be undone.',
  dryRunTitle: 'What will be deleted',
  dryRunNote: 'Counted when this page opened. Nothing has been deleted yet.',
  nothing: 'Nothing to delete. No quotations, itineraries, referral drafts or stored files are left.',
  bookingsTitle: 'Bookings whose quotation link will be cleared',
  bookingsNone: 'No booking points at a quotation.',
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
  failedFilesNote: 'The rows are gone. Delete these files in Supabase Storage, then tell the CRM team.',
} as const;

export const PURGE_REFUSAL_TEXT: Record<PurgeRefusal, string> = {
  not_super_admin: 'Only a Super Admin can do this. Nothing was deleted.',
  not_authorized: 'Only a Super Admin of every company, signed in with the second step, can do this. Nothing was deleted.',
  confirm: `Type ${PURGE_CONFIRM} exactly. Nothing was deleted.`,
  reason: `Write a reason of ${PURGE_REASON_MIN} to ${PURGE_REASON_MAX} characters. Nothing was deleted.`,
  busy: 'The CRM is busy. Nothing was deleted. Try again in a minute.',
  not_installed: 'The delete command is not installed on this database yet. Nothing was deleted.',
  failed: 'The CRM could not confirm the delete. Reload this page to see what is left.',
};

/** The success line after a real run. */
export function purgeDoneText(r: PurgeReply, files: FileRemoval): string {
  const rows = [
    plural(r.quotations, 'quotation', 'quotations'),
    plural(r.quotationVersions, 'quotation version', 'quotation versions'),
    plural(r.itineraries, 'itinerary', 'itineraries'),
    plural(r.referralDrafts, 'referral draft', 'referral drafts'),
  ].join(', ');
  const links = `${plural(r.bookingLinksCleared, 'booking link', 'booking links')} to a quotation cleared.`;
  const total = files.removed + files.notFound + files.failed.length;
  const stored = `${files.removed} of ${plural(total, 'stored file', 'stored files')} deleted.`;
  const gone = files.notFound > 0 ? ` ${plural(files.notFound, 'file was', 'files were')} already gone.` : '';
  const failed = files.failed.length > 0 ? ` ${plural(files.failed.length, 'file', 'files')} could not be deleted (listed below).` : '';
  return `Deleted: ${rows}. ${links} ${stored}${gone}${failed}`;
}
