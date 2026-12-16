import 'server-only';
import { createHash } from 'node:crypto';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { getAppConfig } from '@/lib/config';
import { authCookieOptions } from '@/lib/supabase/cookie-options';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { TOUR_KEYS, WALKTHROUGH_QUIET, type WalkthroughQuiet } from '../contracts';
import { TOURS } from '../tours';

/*
 * Plan 5.3: "One small read per sign-in for people with unfinished tours,
 * none afterwards (the frame caches 'nothing to show' for the session)."
 *
 * Once the walkthrough read says there is nothing to show (switch Off, or On
 * with no tour left to show by itself), the frame posts that word to
 * POST /api/walkthrough/quiet (contracts.ts WALKTHROUGH_QUIET_PATH). This
 * stores it in one cookie, and the frame (app/app/layout.tsx) then skips the
 * walkthrough_state read for the rest of the sign-in.
 *
 * The cookie holds only 'off' or 'none' and a one-way tag (SHA-256) of the
 * tour set (every tour's key and version) and the sign-in (the session id of
 * the verified claims). No name, e-mail, user id or role. The tag makes the
 * cookie count for nothing after a new sign-in (so a tour put off with
 * "later" is offered again at the next sign-in) and after any tour version
 * changes. Signing out removes it. HttpOnly, SameSite=Lax, Secure on https
 * sites (the auth cookie's own options), no expiry (gone with the browser
 * session).
 *
 * What the browser can do with it: hide its own person's tours for this
 * sign-in, nothing more. The route needs a valid session (SameSite=Lax keeps
 * other sites from posting with it) and a same-origin request.
 */

export const WALKTHROUGH_QUIET_COOKIE = 'tn_walkthrough';

/** Every tour's key and version: a changed tour makes a remembered "nothing to show" count for nothing. */
export const TOUR_SET = TOUR_KEYS.map((k) => `${k}:${TOURS[k].version}`).join(',');

/** One-way tag of the tour set and the sign-in (22 base64url characters). */
export function quietTag(sessionId: string, tourSet: string = TOUR_SET): string {
  return createHash('sha256').update(`tripnavigate.walkthrough|${tourSet}|${sessionId}`).digest('base64url').slice(0, 22);
}

export function quietCookieValue(state: WalkthroughQuiet, sessionId: string, tourSet: string = TOUR_SET): string {
  return `${state}.${quietTag(sessionId, tourSet)}`;
}

const VALUE = /^(off|none)\.([A-Za-z0-9_-]{22})$/;

/** The remembered word, or null when the cookie is absent, unreadable, from another sign-in or from an older tour set. */
export function parseQuietCookie(raw: string | undefined, sessionId: string | undefined, tourSet: string = TOUR_SET): WalkthroughQuiet | null {
  if (!raw || !sessionId) return null;
  const match = VALUE.exec(raw);
  if (!match || match[2] !== quietTag(sessionId, tourSet)) return null;
  return match[1] as WalkthroughQuiet;
}

/** HttpOnly, SameSite=Lax, path /, Secure exactly when the auth cookie is (https sites); no expiry (a browser-session cookie). */
export function quietCookieOptions(siteUrl: string): { httpOnly: true; secure: boolean; sameSite: 'lax'; path: '/' } {
  return { httpOnly: true, secure: Boolean(authCookieOptions(siteUrl).secure), sameSite: 'lax', path: '/' };
}

/** For the frame (layout.tsx): what this sign-in remembers; null = read as usual. Never throws. */
export async function rememberedQuiet(sessionId: string | undefined): Promise<WalkthroughQuiet | null> {
  if (!sessionId) return null;
  try {
    return parseQuietCookie((await cookies()).get(WALKTHROUGH_QUIET_COOKIE)?.value, sessionId);
  } catch {
    return null;
  }
}

/** Sign-out: removes the cookie (the tag already ignores it after a new sign-in). Never throws. */
export async function forgetWalkthroughQuiet(): Promise<void> {
  try {
    (await cookies()).delete(WALKTHROUGH_QUIET_COOKIE);
  } catch {
    // Nothing to remove, or no cookie store here.
  }
}

const BodySchema = z.strictObject({ state: z.enum(WALKTHROUGH_QUIET) });
const HEADERS = { 'Cache-Control': 'no-store', 'Content-Type': 'application/json; charset=utf-8' } as const;
const MAX_BODY = 100;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: HEADERS });
}

/** The page's own origin only: Origin (when sent) must name this host; otherwise the browser must not say cross-site. */
export function isSameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return request.headers.get('sec-fetch-site') !== 'cross-site';
  try {
    const host = new URL(origin).host;
    const hosts = [request.headers.get('x-forwarded-host')?.split(',')[0]?.trim(), request.headers.get('host'), new URL(request.url).host];
    return hosts.some((h) => !!h && h === host);
  } catch {
    return false;
  }
}

export interface QuietRouteDeps {
  /** session_id of the verified claims; null without a valid session. */
  sessionId: string | null;
  siteUrl: string;
  setCookie: (name: string, value: string, options: ReturnType<typeof quietCookieOptions>) => void;
}

/**
 * POST /api/walkthrough/quiet {"state":"off"|"none"}. Pure (unit-tested with fakes).
 * 204 stored; 403 not same-origin; 401 no session; 400 anything else. Never cached.
 */
export async function quietResponse(request: Request, deps: QuietRouteDeps): Promise<Response> {
  if (request.method !== 'POST') return json(405, { error: 'method' });
  if (!isSameOrigin(request)) return json(403, { error: 'origin' });
  if (!deps.sessionId) return json(401, { error: 'session' });
  let body: unknown;
  try {
    const text = await request.text();
    if (text.length > MAX_BODY) return json(400, { error: 'invalid_input' });
    body = JSON.parse(text);
  } catch {
    return json(400, { error: 'invalid_input' });
  }
  const parsed = BodySchema.safeParse(body);
  if (!parsed.success) return json(400, { error: 'invalid_input' });
  deps.setCookie(WALKTHROUGH_QUIET_COOKIE, quietCookieValue(parsed.data.state, deps.sessionId), quietCookieOptions(deps.siteUrl));
  return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
}

/** The session id of the verified claims (getClaims verifies signature and expiry), or null. */
async function verifiedSessionId(): Promise<string | null> {
  try {
    const supabase = await createSupabaseServerClient();
    const { data } = await supabase.auth.getClaims();
    const claims = data?.claims as { sub?: string; session_id?: unknown } | undefined;
    return claims?.sub && typeof claims.session_id === 'string' && claims.session_id ? claims.session_id : null;
  } catch {
    return null;
  }
}

/** Route handler body (app/api/walkthrough/quiet/route.ts). */
export async function quietRoute(request: Request): Promise<Response> {
  const store = await cookies();
  return quietResponse(request, {
    sessionId: await verifiedSessionId(),
    siteUrl: getAppConfig().siteUrl,
    setCookie: (name, value, options) => store.set(name, value, options),
  });
}
