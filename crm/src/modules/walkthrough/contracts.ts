/*
 * Staff walkthrough (redesign leftovers item 3): the frozen contract between
 * the server slice (W1: database, this module) and the screens slice (W2:
 * the tour bubble, the account-menu link, the data-tour names).
 *
 * Sources: plan.md section 5 (5.1 to 5.4) and walkthrough-wording.md (owner
 * APPROVED 28 November 2026: eight tours word for word, close button "Skip
 * tour") in docs/implementation/redesign-leftovers-2026-11-28/.
 *
 * How it works:
 * - Every tour is plain data (tours.ts): a key, a version, the one page it
 *   runs on and its steps. A step points at one screen part by its
 *   `data-tour` name (TOUR_TARGETS below) or at nothing (centred card).
 * - The server resolves the steps for the signed-in person (roles from the
 *   session, never from the browser; switch-dependent wording) and passes a
 *   WalkthroughForViewer to the frame. The browser only decides which of the
 *   resolved steps have their target on screen: a step whose target (and
 *   every fallback) is missing is left out, and the step count shrinks.
 * - A tour shows by itself once per person and version. "Skip tour" (the
 *   cross) marks it 'skipped', the last card's Done marks it 'done', and any
 *   click outside marks it 'later': it is offered once more on the next
 *   sign-in, then only from "Show me around". A replay from "Show me around"
 *   never brings a finished or skipped tour back by itself.
 * - Switch Off (workflow_settings.staff_walkthrough): nothing shows, "Show me
 *   around" is hidden, and marks are refused (nothing is stored).
 *
 * Types, constants and pure functions only: safe to import from client
 * components. Nothing here reads or writes.
 */

/** One tour per role, plus the shared tour everyone gets. */
export const TOUR_KEYS = ['everyone', 'sales', 'manager', 'accounts', 'purchase', 'flight', 'visa', 'super_admin'] as const;
export type TourKey = (typeof TOUR_KEYS)[number];

/** What a person did with a tour (the database accepts exactly these three words). */
export const TOUR_STATES = ['done', 'skipped', 'later'] as const;
export type TourState = (typeof TOUR_STATES)[number];

/**
 * Every `data-tour` name a step may point at. W2 puts each on the screen part
 * named in the comment; a name that is not on the page simply skips its step.
 *
 * Menu links use `nav:<SectionKey>` (src/app/app/sections.ts), so the menu can
 * write `data-tour={`nav:${link.key}`}` on every link.
 */
export const TOUR_TARGETS = [
  // Frame (StaffShell), every page.
  /** The menu on the left (desktop sidebar). */
  'nav',
  /** The phone "Menu" button that opens the folded menu. */
  'menu-button',
  /** The find box ("Find a Deal or Lead" / "Find a Deal") in the desktop frame. */
  'find-box',
  /** Phones: the search button in the top bar. */
  'find-button',
  /** The bell ("Notices"). */
  'notices-bell',
  /** The account menu: the person's name at the bottom of the menu. */
  'account-menu',
  /** The "Accounts" group of the menu (its heading or the whole group). */
  'nav-group:accounts',
  // Menu links (nav:<SectionKey>).
  'nav:deals',
  'nav:quotations',
  /** "Dues" in the Sales group (Sales with own dues only). */
  'nav:own-dues',
  'nav:payment-requests',
  'nav:suppliers',
  'nav:accounts:money-in',
  'nav:accounts:money-out',
  'nav:accounts:records',
  // Home (/app).
  /** The "What needs you" table. */
  'home-needs-you',
  /** Home's empty message shown instead of the table when nothing is waiting. */
  'home-needs-you-empty',
  // Deals list (/app/deals).
  /** The filter chips above the list. */
  'deals-chips',
  /** The "Search deals" box. */
  'deals-search',
  /** The first row of the list (the customer-name link). */
  'deals-first-row',
  // Approvals (/app/approvals).
  /** The page heading "Approvals". */
  'approvals-heading',
  /** The list of sections at the top (absent when nothing waits). */
  'approvals-sections',
  // To check (/app/accounts).
  /** The chips of Packages to approve (declutter: Waiting for approval, Returned to Sales, All). */
  'to-check-chips',
  /** The chip "Receipts to verify" (declutter: no longer on the page and no step points at it; kept so stored names stay valid). */
  'to-check-receipts-chip',
  // Purchase tasks (/app/purchase): tab "Payment requests" on that page.
  'purchase-payment-requests-tab',
  // Desk lists (Purchase, Flight, Visa): the same names on each list page.
  /** The tabs Not taken, Mine, All. */
  'queue-tabs',
  /** The "Next step" column heading. */
  'queue-next-step',
  /** The "Status" column heading (Flight). */
  'queue-status',
  /** The first row of the list. */
  'queue-first-row',
  /** The list's search box (Search flight tasks / Search visa and passport tasks). */
  'queue-search',
  // Settings (/app/admin).
  /** The list of Settings areas on the left. */
  'settings-areas',
  /** The rows on Overview. */
  'settings-overview-rows',
  'settings-area:people',
  'settings-area:features',
  'settings-area:messages',
  'settings-area:health',
] as const;
export type TourTarget = (typeof TOUR_TARGETS)[number];

/** Targets inside the menu: on phones (menu folded away) the card points at the "Menu" button instead. */
export function isMenuTarget(target: TourTarget): boolean {
  return target === 'nav' || target === 'account-menu' || target.startsWith('nav:') || target.startsWith('nav-group:');
}

export type TourPlacement = 'top' | 'bottom' | 'left' | 'right';

/** One card of a tour, already resolved for the person (final title and text, no conditions left). */
export interface TourStep {
  /** Stable id `<tourKey>.<number in the approved wording>`, e.g. 'sales.3' (numbers keep gaps when a step is left out). */
  id: string;
  /** The screen part the card points at; null = centred card with no target (the shared tour's welcome, no Back button). */
  target: TourTarget | null;
  /** Tried in order when `target` is not on the page (e.g. Home's empty message). */
  fallbackTargets?: readonly TourTarget[];
  /** Phones (bottom card): what to point at instead; absent = the same target. */
  phoneTarget?: TourTarget;
  /** Plain text, at most six words (shown as is; no bold, no markup). */
  title: string;
  /** Plain text, at most 25 words. */
  text: string;
  /** Preferred side of the target (desktop only); absent = the bubble decides. */
  placement?: TourPlacement;
}

export interface Tour {
  key: TourKey;
  /** Bumped when the wording or the steps change: the tour then shows once more by itself. */
  version: number;
  /** The one page (pathname, no query) the tour runs on; it starts only there. */
  page: string;
  steps: readonly TourStep[];
}

/** Why a tour shows by itself now. */
export type DueReason = 'first_time' | 'new_version' | 'offered_again';

/** A tour to show by itself on this page now. */
export interface DueTour extends Tour {
  reason: DueReason;
}

/**
 * Everything the frame needs, resolved on the server for the signed-in person.
 * `enabled` false: show nothing and hide "Show me around" (tours and due are empty).
 */
export interface WalkthroughForViewer {
  enabled: boolean;
  /** Every tour this person holds, in TOUR_KEYS order (for "Show me around"). */
  tours: readonly Tour[];
  /** The keys of the tours that show by themselves, in TOUR_KEYS order. */
  due: readonly TourKey[];
  /** Why each due tour shows. */
  dueReasons: Partial<Record<TourKey, DueReason>>;
  /**
   * True when the database answered (switch On or Off); absent after an error,
   * a missing function or an unreadable reply. Only an answered "nothing to
   * show" is remembered for the sign-in (WALKTHROUGH_QUIET_PATH), so a passing
   * error never hides the tours for a whole session.
   */
  answered?: boolean;
}

export const WALKTHROUGH_OFF: WalkthroughForViewer = { enabled: false, tours: [], due: [], dueReasons: {} };

/**
 * Plan 5.3 ("one small read per sign-in for people with unfinished tours,
 * none afterwards"): once the read says there is nothing to show, the frame
 * tells the server, which keeps that in a small cookie for this sign-in, and
 * the frame then skips the read.
 * - 'off': the switch was Off at the read (no tour, no "Show me around");
 * - 'none': the switch was On and no tour shows by itself any more ("Show me
 *   around" stays; its steps are read when it is pressed).
 * The cookie holds only this word and a one-way tag of the tour versions and
 * the sign-in (server/quiet.ts): no name, no id, no role. A new sign-in or a
 * changed tour makes it count for nothing; signing out removes it.
 */
export const WALKTHROUGH_QUIET = ['off', 'none'] as const;
export type WalkthroughQuiet = (typeof WALKTHROUGH_QUIET)[number];

/** Route handler that stores the remembered "nothing to show" (POST {"state":"off"|"none"}; app/api/walkthrough/quiet). */
export const WALKTHROUGH_QUIET_PATH = '/api/walkthrough/quiet';

/** Reads the person's tours on demand ("Show me around" after a remembered 'none'); loadWalkthroughAction in server/actions.ts. */
export type LoadWalkthroughAction = () => Promise<WalkthroughForViewer>;

/** Input of the mark action: the tour key and version shown, and what the person did. */
export interface MarkTourInput {
  tourKey: TourKey;
  tourVersion: number;
  state: TourState;
}

export type MarkTourErrorCode =
  /** Not a tour of this person, an old or unknown version, or a state outside TOUR_STATES. Nothing stored. */
  | 'invalid_input'
  /** The switch is Off. Nothing stored. */
  | 'switched_off'
  /** The database refused the person. */
  | 'not_authorized'
  /** The database has no walkthrough commands yet (older database). */
  | 'not_installed'
  | 'unexpected';

export type MarkTourResult = { ok: true; state: TourState } | { ok: false; code: MarkTourErrorCode };

/** The server action's signature (markTourAction in server/actions.ts). Never throws; the tour closes either way. */
export type MarkTourAction = (input: MarkTourInput) => Promise<MarkTourResult>;

/** Fixed words of the card and the menu (walkthrough-wording.md section 2; plan 5.1). */
export const TOUR_TEXT = {
  back: 'Back',
  next: 'Next',
  /** The last card's button (replaces Next). */
  done: 'Done',
  /** The cross: screen-reader name and tooltip. */
  skip: 'Skip tour',
  /** Account menu link that replays a tour. */
  showMeAround: 'Show me around',
  /** Screen-reader text of the step dots. */
  stepOf: (n: number, total: number) => `Step ${n} of ${total}`,
} as const;

/** The pathname without query, hash or trailing slash ('/app/deals?x=1' -> '/app/deals'). */
export function tourPath(pathname: string): string {
  return pathname.split(/[?#]/)[0]!.replace(/\/+$/, '') || '/';
}

/**
 * The tour that shows by itself on this page now, or null.
 *
 * "The shared tour once, then each role's tour" (wording section 1): a role
 * tour waits while the shared tour has not been shown at its current version
 * (due as first_time or new_version). Once the shared tour is marked (any
 * state, see withoutDue) the role tours show on their own pages.
 */
export function dueTourForPage(w: WalkthroughForViewer, pathname: string): DueTour | null {
  if (!w.enabled) return null;
  const path = tourPath(pathname);
  const tour = w.tours.find((t) => t.page === path && w.due.includes(t.key));
  const reason = tour ? w.dueReasons[tour.key] : undefined;
  if (!tour || !reason) return null;
  const shared = w.dueReasons.everyone;
  if (tour.key !== 'everyone' && (shared === 'first_time' || shared === 'new_version')) return null;
  return { ...tour, reason };
}

/** The same data with one tour taken off the due list: the screen calls it after marking that tour (no new read needed). */
export function withoutDue(w: WalkthroughForViewer, key: TourKey): WalkthroughForViewer {
  if (!w.due.includes(key)) return w;
  const dueReasons = Object.fromEntries(Object.entries(w.dueReasons).filter(([k]) => k !== key)) as Partial<Record<TourKey, DueReason>>;
  return { ...w, due: w.due.filter((k) => k !== key), dueReasons };
}

/**
 * The tour "Show me around" replays on this page: the role tour of this page
 * when the person has one, otherwise the shared tour (which runs on Home, so
 * the screen opens Home first when `tour.page` is not the current page).
 */
export function replayTourForPage(w: WalkthroughForViewer, pathname: string): Tour | null {
  if (!w.enabled) return null;
  const path = tourPath(pathname);
  return w.tours.find((t) => t.page === path && t.key !== 'everyone') ?? w.tours.find((t) => t.key === 'everyone') ?? null;
}
