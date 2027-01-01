import { createServerClient } from '@supabase/ssr';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

/**
 * Speed work part B: the proxy and the access check verify each token with the
 * project's PUBLIC signing keys. Within one loaded copy of the installed auth
 * library, all clients of the project share those keys for 10 minutes, so the
 * app adds no key store of its own. Limits: another loaded copy (a second
 * server instance, or a separate bundle in the same one) has its own keys, and
 * clients that start together before the first answer each fetch them. These
 * tests pin what the app relies on, so a library update that changes it is
 * noticed. Every token is still verified.
 */

const b64 = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)).toString('base64url');

interface SigningKey {
  privateKey: CryptoKey;
  jwk: JsonWebKey & { kid: string };
}

async function signingKey(kid: string): Promise<SigningKey> {
  const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
  return { privateKey: pair.privateKey, jwk: { ...jwk, kid, alg: 'ES256', use: 'sig', key_ops: ['verify'] } };
}

async function token(key: SigningKey, sub: string): Promise<string> {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const body = `${b64({ alg: 'ES256', typ: 'JWT', kid: key.jwk.kid })}.${b64({ sub, role: 'authenticated', aal: 'aal2', exp })}`;
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key.privateKey, new TextEncoder().encode(body));
  return `${body}.${Buffer.from(signature).toString('base64url')}`;
}

let keyA: SigningKey;
let keyB: SigningKey;
beforeAll(async () => {
  [keyA, keyB] = await Promise.all([signingKey('key-a'), signingKey('key-b')]);
});
afterEach(() => {
  vi.useRealTimers();
});

/** One synthetic project: every call to client() is a new client, as the app makes one per request. */
function project(name: string) {
  const requested: string[] = [];
  const published = { keys: [keyA.jwk] as Array<SigningKey['jwk']>, down: false };
  const fetchKeys = async (input: RequestInfo | URL) => {
    requested.push(new URL(String(input)).pathname);
    if (published.down) return new Response('{}', { status: 500, headers: { 'content-type': 'application/json' } });
    return new Response(JSON.stringify({ keys: published.keys }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const client = () =>
    createServerClient(`https://${name}.example.test`, 'sb_publishable_example_not_a_secret', {
      cookies: { getAll: () => [], setAll: () => {} },
      global: { fetch: fetchKeys as typeof fetch },
    });
  return { client, requested, published };
}

const KEYS = '/auth/v1/.well-known/jwks.json';

describe('public signing keys in the installed auth library', () => {
  it('once fetched, serve every later client of this library copy, and each token is still checked', async () => {
    const p = project('spd-shared');
    for (const sub of ['one', 'two', 'three']) {
      const { data } = await p.client().auth.getClaims(await token(keyA, sub));
      expect(data?.claims.sub).toBe(sub);
    }
    expect(p.requested).toEqual([KEYS]);

    const good = await token(keyA, 'one');
    const [header, , signature] = good.split('.');
    const forged = `${header}.${b64({ sub: 'admin', role: 'authenticated', aal: 'aal2', exp: Math.floor(Date.now() / 1000) + 3600 })}.${signature}`;
    const refused = await p.client().auth.getClaims(forged);
    expect(refused.data).toBeNull();
    expect(refused.error).not.toBeNull();
  });

  it('are fetched by each client that starts before the first answer, then no more', async () => {
    const p = project('spd-cold');
    const t = await token(keyA, 'one');
    const answers = await Promise.all([1, 2, 3].map(() => p.client().auth.getClaims(t)));
    expect(answers.map((a) => a.data?.claims.sub)).toEqual(['one', 'one', 'one']);
    expect(p.requested).toEqual([KEYS, KEYS, KEYS]);
    await p.client().auth.getClaims(t);
    expect(p.requested).toHaveLength(3);
  });

  it('are fetched again at once for an unknown key id', async () => {
    const p = project('spd-rotated');
    await p.client().auth.getClaims(await token(keyA, 'one'));
    p.published.keys = [keyB.jwk];
    expect((await p.client().auth.getClaims(await token(keyB, 'two'))).data?.claims.sub).toBe('two');
    expect(p.requested).toEqual([KEYS, KEYS]);
  });

  it('are fetched again after 10 minutes, and no answer then means no claims', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const p = project('spd-expired');
    const t = await token(keyA, 'one');
    await p.client().auth.getClaims(t);
    vi.setSystemTime(Date.now() + 9 * 60_000);
    await p.client().auth.getClaims(t);
    expect(p.requested).toHaveLength(1);
    vi.setSystemTime(Date.now() + 2 * 60_000);
    p.published.down = true;
    const late = await p.client().auth.getClaims(t).catch((error: unknown) => ({ data: null, error }));
    expect(p.requested).toHaveLength(2);
    expect(late.data).toBeNull();
  });
});
