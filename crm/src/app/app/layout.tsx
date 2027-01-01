import type { ReactNode } from 'react';
import { PhoneSearchFlagProvider } from '@/components/ui/phone-search-flag';
import { getAppConfig } from '@/lib/config';
import { financeEnabledEntityIds } from '@/modules/finance/server/queries';
import { isDraftSaveRender } from '@/modules/fulfilment/server/b11-results';
import { markAllNoticesReadAction, markNoticeAction, setNoticePopupsAction, setNoticeSoundAction } from '@/modules/notices/server/actions';
import { listPushDevicesAction, registerPushDeviceAction, removeCurrentPushDeviceAction, removePushDeviceAction, sendPushTestAction } from '@/modules/notices/server/push-actions';
import { knownCompanyName } from '@/modules/identity/contracts';
import { requireStaff } from '@/modules/identity/server/session';
import { searchDealsAction, searchLeadsAction, searchPhoneAction } from '@/modules/search/server/actions';
import { loadPhoneSearchEnabled } from '@/modules/search/server/phone-switch';
import { WALKTHROUGH_OFF } from '@/modules/walkthrough/contracts';
import { rememberedWalkthrough } from '@/modules/walkthrough/resolve';
import { loadWalkthroughAction, markTourAction } from '@/modules/walkthrough/server/actions';
import { loadWalkthrough } from '@/modules/walkthrough/server/load';
import { rememberedQuiet } from '@/modules/walkthrough/server/quiet';
import { StaffShell } from '@/views/StaffShell';
import { accountsDeskLinks, loadBillsFlag, loadSupplierPaymentsFlag, menuCountsFor, shellPermissions } from './shell-permissions';

// Every staff page depends on the signed-in session; never prerender or cache.
export const dynamic = 'force-dynamic';

export default async function StaffLayout({ children }: { children: ReactNode }) {
  const staff = await requireStaff();
  const primary = staff.memberships.find((m) => m.isHeadOffice) ?? staff.memberships[0];
  // Navigation convenience only; every finance RPC re-checks access (phase-5a-contract.md §4).
  // Phone search (phone-search-contract.md 7.3), read alongside: the switch decides hints and holding back
  // an incomplete number only; every phone search is checked again by the database. Any read error is Off.
  // Staff walkthrough (plan 5.3): what this sign-in remembers ("nothing to show"), from one small cookie; no read.
  const [financeEntities, phoneSearchEnabled, walkthroughQuiet, draftSaveOnly] = await Promise.all([financeEnabledEntityIds(staff), loadPhoneSearchEnabled(staff), rememberedQuiet(staff.sessionId), isDraftSaveRender()]);
  const config = getAppConfig();
  const flags = shellPermissions(staff, financeEntities);
  // Payment approval (batch 3, contract 9.2): the Accounts · Supplier payments link (Accounts only; one cached
  // read of supplier_payment_counts, shared with the menu counts, Home and the page gate).
  // Issues batch 6: the Accounts · Bills link and the bill notice links (public.bills_area_open, cached per request).
  const [canSeeSupplierPayments, canSeeBills] = await Promise.all([loadSupplierPaymentsFlag(staff, financeEntities), loadBillsFlag(staff, financeEntities)]);
  return (
    <PhoneSearchFlagProvider enabled={phoneSearchEnabled}>
    <StaffShell
      // Accounts phase (contract 9.4, 11.5): the bell on every page. Reads go through GET /api/notices
      // (notice_inbox re-checks access on every read; never a Server Action, so they never queue with
      // the page's own actions); the Realtime token comes from GET /api/realtime-token; marks stay
      // actions; Realtime only signals a re-read.
      notices={{
        api: {
          mark: markNoticeAction,
          markAllRead: markAllNoticesReadAction,
          setSound: setNoticeSoundAction,
          setPopups: setNoticePopupsAction,
          // Accounts phase 3 (contract 8.4, screen 15.8): "Alerts on this device". The browser adapter is built
          // in the bell from these actions; nothing registers until the person presses "Turn on".
          push: {
            actions: { list: listPushDevicesAction, register: registerPushDeviceAction, remove: removePushDeviceAction, removeCurrent: removeCurrentPushDeviceAction, test: sendPushTestAction },
            vapidPublicKey: process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ?? '',
          },
        },
        realtime: { supabaseUrl: config.supabaseUrl, supabasePublishableKey: config.supabasePublishableKey, userId: staff.userId },
        billsOpen: canSeeBills,
      }}
      viewer={{
        displayName: staff.displayName,
        primaryRole: primary?.roleName ?? '',
        primaryBranch: primary?.branchName ?? '',
        // Account panel (FP-004): the person's own memberships, already loaded by requireStaff. R1 (N6): with the
        // company name (requireStaff's COMPANY_NOT_KNOWN placeholder is left out, so the frame falls back to the company).
        memberships: staff.memberships.map((m) => ({ roleName: m.roleName, branchName: m.branchName, isHeadOffice: m.isHeadOffice, companyName: knownCompanyName(m.legalEntityName) })),
        ...flags,
        ...accountsDeskLinks(staff, financeEntities),
        canSeeSupplierPayments,
        canSeeBills,
      }}
      // UX redesign R1 (N3): menu counts from the reads Home already makes, not awaited: the promise
      // streams to the menu, so the page never waits for it; each read fails on its own to "count not known".
      // After a Book now draft save they are not read again: the menu keeps its numbers (menuCountsFor).
      counts={menuCountsFor(staff, financeEntities, draftSaveOnly)}
      // UX redesign R1 (C9): the quick search uses the two existing search actions. The Leads one only for
      // people the Leads page lets in (same flag as the Leads link); the action re-checks on every call.
      // Phone search: one call for both kinds (one count); the database keeps only rows the person can open.
      search={{ deals: searchDealsAction, leads: flags.canSeeLeads ? searchLeadsAction : undefined, phone: searchPhoneAction }}
      // Staff walkthrough (plan 5.2, 5.3): the person's tours, not awaited (the promise streams to the frame, so the page
      // never waits for it); any read error or switch Off shows nothing. The actions re-check the session.
      // Once the sign-in remembers "nothing to show" there is no read at all: 'off' = WALKTHROUGH_OFF (nothing,
      // never posted again); 'none' = the tours' pages only (for "Show me around", whose steps are read when pressed).
      // Always a config object, never null: the frame's component tree must be the same with or without the cookie,
      // or the first refresh after it lands would draw the whole page again (re-review P1-R1).
      walkthrough={{
        data:
          walkthroughQuiet === 'off'
            ? WALKTHROUGH_OFF
            : walkthroughQuiet === 'none'
              ? rememberedWalkthrough(staff.access.memberships.map((m) => m.roleCode))
              : loadWalkthrough(staff),
        mark: markTourAction,
        load: loadWalkthroughAction,
        remembered: walkthroughQuiet === 'none',
        rememberQuiet: true,
      }}
    >
      {children}
    </StaffShell>
    </PhoneSearchFlagProvider>
  );
}
