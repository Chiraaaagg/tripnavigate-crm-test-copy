import { isMenuTarget, type TourStep } from '@/modules/walkthrough/contracts';

/*
 * Which screen part a walkthrough card points at (walkthrough-wording.md
 * sections 1 and 2; contracts.ts TourStep). Screen parts carry
 * `data-tour="<name>"` (TOUR_TARGETS). Rules, in order, for the step's target
 * and then each fallback target:
 *
 * 1. A name with no element on the page (not even hidden) is "not on the
 *    person's screen": try the next fallback; with none left the step is left
 *    out and the dots count one fewer.
 * 2. Phones: when the step names a phoneTarget that is visible, point at it.
 * 3. Otherwise the first VISIBLE element with the name.
 * 4. Present but hidden (the frame folds the sidebar away below 1024 px, so
 *    also at 200% zoom): the step's phoneTarget when it is visible; for a part
 *    inside the menu (isMenuTarget), the "Menu" button.
 * 5. Present but hidden, with `data-tour-fallback="<other name>"` on the
 *    element (a table heading that phones hide, a Settings area list that
 *    phones show as a select): the first visible element with that name.
 *
 * A list's first row is named on its table body with
 * `data-tour-at="first-row"` (the Deals list), so the shared row markup is the
 * same for a list row and a search result: the name stands for the body's
 * first row, and an empty body counts as not on the screen.
 *
 * Menu links in a folded menu group are not in the page; the group carries
 * `data-tour-has="nav:<key> …"` (NavLinks), so the group counts as the link's
 * place and the card points at the group heading.
 *
 * The rules are written against a small query interface so they are unit
 * tested without a browser (tests/unit/walkthrough-view-targets.test.ts);
 * domTargets() is the browser implementation.
 */

export interface TargetQuery<E> {
  /** Every element named `name` (data-tour), plus folded-group stand-ins for menu links, in page order. */
  all(name: string): readonly E[];
  /** On screen with a real size (not display:none, not a 1 px screen-reader-only box). */
  visible(el: E): boolean;
  /** The element's data-tour-fallback name, if any. */
  fallbackOf(el: E): string | null;
}

type StepTargets = Pick<TourStep, 'target' | 'fallbackTargets' | 'phoneTarget'>;

/** The element the card points at now; null = nothing to point at (the step is left out, or the card is centred). */
export function resolveTarget<E>(step: StepTargets, phone: boolean, q: TargetQuery<E>): E | null {
  if (!step.target) return null;
  const firstVisible = (name: string) => q.all(name).find((el) => q.visible(el)) ?? null;
  for (const name of [step.target, ...(step.fallbackTargets ?? [])]) {
    const all = q.all(name);
    if (all.length === 0) continue;
    if (phone && step.phoneTarget) {
      const onPhone = firstVisible(step.phoneTarget);
      if (onPhone) return onPhone;
    }
    const shown = all.find((el) => q.visible(el));
    if (shown) return shown;
    if (step.phoneTarget) {
      const folded = firstVisible(step.phoneTarget);
      if (folded) return folded;
    }
    if (isMenuTarget(name)) {
      const menu = firstVisible('menu-button');
      if (menu) return menu;
    }
    for (const el of all) {
      const other = q.fallbackOf(el);
      const instead = other ? firstVisible(other) : null;
      if (instead) return instead;
    }
  }
  return null;
}

/** Whether the step has a place on this person's screen (a centred card always has). */
export function stepIsOnScreen<E>(step: StepTargets, phone: boolean, q: TargetQuery<E>): boolean {
  return step.target === null || resolveTarget(step, phone, q) !== null;
}

function cssString(value: string): string {
  return value.replace(/["\\]/g, '\\$&');
}

/** The browser implementation of TargetQuery over the live document. */
export function domTargets(root: ParentNode = document): TargetQuery<Element> {
  return {
    all(name) {
      const own = [...root.querySelectorAll(`[data-tour="${cssString(name)}"]`)].flatMap((el) => {
        if (el.getAttribute('data-tour-at') !== 'first-row') return [el];
        const first = el.firstElementChild;
        return first ? [first] : [];
      });
      if (!name.startsWith('nav:')) return own;
      return [...own, ...root.querySelectorAll(`[data-tour-has~="${cssString(name)}"]`)];
    },
    visible(el) {
      if (!el.isConnected || el.closest('[hidden], [inert]')) return false;
      const r = el.getBoundingClientRect();
      if (r.width <= 4 || r.height <= 4) return false;
      const style = window.getComputedStyle(el);
      if (style.visibility === 'hidden' || style.display === 'none') return false;
      // Inside a screen-reader-only box (a stacked table's headings on phones: 1 px, clipped): not on screen.
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        const box = a.getBoundingClientRect();
        if (box.width > 4 && box.height > 4) continue;
        const s = window.getComputedStyle(a);
        if (s.overflow !== 'visible' || s.clipPath !== 'none') return false;
      }
      return true;
    },
    fallbackOf(el) {
      return el.getAttribute('data-tour-fallback');
    },
  };
}
