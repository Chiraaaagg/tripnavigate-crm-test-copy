import { Check } from 'lucide-react';
import Link from 'next/link';
import type { ListFiltersVM } from '@/modules/deals/workspace-contract';
import { cn, focusRing } from './cn';

/*
 * Single-select filter chips with a pill look (owner pick C13, 28 November
 * 2026): 21st.dev "Chip Filter" by amankaushik481, id 44978,
 * https://21st.dev/@amankaushik481/components/chip-filter. Licence: not shown
 * in the catalogue. Adapted, not copied: the source is a client radiogroup of
 * buttons holding the choice in local state. Here
 *  - each chip is a server-rendered link to the same list with that server
 *    filter (the FilterChips pattern), so it works without script, keeps the
 *    Back button and gives every filter a real address;
 *  - the current chip carries aria-current="page" instead of role="radio" /
 *    aria-checked (links in a labelled nav, read as "current page"), plus a
 *    check icon, a filled tint and an accent ring, so it never relies on
 *    colour alone;
 *  - CRM colour tokens (brand-strong, brand-tint, brand-line, line-strong),
 *    the design-system focus ring drawn outside the accent ring, 44 px touch
 *    height on phones, wrapping rows at narrow widths;
 *  - no counts (owner choice for this row) and no animation library; the
 *    colour change stops under reduced motion.
 * `srSuffix` adds screen-reader-only words after a chip's label.
 */
export function ChipFilter<F extends string>({
  filters,
  label,
  srSuffix,
  className,
  tour,
}: {
  filters: ListFiltersVM<F>;
  label: string;
  srSuffix?: Partial<Record<F, string>>;
  className?: string;
  /** Staff walkthrough: the `data-tour` name of this part (views/walkthrough/targets.ts). */
  tour?: string;
}) {
  return (
    <nav aria-label={label} className={cn('font-sans', className)} data-slot="chip-filter" data-tour={tour}>
      <ul className="m-0 flex list-none flex-wrap gap-2 p-0">
        {filters.chips.map((chip) => (
          <li key={chip.filter} className="m-0">
            <Link
              href={chip.href}
              aria-current={chip.current ? 'page' : undefined}
              data-filter={chip.filter}
              className={cn(
                'inline-flex min-h-9 items-center gap-1.5 rounded-full border px-3.5 py-1 text-sm font-medium no-underline max-sm:min-h-11',
                'transition-[color,background-color,border-color] duration-(--ui-duration-quick) motion-reduce:transition-none',
                chip.current
                  ? 'border-brand-strong bg-brand-tint text-brand-deep ring-2 ring-brand-line hover:bg-brand-tint-2 hover:text-brand-deep'
                  : 'border-line-strong bg-card text-ink hover:border-brand-line hover:bg-wash hover:text-ink',
                focusRing,
                'focus-visible:outline-offset-4',
              )}
            >
              {chip.current ? <Check aria-hidden="true" className="size-3.5 shrink-0 text-brand-strong" /> : null}
              <span>
                {chip.label}
                {srSuffix?.[chip.filter] ? <span className="sr-only">{srSuffix[chip.filter]}</span> : null}
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}
