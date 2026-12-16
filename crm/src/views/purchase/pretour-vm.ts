import { dayText } from '@/lib/format';
import type { StatusKind } from '@/components/ui/status';
import {
  type DealPretourRow,
  PRETOUR_TEXT,
  type PretourDetail,
  type PretourState,
  type PretourSummary,
  type PurchaseQueueFlags,
} from '@/modules/procurement/contracts';

/*
 * Pre-tour checks (issues batch 2, PU2, item 21; contract sections 5.4 and
 * 5.5): pure wording for the Purchase list, the Work tab card and the Deal
 * page line. Dates read as everywhere else ("6 Nov 2026"): a plain date as
 * written, a timestamp on its India day. Unit-tested in
 * tests/unit/pu2-pretour-vm.test.ts.
 */

/** "6 Nov 2026" for a plain date or a timestamp (India day). */
export function pretourDate(value: string | null | undefined): string {
  return dayText(value);
}

/** The Purchase list chip "Reconfirm before travel": the row's check is due now. */
export function pretourChipMatches(flags: PurchaseQueueFlags | undefined): boolean {
  return flags?.pretour?.state === 'due';
}

/**
 * The list row's next-step words for a check (section 5.4): due ("Reconfirm with the hotel by …" / "Save the
 * driver's details by …") or done ("Reconfirmed on …" / "Driver details saved"). Upcoming and missed rows read
 * as today: null.
 */
export function pretourRowText(p: PretourSummary | null | undefined): string | null {
  if (!p) return null;
  if (p.state === 'due') return PRETOUR_TEXT.rowDue[p.kind](pretourDate(p.startOn));
  if (p.state === 'done') return p.kind === 'hotel_reconfirm' ? PRETOUR_TEXT.rowHotelDone(pretourDate(p.doneAt)) : PRETOUR_TEXT.rowDriverDone;
  return null;
}

/** The status badge of the card: icon and words from the shared status table, never colour alone. */
export interface PretourBadge {
  kind: StatusKind;
  label: string;
}

const BADGE_KIND: Readonly<Record<PretourState, StatusKind>> = {
  upcoming: 'due',
  due: 'due_today',
  done: 'done',
  missed: 'overdue',
};

/** The card's badge words per kind and state (section 5.4). */
export function pretourDueLabel(p: PretourSummary): PretourBadge {
  const T = p.kind === 'hotel_reconfirm' ? PRETOUR_TEXT.hotel : PRETOUR_TEXT.driver;
  const kind = BADGE_KIND[p.state];
  switch (p.state) {
    case 'upcoming':
      return { kind, label: T.badgeUpcoming(pretourDate(p.dueOn)) };
    case 'due':
      return { kind, label: T.badgeDue(pretourDate(p.startOn)) };
    case 'done':
      return { kind, label: T.badgeDone(pretourDate(p.doneAt), p.doneByName ?? PRETOUR_UNKNOWN_PERSON) };
    case 'missed':
      return { kind, label: T.badgeMissed };
  }
}

/** Shown in "… by {name}" when the person who did the check has no name on record. */
export const PRETOUR_UNKNOWN_PERSON = 'a colleague';

/** What the Work tab card shows (section 5.4). */
export interface PretourCardModel {
  title: string;
  description: string;
  badge: PretourBadge;
  /** The form is shown (the holder, or the branch Manager once the holder has left). */
  showForm: boolean;
  /** Hotel, too early: "You can tick this from …". */
  upcomingLine: string | null;
  /** Hotel, done: "Confirmed with …" and the note. */
  doneLines: string[];
  /** Transfer: details saved for an earlier start date. */
  otherDateNotice: string | null;
  /** The branch Manager acts because the holder is no longer active. */
  managerLine: string | null;
  /** Read-only transfer details (viewers without the form): name, mobile, vehicle number. */
  driverLines: string[];
  submitLabel: string;
}

export function pretourCardModel(check: PretourDetail, viewerIsHolder = true): PretourCardModel {
  const hotel = check.kind === 'hotel_reconfirm';
  const badge = pretourDueLabel(check);
  const managerLine = check.canDo && !viewerIsHolder ? PRETOUR_TEXT.managerMayAct : null;
  if (hotel) {
    const T = PRETOUR_TEXT.hotel;
    const done = check.state === 'done';
    return {
      title: T.title,
      description: T.description,
      badge,
      showForm: check.canDo && (check.state === 'due' || check.state === 'missed'),
      upcomingLine: check.state === 'upcoming' ? T.upcomingLine(pretourDate(check.dueOn)) : null,
      doneLines: done ? [check.confirmedWith ? T.doneLine(check.confirmedWith) : null, check.note].filter((l): l is string => !!l) : [],
      otherDateNotice: null,
      managerLine,
      driverLines: [],
      submitLabel: T.submit,
    };
  }
  const T = PRETOUR_TEXT.driver;
  const saved = !!check.driverName;
  return {
    title: T.title,
    description: T.description,
    badge,
    showForm: check.canDo,
    upcomingLine: null,
    doneLines: [],
    otherDateNotice: check.savedForOtherDate ? T.savedForOtherDate : null,
    managerLine,
    driverLines:
      !check.canDo && saved
        ? [
            `${T.nameLabel}: ${check.driverName}`,
            check.driverMobile ? `${T.mobileLabel}: ${check.driverMobile}` : null,
            check.vehicleNumber ? `${T.vehicleLabel}: ${check.vehicleNumber}` : null,
            check.note,
          ].filter((l): l is string => !!l)
        : [],
    submitLabel: check.rowVersion > 0 ? T.submitUpdate : T.submit,
  };
}

/** The Deal page line under a hotel or transfer service (section 5.5). Read only. */
export function pretourDealLineText(row: DealPretourRow): string {
  const D = PRETOUR_TEXT.deal;
  if (row.kind === 'hotel_reconfirm') {
    if (row.state === 'done') return D.hotelDone(pretourDate(row.doneAt));
    if (row.state === 'missed') return D.hotelMissed;
    return D.hotelDue(pretourDate(row.dueOn));
  }
  if (row.state === 'done' && row.driverName && row.driverMobile && row.vehicleNumber) {
    return D.driverDone(row.driverName, row.driverMobile, row.vehicleNumber);
  }
  if (row.state === 'missed') return D.driverMissed;
  return D.driverDue(pretourDate(row.dueOn));
}
