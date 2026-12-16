import { expect, test, type Page } from '@playwright/test';

/**
 * "How it works", the flow diagram (#693 phase 2), against the mock's plan
 * routes and scripted planner (web/mock/plans.ts): the Blueprint shows the
 * whole road with "See it large", and the large view shows the decision and
 * the end at 1440 without scrolling; the deck's end screen opens the large
 * view; a dashed step goes to its card and is drawn solid once it is
 * answered; Change my answer opens the deck at the card with no turn, and
 * "You changed your answer since" shows until Margo redraws; a branch's
 * words on the road take a tap; Play walks to a decision and goes the way
 * picked; on a phone the large view fills the screen and swipes sideways.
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
  await expect(page.locator('#plan-waiting .plan-q')).toHaveCount(2);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(page.locator('#plan-flow')).toBeVisible();
}

// The large view moves the diagram out of #plan-flow into a layer over the page.
const step = (page: Page, id: string) => page.locator(`.plan-flow__step[data-step="${id}"]`);
const node = (page: Page, id: string) => page.locator(`.plan-flow__node[data-step="${id}"]`);
const panel = (page: Page) => page.locator('.plan-flow__panel');
const large = (page: Page) => page.locator('.plan-flow-layer');
const bar = (page: Page) => page.locator('.plan-flow__bar');

async function openLarge(page: Page): Promise<void> {
  await page.locator('#plan-flow').getByRole('button', { name: 'See it large' }).click();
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

test('the Blueprint shows the whole road; the large view shows the decision and the end at 1440 without scrolling, and Escape puts it away', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  const flow = page.locator('#plan-flow');
  await expect(flow.locator('.plan-flow__heading')).toHaveText('How it works');
  // The picture fits the column: nothing to scroll sideways, no step a Tab stop.
  const view = flow.locator('.plan-flow__view');
  expect(await view.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await expect(flow.locator('.plan-flow__steps')).toBeHidden();
  const seeLarge = flow.getByRole('button', { name: 'See it large' });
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

test('the deck\'s end screen leads to "How it works": the deck closes and the large view opens', async ({ page }) => {
  await planWithFlow(page);
  await page.locator('#plan-deck-open').click();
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
  await expect(page.locator('#plan-flow').getByRole('button', { name: 'See it large' })).toBeFocused();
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

test('Change my answer opens the deck at the card, and "You changed your answer since" shows until she redraws', async ({ page }) => {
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
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 2');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await openLarge(page);
  await expect(panel(page)).toContainText('✓ You chose: Sign in with a link sent by email · kept');
  await expect(panel(page)).not.toContainText('You changed your answer since');

  // Change my answer: the deck opens at that card, to change it; no turn starts.
  const messages = await page.locator('#plan-log .plan-msg').count();
  await watchTurns(page);
  await panel(page).getByRole('button', { name: 'Change my answer to: How do you two sign in?' }).click();
  await expect(layer).toBeVisible();
  await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Changing your answer');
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
  await expect(step(page, 'add')).toHaveAttribute('aria-label', /You changed your answer since Margo drew this\.$/u);
  await openLarge(page);
  await expect(panel(page)).toContainText('You changed your answer since Margo drew this; she redraws it when you next write to her.');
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
  // The hint sits under the road: no step's words under it.
  const hint = (await page.locator('.plan-flow__more--right').boundingBox())!;
  const canvas = (await page.locator('.plan-flow-layer .plan-flow__canvas').boundingBox())!;
  expect(hint.y).toBeGreaterThanOrEqual(canvas.y + canvas.height - 1);
  await view.evaluate((element) => { element.scrollLeft = element.scrollWidth; });
  await expect(step(page, 'end')).toBeInViewport();
  await step(page, 'end').click();
  await expect(panel(page)).toBeInViewport();
  await expect(page.locator('.plan-flow__p-title')).toBeFocused();
});
