import { writeFileSync } from 'node:fs';
import { expect, test, type Page, type Route } from '@playwright/test';
import { settleTransitions } from './settle-transitions.js';

/**
 * The Break Room's daily card in a real browser (owner rulings
 * 2026-12-19): the mock's `break-room` board mode carries a lesson, its
 * daily card and a placeholder GIPHY key; GIPHY is routed here, so no call
 * ever leaves the machine. The card shows the adage with Gru's byline; the
 * lesson, word for word, and its chapter sit behind "Read the lesson"; the
 * GIF search walks the card's moods and stops at the first with a GIF.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';
const AUTH = { authorization: `Bearer ${MOCK_TOKEN}` };
const ADAGE = 'Knocking harder will not open a door that is locked until morning.';

/** A 1×1 transparent PNG for every routed media file. */
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');

interface GiphyCall {
  readonly q: string | null;
  readonly limit: string | null;
  readonly key: string | null;
  readonly fields: string | null;
  readonly referer: string | undefined;
}

/** Route every GIPHY host: the search answers per mood, media is a pixel. */
async function fakeGiphy(page: Page): Promise<GiphyCall[]> {
  const calls: GiphyCall[] = [];
  await page.route(/^https:\/\/([a-z0-9-]+\.)*giphy\.com\//u, async (route: Route) => {
    const url = new URL(route.request().url());
    if (url.hostname === 'api.giphy.com') {
      const q = url.searchParams.get('q');
      calls.push({
        q,
        limit: url.searchParams.get('limit'),
        key: url.searchParams.get('api_key'),
        fields: url.searchParams.get('fields'),
        referer: route.request().headers()['referer'],
      });
      const data = q === 'minions waiting'
        ? [{
            title: 'Waiting Minions GIF',
            url: 'https://giphy.com/gifs/minions-waiting-fake',
            user: { display_name: 'Fake Studio' },
            images: {
              fixed_height: { mp4: 'https://media.giphy.com/media/fake/200.mp4', url: 'https://media.giphy.com/media/fake/200.gif' },
              fixed_height_still: { url: 'https://media.giphy.com/media/fake/200_s.gif' },
            },
          }]
        : [];
      await route.fulfill({ json: { data, meta: { status: 200 } } });
      return;
    }
    if (url.pathname.endsWith('.mp4')) {
      await route.fulfill({ status: 404, body: '' });
      return;
    }
    await route.fulfill({ status: 200, contentType: 'image/png', body: PIXEL });
  });
  return calls;
}

async function boardMode(page: Page, mode: 'default' | 'break-room'): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}/__board-mode`, { headers: AUTH, data: { mode } });
  expect(response.ok(), `board mode ${mode} accepted`).toBe(true);
}

async function pair(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#board-view')).toBeVisible();
}

/** The Break Room card at the crew rail's end, at 1440x900 and 2000x1240,
 * light and dark, with the page at its top (the sticky rail reaches the
 * window's foot) and at its end: its edge keeps 8px clear of the Gru
 * button, its GIF and GIPHY credit are never under it, and the rail
 * scrolls as a whole. `ready` checks what the case adds (a banner). */
async function fabClearOfTheCard(page: Page, shot: (name: string) => string, prefix: string, ready: () => Promise<void> = async () => undefined): Promise<void> {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await fakeGiphy(page);
  await pair(page);
  const card = page.locator('#board-break-room');
  await expect(card.locator('.break-room__credit')).toHaveText('Waiting Minions GIF · Fake Studio');
  const fab = page.locator('#gru-fab');
  await expect(fab).toBeVisible();
  await ready();
  const rail = page.locator('#agents-rail');
  // A rail as long as a busy install's: every crew row shown and the lesson
  // open, above ten repositories, so it scrolls even on a tall window.
  await page.locator('#board-agents [data-section="crew-all"]').dispatchEvent('click');
  await expect(page.locator('#board-agents [data-section="crew-all"]')).toHaveText('Show fewer');
  await card.locator('details.break-room__more summary').click();
  await expect(card.locator('.break-room__more-text')).toBeVisible();
  // The measured boxes, kept beside the shots for a reviewer to read.
  const measured: Record<string, unknown>[] = [];
  for (const size of [{ width: 1440, height: 900 }, { width: 2000, height: 1240 }]) {
    await page.setViewportSize(size);
    for (const theme of ['light', 'dark'] as const) {
      if ((await page.locator('html').getAttribute('class') ?? '').includes('dark') !== (theme === 'dark')) await page.locator('#theme-toggle').click();
      if (theme === 'dark') await expect(page.locator('html')).toHaveClass(/dark/u);
      else await expect(page.locator('html')).not.toHaveClass(/dark/u);
      for (const pageAt of ['top', 'end'] as const) {
        await page.evaluate((at) => window.scrollTo(0, at === 'top' ? 0 : document.documentElement.scrollHeight), pageAt);
        await expect.poll(() => rail.evaluate((node) => {
          node.scrollTop = node.scrollHeight;
          return JSON.stringify({ scrolls: node.scrollHeight > node.clientHeight, atEnd: Math.ceil(node.scrollTop + node.clientHeight) >= node.scrollHeight });
        })).toBe(JSON.stringify({ scrolls: true, atEnd: true }));
        await settleTransitions(page);
        await ready();
        const where = `${size.width}x${size.height} ${theme}, page at its ${pageAt}`;
        // A rail taller than its window scrolls as a whole: the CREW tabs
        // and the crew list keep their height, never squeezed to nothing.
        const kept = await rail.evaluate((node) => {
          const tabs = node.querySelector('.agents-rail__tabs')!.getBoundingClientRect().height;
          const crew = node.querySelector<HTMLElement>('#board-agents')!;
          return { tabs: tabs >= 28, crewWhole: crew.clientHeight > 0 && crew.scrollHeight - crew.clientHeight <= 1 };
        });
        expect(kept, `rail rows at ${where}`).toEqual({ tabs: true, crewWhole: true });
        const button = (await fab.boundingBox())!;
        const railBox = (await rail.boundingBox())!;
        const banners = await page.locator('#banners').boundingBox();
        measured.push({
          where, button, rail: railBox, banners,
          card: await card.locator('.break-room__card').boundingBox(),
          gif: await card.locator('.break-room__frame').boundingBox(),
          credit: await card.locator('.break-room__foot').boundingBox(),
        });
        // The card's own edge keeps 8px clear of the button; its GIF and
        // credit line are never under it.
        for (const [part, clear] of [['.break-room__card', 8], ['.break-room__frame', 0], ['.break-room__foot', 0]] as const) {
          const box = (await card.locator(part).boundingBox())!;
          const overlaps = box.x < button.x + button.width + clear && button.x - clear < box.x + box.width
            && box.y < button.y + button.height + clear && button.y - clear < box.y + box.height;
          expect(overlaps, `${part} under the Gru button at ${where}: ${JSON.stringify({ box, button, rail: railBox })}`).toBe(false);
          // Readable: inside the rail's own window and the screen, never cut off.
          expect(box.y + box.height, `${part} inside the rail at ${where}`).toBeLessThanOrEqual(railBox.y + railBox.height + 0.5);
          expect(box.y + box.height, `${part} on screen at ${where}`).toBeLessThanOrEqual(size.height);
        }
        await page.screenshot({ path: shot(`${prefix}-${size.width}-${theme}-page-${pageAt}.png`) });
      }
    }
  }
  writeFileSync(shot(`${prefix}-boxes.json`), `${JSON.stringify(measured, null, 1)}\n`);
}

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

  test('the Gru button never covers the GIF or its GIPHY credit with the crew rail scrolled to its end, at 1440x900 and 2000x1240, light and dark', async ({ page }, testInfo) => {
    await fabClearOfTheCard(page, testInfo.outputPath.bind(testInfo), 'break-room-fab');
  });

  test('with a banner above the console (the chat still connecting) the rail\'s foot still clears the Gru button at the page\'s top, at 1440x900 and 2000x1240, light and dark', async ({ page }, testInfo) => {
    // The chat socket opens and is never answered: "Connecting to Gru…"
    // stays above the console. The board's own socket is untouched.
    await page.routeWebSocket((url) => url.pathname === '/ws', () => { /* never answered */ });
    await fabClearOfTheCard(page, testInfo.outputPath.bind(testInfo), 'break-room-fab-banner', async () => {
      await expect(page.locator('#banners .banner')).toHaveText(['ℹ️Connecting to Gru…']);
    });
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
