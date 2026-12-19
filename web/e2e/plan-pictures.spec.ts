import { expect, test, type Page } from '@playwright/test';
import { MOCK_CLIP_BASE64, MOCK_STILL_BASE64 } from '../mock/plan-pictures.js';
import { answerQuestions } from './for-you.js';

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
  if (await page.locator('#pair-token').isVisible().catch(() => false)) {
    await page.locator('#pair-token').fill(MOCK_TOKEN);
    await page.locator('#pair-submit').click();
  }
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
  // The section pictures sit on What this is, in The idea.
  await chapter(page, 'idea');
}

/** One chapter of the Blueprint on screen (owner ruling 2026-12-19): its stop on the road. */
async function chapter(page: Page, key: 'idea' | 'flow' | 'requirements' | 'built' | 'decisions' | 'build'): Promise<void> {
  await page.locator(`#plan-tab-${key}`).click();
  await expect(page.locator(`#plan-tab-${key}`)).toHaveAttribute('aria-selected', 'true');
}


async function resetMock(page: Page): Promise<void> {
  await page.request.post(`${MOCK_BASE}/__reset`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
}

/** Drop a file on the Plan room composer as the browser does. */
async function dropFile(page: Page, name: string, mimeType: string, base64: string): Promise<void> {
  await page.locator('#plan-compose').evaluate((form, input) => {
    const binary = atob(input.base64);
    const bytes = new Uint8Array(binary.length);
    for (let at = 0; at < binary.length; at += 1) bytes[at] = binary.charCodeAt(at);
    const file = new File([bytes], input.name, { type: input.mimeType });
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(file);
    form.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer }));
    form.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, { name, mimeType, base64 });
}

/** Was a point on a pin stored where it still shows, against the picture's
 * own drawn box? */
async function pinFraction(page: Page, pin: string, image: string): Promise<{ readonly x: number; readonly y: number }> {
  return page.evaluate(([pinSelector, imgSelector]) => {
    const pinBox = document.querySelector<HTMLElement>(pinSelector!)!.getBoundingClientRect();
    const imgBox = document.querySelector<HTMLElement>(imgSelector!)!.getBoundingClientRect();
    return { x: (pinBox.left + pinBox.width / 2 - imgBox.left) / imgBox.width, y: (pinBox.top + pinBox.height / 2 - imgBox.top) / imgBox.height };
  }, [pin, image] as const);
}

/** Open the deck, parking cards until the one named is alone on the table. */
async function openDeckCard(page: Page, key: string) {
  await answerQuestions(page);
  const layer = page.locator('#plan-deck-layer');
  const card = layer.locator(`.plan-deck__card[data-key="${key}"]`);
  const alone = layer.locator('.plan-deck__card');
  await expect(alone).toHaveCount(1);
  for (let step = 0; step < 8 && !(await card.isVisible()); step += 1) {
    const parking = await alone.locator('.plan-deck__question').textContent();
    await layer.getByRole('button', { name: 'Park it' }).click();
    await expect(layer.getByRole('status').filter({ hasText: `Parked: ${parking}` })).toHaveCount(1);
    await expect(alone).toHaveCount(1);
  }
  await expect(card).toBeVisible();
  return card;
}

test.beforeEach(async ({ page }) => {
  await resetMock(page);
});

test('her reply shows three screens as a flip-through a screen reader hears in words', async ({ page }) => {
  await withPictures(page);
  const reply = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'three screens' });
  const figure = reply.locator('.plan-fig');
  const image = figure.locator('img.plan-fig__img');
  await expect(image).toHaveAttribute('alt', 'Pantry Pal: the shared list');
  await expect(image).toHaveJSProperty('complete', true);
  expect(await image.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
  expect(await image.getAttribute('src')).toMatch(/^blob:/u);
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

test('a section shows its screens, a card its options side by side, and See larger opens them big', async ({ page }) => {
  await withPictures(page);
  const section = page.locator('.plan-bp__block[data-block="what"]');
  await expect(section.locator('.plan-fig[data-place="section:what"] img')).toHaveAttribute('alt', 'Pantry Pal: the shared list');

  const figure = section.locator('.plan-fig[data-place="section:what"]');
  await figure.getByRole('button', { name: 'See larger' }).click();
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
  await answerQuestions(page);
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
  // See larger opens it, and picks nothing.
  await options.nth(0).getByRole('button', { name: 'See larger: A list' }).click();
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

  // The drawing's address is dead once the image has loaded: opening it as
  // a page, by hand or from the page, loads no document, runs nothing and
  // sends no beacon. (H1: an object URL stayed alive and ran the layout's
  // script at the board's origin, reading the pairing token.)
  const token = await page.evaluate(() => localStorage.getItem('gru-pairing-token'));
  expect(token).not.toBeNull();
  const src = (await image.getAttribute('src'))!;
  expect(src).toMatch(/^blob:/u);
  const tab = await page.context().newPage();
  const tabNav = await tab.goto(src).then(() => null, (error: unknown) => error);
  expect(String(tabNav)).toMatch(/ERR_FILE_NOT_FOUND|NS_ERROR|Invalid URL|bad URL/iu);
  await tab.waitForTimeout(500);
  expect(await tab.evaluate(() => document.documentElement.getAttribute('data-token')).catch(() => null)).not.toBe(token);
  await tab.close();
  const opened = page.context().waitForEvent('page', { timeout: 1500 }).catch(() => null);
  await page.evaluate((address) => { window.open(address); }, src);
  const popup = await opened;
  await page.waitForTimeout(500);
  if (popup !== null) expect(await popup.evaluate(() => document.documentElement.getAttribute('data-token')).catch(() => null)).not.toBe(token);
  expect(allBeacons).toEqual([]);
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

test('picked picture tiles stay inside their columns on a phone at 390 and 320 wide (review H1)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [390, 320]) {
    await resetMock(page);
    await page.setViewportSize({ width, height: 844 });
    await withPictures(page);
    const card = await openDeckCard(page, 'list-layout');
    const holders = card.locator('.plan-deck__tiles--pictures .plan-deck__ptile');
    const tiles = card.locator('.plan-deck__tiles--pictures .plan-deck__tile');
    await expect(tiles).toHaveCount(2);
    const [leftHolder, rightHolder, leftTile, rightTile] = await Promise.all([holders.nth(0).boundingBox(), holders.nth(1).boundingBox(), tiles.nth(0).boundingBox(), tiles.nth(1).boundingBox()]);
    expect(leftTile!.width, `tile width at ${width}`).toBeLessThanOrEqual(leftHolder!.width + 0.5);
    expect(rightTile!.width, `tile width at ${width}`).toBeLessThanOrEqual(rightHolder!.width + 0.5);
    expect(leftHolder!.x + leftHolder!.width, `gap at ${width}`).toBeLessThanOrEqual(rightHolder!.x + 0.5);
    const overflow = await card.evaluate((node) => {
      const rect = node.getBoundingClientRect();
      return {
        scroll: [node.scrollWidth, node.clientWidth],
        beyond: [...node.querySelectorAll('*')]
          .filter((child) => child.getBoundingClientRect().right > rect.right + 0.6)
          .map((child) => `${child.tagName}.${child.className}:+${Math.round(child.getBoundingClientRect().right - rect.right)}`)
          .slice(0, 6),
      };
    });
    expect(overflow.scroll[0]!, `${width}: ${JSON.stringify(overflow)}`).toBeLessThanOrEqual(overflow.scroll[1]! + 1);
    // The pick chip stays on one unbroken line on a small phone.
    const pick = card.locator('.plan-deck__pick').first();
    const chip = await pick.evaluate((node) => ({
      who: getComputedStyle(node.querySelector('.plan-deck__pick-who')!).display,
      height: node.getBoundingClientRect().height,
      overflow: node.scrollWidth > node.clientWidth + 1,
    }));
    expect(chip.who).toBe('none');
    expect(chip.overflow).toBe(false);
    expect(chip.height).toBeLessThan(22);
  }
});

test('focus stays on a control when Next disables, ArrowLeft still flips, and Large opens focused (review H2)', async ({ page }) => {
  await withPictures(page);
  const reply = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'three screens' });
  const figure = reply.locator('.plan-fig');
  await figure.getByRole('button', { name: 'Next ›' }).focus();
  await page.keyboard.press('Enter');
  await expect(figure.locator('.plan-fig__count')).toHaveText('2 of 3');
  await figure.getByRole('button', { name: 'Next ›' }).focus();
  await page.keyboard.press('Enter');
  await expect(figure.locator('.plan-fig__count')).toHaveText('3 of 3');
  await expect(figure.getByRole('button', { name: 'Next ›' })).toBeDisabled();
  const focused = await page.evaluate(() => ({
    tag: document.activeElement?.tagName ?? '',
    inFigure: document.activeElement instanceof Element && document.activeElement.closest('.plan-fig') !== null,
  }));
  expect(focused.tag).toBe('BUTTON');
  expect(focused.inFigure).toBe(true);
  await page.keyboard.press('ArrowLeft');
  await expect(figure.locator('.plan-fig__count')).toHaveText('2 of 3');

  const section = page.locator('.plan-bp__block[data-block="what"] .plan-fig[data-place="section:what"]');
  await section.getByRole('button', { name: 'See larger' }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'What this is' });
  await expect(dialog).toBeVisible();
  expect(await page.evaluate(() => {
    const active = document.activeElement;
    return active instanceof Element && active.closest('[role="dialog"]') !== null && active !== document.body;
  })).toBe(true);
  await expect(dialog.getByRole('button', { name: '‹ Back' })).toBeDisabled();
  await page.keyboard.press('Escape');
});

test('a clip on a card is a silent preview inside the option button, See larger plays it, and a sideways phone keeps its controls in view (review M3, L1)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 844, height: 390 });
  await withPictures(page, '/__plan-pictures-media');
  const card = await openDeckCard(page, 'media-choice');
  const clipTile = card.locator('.plan-deck__ptile[data-choice="clip"]');
  const preview = clipTile.locator('button.plan-deck__tile video');
  await expect(preview).toBeVisible();
  expect(await preview.evaluate((video: HTMLVideoElement) => ({ controls: video.controls, attr: video.hasAttribute('controls'), tab: video.tabIndex, hidden: video.getAttribute('aria-hidden') })))
    .toEqual({ controls: false, attr: false, tab: -1, hidden: 'true' });
  expect(await clipTile.locator('button.plan-deck__tile').evaluate((button) => button.querySelectorAll('[controls], [tabindex="0"]').length)).toBe(0);
  await clipTile.getByRole('button', { name: 'See larger: The clip' }).click();
  const dialog = page.getByRole('dialog', { name: 'The clip' });
  await expect(dialog).toBeVisible();
  await expect.poll(() => dialog.locator('video').evaluate((video: HTMLVideoElement) => video.controls)).toBe(true);
  await expect.poll(() => dialog.locator('video').evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThan(0);
  expect(await dialog.locator('video').evaluate((video: HTMLVideoElement) => video.error)).toBeNull();
  await dialog.locator('video').evaluate(async (video: HTMLVideoElement) => { await video.play(); });
  await expect.poll(() => dialog.locator('video').evaluate((video: HTMLVideoElement) => video.currentTime)).toBeGreaterThan(0);
  const box = await dialog.locator('video').boundingBox();
  expect(box!.y).toBeGreaterThanOrEqual(0);
  expect(box!.y + box!.height).toBeLessThanOrEqual(390 + 1);
  await page.keyboard.press('Escape');
});

test('extreme wide and tall drawings stay in a clamped tile preview, and See larger shows the whole (review M4)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [1280, 390, 320]) {
    await resetMock(page);
    await page.setViewportSize({ width, height: width === 1280 ? 900 : width === 320 ? 568 : 844 });
    await withPictures(page, '/__plan-pictures-extreme');
    const card = await openDeckCard(page, 'extreme-choice');
    const holders = card.locator('.plan-deck__ptile');
    await expect(holders).toHaveCount(2);
    const boxes = await holders.evaluateAll((nodes) => nodes.map((node) => {
      const stage = node.querySelector<HTMLElement>('.plan-fig__stage')!;
      const image = node.querySelector<HTMLImageElement>('img')!;
      return {
        tile: node.getBoundingClientRect().height, stage: stage.getBoundingClientRect().height,
        fit: getComputedStyle(image).objectFit, position: getComputedStyle(image).objectPosition,
      };
    }));
    for (const box of boxes) {
      expect(box.stage, `stage height at ${width}`).toBeGreaterThanOrEqual(95);
      expect(box.stage, `stage height at ${width}`).toBeLessThanOrEqual(300.5);
      expect(box.tile, `tile height at ${width}`).toBeLessThan(650);
      expect(box.fit).toBe('cover');
      expect(box.position.replace(/\s+/gu, '')).toMatch(/0%0%|lefttop/u);
    }
    if (width < 400) {
      const cardBox = await card.boundingBox();
      expect(cardBox!.height, `card height at ${width}`).toBeLessThan(844);
    }
    await holders.nth(0).getByRole('button', { name: /See larger/u }).click();
    const wideDialog = page.getByRole('dialog', { name: 'The wide board' });
    await expect(wideDialog).toBeVisible();
    await expect.poll(() => wideDialog.locator('img').evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth === 2400)).toBe(true);
    const wideImg = await wideDialog.locator('img').boundingBox();
    expect(Math.abs(wideImg!.width / wideImg!.height - 8), `large wide ratio at ${width}`).toBeLessThan(0.2);
    await page.keyboard.press('Escape');
    await holders.nth(1).getByRole('button', { name: /See larger/u }).click();
    const tallDialog = page.getByRole('dialog', { name: 'The tall list' });
    await expect(tallDialog).toBeVisible();
    await expect.poll(() => tallDialog.locator('img').evaluate((image: HTMLImageElement) => image.complete && image.naturalHeight === 2400)).toBe(true);
    const tallImg = await tallDialog.locator('img').boundingBox();
    expect(Math.abs(tallImg!.height / tallImg!.width - 2400 / 390), `large tall ratio at ${width}`).toBeLessThan(0.5);
    await page.keyboard.press('Escape');
  }
});

test('normal, phone and 4:3 pictures keep their shape in a tile; only clamped extremes crop (page2 High)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  for (const width of [390, 320]) {
    await resetMock(page);
    await page.setViewportSize({ width, height: width === 320 ? 568 : 844 });
    await withPictures(page, '/__plan-pictures-tile-shapes');
    const card = await openDeckCard(page, 'tile-shapes');
    const holders = card.locator('.plan-deck__ptile');
    await expect(holders).toHaveCount(3);
    const shapes = await holders.evaluateAll((nodes) => nodes.map((node) => {
      const stage = node.querySelector<HTMLElement>('.plan-fig__stage')!;
      const image = node.querySelector<HTMLImageElement>('img')!;
      const sr = stage.getBoundingClientRect();
      return {
        stageW: sr.width, stageH: sr.height, naturalW: image.naturalWidth, naturalH: image.naturalHeight,
        fit: getComputedStyle(image).objectFit,
      };
    }));
    expect(shapes[0]).toMatchObject({ naturalW: 390, naturalH: 600, fit: 'contain' });
    expect(shapes[1]).toMatchObject({ naturalW: 390, naturalH: 844, fit: 'contain' });
    expect(shapes[2]).toMatchObject({ naturalW: 64, naturalH: 48, fit: 'contain' });
    // The screen drawings keep their shape (no cover crop); the photo is contained too.
    for (const [index, ratio] of [[0, 390 / 600], [1, 390 / 844]] as const) {
      expect(shapes[index]!.stageW / shapes[index]!.stageH, `shape ${index} at ${width}`).toBeCloseTo(ratio, 1);
    }
    expect(shapes[2]!.stageW / shapes[2]!.stageH).toBeLessThan(1.2);
  }
});

test('a failed picture says so in plain words, tries again on Try again and when the connection returns, and a gone picture is plain too (review M1, M2)', async ({ page }) => {
  let shelfFails = true;
  let walkFails = true;
  await page.route('**/pictures/shelf/1*', async (route) => {
    if (shelfFails) {
      await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'plan_failed', detail: 'the request failed inside GC' }) });
    } else await route.continue();
  });
  await page.route('**/pictures/walk/1*', async (route) => {
    if (walkFails) await route.abort();
    else await route.continue();
  });
  await withPictures(page, '/__plan-pictures-media');
  const shelfReply = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'Here is the shelf photo.' });
  const shelfFigure = shelfReply.locator('.plan-fig');
  await expect(shelfFigure.locator('.plan-fig__gone')).toHaveText('This picture could not be shown.');
  expect(await shelfReply.textContent()).not.toMatch(/500|picture_|plan_failed/u);
  shelfFails = false;
  await shelfFigure.getByRole('button', { name: 'Try again' }).click();
  await expect(shelfFigure.locator('img')).toHaveJSProperty('complete', true);
  const walkReply = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'Here is the walk clip.' });
  const walkFigure = walkReply.locator('.plan-fig');
  await expect(walkFigure.locator('.plan-fig__gone')).toHaveText('GC did not answer. Check the connection and try again.');
  expect(await walkReply.textContent()).not.toMatch(/Failed to fetch|plan_unreachable/u);
  walkFails = false;
  await page.evaluate(() => { window.dispatchEvent(new Event('online')); });
  await expect(walkFigure.locator('video')).toBeVisible();

  // A 410 gone picture (another plan's old ref or a deleted file) says it is gone.
  await page.unroute('**/pictures/shelf/1*');
  await page.route('**/pictures/shelf/1*', (route) => route.fulfill({ status: 410, contentType: 'application/json', body: JSON.stringify({ error: 'picture_gone', detail: 'picture "shelf" version 1 changed after it was stored' }) }));
  await page.reload();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  const gone = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'Here is the shelf photo.' }).locator('.plan-fig');
  await expect(gone.locator('.plan-fig__gone')).toHaveText('This picture is gone from the plan.');
  expect(await gone.locator('.plan-fig__stage').textContent()).not.toMatch(/shelf|version|picture_gone|changed after/u);
});

test('a still and a clip reserve their full 4:3 place and do not shift the reply below when they arrive (review L4)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithBlueprint(page);
  await control(page, '/__plan-pictures-media');
  for (const key of ['shelf', 'walk']) {
    await page.route(`**/pictures/${key}/1*`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      await route.continue();
    });
  }
  await page.reload();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  const shelf = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'Here is the shelf photo.' }).locator('.plan-fig');
  const walk = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'Here is the walk clip.' }).locator('.plan-fig');
  const below = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'Both are in the plan now.' });
  const shelfStage = shelf.locator('.plan-fig__stage');
  const walkStage = walk.locator('.plan-fig__stage');
  await expect(shelfStage).toBeVisible();
  await expect(walkStage).toBeVisible();
  await expect(below).toBeVisible();
  // The 4:3 boxes are already at their final width before the media arrives.
  expect(await shelf.locator('img').count()).toBe(0);
  expect(await walk.locator('video').count()).toBe(0);
  const boxes = async () => Promise.all([shelfStage.boundingBox(), walkStage.boundingBox(), below.boundingBox()]);
  const before = await boxes();
  const shelfImg = shelf.locator('img');
  await expect(shelfImg).toBeVisible({ timeout: 6_000 });
  await expect.poll(() => shelfImg.evaluate((node: HTMLImageElement) => node.complete), { timeout: 6_000 }).toBe(true);
  const walkVideo = walk.locator('video');
  await expect(walkVideo).toBeVisible({ timeout: 6_000 });
  await expect.poll(() => walkVideo.evaluate((video: HTMLVideoElement) => video.readyState)).toBeGreaterThan(0);
  const after = await boxes();
  for (let at = 0; at < 2; at += 1) {
    expect(Math.abs(after[at]!.width - before[at]!.width), `stage ${at} width`).toBeLessThan(1);
    expect(Math.abs(after[at]!.height - before[at]!.height), `stage ${at} height`).toBeLessThan(1);
  }
  expect(Math.abs(after[2]!.y - before[2]!.y), 'reply below y').toBeLessThan(1);
  expect(Math.abs(after[2]!.height - before[2]!.height), 'reply below height').toBeLessThan(1);
});

test('reactions and a pinned spot go into the tray as notes on the picture version, show the picture, and Margo closes them; a card picture offers no reactions', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await withPictures(page);
  const section = page.locator('.plan-bp__block[data-block="what"] .plan-fig[data-place="section:what"]');
  await section.getByRole('button', { name: 'See larger' }).click();
  const dialog = page.getByRole('dialog', { name: 'What this is' });
  await expect(dialog.getByRole('button', { name: 'Yes, like this' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Not this' })).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Change this part' })).toBeVisible();
  await dialog.getByRole('button', { name: 'Yes, like this' }).click();
  await expect(dialog.locator('.plan-fig__react-status')).toHaveText('Added to your notes under the Blueprint.');
  // A pinned spot: Change this part, click the picture, write the line.
  await dialog.getByRole('button', { name: 'Change this part' }).click();
  const image = dialog.locator('img.plan-fig__img');
  await expect(image).toHaveJSProperty('complete', true);
  const box = await image.boundingBox();
  await page.mouse.click(box!.x + box!.width * 0.4, box!.y + box!.height * 0.3);
  const line = dialog.locator('.plan-fig__react-pin-input');
  await expect(line).toBeVisible();
  await line.fill('Put the scan button here.');
  await dialog.getByRole('button', { name: 'Add to your notes' }).click();
  await expect(dialog.locator('.plan-fig__react-status')).toHaveText('Added to your notes under the Blueprint.');
  await expect(dialog.locator('.plan-fig__pin[data-spot="1"]')).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('reaction-pin-large.png') });
  await page.keyboard.press('Escape');
  const tray = page.locator('#plan-sections .plan-notes');
  await expect(tray.locator('.plan-note')).toHaveCount(2);
  const first = tray.locator('.plan-note').nth(0);
  const second = tray.locator('.plan-note').nth(1);
  await expect(first.locator('.plan-note__place')).toHaveText('the picture “Pantry Pal: the shared list”, version 1');
  await expect(first.locator('.plan-note__text')).toHaveText('Yes, like this.');
  expect(await first.locator('.plan-note__picture img').getAttribute('src')).toMatch(/^blob:/u);
  await expect(second.locator('.plan-note__place')).toHaveText('the picture “Pantry Pal: the shared list”, version 1, spot 1');
  await expect(second.locator('.plan-note__text')).toHaveText('Put the scan button here.');
  await expect(section.locator('.plan-fig__pin[data-spot="1"]')).toHaveText('1');
  await page.screenshot({ path: testInfo.outputPath('tray-picture-notes.png') });
  // On a card, picking a picture is the answer: no reactions, a quiet line.
  const card = await openDeckCard(page, 'list-layout');
  await card.locator('.plan-deck__ptile').nth(0).getByRole('button', { name: /See larger/u }).click();
  const optionDialog = page.getByRole('dialog', { name: 'A list' });
  await expect(optionDialog.locator('.plan-fig__react-off')).toHaveText('Picking a picture is your answer on a card. To say more about it, use the card\'s note box.');
  await expect(optionDialog.getByRole('button', { name: 'Yes, like this' })).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.locator('#plan-deck-layer').getByRole('button', { name: 'Close' }).click();
  // Send them: Margo closes both honestly and the notes stay pinned to version 1.
  await tray.locator('.plan-notes__sendbtn').click();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(first.locator('.pp-chip')).toHaveText('Replied');
  await expect(first.locator('.plan-note__closing')).toContainText('I read your reaction to the picture and answered in the conversation.');
  await expect(second.locator('.pp-chip')).toHaveText('Replied');
  await expect(second.locator('.plan-note__place')).toHaveText('the picture “Pantry Pal: the shared list”, version 1, spot 1');
});

test('an owner drops a picture and a clip into the composer, sees them in the conversation, and a wrong file says why', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  // A plain text file is refused in the composer's words, with nothing sent.
  await dropFile(page, 'notes.txt', 'text/plain', Buffer.from('not a picture').toString('base64'));
  await expect(page.locator('#plan-talk .plan-talk__status')).toHaveText('That file is not a picture or clip GC can use: send a PNG, JPEG, GIF or WebP picture, or a WebM or MP4 clip.');
  await expect(page.locator('#plan-pending')).toBeHidden();
  // Empty MIME type: the bytes decide; text is refused before any chip.
  await dropFile(page, 'noext', '', Buffer.from('not a picture').toString('base64'));
  await expect(page.locator('#plan-talk .plan-talk__status')).toHaveText('That file is not a picture or clip GC can use: send a PNG, JPEG, GIF or WebP picture, or a WebM or MP4 clip.');
  await expect(page.locator('#plan-pending')).toBeHidden();
  // A picture: chip before sending, then the bubble shows it from GC's copy.
  await dropFile(page, 'shelf.png', 'image/png', MOCK_STILL_BASE64);
  const pending = page.locator('#plan-pending');
  await expect(pending).toBeVisible();
  await expect(pending).toContainText('Picture shelf.png');
  await expect(pending).toContainText('Margo sees this picture.');
  await expect(pending.locator('.plan-talk__chip img')).toBeVisible();
  await page.locator('#plan-input').fill('Here is my shelf.');
  await page.screenshot({ path: testInfo.outputPath('composer-picture-ready.png') });
  await page.locator('#plan-send').click();
  await expect(pending).toBeHidden();
  await expect(page.locator('#plan-input')).toHaveValue('');
  const owner = page.locator('#plan-log .plan-msg--owner').filter({ hasText: 'Here is my shelf.' });
  const media = owner.locator('.plan-msg__media img');
  await expect(media).toHaveAttribute('alt', 'The picture you sent: shelf.png');
  await expect(media).toHaveJSProperty('complete', true);
  expect(await media.getAttribute('src')).toMatch(/^blob:/u);
  expect(await media.evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
  await expect(owner.locator('.plan-msg__media-cap')).toHaveText('Picture you sent · shelf.png');
  // A clip, with no words: GC's copy plays in the bubble, muted, never by itself.
  await dropFile(page, 'walk.webm', 'video/webm', MOCK_CLIP_BASE64);
  await expect(pending).toContainText('Clip walk.webm');
  await expect(pending).toContainText('Margo is told a clip was sent; she does not see its frames.');
  await page.locator('#plan-send').click();
  const clip = page.locator('#plan-log .plan-msg--owner').filter({ hasText: 'Clip you sent · walk.webm' });
  const video = clip.locator('.plan-msg__media video');
  await expect(video).toBeVisible();
  expect(await video.evaluate((node: HTMLVideoElement) => ({ controls: node.controls, muted: node.muted, autoplay: node.autoplay, src: node.getAttribute('src') })))
    .toMatchObject({ controls: true, muted: true, autoplay: false });
  expect(await video.getAttribute('src')).toMatch(/^blob:/u);
  // A WebM with an empty MIME is still a clip, never a promised picture.
  await dropFile(page, 'walk2.webm', '', MOCK_CLIP_BASE64);
  await expect(pending).toContainText('Clip walk2.webm');
  await expect(pending).toContainText('Margo is told a clip was sent; she does not see its frames.');
  await expect(pending.locator('.plan-talk__chip img')).toHaveCount(0);
  await pending.getByRole('button', { name: /Remove clip/ }).click();
  await page.screenshot({ path: testInfo.outputPath('conversation-owner-media.png') });
  // Both stay through a reload.
  await page.reload();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(page.locator('#plan-log .plan-msg--owner').filter({ hasText: 'Here is my shelf.' }).locator('.plan-msg__media img')).toHaveJSProperty('complete', true);
  await expect(page.locator('#plan-log .plan-msg--owner').filter({ hasText: 'Clip you sent · walk.webm' }).locator('.plan-msg__media video')).toBeVisible();
});

test('the reaction bar is in view on open, keyboard places a pin with focus kept, and a pin stays put through resizes and plan reads', async ({ page }, testInfo) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await withPictures(page);
  const planId = new URL(page.url()).pathname.split('/').at(-1)!;
  const section = page.locator('.plan-bp__block[data-block="what"] .plan-fig[data-place="section:what"]');
  await section.getByRole('button', { name: 'See larger' }).click();
  const dialog = page.getByRole('dialog', { name: 'What this is' });
  await expect(dialog).toBeVisible();
  // Reactions sit above the picture, in view at every screen size.
  for (const [width, height] of [[1440, 900], [390, 844], [720, 450]] as const) {
    await page.setViewportSize({ width, height });
    await expect.poll(async () => {
      const box = await dialog.getByRole('group', { name: 'What do you think of this picture?' }).boundingBox();
      return box !== null && box.y >= 0 && box.y + box.height <= height;
    }).toBe(true);
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  const change = dialog.getByRole('button', { name: 'Change this part' });
  await change.focus();
  await page.keyboard.press('Enter');
  const stage = dialog.locator('.plan-fig-large__stage');
  await expect(stage).toBeFocused();
  await expect(stage).toHaveAttribute('role', 'group');
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  const line = dialog.locator('.plan-fig__react-pin-input');
  await expect(line).toBeFocused();
  await line.fill('A keyboard spot.');
  // Another note arrives from elsewhere: the plan is read again while typing.
  const view = await page.request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } }).then((response) => response.json()) as { blueprint: { revision: number } };
  const other = await page.request.post(`${MOCK_BASE}/api/plans/${planId}/notes`, {
    headers: { authorization: `Bearer ${MOCK_TOKEN}`, 'content-type': 'application/json' },
    data: { text: 'Another note.', on: { part: 'section', key: 'who', quote: null, occurrence: null, revision: view.blueprint.revision } },
  });
  expect(other.status()).toBe(201);
  await expect.poll(async () => page.locator('#plan-sections .plan-notes .plan-note').count()).toBe(1);
  await expect(line).toHaveValue('A keyboard spot.');
  await expect(line).toBeFocused();
  await line.press('Control+Enter');
  const status = dialog.locator('.plan-fig__react-status');
  await expect(status).toHaveText('Added to your notes under the Blueprint.');
  await expect(status).toBeFocused();
  expect(await status.evaluate((node) => node.getAttribute('role'))).toBe('status');
  await page.screenshot({ path: testInfo.outputPath('keyboard-pin.png') });
  await dialog.locator('.gru-modal__close').click();
  const tray = page.locator('#plan-sections .plan-notes');
  await expect(tray.locator('.plan-note').filter({ hasText: 'A keyboard spot.' }).locator('.plan-note__place')).toContainText('spot 1');
  // The pin stays on its spot when the viewport changes.
  await section.scrollIntoViewIfNeeded();
  await expect.poll(() => pinFraction(page, '.plan-bp__block[data-block="what"] .plan-fig__pin[data-spot="1"]', '.plan-bp__block[data-block="what"] .plan-fig[data-place="section:what"] img')).toEqual({ x: expect.closeTo(0.55, 1), y: expect.closeTo(0.55, 1) });
  await page.setViewportSize({ width: 900, height: 700 });
  await page.waitForTimeout(300);
  await expect.poll(() => pinFraction(page, '.plan-bp__block[data-block="what"] .plan-fig__pin[data-spot="1"]', '.plan-bp__block[data-block="what"] .plan-fig[data-place="section:what"] img')).toEqual({ x: expect.closeTo(0.55, 1), y: expect.closeTo(0.55, 1) });
  // The same pin in the tray thumbnail stays on its spot too.
  await tray.scrollIntoViewIfNeeded();
  await expect.poll(() => pinFraction(page, '.plan-notes .plan-note__picture .plan-fig__pin[data-spot="1"]', '.plan-notes .plan-note__picture img').catch(() => ({ x: 0, y: 0 })))
    .toMatchObject({ x: expect.closeTo(0.55, 1), y: expect.closeTo(0.55, 1) });
});

test('a redraw closes a sent picture reaction with a version, keeps the pin on version 1, and offers no reactions on an old version or an archived plan', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await withPictures(page);
  const planId = new URL(page.url()).pathname.split('/').at(-1)!;
  const section = page.locator('.plan-bp__block[data-block="what"] .plan-fig[data-place="section:what"]');
  await section.getByRole('button', { name: 'See larger' }).click();
  const dialog = page.getByRole('dialog', { name: 'What this is' });
  await dialog.getByRole('button', { name: 'Change this part' }).click();
  const image = dialog.locator('img.plan-fig__img');
  await expect(image).toHaveJSProperty('complete', true);
  const box = await image.boundingBox();
  await page.mouse.click(box!.x + box!.width * 0.4, box!.y + box!.height * 0.3);
  await dialog.locator('.plan-fig__react-pin-input').fill('Redraw this part.');
  await dialog.getByRole('button', { name: 'Add to your notes' }).click();
  await expect(dialog.locator('.plan-fig__react-status')).toHaveText('Added to your notes under the Blueprint.');
  await dialog.locator('.gru-modal__close').click();
  // Send the note, then redraw the key as Margo would in her turn.
  await control(page, '/__plan-turn-fail');
  await page.locator('#plan-sections .plan-notes__sendbtn').click();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  const tray = page.locator('#plan-sections .plan-notes');
  await expect(tray.locator('.plan-note .pp-chip')).toHaveText('With Margo');
  await control(page, '/__plan-pictures-redraw');
  await expect(tray.locator('.plan-note .pp-chip')).toHaveText('Done');
  await expect(tray.locator('.plan-note__closing')).toHaveText('Changed in picture version 2: I redrew the picture.');
  await expect(tray.locator('.plan-note__place')).toHaveText('the picture “Pantry Pal: the shared list”, version 1, spot 1');
  await expect(tray.locator('.plan-note__picture .plan-fig__pin[data-spot="1"]')).toBeVisible();
  // The section now shows version 2 with no pin from v1; the old reply stays v1.
  await expect(section.locator('.plan-fig__pin')).toHaveCount(0);
  const reply = page.locator('#plan-log .plan-msg--planner').filter({ hasText: 'three screens' }).locator('.plan-fig');
  await expect(reply.locator('.plan-fig__pin[data-spot="1"]')).toBeVisible();
  await reply.getByRole('button', { name: 'See larger' }).click();
  const oldDialog = page.locator('.gru-modal__card');
  await expect(oldDialog.locator('.plan-fig__react-off')).toHaveText('This is an older version of the picture. React on the latest version.');
  await expect(oldDialog.getByRole('button', { name: 'Yes, like this' })).toBeHidden();
  // A pin marker leads to its note: the large view closes first, then the
  // tray note takes the focus.
  await oldDialog.locator('.plan-fig__pin[data-spot="1"]').click();
  await expect(oldDialog).toBeHidden();
  await expect(tray.locator('.plan-note')).toBeFocused();
  // An archived plan keeps its pictures readable and says reactions are off.
  const archived = await page.request.post(`${MOCK_BASE}/api/plans/${planId}/archive`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(archived.status()).toBe(200);
  await page.reload();
  await expect(page.locator('#plan-turn')).toHaveText('archived');
  await section.getByRole('button', { name: 'See larger' }).click();
  const archivedDialog = page.getByRole('dialog', { name: 'What this is' });
  await expect(archivedDialog.locator('.plan-fig__react-off')).toHaveText('This plan is archived: reactions are read only.');
});

test.describe('on a touch phone: reactions, pins and the composer', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('pins a spot on a picture and drops a picture into the composer, with no sideways scroll and 44px controls', async ({ page }, testInfo) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 390, height: 844 });
    await withPictures(page);
    const section = page.locator('.plan-bp__block[data-block="what"] .plan-fig[data-place="section:what"]');
    await section.scrollIntoViewIfNeeded();
    await section.getByRole('button', { name: 'See larger' }).tap();
    const dialog = page.getByRole('dialog', { name: 'What this is' });
    await expect(dialog).toBeVisible();
    for (const label of ['Yes, like this', 'Not this', 'Change this part']) {
      expect((await dialog.getByRole('button', { name: label }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    await dialog.getByRole('button', { name: 'Change this part' }).tap();
    const image = dialog.locator('img.plan-fig__img');
    await expect(image).toHaveJSProperty('complete', true);
    const box = await image.boundingBox();
    await page.touchscreen.tap(box!.x + box!.width * 0.55, box!.y + box!.height * 0.35);
    await expect(dialog.locator('.plan-fig__react-pin-input')).toBeVisible();
    await dialog.locator('.plan-fig__react-pin-input').fill('Bigger scan button here.');
    const add = dialog.getByRole('button', { name: 'Add to your notes' });
    expect((await add.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await add.tap();
    await expect(dialog.locator('.plan-fig__react-status')).toHaveText('Added to your notes under the Blueprint.');
    await expect(dialog.locator('.plan-fig__pin[data-spot="1"]')).toBeVisible();
    expect((await dialog.locator('.plan-fig__pin[data-spot="1"]').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: testInfo.outputPath('phone-pin-large.png') });
    await dialog.getByRole('button', { name: 'Close' }).tap();
    const tray = page.locator('#plan-sections .plan-notes');
    await tray.scrollIntoViewIfNeeded();
    await expect(tray.locator('.plan-note__place')).toHaveText('the picture “Pantry Pal: the shared list”, version 1, spot 1');
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await page.screenshot({ path: testInfo.outputPath('phone-tray-pin.png') });
    // Drop a picture into the composer on the phone and send it: Margo's pane.
    await page.locator('#plan-show-talk').tap();
    await page.locator('#plan-compose').scrollIntoViewIfNeeded();
    await dropFile(page, 'shelf.png', 'image/png', MOCK_STILL_BASE64);
    const pending = page.locator('#plan-pending');
    await expect(pending).toBeVisible();
    await expect(pending).toHaveAttribute('role', 'status');
    await expect(pending).toContainText('Picture shelf.png');
    const pendingBox = await pending.boundingBox();
    expect(pendingBox!.y).toBeGreaterThanOrEqual(0);
    expect(pendingBox!.y + pendingBox!.height).toBeLessThanOrEqual(844 + 1);
    // At 320 wide the chip is brought into view too.
    await pending.getByRole('button', { name: /Remove picture/ }).tap();
    await page.setViewportSize({ width: 320, height: 568 });
    await page.locator('#plan-compose').scrollIntoViewIfNeeded();
    await dropFile(page, 'shelf.png', 'image/png', MOCK_STILL_BASE64);
    await expect(pending).toBeVisible();
    const narrowBox = await pending.boundingBox();
    expect(narrowBox!.y).toBeGreaterThanOrEqual(0);
    expect(narrowBox!.y + narrowBox!.height).toBeLessThanOrEqual(568 + 1);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('#plan-compose').scrollIntoViewIfNeeded();
    await page.locator('#plan-input').fill('From my phone.');
    expect((await page.locator('#plan-send').boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.locator('#plan-send').tap();
    const owner = page.locator('#plan-log .plan-msg--owner').filter({ hasText: 'From my phone.' });
    await expect(owner.locator('.plan-msg__media img')).toHaveJSProperty('complete', true);
    expect(await owner.locator('.plan-msg__media img').evaluate((node: HTMLImageElement) => node.naturalWidth)).toBeGreaterThan(0);
    await owner.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)).toBe(false);
    await page.screenshot({ path: testInfo.outputPath('phone-owner-picture.png') });
  });
});

