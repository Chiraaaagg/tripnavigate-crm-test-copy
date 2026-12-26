import { expect, test, type Page } from '@playwright/test';
import { LOCAL_NETWORK_ACCESS_OFF } from '../helpers/production-style-policy';
import { accessibilitySuite, open } from './b11-helpers';
import { waitForHydration } from './hydration';

/**
 * Payment approval batch, item 24 (owner, 16 December 2026; contract batch 3
 * section 8.5), gallery part: on the Flight Work tab the fare payment is
 * recorded inside "Finish this flight" ("Ticket details" and "Fare payment"
 * side by side from lg, stacked below), and the fare breakup is one folded
 * line "Fare breakup and supplier invoices". Screens only: the existing
 * flight-ws- states (src/app/preview/[state]/flight-states.tsx).
 */

test.use(LOCAL_NETWORK_ACCESS_OFF);

const STATES = ['flight-ws-work', 'flight-ws-tickets', 'flight-ws-ready', 'flight-ws-done'];

async function openReady(page: Page, state: string) {
  await open(page, state);
  await waitForHydration(page);
}

accessibilitySuite('PA Flight finish: accessibility', STATES);

test.describe('PA Flight finish (item 24)', () => {
  test('Finish holds Ticket details and Fare payment side by side at 1440, stacked at 390', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await openReady(page, 'flight-ws-ready');
    const finish = page.locator('#finish');
    const tickets = finish.getByRole('heading', { level: 3, name: 'Ticket details' });
    const fare = finish.getByRole('heading', { level: 3, name: 'Fare payment' });
    await expect(tickets).toBeVisible();
    await expect(fare).toBeVisible();
    const a = (await tickets.boundingBox())!;
    const b = (await fare.boundingBox())!;
    expect(Math.abs(a.y - b.y)).toBeLessThan(8);
    expect(b.x).toBeGreaterThan(a.x);
    // "Mark flight done" sits below both columns.
    const done = (await finish.getByRole('button', { name: 'Mark flight done' }).boundingBox())!;
    expect(done.y).toBeGreaterThan(Math.max(a.y, b.y));
    // No separate "Payments made" card any more.
    await expect(page.getByRole('region', { name: 'Payments made' })).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await openReady(page, 'flight-ws-ready');
    const t = (await page.locator('#finish').getByRole('heading', { name: 'Ticket details' }).boundingBox())!;
    const f = (await page.locator('#finish').getByRole('heading', { name: 'Fare payment' }).boundingBox())!;
    expect(f.y).toBeGreaterThan(t.y);
  });

  test('the fare breakup is one folded line before Finish; it opens on press', async ({ page }) => {
    await openReady(page, 'flight-ws-ready');
    const fold = page.locator('details#step-payment');
    await expect(fold).not.toHaveAttribute('open', '');
    await expect(fold.locator('summary')).toContainText('Fare breakup and supplier invoices');
    await fold.locator('summary').click();
    await expect(fold).toHaveAttribute('open', '');
    await expect(fold.locator('#cost-payment')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Cost and payment' })).toHaveCount(0);
  });

  test('"fare payment" in Still to do jumps to the Fare payment column', async ({ page }) => {
    await openReady(page, 'flight-ws-tickets');
    const line = page.locator('#finish').getByText(/^Still to do:/);
    const fare = line.getByRole('link', { name: 'fare payment', exact: true });
    await expect(fare).toHaveAttribute('href', '#payments');
    await fare.click();
    await expect(page.locator('#finish #payments')).toBeFocused();
    await expect(page.locator('#finish #payments').getByRole('button', { name: 'Record a payment made' })).toBeVisible();
  });

  test('the Payments step of the tracker jumps to the Fare payment column', async ({ page }) => {
    await openReady(page, 'flight-ws-work');
    const nav = page.getByRole('navigation', { name: 'Flight steps on this page' });
    await expect(nav.getByRole('link', { name: /^Payments/ })).toHaveAttribute('href', '#payments');
  });
});
