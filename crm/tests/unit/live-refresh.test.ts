import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUSY_RETRY_MS,
  CONNECT_TIMEOUT_MS,
  DEBOUNCE_MS,
  LINK_RETRY_MS,
  POLL_WAITS_MS,
  SAFETY_REFRESH_MS,
  startLiveRefresh,
  type ChannelStatus,
  type LiveMode,
} from '@/modules/deals/live-refresh';

/** LiveDealsRefresh logic: Realtime change -> debounced router.refresh(); fallback polling. */

let refresh: ReturnType<typeof vi.fn<() => void>>;
let modes: LiveMode[];
let handlers: { onChange: () => void; onStatus: (s: ChannelStatus) => void };
let unsubscribe: ReturnType<typeof vi.fn<() => void>>;

let busy = false;
const start = (subscribe?: Parameters<typeof startLiveRefresh>[0]['subscribe']) =>
  startLiveRefresh({
    refresh,
    isBusy: () => busy,
    onMode: (m) => modes.push(m),
    subscribe:
      subscribe ??
      ((h) => {
        handlers = h;
        return unsubscribe;
      }),
  });

beforeEach(() => {
  vi.useFakeTimers();
  refresh = vi.fn<() => void>();
  modes = [];
  unsubscribe = vi.fn<() => void>();
  busy = false;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('live deal refresh', () => {
  it('goes live on SUBSCRIBED and debounces a burst of changes into one refresh', () => {
    const stop = start();
    handlers.onStatus('SUBSCRIBED');
    expect(modes).toEqual(['connecting', 'live']);

    for (let i = 0; i < 5; i += 1) {
      handlers.onChange();
      vi.advanceTimersByTime(200);
    }
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(refresh).toHaveBeenCalledTimes(1);

    handlers.onChange();
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    stop();
  });

  it('a repeated SUBSCRIBED while live (token renewed, the server subscribed again) refreshes once; the first never does', () => {
    const stop = start();
    handlers.onStatus('SUBSCRIBED');
    vi.advanceTimersByTime(DEBOUNCE_MS * 2);
    expect(refresh).not.toHaveBeenCalled();
    handlers.onStatus('SUBSCRIBED');
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(modes).toEqual(['connecting', 'live']);
    stop();
  });

  it('never refreshes from the payload itself: the change handler takes no data', () => {
    start();
    handlers.onStatus('SUBSCRIBED');
    expect(handlers.onChange.length).toBe(0);
  });

  it('live mode still refreshes on a slow safety interval (lost access sends no event)', () => {
    start();
    handlers.onStatus('SUBSCRIBED');
    vi.advanceTimersByTime(SAFETY_REFRESH_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it.each<ChannelStatus>(['CHANNEL_ERROR', 'TIMED_OUT', 'CLOSED'])('%s -> polling after growing waits: 30 s, 1 min, 2 min, then every 5 min', (status) => {
    start();
    handlers.onStatus(status);
    expect(modes).toEqual(['connecting', 'polling']);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    // Catch-up refresh: debounced, never synchronous (a click made meanwhile must survive).
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(POLL_WAITS_MS).toEqual([30_000, 60_000, 120_000, 300_000]);
    vi.advanceTimersByTime(30_000 - DEBOUNCE_MS);
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(60_000 + 120_000);
    expect(refresh).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(300_000 * 2);
    expect(refresh).toHaveBeenCalledTimes(6);
  });

  it('no refresh while a navigation is pending (CI T15 regression): it waits, then runs once', () => {
    start();
    busy = true; // the user clicked a deal link; the next page is loading
    handlers.onStatus('CHANNEL_ERROR'); // Realtime unavailable -> catch-up due
    vi.advanceTimersByTime(DEBOUNCE_MS + BUSY_RETRY_MS * 5);
    expect(refresh).not.toHaveBeenCalled();
    handlers.onChange(); // more changes while busy: still nothing
    vi.advanceTimersByTime(DEBOUNCE_MS + BUSY_RETRY_MS * 5);
    expect(refresh).not.toHaveBeenCalled();
    busy = false; // navigation finished (or was abandoned)
    vi.advanceTimersByTime(BUSY_RETRY_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(BUSY_RETRY_MS * 3);
    expect(refresh).toHaveBeenCalledTimes(1); // retries coalesce into one refresh
  });

  it('subscribing alone never refreshes (no refresh on the first subscribe)', () => {
    start();
    handlers.onStatus('SUBSCRIBED');
    vi.advanceTimersByTime(SAFETY_REFRESH_MS - 1);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('falls back to polling when the channel never subscribes', () => {
    start();
    vi.advanceTimersByTime(CONNECT_TIMEOUT_MS);
    expect(modes.at(-1)).toBe('polling');
    vi.advanceTimersByTime(POLL_WAITS_MS[0]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('falls back to polling when Realtime cannot be set up at all', () => {
    start(() => {
      throw new Error('realtime unavailable');
    });
    expect(modes).toEqual(['connecting', 'polling']);
    vi.advanceTimersByTime(POLL_WAITS_MS[0]);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it('stop() clears timers, pending debounce and the subscription', () => {
    const stop = start();
    handlers.onStatus('SUBSCRIBED');
    handlers.onChange();
    busy = true;
    handlers.onChange();
    vi.advanceTimersByTime(DEBOUNCE_MS); // a busy-retry is now pending
    stop();
    stop();
    busy = false;
    vi.advanceTimersByTime(SAFETY_REFRESH_MS * 2);
    expect(refresh).not.toHaveBeenCalled();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('opens the link again after growing waits; when it is back: live, one catch-up refresh, the poll stops', () => {
    let opened = 0;
    const stop = start((h) => {
      opened += 1;
      handlers = h;
      return unsubscribe;
    });
    handlers.onStatus('CHANNEL_ERROR');
    expect(opened).toBe(1);
    vi.advanceTimersByTime(LINK_RETRY_MS[0]);
    expect(opened).toBe(2);
    handlers.onStatus('CHANNEL_ERROR');
    vi.advanceTimersByTime(LINK_RETRY_MS[1] - 1);
    expect(opened, 'the second wait is longer').toBe(2);
    vi.advanceTimersByTime(1);
    expect(opened).toBe(3);
    const before = refresh.mock.calls.length;
    handlers.onStatus('SUBSCRIBED');
    expect(modes).toEqual(['connecting', 'polling', 'live']);
    vi.advanceTimersByTime(DEBOUNCE_MS);
    expect(refresh).toHaveBeenCalledTimes(before + 1);
    vi.advanceTimersByTime(SAFETY_REFRESH_MS - DEBOUNCE_MS - 1);
    expect(refresh).toHaveBeenCalledTimes(before + 1);
    stop();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['live', 'polling'] as const)('a hidden tab never refreshes (%s); visible again: one refresh at once', (mode) => {
    let hidden = false;
    let visible: () => void = () => undefined;
    let opened = 0;
    const stop = startLiveRefresh({
      refresh,
      onMode: (m) => modes.push(m),
      isHidden: () => hidden,
      listenVisible: (fn) => {
        visible = fn;
        return () => undefined;
      },
      subscribe: (h) => {
        opened += 1;
        handlers = h;
        return unsubscribe;
      },
    });
    hidden = true;
    handlers.onStatus(mode === 'live' ? 'SUBSCRIBED' : 'CHANNEL_ERROR');
    handlers.onChange();
    vi.advanceTimersByTime(60 * 60_000);
    expect(refresh).not.toHaveBeenCalled();
    expect(opened, 'the link waits for the person too').toBe(1);
    hidden = false;
    visible();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(opened).toBe(mode === 'live' ? 1 : 2);
    visible();
    expect(refresh, 'nothing due: no refresh').toHaveBeenCalledTimes(1);
    stop();
  });
});
