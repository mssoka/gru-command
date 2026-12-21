import { expect, test, type Locator, type Page, type TestInfo } from '@playwright/test';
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
 * controls. Who it belongs to (#805): with organisations
 * (/__plan-new-repo-owners), the owner picks one, GC checks under it, and
 * the press carries it; GC's note on a list that may be short.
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

/** The Build plan chapter again, after a reload (the dark theme). */
async function openBuild(page: Page): Promise<void> {
  if (await page.locator('#plan-show-doc').isVisible()) await page.locator('#plan-show-doc').click();
  await page.locator('#plan-tab-build').click();
  await expect(page.locator('#plan-tab-build')).toHaveAttribute('aria-selected', 'true');
}

/** The contrast of a control's own text on its own fill (WCAG ratio). */
function contrast(target: Locator): Promise<number> {
  return target.evaluate((node) => {
    const style = getComputedStyle(node);
    const rgb = (value: string): number[] => (value.match(/[\d.]+/gu) ?? []).slice(0, 3).map(Number);
    const channel = (value: number): number => { const s = value / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; };
    const light = (value: string): number => { const [r = 0, g = 0, b = 0] = rgb(value); return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b); };
    const [a, b] = [light(style.color), light(style.backgroundColor)];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
}

/** GC's note when it can't read the organisations (#805): only the account. */
/** GC's notes as the page shows them (src/plans/new-repo.ts,
 * `organisationsOf`; the mock's `note=` serves them word for word): the
 * sign-in can't read the organisations, its command on a line below; and
 * GitHub didn't list them just now, with no command. */
const NOTE_HIDDEN = "GC can't see your organisations on GitHub: gh's sign-in may not read them. To create the repository in one of them, run the line below, then check again.";
const NOTE_UNLISTED = "GitHub didn't list your organisations just now, so GC offers only mona's own account: check again to see them.";

/** GitHub's 403 at the press for an organisation, in GC's words
 * (`organisationRefusal`, with `ghAccessWays`), and as the page shows it:
 * its command on a line below. */
const ORG_REFUSED = "GitHub refused to create pantry-pal in octo-org: gh's sign-in may not create repositories there. An owner of octo-org can allow members to create private repositories, in octo-org's Settings under Member privileges. If octo-org restricts apps, open your GitHub Settings, under Applications → Authorized OAuth Apps → GitHub CLI, and grant it access to octo-org (or request it, for an owner of octo-org to approve). If octo-org requires single sign-on, sign in at https://github.com/orgs/octo-org/sso, then run `gh auth refresh -h github.com`. Then try again.";
const ORG_REFUSED_SHOWN = ORG_REFUSED.replace('`gh auth refresh -h github.com`', 'the line below');

/** The owner each check of the repository asked for: null when it named none. */
function checkedOwners(page: Page): (string | null)[] {
  const owners: (string | null)[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/build/repository?')) owners.push(new URL(request.url()).searchParams.get('owner'));
  });
  return owners;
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

test('who the repository belongs to: the owner picks an organisation, GC checks under it, the focus stays on the picker, and the press carries it (#805)', async ({ page }, info) => {
  await control(page, '/__plan-new-repo?slow=0&ci=off');
  await control(page, '/__plan-new-repo-owners?orgs=solarity-services,Zeta-Labs,octo-org');
  const asked = checkedOwners(page);
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  const block = approve.locator('.plan-new-repo');
  const pick = block.getByRole('combobox', { name: 'Who the new repository belongs to' });
  // The account first, then its organisations by name, case aside, as GC
  // sorts them; GC's answer picks the account.
  await expect(pick).toBeVisible();
  await expect(pick.locator('option')).toHaveText(['mona (your own account)', 'octo-org', 'solarity-services', 'Zeta-Labs']);
  await expect(pick).toHaveValue('mona');
  // The first check names no owner, so GC answers with its own; a name
  // typed after carries the owner the picker shows.
  const sentence = block.locator('#plan-new-repo-sentence');
  await block.locator('#plan-new-repo-name').fill('pantry-pal-2');
  await expect(sentence).toHaveText('GC will create a private repository, pantry-pal-2, on GitHub as mona, when you approve.');
  await block.locator('#plan-new-repo-name').fill('pantry-pal');
  await expect(sentence).toHaveText('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
  expect(asked[0]).toBeNull();
  expect(asked.slice(-2)).toEqual(['mona', 'mona']);
  await expect(block.locator('.plan-new-repo__owner-field')).toContainText('Belongs to');
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
  // Chosen from the keyboard: Approve's redraw moves the block, and a real
  // browser drops the focus of a node it moves; the page gives it back.
  await pick.focus();
  const picked = page.waitForRequest((request) => request.url().includes('/build/repository?') && new URL(request.url()).searchParams.get('owner') === 'octo-org');
  await pick.selectOption('octo-org');
  expect(new URL((await picked).url()).searchParams.get('name')).toBe('pantry-pal');
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.');
  await expect(approve.locator('.plan-waves__why-wait')).toHaveText('');
  await expect(pick).toBeFocused();
  await shot(page, info, 'owner-1-organisation');
  // The press names the owner GC's check named.
  const press = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/build/approve'));
  await approve.locator('.plan-waves__go').click();
  expect((await press).postDataJSON().repository).toEqual({ name: 'pantry-pal', host: 'github.com', owner: 'octo-org' });
  await expect(page.locator('#plan-build .plan-waves__approved')).toHaveText('The build plan for Pantry Pal was approved. GC queued 6 heists: 1 can start now, 5 wait for others. A copy of the plan goes into the repository.');
  // It was created under octo-org: the set-up card names it there.
  await expect(page.locator('#plan-build .plan-waves__card[data-key="set-up"] .plan-waves__ci')).toHaveText('GitHub Actions is off for octo-org/pantry-pal, so its CI can\'t run and the set-up heist can\'t pass: turn Actions on in octo-org/pantry-pal\'s Settings, under Actions → General.');
});

for (const [width, height, name] of [[1440, 900, 'desktop'], [390, 844, 'phone']] as const) {
  test(`who it belongs to at ${name} width, light and dark: the picker and GC's note fit, nothing sideways, no second scrollbar (#805)`, async ({ page }, info) => {
    await page.setViewportSize({ width, height });
    await control(page, '/__plan-new-repo?slow=0');
    await control(page, '/__plan-new-repo-owners?orgs=octo-org,solarity-services');
    await agreedPlan(page);
    const approve = page.locator('#plan-build .plan-waves__approve');
    const block = approve.locator('.plan-new-repo');
    const pick = block.locator('#plan-new-repo-owner');
    const fits = async (): Promise<void> => {
      const [blockBox, fieldBox, nameBox] = await Promise.all([block.boundingBox(), block.locator('.plan-new-repo__owner-field').boundingBox(), block.locator('#plan-new-repo-name').boundingBox()]);
      expect(fieldBox!.x).toBeGreaterThanOrEqual(blockBox!.x - 0.5);
      expect(fieldBox!.x + fieldBox!.width).toBeLessThanOrEqual(blockBox!.x + blockBox!.width + 0.5);
      // On a desk, beside the name; on a phone, under it, the picker 44px tall.
      if (width === 390) {
        expect(fieldBox!.y).toBeGreaterThanOrEqual(nameBox!.y + nameBox!.height);
        expect((await pick.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      } else {
        expect(Math.abs(fieldBox!.y + fieldBox!.height / 2 - (nameBox!.y + nameBox!.height / 2))).toBeLessThanOrEqual(2);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await expect.poll(() => page.locator('#plan-chapter-panel').evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(0);
      // Readable in both themes: the ready box brings its own light fields.
      expect(await contrast(pick)).toBeGreaterThanOrEqual(4.5);
      expect(await contrast(block.locator('#plan-new-repo-name'))).toBeGreaterThanOrEqual(4.5);
      // No scrollbar of its own inside the Approve box.
      expect(await block.evaluate((node) => [node, ...node.querySelectorAll('*')].filter((child) => child.scrollWidth > child.clientWidth + 1 && getComputedStyle(child).overflowX !== 'visible' && !(child instanceof HTMLSelectElement)).length)).toBe(0);
    };
    for (const theme of ['light', 'dark'] as const) {
      if (theme === 'dark') {
        await page.evaluate(() => { localStorage.setItem('gru-theme', 'dark'); });
        await page.reload();
        await openBuild(page);
      }
      await pick.selectOption('solarity-services');
      await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub under solarity-services, as mona, when you approve.');
      await fits();
      await shot(page, info, `owner-picker-${name}-${theme}`);
      await block.screenshot({ path: info.outputPath('new-repo', `owner-picker-${name}-${theme}-block.png`) });
    }
    // GC can't read the organisations: the account only, no picker, and GC's
    // note with the line to run; Approve goes all the same.
    await control(page, '/__plan-new-repo-owners?orgs=octo-org&note=hidden');
    for (const theme of ['dark', 'light'] as const) {
      if (theme === 'light') await page.evaluate(() => { localStorage.removeItem('gru-theme'); });
      await page.reload();
      await openBuild(page);
      await expect(block.locator('#plan-new-repo-owners-note .plan-new-repo__owners-note-words')).toHaveText(NOTE_HIDDEN);
      await expect(block.locator('#plan-new-repo-owners-note .plan-new-repo__terminal-line')).toHaveText('gh auth refresh -h github.com -s read:org');
      await expect(block.locator('.plan-new-repo__owner-field')).toBeHidden();
      await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
      await expect(approve.locator('.plan-waves__why-wait')).toHaveText('');
      await expect(block.getByRole('button', { name: 'Check again' })).toBeVisible();
      expect(await contrast(block.locator('#plan-new-repo-owners-note .plan-new-repo__terminal-line'))).toBeGreaterThanOrEqual(4.5);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await shot(page, info, `owner-note-${name}-${theme}`);
      await block.screenshot({ path: info.outputPath('new-repo', `owner-note-${name}-${theme}-block.png`) });
    }
    // GitHub didn't list them just now: GC's note names no command, and
    // Check again stands under it (A4); pressed, GC reads the list again.
    await control(page, '/__plan-new-repo-owners?orgs=octo-org&note=unlisted');
    for (const theme of ['light', 'dark'] as const) {
      if (theme === 'dark') await page.evaluate(() => { localStorage.setItem('gru-theme', 'dark'); });
      await page.reload();
      await openBuild(page);
      await expect(block.locator('#plan-new-repo-owners-note')).toHaveText(NOTE_UNLISTED);
      await expect(block.locator('#plan-new-repo-owners-note .plan-new-repo__terminal')).toHaveCount(0);
      await expect(block.locator('.plan-new-repo__owner-field')).toBeHidden();
      await expect(approve.locator('.plan-waves__why-wait')).toHaveText('');
      await expect(block.getByRole('button', { name: 'Check again' })).toBeVisible();
      if (width === 390) expect((await block.getByRole('button', { name: 'Check again' }).boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
      await shot(page, info, `owner-note-unlisted-${name}-${theme}`);
      await block.screenshot({ path: info.outputPath('new-repo', `owner-note-unlisted-${name}-${theme}-block.png`) });
    }
    await control(page, '/__plan-new-repo-owners?orgs=octo-org');
    await block.getByRole('button', { name: 'Check again' }).click();
    await expect(block.locator('#plan-new-repo-owners-note')).toBeHidden();
    await expect(block.getByRole('button', { name: 'Check again' })).toBeHidden();
    await expect(block.locator('.plan-new-repo__owner-field')).toBeVisible();
    await expect(pick.locator('option')).toHaveText(['mona (your own account)', 'octo-org']);
    await page.evaluate(() => { localStorage.removeItem('gru-theme'); });
  });
}

test('a press GitHub refused in an organisation, then a reload: GC remembers the organisation, and another name typed stays under it and goes there (#805, A2)', async ({ page }) => {
  await control(page, '/__plan-new-repo?slow=0');
  await control(page, '/__plan-new-repo-owners?orgs=octo-org,solarity-services');
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  const block = approve.locator('.plan-new-repo');
  const pick = block.locator('#plan-new-repo-owner');
  await pick.selectOption('octo-org');
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.');
  // GitHub answers 403: nothing made, GC's words, Approve says Try again.
  await control(page, `/__plan-new-repo-fail?step=remote&words=${encodeURIComponent(ORG_REFUSED)}`);
  await approve.locator('.plan-waves__go').click();
  await expect(block.locator('.plan-new-repo__failure-words')).toHaveText(ORG_REFUSED_SHOWN);
  await expect(block.locator('.plan-new-repo__failure .plan-new-repo__terminal-line')).toHaveText('gh auth refresh -h github.com');
  await expect(approve.locator('.plan-waves__go')).toHaveText('Try again');
  // The owner fixes octo-org's settings and comes back to a fresh page.
  const asked = checkedOwners(page);
  await page.reload();
  await openBuild(page);
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.');
  await expect(pick).toHaveValue('octo-org');
  expect(asked[0]).toBeNull();
  expect(asked.slice(1).every((owner) => owner === 'octo-org')).toBe(true);
  await expect(approve.locator('.plan-waves__go')).toHaveText('Try again');
  // GC's words allow another name: GC remembers octo-org for pantry-pal
  // alone, so the new name's check carries it, and nothing moves to mona.
  await block.locator('#plan-new-repo-name').fill('pantry-pal-2');
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal-2, on GitHub under octo-org, as mona, when you approve.');
  expect(asked.at(-1)).toBe('octo-org');
  await expect(pick).toHaveValue('octo-org');
  await expect(approve.locator('.plan-waves__go')).toHaveText('Approve');
  const press = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/build/approve'));
  await approve.locator('.plan-waves__go').click();
  expect((await press).postDataJSON().repository).toEqual({ name: 'pantry-pal-2', host: 'github.com', owner: 'octo-org' });
  await expect(page.locator('#plan-build .plan-waves__approved')).toContainText('The build plan for Pantry Pal was approved.');
});

test('a repository GC started in an organisation is pinned there: after a reload no choice and no note, GC finishes it there (#805, A1)', async ({ page }) => {
  await control(page, '/__plan-new-repo?slow=0');
  await control(page, '/__plan-new-repo-owners?orgs=octo-org,solarity-services');
  await agreedPlan(page);
  const approve = page.locator('#plan-build .plan-waves__approve');
  const block = approve.locator('.plan-new-repo');
  await block.locator('#plan-new-repo-owner').selectOption('octo-org');
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.');
  // The push fails once GitHub has it: it stays there, under octo-org.
  await control(page, `/__plan-new-repo-fail?step=push&words=${encodeURIComponent('git took too long to push to the new repository on GitHub: Try again.')}`);
  await approve.locator('.plan-waves__go').click();
  await expect(block.locator('.plan-new-repo__stays')).toBeVisible();
  // GitHub doesn't list the organisations just now: under a pin, GC offers
  // the pinned owner alone and says nothing about the list.
  await control(page, '/__plan-new-repo-owners?orgs=octo-org,solarity-services&note=unlisted');
  await page.reload();
  await openBuild(page);
  await expect(block.locator('#plan-new-repo-sentence')).toHaveText('GC will finish the private repository pantry-pal it started on GitHub under octo-org, as mona, when you approve.');
  await expect(block.locator('.plan-new-repo__owner-field')).toBeHidden();
  await expect(block.locator('#plan-new-repo-owners-note')).toBeHidden();
  const press = page.waitForRequest((request) => request.method() === 'POST' && request.url().endsWith('/build/approve'));
  await approve.locator('.plan-waves__go').click();
  expect((await press).postDataJSON().repository).toEqual({ name: 'pantry-pal', host: 'github.com', owner: 'octo-org' });
  await expect(page.locator('#plan-build .plan-waves__approved')).toContainText('The build plan for Pantry Pal was approved.');
});
