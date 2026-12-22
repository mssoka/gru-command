import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { answerQuestions, forYouRow } from './for-you.js';

/**
 * "How it works", the flow diagram (#693 phase 2), against the mock's plan
 * routes and scripted planner (web/mock/plans.ts): the Blueprint shows the
 * whole road with "Expand", and the large view shows the decision and
 * the end at 1440 without scrolling; the deck's end screen opens the large
 * view; a dashed step goes to its card and is drawn solid once it is
 * answered; Change my answer opens the deck at the card, which waits out the
 * quiet window while another card waits; a branch's
 * words on the road take a tap; Play walks to a decision and goes the way
 * picked; on a phone the large view fills the screen and swipes sideways.
 * One page with the Blueprint: an earlier version draws its own flow to
 * read only, What changed? sets the drawing aside and says so, and a
 * step's panel leads to What Margo assumed.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';

async function control(page: Page, route: string): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}${route}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(response.status(), route).toBe(200);
}

/** A plan with her first draft and two cards waiting: "Where does the list
 * live?" (options) and "How do you two sign in?" (keep). */
async function planWithFlow(page: Page): Promise<void> {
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
  await expect(forYouRow(page, 'questions')).toContainText('Margo has 2 questions');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await blueprintPane(page);
  // A plan opens on The idea (owner ruling 2026-12-19, option A): the
  // diagram is in How it works.
  await page.locator('#plan-tab-flow').click();
  await expect(page.locator('#plan-flow')).toBeVisible();
}

/** Below 1100px the room shows one pane, and a plan begun with no
 * Blueprint opens on Margo: these tests are about the Blueprint. */
async function blueprintPane(page: Page): Promise<void> {
  if (await page.locator('#plan-show-doc').isVisible()) await page.locator('#plan-show-doc').click();
}

/** Margo's two cards answered, her turn over, and the draft she drew from
 * them agreed on the page (#808): with no repository yet, nothing waits in
 * the plan, and FOR YOU above the room is its one thin dashed line. Back at
 * How it works after her new version. */
async function nothingWaits(page: Page): Promise<void> {
  await answerQuestions(page);
  const layer = page.locator('#plan-deck-layer');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await layer.locator('.plan-deck__card--end').getByRole('button', { name: 'Done' }).click();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  // The one thing left is the draft to agree.
  await expect(forYouRow(page, 'agree')).toHaveCount(1);
  await page.locator('#plan-tab-build').click();
  await page.locator('#plan-build').getByRole('button', { name: 'Agree the Blueprint' }).click();
  await expect(page.locator('#plan-build .plan-waves__state')).toHaveCount(0);
  await expect(page.locator('#plan-for-you')).toHaveAttribute('data-state', 'clear');
  await page.locator('#plan-tab-flow').click();
  await expect(page.locator('#plan-flow')).toBeVisible();
}

// The large view moves the diagram out of #plan-flow into a layer over the page.
const step = (page: Page, id: string) => page.locator(`.plan-flow__step[data-step="${id}"]`);
const node = (page: Page, id: string) => page.locator(`.plan-flow__node[data-step="${id}"]`);
const panel = (page: Page) => page.locator('.plan-flow__panel');
const large = (page: Page) => page.locator('.plan-flow-layer');
const bar = (page: Page) => page.locator('.plan-flow__bar');

async function openLarge(page: Page): Promise<void> {
  await page.locator('#plan-flow').getByRole('button', { name: 'Expand' }).click();
  await expect(large(page)).toBeVisible();
}

/** Records every word #plan-turn shows from now on: a turn that starts,
 * even late, leaves a word other than "ready". */
async function watchTurns(page: Page): Promise<void> {
  await page.evaluate(() => {
    const turn = document.querySelector('#plan-turn')!;
    const seen: string[] = [];
    (window as unknown as { __turnWords: string[] }).__turnWords = seen;
    new MutationObserver(() => seen.push(turn.textContent ?? '')).observe(turn, { childList: true, characterData: true, subtree: true });
  });
}

/** No turn started over a window longer than any delay a turn could start after. */
async function noTurnStarted(page: Page): Promise<void> {
  await page.waitForTimeout(3000);
  const words = await page.evaluate(() => (window as unknown as { __turnWords: string[] }).__turnWords);
  expect(words.filter((word) => word !== 'ready')).toEqual([]);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
}

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('the Blueprint shows the road as a picture; the large view shows the decision and the end at 1440 without scrolling, and Escape puts it away', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  const flow = page.locator('#plan-flow');
  await expect(flow.locator('.plan-flow__heading')).toHaveText('How it works');
  // The picture: no step a Tab stop (its size: the chapter test below).
  await expect(flow.locator('.plan-flow__steps')).toBeHidden();
  const seeLarge = flow.getByRole('button', { name: 'Expand' });
  await seeLarge.click();
  const dialog = page.getByRole('dialog', { name: 'How Pantry Pal works' });
  await expect(dialog).toBeVisible();
  await expect(bar(page).getByRole('button', { name: 'Play' })).toBeFocused();
  // The decision, both ways and the end, whole, in the window as it opens.
  expect(await page.locator('.plan-flow-layer .plan-flow__view').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  expect(await large(page).evaluate((element) => element.scrollTop)).toBe(0);
  for (const id of ['start', 'signal', 'hold', 'update', 'end']) await expect(step(page, id)).toBeInViewport({ ratio: 0.99 });
  await expect(page.locator('.plan-flow__pill[data-edge="signal>hold"]')).toBeInViewport({ ratio: 0.99 });
  // A step opens beside the road: the bar and the road stay where they were.
  const before = (await bar(page).boundingBox())!;
  await step(page, 'add').click();
  await expect(panel(page)).toBeVisible();
  const after = (await bar(page).boundingBox())!;
  expect(Math.abs(after.y - before.y)).toBeLessThan(2);
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await expect(large(page)).toBeVisible();
  // The page behind is out of reach.
  const behind = (): Promise<boolean> => page.locator('#plan-input').evaluate((element) => element.closest('[inert]') !== null);
  expect(await behind()).toBe(true);
  await page.keyboard.press('Escape');
  await expect(large(page)).toHaveCount(0);
  await expect(seeLarge).toBeFocused();
  expect(await behind()).toBe(false);
});

test('Expand sits on the heading\'s line, under the picture on a phone, never on the drawing; a tap on the picture opens the large view', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  const flow = page.locator('#plan-flow');
  const seeLarge = flow.getByRole('button', { name: 'Expand' });
  const sizes = [[1440, 900], [1024, 768], [390, 844]] as const;
  for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await blueprintPane(page);
    await seeLarge.scrollIntoViewIfNeeded();
    const button = (await seeLarge.boundingBox())!;
    const picture = (await flow.locator('.plan-flow__view').boundingBox())!;
    const heading = (await flow.locator('.plan-flow__heading').boundingBox())!;
    const overlaps = button.x < picture.x + picture.width && picture.x < button.x + button.width && button.y < picture.y + picture.height && picture.y < button.y + button.height;
    expect(overlaps, `${width}: Expand on the drawing`).toBe(false);
    if (width > 640) {
      // On the heading's line, on the right.
      expect(button.y + button.height / 2, `${width}: off the heading's line`).toBeGreaterThan(heading.y);
      expect(button.y + button.height / 2, `${width}: off the heading's line`).toBeLessThan(heading.y + heading.height);
      expect(Math.abs(button.x + button.width - (picture.x + picture.width)), `${width}: not on the right`).toBeLessThan(2);
    } else {
      // Under the picture, full width.
      expect(button.y, `${width}: not under the picture`).toBeGreaterThanOrEqual(picture.y + picture.height);
      expect(Math.abs(button.width - picture.width), `${width}: not full width`).toBeLessThan(2);
    }
  }
  // A tap anywhere on the picture still opens the large view.
  await page.setViewportSize({ width: 1024, height: 768 });
  await flow.locator('.plan-flow__view').click({ position: { x: 40, y: 30 } });
  await expect(page.getByRole('dialog', { name: 'How Pantry Pal works' })).toBeVisible();
});

test('the deck\'s end screen leads to "How it works": the deck closes and the large view opens', async ({ page }) => {
  await planWithFlow(page);
  await answerQuestions(page);
  const layer = page.locator('#plan-deck-layer');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  const end = layer.locator('.plan-deck__card--end');
  await expect(end).toBeVisible();
  await expect(page.locator('.plan-deck')).toHaveAttribute('data-flow', 'true');
  await end.getByRole('button', { name: 'See how Pantry Pal works' }).click();
  await expect(layer).toBeHidden();
  await expect(page.getByRole('dialog', { name: 'How Pantry Pal works' })).toBeVisible();
  await expect(bar(page).getByRole('button', { name: 'Play' })).toBeFocused();
  await expect(step(page, 'end')).toBeInViewport({ ratio: 0.99 });
  await page.locator('.plan-flow__close-large').click();
  const seeLarge = page.locator('#plan-flow').getByRole('button', { name: 'Expand' });
  await expect(seeLarge).toBeFocused();
  // In sight with the focus, however far the deck left the page.
  await expect(seeLarge).toBeInViewport();
});

test('a dashed step goes to its card in the deck, and is drawn solid once the card is answered', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  await expect(node(page, 'add')).toHaveClass(/is-dashed/u);
  await openLarge(page);
  await step(page, 'add').click();
  await expect(panel(page)).toContainText("Margo isn't sure. This step waits on your answer to:How do you two sign in?");
  await panel(page).getByRole('button', { name: 'Answer it: How do you two sign in?' }).click();
  const layer = page.locator('#plan-deck-layer');
  await expect(layer).toBeVisible();
  await expect(large(page)).toHaveCount(0);
  await expect(layer.locator('.plan-deck__question')).toHaveText('How do you two sign in?');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await layer.getByRole('button', { name: 'Close' }).click();
  await expect(layer).toBeHidden();
  await expect(node(page, 'add')).not.toHaveClass(/is-dashed/u);
  await expect(node(page, 'add')).toHaveClass(/is-chosen/u);
  await expect(step(page, 'add')).toHaveAttribute('aria-label', '2. You: You add oat milk, Sign in with a link sent by email · kept.');
  // Opened again, the panel is still on the step and says what decided it now.
  await openLarge(page);
  await expect(panel(page)).toBeVisible();
  await expect(panel(page)).toContainText('Your answer to “How do you two sign in?”');
  await expect(panel(page)).not.toContainText("Margo isn't sure");
});

test('Change my answer opens the deck at the card, and "Your answer is newer" shows until she redraws', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  // Answer "How do you two sign in?" and write to her: she draws it in.
  await openLarge(page);
  await step(page, 'add').click();
  await panel(page).getByRole('button', { name: 'Answer it: How do you two sign in?' }).click();
  const layer = page.locator('#plan-deck-layer');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await layer.getByRole('button', { name: 'Close' }).click();
  await page.locator('#plan-input').fill('Sounds right.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await openLarge(page);
  await expect(panel(page)).toContainText('✓ You chose: Sign in with a link sent by email · kept');
  await expect(panel(page)).not.toContainText('Your answer is newer');

  // Change my answer: the deck opens at that card, to change it; another card still waits, so the 90s quiet window has not elapsed.
  const messages = await page.locator('#plan-log .plan-msg').count();
  await watchTurns(page);
  await panel(page).getByRole('button', { name: 'Change my answer to: How do you two sign in?' }).click();
  await expect(layer).toBeVisible();
  await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Question 2 of 2 · Changing your answer');
  await expect(layer.locator('.plan-deck__question')).toHaveText('How do you two sign in?');
  await layer.locator('[data-choice="change"]').click();
  await layer.locator('[data-deck-field="words"]').fill('A four-digit code');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  // The card that still waits is up next.
  await expect(layer.locator('.plan-deck__question')).toHaveText('Where does the list live?');
  await layer.getByRole('button', { name: 'Close' }).click();
  await noTurnStarted(page);
  await expect(page.locator('#plan-log .plan-msg')).toHaveCount(messages);

  await expect(node(page, 'add')).toHaveClass(/is-changed/u);
  await expect(step(page, 'add')).toHaveAttribute('aria-label', /Your answer is newer than this version\.$/u);
  await openLarge(page);
  await expect(panel(page)).toContainText('Your answer to “How do you two sign in?” is newer than this version. “You add oat milk” was drawn without it, so Margo redraws it.');
  await expect(panel(page)).toContainText('✓ You chose: Change to: A four-digit code');
});

test('a branch\'s words on the road take a tap: ahead of time, and while Play waits there', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  await openLarge(page);
  const noSignal = page.locator('.plan-flow__pill[data-edge="signal>hold"]');
  const yes = page.locator('.plan-flow__pill[data-edge="signal>update"]');
  // A real click: Playwright clicks only where the words get the click, nothing over them.
  await noSignal.click();
  await expect(noSignal).toHaveClass(/is-pick/u);
  await expect(page.locator('.plan-flow__caption')).toHaveText('When Play reaches “Signal in the shop?”, it goes “No signal”.');
  // A target of 24 px or more.
  const box = await noSignal.boundingBox();
  expect(box!.height).toBeGreaterThanOrEqual(24);
  await yes.click();
  await expect(yes).toHaveClass(/is-pick/u);
  await expect(noSignal).not.toHaveClass(/is-pick/u);
  const next = bar(page).getByRole('button', { name: 'Next step' });
  for (let press = 0; press < 8; press += 1) await next.click();
  await expect(node(page, 'update')).toHaveClass(/is-lit/u);
});

test('Play walks the usual way, waits at the decision, and goes the way picked', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  await openLarge(page);
  const next = bar(page).getByRole('button', { name: 'Next step' });
  for (let press = 0; press < 7; press += 1) await next.click();
  await expect(node(page, 'signal')).toHaveClass(/is-lit/u);
  await expect(page.locator('.plan-flow__caption')).toHaveText('7Signal in the shop? Pick a way to go on:');
  // While Play waits, the way's words on the road take the pick too.
  await page.locator('.plan-flow__pill[data-edge="signal>hold"]').click();
  const ways = page.locator('.plan-flow__branch button');
  await expect(ways).toHaveCount(0);
  await bar(page).getByRole('button', { name: 'Start again' }).click();
  for (let press = 0; press < 7; press += 1) await next.click();
  await expect(ways).toHaveText(['Yes', 'No signal']);
  await ways.filter({ hasText: 'No signal' }).click();
  await expect(ways).toHaveCount(0);
  await next.click();
  await expect(node(page, 'hold')).toHaveClass(/is-lit/u);
  await expect(page.locator('.plan-flow__road--prog.is-walked[data-edge="signal>hold"]')).toHaveCount(1);
  await expect(page.locator('.plan-flow__road--prog.is-walked[data-edge="signal>update"]')).toHaveCount(0);
  // Play runs on by itself to the end.
  await bar(page).getByRole('button', { name: 'Play on' }).click();
  await expect(node(page, 'end')).toHaveClass(/is-lit/u, { timeout: 10_000 });
  await expect(bar(page).getByRole('button', { name: 'Play again' })).toBeVisible();
});

test('on a phone the large view fills the screen, the road swipes sideways, and a step opens as a sheet with the focus in it', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await planWithFlow(page);
  await openLarge(page);
  const box = await page.locator('.plan-flow-layer__box').boundingBox();
  expect([box!.x, box!.width]).toEqual([0, 390]);
  const view = page.locator('.plan-flow-layer .plan-flow__view');
  expect(await view.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await expect(page.locator('.plan-flow__more--right')).toBeVisible();
  // A tap on a step near the edge opens it: its focus does not move the road from under the finger.
  await step(page, 'buzz').click();
  await expect(panel(page)).toBeInViewport();
  await expect(page.locator('.plan-flow__p-title')).toHaveText('Their phone buzzes');
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await view.evaluate((element) => { element.scrollLeft = 0; });
  // The hint sits under the road: no step's words under it.
  const hint = (await page.locator('.plan-flow__more--right').boundingBox())!;
  const canvas = (await page.locator('.plan-flow-layer .plan-flow__canvas').boundingBox())!;
  expect(hint.y).toBeGreaterThanOrEqual(canvas.y + canvas.height - 1);
  await view.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  await expect(step(page, 'end')).toBeInViewport();
  const roadBefore = (await view.boundingBox())!;
  await step(page, 'end').click();
  await expect(panel(page)).toBeInViewport();
  await expect(page.locator('.plan-flow__p-title')).toBeFocused();
  // A sheet over the foot of the screen, the full width: the road stays where it was.
  await expect.poll(async () => {
    const sheet = (await panel(page).boundingBox())!;
    return [Math.round(sheet.x), Math.round(sheet.width), Math.round(sheet.y + sheet.height)];
  }).toEqual([0, 390, 844]);
  expect(Math.abs((await view.boundingBox())!.y - roadBefore.y)).toBeLessThan(2);
});

test.describe('with a touchscreen', () => {
  test.use({ hasTouch: true });

  test('on a phone a touch on a step near the road\'s edge opens its sheet, and the sheet is up again when the large view opens again', async ({ page }) => {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.setViewportSize({ width: 390, height: 844 });
    await planWithFlow(page);
    await openLarge(page);
    // A touch sends pointerup before the focus it gives: the road must not move from under the finger.
    await step(page, 'buzz').tap();
    await expect(panel(page)).toBeInViewport();
    await expect(page.locator('.plan-flow__p-title')).toHaveText('Their phone buzzes');
    // ✕ Close, then Expand: the step left open comes up as a sheet, on the screen.
    await page.locator('.plan-flow__close-large').tap();
    await page.locator('.plan-flow__large').tap();
    await expect(panel(page)).toBeInViewport();
    await expect.poll(async () => {
      const sheet = (await panel(page).boundingBox())!;
      return Math.round(sheet.y + sheet.height);
    }).toBe(844);
  });
});

test('at 1024 ‹ and › move the road by most of a view, are off at their ends, and a step opened or reached by Play comes into view; opening a step moves neither the bar nor the road', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1024, height: 768 });
  await planWithFlow(page);
  await openLarge(page);
  const view = page.locator('.plan-flow-layer .plan-flow__view');
  const back = page.getByRole('button', { name: 'Back along the road' });
  const on = page.getByRole('button', { name: 'On along the road' });
  // The road is wider than the view at the floor: › leads on, ‹ is off.
  expect(await view.evaluate((element) => element.scrollWidth > element.clientWidth + 2)).toBe(true);
  await expect(back).toBeDisabled();
  await expect(on).toBeEnabled();
  const width = await view.evaluate((element) => element.clientWidth);
  await on.click();
  await expect.poll(() => view.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  const moved = await view.evaluate((element) => element.scrollLeft);
  const most = await view.evaluate((element) => Math.min(element.scrollWidth - element.clientWidth, Math.round(element.clientWidth * 0.8)));
  expect(Math.abs(moved - most)).toBeLessThan(2);
  expect(moved).toBeLessThanOrEqual(width);
  await expect(back).toBeEnabled();
  await view.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  await expect(on).toBeDisabled();
  await back.click();
  await expect.poll(() => view.evaluate((element) => element.scrollLeft)).toBeLessThan(moved + width);
  // Back to the start: a step off to the right comes into view when its panel opens from the keyboard.
  await view.evaluate((element) => { element.scrollLeft = 0; });
  await step(page, 'start').focus();
  await page.keyboard.press('End');
  await expect(step(page, 'end')).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(panel(page)).toBeVisible();
  await expect(step(page, 'end')).toBeInViewport({ ratio: 0.9 });
  await page.keyboard.press('Escape');
  // And when Play moves on to it.
  await view.evaluate((element) => { element.scrollLeft = 0; });
  const next = bar(page).getByRole('button', { name: 'Next step' });
  for (let press = 0; press < 7; press += 1) await next.click();
  await page.locator('.plan-flow__branch button').filter({ hasText: 'Yes' }).click();
  await next.click();
  await expect(node(page, 'update')).toHaveClass(/is-lit/u);
  await expect(step(page, 'update')).toBeInViewport({ ratio: 0.9 });
  // Opening a step moves neither the bar nor the road; the heading row and the bar do not wrap.
  await view.evaluate((element) => { element.scrollLeft = 0; });
  const [barBefore, viewBefore, closeBefore] = [(await bar(page).boundingBox())!, (await view.boundingBox())!, (await page.locator('.plan-flow__close-large').boundingBox())!];
  await step(page, 'add').click();
  await expect(panel(page)).toBeVisible();
  const [barAfter, viewAfter, closeAfter] = [(await bar(page).boundingBox())!, (await view.boundingBox())!, (await page.locator('.plan-flow__close-large').boundingBox())!];
  expect([Math.abs(barAfter.y - barBefore.y) < 2, Math.abs(barAfter.height - barBefore.height) < 2, Math.abs(viewAfter.y - viewBefore.y) < 2, Math.abs(closeAfter.y - closeBefore.y) < 2]).toEqual([true, true, true, true]);
});

/** The drawing in the chapter as the owner sees it: its scale (rendered
 * width over its own), the room around it, and whether it moves sideways. */
async function chapterDrawing(page: Page): Promise<{ readonly scale: number; readonly frameBottom: number; readonly panelBottom: number; readonly freeUnder: number; readonly sideways: boolean; readonly canvasWidth: number; readonly viewWidth: number }> {
  return page.evaluate(() => {
    const svg = document.querySelector<SVGSVGElement>('#plan-flow .plan-flow__svg')!;
    const own = Number(svg.getAttribute('viewBox')!.split(' ')[2]);
    const canvas = document.querySelector<HTMLElement>('#plan-flow .plan-flow__canvas')!.getBoundingClientRect();
    const view = document.querySelector<HTMLElement>('#plan-flow .plan-flow__view')!;
    const frame = document.querySelector<HTMLElement>('#plan-flow .plan-flow')!.getBoundingClientRect();
    const panel = document.querySelector<HTMLElement>('#plan-chapter-panel')!;
    const panelBox = panel.getBoundingClientRect();
    const padBottom = parseFloat(getComputedStyle(panel).paddingBottom);
    return {
      scale: canvas.width / own,
      frameBottom: frame.bottom,
      panelBottom: panelBox.bottom - padBottom,
      freeUnder: panelBox.bottom - padBottom - frame.bottom,
      sideways: view.scrollWidth > view.clientWidth + 2,
      canvasWidth: canvas.width,
      viewWidth: view.clientWidth,
    };
  });
}

test('in its chapter the drawing fills the free height, keeping its shape, so its words read at 1440 and wider without Expand; ‹ and › move it, Expand still opens it large (owner 2026-12-19)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  // Nothing waits: FOR YOU is its thin dashed line (one thing waiting is
  // the next test's).
  await nothingWaits(page);
  await expect(page.locator('#plan-tab-flow')).toHaveAttribute('aria-selected', 'true');
  const flow = page.locator('#plan-flow');
  const view = flow.locator('.plan-flow__view');
  // At 1440 by 900 it was drawn a little over half size (7px words) with
  // half the chapter empty under it: now it fills that height, words at
  // their own size or near it, and the whole diagram is in the chapter.
  // The drawing fits the chapter again once FOR YOU has folded to its thin
  // line after the agreement (#808): a frame or two under load.
  await expect.poll(async () => (await chapterDrawing(page)).freeUnder, 'no half-empty chapter under it').toBeLessThanOrEqual(8);
  const at1440 = await chapterDrawing(page);
  expect(at1440.scale, 'drawn near full size').toBeGreaterThanOrEqual(0.95);
  expect(at1440.scale).toBeLessThanOrEqual(1.1);
  expect(at1440.frameBottom).toBeLessThanOrEqual(at1440.panelBottom + 1);
  expect(at1440.freeUnder, 'no half-empty chapter under it').toBeLessThanOrEqual(8);
  const caption = await flow.locator('.plan-flow__cap').first().evaluate((text) => text.getBoundingClientRect().height);
  expect(caption, 'words a reader can read').toBeGreaterThanOrEqual(13);
  // Wider than the column it moves sideways: › moves it on and opens nothing.
  expect(at1440.sideways).toBe(true);
  const on = flow.getByRole('button', { name: 'On along the road' });
  const back = flow.getByRole('button', { name: 'Back along the road' });
  await expect(on).toBeEnabled();
  await expect(back).toBeDisabled();
  await on.click();
  await expect.poll(() => view.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await expect(large(page)).toBeHidden();
  await expect(back).toBeEnabled();
  // A tap on the picture and Expand still open it large.
  await flow.getByRole('button', { name: 'Expand' }).click();
  await expect(page.getByRole('dialog', { name: 'How Pantry Pal works' })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(large(page)).toBeHidden();
  // At 2200 by 1240 (Margo at BUILD's 640px chat width) the whole road fits
  // the column at a size whose words read: it is drawn whole across it,
  // nothing cut off to scroll to.
  await page.setViewportSize({ width: 2200, height: 1240 });
  // Margo's pane takes its width for the window a moment after the
  // window's own change: read the drawing once it is whole across.
  await expect.poll(async () => {
    const drawn = await chapterDrawing(page);
    return !drawn.sideways && drawn.viewWidth - drawn.canvasWidth <= 20;
  }).toBe(true);
  const whole = await chapterDrawing(page);
  expect(whole.scale).toBeGreaterThanOrEqual(0.85);
  expect(whole.viewWidth - whole.canvasWidth).toBeLessThanOrEqual(20);
  await expect(on).toBeHidden();
  // A wider, taller window grows it: at 2560 by 1300 the whole road fits
  // the column, past full size, and fills its width or the free height.
  await page.setViewportSize({ width: 2560, height: 1300 });
  await expect.poll(async () => (await chapterDrawing(page)).scale).toBeGreaterThan(1.1);
  const wide = await chapterDrawing(page);
  expect(wide.sideways).toBe(false);
  expect(Math.min(wide.viewWidth - wide.canvasWidth, wide.freeUnder)).toBeLessThanOrEqual(20);
  expect(wide.frameBottom).toBeLessThanOrEqual(wide.panelBottom + 1);
  await expect(on).toBeHidden();
});

test('at 1440 by 900 with one thing waiting the road stays readable under FOR YOU: never under the floor (0.88, a decision\'s title 11px), the chapter scrolling inside itself and ‹ and › as before; the page does not scroll and Margo\'s composer and Next stay in view (lead 2026-12-19)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  await expect(page.locator('#plan-for-you .plan-fy__row')).toHaveCount(1);
  const flow = page.locator('#plan-flow');
  const drawn = await chapterDrawing(page);
  expect(drawn.scale, 'never under the floor').toBeGreaterThanOrEqual(0.88);
  const smallest = await flow.evaluate((root) => {
    const svg = root.querySelector('.plan-flow__svg')!;
    const scale = root.querySelector('.plan-flow__canvas')!.getBoundingClientRect().width / Number(svg.getAttribute('viewBox')!.split(' ')[2]);
    return Math.min(...[...root.querySelectorAll('.plan-flow__title')].map((title) => parseFloat(getComputedStyle(title).fontSize) * scale));
  });
  expect(smallest, 'every step title 11px or more').toBeGreaterThanOrEqual(11);
  // The chapter scrolls inside itself for the rest of the road; the page
  // does not, and Margo's composer and Next stay where they are.
  const panel = page.locator('#plan-chapter-panel');
  expect(await panel.evaluate((element) => element.scrollHeight > element.clientHeight + 1), 'the chapter scrolls').toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight), 'the page does not scroll').toBeLessThanOrEqual(0);
  await expect(page.locator('#plan-input')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#plan-chapter-next')).toBeInViewport({ ratio: 1 });
  // Scrolled to its foot, the whole road is in the chapter.
  await panel.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  const foot = await chapterDrawing(page);
  expect(foot.frameBottom).toBeLessThanOrEqual(foot.panelBottom + 1);
  // Wider than the column it moves sideways with ‹ and ›, as before.
  expect(drawn.sideways).toBe(true);
  await flow.getByRole('button', { name: 'On along the road' }).click();
  await expect.poll(() => flow.locator('.plan-flow__view').evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await expect(page.locator('#plan-input')).toBeInViewport({ ratio: 1 });
});

test('at 1440 behind the scenes on, the whole drawing shows: no lane loses its right edge', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  await openLarge(page);
  await page.locator('.plan-flow-layer .plan-flow__switch').click();
  await expect(page.getByRole('switch', { name: 'Show what happens behind the scenes' })).toBeChecked();
  const view = page.locator('.plan-flow-layer .plan-flow__view');
  await expect.poll(() => view.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  const viewBox = (await view.boundingBox())!;
  for (const lane of await page.locator('.plan-flow-layer .plan-flow__lane rect').all()) {
    const box = (await lane.boundingBox())!;
    expect(box.x + box.width).toBeLessThanOrEqual(viewBox.x + viewBox.width);
  }
});

test('one page with the Blueprint: an earlier version draws its own flow to read only, What changed? sets the drawing aside, and a step leads to What Margo assumed', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // Version 1, while it is the latest, names its first lane otherwise, so the two flows differ.
  await page.route(/\/api\/plans\/plan-[0-9a-f]{12}$/u, async (route) => {
    const response = await route.fetch();
    const view = await response.json();
    const flow = view.blueprint?.revision === 1 ? view.blueprint.document?.flow : null;
    if (flow) flow.lanes[0].name = 'You, at first';
    await route.fulfill({ response, json: view });
  });
  await planWithFlow(page);
  const flow = page.locator('#plan-flow');
  await expect(flow.locator('.plan-flow__head-note')).toContainText('You, at first');
  await page.locator('#plan-input').fill('Two of us share it.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(flow.locator('.plan-flow__head-note')).not.toContainText('You, at first');

  // Version 1: its own flow, to read only.
  await page.locator('#plan-bp-revision').selectOption('1');
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1 of 2');
  await expect(flow.locator('.plan-flow__version')).toHaveText("Version 1 of 2 · can't be changed");
  await expect(flow.locator('.plan-flow__head-note')).toContainText('You, at first');
  await openLarge(page);
  await expect(large(page).locator('.plan-flow__heading')).toHaveText('How Pantry Pal works · version 1 of 2');
  await step(page, 'tick').click();
  await expect(panel(page)).toContainText("You're reading version 1 of 2. It can't be changed.");
  await expect(panel(page).locator('.plan-flow__talk-box')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(large(page)).toHaveCount(0);
  await page.locator('.plan-bp__back').click();
  await expect(flow.locator('.plan-flow__version')).toHaveCount(0);
  await expect(flow.locator('.plan-flow__head-note')).not.toContainText('You, at first');

  // What changed?: the drawing steps aside, and the comparison says so.
  await page.locator('.plan-bp__comparebtn').click();
  await expect(flow).toBeHidden();
  await expect(page.locator('.plan-bp__aside')).toHaveText('The drawing of How it works is set aside while you compare: it is compared here as words. Done brings it back.');
  await page.locator('.plan-bp__cdone').click();
  await expect(flow).toBeVisible();

  // A step Margo assumed leads to her assumption in the Blueprint, the focus in its panel.
  await openLarge(page);
  await step(page, 'buzz').click();
  await panel(page).getByRole('button', { name: /^Open it in What Margo assumed/u }).click();
  await expect(large(page)).toHaveCount(0);
  await expect(page.locator('#plan-bp-panel')).toBeVisible();
  await expect(page.locator('#plan-bp-panel .plan-bp__says')).toBeFocused();
  await expect(page.locator('#plan-bp-panel .plan-bp__says')).toHaveText("Your partner's phone buzzes quietly when you add something.");
});

// ── The large view shows a whole drawing in the window when it can (owner
// 2026-12-20: "do the same for the plan page"), as Gru's does ──

/** Pantry Pal for a whole family: six lanes and the decision, taller than
 * a 1440 by 900 window's large view at the size its width allows
 * (`/__plan-flow-tall`, web/mock/plan-examples.ts). */
async function tallPlanWithFlow(page: Page): Promise<void> {
  await control(page, '/__plan-flow-tall');
  await planWithFlow(page);
  await expect(page.locator('#plan-flow .plan-flow__head-note')).toContainText('Grandma');
}

/** Pictures of what the owner sees go to PLAN_FLOW_SHOTS when it is set
 * (the review's evidence), else to the test's output folder. */
async function shot(page: Page, name: string): Promise<void> {
  const dir = process.env.PLAN_FLOW_SHOTS ?? test.info().outputPath();
  mkdirSync(dir, { recursive: true });
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
    .map((animation) => animation.finished.catch(() => undefined))));
  await page.screenshot({ path: join(dir, `${name}.png`) });
}

/** The large view shows whole: nothing scrolled or left to scroll, and
 * Play (or Pause), the key at the foot and, when Play waits at a decision,
 * both its ways inside the window. The road is drawn again after a
 * resize, so it is waited for. */
async function wholeInWindow(page: Page, ways: boolean): Promise<void> {
  await expect.poll(() => large(page).evaluate((node) => [node.scrollTop, Math.max(0, node.scrollHeight - node.clientHeight)])).toEqual([0, 0]);
  const shown = [bar(page).locator('.plan-flow__play'), large(page).locator('.plan-flow__key')];
  const branch = large(page).locator('.plan-flow__branch button');
  if (ways) shown.push(branch.first(), branch.last());
  for (const target of shown) await expect(target).toBeInViewport({ ratio: 1 });
}

/** How tall the road is drawn, in px. */
const roadHeight = (page: Page): Promise<number> => large(page).locator('.plan-flow__canvas').evaluate((node) => Math.round(node.getBoundingClientRect().height));

/** The road's drawn scale, and the scale the large view gave it before it
 * fitted the window's height: the window's width, between the floor and
 * full size (a phone's floor is 0.8, its room the view's less 16 px). */
async function roadScale(page: Page): Promise<{ readonly scale: number; readonly widthOnly: number }> {
  return large(page).evaluate((layer) => {
    const root = layer.querySelector<HTMLElement>('.plan-flow')!;
    const view = root.querySelector<HTMLElement>('.plan-flow__view')!;
    const own = Number(root.querySelector('.plan-flow__svg')!.getAttribute('viewBox')!.split(' ')[2]);
    const phone = matchMedia('(max-width: 640px)').matches;
    const room = phone ? view.clientWidth - 16 : root.clientWidth - (view.offsetWidth - view.clientWidth) - 2;
    return {
      scale: root.querySelector('.plan-flow__canvas')!.getBoundingClientRect().width / own,
      widthOnly: Math.min(1.1, Math.max(phone ? 0.8 : 0.75, room / own)),
    };
  });
}

/** Play steps on to the decision and waits there, its two ways at the foot. */
async function playToDecision(page: Page): Promise<void> {
  const next = bar(page).getByRole('button', { name: 'Next step' });
  const ways = large(page).locator('.plan-flow__branch button');
  for (let press = 0; press < 12 && !(await ways.first().isVisible()); press += 1) await next.click();
  await expect(ways).toHaveText(['Yes', 'No signal']);
}

test('a drawing taller than the window is drawn smaller, so the whole large view fits at 1440 by 900: Play, the road, a decision\'s ways and the foot; beside the longest step\'s panel, which scrolls inside itself; after a resize and back; at 1440 by 800 it stops at the floor and scrolls (owner 2026-12-20)', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await tallPlanWithFlow(page);
  await openLarge(page);
  await wholeInWindow(page, false);
  for (const id of ['start', 'signal', 'hold', 'end']) await expect(step(page, id)).toBeInViewport({ ratio: 0.99 });
  // Drawn smaller than its width allows, well above the floor.
  const closed = await roadScale(page);
  expect(closed.scale).toBeLessThan(closed.widthOnly - 0.01);
  expect(closed.scale).toBeGreaterThan(0.79);
  await shot(page, 'tall-1440x900-light');
  const whole = await roadHeight(page);

  // The longest panel the mock has (a step whose card waits): beside the
  // road, inside the window, and it scrolls inside itself to its end.
  await step(page, 'add').click();
  await expect(panel(page)).toBeVisible();
  await expect(panel(page).getByRole('button', { name: 'Answer it' })).toBeVisible();
  await wholeInWindow(page, false);
  await expect(panel(page)).toBeInViewport({ ratio: 1 });
  expect(await panel(page).evaluate((node) => node.scrollHeight > node.clientHeight + 1), 'the panel scrolls inside itself').toBe(true);
  await shot(page, 'tall-1440x900-light-step');
  await panel(page).evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await expect(panel(page).getByRole('button', { name: 'Step after →' })).toBeInViewport({ ratio: 1 });
  // Closed again, the road is as it was.
  await page.keyboard.press('Escape');
  await expect(panel(page)).toBeHidden();
  await expect.poll(() => roadHeight(page)).toBe(whole);

  // Play waits at the decision: its caption and both ways fit too.
  await playToDecision(page);
  await expect(large(page).locator('.plan-flow__caption')).toContainText('Signal in the shop? Pick a way to go on:');
  await wholeInWindow(page, true);
  await shot(page, 'tall-1440x900-light-decision');
  // A window made taller draws the road taller; back to 900 it fits again.
  const at900 = await roadHeight(page);
  await page.setViewportSize({ width: 1440, height: 1000 });
  await expect.poll(() => roadHeight(page)).toBeGreaterThan(at900);
  await wholeInWindow(page, true);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect.poll(() => roadHeight(page)).toBe(at900);
  await wholeInWindow(page, true);

  // At 1440 by 800 it is drawn at the floor and the view scrolls: nothing
  // is cut off, and the panel still ends inside the window.
  await page.setViewportSize({ width: 1440, height: 800 });
  await expect.poll(async () => (await roadScale(page)).scale).toBeCloseTo(0.75, 3);
  expect(await large(page).evaluate((node) => node.scrollHeight > node.clientHeight)).toBe(true);
  await expect(bar(page).locator('.plan-flow__play')).toBeInViewport({ ratio: 1 });
  await shot(page, 'tall-1440x800-light-decision');
  await large(page).evaluate((node) => { node.scrollTop = node.scrollHeight; });
  for (const target of [large(page).locator('.plan-flow__branch button').last(), large(page).locator('.plan-flow__key')]) await expect(target).toBeInViewport({ ratio: 1 });
  await large(page).evaluate((node) => { node.scrollTop = 0; });
  await bar(page).getByRole('button', { name: 'Start again' }).click();
  await shot(page, 'tall-1440x800-light');
  await step(page, 'add').click();
  await expect(panel(page)).toBeInViewport({ ratio: 1 });
  await shot(page, 'tall-1440x800-light-step');
});

test('dark: the tall drawing\'s large view at 1440 by 900 and 800, closed, a step open and at the decision', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => localStorage.setItem('gru-theme', 'dark'));
  await tallPlanWithFlow(page);
  await openLarge(page);
  for (const height of [900, 800]) {
    await page.setViewportSize({ width: 1440, height });
    await expect.poll(() => large(page).evaluate((node) => node.scrollTop)).toBe(0);
    if (height === 900) await wholeInWindow(page, false);
    await shot(page, `tall-1440x${height}-dark`);
    await step(page, 'add').click();
    await expect(panel(page)).toBeInViewport({ ratio: 1 });
    if (height === 900) await wholeInWindow(page, false);
    await shot(page, `tall-1440x${height}-dark-step`);
    await page.keyboard.press('Escape');
    await expect(panel(page)).toBeHidden();
    await playToDecision(page);
    if (height === 900) await wholeInWindow(page, true);
    await shot(page, `tall-1440x${height}-dark-decision`);
    await bar(page).getByRole('button', { name: 'Start again' }).click();
  }
});

test('the whole view fits again when "Show what happens behind the scenes" adds steps and when a note comes under the heading', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1920, height: 1080 });
  await tallPlanWithFlow(page);
  await openLarge(page);
  await wholeInWindow(page, false);
  const plain = await roadScale(page);
  await page.locator('.plan-flow-layer .plan-flow__switch').click();
  await expect(page.getByRole('switch', { name: 'Show what happens behind the scenes' })).toBeChecked();
  await expect(step(page, 'server')).toBeVisible();
  await expect.poll(async () => (await roadScale(page)).scale).toBeLessThan(plain.scale - 0.05);
  await wholeInWindow(page, false);
  await page.locator('.plan-flow-layer .plan-flow__switch').click();
  await expect.poll(async () => (await roadScale(page)).scale).toBeCloseTo(plain.scale, 3);
  await wholeInWindow(page, false);

  // Words on a step that could not be sent once its panel was closed come
  // back under the heading: the road makes room for them.
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route(/\/api\/plans\/plan-[0-9a-f]{12}\/messages$/u, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await held;
    await route.fulfill({ status: 503, json: { error: 'GC is not reachable.' } });
  });
  await step(page, 'see').click();
  await panel(page).locator('.plan-flow__talk-box').fill('Make it instant.');
  await panel(page).getByRole('button', { name: 'Change this step' }).click();
  await panel(page).getByRole('button', { name: 'Close step details' }).click();
  await expect(panel(page)).toBeHidden();
  const before = await roadHeight(page);
  release();
  await expect(large(page).locator('.plan-flow__notes')).toContainText('were not sent');
  await expect.poll(() => roadHeight(page)).toBeLessThan(before);
  await wholeInWindow(page, false);
});

test('a drawing that fits is drawn as before: Pantry Pal at 1440 by 900 and 2000 by 1243, closed and beside a step; the longest panel scrolls inside itself and the view does not', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  await openLarge(page);
  for (const [width, height] of [[1440, 900], [2000, 1243]] as const) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => roadScale(page).then(({ scale, widthOnly }) => Math.abs(scale - widthOnly) < 0.002), `${width}: closed`).toBe(true);
    const road = (await large(page).locator('.plan-flow__canvas').boundingBox())!;
    if (width === 1440) await shot(page, 'default-1440x900-light');
    for (const id of ['signal', 'add']) {
      await step(page, id).click();
      await expect(panel(page)).toBeVisible();
      await expect.poll(() => roadScale(page).then(({ scale, widthOnly }) => Math.abs(scale - widthOnly) < 0.002), `${width}: ${id} open`).toBe(true);
      const beside = (await large(page).locator('.plan-flow__canvas').boundingBox())!;
      expect([Math.abs(beside.y - road.y) < 1, Math.abs(beside.height - road.height) < 1], `${width}: ${id} open`).toEqual([true, true]);
      await wholeInWindow(page, false);
      await expect(panel(page)).toBeInViewport({ ratio: 1 });
      await page.keyboard.press('Escape');
      await expect(panel(page)).toBeHidden();
    }
  }
  // At 1440 by 900 the longest panel is longer than the window leaves it.
  await page.setViewportSize({ width: 1440, height: 900 });
  await step(page, 'add').click();
  await expect(panel(page)).toBeVisible();
  expect(await panel(page).evaluate((node) => node.scrollHeight > node.clientHeight + 1)).toBe(true);
});

test('on a phone the large view is as before: fitted to the width, never to the window\'s height', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await tallPlanWithFlow(page);
  await page.locator('#plan-flow').getByRole('button', { name: 'Expand' }).click();
  await expect(large(page)).toBeVisible();
  const { scale, widthOnly } = await roadScale(page);
  expect(Math.abs(scale - widthOnly)).toBeLessThan(0.002);
  await step(page, 'add').click();
  await expect(panel(page)).toHaveAttribute('data-open', 'true');
  expect(Math.abs((await roadScale(page)).scale - scale)).toBeLessThan(0.002);
});

test('in a short window (1440 by 900 at 200%) the drawing stops at the floor and the view scrolls: nothing is cut off, a branch still takes a 24 px tap, and a step\'s panel ends in the window', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 720, height: 450 });
  await tallPlanWithFlow(page);
  await openLarge(page);
  await expect.poll(async () => (await roadScale(page)).scale).toBeCloseTo(0.75, 3);
  await expect(bar(page).locator('.plan-flow__play')).toBeInViewport({ ratio: 1 });
  const pill = large(page).locator('.plan-flow__pill[data-edge="signal>hold"] .plan-flow__pill-hit');
  expect((await pill.boundingBox())!.height).toBeGreaterThanOrEqual(24);
  await large(page).evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await expect(large(page).locator('.plan-flow__key')).toBeInViewport({ ratio: 1 });
  await large(page).evaluate((node) => { node.scrollTop = 0; });
  await step(page, 'add').click();
  await expect(panel(page)).toBeInViewport({ ratio: 1 });
  await panel(page).evaluate((node) => { node.scrollTop = node.scrollHeight; });
  await expect(panel(page).getByRole('button', { name: 'Step after →' })).toBeInViewport({ ratio: 1 });
});

// ── The focus stays in the large view: Escape after a send, a pick, an end
// of the road (owner 2026-12-20: "yes, fix it") ──

test('after Change this step or Ask Margo about this step, by keyboard, the focus stays on the pressed button while the words go and after, sent, refused or with the connection lost; Escape closes the step, then the view', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  const flow = page.locator('#plan-flow');
  let outcome: 'sent' | 'refused' | 'lost' = 'sent';
  let release: () => void = () => undefined;
  await page.route(/\/api\/plans\/plan-[0-9a-f]{12}\/messages$/u, async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    await new Promise<void>((resolve) => { release = resolve; });
    if (outcome === 'refused') return route.fulfill({ status: 409, json: { error: 'The plan changed meanwhile.' } });
    if (outcome === 'lost') return route.abort('internetdisconnected');
    return route.fallback();
  });
  const rounds = [
    ['Change this step', 'sent', /^Sent\. Margo changes the step/u],
    ['Ask Margo about this step', 'sent', /^Sent\. Margo answers/u],
    ['Change this step', 'refused', /^Not sent: /u],
    ['Ask Margo about this step', 'lost', /^Not sent: /u],
  ] as const;
  for (const [name, comes, says] of rounds) {
    outcome = comes;
    await flow.getByRole('button', { name: 'Expand' }).click();
    await step(page, 'see').click();
    await panel(page).locator('.plan-flow__talk-box').fill('Make it instant.');
    const button = panel(page).getByRole('button', { name });
    await button.focus();
    await page.keyboard.press('Enter');
    const status = panel(page).locator('.plan-flow__talk-status');
    await expect(status, `${name}, ${comes}`).toHaveText('Sending…');
    await expect(button, `${name}, ${comes}: while it goes`).toBeFocused();
    await expect(button).toHaveAttribute('aria-disabled', 'true');
    release();
    await expect(status, `${name}, ${comes}`).toHaveText(says);
    await expect(button, `${name}, ${comes}: after`).toBeFocused();
    await expect(button).not.toHaveAttribute('aria-disabled');
    await page.keyboard.press('Escape');
    await expect(panel(page), `${name}, ${comes}: Escape closes the step`).toBeHidden();
    await expect(step(page, 'see')).toBeFocused();
    await page.keyboard.press('Escape');
    await expect(large(page), `${name}, ${comes}: Escape closes the view`).toHaveCount(0);
    await expect(flow.getByRole('button', { name: 'Expand' })).toBeFocused();
  }
});

test('a way picked by keyboard hands the focus to Next step, and › at the end of the road to ‹: Escape still closes the view', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1024, height: 768 });
  await planWithFlow(page);
  await openLarge(page);
  // Next step to the decision, and once more to its ways.
  const next = bar(page).getByRole('button', { name: 'Next step' });
  const ways = large(page).locator('.plan-flow__branch button');
  for (let press = 0; press < 12 && !(await ways.first().isVisible()); press += 1) await next.click();
  await next.focus();
  await page.keyboard.press('Enter');
  await expect(ways.first()).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(large(page).locator('.plan-flow__caption')).toHaveText('“Yes” it is. Press Next step or Play on.');
  await expect(next).toBeFocused();
  // › pressed to the end of the road: ‹ takes the focus as › goes off.
  const on = page.getByRole('button', { name: 'On along the road' });
  const back = page.getByRole('button', { name: 'Back along the road' });
  const view = large(page).locator('.plan-flow__view');
  await view.evaluate((element) => { element.scrollLeft = 0; });
  await expect(back).toBeDisabled();
  await expect(on).toBeEnabled();
  await on.focus();
  // A press moves the road at once; › turns off and hands the focus to ‹
  // a frame later, with the road's scroll event. So each press goes only
  // while the road itself is short of its end, and waits until it moved: a
  // press read off ›'s state could land on ‹ and take the road back.
  const left = (): Promise<number> => view.evaluate((element) => element.scrollLeft);
  const atEnd = (): Promise<boolean> => view.evaluate((element) => element.scrollLeft + element.clientWidth >= element.scrollWidth - 2);
  for (let press = 0; press < 8 && !(await atEnd()); press += 1) {
    await expect(on).toBeFocused();
    const before = await left();
    await page.keyboard.press('Enter');
    await expect.poll(left).toBeGreaterThan(before);
  }
  await expect(on).toBeDisabled();
  await expect(back).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(large(page)).toHaveCount(0);
});

