import { expect, test, type Page, type TestInfo } from '@playwright/test';

/**
 * Research (#693 phase 4) against the mock's plan routes: Research this on
 * a waiting card, an assumption's panel and selected words opens the ask
 * with the exact words that go out, the warning "This question goes out to
 * the web", hints at the plan's name and an address (never a block), and
 * what this runtime can do (Claude Code searches; Pi reads pages it or the
 * owner can name). While it reads, a chip says how many pages it read, with
 * Stop. The result card shows the short answer first, the facts with their
 * sources (a new tab, without a referrer), and options for a card; Send to
 * Margo (1) puts it in the tray as Research found, Drop (2) puts it away.
 * Nothing found says so plainly; a usage limit says when it can go on. On a
 * phone in light and dark every control is 44px tall and nothing scrolls
 * sideways.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';

async function control(page: Page, route: string): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}${route}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(response.status(), route).toBe(200);
}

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

async function openResearchFromCard(page: Page): Promise<void> {
  await page.locator('#plan-deck-open').click();
  const layer = page.locator('#plan-deck-layer');
  await expect(layer.locator('.plan-deck__question')).toBeVisible();
  await layer.getByRole('button', { name: 'Research this' }).click();
  await expect(layer).toBeHidden();
  await expect(page.locator('.plan-research__ask')).toBeVisible();
}

async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map((animation) => animation.finished.catch(() => undefined))));
  await page.screenshot({ path: testInfo.outputPath('research-captures', `${name}.png`) });
}

const phoneCheck = (page: Page): Promise<{ readonly short: readonly string[]; readonly sideways: boolean }> => page.evaluate(() => ({
  short: [...document.querySelectorAll<HTMLElement>('#plan-research button, #plan-research-head button')]
    .filter((one) => one.getBoundingClientRect().height > 0 && one.getBoundingClientRect().height < 44)
    .map((one) => one.textContent ?? ''),
  sideways: document.documentElement.scrollWidth > window.innerWidth,
}));

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
});

test('Research this on a waiting card shows the exact words, hints, reads pages, and its result goes to Margo as a note in the tray', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await openResearchFromCard(page);
  await expect(page.locator('.plan-research__goes')).toHaveText('This question goes out to the web');
  const input = page.locator('.plan-research__input');
  await expect(input).toHaveValue('Where does the list live?');
  await expect(page.locator('.plan-research__fine')).toContainText('Only these words go to the web');
  await expect(page.locator('.plan-research__fine')).toContainText('It uses the same account as Margo, about as much as one review of a pull request');
  await expect(page.locator('.plan-research__fine')).toContainText('It can search the web and read pages.');
  await input.fill('What does Pantry Pal charge? Email priya@example.com about it.');
  await expect(page.locator('.plan-research__hints')).toContainText('Pantry Pal');
  await expect(page.locator('.plan-research__hints')).toContainText('priya@example.com');
  // The capital at the start of the second sentence is not a name from the plan.
  await expect(page.locator('.plan-research__hints .plan-research__hint')).toHaveCount(2);
  await expect(page.locator('.plan-research__start')).not.toHaveAttribute('aria-disabled', 'true');
  await shot(page, testInfo, '1440-light-1-ask');
  await input.fill('What do shared list apps charge?');
  await control(page, '/__plan-research-hold');
  await page.locator('.plan-research__start').click();
  await expect(page.locator('.plan-research__chip')).toHaveText('Researching… 2 pages read');
  await expect(page.locator('.plan-research__chip')).toBeInViewport();
  await expect(page.locator('#plan-research-head .plan-research__stop')).toHaveText('Stop');
  await shot(page, testInfo, '1440-light-2-reading');
  await control(page, '/__plan-research-release');
  const card = page.locator('.plan-research__result');
  await expect(card).toBeVisible();
  await expect(card.locator('.plan-deck__head')).toBeInViewport();
  await expect(card.locator('.plan-research__found')).toHaveText('Enough to go on');
  await expect(card.locator('.plan-research__answer')).toHaveText('A shared list for two phones is usually free; paid plans cost a few dollars a month and sync within seconds.');
  await expect(card.locator('.plan-research__fact')).toHaveCount(2);
  await expect(card.locator('.plan-research__quote').first()).toHaveText('free for a household of two');
  const links = card.locator('.plan-research__source');
  await expect(links).toHaveText(['pantryapps.example · Shared list pricing', 'reviews.example · Best shared lists']);
  expect(await links.evaluateAll((nodes) => nodes.map((node) => {
    const link = node as HTMLAnchorElement;
    return [link.target, link.rel, link.getAttribute('href')];
  }))).toEqual([
    ['_blank', 'noopener noreferrer', 'https://www.pantryapps.example/shared-list-pricing'],
    ['_blank', 'noopener noreferrer', 'https://reviews.example/best-shared-lists'],
  ]);
  await expect(card.locator('.plan-research__options-head')).toHaveText('What it would mean for this plan\'s question');
  await expect(card.locator('.plan-research__option')).toHaveCount(2);
  await expect(card.locator('.plan-research__queries')).toHaveText('Searched the web for: “shared pantry list app pricing”, “shared list sync speed”.');
  await expect(card.locator('.plan-research__keys')).toHaveText('Keys: 1 sends, 2 drops');
  await shot(page, testInfo, '1440-light-3-result');
  await card.focus();
  await page.keyboard.press('1');
  await expect(card).toHaveCount(0);
  await expect(page.locator('.plan-research__end')).toContainText('Research: all sorted');
  await expect(page.locator('.plan-research__end')).toContainText('1 with your notes, not sent yet');
  const tray = page.locator('#plan-sections .plan-notes');
  await expect(tray.locator('.plan-note')).toHaveCount(1);
  await expect(tray.locator('.plan-note__place')).toHaveText('The card');
  await expect(tray.locator('.plan-note__item')).toHaveText('Where does the list live?');
  await expect(tray.locator('.plan-note__text')).toContainText('Research found: A shared list for two phones is usually free');
  await expect(tray.getByRole('button', { name: 'Change' })).toHaveCount(0);
  await expect(tray.getByRole('button', { name: 'Take back' })).toHaveCount(1);
  await tray.scrollIntoViewIfNeeded();
  await shot(page, testInfo, '1440-light-4-tray');
});

test('Research this sits on an assumption\'s panel and on selected words too, with that question filled in', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await page.locator('.plan-bp__abtn[data-key="sync-speed"]').click();
  await page.locator('.plan-bp__researchbtn').click();
  await expect(page.locator('.plan-research__input')).toHaveValue('Is this true: Within a minute is fast enough; it need not be instant.');
  await expect(page.locator('.plan-research__goes')).toHaveText('This question goes out to the web');
  await expect(page.locator('.plan-research__hints')).toBeHidden();
  await shot(page, testInfo, '1440-light-5-assumption');
  await page.locator('.plan-research__input').press('Escape');
  await expect(page.locator('.plan-research__ask')).toHaveCount(0);
  // Selected words offer Research this in the bar beside Add a note.
  await page.locator('[data-block="what"] .plan-bp__md').first().evaluate((root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const at = (node as Text).data.indexOf('shared');
      if (at === -1) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + 6);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      return;
    }
    throw new Error('no "shared" in What this is');
  });
  const bar = page.locator('.plan-note-bar');
  await expect(bar.locator('.plan-note-bar__research')).toBeVisible();
  await bar.locator('.plan-note-bar__research').click();
  await expect(page.locator('.plan-research__input')).toHaveValue('What does the web say about “shared”?');
  await page.locator('.plan-research__input').press('Escape');
  await expect(page.locator('.plan-research__ask')).toHaveCount(0);
});

test('nothing found says so plainly, and a usage limit says when it can go on', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await openResearchFromCard(page);
  await control(page, '/__plan-research-nothing');
  await page.locator('.plan-research__start').click();
  const card = page.locator('.plan-research__result');
  await expect(card.locator('.plan-research__found')).toHaveText('Nothing found');
  await expect(card.locator('.plan-research__answer')).toHaveText('Nothing on the web answered this question plainly.');
  await expect(card.locator('.plan-research__fact')).toHaveCount(0);
  await shot(page, testInfo, '1440-light-6-nothing');
  await card.focus();
  await page.keyboard.press('2');
  await expect(card).toHaveCount(0);
  await openResearchFromCard(page);
  await control(page, '/__plan-research-limit');
  await page.locator('.plan-research__start').click();
  const trouble = page.locator('.plan-research__trouble');
  await expect(trouble).toContainText('Research stopped at a usage limit (the limit resets in about two hours). Research it again once the limit resets.');
  await expect(trouble.locator('.plan-research__queries')).toHaveText('Searched the web for: “shared pantry list app pricing”, “shared list sync speed”.');
  await shot(page, testInfo, '1440-light-7-limit');
  await trouble.getByRole('button', { name: 'Put away' }).click();
  await expect(trouble).toHaveCount(0);
});

test('in dark, the ask and the result read as in light', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await page.locator('#theme-toggle').click();
  await openResearchFromCard(page);
  const input = page.locator('.plan-research__input');
  await input.fill('What does Pantry Pal cost? priya@example.com');
  await expect(page.locator('.plan-research__hints')).toContainText('Pantry Pal');
  await shot(page, testInfo, '1440-dark-1-ask');
  await input.fill('What do shared list apps charge?');
  await control(page, '/__plan-research-hold');
  await page.locator('.plan-research__start').click();
  await expect(page.locator('.plan-research__chip')).toHaveText('Researching… 2 pages read');
  await control(page, '/__plan-research-release');
  await expect(page.locator('.plan-research__result')).toBeVisible();
  await expect(page.locator('.plan-research__fact')).toHaveCount(2);
  await expect(page.locator('.plan-research__result .plan-research__answer')).toBeInViewport();
  await shot(page, testInfo, '1440-dark-2-result');
});

test.describe('on a touch phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  for (const theme of ['light', 'dark'] as const) {
    test(`the ask and the result fit the screen in ${theme}: every control 44px tall, nothing scrolls sideways`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 390, height: 844 });
      if (theme === 'dark') {
        // Pi has no web search: the panel says what it can do there before the press.
        await control(page, '/__plan-research-search?search=0');
      }
      await planWithBlueprint(page);
      if (theme === 'dark') await page.locator('#theme-toggle').click();
      await openResearchFromCard(page);
      await expect(page.locator('.plan-research__input')).toHaveValue('Where does the list live?');
      if (theme === 'dark') {
        await expect(page.locator('.plan-research__fine')).toContainText('reads pages you or it can name');
        await expect(page.locator('.plan-research__fine')).not.toContainText('It can search the web');
      } else {
        await expect(page.locator('.plan-research__fine')).toContainText('It can search the web and read pages.');
      }
      await expect(page.locator('.plan-research__goes')).toBeInViewport();
      await expect(page.locator('.plan-research__input')).toBeInViewport();
      await expect(page.locator('.plan-research__start')).toBeInViewport();
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await shot(page, testInfo, `390-${theme}-1-ask`);
      await control(page, '/__plan-research-hold');
      await page.locator('.plan-research__start').click();
      await expect(page.locator('.plan-research__chip')).toHaveText('Researching… 2 pages read');
      await control(page, '/__plan-research-release');
      const card = page.locator('.plan-research__result');
      await expect(card).toBeVisible();
      await expect(card.locator('.plan-research__answer')).toBeInViewport();
      await expect(card.locator('.plan-research__send')).toBeInViewport();
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await shot(page, testInfo, `390-${theme}-2-result`);
    });
  }
});
