import { beforeEach, describe, expect, it, vi } from 'vitest';

/*
 * Staff walkthrough, plan 5.3 ("one small read per sign-in for people with
 * unfinished tours, none afterwards"): the remembered "nothing to show"
 * cookie (src/modules/walkthrough/server/quiet.ts) and its route
 * (POST /api/walkthrough/quiet). The cookie holds only 'off' or 'none' and a
 * one-way tag of the tour set and the sign-in: no name, e-mail, user id or
 * role; another sign-in or a changed tour makes it count for nothing. The
 * route needs a valid session and the page's own origin. Synthetic values only.
 */

const requestCookies = new Map<string, string>();
const cookieSets: Array<{ name: string; value: string; options: Record<string, unknown> }> = [];
const getClaims = vi.fn();
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => (requestCookies.has(name) ? { name, value: requestCookies.get(name)! } : undefined),
    set: (name: string, value: string, options: Record<string, unknown>) => cookieSets.push({ name, value, options }),
    delete: (name: string) => requestCookies.delete(name),
  }),
}));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: async () => ({ auth: { getClaims: () => getClaims() } }) }));
vi.mock('@/lib/config', async (importOriginal) => {
  const original = await importOriginal<typeof import('@/lib/config')>();
  const config = original.parseAppConfig({
    APP_ENV: 'local',
    NEXT_PUBLIC_SUPABASE_URL: 'http://127.0.0.1:54321',
    NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY: 'sb_publishable_example_not_a_secret',
    NEXT_PUBLIC_SITE_URL: 'https://crm.example.test',
  });
  return { ...original, getAppConfig: () => config };
});

const {
  TOUR_SET,
  WALKTHROUGH_QUIET_COOKIE,
  forgetWalkthroughQuiet,
  isSameOrigin,
  parseQuietCookie,
  quietCookieOptions,
  quietCookieValue,
  quietResponse,
  quietRoute,
  quietTag,
  rememberedQuiet,
} = await import('@/modules/walkthrough/server/quiet');
const { TOUR_KEYS, WALKTHROUGH_QUIET_PATH } = await import('@/modules/walkthrough/contracts');
const { TOURS } = await import('@/modules/walkthrough/tours');

const SESSION = 'c0000000-0000-4000-8000-0000000000a1';
const OTHER_SESSION = 'c0000000-0000-4000-8000-0000000000a2';
const USER = 'a0000000-0000-4000-8000-000000000001';
const SITE = 'https://crm.example.test';

function post(body: string, headers: Record<string, string> = { origin: SITE, host: 'crm.example.test' }, url = `${SITE}${WALKTHROUGH_QUIET_PATH}`, method = 'POST'): Request {
  return new Request(url, { method, headers: { 'content-type': 'application/json', ...headers }, ...(method === 'POST' ? { body } : {}) });
}

beforeEach(() => {
  requestCookies.clear();
  cookieSets.length = 0;
  getClaims.mockReset();
});

describe('the cookie value', () => {
  it('holds only the word and a 22-character one-way tag (no session id, user id, e-mail or role)', () => {
    const value = quietCookieValue('none', SESSION);
    expect(value).toMatch(/^none\.[A-Za-z0-9_-]{22}$/);
    expect(quietCookieValue('off', SESSION)).toMatch(/^off\.[A-Za-z0-9_-]{22}$/);
    for (const secret of [SESSION, SESSION.slice(0, 8), USER, 'sales', 'example.test']) expect(value).not.toContain(secret);
  });

  it('the tag follows the sign-in and the tour set', () => {
    expect(quietTag(SESSION)).toBe(quietTag(SESSION));
    expect(quietTag(SESSION)).not.toBe(quietTag(OTHER_SESSION));
    expect(quietTag(SESSION, 'everyone:2')).not.toBe(quietTag(SESSION));
    // Every tour's key and version is in the tour set, so any version bump changes it.
    for (const k of TOUR_KEYS) expect(TOUR_SET).toContain(`${k}:${TOURS[k].version}`);
  });

  it('counts for this sign-in and this tour set only', () => {
    expect(parseQuietCookie(quietCookieValue('none', SESSION), SESSION)).toBe('none');
    expect(parseQuietCookie(quietCookieValue('off', SESSION), SESSION)).toBe('off');
    // A new sign-in: a tour put off with "later" is offered again.
    expect(parseQuietCookie(quietCookieValue('none', SESSION), OTHER_SESSION)).toBeNull();
    // A changed tour (version bump in a new release): read again, so it shows once more.
    expect(parseQuietCookie(quietCookieValue('none', SESSION, 'everyone:1'), SESSION)).toBeNull();
    for (const raw of [undefined, '', 'none', 'none.', 'later.' + quietTag(SESSION), `none.${quietTag(SESSION)}x`, `NONE.${quietTag(SESSION)}`]) {
      expect(parseQuietCookie(raw, SESSION), String(raw)).toBeNull();
    }
    expect(parseQuietCookie(quietCookieValue('none', SESSION), undefined)).toBeNull();
  });

  it('HttpOnly, SameSite=Lax, path /, Secure on https sites, no expiry (gone with the browser session)', () => {
    expect(quietCookieOptions(SITE)).toEqual({ httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    expect(quietCookieOptions('http://127.0.0.1:3000')).toEqual({ httpOnly: true, secure: false, sameSite: 'lax', path: '/' });
  });
});

describe('the frame reads it (layout.tsx), never throws', () => {
  it('answers the remembered word for this sign-in, else null', async () => {
    expect(await rememberedQuiet(SESSION)).toBeNull();
    requestCookies.set(WALKTHROUGH_QUIET_COOKIE, quietCookieValue('none', SESSION));
    expect(await rememberedQuiet(SESSION)).toBe('none');
    expect(await rememberedQuiet(OTHER_SESSION)).toBeNull();
    expect(await rememberedQuiet(undefined)).toBeNull();
    requestCookies.set(WALKTHROUGH_QUIET_COOKIE, quietCookieValue('off', SESSION));
    expect(await rememberedQuiet(SESSION)).toBe('off');
  });

  it('sign-out removes it', async () => {
    requestCookies.set(WALKTHROUGH_QUIET_COOKIE, quietCookieValue('none', SESSION));
    await forgetWalkthroughQuiet();
    expect(requestCookies.has(WALKTHROUGH_QUIET_COOKIE)).toBe(false);
  });
});

describe('POST /api/walkthrough/quiet', () => {
  const deps = () => ({ sessionId: SESSION as string | null, siteUrl: SITE, setCookie: (name: string, value: string, options: Record<string, unknown>) => cookieSets.push({ name, value, options }) });

  it('stores the word for this sign-in: 204, never cached', async () => {
    const res = await quietResponse(post('{"state":"none"}'), deps());
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(cookieSets).toEqual([{ name: 'tn_walkthrough', value: quietCookieValue('none', SESSION), options: { httpOnly: true, secure: true, sameSite: 'lax', path: '/' } }]);
  });

  it('refuses without a session (401), from another site (403), and anything but {"state":"off"|"none"} (400); stores nothing', async () => {
    expect((await quietResponse(post('{"state":"none"}'), { ...deps(), sessionId: null })).status).toBe(401);
    expect((await quietResponse(post('{"state":"none"}', { origin: 'https://evil.example', host: 'crm.example.test' }), deps())).status).toBe(403);
    expect((await quietResponse(post('{"state":"none"}', { 'sec-fetch-site': 'cross-site', host: 'crm.example.test' }), deps())).status).toBe(403);
    for (const body of ['', 'none', '{}', '{"state":"later"}', '{"state":"none","userId":"x"}', `{"state":"none","pad":"${'x'.repeat(120)}"}`, '[]']) {
      expect((await quietResponse(post(body), deps())).status, body).toBe(400);
    }
    expect((await quietResponse(post('', {}, undefined, 'GET'), deps())).status).toBe(405);
    expect(cookieSets).toEqual([]);
  });

  it('same origin: the Origin host must be this host (or the forwarded host)', () => {
    expect(isSameOrigin(post('{}'))).toBe(true);
    expect(isSameOrigin(post('{}', { origin: 'https://crm.example.test', host: 'internal:3000', 'x-forwarded-host': 'crm.example.test' }, 'http://internal:3000/api/walkthrough/quiet'))).toBe(true);
    expect(isSameOrigin(post('{}', { origin: 'https://crm.example.test.evil.example', host: 'crm.example.test' }))).toBe(false);
    expect(isSameOrigin(post('{}', { origin: 'null', host: 'crm.example.test' }))).toBe(false);
    expect(isSameOrigin(post('{}', { host: 'crm.example.test', 'sec-fetch-site': 'same-origin' }))).toBe(true);
  });

  it('the route takes the session id from the verified claims only', async () => {
    getClaims.mockResolvedValue({ data: { claims: { sub: USER, session_id: SESSION } } });
    expect((await quietRoute(post('{"state":"off"}'))).status).toBe(204);
    expect(cookieSets.map((c) => c.value)).toEqual([quietCookieValue('off', SESSION)]);
    for (const claims of [null, { sub: USER }, { session_id: SESSION }, { sub: USER, session_id: 7 }]) {
      getClaims.mockResolvedValue({ data: claims ? { claims } : null });
      expect((await quietRoute(post('{"state":"none"}'))).status, JSON.stringify(claims)).toBe(401);
    }
    getClaims.mockRejectedValue(new Error('network'));
    expect((await quietRoute(post('{"state":"none"}'))).status).toBe(401);
    expect(cookieSets).toHaveLength(1);
  });
});
