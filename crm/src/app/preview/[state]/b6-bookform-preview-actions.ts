'use server';

import type { BillActionResult, BillFlightsSaveResult } from '@/modules/fulfilment/bill-groups';
import { ERROR_TEXT, type BookingActionResult } from '@/modules/fulfilment/contracts';

/*
 * LOCAL DESIGN-REVIEW GALLERY ONLY (issues batch 6). Stand-in saves for the
 * "Price per service" card: they read nothing, write nothing and return fixed
 * answers, so the gallery shows a save, a refusal on one named box and the
 * flights tick through the real form path. The gallery page is a 404 outside
 * local preview mode.
 */

type Result = BookingActionResult<unknown>;

async function settle<T>(value: T): Promise<T> {
  await new Promise((resolve) => setTimeout(resolve, 60));
  return value;
}

export async function previewServicePricesSavedAction(): Promise<Result> {
  return settle({ ok: true, data: { rowVersion: 9, state: 'complete', sellingTotalPaise: null, belowCostItemNos: [] }, message: 'Saved.' });
}

/** Refuses the markup of Hotel 1 (synthetic item id of b6-bookform-states.tsx). */
export async function previewServicePricesRefusedAction(): Promise<Result> {
  return settle({ ok: false, code: 'invalid_input', message: ERROR_TEXT.invalid_input, fields: ['markupRupees[i0000000-0000-4000-8000-000000000601.service]'] });
}

/** Review minor 10: the services changed under the page ("lines"): the card reloads and the typed values stay. */
export async function previewServicePricesLinesRefusedAction(): Promise<Result> {
  return settle({ ok: false, code: 'invalid_input', message: ERROR_TEXT.invalid_input, fields: ['lines'] });
}

export async function previewFlightsSeparateSavedAction(): Promise<BillActionResult<BillFlightsSaveResult>> {
  return settle({ ok: true, data: { rowVersion: 9, contentHash: 'preview' }, message: 'Saved.' });
}
