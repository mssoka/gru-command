import { afterEach, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { PipelineService } from '../../src/dispatch/pipeline.js';
import { EventBus } from '../../src/events/bus.js';
import { NotificationCenter } from '../../src/notifications/center.js';
import { IntakeApprovalService } from '../../src/intake/approval.js';
import { IntakeService } from '../../src/intake/service.js';
import type { Heist } from '../../src/intake/types.js';
import { createJobTokenAuthority, jobTokenRouteGate } from '../../src/job-token.js';
import { LedgerApi } from '../../src/ledger/api.js';
import { LedgerDb } from '../../src/ledger/db.js';
import { createBuildStatusReader } from '../../src/plans/build-status-reader.js';
import { createBuildHandoff, type BuildView } from '../../src/plans/build-handoff.js';
import { planBuildCapture } from '../../src/plans/build-slice.js';
import { createPlanServer } from '../../src/plans/server.js';
import { createManagedRepoIntakeResolver, managedRepoPathByName } from '../../src/repos/managed-names.js';
import { TaskProfileError, type TaskProfileChoice } from '../../src/game-dev.js';
import { PANTRY_BUILD, pantryPalAgreedDocument } from '../../web/mock/plan-examples.js';

/**
 * The plan-to-build hand-off over HTTP (#693 phase 3), as the hand-off tests
 * and the property test of the shared rules drive it: a real ledger,
 * intake, approval and pipeline behind the plan routes, with a managed Git
 * repository and no free minion unless a test frees one. Each fixture is
 * let go after its test.
 */

export const TOKEN = 'handoff-test-token';
export const REPO = 'pantry';
/** Let go after each test: the fixtures, and what a test adds. */
export const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

export interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=GC test', '-c', 'user.email=gc-test@example.invalid', ...args], { cwd, encoding: 'utf8' }).trim();
}

export async function handoffFixture(options: {
  readonly previewTimeoutMs?: number;
  /** Serve the plans' build status (`GET /api/plans`' `build`, the build
   * view's `status`) from GC's reader, as the service wires it. */
  readonly status?: true;
  readonly gameDev?: { readonly repos: readonly string[]; readonly profileChoices: readonly TaskProfileChoice[] };
} = {}) {
  const gameRepos = options.gameDev?.repos ?? [];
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
  const bus = new EventBus();
  const ledger = new LedgerApi(db.handle, { bus });
  // As GC's dispatch does: the job row, and its minion started.
  const dispatch = vi.fn(async (input: { jobId: string; title: string; briefing: string }) => {
    ledger.addJob({ id: input.jobId, repo: REPO, title: input.title, briefing: input.briefing });
    ledger.appendCustomEvent({ kind: 'job.minion-spawned', jobId: input.jobId, payload: {} });
    return { settled: Promise.resolve() };
  });
  // No free minion unless a test frees one: what the approval queues stays
  // queued, in order.
  const room = { free: 0 };
  // #799: the enqueue door checks a game heist's profile as GC's own does.
  const choices = options.gameDev?.profileChoices ?? [];
  const pipeline = new PipelineService({
    ledger, dispatch: { dispatch }, capacity: () => ({ capacity: 1, occupied: 1 - room.free, available: room.free, queued: 0 }),
    taskProfiles: {
      isGameRepo: (repo) => gameRepos.includes(repo),
      resolve: (name) => {
        const choice = choices.find((candidate) => candidate.profile === name);
        if (choice === undefined) throw new TaskProfileError(`unknown task profile "${name}"`, name);
        return choice;
      },
      nameable: () => choices,
    },
  });
  const intake = new IntakeService({
    dataDir, workspaceRoot: workspace, uploadsDir: join(dataDir, 'uploads'),
    managedRepos: createManagedRepoIntakeResolver(workspace, [REPO]),
    isGameRepo: (repoPath) => gameRepos.includes(basename(repoPath)),
    plans: (planId, revision) => planBuildCapture(ledger.planBuildSource(planId, revision)),
  });
  const approval = new IntakeApprovalService({ intake, ledger, pipeline });
  const turn = { busy: null as string | null, thinking: null as string | null };
  // The FEED as main.ts posts to it: a row in the ledger, heard on the bus.
  const notifications = new NotificationCenter({ ledger, bus });
  const feedOf = (kind: string): readonly { id: string; title: string }[] =>
    ledger.listNotifications({}).filter((row) => row.kind === kind).map((row) => ({ id: row.id, title: row.title }));
  const feed = (): readonly { id: string; title: string }[] => feedOf('plan-build-approved');
  const failures = { feed: false };
  const logs: { readonly level: string; readonly msg: string; readonly fields: Record<string, unknown> | undefined }[] = [];
  // GC's managed repositories, as a config reload may change them.
  const repos = { pathOf: (name: string): string | null => managedRepoPathByName(workspace, [REPO], name) };
  const build = createBuildHandoff({
    ledger, intake, approval, pipeline,
    repoPath: (name) => repos.pathOf(name),
    busy: () => turn.busy,
    notify: (row) => {
      if (failures.feed) throw new Error('the FEED row could not be written');
      notifications.post({ id: row.id, kind: row.kind, routing: 'fyi', severity: 'info', title: row.title });
    },
    previewTimeoutMs: options.previewTimeoutMs ?? 30_000,
    ...(options.gameDev === undefined ? {} : {
      gameDev: {
        isGameRepo: (repo) => repo !== null && gameRepos.includes(repo),
        profileChoices: options.gameDev.profileChoices,
      },
    }),
    log: (level, msg, fields) => { logs.push({ level, msg, fields }); },
  });
  const jobTokens = createJobTokenAuthority();
  const status = options.status === true
    ? createBuildStatusReader({
      ledger, bus, repoPath: (name) => repos.pathOf(name), workflow: () => intake.workflow(),
      // As the service wires it: the same game-dev repositories as the hand-off's.
      ...(gameRepos.length > 0 ? { isGameRepo: (repo: string) => gameRepos.includes(repo) } : {}),
    })
    : null;
  const plans = createPlanServer({
    config: { auth: { token: TOKEN }, managedRepos: [REPO], dataDir, ...(gameRepos.length > 0 ? { gameDev: { repos: [...gameRepos] } } : {}) },
    ledger,
    planner: {
      say: () => { throw new Error('no planner in this test'); },
      retry: () => { throw new Error('no planner in this test'); },
      sendNotes: () => { throw new Error('no planner in this test'); },
      turnOf: (planId: string) => ({ state: turn.thinking === planId ? 'thinking' : 'idle', partial: '' }),
      busy: () => turn.busy,
      subscribe: () => () => {},
    },
    build,
    ...(status === null ? {} : { status }),
    jobTokens,
    helpers: {
      searchAvailable: false,
      challenge: () => { throw new Error('no Challenge in this test'); },
      research: () => { throw new Error('no Research in this test'); },
      stop: () => { throw new Error('no helper run in this test'); },
      archived: () => {},
    },
    films: {
      start: () => { throw new Error('no film in this test'); },
      stop: () => { throw new Error('no film in this test'); },
      archived: () => {},
    },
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
  cleanups.push(() => { plans.dispose(); status?.dispose(); server.close(); pipeline.dispose(); db.close(); rmSync(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, auth: string | null = TOKEN): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const raw = async (method: string, path: string, body?: string | Buffer, contentType = 'application/json', auth: string | null = TOKEN): Promise<{ readonly status: number; readonly body: Record<string, unknown>; readonly headers: Headers; readonly bytes: Buffer }> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), 'content-type': contentType },
      ...(body === undefined ? {} : { body }),
    });
    const bytes = Buffer.from(await response.arrayBuffer());
    let parsed: Record<string, unknown> = {};
    try { parsed = JSON.parse(bytes.toString('utf-8')) as Record<string, unknown>; } catch { /* binary */ }
    return { status: response.status, body: parsed, headers: response.headers, bytes };
  };
  /** Pantry Pal, agreed with its build plan: both cards answered, then the
   * agreed document written as version 1. */
  const agreedPlan = (repo: string | null = REPO, document: Record<string, unknown> = pantryPalAgreedDocument(), more: readonly string[] = [], gameDevContext?: boolean): string => {
    const plan = ledger.createPlan({ name: 'Pantry Pal', ...(repo === null ? {} : { repo }) }, (name) => name === REPO || name === 'gone');
    ledger.askPlanQuestions(plan.id, [
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
      ...more.map((key) => ({ key, kind: 'open', question: `What about ${key}?`, context: 'One line is enough.' })),
    ]);
    for (const key of more) ledger.answerPlanQuestion(plan.id, key, { answer: { kind: 'text', text: `As you think best for ${key}` }, cardRevision: 1 });
    ledger.answerPlanQuestion(plan.id, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
    ledger.answerPlanQuestion(plan.id, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
    ledger.recordPlanBlueprint(plan.id, { document }, undefined, { gameDev: gameDevContext ?? (repo !== null && gameRepos.includes(repo)) });
    return plan.id;
  };
  const buildView = async (planId: string): Promise<BuildView> => {
    const reply = await call('GET', `/api/plans/${planId}/build`);
    expect(reply.status).toBe(200);
    return reply.body['build'] as never;
  };
  const approve = async (planId: string, selected: readonly string[], overrides: Record<string, unknown> = {}, auth: string | null = TOKEN): Promise<Reply> => {
    const view = await buildView(planId);
    return call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected, blueprintFile: true, ...overrides }, auth);
  };
  /** The owner presses Agree the Blueprint on the version the build view
   * shows (#808). */
  const agree = async (planId: string, overrides: Record<string, unknown> = {}, auth: string | null = TOKEN): Promise<Reply> => {
    const view = await buildView(planId);
    return call('POST', `/api/plans/${planId}/blueprint/agree`, { surface: 'plan-room', revision: view.revision, sha256: view.sha256, ...overrides }, auth);
  };
  return {
    root, repoPath, base, db, bus, ledger, pipeline, room, intake, approval, dispatch, turn, repos, logs,
    get feed() { return feed(); }, get agreedFeed() { return feedOf('plan-blueprint-agreed'); },
    failures, build, jobTokens, call, raw, agreedPlan, buildView, approve, agree, gameRepos,
  };
}


export type HandoffFixture = Awaited<ReturnType<typeof handoffFixture>>;
export const ALL = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];

/** The pipeline's entries by the heist each was approved as, from intake's
 * frozen briefings. */
export function entriesByHeist(h: HandoffFixture): ReadonlyMap<string, { readonly id: string; readonly state: string; readonly briefing: string; readonly prerequisites: readonly { readonly id: string; readonly milestone: string }[] }> {
  return new Map(h.ledger.listPipelineEntries().map((entry) => [(JSON.parse(entry.briefing) as { heist: Heist }).heist.id, entry]));
}
export function writeVersion(h: HandoffFixture, planId: string, change: (doc: Record<string, unknown>) => Record<string, unknown>): void {
  const repo = h.ledger.getPlanView(planId).plan.repo;
  h.ledger.recordPlanBlueprint(planId, { document: change(pantryPalAgreedDocument()) }, undefined, {
    gameDev: repo !== null && h.gameRepos.includes(repo),
  });
}
/** The build plan with heist `key` changed by `change`. */
export function heistsWith(key: string, change: (heist: Record<string, unknown>) => Record<string, unknown>): Record<string, unknown> {
  return { heists: (PANTRY_BUILD['heists'] as Record<string, unknown>[]).map((heist) => (heist['key'] === key ? change(heist) : heist)) };
}
/** The entries not cancelled or failed, by heist: never two for one heist. */
export function liveEntries(h: HandoffFixture): ReadonlyMap<string, { readonly id: string; readonly state: string; readonly prerequisites: readonly { readonly id: string }[] }> {
  const live = h.ledger.listPipelineEntries().filter((entry) => entry.state !== 'cancelled' && entry.state !== 'failed');
  const keys = live.map((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id);
  expect(new Set(keys).size).toBe(keys.length);
  return new Map(live.map((entry, at) => [keys[at]!, entry]));
}
export const setState = (h: HandoffFixture, entryId: string, state: string): void => {
  h.db.handle.prepare('UPDATE pipeline_entries SET state = ? WHERE id = ?').run(state, entryId);
};
