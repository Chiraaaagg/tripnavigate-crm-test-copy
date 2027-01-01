import { NOTICE_ERROR_TEXT, NOTICE_TEXT, type NoticeActionResult, type NoticeHistoryDTO, type NoticeInboxDTO } from './contracts';
import { parseNoticeHistory, parseNoticeInbox } from './validate';

/**
 * Browser side of the bell reads (GET /api/notices, src/modules/notices/server/feed.ts).
 * Plain fetch with the page's own cookies, no-store; the answer is validated
 * by validate.ts (unknown keys stripped). No zod here: this module is in the
 * browser bundle and zod 4 probes `new Function`, which the CSP blocks.
 * Never throws: a failure answers { ok: false } so the bell keeps its last
 * list ("Notices may be out of date").
 */

export const NOTICE_FEED_PATH = '/api/notices';

/** A request without an answer counts as failed after this long; otherwise it would hold up every later one. */
export const NOTICE_FETCH_TIMEOUT_MS = 10_000;

/** The person the page was made for. The server only ever refuses by it (server/feed.ts). A header, so no id is in a URL. */
export const NOTICE_PERSON_HEADER = 'x-notice-person';

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

async function get<T>(path: string, parse: (v: unknown) => T | null, fetcher: Fetch, person: string | null): Promise<NoticeActionResult<T>> {
  let res: Response;
  try {
    const headers = { Accept: 'application/json', ...(person ? { [NOTICE_PERSON_HEADER]: person } : {}) };
    res = await fetcher(path, { method: 'GET', cache: 'no-store', credentials: 'same-origin', headers, signal: AbortSignal.timeout(NOTICE_FETCH_TIMEOUT_MS) });
  } catch {
    return { ok: false, code: 'failed', message: NOTICE_TEXT.outOfDate };
  }
  if (res.status === 401) {
    const body = (await res.json().catch(() => null)) as { reason?: unknown } | null;
    return { ok: false, code: 'session', message: NOTICE_ERROR_TEXT.session, ...(body?.reason === 'other_person' ? { otherPerson: true } : {}) };
  }
  if (!res.ok) return { ok: false, code: 'failed', message: NOTICE_TEXT.outOfDate };
  try {
    const data = parse(await res.json());
    return data ? { ok: true, data } : { ok: false, code: 'failed', message: NOTICE_TEXT.outOfDate };
  } catch {
    return { ok: false, code: 'failed', message: NOTICE_TEXT.outOfDate };
  }
}

export const defaultFetch: Fetch = (input, init) => globalThis.fetch(input, init);

export function fetchNoticeInbox(afterSeq: number | null, fetcher: Fetch = defaultFetch, person: string | null = null): Promise<NoticeActionResult<NoticeInboxDTO>> {
  const q = afterSeq === null ? 'view=inbox' : `view=inbox&after=${encodeURIComponent(String(afterSeq))}`;
  return get(`${NOTICE_FEED_PATH}?${q}`, parseNoticeInbox, fetcher, person);
}

export function fetchNoticeHistory(beforeSeq: number | null, fetcher: Fetch = defaultFetch, person: string | null = null): Promise<NoticeActionResult<NoticeHistoryDTO>> {
  const q = beforeSeq === null ? 'view=history' : `view=history&before=${encodeURIComponent(String(beforeSeq))}`;
  return get(`${NOTICE_FEED_PATH}?${q}`, parseNoticeHistory, fetcher, person);
}

export const REALTIME_TOKEN_PATH = '/api/realtime-token';

/** `refused` = the server says the session is over (401); `failed` = anything else (offline, 503, a bad answer). */
export type RealtimeSessionAnswer = { ok: true; token: string; expiresInMs: number | null } | { ok: false; reason: 'refused' | 'failed' };

/**
 * The Realtime access token for this tab and how long it still lives (GET, no-store). Never throws, never logged.
 * The time left is measured against the server's own Date header, so a wrong clock on the computer does no harm.
 */
export async function fetchRealtimeSession(fetcher: Fetch = defaultFetch): Promise<RealtimeSessionAnswer> {
  try {
    const res = await fetcher(REALTIME_TOKEN_PATH, { method: 'GET', cache: 'no-store', credentials: 'same-origin', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(NOTICE_FETCH_TIMEOUT_MS) });
    if (!res.ok) return { ok: false, reason: res.status === 401 ? 'refused' : 'failed' };
    const body = (await res.json()) as { accessToken?: unknown; expiresAt?: unknown } | null;
    const token = body?.accessToken;
    if (typeof token !== 'string' || token.length === 0) return { ok: false, reason: 'failed' };
    const serverNow = Date.parse(res.headers.get('date') ?? '');
    const expiresAt = body?.expiresAt;
    return {
      ok: true,
      token,
      expiresInMs: typeof expiresAt === 'number' ? expiresAt * 1000 - (Number.isNaN(serverNow) ? Date.now() : serverNow) : null,
    };
  } catch {
    return { ok: false, reason: 'failed' };
  }
}
