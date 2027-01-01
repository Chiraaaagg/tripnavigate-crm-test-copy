import { createClient } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LINK_RETRY_MS } from '@/modules/deals/live-refresh';
import { linkRetryDelay } from '@/modules/notices/live';
import { fetchNoticeInbox, fetchRealtimeSession, type RealtimeSessionAnswer } from '@/modules/notices/feed-client';
import {
  acquireRealtimeTokens,
  createRealtimeLinks,
  createRealtimeTokenSource,
  RealtimeTokenUnavailable,
  SOCKET_IDLE_CLOSE_MS,
  TOKEN_RENEW_BEFORE_MS,
  type RealtimeLinkStatus,
  type RealtimeTokenSource,
} from '@/modules/notices/realtime-link';

/**
 * Speed plan A4: the live link never joins without a valid token. These tests
 * run the REAL supabase-js / realtime-js from the lockfile against a fake
 * socket that answers like the server: a join is accepted whatever its token,
 * then a separate `system` message says whether the table subscription worked.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/** Not a real token: only its `sub` is read. */
const jwt = (sub: string, n = 0) => `synthetic.${btoa(JSON.stringify({ sub, n })).replace(/=+$/, '')}.unsigned`;
const ME = 'u1';
const JWT = jwt(ME);

type Sent = { at: number; event: string; payload: { access_token?: string } };

/**
 * A fake Realtime server; `openMs` = time to open the socket, `closeMs` = time a closing socket needs
 * (a dead network: the browser waits for the other side). `net.dead` = nothing is answered any more.
 */
function fakeServer(opts: { openMs?: number; closeMs?: number; system?: (token: string | undefined) => { status: string; extension: string } | null } = {}) {
  const sent: Sent[] = [];
  const sockets: FakeSocket[] = [];
  const net = { dead: false };
  const system = opts.system ?? ((token) => ({ status: token ? 'ok' : 'error', extension: 'postgres_changes' }));
  class FakeSocket {
    readyState = 0;
    bufferedAmount = 0;
    onopen: ((e: unknown) => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: unknown) => void) | null = null;
    onerror: ((e: unknown) => void) | null = null;
    topic = '';
    joinRef: string | null = null;
    constructor(readonly url: string) {
      sockets.push(this);
      setTimeout(() => {
        this.readyState = 1;
        this.onopen?.({});
      }, opts.openMs ?? 50);
    }
    push(message: unknown[]) {
      if (net.dead) return;
      setTimeout(() => {
        if (this.readyState === 1) this.onmessage?.({ data: JSON.stringify(message) });
      }, 20);
    }
    system(body: { status: string; extension: string }) {
      this.push([this.joinRef, null, this.topic, 'system', { ...body, message: 'synthetic', channel: 'x' }]);
    }
    send(raw: string) {
      const [joinRef, ref, topic, event, payload] = JSON.parse(raw) as [string, string, string, string, Sent['payload'] & { config?: { postgres_changes: object[] } }];
      sent.push({ at: Date.now(), event, payload });
      let response: object = {};
      if (event === 'phx_join') {
        this.topic = topic;
        this.joinRef = joinRef;
        response = { postgres_changes: payload.config!.postgres_changes.map((f, i) => ({ ...f, id: i + 1 })) };
      }
      this.push([joinRef, ref, topic, 'phx_reply', { status: 'ok', response }]);
      const answer = event === 'phx_join' || event === 'access_token' ? system(payload.access_token) : null;
      if (answer) this.system(answer);
    }
    close() {
      const done = () => {
        this.readyState = 3;
        this.onclose?.({ code: 1000 });
      };
      if (!opts.closeMs) return done();
      if (this.readyState >= 2) return;
      this.readyState = 2;
      setTimeout(done, opts.closeMs);
    }
  }
  return { sent, sockets, net, open: () => sockets.filter((s) => s.readyState !== 3).length, Socket: FakeSocket, of: (event: string) => sent.filter((s) => s.event === event) };
}

const answers = (answer: () => RealtimeSessionAnswer) => {
  const calls: number[] = [];
  const source = createRealtimeTokenSource(ME, async () => {
    calls.push(Date.now());
    await new Promise((resolve) => setTimeout(resolve, 10));
    return answer();
  });
  return { calls, source };
};

const linksOn = (server: ReturnType<typeof fakeServer>, tokens: RealtimeTokenSource) =>
  createRealtimeLinks({ supabaseUrl: 'http://127.0.0.1:1', supabasePublishableKey: 'sb_publishable_synthetic', tokens, realtime: { transport: server.Socket as never } });

function open(server: ReturnType<typeof fakeServer>, tokens: RealtimeTokenSource, also?: (s: RealtimeLinkStatus) => void, links = linksOn(server, tokens)) {
  const statuses: RealtimeLinkStatus[] = [];
  const close = links.open({
    topic: 'notices-u1',
    bind: (channel) => {
      channel.on('postgres_changes', { event: '*', schema: 'public', table: 'staff_notices', filter: 'recipient_user_id=eq.u1' }, () => undefined);
    },
    onStatus: (s) => {
      statuses.push(s);
      also?.(s);
    },
  });
  return { statuses, close };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the cause, shown with the pinned library', () => {
  it('create + subscribe in one go joins without a token although the token fetch worked, and still says SUBSCRIBED', async () => {
    const server = fakeServer();
    let asked = 0;
    const statuses: string[] = [];
    const client = createClient('http://127.0.0.1:1', 'sb_publishable_synthetic', {
      accessToken: async () => {
        asked += 1;
        return JWT;
      },
      realtime: { transport: server.Socket as never },
    });
    client
      .channel('old')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'staff_notices', filter: 'recipient_user_id=eq.u1' }, () => undefined)
      .subscribe((s) => statuses.push(s));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.of('phx_join')).toHaveLength(1);
    expect(server.of('phx_join')[0]!.payload).not.toHaveProperty('access_token');
    expect(server.of('access_token'), 'the token never follows either').toHaveLength(0);
    expect(statuses).toEqual(['SUBSCRIBED']);
    // And the client asks for its token again on every 25 s heartbeat.
    const before = asked;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(asked - before).toBeGreaterThan(140);
    void client.removeAllChannels();
    await vi.advanceTimersByTimeAsync(1_000);
  });
});

describe('the link', () => {
  it('joins with the token and reports SUBSCRIBED only after the server confirmed the table subscription', async () => {
    const server = fakeServer();
    const { source, calls } = answers(() => ({ ok: true, token: JWT, expiresInMs: HOUR }));
    const link = open(server, source);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.of('phx_join').map((m) => m.payload.access_token)).toEqual([JWT]);
    expect(link.statuses).toEqual(['SUBSCRIBED']);
    expect(calls).toHaveLength(1);
    link.close();
    await vi.advanceTimersByTimeAsync(SOCKET_IDLE_CLOSE_MS + 100);
    expect(server.of('phx_leave')).toHaveLength(1);
    expect(server.sockets[0]!.readyState, 'closing the link closes its socket').toBe(3);
  });

  it('a join the server accepts but cannot subscribe is a failure, reported once', async () => {
    const server = fakeServer({ system: () => ({ status: 'error', extension: 'postgres_changes' }) });
    const link = open(server, answers(() => ({ ok: true, token: JWT, expiresInMs: HOUR })).source);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(link.statuses).toEqual(['CHANNEL_ERROR']);
    link.close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(link.statuses).toEqual(['CHANNEL_ERROR']);
  });

  it('no confirmation at all: never SUBSCRIBED (the connect timeout of the caller ends it)', async () => {
    const link = open(fakeServer({ system: () => null }), answers(() => ({ ok: true, token: JWT, expiresInMs: HOUR })).source);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(link.statuses).toEqual([]);
    link.close();
  });

  it.each(['refused', 'failed'] as const)('token %s: no socket is opened, one failure', async (reason) => {
    const server = fakeServer();
    const link = open(server, answers(() => ({ ok: false, reason })).source);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.sockets).toHaveLength(0);
    expect(link.statuses).toEqual(['CHANNEL_ERROR']);
  });

  it('closed while the token is on its way: nothing is opened', async () => {
    const server = fakeServer();
    const link = open(server, answers(() => ({ ok: true, token: JWT, expiresInMs: HOUR })).source);
    link.close();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.sockets).toHaveLength(0);
    expect(link.statuses).toEqual([]);
  });

  it('15-minute tokens: each renewal is sent before the old one ends, confirmed again, about 5 requests an hour', async () => {
    const server = fakeServer();
    let n = 0;
    const { source, calls } = answers(() => ({ ok: true, token: jwt(ME, (n += 1)), expiresInMs: 900_000 }));
    const link = open(server, source);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(calls.length).toBeGreaterThanOrEqual(4);
    expect(calls.length).toBeLessThanOrEqual(6);
    const renewals = server.of('access_token');
    expect(renewals.map((m) => m.payload.access_token)).toEqual(calls.slice(1).map((_, i) => jwt(ME, i + 2)));
    let last = 0;
    for (const m of renewals) {
      expect(m.at - last).toBeLessThan(900_000);
      last = m.at;
    }
    expect(link.statuses).toEqual(['SUBSCRIBED', ...renewals.map(() => 'SUBSCRIBED')]);
    expect(server.sent.every((m) => m.payload.access_token !== '')).toBe(true);
    link.close();
  });

  it('the session ends: the refused renewal ends the link, and no empty token is ever sent', async () => {
    const server = fakeServer();
    let over = false;
    const { source } = answers(() => (over ? { ok: false, reason: 'refused' } : { ok: true, token: JWT, expiresInMs: 900_000 }));
    const link = open(server, source);
    await vi.advanceTimersByTimeAsync(1_000);
    over = true;
    await vi.advanceTimersByTimeAsync(900_000);
    expect(link.statuses).toEqual(['SUBSCRIBED', 'CHANNEL_ERROR']);
    expect(server.of('access_token')).toHaveLength(0);
    link.close();
  });

  it('the socket drops (sleep, network): one failure for the caller', async () => {
    const server = fakeServer();
    const link = open(server, answers(() => ({ ok: true, token: JWT, expiresInMs: HOUR })).source);
    await vi.advanceTimersByTimeAsync(1_000);
    server.sockets[0]!.readyState = 3;
    server.sockets[0]!.onclose?.({ code: 1006 });
    link.close();
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(link.statuses).toEqual(['SUBSCRIBED', 'CHANNEL_ERROR']);
    // The library connects once more by itself (1 s later); without a link that socket is closed again.
    expect(server.sockets.length).toBeLessThanOrEqual(2);
    expect(server.open()).toBe(0);
  });

  it.each([0, 400, 5_000])('a dead network (no heartbeat answer, closing takes %i ms): no socket is left open and no token is asked for', async (closeMs) => {
    const server = fakeServer({ closeMs });
    const { source, calls } = answers(() => ({ ok: true, token: JWT, expiresInMs: HOUR }));
    const link = open(server, source, (s) => {
      // As the bell does: a failed link is closed inside the call that reports it.
      if (s !== 'SUBSCRIBED') link.close();
    });
    await vi.advanceTimersByTimeAsync(1_000);
    server.net.dead = true;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(link.statuses).toEqual(['SUBSCRIBED', 'CHANNEL_ERROR']);
    server.net.dead = false;
    const asked = calls.length;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(server.open()).toBe(0);
    expect(calls).toHaveLength(asked);
  });
});

describe('one client for all links of a page', () => {
  const good = () => answers(() => ({ ok: true, token: JWT, expiresInMs: HOUR })).source;

  it('a new link soon after the old one uses the same socket, and that socket stays', async () => {
    const server = fakeServer();
    const source = good();
    const links = linksOn(server, source);
    const first = open(server, source, undefined, links);
    await vi.advanceTimersByTimeAsync(1_000);
    first.close();
    await vi.advanceTimersByTimeAsync(SOCKET_IDLE_CLOSE_MS - 1_000);
    const second = open(server, source, undefined, links);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(second.statuses).toEqual(['SUBSCRIBED']);
    expect(first.statuses, 'nothing more for the closed link').toEqual(['SUBSCRIBED']);
    expect(server.sockets).toHaveLength(1);
    expect(server.open()).toBe(1);
    second.close();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(server.open()).toBe(0);
  });

  it.each([0, 10, 700, 1_400, 3_000])('a new link %i ms after the idle socket began to close (slowly) connects again', async (wait) => {
    const server = fakeServer({ closeMs: 1_000 });
    const source = good();
    const links = linksOn(server, source);
    const first = open(server, source, undefined, links);
    await vi.advanceTimersByTimeAsync(1_000);
    first.close();
    await vi.advanceTimersByTimeAsync(SOCKET_IDLE_CLOSE_MS + wait);
    const second = open(server, source, undefined, links);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(second.statuses).toEqual(['SUBSCRIBED']);
    expect(server.open()).toBe(1);
    second.close();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(server.open()).toBe(0);
  });

  it.each([0, 1_000, 5_000, 20_000])('after a dead network a new link %i ms later works, on one socket', async (wait) => {
    const server = fakeServer({ closeMs: 400 });
    const source = good();
    const links = linksOn(server, source);
    const first = open(server, source, (s) => {
      if (s !== 'SUBSCRIBED') first.close();
    }, links);
    await vi.advanceTimersByTimeAsync(1_000);
    server.net.dead = true;
    while (first.statuses.length < 2) await vi.advanceTimersByTimeAsync(100);
    server.net.dead = false;
    await vi.advanceTimersByTimeAsync(wait);
    const second = open(server, source, undefined, links);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(second.statuses[0]).toBe('SUBSCRIBED');
    expect(second.statuses).not.toContain('CHANNEL_ERROR');
    expect(server.open()).toBe(1);
    // The first try of both pages (5 s) uses the connection the library made meanwhile.
    if (wait <= 5_000) expect(server.sockets).toHaveLength(2);
    second.close();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(server.open()).toBe(0);
  });

  it('the idle socket is kept longer than the first wait before the link is opened again', () => {
    expect(SOCKET_IDLE_CLOSE_MS).toBeGreaterThan(linkRetryDelay(1));
    expect(SOCKET_IDLE_CLOSE_MS).toBeGreaterThan(LINK_RETRY_MS[0]);
  });
});

describe('the token belongs to another person', () => {
  it('on the first join: no socket is opened, one failure', async () => {
    const server = fakeServer();
    const link = open(server, answers(() => ({ ok: true, token: jwt('u2'), expiresInMs: HOUR })).source);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(link.statuses).toEqual(['CHANNEL_ERROR']);
    expect(server.sockets).toHaveLength(0);
  });

  it('on a renewal: the link ends and the other token is never sent', async () => {
    const server = fakeServer();
    let who = ME;
    const link = open(server, answers(() => ({ ok: true, token: jwt(who), expiresInMs: 900_000 })).source);
    await vi.advanceTimersByTimeAsync(1_000);
    who = 'u2';
    await vi.advanceTimersByTimeAsync(900_000);
    expect(link.statuses).toEqual(['SUBSCRIBED', 'CHANNEL_ERROR']);
    expect(server.sent.some((m) => m.payload.access_token === jwt('u2'))).toBe(false);
    link.close();
  });

  it.each(['', 'not-a-token', 'a.b.c', `a.${btoa('null')}.c`, `a.${btoa('{}')}.c`])('a token nobody can read (%j) is not used', async (token) => {
    const asked = answers(() => ({ ok: true, token, expiresInMs: HOUR })).source.get().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    expect(await asked).toMatchObject({ name: 'RealtimeTokenUnavailable', reason: 'other_person' });
  });
});

describe('the token source', () => {
  it('answers from memory until shortly before the end; two callers share one request', async () => {
    const { source, calls } = answers(() => ({ ok: true, token: JWT, expiresInMs: 900_000 }));
    const two = Promise.all([source.get(), source.get()]);
    await vi.advanceTimersByTimeAsync(10);
    expect(await two).toEqual([JWT, JWT]);
    await vi.advanceTimersByTimeAsync(900_000 - TOKEN_RENEW_BEFORE_MS - 1);
    expect(await source.get()).toBe(JWT);
    expect(calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    const next = source.get();
    await vi.advanceTimersByTimeAsync(10);
    await next;
    expect(calls).toHaveLength(2);
  });

  it('after a long sleep the old token is not used', async () => {
    let n = 0;
    const { source } = answers(() => ({ ok: true, token: jwt(ME, (n += 1)), expiresInMs: 900_000 }));
    const first = source.get();
    await vi.advanceTimersByTimeAsync(10);
    expect(await first).toBe(jwt(ME, 1));
    vi.setSystemTime(8 * HOUR);
    const second = source.get();
    await vi.advanceTimersByTimeAsync(10);
    expect(await second).toBe(jwt(ME, 2));
  });

  it('a failed renewal keeps a token that is still valid, never one that ended', async () => {
    let down = false;
    const { source } = answers(() => (down ? { ok: false, reason: 'failed' } : { ok: true, token: JWT, expiresInMs: 900_000 }));
    const first = source.get();
    await vi.advanceTimersByTimeAsync(10);
    await first;
    down = true;
    vi.setSystemTime(900_000 - 30_000);
    const still = source.get();
    await vi.advanceTimersByTimeAsync(10);
    expect(await still).toBe(JWT);
    vi.setSystemTime(900_000 + 30_000);
    const ended = source.get().catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(10);
    expect(await ended).toBeInstanceOf(RealtimeTokenUnavailable);
  });

  it('one source per tab and person while somebody uses it; forgotten after the last release', () => {
    const a = acquireRealtimeTokens('u1');
    const b = acquireRealtimeTokens('u1');
    expect(b.source).toBe(a.source);
    const other = acquireRealtimeTokens('u2');
    expect(other.source, 'another person never gets this token').not.toBe(a.source);
    other.release();
    a.release();
    a.release();
    expect(acquireRealtimeTokens('u1').source).toBe(b.source);
    b.release();
    const c = acquireRealtimeTokens('u1');
    expect(c.source, 'one user is left').toBe(a.source);
    c.release();
  });
});

describe('requests without an answer', () => {
  it.each([
    ['the token', (f: Parameters<typeof fetchRealtimeSession>[0]) => fetchRealtimeSession(f)],
    ['the notices', (f: Parameters<typeof fetchRealtimeSession>[0]) => fetchNoticeInbox(null, f)],
  ] as const)('%s: given up after 10 seconds, an ordinary failure', async (_name, call) => {
    const limit = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(limit.signal);
    const answer = call((_url, init) => new Promise((_resolve, reject) => init!.signal!.addEventListener('abort', () => reject(new Error('timed out')))));
    limit.abort();
    expect(await answer).toMatchObject({ ok: false });
    expect(timeout).toHaveBeenCalledWith(10_000);
    timeout.mockRestore();
  });
});
