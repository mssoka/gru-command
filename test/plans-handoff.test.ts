import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PipelineService } from '../src/dispatch/pipeline.js';
import { freezeReviewInputs, FROZEN_SPEC_MAX_BYTES } from '../src/dispatch/perkins-review/artifacts.js';
import { EventBus } from '../src/events/bus.js';
import { IntakeApprovalService } from '../src/intake/approval.js';
import { IntakeService } from '../src/intake/service.js';
import { IntakeSlicingService } from '../src/intake/slicing.js';
import type { Heist } from '../src/intake/types.js';
import { createJobTokenAuthority, jobTokenRouteGate } from '../src/job-token.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { blueprintMarkdown, BLUEPRINT_SECTION_MAX_CHARS, type BlueprintDocument } from '../src/plans/blueprint-doc.js';
import { buildPlanSha256, createBuildHandoff } from '../src/plans/build-handoff.js';
import {
  BLUEPRINT_FILE_HEIST,
  blueprintFilePath,
  PLAN_BRIEFING_MAX_BYTES,
  PLAN_POLICY,
  planBuildCapture,
  planBuildIntakePlan,
  planHeistBriefing,
  type PlanBuildSource,
} from '../src/plans/build-slice.js';
import { createPlanServer } from '../src/plans/server.js';
import { createManagedRepoIntakeResolver, managedRepoPathByName } from '../src/repos/managed-names.js';
import { largestBuildDocument, PANTRY_BUILD, pantryPalAgreedDocument, pantryPalDocument } from '../web/mock/plan-examples.js';

/**
 * The hand-off from the plan to the build (#693 phase 3, docs/PLAN-ROOM.md,
 * "From the plan to the build"): the owner approves heists of an agreed
 * build plan over HTTP, and the real intake and pipeline take them, each
 * heist with only its slice of the plan, each waiting for the heists it
 * needs to be merged.
 */

const TOKEN = 'handoff-test-token';
const REPO = 'pantry';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=GC test', '-c', 'user.email=gc-test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gc-handoff-')));
  const workspace = join(root, 'workspace');
  const repoPath = join(workspace, REPO);
  mkdirSync(repoPath, { recursive: true });
  git(repoPath, 'init', '-q');
  writeFileSync(join(repoPath, 'README.md'), 'Pantry Pal\n');
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '-q', '-m', 'start');
  const dataDir = join(root, 'data');
  const db = new LedgerDb(dataDir);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus() });
  const dispatch = vi.fn(async (_input: { jobId: string; title: string; briefing: string }) => ({ settled: Promise.resolve() }));
  // No free minion: what the approval queues stays queued, in order.
  const pipeline = new PipelineService({ ledger, dispatch: { dispatch }, capacity: () => ({ capacity: 1, occupied: 1, available: 0, queued: 0 }) });
  const intake = new IntakeService({
    dataDir, workspaceRoot: workspace, uploadsDir: join(dataDir, 'uploads'),
    managedRepos: createManagedRepoIntakeResolver(workspace, [REPO]),
    plans: (planId, revision) => planBuildCapture(ledger.planBuildSource(planId, revision)),
  });
  const approval = new IntakeApprovalService({ intake, ledger, pipeline });
  const turn = { busy: null as string | null };
  const build = createBuildHandoff({
    ledger, intake, approval, pipeline,
    repoPath: (name) => managedRepoPathByName(workspace, [REPO], name),
    busy: () => turn.busy,
  });
  const plans = createPlanServer({
    config: { auth: { token: TOKEN }, managedRepos: [REPO] },
    ledger,
    planner: {
      say: () => { throw new Error('no planner in this test'); },
      retry: () => { throw new Error('no planner in this test'); },
      turnOf: () => ({ state: 'idle', partial: '' }),
      subscribe: () => () => {},
    },
    build,
  });
  const gate = jobTokenRouteGate({ instanceToken: TOKEN, log: () => {} });
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    req.resume();
    if (gate(req, res, path) || plans.requestHook(req, res, path)) return;
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { plans.dispose(); server.close(); pipeline.dispose(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, auth: string | null = TOKEN): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  /** Pantry Pal, agreed with its build plan: both cards answered, then the
   * agreed document written as version 1. */
  const agreedPlan = (repo: string | null = REPO, document: Record<string, unknown> = pantryPalAgreedDocument(), more: readonly string[] = []): string => {
    const plan = ledger.createPlan({ name: 'Pantry Pal', ...(repo === null ? {} : { repo }) }, (name) => name === REPO || name === 'gone');
    ledger.askPlanQuestions(plan.id, [
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
      ...more.map((key) => ({ key, kind: 'open', question: `What about ${key}?`, context: 'One line is enough.' })),
    ]);
    for (const key of more) ledger.answerPlanQuestion(plan.id, key, { answer: { kind: 'text', text: `As you think best for ${key}` }, cardRevision: 1 });
    ledger.answerPlanQuestion(plan.id, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
    ledger.answerPlanQuestion(plan.id, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
    ledger.recordPlanBlueprint(plan.id, { document });
    return plan.id;
  };
  const buildView = async (planId: string): Promise<{ revision: number; sha256: string; holds: unknown[]; approvals: { approvalId: string; selected: string[]; blueprintFile: boolean }[] }> => {
    const reply = await call('GET', `/api/plans/${planId}/build`);
    expect(reply.status).toBe(200);
    return reply.body['build'] as never;
  };
  const approve = async (planId: string, selected: readonly string[], overrides: Record<string, unknown> = {}, auth: string | null = TOKEN): Promise<Reply> => {
    const view = await buildView(planId);
    return call('POST', `/api/plans/${planId}/build/approve`, { revision: view.revision, sha256: view.sha256, selected, ...overrides }, auth);
  };
  return { root, repoPath, db, ledger, pipeline, intake, approval, dispatch, turn, call, agreedPlan, buildView, approve };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const ALL = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];

/** The pipeline's entries by the heist each was approved as, from intake's
 * frozen briefings. */
function entriesByHeist(h: Fixture): ReadonlyMap<string, { readonly id: string; readonly state: string; readonly briefing: string; readonly prerequisites: readonly { readonly id: string; readonly milestone: string }[] }> {
  return new Map(h.ledger.listPipelineEntries().map((entry) => [(JSON.parse(entry.briefing) as { heist: Heist }).heist.id, entry]));
}
function briefingOf(h: Fixture, key: string): Record<string, unknown> & { plan: Record<string, unknown>; heist: Heist; provenance: { snapshots: Record<string, unknown>[] } } {
  return JSON.parse(entriesByHeist(h).get(key)!.briefing) as never;
}
function thrown(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  throw new Error('expected a refusal, and none came');
}
function planEvents(h: Fixture): number {
  return h.ledger.listEvents({ limit: 1000 }).filter((event) => event.kind === 'plan.build-approved').length;
}

describe('the owner approves the build, and intake and the pipeline take it', () => {
  it('queues every heist ticked and the Blueprint heist, each waiting for the heists it needs to be merged', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const reply = await h.approve(planId, ALL);
    expect(reply.status).toBe(200);
    const handed = reply.body['handedOver'] as { key: string; title: string; state: string }[];
    expect(handed.map((item) => item.key).sort()).toEqual([...ALL, BLUEPRINT_FILE_HEIST].sort());
    expect(handed.find((item) => item.key === BLUEPRINT_FILE_HEIST)?.title).toBe('Put the Blueprint in the repository');
    // No minion is free: the queue holds them all, and none has started.
    expect(handed.every((item) => item.state === 'ready' || item.state === 'waiting')).toBe(true);
    expect(h.dispatch).not.toHaveBeenCalled();
    const entries = entriesByHeist(h);
    const id = (key: string): string => entries.get(key)!.id;
    const needs = (key: string): unknown => entries.get(key)!.prerequisites;
    // Wave 1 (and GC's Blueprint heist) waits on nothing; later waves wait
    // for the merge of what they build on.
    expect(needs('shared-list')).toEqual([]);
    expect(needs('barcode-scanning')).toEqual([]);
    expect(needs(BLUEPRINT_FILE_HEIST)).toEqual([]);
    expect(needs('quick-add')).toEqual([{ id: id('shared-list'), milestone: 'merged' }, { id: id('barcode-scanning'), milestone: 'merged' }]);
    expect(needs('live-updates')).toEqual([{ id: id('shared-list'), milestone: 'merged' }]);
    expect(needs('offline-ticks')).toEqual([{ id: id('live-updates'), milestone: 'merged' }]);
    expect([...entries.values()].every((entry) => entry.state === 'ready' || entry.state === 'waiting')).toBe(true);
    // The approval is recorded, and the build view lists it.
    const approval = reply.body['approval'] as { approvalId: string; revision: number; selected: string[]; blueprintFile: boolean; repo: string };
    expect(approval).toMatchObject({ revision: 1, selected: ALL, blueprintFile: true, repo: REPO });
    expect((await h.buildView(planId)).approvals.map((item) => item.approvalId)).toEqual([approval.approvalId]);
    expect(planEvents(h)).toBe(1);
  });

  it('gives each heist only its slice of the plan, under GC\'s plan policy, with hashes in place of the plan\'s other text', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = briefingOf(h, 'quick-add');
    const doc = pantryPalAgreedDocument() as { requirements: { id: string; text: string }[]; sections: { how: string } };
    const text = (id: string): string => doc.requirements.find((requirement) => requirement.id === id)!.text;
    expect(quick.plan).toEqual({
      policy: PLAN_POLICY,
      name: 'Pantry Pal',
      version: 1,
      requirements: [{ id: 'R3', text: text('R3') }],
      architecture: doc.sections.how,
      steps: [{ title: 'You add oat milk', sub: 'scan it or type it', who: 'You', requirements: ['R3'], what: expect.stringContaining('emailed link') }],
      // The answer the step was drawn from; the other card decides a step
      // of another heist, and no assumption sits on R3.
      decisions: [{ question: 'How should you sign in?', answer: 'An emailed link, no password', note: null }],
      waitsFor: [
        { title: 'Shared list', because: 'it puts what you scan on the shared list' },
        { title: 'Barcode scanning', because: 'it puts what you scan on the shared list' },
      ],
      blueprintFile: '.gru-command/plans/pantry-pal.md',
    });
    const briefing = JSON.stringify(quick);
    for (const other of ['R1', 'R2', 'R4']) expect(briefing).not.toContain(text(other));
    expect(briefing).not.toContain('On a small server we rent');
    // Provenance names the parts it drew from by hash, never by their text.
    expect(quick.provenance.snapshots.map((snapshot) => snapshot['id']).sort()).toEqual(['blueprint', 'decision-sign-in', 'heist-barcode-scanning', 'heist-quick-add', 'heist-shared-list', 'how', 'requirement-R3', 'step-add']);
    expect(quick.provenance.snapshots.every((snapshot) => Object.keys(snapshot).sort().join() === 'id,kind,locator,revision,sha256')).toBe(true);
    // An assumption about a heist's requirement comes along.
    expect(briefingOf(h, 'live-updates').plan['decisions']).toEqual([{ assumed: 'Within a minute is fast enough; it need not be instant.' }]);
  });

  it('puts the Blueprint in the repository through a heist that names no tool, language or host', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    const file = briefingOf(h, BLUEPRINT_FILE_HEIST);
    const source = h.ledger.planBuildSource(planId, 1);
    expect(file.plan).toEqual({
      policy: PLAN_POLICY, name: 'Pantry Pal', version: 1,
      blueprintFile: { path: '.gru-command/plans/pantry-pal.md', markdown: blueprintMarkdown(source.document, source.decisions, { title: 'Pantry Pal' }) },
    });
    // Any language, either runtime, GitHub or GitLab: the words GC writes
    // for its heists assume none of them.
    for (const key of [BLUEPRINT_FILE_HEIST, 'shared-list']) {
      const { heist } = briefingOf(h, key);
      const words = JSON.stringify([heist.goal, heist.scope, heist.exclusions, heist.acceptance, heist.verification, heist.splitMergeRationale].flat().map((statement) => statement.text));
      expect(words).not.toMatch(/\b(?:npm|node|github|gitlab|claude|pi)\b/iu);
    }
  });

  it('carries a heist\'s requirement and decision into the spec Perkins freezes for it', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    const entry = entriesByHeist(h).get('shared-list')!;
    // The job the pipeline would start from this entry carries its briefing.
    h.ledger.addJob({ id: 'shared-list-build', repo: REPO, title: 'Shared list', briefing: entry.briefing });
    const contract = h.ledger.effectiveContract('shared-list-build')!;
    const base = git(h.repoPath, 'rev-parse', 'HEAD');
    writeFileSync(join(h.repoPath, 'list.txt'), 'one list\n');
    git(h.repoPath, 'add', '.');
    git(h.repoPath, 'commit', '-q', '-m', 'shared list');
    const target = git(h.repoPath, 'rev-parse', 'HEAD');
    const frozen = freezeReviewInputs({ roundId: 'round-shared-list', repoPath: h.repoPath, artifactRoot: join(h.root, 'artifacts'), baseRef: base, targetRef: target, spec: contract.text!, jobId: 'shared-list-build' });
    const spec = readFileSync(join(frozen.directory, 'spec-context.md'), 'utf8');
    expect(spec).toContain('Both people see the same list on their own phone.');
    expect(spec).toContain('On a small server we rent');
    expect(spec).toContain(PLAN_POLICY);
    expect(Buffer.byteLength(spec)).toBeLessThan(FROZEN_SPEC_MAX_BYTES);
  });

  it('finishes the same approval sent again and hands nothing over twice; a later approval brings the rest', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const first = await h.approve(planId, ['barcode-scanning', 'shared-list']);
    expect(first.status).toBe(200);
    const again = await h.approve(planId, ['shared-list', 'barcode-scanning']);
    expect(again.status).toBe(200);
    expect(again.body['approval']).toEqual(first.body['approval']);
    expect(h.ledger.listPipelineEntries()).toHaveLength(3);
    expect(planEvents(h)).toBe(1);
    // Ticked again on their own, they are refused: they are handed over.
    const twice = await h.approve(planId, ['shared-list']);
    expect(twice).toMatchObject({ status: 409, body: { error: 'build_selection', detail: 'Shared list is already handed over as they read in this version: untick it.' } });
    // Quick add waits on both, now handed over; the Blueprint heist is not
    // handed over twice.
    const rest = await h.approve(planId, ['quick-add']);
    expect(rest.status).toBe(200);
    expect(rest.body['approval']).toMatchObject({ selected: ['quick-add'], blueprintFile: false });
    const entries = entriesByHeist(h);
    expect(entries.get('quick-add')!.prerequisites).toEqual([{ id: entries.get('shared-list')!.id, milestone: 'merged' }, { id: entries.get('barcode-scanning')!.id, milestone: 'merged' }]);
    expect(h.ledger.listPipelineEntries()).toHaveLength(4);
  });

  it('finishes an approval an interruption cut short when it is sent again: what was queued stays, the rest follows, nothing twice', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const enqueue = h.pipeline.enqueue.bind(h.pipeline);
    let calls = 0;
    const cut = vi.spyOn(h.pipeline, 'enqueue').mockImplementation((entry) => {
      calls += 1;
      if (calls === 3) throw new Error('the machine went to sleep');
      return enqueue(entry);
    });
    expect(await h.approve(planId, ALL)).toMatchObject({
      status: 503,
      body: { error: 'build_interrupted', detail: 'GC was interrupted while handing the heists to the minions: approve again with the same ticks to finish. Nothing is handed over twice.' },
    });
    expect([h.ledger.listPipelineEntries().length, planEvents(h)]).toEqual([2, 1]);
    cut.mockRestore();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    expect([h.ledger.listPipelineEntries().length, planEvents(h)]).toEqual([ALL.length + 1, 1]);
  });

  it('refreshes the Blueprint in the repository with each approved change, and leaves a heist already handed over to finish as approved', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const first = entriesByHeist(h);
    const heists = [...(PANTRY_BUILD['heists'] as Record<string, unknown>[])];
    heists[2] = { ...heists[2], goal: 'One scan adds it to the shared list.' };
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    // The changed heist goes again as a follow-up, with a new Blueprint file;
    // what it waits on is handed over as it reads in this version too.
    const next = await h.approve(planId, ['quick-add']);
    expect([next.status, next.body['approval']]).toMatchObject([200, { revision: 2, selected: ['quick-add'], blueprintFile: true }]);
    const now = entriesByHeist(h);
    expect(h.ledger.listPipelineEntries()).toHaveLength(ALL.length + 1 + 2);
    expect([now.get('quick-add')!.id, now.get(BLUEPRINT_FILE_HEIST)!.id].some((id) => [...first.values()].some((entry) => entry.id === id))).toBe(false);
    expect(now.get('quick-add')!.prerequisites).toEqual(first.get('quick-add')!.prerequisites);
    expect(String((briefingOf(h, BLUEPRINT_FILE_HEIST).plan['blueprintFile'] as { markdown: string }).markdown)).toContain('One scan adds it to the shared list.');
    // The first version's heists stay as they were approved.
    expect(h.pipeline.entry(first.get('quick-add')!.id)?.state).toBe(first.get('quick-add')!.state);
  });
});

describe('who can approve', () => {
  it('takes only the owner\'s token: no token, a job token, or a call during any planner turn is refused, and nothing is queued', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, {}, null)).status).toBe(401);
    // A job token, even a current one, is refused before any plan route
    // sees it.
    const job = createJobTokenAuthority().mint('some-job').reveal();
    expect(await h.approve(planId, ALL, {}, job)).toMatchObject({ status: 403, body: { error: 'job_token_route_refused' } });
    // Margo holds the owner's token, so nothing is approved while a turn of
    // any plan runs: this one's or another's.
    for (const running of [planId, h.agreedPlan()]) {
      h.turn.busy = running;
      expect(await h.approve(planId, ALL)).toMatchObject({ status: 409, body: { error: 'planner_working', detail: 'Margo is working on Pantry Pal right now. Approve once she has finished, so the plan you approve is the one you read.' } });
    }
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(planEvents(h)).toBe(0);
    h.turn.busy = null;
    expect((await h.approve(planId, ALL)).status).toBe(200);
  });

  it('keeps a plan\'s build off intake\'s own routes: no plan source there, and no decision on a plan\'s proposal', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await expect(h.intake.preview({ repoPath: h.repoPath, intakeId: planId, requestId: 'r1', source: { kind: 'plan', planId, revision: 1 } }))
      .rejects.toMatchObject({ code: 'intake_invalid_request', message: expect.stringContaining('POST /api/plans/:id/build/approve') });
    // A proposal the Plan room made cannot be decided through intake.
    const source = h.ledger.planBuildSource(planId, 1);
    const proposal = await h.intake.previewPlan({ repoPath: h.repoPath, intakeId: planId, requestId: 'r2', source: { kind: 'plan', planId, revision: 1 }, plan: planBuildIntakePlan(source, planBuildCapture(source)) });
    const decision = { repoPath: h.repoPath, intakeId: planId, requestId: 'r2', revisionId: proposal.revisionId, expectedToken: null };
    for (const decide of [() => h.approval.review(decision), () => h.approval.reject(decision), () => h.approval.approve({ ...decision, selected: ['shared-list'] })]) {
      expect(thrown(decide)).toMatchObject({ code: 'intake_plan_source', status: 409 });
    }
    const slicing = new IntakeSlicingService({ intake: h.intake, ledger: h.ledger, dispatch: vi.fn(async () => ({})), notifications: { post: vi.fn() } });
    await expect(slicing.commission({ repoPath: h.repoPath, intakeId: planId, requestId: 'r2', revisionId: proposal.revisionId }))
      .rejects.toMatchObject({ code: 'intake_plan_source', status: 409, message: expect.stringContaining('never sliced again') });
    await expect(h.intake.revise({ repoPath: h.repoPath, intakeId: planId, requestId: 'r3', previousRequestId: 'r2', revisionId: proposal.revisionId, plan: proposal.plan }))
      .rejects.toMatchObject({ code: 'intake_invalid_request', message: expect.stringContaining('a plan\'s proposal is not refined here') });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });
});

describe('the approval binds to what the owner read', () => {
  it('refuses an older version in plain words, saying what changed', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const read = await h.buildView(planId);
    const next = pantryPalAgreedDocument() as { build: { heists: Record<string, unknown>[] } };
    const heists = [...(PANTRY_BUILD['heists'] as Record<string, unknown>[])];
    heists[2] = { ...heists[2], goal: 'One scan adds it to the shared list.' };
    heists.push({ key: 'stock-photos', title: 'Stock photos', goal: 'Each item shows a picture.', verify: 'Oat milk shows a carton.', covers: ['R1'] });
    h.ledger.recordPlanBlueprint(planId, { document: { ...next, build: { heists } } });
    const stale = await h.call('POST', `/api/plans/${planId}/build/approve`, { revision: read.revision, sha256: read.sha256, selected: ALL });
    expect(stale).toMatchObject({
      status: 409,
      body: {
        error: 'build_stale',
        detail: 'Margo wrote version 2 after version 1, the one you read: Quick add changed; Stock photos is new. Read version 2, then approve it.',
        revision: 2,
        changes: [{ key: 'quick-add', title: 'Quick add', change: 'changed' }, { key: 'stock-photos', title: 'Stock photos', change: 'new' }],
      },
    });
    expect(await h.call('POST', `/api/plans/${planId}/build/approve`, { revision: 2, sha256: read.sha256, selected: ALL }))
      .toMatchObject({ status: 409, body: { error: 'build_changed', detail: 'This is not the build plan of version 2 as GC keeps it: read it again, then approve what you see.' } });
    expect(await h.call('POST', `/api/plans/${planId}/build/approve`, { revision: 3, sha256: read.sha256, selected: ALL }))
      .toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect((await h.approve(planId, ALL)).status).toBe(200);
  });

  it('approves only an agreed version with a build plan, for a plan whose repository GC manages', async () => {
    const h = await fixture();
    const drafting = h.agreedPlan(REPO, { ...pantryPalDocument(), flow: (pantryPalAgreedDocument() as { flow: unknown }).flow, build: PANTRY_BUILD });
    expect(await h.approve(drafting, ALL)).toMatchObject({ status: 409, body: { error: 'build_not_ready', detail: 'Version 1 of Pantry Pal is still a draft: agree the Blueprint with Margo first, then approve its build plan.' } });
    // A version agreed before Blueprints carried a build plan, as stored then.
    const unbuilt = h.agreedPlan();
    const { build: _, ...before } = pantryPalAgreedDocument();
    h.db.handle.prepare('UPDATE plan_blueprints SET body = ? WHERE plan_id = ? AND revision = 1').run(JSON.stringify(before), unbuilt);
    const view = await h.buildView(unbuilt);
    expect(view.sha256).toBeNull();
    expect(await h.call('POST', `/api/plans/${unbuilt}/build/approve`, { revision: 1, sha256: '0'.repeat(64), selected: ['shared-list'] }))
      .toMatchObject({ status: 409, body: { error: 'build_not_ready', detail: 'Version 1 of Pantry Pal was agreed before Blueprints carried a build plan: ask Margo to write it again with one, then approve that.' } });
    const homeless = h.agreedPlan(null);
    expect(await h.approve(homeless, ALL)).toMatchObject({ status: 409, body: { error: 'build_no_repository', detail: "Pantry Pal has no repository yet, so its build can't start." } });
    const gone = h.agreedPlan('gone');
    expect(await h.approve(gone, ALL)).toMatchObject({ status: 409, body: { error: 'build_no_repository', detail: "Pantry Pal's repository, gone, is not one GC manages now, so its build can't start." } });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });

  it('refuses a heist ticked without the heists it waits on, and a heist the plan does not have', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect(await h.approve(planId, ['quick-add', 'shared-list'])).toMatchObject({
      status: 409, body: { error: 'build_selection', detail: 'Quick add waits on Barcode scanning: tick Barcode scanning too, or approve it first.' },
    });
    expect(await h.approve(planId, ['offline-ticks'])).toMatchObject({
      status: 409, body: { error: 'build_selection', detail: 'Offline ticks waits on Live updates: tick Live updates too, or approve it first.' },
    });
    expect(await h.approve(planId, ['shared-list', 'recipes'])).toMatchObject({ status: 400, body: { error: 'plan_invalid', detail: 'version 1\'s build plan has no heist "recipes"' } });
    expect(await h.approve(planId, [])).toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });
});

describe('open questions hold heists back', () => {
  it('refuses a ticked heist an answer given after the version holds, naming the question and why, and lets the rest through', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    // A new answer to "sign-in", from which "You add oat milk" (R3) was drawn.
    h.ledger.answerPlanQuestion(planId, 'sign-in', { answer: { kind: 'text', text: 'A code by text message' }, cardRevision: 1 });
    expect((await h.buildView(planId)).holds).toEqual([expect.objectContaining({ key: 'sign-in', reason: 'newer', heists: ['barcode-scanning', 'quick-add'] })]);
    const held = await h.approve(planId, ['shared-list', 'barcode-scanning', 'quick-add']);
    expect(held).toMatchObject({
      status: 409,
      body: {
        error: 'build_held',
        // The words the Blueprint page shows for the same hold.
        detail: 'Your answer to “How should you sign in?” is newer than this version. “You add oat milk” was drawn without it, so it holds Barcode scanning and Quick add until Margo redraws it. Untick Barcode scanning and Quick add to approve the rest now.',
        holds: [expect.objectContaining({ key: 'sign-in', reason: 'newer', heists: ['barcode-scanning', 'quick-add'] })],
      },
    });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    // What it does not hold goes through.
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
  });

  it('holds every heist with a newer answer to a question no step says it decides, and a question asked since takes the plan back to a draft', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(REPO, pantryPalAgreedDocument(), ['colours']);
    h.ledger.answerPlanQuestion(planId, 'colours', { answer: { kind: 'text', text: 'Green, not blue' }, cardRevision: 1 });
    expect(await h.approve(planId, ['shared-list'])).toMatchObject({
      status: 409,
      body: { error: 'build_held', detail: 'Your answer to “What about colours?” is newer than this version. No step of How it works says what it changes, so it holds every heist until Margo writes the Blueprint again.' },
    });
    // A question that waits never meets an agreed version: asking one takes
    // the Blueprint back to a draft first, which is not approved.
    expect(() => h.ledger.askPlanQuestions(planId, [{ key: 'fonts', kind: 'open', question: 'Which fonts?', context: 'One line is enough.' }])).toThrow(expect.objectContaining({ code: 'blueprint_agreed' }));
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });
});

describe('the size of a plan heist\'s briefing', () => {
  it('fits every briefing of the largest plan the Blueprint allows in its own limit, all approved at once', async () => {
    const h = await fixture();
    const largest = largestBuildDocument();
    const planId = h.agreedPlan(REPO, largest);
    const keys = ((largest['build'] as { heists: { key: string }[] }).heists).map((heist) => heist.key);
    const reply = await h.approve(planId, keys);
    expect(reply.status).toBe(200);
    const entries = h.ledger.listPipelineEntries();
    expect(entries).toHaveLength(keys.length + 1);
    const sizes = entries.map((entry) => Buffer.byteLength(entry.briefing));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(PLAN_BRIEFING_MAX_BYTES);
    // Each heist's slice: its twelve requirements and How it is built, at
    // their longest.
    const one = JSON.parse(entries.find((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === 'heist-30')!.briefing) as { plan: { requirements: unknown[]; architecture: string } };
    expect(one.plan.requirements).toHaveLength(12);
    expect(one.plan.architecture).toHaveLength(BLUEPRINT_SECTION_MAX_CHARS);
  });

  it('refuses in plain words a heist whose slice does not fit, and the Blueprint heist when the Blueprint does not', () => {
    const doc = (how: string, today: string | null, what = 'Big.'): BlueprintDocument => ({
      shape: 'agreed',
      sections: { what, who: 'A test.', done: 'It is refused.', scope: 'All.', today, how },
      requirements: [{ id: 'R1', text: 'One thing.', dropped: false }],
      assumptions: [], ideas: [], flow: null,
      build: { heists: [{ key: 'one', title: 'One', goal: 'Do it.', verify: 'It is done.', covers: ['R1'], after: [], because: null }] },
    });
    // Three bytes in UTF-8 for each unit the section limits count.
    const wide = (count: number): string => '中'.repeat(count);
    const briefing = (document: BlueprintDocument, heist: string): string => {
      const source: PlanBuildSource = { planId: 'plan-big', planName: 'Big', revision: 1, document, decisions: [] };
      const capture = planBuildCapture(source);
      const plan = planBuildIntakePlan(source, capture);
      return planHeistBriefing({ proposal: { snapshots: capture.snapshots, workflow: { id: 'w', sha256: 'f'.repeat(64) } as never }, heist: plan.heists.find((item) => item.id === heist)!, sourcePolicy: 'policy', approval: {} });
    };
    const fits = doc(wide(BLUEPRINT_SECTION_MAX_CHARS), null);
    expect(Buffer.byteLength(briefing(fits, 'one'))).toBeLessThanOrEqual(PLAN_BRIEFING_MAX_BYTES);
    // The Blueprint heist carries the whole Blueprint: two long sections of
    // wide characters are more than one briefing holds.
    const tooWide = doc(wide(BLUEPRINT_SECTION_MAX_CHARS), wide(BLUEPRINT_SECTION_MAX_CHARS), wide(BLUEPRINT_SECTION_MAX_CHARS));
    expect(thrown(() => briefing(tooWide, BLUEPRINT_FILE_HEIST))).toMatchObject({
      code: 'intake_plan_briefing_bounds', status: 413,
      message: expect.stringMatching(/^The Blueprint is too long to hand to one minion as a file: it needs \d+ KiB, and one heist's briefing holds at most 160 KiB\. Ask Margo to shorten it\.$/u),
    });
  });
});

describe('a plan version as intake reads it', () => {
  const source = (document: Record<string, unknown>, revision = 1, answered = true): PlanBuildSource => {
    const ledgerRoot = mkdtempSync(join(tmpdir(), 'gc-handoff-source-'));
    const db = new LedgerDb(ledgerRoot);
    const ledger = new LedgerApi(db.handle);
    cleanups.push(() => { db.close(); rmSync(ledgerRoot, { recursive: true, force: true }); });
    const plan = ledger.createPlan({ name: 'Pantry Pal' }, () => false);
    ledger.askPlanQuestions(plan.id, [
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
    ]);
    for (const key of answered ? ['data-storage', 'sign-in'] : []) ledger.answerPlanQuestion(plan.id, key, { answer: { kind: 'text', text: `Answer to ${key}` }, cardRevision: 1 });
    for (let at = 1; at <= revision; at += 1) ledger.recordPlanBlueprint(plan.id, { document: at === revision ? document : { ...document, sections: { ...(document['sections'] as object), what: `Draft ${at}.` } } });
    return ledger.planBuildSource(plan.id, revision);
  };

  it('maps an unchanged heist to the same intake heist in every version, so its earlier hand-over still counts', () => {
    const one = source(pantryPalAgreedDocument());
    const heists = [...(PANTRY_BUILD['heists'] as Record<string, unknown>[])];
    heists[4] = { ...heists[4], verify: 'Offline, a tick stays; online again, both phones show it.' };
    const two = source({ ...pantryPalAgreedDocument(), build: { heists } }, 2);
    const plan = (from: PlanBuildSource) => new Map(planBuildIntakePlan(from, planBuildCapture(from)).heists.map((heist) => [heist.id, JSON.stringify(heist)]));
    const before = plan(one);
    const after = plan(two);
    for (const key of ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates']) expect(after.get(key)).toBe(before.get(key));
    expect(after.get('offline-ticks')).not.toBe(before.get('offline-ticks'));
    // Every live requirement is the inventory, and every one is mapped.
    const capture = planBuildCapture(one);
    expect(capture.requirements.map((requirement) => requirement.id)).toEqual(['R1', 'R2', 'R3', 'R4']);
    expect(capture.snapshots.every((snapshot) => snapshot.kind === 'plan' && snapshot.raw === JSON.stringify(JSON.parse(snapshot.raw)))).toBe(true);
    expect(planBuildIntakePlan(one, capture).unmapped).toEqual([]);
  });

  it('never hands over a dashed step as settled', () => {
    const drafting = source(pantryPalDocument(), 1, false);
    const capture = planBuildCapture({ ...drafting, document: { ...drafting.document, build: { heists: [{ key: 'add', title: 'Add', goal: 'Add things.', verify: 'Things are added.', covers: ['R1', 'R2', 'R3', 'R4'], after: [], because: null }] } } });
    const heist = { id: 'add', title: 'Add' } as Heist;
    expect(thrown(() => planHeistBriefing({ proposal: { snapshots: capture.snapshots, workflow: {} as never }, heist, sourcePolicy: 'policy', approval: {} }))).toMatchObject({
      name: 'IntakeError', code: 'intake_invalid_plan', status: 409,
      message: 'the step "You add oat milk" still waits on the owner\'s answer, so no heist that builds it can be handed over',
    });
  });

  it('names the Blueprint\'s file from the plan\'s name', () => {
    expect(blueprintFilePath('Pantry Pal', 'plan-1')).toBe('.gru-command/plans/pantry-pal.md');
    expect(blueprintFilePath('Crème brûlée & co!', 'plan-1')).toBe('.gru-command/plans/creme-brulee-co.md');
    expect(blueprintFilePath('../../etc', 'plan-1')).toBe('.gru-command/plans/etc.md');
    expect(blueprintFilePath('???', 'plan-1')).toBe('.gru-command/plans/plan-1.md');
    expect(buildPlanSha256({ heists: [] })).toMatch(/^[0-9a-f]{64}$/u);
  });
});
