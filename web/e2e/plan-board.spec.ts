import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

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
  await room.locator('#plan-new-name').fill('Pantry Pal');
  await room.locator('#plan-new-start').click();
  await expect(room).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  const planId = new URL(room.url()).pathname.split('/').at(-1)!;
  await say(room, request, planId, 'A household app that knows what is in the pantry.', 1);
  await say(room, request, planId, 'Two of us share one list.', 2);
  for (const key of ['data-storage', 'sign-in']) {
    const answered = await request.post(`${MOCK_BASE}/api/plans/${planId}/questions/${key}/answer`, { headers: AUTH, data: { answer: { kind: 'your-call' }, cardRevision: 1 } });
    expect(answered.status(), key).toBe(200);
  }
  await say(room, request, planId, 'Yes, I agree with all of it.', 3);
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

test('FOR YOU: one board row from the metadata summary, lazy board on expand, approve from the inline board; dark and light differ', async ({ page, request }) => {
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
  await expect(row.locator('.board-owner__board-link')).toHaveAttribute('href', `/plan/${planId}?card=board-layout&board=1`);
  // Nothing of the board is loaded until the owner expands the row.
  await expect(row.locator('.plan-board')).toHaveCount(0);
  const requests: string[] = [];
  page.on('request', (request) => { if (request.url().includes(`/api/plans/${planId}`)) requests.push(request.url()); });
  await row.getByRole('button', { name: 'Review the board' }).click();
  const inline = page.locator('#board-owner .board-owner__row--plan-board .plan-board');
  await expect(inline).toBeVisible();
  await expect(inline.locator('.plan-board__recommend')).toContainText('Margo recommends: A list');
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
    await options.nth(1).getByRole('button', { name: 'Larger: A grid' }).click();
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
    // 200% text: the board scales and never overflows sideways.
    await page.evaluate(() => { document.documentElement.style.fontSize = '200%'; });
    await expect(board).toBeVisible();
    const overflow = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: window.innerWidth }));
    expect(overflow.scroll).toBeLessThanOrEqual(overflow.width + 1);
    const cardOverflow = await board.evaluate((node) => ({ scroll: node.scrollWidth, width: node.clientWidth }));
    expect(cardOverflow.scroll).toBeLessThanOrEqual(cardOverflow.width + 1);
  });
});
