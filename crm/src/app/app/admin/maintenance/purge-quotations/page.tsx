import type { Metadata } from 'next';
import { asRpcClient } from '@/modules/fulfilment/commands';
import { requireStaff } from '@/modules/identity/server/session';
import { PurgeError, previewPurge } from '@/modules/maintenance/server/purge';
import { purgeQuotationsAction } from '@/modules/maintenance/server/purge-actions';
import { PurgeQuotationsNoAccessView, PurgeQuotationsView, type PurgePreview } from '@/views/maintenance/purge-quotations';

export const metadata: Metadata = { title: 'Delete old quotations' };

/**
 * Declutter release step 9 (build contract section 6.1): the owner's Super
 * Admin deletes every quotation, itinerary and referral draft. In no menu and
 * no Settings area; the address is given in the release steps. A Super Admin
 * sees the dry run of public.admin_purge_quotations (counts, the bookings whose
 * quotation link is cleared, the stored files), then types the words and
 * presses "Delete permanently" (purgeQuotationsAction). Everyone else sees the
 * no-access note; the command refuses them as well.
 */
export default async function PurgeQuotationsPage() {
  const staff = await requireStaff();
  if (!staff.memberships.some((m) => m.roleCode === 'super_admin')) return <PurgeQuotationsNoAccessView />;
  let preview: PurgePreview;
  try {
    preview = { kind: 'ready', reply: await previewPurge(asRpcClient(staff.supabase)) };
  } catch (error) {
    const refusal = error instanceof PurgeError ? error.refusal : 'failed';
    if (refusal === 'not_authorized') return <PurgeQuotationsNoAccessView secondStep />;
    preview = refusal === 'not_installed' ? { kind: 'not_installed' } : { kind: 'error' };
  }
  return <PurgeQuotationsView preview={preview} action={purgeQuotationsAction} />;
}
