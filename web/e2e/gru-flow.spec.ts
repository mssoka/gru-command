import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { AUTH, MOCK_BASE, pair } from './break-room-fixture.js';

/**
 * Gru's "How it works" (owner 2026-12-20) in a real browser against the
 * mock: the card a drawing's frame puts in Gru's chat, on reload too; the
 * Blueprint's large view it opens, Play to the decision and a pick; a
 * step's panel; "Ask Gru about this step" with the step on the bubble's
 * chip; the focus back on the card; the view through a board push and a
 * chat frame; a phone; the dark theme. Screenshots of every state go to
 * GRU_FLOW_SHOTS when it is set (the review's evidence), else to the
 * test's output.
 */

const ID = 'exp-a1b2c3d4e5f6';
const CARD = `#chat-log .gru-card[data-explainer="${ID}"]`;
const TITLE = 'How a heist gets merged';
const LAYER = '.plan-flow-layer';

async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.GRU_FLOW_SHOTS ?? test.info().outputPath();
  mkdirSync(dir, { recursive: true });
  // Entrances and glides land first (the caret's blink and the like run on).
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
    .map((animation) => animation.finished.catch(() => undefined))));
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

async function post(page: Page, path: string, body: unknown = {}): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}${path}`, { headers: AUTH, data: body });
  expect(response.ok(), `${path}: ${response.status()}`).toBe(true);
}

/** Paired at a size, the chat caught up; on a phone the chat sheet open. */
async function ready(page: Page, size: { width: number; height: number } = { width: 1440, height: 900 }, dark = false): Promise<void> {
  await page.setViewportSize(size);
  if (dark) await page.addInitScript(() => localStorage.setItem('gru-theme', 'dark'));
  await pair(page);
  await expect(page.locator('#chat-new')).toBeEnabled();
  if (size.width < 1280) {
    await page.locator('#gru-fab').click();
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
  }
}

async function cardDrawn(page: Page): Promise<Locator> {
  await post(page, '/__explainer');
  const card = page.locator(CARD);
  await expect(card.locator('.plan-flow__svg')).toBeVisible();
  return card;
}

/** The card sits inside the chat column: nothing past its edges, no sideways scroll. */
async function fitsTheChat(card: Locator): Promise<void> {
  const fit = await card.evaluate((node) => {
    const log = node.closest('#chat-log')!;
    const box = node.getBoundingClientRect();
    const column = log.getBoundingClientRect();
    return { inside: box.left >= column.left - 0.5 && box.right <= column.right + 0.5, sideways: log.scrollWidth - log.clientWidth, wider: node.scrollWidth - node.clientWidth };
  });
  expect(fit).toEqual({ inside: true, sideways: 0, wider: 0 });
}

const panelTitle = (page: Page): Locator => page.locator(`${LAYER} .plan-flow__p-title`);

/** The large view shows whole: nothing scrolled or left to scroll, and
 * Play (or Pause), a decision's ways when it waits at one, and the foot's
 * "Drawn from" line all inside the window. The road is redrawn after a
 * resize, so it is waited for. */
async function wholeInWindow(page: Page, ways: boolean): Promise<void> {
  const layer = page.locator(LAYER);
  await expect.poll(() => layer.evaluate((node) => [node.scrollTop, Math.max(0, node.scrollHeight - node.clientHeight)])).toEqual([0, 0]);
  const shown = [layer.locator('.plan-flow__play'), layer.locator('.gru-flow__from')];
  if (ways) shown.push(layer.locator('.plan-flow__branch button').first(), layer.locator('.plan-flow__branch button').last());
  for (const target of shown) await expect(target).toBeInViewport({ ratio: 1 });
}

/** How tall the road is drawn, in px. */
const roadHeight = (page: Page): Promise<number> => page.locator(`${LAYER} .plan-flow__canvas`).evaluate((node) => Math.round(node.getBoundingClientRect().height));

/** The card's Tab stops in order, from the stop before it to the one after:
 * what Tab reaches inside it, and that Shift+Tab from its first stop and
 * Tab from its last leave it. */
async function cardStops(page: Page, card: Locator, first: Locator): Promise<string[]> {
  const inCard = (): Promise<string | null> => card.evaluate((node) => {
    const active = document.activeElement as HTMLElement | null;
    return active !== null && node.contains(active) ? active.getAttribute('aria-label') ?? active.textContent : null;
  });
  await first.focus();
  await page.keyboard.press('Shift+Tab');
  expect(await inCard()).toBeNull();
  await expect(card).not.toBeFocused();
  const stops: string[] = [];
  for (;;) {
    await page.keyboard.press('Tab');
    const label = await inCard();
    if (label === null) break;
    stops.push(label);
    expect(stops.length).toBeLessThan(10);
  }
  return stops;
}

test.describe("Gru's How it works", () => {
  test.beforeEach(async ({ page }) => {
    await post(page, '/__reset');
  });

  test('a frame puts the card in the chat with its picture, Open and Play; a reload draws it again', async ({ page }) => {
    const errors: Error[] = [];
    page.on('pageerror', (error) => errors.push(error));
    await ready(page);
    const card = await cardDrawn(page);
    await expect(card.locator('.gru-card__head')).toHaveText(`🗺${TITLE} · 7 steps`);
    await expect(card.getByRole('button', { name: `Open ${TITLE}` })).toBeVisible();
    await expect(card.getByRole('button', { name: `Play ${TITLE}` })).toBeVisible();
    // A still picture: no step is a separate target or Tab stop on the card.
    await expect(card.locator('.plan-flow__steps')).toBeHidden();
    await expect(card.locator('.plan-flow__badge')).toHaveCount(0);
    await fitsTheChat(card);
    await shot(page, 'card-1440-light');
    await page.reload();
    await expect(page.locator('#chat-new')).toBeEnabled();
    await expect(page.locator(CARD)).toHaveCount(1);
    await expect(page.locator(CARD).locator('.plan-flow__svg')).toBeVisible();
    expect(errors).toEqual([]);
  });

  test('the card adds Open and Play to the Tab order, Try again before them when it failed; the picture is no stop and is read as one summary', async ({ page }) => {
    await ready(page);
    const card = await cardDrawn(page);
    const open = card.getByRole('button', { name: `Open ${TITLE}` });
    expect(await cardStops(page, card, open)).toEqual([`Open ${TITLE}`, `Play ${TITLE}`]);
    // The picture's steps are not read one by one: no step, lane or road
    // word of the drawing is in the card's accessibility tree, only the
    // one summary of the road.
    const tree = (await card.ariaSnapshot()).split('\n').map((line) => line.trim());
    expect(tree).toHaveLength(5);
    expect(tree[0]).toBe(`- 'article "How it works: ${TITLE}"':`);
    expect(tree[1]).toBe(`- paragraph: ${TITLE} · 7 steps`);
    expect(tree[2]).toMatch(/^- paragraph: "How a heist gets merged, drawn as a road through five lanes, .* Open it to play it through and open each step\."$/u);
    expect(tree.slice(3)).toEqual([`- button "Open ${TITLE}": Open`, `- button "Play ${TITLE}": Play`]);
    await post(page, '/__explainer', { id: 'exp-0000000000ff' });
    const failed = page.locator('#chat-log .gru-card[data-explainer="exp-0000000000ff"]');
    const again = failed.getByRole('button', { name: 'Try again to show the picture of How the nightly backup works' });
    await expect(again).toBeVisible();
    expect(await cardStops(page, failed, again)).toEqual([
      'Try again to show the picture of How the nightly backup works',
      'Open How the nightly backup works',
      'Play How the nightly backup works',
    ]);
  });

  test('before the picture comes the card says so; when it cannot come it says why and tries again', async ({ page }) => {
    await ready(page);
    await post(page, '/__explainer-reads', { mode: 'hold' });
    await post(page, '/__explainer');
    const card = page.locator(CARD);
    await expect(card.locator('.gru-card__wait')).toHaveText('Drawing the road…');
    await expect(card.getByRole('button', { name: `Open ${TITLE}` })).toBeEnabled();
    await fitsTheChat(card);
    await shot(page, 'card-loading-1440-light');
    await post(page, '/__explainer-reads', { mode: 'fail' });
    await expect(card.locator('.gru-card__why')).toHaveText('The picture did not load: GC would not send it (503).');
    await fitsTheChat(card);
    await shot(page, 'card-failed-1440-light');
    await post(page, '/__explainer-reads', { mode: 'ok' });
    await card.getByRole('button', { name: `Try again to show the picture of ${TITLE}` }).click();
    await expect(card.locator('.plan-flow__svg')).toBeVisible();
    await expect(card.getByRole('button', { name: `Open ${TITLE}` })).toBeFocused();
    // A drawing GC does not have says so on its own card.
    await post(page, '/__explainer', { id: 'exp-0000000000ff' });
    await expect(page.locator('#chat-log .gru-card[data-explainer="exp-0000000000ff"] .gru-card__why')).toHaveText('The picture did not load: GC no longer has this drawing.');
  });

  test("Open shows the Blueprint's large view without a plan's parts; Escape gives the focus back to Open", async ({ page }) => {
    await ready(page);
    const card = await cardDrawn(page);
    const open = card.getByRole('button', { name: `Open ${TITLE}` });
    await open.click();
    const layer = page.getByRole('dialog', { name: TITLE });
    await expect(layer).toBeVisible();
    await expect(layer.locator('.plan-flow__head-note')).toHaveText('YouGruMinionsPerkinsGC');
    await expect(layer.locator('.gru-flow__from')).toHaveText(/^Drawn from: docs\/HEISTS\.md, src\/dispatch\/perkins-review\/policy\.ts, the board · Gru drew it on 20 December 2026 at \d\d:\d\d$/u);
    await expect(layer.locator('.plan-flow__step')).toHaveCount(7);
    await expect(layer.locator('.plan-flow__badge, .plan-flow__tag, .plan-flow__notes:not([hidden])')).toHaveCount(0);
    await expect(layer.getByRole('button', { name: 'Play' })).toBeFocused();
    await expect(layer).not.toContainText('Margo');
    await shot(page, 'view-1440-light');
    // Behind the scenes on request: the tests and CI join the road.
    await layer.getByText('Show what happens behind the scenes').click();
    await expect(layer.locator('.plan-flow__step')).toHaveCount(9);
    await page.keyboard.press('Escape');
    await expect(layer).toHaveCount(0);
    await expect(open).toBeFocused();
  });

  test('Play on the card opens it playing; it waits at the decision, and a pick goes on', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await ready(page);
    const card = await cardDrawn(page);
    const play = card.getByRole('button', { name: `Play ${TITLE}` });
    await play.click();
    const layer = page.locator(LAYER);
    await expect(layer.getByRole('button', { name: 'Pause' })).toBeFocused();
    const ways = layer.locator('.plan-flow__branch button');
    await expect(ways).toHaveText(['Passes', 'Needs work'], { timeout: 15_000 });
    await expect(layer.locator('.plan-flow__caption')).toHaveText('4Perkins passes it? Pick a way to go on:');
    // The whole view fits 1440x900 without scrolling: Pause, the ways, the foot.
    await wholeInWindow(page, true);
    await shot(page, 'play-decision-1440-light');
    // A window made taller draws the road taller; back to 900 it fits again.
    const at900 = await roadHeight(page);
    await page.setViewportSize({ width: 1440, height: 1000 });
    await expect.poll(() => roadHeight(page)).toBeGreaterThan(at900);
    await wholeInWindow(page, true);
    await page.setViewportSize({ width: 1440, height: 900 });
    await expect.poll(() => roadHeight(page)).toBe(at900);
    await wholeInWindow(page, true);
    await ways.first().click();
    await expect(layer.locator('.plan-flow__node.is-lit')).toHaveAttribute('data-step', 'pr', { timeout: 10_000 });
    // The pressed way is gone once picked (the Blueprint's behaviour too):
    // ✕ Close puts the view away.
    await layer.getByRole('button', { name: 'Close the expanded view' }).click();
    await expect(layer).toHaveCount(0);
    await expect(play).toBeFocused();
  });

  test("a step's panel says what happens, who does it and where it leads", async ({ page }) => {
    await ready(page);
    const card = await cardDrawn(page);
    await card.getByRole('button', { name: `Open ${TITLE}` }).click();
    await wholeInWindow(page, false);
    await page.locator(`${LAYER} .plan-flow__step[data-step="review"]`).click();
    // With a step's panel open beside it the whole view still fits.
    await wholeInWindow(page, false);
    await expect(page.locator(`${LAYER} .plan-flow__panel`)).toBeInViewport({ ratio: 1 });
    const panel = page.locator(`${LAYER} .plan-flow__panel`);
    await expect(panelTitle(page)).toHaveText('Perkins passes it?');
    await expect(panel).toContainText('Perkins reviews the change against the heist and the review policy.');
    await expect(panel.locator('.gru-flow__facts')).toHaveText('Who does itPerkinsWhere it leadsIt goes one of two ways:Passes → A pull request opensNeeds work → A minion builds it in a copy of the repository');
    await expect(panel).not.toContainText('Change this step');
    await expect(panel.getByRole('textbox', { name: 'Ask Gru about this step' })).toBeVisible();
    await shot(page, 'step-panel-1440-light');
  });

  test('Ask Gru about this step: the words go to the chat with the step on the chip, and Go to the chat gets there', async ({ page }) => {
    await ready(page);
    const card = await cardDrawn(page);
    await card.getByRole('button', { name: `Open ${TITLE}` }).click();
    await page.locator(`${LAYER} .plan-flow__step[data-step="review"]`).click();
    const box = page.getByRole('textbox', { name: 'Ask Gru about this step' });
    await box.fill('What does Perkins look at first?');
    await shot(page, 'ask-before-1440-light');
    await page.getByRole('button', { name: 'Ask Gru about: Perkins passes it?' }).click();
    const status = page.locator(`${LAYER} .plan-flow__talk-status`);
    await expect(status).toHaveText('Sent. Gru answers in the chat, under your question.');
    await expect(box).toHaveValue('');
    const toChat = page.getByRole('button', { name: 'Go to the chat' });
    await expect(toChat).toBeVisible();
    await shot(page, 'ask-after-1440-light');
    await toChat.click();
    await expect(page.locator(LAYER)).toHaveCount(0);
    const bubble = page.locator('#chat-log .msg--user', { hasText: 'What does Perkins look at first?' });
    await expect(bubble.locator('.about-chip')).toHaveText(`🗺About: ${TITLE} · Perkins passes it?`);
    await expect(page.locator('#chat-input')).toBeFocused();
    await expect(page.locator('#chat-log .msg--gru', { hasText: 'What does Perkins look at first?' })).toBeVisible();
  });

  test('the view keeps its place through a board push, a chat frame and a reconnect', async ({ page }) => {
    await ready(page);
    const card = await cardDrawn(page);
    const open = card.first().getByRole('button', { name: `Open ${TITLE}` });
    await open.click();
    await page.locator(`${LAYER} .plan-flow__step[data-step="build"]`).click();
    const box = page.getByRole('textbox', { name: 'Ask Gru about this step' });
    await box.fill('Half typed');
    await box.focus();
    await post(page, '/__pulse');
    await post(page, '/__explainer');
    await expect(page.locator('#chat-log .gru-card')).toHaveCount(2);
    await post(page, '/__drop');
    await expect(page.locator('#chat-new')).toBeEnabled();
    await expect(page.locator(LAYER)).toHaveCount(1);
    await expect(panelTitle(page)).toHaveText('A minion builds it in a copy of the repository');
    await expect(box).toHaveValue('Half typed');
    await expect(box).toBeFocused();
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator(LAYER)).toHaveCount(0);
    await expect(open).toBeFocused();
  });

  test('drawn in the middle of Gru’s turn (his curl running), the card sits between his words, live and after a reload', async ({ page }) => {
    await ready(page);
    await page.locator('#chat-input').fill('how does a heist get merged?');
    await page.locator('#chat-input').press('Enter');
    await expect(page.locator('#chat-log .msg--gru', { hasText: 'Ask me about any step.' })).toBeVisible();
    const order = (): Promise<string[]> => page.locator('#chat-log').evaluate((log) => [...log.children]
      .filter((node) => node.matches('.msg, .service-band, .gru-card'))
      .map((node) => node.matches('.gru-card') ? `card ${(node as HTMLElement).dataset.explainer}`
        : node.matches('.service-band') ? `band ${[...node.querySelectorAll<HTMLElement>('.tool-line')].map((line) => line.dataset.toolName).join(',')}`
          : `${node.matches('.msg--user') ? 'you' : 'gru'}: ${node.querySelector('.msg__body')?.textContent?.trim() ?? node.textContent?.trim()}`));
    const expected = [
      'you: how does a heist get merged?',
      'gru: Let me draw that road for you, boss.',
      'band Bash',
      `card ${ID}`,
      'gru: Here it is: open it to walk through it, or press Play. Ask me about any step.',
    ];
    await expect.poll(order).toEqual(expected);
    await expect(page.locator(`${CARD} .plan-flow__svg`)).toBeVisible();
    await expect(page.locator('#chat-log .msg--streaming, #chat-log .tool-line--active')).toHaveCount(0);
    await shot(page, 'card-mid-turn-1440-light');
    await page.reload();
    await expect(page.locator('#chat-new')).toBeEnabled();
    await expect.poll(order).toEqual(expected);
    await expect(page.locator(`${CARD} .plan-flow__svg`)).toBeVisible();
  });

  test('drawn with no turn running, the card stands on its own and the next reply starts below it', async ({ page }) => {
    await ready(page);
    await post(page, '/__explainer');
    await expect(page.locator(CARD)).toBeVisible();
    await page.locator('#chat-input').fill('thanks');
    await page.locator('#chat-input').press('Enter');
    const reply = page.locator('#chat-log .msg--gru', { hasText: 'You said: "thanks"' });
    await expect(reply).toBeVisible();
    expect(await page.locator(CARD).evaluate((card) => {
      const after = [...card.parentElement!.children].slice([...card.parentElement!.children].indexOf(card) + 1);
      return after.some((node) => node.matches('.msg--gru') && node.textContent!.includes('You said: "thanks"'));
    })).toBe(true);
    expect(await page.locator(CARD).locator('.msg').count()).toBe(0);
  });

  test('on a phone the card fits the chat sheet, the view fills the screen and a step opens as a sheet', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await ready(page, { width: 390, height: 844 });
    const card = await cardDrawn(page);
    await fitsTheChat(card);
    await shot(page, 'card-390-light');
    await card.getByRole('button', { name: `Open ${TITLE}` }).click();
    const box = await page.locator('.plan-flow-layer__box').boundingBox();
    expect(box).toMatchObject({ x: 0, y: 0, width: 390 });
    await shot(page, 'view-390-light');
    await page.locator(`${LAYER} .plan-flow__step[data-step="heist"]`).click();
    const panel = page.locator(`${LAYER} .plan-flow__panel`);
    await expect(panel).toHaveAttribute('data-open', 'true');
    await expect(panelTitle(page)).toBeFocused();
    const sheet = await panel.boundingBox();
    expect(sheet!.y + sheet!.height).toBeCloseTo(844, 0);
    await shot(page, 'step-panel-390-light');
    // Escape closes the step, then the view; the chat sheet stays open
    // with the focus back on Open.
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    await expect(page.locator(LAYER)).toHaveCount(0);
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
    await expect(card.getByRole('button', { name: `Open ${TITLE}` })).toBeFocused();
  });

  test('the card fits the chat at its narrowest and widest: the pane dragged both ways, and a 320 px phone', async ({ page }) => {
    await ready(page);
    const card = await cardDrawn(page);
    const handle = page.locator('#splitter-chat');
    const chat = page.locator('#chat-view');
    // Each Arrow press moves the boundary 16 px; at the pane's limit it
    // stops (the page may be zoomed, so the limit is read, not assumed).
    const width = async (): Promise<number> => Math.round((await chat.boundingBox())!.width);
    const pressToLimit = async (key: string): Promise<number> => {
      // A window resize is laid out on the next frames; the presses come after.
      await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await handle.focus();
      await expect(handle).toBeFocused();
      let last = -1;
      // Press in fives until five presses move nothing: the limit.
      await expect.poll(async () => {
        for (let press = 0; press < 5; press += 1) await page.keyboard.press(key);
        const now = await width();
        const stopped = now === last;
        last = now;
        return stopped;
      }).toBe(true);
      return last;
    };
    const narrowest = await pressToLimit('ArrowLeft');
    await fitsTheChat(card);
    // The widest pane needs room for the board beside it.
    await page.setViewportSize({ width: 1920, height: 1080 });
    expect(await pressToLimit('ArrowRight')).toBeGreaterThan(narrowest);
    await fitsTheChat(card);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.locator('#gru-fab').click();
    await expect(page.locator('#chat-sheet')).toHaveAttribute('data-open', 'true');
    await fitsTheChat(card);
    await expect(card.getByRole('button', { name: `Play ${TITLE}` })).toBeInViewport();
  });

  test('dark: the card, the view and a step read on the dark theme', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await ready(page, { width: 1440, height: 900 }, true);
    const card = await cardDrawn(page);
    await expect(page.locator('html')).toHaveClass(/dark/u);
    await post(page, '/__explainer', { id: 'exp-0000000000ff' });
    await expect(page.locator('#chat-log .gru-card__why')).toBeVisible();
    await shot(page, 'card-failed-1440-dark');
    await card.getByRole('button', { name: `Open ${TITLE}` }).click();
    await expect(page.getByRole('dialog', { name: TITLE })).toBeVisible();
    await shot(page, 'view-1440-dark');
    await page.keyboard.press('Escape');
    await card.getByRole('button', { name: `Play ${TITLE}` }).click();
    const ways = page.locator(`${LAYER} .plan-flow__branch button`);
    await expect(ways).toHaveCount(2, { timeout: 15_000 });
    await ways.first().scrollIntoViewIfNeeded();
    await shot(page, 'play-decision-1440-dark');
    await page.locator(`${LAYER} .plan-flow__step[data-step="review"]`).click();
    await wholeInWindow(page, true);
    await shot(page, 'step-panel-1440-dark');
    await page.getByRole('textbox', { name: 'Ask Gru about this step' }).fill('What does Perkins look at first?');
    await shot(page, 'ask-before-1440-dark');
    await page.getByRole('button', { name: 'Ask Gru about: Perkins passes it?' }).click();
    await expect(page.locator(`${LAYER} .plan-flow__talk-status`)).toHaveText('Sent. Gru answers in the chat, under your question.');
    await shot(page, 'ask-after-1440-dark');
  });

  test('Ask Gru by keyboard keeps the focus on Ask Gru while the question goes and after, sent or refused; Escape closes the step, then the view', async ({ page }) => {
    // Holds Ask Gru's chat frame until let go (`__send`), or sends it about
    // a drawing GC does not have, so GC refuses it (`__refuse`).
    await page.addInitScript(() => {
      const w = window as unknown as { __refuse: boolean; __held: (() => void)[]; __send: () => void };
      w.__refuse = false;
      w.__held = [];
      w.__send = () => { for (const go of w.__held.splice(0)) go(); };
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (this: WebSocket, data: string | ArrayBufferLike | Blob | ArrayBufferView) {
        const frame = typeof data === 'string' && data.includes('"explainer"') ? JSON.parse(data) as { about?: { kind?: string; id?: string } } : null;
        if (frame?.about?.kind !== 'explainer') return send.call(this, data);
        if (w.__refuse) frame.about.id = 'exp-000000000000';
        w.__held.push(() => send.call(this, JSON.stringify(frame)));
      };
    });
    await ready(page);
    const card = await cardDrawn(page);
    const open = card.getByRole('button', { name: `Open ${TITLE}` });
    const layer = page.locator(LAYER);
    for (const refused of [false, true]) {
      await page.evaluate((on) => { (window as unknown as { __refuse: boolean }).__refuse = on; }, refused);
      await open.click();
      await layer.locator('.plan-flow__step[data-step="review"]').click();
      await page.getByRole('textbox', { name: 'Ask Gru about this step' }).fill('What does Perkins look at first?');
      const ask = page.getByRole('button', { name: 'Ask Gru about: Perkins passes it?' });
      await ask.focus();
      await page.keyboard.press('Enter');
      const status = layer.locator('.plan-flow__talk-status');
      await expect(status).toHaveText('Sending to Gru…');
      await expect(ask, 'while it goes').toBeFocused();
      await expect(ask).toHaveAttribute('aria-disabled', 'true');
      await page.evaluate(() => (window as unknown as { __send: () => void }).__send());
      await expect(status).toHaveText(refused ? /^Not sent: / : 'Sent. Gru answers in the chat, under your question.');
      await expect(ask, 'after').toBeFocused();
      await expect(ask).not.toHaveAttribute('aria-disabled');
      await page.keyboard.press('Escape');
      await expect(layer.locator('.plan-flow__panel'), 'Escape closes the step').toBeHidden();
      await page.keyboard.press('Escape');
      await expect(layer, 'Escape closes the view').toHaveCount(0);
      await expect(open).toBeFocused();
    }
  });
});
