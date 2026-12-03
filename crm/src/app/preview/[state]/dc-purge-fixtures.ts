import type { FileRemoval, PurgeReply } from '@/modules/maintenance/purge';

/*
 * Synthetic answers of public.admin_purge_quotations for the design-review
 * gallery (declutter release step 9). Made-up references and paths only.
 */

const linkedBookings: PurgeReply['linkedBookings'] = [
  { bookingVersionId: 'b9000000-0000-4000-8000-000000000001', dealId: 'd9000000-0000-4000-8000-000000000001', dealReference: 'SYN-PRG-001', versionNo: 1, status: 'confirmed' },
  { bookingVersionId: 'b9000000-0000-4000-8000-000000000002', dealId: 'd9000000-0000-4000-8000-000000000001', dealReference: 'SYN-PRG-001', versionNo: 2, status: 'draft' },
  { bookingVersionId: 'b9000000-0000-4000-8000-000000000003', dealId: 'd9000000-0000-4000-8000-000000000002', dealReference: 'SYN-PRG-002', versionNo: 1, status: 'superseded' },
];

const storageObjects: PurgeReply['storageObjects'] = [
  { bucket: 'itinerary-sources', path: 'synthetic/entity-1/itinerary-a/source-1.pdf' },
  { bucket: 'quotation-evidence', path: 'synthetic/entity-1/quote-7/acceptance.png' },
  { bucket: 'rendered-documents', path: 'synthetic/entity-1/itinerary-a/render-1.pdf' },
  { bucket: 'rendered-documents', path: 'synthetic/entity-1/itinerary-b/render-2.pdf' },
];

export const PURGE_DRY_REPLY: PurgeReply = {
  dryRun: true,
  quotations: 7,
  quotationVersions: 12,
  itineraries: 2,
  referralDrafts: 3,
  files: storageObjects.length,
  bookingLinksCleared: linkedBookings.length,
  linkedBookings,
  storageObjects,
};

export const PURGE_EMPTY_REPLY: PurgeReply = {
  dryRun: true,
  quotations: 0,
  quotationVersions: 0,
  itineraries: 0,
  referralDrafts: 0,
  files: 0,
  bookingLinksCleared: 0,
  linkedBookings: [],
  storageObjects: [],
};

export const PURGE_DONE_REPLY: PurgeReply = { ...PURGE_DRY_REPLY, dryRun: false };

/** One file storage would not delete, so the page lists it. */
export const PURGE_DONE_FILES: FileRemoval = {
  removed: 3,
  notFound: 0,
  failed: [{ bucket: 'rendered-documents', path: 'synthetic/entity-1/itinerary-b/render-2.pdf' }],
};
