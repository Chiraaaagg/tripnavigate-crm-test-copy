import { CalendarCheck } from 'lucide-react';
import type { DealPretourRow } from '@/modules/procurement/contracts';
import { pretourDealLineText } from '@/views/purchase/pretour-vm';

/*
 * Deal page, Services tab (issues batch 2, PU2, item 21; contract section
 * 5.5): one read-only line under a hotel or transfer service whose Purchase
 * task carries a pre-tour check. Only the Deal's Sales person and its branch
 * Manager receive rows (public.deal_pretour_checks); nobody else sees it. No
 * button, no money, no supplier name.
 */

export function DealPretourLine({ row }: { row: DealPretourRow }) {
  return (
    <p className="m-0 flex items-start gap-1.5 text-sm wrap-anywhere text-copy" data-pretour={row.state}>
      <CalendarCheck aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-quiet" />
      <span>{pretourDealLineText(row)}</span>
    </p>
  );
}
