import { expect, test, type Page } from '@playwright/test';
import { AUTH, MOCK_BASE, pair } from './break-room-fixture.js';

/**
 * Switching between BUILD and PLAN loads a page, and each room's chat opens
 * at its last message (#825): the log is never seen part way through its
 * history on the way there. Where the log stands is read
 * frame by frame, from the page's first script on.
 */

/** Taller than the chat, and one word to the mock, which echoes word by word. */
const LONG = Array.from({ length: 700 }, (_, at) => `word${at}`).join('-');

interface Seen { readonly top: number; readonly end: number }

/** Keeps where the log stands in every frame once its history overflows it. */
async function watchLog(page: Page, selector: string): Promise<void> {
  await page.addInitScript((css) => {
    const seen: { top: number; end: number }[] = [];
    (window as unknown as { logSeen: typeof seen }).logSeen = seen;
    const look = (): void => {
      const log = document.querySelector(css);
      if (log !== null && log.clientHeight > 0 && log.scrollHeight > log.clientHeight * 2) {
        seen.push({ top: log.scrollTop, end: log.scrollHeight - log.clientHeight });
      }
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
  }, selector);
}

/** The last line may still settle by its own height as the page's font and
 * the message's time arrive; a glide passes places far above that. */
const A_LINE = 40;

/** The log rests at its end, and no frame found it between its top and there. */
async function openedAtEnd(page: Page): Promise<void> {
  await page.waitForFunction(() => (window as unknown as { logSeen: unknown[] }).logSeen.length > 40);
  const seen = await page.evaluate(() => (window as unknown as { logSeen: Seen[] }).logSeen);
  const last = seen.at(-1)!;
  expect(last.end - last.top, 'rests at the last message').toBeLessThanOrEqual(2);
  const between = new Set(seen.filter(({ top, end }) => top > 2 && end - top > A_LINE).map(({ top }) => Math.round(top)));
  expect([...between], 'places passed on the way').toEqual([]);
}

test.beforeEach(async ({ page }) => {
  expect((await page.request.post(`${MOCK_BASE}/__reset`, { headers: AUTH })).ok()).toBe(true);
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('PLAN → BUILD: Gru\'s chat opens at its last message', async ({ page }) => {
  await pair(page);
  await expect(page.locator('#chat-new')).toBeEnabled();
  for (const name of ['first', 'second', 'third']) {
    await page.locator('#chat-input').fill(`${name} ${LONG}`);
    await page.locator('#chat-send').click();
    await expect(page.locator('#chat-log .msg--gru', { hasText: `You said: "${name}` })).toBeVisible();
  }
  await expect(page.locator('#chat-log .msg--streaming')).toHaveCount(0);
  await page.locator('.room-tabs__tab[data-room="plan"]').click();
  await expect(page).toHaveURL(/\/plan/u);
  await watchLog(page, '#chat-log');
  await page.locator('.room-tabs__tab[data-room="build"]').click();
  await expect(page.locator('#chat-log .msg--user', { hasText: 'third' })).toBeVisible();
  await openedAtEnd(page);
});

test('BUILD → PLAN: Margo\'s chat opens at its last message', async ({ page }) => {
  await pair(page);
  await page.goto('/plan');
  await page.locator('#plan-new-name').fill('Pantry');
  await page.locator('#plan-new-start').click();
  await expect(page).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  for (const name of ['first', 'second']) {
    await page.locator('#plan-input').fill(`${name} ${LONG}`);
    await page.locator('#plan-send').click();
    await expect(page.locator('.plan-talk__msgs .plan-msg--owner', { hasText: name })).toBeVisible();
    await expect(page.locator('#plan-turn')).toHaveText('ready');
  }
  const plan = page.url();
  await page.goto('/');
  await watchLog(page, '.plan-talk__log');
  await page.goto(plan);
  await expect(page.locator('.plan-talk__msgs .plan-msg--owner', { hasText: 'second' })).toBeAttached();
  await openedAtEnd(page);
});
