import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendCustomerEmail } from '@/lib/email/customer-email';
import { sendWhatsAppTemplate } from '@/lib/whatsapp/interakt';
import { type DispatchDeps, dispatchCustomerMessages } from '@/modules/customer-messages/server/dispatch';

/**
 * Phase 0, track 2 (audit finding S-07): a WhatsApp message is never sent twice by itself after a
 * provider error. A gateway can answer 5xx after Interakt took the message, and Interakt has no key that
 * stops a double, so a 5xx is "unknown": the database never queues that again (tests/db/p0-messages.test.ts
 * runs the whole path). Synthetic values; no test reaches the network.
 */

const ID = '7a1b2c3d-0000-4000-8000-00000000c0de';
const DEAL = 'd0000000-0000-4000-8000-000000000001';
/** Made up for each run, as in acc3-d-push-notices.test.ts. */
const MOBILE = `60000${String(Math.floor(Math.random() * 100000)).padStart(5, '0')}`;
const WA = { messageId: ID, phoneNumber: MOBILE, templateName: 'tn_e_ticket_en_v1', languageCode: 'en' as const, bodyValues: ['A', 'B'] };

/** Answers with each status in turn (the last one repeats). */
function answers(...statuses: number[]) {
  let n = 0;
  return vi.fn(async () => {
    const status = statuses[Math.min(n, statuses.length - 1)]!;
    n += 1;
    return { ok: status >= 200 && status < 300, status, json: async () => (status < 300 ? { result: true, id: 'wa-synthetic-1' } : {}) };
  });
}

beforeEach(() => {
  vi.stubGlobal('fetch', () => { throw new Error('no test may reach the network'); });
});

describe('Interakt answers', () => {
  it.each([500, 501, 502, 503, 504, 520, 524, 599])('%i may come after the message was taken: unknown_outcome', async (status) => {
    expect(await sendWhatsAppTemplate(WA, { apiKey: 'k', fetchImpl: answers(status) })).toEqual({ ok: false, reason: 'unknown_outcome' });
  });

  it('429 was not taken: provider_error, tried again later', async () => {
    expect(await sendWhatsAppTemplate(WA, { apiKey: 'k', fetchImpl: answers(429) })).toEqual({ ok: false, reason: 'provider_error' });
  });

  it.each([400, 401, 403, 404, 422])('%i is refused for good: rejected', async (status) => {
    expect(await sendWhatsAppTemplate(WA, { apiKey: 'k', fetchImpl: answers(status) })).toEqual({ ok: false, reason: 'rejected' });
  });

  it('the adapter itself never tries twice: 504 then 200 is one request', async () => {
    const fetchImpl = answers(504, 200);
    expect(await sendWhatsAppTemplate(WA, { apiKey: 'k', fetchImpl })).toEqual({ ok: false, reason: 'unknown_outcome' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe('what the sender records', () => {
  async function record(status: number) {
    const completed: unknown[][] = [];
    const fetchImpl = answers(status, 200);
    const deps: DispatchDeps = {
      worker: 'unit-worker',
      claim: async () => [{
        id: ID, channel: 'whatsapp', type: 'e_ticket', language: 'en', templateCode: 'tn_e_ticket_en_v1', dealId: DEAL, to: MOBILE, replyTo: null,
        params: { customerName: 'Synthetic Customer', dealReference: 'SYN-DEL-001' },
        attachment: { source: 'department_evidence', id: ID, bucket: 'department-evidence', objectPath: 'e/t/x', fileName: 'ticket.pdf', mime: 'application/pdf' },
      }],
      complete: async (id, _worker, ok, providerId, code) => { completed.push([id, ok, providerId, code]); },
      release: async () => undefined,
      sleep: async () => undefined,
      sendEmail: async () => { throw new Error('not an e-mail'); },
      sendWhatsApp: (message) => sendWhatsAppTemplate(message, { apiKey: 'k', fetchImpl }),
      readFile: async () => null,
      signedUrl: async () => 'https://storage.example.test/sign',
    };
    const counts = await dispatchCustomerMessages(deps);
    return { counts, completed, requests: fetchImpl.mock.calls.length };
  }

  it.each([[504, 'unknown_outcome'], [429, 'provider_error'], [400, 'rejected']] as const)('%i: one request, recorded as %s', async (status, code) => {
    expect(await record(status)).toEqual({
      counts: { claimed: 1, sent: 0, failed: 1, leftOver: 0 }, completed: [[ID, false, null, code]], requests: 1,
    });
  });
});

describe('e-mail keeps its own rule', () => {
  it('a 5xx stays provider_error: the message id is the Idempotency-Key, so a retry cannot double it', async () => {
    const email = { messageId: ID, to: 'c@example.test', replyTo: null, subject: 's', html: '<p>h</p>', text: 't' };
    for (const status of [500, 502, 504, 429]) {
      expect(await sendCustomerEmail(email, { apiKey: 'k', fetchImpl: answers(status) })).toEqual({ ok: false, reason: 'provider_error' });
    }
  });
});
