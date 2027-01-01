'use client';

import { useRouter } from 'next/navigation';
import { type Ref, useActionState, useEffect, useRef } from 'react';
import { useFormStatus } from 'react-dom';
import { Button } from '@/components/ui/button';
import { guard, type DecisionAction, type UiResult } from '../accounts/supplier-forms';

/*
 * "Take" from a queue row (declutter DC3, prototype 40-purchase.js rowNext,
 * 3 Dec 2026). The row's own button takes the task (the same server action
 * as the task header's "Take this task"; the database decides) and opens the
 * task's Work tab. A refusal, for example a colleague took it first, shows in
 * the row itself. Kept apart from task-frame.tsx so list parts never join
 * the frozen forms' imports. The action arrives as a prop (the route passes
 * the real one, the preview gallery a stub).
 *
 * openTask=1 asks the server to answer a successful take with the Work tab
 * itself (a redirect inside the action). That saves drawing the queue again
 * just before leaving it, and the button stays busy until the tab is there.
 * An action that does not redirect (the gallery stub) answers as before, and
 * the button opens workHref. A refused take can be pressed again: the database
 * decides each time, so it is refused again while a colleague holds the task.
 */

export const QUEUE_TAKE_TEXT = {
  label: 'Take',
  pending: 'Taking…',
} as const;

function TakeSubmit({ context, ref }: { context: string; ref: Ref<HTMLButtonElement> }) {
  const { pending } = useFormStatus();
  return (
    <Button ref={ref} type="submit" variant="primary" size="sm" loading={pending} className="min-h-9 max-sm:w-full">
      {pending ? QUEUE_TAKE_TEXT.pending : QUEUE_TAKE_TEXT.label}
      <span className="sr-only"> {context}</span>
    </Button>
  );
}

export function QueueTakeButton({
  taskId,
  context,
  action,
  workHref,
  fieldName = 'taskId',
}: {
  taskId: string;
  /** Names the row for screen readers ("Take Hotel Taj Palace"). */
  context: string;
  action: DecisionAction;
  /** Where a successful take goes (the task's Work tab). */
  workHref: string;
  fieldName?: string;
}) {
  const router = useRouter();
  const [state, run] = useActionState(async (prev: UiResult | null, fd: FormData): Promise<UiResult> => {
    const result = await guard(action)(prev, fd);
    if (result.ok) router.push(workHref);
    return result;
  }, null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    // The busy button is disabled, so the browser drops its focus. After a refusal, give it back (unless the person moved on).
    if (state && !state.ok && (!document.activeElement || document.activeElement === document.body)) button.current?.focus();
  }, [state]);
  return (
    <form action={run} noValidate aria-label={`Take ${context}`} className="flex flex-col items-start gap-1.5 max-sm:w-full max-sm:items-end">
      <input type="hidden" name={fieldName} value={taskId} />
      <input type="hidden" name="openTask" value="1" />
      <TakeSubmit context={context} ref={button} />
      {state && !state.ok ? (
        <p role="alert" className="m-0 max-w-64 text-sm text-status-danger">
          {state.message}
        </p>
      ) : state?.ok ? (
        <p role="status" className="m-0 max-w-64 text-sm text-copy">
          {state.message}
        </p>
      ) : (
        <span role="status" aria-live="polite" className="sr-only" />
      )}
    </form>
  );
}
