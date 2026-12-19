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
  expect(await heard(page, '#board-plans [data-step="build"]')).toBe('Build plan, 2 of 5 merged');
  expect(await heard(page, '#board-plans [data-step="decide"]')).toBe('Decide, none waiting');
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
  expect(await heard(page, '#board-plans [data-step="build"]')).toBe('Build plan, all 5 merged');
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
  await expect(page.locator('#board-plans-head')).toHaveText('PLANS1 plan');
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
