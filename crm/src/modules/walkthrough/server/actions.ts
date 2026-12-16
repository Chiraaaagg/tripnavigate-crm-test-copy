'use server';

import { requireStaff } from '@/modules/identity/server/session';
import type { MarkTourInput, MarkTourResult, WalkthroughForViewer } from '../contracts';
import { loadWalkthrough } from './load';
import { markTour } from './mark';

/*
 * Staff walkthrough actions (contracts.ts MarkTourAction, LoadWalkthroughAction).
 * requireStaff() first (active staff at aal2); then the call under the
 * person's own session. The tour key and version are checked against the
 * roles of the session, not trusted from the browser. Passed to the frame by
 * the lead (layout.tsx).
 */
export async function markTourAction(input: MarkTourInput): Promise<MarkTourResult> {
  const staff = await requireStaff();
  return markTour(staff, input);
}

/**
 * "Show me around" after the sign-in remembered "nothing to show" (plan 5.3):
 * the frame skipped the read, so the steps are read now, once, on demand.
 * Same read and rules as the frame's (load.ts); sets no cookie, so the page
 * is not drawn again.
 */
export async function loadWalkthroughAction(): Promise<WalkthroughForViewer> {
  const staff = await requireStaff();
  return loadWalkthrough(staff);
}
