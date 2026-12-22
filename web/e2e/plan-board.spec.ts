import { writeFileSync } from 'node:fs';
import { expect, test, type APIRequestContext, type Locator, type Page } from '@playwright/test';
import { settleTransitions as settle } from './settle-transitions.js';

/**
 * Native decision boards (#745) against the mock's plan routes: a designer's
 * board publishes through `/__plan-board` with drawings in the Pictures
 * store; the owner compares options side by side on desktop, flips and stacks
 * on a phone, opens the full-size viewer with reactions/pins, asks for
 * another take without answering, and approves choice + released heists in
 * one request from the Plan room and from FOR YOU. Light and dark, 200% text,
 * reduced motion, no sideways overflow.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';
const AUTH = { authorization: `Bearer ${MOCK_TOKEN}` };

async function control(request: APIRequestContext, route: string): Promise<void> {
  const response = await request.post(`${MOCK_BASE}${route}`, { headers: AUTH });
  expect(response.status(), route).toBe(200);
}

async function pair(page: Page): Promise<void> {
  await page.goto('/');
  if (await page.locator('#pair-token').isVisible().catch(() => false)) {
    await page.locator('#pair-token').fill(MOCK_TOKEN);
    await page.locator('#pair-submit').click();
  }
  await expect(page.locator('#chat-view')).toBeVisible();
}

async function say(room: Page, request: APIRequestContext, planId: string, words: string, version: number): Promise<void> {
  await room.locator('#plan-input').fill(words);
  await room.locator('#plan-send').click();
  await expect.poll(async () => {
    const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as { blueprint: { revision: number } | null };
    return view.blueprint?.revision ?? 0;
  }).toBe(version);
  await expect(room.locator('#plan-turn')).toHaveText('ready');
}

async function agreedPlan(room: Page, request: APIRequestContext): Promise<string> {
  await room.goto('/plan');
  if (!(await room.locator('#plan-new-name').isVisible())) await room.locator('#plan-new').click();
  const before = new URL(room.url()).pathname;
  await room.locator('#plan-new-name').fill('Pantry Pal');
  await room.locator('#plan-new-start').click();
  await expect.poll(() => new URL(room.url()).pathname).not.toBe(before);
  await expect(room).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  const planId = new URL(room.url()).pathname.split('/').at(-1)!;
  await say(room, request, planId, 'A household app that knows what is in the pantry.', 1);
  await say(room, request, planId, 'Two of us share one list.', 2);
  for (const key of ['data-storage', 'sign-in']) {
    const answered = await request.post(`${MOCK_BASE}/api/plans/${planId}/questions/${key}/answer`, { headers: AUTH, data: { answer: { kind: 'your-call' }, cardRevision: 1 } });
    expect(answered.status(), key).toBe(200);
  }
  // The last answer wakes Margo: version 3 is drawn from it before the owner agrees.
  await expect.poll(async () => {
    const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as { blueprint: { revision: number } | null };
    return view.blueprint?.revision ?? 0;
  }).toBe(3);
  await expect(room.locator('#plan-turn')).toHaveText('ready');
  await say(room, request, planId, 'Yes, I agree with all of it.', 4);
  return planId;
}

async function withBoard(room: Page, request: APIRequestContext): Promise<string> {
  const planId = await agreedPlan(room, request);
  await control(request, `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list,barcode-scanning`);
  return planId;
}

test.beforeEach(async ({ request }) => {
  await control(request, '/__reset');
});

test('desktop Plan room: recommendation first side by side, Ask for another take does not answer, one approval records choice, note and released heists', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const planId = await withBoard(page, request);
  await control(request, '/__plan-build-repo?name=pantry-pal');
  await page.goto(`/plan/${planId}?card=board-layout&board=1`);
  const board = page.locator('#plan-deck-layer .plan-board');
  await expect(board).toBeVisible();
  // Recommendation callout first, and the recommended option first in the grid.
  await expect(board.locator('.plan-board__recommend')).toContainText('Margo recommends: A list');
  const options = board.locator('.plan-board__option');
  await expect(options).toHaveCount(3);
  await expect(options.nth(0)).toHaveAttribute('data-option', 'list');
  await expect(options.nth(0).locator('button.plan-board__pick')).toHaveAttribute('aria-checked', 'true');
  await expect(options.nth(0).locator('.plan-board__chip')).toHaveText('Recommended');
  await expect(options.nth(1).locator('.plan-board__tradeoffs')).toContainText('Fewer items fit on one screen.');
  expect(await options.nth(0).locator('.plan-board__pick').evaluate((node) => getComputedStyle(node).transitionDuration)).not.toBe('0s');
  // Desktop compares all three options in one row.
  const layout = await board.locator('.plan-board__options').evaluate((grid) => [...grid.children].map((child) => {
    const node = child as HTMLElement;
    return { top: node.offsetTop, left: node.offsetLeft, width: node.offsetWidth };
  }));
  expect(Math.abs(layout[0]!.top - layout[1]!.top)).toBeLessThan(2);
  expect(Math.abs(layout[1]!.top - layout[2]!.top)).toBeLessThan(2);
  expect(layout[1]!.left).toBeGreaterThan(layout[0]!.left + layout[0]!.width - 1);
  expect(layout[2]!.left).toBeGreaterThan(layout[1]!.left + layout[1]!.width - 1);
  // The option pictures come from the existing Pictures store, loaded on demand.
  await expect(options.nth(0).locator('img.plan-fig__img')).toHaveAttribute('alt', 'The pantry as a list');
  expect(await options.nth(0).locator('img.plan-fig__img').getAttribute('src')).toMatch(/^blob:/u);
  // History is read only when the owner opens it.
  await board.locator('.plan-board__history-btn').click();
  await expect(board.locator('.plan-board__history-item').first()).toContainText('Margo published the board: 3 options, releasing 2 heists.');
  await board.locator('.plan-board__history-btn').click();
  // Pick the grid and type a note.
  await options.nth(1).locator('button.plan-board__pick').click();
  await expect(options.nth(1).locator('button.plan-board__pick')).toHaveAttribute('aria-checked', 'true');
  await board.locator('.plan-board__note').fill('Grid is easier for Sam.');
  // Ask for another take: a message about the card, never an answer.
  await board.locator('.plan-board__ask-box').fill('Show a darker version');
  await board.locator('.plan-board__ask').click();
  await expect(board.locator('.plan-board__status')).toContainText('Asked Margo for another take: Show a darker version');
  await expect.poll(async () => {
    const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as {
      questions: { key: string; status: string }[];
    };
    const conversation = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}/messages`, { headers: AUTH })).json()) as {
      messages: { author: string; body: string; questionKey: string | null }[];
    };
    const question = view.questions.find((candidate) => candidate.key === 'board-layout');
    return {
      status: question?.status,
      asked: conversation.messages.some((message) => message.author === 'owner' && message.questionKey === 'board-layout' && message.body.includes('darker')),
    };
  }).toEqual({ status: 'open', asked: true });
  // Margo answers the question in a turn; wait until she is free to approve.
  await expect.poll(async () => {
    const conversation = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}/messages`, { headers: AUTH })).json()) as { turn: { state: string } };
    return conversation.turn.state;
  }).toBe('idle');
  // One approval records the choice, note and its released heists.
  await board.locator('.plan-board__approve').click();
  await expect.poll(async () => {
    const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as {
      questions: { key: string; status: string; answer: { kind: string; optionId?: string } | null; note: string | null }[];
    };
    const build = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}/build`, { headers: AUTH })).json()) as {
      build: { approvals: { boardDecision?: { key: string; optionId: string; note: string | null; says: string } }[]; heists: { key: string; handover: string }[] };
    };
    const question = view.questions.find((candidate) => candidate.key === 'board-layout');
    return {
      status: question?.status,
      option: question?.answer?.kind === 'option' ? question.answer.optionId : null,
      note: question?.note,
      decision: build.build.approvals.at(-1)?.boardDecision,
      handed: build.build.heists.filter((heist) => heist.handover !== 'new').map((heist) => heist.key).sort(),
    };
  }).toEqual({
    status: 'answered', option: 'grid', note: 'Grid is easier for Sam.',
    decision: { key: 'board-layout', optionId: 'grid', note: 'Grid is easier for Sam.', says: 'A grid' },
    handed: ['barcode-scanning', 'shared-list'],
  });
  // The deck card moved on: it is answered, with the choice shown.
  await expect(page.locator('#plan-deck-layer .plan-deck__card[data-key="board-layout"] .plan-deck__gone')).toContainText('A grid');
});

/** Four options compared: their boxes, picture tops and the words on them. */
/** A close-up of one tall element: its pictures loaded and the sticky
 * chrome (command bar, strip, band heading) unstuck for the shot only, so
 * the bar is not stitched into the middle of the picture. */
async function closeUp(page: Page, target: Locator, path: string): Promise<void> {
  for (const stage of await target.locator('.plan-fig__stage').all()) await stage.scrollIntoViewIfNeeded();
  await expect.poll(() => target.locator('img.plan-fig__img').evaluateAll((nodes) => nodes.every((node) => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0))).toBe(true);
  const style = await page.addStyleTag({ content: '.command-bar, .board-nav, .board-band__head { position: static !important; }' });
  await settle(page);
  await target.screenshot({ path });
  await style.evaluate((node) => (node as HTMLElement).remove());
}

async function fourOptions(board: Locator): Promise<{ readonly columns: number[]; readonly optionTops: number[]; readonly pictureTops: number[]; readonly states: string[]; readonly larger: string[] }> {
  await expect(board.locator('.plan-board__option')).toHaveCount(4);
  // A board's pictures are fetched once on screen.
  for (const stage of await board.locator('.plan-fig__stage').all()) await stage.scrollIntoViewIfNeeded();
  await expect(board.locator('img.plan-fig__img')).toHaveCount(4);
  // Each picture loaded, so the rows have their final heights.
  await expect.poll(() => board.locator('img.plan-fig__img').evaluateAll((nodes) => nodes.every((node) => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0))).toBe(true);
  return board.evaluate((root) => {
    const options = [...root.querySelectorAll<HTMLElement>('.plan-board__option')];
    const topIn = (start: HTMLElement): number => {
      let top = 0;
      for (let node: HTMLElement | null = start; node !== null && node !== root; node = node.offsetParent as HTMLElement | null) top += node.offsetTop;
      return top;
    };
    return {
      // Layout boxes, not screen boxes: the deck card tilts as it lands.
      columns: options.map((option) => option.offsetWidth),
      optionTops: options.map(topIn),
      pictureTops: options.map((option) => topIn(option.querySelector<HTMLElement>('.plan-fig__stage')!)),
      states: options.map((option) => option.querySelector('.plan-board__state')?.textContent ?? ''),
      larger: options.map((option) => option.querySelector('.plan-board__larger')?.textContent ?? ''),
    };
  });
}

for (const size of [{ width: 1440, height: 900 }, { width: 2000, height: 1240 }]) {
  test(`desktop deck grows with the window for a board at ${size.width}x${size.height}: four columns side by side, pictures on one line, the pick marked Chosen and named on the button, light and dark`, async ({ page, request }, testInfo) => {
    await page.setViewportSize(size);
    await pair(page);
    const planId = await agreedPlan(page, request);
    await control(request, `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list&options=4`);
    await control(request, '/__plan-build-repo?name=pantry-pal');
    for (const dark of [false, true]) {
      if (dark) {
        await page.goto(`/plan/${planId}`);
        await page.locator('#theme-toggle').click();
        await expect(page.locator('html')).toHaveClass(/dark/u);
      }
      await page.goto(`/plan/${planId}?card=board-layout&board=1`);
      if (dark) await expect(page.locator('html')).toHaveClass(/dark/u);
      const board = page.locator('#plan-deck-layer .plan-board');
      const seen = await fourOptions(board);
      const where = `${size.width}x${size.height} ${dark ? 'dark' : 'light'} ${JSON.stringify(seen)}`;
      // Readable columns, wider than the old 230px; at least 300px on a wide window.
      for (const column of seen.columns) {
        expect(column, where).toBeGreaterThanOrEqual(size.width >= 2000 ? 300 : 280);
        expect(column, where).toBeLessThanOrEqual(445);
      }
      // Every picture on one line.
      expect(Math.max(...seen.pictureTops) - Math.min(...seen.pictureTops), where).toBeLessThanOrEqual(1);
      // How to choose is in sight, and the button names the pick.
      expect(seen.states, where).toEqual(['Chosen', 'Choose this', 'Choose this', 'Choose this']);
      expect(seen.larger, where).toEqual(Array(4).fill('See larger · 1 picture'));
      await expect(board.locator('.plan-board__approve')).toHaveText('Approve and build: A list');
      await board.locator('.plan-board__option[data-option="grid"] button.plan-board__pick').click();
      await expect(board.locator('.plan-board__option[data-option="grid"] .plan-board__state')).toHaveText('Chosen');
      await expect(board.locator('.plan-board__approve')).toHaveText('Approve and build: A grid');
      // The deck has no Wider: it is wide already.
      await expect(board.locator('.plan-board__wider')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath(`board-deck-${size.width}-${dark ? 'dark' : 'light'}.png`) });
    }
  });

  test(`FOR YOU: Wider opens the same board wide over BUILD at ${size.width}x${size.height}, and Escape or Close brings it back with focus on Wider, light and dark`, async ({ page, request }, testInfo) => {
    await page.setViewportSize(size);
    await pair(page);
    const planId = await agreedPlan(page, request);
    await control(request, `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list&options=4`);
    await control(request, '/__plan-build-repo?name=pantry-pal');
    await page.goto('/');
    await expect(page.locator('#board-view')).toBeVisible();
    await control(request, '/__pulse');
    const row = page.locator('#board-owner .board-owner__row--plan-board');
    await row.getByRole('button', { name: 'Review the board' }).click();
    const inline = row.locator('.plan-board');
    await expect(inline).toBeVisible();
    // The inline board keeps its width: four options sit four across when
    // each gets 220 px, else two rows of two, never three and a lone one
    // (it reads as a lesser option); in each row the pictures sit on one line.
    const before = await fourOptions(inline);
    const perRow = [...new Set(before.optionTops)].map((top) => before.optionTops.filter((other) => other === top).length);
    expect(perRow, JSON.stringify(before)).toEqual(perRow.length === 1 ? [4] : [2, 2]);
    for (const top of new Set(before.optionTops)) {
      const inRow = before.pictureTops.filter((_picture, index) => before.optionTops[index] === top);
      expect(Math.max(...inRow) - Math.min(...inRow), JSON.stringify(before)).toBeLessThanOrEqual(1);
    }
    await inline.locator('.plan-board__option[data-option="grid"] button.plan-board__pick').click();
    await inline.locator('.plan-board__note').fill('Grid for Sam.');
    await closeUp(page, inline, testInfo.outputPath(`board-inline-${size.width}-light.png`));
    for (const dark of [false, true]) {
      if (dark) {
        await page.locator('#theme-toggle').click();
        await expect(page.locator('html')).toHaveClass(/dark/u);
      }
      const wider = row.getByRole('button', { name: 'Wider' });
      await wider.click();
      const dialog = page.getByRole('dialog', { name: 'Choose an option on Pantry Pal' });
      await expect(dialog).toBeVisible();
      const wide = dialog.locator('.plan-board');
      // It opens at its top: the question in view, and the whole Approve
      // button with it, held at the dialog's foot while the board scrolls.
      await expect.poll(() => wide.locator('img.plan-fig__img').evaluateAll((nodes) => nodes.length === 4 && nodes.every((node) => (node as HTMLImageElement).complete && (node as HTMLImageElement).naturalWidth > 0))).toBe(true);
      await settle(page);
      // The scrim fades and the dialog pops in on CSS animations: jump them
      // to their end, as the transitions are, so the boxes and the shot are
      // the resting dialog.
      await page.evaluate(() => { for (const animation of document.getAnimations()) if (animation instanceof CSSAnimation && animation.effect?.getComputedTiming().iterations !== Infinity) animation.finish(); });
      const opened = await inView(dialog);
      expect(opened, `${size.width}x${size.height} ${dark ? 'dark' : 'light'} on open: ${JSON.stringify(opened)}`).toMatchObject({ heading: true, approve: true, tall: true });
      await page.screenshot({ path: testInfo.outputPath(`board-wide-open-${size.width}-${dark ? 'dark' : 'light'}.png`) });
      await dialog.locator('.gru-modal__body').evaluate((body) => { body.scrollTop = (body.scrollHeight - body.clientHeight) / 2; });
      const scrolled = await inView(dialog);
      expect(scrolled, `${size.width}x${size.height} ${dark ? 'dark' : 'light'} halfway: ${JSON.stringify(scrolled)}`).toMatchObject({ approve: true });
      const seen = await fourOptions(wide);
      const where = `${size.width}x${size.height} ${dark ? 'dark' : 'light'} ${JSON.stringify(seen)}`;
      for (const column of seen.columns) {
        expect(column, where).toBeGreaterThanOrEqual(size.width >= 2000 ? 300 : 280);
        expect(column, where).toBeLessThanOrEqual(445);
      }
      expect(Math.max(...seen.pictureTops) - Math.min(...seen.pictureTops), where).toBeLessThanOrEqual(1);
      // The same board: the pick and the note came with it.
      expect(seen.states, where).toEqual(['Choose this', 'Chosen', 'Choose this', 'Choose this']);
      await expect(wide.locator('.plan-board__note')).toHaveValue('Grid for Sam.');
      await expect(wide.locator('.plan-board__approve')).toHaveText('Approve and build: A grid');
      await expect(row.locator('.plan-board')).toHaveCount(0);
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath(`board-wide-${size.width}-${dark ? 'dark' : 'light'}.png`) });
      if (dark) await dialog.getByRole('button', { name: 'Close dialog' }).click();
      else await page.keyboard.press('Escape');
      await expect(dialog).toHaveCount(0);
      await expect(row.locator('.plan-board')).toBeVisible();
      await expect(wider).toBeFocused();
      await expect(row.locator('.plan-board__note')).toHaveValue('Grid for Sam.');
    }
    // A snapshot push re-renders BUILD under the open wide view: the dialog
    // stays with the pick, the note and the focus.
    await row.getByRole('button', { name: 'Wider' }).click();
    const dialog = page.getByRole('dialog', { name: 'Choose an option on Pantry Pal' });
    const note = dialog.locator('.plan-board__note');
    await note.focus();
    await control(request, '/__pulse');
    await expect(page.locator('#board-owner .board-owner__row--plan-board button.board-owner__plan-open')).toHaveText('Hide the board');
    await expect(dialog).toBeVisible();
    await expect(note).toBeFocused();
    await expect(note).toHaveValue('Grid for Sam.');
    await expect(dialog.locator('.plan-board__option[data-option="grid"] button.plan-board__pick')).toHaveAttribute('aria-checked', 'true');
    // Approve inside the wide view: it says "Choice approved" (caught as it
    // is written: the row may leave a moment later), the row leaves the
    // band, the dialog closes, and focus lands on a control in the band.
    await page.evaluate(() => {
      const seen: string[] = [];
      (window as unknown as { approveWords: string[] }).approveWords = seen;
      new MutationObserver(() => {
        const words = document.querySelector('.gru-modal .plan-board__approve')?.textContent;
        if (words !== undefined && words !== null && seen.at(-1) !== words) seen.push(words);
      }).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await dialog.locator('.plan-board__approve').click();
    await expect.poll(() => page.evaluate(() => (window as unknown as { approveWords: string[] }).approveWords)).toContain('Choice approved');
    await expect(page.locator('#board-owner .board-owner__row--plan-board')).toHaveCount(0);
    await expect(dialog).toHaveCount(0);
    const focused = await focusInBand(page);
    expect(focused, JSON.stringify(focused)).toMatchObject({ inBand: true, control: true });
    writeFileSync(testInfo.outputPath(`focus-after-wide-approve-${size.width}.json`), `${JSON.stringify(focused)}\n`);
    await settle(page);
    await page.screenshot({ path: testInfo.outputPath(`board-wide-approved-${size.width}-dark.png`) });
  });
}

/** What of the wide view's board shows inside its dialog and the window:
 * the question heading and the whole Approve button. */
async function inView(dialog: Locator): Promise<{ readonly heading: boolean; readonly approve: boolean; readonly tall: boolean; readonly scrollTop: number; readonly boxes: Record<string, number[]> }> {
  return dialog.evaluate((card) => {
    const bodyNode = card.querySelector<HTMLElement>('.gru-modal__body')!;
    const body = bodyNode.getBoundingClientRect();
    const top = Math.max(0, body.top);
    const bottom = Math.min(window.innerHeight, body.bottom);
    const box = (selector: string): DOMRect => card.querySelector(selector)!.getBoundingClientRect();
    const inside = (rect: DOMRect): boolean => rect.top >= top - 0.5 && rect.bottom <= bottom + 0.5;
    const heading = box('.plan-board__question');
    const approve = box('.plan-board__approve');
    return {
      heading: inside(heading),
      approve: inside(approve),
      tall: bodyNode.scrollHeight > bodyNode.clientHeight,
      scrollTop: Math.round(bodyNode.scrollTop),
      boxes: { body: [top, bottom], heading: [heading.top, heading.bottom], approve: [approve.top, approve.bottom] },
    };
  });
}

/** Where focus is after a board row left the band: a real control in it. */
async function focusInBand(page: Page): Promise<{ readonly tag: string | null; readonly inBand: boolean; readonly control: boolean; readonly words: string | null }> {
  return page.evaluate(() => {
    const active = document.activeElement as HTMLElement | null;
    return {
      tag: active?.tagName ?? null,
      inBand: active !== null && document.querySelector('#board-owner')!.contains(active),
      control: active?.matches('button, a[href], input, textarea, select') ?? false,
      words: active?.textContent?.trim().replace(/\s+/gu, ' ').slice(0, 60) ?? null,
    };
  });
}

test('FOR YOU: one board row from the metadata summary, lazy board on expand, approve from the inline board; dark and light differ', async ({ page, request }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const planId = await withBoard(page, request);
  await control(request, '/__plan-build-repo?name=pantry-pal');
  await page.goto('/');
  await expect(page.locator('#board-view')).toBeVisible();
  await control(request, '/__pulse');
  const row = page.locator('#board-owner .board-owner__row--plan-board');
  await expect(row).toHaveCount(1);
  await expect(row).toContainText('Choose an option on Pantry Pal: How should the pantry look?');
  await expect(row).toContainText('3 options · Recommended: A list');
  // The row says what this board does, as the board itself does: it releases two heists.
  await expect(row.locator('.board-owner__plan-consequence')).toHaveText('Pick one option, add a note if you like, then approve once to release the 2 heists it names.');
  await expect(row.locator('.board-owner__board-link')).toHaveAttribute('href', `/plan/${planId}?card=board-layout&board=1`);
  // Nothing of the board is loaded until the owner expands the row.
  await expect(row.locator('.plan-board')).toHaveCount(0);
  const requests: string[] = [];
  page.on('request', (request) => { if (request.url().includes(`/api/plans/${planId}`)) requests.push(request.url()); });
  await row.getByRole('button', { name: 'Review the board' }).click();
  const inline = page.locator('#board-owner .board-owner__row--plan-board .plan-board');
  await expect(inline).toBeVisible();
  await expect(inline.locator('.plan-board__recommend')).toContainText('Margo recommends: A list');
  // Three options sit three across while each gets 180px (Wider is there
  // for reading), never two and a lone one; here, at 1440, three across.
  const three = await inline.locator('.plan-board__option').evaluateAll((nodes) => nodes.map((node) => { const box = node.getBoundingClientRect(); return { top: Math.round(box.top), width: Math.round(box.width) }; }));
  expect(three).toHaveLength(3);
  expect(new Set(three.map((option) => option.top)).size, JSON.stringify(three)).toBe(1);
  expect(Math.min(...three.map((option) => option.width)), JSON.stringify(three)).toBeGreaterThanOrEqual(180);
  await closeUp(page, inline, testInfo.outputPath('board-inline-three-1440-light.png'));
  expect(requests.some((url) => url.endsWith(`/api/plans/${planId}`))).toBe(true);
  expect(requests.some((url) => url.endsWith(`/api/plans/${planId}/build`))).toBe(true);
  // Light and dark both draw the board with different tokens.
  const lightBackground = await inline.evaluate((node) => getComputedStyle(node).backgroundColor);
  await page.locator('#theme-toggle').click();
  await expect(page.locator('html')).toHaveClass(/dark/u);
  const darkBackground = await inline.evaluate((node) => getComputedStyle(node).backgroundColor);
  expect(darkBackground).not.toBe(lightBackground);
  // Pick one and approve from FOR YOU with the same component and route.
  await inline.locator('.plan-board__option[data-option="scan"] button.plan-board__pick').click();
  await inline.locator('.plan-board__note').fill('Camera first for shopping.');
  await inline.locator('.plan-board__approve').click();
  await expect.poll(async () => {
    const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as {
      questions: { key: string; status: string; answer: { kind: string; optionId?: string } | null; note: string | null }[];
    };
    const build = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}/build`, { headers: AUTH })).json()) as {
      build: { approvals: { boardDecision?: { optionId: string } }[] };
    };
    const question = view.questions.find((candidate) => candidate.key === 'board-layout');
    return {
      status: question?.status,
      option: question?.answer?.kind === 'option' ? question.answer.optionId : null,
      note: question?.note,
      approved: build.build.approvals.at(-1)?.boardDecision?.optionId,
    };
  }).toEqual({ status: 'answered', option: 'scan', note: 'Camera first for shopping.', approved: 'scan' });
  // The refreshed snapshot replaces the board row as the plan's build moves on.
  await expect(page.locator('#board-owner .board-owner__row--plan-board')).toHaveCount(0);
  // Focus was on Approve, in the row that left: it lands on a control in the band.
  const focused = await focusInBand(page);
  expect(focused, JSON.stringify(focused)).toMatchObject({ inBand: true, control: true });
});

test('FOR YOU: a board that releases no heist says the choice is recorded and nothing starts, as the board under it says', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const planId = await agreedPlan(page, request);
  await control(request, `/__plan-board?plan=${planId}&key=board-layout&releases=`);
  await control(request, '/__plan-build-repo?name=pantry-pal');
  await page.goto('/');
  await expect(page.locator('#board-view')).toBeVisible();
  await control(request, '/__pulse');
  const row = page.locator('#board-owner .board-owner__row--plan-board');
  await expect(row).toHaveCount(1);
  await expect(row.locator('.board-owner__plan-consequence')).toHaveText('Pick one option, add a note if you like, then approve it. Your choice is recorded; nothing starts.');
  await row.getByRole('button', { name: 'Review the board' }).click();
  await expect(row.locator('.plan-board__releases')).toHaveText('This board records your choice; it releases no heists. Build in pantry-pal.');
});

test('deck keys from the initially focused card never answer a board; the keys hint says so and Escape closes the deck', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const planId = await withBoard(page, request);
  await control(request, '/__plan-build-repo?name=pantry-pal');
  await page.goto(`/plan/${planId}?card=board-layout&board=1`);
  const board = page.locator('#plan-deck-layer .plan-board');
  await expect(board).toBeVisible();
  const card = page.locator('#plan-deck-layer .plan-deck__card');
  await expect(card).toBeFocused();
  await expect(page.locator('#plan-deck-layer .plan-deck__keys')).toHaveText('Keys: the board has its own controls · Escape closes the deck');
  for (const key of ['Enter', '1', '2', 'm', 'M', 'c', 'C']) await page.keyboard.press(key);
  await page.waitForTimeout(250);
  const afterKeys = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as {
    questions: { key: string; status: string; answer: unknown }[];
  };
  expect(afterKeys.questions.find((question) => question.key === 'board-layout')).toMatchObject({ status: 'open', answer: null });
  const conversation = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}/messages`, { headers: AUTH })).json()) as {
    messages: { author: string; questionKey: string | null }[];
  };
  expect(conversation.messages.filter((message) => message.author === 'owner' && message.questionKey === 'board-layout')).toEqual([]);
  await expect(board.locator('.plan-board__option[data-option="list"] button.plan-board__pick')).toHaveAttribute('aria-checked', 'true');
  await page.keyboard.press('Escape');
  await expect(page.locator('#plan-deck-layer')).toBeHidden();
});

test('FOR YOU inline board keeps focus and draft on pushes, refetches a reword after Ask, and refreshes the newest card after a stale-card refusal', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const planId = await withBoard(page, request);
  await control(request, '/__plan-build-repo?name=pantry-pal');
  await page.goto('/');
  await expect(page.locator('#board-view')).toBeVisible();
  await control(request, '/__pulse');
  const row = page.locator('#board-owner .board-owner__row--plan-board');
  await expect(row).toHaveCount(1);
  await row.getByRole('button', { name: 'Review the board' }).click();
  let board = page.locator('#board-owner .board-owner__row--plan-board .plan-board');
  await expect(board).toBeVisible();
  // Focus and draft survive a live snapshot push while typing.
  const note = board.locator('.plan-board__note');
  await note.fill('Keep this note.');
  await note.focus();
  await expect(note).toBeFocused();
  await control(request, '/__pulse');
  await expect(note).toBeFocused();
  await expect(note).toHaveValue('Keep this note.');
  await board.locator('.plan-board__option[data-option="grid"] button.plan-board__pick').click();
  // Ask sends the message; then Margo's card is reworded and the row refetches it.
  await board.locator('.plan-board__ask-box').fill('Show a darker version');
  await board.locator('.plan-board__ask').click();
  await expect.poll(async () => {
    const conversation = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}/messages`, { headers: AUTH })).json()) as {
      messages: { author: string; questionKey: string | null; body: string }[];
    };
    return conversation.messages.some((message) => message.author === 'owner' && message.questionKey === 'board-layout' && message.body.includes('darker'));
  }).toBe(true);
  await control(request, `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list,barcode-scanning&question=${encodeURIComponent('How should the pantry look? (take 2)')}`);
  await control(request, '/__pulse');
  board = page.locator('#board-owner .board-owner__row--plan-board .plan-board');
  await expect(board.locator('.plan-board__question')).toHaveText('How should the pantry look? (take 2)');
  await expect(board.locator('.plan-board__note')).toHaveValue('Keep this note.');
  await expect(board.locator('.plan-board__option[data-option="grid"] button.plan-board__pick')).toHaveAttribute('aria-checked', 'true');
  // Wait for Margo's turn to end (the inline board disables Approve while she works).
  await expect.poll(async () => {
    const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as { turn: { state: string } };
    return view.turn.state;
  }, { timeout: 5000 }).toBe('idle');
  await expect(board.locator('.plan-board__approve')).not.toHaveAttribute('aria-disabled', 'true');
  // Reword again without a snapshot: the old card's Approve is refused with
  // question_changed, the row refreshes to the newest card, keeps the note
  // and shows the route's words; the retry then succeeds.
  const loads: string[] = [];
  page.on('request', (request) => { if (request.url().endsWith(`/api/plans/${planId}`)) loads.push(request.url()); });
  // GC pushes the board when a plan changes: held here, so the card shown
  // is the old one when Approve is pressed.
  await control(request, '/__hold-plan-push?on=1');
  await control(request, `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list,barcode-scanning&question=${encodeURIComponent('How should the pantry look? (take 3)')}`);
  await board.locator('.plan-board__option[data-option="grid"] button.plan-board__pick').click();
  await board.locator('.plan-board__approve').click();
  board = page.locator('#board-owner .board-owner__row--plan-board .plan-board');
  await expect(board.locator('.plan-board__question')).toHaveText('How should the pantry look? (take 3)');
  await expect(board.locator('.plan-board__error')).toContainText('is not the card that was shown');
  await expect(board.locator('.plan-board__note')).toHaveValue('Keep this note.');
  await expect(board.locator('.plan-board__option[data-option="grid"] button.plan-board__pick')).toHaveAttribute('aria-checked', 'true');
  expect(loads.length).toBeGreaterThan(0);
  await control(request, '/__hold-plan-push?on=0');
  await board.locator('.plan-board__approve').click();
  await expect.poll(async () => {
    const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as {
      questions: { key: string; status: string; answer: { kind: string; optionId?: string } | null; note: string | null }[];
    };
    const build = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}/build`, { headers: AUTH })).json()) as {
      build: { approvals: { boardDecision?: { optionId: string; note: string | null } }[] };
    };
    const question = view.questions.find((candidate) => candidate.key === 'board-layout');
    return {
      status: question?.status,
      option: question?.answer?.kind === 'option' ? question.answer.optionId : null,
      note: question?.note,
      approved: build.build.approvals.at(-1)?.boardDecision?.optionId,
    };
  }).toEqual({ status: 'answered', option: 'grid', note: 'Keep this note.', approved: 'grid' });
});

test('read-only boards: an answered board, an archived plan and an older Blueprint revision show what was chosen with no Approve', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const planId = await withBoard(page, request);
  await control(request, '/__plan-build-repo?name=pantry-pal');
  // Answer the board separately through the route: the board shows the choice read-only.
  const answered = await request.post(`${MOCK_BASE}/api/plans/${planId}/questions/board-layout/answer`, {
    headers: AUTH, data: { answer: { kind: 'option', optionId: 'grid' }, note: 'Separate answer.', cardRevision: 1 },
  });
  expect(answered.status()).toBe(200);
  await page.goto(`/plan/${planId}?card=board-layout&board=1`);
  let board = page.locator('#plan-deck-layer .plan-board');
  await expect(board).toBeVisible();
  await expect(board.locator('.plan-board__wait')).toHaveText('This board was answered: A grid.');
  await expect(board.locator('.plan-board__status')).toHaveText('Chosen: A grid.');
  await expect(board.locator('.plan-board__note')).toHaveValue('Separate answer.');
  expect(await board.locator('.plan-board__note').evaluate((node: HTMLTextAreaElement) => node.readOnly)).toBe(true);
  await expect(board.locator('.plan-board__approve')).toHaveAttribute('aria-disabled', 'true');
  await expect(board.locator('.plan-board__option[data-option="grid"] button.plan-board__pick')).toHaveAttribute('aria-checked', 'true');
  await board.locator('.plan-board__history-btn').click();
  await expect(board.locator('.plan-board__history-item').first()).toContainText('Margo published');
  await page.keyboard.press('Escape');
  await expect(page.locator('#plan-deck-layer')).toBeHidden();
  // Archiving the plan keeps its decided board reachable read-only from the Plan room.
  const archive = await request.post(`${MOCK_BASE}/api/plans/${planId}/archive`, { headers: AUTH });
  expect(archive.status()).toBe(200);
  await page.goto(`/plan/${planId}`);
  // What was decided is the Decisions chapter (owner ruling 2026-12-19, look C).
  await page.locator('#plan-tab-decisions').click();
  const reopen = page.locator('[data-block="decisions"] .plan-bp__dec-board');
  await expect(reopen).toHaveText('Open board');
  await reopen.click();
  board = page.locator('#plan-deck-layer .plan-board');
  await expect(board).toBeVisible();
  await expect(board.locator('.plan-board__wait')).toContainText('This plan is archived');
  await expect(board.locator('.plan-board__approve')).toHaveAttribute('aria-disabled', 'true');
  await expect(board.locator('.plan-board__status')).toHaveText('Chosen: A grid.');
  await page.keyboard.press('Escape');
  // An older Blueprint revision makes an open board read-only, with the route's words.
  const otherPlan = await withBoard(page, request);
  await control(request, '/__plan-build-repo?name=pantry-pal');
  await page.goto(`/plan/${otherPlan}?card=board-layout&board=1`);
  board = page.locator('#plan-deck-layer .plan-board');
  await expect(board).toBeVisible();
  await expect(board.locator('.plan-board__approve')).not.toHaveAttribute('aria-disabled', 'true');
  await page.locator('#plan-doc-body').evaluate((node) => node.dispatchEvent(new CustomEvent('plan-blueprint-shown', { bubbles: true, detail: 1 })));
  await expect(board.locator('.plan-board__wait')).toContainText('older Blueprint version');
  await expect(board.locator('.plan-board__approve')).toHaveAttribute('aria-disabled', 'true');
  await page.locator('#plan-doc-body').evaluate((node) => node.dispatchEvent(new CustomEvent('plan-blueprint-shown', { bubbles: true, detail: null })));
  await expect(board.locator('.plan-board__approve')).not.toHaveAttribute('aria-disabled', 'true');
});

test('several boards open: the third is reached and approved first with the dots alone, then the deck goes round to the ones skipped', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const planId = await agreedPlan(page, request);
  await control(request, '/__plan-build-repo?name=pantry-pal');
  // Boards that share no heists: none waits for another.
  await control(request, `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list`);
  await control(request, `/__plan-board?plan=${planId}&key=board-color&releases=&question=Which%20color%3F`);
  await control(request, `/__plan-board?plan=${planId}&key=board-type&releases=&question=Which%20type%3F`);
  await page.goto(`/plan/${planId}?card=board-layout&board=1`);
  const layer = page.locator('#plan-deck-layer');
  const card = layer.locator('.plan-deck__card');
  const place = layer.locator('.plan-deck__head .lbl').first();
  const dots = layer.locator('.plan-deck__dot');
  await expect(place).toHaveText('Question 1 of 3');
  await expect(dots).toHaveCount(3);
  await layer.locator('.plan-board__note').fill('Easier for Sam.');
  await layer.locator('.plan-board__ask-box').fill('A darker one');

  await layer.getByRole('button', { name: 'Question 3 of 3: Which type? Waiting.', exact: true }).click();
  await expect(card).toHaveAttribute('data-key', 'board-type');
  await expect(card).toBeFocused();
  await expect(place).toHaveText('Question 3 of 3');
  await expect(dots.nth(2)).toHaveAttribute('aria-current', 'step');
  await expect(layer.locator('[aria-current="step"]')).toHaveCount(1);
  await layer.locator('.plan-board__approve').click();
  await expect(layer.locator('.plan-deck__gone')).toHaveText('You chose: A list.');
  await expect(dots.nth(2)).toHaveAccessibleName('Question 3 of 3: Which type? Answered.');

  // On from the third: round to the first, as it was left.
  await layer.getByRole('button', { name: 'Next card' }).click();
  await expect(card).toHaveAttribute('data-key', 'board-layout');
  // Pressed at the foot of a tall board: the next one starts at its question.
  await expect(place).toBeInViewport();
  await expect(layer.locator('.plan-board__note')).toHaveValue('Easier for Sam.');
  await expect(layer.locator('.plan-board__ask-box')).toHaveValue('A darker one');
  // The keyboard moves too, and an approved board opens to read only.
  await layer.getByRole('button', { name: 'Next question' }).press('Enter');
  await expect(card).toHaveAttribute('data-key', 'board-color');
  await expect(card).toBeFocused();
  await dots.nth(2).click();
  await expect(place).toHaveText('Question 3 of 3 · Answered');
  await expect(layer.locator('.plan-board__approve')).toHaveAttribute('aria-disabled', 'true');
  await expect(layer.getByRole('button', { name: 'Park it' })).toHaveCount(0);
  const open = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as { questions: { key: string; status: string; parkedAt: string | null }[] };
  expect(open.questions.filter((question) => question.key.startsWith('board-')).map((question) => [question.key, question.status, question.parkedAt])).toEqual([
    ['board-layout', 'open', null], ['board-color', 'open', null], ['board-type', 'answered', null],
  ]);
});

/** Each question of the plan as the server holds it: its status, and whether it is parked. */
async function onRecord(request: APIRequestContext, planId: string): Promise<Record<string, string>> {
  const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as { questions: { key: string; status: string; parkedAt: string | null }[] };
  return Object.fromEntries(view.questions.map((question) => [question.key, question.parkedAt === null ? question.status : 'parked']));
}

/** Hold Enter down as a keyboard does: one press, then repeats. */
async function holdEnter(page: Page): Promise<void> {
  await page.keyboard.down('Enter');
  for (let index = 0; index < 8; index += 1) {
    await page.waitForTimeout(40);
    await page.keyboard.down('Enter');
  }
  await page.keyboard.up('Enter');
}

for (const motion of ['reduce', 'no-preference'] as const) {
  test(`Enter pressed again or held to go on answers nothing; a number key, then Enter, locks it in (motion: ${motion})`, async ({ page, request }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.emulateMedia({ reducedMotion: motion });
    await pair(page);
    await page.goto('/plan');
    if (!(await page.locator('#plan-new-name').isVisible())) await page.locator('#plan-new').click();
    await page.locator('#plan-new-name').fill('Pantry Pal');
    await page.locator('#plan-new-start').click();
    await expect(page).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
    const planId = new URL(page.url()).pathname.split('/').at(-1)!;
    await say(page, request, planId, 'A household app that knows what is in the pantry.', 1);
    const waiting = { 'data-storage': 'open', 'sign-in': 'open' };
    expect(await onRecord(request, planId)).toEqual(waiting);
    await page.goto(`/plan/${planId}?deck=1`);
    const layer = page.locator('#plan-deck-layer');
    const card = layer.locator('.plan-deck__card');
    const said = layer.locator('.plan-deck__live');
    const next = layer.getByRole('button', { name: 'Next question' });
    const previous = layer.getByRole('button', { name: 'Previous question' });
    await expect(card).toHaveAttribute('data-key', 'data-storage');

    await next.focus();
    await page.keyboard.press('Enter');
    await expect(card).toHaveAttribute('data-key', 'sign-in');
    await expect(card).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(said).toHaveText('Not locked in. Choose with a number key, then Enter locks it in.');
    await holdEnter(page);
    await previous.focus();
    await holdEnter(page);
    await expect(card).toHaveAttribute('data-key', 'data-storage');
    await layer.locator('.plan-deck__dot').nth(1).focus();
    await page.keyboard.press('Space');
    await expect(card).toHaveAttribute('data-key', 'sign-in');
    await page.keyboard.press('Enter');
    // Long enough for an answer on its way to land.
    await page.waitForTimeout(800);
    expect(await onRecord(request, planId)).toEqual(waiting);

    // The keyboard still locks it in; held, it goes no further than that card.
    await page.keyboard.press('1');
    await holdEnter(page);
    await expect(card).toHaveAttribute('data-key', 'data-storage');
    await page.waitForTimeout(800);
    expect(await onRecord(request, planId)).toEqual({ 'data-storage': 'open', 'sign-in': 'answered' });
    // Reached by a mouse click, a card takes Enter as usual.
    await layer.locator('.plan-deck__dot').nth(1).click();
    await layer.locator('.plan-deck__dot').nth(0).click();
    await page.keyboard.press('Enter');
    await expect.poll(() => onRecord(request, planId)).toEqual({ 'data-storage': 'answered', 'sign-in': 'answered' });
  });
}

test('a conflict card reached with the keyboard: Enter again answers nothing, Tab to a choice and Enter locks it in', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const planId = await withBoard(page, request);
  await control(request, `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add&recommendation=Typing%20is%20enough.`);
  await page.goto(`/plan/${planId}?card=board-layout&board=1`);
  const layer = page.locator('#plan-deck-layer');
  const card = layer.locator('.plan-deck__card');
  await layer.getByRole('button', { name: 'Next question' }).focus();
  await page.keyboard.press('Enter');
  await expect(card).toHaveAttribute('data-key', 'conflict-r3');
  await page.keyboard.press('Enter');
  await holdEnter(page);
  await page.waitForTimeout(800);
  expect((await onRecord(request, planId))['conflict-r3']).toBe('open');
  await expect(layer.locator('.plan-deck__keys')).toContainText('choose with a number key, then Enter locks it in');
  const tile = layer.locator('.plan-deck__tile').first();
  for (let index = 0; index < 8 && !(await tile.evaluate((node) => node === document.activeElement)); index += 1) await page.keyboard.press('Tab');
  await expect(tile).toBeFocused();
  await page.keyboard.press('Space');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await onRecord(request, planId))['conflict-r3']).toBe('answered');
});

test('from the middle, Park it goes on to the next board; nothing moves while an approval is out, also after another take was asked', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pair(page);
  const planId = await agreedPlan(page, request);
  await control(request, '/__plan-build-repo?name=pantry-pal');
  for (const key of ['one', 'two', 'three', 'four']) {
    await control(request, `/__plan-board?plan=${planId}&key=board-${key}&releases=&question=Which%20${key}%3F`);
  }
  await page.goto(`/plan/${planId}?card=board-one&board=1`);
  const layer = page.locator('#plan-deck-layer');
  const card = layer.locator('.plan-deck__card');
  const dots = layer.locator('.plan-deck__dot');
  await expect(dots).toHaveCount(4);
  await dots.nth(1).click();
  await layer.getByRole('button', { name: 'Park it' }).click();
  await expect(layer.locator('.plan-deck__dot--parked')).toHaveCount(1);
  await expect(card).toHaveAttribute('data-key', 'board-three');

  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/api/plans/*/build/approve', async (route) => { await held; await route.continue(); });
  await layer.locator('.plan-board__approve').click();
  await expect(layer.locator('.plan-board__approve')).toHaveText('Approving…');
  await layer.locator('.plan-board__ask-box').fill('A darker one');
  const asked = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith(`/api/plans/${planId}/messages`));
  await layer.locator('.plan-board__ask').click();
  await asked;
  await expect(layer.locator('.plan-board__ask-box')).toHaveValue('');
  await expect(dots.first()).toHaveAttribute('aria-disabled', 'true');
  await dots.first().click({ force: true });
  await expect(card).toHaveAttribute('data-key', 'board-three');
  release();
  await expect(dots.first()).toHaveAttribute('aria-disabled', 'false');
});

test('Tab from the card goes to its first control, and round the deck without leaving it: open cards with and without a picture or a clip, a board, and a conflict card with its proof closed and open', async ({ page, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await pair(page);
  const planId = await withBoard(page, request);
  await control(request, '/__plan-pictures-media');
  // A proof long enough to scroll: Chromium stops on such text by itself.
  const proof = encodeURIComponent(Array.from({ length: 60 }, (_, line) => `src/pantry.ts:${line} · QR codes only`).join('\n'));
  await control(request, `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add&recommendation=Typing%20is%20enough.&proof=${proof}`);
  // Three open cards beside them: plain, with a picture of the board's, with a clip.
  await page.route(`**/api/plans/${planId}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const view = (await response.json()) as { questions: Record<string, unknown>[] };
    const from = view.questions.find((question) => question['key'] === 'board-layout')!;
    const pictures = (from['card'] as { options: { pictures: string[] }[] }).options[0]!.pictures;
    const card = { kind: 'open', question: 'Is there anything it must never do?', context: 'One line is enough.', tag: null, options: [], recommendedOption: null, recommendation: null, keep: null };
    return route.fulfill({ response, json: { ...view, questions: [
      ...view.questions, { ...from, key: 'open-plain', seq: 101, card }, { ...from, key: 'open-pictured', seq: 102, card: { ...card, pictures } },
      { ...from, key: 'open-clip', seq: 103, card: { ...card, pictures: ['walk@1'] } },
    ] } });
  });
  const sent: unknown[] = [];
  await page.route(`**/api/plans/${planId}/questions/*/answer`, async (route) => {
    sent.push([route.request().url().split('/').at(-2), route.request().postDataJSON()]);
    await route.fulfill({ status: 409, json: { error: 'not in this test', code: 'question_closed' } });
  });
  await page.goto(`/plan/${planId}?card=board-layout&board=1`);
  const layer = page.locator('#plan-deck-layer');
  const card = layer.locator('.plan-deck__card');
  const dots = layer.locator('.plan-deck__dot');
  const keys = layer.locator('.plan-deck__keys');
  await expect(dots).toHaveCount(6);
  /** Open a card by its dot. */
  const open = async (key: string): Promise<void> => {
    const count = await dots.count();
    for (let index = 0; index < count && (await card.getAttribute('data-key')) !== key; index += 1) await dots.nth(index).click();
    await expect(card).toHaveAttribute('data-key', key);
  };
  /** Where the focus is: in the deck or not, on the card or not, and which control. */
  const focus = (): Promise<{ deck: boolean; card: boolean; at: string }> => page.evaluate(() => {
    const active = document.activeElement as HTMLElement;
    const all = [...document.querySelectorAll('.plan-deck *')];
    return { deck: active.closest('.plan-deck') !== null, card: active.closest('.plan-deck__card') !== null, at: `${all.indexOf(active)} ${active.className}` };
  });
  /** From the card, press `key` until the first stop comes round again. */
  const round = async (key: 'Tab' | 'Shift+Tab'): Promise<string[]> => {
    await card.focus();
    const stops: string[] = [];
    for (let index = 0; index < 60; index += 1) {
      await page.keyboard.press(key);
      const now = await focus();
      expect(now.deck, `${key} ${index}: ${now.at}`).toBe(true);
      if (index === 0) expect(now.card, `the first ${key}`).toBe(key === 'Tab');
      // A player's own buttons are stops inside it: one control here.
      if (now.at.includes('plan-fig__video') && stops.at(-1) === now.at) continue;
      if (stops[0] === now.at) return stops;
      expect(stops, `${key} ${index}`).not.toContain(now.at);
      stops.push(now.at);
    }
    throw new Error(`${key} never came round: ${stops.join(', ')}`);
  };
  const bothWays = async (label: string): Promise<string[]> => {
    const forward = await round('Tab');
    const order = forward.map((stop) => Number(stop.split(' ')[0]));
    // One round in the page's own order, from the card's first control.
    const cut = order.indexOf(Math.min(...order));
    expect([...order.slice(cut), ...order.slice(0, cut)], label).toEqual([...order].sort((a, b) => a - b));
    expect([...(await round('Shift+Tab'))].reverse(), label).toEqual(forward);
    return forward;
  };
  for (const key of ['board-layout', 'open-plain', 'open-pictured']) {
    await open(key);
    await bothWays(key);
  }
  await open('open-clip');
  await expect(layer.locator('.plan-deck__card video')).toBeVisible();
  const clip = await bothWays('open-clip');
  expect(clip[0]).toContain('plan-fig__video');
  expect(clip.some((stop) => stop.includes('plan-deck__btn--lock'))).toBe(true);
  await open('conflict-r3');
  const summary = layer.locator('.plan-deck__proof summary');
  const closed = await bothWays('conflict, proof closed');
  await summary.click();
  await expect(layer.locator('.plan-deck__proof-text')).toBeVisible();
  const opened = await bothWays('conflict, proof open');
  expect(closed.some((stop) => stop.includes('plan-deck__btn--lock'))).toBe(true);
  // Open, the scrolling text is one stop more, right before Lock it in.
  expect(opened).toHaveLength(closed.length + 1);
  expect(opened[opened.findIndex((stop) => stop.includes('plan-deck__btn--lock')) - 1]).toContain('plan-deck__proof-text');

  // As the line and the announcement say: Tab to the answer, then Ctrl+Enter.
  const answer = layer.locator('.plan-deck__words textarea');
  for (const key of ['open-plain', 'open-pictured']) {
    // Reached with the keyboard, from the board.
    await open(key);
    const index = await dots.evaluateAll((all) => all.findIndex((node) => node.getAttribute('aria-current') === 'step'));
    await open('board-layout');
    await dots.nth(index).focus();
    await page.keyboard.press('Enter');
    await expect(card).toHaveAttribute('data-key', key);
    await expect(card).toBeFocused();
    await expect(keys).toContainText('Tab to your answer, then Ctrl or Cmd+Enter locks it in');
    await page.keyboard.press('Enter');
    await expect(layer.locator('.plan-deck__live')).toHaveText('Not locked in. Tab to your answer, then Ctrl or Cmd+Enter locks it in.');
    await page.keyboard.press('Tab');
    if (key === 'open-plain') await expect(answer).toBeFocused();
    for (let press = 0; press < 6 && !(await answer.evaluate((node) => node === document.activeElement)); press += 1) await page.keyboard.press('Tab');
    await expect(answer).toBeFocused();
    await page.keyboard.type(`No ads, ${key}.`);
    await page.keyboard.press('Control+Enter');
    await expect.poll(() => sent.at(-1)).toMatchObject([key, { answer: { kind: 'text', text: `No ads, ${key}.` } }]);
    await expect(dots.first()).toHaveAttribute('aria-disabled', 'false');
  }
});

/** The plan as the page reads it, with plain questions added up to `count`. */
async function manyQuestions(page: Page, planId: string, count: number): Promise<void> {
  await page.route(`**/api/plans/${planId}`, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    const response = await route.fetch();
    const view = (await response.json()) as { questions: Record<string, unknown>[] };
    const from = view.questions.find((question) => question['key'] === 'board-layout')!;
    const card = from['card'] as Record<string, unknown>;
    const { board: _board, ...plain } = card;
    const more = Array.from({ length: count - 1 }, (_, index) => ({
      ...from, key: `more-${index}`, seq: 100 + index, card: { ...plain, question: `Question of the pantry, number ${index + 2}?` },
    }));
    return route.fulfill({ response, json: { ...view, questions: [...view.questions, ...more] } });
  });
}

test('fourteen questions: every dot can be pressed and nothing overflows, on a phone with 44px dots and at 200% text, light and dark', async ({ page, request }, testInfo) => {
  await pair(page);
  const planId = await withBoard(page, request);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await manyQuestions(page, planId, 14);
  const layer = page.locator('#plan-deck-layer');
  const dots = layer.locator('.plan-deck__dot');
  for (const size of [{ width: 1440, height: 900, hit: 24 }, { width: 720, height: 450, hit: 24 }, { width: 390, height: 844, hit: 44 }, { width: 320, height: 640, hit: 44 }]) {
    await page.setViewportSize(size);
    await page.goto(`/plan/${planId}?card=board-layout&board=1`);
    await expect(dots).toHaveCount(14);
    await dots.nth(13).click();
    await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Question 14 of 14');
    await dots.nth(0).click();
    await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Question 1 of 14');
    for (const large of [false, true]) {
      await page.evaluate((on) => { document.documentElement.style.fontSize = on ? '200%' : ''; }, large);
      const boxes = await layer.locator('.plan-deck__dot, .plan-deck__step').evaluateAll((nodes) => nodes.map((node) => {
        const box = node.getBoundingClientRect();
        return { left: box.left, right: box.right, width: box.width, height: box.height };
      }));
      for (const box of boxes) {
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(size.hit);
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(size.width);
      }
      expect(await layer.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
      // No scrollbar of their own.
      expect(await layer.locator('.plan-deck__nav').evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThanOrEqual(1);
    }
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    await settle(page);
    for (const dark of [false, true]) {
      await page.evaluate((on) => { document.documentElement.classList.toggle('dark', on); }, dark);
      await settle(page);
      await page.screenshot({ path: testInfo.outputPath(`deck-14-${size.width}-${dark ? 'dark' : 'light'}.png`) });
    }
  }
});

test.describe('on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test('stacked board with flip, full-size viewer with reactions and pins, dark, 200% text and reduced motion without sideways overflow', async ({ page, request }) => {
    await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'dark' });
    await pair(page);
    await page.locator('#theme-toggle').click();
    await expect(page.locator('html')).toHaveClass(/dark/u);
    const planId = await withBoard(page, request);
    await control(request, '/__plan-build-repo?name=pantry-pal');
    await page.goto(`/plan/${planId}?card=board-layout&board=1`);
    const board = page.locator('#plan-deck-layer .plan-board');
    await expect(board).toBeVisible();
    // CSS stacks the options on a phone; the flip shows one at a time.
    const options = board.locator('.plan-board__option');
    await expect(board.locator('.plan-board__flip')).toBeVisible();
    await expect(options.nth(0)).toBeVisible();
    await expect(options.nth(1)).toBeHidden();
    const flipStatus = board.locator('.plan-board__flip-status');
    await expect(flipStatus).toHaveText('Option 1 of 3: A list · selected');
    await board.locator('.plan-board__flip-btn', { hasText: 'Next' }).click();
    await expect(options.nth(1)).toBeVisible();
    await expect(options.nth(0)).toBeHidden();
    await expect(flipStatus).toHaveText('Option 2 of 3: A grid');
    // Selecting the shown option is a tap on it.
    await options.nth(1).locator('button.plan-board__pick').click();
    await expect(options.nth(1).locator('button.plan-board__pick')).toHaveAttribute('aria-checked', 'true');
    await expect(flipStatus).toHaveText('Option 2 of 3: A grid · selected');
    // The full-size viewer is the existing modal, with board-place reactions and pins.
    await options.nth(1).getByRole('button', { name: 'See larger: A grid, 1 picture' }).click();
    const dialog = page.getByRole('dialog', { name: 'A grid' });
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('img.plan-fig__img')).toHaveAttribute('alt', 'The pantry as tiles');
    await expect(dialog.getByRole('button', { name: 'Yes, like this' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Not this' })).toBeVisible();
    await expect(dialog.getByRole('button', { name: 'Change this part' })).toBeVisible();
    // A pin on a board picture goes into the owner's notes tray.
    await dialog.getByRole('button', { name: 'Change this part' }).click();
    const stage = dialog.locator('.plan-fig__stage--pinning');
    await expect(stage).toBeVisible();
    await stage.click({ position: { x: 60, y: 120 } });
    await dialog.locator('.plan-fig__react-pin-input').fill('Make this card bigger');
    await dialog.getByRole('button', { name: 'Add to your notes' }).click();
    await expect(dialog.locator('.plan-fig__react-status')).toHaveText('Added to your notes under the Blueprint.');
    await expect.poll(async () => {
      const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as {
        notes: { on: { part: string; key: string; picture?: { version: number; reaction: string; spot: { number: number } | null } } }[];
      };
      return view.notes.some((note) => note.on.part === 'picture' && note.on.key === 'board-grid' && note.on.picture?.spot?.number === 1);
    }).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    // Reduced motion: transitions are off.
    const transition = await board.locator('.plan-board__pick').first().evaluate((node) => getComputedStyle(node).transitionDuration);
    expect(transition).toBe('0s');
    // Forced colors: the board's controls stay bordered and visible on system colors.
    await page.emulateMedia({ forcedColors: 'active', reducedMotion: 'reduce', colorScheme: 'dark' });
    const forced = await board.locator('.plan-board__approve').evaluate((node) => {
      const style = getComputedStyle(node);
      return { border: style.borderTopStyle, display: style.display };
    });
    expect(forced.border).not.toBe('none');
    expect(forced.display).not.toBe('none');
    await expect(board).toBeVisible();
    // 200% text: the board scales and never overflows sideways.
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await expect(board).toBeVisible();
    const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: window.innerWidth }));
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1);
    const cardOverflow = await board.evaluate((node) => ({ scroll: node.scrollWidth, width: node.clientWidth }));
    expect(cardOverflow.scroll).toBeLessThanOrEqual(cardOverflow.width + 1);
  });

  test('FOR YOU inline board on a phone has a 44px link target, stacks its options and flips without sideways overflow', async ({ page, request }) => {
    await pair(page);
    await withBoard(page, request);
    await control(request, '/__plan-build-repo?name=pantry-pal');
    await page.goto('/');
    await expect(page.locator('#board-view')).toBeVisible();
    await control(request, '/__pulse');
    const row = page.locator('#board-owner .board-owner__row--plan-board');
    await expect(row).toHaveCount(1);
    const link = row.locator('.board-owner__board-link');
    await expect(link).toHaveText('Open in the Plan room');
    expect((await link.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await row.getByRole('button', { name: 'Review the board' }).click();
    const board = row.locator('.plan-board');
    await expect(board).toBeVisible();
    await expect(board.locator('.plan-board__flip')).toBeVisible();
    await expect(board.locator('.plan-board__option[data-option="list"]')).toBeVisible();
    await expect(board.locator('.plan-board__option[data-option="grid"]')).toBeHidden();
    await board.locator('.plan-board__flip-btn', { hasText: 'Next' }).click();
    await expect(board.locator('.plan-board__option[data-option="grid"]')).toBeVisible();
    await expect(board.locator('.plan-board__option[data-option="grid"] button.plan-board__pick')).toHaveAttribute('tabindex', '0');
    const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: window.innerWidth }));
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1);
  });
});
