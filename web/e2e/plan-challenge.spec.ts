import { expect, test, type Page, type TestInfo } from '@playwright/test';

/**
 * Challenge (#693 phase 4, look B) against the mock's plan routes and its
 * readers (web/mock/plans.ts): Challenge it says who reads and what it
 * costs before Start; a chip with Stop while they read; one finding at a
 * time over the Blueprint, the first row's "Challenge · 3 to sort" leading
 * to it; Send to Margo and Not a problem, by key too, each card stamped and
 * the focus on the next; the tray's note from the Challenge with its reader;
 * how they were sorted; Stop; a usage limit said with when to go on. On a
 * phone and in dark: the card with every control 44px tall and nothing
 * scrolling sideways. Readers end one after the other, as GC's do: one
 * pile, nothing moving under the pointer, "Sorted so far" while one still
 * reads; the focus goes to what took Stop's place, and a voice says once
 * what each reader brought; a card sorted in another window says so; a
 * full tray leads to the tray. Nothing moves under the owner's hand by
 * itself: the reading card holds the pile's place from Start, the first
 * finding takes it, what the pointer or finger is on stays under it, and a
 * card that came by itself holds its buttons a moment.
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
  // Version 1 opens at the stop that waits on the owner (How it works);
  // these tests read The idea. A phone stays on Margo until asked.
  if (await page.locator('#plan-tab-idea').isVisible()) await chapter(page, 'idea');
}

/** A card that came by itself has been seen: its buttons count. */
/** One chapter of the Blueprint on screen (owner ruling 2026-12-19): its stop on the road. */
async function chapter(page: Page, key: 'idea' | 'flow' | 'requirements' | 'built' | 'decisions' | 'build'): Promise<void> {
  await page.locator(`#plan-tab-${key}`).click();
  await expect(page.locator(`#plan-tab-${key}`)).toHaveAttribute('aria-selected', 'true');
}

/** On a phone the room shows one pane: a plan begun with no Blueprint
 * opens on Margo, so the Blueprint is asked for by its switch. */
async function blueprintPane(page: Page): Promise<void> {
  await page.locator('#plan-show-doc').click();
  await expect(page.locator('#plan-show-doc')).toHaveAttribute('aria-pressed', 'true');
}

/** The Challenge's button in the Blueprint's first row (the list under
 * Waiting on you went: owner ruling 2026-12-19, option A). */
async function challengeRow(page: Page): Promise<void> {
  await page.locator('#plan-challenge-waiting').click();
}

async function cardReady(page: Page): Promise<void> {
  await expect(page.locator('.plan-challenge__card .plan-challenge__drop')).not.toHaveAttribute('aria-disabled', 'true');
}

/** Readers asked, read, and their three findings in: the first card up, seen. */
async function findingsIn(page: Page): Promise<void> {
  await page.locator('#plan-challenge-go').click();
  await page.locator('.plan-challenge__start').click();
  await expect(page.locator('.plan-challenge__card')).toBeVisible();
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 3 to sort');
  await cardReady(page);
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

/** Every animation and transition that ends has ended. */
async function settled(page: Page): Promise<void> {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
    .map((animation) => animation.finished.catch(() => undefined))));
}

/** Whether the focus is on the element `selector` finds. */
const focusOn = (page: Page, selector: string): Promise<boolean> => page.evaluate((wanted) => document.activeElement?.matches(wanted) === true, selector);

/** A plan's notes, added through the routes as the tray's form does. */
async function addNotes(page: Page, planId: string, count: number): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const response = await page.request.post(`${MOCK_BASE}/api/plans/${planId}/notes`, {
      headers: { authorization: `Bearer ${MOCK_TOKEN}` },
      data: { text: `Note ${index + 1}.`, on: { part: 'section', key: 'who', quote: null, occurrence: null, revision: 1 } },
    });
    expect(response.status()).toBe(201);
  }
}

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
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 3 to sort');
  await expect(page.locator('#plan-challenge-waiting')).toContainText('Challenge · 3 to sort');
  await expect(page.locator('.plan-challenge__mark')).toHaveText('catches up later');
  await challengeRow(page);
  expect(await focusName(page)).toBe('F1');
  await shot(page, testInfo, '1440-light-3-card');
  // Key 1 sends it on: stamped, then the next card has the focus.
  await cardReady(page);
  await page.keyboard.press('1');
  await expect(page.locator('.plan-challenge__stamp')).toHaveText('With your notes, not sent yet');
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 2 to sort');
  await expect.poll(() => focusName(page)).toBe('F2');
  await expect(page.locator('#plan-challenge-waiting')).toContainText('Challenge · 2 to sort');
  await page.locator('.plan-challenge__drop').click();
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 1 to sort');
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

test('Stop holds until GC has ended the readers, then the focus goes to the line that says so; a usage limit says when to go on', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await control(page, '/__plan-challenge-hold');
  await page.locator('#plan-challenge-go').click();
  await page.locator('.plan-challenge__start').click();
  await expect(page.locator('#plan-challenge-working')).toHaveText('The skeptic is reading');
  await page.locator('#plan-challenge-stop').click();
  // GC answers Stop before its readers have ended: Stop holds meanwhile, with the focus.
  await expect(page.locator('#plan-challenge-stop')).toHaveText('Stopping…');
  await expect(page.locator('#plan-challenge-stop')).toHaveAttribute('aria-disabled', 'true');
  expect(await focusName(page)).toBe('stop');
  await expect(page.locator('#plan-challenge-working')).toBeHidden();
  await expect.poll(() => focusOn(page, '.plan-challenge__said')).toBe(true);
  await expect(page.locator('.plan-challenge__said p')).toHaveText(['The skeptic stopped when you pressed Stop.']);
  await expect(page.locator('#plan-challenge-voice')).toHaveText('The skeptic stopped when you pressed Stop.');
  await shot(page, testInfo, '1440-light-8-stopped');
  await page.locator('.plan-challenge__said').getByRole('button', { name: 'Put away' }).click();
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
  await blueprintPane(page);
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
      await blueprintPane(page);
      if (theme === 'dark') await page.locator('#theme-toggle').click();
      await control(page, '/__plan-challenge-hold');
      await page.locator('#plan-challenge-go').click();
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await shot(page, testInfo, `390-${theme}-1-ask`);
      await page.locator('.plan-challenge__start').click();
      await expect(page.locator('#plan-challenge-working')).toHaveText('The skeptic is reading');
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await control(page, '/__plan-challenge-release');
      await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 3 to sort');
      await page.locator('.plan-challenge__card').scrollIntoViewIfNeeded();
      await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
      await shot(page, testInfo, `390-${theme}-2-card`);
    });
  }
});

test('readers that end one after the other keep one pile: the open card stays and nothing moves under the pointer, "Sorted so far" while one still reads, a failing reader under it, and all sorted only after the last', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await control(page, '/__plan-challenge-three');
  await planWithBlueprint(page);
  await control(page, '/__plan-challenge-hold');
  await control(page, '/__plan-challenge-fail');
  await page.locator('#plan-challenge-go').click();
  await expect(page.locator('.plan-challenge__what li')).toHaveCount(3);
  await shot(page, testInfo, '1440-light-9-ask-three');
  await page.locator('.plan-challenge__start').click();
  await expect(page.locator('#plan-challenge-working')).toHaveText('The skeptic, someone new and the person it is for are reading');
  // The skeptic ends first: its three findings, the first card up.
  await control(page, '/__plan-challenge-step');
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 3 to sort');
  await expect(page.locator('#plan-challenge-voice')).toHaveText('The skeptic found 3 things to sort.');
  await expect(page.locator('#plan-challenge-working')).toHaveText('Someone new and the person it is for are reading');
  const send = page.locator('.plan-challenge__send');
  await send.hover();
  await settled(page);
  const before = await send.boundingBox();
  // Someone new ends: its finding joins the end of the pile; the open card and Send stay put.
  await control(page, '/__plan-challenge-step');
  await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 4 to sort');
  await expect(page.locator('#plan-challenge-voice')).toHaveText('Someone new found 1 thing to sort.');
  await expect(page.locator('.plan-challenge__card')).toHaveAttribute('data-finding', 'F1');
  await settled(page);
  expect(await send.boundingBox()).toEqual(before);
  await shot(page, testInfo, '1440-light-10-pile');
  await page.locator('.plan-challenge__card').focus();
  await cardReady(page);
  await page.keyboard.press('1');
  for (const next of ['F2', 'F3', 'F4']) {
    await expect.poll(() => focusName(page)).toBe(next);
    await page.keyboard.press('2');
  }
  // Every finding so far sorted, one still reading: no "all sorted", nothing to put away.
  const sofar = page.locator('.plan-challenge__sofar');
  await expect(sofar).toHaveText('Sorted so far. The person it is for is still reading.');
  await expect(page.locator('.plan-challenge__end, #plan-challenge button')).toHaveCount(0);
  await expect.poll(() => focusOn(page, '.plan-challenge__sofar')).toBe(true);
  await shot(page, testInfo, '1440-light-11-sorted-so-far');
  // The last one fails: all sorted, counted from GC's record, and what to do under it.
  await control(page, '/__plan-challenge-step');
  await expect(page.locator('.plan-challenge__end span')).toHaveText('1 with your notes, not sent yet · 3 not a problem');
  await expect(page.locator('.plan-challenge__said--trouble p').first()).toHaveText('The person it is for could not finish. Challenge it again; if it fails again, GC\'s log says why.');
  expect(await page.evaluate(() => {
    const end = document.querySelector('.plan-challenge__end');
    const trouble = document.querySelector('.plan-challenge__said--trouble');
    return end !== null && trouble !== null && (end.compareDocumentPosition(trouble) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  })).toBe(true);
  await expect.poll(() => focusOn(page, '.plan-challenge__end')).toBe(true);
  await shot(page, testInfo, '1440-light-12-end-with-trouble');
});

test('by keyboard, the focus goes to what took Stop\'s place and a voice says once what each reader brought: findings, nothing found, a restart of GC', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  const voice = page.locator('#plan-challenge-voice');
  await control(page, '/__plan-challenge-hold');
  await page.locator('#plan-challenge-go').focus();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect.poll(() => focusName(page)).toBe('stop');
  await control(page, '/__plan-challenge-release');
  // The readers end, Stop goes: the focus goes to the first card, never to the page.
  await expect.poll(() => focusName(page)).toBe('F1');
  await expect(voice).toHaveText('The skeptic found 3 things to sort.');
  await expect(page.locator('.plan-challenge__card')).toHaveAttribute('aria-label', /^3 to sort\. The skeptic, could sink it: When two changes clash/u);
  await cardReady(page);
  for (const next of ['F2', 'F3', 'away']) {
    await page.keyboard.press('2');
    await expect.poll(() => focusName(page)).toBe(next);
  }
  await expect(voice).toHaveText('Challenge: all sorted. 3 not a problem.');
  await page.keyboard.press('Enter');
  await expect.poll(() => focusName(page)).toBe('go');
  // Nothing found.
  await control(page, '/__plan-challenge-nothing');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Enter');
  await expect.poll(() => focusOn(page, '.plan-challenge__said')).toBe(true);
  await expect(voice).toHaveText('The skeptic found nothing that could sink it.');
  await page.locator('.plan-challenge__said').getByRole('button', { name: 'Put away' }).click();
  // A restart of GC ends the readers: said so, with Challenge it again.
  await control(page, '/__plan-challenge-hold');
  await page.locator('#plan-challenge-go').click();
  await page.locator('.plan-challenge__start').click();
  await expect.poll(() => focusName(page)).toBe('stop');
  await expect(page.locator('#plan-challenge-working')).toHaveText('The skeptic is reading');
  await control(page, '/__plan-challenge-restart');
  const restarted = 'The skeptic stopped: GC restarted while they were reading. Challenge it again when you are ready.';
  await expect(page.locator('.plan-challenge__said p')).toHaveText([restarted]);
  await expect(voice).toHaveText(restarted);
  await expect.poll(() => focusOn(page, '.plan-challenge__said')).toBe(true);
  await expect(page.locator('#plan-challenge-go')).toBeVisible();
  await shot(page, testInfo, '1440-light-13-restart');
  await control(page, '/__plan-challenge-release');
});

test('a card sorted in another window says so for a moment, then the next one comes, and a press meant for it never counts for the next', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await findingsIn(page);
  const other = await page.context().newPage();
  await other.setViewportSize({ width: 1440, height: 900 });
  await other.goto(page.url());
  await expect(other.locator('.plan-challenge__card')).toHaveAttribute('data-finding', 'F1');
  await other.locator('.plan-challenge__drop').click();
  // This window: F1 says where it went, its buttons held; a press meant for it does nothing.
  await expect(page.locator('.plan-challenge__stamp')).toHaveText('Not a problemsorted in another window');
  await expect(page.locator('.plan-challenge__card')).toHaveAttribute('data-finding', 'F1');
  await page.locator('.plan-challenge__drop').click({ force: true });
  await page.screenshot({ path: testInfo.outputPath('challenge-captures', '1440-light-14-sorted-elsewhere.png') });
  await expect(page.locator('#plan-challenge-voice')).toHaveText('This one was sorted in another window. The next one comes in a moment.');
  // Pressed the moment the next card is drawn, as a press meant for the one before would be.
  const held = await page.evaluate(() => new Promise<string | null>((resolve) => {
    const press = (): boolean => {
      const card = document.querySelector<HTMLElement>('.plan-challenge__card');
      if (card?.dataset['finding'] !== 'F2') return false;
      const drop = card.querySelector<HTMLButtonElement>('.plan-challenge__drop')!;
      drop.click();
      resolve(drop.getAttribute('aria-disabled'));
      return true;
    };
    if (!press()) new MutationObserver((_, observer) => { if (press()) observer.disconnect(); }).observe(document.body, { childList: true, subtree: true });
  }));
  expect(held).toBe('true');
  const view = await page.request.get(`${MOCK_BASE}/api/plans/${page.url().split('/').at(-1) ?? ''}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  const findings = ((await view.json()) as { helpers: { findings: { id: string; sorted: unknown }[] }[] }).helpers[0]?.findings ?? [];
  expect(findings.map((finding) => [finding.id, finding.sorted !== null])).toEqual([['F1', true], ['F2', false], ['F3', false]]);
  // Once it has been seen, a press counts.
  await page.locator('.plan-challenge__drop').click();
  await expect(page.locator('.plan-challenge__card')).toHaveAttribute('data-finding', 'F3');
  await other.close();
});

test('with the tray full, the card leads to the tray instead of offering Send', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await planWithBlueprint(page);
  await findingsIn(page);
  await addNotes(page, page.url().split('/').at(-1) ?? '', 20);
  await expect(page.locator('.plan-challenge__room')).toHaveText('Your notes hold 20, as many as they can: send them to Margo first.');
  await expect(page.locator('.plan-challenge__card button')).toHaveText(['Go to your notes', 'Not a problem']);
  await shot(page, testInfo, '1440-light-15-tray-full');
  await page.locator('.plan-challenge__card').getByRole('button', { name: 'Go to your notes' }).click();
  await expect.poll(() => page.evaluate(() => document.querySelector('#plan-sections .plan-notes')?.contains(document.activeElement) ?? false)).toBe(true);
});

/** Whether the card's head sits below the bar on top of the page. */
/** Whether the element marked `data-mine` is under the point. */
const mineAt = (page: Page, point: { readonly x: number; readonly y: number }): Promise<boolean> =>
  page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-mine]') !== null, point);

test('the reading card holds the pile\'s place from Start, the first finding takes it, the button the pointer rests on stays under it, and a press on the new card counts for nothing a moment (the second look\'s r2a and r2b)', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await control(page, '/__plan-challenge-three');
  await planWithBlueprint(page);
  await control(page, '/__plan-challenge-many');
  await control(page, '/__plan-challenge-hold');
  await page.locator('#plan-challenge-go').click();
  await page.locator('.plan-challenge__start').click();
  // The ask turned into the reading card: who reads, what each looks for, where each is, Stop on it.
  const reading = page.locator('#plan-challenge .plan-challenge__pile > .plan-challenge__reading');
  await expect(reading.locator('.plan-challenge__state')).toHaveText(['Reading', 'Reading', 'Reading']);
  await expect(reading.locator('li').first()).toContainText('The skeptic looks for what could go wrong in version 1.');
  await expect(page.locator('#plan-challenge-head .plan-challenge__stop')).toHaveCount(0);
  await expect.poll(() => focusOn(page, '.plan-challenge__reading .plan-challenge__stop')).toBe(true);
  await settled(page);
  const pile = page.locator('#plan-challenge .plan-challenge__pile');
  const before = (await pile.boundingBox())!;
  await shot(page, testInfo, '1440-light-15-reading-card');
  // The pointer rests on a button of the Blueprint (r2a).
  const target = page.locator('#plan-sections button', { hasText: 'Add a note' }).first();
  await target.evaluate((node) => { node.dataset['mine'] = 'yes'; });
  await target.hover();
  const box = (await target.boundingBox())!;
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  expect(await mineAt(page, point)).toBe(true);
  // A press on the new card at once (r2b: a click meant for what was there)
  // counts for nothing. The press is made by an observer the instant the card
  // enters the page, so a slow CI runner cannot let the 600 ms hold run out
  // between the assertion and the click.
  await page.evaluate(() => {
    const w = window as unknown as { __firstPress?: { aria: string | null; finding: string | null } };
    const root = document.querySelector('#plan-challenge');
    if (root === null) throw new Error('no challenge root');
    const observer = new MutationObserver(() => {
      const card = root.querySelector<HTMLElement>('.plan-challenge__pile .plan-challenge__card[data-finding="F1"]:not([data-gone])');
      const send = card?.querySelector<HTMLButtonElement>('.plan-challenge__send');
      if (card == null || send == null) return;
      w.__firstPress = { aria: send.getAttribute('aria-disabled'), finding: card.dataset['finding'] ?? null };
      observer.disconnect();
      send.click();
    });
    observer.observe(root, { childList: true, subtree: true });
  });
  await control(page, '/__plan-challenge-step');
  await expect(pile.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 4 to sort');
  // The first finding took the reading card's place, about as high, and the button is still under the pointer.
  expect(await mineAt(page, point)).toBe(true);
  const after = (await pile.boundingBox())!;
  expect([Math.round(after.x - before.x), Math.abs(after.height - before.height) < 60]).toEqual([0, true]);
  // A press on the new card at once (r2b: a click meant for what was there) counts for nothing.
  expect(await page.evaluate(() => (window as unknown as { __firstPress?: unknown }).__firstPress ?? null)).toEqual({ aria: 'true', finding: 'F1' });
  await expect(page.locator('#plan-notes-waiting')).toBeHidden();
  await expect(pile.locator('.plan-challenge__card')).toHaveAttribute('data-finding', 'F1');
  // Once it has been seen, a press counts.
  await cardReady(page);
  await page.locator('.plan-challenge__send').click();
  await expect(pile.locator('.plan-challenge__card')).toHaveAttribute('data-finding', 'F2');
  await settled(page);
  await shot(page, testInfo, '1440-light-16-first-card');
  await control(page, '/__plan-challenge-release');
});

test.describe('on a touch phone, with a finger on the Blueprint', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('the first finding leaves the words under the finger where they were (the second look\'s r2d)', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await control(page, '/__plan-challenge-three');
    await planWithBlueprint(page);
    await blueprintPane(page);
    await chapter(page, 'idea');
    await control(page, '/__plan-challenge-many');
    await control(page, '/__plan-challenge-hold');
    await page.locator('#plan-challenge-go').click();
    await page.locator('.plan-challenge__start').click();
    await expect(page.locator('.plan-challenge__reading .plan-challenge__state')).toHaveText(['Reading', 'Reading', 'Reading']);
    // A finger rests on the words of a section in the middle of the screen.
    const words = page.locator('#plan-sections .plan-doc__md p').first();
    await words.evaluate((node) => { (node as HTMLElement).dataset['mine'] = 'yes'; node.scrollIntoView({ block: 'center' }); });
    const box = (await words.boundingBox())!;
    const point = { x: box.x + 12, y: box.y + box.height / 2 };
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    expect(await mineAt(page, point)).toBe(true);
    await control(page, '/__plan-challenge-step');
    await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 4 to sort');
    await settled(page);
    expect(await mineAt(page, point)).toBe(true);
    await shot(page, testInfo, '390-light-5-finger');
    await control(page, '/__plan-challenge-release');
  });
});

function headClear(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const bar = document.querySelector('#command-bar')?.getBoundingClientRect();
    const head = document.querySelector('.plan-challenge__card .plan-deck__head')?.getBoundingClientRect();
    return bar !== undefined && head !== undefined && head.top >= bar.bottom;
  });
}

test.describe('on a small phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('the first row\'s Challenge button brings the card up with its head clear of the bar on top, and a long finding reads as a paragraph', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 320, height: 568 });
    await control(page, '/__plan-challenge-three');
    await planWithBlueprint(page);
    await blueprintPane(page);
    await control(page, '/__plan-challenge-many');
    await page.locator('#plan-challenge-go').click();
    await page.locator('.plan-challenge__start').click();
    await expect(page.locator('.plan-challenge__card .lbl')).toHaveText('Challenge · 10 to sort');
    await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); });
    await challengeRow(page);
    expect(await headClear(page)).toBe(true);
    await expect.poll(() => phoneCheck(page)).toEqual({ short: [], sideways: false });
    await shot(page, testInfo, '320-light-1-card');
    // The fourth is as long as a finding may be: set as a paragraph, and
    // The first row's Challenge button brings it up with its head clear of the bar.
    await page.setViewportSize({ width: 390, height: 844 });
    await cardReady(page);
    for (let index = 0; index < 3; index += 1) {
      const id = await page.locator('.plan-challenge__card').getAttribute('data-finding');
      await page.locator('.plan-challenge__drop').click();
      await expect(page.locator('.plan-challenge__card')).not.toHaveAttribute('data-finding', id ?? '');
    }
    await expect(page.locator('.plan-challenge__says--long')).toHaveCount(1);
    await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); });
    await challengeRow(page);
    await settled(page);
    expect(await headClear(page)).toBe(true);
    await shot(page, testInfo, '390-light-4-long-card');
  });
});
