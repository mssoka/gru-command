import { expect, test, type Page } from '@playwright/test';
import { forYouAct, forYouRow } from './for-you.js';

/**
 * PLAN uses BUILD's layout (owner 2026-12-20: "we don't want users to learn
 * 2 layouts. margo should be on the left. and for you and blue print should
 * take the remaining space on the right. like we do in the build section"):
 * from 1100px Margo's pane is pinned on the left as BUILD's chat is, with
 * BUILD's drag boundary and the same stored width; FOR YOU and the Blueprint
 * share the right column, which moves with the page. No pane with nothing
 * to scroll swallows the wheel ("why can't I scroll within these?").
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';

async function control(page: Page, route: string): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}${route}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(response.status(), route).toBe(200);
}

async function pair(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#chat-view')).toBeVisible();
}

/** Pantry Pal with her first reply in: one FOR YOU row, her two questions. */
async function planWithOneRow(page: Page): Promise<string> {
  await pair(page);
  await page.goto('/plan');
  await page.locator('#plan-new-name').fill('Pantry Pal');
  await page.locator('#plan-new-start').click();
  await expect(page).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await page.locator('#plan-send').click();
  await expect(forYouRow(page, 'questions')).toContainText('Margo has 2 questions');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  return new URL(page.url()).pathname.split('/').at(-1)!;
}

async function settled(page: Page): Promise<void> {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => Number.isFinite(Number(animation.effect?.getComputedTiming().endTime)))
    .map((animation) => animation.finished.catch(() => undefined))));
}

interface Box { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number; readonly width: number }

async function boxes(page: Page, selectors: readonly string[]): Promise<Record<string, Box>> {
  return page.evaluate((list) => Object.fromEntries(list.map((selector) => {
    const rect = document.querySelector(selector)!.getBoundingClientRect();
    return [selector, { left: Math.round(rect.left), right: Math.round(rect.right), top: Math.round(rect.top), bottom: Math.round(rect.bottom), width: Math.round(rect.width) }];
  })), selectors);
}

/** Wheel at a point and wait for the page to settle; the page's scrollY after. */
async function wheelAt(page: Page, over: string, point: { readonly x: number; readonly y: number }, deltaY: number): Promise<number> {
  await page.mouse.move(point.x, point.y);
  const before = await page.evaluate(() => window.scrollY);
  await page.mouse.wheel(0, deltaY);
  await expect.poll(() => page.evaluate(() => window.scrollY), { timeout: 3000, message: `the wheel over ${over} moves the page` }).not.toBe(before);
  // Let a smooth scroll finish before the next measure.
  let last = -1;
  await expect.poll(async () => {
    const now = await page.evaluate(() => window.scrollY);
    const still = now === last;
    last = now;
    return still;
  }, { intervals: [100] }).toBe(true);
  return last;
}

/** The middle of an element's part that is on screen. */
async function onScreenMiddle(page: Page, selector: string): Promise<{ readonly x: number; readonly y: number }> {
  return page.evaluate((target) => {
    const rect = document.querySelector(target)!.getBoundingClientRect();
    const bar = document.getElementById('command-bar')!.getBoundingClientRect().bottom;
    const top = Math.max(rect.top, bar);
    const bottom = Math.min(rect.bottom, window.innerHeight);
    return { x: Math.round((rect.left + rect.right) / 2), y: Math.round((top + bottom) / 2) };
  }, selector);
}

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
});

test('at 1440 by 900 PLAN is BUILD\'s layout: Margo\'s pane on the left where BUILD\'s chat is, FOR YOU and the Blueprint sharing the right column, and the folded page fits the window (owner 2026-12-20)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithOneRow(page);
  await settled(page);
  const plan = await boxes(page, ['#plan-talk', '#plan-splitter', '#plan-for-you', '#plan-doc', '#plan-chapter-next', '#plan-send']);
  const talk = plan['#plan-talk']!;
  const band = plan['#plan-for-you']!;
  const doc = plan['#plan-doc']!;
  // FOR YOU starts right of Margo's pane and its boundary, and ends where the Blueprint ends.
  expect(band.left, 'FOR YOU right of Margo').toBeGreaterThanOrEqual(talk.right);
  expect(band.left).toBe(plan['#plan-splitter']!.right);
  expect([band.left, band.right]).toEqual([doc.left, doc.right]);
  // The Blueprint under FOR YOU; Margo's pane level with FOR YOU's top and the Blueprint's bottom.
  expect(doc.top - band.bottom).toBe(16);
  expect([talk.top, talk.bottom]).toEqual([band.top, doc.bottom]);
  // The folded page fits the window: the composer and Next on screen, nothing to scroll.
  expect(await page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThanOrEqual(900);
  for (const name of ['#plan-chapter-next', '#plan-send'] as const) expect(plan[name]!.bottom, name).toBeLessThanOrEqual(900);

  // BUILD's chat and its boundary are in the same place at the same width.
  await page.goto('/');
  await expect(page.locator('#board-view')).toBeVisible();
  const build = await boxes(page, ['#chat-view', '#splitter-chat']);
  expect([talk.left, talk.width, plan['#plan-splitter']!.left]).toEqual([build['#chat-view']!.left, build['#chat-view']!.width, build['#splitter-chat']!.left]);
});

test('PLAN\'s Margo pane and BUILD\'s chat pane are the same box at 1440 by 900: the same top, left, width and foot at the top of the page and scrolled, 16px under the bar and 16px above the window\'s foot (owner 2026-12-20, "1 cohesive app")', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  const planId = await planWithOneRow(page);
  // The same stored chat width on both pages.
  await page.evaluate(() => localStorage.setItem('gru-pane-sizes', JSON.stringify({ cockpit: { chat: 460, rail: 280 } })));
  await page.reload();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await control(page, `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list,barcode-scanning`);
  await expect(forYouRow(page, 'board')).toBeVisible();
  const pane = async (selector: string): Promise<readonly number[]> => {
    const box = (await boxes(page, [selector]))[selector]!;
    return [box.left, box.top, box.width, box.bottom];
  };
  const scrolledTo = async (y: number): Promise<void> => {
    await page.evaluate((to) => window.scrollTo(0, to), y);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(y);
    await settled(page);
  };
  await expect.poll(async () => (await pane('#plan-talk'))[2]).toBe(460);
  await scrolledTo(0);
  const planTop = await pane('#plan-talk');
  const planBar = await page.evaluate(() => document.getElementById('command-bar')!.offsetHeight);
  await forYouAct(page, 'board').click();
  await expect(page.locator('#plan-for-you .plan-fy__board .plan-board')).toBeVisible();
  await scrolledTo(600);
  const planScrolled = await pane('#plan-talk');

  await page.goto('/');
  await expect(page.locator('#chat-view')).toBeVisible();
  await expect(page.locator('#board-view')).toBeVisible();
  // No banner shows ("Connecting to Gru…" has gone).
  await expect(page.locator('#banners > *')).toHaveCount(0);
  // The bar takes its shape by fit a moment after the first paint. Then
  // the two bars are one height: BUILD's two-line health pill no longer
  // makes its bar 4px taller than PLAN's.
  await expect.poll(() => page.evaluate(() => document.getElementById('command-bar')!.offsetHeight), { message: 'BUILD\'s bar is PLAN\'s height' }).toBe(planBar);
  await expect.poll(async () => (await pane('#chat-view'))[2]).toBe(460);
  await scrolledTo(0);
  const buildTop = await pane('#chat-view');
  await scrolledTo(600);
  const buildScrolled = await pane('#chat-view');

  const expected = [20, planBar + 16, 460, 900 - 16];
  expect({ planTop, planScrolled, buildTop, buildScrolled }).toEqual({ planTop: expected, planScrolled: expected, buildTop: expected, buildScrolled: expected });
});

test('BUILD with a banner showing: it stands above the console 16px under the bar and pushes the panes down, and the chat pane is that much shorter, its foot still 16px above the window\'s (2026-12-20)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  // A chat socket that never answers: "Connecting to Gru…" stays up.
  await page.routeWebSocket((url) => url.pathname === '/ws', () => undefined);
  await page.reload();
  await expect(page.locator('#banners .banner')).toBeVisible();
  await expect(page.locator('#chat-view')).toBeVisible();
  await expect.poll(async () => {
    const bar = await page.evaluate(() => document.getElementById('command-bar')!.offsetHeight);
    const box = await boxes(page, ['#banners', '#console', '#chat-view']);
    return {
      banner: box['#banners']!.top - bar,
      console: box['#console']!.top - box['#banners']!.bottom,
      chatTop: box['#chat-view']!.top - box['#console']!.top,
      chatFoot: 900 - box['#chat-view']!.bottom,
    };
  }).toEqual({ banner: 16, console: 16, chatTop: 0, chatFoot: 16 });
});

test('a board open under its row: the wheel over the Blueprint, the road, the chapter, the band, the board and Margo scrolls the page, and Margo\'s pane does not move (owner 2026-12-20)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  const planId = await planWithOneRow(page);
  await control(page, `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list,barcode-scanning`);
  await forYouAct(page, 'board').click();
  await expect(page.locator('#plan-for-you .plan-fy__board .plan-board')).toBeVisible();
  // The answer opens in the right column, never under Margo.
  const opened = await boxes(page, ['#plan-talk', '#plan-for-you .plan-fy__open']);
  expect(opened['#plan-for-you .plan-fy__open']!.left).toBeGreaterThan(opened['#plan-talk']!.right);
  await page.evaluate(() => window.scrollTo(0, 0));
  await settled(page);
  const talkAt = async (): Promise<Box> => (await boxes(page, ['#plan-talk']))['#plan-talk']!;
  const pinned = await talkAt();

  // Down over FOR YOU's row and the open board, then up over the
  // Blueprint's own parts once they are on screen.
  let y = await wheelAt(page, 'FOR YOU\'s row', await onScreenMiddle(page, '#plan-for-you .plan-fy__row[data-kind="board"]'), 200);
  expect(y, 'down over FOR YOU\'s row').toBeGreaterThan(0);
  expect(await talkAt(), 'Margo stays put over FOR YOU').toEqual(pinned);
  const overRow = y;
  y = await wheelAt(page, 'the open board', await onScreenMiddle(page, '#plan-for-you .plan-fy__board'), 500);
  expect(y, 'down over the board').toBeGreaterThan(overRow);
  expect(await talkAt(), 'Margo stays put over the board').toEqual(pinned);
  await page.evaluate(() => document.getElementById('plan-doc')!.scrollIntoView({ block: 'end' }));
  await settled(page);
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(y);
  expect(await talkAt(), 'Margo stays put').toEqual(pinned);
  for (const [name, selector] of [['the chapter', '#plan-chapter-panel'], ['the road', '#plan-tabs'], ['the Blueprint\'s head', '.plan-doc__head']] as const) {
    const before = await page.evaluate(() => window.scrollY);
    y = await wheelAt(page, name, await onScreenMiddle(page, selector), -120);
    expect(y, `up over ${name}`).toBeLessThan(before);
    expect(await talkAt(), `Margo stays put over ${name}`).toEqual(pinned);
  }
  // Over Margo's short log (nothing to scroll in it) the page moves, and she does not.
  expect(await page.locator('.plan-talk__log').evaluate((log) => log.scrollHeight <= log.clientHeight)).toBe(true);
  const before = await page.evaluate(() => window.scrollY);
  y = await wheelAt(page, 'Margo\'s log', await onScreenMiddle(page, '.plan-talk__log'), -300);
  expect(y, 'up over Margo').toBeLessThan(before);
  expect(await talkAt(), 'Margo stays put over her own log').toEqual(pinned);
});

test('Margo\'s pane width moves as BUILD\'s chat does: drag, Arrow keys, Home and double-click reset; the width is BUILD\'s own, kept over a reload and on BUILD, and the crew rail\'s stays (owner 2026-12-20)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithOneRow(page);
  const handle = page.getByRole('separator', { name: 'Resize Margo\'s pane' });
  await expect(handle).toBeVisible();
  await expect(handle).toHaveAttribute('aria-orientation', 'vertical');
  await expect(handle).toHaveAttribute('title', 'Drag to resize · double-click to reset');
  // Read once it has settled: the reduced-motion rule still eases each change over 0.01ms.
  const width = async (): Promise<number> => (await boxes(page, ['#plan-talk']))['#plan-talk']!.width;
  // Nothing stored: BUILD's default chat width, 30% of the room at 1440.
  await expect.poll(width).toBe(420);
  await expect(handle).toHaveAttribute('aria-valuenow', '420');

  // A drag to the right widens her pane live and stores the width.
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 2, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x + 102, box.y + 200, { steps: 5 });
  await page.mouse.up();
  await expect.poll(width).toBe(520);
  await expect(handle).toHaveAttribute('aria-valuenow', '520');
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem('gru-pane-sizes')))!)).toEqual({ cockpit: { chat: 520, rail: 280 } });
  // BUILD's own floor holds.
  await page.mouse.move(box.x + 102, box.y + 200);
  await page.mouse.down();
  await page.mouse.move(box.x - 600, box.y + 200, { steps: 5 });
  await page.mouse.up();
  await expect.poll(width).toBe(420);
  // The keyboard: Arrow keys move 16px, Home resets.
  await handle.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowRight');
  await expect.poll(width).toBe(452);
  await page.keyboard.press('Home');
  await expect.poll(width).toBe(420);
  await page.keyboard.press('ArrowRight');
  await expect.poll(width).toBe(436);
  // A double-click resets.
  await handle.dblclick();
  await expect.poll(width).toBe(420);

  // Set it again; a reload keeps it, and BUILD opens with its chat at that
  // width, its crew rail where the owner left it.
  await page.evaluate(() => localStorage.setItem('gru-pane-sizes', JSON.stringify({ cockpit: { chat: 420, rail: 333 } })));
  await page.reload();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await handle.focus();
  for (let press = 0; press < 5; press += 1) await page.keyboard.press('ArrowRight');
  await expect.poll(width).toBe(500);
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem('gru-pane-sizes')))!)).toEqual({ cockpit: { chat: 500, rail: 333 } });
  await page.reload();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect.poll(width).toBe(500);
  await page.goto('/');
  await expect(page.locator('#board-view')).toBeVisible();
  const build = await boxes(page, ['#chat-view', '#agents-rail']);
  expect([build['#chat-view']!.width, build['#agents-rail']!.width]).toEqual([500, 333]);
});

test('under 1100px nothing moved: FOR YOU above the switch, no boundary, Margo\'s own view and the Blueprint\'s one at a time (owner 2026-12-20)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1099, height: 800 });
  await planWithOneRow(page);
  await expect(page.locator('#plan-splitter')).toBeHidden();
  await page.locator('#plan-show-doc').click();
  const narrow = await boxes(page, ['#plan-for-you', '#plan-switch', '.plan-room__panes']);
  expect(narrow['#plan-for-you']!.bottom).toBeLessThan(narrow['#plan-switch']!.top);
  expect([narrow['#plan-for-you']!.left, narrow['#plan-switch']!.left, narrow['.plan-room__panes']!.left]).toEqual([20, 20, 20]);
  await expect(page.locator('#plan-talk')).toBeHidden();
  await page.locator('#plan-show-talk').click();
  await expect(page.locator('#plan-talk')).toBeVisible();
  await expect(page.locator('#plan-doc')).toBeHidden();
  // Up to 1100 and back: FOR YOU joins the right column and returns above
  // the switch, its button keeping the focus.
  const act = forYouAct(page, 'questions');
  await act.focus();
  await page.setViewportSize({ width: 1100, height: 800 });
  await expect(page.locator('#plan-splitter')).toBeVisible();
  await expect.poll(async () => {
    const wide = await boxes(page, ['#plan-talk', '#plan-for-you', '#plan-doc']);
    return wide['#plan-for-you']!.left > wide['#plan-talk']!.right && wide['#plan-for-you']!.left === wide['#plan-doc']!.left;
  }, { message: 'FOR YOU at the head of the right column' }).toBe(true);
  await expect(act).toBeFocused();
  // The road's names keep whole words in the narrower column.
  const brokenWords = await page.locator('#plan-tabs .plan-road__name').evaluateAll((names) => names.flatMap((name) => {
    const text = name.firstChild;
    if (!(text instanceof Text)) return [`${name.textContent ?? ''}: not one text`];
    const broken: string[] = [];
    for (const match of (text.data).matchAll(/\S+/g)) {
      const range = document.createRange();
      range.setStart(text, match.index);
      range.setEnd(text, match.index + match[0].length);
      if (new Set([...range.getClientRects()].map((box) => Math.round(box.top))).size > 1) broken.push(match[0]);
    }
    return broken;
  }));
  expect(brokenWords).toEqual([]);
  await page.setViewportSize({ width: 1099, height: 800 });
  await expect(page.locator('#plan-splitter')).toBeHidden();
  await expect.poll(async () => {
    const back = await boxes(page, ['#plan-for-you', '#plan-switch']);
    return back['#plan-for-you']!.bottom < back['#plan-switch']!.top;
  }, { message: 'FOR YOU back above the switch' }).toBe(true);
  await expect(act).toBeFocused();
});
