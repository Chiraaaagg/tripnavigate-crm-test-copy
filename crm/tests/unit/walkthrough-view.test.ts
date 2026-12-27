import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProductTour } from '@/components/ui/product-tour';
import { overlapArea, placeTourCard, spotlightOf, TOUR_EDGE, TOUR_PHONE_MAX_WIDTH, type TourRect } from '@/components/ui/product-tour-placement';
import { TOUR_TARGETS, type TourStep } from '@/modules/walkthrough/contracts';
import { TOURS } from '@/modules/walkthrough/tours';
import { resolveTarget, stepIsOnScreen, type TargetQuery } from '@/views/walkthrough/targets';
import { anotherDialogOpen, isFrozenFormPath, OPEN_DIALOG_SELECTOR } from '@/views/walkthrough/guards';

/**
 * Staff walkthrough, screen side (plan 5.4; walkthrough-wording.md section 2):
 * where the card goes (never over the target; bottom card on phones), which
 * screen part a step points at (missing target = step left out; phones point
 * at the Menu button for menu parts; fallbacks), the frozen-form guard, the
 * server HTML holding no tour (Content Security Policy), and the data-tour
 * names on screen matching the frozen contract. Browser behaviour:
 * tests/e2e/walkthrough.e2e.ts.
 */

const src = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const read = (path: string) => readFileSync(resolve(src, path), 'utf8');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...sourceFiles(full));
    else if (/\.(tsx?|ts)$/.test(name)) out.push(full);
  }
  return out;
}

const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const CARD = { width: 320, height: 190 };
const PHONE_CARD = { width: 390 - 2 * TOUR_EDGE, height: 210 };

describe('walkthrough card placement', () => {
  it('no target: centred on the screen', () => {
    const p = placeTourCard({ target: null, card: CARD, viewport: DESKTOP });
    expect(p.layout).toBe('centre');
    expect(p.left).toBe((DESKTOP.width - CARD.width) / 2);
    expect(p.top).toBe((DESKTOP.height - CARD.height) / 2);
  });

  it('desktop: a bubble that never covers the highlighted target, wherever the target is', () => {
    const targets: TourRect[] = [
      { left: 16, top: 16, width: 220, height: 40 }, // top-left (find box)
      { left: 16, top: 740, width: 220, height: 48 }, // bottom-left (account menu)
      { left: 300, top: 200, width: 900, height: 360 }, // wide table
      { left: 1180, top: 12, width: 44, height: 44 }, // the bell at the right edge
      { left: 20, top: 120, width: 220, height: 36 }, // a menu link
    ];
    for (const target of targets) {
      const p = placeTourCard({ target, card: CARD, viewport: DESKTOP });
      expect(p.layout).toBe('bubble');
      const spot = spotlightOf(target, DESKTOP);
      expect(overlapArea(spot, { left: p.left, top: p.top, ...{ width: CARD.width, height: CARD.height } }), JSON.stringify(target)).toBe(0);
      // Always inside the screen, with the edge gap.
      expect(p.left).toBeGreaterThanOrEqual(TOUR_EDGE);
      expect(p.top).toBeGreaterThanOrEqual(TOUR_EDGE);
      expect(p.left + CARD.width).toBeLessThanOrEqual(DESKTOP.width - TOUR_EDGE);
      expect(p.top + CARD.height).toBeLessThanOrEqual(DESKTOP.height - TOUR_EDGE);
    }
  });

  it('desktop: when no side fits, the side that covers least', () => {
    const huge = { left: 0, top: 0, width: DESKTOP.width, height: DESKTOP.height };
    const p = placeTourCard({ target: huge, card: CARD, viewport: DESKTOP });
    expect(p.layout).toBe('bubble');
    expect(p.left).toBeGreaterThanOrEqual(TOUR_EDGE);
  });

  it('phones (639 px and less): a bottom card, moved to the top when it would cover the target', () => {
    expect(placeTourCard({ target: { left: 12, top: 100, width: 200, height: 44 }, card: PHONE_CARD, viewport: PHONE }).layout).toBe('phone-bottom');
    const low = placeTourCard({ target: { left: 12, top: 700, width: 200, height: 44 }, card: PHONE_CARD, viewport: PHONE });
    expect(low.layout).toBe('phone-top');
    expect(low.top).toBe(TOUR_EDGE);
    // 640 px (for example 1280 px at 200% zoom) is already a bubble.
    expect(placeTourCard({ target: { left: 12, top: 100, width: 200, height: 44 }, card: CARD, viewport: { width: TOUR_PHONE_MAX_WIDTH + 1, height: 400 } }).layout).toBe('bubble');
  });

  it('the bottom card sits at the bottom edge of a 390 px phone', () => {
    const p = placeTourCard({ target: { left: 12, top: 60, width: 60, height: 40 }, card: PHONE_CARD, viewport: PHONE });
    expect(p.layout).toBe('phone-bottom');
    expect(p.left).toBe(TOUR_EDGE);
    expect(p.top + PHONE_CARD.height).toBe(PHONE.height - TOUR_EDGE);
  });
});

/** A fake page: name -> elements; an element is { id, visible, fallback }. */
interface FakeEl {
  id: string;
  visible: boolean;
  fallback?: string;
}
function fakePage(parts: Record<string, FakeEl[]>): TargetQuery<FakeEl> {
  return { all: (name) => parts[name] ?? [], visible: (el) => el.visible, fallbackOf: (el) => el.fallback ?? null };
}
const step = (s: Partial<TourStep> & Pick<TourStep, 'target'>): TourStep => ({ id: 'x.1', title: 'T', text: 'X', ...s });

describe('which screen part a card points at', () => {
  it('a centred card has no target and is always on screen', () => {
    const q = fakePage({});
    expect(resolveTarget(step({ target: null }), false, q)).toBeNull();
    expect(stepIsOnScreen(step({ target: null }), false, q)).toBe(true);
  });

  it('a target that is not on the page leaves the step out (the dots count one fewer)', () => {
    const q = fakePage({ 'menu-button': [{ id: 'menu', visible: true }] });
    expect(stepIsOnScreen(step({ target: 'nav:own-dues' }), false, q)).toBe(false);
    expect(stepIsOnScreen(step({ target: 'nav:own-dues' }), true, q)).toBe(false);
    expect(stepIsOnScreen(step({ target: 'approvals-sections' }), false, q)).toBe(false);
  });

  it('the first visible element with the name', () => {
    const q = fakePage({ 'notices-bell': [{ id: 'bell-sidebar', visible: false }, { id: 'bell-top', visible: true }] });
    expect(resolveTarget(step({ target: 'notices-bell' }), true, q)?.id).toBe('bell-top');
  });

  it('phones: the phone target when the step names one (find box -> search button)', () => {
    const q = fakePage({ 'find-box': [{ id: 'box', visible: false }], 'find-button': [{ id: 'button', visible: true }] });
    const s = step({ target: 'find-box', phoneTarget: 'find-button' });
    expect(resolveTarget(s, true, q)?.id).toBe('button');
    // Desktop keeps the box when it is visible.
    const desk = fakePage({ 'find-box': [{ id: 'box', visible: true }], 'find-button': [{ id: 'button', visible: false }] });
    expect(resolveTarget(s, false, desk)?.id).toBe('box');
    // 640 to 1023 px (for example 200% zoom): not a phone card, but the frame is folded; the search button stands in.
    expect(resolveTarget(s, false, q)?.id).toBe('button');
  });

  it('phones: a menu part (folded away) points at the Menu button', () => {
    const q = fakePage({ 'account-menu': [{ id: 'summary', visible: false }], 'menu-button': [{ id: 'menu', visible: true }] });
    expect(resolveTarget(step({ target: 'account-menu' }), true, q)?.id).toBe('menu');
    expect(resolveTarget(step({ target: 'nav' }), true, fakePage({ nav: [{ id: 'nav', visible: false }], 'menu-button': [{ id: 'menu', visible: true }] }))?.id).toBe('menu');
  });

  it('a folded menu group stands in for its links (data-tour-has)', () => {
    // domTargets() returns the group for a nav:<key> name when the link itself is not in the page.
    const q = fakePage({ 'nav:accounts:money-in': [{ id: 'group-accounts', visible: true }] });
    expect(resolveTarget(step({ target: 'nav:accounts:money-in' }), false, q)?.id).toBe('group-accounts');
  });

  it('fallback targets in order (Home: the empty message when nothing is waiting)', () => {
    const q = fakePage({ 'home-needs-you-empty': [{ id: 'empty', visible: true }] });
    expect(resolveTarget(step({ target: 'home-needs-you', fallbackTargets: ['home-needs-you-empty'] }), false, q)?.id).toBe('empty');
  });

  it('data-tour-fallback on a hidden element (phones hide table headings and the Settings area list)', () => {
    const q = fakePage({
      'queue-next-step': [{ id: 'th', visible: false, fallback: 'queue-first-row' }],
      'queue-first-row': [{ id: 'row', visible: true }],
      'settings-area:features': [{ id: 'link', visible: false, fallback: 'settings-areas' }],
      'settings-areas': [{ id: 'list', visible: false }, { id: 'picker', visible: true }],
    });
    expect(resolveTarget(step({ target: 'queue-next-step' }), true, q)?.id).toBe('row');
    expect(resolveTarget(step({ target: 'settings-area:features' }), true, q)?.id).toBe('picker');
  });

  it('hidden with nowhere to point: null', () => {
    const q = fakePage({ 'queue-status': [{ id: 'th', visible: false }] });
    expect(resolveTarget(step({ target: 'queue-status' }), true, q)).toBeNull();
  });
});

describe('frozen forms', () => {
  it('a tour never starts on Book now, Purchase, Flight or Visa forms', () => {
    for (const path of [
      '/app/deals/00000000-0000-4000-8000-000000000101/book',
      '/app/deals/00000000-0000-4000-8000-000000000101/book/step-2',
      '/app/purchase/00000000-0000-4000-8000-000000000201',
      '/app/flight/00000000-0000-4000-8000-000000000301',
      '/app/flight/deals/00000000-0000-4000-8000-000000000101',
      '/app/visa/00000000-0000-4000-8000-000000000401',
    ]) {
      expect(isFrozenFormPath(path), path).toBe(true);
    }
  });

  it('every tour page is a list page, never a frozen form', () => {
    for (const path of ['/app', '/app/deals', '/app/approvals', '/app/accounts', '/app/purchase', '/app/flight', '/app/visa', '/app/admin', '/app/purchase/suppliers', '/app/purchase/payments']) {
      expect(isFrozenFormPath(path), path).toBe(false);
    }
    for (const tour of Object.values(TOURS)) expect(isFrozenFormPath(tour.page), tour.key).toBe(false);
  });
});

describe('another dialog open: the tour waits (review P3)', () => {
  const doc = (match: string | null) => ({ querySelector: (sel: string) => (match && sel === OPEN_DIALOG_SELECTOR ? ({} as Element) : null) });

  it('waits for an open Radix dialog, alert dialog, popover or sheet, and a native <dialog open>', () => {
    expect(OPEN_DIALOG_SELECTOR).toBe('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], dialog[open]');
    expect(anotherDialogOpen(doc('open'))).toBe(true);
    expect(anotherDialogOpen(doc(null))).toBe(false);
    // The same test the quick search uses for its "/" key.
    expect(read('components/ui/quick-search.tsx')).toContain('[role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"]');
  });

  it('the start checks it right before the tour opens, and tries again later', () => {
    const runner = read('views/walkthrough/walkthrough.tsx');
    expect(runner).toMatch(/if \(anotherDialogOpen\(\)\) \{\s*timer = window\.setTimeout\(start, START_DELAY_MS\);/);
  });
});

describe('the address changes under an open tour (review P3)', () => {
  it('the tour closes and stores nothing (no mark is sent)', () => {
    const runner = read('views/walkthrough/walkthrough.tsx');
    expect(runner).toContain('if (active && active.at !== (pathname ?? null)) setActive(null);');
    expect(runner).toContain('at: pathname ?? null');
  });
});

/*
 * Review P2-1 (plan 5.3 "the tour code loads only when a tour is due"): the
 * tour card and framer-motion must not be in the bundle of every staff page.
 * Follows the STATIC imports (not `import type`, not `import()`) from the
 * staff frame and checks neither is reached.
 */
describe('the tour code is not in the frame bundle', () => {
  const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\s)(?:[^'";]*?\sfrom\s+)?['"]([^'"]+)['"]/gm;

  function resolveModule(spec: string, fromFile: string): string | null {
    let base: string;
    if (spec.startsWith('@/')) base = resolve(src, spec.slice(2));
    else if (spec.startsWith('.')) base = resolve(dirname(fromFile), spec);
    else return null;
    for (const candidate of [base, `${base}.ts`, `${base}.tsx`, join(base, 'index.ts'), join(base, 'index.tsx')]) {
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        // try the next one
      }
    }
    return null;
  }

  function staticClosure(entry: string): { files: Set<string>; packages: Set<string> } {
    const files = new Set<string>();
    const packages = new Set<string>();
    const queue = [resolve(src, entry)];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (files.has(file)) continue;
      files.add(file);
      for (const m of readFileSync(file, 'utf8').matchAll(STATIC_IMPORT)) {
        const spec = m[1]!;
        const target = resolveModule(spec, file);
        if (target) queue.push(target);
        else if (!spec.startsWith('.') && !spec.startsWith('@/')) packages.add(spec);
      }
    }
    return { files, packages };
  }

  it('neither the staff frame nor its layout reaches ProductTour or framer-motion through a static import', () => {
    for (const entry of ['views/StaffShell.tsx', 'app/app/layout.tsx']) {
      const { files, packages } = staticClosure(entry);
      // The walk really follows the frame into the walkthrough runner.
      expect(files.has(resolve(src, 'views/walkthrough/walkthrough.tsx')), entry).toBe(true);
      expect(files.has(resolve(src, 'components/ui/product-tour.tsx')), `${entry} imports product-tour.tsx statically`).toBe(false);
      expect([...packages].filter((p) => p === 'framer-motion' || p.startsWith('framer-motion/') || p.startsWith('motion')), entry).toEqual([]);
    }
  });

  it('the runner loads the card with a dynamic import, client only, and only renders it while a tour is open', () => {
    const runner = read('views/walkthrough/walkthrough.tsx');
    expect(runner).toContain("import type { ProductTourStep, TourEnd } from '@/components/ui/product-tour';");
    expect(runner).toContain("const loadProductTour = () => import('@/components/ui/product-tour');");
    expect(runner).toContain('dynamic(() => loadProductTour().then((m) => m.ProductTour), { ssr: false })');
    expect(runner).toMatch(/\{active \? \(\s*<ProductTour /);
  });
});

describe('the frame tree is the same with or without the remembered cookie (re-review P1-R1)', () => {
  it('the layout always passes a config (Off remembered = WALKTHROUGH_OFF data), never null', () => {
    const layout = read('app/app/layout.tsx');
    expect(layout).toContain("walkthroughQuiet === 'off'\n            ? WALKTHROUGH_OFF");
    expect(layout).not.toMatch(/walkthrough=\{\s*walkthroughQuiet[^}]*\?\s*null/);
    expect(layout).toMatch(/walkthrough=\{\{/);
  });

  it('WalkthroughProvider always renders the runner, never a bare fragment', () => {
    const runner = read('views/walkthrough/walkthrough.tsx');
    expect(runner).toContain('<WalkthroughRunner config={config ?? NO_WALKTHROUGH} currentPath={currentPath}>');
    expect(runner).not.toContain('if (!config) return <>{children}</>;');
  });
});

describe('Content Security Policy: nothing of the tour in the server HTML', () => {
  it('ProductTour renders nothing on the server, even when open', () => {
    const html = renderToStaticMarkup(
      createElement(ProductTour, { open: true, onEnd: () => undefined, steps: [{ id: 'a', title: 'Welcome to TripNavigate', text: 'Synthetic text.' }] }),
    );
    expect(html).toBe('');
  });

  it('the card keeps the owner-approved words and no browser storage', () => {
    const tour = read('components/ui/product-tour.tsx');
    expect(tour).toContain('aria-label="Skip tour"');
    expect(tour).toContain('role="dialog"');
    expect(tour).toContain('aria-modal="true"');
    expect(tour).toContain('aria-labelledby={titleId}');
    expect(tour).toContain('Step {safeIndex + 1} of {steps.length}');
    expect(tour).not.toMatch(/localStorage|sessionStorage/);
    // AnimatePresence "popLayout" adds a <style> tag without the nonce: not used at all.
    expect(tour).not.toMatch(/AnimatePresence|popLayout/);
    // Reduced motion: every transition has duration 0.
    expect(tour).toContain('const STILL = { duration: 0 }');
    expect(tour).toContain("behavior: reduce ? 'auto' : 'smooth'");
  });

  it('framer-motion is pinned to an exact version', () => {
    const pkg = JSON.parse(readFileSync(resolve(src, '../package.json'), 'utf8')) as { dependencies: Record<string, string> };
    expect(pkg.dependencies['framer-motion']).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it('only the walkthrough imports framer-motion', () => {
    const users = sourceFiles(src).filter((f) => /from 'framer-motion'/.test(readFileSync(f, 'utf8')));
    expect(users.map((f) => f.slice(src.length + 1)).sort()).toEqual(['components/ui/product-tour.tsx']);
  });
});

describe('data-tour names on screen match the contract', () => {
  // Screen code only: the tour data (modules/walkthrough), the tour runner (views/walkthrough, whose comments
  // describe the attributes) and the preview gallery are left out.
  const skip = [join('app', 'preview'), join('modules', 'walkthrough'), join('views', 'walkthrough')];
  const files = sourceFiles(src).filter((f) => !skip.some((dir) => f.includes(dir)));
  const text = files.map((f) => readFileSync(f, 'utf8')).join('\n');
  const PATTERNED = [/^nav:/, /^nav-group:/, /^settings-area:/];
  const onScreen = new Set<string>([
    ...[...text.matchAll(/data-tour(?:-fallback)?="([^"]+)"/g)].map((m) => m[1]!),
    ...[...text.matchAll(/\b(?:tour|chipsTour)(?:=|:\s*)["']([^"']+)["']/g)].map((m) => m[1]!),
    // Conditional names: `tour={i === 0 ? 'name' : undefined}`, `tour: test ? 'name' : undefined`.
    ...[...text.matchAll(/\b(?:data-tour|tour)(?:=\{|:\s*)[^}\n]*?\?\s*'([a-z][a-z0-9:-]*)'/g)].map((m) => m[1]!),
  ]);

  it('every target a tour step points at is written somewhere on screen', () => {
    const used = new Set<string>();
    for (const tour of Object.values(TOURS)) {
      for (const s of tour.steps) {
        for (const name of [s.target, ...(s.fallbackTargets ?? []), s.phoneTarget]) if (name) used.add(name);
      }
    }
    for (const name of used) {
      const written = onScreen.has(name) || PATTERNED.some((p) => p.test(name));
      expect(written, `${name} is not on any screen part`).toBe(true);
    }
    // The patterned names come from the menu and Settings code.
    expect(read('components/NavLinks.tsx')).toContain('data-tour={`nav:${link.key}`}');
    expect(read('components/NavLinks.tsx')).toContain('data-tour={`nav-group:${group.key}`}');
    expect(read('views/settings/settings-tabs.tsx')).toContain('data-tour={`settings-area:${t.category}`}');
  });

  it('every fixed data-tour name on screen is a contract name', () => {
    const contract = new Set<string>(TOUR_TARGETS);
    expect(onScreen.size).toBeGreaterThan(15);
    for (const name of onScreen) {
      expect(contract.has(name) || PATTERNED.some((p) => p.test(name)), `${name} is not in TOUR_TARGETS`).toBe(true);
    }
  });

  it('"Show me around" sits in the account panel, next to My access', () => {
    const shell = read('views/StaffShell.tsx');
    expect(shell.indexOf('<AccountAccessLink')).toBeLessThan(shell.indexOf('<ShowMeAroundLink />'));
    expect(shell.indexOf('<ShowMeAroundLink />')).toBeLessThan(shell.indexOf('Sign out<span'));
    expect(read('views/walkthrough/walkthrough.tsx')).toContain('if (!ctx?.replayHref) return null;');
  });
});
