import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { BoardEngine } from '../src/board/engine.js';
import { BriefingReviewError } from '../src/briefing-review/types.js';
import { DEFAULT_MERGE_CONFIG, type MergeConfig } from '../src/config.js';
import { AUTO_MERGE_LEFT_EVENT, AUTO_MERGE_MERGED_EVENT, AUTO_MERGE_REQUESTED_EVENT, AUTO_MERGE_ROW_HIDE_MS, AutoMerger, autoMergeHeadUntil } from '../src/dispatch/auto-merge.js';
import { GITLAB_EVIDENCE_MAX_AGE_MS } from '../src/dispatch/gitlab-poll.js';
import { GITLAB_MR_OBSERVED_EVENT } from '../src/review-inputs/ci-evidence.js';
import type { GhMergePort, GhPull, RepoRef, TrackedLane } from '../src/dispatch/github-poll.js';
import { HEAD_CHECKS_EVENT } from '../src/dispatch/head-checks.js';
import { LANE_BASE_BRANCH_EVENT } from '../src/dispatch/worktree-port.js';
import { GruAwareness } from '../src/chat/awareness.js';
import { PipelineService } from '../src/dispatch/pipeline.js';
import { EventBus } from '../src/events/bus.js';
import { IntakeApprovalService } from '../src/intake/approval.js';
import { IntakeService } from '../src/intake/service.js';
import type { Heist } from '../src/intake/types.js';
import { jobTokenRouteGate } from '../src/job-token.js';
import { LedgerApi, type JobSummary } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import type { PipelineEntryStatus } from '../src/ledger/pipeline.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { createBuildHandoff } from '../src/plans/build-handoff.js';
import type { BlueprintDocument } from '../src/plans/blueprint-doc.js';
import { createBuildStatusReader, LONGEST_TIMER_MS, REFRESH_FAILURES_LOGGED } from '../src/plans/build-status-reader.js';
import { buildStatus, heldWords, type JobReview } from '../src/plans/build-status.js';
import type { BuildStatus, BuildSummary, HeistStatus } from '../src/plans/build-status-types.js';
import { BLUEPRINT_FILE_HEIST, planBuildCapture } from '../src/plans/build-slice.js';
import { createPlanServer } from '../src/plans/server.js';
import { createManagedRepoIntakeResolver, managedRepoPathByName, placeCachedRepoPath } from '../src/repos/managed-names.js';
import { largestBuildDocument, PANTRY_BUILD, pantryPalAgreedDocument, pantryPalNewRepoDocument } from '../web/mock/plan-examples.js';

/**
 * How a plan's build stands (#693 phase 3, docs/PLAN-ROOM.md, "How the build
 * stands"): every heist's state from the real records a job leaves as it
 * goes (the intake approval, the pipeline entry, the job, Perkins's round
 * and the branch's state), the words the owner and Gru read, what ranks
 * first where one status stands for several heists, what a read costs, and
 * the nudge an open page hears.
 */

const TOKEN = 'build-status-test-token';
const REPO = 'pantry';
const SHA = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
const ALL = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];
const GITHUB: RepoRef = { host: 'github.com', owner: 'example', repo: 'pantry' };
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=GC test', '-c', 'user.email=gc-test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

/** Pantry Pal's build plan with nothing waiting on anything: every heist can
 * start at once. */
function independentDocument(): Record<string, unknown> {
  const heists = (PANTRY_BUILD['heists'] as Record<string, unknown>[]).map(({ after: _after, because: _because, ...heist }) => heist);
  return { ...pantryPalAgreedDocument(), build: { heists } };
}

/** Pantry Pal with a question deciding a step that names no requirement:
 * an answer changed after the version holds every heist. */
function holdingDocument(): Record<string, unknown> {
  const doc = pantryPalAgreedDocument();
  const flow = doc['flow'] as { readonly steps: readonly Record<string, unknown>[] };
  return {
    ...doc,
    flow: { ...flow, steps: flow.steps.map((step) => (step['id'] === 'server' ? { ...step, decidedBy: ['data-storage'] } : step)) },
  };
}

async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gc-build-status-')));
  const workspace = join(root, 'workspace');
  const repoPath = join(workspace, REPO);
  mkdirSync(repoPath, { recursive: true });
  git(repoPath, 'init', '-q');
  writeFileSync(join(repoPath, 'README.md'), 'Pantry Pal\n');
  git(repoPath, 'add', '.');
  git(repoPath, 'commit', '-q', '-m', 'start');
  const dataDir = join(root, 'data');
  const db = new LedgerDb(dataDir);
  const bus = new EventBus();
  const ledger = new LedgerApi(db.handle, { bus });
  // The minions: a free one takes a heist the way dispatch does, as a job
  // under the entry's id; a refused one fails before any job exists.
  const room = { free: 0 };
  const refuse = new Set<string>();
  const dispatch = vi.fn(async (input: { jobId: string; title: string; briefing: string }) => {
    if (refuse.has(input.jobId)) throw new Error('the minion would not start');
    const entry = ledger.getPipelineEntry(input.jobId)!;
    ledger.addJob({ id: input.jobId, repo: entry.repo, title: input.title, briefing: input.briefing });
    room.free -= 1;
    return { settled: Promise.resolve() };
  });
  const gate = { defer: false };
  const pipeline = new PipelineService({
    ledger, bus, dispatch: { dispatch }, maxAdmissionFailures: 1,
    capacity: () => ({ capacity: 8, occupied: 8 - room.free, available: room.free, queued: 0 }),
    briefingReview: {
      evaluateDispatch: () => (gate.defer
        ? { admitted: false, error: new BriefingReviewError('briefing_review_not_commissioned', 'Nefario has not reviewed this briefing yet', 409), refusal: null }
        : { admitted: true, provenance: null }),
    },
  });
  const intake = new IntakeService({
    dataDir, workspaceRoot: workspace, uploadsDir: join(dataDir, 'uploads'),
    managedRepos: createManagedRepoIntakeResolver(workspace, [REPO]),
    plans: (planId, revision) => planBuildCapture(ledger.planBuildSource(planId, revision)),
  });
  const approval = new IntakeApprovalService({ intake, ledger, pipeline });
  const repoPathOf = (name: string): string | null => managedRepoPathByName(workspace, [REPO], name);
  const build = createBuildHandoff({ ledger, intake, approval, pipeline, repoPath: repoPathOf, busy: () => null, notify: () => {} });
  // As the service wires it: a head GC merges by itself (#709) is GC's.
  const status = createBuildStatusReader({ ledger, bus, repoPath: repoPathOf, mergesItself: (jobId, sha, now) => autoMergeHeadUntil(ledger, jobId, sha, now), workflow: () => intake.workflow() });
  const plans = createPlanServer({
    config: { auth: { token: TOKEN }, managedRepos: [REPO], dataDir },
    ledger,
    planner: {
      say: () => { throw new Error('no planner in this test'); },
      retry: () => { throw new Error('no planner in this test'); },
      sendNotes: () => { throw new Error('no planner in this test'); },
      turnOf: () => ({ state: 'idle', partial: '' }),
      busy: () => null,
      subscribe: () => () => {},
    },
    helpers: {
      searchAvailable: false,
      challenge: () => { throw new Error('no challenge in this test'); },
      research: () => { throw new Error('no research in this test'); },
      stop: () => { throw new Error('no challenge in this test'); },
      archived: () => {},
    },
    films: {
      start: () => { throw new Error('no film in this test'); },
      stop: () => { throw new Error('no film in this test'); },
      archived: () => {},
    },
    build,
    status,
    streamPingMs: 60_000,
  });
  const routeGate = jobTokenRouteGate({ instanceToken: TOKEN, log: () => {} });
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    req.resume();
    if (routeGate(req, res, path) || plans.requestHook(req, res, path)) return;
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => { plans.dispose(); status.dispose(); server.close(); pipeline.dispose(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  /** An agreed plan with its build plan, written as version 1. */
  const agreedPlan = (document: Record<string, unknown> = pantryPalAgreedDocument(), name = 'Pantry Pal'): string => {
    const plan = ledger.createPlan({ name, repo: REPO }, (candidate) => candidate === REPO);
    ledger.askPlanQuestions(plan.id, [
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
    ]);
    ledger.answerPlanQuestion(plan.id, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
    ledger.answerPlanQuestion(plan.id, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
    ledger.recordPlanBlueprint(plan.id, { document });
    return plan.id;
  };
  /** The owner approves; GC's own Blueprint heist is held, so the free
   * minions go to the plan's heists in order. */
  const approve = async (planId: string, selected: readonly string[]): Promise<number> => {
    const view = (await call('GET', `/api/plans/${planId}/build`)).body['build'] as { revision: number; sha256: string };
    const reply = await call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected, blueprintFile: false });
    for (const entry of ledger.listPipelineEntries({ states: ['waiting', 'ready'] })) {
      if ((JSON.parse(entry.briefing) as { heist: Heist }).heist.id === BLUEPRINT_FILE_HEIST && entry.holdReason === null) pipeline.hold(entry.id, 'not in this test');
    }
    return reply.status;
  };
  /** The build's status, as the page and Gru read it. */
  const read = async (planId: string): Promise<BuildStatus> => {
    const reply = await call('GET', `/api/plans/${planId}/build`);
    expect(reply.status).toBe(200);
    return (reply.body['build'] as { status: BuildStatus }).status;
  };
  /** Let free minions take what may start. */
  const settle = async (free: number): Promise<void> => {
    room.free = free;
    pipeline.schedule();
    await pipeline.whenIdle();
    room.free = 0;
  };
  /** The pipeline entry (= job) id of each heist handed over. */
  const jobOf = (key: string): string => {
    const entry = ledger.listPipelineEntries().filter((candidate) => (JSON.parse(candidate.briefing) as { heist: Heist }).heist.id === key).at(-1);
    if (entry === undefined) throw new Error(`no pipeline entry for ${key}`);
    return entry.id;
  };
  const prUrl = (jobId: string): string => `https://github.com/example/pantry/pull/${jobId.length}`;
  /** The minion opens its pull request: the job goes to review. */
  const openPr = (jobId: string): string => {
    ledger.setJobPr(jobId, prUrl(jobId));
    ledger.setJobStatus(jobId, 'in-review');
    const round = ledger.addRound({ jobId, targetRef: SHA });
    ledger.setRoundStatus(round.id, 'live');
    return round.id;
  };
  /** Perkins passes the head, and the branch reads open, clean and green. */
  const pass = (jobId: string, roundId: string): void => {
    ledger.setRoundVerdict(roundId, 'approved');
    ledger.appendCustomEvent({
      kind: 'github.branch-state',
      jobId,
      payload: {
        repo: 'example/pantry', branch: `gru/${jobId}`, sha: SHA, merged: false, pr_open: true, mergeable_state: 'clean',
        pr_number: 7, pr_url: prUrl(jobId), merge_commit_sha: null,
        ci: { sha: SHA, status: 'green', signature: '', failures: [], checks: ['ci'] },
      },
    });
  };
  return { root, repoPath, db, bus, ledger, intake, approval, build, pipeline, status, repoPathOf, gate, refuse, call, agreedPlan, approve, read, settle, jobOf, prUrl, openPr, pass, base };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

function heist(status: BuildStatus, key: string): HeistStatus {
  const found = status.heists.find((candidate) => candidate.key === key);
  if (found === undefined) throw new Error(`no heist ${key} in ${JSON.stringify(status.heists.map((item) => item.key))}`);
  return found;
}
function states(status: BuildStatus): Record<string, string> {
  return Object.fromEntries(status.heists.map((item) => [item.key, `${item.state}: ${item.words}`]));
}

describe('how a plan\'s build stands, from the records a heist leaves as it goes', () => {
  it('walks a heist from planned to merged: queued, building, with Perkins, ready for you to merge with its link, merged; what waits on it says so', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const before = await h.read(planId);
    expect(before.heists.map((item) => [item.key, item.state, item.words])).toEqual(ALL.map((key) => [key, 'planned', 'Not approved yet']));
    expect(before.summary).toEqual({ total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: true, agreeable: false });
    expect(before.lines).toEqual(['No heist is approved yet: the build plan has 5 heists.']);

    expect(await h.approve(planId, ALL)).toBe(200);
    expect(states(await h.read(planId))).toEqual({
      'shared-list': 'queued: Queued for the next free minion',
      'barcode-scanning': 'queued: Queued for the next free minion',
      'quick-add': 'waiting: Waiting on Shared list and Barcode scanning',
      'live-updates': 'waiting: Waiting on Shared list',
      'offline-ticks': 'waiting: Waiting on Live updates',
    });

    // Intake hands heists over by name, so Barcode scanning takes the first
    // free minion and Shared list the second.
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    expect(h.ledger.getJob(shared)?.status).toBe('dispatched');
    expect(heist(await h.read(planId), 'shared-list')).toMatchObject({ state: 'working', words: 'A minion is building it', jobId: shared, prUrl: null, revision: 1 });
    h.ledger.setJobStatus(shared, 'working');
    expect(heist(await h.read(planId), 'shared-list').state).toBe('working');

    const round = h.openPr(shared);
    expect(heist(await h.read(planId), 'shared-list')).toMatchObject({ state: 'with-perkins', words: 'With Perkins', prUrl: h.prUrl(shared) });
    // A round Perkins sent back keeps it with Perkins.
    h.ledger.setRoundVerdict(round, 'changes-requested');
    expect(heist(await h.read(planId), 'shared-list').state).toBe('with-perkins');
    h.ledger.setJobStatus(shared, 'working');
    const again = h.openPr(shared);
    h.pass(shared, again);
    const ready = await h.read(planId);
    expect(heist(ready, 'shared-list')).toMatchObject({ state: 'ready-to-merge', words: 'Ready for you to merge', prUrl: h.prUrl(shared), heldBy: null, reason: null });
    expect(heist(ready, 'live-updates')).toMatchObject({ state: 'waiting', words: 'Waiting for you to merge Shared list', waitingOn: [{ key: 'shared-list', title: 'Shared list', state: 'ready-to-merge' }] });
    expect(heist(ready, 'quick-add').words).toBe('Waiting for you to merge Shared list, and on Barcode scanning');
    expect(ready.summary).toEqual({ total: 5, merged: 0, ready: 1, failed: 0, held: 0, started: true, unreadable: false, approvable: false, agreeable: false });
    expect(ready.lines).toEqual([
      '0 of 5 heists merged; 1 ready for you to merge.',
      `Shared list is ready for you to merge: ${h.prUrl(shared)}.`,
      'A minion is building Barcode scanning.',
      'Quick add waits for you to merge Shared list, and on Barcode scanning.',
      'Live updates waits for you to merge Shared list.',
      'Offline ticks waits on Live updates.',
    ]);
    // R1 is Shared list's; the steps that show R1 say what it says.
    expect(ready.requirements.find((part) => part.id === 'R1')).toEqual({ id: 'R1', state: 'ready-to-merge', heists: ['shared-list'] });
    expect(ready.steps.find((part) => part.id === 'save')).toEqual({ id: 'save', state: 'ready-to-merge', heists: ['shared-list'] });

    h.ledger.setJobStatus(shared, 'merged');
    const merged = await h.read(planId);
    expect(heist(merged, 'shared-list')).toMatchObject({ state: 'merged', words: 'Merged' });
    expect(heist(merged, 'live-updates')).toMatchObject({ state: 'queued', waitingOn: [] });
    expect(heist(merged, 'quick-add').words).toBe('Waiting on Barcode scanning');
    expect(merged.summary).toMatchObject({ merged: 1, ready: 0 });
    expect(merged.lines[0]).toBe('1 of 5 heists merged.');
  });

  it('a heist whose pull request runs no checks is ready to merge on the same gate as FOR YOU, and stops being so when a check appears', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    h.ledger.setJobStatus(shared, 'working');
    const round = h.openPr(shared);
    h.ledger.setRoundVerdict(round, 'approved');
    const branchState = (ci: unknown): void => {
      h.ledger.appendCustomEvent({
        kind: 'github.branch-state', jobId: shared,
        payload: {
          repo: 'example/pantry', branch: `gru/${shared}`, sha: SHA, merged: false, pr_open: true, mergeable_state: 'clean',
          pr_number: 7, pr_url: h.prUrl(shared), merge_commit_sha: null, ci,
        },
      });
    };
    branchState(null);
    const board = new BoardEngine({ ledger: h.ledger, bus: h.bus });
    // Approved, but no check result and no read of "none": not ready.
    expect(heist(await h.read(planId), 'shared-list').state).toBe('with-perkins');
    expect(board.snapshot().ownerPrs).toEqual([]);
    // The poll's read after the approval: no check runs, no statuses, and
    // the repository sets no test command.
    h.ledger.appendCustomEvent({
      kind: HEAD_CHECKS_EVENT, jobId: shared,
      payload: {
        repo: 'example/pantry', pr_number: 7, pr_url: h.prUrl(shared), sha: SHA, round_id: round, outcome: 'none',
        check_runs: 0, statuses: 0, full_verify: 'none', reread_ms: 300_000,
      },
    });
    expect(heist(await h.read(planId), 'shared-list')).toMatchObject({ state: 'ready-to-merge', words: 'Ready for you to merge', prUrl: h.prUrl(shared) });
    expect(board.snapshot().ownerPrs?.map((row) => [row.jobId, row.noChecks?.testRun])).toEqual([[shared, 'not-run']]);
    // A workflow registers late: its pending run decides, here and on FOR YOU.
    branchState({ sha: SHA, status: 'pending', signature: '', failures: [], checks: [] });
    expect(heist(await h.read(planId), 'shared-list').state).toBe('with-perkins');
    expect(board.snapshot().ownerPrs).toEqual([]);
  });

  it('says a heist whose pull request changes only tests is being merged once GC merges it by itself, never that it waits for the owner, as FOR YOU does (#709)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    const pr = readyForMerge(h, shared, { 'test/shared-list.test.ts': 'it.todo("shares the list");\n' });
    const board = new BoardEngine({ ledger: h.ledger, bus: h.bus });
    // Perkins passed and GC has not decided yet: the owner is offered it, here and on FOR YOU.
    expect(heist(await h.read(planId), 'shared-list').state).toBe('ready-to-merge');
    expect(board.snapshot().ownerPrs?.map((row) => row.jobId)).toEqual([shared]);

    await considerMerge(h, pr, { auto: 'low-risk', autoExplicit: true, repos: {} });
    expect(h.ledger.listJobEvents(shared, { limit: 100 }).filter((event) => event.kind === AUTO_MERGE_MERGED_EVENT)).toHaveLength(1);
    const merging = await h.read(planId);
    expect(heist(merging, 'shared-list')).toMatchObject({ state: 'merging', words: 'Passed: it is being merged', prUrl: pr.url });
    expect(heist(merging, 'live-updates').words).toBe('Waiting on Shared list');
    expect(merging.summary.ready).toBe(0);
    expect(merging.lines).toContain('Shared list passed; it is being merged.');
    expect(merging.lines.join(' ')).not.toContain('for you to merge');
    expect(board.snapshot().ownerPrs ?? []).toEqual([]);
    // GitHub's merge reaches the ledger as the pull request merged.
    h.ledger.setJobStatus(shared, 'merged');
    expect(heist(await h.read(planId), 'shared-list').state).toBe('merged');
    // The service asks the same question as this fixture and FOR YOU.
    const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
    expect(main).toContain('\n    mergesItself: (jobId, sha, now) => autoMergeHeadUntil(ledger, jobId, sha, now),\n');
  });

  it('says ready for you to merge while GC only waits or is stopped, as FOR YOU does (#709)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const board = new BoardEngine({ ledger: h.ledger, bus: h.bus });
    // The first day: GC asks the owner on FOR YOU and waits a day after the
    // board first showed the card.
    const shared = h.jobOf('shared-list');
    const sharedPr = readyForMerge(h, shared, { 'test/shared-list.test.ts': 'it.todo("shares the list");\n' });
    await considerMerge(h, sharedPr, DEFAULT_MERGE_CONFIG);
    // Stopped: automatic merging is off.
    const scanning = h.jobOf('barcode-scanning');
    const scanningPr = readyForMerge(h, scanning, { 'test/scanning.test.ts': 'it.todo("scans");\n' });
    await considerMerge(h, scanningPr, { auto: 'off', autoExplicit: true, repos: {} });
    const left = (jobId: string): unknown[] => h.ledger.listJobEvents(jobId, { limit: 100 }).filter((event) => event.kind === AUTO_MERGE_LEFT_EVENT).map((event) => (event.payload as { reason: unknown }).reason);
    expect([left(shared), left(scanning)]).toEqual([['first_day'], ['auto_off']]);
    const status = await h.read(planId);
    expect(heist(status, 'shared-list')).toMatchObject({ state: 'ready-to-merge', words: 'Ready for you to merge', prUrl: sharedPr.url });
    expect(heist(status, 'barcode-scanning')).toMatchObject({ state: 'ready-to-merge', prUrl: scanningPr.url });
    expect(status.summary.ready).toBe(2);
    expect(status.lines).toContain(`Shared list is ready for you to merge: ${sharedPr.url}.`);
    expect(board.snapshot().ownerPrs?.map((row) => row.jobId).sort()).toEqual([shared, scanning].sort());
  });

  it('says why a heist failed, in plain words: no minion would start, cancelled, binned, closed unmerged, ended with nothing to merge', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    h.refuse.add(h.jobOf('shared-list'));
    h.pipeline.cancel(h.jobOf('barcode-scanning'), 'not needed now');
    await h.settle(5);
    expect(h.ledger.getPipelineEntry(h.jobOf('shared-list'))?.state).toBe('failed');
    const binned = h.jobOf('quick-add');
    h.ledger.setJobStatus(binned, 'working');
    h.ledger.setJobStatus(binned, 'binned');
    const closed = h.jobOf('live-updates');
    h.ledger.setJobStatus(closed, 'working');
    h.openPr(closed);
    h.ledger.setJobStatus(closed, 'done');
    const empty = h.jobOf('offline-ticks');
    h.ledger.setJobStatus(empty, 'working');
    h.ledger.setJobStatus(empty, 'done');
    const status = await h.read(planId);
    expect(states(status)).toEqual({
      'shared-list': 'failed: Failed: GC could not start a minion on it',
      'barcode-scanning': 'failed: Failed: it was cancelled before a minion started it',
      'quick-add': 'failed: Failed: its job was binned',
      'live-updates': 'failed: Failed: its pull request was closed without being merged',
      'offline-ticks': 'failed: Failed: it ended without a pull request to merge',
    });
    expect(status.summary).toMatchObject({ failed: 5, merged: 0 });
    expect(status.lines.slice(0, 2)).toEqual(['0 of 5 heists merged; 5 failed.', 'Shared list failed: GC could not start a minion on it.']);
  });

  it('says what waits on a failed heist, and who holds a held one and why: the owner, Gru, Silas or GC', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    h.refuse.add(h.jobOf('shared-list'));
    h.pipeline.hold(h.jobOf('barcode-scanning'), 'I want to choose the scanner first', { by: 'owner' });
    h.pipeline.hold(h.jobOf('live-updates'), 'it waits for the sync service', { by: 'gru' });
    h.pipeline.hold(h.jobOf('offline-ticks'), 'its lane is being cleaned', { by: 'silas' });
    await h.settle(2);
    const status = await h.read(planId);
    expect(heist(status, 'barcode-scanning')).toMatchObject({ state: 'held', words: 'Held by you: I want to choose the scanner first', heldBy: 'owner', reason: 'I want to choose the scanner first' });
    expect(heist(status, 'live-updates')).toMatchObject({ state: 'held', words: 'Held by Gru: it waits for the sync service', heldBy: 'gru' });
    expect(heist(status, 'offline-ticks')).toMatchObject({ state: 'held', heldBy: 'silas' });
    expect(heist(status, 'quick-add').words).toBe('Waiting on Shared list and Barcode scanning: Shared list has failed');
    // Held again by someone else, for another reason: the newest hold says who.
    h.pipeline.hold(h.jobOf('live-updates'), 'the owner wants to see the design first', { by: 'owner' });
    expect(heist(await h.read(planId), 'live-updates')).toMatchObject({ words: 'Held by you: the owner wants to see the design first', heldBy: 'owner' });
    // Each holder by name; a reason that names its holder first is not
    // told it twice.
    expect([
      heldWords('owner', 'I want to see the design first'), heldWords('gru', 'it waits for the sync service'), heldWords('silas', 'the tests are flaky'),
      heldWords('minion', 'it is blocked: ask Gru what it needs'), heldWords('gc', 'its record is gone'), heldWords('gru', 'Gru parked it'), heldWords('gc', 'GC was interrupted'),
    ]).toEqual([
      'Held by you: I want to see the design first', 'Held by Gru: it waits for the sync service', 'Held by Silas: the tests are flaky',
      'Held by its minion: it is blocked: ask Gru what it needs', 'Held by GC: its record is gone', 'Held: Gru parked it', 'Held: GC was interrupted',
    ]);
    // Both heists it waits on failed: both are named, and "have".
    h.pipeline.cancel(h.jobOf('barcode-scanning'), 'not needed now');
    expect(heist(await h.read(planId), 'quick-add').words).toBe('Waiting on Shared list and Barcode scanning: Shared list and Barcode scanning have failed');

    const other = await fixture();
    const second = other.agreedPlan(independentDocument());
    await other.approve(second, ALL);
    await other.settle(5);
    // GC blocks a job (a restart's recovery, an admission it could not
    // finish) as its minion does: the words blame neither.
    const stuck = other.jobOf('shared-list');
    other.ledger.setJobStatus(stuck, 'blocked');
    // Only Gru parks a job (no code in GC parks one by itself).
    const paused = other.jobOf('barcode-scanning');
    other.ledger.setJobStatus(paused, 'parked');
    const held = await other.read(second);
    expect(heist(held, 'shared-list')).toMatchObject({ state: 'held', words: 'Held: its work is blocked: ask Gru what it needs', heldBy: 'gc', jobId: stuck });
    expect(heist(held, 'barcode-scanning')).toMatchObject({ state: 'held', words: 'Held: Gru parked it: ask Gru why, or to start it again', heldBy: 'gru' });
    expect(held.summary).toMatchObject({ held: 2 });
    expect(held.lines[0]).toBe('0 of 5 heists merged; 2 held.');
  });

  it('says a heist waits for Nefario when its briefing must be checked first', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    h.gate.defer = true;
    await h.approve(planId, ALL);
    await h.settle(2);
    expect(h.ledger.getPipelineEntry(h.jobOf('shared-list'))?.deferReason).toContain('briefing_review_not_commissioned');
    const status = await h.read(planId);
    expect(heist(status, 'shared-list')).toMatchObject({ state: 'queued', words: 'Queued: Nefario checks its briefing first' });
    expect(status.lines).toContain('Shared list is queued: Nefario checks its briefing first.');
  });

  it('ranks failed and held first, then ready for you to merge above building, wherever one status stands for several heists', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    await h.settle(5);
    // R3 is built by Barcode scanning and Quick add; step "add" shows R3.
    const scanning = h.jobOf('barcode-scanning');
    const quick = h.jobOf('quick-add');
    h.ledger.setJobStatus(quick, 'working');
    h.ledger.setJobStatus(scanning, 'working');
    const part = async (): Promise<readonly string[]> => {
      const status = await h.read(planId);
      return [status.requirements.find((item) => item.id === 'R3')!.state, status.steps.find((item) => item.id === 'add')!.state];
    };
    expect(await part()).toEqual(['working', 'working']);
    // With Perkins ranks below building: the part is still being built.
    const round = h.openPr(scanning);
    expect(heist(await h.read(planId), 'barcode-scanning').state).toBe('with-perkins');
    expect(await part()).toEqual(['working', 'working']);
    h.pass(scanning, round);
    expect(await part()).toEqual(['ready-to-merge', 'ready-to-merge']);
    h.ledger.setJobStatus(quick, 'blocked');
    expect(await part()).toEqual(['held', 'held']);
    h.ledger.setJobStatus(quick, 'binned');
    expect(await part()).toEqual(['failed', 'failed']);
    h.ledger.setJobStatus(scanning, 'merged');
    expect(await part()).toEqual(['failed', 'failed']);
    expect((await h.read(planId)).requirements.find((item) => item.id === 'R3')!.heists).toEqual(['barcode-scanning', 'quick-add']);
  });

  it('leaves nothing behind when an approval fails midway, and the same approval goes through when it is sent again', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const enqueue = h.pipeline.enqueue.bind(h.pipeline);
    let calls = 0;
    const cut = vi.spyOn(h.pipeline, 'enqueue').mockImplementation((entry) => {
      calls += 1;
      if (calls === 3) throw new Error('the machine went to sleep');
      return enqueue(entry);
    });
    expect(await h.approve(planId, ALL)).toBe(503);
    const cutShort = await h.read(planId);
    expect(states(cutShort)).toEqual(Object.fromEntries(ALL.map((key) => [key, 'planned: Not approved yet'])));
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(h.ledger.planBuildState(planId)).toBeNull();
    cut.mockRestore();
    expect(await h.approve(planId, ALL)).toBe(200);
    expect((await h.read(planId)).heists.filter((item) => item.state === 'planned')).toEqual([]);
  });

  it('says GC lost the record of a heist\'s place in the queue, rather than that an approval was cut short', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    const shared = h.jobOf('shared-list');
    const forgetful = Object.assign(Object.create(h.ledger) as LedgerApi, {
      pipelineEntryStatuses: (ids: readonly string[]) => new Map([...h.ledger.pipelineEntryStatuses(ids)].filter(([id]) => id !== shared)),
    });
    const lost = createBuildStatusReader({ ledger: forgetful, repoPath: h.repoPathOf }).status(h.ledger.getPlanView(planId).plan)!;
    expect(heist(lost, 'shared-list')).toMatchObject({ state: 'held', heldBy: 'gc', words: 'Held: GC has lost the record of its place in the queue; ask Gru to look into it' });
    expect(heist(lost, 'quick-add').state).toBe('queued');
  });

  it('keeps a heist changed after approval as its work stands, with the change beside it, and tells one the newest version dropped while its work goes on', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    h.ledger.setJobStatus(shared, 'working');
    const heists = (PANTRY_BUILD['heists'] as Record<string, unknown>[]).map((item) => {
      if (item['key'] === 'quick-add') return { ...item, goal: 'One scan adds it to the shared list.' };
      if (item['key'] === 'shared-list') return { ...item, verify: 'Both phones show the same items.' };
      if (item['key'] === 'live-updates') return { ...item, covers: ['R2', 'R4'] };
      return item;
    }).filter((item) => item['key'] !== 'offline-ticks');
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    const status = await h.read(planId);
    expect(status.heists.map((item) => item.key)).toEqual(['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks']);
    expect(heist(status, 'shared-list')).toMatchObject({ state: 'working', words: 'A minion is building it', jobId: shared, revision: 1, changed: 'Being built as version 1 read it; version 2 changes it: ticking it queues the change' });
    expect(heist(status, 'quick-add')).toMatchObject({ state: 'waiting', revision: 1, changed: 'Approved as version 1 read it; version 2 changes it: ticking it queues the change' });
    expect(heist(status, 'barcode-scanning').changed).toBeNull();
    // Dropped from version 2, its work goes on as approved, out of the
    // counts and of the parts: version 2's R4 is Live updates' alone.
    expect(heist(status, 'offline-ticks')).toMatchObject({ state: 'waiting', revision: 1, requirements: ['R4'], changed: 'Approved as version 1 read it; version 2 drops it' });
    expect(status.requirements.find((part) => part.id === 'R4')).toEqual({ id: 'R4', state: 'waiting', heists: ['live-updates'] });
    expect(status.summary).toMatchObject({ total: 4, merged: 0 });
    expect(status.lines).toEqual([
      '0 of 4 heists merged.',
      'A minion is building Shared list.',
      'A minion is building Barcode scanning.',
      'Quick add waits on Shared list and Barcode scanning.',
      'Live updates waits on Shared list.',
      'Shared list: being built as version 1 read it; version 2 changes it: ticking it queues the change.',
      'Quick add: approved as version 1 read it; version 2 changes it: ticking it queues the change.',
      'Live updates: approved as version 1 read it; version 2 changes it: ticking it queues the change.',
      'Offline ticks is no longer in the plan: your next approval cancels it, and it waits on Live updates.',
    ]);
    // Once its entry is cancelled before a minion started it, it is gone with
    // the plan's change.
    h.pipeline.cancel(h.jobOf('offline-ticks'), 'version 2 drops it');
    const after = await h.read(planId);
    expect(after.heists.map((item) => item.key)).toEqual(['shared-list', 'barcode-scanning', 'quick-add', 'live-updates']);
    expect(after.lines.join(' ')).not.toContain('Offline ticks');
  });

  it('says every heist is merged once they all are', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    await h.settle(5);
    for (const key of ALL) {
      const job = h.jobOf(key);
      h.ledger.setJobStatus(job, 'working');
      h.openPr(job);
      h.ledger.setJobStatus(job, 'merged');
    }
    const status = await h.read(planId);
    // Dated by its last merge, the newest last change of the merged jobs
    // (BUILD's bands read a merged job by the same time).
    const lastMerge = ALL.map((key) => h.ledger.getJob(h.jobOf(key))!.updatedAt).sort().at(-1)!;
    expect(status.summary).toEqual({ total: 5, merged: 5, ready: 0, failed: 0, held: 0, started: true, unreadable: false, approvable: false, agreeable: false, doneAt: lastMerge });
    expect(status.lines).toEqual(['All 5 heists merged.']);
    expect(status.requirements.every((part) => part.state === 'merged')).toBe(true);
  });

  it('dates a build only once every heist of the newest version is merged, by its last merge, and never guesses a time it does not have', () => {
    const raw = independentDocument() as { readonly flow?: { readonly steps?: readonly Record<string, unknown>[] } };
    const document = {
      ...raw,
      flow: { ...raw.flow, steps: (raw.flow?.steps ?? []).map((step) => ({ ...step, requirements: Array.isArray(step['requirements']) ? step['requirements'] : [] })) },
    } as unknown as BlueprintDocument;
    const times = ['2026-12-18T09:00:00.000Z', '2026-12-19T16:30:00.000Z', '2026-12-17T08:00:00.000Z', '2026-12-19T11:00:00.000Z', '2026-12-18T20:00:00.000Z'];
    const read = (jobOf: (key: string, index: number) => (Pick<JobSummary, 'id' | 'status' | 'prUrl'> & { readonly updatedAt?: string }) | null): BuildSummary => buildStatus({
      revision: 1, document, identities: new Map(ALL.map((key) => [key, `${key}-identity`])),
      handedOver: ALL.map((key) => ({ key, title: key, covers: [], entryId: key, revision: 1, approvalId: 'v1', identity: `${key}-identity`, unmanaged: null, unreadable: null })),
      entries: new Map(ALL.map((key) => [key, { id: key, state: 'admitted', holdReason: null, failureReason: null, deferReason: null, prerequisites: [], jobId: key } satisfies PipelineEntryStatus])),
      jobs: new Map(ALL.flatMap((key, index) => { const job = jobOf(key, index); return job === null ? [] : [[key, job] as const]; })),
      holds: new Map(), review: new Map(),
    })!.summary;
    const merged = (key: string, index: number): Pick<JobSummary, 'id' | 'status' | 'prUrl'> & { readonly updatedAt?: string } => ({ id: key, status: 'merged', prUrl: `https://github.com/example/pantry/pull/${index}`, updatedAt: times[index]! });
    expect(read(merged)).toMatchObject({ total: 5, merged: 5, doneAt: '2026-12-19T16:30:00.000Z' });
    // One still with Perkins: not done, no time.
    expect(read((key, index) => (index === 1 ? { ...merged(key, index), status: 'in-review' } : merged(key, index))).doneAt).toBeUndefined();
    // A merged job whose time is not given, or not a time: none is made up.
    expect(read((key, index) => (index === 3 ? { id: key, status: 'merged', prUrl: null } : merged(key, index))).doneAt).toBeUndefined();
    expect(read((key, index) => (index === 3 ? { ...merged(key, index), updatedAt: 'soon' } : merged(key, index))).doneAt).toBeUndefined();
    expect(Object.keys(read((key, index) => (index === 0 ? { ...merged(key, index), status: 'working' } : merged(key, index))))).not.toContain('doneAt');
  });
});

describe('when the plan, the pull request or the repository moves on', () => {
  it('keeps a ready heist a newer version changes ready for you, counted and offered as on FOR YOU, with its job row and Gru naming the plan; a merged one says merged', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    await h.settle(5);
    const shared = h.jobOf('shared-list');
    const pr = readyForMerge(h, shared, { 'src/shared.ts': 'export const shared = 1;\n' });
    const live = h.jobOf('live-updates');
    h.ledger.setJobStatus(live, 'working');
    h.openPr(live);
    h.ledger.setJobStatus(live, 'merged');
    const heists = (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists
      .map((item) => (item['key'] === 'shared-list' || item['key'] === 'live-updates' ? { ...item, verify: 'Both phones show the same items.' } : item));
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    const status = await h.read(planId);
    expect(heist(status, 'shared-list')).toMatchObject({
      state: 'ready-to-merge', words: 'Ready for you to merge', jobId: shared, prUrl: pr.url, revision: 1, changed: 'Being built as version 1 read it; version 2 changes it: ticking it queues the change',
    });
    expect(heist(status, 'live-updates')).toMatchObject({ state: 'merged', changed: 'Merged as version 1 read it; version 2 changes it: ticking it queues the change' });
    expect(status.summary).toMatchObject({ total: 5, merged: 1, ready: 1 });
    expect(status.lines[0]).toBe('1 of 5 heists merged; 1 ready for you to merge.');
    expect(status.lines).toContain(`Shared list is ready for you to merge: ${pr.url}.`);
    expect(status.lines).toContain('Shared list: being built as version 1 read it; version 2 changes it: ticking it queues the change.');
    const snapshot = new BoardEngine({ ledger: h.ledger, bus: h.bus, planBuilds: (plans) => h.status.board(plans) }).snapshot();
    expect(snapshot.ownerPrs?.map((row) => row.jobId)).toEqual([shared]);
    expect(snapshot.plans?.find((plan) => plan.id === planId)?.build).toMatchObject({ merged: 1, ready: 1 });
    const rows = new Map(snapshot.repos.flatMap((repo) => repo.jobs).map((job) => [job.id, job.plan]));
    expect(rows.get(shared)).toEqual({ id: planId, name: 'Pantry Pal' });
    expect(h.status.board(h.ledger.listPlansInPlanning()).jobs.get(shared)).toMatchObject({ planName: 'Pantry Pal', title: 'Shared list' });
  });

  it('holds a heist whose pull request was closed without merging, says the two ways out, and both work', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    const pr = readyForMerge(h, shared, { 'src/shared.ts': 'export const shared = 1;\n' });
    const observe = (open: boolean): void => {
      h.ledger.appendCustomEvent({
        kind: 'github.branch-state', jobId: shared,
        payload: {
          repo: `${GITHUB.owner}/${GITHUB.repo}`, branch: pr.lane.branch, sha: pr.pull.headSha, merged: false, pr_open: open, mergeable_state: 'clean',
          pr_number: pr.pull.number, pr_url: pr.url, merge_commit_sha: null, ci: { sha: pr.pull.headSha, status: 'green', signature: '', failures: [], checks: ['ci'] },
        },
      });
    };
    observe(false);
    const closed = await h.read(planId);
    const reason = 'its pull request was closed without merging. Open it again on GitHub and the work goes on, or ask Gru to bin the job; then you can approve this heist again';
    expect(heist(closed, 'shared-list')).toMatchObject({ state: 'held', words: `Held by you: ${reason}`, reason, heldBy: 'owner', prUrl: pr.url });
    expect(closed.lines).toContain(`Shared list is held by you: ${reason}.`);
    expect(new BoardEngine({ ledger: h.ledger, bus: h.bus }).snapshot().ownerPrs ?? []).toEqual([]);
    // Opened again: Perkins's pass on the same head stands.
    observe(true);
    expect(heist(await h.read(planId), 'shared-list').state).toBe('ready-to-merge');
    // Closed again and binned: the Plan page offers the heist again.
    observe(false);
    h.ledger.setJobStatus(shared, 'binned');
    expect(heist(await h.read(planId), 'shared-list').state).toBe('failed');
    const view = (await h.call('GET', `/api/plans/${planId}/build`)).body['build'] as { heists: { key: string; handover: string }[] };
    expect(view.heists.find((item) => item.key === 'shared-list')?.handover).toBe('failed');
  });

  it('in a repository GC no longer manages, keeps what is finished or ready and holds only what still needs GC', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    // Intake hands heists over by name: Shared list is the one left queued.
    await h.settle(4);
    const scanning = h.jobOf('barcode-scanning');
    readyForMerge(h, scanning, { 'src/scan.ts': 'export const scan = 1;\n' });
    const live = h.jobOf('live-updates');
    h.ledger.setJobStatus(live, 'working');
    h.openPr(live);
    h.ledger.setJobStatus(live, 'merged');
    const quick = h.jobOf('quick-add');
    h.ledger.setJobStatus(quick, 'working');
    const ticks = h.jobOf('offline-ticks');
    h.ledger.setJobStatus(ticks, 'working');
    h.openPr(ticks);
    // As the service finds it: the records stay where intake put them.
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: () => null, recordsPath: h.repoPathOf });
    const plan = h.ledger.getPlanView(planId).plan;
    const gone = 'Held: GC no longer manages pantry: put it back in managed_repos in GC\'s settings and restart GC (ask Gru how), so GC can go on with it';
    const status = reader.status(plan)!;
    expect(states(status)).toEqual({
      'shared-list': `held: ${gone}`,
      'barcode-scanning': 'ready-to-merge: Ready for you to merge',
      'quick-add': `held: ${gone}`,
      'live-updates': 'merged: Merged',
      'offline-ticks': `held: ${gone}`,
    });
    expect(heist(status, 'quick-add')).toMatchObject({ heldBy: 'gc', jobId: quick });
    expect(status.summary).toMatchObject({ total: 5, merged: 1, ready: 1, held: 3, approvable: false });
    // FOR YOU offers the same pull request; the job rows keep their plan.
    const snapshot = new BoardEngine({ ledger: h.ledger, bus: h.bus, planBuilds: (plans) => reader.board(plans) }).snapshot();
    expect(snapshot.ownerPrs?.map((row) => row.jobId)).toEqual([scanning]);
    const rows = new Map(snapshot.repos.flatMap((repo) => repo.jobs).map((job) => [job.id, job.plan]));
    expect([rows.get(scanning), rows.get(quick)]).toEqual([{ id: planId, name: 'Pantry Pal' }, { id: planId, name: 'Pantry Pal' }]);
    // Where GC can't find its records either, it says it can't tell.
    const lost = createBuildStatusReader({ ledger: h.ledger, repoPath: () => null }).status(plan)!;
    expect(new Set(lost.heists.map((item) => item.words))).toEqual(new Set(['Held: GC no longer manages pantry, so it can\'t tell how this heist stands: put it back in managed_repos in GC\'s settings and restart GC (ask Gru how)']));
  });

  it('keeps a ready heist a newer version changes as its work stands, with the change beside it; ticking it hands over a follow-up that waits beside it; the board and Gru keep its plan', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    await h.settle(5);
    const shared = h.jobOf('shared-list');
    const pr = readyForMerge(h, shared, { 'src/shared.ts': 'export const shared = 1;\n' });
    const heists = (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists
      .map((item) => (item['key'] === 'shared-list' ? { ...item, verify: 'Both phones show the same items.' } : item));
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    // Work a minion has started can be ticked for its change: the follow-up
    // waits for it, and the base's work stands unchanged.
    expect(await h.approve(planId, ['shared-list'])).toBe(200);
    const entries = h.ledger.listPipelineEntries().filter((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === 'shared-list');
    expect(entries).toHaveLength(2);
    expect(entries.find((entry) => entry.id === shared)).toBeDefined();
    const follow = entries.find((entry) => entry.id !== shared)!;
    expect(follow.state).toBe('waiting');
    expect(h.pipeline.entry(shared)?.jobId).toBe(shared);
    const status = await h.read(planId);
    expect(heist(status, 'shared-list')).toMatchObject({
      state: 'ready-to-merge', jobId: shared, prUrl: pr.url, revision: 1,
      changed: 'Being built as version 1 read it; version 2\'s change follows once this is merged',
    });
    expect(status.summary).toMatchObject({ merged: 0, ready: 1 });
    expect(status.lines).toContain('Shared list: being built as version 1 read it; version 2\'s change follows once this is merged.');
    const board = (): ReturnType<BoardEngine['snapshot']> => new BoardEngine({ ledger: h.ledger, bus: h.bus, planBuilds: (plans) => h.status.board(plans) }).snapshot();
    expect(board().plans?.find((plan) => plan.id === planId)?.build?.ready).toBe(1);
    expect(board().ownerPrs?.map((row) => row.jobId)).toEqual([shared]);
    // FOR YOU's card names the plan, as the job row does.
    expect(board().ownerPrs?.map((row) => row.plan)).toEqual([{ id: planId, name: 'Pantry Pal' }]);
    expect(h.status.board(h.ledger.listPlansInPlanning()).jobs.get(shared)).toMatchObject({ planId, planName: 'Pantry Pal', key: 'shared-list' });
    // Merged, the base is settled and the change is shown, queued; it does
    // not count as merged while its change is under way or waiting.
    h.ledger.setJobStatus(shared, 'merged');
    const merged = await h.read(planId);
    expect(heist(merged, 'shared-list')).toMatchObject({
      state: 'queued', revision: 2,
      changed: 'Merged as version 1 read it; version 2\'s change is queued',
    });
    expect(merged.summary).toMatchObject({ merged: 0, ready: 0 });
    expect(merged.lines).toContain('Shared list: merged as version 1 read it; version 2\'s change is queued.');
  });

  it('says beside a heist how its other approval stands, whatever the pair, with the pull request\'s link when one is ready', () => {
    type Put = 'queued' | 'working' | 'perkins' | 'ready' | 'merged' | 'binned' | 'blocked';
    // The pairs of the last review: the work as version 1 read it, then
    // version 2's change; what the heist shows, and the line beside it.
    // The route no longer ticks work that has started, so the status is
    // given the two hand-overs the rule reads directly.
    const pairs: readonly (readonly [Put, Put, string, string])[] = [
      ['ready', 'queued', 'ready-to-merge', 'Being built as version 1 read it; version 2\'s change follows once this is merged'],
      ['ready', 'ready', 'ready-to-merge', 'Being built as version 1 read it; version 2\'s change is also ready for you to merge: <change>'],
      ['merged', 'working', 'working', 'Merged as version 1 read it; version 2\'s change is being built'],
      ['merged', 'binned', 'failed', 'Merged as version 1 read it; version 2\'s change failed: its job was binned'],
      ['binned', 'working', 'working', 'Version 1\'s work failed: its job was binned; version 2\'s change is being built'],
      ['blocked', 'ready', 'held', 'Being built as version 1 read it; version 2\'s change is also ready for you to merge: <change>'],
      ['working', 'merged', 'working', 'Being built as version 1 read it; version 2\'s change is already merged'],
      ['perkins', 'perkins', 'with-perkins', 'Being built as version 1 read it; version 2\'s change is also being built'],
      ['merged', 'ready', 'ready-to-merge', 'Merged as version 1 read it; version 2\'s change is ready for you to merge: <change>'],
    ];
    const raw = independentDocument() as { readonly flow?: { readonly steps?: readonly Record<string, unknown>[] } };
    const document = {
      ...raw,
      flow: { ...raw.flow, steps: (raw.flow?.steps ?? []).map((step) => ({ ...step, requirements: Array.isArray(step['requirements']) ? step['requirements'] : [] })) },
    } as unknown as BlueprintDocument;
    const seen: string[] = [];
    for (const [first, second, state, words] of pairs) {
      const entries = new Map<string, PipelineEntryStatus>();
      const jobs = new Map<string, Pick<JobSummary, 'id' | 'status' | 'prUrl'>>();
      const review = new Map<string, JobReview>();
      const put = (id: string, to: Put): string => {
        const url = `https://github.com/example/pantry/pull/${id}`;
        const base = { id, holdReason: null, failureReason: null, deferReason: null, prerequisites: [], jobId: id as string | null };
        if (to === 'queued') {
          entries.set(id, { ...base, state: 'ready', jobId: null });
          return url;
        }
        entries.set(id, { ...base, state: 'admitted' });
        switch (to) {
          case 'working': jobs.set(id, { id, status: 'working', prUrl: url }); break;
          case 'perkins': jobs.set(id, { id, status: 'in-review', prUrl: url }); break;
          case 'ready': jobs.set(id, { id, status: 'in-review', prUrl: url }); review.set(id, { kind: 'ready' }); break;
          case 'merged': jobs.set(id, { id, status: 'merged', prUrl: url }); break;
          case 'binned': jobs.set(id, { id, status: 'binned', prUrl: url }); break;
          case 'blocked': jobs.set(id, { id, status: 'blocked', prUrl: url }); break;
        }
        return url;
      };
      put('one', first);
      const secondUrl = put('two', second);
      const status = buildStatus({
        revision: 2, document, identities: new Map([['shared-list', 'two-identity']]),
        handedOver: [
          { key: 'shared-list', title: 'Shared list', covers: ['R1'], entryId: 'one', revision: 1, approvalId: 'v1', identity: 'one-identity', unmanaged: null, unreadable: null },
          { key: 'shared-list', title: 'Shared list', covers: ['R1'], entryId: 'two', revision: 2, approvalId: 'v2', identity: 'two-identity', unmanaged: null, unreadable: null },
        ],
        entries, jobs, holds: new Map(), review,
      })!;
      const line = words.replace('<change>', secondUrl);
      seen.push(`${first}+${second}: ${heist(status, 'shared-list').state} | ${heist(status, 'shared-list').changed}`);
      expect(heist(status, 'shared-list'), `${first}+${second}`).toMatchObject({ state, changed: line });
      // Gru's lines say it too, and the band counts every pull request ready.
      expect(status.lines.some((each) => each.includes(line.slice(1))), `${first}+${second}`).toBe(true);
      expect(status.summary.ready, `${first}+${second}`).toBe([first, second].filter((put) => put === 'ready').length);
    }
    expect(seen).toHaveLength(pairs.length);
  });

  it('says approving sends a change to the held minion only while the heist\'s own started work is live and its newest hand-over has not failed (#817)', () => {
    const raw = independentDocument() as { readonly flow?: { readonly steps?: readonly Record<string, unknown>[] } };
    const document = {
      ...raw,
      flow: { ...raw.flow, steps: (raw.flow?.steps ?? []).map((step) => ({ ...step, requirements: Array.isArray(step['requirements']) ? step['requirements'] : [] })) },
    } as unknown as BlueprintDocument;
    type Put = { readonly job?: JobSummary['status']; readonly entry?: PipelineEntryStatus['state']; readonly takeOut?: true; readonly on?: string };
    const changedOf = (...puts: readonly Put[]): string => heist(buildStatus({
      revision: 9, document, identities: new Map([['shared-list', 'now']]), amend: new Set(['shared-list']),
      handedOver: puts.map((put, index) => ({
        key: 'shared-list', title: 'Shared list', covers: ['R1'], entryId: `e${index}`, revision: index + 1, approvalId: `v${index + 1}`, identity: `old-${index}`,
        ...(put.on === undefined ? {} : { prerequisites: [put.on] }), ...(put.takeOut === true ? { takeOut: true } : {}), unmanaged: null, unreadable: null,
      })),
      entries: new Map(puts.map((put, index): [string, PipelineEntryStatus] => [`e${index}`, {
        id: `e${index}`, state: put.entry ?? 'admitted', holdReason: null, failureReason: null, deferReason: null,
        prerequisites: put.on === undefined ? [] : [{ id: put.on, milestone: 'merged' }], jobId: put.job === undefined ? null : `j${index}`,
      }])),
      jobs: new Map(puts.flatMap((put, index) => (put.job === undefined ? [] : [[`j${index}`, { id: `j${index}`, status: put.job, prUrl: null }] as const]))),
      holds: new Map(), review: new Map(),
    })!, 'shared-list').changed!;
    const now = 'version 9 changes it: approving sends the change to its held minion now';
    const queued = 'version 9 changes it: ticking it queues the change';
    expect(changedOf({ job: 'blocked' })).toContain(now);
    expect(changedOf({ job: 'blocked' }, { entry: 'waiting', on: 'e0' })).toContain(now);
    // The newest follow-up or take-out failed: a retry, queued.
    expect(changedOf({ job: 'blocked' }, { entry: 'cancelled', on: 'e0' })).toContain(queued);
    expect(changedOf({ job: 'blocked' }, { job: 'binned', on: 'e0' })).toContain(queued);
    expect(changedOf({ job: 'blocked' }, { entry: 'failed', on: 'e0', takeOut: true })).toContain(queued);
    // Merged: no minion holds it any more.
    expect(changedOf({ job: 'merged' })).toContain(queued);
    // The minion that raised it is gone: a new hand-over waits, with nothing started.
    expect(changedOf({ entry: 'ready' })).toContain(queued);
  });

  it('reads a follow-up whose base died as failed, and a take-out as the dropped heist\'s own change', () => {
    const raw = independentDocument() as { readonly flow?: { readonly steps?: readonly Record<string, unknown>[] } };
    const document = {
      ...raw,
      flow: { ...raw.flow, steps: (raw.flow?.steps ?? []).map((step) => ({ ...step, requirements: Array.isArray(step['requirements']) ? step['requirements'] : [] })) },
    } as unknown as BlueprintDocument;
    // Rule 3: a follow-up whose base died reads failed.
    const entries = new Map<string, PipelineEntryStatus>([
      ['base', { id: 'base', state: 'failed', holdReason: null, failureReason: null, deferReason: null, prerequisites: [], jobId: null }],
      ['follow', { id: 'follow', state: 'waiting', holdReason: null, failureReason: null, deferReason: null, prerequisites: [{ id: 'base', milestone: 'merged' }], jobId: null }],
    ]);
    const died = buildStatus({
      revision: 2, document, identities: new Map([['shared-list', 'now']]),
      handedOver: [
        { key: 'shared-list', title: 'Shared list', covers: ['R1'], entryId: 'base', revision: 1, approvalId: 'v1', identity: 'old', unmanaged: null, unreadable: null },
        { key: 'shared-list', title: 'Shared list', covers: ['R1'], entryId: 'follow', revision: 2, approvalId: 'v2', identity: 'now', prerequisites: ['base'], unmanaged: null, unreadable: null },
      ],
      entries, jobs: new Map(), holds: new Map(), review: new Map(),
    })!;
    expect(heist(died, 'shared-list')).toMatchObject({ state: 'failed', revision: 2 });
    expect(heist(died, 'shared-list').changed).toContain('version 2\'s change failed too: the work it changes failed');
    expect(died.summary).toMatchObject({ failed: 1 });
    // Back while its take-out runs: a later change queues its new build,
    // though its earlier work once raised a conflict card (#814).
    const back = buildStatus({
      revision: 4, document, identities: new Map([['offline-ticks', 'now']]), amend: new Set(['offline-ticks']),
      handedOver: [
        { key: 'offline-ticks', title: 'Offline ticks', covers: ['R4'], entryId: 'out', revision: 2, approvalId: 'v2', identity: 'take-out', takeOut: true, unmanaged: null, unreadable: null },
        { key: 'offline-ticks', title: 'Offline ticks', covers: ['R4'], entryId: 'again', revision: 3, approvalId: 'v3', identity: 'old', prerequisites: ['out'], unmanaged: null, unreadable: null },
      ],
      entries: new Map<string, PipelineEntryStatus>([
        ['out', { id: 'out', state: 'admitted', holdReason: null, failureReason: null, deferReason: null, prerequisites: [], jobId: 'out-job' }],
        ['again', { id: 'again', state: 'waiting', holdReason: null, failureReason: null, deferReason: null, prerequisites: [{ id: 'out', milestone: 'merged' }], jobId: null }],
      ]),
      jobs: new Map([['out-job', { id: 'out-job', status: 'working', prUrl: null }]]), holds: new Map(), review: new Map(),
    })!;
    expect(heist(back, 'offline-ticks').changed).toBe('Being taken out as version 2 asked; version 3\'s new build follows once this is merged; version 4 changes it: ticking it queues the change');
    // A take-out under way: the dropped heist shows the take-out state, and
    // it counts as merged only once the take-out is merged too.
    const droppedDoc = { ...document, build: { heists: (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists.filter((item) => item['key'] !== 'offline-ticks') } } as unknown as BlueprintDocument;
    const outEntries = new Map<string, PipelineEntryStatus>([
      ['base', { id: 'base', state: 'admitted', holdReason: null, failureReason: null, deferReason: null, prerequisites: [], jobId: 'base-job' }],
      ['out', { id: 'out', state: 'ready', holdReason: null, failureReason: null, deferReason: null, prerequisites: [{ id: 'base', milestone: 'merged' }], jobId: null }],
    ]);
    const outJobs = new Map<string, Pick<JobSummary, 'id' | 'status' | 'prUrl'>>([['base-job', { id: 'base-job', status: 'merged', prUrl: null }]]);
    const takingOut = buildStatus({
      revision: 2, document: droppedDoc, identities: new Map(),
      handedOver: [
        { key: 'offline-ticks', title: 'Offline ticks', covers: ['R4'], entryId: 'base', revision: 1, approvalId: 'v1', identity: 'old', unmanaged: null, unreadable: null },
        { key: 'offline-ticks', title: 'Offline ticks', covers: ['R4'], entryId: 'out', revision: 2, approvalId: 'v2', identity: 'take-out', prerequisites: ['base'], takeOut: true, unmanaged: null, unreadable: null },
      ],
      entries: outEntries, jobs: outJobs, holds: new Map(), review: new Map(),
    })!;
    expect(heist(takingOut, 'offline-ticks')).toMatchObject({ state: 'queued', words: 'Queued to take it out for the next free minion', revision: 2 });
    expect(heist(takingOut, 'offline-ticks').changed).toBe('Merged as version 1 read it; version 2\'s take-out is queued');
    expect(takingOut.summary).toMatchObject({ total: 4, merged: 0 });
    const outMerged = buildStatus({
      revision: 2, document: droppedDoc, identities: new Map(),
      handedOver: [
        { key: 'offline-ticks', title: 'Offline ticks', covers: ['R4'], entryId: 'base', revision: 1, approvalId: 'v1', identity: 'old', unmanaged: null, unreadable: null },
        { key: 'offline-ticks', title: 'Offline ticks', covers: ['R4'], entryId: 'out', revision: 2, approvalId: 'v2', identity: 'take-out', prerequisites: ['base'], takeOut: true, unmanaged: null, unreadable: null },
      ],
      entries: new Map([...outEntries, ['out', { id: 'out', state: 'admitted', holdReason: null, failureReason: null, deferReason: null, prerequisites: [{ id: 'base', milestone: 'merged' }], jobId: 'out-job' }]]),
      jobs: new Map([...outJobs, ['out-job', { id: 'out-job', status: 'merged', prUrl: null }]]), holds: new Map(), review: new Map(),
    })!;
    // Once taken out and merged, the dropped heist leaves the status.
    expect(outMerged.heists.some((item) => item.key === 'offline-ticks')).toBe(false);
  });

  it('reads a take-out whose base died as failed, and keeps a failed take-out after a merged base', () => {
    const rawDoc = pantryPalAgreedDocument() as { readonly flow?: { readonly steps?: readonly Record<string, unknown>[] } };
    const droppedDoc = {
      ...rawDoc,
      flow: { ...rawDoc.flow, steps: (rawDoc.flow?.steps ?? []).map((step) => ({ ...step, requirements: Array.isArray(step['requirements']) ? step['requirements'] : [] })) },
      build: { heists: (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists.filter((item) => item['key'] !== 'offline-ticks') },
    } as unknown as BlueprintDocument;
    const base = { key: 'offline-ticks', title: 'Offline ticks', covers: ['R4'], entryId: 'base', revision: 1, approvalId: 'v1', identity: 'old', unmanaged: null, unreadable: null };
    const takeOut = { key: 'offline-ticks', title: 'Offline ticks', covers: ['R4'], entryId: 'out', revision: 2, approvalId: 'v2', identity: 'take-out', prerequisites: ['base'], takeOut: true, unmanaged: null, unreadable: null };
    // Rule 3: a take-out whose base died reads failed.
    const dead = buildStatus({
      revision: 2, document: droppedDoc, identities: new Map(),
      handedOver: [base, takeOut],
      entries: new Map<string, PipelineEntryStatus>([
        ['base', { id: 'base', state: 'failed', holdReason: null, failureReason: null, deferReason: null, prerequisites: [], jobId: null }],
        ['out', { id: 'out', state: 'waiting', holdReason: null, failureReason: null, deferReason: null, prerequisites: [{ id: 'base', milestone: 'merged' }], jobId: null }],
      ]),
      jobs: new Map(), holds: new Map(), review: new Map(),
    })!;
    expect(heist(dead, 'offline-ticks')).toMatchObject({ state: 'failed', words: 'Failed: the work it changes failed', changed: expect.stringContaining('version 2\'s take-out failed too: the work it changes failed') });
    // A failed take-out after its merged base stays, with its own words.
    const failed = buildStatus({
      revision: 2, document: droppedDoc, identities: new Map(),
      handedOver: [base, takeOut],
      entries: new Map<string, PipelineEntryStatus>([
        ['base', { id: 'base', state: 'admitted', holdReason: null, failureReason: null, deferReason: null, prerequisites: [], jobId: 'base-job' }],
        ['out', { id: 'out', state: 'admitted', holdReason: null, failureReason: null, deferReason: null, prerequisites: [{ id: 'base', milestone: 'merged' }], jobId: 'out-job' }],
      ]),
      jobs: new Map<string, Pick<JobSummary, 'id' | 'status' | 'prUrl'>>([
        ['base-job', { id: 'base-job', status: 'merged', prUrl: null }],
        ['out-job', { id: 'out-job', status: 'binned', prUrl: null }],
      ]),
      holds: new Map(), review: new Map(),
    })!;
    expect(heist(failed, 'offline-ticks')).toMatchObject({
      state: 'failed', words: 'Failed: its job was binned',
      changed: 'Merged as version 1 read it; version 2\'s take-out failed: its job was binned',
    });
    expect(failed.lines.some((line) => line.includes('Offline ticks') && line.includes('failed'))).toBe(true);
  });

  it('keeps a take-out status readable after its approval, waits on its base, and leaves the view and status once merged', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    expect(await h.approve(planId, ALL)).toBe(200);
    await h.settle(5);
    // Version 2 drops Offline ticks for Offline; the owner takes the old work out.
    const heists = (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists
      .map((item) => (item['key'] === 'offline-ticks' ? { ...item, key: 'offline', title: 'Offline' } : item));
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    const takeOutId = 'plan.take-out.offline-ticks';
    expect(await h.approve(planId, [takeOutId])).toBe(200);
    let status = await h.read(planId);
    expect(status.summary.unreadable).toBe(false);
    expect(heist(status, 'offline-ticks')).toMatchObject({
      state: 'working', words: 'A minion is building it',
      changed: "Being built as version 1 read it; version 2's take-out follows once this is merged",
    });
    expect(status.lines.some((line) => line.includes('Offline ticks'))).toBe(true);
    // Its base merges: the take-out is queued with its version pair.
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(h.jobOf('offline-ticks'));
    status = await h.read(planId);
    expect(heist(status, 'offline-ticks')).toMatchObject({
      state: 'queued', words: 'Queued to take it out for the next free minion',
      changed: "Merged as version 1 read it; version 2's take-out is queued",
    });
    // The take-out merges: it leaves the status, and the view drops the settled heist too.
    const out = h.ledger.listPipelineEntries().find((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === takeOutId)!;
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitting' WHERE id = ?").run(out.id);
    h.ledger.addJob({ id: out.id, repo: REPO, title: 'Take out Offline ticks', briefing: out.briefing });
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(out.id);
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(out.id);
    status = await h.read(planId);
    expect(status.summary.unreadable).toBe(false);
    expect(status.heists.some((item) => item.key === 'offline-ticks')).toBe(false);
    const reply = await h.call('GET', `/api/plans/${planId}/build`);
    expect(reply.status).toBe(200);
    const view = reply.body['build'] as { dropped: { key: string }[] };
    expect(view.dropped.some((item) => item.key === 'offline-ticks')).toBe(false);
  });

  it('counts every pull request of the plan ready for the owner, a dropped heist\'s too, and tells the owner to merge it or close it', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    await h.settle(5);
    const shared = h.jobOf('shared-list');
    const pr = readyForMerge(h, shared, { 'src/shared.ts': 'export const shared = 1;\n' });
    const heists = (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists
      .filter((item) => item['key'] !== 'shared-list')
      .map((item) => (item['key'] === 'barcode-scanning' ? { ...item, covers: ['R1', 'R3'] } : item));
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    const status = await h.read(planId);
    expect(heist(status, 'shared-list')).toMatchObject({ state: 'ready-to-merge', prUrl: pr.url });
    expect(status.summary).toMatchObject({ total: 4, merged: 0, ready: 1 });
    expect(status.lines[0]).toBe('0 of 4 heists merged; 1 ready for you to merge.');
    expect(status.lines).toContain(`Shared list is no longer in the plan, but its pull request is ready for you to merge: merge it to keep the work, or close it to let it go: ${pr.url}.`);
    // The band, the headline and FOR YOU say the same number.
    const snapshot = new BoardEngine({ ledger: h.ledger, bus: h.bus, planBuilds: (plans) => h.status.board(plans) }).snapshot();
    expect(snapshot.plans?.find((plan) => plan.id === planId)?.build?.ready).toBe(1);
    expect(snapshot.ownerPrs?.map((row) => row.jobId)).toEqual([shared]);
  });

  it('says a held heist a minion had started is being built as its version read it', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    // Intake hands heists over by name: Shared list is the one left queued.
    await h.settle(4);
    h.ledger.setJobStatus(h.jobOf('barcode-scanning'), 'blocked');
    const heists = (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists
      .map((item) => (item['key'] === 'shared-list' || item['key'] === 'barcode-scanning' ? { ...item, verify: 'Both phones show the same items.' } : item));
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    const status = await h.read(planId);
    expect(heist(status, 'barcode-scanning')).toMatchObject({ state: 'held', changed: 'Being built as version 1 read it; version 2 changes it: ticking it queues the change' });
    expect(heist(status, 'shared-list')).toMatchObject({ state: 'queued', changed: 'Approved as version 1 read it; version 2 changes it: ticking it queues the change' });
  });

  it('looks each repository up once, and again only when its place changes: a warm read runs no git', async () => {
    const h = await fixture();
    for (let index = 0; index < 3; index += 1) {
      expect(await h.approve(h.agreedPlan(pantryPalAgreedDocument(), `Pantry Pal ${index}`), ['shared-list'])).toBe(200);
    }
    let lookups = 0;
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: placeCachedRepoPath(dirname(h.repoPath), (name) => { lookups += 1; return h.repoPathOf(name); }) });
    const plans = h.ledger.listPlansInPlanning();
    const shared = (): readonly string[] => plans.map((plan) => heist(reader.status(plan)!, 'shared-list').state);
    expect(shared()).toEqual(['queued', 'queued', 'queued']);
    expect(lookups).toBe(1);
    for (let read = 0; read < 3; read += 1) reader.summaries(plans);
    expect(lookups).toBe(1);
    // The repository moves away: looked up again, once.
    renameSync(h.repoPath, `${h.repoPath}-moved`);
    expect(shared()).toEqual(['held', 'held', 'held']);
    reader.summaries(plans);
    expect(lookups).toBe(2);
    // Back in its place: looked up again, and the build reads as before.
    renameSync(`${h.repoPath}-moved`, h.repoPath);
    expect(shared()).toEqual(['queued', 'queued', 'queued']);
    expect(lookups).toBe(3);
    // The service resolves its repositories the same way.
    const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
    expect(main).toContain('\n    repoPath: placeCachedRepoPath(config.workspaceRoot, (name) => managedRepoPathByName(config.workspaceRoot, live.names(), name)),\n');
    expect(main).toContain('\n    recordsPath: placeCachedRepoPath(config.workspaceRoot, (name) => managedRepoPathByName(config.workspaceRoot, [name], name)),\n');
  });

  it('after a refresh that failed, waits longer each time and logs a few only; a good read starts afresh', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    const logs: string[] = [];
    const reader = createBuildStatusReader({ ledger: h.ledger, bus: h.bus, repoPath: h.repoPathOf, log: (_level, msg) => { logs.push(msg); } });
    cleanups.unshift(() => reader.dispose());
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate'], now: Date.now() });
    try {
      const stop = reader.watch(h.ledger.getPlanView(planId).plan, () => {});
      expect(vi.getTimerCount()).toBe(0);
      const broken = vi.spyOn(h.ledger, 'listPlans').mockImplementation(() => { throw new Error('database is locked'); });
      // An event about one of its heists: the refresh fails, and is tried
      // again after 1, 2, 4, 8 seconds.
      h.pipeline.hold(h.jobOf('shared-list'), 'not yet', { by: 'owner' });
      vi.advanceTimersByTime(0);
      const waits: number[] = [];
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const before = Date.now();
        vi.advanceTimersToNextTimer();
        waits.push(Date.now() - before);
      }
      expect(waits).toEqual([1_000, 2_000, 4_000, 8_000]);
      expect(logs).toHaveLength(REFRESH_FAILURES_LOGGED);
      expect(logs.at(-1)).toContain('GC keeps trying');
      // A good read: no timer is left, and a new failure is logged again.
      broken.mockRestore();
      vi.advanceTimersToNextTimer();
      expect(vi.getTimerCount()).toBe(0);
      vi.spyOn(h.ledger, 'listPlans').mockImplementation(() => { throw new Error('database is locked'); });
      h.pipeline.hold(h.jobOf('quick-add'), 'not yet', { by: 'owner' });
      vi.advanceTimersByTime(0);
      expect(logs).toHaveLength(REFRESH_FAILURES_LOGGED + 1);
      const before = Date.now();
      vi.advanceTimersToNextTimer();
      expect(Date.now() - before).toBe(1_000);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves out of the counts and the lines a heist the newest version dropped once its work is over, merged or failed', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    await h.approve(planId, ALL);
    h.refuse.add(h.jobOf('offline-ticks'));
    await h.settle(5);
    const live = h.jobOf('live-updates');
    h.ledger.setJobStatus(live, 'working');
    h.openPr(live);
    h.ledger.setJobStatus(live, 'merged');
    expect(heist(await h.read(planId), 'offline-ticks').state).toBe('failed');
    const heists = (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists
      .filter((item) => item['key'] !== 'offline-ticks' && item['key'] !== 'live-updates')
      .map((item) => (item['key'] === 'shared-list' ? { ...item, covers: ['R1', 'R2', 'R4'] } : item));
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    const status = await h.read(planId);
    expect(status.heists.map((item) => item.key)).toEqual(['shared-list', 'barcode-scanning', 'quick-add']);
    expect(status.summary).toMatchObject({ total: 3, merged: 0, failed: 0 });
    expect(status.lines[0]).toBe('0 of 3 heists merged.');
    expect(status.lines.join(' ')).not.toMatch(/Live updates|Offline ticks/u);
  });

  it('tells an open page what only time changes: GC\'s merge request going unanswered, at the moment it does, with no timer left after', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    const pr = readyForMerge(h, shared, { 'test/shared-list.test.ts': 'it.todo("shares the list");\n' });
    // GitHub never answers GC's merge.
    void considerMerge(h, pr, { auto: 'low-risk', autoExplicit: true, repos: {} }, () => new Promise(() => {}));
    await waitFor(() => h.ledger.listJobEvents(shared, { limit: 100 }).some((event) => event.kind === AUTO_MERGE_REQUESTED_EVENT));
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
    try {
      const plan = h.ledger.getPlanView(planId).plan;
      const nudges = vi.fn();
      const stop = h.status.watch(plan, nudges);
      expect(heist(h.status.status(plan)!, 'shared-list').state).toBe('merging');
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(AUTO_MERGE_ROW_HIDE_MS);
      expect(nudges).toHaveBeenCalledTimes(1);
      expect(heist(h.status.status(plan)!, 'shared-list')).toMatchObject({ state: 'ready-to-merge', words: 'Ready for you to merge' });
      expect(new BoardEngine({ ledger: h.ledger, bus: h.bus }).snapshot().ownerPrs?.map((row) => row.jobId)).toEqual([shared]);
      // Nothing it shows now can expire: no timer is left.
      expect(vi.getTimerCount()).toBe(0);
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a GitLab merge request\'s evidence age out: ready, then with Perkins once GC has not read it for too long, and the open page hears it', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    h.ledger.setJobStatus(shared, 'working');
    h.ledger.setJobPr(shared, 'https://gitlab.example.com/acme/pantry/-/merge_requests/7');
    h.ledger.setJobStatus(shared, 'in-review');
    const round = h.ledger.addRound({ jobId: shared, targetRef: SHA });
    h.ledger.setRoundStatus(round.id, 'live');
    h.ledger.setRoundVerdict(round.id, 'approved');
    h.ledger.appendCustomEvent({
      kind: GITLAB_MR_OBSERVED_EVENT, jobId: shared,
      payload: { host: 'gitlab.example.com', project: 'acme/pantry', mr_iid: 7, state: 'opened', head_sha: SHA, head_pipeline: { id: 1, sha: SHA, status: 'success' }, mergeable: 'clean' },
    });
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], now: Date.now() });
    try {
      const plan = h.ledger.getPlanView(planId).plan;
      const nudges = vi.fn();
      const stop = h.status.watch(plan, nudges);
      expect(heist(h.status.status(plan)!, 'shared-list').state).toBe('ready-to-merge');
      // A timer's clock stops while the computer sleeps: it is never set for
      // more than ten minutes, and sets itself again when nothing ran out.
      const before = Date.now();
      vi.advanceTimersToNextTimer();
      expect(Date.now() - before).toBe(LONGEST_TIMER_MS);
      expect(LONGEST_TIMER_MS).toBe(10 * 60_000);
      expect(nudges).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(1);
      vi.advanceTimersByTime(GITLAB_EVIDENCE_MAX_AGE_MS + 1 - LONGEST_TIMER_MS);
      expect(nudges).toHaveBeenCalledTimes(1);
      expect(heist(h.status.status(plan)!, 'shared-list').state).toBe('with-perkins');
      stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('orders Gru\'s lines by what needs the owner first, names what is not approved yet, leaves dropped requirements out, and says all merged only when all are', async () => {
    const h = await fixture();
    const base = independentDocument();
    const document = { ...base, requirements: [...(base['requirements'] as Record<string, unknown>[]), { id: 'R9', text: 'The list prints on paper.', dropped: true }] };
    const planId = h.agreedPlan(document);
    await h.approve(planId, ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates']);
    await h.settle(4);
    const [shared, scanning, quick, live] = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates'].map((key) => h.jobOf(key));
    h.ledger.setJobStatus(shared!, 'blocked');
    h.ledger.setJobStatus(scanning!, 'working');
    h.pass(scanning!, h.openPr(scanning!));
    h.ledger.setJobStatus(live!, 'working');
    h.openPr(live!);
    h.ledger.setJobStatus(quick!, 'working');
    const status = await h.read(planId);
    expect(status.lines).toEqual([
      '0 of 5 heists merged; 1 ready for you to merge; 1 held.',
      'Shared list is held: its work is blocked: ask Gru what it needs.',
      `Barcode scanning is ready for you to merge: ${h.prUrl(scanning!)}.`,
      'Live updates is with Perkins.',
      'A minion is building Quick add.',
      'Not approved yet: Offline ticks.',
    ]);
    expect(status.requirements.map((part) => part.id)).not.toContain('R9');
    // A job GC lost the record of is held by GC, never queued again.
    const forgetful = Object.assign(Object.create(h.ledger) as LedgerApi, {
      jobsByIds: (ids: readonly string[]) => new Map([...h.ledger.jobsByIds(ids)].filter(([id]) => id !== quick)),
    });
    const lost = createBuildStatusReader({ ledger: forgetful, repoPath: h.repoPathOf }).status(h.ledger.getPlanView(planId).plan)!;
    expect(heist(lost, 'quick-add')).toMatchObject({ state: 'held', words: 'Held: GC has lost the record of its minion\'s work; ask Gru to look into it', heldBy: 'gc', jobId: quick });
    // Four merged and one ready is not all merged.
    await h.approve(planId, ['offline-ticks']);
    await h.settle(1);
    for (const job of [shared!, quick!, live!, h.jobOf('offline-ticks')]) {
      if (h.ledger.getJob(job)?.status !== 'in-review') {
        h.ledger.setJobStatus(job, 'working');
        h.openPr(job);
      }
      h.ledger.setJobStatus(job, 'merged');
    }
    expect((await h.read(planId)).lines[0]).toBe('4 of 5 heists merged; 1 ready for you to merge.');
  });

  it('nudges an open page when a new version changes a heist, and when only a heist\'s words change', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    const nudges = vi.fn();
    const stop = h.status.watch(h.ledger.getPlanView(planId).plan, nudges);
    const flushed = (): Promise<void> => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    // Held, then held again for another reason: only the words change.
    h.pipeline.hold(h.jobOf('quick-add'), 'the owner wants to try the scanner first', { by: 'owner' });
    await flushed();
    expect(nudges).toHaveBeenCalledTimes(1);
    h.pipeline.hold(h.jobOf('quick-add'), 'the owner wants to see the design first', { by: 'owner' });
    await flushed();
    expect(nudges).toHaveBeenCalledTimes(2);
    // A new version that changes a heist: the page hears it, read against
    // that version.
    const heists = (PANTRY_BUILD['heists'] as Record<string, unknown>[]).map((item) => (item['key'] === 'shared-list' ? { ...item, verify: 'Both phones show the same items.' } : item));
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    await flushed();
    expect(nudges).toHaveBeenCalledTimes(3);
    stop();
  });

  it('reads each approval from intake once: a plan approved in parts reads only the new approval', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(independentDocument());
    const calls = countCalls(h, ['getIntakeReview']);
    for (const key of ALL) {
      expect(await h.approve(planId, [key])).toBe(200);
      const before = calls()['getIntakeReview']!;
      h.status.status(h.ledger.getPlanView(planId).plan);
      expect(calls()['getIntakeReview']! - before).toBe(1);
    }
    expect(heist(await h.read(planId), 'offline-ticks').state).toBe('queued');
  });

  it('says it can\'t tell how one plan\'s build stands when GC can\'t read it, logs that once with the plan\'s name, and leaves the other plans be', async () => {
    const h = await fixture();
    const good = h.agreedPlan();
    const bad = h.agreedPlan(pantryPalAgreedDocument(), 'Broken plan');
    await h.approve(good, ALL);
    await h.approve(bad, ALL);
    const broken = Object.assign(Object.create(h.ledger) as LedgerApi, {
      getIntakeReview: (repoPath: string, intakeId: string, token?: string) => {
        if (intakeId.startsWith(`${bad}.`)) throw new Error('the review bytes are damaged');
        return h.ledger.getIntakeReview(repoPath, intakeId, token);
      },
    });
    const log = vi.fn();
    const reader = createBuildStatusReader({ ledger: broken, repoPath: h.repoPathOf, log });
    const plans = h.ledger.listPlansInPlanning();
    const summaries = reader.summaries(plans);
    expect(summaries.get(good)).toMatchObject({ total: 5, started: true, unreadable: false });
    expect(summaries.get(bad)).toEqual({ total: 0, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: true, approvable: false, agreeable: false });
    reader.summaries(plans);
    expect(log.mock.calls).toEqual([['error', 'build status: GC can\'t tell how this plan\'s build stands', { plan_id: bad, plan_name: 'Broken plan', error: 'the review bytes are damaged' }]]);
    expect(reader.status(plans.find((plan) => plan.id === bad)!)).toMatchObject({ heists: [], lines: ['GC can\'t tell how this build stands: ask Gru to look into it.'] });
    const snapshot = new BoardEngine({ ledger: h.ledger, bus: h.bus, planBuilds: (list) => reader.board(list) }).snapshot();
    expect(snapshot.plans?.find((plan) => plan.id === bad)?.build).toMatchObject({ unreadable: true });
    expect(snapshot.plans?.find((plan) => plan.id === good)?.build).toMatchObject({ total: 5, unreadable: false });
  });

  it('keeps the plan note whole and the routing uncut on a long wake line, cutting the detail instead', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    h.ledger.setJobStatus(shared, 'working');
    const awareness = new GruAwareness({
      dir: join(h.root, 'chat'), ledger: h.ledger, bus: h.bus, wakeMode: 'never', wakeMinIntervalMs: 0,
      jobPlans: () => h.status.board(h.ledger.listPlansInPlanning()).jobs,
    });
    cleanups.unshift(() => awareness.dispose());
    // As the poll writes it: the branch names the job, the detail runs long.
    const detail = ['ci: failure https://github.com/example/pantry/actions/runs/123456789/job/987654321', 'tier 2 (judgment) — wake-eligible action-required.', 'https://github.com/example/pantry/pull/7'].join('\n');
    h.ledger.recordNotification({ id: 'ci-red', kind: `github.ci-failed:${shared}:${SHA}`, routing: 'action-required', severity: 'error', title: `CI failed on gru/${shared} (example/pantry)`, detail });
    const text = awareness.prepare()?.text ?? '';
    const line = text.split('\n').find((candidate) => candidate.includes('[ci-red]')) ?? '';
    expect(line.length).toBeLessThanOrEqual(240);
    expect(line).toMatch(/ plan="Pantry Pal" heist="Shared list" requirements="R1" — "ci: failure [^"]*…" \(routing: action-required\)$/u);
    expect(planId).not.toBe('');
  });
});

describe('where the build\'s status is read', () => {
  it('gives each plan its build numbers on the plan list, and none to a plan without a build plan', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const bare = h.ledger.createPlan({ name: 'Fresh idea' }, () => false).id;
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    h.ledger.setJobStatus(shared, 'working');
    h.pass(shared, h.openPr(shared));
    const reply = await h.call('GET', '/api/plans');
    const listed = new Map((reply.body['plans'] as { id: string; build: BuildSummary | null }[]).map((plan) => [plan.id, plan.build]));
    expect(listed.get(planId)).toEqual({ total: 5, merged: 0, ready: 1, failed: 0, held: 0, started: true, unreadable: false, approvable: false, agreeable: false });
    expect(listed.get(bare)).toBeNull();
  });

  it('puts the build numbers on the board\'s plans and names the plan on each of its jobs', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    h.ledger.setJobStatus(shared, 'working');
    const loose = h.ledger.addJob({ id: 'not-a-plan-job', repo: REPO, title: 'Something else' }).id;
    const engine = new BoardEngine({ ledger: h.ledger, bus: h.bus, planBuilds: (plans) => h.status.board(plans) });
    const snapshot = engine.snapshot();
    expect(snapshot.plans?.find((plan) => plan.id === planId)?.build).toEqual({ total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: true, unreadable: false, approvable: false, agreeable: false });
    const jobs = new Map(snapshot.repos.flatMap((repo) => repo.jobs).map((job) => [job.id, job.plan]));
    expect(jobs.get(shared)).toEqual({ id: planId, name: 'Pantry Pal' });
    expect(jobs.get(loose)).toBeNull();
    expect(h.status.board(h.ledger.listPlansInPlanning()).jobs.get(shared)).toEqual({ planId, planName: 'Pantry Pal', key: 'shared-list', title: 'Shared list', requirements: ['R1'] });
  });

  it('names the plan, the heist and its requirements in Gru\'s wake about one of its jobs', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    await h.settle(2);
    const shared = h.jobOf('shared-list');
    h.ledger.setJobStatus(shared, 'working');
    const awareness = new GruAwareness({
      dir: join(h.root, 'chat'), ledger: h.ledger, bus: h.bus, wakeMode: 'never', wakeMinIntervalMs: 0,
      jobPlans: () => h.status.board(h.ledger.listPlansInPlanning()).jobs,
    });
    cleanups.unshift(() => awareness.dispose());
    h.ledger.recordNotification({ id: 'ci-red', kind: `github.ci-failed:${shared}`, routing: 'action-required', severity: 'error', title: 'CI is red on Shared list' });
    h.ledger.recordNotification({ id: 'other', kind: 'github.ci-failed:not-a-plan-job', routing: 'action-required', severity: 'error', title: 'CI is red elsewhere' });
    const text = awareness.prepare()?.text ?? '';
    const line = (id: string): string => text.split('\n').find((candidate) => candidate.includes(`[${id}]`)) ?? '';
    expect(line('ci-red')).toContain('plan="Pantry Pal" heist="Shared list" requirements="R1"');
    expect(line('other')).not.toContain('plan=');
    expect(planId).not.toBe('');
  });

  it('nudges an open page when a heist of its plan changes state, and not for anything else', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    const nudges = vi.fn();
    const stop = h.status.watch(h.ledger.getPlanView(planId).plan, nudges);
    const flushed = (): Promise<void> => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    // Another job's event, and an event of this plan's job that changes no state.
    h.ledger.addJob({ id: 'elsewhere', repo: REPO, title: 'Elsewhere' });
    h.ledger.setJobStatus('elsewhere', 'working');
    await flushed();
    expect(nudges).not.toHaveBeenCalled();
    // Barcode scanning takes a minion.
    await h.settle(1);
    await flushed();
    expect(nudges).toHaveBeenCalledTimes(1);
    const scanning = h.jobOf('barcode-scanning');
    h.ledger.setJobStatus(scanning, 'working');
    h.ledger.appendCustomEvent({ kind: 'job.note-test', jobId: scanning, payload: {} });
    await flushed();
    expect(nudges).toHaveBeenCalledTimes(1);
    h.openPr(scanning);
    await flushed();
    expect(nudges).toHaveBeenCalledTimes(2);
    stop();
    h.ledger.setJobStatus(scanning, 'merged');
    await flushed();
    expect(nudges).toHaveBeenCalledTimes(2);

    // Over HTTP: the plan's stream says `plan` when a heist moves.
    const abort = new AbortController();
    const response = await fetch(`${h.base}/api/plans/${planId}/stream`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: abort.signal });
    const reader = response.body!.getReader();
    let text = '';
    const pump = (async () => {
      const decoder = new TextDecoder();
      try { for (;;) { const chunk = await reader.read(); if (chunk.done) return; text += decoder.decode(chunk.value, { stream: true }); } } catch { /* aborted */ }
    })();
    const planEvents = (): number => text.split('\n\n').filter((block) => block.startsWith('event: plan\n')).length;
    await waitFor(() => text.includes('event: '));
    const before = planEvents();
    await h.settle(1);
    await waitFor(() => planEvents() > before);
    abort.abort();
    await pump;
  });
});

describe('the owner\'s approvable answer, from the shared rule', () => {
  it('says on the status, the plan list, the board and the build route whether there is something to approve', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(holdingDocument());
    expect((await h.read(planId)).summary).toMatchObject({ started: false, approvable: true });
    const plan = h.ledger.getPlanView(planId).plan;
    expect(h.status.status(plan)?.summary.approvable).toBe(true);
    const listed = new Map(((await h.call('GET', '/api/plans')).body['plans'] as { id: string; build: BuildSummary | null }[]).map((item) => [item.id, item.build]));
    expect(listed.get(planId)?.approvable).toBe(true);
    const snapshot = new BoardEngine({ ledger: h.ledger, bus: h.bus, planBuilds: (plans) => h.status.board(plans) }).snapshot();
    expect(snapshot.plans?.find((item) => item.id === planId)?.build?.approvable).toBe(true);
    const route = (await h.call('GET', `/api/plans/${planId}/build`)).body['build'] as { status: BuildStatus };
    expect(route.status.summary.approvable).toBe(true);
    // An answer newer than the version, on a step naming no requirement:
    // it holds the whole plan, so there is nothing to approve.
    h.ledger.answerPlanQuestion(planId, 'data-storage', { answer: { kind: 'text', text: 'On a different server elsewhere' }, cardRevision: 1 });
    expect((await h.read(planId)).summary.approvable).toBe(false);

    const bare = await fixture();
    const noRepo = bare.ledger.createPlan({ name: 'No repo' }, () => false).id;
    bare.ledger.askPlanQuestions(noRepo, [
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
    ]);
    bare.ledger.answerPlanQuestion(noRepo, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
    bare.ledger.answerPlanQuestion(noRepo, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
    bare.ledger.recordPlanBlueprint(noRepo, { document: pantryPalAgreedDocument() });
    expect((await bare.read(noRepo)).summary.approvable).toBe(false);

    const done = await fixture();
    const doneId = done.agreedPlan(independentDocument());
    expect(await done.approve(doneId, ALL)).toBe(200);
    expect((await done.read(doneId)).summary.approvable).toBe(false); // every heist handed over as it reads
    done.pipeline.cancel(done.jobOf('shared-list'), 'not needed');
    expect((await done.read(doneId)).summary.approvable).toBe(false); // a stopped heist asks for no approval

    const dropped = await fixture();
    const baseHeists = (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists
      .map((item) => (item['key'] === 'barcode-scanning' ? { ...item, covers: ['R1', 'R3'] } : item));
    const droppedId = dropped.agreedPlan({ ...pantryPalAgreedDocument(), build: { heists: baseHeists } });
    expect(await dropped.approve(droppedId, ALL)).toBe(200);
    const droppedHeists = baseHeists.filter((item) => item['key'] !== 'shared-list');
    dropped.ledger.recordPlanBlueprint(droppedId, { document: { ...pantryPalAgreedDocument(), build: { heists: droppedHeists } } });
    expect((await dropped.read(droppedId)).summary.approvable).toBe(true); // a dropped heist not started can be cancelled
    await dropped.settle(5);
    expect((await dropped.read(droppedId)).summary.approvable).toBe(true); // a started heist the change touches can be ticked for its follow-up

    const changed = await fixture();
    const changedId = changed.agreedPlan(independentDocument());
    expect(await changed.approve(changedId, ALL)).toBe(200);
    const changedHeists = (independentDocument()['build'] as { heists: Record<string, unknown>[] }).heists
      .map((item) => (item['key'] === 'shared-list' ? { ...item, verify: 'Both phones show the same items.' } : item));
    changed.ledger.recordPlanBlueprint(changedId, { document: { ...pantryPalAgreedDocument(), build: { heists: changedHeists } } });
    expect((await changed.read(changedId)).summary.approvable).toBe(true); // a changed heist not started can be ticked
    await changed.settle(5);
    expect((await changed.read(changedId)).summary.approvable).toBe(true); // a changed heist a minion started can be ticked for its follow-up
  });

  it('keeps the shared rule\'s holds and limits per version and answers, not on every read', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(holdingDocument());
    const calls = countCalls(h, ['planBuildCardsOf', 'getPlanBlueprint', 'planBuildSource']);
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repoPathOf, workflow: () => h.intake.workflow() });
    const plan = h.ledger.getPlanView(planId).plan;
    expect(reader.status(plan)?.summary.approvable).toBe(true);
    expect(calls()).toEqual({ planBuildCardsOf: 1, getPlanBlueprint: 2, planBuildSource: 1 });
    expect(reader.status(plan)?.summary.approvable).toBe(true);
    expect(calls()).toEqual({ planBuildCardsOf: 2, getPlanBlueprint: 2, planBuildSource: 1 });
    h.ledger.answerPlanQuestion(planId, 'data-storage', { answer: { kind: 'text', text: 'On a different server elsewhere' }, cardRevision: 1 });
    expect(reader.status(plan)?.summary.approvable).toBe(false);
    expect(calls()).toEqual({ planBuildCardsOf: 3, getPlanBlueprint: 4, planBuildSource: 2 });
  });

  it('nudges an open page when a card changes whether anything can be approved', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(holdingDocument());
    const plan = h.ledger.getPlanView(planId).plan;
    const nudges = vi.fn();
    const stop = h.status.watch(plan, nudges);
    const flushed = (): Promise<void> => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    expect(h.status.status(plan)?.summary.approvable).toBe(true);
    h.ledger.answerPlanQuestion(planId, 'data-storage', { answer: { kind: 'text', text: 'On a different server elsewhere' }, cardRevision: 1 });
    await flushed();
    expect(nudges).toHaveBeenCalledTimes(1);
    expect(h.status.status(plan)?.summary.approvable).toBe(false);
    stop();
  });
});

describe('the owner\'s agreeable answer: the build view\'s agree, on every plan (#808 A3)', () => {
  /** A draft of Pantry Pal that carries its build plan, both cards answered. */
  const draft = (): Record<string, unknown> => ({ ...pantryPalAgreedDocument(), shape: 'drafting' });
  const note = (h: Fixture, planId: string): void => {
    h.ledger.addPlanNote(planId, { text: 'Call it Basket.', on: { revision: 1, part: 'section', key: 'what' } });
    h.ledger.sendPlanNotes(planId, {});
  };

  it('says on the status, the plan list, the board and the build route exactly what the build view\'s agree says', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(draft());
    const agreed = h.agreedPlan(pantryPalAgreedDocument(), 'Garden');
    const everywhere = async (id: string): Promise<readonly unknown[]> => {
      const view = (await h.call('GET', `/api/plans/${id}/build`)).body['build'] as { agree?: { ready: boolean } | null; status: BuildStatus };
      const listed = ((await h.call('GET', '/api/plans')).body['plans'] as { id: string; build: BuildSummary | null }[]).find((item) => item.id === id)?.build?.agreeable;
      const board = new BoardEngine({ ledger: h.ledger, bus: h.bus, planBuilds: (plans) => h.status.board(plans) }).snapshot().plans?.find((item) => item.id === id)?.build?.agreeable;
      return [view.agree?.ready ?? false, view.status.summary.agreeable, listed, board];
    };
    expect(await everywhere(planId)).toEqual([true, true, true, true]);
    expect(await everywhere(agreed)).toEqual([false, false, false, false]);
    // A card asked of the draft keeps it back, as a note the owner sent does.
    h.ledger.askPlanQuestions(planId, [{ key: 'colour', kind: 'open', question: 'Which colour is the list?', context: 'One line is enough.' }]);
    expect(await everywhere(planId)).toEqual([false, false, false, false]);
    h.ledger.withdrawPlanQuestion(planId, 'colour');
    expect(await everywhere(planId)).toEqual([true, true, true, true]);
    note(h, planId);
    expect(await everywhere(planId)).toEqual([false, false, false, false]);
    // Agreed on the page: nothing left to agree anywhere.
    const other = h.agreedPlan(draft(), 'Orchard');
    const read = (await h.call('GET', `/api/plans/${other}/build`)).body['build'] as { revision: number; sha256: string };
    expect((await h.call('POST', `/api/plans/${other}/blueprint/agree`, { surface: 'plan-room', revision: read.revision, sha256: read.sha256 })).status).toBe(200);
    expect(await everywhere(other)).toEqual([false, false, false, false]);
    // An archived draft is listed, and can't be agreed.
    const archived = h.agreedPlan(draft(), 'Attic');
    h.ledger.archivePlan(archived);
    const view = (await h.call('GET', `/api/plans/${archived}/build`)).body['build'] as { agree: unknown; status: BuildStatus };
    expect([view.agree, view.status.summary.agreeable]).toEqual([{ ready: false, words: 'Attic is archived and takes no more changes.' }, false]);
    expect(((await h.call('GET', '/api/plans')).body['plans'] as { id: string; build: BuildSummary | null }[]).find((item) => item.id === archived)?.build?.agreeable).toBe(false);
  });

  it('parses only a draft that carries a build plan, and again only after its version, its answers or one of its own events changes', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(draft());
    h.agreedPlan(pantryPalAgreedDocument(), 'Garden');
    const bare = h.agreedPlan({ ...draft(), build: null }, 'Orchard');
    const calls = countCalls(h, ['planBlueprintAgreeable']);
    const board = (): ReadonlyMap<string, boolean | undefined> => new Map([...h.status.board(h.ledger.listPlansInPlanning()).summaries].map(([id, summary]) => [id, summary?.agreeable]));
    expect([board().get(planId), board().get(bare)]).toEqual([true, undefined]);
    expect(calls()).toEqual({ planBlueprintAgreeable: 1 });
    board();
    expect(calls()).toEqual({ planBlueprintAgreeable: 1 });
    // A note sent changes no card: the plan's own event reads it again.
    note(h, planId);
    expect(board().get(planId)).toBe(false);
    expect(calls()).toEqual({ planBlueprintAgreeable: 2 });
    board();
    expect(calls()).toEqual({ planBlueprintAgreeable: 2 });
    // Another plan's event leaves it be.
    h.ledger.askPlanQuestions(bare, [{ key: 'colour', kind: 'open', question: 'Which colour is the list?', context: 'One line is enough.' }]);
    board();
    expect(calls()).toEqual({ planBlueprintAgreeable: 2 });
  });

  it('reads the draft again when Margo sends it again unchanged after an answer, so the summary turns agreeable with the view (#808 A2)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(draft());
    const calls = countCalls(h, ['planBlueprintAgreeable']);
    const both = async (): Promise<readonly unknown[]> => {
      const view = (await h.call('GET', `/api/plans/${planId}/build`)).body['build'] as { agree?: { ready: boolean } | null; status: BuildStatus };
      const board = h.status.board(h.ledger.listPlansInPlanning()).summaries.get(planId)?.agreeable;
      return [view.agree?.ready ?? false, view.status.summary.agreeable, board];
    };
    // An answer since the version: held, and kept so while nothing changes.
    h.ledger.answerPlanQuestion(planId, 'data-storage', { answer: { kind: 'text', text: 'In a shared spreadsheet' }, cardRevision: 1 });
    expect(await both()).toEqual([false, false, false]);
    // The board's reads come from the cache (the view reads for itself).
    const board = (): boolean | undefined => h.status.board(h.ledger.listPlansInPlanning()).summaries.get(planId)?.agreeable;
    const read = calls().planBlueprintAgreeable ?? 0;
    expect(board()).toBe(false);
    expect(calls().planBlueprintAgreeable).toBe(read);
    // Sent again as it is: the same version, its knowledge now the answer's.
    const before = h.ledger.getPlanView(planId).plan.blueprintRevision;
    h.ledger.recordPlanBlueprint(planId, { document: draft() });
    expect(h.ledger.getPlanView(planId).plan.blueprintRevision).toBe(before);
    expect(board()).toBe(true);
    expect(calls().planBlueprintAgreeable).toBe(read + 1);
    expect(await both()).toEqual([true, true, true]);
  });

  it('keeps a plan\'s build readable when its newer draft can\'t be read for agreeing: logged once, not offered, the build view\'s agree fails loud, and the next read tries again', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await h.approve(planId, ALL);
    h.ledger.recordPlanBlueprint(planId, { document: draft() });
    const plan = h.ledger.getPlanView(planId).plan;
    const failure = vi.spyOn(h.ledger, 'planBlueprintAgreeable').mockImplementation(() => { throw new Error('the draft\'s knowledge is missing'); });
    const log = vi.fn();
    const reader = createBuildStatusReader({ ledger: h.ledger, bus: h.bus, repoPath: h.repoPathOf, workflow: () => h.intake.workflow(), log });
    expect(reader.summaries([plan]).get(planId)).toMatchObject({ total: 5, started: true, unreadable: false, agreeable: false });
    expect(reader.status(plan)?.heists).toHaveLength(5);
    // Once per cause, not on every read.
    reader.summaries([plan]);
    expect(log.mock.calls).toEqual([['error', 'build status: GC can\'t tell whether the newest draft can be agreed', { plan_id: planId, plan_name: 'Pantry Pal', revision: plan.blueprintRevision, error: 'the draft\'s knowledge is missing' }]]);
    expect((await h.call('GET', `/api/plans/${planId}/build`)).status).toBe(500);
    // A failure that passes: the next read, nothing else changed, says what
    // the view says, and nothing more is logged.
    failure.mockRestore();
    expect(reader.summaries([plan]).get(planId)).toMatchObject({ total: 5, unreadable: false, agreeable: true });
    expect(((await h.call('GET', `/api/plans/${planId}/build`)).body['build'] as { agree: unknown }).agree).toEqual({ ready: true, words: null });
    expect(log).toHaveBeenCalledTimes(1);
  });

  it('nudges an open page when the draft stops being agreeable, and only then', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(draft());
    const plan = h.ledger.getPlanView(planId).plan;
    const nudges = vi.fn();
    const stop = h.status.watch(plan, nudges);
    const flushed = (): Promise<void> => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    expect(h.status.status(plan)?.summary.agreeable).toBe(true);
    note(h, planId);
    await flushed();
    expect(nudges).toHaveBeenCalledTimes(1);
    expect(h.status.status(plan)?.summary.agreeable).toBe(false);
    stop();
  });
});

describe('what reading the build costs', () => {
  it('reads twenty plans, one of thirty heists, with one query per kind of record, and nothing per heist on a second read', async () => {
    const h = await fixture();
    const largest = largestBuildDocument();
    const keys = (largest['build'] as { heists: { key: string }[] }).heists.map((item) => item.key);
    expect(keys).toHaveLength(30);
    // One plan GC created a repository for: its set-up heist's CI note is
    // the one join that reads the job's history.
    const created = h.ledger.createPlan({ name: 'Pantry New' }, () => false);
    h.ledger.askPlanQuestions(created.id, [
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
    ]);
    h.ledger.answerPlanQuestion(created.id, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
    h.ledger.answerPlanQuestion(created.id, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
    h.ledger.recordPlanBlueprint(created.id, { document: pantryPalNewRepoDocument() });
    h.ledger.recordPlanRepoCreated({
      planId: created.id, approvalId: 'v1-0000000000000000', name: REPO, host: 'github.com', account: 'example',
      url: `https://github.com/example/${REPO}.git`, commit: 'a'.repeat(40), backup: null, ci: null,
    });
    expect(await h.approve(created.id, ['set-up', ...ALL])).toBe(200);
    const big = h.agreedPlan(largest, 'The largest plan');
    expect(await h.approve(big, keys)).toBe(200);
    for (let index = 1; index < 19; index += 1) {
      const planId = h.agreedPlan(pantryPalAgreedDocument(), `Pantry Pal ${index}`);
      expect(await h.approve(planId, ALL)).toBe(200);
    }
    await h.settle(3);
    for (const job of h.ledger.listJobs()) {
      h.ledger.setJobStatus(job.id, 'working');
      h.openPr(job.id);
    }
    const plans = h.ledger.listPlansInPlanning();
    expect(plans).toHaveLength(20);
    expect(h.ledger.listJobs().some((job) => job.id === h.jobOf('set-up'))).toBe(true);
    const calls = countCalls(h, ['planBuildStatesOf', 'planBuildCardsOf', 'planRepoCreationsOf', 'listApprovedIntakeReviews', 'getIntakeReview', 'getPlanBlueprint', 'planBuildSource', 'pipelineEntryStatuses', 'jobsByIds', 'latestJobEvent', 'latestJobEventSeqs', 'listRounds']);
    // A reader that has read nothing yet, as after a restart.
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repoPathOf });
    const first = reader.summaries(plans);
    expect([...first.values()].map((item) => item?.total)).toEqual(plans.map((plan) => (plan.id === big ? 30 : plan.id === created.id ? 6 : 5)));
    // The first read learns each plan's approvals and versions once.
    // Each version once, and again inside planBuildSource for its answers.
    const once = { listApprovedIntakeReviews: 20, getIntakeReview: 20, getPlanBlueprint: 41, planBuildSource: 20 };
    expect(calls()).toEqual({ planBuildStatesOf: 1, planBuildCardsOf: 1, planRepoCreationsOf: 1, ...once, pipelineEntryStatuses: 1, jobsByIds: 1, latestJobEvent: 7, latestJobEventSeqs: 1, listRounds: 3 });
    const again = reader.summaries(plans);
    expect(again).toEqual(first);
    // Every later read is one query per kind of record, whatever the size.
    expect(calls()).toEqual({ planBuildStatesOf: 2, planBuildCardsOf: 2, planRepoCreationsOf: 2, ...once, pipelineEntryStatuses: 2, jobsByIds: 2, latestJobEvent: 8, latestJobEventSeqs: 2, listRounds: 3 });
  }, 90_000); // twenty real approvals through intake take a few seconds
});

/** A pull request Perkins passed on its exact head, as the real flow leaves
 * it: a commit on the lane's branch that changes `files`, the lane's base
 * recorded, the job in review with its PR, a complete whole-change READY on
 * the head, and the branch read open, clean and green. */
function readyForMerge(h: Fixture, jobId: string, files: Readonly<Record<string, string>>): { readonly url: string; readonly lane: TrackedLane; readonly pull: GhPull } {
  const main = git(h.repoPath, 'rev-parse', '--abbrev-ref', 'HEAD');
  const base = git(h.repoPath, 'rev-parse', 'HEAD');
  const branch = `gru/${jobId}`;
  git(h.repoPath, 'checkout', '-q', '-b', branch);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(h.repoPath, dirname(path)), { recursive: true });
    writeFileSync(join(h.repoPath, path), text);
  }
  git(h.repoPath, 'add', '.');
  git(h.repoPath, 'commit', '-q', '-m', 'tests');
  const head = git(h.repoPath, 'rev-parse', 'HEAD');
  git(h.repoPath, 'checkout', '-q', main);
  const number = h.ledger.listJobs().findIndex((job) => job.id === jobId) + 7;
  const url = `https://github.com/${GITHUB.owner}/${GITHUB.repo}/pull/${number}`;
  const laneId = `lane-${jobId}`;
  h.ledger.registerWorktree({ id: laneId, kind: 'job', repoPath: h.repoPath, repoName: REPO, path: join(h.root, 'lanes', jobId), branch, sha: base, jobId });
  h.ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId, payload: { id: laneId, base_branch: main, base_sha: base } });
  h.ledger.setJobStatus(jobId, 'working');
  h.ledger.setJobPr(jobId, url);
  h.ledger.setJobStatus(jobId, 'in-review');
  const round = h.ledger.addRound({ jobId, targetRef: head });
  h.ledger.setRoundStatus(round.id, 'live');
  h.ledger.appendCustomEvent({
    kind: 'round.perkins-review', roundId: round.id, jobId,
    payload: { canonicalVerdict: 'READY TO MERGE', blockers: 0, complete: true, headMoved: false, reviewScope: 'whole', targetSha: head },
  });
  h.ledger.setRoundVerdict(round.id, 'approved');
  h.ledger.setRoundStatus(round.id, 'verdict-posted');
  h.ledger.appendCustomEvent({
    kind: 'github.branch-state', jobId,
    payload: {
      repo: `${GITHUB.owner}/${GITHUB.repo}`, branch, sha: head, merged: false, pr_open: true, mergeable_state: 'clean', pr_number: number, pr_url: url,
      merge_commit_sha: null, ci: { sha: head, status: 'green', signature: '', failures: [], checks: ['ci'] },
    },
  });
  return {
    url,
    lane: { jobId, repo: GITHUB, branch, prNumber: number, prUrl: url },
    pull: { number, headRef: branch, headSha: head, state: 'open', merged: false, mergeableState: 'clean', mergeCommitSha: null, url, draft: false, baseRef: main, defaultBranch: main },
  };
}

/** One pass of GC's automatic merging over the pull request, with GitHub
 * answering: checks green, no reviews, the merge base, and the merge done.
 * The classifier is the real one, reading the commit in the repository. */
async function considerMerge(h: Fixture, pr: { readonly lane: TrackedLane; readonly pull: GhPull }, config: MergeConfig, mergePull?: GhMergePort['mergePull']): Promise<void> {
  const base = git(h.repoPath, 'rev-parse', `${pr.pull.headSha}^`);
  const host: GhMergePort = {
    readHeadChecks: async () => ({ checkRuns: [{ name: 'ci', status: 'completed', conclusion: 'success', url: null }], checkRunTotal: 1, statuses: [], statusTotal: 0 }),
    listPullReviews: async () => [],
    mergeBase: async () => ({ mergeBase: base, targetTip: base }),
    mergePull: mergePull ?? (async () => ({ merged: true, sha: 'e'.repeat(40), message: 'Pull Request successfully merged' })),
  };
  const merger = new AutoMerger({
    ledger: h.ledger, notifications: new NotificationCenter({ ledger: h.ledger, bus: h.bus }), host,
    config: () => config, managedRepos: () => [REPO],
    repoNameFor: (path) => (path === h.repoPath ? REPO : null),
    laneRemote: () => ({ ...GITHUB }),
  });
  await merger.consider(merger.beginPass(), { lane: pr.lane, pull: pr.pull, call: async (_label, work) => work(), callsLeft: () => 50 });
}

/** Count calls to the ledger's reads the status makes. */
function countCalls(h: Fixture, names: readonly string[]): () => Record<string, number> {
  const counts: Record<string, number> = Object.fromEntries(names.map((name) => [name, 0]));
  for (const name of names) {
    const ledger = h.ledger as unknown as Record<string, (...args: unknown[]) => unknown>;
    const original = ledger[name]!.bind(h.ledger);
    vi.spyOn(h.ledger as never, name as never).mockImplementation(((...args: unknown[]) => { counts[name]! += 1; return original(...args); }) as never);
  }
  return () => ({ ...counts });
}

async function waitFor(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!ready()) {
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
