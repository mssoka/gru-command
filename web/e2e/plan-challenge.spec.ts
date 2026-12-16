import { expect, test, type Page, type TestInfo } from '@playwright/test';

/**
 * Challenge (#693 phase 4, look B) against the mock's plan routes and its
 * readers (web/mock/plans.ts): Challenge it says who reads and what it
 * costs before Start; a chip with Stop while they read; one finding at a
 * time over the Blueprint, Waiting on you's "Challenge · 3 to sort" leading
 * to it; Send to Margo and Not a problem, by key too, each card stamped and
 * the focus on the next; the tray's note from the Challenge with its reader;
 * how they were sorted; Stop; a usage limit said with when to go on. On a
 * phone and in dark: the card with every control 44px tall and nothing
 * scrolling sideways.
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

/** Readers asked, read, and their three findings in: the first card up. */
async function findingsIn(page: Page): Promise<void> {
  await page.locator('#plan-challenge-go').click();
  await page.locator('.plan-challenge__start').click();
  await expect(page.locator('.plan-challenge__card')).toBeVisible();
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 1 of 3');
}

/** A shot of the page for the record, in the test's own output folder,
 * once every animation and transition that ends has ended (the theme's
 * colours fade in after the switch). */
async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map((animation) => animation.finished.catch(() => undefined))));
  await page.screenshot({ path: testInfo.outputPath('challenge-captures', `${name}.png`) });
}

/** The focus's `data-focus`, its finding, or its id. */
const focusName = (page: Page): Promise<string | null> => page.evaluate(() => {
  const active = document.activeElement as HTMLElement | null;
  return active?.dataset['focus'] ?? active?.dataset['finding'] ?? (active?.id || active?.tagName) ?? null;
});

/** Every card and head control shorter than 44px, and whether the page scrolls sideways. */
const phoneCheck = (page: Page): Promise<{ readonly short: readonly string[]; readonly sideways: boolean }> => page.evaluate(() => ({
  short: [...document.querySelectorAll<HTMLElement>('#plan-challenge button, #plan-challenge-head button')]
    .filter((one) => one.getBoundingClientRect().height > 0 && one.getBoundingClientRect().height < 44)
    .map((one) => one.textContent ?? ''),
  sideways: document.documentElement.scrollWidth > window.innerWidth,
}));

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
});

test('Challenge it says who reads and what it costs, its readers read with Stop beside them, and each finding is sorted one at a time into the tray or away', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await control(page, '/__plan-challenge-hold');
  await page.locator('#plan-challenge-go').click();
  await expect(page.locator('.plan-challenge__what')).toHaveText('The skeptic looks for what could go wrong in version 1.');
  await expect(page.locator('.plan-challenge__fine')).toContainText('It uses the same account as Margo, about as much as one review of a pull request, and takes a few minutes (a reader stops at 8).');
  expect(await focusName(page)).toBe('start');
  await shot(page, testInfo, '1440-light-1-ask');
  await page.keyboard.press('Enter');
  await expect(page.locator('#plan-challenge-working')).toHaveText('The skeptic is reading');
  expect(await focusName(page)).toBe('stop');
  await shot(page, testInfo, '1440-light-2-reading');
  await control(page, '/__plan-challenge-release');
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 1 of 3');
  await expect(page.locator('#plan-challenge-waiting')).toContainText('Challenge · 3 to sort');
  await expect(page.locator('.plan-challenge__mark')).toHaveText('catches up later');
  await page.locator('#plan-challenge-waiting').click();
  expect(await focusName(page)).toBe('F1');
  await shot(page, testInfo, '1440-light-3-card');
  // Key 1 sends it on: stamped, then the next card has the focus.
  await page.keyboard.press('1');
  await expect(page.locator('.plan-challenge__stamp')).toHaveText('With your notes, not sent yet');
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 2 of 3');
  await expect.poll(() => focusName(page)).toBe('F2');
  await expect(page.locator('#plan-challenge-waiting')).toContainText('Challenge · 2 to sort');
  await page.locator('.plan-challenge__drop').click();
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 3 of 3');
  await expect.poll(() => focusName(page)).toBe('F3');
  await page.keyboard.press('2');
  await expect(page.locator('.plan-challenge__end')).toContainText('1 with your notes, not sent yet · 2 not a problem');
  await expect.poll(() => focusName(page)).toBe('away');
  await expect(page.locator('#plan-challenge-waiting')).toBeHidden();
  // The tray: the reader's words, led by who found them, with Take back and no Change.
  const sent = page.locator('#plan-sections .plan-notes [data-note="N1"]');
  await expect(sent.locator('.plan-note__text')).toHaveText('The skeptic found: When two changes clash the newest wins, but newest by when it was made or when it arrives? A phone with no signal all afternoon can catch up and tick off the oat milk your partner added again since.');
  await expect(sent.locator('button.plan-note__btn')).toHaveText(['Take back']);
  await shot(page, testInfo, '1440-light-4-all-sorted');
  await sent.scrollIntoViewIfNeeded();
  await shot(page, testInfo, '1440-light-5-tray');
  // Not sent yet: the end leads to Your notes, and the focus goes there.
  await page.locator('.plan-challenge__end').getByRole('button', { name: 'Go to your notes' }).click();
  await expect(page.locator('.plan-challenge__end')).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.querySelector('#plan-sections .plan-notes')?.contains(document.activeElement) ?? false)).toBe(true);
});

test('Stop ends the readers and puts the focus on Challenge it; a usage limit says when to go on', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await control(page, '/__plan-challenge-hold');
  await page.locator('#plan-challenge-go').click();
  await page.locator('.plan-challenge__start').click();
  await expect(page.locator('#plan-challenge-working')).toHaveText('The skeptic is reading');
  await page.locator('#plan-challenge-stop').click();
  await expect(page.locator('#plan-challenge-working')).toBeHidden();
  await expect.poll(() => focusName(page)).toBe('go');
  await control(page, '/__plan-challenge-release');
  await control(page, '/__plan-challenge-limit');
  await page.locator('#plan-challenge-go').click();
  await page.locator('.plan-challenge__start').click();
  await expect(page.locator('.plan-challenge__said--trouble')).toContainText(
    'The skeptic stopped at a usage limit (the limit resets in about two hours). Challenge it again once the limit resets.',
  );
  await shot(page, testInfo, '1440-light-6-usage-limit');
});

test('a Challenge that finds nothing says so plainly, by reader, and praises nothing', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await control(page, '/__plan-challenge-nothing');
  await page.locator('#plan-challenge-go').click();
  await page.locator('.plan-challenge__start').click();
  const said = page.locator('.plan-challenge__said');
  await expect(said.locator('p')).toHaveText(['The skeptic found nothing that could sink it.']);
  await expect(page.locator('.plan-challenge__said--trouble, .plan-challenge__card, #plan-challenge-waiting:visible')).toHaveCount(0);
  await shot(page, testInfo, '1440-light-7-nothing');
  await page.setViewportSize({ width: 390, height: 844 });
  await said.scrollIntoViewIfNeeded();
  await shot(page, testInfo, '390-light-3-nothing');
  await said.getByRole('button', { name: 'Put away' }).click();
  await expect(said).toHaveCount(0);
  await expect.poll(() => focusName(page)).toBe('go');
});

test('in dark, the card reads as in light', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await page.locator('#theme-toggle').click();
  await findingsIn(page);
  await shot(page, testInfo, '1440-dark-3-card');
});

test.describe('on a touch phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const theme of ['light', 'dark'] as const) {
    test(`the finding card fits the screen in ${theme}: every control 44px tall, nothing scrolls sideways`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await planWithBlueprint(page);
      if (theme === 'dark') await page.locator('#theme-toggle').click();
      await control(page, '/__plan-challenge-hold');
      await page.locator('#plan-challenge-go').click();
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await shot(page, testInfo, `390-${theme}-1-ask`);
      await page.locator('.plan-challenge__start').click();
      await expect(page.locator('#plan-challenge-working')).toHaveText('The skeptic is reading');
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await control(page, '/__plan-challenge-release');
      await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 1 of 3');
      await page.locator('.plan-challenge__card').scrollIntoViewIfNeeded();
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await shot(page, testInfo, `390-${theme}-2-card`);
    });
  }
});
