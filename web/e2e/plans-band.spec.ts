import { expect, test, type Page } from '@playwright/test';
import { forYouRow } from './for-you.js';

/**
 * The PLANS band and FOR YOU's plan row (#693 phase 2) against the mock's
 * plan routes and scripted planner (web/mock/plans.ts): Margo asks, BUILD
 * shows one row for the plan (never one per card) and the plan's stage,
 * "Open the deck" opens the plan's deck in the Plan room, and answering
 * every card clears the row. GC pushes the board on every plan event; the
 * mock board pushes on /__pulse, and a board that loads reads it as it is.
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

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
});

test.afterAll(async ({ request }) => {
  // The next spec's mock board starts with no plan.
  await request.post(`${MOCK_BASE}/__reset`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
});

test('Margo asks: one FOR YOU row for the plan and its stage in PLANS; Open the deck opens it; answering every card clears the row', async ({ page, context }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const owner = page.locator('#board-owner');
  const plans = page.locator('#board-plans');
  // No plan yet: no band and no plan row; PLANS waits in the Empty row.
  await expect(owner.locator('.board-band__head')).toBeVisible();
  await expect(plans).toBeHidden();
  await expect(page.locator('#board-jobs .board-folded #board-plans-folded')).toBeVisible();
  await expect(owner.locator('.board-owner__row--plan')).toHaveCount(0);
  const pendingBefore = Number(await owner.locator('.board-band__count-num').textContent());

  // The Plan room in a second tab: a plan, then Margo's first turn asks two cards.
  const room = await context.newPage();
  await room.setViewportSize({ width: 1440, height: 900 });
  await room.goto('/plan');
  await room.locator('#plan-new-name').fill('Pantry Pal');
  await room.locator('#plan-new-start').click();
  await expect(room).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  const planPath = new URL(room.url()).pathname;
  await room.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await room.locator('#plan-send').click();
  await expect(forYouRow(room, 'questions')).toContainText('Margo has 2 questions');
  await expect(room.locator('#plan-turn')).toHaveText('ready');

  // BUILD hears of it on the next push: one row for two cards, and the band.
  await control(page, '/__pulse');
  const row = owner.locator('.board-owner__row--plan');
  await expect(row).toHaveCount(1);
  await expect(row.locator('.board-owner__plan-headline')).toHaveText('Margo has 2 questions on Pantry Pal');
  await expect(row.locator('.board-owner__plan-consequence')).toHaveText("Planning carries on with Margo's picks. The build plan waits for your answers.");
  await expect(owner.locator('.board-band__count-num')).toHaveText(String(pendingBefore + 1));
  await expect(owner).toHaveAttribute('data-attention', 'question');
  await expect(plans).toBeVisible();
  await expect(page.locator('#board-owner + #board-plans')).toHaveCount(1);
  await expect(page.locator('#board-plans-folded')).toHaveCount(0);
  const band = plans.locator('.board-plan');
  await expect(band).toHaveCount(1);
  await expect(band.locator('.board-plan__name')).toHaveText('Pantry Pal');
  await expect(band).toHaveAttribute('data-stage', 'decide');
  await expect(band.locator('[aria-current="step"]')).toHaveText('Decide · 2, 2 for you');
  await expect(band.locator('[data-step="shape"]')).toHaveText('Shape, drafting');
  await expect(plans.getByRole('link', { name: 'All plans' })).toHaveAttribute('href', '/plan?all=1');
  // The section nav jumps to the band, between FOR YOU and IN FLIGHT.
  const navIds = page.locator('#board-nav .board-nav__link');
  await expect(navIds.nth(1)).toHaveAttribute('data-nav', 'plans');
  await expect(navIds.nth(2)).toHaveAttribute('data-nav', 'in-flight');
  await expect(navIds.nth(1)).toHaveAttribute('href', '#board-plans');

  // Open the deck: the plan's page, its deck up at the first card, and an
  // address that would not open it again.
  await row.getByRole('link', { name: 'Open the deck' }).click();
  const layer = page.locator('#plan-deck-layer');
  await expect(layer).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`${planPath}$`, 'u'));
  await expect(layer.locator('.plan-deck__title')).toHaveText('Pantry Pal · Margo has 2 questions for you');
  await expect(layer.locator('.plan-deck__card')).toBeFocused();
  const strip = page.locator('#plan-stage');
  await expect(strip.locator('[aria-current="step"]')).toHaveText('Decide2 for you');

  // BUILD stays open in the other tab while the owner answers.
  await room.goto('/');
  const roomRow = room.locator('#board-owner .board-owner__row--plan');
  await expect(roomRow).toHaveCount(1);

  // Lock in her pick on both cards; the end screen's Done closes the deck.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Question 2 of 2');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  const end = layer.locator('.plan-deck__card--end');
  await expect(end).toBeVisible();
  await end.getByRole('button', { name: 'Done' }).click();
  await expect(layer).toBeHidden();
  await expect(forYouRow(page, 'questions')).toHaveCount(0);

  // Answers start one coalesced turn: Margo draws version 2 from them, a
  // draft with its build plan that nothing keeps back. Once her turn has
  // written it, the questions row is gone and the plan's one row is the
  // Blueprint to agree (#808 A3): on this page and in the open BUILD tab on
  // the next push, and on a fresh load. Each is checked once her version
  // is written, never racing her turn.
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(strip.locator('[aria-current="step"]')).toHaveText('Shapedrafting');
  await expect(strip.locator('[data-step="decide"]')).toHaveText('Decidenone waiting');
  await control(page, '/__pulse');
  await expect(forYouRow(page, 'questions')).toHaveCount(0);
  await expect(forYouRow(page, 'agree')).toBeVisible();
  await expect(page.locator('#plan-fy-headline')).toHaveText('1 thing waits on you in Pantry Pal');
  await expect(roomRow).toHaveCount(1);
  await expect(roomRow).toHaveClass(/board-owner__row--plan-agree/u);
  await expect(roomRow.locator('.board-owner__plan-headline')).toHaveText('The Blueprint for Pantry Pal waits for you to agree it');
  await expect(room.locator('#board-plans .board-plan')).toHaveAttribute('data-stage', 'shape');
  await page.goto('/');
  const agreeRow = owner.locator('.board-owner__row--plan');
  await expect(agreeRow).toHaveCount(1);
  await expect(agreeRow.locator('.board-owner__plan-headline')).toHaveText('The Blueprint for Pantry Pal waits for you to agree it');
  await expect(owner.locator('.board-band__count-num')).toHaveText(String(pendingBefore + 1));
  await expect(plans.locator('.board-plan [aria-current="step"]')).toHaveText('Shape, drafting');

  // Archived, the plan leaves the band; with no open plan left the band
  // folds into the Empty row and its shortcut goes there.
  const planId = planPath.slice('/plan/'.length);
  const archived = await page.request.post(`${MOCK_BASE}/api/plans/${planId}/archive`, {
    headers: { authorization: `Bearer ${MOCK_TOKEN}` },
  });
  expect(archived.status()).toBe(200);
  await control(page, '/__pulse');
  await expect(plans).toBeHidden();
  await expect(page.locator('#board-nav .board-nav__link[data-nav="plans"]')).toHaveAttribute('href', '#board-plans-folded');
  await page.goto('/');
  await expect(owner.locator('.board-band__head')).toBeVisible();
  await expect(plans).toBeHidden();
  await expect(page.locator('#board-jobs .board-folded #board-plans-folded')).toBeVisible();
});

test('a phone-width BUILD: the plan row and the PLANS band fit with nothing cut off', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await pair(page);
  await page.goto('/plan');
  await page.locator('#plan-new-name').fill('A plan with a rather long name for a phone screen');
  await page.locator('#plan-new-start').click();
  await page.locator('#plan-input').fill('A household app.');
  await page.locator('#plan-send').click();
  await expect(forYouRow(page, 'questions')).toContainText('Margo has 2 questions');
  await page.goto('/');
  const row = page.locator('#board-owner .board-owner__row--plan');
  await expect(row).toHaveCount(1);
  const band = page.locator('#board-plans .board-plan');
  await expect(band).toHaveCount(1);
  // Nothing in the row or the band is wider than the page.
  const overflow = await page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    return [...document.querySelectorAll<HTMLElement>('#board-owner .board-owner__row--plan *, #board-plans *')]
      .filter((node) => node.getClientRects().length > 0 && node.getBoundingClientRect().right > width + 0.5)
      .map((node) => node.className);
  });
  expect(overflow).toEqual([]);
  // "Open the deck" is a thumb-sized target.
  const open = (await row.getByRole('link', { name: 'Open the deck' }).boundingBox())!;
  expect(open.height).toBeGreaterThanOrEqual(32);
});
