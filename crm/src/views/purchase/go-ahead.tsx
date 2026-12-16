import { CircleCheck, Hourglass } from 'lucide-react';
import { StatusBadge } from '@/components/ui/badge';
import type { GoAheadState } from '@/modules/procurement/contracts';

/*
 * Package approval for hotel tasks (declutter DC3; build contract section 5,
 * owner answer 3 Dec 2026). Accounts approves the package once; that
 * approval is the hotel go-ahead, and Purchase may send the booking request
 * only after it. The database keeps the GoAheadState union; with the package
 * switch On it answers only not_needed, pending and approved. The old values
 * (not_requested, returned, stale) read as "Waiting for package approval".
 * Icon and words, never colour alone.
 */

export type { GoAheadState };

export const PACKAGE_WAITING_TEXT = 'Waiting for package approval';
export const PACKAGE_APPROVED_TEXT = 'Package approved';

/** The refusal and the blocked "Send booking request" reason (contract section 5, `go_ahead_missing`). */
export const GO_AHEAD_MISSING_TEXT = 'Waiting for package approval. Accounts approves the package once; then you can book.';

/** Screen words per state; not_needed has none on screen (transfers and activities). */
export const GO_AHEAD_LABEL: Record<GoAheadState, string> = {
  not_needed: 'No package approval needed',
  not_requested: PACKAGE_WAITING_TEXT,
  pending: PACKAGE_WAITING_TEXT,
  approved: PACKAGE_APPROVED_TEXT,
  returned: PACKAGE_WAITING_TEXT,
  stale: PACKAGE_WAITING_TEXT,
};

/** True when a hotel task's words say "Waiting for package approval" (every state but not_needed and approved). */
export function waitingForPackage(state: GoAheadState | null | undefined): boolean {
  return !!state && state !== 'not_needed' && state !== 'approved';
}

/**
 * True when the hotel booking request (or, if it went out earlier, the
 * supplier confirmation) waits for the package approval. With the package
 * switch On the database answers `pending` until Accounts approves the
 * package. `not_requested` only exists with the switch Off: there the old
 * order stays (send the booking request first; the database then asks
 * Accounts), so the request is not blocked on screen. The database decides
 * again either way (`go_ahead_missing`).
 */
export function bookingWaitsForPackage(state: GoAheadState | null | undefined): boolean {
  return state === 'pending' || state === 'returned' || state === 'stale';
}

/** Reads `goAheadState` from a list row when the database sends it; older rows have none. */
export function goAheadOf(row: object): GoAheadState | null {
  const v = (row as { goAheadState?: unknown }).goAheadState;
  return typeof v === 'string' && v in GO_AHEAD_LABEL ? (v as GoAheadState) : null;
}

/** "Waiting for package approval" (warning) or "Package approved" (success); nothing for not_needed. */
export function GoAheadBadge({ state }: { state: GoAheadState | null | undefined }) {
  if (!state || state === 'not_needed') return null;
  const approved = state === 'approved';
  return (
    <StatusBadge tone={approved ? 'success' : 'warning'} icon={approved ? CircleCheck : Hourglass} wrap>
      <span className="sr-only">Package: </span>
      {GO_AHEAD_LABEL[state]}
    </StatusBadge>
  );
}
