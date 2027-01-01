import type { NoticeInboxDTO, NoticeItemDTO } from './contracts';

/**
 * Bell catch-up (browser side, framework-free so it can be unit tested;
 * modelled on deals/live-refresh.ts). Contract 9.4.
 *
 * A Realtime event on public.staff_notices (filter recipient_user_id=eq.<uid>)
 * NEVER renders its payload: it only schedules a debounced (1 s) re-read
 * through the server (notice_inbox, which applies the access re-check).
 *
 *   start, every (re)subscribe, tab focus / visible  -> full first-page read
 *   Realtime event (debounced 1 s)                   -> read after latestSeq;
 *       when that brings no new rows the event was a read / done / resolve
 *       elsewhere, so a full first-page read follows
 *   live -> events drive the reads. A link can be confirmed and still deliver
 *       nothing (stalled change stream, session no longer valid), so there is one
 *       full safety read when 5 min passed without any read: in a visible tab,
 *       and among hidden tabs only in the one that leads the sound
 *   Realtime closed / error / not subscribed in 10 s -> polling mode: a full
 *       read catches up, then a read after latestSeq every 30 s while the tab
 *       is visible. The link is opened again after 5 s, 15 s, 1 min, 2 min,
 *       then every 5 min; when it is back, mode 'live' and a full read
 *   polling mode in a hidden tab -> only the tab that leads the sound and the
 *       pop-ups reads, once per 2 min, and only that tab opens the link again.
 *       news() (another tab saw new notices) makes it read at once. Every other
 *       hidden tab waits until it is visible
 *   a failed read keeps the last list, sets `stale` ("Notices may be out of
 *       date — retrying") and retries after 5 s, 15 s, 60 s, then every 60 s;
 *       any success clears it. In a hidden tab only the three early retries
 *       run everywhere; after them only the leader tries, once per 2 min
 * Reads never overlap: a read requested while one runs is queued (the full
 * kind wins).
 *   notices switched off (a read answers enabled: false) -> the timed reads stop;
 *       only a Realtime event, a (re)subscribe, focus / visible or refresh()
 *       reads again, and a read that answers enabled: true restarts them
 *
 * Session ended (S4 contract 2.6 item 9). The reader throws NoticeSessionEnded
 * when the server refuses the read because the session is over (401).
 *   first refusal                  -> like any other failure (stale, 5 s retry,
 *       the 30 s poll keeps running). One refusal can be a cookie-refresh race
 *       between two tabs, so it never silences urgent notices on its own.
 *   the next read, at least 5 s after the first refusal, refused again
 *       -> mode 'ended': the poll, the retry and the debounce stop, the Realtime
 *       channel is removed, `stale` stays true and the last list is kept. A
 *       successful read or any other failure in between resets the count.
 *   while ended the only reads are probes: 5 min after entering, 15 min after
 *       that, then every hour, plus one on focus() / refresh() when at least
 *       10 s have passed since the last probe. A failed probe changes nothing
 *       shown (the ended state is announced once).
 *   an ended tab gives the sound / pop-up lead to another tab and asks for it
 *       again when a probe succeeds
 *   a probe that succeeds -> the result is shown, the poll restarts and the
 *       channel is opened again (mode 'connecting', fresh 10 s connect timeout)
 *   another tab read notices successfully (sessionOk(), fed by the cross-tab
 *       signal below) -> probe at once, or 10 s after the last probe when one
 *       was that recent. Review 10b finding 1: the person signed in again in
 *       another tab, so this tab must not wait for its hourly probe. A truly signed-out set of tabs never
 *       reads successfully, so the signal adds no requests there.
 *
 * Another person signed in (NoticeSessionEnded with otherPerson). That is no
 * cookie race, so one refusal is enough: mode 'ended' with `otherPerson`, and
 * the notices shown are dropped. There are no timed probes and sessionOk() is
 * ignored (it tells of the other person's reads); only focus() / refresh()
 * asks again, so the tab is back when its own person is.
 */

export const NOTICE_DEBOUNCE_MS = 1_000;
export const NOTICE_POLL_MS = 30_000;
export const NOTICE_CONNECT_TIMEOUT_MS = 10_000;
export const NOTICE_RETRY_MS = [5_000, 15_000, 60_000] as const;
export const NOTICE_RETRY_STEADY_MS = 60_000;
/** Polling mode in a hidden tab: the leader tab reads this often, the others not at all. */
export const NOTICE_HIDDEN_POLL_MS = 120_000;
/** Live mode: a full read when nothing was read for this long. */
export const NOTICE_LIVE_READ_MS = 300_000;
/** Waits before the Realtime link is opened again, then every NOTICE_LINK_RETRY_STEADY_MS. */
export const NOTICE_LINK_RETRY_MS = [5_000, 15_000, 60_000, 120_000] as const;
export const NOTICE_LINK_RETRY_STEADY_MS = 300_000;
/** A link that was up this long starts the waits from the beginning when it drops. */
export const NOTICE_LINK_STABLE_MS = 60_000;
/** Coming back to a visible tab opens the link again at once, at most this often. */
export const NOTICE_LINK_FOCUS_MIN_MS = 10_000;
/** Items kept in memory (first page plus incremental arrivals). */
export const NOTICE_KEEP = 100;
/** A second session refusal enters ended mode only this long after the first. */
export const NOTICE_ENDED_CONFIRM_MS = 5_000;
/**
 * Probe delays while ended, read as gaps (lead decision, 26 Nov 2026): the first
 * probe 5 min after entering ended mode, the second 15 min after the first (so
 * 20 min after entering), then one every hour (NOTICE_ENDED_PROBE_STEADY_MS).
 */
export const NOTICE_ENDED_PROBE_MS = [300_000, 900_000] as const;
/** Probe delay while ended after the early probes. */
export const NOTICE_ENDED_PROBE_STEADY_MS = 3_600_000;
/** focus() / refresh() probe while ended only this long after the last probe. */
export const NOTICE_ENDED_FOCUS_MIN_MS = 10_000;

export type NoticeLiveMode = 'connecting' | 'live' | 'polling' | 'ended';
export type NoticeChannelStatus = 'SUBSCRIBED' | 'TIMED_OUT' | 'CLOSED' | 'CHANNEL_ERROR';

/** Thrown by NoticeLiveOptions.read when the server refused the read because the session ended. */
export class NoticeSessionEnded extends Error {
  /** otherPerson: the session belongs to somebody else than the person the page was made for. */
  constructor(readonly otherPerson = false) {
    super('session ended');
    this.name = 'NoticeSessionEnded';
  }
}

export interface NoticeLiveState {
  mode: NoticeLiveMode;
  /** The last read failed; the list shown is the last good one. */
  stale: boolean;
  inbox: NoticeInboxDTO | null;
  /** Ended because somebody else is signed in now; `inbox` then holds no notices. */
  otherPerson: boolean;
}

export interface NoticeTimers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  setInterval(fn: () => void, ms: number): unknown;
  clearInterval(handle: unknown): void;
}

export interface NoticeLiveOptions {
  /**
   * notice_inbox through the server: afterSeq null = first page. Null result = signed out / not available.
   * Throws NoticeSessionEnded when the session ended; any other throw is an ordinary failure.
   */
  read: (afterSeq: number | null) => Promise<NoticeInboxDTO | null>;
  onState: (state: NoticeLiveState) => void;
  /** Opens the Realtime channel; returns an unsubscribe function. May throw (treated as unavailable). */
  subscribe: (handlers: { onChange: () => void; onStatus: (status: NoticeChannelStatus) => void }) => () => void;
  timers?: NoticeTimers;
  /** Milliseconds clock (default Date.now); used for the 5 s confirmation, the probe spacing and the hidden-tab waits. */
  now?: () => number;
  /** True while the tab is hidden (default: never). */
  isHidden?: () => boolean;
  /** True in the one tab that plays the sound and shows the pop-ups (default: no). */
  isLeader?: () => boolean;
  /**
   * Asks to be that tab: at the start and when an ended session is back. Settles when isLeader() is known, and
   * never rejects. The notices of the first read after a recovery wait for it, or nobody would sound them.
   */
  takeLead?: () => Promise<void>;
  /** Gives the lead to another tab: on stop() and while the session is ended. */
  leaveLead?: () => void;
}

export interface NoticeLiveHandle {
  /** Tab focus or visibilitychange to visible. */
  focus(): void;
  /** After a local mark / done: re-read the first page. */
  refresh(): void;
  /** Another tab read notices successfully: while ended, probe now (or once the 10 s spacing allows). */
  sessionOk(): void;
  /** Another tab just saw new notices: a hidden leader without the live link reads now instead of at its 2-minute read. */
  news(): void;
  stop(): void;
}

const defaultTimers: NoticeTimers = {
  setTimeout: (fn, ms) => globalThis.setTimeout(fn, ms),
  clearTimeout: (h) => globalThis.clearTimeout(h as ReturnType<typeof setTimeout>),
  setInterval: (fn, ms) => globalThis.setInterval(fn, ms),
  clearInterval: (h) => globalThis.clearInterval(h as ReturnType<typeof setInterval>),
};

/** Merges an incremental read into the shown inbox (new rows first, no duplicates, counts from the server). */
export function mergeInbox(current: NoticeInboxDTO | null, next: NoticeInboxDTO): NoticeInboxDTO {
  if (!current || !next.enabled) return next;
  const seen = new Set(next.items.map((i) => i.noticeId));
  const items: NoticeItemDTO[] = [...next.items, ...current.items.filter((i) => !seen.has(i.noticeId))]
    .sort((a, b) => b.seq - a.seq)
    .slice(0, NOTICE_KEEP);
  return { ...next, items, latestSeq: next.latestSeq ?? current.latestSeq };
}

/** Retry delay after the n-th consecutive failure (1-based). */
export function retryDelay(failures: number): number {
  return failures <= NOTICE_RETRY_MS.length ? NOTICE_RETRY_MS[failures - 1]! : NOTICE_RETRY_STEADY_MS;
}

/** Wait before the n-th attempt (1-based) to open the Realtime link again. */
export function linkRetryDelay(attempt: number): number {
  return attempt <= NOTICE_LINK_RETRY_MS.length ? NOTICE_LINK_RETRY_MS[attempt - 1]! : NOTICE_LINK_RETRY_STEADY_MS;
}

/** Delay before the n-th probe while ended (1-based): 5 min, then 15 min, then every hour. */
export function endedProbeDelay(probe: number): number {
  return probe <= NOTICE_ENDED_PROBE_MS.length ? NOTICE_ENDED_PROBE_MS[probe - 1]! : NOTICE_ENDED_PROBE_STEADY_MS;
}

function isSessionEnded(error: unknown): boolean {
  return error instanceof NoticeSessionEnded || (error instanceof Error && error.name === 'NoticeSessionEnded');
}

export function startNoticeLive(options: NoticeLiveOptions): NoticeLiveHandle {
  const timers = options.timers ?? defaultTimers;
  const now = options.now ?? (() => Date.now());
  const isHidden = options.isHidden ?? (() => false);
  const isLeader = options.isLeader ?? (() => false);
  let state: NoticeLiveState = { mode: 'connecting', stale: false, inbox: null, otherPerson: false };
  let stopped = false;
  let running: 'full' | 'after' | null = null;
  let lastReadAt = 0;
  let queued: 'full' | 'after' | null = null;
  let failures = 0;
  let retry: unknown = null;
  let debounce: unknown = null;
  let unsubscribe: (() => void) | null = null;
  // True while the debounced read was caused by a Realtime event (not a poll).
  let pendingChange = false;
  let poll: unknown = null;
  // False once a read answers enabled: false (notices switched off).
  let noticesOn = true;
  let connectTimer: unknown = null;
  // Each opened channel gets its own generation; callbacks of a removed channel are ignored.
  let generation = 0;
  let linkTimer: unknown = null;
  let linkAttempts = 0;
  let linkTriedAt = 0;
  let liveSince: number | null = null;
  // Session ended: time of the first of two consecutive session refusals (null = none pending).
  let sessionRefusalAt: number | null = null;
  let probeTimer: unknown = null;
  let probeCount = 0;
  let lastProbeAt = 0;
  // sessionOk() while a probe is too recent: one probe as soon as the 10 s spacing allows.
  let soonTimer: unknown = null;

  // Timers are never exact: half a tick of slack, so a read is not put off by a whole tick.
  const unreadFor = (ms: number) => now() - lastReadAt >= ms - NOTICE_POLL_MS / 2;
  // Without the link a hidden tab reads on its own only when it leads the sound, and then once per 2 min.
  const hiddenReadDue = () => isLeader() && unreadFor(NOTICE_HIDDEN_POLL_MS);

  function pollTick() {
    if (state.mode === 'live') {
      if ((!isHidden() || isLeader()) && unreadFor(NOTICE_LIVE_READ_MS)) schedule('full');
    } else if (!isHidden() || hiddenReadDue()) schedule('after');
  }

  // The timer runs with and without the live link while notices are on; a tick
  // makes a request only when one is due.
  function updatePoll() {
    const on = !stopped && (state.mode === 'polling' || state.mode === 'live') && noticesOn;
    if (on && poll === null) poll = timers.setInterval(pollTick, NOTICE_POLL_MS);
    if (!on && poll !== null) {
      timers.clearInterval(poll);
      poll = null;
    }
  }

  const emit = (patch: Partial<NoticeLiveState>) => {
    state = { ...state, ...patch };
    if (!stopped) options.onState(state);
  };

  const schedule = (kind: 'full' | 'after') => {
    // While ended only probes read (they call runRead directly).
    if (stopped || state.mode === 'ended') return;
    if (running) {
      queued = queued === 'full' || kind === 'full' ? 'full' : 'after';
      return;
    }
    void runRead(kind);
  };

  const clearTimer = (handle: unknown) => {
    if (handle !== null) timers.clearTimeout(handle);
  };

  /** The list without any notice; the switches (sound, pop-ups) stay as they were. */
  const emptied = (): Partial<NoticeLiveState> => ({
    otherPerson: true,
    inbox: state.inbox && { ...state.inbox, items: [], unreadCount: 0, urgentCount: 0, latestSeq: null },
  });

  function stopProbes() {
    clearTimer(probeTimer);
    probeTimer = null;
    clearTimer(soonTimer);
    soonTimer = null;
  }

  function enterEnded(otherPerson: boolean) {
    sessionRefusalAt = null;
    failures = 0;
    queued = null;
    pendingChange = false;
    clearTimer(retry);
    retry = null;
    clearTimer(debounce);
    debounce = null;
    clearTimer(linkTimer);
    linkTimer = null;
    linkAttempts = 0;
    liveSince = null;
    emit({ mode: 'ended', stale: true, ...(otherPerson ? emptied() : {}) });
    updatePoll();
    lastProbeAt = now();
    probeCount = 0;
    if (!otherPerson) armProbe();
    closeChannel();
    options.leaveLead?.();
  }

  // Removing the channel reports CLOSED synchronously. The generation moves on first,
  // so that call finds nothing to do instead of recursing (BR-25).
  function closeChannel() {
    clearTimer(connectTimer);
    connectTimer = null;
    generation += 1;
    const unsubscribeChannel = unsubscribe;
    unsubscribe = null;
    try {
      unsubscribeChannel?.();
    } catch {
      /* the channel is gone either way */
    }
  }

  // After a failed read. A hidden tab wakes up but makes no request unless it is due.
  function armRetry() {
    clearTimer(retry);
    retry = timers.setTimeout(() => {
      retry = null;
      if (!isHidden() || failures <= NOTICE_RETRY_MS.length || hiddenReadDue()) schedule('full');
      else armRetry();
    }, retryDelay(failures));
  }

  // Opens the link again after a growing wait. A hidden tab does so only when it leads
  // the sound; the others keep the wait going and try as soon as they are visible.
  function armLinkRetry() {
    clearTimer(linkTimer);
    linkTimer = timers.setTimeout(() => {
      linkTimer = null;
      if (isHidden() && !isLeader()) {
        armLinkRetry();
        return;
      }
      linkAttempts += 1;
      openChannel();
    }, linkRetryDelay(linkAttempts + 1));
  }

  function armProbe() {
    if (stopped) return;
    clearTimer(probeTimer);
    probeTimer = timers.setTimeout(() => {
      probeTimer = null;
      probeCount += 1;
      // The ladder continues whatever this probe answers; a success clears it.
      armProbe();
      probe();
    }, endedProbeDelay(probeCount + 1));
  }

  function probe() {
    if (stopped || state.mode !== 'ended' || running) return;
    lastProbeAt = now();
    void runRead('full');
  }

  // A probe now, or one deferred to 10 s after the last probe (never dropped, never two pending).
  function probeSoon() {
    if (stopped || state.mode !== 'ended' || state.otherPerson || soonTimer !== null) return;
    const wait = Math.max(0, NOTICE_ENDED_FOCUS_MIN_MS - (now() - lastProbeAt));
    if (wait === 0 && !running) {
      probe();
      return;
    }
    soonTimer = timers.setTimeout(() => {
      soonTimer = null;
      probeSoon();
    }, wait === 0 ? 1_000 : wait);
  }

  function openChannel() {
    clearTimer(linkTimer);
    linkTimer = null;
    clearTimer(connectTimer);
    connectTimer = timers.setTimeout(() => {
      connectTimer = null;
      fallBack();
    }, NOTICE_CONNECT_TIMEOUT_MS);
    linkTriedAt = now();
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

  async function runRead(kind: 'full' | 'after'): Promise<void> {
    lastReadAt = now();
    const probing = state.mode === 'ended';
    const afterSeq = kind === 'after' ? (state.inbox?.latestSeq ?? null) : null;
    const effective: 'full' | 'after' = afterSeq === null ? 'full' : kind;
    running = effective;
    let followUp: 'full' | null = null;
    try {
      const result = await options.read(effective === 'full' ? null : afterSeq);
      if (stopped) return;
      if (probing) {
        await options.takeLead?.();
        if (stopped) return;
      }
      failures = 0;
      sessionRefusalAt = null;
      clearTimer(retry);
      retry = null;
      if (probing) stopProbes();
      noticesOn = result === null || result.enabled;
      updatePoll();
      const mode: Partial<NoticeLiveState> = probing ? { mode: 'connecting', otherPerson: false } : {};
      if (result === null) {
        emit({ ...mode, stale: false, inbox: null });
      } else if (effective === 'full') {
        emit({ ...mode, stale: false, inbox: result });
      } else {
        const fresh = result.items.length;
        emit({ ...mode, stale: false, inbox: mergeInbox(state.inbox, result) });
        if (fresh === 0 && pendingChange) followUp = 'full';
      }
      pendingChange = false;
      // A probe that succeeds opens the channel again (its SUBSCRIBED queues a full read).
      if (probing) openChannel();
    } catch (error) {
      if (stopped) return;
      const otherPerson = isSessionEnded(error) && (error as Partial<NoticeSessionEnded>).otherPerson === true;
      // A failed probe changes nothing shown (the next one is already armed), unless it finds somebody else.
      if (probing) {
        if (otherPerson && !state.otherPerson) {
          stopProbes();
          emit(emptied());
        }
        return;
      }
      if (otherPerson) {
        enterEnded(true);
        return;
      }
      if (isSessionEnded(error)) {
        const at = now();
        if (sessionRefusalAt !== null && at - sessionRefusalAt >= NOTICE_ENDED_CONFIRM_MS) {
          enterEnded(false);
          return;
        }
        if (sessionRefusalAt === null) sessionRefusalAt = at;
      } else {
        // Only two consecutive session refusals count.
        sessionRefusalAt = null;
      }
      failures += 1;
      emit({ stale: true });
      armRetry();
    } finally {
      running = null;
    }
    const next = followUp ?? queued;
    queued = null;
    if (next && !stopped) schedule(next);
  }

  const onChange = () => {
    if (stopped || state.mode === 'ended') return;
    clearTimer(debounce);
    debounce = timers.setTimeout(() => {
      debounce = null;
      pendingChange = true;
      schedule('after');
    }, NOTICE_DEBOUNCE_MS);
  };

  // The link is down: first time (connecting or live) or another failed attempt (polling).
  const fallBack = () => {
    if (stopped || state.mode === 'ended') return;
    const dropped = state.mode !== 'polling';
    if (liveSince !== null && now() - liveSince >= NOTICE_LINK_STABLE_MS) linkAttempts = 0;
    liveSince = null;
    closeChannel();
    armLinkRetry();
    if (!dropped) return;
    emit({ mode: 'polling' });
    updatePoll();
    if (!isHidden() || isLeader()) schedule('full');
  };

  const onStatus = (status: NoticeChannelStatus) => {
    if (stopped || state.mode === 'ended') return;
    if (status === 'SUBSCRIBED') {
      clearTimer(connectTimer);
      connectTimer = null;
      if (state.mode !== 'live') {
        liveSince = now();
        emit({ mode: 'live' });
        updatePoll();
      }
      // Every (re)subscribe catches up with a full read.
      schedule('full');
      return;
    }
    fallBack();
  };

  // While ended, focus / refresh probe at most once per 10 s; otherwise a full read.
  const readNow = () => {
    if (state.mode !== 'ended') {
      schedule('full');
      return;
    }
    if (now() - lastProbeAt >= NOTICE_ENDED_FOCUS_MIN_MS) probe();
  };

  const focus = () => {
    // Window focus and "visible" arrive together: the full read already on its way serves both.
    if (!stopped && !(state.mode !== 'ended' && running === 'full')) readNow();
    // No link and no attempt running: try it now instead of waiting out the delay.
    if (state.mode === 'polling' && linkTimer !== null && now() - linkTriedAt >= NOTICE_LINK_FOCUS_MIN_MS) openChannel();
  };

  void options.takeLead?.();
  options.onState(state);
  schedule('full');
  openChannel();

  return {
    focus,
    refresh: readNow,
    sessionOk: probeSoon,
    news: () => {
      if (!stopped && state.mode === 'polling' && isHidden() && isLeader()) schedule('after');
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearTimer(linkTimer);
      linkTimer = null;
      if (poll !== null) timers.clearInterval(poll);
      clearTimer(debounce);
      clearTimer(retry);
      clearTimer(probeTimer);
      probeTimer = null;
      clearTimer(soonTimer);
      soonTimer = null;
      closeChannel();
      options.leaveLead?.();
    },
  };
}

/*
 * Cross-tab "notices read ok" signal (review 10b finding 1). Every tab posts it
 * after a successful read; an ended tab that receives it calls sessionOk().
 * BroadcastChannel when the browser has it, otherwise a localStorage key and
 * the `storage` event (which fires in the other tabs only). The message carries
 * no data: a constant, or the time in the storage fallback. Every browser call
 * is wrapped, so a missing or blocked API only means no signal.
 */

export const NOTICE_READ_OK_CHANNEL = 'tn-notices-read-ok';
export const NOTICE_READ_OK_KEY = 'tn-notices-read-ok-at';
export const NOTICE_READ_OK_MESSAGE = 'read-ok';
/** "This tab just saw new notices" (no data): see NoticeLiveHandle.news(). */
export const NOTICE_NEWS_MESSAGE = 'news';
export const NOTICE_NEWS_KEY = 'tn-notices-news-at';

export interface NoticeSignalChannel {
  postMessage(message: unknown): void;
  close(): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

export interface NoticeReadOkEnv {
  createChannel?: ((name: string) => NoticeSignalChannel) | null;
  storage?: (() => { setItem(key: string, value: string): void } | null) | null;
  /** Subscribes to the storage event of other tabs (the changed key); returns the unsubscribe. */
  listenStorage?: ((onKey: (key: string | null) => void) => () => void) | null;
  now?: () => number;
}

export interface NoticeReadOkSignal {
  post(): void;
  postNews(): void;
  stop(): void;
}

function browserReadOkEnv(): NoticeReadOkEnv {
  return {
    createChannel: typeof BroadcastChannel === 'function' ? (name) => new BroadcastChannel(name) as unknown as NoticeSignalChannel : null,
    storage: () => {
      try {
        return globalThis.localStorage ?? null;
      } catch {
        return null;
      }
    },
    listenStorage:
      typeof globalThis.addEventListener === 'function'
        ? (onKey) => {
            const handler = (event: StorageEvent) => onKey(event.key);
            globalThis.addEventListener('storage', handler);
            return () => globalThis.removeEventListener('storage', handler);
          }
        : null,
  };
}

export function startNoticeReadOkSignal(onOk: () => void, env: NoticeReadOkEnv = browserReadOkEnv(), onNews: () => void = () => undefined): NoticeReadOkSignal {
  const now = env.now ?? (() => Date.now());
  let stopped = false;
  let channel: NoticeSignalChannel | null = null;
  try {
    channel = env.createChannel?.(NOTICE_READ_OK_CHANNEL) ?? null;
  } catch {
    channel = null;
  }
  let unlisten: (() => void) | null = null;
  if (channel) {
    channel.onmessage = (event) => {
      if (stopped) return;
      if (event.data === NOTICE_READ_OK_MESSAGE) onOk();
      if (event.data === NOTICE_NEWS_MESSAGE) onNews();
    };
  } else if (env.listenStorage) {
    try {
      unlisten = env.listenStorage((key) => {
        if (stopped) return;
        if (key === NOTICE_READ_OK_KEY) onOk();
        if (key === NOTICE_NEWS_KEY) onNews();
      });
    } catch {
      unlisten = null;
    }
  }
  const send = (message: string, key: string) => {
    if (stopped) return;
    try {
      if (channel) channel.postMessage(message);
      else env.storage?.()?.setItem(key, String(now()));
    } catch {
      /* no signal this time */
    }
  };
  return {
    post: () => send(NOTICE_READ_OK_MESSAGE, NOTICE_READ_OK_KEY),
    postNews: () => send(NOTICE_NEWS_MESSAGE, NOTICE_NEWS_KEY),
    stop: () => {
      if (stopped) return;
      stopped = true;
      try {
        channel?.close();
      } catch {
        /* already closed */
      }
      unlisten?.();
    },
  };
}
