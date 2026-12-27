/*
 * Department task lists (Batch 4, screen plan PU-01 / FL-01 / VI-01): the
 * tabs "Not taken · Mine · All" over the full list the database already
 * returned. Pure helpers: the route parses `?show=`, the view filters the
 * rows it was given. No extra read, nothing hidden is sent.
 *
 * Desk counts (issues batch 1, QF, 16 December 2026): one rule on Purchase,
 * Flight and Visa. A desk person who holds open work lands on Mine, anyone
 * else on Not taken (the branch Manager on All, as before); Mine means open
 * work only; the menu badge and Home's desk row count not taken plus mine
 * open. Because a taker's landing tab now depends on their rows, a bare
 * address (`/app/flight`) means "the landing tab" and every taker link names
 * its tab (`?show=not_taken`); old `?show=` addresses keep their meaning.
 *
 * Queues (issues batch 5, QU5, 16 December 2026): four tabs "New tasks · My
 * tasks · Completed · All" (the branch Manager: New tasks · Completed · All).
 * The address values stay `not_taken`, `mine`, `all`; `completed` is new.
 * Every tab link names its tab (`?show=`), the Manager's All included; the
 * bare address still opens the landing tab. Each desk passes its own tab
 * rules (QueueTabRules) to filterQueueBy and queueTabCounts.
 */

export type QueueShow = 'not_taken' | 'mine' | 'completed' | 'all';

export const QUEUE_SHOW_LABEL: Record<QueueShow, string> = { not_taken: 'New tasks', mine: 'My tasks', completed: 'Completed', all: 'All' };

/** Takers (the department role) get My tasks; a branch Manager only follows progress (QU5: New tasks, Completed, All). */
export function queueShowsFor(canTakeTasks: boolean): QueueShow[] {
  return canTakeTasks ? ['not_taken', 'mine', 'completed', 'all'] : ['not_taken', 'completed', 'all'];
}

/**
 * The landing tab. QF: a taker who holds open work lands on Mine, else Not
 * taken; the branch Manager lands on All (screen plan, unchanged).
 */
export function defaultQueueShow(canTakeTasks: boolean, holdsOpenWork = false): QueueShow {
  if (!canTakeTasks) return 'all';
  return holdsOpenWork ? 'mine' : 'not_taken';
}

/** Server allowlist: anything else is the landing tab. */
export function parseQueueShow(raw: string | string[] | undefined, canTakeTasks: boolean, holdsOpenWork = false): QueueShow {
  const v = Array.isArray(raw) ? raw[0] : raw;
  const shows = queueShowsFor(canTakeTasks);
  return shows.some((s) => s === v) ? (v as QueueShow) : defaultQueueShow(canTakeTasks, holdsOpenWork);
}

/**
 * The `?show=` value a link carries. QU5: every tab link names its tab, the
 * branch Manager's All included (the landing tab depends on the viewer's work,
 * so a bare tab link would not be stable). `canTakeTasks` is kept so older
 * callers still compile; the bare address still opens the landing tab.
 */
export function queueShowParam(show: QueueShow, _canTakeTasks?: boolean): QueueShow {
  return show;
}

/** The address of a tab (queueShowParam decides whether `?show=` is written). */
export function queueShowHref(basePath: string, show: QueueShow, canTakeTasks: boolean): string {
  const param = queueShowParam(show, canTakeTasks);
  return param ? `${basePath}?show=${param}` : basePath;
}

interface Takeable {
  status: string;
  assigneeName: string | null;
  assignedToYou: boolean;
}

/** Not taken = nobody holds it and it is not finished. */
export function isNotTaken(t: Takeable): boolean {
  return !t.assignedToYou && !t.assigneeName && t.status === 'not_started';
}

/** Finished task statuses: Purchase and Flight 'supplier_confirmed', Visa 'completed'. */
const DONE_TASK_STATUSES: readonly string[] = ['supplier_confirmed', 'completed'];

/** QU5: a finished task (Completed tab) that no queue flag still marks as needing its holder. */
export function isCompletedTask<T extends Takeable>(t: T, stillNeedsYou?: (t: T) => boolean): boolean {
  return DONE_TASK_STATUSES.includes(t.status) && !stillNeedsYou?.(t);
}

/** QF: the viewer's own work that is not finished yet (the same tasks the Home and menu counts call "mine"). */
export function isMineOpen(t: Takeable): boolean {
  return t.assignedToYou && !DONE_TASK_STATUSES.includes(t.status);
}

/**
 * QF Mine: own open work, plus an own finished task that a queue flag still
 * marks as needing the person (`stillNeedsYou`; Purchase: trip cancelled), so
 * follow-up work never drops out of their tab.
 */
export function isMine<T extends Takeable>(t: T, stillNeedsYou?: (t: T) => boolean): boolean {
  return isMineOpen(t) || (t.assignedToYou && !!stillNeedsYou?.(t));
}

export function filterQueue<T extends Takeable>(tasks: T[], show: QueueShow, stillNeedsYou?: (t: T) => boolean): T[] {
  return filterQueueBy(tasks, show, takeableTabRules(stillNeedsYou));
}

/**
 * QU5: what each tab holds, per desk (Purchase tasks, Flight Deal groups, Visa
 * tasks). New = nobody holds it and it is not finished; Mine = the viewer's
 * open work; Completed = finished with nothing left for its holder.
 */
export interface QueueTabRules<T> {
  isNew(row: T): boolean;
  isMine(row: T): boolean;
  isCompleted(row: T): boolean;
}

/** The rows of one tab, in the order given. All = every row. */
export function filterQueueBy<T>(rows: readonly T[], show: QueueShow, rules: QueueTabRules<T>): T[] {
  if (show === 'not_taken') return rows.filter((r) => rules.isNew(r));
  if (show === 'mine') return rows.filter((r) => rules.isMine(r));
  if (show === 'completed') return rows.filter((r) => rules.isCompleted(r));
  return [...rows];
}

/** The count on each tab, from the rows already loaded. */
export function queueTabCounts<T>(rows: readonly T[], rules: QueueTabRules<T>): Record<QueueShow, number> {
  return {
    not_taken: rows.filter((r) => rules.isNew(r)).length,
    mine: rows.filter((r) => rules.isMine(r)).length,
    completed: rows.filter((r) => rules.isCompleted(r)).length,
    all: rows.length,
  };
}

/** The tab rules of a plain task row (status, assignee): the shared default. */
export function takeableTabRules<T extends Takeable>(stillNeedsYou?: (t: T) => boolean): QueueTabRules<T> {
  return {
    isNew: (t) => isNotTaken(t),
    isMine: (t) => isMine(t, stillNeedsYou),
    isCompleted: (t) => isCompletedTask(t, stillNeedsYou),
  };
}

/**
 * QU5 old addresses: a list address whose retired chip meant "finished tasks"
 * (Purchase `?chip=confirmed`, Visa `?only=completed`) opens the Completed tab
 * when it named no tab, All or Mine; the chip itself is always dropped (it is
 * no longer offered). Any other `?show=` keeps its tab.
 */
export function resolveCompletedChip(rawShow: unknown, chipMeansCompleted: boolean): { show: string | string[] | undefined; dropChip: boolean } {
  const v = Array.isArray(rawShow) ? rawShow[0] : rawShow;
  const show = typeof v === 'string' ? v : undefined;
  if (!chipMeansCompleted) return { show, dropChip: false };
  if (show === undefined || show === 'all' || show === 'mine') return { show: 'completed', dropChip: true };
  return { show, dropChip: true };
}

// ---------------------------------------------------------------------------
// R3 queue pattern (design plan 1.2, C2): search, status chips and sort over
// the rows the database already returned. Pure helpers; the address carries
// `?show=&q=&chip=&sort=` so every filter is a link and keeps the back button.
// ---------------------------------------------------------------------------

export type QueueSort = 'soonest' | 'latest' | 'deal';
export const QUEUE_SORTS = ['soonest', 'latest', 'deal'] as const satisfies readonly QueueSort[];
export const DEFAULT_QUEUE_SORT: QueueSort = 'soonest';
export const QUEUE_SORT_LABEL: Record<QueueSort, string> = {
  soonest: 'Soonest travel first',
  latest: 'Latest travel first',
  deal: 'Deal reference',
};
export const QUEUE_SORT_OPTIONS = QUEUE_SORTS.map((value) => ({ value, label: QUEUE_SORT_LABEL[value] }));

/** Longest search kept from the address (longer input is cut, never refused). */
export const QUEUE_SEARCH_MAX = 100;

export interface QueueQuery<C extends string = string> {
  /** Search words as typed (trimmed, spaces collapsed); '' = no search. */
  q: string;
  /** The chosen status chip; null = none. */
  chip: C | null;
  sort: QueueSort;
}

type Raw = string | string[] | undefined;
const first = (raw: unknown): string | undefined => {
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' ? v : undefined;
};

/** `?q=`: first value, spaces collapsed, trimmed, at most 100 characters; '' = no search. */
export function parseQueueSearch(raw: unknown): string {
  return (first(raw) ?? '').replace(/\s+/g, ' ').trim().slice(0, QUEUE_SEARCH_MAX);
}

/** `?sort=`: server allowlist; anything else is soonest travel first. */
export function parseQueueSort(raw: unknown): QueueSort {
  const v = first(raw);
  return v !== undefined && (QUEUE_SORTS as readonly string[]).includes(v) ? (v as QueueSort) : DEFAULT_QUEUE_SORT;
}

/** Server allowlist for the toolbar values: unknown chips and sorts are ignored, never an error. */
export function parseQueueQuery<C extends string>(raw: { q?: Raw; chip?: Raw; sort?: Raw }, chips: readonly C[]): QueueQuery<C> {
  const chipRaw = first(raw.chip);
  return {
    q: parseQueueSearch(raw.q),
    chip: chipRaw !== undefined && (chips as readonly string[]).includes(chipRaw) ? (chipRaw as C) : null,
    sort: parseQueueSort(raw.sort),
  };
}

/** True when every search word appears somewhere in the row's fields (case does not matter). Empty search = true. */
export function matchesSearch(q: string, fields: ReadonlyArray<string | null | undefined>): boolean {
  const words = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return true;
  const hay = fields.filter(Boolean).join(' ').toLowerCase();
  return words.every((w) => hay.includes(w));
}

/**
 * Sorted copy (one rule for the Purchase, Flight and Visa queues). Soonest /
 * latest compare the travel day (YYYY-MM-DD); rows with no travel day always
 * go last; the same day orders by Deal reference. Deal reference sorts by
 * reference (numbers in order), then soonest travel. Remaining ties keep the
 * order the database returned.
 */
export function sortQueue<T>(rows: readonly T[], sort: QueueSort, travelDay: (row: T) => string | null | undefined, dealRef: (row: T) => string): T[] {
  const byDay = (a: T, b: T, dir: 1 | -1) => {
    const x = travelDay(a) || null;
    const y = travelDay(b) || null;
    if (x === y) return 0;
    if (!x) return 1;
    if (!y) return -1;
    return x < y ? -dir : dir;
  };
  const byRef = (a: T, b: T) => dealRef(a).localeCompare(dealRef(b), 'en', { numeric: true, sensitivity: 'base' });
  return rows
    .map((row, i) => ({ row, i }))
    .sort((a, b) => {
      const c = sort === 'deal' ? byRef(a.row, b.row) || byDay(a.row, b.row, 1) : byDay(a.row, b.row, sort === 'soonest' ? 1 : -1) || byRef(a.row, b.row);
      return c || a.i - b.i;
    })
    .map((x) => x.row);
}

/** A row's "Next step": words, and the one row button when the viewer can act. */
export interface RowNext {
  text: string;
  button?: { label: string; href: string; primary?: boolean };
  /**
   * DC3: the row button takes the task itself ("Take"); the row then shows no words beside it
   * (prototype rowNext, 3 Dec 2026). `button.href` stays as the fallback link when no take action is passed.
   */
  take?: boolean;
}

/**
 * One list address: empty and default values are left out, keys in a fixed
 * order (show, only, q, chip, sort). `only` is the Flight and Visa chip (Home's
 * links), `chip` the Purchase one.
 */
export function queueAddress(
  basePath: string,
  params: { show?: string | null; only?: string | null; q?: string | null; chip?: string | null; sort?: QueueSort | null },
): string {
  const qs = new URLSearchParams();
  if (params.show) qs.set('show', params.show);
  if (params.only) qs.set('only', params.only);
  if (params.q) qs.set('q', params.q);
  if (params.chip) qs.set('chip', params.chip);
  if (params.sort && params.sort !== DEFAULT_QUEUE_SORT) qs.set('sort', params.sort);
  const s = qs.toString();
  return s ? `${basePath}?${s}` : basePath;
}

// ---------------------------------------------------------------------------
// Flight and Visa desk queues (R3, C2): the same pattern with the `?only=`
// chip that Home's rows already link to ("/app/flight?show=mine&only=ready").
// ---------------------------------------------------------------------------

export interface DeskQueueQuery {
  show: QueueShow;
  only?: string | null;
  q?: string;
  sort?: QueueSort;
}

/** The desk queue address for a tab, chip, search and sort; the default sort is left out (QU5: the tab is always named). */
export function deskQueueHref(basePath: string, canTakeTasks: boolean, query: DeskQueueQuery): string {
  return queueAddress(basePath, { show: queueShowParam(query.show, canTakeTasks), only: query.only, q: query.q, sort: query.sort });
}

/** Hidden fields the toolbar keeps on submit: the tab and the chip (never a page number). */
export function deskToolbarKeep(canTakeTasks: boolean, query: DeskQueueQuery): Record<string, string> | undefined {
  const keep: Record<string, string> = {};
  const show = queueShowParam(query.show, canTakeTasks);
  if (show) keep.show = show;
  if (query.only) keep.only = query.only;
  return Object.keys(keep).length ? keep : undefined;
}

