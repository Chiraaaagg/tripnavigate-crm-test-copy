import type { Metadata } from 'next';
import Link from 'next/link';
import { connection } from 'next/server';
import { AuthCard } from '@/components/AuthCard';

export const metadata: Metadata = { title: 'Session ended' };

export default async function SessionExpiredPage() {
  // Rendered per request so the CSP nonce is applied.
  await connection();
  return (
    <AuthCard title="Session ended">
      <div className="message info" role="status">
        Your session ended. Sign in again.
      </div>
      <p>Sessions end for security when:</p>
      <ul>
        <li>you were inactive, or the session reached its time limit;</li>
        <li>you, on any device, chose “Sign out of all devices”;</li>
        <li>your Super Admin started an authenticator reset for your account;</li>
        <li>your account was deactivated.</li>
      </ul>
      <p>
        Unsaved changes were not kept, so sign in again to continue.
      </p>
      <Link className="button" href="/sign-in">
        Sign in again
      </Link>
    </AuthCard>
  );
}
