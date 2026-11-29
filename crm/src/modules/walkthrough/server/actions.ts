'use server';

import { requireStaff } from '@/modules/identity/server/session';
import type { MarkTourInput, MarkTourResult } from '../contracts';
import { markTour } from './mark';

/*
 * Staff walkthrough action (contracts.ts MarkTourAction). requireStaff()
 * first (active staff at aal2); then the mark under the person's own session.
 * The tour key and version are checked against the roles of the session, not
 * trusted from the browser. Passed to the frame by the lead (layout.tsx).
 */
export async function markTourAction(input: MarkTourInput): Promise<MarkTourResult> {
  const staff = await requireStaff();
  return markTour(staff, input);
}
