import { Skeleton } from '@/components/ui/skeleton';

/**
 * Loading state of Manager · Approvals (declutter DC5): shaped like the page
 * that streams in — the title, the "Waiting for you" heading, and two group
 * tables (Request · Deal · Amount · Decision) with the row buttons on the
 * right. Announced once, politely; the shapes are hidden from screen readers
 * and the pulse stops when the person prefers reduced motion.
 */
export default function Loading() {
  return (
    <div className="flex flex-col gap-4 font-sans">
      <h1 className="sr-only">Approvals</h1>
      <p role="status" aria-live="polite" className="m-0 text-sm font-medium text-quiet">
        Loading approvals…
      </p>
      <div aria-busy="true" className="flex flex-col gap-5">
        <div className="flex flex-col gap-2">
          <Skeleton className="h-3.5 w-28" />
          <Skeleton className="h-7 w-48 max-w-full" />
          <Skeleton className="h-4 w-full max-w-xl" />
        </div>
        <Skeleton className="h-6 w-44" />
        {[0, 1].map((group) => (
          <div key={group} className="flex flex-col rounded-card border border-line bg-card">
            <div className="border-b border-line px-4.5 py-3.5">
              <Skeleton className="h-5 w-56 max-w-full" />
            </div>
            {[0, 1].map((row) => (
              <div key={row} className="flex flex-wrap items-start justify-between gap-4 border-b border-line px-4.5 py-4 last:border-b-0">
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                  <Skeleton className="h-4 w-64 max-w-full" />
                  <Skeleton className="h-3.5 w-40" />
                </div>
                <Skeleton className="h-4 w-24 max-sm:hidden" />
                <Skeleton className="h-5 w-20" />
                <div className="flex gap-2">
                  <Skeleton className="h-8 w-24 rounded-control" />
                  <Skeleton className="h-8 w-32 rounded-control" />
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
