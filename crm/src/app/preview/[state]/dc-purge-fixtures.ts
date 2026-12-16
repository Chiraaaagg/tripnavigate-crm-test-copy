import type { FileRemoval, PurgeReply } from '@/modules/maintenance/purge';

/*
 * Synthetic answers of public.admin_purge_quotations for the design-review
 * gallery (declutter release step 9). Made-up references and paths only.
 */

/** Review 1 finding R1-01: the command lists booking DRAFTS only; confirmed bookings keep their link (see kept). */
const linkedBookings: PurgeReply['linkedBookings'] = [
  { bookingVersionId: 'b9000000-0000-4000-8000-000000000002', dealId: 'd9000000-0000-4000-8000-000000000001', dealReference: 'SYN-PRG-001', versionNo: 2, status: 'draft' },
  { bookingVersionId: 'b9000000-0000-4000-8000-000000000005', dealId: 'd9000000-0000-4000-8000-000000000004', dealReference: 'SYN-PRG-004', versionNo: 1, status: 'draft' },
];

const storageObjects: PurgeReply['storageObjects'] = [
  { bucket: 'itinerary-sources', path: 'synthetic/entity-1/itinerary-a/source-1.pdf' },
  { bucket: 'quotation-evidence', path: 'synthetic/entity-1/quote-7/acceptance.png' },
  { bucket: 'rendered-documents', path: 'synthetic/entity-1/itinerary-a/render-1.pdf' },
  { bucket: 'rendered-documents', path: 'synthetic/entity-1/itinerary-b/render-2.pdf' },
];

/*
 * Review 1 finding R1-01: quotations linked to a booking that is not a draft
 * (confirmed, superseded or discarded) are kept whole, with their itineraries,
 * stored files and referral draft; those bookings are listed with the
 * quotation they keep.
 */
const kept: NonNullable<PurgeReply['kept']> = {
  quotations: 3,
  quotationVersions: 4,
  itineraries: 2,
  referralDrafts: 1,
  files: 3,
  bookings: [
    { bookingVersionId: 'b9000000-0000-4000-8000-000000000001', dealId: 'd9000000-0000-4000-8000-000000000001', dealReference: 'SYN-PRG-001', versionNo: 1,
      status: 'confirmed', quotationId: 'a9000000-0000-4000-8000-000000000001' },
    { bookingVersionId: 'b9000000-0000-4000-8000-000000000003', dealId: 'd9000000-0000-4000-8000-000000000002', dealReference: 'SYN-PRG-002', versionNo: 1,
      status: 'superseded', quotationId: 'a9000000-0000-4000-8000-000000000002' },
    { bookingVersionId: 'b9000000-0000-4000-8000-000000000004', dealId: 'd9000000-0000-4000-8000-000000000002', dealReference: 'SYN-PRG-002', versionNo: 2,
      status: 'confirmed', quotationId: 'a9000000-0000-4000-8000-000000000002' },
    { bookingVersionId: 'b9000000-0000-4000-8000-000000000006', dealId: 'd9000000-0000-4000-8000-000000000005', dealReference: 'SYN-PRG-005', versionNo: 1,
      status: 'discarded', quotationId: 'a9000000-0000-4000-8000-000000000003' },
  ],
};

export const PURGE_DRY_REPLY: PurgeReply = {
  dryRun: true,
  completed: false,
  retry: false,
  quotations: 7,
  quotationVersions: 12,
  itineraries: 2,
  referralDrafts: 3,
  files: storageObjects.length,
  bookingLinksCleared: linkedBookings.length,
  linkedBookings,
  storageObjects,
  kept,
};

export const PURGE_EMPTY_REPLY: PurgeReply = {
  dryRun: true,
  completed: false,
  retry: false,
  quotations: 0,
  quotationVersions: 0,
  itineraries: 0,
  referralDrafts: 0,
  files: 0,
  bookingLinksCleared: 0,
  linkedBookings: [],
  storageObjects: [],
};

export const PURGE_DONE_REPLY: PurgeReply = { ...PURGE_DRY_REPLY, dryRun: false, completed: true };

/** One file storage would not delete, so the page lists it. */
export const PURGE_DONE_FILES: FileRemoval = {
  removed: 3,
  notFound: 0,
  failed: [{ bucket: 'rendered-documents', path: 'synthetic/entity-1/itinerary-b/render-2.pdf' }],
};
