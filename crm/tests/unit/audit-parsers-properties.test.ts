import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { csvCell, escapeFormula } from '@/modules/accounts-desk/csv';
import { DAYBOOK_MAX_VOUCHERS, TallyDayBookError, decodeDayBook, parseDayBook } from '@/modules/accounts-desk/tally-daybook';
import { buildTallyXml } from '@/modules/accounts-desk/tally-xml';
import { BILL_SERVICE_CODES, formatNumber, numberKind, numberServiceCode } from '@/modules/customer-documents/content';
import { CustomerListError, parseCustomerList, readCustomerListText, requestItemsFromStored, requestItemsText, searchCustomerList } from '@/modules/fulfilment/booking-form-model';
import { toDealSnapshot, toLeadIdText, toUnixSeconds } from '@/modules/integration/bitrix/deal';
import { parseFormBody, readBitrixEvent, readEventAuth } from '@/modules/integration/bitrix/events';
import { toLeadSnapshot } from '@/modules/integration/bitrix/lead';
import { DEAL_TRIP_DETAIL_CODES, parseDestinationOptions, toCount, toDealTripDetails } from '@/modules/integration/bitrix/trip-details';
import {
  BOOKING_NOTES_MAX,
  DEAL_TRIP_FACT_CODES,
  PARTY_NAME_MAX,
  toCalendarDate,
  toCompanySnapshot,
  toContactSnapshot,
  toDealTripFacts,
  toLeadSourceFacts,
} from '@/modules/integration/bitrix/trip-facts';
import { NOTICE_KINDS, NOTICE_LINK_KINDS, type NoticeItemDTO } from '@/modules/notices/contracts';
import { groupNotices } from '@/modules/notices/group';
import { noticeHref } from '@/modules/notices/href';
import { parseNoticeHistory, parseNoticeInbox } from '@/modules/notices/validate';
import { decodeCsvBytes, parseCsv } from '@/modules/parties/csv';
import { prepareRows, resolveMapping } from '@/modules/parties/import-mapping';
import { holds, isoDay, orderKeys, reorder, wildText } from '../helpers/audit-props';

/*
 * Audit, first round: readers of text and objects that come from outside
 * (spreadsheets, Tally, Bitrix, the browser). Functional checks only: a reader
 * never fails in an unplanned way, keeps every value it accepts, and gives the
 * same answer for the same content written differently.
 */

const code = fc.constantFrom(...Object.values(DEAL_TRIP_FACT_CODES), ...Object.values(DEAL_TRIP_DETAIL_CODES), 'ID', 'TITLE', 'STAGE_ID', 'LEAD_ID', 'SOURCE_ID',
  'CATEGORY_ID', 'ASSIGNED_BY_ID', 'DATE_CREATE', 'DATE_MODIFY', 'CONTACT_ID', 'CONTACT_IDS', 'COMPANY_ID', 'COMPANY_TITLE', 'NAME', 'LAST_NAME', 'PHONE', 'EMAIL');
const value = fc.oneof(fc.anything(), wildText(40), fc.double(), fc.integer(), fc.array(fc.record({ VALUE: fc.anything(), ID: fc.anything() }), { maxLength: 3 }),
  isoDay().map((d) => `${d}T10:00:00+05:30`));
const provider = fc.dictionary(code, value, { maxKeys: 12 });

describe('CSV', () => {
  const cell = wildText(20).map((s) => s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ''));
  const quote = (s: string) => (/[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);

  it('a table written as Excel writes it reads back cell by cell (CRLF or LF, with or without the byte-order mark)', async () => {
    const table = fc.integer({ min: 1, max: 5 }).chain((w) => fc.array(fc.array(cell, { minLength: w, maxLength: w }), { minLength: 1, maxLength: 6 }).map((rows) => ({ w, rows })));
    await holds('csv.round-trip', 3001, 1500, fc.property(table, fc.constantFrom('\r\n', '\n'), fc.boolean(), ({ w, rows }, eol, bom) => {
      const headers = Array.from({ length: w }, (_, i) => `Column ${i + 1}`);
      const file = (bom ? '\ufeff' : '') + [headers, ...rows].map((r) => r.map(quote).join(',')).join(eol);
      const got = parseCsv(file);
      expect(got.ok).toBe(true);
      if (!got.ok) return;
      expect(got.table.headers).toEqual(headers);
      expect(got.table.rows).toEqual(rows.filter((r) => r.some((c) => c.trim() !== '')));
      const bytes = decodeCsvBytes(new TextEncoder().encode(file));
      if (file.isWellFormed()) expect(bytes.ok && parseCsv(bytes.text)).toEqual(got);
    }));
  });

  it('a cell we export reads back as written (apart from the leading apostrophe rule)', async () => {
    await holds('csv.export-import', 3002, 1500, fc.property(fc.array(cell, { minLength: 1, maxLength: 6 }), (cells) => {
      const got = parseCsv(`${cells.map((_, i) => `H${i}`).join(',')}\r\n${cells.map((c) => csvCell(c)).join(',')},\r\n`);
      expect(got.ok).toBe(true);
      if (got.ok && cells.some((c) => c.trim() !== '')) expect(got.table.rows[0]).toEqual(cells.map(escapeFormula));
    }));
  });

  it('any text or bytes give a table or a named refusal; rows always match the header width', async () => {
    await holds('csv.any-text', 3003, 3000, fc.property(wildText(120), fc.uint8Array({ maxLength: 60 }), (s, bytes) => {
      const got = parseCsv(s);
      if (got.ok) for (const r of got.table.rows) expect(r.length).toBe(got.table.headers.length);
      const d = decodeCsvBytes(bytes);
      expect(typeof d.ok).toBe('boolean');
    }));
  });

  it('import rows: no row is dropped, and the column order in the file does not matter', async () => {
    const row = fc.record({ name: cell, city: cell, phone: cell, email: cell });
    await holds('import.columns', 3004, 800, fc.property(fc.array(row, { minLength: 1, maxLength: 5 }), orderKeys, (rows, keys) => {
      const cols = ['name', 'phone', 'email', 'city'] as const;
      const run = (order: readonly (typeof cols)[number][]) => {
        const table = { headers: [...order] as string[], rows: rows.map((r) => order.map((c) => r[c])), lines: rows.map((_, i) => i + 2), ragged: [] };
        const mapping = resolveMapping('customer', table.headers);
        return prepareRows('customer', table, mapping, []);
      };
      const a = run(cols);
      expect(a.rows.length).toBe(rows.length);
      expect(run(reorder(cols, keys))).toEqual(a);
    }));
  });
});

describe('Tally', () => {
  const words = wildText(30).map((s) => s.replace(/[^\u0020-\uD7FF]/g, ''));
  const amount = fc.bigInt({ min: 0n, max: 10n ** 15n }).map(String);
  it('a file we build reads back with the same dates, types, words and amounts', async () => {
    const voucher = fc.record({ date: isoDay(), voucherType: fc.constantFrom('Receipt', 'Payment', 'Journal & Co'), narration: words, amount, line: fc.integer({ min: 1, max: 99999 }), tagged: fc.boolean() });
    await holds('tally.round-trip', 3010, 600, fc.property(fc.array(voucher, { minLength: 1, maxLength: 5 }), words, (vs, company) => {
      const tag = (v: (typeof vs)[number]) => `TN:TE-2026-000012/${v.line}`;
      const text = (v: (typeof vs)[number]) => (v.tagged ? `${tag(v)} ${v.narration}` : v.narration.replace(/TN:/g, ''));
      const xml = buildTallyXml({
        companyName: company,
        vouchers: vs.map((v) => ({ date: v.date, voucherType: v.voucherType, narration: text(v), reference: null, partyLedger: null,
          entries: [{ ledger: 'A', debitPaise: v.amount }, { ledger: 'B', creditPaise: v.amount }] })),
      });
      let n = 0;
      const day = parseDayBook(xml.replace(/<DATE>/g, () => `<VOUCHERNUMBER>${(n += 1)}</VOUCHERNUMBER><DATE>`));
      expect(day.vouchers.map((v) => [v.voucherNumber, v.date, v.voucherType, v.narration, v.amountPaise, v.tnTag])).toEqual(
        vs.map((v, i) => [String(i + 1), v.date, v.voucherType, text(v).trim(), v.amount, v.tagged && !/^\d/.test(v.narration) ? tag(v) : v.tagged ? expect.anything() : null]));
    }));
  });

  it('a damaged file gives vouchers or the planned refusal, never another failure', async () => {
    const base = '<ENVELOPE><VOUCHER VCHTYPE="Receipt"><DATE>20261110</DATE><VOUCHERNUMBER>7</VOUCHERNUMBER><NARRATION>a &amp; b</NARRATION><LEDGERENTRIES.LIST><AMOUNT>-20.50</AMOUNT></LEDGERENTRIES.LIST></VOUCHER></ENVELOPE>';
    const damage = fc.array(fc.record({ at: fc.nat(base.length), cut: fc.nat(12), put: fc.oneof(wildText(8), fc.constantFrom('<', '>', '</', '&', '&#0;', '&#55296;', '<![CDATA[', ']]>', '<!--', '<?')) }), { maxLength: 4 });
    await holds('tally.damaged', 3011, 4000, fc.property(damage, fc.uint8Array({ maxLength: 40 }), (edits, bytes) => {
      let s = base;
      for (const e of edits) s = s.slice(0, e.at) + e.put + s.slice(e.at + e.cut);
      try {
        const got = parseDayBook(s);
        expect(got.vouchers.length).toBeLessThanOrEqual(DAYBOOK_MAX_VOUCHERS);
        for (const v of got.vouchers) expect(v.amountPaise).toMatch(/^(0|[1-9]\d*)$/);
      } catch (e) {
        if (!(e instanceof TallyDayBookError)) throw e;
      }
      expect(typeof decodeDayBook(bytes)).toBe('string');
    }));
  });
});

describe('Bitrix answers', () => {
  it('any answer maps without failing, inside the size limits', async () => {
    await holds('bitrix.any-answer', 3020, 3000, fc.property(provider, fc.anything(), (raw, x) => {
      const d = toDealSnapshot(raw);
      expect(d.title.length <= 1000 && d.stageId.length <= 100 && /^(|[1-9][0-9]{0,15})$/.test(d.leadId)).toBe(true);
      expect(toLeadSnapshot(raw).title.length).toBeLessThanOrEqual(1000);
      const f = toDealTripFacts(raw);
      expect((f.bookingNotes ?? '').length).toBeLessThanOrEqual(BOOKING_NOTES_MAX);
      expect(f.travellerTotal === null || (Number.isInteger(f.travellerTotal) && f.travellerTotal >= 0 && f.travellerTotal <= 100)).toBe(true);
      const t = toDealTripDetails(raw);
      for (const n of [t.adults, t.children, t.infants]) expect(n === null || (Number.isInteger(n) && n >= 0 && n <= 100)).toBe(true);
      toLeadSourceFacts(raw);
      const c = toContactSnapshot(raw);
      if (c) expect(c.phones.length <= 5 && c.emails.length <= 5 && (c.name ?? '').length <= PARTY_NAME_MAX).toBe(true);
      toCompanySnapshot(raw);
      expect(Array.isArray(parseDestinationOptions(x))).toBe(true);
      toLeadIdText(x);
      toUnixSeconds(x);
    }));
  });

  it('long text is cut at the limit, keeps its beginning and says that it was cut', async () => {
    const long = fc.tuple(fc.stringMatching(/^[a-z]{1,9}$/), fc.integer({ min: -3, max: 3 })).map(([w, d]) => w.repeat(Math.ceil((BOOKING_NOTES_MAX + d) / w.length)).slice(0, BOOKING_NOTES_MAX + d));
    await holds('bitrix.long-text', 3023, 300, fc.property(long, (s) => {
      const f = toDealTripFacts({ [DEAL_TRIP_FACT_CODES.bookingNotes]: s });
      expect(f.bookingNotes).toBe(s.slice(0, BOOKING_NOTES_MAX));
      expect(f.issues.includes('booking_notes_truncated')).toBe(s.length > BOOKING_NOTES_MAX);
    }));
  });

  it('counts and dates keep their value; an unreadable one is named, never guessed', async () => {
    await holds('bitrix.values', 3021, 1500, fc.property(fc.nat(150), fc.nat(99), isoDay('2000-01-01', '2100-12-31'), fc.nat(23), (n, part, d, h) => {
      expect(toCount(`${n}.00`)).toEqual(n <= 100 ? { count: n, unreadable: false } : { count: null, unreadable: true });
      if (part > 0) expect(toCount(`${n}.${String(part).padStart(2, '0')}`)).toEqual({ count: null, unreadable: true });
      expect(toCalendarDate(`${d}T${String(h).padStart(2, '0')}:00:00+05:30`)).toEqual({ date: d, unreadable: false });
    }));
  });

  it('an event body reads back; anything else is refused without failing', async () => {
    await holds('bitrix.events', 3022, 1500, fc.property(fc.integer({ min: 1, max: 9_999_999 }), fc.nat(2_000_000_000), fc.constantFrom('ONCRMDEALADD', 'OnCrmDealUpdate', 'ONCRMLEADADD'), wildText(80), (id, ts, event, junk) => {
      const body = new URLSearchParams({ event, 'data[FIELDS][ID]': String(id), ts: String(ts) }).toString();
      const got = parseFormBody(body);
      expect(got.ok && readBitrixEvent(got.fields)).toEqual({ event: event.toUpperCase(), sourceObject: event.toUpperCase().includes('LEAD') ? 'lead' : 'deal', sourceId: id, ts });
      const other = parseFormBody(junk);
      if (other.ok) {
        readBitrixEvent(other.fields);
        readEventAuth(other.fields);
      }
    }));
  });
});

describe('notices', () => {
  const uuid = fc.uuid();
  const nil = <T>(a: fc.Arbitrary<T>) => fc.option(a, { nil: null });
  const when = fc.integer({ min: 0, max: 90 }).map((m) => new Date(Date.UTC(2026, 10, 10, 6, m)).toISOString());
  const notice: fc.Arbitrary<NoticeItemDTO> = fc.record({
    noticeId: uuid, seq: fc.integer({ min: 1, max: 100_000 }), kind: fc.constantFrom(...NOTICE_KINDS), priority: fc.constantFrom('urgent', 'normal'), escalated: fc.boolean(),
    createdAt: when, readAt: nil(when), doneAt: nil(when), resolvedAt: nil(when), resolvedReason: nil(fc.constantFrom('acted', 'taken')),
    dealId: nil(fc.constantFrom('00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002')), dealReference: nil(fc.constantFrom('SYN-1', 'SYN 2/#?')),
    taskId: nil(uuid), department: nil(fc.constantFrom('purchase', 'flight', 'visa')), params: fc.constant({}),
    link: nil(fc.record({ kind: fc.constantFrom(...NOTICE_LINK_KINDS), id: uuid })),
  });
  const list = fc.uniqueArray(notice, { maxLength: 14, selector: (n) => n.seq });

  it('the bell shows every notice exactly once, whatever order they arrive in, and links stay inside the app', async () => {
    await holds('notices.group', 3030, 1500, fc.property(list, orderKeys, (items, keys) => {
      const g = groupNotices(items);
      const shown = [...g.urgent, ...g.entries.flatMap((e) => (e.type === 'single' ? [e.item] : e.items))].map((x) => x.seq);
      expect(shown.sort((a, b) => a - b)).toEqual(items.map((x) => x.seq).sort((a, b) => a - b));
      for (const e of g.entries) if (e.type === 'group') expect(new Set(e.items.map((x) => x.dealId)).size).toBe(1);
      expect(groupNotices(reorder(items, keys))).toEqual(g);
      for (const n of items) {
        const href = noticeHref(n);
        expect(href === null || /^\/app\/[a-z]/.test(href)).toBe(true);
      }
    }));
  });

  it('a valid answer is kept as sent, unknown keys are dropped, and any other value is refused without failing', async () => {
    await holds('notices.read', 3031, 1500, fc.property(list, fc.anything(), fc.nat(9), (items, x, n) => {
      const inbox = { enabled: true, unreadCount: n, urgentCount: 0, latestSeq: null, soundOn: false, popupsOn: true, items };
      expect(parseNoticeInbox({ ...inbox, extra: x, items: items.map((i) => ({ ...i, extra: x })) })).toEqual(inbox);
      parseNoticeInbox(x);
      parseNoticeHistory({ enabled: true, items: x, nextBefore: x });
    }));
  });
});

describe('small readers', () => {
  it('a customer list is read or refused with its own message', async () => {
    const entry = fc.record({ id: wildText(6), name: wildText(8), type: fc.constantFrom('personal', 'business', 'x'), phone: fc.anything() }, { requiredKeys: ['id', 'name'] });
    await holds('customer-list.any', 3040, 1500, fc.property(fc.oneof(fc.anything(), fc.array(entry, { maxLength: 4 })), wildText(40), (raw, s) => {
      for (const f of [() => parseCustomerList(raw), () => readCustomerListText(s, s.length)]) {
        try {
          searchCustomerList(f(), s);
        } catch (e) {
          if (!(e instanceof CustomerListError)) throw e;
        }
      }
    }));
  });

  it('bill numbers read back to their kind and service; request items read back from stored items', async () => {
    const kind = fc.constantFrom('advance_invoice', 'invoice', 'credit_note');
    await holds('numbers.round-trip', 3041, 1000, fc.property(fc.integer({ min: 1, max: 999_999 }), kind, fc.integer({ min: 1, max: 9999 }), fc.option(fc.constantFrom(...BILL_SERVICE_CODES), { nil: undefined }), (deal, k, seq, svc) => {
      if (k === 'advance_invoice' && svc !== undefined) return;
      for (const prefix of [String(deal), `BX-${deal}`]) {
        const no = formatNumber(prefix, k, seq, svc);
        expect(numberKind(no)).toBe(k);
        expect(numberServiceCode(no)).toBe(svc ?? null);
      }
    }));
    const word = fc.stringMatching(/^[A-Za-z]{1,12}( [a-z]{1,8})?$/);
    await holds('requests.round-trip', 3042, 800, fc.property(fc.uniqueArray(word, { maxLength: 8, selector: (w) => w.toLowerCase() }), (words) => {
      const items = words.map((text) => ({ text, forSeq: null }));
      expect(requestItemsFromStored({ requestItems: items })).toEqual(items);
      expect(requestItemsFromStored({ text: requestItemsText(items, () => null) })).toEqual(items);
    }));
  });
});
