import { supplierPaymentsCsvResponse } from '@/modules/payment-approval/server/export';

/**
 * "Download for Excel" (contract 7.3): the approved supplier payments whose
 * bank details are checked, as a CSV that opens in Excel. Accounts only (the
 * database decides and writes the audit row); every refusal is a 404.
 * GET handlers are dynamic by default; never cached.
 */
export async function GET(): Promise<Response> {
  return supplierPaymentsCsvResponse();
}
