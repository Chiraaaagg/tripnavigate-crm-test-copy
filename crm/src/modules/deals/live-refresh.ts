/**
 * Live deal refresh (browser side, framework-free so it can be unit tested).
 *
 * A Realtime change on public.deals NEVER renders data: it only schedules a
 * debounced refresh, and the server reloads the page through the existing RLS
 * queries and DTOs (so Purchase never receives commercial values, and a row
 * the viewer may not see is never shown).
 *
 * Modes:
 *   connecting -> live      the channel subscribed; refresh on change (debounced)
 *   connecting -> polling   Realtime failed, closed or did not subscribe within
 *                           CONNECT_TIMEOUT_MS; refresh after POLL_WAITS_MS
 *                           (30 s, 1 min, 2 min, then every 5 min)
 *   polling -> live         the link is opened again after LINK_RETRY_MS (5 s,
 *                           15 s, 1 min, 2 min, then every 5 min); when it is
 *                           back, one debounced catch-up refresh
 * Live mode also refreshes every SAFETY_REFRESH_MS, because a viewer who LOSES
 * access to a deal (owner changed in Bitrix) receives no event for it. A repeated
 * SUBSCRIBED while live (the server subscribes again after a token renewal) is
 * followed by one debounced refresh.
 *
 * A hidden tab never refreshes and never opens the link again. What was due is
 * remembered and happens once, as soon as the tab is visible; the waits then
 * start from the beginning.
 *
 * A refresh never interrupts a navigation: router.refresh() while a link click
 * is still loading re-renders the CURRENT page and the click is lost (CI T15,
 * 5 Oct 2026: Realtime unavailable -> immediate catch-up refresh -> the deal
 * link did not open). So every refresh is postponed while `isBusy()` says a
 * navigation is pending, and the catch-up after a fallback is debounced like
 * any change instead of firing at once. The first subscribe never refreshes.
 */

export const DEBOUNCE_MS = 1_000;
/** Waits between refreshes without the live link; the last one repeats. */
export const POLL_WAITS_MS = [30_000, 60_000, 120_000, 300_000] as const;
export const CONNECT_TIMEOUT_MS = 10_000;
export const SAFETY_REFRESH_MS = 5 * 60_000;
/** While a navigation is pending, a due refresh is retried after this delay. */
export const BUSY_RETRY_MS = 1_000;
/** Waits before the link is opened again; the last one repeats. */
export const LINK_RETRY_MS = [5_000, 15_000, 60_000, 120_000, 300_000] as const;
/** A link that was up this long starts the waits from the beginning when it drops. */
export const LINK_STABLE_MS = 60_000;

export type LiveMode = 'connecting' | 'live' | 'polling';

/** Supabase channel states we react to (subset of REALTIME_SUBSCRIBE_STATES). */
export type ChannelStatus = 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR';

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface LiveRefreshOptions {
  refresh: () => void;
  onMode: (mode: LiveMode) => void;
  /**
   * Opens the subscription. Calls onChange for every change and onStatus for
   * channel status. Returns an unsubscribe function. May throw (treated as
   * Realtime unavailable).
   */
  subscribe: (handlers: { onChange: () => void; onStatus: (status: ChannelStatus) => void }) => () => void;
  /** True while a page navigation is pending; refreshes wait until it is false. */
  isBusy?: () => boolean;
  /** True while the tab is hidden (default: never). */
  isHidden?: () => boolean;
  /** Calls back each time the tab becomes visible; returns the unlisten function. */
  listenVisible?: (onVisible: () => void) => () => void;
  timers?: Timers;
  now?: () => number;
}

const defaultTimers: Timers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
};

const waitAt = (waits: readonly number[], n: number) => waits[Math.min(n, waits.length - 1)]!;

/** Starts live refresh; returns a stop function (idempotent). */
export function startLiveRefresh(options: LiveRefreshOptions): () => void {
  const timers = options.timers ?? defaultTimers;
  const now = options.now ?? (() => Date.now());
  const isHidden = options.isHidden ?? (() => false);
  let mode: LiveMode = 'connecting';
  let stopped = false;
  let debounce: unknown = null;
  let busyRetry: unknown = null;
  let connectTimer: unknown = null;
  /** The next refresh without an event: the safety refresh (live) or the fallback (polling). */
  let tick: unknown = null;
  let ticks = 0;
  let linkTimer: unknown = null;
  let linkAttempts = 0;
  let liveSince: number | null = null;
  let unsubscribe: (() => void) | null = null;
  /** Each opened channel gets its own generation; callbacks of a removed channel are ignored. */
  let generation = 0;
  /** Work a hidden tab put off until it is visible. */
  let refreshDue = false;
  let linkDue = false;

  const clear = (handle: unknown) => {
    if (handle !== null) timers.clearTimeout(handle);
  };

  /** The only way a refresh happens: never while stopped, hidden or during a navigation. */
  const refreshNow = () => {
    if (stopped) return;
    if (isHidden()) {
      refreshDue = true;
      return;
    }
    if (options.isBusy?.()) {
      if (busyRetry === null) {
        busyRetry = timers.setTimeout(() => {
          busyRetry = null;
          refreshNow();
        }, BUSY_RETRY_MS);
      }
      return;
    }
    refreshDue = false;
    options.refresh();
  };

  const setMode = (next: LiveMode) => {
    if (mode === next) return;
    mode = next;
    options.onMode(next);
  };

  function armTick() {
    clear(tick);
    tick = timers.setTimeout(() => {
      ticks += 1;
      refreshNow();
      armTick();
    }, mode === 'live' ? SAFETY_REFRESH_MS : waitAt(POLL_WAITS_MS, ticks));
  }

  function onChange() {
    if (stopped) return;
    clear(debounce);
    debounce = timers.setTimeout(() => {
      debounce = null;
      refreshNow();
    }, DEBOUNCE_MS);
  }

  // Removing the channel reports CLOSED synchronously. The generation moves on first,
  // so that call finds nothing to do instead of recursing (BR-25).
  function closeChannel() {
    clear(connectTimer);
    connectTimer = null;
    generation += 1;
    const unsubscribeChannel = unsubscribe;
    unsubscribe = null;
    unsubscribeChannel?.();
  }

  function armLinkRetry() {
    clear(linkTimer);
    linkTimer = timers.setTimeout(() => {
      linkTimer = null;
      if (isHidden()) {
        linkDue = true;
        return;
      }
      linkAttempts += 1;
      openChannel();
    }, waitAt(LINK_RETRY_MS, linkAttempts));
  }

  /** The link is down: for the first time (connecting or live) or after another failed attempt (polling). */
  function fallBack() {
    if (stopped) return;
    if (liveSince !== null && now() - liveSince >= LINK_STABLE_MS) linkAttempts = 0;
    liveSince = null;
    closeChannel();
    armLinkRetry();
    if (mode === 'polling') return;
    setMode('polling');
    ticks = 0;
    armTick();
    // The page may have missed changes while connecting: catch up, debounced
    // (never synchronously, so a click made meanwhile is not cancelled).
    onChange();
  }

  const onStatus = (status: ChannelStatus) => {
    if (stopped) return;
    if (status !== 'SUBSCRIBED') {
      fallBack();
      return;
    }
    clear(connectTimer);
    connectTimer = null;
    if (mode === 'live') {
      // The server subscribed again (new token): a change in between sent no event.
      onChange();
      return;
    }
    const returned = mode === 'polling';
    liveSince = now();
    setMode('live');
    armTick();
    // Changes made while the link was down sent no event.
    if (returned) onChange();
  };

  function openChannel() {
    clear(linkTimer);
    linkTimer = null;
    linkDue = false;
    clear(connectTimer);
    connectTimer = timers.setTimeout(fallBack, CONNECT_TIMEOUT_MS);
    const gen = generation;
    try {
      const close = options.subscribe({
        onChange: () => {
          if (gen === generation) onChange();
        },
        onStatus: (status) => {
          if (gen === generation) onStatus(status);
        },
      });
      // Failed while it was being opened: nothing else holds it.
      if (gen === generation) unsubscribe = close;
      else close();
    } catch {
      fallBack();
    }
  }

  const unlisten = options.listenVisible?.(() => {
    if (stopped) return;
    if (refreshDue) refreshNow();
    if (mode === 'polling') {
      ticks = 0;
      armTick();
    }
    if (linkDue) {
      linkAttempts = 0;
      openChannel();
    }
  });

  options.onMode(mode);
  openChannel();

  return () => {
    if (stopped) return;
    stopped = true;
    clear(debounce);
    clear(busyRetry);
    clear(tick);
    clear(linkTimer);
    closeChannel();
    unlisten?.();
  };
}
