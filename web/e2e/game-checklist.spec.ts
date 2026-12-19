import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { isValidSnapshot, type BoardSnapshot, type JobView, type OwnerPrView, type TestChecklistView } from '../src/lib/board-protocol.js';

/**
 * Game test checklist on the board (issue #746): desktop + phone, light +
 * dark, the owner waiver flow (busy guard, push retention, plain refusal)
 * and the read-only/archived surface. Synthetic WebSocket-seeded snapshots
 * only; the dev mock's data is never modified.
 */

const MOCK_TOKEN = process.env.GRU_MOCK_TOKEN ?? 'dev-token';
const HEAD = 'a'.repeat(40);
const LONG_LABEL = 'Play through the tutorial and the first boss on a handheld with the long unbreakable token abcdefghijklmnopqrstuvwxyz0123456789';

function checklist(overrides: Partial<TestChecklistView> = {}): TestChecklistView {
  return {
    version: 1 as const,
    source: 'review' as const,
    headSha: HEAD,
    changed: {
      title: 'Tutorial combat tune', goal: 'Make the first fight readable on a handheld', planName: 'Sample plan',
      verify: ['npm test', 'npm run build'], requirementIds: ['R1'],
      areas: [{ area: 'sim-logic', label: 'Simulation and logic', count: 2, paths: ['src/sim/tick.ts', 'src/ui/hud.ts'] }],
    },
    agentItems: [
      { id: 'combat', label: 'Combat rules verified', required: true, ownerOnly: false, evidence: 'verify:full', state: 'passed' as const, detail: 'passed: verify:full run run-1' },
      { id: 'look', label: LONG_LABEL, required: true, ownerOnly: false, evidence: 'capture', state: 'stale' as const, detail: 'evidence was recorded at bbbbbbbbbbbb; this review is at aaaaaaaaaaaa — record fresh evidence for this commit' },
    ],
    ownerItems: [
      { id: 'play', label: LONG_LABEL, required: true, ownerOnly: true, evidence: 'note', state: 'pending' as const, detail: 'waits for you' },
    ],
    counts: { agentRequired: 2, agentPassed: 1, agentFailed: 0, agentMissing: 1, ownerTotal: 1, ownerWaived: 0, ownerPending: 1 },
    blocked: true,
    ...overrides,
  } as TestChecklistView;
}

function ownerPr(view = checklist()): OwnerPrView {
  return {
    id: 'owner-pr:job-game', jobId: 'job-game', jobTitle: 'Tutorial combat tune', repo: 'game-fixture',
    prUrl: 'https://github.com/example/game-fixture/pull/7', sha: HEAD, checkedAt: '2026-01-01T00:00:00.000Z',
    testChecklist: view,
  };
}

function archivedJob(view = checklist()): JobView {
  return {
    id: 'job-archived', repo: 'game-fixture', title: 'Archived game change', status: 'done',
    updatedAt: '2026-01-01T00:00:00.000Z', prUrl: null, prState: null, baseBranch: 'main', note: null, rounds: [],
    lane: { branch: 'gru/job-archived', sha: HEAD.slice(0, 12), status: 'swept', createdAt: '2026-01-01T00:00:00.000Z' },
    lastAgentActivity: null, gameDev: true, testChecklist: view,
  };
}

function snapshot(options: { ownerPrs?: unknown[]; jobs?: JobView[] } = {}): BoardSnapshot {
  return {
    repos: options.jobs === undefined ? [] : [{ name: 'game-fixture', jobs: options.jobs }],
    agents: [],
    notifications: [],
    decisions: {
      enabled: false, status: 'disabled', reason: 'disabled', model: '~typesafe/jev-latest',
      endpoint: 'https://openrouter.ai/api/alpha/decisions', credentialPresent: false, credentialSource: 'none',
      checkedAt: null, incarnation: 'game-checklist-proof', generation: 0,
    },
    unackedActionRequired: 0, unackedNeedsOwner: options.ownerPrs?.length ?? 0,
    wakes: { count: 0, lastAt: null },
    ownerPrs: options.ownerPrs as BoardSnapshot['ownerPrs'],
  };
}

async function seed(page: Page, initial: BoardSnapshot): Promise<{
  push: (next: BoardSnapshot) => void;
  boardRequests: { path: string; method: string; body: unknown }[];
  setWaiverResponse: (response: { status: number; body: unknown }) => void;
}> {
  if (!isValidSnapshot(initial)) throw new Error('fixture snapshot fails the production validator');
  let current = initial;
  const sockets: WebSocketRoute[] = [];
  const boardRequests: { path: string; method: string; body: unknown }[] = [];
  let waiverResponse: { status: number; body: unknown } = { status: 201, body: { recorded: true } };
  await page.route('**/api/board', (route) => {
    boardRequests.push({ path: new URL(route.request().url()).pathname, method: route.request().method(), body: null });
    return route.fulfill({ json: current });
  });
  await page.route('**/api/test-checklist/waiver', async (route) => {
    const request = route.request();
    let body: unknown = null;
    try { body = request.postDataJSON(); } catch { body = null; }
    boardRequests.push({ path: new URL(request.url()).pathname, method: request.method(), body });
    if (waiverResponse.status === 201) {
      const payload = body as { item_id?: string; reason?: string };
      const old = current.ownerPrs?.[0]?.testChecklist;
      if (old !== undefined && old !== null && payload.item_id !== undefined) {
        const waived = {
          ...old,
          ownerItems: old.ownerItems.map((item) => item.id === payload.item_id ? { ...item, state: 'waived' as const, detail: `waived by owner — ${payload.reason ?? ''}` } : item),
          counts: { ...old.counts, ownerWaived: old.counts.ownerTotal, ownerPending: 0 },
          blocked: false,
        };
        current = { ...current, ownerPrs: current.ownerPrs?.map((row) => ({ ...row, testChecklist: waived })) };
      }
    }
    return route.fulfill({ status: waiverResponse.status, json: waiverResponse.body });
  });
  // #749 review (#6): the owner's Done tick for an owner check.
  await page.route('**/api/test-checklist/done', async (route) => {
    const request = route.request();
    let body: unknown = null;
    try { body = request.postDataJSON(); } catch { body = null; }
    boardRequests.push({ path: new URL(request.url()).pathname, method: request.method(), body });
    const payload = body as { item_id?: string };
    const old = current.ownerPrs?.[0]?.testChecklist;
    if (old !== undefined && old !== null && payload.item_id !== undefined) {
      const ticked = {
        ...old,
        ownerItems: old.ownerItems.map((item) => item.id === payload.item_id ? { ...item, state: 'passed' as const, detail: 'checked by you' } : item),
        counts: { ...old.counts, ownerDone: old.counts.ownerTotal, ownerPending: 0 },
      };
      current = { ...current, ownerPrs: current.ownerPrs?.map((row) => ({ ...row, testChecklist: ticked })) };
    }
    return route.fulfill({ status: 201, json: { recorded: true } });
  });
  await page.routeWebSocket(/\/board\/ws$/, (ws: WebSocketRoute) => {
    let seeded = false;
    sockets.push(ws);
    ws.onMessage(() => {
      if (seeded) return;
      seeded = true;
      ws.send(JSON.stringify({ type: 'auth_ok' }));
      ws.send(JSON.stringify({ type: 'board', snapshot: current }));
    });
  });
  await page.goto('/');
  await expect(page.locator('#pairing-view')).toBeVisible();
  await page.locator('#pair-token').fill(MOCK_TOKEN);
  await page.locator('#pair-submit').click();
  await expect(page.locator('#board-view')).toBeVisible();
  return {
    push(next: BoardSnapshot) {
      if (!isValidSnapshot(next)) throw new Error('pushed snapshot fails the production validator');
      current = next;
      for (const ws of sockets) ws.send(JSON.stringify({ type: 'board', snapshot: next }));
    },
    boardRequests,
    setWaiverResponse(response) { waiverResponse = response; },
  };
}

async function geometry(page: Page): Promise<Record<string, unknown>> {
  return page.evaluate(() => {
    const section = document.querySelector<HTMLElement>('#board-owner .board-checklist')!;
    const card = section.closest<HTMLElement>('.board-owner__row--pr')!;
    const rect = (element: Element | null): { left: number; right: number; top: number; bottom: number; width: number; height: number } | null => {
      if (element === null) return null;
      const box = element.getBoundingClientRect();
      return { left: box.left, right: box.right, top: box.top, bottom: box.bottom, width: box.width, height: box.height };
    };
    const button = section.querySelector<HTMLElement>('.board-checklist__waive');
    const input = section.querySelector<HTMLElement>('.board-checklist__waive-reason');
    const confirm = section.querySelector<HTMLElement>('.board-checklist__waive-confirm');
    const styles = getComputedStyle(section);
    return {
      viewport: window.innerWidth,
      pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      sectionOverflow: section.scrollWidth - section.clientWidth,
      section: rect(section), card: rect(card),
      button: rect(button), input: rect(input), confirm: rect(confirm),
      background: styles.backgroundColor, color: styles.color,
      dark: document.documentElement.classList.contains('dark'),
    };
  });
}

test.describe('game test checklist browser surface', () => {
  for (const theme of ['light', 'dark'] as const) {
    test(`desktop 1280 ${theme}: checklist fits the FOR YOU card, archived job is read-only, no overflow`, async ({ page }) => {
      await page.setViewportSize({ width: 1280, height: 900 });
      const board = snapshot({ ownerPrs: [ownerPr()], jobs: [archivedJob()] });
      await seed(page, board);
      if (theme === 'dark') {
        await page.locator('#theme-toggle').click();
        await expect(page.locator('html')).toHaveClass(/dark/);
      }
      const band = page.locator('#board-owner .board-checklist');
      await expect(band).toBeVisible();
      // Open the waiver form so the disabled/visible input is laid out too.
      await band.locator('.board-checklist__waive').click();
      const desktop = await geometry(page);
      expect(desktop['dark']).toBe(theme === 'dark');
      expect(desktop['pageOverflow']).toBeLessThanOrEqual(0);
      expect(desktop['sectionOverflow']).toBeLessThanOrEqual(0);
      const section = desktop['section'] as { left: number; right: number };
      const card = desktop['card'] as { left: number; right: number };
      expect(section.left).toBeGreaterThanOrEqual(card.left - 1);
      expect(section.right).toBeLessThanOrEqual(card.right + 1);
      expect(section.left).toBeGreaterThanOrEqual(0);
      expect(section.right).toBeLessThanOrEqual(desktop['viewport'] as number);
      expect(desktop['background']).not.toBe('rgba(0, 0, 0, 0)');

      // Archived job detail: reveal the settled COLD records, then open the
      // job — its checklist renders read-only with no waiver control.
      const more = page.locator('.board-band--cold .board-band__more');
      if (await more.count() > 0) await more.click();
      const row = page.locator('.board-job[data-job-id="job-archived"]');
      await row.locator('.board-job__toggle').click();
      const detail = row.locator('.board-checklist');
      await expect(detail).toBeVisible();
      expect(await detail.locator('.board-checklist__waive').count()).toBe(0);
      expect(await detail.locator('.board-checklist__waive-form').count()).toBe(0);
      await expect(detail.locator('h3')).toContainText('Game test checklist');
    });

    test(`phone 390 ${theme}: checklist spans the card, targets are thumb-sized and nothing overflows`, async ({ page }) => {
      await page.setViewportSize({ width: 390, height: 844 });
      await seed(page, snapshot({ ownerPrs: [ownerPr()] }));
      if (theme === 'dark') {
        await page.locator('#theme-toggle').click();
        await expect(page.locator('html')).toHaveClass(/dark/);
      }
      const band = page.locator('#board-owner .board-checklist');
      await band.locator('.board-checklist__waive').click();
      const phone = await geometry(page);
      expect(phone['pageOverflow']).toBeLessThanOrEqual(0);
      expect(phone['sectionOverflow']).toBeLessThanOrEqual(0);
      const section = phone['section'] as { left: number; right: number; width: number };
      expect(section.left).toBeGreaterThanOrEqual(0);
      expect(section.right).toBeLessThanOrEqual(phone['viewport'] as number);
      expect(section.width).toBeGreaterThan(300);
      for (const key of ['input', 'confirm'] as const) {
        const target = phone[key] as { height: number; width: number };
        expect(target.height).toBeGreaterThanOrEqual(44);
        expect(target.width).toBeGreaterThan(0);
      }
      expect((phone['input'] as { height: number }).height).toBeGreaterThanOrEqual(44);
    });
  }

  test('waiver: busy guard, snapshot push keeps the open form and typed reason, then the waiver lands', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 900 });
    const board = snapshot({ ownerPrs: [ownerPr()] });
    const h = await seed(page, board);
    const band = page.locator('#board-owner .board-checklist');
    await band.locator('.board-checklist__waive').click();
    const input = band.locator('.board-checklist__waive-reason');
    await input.fill('Played on device');
    await expect(input).toBeFocused();

    // A snapshot push during the open form keeps it open with the typed text
    // and focus in place.
    h.push(board);
    await expect(band.locator('.board-checklist__waive-form')).toBeVisible();
    await expect(input).toHaveValue('Played on device');
    await expect(input).toBeFocused();

    const confirm = band.locator('.board-checklist__waive-confirm');
    await confirm.click();
    await expect.poll(() => h.boardRequests.filter((request) => request.path === '/api/test-checklist/waiver').length).toBe(1);
    const sent = h.boardRequests.find((request) => request.path === '/api/test-checklist/waiver')!;
    expect(sent.body).toEqual({ job_id: 'job-game', item_id: 'play', reason: 'Played on device' });
    // The next authoritative snapshot (also pushed) shows the waiver, never a pass.
    await expect(band.locator('.board-checklist__state--waived')).toContainText('waived by you');
    await expect(band.locator('.board-checklist__waive')).toHaveCount(0);
    expect(h.boardRequests.some((request) => request.path === '/api/board')).toBe(true);
  });

  test('Done ticks an owner check for this commit on a phone: thumb-sized, one request, then "checked by you" (#749 review)', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const h = await seed(page, snapshot({ ownerPrs: [ownerPr()] }));
    const band = page.locator('#board-owner .board-checklist');
    const done = band.locator('.board-checklist__done');
    await expect(done).toHaveText('Done');
    const box = await done.boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(48);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await done.click();
    await expect.poll(() => h.boardRequests.filter((request) => request.path === '/api/test-checklist/done').length).toBe(1);
    expect(h.boardRequests.find((request) => request.path === '/api/test-checklist/done')!.body).toEqual({ job_id: 'job-game', item_id: 'play' });
    await expect(band.locator('.board-checklist__owner .board-checklist__state--passed')).toHaveText('checked by you');
    await expect(band.locator('.board-checklist__done')).toHaveCount(0);
  });

  test('waiver refusal shows the server\'s plain detail and re-enables the form', async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const h = await seed(page, snapshot({ ownerPrs: [ownerPr()] }));
    h.setWaiverResponse({ status: 409, body: { error: 'waiver_not_owner_item', detail: 'only owner checks can be waived' } });
    const band = page.locator('#board-owner .board-checklist');
    await band.locator('.board-checklist__waive').click();
    await band.locator('.board-checklist__waive-reason').fill('Try it');
    await band.locator('.board-checklist__waive-confirm').click();
    await expect(band.locator('[role="status"]')).toHaveText('Not recorded — only owner checks can be waived.');
    await expect(band.locator('.board-checklist__waive-confirm')).toBeEnabled();
    await expect(band.locator('.board-checklist__waive-reason')).toHaveValue('Try it');
  });
});
