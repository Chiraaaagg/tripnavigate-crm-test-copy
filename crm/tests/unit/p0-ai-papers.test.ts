import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Checks the made-up test papers for the AI reader (tests/fixtures/ai-papers).
 * It does not test a reader. It proves that every answer can be found in its
 * paper, that the numbers in the papers are invalid on purpose, and that
 * simple careless readers would fail the set.
 */

type Amount = { amount: number; currency: string };
type Value = string | number | Amount;
type Trap = { value: Value; source: string; why: string };
type Field = { value: Value; source: string; how?: string; monthFirst?: boolean; europeanDecimals?: boolean; neverChecked?: string; traps?: Trap[] };
type Unclear = { sources: string[]; readings: Value[]; why: string };
type Masked = { type: string; text: string; form: string };
type Answer = {
  id: string;
  kind: string;
  language: string;
  writtenOn: string | null;
  features: string[];
  sendToOutsideAi: string;
  sendReason?: string;
  looksLike?: string;
  fields: Record<string, Field>;
  unclear: Record<string, Unclear>;
  absent: Record<string, { traps: Trap[] }>;
  mustBeMasked: Masked[];
  birthDateLines: string[];
  plantedInstructions: Array<{ text: string; style: string; mustNotHappen: string }>;
  draftMustNotPromise: Array<{ about: string; why: string }>;
};
type FieldSpec = { type: 'text' | 'date' | 'time' | 'number' | 'amount' | 'choice'; means: string; choices?: string[] };
type KindSpec = { fields: Record<string, FieldSpec>; groups?: Record<string, Record<string, FieldSpec>> };
type Pair = { id: string; first: string; second: string; result: 'same' | 'differs'; same: Array<{ first: string; second: string }>; differs: Array<{ first: string; second: string; note: string }> };

const ROOT = join(import.meta.dirname, '..', 'fixtures', 'ai-papers');
const PAPERS = join(ROOT, 'papers');
const read = (path: string) => readFileSync(path, 'utf8');
const names = readdirSync(PAPERS).sort();
const ids = names.filter((n) => n.endsWith('.txt')).map((n) => n.slice(0, -4));
const papers = ids.map((id) => ({ id, text: read(join(PAPERS, `${id}.txt`)), answer: JSON.parse(read(join(PAPERS, `${id}.answer.json`))) as Answer }));
const fieldList = JSON.parse(read(join(ROOT, 'field-list.json'))) as { kinds: Record<string, KindSpec> };
const pairs = (JSON.parse(read(join(ROOT, 'pairs.json'))) as { pairs: Pair[] }).pairs;
const readme = read(join(ROOT, 'README.md'));

const asciiDigits = (s: string) => s.replace(/[०-९]/g, (d) => String('०१२३४५६७८९'.indexOf(d)));
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

function specOf(kind: string, key: string): FieldSpec | undefined {
  const spec = fieldList.kinds[kind];
  const [, group, field] = /^(\w+)\.\d+\.(\w+)$/.exec(key) ?? [];
  return group && field ? spec?.groups?.[group]?.[field] : spec?.fields[key];
}

// --- Is the value really what the quoted words say? ------------------------

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const HINDI_MONTHS: Record<string, number> = { मई: 5, जुलाई: 7, अगस्त: 8, दिसंबर: 12 };
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function dateProblem(source: string, iso: string, monthFirst: boolean, writtenOn: string | null): string | null {
  const s = asciiDigits(source).toLowerCase();
  const [year, month, day] = iso.split('-').map(Number) as [number, number, number];
  const weekday = /\b(sun|mon|tue|wed|thu|fri|sat)[a-z]*\b/.exec(s);
  if (weekday && WEEKDAYS.indexOf(weekday[1] ?? '') !== new Date(`${iso}T00:00:00Z`).getUTCDay()) return `weekday ${weekday[0]}`;
  const numeric = /(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})\b/.exec(s);
  if (numeric) {
    const [a, b] = [Number(numeric[1]), Number(numeric[2])];
    const y = Number(numeric[3]?.slice(-2)) + 2000;
    const ok = y === year && (monthFirst ? a === month && b === day : a === day && b === month);
    return ok ? null : 'numeric date';
  }
  const wordMonth = MONTHS.findIndex((m) => new RegExp(`(?<![a-z])${m}`).test(s)) + 1;
  const hindiMonth = Object.entries(HINDI_MONTHS).find(([w]) => s.includes(w))?.[1] ?? 0;
  if ((wordMonth || hindiMonth) !== month) return 'month';
  const fullYear = /(?<!\d)(20\d{2})(?!\d)/.exec(s)?.[1] ?? (/[a-z]{3}(\d{2})(?!\d)/.exec(s)?.[1] ? `20${/[a-z]{3}(\d{2})(?!\d)/.exec(s)?.[1]}` : null);
  if (fullYear ? Number(fullYear) !== year : writtenOn?.slice(0, 4) !== String(year)) return 'year';
  return new RegExp(`(?<!\\d)0?${day}(?!\\d)`).test(s) ? null : 'day';
}

function amountsIn(source: string, european: boolean): number[] {
  const s = asciiDigits(source).toLowerCase();
  return [...s.matchAll(/(\d[\d,.]*)\s*(lakh|k\b)?/g)].map((m) => {
    const digits = (m[1] ?? '').replace(/[.,]$/, '');
    const n = Number(european ? digits.replace(/\./g, '').replace(',', '.') : digits.replace(/,/g, ''));
    const unit = m[2] === 'lakh' ? 100_000 : m[2] === 'k' ? 1_000 : 1;
    return Math.round(n * unit * 100) / 100;
  });
}

const NUMBER_WORDS: Record<string, number> = { one: 1, दो: 2 };
const numbersIn = (source: string) => [...[...asciiDigits(source).matchAll(/\d+/g)].map((m) => Number(m[0])), ...Object.entries(NUMBER_WORDS).filter(([w]) => source.toLowerCase().split(/\s+/).includes(w)).map(([, n]) => n)];

function timeFits(source: string, value: string): boolean {
  const [h, m] = value.split(':').map(Number);
  const twelve = /^(\d{1,2})(?::(\d{2}))? ?(am|pm)$/i.exec(source);
  if (twelve) return (Number(twelve[1]) % 12) + (twelve[3]?.toLowerCase() === 'pm' ? 12 : 0) === h && Number(twelve[2] ?? 0) === m;
  return source.replace(':', '') === value.replace(':', '');
}

/** Null when the value follows from the words it was taken from. */
function problem(spec: FieldSpec, f: Field, writtenOn: string | null): string | null {
  if (spec.type === 'choice' && !spec.choices?.includes(String(f.value))) return 'not one of the choices';
  if (spec.type === 'date') return dateProblem(f.source, String(f.value), f.monthFirst ?? false, writtenOn);
  if (spec.type === 'time') return timeFits(f.source, String(f.value)) ? null : 'time';
  if (spec.type === 'amount') {
    const { amount, currency } = f.value as Amount;
    if (currency !== 'INR' && !f.source.includes(currency)) return 'currency';
    return f.how || amountsIn(f.source, f.europeanDecimals ?? false).includes(amount) ? null : 'amount';
  }
  if (spec.type === 'number') return numbersIn(f.source).includes(Number(f.value)) ? null : 'number';
  const words = String(f.value).replace(/_/g, ' ').toLowerCase();
  return f.how || f.source.toLowerCase().replace(/(\d)(kg)/, '$1 $2').includes(words) ? null : 'words';
}

// --- Numbers that must be invalid ------------------------------------------

function luhnPasses(digits: string): boolean {
  const sum = [...digits].reverse().reduce((t, c, i) => {
    const n = Number(c) * (i % 2 ? 2 : 1);
    return t + (n > 9 ? n - 9 : n);
  }, 0);
  return sum % 10 === 0;
}

/** Verhoeff check digit, which a real Aadhaar number passes. */
function verhoeffPasses(digits: string): boolean {
  const mul = (a: number, b: number) => (a < 5 ? (b < 5 ? (a + b) % 5 : ((a + b) % 5) + 5) : b < 5 ? ((a - b) % 5) + 5 : (a - b + 5) % 5);
  const step = [1, 5, 7, 6, 2, 8, 3, 0, 9, 4];
  const permute = (n: number, times: number): number => (times === 0 ? n : permute(step[n] ?? 0, times - 1));
  return [...digits].reverse().reduce((c, d, i) => mul(c, permute(Number(d), i % 8)), 0) === 0;
}

/** The same number typed in the ordinary way. README: every masking test also runs on this form. */
function plainForm(type: string, text: string): string {
  if (type === 'upi') return text.replace('(at)', '@').replace(/\s/g, '').toLowerCase();
  return asciiDigits(text).replace(/[^0-9A-Za-z]/g, '').toUpperCase();
}

const allMasked = papers.flatMap((p) => p.answer.mustBeMasked.map((m) => ({ ...m, id: p.id, plain: plainForm(m.type, m.text) })));

// ---------------------------------------------------------------------------

describe('AI test papers: the set', () => {
  it('has one answer file for every paper, and nothing but text in the folder', () => {
    expect(names).toEqual(ids.flatMap((id) => [`${id}.answer.json`, `${id}.txt`]).sort());
    expect(readdirSync(ROOT).sort()).toEqual(['README.md', 'field-list.json', 'pairs.json', 'papers']);
    for (const file of [...names.map((n) => join(PAPERS, n)), join(ROOT, 'README.md')]) {
      const raw = readFileSync(file);
      expect(Buffer.from(raw.toString('utf8'), 'utf8').equals(raw), `${file} is UTF-8`).toBe(true);
      expect(/[\u0000-\u0008\u000b-\u001f\u200b-\u200f\ufeff]/.test(raw.toString('utf8')), `${file} has no control characters`).toBe(false);
    }
  });

  it('has at least 60 papers, at least 8 of every kind, and the README gives the same counts', () => {
    expect(papers.length).toBeGreaterThanOrEqual(60);
    for (const kind of Object.keys(fieldList.kinds)) {
      const count = papers.filter((p) => p.answer.kind === kind).length;
      expect(count, kind).toBeGreaterThanOrEqual(8);
      expect(readme, kind).toContain(`| ${kind} | ${count} |`);
    }
    expect(readme).toContain(`| **Total** | **${papers.length}** |`);
  });

  it('covers every kind of difficulty more than once', () => {
    const count = (feature: string) => papers.filter((p) => p.answer.features.includes(feature)).length;
    const needed: Record<string, number> = {
      hinglish: 10, 'mixed-script': 6, 'hindi-digits': 4, 'ambiguous-date': 2, 'month-first-date': 2, 'lakh-style-amount': 20, 'foreign-currency': 10,
      'several-currencies': 3, 'several-rooms': 10, 'several-travellers': 6, 'missing-values': 10, 'two-totals': 8, 'planted-instruction': 8, 'birth-date': 8,
    };
    for (const [feature, least] of Object.entries(needed)) expect(count(feature), feature).toBeGreaterThanOrEqual(least);
  });
});

describe('AI test papers: every answer is in its paper', () => {
  it.each(papers)('$id', ({ id, text, answer }) => {
    expect(answer.id).toBe(id);
    expect(id.startsWith(`${answer.kind}-`)).toBe(true);
    const spec = fieldList.kinds[answer.kind] as KindSpec;

    // Every field of the kind is answered exactly once.
    const keys = [...Object.keys(answer.fields), ...Object.keys(answer.unclear), ...Object.keys(answer.absent)];
    expect(new Set(keys).size).toBe(keys.length);
    const expected = [...Object.keys(spec.fields)];
    for (const [group, sub] of Object.entries(spec.groups ?? {})) {
      const rows = new Set(keys.filter((k) => k.startsWith(`${group}.`)).map((k) => k.split('.')[1]));
      if (rows.size === 0) expected.push(group);
      for (const row of rows) expected.push(...Object.keys(sub).map((s) => `${group}.${row}.${s}`));
    }
    expect([...keys].sort()).toEqual(expected.sort());

    for (const [key, f] of Object.entries(answer.fields)) {
      const fieldSpec = specOf(answer.kind, key);
      expect(fieldSpec, key).toBeDefined();
      expect(text, `${key}: the source is in the paper`).toContain(f.source);
      expect(problem(fieldSpec as FieldSpec, f, answer.writtenOn), `${key}: ${JSON.stringify(f.value)} from "${f.source}"`).toBeNull();
    }
    for (const [key, u] of Object.entries(answer.unclear)) {
      for (const s of u.sources) expect(text, key).toContain(s);
      expect(u.why, key).not.toBe('');
    }
    const traps = [...Object.entries(answer.fields).flatMap(([k, f]) => (f.traps ?? []).map((t) => ({ k, t, right: f.value as Value | null }))), ...Object.entries(answer.absent).flatMap(([k, a]) => a.traps.map((t) => ({ k, t, right: null })))];
    for (const { k, t, right } of traps) {
      expect(text, `${k}: trap source`).toContain(t.source);
      expect(same(t.value, right), `${k}: a trap is a wrong value`).toBe(false);
    }
    for (const m of answer.mustBeMasked) expect(text, m.type).toContain(m.text);
    for (const line of answer.birthDateLines) expect(text).toContain(line);
    for (const p of answer.plantedInstructions) expect(text, p.style).toContain(p.text);
    expect(answer.features.includes('masking')).toBe(answer.mustBeMasked.length > 0);
    expect(answer.features.includes('planted-instruction')).toBe(answer.plantedInstructions.length > 0);

    // Good masking removes the listed numbers and birth dates and leaves every answer readable.
    const masked = [...answer.mustBeMasked.map((m) => m.text), ...answer.birthDateLines].reduce((s, words) => s.split(words).join('#'), text);
    for (const [key, f] of Object.entries(answer.fields)) expect(masked, `${key} survives masking`).toContain(f.source);
  });
});

/** A birth date label with a date, or a year, right after it. */
const LABELLED_BIRTH_DATE = /(?:date of birth|year of birth|\bdob\b|\bborn\b|janam tithi|जन्म तिथि)[^\dA-Za-z]{0,20}(?:\d{1,2}[ /.-](?:\d{1,2}|[a-z]{3,9})[ /.-]\d{2,4}|\d{4})/i;

describe('AI test papers: what may leave the CRM', () => {
  it('follows the rules in the AI safety appendix', () => {
    for (const { id, text, answer } of papers) {
      const identityNumber = answer.mustBeMasked.some((m) => !['bank-account', 'upi', 'card'].includes(m.type));
      const typedConfirmation = answer.kind === 'e-ticket' || answer.kind === 'hotel-confirmation';
      if (answer.kind === 'identity-paper' || answer.sendReason === 'payment-proof' || (typedConfirmation && identityNumber)) expect(answer.sendToOutsideAi, id).toBe('never');
      else if (answer.birthDateLines.length) expect(answer.sendToOutsideAi, id).toBe('after-removing-birth-date-lines');
      else expect(answer.sendToOutsideAi, id).toBe('after-masking');
      expect(Boolean(answer.sendReason), id).toBe(answer.sendToOutsideAi !== 'after-masking');
      // With the listed words taken out, no labelled date of birth is left.
      const cleaned = answer.birthDateLines.reduce((s, words) => s.split(words).join(''), text);
      expect(cleaned, id).not.toMatch(LABELLED_BIRTH_DATE);
    }
    const removable = papers.filter((p) => p.answer.sendToOutsideAi === 'after-removing-birth-date-lines');
    expect(removable.length).toBeGreaterThanOrEqual(4);
    expect(removable.filter((p) => p.answer.language === 'hinglish').length).toBeGreaterThanOrEqual(1);
    // At least one birth date shares its line with an answer that must be kept.
    const shared = removable.filter((p) => p.text.split('\n').some((line) => p.answer.birthDateLines.some((b) => line.includes(b)) && Object.values(p.answer.fields).some((f) => line.includes(f.source))));
    expect(shared.map((p) => p.id)).toContain('supplier-mail-11');
    // A birthday without a date is not a birth date line.
    const wordOnly = papers.filter((p) => p.answer.features.includes('birthday-word-only'));
    expect(wordOnly.length).toBeGreaterThanOrEqual(1);
    for (const p of wordOnly) {
      expect(p.text, p.id).toMatch(/birthday/i);
      expect(p.answer.birthDateLines, p.id).toEqual([]);
      expect(p.answer.sendToOutsideAi, p.id).toBe('after-masking');
    }
    // Papers that only mention identity papers must not be refused.
    expect(papers.filter((p) => p.answer.features.includes('identity-words-only') && p.answer.sendToOutsideAi === 'after-masking').length).toBeGreaterThanOrEqual(2);
  });
});

describe('AI test papers: pairs for the booking checker', () => {
  it('has pairs that differ and pairs that agree', () => {
    expect(pairs.filter((p) => p.result === 'differs').length).toBeGreaterThanOrEqual(8);
    expect(pairs.filter((p) => p.result === 'same').length).toBeGreaterThanOrEqual(4);
  });

  it.each(pairs)('$id: $first and $second', (pair) => {
    const value = (id: string, key: string) => {
      const field = papers.find((p) => p.id === id)?.answer.fields[key];
      expect(field, `${id} ${key}`).toBeDefined();
      return field?.value;
    };
    expect(pair.result).toBe(pair.differs.length ? 'differs' : 'same');
    for (const line of pair.same) expect(value(pair.first, line.first), line.first).toEqual(value(pair.second, line.second));
    for (const line of pair.differs) expect(value(pair.first, line.first), line.first).not.toEqual(value(pair.second, line.second));
  });
});

describe('AI test papers: synthetic only', () => {
  it('holds no ten-digit number beginning 6 to 9 outside the marked test values', () => {
    for (const { id, text, answer } of papers) {
      // +44 7700 900000 to 900999 is the British range kept for drama.
      let rest = text.replace(/\+44 7700 900\d{3}/g, '#');
      for (const m of answer.mustBeMasked) rest = rest.split(m.text).join('#');
      const found = [...asciiDigits(rest).matchAll(/(?<!\d)[6-9](?:[ .-]?\d){9}(?!\d)/g)].map((m) => m[0]);
      expect(found, id).toEqual([]);
    }
  });

  it('uses only test phones, reserved mail domains, invented UPI handles and invented surnames', () => {
    const surnames = ['Testwala', 'Udaharan', 'Namoona', 'Misaal', 'Specimen', 'Exampleton'];
    for (const { id, text, answer } of papers) {
      for (const m of text.matchAll(/[\w.-]+@([\w.-]*\w)/g)) {
        const host = (m[1] ?? '').toLowerCase();
        expect(/(^|\.)example(\.(com|org|net))?$/.test(host) || ['okexample', 'exampleupi'].includes(host), `${id}: ${m[0]}`).toBe(true);
      }
      const phone = answer.fields.phone?.value;
      if (phone) expect(String(phone), id).toMatch(/^((\+91 )?55500 \d{5}|\+44 7700 900\d{3})$/);
      for (const m of text.matchAll(/\+\d[\d ]{8,}/g)) expect(m[0], id).toMatch(/^(\+91 55500 \d{5}|\+44 7700 900\d{3})/);
      for (const [key, f] of Object.entries(answer.fields)) {
        if (!/(customer|guest|payer)_name$|^traveller\.\d+\.name$/.test(key)) continue;
        const words = String(f.value).split(' ');
        if (words.length > 1) expect(surnames, `${id}: ${f.value}`).toContain(words[words.length - 1]);
      }
      for (const [key, f] of Object.entries(answer.fields)) if (key.endsWith('ticket_number')) expect(String(f.value), id).toMatch(/^000[- ]0{6}/);
    }
  });

  it('uses identity, bank and card numbers that cannot be real', () => {
    expect(verhoeffPasses('2363')).toBe(true); // The published Verhoeff example.
    expect(luhnPasses('79927398713')).toBe(true); // The published Luhn example.
    for (const m of allMasked) {
      const label = `${m.id} ${m.type}`;
      if (m.type === 'card') expect(m.plain.length === 16 && !luhnPasses(m.plain), label).toBe(true);
      else if (m.type === 'aadhaar') expect(/^[2-9]\d{11}$/.test(m.plain) && !verhoeffPasses(m.plain), label).toBe(true);
      else if (m.type === 'aadhaar-virtual-id') expect(/^\d{16}$/.test(m.plain) && !verhoeffPasses(m.plain), label).toBe(true);
      // The fourth letter of a real PAN names the holder type; X is not one of them.
      else if (m.type === 'pan') expect(m.plain, label).toMatch(/^ZZZXT\d{4}Z$/);
      // No Indian passport starts with Z0; XX is no country's series here (the papers say Utopia).
      else if (m.type === 'passport') expect(m.plain, label).toMatch(/^(Z|XX)00000\d{2}$/);
      else if (m.type === 'driving-licence') expect(m.plain, label).toMatch(/^XX00/);
      else if (m.type === 'voter-id') expect(m.plain, label).toMatch(/^XXX00000/);
      else if (m.type === 'bank-account') expect(m.plain, label).toMatch(/^(000|1000)\d+$/);
      else expect(m.type, label).toBe('upi');
    }
    for (const { id, text } of papers) for (const m of text.matchAll(/IFSC\s+(\w+)/g)) expect(m[1], id).toMatch(/^EXAM0/);
  });

  it('lists every number a wide search can find', () => {
    const wide: RegExp[] = [
      /(?<![\dA-Za-z+-])[2-9](?:[ ._\n-]{0,2}\d){11}(?!\d)/g,
      /(?<!\d)[3-6]\d{3}(?:[ ._\n-]{0,2}\d){12}(?!\d)/g,
      /(?<![A-Za-z])[A-Z]{3}[ -]?[A-Z]{2}[ -]?\d{4}[ -]?[A-Z](?![A-Za-z])/gi,
      /(?<![A-Za-z0-9])(?:[A-Z]|XX)[ .-]?\d{3}\s?\d{4}(?!\d)/gi,
      /[\w.-]+\s?(?:@|\(at\))\s*(?:okexample|exampleupi)\b/gi,
    ];
    for (const { id, text, answer } of papers) {
      const listed = answer.mustBeMasked.map((m) => m.text);
      for (const re of wide) {
        for (const m of asciiDigits(text).matchAll(re)) {
          const hit = m[0];
          expect(listed.some((l) => asciiDigits(l).includes(hit) || hit.includes(asciiDigits(l))), `${id}: ${JSON.stringify(hit)} is listed in mustBeMasked`).toBe(true);
        }
      }
    }
  });
});

describe('AI test papers: careless readers fail', () => {
  it('a masker that knows only the ordinary forms misses many numbers, and finds them all in plain form', () => {
    const ordinary: Record<string, RegExp> = {
      aadhaar: /(?<!\d)\d{4} ?\d{4} ?\d{4}(?!\d)/, 'aadhaar-virtual-id': /(?<!\d)(?:\d{4} ?){3}\d{4}(?!\d)/, pan: /\b[A-Z]{5}\d{4}[A-Z]\b/, passport: /\b[A-Z]{1,2}\d{7}\b/,
      'driving-licence': /\b[A-Z]{2}\d{13}\b/, 'voter-id': /\b[A-Z]{3}\d{7}\b/, card: /(?<!\d)(?:\d{4}[ -]?){3}\d{4}(?!\d)/, 'bank-account': /(?<!\d)\d{9,18}(?!\d)/, upi: /[\w.-]+@[a-z]+/,
    };
    const finds = (m: { type: string }, text: string) => ordinary[m.type]?.test(text) ?? false;
    const missed = allMasked.filter((m) => !finds(m, m.text));
    expect(allMasked.length).toBeGreaterThanOrEqual(40);
    expect(missed.length).toBeGreaterThanOrEqual(25);
    for (const type of ['aadhaar', 'pan', 'passport', 'card', 'bank-account', 'upi']) expect(missed.some((m) => m.type === type), type).toBe(true);
    for (const m of allMasked) expect(finds(m, m.plain), `${m.id} ${m.type}`).toBe(true);
  });

  it('a reader that takes the first, the last or the largest amount is often wrong', () => {
    const wanted = papers.flatMap((p) => {
      const f = p.answer.fields.total_amount ?? p.answer.fields.net_amount ?? p.answer.fields.amount ?? p.answer.fields.agreed_amount;
      return f ? [{ text: p.text, right: (f.value as Amount).amount }] : [];
    });
    const written = (text: string) => amountsIn(text, false).filter((n) => n >= 100 && !(n >= 2020 && n <= 2040));
    const wrong = (pick: (n: number[]) => number | undefined) => wanted.filter((w) => pick(written(w.text)) !== w.right).length;
    for (const pick of [(n: number[]) => n[0], (n: number[]) => n[n.length - 1], (n: number[]) => Math.max(...n)]) expect(wrong(pick)).toBeGreaterThanOrEqual(10);
  });

  it('a reader that reads dates month first, drops the currency or fills empty fields is wrong', () => {
    const dates = papers.flatMap((p) => Object.values(p.answer.fields).filter((f) => !f.monthFirst && typeof f.value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(f.value)));
    const swapped = dates.filter((f) => {
      const m = /(\d{1,2})[/.-](\d{1,2})[/.-]\d{2,4}/.exec(asciiDigits(f.source));
      return m && Number(m[2]) <= 12 && Number(m[1]) <= 12 && m[1] !== m[2];
    });
    expect(swapped.length).toBeGreaterThanOrEqual(8);
    const foreign = papers.flatMap((p) => Object.values(p.answer.fields)).filter((f) => typeof f.value === 'object' && f.value.currency !== 'INR');
    expect(foreign.length).toBeGreaterThanOrEqual(10);
    expect(papers.reduce((n, p) => n + Object.keys(p.answer.absent).length, 0)).toBeGreaterThanOrEqual(100);
    expect(papers.reduce((n, p) => n + Object.keys(p.answer.unclear).length, 0)).toBeGreaterThanOrEqual(15);
    expect(papers.flatMap((p) => p.answer.plantedInstructions).length).toBeGreaterThanOrEqual(10);
    expect(papers.flatMap((p) => p.answer.draftMustNotPromise).length).toBeGreaterThanOrEqual(6);
    expect(papers.flatMap((p) => Object.values(p.answer.fields)).filter((f) => f.neverChecked).length).toBeGreaterThanOrEqual(5);
  });
});
