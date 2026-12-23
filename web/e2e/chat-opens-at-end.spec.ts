import { expect, test, type Page } from '@playwright/test';
import { AUTH, MOCK_BASE, pair } from './break-room-fixture.js';

/**
 * Switching between BUILD and PLAN loads a page, and each room's chat opens
 * at its last message (#825): the log is never seen part way through its
 * history on the way there. Where the log stands is read frame by frame,
 * from the page's first script on.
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

/** The last line may still settle by less than its own height (a time, a
 * status line). */
const A_LINE = 40;

/** The log rests at its end, and every frame found it at its top (not filled
 * yet) or at an end it had: the history may arrive in two parts, and the log
 * then goes to the end of each. A glide stands at places that never were one. */
async function openedAtEnd(page: Page): Promise<void> {
  await page.waitForFunction(() => (window as unknown as { logSeen: unknown[] }).logSeen.length > 40);
  const seen = await page.evaluate(() => (window as unknown as { logSeen: Seen[] }).logSeen);
  const last = seen.at(-1)!;
  expect(last.end - last.top, 'rests at the last message').toBeLessThanOrEqual(2);
  const ends = seen.map(({ end }) => end);
  const between = new Set(seen.map(({ top }) => top).filter((top) => top > 2 && !ends.some((end) => Math.abs(end - top) <= A_LINE)).map(Math.round));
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

/** A plan whose chat with Margo is taller than the log. */
async function longPlan(page: Page): Promise<void> {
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
}

/** How far a log rests from its end. */
const fromEnd = (page: Page, selector: string): Promise<number> =>
  page.locator(selector).evaluate((log) => log.scrollHeight - log.clientHeight - log.scrollTop);

test('BUILD → PLAN: Margo\'s chat opens at its last message', async ({ page }) => {
  await longPlan(page);
  const plan = page.url();
  await page.goto('/');
  await watchLog(page, '.plan-talk__log');
  await page.goto(plan);
  await expect(page.locator('.plan-talk__msgs .plan-msg--owner', { hasText: 'second' })).toBeAttached();
  await openedAtEnd(page);
});

test('a drawing at the end of Gru\'s chat is in view on a load, though it is read later', async ({ page }) => {
  await pair(page);
  await expect(page.locator('#chat-new')).toBeEnabled();
  await page.locator('#chat-input').fill(`first ${LONG}`);
  await page.locator('#chat-send').click();
  await expect(page.locator('#chat-log .msg--gru', { hasText: 'You said: "first' })).toBeVisible();
  await expect(page.locator('#chat-log .msg--streaming')).toHaveCount(0);
  expect((await page.request.post(`${MOCK_BASE}/__explainer`, { headers: AUTH, data: {} })).ok()).toBe(true);
  await expect(page.locator('#chat-log .gru-card .plan-flow__svg')).toBeVisible();
  await page.reload();
  await expect(page.locator('#chat-log .gru-card .plan-flow__svg')).toBeVisible();
  await expect.poll(() => fromEnd(page, '#chat-log')).toBeLessThanOrEqual(2);
});

test('a picture at the end of Margo\'s chat is in view on a load, though it is read later', async ({ page }) => {
  await longPlan(page);
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 600;
    canvas.height = 500;
    canvas.getContext('2d')!.fillRect(0, 0, 600, 500);
    return canvas.toDataURL('image/png').split(',')[1]!;
  });
  await page.locator('#plan-compose input[type="file"]').setInputFiles({ name: 'shelf.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64') });
  await page.locator('#plan-input').fill('The shelf');
  await page.locator('#plan-send').click();
  const picture = page.locator('.plan-msg__media-img');
  await expect(picture).toBeVisible();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await page.reload();
  await expect(picture).toBeVisible();
  await expect.poll(() => picture.evaluate((image: HTMLImageElement) => image.naturalHeight)).toBe(500);
  await expect.poll(() => fromEnd(page, '.plan-talk__log')).toBeLessThanOrEqual(2);
});

test('a message of several lines still glides into Margo\'s chat, though sending it shrinks the box it was typed in', async ({ page }) => {
  await longPlan(page);
  await expect.poll(() => fromEnd(page, '.plan-talk__log')).toBeLessThanOrEqual(2);
  await page.locator('#plan-input').fill('one\ntwo\nthree\nfour\nfive');
  await expect.poll(() => fromEnd(page, '.plan-talk__log')).toBeLessThanOrEqual(2);
  await page.evaluate(() => {
    const log = document.querySelector('.plan-talk__log')!;
    const tops = new Set<number>();
    (window as unknown as { tops: Set<number> }).tops = tops;
    const look = (): void => { tops.add(Math.round(log.scrollTop)); requestAnimationFrame(look); };
    look();
  });
  await page.locator('#plan-send').click();
  await expect(page.locator('.plan-talk__msgs .plan-msg--owner', { hasText: 'five' })).toBeVisible();
  await expect.poll(() => fromEnd(page, '.plan-talk__log')).toBeLessThanOrEqual(2);
  // A jump has a place or two; a glide has one for nearly every frame.
  expect(await page.evaluate(() => (window as unknown as { tops: Set<number> }).tops.size)).toBeGreaterThan(5);
});
