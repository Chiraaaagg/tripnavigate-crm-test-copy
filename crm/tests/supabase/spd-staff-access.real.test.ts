import { createServerClient } from '@supabase/ssr';
import type { Session, SupabaseClient } from '@supabase/supabase-js';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
 *
 * The unit tests replace React's cache(), so that one page asks only once is
 * counted here, on the running production build.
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

/** The session cookies the app itself would set for this session, as a Cookie header. */
async function sessionCookies(session: Session): Promise<string> {
  const jar = new Map<string, string>();
  const client = createServerClient(env!.url, env!.publishableKey, {
    cookies: {
      getAll: () => [...jar].map(([name, value]) => ({ name, value })),
      setAll: (all) => {
        for (const { name, value } of all) {
          if (value) jar.set(name, value);
          else jar.delete(name);
        }
      },
    },
  });
  const { error } = await client.auth.setSession(session);
  if (error) throw error;
  expect(jar.size, 'session cookies were set').toBeGreaterThan(0);
  return [...jar].map(([name, value]) => `${name}=${value}`).join('; ');
}

describe.skipIf(!stack)('one page render makes one access call (running app)', () => {
  let db: pg.Client;
  beforeAll(async () => {
    const url = process.env.TEST_DATABASE_URL?.trim() ?? '';
    if (!['localhost', '127.0.0.1'].includes(new URL(url).hostname)) throw new Error('local database only');
    db = new pg.Client({ connectionString: url });
    await db.connect();
    await db.query('create extension if not exists pg_stat_statements with schema extensions');
  });
  afterAll(async () => {
    await db?.end();
  });

  /** Data API calls of one database function so far. */
  async function callsOf(fn: string): Promise<number> {
    const { rows } = await db.query<{ n: string }>(
      `select coalesce(sum(calls), 0)::text as n from extensions.pg_stat_statements
        where query ilike '%"' || $1 || '"%' and query not ilike '%pg_stat_statements%'`, [fn]);
    return Number(rows[0]!.n);
  }

  it.each(['/app', '/app/deals'])('%s', async (path) => {
    const { client, session } = await stack!.signInAal2(FIXTURE_EMAILS.salesDelhiA, FIXTURE_USERS.salesDelhiA);

    // The counter itself works: one direct call counts as one.
    const start = await callsOf('my_staff_access');
    expect((await client.rpc('my_staff_access')).error).toBeNull();
    expect(await callsOf('my_staff_access'), 'the call counter counts').toBe(start + 1);

    const cookie = await sessionCookies(session);
    const before = await callsOf('my_staff_access');
    const page = await fetch(new URL(path, env!.appBaseUrl), { headers: { cookie }, redirect: 'manual' });
    const html = await page.text(); // to the end: the page streams
    expect(page.status).toBe(200);
    expect(html).toContain('</html>');
    expect(await callsOf('my_staff_access')).toBe(before + 1);
  });
});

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
