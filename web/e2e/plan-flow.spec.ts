import { expect, test, type Page } from '@playwright/test';

/**
 * "How it works", the flow diagram (#693 phase 2), against the mock's plan
 * routes and scripted planner (web/mock/plans.ts): the deck's end screen
 * leads to it, a dashed step goes to its card and is drawn solid once it is
 * answered, Change my answer opens the deck at the card, "You changed this
 * since" shows until Margo redraws, and Play walks to a decision and goes
 * the way picked.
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

const step = (page: Page, id: string) => page.locator(`#plan-flow .plan-flow__step[data-step="${id}"]`);
const node = (page: Page, id: string) => page.locator(`#plan-flow .plan-flow__node[data-step="${id}"]`);
const panel = (page: Page) => page.locator('#plan-flow .plan-flow__panel');

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('the deck\'s end screen leads to "How it works": the deck closes onto the diagram', async ({ page }) => {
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
  await expect(page.locator('#plan-flow')).toBeFocused();
  await expect(page.locator('#plan-flow')).toBeInViewport();
  await expect(page.locator('#plan-flow .plan-flow__heading')).toHaveText('How it works');
});

test('a dashed step goes to its card in the deck, and is drawn solid once the card is answered', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  await expect(node(page, 'add')).toHaveClass(/is-dashed/u);
  await step(page, 'add').click();
  await expect(panel(page)).toContainText("Margo isn't sure. This step waits on your answer to:How do you two sign in?");
  await panel(page).getByRole('button', { name: 'Answer it: How do you two sign in?' }).click();
  const layer = page.locator('#plan-deck-layer');
  await expect(layer).toBeVisible();
  await expect(layer.locator('.plan-deck__question')).toHaveText('How do you two sign in?');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await layer.getByRole('button', { name: 'Close' }).click();
  await expect(layer).toBeHidden();
  await expect(node(page, 'add')).not.toHaveClass(/is-dashed/u);
  await expect(node(page, 'add')).toHaveClass(/is-chosen/u);
  await expect(step(page, 'add')).toHaveAttribute('aria-label', '2. You: You add oat milk, You chose: Sign in with a link sent by email · kept.');
  // The panel, still open, says what decided it now.
  await expect(panel(page)).toContainText('Your answer to “How do you two sign in?”');
  await expect(panel(page)).not.toContainText("Margo isn't sure");
});

test('Change my answer opens the deck at the card, and "You changed this since" shows until she redraws', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  // Answer "How do you two sign in?" and write to her: she draws it in.
  await step(page, 'add').click();
  await panel(page).getByRole('button', { name: 'Answer it: How do you two sign in?' }).click();
  const layer = page.locator('#plan-deck-layer');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await layer.getByRole('button', { name: 'Close' }).click();
  await page.locator('#plan-input').fill('Sounds right.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 2');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await step(page, 'add').click();
  await expect(panel(page)).toContainText('✓ You chose: Sign in with a link sent by email · kept');
  await expect(panel(page)).not.toContainText('You changed this since');

  // Change my answer: the deck opens at that card, to change it; no turn starts.
  const messages = await page.locator('#plan-log .plan-msg').count();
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
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(page.locator('#plan-log .plan-msg')).toHaveCount(messages);

  await expect(node(page, 'add')).toHaveClass(/is-changed/u);
  await expect(panel(page)).toContainText('You changed this since; Margo redraws it when you next write.');
  await expect(panel(page)).toContainText('✓ You chose: Change to: A four-digit code');
  await expect(step(page, 'add')).toHaveAttribute('aria-label', /You changed this since\.$/u);
});

test('Play walks the usual way, waits at the decision, and goes the way picked', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithFlow(page);
  const next = page.locator('#plan-flow .plan-flow__bar').getByRole('button', { name: 'Next step' });
  for (let press = 0; press < 7; press += 1) await next.click();
  await expect(node(page, 'signal')).toHaveClass(/is-lit/u);
  await expect(page.locator('#plan-flow .plan-flow__caption')).toHaveText('7Signal in the shop? Pick a way to go on:');
  const ways = page.locator('#plan-flow .plan-flow__branch button');
  await expect(ways).toHaveText(['Yes', 'No signal']);
  await ways.filter({ hasText: 'No signal' }).click();
  await expect(ways).toHaveCount(0);
  await next.click();
  await expect(node(page, 'hold')).toHaveClass(/is-lit/u);
  await expect(page.locator('#plan-flow .plan-flow__road--prog.is-walked[data-edge="signal>hold"]')).toHaveCount(1);
  await expect(page.locator('#plan-flow .plan-flow__road--prog.is-walked[data-edge="signal>update"]')).toHaveCount(0);
  // Play runs on by itself to the end.
  await page.locator('#plan-flow .plan-flow__bar').getByRole('button', { name: 'Play on' }).click();
  await expect(node(page, 'end')).toHaveClass(/is-lit/u, { timeout: 10_000 });
  await expect(page.locator('#plan-flow .plan-flow__bar').getByRole('button', { name: 'Play again' })).toBeVisible();
});
