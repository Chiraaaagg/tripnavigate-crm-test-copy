import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoticeInboxDTO, NoticeItemDTO } from '@/modules/notices/contracts';
import { NOTICE_PERSON_HEADER } from '@/modules/notices/feed-client';
import type { NoticeLiveOptions, NoticeLiveState } from '@/modules/notices/live';
import type { NoticesConfig } from '@/views/notices/types';

/**
 * The wiring of the person guard in the real provider. There is no DOM in the
 * unit tests, so its hooks run on the small renderer below: state, refs, and
 * effects with their dependencies and cleanups.
 */

const ANNA = 'a0000000-0000-4000-8000-000000000001';
const BELA = 'b0000000-0000-4000-8000-000000000002';

const hooks = vi.hoisted(() => {
  type Slot = { value?: unknown; deps?: readonly unknown[]; cleanup?: unknown };
  let slots: Slot[] = [];
  let at = 0;
  let effects: Array<() => void> = [];
  const slot = () => (slots[at++] ??= {});
  const changed = (s: Slot, deps?: readonly unknown[]) => !deps || !s.deps || deps.some((d, i) => !Object.is(d, s.deps![i]));
  const memo = (make: () => unknown, deps: readonly unknown[]) => {
    const s = slot();
    if (changed(s, deps)) Object.assign(s, { value: make(), deps });
    return s.value;
  };
  return {
    api: {
      useState: (initial: unknown) => {
        const s = slot();
        if (!('value' in s)) s.value = typeof initial === 'function' ? initial() : initial;
        return [s.value, (next: unknown) => void (s.value = typeof next === 'function' ? next(s.value) : next)];
      },
      useRef: (initial: unknown) => memo(() => ({ current: initial }), []),
      useMemo: memo,
      useCallback: (fn: unknown, deps: readonly unknown[]) => memo(() => fn, deps),
      useEffect: (run: () => unknown, deps?: readonly unknown[]) => {
        const s = slot();
        if (!changed(s, deps)) return;
        s.deps = deps;
        effects.push(() => {
          if (typeof s.cleanup === 'function') s.cleanup();
          s.cleanup = run();
        });
      },
      useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
    },
    render: (component: () => unknown) => {
      at = 0;
      effects = [];
      component();
      for (const e of effects) e();
    },
    unmount: () => {
      for (const s of slots) if (typeof s.cleanup === 'function') s.cleanup();
      slots = [];
    },
  };
});
const live = vi.hoisted(() => ({ started: [] as unknown[], refreshed: 0 }));
const startSoundLeader = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('react', async (original) => ({ ...(await original<typeof import('react')>()), ...hooks.api }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => undefined }) }));
vi.mock('@/views/notices/sound', () => ({
  startSoundLeader, stopSoundLeader: () => undefined, isSoundLeader: () => false, audioUnlocked: () => true, lastPlayedAt: () => null, playTone: () => true, unlockAudio: async () => true,
}));
vi.mock('@/modules/notices/realtime-link', () => ({ acquireRealtimeTokens: () => ({ source: {}, release: () => undefined }), createRealtimeLinks: () => ({ open: () => () => undefined }) }));
vi.mock('@/modules/notices/live', async (original) => ({
  ...(await original<typeof import('@/modules/notices/live')>()),
  startNoticeReadOkSignal: () => ({ post: () => undefined, postNews: () => undefined, stop: () => undefined }),
  startNoticeLive: (options: unknown) => {
    live.started.push(options);
    return { focus: () => undefined, refresh: () => void (live.refreshed += 1), sessionOk: () => undefined, news: () => undefined, stop: () => undefined };
  },
}));

const { NoticesProvider, useNotices } = await import('@/views/notices/provider');

const INBOX: NoticeInboxDTO = { enabled: true, unreadCount: 1, urgentCount: 0, latestSeq: 7, soundOn: true, items: [{ noticeId: 'n-7', seq: 7, kind: 'task_new', priority: 'normal', params: {} } as unknown as NoticeItemDTO] };
const api = {} as NoticesConfig['api'];

/** Renders the shell for one person, as the layout does. */
function shell(userId: string) {
  const config: NoticesConfig = { api, realtime: { supabaseUrl: 'http://127.0.0.1:54321', supabasePublishableKey: 'synthetic', userId } };
  const beside = (NoticesProvider({ config, children: null }) as ReactElement<{ children: ReactElement[] }>).props.children[1] as ReactElement<{ config: NoticesConfig }>;
  const host = beside.type as (props: { config: NoticesConfig }) => unknown;
  const render = () => hooks.render(() => host(beside.props));
  render();
  const options = live.started.at(-1) as NoticeLiveOptions;
  return {
    options,
    emit: (s: Partial<NoticeLiveState>) => {
      options.onState({ mode: 'live', stale: false, inbox: null, otherPerson: false, ...s });
      render();
    },
  };
}

let asked: Array<{ path: string; person: string | null }>;
let answer: () => Response;

beforeEach(() => {
  asked = [];
  answer = () => new Response(JSON.stringify({ error: 'session', reason: 'other_person' }), { status: 401 });
  Object.assign(live, { started: [], refreshed: 0 });
  startSoundLeader.mockClear();
  const events = { addEventListener: () => undefined, removeEventListener: () => undefined };
  vi.stubGlobal('window', events);
  vi.stubGlobal('document', { ...events, visibilityState: 'hidden', hasFocus: () => false });
  vi.stubGlobal('requestAnimationFrame', () => 0);
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal('fetch', async (input: string, init?: RequestInit) => {
    asked.push({ path: input.split('&')[0]!, person: new Headers(init?.headers).get(NOTICE_PERSON_HEADER) });
    return answer();
  });
});
afterEach(() => {
  hooks.unmount();
  vi.unstubAllGlobals();
});

describe('the provider says for whom the page was made', () => {
  it('in the inbox read, whose refusal is passed on as another person', async () => {
    const s = shell(ANNA);
    await expect(s.options.read(null)).rejects.toMatchObject({ name: 'NoticeSessionEnded', otherPerson: true });
    expect(asked).toEqual([{ path: '/api/notices?view=inbox', person: ANNA }]);
  });

  it('in the history read, whose refusal makes the bell ask at once', async () => {
    shell(ANNA);
    expect(await useNotices()!.loadHistory(null)).toBeNull();
    expect(asked).toEqual([{ path: '/api/notices?view=history', person: ANNA }]);
    expect(live.refreshed).toBe(1);
  });

  it('when it asks for the sound lead', async () => {
    await shell(ANNA).options.takeLead?.();
    expect(startSoundLeader.mock.calls).toEqual([[ANNA]]);
  });

  it('and all three follow when the shell changes to somebody else', async () => {
    shell(ANNA);
    const s = shell(BELA);
    expect(live.started).toHaveLength(2);
    await s.options.read(null).catch(() => undefined);
    await useNotices()!.loadHistory(null);
    await s.options.takeLead?.();
    expect(asked.map((a) => a.person)).toEqual([BELA, BELA]);
    expect(startSoundLeader.mock.calls).toEqual([[BELA]]);
  });
});

describe('the list of an earlier person', () => {
  it('goes when the bell restarted for a new person and its very first read is refused', () => {
    shell(ANNA).emit({ inbox: INBOX });
    expect(useNotices()!.state.inbox?.items).toHaveLength(1);
    shell(BELA).emit({ mode: 'ended', stale: true, otherPerson: true });
    expect(useNotices()!.state).toMatchObject({ inbox: null, otherPerson: true, sessionEnded: true });
  });

  it('an ordinary refusal still keeps the list', () => {
    const s = shell(ANNA);
    s.emit({ inbox: INBOX });
    s.emit({ mode: 'ended', stale: true });
    expect(useNotices()!.state.inbox?.items).toHaveLength(1);
  });
});
