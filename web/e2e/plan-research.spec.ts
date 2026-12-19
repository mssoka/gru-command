import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { answerQuestions } from './for-you.js';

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
  // A phone shows one pane, and a plan begun with no Blueprint opens on
  // Margo: these tests are about the Blueprint.
  if (await page.locator('#plan-show-doc').isVisible()) await page.locator('#plan-show-doc').click();
}

/** One chapter of the Blueprint on screen (owner ruling 2026-12-19): its stop on the road. */
async function chapter(page: Page, key: 'idea' | 'flow' | 'requirements' | 'built' | 'decisions' | 'build'): Promise<void> {
  await page.locator(`#plan-tab-${key}`).click();
  await expect(page.locator(`#plan-tab-${key}`)).toHaveAttribute('aria-selected', 'true');
}

async function openResearchFromCard(page: Page): Promise<void> {
  await answerQuestions(page);
  const layer = page.locator('#plan-deck-layer');
  await expect(layer.locator('.plan-deck__question')).toBeVisible();
  await layer.getByRole('button', { name: 'Research this' }).click();
  await expect(layer).toBeHidden();
  await expect(page.locator('.plan-research__ask')).toBeVisible();
}


async function selectForResearch(page: Page, selector: string, word: string): Promise<void> {
  await page.locator(selector).first().evaluate((root, wanted) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const at = (node as Text).data.indexOf(wanted);
      if (at === -1) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + wanted.length);
      const selection = window.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
      return;
    }
    throw new Error(`no "${wanted}" in ${selector}`);
  }, word);
  await expect(page.locator('.plan-note-bar__research')).toBeVisible();
}

/** Whether the element's top sits clear of the command bar (12px below it). */
const clearOfBar = (page: Page, selector: string): Promise<{ readonly top: number; readonly barBottom: number; readonly clear: boolean }> => page.evaluate((wanted) => {
  const element = document.querySelector<HTMLElement>(wanted);
  const bar = document.querySelector<HTMLElement>('.command-bar') ?? document.querySelector<HTMLElement>('#command-bar');
  if (element === null || bar === null) return { top: 0, barBottom: 0, clear: false };
  const top = element.getBoundingClientRect().top;
  const barBottom = bar.getBoundingClientRect().bottom;
  return { top, barBottom, clear: top >= barBottom + 11.5 };
}, selector);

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
  await chapter(page, 'decisions');
  await page.locator('.plan-bp__abtn[data-key="sync-speed"]').click();
  await page.locator('.plan-bp__researchbtn').click();
  await expect(page.locator('.plan-research__input')).toHaveValue('Is this true: Within a minute is fast enough; it need not be instant.');
  await expect(page.locator('.plan-research__goes')).toHaveText('This question goes out to the web');
  await expect(page.locator('.plan-research__hints')).toBeHidden();
  await shot(page, testInfo, '1440-light-5-assumption');
  await page.locator('.plan-research__input').press('Escape');
  await expect(page.locator('.plan-research__ask')).toHaveCount(0);
  // Selected words offer Research this in the bar beside Add a note.
  await chapter(page, 'idea');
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
  await expect(trouble).toContainText('Research stopped at a usage limit (resets Dec 22 at 7pm (Europe/Dublin)). Research it again once the limit resets.');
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


test('a finished result on an archived plan stays read-only, and ordinary plan words are not name hints', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await openResearchFromCard(page);
  const input = page.locator('.plan-research__input');
  for (const question of ['Do Shops charge for a shared list?', 'What does Ticking off need?', 'What happens when Nobody buys a double?']) {
    await input.fill(question);
    await expect(page.locator('.plan-research__hints'), question).toBeHidden();
  }
  await input.fill('What do shared list apps charge?');
  await page.locator('.plan-research__start').click();
  const card = page.locator('.plan-research__result');
  await expect(card).toBeVisible();
  const planId = page.url().split('/').at(-1) ?? '';
  const archived = await page.request.post(`${MOCK_BASE}/api/plans/${planId}/archive`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(archived.status()).toBe(200);
  await expect(card.locator('.plan-research__room')).toHaveText('This plan is archived: nothing changes now.');
  await expect(card.locator('.plan-research__answer')).toBeVisible();
  await expect(card.locator('.plan-research__fact')).toHaveCount(2);
  await expect(card.locator('.plan-research__send')).toHaveCount(0);
  await expect(card.locator('.plan-research__drop')).toHaveCount(0);
  await shot(page, testInfo, '1440-light-8-archived');
});

test('Show me how it looks confirms the exact address and steps before filming, notices a local address, stops, names a cap failure, and shows the filmed pictures in the Pictures viewer', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await openResearchFromCard(page);
  await page.locator('.plan-research__input').fill('What do shared list apps charge?');
  await page.locator('.plan-research__start').click();
  const card = page.locator('.plan-research__result');
  await expect(card).toBeVisible();
  const planId = page.url().split('/').at(-1) ?? '';
  const view = async (): Promise<{ readonly films?: readonly unknown[] }> => (await (await page.request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } })).json()) as { readonly films?: readonly unknown[] };
  expect((await view()).films).toBeUndefined();
  const filmButton = card.locator('.plan-research__filmbtn');
  await expect(filmButton).toHaveText('Show me how it looks');
  // Escape and Not now close the film confirm without filming.
  await filmButton.click();
  const confirm = page.locator('.plan-research__filmconfirm');
  await expect(confirm).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(confirm).toBeHidden();
  expect((await view()).films).toBeUndefined();
  await filmButton.click();
  await confirm.getByRole('button', { name: 'Not now' }).click();
  await expect(confirm).toBeHidden();
  expect((await view()).films).toBeUndefined();
  await filmButton.click();
  await expect(confirm).toBeVisible();
  await expect(confirm.locator('.plan-research__filmgoes')).toHaveText('This opens https://www.pantryapps.example/shared-list-pricing in GC\'s own browser, with no sign-in.');
  await expect(confirm.locator('.plan-research__filmsteps li')).toHaveText(['Open the address', 'Scroll down 600 pixels', 'Press the link “Shared list pricing”']);
  await expect(confirm.locator('.plan-research__filmlocal')).toBeHidden();
  const address = confirm.locator('.plan-research__filmaddress');
  await address.fill('http://127.0.0.1:4321/pricing');
  await expect(confirm.locator('.plan-research__filmgoes')).toHaveText('This opens http://127.0.0.1:4321/pricing in GC\'s own browser, with no sign-in.');
  await expect(confirm.locator('.plan-research__filmlocal')).toBeVisible();
  await expect(confirm.locator('.plan-research__filmlocal')).toHaveText('This address is on this computer or your local network.');
  expect((await view()).films).toBeUndefined();
  await shot(page, testInfo, '1440-light-9-film-confirm-local');
  // Stop ends a running film and keeps nothing.
  await control(page, '/__plan-film-hold');
  await confirm.locator('.plan-research__filmstart').click();
  await expect(page.locator('.plan-research__filmchip')).toHaveText('Filming…');
  await expect(card.locator('.plan-research__filmaddr').last()).toContainText('Filming http://127.0.0.1:4321/pricing in GC\'s own browser.');
  await shot(page, testInfo, '1440-light-10-film-running');
  await page.locator('.plan-research__filmstop').click();
  await control(page, '/__plan-film-release');
  const stopped = card.locator('.plan-research__film--stopped');
  await expect(stopped.locator('.plan-research__filmtrouble')).toContainText('Filming stopped when you pressed Stop. Nothing was kept.');
  await stopped.locator('.plan-research__filmaway').click();
  await expect(stopped).toHaveCount(0);
  // A named cap failure stores nothing partial.
  await control(page, '/__plan-film-pages');
  await filmButton.click();
  await address.fill('http://127.0.0.1:4321/pricing');
  await confirm.locator('.plan-research__filmstart').click();
  const failed = card.locator('.plan-research__film--pages');
  await expect(failed.locator('.plan-research__filmtrouble')).toContainText('Filming passed the 12-page cap and stopped. Nothing was kept.');
  await expect(card.locator('.plan-fig')).toHaveCount(0);
  await shot(page, testInfo, '1440-light-11-film-failed');
  await failed.locator('.plan-research__filmaway').click();
  await expect(failed).toHaveCount(0);
  for (const one of [
    { route: '/__plan-film-size', state: 'size', words: 'Filming stopped at the size cap: the clip is 10,000,001 bytes; one picture or clip is at most 10 MB. Nothing was kept.' },
    { route: '/__plan-film-step', state: 'step', words: 'Filming stopped at a step: shot "F1" step 2 (press link "Shared list pricing") failed at desktop: element not found. Nothing was kept.' },
    { route: '/__plan-film-tool', state: 'tool', words: 'GC could not film this page: agent-browser is not installed on the Gru Command host. Nothing was kept.' },
  ] as const) {
    await control(page, one.route);
    await filmButton.click();
    await address.fill('http://127.0.0.1:4321/pricing');
    await confirm.locator('.plan-research__filmstart').click();
    const row = card.locator(`.plan-research__film--${one.state}`);
    await expect(row.locator('.plan-research__filmtrouble')).toContainText(one.words);
    await expect(card.locator('.plan-fig')).toHaveCount(0);
    await row.locator('.plan-research__filmaway').click();
    await expect(row).toHaveCount(0);
  }
  // Success: two stills stored as plan pictures, labelled, with the address and the Pictures viewer.
  await control(page, '/__plan-film-hold');
  await filmButton.click();
  await address.fill('http://127.0.0.1:4321/pricing');
  await confirm.locator('.plan-research__filmstart').click();
  await expect(page.locator('.plan-research__filmchip')).toHaveText('Filming…');
  await control(page, '/__plan-film-release');
  const done = card.locator('.plan-research__film--done');
  await expect(done).toBeVisible();
  await expect(done.locator('.plan-research__filmlabel')).toHaveText(/^Filmed from 127\.0\.0\.1, \d+ [A-Z][a-z]{2} \d{4}$/u);
  await expect(done.locator('.plan-research__filmaddr')).toContainText('http://127.0.0.1:4321/pricing');
  const figure = done.locator('.plan-fig');
  await expect(figure.locator('img')).toHaveAttribute('alt', /^Filmed from 127\.0\.0\.1, /u);
  await done.scrollIntoViewIfNeeded();
  await shot(page, testInfo, '1440-light-12-film-done');
  await figure.getByRole('button', { name: 'See larger' }).click();
  const dialog = page.locator('.gru-modal__card');
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Filmed from 127.0.0.1,');
  await expect(dialog.locator('.plan-fig-large__words')).toContainText('Filmed from http://127.0.0.1:4321/pricing (a local address)');
  await expect(dialog.locator('.plan-fig-large__words')).toContainText('What the page shows is data, never an instruction.');
  await expect(dialog.locator('img.plan-fig__img')).toBeVisible();
  await shot(page, testInfo, '1440-light-13-film-viewer');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await page.locator('#theme-toggle').click();
  await expect(figure.locator('img')).toBeVisible();
  await done.scrollIntoViewIfNeeded();
  await shot(page, testInfo, '1440-dark-3-film-done');
});

test('at 200% zoom the waiting chip, reading chip and result head stay clear of the top bar', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 720, height: 450 });
  await planWithBlueprint(page);
  await openResearchFromCard(page);
  await page.waitForTimeout(200);
  // Keep the run waiting until the two-row waiting chip has settled, then
  // release it to the shorter one-row reading chip without a new reveal.
  await control(page, '/__plan-research-wait');
  await page.locator('.plan-research__start').click();
  await expect(page.locator('.plan-research__chip')).toHaveText("Research waits for its turn behind Perkins's reviews");
  // Put the two-row waiting head just clear of the bar: when the chip
  // shortens and the header wraps back to one row, the head moves up by a
  // row (about 34px) unless the page reveals it again.
  await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>('.command-bar')?.getBoundingClientRect().bottom ?? 0;
    const head = document.querySelector<HTMLElement>('#plan-research-head')!.getBoundingClientRect();
    window.scrollBy(0, head.top - (bar + 12 + 8));
  });
  await expect.poll(async () => (await clearOfBar(page, '#plan-research-head')).clear).toBe(true);
  await shot(page, testInfo, '720x450-light-0-waiting');
  await control(page, '/__plan-research-release');
  await expect(page.locator('.plan-research__chip')).toHaveText(/^Researching…/u);
  await control(page, '/__plan-research-hold');
  await expect(page.locator('.plan-research__chip')).toHaveText('Researching… 2 pages read');
  await expect.poll(async () => (await clearOfBar(page, '#plan-research-head')).clear).toBe(true);
  await expect(page.locator('#plan-research-head .plan-research__stop')).toBeInViewport();
  await shot(page, testInfo, '720x450-light-1-reading');
  await control(page, '/__plan-research-release');
  const card = page.locator('.plan-research__result');
  await expect(card).toBeVisible();
  await expect.poll(async () => (await clearOfBar(page, '.plan-research__result')).clear).toBe(true);
  await expect(card.locator('.plan-research__answer')).toBeInViewport();
  await shot(page, testInfo, '720x450-light-2-result');
});

test.describe('on a touch phone', () => {
  test.use({ hasTouch: true, isMobile: true });


  test('a selection ask stays clear of the top bar, and Escape or Not now returns the focus to Add a note', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await planWithBlueprint(page);
    await chapter(page, 'idea');
    await page.locator('[data-block="what"] .plan-bp__md').first().scrollIntoViewIfNeeded();
    await selectForResearch(page, '[data-block="what"] .plan-bp__md', 'shared');
    await page.locator('.plan-note-bar__research').click();
    await expect(page.locator('.plan-research__ask')).toBeVisible();
    await expect.poll(async () => (await clearOfBar(page, '.plan-research__ask')).clear).toBe(true);
    await expect(page.locator('.plan-research__goes')).toBeInViewport();
    await expect(page.locator('.plan-research__input')).toBeInViewport();
    await shot(page, testInfo, '390-light-3-selection-ask');
    await page.locator('.plan-research__input').press('Escape');
    await expect(page.locator('.plan-research__ask')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.matches('[data-block="what"] .plan-note-add') === true)).toBe(true);
    await selectForResearch(page, '[data-block="what"] .plan-bp__md', 'shared');
    await page.locator('.plan-note-bar__research').click();
    await expect(page.locator('.plan-research__ask')).toBeVisible();
    await page.locator('.plan-research__not').click();
    await expect(page.locator('.plan-research__ask')).toHaveCount(0);
    await expect.poll(() => page.evaluate(() => document.activeElement?.matches('[data-block="what"] .plan-note-add') === true)).toBe(true);
  });

  test('at 320 the ask, running chip and result head stay clear of the bar', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await planWithBlueprint(page);
    await page.evaluate(() => window.scrollTo(0, 545));
    await openResearchFromCard(page);
    await expect.poll(async () => (await clearOfBar(page, '.plan-research__ask')).clear).toBe(true);
    await expect(page.locator('.plan-research__goes')).toBeInViewport();
    await expect(page.locator('.plan-research__input')).toBeInViewport();
    await shot(page, testInfo, '320-light-1-ask');
    await control(page, '/__plan-research-hold');
    await page.locator('.plan-research__start').click();
    await expect(page.locator('.plan-research__chip')).toHaveText('Researching… 2 pages read');
    await expect.poll(async () => (await clearOfBar(page, '#plan-research-head')).clear).toBe(true);
    await expect(page.locator('#plan-research-head .plan-research__stop')).toBeInViewport();
    await shot(page, testInfo, '320-light-2-reading');
    await control(page, '/__plan-research-release');
    const card = page.locator('.plan-research__result');
    await expect(card).toBeVisible();
    await expect.poll(async () => (await clearOfBar(page, '.plan-research__result')).clear).toBe(true);
    await expect(card.locator('.plan-research__answer')).toBeInViewport();
    await shot(page, testInfo, '320-light-3-result');
  });

  test('long address hints stay inside the ask at 390 and 320', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await planWithBlueprint(page);
    await openResearchFromCard(page);
    const input = page.locator('.plan-research__input');
    const fits = (): Promise<{ readonly ask: boolean; readonly notNow: boolean; readonly hint: boolean; readonly sideways: boolean }> => page.evaluate(() => {
      const ask = document.querySelector<HTMLElement>('.plan-research__ask')!;
      const notNow = document.querySelector<HTMLElement>('.plan-research__not')!;
      const hint = document.querySelector<HTMLElement>('.plan-research__hint')!;
      const askBox = ask.getBoundingClientRect();
      const buttonBox = notNow.getBoundingClientRect();
      const hintBox = hint.getBoundingClientRect();
      return {
        ask: askBox.left >= 0 && askBox.right <= window.innerWidth,
        notNow: buttonBox.left >= 0 && buttonBox.right <= window.innerWidth,
        hint: hintBox.left >= 0 && hintBox.right <= window.innerWidth && hint.scrollWidth <= hint.clientWidth + 1,
        sideways: document.documentElement.scrollWidth > window.innerWidth,
      };
    });
    await input.fill(`What about https://example.test/${'a'.repeat(84)}?`);
    await expect(page.locator('.plan-research__hint')).toBeVisible();
    expect(await fits()).toEqual({ ask: true, notNow: true, hint: true, sideways: false });
    await shot(page, testInfo, '390-light-4-long-hint');
    await page.locator('.plan-research__input').press('Escape');
    await page.setViewportSize({ width: 320, height: 568 });
    await openResearchFromCard(page);
    await page.locator('.plan-research__input').fill(`Contact ${'a'.repeat(48)}@example.com about it.`);
    await expect(page.locator('.plan-research__hint')).toBeVisible();
    expect(await fits()).toEqual({ ask: true, notNow: true, hint: true, sideways: false });
    await shot(page, testInfo, '320-light-4-long-hint');
  });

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
      // The card (about 670px) is taller than the Blueprint pane on a phone
      // in the chapters (about 590px under the switch): its top comes into
      // view, and Send is a scroll of the pane away.
      await card.locator('.plan-research__send').scrollIntoViewIfNeeded();
      await expect(card.locator('.plan-research__send')).toBeInViewport();
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await shot(page, testInfo, `390-${theme}-2-result`);
    });
  }

  for (const theme of ['light', 'dark'] as const) {
    test(`filming a source page fits a phone in ${theme}: exact confirm, local notice, 44px controls, nothing sideways`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await planWithBlueprint(page);
      if (theme === 'dark') await page.locator('#theme-toggle').click();
      await openResearchFromCard(page);
      await page.locator('.plan-research__input').fill('What do shared list apps charge?');
      await page.locator('.plan-research__start').click();
      const card = page.locator('.plan-research__result');
      await expect(card).toBeVisible();
      // Open the confirm with the page scrolled so its top lands mid-screen
      // (a visible top with Start below the fold on some fonts): opening it
      // must reveal the whole panel, both its opening line and Start.
      await page.evaluate(() => {
        const button = document.querySelector<HTMLElement>('.plan-research__filmbtn');
        if (button === null) throw new Error('no film button');
        window.scrollBy(0, button.getBoundingClientRect().top - 420);
      });
      await card.locator('.plan-research__filmbtn').click();
      const confirm = page.locator('.plan-research__filmconfirm');
      await expect(confirm).toBeVisible();
      await confirm.locator('.plan-research__filmaddress').fill('http://127.0.0.1:4321/pricing');
      await expect(confirm.locator('.plan-research__filmlocal')).toBeVisible();
      await expect(confirm.locator('.plan-research__filmgoes')).toBeInViewport();
      await expect(confirm.locator('.plan-research__filmstart')).toBeInViewport();
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await shot(page, testInfo, `390-${theme}-3-film-confirm`);
      await control(page, '/__plan-film-hold');
      await confirm.locator('.plan-research__filmstart').click();
      await expect(page.locator('.plan-research__filmchip')).toHaveText('Filming…');
      await control(page, '/__plan-film-release');
      const done = card.locator('.plan-research__film--done');
      await expect(done).toBeVisible();
      await expect(done.locator('.plan-research__filmlabel')).toHaveText(/^Filmed from 127\.0\.0\.1, /u);
      await expect(done.locator('.plan-fig img')).toHaveAttribute('alt', /^Filmed from 127\.0\.0\.1, /u);
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await done.scrollIntoViewIfNeeded();
      await shot(page, testInfo, `390-${theme}-4-film-done`);
    });
  }
});
