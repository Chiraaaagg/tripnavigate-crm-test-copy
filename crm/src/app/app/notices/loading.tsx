import { Skeleton } from '@/components/ui/skeleton';

/**
 * Loading state of the Notices page (issues batch 5): the title, the two
 * tabs and a card of notice rows. Announced once, politely; the shapes are
 * hidden from screen readers and the pulse stops when the person prefers
 * reduced motion.
 */
export default function Loading() {
  return (
    <div className="flex flex-col gap-4 font-sans">
      <h1 className="sr-only">Notices</h1>
      <p role="status" aria-live="polite" className="m-0 text-sm font-medium text-quiet">
        Loading notices
      </p>
      <div aria-busy="true" className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <Skeleton className="h-7 w-40 max-w-full" />
          <Skeleton className="h-4 w-full max-w-xl" />
        </div>
        <div className="flex gap-2">
          <Skeleton className="h-8 w-24 rounded-control" />
          <Skeleton className="h-8 w-16 rounded-control" />
        </div>
        <div className="flex flex-col rounded-card border border-line bg-card">
          {[0, 1, 2].map((row) => (
            <div key={row} className="flex flex-col gap-2 border-b border-line px-4 py-3 last:border-b-0">
              <Skeleton className="h-4 w-72 max-w-full" />
              <Skeleton className="h-3.5 w-48 max-w-full" />
              <div className="flex gap-2">
                <Skeleton className="h-8 w-16 rounded-control" />
                <Skeleton className="h-8 w-24 rounded-control" />
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
