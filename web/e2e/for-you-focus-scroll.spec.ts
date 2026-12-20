import { expect, test, type Page } from '@playwright/test';
import { AUTH, MOCK_BASE, boardMode, pair } from './break-room-fixture.js';

/**
 * #791: a live push must not scroll the page back to FOR YOU (owner,
 * 2026-12-20: scrolled to the top, the page jumps back down to the FOR
 * YOU card). Each push re-renders the band and puts the keyboard focus
 * back on the control the owner last clicked; a plain focus() scrolls that
 * control into view, so with BUILD's one page scrollbar the whole page
 * moved on every push. The mock's `busy-rail` board is tall enough to
 * scroll the FOR YOU card out of view at cockpit width.
 */

const OPTION = '#board-owner [data-action-id="notif:mock-n3:option:approve"]';

/** Mark the focused node, push a snapshot, and wait until the focus sits
 * on a new node: the push re-rendered the band and the focus came back. */
async function pushAndWaitForRestore(page: Page): Promise<void> {
  await page.evaluate(() => {
    (document.activeElement as HTMLElement & { gruBeforePush?: true }).gruBeforePush = true;
  });
  const pulse = await page.request.post(`${MOCK_BASE}/__pulse`, { headers: AUTH });
  expect(pulse.ok()).toBe(true);
  await expect.poll(() => page.evaluate(() => {
    const active = document.activeElement as (HTMLElement & { gruBeforePush?: true }) | null;
    return active !== null && active !== document.body && active.gruBeforePush !== true;
  })).toBe(true);
  // One more frame for any scroll the focus asked for.
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
}

test.describe('a live push keeps the page where the owner scrolled it', () => {
  test.beforeEach(async ({ page }) => {
    const reset = await page.request.post(`${MOCK_BASE}/__reset`, { headers: AUTH });
    expect(reset.ok()).toBe(true);
    await boardMode(page, 'busy-rail');
  });

  test.afterEach(async ({ page }) => {
    await boardMode(page, 'default');
  });

  test('at cockpit width, a FOR YOU option that has the focus keeps it through a push, and the page stays at the top', async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await pair(page);
    const option = page.locator(OPTION);
    await expect(option).toBeVisible();
    await option.focus();
    await expect(option).toBeFocused();
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    // The option is out of view at the top, so a focus that scrolls would move the page.
    const below = await option.evaluate((node) => node.getBoundingClientRect().top - document.documentElement.clientHeight);
    expect(below, 'the option sits below the window at the top of the page').toBeGreaterThan(0);
    await pushAndWaitForRestore(page);
    expect(await page.evaluate(() => window.scrollY), 'the push left the page at the top').toBe(0);
    await expect(option).toBeFocused();
  });
});
