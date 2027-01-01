'use server';

import { isUiPreviewEnabled } from '@/lib/config';
import { type MarkTourInput, type MarkTourResult, TOUR_KEYS, TOUR_STATES } from '@/modules/walkthrough/contracts';

/*
 * LOCAL DESIGN-REVIEW GALLERY ONLY (staff walkthrough). Stand-in for
 * markTourAction with its shape: it checks the words it is given and answers
 * ok, writing nothing. The last mark is printed in the dev server log
 * ("[walkthrough preview] mark …") so a browser test can tell which ending
 * was sent. Refuses to run unless the preview gallery is enabled.
 */
export async function previewMarkTourAction(input: MarkTourInput): Promise<MarkTourResult> {
  if (!isUiPreviewEnabled(process.env)) throw new Error('Preview only.');
  const ok = !!input && (TOUR_KEYS as readonly string[]).includes(input.tourKey) && (TOUR_STATES as readonly string[]).includes(input.state) && Number.isInteger(input.tourVersion);
  if (!ok) return { ok: false, code: 'invalid_input' };
  console.info(`[walkthrough preview] mark ${input.tourKey} v${input.tourVersion} ${input.state}`);
  return { ok: true, state: input.state };
}
