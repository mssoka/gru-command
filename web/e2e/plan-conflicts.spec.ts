import { expect, test, type Page } from '@playwright/test';
import { forYouAct } from './for-you.js';

/**
 * The plan-change loop on the Plan page (#693 phase 6): one conflict card
 * from the mock, FOR YOU's row per open conflict card linking to it, the
 * card showing the part in its place, the owner's answer starting a Margo
 * turn that writes version N+1, and FOR YOU naming the version ready to
 * approve with that heist's change.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';

async function control(page: Page, route: string): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}${route}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(response.status(), route).toBe(200);
}

async function api<T>(page: Page, method: 'GET' | 'POST', path: string, data?: unknown): Promise<T> {
  const response = await page.request.fetch(`${MOCK_BASE}${path}`, {
    method, headers: { authorization: `Bearer ${MOCK_TOKEN}`, ...(data === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(data === undefined ? {} : { data }),
  });
  expect(response.status(), `${method} ${path}`).toBeLessThan(300);
  return (await response.json()) as T;
}

async function pair(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#chat-view')).toBeVisible();
}

async function agreePlan(page: Page): Promise<string> {
  await page.goto('/plan');
  await expect(page.locator('#plan-new-form')).toBeVisible();
  await page.locator('#plan-new-name').fill('Pantry Pal');
  await page.locator('#plan-new-start').click();
  await expect(page).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  const planId = page.url().split('/plan/')[1]!;
  type View = { blueprint: { revision: number; document: { shape: string } } | null };
  const turn = async (text: string, revision: number): Promise<void> => {
    await api(page, 'POST', `/api/plans/${planId}/messages`, { text });
    await expect.poll(async () => (await api<View>(page, 'GET', `/api/plans/${planId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(revision);
    await expect.poll(async () => (await api<{ turn: { state: string } }>(page, 'GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
  };
  await turn('A household app that knows what is in the pantry.', 1);
  await turn('Go on.', 2);
  for (const key of ['data-storage', 'sign-in']) {
    await api(page, 'POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
  }
  // The last answer wakes Margo: version 3 is drawn from it before the owner agrees.
  await expect.poll(async () => (await api<View>(page, 'GET', `/api/plans/${planId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(3);
  await expect.poll(async () => (await api<{ turn: { state: string } }>(page, 'GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
  await turn('Yes, I agree.', 4);
  expect((await api<View>(page, 'GET', `/api/plans/${planId}`)).blueprint?.document.shape).toBe('agreed');
  return planId;
}

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
});

test('a conflict card on FOR YOU and the Plan page; the answer writes version 5 and FOR YOU names it', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const shots = process.env['P6_SHOTS_DIR'];
  const setTheme = async (theme: 'light' | 'dark'): Promise<void> => {
    await page.evaluate((value) => {
      localStorage.setItem('gru-theme', value);
      document.documentElement.classList.toggle('dark', value === 'dark');
    }, theme);
  };
  const shot = async (name: string): Promise<void> => {
    if (shots === undefined) return;
    await page.waitForTimeout(450);
    await page.screenshot({ path: `${shots}/${name}.png` });
  };
  const planId = await agreePlan(page);
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await control(page, `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add&turnedOut=The%20library%20reads%20QR%20codes%20only.&recommendation=Scanning%20cannot%20be%20built%20with%20this%20library.`);
  await control(page, `/__plan-conflict-held?plan=${planId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);

  // FOR YOU: one row per open conflict card, linking to the card.
  await page.goto('/');
  const conflictRow = page.locator('#board-owner .board-owner__row--plan[data-reason="conflict"]');
  await expect(conflictRow).toHaveCount(1);
  await expect(conflictRow.locator('.board-owner__plan-headline')).toHaveText('Pantry Pal: the plan and the code disagree about R3');
  const open = conflictRow.locator('.board-owner__plan-open');
  await expect(open).toHaveAttribute('href', `/plan/${planId}?card=conflict-r3`);
  await expect(open).toHaveText('Open the card');
  await shot('board-conflict-1440-light');
  await setTheme('dark');
  await shot('board-conflict-1440-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('board-conflict-390-dark');
  await setTheme('light');
  await shot('board-conflict-390-light');
  await page.setViewportSize({ width: 1440, height: 900 });

  // Opening the link opens the deck at that card.
  await open.click();
  await expect(page.locator('.plan-deck')).toBeVisible();
  await expect(page.locator('.plan-deck__question')).toHaveText('The plan and the work disagree about R3');
  await expect(page.locator('.plan-deck__says').first()).toContainText('The library reads QR codes only.');
  await expect(page.locator('.plan-deck__plan-says')).toContainText('R3: Adding something takes one scan or a few typed letters.');
  const leave = page.locator('.plan-deck__tile[data-choice="leave"]');
  await expect(leave).toContainText("If it can't be built as written, Quick add stops and is not merged.");
  await shot('deck-conflict-1440-light');
  await setTheme('dark');
  await shot('deck-conflict-1440-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('deck-conflict-390-dark');
  await setTheme('light');
  await shot('deck-conflict-390-light');
  await page.setViewportSize({ width: 1440, height: 900 });
  // The card shows the part in its place: the link focuses the requirement.
  await page.locator('.plan-deck__part-link', { hasText: 'See R3 on the Blueprint' }).click();
  await expect(page.locator('.plan-deck')).toBeHidden();
  await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute('data-id'))).toBe('R3');
  // The deck was open while the card was answered: look at it again from
  // the Plan page's own deck for the screenshots.
  await shot('board-conflict-link-1440-light');
  // Held job words are on the Plan page's waves too.
  await expect(page.locator('#plan-build')).toContainText('Held by you: the plan and the code disagree about R3: decide on the Plan page');

  // The owner's own change starts Margo's turn and version 5.
  await forYouAct(page, 'conflict').click();
  await expect(page.locator('.plan-deck')).toBeVisible();
  await page.locator('.plan-deck__tile[data-choice="change"]').click();
  await page.locator('.plan-deck__words .plan-deck__field').fill('Type it instead; scanning can wait.');
  await page.getByRole('button', { name: 'Lock it in' }).click();
  await expect.poll(async () => (await api<{ blueprint: { revision: number } | null }>(page, 'GET', `/api/plans/${planId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(5);
  await expect.poll(async () => (await api<{ turn: { state: string } }>(page, 'GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 5');

  // FOR YOU then names the version and the heist's change.
  await page.goto('/');
  const readyRow = page.locator('#board-owner .board-owner__row--plan[data-reason="build"]');
  await expect(readyRow.locator('.board-owner__plan-headline')).toHaveText("Version 5 is ready: approve Quick add's change");
  await expect(page.locator('#board-owner .board-owner__row--plan[data-reason="conflict"]')).toHaveCount(0);
  await shot('board-version-1440-light');
  await setTheme('dark');
  await shot('board-version-1440-dark');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('board-version-390-dark');
  await setTheme('light');
  await shot('board-version-390-light');
  await page.setViewportSize({ width: 1440, height: 900 });
});


test('the sentence over Approve sends an amended conflict change now, not once its waits merge', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const planId = await agreePlan(page);
  await control(page, '/__plan-build-repo?name=pantry-pal');
  type Build = { revision: number; sha256: string };
  const first = await api<{ build: Build }>(page, 'GET', `/api/plans/${planId}/build`);
  await api(page, 'POST', `/api/plans/${planId}/build/approve`, {
    surface: 'plan-room', revision: first.build.revision, sha256: first.build.sha256,
    selected: ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'], blueprintFile: true,
  });
  await control(page, '/__plan-build-state?key=shared-list&state=merged');
  await control(page, '/__plan-build-state?key=barcode-scanning&state=merged');
  await control(page, '/__plan-build-state?key=quick-add&state=working');
  await control(page, `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
  await control(page, `/__plan-conflict-held?plan=${planId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);
  await api(page, 'POST', `/api/plans/${planId}/questions/conflict-r3/answer`, { answer: { kind: 'change', text: 'Typing is enough for now.' }, cardRevision: 1 });
  await expect.poll(async () => (await api<{ blueprint: { revision: number } | null }>(page, 'GET', `/api/plans/${planId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(4);
  await expect.poll(async () => (await api<{ turn: { state: string } }>(page, 'GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
  await page.goto(`/plan/${planId}`);
  const sentence = page.locator('.plan-waves__sentence');
  await expect(sentence).toContainText('GC changes');
  await expect(sentence).toContainText('Quick add now');
  await expect(sentence).not.toContainText('Quick add once what it waits for is merged');
});
