import { CircleCheck } from 'lucide-react';
import { StatusBadge } from '@/components/ui/badge';
import { dateText } from '../b11/book-fields';

/*
 * "Completed" beside the Deal status (issues batch 6, contract sections 7.3
 * and 10.6; owner Q11 a, 16 December 2026): every active service of the Deal
 * has a task and every such task is done. Read from public.deal_completion,
 * which carries no money, so every reader of the Deal may see it. Nothing is
 * written to Bitrix and there is no button: the chip only reports.
 *
 * Icon plus the word, never colour alone; the date is in the accessible name
 * and the tooltip-free text so keyboard and screen-reader users get it too.
 */

/** public.deal_completion(p_deal_id) as the app reads it. */
export interface DealCompletionView {
  completed: boolean;
  completedAt: string | null;
  openServices: number;
}

/** "Completed on 21 Dec 2026" or "Completed". */
export function completedText(c: Pick<DealCompletionView, 'completedAt'>): string {
  const on = dateText(c.completedAt);
  return on ? `Completed on ${on}` : 'Completed';
}

/** Null until the Deal is completed (a reopened Deal shows nothing). */
export function CompletedChip({ completion, showDate = false }: { completion: DealCompletionView | null | undefined; showDate?: boolean }) {
  if (!completion?.completed) return null;
  const full = completedText(completion);
  return (
    <span data-slot="deal-completed" className="inline-flex">
      <StatusBadge tone="success" icon={CircleCheck}>
        {showDate ? full : 'Completed'}
        <span className="sr-only">{showDate ? '' : ` (${full.replace(/^Completed/, '').trim() || 'date not known'})`}. Every task of this Deal is done.</span>
      </StatusBadge>
    </span>
  );
}
