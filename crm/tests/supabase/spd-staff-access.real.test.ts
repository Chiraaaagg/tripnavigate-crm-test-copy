import type { SupabaseClient } from '@supabase/supabase-js';
import { afterAll, describe, expect, it } from 'vitest';
import { parseStaffAccess } from '@/modules/identity/session-policy';
import { FIXTURE_EMAILS, FIXTURE_USERS } from '../helpers/db';
import { createRealStack, resolveRealStackEnv, waitPastBarrierSecond } from '../helpers/real-stack';

/**
 * Speed work part B: public.my_staff_access() through the real Auth server and
 * Data API, against the eight calls it replaces (copied from the former access
 * check), with real tokens. The full matrix of people and states is in
 * tests/db/spd-staff-access.test.ts.
 *
 * Uses only people that the recovery suite does not deactivate or block. The
 * sign-out test ends with a new sign-in, so the person stays usable.
 */

const env = resolveRealStackEnv();
const stack = env ? createRealStack(env) : null;
afterAll(async () => {
  await stack?.cleanup();
});

async function eightCalls(client: SupabaseClient, userId: string) {
  const [session, profile, memberships, branches, legalEntities, roles, rolePermissions, accessGrants] = await Promise.all([
    client.rpc('my_session_status'),
    client.from('staff_profiles').select('display_name, work_email, status').eq('user_id', userId).maybeSingle(),
    client.from('memberships').select('legal_entity_id, branch_id, role_code').eq('user_id', userId).eq('status', 'active'),
    client.from('branches').select('id, name, is_head_office'),
    client.from('legal_entities').select('id, legal_name'),
    client.from('roles').select('code, name'),
    client.from('role_permissions').select('role_code, permission_code, scope'),
    client
      .from('access_grants')
      .select('permission_code, legal_entity_id, branch_id, starts_at, expires_at')
      .eq('user_id', userId)
      .is('revoked_at', null),
  ]);
  const parts = { session, profile, memberships, branches, legalEntities, roles, rolePermissions, accessGrants };
  for (const [name, part] of Object.entries(parts)) expect(part.error, name).toBeNull();
  return { userId, ...Object.fromEntries(Object.entries(parts).map(([name, part]) => [name, part.data])) };
}

/** Rows have no promised order in either version; compare them sorted. */
function sorted(value: Record<string, unknown>): Record<string, unknown> {
  const key = (row: object) => JSON.stringify(Object.entries(row).sort(([a], [b]) => a.localeCompare(b)));
  return Object.fromEntries(
    Object.entries(value).map(([name, part]) => [name, Array.isArray(part) ? [...part].sort((a, b) => key(a).localeCompare(key(b))) : part]),
  );
}

describe.skipIf(!stack)('my_staff_access over the real Data API', () => {
  it.each(['salesDelhiA', 'purchaseJodhpur', 'accountsJodhpur', 'adminJodhpur'] as const)('%s: one call equals the eight calls', async (name) => {
    const userId = FIXTURE_USERS[name];
    const { client } = await stack!.signInAal2(FIXTURE_EMAILS[name], userId);
    const { data, error } = await client.rpc('my_staff_access');
    expect(error).toBeNull();
    expect(sorted(data)).toEqual(sorted(await eightCalls(client, userId)));
    const parsed = parseStaffAccess(data, userId);
    expect(parsed?.session.state).toBe('ok');
    expect(parsed?.own?.memberships.length).toBeGreaterThan(0);
    expect(parsed?.lists).not.toBeNull();
  });

  it('password only: no access lists; not signed in: refused', async () => {
    const { client } = await stack!.signIn(FIXTURE_EMAILS.salesDelhiA);
    const { data, error } = await client.rpc('my_staff_access');
    expect(error).toBeNull();
    expect(Object.keys(data).sort()).toEqual(['session', 'userId']);
    expect(data.session.state).toBe('mfa_required');
    expect((await stack!.anon().rpc('my_staff_access')).error).not.toBeNull();
  });

  it('a copied token is refused at the next call after "sign out of all devices"', async () => {
    const email = FIXTURE_EMAILS.accountsJodhpur;
    const userId = FIXTURE_USERS.accountsJodhpur;
    const { client, session } = await stack!.signInAal2(email, userId);
    const copied = stack!.withToken(session.access_token);
    expect((await copied.rpc('my_staff_access')).data.session.state).toBe('ok');
    expect((await client.rpc('revoke_my_sessions')).error).toBeNull();
    const after = (await copied.rpc('my_staff_access')).data;
    expect(after.session.state).toBe('session_revoked');
    expect(Object.keys(after).sort()).toEqual(['session', 'userId']);

    await waitPastBarrierSecond();
    const next = await stack!.signInAal2(email, userId);
    expect((await next.client.rpc('my_staff_access')).data.session.state).toBe('ok');
  });
});
