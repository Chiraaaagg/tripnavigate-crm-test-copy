import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ALLOWED_READ_METHODS } from '@/modules/integration/bitrix/client';

/*
 * Phone search static checks (phone-search-contract.md section 10 rule 2 and
 * rule 5; tests T-U-7 and T-U-9). The search module and the search screens
 * never log, redirect with the words, or use browser storage; the Bitrix
 * allow-list holds exactly the expected read methods.
 */

const ROOT = join(import.meta.dirname, '..', '..');

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? filesUnder(path) : /\.(ts|tsx)$/.test(name) ? [path] : [];
  });
}

/** Source without comments (so a comment saying "no console" is not a finding). */
function code(path: string): string {
  return readFileSync(path, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');
}

const SCANNED = [
  ...filesUnder(join(ROOT, 'src/modules/search')),
  join(ROOT, 'src/components/ui/quick-search.tsx'),
  join(ROOT, 'src/components/ui/phone-search-flag.tsx'),
  join(ROOT, 'src/views/list-search.tsx'),
];

const FORBIDDEN: Array<[string, RegExp]> = [
  ['console', /\bconsole\s*\./],
  ['a logger import', /\bfrom\s+['"][^'"]*\b(log|logger|logging|pino|winston|sentry|posthog|analytics)\b[^'"]*['"]/i],
  ['redirect(', /\bredirect\s*\(/],
  ['permanentRedirect(', /\bpermanentRedirect\s*\(/],
  ['localStorage', /\blocalStorage\b/],
  ['sessionStorage', /\bsessionStorage\b/],
  ['indexedDB', /\bindexedDB\b/],
  ['document.cookie', /\bdocument\s*\.\s*cookie\b/],
  ['cookies()', /\bcookies\s*\(\s*\)/],
  ['caches', /\bcaches\s*\./],
  ['history state', /\bhistory\s*\.\s*(pushState|replaceState)\b/],
];

describe('phone search: no log, redirect or browser storage (T-U-7)', () => {
  it('scans the search module and the search screens', () => {
    expect(SCANNED.length).toBeGreaterThan(5);
    for (const file of SCANNED) expect(statSync(file).isFile(), relative(ROOT, file)).toBe(true);
  });

  it.each(SCANNED.map((f) => [relative(ROOT, f), f]))('%s', (_name, file) => {
    const source = code(file);
    for (const [label, pattern] of FORBIDDEN) expect(pattern.test(source), `${label} in ${relative(ROOT, file)}`).toBe(false);
    // Navigation only to a record link: a plain member expression, never built from the words.
    for (const match of source.matchAll(/\brouter\s*\.\s*(push|replace)\s*\(([^)]*)\)/g)) {
      const arg = match[2]!.trim();
      expect(arg, `router.${match[1]} in ${relative(ROOT, file)}`).toMatch(/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)*$/);
      expect(arg).not.toMatch(/query|words|search|value|input|phone|mobile/i);
    }
  });

  it('the server side of the search module never throws an Error carrying input', () => {
    for (const file of filesUnder(join(ROOT, 'src/modules/search/server'))) {
      const source = code(file);
      // Template literals inside `new Error(` / `throw` would be the only way to carry the words.
      expect(/throw\s+new\s+Error\s*\(\s*`/.test(source), relative(ROOT, file)).toBe(false);
      expect(/new\s+\w*Error\s*\([^)]*\b(query|mobile|phone|words)\b/.test(source), relative(ROOT, file)).toBe(false);
    }
  });
});

describe('Bitrix allow-list (T-U-9)', () => {
  it('holds exactly the 12 expected read methods, including crm.duplicate.findbycomm', () => {
    expect([...ALLOWED_READ_METHODS].sort()).toEqual(
      [
        'crm.deal.get',
        'crm.deal.list',
        'crm.lead.get',
        'crm.lead.list',
        'crm.deal.fields',
        'crm.category.list',
        'crm.status.list',
        'user.get',
        'crm.contact.get',
        'crm.company.get',
        'crm.item.get',
        'crm.duplicate.findbycomm',
      ].sort(),
    );
    for (const m of ALLOWED_READ_METHODS) expect(m).not.toMatch(/\.(add|update|delete|set)$/);
  });
});
