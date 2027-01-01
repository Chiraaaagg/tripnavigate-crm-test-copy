import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Booking reliability B1-8 (lead contract C0-form): staffForAction() reaches the
 * same decision as requireStaff() for every session state. The only difference
 * is delivery: where requireStaff() redirects to sign-in or session-expired,
 * staffForAction() returns SESSION_ENDED; every other redirect and every
 * failure is identical.
 */

const rpc = vi.fn();
const getClaims = vi.fn();
const getAal = vi.fn();
const from = vi.fn();
let cookieNames: string[] = [];

const serverClient = {
  rpc,
  from,
  auth: { getClaims, mfa: { getAuthenticatorAssuranceLevel: getAal } },
};

vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: async () => serverClient }));
vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => cookieNames.map((name) => ({ name, value: 'x' })) }) }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw Object.assign(new Error(`NEXT_REDIRECT ${to}`), { redirectTo: to });
  },
}));
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }));

const { requireStaff, staffForAction, SESSION_ENDED } = await import('@/modules/identity/server/session');

const USER = 'a0000000-0000-4000-8000-000000000001';

type Outcome = { kind: 'redirect'; to: string } | { kind: 'ended' } | { kind: 'throw'; message: string } | { kind: 'staff'; userId: string; email: string; memberships: number };

async function outcome(fn: () => Promise<unknown>): Promise<Outcome> {
  try {
    const r = await fn();
    if (r === SESSION_ENDED) return { kind: 'ended' };
    const s = r as { userId: string; email: string; memberships: unknown[] };
    return { kind: 'staff', userId: s.userId, email: s.email, memberships: s.memberships.length };
  } catch (error) {
    const to = (error as { redirectTo?: string }).redirectTo;
    if (to) return { kind: 'redirect', to };
    return { kind: 'throw', message: (error as Error).message };
  }
}

const session = (state: string) => ({ state, sessionMaxAgeSeconds: 43200, policyStatus: 'proposed' });

/** Parts of the my_staff_access() answer to leave out or break; the gate must fail closed on each. */
type Broken = 'profile' | 'memberships' | 'branches' | 'legalEntities' | 'roles' | 'rolePermissions' | 'accessGrants';

function seed(opts: { claims?: boolean; cookie?: boolean; state?: string; rpcError?: string; errorWithAnswer?: string; answerFor?: string | null; factors?: number; profile?: 'active' | 'inactive' | null; memberships?: number; missing?: Broken; notAList?: Broken }) {
  cookieNames = opts.cookie === false ? [] : ['sb-ref-auth-token'];
  getClaims.mockResolvedValue({ data: opts.claims === false ? null : { claims: { sub: USER, aal: 'aal2' } } });
  getAal.mockResolvedValue({ data: { currentLevel: 'aal1', nextLevel: (opts.factors ?? 1) > 0 ? 'aal2' : 'aal1' } });
  const userId = opts.answerFor === undefined ? USER : opts.answerFor;
  const state = opts.state ?? 'ok';
  const answer: Record<string, unknown> = { userId, session: session(state) };
  if (state === 'ok') {
    Object.assign(answer, {
      profile: opts.profile === null ? null : { display_name: 'Synthetic Sales', work_email: 'sales@example.test', status: opts.profile ?? 'active' },
      memberships: Array.from({ length: opts.memberships ?? 1 }, () => ({ legal_entity_id: 'e1', branch_id: 'b1', role_code: 'sales' })),
      branches: [{ id: 'b1', name: 'Delhi', is_head_office: false }],
      legalEntities: [{ id: 'e1', legal_name: 'Synthetic Entity' }],
      roles: [{ code: 'sales', name: 'Sales' }],
      rolePermissions: [],
      accessGrants: [],
    });
  }
  if (opts.missing) delete answer[opts.missing];
  if (opts.notAList) answer[opts.notAList] = 'unexpected';
  if (opts.errorWithAnswer) {
    rpc.mockResolvedValue({ data: answer, error: { code: opts.errorWithAnswer, message: 'x' } });
    return;
  }
  rpc.mockResolvedValue(opts.rpcError ? { data: null, error: { code: opts.rpcError, message: 'x' } } : { data: answer, error: null });
}

const CASES: Array<[string, Parameters<typeof seed>[0], Outcome]> = [
  ['no claims, no cookie', { claims: false, cookie: false }, { kind: 'redirect', to: '/sign-in' }],
  ['no claims, cookie present (expired or invalid)', { claims: false, cookie: true }, { kind: 'redirect', to: '/session-expired' }],
  ['database: no_session', { state: 'no_session' }, { kind: 'redirect', to: '/sign-in' }],
  ['database: session_expired', { state: 'session_expired' }, { kind: 'redirect', to: '/session-expired' }],
  ['database: session_revoked (barrier moved)', { state: 'session_revoked' }, { kind: 'redirect', to: '/session-expired' }],
  ['database: mfa_required with a factor', { state: 'mfa_required', factors: 1 }, { kind: 'redirect', to: '/mfa/challenge' }],
  ['database: mfa_required without a factor', { state: 'mfa_required', factors: 0 }, { kind: 'redirect', to: '/mfa/enroll' }],
  ['database: recovery_pending', { state: 'recovery_pending' }, { kind: 'redirect', to: '/account-recovery' }],
  ['database: onboarding_incomplete', { state: 'onboarding_incomplete' }, { kind: 'redirect', to: '/onboarding/finish' }],
  ['database: inactive', { state: 'inactive' }, { kind: 'redirect', to: '/access-inactive' }],
  ['database: no_membership', { state: 'no_membership' }, { kind: 'redirect', to: '/access-inactive' }],
  ['access read failed (timeout)', { rpcError: '57014' }, { kind: 'throw', message: 'Could not verify your session. Please retry.' }],
  ['an error next to a complete, valid answer', { errorWithAnswer: '57014' }, { kind: 'throw', message: 'Could not verify your session. Please retry.' }],
  ['access function not installed', { rpcError: 'PGRST202' }, { kind: 'throw', message: 'Could not verify your session. Please retry.' }],
  ['unknown session state', { state: 'allowed' }, { kind: 'throw', message: 'Could not verify your session. Please retry.' }],
  ['answer for another person', { answerFor: 'a0000000-0000-4000-8000-000000000002' }, { kind: 'throw', message: 'Could not verify your session. Please retry.' }],
  ['answer without a person', { answerFor: null }, { kind: 'throw', message: 'Could not verify your session. Please retry.' }],
  ['profile missing from the answer', { missing: 'profile' }, { kind: 'throw', message: 'Could not load staff access. Please retry.' }],
  ['memberships missing from the answer', { missing: 'memberships' }, { kind: 'throw', message: 'Could not load staff access. Please retry.' }],
  ['profile inactive', { profile: 'inactive' }, { kind: 'redirect', to: '/access-inactive' }],
  ['no profile', { profile: null }, { kind: 'redirect', to: '/access-inactive' }],
  ['no active membership', { memberships: 0 }, { kind: 'redirect', to: '/access-inactive' }],
  ...(['branches', 'legalEntities', 'roles', 'rolePermissions', 'accessGrants'] as const).flatMap((part): Array<[string, Parameters<typeof seed>[0], Outcome]> => [
    [`${part} missing from the answer`, { missing: part }, { kind: 'throw', message: 'Could not load staff access. Please retry.' }],
    [`${part} not a list`, { notAList: part }, { kind: 'throw', message: 'Could not load staff access. Please retry.' }],
  ]),
  // Same order as before: an inactive person is sent away before the lists are judged.
  ['profile inactive and a list missing', { profile: 'inactive', missing: 'roles' }, { kind: 'redirect', to: '/access-inactive' }],
  ['allowed', {}, { kind: 'staff', userId: USER, email: 'sales@example.test', memberships: 1 }],
];

const ENDED = new Set(['/sign-in', '/session-expired']);

beforeEach(() => {
  vi.clearAllMocks();
});

describe('staffForAction and requireStaff reach the same decision', () => {
  it.each(CASES)('%s', async (_name, state, expected) => {
    seed(state);
    const page = await outcome(() => requireStaff());
    expect(page).toEqual(expected);
    seed(state);
    const action = await outcome(() => staffForAction());
    if (page.kind === 'redirect' && ENDED.has(page.to)) expect(action).toEqual({ kind: 'ended' });
    else expect(action).toEqual(page);
  });

  it('asks the database once and reads no table, whatever the outcome', async () => {
    for (const [, state] of CASES) {
      vi.clearAllMocks();
      seed(state);
      await outcome(() => requireStaff());
      expect(rpc.mock.calls).toEqual(state.claims === false ? [] : [['my_staff_access']]);
      expect(from).not.toHaveBeenCalled();
    }
  });

  it('remembers nothing: a refusal right after an allowed call is a refusal', async () => {
    seed({});
    expect((await outcome(() => requireStaff())).kind).toBe('staff');
    for (const state of ['session_revoked', 'session_expired', 'inactive', 'no_membership'] as const) {
      seed({ state });
      expect((await outcome(() => requireStaff())).kind).toBe('redirect');
    }
  });

  it('reads the database session decision exactly as often as requireStaff', async () => {
    seed({});
    await requireStaff();
    const pageCalls = rpc.mock.calls.length;
    rpc.mockClear();
    seed({});
    await staffForAction();
    expect(rpc.mock.calls.length).toBe(pageCalls);
    expect(rpc).toHaveBeenCalledWith('my_staff_access');
  });
});
