import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Speed work (1 January 2027), review point 3: only a draft save that was
 * stored leaves the menu counts out of its re-render. After a refusal or a
 * conflict somebody else may have changed the booking, so the screen gets a
 * plain refresh and the counts are read. Synthetic ids only.
 */

const rpc = vi.fn();
const upload = vi.fn();
const refresh = vi.fn();
const headersMock = vi.fn();
vi.mock('@/modules/identity/server/session', () => ({
  staffForAction: async () => ({ userId: USER, supabase: { rpc }, access: { userId: USER, memberships: [], rolePermissions: [], grants: [] } }),
  SESSION_ENDED: Symbol('session_ended'),
}));
vi.mock('next/headers', () => ({ headers: () => headersMock(), cookies: async () => ({ get: () => undefined }) }));
vi.mock('next/cache', () => ({ refresh: () => refresh(), revalidatePath: vi.fn() }));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => ({ storage: { from: () => ({ upload }) } }) }));

const { isDraftSaveRender } = await import('@/modules/fulfilment/server/b11-results');
const bookForm = await import('@/modules/fulfilment/server/book-form-actions');
const bookNow = await import('@/modules/fulfilment/server/book-now-actions');
const { saveServicePricesAction } = await import('@/modules/fulfilment/server/service-prices-actions');
const { saveBillFlightsSeparateAction } = await import('@/modules/fulfilment/server/bill-price-actions');

const { saveFlightFaresAction, addReturnFlightsAction } = await import('@/modules/fulfilment/server/flight-fares-actions');
const { uploadTravellerIdProofAction, removeTravellerIdProofAction } = await import('@/modules/fulfilment/server/id-proof-actions');

const USER = 'a0000000-0000-4000-8000-000000000001';
const DEAL = 'd0000000-0000-4000-8000-000000000001';
const VERSION = '11111111-1111-4111-8111-111111111111';
const ITEM = '33333333-3333-4333-8333-333333333333';
const FILE = '44444444-4444-4444-8444-444444444444';
const REQUEST = '77777777-7777-4777-8777-777777777777';
const SAVED = { rowVersion: 6, contentHash: 'c'.repeat(64) };

type Reply = { data?: unknown; error?: { code: string; message: string; hint?: string } };
const CONFLICT: Reply = { error: { code: '40001', message: 'version_changed' } };
const draft = { dealId: DEAL, versionId: VERSION, rowVersion: '5', requestId: REQUEST };
function form(fields: Record<string, string | string[] | File>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) for (const one of Array.isArray(v) ? v : [v]) fd.append(k, one);
  return fd;
}

/** Runs one action in its own request; says how often the screen was refreshed and whether the menu counts are left out. */
async function run(replies: Record<string, Reply>, act: () => Promise<{ ok: boolean }>) {
  const request = { has: (n: string) => n === 'next-action' };
  headersMock.mockResolvedValue(request);
  rpc.mockImplementation(async (fn: string) => ({ data: replies[fn]?.data ?? null, error: replies[fn] ? (replies[fn].error ?? null) : { code: '42501', message: 'not_authorized' } }));
  refresh.mockClear();
  const { ok } = await act();
  return { ok, refreshed: refresh.mock.calls.length, countsLeftOut: await isDraftSaveRender() };
}
const STORED = { ok: true, refreshed: 1, countsLeftOut: true };
const REFUSED = { ok: false, refreshed: 1, countsLeftOut: false };

const png = () => {
  const bytes = new Uint8Array(64);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return new File([bytes], 'synthetic.png', { type: 'image/png' });
};

beforeEach(() => vi.clearAllMocks());

describe('a stored draft save keeps the menu counts; a refused one reads them', () => {
  const trip = { ...draft, destination: 'Bangkok', tripScope: 'international', tripStart: '2026-12-10', tripEnd: '2026-12-15', travellerName: ['Synthetic One'], travellerType: ['adult'] };

  it('Book now: price, and a trip whose travellers were refused', async () => {
    const price = () => bookNow.saveBookPriceAction(null, form({ ...draft, sellingTotalRupees: '900' }));
    expect(await run({ booking_commercials_save: { data: SAVED } }, price)).toEqual(STORED);
    expect(await run({ booking_commercials_save: CONFLICT }, price)).toEqual(REFUSED);
    const both = () => bookNow.saveBookTripAction(null, form(trip));
    expect(await run({ booking_trip_save: { data: SAVED }, deal_travellers_save: { data: SAVED } }, both)).toEqual(STORED);
    expect(await run({ booking_trip_save: { data: SAVED }, deal_travellers_save: CONFLICT }, both)).toEqual(REFUSED);
  });

  it('booking form: removing a screenshot', async () => {
    const remove = () => bookForm.removeServiceFileAction(null, form({ dealId: DEAL, fileId: FILE, fileRowVersion: '2' }));
    expect(await run({ service_item_file_remove: { data: { fileId: FILE, status: 'removed', rowVersion: 3 } } }, remove)).toEqual(STORED);
    expect(await run({ service_item_file_remove: CONFLICT }, remove)).toEqual(REFUSED);
  });

  it('booking form: an upload keeps them only when the file is stored', async () => {
    const send = () => bookForm.uploadServiceFileAction(null, form({ dealId: DEAL, versionId: VERSION, itemId: ITEM, kind: 'flight_screenshot', requestId: REQUEST, file: png() }));
    const begun = (outcome: string, status: string): Reply => ({ data: { fileId: FILE, objectPath: status === 'pending_upload' ? `${USER}/${DEAL}/${ITEM}/${FILE}` : null, outcome, status, rowVersion: 1 } });
    const finish = (status: string): Reply => ({ data: { fileId: FILE, status, rowVersion: 2 } });
    upload.mockResolvedValue({ error: null });
    expect(await run({ service_item_file_begin: begun('created', 'pending_upload'), service_item_file_finish: finish('stored') }, send)).toEqual(STORED);
    expect(await run({ service_item_file_begin: begun('created', 'pending_upload'), service_item_file_finish: finish('failed') }, send)).toEqual(REFUSED);
    expect(await run({ service_item_file_begin: begun('existing', 'stored') }, send)).toEqual(STORED);
    expect(await run({ service_item_file_begin: begun('existing', 'pending_upload') }, send)).toEqual(REFUSED);
  });

  it('price per service: conflict, and services that changed since the card was drawn', async () => {
    const save = () => saveServicePricesAction(null, form(draft));
    expect(await run({ booking_service_prices_save: { data: { ...SAVED, state: 'no_services', sellingTotalPaise: null, belowCostItemNos: [] } } }, save)).toEqual(STORED);
    expect(await run({ booking_service_prices_save: CONFLICT }, save)).toEqual(REFUSED);
    expect(await run({ booking_service_prices_save: { error: { code: '22023', message: 'invalid_input', hint: 'lines' } } }, save)).toEqual(REFUSED);
  });

  it('the separate flights tick', async () => {
    const tick = () => saveBillFlightsSeparateAction(null, form({ ...draft, billFlightsSeparate: 'true' }));
    expect(await run({ bill_flights_separate_save: { data: SAVED } }, tick)).toEqual(STORED);
    expect(await run({ bill_flights_separate_save: CONFLICT }, tick)).toEqual(REFUSED);
  });

  it('flight fares, and added return flights', async () => {
    const fares = () => saveFlightFaresAction(null, form({ ...draft, fareAdultTotalRupees: '14000', fareChildTotalRupees: '', fareInfantTotalRupees: '' }));
    expect(await run({ booking_flight_fares_save: { data: SAVED } }, fares)).toEqual(STORED);
    expect(await run({ booking_flight_fares_save: CONFLICT }, fares)).toEqual(REFUSED);
    const returns = () => addReturnFlightsAction(null, form(draft));
    const added = (outcome: string, itemIds: string[], itemNos: number[]): Reply => ({ data: { ...SAVED, outcome, itemIds, itemNos } });
    expect(await run({ booking_flight_returns_add: added('added', [ITEM], [2]) }, returns)).toEqual(STORED);
    expect(await run({ booking_flight_returns_add: CONFLICT }, returns)).toEqual(REFUSED);
    // Nothing was written: no refresh at all, as before.
    expect(await run({ booking_flight_returns_add: added('already_added', [], []) }, returns)).toEqual({ ok: true, refreshed: 0, countsLeftOut: false });
  });

  it('ID proof: an upload keeps them only when the file is stored', async () => {
    const send = () => uploadTravellerIdProofAction(null, form({ dealId: DEAL, travellerSeq: '1', requestId: REQUEST, consent: 'on', file: png() }));
    const begun = (outcome: string, status: string): Reply => ({ data: { fileId: FILE, objectPath: status === 'pending_upload' ? `${USER}/${DEAL}/${ITEM}/${FILE}` : null, outcome, status, rowVersion: 1 } });
    const finish = (status: string): Reply => ({ data: { fileId: FILE, status, rowVersion: 2 } });
    const created = begun('created', 'pending_upload');
    upload.mockResolvedValue({ error: null });
    expect(await run({ traveller_id_proof_begin: created, traveller_id_proof_finish: finish('stored') }, send)).toEqual(STORED);
    expect(await run({ traveller_id_proof_begin: created, traveller_id_proof_finish: finish('failed') }, send)).toEqual(REFUSED);
    // The finish gave no answer, so nobody knows if the file is stored.
    expect(await run({ traveller_id_proof_begin: created }, send)).toEqual(REFUSED);
    expect(await run({ traveller_id_proof_begin: begun('existing', 'stored') }, send)).toEqual(STORED);
    for (const status of ['pending_upload', 'failed', 'removed']) {
      expect(await run({ traveller_id_proof_begin: begun('existing', status) }, send), status).toEqual(REFUSED);
    }
  });

  it('ID proof: removing a file', async () => {
    const remove = () => removeTravellerIdProofAction(null, form({ dealId: DEAL, fileId: FILE, fileRowVersion: '2' }));
    expect(await run({ traveller_id_proof_remove: { data: { fileId: FILE, status: 'removed', rowVersion: 3 } } }, remove)).toEqual(STORED);
    expect(await run({ traveller_id_proof_remove: CONFLICT }, remove)).toEqual(REFUSED);
  });
});

it('no refusal in the two large action files says "draft_save"', () => {
  for (const name of ['book-form-actions', 'book-now-actions']) {
    const lines = readFileSync(`src/modules/fulfilment/server/${name}.ts`, 'utf8').split('\n');
    const calls = lines.flatMap((text, i) => (/^\s.*revalidateBook\(.*'draft_(save|refused)'/.test(text) ? [{ text, before: lines[i - 1]!, at: `${name}:${i + 1}` }] : []));
    expect(calls.length).toBeGreaterThan(15);
    for (const { text, before, at } of calls) {
      if (text.includes("=== 'stored' ? 'draft_save' : 'draft_refused'")) continue;
      const refusal = /\bis(Vn)?Code\(error/.test(text) || /catch \(error\)|isCode\(error|!plan\.ok/.test(before);
      expect(text.includes("'draft_refused'"), at).toBe(refusal);
    }
  }
});
