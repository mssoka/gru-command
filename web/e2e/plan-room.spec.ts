import { expect, test, type Page } from '@playwright/test';
import { barFootprint } from './bar-footprint.js';
import { answerQuestions, forYouAct, forYouRow } from './for-you.js';

/**
 * The Plan room page (#693) against the mock's plan routes and scripted
 * planner (web/mock/plans.ts): BUILD → PLAN, start a plan, talk to the
 * planner and watch her reply arrive word by word, the Blueprint she wrote,
 * the address that reloads to the same plan, the question deck, and a
 * phone-width room.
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

/** A plan with her first two cards waiting: "Where does the list live?"
 * (options, her pick A shared account) and "How do you two sign in?" (keep). */
async function planWithCards(page: Page, name: string): Promise<void> {
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, name);
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await page.locator('#plan-send').click();
  await expect(forYouRow(page, 'questions')).toContainText('Margo has 2 questions');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
}

/** Records every stamp the deck puts on a card, in the page. */
async function recordStamps(page: Page): Promise<void> {
  await page.evaluate(() => {
    const seen: string[] = [];
    (window as unknown as { deckStamps: string[] }).deckStamps = seen;
    new MutationObserver((records) => {
      for (const record of records) {
        for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && node.classList.contains('plan-deck__stamp')) seen.push(`${node.className}|${node.textContent}`);
        }
      }
    }).observe(document.querySelector('.plan-deck__stage')!, { subtree: true, childList: true });
  });
}

async function stamps(page: Page): Promise<string[]> {
  return page.evaluate(() => (window as unknown as { deckStamps: string[] }).deckStamps);
}

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
});

test('BUILD → PLAN: start a plan, her reply streams in, the Blueprint renders, and the address reopens the plan', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  // No request fails on the way: the console stays clean (review
  // 2026-12-19: BUILD's display receipt had no route in the mock).
  const failed: string[] = [];
  page.on('response', (response) => { if (response.status() >= 400) failed.push(`${response.status()} ${response.request().method()} ${new URL(response.url()).pathname}`); });
  await pair(page);
  // BUILD is the room shown; PLAN is a plain link to its own address.
  const rooms = page.getByRole('navigation', { name: 'Rooms' });
  // BUILD's tab carries what waits on the owner there, heard with its name.
  await expect(rooms.locator('[aria-current="page"]')).toHaveAccessibleName(/^BUILD(\s*,\s*\d+ waits? on you)?$/u);
  await rooms.getByRole('link', { name: 'PLAN' }).click();
  await expect(page).toHaveURL(/\/plan$/u);
  await expect(rooms.locator('[aria-current="page"]')).toHaveAccessibleName('PLAN');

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
  // She writes as she works, as the real planner does: the Blueprint and
  // her cards arrive with a `plan` event while she is still thinking, and
  // that read does not end her turn on screen.
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  await expect(forYouRow(page, 'questions')).toContainText('Margo has 2 questions');
  await expect(page.locator('#plan-turn')).toHaveText('thinking');
  await expect(live).toBeVisible();
  await expect(live).toContainText('two questions in your deck.');

  await control(page, '/__plan-turn-release');
  const reply = page.locator('#plan-log .plan-msg--planner:not(#plan-live)');
  await expect(reply).toHaveCount(1);
  await expect(reply).toContainText('I have started the Blueprint and put two questions in your deck.');
  await expect(live).toBeHidden();
  await expect(page.locator('#plan-turn')).toHaveText('ready');

  // The Blueprint she wrote, formatted, and what now waits on the owner.
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  await expect(page.locator('#plan-sections [data-block="what"]')).toContainText('Pantry Pal is one shared pantry list');
  await expect(page.locator('#plan-doc-body li').first()).toHaveText('R1 Both people see the same list on their own phone.');
  // FOR YOU, over the Blueprint (owner ruling 2026-12-19, option A): one row
  // for her cards, its one button; the PLAN tab and the picker count it.
  await expect(page.locator('#plan-fy-headline')).toHaveText('1 thing waits on you in Pantry Pal');
  await expect(page.getByRole('region', { name: '1 thing waits on you in Pantry Pal' })).toBeVisible();
  await expect(forYouAct(page, 'questions')).toHaveAccessibleName('Answer the questions');
  await expect(page.locator('#plan-waiting-count, #plan-deck-open')).toHaveCount(0);
  await expect(rooms.getByRole('link', { name: /^PLAN\s*,\s*1 waits on you$/u })).toBeVisible();
  await expect(page.locator('#plan-picker')).toHaveText('Pantry Pal · 1 for you');

  // The plan's own address reloads to the same plan, conversation and all.
  const address = page.url();
  await page.reload();
  await expect(page).toHaveURL(address);
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  await expect(page.locator('#plan-log .plan-msg:not(#plan-live)')).toHaveCount(2);

  // BUILD is the cockpit, as it was.
  await rooms.getByRole('link', { name: 'BUILD' }).click();
  await expect(page).toHaveURL(/\/$/u);
  await expect(page.locator('#board-view')).toBeVisible();
  expect(failed).toEqual([]);
});

test('the Start a plan card is centered while no plan exists; above a shown plan + New plan opens it in a centred dialog that leaves the room where it is, and Escape puts it away (owner 2026-12-19)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  await page.goto('/plan');
  const form = page.locator('#plan-new-form');
  await expect(form).toBeVisible();
  const empty = await page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const formBox = rect('#plan-new-form');
    const room = rect('#plan-room');
    return { formCenter: (formBox.left + formBox.right) / 2, roomCenter: (room.left + room.right) / 2, formWidth: formBox.width };
  });
  expect(Math.abs(empty.formCenter - empty.roomCenter)).toBeLessThanOrEqual(1);
  expect(empty.formWidth).toBeGreaterThanOrEqual(540);
  expect(empty.formWidth).toBeLessThanOrEqual(560);
  // No plan to go back to: the form is the page, in no dialog.
  await expect(page.locator('dialog.plan-new-dialog[open]')).toHaveCount(0);

  await startPlan(page, 'Pantry Pal');
  const room = (): Promise<{ readonly panesTop: number; readonly talkTop: number; readonly scrollY: number }> => page.evaluate(() => ({
    panesTop: document.querySelector('.plan-room__panes')!.getBoundingClientRect().top,
    talkTop: document.querySelector('#plan-talk')!.getBoundingClientRect().top,
    scrollY: window.scrollY,
  }));
  const before = await room();
  for (const close of ['Escape', 'Cancel'] as const) {
    await page.locator('#plan-new').click();
    const dialog = page.locator('dialog.plan-new-dialog[open]');
    await expect(dialog).toBeVisible();
    await expect(dialog).toHaveAccessibleName('Start a plan');
    await expect(dialog.locator('#plan-new-form')).toBeVisible();
    await expect(page.locator('#plan-new-name')).toBeFocused();
    // The room behind it did not move; the card is in the middle of the window.
    expect(await room(), close).toEqual(before);
    const card = await form.evaluate((element) => {
      const box = element.getBoundingClientRect();
      return { x: (box.left + box.right) / 2 - innerWidth / 2, y: (box.top + box.bottom) / 2 - innerHeight / 2, width: box.width };
    });
    expect(Math.abs(card.x), close).toBeLessThanOrEqual(4);
    expect(Math.abs(card.y), close).toBeLessThanOrEqual(4);
    expect(card.width, close).toBeGreaterThanOrEqual(540);
    // The same fields and words.
    await expect(form.locator('.plan-new__title')).toHaveText('Start a plan');
    await expect(form.locator('.plan-new__lede')).toHaveText('Give it a name. Then tell Margo the idea, in your own words.');
    await expect(form.getByRole('button')).toHaveText(['Start planning', 'Cancel']);
    // The room behind is out of reach while it is up.
    expect(await page.evaluate(() => document.elementFromPoint(innerWidth - 30, innerHeight - 30)?.closest('dialog')?.className)).toBe('plan-new-dialog');
    // Untouched, a click on the dimmed room around it puts it away.
    if (close === 'Escape') {
      await page.mouse.click(30, 870);
      await expect(page.locator('dialog.plan-new-dialog[open]')).toHaveCount(0);
      await expect(page.locator('#plan-new')).toBeFocused();
      await page.locator('#plan-new').click();
      await expect(page.locator('#plan-new-name')).toBeFocused();
    }
    await page.locator('#plan-new-name').fill(`Half a thought (${close})`);
    // Typed into, a stray click around it leaves it up with the words.
    await page.mouse.click(30, 870);
    await expect(page.locator('dialog.plan-new-dialog[open]')).toHaveCount(1);
    await expect(page.locator('#plan-new-name')).toHaveValue(`Half a thought (${close})`);
    if (close === 'Escape') await page.keyboard.press('Escape');
    else await form.getByRole('button', { name: 'Cancel' }).click();
    await expect(page.locator('dialog.plan-new-dialog[open]')).toHaveCount(0);
    await expect(form).toBeHidden();
    await expect(page.locator('#plan-new')).toBeFocused();
    expect(await room(), close).toEqual(before);
  }
  // A plan started from the dialog opens, the dialog gone.
  await page.locator('#plan-new').click();
  await page.locator('#plan-new-name').fill('Invoice export');
  await page.locator('#plan-new-start').click();
  await expect(page.locator('#plan-scope')).toContainText('about Invoice export only');
  await expect(page.locator('dialog.plan-new-dialog[open]')).toHaveCount(0);
  await expect(page.locator('#plan-input')).toBeFocused();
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
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
});

test('on a phone the room shows Margo or the Blueprint by a switch, with no sideways scroll, and the PLAN and BUILD tabs take a row of their own under the brand', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'A plan with a rather long name for a small screen');
  // With no Blueprint yet, she is what is on screen.
  const show = page.getByRole('group', { name: 'Show' });
  await expect(show.getByRole('button', { name: 'Margo' })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#plan-talk')).toBeVisible();
  await expect(page.locator('#plan-doc')).toBeHidden();
  await page.locator('#plan-input').fill('Short idea.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(1);
  const geometry = () => page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    return {
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      pageScrolls: document.documentElement.scrollHeight > window.innerHeight + 1,
      viewport: window.innerHeight,
      brand: box('.command-bar__brand'),
      rooms: box('#command-bar > .room-tabs'),
      picker: box('#plan-picker-mount'),
      bar: box('#command-bar'),
      show: box('#plan-switch'),
      send: box('#plan-send'),
    };
  });
  const talk = await geometry();
  expect(talk.overflow).toBe(false);
  expect(talk.pageScrolls).toBe(false);
  // The switch under the bar, the composer on screen.
  expect(talk.show.top).toBeGreaterThanOrEqual(talk.bar.bottom);
  expect(talk.send.right).toBeLessThanOrEqual(390);
  expect(talk.send.bottom).toBeLessThanOrEqual(talk.viewport);
  // The tabs under the brand, the picker under the tabs.
  expect(talk.rooms.top).toBeGreaterThanOrEqual(talk.brand.bottom);
  expect(talk.picker.top).toBeGreaterThanOrEqual(talk.rooms.bottom);

  // FOR YOU over both views, its short line and one button on screen
  // (owner ruling 2026-12-19, option A: a phone is a glance).
  await expect(forYouRow(page, 'questions')).toBeInViewport();
  // The short word only: the long one is hidden on a phone (innerText
  // leaves out what is not drawn).
  await expect.poll(() => forYouAct(page, 'questions').evaluate((button) => (button as HTMLElement).innerText)).toBe('Answer');
  // The Blueprint: six coins with where the reader is under them, and one big Next.
  await show.getByRole('button', { name: 'Blueprint' }).click();
  await expect(page.locator('#plan-talk')).toBeHidden();
  await expect(page.locator('#plan-doc')).toBeVisible();
  // It opens at its top: FOR YOU under the bar, not behind it.
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  await expect(forYouAct(page, 'questions')).toBeInViewport();
  await expect(page.locator('#plan-stage')).toBeHidden();
  // Version 1 opens on The idea: a waiting card picks no chapter (owner
  // ruling 2026-12-19, option A).
  await expect(page.locator('.plan-road__where')).toHaveText('1 of 6 · The idea');
  await expect(page.locator('.plan-road__name').first()).toBeHidden();
  await expect(page.locator('#plan-chapter-next')).toHaveText('Next: How it works ›');
  // Under FOR YOU the page scrolls to Next.
  await page.locator('#plan-chapter-next').scrollIntoViewIfNeeded();
  await expect(page.locator('#plan-chapter-next')).toBeInViewport({ ratio: 1 });
  await page.locator('#plan-chapter-next').click();
  await expect(page.locator('.plan-road__where')).toHaveText('2 of 6 · How it works');
  await expect(page.locator('#plan-chapter-back')).toBeInViewport({ ratio: 1 });
  const doc = await geometry();
  expect(doc.overflow).toBe(false);
  // The chapter keeps half the screen or more (review 2026-12-19: fitted
  // to the window it had about 190px): the Blueprint's page scrolls to it
  // and to Next, while Margo's view above stays put.
  expect(doc.pageScrolls).toBe(true);
  expect(await page.locator('#plan-chapter-panel').evaluate((panel) => panel.clientHeight)).toBeGreaterThanOrEqual(844 / 2 - 1);
  // The room leaves room for the bar as drawn, three rows here: the page
  // measures it (#693), as BUILD does, rather than guess 72px.
  const chrome = () => page.evaluate(() => ({
    measured: getComputedStyle(document.documentElement).getPropertyValue('--chrome-h').trim(),
    drawn: `${document.getElementById('command-bar')!.offsetHeight}px`,
  }));
  await expect.poll(async () => { const now = await chrome(); return now.measured === now.drawn; }).toBe(true);
  expect(parseFloat((await chrome()).measured)).toBeGreaterThan(72);
});

/** Every finite animation and transition on the page has finished: the
 * chapter's slide, and a button's hover lift easing back once the pointer
 * leaves it (Send, after the test pressed it, moved 1px while read). */
async function settled(page: Page): Promise<void> {
  await page.evaluate(() => Promise.all(document.getAnimations()
    .filter((animation) => Number.isFinite(Number(animation.effect?.getComputedTiming().endTime)))
    .map((animation) => animation.finished.catch(() => undefined))));
}

/** Where the conversation, its composer, the road, the chapter and Next are,
 * and whether the page or each pane scrolls, once nothing moves. */
async function roomGeometry(page: Page): Promise<{
  readonly pageScrolls: boolean;
  readonly viewport: number;
  readonly barBottom: number;
  readonly chat: { readonly top: number; readonly bottom: number };
  readonly send: { readonly top: number; readonly bottom: number };
  readonly road: { readonly top: number; readonly bottom: number };
  readonly next: { readonly top: number; readonly bottom: number };
  readonly log: { readonly overflowY: string; readonly scrolls: boolean; readonly height: number };
  readonly chapter: { readonly overflowY: string; readonly scrolls: boolean; readonly height: number };
}> {
  await settled(page);
  return page.evaluate(() => {
    const box = (selector: string) => {
      const rect = document.querySelector(selector)!.getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom };
    };
    const scroller = (selector: string) => {
      const node = document.querySelector<HTMLElement>(selector)!;
      return { overflowY: getComputedStyle(node).overflowY, scrolls: node.scrollHeight > node.clientHeight, height: node.clientHeight };
    };
    return {
      pageScrolls: document.documentElement.scrollHeight > window.innerHeight + 1,
      viewport: window.innerHeight,
      barBottom: document.getElementById('command-bar')!.getBoundingClientRect().bottom,
      chat: box('#plan-talk'),
      send: box('#plan-send'),
      road: box('#plan-tabs'),
      next: box('#plan-chapter-next'),
      log: scroller('.plan-talk__log'),
      chapter: scroller('#plan-chapter-panel'),
    };
  });
}

test('desktop: the page stays put; the conversation and a long chapter each scroll inside themselves, with the composer, the road and Next always on screen (owner ruling 2026-12-19)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 760 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  // The first Blueprint quotes what was told: make The idea far taller than the screen.
  await page.locator('#plan-input').fill(`A household app that knows what is in the pantry. ${'We keep buying doubles. '.repeat(120)}`);
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(1);
  // It opens on The idea, the long one: no chapter is opened for what
  // waits, which is on FOR YOU (owner ruling 2026-12-19, option A).
  await expect(page.locator('#plan-tab-idea')).toHaveAttribute('aria-selected', 'true');

  const top = await roomGeometry(page);
  expect(top.pageScrolls).toBe(false);
  // The whole conversation and its composer, the road and Next are on screen.
  for (const name of ['chat', 'send', 'road', 'next'] as const) {
    expect(top[name].top, `${name} under the bar`).toBeGreaterThanOrEqual(top.barBottom);
    expect(top[name].bottom, `${name} on screen`).toBeLessThanOrEqual(top.viewport);
  }
  // The long conversation and the long chapter scroll in their own boxes.
  expect([top.log.overflowY, top.log.scrolls]).toEqual(['auto', true]);
  expect([top.chapter.overflowY, top.chapter.scrolls]).toEqual(['auto', true]);

  // Read to the end of the chapter: nothing else moves.
  await page.locator('#plan-chapter-panel').evaluate((panel) => { panel.scrollTop = panel.scrollHeight; });
  const bottom = await roomGeometry(page);
  expect(bottom.pageScrolls).toBe(false);
  for (const name of ['chat', 'send', 'road', 'next'] as const) {
    expect(Math.abs(bottom[name].top - top[name].top), `${name} moved from ${top[name].top} to ${bottom[name].top}`).toBeLessThanOrEqual(1);
  }
  // Next opens How it works at its top.
  await page.locator('#plan-chapter-next').click();
  await expect(page.locator('#plan-tab-flow')).toHaveAttribute('aria-selected', 'true');
  expect(await page.locator('#plan-chapter-panel').evaluate((panel) => panel.scrollTop)).toBe(0);
});

test('a wide desktop window: the room takes the whole window, Margo\'s pane is BUILD\'s chat width (30% of the room, 420 to 640px) and the Blueprint the rest, and its lines stay readable (owner 2026-12-19, 2026-12-20)', async ({ page }) => {
  // The card slides on with a slight turn: measured still.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  const room = () => page.evaluate(() => {
    const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const panes = rect('.plan-room__panes');
    const blocks = [...document.querySelectorAll<HTMLElement>('#plan-chapter-panel .plan-bp__block')].filter((block) => block.offsetParent !== null);
    // Each line of prose: a paragraph's width, and a requirement row's.
    const lines = [...document.querySelectorAll<HTMLElement>('#plan-chapter-panel :is(.plan-bp__md > p, .plan-bp__req)')].filter((line) => line.offsetParent !== null);
    return {
      left: Math.round(panes.left),
      right: Math.round(window.innerWidth - panes.right),
      margo: Math.round(rect('#plan-talk').width),
      blueprint: Math.round(rect('.plan-doc').width),
      blueprintRight: Math.round(window.innerWidth - rect('.plan-doc').right),
      blockTops: [...new Set(blocks.map((block) => Math.round(block.getBoundingClientRect().top)))].length,
      blocks: blocks.length,
      widest: Math.max(0, ...lines.map((line) => Math.round(line.getBoundingClientRect().width))),
    };
  });
  // At 1440 Margo's pane is BUILD's chat at its default, 30% of the room
  // (owner 2026-12-20: one layout), BUILD's 4px boundary, the Blueprint the rest.
  await page.locator('#plan-tab-idea').click();
  const narrow = await room();
  expect([narrow.left, narrow.right, narrow.margo, narrow.blueprint, narrow.blueprintRight]).toEqual([20, 20, 420, 976, 20]);
  // At 2000 and 2560 the room reaches both edges of the window as BUILD does;
  // Margo grows with it to BUILD's 640px and no more. The idea's four
  // blocks stand side by side: two by two in a 1280px chapter at 2000, one
  // row from 1300px (2560).
  for (const [width, height, margo, rows] of [[2000, 1240, 588, 2], [2560, 1300, 640, 1]] as const) {
    await page.setViewportSize({ width, height });
    await page.locator('#plan-tab-idea').click();
    // Margo's width follows the window from the boundary's resize handler,
    // a moment after the resize.
    await expect.poll(async () => (await room()).margo, `${width}px`).toBe(margo);
    const idea = await room();
    expect([idea.left, idea.right, idea.margo, idea.blueprintRight], `${width}px`).toEqual([20, 20, margo, 20]);
    expect(idea.blueprint, `${width}px`).toBe(width - 40 - margo - 4);
    expect([idea.blocks, idea.blockTops], `${width}px`).toEqual([4, rows]);
    // No line of prose runs across the pane: a page's width at most.
    await page.locator('#plan-tab-requirements').click();
    const requirements = await room();
    expect(requirements.widest, `${width}px`).toBeGreaterThan(400);
    expect(requirements.widest, `${width}px`).toBeLessThanOrEqual(880);
  }
});

test('desktop short window: the chapter keeps half the window, the page scrolls to the road and Next, and Margo\'s pane stays on screen with its composer (review 2026-12-19)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 560 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  await page.locator('#plan-input').fill(`A household app that knows what is in the pantry. ${'We keep buying doubles. '.repeat(120)}`);
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(1);

  // Fitted to 560px the chapter had 183px, a few lines: under 720px tall
  // the page scrolls instead, and opens at its top.
  const short = await roomGeometry(page);
  expect(short.pageScrolls).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect(short.log.height).toBeGreaterThanOrEqual(160);
  expect(short.chapter.height).toBeGreaterThanOrEqual(560 / 2 - 1);
  expect([short.chapter.overflowY, short.chapter.scrolls]).toEqual(['auto', true]);
  await expect(page.locator('#plan-send')).toBeInViewport({ ratio: 1 });
  // Scrolled to the end: the road under the bar, Next and the composer on screen.
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  const end = await roomGeometry(page);
  expect(end.road.top).toBeGreaterThanOrEqual(end.barBottom);
  await expect(page.locator('#plan-chapter-next')).toBeInViewport({ ratio: 1 });
  await expect(page.locator('#plan-send')).toBeInViewport({ ratio: 1 });
});

test('at 200% zoom (720 by 450): the Blueprint opens at its top with the chapter half the window, and Margo\'s view fits the window, composer on screen (review 2026-12-19)', async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 450 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  await page.reload();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  await page.locator('#plan-show-doc').click();
  // Under FOR YOU the road sits below the fold here: a click without
  // Playwright's own scroll, so only the page could move it.
  await page.locator('#plan-tab-requirements').dispatchEvent('click');
  await expect(page.locator('#plan-tab-requirements')).toHaveAttribute('aria-selected', 'true');
  await settled(page);
  // It opens at its top: FOR YOU under the bar (the old Waiting line sat
  // behind it, the page opened 135px down), and the chapter has half the
  // window, not a line.
  const open = await page.evaluate(() => ({
    scrollY: window.scrollY,
    barBottom: document.getElementById('command-bar')!.getBoundingClientRect().bottom,
    waiting: document.getElementById('plan-for-you')!.getBoundingClientRect().top,
    panel: document.getElementById('plan-chapter-panel')!.clientHeight,
  }));
  expect(open.scrollY).toBe(0);
  expect(open.waiting).toBeGreaterThanOrEqual(open.barBottom);
  expect(open.panel).toBeGreaterThanOrEqual(450 / 2 - 1);
  await page.locator('#plan-chapter-next').scrollIntoViewIfNeeded();
  await expect(page.locator('#plan-chapter-next')).toBeInViewport({ ratio: 1 });
  // Margo's view keeps a window under the bar: FOR YOU takes a third of
  // this one, so the page scrolls past it to her; her log scrolls in
  // itself and the composer is on screen.
  await page.locator('#plan-show-talk').click();
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
  await expect(page.locator('#plan-send')).toBeInViewport({ ratio: 1 });
  const talk = await page.evaluate(() => {
    const room = document.querySelector('.plan-room')!.getBoundingClientRect();
    return {
      barBottom: document.getElementById('command-bar')!.getBoundingClientRect().bottom,
      room: { top: room.top, bottom: room.bottom },
      logScrolls: getComputedStyle(document.querySelector('.plan-talk__log')!).overflowY,
    };
  });
  expect(talk.room.top).toBeGreaterThanOrEqual(talk.barBottom - 1);
  expect(talk.room.bottom).toBeLessThanOrEqual(450 + 1);
  expect(talk.logScrolls).toBe('auto');
});

test('Margo chat matches Gru\'s: bubbles, time marks, composer rules, chips above, and it fits in Arial on desktop and phone (#693)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 760 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  await page.evaluate(() => { document.documentElement.style.setProperty('--font-body', 'Arial, sans-serif'); });
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(1);
  const desk = await page.evaluate(() => {
    const bubble = document.querySelector<HTMLElement>('#plan-log .plan-msg--planner:not(#plan-live)')!;
    const style = getComputedStyle(bubble);
    const probe = (token: string): string => {
      const node = document.createElement('span');
      node.style.background = `var(${token})`;
      document.body.append(node);
      const color = getComputedStyle(node).backgroundColor;
      node.remove();
      return color;
    };
    const input = document.getElementById('plan-input')!;
    const send = document.getElementById('plan-send')!.getBoundingClientRect();
    const field = input.getBoundingClientRect();
    const pending = document.getElementById('plan-pending')!;
    const row = document.querySelector('.plan-talk__compose-row')!;
    return {
      background: style.backgroundColor,
      work: probe('--work'),
      radius: parseFloat(style.borderTopLeftRadius),
      stampCount: document.querySelectorAll('#plan-log .msg-stamp').length,
      dayDividers: document.querySelectorAll('#plan-log .chat-divider--day').length,
      rows: String((input as HTMLTextAreaElement).rows),
      resize: getComputedStyle(input).resize,
      pendingBeforeRow: (pending.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0,
      send: { left: send.left, right: send.right, bottom: send.bottom, height: send.height },
      field: { left: field.left, right: field.right },
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      font: getComputedStyle(document.body).fontFamily,
    };
  });
  expect(desk.background).toBe(desk.work);
  expect(desk.radius).toBeGreaterThanOrEqual(22);
  expect(desk.stampCount).toBe(2);
  expect(desk.dayDividers).toBe(1);
  expect(desk.rows).toBe('1');
  expect(desk.resize).toBe('none');
  expect(desk.pendingBeforeRow).toBe(true);
  expect(desk.send.right).toBeLessThanOrEqual(1440);
  expect(desk.send.left).toBeGreaterThanOrEqual(desk.field.right - 1);
  expect(desk.overflow).toBe(false);
  expect(desk.font).toContain('Arial');

  await page.setViewportSize({ width: 390, height: 844 });
  const phone = await page.evaluate(() => {
    const send = document.getElementById('plan-send')!.getBoundingClientRect();
    const field = document.getElementById('plan-input')!.getBoundingClientRect();
    const bubbles = [...document.querySelectorAll<HTMLElement>('#plan-log .plan-msg')];
    return {
      send: { left: send.left, right: send.right, height: send.height },
      field: { left: field.left, right: field.right },
      bubblesFit: bubbles.every((bubble) => bubble.getBoundingClientRect().right <= innerWidth + 1),
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  expect(phone.overflow).toBe(false);
  expect(phone.bubblesFit).toBe(true);
  expect(phone.send.right).toBeLessThanOrEqual(390);
  expect(phone.send.height).toBeGreaterThanOrEqual(44);
  expect(phone.field.right).toBeLessThanOrEqual(phone.send.left + 1);
});

/** Every 20px from 360 to 1920, and each side of the bar's breakpoints:
 * the PLAN bar's rows (#693). The tabs share the brand's row from 720px
 * and take a full row of their own below it; the plan picker shares row 1
 * from 1024px, even with the longest name a plan takes, and takes a row of
 * its own below; the theme toggle keeps the brand's row; nothing
 * overflows. One row is the tabs' 44px with the bar's padding and edge,
 * at most 6px taller than the 38px row the bar had before them. */
async function sweepPlanBar(page: Page, label: string): Promise<void> {
  const widths = [...Array.from({ length: 79 }, (_, step) => 360 + step * 20), 719, 1023].sort((a, b) => a - b);
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    const bar = await barFootprint(page);
    expect(bar.tagline, `${label}, ${width}px: no tagline`).toBe(false);
    const rows = width >= 1024 ? [['brand', 'tabs', 'picker', 'buttons']]
      : width >= 720 ? [['brand', 'tabs', 'buttons'], ['picker']]
        : [['brand', 'buttons'], ['tabs'], ['picker']];
    expect(bar.rows, `${label}, ${width}px: the bar's rows`).toEqual(rows);
    if (rows.length === 1) expect(bar.height, `${label}, ${width}px: one row`).toBeLessThanOrEqual(64);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), `${label}, ${width}px: no sideways scroll`).toBe(true);
  }
}

test('the PLAN bar keeps the tabs on the brand\'s row from 720px and the picker from 1024px, with one short plan name or one of 80 characters, at 360–1920px (#693)', async ({ page }) => {
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  await expect(page.locator('#plan-picker')).toHaveText('Pantry Pal · nothing waits');
  await sweepPlanBar(page, 'one short name');

  // The longest name a plan takes, with its questions waiting in the
  // picker (one thing on FOR YOU: Margo's two questions).
  const long = 'Pantry Pal: one shared shopping list for two phones, and what is in the cupboard';
  expect(long).toHaveLength(80);
  await control(page, '/__reset');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto('/plan');
  await startPlan(page, long);
  await page.locator('#plan-input').fill('A household app that knows what is in the pantry.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-picker')).toHaveText(`${long} · 1 for you`);
  await sweepPlanBar(page, '80 characters');
});

test('resizing the paired BUILD window from 360 to 1920px and back raises no window error from what observes the bar (#693)', async ({ page }) => {
  // The chrome height and the board's nav both re-measure from a
  // ResizeObserver; one that changed the layout it was handed would make
  // Chrome report a "ResizeObserver loop" as a window error event.
  await page.addInitScript(() => {
    const seen: string[] = [];
    (window as unknown as { windowErrors: string[] }).windowErrors = seen;
    window.addEventListener('error', (event) => seen.push(event.message));
  });
  await page.setViewportSize({ width: 360, height: 900 });
  await pair(page);
  await expect(page.locator('#command-health')).toBeVisible();
  const frame = (): Promise<void> => page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  for (const widths of [[360, 1920, 4], [1920, 360, -4]] as const) {
    const [from, to, step] = widths;
    for (let width = from; step > 0 ? width <= to : width >= to; width += step) {
      await page.setViewportSize({ width, height: 900 });
      if (width % 40 === 0) {
        await frame();
        expect((await barFootprint(page)).tagline, `${width}px: no tagline`).toBe(false);
      }
    }
  }
  // The last frames drawn, and any error they raise delivered.
  await frame();
  await frame();
  expect(await page.evaluate(() => (window as unknown as { windowErrors: string[] }).windowErrors)).toEqual([]);
});

interface TabsGeometry {
  readonly nav: { readonly left: number; readonly top: number; readonly width: number; readonly height: number };
  readonly tabs: ReadonlyArray<{ readonly left: number; readonly top: number; readonly width: number; readonly height: number }>;
  readonly brand: { readonly right: number; readonly bottom: number };
  readonly bar: { readonly left: number; readonly top: number; readonly width: number; readonly padLeft: number; readonly padRight: number; readonly padTop: number; readonly columnGap: number };
  readonly overflow: boolean;
}

/** Where the PLAN and BUILD tabs are drawn on a page, with what places them. */
async function tabsGeometry(page: Page): Promise<TabsGeometry> {
  return page.evaluate(() => {
    const bar = document.getElementById('command-bar')!;
    const nav = bar.querySelector<HTMLElement>(':scope > nav.room-tabs')!;
    const box = (el: Element) => {
      const b = el.getBoundingClientRect();
      return { left: b.left, top: b.top, width: b.width, height: b.height };
    };
    const brand = bar.querySelector('.command-bar__brand')!.getBoundingClientRect();
    const style = getComputedStyle(bar);
    return {
      nav: box(nav),
      tabs: [...nav.querySelectorAll('a')].map(box),
      brand: { right: brand.right, bottom: brand.bottom },
      bar: {
        ...box(bar),
        padLeft: parseFloat(style.paddingLeft),
        padRight: parseFloat(style.paddingRight),
        padTop: parseFloat(style.paddingTop),
        columnGap: parseFloat(style.columnGap),
      },
      overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
}

test('the PLAN and BUILD tabs are in the same place at the same size on BUILD and PLAN at every width: right after the brand, never shrinking, and on a phone a full-width row of their own, half each (#693)', async ({ page }) => {
  // PLAN with a plan and two cards (the picker in its widest reading), and
  // BUILD paired with its health pill drawn, side by side in one browser.
  await planWithCards(page, 'Pantry Pal');
  await expect(page.locator('#plan-picker')).toHaveText('Pantry Pal · 1 for you');
  const build = await page.context().newPage();
  await build.goto('/');
  await expect(build.locator('#command-health')).toBeVisible();
  let wide: number | null = null;
  const widths = [1920, 1720, 1719, 1512, 1440, 1366, 1280, 1100, 1099, 1024, 1023, 1000, 880, 879, 800, 768, 720, 719, 700, 641, 640, 561, 560, 430, 390, 360];
  for (const width of widths) {
    await page.setViewportSize({ width, height: 900 });
    await build.setViewportSize({ width, height: 900 });
    const onBuild = await tabsGeometry(build);
    const onPlan = await tabsGeometry(page);
    // Nothing jumps when the owner switches rooms.
    expect({ nav: onPlan.nav, tabs: onPlan.tabs }, `${width}px: PLAN's tabs where BUILD's are`).toEqual({ nav: onBuild.nav, tabs: onBuild.tabs });
    expect([onBuild.overflow, onPlan.overflow], `${width}px: no sideways scroll`).toEqual([false, false]);
    const [plan, buildTab] = onBuild.tabs;
    expect([plan!.height, buildTab!.height], `${width}px: 44px tall`).toEqual([44, 44]);
    expect(plan!.width, `${width}px: the two tabs one width`).toBe(buildTab!.width);
    expect(buildTab!.left - (plan!.left + plan!.width), `${width}px: side by side`).toBeCloseTo(8, 1);
    if (width >= 720) {
      // Row 1, right after the brand, at the top of the bar.
      expect(onBuild.nav.left, `${width}px: right after the brand`).toBeCloseTo(onBuild.brand.right + onBuild.bar.columnGap, 1);
      expect(onBuild.nav.top, `${width}px: at the top of the bar`).toBeCloseTo(onBuild.bar.top + onBuild.bar.padTop, 1);
      // The rest of the bar gives way; the tabs never shrink.
      wide ??= onBuild.nav.width;
      expect(onBuild.nav.width, `${width}px: the tabs keep their width`).toBe(wide);
      expect(plan!.width, `${width}px: roomy`).toBeGreaterThanOrEqual(120);
    } else {
      // A full-width row of their own under the brand, half each.
      expect(onBuild.nav.top, `${width}px: under the brand`).toBeGreaterThanOrEqual(onBuild.brand.bottom);
      expect(onBuild.nav.left, `${width}px: from the bar's left edge`).toBeCloseTo(onBuild.bar.left + onBuild.bar.padLeft, 1);
      expect(onBuild.nav.width, `${width}px: the bar's full width`).toBeCloseTo(onBuild.bar.width - onBuild.bar.padLeft - onBuild.bar.padRight, 1);
      expect(plan!.width, `${width}px: half each`).toBeCloseTo((onBuild.nav.width - 8) / 2, 1);
    }
  }
  await build.close();
});

/** WCAG contrast of two computed `rgb()` colours. */
function contrast(a: string, b: string): number {
  const luminance = (rgb: string): number => {
    const [r, g, b2] = (rgb.match(/[\d.]+/gu) ?? []).slice(0, 3).map((part) => {
      const channel = Number(part) / 255;
      return channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b2!;
  };
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (high! + 0.05) / (low! + 0.05);
}

test('the tabs read as the main choice: big, heavy, an icon each; the current one minion yellow and pressed in, the other raised with hover and press; the ink focus ring; 4.5:1 text in light and dark; no motion under reduced motion (#693)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const look = (tab: 'plan' | 'build') => page.evaluate((room) => {
    const link = document.querySelector<HTMLElement>(`#command-bar .room-tabs a[data-room="${room}"]`)!;
    const style = getComputedStyle(link);
    const icon = link.querySelector<HTMLElement>('.room-tabs__icon')!;
    const ink = getComputedStyle(document.documentElement).getPropertyValue('--ink').trim();
    const probe = document.createElement('span');
    probe.style.color = ink;
    document.body.append(probe);
    const inkRgb = getComputedStyle(probe).color;
    probe.remove();
    return {
      current: link.getAttribute('aria-current'),
      height: link.getBoundingClientRect().height,
      fontSize: style.fontSize,
      fontWeight: Number(style.fontWeight),
      icon: icon.getBoundingClientRect().width > 0 && icon.getAttribute('aria-hidden') === 'true',
      border: `${style.borderTopWidth} ${style.borderTopStyle}`,
      color: style.color,
      background: style.backgroundColor,
      shadow: style.boxShadow,
      transform: style.transform,
      outline: `${style.outlineWidth} ${style.outlineStyle} ${style.outlineColor} ${style.outlineOffset}`,
      ink: inkRgb,
    };
  }, tab);
  const yellow = 'rgb(255, 213, 74)';
  for (const theme of ['light', 'dark'] as const) {
    await page.evaluate((value) => localStorage.setItem('gru-theme', value), theme);
    for (const [address, current, other] of [['/', 'build', 'plan'], ['/plan', 'plan', 'build']] as const) {
      await page.goto(address);
      await page.mouse.move(900, 700);
      const on = await look(current);
      const off = await look(other);
      const label = `${theme} ${address}`;
      for (const tab of [on, off]) {
        expect({ height: tab.height, fontSize: tab.fontSize, heavy: tab.fontWeight >= 800, icon: tab.icon, border: tab.border }, label)
          .toEqual({ height: 44, fontSize: '16px', heavy: true, icon: true, border: '3px solid' });
        expect(contrast(tab.color, tab.background), `${label}: ${tab.current ?? 'other'} text contrast`).toBeGreaterThanOrEqual(4.5);
      }
      // The current one: filled minion yellow and pressed in (an inner
      // shadow, no drop shadow) — the shape says it too, not colour alone.
      expect(on.current, label).toBe('page');
      expect(on.background, label).toBe(yellow);
      expect(on.shadow, `${label}: one inner shadow and nothing else`).toMatch(/^rgba?\([^)]*\) \d+px \d+px 0px 0px inset$/u);
      // The other: a raised card-coloured button with a hard drop shadow.
      expect(off.current, label).toBeNull();
      expect(off.background, label).not.toBe(yellow);
      expect(off.shadow, label).not.toMatch(/inset/u);
      expect(off.shadow, label).toMatch(/3px 4px 0px/u);
      // Hover lifts it; a press pushes it in.
      const otherTab = page.locator(`#command-bar .room-tabs a[data-room="${other}"]`);
      await otherTab.hover();
      await expect.poll(async () => (await look(other)).transform, `${label}: hover lifts`).toBe('matrix(1, 0, 0, 1, -1, -1)');
      const hovered = await look(other);
      expect(contrast(hovered.color, hovered.background), `${label}: hovered text contrast`).toBeGreaterThanOrEqual(4.5);
      await page.mouse.down();
      await expect.poll(async () => (await look(other)).transform, `${label}: a press pushes in`).toBe('matrix(1, 0, 0, 1, 2, 2)');
      expect((await look(other)).shadow, `${label}: pressed shadow`).toMatch(/1px 2px 0px/u);
      // Let go off the tab: no click, no navigation.
      await page.mouse.move(900, 700);
      await page.mouse.up();
      await expect(page).toHaveURL(new RegExp(`${address === '/' ? '/$' : '/plan$'}`, 'u'));
      // The keyboard's focus: the page's ink ring around the tab.
      await otherTab.focus();
      await page.keyboard.press('Shift+Tab');
      await page.keyboard.press('Tab');
      await expect(otherTab).toBeFocused();
      const focused = await look(other);
      expect(focused.outline, `${label}: the ink ring`).toBe(`3px solid ${focused.ink} 2px`);
    }
  }
  // Under reduced motion the tabs do not move: hover and press keep them in place.
  await page.evaluate(() => localStorage.setItem('gru-theme', 'light'));
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/');
  const plan = page.locator('#command-bar .room-tabs a[data-room="plan"]');
  await plan.hover();
  expect((await look('plan')).transform, 'reduced motion: no lift').toBe('none');
  await page.mouse.down();
  expect((await look('plan')).transform, 'reduced motion: no push').toBe('none');
  await page.mouse.move(900, 700);
  await page.mouse.up();
});

test('on a phone PLAN and BUILD each take a tap as tall as the tab, 44px, across half the bar', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  for (const address of ['/', '/plan']) {
    await page.goto(address);
    const rooms = await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('#command-bar .room-tabs a')].map((room) => {
      const box = room.getBoundingClientRect();
      const x = box.left + box.width / 2;
      // Every pixel row through the middle of the tab that a tap there reaches.
      let taps = 0;
      for (let y = Math.floor(box.top) - 20; y <= Math.ceil(box.bottom) + 20; y += 1) {
        const hit = document.elementFromPoint(x, y + 0.5);
        if (hit !== null && room.contains(hit)) taps += 1;
      }
      return { room: room.querySelector('.room-tabs__name')!.textContent, taps, width: box.width };
    }));
    expect(rooms.map((room) => room.room), address).toEqual(['PLAN', 'BUILD']);
    for (const room of rooms) {
      expect(room.taps, `${address} ${room.room}: tap height`).toBeGreaterThanOrEqual(44);
      expect(room.width, `${address} ${room.room}: half the bar`).toBeGreaterThanOrEqual((390 - 2 * 12 - 8) / 2 - 1);
    }
  }
});

test('the question deck: ask about a card, park it, change one, lock in her pick, then Change from the end screen', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  // Motion off where only the outcome matters; on again for the stamp.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithCards(page, 'Pantry Pal');
  await answerQuestions(page);
  const layer = page.locator('#plan-deck-layer');
  const question = layer.locator('.plan-deck__question');
  await expect(layer).toBeVisible();
  await expect(layer.locator('.plan-deck__title')).toHaveText('Pantry Pal · Margo has 2 questions for you');
  await expect(question).toHaveText('Where does the list live?');
  // Her pick is chosen already, and the card has the focus, so keys work.
  await expect(layer.locator('[data-choice="shared"]')).toHaveAttribute('aria-checked', 'true');
  await expect(layer.locator('.plan-deck__card')).toBeFocused();

  // C opens the one box without typing a "c" into it.
  const box = layer.locator('[data-deck-field="note"]');
  await page.keyboard.press('c');
  await expect(box).toBeFocused();
  await expect(box).toHaveValue('');
  await page.keyboard.type('What does the server cost?');
  await expect(box).toHaveValue('What does the server cost?');
  // "Ask Margo first" sends the words as a message about this card.
  await control(page, '/__plan-turn-hold');
  await layer.getByRole('button', { name: 'Ask Margo first' }).click();
  await expect(layer.locator('.plan-deck__notice')).toHaveText('You asked Margo: “What does the server cost?” She answers in the conversation; this card stays open.');
  await expect(box).toHaveValue('');
  const asked = page.locator('#plan-log .plan-msg--owner').last();
  await expect(asked).toContainText('About: Where does the list live?');
  await expect(asked).toContainText('What does the server cost?');
  // Her answer is in the conversation behind the deck; the turn is held
  // after her last word, then let go.
  await expect(page.locator('#plan-live')).toContainText('Noted. I have added that to the Blueprint (version 2).');
  await control(page, '/__plan-turn-release');
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(2);
  await expect(question).toHaveText('Where does the list live?');

  // Park it: the next card comes up, and the parked one comes round again at the end.
  await layer.getByRole('button', { name: 'Park it' }).click();
  await expect(question).toHaveText('How do you two sign in?');

  // 2 is "Change it": the "What instead?" field takes the focus, empty, and
  // holds exactly what is typed. Enter locks it in.
  await page.keyboard.press('2');
  const instead = layer.locator('[data-deck-field="words"]');
  await expect(instead).toBeFocused();
  await expect(instead).toHaveValue('');
  await page.keyboard.type('A four-digit code');
  await expect(instead).toHaveValue('A four-digit code');
  await page.keyboard.press('Enter');
  await expect(question).toHaveText('Where does the list live?');
  await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Question 2 of 2');

  // Lock in her pick with motion on: the card is stamped, then the deck is cleared.
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await recordStamps(page);
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  const end = layer.locator('.plan-deck__card--end');
  await expect(end).toBeVisible();
  expect(await stamps(page)).toEqual(['plan-deck__stamp plan-deck__stamp--done|Agreed']);
  await expect(end.locator('.plan-deck__question')).toHaveText(/^2 answers in \d+ seconds?$/u);
  await expect(end.locator('.plan-deck__sum-row')).toHaveText([
    /How do you two sign in\?Change to: A four-digit code/u,
    /Where does the list live\?A shared account/u,
  ]);

  // Change reopens an answer; keeping her assumption this time is recorded.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await end.getByRole('button', { name: 'Change your answer to: How do you two sign in?' }).click();
  await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Question 1 of 2 · Changing your answer');
  await expect(instead).toHaveValue('A four-digit code');
  await layer.locator('[data-choice="keep"]').click();
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await expect(end.locator('.plan-deck__sum-row').first()).toContainText('Sign in with a link sent by email · kept');

  // Done: the deck goes, and the Decisions chapter holds both answers.
  await end.getByRole('button', { name: 'Done' }).click();
  await expect(layer).toBeHidden();
  // FOR YOU: the questions row is gone. Once Margo has drawn every answer
  // into a version, that draft, nothing keeping it back, waits for the
  // owner to agree it (#808 A3): BUILD's next push says so. Waited for,
  // never raced: before her version a push shows nothing waiting.
  await expect(forYouRow(page, 'questions')).toHaveCount(0);
  await expect.poll(async () => {
    await control(page, '/__pulse');
    return forYouRow(page, 'agree').count();
  }, { intervals: [250, 500, 1000] }).toBe(1);
  await expect(page.locator('#plan-fy-headline')).toHaveText('1 thing waits on you in Pantry Pal');
  await page.locator('#plan-tab-decisions').click();
  await expect(page.locator('#plan-sections [data-block="decisions"] .plan-bp__dec-body')).toHaveText([
    /Where does the list live\?A shared account/u,
    /How do you two sign in\?Sign in with a link sent by email · kept/u,
  ]);
});

test('one card of two answered on a live page: Margo reads the answers when the deck is done, and no Ask her again is offered (review 2026-12-19, A1)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithCards(page, 'Pantry Pal');
  await answerQuestions(page);
  const layer = page.locator('#plan-deck-layer');
  await expect(layer.locator('.plan-deck__question')).toHaveText('Where does the list live?');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await expect(layer.locator('.plan-deck__question')).toHaveText('How do you two sign in?');
  // The answer arms GC's quiet window; the stream's turn line says so.
  await page.keyboard.press('Escape');
  await expect(layer).toBeHidden();
  await expect(page.locator('#plan-retry')).toBeVisible();
  await expect(page.locator('.plan-talk__retry-text')).toHaveText('Margo reads your answers when the deck is done, or in about a minute.');
  await expect(page.locator('#plan-retry button')).toBeHidden();
});

test('dark theme: a disabled button in the room keeps a solid fill, never a faded yellow', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  const planId = new URL(page.url()).pathname.split('/').at(-1)!;
  const archived = await page.request.post(`${MOCK_BASE}/api/plans/${planId}/archive`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(archived.status()).toBe(200);
  await page.reload();
  if (!(await page.locator('html').getAttribute('class') ?? '').includes('dark')) await page.locator('#theme-toggle').click();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/u);
  const send = page.locator('#plan-send');
  await expect(send).toBeDisabled();
  // She takes no more messages: a quiet "archived" chip, not a green "ready".
  await expect(page.locator('#plan-turn')).toHaveText('archived');
  // Past the theme's colour transition: the fill it settles on.
  await expect.poll(() => send.evaluate((node) => {
    const probe = document.createElement('i');
    probe.style.background = 'var(--soft)';
    document.body.append(probe);
    const soft = getComputedStyle(probe).backgroundColor;
    probe.remove();
    const style = getComputedStyle(node);
    return { opacity: style.opacity, solid: style.backgroundColor === soft };
  })).toEqual({ opacity: '1', solid: true });
});

test('dark theme: no deck control fades or dims its yellow while a card is sent, stamped and flown off', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await planWithCards(page, 'Pantry Pal');
  await page.locator('#theme-toggle').click();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/u);
  await answerQuestions(page);
  const layer = page.locator('#plan-deck-layer');
  await expect(layer.locator('.plan-deck__question')).toHaveText('Where does the list live?');
  // The page behind is covered, not veiled: its yellows never show through.
  expect(await layer.evaluate((node) => getComputedStyle(node).backgroundColor)).toMatch(/^rgb\(/u);
  await recordStamps(page);
  // Watch every change in the deck: an animation or transition of opacity
  // or filter, or a control drawn below full opacity, is a dimmed yellow on
  // the dark card (owner ruling: no muddy brown).
  await page.evaluate(() => {
    const fades: string[] = [];
    (window as unknown as { deckFades: string[] }).deckFades = fades;
    const stage = document.querySelector<HTMLElement>('.plan-deck__stage')!;
    const name = (node: Element): string => `${node.tagName.toLowerCase()}.${[...node.classList].join('.')}`;
    const look = (): void => {
      for (const animation of stage.getAnimations({ subtree: true })) {
        const effect = animation.effect as KeyframeEffect | null;
        const target = effect?.target ?? null;
        const properties = animation instanceof CSSTransition
          ? [animation.transitionProperty]
          : (effect?.getKeyframes() ?? []).flatMap((frame) => Object.keys(frame));
        for (const property of properties) {
          if (/opacity|filter/u.test(property)) fades.push(`${target === null ? '?' : name(target)} animates ${property}`);
        }
      }
      for (const control of stage.querySelectorAll('.plan-deck__tile, .plan-deck__btn, .plan-deck__pick, .plan-deck__says')) {
        for (let node: Element | null = control; node !== null && node !== stage; node = node.parentElement) {
          const style = getComputedStyle(node);
          if (Number(style.opacity) < 1 || style.filter !== 'none') fades.push(`${name(control)} drawn at opacity ${style.opacity}, filter ${style.filter} (on ${name(node)})`);
        }
      }
    };
    new MutationObserver(look).observe(stage, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'aria-disabled', 'aria-busy', 'inert'] });
  });
  const fades = async (): Promise<string[]> => page.evaluate(() => [...new Set((window as unknown as { deckFades: string[] }).deckFades)]);
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await expect(layer.locator('.plan-deck__question')).toHaveText('How do you two sign in?');
  await page.keyboard.press('Enter');
  await expect(layer.locator('.plan-deck__card--end')).toBeVisible();
  expect(await stamps(page)).toEqual(['plan-deck__stamp plan-deck__stamp--done|Agreed', 'plan-deck__stamp plan-deck__stamp--done|Kept']);
  expect(await fades()).toEqual([]);
});

test('the plan menu stays short as plans pile up, finds an archived one, and All plans lists every one, on a desktop and a phone (owner 2026-12-25)', async ({ page }) => {
  await pair(page);
  await page.goto('/plan');
  await startPlan(page, 'Pantry Pal');
  const auth = { authorization: `Bearer ${process.env.GRU_MOCK_TOKEN ?? 'dev-token'}` };
  const long = 'Harbour Tycoon: a harbour that grows one pier at a time, and the crew that runs it';
  for (const name of [long.slice(0, 80), 'Shop checkout', ...Array.from({ length: 8 }, (_, index) => `Old plan ${index + 1}`)]) {
    const made = await page.request.post('/api/plans', { headers: auth, data: { name, repo: null } });
    expect(made.ok(), await made.text()).toBe(true);
    if (!name.startsWith('Old plan')) continue;
    const { plan } = (await made.json()) as { plan: { id: string } };
    expect((await page.request.post(`/api/plans/${plan.id}/archive`, { headers: auth, data: {} })).ok()).toBe(true);
  }
  const menu = page.locator('#plan-menu');
  const all = page.locator('#plan-all');
  const fits = (): Promise<{ sideways: boolean; inside: boolean; scrolls: boolean }> => page.evaluate(() => {
    const panel = document.getElementById('plan-menu')!;
    const box = panel.getBoundingClientRect();
    return {
      sideways: document.documentElement.scrollWidth > document.documentElement.clientWidth,
      inside: box.left >= 0 && box.right <= innerWidth && box.bottom <= innerHeight,
      scrolls: panel.scrollHeight > panel.clientHeight,
    };
  });
  for (const [width, height] of [[1440, 900], [390, 844]] as const) {
    await page.setViewportSize({ width, height });
    await page.locator('#plan-picker').click();
    // The live plans and All plans; none of the archived ones.
    await expect(menu.locator('a')).toHaveCount(4);
    await expect(menu.locator('.plan-menu__all')).toHaveText('All plans11');
    expect(await fits(), `${width}px`).toEqual({ sideways: false, inside: true, scrolls: false });
    await page.locator('#plan-menu-search').fill('plan 7');
    await expect(menu.locator('[data-plan-id] .plan-list__name')).toHaveText('Old plan 7');
    await page.locator('#plan-menu-search').fill('');
    await menu.locator('.plan-menu__all').click();
    await expect(page).toHaveURL(/\/plan\?all=1$/u);
    await expect(menu).toBeHidden();
    await expect(all.locator('.plan-list__row')).toHaveCount(11);
    await expect(page.locator('#plan-room .plan-room__panes')).toBeHidden();
    // The page scrolls, never a list inside it.
    expect(await all.evaluate((node) => [...node.querySelectorAll('*')].some((part) => /auto|scroll/u.test(getComputedStyle(part).overflowY)))).toBe(false);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await all.getByRole('button', { name: 'Archived 8' }).click();
    await expect(all.locator('.plan-list__row')).toHaveCount(8);
    await all.getByRole('button', { name: 'Open 3' }).click();
    await all.getByRole('link', { name: /^Pantry Pal/u }).click();
    await expect(page.locator('#plan-scope')).toContainText('about Pantry Pal only');
    await expect(all).toBeHidden();
  }
  // A reload of All plans stays on it.
  await page.goto('/plan?all=1');
  await expect(all).toBeVisible();
  await expect(page.locator('#plan-picker')).toHaveText('All plans');
});
