import type { StatusTone } from '@/components/ui/badge';
import { formatPaise } from '@/modules/deals/dto';
import { rupeesToPaise } from '@/lib/money';
import type { BillRow, BillsFilter, BillShow, OfficialResult, PilotCheckView } from './bill-types';

/*
 * Bills screens (issues batch 6, contract 10.6): the words, the address and
 * the small sums of the Bills list, the bill panel, the Pilot check and the
 * Deal bills card. Wording from the billing prototype (72-billing.js
 * result, attention, statusCell, nextCell, costFacts, pilotPage) as revised
 * by feature-inventory fixes-accounts.md "Bills and the bill panel" and
 * bl-brief item 8, plus the batch 6 lines ("Ready to release", "Deal
 * completed on 21 Dec", "Waiting for the trip work to finish", "Includes a
 * discount of ₹2,000"). Pure: no React, no server imports, so client
 * components and unit tests share it. Status is always words (with an icon
 * on screen), never colour alone.
 */

/** Bills replace Accounts › Customer documents at the same address (bl-brief item 8). */
export const BILLS_PATH = '/app/accounts/documents';
export const PILOT_PATH = '/app/accounts/documents/pilot';
export const PILOT_CSV_PATH = '/app/accounts/documents/pilot/export';

type Query = Record<string, string | string[] | undefined>;
const one = (q: Query, k: string): string | undefined => {
  const v = q[k];
  return typeof v === 'string' && v.length <= 120 ? v : undefined;
};
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: string | undefined) => (v && UUID.test(v) ? v.toLowerCase() : undefined);
const SHOWS: readonly Exclude<BillShow, 'all'>[] = ['not_paired', 'no_cost', 'held'];

/**
 * The Bills address, an allowlist parse. Older links keep working: the
 * Customer documents presets `preset=toCheck` / `toCheck=1` (daily check,
 * "Bills to check") open the held drafts, `toRelease=1` opens "Ready to
 * release", and `deal=` / `dealReference=` (notices) become the search.
 */
export function parseBillsFilter(q: Query): { filter: BillsFilter; after: string | null; doc: string | null } {
  const filter: BillsFilter = {};
  const show = one(q, 'show');
  if (show && (SHOWS as readonly string[]).includes(show)) filter.show = show as Exclude<BillShow, 'all'>;
  else if (one(q, 'preset') === 'toCheck' || one(q, 'toCheck') === '1') filter.show = 'held';
  if (!filter.show && (one(q, 'ready') === '1' || one(q, 'toRelease') === '1')) filter.ready = true;
  const text = (one(q, 'q') ?? one(q, 'deal') ?? one(q, 'dealReference'))?.trim();
  if (text) filter.q = text.slice(0, 60);
  const branch = uuid(one(q, 'branch'));
  if (branch) filter.branchId = branch;
  const after = one(q, 'after');
  return { filter, after: after && after.length <= 200 ? after : null, doc: uuid(one(q, 'doc')) ?? null };
}

/** The address of a filter ("" when empty), with an optional cursor and open bill. */
export function billsQuery(f: BillsFilter, extra: { after?: string | null; doc?: string | null } = {}): string {
  const p = new URLSearchParams();
  if (f.show) p.set('show', f.show);
  if (f.ready) p.set('ready', '1');
  if (f.q) p.set('q', f.q);
  if (f.branchId) p.set('branch', f.branchId);
  if (extra.after) p.set('after', extra.after);
  if (extra.doc) p.set('doc', extra.doc);
  const s = p.toString();
  return s ? `?${s}` : '';
}

export const isEmptyBillsFilter = (f: BillsFilter): boolean => !f.show && !f.ready && !f.q && !f.branchId;

/** The read's filter: batch 6 adds `ready: true`; the other keys are the billing branch's. */
export function readFilterOf(f: BillsFilter): { show?: BillShow; ready?: true; q?: string; branchId?: string } {
  return { ...(f.show ? { show: f.show } : {}), ...(f.ready ? { ready: true as const } : {}), ...(f.q ? { q: f.q } : {}), ...(f.branchId ? { branchId: f.branchId } : {}) };
}

export interface BillQuick {
  id: 'all' | 'ready' | 'held' | 'not_paired' | 'no_cost';
  label: string;
  filter: BillsFilter;
  /** Accounts only (the branch Manager never sees drafts). */
  accountsOnly?: boolean;
}

/** Quick views as chip links. "Ready to release" is batch 6 (contract 10.6). */
export const BILL_QUICK: readonly BillQuick[] = [
  { id: 'all', label: 'All bills', filter: {} },
  { id: 'ready', label: 'Ready to release', filter: { ready: true }, accountsOnly: true },
  { id: 'held', label: 'Bills to check', filter: { show: 'held' }, accountsOnly: true },
  { id: 'not_paired', label: 'Not paired yet', filter: { show: 'not_paired' } },
  { id: 'no_cost', label: 'Cost not recorded', filter: { show: 'no_cost' } },
];

/** The quick view a filter is (search and branch kept), or null. */
export function quickOf(f: BillsFilter): BillQuick['id'] {
  if (f.ready) return 'ready';
  return f.show ?? 'all';
}

// ---------------------------------------------------------------------------
// Money and dates
// ---------------------------------------------------------------------------

const abs = (paise: string): string => (paise.startsWith('-') ? paise.slice(1) : paise);
/** "₹2,000" or "₹2,000.50" (whole paise; a minus is dropped, the words say which way; whole rupees print without ".00"). */
export const rupees = (paise: string | null | undefined): string =>
  paise === null || paise === undefined || !/^-?\d+$/.test(paise) ? '—' : formatPaise(abs(paise)).replace(/\.00$/, '');
const isPositive = (paise: string | null | undefined): boolean => !!paise && /^\d+$/.test(paise) && BigInt(paise) > 0n;

const SHORT_DAY = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' });
const SHORT_DAY_UTC = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', timeZone: 'UTC' });
/** "21 Dec" (a date or a timestamp, read in IST). */
export function shortDay(iso: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const t = Date.parse(`${iso}T00:00:00Z`);
    return Number.isNaN(t) ? null : SHORT_DAY_UTC.format(t);
  }
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : SHORT_DAY.format(t);
}

/** "₹2,000 is left to split" style sums: BigInt only, no floats. */
export function sumPaise(values: ReadonlyArray<string | null | undefined>): string {
  let s = 0n;
  for (const v of values) if (v && /^-?\d+$/.test(v)) s += BigInt(v);
  return s.toString();
}

// ---------------------------------------------------------------------------
// Batch 6 lines
// ---------------------------------------------------------------------------

/**
 * "Deal completed on 21 Dec" / "Deal completed" / "Waiting for the trip work
 * to finish" (contract 10.6), from B's `dealCompleted` (boolean) and
 * `dealCompletedAt`; a date string in `dealCompleted` also reads as the day.
 * null when the read does not say (never guessed).
 */
export function completedLine(dealCompleted: boolean | string | null | undefined, completedAt?: string | null): string | null {
  if (dealCompleted === undefined || dealCompleted === null) return null;
  if (dealCompleted === false) return 'Waiting for the trip work to finish';
  const at = typeof dealCompleted === 'string' ? dealCompleted : (completedAt ?? null);
  const d = at ? shortDay(at) : null;
  return d ? `Deal completed on ${d}` : 'Deal completed';
}

/** The completed line of one bill row: invoices only (a credit note has none). */
export function billCompletedLine(b: Pick<BillRow, 'kind' | 'status' | 'dealCompleted' | 'dealCompletedAt' | 'waitingFor'>): string | null {
  if (b.kind !== 'invoice' || b.status === 'discarded' || b.status === 'cancelled' || b.status === 'replaced') return null;
  if (b.waitingFor === 'completed') return 'Waiting for the trip work to finish';
  return completedLine(b.dealCompleted, b.dealCompletedAt);
}

/** "Includes a discount of ₹2,000" under the total (staff screens only; never on the print view). */
export function discountLine(discountPaise: string | null | undefined): string | null {
  return isPositive(discountPaise) ? `Includes a discount of ${rupees(discountPaise)}` : null;
}

/** A draft whose checks passed and whose Deal is completed: Accounts can release it now. */
export function isReadyToRelease(b: Pick<BillRow, 'status' | 'autoState' | 'waitingFor' | 'dealCompleted' | 'holdReasons'>): boolean {
  if (b.status !== 'draft' || b.waitingFor === 'completed') return false;
  if (b.autoState === 'held' || (b.holdReasons?.length ?? 0) > 0) return false;
  return b.autoState === 'ready' && b.dealCompleted !== false;
}

// ---------------------------------------------------------------------------
// Status words
// ---------------------------------------------------------------------------

export interface Words {
  word: string;
  second?: string | null;
  tone: StatusTone;
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The official invoice result in words (prototype result(), Pilot check tiles). */
export const RESULT_WORD: Readonly<Record<OfficialResult, string>> = {
  matched: 'Matched',
  total_differs: 'Total differs',
  not_paired: 'Not paired yet',
  grouped_differently: 'Grouped differently',
  no_official: 'No official invoice',
  total_not_typed: 'Total not typed',
};
export const RESULT_TONE: Readonly<Record<OfficialResult, StatusTone>> = {
  matched: 'success',
  total_differs: 'warning',
  not_paired: 'neutral',
  grouped_differently: 'info',
  no_official: 'neutral',
  total_not_typed: 'neutral',
};

/** One result with its second line ("Totals equal", "3 days", "Paired with DTI/2627/06", the reason). */
export function resultWords(r: { result: OfficialResult; invoiceRefs?: string[]; differencePaise?: string | null; daysWaiting?: number | null; reason?: string | null }): Words {
  const refs = r.invoiceRefs ?? [];
  switch (r.result) {
    case 'matched':
      return { word: 'Matched', second: 'Totals equal', tone: 'success' };
    case 'not_paired':
      return { word: 'Not paired yet', second: r.daysWaiting === null || r.daysWaiting === undefined ? null : plural(r.daysWaiting, 'day'), tone: 'neutral' };
    case 'grouped_differently':
      return { word: 'Grouped differently', second: refs.length > 1 ? `${refs.length} official invoices for this bill` : 'One official invoice covers more than one CRM bill', tone: 'info' };
    case 'total_not_typed':
      return { word: 'Total not typed', second: refs[0] ? `Paired with ${refs[0]}` : null, tone: 'neutral' };
    case 'total_differs':
      return { word: r.differencePaise ? `Total differs by ${rupees(r.differencePaise)}` : 'Total differs', second: r.reason ?? 'No reason typed yet', tone: 'warning' };
    case 'no_official':
      return { word: 'No official invoice', second: r.reason ?? null, tone: 'neutral' };
  }
}

/** The Status cell of a bill row (prototype statusCell, plus drafts and batch 6). */
export function billStatusWords(b: BillRow, viewer: 'accounts' | 'manager' | 'sales'): Words {
  if (b.status === 'draft') {
    if (b.autoState === 'held' || (b.holdReasons?.length ?? 0) > 0) {
      const n = b.holdReasons?.length ?? 0;
      return { word: n > 1 ? `Held — ${n} checks to fix` : 'Held — check to fix', second: 'Draft', tone: 'warning' };
    }
    if (isReadyToRelease(b)) return { word: 'Ready to release', second: 'Draft · checks passed', tone: 'info' };
    if (b.autoState === 'ready') return { word: 'Draft', second: 'Checks passed', tone: 'neutral' };
    return { word: 'Draft', second: null, tone: 'neutral' };
  }
  if (b.status === 'replaced') return { word: 'Replaced', second: null, tone: 'neutral' };
  if (b.status === 'cancelled') return { word: 'Cancelled', second: null, tone: 'neutral' };
  if (b.status === 'discarded') return { word: 'Discarded', second: null, tone: 'neutral' };
  if (b.kind === 'credit_note' || viewer === 'sales' || !b.official) return { word: 'Released', second: null, tone: 'success' };
  const r = resultWords(b.official);
  const ref = b.official.invoiceRefs[0];
  const showRef = ref && b.official.result !== 'grouped_differently' && b.official.result !== 'total_not_typed';
  return { word: 'Released', second: `${r.word}${showRef ? ` · ${ref}` : ''}`, tone: b.official.result === 'total_differs' ? 'warning' : 'success' };
}

/** What needs Accounts on a bill (prototype attention()), or null. */
export interface Attention {
  text: string;
  /** Button label; the button opens the bill panel at `focus`. */
  button?: string;
  focus?: 'official' | 'cost' | 'split' | 'held';
}

export function billAttention(b: BillRow): Attention | null {
  if (b.kind !== 'invoice') return null;
  if (b.status === 'draft') {
    if ((b.holdReasons ?? []).includes('flight_cost_split_needed')) return { text: 'Split the ticket cost between the flight bills.', button: 'Split ticket cost', focus: 'split' };
    if (b.autoState === 'held' || (b.holdReasons?.length ?? 0) > 0) return { text: 'Fix what holds this draft.', button: 'See why', focus: 'held' };
    if (isReadyToRelease(b)) return { text: 'Release this bill.', button: 'Open the bill', focus: 'held' };
    return null;
  }
  if (b.status !== 'released') return null;
  if (b.official?.result === 'not_paired') return { text: 'Add the official invoice number.', button: 'Add invoice number', focus: 'official' };
  if (b.costChanged) return { text: 'Check the changed cost.', button: 'Check cost', focus: 'cost' };
  return null;
}

/** The Next step cell: "Nothing to do", or the attention words ("Accounts: " first for anyone outside Accounts). */
export function nextStepText(b: BillRow, viewer: 'accounts' | 'manager' | 'sales'): string {
  const a = billAttention(b);
  if (!a) return 'Nothing to do';
  return viewer === 'accounts' ? a.text : `Accounts: ${a.text}`;
}

/** The changed-cost line (fixes-accounts.md): with both costs when the read gives them. */
export function changedCostLine(b: Pick<BillRow, 'costPaise' | 'totalPaise'>, recordedCostPaise: string | null | undefined): string {
  if (recordedCostPaise && b.costPaise) return `Check the changed cost: ${rupees(recordedCostPaise)} when this bill was made, ${rupees(b.costPaise)} now. The bill total stays ${rupees(b.totalPaise)}.`;
  return `Check the changed cost${b.costPaise ? `: ${rupees(b.costPaise)} now` : ''}. The bill total stays ${rupees(b.totalPaise)}.`;
}

/** Cost facts of the panel (prototype costFacts): Total only, Cost not recorded yet, or the difference. */
export function costFacts(b: Pick<BillRow, 'kind' | 'costState' | 'costPaise' | 'differencePaise' | 'totalPaise'>): Array<{ label: string; value: string; quiet?: boolean }> {
  if (b.kind === 'credit_note') return [];
  if (b.costState === 'not_known') return [{ label: 'Customer total', value: rupees(b.totalPaise) }, { label: 'Cost', value: 'Not recorded yet', quiet: true }];
  if (b.costState === 'known')
    return [
      { label: 'Customer total', value: rupees(b.totalPaise) },
      { label: 'Cost', value: rupees(b.costPaise) },
      { label: 'Difference (our fee, including its GST)', value: `${b.differencePaise?.startsWith('-') ? 'minus ' : ''}${rupees(b.differencePaise)}` },
    ];
  return [{ label: 'Total', value: rupees(b.totalPaise) }];
}

/** "Invoice 10101-FLT-INV-1" (or "Invoice draft" before a number exists). */
export function billName(b: Pick<BillRow, 'kind' | 'number'>): string {
  const kind = b.kind === 'credit_note' ? 'Credit Note' : 'Invoice';
  return b.number ? `${kind} ${b.number}` : `${kind} draft`;
}

// ---------------------------------------------------------------------------
// Official invoice form
// ---------------------------------------------------------------------------

/** Typed official total (rupees) against the CRM total: 'empty', 'invalid', 'matches' or 'differs'. */
export function officialTotalCompare(typed: string, crmTotalPaise: string): { state: 'empty' | 'invalid' | 'matches' | 'differs'; differencePaise?: string } {
  const p = rupeesToPaise(typed);
  if (p === null) return { state: 'empty' };
  if (p === undefined) return { state: 'invalid' };
  if (!/^\d+$/.test(crmTotalPaise)) return { state: 'invalid' };
  const d = BigInt(p) - BigInt(crmTotalPaise);
  return d === 0n ? { state: 'matches' } : { state: 'differs', differencePaise: (d < 0n ? -d : d).toString() };
}

// ---------------------------------------------------------------------------
// Split ticket cost
// ---------------------------------------------------------------------------

/**
 * The running "left to split" of the Split ticket cost card: the ticket cost
 * less every typed share. Blank boxes count as nothing; a box that is not a
 * rupee amount makes the sum unknown (null).
 */
export function leftToSplit(costPaise: string, typed: ReadonlyArray<string>): { leftPaise: string | null; lines: Array<string | null> } {
  const lines = typed.map((t) => {
    const p = rupeesToPaise(t);
    return p === undefined ? 'bad' : p;
  });
  if (lines.some((l) => l === 'bad') || !/^\d+$/.test(costPaise)) return { leftPaise: null, lines: lines.map((l) => (l === 'bad' ? null : l)) };
  const used = lines.reduce((s, l) => s + (l && l !== 'bad' ? BigInt(l) : 0n), 0n);
  return { leftPaise: (BigInt(costPaise) - used).toString(), lines: lines as Array<string | null> };
}

/** The words under the split boxes. */
export function leftToSplitText(leftPaise: string | null): string {
  if (leftPaise === null) return 'Type each share in rupees, with up to 2 decimals.';
  const left = BigInt(leftPaise);
  if (left === 0n) return 'The whole ticket cost is split.';
  if (left > 0n) return `${rupees(leftPaise)} is left to split.`;
  return `The shares are ${rupees(leftPaise)} more than the ticket cost.`;
}

// ---------------------------------------------------------------------------
// Pilot check
// ---------------------------------------------------------------------------

/** Result tiles in the prototype's order; tiles with 0 are hidden (fixes-accounts.md). */
export function pilotTiles(c: PilotCheckView['counts']): Array<{ key: OfficialResult; label: string; value: number }> {
  const all: Array<{ key: OfficialResult; value: number }> = [
    { key: 'matched', value: c.matched },
    { key: 'total_differs', value: c.totalDiffers },
    { key: 'not_paired', value: c.notPaired },
    { key: 'grouped_differently', value: c.groupedDifferently },
    { key: 'no_official', value: c.noOfficial },
    { key: 'total_not_typed', value: c.totalNotTyped },
  ];
  return all.filter((t) => t.value > 0).map((t) => ({ ...t, label: RESULT_WORD[t.key] }));
}

/** "Paired or marked": percent and "14 of 15 released bills". */
export function pilotPaired(p: Pick<PilotCheckView, 'counts' | 'pairedPercent'>): { value: string; note: string } {
  const paired = p.counts.total - p.counts.notPaired;
  return { value: p.pairedPercent === null ? '—' : `${p.pairedPercent}%`, note: `${paired} of ${plural(p.counts.total, 'released bill')}` };
}

/** The months the Pilot check offers (newest first), from an IST "today". */
export function pilotMonths(todayIso: string, count = 12): Array<{ value: string; label: string }> {
  const m = /^(\d{4})-(\d{2})/.exec(todayIso);
  if (!m) return [];
  let y = Number(m[1]);
  let mo = Number(m[2]);
  const out: Array<{ value: string; label: string }> = [];
  const LABEL = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });
  for (let i = 0; i < count; i += 1) {
    const value = `${y}-${String(mo).padStart(2, '0')}`;
    out.push({ value, label: LABEL.format(Date.UTC(y, mo - 1, 1)) });
    mo -= 1;
    if (mo === 0) {
      mo = 12;
      y -= 1;
    }
  }
  return out;
}

export const PILOT_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The reasons of an official invoice without a CRM bill (B's PILOT_EXTRA_REASON_TEXT, copied for client bundles). */
export const PILOT_EXTRA_REASON_WORDS: Readonly<Record<string, string>> = {
  other_service: 'Train, bus, insurance or miscellaneous',
  deal_not_in_crm: 'Deal not in the CRM',
  before_pilot: 'Booked before the pilot',
  other: 'Other',
};

/** Payment plan line state words (Deal bills card). */
export const INSTALMENT_STATE_WORD = { paid: 'paid', part_paid: 'part paid', not_paid: 'not paid yet' } as const;
