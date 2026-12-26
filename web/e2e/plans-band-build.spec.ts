import { expect, test, type APIRequestContext, type Page } from '@playwright/test';

/**
 * The PLANS band once a plan's build starts (#693 phase 3), against the
 * mock's plan routes, scripted planner and build controls (web/mock/plans.ts):
 * the Build plan step says "ready for you" before any approval, then counts
 * what is merged ("Build plan · 2 of 5 merged"), says in green when a heist
 * waits for the owner's merge, and is ticked once every heist is merged. The
 * mock board pushes on /__pulse.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const MOCK_BASE = 'http://localhost:8788';
const AUTH = { authorization: `Bearer ${MOCK_TOKEN}` };
const HEISTS = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];

async function control(request: APIRequestContext, route: string): Promise<void> {
  const response = await request.post(`${MOCK_BASE}${route}`, { headers: AUTH });
  expect(response.status(), route).toBe(200);
}

async function pair(page: Page): Promise<void> {
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#chat-view')).toBeVisible();
}

/** Say something to Margo in the Plan room and wait for the version her
 * turn writes. */
async function say(room: Page, request: APIRequestContext, planId: string, words: string, version: number): Promise<void> {
  await room.locator('#plan-input').fill(words);
  await room.locator('#plan-send').click();
  await expect.poll(async () => {
    const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as { blueprint: { revision: number } | null };
    return view.blueprint?.revision ?? 0;
  }).toBe(version);
  await expect(room.locator('#plan-turn')).toHaveText('ready');
}

/** An agreed Pantry Pal with its build plan, made in the Plan room: two
 * turns, both cards answered, then the owner agrees. */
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
  // The last answer wakes Margo: version 3 is drawn from it before the owner agrees.
  await expect.poll(async () => {
    const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as { blueprint: { revision: number } | null };
    return view.blueprint?.revision ?? 0;
  }).toBe(3);
  await expect(room.locator('#plan-turn')).toHaveText('ready');
  await say(room, request, planId, 'Yes, I agree with all of it.', 4);
  return planId;
}

/** The owner approves every heist of the build plan. */
async function approveAll(request: APIRequestContext, planId: string): Promise<void> {
  await control(request, '/__plan-build-repo?name=pantry-pal');
  const view = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}/build`, { headers: AUTH })).json()) as { build: { revision: number; sha256: string } };
  const approved = await request.post(`${MOCK_BASE}/api/plans/${planId}/build/approve`, {
    headers: AUTH,
    data: { surface: 'plan-room', revision: view.build.revision, sha256: view.build.sha256, selected: HEISTS, blueprintFile: true },
  });
  expect(approved.status(), await approved.text()).toBe(200);
}

/** What a screen reader reads of an element: the text runs of Chromium's
 * own accessibility tree under it, in order, without what is hidden from it
 * (aria-hidden). Not the DOM's text, and not Playwright's name algorithm. */
async function heard(page: Page, selector: string): Promise<string> {
  // A push can redraw the element between two reads: callers poll.
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = await cdp.send('DOM.getDocument', { depth: 0 });
    const { nodeId } = await cdp.send('DOM.querySelector', { nodeId: root.nodeId, selector });
    const { node } = await cdp.send('DOM.describeNode', { nodeId });
    const { nodes } = await cdp.send('Accessibility.getFullAXTree');
    const byId = new Map(nodes.map((item) => [item.nodeId, item]));
    const start = nodes.find((item) => item.backendDOMNodeId === node.backendNodeId);
    if (start === undefined) throw new Error(`Chromium has no accessibility node for ${selector}`);
    const runs: string[] = [];
    const walk = (item: (typeof nodes)[number]): void => {
      if (item.role?.value === 'StaticText') {
        if (item.ignored !== true) runs.push(String(item.name?.value ?? ''));
        return;
      }
      for (const child of item.childIds ?? []) {
        const next = byId.get(child);
        if (next !== undefined) walk(next);
      }
    };
    walk(start);
    return runs.join('');
  } finally {
    await cdp.detach();
  }
}

test.beforeEach(async ({ request }) => {
  await control(request, '/__reset');
});

test.afterAll(async ({ request }) => {
  // The next spec's mock board starts with no plan and no build.
  await request.post(`${MOCK_BASE}/__reset`, { headers: AUTH });
});

test('the band counts the build: ready for you, then "2 of 5 merged" with "1 ready for you to merge" in green, then ticked', async ({ page, context, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);

  const room = await context.newPage();
  await room.setViewportSize({ width: 1440, height: 900 });
  const planId = await agreedPlan(room, request);
  // GC approves a build only in a managed repository; the mock's Plan room
  // starts a plan without one, and this control is its repository.
  await control(request, '/__plan-build-repo?name=pantry-pal');

  await control(request, '/__pulse');
  const row = page.locator('#board-plans .board-plan');
  await expect(row).toHaveCount(1);
  const build = row.locator('[data-step="build"]');
  await expect(build).toHaveText('Build plan, ready for you');
  await expect(build).toHaveAttribute('aria-current', 'step');
  await expect(row.locator('.board-plan__ready')).toHaveCount(0);

  // The owner approves every heist; two are merged, one waits for the
  // owner's merge, one is being built.
  await approveAll(request, planId);
  await control(request, '/__plan-build-state?key=shared-list&state=merged');
  await control(request, '/__plan-build-state?key=barcode-scanning&state=merged');
  await control(request, '/__plan-build-state?key=quick-add&state=ready-to-merge');
  await control(request, '/__plan-build-state?key=live-updates&state=working');
  await control(request, '/__pulse');
  await expect(build.locator('.board-plan__mark')).toHaveText('· 2 of 5 merged');
  await expect(build).toHaveAttribute('data-tone', 'work');
  // Seen once, heard once: the browser's accessibility tree reads the step
  // and its words, "Build plan, 2 of 5 merged", the count only once.
  await expect(build.locator('.board-plan__mark')).toHaveAttribute('aria-hidden', 'true');
  await expect.poll(() => heard(page, '#board-plans [data-step="build"]').catch((error: unknown) => String(error))).toBe('Build plan, 2 of 5 merged');
  await expect.poll(() => heard(page, '#board-plans [data-step="decide"]').catch((error: unknown) => String(error))).toBe('Decide, none waiting');
  const ready = row.locator('.board-plan__ready');
  await expect(ready).toHaveText('1 ready for you to merge');
  // Green, the colour of a pull request ready to merge.
  const green = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--done)';
    document.body.append(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  });
  await expect(ready).toHaveCSS('background-color', green);
  // The band's look stays: the row holds its words, nothing spills out.
  const spill = await row.evaluate((element) => element.scrollWidth - element.clientWidth);
  expect(spill).toBeLessThanOrEqual(0);

  // Every heist merged: the step is passed.
  for (const key of HEISTS) await control(request, `/__plan-build-state?key=${key}&state=merged`);
  await control(request, '/__pulse');
  await expect(build).toHaveText('Build plan ✓, all 5 merged');
  await expect.poll(() => heard(page, '#board-plans [data-step="build"]').catch((error: unknown) => String(error))).toBe('Build plan, all 5 merged');
  await expect(build).toHaveAttribute('data-state', 'done');
  await expect(row.locator('.board-plan__ready')).toHaveCount(0);
});

test('a phone-width band keeps the build count, the green line and the coral one whole', async ({ page, context, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await pair(page);
  const room = await context.newPage();
  const planId = await agreedPlan(room, request);
  await approveAll(request, planId);
  await control(request, '/__plan-build-state?key=shared-list&state=merged');
  await control(request, '/__plan-build-state?key=barcode-scanning&state=ready-to-merge');
  await control(request, '/__plan-build-state?key=live-updates&state=failed');
  await control(request, '/__plan-build-state?key=quick-add&state=held');
  await control(request, '/__pulse');
  const row = page.locator('#board-plans .board-plan');
  await expect(row.locator('[data-step="build"] .board-plan__mark')).toHaveText('· 1 of 5 merged');
  await expect(page.locator('#board-plans-head')).toHaveText('PLANS1 in motion');
  const ready = row.locator('.board-plan__ready');
  await expect(ready).toHaveText('1 ready for you to merge');
  // What stopped or is held stands beside it, in coral.
  const stopped = row.locator('.board-plan__stopped');
  await expect(stopped).toHaveText('1 stopped, 1 held');
  const coral = await page.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.backgroundColor = 'var(--alert)';
    document.body.append(probe);
    const colour = getComputedStyle(probe).backgroundColor;
    probe.remove();
    return colour;
  });
  await expect(stopped).toHaveCSS('background-color', coral);
  for (const element of [row, row.locator('[data-step="build"]'), ready, stopped]) {
    const cut = await element.evaluate((node) => node.scrollWidth - node.clientWidth);
    expect(cut).toBeLessThanOrEqual(0);
  }
  for (const chip of [ready, stopped]) {
    const box = await chip.boundingBox();
    expect(box !== null && box.x >= 0 && box.x + box.width <= 390).toBe(true);
  }
});

/** Nothing in `selector` is cut or spills sideways, and it stays inside the viewport. */
test('FOR YOU on PLAN keeps BUILD\'s window of six rows: seven show six and "+1 older pending"; one click shows all seven, and they stay shown', async ({ page, context, request }) => {
  await pair(page);
  const room = await context.newPage();
  await room.setViewportSize({ width: 1440, height: 900 });
  const planId = await agreedPlan(room, request);
  // Two pull requests ready to merge, four conflict cards and a decision
  // board: seven rows.
  await approveAll(request, planId);
  await control(request, '/__plan-build-state?key=shared-list&state=merged');
  for (const key of ['barcode-scanning', 'live-updates']) await control(request, `/__plan-build-state?key=${key}&state=ready-to-merge`);
  for (const n of [1, 2, 3, 4]) await control(request, `/__plan-conflict?plan=${planId}&key=conflict-r${n}&part=requirement-R${n}&label=R${n}`);
  await control(request, `/__plan-board?plan=${planId}&key=board-layout`);
  await room.goto(`/plan/${planId}`);
  const band = room.locator('#plan-for-you');
  const more = band.locator('button.board-band__more');
  // The headline and the PLAN tab count every row, shown or not.
  await expect(band.locator('#plan-fy-headline')).toHaveText('7 things wait on you in Pantry Pal');
  await expect(room.locator('.room-tabs__tab[data-room="plan"] .room-tabs__count')).toHaveText(/^7\b/u);
  await expect(band.locator('.plan-fy__row')).toHaveCount(6);
  await expect(more).toHaveText('+1 older pending');
  await expect(more).toHaveAttribute('aria-expanded', 'false');
  await more.click();
  await expect(band.locator('.plan-fy__row')).toHaveCount(7);
  await expect(more).toBeHidden();
  await expect(band.locator('.plan-fy__row').nth(6).locator('.plan-fy__act')).toBeFocused();
  // Shown stays shown, as on BUILD: one merged, a new one ready to merge
  // comes in shown.
  await control(request, '/__plan-build-state?key=barcode-scanning&state=merged');
  await expect(band.locator('#plan-fy-headline')).toHaveText('6 things wait on you in Pantry Pal');
  await control(request, '/__plan-build-state?key=quick-add&state=ready-to-merge');
  await expect(band.locator('#plan-fy-headline')).toHaveText('7 things wait on you in Pantry Pal');
  await expect(band.locator('.plan-fy__row')).toHaveCount(7);
  await expect(more).toBeHidden();
});

async function whole(page: Page, selector: string, width: number): Promise<void> {
  const cut = await page.locator(selector).evaluate((node) => node.scrollWidth - node.clientWidth);
  expect(cut, selector).toBeLessThanOrEqual(0);
  const box = await page.locator(selector).boundingBox();
  expect(box !== null && box.x >= 0 && box.x + box.width <= width, selector).toBe(true);
}

test('Archive on the plan page: its confirm says what archiving does now, the all-merged line offers it only once every heist is merged, and archiving takes the plan off PLANS', async ({ page, context, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const room = await context.newPage();
  await room.setViewportSize({ width: 1440, height: 900 });
  const planId = await agreedPlan(room, request);
  await approveAll(request, planId);
  // One card waits; two heists are merged, two are being built, and one is
  // held on a plan conflict.
  await control(request, `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
  await control(request, '/__plan-build-state?key=shared-list&state=merged');
  await control(request, '/__plan-build-state?key=barcode-scanning&state=merged');
  await control(request, '/__plan-build-state?key=live-updates&state=working');
  await control(request, '/__plan-build-state?key=quick-add&state=working');
  await control(request, `/__plan-conflict-held?plan=${planId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);

  const archive = room.locator('#plan-archive-open');
  await expect(archive).toBeVisible();
  await expect(archive).toHaveText('Archive plan');
  await expect(archive).toHaveClass(/\bpp-btn--secondary\b/u);
  // Quiet: no larger than Challenge it beside it (owner ruling 2026-12-19, look C).
  // Both read at once: FOR YOU above can still be gaining its rows.
  const [archiveBox, challengeBox] = await room.evaluate(() => ['plan-archive-open', 'plan-challenge-go'].map((id) => {
    const box = document.getElementById(id)!.getBoundingClientRect();
    return { y: box.y, height: box.height };
  }));
  expect([Math.abs(archiveBox!.height - challengeBox!.height) <= 1, Math.abs(archiveBox!.y - challengeBox!.y) <= 1]).toEqual([true, true]);
  await expect(room.locator('#plan-stage [data-step="build"] .plan-stage__chip')).toHaveText('2 of 5 merged');
  await expect(room.locator('#plan-standing-done')).toBeHidden();

  // The themed confirm, never the browser's own.
  room.on('dialog', (native) => { throw new Error(`a native ${native.type()} dialog opened: ${native.message()}`); });
  await archive.click();
  const card = room.locator('.gru-modal__card');
  await expect(card.locator('.gru-modal__title')).toHaveText('Archive Pantry Pal?');
  await expect(card.locator('.gru-modal__text')).toHaveText('This closes Pantry Pal for good: it takes no more changes, Margo stops working on it, and it leaves PLANS.');
  await expect(card.locator('.gru-modal__point')).toHaveText([
    '1 card still waiting stays unanswered.',
    '2 heists still being built keep going.',
    '1 heist held on a plan conflict is binned: its minion stops, and it is not merged.',
  ]);
  await card.locator('.gru-modal__cancel').click();
  await expect(card).toHaveCount(0);
  await expect(archive).toBeFocused();

  // Every heist merged: the standing band says the plan is done and stays
  // open to change; the header's Archive plan stays the one Archive, the
  // owner's own close for good (a done plan leaves PLANS by itself, lead
  // 2026-12-20).
  await control(request, `/__plan-conflict-held?plan=${planId}&key=quick-add&clear=1`);
  for (const key of HEISTS) await control(request, `/__plan-build-state?key=${key}&state=merged`);
  const offer = room.locator('#plan-standing-done');
  await expect(offer).toHaveText('All 5 heists are merged, so the plan is done. It stays open: Change the plan reopens it.');
  await expect(room.locator('#plan-standing .plan-standing__title')).toHaveText('Built');
  await expect(room.locator('#plan-standing').getByRole('button', { name: /archive/iu })).toHaveCount(0);
  await expect(archive).toBeVisible();
  await expect(room.locator('#plan-stage [data-step="build"] .plan-stage__chip')).toHaveText('all 5 merged');
  // Good news, in no alarm colour: the page's ink, on the band's own calm fill.
  const ink = await room.evaluate(() => {
    const probe = document.createElement('span');
    probe.style.color = 'var(--ink)';
    document.body.append(probe);
    const colour = getComputedStyle(probe).color;
    probe.remove();
    return colour;
  });
  await expect(offer).toHaveCSS('color', ink);
  await expect(offer).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  // It only offers: the plan is still open, and still on PLANS.
  await control(request, '/__pulse');
  await expect(page.locator('#board-plans .board-plan')).toHaveCount(1);
  await whole(room, '#plan-archive', 1440);

  await archive.click();
  await expect(card.locator('.gru-modal__point')).toHaveText(['1 card still waiting stays unanswered.']);
  await card.locator('.gru-modal__confirm').click();
  // Archived, as the page shows an archived plan; the band and the button go.
  await expect(room.locator('.plan-room__notice')).toHaveText('This plan is archived: it is kept as it was and takes no more changes.');
  await expect(room.locator('#plan-turn')).toHaveText('archived');
  await expect(room.locator('#plan-send')).toBeDisabled();
  await expect(room.locator('#plan-archive')).toBeHidden();
  await expect(offer).toBeHidden();
  await expect(room.locator('#plan-standing')).toBeHidden();
  // What was built stays said: archived, the strip still reads all merged.
  await expect(room.locator('#plan-stage [data-step="build"] .plan-stage__chip')).toHaveText('all 5 merged');
  const listed = (await (await request.get(`${MOCK_BASE}/api/plans/${planId}`, { headers: AUTH })).json()) as { plan: { status: string } };
  expect(listed.plan.status).toBe('archived');
  // A reload still shows it archived, with no Archive.
  await room.reload();
  await expect(room.locator('#plan-turn')).toHaveText('archived');
  await expect(room.locator('#plan-archive')).toBeHidden();
  // Off PLANS on the board: the last open plan gone, PLANS folds into the
  // Empty row on the next push, like an empty section, and the band after
  // FOR YOU is not drawn.
  await control(request, '/__pulse');
  await expect(page.locator('#board-plans .board-plan')).toHaveCount(0);
  await expect(page.locator('#board-plans')).toBeHidden();
  const folded = page.locator('#board-jobs .board-folded .board-folded__pill').first();
  await expect(folded).toHaveAttribute('id', 'board-plans-folded');
  await expect(folded.locator('.board-folded__label')).toHaveText('PLANS');
  await expect(folded.locator('.board-folded__count')).toHaveText('0');
  await expect(folded.locator('.board-folded__reason')).toHaveText('no open plans · All plans');
  await expect(folded).toHaveAccessibleName('PLANS 0, no open plans · All plans');
  // The band's accent, in the jobs pills' frame.
  const accent = await page.evaluate(() => getComputedStyle(document.querySelector('.board-band--plans')!).getPropertyValue('--band-accent').trim());
  expect(accent.length).toBeGreaterThan(0);
  const inFlightPill = page.locator('#board-section-in-flight.board-folded__pill');
  if ((await inFlightPill.count()) > 0) {
    await expect(folded).toHaveCSS('border-top-width', await inFlightPill.evaluate((node) => getComputedStyle(node).borderTopWidth));
    await expect(folded).toHaveCSS('font-size', await inFlightPill.evaluate((node) => getComputedStyle(node).fontSize));
  }
  // The Plans shortcut lands on the pill, and the pill opens All plans.
  const shortcut = page.locator('#board-nav .board-nav__link[data-nav="plans"]');
  await expect(shortcut).toHaveAttribute('href', '#board-plans-folded');
  await expect(shortcut.locator('.board-nav__count')).toHaveText('0');
  await shortcut.click();
  await expect(folded).toBeInViewport();
  await folded.click();
  // All plans: every plan, the archived one too, as the band's link does.
  await expect(page).toHaveURL(/\/plan\?all=1$/u);
  const archived = page.locator(`#plan-all [data-plan-id="${planId}"]`);
  await expect(archived.locator('.plan-list__status')).toHaveText('archived');
  await archived.click();
  await expect(page).toHaveURL(new RegExp(`/plan/${planId}$`, 'u'));
  await expect(page.locator('#plan-turn')).toHaveText('archived');
  await page.goBack();
  await expect(page.locator('#plan-all')).toBeVisible();
});

test('Archive on a phone in the dark theme: the all-merged line and the button fit, the confirm stays on screen, and the plan is archived', async ({ page, context, request }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await pair(page);
  const room = await context.newPage();
  await room.setViewportSize({ width: 390, height: 844 });
  await room.addInitScript(() => localStorage.setItem('gru-theme', 'dark'));
  const planId = await agreedPlan(room, request);
  await expect(room.locator('html')).toHaveClass(/\bdark\b/u);
  await approveAll(request, planId);
  for (const key of HEISTS) await control(request, `/__plan-build-state?key=${key}&state=merged`);
  const offer = room.locator('#plan-standing-done');
  await expect(offer).toHaveText('All 5 heists are merged, so the plan is done. It stays open: Change the plan reopens it.');
  // The phone opened on Margo (the plan began with no Blueprint): Archive
  // is in the Blueprint's header, the done words on the standing band at
  // its top, over the build plan (owner 2026-12-20).
  await room.locator('#plan-show-doc').click();
  await expect(offer).toBeVisible();
  await whole(room, '#plan-standing', 390);
  const archive = room.locator('#plan-archive-open');
  await archive.scrollIntoViewIfNeeded();
  await whole(room, '#plan-archive', 390);
  await whole(room, '#plan-standing-done', 390);
  // A thumb's target.
  expect((await archive.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  // The done words on the dark band read at 4.5:1 or more.
  const contrast = await offer.evaluate((node) => {
    const rgb = (value: string): number[] => (value.match(/[\d.]+/gu) ?? []).slice(0, 3).map(Number);
    const lum = (value: string): number => {
      const [r, g, b] = rgb(value).map((channel) => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    let back: Element | null = node;
    let fill = 'rgba(0, 0, 0, 0)';
    while (back !== null && /rgba\(0, 0, 0, 0\)|transparent/u.test(fill)) {
      fill = getComputedStyle(back).backgroundColor;
      back = back.parentElement;
    }
    const [a, b] = [lum(getComputedStyle(node).color), lum(fill)].sort((x, y) => y - x);
    return (a! + 0.05) / (b! + 0.05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);

  await archive.click();
  const card = room.locator('.gru-modal__card');
  await expect(card.locator('.gru-modal__title')).toHaveText('Archive Pantry Pal?');
  const box = (await card.boundingBox())!;
  expect(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0 && box.y + box.height <= 844).toBe(true);
  await card.locator('.gru-modal__confirm').click();
  await expect(room.locator('#plan-turn')).toHaveText('archived');
  await expect(room.locator('#plan-archive')).toBeHidden();
  await control(request, '/__pulse');
  await expect(page.locator('#board-plans .board-plan')).toHaveCount(0);
  // On the phone's BUILD, in the dark: PLANS folds into the Empty row,
  // whole, a target of 24px or more, its words at 4.5:1 or more.
  await page.locator('html').evaluate(() => localStorage.setItem('gru-theme', 'dark'));
  await page.reload();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/u);
  const folded = page.locator('#board-plans-folded');
  await expect(folded).toBeVisible();
  await expect(page.locator('#board-plans')).toBeHidden();
  await folded.scrollIntoViewIfNeeded();
  const pillBox = (await folded.boundingBox())!;
  expect(pillBox.x >= 0 && pillBox.x + pillBox.width <= 390).toBe(true);
  expect(pillBox.height).toBeGreaterThanOrEqual(24);
  const ratio = await folded.evaluate((node) => {
    const rgb = (value: string): number[] => (value.match(/[\d.]+/gu) ?? []).slice(0, 3).map(Number);
    const lum = (value: string): number => {
      const [r, g, b] = rgb(value).map((channel) => {
        const c = channel / 255;
        return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const label = node.querySelector('.board-folded__label')!;
    const [a, b] = [lum(getComputedStyle(label).color), lum(getComputedStyle(node).backgroundColor)].sort((x, y) => y - x);
    return (a! + 0.05) / (b! + 0.05);
  });
  expect(ratio).toBeGreaterThanOrEqual(4.5);
});

test('a built plan settles today, goes cold the day after and folds PLANS; the picker files it under Cold; something new for the owner brings it back (owner 2026-12-20)', async ({ page, context, request }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await pair(page);
  const room = await context.newPage();
  await room.setViewportSize({ width: 1440, height: 900 });
  const planId = await agreedPlan(room, request);
  await approveAll(request, planId);
  for (const key of HEISTS) await control(request, `/__plan-build-state?key=${key}&state=merged`);
  await control(request, '/__pulse');

  // Every heist merged today: settled, in the calm done look, still listed.
  const plans = page.locator('#board-plans');
  const row = plans.locator('.board-plan');
  await expect(row).toHaveAttribute('data-band', 'settled');
  await expect(row.locator('.board-plan__settled')).toHaveText('settled today');
  await expect(row.locator('[data-step="build"]')).toHaveText('Build plan ✓, all 5 merged');
  await expect(page.locator('#board-plans-head .board-band__count')).toHaveText('1 settled today');
  const nav = page.locator('#board-nav .board-nav__link[data-nav="plans"]');
  await expect(nav).toHaveAttribute('aria-label', 'Plans 1: 1 settled today');
  await expect(nav).toHaveAttribute('href', '#board-plans');

  // Its last heist merged yesterday: cold, so nothing is in motion and
  // PLANS folds into the Empty row, saying so.
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);
  await control(request, `/__plan-build-merged-at?plan=${planId}&at=${encodeURIComponent(yesterday.toISOString())}`);
  await control(request, '/__pulse');
  await expect(plans).toBeHidden();
  const pill = page.locator('#board-jobs .board-folded #board-plans-folded');
  await expect(pill).toBeVisible();
  await expect(pill.locator('.board-folded__reason')).toHaveText('nothing in motion · 1 cold · All plans');
  await expect(pill).toHaveAttribute('href', '/plan?all=1');
  await expect(nav).toHaveAttribute('href', '#board-plans-folded');
  await expect(nav.locator('.board-nav__count')).toHaveText('0');

  // Cold, it leaves the menu's live plans; on screen, it is still listed.
  await room.locator('#plan-picker').click();
  const menu = room.locator('#plan-menu');
  await expect(menu.locator('.plan-menu__group')).toHaveCount(1);
  const open = menu.getByRole('group', { name: 'Open now' }).locator('[aria-current="page"]');
  await expect(open).toHaveAttribute('data-plan-id', planId);
  await expect(open.locator('.plan-list__status')).toHaveText('all merged');
  await room.keyboard.press('Escape');
  await expect(menu).toBeHidden();

  // Something new for the owner (a minion reports a conflict with the
  // plan): it needs the owner again, back on the band, with nothing stored.
  await control(request, `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
  await control(request, '/__pulse');
  await expect(plans).toBeVisible();
  await expect(row).toHaveAttribute('data-band', 'needs-you');
  await expect(pill).toHaveCount(0);
  await expect(page.locator('#board-plans-head .board-band__count')).toHaveText('1 in motion');
  await expect(nav).toHaveAttribute('href', '#board-plans');
});
