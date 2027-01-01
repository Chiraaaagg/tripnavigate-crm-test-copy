import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NoticeInboxDTO } from '@/modules/notices/contracts';
import {
  linkRetryDelay,
  NOTICE_HIDDEN_POLL_MS,
  NOTICE_NEWS_MESSAGE,
  NOTICE_POLL_MS,
  NoticeSessionEnded,
  startNoticeLive,
  startNoticeReadOkSignal,
  type NoticeChannelStatus,
  type NoticeLiveMode,
  type NoticeSignalChannel,
} from '@/modules/notices/live';

/** Speed plan A3: when the bell reads, in every mode, and how many requests an hour that makes. */

const MIN = 60_000;
const HOUR = 60 * MIN;

const inbox: NoticeInboxDTO = { enabled: true, unreadCount: 0, urgentCount: 0, latestSeq: 7, soundOn: false, items: [] };

function tab(o: { hidden?: boolean; leader?: boolean; link?: boolean } = {}) {
  const env = { hidden: o.hidden ?? false, leader: o.leader ?? false, link: o.link ?? true, answer: 'ok' as 'ok' | 'session' | 'down' };
  const reads: Array<{ at: number; afterSeq: number | null }> = [];
  const modes: NoticeLiveMode[] = [];
  let opened = 0;
  let handlers: { onChange: () => void; onStatus: (s: NoticeChannelStatus) => void } | null = null;
  const live = startNoticeLive({
    read: async (afterSeq) => {
      reads.push({ at: Date.now(), afterSeq });
      if (env.answer === 'session') throw new NoticeSessionEnded();
      if (env.answer === 'down') throw new Error('down');
      return inbox;
    },
    onState: (s) => {
      if (modes[modes.length - 1] !== s.mode) modes.push(s.mode);
    },
    isHidden: () => env.hidden,
    isLeader: () => env.leader,
    subscribe: (h) => {
      opened += 1;
      handlers = h;
      setTimeout(() => h.onStatus(env.link ? 'SUBSCRIBED' : 'CHANNEL_ERROR'), 500);
      return () => h.onStatus('CLOSED');
    },
  });
  /** Reads made in the next `ms`. */
  const during = async (ms: number) => {
    const before = reads.length;
    await vi.advanceTimersByTimeAsync(ms);
    return reads.length - before;
  };
  return { env, live, reads, modes, during, opened: () => opened, h: () => handlers!, mode: () => modes[modes.length - 1] };
}

beforeEach(() => {
  vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('requests per hour', () => {
  it.each([
    ['visible, live link up: the 5-minute safety read', {}, 12, 12],
    ['hidden, live link up, sound leader: the safety read', { hidden: true, leader: true }, 12, 12],
    ['hidden, live link up, not the leader', { hidden: true }, 0, 0],
    ['visible, live link down', { link: false }, 115, 125],
    ['hidden, live link down, sound leader', { hidden: true, leader: true, link: false }, 30, 30],
    ['hidden, live link down, not the leader', { hidden: true, link: false }, 0, 0],
  ] as const)('%s', async (_name, options, min, max) => {
    const t = tab(options);
    await vi.advanceTimersByTimeAsync(MIN);
    const n = await t.during(HOUR);
    expect(n).toBeGreaterThanOrEqual(min);
    expect(n).toBeLessThanOrEqual(max);
    t.live.stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('signed out: as before, at most one read an hour after the early probes, and no live link', async () => {
    const t = tab();
    t.env.answer = 'session';
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(t.mode()).toBe('ended');
    const opened = t.opened();
    expect(await t.during(HOUR)).toBe(1);
    expect(t.opened()).toBe(opened);
    t.live.stop();
  });

  it('reads failing in a hidden tab: three early retries, then only the leader, once per 2 minutes', async () => {
    const other = tab({ hidden: true });
    other.env.answer = 'down';
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(await other.during(HOUR)).toBe(0);
    other.live.stop();
    const leader = tab({ hidden: true, leader: true });
    leader.env.answer = 'down';
    await vi.advanceTimersByTimeAsync(5 * MIN);
    const n = await leader.during(HOUR);
    expect(n).toBeGreaterThanOrEqual(25);
    expect(n).toBeLessThanOrEqual(31);
    leader.live.stop();
  });
});

describe('a live link that delivers nothing', () => {
  it('a notice nobody was told about is read within about 5 minutes, as a full read', async () => {
    const t = tab();
    await vi.advanceTimersByTimeAsync(MIN);
    const before = t.reads.length;
    expect(t.mode()).toBe('live');
    expect(await t.during(5 * MIN)).toBe(1);
    expect(t.reads[before]!.afterSeq).toBeNull();
    t.live.stop();
  });

  it('events that do arrive put the safety read off', async () => {
    const t = tab();
    await vi.advanceTimersByTimeAsync(4 * MIN);
    t.h().onChange();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await t.during(4 * MIN)).toBe(0);
    t.live.stop();
  });

  it('the session ends while the link stays up: noticed in about 5 minutes, and then the link is closed', async () => {
    const t = tab();
    await vi.advanceTimersByTimeAsync(MIN);
    t.env.answer = 'session';
    await vi.advanceTimersByTimeAsync(5 * MIN + 10_000);
    expect(t.mode()).toBe('ended');
    t.live.stop();
  });

  it('a hidden leader without the link: urgent notices wait at most about 2 minutes, also with inexact timers', async () => {
    const t = tab({ hidden: true, leader: true, link: false });
    await vi.advanceTimersByTimeAsync(HOUR);
    const gaps = t.reads.slice(1).map((r, i) => r.at - t.reads[i]!.at);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(NOTICE_HIDDEN_POLL_MS);
    t.live.stop();
  });
});

describe('events, visibility and the link', () => {
  it('live and hidden: an event still reads within about a second, so sound and pop-ups work', async () => {
    const t = tab({ hidden: true, leader: true });
    await vi.advanceTimersByTimeAsync(MIN);
    t.h().onChange();
    expect(await t.during(1_000)).toBeGreaterThanOrEqual(1);
    t.live.stop();
  });

  it('visible again: one read at once (window focus and visible together), the 30 s poll is back, the link is tried at once', async () => {
    const t = tab({ hidden: true, link: false });
    await vi.advanceTimersByTimeAsync(30 * MIN);
    const opened = t.opened();
    expect(opened, 'a hidden tab that does not lead leaves the link alone').toBe(1);
    t.env.hidden = false;
    const before = t.reads.length;
    t.live.focus();
    t.live.focus();
    await vi.advanceTimersByTimeAsync(0);
    expect(t.reads.slice(before).map((r) => r.afterSeq)).toEqual([null]);
    expect(t.opened()).toBe(opened + 1);
    expect(await t.during(NOTICE_POLL_MS)).toBe(1);
    t.live.stop();
  });

  it('the link is opened again after 5 s, 15 s, 1 min, 2 min, then every 5 min; when it is back: live, one full read, then only the safety read', async () => {
    expect([1, 2, 3, 4, 5, 9].map(linkRetryDelay)).toEqual([5_000, 15_000, MIN, 2 * MIN, 5 * MIN, 5 * MIN]);
    const t = tab({ link: false });
    await vi.advanceTimersByTimeAsync(4 * MIN);
    expect(t.opened()).toBe(5);
    expect(t.mode()).toBe('polling');
    t.env.link = true;
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(t.modes).toEqual(['connecting', 'polling', 'live']);
    expect(t.reads[t.reads.length - 1]!.afterSeq).toBeNull();
    expect(await t.during(HOUR)).toBe(12);
    // A link that held starts again with the short wait.
    const opened = t.opened();
    t.h().onStatus('CHANNEL_ERROR');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(t.opened()).toBe(opened + 1);
    t.live.stop();
  });

  it('a hidden tab that becomes the leader reads at its next tick when 2 minutes have passed', async () => {
    const t = tab({ hidden: true, link: false });
    await vi.advanceTimersByTimeAsync(20 * MIN);
    t.env.leader = true;
    expect(await t.during(NOTICE_POLL_MS)).toBe(1);
    expect(await t.during(NOTICE_HIDDEN_POLL_MS - NOTICE_POLL_MS)).toBe(0);
    t.live.stop();
  });

  it('news from another tab: only a hidden leader without the link reads, at once', async () => {
    const leader = tab({ hidden: true, leader: true, link: false });
    const other = tab({ hidden: true, link: false });
    const live = tab({ hidden: true, leader: true });
    await vi.advanceTimersByTimeAsync(MIN);
    for (const t of [leader, other, live]) t.live.news();
    await vi.advanceTimersByTimeAsync(0);
    expect(leader.reads.filter((r) => r.at >= MIN)).toHaveLength(1);
    expect(other.reads.filter((r) => r.at >= MIN)).toHaveLength(0);
    expect(live.reads.filter((r) => r.at >= MIN)).toHaveLength(0);
    for (const t of [leader, other, live]) t.live.stop();
  });

  it('the news signal is its own message and carries no data', () => {
    const made = { sent: [] as unknown[], onmessage: null as NoticeSignalChannel['onmessage'], postMessage: (m: unknown) => void made.sent.push(m), close: () => undefined };
    const onOk = vi.fn<() => void>();
    const onNews = vi.fn<() => void>();
    const signal = startNoticeReadOkSignal(onOk, { createChannel: () => made }, onNews);
    signal.postNews();
    expect(made.sent).toEqual([NOTICE_NEWS_MESSAGE]);
    made.onmessage!({ data: NOTICE_NEWS_MESSAGE });
    expect(onNews).toHaveBeenCalledTimes(1);
    expect(onOk).not.toHaveBeenCalled();
    signal.stop();
  });
});
