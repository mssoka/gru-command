import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { answerQuestions, forYouAct } from './for-you.js';

/**
 * A plan without a repository (#693 phase 3) against the mock's
 * new-repository mode (web/mock/plans.ts, /__plan-new-repo): Margo's build
 * plan starts with the heist that sets the repository up; Approve names the
 * repository GC creates, in GC's words, and waits on a name the host has
 * already; the press shows each step; a try that fails is one line on the
 * page and on FOR YOU, with Try again and Use another name; another name
 * then creates it and hands the heists over, and the set-up card says when
 * the host said CI can't run there. On a phone, one column and 44px
 * controls.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';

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

/** Pantry Pal, no repository, agreed with Margo: version 4. `game`: the
 * owner ticks "This is a game" on New plan (the form's shot goes there, as
 * `formShot`). */
async function agreedPlan(page: Page, game: TestInfo | null = null, formShot = 'game-new-plan'): Promise<string> {
  await page.goto('/');
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#chat-view')).toBeVisible();
  await page.goto('/plan');
  await page.locator('#plan-new-name').fill('Pantry Pal');
  if (game !== null) {
    // There while no repository is picked (the page test covers a picked
    // one hiding it), and off until ticked.
    await expect(page.locator('#plan-new-game-field')).toBeVisible();
    await expect(page.locator('#plan-new-game')).not.toBeChecked();
    await expectThemedGameBox(page);
    await page.locator('#plan-new-game').check();
    await expectThemedGameBox(page);
    const [fieldBox, formBox] = await Promise.all([page.locator('#plan-new-game-field').boundingBox(), page.locator('#plan-new-form').boundingBox()]);
    expect(fieldBox!.height).toBeGreaterThanOrEqual(44);
    expect(fieldBox!.x + fieldBox!.width).toBeLessThanOrEqual(formBox!.x + formBox!.width + 1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
    await page.locator('#plan-new-form').screenshot({ path: game.outputPath('new-repo', `${formShot}.png`) });
  }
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
  await say(page, 'Yes, I agree with all of it.', 4);
  // The Blueprint at its Build plan chapter, where Approve is (owner ruling
  // 2026-12-19, look C): a later read leaves the owner where they were.
  if (await page.locator('#plan-show-doc').isVisible()) await page.locator('#plan-show-doc').click();
  await page.locator('#plan-tab-build').click();
  await expect(page.locator('#plan-tab-build')).toHaveAttribute('aria-selected', 'true');
  return new URL(page.url()).pathname;
}

/** "This is a game" is the waves' own themed box ("Build it"), not the
 * browser's: an ink outline 20px square, filled with ink when ticked, in a
 * 44px label. */
async function expectThemedGameBox(page: Page): Promise<void> {
  const box = page.locator('#plan-new-game');
  const look = (): Promise<readonly string[]> => box.evaluate((node) => {
    const style = getComputedStyle(node);
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;background:var(--ink);color:var(--ink)';
    node.parentElement!.append(probe);
    const ink = getComputedStyle(probe).backgroundColor;
    probe.remove();
    // 2.5px reads as 2px at 1x, as the waves' own box does.
    return [style.appearance, style.width, style.height, parseFloat(style.borderTopWidth) >= 2 ? 'thick' : style.borderTopWidth, style.borderTopColor === ink ? 'ink' : style.borderTopColor, (node as HTMLInputElement).checked ? (style.backgroundColor === ink ? 'ink' : style.backgroundColor) : 'unticked'];
  });
  // Polled: the reduced-motion rule leaves every property a 0.01ms
  // transition, so the fill lands a frame after the tick.
  const ticked = await box.isChecked();
  await expect.poll(look).toEqual(['none', '20px', '20px', 'thick', 'ink', ticked ? 'ink' : 'unticked']);
  expect((await page.locator('#plan-new-game-field').boundingBox())!.height).toBeGreaterThanOrEqual(44);
}

async function shot(page: Page, info: TestInfo, name: string): Promise<void> {
  // Approve's box at the top of the view, under the bar.
  await page.evaluate(() => {
    const box = document.querySelector('#plan-build .plan-waves__approve') ?? document.querySelector('#plan-build');
    box?.scrollIntoView({ block: 'start' });
    box?.closest<HTMLElement>('[class*="scroll"], main, section')?.scrollBy(0, -80);
  });
  await page.screenshot({ path: info.outputPath('new-repo', `${name}.png`) });
}

test.beforeEach(async ({ page }) => {
  await control(page, '/__reset');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
});

test.afterAll(async ({ request }) => {
  await request.post(`${MOCK_BASE}/__reset`, { headers: { authorization: `Bearer ${MOCK_TOKEN}` } });
});

test('Approve names the repository GC creates; a failure is one line here and on FOR YOU; another name creates it and hands the heists over', async ({ page }, info) => {
  await control(page, '/__plan-new-repo?slow=300&ci=off');
  const path = await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  const block = approve.locator('.plan-new-repo');

  // The build plan starts by setting the repository up.
  await expect(page.locator('#plan-build .plan-waves__card[data-key="set-up"]')).toContainText('Set up the repository');
  // Before the press: GC's name, GC's sentence, Approve ready.
  await expect(block.locator('#plan-new-repo-name')).toHaveValue('pantry-pal');
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
  await expect(approve.locator('.plan-waves__why-wait')).toHaveText('');
  await expect(approve.locator('.plan-waves__sentence')).toContainText('in pantry-pal');
  await shot(page, info, '1-before-the-press');

  // A sign-in that can't do what GC needs: the line to run, then Check again.
  await control(page, '/__plan-new-repo-scope?workflow=missing');
  await block.locator('#plan-new-repo-name').fill('pantry-pal-x');
  await block.locator('#plan-new-repo-name').fill('pantry-pal');
  await expect(block.locator('.plan-new-repo__sentence-words')).toHaveText('gh\'s sign-in can\'t push the CI file a new repository needs: run the line below, then check again.');
  await expect(block.locator('.plan-new-repo__terminal-line')).toHaveText('gh auth refresh -h github.com -s workflow');
  await expect(approve.locator('.plan-waves__go')).toHaveAttribute('aria-disabled', 'true');
  await shot(page, info, '1b-sign-in');
  await control(page, '/__plan-new-repo-scope?workflow=ok');
  await block.getByRole('button', { name: 'Check again' }).click();
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
  await expect(block.getByRole('button', { name: 'Check again' })).toBeHidden();

  // A name the host has already: Approve waits, in GC's words.
  await control(page, '/__plan-new-repo-taken?name=pantry');
  await block.locator('#plan-new-repo-name').fill('pantry');
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('pantry is taken on GitHub (mona/pantry). Choose another name.');
  await expect(approve.locator('.plan-waves__why-wait')).toHaveText('Waiting for a name GC can use: see under the name.');
  await expect(approve.locator('.plan-waves__go')).toHaveAttribute('aria-disabled', 'true');
  await shot(page, info, '2-name-taken');

  // The press, failing at the host: each step shown, then one line.
  await block.locator('#plan-new-repo-name').fill('pantry-pal');
  await expect(approve.locator('.plan-waves__why-wait')).toHaveText('');
  await control(page, `/__plan-new-repo-fail?step=remote&words=${encodeURIComponent('GitHub refused to create pantry-pal: gh\'s sign-in may not create repositories for mona. Sign it in again with `gh auth login --hostname github.com`, or ask whoever manages mona on GitHub to allow it, then try again.')}`);
  await approve.locator('.plan-waves__go').click();
  await expect(block.locator('.plan-new-repo__step[aria-current="step"]')).toBeVisible();
  await expect(block.locator('#plan-new-repo-name')).toBeDisabled();
  await shot(page, info, '3-creating');
  const failure = block.locator('.plan-new-repo__failure');
  await expect(failure.locator('.plan-new-repo__failure-words')).toHaveText('GitHub refused to create pantry-pal: gh\'s sign-in may not create repositories for mona. Sign it in again with the line below, or ask whoever manages mona on GitHub to allow it, then try again.');
  // The command alone, where to run it, and Copy.
  await expect(failure.locator('.plan-new-repo__terminal-how')).toHaveText('On the computer GC runs on, open the Terminal app, paste this line and press Enter:');
  await expect(failure.locator('.plan-new-repo__terminal-line')).toHaveText('gh auth login --hostname github.com');
  await expect(approve.locator('.plan-waves__refusal')).toHaveCount(0);
  // One button for each thing: Approve is the one Try again.
  await expect(failure.getByRole('button')).toHaveText(['Copy', 'Use another name']);
  // Refused at the remote step: nothing was made on GitHub, so nothing stays.
  await expect(failure.locator('.plan-new-repo__stays')).toHaveCount(0);
  await expect(approve.locator('.plan-waves__go')).toHaveText('Try again');
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await failure.getByRole('button', { name: 'Copy the line gh auth login --hostname github.com' }).click();
  await expect(failure.locator('.plan-new-repo__copied')).toHaveText('Copied.');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe('gh auth login --hostname github.com');
  await shot(page, info, '4-failed');

  // FOR YOU says it too, and leads back.
  await page.goto('/');
  const row = page.locator('#board-owner .board-owner__row--plan-repository');
  await expect(row.locator('.board-owner__plan-headline')).toHaveText('GC couldn\'t create pantry-pal for Pantry Pal');
  await expect(row.locator('.board-owner__plan-consequence')).toHaveText('GitHub refused to create pantry-pal: gh\'s sign-in may not create repositories for mona. Sign it in again with the line on the Plan page, or ask whoever manages mona on GitHub to allow it, then try again. Nothing was handed over.');
  await row.screenshot({ path: info.outputPath('new-repo', '5-for-you.png') });
  await row.getByRole('link', { name: 'Open the build plan' }).click();
  await expect(page).toHaveURL(new RegExp(`${path}$`, 'u'));
  // It opens under its FOR YOU row (owner ruling 2026-12-19, option A),
  // the failure and its way on with it.
  await expect(forYouAct(page, 'repository')).toHaveAttribute('aria-expanded', 'true');
  const lent = page.locator('#plan-fy-open-repository .plan-waves__approve');
  const lentBlock = lent.locator('.plan-new-repo');
  const lentFailure = lentBlock.locator('.plan-new-repo__failure');
  await expect(lentFailure.locator('.plan-new-repo__failure-words')).toBeVisible();

  // Use another name: it is created, and the heists go to the minions.
  await lentFailure.getByRole('button', { name: 'Use another name' }).click();
  await expect(lentBlock.locator('#plan-new-repo-name')).toBeFocused();
  await page.keyboard.type('pantry-pal-app');
  await expect(lentBlock.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal-app, on GitHub as mona, when you approve.');
  await expect(lentFailure).toBeHidden();
  await expect(lent.locator('.plan-waves__go')).toHaveText('Approve');
  await lent.locator('.plan-waves__go').click();
  // FOR YOU's row turns yellow with what GC did.
  await expect(page.locator('#plan-for-you .plan-fy__row[data-kind="answered"] .plan-fy__title')).toHaveText('The build plan for Pantry Pal was approved. GC queued 6 heists: 1 can start now, 5 wait for others. A copy of the plan goes into the repository.');
  // Every heist went: what happened is said where Approve was.
  await expect(page.locator('#plan-build .plan-waves__approved')).toHaveText('The build plan for Pantry Pal was approved. GC queued 6 heists: 1 can start now, 5 wait for others. A copy of the plan goes into the repository.');
  await expect(page.locator('#plan-build .plan-new-repo')).toHaveCount(0);
  // The host said CI can't run there: the set-up card says so, and what to do.
  await expect(page.locator('#plan-build .plan-waves__card[data-key="set-up"] .plan-waves__ci')).toHaveText('GitHub Actions is off for mona/pantry-pal-app, so its CI can\'t run and the set-up heist can\'t pass: turn Actions on in mona/pantry-pal-app\'s Settings, under Actions → General.');
  await shot(page, info, '6-created');

  // FOR YOU has nothing about it any more.
  await page.goto('/');
  await expect(page.locator('#board-owner .board-band__head')).toBeVisible();
  await expect(page.locator('#board-owner .board-owner__row--plan-repository')).toHaveCount(0);
});

test('a plan marked a game on New plan is a game plan before it has a repository: GAME DEV, a profile on each heist, and the proposal to list its new repository', async ({ page }, info) => {
  await control(page, '/__plan-new-repo?ci=off');
  await agreedPlan(page, info);
  const build = page.locator('#plan-build');
  await expect(build.locator('.plan-waves__mode')).toHaveText('GAME DEV');
  await expect(build.locator('.plan-waves__profile-select').first()).toBeVisible();
  await shot(page, info, 'game-before-the-press');
  await build.locator('.plan-waves__go').click();
  await expect(build.locator('.plan-waves__approved')).toContainText('To make it a game repository in config.toml too, add "pantry-pal" to repos under [game_dev] and restart GC.');
  await shot(page, info, 'game-approved');
});

for (const [width, height, name] of [[390, 844, 'phone'], [720, 450, '200pc']] as const) {
  test(`a new game plan at ${width}x${height}: the switch on New plan and a game wave row with its profile fit, nothing sideways, every target 44px tall`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await control(page, '/__plan-new-repo?ci=off');
    const sideways = (): Promise<number> => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    // The switch is checked in agreedPlan: its own line, a 44px target,
    // inside the form, nothing sideways.
    await agreedPlan(page, info, `game-new-plan-${name}`);
    // A game wave row: its profile choice inside its card, nothing sideways.
    const row = page.locator('#plan-build .plan-waves__card[data-key="shared-list"]');
    const select = row.locator('.plan-waves__profile-select');
    await expect(page.locator('#plan-build .plan-waves__mode')).toHaveText('GAME DEV');
    await select.scrollIntoViewIfNeeded();
    await expect(select).toBeVisible();
    const [rowBox, selectBox] = await Promise.all([row.boundingBox(), select.boundingBox()]);
    expect(selectBox!.x).toBeGreaterThanOrEqual(rowBox!.x - 0.5);
    expect(selectBox!.x + selectBox!.width).toBeLessThanOrEqual(rowBox!.x + rowBox!.width + 0.5);
    if (width === 390) expect(selectBox!.height).toBeGreaterThanOrEqual(44);
    // Four waves: too many for 220px columns in this panel, so they stand
    // one under the other and the profile reads whole.
    expect(rowBox!.width).toBeGreaterThanOrEqual(220);
    expect(await select.evaluate((node: HTMLSelectElement) => {
      const style = getComputedStyle(node);
      const probe = document.createElement('span');
      probe.style.cssText = `position:absolute;visibility:hidden;white-space:pre;font:${style.font};letter-spacing:${style.letterSpacing}`;
      probe.textContent = node.selectedOptions[0]?.textContent ?? '';
      document.body.append(probe);
      const words = probe.getBoundingClientRect().width;
      probe.remove();
      return words <= node.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 20;
    })).toBe(true);
    await expect.poll(() => page.locator('#plan-chapter-panel').evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
    expect(await sideways()).toBeLessThanOrEqual(0);
    await row.screenshot({ path: info.outputPath('new-repo', `game-wave-row-${name}.png`) });
    await page.screenshot({ path: info.outputPath('new-repo', `game-waves-${name}.png`) });
    // The same in the dark theme: the wave row, then New plan's switch.
    await page.evaluate(() => { localStorage.setItem('gru-theme', 'dark'); });
    await page.reload();
    if (await page.locator('#plan-show-doc').isVisible()) await page.locator('#plan-show-doc').click();
    await page.locator('#plan-tab-build').click();
    await select.scrollIntoViewIfNeeded();
    await row.screenshot({ path: info.outputPath('new-repo', `game-wave-row-${name}-dark.png`) });
    await page.locator('#plan-new').click();
    await page.locator('#plan-new-repo').selectOption('');
    await page.locator('#plan-new-game').check();
    await expectThemedGameBox(page);
    await page.locator('#plan-new-form').screenshot({ path: info.outputPath('new-repo', `game-new-plan-${name}-dark.png`) });
    await page.evaluate(() => { localStorage.removeItem('gru-theme'); });
  });
}

test('on a phone the repository\'s name, its words, the line to run and Try again fit one column, nothing sideways, every control 44px tall', async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await control(page, '/__plan-new-repo?slow=0');
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  await expect(approve.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
  await control(page, `/__plan-new-repo-fail?step=push&words=${encodeURIComponent('git couldn\'t sign in to github.com to push to the new repository: run `gh auth setup-git --hostname github.com`, then try again.')}`);
  await approve.locator('.plan-waves__go').click();
  await expect(approve.locator('.plan-new-repo__failure-words')).toBeVisible();
  await expect(approve.locator('.plan-new-repo__terminal-line')).toHaveText('gh auth setup-git --hostname github.com');
  await expect(approve.locator('.plan-waves__go')).toHaveText('Try again');
  // Past the remote step the repository is on GitHub: the box says it stays
  // there with another name, before the button that chooses one.
  const stays = approve.locator('.plan-new-repo__stays');
  await expect(stays).toHaveText('pantry-pal is on GitHub now, private and empty: Try again finishes it. With another name it stays there as it is, since GC never deletes a repository; you can delete it on GitHub, in its Settings, under Danger Zone.');
  const [staysBottom, buttonTop] = await Promise.all([
    stays.evaluate((node) => node.getBoundingClientRect().bottom),
    approve.getByRole('button', { name: 'Use another name' }).evaluate((node) => node.getBoundingClientRect().top),
  ]);
  expect(staysBottom).toBeLessThanOrEqual(buttonTop);
  // The line breaks between words, never inside one.
  const words = await approve.locator('.plan-new-repo__terminal-word').evaluateAll((nodes) => nodes.map((node) => [node.textContent, node.getClientRects().length]));
  expect(words).toEqual([['gh', 1], ['auth', 1], ['setup-git', 1], ['--hostname', 1], ['github.com', 1]]);
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
  expect(sideways).toBe(false);
  for (const selector of ['#plan-new-repo-name', '.plan-new-repo__failure button', '.plan-waves__go']) {
    const heights = await approve.locator(selector).evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height));
    expect(heights.length, selector).toBeGreaterThan(0);
    expect(heights.every((height) => height >= 44), selector).toBe(true);
  }
  await shot(page, info, '7-phone-failed');
});
