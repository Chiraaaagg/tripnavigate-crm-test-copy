import { createClient, type RealtimeChannel, type RealtimeClientOptions } from '@supabase/supabase-js';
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
 */

/** Ask for a new token this long before the old one ends. Below the 90 s at which the server itself renews it. */
export const TOKEN_RENEW_BEFORE_MS = 85_000;
/** While the old token is still valid, ask again at most this often. */
export const TOKEN_ASK_GAP_MS = 20_000;
/** Assumed life of a token that came without an expiry. */
export const TOKEN_DEFAULT_LIFE_MS = 60_000;

export class RealtimeTokenUnavailable extends Error {
  constructor(readonly reason: 'refused' | 'failed') {
    super(`no realtime token: ${reason}`);
    this.name = 'RealtimeTokenUnavailable';
  }
}

export interface RealtimeTokenSource {
  /** A valid token, from memory while it lives. Throws RealtimeTokenUnavailable, never answers an empty token. */
  get(): Promise<string>;
}

/**
 * Keeps the token in memory until shortly before it ends. The Realtime client
 * asks for its token on every 25 s heartbeat; without this each of those was a
 * request to /api/realtime-token.
 */
export function createRealtimeTokenSource(
  fetchSession: () => Promise<RealtimeSessionAnswer> = fetchRealtimeSession,
  now: () => number = () => Date.now(),
): RealtimeTokenSource {
  let held: { token: string; until: number; askedAt: number } | null = null;
  let asking: Promise<string> | null = null;

  async function ask(): Promise<string> {
    const answer = await fetchSession();
    const at = now();
    if (answer.ok) {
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

let shared: { source: RealtimeTokenSource; users: number } | null = null;

/**
 * The tab's one token source, shared by the bell and the Deals page. It is
 * forgotten when the last user releases it (signing out leaves the app shell),
 * so a token never outlives the signed-in pages.
 */
export function acquireRealtimeTokens(): { source: RealtimeTokenSource; release: () => void } {
  shared ??= { source: createRealtimeTokenSource(), users: 0 };
  const mine = shared;
  mine.users += 1;
  let released = false;
  return {
    source: mine.source,
    release: () => {
      if (released) return;
      released = true;
      mine.users -= 1;
      if (mine.users === 0 && shared === mine) shared = null;
    },
  };
}

export type RealtimeLinkStatus = 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR';

export interface RealtimeLinkOptions {
  supabaseUrl: string;
  supabasePublishableKey: string;
  topic: string;
  tokens: RealtimeTokenSource;
  /** Adds the postgres_changes listeners. */
  bind: (channel: RealtimeChannel) => void;
  /** SUBSCRIBED on every confirmation by the server (also after a token renewal); any other status once, then nothing more. */
  onStatus: (status: RealtimeLinkStatus) => void;
  /** Tests only: a fake socket, a short heartbeat. */
  realtime?: RealtimeClientOptions;
}

/** Opens one link with its own client; returns the function that closes it. Never throws. */
export function openRealtimeLink(options: RealtimeLinkOptions): () => void {
  let over = false;
  let closeClient: (() => void) | null = null;
  const fail = (status: Exclude<RealtimeLinkStatus, 'SUBSCRIBED'>) => {
    if (over) return;
    over = true;
    options.onStatus(status);
  };

  const open = async () => {
    const first = await options.tokens.get();
    if (over) return;
    const client = createClient(options.supabaseUrl, options.supabasePublishableKey, {
      // Called on connect and on every heartbeat. It throws rather than answering an empty token.
      accessToken: async () => {
        try {
          return await options.tokens.get();
        } catch (error) {
          fail('CHANNEL_ERROR');
          throw error;
        }
      },
      ...(options.realtime ? { realtime: options.realtime } : {}),
    });
    closeClient = () => {
      void client.removeAllChannels();
    };
    // Before subscribe(): the join message is built there and then.
    await client.realtime.setAuth(first);
    if (over) return;
    const channel = client.channel(options.topic);
    channel.on('system', {}, (message: { status?: string; extension?: string }) => {
      if (message.status === 'error') fail('CHANNEL_ERROR');
      else if (!over && message.extension === 'postgres_changes' && message.status === 'ok') options.onStatus('SUBSCRIBED');
    });
    options.bind(channel);
    channel.subscribe((status) => {
      // The join alone proves nothing about the table subscription: wait for the system message.
      if (status !== 'SUBSCRIBED') fail(status);
    });
  };
  open().catch(() => fail('CHANNEL_ERROR'));

  return () => {
    over = true;
    closeClient?.();
    closeClient = null;
  };
}
