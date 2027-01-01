import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Speed work part B: the staff access check in one call (public.my_staff_access).
 * The staff context built from the one answer, the branch list shared with the
 * Deals and Leads lists, and the fail-closed reading of the answer. The
 * decisions themselves are covered by br-staff-for-action.test.ts.
 */

const USER = 'a0000000-0000-4000-8000-000000000001';
const OTHER = 'a0000000-0000-4000-8000-000000000002';

const rpc = vi.fn();
const branchReads = vi.fn();
let signedInAs = USER;

/** A new client object each time, as createSupabaseServerClient() makes one. */
const newClient = () => ({
  rpc,
  from: (table: string) => ({ select: async (columns: string) => branchReads(table, columns) }),
  auth: { getClaims: async () => ({ data: { claims: { sub: signedInAs, aal: 'aal2' } } }) },
});

vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: async () => newClient() }));
vi.mock('next/headers', () => ({ cookies: async () => ({ getAll: () => [{ name: 'sb-ref-auth-token', value: 'x' }] }) }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
  },
}));
vi.mock('react', async (orig) => ({ ...(await orig<typeof import('react')>()), cache: <T,>(fn: T) => fn }));

const { requireStaff, visibleBranches } = await import('@/modules/identity/server/session');
const { parseStaffAccess } = await import('@/modules/identity/session-policy');

const HOUR = 3_600_000;
const at = (offset: number) => new Date(Date.now() + offset).toISOString();

const answer = (userId = USER, branchName = 'Delhi') => ({
  userId,
  session: { state: 'ok', sessionMaxAgeSeconds: 43200, policyStatus: 'proposed' },
  profile: { display_name: 'Synthetic Person', work_email: 'person@example.test', status: 'active' },
  memberships: [
    { legal_entity_id: 'e1', branch_id: 'b1', role_code: 'sales' },
    { legal_entity_id: 'e1', branch_id: 'b9', role_code: 'unlisted' },
  ],
  branches: [{ id: 'b1', name: branchName, is_head_office: true }],
  legalEntities: [{ id: 'e1', legal_name: 'Synthetic Entity' }],
  roles: [{ code: 'sales', name: 'Sales' }],
  rolePermissions: [{ role_code: 'sales', permission_code: 'deal.read', scope: 'own' }],
  accessGrants: [
    { permission_code: 'deal.read', legal_entity_id: 'e1', branch_id: null, starts_at: at(-HOUR), expires_at: null },
    { permission_code: 'deal.read', legal_entity_id: 'e1', branch_id: 'b1', starts_at: at(-HOUR), expires_at: at(HOUR) },
    { permission_code: 'expired', legal_entity_id: 'e1', branch_id: 'b1', starts_at: at(-2 * HOUR), expires_at: at(-HOUR) },
    { permission_code: 'not.started', legal_entity_id: 'e1', branch_id: 'b1', starts_at: at(HOUR), expires_at: null },
  ],
});

beforeEach(() => {
  vi.clearAllMocks();
  signedInAs = USER;
  rpc.mockResolvedValue({ data: answer(), error: null });
  branchReads.mockResolvedValue({ data: [{ id: 'b7', name: 'Read from the table', is_head_office: false }], error: null });
});

describe('requireStaff builds the staff context from the one answer', () => {
  it('names, memberships, permissions and only the grants in force', async () => {
    const { supabase, ...staff } = await requireStaff();
    expect(supabase).toBeDefined();
    expect(staff).toEqual({
      userId: USER,
      email: 'person@example.test',
      displayName: 'Synthetic Person',
      memberships: [
        { legalEntityId: 'e1', legalEntityName: 'Synthetic Entity', branchId: 'b1', branchName: 'Delhi', isHeadOffice: true, roleCode: 'sales', roleName: 'Sales' },
        { legalEntityId: 'e1', legalEntityName: 'Synthetic Entity', branchId: 'b9', branchName: 'Branch not known', isHeadOffice: false, roleCode: 'unlisted', roleName: 'unlisted' },
      ],
      access: {
        userId: USER,
        memberships: [
          { legalEntityId: 'e1', branchId: 'b1', roleCode: 'sales' },
          { legalEntityId: 'e1', branchId: 'b9', roleCode: 'unlisted' },
        ],
        rolePermissions: [{ roleCode: 'sales', permissionCode: 'deal.read', scope: 'own' }],
        grants: [
          { permissionCode: 'deal.read', legalEntityId: 'e1', branchId: null },
          { permissionCode: 'deal.read', legalEntityId: 'e1', branchId: 'b1' },
        ],
      },
    });
    expect(rpc.mock.calls).toEqual([['my_staff_access']]);
  });
});

describe('visibleBranches', () => {
  it('gives the list loaders the branches of the access check, without another read', async () => {
    const staff = await requireStaff();
    expect(await visibleBranches(staff.supabase)).toEqual({ data: [{ id: 'b1', name: 'Delhi', is_head_office: true }], error: null });
    expect(branchReads).not.toHaveBeenCalled();
  });

  it('keeps two requests apart, also for two people at once', async () => {
    const first = await requireStaff();
    signedInAs = OTHER;
    rpc.mockResolvedValue({ data: answer(OTHER, 'Ahmedabad'), error: null });
    const second = await requireStaff();
    expect((await visibleBranches(first.supabase)).data?.[0]?.name).toBe('Delhi');
    expect((await visibleBranches(second.supabase)).data?.[0]?.name).toBe('Ahmedabad');
  });

  it('reads the table for a client that did not pass the access check', async () => {
    await requireStaff();
    const unchecked = newClient() as unknown as Parameters<typeof visibleBranches>[0];
    expect((await visibleBranches(unchecked)).data?.[0]?.name).toBe('Read from the table');
    expect(branchReads).toHaveBeenCalledWith('branches', 'id, name, is_head_office');
  });
});

describe('parseStaffAccess fails closed', () => {
  it('refuses anything that is not an answer for this person', () => {
    for (const raw of [null, undefined, 'ok', 1, [], {}, { ...answer(), userId: OTHER }, { ...answer(), userId: null }, { ...answer(), session: undefined }]) {
      expect(parseStaffAccess(raw, USER)).toBeNull();
    }
  });

  it('a state other than ok carries no access', () => {
    const parsed = parseStaffAccess({ userId: USER, session: { ...answer().session, state: 'session_revoked' } }, USER);
    expect(parsed).toEqual({ session: expect.objectContaining({ state: 'session_revoked' }), own: null, lists: null });
  });

  it.each([
    ['expires_at', ''],
    ['expires_at', undefined],
    ['starts_at', ''],
    ['starts_at', null],
  ])('a grant whose %s is %j is an error, not a grant without a limit', (field, value) => {
    const [grant] = answer().accessGrants;
    const parsed = parseStaffAccess({ ...answer(), accessGrants: [{ ...grant, [field]: value }] }, USER);
    expect(parsed?.lists).toBeNull();
  });

  it('a grant with expires_at null has no end date', () => {
    expect(parseStaffAccess(answer(), USER)?.lists?.accessGrants[0]?.expires_at).toBeNull();
  });

  it('a profile without a row is null, not an error; an unknown scope is an error', () => {
    expect(parseStaffAccess({ ...answer(), profile: null }, USER)?.own).toEqual({ profile: null, memberships: answer().memberships });
    const odd = { ...answer(), rolePermissions: [{ role_code: 'sales', permission_code: 'deal.read', scope: 'everything' }] };
    expect(parseStaffAccess(odd, USER)?.lists).toBeNull();
  });
});
