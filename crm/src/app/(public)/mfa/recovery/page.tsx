import type { Metadata } from 'next';
import Link from 'next/link';
import { connection } from 'next/server';
import { AuthCard } from '@/components/AuthCard';

export const metadata: Metadata = { title: 'Authenticator reset' };

/** Recovery is deliberately administrator-assisted; there is no self-service bypass. */
export default async function MfaRecoveryPage() {
  // Rendered per request so the CSP nonce is applied.
  await connection();
  return (
    <AuthCard title="Lost your authenticator?">
      <p>
        You cannot sign in without your authenticator. There is no email or SMS option.
      </p>
      <h2>What to do</h2>
      <ol className="steps">
        <li>If you have a second authenticator, sign in and choose it.</li>
        <li>
          Otherwise, ask your Super Admin in person or by phone. They check who you are in a way they already know.
        </li>
        <li>
          A Super Admin starts the authenticator reset, never for their own account. Your account is then blocked on all
          devices.
        </li>
        <li>Sign in with your password and set up a new authenticator.</li>
        <li>
          Your screen then shows a 6-character code. Read it to your Super Admin to get access back.
        </li>
      </ol>
      <div className="message info" role="note">
        If your phone is lost or stolen, tell your Super Admin now.
      </div>
      <Link href="/sign-in">Back to sign in</Link>
    </AuthCard>
  );
}
