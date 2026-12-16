import { paymentMadeProofDownloadResponse } from '@/modules/payments-made/server/evidence';

/**
 * Proof of a payment made (declutter DC3): authorize under the staff session
 * (the task's department, the branch Manager, Accounts, Super Admin), then
 * 302 to a 60-second signed Storage URL. 404 for every refusal. The Flight
 * and Visa cards link here too: the database decides who reads the file.
 * Dynamic, never cached.
 */

export async function GET(_request: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return paymentMadeProofDownloadResponse(id);
}
