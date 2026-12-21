import { expect, test, type Page } from '@playwright/test';
import { answerQuestions, forYouAct, forYouRow } from './for-you.js';

/**
 * The waves view (#693 phase 3) against the mock's plan routes and
 * scripted planner (web/mock/plans.ts): FOR YOU says the build plan is
 * ready and leads to it; Approve says what GC does, ticks hold heists back
 * and say what goes with them; approving hands them over and each card
 * says what its heist is now, nothing moving when it changes; each refusal
 * of the route in its own words beside Approve, with the next step; why
 * Approve waits; a heist that stopped tried again and a dropped one
 * cancelled; and on a phone one column, nothing sideways, every control
 * 44px tall.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';
const COPY = '.gru-command/plans/pantry-pal-00000000.md';

async function control(page: Page, route: string): Promise<void> {
  const response = await page.request.post(`${MOCK_BASE}${route}`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
  expect(response.status(), route).toBe(200);
}

async function say(page: Page, text: string, version: number): Promise<void> {
  // Below 1100px one pane shows at a time: Margo's, to talk to her.
  if (await page.locator('#plan-show-talk').isVisible()) await page.locator('#plan-show-talk').click();
  await page.locator('#plan-input').fill(text);
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-doc-title')).toHaveText(`Blueprint · version ${version}`);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
}

/** Pantry Pal agreed with Margo, its build plan ready: version 4. */
async function agreedPlan(page: Page): Promise<string> {
  await draftPlan(page);
  await say(page, 'Yes, I agree with all of it.', 4);
  await buildChapter(page);
  return new URL(page.url()).pathname;
}

/** Pantry Pal at version 3: a draft with its build plan and no card
 * waiting, which the owner can agree on the page (#808). */
async function draftPlan(page: Page): Promise<void> {
  await page.goto('/');
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#chat-view')).toBeVisible();
  await page.goto('/plan');
  await page.locator('#plan-new-name').fill('Pantry Pal');
  await page.locator('#plan-new-start').click();
  await expect(page).toHaveURL(/\/plan\/plan-[0-9a-f]{12}$/u);
  await say(page, 'A household app that knows what is in the pantry.', 1);
  await say(page, 'Go on: slice it into pieces.', 2);
  if (await page.locator('#plan-show-doc').isVisible()) await page.locator('#plan-show-doc').click();
  await answerQuestions(page);
  const layer = page.locator('#plan-deck-layer');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await expect(layer.locator('.plan-deck__head .lbl').first()).toHaveText('Question 2 of 2');
  await layer.getByRole('button', { name: 'Lock it in' }).click();
  await layer.locator('.plan-deck__card--end').getByRole('button', { name: 'Done' }).click();
  await expect(layer).toBeHidden();
  // The last answer wakes Margo on her own: version 3 is drawn from it.
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 3');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
}

/** The Blueprint at its Build plan chapter, where the waves are (owner
 * ruling 2026-12-19, look C): a later read leaves the owner on the chapter
 * they were on, and below 1100px a plan begun from nothing opens on Margo.
 * Once approved, the walk folds to the build plan alone (owner 2026-12-20). */
async function buildChapter(page: Page): Promise<void> {
  if (await page.locator('#plan-show-doc').isVisible()) await page.locator('#plan-show-doc').click();
  if ((await page.locator('#plan-chapter').getAttribute('data-folded')) === 'true') {
    await expect(page.locator('#plan-chapter-panel')).toHaveAttribute('data-chapter', 'build');
    return;
  }
  await page.locator('#plan-tab-build').click();
  await expect(page.locator('#plan-tab-build')).toHaveAttribute('aria-selected', 'true');
}

/** The owner answers `key` again from another tab, through the routes. */
async function answerAgain(page: Page, planId: string, key: string, answer: unknown): Promise<void> {
  const headers = { authorization: `Bearer ${MOCK_TOKEN}` };
  const plan = await (await page.request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers })).json() as { questions: readonly { key: string; cardRevision: number }[] };
  const cardRevision = plan.questions.find((question) => question.key === key)!.cardRevision;
  const response = await page.request.post(`${MOCK_BASE}/api/plans/${planId}/questions/${key}/answer`, { headers, data: { answer, cardRevision } });
  expect(response.status()).toBe(200);
}

/** GC's notice once its follow-up turns for an answer are spent. */
const FOLLOW_UP_LIMIT = 'Margo has not drawn your latest answer into the plan yet. Try again when you are ready.';

/** The approval's words for all five, as the route says them. */
const APPROVED_ALL = 'The build plan for Pantry Pal was approved. GC queued 5 heists: 2 can start now, 3 wait for others. A copy of the plan goes into the repository.';
const QUEUED = 'Queued for the next free minion';
const card = (page: Page, key: string) => page.locator(`#plan-build .plan-waves__card[data-key="${key}"]`);

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test.afterAll(async ({ request }) => {
  await request.post(`${MOCK_BASE}/__reset`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
});

test('FOR YOU says the build plan is ready; Approve says what GC does, ticks hold heists back, and each card then says what its heist is now without moving', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  const path = await agreedPlan(page);

  // FOR YOU, in yellow, leads to it.
  await page.goto('/');
  const row = page.locator('#board-owner .board-owner__row--plan-build');
  await expect(row.locator('.board-owner__plan-headline')).toHaveText('The build plan for Pantry Pal is ready');
  await row.getByRole('link', { name: 'Open the build plan' }).click();
  await expect(page).toHaveURL(new RegExp(`${path}$`, 'u'));

  // It opens under its FOR YOU row, at the page's width (owner ruling
  // 2026-12-19, option A); the address drops ?build=1.
  await expect(forYouAct(page, 'build')).toHaveAttribute('aria-expanded', 'true');
  const lent = page.locator('#plan-fy-open-build');
  const approve = lent.locator('.plan-waves__approve');
  const lentCard = (key: string) => lent.locator(`.plan-waves__card[data-key="${key}"]`);
  await expect(approve).toHaveClass(/is-ready/u);
  await expect(approve.locator('.plan-waves__lead')).toHaveText('Approve the build plan');
  await expect(approve.locator('.plan-waves__sentence')).toHaveText('GC hands Shared list and Barcode scanning to the minions now. Each comes back as a pull request for you to merge. Quick add and 2 more go to the minions once what they wait for is merged. GC also puts this version of the Blueprint in pantry-pal.');
  await expect(approve.locator('.plan-waves__account')).toHaveText('Building uses your own Claude or Pi account, as every heist does.');
  // Five heists in three columns fit at 1440: the frame that scrolls does
  // not scroll, and the hint for columns out of sight is hidden.
  await expect(approve.locator('.plan-waves__sentence b')).toHaveText(['Shared list', 'Barcode scanning', 'Quick add']);
  const frame = lent.locator('.plan-waves__frame');
  expect(await frame.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await expect(lent.locator('.plan-waves__more')).toBeHidden();
  await expect(approve.locator('.plan-waves__copy-box')).toBeChecked();
  await expect(approve.locator('.plan-waves__path')).toHaveText(`at ${COPY}, for the minions and for you to read there. Anyone who can see the repository can read it.`);

  // "Build it", never "now": Quick add waits, and its column and reason say when.
  await expect(lentCard('quick-add').locator('.plan-waves__tick')).toHaveText('Build it');
  // Leaving one out leaves out what waits on it, said before the owner presses.
  await lentCard('live-updates').getByRole('checkbox').uncheck();
  await expect(lentCard('offline-ticks').getByRole('checkbox')).not.toBeChecked();
  await expect(approve.locator('.plan-waves__left li')).toHaveText(['Live updates waits for a later approval, and so does Offline ticks: it waits for it.']);
  await expect(approve.locator('.plan-waves__go')).toHaveText('Approve 3 of 5');
  await approve.locator('.plan-waves__go').click();
  // Two are left to approve: the row stays, open, the waves saying what was
  // approved and Approve the rest.
  await expect(approve.locator('.plan-waves__approved')).toHaveText('The build plan for Pantry Pal was approved. GC queued 3 heists: 2 can start now, 1 waits for others. A copy of the plan goes into the repository.');
  await expect(approve.locator('.plan-waves__lead')).toHaveText('Approve the rest of the build plan');
  // The standing band: part of it approved, nothing said twice (lead 2026-12-20).
  await expect(page.locator('#plan-standing-head')).toHaveText('Partly approved · version 4');
  await expect(page.locator('#plan-standing-approve')).toHaveText('3 of 5 heists are with the minions; nothing has started yet. 2 wait for your approval.Go to Approve');
  await expect(page.locator('#plan-standing-says')).toBeHidden();
  await expect(forYouAct(page, 'build')).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#plan-for-you .plan-fy__row[data-kind="answered"]')).toHaveCount(0);
  await expect(lentCard('shared-list').locator('.plan-waves__row')).toHaveText(QUEUED);
  await expect(lentCard('quick-add').locator('.plan-waves__row')).toHaveText('Waiting on Shared list and Barcode scanning');
  // Said whole in the narrow column, not cut off.
  const cut = await lentCard('quick-add').locator('.plan-waves__row > *').evaluate((node) => node.scrollHeight > node.clientHeight + 1);
  expect(cut).toBe(false);
  await expect(lentCard('live-updates').getByRole('checkbox')).toBeChecked();

  // Ready for the owner: the card leads to the pull request, and FOR YOU
  // gains its row above. "Approved" was for the moment after the press and
  // goes; what is under the pointer stays put.
  const under = (await lentCard('offline-ticks').boundingBox())!;
  await page.mouse.move(under.x + under.width / 2, under.y + 12);
  const before = await lentCard('offline-ticks').boundingBox();
  await control(page, '/__plan-build-state?key=shared-list&state=ready-to-merge');
  const pr = lentCard('shared-list').getByRole('link', { name: 'Ready for you to merge: open the pull request for Shared list' });
  await expect(pr).toHaveAttribute('href', 'https://example.com/pantry-pal/pull/1');
  await expect(forYouRow(page, 'pr')).toBeVisible();
  await expect(lentCard('quick-add').locator('.plan-waves__row')).toHaveText('Waiting for you to merge Shared list, and on Barcode scanning');
  await expect(lentCard('shared-list')).toHaveAttribute('data-tone', 'you');
  await expect(approve.locator('.plan-waves__approved')).toHaveCount(0);
  await expect.poll(() => lentCard('offline-ticks').boundingBox()).toEqual(before);

  // Something is left to approve (Live updates and Offline ticks): FOR YOU
  // still offers the build plan, the same answer the page's Approve reads.
  await page.goto('/');
  await expect(page.locator('#board-owner .board-band__head')).toBeVisible();
  await expect(page.locator('#board-owner .board-owner__row--plan-build')).toHaveCount(1);
});

test('a draft the owner can agree: FOR YOU and the end card say it waits for them, Agree the Blueprint in the Approve box, then Approve live in the same box and the approval goes through (#808)', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await draftPlan(page);
  // FOR YOU says the Blueprint waits for the owner to agree it, counted as
  // the build plan to approve is.
  const row = forYouRow(page, 'agree');
  await expect(row.locator('.plan-fy__title')).toHaveText('The Blueprint for Pantry Pal waits for you to agree it');
  await expect(row).toHaveAttribute('data-tone', 'ready');
  await expect(page.locator('#plan-fy-headline')).toHaveText('1 thing waits on you in Pantry Pal');
  await expect(page.locator('#plan-picker option:checked')).toHaveText('Pantry Pal · 1 for you');

  // The end card says it too, in place of "Nothing waits on you", with the
  // way there.
  await buildChapter(page);
  await page.locator('#plan-chapter-next').click();
  const waiting = page.locator('#plan-end-waiting');
  await expect(waiting).toHaveText('The Blueprint waits for you to agree it.Go to Agree');
  await waiting.getByRole('button', { name: 'Go to Agree' }).click();
  const approve = page.locator('#plan-build .plan-waves__approve');
  const agree = approve.getByRole('button', { name: 'Agree the Blueprint' });
  await expect(agree).toBeFocused();
  await expect(approve.locator('.plan-waves__why-wait')).toHaveText('This is a draft: agree the Blueprint first, then approve its build plan.');
  const go = approve.locator('[data-focus="approve"]');
  await expect(go).toHaveAttribute('aria-disabled', 'true');

  // Agreed from the keyboard: GC writes version 4 and starts no turn of
  // Margo's; Approve, live in the same box, takes the focus.
  await page.keyboard.press('Enter');
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 4');
  await expect(approve.getByRole('button', { name: 'Agree the Blueprint' })).toHaveCount(0);
  await expect(go).not.toHaveAttribute('aria-disabled', 'true');
  await expect(go).toBeFocused();
  await expect(approve).toHaveClass(/is-ready/u);
  await expect(page.locator('#plan-build .plan-waves__state')).toHaveCount(0);
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(forYouRow(page, 'agree')).toHaveCount(0);
  await go.click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toHaveText(APPROVED_ALL);
});

test('a draft with a board open: on a phone the end card names the board and the agreement, each way there under its words at the left (#808)', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await draftPlan(page);
  const planId = new URL(page.url()).pathname.split('/').at(-1)!;
  await control(page, `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list`);
  await expect(forYouRow(page, 'board')).toBeVisible();
  await expect(forYouRow(page, 'agree')).toBeVisible();
  await buildChapter(page);
  await page.locator('#plan-chapter-next').click();
  const waiting = page.locator('#plan-end-waiting');
  await expect(waiting).toContainText('The Blueprint waits for you to agree it.');
  const answer = waiting.getByRole('button', { name: 'Answer the deck' });
  const agree = waiting.getByRole('button', { name: 'Go to Agree' });
  const [a, b, words] = [(await answer.boundingBox())!, (await agree.boundingBox())!, (await waiting.locator('.plan-chapter__end-item > span').first().boundingBox())!];
  expect([Math.round(b.x), Math.round(b.y) > Math.round(words.y)]).toEqual([Math.round(a.x), true]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
  await agree.click();
  await expect(page.locator('#plan-build').getByRole('button', { name: 'Agree the Blueprint' })).toBeFocused();
});

test('a draft held only by an answer Margo did not draw: once her turns end without the Blueprint, the Agree box and the end card say what the retry row says and lead to Ask her again; asked again, she draws it and Agree goes through (#808 A6)', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await draftPlan(page);
  const planId = new URL(page.url()).pathname.split('/').at(-1)!;
  // Her turns read the plan but write nothing (an LLM's choice). The owner
  // changes an answer from another tab: she wakes, reads it, writes no
  // Blueprint; GC follows up twice, then says so in the conversation.
  await control(page, '/__plan-write-nothing?on=1');
  await answerAgain(page, planId, 'sign-in', { kind: 'change', text: 'A four-digit code.' });
  await expect(page.locator('#plan-log')).toContainText(FOLLOW_UP_LIMIT, { timeout: 20_000 });
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  const owes = 'Margo has not drawn your last answer into the plan yet.';
  const retry = page.locator('#plan-retry');
  await expect(retry).toBeVisible();
  await expect(retry.locator('.plan-talk__retry-text')).toHaveText(owes);
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 3');
  // The Agree box: why, in GC's words, then why no next version comes,
  // and the way to Ask her again.
  await buildChapter(page);
  const box = page.locator('#plan-build');
  await expect(box.locator('#plan-waves-wait')).toHaveText(`Version 3 of Pantry Pal was drawn before your answer to “How do you two sign in?”: agree the next version Margo writes from it. ${owes}`);
  await expect(box.getByRole('button', { name: 'Agree the Blueprint' })).toHaveAttribute('aria-disabled', 'true');
  await box.getByRole('button', { name: 'Go to Margo' }).click();
  const askAgain = retry.getByRole('button', { name: 'Ask her again' });
  await expect(askAgain).toBeFocused();
  // The end card says it too, in place of "Nothing waits on you".
  await buildChapter(page);
  await page.locator('#plan-chapter-next').click();
  const end = page.locator('#plan-end-waiting');
  await expect(end).toHaveText(`${owes}Go to Margo`);
  await end.getByRole('button', { name: 'Go to Margo' }).click();
  await expect(askAgain).toBeFocused();
  // Asked again, she writes: the Blueprint knows the answer, Agree is live
  // and goes through.
  await control(page, '/__plan-write-nothing?on=0');
  await page.keyboard.press('Enter');
  await expect(retry).toBeHidden();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await buildChapter(page);
  const agree = box.getByRole('button', { name: 'Agree the Blueprint' });
  await expect(agree).not.toHaveAttribute('aria-disabled', 'true');
  await expect(box.getByRole('button', { name: 'Go to Margo' })).toHaveCount(0);
  await agree.click();
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 4');
});

test('Go to Agree on the standing band, taken away while it has the focus (an answer given since, from another tab): the focus stays on the band\'s heading (#808)', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const planId = new URL(page.url()).pathname.split('/').at(-1)!;
  await page.locator('#plan-build .plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toHaveText(APPROVED_ALL);
  await control(page, '/__plan-draft-next');
  await say(page, 'Add a recipe view.', 5);
  const goAgree = page.locator('#plan-standing-go-agree');
  await expect(goAgree).toBeVisible();
  // A read that keeps it (a message from another tab; her reply writes
  // nothing, so the draft still waits): the same button keeps the focus.
  await control(page, '/__plan-write-nothing?on=1');
  await goAgree.focus();
  const sent = await page.request.post(`${MOCK_BASE}/api/plans/${planId}/messages`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` }, data: { text: 'Keep it simple.' } });
  expect(sent.ok()).toBe(true);
  await expect(page.locator('#plan-log')).toContainText('I have read the plan as it stands.');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(goAgree).toBeVisible();
  await expect(goAgree).toBeFocused();
  // An answer given since holds the draft; her turns write nothing, so it
  // stays held while the page is looked at.
  await goAgree.focus();
  await answerAgain(page, planId, 'sign-in', { kind: 'change', text: 'A four-digit code.' });
  await expect(goAgree).toHaveCount(0);
  await expect(page.locator('#plan-standing-head')).toBeFocused();
  await expect(page.locator('#plan-standing-changing')).not.toContainText('agree');
});

test('a draft agreed in FOR YOU\'s open panel: the build plan stays open there under its own row, Approve live and focused, and the approval goes through there (#808 A5)', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await draftPlan(page);
  await forYouAct(page, 'agree').click();
  await expect(forYouAct(page, 'agree')).toHaveAttribute('aria-expanded', 'true');
  const agree = page.locator('#plan-fy-open-agree').getByRole('button', { name: 'Agree the Blueprint' });
  await agree.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#plan-doc-title')).toHaveText('Blueprint · version 4');
  // BUILD's snapshot read again: the Blueprint's row goes, the build plan's
  // comes, and the build plan stays open under it, never folded.
  await expect(forYouRow(page, 'agree')).toHaveCount(0);
  await expect(forYouAct(page, 'build')).toHaveAttribute('aria-expanded', 'true');
  const lent = page.locator('#plan-fy-open-build');
  const approve = lent.locator('.plan-waves__approve');
  const go = approve.locator('.plan-waves__go');
  await expect(approve).toHaveClass(/is-ready/u);
  await expect(go).not.toHaveAttribute('aria-disabled', 'true');
  await expect(go).toBeFocused();
  await expect(page.locator('#plan-fy-headline')).toHaveText('1 thing waits on you in Pantry Pal');
  // Approved there: the panel stays, saying what GC did.
  await lent.locator('.plan-waves__card[data-key="live-updates"]').getByRole('checkbox').uncheck();
  await expect(go).toHaveText('Approve 3 of 5');
  await go.click();
  await expect(approve.locator('.plan-waves__approved')).toHaveText('The build plan for Pantry Pal was approved. GC queued 3 heists: 2 can start now, 1 waits for others. A copy of the plan goes into the repository.');
  await expect(forYouAct(page, 'build')).toHaveAttribute('aria-expanded', 'true');
});

test('once approved the standing band says so and folds the Blueprint to the build plan; a heist begun is Being built, nothing moving under the pointer; Read the Blueprint has no Finish; a new draft opens the walk (owner 2026-12-20)', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const band = page.locator('#plan-standing');
  const road = page.locator('#plan-road');
  const head = page.locator('#plan-standing-head');
  await expect(band).toBeHidden();
  await expect(page.locator('#plan-chapter-next')).toHaveText('Finish ›');

  await page.locator('#plan-build .plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toHaveText(APPROVED_ALL);
  // Plan approved, in green, with its version; the walk folded to the build plan.
  await expect(band).toBeVisible();
  await expect(band).toHaveAttribute('role', 'region');
  await expect(band).toHaveAccessibleName('Plan approved · version 4');
  await expect(page.locator('#plan-standing-says')).toHaveText('5 heists are with the minions. Nothing has started yet.');
  await expect(page.locator('.plan-standing__mark')).toHaveCSS('background-color', await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--done)';
    document.body.append(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  }));
  await expect(road).toBeHidden();
  await expect(page.locator('.plan-chapter__foot')).toBeHidden();
  await expect(page.locator('#plan-chapter-panel')).toHaveAttribute('data-chapter', 'build');
  await expect(page.locator('#plan-build .plan-waves__card')).toHaveCount(5);
  // At the top of the Blueprint pane, the build plan right under it, the
  // band as wide as the build plan's card.
  const [bandBox, chapterBox] = await Promise.all([band.boundingBox(), page.locator('#plan-chapter').boundingBox()]);
  expect(bandBox!.y + bandBox!.height).toBeLessThan(chapterBox!.y);
  expect(Math.abs(bandBox!.width - chapterBox!.width)).toBeLessThanOrEqual(1);

  // A heist begun: Being built; the strip says the same; what the pointer
  // rests on stays where it is.
  const under = (await card(page, 'offline-ticks').boundingBox())!;
  await page.mouse.move(under.x + under.width / 2, under.y + 12);
  const before = await card(page, 'offline-ticks').boundingBox();
  await control(page, '/__plan-build-state?key=shared-list&state=working');
  await expect(head).toHaveText('Being built');
  await expect(page.locator('#plan-standing-says')).toHaveText('0 of 5 merged. A minion is building Shared list.');
  await expect(page.locator('#plan-stage [data-step="build"] .plan-stage__chip')).toHaveText('0 of 5 merged');
  await expect.poll(() => card(page, 'offline-ticks').boundingBox()).toEqual(before);
  await expect(road).toBeHidden();

  // Read the Blueprint: the walk opens at the build plan, the focus stays
  // on the toggle, and the last stop has Back and no Finish.
  const toggle = page.locator('#plan-reader-toggle');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await toggle.click();
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toHaveText(/^Fold the Blueprint/u);
  await expect(road).toBeVisible();
  await expect(page.locator('#plan-tab-build')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#plan-chapter-next')).toBeHidden();
  await expect(page.locator('#plan-chapter-back')).toHaveText('‹ Back: Decisions');
  await expect(page.locator('#plan-chapter-pos')).toHaveText('6 of 6');
  // The owner's choice holds for this plan in this browser.
  await page.reload();
  await expect(head).toHaveText('Being built');
  await expect(road).toBeVisible();
  await toggle.click();
  await expect(road).toBeHidden();

  // Margo drafts a change: the walk opens to read it, and the band says the
  // draft, nothing keeping it back, waits for the owner to agree it (#808).
  await control(page, '/__plan-draft-next');
  await say(page, 'Add a recipe view.', 5);
  await expect(page.locator('#plan-standing-changing')).toHaveText('Version 5 is a draft that waits for you to agree it. The minions keep building what you approved.Go to Agree');
  await expect(head).toHaveText('Being built');
  await expect(road).toBeVisible();
  await expect(page.locator('#plan-stage [data-step="build"] .plan-stage__chip')).toHaveText('0 of 5 merged');
});

test('every refusal is shown in its own words beside Approve, with the next step', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  // [what the mock is asked, the code GC answers, its words, the next step]
  const refusals: readonly (readonly [string, string, string | null] | readonly [string, string, string | null, string])[] = [
    ['build_owner_only', 'Only the owner approves a build plan, on the Plan page. Tell them it is ready.', null],
    ['planner_working', 'Margo is working on Pantry Pal right now. Approve once she has finished, so the plan you approve is the one you read.', null],
    ['build_no_repository', 'Pantry Pal has no repository yet: name it on the Plan page, and GC creates it when you approve.', null],
    ['build_not_ready', 'Version 4 of Pantry Pal is still a draft: agree the Blueprint first, on the Plan page or with Margo, then approve its build plan.', null],
    ['build_stale', 'Shared list changed in the queue a moment ago: read the plan again, then approve.', 'The build plan below says how each heist stands now: read it, then approve what is left.'],
    ['build_newer', 'Margo wrote version 5 after version 4, the one you read: she changed Live updates. Read version 5, then approve it.', 'The build plan below is the newest version now: read it, then approve it.', 'build_stale'],
    ['build_changed', 'This is not the build plan of version 4 as GC keeps it: read it again, then approve what you see.', 'The build plan below is the newest version now: read it, then approve it.'],
    ['build_selection', 'Quick add waits on Shared list and Barcode scanning: tick Shared list and Barcode scanning too, or approve them first.', null],
    ['build_held', '“How do you two sign in?” waits for your answer. Margo isn\'t sure yet how “Sign in” works, so it holds Barcode scanning.', 'Answer it'],
    ['build_overtaken', 'Another approval of Pantry Pal went through a moment ago: read the plan again, then approve what is left.', 'The build plan below says how each heist stands now: read it, then approve what is left.'],
    ['build_too_large', 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.', null],
  ];
  for (const [code, words, next, answered = code] of refusals) {
    await control(page, `/__plan-build-refuse?code=${code}`);
    await approve.locator('.plan-waves__go').click();
    const box = approve.locator('.plan-waves__refusal');
    await expect(box, code).toHaveAttribute('data-code', answered);
    await expect(box).toHaveAttribute('role', 'alert');
    await expect(box.locator('.plan-waves__refusal-words')).toHaveText(words);
    if (next === null) await expect(box.locator('.plan-waves__refusal-next, button')).toHaveCount(0);
    else await expect(box.locator('.plan-waves__refusal-next, button')).toHaveText(next);
  }
  // Cut off while handing over: nothing changed, and the same body goes
  // through once.
  await control(page, '/__plan-build-refuse?code=build_interrupted');
  const beforeCut = await page.locator('#plan-build .plan-waves__grid').innerText();
  await approve.locator('.plan-waves__go').click();
  await expect(approve.locator('.plan-waves__refusal-words')).toHaveText('GC was interrupted while handing the heists over, and nothing changed: approve again.');
  expect(await page.locator('#plan-build .plan-waves__grid').innerText()).toBe(beforeCut);
  expect(await page.locator('#plan-build .plan-waves__tick-box:checked').count()).toBe(5);
  await approve.getByRole('button', { name: 'Approve again' }).click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toHaveText(APPROVED_ALL);
  await expect(page.locator('#plan-build .plan-waves__refusal')).toHaveCount(0);
});

test('Approve says why it waits: no repository, then while Margo works, then while a note sent waits for her, with a way to it', async ({ page }) => {
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  const go = approve.locator('.plan-waves__go');
  await expect(approve.locator('.plan-waves__why-wait')).toHaveText("Pantry Pal has no repository yet, so its build can't start.");
  await expect(go).toHaveAttribute('aria-disabled', 'true');
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await expect(approve.locator('.plan-waves__sentence')).toContainText('GC hands Shared list and Barcode scanning to the minions now.');
  await expect(go).not.toHaveAttribute('aria-disabled', 'true');

  await control(page, '/__plan-turn-hold');
  await page.locator('#plan-input').fill('One more thing about the list.');
  await page.locator('#plan-send').click();
  await expect(approve.locator('.plan-waves__why-wait')).toHaveText('Margo is working on the plan. Approve once she has finished, so what you approve is what you read.');
  await expect(go).toHaveAttribute('aria-disabled', 'true');
  await go.click({ force: true });
  await expect(approve.locator('.plan-waves__approved, .plan-waves__refusal')).toHaveCount(0);
  await control(page, '/__plan-turn-release');
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(go).not.toHaveAttribute('aria-disabled', 'true');

  // A note sent whose turn stopped waits for Margo: Approve says so before
  // the press, in GC's words, with a way to the note.
  await card(page, 'quick-add').locator('.plan-waves__open').click();
  await page.locator('#plan-build [data-focus="addnote:heist:quick-add"]').click();
  await page.keyboard.type('Scan the barcode twice?');
  await page.keyboard.press('Control+Enter');
  await expect(page.locator('#plan-build .plan-note-form')).toHaveCount(0);
  await control(page, '/__plan-turn-fail');
  await page.locator('#plan-sections .plan-notes__sendbtn').click();
  await expect(page.locator('#plan-turn')).toHaveText('ready');
  await expect(approve.locator('.plan-waves__why-wait')).toHaveText('Margo has not closed your note N1 on the heist "quick-add" of the build plan yet: approve once she has, so the plan you approve takes it in.');
  await expect(go).toHaveAttribute('aria-disabled', 'true');
  await approve.getByRole('button', { name: 'Go to your note' }).click();
  await expect(page.locator('#plan-sections .plan-notes [data-note="N1"]')).toBeFocused();
  await expect(page.locator('#plan-sections .plan-notes [data-note="N1"]')).toBeInViewport();
  // She closes it in her next turn, and Approve goes again.
  await page.locator('#plan-input').fill('Go on with my note.');
  await page.locator('#plan-send').click();
  await expect(page.locator('#plan-sections .plan-notes [data-note="N1"] .pp-chip')).toHaveText(/Done|Replied/u);
  await expect(approve.getByRole('button', { name: 'Go to your note' })).toHaveCount(0);
  await expect(go).not.toHaveAttribute('aria-disabled', 'true');
});

test('a heist that stopped is tried again with what waits on it, and one this version dropped is cancelled with the approval', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  await approve.locator('.plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toBeVisible();
  await expect(approve).toHaveCount(0);

  // Only what all it waits for is merged can start, and so stop.
  await control(page, '/__plan-build-state?key=shared-list&state=merged');
  await control(page, '/__plan-build-state?key=live-updates&state=failed');
  await control(page, '/__plan-build-drop?key=sync&title=Sync');
  await expect(approve.locator('.plan-waves__lead')).toHaveText('Approve what changed');
  await expect(page.locator('#plan-build .plan-waves__approved')).toHaveCount(0);
  await expect(card(page, 'live-updates')).toHaveAttribute('data-tone', 'stopped');
  // GC's words carry the reason; the card says what trying again means and
  // leads to the job on BUILD.
  await expect(card(page, 'live-updates').locator('.plan-waves__row .plan-waves__chip')).toHaveText('Failed: it ended without a pull request to merge');
  await expect(card(page, 'live-updates').locator('.plan-waves__handover')).toHaveText('Try it again hands it to a new minion, who starts from the beginning.');
  await expect(card(page, 'live-updates').getByRole('link', { name: 'See Live updates on BUILD' })).toHaveAttribute('href', /^\/\?job=/u);
  const retry = card(page, 'live-updates').getByRole('checkbox', { name: 'Try Live updates again: a new minion starts it from the beginning' });
  await expect(retry).not.toBeChecked();
  // The tick stands under the status in the narrow card: neither is squeezed
  // into broken words.
  const [chipBox, tickBox] = await Promise.all([card(page, 'live-updates').locator('.plan-waves__row .plan-waves__chip').boundingBox(), card(page, 'live-updates').locator('.plan-waves__row .plan-waves__tick').boundingBox()]);
  expect(tickBox!.y).toBeGreaterThanOrEqual(chipBox!.y + chipBox!.height);
  await expect(page.locator('#plan-build .plan-waves__dropped-item')).toHaveText(['Sync — Approved before, not started. The next approval cancels it.']);
  await expect(approve.locator('.plan-waves__sentence')).toHaveText('GC cancels Sync, which this version no longer has.');
  await retry.check();
  await expect(approve.locator('.plan-waves__left li')).toHaveText(['GC hands Offline ticks over again too: it waits on Live updates.']);
  await expect(approve.locator('.plan-waves__sentence')).toHaveText('GC hands Live updates to the minions now. It comes back as a pull request for you to merge. GC also cancels Sync, which this version no longer has.');
  await approve.locator('.plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toHaveText('The build plan for Pantry Pal was approved. GC queued 2 heists: 1 can start now, 1 waits for others. Live updates goes again: the earlier hand-over failed or was cancelled. Offline ticks replaces the one handed over before, which had not started. Sync is no longer in the plan and was cancelled before it started.');
  await expect(page.locator('#plan-build .plan-waves__dropped')).toHaveCount(0);
  await expect(card(page, 'live-updates').locator('.plan-waves__row')).toHaveText(QUEUED);
});

test('the frame that scrolls does not scroll at 1440, and the hint shows only when a column is out of sight', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const frame = page.locator('#plan-build .plan-waves__frame');
  const more = page.locator('#plan-build .plan-waves__more');
  expect(await frame.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await expect(more).toBeHidden();
  // At 1100 the Blueprint pane is too narrow for three 220px columns (look
  // C: two panes from 1100 up): the waves stand one under the other, and
  // the hint stays hidden.
  await page.setViewportSize({ width: 1100, height: 900 });
  await expect.poll(() => frame.evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await expect(more).toBeHidden();
  // The large view's wider columns beside a card's panel are wider than the
  // frame there: a column is out of sight, and the hint shows.
  await page.locator('#plan-build').getByRole('button', { name: 'Expand' }).click();
  const layer = page.locator('dialog.plan-waves-layer');
  await layer.locator('.plan-waves__card[data-key="shared-list"] .plan-waves__open').click();
  const wide = layer.locator('.plan-waves__frame');
  await expect.poll(() => wide.evaluate((node) => node.scrollWidth > node.clientWidth + 1)).toBe(true);
  await expect(layer.locator('.plan-waves__more')).toBeVisible();
});

test('the Build plan chapter scrolls no way sideways at 1280, 1440 and 200%; approving every heist puts GC\'s words whole in sight with the focus (review 2026-12-19)', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const panel = page.locator('#plan-chapter-panel');
  const sideways = (): Promise<number> => panel.evaluate((node) => node.scrollWidth - node.clientWidth);
  // 200% zoom is 720 by 450 CSS pixels.
  for (const [width, height] of [[1280, 800], [720, 450], [1440, 900]] as const) {
    await page.setViewportSize({ width, height });
    await buildChapter(page);
    await expect.poll(sideways, `${width}x${height}`).toBe(0);
  }
  // Every heist approved: Approve goes, and GC's words stand over the
  // waves, their first line not under the chapter's top.
  await page.locator('#plan-build .plan-waves__go').click();
  const told = page.locator('#plan-build .plan-waves__approved');
  await expect(told).toHaveText(APPROVED_ALL);
  await expect(page.locator('#plan-build .plan-waves__go')).toHaveCount(0);
  await expect(told).toBeFocused();
  await expect.poll(async () => {
    const [box, frame] = await Promise.all([told.boundingBox(), panel.boundingBox()]);
    return box!.y >= frame!.y - 0.5 && box!.y + box!.height <= frame!.y + frame!.height + 0.5;
  }).toBe(true);
});

test('expanded, a lone heist of seven requirements takes the row, never narrower than in the chapter, its requirements in columns of short lines, all seven shown (owner and lead 2026-12-19)', async ({ page }) => {
  await control(page, '/__plan-build-size?heists=1&requirements=7');
  await page.setViewportSize({ width: 2000, height: 1240 });
  await agreedPlan(page);
  const width = (selector: string) => page.locator(selector).first().evaluate((node) => Math.round(node.getBoundingClientRect().width));
  const inChapter = await width('#plan-build .plan-waves__card');
  await page.locator('#plan-build').getByRole('button', { name: 'Expand' }).click();
  const layer = page.locator('dialog.plan-waves-layer');
  await expect(layer).toBeVisible();
  const lone = (): Promise<{ readonly card: number; readonly row: number; readonly ids: readonly string[]; readonly more: number; readonly columns: number; readonly widest: number }> => layer.evaluate((root) => {
    const card = root.querySelector('.plan-waves__card')!;
    const lines = [...card.querySelectorAll<HTMLElement>('.plan-waves__build')];
    return {
      card: Math.round(card.getBoundingClientRect().width),
      row: Math.round(root.querySelector('.plan-waves__cards')!.getBoundingClientRect().width),
      ids: lines.map((line) => line.querySelector('.plan-waves__rid')!.textContent ?? ''),
      more: card.querySelectorAll('.plan-waves__more-reqs').length,
      columns: new Set(lines.map((line) => Math.round(line.getBoundingClientRect().left))).size,
      widest: Math.max(...lines.map((line) => line.getBoundingClientRect().width)),
    };
  });
  for (const [w, h] of [[2000, 1240], [1440, 900]] as const) {
    await page.setViewportSize({ width: w, height: h });
    await expect.poll(async () => (await lone()).columns, `${w}`).toBeGreaterThanOrEqual(2);
    const seen = await lone();
    // It was a 560px card in a 1930px view, narrower than in the chapter.
    expect(seen.card, `${w}: the whole row`).toBeGreaterThanOrEqual(seen.row - 2);
    if (w === 2000) expect(seen.card).toBeGreaterThanOrEqual(inChapter);
    expect([seen.ids, seen.more], `${w}`).toEqual([['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'], 0]);
    // Its lines stay short: no requirement line wider than about 80 characters.
    expect(seen.widest, `${w}: line width`).toBeLessThanOrEqual(660);
  }
});

test('expanded, five heists in three waves share the room: each column wider than before, none past 560px, all in sight, the lines drawn (owner 2026-12-19)', async ({ page }) => {
  await page.setViewportSize({ width: 2000, height: 1240 });
  await agreedPlan(page);
  await page.locator('#plan-build').getByRole('button', { name: 'Expand' }).click();
  const layer = page.locator('dialog.plan-waves-layer');
  await expect(layer).toBeVisible();
  const columns = await layer.locator('.plan-waves__col').evaluateAll((cols) => cols.map((col) => Math.round(col.getBoundingClientRect().width)));
  expect(columns).toHaveLength(3);
  for (const column of columns) {
    expect(column).toBeGreaterThan(400);
    expect(column).toBeLessThanOrEqual(560);
  }
  expect(await layer.locator('.plan-waves__frame').evaluate((node) => node.scrollWidth <= node.clientWidth + 1)).toBe(true);
  await expect(layer.locator('.plan-waves__more')).toBeHidden();
  await expect.poll(() => layer.locator('.plan-waves__line').count()).toBeGreaterThanOrEqual(4);
});

test('in the large view, what is under the pointer stays when the Approve box comes back', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  await page.locator('#plan-build .plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toBeVisible();
  await expect(page.locator('#plan-build .plan-waves__approve')).toHaveCount(0);
  await page.locator('#plan-build').getByRole('button', { name: 'Expand' }).click();
  const layer = page.locator('dialog.plan-waves-layer');
  await expect(layer).toBeVisible();
  const target = layer.locator('.plan-waves__card[data-key="live-updates"]');
  const box = (await target.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + 12);
  const before = (await target.boundingBox())!;
  // Barcode scanning stops: Approve comes back above the waves.
  await control(page, '/__plan-build-state?key=barcode-scanning&state=failed');
  await expect(layer.locator('.plan-waves__approve')).toBeVisible();
  // The room under the box is laid out on the next frame, then the view scrolls.
  await expect.poll(async () => Math.abs((await target.boundingBox())!.y - before.y)).toBeLessThanOrEqual(1);
});

test('a screen reader hears the tick as a checkbox with its state, and each description once', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const client = await page.context().newCDPSession(page);
  const ax = async () => (await client.send('Accessibility.getFullAXTree')).nodes as readonly {
    readonly role?: { readonly value?: string }; readonly name?: { readonly value?: string }; readonly description?: { readonly value?: string };
    readonly properties?: readonly { readonly name: string; readonly value?: { readonly value?: unknown } }[];
  }[];
  const find = (nodes: Awaited<ReturnType<typeof ax>>, role: string, name: string) => nodes.find((node) => node.role?.value === role && node.name?.value === name);
  const checked = (node: { readonly properties?: readonly { readonly name: string; readonly value?: { readonly value?: unknown } }[] } | undefined): unknown => node?.properties?.find((property) => property.name === 'checked')?.value?.value;
  let nodes = await ax();
  expect(checked(find(nodes, 'checkbox', 'Build Quick add'))).toBe('true');
  await card(page, 'quick-add').getByRole('checkbox').uncheck();
  nodes = await ax();
  expect(checked(find(nodes, 'checkbox', 'Build Quick add'))).toBe('false');
  const quick = find(nodes, 'button', 'Quick add');
  expect(quick?.description?.value).toContain('R3 Adding something takes one scan');
  expect(quick?.description?.value).not.toContain('Build Quick add');
  expect(quick?.description?.value).not.toContain('Build it');

  // A stopped card says its status once, and the try-again sentence once.
  await page.locator('#plan-build .plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toBeVisible();
  await control(page, '/__plan-build-state?key=shared-list&state=merged');
  await control(page, '/__plan-build-state?key=live-updates&state=failed');
  await expect(card(page, 'live-updates')).toHaveAttribute('data-tone', 'stopped');
  nodes = await ax();
  const live = find(nodes, 'button', 'Live updates');
  const description = live?.description?.value ?? '';
  expect(description.split('Failed: it ended without a pull request to merge').length - 1).toBe(1);
  expect(description.split('Try it again').length - 1).toBe(1);
  expect(description.split('starts from the beginning').length - 1).toBe(1);
  const retry = find(nodes, 'checkbox', 'Try Live updates again: a new minion starts it from the beginning');
  expect(retry).toBeTruthy();
  expect(checked(retry)).toBe('false');
});

test('a stopped heist opens its job on BUILD, and a job the board does not hold says so', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  await page.locator('#plan-build .plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toBeVisible();
  await control(page, '/__plan-build-state?key=shared-list&state=failed');
  const link = card(page, 'shared-list').getByRole('link', { name: 'See Shared list on BUILD' });
  await expect(link).toHaveAttribute('href', '/?job=job-1');
  await link.click();
  await expect(page).toHaveURL(/\/\?job=job-1$/u);
  const row = page.locator('.board-job[data-job-id="job-1"]');
  await expect(row).toBeVisible();
  await expect(row.locator(':scope > .board-job__head .board-job__toggle')).toBeFocused();
  await page.goto('/?job=no-such-job');
  const missing = page.locator('#board-job-missing');
  await expect(missing).toHaveText('That heist is no longer on the board.');
  await expect(missing).toBeFocused();
});

test('on a phone the waves are one column read top to bottom, nothing scrolls sideways, every control is 44px tall, and a card opens as a sheet', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const build = page.locator('#plan-build');
  await expect(build.locator('.plan-waves__card')).toHaveCount(5);
  const lefts = await build.locator('.plan-waves__card').evaluateAll((nodes) => nodes.map((node) => Math.round(node.getBoundingClientRect().left)));
  expect(new Set(lefts).size).toBe(1);
  const tops = await build.locator('.plan-waves__card').evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().top));
  expect([...tops].sort((a, b) => a - b)).toEqual(tops);
  const sideways = async (): Promise<boolean> => page.evaluate(() => [document.documentElement, ...document.querySelectorAll<HTMLElement>('#plan-build, #plan-build *')].some((node) => node.scrollWidth > node.clientWidth + 1 && getComputedStyle(node).overflowX !== 'hidden' && node.clientWidth > 0));
  expect(await sideways()).toBe(false);
  await expect(build.locator('.plan-waves__lines')).toBeHidden();
  await expect(build.locator('.plan-waves__large')).toBeHidden();
  const heights = async (selector: string): Promise<readonly number[]> => {
    const boxes = await page.locator(selector).evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
    expect(boxes.length, selector).toBeGreaterThan(0);
    return boxes;
  };
  // Nothing to wait for: no empty line under Approve.
  await expect(build.locator('.plan-waves__why-wait')).toBeHidden();
  // FOR YOU's build plan row is a thumb's target too, its short word on a
  // phone (owner ruling 2026-12-19, option A).
  const open = forYouAct(page, 'build');
  await expect.poll(() => open.evaluate((button) => (button as HTMLElement).innerText)).toBe('Open');
  expect((await open.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  for (const selector of ['#plan-build .plan-waves__tick', '#plan-build .plan-waves__copy-tick', '#plan-build .plan-waves__go', '#plan-build .plan-waves__card']) {
    expect((await heights(selector)).every((height) => height >= 44), selector).toBe(true);
  }
  await card(page, 'quick-add').locator('.plan-waves__open').click();
  const panel = page.locator('#plan-waves-panel');
  await expect(panel.locator('.plan-waves__p-title')).toHaveText('Quick add');
  await expect(panel.locator('.plan-waves__p-title')).toBeInViewport();
  for (const selector of ['#plan-waves-panel .plan-flow__btn', '#plan-waves-panel .plan-waves__p-links button']) {
    expect((await heights(selector)).every((height) => height >= 44), selector).toBe(true);
  }
  expect(await sideways()).toBe(false);
  await page.keyboard.press('Escape');
  await expect(panel).toHaveCount(0);
  await expect(card(page, 'quick-add').locator('.plan-waves__open')).toBeFocused();
  await build.locator('.plan-waves__go').click();
  await expect(build.locator('.plan-waves__approved')).toHaveText(APPROVED_ALL);
  await expect(card(page, 'shared-list').locator('.plan-waves__row')).toHaveText(QUEUED);
  // After the approval: FOR YOU's row is yellow while GC hands the heists
  // over. A stopped heist is counted in coral on the standing band (the
  // walk, and its road's dots, folded under it: owner 2026-12-20); a ready
  // one is FOR YOU's green merge row, its link 44px tall.
  const colour = (name: string): Promise<string> => page.evaluate((variable) => {
    const probe = document.createElement('span');
    probe.style.background = `var(${variable})`;
    document.body.append(probe);
    const value = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return value;
  }, name);
  await expect(forYouRow(page, 'answered')).toContainText('GC is on it');
  await control(page, '/__plan-build-state?key=shared-list&state=failed');
  const stopped = page.locator('#plan-standing-stopped');
  await expect(stopped).toHaveText('1 stopped');
  expect(await stopped.evaluate((node) => getComputedStyle(node).backgroundColor)).toBe(await colour('--alert'));
  await expect(page.locator('#plan-road')).toBeHidden();
  await control(page, '/__plan-build-state?key=shared-list&state=ready-to-merge');
  const ready = forYouRow(page, 'pr');
  await expect(ready).toContainText('Shared list is ready to merge');
  await expect.poll(() => forYouAct(page, 'pr').evaluate((button) => (button as HTMLElement).innerText)).toBe('PR ↗');
  expect((await forYouAct(page, 'pr').boundingBox())!.height).toBeGreaterThanOrEqual(44);
  expect(await ready.evaluate((node) => getComputedStyle(node).borderLeftColor)).toBe(await colour('--done'));
  await expect(stopped).toBeHidden();
});


test('a change to work that started: changes are cut on the card and whole in the panel, and ticking it makes the change', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  await approve.locator('.plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toBeVisible();
  await control(page, '/__plan-build-state?key=shared-list&state=working');
  await control(page, '/__plan-build-handover?key=shared-list&handover=started');
  const long = 'One list on a small server that both phones open, and each of you adds things by scanning a barcode or typing a few letters, so nobody buys a double for a month.';
  await control(page, `/__plan-build-change?key=shared-list&what=${encodeURIComponent('What it builds now says')}&now=${encodeURIComponent(long)}&before=${encodeURIComponent('One list on a small server.')}`);
  const shared = card(page, 'shared-list');
  await expect(approve.locator('.plan-waves__lead')).toHaveText('Approve what changed');
  await expect(shared.locator('.plan-waves__handover')).toContainText('Changed since you approved it: 1 thing');
  await expect(shared.locator('.plan-waves__handover')).toContainText('changes it: ticking it queues the change');
  const cut = shared.locator('.plan-waves__changes li');
  await expect(cut).toHaveCount(1);
  await expect(cut).toContainText('…');
  expect((await cut.innerText()).length).toBeLessThan(long.length);
  expect(await cut.innerText()).not.toContain('fresh minion');
  await expect(shared.locator('.plan-waves__tick')).toHaveText("Make the change once it's merged");
  const tick = shared.getByRole('checkbox', { name: 'Make the change to Shared list once its first version is merged' });
  await expect(tick).toBeChecked();
  await expect(approve.locator('.plan-waves__sentence')).toHaveText("GC changes Shared list once its first version is merged. It comes back as a pull request for you to merge.");
  // The panel lists the whole line.
  await shared.locator('.plan-waves__open').click();
  const panel = page.locator('#plan-waves-panel');
  await expect(panel.locator('.plan-waves__changes--panel li')).toHaveText(`What it builds now says ${long} (before: One list on a small server.)`);
  await expect(panel.locator('.plan-waves__changes-part .plan-waves__p-label')).toHaveText('Changed since you approved it: 1 thing');
  await panel.locator('.plan-flow__close').click();
  // Once the first version is merged, the change goes at once.
  await control(page, '/__plan-build-state?key=shared-list&state=merged');
  await expect(shared.locator('.plan-waves__tick')).toHaveText('Make the change');
  await expect(shared.getByRole('checkbox', { name: 'Make the change to Shared list' })).toBeChecked();
  await expect(approve.locator('.plan-waves__sentence')).toHaveText('GC changes Shared list now. It comes back as a pull request for you to merge.');
});

test('a dropped heist that started can be taken out: off by default, its waiters and same-work heists named, its own sentence over Approve', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  await approve.locator('.plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toBeVisible();
  await control(page, '/__plan-build-drop?key=sync&title=Sync&started=1&covers=R4&moves=quick-add&sameWork=offline-ticks');
  await control(page, '/__plan-build-drop?key=export&title=Export&started=1&covers=R3');
  const dropped = (key: string) => page.locator(`#plan-build .plan-waves__dropped-item[data-key="${key}"]`);
  const outBox = dropped('sync').getByRole('checkbox', { name: 'Take Sync out' });
  const otherBox = dropped('export').getByRole('checkbox', { name: 'Take Export out' });
  await expect(outBox).not.toBeChecked();
  await expect(otherBox).not.toBeChecked();
  await expect(dropped('sync').locator('.plan-waves__dropped-note')).toContainText([
    'It finishes first and is taken out after. To stop it now instead, ask Gru.',
    'Still waited on by Quick add.',
    'Builds the same requirements: Offline ticks.',
  ]);
  await outBox.check();
  await expect(approve.locator('.plan-waves__sentence')).toHaveText('GC takes Sync out of pantry-pal.');
  await expect(approve.locator('.plan-waves__go')).toHaveText('Approve 1 of 2');
  await approve.locator('.plan-waves__go').click();
  await expect(page.locator('#plan-build .plan-waves__approved')).toBeVisible();
  // The take-out is under way: its progress is told, and no second tick is offered.
  await expect(dropped('sync').locator('.plan-waves__tick')).toHaveCount(0);
  await expect(dropped('sync').locator('.plan-waves__handover')).toContainText('take-out follows once this is merged');
  await control(page, '/__plan-build-state?key=sync&state=merged');
  await expect(dropped('sync').locator('.plan-waves__handover')).toContainText('take-out is queued');
  await expect(dropped('sync')).not.toContainText('It finishes first and is taken out after.');
  await control(page, '/__plan-build-takeout?key=sync&state=merged');
  await expect(dropped('sync')).toHaveCount(0);
});

test('an unreadable status shows its line as an alert, marks cards unknown, and blocks Approve', async ({ page }) => {
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  await control(page, '/__plan-build-unreadable?on=1');
  const alert = page.locator('#plan-build .plan-waves__status-unreadable');
  await expect(alert).toHaveAttribute('role', 'alert');
  await expect(alert).toContainText("GC can't tell how this build stands: ask Gru to look into it.");
  await expect(page.locator('#plan-build .plan-waves__row')).toHaveText(Array.from({ length: 5 }, () => "GC says something this page doesn't know: reload it."));
  await expect(page.locator('#plan-build .plan-waves__tick-box')).toHaveCount(0);
  await expect(approve.locator('.plan-waves__go')).toHaveAttribute('aria-disabled', 'true');
  await expect(approve.locator('.plan-waves__why-wait')).toHaveText("GC can't tell how this build stands: ask Gru to look into it.");
  await control(page, '/__plan-build-unreadable?on=0');
  await expect(alert).toHaveCount(0);
  await expect(approve.locator('.plan-waves__go')).not.toHaveAttribute('aria-disabled', 'true');
});

test('a game plan profile select is reachable by real mouse click on desktop and changes the choice without opening the card', async ({ page }) => {
  await control(page, '/__plan-game-dev?mode=profiles');
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const build = page.locator('#plan-build');
  await expect(build.locator('.plan-waves__mode')).toHaveText('GAME DEV');
  const shared = card(page, 'shared-list');
  const select = shared.locator('.plan-waves__profile-select');
  await expect(select).toBeVisible();
  await expect(select).toHaveValue('designer');
  const style = await select.evaluate((node) => {
    const computed = getComputedStyle(node);
    return { fontSize: Number.parseFloat(computed.fontSize), textTransform: computed.textTransform, letterSpacing: computed.letterSpacing };
  });
  expect(style.fontSize).toBeGreaterThanOrEqual(14);
  expect(style.fontSize).toBeLessThanOrEqual(16);
  expect(style.textTransform).toBe('none');
  expect(['0px', 'normal']).toContain(style.letterSpacing);
  // A real pointer click must hit the select, not the card's title overlay.
  await select.click();
  await select.selectOption('engineer');
  await expect(select).toHaveValue('engineer');
  await expect(page.locator('#plan-waves-panel')).toHaveCount(0);
  // The choice is sent with the approval and the plan hands over.
  await build.locator('.plan-waves__go').click();
  await expect(build.locator('.plan-waves__approved')).toBeVisible();
});

test.describe('a game plan profile select on a touch phone', () => {
  test.use({ hasTouch: true, isMobile: true });

  test('can be tapped at 390x844, stays in its card, and is a 44px target', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await control(page, '/__plan-game-dev?mode=profiles');
    await control(page, '/__plan-build-repo?name=pantry-pal');
    await agreedPlan(page);
    const build = page.locator('#plan-build');
    await expect(build.locator('.plan-waves__mode')).toHaveText('GAME DEV');
    const shared = card(page, 'shared-list');
    const select = shared.locator('.plan-waves__profile-select');
    await expect(select).toBeVisible();
    const [cardBox, selectBox] = await Promise.all([shared.boundingBox(), select.boundingBox()]);
    expect(selectBox!.height).toBeGreaterThanOrEqual(44);
    expect(selectBox!.width).toBeLessThanOrEqual(cardBox!.width + 1);
    // A real touch tap must hit the select, not the card's title overlay.
    await select.tap();
    await select.selectOption('quick');
    await expect(select).toHaveValue('quick');
    await expect(page.locator('#plan-waves-panel')).toHaveCount(0);
    for (const selector of ['#plan-build .plan-waves__profile-select', '#plan-build .plan-waves__tick', '#plan-build .plan-waves__go']) {
      const heights = await page.locator(selector).evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
      expect(heights.length, selector).toBeGreaterThan(0);
      expect(heights.every((height) => height >= 44), selector).toBe(true);
    }
  });
});

test('a game plan\'s waves stand one under the other when the chapter panel is too narrow for 220px columns, so each profile reads whole; 1440 and 1280 keep their columns (review 2026-12-19)', async ({ page }) => {
  await control(page, '/__plan-game-dev?mode=profiles');
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const read = () => page.evaluate(() => {
    const cards = [...document.querySelectorAll<HTMLElement>('#plan-build .plan-waves__card')].map((node) => node.getBoundingClientRect());
    // A closed select's scrollWidth is its clientWidth: measure its words
    // in its own font against the room left of its arrow.
    const cut = [...document.querySelectorAll<HTMLSelectElement>('#plan-build .plan-waves__profile-select')].filter((select) => {
      const style = getComputedStyle(select);
      const probe = document.createElement('span');
      probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font:${style.font};letter-spacing:${style.letterSpacing}`;
      probe.textContent = select.selectedOptions[0]?.textContent ?? '';
      document.body.append(probe);
      const words = probe.getBoundingClientRect().width;
      probe.remove();
      return words > select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
    }).map((select) => select.selectedOptions[0]?.textContent ?? '');
    const panel = document.querySelector('#plan-chapter-panel')!;
    return {
      columns: new Set(cards.map((box) => Math.round(box.left))).size,
      narrowest: Math.min(...cards.map((box) => box.width)),
      cut,
      sideways: Math.max(panel.scrollWidth - panel.clientWidth, document.documentElement.scrollWidth - document.documentElement.clientWidth),
      lines: getComputedStyle(document.querySelector('#plan-build .plan-waves__lines')!).display,
    };
  });
  for (const [width, height] of [[1440, 900], [1280, 800]] as const) {
    await page.setViewportSize({ width, height });
    await buildChapter(page);
    await expect.poll(async () => (await read()).columns, `${width}x${height}`).toBe(3);
    expect((await read()).lines, `${width}x${height}`).not.toBe('none');
  }
  // 200% zoom is 720 by 450 CSS pixels: the panel is too narrow for three
  // 220px columns.
  await page.setViewportSize({ width: 720, height: 450 });
  await buildChapter(page);
  await expect.poll(async () => (await read()).columns).toBe(1);
  const narrow = await read();
  expect(narrow.narrowest).toBeGreaterThanOrEqual(220);
  expect(narrow.cut).toEqual([]);
  expect(narrow.sideways).toBeLessThanOrEqual(0);
  expect(narrow.lines).toBe('none');
});

test('a game plan whose Blueprint predates game mode offers each heist a profile, engineer by default, and approves', async ({ page }) => {
  await control(page, '/__plan-game-dev?mode=missing');
  await control(page, '/__plan-build-repo?name=pantry-pal');
  await agreedPlan(page);
  const build = page.locator('#plan-build');
  await expect(build.locator('.plan-waves__mode')).toHaveText('GAME DEV');
  const selects = build.locator('.plan-waves__profile-select');
  await expect(selects).toHaveCount(5);
  for (const select of await selects.all()) await expect(select).toHaveValue('engineer');
  await expect(build.locator('.plan-waves__missing-profiles')).toContainText('so each goes as engineer unless you pick another');
  await selects.first().selectOption('designer');
  await expect(build.locator('.plan-waves__missing-profiles')).not.toContainText('Shared list');
  await expect(build.locator('.plan-waves__go')).not.toHaveAttribute('aria-disabled', 'true');
  const approved = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/build/approve'));
  await build.locator('.plan-waves__go').click();
  const sent = (await approved).postDataJSON() as { readonly profiles?: Readonly<Record<string, string>> };
  expect(sent.profiles).toEqual({ 'shared-list': 'designer', 'barcode-scanning': 'engineer', 'quick-add': 'engineer', 'live-updates': 'engineer', 'offline-ticks': 'engineer' });
});
