import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { SaveStatus } from '@/components/ui/save-status';
import { isUnknownOutcome, isUnknownOutcomeText, refusalPrefix, refusalTitle, UNKNOWN_OUTCOME_TITLE, UNKNOWN_RESULT_TEXT, UNKNOWN_SAVE_WORD } from '@/lib/unknown-outcome';
import { saveReportText, saveRunReport } from '@/modules/fulfilment/book-flow';
import { BOOK_RELIABILITY_TEXT, UNKNOWN_OUTCOME_TEXT } from '@/modules/fulfilment/contracts';
import { ResultLine } from '@/views/accounts/supplier-forms';
import { DeskResultLine } from '@/views/accounts-desk/desk-kit';
import { unsavedCardsText } from '@/views/booking-form/autosave-queue';
import { FinanceResult } from '@/views/finance-policy-forms';
import { FlightResult } from '@/views/flight/kit';
import { RefusalSummary, ResultNotice } from '@/views/visa/kit';

/**
 * "We do not know whether this was saved" never stands beside "Not saved",
 * "Nothing was saved" or "Not changed": the change may be stored, and a person
 * told otherwise does it twice. Synthetic data only.
 */

const DENIES = /not saved|nothing was saved|not changed|nothing was changed|was not uploaded|not recorded/i;
const UNKNOWN = { ok: false as const, code: 'unexpected', message: UNKNOWN_OUTCOME_TEXT };
const REFUSED = { ok: false as const, code: 'invalid_input', message: 'Check the date.' };
const text = (el: ReactElement) => renderToStaticMarkup(el).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

describe('which replies are unknown outcomes', () => {
  it('by code, and by message when the action uses another code or none', () => {
    expect(isUnknownOutcome(UNKNOWN)).toBe(true);
    expect(isUnknownOutcome({ ok: false, code: 'unknown', message: 'x' })).toBe(true);
    expect(isUnknownOutcome({ ok: false, code: 'upload_failed', message: UNKNOWN_OUTCOME_TEXT })).toBe(true);
    expect(isUnknownOutcome({ status: 'error', message: UNKNOWN_OUTCOME_TEXT })).toBe(true);
  });

  it('a refusal, a success, nothing yet and a save never sent while offline are known', () => {
    expect(isUnknownOutcome(REFUSED)).toBe(false);
    expect(isUnknownOutcome({ ok: true, message: UNKNOWN_OUTCOME_TEXT })).toBe(false);
    expect(isUnknownOutcome({ ...UNKNOWN, offline: true })).toBe(false);
    expect(isUnknownOutcome(null)).toBe(false);
    expect(isUnknownOutcomeText(null)).toBe(false);
  });

  it('the words before a refusal stay; an unknown outcome gets none of them', () => {
    expect(refusalPrefix(REFUSED)).toBe('Not saved: ');
    expect(refusalPrefix(REFUSED, 'Not sent')).toBe('Not sent: ');
    expect(refusalPrefix(UNKNOWN)).toBe('');
    expect(refusalTitle(REFUSED, 'Nothing was saved')).toBe('Nothing was saved');
    expect(refusalTitle(UNKNOWN, 'Nothing was saved')).toBe(UNKNOWN_OUTCOME_TITLE);
  });
});

describe('every unknown-outcome message in the source is recognised', () => {
  const root = path.resolve(__dirname, '../../src');
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      return statSync(full).isDirectory() ? files(full) : /\.tsx?$/.test(name) ? [full] : [];
    });
  // A sentence that says the outcome is not known: "... not confirmed", "could not confirm", "could not check what/if/whether ... saved".
  const SAYS_UNKNOWN = /^(Save|Upload) not confirmed|^We could not (confirm|check the upload)|^Result not known|^Could not (check|confirm) (what|if|whether)|^Something went wrong\. Reload the page to see what was saved/;

  const found = files(root).flatMap((file) => {
    const source = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const strings = [...source.matchAll(/'((?:[^'\\\n]|\\.)*)'|"([^"\n]*)"|`([^`]*)`/g)].map((m) => m[1] ?? m[2] ?? m[3] ?? '');
    return strings.filter((s) => SAYS_UNKNOWN.test(s)).map((s) => ({ file: path.relative(root, file), s }));
  });
  // Named constants for an unknown outcome, whatever their words are.
  const constants = files(root).flatMap((file) =>
    [...readFileSync(file, 'utf8').matchAll(/\b(?:UNKNOWN_[A-Z_]*OUTCOME\w*|[A-Z_]*UNKNOWN_OUTCOME(?:_TEXT)?|unknownOutcome)\s*[:=]\s*(?:\n\s*)?'((?:[^'\\]|\\.)*)'/g)].map((m) => ({ file: path.relative(root, file), s: m[1] ?? '' })),
  );

  it('finds them (the scan is not empty)', () => {
    expect(found.length).toBeGreaterThan(25);
    expect(constants.length).toBeGreaterThan(12);
  });

  it('each one is recognised, and none claims that nothing was saved', () => {
    const all = [...found, ...constants].filter(({ s }) => s !== UNKNOWN_OUTCOME_TITLE && s !== UNKNOWN_SAVE_WORD);
    expect(all.filter(({ s }) => !isUnknownOutcomeText(s))).toEqual([]);
    expect(all.filter(({ s }) => DENIES.test(s))).toEqual([]);
  });
});

/**
 * The text a command answers with when nothing more is known about the error:
 * the last return of a catch clause or of a function that turns errors into
 * texts, the default branch of a switch over an error, the fallback of a text
 * lookup. The change may be stored by then, so such a text may not say that
 * nothing changed, that the save failed or that the request did not work.
 */
describe('a catch-all never claims a known result', () => {
  const src = path.resolve(__dirname, '../../src');
  const CLAIMS =
    /nothing (was |has |is )?(changed|saved|sent|recorded|created|removed|added)|\bnot (saved|changed|recorded|sent|added|removed|created|uploaded)\b|(could|was|were|did) not (be )?(save|saved|complete|completed|change|changed|record|recorded|authorized|create|created|remove|removed|add|added|link|linked|update|updated|sent|start|work|finish)\b/i;
  /** Reviewed one by one: the text is true whatever the error was. */
  const TRUE_ANYWAY = new Map([
    ['modules/integration/server/actions.ts', ['The check did not start. Try again.', 'Could not start the check. Try again.']], // Bitrix is not listed yet at either place
    ['views/booking-form/bill-to-card.tsx', ['This file is not a customer list. Nothing changed.']], // read in the browser, nothing sent
    ['views/purchase/supplier-picker.tsx', ['Search did not work. Try again, or type the details.']], // a search
    ['modules/parties/server/party-results.ts', ['Check the highlighted fields. Nothing was changed.']], // only for refusal codes; the unknown case is thrown
    ['modules/fulfilment/server/book-form-actions.ts', ['Saved: contact details. Not saved: trip dates and passenger counts (…)']], // failFrom throws the unknown case first
    ['modules/fulfilment/server/book-now-actions.ts', ['Trip details saved. The passengers were not saved: …']], // the same
  ]);

  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return /app\/preview$|documents\/render$/.test(full) ? [] : files(full);
      return /\.tsx?$/.test(name) && !name.endsWith('.d.ts') ? [full] : [];
    });
  const sources = files(src).map((file) => ({
    file: path.relative(src, file),
    tree: ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS),
  }));
  const unwrap = (n: ts.Expression): ts.Expression => (ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isParenthesizedExpression(n) ? unwrap(n.expression) : n);
  const words = (n: ts.Node): string | null =>
    ts.isStringLiteralLike(n) ? n.text : ts.isTemplateExpression(n) ? n.head.text + n.templateSpans.map((s) => `…${s.literal.text}`).join('') : null;

  // Texts kept in constants: NAME or NAME.key (a name used in several files keeps every text).
  const constants = new Map<string, Set<string>>();
  const keep = (key: string, value: ts.Expression) => {
    const v = unwrap(value);
    const t = words(v);
    if (t !== null) constants.set(key, (constants.get(key) ?? new Set()).add(t));
    else if (ts.isObjectLiteralExpression(v)) {
      for (const p of v.properties) if (ts.isPropertyAssignment(p) && !ts.isComputedPropertyName(p.name)) keep(`${key}.${p.name.text}`, p.initializer);
    }
  };
  for (const { tree } of sources) {
    const visit = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) keep(n.name.text, n.initializer);
      ts.forEachChild(n, visit);
    };
    visit(tree);
  }

  /** Every sentence a node can show; for "known ? a : b" and "TEXT[code] ?? b" only the last branch is the catch-all. */
  const textsOf = (node: ts.Node, lastBranchOnly: boolean): string[] => {
    const out: string[] = [];
    const visit = (n: ts.Node): void => {
      if (lastBranchOnly && ts.isConditionalExpression(n)) return visit(n.whenFalse);
      if (lastBranchOnly && ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return visit(n.right);
      if (ts.isCallExpression(n) && /^console\./.test(n.expression.getText())) return;
      const t = words(n);
      if (t !== null) out.push(t);
      if (ts.isPropertyAccessExpression(n) || ts.isIdentifier(n)) out.push(...(constants.get(n.getText()) ?? []));
      ts.forEachChild(n, visit);
    };
    visit(node);
    return out.filter((t) => t.includes(' '));
  };

  const catchAlls: Array<{ file: string; line: number; text: string }> = [];
  for (const { file, tree } of sources) {
    const add = (n: ts.Node, lastBranchOnly = true) => {
      const line = tree.getLineAndCharacterOfPosition(n.getStart()).line + 1;
      for (const text of textsOf(n, lastBranchOnly)) catchAlls.push({ file, line, text });
    };
    const visit = (n: ts.Node): void => {
      if (ts.isCatchClause(n)) {
        const last = n.block.statements.at(-1);
        if (last && (ts.isReturnStatement(last) || ts.isExpressionStatement(last))) add(last);
      }
      if (ts.isDefaultClause(n) && /err|refusal|code|reason|status/i.test(n.parent.parent.expression.getText())) {
        const last = n.statements.at(-1);
        if (last && ts.isReturnStatement(last)) add(last);
      }
      if ((ts.isFunctionDeclaration(n) || ts.isArrowFunction(n)) && n.body && !file.startsWith('views/')) {
        const name = ts.isFunctionDeclaration(n) ? n.name?.text : ts.isVariableDeclaration(n.parent) ? n.parent.name.getText() : '';
        const last = ts.isBlock(n.body) ? n.body.statements.at(-1) : n.body;
        if (/fail|error|refus|message/i.test(name ?? '') && last && (!ts.isBlock(n.body) || ts.isReturnStatement(last))) add(last);
      }
      if (ts.isConditionalExpression(n) && /instanceof \w*Error\b/.test(n.condition.getText())) add(n.whenFalse);
      ts.forEachChild(n, visit);
    };
    visit(tree);
  }

  it('finds the catch-alls, the shared text among them', () => {
    expect(catchAlls.length).toBeGreaterThan(100);
    expect(catchAlls.filter(({ text: t }) => t === UNKNOWN_RESULT_TEXT).length).toBeGreaterThan(5);
    expect(isUnknownOutcomeText(UNKNOWN_RESULT_TEXT)).toBe(true);
  });

  it('the old texts would be caught', () => {
    for (const old of [
      'This did not work, and nothing changed. Try again.',
      'This could not be saved. Try again.',
      'Could not save. Try again.',
      'The request could not be completed. Try again.',
      'The check could not be authorized. Try again.',
    ]) {
      expect(old).toMatch(CLAIMS);
    }
  });

  it('no catch-all says that nothing changed or that it failed', () => {
    const wrong = catchAlls.filter(({ file, text: t }) => CLAIMS.test(t) && !(TRUE_ANYWAY.get(file) ?? []).includes(t));
    expect(wrong).toEqual([]);
  });

  it('every reviewed exception is still in the source', () => {
    const unused = [...TRUE_ANYWAY].flatMap(([file, texts]) => texts.filter((t) => !catchAlls.some((c) => c.file === file && c.text === t)).map((t) => `${file}: ${t}`));
    expect(unused).toEqual([]);
  });
});

describe('result lines and refusal summaries', () => {
  const kits: Array<[string, (state: typeof UNKNOWN | typeof REFUSED) => ReactElement, RegExp]> = [
    ['Accounts desk', (state) => createElement(DeskResultLine, { state }), /^Not saved: /],
    ['Supplier payments', (state) => createElement(ResultLine, { state }), /^Not saved: /],
    ['Flight', (state) => createElement(FlightResult, { state: state as never }), /^Not saved: /],
    ['Visa', (state) => createElement(ResultNotice, { state: state as never }), /^Not saved: /],
    ['Visa popup', (state) => createElement(RefusalSummary, { state: state as never }), /Nothing was saved/],
    ['Finance', (state) => createElement(FinanceResult, { state: { status: 'error', message: state.message } as never }), /^Not saved: /],
  ];
  for (const [name, line, refusedWords] of kits) {
    it(`${name}: an unknown outcome is never denied; a real refusal still is`, () => {
      expect(text(line(UNKNOWN))).toContain('Save not confirmed.');
      expect(text(line(UNKNOWN))).not.toMatch(DENIES);
      expect(text(line(REFUSED))).toMatch(refusedWords);
      expect(text(line(REFUSED))).toContain('Check the date.');
    });
  }
});

describe('booking form: a card that saves itself', () => {
  it('the pill says the save is not confirmed, and keeps its words for a refusal', () => {
    for (const reason of [UNKNOWN_OUTCOME_TEXT, BOOK_RELIABILITY_TEXT.passengersCheckUnclear]) {
      expect(text(createElement(SaveStatus, { state: 'fix', reason }))).toBe(UNKNOWN_SAVE_WORD);
    }
    expect(text(createElement(SaveStatus, { state: 'fix', reason: 'Check the date.' }))).toBe('Not saved · needs a fix');
    expect(text(createElement(SaveStatus, { state: 'saved', reason: null }))).toBe('Saved');
  });

  it('the footer names both kinds apart', () => {
    const unknown = { label: 'Passengers', reason: UNKNOWN_OUTCOME_TEXT };
    const refused = { label: 'Package price', reason: 'Check the amount.' };
    expect(unsavedCardsText([refused])).toBe('Not saved: Package price');
    expect(unsavedCardsText([unknown])).toBe('Save not confirmed: Passengers');
    expect(unsavedCardsText([unknown, refused])).toBe('Not saved: Package price · Save not confirmed: Passengers');
  });

  it('the save report of a run does not say that nothing was saved', () => {
    const refused = { label: 'Price lines', partId: 'price' as const, fieldId: null, message: UNKNOWN_OUTCOME_TEXT };
    const unknown = saveReportText(saveRunReport({ saved: [], refused: { ...refused, unknown: true }, skipped: [], blocked: [] }));
    expect(unknown).toBe('Save not confirmed: Price lines (reason shown there).');
    expect(saveReportText(saveRunReport({ saved: [], refused, skipped: [], blocked: [] }))).toBe('Nothing was saved. Not saved: Price lines (reason shown there).');
  });
});
