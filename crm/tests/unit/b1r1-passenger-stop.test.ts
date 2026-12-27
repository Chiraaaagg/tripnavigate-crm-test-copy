import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingCommandError } from '@/modules/fulfilment/commands';
import { ERROR_TEXT, PASSENGER_STOP_TEXT } from '@/modules/fulfilment/contracts';
import { FIELD } from '@/modules/fulfilment/forms';

/**
 * Batch 1 release 1: a passenger save that the database refuses in a change
 * or in a returned-booking fix is answered with its own sentence at the
 * passenger name, through each of the three save actions. Fake RPC client,
 * synthetic ids and names only.
 */

const gate = vi.fn();
const rpc = vi.fn();

vi.mock('@/modules/identity/server/session', () => ({ requireStaff: () => gate(), staffForAction: () => gate(), SESSION_ENDED: Symbol('session_ended') }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock('@/lib/supabase/admin', () => ({ createSupabaseAdminClient: () => ({}) }));

const { passengerStopFailure } = await import('@/modules/fulfilment/server/passenger-stop');
const bookForm = await import('@/modules/fulfilment/server/book-form-actions');
const bookNow = await import('@/modules/fulfilment/server/book-now-actions');
const intake = await import('@/modules/fulfilment/server/intake-actions');

const DEAL = 'd0000000-0000-4000-8000-000000000001';
const VERSION = '11111111-1111-4111-8111-111111111111';

const FORM_READ = {
  dealId: DEAL,
  canEdit: true,
  canConfirm: true,
  serviceItemsEnabled: true,
  visaPassportTasksEnabled: false,
  dealNotActive: false,
  version: { versionId: VERSION, versionNo: 2, status: 'draft', serviceType: 'package', rowVersion: 6, contentHash: 'c'.repeat(64), updatedAt: '2026-10-11T08:31:00Z', updatedByName: 'Synthetic Sales', confirmedAt: null },
  trip: { destination: null, scope: null, start: null, end: null },
  contacts: null,
  billing: { status: 'none', prefillSource: null, rowVersion: 0 },
  travellers: [],
  items: [],
  evidence: [],
};

function refuse(error: { code: string; message: string; hint?: string }) {
  rpc.mockImplementation(async (fn: string) => (fn === 'deal_travellers_save' ? { data: null, error } : { data: fn === 'booking_form_get' ? FORM_READ : null, error: null }));
}

const post = () => {
  const fd = new FormData();
  for (const [k, v] of Object.entries({ dealId: DEAL, versionId: VERSION, rowVersion: '6', travellerName: 'Synthetic Passenger', travellerType: 'adult' })) fd.set(k, v);
  return fd;
};

const SAVES = [
  ['saveBookingTravellersAction', () => bookForm.saveBookingTravellersAction(null, post())],
  ['saveBookTravellersAction', () => bookNow.saveBookTravellersAction(null, post())],
  ['saveTravellersAction', () => intake.saveTravellersAction(null, post())],
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  gate.mockResolvedValue({ userId: DEAL, supabase: { rpc, from: () => ({}) }, access: { userId: DEAL, memberships: [], rolePermissions: [], grants: [] } });
});

describe('passengerStopFailure', () => {
  const locked = (hintKeys: string[]) => new BookingCommandError('deal_travellers_save', 'traveller_identity_locked', '55000', hintKeys);

  it.each(['change_draft', 'fix_draft'] as const)('%s: its sentence, at the passenger name', (draft) => {
    expect(passengerStopFailure(locked([draft]))).toEqual({ ok: false, code: 'traveller_identity_locked', message: PASSENGER_STOP_TEXT[draft], fields: [FIELD.travellerName] });
  });

  it('any other error is left to the caller', () => {
    expect(passengerStopFailure(locked([]))).toBeNull();
    expect(passengerStopFailure(locked(['traveller']))).toBeNull();
    expect(passengerStopFailure(new BookingCommandError('deal_travellers_save', 'invalid_input', '22023', ['change_draft']))).toBeNull();
    expect(passengerStopFailure(new Error('change_draft'))).toBeNull();
    expect(passengerStopFailure(null)).toBeNull();
  });

  it('the sentences are the approved words', () => {
    expect(PASSENGER_STOP_TEXT.change_draft).toBe(
      'Renaming or removing a passenger in a change is not available yet. Put the name back as it was, or reload the page. You can still add a passenger and edit the other details. Nothing was saved.',
    );
    expect(PASSENGER_STOP_TEXT.fix_draft).toBe(
      'Removing a passenger here is not available yet. Set the number of passengers back and reload the page. You can correct a name or add a passenger. Nothing was saved.',
    );
  });
});

describe.each(SAVES)('%s', (_name, save) => {
  it.each(['change_draft', 'fix_draft'] as const)('the database refusal with %s shows its sentence', async (draft) => {
    refuse({ code: '55000', message: 'traveller_identity_locked', hint: draft });
    expect(await save()).toEqual({ ok: false, code: 'traveller_identity_locked', message: PASSENGER_STOP_TEXT[draft], fields: [FIELD.travellerName] });
    expect(rpc.mock.calls.filter(([fn]) => fn === 'deal_travellers_save')).toHaveLength(1);
  });

  it('the same refusal without a draft keeps the earlier sentence', async () => {
    refuse({ code: '55000', message: 'traveller_identity_locked' });
    expect(await save()).toMatchObject({ ok: false, code: 'traveller_identity_locked', message: ERROR_TEXT.traveller_identity_locked });
  });
});
