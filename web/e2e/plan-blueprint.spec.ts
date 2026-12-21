import { expect, test, type Page } from '@playwright/test';
import { answerQuestions } from './for-you.js';

/**
 * The Blueprint page (#693 phase 2, step 2) against the mock's plan routes
 * and scripted planner (web/mock/plans.ts): what Margo assumed, kept with
 * no turn and kept through a reload; Change sending a message about the
 * assumption; a star that stays; her next version in "What changed?"; the
 * build plan (#693 phase 3) in the waves view and what holds it back, until
 * she redraws from the owner's answers and they agree; and on a phone, nothing scrolled
 * sideways and every control 44px tall.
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

/** One chapter of the Blueprint on screen (owner ruling 2026-12-19): its stop on the road. */
async function chapter(page: Page, key: 'idea' | 'flow' | 'requirements' | 'built' | 'decisions' | 'build'): Promise<void> {
  await page.locator(`#plan-tab-${key}`).click();
  await expect(page.locator(`#plan-tab-${key}`)).toHaveAttribute('aria-selected', 'true');
}

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('a keep starts no turn, says so where her words are and in what Margo assumed, and survives a reload', async ({ page }) => {
  await planWithBlueprint(page);
  const sections = page.locator('#plan-sections');
  await expect(sections.locator('#plan-bp-count')).toHaveText('5 made by Margo · 0 kept by you');
  // Her words in yellow, where they are: R2's "within a minute".
  await chapter(page, 'requirements');
  const words = sections.locator('.plan-bp__req[data-id="R2"] mark[data-assume="sync-speed"]');
  await expect(words).toHaveText('within a minute');
  await words.click();
  const panel = page.locator('#plan-bp-panel');
  await expect(panel.locator('.plan-bp__says')).toHaveText('Within a minute is fast enough; it need not be instant.');
  await expect(panel.locator('.plan-bp__where')).toHaveText('Where it shows, in requirement R2: A change made by one shows for the other within a minute.');
  const posts: string[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST') posts.push(new URL(request.url()).pathname.replace(/plan-[0-9a-f]{12}/u, '<plan>'));
  });
  await panel.locator('.plan-bp__keepbtn').click();
  await expect(panel.locator('.plan-bp__kept')).toHaveText('✓ Kept by you');
  await expect(sections.locator('#plan-bp-count')).toHaveText('5 made by Margo · 1 kept by you');
  await expect(sections.locator('.plan-bp__arow[data-key="sync-speed"]')).toContainText('✓ Kept by you');
  await expect(words).toHaveClass(/plan-bp__assume--kept/u);
  // No turn: one write, to the keep route, and nothing to her.
  expect(posts).toEqual(['/api/plans/<plan>/assumptions/sync-speed/keep']);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(page.locator('#plan-log .plan-msg:not(#plan-live)')).toHaveCount(2);

  await page.reload();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1');
  await expect(sections.locator('#plan-bp-count')).toHaveText('5 made by Margo · 1 kept by you');
  await expect(sections.locator('.plan-bp__arow[data-key="sync-speed"]')).toContainText('✓ Kept by you');
  await expect(sections.locator('mark[data-assume="sync-speed"]')).toHaveClass(/plan-bp__assume--kept/u);
});

test('Change sends a message about the assumption and the version shown, and her new version shows in What changed?', async ({ page }) => {
  await planWithBlueprint(page);
  await chapter(page, 'idea');
  await page.locator('#plan-sections [data-block="who"] mark[data-assume="household"]').click();
  const panel = page.locator('#plan-bp-panel');
  await expect(panel.locator('.plan-bp__where')).toHaveText('Where it shows, in “Who it is for”: The two people who share a kitchen, each on their own phone.');
  await panel.locator('.plan-bp__input').fill('Three of us: my sister lives with us.');
  const sent = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/messages'));
  await panel.locator('.plan-bp__change').click();
  expect((await sent).postDataJSON()).toEqual({
    text: 'Three of us: my sister lives with us.',
    about: { kind: 'assumption', key: 'household', intent: 'change', revision: 1 },
  });
  // Her turn follows: she rewords it and writes version 2.
  await expect(page.locator('#plan-log .plan-msg--owner').last()).toHaveText('Three of us: my sister lives with us.');
  await expect(page.locator('#plan-log .plan-msg--planner:not(#plan-live)')).toHaveCount(2);
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
  await expect(page.locator('.plan-bp__arow[data-key="household"]')).toContainText('Three of us: my sister lives with us.');
  await expect(panel.locator('.plan-bp__says')).toHaveText('Three of us: my sister lives with us.');

  // What changed: version 2 against the one before it.
  await expect(page.locator('.plan-bp__comparebtn')).toHaveText('What changed?');
  await page.locator('.plan-bp__comparebtn').click();
  const compare = page.locator('.plan-bp__compare');
  await expect(compare.locator('.plan-bp__against')).toHaveText('Changes from version 1 to version 2');
  await expect(compare.locator('#plan-bp-against')).toHaveValue('1');
  await expect(compare.locator('.plan-bp__csum')).toHaveText('2 sections changed, 1 new.');
  await expect(compare.locator('.plan-bp__cpart[data-section="What this is"] ins')).toHaveText('Notes from you: Three of us: my sister lives with us.');
  await expect(compare.locator('.plan-bp__cpart[data-section="What Margo assumed"] del')).toHaveText('One household of two people; no sharing beyond it');
  await expect(compare.locator('.plan-bp__cpart[data-section="What Margo assumed"] ins')).toHaveText('Three of us: my sister lives with us');
  // Paged by chapter (owner ruling 2026-12-19: What changed? applies to
  // every tab): the road stays, a blue mark on each stop with changes, and
  // each chapter shows only its own; one with none says so.
  const marked = (): Promise<string[]> => page.locator('.plan-road__stop').evaluateAll((stops) => stops
    .filter((stop) => stop.querySelector<HTMLElement>('.plan-road__changed')?.hidden === false)
    .map((stop) => (stop as HTMLElement).dataset['chapter'] ?? ''));
  await expect(page.locator('#plan-tabs')).toBeVisible();
  // What this is (The idea), What Margo assumed (Decisions), and the
  // build plan version 2 added (Build plan).
  expect(await marked()).toEqual(['idea', 'decisions', 'build']);
  await expect(compare.locator('.plan-bp__cpart[data-section="What this is"]')).toBeVisible();
  await expect(compare.locator('.plan-bp__cpart[data-section="What Margo assumed"]')).toBeHidden();
  await chapter(page, 'decisions');
  await expect(compare.locator('.plan-bp__cpart[data-section="What Margo assumed"]')).toBeVisible();
  await expect(compare.locator('.plan-bp__cpart[data-section="What this is"]')).toBeHidden();
  await chapter(page, 'build');
  await expect(compare.locator('.plan-bp__cpart--added[data-section="Build plan"]')).toBeVisible();
  await chapter(page, 'built');
  await expect(page.locator('#plan-chapter-empty')).toBeVisible();
  await expect(page.locator('#plan-chapter-empty')).toHaveText('Nothing in How it\'s built changed from version 1 to version 2.');
  await expect(compare.locator('.plan-bp__cpart:visible')).toHaveCount(0);
  await chapter(page, 'idea');
  await compare.locator('.plan-bp__cdone').click();
  // Done: the marks go.
  expect(await marked()).toEqual([]);

  // The version picker: the first one, to read, named in the pane's heading.
  await page.locator('#plan-bp-revision').selectOption('1');
  await expect(page.locator('.plan-bp__older')).toContainText('You\'re reading version 1 of 2');
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 1 of 2');
  await expect(page.locator('.plan-bp__arow[data-key="household"]')).toContainText('One household of two people; no sharing beyond it.');
  await page.locator('.plan-bp__back').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
});

test('a star starts no turn and stays through a reload, and so does taking it off', async ({ page }) => {
  await planWithBlueprint(page);
  await chapter(page, 'decisions');
  const chip = page.locator('#plan-sections .plan-bp__idea[data-key="expiry-reminders"]');
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
  const starred = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/ideas/expiry-reminders/star'));
  await chip.click();
  expect((await starred).status()).toBe(200);
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await expect(chip).toHaveClass(/plan-bp__idea--starred/u);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(page.locator('#plan-log .plan-msg:not(#plan-live)')).toHaveCount(2);
  await page.reload();
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#plan-sections .plan-bp__idea[data-key="recipes"]')).toHaveAttribute('aria-pressed', 'false');
  await chapter(page, 'decisions');
  const unstarred = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/ideas/expiry-reminders/star'));
  await chip.click();
  expect((await unstarred).status()).toBe(200);
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
  await page.reload();
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
});

test('the build plan says what runs first and why the others wait, which questions hold which heists, and goes quiet once she redraws from the answers', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await planWithBlueprint(page);
  const build = page.locator('#plan-build');
  await expect(build.locator('.plan-waves__card')).toHaveCount(0);
  await expect(page.locator('#plan-sections [data-block="build"]')).toHaveCount(0);
  await page.locator('#plan-input').fill('Go on: slice it into pieces.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
  // Its own chapter, never again in the sections.
  await chapter(page, 'build');
  await expect(build.locator('#plan-waves-title')).toHaveText('Build plan');
  await expect(page.locator('#plan-sections [data-block="build"]')).toHaveCount(0);
  await expect(build.locator('.plan-waves__state')).toHaveText('A draft: Margo can still change it until you agree the Blueprint.');
  await expect(build.locator('.plan-waves__col-lead')).toHaveText(['First', 'Then', 'Last']);
  await expect(build.locator('.plan-waves__card .plan-waves__open')).toHaveText(['Shared list', 'Barcode scanning', 'Quick add', 'Live updates', 'Offline ticks']);
  await expect(build.locator('.plan-waves__card[data-key="quick-add"] .plan-waves__after')).toHaveText('After Shared list and Barcode scanning are merged, because it puts what you scan on the shared list.');
  const holds = build.getByRole('list', { name: 'Waiting on you before it can be built' });
  await expect(holds.locator('.plan-waves__hold-words')).toHaveText([
    '“Where does the list live?” waits for your answer. Margo isn\'t sure yet how “It goes on the shared list” works, so it holds Shared list.',
    '“How do you two sign in?” waits for your answer. Margo isn\'t sure yet how “You add oat milk” works, so it holds Barcode scanning and Quick add.',
  ]);
  await expect(build.locator('.plan-waves__row')).toHaveText([
    'Waits on your answer.', 'Waits on your answer.', 'Waits on your answer.',
    'Waits for Shared list, which waits on your answer.', 'Waits for Shared list, which waits on your answer.',
  ]);
  // The draft can't be agreed while its cards wait (#808): Agree the
  // Blueprint is off with GC's words under it, and Approve beside it waits.
  await expect(build.locator('.plan-waves__why-wait')).toHaveText('“Where does the list live?” and “How do you two sign in?” wait for your answers: answer them, then agree the Blueprint.');
  await expect(build.locator('[data-focus="agree"]')).toHaveAttribute('aria-disabled', 'true');
  await expect(build.locator('[data-focus="approve"]')).toHaveAttribute('aria-disabled', 'true');

  // Her picks locked in: the last answer leaves no card waiting, so Margo
  // wakes on her own and redraws version 3 from them.
  await answerQuestions(page);
  const layer = page.locator('#plan-deck-layer');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Question 2 of 2');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await layer.locator('.plan-deck__card--end').getByRole('button', { name: 'Done' }).click();
  await expect(layer).toBeHidden();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 3');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(build.locator('.plan-waves__card')).toHaveCount(5);
  await expect(holds).toHaveCount(0);
  await expect(build.locator('.plan-waves__state')).toHaveText('A draft: Margo can still change it until you agree the Blueprint.');
  // Nothing waits now: Agree the Blueprint can be pressed (#808).
  await expect(build.locator('.plan-waves__why-wait')).toHaveText('This is a draft: agree the Blueprint first, then approve its build plan.');
  await expect(build.locator('[data-focus="agree"]')).not.toHaveAttribute('aria-disabled', 'true');

  // She redraws from the answers, and the owner agrees in the chat, which
  // still works: nothing holds it.
  await page.locator('#plan-input').fill('Yes, I agree with all of it.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 4');
  await expect(build.locator('.plan-waves__card')).toHaveCount(5);
  await expect(holds).toHaveCount(0);
  await expect(build.locator('.plan-waves__state')).toHaveCount(0);
  await expect(build.locator('.plan-waves__tick-box')).toHaveCount(5);
  await expect(page.locator('#plan-stage [data-step="shape"]')).toHaveText('Shapeagreed');
});

test('on a phone the Blueprint page, an open panel and What changed? scroll nothing sideways, and every control is 44px tall', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await planWithBlueprint(page);
  // A phone shows one pane: the plan opened on Margo, with no Blueprint yet.
  await page.locator('#plan-show-doc').click();
  await chapter(page, 'decisions');
  await page.locator('#plan-sections .plan-bp__abtn[data-key="household"]').click();
  const settled = async (): Promise<void> => {
    await page.evaluate(() => Promise.all(document.getAnimations()
      .filter((animation) => animation.effect?.getComputedTiming().endTime !== Infinity)
      .map((animation) => animation.finished.catch(() => undefined))));
  };
  const heights = async (selector: string): Promise<readonly number[]> => {
    // A control's layout height, after the panel's opening move has settled:
    // a bounding box can be caught mid-animation or at a subpixel fraction.
    await settled();
    const boxes = await page.locator(selector).evaluateAll((nodes) => nodes.map((node) => (node as HTMLElement).offsetHeight));
    expect(boxes.length, selector).toBeGreaterThan(0);
    return boxes;
  };
  for (const selector of ['#plan-bp-panel .plan-bp__keepbtn', '#plan-bp-panel .plan-bp__change', '#plan-bp-panel .plan-bp__ask', '#plan-bp-panel .plan-bp__close', '#plan-sections .plan-bp__idea', '#plan-sections .plan-bp__abtn']) {
    expect((await heights(selector)).every((height) => height >= 44), selector).toBe(true);
  }
  await page.locator('#plan-bp-panel .plan-bp__input').fill('Three of us.');
  await page.locator('#plan-bp-panel .plan-bp__change').click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 2');
  const overflow = (): Promise<boolean> => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(await overflow()).toBe(false);
  for (const selector of ['#plan-bp-revision', '.plan-bp__comparebtn']) {
    expect((await heights(selector)).every((height) => height >= 44), selector).toBe(true);
  }
  // Version 2 has her build plan: its waves fit the phone too.
  await expect(page.locator('#plan-build .plan-waves__card')).toHaveCount(5);
  await chapter(page, 'build');
  await page.locator('#plan-build').scrollIntoViewIfNeeded();
  expect(await overflow()).toBe(false);
  await page.locator('.plan-bp__comparebtn').click();
  await expect(page.locator('.plan-bp__csum')).toHaveText('2 sections changed, 1 new.');
  expect(await overflow()).toBe(false);
  for (const selector of ['#plan-bp-against', '.plan-bp__cdone']) {
    expect((await heights(selector)).every((height) => height >= 44), selector).toBe(true);
  }
  await page.locator('.plan-bp__cdone').click();
  await page.locator('#plan-bp-revision').selectOption('1');
  // On an earlier version the rows have no hint to wrap them: still 44px.
  await expect(page.locator('.plan-bp__older')).toBeVisible();
  expect((await heights('.plan-bp__back')).every((height) => height >= 44)).toBe(true);
  await chapter(page, 'decisions');
  expect((await heights('#plan-sections .plan-bp__abtn')).every((height) => height >= 44)).toBe(true);
});
