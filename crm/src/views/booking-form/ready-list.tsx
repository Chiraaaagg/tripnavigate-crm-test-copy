'use client';

import { ArrowRight, CalendarDays, Check, Compass, FileText, Landmark, Paperclip, ReceiptText, Users, type LucideIcon } from 'lucide-react';
import { cn, focusRing } from '@/components/ui/cn';
import { Notice } from '@/components/ui/notice';
import { BOOK_RELIABILITY_TEXT } from '@/modules/fulfilment/contracts';
import type { BookingFormChecklistItem } from '@/modules/fulfilment/booking-form-vm';
import type { FormStep } from './types';

/*
 * "Before you submit" / "Ready to submit" at the top of step 3 (Book now v2,
 * change 9; declutter of 3 December 2026, fixes-booknow.md item 2).
 *
 * Card adapted from 21st.dev "Welcome Checklist Card" by olewandowski1
 * (https://21st.dev/@olewandowski1/components/onboarding-1, id 29505,
 * shadcn/ui based: Card, Progress, Checkbox, Separator, lucide icons). Taken:
 * a header with the title, "N of M done" and a progress bar; rows split by
 * thin lines, each with a square icon badge (filled with a check when done),
 * the item's name and one short line. Adapted: no checkboxes (the checks are
 * worked out, staff cannot tick them); the done badge is the CRM success
 * green; a to-do row is a button saying "Fix" or "Go to step N" that opens
 * the step and puts the cursor in the exact field (contract section 7 focus
 * ids, through FormStepProvider.focusField); done rows are shorter, muted and
 * say "Done" (never crossed out); the bar is 8 px; one plain "Left to do"
 * line under the bar; CRM tokens only; the bar does not move under reduced
 * motion. Built here because the lead-owned ProgressChecklist is a two-column
 * list (no shared-file change needed).
 *
 * The same seven checks as before (eight when the billing release adds
 * "Separately billed prices", which this list already takes) and the same
 * gating: a row is done only when the server's readiness has nothing blocking
 * in it AND the screen agrees (typed values not saved yet count as not done);
 * Submit is still checked by the server. A blocking reason that fits no row
 * shows under the nearest one, so nothing that blocks is ever hidden.
 */

/** Row keys (contract section 7). The customer details and the passenger names share the "passengers" row. */
export type ReadyKey = 'passengers' | 'id-proofs' | 'services' | 'package-price' | 'service-prices' | 'separate-prices' | 'bill-to' | 'payment-plan' | 'customer-ok';

/** Focus ids the rows move the cursor to (contract section 7). "contact" and "flight-times" are reached from the passengers row and the step 2 mark. */
export const READY_FOCUS_ID = {
  passengers: 'bf-focus-passenger-name',
  contact: 'bf-focus-contact',
  'id-proofs': 'bf-focus-id-proof',
  services: 'bf-focus-add-service',
  'flight-times': 'bf-focus-flight-times',
  'package-price': 'bf-focus-package-price',
  'service-prices': 'bf-focus-service-prices',
  'separate-prices': 'bf-focus-separate-prices',
  'bill-to': 'bf-focus-bill-to',
  'payment-plan': 'bf-focus-payment-plan',
  'customer-ok': 'bf-focus-customer-ok',
} as const satisfies Record<ReadyKey | 'contact' | 'flight-times', string>;

/** The step each row opens. */
export const READY_STEP: Record<ReadyKey, FormStep> = {
  passengers: 'travellers',
  'id-proofs': 'travellers',
  services: 'stay',
  'package-price': 'finish',
  'service-prices': 'finish',
  'separate-prices': 'finish',
  'bill-to': 'finish',
  'payment-plan': 'finish',
  'customer-ok': 'finish',
};

/** When nothing on the page answers to a row's focus id (a card not shown), the row moves to this heading. */
export const READY_FALLBACK_HEADING: Record<ReadyKey, string> = {
  passengers: 'passengers-heading',
  'id-proofs': 'passengers-heading',
  services: 'bf-services-label',
  'package-price': 'price-heading',
  'service-prices': 'price-heading',
  'separate-prices': 'price-heading',
  'bill-to': 'billTo-heading',
  'payment-plan': 'plan-heading',
  'customer-ok': 'ok-heading',
};

const STEP_NO: Record<FormStep, 1 | 2 | 3> = { travellers: 1, stay: 2, finish: 3 };

export interface ReadyItem {
  key: ReadyKey;
  label: string;
  done: boolean;
  why: string;
  /** Shown after the label when the item is done (e.g. "Not needed for flight-only bookings"). */
  doneNote?: string;
  /** The focus id this row moves to (READY_FOCUS_ID, or "bf-focus-contact" for the customer details). */
  focusId: string;
}

/** Accounts phase 0 (contract 11.6): a flight-only booking needs no adult ID proof. */
export const ID_PROOF_NOT_NEEDED_TEXT = 'Not needed for flight-only bookings';

export const READY_LABEL: Record<ReadyKey, string> = {
  passengers: 'Customer & passengers',
  'id-proofs': 'ID proof for adults',
  services: 'Trip & services',
  'package-price': 'Package price',
  'service-prices': 'Price for each service',
  'separate-prices': 'Separately billed prices',
  'bill-to': 'Bill To',
  'payment-plan': 'Payment plan',
  'customer-ok': 'Customer’s written OK',
};

const READY_ICON: Record<ReadyKey, LucideIcon> = {
  passengers: Users,
  'id-proofs': Paperclip,
  services: Compass,
  'package-price': ReceiptText,
  'service-prices': ReceiptText,
  'separate-prices': ReceiptText,
  'bill-to': Landmark,
  'payment-plan': CalendarDays,
  'customer-ok': FileText,
};

export const DEFAULT_WHY: Record<ReadyKey, string> = {
  passengers: 'Finish step 1',
  'id-proofs': 'Attach ID proof on step 1',
  services: 'Finish step 2',
  'package-price': 'Type the final sale per person',
  'service-prices': 'Add the price for each service',
  'separate-prices': 'Type the price of each separately billed service',
  'bill-to': 'Choose who gets the bill',
  'payment-plan': 'Instalments must add up to the total',
  'customer-ok': 'Upload the customer’s yes',
};

/**
 * Order of the rows; "separate-prices" shows only when the screen passes it.
 * Issues batch 6: a booking priced per service passes "service-prices"
 * ("Price for each service") in place of "package-price".
 */
const ORDER: readonly ReadyKey[] = ['passengers', 'id-proofs', 'services', 'package-price', 'service-prices', 'separate-prices', 'bill-to', 'payment-plan', 'customer-ok'];

/** The row of one server readiness row; price rows go to "Price for each service" on a booking priced per service. */
export function readyBucket(r: Pick<BookingFormChecklistItem, 'code' | 'section'>, perService = false): ReadyKey {
  if (r.code === 'id_proof_missing') return 'id-proofs';
  if (r.section === 'customer' || r.section === 'passengers') return 'passengers';
  if (r.section === 'services') return 'services';
  if (r.section === 'price') return perService ? 'service-prices' : 'package-price';
  if (r.section === 'billTo') return 'bill-to';
  if (r.code.startsWith('plan_')) return 'payment-plan';
  return 'customer-ok';
}

export interface ReadyClientState {
  done: boolean;
  why: string | null;
  doneNote?: string;
  /** A focus id other than the row's own (the passengers row uses "bf-focus-contact" while the customer details need a fix). */
  focusId?: string;
  /** A label other than the row's own (a reader without the price right sees "Package price", the locked card's title). */
  label?: string;
}

type CoreKey = Exclude<ReadyKey, 'separate-prices' | 'package-price' | 'service-prices'>;
type PriceKey = 'package-price' | 'service-prices';

/**
 * The rows: the screen's own state (`client`: done and reason as the
 * prototype works them out) merged with the server's blocking rows. A
 * "separate-prices" entry adds that row (billing release); without it the
 * list has the seven rows of today. The price row is "package-price" (the
 * Package price card) or, for a booking priced per service, "service-prices";
 * the server's price rows land on whichever one the screen passes.
 */
export function readyItems(
  checklist: readonly BookingFormChecklistItem[],
  client: Record<CoreKey, ReadyClientState> & Partial<Record<PriceKey | 'separate-prices', ReadyClientState>>,
): ReadyItem[] {
  const blocking = checklist.filter((r) => r.blocking);
  const perService = client['service-prices'] !== undefined && client['package-price'] === undefined;
  return ORDER.filter((key) => client[key] !== undefined).map((key) => {
    const server = blocking.filter((r) => readyBucket(r, perService) === key);
    const c = client[key]!;
    const done = c.done && server.length === 0;
    return {
      key,
      label: c.label ?? READY_LABEL[key],
      done,
      why: (!c.done ? c.why : null) ?? server[0]?.text ?? DEFAULT_WHY[key],
      focusId: c.focusId ?? READY_FOCUS_ID[key],
      ...(c.doneNote ? { doneNote: c.doneNote } : {}),
    };
  });
}

const and = (a: readonly string[]) => (a.length < 2 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const noStop = (s: string) => s.replace(/\.$/, '');
/** Lower-cases the first letter of a sentence used mid-line, unless it starts an abbreviation ("ID proof"). */
const midLine = (s: string) => (s.length > 1 && s[1] === s[1]!.toLowerCase() ? s[0]!.toLowerCase() + s.slice(1) : s);

/** The plain line under the bar: "Left to do: Bill To and Payment plan." or "6 things left. Start with …". */
export function readyLeftLine(items: readonly ReadyItem[]): string {
  const todo = items.filter((i) => !i.done);
  if (todo.length === 0) return 'All checks are done.';
  if (todo.length > 3) return `${todo.length} things left. Start with ${todo[0]!.label}.`;
  return `Left to do: ${and(todo.map((i) => i.label))}.`;
}

/** The header's next line: the first thing to do, "(step N)" when it is on another step, and how many more. */
export function readyNextLine(items: readonly ReadyItem[], step: FormStep): string {
  const todo = items.filter((i) => !i.done);
  if (todo.length === 0) return step === 'finish' ? 'Everything is done. Submit at the bottom of this page.' : 'Everything is done. Submit on step 3.';
  const first = todo[0]!;
  const on = READY_STEP[first.key];
  return `Next: ${midLine(noStop(first.why))}${on !== step ? ` (step ${STEP_NO[on]})` : ''}${todo.length > 1 ? ` · ${todo.length - 1} more after that` : ''}`;
}

/** Bar widths in 5% steps, written out so the class names exist (no style attribute: the CSP blocks them). */
const WIDTH = [
  'w-0', 'w-[5%]', 'w-[10%]', 'w-[15%]', 'w-[20%]', 'w-[25%]', 'w-[30%]', 'w-[35%]', 'w-[40%]', 'w-[45%]', 'w-[50%]',
  'w-[55%]', 'w-[60%]', 'w-[65%]', 'w-[70%]', 'w-[75%]', 'w-[80%]', 'w-[85%]', 'w-[90%]', 'w-[95%]', 'w-full',
] as const;

export function ReadyList({ items, onGo, checklistMissing = false }: { items: readonly ReadyItem[]; onGo: (item: ReadyItem) => void; /** B1-3: the server's checklist did not load on this render. */ checklistMissing?: boolean }) {
  // A missing checklist never reads as "Ready to submit" (booking reliability B1-3, W3b).
  const all = !checklistMissing && items.every((i) => i.done);
  const done = items.filter((i) => i.done).length;
  const pct = items.length ? Math.round((done / items.length) * 100) : 0;
  return (
    <section className="rounded-card border border-line bg-card px-5 py-4.5 shadow-card max-sm:px-4" id="ready">
      {checklistMissing ? (
        <Notice tone="warning" role="status" className="mb-3">
          <p>{BOOK_RELIABILITY_TEXT.checklistNotLoaded}</p>
        </Notice>
      ) : null}
      <section id="bf-ready" aria-labelledby="bf-ready-heading" data-slot="ready-checklist" className="flex flex-col">
        <div className="flex items-baseline justify-between gap-2.5">
          <h3 id="bf-ready-heading" tabIndex={-1} className="m-0 text-md font-semibold text-ink outline-none">
            {all ? 'Ready to submit' : 'Before you submit'}
          </h3>
          <span className="shrink-0 text-sm text-quiet">
            <b className="font-semibold text-ink">{done}</b> of {items.length} done
          </span>
        </div>
        <div role="progressbar" aria-labelledby="bf-ready-heading" aria-valuemin={0} aria-valuemax={items.length} aria-valuenow={done} aria-valuetext={`${done} of ${items.length} checks done`} className="mt-2.5 h-2 overflow-hidden rounded-full bg-wash">
          <div className={cn('h-full rounded-full bg-status-success transition-[width] duration-(--ui-duration-base) motion-reduce:transition-none', WIDTH[Math.round(pct / 5)])} />
        </div>
        <p id="bf-ready-left" className="m-0 mt-2.5 text-sm text-copy">
          {readyLeftLine(items)}
        </p>
        <ul className="m-0 mt-3 list-none border-t border-line p-0" aria-label="Checks">
          {items.map((it) => {
            const Icon = READY_ICON[it.key];
            const on = STEP_NO[READY_STEP[it.key]];
            if (it.done) {
              return (
                <li key={it.key} data-ready-key={it.key} data-done="true" className="m-0 flex min-h-11 items-center gap-3 border-b border-line py-1.5 last:border-b-0">
                  <span aria-hidden="true" className="grid size-6 shrink-0 place-items-center rounded-[0.375rem] bg-status-success text-white">
                    <Check className="size-3.5" strokeWidth={3} />
                  </span>
                  <span className="min-w-0 flex-1 text-sm text-quiet">
                    {it.label}
                    {it.doneNote ? ` · ${it.doneNote}` : ''}
                    <span className="sr-only">: done</span>
                  </span>
                  <span aria-hidden="true" className="shrink-0 text-sm font-medium text-status-success">
                    Done
                  </span>
                </li>
              );
            }
            return (
              <li key={it.key} className="m-0 border-b border-line last:border-b-0">
                <button
                  type="button"
                  data-ready-key={it.key}
                  onClick={() => onGo(it)}
                  className={cn('group flex min-h-14 w-full cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 border-0 bg-transparent px-0 py-2.5 text-left text-copy', focusRing)}
                >
                  <span aria-hidden="true" className="grid size-8 shrink-0 place-items-center rounded-[0.5rem] border border-line bg-wash text-quiet">
                    <Icon className="size-4" />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-semibold text-ink group-hover:underline">{it.label}</span>
                    <span className="sr-only">: not done. </span>
                    <span className="block text-sm text-quiet">{it.why}</span>
                  </span>
                  <span className="inline-flex shrink-0 items-center gap-1 text-sm font-semibold text-brand-strong">
                    {on === 3 ? 'Fix' : `Go to step ${on}`}
                    <ArrowRight aria-hidden="true" className="size-3.5" />
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </section>
    </section>
  );
}
