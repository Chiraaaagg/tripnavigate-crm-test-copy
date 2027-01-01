import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoticeInboxDTO, NoticeItemDTO } from '@/modules/notices/contracts';
import { fetchNoticeHistory, fetchNoticeInbox, NOTICE_PERSON_HEADER } from '@/modules/notices/feed-client';
import { NoticeSessionEnded, startNoticeLive, type NoticeLiveState } from '@/modules/notices/live';
import { noticesPagePhase } from '@/views/notices/page-view';

/**
 * A second person signs in in another tab of the same browser: the tab of the
 * first person must not show, sound or keep anybody's notices.
 */

const ANNA = 'a0000000-0000-4000-8000-000000000001';
const BELA = 'b0000000-0000-4000-8000-000000000002';
const INBOX: NoticeInboxDTO = { enabled: true, unreadCount: 1, urgentCount: 1, latestSeq: 7, soundOn: true, items: [{ noticeId: 'n-7', seq: 7 } as NoticeItemDTO] };

const session = vi.hoisted(() => ({ state: 'ok', userId: null as string | null, asked: 0 }));
const rpc = vi.hoisted(() => vi.fn());
vi.mock('@/modules/identity/server/session', () => ({
  getMySession: async () => {
    session.asked += 1;
    return { status: { state: session.state }, userId: session.userId };
  },
}));
vi.mock('@/lib/supabase/server', () => ({ createSupabaseServerClient: async () => ({ rpc }) }));

const { noticeFeed } = await import('@/modules/notices/server/feed');

const ask = (headers: Record<string, string>, query = 'view=inbox') => noticeFeed(new Request(`http://127.0.0.1:3000/api/notices?${query}`, { headers }));

beforeEach(() => {
  Object.assign(session, { state: 'ok', userId: ANNA, asked: 0 });
  rpc.mockReset();
  rpc.mockImplementation(async (fn: string) => ({ data: fn === 'notice_history' ? { enabled: true, items: [], nextBefore: null } : { ...INBOX, items: [] }, error: null }));
});

describe('GET /api/notices and the person the page was made for', () => {
  it('the same person: answered, and the header never reaches the database', async () => {
    expect((await ask({ [NOTICE_PERSON_HEADER]: ANNA })).status).toBe(200);
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(rpc.mock.calls)).not.toContain(ANNA);
    expect(session.asked).toBe(1);
  });

  it.each(['view=inbox', 'view=history', 'view=count'])('somebody else is signed in (%s): the session 401, and nothing is read', async (query) => {
    session.userId = BELA;
    const res = await ask({ [NOTICE_PERSON_HEADER]: ANNA }, query);
    expect(res.status).toBe(401);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({ error: 'session', reason: 'other_person' });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('a header that is no person refuses too', async () => {
    for (const bad of ['', 'x', `${ANNA},${BELA}`]) expect((await ask({ [NOTICE_PERSON_HEADER]: bad })).status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('no header (a page opened before the release): the signed-in person gets their own rows, as before', async () => {
    expect((await ask({})).status).toBe(200);
  });

  it('the header never helps a refused session, and a session without a valid person is refused', async () => {
    session.state = 'session_expired';
    const ended = await ask({ [NOTICE_PERSON_HEADER]: ANNA });
    expect([ended.status, await ended.json()]).toEqual([401, { error: 'session' }]);
    Object.assign(session, { state: 'ok', userId: null });
    expect((await ask({})).status).toBe(401);
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('the browser request', () => {
  it.each([
    ['inbox', fetchNoticeInbox],
    ['history', fetchNoticeHistory],
  ] as const)('%s: the person is in the header, never in the address; the refusal is told apart from an ended session', async (_name, read) => {
    const seen: Array<{ input: string; headers: Headers }> = [];
    const answer = (body: unknown) => async (input: string, init?: RequestInit) => {
      seen.push({ input, headers: new Headers(init?.headers) });
      return new Response(JSON.stringify(body), { status: 401 });
    };
    expect(await read(null, answer({ error: 'session', reason: 'other_person' }), ANNA)).toMatchObject({ ok: false, code: 'session', otherPerson: true });
    expect(await read(null, answer({ error: 'session' }), ANNA)).not.toHaveProperty('otherPerson');
    await read(null, answer(null));
    expect(seen.map((s) => s.headers.get(NOTICE_PERSON_HEADER))).toEqual([ANNA, ANNA, null]);
    expect(seen.every((s) => !s.input.includes(ANNA))).toBe(true);
  });
});

describe('the bell of the first person', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function bell() {
    const env = { answer: 'ok' as 'ok' | 'session' | 'other', reads: 0, closed: 0 };
    const states: NoticeLiveState[] = [];
    const live = startNoticeLive({
      read: async () => {
        env.reads += 1;
        if (env.answer !== 'ok') throw new NoticeSessionEnded(env.answer === 'other');
        return INBOX;
      },
      onState: (s) => states.push(s),
      subscribe: (h) => {
        setTimeout(() => h.onStatus('SUBSCRIBED'), 10);
        return () => {
          env.closed += 1;
        };
      },
    });
    return { env, live, states, last: () => states.at(-1)! };
  }
  const dropped = { mode: 'ended', stale: true, otherPerson: true, inbox: { enabled: true, items: [], unreadCount: 0, urgentCount: 0, latestSeq: null } };

  it('one refusal ends it: notices dropped, link closed, no timed read, and the other person\'s reads do not wake it', async () => {
    const b = bell();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(b.last().inbox?.items).toHaveLength(1);
    b.env.answer = 'other';
    b.live.focus();
    await vi.advanceTimersByTimeAsync(1);
    expect(b.last()).toMatchObject(dropped);
    expect(b.env.closed).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
    const before = b.env.reads;
    b.live.sessionOk();
    b.live.news();
    await vi.advanceTimersByTimeAsync(3 * 3_600_000);
    expect(b.env.reads).toBe(before);
    b.live.stop();
  });

  it('back in front after the first person signed in again: everything is back', async () => {
    const b = bell();
    await vi.advanceTimersByTimeAsync(1_000);
    b.env.answer = 'other';
    b.live.focus();
    await vi.advanceTimersByTimeAsync(20_000);
    b.env.answer = 'ok';
    b.live.focus();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(b.last()).toMatchObject({ mode: 'live', stale: false, otherPerson: false });
    expect(b.last().inbox?.items).toHaveLength(1);
    b.live.stop();
  });

  it('first signed out (the list stays, as before), then the second person signs in: the list goes', async () => {
    const b = bell();
    await vi.advanceTimersByTimeAsync(1_000);
    b.env.answer = 'session';
    b.live.focus();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(b.last()).toMatchObject({ mode: 'ended', otherPerson: false });
    expect(b.last().inbox?.items).toHaveLength(1);
    b.env.answer = 'other';
    b.live.sessionOk();
    await vi.advanceTimersByTimeAsync(1);
    expect(b.last()).toMatchObject(dropped);
    expect(vi.getTimerCount()).toBe(0);
    b.live.stop();
  });

  it('the Notices page shows neither list nor history then', () => {
    expect(noticesPagePhase({ state: { loaded: true, inbox: INBOX, stale: true, otherPerson: true } }, true)).toBe('failed');
    expect(noticesPagePhase({ state: { loaded: true, inbox: INBOX, stale: true, otherPerson: false } }, true)).toBe('ready');
  });
});
