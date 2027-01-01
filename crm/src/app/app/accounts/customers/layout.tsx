import type { ReactNode } from 'react';
import { assertAreaOpen } from '@/lib/hidden-gate';

/**
 * Hidden area gate (declutter, build contract section 2): while the area is
 * closed every address below answers "not found". Each page and route
 * handler below also calls assertAreaOpen itself, because a layout check
 * does not stop a page from rendering.
 */
export default function AccountsCustomersGate({ children }: { children: ReactNode }) {
  assertAreaOpen('accounts_customers');
  return children;
}
