import { expect, test, type Page } from '@playwright/test';

/**
 * The Plan room page (#693) against the mock's plan routes and scripted
 * planner (web/mock/plans.ts): BUILD → PLAN, start a plan, talk to the
 * planner and watch her reply arrive word by word, the Blueprint she wrote,
 * the address that reloads to the same plan, and a phone-width room.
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

async function startPlan(page: Page, name: string): Promise<void> {
  await expect(page.locator('#plan-new-form')).toBeVisible();
  await page.locator('#plan-new-name').fill(name);
  await page.locator('#plan-new-start').click();
  await expect(page).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  await expect(page.locator('#plan-scope')).toContainText(`about ${name} only`);
}

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
});

test('BUILD → PLAN: start a plan, her reply streams in, the Blueprint renders, and the address reopens the plan', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  // BUILD is the room shown; PLAN is a plain link to its own address.
  await expect(page.locator('#command-bar .room-switch [aria-current="page"]')).toHaveText('BUILD');
  await page.locator('#command-bar .room-switch a[data-room="plan"]').click();
  await expect(page).toHaveURL(/\/plan$/u);
  await expect(page.locator('#command-bar .room-switch [aria-current="page"]')).toHaveText('PLAN');

  // No plans yet: the room opens on the form.
  await startPlan(page, 'Pantry Pal');
  await expect(page.locator('#plan-doc-body')).toContainText('No Blueprint yet.');
  await expect(page.locator('#plan-turn')).toHaveText('ready');

  // Her turn is held after her last word, so her live words are on screen
  // for as long as the test looks.
  await control(page, '/__plan-turn-hold');
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry. We keep buying doubles.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-input')).toHaveValue('');
  await expect(page.locator('#plan-log .plan-msg--owner')).toHaveText('A household app that knows what is in the pantry. We keep buying doubles.');
  const live = page.locator('#plan-live');
  await expect(live).toBeVisible();
  await expect(page.locator('#plan-turn')).toHaveText('thinking');
  await expect(live).toContainText('Got it. Before I draft more');
  await expect(live).toContainText('two questions in your deck.');
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(0);

  await control(page, '/__plan-turn-release');
  const reply = page.locator('#plan-log .plan-msg--planner:not(#plan-live)');
  await expect(reply).toHaveCount(1);
  await expect(reply).toContainText('I have started the Blueprint and put two questions in your deck.');
  await expect(live).toBeHidden();
  await expect(page.locator('#plan-turn')).toHaveText('ready');

  // The Blueprint she wrote, formatted, and what now waits on the owner.
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
  await expect(page.locator('#plan-doc-body .md-h1')).toHaveText('Pantry Pal');
  await expect(page.locator('#plan-doc-body li').first()).toHaveText('R1 Both people see the same list on their own phone.');
  await expect(page.locator('#plan-waiting .plan-q')).toHaveCount(2);
  await expect(page.locator('#plan-waiting .plan-q').first()).toContainText("Margo's pick: A shared account");
  await expect(page.locator('#plan-waiting-count')).toHaveText('2 for you');
  await expect(page.locator('#plan-picker option:checked')).toHaveText('Pantry Pal · 2 for you');

  // The plan's own address reloads to the same plan, conversation and all.
  const address = page.url();
  await page.reload();
  await expect(page).toHaveURL(address);
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
  await expect(page.locator('#plan-log .plan-msg:not(#plan-live)')).toHaveCount(2);

  // BUILD is the cockpit, as it was.
  await page.locator('#command-bar .room-switch a[data-room="build"]').click();
  await expect(page).toHaveURL(/\/$/u);
  await expect(page.locator('#board-view')).toBeVisible();
});

test('a turn that fails says so and leaves the message owed; asking again gets her reply', async ({ page }) => {
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Invoice export');
  await control(page, '/__plan-turn-fail');
  await page.locator('#plan-input').fill('Exports for the accountant, monthly.');
  await page.locator('#plan-input').press('Enter');
  await expect(page.locator('#plan-log .plan-msg--notice')).toContainText('Margo stopped before she finished');
  await expect(page.locator('#plan-retry')).toBeVisible();
  await expect(page.locator('#plan-retry')).toContainText('Margo has not answered your last message.');
  await page.locator('#plan-retry button').click();
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(1);
  await expect(page.locator('#plan-retry')).toBeHidden();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
});

test('on a phone the room is one column with no sideways scroll, and the switch stays inside the brand', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'A plan with a rather long name for a small screen');
  await page.locator('#plan-input').fill('Short idea.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
  const geometry = await page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      talk: box('#plan-talk'),
      doc: box('#plan-doc'),
      side: box('#plan-side'),
      brand: box('.command-bar__brand'),
      rooms: box('.room-switch'),
      send: box('#plan-send'),
    };
  });
  expect(geometry.overflow).toBe(false);
  // One column: the conversation, then the Blueprint, then what waits.
  expect(geometry.doc.top).toBeGreaterThanOrEqual(geometry.talk.bottom - 1);
  expect(geometry.side.top).toBeGreaterThanOrEqual(geometry.doc.bottom - 1);
  expect(Math.abs(geometry.doc.left - geometry.talk.left)).toBeLessThanOrEqual(1);
  expect(geometry.send.right).toBeLessThanOrEqual(390);
  expect(geometry.rooms.top).toBeGreaterThanOrEqual(geometry.brand.top);
  expect(geometry.rooms.bottom).toBeLessThanOrEqual(geometry.brand.bottom + 1);
});
