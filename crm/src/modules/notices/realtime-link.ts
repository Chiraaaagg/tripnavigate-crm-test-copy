import { createClient, type RealtimeChannel, type RealtimeClientOptions, type SupabaseClient } from '@supabase/supabase-js';
import { fetchRealtimeSession, type RealtimeSessionAnswer } from './feed-client';

/**
 * One way to open a Supabase Realtime link (bell and Deals pages), so a link
 * never joins without a valid access token.
 *
 * Why (checked against realtime-js 2.117.2, tests/unit/spd-realtime-link.test.ts):
 * `channel.subscribe()` builds the join message at once, with the token the
 * client holds at that moment. The client only starts to fetch its token when
 * it is created, so create + subscribe in one go always joined WITHOUT a token,
 * as an anonymous visitor. The server accepts such a join (SUBSCRIBED) and then
 * refuses the table subscription ("invalid column for filter
 * recipient_user_id", because anonymous visitors may not read that column) in a
 * separate `system` message. The join was repaired only when the token happened
 * to arrive after the join was accepted.
 *
 * So here: 1. get a valid token, 2. hand it to the client, 3. subscribe, and
 * 4. report SUBSCRIBED only when the server confirms the table subscription.
 * A refused token, a `system` error, a closed or failed channel all report a
 * failure once; the caller removes the link and opens a new one later.
 *
 * The token must also belong to the person the page was opened for. Another
 * person can sign in through a second tab of the same browser; the server would
 * then confirm the subscription and row access would silently block every event.
 */

/** Ask for a new token this long before the old one ends. Below the 90 s at which the server itself renews it. */
export const TOKEN_RENEW_BEFORE_MS = 85_000;
/** While the old token is still valid, ask again at most this often. */
export const TOKEN_ASK_GAP_MS = 20_000;
/** Assumed life of a token that came without an expiry. */
export const TOKEN_DEFAULT_LIFE_MS = 60_000;

/**
 * An unused client closes its socket after this long. Longer than the 3 s
 * phoenix may need to take down a dead one, and longer than the first wait (5 s)
 * before a dropped link is opened again, so that try uses the connection the
 * library has made meanwhile.
 */
export const SOCKET_IDLE_CLOSE_MS = 8_000;
/** How often an attempt looks whether the old socket has finished closing. */
const SOCKET_CLOSING_CHECK_MS = 100;

/** `other_person` = the browser is now signed in as somebody else. */
export class RealtimeTokenUnavailable extends Error {
  constructor(readonly reason: 'refused' | 'failed' | 'other_person') {
    super(`no realtime token: ${reason}`);
    this.name = 'RealtimeTokenUnavailable';
  }
}

export interface RealtimeTokenSource {
  /** A valid token, from memory while it lives. Throws RealtimeTokenUnavailable, never answers an empty token. */
  get(): Promise<string>;
}

/** The person a token belongs to (its `sub`), or null. Only compares; the server is what verifies the token. */
function personOf(token: string): string | null {
  try {
    const claims = JSON.parse(atob(token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { sub?: unknown } | null;
    return typeof claims?.sub === 'string' ? claims.sub : null;
  } catch {
    return null;
  }
}

/**
 * Tokens of one person. Every token is checked when it arrives, so the first
 * join and every renewal are covered; one of another person is never handed out.
 *
 * Keeps the token in memory until shortly before it ends. The Realtime client
 * asks for its token on every 25 s heartbeat; without this each of those was a
 * request to /api/realtime-token.
 */
export function createRealtimeTokenSource(
  userId: string,
  fetchSession: () => Promise<RealtimeSessionAnswer> = fetchRealtimeSession,
  now: () => number = () => Date.now(),
): RealtimeTokenSource {
  let held: { token: string; until: number; askedAt: number } | null = null;
  let asking: Promise<string> | null = null;

  async function ask(): Promise<string> {
    const answer = await fetchSession();
    const at = now();
    if (answer.ok) {
      if (personOf(answer.token) !== userId) {
        held = null;
        throw new RealtimeTokenUnavailable('other_person');
      }
      const life = answer.expiresInMs ?? TOKEN_DEFAULT_LIFE_MS;
      if (life > 0) {
        held = { token: answer.token, until: at + life, askedAt: at };
        return answer.token;
      }
    } else if (answer.reason === 'refused') {
      // The session is over: the old token must not be used any more.
      held = null;
      throw new RealtimeTokenUnavailable('refused');
    }
    if (held && at < held.until) {
      held.askedAt = at;
      return held.token;
    }
    throw new RealtimeTokenUnavailable('failed');
  }

  return {
    get: async () => {
      const at = now();
      if (held && at < held.until && (at < held.until - TOKEN_RENEW_BEFORE_MS || at - held.askedAt < TOKEN_ASK_GAP_MS)) return held.token;
      asking ??= ask().finally(() => {
        asking = null;
      });
      return asking;
    },
  };
}

const shared = new Map<string, { source: RealtimeTokenSource; users: number }>();

/**
 * The tab's one token source for this person, shared by the bell and the Deals
 * page. It is forgotten when the last user releases it (signing out leaves the
 * app shell), so a token never outlives the signed-in pages.
 */
export function acquireRealtimeTokens(userId: string): { source: RealtimeTokenSource; release: () => void } {
  const mine = shared.get(userId) ?? { source: createRealtimeTokenSource(userId), users: 0 };
  shared.set(userId, mine);
  mine.users += 1;
  let released = false;
  return {
    source: mine.source,
    release: () => {
      if (released) return;
      released = true;
      mine.users -= 1;
      if (mine.users === 0) shared.delete(userId);
    },
  };
}

export type RealtimeLinkStatus = 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR';

export interface RealtimeLinksOptions {
  supabaseUrl: string;
  supabasePublishableKey: string;
  tokens: RealtimeTokenSource;
  /** Tests only: a fake socket, a short heartbeat. */
  realtime?: RealtimeClientOptions;
}

export interface RealtimeLinkOptions {
  topic: string;
  /** Adds the postgres_changes listeners. */
  bind: (channel: RealtimeChannel) => void;
  /** SUBSCRIBED on every confirmation by the server (also after a token renewal); any other status once, then nothing more. */
  onStatus: (status: RealtimeLinkStatus) => void;
}

export interface RealtimeLinks {
  /** Opens a link; returns the function that closes it. Never throws. One link at a time: close the old one first. */
  open(options: RealtimeLinkOptions): () => void;
}

/**
 * The links of one mounted bell or Deals page, one after another over ONE
 * client: each client adds listeners to the window that the library never removes.
 *
 * Closing a link removes its channel; the socket is closed SOCKET_IDLE_CLOSE_MS
 * later unless a new link came. Not at once: after a heartbeat without an answer
 * the library takes the dead socket down first and connects again afterwards,
 * and a disconnect() in between does not stop that. It left a socket without a
 * channel open until the page was closed (tests: "a dead network").
 */
export function createRealtimeLinks(options: RealtimeLinksOptions): RealtimeLinks {
  let client: SupabaseClient | null = null;
  let current: { fail: (status: 'CHANNEL_ERROR') => void } | null = null;
  let idle: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;

  const getClient = () =>
    (client ??= createClient(options.supabaseUrl, options.supabasePublishableKey, {
      // Called on connect and on every heartbeat. It throws rather than answering an empty token.
      accessToken: async () => {
        const link = current;
        // A socket that is about to be closed needs no token.
        if (!link) throw new RealtimeTokenUnavailable('failed');
        try {
          return await options.tokens.get();
        } catch (error) {
          link.fail('CHANNEL_ERROR');
          throw error;
        }
      },
      ...(options.realtime ? { realtime: options.realtime } : {}),
    }));

  function closeWhenIdle(realtime: SupabaseClient['realtime']) {
    if (idle !== null) clearTimeout(idle);
    idle = setTimeout(() => {
      idle = null;
      // disconnect() does nothing while the library is closing the socket itself.
      if (realtime.isDisconnecting()) closeWhenIdle(realtime);
      else void realtime.disconnect();
    }, SOCKET_IDLE_CLOSE_MS);
  }

  return {
    open: ({ topic, bind, onStatus }) => {
      let over = false;
      let channel: RealtimeChannel | null = null;
      const fail = (status: Exclude<RealtimeLinkStatus, 'SUBSCRIBED'>) => {
        if (over) return;
        over = true;
        onStatus(status);
      };
      const link = { fail };
      current = link;
      if (idle !== null) clearTimeout(idle);
      idle = null;
      // A removed channel may still be leaving, and the library would hand it out again for the same topic.
      const ownTopic = `${topic}-${(attempts += 1)}`;

      const start = async () => {
        const first = await options.tokens.get();
        if (over) return;
        const { realtime } = getClient();
        // subscribe() does not connect while the old socket is still closing, and nothing would do it later.
        while (realtime.isDisconnecting()) {
          await new Promise((resolve) => setTimeout(resolve, SOCKET_CLOSING_CHECK_MS));
          if (over) return;
        }
        // Before subscribe(): the join message is built there and then.
        await realtime.setAuth(first);
        if (over) return;
        channel = realtime.channel(ownTopic);
        channel.on('system', {}, (message: { status?: string; extension?: string }) => {
          if (message.status === 'error') fail('CHANNEL_ERROR');
          else if (!over && message.extension === 'postgres_changes' && message.status === 'ok') onStatus('SUBSCRIBED');
        });
        bind(channel);
        channel.subscribe((status) => {
          // The join alone proves nothing about the table subscription: wait for the system message.
          if (status !== 'SUBSCRIBED') fail(status);
        });
      };
      start().catch(() => fail('CHANNEL_ERROR'));

      let closed = false;
      return () => {
        if (closed) return;
        closed = true;
        over = true;
        if (current === link) current = null;
        if (!client) return;
        if (channel) void client.realtime.removeChannel(channel);
        if (!current) closeWhenIdle(client.realtime);
      };
    },
  };
}
