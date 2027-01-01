'use client';

import { CircleAlert, Lock, Plus, ReceiptText, RefreshCw, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { Button } from '@/components/ui/button';
import { cn, focusRing } from '@/components/ui/cn';
import { MoneyInput } from '@/components/ui/money-input';
import { Notice } from '@/components/ui/notice';
import { SaveStatus } from '@/components/ui/save-status';
import { Select } from '@/components/ui/select';
import { isUnknownOutcomeText } from '@/lib/unknown-outcome';
import type { BookingFormServiceItemView } from '@/modules/fulfilment/booking-form-contract';
import {
  formatInr,
  paiseToRupeesText,
  rupeesToPaise,
  serviceDiscountCheck,
  serviceLineTotalPaise,
  servicePriceBelowCost,
  servicePriceRowMath,
  stayNights,
  SERVICE_DISCOUNT_ERROR_TEXT,
  SERVICE_PRICE_ROW_ERROR_TEXT,
  wordList,
} from '@/modules/fulfilment/booking-form-model';
import { BILL_FLIGHTS_TEXT, showFlightsTick, type BillActionResult, type BillFlightsChoice, type BillFlightsSaveResult } from '@/modules/fulfilment/bill-groups';
import { itemLabelsByNo } from '@/modules/fulfilment/booking-form-vm';
import type { ServiceType } from '@/modules/fulfilment/contracts';
import type { PriceBasis, ServicePriceRow, ServicePricesCard } from '@/modules/fulfilment/service-prices';
import { refusedFields, type FieldRef, type UiResult } from '../b11/form-kit';
import { useSectionForm } from '../b11/draft-sync';
import type { B11Action, BookNowView } from '../b11/shapes';
import { serviceLabel } from '../deal-workspace/service-prices-table';
import { reasonRole, SaveRecovery, useAutosave, useCardLatest, useSaveQueue } from './autosave-queue';
import { HiddenDraftInputs, editableOf } from './form-helpers';
import { SectionBody, SectionCard } from './parts';

/*
 * Step 3 · "Price per service" (issues batch 6, items 09 and 10; contract
 * contract-batch6-billing.md 10.1, frozen 16 December 2026, with the owner's
 * answers: cost optional, a separate discount line naming one service).
 *
 * Takes the place of the Package price card for a version priced per service
 * (vm.pricingModel === 2). One block per service: hotels and cars one row for
 * the whole service, flights, visas, passports and activities one row per
 * traveller type that takes them. Each row: Cost (optional, suggested from
 * Trip & services), Markup (typed), Selling price (worked out) and Total.
 * Discounts: one line per service, picked by Sales. The card saves itself
 * like the Package price card (same pill, same recovery, typed input kept
 * after a refusal) and posts every row each time; the database owns the row
 * set and the quantities (public.booking_service_prices_save). Purchase,
 * Flight and the Visa desk never receive this card (the read is null for
 * them; the screen shows PriceLockedCard).
 *
 * Form fields (contract 8.2): costRupees[<itemId>.<basis>],
 * markupRupees[<itemId>.<basis>], discountItemId[<n>], discountRupees[<n>],
 * plus the draft fields (dealId, versionId, rowVersion, requestId).
 *
 * Layout adapted from the Book now Package price card (grid rows, mobile
 * labels above each box). 21st.dev search `price table` returned marketing
 * plan cards only, nothing adopted (customer-messages/DESIGN-NOTES.md, row
 * 10). At 390 px each row stacks into a small labelled card.
 */

/** saveBillFlightsSeparateAction (implementer B, server/bill-price-actions.ts): its own result type. */
export type FlightsSeparateAction = (prev: BillActionResult<BillFlightsSaveResult> | null, formData: FormData) => Promise<BillActionResult<BillFlightsSaveResult>>;

/** The flights tick's save (bill_flights_separate_save) and the card's save, passed through the screen's actions. */
export interface ServicePriceActions {
  /** saveServicePricesAction (implementer A). */
  saveServicePrices?: B11Action;
  /** saveBillFlightsSeparateAction (implementer B). FormData: dealId, versionId, rowVersion, billFlightsSeparate. */
  saveFlightsSeparate?: FlightsSeparateAction;
}

/** Service names as the booking form numbers them within each type: "Hotel 1", "Car 1", "Flight 2" (itemLabelsByNo). */
export type SpNames = ReadonlyMap<number, string>;

/** Names from every service of the booking (rows alone miss a service nobody takes yet). */
export function spNames(items: ReadonlyArray<{ itemNo: number; serviceType: ServiceType }>, rows: ReadonlyArray<{ itemNo: number; serviceType: ServiceType }> = []): SpNames {
  const byNo = new Map<number, { itemNo: number; serviceType: ServiceType }>();
  for (const x of [...rows, ...items]) byNo.set(x.itemNo, { itemNo: x.itemNo, serviceType: x.serviceType });
  return itemLabelsByNo([...byNo.values()]);
}
const nameOf = (names: SpNames, itemNo: number) => names.get(itemNo) ?? `Item ${itemNo}`;

/** Exact wording, contract 10.1. */
export const SP_TEXT = {
  title: 'Price per service',
  intro: 'The Deal total is the sum of each service’s markup and cost, less any discount. No tax is added here.',
  costFromServices: 'From Trip and services',
  costOptional: 'Optional',
  noCost: 'No cost typed, so the markup is the selling price.',
  flightsSeparate: BILL_FLIGHTS_TEXT.flightsSeparate,
  outOfDate: 'Check this price, as passengers on this service changed.',
  keepPrices: 'Keep prices',
  noTravellers: 'Choose who takes this service in Trip and services first.',
  goToServices: 'Open Trip and services',
  discounts: 'Discounts',
  addDiscount: 'Add discount',
  takeItOff: 'Remove discount',
  discountAmount: 'Discount (₹)',
  remove: 'Remove',
  packageBillHint: 'This lowers the package bill.',
  badAmount: 'Use rupees, 0 or more, with up to 2 decimals.',
  services: 'Services',
  discountsTotal: 'Discounts',
  dealTotal: 'Deal selling price',
  notWorkedOut: 'Not worked out yet',
  notSaved: 'Prices are not saved.',
  footnote: 'Purchase, Flight and the Visa desk never see these prices.',
  readyRow: 'Price for each service',
  workingOut: 'Working out, not saved yet',
  cantEdit: 'You cannot change prices on this Deal. Ask the Sales owner.',
  pickService: 'Choose a service',
} as const;

const PER_PERSON_TYPES: readonly ServiceType[] = ['flight', 'visa', 'passport', 'activity'];
const PACKAGE_TYPES: readonly ServiceType[] = ['hotel', 'transfer', 'activity'];
const BASIS_WORD: Record<Exclude<PriceBasis, 'service'>, string> = { adult: 'Adult', child: 'Child', infant: 'Infant' };
const BASIS_ORDER: Record<PriceBasis, number> = { service: 0, adult: 1, child: 2, infant: 3 };

/** One row's key in the form values and field names: "<itemId>.<basis>". */
export const rowKey = (r: Pick<ServicePriceRow, 'itemId' | 'basis'>) => `${r.itemId}.${r.basis}`;

/** Row label (contract 10.1): "Whole stay" (hotel), "Whole booking" (car), "Adult × 2". */
export function spRowLabel(r: Pick<ServicePriceRow, 'basis' | 'serviceType' | 'quantity'>): string {
  if (r.basis === 'service') return r.serviceType === 'hotel' ? 'Whole stay' : r.serviceType === 'transfer' ? 'Whole booking' : 'Whole service';
  return `${BASIS_WORD[r.basis]} × ${r.quantity}`;
}

/** Screen-reader field name: "Hotel 1, whole stay, cost, rupees" · "Flight 1, adult, markup per person, rupees". */
export function spFieldName(r: Pick<ServicePriceRow, 'basis' | 'serviceType' | 'itemNo'>, column: 'cost' | 'markup', names: SpNames): string {
  const name = nameOf(names, r.itemNo);
  const row = r.basis === 'service' ? spRowLabel({ ...r, quantity: 1 }).toLowerCase() : r.basis;
  return `${name}, ${row}, ${column}${r.basis === 'service' ? '' : ' per person'}, rupees`;
}

/** Column heads of a block: per-traveller rows say "/ person". */
export function spColumnHeads(basis: PriceBasis): readonly [string, string, string, string] {
  return basis === 'service' ? ['Cost', 'Markup', 'Selling price', 'Total'] : ['Cost / person', 'Markup / person', 'Selling / person', 'Total'];
}

/** Ids of the boxes ("Before you submit" and refusals move the cursor here). */
export const spFieldId = (key: string, column: 'cost' | 'markup') => `sp-${column}-${key.replace(/[^a-zA-Z0-9-]/g, '-')}`;
export const spDiscountId = (n: number, part: 'item' | 'amount') => `sp-discount-${part}-${n}`;

export interface SpTyped {
  cost: string;
  markup: string;
}
export interface SpDiscountTyped {
  key: string;
  itemId: string;
  amount: string;
}
export interface SpValues {
  rows: Record<string, SpTyped>;
  discounts: SpDiscountTyped[];
}

/**
 * What a row shows when nothing is typed: the stored cost and markup; a row
 * without a cost shows its selling price as the markup (owner Q1); a row not
 * stored yet starts with the suggested cost from Trip & services.
 */
export function spInitial(card: Pick<ServicePricesCard, 'rows' | 'discounts'>): SpValues {
  const rows: Record<string, SpTyped> = {};
  for (const r of card.rows) {
    if (r.stored && r.sellingPaise !== null) {
      rows[rowKey(r)] = r.costPaise !== null ? { cost: paiseToRupeesText(r.costPaise), markup: paiseToRupeesText(r.markupPaise) } : { cost: '', markup: paiseToRupeesText(r.sellingPaise) };
    } else {
      rows[rowKey(r)] = { cost: r.stored ? paiseToRupeesText(r.costPaise) : paiseToRupeesText(r.suggestedCostPaise), markup: r.stored ? paiseToRupeesText(r.markupPaise) : '' };
    }
  }
  return { rows, discounts: card.discounts.map((d) => ({ key: `d-${d.itemId}`, itemId: d.itemId, amount: paiseToRupeesText(d.amountPaise) })) };
}

/**
 * The cost to post for a row. A suggested cost the employee never touched,
 * on a row whose markup is still empty, is not posted: the row stays "not
 * priced yet" instead of being refused as "a cost alone prices nothing".
 */
export function spPostedCost(row: Pick<ServicePriceRow, 'suggestedCostPaise' | 'stored' | 'costPaise'>, typed: SpTyped): string {
  if (typed.markup.trim() !== '' || typed.cost.trim() === '') return typed.cost;
  const p = rupeesToPaise(typed.cost);
  const untouchedSuggestion = !row.stored && p !== undefined && p !== null && p === row.suggestedCostPaise;
  return untouchedSuggestion ? '' : typed.cost;
}

export interface SpRowWork {
  row: ServicePriceRow;
  key: string;
  typed: SpTyped;
  postedCost: string;
  sellingPaise: string | null;
  linePaise: string | null;
  below: boolean;
  /** Why this row cannot be saved, in the card's words; null = fine. */
  problem: string | null;
  problemColumn: 'cost' | 'markup' | null;
}

/** Works out every row from what is typed (the same rules the database applies). */
export function spWorkRows(card: Pick<ServicePricesCard, 'rows'>, values: SpValues, names: SpNames): SpRowWork[] {
  return [...card.rows]
    .sort((a, b) => a.itemNo - b.itemNo || BASIS_ORDER[a.basis] - BASIS_ORDER[b.basis])
    .map((row) => {
      const key = rowKey(row);
      const typed = values.rows[key] ?? { cost: '', markup: '' };
      const postedCost = spPostedCost(row, typed);
      const math = servicePriceRowMath(postedCost, typed.markup);
      const name = nameOf(names, row.itemNo);
      let problem: string | null = null;
      let problemColumn: SpRowWork['problemColumn'] = null;
      if (math.error === 'cost_invalid') [problem, problemColumn] = [SP_TEXT.badAmount, 'cost'];
      // A markup may be below zero (a price below cost), so the markup box keeps its own words (review minor 2).
      else if (math.error === 'markup_invalid') [problem, problemColumn] = [SERVICE_PRICE_ROW_ERROR_TEXT.markup_invalid, 'markup'];
      else if (math.error === 'markup_needed') [problem, problemColumn] = [`Type the markup for ${name}.`, 'markup'];
      else if (math.error) [problem, problemColumn] = [SERVICE_PRICE_ROW_ERROR_TEXT[math.error], 'markup'];
      return { row, key, typed, postedCost, sellingPaise: math.sellingPaise, linePaise: serviceLineTotalPaise(math.sellingPaise, row.quantity), below: !math.error && servicePriceBelowCost(math), problem, problemColumn };
    });
}

export interface SpServiceBlock {
  itemId: string;
  itemNo: number;
  serviceType: ServiceType;
  heading: string;
  name: string;
  basis: PriceBasis;
  rows: SpRowWork[];
  /** Every row has a selling price. */
  priced: boolean;
  /** Sum of the row totals; null while a row is not priced. */
  grossPaise: string | null;
  stale: boolean;
  /** A per-traveller service with nobody picked in Trip & services (no rows). */
  noTravellers: boolean;
}

/** Hotel nights from the item's facts, for the block heading. */
function nightsOf(item: BookingFormServiceItemView | undefined): number | null {
  const f = item?.facts ?? {};
  return stayNights(typeof f.checkIn === 'string' ? f.checkIn : null, typeof f.checkOut === 'string' ? f.checkOut : null);
}

const factText = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');

/**
 * The place part of a block heading in the contract's form (10.2, review minor 4): "Hilltone, Mount Abu" for a
 * hotel and "JDH – BOM" for a flight, from the item's facts; any other service (or missing facts) keeps the
 * service title as Trip & services stores it.
 */
function placeOf(serviceType: ServiceType, item: BookingFormServiceItemView | undefined, title: string): string {
  const f = item?.facts ?? {};
  if (serviceType === 'hotel') {
    const hotel = factText(f.hotelName);
    const city = factText(f.city);
    if (hotel) return city && !hotel.includes(city) ? `${hotel}, ${city}` : hotel;
  }
  if (serviceType === 'flight' && Array.isArray(f.segments)) {
    const stops: string[] = [];
    for (const seg of f.segments as Array<Record<string, unknown>>) {
      for (const code of [factText(seg?.from), factText(seg?.to)]) if (code && stops[stops.length - 1] !== code) stops.push(code);
    }
    if (stops.length >= 2) return stops.join(' – ');
  }
  return title.trim();
}

/** One block per service, in item order, including per-traveller services that have no rows yet. */
export function spBlocks(card: Pick<ServicePricesCard, 'rows' | 'staleRows'>, work: readonly SpRowWork[], items: readonly BookingFormServiceItemView[], names: SpNames): SpServiceBlock[] {
  const byItem = new Map<string, SpRowWork[]>();
  for (const w of work) byItem.set(w.row.itemId, [...(byItem.get(w.row.itemId) ?? []), w]);
  const staleNos = new Set(card.staleRows.map((s) => s.itemNo));
  const blocks: SpServiceBlock[] = [];
  const seen = new Set<string>();
  const add = (itemId: string, itemNo: number, serviceType: ServiceType, title: string, rows: SpRowWork[]) => {
    const item = items.find((i) => i.itemId === itemId);
    const nights = serviceType === 'hotel' ? nightsOf(item) : null;
    const name = nameOf(names, itemNo);
    const place = placeOf(serviceType, item, title);
    const base = place ? serviceLabel({ serviceType, itemNo, title: place }, name) : name;
    const heading = nights ? `${base} · ${nights} ${nights === 1 ? 'night' : 'nights'}` : base;
    const priced = rows.length > 0 && rows.every((r) => r.sellingPaise !== null);
    const gross = priced ? rows.reduce((s, r) => s + BigInt(r.linePaise ?? '0'), 0n).toString() : null;
    blocks.push({
      itemId,
      itemNo,
      serviceType,
      heading,
      name,
      basis: rows[0]?.row.basis ?? (PER_PERSON_TYPES.includes(serviceType) ? 'adult' : 'service'),
      rows,
      priced,
      grossPaise: gross,
      stale: rows.some((r) => r.row.stale) || staleNos.has(itemNo),
      noTravellers: rows.length === 0 && PER_PERSON_TYPES.includes(serviceType),
    });
    seen.add(itemId);
  };
  for (const w of work) {
    if (seen.has(w.row.itemId)) continue;
    add(w.row.itemId, w.row.itemNo, w.row.serviceType, w.row.title, byItem.get(w.row.itemId) ?? []);
  }
  for (const i of items) {
    // Only a per-traveller service with nobody picked has no rows; anything else waits for the read.
    if (seen.has(i.itemId) || !PER_PERSON_TYPES.includes(i.serviceType) || (i.participants ?? []).length > 0) continue;
    add(i.itemId, i.itemNo, i.serviceType, '', []);
  }
  return blocks.sort((a, b) => a.itemNo - b.itemNo);
}

/**
 * The discount hint (contract 10.1): a hotel, car or activity sits inside the
 * package bill; another service has its own bill; a booking with one bill
 * gets no hint.
 */
export function spDiscountHint(block: Pick<SpServiceBlock, 'serviceType' | 'name'> | undefined, blocks: readonly Pick<SpServiceBlock, 'serviceType'>[], flightsSeparate: boolean): string | null {
  if (!block) return null;
  const kinds = new Set(blocks.map((b) => (PACKAGE_TYPES.includes(b.serviceType) ? 'package' : b.serviceType)));
  const flights = blocks.filter((b) => b.serviceType === 'flight').length;
  const bills = kinds.size + (flightsSeparate && flights > 1 ? flights - 1 : 0);
  if (bills <= 1) return null;
  if (PACKAGE_TYPES.includes(block.serviceType)) return SP_TEXT.packageBillHint;
  return `This lowers the bill for ${block.name}.`;
}

export interface SpTotals {
  grossPaise: string | null;
  discountPaise: string;
  netPaise: string | null;
  discountProblems: Array<{ key: string; text: string; column: 'item' | 'amount'; itemId: string; tooHigh: boolean }>;
}

/** Totals and the discount checks (owner Q2: a discount cannot exceed its service's price). */
export function spTotals(work: readonly SpRowWork[], blocks: readonly SpServiceBlock[], values: SpValues): SpTotals {
  const check = serviceDiscountCheck(
    work.map((w) => ({ itemId: w.row.itemId, quantity: w.row.quantity, sellingPaise: w.sellingPaise })),
    values.discounts.map((d) => ({ itemId: d.itemId, amountRupees: d.amount })),
  );
  const discountProblems: SpTotals['discountProblems'] = [];
  check.lines.forEach((l, n) => {
    const d = values.discounts[n]!;
    if (!l.error) return;
    if (l.error === 'unknown_service') {
      discountProblems.push({ key: d.key, text: d.itemId ? SERVICE_DISCOUNT_ERROR_TEXT.unknown_service : SP_TEXT.pickService + '.', column: 'item', itemId: d.itemId, tooHigh: false });
      return;
    }
    if (l.error === 'more_than_service') {
      const b = blocks.find((x) => x.itemId === d.itemId);
      discountProblems.push({ key: d.key, text: `Discount on ${b?.name ?? 'this service'} cannot be more than its price of ${formatInr(b?.grossPaise ?? null, '₹0')}.`, column: 'amount', itemId: d.itemId, tooHigh: true });
      return;
    }
    discountProblems.push({ key: d.key, text: SERVICE_DISCOUNT_ERROR_TEXT[l.error], column: l.error === 'amount_invalid' ? 'amount' : 'item', itemId: d.itemId, tooHigh: false });
  });
  const last = values.discounts[values.discounts.length - 1];
  if (check.totalNotAboveZero && last) discountProblems.push({ key: last.key, text: SERVICE_DISCOUNT_ERROR_TEXT.total_not_above_zero, column: 'amount', itemId: last.itemId, tooHigh: false });
  return { grossPaise: check.grossPaise, discountPaise: check.discountPaise, netPaise: check.netPaise, discountProblems };
}

/**
 * The open reason of the "Price for each service" row (contract 8.3 wording),
 * or null when every service is priced, nothing is below cost and nothing
 * needs a look.
 */
export function spGap(blocks: readonly SpServiceBlock[], totals: SpTotals): string | null {
  const noPax = blocks.filter((b) => b.noTravellers);
  if (noPax.length > 0) return `Choose who takes ${wordList(noPax.map((b) => b.name))} in Trip and services first`;
  const stale = blocks.filter((b) => b.stale);
  if (stale.length > 0) return `Check the price again for ${wordList(stale.map((b) => b.name))}`;
  const missing = blocks.filter((b) => !b.priced);
  if (missing.length > 0) return `Add the price for ${wordList(missing.map((b) => b.name))}`;
  const discount = totals.discountProblems[0];
  if (discount) {
    if (!discount.tooHigh) return discount.text.replace(/\.$/, '');
    const b = blocks.find((x) => x.itemId === discount.itemId);
    return `The discount on ${b?.name ?? 'a service'} is more than its price`;
  }
  const below = blocks.filter((b) => b.rows.some((r) => r.below));
  if (below.length > 0) return `${wordList(below.map((b) => b.name))} ${below.length === 1 ? 'is' : 'are'} priced below ${below.length === 1 ? 'its' : 'their'} cost`;
  return null;
}

/** Stands in for the save when the page passed none (the card then reads only and never posts). */
const READ_ONLY_ACTION: B11Action = async () => ({ ok: false, code: 'unexpected', message: '' }) as never;

const GRID = 'grid grid-cols-[minmax(7rem,1.1fr)_repeat(2,minmax(6rem,1fr))_repeat(2,minmax(5.5rem,0.9fr))] items-start gap-x-2.5 max-sm:grid-cols-2 max-sm:gap-2';

export function PricePerServiceCard({
  card,
  items,
  view,
  action,
  flights = null,
  flightsAction,
  onTotal,
  onGoServices,
}: {
  card: ServicePricesCard;
  /** The booking's services (block headings, and per-traveller services with nobody picked yet). */
  items: readonly BookingFormServiceItemView[];
  view: BookNowView;
  /** saveServicePricesAction; absent = the card reads only. */
  action?: B11Action;
  /** The flights tick read (public.bill_flights_choice); null = no tick. */
  flights?: BillFlightsChoice | null;
  /** saveBillFlightsSeparateAction (B's BillActionResult). */
  flightsAction?: FlightsSeparateAction;
  /** The live Deal total, whether it is saved, and the open reason in words ("Before you submit"). */
  onTotal?: (paise: string | null, settled: boolean, gap: string | null) => void;
  onGoServices: () => void;
}) {
  const router = useRouter();
  const editable = Boolean(action) && editableOf(view) && view.canEditCommercials && card.editable;
  const initial = useMemo(() => spInitial(card), [card]);
  const f = useSectionForm<SpValues>({
    id: 'price',
    section: 'price',
    label: SP_TEXT.title,
    order: 70,
    action: action ?? READ_ONLY_ACTION,
    initial,
    versionBound: true,
    rowVersion: view.version?.rowVersion ?? card.rowVersion,
    saveable: false,
    tracksDirty: true,
    // No merge (review minor 1): new server values replace only a clean form, so a clean form shows the newest stored
    // prices. After a refused save ("lines") the form is dirty and keeps what was typed; rows the services added
    // show empty (spWorkRows reads a missing row as empty) and removed rows are no longer posted.
  });
  const values = f.values;
  const names = useMemo(() => spNames(items, card.rows), [items, card.rows]);
  const work = spWorkRows(card, values, names);
  const blocks = spBlocks(card, work, items, names);
  const totals = spTotals(work, blocks, values);
  const gap = spGap(blocks, totals);
  const flightsSeparate = flights?.flightsSeparate ?? false;

  const setRow = (key: string, patch: Partial<SpTyped>) => f.setValues((v) => ({ ...v, rows: { ...v.rows, [key]: { ...(v.rows[key] ?? { cost: '', markup: '' }), ...patch } } }));
  const keyCounter = useRef(0);
  const pricedBlocks = blocks.filter((b) => b.priced);
  const addDiscount = () => {
    keyCounter.current += 1;
    const used = new Set(values.discounts.map((d) => d.itemId));
    const first = pricedBlocks.find((b) => !used.has(b.itemId));
    const key = `n-${keyCounter.current}`;
    f.setValues((v) => ({ ...v, discounts: [...v.discounts, { key, itemId: first?.itemId ?? '', amount: '' }] }));
    requestAnimationFrame(() => document.getElementById(spDiscountId(values.discounts.length, 'item'))?.focus());
  };
  const setDiscount = (key: string, patch: Partial<SpDiscountTyped>) => f.setValues((v) => ({ ...v, discounts: v.discounts.map((d) => (d.key === key ? { ...d, ...patch } : d)) }));
  const removeDiscount = (key: string, n: number) => {
    // The cursor goes to the line that moved up into this place, else the line before, else "Add a discount".
    const left = values.discounts.length - 1;
    const target = n < left ? spDiscountId(n, 'amount') : n > 0 ? spDiscountId(n - 1, 'amount') : 'sp-add-discount';
    f.setValues((v) => ({ ...v, discounts: v.discounts.filter((d) => d.key !== key) }));
    requestAnimationFrame(() => (document.getElementById(target) ?? document.getElementById('sp-discounts-heading') ?? document.getElementById('price-heading'))?.focus());
  };

  // Refused field names from the server (costRupees[…], markupRupees[…], discountItemId[n], discountRupees[n]).
  const fields = f.state && !f.state.ok ? (refusedFields(f.state) ?? []) : [];
  const refused = (name: string) => fields.includes(name);
  // invalid_input on the row set ("lines"): the services changed under the page; reload the card, typed rows stay.
  const reloadedFor = useRef<UiResult | null>(null);
  useEffect(() => {
    if (f.state && !f.state.ok && fields.includes('lines') && reloadedFor.current !== f.state) {
      reloadedFor.current = f.state;
      router.refresh();
    }
  }, [f.state, fields, router]);

  const refs: FieldRef[] = useMemo(
    () => [
      ...card.rows.flatMap((r) => [
        { field: `costRupees[${rowKey(r)}]`, id: spFieldId(rowKey(r), 'cost'), label: `${spFieldName(r, 'cost', names)}: ${SP_TEXT.badAmount}` },
        { field: `markupRupees[${rowKey(r)}]`, id: spFieldId(rowKey(r), 'markup'), label: `${spFieldName(r, 'markup', names)}: ${SERVICE_PRICE_ROW_ERROR_TEXT.markup_invalid}` },
      ]),
      ...values.discounts.flatMap((_, n) => [
        { field: `discountItemId[${n}]`, id: spDiscountId(n, 'item'), label: `${SP_TEXT.takeItOff}: ${SERVICE_DISCOUNT_ERROR_TEXT.unknown_service}` },
        { field: `discountRupees[${n}]`, id: spDiscountId(n, 'amount'), label: `Discount ${n + 1}: ${SERVICE_DISCOUNT_ERROR_TEXT.amount_invalid}` },
      ]),
    ],
    [card.rows, values.discounts, names],
  );

  const formRef = useRef<HTMLFormElement | null>(null);
  const bindForm = f.bindForm;
  const setForm = useCallback(
    (el: HTMLFormElement | null) => {
      formRef.current = el;
      bindForm(el);
    },
    [bindForm],
  );
  const save = useAutosave({
    key: 'price',
    values,
    dirty: f.dirty,
    enabled: editable,
    hasStored: card.rows.some((r) => r.stored) || card.discounts.length > 0,
    check: () => {
      const w = spWorkRows(card, f.values, names);
      const b = spBlocks(card, w, items, names);
      const t = spTotals(w, b, f.values);
      const rowProblem = w.find((x) => x.problem)?.problem;
      if (rowProblem) return [rowProblem];
      return t.discountProblems.length > 0 ? [t.discountProblems[0]!.text] : [];
    },
    send: () => (formRef.current ? f.post(new FormData(formRef.current)) : Promise.resolve({ ok: false, code: 'unexpected', message: '' } as UiResult)),
    refs,
  });
  const latest = useCardLatest(f, save);
  const settled = save.state === 'saved' || save.state === 'idle';
  const shownTotal = totals.netPaise !== null && BigInt(totals.netPaise) > 0n && totals.discountProblems.length === 0 ? totals.netPaise : null;
  useEffect(() => {
    onTotal?.(shownTotal, settled, gap ?? (save.state === 'fix' && save.reason ? save.reason : null));
  }, [shownTotal, settled, gap, save.state, save.reason, onTotal]);

  // "Before you submit" focus id: the first box to fix.
  const focusTarget = (() => {
    const noPax = blocks.find((b) => b.noTravellers);
    if (noPax) return `sp-go-services-${noPax.itemNo}`;
    const stale = blocks.find((b) => b.stale);
    if (stale) return `sp-keep-${stale.itemNo}`;
    const open = work.find((w) => w.problem) ?? work.find((w) => w.sellingPaise === null) ?? work.find((w) => w.below);
    if (open) return spFieldId(open.key, open.problemColumn ?? 'markup');
    const d = totals.discountProblems[0];
    if (d) {
      const n = values.discounts.findIndex((x) => x.key === d.key);
      return spDiscountId(Math.max(0, n), d.column);
    }
    return work[0] ? spFieldId(work[0].key, 'markup') : 'price-heading';
  })();

  const reason = save.state === 'fix' && save.reason ? save.reason : null;
  const lastFlightNo = [...blocks].reverse().find((b) => b.serviceType === 'flight')?.itemNo ?? null;
  const usedItems = new Set(values.discounts.map((d) => d.itemId));
  const canAddDiscount = editable && pricedBlocks.some((b) => !usedItems.has(b.itemId));
  const hasDiscount = values.discounts.length > 0;

  return (
    <SectionCard id="price" title={SP_TEXT.title} icon={ReceiptText} action={editable ? <SaveStatus id="pill-price" state={save.state} reason={save.reason} label={SP_TEXT.title} /> : null}>
      <form ref={setForm} onSubmit={(e) => e.preventDefault()} noValidate aria-labelledby="price-heading" data-pricing-model="2">
        <SectionBody>
          <HiddenDraftInputs view={view} base={f.base} result={f.state} />
          <span id="bf-focus-service-prices" data-focus-target={focusTarget} hidden />
          <p className="m-0 mb-4 text-sm text-copy">{SP_TEXT.intro}</p>
          {reason ? (
            <div role={reasonRole(save) ?? 'status'} className="mb-3.5 flex gap-2.5 rounded-control border border-status-danger-line bg-status-danger-tint px-3.5 py-3 text-sm text-status-danger-strong">
              <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
              <p id="why-price" className="m-0">
                {isUnknownOutcomeText(reason) ? null : <b>{SP_TEXT.notSaved} </b>}
                {reason}
              </p>
            </div>
          ) : null}
          {!editable && editableOf(view) ? (
            <p className="m-0 mb-4 flex gap-2 text-sm text-quiet">
              <Lock aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              {SP_TEXT.cantEdit}
            </p>
          ) : null}

          <div className="flex flex-col gap-4">
            {blocks.map((b) => (
              <div key={b.itemId}>
                <ServiceBlock block={b} names={names} editable={editable} refused={refused} onRow={setRow} onGoServices={onGoServices} onKeep={() => save.retryNow()} saving={save.state === 'saving'} />
                {flights && b.serviceType === 'flight' && b.itemNo === lastFlightNo && showFlightsTick(flights) && flightsAction ? <FlightsTick view={view} choice={flights} action={flightsAction} editable={editableOf(view) && flights.editable} /> : null}
              </div>
            ))}
            {blocks.length === 0 ? <p className="m-0 text-sm text-quiet">Add a service in Trip and services first.</p> : null}
          </div>

          {/* Every row is posted each time (the database owns the row set). */}
          {work.map((w) => (
            <div key={w.key} hidden>
              <input type="hidden" name={`costRupees[${w.key}]`} value={w.postedCost} />
              <input type="hidden" name={`markupRupees[${w.key}]`} value={w.typed.markup} />
            </div>
          ))}

          {/* Shown once a discount can be added or exists (review minor 3: little helper text). */}
          {canAddDiscount || hasDiscount ? (
            <section aria-labelledby="sp-discounts-heading" className="mt-5 border-t border-line pt-4">
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <h4 id="sp-discounts-heading" tabIndex={-1} className="m-0 text-base font-semibold text-ink outline-none">
                  {SP_TEXT.discounts}
                </h4>
                {canAddDiscount ? (
                  <Button id="sp-add-discount" size="sm" onClick={addDiscount}>
                    <Plus aria-hidden="true" />
                    {SP_TEXT.addDiscount}
                  </Button>
                ) : null}
              </div>
              {values.discounts.length > 0 ? (
                <ul className="m-0 mt-3 flex list-none flex-col gap-3 p-0">
                  {values.discounts.map((d, n) => {
                    const block = blocks.find((x) => x.itemId === d.itemId);
                    const problem = totals.discountProblems.find((p) => p.key === d.key) ?? null;
                    const itemWrong = refused(`discountItemId[${n}]`) || problem?.column === 'item';
                    const amountWrong = refused(`discountRupees[${n}]`) || problem?.column === 'amount';
                    const options = pricedBlocks.filter((x) => x.itemId === d.itemId || !usedItems.has(x.itemId));
                    const hint = spDiscountHint(block, blocks, flightsSeparate);
                    const errId = `${spDiscountId(n, 'amount')}-error`;
                    const hintId = `${spDiscountId(n, 'amount')}-hint`;
                    return (
                      <li key={d.key} data-discount-line={n} className="m-0 rounded-control border border-line p-3">
                        <div className="grid grid-cols-[minmax(0,1.6fr)_minmax(7rem,1fr)_auto] items-end gap-2.5 max-sm:grid-cols-1">
                          <div className="flex min-w-0 flex-col gap-1">
                            <label htmlFor={spDiscountId(n, 'item')} className="text-sm font-medium text-copy">
                              {SP_TEXT.takeItOff}
                            </label>
                            <Select
                              id={spDiscountId(n, 'item')}
                              name={`discountItemId[${n}]`}
                              value={d.itemId}
                              disabled={!editable}
                              invalid={itemWrong}
                              aria-describedby={itemWrong && problem ? errId : hint ? hintId : undefined}
                              onChange={(e) => setDiscount(d.key, { itemId: e.target.value })}
                            >
                              {d.itemId === '' ? <option value="">{SP_TEXT.pickService}</option> : null}
                              {d.itemId !== '' && !options.some((o) => o.itemId === d.itemId) ? <option value={d.itemId}>{block?.heading ?? SP_TEXT.pickService}</option> : null}
                              {options.map((o) => (
                                <option key={o.itemId} value={o.itemId}>
                                  {o.heading}
                                </option>
                              ))}
                            </Select>
                          </div>
                          <div className="flex min-w-0 flex-col gap-1">
                            <label htmlFor={spDiscountId(n, 'amount')} className="text-sm font-medium text-copy">
                              {SP_TEXT.discountAmount}
                            </label>
                            <MoneyInput
                              id={spDiscountId(n, 'amount')}
                              name={`discountRupees[${n}]`}
                              aria-label={`Discount on ${block?.name ?? 'the service'}, rupees`}
                              aria-describedby={[amountWrong && problem ? errId : null, hint ? hintId : null].filter(Boolean).join(' ') || undefined}
                              value={d.amount}
                              disabled={!editable}
                              invalid={amountWrong}
                              onChange={(e) => setDiscount(d.key, { amount: e.target.value })}
                            />
                          </div>
                          {editable ? (
                            <Button size="sm" variant="ghost" onClick={() => removeDiscount(d.key, n)} aria-label={`${SP_TEXT.remove} the discount on ${block?.name ?? 'this service'}`}>
                              <Trash2 aria-hidden="true" />
                              {SP_TEXT.remove}
                            </Button>
                          ) : null}
                        </div>
                        {hint ? (
                          <p id={hintId} className="m-0 mt-2 text-sm text-quiet">
                            {hint}
                          </p>
                        ) : null}
                        {problem ? (
                          <p id={errId} className="m-0 mt-1.5 flex items-start gap-1 text-sm font-medium text-status-danger">
                            <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
                            {problem.text}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </section>
          ) : null}

          <div className="mt-4 flex flex-col items-end gap-1 border-t border-line pt-3.5 text-right">
            {hasDiscount ? (
              <dl className="m-0 flex flex-col items-end gap-0.5 text-sm">
                <div className="flex gap-3">
                  <dt className="text-quiet">{SP_TEXT.services}</dt>
                  <dd className="m-0 tabular-nums text-copy">{formatInr(totals.grossPaise, SP_TEXT.notWorkedOut)}</dd>
                </div>
                <div className="flex gap-3">
                  <dt className="text-quiet">{SP_TEXT.discountsTotal}</dt>
                  <dd className="m-0 tabular-nums text-copy">
                    <span aria-hidden="true">− {formatInr(totals.discountPaise, '₹0')}</span>
                    <span className="sr-only">minus {formatInr(totals.discountPaise, '₹0')}</span>
                  </dd>
                </div>
              </dl>
            ) : null}
            <span className="text-sm text-quiet" id="sp-total-label">
              {SP_TEXT.dealTotal}
            </span>
            <strong data-slot="sp-deal-total" className="block text-2xl font-semibold text-ink tabular-nums max-sm:text-xl">
              {shownTotal ? formatInr(shownTotal) : SP_TEXT.notWorkedOut}
            </strong>
            <span className="block text-xs text-status-warning">{shownTotal && !settled && editable ? SP_TEXT.workingOut : ''}</span>
          </div>
          <p className="m-0 mt-3 text-sm text-quiet">{SP_TEXT.footnote}</p>
          {editable ? <SaveRecovery save={save} describedBy="why-price" focusId="price-heading" latest={latest.latest} onLoadLatest={latest.onLoadLatest} className="mt-2" /> : null}
        </SectionBody>
      </form>
    </SectionCard>
  );
}

function ServiceBlock({
  block,
  names,
  editable,
  refused,
  onRow,
  onGoServices,
  onKeep,
  saving,
}: {
  block: SpServiceBlock;
  names: SpNames;
  editable: boolean;
  refused: (name: string) => boolean;
  onRow: (key: string, patch: Partial<SpTyped>) => void;
  onGoServices: () => void;
  onKeep: () => void;
  saving: boolean;
}) {
  const heads = spColumnHeads(block.basis);
  const headingId = `sp-block-${block.itemNo}`;
  return (
    <section aria-labelledby={headingId} data-service-block={block.itemNo} className="rounded-control border border-line px-3.5 py-3 max-sm:px-3">
      <h4 id={headingId} className="m-0 mb-2 text-sm font-semibold wrap-anywhere text-ink">
        {block.heading}
      </h4>
      {block.noTravellers ? (
        <p className="m-0 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-copy">
          <CircleAlert aria-hidden="true" className="size-3.5 shrink-0 text-status-warning" />
          <span>{SP_TEXT.noTravellers}</span>
          <Button id={`sp-go-services-${block.itemNo}`} variant="link" size="sm" className="text-sm" onClick={onGoServices}>
            {SP_TEXT.goToServices}
          </Button>
        </p>
      ) : (
        <>
          {block.stale ? (
            <Notice tone="warning" role="none" className="mb-2.5">
              <p className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <span>{SP_TEXT.outOfDate}</span>
                {editable ? (
                  <Button id={`sp-keep-${block.itemNo}`} size="sm" loading={saving} onClick={onKeep}>
                    <RefreshCw aria-hidden="true" />
                    {SP_TEXT.keepPrices}
                  </Button>
                ) : null}
              </p>
            </Notice>
          ) : null}
          <div aria-hidden="true" className={`${GRID} pb-1.5 text-xs font-medium text-quiet max-sm:hidden`}>
            <span>Row</span>
            {heads.map((h) => (
              <span key={h}>{h}</span>
            ))}
          </div>
          {block.rows.map((w) => (
            <PriceRow key={w.key} work={w} heads={heads} names={names} editable={editable} refused={refused} onRow={onRow} />
          ))}
        </>
      )}
    </section>
  );
}

/** A row amount, or a dash that screen readers hear as "Not priced". */
function Amount({ paise }: { paise: string | null }) {
  if (paise !== null) return <>{formatInr(paise)}</>;
  return (
    <>
      <span aria-hidden="true">—</span>
      <span className="sr-only">Not priced</span>
    </>
  );
}

function PriceRow({ work, heads, names, editable, refused, onRow }: { work: SpRowWork; heads: readonly [string, string, string, string]; names: SpNames; editable: boolean; refused: (name: string) => boolean; onRow: (key: string, patch: Partial<SpTyped>) => void }) {
  const { row, key, typed } = work;
  const costId = spFieldId(key, 'cost');
  const markupId = spFieldId(key, 'markup');
  const name = nameOf(names, row.itemNo);
  const label = spRowLabel(row);
  const costPaise = rupeesToPaise(typed.cost);
  const suggested = row.suggestedCostPaise;
  const fromServices = suggested !== null && costPaise === suggested;
  const differs = suggested !== null && costPaise !== undefined && costPaise !== suggested;
  const noCost = typed.cost.trim() === '' && work.sellingPaise !== null;
  const costWrong = refused(`costRupees[${key}]`) || work.problemColumn === 'cost';
  const markupWrong = refused(`markupRupees[${key}]`) || work.problemColumn === 'markup' || work.below;
  const noteIds = {
    cost: `${costId}-note`,
    problem: `${markupId}-problem`,
    below: `${markupId}-below`,
  };
  return (
    <div role="group" aria-label={`${name}, ${label}`} data-price-row={key} className={cn(GRID, 'border-t border-line py-2.5')}>
      <div className="text-sm font-medium text-copy max-sm:col-span-2">
        {label}
        {row.stale ? <span className="sr-only"> (check this price)</span> : null}
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs text-quiet sm:hidden">{heads[0]}</span>
        <MoneyInput
          id={costId}
          aria-label={spFieldName(row, 'cost', names)}
          aria-describedby={[fromServices || differs ? noteIds.cost : null, work.problemColumn === 'cost' ? noteIds.problem : null].filter(Boolean).join(' ') || undefined}
          placeholder={SP_TEXT.costOptional}
          value={typed.cost}
          disabled={!editable}
          invalid={costWrong}
          onChange={(e) => onRow(key, { cost: e.target.value })}
        />
        {fromServices ? (
          <span id={noteIds.cost} className="text-xs text-quiet">
            {SP_TEXT.costFromServices}
          </span>
        ) : differs ? (
          <span id={noteIds.cost} className="flex flex-wrap items-center gap-x-1.5 text-xs text-quiet">
            <span>Trip and services says {formatInr(suggested)}.</span>
            {editable ? (
              <button type="button" onClick={() => onRow(key, { cost: paiseToRupeesText(suggested) })} className={cn('cursor-pointer border-0 bg-transparent p-0 text-xs font-semibold text-brand-strong underline underline-offset-2', focusRing)}>
                Use {formatInr(suggested)}
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
      <div className="flex min-w-0 flex-col gap-1">
        <span className="text-xs text-quiet sm:hidden">{heads[1]}</span>
        <MoneyInput
          id={markupId}
          aria-label={spFieldName(row, 'markup', names)}
          aria-describedby={[work.problemColumn === 'markup' ? noteIds.problem : null, work.below ? noteIds.below : null].filter(Boolean).join(' ') || undefined}
          value={typed.markup}
          disabled={!editable}
          invalid={markupWrong}
          onChange={(e) => onRow(key, { markup: e.target.value })}
        />
      </div>
      {/* Review M4: the amount is named by real text, read just before it inside the row's group ("Hotel 1,
          Whole stay"): the column word is the visible label on a phone and screen-reader text on wider screens
          (where the column heads above carry it visually); "Not priced" is words, never a bare dash. */}
      <div className="flex min-w-0 flex-col gap-1 text-sm">
        <span className="text-xs text-quiet sm:sr-only">
          {heads[2]}
          <span className="sr-only">: </span>
        </span>
        <span className="min-h-10 py-2 font-medium tabular-nums text-ink">
          <Amount paise={work.sellingPaise} />
        </span>
      </div>
      <div className="flex min-w-0 flex-col gap-1 text-sm">
        <span className="text-xs text-quiet sm:sr-only">
          {heads[3]}
          <span className="sr-only">: </span>
        </span>
        <span className="min-h-10 py-2 font-semibold tabular-nums text-ink">
          <Amount paise={work.linePaise} />
        </span>
      </div>
      {noCost || work.problem || work.below ? (
        <div className="col-span-full flex flex-col gap-1">
          {noCost && !work.problem ? <p className="m-0 text-sm text-quiet">{SP_TEXT.noCost}</p> : null}
          {work.problem ? (
            <p id={noteIds.problem} className="m-0 flex items-start gap-1 text-sm font-medium text-status-danger">
              <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              {work.problem}
            </p>
          ) : null}
          {work.below ? (
            <p id={noteIds.below} className="m-0 flex items-start gap-1 text-sm font-medium text-status-danger">
              <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
              {name} is priced below its cost.
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** "Each flight is a separate ticket booking" (billing answer of 24 November; saved on its own, at once). */
function FlightsTick({ view, choice, action, editable }: { view: BookNowView; choice: BillFlightsChoice; action: FlightsSeparateAction; editable: boolean }) {
  const queue = useSaveQueue();
  // B's action answers in BillActionResult (same ok / data.rowVersion / code / message / fields shape);
  // the draft form reads it as a booking result so the version base chains like every other card.
  const asDraftAction = useMemo<B11Action>(() => (async (_prev: never, fd: FormData) => (await action(null, fd)) as unknown as Awaited<ReturnType<B11Action>>) as B11Action, [action]);
  const t = useSectionForm<{ separate: boolean }>({
    id: 'bill-flights',
    section: 'price',
    label: SP_TEXT.flightsSeparate,
    order: 71,
    action: asDraftAction,
    initial: { separate: choice.flightsSeparate },
    versionBound: true,
    rowVersion: view.version?.rowVersion ?? choice.rowVersion,
    saveable: false,
    tracksDirty: false,
  });
  const { post, setValues } = t;
  const onChange = (checked: boolean) => {
    setValues({ separate: checked });
    const fd = new FormData();
    fd.set('dealId', view.dealId);
    fd.set('versionId', choice.versionId);
    fd.set('billFlightsSeparate', checked ? 'true' : 'false');
    void queue.run(() => post(fd));
  };
  const refusal = t.state && !t.state.ok ? t.state.message : null;
  return (
    <div className="mt-2.5 flex flex-col gap-1 px-1">
      <label htmlFor="sp-flights-separate" className="flex cursor-pointer items-start gap-2.5 text-sm text-copy">
        <input
          id="sp-flights-separate"
          type="checkbox"
          checked={t.values.separate}
          disabled={!editable}
          aria-describedby={refusal ? 'sp-flights-separate-error' : undefined}
          onChange={(e) => onChange(e.target.checked)}
          className={cn('m-0 mt-0.5 size-4 shrink-0 cursor-pointer accent-brand-strong disabled:cursor-not-allowed', focusRing)}
        />
        {SP_TEXT.flightsSeparate}
      </label>
      {refusal ? (
        <p id="sp-flights-separate-error" role="alert" className="m-0 flex items-start gap-1 text-sm font-medium text-status-danger">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          {refusal}
        </p>
      ) : null}
    </div>
  );
}
