import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createBuildStatusReader } from '../src/plans/build-status-reader.js';
import { setUpCiWords } from '../src/plans/new-repo.js';
import { entriesByHeist, handoffFixture, REPO, writeVersion } from './helpers/plans-handoff-fixture.js';

/**
 * The mock's build routes against the real route's shape (#693 phase 3):
 * GET /build and approve send the same keys, no field more, both typed by
 * the one shape the server exports (`src/plans/build-status-types.ts`).
 * Root-side so the server fixture's ledger imports stay out of the web
 * program (web has @types/node 20, without node:sqlite).
 */

const TOKEN = 'mock-plans-parity-token';
// Her words come 1 ms apart instead of 40: the order, not the pace, is tested.
process.env['GRU_MOCK_PLAN_DELTA_MS'] = '1';
const { handlePlanRequest, planControl, resetPlans } = await import('../web/mock/plans.js');

let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && planControl(url.pathname, url.searchParams)) {
      req.resume();
      res.end('{}');
      return;
    }
    if (!handlePlanRequest(req, res, url, TOKEN)) {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('the test server has no address');
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  resetPlans();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => resetPlans());

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.status, `${method} ${path}`).toBeLessThan(300);
  return (await response.json()) as T;
}

interface Conversation {
  readonly turn: { readonly state: string; readonly partial: string };
}

describe('the mock build view against the route (parity)', () => {
  it('sends the route\'s shape: the same keys, no field more, typed by the one shape the server exports', async () => {
    const keyPaths = (value: unknown, prefix = ''): string[] => {
      if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`));
      if (value === null || typeof value !== 'object') return [];
      return Object.keys(value).flatMap((key) => {
        const path = prefix === '' ? key : `${prefix}.${key}`;
        return [path, ...keyPaths((value as Record<string, unknown>)[key], path)];
      });
    };
    const pathsOf = (value: unknown): readonly string[] => [...new Set(keyPaths(value))].sort();
    const withoutStatus = (value: unknown): unknown => {
      const { status: _status, ...rest } = value as Record<string, unknown>;
      return rest;
    };
    // The mock: a plan agreed with its build plan, then one approval.
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const planId = plan.id;
    const turn = async (text: string): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.');
    await turn('Go on.');
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.');
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    const mockBefore = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
    const mockBody = { surface: 'plan-room', revision: mockBefore.build['revision'], sha256: mockBefore.build['sha256'], selected: ['shared-list'], blueprintFile: true };
    const mockApproved = await call<Record<string, unknown>>('POST', `/api/plans/${planId}/build/approve`, mockBody);
    const mockAfter = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
    // The route: the same plan and the same approval, over HTTP.
    const h = await handoffFixture();
    const realPlanId = h.agreedPlan();
    const realBefore = await h.buildView(realPlanId) as unknown as Record<string, unknown>;
    const realApproved = await h.approve(realPlanId, ['shared-list']);
    expect(realApproved.status).toBe(200);
    const realAfter = await h.buildView(realPlanId) as unknown as Record<string, unknown>;
    // Build view: every field the route sends; status is filled by the
    // status reader on the service and is null from this hand-off route.
    expect(Object.keys(mockBefore.build)).toContain('status');
    expect(realBefore).toHaveProperty('status');
    expect(pathsOf(withoutStatus(mockBefore.build))).toEqual(pathsOf(withoutStatus(realBefore)));
    expect(pathsOf(withoutStatus(mockAfter.build))).toEqual(pathsOf(withoutStatus(realAfter)));
    // Approval answer: the same keys, including the approval's `after`.
    expect(pathsOf(mockApproved)).toEqual(pathsOf(realApproved.body));
    expect(pathsOf(mockApproved['approval'])).toEqual(pathsOf(realApproved.body['approval']));
    expect(pathsOf(mockApproved['handedOver'])).toEqual(pathsOf(realApproved.body['handedOver']));
    // Nothing left to approve: no `heists` field in either refusal.
    const realRefusal = await h.call('POST', `/api/plans/${realPlanId}/build/approve`, {
      surface: 'plan-room', revision: realAfter['revision'], sha256: realAfter['sha256'], selected: [], blueprintFile: false,
    });
    expect(realRefusal).toMatchObject({ status: 409, body: { error: 'build_selection' } });
    expect(Object.keys(realRefusal.body).sort()).toEqual(['detail', 'error']);
    const mockResponse = await fetch(`${base}/api/plans/${planId}/build/approve`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...mockBody, selected: [], blueprintFile: false }),
    });
    const mockRefusal = { status: mockResponse.status, body: (await mockResponse.json()) as Record<string, unknown> };
    expect(mockRefusal).toMatchObject({ status: 409, body: { error: 'build_selection', detail: expect.stringContaining('There is nothing to approve') } });
    expect(Object.keys(mockRefusal.body).sort()).toEqual(Object.keys(realRefusal.body).sort());
  });

  it('serves the set-up card\'s host CI reason from /__plan-build-ci and hides it once merged', async () => {
    type Build = { revision: number; sha256: string; status?: { heists: readonly { key: string; state: string; ciNote?: string | null }[] } };
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const planId = plan.id;
    await call('POST', '/__plan-new-repo?slow=0');
    const turn = async (text: string): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.');
    await turn('Go on.');
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.');
    const before = await call<{ build: Build }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: before.build.revision, sha256: before.build.sha256,
      selected: ['set-up', 'shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'], blueprintFile: true,
      repository: { name: 'pantry-pal', host: 'github.com' },
    });
    await call('POST', '/__plan-build-ci?reason=billing');
    const shown = await call<{ build: Build }>('GET', `/api/plans/${planId}/build`);
    expect(shown.build.status?.heists.find((heist) => heist.key === 'set-up')?.ciNote)
      .toBe(setUpCiWords('github', 'github.com', 'mona/pantry-pal', 'billing'));
    await call('POST', '/__plan-build-state?key=set-up&state=merged');
    const merged = await call<{ build: Build }>('GET', `/api/plans/${planId}/build`);
    expect(merged.build.status?.heists.find((heist) => heist.key === 'set-up')).toMatchObject({ state: 'merged' });
    expect(merged.build.status?.heists.find((heist) => heist.key === 'set-up')?.ciNote).toBeUndefined();
  });

  it('keeps the route\'s shape and status words past one approval: a follow-up on a merged base', async () => {
    const keyPaths = (value: unknown, prefix = ''): string[] => {
      if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`));
      if (value === null || typeof value !== 'object') return [];
      return Object.keys(value).flatMap((key) => {
        const path = prefix === '' ? key : `${prefix}.${key}`;
        return [path, ...keyPaths((value as Record<string, unknown>)[key], path)];
      });
    };
    const pathsOf = (value: unknown): readonly string[] => [...new Set(keyPaths(value))].sort();
    const withoutStatus = (value: unknown): unknown => {
      const { status: _status, ...rest } = value as Record<string, unknown>;
      return rest;
    };
    // Mock: agree, approve Shared list, merge its base, change it in a newer version, approve the follow-up.
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const planId = plan.id;
    const turn = async (text: string, revision: number): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<{ blueprint: { revision: number } }>('GET', `/api/plans/${planId}`)).blueprint.revision, { timeout: 5_000 }).toBe(revision);
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.', 1);
    await turn('Go on.', 2);
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.', 3);
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    let mock = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: mock.build['revision'], sha256: mock.build['sha256'], selected: ['shared-list'], blueprintFile: true });
    await call('POST', '/__plan-build-state?key=shared-list&state=merged');
    await turn('One change to the list.', 4);
    await call('POST', '/__plan-build-handover?key=shared-list&handover=started');
    await call('POST', `/__plan-build-change?key=shared-list&what=${encodeURIComponent('What it builds now says')}&now=${encodeURIComponent('A new goal.')}&before=${encodeURIComponent('An old goal.')}`);
    mock = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: mock.build['revision'], sha256: mock.build['sha256'], selected: ['shared-list'], blueprintFile: false });
    const mockAfter = await call<{ build: { heists: readonly { key: string; handover: string; base: { job: string | null } | null; changes: readonly unknown[] }[]; status: { heists: readonly { key: string; state: string; words: string; changed: string | null }[]; summary: { merged: number } } } }>('GET', `/api/plans/${planId}/build`);
    // Route: the same shape of work over HTTP with the real ledger, intake and status reader.
    const h = await handoffFixture();
    const realPlanId = h.agreedPlan();
    expect((await h.approve(realPlanId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const base = entriesByHeist(h).get('shared-list')!;
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitting' WHERE id = ?").run(base.id);
    h.ledger.addJob({ id: base.id, repo: REPO, title: 'Shared list', briefing: base.briefing });
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(base.id);
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(base.id);
    writeVersion(h, realPlanId, (doc) => {
      const build = doc['build'] as { heists: Record<string, unknown>[] };
      return { ...doc, build: { heists: build.heists.map((heist) => (heist['key'] === 'shared-list' ? { ...heist, goal: 'A new goal.' } : heist)) } };
    });
    expect((await h.approve(realPlanId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const realAfter = await h.buildView(realPlanId) as unknown as Record<string, unknown>;
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repos.pathOf, workflow: () => h.intake.workflow() });
    const realStatus = reader.status(h.ledger.getPlanView(realPlanId).plan)!;
    reader.dispose();
    expect(pathsOf(withoutStatus(mockAfter.build))).toEqual(pathsOf(withoutStatus(realAfter)));
    const norm = (words: string): string => words.replace(/version \d+/gu, 'version N');
    const mockHeist = mockAfter.build.heists.find((heist) => heist.key === 'shared-list')!;
    const realHeist = (realAfter['heists'] as readonly { key: string; handover: string; base: { job: string | null } | null; changes: readonly unknown[] }[]).find((heist) => heist.key === 'shared-list')!;
    expect([mockHeist.handover, mockHeist.base?.job ?? null, mockHeist.changes]).toEqual([realHeist.handover, realHeist.base?.job ?? null, realHeist.changes]);
    const mockStatusHeist = mockAfter.build.status.heists.find((heist) => heist.key === 'shared-list')!;
    const realStatusHeist = realStatus.heists.find((heist) => heist.key === 'shared-list')!;
    expect([mockStatusHeist.state, norm(mockStatusHeist.words), norm(mockStatusHeist.changed ?? '')]).toEqual([
      realStatusHeist.state, norm(realStatusHeist.words), norm(realStatusHeist.changed ?? ''),
    ]);
    expect(mockAfter.build.status.summary.merged).toBe(realStatus.summary.merged);
  });
});
