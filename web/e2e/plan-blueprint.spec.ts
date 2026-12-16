import { expect, test, type Page } from '@playwright/test';

/**
 * The Blueprint page (#693 phase 2, step 2) against the mock's plan routes
 * and scripted planner (web/mock/plans.ts): what Margo assumed, kept with
 * no turn and kept through a reload; Change sending a message about the
 * assumption; a star that stays; and her next revision in Compare.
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
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
}

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('a keep starts no turn, says so where her words are and in Assumed, and survives a reload', async ({ page }) => {
  await planWithBlueprint(page);
  const sections = page.locator('#plan-sections');
  await expect(sections.locator('#plan-bp-count')).toHaveText('5 made by Margo · 0 kept by you');
  // Her words in yellow, where they are: R2's "within a minute".
  const words = sections.locator('.plan-bp__req[data-id="R2"] mark[data-assume="sync-speed"]');
  await expect(words).toHaveText('within a minute');
  await words.click();
  const panel = page.locator('#plan-bp-panel');
  await expect(panel.locator('.plan-bp__says')).toHaveText('Within a minute is fast enough; it need not be instant.');
  await expect(panel.locator('.plan-bp__where')).toHaveText('It rests on R2: A change made by one shows for the other within a minute.');
  const posts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST') posts.push(new URL(request.url()).pathname.replace(/plan-[0-9a-f]{12}/u, '<plan>'));
  });
  await panel.locator('.plan-bp__keepbtn').click();
  await expect(panel.locator('.plan-bp__kept')).toHaveText('✓ Kept by you');
  await expect(sections.locator('#plan-bp-count')).toHaveText('5 made by Margo · 1 kept by you');
  await expect(sections.locator('.plan-bp__arow[data-key="sync-speed"]')).toContainText('✓ kept by you');
  await expect(words).toHaveClass(/plan-bp__assume--kept/u);
  // No turn: one write, to the keep route, and nothing to her.
  expect(posts).toEqual(['/api/plans/<plan>/assumptions/sync-speed/keep']);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(page.locator('#plan-log .plan-msg:not(#plan-live)')).toHaveCount(2);

  await page.reload();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1');
  await expect(sections.locator('#plan-bp-count')).toHaveText('5 made by Margo · 1 kept by you');
  await expect(sections.locator('.plan-bp__arow[data-key="sync-speed"]')).toContainText('✓ kept by you');
  await expect(sections.locator('mark[data-assume="sync-speed"]')).toHaveClass(/plan-bp__assume--kept/u);
});

test('Change sends a message about the assumption and the revision shown, and her new revision shows in Compare', async ({ page }) => {
  await planWithBlueprint(page);
  await page.locator('#plan-sections [data-block="who"] mark[data-assume="household"]').click();
  const panel = page.locator('#plan-bp-panel');
  await expect(panel.locator('.plan-bp__where')).toHaveText('It rests on Who it is for: The two people who share a kitchen, each on their own phone.');
  await panel.locator('.plan-bp__input').fill('Three of us: my sister lives with us.');
  const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/messages'));
  await panel.locator('.plan-bp__change').click();
  expect((await sent).postDataJSON()).toEqual({
    text: 'Three of us: my sister lives with us.',
    about: { kind: 'assumption', key: 'household', intent: 'change', revision: 1 },
  });
  // Her turn follows: she rewords it and writes revision 2.
  await expect(page.locator('#plan-log .plan-msg--owner').last()).toHaveText('Three of us: my sister lives with us.');
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(2);
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 2');
  await expect(page.locator('.plan-bp__arow[data-key="household"]')).toContainText('Three of us: my sister lives with us.');
  await expect(panel.locator('.plan-bp__says')).toHaveText('Three of us: my sister lives with us.');

  // Compare: revision 2 against the one before it.
  await page.locator('.plan-bp__comparebtn').click();
  const compare = page.locator('.plan-bp__compare');
  await expect(compare.locator('.plan-bp__against')).toContainText('Revision 2 against');
  await expect(compare.locator('#plan-bp-against')).toHaveValue('1');
  await expect(compare.locator('.plan-bp__csum')).toHaveText('2 sections changed');
  await expect(compare.locator('.plan-bp__cpart[data-section="What this is"] ins')).toHaveText('Notes from you: Three of us: my sister lives with us.');
  await expect(compare.locator('.plan-bp__cpart[data-section="Assumed"] del')).toHaveText('One household of two people; no sharing beyond it');
  await expect(compare.locator('.plan-bp__cpart[data-section="Assumed"] ins')).toHaveText('Three of us: my sister lives with us');
  await compare.locator('.plan-bp__cdone').click();

  // The revision picker: the first one, to read, named in the pane's heading.
  await page.locator('#plan-bp-revision').selectOption('1');
  await expect(page.locator('.plan-bp__older')).toContainText('Revision 1 of 2');
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 1 of 2');
  await expect(page.locator('.plan-bp__arow[data-key="household"]')).toContainText('One household of two people; no sharing beyond it.');
  await page.locator('.plan-bp__back').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 2');
});

test('a star starts no turn and stays through a reload, and so does taking it off', async ({ page }) => {
  await planWithBlueprint(page);
  const chip = page.locator('#plan-sections .plan-bp__idea[data-key="expiry-reminders"]');
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
  await chip.click();
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await expect(chip).toHaveClass(/plan-bp__idea--starred/u);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(page.locator('#plan-log .plan-msg:not(#plan-live)')).toHaveCount(2);
  await page.reload();
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#plan-sections .plan-bp__idea[data-key="recipes"]')).toHaveAttribute('aria-pressed', 'false');
  await chip.click();
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
  await page.reload();
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
});

test('on a phone the Blueprint page, an open panel and Compare scroll nothing sideways', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await planWithBlueprint(page);
  await page.locator('#plan-sections .plan-bp__abtn[data-key="household"]').click();
  await page.locator('#plan-bp-panel .plan-bp__input').fill('Three of us.');
  await page.locator('#plan-bp-panel .plan-bp__change').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · revision 2');
  const overflow = (): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(await overflow()).toBe(false);
  await page.locator('.plan-bp__comparebtn').click();
  await expect(page.locator('.plan-bp__csum')).toHaveText('2 sections changed');
  expect(await overflow()).toBe(false);
});
