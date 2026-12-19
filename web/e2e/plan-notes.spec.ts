import { writeFileSync } from 'node:fs';
import { expect, test, type Page, type TestInfo } from '@playwright/test';

/**
 * The owner's notes on the Blueprint (#693 phase 4) against the mock's plan
 * routes and scripted planner (web/mock/plans.ts): a note on a whole part
 * by keyboard, one on words selected with the mouse (the bar above them,
 * beside them in their column, over no control), Waiting on you's "2 notes
 * to send" leading to the tray, the tray sent to
 * Margo as one message, her turn closing each note honestly (done only
 * where she changed the part, replied otherwise), a reopen, and the tray
 * through a reload; a note being written kept as a draft and moved to her
 * new version; the focus after each write; why words take no note; a
 * note over the limit. On a touch phone: words selected in a requirement
 * offer Add a note from a bar at the bottom of the screen, clear of the
 * system's own selection menu, or at the top when the words or a control
 * are under it; nothing scrolls sideways, every note control is 44px tall,
 * and the note waits where Waiting on you stands.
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
  // these tests begin in The idea. A phone stays on Margo until asked.
  if (await page.locator('#plan-tab-idea').isVisible()) await chapter(page, 'idea');
}

/** Where the bar for selected words is once it has moved in, against the
 * words selected, the column of their part, and every control on the page
 * but its own. Beside the words is over their width or within 48px of them. */
async function barPlace(page: Page): Promise<{ readonly covers: readonly string[]; readonly beside: boolean; readonly inColumn: boolean; readonly overWords: boolean; readonly above: boolean }> {
  const bar = page.locator('.plan-note-bar');
  await bar.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  return bar.evaluate((element) => {
    const own = element.getBoundingClientRect();
    const range = document.getSelection()!.getRangeAt(0);
    const words = range.getBoundingClientRect();
    const start = range.startContainer;
    const column = (start instanceof Element ? start : start.parentElement)!.closest('[data-note-part]')!.getBoundingClientRect();
    const covers = [...document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, summary, [role="button"], [tabindex]:not([tabindex="-1"])')]
      .filter((control) => !element.contains(control))
      .map((control) => [control.className || control.tagName, control.getBoundingClientRect()] as const)
      .filter(([, box]) => box.width > 0 && box.height > 0 && box.left < own.right && box.right > own.left && box.top < own.bottom && box.bottom > own.top)
      .map(([name]) => name);
    return {
      covers,
      beside: own.left < words.right + 48 && own.right > words.left - 48,
      inColumn: own.left >= column.left && own.right <= column.right,
      overWords: own.top < words.bottom && own.bottom > words.top,
      above: own.bottom <= words.top,
    };
  });
}

/** Where the bar is on a touch screen once it has moved in: against an
 * edge (the bottom, or the top half), placed from the top of the part's
 * column (`placedTop`, the bar's own `--top` place) and above the words,
 * whether over the selected words, and the controls it covers. */
async function touchBarPlace(page: Page): Promise<{ readonly edge: boolean; readonly top: boolean; readonly placedTop: boolean; readonly aboveWords: boolean; readonly onScreen: boolean; readonly overWords: boolean; readonly covers: readonly string[] }> {
  const bar = page.locator('.plan-note-bar');
  await bar.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
  return bar.evaluate((element) => {
    const own = element.getBoundingClientRect();
    const words = document.getSelection()!.getRangeAt(0).getBoundingClientRect();
    const covers = [...document.querySelectorAll<HTMLElement>('button, a[href], input, select, textarea, summary, [role="button"], [tabindex]:not([tabindex="-1"])')]
      .filter((control) => !element.contains(control))
      .map((control) => [control.className || control.tagName, control.getBoundingClientRect()] as const)
      .filter(([, box]) => box.width > 0 && box.height > 0 && box.left < own.right && box.right > own.left && box.top < own.bottom && box.bottom > own.top)
      .map(([name]) => name);
    const top = own.bottom < window.innerHeight / 2;
    return {
      edge: top || Math.round(own.bottom) >= window.innerHeight - 12,
      top,
      placedTop: element.classList.contains('plan-note-bar--top'),
      aboveWords: own.bottom <= words.top,
      onScreen: own.top >= 0 && own.bottom <= window.innerHeight,
      overWords: own.top < words.bottom && own.bottom > words.top,
      covers,
    };
  });
}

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

/** Where `words` show in the first text of `selector`'s element: the middle of their box. */
async function middleOf(page: Page, selector: string, words: string): Promise<{ readonly x: number; readonly y: number }> {
  return page.locator(selector).evaluate((element, wanted) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const at = (node as Text).data.indexOf(wanted);
      if (at === -1) continue;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + wanted.length);
      const box = range.getBoundingClientRect();
      return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    }
    throw new Error(`no "${wanted}" in ${element.className}`);
  }, words);
}

/** A shot of the page for the record, in the test's own output folder. */
async function shot(page: Page, testInfo: TestInfo, name: string): Promise<void> {
  await page.screenshot({ path: testInfo.outputPath('notes-captures', `${name}.png`) });
}

/** The focus's `data-focus`, or its id. */
const focusName = (page: Page): Promise<string | null> => page.evaluate(() => {
  const active = document.activeElement as HTMLElement | null;
  return active?.dataset['focus'] ?? (active?.id || active?.tagName) ?? null;
});

const posted = (page: Page, path: RegExp): Promise<unknown> =>
  page.waitForRequest((request) => request.method() === 'POST' && path.test(new URL(request.url()).pathname)).then((request) => request.postDataJSON());

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('notes by keyboard and by selected words go to the tray with no turn, go to Margo as one message, come back closed as she closed them, and stay through a reload', async ({ page }) => {
  await planWithBlueprint(page);
  const sections = page.locator('#plan-sections');
  const tray = sections.locator('.plan-notes');
  await expect(tray.locator('.plan-notes__status')).toHaveText('Select words in the Blueprint, or press Add a note on a part, to tell Margo what to change.');

  // By keyboard: a part's own Add a note, then Ctrl+Enter.
  await sections.locator('[data-block="who"] .plan-note-add').focus();
  await page.keyboard.press('Enter');
  const form = sections.locator('.plan-note-form');
  await expect(form.locator('.plan-note-form__on')).toHaveText('On Who it is for, the whole part');
  await expect(form.locator('textarea')).toBeFocused();
  await page.keyboard.type('Three of us: my sister lives with us.');
  const whole = posted(page, /\/notes$/u);
  await page.keyboard.press('Control+Enter');
  expect(await whole).toEqual({ text: 'Three of us: my sister lives with us.', on: { part: 'section', key: 'who', quote: null, occurrence: null, revision: 1 } });
  await expect(form).toHaveCount(0);
  await expect(sections.locator('[data-block="who"] .plan-note-add')).toBeFocused();

  // With the mouse: a word double-clicked offers a note on it in a bar above
  // it, the words after it in sight, where nothing is in the way: "shared"
  // begins What this is's second paragraph, with only words above it. (On a
  // title's first line the half-width parts of The idea leave no spot as
  // wide as the bar clear of the title's Add a note, so it goes below.)
  await sections.locator('[data-block="what"]').scrollIntoViewIfNeeded();
  const shared = await middleOf(page, '[data-block="what"] .plan-bp__md p:last-child', 'shared');
  await page.mouse.dblclick(shared.x, shared.y);
  const bar = page.locator('.plan-note-bar');
  await expect(bar).toBeVisible();
  await expect(bar.locator('.plan-note-bar__add')).toHaveText('Add a note on these words');
  await expect.poll(() => barPlace(page)).toEqual({ covers: [], beside: true, inColumn: true, overWords: false, above: true });
  // Above "double", at the end of its line, are one line and its title's
  // row with Add a note: wherever it goes, beside the words and in their
  // column, never over them or a control.
  await sections.locator('[data-block="what"]').scrollIntoViewIfNeeded();
  const word = await middleOf(page, '[data-block="what"] .plan-bp__md', 'double');
  await page.mouse.dblclick(word.x, word.y);
  await expect.poll(async () => { const { above: _, ...rest } = await barPlace(page); return rest; }).toEqual({ covers: [], beside: true, inColumn: true, overWords: false });
  await bar.locator('.plan-note-bar__add').click();
  await expect(form.locator('.plan-note-form__on')).toHaveText('On What this is: double');
  await form.locator('textarea').fill('Doubles are fine for milk.');
  const words = posted(page, /\/notes$/u);
  await form.locator('.plan-note-form__add').click();
  expect(await words).toEqual({ text: 'Doubles are fine for milk.', on: { part: 'section', key: 'what', quote: 'double', occurrence: 1, revision: 1 } });
  await expect(sections.locator('mark[data-note="N2"]')).toHaveText('double');
  await expect(tray.locator('.plan-notes__count')).toHaveText('2 notes to send');
  // Waiting on you says so, in the list its chip opens, and leads to the first of them.
  const waiting = page.locator('#plan-notes-waiting');
  await expect(waiting).toHaveText('2 notes to sendIn Your notes, under each chapter');
  await page.locator('#plan-waiting-count').click();
  await waiting.click();
  await expect(tray.locator('[data-note="N1"]')).toBeFocused();
  // Adding notes starts no turn.
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(page.locator('#plan-log .plan-msg:not(#plan-live)')).toHaveCount(2);

  // A blue word leads to its note in the tray.
  await sections.locator('mark[data-note="N2"]').click();
  await expect(tray.locator('[data-note="N2"]')).toBeFocused();

  // Send: one message carrying both, and her turn.
  const sent = posted(page, /\/notes\/send$/u);
  await tray.locator('.plan-notes__sendbtn').click();
  expect(await sent).toEqual({});
  await expect(page.locator('#plan-log .plan-msg--owner').last()).toHaveText('With your 2 notes on version 1 of the BlueprintHere are 2 notes on the Blueprint.');
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(waiting).toBeHidden();
  // She changed What this is, so that note is done; the other she only answered.
  await expect(tray.locator('[data-note="N2"] .pp-chip')).toHaveText('Done');
  await expect(tray.locator('[data-note="N2"] .plan-note__closing')).toHaveText('Changed in version 2: I put your note into What this is.');
  await expect(tray.locator('[data-note="N1"] .pp-chip')).toHaveText('Replied');
  await expect(tray.locator('[data-note="N1"] .plan-note__closing')).toHaveText('Margo replied and changed nothing: I read it and kept this as it is for now: my reply says why.');
  await expect(sections.locator('mark[data-note]')).toHaveCount(0);

  // Reopened: back in the tray, her line kept, and so through a reload.
  await tray.locator('[data-note="N1"] button', { hasText: 'Reopen' }).click();
  await expect(tray.locator('[data-note="N1"] .pp-chip')).toHaveText('To send');
  await expect(tray.locator('[data-note="N1"] .plan-note__earlier')).toHaveText('Reopened. Margo said before: I read it and kept this as it is for now: my reply says why.');
  await page.reload();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
  await expect(tray.locator('.plan-note .pp-chip')).toHaveText(['To send', 'Done']);
  await expect(tray.locator('.plan-notes__count')).toHaveText('1 note to send');
  await expect(waiting).toHaveText('1 note to sendIn Your notes, under each chapter');
});

test('a note being written waits as a draft for another, follows Margo\'s new version, and every write in the tray leaves the focus on the note or the tray\'s title', async ({ page }, testInfo) => {
  await planWithBlueprint(page);
  const sections = page.locator('#plan-sections');
  const tray = sections.locator('.plan-notes');
  // Begun on Who it is for, then words in What done looks like: the first
  // waits, and its Add a note says so.
  await sections.locator('[data-block="who"] .plan-note-add').click();
  await page.keyboard.type('Our lodger too.');
  await sections.locator('[data-block="done"]').scrollIntoViewIfNeeded();
  const month = await middleOf(page, '[data-block="done"] .plan-bp__md', 'month');
  await page.mouse.dblclick(month.x, month.y);
  await page.locator('.plan-note-bar__add').click();
  await expect(sections.locator('.plan-note-form')).toHaveCount(1);
  await expect(sections.locator('[data-block="who"] .plan-note-add')).toHaveText('Finish your note');
  await shot(page, testInfo, 'draft-finish-your-note');
  await sections.locator('.plan-note-form__cancel').click();
  await sections.locator('[data-block="who"] .plan-note-add').click();
  await expect(sections.locator('[data-block="who"] .plan-note-form textarea')).toHaveValue('Our lodger too.');
  await expect(sections.locator('[data-block="who"] .plan-note-form textarea')).toBeFocused();

  // She writes version 2 while the note is being written: it goes on that.
  await page.locator('#plan-input').fill('One more: a pantry in the garage.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
  const form = sections.locator('[data-block="who"] .plan-note-form');
  await expect(form.locator('[role="status"]')).toBeVisible();
  await expect(form.locator('[role="status"]')).toHaveText('Margo wrote version 2 while you were writing. Your note now goes on that version.');
  await expect(form.locator('textarea')).toHaveValue('Our lodger too.');
  await form.scrollIntoViewIfNeeded();
  await shot(page, testInfo, 'moved-to-version-2');
  const moved = posted(page, /\/notes$/u);
  await form.locator('.plan-note-form__add').click();
  expect(await moved).toEqual({ text: 'Our lodger too.', on: { part: 'section', key: 'who', quote: null, occurrence: null, revision: 2 } });

  // The build plan's form, under its title in the waves, names its heist,
  // and the focus starts on Which one?.
  const waves = page.locator('#plan-build');
  await chapter(page, 'build');
  await waves.locator('[data-focus="addnote:build"]').focus();
  await page.keyboard.press('Enter');
  const pick = waves.locator('.plan-note-form select');
  await expect(pick).toBeFocused();
  await expect(pick).toHaveValue('');
  // One form at a time on the page: a section's leaves this one as a draft.
  await waves.locator('.plan-note-form textarea').fill('The order looks right.');
  await chapter(page, 'idea');
  await sections.locator('[data-block="what"] .plan-note-add').click();
  await expect(waves.locator('.plan-note-form')).toHaveCount(0);
  await expect(waves.locator('[data-focus="addnote:build"]')).toHaveText('Finish your note');
  await sections.locator('.plan-note-form__cancel').click();
  await chapter(page, 'build');
  await waves.locator('[data-focus="addnote:build"]').click();
  await expect(waves.locator('.plan-note-form textarea')).toHaveValue('The order looks right.');
  await expect(sections.locator('.plan-note-form')).toHaveCount(0);
  await waves.locator('.plan-note-form__cancel').click();
  await expect(waves.locator('[data-focus="addnote:build"]')).toBeFocused();

  // Three notes, then each write by keyboard.
  await chapter(page, 'idea');
  for (const key of ['what', 'scope']) {
    await sections.locator(`[data-block="${key}"] .plan-note-add`).click();
    await page.keyboard.type(`About ${key}.`);
    await page.keyboard.press('Control+Enter');
    await expect(sections.locator('.plan-note-form')).toHaveCount(0);
  }
  await expect(tray.locator('.plan-note')).toHaveCount(3);
  // Save: the note.
  await tray.locator('[data-note="N2"] button', { hasText: 'Change' }).click();
  await tray.locator('[data-note="N2"] textarea').fill('About what, again.');
  await tray.locator('[data-note="N2"] button', { hasText: 'Save' }).focus();
  await page.keyboard.press('Enter');
  await expect(tray.locator('[data-note="N2"] .plan-note__text')).toHaveText('About what, again.');
  await expect.poll(() => focusName(page)).toBe('note:N2');
  // Take back: the note after it.
  await tray.locator('[data-note="N2"] button', { hasText: 'Take back' }).focus();
  await page.keyboard.press('Enter');
  await expect(tray.locator('[data-note="N2"]')).toHaveCount(0);
  await expect.poll(() => focusName(page)).toBe('note:N3');
  // Send: the tray's title.
  await tray.locator('.plan-notes__sendbtn').focus();
  await page.keyboard.press('Enter');
  await expect.poll(() => focusName(page)).toBe('plan-notes-title');
  await expect(tray.locator('[data-note="N3"] .pp-chip')).toHaveText('Replied');
  // Reopen: the note.
  await tray.locator('[data-note="N3"] button', { hasText: 'Reopen' }).focus();
  await page.keyboard.press('Enter');
  await expect(tray.locator('[data-note="N3"] .pp-chip')).toHaveText('To send');
  await expect.poll(() => focusName(page)).toBe('note:N3');
  await shot(page, testInfo, 'tray-after-reopen');
});

test('the bar says why where words take no note, and a note over the limit is shown as over, never cut', async ({ page }, testInfo) => {
  await planWithBlueprint(page);
  const sections = page.locator('#plan-sections');
  const bar = page.locator('.plan-note-bar');
  // Words in What Margo assumed: through its Add a note.
  await chapter(page, 'decisions');
  await sections.locator('[data-block="assumed"]').scrollIntoViewIfNeeded();
  await sections.locator('[data-block="assumed"] ul').evaluate((list) => {
    const walker = document.createTreeWalker(list, NodeFilter.SHOW_TEXT);
    let text = walker.nextNode() as Text;
    while (text.data.trim().length < 6) text = walker.nextNode() as Text;
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, 6);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
  });
  await expect(bar.locator('.plan-note-bar__reason')).toHaveText('Words here take a note through Add a note by What Margo assumed: choose the assumption there.');
  await expect(bar.locator('.plan-note-bar__add')).toBeHidden();
  await shot(page, testInfo, 'bar-says-why');
  // A paste over the limit.
  await chapter(page, 'idea');
  await sections.locator('[data-block="what"] .plan-note-add').click();
  const input = sections.locator('.plan-note-form textarea');
  await input.fill('x'.repeat(1116));
  await expect(input).toHaveValue('x'.repeat(1116));
  await expect(sections.locator('.plan-note-form__over')).toHaveText('Your note is 1,116 characters; a note holds 1,000. Shorten it to add it.');
  await shot(page, testInfo, 'note-over-the-limit');
});

test('What is there today opens with her plain sentences; the crew\'s points wait folded under "For the crew: the technical detail", and once opened take notes like any words (owner 2026-12-19)', async ({ page }, testInfo) => {
  await control(page, '/__plan-today?shape=plain');
  await planWithBlueprint(page);
  await chapter(page, 'built');
  const today = page.locator('#plan-sections [data-block="today"]');
  const crew = today.locator('details.plan-bp__crew');
  await expect(today.locator('.plan-bp__md > p').first()).toHaveText('Pantry Pal already has a shopping list, but it lives on one phone only. Nothing yet shares it with a second phone, so two people cannot see the same list.');
  await expect(today.locator('.plan-bp__md > p').first()).toBeVisible();
  await expect(crew.locator('summary')).toHaveText('For the crew: the technical detail');
  await expect(crew).not.toHaveAttribute('open');
  await expect(crew.getByText('localStorage')).toBeHidden();
  await shot(page, testInfo, 'today-folded');
  // Opened by keyboard, the crew's points show; words in them take a note.
  await crew.locator('summary').focus();
  await page.keyboard.press('Enter');
  await expect(crew).toHaveAttribute('open', '');
  await expect(crew.locator('li').first()).toBeVisible();
  const word = await middleOf(page, '[data-block="today"] .plan-bp__crew li:nth-child(2)', 'server');
  await page.mouse.dblclick(word.x, word.y);
  const bar = page.locator('.plan-note-bar');
  await expect(bar.locator('.plan-note-bar__add')).toBeVisible();
  await bar.locator('.plan-note-bar__add').click();
  const form = today.locator('.plan-note-form');
  await expect(form.locator('.plan-note-form__on')).toHaveText('On What is there today: server');
  await form.locator('textarea').fill('We have a server already.');
  const added = posted(page, /\/notes$/u);
  await form.locator('.plan-note-form__add').click();
  expect(await added).toEqual({ text: 'We have a server already.', on: { part: 'section', key: 'today', quote: 'server', occurrence: 1, revision: 1 } });
  await expect(crew.locator('mark[data-note="N1"]')).toHaveText('server');
  await shot(page, testInfo, 'today-open-with-note');
  // Closed again, the tray's way to the note's words opens it.
  await crew.locator('summary').click();
  await expect(crew).not.toHaveAttribute('open');
  await page.locator('.plan-notes [data-note="N1"] .plan-note__words').click();
  await expect(crew).toHaveAttribute('open', '');
  await expect(crew.locator('mark[data-note="N1"]')).toBeFocused();
});

test('a Blueprint whose What is there today has no plain opening shows it whole, as before (owner 2026-12-19)', async ({ page }) => {
  await control(page, '/__plan-today?shape=old');
  await planWithBlueprint(page);
  await chapter(page, 'built');
  const today = page.locator('#plan-sections [data-block="today"]');
  await expect(today.locator('details')).toHaveCount(0);
  await expect(today.getByText('there is no server, no sign-in and no service worker')).toBeVisible();
});

test.describe('on a touch phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('words selected in a requirement offer Add a note at an edge of the screen, over neither the words nor a control; nothing scrolls sideways and every note control is 44px tall', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await planWithBlueprint(page);
    await blueprintPane(page);
    await chapter(page, 'requirements');
    const sections = page.locator('#plan-sections');
    // The system's own menu shows by the words; the page selects them as a long press would.
    await sections.locator('.plan-bp__req[data-id="R3"] .plan-bp__rtext').evaluate((element) => {
      const text = element.firstChild as Text;
      const at = text.data.indexOf('one scan');
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + 'one scan'.length);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    });
    const bar = page.locator('.plan-note-bar');
    await expect(bar).toBeVisible();
    // Once it has moved in: on the screen, over neither the words nor a
    // control. (In the chapters the phone's Back and Next hold the bottom
    // edge and the header, switch and road the top half, so the first spot
    // clear of all of them is under the road, away from the words.)
    await expect.poll(() => touchBarPlace(page)).toMatchObject({ onScreen: true, overWords: false, covers: [] });
    await bar.locator('.plan-note-bar__add').tap();
    const form = sections.locator('.plan-bp__req[data-id="R3"] .plan-note-form');
    await expect(form.locator('.plan-note-form__on')).toHaveText('On Requirement R3: one scan');
    // The whole width of the requirement's row, never the narrow column its id stands in.
    const row = await sections.locator('.plan-bp__req[data-id="R3"]').boundingBox();
    expect((await form.boundingBox())!.width).toBeGreaterThan(row!.width * 0.95);
    await form.locator('textarea').fill('Scanning first, typing only as a fallback.');
    await form.locator('.plan-note-form__add').tap();
    await expect(sections.locator('mark[data-note="N1"]')).toHaveText('one scan');
    await chapter(page, 'decisions');
    await sections.locator('[data-block="parked"] .plan-note-add').tap();
    await expect(sections.locator('[data-block="parked"] .plan-note-form select')).toBeVisible();
    // Measured once the form has moved in: mid-move, a box can read 43.99997px.
    await sections.locator('.plan-note-form').evaluate((form) => Promise.all(form.getAnimations({ subtree: true }).map((animation) => animation.finished)));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
    // Every chapter's note controls, each measured on its own chapter (a
    // control on a chapter not shown has no box), once the card has stopped.
    const selectors = ['.plan-note-add', '.plan-note-form__pick', '.plan-note-form__add', '.plan-note-form__cancel', '.plan-notes__sendbtn', '.plan-note__btn', '.plan-note__words'];
    const measured = new Map<string, number[]>(selectors.map((selector) => [selector, []]));
    for (const key of ['idea', 'flow', 'requirements', 'built', 'decisions', 'build'] as const) {
      await chapter(page, key);
      await page.evaluate(() => Promise.all(document.getAnimations()
        .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
        .map((animation) => animation.finished.catch(() => undefined))));
      for (const selector of selectors) {
        const shown = await sections.locator(selector).evaluateAll((nodes) => nodes.filter((node) => node.getClientRects().length > 0).map((node) => node.getBoundingClientRect().height));
        measured.get(selector)!.push(...shown);
      }
    }
    for (const [selector, heights] of measured) {
      expect(heights.length, selector).toBeGreaterThan(0);
      expect(heights.filter((height) => height < 44), selector).toEqual([]);
    }
    // Where Waiting on you stands on a phone (its line's chip opens the
    // list), the note waits too, and leads to the tray.
    const waiting = page.locator('#plan-notes-waiting');
    await expect(waiting).toHaveText('1 note to sendIn Your notes, under each chapter');
    await page.locator('#plan-waiting-count').tap();
    expect((await waiting.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await waiting.tap();
    await expect(sections.locator('.plan-notes [data-note="N1"]')).toBeFocused();
  });

  test('the bar goes to the top of the part\'s column when the words, or a note\'s buttons, are under the bottom of the screen', async ({ page }, testInfo) => {
    // A small phone: a chapter keeps half the screen and the page scrolls
    // (review 2026-12-19), so on a 844px phone Requirements ends above the
    // bottom of the screen with room under it; at 667px its last words
    // reach the bottom.
    await page.setViewportSize({ width: 390, height: 667 });
    await planWithBlueprint(page);
    await blueprintPane(page);
    await chapter(page, 'requirements');
    const sections = page.locator('#plan-sections');
    const select = (selector: string, words: string, block: 'center' | 'end'): Promise<void> => sections.locator(selector).evaluate((element, [wanted, where]) => {
      element.scrollIntoView({ block: where as ScrollLogicalPosition });
      const text = element.firstChild as Text;
      const at = text.data.indexOf(wanted!);
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + wanted!.length);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    }, [words, block]);
    await select('.plan-bp__req[data-id="R3"] .plan-bp__rtext', 'one scan', 'center');
    await expect.poll(() => touchBarPlace(page)).toMatchObject({ onScreen: true, overWords: false, covers: [] });
    // At the bottom of the chapter, over Back and Next: the bottom of the
    // screen is taken, so the bar is placed from the top of the part's
    // column, above the words.
    await select('.plan-bp__req[data-id="R3"] .plan-bp__rtext', 'typed letters', 'end');
    await expect.poll(() => touchBarPlace(page)).toMatchObject({ placedTop: true, aboveWords: true, onScreen: true, overWords: false, covers: [] });
    await shot(page, testInfo, 'touch-bar-at-the-top');
  });

  test('the bar never covers the selected words, on a phone, with the keyboard open or on a small phone, on the first, middle or last line: with no room it does not show', async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await planWithBlueprint(page);
    await blueprintPane(page);
    const parts = [
      ['R3', '.plan-bp__req[data-id="R3"] .plan-bp__rtext', 'one scan', 'requirements'],
      ['who', '[data-block="who"] .plan-bp__md p', 'kitchen', 'idea'],
      ['what', '[data-block="what"] .plan-bp__md p:last-child', 'double', 'idea'],
    ] as const;
    const seen: string[] = [];
    // 390x450 is the phone with its keyboard open, as a browser that resizes shows it.
    for (const [width, height] of [[390, 844], [390, 450], [320, 568]] as const) {
      await page.setViewportSize({ width, height });
      for (const [name, selector, words, key] of parts) {
        await chapter(page, key);
        for (const line of ['first', 'middle', 'last'] as const) {
          await page.evaluate(() => document.getSelection()!.removeAllRanges());
          await page.locator('#plan-sections').locator(selector).first().evaluate((element, [wanted, where]) => {
            const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
            let node = walker.nextNode() as Text | null;
            while (node !== null && !node.data.includes(wanted!)) node = walker.nextNode() as Text | null;
            const at = node!.data.indexOf(wanted!);
            const range = document.createRange();
            range.setStart(node!, at);
            range.setEnd(node!, at + wanted!.length);
            let scroller = element.parentElement;
            while (scroller !== null && !(scroller.scrollHeight > scroller.clientHeight && /(auto|scroll)/u.test(getComputedStyle(scroller).overflowY))) scroller = scroller.parentElement;
            const header = document.querySelector('#command-bar')!.getBoundingClientRect().bottom;
            const box = range.getBoundingClientRect();
            const goal = where === 'first' ? header + 4 : where === 'middle' ? (innerHeight - box.height) / 2 : innerHeight - box.height - 4;
            (scroller ?? document.scrollingElement!).scrollBy(0, box.top - goal);
            document.getSelection()!.addRange(range);
          }, [words, line]);
          // Two frames for the bar to read the selection, then its move in.
          await page.evaluate(() => new Promise((resolve) => { requestAnimationFrame(() => requestAnimationFrame(resolve)); }));
          const place = await page.evaluate(async () => {
            const bar = document.querySelector<HTMLElement>('.plan-note-bar');
            if (bar === null || bar.hidden) return { shown: false, overWords: false, onScreen: true };
            await Promise.all(bar.getAnimations().map((animation) => animation.finished));
            const own = bar.getBoundingClientRect();
            const words = document.getSelection()!.getRangeAt(0).getBoundingClientRect();
            return {
              shown: true,
              overWords: own.top < words.bottom && own.bottom > words.top,
              onScreen: own.top >= 0 && own.bottom <= innerHeight,
            };
          });
          seen.push(`${width}x${height} ${name} ${line}: ${place.shown ? 'bar' : 'no bar'}`);
          expect([`${width}x${height} ${name} ${line}`, place.overWords, place.onScreen]).toEqual([`${width}x${height} ${name} ${line}`, false, true]);
          if (line === 'last') await shot(page, testInfo, `touch-${width}x${height}-${name}-last`);
        }
      }
    }
    writeFileSync(testInfo.outputPath('notes-captures', 'where-the-bar-was.txt'), `${seen.join('\n')}\n`);
  });
});
