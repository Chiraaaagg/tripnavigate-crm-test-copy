'use server';

import { GOOGLE_REVIEW_TEXT, googleReviewRefusalText, type GoogleReviewActionResult } from '@/modules/deal-reviews/contracts';
import { parseGoogleReviewMarkForm } from '@/modules/deal-reviews/forms';

/*
 * LOCAL DESIGN-REVIEW GALLERY ONLY. Stand-in server actions for the Google
 * review line on the Deal Overview (qu5-google-review-* states), so a press
 * shows the real success or refusal path without a database. They read
 * nothing, write nothing and return fixed synthetic answers; the gallery is a
 * 404 outside the local preview mode.
 */

async function settle<T>(value: T): Promise<T> {
  await new Promise((resolve) => setTimeout(resolve, 60));
  return value;
}

/** Runs the real form parser, so a bad date or link is refused with the field named; otherwise saved. */
export async function qu5ReviewMarkAction(_prev: GoogleReviewActionResult | null, formData: FormData): Promise<GoogleReviewActionResult> {
  const parsed = parseGoogleReviewMarkForm(formData);
  if (!parsed.ok) return settle({ ok: false, code: 'invalid_input', fields: parsed.fields, message: googleReviewRefusalText('invalid_input') });
  return settle({ ok: true, message: GOOGLE_REVIEW_TEXT.marked });
}

/** Always refuses: someone else marked the review first. */
export async function qu5ReviewMarkTakenAction(): Promise<GoogleReviewActionResult> {
  return settle({ ok: false, code: 'wrong_state', hint: 'already_received', message: googleReviewRefusalText('wrong_state', 'already_received') });
}

export async function qu5ReviewUndoAction(): Promise<GoogleReviewActionResult> {
  return settle({ ok: true, message: GOOGLE_REVIEW_TEXT.undone });
}

/** Always refuses: the row changed since the page was loaded. */
export async function qu5ReviewUndoChangedAction(): Promise<GoogleReviewActionResult> {
  return settle({ ok: false, code: 'version_changed', message: googleReviewRefusalText('version_changed') });
}
