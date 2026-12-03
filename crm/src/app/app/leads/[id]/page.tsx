import type { Metadata } from 'next';
import { requireStaff } from '@/modules/identity/server/session';
import { loadBitrixNameLookup } from '@/modules/deals/server/queries';
import { buildLeadWorkspace } from '@/modules/leads/record';
import { loadLead } from '@/modules/leads/server/queries';
import { LeadNotFoundView, LeadsNoPermissionView, LeadWorkspaceView } from '@/views/lead-views';

export const metadata: Metadata = { title: 'Lead' };

/**
 * Lead page (declutter, 3 December 2026): the Lead and the Bitrix names only.
 * No quotation read: the Quotations tab and "New quotation" are retired.
 */
export default async function LeadPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const query = (await searchParams) ?? {};
  const staff = await requireStaff();
  // Bitrix names (B1-1, switch Off by default): a failure shows the fallback wording, never blocks.
  const namesRead = loadBitrixNameLookup(staff).catch(() => ({ state: 'list_unreadable' as const }));
  const lead = await loadLead(staff, id);
  if (lead === 'no_permission') return <LeadsNoPermissionView />;
  // Same response for "does not exist" and "not visible to you" so ids cannot be probed.
  if (!lead) return <LeadNotFoundView />;
  const names = await namesRead;
  const workspace = buildLeadWorkspace({ lead, tab: query.tab, names });
  return <LeadWorkspaceView workspace={workspace} />;
}
