import { useSyncExternalStore } from 'react';

/**
 * The signed-in person this tab's app shell was rendered for, set by the one
 * notices connection of the tab. The Deals live link reads it, so its token is
 * checked against the same person, and it starts again when the shell changes
 * to somebody else. A store, not a context (see provider.tsx).
 */
let person: string | null = null;
const listeners = new Set<() => void>();

export function setTabPerson(userId: string | null): void {
  person = userId;
  for (const l of listeners) l();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTabPerson(): string | null {
  return useSyncExternalStore(
    subscribe,
    () => person,
    () => null,
  );
}
