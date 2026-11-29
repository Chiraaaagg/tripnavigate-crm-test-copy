import type { ReactNode } from 'react';
import { PhoneSearchFlagProvider } from '@/components/ui/phone-search-flag';
import { StaffShell, type ShellViewer } from '@/views/StaffShell';
import { DealsListScreen } from '@/views/deals-list-view';
import { LeadsListScreen, type LeadListRowVM } from '@/views/lead-views';
import { previewDealsProps, previewLeadsProps } from './batch1-fixtures';
import { PREVIEW_SEARCH_LEADS } from './batch5-search-fixtures';
import { PREVIEW_DEAL_PAGE } from './batch5-search-states';
import { previewSearchDealsPhone, previewSearchLeadsPhone } from './phone-search-preview-actions';

/*
 * Phone search preview states (phone-search-contract.md section 8): the
 * Leads and Deals search boxes with the phone_search switch On, over the
 * Batch 5 synthetic pool. Synthetic props only; never in production.
 *
 *   ps-leads-search   Leads list, switch On
 *   ps-deals-search   Deals list, switch On
 *
 * The staff frame gallery (ui-gallery/menu, `phone=on`) shows the find box
 * with the switch On. Numbers and answers: phone-search-preview-actions.ts.
 */

const NOW = '2026-11-28T06:00:00Z';

const sales: ShellViewer = {
  displayName: 'Synthetic Sales Delhi A',
  primaryRole: 'Sales',
  primaryBranch: 'Delhi',
  canAdministerStaff: false,
  canManageGrants: false,
  canSeeLeads: true,
};

const LEAD_PAGE: LeadListRowVM[] = PREVIEW_SEARCH_LEADS.slice(0, 8);

export function renderPhoneSearchState(state: string): ReactNode | null {
  switch (state) {
    case 'ps-leads-search':
      return (
        <PhoneSearchFlagProvider enabled>
          <StaffShell viewer={sales} currentPath="/app/leads">
            <LeadsListScreen {...previewLeadsProps({ rows: LEAD_PAGE, total: 44, pageSize: 8 })} now={NOW} search={previewSearchLeadsPhone} />
          </StaffShell>
        </PhoneSearchFlagProvider>
      );
    case 'ps-deals-search':
      return (
        <PhoneSearchFlagProvider enabled>
          <StaffShell viewer={sales} currentPath="/app/deals">
            <DealsListScreen {...previewDealsProps({ items: PREVIEW_DEAL_PAGE, total: 44, pageSize: 8 })} now={NOW} search={previewSearchDealsPhone} />
          </StaffShell>
        </PhoneSearchFlagProvider>
      );
    default:
      return null;
  }
}
