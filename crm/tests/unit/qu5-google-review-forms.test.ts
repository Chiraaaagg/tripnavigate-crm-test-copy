import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GOOGLE_REVIEW_REFUSAL_TEXT, GOOGLE_REVIEW_TEXT as T, type GoogleReviewDTO, googleReviewRefusalText } from '@/modules/deal-reviews/contracts';
import { mapGoogleReviewError } from '@/modules/deal-reviews/commands';
import { safeReviewUrl, toGoogleReviewDTO } from '@/modules/deal-reviews/dto';
import { parseGoogleReviewMarkForm, parseGoogleReviewUndoForm, parseReviewUrl, receivedOnOk, todayInIndia } from '@/modules/deal-reviews/forms';
import { GoogleReviewLine } from '@/views/deal-workspace/google-review';

/**
 * Issues batch 5, item 22 (contract 4.7 and 5.6): the Google review form
 * parsers (dates in India time, link rules), the DTO's link filter, the
 * refusal-to-words map and the three row states. The database checks the same
 * rules again: tests/db/qu5-google-review.test.ts.
 */

const src = resolve(dirname(fileURLToPath(import.meta.url)), '../../src');
const read = (path: string) => readFileSync(resolve(src, path), 'utf8');

const DEAL = 'd0000000-0000-4000-8000-000000000022';
const REQ = 'a0000000-0000-4000-8000-000000000001';
const form = (fields: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
};

// 16 Dec 2026, 20:00 UTC = 17 Dec 2026, 01:30 in India: India's date is already the 17th.
const LATE_UTC = new Date('2026-12-16T20:00:00Z');

describe('dates in India time', () => {
  it('today is the India date, not the UTC date', () => {
    expect(todayInIndia(LATE_UTC)).toBe('2026-12-17');
    expect(todayInIndia(new Date('2026-12-16T18:29:59Z'))).toBe('2026-12-16');
    expect(todayInIndia(new Date('2026-12-16T18:30:00Z'))).toBe('2026-12-17');
  });

  it('accepts 2020-01-01 to today in India; refuses before, after and impossible dates', () => {
    expect(receivedOnOk('2020-01-01', LATE_UTC)).toBe(true);
    expect(receivedOnOk('2026-12-17', LATE_UTC)).toBe(true);
    expect(receivedOnOk('2026-12-18', LATE_UTC)).toBe(false);
    expect(receivedOnOk('2019-12-31', LATE_UTC)).toBe(false);
    for (const bad of ['', '2026-02-30', '2026-13-01', '17-12-2026', '2026-12-1', 'today']) expect(receivedOnOk(bad, LATE_UTC), bad).toBe(false);
  });
});

describe('link rules', () => {
  it('empty or spaces mean no link', () => {
    expect(parseReviewUrl(undefined)).toEqual({ ok: true, value: null });
    expect(parseReviewUrl('   ')).toEqual({ ok: true, value: null });
  });

  it('keeps a trimmed https link', () => {
    expect(parseReviewUrl('  https://example.com/review/1  ')).toEqual({ ok: true, value: 'https://example.com/review/1' });
  });

  it('refuses http, other schemes, a space inside, and more than 500 characters', () => {
    const long = `https://example.com/${'a'.repeat(481)}`;
    expect(long.length).toBe(501);
    for (const bad of ['http://example.com/r', 'javascript:alert(1)', 'HTTPS://example.com/r', 'https://exa mple.com/r', 'https://', 'example.com/r', long]) {
      expect(parseReviewUrl(bad).ok, bad.slice(0, 40)).toBe(false);
    }
    expect(parseReviewUrl(long.slice(0, 500)).ok).toBe(true);
  });
});

describe('parseGoogleReviewMarkForm', () => {
  const good = { dealId: DEAL, expectedRowVersion: '0', receivedOn: '2026-12-16', reviewUrl: '', requestId: REQ };

  it('reads a valid form', () => {
    expect(parseGoogleReviewMarkForm(form(good), LATE_UTC)).toEqual({ ok: true, dealId: DEAL, expectedRowVersion: 0, receivedOn: '2026-12-16', reviewUrl: null, requestId: REQ });
  });

  it('names the date and the link fields when they are wrong', () => {
    expect(parseGoogleReviewMarkForm(form({ ...good, receivedOn: '2026-12-18' }), LATE_UTC)).toEqual({ ok: false, fields: ['receivedOn'] });
    expect(parseGoogleReviewMarkForm(form({ ...good, reviewUrl: 'http://example.com' }), LATE_UTC)).toEqual({ ok: false, fields: ['reviewUrl'] });
    expect(parseGoogleReviewMarkForm(form({ ...good, receivedOn: '', reviewUrl: 'ftp://x' }), LATE_UTC)).toEqual({ ok: false, fields: ['receivedOn', 'reviewUrl'] });
  });

  it('refuses a missing or bad deal id, version or request id with no field named', () => {
    for (const over of [{ dealId: 'x' }, { expectedRowVersion: '' }, { expectedRowVersion: '-1' }, { expectedRowVersion: '1.5' }, { requestId: '' }]) {
      expect(parseGoogleReviewMarkForm(form({ ...good, ...over }), LATE_UTC), JSON.stringify(over)).toEqual({ ok: false, fields: [] });
    }
  });
});

describe('parseGoogleReviewUndoForm', () => {
  it('reads the deal, version and request id', () => {
    expect(parseGoogleReviewUndoForm(form({ dealId: DEAL, expectedRowVersion: '2', requestId: REQ }))).toEqual({ ok: true, dealId: DEAL, expectedRowVersion: 2, requestId: REQ });
    expect(parseGoogleReviewUndoForm(form({ dealId: DEAL, expectedRowVersion: '2' })).ok).toBe(false);
  });
});

describe('DTO', () => {
  const row = {
    dealId: DEAL,
    status: 'received' as const,
    receivedOn: '2026-12-12',
    reviewUrl: 'https://example.com/r/1',
    markedByName: 'Synthetic Sales A',
    markedAt: '2026-12-12T09:30:00Z',
    canMark: true,
    rowVersion: 1,
  };

  it('keeps an https link', () => {
    expect(toGoogleReviewDTO(row).reviewUrl).toBe('https://example.com/r/1');
  });

  it('drops a link that is not https to null', () => {
    for (const url of ['http://example.com/r', 'javascript:alert(1)', 'data:text/html,hi', 'https://exa mple.com', ' https://example.com']) {
      expect(toGoogleReviewDTO({ ...row, reviewUrl: url }).reviewUrl, url).toBeNull();
      expect(safeReviewUrl(url), url).toBeNull();
    }
  });

  it('a not-received row carries no date, link or marker (history columns stay in the database)', () => {
    const dto = toGoogleReviewDTO({ ...row, status: 'not_received' });
    expect(dto).toMatchObject({ status: 'not_received', receivedOn: null, reviewUrl: null, markedByName: null, markedAt: null, rowVersion: 1 });
  });
});

describe('refusal words', () => {
  it('map every code and hint to the contract words', () => {
    expect(googleReviewRefusalText('not_authorized')).toBe("Only the Sales owner or the Manager can mark the Google review.");
    expect(googleReviewRefusalText('wrong_state', 'booking_not_confirmed')).toBe('This Deal has no confirmed booking yet.');
    expect(googleReviewRefusalText('wrong_state', 'already_received')).toBe('Someone already marked this review as received. Reload the page.');
    expect(googleReviewRefusalText('wrong_state', 'not_received')).toBe('This review is not marked as received. Reload the page.');
    expect(googleReviewRefusalText('not_found')).toBe('This review is not marked as received. Reload the page.');
    expect(googleReviewRefusalText('version_changed')).toBe('Someone changed this just now. Reload the page and try again.');
    expect(googleReviewRefusalText('invalid_input')).toBe('Check the highlighted field and try again.');
    expect(googleReviewRefusalText('failed')).toBe('Save not confirmed. Reload the page to check before you try again.');
    expect(googleReviewRefusalText('wrong_state', 'something_else')).toBe('Not saved. Try again.');
  });

  it('map database errors by SQLSTATE', () => {
    expect(mapGoogleReviewError({ code: '42501', message: 'not_authorized' })).toBe('not_authorized');
    expect(mapGoogleReviewError({ code: '22023', message: 'invalid_input', hint: 'reviewUrl' })).toBe('invalid_input');
    expect(mapGoogleReviewError({ code: 'PT409', message: 'version_changed' })).toBe('version_changed');
    expect(mapGoogleReviewError({ code: '40001', message: 'version_changed' })).toBe('version_changed');
    expect(mapGoogleReviewError({ code: '55000', message: 'wrong_state', hint: 'already_received' })).toBe('wrong_state');
    expect(mapGoogleReviewError({ code: 'P0002', message: 'not_found' })).toBe('not_found');
    expect(mapGoogleReviewError({ code: 'PGRST301', message: 'jwt' })).toBe('session');
    expect(mapGoogleReviewError({ code: 'XX000', message: 'boom' })).toBe('failed');
  });

  it('no em dash in any string', () => {
    for (const v of [...Object.values(T), ...Object.values(GOOGLE_REVIEW_REFUSAL_TEXT)]) if (typeof v === 'string') expect(v).not.toContain('—');
  });
});

describe('row states (server render)', () => {
  const base: GoogleReviewDTO = { dealId: DEAL, status: 'not_received', receivedOn: null, reviewUrl: null, markedByName: null, markedAt: null, canMark: true, rowVersion: 0 };
  const noop = async () => ({ ok: true as const, message: '' });
  const html = (review: GoogleReviewDTO) => renderToStaticMarkup(createElement(GoogleReviewLine, { review, markAction: noop, undoAction: noop }));

  it('not received, may mark: the words and "Mark as received"', () => {
    const out = html(base);
    expect(out).toContain(T.notReceived);
    expect(out).toContain(T.mark);
    expect(out).not.toContain(T.undo);
  });

  it('not received, may not mark: the words only', () => {
    const out = html({ ...base, canMark: false });
    expect(out).toContain(T.notReceived);
    expect(out).not.toContain('<button');
  });

  it('received: date, marker, the link in a new tab with noopener, and "Undo" for those who may mark', () => {
    const out = html({ ...base, status: 'received', receivedOn: '2026-12-12', reviewUrl: 'https://example.com/r/1', markedByName: 'Synthetic Sales A', rowVersion: 1 });
    expect(out).toContain('Received on 12 Dec 2026');
    expect(out).toContain('Marked by Synthetic Sales A');
    expect(out).toMatch(/<a href="https:\/\/example.com\/r\/1" target="_blank" rel="noopener noreferrer"/);
    expect(out).toContain('(opens in a new tab)');
    expect(out).toContain('>Undo<');
    // The link is an attribute, never shown as text.
    expect(out.replace(/href="[^"]*"/g, '')).not.toContain('example.com');
  });

  it('received with no link and no right to mark: no link and no button', () => {
    const out = html({ ...base, status: 'received', receivedOn: '2026-12-12', markedByName: 'Synthetic Sales A', canMark: false, rowVersion: 1 });
    expect(out).not.toContain('<a ');
    expect(out).not.toContain('<button');
  });

  it('the view never renders HTML from data', () => {
    expect(read('views/deal-workspace/google-review.tsx')).not.toContain('dangerouslySetInnerHTML');
  });

  it('the Overview shows the row after Team and before Bitrix, only when the route passed it', () => {
    const overview = read('views/deal-workspace/overview.tsx');
    const team = overview.indexOf('label="Team"');
    const review = overview.indexOf('label="Google review"');
    const bitrix = overview.indexOf('label="Bitrix"');
    expect(team).toBeGreaterThan(-1);
    expect(review).toBeGreaterThan(team);
    expect(bitrix).toBeGreaterThan(review);
    expect(overview).toContain('{overview.googleReview ? (');
  });

  it('the Deal route reads it for Overview only and never for a desk-only viewer', () => {
    const route = read('app/app/deals/[id]/page.tsx');
    expect(route).toContain('const readGoogleReview = () => (deskOnly ? Promise.resolve(null) : loadDealGoogleReview(staff, id).catch(() => null));');
    expect(route).toContain("opened === 'overview' ? (early.googleReview ?? readGoogleReview()) : Promise.resolve(null)");
  });
});
