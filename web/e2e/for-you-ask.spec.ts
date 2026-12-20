import { expect, test, type Page } from '@playwright/test';
import { AUTH, MOCK_BASE, pair } from './break-room-fixture.js';

/**
 * FOR YOU "Add context or ask" on BUILD (owner 2026-12-20): PLAN's box on a
 * decision card, in a real browser against the mock. The mock's own board
 * carries the merge decision `mock-n3`, so the chat socket resolves the card
 * from its id as the service does; the decision POST is routed here (the
 * mock records no decisions).
 */

const CARD = '#board-owner [data-notification-id="mock-n3"]';

async function ready(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  await expect(page.locator(CARD)).toBeVisible();
  // The chat is connected and caught up (its controls come alive then).
  await expect(page.locator('#chat-new')).toBeEnabled();
}

async function openBox(page: Page): Promise<void> {
  const toggle = page.locator(`${CARD} .board-ask__toggle`);
  await toggle.scrollIntoViewIfNeeded();
  await expect(toggle).toHaveText('💬 Add context or ask');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator(`${CARD} .board-ask__box`)).toBeFocused();
}

test.describe('FOR YOU: Add context or ask', () => {
  test.beforeEach(async ({ page }) => {
    const reset = await page.request.post(`${MOCK_BASE}/__reset`, { headers: AUTH });
    expect(reset.ok()).toBe(true);
  });

  test('a note goes with the option pressed, and the answered card shows it', async ({ page }) => {
    const pageErrors: Error[] = [];
    page.on('pageerror', (error) => pageErrors.push(error));
    const posts: Record<string, unknown>[] = [];
    await page.route('**/api/notifications/*/decision', async (route) => {
      if (route.request().method() !== 'POST') return route.fallback();
      const body = route.request().postDataJSON() as Record<string, unknown>;
      posts.push(body);
      const board = await (await page.request.get(`${MOCK_BASE}/api/board`, { headers: AUTH })).json() as { notifications: Record<string, unknown>[] };
      const row = board.notifications.find((candidate) => candidate.id === 'mock-n3')!;
      return route.fulfill({ json: { ...row, decidedAt: new Date().toISOString(), decidedBy: 'web', decidedOption: body.optionId, decidedNote: body.note ?? null } });
    });
    await ready(page);
    await openBox(page);
    await page.keyboard.type('  Only after Friday’s demo  ');
    // Escape closes the box and keeps the words; the toggle says they go along.
    await page.keyboard.press('Escape');
    const toggle = page.locator(`${CARD} .board-ask__toggle`);
    await expect(toggle).toHaveText('💬 Note added');
    await expect(toggle).toBeFocused();
    await page.locator(`${CARD} [data-action-id="notif:mock-n3:option:keep"]`).click();
    await expect(page.locator(`${CARD} .board-notification__decided-note`)).toHaveText('Your note: Only after Friday’s demo');
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ optionId: 'keep', note: 'Only after Friday’s demo' });
    expect(pageErrors).toEqual([]);
  });

  test('Ask Gru first: the chat shows the words with the card named, and the card stays open', async ({ page }) => {
    const decisions: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/decision')) decisions.push(request.url());
    });
    await ready(page);
    await openBox(page);
    await page.keyboard.type('Is the retry path covered by tests?');
    await page.locator(`${CARD} .board-ask__send`).click();
    const bubble = page.locator('#chat-log .msg--user', { hasText: 'Is the retry path covered by tests?' });
    await expect(bubble).toBeVisible();
    await expect(bubble.locator('.about-chip')).toHaveText('🔔About: Merge the payment retry fix?');
    // Gru's turn starts as for a typed message.
    await expect(page.locator('#chat-log .msg--gru', { hasText: 'Is the retry path covered by tests?' })).toBeVisible();
    // The question does not answer the card: the options are live and the card says when.
    await expect(page.locator(`${CARD} [data-action-id="notif:mock-n3:option:approve"]`)).toBeEnabled();
    await expect(page.locator(`${CARD} .board-ask__status`)).toHaveText(/^You asked Gru at \d{1,2}:\d{2}.*\. The answer is in the chat\.$/u);
    await expect(page.locator(`${CARD} .board-ask__toggle`)).toHaveText('💬 Add context or ask');
    expect(decisions).toEqual([]);
  });

  test('a draft keeps its words, caret and focus across a snapshot push, and the page does not scroll', async ({ page }) => {
    await ready(page);
    await openBox(page);
    const box = page.locator(`${CARD} .board-ask__box`);
    await page.keyboard.type('Only after the demo on Friday');
    await box.evaluate((node: HTMLTextAreaElement) => {
      // Scrolled away from the top, so a jump would show.
      node.scrollIntoView({ block: 'center' });
      node.setSelectionRange(5, 10);
      node.dataset.before = 'push';
    });
    const scrolls = (): Promise<number[]> => box.evaluate((node) => {
      const at = [window.scrollY];
      for (let parent = node.parentElement; parent !== null; parent = parent.parentElement) at.push(parent.scrollTop);
      return at;
    });
    const before = await scrolls();
    expect(before.some((top) => top > 0), `scrolled before the push: ${before.join(',')}`).toBe(true);
    const pulse = await page.request.post(`${MOCK_BASE}/__pulse`, { headers: AUTH });
    expect(pulse.ok()).toBe(true);
    // The push rebuilt the band: a new box, the same words, caret and focus.
    await expect(page.locator(`${CARD} .board-ask__box[data-before]`)).toHaveCount(0);
    await expect(box).toHaveValue('Only after the demo on Friday');
    await expect(box).toBeFocused();
    expect(await box.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd])).toEqual([5, 10]);
    expect(await scrolls()).toEqual(before);
    // Typing carries on where the caret was.
    await page.keyboard.type('X');
    await expect(box).toHaveValue('Only X the demo on Friday');
  });
});
