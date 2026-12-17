import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { createBuildStatusReader } from '../src/plans/build-status-reader.js';
import { createConflictResumer } from '../src/plans/conflict-resume.js';
import { managedRepoPathByName } from '../src/repos/managed-names.js';
import { ALL, entriesByHeist, handoffFixture, REPO, writeVersion } from './helpers/plans-handoff-fixture.js';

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

  it('keeps the mock\'s conflict change and leave loops matching the real routes', async () => {
    const REPORT = {
      part: 'requirement-R3',
      says: 'Adding something takes one scan or a few typed letters.',
      instead: 'The library reads QR codes only.',
      proof: 'package.json:14',
    };
    const CHANGE = 'Typing is enough for now; scanning can wait.';
    const turn = async (planId: string, text: string, revision?: number): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      if (revision !== undefined) {
        await expect.poll(async () => (await call<{ blueprint: { revision: number } | null }>('GET', `/api/plans/${planId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(revision);
      }
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    const mockAgreed = async (): Promise<string> => {
      const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
      const planId = plan.id;
      await turn(planId, 'A household app.', 1);
      await turn(planId, 'Go on.', 2);
      for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
      await turn(planId, 'Yes, I agree.', 3);
      await call('POST', '/__plan-build-repo?name=pantry-pal');
      const first = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
      await call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: first.build['revision'], sha256: first.build['sha256'], selected: ALL, blueprintFile: true });
      await call('POST', '/__plan-build-state?key=shared-list&state=merged');
      await call('POST', '/__plan-build-state?key=barcode-scanning&state=merged');
      await call('POST', '/__plan-build-state?key=quick-add&state=working');
      return planId;
    };
    const norm = (words: string | null): string | null => words === null ? null : words.replace(/version \d+/gu, 'version N');
    // ---- Change loop: the mock, then the real route with the same steps.
    const mockId = await mockAgreed();
    await call('POST', `/__plan-conflict?plan=${mockId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
    await call('POST', `/__plan-conflict-held?plan=${mockId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);
    await call('POST', `/api/plans/${mockId}/questions/conflict-r3/answer`, { answer: { kind: 'change', text: CHANGE }, cardRevision: 1 });
    await expect.poll(async () => (await call<{ blueprint: { revision: number } | null }>('GET', `/api/plans/${mockId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(4);
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${mockId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    type Build = { revision: number; sha256: string; heists: readonly { key: string; handover: string; amend?: boolean; changes: readonly unknown[] }[]; status: { heists: readonly { key: string; state: string; words: string; changed: string | null }[] } };
    const mockBefore = await call<{ build: Build }>('GET', `/api/plans/${mockId}/build`);
    const mockQuickBefore = mockBefore.build.heists.find((heist) => heist.key === 'quick-add')!;
    const mockStatusBefore = mockBefore.build.status.heists.find((heist) => heist.key === 'quick-add')!;
    await call('POST', `/api/plans/${mockId}/build/approve`, { surface: 'plan-room', revision: mockBefore.build.revision, sha256: mockBefore.build.sha256, selected: ['quick-add', 'barcode-scanning'], blueprintFile: false });
    const mockAfter = await call<{ build: Build }>('GET', `/api/plans/${mockId}/build`);
    const mockQuickAfter = mockAfter.build.heists.find((heist) => heist.key === 'quick-add')!;
    const mockStatusAfter = mockAfter.build.status.heists.find((heist) => heist.key === 'quick-add')!;
    const mockListedAfter = (await call<{ plans: readonly { id: string; conflictChange?: unknown }[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === mockId)!;

    const h = await handoffFixture();
    const realId = h.agreedPlan();
    expect((await h.approve(realId, ALL)).status).toBe(200);
    const quick = entriesByHeist(h).get('quick-add')!;
    h.ledger.claimPipelineEntry({ id: quick.id, holder: 'test' });
    h.ledger.addJob({ id: quick.id, repo: REPO, title: 'Quick add', briefing: quick.briefing });
    h.ledger.markPipelineAdmitted({ id: quick.id, jobId: quick.id });
    h.ledger.setJobStatus(quick.id, 'working');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    h.ledger.holdPlanConflictJob(quick.id);
    const card = h.ledger.getPlanView(realId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(realId, outcome.key, { answer: { kind: 'change', text: CHANGE }, cardRevision: card.cardRevision });
    writeVersion(h, realId, (doc) => {
      const typed = doc as { requirements: Record<string, unknown>[]; flow: { steps: (Record<string, unknown> & { decidedBy: string[] })[] } | null };
      typed.requirements = typed.requirements.map((requirement) => requirement['id'] === 'R3' ? { ...requirement, text: CHANGE } : requirement);
      typed.flow!.steps = typed.flow!.steps.map((step) => step['id'] === 'add' ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step);
      return typed;
    });
    const runner = createConflictResumer({ ledger: h.ledger, bus: h.bus, run: async () => {} });
    const realReader = createBuildStatusReader({
      ledger: h.ledger, bus: h.bus, repoPath: (name) => managedRepoPathByName(join(h.root, 'workspace'), [REPO], name),
      workflow: () => h.intake.workflow(),
    });
    const realBefore = await h.buildView(realId);
    const realStatusBefore = realReader.status(h.ledger.listPlansInPlanning().find((plan) => plan.id === realId)!);
    const realQuickBefore = realBefore.heists.find((heist) => heist.key === 'quick-add')!;
    const realStatusQuickBefore = realStatusBefore!.heists.find((heist) => heist.key === 'quick-add')!;
    expect([mockQuickBefore.handover, mockQuickBefore.amend ?? false, mockQuickBefore.changes]).toEqual([realQuickBefore.handover, realQuickBefore.amend ?? false, realQuickBefore.changes]);
    expect([mockStatusBefore.state, mockStatusBefore.words, norm(mockStatusBefore.changed)]).toEqual([
      realStatusQuickBefore.state, realStatusQuickBefore.words, norm(realStatusQuickBefore.changed),
    ]);
    expect((await h.approve(realId, ['quick-add', 'barcode-scanning'])).status).toBe(200);
    await runner.idle();
    const realAfter = await h.buildView(realId);
    const realStatusAfter = realReader.status(h.ledger.listPlansInPlanning().find((plan) => plan.id === realId)!);
    const realQuickAfter = realAfter.heists.find((heist) => heist.key === 'quick-add')!;
    const realStatusQuickAfter = realStatusAfter!.heists.find((heist) => heist.key === 'quick-add')!;
    runner.dispose();
    realReader.dispose();
    expect([mockQuickAfter.handover, mockStatusAfter.state, mockStatusAfter.words, norm(mockStatusAfter.changed)]).toEqual([
      realQuickAfter.handover, realStatusQuickAfter.state, realStatusQuickAfter.words, norm(realStatusQuickAfter.changed),
    ]);
    expect(h.ledger.planConflictChange(realId)).toBeNull();
    expect(mockListedAfter.conflictChange).toBeUndefined();
    // ---- Leave loop: no new version, hold cleared, heist working again.
    const mockLeaveId = await mockAgreed();
    await call('POST', `/__plan-conflict?plan=${mockLeaveId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
    await call('POST', `/__plan-conflict-held?plan=${mockLeaveId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);
    await call('POST', `/api/plans/${mockLeaveId}/questions/conflict-r3/answer`, { answer: { kind: 'option', optionId: 'leave' }, note: 'Keep it as written.', cardRevision: 1 });
    await expect.poll(async () => (await call<{ questions: readonly { key: string; status: string }[] }>('GET', `/api/plans/${mockLeaveId}`)).questions.find((question) => question.key === 'conflict-r3')?.status).toBe('answered');
    const mockLeave = await call<{ build: { revision: number; heists: readonly { key: string; handover: string }[]; status: { heists: readonly { key: string; state: string; words: string }[] } } }>('GET', `/api/plans/${mockLeaveId}/build`);
    const mockLeaveQuick = mockLeave.build.status.heists.find((heist) => heist.key === 'quick-add')!;

    const hLeave = await handoffFixture();
    const realLeaveId = hLeave.agreedPlan();
    expect((await hLeave.approve(realLeaveId, ALL)).status).toBe(200);
    const leaveEntry = entriesByHeist(hLeave).get('quick-add')!;
    hLeave.ledger.claimPipelineEntry({ id: leaveEntry.id, holder: 'test' });
    hLeave.ledger.addJob({ id: leaveEntry.id, repo: REPO, title: 'Quick add', briefing: leaveEntry.briefing });
    hLeave.ledger.markPipelineAdmitted({ id: leaveEntry.id, jobId: leaveEntry.id });
    hLeave.ledger.setJobStatus(leaveEntry.id, 'working');
    const leaveOutcome = hLeave.ledger.reportPlanConflict({ jobId: leaveEntry.id, by: 'minion', body: REPORT });
    hLeave.ledger.holdPlanConflictJob(leaveEntry.id);
    const leaveRunner = createConflictResumer({ ledger: hLeave.ledger, bus: hLeave.bus, run: async () => {} });
    hLeave.ledger.answerPlanQuestion(realLeaveId, leaveOutcome.key, { answer: { kind: 'option', optionId: 'leave' }, note: 'Keep it as written.', cardRevision: 1 });
    await leaveRunner.idle();
    const leaveReader = createBuildStatusReader({
      ledger: hLeave.ledger, bus: hLeave.bus, repoPath: (name) => managedRepoPathByName(join(hLeave.root, 'workspace'), [REPO], name),
      workflow: () => hLeave.intake.workflow(),
    });
    const realLeaveStatus = leaveReader.status(hLeave.ledger.listPlansInPlanning().find((plan) => plan.id === realLeaveId)!);
    const realLeaveQuick = realLeaveStatus!.heists.find((heist) => heist.key === 'quick-add')!;
    leaveRunner.dispose();
    leaveReader.dispose();
    expect([mockLeaveQuick.state, mockLeaveQuick.words]).toEqual([realLeaveQuick.state, realLeaveQuick.words]);
    expect(hLeave.ledger.getPlanView(realLeaveId).plan.blueprintRevision).toBe(1);
    expect(hLeave.ledger.planConflictChange(realLeaveId)).toBeNull();
    expect(mockLeave.build.revision).toBe(3);
  });
});
