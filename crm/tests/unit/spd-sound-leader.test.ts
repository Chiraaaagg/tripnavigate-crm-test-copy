import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoticeInboxDTO } from '@/modules/notices/contracts';
import { NOTICE_HIDDEN_POLL_MS, NoticeSessionEnded, startNoticeLive, type NoticeLiveMode } from '@/modules/notices/live';

/**
 * Speed plan A3: the one tab that sounds urgent notices must be a tab that can
 * still read them. The real sound.ts runs once per tab here, over one fake Web
 * Locks manager that all tabs share, wired to the bell as provider.tsx does.
 */

const MIN = 60_000;
const ANNA = 'a0000000-0000-4000-8000-000000000001';
const BELA = 'b0000000-0000-4000-8000-000000000002';

/** navigator.locks with `ifAvailable`, as far as sound.ts uses it. */
function fakeLocks() {
  const holders = new Map<string, object>();
  return {
    held: () => holders.size > 0,
    request: async (name: string, _options: object, callback: (lock: object | null) => unknown) => {
      await Promise.resolve();
      if (holders.has(name)) return callback(null);
      const mine = {};
      holders.set(name, mine);
      try {
        return await callback(mine);
      } finally {
        await Promise.resolve();
        holders.delete(name);
      }
    },
  };
}

let locks: ReturnType<typeof fakeLocks>;

/** One hidden tab without the live link. */
async function tab(person = ANNA, signedIn: () => string = () => person) {
  vi.resetModules();
  const sound = await import('@/views/notices/sound');
  const env = { answer: 'ok' as 'ok' | 'session', seq: 7 };
  const reads: number[] = [];
  const shown: Array<{ seq: number | null; mode: NoticeLiveMode; leader: boolean }> = [];
  const live = startNoticeLive({
    read: async () => {
      reads.push(Date.now());
      if (env.answer === 'session') throw new NoticeSessionEnded();
      if (signedIn() !== person) throw new NoticeSessionEnded(true);
      return { enabled: true, unreadCount: 0, urgentCount: 0, latestSeq: env.seq, soundOn: true, items: [] } satisfies NoticeInboxDTO;
    },
    onState: (s) => shown.push({ seq: s.inbox?.latestSeq ?? null, mode: s.mode, leader: sound.isSoundLeader() }),
    subscribe: () => {
      throw new Error('no link');
    },
    isHidden: () => true,
    isLeader: sound.isSoundLeader,
    takeLead: () => sound.startSoundLeader(person),
    leaveLead: sound.stopSoundLeader,
  });
  return { env, live, reads, shown, sound };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  locks = fakeLocks();
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('navigator', { locks });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('who sounds the notices', () => {
  it('the bell of the leading tab goes away: another hidden tab leads and makes the timed reads', async () => {
    const first = await tab();
    await vi.advanceTimersByTimeAsync(1_000);
    const second = await tab();
    await vi.advanceTimersByTimeAsync(MIN);
    expect([first.sound.isSoundLeader(), second.sound.isSoundLeader()]).toEqual([true, false]);
    first.live.stop();
    expect(first.sound.isSoundLeader()).toBe(false);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(second.sound.isSoundLeader()).toBe(true);
    const before = second.reads.length;
    await vi.advanceTimersByTimeAsync(2 * NOTICE_HIDDEN_POLL_MS);
    expect(second.reads.length - before).toBeGreaterThanOrEqual(2);
    second.live.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(locks.held()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('the session of the leading tab ends: the other tab leads; the ended tab asks again only when it is back', async () => {
    const first = await tab();
    await vi.advanceTimersByTimeAsync(1_000);
    const second = await tab();
    first.env.answer = 'session';
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(first.shown.at(-1)!.mode).toBe('ended');
    expect(first.sound.isSoundLeader()).toBe(false);
    expect(second.sound.isSoundLeader()).toBe(true);
    second.live.stop();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(first.sound.isSoundLeader(), 'still ended: it does not ask').toBe(false);
    expect(locks.held()).toBe(false);
    first.live.stop();
  });

  it('the only tab: when its session is back it leads again before the new notices are shown, so they sound', async () => {
    const t = await tab();
    await vi.advanceTimersByTimeAsync(1_000);
    t.env.answer = 'session';
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(t.shown.at(-1)!.mode).toBe('ended');
    expect(t.sound.isSoundLeader()).toBe(false);
    Object.assign(t.env, { answer: 'ok', seq: 8 });
    t.live.focus();
    await vi.advanceTimersByTimeAsync(1);
    expect(t.shown.find((s) => s.seq === 8)).toMatchObject({ leader: true });
    t.live.stop();
  });

  it('the bell starts again in the same tab (another person): it gets its own lock back at once', async () => {
    const t = await tab();
    await vi.advanceTimersByTimeAsync(1_000);
    t.sound.stopSoundLeader();
    await t.sound.startSoundLeader(ANNA);
    expect(t.sound.isSoundLeader()).toBe(true);
    t.live.stop();
  });

  it('a second person signs in in another tab: their own tab leads at once, and the old tab never sounds their notices', async () => {
    let now = ANNA;
    const old = await tab(ANNA, () => now);
    await vi.advanceTimersByTimeAsync(MIN);
    expect(old.sound.isSoundLeader()).toBe(true);
    now = BELA;
    const own = await tab(BELA, () => now);
    await vi.advanceTimersByTimeAsync(1);
    expect(own.sound.isSoundLeader()).toBe(true);
    old.env.seq = 8;
    await vi.advanceTimersByTimeAsync(2 * NOTICE_HIDDEN_POLL_MS);
    expect(old.shown.at(-1)).toMatchObject({ seq: null, mode: 'ended' });
    expect(old.shown.some((s) => s.seq === 8)).toBe(false);
    expect([old.sound.isSoundLeader(), own.sound.isSoundLeader()]).toEqual([false, true]);
    old.live.stop();
    own.live.stop();
  });

  it('a browser that never answers holds nobody up', async () => {
    vi.stubGlobal('navigator', { locks: { request: () => new Promise(() => undefined) } });
    vi.resetModules();
    const sound = await import('@/views/notices/sound');
    const asked = vi.fn<() => void>();
    void sound.startSoundLeader(ANNA).then(asked);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(asked).toHaveBeenCalled();
    expect(sound.isSoundLeader()).toBe(false);
  });
});
