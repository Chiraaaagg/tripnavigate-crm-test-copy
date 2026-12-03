'use client';

import { MotionConfig, motion, useReducedMotion } from 'framer-motion';
import { ArrowLeft, ArrowRight, X } from 'lucide-react';
import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Button } from './button';
import { cn, focusRing } from './cn';
import { isPhoneViewport, placeTourCard, spotlightOf, type TourRect, type TourSize } from './product-tour-placement';
import { Tooltip, TooltipProvider } from './tooltip';

/*
 * Staff walkthrough card (owner pick C14: 21st.dev "Product Tour" by
 * laziekiki, id 26918, https://21st.dev/@laziekiki/components/product-tour;
 * licence not shown in the catalogue). Kept from the original: a portal with a
 * dim layer and a highlight cut-out (box-shadow 9999px), a card with title,
 * text, step dots, Back / Next / Done and a close cross, keyboard (arrows,
 * Tab kept inside the card), focus on the main button, framer-motion springs
 * and useReducedMotion. Departures:
 * - no browser storage: the caller (views/walkthrough) records the end through
 *   the server ("done", "skipped", "later");
 * - the cross is named "Skip tour" (wording section 2) and ends as "skipped";
 *   a click outside the card or Escape ends as "later", never "next";
 * - Enter is left to the focused button (the original turned every Enter,
 *   even on Back, into Next);
 * - CRM tokens (brand, ink, quiet, card, line), Inter, the CRM button and
 *   focus ring instead of zinc; the CRM is light only, so no dark variant;
 * - the card is the dialog (role dialog, aria-modal, named by its title,
 *   described by its text and "Step 2 of 6"); it is drawn again for each step
 *   so a screen reader reads the new step when focus lands on its button;
 * - reduced motion: every transition has duration 0 and scrolling is instant;
 * - phones (639 px or less): a bottom card, moved to the top when it would
 *   cover the target; wider: a bubble that never covers the highlighted
 *   target (product-tour-placement.ts);
 * - focus returns to where it was when the tour ends;
 * - Content Security Policy: nothing renders on the server or during
 *   hydration (useSyncExternalStore gate), so no style attribute is ever in
 *   the HTML; positions are set by React and framer-motion through the CSSOM
 *   (element.style), which style-src 'self' 'nonce-…' allows, the same way
 *   the live Radix tooltip and dropdown are positioned. No <style> tag is
 *   added: framer-motion's exit-animation wrapper (whose pop-layout mode
 *   adds one) is not used;
 *   each step's card simply replaces the last.
 */

export type TourEnd = 'done' | 'skipped' | 'later';

export interface ProductTourStep {
  /** Stable key of the step (used for React keys and tests). */
  id: string;
  title: string;
  text: string;
  /** Finds the element the card points at. Absent or null: the card is centred with no highlight. */
  target?: () => Element | null;
}

export interface ProductTourProps {
  steps: readonly ProductTourStep[];
  open: boolean;
  /** Called once when the tour ends; the caller closes it (open = false). */
  onEnd: (how: TourEnd, stepIndex: number) => void;
  /** What Escape counts as. Default "later", like a click outside. */
  escapeEnds?: TourEnd;
}

const SPRING = { type: 'spring' as const, stiffness: 320, damping: 32, mass: 0.7 };
const STILL = { duration: 0 };
const DEFAULT_CARD: TourSize = { width: 320, height: 180 };

const noSubscribe = () => () => undefined;
/** True only in the browser after hydration: the server HTML never holds the tour. */
function useMounted(): boolean {
  return useSyncExternalStore(noSubscribe, () => true, () => false);
}

function rectOf(el: Element | null | undefined): TourRect | null {
  if (!el || !el.isConnected) return null;
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null;
  return { top: r.top, left: r.left, width: r.width, height: r.height };
}

function sameRect(a: TourRect | null, b: TourRect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return Math.abs(a.top - b.top) < 0.5 && Math.abs(a.left - b.left) < 0.5 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.height - b.height) < 0.5;
}

const FOCUSABLE = 'button:not([disabled]), [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

export function ProductTour({ steps, open, onEnd, escapeEnds = 'later' }: ProductTourProps) {
  const mounted = useMounted();
  if (!mounted || !open || steps.length === 0) return null;
  return createPortal(<TourLayer steps={steps} onEnd={onEnd} escapeEnds={escapeEnds} />, document.body);
}

function TourLayer({ steps, onEnd, escapeEnds }: { steps: readonly ProductTourStep[]; onEnd: ProductTourProps['onEnd']; escapeEnds: TourEnd }) {
  const reduce = useReducedMotion() ?? false;
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<TourRect | null>(null);
  const [card, setCard] = useState<TourSize>(DEFAULT_CARD);
  const [viewport, setViewport] = useState<TourSize>(() => ({ width: window.innerWidth, height: window.innerHeight }));
  const cardRef = useRef<HTMLDivElement>(null);
  const returnFocusTo = useRef<Element | null>(null);
  const ended = useRef(false);
  const titleId = useId();
  const textId = useId();
  const countId = useId();

  const safeIndex = Math.min(index, steps.length - 1);
  const step = steps[safeIndex]!;
  const isFirst = safeIndex === 0;
  const isLast = safeIndex === steps.length - 1;

  const end = useCallback(
    (how: TourEnd) => {
      if (ended.current) return;
      ended.current = true;
      onEnd(how, safeIndex);
    },
    [onEnd, safeIndex],
  );
  const next = useCallback(() => (isLast ? end('done') : setIndex((i) => Math.min(i + 1, steps.length - 1))), [isLast, end, steps.length]);
  const back = useCallback(() => setIndex((i) => Math.max(0, i - 1)), []);

  // Remember where focus was, and give it back when the tour ends.
  useEffect(() => {
    returnFocusTo.current = document.activeElement;
    return () => {
      const previous = returnFocusTo.current;
      // Back to where focus was, when that element is still on screen (else the page's main area).
      if (previous instanceof HTMLElement && previous.isConnected && previous !== document.body && previous.getClientRects().length > 0) previous.focus({ preventScroll: true });
      else document.getElementById('main')?.focus({ preventScroll: true });
    };
  }, []);

  // Bring the target into view, then keep the highlight on it while the page scrolls or resizes.
  useEffect(() => {
    const el = step.target?.() ?? null;
    el?.scrollIntoView({ behavior: reduce ? 'auto' : 'smooth', block: 'center', inline: 'nearest' });
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const next = rectOf(step.target?.() ?? null);
        setRect((prev) => (sameRect(prev, next) ? prev : next));
        setViewport((prev) => (prev.width === window.innerWidth && prev.height === window.innerHeight ? prev : { width: window.innerWidth, height: window.innerHeight }));
      });
    };
    measure();
    const settle = window.setTimeout(measure, reduce ? 0 : 360);
    window.addEventListener('scroll', measure, true);
    window.addEventListener('resize', measure);
    return () => {
      cancelAnimationFrame(frame);
      window.clearTimeout(settle);
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('resize', measure);
    };
  }, [step, reduce]);

  // The card's own size (it grows with longer text and with 200% zoom).
  useEffect(() => {
    const el = cardRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setCard((prev) => (Math.abs(prev.width - r.width) < 0.5 && Math.abs(prev.height - r.height) < 0.5 ? prev : { width: r.width, height: r.height }));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [safeIndex]);

  // Focus the main button of each step (the card is drawn again per step).
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      cardRef.current?.querySelector<HTMLElement>('[data-tour-primary]')?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [safeIndex]);

  // Escape anywhere ends the tour ("later" by default).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        end(escapeEnds);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [end, escapeEnds]);

  const onCardKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowRight') {
      e.preventDefault();
      next();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      back();
    } else if (e.key === 'Tab') {
      const items = [...(cardRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      if (e.shiftKey && (document.activeElement === first || !cardRef.current?.contains(document.activeElement))) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  };

  const phone = isPhoneViewport(viewport);
  const place = placeTourCard({ target: rect, card, viewport });
  const spot = rect ? spotlightOf(rect, viewport) : null;
  const move = reduce ? STILL : SPRING;

  return (
    <MotionConfig reducedMotion="user">
      <div className="fixed inset-0 z-50 font-sans" data-slot="product-tour">
        {/* Click outside the card: the tour closes and counts as "later". Never blocks work. */}
        <div aria-hidden="true" className="absolute inset-0" data-slot="product-tour-outside" onClick={() => end('later')} />
        {spot ? (
          <motion.div
            aria-hidden="true"
            className="pointer-events-none absolute rounded-card shadow-[0_0_0_9999px_rgb(15_23_42/0.42)] outline-2 outline-offset-2 outline-white"
            data-slot="product-tour-spotlight"
            initial={false}
            animate={{ top: spot.top, left: spot.left, width: spot.width, height: spot.height }}
            transition={move}
          />
        ) : (
          <div aria-hidden="true" className="pointer-events-none absolute inset-0 bg-[rgb(15_23_42/0.42)]" data-slot="product-tour-dim" />
        )}
        <motion.div
          key={step.id}
          ref={cardRef}
          role="dialog"
          aria-modal="true"
          aria-labelledby={titleId}
          aria-describedby={`${textId} ${countId}`}
          data-slot="product-tour-card"
          data-layout={place.layout}
          data-step={step.id}
          className={cn(
            'absolute flex max-h-[calc(100dvh-1.5rem)] flex-col overflow-y-auto rounded-card border border-line bg-card p-4 text-base text-copy shadow-overlay',
            phone && rect ? 'w-[calc(100vw-1.5rem)]' : 'w-80 max-w-[calc(100vw-1.5rem)]',
          )}
          initial={reduce ? false : { opacity: 0 }}
          animate={{ opacity: 1, left: place.left, top: place.top }}
          transition={reduce ? STILL : { opacity: { duration: 0.12 }, left: SPRING, top: SPRING }}
          style={{ left: place.left, top: place.top }}
          onKeyDown={onCardKeyDown}
        >
          <div className="flex items-start justify-between gap-3">
            <h2 id={titleId} className="m-0 text-md font-semibold text-ink">
              {step.title}
            </h2>
            <TooltipProvider>
              <Tooltip content="Skip tour" side="left">
                <button
                  type="button"
                  aria-label="Skip tour"
                  onClick={() => end('skipped')}
                  data-slot="product-tour-skip"
                  className={cn(
                    '-mt-1.5 -mr-1.5 grid size-9 shrink-0 cursor-pointer place-items-center rounded-control border-0 bg-transparent p-0 text-quiet hover:bg-wash hover:text-ink',
                    focusRing,
                  )}
                >
                  <X aria-hidden="true" className="size-4" />
                </button>
              </Tooltip>
            </TooltipProvider>
          </div>
          <p id={textId} className="m-0 mt-1.5 text-base text-copy">
            {step.text}
          </p>
          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2">
              <span aria-hidden="true" className="flex items-center gap-1" data-slot="product-tour-dots">
                {steps.map((s, i) => (
                  <span
                    key={s.id}
                    data-current={i === safeIndex ? 'true' : undefined}
                    className={cn('h-1.5 rounded-full', i === safeIndex ? 'w-4 bg-brand-strong' : 'w-1.5 bg-line-strong')}
                  />
                ))}
              </span>
              <span id={countId} className="text-xs text-quiet tabular-nums" data-slot="product-tour-count">
                Step {safeIndex + 1} of {steps.length}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {isFirst ? null : (
                <Button variant="ghost" size="sm" onClick={back} data-slot="product-tour-back">
                  <ArrowLeft aria-hidden="true" />
                  Back
                </Button>
              )}
              <Button variant="primary" size="sm" onClick={next} data-tour-primary="" data-slot="product-tour-next">
                {isLast ? 'Done' : 'Next'}
                {isLast ? null : <ArrowRight aria-hidden="true" />}
              </Button>
            </div>
          </div>
        </motion.div>
      </div>
    </MotionConfig>
  );
}
