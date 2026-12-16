/**
 * Where the walkthrough card goes (product-tour.tsx). Pure arithmetic, so it
 * is unit-tested without a browser (tests/unit/walkthrough-view-placement.test.ts).
 *
 * Rules (walkthrough-wording.md section 2, plan 5.4):
 * - no target: the card is centred on the screen;
 * - phones (viewport 639 px wide or less): the card sits at the bottom of the
 *   screen, or at the top when the bottom card would cover the target;
 * - wider screens: a bubble beside the target (below, above, right, left, in
 *   that order), never covering the highlighted target; when no side fits
 *   without covering it, the side that covers least.
 */

export interface TourRect {
  top: number;
  left: number;
  width: number;
  height: number;
}

export interface TourSize {
  width: number;
  height: number;
}

export type TourCardLayout = 'centre' | 'bubble' | 'phone-bottom' | 'phone-top';

export interface TourCardPosition {
  layout: TourCardLayout;
  left: number;
  top: number;
}

/** Phones and narrow windows: the card becomes a bottom card (Tailwind `sm` starts at 640 px). */
export const TOUR_PHONE_MAX_WIDTH = 639;
/** Space kept between the card and the screen edge. */
export const TOUR_EDGE = 12;
/** Space between the highlighted area and the bubble. */
export const TOUR_GAP = 12;
/** The highlight is this much larger than the target on every side. */
export const TOUR_SPOT_PAD = 6;

export function isPhoneViewport(viewport: TourSize): boolean {
  return viewport.width <= TOUR_PHONE_MAX_WIDTH;
}

/** The highlighted area: the target plus padding, kept inside the screen. */
export function spotlightOf(target: TourRect, viewport: TourSize, pad = TOUR_SPOT_PAD): TourRect {
  const left = Math.max(0, target.left - pad);
  const top = Math.max(0, target.top - pad);
  const right = Math.min(viewport.width, target.left + target.width + pad);
  const bottom = Math.min(viewport.height, target.top + target.height + pad);
  return { left, top, width: Math.max(0, right - left), height: Math.max(0, bottom - top) };
}

/** Area (px²) shared by two rectangles; 0 when they do not touch. */
export function overlapArea(a: TourRect, b: TourRect): number {
  const w = Math.min(a.left + a.width, b.left + b.width) - Math.max(a.left, b.left);
  const h = Math.min(a.top + a.height, b.top + b.height) - Math.max(a.top, b.top);
  return w > 0 && h > 0 ? w * h : 0;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(min, value), Math.max(min, max));
}

export function placeTourCard(input: { target: TourRect | null; card: TourSize; viewport: TourSize }): TourCardPosition {
  const { target, card, viewport } = input;
  const maxLeft = viewport.width - TOUR_EDGE - card.width;
  const maxTop = viewport.height - TOUR_EDGE - card.height;

  if (!target) {
    return {
      layout: 'centre',
      left: clamp((viewport.width - card.width) / 2, TOUR_EDGE, maxLeft),
      top: clamp((viewport.height - card.height) / 2, TOUR_EDGE, maxTop),
    };
  }

  const spot = spotlightOf(target, viewport);

  if (isPhoneViewport(viewport)) {
    const bottom: TourCardPosition = { layout: 'phone-bottom', left: TOUR_EDGE, top: Math.max(TOUR_EDGE, maxTop) };
    const top: TourCardPosition = { layout: 'phone-top', left: TOUR_EDGE, top: TOUR_EDGE };
    const covers = (p: TourCardPosition) => overlapArea(spot, { left: p.left, top: p.top, width: card.width, height: card.height });
    const coversBottom = covers(bottom);
    if (coversBottom === 0) return bottom;
    return covers(top) < coversBottom ? top : bottom;
  }

  const cx = spot.left + spot.width / 2;
  const cy = spot.top + spot.height / 2;
  const candidates: Array<{ left: number; top: number }> = [
    { left: cx - card.width / 2, top: spot.top + spot.height + TOUR_GAP }, // below
    { left: cx - card.width / 2, top: spot.top - TOUR_GAP - card.height }, // above
    { left: spot.left + spot.width + TOUR_GAP, top: cy - card.height / 2 }, // right
    { left: spot.left - TOUR_GAP - card.width, top: cy - card.height / 2 }, // left
  ].map((c) => ({ left: clamp(c.left, TOUR_EDGE, maxLeft), top: clamp(c.top, TOUR_EDGE, maxTop) }));

  let best = candidates[0]!;
  let bestCover = Number.POSITIVE_INFINITY;
  for (const c of candidates) {
    const cover = overlapArea(spot, { left: c.left, top: c.top, width: card.width, height: card.height });
    if (cover === 0) return { layout: 'bubble', ...c };
    if (cover < bestCover) {
      best = c;
      bestCover = cover;
    }
  }
  return { layout: 'bubble', ...best };
}
