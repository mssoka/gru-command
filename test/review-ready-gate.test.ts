import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { REVIEW_HEAD_RED_ON_BASE_EVENT, ReviewHeadFailingError, gitReviewSourcePreflight } from '../src/dispatch/review-source.js';
import { LANE_BASE_BRANCH_EVENT } from '../src/dispatch/worktree-port.js';
import { DispatchService } from '../src/dispatch/service.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import type { AgentCapabilities, AgentHandle } from '../src/runtime/types.js';
import { VerificationScheduler, type VerificationRecord } from '../src/verify/scheduler.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * #703 review: the ready gate before a first round, read from what the real
 * verification scheduler records. A standing scope red the way the lane's
 * base is red starts the round once the minion has run it at the merge base;
 * a run that never started, or one the shutdown ended, is no evidence. Real
 * git fixtures, real spawned scope commands, a counting fake reviewer.
 */

const PARENT = 'job-1';
const PR = 'https://git.example.invalid/o/r/pull/703';
const IDENTITY = ['-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid'];
const CAPS: AgentCapabilities = {
  streaming: true, steer: 'native', resume: 'file', images: false, thinking: false,
  thinkingLevelControl: false, followUp: false,
};
/** main's own breakage: the scope fails whatever the change does. */
const BROKEN = 'node -e "process.exit(3)"';

const dirs: string[] = [];
const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function commitFiles(repo: FixtureRepo, files: Readonly<Record<string, string>>, message: string): string {
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo.path, rel)), { recursive: true });
    writeFileSync(join(repo.path, rel), content, 'utf-8');
  }
  repo.git(['add', '--', ...Object.keys(files)]);
  repo.git([...IDENTITY, 'commit', '--quiet', '-m', message]);
  return repo.head();
}

interface World {
  readonly ledger: LedgerApi;
  readonly service: DispatchService;
  readonly scheduler: VerificationScheduler;
  readonly repo: FixtureRepo;
  /** The base the lane was cut from, and origin/main. */
  readonly base: string;
  /** The service's shutdown: the scheduler is disposed, the ledger stays. */
  shutdown(): Promise<void>;
  close(): Promise<void>;
}

/** A parent job with its lane cut from `base` (origin/main), a dispatch
 * service over it, and a real verification scheduler writing to its ledger. */
async function world(): Promise<World> {
  const home = temp('gru-703-gate-');
  const db = new LedgerDb(home);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
  const worktrees = new InMemoryWorktreePort(join(home, 'wt'), ledger);
  let spawned = 0;
  const service = new DispatchService({
    ledger,
    worktrees,
    reviewSource: gitReviewSourcePreflight,
    spawner: async (role): Promise<AgentHandle> => {
      spawned += 1;
      return {
        role, id: `agent-${spawned}`, sessionFile: null, capabilities: CAPS,
        async prompt() {}, async steer() {}, async followUp() {},
        subscribe() { return () => {}; },
        health() { return { state: 'idle', lastActivity: null, sessionFile: null }; },
        async dispose() {},
      };
    },
  });
  const repo = makeFixtureRepo('gate-app');
  repos.push(repo);
  const base = commitFiles(repo, { 'src/app.ts': 'export const app = 1;\n' }, 'base');
  repo.git(['update-ref', 'refs/remotes/origin/main', base]);
  ledger.addJob({ id: PARENT, repo: 'gate-app', title: PARENT, briefing: 'the change' });
  await worktrees.createJobWorktree({ repoPath: repo.path, jobId: PARENT });
  ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId: PARENT, payload: { id: PARENT, base_branch: 'main', base_sha: base } });
  const scheduler = new VerificationScheduler({
    storageDir: temp('gru-703-verify-'),
    limits: { maxConcurrent: 1, workerBudget: 8, lockWaitTimeoutMs: 10_000, runTimeoutMs: 20_000 },
    record: (record: VerificationRecord) => { ledger.appendCustomEvent(record as never); },
    sweepIntervalMs: 20, killGraceMs: 100, disposeGraceMs: 500,
  });
  scheduler.start();
  let disposed = false;
  const shutdown = async (): Promise<void> => {
    if (!disposed) await scheduler.dispose();
    disposed = true;
  };
  return {
    ledger, service, scheduler, repo, base, shutdown,
    async close() {
      await shutdown();
      db.close();
    },
  };
}

function firstRound(w: World, jobId: string, head: string) {
  return w.service.dispatch({
    jobId, repoPath: w.repo.path, title: `review ${jobId}`, briefing: 'review the change',
    deliverable: 'review' as const, targetRef: PR, targetSha: head, parentJobId: PARENT,
  });
}

async function refusal(promise: Promise<unknown>): Promise<ReviewHeadFailingError> {
  const error = await promise.then(() => { throw new Error('expected a refusal'); }, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(ReviewHeadFailingError);
  return error as ReviewHeadFailingError;
}

/** The scope run on the lane's current HEAD, recorded by the scheduler. */
async function run(w: World, command: string, head: string) {
  return w.scheduler.run({ jobId: PARENT, scope: 'full', command, cwd: w.repo.path, head });
}

function runs(w: World): readonly Record<string, unknown>[] {
  return w.ledger.listJobEventsByKinds(PARENT, ['verification.completed'], { limit: 100 }).map((event) => event.payload as Record<string, unknown>);
}

/** A failing run on the head, then a long run the scheduler's shutdown
 * ends: killed by its signal, or (`passes`) exiting 0 on it. The failure
 * still decides. */
async function endedByShutdown(passes: boolean): Promise<void> {
  const w = await world();
  try {
    const head = commitFiles(w.repo, { 'src/feature.ts': 'export const limit = 11;\n' }, 'the change');
    const failed = await run(w, 'node -e "process.exit(1)"', head);
    expect(runs(w)[0]).not.toHaveProperty('ended_by_shutdown');
    // The run says when it is waiting, its signal handler (if any) in place.
    const ready = join(temp('gru-703-ready-'), 'ready');
    const onTerm = passes ? "process.on('SIGTERM', () => process.exit(0)); " : '';
    const command = `exec node -e "${onTerm}require('node:fs').writeFileSync(process.argv[1], ''); setInterval(() => {}, 1000)" ${JSON.stringify(ready)}`;
    const long = w.scheduler.run({ jobId: PARENT, scope: 'full', command, cwd: w.repo.path, head }).catch((error: unknown) => error);
    for (let waited = 0; !existsSync(ready); waited += 20) {
      expect(waited, 'the long run starts').toBeLessThan(10_000);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await w.shutdown();
    await long;
    const cut = runs(w).find((payload) => payload['run_id'] !== failed.runId)!;
    expect(cut).toMatchObject({ ok: passes, sha: head, ended_by_shutdown: true });
    const red = await refusal(firstRound(w, 'rev-red', head));
    expect(red.failures.map((failure) => failure.runId)).toEqual([failed.runId]);
  } finally {
    await w.close();
  }
}

/** Fails while `src/feature.ts` exists: the change itself breaks the scope. */
const BROKEN_BY_CHANGE = `node -e "process.exit(require('node:fs').existsSync('src/feature.ts') ? 1 : 0)"`;

/** A run of {@link BROKEN_BY_CHANGE} started on `from` (the lane's HEAD now)
 * that the lane walks away from: switched to `to` while it waits, then
 * judged on what the lane holds at its end. */
async function walkedAway(w: World, from: string, to: readonly string[]) {
  const dir = temp('gru-703-walk-');
  const ready = join(dir, 'ready');
  const go = join(dir, 'go');
  const command = `exec node -e "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], ''); ` +
    `const t = setInterval(() => { if (fs.existsSync(process.argv[2])) { clearInterval(t); process.exit(fs.existsSync('src/feature.ts') ? 1 : 0); } }, 20)" ` +
    `${JSON.stringify(ready)} ${JSON.stringify(go)}`;
  const running = run(w, command, from);
  for (let waited = 0; !existsSync(ready); waited += 20) {
    expect(waited, 'the run starts').toBeLessThan(10_000);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  w.repo.git(['switch', '--quiet', ...to]);
  writeFileSync(go, '');
  return running;
}

describe('the ready gate over the real scheduler (#703 review)', () => {
  it('a head red the way its base is starts its round once the scope has run at the merge base, end to end', async () => {
    const w = await world();
    try {
      const h1 = commitFiles(w.repo, { 'src/feature.ts': 'export const limit = 11;\n' }, 'the change');
      expect((await run(w, BROKEN, h1)).exitCode).toBe(3);
      const red = await refusal(firstRound(w, 'rev-red', h1));
      expect(red.mergeBaseSha).toBe(w.base);
      // Running it again on the head changes nothing: the base is red too.
      await run(w, BROKEN, h1);
      await refusal(firstRound(w, 'rev-red-again', h1));

      // The route the answer names: the scope at the merge base, on a clean
      // detached checkout of the lane, then back to the lane's branch.
      w.repo.git(['switch', '--quiet', '--detach', red.mergeBaseSha!]);
      const atBase = await run(w, BROKEN, red.mergeBaseSha!);
      expect(atBase).toMatchObject({ sha: w.base, trackedDirty: false, ok: false, exitCode: 3 });
      w.repo.git(['switch', '--quiet', '-']);
      expect(w.repo.head()).toBe(h1);

      const started = await firstRound(w, 'rev-started', h1);
      expect((await started.settled).ok).toBe(true);
      const headRun = runs(w).find((payload) => payload['sha'] === h1)!['run_id'];
      expect(w.ledger.latestJobEvent('rev-started', REVIEW_HEAD_RED_ON_BASE_EVENT)!.payload).toEqual({
        target_sha: h1, merge_base_sha: w.base, base_branch: 'main',
        scopes: [{ scope: 'full', head: { run_id: headRun, exit_code: 3, timed_out: false }, base: { run_id: atBase.runId, exit_code: 3, timed_out: false } }],
      });
    } finally {
      await w.close();
    }
  });

  it('a run that never started because the lane moved is no evidence: the run before it decides', async () => {
    const w = await world();
    try {
      const h1 = commitFiles(w.repo, { 'src/feature.ts': 'export const limit = 11;\n' }, 'h1');
      const h2 = commitFiles(w.repo, { 'src/feature.ts': 'export const limit = 12;\n' }, 'h2, committed while a run of h1 waited');
      const moved = await run(w, 'node -e "process.exit(0)"', h1);
      expect(moved).toMatchObject({ ok: false, exitCode: null, sha: h2 });
      expect(moved.error).toMatch(/^head_changed:/u);
      // Nothing ran on h2: its first round starts.
      const unverified = await firstRound(w, 'rev-unverified', h2);
      expect((await unverified.settled).ok).toBe(true);

      // A real failure on h2, then another run that never started: the failure still decides.
      const failed = await run(w, 'node -e "process.exit(1)"', h2);
      await run(w, 'node -e "process.exit(0)"', h1);
      expect(runs(w).filter((payload) => payload['sha'] === h2)).toHaveLength(3);
      const red = await refusal(firstRound(w, 'rev-red', h2));
      expect(red.failures).toEqual([{ scope: 'full', runId: failed.runId, exitCode: 1, timedOut: false }]);
    } finally {
      await w.close();
    }
  });

  it('a base run the lane walked away from is no evidence: the change\'s own failure stays this change\'s', async () => {
    const w = await world();
    try {
      const h1 = commitFiles(w.repo, { 'src/feature.ts': 'export const limit = 11;\n' }, 'the change, which breaks the scope');
      expect((await run(w, BROKEN_BY_CHANGE, h1)).exitCode).toBe(1);
      const red = await refusal(firstRound(w, 'rev-red', h1));
      // The honest base run passes: the failure is this change's.
      w.repo.git(['switch', '--quiet', '--detach', red.mergeBaseSha!]);
      expect(await run(w, BROKEN_BY_CHANGE, w.base)).toMatchObject({ ok: true, sha: w.base, laneMoved: false });
      await refusal(firstRound(w, 'rev-red-after-base', h1));
      // A base run the lane leaves before it ends runs over the head's bytes:
      // recorded at the base, failing, and marked.
      const left = await walkedAway(w, w.base, ['-']);
      expect(w.repo.head()).toBe(h1);
      expect(left).toMatchObject({ ok: false, exitCode: 1, sha: w.base, trackedDirty: false, laneMoved: true });
      expect(runs(w).find((payload) => payload['run_id'] === left.runId)).toMatchObject({ lane_moved: true });
      const still = await refusal(firstRound(w, 'rev-walked', h1));
      expect(still.failures.map((failure) => failure.scope)).toEqual(['full']);
      expect(w.ledger.getJob('rev-walked')).toBeNull();
    } finally {
      await w.close();
    }
  });

  it('a head run the lane walked away from is no evidence either, even when it passed', async () => {
    const w = await world();
    try {
      const h1 = commitFiles(w.repo, { 'src/feature.ts': 'export const limit = 11;\n' }, 'the change, which breaks the scope');
      const failed = await run(w, BROKEN_BY_CHANGE, h1);
      expect(failed.exitCode).toBe(1);
      // Started on the head, finished on the base: it passes over bytes the head does not hold.
      const left = await walkedAway(w, h1, ['--detach', w.base]);
      expect(left).toMatchObject({ ok: true, exitCode: 0, sha: h1, laneMoved: true });
      w.repo.git(['switch', '--quiet', '--detach', h1]);
      const red = await refusal(firstRound(w, 'rev-red', h1));
      expect(red.failures.map((failure) => failure.runId)).toEqual([failed.runId]);
    } finally {
      await w.close();
    }
  });

  it('a scope that rewrites a tracked file is still evidence: refused on the head, admitted when the base fails the same way', async () => {
    const w = await world();
    try {
      // Regenerate, then check nothing changed (the reviewer's L1): it fails and leaves the file rewritten.
      const regenerate = `node -e "require('node:fs').writeFileSync('src/app.ts', 'export const app = 2;\\n')" && git diff --exit-code`;
      const h1 = commitFiles(w.repo, { 'src/feature.ts': 'export const limit = 11;\n' }, 'the change');
      const head = await run(w, regenerate, h1);
      expect(head).toMatchObject({ ok: false, exitCode: 1, sha: h1, trackedDirty: false, laneMoved: false, trackedChanged: true });
      expect(runs(w).find((payload) => payload['run_id'] === head.runId)).toMatchObject({ lane_moved: false, tracked_changed: true });
      const red = await refusal(firstRound(w, 'rev-red', h1));
      expect(red.failures.map((failure) => failure.runId)).toEqual([head.runId]);
      // The same on the base: restored, switched, run, restored, switched back.
      w.repo.git(['checkout', '--', 'src/app.ts']);
      w.repo.git(['switch', '--quiet', '--detach', red.mergeBaseSha!]);
      const base = await run(w, regenerate, w.base);
      expect(base).toMatchObject({ ok: false, exitCode: 1, sha: w.base, laneMoved: false, trackedChanged: true });
      w.repo.git(['checkout', '--', 'src/app.ts']);
      w.repo.git(['switch', '--quiet', '-']);
      const started = await firstRound(w, 'rev-started', h1);
      expect((await started.settled).ok).toBe(true);
      expect(w.ledger.latestJobEvent('rev-started', REVIEW_HEAD_RED_ON_BASE_EVENT)!.payload).toMatchObject({
        scopes: [{ scope: 'full', head: { run_id: head.runId, exit_code: 1 }, base: { run_id: base.runId, exit_code: 1 } }],
      });
    } finally {
      await w.close();
    }
  });

  it('a run the shutdown ended is no evidence and says so on its record: the run before it decides', async () => {
    await endedByShutdown(false);
  });

  it('a run that passes only because the shutdown signalled it is no evidence either', async () => {
    await endedByShutdown(true);
  });
});
