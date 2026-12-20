import { expect, test } from '@playwright/test';
import { ADAGE, AUTH, MOCK_BASE, boardMode, fakeGiphy, pair } from './break-room-fixture.js';

/**
 * The Break Room's daily card in a real browser (owner rulings
 * 2026-12-19): the mock's `break-room` board mode carries a lesson, its
 * daily card and a placeholder GIPHY key; GIPHY is routed here, so no call
 * ever leaves the machine. The card shows the adage with Gru's byline; the
 * lesson, word for word, and its chapter sit behind "Read the lesson"; the
 * GIF search walks the card's moods and stops at the first with a GIF.
 */

test.describe('Break Room daily card', () => {
  test.beforeEach(async ({ page }) => {
    const reset = await page.request.post(`${MOCK_BASE}/__reset`, { headers: AUTH });
    expect(reset.ok()).toBe(true);
    await boardMode(page, 'break-room');
  });

  test.afterEach(async ({ page }) => {
    await boardMode(page, 'default');
  });

  test('shows the adage, keeps the lesson one click away, and finds the GIF on the second mood', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    const calls = await fakeGiphy(page);
    await pair(page);
    const card = page.locator('#board-break-room');
    await expect(card.locator('.break-room__lesson')).toHaveText(`“${ADAGE}”`);
    await expect(card.locator('.break-room__byline')).toHaveText('— Gru');
    const more = card.locator('details.break-room__more');
    await expect(more.locator('.break-room__more-text')).toBeHidden();
    await more.locator('summary').click();
    await expect(more.locator('.break-room__more-text')).toContainText('When the provider quota wall answers 429');
    await expect(more.locator('.break-room__source')).toHaveText('Book of Lessons · Review lane operations');
    await expect(card.locator('video.break-room__gif')).toHaveCount(1);
    await expect(card.locator('.break-room__attribution')).toHaveText('Powered by GIPHY');
    await expect(card.locator('.break-room__credit')).toHaveText('Waiting Minions GIF · Fake Studio');
    expect(calls.map((call) => call.q)).toEqual(['minions oops', 'minions waiting']);
    for (const call of calls) {
      expect(call).toMatchObject({ limit: '1', key: 'mock-giphy-key', fields: 'title,url,user,images' });
      // The board's address never goes to GIPHY.
      expect(call.referer).toBeUndefined();
    }
    await card.screenshot({ path: testInfo.outputPath('break-room-card.png') });
    // A reload the same day asks once, at the mood that had the GIF.
    await page.reload();
    await expect(page.locator('#board-view')).toBeVisible();
    await expect(card.locator('video.break-room__gif')).toHaveCount(1);
    expect(calls.map((call) => call.q)).toEqual(['minions oops', 'minions waiting', 'minions waiting']);
  });

  test('under reduced motion the GIF is its still, and the adage still reads on a phone', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await fakeGiphy(page);
    await pair(page);
    const card = page.locator('#board-break-room');
    await card.scrollIntoViewIfNeeded();
    await expect(card.locator('.break-room__lesson')).toHaveText(`“${ADAGE}”`);
    await expect(card.locator('video')).toHaveCount(0);
    await expect(card.locator('img.break-room__gif')).toHaveAttribute('src', 'https://media.giphy.com/media/fake/200_s.gif');
    const overflow = await card.evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(overflow).toBeLessThanOrEqual(0);
    await card.screenshot({ path: testInfo.outputPath('break-room-card-phone.png') });
  });
});
