import type { ReactNode } from 'react';
import type { MyWorkCounts } from '@/modules/fulfilment/contracts';
import { settingsOverviewRows } from '@/modules/settings/contracts';
import { TOURS } from '@/modules/walkthrough/tours';
import { buildWalkthrough, type StoredTourState, type TourContext } from '@/modules/walkthrough/resolve';
import { type TourKey, type WalkthroughForViewer, WALKTHROUGH_OFF } from '@/modules/walkthrough/contracts';
import { DealsListScreen } from '@/views/deals-list-view';
import { HomeView, NO_HOME_ROLES } from '@/views/home-view';
import { PurchaseQueuePage } from '@/views/purchase-views';
import { SettingsFrame } from '@/views/settings/settings-frame';
import { SettingsOverviewView } from '@/views/settings/settings-overview';
import { type ShellViewer, StaffShell } from '@/views/StaffShell';
import type { WalkthroughConfig } from '@/views/walkthrough/walkthrough';
import { purchase, purchaseQueue } from './b1-states';
import { previewDealsProps } from './batch1-fixtures';
import { previewSearchDealsAction, previewSearchLeadsAction } from './batch5-search-preview-actions';
import { PREVIEW_DEAL_PAGE } from './batch5-search-states';
import { previewSettingsTabs, settingsOwner } from './settings-preview-frame';
import { previewMarkTourAction } from './walkthrough-preview-actions';

/*
 * Staff walkthrough preview states (redesign leftovers item 3, switch
 * staff_walkthrough On): the tours resolved by the server module's own rules
 * (buildWalkthrough over TOURS) for synthetic viewers, in the real frame, on
 * the page each tour runs on (currentPath). Marks go to a stand-in that writes
 * nothing. Synthetic props only; rendered by the design-review gallery
 * (page.tsx), never in production.
 *
 *   wt-home          shared tour due on Home (Sales; find box, What needs you, account menu)
 *   wt-home-empty    the same with nothing waiting (the card points at the empty message)
 *   wt-deals         shared tour done; the Sales tour due on Deals (work chips on, Needs booking off)
 *   wt-purchase      shared tour done; the Purchase tour due on Purchase tasks
 *   wt-settings      shared tour done; the Super Admin tour due on Settings › Overview
 *   wt-replay        every tour done: nothing shows by itself; "Show me around" replays
 *   wt-off           switch Off: nothing shows and no "Show me around"
 *   wt-frozen-guard  a due tour named for the Book now form address: never starts there
 */

const NOW = '2026-11-29T06:00:00Z';

const salesViewer: ShellViewer = {
  displayName: 'Synthetic Sales Delhi A',
  primaryRole: 'Sales',
  primaryBranch: 'Delhi',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeeLeads: true,
  canSeeQuotations: true,
};

const salesWork: MyWorkCounts = { waitingForMe: 3, returnedToMe: 1, missingDetails: 2, intakeNeeded: 0, receiptsToVerify: null, requestsToApprove: null, claimsToProcess: null, expensesToReview: null, visaTasksWaiting: null };
const quietWork: MyWorkCounts = { waitingForMe: 0, returnedToMe: 0, missingDetails: 0, intakeNeeded: 0, receiptsToVerify: null, requestsToApprove: null, claimsToProcess: null, expensesToReview: null, visaTasksWaiting: null };

function ctx(roles: string[], canSeeLeads: boolean, workFilters: readonly string[]): TourContext {
  return { roleCodes: new Set(roles), canSeeLeads, workFilters };
}

function stored(keys: TourKey[]): StoredTourState[] {
  return keys.map((k) => ({ tourKey: k, tourVersion: TOURS[k].version, state: 'done', laterCount: 0, laterThisSession: false }));
}

function walkthrough(roles: string[], done: TourKey[] = [], opts: { canSeeLeads?: boolean; workFilters?: readonly string[] } = {}): WalkthroughForViewer {
  return buildWalkthrough({ enabled: true, ctx: ctx(roles, opts.canSeeLeads ?? true, opts.workFilters ?? []), stored: stored(done) });
}

function config(data: WalkthroughForViewer): WalkthroughConfig {
  return { data, mark: previewMarkTourAction };
}

// The find box as the layout gives it to someone who may open Leads ("Find a Deal or Lead", as the tour's card says).
const search = { deals: previewSearchDealsAction, leads: previewSearchLeadsAction };

function home(work: MyWorkCounts, data: WalkthroughForViewer): ReactNode {
  return (
    <StaffShell viewer={salesViewer} currentPath="/app" search={search} walkthrough={config(data)}>
      <HomeView displayName={salesViewer.displayName} counts={{ visible: 1, owned: 1, assigned: 0 }} roles={{ ...NO_HOME_ROLES, bookings: true }} myWork={work} />
    </StaffShell>
  );
}

function settingsOverview(): ReactNode {
  const tabs = previewSettingsTabs(settingsOwner);
  const facts = { people: 'unknown', company: 'unknown', money: 'unknown', bitrix: 'unknown', features: 'unknown', messages: 'unknown', health: 'unknown' } as const;
  return (
    <StaffShell viewer={settingsOwner} currentPath="/app/admin" search={search} walkthrough={config(walkthrough(['super_admin'], ['everyone']))}>
      <SettingsFrame tabs={tabs} currentPath="/app/admin">
        <SettingsOverviewView rows={settingsOverviewRows(tabs, facts)} tabs={tabs} />
      </SettingsFrame>
    </StaffShell>
  );
}

/** A due tour with the Book now form address as its page (contracts allow any page string): the frozen-form guard must hold it back. */
function frozenGuard(): WalkthroughForViewer {
  const w = walkthrough(['sales']);
  const book = '/app/deals/00000000-0000-4000-8000-000000000101/book';
  return { ...w, tours: w.tours.map((t) => (t.key === 'everyone' ? { ...t, page: book } : t)) };
}

export const WALKTHROUGH_STATES = ['wt-home', 'wt-home-empty', 'wt-deals', 'wt-purchase', 'wt-settings', 'wt-replay', 'wt-off', 'wt-frozen-guard'] as const;

export function renderWalkthroughState(state: string): ReactNode | null {
  switch (state) {
    case 'wt-home':
      return home(salesWork, walkthrough(['sales'], ['sales']));
    case 'wt-home-empty':
      return home(quietWork, walkthrough(['sales'], ['sales']));
    case 'wt-deals':
      return (
        <StaffShell viewer={salesViewer} currentPath="/app/deals" search={search} walkthrough={config(walkthrough(['sales'], ['everyone'], { workFilters: ['drafts', 'missing_details', 'returned'] }))}>
          <DealsListScreen {...previewDealsProps({ items: PREVIEW_DEAL_PAGE, total: 44, pageSize: 8 })} now={NOW} search={previewSearchDealsAction} />
        </StaffShell>
      );
    case 'wt-purchase':
      return (
        <StaffShell viewer={{ ...purchase, canSeePurchasePayments: true }} currentPath="/app/purchase" search={search} walkthrough={config(walkthrough(['purchase'], ['everyone'], { canSeeLeads: false }))}>
          <PurchaseQueuePage queue={{ tasks: purchaseQueue }} canTakeTasks show="all" />
        </StaffShell>
      );
    case 'wt-settings':
      return settingsOverview();
    case 'wt-replay':
      return home(salesWork, walkthrough(['sales'], ['everyone', 'sales']));
    case 'wt-off':
      return home(salesWork, WALKTHROUGH_OFF);
    case 'wt-frozen-guard':
      return (
        <StaffShell viewer={salesViewer} currentPath="/app/deals/00000000-0000-4000-8000-000000000101/book" search={search} walkthrough={config(frozenGuard())}>
          <h1>Synthetic Book now placeholder</h1>
          <p>The frozen Book now form is not rendered here; this page only checks that no tour starts on its address.</p>
        </StaffShell>
      );
    default:
      return null;
  }
}
