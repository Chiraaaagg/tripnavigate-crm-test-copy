import { describe, expect, it } from 'vitest';
import {
  TOUR_KEYS,
  TOUR_TARGETS,
  TOUR_TEXT,
  type Tour,
  type TourKey,
  type WalkthroughForViewer,
  WALKTHROUGH_OFF,
  dueTourForPage,
  isMenuTarget,
  replayTourForPage,
  tourPath,
  withoutDue,
} from '@/modules/walkthrough/contracts';
import { type StoredTourState, type TourContext, buildWalkthrough, dueReason, resolveTour, toursFor } from '@/modules/walkthrough/resolve';
import { TOURS } from '@/modules/walkthrough/tours';

/**
 * Staff walkthrough, pure rules (plan.md 5.1, 5.4; walkthrough-wording.md,
 * owner APPROVED 28 November 2026).
 *
 *   - Every card's title and text equal the approved wording, word for word
 *     (bold names as plain text). APPROVED below is a frozen copy of the
 *     wording file's tables; a change needs the owner's approval, a version
 *     bump of that tour and an update here.
 *   - Declutter (DC0, 3 December 2026): the steps naming a hidden area are
 *     removed (sales.5, sales.6, manager.5, accounts.4 to 6, purchase.4) and
 *     the words naming one are cut (accounts.1, accounts.2, purchase.5,
 *     super_admin.1); those tours are at version 2. No step targets a hidden
 *     menu link. DC1 (same release, still version 2): sales.1 and
 *     manager.3 name the Deals list chips "All" and "Mine". The new words go to the owner with the release.
 *   - Declutter integration (3 December 2026): manager.2 names the kept
 *     Approvals sections; accounts.2 names the Packages to approve chips and
 *     accounts.3 is removed (its chip is gone; one Accounts person may record
 *     and check a payment); purchase.2, flight.2 and visa.2 name the row's
 *     Take button; flight.3 drops "Payment needed"; visa.4 drops the Accounts
 *     fee review. Manager, Accounts and Purchase are at version 3, Flight and
 *     Visa at version 2.
 *   - The notes' variants: "Find a Deal", "Needs booking" off, work filters
 *     off, Manager step 4 left out for a person who also holds Sales.
 *   - Tours per role and role combination (roles from the session).
 *   - Due rules: first time, new version, offered once more after 'later',
 *     never after done, skipped or 'later' twice; the shared tour first.
 *   - Data shape for the screens: valid data-tour names, phone targets for
 *     menu targets, fallbacks (a step with no target on the page is skipped by
 *     the screen; the data gives it the names to try).
 */

/** [step id, title, text] of walkthrough-wording.md sections 3 to 10, in order. */
const APPROVED: ReadonlyArray<readonly [string, string, string]> = [
  ['everyone.1', 'Welcome to TripNavigate', 'Here is a quick look around. It takes about a minute, and you can skip it and open it again later.'],
  ['everyone.2', 'Your menu', 'Everything you work on is here, in groups. A number beside an item shows how much is waiting for you.'],
  ['everyone.3', 'Find a Deal or Lead', 'Type a reference, Bitrix number, customer and trip, or a full mobile number. You see only what you may already open; numbers stay hidden.'],
  ['everyone.4', 'What needs you', 'This is your waiting work, counted. The button on each row says what to do and opens exactly those items.'],
  ['everyone.5', 'Notices', 'The bell tells you when something new needs you. Urgent notices stay until you open them or mark them Done.'],
  ['everyone.6', 'Your account', 'Your roles, My access and Sign out are here. Choose Show me around to see this tour again.'],
  ['sales.1', 'Pick what to work on', 'Tap Needs booking, Drafts, Missing details or Returned to see only those Deals, one at a time. All brings everything back.'],
  ['sales.2', 'Search the list', 'Search by reference, Bitrix number, customer and trip, or a customer\'s full mobile number.'],
  ['sales.3', 'Open a Deal', 'Click the customer name to open the Deal. At the top, the Next: line tells you what to do, with one button such as Start booking.'],
  ['sales.4', 'Inside a Deal', 'Each Deal has tabs: Overview, Services and tasks, Money, Documents, Messages and History. Team tasks, payments and customer messages are there.'],
  ['manager.1', 'Approvals', 'Everything that waits for your yes or no is on this page. The number in the menu shows how many.'],
  ['manager.2', 'What you approve', 'The page is in sections: Costs above budget, Trip cancellation charges and Changes after confirmation. Open one to decide.'],
  ['manager.3', 'Deals for your branch', 'The Deals list shows every Deal of your branch. Use Mine or Assigned to you to narrow it.'],
  ['manager.4', 'Bookings that are stuck', 'On the Deals list, Needs booking, Drafts, Missing details and Returned show bookings that need a push. One filter at a time.'],
  ['accounts.1', 'Your Accounts menu', 'Two places: Packages to approve and Customer payments. Numbers show what is waiting.'],
  ['accounts.2', 'Start with Packages to approve', 'Waiting for approval is your daily list. Returned to Sales and All show the rest.'],
  ['purchase.1', 'Your task list', 'New tasks shows tasks nobody has picked up yet. My tasks shows yours that are still open. Completed shows finished ones. All shows who has each task.'],
  ['purchase.2', 'Take a task', 'The Next step column says what to do. Take picks a task up; Continue goes straight to your work.'],
  ['purchase.3', 'The task page', 'A task you hold opens on the Work tab, where you do the booking. Details, Files and History are beside it.'],
  ['purchase.5', 'Suppliers', 'Add a supplier and keep its details up to date under Suppliers.'],
  ['flight.1', 'Your flight list', 'New tasks shows flights nobody has picked up yet. My tasks shows yours that are still open. Completed shows finished ones. All shows who has each one.'],
  ['flight.2', 'Take the flights', 'The Next step column says what to do. Take picks up the flights; Continue goes straight to your work.'],
  ['flight.3', 'What needs you first', 'Labels such as Booking changed and Ready to mark done show which flights need you first.'],
  ['flight.4', 'The task page', 'A task you hold opens on Work. It has two steps: Itinerary and flight changes, then Cost and payment.'],
  ['flight.5', 'Find a flight task', 'Search by Deal, route, branch or colleague. To find a Deal by the customer\'s mobile number, use the find box in the menu.'],
  ['visa.1', 'Your task list', 'New tasks shows tasks nobody has picked up yet. My tasks shows yours that are still open. Completed shows finished ones. All shows who has each task.'],
  ['visa.2', 'Take a task', 'The Next step column says what to do. Take picks a task up; Continue goes straight to your work.'],
  ['visa.3', 'The task page', 'A task you hold opens on Work, where you handle each traveller\'s application. Details, Files and History are beside it.'],
  ['visa.4', 'Fees and results', 'On Work, record the government fee and service fee for each traveller, then the result.'],
  ['visa.5', 'Find a task', 'Search by Deal, country, branch or colleague. To find a Deal by the customer\'s mobile number, use the find box in the menu.'],
  ['super_admin.1', 'Settings areas', 'Settings is in areas: People and access, Company and branches, Money rules, Bitrix connection, Features, Customer messages, Imports and System health.'],
  ['super_admin.2', 'Overview at a glance', 'Each row shows one area and whether it is All set or Needs attention. Open a row to go to that area.'],
  ['super_admin.3', 'People and access', 'Staff, Extra access and Roles and branches are here. Use Invite staff to add a new person.'],
  ['super_admin.4', 'Features', 'Switches turn CRM features on or off for every branch. Change opens one box to confirm; you can add a reason.'],
  ['super_admin.5', 'Customer messages', 'The booking messages customers get by e-mail and WhatsApp, and their switches, are in this area.'],
  ['super_admin.6', 'System health', 'Bookings, PDFs, e-mail alerts and Bitrix updates at a glance. Look here first when staff report a problem.'],];

/** Context in which every step of every tour shows (Manager steps need a person without Sales). */
function ctx(roles: string[], opts: Partial<Omit<TourContext, 'roleCodes'>> = {}): TourContext {
  return {
    roleCodes: new Set(roles),
    canSeeLeads: opts.canSeeLeads ?? true,
    workFilters: opts.workFilters ?? ['needs_booking', 'drafts', 'missing_details', 'returned'],
    phoneSearch: opts.phoneSearch ?? true,
  };
}

const ROLE_OF: Record<TourKey, string[]> = {
  everyone: ['viewer'],
  sales: ['sales'],
  manager: ['manager'],
  accounts: ['accounts'],
  purchase: ['purchase'],
  flight: ['flight'],
  visa: ['visa'],
  super_admin: ['super_admin'],
};

const resolved = (key: TourKey, c: TourContext = ctx(ROLE_OF[key])) => resolveTour(TOURS[key], c);
const triples = (t: Tour) => t.steps.map((s) => [s.id, s.title, s.text] as const);

describe('wording: every card equals the approved text', () => {
  it('all eight tours, every step, in order', () => {
    const all = TOUR_KEYS.flatMap((k) => triples(resolved(k)));
    expect(all).toEqual(APPROVED);
  });

  it('step counts: 6, 4, 4, 2, 4, 5, 5, 6 (declutter: steps naming hidden areas or removed controls removed)', () => {
    expect(TOUR_KEYS.map((k) => resolved(k).steps.length)).toEqual([6, 4, 4, 2, 4, 5, 5, 6]);
  });

  it('declutter: every changed tour has a new version (DC0 and DC1: 2; integration rewording: Manager, Accounts, Purchase 3, Flight and Visa 2)', () => {
    expect(TOUR_KEYS.map((k) => [k, TOURS[k].version])).toEqual([
      ['everyone', 1],
      ['sales', 2],
      ['manager', 3],
      ['accounts', 3],
      ['purchase', 3],
      ['flight', 2],
      ['visa', 2],
      ['super_admin', 2],
    ]);
  });

  it('declutter: no step points at, falls back to or names a hidden area', () => {
    const hiddenTargets = ['nav:quotations', 'nav:own-dues', 'nav:payment-requests', 'nav:rate-contracts', 'purchase-payment-requests-tab'];
    for (const key of TOUR_KEYS) {
      for (const s of TOURS[key].steps) {
        const id = `${key}.${s.n}`;
        for (const t of [s.target, ...(s.fallbackTargets ?? [])]) {
          expect(hiddenTargets, id).not.toContain(t);
          if (t?.startsWith('nav:accounts:')) expect(['nav:accounts:to-check', 'nav:accounts:customer-payments'], id).toContain(t);
        }
        expect(`${s.title} ${s.text}`, id).not.toMatch(/Quotations|Dues|Money in|Money out|Records and Tally|Payment requests|Rate contracts|Cash and bank|Tally/);
      }
    }
  });

  it('declutter integration: no step points at a removed control or names a removed action or rule', () => {
    for (const key of TOUR_KEYS) {
      for (const s of TOURS[key].steps) {
        const id = `${key}.${s.n}`;
        for (const t of [s.target, ...(s.fallbackTargets ?? [])]) expect(t, id).not.toBe('to-check-receipts-chip');
        expect(`${s.title} ${s.text}`, id).not.toMatch(/Review and take|Open to take|Payment needed|verif|Supplier payments|Refunds|sent a fee back|Booking reviews/i);
      }
    }
  });

  it('titles have at most six words; no markup, no bold, no digits, no customer data', () => {
    for (const [, title, text] of APPROVED) {
      expect(title.split(/\s+/).length, title).toBeLessThanOrEqual(6);
      expect(`${title} ${text}`).not.toMatch(/\*|<|>|[0-9]|₹|INR/);
    }
  });

  it('desk tours (Purchase, Flight, Visa) never mention selling price or margin', () => {
    for (const key of ['purchase', 'flight', 'visa'] as const) {
      for (const s of TOURS[key].steps) expect(`${s.title} ${s.text}`, `${key}.${s.n}`).not.toMatch(/selling|margin|price|profit/i);
    }
  });

  it('the card words: Back, Next, Done, Skip tour, Show me around, Step n of m', () => {
    expect(TOUR_TEXT).toMatchObject({ back: 'Back', next: 'Next', done: 'Done', skip: 'Skip tour', showMeAround: 'Show me around' });
    expect(TOUR_TEXT.stepOf(2, 6)).toBe('Step 2 of 6');
  });
});

describe('wording variants from the notes', () => {
  it('Everyone 3: "Find a Deal" for a person who may not open Leads; same text', () => {
    const step = resolved('everyone', ctx(['purchase'], { canSeeLeads: false })).steps.find((s) => s.id === 'everyone.3')!;
    expect(step.title).toBe('Find a Deal');
    expect(step.text).toBe(APPROVED.find(([id]) => id === 'everyone.3')![2]);
  });

  it('Sales 1: the text without Needs booking when that chip is not shown', () => {
    const step = resolved('sales', ctx(['sales'], { workFilters: ['drafts', 'missing_details', 'returned'] })).steps[0]!;
    expect(step).toMatchObject({
      id: 'sales.1',
      title: 'Pick what to work on',
      text: 'Tap Drafts, Missing details or Returned to see only those Deals, one at a time. All brings everything back.',
    });
  });

  it('work filters off: Sales 1 and Manager 4 are left out (their chips are not on the list)', () => {
    const off = ctx(['sales', 'manager'], { workFilters: [] });
    expect(resolved('sales', off).steps.map((s) => s.id)).toEqual(['sales.2', 'sales.3', 'sales.4']);
    expect(resolved('manager', ctx(['manager'], { workFilters: [] })).steps.map((s) => s.id)).toEqual(['manager.1', 'manager.2', 'manager.3']);
  });

  it('Manager 4 is left out for a person who also holds Sales (shown once, in the Sales tour)', () => {
    const both = ctx(['sales', 'manager']);
    expect(resolved('manager', both).steps.map((s) => s.id)).toEqual(['manager.1', 'manager.2', 'manager.3']);
    expect(resolved('sales', both).steps.map((s) => s.id)).toEqual(['sales.1', 'sales.2', 'sales.3', 'sales.4']);
  });

  it('phone search Off (owner decision 29 Nov): only the mobile-number words go; every other card stays word for word', () => {
    const off = (key: TourKey, roles: string[] = ROLE_OF[key], o: Partial<Omit<TourContext, 'roleCodes'>> = {}) =>
      resolved(key, ctx(roles, { ...o, phoneSearch: false }));
    const changed: Record<string, string> = {
      'everyone.3': 'Type a reference, Bitrix number, customer and trip. You see only what you may already open; numbers stay hidden.',
      'sales.2': 'Search by reference, Bitrix number, customer and trip.',
      'flight.5': 'Search by Deal, route, branch or colleague.',
      'visa.5': 'Search by Deal, country, branch or colleague.',
    };
    const all = TOUR_KEYS.flatMap((k) => triples(off(k)));
    expect(all.map(([id]) => id)).toEqual(APPROVED.map(([id]) => id));
    for (const [id, title, text] of all) {
      const approved = APPROVED.find(([a]) => a === id)!;
      expect(title, id).toBe(approved[1]);
      expect(text, id).toBe(changed[id] ?? approved[2]);
      expect(text, id).not.toMatch(/mobile/);
    }
    // Both variants of Everyone 3 together: "Find a Deal" and the text without the number.
    expect(off('everyone', ['purchase'], { canSeeLeads: false }).steps.find((s) => s.id === 'everyone.3')).toMatchObject({
      title: 'Find a Deal',
      text: changed['everyone.3'],
    });
  });

  it('phone search On keeps the approved mobile-number words', () => {
    for (const id of ['everyone.3', 'sales.2', 'flight.5', 'visa.5']) {
      const key = id.split('.')[0] as TourKey;
      const text = resolved(key, ctx(ROLE_OF[key], { phoneSearch: true })).steps.find((s) => s.id === id)!.text;
      expect(text, id).toBe(APPROVED.find(([a]) => a === id)![2]);
      expect(text, id).toMatch(/mobile number/);
    }
  });

  it('work filters Off with phone search Off: Sales 1 and Manager 4 not shown, the rest as above', () => {
    const c = ctx(['manager'], { workFilters: [], phoneSearch: false });
    expect(resolved('sales', { ...c, roleCodes: new Set(['sales']) }).steps.map((s) => s.id)).toEqual(['sales.2', 'sales.3', 'sales.4']);
    expect(resolved('manager', c).steps.map((s) => s.id)).toEqual(['manager.1', 'manager.2', 'manager.3']);
  });

  it('Manager 4 stays word for word while Needs booking is off (only the work filters switch removes it)', () => {
    const step = resolved('manager', ctx(['manager'], { workFilters: ['drafts', 'missing_details', 'returned'] })).steps.find((s) => s.id === 'manager.4')!;
    expect(step.text).toBe(APPROVED.find(([id]) => id === 'manager.4')![2]);
  });

  it('resolved steps carry no condition: only id, target, fallbacks, phone target, placement, title and text', () => {
    for (const key of TOUR_KEYS) {
      for (const s of resolved(key).steps) {
        for (const k of Object.keys(s)) expect(['id', 'target', 'fallbackTargets', 'phoneTarget', 'placement', 'title', 'text']).toContain(k);
      }
    }
  });
});

describe('tours per role and role combination (roles from the session)', () => {
  it.each([
    [[], ['everyone']],
    [['viewer'], ['everyone']],
    [['sales'], ['everyone', 'sales']],
    [['sales', 'sales'], ['everyone', 'sales']],
    [['manager'], ['everyone', 'manager']],
    [['accounts'], ['everyone', 'accounts']],
    [['purchase'], ['everyone', 'purchase']],
    [['flight'], ['everyone', 'flight']],
    [['visa'], ['everyone', 'visa']],
    [['super_admin'], ['everyone', 'super_admin']],
    [['manager', 'sales'], ['everyone', 'sales', 'manager']],
    [['super_admin', 'manager', 'accounts'], ['everyone', 'manager', 'accounts', 'super_admin']],
    [['purchase', 'sales'], ['everyone', 'sales', 'purchase']],
    [['flight', 'visa'], ['everyone', 'flight', 'visa']],
    [['unknown_role'], ['everyone']],
  ])('%j -> %j', (roles, tours) => {
    expect(toursFor(roles)).toEqual(tours);
  });

  it('a branch Manager gets no Visa or Flight tour (they see those lists read-only)', () => {
    expect(toursFor(['manager'])).not.toContain('visa');
    expect(toursFor(['manager'])).not.toContain('flight');
  });

  it('each tour runs on its own page; no two tours share a page', () => {
    expect(Object.fromEntries(TOUR_KEYS.map((k) => [k, TOURS[k].page]))).toEqual({
      everyone: '/app',
      sales: '/app/deals',
      manager: '/app/approvals',
      accounts: '/app/accounts',
      purchase: '/app/purchase',
      flight: '/app/flight',
      visa: '/app/visa',
      super_admin: '/app/admin',
    });
    expect(new Set(TOUR_KEYS.map((k) => TOURS[k].page)).size).toBe(TOUR_KEYS.length);
  });

  it('a person with Sales and Manager gets the shared tour once and each role tour with its own steps', () => {
    const w = buildWalkthrough({ enabled: true, ctx: ctx(['sales', 'manager']), stored: [] });
    expect(w.tours.map((t) => t.key)).toEqual(['everyone', 'sales', 'manager']);
    const ids = w.tours.flatMap((t) => t.steps.map((s) => s.id));
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.startsWith('everyone.'))).toHaveLength(6);
  });
});

describe('data shape for the screens', () => {
  const targets: readonly string[] = TOUR_TARGETS;

  it('every target, fallback and phone target is a known data-tour name; ids are unique', () => {
    const ids = new Set<string>();
    for (const key of TOUR_KEYS) {
      for (const s of resolved(key).steps) {
        expect(ids.has(s.id), s.id).toBe(false);
        ids.add(s.id);
        if (s.target !== null) expect(targets, s.id).toContain(s.target);
        for (const f of s.fallbackTargets ?? []) expect(targets, s.id).toContain(f);
        if (s.phoneTarget) expect(targets, s.id).toContain(s.phoneTarget);
      }
    }
    expect(new Set(TOUR_TARGETS).size).toBe(TOUR_TARGETS.length);
  });

  it('only the shared welcome has no target', () => {
    const none = TOUR_KEYS.flatMap((k) => resolved(k).steps.filter((s) => s.target === null).map((s) => s.id));
    expect(none).toEqual(['everyone.1']);
  });

  it('on phones a card whose target is in the folded menu points at the Menu button', () => {
    for (const key of TOUR_KEYS) {
      for (const s of resolved(key).steps) {
        if (s.target && isMenuTarget(s.target)) expect(s.phoneTarget, s.id).toBe('menu-button');
      }
    }
    expect(resolved('everyone').steps.find((s) => s.id === 'everyone.3')!.phoneTarget).toBe('find-button');
  });

  it('fallbacks: Home empty message for What needs you; no other step has one (declutter: Payment requests is hidden)', () => {
    expect(resolved('everyone').steps.find((s) => s.id === 'everyone.4')!.fallbackTargets).toEqual(['home-needs-you-empty']);
    const withFallback = TOUR_KEYS.flatMap((k) => resolved(k).steps.filter((s) => s.fallbackTargets?.length).map((s) => s.id));
    expect(withFallback).toEqual(['everyone.4']);
  });

  it('menu link names follow nav:<SectionKey>', () => {
    expect(isMenuTarget('nav:accounts:money-in')).toBe(true);
    expect(isMenuTarget('nav-group:accounts')).toBe(true);
    expect(isMenuTarget('account-menu')).toBe(true);
    expect(isMenuTarget('deals-chips')).toBe(false);
  });
});

const stored = (s: Partial<StoredTourState> & Pick<StoredTourState, 'tourKey'>): StoredTourState => ({
  tourVersion: 1,
  state: 'done',
  laterCount: 0,
  laterThisSession: false,
  ...s,
});

describe('due rules', () => {
  const v1 = { version: 1 };
  const v2 = { version: 2 };

  it('first time, new version, offered once more; never after done, skipped or later twice', () => {
    expect(dueReason(v1, undefined)).toBe('first_time');
    expect(dueReason(v1, stored({ tourKey: 'sales', state: 'done' }))).toBeNull();
    expect(dueReason(v1, stored({ tourKey: 'sales', state: 'skipped' }))).toBeNull();
    expect(dueReason(v1, stored({ tourKey: 'sales', state: 'later', laterCount: 1, laterThisSession: true }))).toBeNull();
    expect(dueReason(v1, stored({ tourKey: 'sales', state: 'later', laterCount: 1 }))).toBe('offered_again');
    expect(dueReason(v1, stored({ tourKey: 'sales', state: 'later', laterCount: 2 }))).toBeNull();
  });

  it('a version bump shows a finished, skipped or twice put-off tour again; a newer stored version never shows', () => {
    for (const s of [stored({ tourKey: 'sales' }), stored({ tourKey: 'sales', state: 'skipped' }), stored({ tourKey: 'sales', state: 'later', laterCount: 2 })]) {
      expect(dueReason(v2, s)).toBe('new_version');
    }
    expect(dueReason(v1, stored({ tourKey: 'sales', tourVersion: 2, state: 'later', laterCount: 1 }))).toBeNull();
  });

  it('buildWalkthrough: due tours in order with their reasons; switch Off is nothing at all', () => {
    const w = buildWalkthrough({
      enabled: true,
      ctx: ctx(['sales', 'accounts']),
      stored: [
        stored({ tourKey: 'everyone', tourVersion: TOURS.everyone.version }),
        stored({ tourKey: 'sales', tourVersion: TOURS.sales.version, state: 'later', laterCount: 1 }),
        // A stored row of a tour the person no longer holds is ignored.
        stored({ tourKey: 'purchase', tourVersion: 0 }),
      ],
    });
    expect(w.tours.map((t) => t.key)).toEqual(['everyone', 'sales', 'accounts']);
    expect(w.due).toEqual(['sales', 'accounts']);
    expect(w.dueReasons).toEqual({ sales: 'offered_again', accounts: 'first_time' });
    expect(buildWalkthrough({ enabled: false, ctx: ctx(['sales']), stored: [] })).toEqual(WALKTHROUGH_OFF);
  });

  it('a stored row for an older version of a tour makes it due as new_version', () => {
    const w = buildWalkthrough({ enabled: true, ctx: ctx(['visa']), stored: [stored({ tourKey: 'visa', tourVersion: TOURS.visa.version - 1 })] });
    expect(w.dueReasons.visa).toBe('new_version');
  });
});

describe('which tour on which page', () => {
  const build = (roles: string[], rows: StoredTourState[] = []) => buildWalkthrough({ enabled: true, ctx: ctx(roles), stored: rows });

  it('the shared tour on Home first; a role tour waits until the shared tour was shown', () => {
    const w = build(['sales']);
    expect(dueTourForPage(w, '/app')).toMatchObject({ key: 'everyone', reason: 'first_time' });
    expect(dueTourForPage(w, '/app/deals')).toBeNull();
    const after = withoutDue(w, 'everyone');
    expect(after.due).toEqual(['sales']);
    expect(dueTourForPage(after, '/app')).toBeNull();
    expect(dueTourForPage(after, '/app/deals?filter=drafts')).toMatchObject({ key: 'sales', reason: 'first_time' });
    expect(dueTourForPage(after, '/app/deals/')).toMatchObject({ key: 'sales' });
    // Only on its own page: not on a Deal, not elsewhere.
    expect(dueTourForPage(after, '/app/deals/d0000000-0000-4000-8000-000000000001')).toBeNull();
    expect(dueTourForPage(after, '/app/quotations')).toBeNull();
  });

  it('a shared tour offered once more does not hold the role tours back', () => {
    const w = build(['purchase'], [stored({ tourKey: 'everyone', state: 'later', laterCount: 1 })]);
    expect(w.dueReasons.everyone).toBe('offered_again');
    expect(dueTourForPage(w, '/app/purchase')).toMatchObject({ key: 'purchase' });
  });

  it('withoutDue leaves the data unchanged for a tour that is not due', () => {
    const w = build(['sales']);
    expect(withoutDue(w, 'manager')).toBe(w);
  });

  it('"Show me around": the role tour of this page, else the shared tour; nothing when Off', () => {
    // Finished at the current version of each tour (declutter: sales and manager are at version 2), so none is due.
    const w: WalkthroughForViewer = build(['sales', 'manager'], [
      stored({ tourKey: 'everyone', tourVersion: TOURS.everyone.version }),
      stored({ tourKey: 'sales', tourVersion: TOURS.sales.version }),
      stored({ tourKey: 'manager', tourVersion: TOURS.manager.version }),
    ]);
    expect(w.due).toEqual([]);
    expect(replayTourForPage(w, '/app/deals')!.key).toBe('sales');
    expect(replayTourForPage(w, '/app/approvals')!.key).toBe('manager');
    expect(replayTourForPage(w, '/app/quotations')!.key).toBe('everyone');
    expect(replayTourForPage(w, '/app')!.key).toBe('everyone');
    expect(replayTourForPage(WALKTHROUGH_OFF, '/app')).toBeNull();
    expect(dueTourForPage(WALKTHROUGH_OFF, '/app')).toBeNull();
  });

  it('tourPath drops the query, the hash and a trailing slash', () => {
    expect(tourPath('/app/deals?filter=drafts#x')).toBe('/app/deals');
    expect(tourPath('/app/')).toBe('/app');
    expect(tourPath('/')).toBe('/');
  });
});
