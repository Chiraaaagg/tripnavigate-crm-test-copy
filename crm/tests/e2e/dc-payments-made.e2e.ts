import AxeBuilder from '@axe-core/playwright';
import { expect, type Page, test } from '@playwright/test';
import { pageReady } from '../helpers/page-ready';

/**
 * Declutter DC3 (3 Dec 2026): the shared "Payments made" card and its
 * "Record a payment made" drawer on the Purchase Work tab, through the
 * design-preview gallery (dc-pm- states in src/app/preview/[state]/pb-states.tsx).
 * Synthetic props and stand-in actions, no Supabase: not evidence of a real
 * journey (the database rules are tests/db/dc-payments-made*.test.ts, the
 * journey tests/e2e/purchase-flow.real.e2e.ts).
 */

const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

const STATES = [
  'dc-pm-purchase-empty',
  'dc-pm-purchase-part-paid',
  'dc-pm-purchase-paid-in-full',
  'dc-pm-purchase-overpaid',
  'dc-pm-purchase-voided',
  'dc-pm-purchase-no-agreed',
  'dc-pm-purchase-switch-off',
  'dc-pm-purchase-not-holder',
  'dc-pm-purchase-load-error',
  'dc-pm-purchase-drawer',
  'dc-pm-purchase-drawer-refused',
  'dc-pm-purchase-package-waiting',
  'dc-pm-purchase-services',
];

async function open(page: Page, state: string) {
  await page.goto(`/preview/${state}`);
  await expect(page.locator('h1')).toHaveCount(1);
  await pageReady(page);
}

async function settled(page: Page) {
  await page.waitForFunction(() => document.getAnimations().every((a) => a.playState !== 'running' || a.effect?.getTiming().iterations === Infinity));
}

async function axe(page: Page): Promise<string[]> {
  await settled(page);
  const r = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
  return r.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`);
}

async function noSidewaysScroll(page: Page, label: string) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  expect(sw, `sideways scroll ${label}`).toBeLessThanOrEqual(cw);
}

/** Visible controls that stick out of the viewport (clipped at 200 % zoom). */
async function clippedControls(page: Page, scope: string): Promise<string[]> {
  return page.evaluate((root) => {
    const width = document.documentElement.clientWidth;
    return [...document.querySelectorAll<HTMLElement>(`${root} button, ${root} a, ${root} input, ${root} select, ${root} textarea, ${root} summary`)]
      .filter((el) => el.offsetParent !== null)
      .filter((el) => {
        for (let p = el.parentElement; p; p = p.parentElement) {
          const o = getComputedStyle(p).overflowX;
          if ((o === 'auto' || o === 'scroll') && p.scrollWidth > p.clientWidth) return false;
        }
        return true;
      })
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.width > 0 && (r.right > width + 1 || r.left < -1);
      })
      .map((el) => `${el.tagName.toLowerCase()}: ${(el.textContent ?? '').trim().slice(0, 40)}`);
  }, scope);
}

/** A paid date two days back (the field refuses a future date in India time). */
function pastDay(): string {
  const d = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

const card = (page: Page) => page.getByRole('region', { name: 'Payments made' });

test.describe('Payments made: every state is accessible at 1280 px, 390 px and 200 % zoom', () => {
  for (const state of STATES) {
    test(`axe clean, one h1, no sideways scroll, nothing clipped: ${state}`, async ({ page }) => {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      await page.setViewportSize({ width: 1280, height: 900 });
      await open(page, state);
      expect(await axe(page), `${state} at 1280`).toEqual([]);
      await page.setViewportSize({ width: 390, height: 844 });
      await open(page, state);
      await noSidewaysScroll(page, `${state} at 390`);
      expect(await axe(page), `${state} at 390`).toEqual([]);
      await page.setViewportSize({ width: 640, height: 900 });
      await open(page, state);
      await page.evaluate(() => {
        document.documentElement.style.fontSize = '200%';
      });
      await noSidewaysScroll(page, `${state} at 200 %`);
      const dialogOpen = (await page.getByRole('dialog').count()) > 0;
      expect(await clippedControls(page, dialogOpen ? '[role="dialog"]' : 'main'), `${state} at 200 %`).toEqual([]);
    });
  }
});

test.describe('Payments made card', () => {
  test('nothing paid: badge, agreed cost from the final rate, still to pay, no empty line, and the holder button', async ({ page }) => {
    await open(page, 'dc-pm-purchase-empty');
    const c = card(page);
    await expect(c).toContainText('Nothing paid yet');
    await expect(c).toContainText('Agreed cost');
    await expect(c).toContainText('₹1,04,000');
    await expect(c).toContainText('Still to pay');
    // The badge says it; the old empty line was removed (fixes-desks, Payments made).
    await expect(c).not.toContainText('No payment recorded yet.');
    await expect(c.getByRole('list', { name: 'Payments made' })).toHaveCount(0);
    await expect(c.getByRole('button', { name: 'Record a payment made' })).toBeEnabled();
    // The Work tab jump links lead to the card.
    await expect(page.getByRole('main').getByRole('link', { name: 'Payments', exact: true })).toHaveAttribute('href', '#work-payments');
  });

  test('part paid: each entry shows amount · how · date, who was paid, the proof and who recorded it', async ({ page }) => {
    await open(page, 'dc-pm-purchase-part-paid');
    const c = card(page);
    await expect(c).toContainText('Part paid');
    await expect(c).toContainText('Total paid');
    const item = c.getByRole('list', { name: 'Payments made' }).getByRole('listitem').first();
    await expect(item).toContainText('₹30,000');
    await expect(item).toContainText('Bank transfer');
    await expect(item).toContainText('Synthetic Fort Retreat (example)');
    await expect(item).toContainText('Recorded by Synthetic Purchase Jodhpur');
    await expect(item.getByRole('link', { name: /^Proof: file/ })).toHaveAttribute('href', /^\/app\/purchase\/files\/payment-made\/[0-9a-f-]{36}$/);
  });

  test('paid in full and paid above the agreed cost read as words, never colour alone', async ({ page }) => {
    await open(page, 'dc-pm-purchase-paid-in-full');
    await expect(card(page)).toContainText('Paid in full');
    // A reference without a file is the proof.
    await expect(card(page)).toContainText('Proof: reference SYNUPI0002');
    await open(page, 'dc-pm-purchase-overpaid');
    await expect(card(page)).toContainText('Paid above the agreed cost');
    await expect(card(page)).toContainText('₹5,000');
  });

  test('a cancelled entry stays in the list, marked with its reason; an open entry can be cancelled with a reason', async ({ page }) => {
    await open(page, 'dc-pm-purchase-voided');
    const c = card(page);
    await expect(c).toContainText('Cancelled');
    await expect(c).toContainText('Reason: Recorded on the wrong service (synthetic).');
    const voidSummary = c.locator('summary', { hasText: 'Cancel this entry' });
    await expect(voidSummary).toHaveCount(1);
    await voidSummary.click();
    const form = c.getByRole('form', { name: /^Cancel this entry:/ });
    await form.getByRole('button', { name: 'Cancel this entry' }).click();
    // Too short: the reason is required (10 to 300 characters) and gets the focus.
    const reason = form.getByLabel('Why is this entry cancelled?');
    await expect(reason).toBeFocused();
    await reason.fill('Entered twice by mistake (synthetic).');
    await form.getByRole('button', { name: 'Cancel this entry' }).click();
    await expect(form.getByRole('status')).toContainText('Entry cancelled.');
  });

  test('no agreed cost yet: "Not known yet" and no "Still to pay"', async ({ page }) => {
    await open(page, 'dc-pm-purchase-no-agreed');
    await expect(card(page)).toContainText('Not known yet');
    await expect(card(page)).not.toContainText('Still to pay');
  });

  test('switch Off: the holder sees the button disabled with one plain line', async ({ page }) => {
    await open(page, 'dc-pm-purchase-switch-off');
    const button = card(page).getByRole('button', { name: 'Record a payment made' });
    await expect(button).toBeDisabled();
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    await expect(button).toHaveAccessibleDescription('Recording payments made is not switched on yet.');
    // Still reachable by keyboard, so the reason is heard; pressing it opens nothing.
    await button.focus();
    await expect(button).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog', { name: 'Record a payment made' })).toHaveCount(0);
  });

  test('not the holder (branch Manager): reads the entries, no button, no cancel', async ({ page }) => {
    await open(page, 'dc-pm-purchase-not-holder');
    const c = card(page);
    await expect(c).toContainText('Part paid');
    await expect(c.getByRole('button', { name: 'Record a payment made' })).toHaveCount(0);
    await expect(c.locator('summary', { hasText: 'Cancel this entry' })).toHaveCount(0);
  });

  test('a failed read says so in one line and is never "nothing paid"', async ({ page }) => {
    await open(page, 'dc-pm-purchase-load-error');
    const c = card(page);
    await expect(c.getByRole('status')).toContainText('Payments made could not be loaded. Reload the page to try again.');
    await expect(c).not.toContainText('Nothing paid yet');
  });

  test('money fence: no selling price, margin, customer payment, approval or funding words', async ({ page }) => {
    for (const state of STATES) {
      await open(page, state);
      const text = (await page.getByRole('main').innerText()).toLowerCase();
      for (const word of ['selling', 'margin', 'customer paid', 'customer money', 'funding', 'approve payment', 'payment request']) {
        expect(text, `${state}: ${word}`).not.toContain(word);
      }
    }
  });

  test('the Deal’s other Purchase services are tabs; the current one is marked', async ({ page }) => {
    await open(page, 'dc-pm-purchase-services');
    const tabs = page.getByRole('navigation', { name: /^Purchase services in/ });
    await expect(tabs.getByRole('link')).toHaveCount(2);
    await expect(tabs.getByRole('link', { name: /Synthetic Fort Retreat, Jaisalmer/ })).toHaveAttribute('aria-current', 'page');
    await expect(tabs.getByRole('link', { name: /Jodhpur to Jaisalmer coach/ })).toContainText('confirmed');
  });
});

test.describe('Record a payment made (drawer)', () => {
  test('keyboard: the button opens the drawer, the first field is reachable, Escape closes it and focus returns', async ({ page }) => {
    await open(page, 'dc-pm-purchase-part-paid');
    const trigger = card(page).getByRole('button', { name: 'Record a payment made' });
    await trigger.focus();
    await page.keyboard.press('Enter');
    const drawer = page.getByRole('dialog', { name: 'Record a payment made' });
    await expect(drawer).toBeVisible();
    await expect(drawer).toContainText('Hotel · SYN-JOD-547');
    await expect(drawer).toContainText('Records a payment already made. The CRM does not send money.');
    await expect(drawer.getByLabel('Paid to')).toHaveValue(/[0-9a-f-]{36}/);
    await expect(drawer).toContainText('Still to pay: ₹74,000');
    await page.keyboard.press('Escape');
    await expect(drawer).toHaveCount(0);
    await expect(trigger).toBeFocused();
  });

  test('pre-checks: missing amount, date, how and proof are marked and the first gets the focus; "₹100" is refused and stays typed', async ({ page }) => {
    await open(page, 'dc-pm-purchase-drawer');
    const drawer = page.getByRole('dialog', { name: 'Record a payment made' });
    await settled(page);
    await drawer.getByRole('button', { name: 'Save payment' }).click();
    const amount = drawer.getByLabel('Amount (₹)');
    await expect(amount).toBeFocused();
    await expect(amount).toHaveAttribute('aria-invalid', 'true');
    await amount.fill('₹100');
    await drawer.getByRole('button', { name: 'Save payment' }).click();
    await expect(amount).toHaveValue('₹100');
    await expect(amount).toHaveAttribute('aria-invalid', 'true');
    await expect(drawer).toContainText('Add a proof file or a payment reference.');
  });

  test('"Someone else" asks for the name; a payment with a reference and no file saves', async ({ page }) => {
    await open(page, 'dc-pm-purchase-drawer');
    const drawer = page.getByRole('dialog', { name: 'Record a payment made' });
    await settled(page);
    await drawer.getByLabel('Paid to').selectOption({ label: 'Someone else (type the name below)' });
    await drawer.getByLabel('Amount (₹)').fill('25000');
    await drawer.getByLabel('Paid on').fill(pastDay());
    await drawer.getByLabel('How it was paid').selectOption({ label: 'UPI' });
    await drawer.getByLabel('Reference').fill('SYNUPI9999');
    await drawer.getByRole('button', { name: 'Save payment' }).click();
    const name = drawer.getByLabel('Name, if not in the list');
    await expect(name).toBeFocused();
    await name.fill('Example Local Driver (synthetic)');
    await drawer.getByRole('button', { name: 'Save payment' }).click();
    await expect(drawer.getByRole('status')).toContainText('Payment recorded.');
  });

  test('a refusal from the database marks its field, keeps what was typed and is announced', async ({ page }) => {
    await open(page, 'dc-pm-purchase-drawer-refused');
    const drawer = page.getByRole('dialog', { name: 'Record a payment made' });
    await settled(page);
    await drawer.getByLabel('Amount (₹)').fill('25000');
    await drawer.getByLabel('Paid on').fill(pastDay());
    await drawer.getByLabel('How it was paid').selectOption({ label: 'Bank transfer' });
    await drawer.getByLabel('Reference').fill('SYNUTR9999');
    await drawer.getByRole('button', { name: 'Save payment' }).click();
    await expect(drawer.getByRole('alert')).toContainText('Enter the date it was paid: today or earlier.');
    await expect(drawer.getByLabel('Paid on')).toHaveAttribute('aria-invalid', 'true');
    await expect(drawer.getByLabel('Amount (₹)')).toHaveValue('25000');
    await expect(drawer.getByLabel('Reference')).toHaveValue('SYNUTR9999');
    expect(await axe(page)).toEqual([]);
  });

  test('a proof file is uploaded first, then the payment is saved', async ({ page }) => {
    await open(page, 'dc-pm-purchase-drawer');
    const drawer = page.getByRole('dialog', { name: 'Record a payment made' });
    await settled(page);
    await drawer.getByLabel('Amount (₹)').fill('10000');
    await drawer.getByLabel('Paid on').fill(pastDay());
    await drawer.getByLabel('How it was paid').selectOption({ label: 'Cheque' });
    await drawer.getByLabel('Proof of payment').setInputFiles({ name: 'synthetic-slip.pdf', mimeType: 'application/pdf', buffer: Buffer.from('%PDF-1.4\n% synthetic payment slip\n%%EOF\n') });
    await drawer.getByRole('button', { name: 'Save payment' }).click();
    await expect(drawer.getByRole('status')).toContainText('Payment recorded.');
  });
});
