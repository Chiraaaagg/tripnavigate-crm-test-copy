import type { TourKey, TourPlacement, TourStep, TourTarget } from './contracts';

/*
 * The eight tours as plain data, word for word from walkthrough-wording.md
 * (owner APPROVED 28 November 2026). Bold names in that file are plain text
 * here, as the file says. Step ids keep the file's numbers. The variants for
 * phone search Off and the work filters Off follow the owner decisions of 29
 * November 2026 (end of walkthrough-wording.md).
 *
 * A step may carry a condition (`showIf`) and wording variants (`variants`)
 * from the file's notes; resolveTour() (resolve.ts) applies them on the server
 * for the signed-in person, so the screen only ever receives final words.
 *
 * Changing a tour's words or steps: bump its `version` (the tour then shows
 * once more by itself to everyone who holds it), and update the frozen copy in
 * tests/unit/walkthrough-tours.test.ts. Each tour has its own version, so a
 * change to one role does not show every tour again.
 *
 * Declutter (DC0, 3 December 2026, version 2 of the Sales, Manager, Accounts,
 * Purchase and Super Admin tours): steps that named a menu link or Settings
 * area that is now a hidden area are removed (Quotations, Dues, Money in,
 * Money out, Records and Tally, Payment requests), and words naming one are
 * cut (Accounts: the six places and the Customers tab; Purchase: Rate
 * contracts; Super Admin: the Accounts area). Step ids keep their numbers.
 * DC1 (same release, so still version 2): sales.1 and manager.3 name the
 * Deals list chips by their new words, "All" and "Mine".
 * Declutter integration (3 December 2026): tours that named removed controls
 * or rules are reworded and their version bumped again. Manager 3 (manager.2:
 * the Approvals sections are Costs above budget, Trip cancellation charges
 * and Changes after confirmation), Accounts 3 (accounts.2 names the Packages
 * to approve chips; accounts.3 is removed: its chip is gone and one Accounts
 * person may now record and check a payment), Purchase 3 (purchase.2: the row
 * button is Take), Flight 2 (flight.2 Take; flight.3 without "Payment
 * needed") and Visa 2 (visa.2 Take; visa.4 without the Accounts fee review).
 * The new words wait for the owner's approval with the release.
 * Issues batch 5 (QU5, contract 5.1): purchase.1, flight.1 and visa.1 name the
 * desk tabs by their new words (New tasks, My tasks, Completed, All). Wording
 * only, so no version is raised (a new version would show the tour again to
 * everyone who holds it).
 *
 * Pure data; safe for client and server.
 */

/** Facts about the person and the switches that pick a step's variant (resolve.ts builds them on the server). */
export type StepCondition =
  /** The person may not open Leads (the find box is named "Find a Deal"). */
  | 'cannot_see_leads'
  /** The Deals work filters (Needs booking, Drafts, Missing details, Returned) are on the Deals list. */
  | 'work_filters_on'
  /** The "Needs booking" chip is not shown (its switch "Count of won deals with no booking (on Home)" is off). */
  | 'needs_booking_off'
  /** The person does not also hold Sales (they did not see the chips in the Sales tour). */
  | 'not_sales'
  /** The phone_search switch is off: the mobile-number words are dropped (owner decision, 29 November 2026). */
  | 'phone_search_off';

export interface StepData {
  /** The number in the approved wording. */
  n: number;
  target: TourTarget | null;
  fallbackTargets?: readonly TourTarget[];
  phoneTarget?: TourTarget;
  placement?: TourPlacement;
  title: string;
  text: string;
  /** Every condition must hold, or the step is left out. */
  showIf?: readonly StepCondition[];
  /** Every variant whose condition holds replaces the title and/or text, in order (a later one wins on the same field). */
  variants?: ReadonlyArray<{ if: StepCondition; title?: string; text?: string }>;
}

export interface TourData {
  key: TourKey;
  version: number;
  page: string;
  steps: readonly StepData[];
}

const MENU = { phoneTarget: 'menu-button', placement: 'right' } as const;

export const TOURS: Readonly<Record<TourKey, TourData>> = {
  // Section 3: Everyone (shared tour), Home.
  everyone: {
    key: 'everyone',
    version: 1,
    page: '/app',
    steps: [
      {
        n: 1,
        target: null,
        title: 'Welcome to TripNavigate',
        text: 'Here is a quick look around. It takes about a minute, and you can skip it and open it again later.',
      },
      {
        n: 2,
        target: 'nav',
        ...MENU,
        title: 'Your menu',
        text: 'Everything you work on is here, in groups. A number beside an item shows how much is waiting for you.',
      },
      {
        n: 3,
        target: 'find-box',
        phoneTarget: 'find-button',
        title: 'Find a Deal or Lead',
        text: 'Type a reference, Bitrix number, customer and trip, or a full mobile number. You see only what you may already open; numbers stay hidden.',
        variants: [
          { if: 'cannot_see_leads', title: 'Find a Deal' },
          { if: 'phone_search_off', text: 'Type a reference, Bitrix number, customer and trip. You see only what you may already open; numbers stay hidden.' },
        ],
      },
      {
        n: 4,
        target: 'home-needs-you',
        fallbackTargets: ['home-needs-you-empty'],
        title: 'What needs you',
        text: 'This is your waiting work, counted. The button on each row says what to do and opens exactly those items.',
      },
      {
        n: 5,
        target: 'notices-bell',
        title: 'Notices',
        text: 'The bell tells you when something new needs you. Urgent notices stay until you open them or mark them Done.',
      },
      {
        n: 6,
        target: 'account-menu',
        ...MENU,
        title: 'Your account',
        text: 'Your roles, My access and Sign out are here. Choose Show me around to see this tour again.',
      },
    ],
  },

  // Section 4: Sales, Deals.
  sales: {
    key: 'sales',
    version: 2,
    page: '/app/deals',
    steps: [
      {
        n: 1,
        target: 'deals-chips',
        title: 'Pick what to work on',
        text: 'Tap Needs booking, Drafts, Missing details or Returned to see only those Deals, one at a time. All brings everything back.',
        showIf: ['work_filters_on'],
        variants: [
          {
            if: 'needs_booking_off',
            text: 'Tap Drafts, Missing details or Returned to see only those Deals, one at a time. All brings everything back.',
          },
        ],
      },
      {
        n: 2,
        target: 'deals-search',
        title: 'Search the list',
        text: "Search by reference, Bitrix number, customer and trip, or a customer's full mobile number.",
        variants: [{ if: 'phone_search_off', text: 'Search by reference, Bitrix number, customer and trip.' }],
      },
      {
        n: 3,
        target: 'deals-first-row',
        title: 'Open a Deal',
        text: 'Click the customer name to open the Deal. At the top, the Next: line tells you what to do, with one button such as Start booking.',
      },
      {
        n: 4,
        target: 'deals-first-row',
        title: 'Inside a Deal',
        text: 'Each Deal has tabs: Overview, Services and tasks, Money, Documents, Messages and History. Team tasks, payments and customer messages are there.',
      },
    ],
  },

  // Section 5: Manager, Approvals.
  manager: {
    key: 'manager',
    version: 3,
    page: '/app/approvals',
    steps: [
      {
        n: 1,
        target: 'approvals-heading',
        title: 'Approvals',
        text: 'Everything that waits for your yes or no is on this page. The number in the menu shows how many.',
      },
      {
        n: 2,
        target: 'approvals-sections',
        title: 'What you approve',
        text: 'The page is in sections: Costs above budget, Trip cancellation charges and Changes after confirmation. Open one to decide.',
      },
      {
        n: 3,
        target: 'nav:deals',
        ...MENU,
        title: 'Deals for your branch',
        text: 'The Deals list shows every Deal of your branch. Use Mine or Assigned to you to narrow it.',
      },
      {
        n: 4,
        target: 'nav:deals',
        ...MENU,
        title: 'Bookings that are stuck',
        text: 'On the Deals list, Needs booking, Drafts, Missing details and Returned show bookings that need a push. One filter at a time.',
        showIf: ['work_filters_on', 'not_sales'],
      },
    ],
  },

  // Section 6: Accounts, To check.
  accounts: {
    key: 'accounts',
    version: 3,
    page: '/app/accounts',
    steps: [
      {
        n: 1,
        target: 'nav-group:accounts',
        ...MENU,
        title: 'Your Accounts menu',
        text: 'Two places: Packages to approve and Customer payments. Numbers show what is waiting.',
      },
      {
        n: 2,
        target: 'to-check-chips',
        title: 'Start with Packages to approve',
        text: 'Waiting for approval is your daily list. Returned to Sales and All show the rest.',
      },
    ],
  },

  // Section 7: Purchase, Purchase tasks.
  purchase: {
    key: 'purchase',
    version: 3,
    page: '/app/purchase',
    steps: [
      {
        n: 1,
        target: 'queue-tabs',
        title: 'Your task list',
        text: 'New tasks shows tasks nobody has picked up yet. My tasks shows yours that are still open. Completed shows finished ones. All shows who has each task.',
      },
      {
        n: 2,
        target: 'queue-next-step',
        title: 'Take a task',
        text: 'The Next step column says what to do. Take picks a task up; Continue goes straight to your work.',
      },
      {
        n: 3,
        target: 'queue-first-row',
        title: 'The task page',
        text: 'A task you hold opens on the Work tab, where you do the booking. Details, Files and History are beside it.',
      },
      {
        n: 5,
        target: 'nav:suppliers',
        ...MENU,
        title: 'Suppliers',
        text: 'Add a supplier and keep its details up to date under Suppliers.',
      },
    ],
  },

  // Section 8: Flight, Flight tasks.
  flight: {
    key: 'flight',
    version: 2,
    page: '/app/flight',
    steps: [
      {
        n: 1,
        target: 'queue-tabs',
        title: 'Your flight list',
        text: 'New tasks shows flights nobody has picked up yet. My tasks shows yours that are still open. Completed shows finished ones. All shows who has each one.',
      },
      {
        n: 2,
        target: 'queue-next-step',
        title: 'Take the flights',
        text: 'The Next step column says what to do. Take picks up the flights; Continue goes straight to your work.',
      },
      {
        n: 3,
        target: 'queue-status',
        title: 'What needs you first',
        text: 'Labels such as Booking changed and Ready to mark done show which flights need you first.',
      },
      {
        n: 4,
        target: 'queue-first-row',
        title: 'The task page',
        text: 'A task you hold opens on Work. It has two steps: Itinerary and flight changes, then Cost and payment.',
      },
      {
        n: 5,
        target: 'queue-search',
        title: 'Find a flight task',
        text: "Search by Deal, route, branch or colleague. To find a Deal by the customer's mobile number, use the find box in the menu.",
        variants: [{ if: 'phone_search_off', text: 'Search by Deal, route, branch or colleague.' }],
      },
    ],
  },

  // Section 9: Visa, Visa and passport tasks (branch Managers see the list read-only and get no Visa tour).
  visa: {
    key: 'visa',
    version: 2,
    page: '/app/visa',
    steps: [
      {
        n: 1,
        target: 'queue-tabs',
        title: 'Your task list',
        text: 'New tasks shows tasks nobody has picked up yet. My tasks shows yours that are still open. Completed shows finished ones. All shows who has each task.',
      },
      {
        n: 2,
        target: 'queue-next-step',
        title: 'Take a task',
        text: 'The Next step column says what to do. Take picks a task up; Continue goes straight to your work.',
      },
      {
        n: 3,
        target: 'queue-first-row',
        title: 'The task page',
        text: "A task you hold opens on Work, where you handle each traveller's application. Details, Files and History are beside it.",
      },
      {
        n: 4,
        target: 'queue-first-row',
        title: 'Fees and results',
        text: 'On Work, record the government fee and service fee for each traveller, then the result.',
      },
      {
        n: 5,
        target: 'queue-search',
        title: 'Find a task',
        text: "Search by Deal, country, branch or colleague. To find a Deal by the customer's mobile number, use the find box in the menu.",
        variants: [{ if: 'phone_search_off', text: 'Search by Deal, country, branch or colleague.' }],
      },
    ],
  },

  // Section 10: Super Admin, Settings Overview.
  super_admin: {
    key: 'super_admin',
    version: 2,
    page: '/app/admin',
    steps: [
      {
        n: 1,
        target: 'settings-areas',
        title: 'Settings areas',
        text: 'Settings is in areas: People and access, Company and branches, Money rules, Bitrix connection, Features, Customer messages, Imports and System health.',
      },
      {
        n: 2,
        target: 'settings-overview-rows',
        title: 'Overview at a glance',
        text: 'Each row shows one area and whether it is All set or Needs attention. Open a row to go to that area.',
      },
      {
        n: 3,
        target: 'settings-area:people',
        title: 'People and access',
        text: 'Staff, Extra access and Roles and branches are here. Use Invite staff to add a new person.',
      },
      {
        n: 4,
        target: 'settings-area:features',
        title: 'Features',
        text: 'Switches turn CRM features on or off for every branch. Change opens one box to confirm; you can add a reason.',
      },
      {
        n: 5,
        target: 'settings-area:messages',
        title: 'Customer messages',
        text: 'The booking messages customers get by e-mail and WhatsApp, and their switches, are in this area.',
      },
      {
        n: 6,
        target: 'settings-area:health',
        title: 'System health',
        text: 'Bookings, PDFs, e-mail alerts and Bitrix updates at a glance. Look here first when staff report a problem.',
      },
    ],
  },
};

/** A resolved step's id. */
export function stepId(key: TourKey, n: number): TourStep['id'] {
  return `${key}.${n}`;
}
