'use client';

import { Compass } from 'lucide-react';
import dynamic from 'next/dynamic';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { createContext, type MouseEvent, type ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { cn, focusRing } from '@/components/ui/cn';
// Types only (erased): the tour card and framer-motion are not in the frame's bundle; see ProductTour below.
import type { ProductTourStep, TourEnd } from '@/components/ui/product-tour';
import { isPhoneViewport } from '@/components/ui/product-tour-placement';
import {
  dueTourForPage,
  type LoadWalkthroughAction,
  type MarkTourAction,
  replayTourForPage,
  type Tour,
  type TourKey,
  TOUR_TEXT,
  tourPath,
  WALKTHROUGH_OFF,
  WALKTHROUGH_QUIET_PATH,
  type WalkthroughForViewer,
  type WalkthroughQuiet,
  withoutDue,
} from '@/modules/walkthrough/contracts';
import { anotherDialogOpen, isFrozenFormPath } from './guards';
import { domTargets, resolveTarget, stepIsOnScreen } from './targets';

/*
 * Staff walkthrough in the frame (plan 5.1 and 5.2; walkthrough-wording.md).
 * The server resolves the person's tours (roles from the session) and the
 * frame passes them here with the mark action. In the browser this decides
 * only:
 * - whether this page is a due tour's own page (dueTourForPage) and not a
 *   frozen form (Book now, Purchase, Flight, Visa forms: never a tour);
 * - which steps have their screen part here (targets.ts); a step without one
 *   is left out and the dots count one fewer; with none, nothing shows and
 *   nothing is stored;
 * - how the tour ended: Done = 'done', the cross "Skip tour" = 'skipped', a
 *   click outside or Escape = 'later'. The tour closes at once; the mark goes
 *   to the server in the background and is never retried (a refused mark only
 *   means the tour may be offered again).
 * "Show me around" (account menu, only while the switch is On) replays the
 * tour of this page, or the shared tour on Home. A replay that ends with a
 * click outside stores nothing, so a finished tour never comes back by itself.
 *
 * Speed (plan 5.3; review-walkthrough.md P2-1, P2-2):
 * - The tour card (ProductTour, with framer-motion) is loaded only when a
 *   tour is about to start (due here, or "Show me around"); never in the
 *   frame's own bundle, never on the server.
 * - When the read says there is nothing to show (switch Off, or no tour left
 *   to show by itself), the frame tells the server once
 *   (WALKTHROUGH_QUIET_PATH); for the rest of the sign-in the layout skips
 *   the read. With 'none' remembered, "Show me around" reads the steps when
 *   pressed (config.load).
 * Also (P3): a tour closes, storing nothing, when the address changes under
 * it, and does not start while another dialog is open (it waits).
 */

export interface WalkthroughConfig {
  /** Resolved on the server for the signed-in person; a promise never holds the page back. */
  data: WalkthroughForViewer | PromiseLike<WalkthroughForViewer>;
  mark: MarkTourAction;
  /**
   * The sign-in remembers "nothing shows by itself" ('none'): `data` holds the
   * tours' pages without steps (resolve.ts rememberedWalkthrough) and no read
   * was made. "Show me around" then reads the steps with `load`.
   */
  remembered?: boolean;
  /** Reads the person's tours on demand (server/actions.ts loadWalkthroughAction). */
  load?: LoadWalkthroughAction;
  /** Tell the server once when the read says there is nothing to show (the layout only; never in the preview gallery). */
  rememberQuiet?: boolean;
}

/** The tour card, loaded only when a tour is about to start (its own chunk with framer-motion; never server-rendered). */
const loadProductTour = () => import('@/components/ui/product-tour');
const ProductTour = dynamic(() => loadProductTour().then((m) => m.ProductTour), { ssr: false });

/** Remembers "nothing to show" for this sign-in (server/quiet.ts). Fire and forget: a failure only means the next page reads again. */
function tellServerQuiet(state: WalkthroughQuiet): void {
  try {
    void fetch(WALKTHROUGH_QUIET_PATH, {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ state }),
    }).catch(() => undefined);
  } catch {
    // No fetch here: nothing remembered.
  }
}

/** Wait after the page paints (and after a closing menu sheet hands focus back) before a tour starts. */
const START_DELAY_MS = 450;

const NOTHING: WalkthroughForViewer = WALKTHROUGH_OFF;
const NO_KEYS: readonly TourKey[] = [];
const settled = new WeakMap<PromiseLike<WalkthroughForViewer>, WalkthroughForViewer>();

function isPromiseLike(value: unknown): value is PromiseLike<WalkthroughForViewer> {
  return !!value && typeof (value as PromiseLike<WalkthroughForViewer>).then === 'function';
}

/** The walkthrough data; until a streamed promise settles (or if it fails) nothing shows. */
function useWalkthroughData(data: WalkthroughConfig['data'] | undefined): WalkthroughForViewer {
  const [resolved, setResolved] = useState<WalkthroughForViewer | undefined>(() => (isPromiseLike(data) ? settled.get(data) : undefined));
  useEffect(() => {
    if (!isPromiseLike(data)) return;
    let live = true;
    data.then(
      (value) => {
        settled.set(data, value);
        if (live) setResolved(value);
      },
      () => undefined,
    );
    return () => {
      live = false;
    };
  }, [data]);
  if (!data) return NOTHING;
  return isPromiseLike(data) ? (resolved ?? settled.get(data) ?? NOTHING) : data;
}

function phoneNow(): boolean {
  return isPhoneViewport({ width: window.innerWidth, height: window.innerHeight });
}

/** The tour's steps that have a place on this screen now, as cards. */
export function cardsFor(tour: Tour): ProductTourStep[] {
  const q = domTargets();
  const phone = phoneNow();
  return tour.steps
    .filter((s) => stepIsOnScreen(s, phone, q))
    .map((s) => ({
      id: s.id,
      title: s.title,
      text: s.text,
      target: s.target ? () => resolveTarget(s, phoneNow(), domTargets()) : undefined,
    }));
}

interface ActiveTour {
  tour: Tour;
  cards: ProductTourStep[];
  replay: boolean;
  /** The address it started on: when the address changes under it, the tour closes and stores nothing. */
  at: string | null;
}

/*
 * "Show me around" reads the replay page from a small store, not from a
 * context value that changes. The provider sits above every page, and a
 * context change while the page's streamed part is still on its way makes
 * React give up hydrating that part and draw it again in the browser, which
 * leaves the server copy hidden in the page (two of every field, focus lost).
 * The store object never changes, so the provider never signals a change;
 * only the "Show me around" links re-render when the replay page changes.
 */
interface ReplayStore {
  /** The page "Show me around" opens (null: nothing to replay). */
  href: () => string | null;
  replay: () => void;
  subscribe: (listener: () => void) => () => void;
  /** Set by the frame after each render; tells the links only when the page changes. */
  set: (href: string | null, replay: () => void) => void;
}

function createReplayStore(): ReplayStore {
  const listeners = new Set<() => void>();
  let currentHref: string | null = null;
  let currentReplay: () => void = () => undefined;
  return {
    href: () => currentHref,
    replay: () => currentReplay(),
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    set(href, replay) {
      currentReplay = replay;
      if (href === currentHref) return;
      currentHref = href;
      for (const listener of listeners) listener();
    },
  };
}

const WalkthroughContext = createContext<ReplayStore | null>(null);
const noSubscribe = () => () => undefined;
const noHref = () => null;

/** The replay page and action for "Show me around"; null outside the walkthrough. Server HTML and hydration: no page. */
function useReplay(): { replayHref: string | null; replay: () => void } | null {
  const store = useContext(WalkthroughContext);
  const replayHref = useSyncExternalStore(store ? store.subscribe : noSubscribe, store ? store.href : noHref, noHref);
  return store ? { replayHref, replay: store.replay } : null;
}

/** No walkthrough (absent config): nothing shows, nothing is read, marked or posted. */
const NO_WALKTHROUGH: WalkthroughConfig = { data: WALKTHROUGH_OFF, mark: async () => ({ ok: false, code: 'switched_off' }) };

/**
 * Always the same component (re-review P1-R1): with or without a config, On
 * or Off, remembered or read, the runner sits at this place in the tree, so
 * a change of config on a refresh never makes React draw the frame and the
 * page again (typed input, errors and focus stay).
 */
export function WalkthroughProvider({ config, currentPath, children }: { config?: WalkthroughConfig | null; currentPath?: string; children: ReactNode }) {
  return (
    <WalkthroughRunner config={config ?? NO_WALKTHROUGH} currentPath={currentPath}>
      {children}
    </WalkthroughRunner>
  );
}

function WalkthroughRunner({ config, currentPath, children }: { config: WalkthroughConfig; currentPath?: string; children: ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const path = tourPath(currentPath ?? pathname ?? '/');
  const initial = useWalkthroughData(config.data);
  // "Show me around" after a remembered 'none': the tours read on demand, for this frame's data only.
  const [loaded, setLoaded] = useState<{ source: WalkthroughConfig['data']; value: WalkthroughForViewer } | null>(null);
  const fresh = loaded && loaded.source === config.data ? loaded.value : null;
  const data = fresh ?? initial;
  /** The tours' pages without steps (config.remembered) until "Show me around" reads them. */
  const outline = !!config.remembered && !fresh;
  // Tours this page session has already marked, taken off the due list without a new read (contracts.ts withoutDue).
  const [marked, setMarked] = useState<{ source: WalkthroughForViewer; keys: readonly TourKey[] }>({ source: data, keys: [] });
  const keys = marked.source === data ? marked.keys : NO_KEYS;
  const w = useMemo(() => keys.reduce<WalkthroughForViewer>((acc, key) => withoutDue(acc, key), data), [keys, data]);
  const [active, setActive] = useState<ActiveTour | null>(null);
  // A replay waiting for its page (the shared tour opens Home first), or for its steps (remembered 'none').
  const [pending, setPending] = useState<TourKey | null>(null);
  const loading = useRef(false);

  // The address changed under an open tour (browser Back, a shortcut): close it and store nothing (it stays due).
  if (active && active.at !== (pathname ?? null)) setActive(null);

  useEffect(() => {
    if (active || !w.enabled || isFrozenFormPath(path)) return;
    const replayKey = pending;
    // A replay of remembered tours waits for their steps.
    if (replayKey && outline) return;
    const tour = replayKey ? (w.tours.find((t) => t.key === replayKey && t.page === path) ?? null) : dueTourForPage(w, path);
    if (!tour) return;
    // A tour is due here: fetch the card's code now, while the page settles.
    void loadProductTour().catch(() => undefined);
    let timer = 0;
    const start = () => {
      // Never on top of another dialog (quick search, the phone Menu sheet, a confirm box): wait until it closes.
      if (anotherDialogOpen()) {
        timer = window.setTimeout(start, START_DELAY_MS);
        return;
      }
      setPending(null);
      const cards = cardsFor(tour);
      // No part of this tour is on this screen: show nothing and store nothing.
      if (cards.length > 0) setActive({ tour, cards, replay: !!replayKey, at: pathname ?? null });
    };
    timer = window.setTimeout(start, START_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [w, path, pathname, active, pending, outline]);

  // Plan 5.3: an answered "nothing to show" is remembered for the sign-in, once per word.
  const told = useRef<WalkthroughQuiet | null>(config.remembered ? 'none' : null);
  // Only a real answer counts (not the outline, not a stream still on its way, not an error).
  const answered = !!data.answered;
  useEffect(() => {
    if (!config.rememberQuiet || !answered) return;
    const quiet: WalkthroughQuiet | null = !w.enabled ? 'off' : w.due.length === 0 ? 'none' : null;
    if (!quiet || told.current === quiet) return;
    told.current = quiet;
    tellServerQuiet(quiet);
  }, [config.rememberQuiet, answered, w]);

  const onEnd = useCallback(
    (how: TourEnd) => {
      const ended = active;
      setActive(null);
      if (!ended) return;
      setMarked((prev) => ({ source: data, keys: [...(prev.source === data ? prev.keys : []), ended.tour.key] }));
      if (ended.replay && how === 'later') return;
      config.mark({ tourKey: ended.tour.key, tourVersion: ended.tour.version, state: how }).catch(() => undefined);
    },
    [active, config, data],
  );

  const replayTour = w.enabled ? replayTourForPage(w, path) : null;
  const replay = useCallback(() => {
    if (!replayTour) return;
    const load = config.load;
    if (outline && !load) return;
    setActive(null);
    setPending(replayTour.key);
    void loadProductTour().catch(() => undefined);
    if (outline && load && !loading.current) {
      // Remembered 'none': read the steps now (one read, on demand). Switched Off since: nothing shows and the link goes.
      loading.current = true;
      const source = config.data;
      load().then(
        (value) => {
          loading.current = false;
          setLoaded({ source, value });
        },
        () => {
          loading.current = false;
          setPending(null);
        },
      );
    }
    if (replayTour.page !== path) router.push(replayTour.page);
  }, [replayTour, outline, config.load, config.data, path, router]);

  // One store for the life of the frame (see ReplayStore): the provider value never changes.
  const [store] = useState(createReplayStore);
  const replayHref = replayTour?.page ?? null;
  useEffect(() => {
    store.set(replayHref, replay);
  }, [store, replay, replayHref]);

  return (
    <WalkthroughContext.Provider value={store}>
      {children}
      {active ? (
        <ProductTour key={`${active.tour.key}-${active.replay ? 'replay' : 'due'}`} steps={active.cards} open onEnd={onEnd} />
      ) : null}
    </WalkthroughContext.Provider>
  );
}

/**
 * "Show me around" in the account menu (desktop panel and phone Menu sheet).
 * Only while the switch is On. A link to the tour's page, so the phone Menu
 * sheet closes as for any menu link; with script the tour starts there.
 */
export function ShowMeAroundLink() {
  const ctx = useReplay();
  if (!ctx?.replayHref) return null;
  const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
    event.preventDefault();
    // Desktop: close the account menu and leave focus on its button, where the tour hands it back.
    const menu = event.currentTarget.closest('details');
    if (menu) {
      menu.open = false;
      menu.querySelector<HTMLElement>(':scope > summary')?.focus();
    }
    ctx.replay();
  };
  return (
    <Link
      href={ctx.replayHref}
      onClick={onClick}
      data-slot="show-me-around"
      className={cn(
        'flex min-h-9 w-full items-center gap-2.5 rounded-control px-2.5 py-1.5 font-sans text-base font-medium text-copy no-underline',
        'hover:bg-wash hover:text-ink',
        focusRing,
        'focus-visible:outline-offset-0',
      )}
    >
      <Compass aria-hidden="true" className="size-4 shrink-0 text-quiet" />
      {TOUR_TEXT.showMeAround}
    </Link>
  );
}
