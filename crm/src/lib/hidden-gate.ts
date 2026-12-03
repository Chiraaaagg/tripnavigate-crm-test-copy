import 'server-only';
import { notFound } from 'next/navigation';
import { isHiddenArea, type HiddenAreaKey } from '@/app/app/hidden-areas';

/**
 * The gate for hidden areas (declutter, build contract section 2).
 *
 * `assertAreaOpen` is the first call of every page, layout, route handler and
 * print page of a closed area: it answers "not found". Under a `loading.tsx`
 * the response has already started streaming, so the status can be 200; the
 * page content is the root "Page not found" screen either way.
 *
 * `refuseIfHidden` is the first call of every server action of a closed
 * area. It returns the standard refusal (code `not_authorized`, which every
 * action result union of these modules accepts) or null when the area is
 * open. Nothing is read or written before it.
 */

export const HIDDEN_AREA_MESSAGE = 'This part of the CRM is not available.';

export interface HiddenAreaRefusal {
  readonly ok: false;
  readonly code: 'not_authorized';
  readonly message: string;
}

/** Throws Next's "not found" when the area is closed. */
export function assertAreaOpen(key: HiddenAreaKey): void {
  if (isHiddenArea(key)) notFound();
}

/** The refusal for a closed area's server action; null while the area is open. */
export function refuseIfHidden(key: HiddenAreaKey): HiddenAreaRefusal | null {
  return isHiddenArea(key) ? { ok: false, code: 'not_authorized', message: HIDDEN_AREA_MESSAGE } : null;
}
