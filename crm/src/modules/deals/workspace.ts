import { z } from 'zod';
import { type DealDetail, formatPaise, type ViewerRelation } from '@/modules/deals/dto';
import { parseTab } from '@/lib/parse-tab';
import { BITRIX_NAMES_OFF, type BitrixNameLookup, bitrixName, dealRowOwner, dealStageEntity } from '@/modules/deals/list-model';
import { bookingFormChecklist, firstOpenFormStep, formSectionStatus } from '@/modules/fulfilment/booking-form-vm';
import type { BookNowView, DealServicesView, ServiceDepartment } from '@/modules/fulfilment/contracts';
import type { DealFlightHistoryDTO } from '@/modules/flight/contracts';
import type { DealVisaHistoryDTO } from '@/modules/visa/contracts';
import type {
  DealBookingState,
  DealCheckedReceiptVM,
  DealClaimsSummaryVM,
  DealDefaultTabInput,
  DealDocumentRow,
  DealDocumentsVM,
  DealHeaderVM,
  DealHistoryEventVM,
  DealHistoryVM,
  DealMoneyVM,
  DealNextVM,
  DealOverviewMoneyVM,
  DealOverviewServiceVM,
  DealOverviewVM,
  DealPrimaryAction,
  DealStatusVM,
  DealStatusWord,
  DealTab,
  DealTabAlias,
  DealWorkspaceVM,
  LeadLinkVM,
  TabItemVM,
} from '@/modules/deals/workspace-contract';

/*
 * Batch 1 Deal workspace (DE-02): pure view-model builders for the route
 * `src/app/app/deals/[id]/page.tsx`. Every input is a read the route already
 * made under the viewer's own session (the database filtered it); these
 * functions only choose and copy fields. No I/O, no React.
 *
 * Privacy rules enforced here (money-privacy-settings.md §2 P5, P6, P12;
 * workspace-contract.ts):
 *   - Money appears only in DealMoneyVM, which is built only for viewers whose
 *     deal DTO does not say commercialAbsence 'withheld'. Header, Overview and
 *     History never carry an amount.
 *   - The Money tab is not listed for a withheld viewer, and `?tab=money` from
 *     that viewer parses to Overview.
 *   - 'payment_reported' History events are built only when the viewer also
 *     reads claims (and then without amounts).
 *   - The Lead link is passed through from loadDealLeadLink, which refuses
 *     Purchase before any query; it is never derived here.
 *   - Declutter DC1 (3 December 2026): quotations and itineraries are retired;
 *     nothing here reads or shows them. The Money tab is for price readers who
 *     hold no desk role; receipts come from deal_checked_receipts, which the
 *     database refuses to everyone else.
 */

// ---------------------------------------------------------------------------
// Tabs
// ---------------------------------------------------------------------------

/** Display order and labels (R2 tab contract: Overview · Services and tasks · Money · Documents · Messages · History). */
export const DEAL_TABS = ['overview', 'services', 'money', 'documents', 'messages', 'history'] as const satisfies readonly DealTab[];

export const DEAL_TAB_LABEL: Record<DealTab, string> = {
  overview: 'Overview',
  services: 'Services and tasks',
  money: 'Money',
  documents: 'Documents',
  messages: 'Messages',
  history: 'History',
};

/** Retired `?tab=` values (R2): the old Quotations tab address opens Documents. */
export const DEAL_TAB_ALIASES: { readonly [K in keyof DealTabAlias]: DealTabAlias[K] } = { quotations: 'documents' };

/** True when the viewer may read this Deal's prices (the DTO already applied the commercial policy). */
export function canSeeDealMoney(deal: Pick<DealDetail, 'commercialAbsence'>): boolean {
  return deal.commercialAbsence !== 'withheld';
}

/** Desk roles (Purchase, Flight, Visa): they never see selling price, margin or customer payments. */
export const DESK_ROLE_CODES = ['purchase', 'flight', 'visa'] as const;

/**
 * True when every role the person holds is a desk role. The page starts no
 * customer-money read (dues, refunds, customer documents, customer messages,
 * change requests) for such a viewer, even though the database would return
 * nothing to them (build plan section 5: the page is never the only fence,
 * and never asks).
 */
export function isDeskOnlyViewer(roleCodes: readonly string[]): boolean {
  return roleCodes.length > 0 && roleCodes.every((code) => (DESK_ROLE_CODES as readonly string[]).includes(code));
}

/**
 * People who may read customer money on this Deal: the Deal's Sales owner, a
 * branch Manager, Accounts. Never a desk-only viewer. Declutter DC1: the dues
 * and refunds cards left the Deal page, so this no longer lists the Money tab.
 */
export function isDealMoneyReader(relation: ViewerRelation, roleCodes: readonly string[]): boolean {
  if (isDeskOnlyViewer(roleCodes)) return false;
  return relation === 'owner' || roleCodes.includes('manager') || roleCodes.includes('accounts');
}

/**
 * The Money tab is listed for price readers (canSeeDealMoney) only, and never
 * for a desk-only viewer (Purchase, Flight, Visa). Declutter DC1: the dues and
 * refunds cards are gone, so a reader without the price summary has nothing
 * to see there.
 */
export function canListDealMoney(deal: Pick<DealDetail, 'commercialAbsence' | 'relation'>, roleCodes: readonly string[]): boolean {
  if (isDeskOnlyViewer(roleCodes)) return false;
  return canSeeDealMoney(deal);
}

/**
 * The Messages tab is listed for the people the customer-message read serves:
 * the Deal's Sales owner, a branch Manager, Accounts. Never a desk-only
 * viewer. The read still decides what they see (null = nothing).
 */
export function canListDealMessages(relation: ViewerRelation, roleCodes: readonly string[]): boolean {
  if (isDeskOnlyViewer(roleCodes)) return false;
  return relation === 'owner' || roleCodes.includes('manager') || roleCodes.includes('accounts');
}

export interface DealTabAccess {
  /** canListDealMoney(deal, roleCodes) (the route); canSeeDealMoney(deal) when the route does not say. */
  money: boolean;
  /** The combined documents read (B1-2) is installed. */
  documents: boolean;
  /** canListDealMessages(...). */
  messages: boolean;
}

/** Tabs this viewer may open, in display order. Overview, Services and tasks and History are always listed. */
export function visibleDealTabs(access: DealTabAccess): DealTab[] {
  return DEAL_TABS.filter((tab) => {
    if (tab === 'money') return access.money;
    if (tab === 'documents') return access.documents;
    if (tab === 'messages') return access.messages;
    return true;
  });
}

/**
 * The tab a raw `?tab=` value names, after the retired values are mapped
 * (quotations → documents); null when the value is absent or unknown. An
 * array (the parameter given twice) uses its first entry, as parseTab does.
 * Allowlist only: says nothing about whether this viewer may open the tab.
 */
export function requestedDealTab(raw: unknown): DealTab | null {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const mapped = Object.prototype.hasOwnProperty.call(DEAL_TAB_ALIASES, value) ? DEAL_TAB_ALIASES[value as keyof DealTabAlias] : value;
  return parseTab<DealTab | 'none'>(mapped, DEAL_TABS, 'none') === 'none' ? null : (mapped as DealTab);
}

/**
 * Default tab (owner, 16 November 2026): Services and tasks for the Deal's
 * Sales owner when the Deal has services; Overview for everyone else.
 */
export function defaultDealTab(input: DealDefaultTabInput, visible: readonly DealTab[] = DEAL_TABS): DealTab {
  return input.relation === 'owner' && input.hasServices && visible.includes('services') ? 'services' : 'overview';
}

/**
 * `?tab=` parsed against the server allowlist. Retired values open their new
 * tab; unknown values and tabs the viewer may not open render `fallback` (the
 * viewer's default tab). The tab never decides authorization and never
 * reveals that a hidden tab exists.
 */
export function parseDealTab(raw: unknown, visible: readonly DealTab[] = DEAL_TABS, fallback: DealTab = 'overview'): DealTab {
  const tab = requestedDealTab(raw);
  return tab && visible.includes(tab) ? tab : fallback;
}

/** The Deal page address; with a tab, `?tab=` is always written (so Overview stays reachable for the owner). */
export function dealHref(dealId: string, tab?: DealTab): string {
  return tab ? `/app/deals/${dealId}?tab=${tab}` : `/app/deals/${dealId}`;
}

export function dealTabItems(dealId: string, visible: readonly DealTab[], current: DealTab): TabItemVM<DealTab>[] {
  return visible.map((tab) => ({ tab, label: DEAL_TAB_LABEL[tab], href: dealHref(dealId, tab), current: tab === current }));
}

/** At least one service that is not cancelled, in the booking view or the services read. */
export function dealHasServices(view: BookNowView | null, services: DealServicesView | null): boolean {
  const items: ReadonlyArray<{ state: string }> = view?.items ?? services?.items ?? [];
  return items.some((i) => i.state !== 'cancelled');
}

// ---------------------------------------------------------------------------
// Booking state, status word, primary action (copy §16.3, DA-20 to DA-31)
// ---------------------------------------------------------------------------

/**
 * The booking reads of the page, as the route received them:
 *   - book: loadBookNow. 'failed' = the read threw; 'none' = null (not an
 *     editor or acceptor) or not installed; 'ok' = the view.
 *   - legacyBooking: loadBookingForDeal (B1 hotel panel). `exists` = a panel view came back.
 *   - services: loadDealServices.
 * No quotation read (declutter DC1): a Deal with an accepted quotation reads
 * "Not started" and starts an empty booking.
 */
export interface DealBookingInput {
  dealId: string;
  book: { state: 'failed' } | { state: 'none' } | { state: 'ok'; view: BookNowView };
  legacyBooking: { ok: false } | { ok: true; exists: boolean };
  services: { ok: false } | { ok: true; view: DealServicesView | null };
}

/** Status word per state; 'own_task' takes its word from the viewer's task (DA-44, ownTaskWord). */
export const DEAL_STATUS_WORD: Record<Exclude<DealBookingState, 'own_task'>, DealStatusWord> = {
  not_started: 'Not started',
  in_progress: 'Booking in progress',
  ready_to_submit: 'Ready to submit',
  waiting_for_accounts: 'Waiting for Accounts',
  returned: 'Returned by Accounts',
  being_arranged: 'Being arranged',
  all_confirmed: 'All services confirmed',
  lost: 'Lost in Bitrix',
  hotel_legacy: 'Hotel booking',
  could_not_load: 'Could not load',
  submitted: 'Booking submitted',
};

export function dealStatusWord(state: Exclude<DealBookingState, 'own_task'>): DealStatusWord {
  return DEAL_STATUS_WORD[state];
}

type ReadableItem = DealServicesView['items'][number];

/** The viewer's own assigned, not-cancelled tasks among the rows the services read returned. */
function ownTaskItems(services: DealServicesView | null): ReadableItem[] {
  return (services?.items ?? []).filter((i) => i.state !== 'cancelled' && i.task?.assignedToYou === true);
}

const TASK_RANK = { not_started: 0, in_progress: 1, supplier_confirmed: 2, completed: 2 } as const;

/** DA-44 word of one task. */
function taskWord(item: ReadableItem): DealStatusWord {
  const status = item.task!.status;
  if (status === 'not_started') return 'Waiting to be taken';
  if (status === 'in_progress') return 'In progress';
  if (status === 'completed') return 'Completed';
  // DA-318: Flight too (the CRM records a supplier confirmation, never an issued ticket).
  return 'Confirmed by supplier';
}

/** DA-44 word of the viewer's least advanced own task (what still needs them); null when they have none. */
export function ownTaskWord(services: DealServicesView | null): DealStatusWord | null {
  const own = ownTaskItems(services);
  if (own.length === 0) return null;
  const first = [...own].sort((a, b) => TASK_RANK[a.task!.status] - TASK_RANK[b.task!.status] || a.itemNo - b.itemNo)[0]!;
  return taskWord(first);
}

function hasReadableTask(services: DealServicesView | null): boolean {
  return (services?.items ?? []).some((i) => i.task !== null);
}

function blockingCount(view: BookNowView): number {
  return view.checklist.filter((c) => c.blocking).length;
}

/**
 * One derivation over today's reads. A failed booking read is 'could_not_load',
 * never 'not_started'. null = no status word is provable for this viewer.
 */
export function dealBookingState(input: DealBookingInput): DealBookingState | null {
  const { book } = input;
  if (book.state === 'failed') return 'could_not_load';
  if (book.state === 'ok') {
    const view = book.view;
    const v = view.version;
    if (v?.serviceType === 'hotel') return 'hotel_legacy';
    // Book now switched off with nothing started: the B1 hotel panel rules apply (as today).
    if (!v && !view.serviceItemsEnabled) return limitedState(input);
    if (view.dealNotActive) return 'lost';
    if (!v) return 'not_started';
    if (v.status === 'draft') return blockingCount(view) > 0 ? 'in_progress' : 'ready_to_submit';
    const review = view.accountsReview?.status ?? null;
    if (review === 'returned') return 'returned';
    if (review === 'approved') return view.progress.fulfilled ? 'all_confirmed' : 'being_arranged';
    return 'waiting_for_accounts';
  }
  return limitedState(input);
}

/**
 * Viewers without a Book now view (Purchase, Flight, the Visa & Passport desk,
 * Accounts, or a database without Book now). Honest-status rule (lead ruling,
 * 19 October): only what their own reads prove.
 *   - No Accounts-review signal: never 'waiting_for_accounts', 'returned',
 *     'being_arranged' or 'all_confirmed'. Tasks are created when the booking
 *     is submitted, before Accounts decides (booking_confirm,
 *     20261119000300_b11_revision.sql:1230, task insert :1388 and :1430), so a
 *     readable task does not prove approval.
 *   - No lost signal: the lost-stage list is only in authz.lost_deal_stages
 *     (20261115000100_lost_deal_booking_block.sql:56), which the application
 *     cannot read, so the stage code alone proves nothing.
 * Order: the viewer's own task (DA-44 word); a submitted version ("Booking
 * submitted"); a readable draft; otherwise no status word.
 */
function limitedState(input: DealBookingInput): DealBookingState | null {
  if (!input.services.ok || !input.legacyBooking.ok) return 'could_not_load';
  const services = input.services.view;
  const version = services?.version ?? null;
  if (version?.serviceType === 'hotel' || (!version && input.legacyBooking.exists)) return 'hotel_legacy';
  if (ownTaskWord(services)) return 'own_task';
  if (version?.status === 'confirmed') return 'submitted';
  if (version?.status === 'draft') return 'in_progress';
  return null;
}

/** The header status, or undefined when no status word is provable (amended contract). */
export function dealStatus(input: DealBookingInput, state: DealBookingState | null = dealBookingState(input)): DealStatusVM | undefined {
  if (state === null) return undefined;
  if (state === 'own_task') {
    const word = ownTaskWord(input.services.ok ? input.services.view : null);
    return word ? { state, word } : undefined;
  }
  return { state, word: dealStatusWord(state) };
}

const DEPARTMENT_WORD: Record<ServiceDepartment, string> = {
  purchase: 'Purchase',
  flight: 'Flight',
  visa: 'the Visa and passport desk',
};

/** "Purchase and Flight" etc. from the services still open (DA-27); "the teams" when none is open. */
function arrangingDepartments(view: BookNowView | null, services: DealServicesView | null): string {
  const items = view?.items ?? services?.items ?? [];
  const open = new Set<ServiceDepartment>();
  for (const item of items) {
    if (item.state === 'cancelled') continue;
    const done = item.task?.status === 'supplier_confirmed' || item.task?.status === 'completed';
    if (!done) open.add(item.department);
  }
  const words = (['purchase', 'flight', 'visa'] as const).filter((d) => open.has(d)).map((d) => DEPARTMENT_WORD[d]);
  if (words.length === 0) return 'the teams';
  return words.length === 1 ? words[0]! : `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}`;
}

/**
 * Where an open booking goes (speed work, 1 January 2027). For a draft: the
 * step the overview page (/app/deals/[id]/book) would redirect to, worked out
 * with the same functions as the form's own view model (vm.initialStep), so
 * the form loads once instead of twice. Everything else: the overview page,
 * which still works for every case and every old link. The step needs only
 * each checklist item's code, section and blocking mark, none of which depend
 * on prices or on who is looking; the context below only affects texts, which
 * are not used here.
 */
export function bookingEntryHref(dealId: string, view: Pick<BookNowView, 'version' | 'checklist' | 'partsNotLoaded'> | null): string {
  const overview = `/app/deals/${dealId}/book`;
  if (view?.version?.status !== 'draft') return overview;
  // The checklist did not load here: the overview reads it again and decides.
  if (view.partsNotLoaded?.includes('checklist')) return overview;
  const checklist = bookingFormChecklist(view.checklist, {
    commercialAllowed: false,
    coverage: null,
    prices: undefined,
    party: { total: null, children: null, infants: null },
    itemIdByNo: new Map(),
  });
  return `${overview}/${firstOpenFormStep(formSectionStatus(checklist, true))}`;
}

/** Next line for viewers whose reads prove no booking step (lead ruling, 19 October; DA-112 lower case). */
export const SEE_SERVICES = 'see Services and tasks';

export interface DealActionResult {
  primary: DealPrimaryAction | null;
  next: DealNextVM;
}

/**
 * The one header primary and the "Next:" line for a state (copy §16.3). A
 * viewer who may not do the next step gets no primary; the Next line then
 * names who acts. Booking links go to existing pages only. Declutter DC1: no
 * actor ("· You"); the header writes the line with a capital and a final dot.
 */
export function dealPrimaryAction(state: DealBookingInput & { bookingState?: DealBookingState | null }): DealActionResult {
  const bookingState = state.bookingState === undefined ? dealBookingState(state) : state.bookingState;
  const view = state.book.state === 'ok' ? state.book.view : null;
  const services = state.services.ok ? state.services.view : null;
  const bookHref = `/app/deals/${state.dealId}/book`;
  const canEdit = view?.canEdit ?? false;
  const teamTasks: DealPrimaryAction | null = hasReadableTask(services)
    ? { kind: 'see_team_tasks', label: 'See team tasks', href: dealHref(state.dealId, 'services') }
    : null;
  if (bookingState === null) return { primary: teamTasks, next: { text: SEE_SERVICES } };
  switch (bookingState) {
    case 'own_task':
    case 'submitted':
      return { primary: teamTasks, next: { text: SEE_SERVICES } };
    case 'could_not_load':
      return { primary: null, next: { text: 'Booking did not load. Nothing was changed. Reload the page.' } };
    case 'not_started':
      return canEdit
        ? { primary: { kind: 'start_booking', label: 'Start booking' }, next: { text: 'start the booking' } }
        : { primary: null, next: { text: 'Sales on this deal or the branch Manager starts the booking' } };
    case 'in_progress': {
      const n = view ? blockingCount(view) : 0;
      const things = n === 1 ? '1 thing' : `${n} things`;
      if (canEdit) return { primary: { kind: 'continue_booking', label: 'Continue booking', href: bookingEntryHref(state.dealId, view) }, next: { text: `finish ${things}` } };
      return { primary: null, next: { text: 'Sales on this deal or the branch Manager finishes the booking' } };
    }
    case 'ready_to_submit':
      if (canEdit) {
        return {
          // Batch 2 (lead ruling): step 3 opened at the review section.
          primary: { kind: 'review_and_submit', label: 'Review and submit', href: `${bookHref}/finish#review` },
          next: { text: 'review and submit (step 3)' },
        };
      }
      return { primary: null, next: { text: 'the deal owner or branch Manager reviews and submits the booking' } };
    case 'waiting_for_accounts':
      return { primary: view ? { kind: 'view_booking', label: 'View booking', href: bookHref } : null, next: { text: 'Accounts checks the booking' } };
    case 'returned':
      if (view?.canOpenRevision) {
        return {
          primary: { kind: 'fix_and_send_again', label: 'Fix and send again', href: bookHref },
          next: { text: 'fix what Accounts asked for' },
        };
      }
      return {
        primary: view ? { kind: 'view_booking', label: 'View booking', href: bookHref } : null,
        // Opening a fix uses can_edit_booking_draft (assigned Sales too); lead ruling 19 October.
        next: { text: 'Sales on this deal or the branch Manager fixes what Accounts asked for' },
      };
    case 'being_arranged':
      return {
        primary: { kind: 'see_team_tasks', label: 'See team tasks', href: dealHref(state.dealId, 'services') },
        next: { text: `waiting for ${arrangingDepartments(view, services)} to arrange the services` },
      };
    case 'all_confirmed':
      return { primary: view ? { kind: 'view_booking', label: 'View booking', href: bookHref } : null, next: { text: 'Nothing waiting.' } };
    case 'lost':
      return view?.version
        ? { primary: { kind: 'view_booking', label: 'View booking', href: bookHref }, next: { text: 'nothing while the deal is lost or rejected in Bitrix' } }
        : { primary: null, next: { text: 'nothing while the deal is lost or rejected in Bitrix' } };
    case 'hotel_legacy':
      return {
        primary: state.legacyBooking.ok && state.legacyBooking.exists
          ? { kind: 'open_hotel_booking', label: 'Open hotel booking', href: `${dealHref(state.dealId, 'services')}#hotel-booking` }
          : null,
        next: { text: 'see the hotel booking under Services and tasks' },
      };
  }
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

/** Bitrix stage by name (B1-1); the switch ships Off, so Batch 1 shows the DA-93 fallback. */
export function dealStageName(stageId: string, names: BitrixNameLookup = BITRIX_NAMES_OFF) {
  return bitrixName(names, dealStageEntity(stageId), stageId);
}

/** Same owner rule as the Deals list (DEC-52: the owner's name only when the read returned it). */
export const dealOwnerVM = dealRowOwner;

function servicesProgressText(view: BookNowView | null, services: DealServicesView | null): string | undefined {
  const progress = view?.progress ?? services?.progress;
  if (!progress || progress.total === 0) return undefined;
  const done = progress.byState.supplierConfirmed + (progress.byState.completed ?? 0);
  return `Services: ${done} of ${progress.total} confirmed`;
}

export interface DealHeaderInput extends DealBookingInput {
  deal: DealDetail;
  /** loadDealLeadLink; shown on Overview only (the route reads it only for that tab). */
  leadLink: LeadLinkVM | null;
  /** Bitrix name map for this render (loadBitrixNameLookup); default switched off (DA-93). */
  names?: BitrixNameLookup;
}

export function buildDealHeader(input: DealHeaderInput): DealHeaderVM {
  const { deal } = input;
  const state = dealBookingState(input);
  const { primary, next } = dealPrimaryAction({ ...input, bookingState: state });
  const view = input.book.state === 'ok' ? input.book.view : null;
  const services = input.services.ok ? input.services.view : null;
  const review = view?.accountsReview;
  const progressText = servicesProgressText(view, services);
  const status = dealStatus(input, state);
  return {
    dealId: deal.id,
    reference: deal.reference,
    title: deal.title,
    ...(status ? { status } : {}),
    owner: dealOwnerVM(deal),
    next,
    primary,
    // DA-20 chip: only with the start action, while the Bitrix stage is not the Won stage.
    waitsForWon: primary?.kind === 'start_booking' && Boolean(view?.stage && !view.stage.isTriggerStage),
    bitrixLate: Boolean(deal.source?.stale),
    testRecord: !deal.source,
    lostInBitrix: Boolean(view?.dealNotActive),
    ...(review && review.status === 'returned'
      ? { returnNotice: { reviewedAt: review.reviewedAt, reason: review.reasonHidden ? null : review.reason, reasonHidden: review.reasonHidden } }
      : {}),
    ...(progressText ? { servicesProgressText: progressText } : {}),
  };
}

// ---------------------------------------------------------------------------
// Overview (no money)
// ---------------------------------------------------------------------------

const ASSIGNMENT_KIND_LABEL: Record<string, string> = {
  sales: 'Sales',
  purchase: 'Purchase',
  flight: 'Flight',
  visa: 'Visa and passport desk',
};

const DAY = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

function dayText(ymd: string): string {
  const time = Date.parse(`${ymd}T00:00:00Z`);
  return Number.isNaN(time) ? ymd : DAY.format(time);
}

/** "Goa · 12 Nov 2026 to 15 Nov 2026"; null when nothing is known. */
export function tripText(trip: { destination: string | null; start: string | null; end: string | null } | null | undefined): string | null {
  if (!trip) return null;
  const parts: string[] = [];
  const destination = trip.destination?.trim();
  if (destination) parts.push(destination);
  if (trip.start && trip.end) parts.push(`${dayText(trip.start)} to ${dayText(trip.end)}`);
  else if (trip.start) parts.push(`from ${dayText(trip.start)}`);
  return parts.length ? parts.join(' · ') : null;
}

/** One Overview service line: title, department and the task word only (never a budget, cost or rate). */
function overviewService(item: ReadableItem): DealOverviewServiceVM {
  const status = item.task?.status;
  return {
    itemNo: item.itemNo,
    title: item.title,
    departmentLabel: ASSIGNMENT_KIND_LABEL[item.department] ?? item.department,
    statusWord: item.task ? taskWord(item) : item.waitingForLaunch ? 'Waiting for the Visa desk to start' : 'No task yet',
    done: status === 'supplier_confirmed' || status === 'completed',
  };
}

/**
 * Overview money lines for price readers (R2). The same values the Money tab
 * shows (final selling total, still to pay), from the same booking read; never
 * built for a withheld viewer; absent when neither value is known.
 */
export function buildDealOverviewMoney(deal: DealDetail, view: BookNowView | null): DealOverviewMoneyVM | undefined {
  if (!canSeeDealMoney(deal) || !view) return undefined;
  const sellingTotal = paise(view.commercials?.sellingTotalPaise) ?? paise(view.claims?.sellingTotalPaise);
  const stillToPay = paise(view.claims?.balancePaise);
  if (sellingTotal === null && stillToPay === null) return undefined;
  return { sellingTotal, stillToPay };
}

export interface DealOverviewExtras {
  /** The Book now read (price readers' money lines come only from here). */
  view?: BookNowView | null;
  /** Tabs this viewer may open (the summary links only to these). */
  visible?: readonly DealTab[];
  /** loadDealLeadLink ("from lead …" in the Bitrix row); null or absent = not readable. */
  leadLink?: LeadLinkVM | null;
}

export function buildDealOverview(
  deal: DealDetail,
  services: DealServicesView | null,
  names: BitrixNameLookup = BITRIX_NAMES_OFF,
  extras: DealOverviewExtras = {},
): DealOverviewVM {
  const view = extras.view ?? null;
  const travellers = services?.travellers;
  const source = deal.source;
  const visible = extras.visible ?? DEAL_TABS;
  const items: ReadableItem[] = view?.items ?? services?.items ?? [];
  const money = buildDealOverviewMoney(deal, view);
  const progressText = servicesProgressText(view, services);
  const leadLink = extras.leadLink;
  return {
    team: deal.assignments.map((a) => ({
      kindLabel: ASSIGNMENT_KIND_LABEL[a.kind] ?? a.kind.charAt(0).toUpperCase() + a.kind.slice(1),
      isYou: a.isYou,
    })),
    tripText: tripText(services?.trip),
    // Absent for Purchase and Flight (the services DTO omits travellers for them).
    travellersText: travellers && travellers.length > 0 ? (travellers.length === 1 ? '1 traveller' : `${travellers.length} travellers`) : null,
    services: items.filter((i) => i.state !== 'cancelled').sort((a, b) => a.itemNo - b.itemNo).map(overviewService),
    ...(progressText ? { servicesProgressText: progressText } : {}),
    ...(money ? { money } : {}),
    links: {
      services: dealHref(deal.id, 'services'),
      ...(money && visible.includes('money') ? { money: dealHref(deal.id, 'money') } : {}),
    },
    ...(source ? { bitrix: { sourceDealId: source.sourceDealId, stage: dealStageName(source.stageId, names) } } : {}),
    ...(leadLink ? { leadLink: { href: leadLink.href, reference: leadLink.reference } } : {}),
  };
}

// ---------------------------------------------------------------------------
// Money (the only VM with amounts)
// ---------------------------------------------------------------------------

function paise(value: string | number | null | undefined): string | null {
  if (value === null || value === undefined || value === '') return null;
  return formatPaise(value);
}

/** Claim states still waiting for Accounts ("Reported, waiting for Accounts"). */
const OPEN_CLAIM_STATUSES = new Set(['reported', 'recorded', 'pending_clearance']);

/** Exactly the keys of one checked receipt (deal_checked_receipts, 20261214000250). */
const CheckedReceiptSchema = z.object({
  id: z.string().min(1),
  receiptNo: z.string().min(1).max(60),
  amountPaise: z.string().regex(/^(0|[1-9][0-9]{0,18})$/),
  mode: z.enum(['bank_transfer', 'upi', 'cash', 'cheque']),
  receivedOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  status: z.enum(['verified', 'cleared']),
});

/**
 * Parses the deal_checked_receipts reply. A malformed reply is 'error' (the
 * list says it could not be loaded), never an empty list. Keys are copied
 * explicitly; the amount is formatted here from whole paise.
 */
export function toDealCheckedReceipts(data: unknown): DealCheckedReceiptVM[] | 'error' {
  const parsed = z.array(CheckedReceiptSchema).safeParse(data);
  if (!parsed.success) return 'error';
  return parsed.data.map((r) => ({ id: r.id, receiptNo: r.receiptNo, amount: formatPaise(r.amountPaise), mode: r.mode, receivedOn: r.receivedOn, status: r.status }));
}

function claimsSummary(c: NonNullable<BookNowView['claims']>): DealClaimsSummaryVM {
  return {
    reported: formatPaise(c.reportedPaise),
    reportedIsZero: BigInt(c.reportedPaise) === 0n,
    confirmed: formatPaise(c.confirmedPaise),
    balance: paise(c.balancePaise),
    open: c.claims
      .filter((x) => OPEN_CLAIM_STATUSES.has(x.displayStatus))
      .map((x) => ({ claimId: x.claimId, amount: formatPaise(x.amountPaise), paidOn: x.paidOn, mode: x.mode, status: x.displayStatus })),
  };
}

/**
 * Money tab model, or undefined for every viewer whose deal DTO says
 * 'withheld' (Purchase, Flight, Visa, Sales without price access). Never
 * destinations, cheque numbers, payer names, references, proof files or
 * Accounts names. `receipts` is the parsed deal_checked_receipts reply; the
 * route reads it only for a price reader with no desk role.
 */
export function buildDealMoney(deal: DealDetail, view: BookNowView | null, receipts?: DealCheckedReceiptVM[] | 'error'): DealMoneyVM | undefined {
  if (!canSeeDealMoney(deal)) return undefined;
  const money: DealMoneyVM = {};
  if (view && (view.commercials !== undefined || view.plan !== undefined)) {
    money.booking = {
      finalSellingTotal: paise(view.commercials?.sellingTotalPaise),
      plan: view.plan && view.plan.length > 0 ? view.plan.map((p) => ({ label: p.label, amount: formatPaise(p.amountPaise), dueDate: p.dueDate || null })) : null,
    };
  }
  if (view?.claims) money.claims = claimsSummary(view.claims);
  if (receipts !== undefined) money.receipts = receipts === 'error' ? 'error' : receipts.map((r) => ({ ...r }));
  return money;
}

// ---------------------------------------------------------------------------
// History (money-free)
// ---------------------------------------------------------------------------

const BOOKING_VERSION_WORD = { draft: 'Draft', confirmed: 'Submitted', superseded: 'Replaced', discarded: 'Discarded' } as const;

export interface DealHistoryInput {
  book: DealBookingInput['book'];
  /** The viewer's Money model; payment events only when it carries claims. */
  money: DealMoneyVM | undefined;
  /**
   * Flight build: loadDealFlightHistory (Sales owner, branch Manager, Accounts).
   * null / undefined = not readable for this viewer (no Flight group);
   * 'error' = the flight read failed (History shows the could-not-load line).
   */
  flightHistory?: DealFlightHistoryDTO | null | 'error';
  /**
   * Visa build: loadDealVisaHistory (Sales owner, branch Manager).
   * null / undefined = not readable for this viewer (no "Visa and passport" group);
   * 'error' = the visa read failed (History shows the could-not-load line).
   */
  visaHistory?: DealVisaHistoryDTO | null | 'error';
}

/**
 * History events, every one from a read the database already filters by role.
 * Order: booking versions newest first (each followed by its Accounts review),
 * then reported payments newest first. No quotation events (declutter DC1).
 * A failed booking read is 'error' (never an empty history).
 */
export function buildDealHistory(input: DealHistoryInput): DealHistoryVM {
  if (input.book.state === 'failed') return { state: 'error' };
  const events: DealHistoryEventVM[] = [];
  const view = input.book.state === 'ok' ? input.book.view : null;
  const versions = [...(view?.history ?? [])].sort((a, b) => b.versionNo - a.versionNo);
  for (const h of versions) {
    events.push({ kind: 'booking_version', id: h.versionId, at: h.confirmedAt, versionNo: h.versionNo, statusText: BOOKING_VERSION_WORD[h.status], changeClass: h.changeClass });
    if (h.reviewStatus) {
      events.push({
        kind: 'accounts_review',
        id: `${h.versionId}:review`,
        at: null,
        versionNo: h.versionNo,
        reviewStatus: h.reviewStatus,
        reason: h.reviewReasonHidden ? null : h.reviewReason,
        reasonHidden: h.reviewReasonHidden,
      });
    }
  }
  if (input.money?.claims && view?.claims) {
    const claims = [...view.claims.claims].sort((a, b) => (a.reportedAt < b.reportedAt ? 1 : a.reportedAt > b.reportedAt ? -1 : 0));
    for (const c of claims) events.push({ kind: 'payment_reported', id: c.claimId, at: c.reportedAt, status: c.displayStatus });
  }
  // Flight build: the Deal's flight events, newest first as the read returns them (explicit key copy).
  // A failed flight read keeps the rest of History and marks only the Flight group as not loaded.
  if (input.flightHistory && input.flightHistory !== 'error') {
    input.flightHistory.events.forEach((e, index) => {
      events.push({
        kind: 'flight_event',
        id: `flight:${e.taskId}:${e.at}:${index}`,
        at: e.at,
        flightKind: e.kind,
        taskId: e.taskId,
        flightTitle: e.flightTitle,
        byName: e.byName,
        byYou: e.byYou,
        note: e.note,
        changeNo: e.changeNo,
      });
    });
  }
  // Visa build: the Deal's visa events, newest first as the read returns them (explicit key copy; no
  // fee, reference, e-mail or passport number exists in the read). A failed visa read marks only its group.
  if (input.visaHistory && input.visaHistory !== 'error') {
    input.visaHistory.events.forEach((e, index) => {
      events.push({
        kind: 'visa_event',
        id: `visa:${e.taskId}:${e.at}:${index}`,
        at: e.at,
        visaKind: e.kind,
        taskId: e.taskId,
        title: e.title,
        travellerName: e.travellerName,
        byName: e.byName,
        byYou: e.byYou,
        note: e.note,
        clubSize: e.clubSize,
      });
    });
  }
  const vm: DealHistoryVM = { state: 'ok', events };
  if (input.flightHistory === 'error') vm.flightUnavailable = true;
  if (input.visaHistory === 'error') vm.visaUnavailable = true;
  return vm;
}

export type DealHistoryGroupKey = 'booking' | 'payments' | 'flight' | 'visa';

/** One heading per History group (lead ruling 5: grouped History, each group headed). No Quotations group (DC1). */
export const DEAL_HISTORY_GROUP_HEADING: Record<DealHistoryGroupKey, string> = {
  booking: 'Booking versions and Accounts reviews',
  payments: 'Reported payments',
  flight: 'Flight',
  visa: 'Visa and passport',
};

/** Flight build: the one line shown in the Flight group when only the flight read failed. */
export const DEAL_HISTORY_FLIGHT_UNAVAILABLE_TEXT = 'Flight history could not be loaded. Nothing was changed. Reload the page to try again.';

/** Visa build: the one line shown in the "Visa and passport" group when only the visa read failed. */
export const DEAL_HISTORY_VISA_UNAVAILABLE_TEXT = 'Visa and passport history could not be loaded. Nothing was changed. Reload the page to try again.';

export interface DealHistoryGroup {
  key: DealHistoryGroupKey;
  heading: string;
  events: DealHistoryEventVM[];
  /** Flight / Visa build: true only for the Flight or "Visa and passport" group when its read failed (events is then empty). */
  unavailable?: true;
}

/**
 * The History events split into their groups, in buildDealHistory's order
 * (each group newest first). Empty groups are left out, so every group shown
 * has a heading and at least one event, except the Flight group when
 * `flightUnavailable` is set: it is then listed last with `unavailable: true`
 * and no events (show DEAL_HISTORY_FLIGHT_UNAVAILABLE_TEXT). The Visa build's
 * "Visa and passport" group follows the same rule with `visaUnavailable`
 * (DEAL_HISTORY_VISA_UNAVAILABLE_TEXT).
 */
export function dealHistoryGroups(events: DealHistoryEventVM[], opts: { flightUnavailable?: boolean; visaUnavailable?: boolean } = {}): DealHistoryGroup[] {
  const groupOf = (e: DealHistoryEventVM): DealHistoryGroupKey =>
    e.kind === 'payment_reported' ? 'payments' : e.kind === 'flight_event' ? 'flight' : e.kind === 'visa_event' ? 'visa' : 'booking';
  const groups: DealHistoryGroup[] = (['booking', 'payments', 'flight', 'visa'] as const)
    .map((key) => ({ key, heading: DEAL_HISTORY_GROUP_HEADING[key], events: events.filter((e) => groupOf(e) === key) }))
    .filter((g) => g.events.length > 0);
  if (opts.flightUnavailable) groups.push({ key: 'flight', heading: DEAL_HISTORY_GROUP_HEADING.flight, events: [], unavailable: true });
  if (opts.visaUnavailable) groups.push({ key: 'visa', heading: DEAL_HISTORY_GROUP_HEADING.visa, events: [], unavailable: true });
  return groups;
}

// ---------------------------------------------------------------------------
// Documents (B1-2: Atlas's loadDealDocuments rows, links already built to the
// existing download routes by src/modules/deals/documents.ts)
// ---------------------------------------------------------------------------

/** Explicit key copy of the read's rows (DTO allowlist); 'error' stays an error, never "No documents". */
export function toDealDocumentsVM(rows: DealDocumentRow[] | 'error'): DealDocumentsVM {
  if (rows === 'error') return { state: 'error' };
  return {
    state: 'ok',
    rows: rows.map((r) => ({ kind: r.kind, id: r.id, fileName: r.fileName, mime: r.mime, uploadedAt: r.uploadedAt, context: { ...r.context }, href: r.href }) as DealDocumentRow),
  };
}

// ---------------------------------------------------------------------------
// Whole workspace
// ---------------------------------------------------------------------------

export interface DealWorkspaceInput extends DealHeaderInput {
  /** Raw `?tab=` value. */
  tab: unknown;
  /** Documents rows (loadDealDocuments) when the Documents tab is open; undefined = not read. */
  documents?: DealDocumentRow[] | 'error';
  /** True when the B1-2 read exists on this database (decides tab visibility before the rows are read). */
  documentsAvailable?: boolean;
  /** canListDealMessages for this viewer (decided by the route from the relation and roles); default false. */
  messagesListed?: boolean;
  /** canListDealMoney for this viewer (decided by the route from the Deal and roles); default canSeeDealMoney(deal). */
  moneyListed?: boolean;
  /** Flight build: loadDealFlightHistory when the History tab is open; undefined = not read. */
  flightHistory?: DealFlightHistoryDTO | null | 'error';
  /** Visa build: loadDealVisaHistory when the History tab is open; undefined = not read. */
  visaHistory?: DealVisaHistoryDTO | null | 'error';
  /**
   * Declutter DC1: toDealCheckedReceipts(deal_checked_receipts) when the Money tab is open for a price reader with
   * no desk role; undefined = not read (or refused: no section).
   */
  receipts?: DealCheckedReceiptVM[] | 'error';
}

/** The tabs this viewer may open and the one to render, from the reads the route already has. */
export function dealTabsFor(input: Pick<DealWorkspaceInput, 'deal' | 'tab' | 'documentsAvailable' | 'messagesListed' | 'moneyListed' | 'book' | 'services'>): {
  visible: DealTab[];
  current: DealTab;
} {
  const visible = visibleDealTabs({
    money: input.moneyListed ?? canSeeDealMoney(input.deal),
    documents: Boolean(input.documentsAvailable),
    messages: Boolean(input.messagesListed),
  });
  const view = input.book.state === 'ok' ? input.book.view : null;
  const services = input.services.ok ? input.services.view : null;
  const fallback = defaultDealTab({ relation: input.deal.relation, hasServices: dealHasServices(view, services) }, visible);
  return { visible, current: parseDealTab(input.tab, visible, fallback) };
}

/** Only the current tab's model is built; the other tab models are left out (no hidden payload). */
export function buildDealWorkspace(input: DealWorkspaceInput): DealWorkspaceVM {
  const { visible, current } = dealTabsFor(input);
  const view = input.book.state === 'ok' ? input.book.view : null;
  const services = input.services.ok ? input.services.view : null;
  const workspace: DealWorkspaceVM = {
    header: buildDealHeader(input),
    tabs: dealTabItems(input.deal.id, visible, current),
    current,
  };
  if (current === 'overview') workspace.overview = buildDealOverview(input.deal, services, input.names, { view, visible, leadLink: input.leadLink });
  if (current === 'money') {
    const money = buildDealMoney(input.deal, view, input.receipts);
    if (money) workspace.money = money;
  }
  if (current === 'history') {
    // The money model is consulted only to decide payment events; it is not attached to History.
    workspace.history = buildDealHistory({
      book: input.book, money: buildDealMoney(input.deal, view), flightHistory: input.flightHistory, visaHistory: input.visaHistory,
    });
  }
  if (current === 'documents' && input.documents !== undefined) workspace.documents = toDealDocumentsVM(input.documents);
  return workspace;
}
