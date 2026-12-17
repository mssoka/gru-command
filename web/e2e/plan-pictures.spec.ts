import { expect, test, type Page } from '@playwright/test';

/**
 * Margo's pictures (#693 phase 5, docs/PLAN-ROOM.md "Pictures") against the
 * mock's plan routes (web/mock/plans.ts, `/__plan-pictures`): three screens
 * under her reply and under "What this is" as a flip-through, a card whose
 * options each have one, the large view, a screen reader's words, the
 * theme, and motion only when asked for.
 *
 * The second lock: a drawing GC's reader would refuse (a script, an event
 * handler, a stylesheet, an image and a frame from elsewhere) served as it
 * is, without GC's sandbox header, runs nothing and loads nothing on the
 * page. The same text put into the page as markup does load: the watch
 * would see it.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';

async function control(page: Page, route: string): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}${route}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(response.status(), route).toBe(200);
}

/** A plan with her first Blueprint (Pantry Pal) and her reply in. */
async function planWithBlueprint(page: Page): Promise<void> {
  await page.goto('/');
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#chat-view')).toBeVisible();
  await page.goto('/plan');
  await page.locator('#plan-new-name').fill('Pantry Pal');
  await page.locator('#plan-new-start').click();
  await expect(page).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(1);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
}

/** Once the pictures are in, a reload reads them. */
async function withPictures(page: Page, route = '/__plan-pictures'): Promise<void> {
  await planWithBlueprint(page);
  await control(page, route);
  await page.reload();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
}

test.beforeEach(async ({ page }) => {
  await page.request.post(`${MOCK_BASE}/__reset`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
});

test('her reply shows three screens as a flip-through a screen reader hears in words', async ({ page }) => {
  await withPictures(page);
  const reply = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'three screens' });
  const figure = reply.locator('.plan-fig');
  const image = figure.locator('img.plan-fig__img');
  await expect(image).toHaveAttribute('alt', 'Pantry Pal: the shared list');
  await expect(image).toHaveJSProperty('complete', true);
  expect(await image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
  expect(await image.getAttribute('src')).toMatch(/^data:image\/svg\+xml;base64,/u);
  // Her words, then the drawing's own, in reading order.
  const described = await image.evaluate((node) => document.getElementById(node.getAttribute('aria-describedby') ?? '')?.textContent ?? '');
  expect(described).toMatch(/^The home screen both phones share\./u);
  expect(described).toContain('The screen says: Our pantry. Shared with Sam · updated just now. RUNNING LOW. Oat milk · 1 left.');
  await expect(figure.locator('.plan-fig__title')).toHaveText('Pantry Pal: the shared list');
  await expect(figure.locator('.plan-fig__count')).toHaveText('1 of 3');
  const back = figure.getByRole('button', { name: '‹ Back' });
  const next = figure.getByRole('button', { name: 'Next ›' });
  await expect(back).toBeDisabled();
  await next.click();
  await expect(figure.locator('.plan-fig__count')).toHaveText('2 of 3');
  await expect(figure.locator('img.plan-fig__img')).toHaveAttribute('alt', 'Pantry Pal: the first time');
  await expect(figure.locator('.plan-fig__status')).toHaveText('Picture 2 of 3: Pantry Pal: the first time');
  await figure.getByRole('button', { name: 'Next ›' }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(figure.locator('.plan-fig__count')).toHaveText('3 of 3');
  await expect(figure.getByRole('button', { name: 'Next ›' })).toBeDisabled();
});

test('nothing moves until Play is pressed, and under reduced motion a flip does not slide', async ({ page }) => {
  await withPictures(page);
  const figure = page.locator('#plan-log .plan-msg--planner .plan-fig').first();
  await expect(figure.locator('.plan-fig__count')).toHaveText('1 of 3');
  await page.waitForTimeout(3_000);
  await expect(figure.locator('.plan-fig__count')).toHaveText('1 of 3');
  await figure.getByRole('button', { name: 'Play' }).click();
  await expect(figure.getByRole('button', { name: 'Pause' })).toHaveAttribute('aria-pressed', 'true');
  await expect(figure.locator('.plan-fig__count')).toHaveText('2 of 3', { timeout: 5_000 });
  await figure.getByRole('button', { name: 'Pause' }).click();
  await expect(figure.getByRole('button', { name: 'Play' })).toHaveAttribute('aria-pressed', 'false');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await figure.getByRole('button', { name: 'Next ›' }).click();
  await expect(figure.locator('.plan-fig__count')).toHaveText('3 of 3');
  const image = figure.locator('img.plan-fig__img');
  await expect(image).toHaveAttribute('alt', 'Pantry Pal: scanning an item');
  expect(await image.evaluate((node) => node.getAnimations().length)).toBe(0);
});

test('a section shows its screens, a card its options side by side, and Larger opens them big', async ({ page }) => {
  await withPictures(page);
  const section = page.locator('.plan-bp__block[data-block="what"]');
  await expect(section.locator('.plan-fig[data-place="section:what"] img')).toHaveAttribute('alt', 'Pantry Pal: the shared list');

  const figure = section.locator('.plan-fig[data-place="section:what"]');
  await figure.getByRole('button', { name: 'Larger' }).click();
  const dialog = page.getByRole('dialog', { name: 'What this is' });
  await expect(dialog).toBeVisible();
  const large = dialog.locator('img.plan-fig__img');
  await expect(large).toHaveAttribute('alt', 'Pantry Pal: the shared list');
  expect(await large.evaluate((node) => node.getBoundingClientRect().height)).toBeGreaterThan(
    await figure.locator('img').evaluate((node) => node.getBoundingClientRect().height),
  );
  await expect(dialog.locator('.plan-fig-large__words')).toContainText('The screen says: Our pantry.');
  await page.keyboard.press('ArrowRight');
  await expect(dialog.locator('img.plan-fig__img')).toHaveAttribute('alt', 'Pantry Pal: the first time');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  // The figure is where the large view left it.
  await expect(figure.locator('.plan-fig__count')).toHaveText('2 of 3');

  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.locator('#plan-deck-open').click();
  const layer = page.locator('#plan-deck-layer');
  const card = layer.locator('.plan-deck__card[data-key="list-layout"]');
  // Her first two cards come first: parked, they come round again later.
  // Each Park waits until its card has flown and the next is alone on the
  // table, so the one wanted is never parked too.
  const alone = layer.locator('.plan-deck__card');
  await expect(alone).toHaveCount(1);
  for (let step = 0; step < 4 && !(await card.isVisible()); step += 1) {
    const parking = await alone.locator('.plan-deck__question').textContent();
    await layer.getByRole('button', { name: 'Park it' }).click();
    await expect(layer.getByRole('status').filter({ hasText: `Parked: ${parking}` })).toHaveCount(1);
    await expect(alone).toHaveCount(1);
  }
  await expect(card).toBeVisible();
  // The picture is the choice: one tile an option, its picture inside.
  const options = card.locator('.plan-deck__tiles--pictures .plan-deck__ptile');
  await expect(options).toHaveCount(2);
  const tiles = card.getByRole('radio');
  await expect(tiles).toHaveCount(2);
  await expect(tiles.nth(1)).toHaveAccessibleName(/^Tiles/u);
  await expect(tiles.nth(1)).toHaveAccessibleDescription(/^The pantry as tiles\. .*The screen says: Our pantry/u);
  await expect(options.nth(1).locator('.plan-deck__tile img')).toBeVisible();
  const [left, right] = await Promise.all([options.nth(0).boundingBox(), options.nth(1).boundingBox()]);
  expect(Math.abs(left!.y - right!.y)).toBeLessThan(2);
  expect(right!.x).toBeGreaterThan(left!.x + left!.width - 1);
  // A tap on the picture picks it; the picked tile is yellow around it.
  await options.nth(1).locator('img').click();
  await expect(tiles.nth(1)).toHaveAttribute('aria-checked', 'true');
  await expect(tiles.nth(0)).toHaveAttribute('aria-checked', 'false');
  // Larger opens it, and picks nothing.
  await options.nth(0).getByRole('button', { name: 'Larger: A list' }).click();
  const option = page.getByRole('dialog', { name: 'A list' });
  await expect(option.locator('img.plan-fig__img')).toHaveAttribute('alt', 'The pantry as a list');
  await page.keyboard.press('Escape');
  await expect(tiles.nth(1)).toHaveAttribute('aria-checked', 'true');
});

test('a drawing is fetched again in the dark theme', async ({ page }) => {
  await withPictures(page);
  const image = page.locator('#plan-log .plan-msg--planner .plan-fig img').first();
  const before = await image.getAttribute('src');
  const dark = page.waitForRequest((request) => /\/pictures\/pantry-home\/1\?theme=dark$/u.test(request.url()));
  await page.locator('#theme-toggle').click();
  await dark;
  await expect.poll(() => image.getAttribute('src')).not.toBe(before);
  await expect(image).toHaveJSProperty('complete', true);
});

test('a drawing that tries to run and load things is shown as a picture, and does neither', async ({ page }) => {
  const beacons: string[] = [];
  const allBeacons: string[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/__picture-beacon/')) beacons.push(request.url());
  });
  page.context().on('request', (request) => {
    if (request.url().includes('/__picture-beacon/')) allBeacons.push(request.url());
  });
  await withPictures(page, '/__plan-pictures-hostile');
  const image = page.locator('#plan-log .plan-msg--planner .plan-fig img').first();
  await expect(image).toHaveAttribute('alt', 'A drawing that tries everything');
  await expect(image).toHaveJSProperty('complete', true);
  expect(await image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => (window as { __pictureRan?: string }).__pictureRan ?? null)).toBeNull();
  expect(beacons).toEqual([]);

  // The drawing's address opened as a page, by hand and from the page:
  // nothing of the board's reaches it. (H1: an object URL had the board's
  // origin, so the drawing ran there and read the pairing token.)
  const token = await page.evaluate(() => localStorage.getItem('gru-pairing-token'));
  expect(token).not.toBeNull();
  const src = (await image.getAttribute('src'))!;
  expect(src).toMatch(/^data:image\/svg\+xml;base64,/u);
  const tab = await page.context().newPage();
  await tab.goto(src);
  await tab.waitForTimeout(500);
  expect(await tab.evaluate(() => document.documentElement.getAttribute('data-token'))).not.toBe(token);
  await tab.close();
  const opened = page.context().waitForEvent('page', { timeout: 1500 }).catch(() => null);
  await page.evaluate((address) => { window.open(address); }, src);
  const popup = await opened;
  await page.waitForTimeout(500);
  if (popup !== null) expect(await popup.evaluate(() => document.documentElement.getAttribute('data-token')).catch(() => null)).not.toBe(token);
  expect(allBeacons.filter((url) => url.includes(encodeURIComponent(token!)))).toEqual([]);
  expect(beacons).toEqual([]);

  // The watch would see it: the same text as markup in the page loads.
  const planId = new URL(page.url()).pathname.split('/').at(-1)!;
  const served = await page.request.get(`${MOCK_BASE}/api/plans/${planId}/pictures/hostile/1`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  const text = await served.text();
  await page.evaluate((markup) => {
    const holder = document.createElement('div');
    holder.innerHTML = markup;
    document.body.append(holder);
  }, text);
  await expect.poll(() => beacons.length).toBeGreaterThan(0);

  // And it would see the old hole: the same drawing as an object URL,
  // opened by hand, runs with the board's origin and reads the token.
  const blob = await page.evaluate((markup) => URL.createObjectURL(new Blob([markup], { type: 'image/svg+xml' })), text);
  const leak = await page.context().newPage();
  await leak.goto(blob);
  await expect.poll(() => leak.evaluate(() => document.documentElement.getAttribute('data-token'))).toBe(token);
  await expect.poll(() => allBeacons.some((url) => url.includes(encodeURIComponent(token!)))).toBe(true);
});
