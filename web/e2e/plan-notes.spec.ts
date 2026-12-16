import { expect, test, type Page } from '@playwright/test';

/**
 * The owner's notes on the Blueprint (#693 phase 4) against the mock's plan
 * routes and scripted planner (web/mock/plans.ts): a note on a whole part
 * by keyboard, one on words selected with the mouse (the bar above them,
 * beside them in their column, over no control), Waiting on you's "2 notes
 * to send" leading to the tray, the tray sent to
 * Margo as one message, her turn closing each note honestly (done only
 * where she changed the part, replied otherwise), a reopen, and the tray
 * through a reload. On a touch phone: words selected in a requirement offer
 * Add a note from a bar at the bottom of the screen, clear of the system's
 * own selection menu, nothing scrolls sideways, every note control is
 * 44px tall, and the note waits where Waiting on you stands.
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
  // it, the words after it in sight, where nothing is in the way: Who it
  // is for's Add a note is at the far end of its title's row.
  await sections.locator('[data-block="who"]').scrollIntoViewIfNeeded();
  const kitchen = await middleOf(page, '[data-block="who"] .plan-bp__md', 'kitchen');
  await page.mouse.dblclick(kitchen.x, kitchen.y);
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
  // Waiting on you says so, and leads to the first of them.
  const waiting = page.locator('#plan-notes-waiting');
  await expect(waiting).toHaveText('2 notes to sendIn Your notes, under the Blueprint');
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
  await expect(waiting).toHaveText('1 note to sendIn Your notes, under the Blueprint');
});

test.describe('on a touch phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('words selected in a requirement offer Add a note at the bottom of the screen; nothing scrolls sideways and every note control is 44px tall', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await planWithBlueprint(page);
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
    // Once it has moved in: the width of the screen, at its bottom.
    await expect.poll(async () => {
      const box = (await bar.boundingBox())!;
      return [Math.round(box.x), Math.round(box.x + box.width), Math.round(box.y + box.height)];
    }).toEqual([12, 378, 832]);
    await bar.locator('.plan-note-bar__add').tap();
    const form = sections.locator('.plan-bp__req[data-id="R3"] .plan-note-form');
    await expect(form.locator('.plan-note-form__on')).toHaveText('On Requirement R3: one scan');
    // The whole width of the requirement's row, never the narrow column its id stands in.
    const row = await sections.locator('.plan-bp__req[data-id="R3"]').boundingBox();
    expect((await form.boundingBox())!.width).toBeGreaterThan(row!.width * 0.95);
    await form.locator('textarea').fill('Scanning first, typing only as a fallback.');
    await form.locator('.plan-note-form__add').tap();
    await expect(sections.locator('mark[data-note="N1"]')).toHaveText('one scan');
    await sections.locator('[data-block="parked"] .plan-note-add').tap();
    await expect(sections.locator('[data-block="parked"] .plan-note-form select')).toBeVisible();
    // Measured once the form has moved in: mid-move, a box can read 43.99997px.
    await sections.locator('.plan-note-form').evaluate((form) => Promise.all(form.getAnimations({ subtree: true }).map((animation) => animation.finished)));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow).toBe(false);
    for (const selector of ['.plan-note-add', '.plan-note-form__pick', '.plan-note-form__add', '.plan-note-form__cancel', '.plan-notes__sendbtn', '.plan-note__btn', '.plan-note__words']) {
      const heights = await sections.locator(selector).evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
      expect(heights.length, selector).toBeGreaterThan(0);
      expect(heights.filter((height) => height < 44), selector).toEqual([]);
    }
    // Where Waiting on you stands on a phone, the note waits too, and leads to the tray.
    const waiting = page.locator('#plan-notes-waiting');
    await expect(waiting).toHaveText('1 note to sendIn Your notes, under the Blueprint');
    expect((await waiting.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await waiting.tap();
    await expect(sections.locator('.plan-notes [data-note="N1"]')).toBeFocused();
  });
});
