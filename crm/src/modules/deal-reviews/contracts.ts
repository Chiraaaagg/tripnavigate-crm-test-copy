/**
 * Google review mark on the Deal Overview (issues batch 5, item 22; contract
 * sections 3.5, 4.7 and 5.6). One row per Deal in public.deal_google_reviews,
 * written only through deal_google_review_mark and deal_google_review_undo
 * and read through deal_google_review_get. Nothing is written to Bitrix and
 * `deals` is not changed.
 */

export interface GoogleReviewDTO {
  dealId: string;
  status: 'received' | 'not_received';
  /** YYYY-MM-DD (India date the review was seen); null when not received. */
  receivedOn: string | null;
  /** Always https:// (toGoogleReviewDTO drops anything else); null when none. */
  reviewUrl: string | null;
  markedByName: string | null;
  markedAt: string | null;
  canMark: boolean;
  /** 0 when no row exists yet. */
  rowVersion: number;
}

export const GOOGLE_REVIEW_URL_MAX = 500;
/** Earliest date the database accepts (deal_google_reviews_received_on_check). */
export const GOOGLE_REVIEW_EARLIEST = '2020-01-01';

export type GoogleReviewRefusal = 'not_authorized' | 'invalid_input' | 'version_changed' | 'wrong_state' | 'not_found' | 'failed';

/** Form field names (shared by the dialog, the parsers and the actions). */
export const GOOGLE_REVIEW_FIELD = {
  dealId: 'dealId',
  expectedRowVersion: 'expectedRowVersion',
  receivedOn: 'receivedOn',
  reviewUrl: 'reviewUrl',
  requestId: 'requestId',
} as const;

/** Every string of contract section 5.6. */
export const GOOGLE_REVIEW_TEXT = {
  rowLabel: 'Google review',
  notReceived: 'Not received yet',
  receivedOn: (date: string) => `Received on ${date}`,
  markedBy: (name: string) => `Marked by ${name}`,
  openReview: 'Open the review',
  newTab: '(opens in a new tab)',
  mark: 'Mark as received',
  undo: 'Undo',
  dialogTitle: 'Mark the Google review as received',
  dateLabel: 'Date the review was seen',
  dateError: 'Choose a date, not later than today.',
  linkLabel: 'Link to the review',
  linkHint: 'Starts with https://',
  linkError: 'Enter a link that starts with https://, or leave it empty.',
  saving: 'Saving…',
  cancel: 'Cancel',
  marked: 'Google review marked as received.',
  undoTitle: 'Undo the Google review mark?',
  undoText: 'The Deal goes back to "Not received yet". The date and link are cleared.',
  undoConfirm: 'Undo the mark',
  keep: 'Keep it',
  undone: 'Google review mark removed.',
} as const;

/** Refusal words (contract 5.6). `hint` is the database hint of a wrong_state refusal. */
export const GOOGLE_REVIEW_REFUSAL_TEXT = {
  not_authorized: "Only the Deal's Sales person or the branch Manager can mark the Google review.",
  booking_not_confirmed: 'This Deal has no confirmed booking yet.',
  already_received: 'Someone already marked this review as received. Reload the page.',
  not_received: 'This review is not marked as received. Reload the page.',
  version_changed: 'Someone changed this just now. Reload the page and try again.',
  invalid_input: 'Check the highlighted field and try again.',
  failed: 'Not saved. Try again.',
} as const;

export function googleReviewRefusalText(code: GoogleReviewRefusal, hint?: string | null): string {
  switch (code) {
    case 'not_authorized':
      return GOOGLE_REVIEW_REFUSAL_TEXT.not_authorized;
    case 'version_changed':
      return GOOGLE_REVIEW_REFUSAL_TEXT.version_changed;
    case 'invalid_input':
      return GOOGLE_REVIEW_REFUSAL_TEXT.invalid_input;
    case 'not_found':
      return GOOGLE_REVIEW_REFUSAL_TEXT.not_received;
    case 'wrong_state':
      if (hint === 'booking_not_confirmed') return GOOGLE_REVIEW_REFUSAL_TEXT.booking_not_confirmed;
      if (hint === 'already_received') return GOOGLE_REVIEW_REFUSAL_TEXT.already_received;
      if (hint === 'not_received') return GOOGLE_REVIEW_REFUSAL_TEXT.not_received;
      return GOOGLE_REVIEW_REFUSAL_TEXT.failed;
    default:
      return GOOGLE_REVIEW_REFUSAL_TEXT.failed;
  }
}

/** Reply of the two server actions (contract 4.7); `hint` only carries a wrong_state hint. */
export type GoogleReviewActionResult =
  | { ok: true; message: string }
  | { ok: false; code: GoogleReviewRefusal; hint?: string; fields?: Array<'receivedOn' | 'reviewUrl'>; message: string };

/** Today's date in India (YYYY-MM-DD), as the database's (now() at time zone 'Asia/Kolkata')::date. */
export function todayInIndia(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}
