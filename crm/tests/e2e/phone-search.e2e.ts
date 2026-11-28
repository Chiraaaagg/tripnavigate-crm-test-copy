import { expect, type Locator, type Page, test } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, axe, noHorizontalScroll, open } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Phone search screens (phone-search-contract.md sections 8 and 9; tests
 * T-E-1 to T-E-9) through the preview gallery, with stand-in actions and
 * synthetic numbers only (9000000001 upward, see
 * src/app/preview/[state]/phone-search-preview-actions.ts):
 *
 *   9000000001  2 Deals and 1 Lead          9000000004  limit reached (21 minutes)
 *   9000000002  nothing found                9000000005  switched off at the server
 *   9000000003  1 Deal, Leads not checked    9000000006  25 Deals (more than 20)
 *
 * The find box runs in the staff frame gallery: `phone=on` wraps the frame
 * in the switch provider and passes the phone action; without it the switch
 * is Off. The list boxes run in the `ps-*` preview states (switch On). The
 * switch-Off behaviour of the list boxes is the unchanged Batch 5 suite
 * (batch5-search.e2e.ts, T-E-1). Not evidence of a real journey: the
 * database and Bitrix halves are the P1 and P2 suites.
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const MENU = '/preview/ui-gallery/menu';
const FOUND = '9000000001';
const NONE = '9000000002';
const LEADS_UNCHECKED = '9000000003';
const LIMITED = '9000000004';
const SERVER_OFF = '9000000005';
const MANY = '9000000006';

const TEXT = {
  qs1: 'Search',
  qs2: 'Reference, Bitrix number, customer and trip, or a full mobile number.',
  qs3: 'Arrow keys move, Enter opens.',
  todayHint: 'By reference, Bitrix number, or customer and trip. Not by phone or e-mail.',
  mi1: 'Type the full 10-digit mobile number.',
  mi2: 'This is not a 10-digit Indian mobile number. Check the digits.',
  ph1: 'Matched by mobile number',
  ph4Find: 'Nothing you can see has this mobile number.',
  ph5: 'Search checks the full number against booking, quotation and WhatsApp contacts, and Leads in Bitrix. Check the number, or find it in Bitrix.',
  ph6: 'Leads could not be checked in Bitrix just now. Try again in a minute.',
  ph7: 'Too many searches by mobile number. Try again in about 21 minutes.',
  ls1: (noun: string) => `Searches all ${noun} you can see, not just this page, by reference, Bitrix number, Customer and trip, or a full mobile number. Not by e-mail.`,
};

accessibilitySuite('Phone search: list boxes, accessibility (idle)', ['ps-leads-search', 'ps-deals-search']);

async function openFrame(page: Page, query: string) {
  const response = await page.goto(`${MENU}?${query}`, { waitUntil: 'networkidle' });
  expect(response?.status(), query).toBe(200);
  await waitForHydration(page);
}

/** Every POST from now on (server actions): url and body. */
function recordPosts(page: Page): Array<{ url: string; body: string }> {
  const posts: Array<{ url: string; body: string }> = [];
  page.on('request', (r) => {
    if (r.method() === 'POST') posts.push({ url: r.url(), body: r.postData() ?? '' });
  });
  return posts;
}

async function openFind(page: Page): Promise<{ dialog: Locator; box: Locator }> {
  await page.getByRole('button', { name: 'Find a Deal or Lead' }).filter({ visible: true }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Find a Deal or Lead' });
  await expect(dialog).toBeVisible();
  const box = dialog.getByRole('combobox', { name: 'Search' });
  await expect(box).toBeFocused();
  return { dialog, box };
}

/** Text of the page outside every input (an input's value is not text content). */
const pageText = (page: Page) => page.evaluate(() => document.body.innerText);

/** Everything the browser could have kept: storage, cookies, the address, history state. */
const keptAnywhere = (page: Page) =>
  page.evaluate(() =>
    JSON.stringify({
      local: Object.entries(localStorage),
      session: Object.entries(sessionStorage),
      cookie: document.cookie,
      href: location.href,
      history: history.state,
      title: document.title,
    }),
  );

async function listSearch(page: Page, list: 'leads' | 'deals', words: string) {
  const box = page.getByRole('searchbox', { name: `Search ${list}` });
  await box.fill(words);
  await box.press('Enter');
  return box;
}

const announce = (page: Page) => page.locator('[data-slot="search-announce"]');

test.describe('Find box, switch Off (T-E-1)', () => {
  test('C12 layout with today\'s words: visible label, hint under the field, keyboard line; today\'s requests', async ({ page }) => {
    await openFrame(page, 'person=four-roles');
    const { dialog, box } = await openFind(page);
    await expect(dialog.locator('[data-slot="quick-search-field"] label')).toBeVisible();
    await expect(dialog.locator('[data-slot="quick-search-field"] label')).toHaveText(TEXT.qs1);
    await expect(box).toHaveAccessibleDescription(`${TEXT.todayHint} ${TEXT.qs3}`);
    await expect(box).toHaveAttribute('placeholder', 'Reference, Bitrix number, customer or trip');
    for (const [name, value] of [
      ['type', 'search'],
      ['autocomplete', 'off'],
      ['inputmode', 'search'],
      ['spellcheck', 'false'],
      ['autocorrect', 'off'],
      ['autocapitalize', 'off'],
    ] as const) {
      await expect(box, name).toHaveAttribute(name, value);
    }
    // Switch Off: an incomplete number is today's search (no hint held back), two of today's requests.
    const posts = recordPosts(page);
    await box.fill('90000000');
    await expect(dialog.getByRole('status')).toHaveText(/No matches\.|shown\./);
    await expect(dialog).not.toContainText(TEXT.mi1);
    expect(posts.length).toBe(2);
  });
});

test.describe('Find box, switch On (T-E-2 to T-E-6, T-E-8)', () => {
  test('hint QS-2; a number typed in parts sends nothing from 8 digits until complete, then one request', async ({ page }) => {
    await openFrame(page, 'person=four-roles&phone=on');
    const { dialog, box } = await openFind(page);
    await expect(box).toHaveAccessibleDescription(`${TEXT.qs2} ${TEXT.qs3}`);
    const posts = recordPosts(page);
    for (const partial of ['90000000', '900000000', '90000 0000']) {
      await box.fill(partial);
      await expect(dialog.locator('[data-slot="quick-search-mobile-hint"]'), partial).toHaveText(TEXT.mi1);
      await expect(box, partial).toHaveAttribute('aria-invalid', 'true');
      await expect(box, partial).toHaveAccessibleDescription(`${TEXT.mi1} ${TEXT.qs2} ${TEXT.qs3}`);
      // Wait past the 300 ms pause: still nothing sent, and the polite status stays empty.
      await page.waitForTimeout(600);
      expect(posts, partial).toEqual([]);
      await expect(dialog.getByRole('status'), partial).toHaveText('');
    }
    // Ten or more digits that are not a mobile: MI-2, nothing sent.
    await box.fill('5000000001');
    await expect(dialog.locator('[data-slot="quick-search-mobile-hint"]')).toHaveText(TEXT.mi2);
    await page.waitForTimeout(600);
    expect(posts).toEqual([]);
    // Complete: exactly one request (the phone action), the number only in the POST body.
    await box.fill(`+91 ${FOUND.slice(0, 5)} ${FOUND.slice(5)}`);
    await expect(dialog.getByRole('status')).toHaveText('3 matches by mobile number.');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).not.toContain(FOUND.slice(5));
    expect(posts[0]!.body).toContain(FOUND.slice(5));
    // Plain 5 digits are still a Bitrix number: today's two requests.
    await box.fill('44001');
    await expect(dialog.getByRole('status')).not.toHaveText('');
    await expect.poll(() => posts.length).toBe(3);
    await expect(dialog).not.toContainText(TEXT.ph1);
  });

  test('results: PH-1 and the rows; the number nowhere outside the field, the address and storage untouched (T-E-3)', async ({ page }) => {
    await openFrame(page, 'person=four-roles&phone=on');
    const before = page.url();
    const { dialog, box } = await openFind(page);
    await box.fill(FOUND);
    const list = dialog.getByRole('listbox', { name: 'Matches' });
    await expect(dialog.locator('[data-slot="quick-search-matched-by"]')).toHaveText(TEXT.ph1);
    await expect(list.getByRole('group', { name: 'Deals' }).getByRole('option')).toHaveCount(2);
    await expect(list.getByRole('group', { name: 'Leads' }).getByRole('option')).toHaveCount(1);
    await expect(box).toHaveValue(FOUND);
    for (const piece of [FOUND, FOUND.slice(-4), FOUND.slice(0, 5)]) {
      expect(await pageText(page), piece).not.toContain(piece);
      expect(await keptAnywhere(page), piece).not.toContain(piece);
    }
    expect(page.url()).toBe(before);
    // Closing the dialog drops the words with it.
    await page.keyboard.press('Escape');
    await openFind(page);
    await expect(page.getByRole('dialog').getByRole('combobox')).toHaveValue('');
  });

  test('no result: PH-4 and PH-5, never the number (T-E-4)', async ({ page }) => {
    await openFrame(page, 'person=four-roles&phone=on');
    const { dialog, box } = await openFind(page);
    await box.fill(NONE);
    const empty = dialog.locator('[data-slot="quick-search-empty"]');
    await expect(empty).toContainText(TEXT.ph4Find);
    await expect(empty).toContainText(TEXT.ph5);
    await expect(dialog.getByRole('status')).toHaveText(TEXT.ph4Find);
    await expect(dialog.getByRole('option')).toHaveCount(0);
    expect(await pageText(page)).not.toContain(NONE.slice(-4));
  });

  test('Leads not checked: the Deals rows plus PH-6 (T-E-5)', async ({ page }) => {
    await openFrame(page, 'person=four-roles&phone=on');
    const { dialog, box } = await openFind(page);
    await box.fill(LEADS_UNCHECKED);
    await expect(dialog.locator('[data-slot="notice"]')).toContainText(TEXT.ph6);
    await expect(dialog.getByRole('group', { name: 'Deals' }).getByRole('option')).toHaveCount(1);
    await expect(dialog.getByRole('group', { name: 'Leads' })).toHaveCount(0);
  });

  test('limit reached: PH-7 as an info notice, not an alert; the number stays in the box (T-E-6)', async ({ page }) => {
    await openFrame(page, 'person=four-roles&phone=on');
    const { dialog, box } = await openFind(page);
    await box.fill(LIMITED);
    const notice = dialog.locator('[data-slot="notice"]');
    await expect(notice).toHaveText(TEXT.ph7);
    await expect(notice).toHaveAttribute('data-tone', 'info');
    await expect(notice.locator('svg')).toHaveCount(1);
    await expect(dialog.getByRole('alert')).toHaveCount(0);
    await expect(dialog).not.toContainText('Search did not finish');
    await expect(dialog.getByRole('status')).toHaveText(TEXT.ph7);
    await expect(box).toHaveValue(LIMITED);
  });

  test('switched off at the server: today\'s search with the same words', async ({ page }) => {
    await openFrame(page, 'person=four-roles&phone=on');
    const posts = recordPosts(page);
    const { dialog, box } = await openFind(page);
    await box.fill(SERVER_OFF);
    await expect(dialog.getByRole('status')).toHaveText(/No matches\.|shown\./);
    // One phone request, then today's two.
    expect(posts).toHaveLength(3);
    await expect(dialog).not.toContainText(TEXT.ph1);
  });

  test('keyboard, focus return, polite count, 200% zoom, 390 px, reduced motion, axe (T-E-8)', async ({ page }) => {
    test.setTimeout(120_000);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    for (const size of [
      { width: 1280, height: 900 },
      { width: 390, height: 844 },
      // 200 % zoom of 1280 × 800.
      { width: 640, height: 400 },
    ]) {
      await page.setViewportSize(size);
      await openFrame(page, 'person=four-roles&phone=on');
      // The sidebar find box on wide screens, the top bar button on narrow ones: whichever shows.
      const opener = page.getByRole('button', { name: 'Find a Deal or Lead' }).filter({ visible: true }).first();
      await opener.click();
      const dialog = page.getByRole('dialog', { name: 'Find a Deal or Lead' });
      const box = dialog.getByRole('combobox', { name: 'Search' });
      await expect(box).toBeFocused();
      await page.keyboard.type(FOUND);
      await expect(dialog.getByRole('status')).toHaveText('3 matches by mobile number.');
      await expect(dialog.getByRole('status')).toHaveAttribute('aria-live', 'polite');
      // Arrow keys move, the marked option is announced through aria-activedescendant.
      await box.press('ArrowDown');
      const second = dialog.getByRole('option').nth(1);
      await expect(second).toHaveAttribute('aria-selected', 'true');
      await expect(box).toHaveAttribute('aria-activedescendant', (await second.getAttribute('id'))!);
      // Nothing animates under reduced motion.
      expect(await dialog.evaluate((el) => el.getAnimations({ subtree: true }).filter((a) => a.playState === 'running').length), `${size.width}: animations`).toBe(0);
      // The design system zeroes motion durations under reduced motion (tokens.css), as app-frame.e2e.ts checks.
      expect(await dialog.evaluate((el) => getComputedStyle(el).animationDuration), `${size.width}: dialog animation`).toBe('0s');
      await noHorizontalScroll(page, `find box at ${size.width}`);
      if (size.width !== 640) expect(await axe(page), `find box at ${size.width}`).toEqual([]);
      // Escape closes; focus goes back to the opener.
      await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(opener).toBeFocused();
    }
    // Enter opens the marked match.
    await page.setViewportSize({ width: 1280, height: 900 });
    await openFrame(page, 'person=four-roles&phone=on');
    const { dialog, box } = await openFind(page);
    await box.fill(FOUND);
    await expect(dialog.getByRole('status')).toHaveText('3 matches by mobile number.');
    const href = await dialog.getByRole('option').first().getAttribute('data-href');
    expect(href).toMatch(/^\/app\/deals\/[^/?#]+$/);
    await page.route(/\/app\/(deals|leads)\//, (route) => route.abort());
    await box.press('Enter');
    await expect(dialog).toHaveCount(0);
  });

  test('status is never colour alone: the hint and the notices carry an icon and words', async ({ page }) => {
    await openFrame(page, 'person=four-roles&phone=on');
    const { dialog, box } = await openFind(page);
    await box.fill('5000000001');
    await expect(dialog.locator('[data-slot="quick-search-mobile-hint"] svg')).toHaveCount(1);
    await box.fill('90000000');
    await expect(dialog.locator('[data-slot="quick-search-mobile-hint"] svg')).toHaveCount(1);
    expect(await axe(page)).toEqual([]);
  });
});

for (const list of ['leads', 'deals'] as const) {
  const state = `ps-${list}-search`;
  const single = list === 'leads' ? 'lead' : 'deal';
  const capital = list === 'leads' ? 'Leads' : 'Deals';
  const region = list === 'leads' ? 'Lead search results' : 'Deal search results';

  test.describe(`${capital} list box, switch On (T-E-7)`, () => {
    test('LS-1 hint; MI-1 and MI-2 on submit without a request, words kept, focus stays', async ({ page }) => {
      await open(page, state);
      const box = page.getByRole('searchbox', { name: `Search ${list}` });
      await expect(box).toHaveAccessibleDescription(TEXT.ls1(list));
      await expect(box).toHaveAttribute('inputmode', 'search');
      const posts = recordPosts(page);
      for (const [words, text] of [
        ['90000000', TEXT.mi1],
        ['+91 9000', TEXT.mi1],
        ['5000000001', TEXT.mi2],
      ] as const) {
        await listSearch(page, list, words);
        await expect(page.locator('main [data-slot="search-error"]'), words).toHaveText(text);
        await expect(box, words).toHaveAttribute('aria-invalid', 'true');
        await expect(box, words).toHaveAccessibleDescription(`${text} ${TEXT.ls1(list)}`);
        await expect(box, words).toBeFocused();
        await expect(box, words).toHaveValue(words);
        await expect(announce(page), words).toHaveText(text);
      }
      expect(posts).toEqual([]);
      // Completing the number lifts the line.
      await box.fill(FOUND);
      await expect(page.locator('main [data-slot="search-error"]')).toHaveCount(0);
    });

    test('phone results: PH-2 caption, PH-3 count, no Show more, no "references only" line; never the number', async ({ page }) => {
      await open(page, state);
      const before = page.url();
      await listSearch(page, list, FOUND);
      const main = page.locator('main');
      const results = main.getByRole('region', { name: region });
      await expect(results.locator('caption')).toHaveText(`${capital} matched by mobile number`);
      const expected = list === 'leads' ? '1 match by mobile number.' : '2 matches by mobile number.';
      await expect(main.locator('[data-slot="search-count"]')).toHaveText(expected);
      await expect(announce(page)).toHaveText(expected);
      await expect(main.getByRole('button', { name: `Show more ${list}` })).toHaveCount(0);
      await expect(main).not.toContainText('search references and Bitrix numbers only');
      await expect(main.locator('[data-slot="search-filters-note"]')).toHaveText('Filters do not apply to search results.');
      if (list === 'deals') await expect(main).toContainText('Services and progress are not shown in search results. Open the deal to see them.');
      expect(await pageText(page)).not.toContain(FOUND.slice(-4));
      expect(await keptAnywhere(page)).not.toContain(FOUND.slice(-4));
      expect(page.url()).toBe(before);
    });

    test('no result: PH-4 and PH-5 without the number; limit reached: PH-7, words kept', async ({ page }) => {
      await open(page, state);
      const main = page.locator('main');
      await listSearch(page, list, NONE);
      await expect(main.getByRole('heading', { name: `No ${single} you can see has this mobile number.`, level: 3 })).toBeVisible();
      await expect(main).toContainText(TEXT.ph5);
      expect(await pageText(page)).not.toContain(NONE.slice(-4));
      const box = await listSearch(page, list, LIMITED);
      await expect(main.locator('[data-slot="server-search"] [data-slot="notice"]')).toHaveText(TEXT.ph7);
      await expect(main.locator('[data-slot="server-search"] [data-slot="notice"]')).toHaveAttribute('data-tone', 'info');
      await expect(announce(page)).toHaveText(TEXT.ph7);
      await expect(box).toHaveValue(LIMITED);
    });

    if (list === 'leads') {
      test('Leads not checked in Bitrix: PH-6 above the results', async ({ page }) => {
        await open(page, state);
        await listSearch(page, 'leads', LEADS_UNCHECKED);
        await expect(page.locator('main [data-slot="server-search"] [data-slot="notice"]')).toHaveText(TEXT.ph6);
      });
    } else {
      test('more than 20: "Showing the first 20 matches by mobile number."', async ({ page }) => {
        await open(page, state);
        await listSearch(page, 'deals', MANY);
        await expect(page.locator('main [data-slot="search-count"]')).toHaveText('Showing the first 20 matches by mobile number.');
        await expect(page.getByRole('region', { name: region }).locator('tbody tr')).toHaveCount(20);
        await expect(page.getByRole('button', { name: 'Show more deals' })).toHaveCount(0);
      });
    }

    test('text search still works as today in the same box', async ({ page }) => {
      await open(page, state);
      await listSearch(page, list, 'goa');
      await expect(page.locator('main [data-slot="search-count"]')).toHaveText('Showing 20 matches for “goa”. More are available.');
    });

    test('axe clean at 1440 and 375, no sideways scroll at 375 and 200% zoom, after a phone search', async ({ page }) => {
      test.setTimeout(120_000);
      for (const size of [
        { width: 1440, height: 900 },
        { width: 375, height: 812 },
        { width: 640, height: 400 },
      ]) {
        await page.setViewportSize(size);
        for (const words of [FOUND, NONE, '90000000']) {
          await open(page, state);
          await listSearch(page, list, words);
          await expect(announce(page)).not.toHaveText('');
          if (size.width < 1440) await noHorizontalScroll(page, `${list} ${words} at ${size.width}`);
          if (size.width !== 640) expect(await axe(page), `${list} ${words} at ${size.width}`).toEqual([]);
        }
      }
    });
  });
}
