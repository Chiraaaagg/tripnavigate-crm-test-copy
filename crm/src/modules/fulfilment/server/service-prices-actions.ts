'use server';

import { SESSION_ENDED, staffForAction } from '@/modules/identity/server/session';
import { rupeesToPaise } from '@/lib/money';
import {
  formatInr,
  serviceDiscountAmountField as discountAmountField,
  serviceDiscountItemField as discountItemField,
  servicePriceCostField as costField,
  servicePriceMarkupField as markupField,
  servicePriceRowMath,
} from '../booking-form-model';
import { BookingCommandError, FUNCTION_MISSING_STATES, asRpcClient, type RpcClient } from '../commands';
import { ERROR_TEXT, type BookingActionResult } from '../contracts';
import { FIELD, readRowVersion, readUuid } from '../forms';
import { PRICE_AMOUNT_MAX_PAISE } from '../booking-form-contract';
import type { PriceBasis, ServicePricesSaveInput, ServicePricesSaveResult } from '../service-prices';
import { bookingServicePrices, bookingServicePricesSave } from '../service-prices-commands';
import { fail, failWithConflict, refreshAfterDraftSave } from './b11-results';

/**
 * Price per service (issues batch 6, contract 6.4 and 8.2): the save action of
 * the "Price per service" card. Same shape as the Book now draft saves:
 * staffForAction() first (an ended session answers `session`), then the form
 * (FIELD names only; never actor, entity, branch, ownership or quantities),
 * then booking_service_prices_save under the staff member's OWN session. The
 * database authorizes (commercial readers who may edit, or the branch Manager
 * on a change version; never Purchase, Flight or Visa), validates every row
 * again, audits without amounts and decides. Typed input comes back on every
 * refusal so the card keeps what was typed. Signature fits useActionState.
 *
 * Only async functions are exported here ('use server'); the field name
 * helpers live in booking-form-model.ts (servicePriceCostField and friends).
 *
 * Form fields:
 *   dealId, versionId, rowVersion, requestId
 *   costRupees[<itemId>.<basis>], markupRupees[<itemId>.<basis>]   (one pair per row shown)
 *   discountItemId[<n>], discountRupees[<n>]                       (one pair per discount line)
 */

/** What the card typed, returned on a refusal so nothing typed is lost. */
export interface ServicePricesTyped {
  /** key = "<itemId>.<basis>" */
  costRupees: Record<string, string>;
  markupRupees: Record<string, string>;
  discounts: Array<{ itemId: string; amountRupees: string }>;
}

export type ServicePricesActionResult = BookingActionResult<ServicePricesSaveResult> & {
  typed?: ServicePricesTyped;
  /** True when the services changed since the card was drawn: reload the card (hint "lines"). */
  reload?: boolean;
};

type Prev = ServicePricesActionResult | null;

const ROW_FIELD = /^(costRupees|markupRupees)\[([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.(service|adult|child|infant)\]$/;
const DISCOUNT_FIELD = /^(discountItemId|discountRupees)\[(\d{1,3})\]$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_ROWS = 400;
const MAX_DISCOUNTS = 100;
const MAX_TEXT = 40;

const SAVED_TEXT = 'Prices saved.';
const NOT_INSTALLED_TEXT = 'Price per service is not available on this CRM yet. Nothing was saved.';
const RELOAD_TEXT = 'The services changed after you opened the prices. Reload to see the current rows. Your typing is kept.';
const PACKAGE_TEXT = 'This booking is priced as one package. Reload the page.';
const NOT_AUTHORIZED_TEXT = 'You can’t change the prices on this deal. Ask the deal owner.';
const PRICED_PER_SERVICE_TEXT = 'This booking is priced per service. Reload the page and use the Price per service card.';

interface Parsed {
  dealId: string | null;
  versionId: string | null;
  expectedRowVersion: number | null;
  requestId: string | null;
  typed: ServicePricesTyped;
  lines: ServicePricesSaveInput['lines'];
  discounts: ServicePricesSaveInput['discounts'];
  /** Index n of each kept discount line, in the order of `discounts`. */
  discountIndex: number[];
  fields: string[];
}

function parseForm(formData: FormData): Parsed {
  const fields: string[] = [];
  const dealId = readUuid(formData, FIELD.dealId);
  if (!dealId) fields.push(FIELD.dealId);
  const versionId = readUuid(formData, FIELD.versionId);
  if (!versionId) fields.push(FIELD.versionId);
  const expectedRowVersion = readRowVersion(formData);
  if (expectedRowVersion === null) fields.push(FIELD.rowVersion);
  const requestId = readUuid(formData, FIELD.requestId);
  if (!requestId) fields.push(FIELD.requestId);

  const typed: ServicePricesTyped = { costRupees: {}, markupRupees: {}, discounts: [] };
  const rowKeys = new Set<string>();
  const discountRaw = new Map<number, { itemId: string; amountRupees: string }>();
  let tooMany = false;
  for (const [name, value] of formData.entries()) {
    if (typeof value !== 'string') continue;
    const v = value.length > MAX_TEXT ? value.slice(0, MAX_TEXT) : value;
    const row = ROW_FIELD.exec(name);
    if (row) {
      const key = `${row[2]!.toLowerCase()}.${row[3]}`;
      if (!rowKeys.has(key) && rowKeys.size >= MAX_ROWS) {
        tooMany = true;
        continue;
      }
      rowKeys.add(key);
      (row[1] === 'costRupees' ? typed.costRupees : typed.markupRupees)[key] = v;
      if (value.length > MAX_TEXT) fields.push(name);
      continue;
    }
    const disc = DISCOUNT_FIELD.exec(name);
    if (disc) {
      const n = Number(disc[2]);
      if (!discountRaw.has(n) && discountRaw.size >= MAX_DISCOUNTS) {
        tooMany = true;
        continue;
      }
      const cur = discountRaw.get(n) ?? { itemId: '', amountRupees: '' };
      if (disc[1] === 'discountItemId') cur.itemId = v.trim().toLowerCase();
      else cur.amountRupees = v;
      discountRaw.set(n, cur);
    }
  }
  if (tooMany) fields.push('lines');

  const lines: ServicePricesSaveInput['lines'] = [];
  for (const key of [...rowKeys].sort()) {
    const [itemId, basis] = key.split('.') as [string, PriceBasis];
    const costText = typed.costRupees[key] ?? '';
    const markupText = typed.markupRupees[key] ?? '';
    const math = servicePriceRowMath(costText, markupText);
    if (math.error === 'cost_invalid') fields.push(costField(itemId, basis));
    else if (math.error !== null) fields.push(markupField(itemId, basis));
    lines.push({ itemId, basis, costPaise: math.costPaise, markupPaise: math.markupPaise });
  }

  const discounts: ServicePricesSaveInput['discounts'] = [];
  const discountIndex: number[] = [];
  const seen = new Set<string>();
  for (const n of [...discountRaw.keys()].sort((a, b) => a - b)) {
    const d = discountRaw.get(n)!;
    typed.discounts.push({ itemId: d.itemId, amountRupees: d.amountRupees });
    // A blank line the user added and left empty is not a discount.
    if (d.itemId === '' && d.amountRupees.trim() === '') continue;
    if (!UUID.test(d.itemId) || seen.has(d.itemId)) {
      fields.push(discountItemField(n));
      continue;
    }
    seen.add(d.itemId);
    const amount = rupeesToPaise(d.amountRupees, { max: PRICE_AMOUNT_MAX_PAISE });
    if (typeof amount !== 'string' || BigInt(amount) < 1n) {
      fields.push(discountAmountField(n));
      continue;
    }
    discounts.push({ itemId: d.itemId, amountPaise: amount });
    discountIndex.push(n);
  }
  return { dealId, versionId, expectedRowVersion, requestId, typed, lines, discounts, discountIndex, fields };
}

/**
 * Database hints name rows by item number ("lines[3.adult].markupPaise",
 * "discounts[2].amountPaise"); the form names them by item id. The card read
 * gives the item numbers (one extra read, on a refusal only).
 */
async function hintFields(rpc: RpcClient, p: Parsed, hints: readonly string[]): Promise<{ fields: string[]; reload: boolean }> {
  const out: string[] = [];
  let reload = false;
  let idByNo: Map<number, string> | null = null;
  const lookup = async (): Promise<Map<number, string>> => {
    if (idByNo) return idByNo;
    idByNo = new Map();
    try {
      const read = p.dealId ? await bookingServicePrices(rpc, p.dealId) : null;
      if (read && read.model === 2) for (const r of read.rows) idByNo.set(r.itemNo, r.itemId);
    } catch {
      // Fields stay at the card level.
    }
    return idByNo;
  };
  for (const hint of hints) {
    if (hint === 'lines') {
      reload = true;
      out.push('lines');
      continue;
    }
    if (hint === 'discounts') {
      out.push('discounts');
      continue;
    }
    const row = /^lines\[(\d+)\.(service|adult|child|infant)\]\.(costPaise|markupPaise)$/.exec(hint);
    if (row) {
      const itemId = (await lookup()).get(Number(row[1]));
      const basis = row[2] as PriceBasis;
      out.push(itemId ? (row[3] === 'costPaise' ? costField(itemId, basis) : markupField(itemId, basis)) : 'lines');
      continue;
    }
    const disc = /^discounts\[(\d+)\]\.(itemId|amountPaise)$/.exec(hint);
    if (disc) {
      const itemId = (await lookup()).get(Number(disc[1]));
      const at = itemId ? p.discounts.findIndex((d) => d.itemId === itemId) : -1;
      const n = at >= 0 ? p.discountIndex[at] : undefined;
      out.push(n === undefined ? 'discounts' : disc[2] === 'itemId' ? discountItemField(n) : discountAmountField(n));
      continue;
    }
    out.push(hint);
  }
  return { fields: [...new Set(out)], reload };
}

/** "Save prices" on the Price per service card. */
export async function saveServicePricesAction(_prev: Prev, formData: FormData): Promise<ServicePricesActionResult> {
  const staff = await staffForAction();
  if (staff === SESSION_ENDED) return fail('session');
  const p = parseForm(formData);
  if (p.fields.length > 0 || !p.dealId || !p.versionId || p.expectedRowVersion === null || !p.requestId) {
    return { ...fail('invalid_input', p.fields, ERROR_TEXT.invalid_input), typed: p.typed };
  }
  const rpc = asRpcClient(staff.supabase);
  try {
    const result = await bookingServicePricesSave(rpc, {
      versionId: p.versionId,
      expectedRowVersion: p.expectedRowVersion,
      requestId: p.requestId,
      lines: p.lines,
      discounts: p.discounts,
    });
    refreshAfterDraftSave('keep_menu_counts');
    const message =
      result.state === 'complete' && result.sellingTotalPaise !== null
        ? `${SAVED_TEXT} Deal selling total ${formatInr(result.sellingTotalPaise)}.`
        : `${SAVED_TEXT} Total not worked out yet.`;
    return { ok: true, data: result, message };
  } catch (error) {
    if (error instanceof BookingCommandError && error.sqlState !== null && FUNCTION_MISSING_STATES.has(error.sqlState)) {
      return { ...fail('wrong_state', undefined, NOT_INSTALLED_TEXT), typed: p.typed };
    }
    if (error instanceof BookingCommandError) {
      if (error.code === 'not_authorized') return { ...fail('not_authorized', undefined, NOT_AUTHORIZED_TEXT), typed: p.typed };
      if (error.code === 'invalid_input') {
        const { fields, reload } = await hintFields(rpc, p, error.hintKeys);
        if (reload) refreshAfterDraftSave();
        return { ...fail('invalid_input', fields, reload ? RELOAD_TEXT : ERROR_TEXT.invalid_input), typed: p.typed, ...(reload ? { reload } : {}) };
      }
      // wrong_state with hint pricingModel: the version is model 1 (the hint is not kept for this code).
      if (error.code === 'wrong_state') return { ...fail('wrong_state', undefined, PACKAGE_TEXT), typed: p.typed };
      // The deferred check of 20261221000210 (55000 priced_per_service) once the lead maps the token.
      if ((error.code as string | null) === 'priced_per_service') return { ...fail('wrong_state', undefined, PRICED_PER_SERVICE_TEXT), typed: p.typed };
      if (error.code === 'version_changed') refreshAfterDraftSave();
    }
    return { ...(await failWithConflict(error, rpc, p.dealId)), typed: p.typed };
  }
}
