import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  VerificationCancelledError,
  VerificationDisposedError,
  VerificationDuplicateError,
  VerificationLockTimeoutError,
  VerificationRequestConflictError,
  VerificationRequestExpiredError,
  VerificationScheduler,
  groupAlive,
  pidAlive,
  readCheckoutHead,
  verificationEnvironment,
  type VerificationLease,
  type VerificationProgress,
  type VerificationRecord,
} from '../src/verify/scheduler.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { LedgerDb } from '../src/ledger/db.js';
import { LedgerApi } from '../src/ledger/api.js';
import { EventBus } from '../src/events/bus.js';
import { laneIsBusy } from '../src/dispatch/branch-idle.js';
import { computeSilasDigest } from '../src/dispatch/silas-driver.js';
import { DEFAULT_SILAS_CONFIG } from '../src/config.js';

/**
 * The verification scheduler (contention fix, 2026-09-22): one global test
 * budget across lanes. These tests drive the lease primitives directly
 * (deterministic exclusivity/FIFO) and `run()` end-to-end (real child
 * processes, real env enforcement) against tiny budgets.
 */

const dirs: string[] = [];
const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

/** A real fixture repo: the spawn-time exact-head check reads its true HEAD. */
function makeRepo(): FixtureRepo {
  const repo = makeFixtureRepo('verify-scheduler-fixture');
  repos.push(repo);
  return repo;
}

/** A submission against a fixture repo with its real, current head by default. */
function repoSpec(
  repo: FixtureRepo,
  jobId: string,
  overrides: Partial<Parameters<VerificationScheduler['submit']>[0]> = {},
): Parameters<VerificationScheduler['submit']>[0] {
  return {
    jobId,
    scope: 'full',
    command: 'node -e "process.exit(0)"',
    cwd: repo.path,
    head: repo.head(),
    ...overrides,
  };
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-verify-scheduler-'));
  dirs.push(dir);
  return dir;
}

interface Harness {
  scheduler: VerificationScheduler;
  records: VerificationRecord[];
  storageDir: string;
}

function makeScheduler(opts: {
  maxConcurrent?: number;
  workerBudget?: number;
  lockWaitTimeoutMs?: number;
  runTimeoutMs?: number;
  staleMaxAgeMs?: number;
  /** Issue #537: the scope names whose runs are LONG (a reserved slot is
   * held back from them while any is set and concurrency is ≥ 2). */
  longScopes?: readonly string[];
  /** The stale sweep's cadence. Issue #537's derived-deadline cases hold it
   * high: every slot in those cases is owned, and the sweep never judges an
   * in-process slot. */
  sweepIntervalMs?: number;
  /** Issue #559: the run-timeout grace. Production passes none (5 s). */
  killGraceMs?: number;
  /** Issue #559 seam: the answer to "is the cancelled run's group alive?". */
  cancellationProbe?: () => boolean;
  /** #637: the lane HEAD the stale sweep compares a queued run against. */
  readLaneHead?: (cwd: string) => string | null;
} = {}): Harness {
  const storageDir = join(tempDir(), 'verify');
  const records: VerificationRecord[] = [];
  const scheduler = new VerificationScheduler({
    storageDir,
    limits: {
      maxConcurrent: opts.maxConcurrent ?? 1,
      workerBudget: opts.workerBudget ?? 8,
      lockWaitTimeoutMs: opts.lockWaitTimeoutMs ?? 5_000,
      runTimeoutMs: opts.runTimeoutMs ?? 20_000,
      ...(opts.longScopes === undefined ? {} : { longScopes: opts.longScopes }),
    },
    record: (record) => records.push(record),
    sweepIntervalMs: opts.sweepIntervalMs ?? 20,
    killGraceMs: opts.killGraceMs ?? 100,
    disposeGraceMs: 500,
    ...(opts.staleMaxAgeMs === undefined ? {} : { staleMaxAgeMs: opts.staleMaxAgeMs }),
    ...(opts.cancellationProbe === undefined ? {} : { cancellationProbe: opts.cancellationProbe }),
    ...(opts.readLaneHead === undefined ? {} : { readLaneHead: opts.readLaneHead }),
  });
  return { scheduler, records, storageDir };
}

function spec(jobId: string, command = 'node -e "process.exit(0)"'): Parameters<VerificationScheduler['run']>[0] {
  return { jobId, scope: 'full', command, cwd: process.cwd() };
}

/** A spec naming a specific manifest scope: issue #537 classifies a request
 * by exactly this name. */
function scopedSpec(jobId: string, scope: string): Parameters<VerificationScheduler['run']>[0] {
  return { ...spec(jobId), scope };
}

/** A spec with an explicit head so single-flight keys are deterministic. */
function headedSpec(
  jobId: string,
  head: string,
  command = 'node -e "process.exit(0)"',
  requestId?: string,
): Parameters<VerificationScheduler['submit']>[0] {
  return {
    jobId,
    scope: 'full',
    command,
    cwd: process.cwd(),
    head,
    ...(requestId === undefined ? {} : { requestId }),
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A lease resolution kept as data, so an unexpected rejection is asserted
 * instead of becoming an unhandled one. */
interface SettledLease {
  readonly lease?: VerificationLease;
  readonly error?: unknown;
}

/** Let the scheduler's own microtasks settle without advancing any timer: an
 * `acquire` pushes its waiter after awaiting the `queued` frame. */
async function flush(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

/** A pid that has already exited is dead (spawn+wait removes the guesswork). */
async function deadPid(): Promise<number> {
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  const pid = child.pid!;
  await new Promise<void>((resolveExit) => child.once('exit', () => resolveExit()));
  return pid;
}

function seedPersistedSlot(storageDir: string, slot: Record<string, unknown>): void {
  mkdirSync(storageDir, { recursive: true });
  writeFileSync(join(storageDir, 'scheduler.json'), `${JSON.stringify({ version: 1, slots: [slot] })}\n`);
}

/** Persist one completed request record (with its outcome payload) verbatim. */
function seedPersistedAttempt(storageDir: string, attempt: Record<string, unknown>): void {
  mkdirSync(storageDir, { recursive: true });
  writeFileSync(
    join(storageDir, 'scheduler.json'),
    `${JSON.stringify({ version: 1, slots: [], attempts: [attempt] })}\n`,
  );
}

/** A completed persisted attempt whose outcome payload the caller supplies. */
function completedAttempt(
  requestId: string,
  cwd: string,
  outcome: Record<string, unknown>,
): Record<string, unknown> {
  return {
    request_id: requestId,
    run_id: `run-${requestId}`,
    job_id: 'job-checks',
    scope: 'docs',
    command: 'npm run build && npm run config:docs',
    cwd,
    head: 'a'.repeat(40),
    tracked_dirty: false,
    started: true,
    state: 'completed',
    completed_at: 1,
    error: null,
    outcome: {
      scope: 'docs',
      command: 'npm run build && npm run config:docs',
      cwd,
      ok: true,
      exitCode: 0,
      timedOut: false,
      queuedMs: 3,
      durationMs: 15,
      workers: 2,
      outputBytes: 7,
      outputSha256: 'b'.repeat(64),
      outputTail: 'step ok',
      error: null,
      ...outcome,
    },
  };
}

function loadedScheduler(storageDir: string): VerificationScheduler {
  const scheduler = new VerificationScheduler({
    storageDir,
    limits: { maxConcurrent: 1, workerBudget: 4, lockWaitTimeoutMs: 5_000, runTimeoutMs: 20_000 },
    sweepIntervalMs: 20,
  });
  scheduler.start();
  return scheduler;
}

describe('verification scheduler — global budget', () => {
  it('grants the budget immediately, queues past it, and releases FIFO', async () => {
    const { scheduler } = makeScheduler({ maxConcurrent: 1 });
    scheduler.start();
    const order: string[] = [];
    const first = await scheduler.acquire(spec('job-a'));
    order.push('a');
    let secondGranted = false;
    const second = scheduler.acquire(spec('job-b')).then((lease) => {
      secondGranted = true;
      order.push('b');
      return lease;
    });
    let thirdGranted = false;
    const third = scheduler.acquire(spec('job-c')).then((lease) => {
      thirdGranted = true;
      order.push('c');
      return lease;
    });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(secondGranted).toBe(false);
    expect(thirdGranted).toBe(false);
    expect(scheduler.queuedCount()).toBe(2);
    scheduler.release(first);
    const secondLease = await second;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(thirdGranted).toBe(false);
    scheduler.release(secondLease);
    const thirdLease = await third;
    expect(order).toEqual(['a', 'b', 'c']);
    scheduler.release(thirdLease);
    expect(scheduler.activeCount()).toBe(0);
  });

  it('view() reports lock/queue/budget counters for the board health row', async () => {
    const { scheduler } = makeScheduler({ maxConcurrent: 1, workerBudget: 8 });
    scheduler.start();
    expect(scheduler.view()).toEqual({
      lockInUse: false,
      activeRuns: 0,
      queuedRuns: 0,
      workerBudget: 8,
      workersPerRun: 8,
    });
    const lease = await scheduler.acquire(spec('job-a'));
    const queued = scheduler.acquire(spec('job-b'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(scheduler.view()).toEqual({
      lockInUse: true,
      activeRuns: 1,
      queuedRuns: 1,
      workerBudget: 8,
      workersPerRun: 8,
    });
    scheduler.release(lease);
    scheduler.release(await queued);
    expect(scheduler.view()).toMatchObject({ lockInUse: false, activeRuns: 0, queuedRuns: 0 });
  });

  it('never grants two runs from racing requests (atomic claim under an async sink)', async () => {
    const { scheduler } = makeScheduler({ maxConcurrent: 1 });
    scheduler.start();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const sink = async (): Promise<void> => {
      await gate;
    };
    // Both callers pass the budget check before either queued frame settles.
    const first = scheduler.acquire(spec('job-a'), sink);
    const second = scheduler.acquire(spec('job-b'), sink);
    open();
    const firstLease = await first;
    let secondGranted = false;
    void second.then(() => {
      secondGranted = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(scheduler.activeCount()).toBe(1);
    expect(secondGranted).toBe(false);
    scheduler.release(firstLease);
    const secondLease = await second;
    scheduler.release(secondLease);
    expect(scheduler.activeCount()).toBe(0);
  });

  it('refuses a grant that raced dispose while the queued frame was in flight', async () => {
    const { scheduler } = makeScheduler();
    scheduler.start();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let entered!: () => void;
    const enteredGate = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = scheduler.acquire(spec('job-race'), async () => {
      entered();
      await gate;
    });
    await enteredGate;
    await scheduler.dispose();
    open();
    await expect(pending).rejects.toBeInstanceOf(VerificationDisposedError);
    expect(scheduler.activeCount()).toBe(0);
  });

  it('reentrant shutdown after native child spawn cannot mislabel a missing started frame as no-start', async () => {
    const repo = makeRepo(); const records: VerificationRecord[] = [];
    let disposal: Promise<void> | null = null;
    const scheduler = new VerificationScheduler({ storageDir: join(tempDir(), 'verify'),
      limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 1000, runTimeoutMs: 5000 },
      record: (record) => records.push(record),
      onSpawn: () => { disposal = scheduler.dispose(); }, disposeGraceMs: 1000,
    });
    const outcome = await scheduler.submit(repoSpec(repo, 'spawned-job', { command: 'node -e "setTimeout(() => {}, 3000)"', requestId: 'spawned-before-shutdown' }));
    await disposal;
    expect(outcome.ok).toBe(false); expect(outcome.signal).toBe('SIGTERM');
    expect(records.filter((record) => record.kind === 'verification.no-start')).toEqual([]);
    expect(scheduler.attemptStatus({ requestId: 'spawned-before-shutdown' })).toMatchObject({ state: 'completed', started: true, runId: outcome.runId });
  });

  it('shutdown durably settles a queued original run as no-start across restart, without executing or losing its identity', async () => {
    const { scheduler, records, storageDir } = makeScheduler(); scheduler.start();
    const holder = await scheduler.acquire(spec('independent-holder'));
    const requestId = 'shutdown-never-started-request';
    const input = { ...spec('queued-job', 'node -e "process.exit(99)"'), requestId };
    const frames: VerificationProgress[] = [];
    let queued!: () => void; const queuedBoundary = new Promise<void>((resolve) => { queued = resolve; });
    const pending = scheduler.submit(input, (frame) => { frames.push(frame); if (frame.type === 'queued') queued(); });
    const rejected = expect(pending).rejects.toBeInstanceOf(VerificationDisposedError);
    await queuedBoundary;
    const requested = records.find((record) => record.kind === 'verification.requested')!;
    expect(frames[0]?.type).toBe('queued');
    await scheduler.dispose(); await rejected;
    const noStart = records.filter((record) => record.kind === 'verification.no-start');
    expect(noStart).toHaveLength(1); expect(noStart[0]?.payload).toMatchObject({ run_id: requested.payload['run_id'], request_ids: [requestId], started: false });
    expect(frames.some((frame) => frame.type === 'started' || frame.type === 'completed')).toBe(false);
    scheduler.release(holder);
    const resumed = new VerificationScheduler({ storageDir, limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 1000, runTimeoutMs: 1000 } });
    resumed.start();
    try {
      expect(resumed.attemptStatus({ requestId })).toMatchObject({ state: 'admission-failed', runId: requested.payload['run_id'], started: false, error: { code: 'scheduler_disposed' } });
      await expect(resumed.submit(input, (frame) => { frames.push(frame); })).rejects.toBeInstanceOf(VerificationDisposedError);
      expect(resumed.inFlightCount()).toBe(0); expect(frames).toHaveLength(1);
    } finally { await resumed.dispose(); }
  });

  it('two attached queued identities retain original scheduler-disposed no-start settlement through persistent restart and independent replay', async () => {
    const dir = tempDir(); let db = new LedgerDb(dir); let ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
    ledger.addJob({ id: 'queued-job', repo: 'fixture', title: 'attached queued identities' }); ledger.setJobStatus('queued-job', 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'queued-job', payload: { work_revision: 0 } });
    const repo = makeRepo(); let spawns = 0;
    const opts = { storageDir: join(dir, 'verify'), limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 1000, runTimeoutMs: 1000 },
      onSpawn: () => { spawns += 1; }, record: (event: VerificationRecord) => {
        if (!ledger.hasJobEventWithPayloadValues(event.jobId, [event.kind], [{ key: 'run_id', value: String(event.payload['run_id']) }], 0)) ledger.appendCustomEvent(event);
      } };
    let scheduler = new VerificationScheduler(opts); scheduler.start();
    try {
      const held = await scheduler.acquire(spec('independent-holder'));
      let queued!: () => void; const boundary = new Promise<void>((resolve) => { queued = resolve; });
      const first = repoSpec(repo, 'queued-job', { requestId: 'attached-shutdown-first' });
      const second = { ...first, requestId: 'attached-shutdown-second' };
      const firstRun = scheduler.submit(first, (frame) => { if (frame.type === 'queued') queued(); });
      const firstRefused = expect(firstRun).rejects.toBeInstanceOf(VerificationDisposedError); await boundary;
      const secondRun = scheduler.submit(second); const secondRefused = expect(secondRun).rejects.toBeInstanceOf(VerificationDisposedError);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const original = ledger.latestJobEvent('queued-job', 'verification.requested')!;
      expect(scheduler.attemptStatus({ requestId: first.requestId })).toMatchObject({ runId: (original.payload as { run_id: string }).run_id, state: 'accepted', started: false });
      expect(scheduler.queuedCount()).toBe(1);
      expect(scheduler.attemptStatus({ requestId: second.requestId })).toMatchObject({ runId: (original.payload as { run_id: string }).run_id, state: 'accepted', started: false });
      await scheduler.dispose(); await Promise.all([firstRefused, secondRefused]); scheduler.release(held);
      const receipt = ledger.latestJobEvent('queued-job', 'verification.no-start')!;
      expect(receipt.payload).toMatchObject({ run_id: (original.payload as { run_id: string }).run_id, request_ids: [first.requestId, second.requestId], started: false });
      db.close(); db = new LedgerDb(dir); ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
      scheduler = new VerificationScheduler(opts); scheduler.start();
      for (const input of [first, second]) {
        expect(scheduler.attemptStatus({ requestId: input.requestId })).toMatchObject({ state: 'admission-failed', runId: (original.payload as { run_id: string }).run_id, started: false, error: { code: 'scheduler_disposed' } });
        await expect(scheduler.submit(input)).rejects.toBeInstanceOf(VerificationDisposedError);
      }
      expect(ledger.hasUnsettledVerificationRun('queued-job')).toBe(false); expect(laneIsBusy(ledger, ledger.getJob('queued-job')!)).toBe(false);
      expect(ledger.listJobEventsByKinds('queued-job', ['verification.no-start'])).toEqual([receipt]);
      expect(ledger.listJobEventsByKinds('queued-job', ['verification.started'])).toEqual([]); expect(spawns).toBe(0);
    } finally { await scheduler.dispose(); db.close(); }
  });

  async function assertNoStartRecovery(fault: 'pre-commit' | 'post-commit' | 'state-storage' | 'identity-storage', spawnFailed = false) {
    const dir = tempDir(); const db = new LedgerDb(dir); const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
    ledger.addJob({ id: 'queued-job', repo: 'fixture', title: 'queued' }); ledger.setJobStatus('queued-job', 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'queued-job', payload: { work_revision: 0 } });
    const repo = makeRepo(); const storageDir = join(dir, 'verify');
    let fail = true; let spawns = 0; const errors: string[] = [];
    const record = (event: VerificationRecord) => {
      if (event.kind === 'verification.no-start' && fail && fault === 'pre-commit') throw new Error('no-start publication refused');
      if (!ledger.hasJobEventWithPayloadValues(event.jobId, [event.kind], [{ key: 'run_id', value: String(event.payload['run_id']) }], 0)) ledger.appendCustomEvent(event);
      if (event.kind === 'verification.no-start' && fail && fault === 'post-commit') throw new Error('no-start committed then observer failed');
    };
    const opts = { storageDir, limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 1000, runTimeoutMs: 1000 }, record, onSpawn: () => { spawns += 1; }, log: (_level: unknown, message: string) => { errors.push(message); } };
    const scheduler = new VerificationScheduler(opts); scheduler.start();
    const held = spawnFailed ? null : await scheduler.acquire(spec('holder'));
    let queued!: () => void; const boundary = new Promise<void>((resolve) => { queued = resolve; });
    const input = repoSpec(repo, 'queued-job', { requestId: 'original-no-start', ...(spawnFailed ? { cwd: join(dir, 'positively-missing-cwd'), head: null } : {}) });
    const pending = scheduler.submit(input, (frame) => { if (frame.type === 'queued') queued(); });
    const rejected = spawnFailed ? expect(pending).rejects.toThrow(/ENOENT/) : expect(pending).rejects.toBeInstanceOf(VerificationDisposedError); await boundary;
    const original = ledger.latestJobEvent('queued-job', 'verification.requested')!;
    expect(ledger.hasUnsettledVerificationRun('queued-job')).toBe(true); expect(laneIsBusy(ledger, ledger.getJob('queued-job')!)).toBe(true);
    if (fault === 'state-storage') { rmSync(join(storageDir, 'scheduler.json')); mkdirSync(join(storageDir, 'scheduler.json')); }
    if (fault === 'identity-storage') mkdirSync(join(storageDir, 'requests.ndjson'));
    if (spawnFailed) await rejected;
    await scheduler.dispose(); await rejected; if (held !== null) scheduler.release(held);
    if (fault === 'pre-commit' || fault === 'identity-storage') expect(ledger.hasUnsettledVerificationRun('queued-job')).toBe(true);
    if (fault === 'state-storage') rmSync(join(storageDir, 'scheduler.json'), { recursive: true });
    if (fault === 'identity-storage') rmSync(join(storageDir, 'requests.ndjson'), { recursive: true });
    fail = false;
    const resumed = new VerificationScheduler(opts); resumed.start();
    try {
      expect(resumed.attemptStatus({ requestId: 'original-no-start' })).toMatchObject({ state: 'admission-failed', runId: (original.payload as { run_id: string }).run_id, started: false, error: { code: spawnFailed ? 'spawn_failed' : 'scheduler_disposed' } });
      expect(ledger.hasUnsettledVerificationRun('queued-job')).toBe(false); expect(laneIsBusy(ledger, ledger.getJob('queued-job')!)).toBe(false);
      if (spawnFailed) await expect(resumed.submit(input)).rejects.toThrow(/ENOENT/);
      else await expect(resumed.submit(input)).rejects.toBeInstanceOf(VerificationDisposedError);
      expect(spawns).toBe(0); expect(ledger.listJobEventsByKinds('queued-job', ['verification.no-start'])).toHaveLength(1);
      ledger.appendCustomEvent({ kind: 'verification.requested', jobId: 'queued-job', payload: { run_id: 'unrelated-open' } });
      expect(ledger.hasUnsettledVerificationRun('queued-job')).toBe(true); expect(laneIsBusy(ledger, ledger.getJob('queued-job')!)).toBe(true);
      expect(errors.length).toBeGreaterThan(0);
    } finally { await resumed.dispose(); db.close(); }
  }
  it('PR334 anonymous (request-id-less) no-start refusal survives a failed publication and restart', async () => {
    const dir = tempDir(); const db = new LedgerDb(dir); const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
    ledger.addJob({ id: 'queued-job', repo: 'fixture', title: 'queued' }); ledger.setJobStatus('queued-job', 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'queued-job', payload: { work_revision: 0 } });
    const repo = makeRepo(); const storageDir = join(dir, 'verify'); let fail = true;
    const record = (event: VerificationRecord) => {
      if (event.kind === 'verification.no-start' && fail) throw new Error('no-start publication refused');
      if (!ledger.hasJobEventWithPayloadValues(event.jobId, [event.kind], [{ key: 'run_id', value: String(event.payload['run_id']) }], 0)) ledger.appendCustomEvent(event);
    };
    const opts = { storageDir, limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 1000, runTimeoutMs: 1000 }, record, log: () => {} };
    const scheduler = new VerificationScheduler(opts); scheduler.start();
    const held = await scheduler.acquire(spec('holder'));
    let queued!: () => void; const boundary = new Promise<void>((resolve) => { queued = resolve; });
    const pending = scheduler.submit(repoSpec(repo, 'queued-job'), (frame) => { if (frame.type === 'queued') queued(); });
    const rejected = expect(pending).rejects.toBeInstanceOf(VerificationDisposedError); await boundary;
    expect(ledger.hasUnsettledVerificationRun('queued-job')).toBe(true);
    await scheduler.dispose(); await rejected; scheduler.release(held);
    expect(ledger.hasUnsettledVerificationRun('queued-job')).toBe(true);
    fail = false;
    const resumed = new VerificationScheduler(opts); resumed.start();
    try {
      expect(ledger.hasUnsettledVerificationRun('queued-job')).toBe(false);
      expect(ledger.listJobEventsByKinds('queued-job', ['verification.no-start'])).toHaveLength(1);
    } finally { await resumed.dispose(); db.close(); }
  });

  it('PR334 shutdown during terminal delivery of a childless head-change outcome keeps that outcome', async () => {
    const { scheduler, records } = makeScheduler();
    scheduler.start();
    const repo = makeRepo();
    let atCompleted!: () => void; const reached = new Promise<void>((resolve) => { atCompleted = resolve; });
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const staleHead = 'a'.repeat(40);
    const running = scheduler.submit(repoSpec(repo, 'job-head', { head: staleHead, requestId: 'pr334-head-change' }), async (frame) => {
      if (frame.type === 'completed') { atCompleted(); await gate; }
    });
    await reached;
    const disposing = scheduler.dispose();
    release();
    const outcome = await running; await disposing;
    expect(outcome.error).toMatch(/head_changed/);
    expect(records.filter((record) => record.kind === 'verification.no-start')).toEqual([]);
    expect(scheduler.attemptStatus({ requestId: 'pr334-head-change' })).toMatchObject({ state: 'completed' });
  });

  it('PR334 startup retry of a refused no-start never persists an emptied live-holder map', async () => {
    const storageDir = join(tempDir(), 'verify'); const repo = makeRepo();
    const limits = { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 1000, runTimeoutMs: 1000 };
    const records: VerificationRecord[] = [];
    const first = new VerificationScheduler({ storageDir, limits, record: (event) => { records.push(event); if (event.kind === 'verification.no-start') throw new Error('refused'); }, log: () => {} });
    first.start();
    const held = await first.acquire(spec('holder'));
    const queued = first.submit(repoSpec(repo, 'queued-job', { requestId: 'pr334-startup-holders' }), () => {});
    const refused = expect(queued).rejects.toBeInstanceOf(VerificationDisposedError);
    await new Promise((resolve) => setTimeout(resolve, 100));
    await first.dispose(); await refused; first.release(held);
    // The disposed scheduler's holder is a live orphan on disk; a restarted
    // scheduler whose publication keeps failing must not erase it.
    const persistedPath = join(storageDir, 'scheduler.json');
    const written = JSON.parse(readFileSync(persistedPath, 'utf-8')) as { slots: { run_id: string; pid: number }[] };
    written.slots = [{ run_id: held.runId, job_id: 'holder', scope: 'full', command: 'x', cwd: process.cwd(), head: null, pid: process.pid, granted_at: Date.now(), request_ids: [] } as never];
    writeFileSync(persistedPath, JSON.stringify(written));
    const writes: string[] = [];
    const resumed = new VerificationScheduler({ storageDir, limits, record: () => { writes.push(readFileSync(persistedPath, 'utf-8')); throw new Error('still refused'); }, log: () => {} });
    try {
      resumed.start();
      expect(writes.length).toBeGreaterThan(0);
      for (const snapshot of writes) expect((JSON.parse(snapshot) as { slots: unknown[] }).slots).toHaveLength(1);
    } finally { await resumed.dispose(); }
  });

  it('retries original no-start pre-commit failure on persisted restart and releases only its ledger lane fence', () => assertNoStartRecovery('pre-commit'));
  it('retries original no-start post-commit failure on persisted restart and releases only its ledger lane fence', () => assertNoStartRecovery('post-commit'));
  it('retries original no-start state-storage failure on persisted restart and releases only its ledger lane fence', () => assertNoStartRecovery('state-storage'));
  it('retries original no-start identity-storage failure on persisted restart and releases only its ledger lane fence', () => assertNoStartRecovery('identity-storage'));

  it('P41 childless spawn retries pre-commit failure with original spawn-failed identity', () => assertNoStartRecovery('pre-commit', true));
  it('P41 childless spawn retries post-commit failure with original spawn-failed identity', () => assertNoStartRecovery('post-commit', true));
  it('P41 childless spawn retries state-storage failure with original spawn-failed identity', () => assertNoStartRecovery('state-storage', true));
  it('P41 childless spawn retries identity-storage failure with original spawn-failed identity', () => assertNoStartRecovery('identity-storage', true));

  it('P41 genuine attached childless history-only restart restores exact original IDs and refuses command replay', async () => {
    const storageDir = join(tempDir(), 'verify'); const restoredDir = join(tempDir(), 'history-only'); const cwd = join(tempDir(), 'missing-original-cwd');
    const records: VerificationRecord[] = []; const frames: VerificationProgress[] = []; let spawns = 0; let release!: () => void; let observed!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; }); const queued = new Promise<void>((resolve) => { observed = resolve; });
    const limits = { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 5000, runTimeoutMs: 5000 };
    const first = new VerificationScheduler({ storageDir, limits, onSpawn: () => { spawns += 1; }, record: (record) => { records.push(record); if (record.kind === 'verification.no-start') throw new Error('original no-start publication unavailable'); } });
    const input = { jobId: 'P41-history-only', requestId: 'history-first', scope: 'full', cwd, head: null, command: 'printf forbidden-replay > replayed' };
    try {
      const a = first.submit(input, async (frame) => { frames.push(frame); if (frame.type === 'queued') { observed(); await hold; } }); const refusedA = expect(a).rejects.toThrow(/ENOENT/); await queued;
      const b = first.submit({ ...input, requestId: 'history-attached' }, (frame) => { frames.push(frame); }); const refusedB = expect(b).rejects.toThrow(/ENOENT/);
      const accepted = [first.attemptStatus({ requestId: input.requestId }), first.attemptStatus({ requestId: 'history-attached' })];
      expect(accepted[0]!.runId).toBe(accepted[1]!.runId);
      for (const status of accepted) { expect(status).toMatchObject({ started: false }); expect(status!.error).toBeUndefined(); }
      const originalObservations = structuredClone(records); release(); await Promise.all([refusedA, refusedB]); await first.dispose();
      expect(records.slice(0, originalObservations.length)).toEqual(originalObservations); expect(spawns).toBe(0); expect(frames.some((frame) => frame.type === 'started')).toBe(false);
      const original = records.find((record) => record.kind === 'verification.no-start')!;
      expect(original.payload).toMatchObject({ run_id: accepted[0]!.runId, request_ids: ['history-first', 'history-attached'], reason: 'spawn_failed', started: false, command: input.command, cwd, head: null });
      const originalBytes = readFileSync(join(storageDir, 'scheduler.json'), 'utf8');
      // A compatibility snapshot carries only genuine original refusal history.
      // Its original append-only index and accepted observations remain untouched.
      mkdirSync(restoredDir, { recursive: true }); writeFileSync(join(restoredDir, 'scheduler.json'), originalBytes); mkdirSync(cwd, { recursive: true });
      const published: VerificationRecord[] = [];
      const restored = new VerificationScheduler({ storageDir: restoredDir, limits, onSpawn: () => { spawns += 1; }, record: (record) => { published.push(record); } }); restored.start();
      try {
        expect(published.filter((record) => record.kind === 'verification.no-start')).toEqual([original]);
        for (const requestId of ['history-first', 'history-attached']) { expect(restored.attemptStatus({ requestId })).toMatchObject({ state: 'admission-failed', runId: original.payload['run_id'], started: false, error: { code: 'spawn_failed' } }); await expect(restored.submit({ ...input, requestId })).rejects.toThrow(/ENOENT/); }
        expect(spawns).toBe(0); expect(existsSync(join(cwd, 'replayed'))).toBe(false); expect(published).toEqual([original]);
        expect(readFileSync(join(storageDir, 'scheduler.json'), 'utf8')).toBe(originalBytes);
      } finally { await restored.dispose(); }
    } finally { release(); await first.dispose(); }
  });

  it('P41 attached childless identities and reentrant publication shutdown retain no-start without spawned hooks', async () => {
    const storageDir = join(tempDir(), 'verify'); const cwd = join(tempDir(), 'missing');
    let release!: () => void; let queued!: () => void; const hold = new Promise<void>((resolve) => { release = resolve; }); const observed = new Promise<void>((resolve) => { queued = resolve; });
    const records: VerificationRecord[] = []; let shutdown: Promise<void> | undefined; let spawns = 0;
    const scheduler = new VerificationScheduler({ storageDir, limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 5000, runTimeoutMs: 5000 },
      onSpawn: () => { spawns += 1; }, record: (record) => { records.push(record); if (record.kind === 'verification.no-start') shutdown = scheduler.dispose(); } });
    const input = { jobId: 'P41-attached', scope: 'full', cwd, head: null, command: 'printf never-started', requestId: 'P41-first' };
    try {
      const first = scheduler.submit(input, async (frame) => { if (frame.type === 'queued') { queued(); await hold; } }); const refusedFirst = expect(first).rejects.toThrow(/ENOENT/); await observed;
      const second = scheduler.submit({ ...input, requestId: 'P41-second' }); const refusedSecond = expect(second).rejects.toThrow(/ENOENT/);
      release(); await Promise.all([refusedFirst, refusedSecond]); await shutdown;
      expect(spawns).toBe(0); expect(records.filter((record) => record.kind === 'verification.started')).toHaveLength(0);
      const receipts = records.filter((record) => record.kind === 'verification.no-start'); expect(receipts).toHaveLength(1);
      expect(receipts[0]!.payload).toMatchObject({ request_ids: ['P41-first', 'P41-second'], started: false, reason: 'spawn_failed' });
      const reopened = new VerificationScheduler({ storageDir, limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 5000, runTimeoutMs: 5000 } });
      reopened.start();
      try { for (const requestId of ['P41-first', 'P41-second']) { expect(reopened.attemptStatus({ requestId })).toMatchObject({ started: false, error: { code: 'spawn_failed' } }); await expect(reopened.submit({ ...input, requestId })).rejects.toThrow(/ENOENT/); } }
      finally { await reopened.dispose(); }
    } finally { release(); await scheduler.dispose(); await shutdown; }
  });

  it('childless failures keep the request history within its bound, in memory and persisted; the durable index still answers every one (#363 S09-1-05)', async () => {
    const storageDir = join(tempDir(), 'verify'); const cwd = join(tempDir(), 'missing');
    const scheduler = new VerificationScheduler({ storageDir, limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 5000, runTimeoutMs: 5000 } });
    try {
      for (let index = 0; index < 70; index += 1) {
        await expect(scheduler.submit({ jobId: 'bounded-history', requestId: `no-start-${String(index)}`, scope: 'full', cwd, head: null, command: 'true' })).rejects.toThrow(/ENOENT/);
      }
      expect((scheduler as unknown as { requestHistory: Map<string, unknown> }).requestHistory.size).toBeLessThanOrEqual(64);
      const persisted = JSON.parse(readFileSync(join(storageDir, 'scheduler.json'), 'utf8')) as { attempts?: readonly unknown[] };
      expect(persisted.attempts?.length ?? 0).toBeLessThanOrEqual(64);
      // The newest is still in memory; the oldest, evicted, answers from the durable index.
      for (const requestId of ['no-start-69', 'no-start-0']) {
        expect(scheduler.attemptStatus({ requestId }), requestId).toMatchObject({ state: 'admission-failed', started: false });
      }
    } finally { await scheduler.dispose(); }
  });

  it('a no-start whose publication is still pending keeps answering and still publishes once it can, while the history stays bounded (#363 S09-1-05)', async () => {
    const storageDir = join(tempDir(), 'verify'); const cwd = join(tempDir(), 'missing');
    let holdHeld = true;
    const published: string[] = [];
    const scheduler = new VerificationScheduler({ storageDir, limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 5000, runTimeoutMs: 5000 },
      record: (record) => {
        const ids = record.kind === 'verification.no-start' ? (record.payload as { request_ids: string[] }).request_ids : [];
        if (holdHeld && ids.includes('held')) throw new Error('publication unavailable');
        published.push(...ids);
      } });
    try {
      await expect(scheduler.submit({ jobId: 'bounded-history', requestId: 'held', scope: 'full', cwd, head: null, command: 'true' })).rejects.toThrow(/ENOENT/);
      const history = (scheduler as unknown as { requestHistory: Map<string, unknown> }).requestHistory;
      for (let index = 0; index < 70; index += 1) {
        await expect(scheduler.submit({ jobId: 'bounded-history', requestId: `later-${String(index)}`, scope: 'full', cwd, head: null, command: 'true' })).rejects.toThrow(/ENOENT/);
        expect(history.size).toBeLessThanOrEqual(64);
        // Still answered while unpublished (memory or the durable index): never unknown, so never replayed.
        expect(scheduler.attemptStatus({ requestId: 'held' }), String(index)).toMatchObject({ state: 'admission-failed', started: false });
      }
      expect(published).not.toContain('held');
      holdHeld = false;
      await expect(scheduler.submit({ jobId: 'bounded-history', requestId: 'final', scope: 'full', cwd, head: null, command: 'true' })).rejects.toThrow(/ENOENT/);
      expect(published).toContain('held');
      expect(history.size).toBeLessThanOrEqual(64);
    } finally { await scheduler.dispose(); }
  });

  it('an indexed no-start still pending publication is evicted like any other, and a retry pass that publishes nothing keeps the bound (#363 S09-1-05)', async () => {
    const storageDir = join(tempDir(), 'verify'); const missing = join(tempDir(), 'missing'); const cwd = tempDir();
    const scheduler = new VerificationScheduler({ storageDir, limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 5000, runTimeoutMs: 5000 }, buildReuse: false,
      record: (record) => {
        if (record.kind === 'verification.no-start' && (record.payload as { request_ids: string[] }).request_ids.includes('held')) throw new Error('publication unavailable');
      } });
    try {
      // Durably indexed, but its publication keeps failing: it stays pending.
      await expect(scheduler.submit({ jobId: 'indexed', requestId: 'held', scope: 'full', cwd: missing, head: null, command: 'true' })).rejects.toThrow(/ENOENT/);
      const history = (scheduler as unknown as { requestHistory: Map<string, unknown> }).requestHistory;
      for (let index = 0; index < 64; index += 1) {
        await scheduler.submit({ jobId: 'indexed', requestId: `ordinary-${String(index)}`, scope: 'full', cwd, head: null, command: 'true' });
      }
      // The index answers for it, so the bound evicted it.
      expect(history.size).toBe(64);
      expect(history.has('held')).toBe(false);
      expect(scheduler.attemptStatus({ requestId: 'held' })).toMatchObject({ state: 'admission-failed', started: false, error: { code: 'spawn_failed' } });
      // Its resubmit runs a retry pass that re-derives its entry and publishes nothing; the bound still holds.
      await expect(scheduler.submit({ jobId: 'indexed', requestId: 'held', scope: 'full', cwd: missing, head: null, command: 'true' })).rejects.toThrow(/ENOENT/);
      expect(history.has('held')).toBe(true);
      expect(history.size).toBe(64);
    } finally { await scheduler.dispose(); }
  });

  it('a no-start whose durable append failed is never evicted into unknown: it answers until a retry indexes it, then the bound holds again (#363 S09-1-05)', async () => {
    const storageDir = join(tempDir(), 'verify'); const missing = join(tempDir(), 'missing'); const cwd = tempDir();
    const scheduler = new VerificationScheduler({ storageDir, limits: { maxConcurrent: 1, workerBudget: 1, lockWaitTimeoutMs: 5000, runTimeoutMs: 5000 }, buildReuse: false, record: () => undefined });
    const requestLog = join(storageDir, 'requests.ndjson');
    try {
      scheduler.start();
      // The durable identity log cannot be written: the no-start stays pending, unindexed.
      mkdirSync(requestLog);
      await expect(scheduler.submit({ jobId: 'unindexed', requestId: 'held', scope: 'full', cwd: missing, head: null, command: 'true' })).rejects.toThrow(/ENOENT/);
      const history = (scheduler as unknown as { requestHistory: Map<string, unknown> }).requestHistory;
      // More ordinary settles than the bound holds; each bounds the history.
      for (let index = 0; index < 70; index += 1) {
        const outcome = await scheduler.submit({ jobId: 'unindexed', requestId: `ordinary-${String(index)}`, scope: 'full', cwd, head: null, command: 'true' });
        expect(outcome.exitCode).toBe(0);
        expect(scheduler.attemptStatus({ requestId: 'held' }), String(index)).toMatchObject({ state: 'admission-failed', started: false, error: { code: 'spawn_failed' } });
      }
      expect(history.size).toBe(64);
      expect(history.has('held')).toBe(true);
      // Once the log is writable again, the next retry indexes it and the bound evicts it like any other.
      rmSync(requestLog, { recursive: true });
      await expect(scheduler.submit({ jobId: 'unindexed', requestId: 'held', scope: 'full', cwd: missing, head: null, command: 'true' })).rejects.toThrow(/ENOENT/);
      expect(history.size).toBe(64);
      await scheduler.submit({ jobId: 'unindexed', requestId: 'ordinary-last', scope: 'full', cwd, head: null, command: 'true' });
      expect(history.size).toBe(64);
      expect(history.has('held')).toBe(false);
      expect(scheduler.attemptStatus({ requestId: 'held' })).toMatchObject({ state: 'admission-failed', started: false, error: { code: 'spawn_failed' } });
    } finally { await scheduler.dispose(); }
  });

  it('rejects a queued request parked on its queued frame when dispose runs', async () => {
    const { scheduler } = makeScheduler({ maxConcurrent: 1 });
    scheduler.start();
    await scheduler.acquire(spec('job-holder'));
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let entered!: () => void;
    const enteredGate = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const pending = scheduler.acquire(spec('job-waiter'), async () => {
      entered();
      await gate;
    });
    await enteredGate;
    await scheduler.dispose();
    open();
    await expect(pending).rejects.toBeInstanceOf(VerificationDisposedError);
    expect(scheduler.activeCount()).toBe(0);
  });

  it('fails a queued request LOUD when the lock wait times out, and records it', async () => {
    // Issue #537: the wait is the LATER of the lock-wait floor and the bound of
    // the holder ahead. This holder never starts a run clock, so its bound is
    // the stale cap (2 × 50 ms = 100 ms) and the 120 ms floor is what binds.
    const { scheduler, records } = makeScheduler({ lockWaitTimeoutMs: 120, runTimeoutMs: 50 });
    scheduler.start();
    const held = await scheduler.acquire(spec('job-holder'));
    const started = Date.now();
    await expect(scheduler.acquire(spec('job-waiter'))).rejects.toBeInstanceOf(VerificationLockTimeoutError);
    expect(Date.now() - started).toBeLessThan(3_000);
    const timeout = records.find((record) => record.kind === 'verification.lock-timeout');
    expect(timeout).toBeDefined();
    expect(timeout?.jobId).toBe('job-waiter');
    expect(timeout?.payload['wait_ms']).toBeGreaterThanOrEqual(100);
    expect(scheduler.queuedCount()).toBe(0);
    scheduler.release(held);
  });

  // Issue #537: a queued request's deadline is derived from the bounds of the
  // slots ahead of it, never shorter than the `lock_wait_timeout_ms` floor.
  // These three cases hold the whole queue on the lease primitives only
  // (acquire/release), so no child process ever needs a real clock.
  it('A1 (#537): a queued request behind a bound longer than the floor is never timed out at the floor, and is granted when the holder releases', async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, records } = makeScheduler({
        maxConcurrent: 1,
        lockWaitTimeoutMs: 900_000,
        // A 20 minute bound: the stale cap a clockless holder is judged by.
        staleMaxAgeMs: 1_200_000,
        sweepIntervalMs: 1_200_000,
      });
      scheduler.start();
      const held = await scheduler.acquire(spec('job-holder'));
      const settled: Promise<SettledLease> = scheduler.acquire(spec('job-waiter')).then(
        (lease): SettledLease => ({ lease }),
        (error: unknown): SettledLease => ({ error }),
      );
      await flush();
      expect(scheduler.queuedCount()).toBe(1);
      // The old fixed timer gave up exactly here, 900 s after queueing.
      await vi.advanceTimersByTimeAsync(900_000);
      expect(scheduler.queuedCount()).toBe(1);
      expect(records.some((record) => record.kind === 'verification.lock-timeout')).toBe(false);
      // Still inside the holder's own 20 minute bound.
      await vi.advanceTimersByTimeAsync(299_000);
      expect(records.some((record) => record.kind === 'verification.lock-timeout')).toBe(false);
      scheduler.release(held);
      const result = await settled;
      expect(result.error).toBeUndefined();
      expect(result.lease).toMatchObject({ jobId: 'job-waiter' });
      if (result.lease !== undefined) scheduler.release(result.lease);
    } finally {
      vi.useRealTimers();
    }
  });

  it('A2 (#537): a grant and a started run clock each re-derive the queued deadline past the old one, and the request is still granted', async () => {
    // Timeline, in fake milliseconds from the instant the waiter queues:
    // holder A is clockless, so its bound is the stale cap (600 s). The waiter
    // sits behind A AND behind B, so its queue-time deadline is the 900 s
    // floor. A releases at 500 s and B is granted there, but B is held in
    // `beforeSpawn` until 900 s: its clockless bound (grantedAt + 600 s =
    // 1 100 s) is the only bound the grant can re-arm the waiter to. B's run
    // clock then starts at 900 s and replaces that bound with 900 s + 900 s
    // (run) + 100 ms (grace) + 5 s (drain) = 1 805.1 s. So the waiter outlives
    // BOTH deadlines it would have kept without the re-arm — the floor at
    // 900 s and B's clockless bound at 1 100 s — and is granted at 1 300 s.
    vi.useFakeTimers();
    let aheadPid: number | null = null;
    const reapAhead = (): void => {
      if (aheadPid === null) return;
      try {
        process.kill(-aheadPid, 'SIGKILL');
      } catch { /* already gone */ }
    };
    try {
      const { scheduler, records } = makeScheduler({
        maxConcurrent: 1,
        lockWaitTimeoutMs: 900_000,
        runTimeoutMs: 900_000,
        staleMaxAgeMs: 600_000,
        // Held above the whole wait: only the waiters' own timers may fire.
        sweepIntervalMs: 2_000_000,
      });
      scheduler.start();
      const queuedAt = Date.now();
      const holder = await scheduler.acquire(spec('job-holder'));
      // B is admitted to its slot at 500 s but its clock starts only when this
      // gate opens: the seam that keeps the granted-but-clockless window.
      let openGate!: () => void;
      const gate = new Promise<void>((resolve) => { openGate = resolve; });
      let clockStarted!: () => void;
      const startedClock = new Promise<void>((resolve) => { clockStarted = resolve; });
      const aheadFrames: VerificationProgress[] = [];
      const ahead = scheduler.run(spec('job-ahead', 'sleep 600'), (frame) => {
        aheadFrames.push(frame);
        if (frame.type === 'started') {
          // The started receipt is recorded before this sink runs: it names the
          // pid whose group ends the run, so a failing assertion still reaps it.
          aheadPid = records.find((record) => record.kind === 'verification.started' && record.jobId === 'job-ahead')
            ?.payload['pid'] as number;
          clockStarted();
        }
      }, { beforeSpawn: () => gate }).then((outcome) => outcome, (error: unknown) => error);
      await flush();
      const frames: VerificationProgress[] = [];
      const waiting = scheduler.run(spec('job-waiter'), (frame) => { frames.push(frame); }).then(
        (outcome) => outcome,
        (error: unknown) => error,
      );
      await flush();
      expect(scheduler.queuedCount()).toBe(2);
      // FIFO: job-ahead queued first, the waiter behind it.
      expect(frames[0]).toMatchObject({ type: 'queued', position: 2 });
      await vi.advanceTimersByTimeAsync(500_000);
      scheduler.release(holder);
      await flush();
      expect(scheduler.activeCount()).toBe(1);
      expect(scheduler.queuedCount()).toBe(1);
      // The 900 s floor the waiter queued with is reached exactly here: only
      // the re-arm at B's grant (deadline 500 s + 600 s) keeps it queued.
      await vi.advanceTimersByTimeAsync(400_000);
      expect(Date.now() - queuedAt).toBe(900_000);
      expect(scheduler.queuedCount()).toBe(1);
      // B's run clock starts at 900 s: the bound it derives replaces the
      // clockless one, re-arming the waiter to 1 805.1 s.
      openGate();
      await startedClock;
      expect(aheadFrames.find((frame) => frame.type === 'started')).toMatchObject({ queuedMs: 900_000 });
      // B's clockless bound (1 100 s) is reached exactly here: only the
      // started clock's own bound keeps the waiter queued.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(Date.now() - queuedAt).toBe(1_100_000);
      expect(scheduler.queuedCount()).toBe(1);
      expect(records.some((record) => record.kind === 'verification.lock-timeout')).toBe(false);
      // Still inside the bound of the run ahead.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(Date.now() - queuedAt).toBe(1_300_000);
      expect(scheduler.queuedCount()).toBe(1);
      // B ends: its slot releases and the waiter is granted 1 300 s after it
      // queued — past both deadlines it would have kept without the re-arm.
      reapAhead();
      expect(await ahead).toMatchObject({ jobId: 'job-ahead', ok: false });
      aheadPid = null; // the group is proven gone: nothing is left to reap
      expect(await waiting).toMatchObject({ jobId: 'job-waiter', ok: true });
      // The exact wait the re-armed deadline bought, not merely a longer one.
      expect(frames.find((frame) => frame.type === 'started')).toMatchObject({ queuedMs: 1_300_000 });
      expect(records.some((record) => record.kind === 'verification.lock-timeout')).toBe(false);
    } finally {
      reapAhead();
      vi.useRealTimers();
    }
  });

  it('A3 (#537): the lock-wait floor still binds when the holder\'s own bound is shorter, with the same error and record', async () => {
    // Real timers, the shape of the case above: the holder's stale bound is
    // 2 × 100 ms = 200 ms, so the 400 ms floor is the later of the two and the
    // request still fails LOUD at that floor.
    const { scheduler, records } = makeScheduler({ maxConcurrent: 1, lockWaitTimeoutMs: 400, runTimeoutMs: 100 });
    scheduler.start();
    const held = await scheduler.acquire(spec('job-holder'));
    const started = Date.now();
    const timedOut = await scheduler.acquire(spec('job-waiter')).catch((error: unknown) => error);
    expect(timedOut).toBeInstanceOf(VerificationLockTimeoutError);
    expect(Date.now() - started).toBeGreaterThanOrEqual(350);
    const record = records.find((entry) => entry.kind === 'verification.lock-timeout');
    expect(record?.jobId).toBe('job-waiter');
    expect(record?.payload).toMatchObject({ active: 1, queued: 0 });
    expect(record?.payload['wait_ms']).toBeGreaterThanOrEqual(350);
    expect(scheduler.queuedCount()).toBe(0);
    scheduler.release(held);
  });

  // Issue #537 (reserved slot): a configured `longScopes` class caps at
  // `concurrencyLimit - 1` while every other scope keeps the whole limit, so
  // a short scope is never starved by a long `full`. Deterministic: the class
  // seams are the lease primitives, no child process and no wall clock.
  it('a short scope is admitted beside a long holder at max_concurrent 2', async () => {
    const { scheduler } = makeScheduler({ maxConcurrent: 2, workerBudget: 8, longScopes: ['full'] });
    scheduler.start();
    const held = await scheduler.acquire(spec('job-long'));
    expect(scheduler.activeCount()).toBe(1);
    const short = await scheduler.acquire(scopedSpec('job-short', 'gc-519-focused'));
    expect(scheduler.activeCount()).toBe(2);
    expect(scheduler.queuedCount()).toBe(0);
    scheduler.release(short);
    scheduler.release(held);
  });

  it('a second long scope takes the idle reserved slot beside a long holder at max_concurrent 2 (#637 ruling)', async () => {
    const { scheduler } = makeScheduler({
      maxConcurrent: 2,
      workerBudget: 8,
      longScopes: ['full', 'typecheck'],
    });
    scheduler.start();
    const held = await scheduler.acquire(spec('job-full'));
    // No short scope is queued, so the reserved slot is lent instead of idling
    // (owner ruling 2026-11-29, #637): the second long runs at once.
    const second = await scheduler.acquire(scopedSpec('job-typecheck', 'typecheck'));
    expect(second).toMatchObject({ jobId: 'job-typecheck' });
    expect(scheduler.activeCount()).toBe(2);
    expect(scheduler.queuedCount()).toBe(0);
    scheduler.release(second);
    scheduler.release(held);
  });

  it('a long scope takes the idle reserved slot beside a short holder, and a later short waits for the next free slot (#637 ruling)', async () => {
    const { scheduler } = makeScheduler({ maxConcurrent: 2, workerBudget: 8, longScopes: ['full'] });
    scheduler.start();
    const shortA = await scheduler.acquire(scopedSpec('job-short-a', 'focused'));
    // Before the ruling the long waited here while the free slot sat idle.
    const long = await scheduler.acquire(spec('job-long'));
    expect(scheduler.activeCount()).toBe(2);
    expect(scheduler.queuedCount()).toBe(0);
    // The cost the ruling accepts: a short arriving now waits for a slot.
    const settled: Promise<SettledLease> = scheduler.acquire(scopedSpec('job-short-b', 'static')).then(
      (lease): SettledLease => ({ lease }),
      (error: unknown): SettledLease => ({ error }),
    );
    await flush();
    expect(scheduler.queuedCount()).toBe(1);
    scheduler.release(shortA);
    const result = await settled;
    expect(result.error).toBeUndefined();
    expect(result.lease).toMatchObject({ jobId: 'job-short-b' });
    if (result.lease !== undefined) scheduler.release(result.lease);
    scheduler.release(long);
  });

  it('a queued short beats a queued long for a freed slot, and the long takes the next one once no short is queued', async () => {
    // The reservation still holds where it matters: while a short scope waits,
    // a freed slot goes to it and never to the long ahead of it. Once no short
    // is queued, the long takes the next free slot beside the remaining short
    // holder instead of waiting for the box to empty (#637 ruling).
    const { scheduler } = makeScheduler({ maxConcurrent: 2, workerBudget: 8, longScopes: ['full'] });
    scheduler.start();
    const shortA = await scheduler.acquire(scopedSpec('job-short-a', 'focused'));
    const shortB = await scheduler.acquire(scopedSpec('job-short-b', 'focused'));
    let longGranted = false;
    const settled: Promise<SettledLease> = scheduler.acquire(spec('job-long')).then(
      (lease): SettledLease => {
        longGranted = true;
        return { lease };
      },
      (error: unknown): SettledLease => ({ error }),
    );
    const shortC: Promise<SettledLease> = scheduler.acquire(scopedSpec('job-short-c', 'focused')).then(
      (lease): SettledLease => ({ lease }),
      (error: unknown): SettledLease => ({ error }),
    );
    const shortD: Promise<SettledLease> = scheduler.acquire(scopedSpec('job-short-d', 'focused')).then(
      (lease): SettledLease => ({ lease }),
      (error: unknown): SettledLease => ({ error }),
    );
    await flush();
    expect(scheduler.queuedCount()).toBe(3);
    scheduler.release(shortA);
    await flush();
    // The free slot went to the queued short, not to the long ahead of it.
    expect(longGranted).toBe(false);
    expect(scheduler.queuedCount()).toBe(2);
    const grantedC = await shortC;
    expect(grantedC.error).toBeUndefined();
    scheduler.release(shortB);
    await flush();
    expect(longGranted).toBe(false);
    const grantedD = await shortD;
    expect(grantedD.error).toBeUndefined();
    if (grantedC.lease !== undefined) scheduler.release(grantedC.lease);
    // No short is queued any more: the long takes the slot beside D at once.
    const result = await settled;
    expect(result.error).toBeUndefined();
    expect(result.lease).toMatchObject({ jobId: 'job-long' });
    expect(scheduler.activeCount()).toBe(2);
    expect(scheduler.queuedCount()).toBe(0);
    if (grantedD.lease !== undefined) scheduler.release(grantedD.lease);
    if (result.lease !== undefined) scheduler.release(result.lease);
  });

  it('a queued short scope is admitted past a head-of-line long scope that does not fit', async () => {
    const { scheduler } = makeScheduler({ maxConcurrent: 2, workerBudget: 8, longScopes: ['full'] });
    scheduler.start();
    const shortA = await scheduler.acquire(scopedSpec('job-short-a', 'focused'));
    const shortB = await scheduler.acquire(scopedSpec('job-short-b', 'focused'));
    const longFrames: VerificationProgress[] = [];
    const shortFrames: VerificationProgress[] = [];
    const long: Promise<SettledLease> = scheduler
      .acquire(spec('job-long'), (frame) => { longFrames.push(frame); })
      .then((lease): SettledLease => ({ lease }), (error: unknown): SettledLease => ({ error }));
    const shortC: Promise<SettledLease> = scheduler
      .acquire(scopedSpec('job-short-c', 'focused'), (frame) => { shortFrames.push(frame); })
      .then((lease): SettledLease => ({ lease }), (error: unknown): SettledLease => ({ error }));
    await flush();
    expect(scheduler.queuedCount()).toBe(2);
    // FIFO order is unchanged: the long queued first, the short behind it.
    expect(longFrames[0]).toMatchObject({ type: 'queued', position: 1 });
    expect(shortFrames[0]).toMatchObject({ type: 'queued', position: 2 });
    scheduler.release(shortA);
    await flush();
    // The order-preserving skip: the short behind the long is granted while
    // the reserved slot is still a queued short's.
    expect(scheduler.queuedCount()).toBe(1);
    expect(scheduler.activeCount()).toBe(2);
    const grantedShort = await shortC;
    expect(grantedShort.error).toBeUndefined();
    expect(grantedShort.lease).toMatchObject({ jobId: 'job-short-c' });
    scheduler.release(shortB);
    // No short is queued now: the long takes the freed slot beside C (#637 ruling).
    const grantedLong = await long;
    expect(grantedLong.error).toBeUndefined();
    expect(grantedLong.lease).toMatchObject({ jobId: 'job-long' });
    expect(scheduler.activeCount()).toBe(2);
    if (grantedShort.lease !== undefined) scheduler.release(grantedShort.lease);
    if (grantedLong.lease !== undefined) scheduler.release(grantedLong.lease);
  });

  it('cancels a queued run whose lane moved past the head it was requested for, before it spawns (#637)', async () => {
    const requested = 'a'.repeat(40);
    const heads = new Map<string, string | null>([[process.cwd(), requested]]);
    const reads: string[] = [];
    const { scheduler, records } = makeScheduler({
      maxConcurrent: 1,
      sweepIntervalMs: 2_000_000,
      readLaneHead: (cwd) => { reads.push(cwd); return heads.get(cwd) ?? null; },
    });
    scheduler.start();
    const held = await scheduler.acquire(spec('job-holder'));
    const stale = scheduler.submit(headedSpec('job-lane', requested, undefined, 'req-stale'))
      .then((outcome) => ({ outcome }), (error: unknown) => ({ error }));
    // A run that names no head (`head: null`) is never judged by the sweep.
    const unheaded = scheduler.submit({ ...spec('job-unheaded'), head: null, requestId: 'req-unheaded' })
      .then((outcome) => ({ outcome }), (error: unknown) => ({ error }));
    await flush();
    expect(scheduler.queuedCount()).toBe(2);
    // The lane still sits at the requested head, or its HEAD cannot be read: nothing is superseded.
    expect(scheduler.supersedeStaleWaiters()).toEqual([]);
    // One HEAD read per checkout per pass (the head-less run is never read for).
    expect(reads).toHaveLength(1);
    heads.set(process.cwd(), null);
    expect(scheduler.supersedeStaleWaiters()).toEqual([]);
    expect(reads).toHaveLength(2);
    expect(scheduler.queuedCount()).toBe(2);
    // The lane moved on: the run queued for the old head is cancelled before any spawn.
    heads.set(process.cwd(), 'c'.repeat(40));
    const superseded = scheduler.supersedeStaleWaiters();
    expect(superseded).toHaveLength(1);
    const result = await stale;
    expect('error' in result ? (result.error as Error).name : 'outcome').toBe('VerificationCancelledError');
    expect('error' in result ? (result.error as Error).message : '').toContain('head superseded: queued for aaaaaaaaaaaa, the lane is now at cccccccccccc');
    const cancelled = records.filter((record) => record.kind === 'verification.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]).toMatchObject({ jobId: 'job-lane', payload: { run_id: superseded[0], started: false, process_group_gone: true, by: 'gru-command', head: requested } });
    expect(records.some((record) => record.kind === 'verification.started' && record.payload['run_id'] === superseded[0])).toBe(false);
    // A typed, retryable admission failure — never evidence about the suite.
    expect(scheduler.attemptStatus({ requestId: 'req-stale' })).toMatchObject({ state: 'admission-failed', started: false, error: { code: 'verification_cancelled' } });
    expect(reads).toEqual([process.cwd(), process.cwd(), process.cwd()]);
    expect(scheduler.queuedCount()).toBe(1);
    scheduler.release(held);
    const ran = await unheaded;
    expect('outcome' in ran ? ran.outcome.ok : ran.error).toBe(true);
    // Settled runs are not judged again.
    expect(scheduler.supersedeStaleWaiters()).toEqual([]);
  });

  it('the stale sweep supersedes queued runs on its own, judges only full heads, and reads a real checkout (#637)', async () => {
    const repo = makeFixtureRepo('verify-scheduler-head');
    repos.push(repo);
    const head = readCheckoutHead(repo.path);
    expect(head).toMatch(/^[0-9a-f]{40}$/);
    expect(readCheckoutHead(tempDir())).toBeNull();
    let laneHead: string | null = 'a'.repeat(40);
    const { scheduler, records } = makeScheduler({ maxConcurrent: 1, sweepIntervalMs: 20, readLaneHead: () => laneHead });
    scheduler.start();
    try {
      const held = await scheduler.acquire(spec('job-holder'));
      const full = scheduler.submit(headedSpec('job-full-head', 'a'.repeat(40), undefined, 'req-full'))
        .then((outcome) => ({ outcome }), (error: unknown) => ({ error }));
      // An abbreviated head is never compared: it would read as moved on every sweep.
      const short = scheduler.submit(headedSpec('job-short-head', 'aaaaaaa', undefined, 'req-short'))
        .then((outcome) => ({ outcome }), (error: unknown) => ({ error }));
      await flush();
      expect(scheduler.queuedCount()).toBe(2);
      laneHead = 'c'.repeat(40);
      // No direct call: the sweep timer runs it.
      await waitFor(() => records.some((record) => record.kind === 'verification.cancelled'));
      expect('error' in (await full)).toBe(true);
      expect(records.filter((record) => record.kind === 'verification.cancelled').map((record) => record.jobId)).toEqual(['job-full-head']);
      expect(scheduler.queuedCount()).toBe(1);
      scheduler.release(held);
      await short;
    } finally { await scheduler.dispose(); }
  });

  it('instance 3 (#637): a queued run for a superseded head stops withholding the lane\'s revision continuation, with no restart', async () => {
    const db = new LedgerDb(tempDir());
    try {
      const ledger = new LedgerApi(db.handle, { bus: new EventBus() });
      const jobId = 'gc-card-withdrawal';
      ledger.addJob({ id: jobId, repo: 'r', title: 't', briefing: 'Goal: withdraw a card.' });
      ledger.setJobStatus(jobId, 'working');
      const requested = '0'.repeat(39) + 'b'; // the head the full run was queued for
      const delivered = 'b4e7edd6'.padEnd(40, '0'); // the head the lane delivered since
      ledger.appendCustomEvent({ kind: 'job.delivered', jobId, payload: { sha: delivered } });
      ledger.setJobPr(jobId, 'https://github.com/acme/fixture/pull/631');
      ledger.setJobStatus(jobId, 'in-review');
      expect(ledger.addJobAmendment({ jobId, body: 'Pin the withdrawal race.', supersedes: [], approval: { by: 'gru', reference: 'j-1432' },
        expectedContractSha256: ledger.effectiveContract(jobId)!.contractSha256, effect: 'material' }).status).toBe('accepted');
      let laneHead = requested;
      const records: VerificationRecord[] = [];
      const scheduler = new VerificationScheduler({
        storageDir: join(tempDir(), 'verify'),
        limits: { maxConcurrent: 1, workerBudget: 4, lockWaitTimeoutMs: 5_000, runTimeoutMs: 20_000 },
        record: (record) => { records.push(record); ledger.appendCustomEvent({ kind: record.kind, jobId: record.jobId, payload: record.payload }); },
        sweepIntervalMs: 2_000_000,
        readLaneHead: () => laneHead,
      });
      scheduler.start();
      try {
        const digest = () => computeSilasDigest({ ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep' });
        const busy = await scheduler.acquire(spec('job-other'));
        const queued = scheduler.submit(headedSpec(jobId, requested, undefined, 'gc-card-withdrawal-full-final'))
          .then((outcome) => ({ outcome }), (error: unknown) => ({ error }));
        await flush();
        // The queued, never-started run owns the lane: the continuation is withheld.
        expect(ledger.hasUnsettledVerificationRun(jobId)).toBe(true);
        expect((await digest()).revisionContinuations).toEqual([]);
        laneHead = delivered;
        expect(scheduler.supersedeStaleWaiters()).toHaveLength(1);
        expect('error' in (await queued)).toBe(true);
        // The run settled before it ever spawned, and the continuation is owed now.
        expect(records.map((record) => record.kind)).toEqual(['verification.requested', 'verification.cancelled']);
        expect(ledger.hasUnsettledVerificationRun(jobId)).toBe(false);
        expect((await digest()).revisionContinuations).toEqual([
          { jobId, repo: 'r', requiredRevision: 1, deliveredRevision: 0, pendingVersions: [1] },
        ]);
        scheduler.release(busy);
      } finally { await scheduler.dispose(); }
    } finally { db.close(); }
  });

  it('admits a long scope at max_concurrent 1: the reservation is inert and never a permanent zero-slot class', async () => {
    const { scheduler } = makeScheduler({ maxConcurrent: 1, workerBudget: 4, longScopes: ['full'] });
    scheduler.start();
    const held = await scheduler.acquire(spec('job-long'));
    expect(scheduler.activeCount()).toBe(1);
    // One slot, one holder: a short scope still waits for the whole run, and
    // the long class is admitted when the slot frees (the clamp, not a deadlock).
    const settled: Promise<SettledLease> = scheduler.acquire(scopedSpec('job-short', 'focused')).then(
      (lease): SettledLease => ({ lease }),
      (error: unknown): SettledLease => ({ error }),
    );
    await flush();
    expect(scheduler.queuedCount()).toBe(1);
    scheduler.release(held);
    const result = await settled;
    expect(result.error).toBeUndefined();
    if (result.lease !== undefined) scheduler.release(result.lease);
    const again = await scheduler.acquire(spec('job-long-2'));
    expect(again).toMatchObject({ jobId: 'job-long-2' });
    scheduler.release(again);
  });

  it('admits a long scope when the worker budget clamps the effective concurrency to 1', async () => {
    // `max_concurrent = 4` but one worker's budget: concurrencyLimit is 1, so
    // the reservation has no slot to withhold and changes nothing.
    const { scheduler } = makeScheduler({ maxConcurrent: 4, workerBudget: 1, longScopes: ['full'] });
    scheduler.start();
    expect(scheduler.concurrencyLimit).toBe(1);
    expect(scheduler.workersPerRun).toBe(1);
    const held = await scheduler.acquire(spec('job-long'));
    expect(scheduler.activeCount()).toBe(1);
    scheduler.release(held);
    const next = await scheduler.acquire(spec('job-long-2'));
    scheduler.release(next);
  });

  it('leaves workersPerRun and the concurrency limit unchanged when a long class is reserved', () => {
    const reserved = makeScheduler({ maxConcurrent: 2, workerBudget: 8, longScopes: ['full'] }).scheduler;
    const plain = makeScheduler({ maxConcurrent: 2, workerBudget: 8 }).scheduler;
    expect(reserved.concurrencyLimit).toBe(plain.concurrencyLimit);
    expect(reserved.workersPerRun).toBe(plain.workersPerRun);
    expect(reserved.workersPerRun).toBe(4);
  });

  it('keeps the queued frame limit at the effective concurrency for a waiting long scope', async () => {
    // The reservation narrows no frame field: `limit` stays the scheduler's
    // effective concurrency, `active` the slots in use, and `position` the
    // queue index — a client's queue reading keeps its meaning.
    const { scheduler } = makeScheduler({ maxConcurrent: 2, workerBudget: 8, longScopes: ['full'] });
    scheduler.start();
    const shortA = await scheduler.acquire(scopedSpec('job-short-a', 'focused'));
    const shortB = await scheduler.acquire(scopedSpec('job-short-b', 'focused'));
    const frames: VerificationProgress[] = [];
    const settled: Promise<SettledLease> = scheduler.acquire(spec('job-long'), (frame) => { frames.push(frame); }).then(
      (lease): SettledLease => ({ lease }),
      (error: unknown): SettledLease => ({ error }),
    );
    await flush();
    expect(frames[0]).toMatchObject({ type: 'queued', position: 1, active: 2, limit: 2 });
    scheduler.release(shortA);
    const result = await settled;
    expect(result.error).toBeUndefined();
    if (result.lease !== undefined) scheduler.release(result.lease);
    scheduler.release(shortB);
  });

  it('a long scope queued behind two short holders keeps its derived wait and takes the first freed slot (#637 ruling)', async () => {
    // Timeline in fake milliseconds: two short holders bound the queue at
    // 600 s. The long waits past the 60 s lock-wait floor without being failed
    // there, and the moment one short releases (no short queued) the long is
    // granted the freed slot beside the other — never idling until both end.
    vi.useFakeTimers();
    try {
      const { scheduler, records } = makeScheduler({
        maxConcurrent: 2,
        workerBudget: 8,
        longScopes: ['full'],
        lockWaitTimeoutMs: 60_000,
        staleMaxAgeMs: 600_000,
        sweepIntervalMs: 2_000_000,
      });
      scheduler.start();
      const shortA = await scheduler.acquire(scopedSpec('job-short-a', 'focused'));
      const shortB = await scheduler.acquire(scopedSpec('job-short-b', 'focused'));
      const settled: Promise<SettledLease> = scheduler.acquire(spec('job-long')).then(
        (lease): SettledLease => ({ lease }),
        (error: unknown): SettledLease => ({ error }),
      );
      await flush();
      expect(scheduler.queuedCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(500_000);
      expect(scheduler.queuedCount()).toBe(1);
      expect(records.some((record) => record.kind === 'verification.lock-timeout')).toBe(false);
      scheduler.release(shortA);
      const result = await settled;
      expect(result.error).toBeUndefined();
      expect(result.lease).toMatchObject({ jobId: 'job-long' });
      expect(scheduler.activeCount()).toBe(2);
      if (result.lease !== undefined) scheduler.release(result.lease);
      scheduler.release(shortB);
    } finally {
      vi.useRealTimers();
    }
  });

  it('derives a queued wait from every restored holder, past the effective concurrency (over-limit restore)', async () => {
    // Two holders were persisted under a larger `max_concurrent`; this process
    // runs at 1. The waiter may have to outlast the LATER of them, so its
    // deadline is not "the first `concurrencyLimit` slots' bound" (which would
    // fail it at the first holder's 100 s). It still fails LOUD at its own
    // bound, so the widened deadline is proven, not merely longer.
    vi.useFakeTimers();
    try {
      const { scheduler, records, storageDir } = makeScheduler({
        maxConcurrent: 1,
        workerBudget: 4,
        longScopes: ['full'],
        lockWaitTimeoutMs: 60_000,
        staleMaxAgeMs: 600_000,
        sweepIntervalMs: 2_000_000,
      });
      const grantedAt = Date.now();
      mkdirSync(storageDir, { recursive: true });
      writeFileSync(
        join(storageDir, 'scheduler.json'),
        `${JSON.stringify({
          version: 1,
          slots: [
            { run_id: 'restored-early', pid: process.pid, job_id: 'job-early', scope: 'focused', command: 'npm test', cwd: '/tmp', granted_at: grantedAt - 500_000 },
            { run_id: 'restored-late', pid: process.pid, job_id: 'job-late', scope: 'focused', command: 'npm test', cwd: '/tmp', granted_at: grantedAt },
          ],
        })}\n`,
      );
      scheduler.start();
      expect(scheduler.activeCount()).toBe(2);
      const settled: Promise<SettledLease> = scheduler.acquire(spec('job-long')).then(
        (lease): SettledLease => ({ lease }),
        (error: unknown): SettledLease => ({ error }),
      );
      await flush();
      expect(scheduler.queuedCount()).toBe(1);
      // Past the early holder's bound: the later one still bounds the wait.
      await vi.advanceTimersByTimeAsync(200_000);
      expect(scheduler.queuedCount()).toBe(1);
      expect(records.some((record) => record.kind === 'verification.lock-timeout')).toBe(false);
      // The later holder's bound is where the wait gives up, out loud.
      await vi.advanceTimersByTimeAsync(500_000);
      const result = await settled;
      expect(result.error).toBeInstanceOf(VerificationLockTimeoutError);
      const timeout = records.find((record) => record.kind === 'verification.lock-timeout');
      expect(timeout?.payload['wait_ms']).toBeGreaterThanOrEqual(600_000);
      expect(scheduler.queuedCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('releases a persisted holder whose pid is dead (stale-holder detection)', async () => {
    const { scheduler, records, storageDir } = makeScheduler();
    const dead = await deadPid();
    seedPersistedSlot(storageDir, {
      run_id: 'stale-run',
      pid: dead,
      job_id: 'job-stale',
      scope: 'full',
      command: 'npm test',
      cwd: '/tmp',
      granted_at: Date.now(),
    });
    scheduler.start();
    expect(scheduler.activeCount()).toBe(0);
    const released = records.find((record) => record.kind === 'verification.stale-released');
    expect(released?.payload).toMatchObject({ run_id: 'stale-run', pid: dead, reason: 'holder-dead' });
    // The freed slot is usable immediately.
    const lease = await scheduler.acquire(spec('job-next'));
    scheduler.release(lease);
  });

  it('ages out an alive-but-unowned holder instead of waiting forever', async () => {
    const { scheduler, records, storageDir } = makeScheduler({ staleMaxAgeMs: 100 });
    seedPersistedSlot(storageDir, {
      run_id: 'old-run',
      pid: process.pid, // alive on purpose — age is the only release proof
      job_id: 'job-old',
      scope: 'full',
      command: 'npm test',
      cwd: '/tmp',
      granted_at: Date.now() - 10_000,
    });
    scheduler.start();
    expect(scheduler.activeCount()).toBe(0);
    const released = records.find((record) => record.kind === 'verification.stale-released');
    expect(released?.payload).toMatchObject({ run_id: 'old-run', reason: 'max-age' });
  });

  it('releases a persisted holder that never recorded a runner pid (no-runner)', () => {
    const { scheduler, records, storageDir } = makeScheduler();
    seedPersistedSlot(storageDir, {
      run_id: 'no-runner-run',
      pid: null,
      job_id: 'job-no-runner',
      scope: 'full',
      command: 'npm test',
      cwd: '/tmp',
      granted_at: Date.now(),
    });
    scheduler.start();
    expect(scheduler.activeCount()).toBe(0);
    const released = records.find((record) => record.kind === 'verification.stale-released');
    expect(released?.payload).toMatchObject({ run_id: 'no-runner-run', pid: null, reason: 'no-runner' });
    // The freed slot is usable immediately.
    return scheduler.acquire(spec('job-next')).then((lease) => scheduler.release(lease));
  });

  it('dispose drops a granted-but-unspawned slot so the holder file heals on restart', async () => {
    const { scheduler, storageDir } = makeScheduler();
    scheduler.start();
    const lease = await scheduler.acquire(spec('job-granted'));
    expect(scheduler.activeCount()).toBe(1);
    await scheduler.dispose();
    const state = JSON.parse(readFileSync(join(storageDir, 'scheduler.json'), 'utf-8')) as {
      slots: readonly { run_id: string }[];
    };
    expect(state.slots.map((slot) => slot.run_id)).not.toContain(lease.runId);
    expect(state.slots).toEqual([]);
  });

  it('splits the worker budget across the concurrency limit and never below one', () => {
    expect(makeScheduler({ maxConcurrent: 2, workerBudget: 10 }).scheduler.workersPerRun).toBe(5);
    const clamped = makeScheduler({ maxConcurrent: 4, workerBudget: 2 }).scheduler;
    // The worker budget wins: fewer concurrent runs, never more workers.
    expect(clamped.concurrencyLimit).toBe(2);
    expect(clamped.workersPerRun).toBe(1);
    const auto = makeScheduler({ maxConcurrent: 1, workerBudget: 0 }).scheduler;
    expect(auto.budget).toBeGreaterThanOrEqual(1);
    expect(auto.workersPerRun).toBe(auto.budget);
  });

  it('enforces the worker count in the child environment and records a completed run', async () => {
    const { scheduler, records } = makeScheduler({ maxConcurrent: 2, workerBudget: 4 });
    scheduler.start();
    const frames: VerificationProgress[] = [];
    const outcome = await scheduler.run(
      spec(
        'job-budget',
        'node -e "console.log(process.env.VITEST_MAX_THREADS + \':\' + process.env.GRU_VERIFY_WORKERS + \':\' + process.env.VITEST_MAX_FORKS)"',
      ),
      (frame) => {
        frames.push(frame);
      },
    );
    expect(outcome.ok).toBe(true);
    expect(outcome.workers).toBe(2);
    const output = frames
      .filter((frame): frame is Extract<VerificationProgress, { type: 'output' }> => frame.type === 'output')
      .map((frame) => frame.text)
      .join('');
    expect(output).toContain('2:2:2');
    expect(frames.map((frame) => frame.type)).toEqual(['queued', 'started', 'output', 'completed']);
    const completed = records.find((record) => record.kind === 'verification.completed');
    expect(completed?.payload).toMatchObject({ ok: true, exit_code: 0, workers: 2, scope: 'full' });
    expect(records.some((record) => record.kind === 'verification.started')).toBe(true);
    expect(outcome.outputSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('turns a non-zero exit into a recorded failed outcome, never a thrown error', async () => {
    const { scheduler, records } = makeScheduler();
    scheduler.start();
    const outcome = await scheduler.run(spec('job-fail', 'node -e "process.exit(7)"'));
    expect(outcome.ok).toBe(false);
    expect(outcome.exitCode).toBe(7);
    expect(outcome.timedOut).toBe(false);
    const completed = records.find((record) => record.kind === 'verification.completed');
    expect(completed?.payload).toMatchObject({ ok: false, exit_code: 7 });
    // The lock is free again after a failed run.
    expect(scheduler.activeCount()).toBe(0);
    const lease = await scheduler.acquire(spec('job-after'));
    scheduler.release(lease);
  });

  it('an output pipe a stray descendant still holds at the drain cut-off is closed by the runner, never a failed run (#523 verification repair)', async () => {
    // #523's guards scope went red on an exit-0 step whose pipes were still
    // open 2s after the shell exited: the runner destroyed its own pipes HARD
    // (the iteration then reports ERR_STREAM_PREMATURE_CLOSE), and because the
    // late error landed while the NEXT step ran, that innocent step was marked
    // failed and the whole run was not promotable. A background `sleep`
    // inherits the step's stdout/stderr and outlives its exit-0 shell, so this
    // reproduces the window every time; the second step is what the late error
    // used to fall on.
    const { scheduler, records } = makeScheduler();
    scheduler.start();
    const frames: VerificationProgress[] = [];
    const outcome = await scheduler.run(
      spec('job-stray-pipe', '/bin/sh -c "sleep 3 & exit 0" && node -e "process.exit(0)"'),
      (frame) => { frames.push(frame); },
    );
    // The exit verdict stands: no manufactured run error, no innocent step red.
    expect(outcome.exitCode).toBe(0);
    expect(outcome.error).toBeNull();
    expect(outcome.ok).toBe(true);
    expect(outcome.timedOut).toBe(false);
    // The capture says what the runner did instead of hiding it.
    const output = frames
      .filter((frame): frame is Extract<VerificationProgress, { type: 'output' }> => frame.type === 'output')
      .map((frame) => frame.text)
      .join('');
    expect(output).toContain('step 1: output pipes were still open 2s after the step exited; the runner closed them (the exit verdict stands)');
    expect(records.find((record) => record.kind === 'verification.completed')?.payload).toMatchObject({ ok: true, exit_code: 0 });
    expect(scheduler.activeCount()).toBe(0);
  });

  it('kills the process group on run timeout and persists an emptied holder file', async () => {
    const { scheduler, storageDir } = makeScheduler({ runTimeoutMs: 250, lockWaitTimeoutMs: 500 });
    scheduler.start();
    const outcome = await scheduler.run(spec('job-hang', 'node -e "setTimeout(() => {}, 60000)"'));
    expect(outcome.timedOut).toBe(true);
    expect(outcome.ok).toBe(false);
    expect(outcome.durationMs).toBeLessThan(5_000);
    const state = JSON.parse(readFileSync(join(storageDir, 'scheduler.json'), 'utf-8')) as { slots: unknown[] };
    expect(state.slots).toEqual([]);
  });

  it('PR334 timeout escalation still SIGKILLs a TERM-resistant descendant after its shell exited', async () => {
    const { scheduler } = makeScheduler({ runTimeoutMs: 250, lockWaitTimeoutMs: 500 });
    scheduler.start();
    const pidFile = join(tempDir(), 'descendant.pid');
    const command = `trap 'exit 0' TERM; (trap '' TERM; exec /bin/sh -c 'echo $$ > ${pidFile}; exec sleep 600') >/dev/null 2>&1 & wait`;
    const outcome = await scheduler.run(spec('job-descendant', command));
    expect(outcome.timedOut).toBe(true);
    const descendant = Number(readFileSync(pidFile, 'utf-8').trim());
    try {
      await waitFor(() => !pidAlive(descendant), 3_000);
    } finally {
      try { process.kill(descendant, 'SIGKILL'); } catch { /* already gone */ }
    }
  });

  it('dispose terminates active runs and refuses new work', async () => {
    const { scheduler } = makeScheduler({ runTimeoutMs: 60_000 });
    scheduler.start();
    const frames: VerificationProgress[] = [];
    const running = scheduler.run(spec('job-long', 'node -e "setTimeout(() => {}, 60000)"'), (frame) => {
      frames.push(frame);
    });
    await waitFor(() => frames.some((frame) => frame.type === 'started'));
    await scheduler.dispose();
    const outcome = await running;
    expect(outcome.ok).toBe(false);
    await expect(scheduler.acquire(spec('job-after-dispose'))).rejects.toBeInstanceOf(VerificationDisposedError);
  });

  it('A1 cancels a running job verification: one cancelled terminal, the group proven gone, the slot released', async () => {
    const { scheduler, records } = makeScheduler();
    scheduler.start();
    const frames: VerificationProgress[] = [];
    const run = scheduler.run(spec('job-cancel', 'sleep 600'), (frame) => {
      frames.push(frame);
    });
    await waitFor(() => frames.some((frame) => frame.type === 'started'));
    const pid = (records.find((record) => record.kind === 'verification.process-started')?.payload as { pid?: number })
      ?.pid as number;
    expect(groupAlive(pid)).toBe(true);

    // Two callers at once: the second joins the first — nothing is
    // re-signalled, no second terminal lands.
    const [first, joined] = await Promise.all([
      scheduler.cancelJob('job-cancel', { by: 'owner', reason: 'lane parked' }),
      scheduler.cancelJob('job-cancel', { by: 'owner', reason: 'lane parked' }),
    ]);
    for (const verdict of [first, joined]) {
      expect(verdict.state).toBe('stopped');
      expect(verdict.runs).toHaveLength(1);
      expect(verdict.runs[0]).toMatchObject({ state: 'stopped', detail: null });
      expect(verdict.detail).toBeNull();
    }

    const outcome = await run;
    expect(outcome.ok).toBe(false);
    await waitFor(() => scheduler.activeCount() === 0);
    // Cessation is the GROUP's absence, never the shell's exit code.
    expect(groupAlive(pid)).toBe(false);
    const cancelled = records.filter((record) => record.kind === 'verification.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]?.payload).toMatchObject({
      run_id: outcome.runId,
      ok: false,
      cancelled: true,
      by: 'owner',
      reason: 'lane parked',
      started: true,
      process_group_gone: true,
      timed_out: false,
    });
    // A cancel is never verification evidence: nothing claims the suite passed.
    expect(records.some((record) => record.kind === 'verification.completed')).toBe(false);

    // Once the run settled, a later cancel holds nothing: it claims nothing
    // and writes no second terminal.
    expect(await scheduler.cancelJob('job-cancel', { by: 'owner', reason: 'lane parked' })).toEqual({
      state: 'unproven',
      runs: [],
      detail: 'the scheduler holds no run it can prove gone',
    });
    expect(records.filter((record) => record.kind === 'verification.cancelled')).toHaveLength(1);
  });

  it('A1b a cancel SIGKILLs a TERM-resistant descendant and proves the group gone', async () => {
    const { scheduler, records } = makeScheduler();
    scheduler.start();
    const pidFile = join(tempDir(), 'cancel-descendant.pid');
    const command = `trap 'exit 0' TERM; (trap '' TERM; exec /bin/sh -c 'echo $$ > ${pidFile}; exec sleep 600') >/dev/null 2>&1 & wait`;
    const frames: VerificationProgress[] = [];
    const run = scheduler.run(spec('job-cancel-descendant', command), (frame) => {
      frames.push(frame);
    });
    await waitFor(() => frames.some((frame) => frame.type === 'started'));
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf-8').trim() !== '');
    const descendant = Number(readFileSync(pidFile, 'utf-8').trim());
    try {
      const result = await scheduler.cancelJob('job-cancel-descendant', { by: 'owner', reason: 'job binned' });
      expect(result.state).toBe('stopped');
      await run;
      expect(records.find((record) => record.kind === 'verification.cancelled')?.payload).toMatchObject({
        cancelled: true,
        process_group_gone: true,
      });
      await waitFor(() => !pidAlive(descendant), 3_000);
    } finally {
      try { process.kill(descendant, 'SIGKILL'); } catch { /* already gone */ }
    }
  });

  it('A1c proves a TERM-resistant group stopped inside the bound at the production kill grace', async () => {
    // Production passes no killGraceMs (5 s, the run-timeout grace) and that
    // grace alone is longer than the whole cancel bound. The cancel must not
    // spend the bound on TERM: its own short grace, then SIGKILL, then the
    // rest of the bound proves the group gone — and the run's own settlement
    // is not what the verdict waits for.
    const { scheduler, records } = makeScheduler({ killGraceMs: 5_000 });
    scheduler.start();
    const pidFile = join(tempDir(), 'cancel-bound-descendant.pid');
    const command = `trap 'exit 0' TERM; (trap '' TERM; exec /bin/sh -c 'echo $$ > ${pidFile}; exec sleep 600') >/dev/null 2>&1 & wait`;
    const frames: VerificationProgress[] = [];
    const run = scheduler.run(spec('job-cancel-bound', command), (frame) => {
      frames.push(frame);
    });
    await waitFor(() => frames.some((frame) => frame.type === 'started'));
    await waitFor(() => existsSync(pidFile) && readFileSync(pidFile, 'utf-8').trim() !== '');
    const descendant = Number(readFileSync(pidFile, 'utf-8').trim());
    const cancelStarted = Date.now();
    try {
      const result = await scheduler.cancelJob('job-cancel-bound', { by: 'owner', reason: 'lane parked' });
      expect(result.state).toBe('stopped');
      expect(result.runs[0]).toMatchObject({ state: 'stopped', detail: null });
      expect(Date.now() - cancelStarted).toBeLessThan(4_500);
      await run;
      expect(records.find((record) => record.kind === 'verification.cancelled')?.payload).toMatchObject({
        cancelled: true,
        process_group_gone: true,
      });
      await waitFor(() => !pidAlive(descendant), 3_000);
    } finally {
      try { process.kill(descendant, 'SIGKILL'); } catch { /* already gone */ }
    }
  });

  it('A2 reports unproven and leaves the run unsettled when the cancelled group survives SIGKILL', async () => {
    // A live group cannot be manufactured on purpose, so the probe answers for
    // it: the run IS killed, but no cessation may be claimed.
    const { scheduler, records } = makeScheduler({ cancellationProbe: () => true });
    scheduler.start();
    const frames: VerificationProgress[] = [];
    const run = scheduler.run(spec('job-cancel-unproven', 'sleep 600'), (frame) => {
      frames.push(frame);
    });
    await waitFor(() => frames.some((frame) => frame.type === 'started'));

    const result = await scheduler.cancelJob('job-cancel-unproven', { by: 'owner', reason: 'lane parked' });
    expect(result.state).toBe('unproven');
    expect(result.runs[0]?.state).toBe('unproven');
    expect(result.runs[0]?.detail).toMatch(/process group \d+ is still alive after SIGTERM and SIGKILL/u);
    await run;
    // The record's proof is the same fact: `false` keeps the run unsettled, so
    // a stop or bin verdict still refuses over it.
    expect(records.find((record) => record.kind === 'verification.cancelled')?.payload).toMatchObject({
      cancelled: true,
      process_group_gone: false,
    });
  });

  it('A2 never signals or claims a holder an earlier process minted', async () => {
    const { scheduler, records, storageDir } = makeScheduler({ staleMaxAgeMs: 600_000 });
    seedPersistedSlot(storageDir, {
      run_id: 'restored-run',
      pid: process.pid, // alive on purpose: the holder is this process's own, but the slot is not
      job_id: 'job-restored',
      scope: 'full',
      command: 'npm test',
      cwd: '/tmp',
      granted_at: Date.now(),
    });
    scheduler.start();
    expect(scheduler.activeCount()).toBe(1);
    const result = await scheduler.cancelJob('job-restored', { by: 'owner', reason: 'lane parked' });
    expect(result.state).toBe('unproven');
    expect(result.runs).toEqual([
      { runId: 'restored-run', state: 'unproven', detail: expect.stringContaining('started by an earlier process') },
    ]);
    // Nothing was signalled, and no terminal was invented for it.
    expect(pidAlive(process.pid)).toBe(true);
    expect(records.some((record) => record.kind === 'verification.cancelled')).toBe(false);
  });

  it('A3 cancels a queued run before it starts: one cancelled no-start, no started frame, no lock timeout', async () => {
    // A short lock wait makes the timer a real witness: a dropped waiter that
    // kept its timer would record `verification.lock-timeout` here.
    const { scheduler, records } = makeScheduler({ maxConcurrent: 1, lockWaitTimeoutMs: 200 });
    scheduler.start();
    const holderFrames: VerificationProgress[] = [];
    const holder = scheduler.run(spec('job-cancel-holder', 'sleep 600'), (frame) => {
      holderFrames.push(frame);
    });
    await waitFor(() => holderFrames.some((frame) => frame.type === 'started'));
    const queued = scheduler.run(spec('job-cancel-queued', 'node -e "process.exit(0)"'), () => {});
    await waitFor(() => scheduler.queuedCount() === 1);

    const result = await scheduler.cancelJob('job-cancel-queued', { by: 'owner', reason: 'lane parked' });
    await expect(queued).rejects.toBeInstanceOf(VerificationCancelledError);
    expect(result.state).toBe('stopped');
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]).toMatchObject({ state: 'stopped', detail: null });
    const runId = result.runs[0]?.runId;
    const cancelled = records.filter((record) => record.kind === 'verification.cancelled');
    expect(cancelled).toHaveLength(1);
    expect(cancelled[0]?.payload).toMatchObject({
      run_id: runId,
      started: false,
      cancelled: true,
      by: 'owner',
      process_group_gone: true,
    });
    expect(records.some((record) => record.kind === 'verification.started' && record.payload['run_id'] === runId)).toBe(false);
    expect(records.some((record) => record.kind === 'verification.no-start')).toBe(false);
    // Past the lock-wait bound: the dropped waiter's timer never fired.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(records.some((record) => record.kind === 'verification.lock-timeout')).toBe(false);
    await scheduler.dispose();
    await holder.catch(() => {});
  });

  it('A5 names an owned slot that holds no in-flight attempt instead of claiming a live group', async () => {
    // The onboarding holder (`budget().acquire`) owns a granted slot but
    // spawns its command itself: there is no attempt here to signal, so the
    // cancel can only report that it holds no proof.
    const { scheduler, records } = makeScheduler();
    scheduler.start();
    const lease = await scheduler.acquire(spec('job-owned-holder'));
    const result = await scheduler.cancelJob('job-owned-holder', { by: 'owner', reason: 'lane parked' });
    expect(result.state).toBe('unproven');
    expect(result.runs).toEqual([
      { runId: lease.runId, state: 'unproven', detail: expect.stringContaining('holds no in-flight attempt') },
    ]);
    expect(result.detail).toContain('holds no in-flight attempt');
    // Nothing was signalled and no terminal was invented for the holder.
    expect(records.some((record) => record.kind === 'verification.cancelled')).toBe(false);
    scheduler.release(lease);
  });

  it('A6 joins every unproven run\'s own reason into the job-level detail', async () => {
    const { scheduler, storageDir } = makeScheduler({ maxConcurrent: 2, staleMaxAgeMs: 600_000 });
    seedPersistedSlot(storageDir, {
      run_id: 'restored-run',
      pid: process.pid, // alive on purpose: a holder this process never minted
      job_id: 'job-two-runs',
      scope: 'full',
      command: 'npm test',
      cwd: '/tmp',
      granted_at: Date.now(),
    });
    scheduler.start();
    expect(scheduler.activeCount()).toBe(1);
    const lease = await scheduler.acquire(spec('job-two-runs'));
    const result = await scheduler.cancelJob('job-two-runs', { by: 'owner', reason: 'lane parked' });
    expect(result.state).toBe('unproven');
    expect(result.runs).toHaveLength(2);
    const details = result.runs.map((run) => run.detail ?? '');
    expect(details[0]).toContain('started by an earlier process');
    expect(details[1]).toContain('holds no in-flight attempt');
    expect(result.detail).toBe(details.join('; '));
    scheduler.release(lease);
  });

  it('a cancel that holds nothing claims nothing, and a disposed scheduler never claims one', async () => {
    const { scheduler, records } = makeScheduler();
    scheduler.start();
    // No ledger read: the scheduler holds nothing, so it never claims a stop.
    expect(await scheduler.cancelJob('job-not-held', { by: 'owner', reason: 'lane parked' })).toEqual({
      state: 'unproven',
      runs: [],
      detail: 'the scheduler holds no run it can prove gone',
    });
    await scheduler.dispose();
    expect(await scheduler.cancelJob('job-not-held', { by: 'owner', reason: 'lane parked' })).toEqual({
      state: 'unproven',
      runs: [],
      detail: 'the verification scheduler is shutting down — it holds no run it can prove gone',
    });
    expect(records.some((record) => record.kind === 'verification.cancelled')).toBe(false);
  });

  it('pins a valid environment shape and reports dead pids truthfully', async () => {
    const env = verificationEnvironment({ PATH: '/usr/bin' }, { runId: 'r1', jobId: 'j1', scope: 'full', workers: 3 });
    expect(env).toMatchObject({
      PATH: '/usr/bin',
      VITEST_MAX_THREADS: '3',
      VITEST_MIN_THREADS: '3',
      VITEST_MAX_FORKS: '3',
      VITEST_MIN_FORKS: '3',
      GRU_VERIFY_RUN_ID: 'r1',
      GRU_VERIFY_JOB_ID: 'j1',
      GRU_VERIFY_SCOPE: 'full',
      GRU_VERIFY_WORKERS: '3',
    });
    expect(pidAlive(process.pid)).toBe(true);
    expect(pidAlive(await deadPid())).toBe(false);
  });

  it('reports the spawned child (pid + argv) to onSpawn/onSettled so lane teardown can reap it', async () => {
    const storageDir = join(tempDir(), 'verify');
    const spawns: { pid: number | null; command: string }[] = [];
    const settled: { pid: number | null; command: string }[] = [];
    const scheduler = new VerificationScheduler({
      storageDir,
      limits: { maxConcurrent: 1, workerBudget: 2, lockWaitTimeoutMs: 5_000, runTimeoutMs: 20_000 },
      onSpawn: (info) => spawns.push({ pid: info.pid, command: info.command }),
      onSettled: (info) => settled.push({ pid: info.pid, command: info.command }),
      sweepIntervalMs: 20,
    });
    scheduler.start();
    const outcome = await scheduler.run(spec('job-track', 'node -e "process.exit(0)"'));
    expect(outcome.ok).toBe(true);
    expect(spawns).toHaveLength(1);
    const spawnedPid = spawns[0]?.pid;
    expect(spawnedPid).toBeTypeOf('number');
    expect(spawns[0]?.command).toContain('/bin/sh -c');
    expect(spawns[0]?.command).toContain('process.exit(0)');
    expect(settled).toHaveLength(1);
    expect(settled[0]?.pid).toBe(spawnedPid);
    expect(pidAlive(spawnedPid as number)).toBe(false); // settled means exited
  });

  it('single-flight: a simultaneous duplicate attaches to ONE producer, never a second execution', async () => {
    const repo = makeRepo();
    const { scheduler, records } = makeScheduler({ maxConcurrent: 2 });
    scheduler.start();
    const command = 'node -e "setTimeout(() => console.log(\'done\'), 250)"';
    const firstFrames: VerificationProgress[] = [];
    const secondFrames: VerificationProgress[] = [];
    const first = scheduler.submit(repoSpec(repo, 'job-dup', { command }), (frame) => {
      firstFrames.push(frame);
    });
    const second = scheduler.submit(repoSpec(repo, 'job-dup', { command }), (frame) => {
      secondFrames.push(frame);
    });
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(secondOutcome.runId).toBe(firstOutcome.runId);
    expect(firstOutcome.ok).toBe(true);
    expect(secondFrames[0]?.type).toBe('attached');
    const attached = secondFrames[0] as Extract<VerificationProgress, { type: 'attached' }>;
    expect(attached.runId).toBe(firstOutcome.runId);
    expect(['queued', 'running']).toContain(attached.state);
    // The acknowledgement is private to the attacher: the existing stream
    // never receives another client's request identity.
    expect(firstFrames.some((frame) => frame.type === 'attached')).toBe(false);
    expect(records.filter((record) => record.kind === 'verification.started')).toHaveLength(1);
    expect(records.filter((record) => record.kind === 'verification.completed')).toHaveLength(1);
    expect(records.filter((record) => record.kind === 'verification.attached')).toHaveLength(1);
    expect(scheduler.inFlightCount()).toBe(0);
    expect(scheduler.activeCount()).toBe(0);
  });

  it('single-flight: an identical duplicate queued behind a held budget still attaches to ONE producer', async () => {
    const repo = makeRepo();
    const { scheduler, records } = makeScheduler({ maxConcurrent: 1 });
    scheduler.start();
    const holder = await scheduler.acquire(spec('job-holder-queue'));
    const command = 'node -e "process.exit(0)"';
    const first = scheduler.submit(repoSpec(repo, 'job-queued', { command }));
    const secondFrames: VerificationProgress[] = [];
    const second = scheduler.submit(repoSpec(repo, 'job-queued', { command }), (frame) => {
      secondFrames.push(frame);
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(scheduler.queuedCount()).toBe(1); // one queued producer; the duplicate attached
    scheduler.release(holder);
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(secondOutcome.runId).toBe(firstOutcome.runId);
    expect(firstOutcome.ok).toBe(true);
    expect(secondFrames[0]?.type).toBe('attached');
    expect(records.filter((record) => record.kind === 'verification.started')).toHaveLength(1);
  });

  it('delivers a terminal frame to a duplicate that attaches during terminal delivery', async () => {
    const repo = makeRepo();
    const { scheduler } = makeScheduler({ maxConcurrent: 2 });
    scheduler.start();
    let releaseCompleted!: () => void;
    const completedGate = new Promise<void>((resolve) => {
      releaseCompleted = resolve;
    });
    let signalCompleted!: () => void;
    const completedSeen = new Promise<void>((resolve) => {
      signalCompleted = resolve;
    });
    const first = scheduler.submit(repoSpec(repo, 'job-late'), async (frame) => {
      if (frame.type === 'completed') {
        signalCompleted();
        await completedGate; // hold the terminal delivery in flight
      }
    });
    await completedSeen;
    const secondFrames: VerificationProgress[] = [];
    const second = scheduler.submit(repoSpec(repo, 'job-late'), (frame) => {
      secondFrames.push(frame);
    });
    releaseCompleted();
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(secondOutcome.runId).toBe(firstOutcome.runId);
    expect(secondFrames[0]?.type).toBe('attached');
    expect(secondFrames[secondFrames.length - 1]?.type).toBe('completed');
    expect(secondFrames.filter((frame) => frame.type === 'completed')).toHaveLength(1);
  });

  it('single-flight: a request_id replay of a completed run reconciles the recorded outcome without a rerun', async () => {
    const repo = makeRepo();
    const { scheduler, records } = makeScheduler();
    scheduler.start();
    const specWithId = repoSpec(repo, 'job-replay', { requestId: 'req-replay-1' });
    const first = await scheduler.run(specWithId);
    expect(first.ok).toBe(true);
    const replayFrames: VerificationProgress[] = [];
    const replay = await scheduler.submit(specWithId, (frame) => {
      replayFrames.push(frame);
    });
    expect(replay.runId).toBe(first.runId);
    expect(replayFrames).toHaveLength(1);
    expect(replayFrames[0]).toMatchObject({ type: 'completed', reconciled: true, runId: first.runId });
    expect(records.filter((record) => record.kind === 'verification.started')).toHaveLength(1);
    expect(records.filter((record) => record.kind === 'verification.completed')).toHaveLength(1);
    expect(records.filter((record) => record.kind === 'verification.reconciled')).toHaveLength(1);
    // A completed FAILED run is likewise never rerun under the same id.
    const failedSpec = repoSpec(repo, 'job-replay', { command: 'node -e "process.exit(9)"' });
    const failed = await scheduler.run({ ...failedSpec, requestId: 'req-replay-2' });
    expect(failed.ok).toBe(false);
    const failedReplay = await scheduler.submit({ ...failedSpec, requestId: 'req-replay-2' });
    expect(failedReplay.runId).toBe(failed.runId);
    expect(records.filter((record) => record.kind === 'verification.completed')).toHaveLength(2);
  });

  it('binds an attached duplicate\'s request identity so IT can reconcile the shared outcome', async () => {
    const repo = makeRepo();
    const { scheduler } = makeScheduler({ maxConcurrent: 2 });
    scheduler.start();
    const command = 'node -e "setTimeout(() => process.exit(0), 300)"';
    const primary = scheduler.submit(repoSpec(repo, 'job-attach-id', { command }));
    const duplicate = scheduler.submit(
      repoSpec(repo, 'job-attach-id', { command, requestId: 'req-attach-own' }),
      () => {},
    );
    await waitFor(() => scheduler.attemptStatus({ requestId: 'req-attach-own' }).state === 'running');
    const [firstOutcome, secondOutcome] = await Promise.all([primary, duplicate]);
    expect(secondOutcome.runId).toBe(firstOutcome.runId);
    const status = scheduler.attemptStatus({ requestId: 'req-attach-own' });
    expect(status).toMatchObject({ state: 'completed', runId: firstOutcome.runId, started: true });
    expect(status.outcome?.outputSha256).toBe(firstOutcome.outputSha256);
  });

  it('refuses an in-flight request_id bound to a different job, and attaches through head drift', async () => {
    const repo = makeRepo();
    const { scheduler } = makeScheduler({ maxConcurrent: 1 });
    scheduler.start();
    const command = 'node -e "setTimeout(() => process.exit(0), 300)"';
    const first = scheduler.submit(repoSpec(repo, 'job-bound', { command, requestId: 'req-bound' }));
    const conflict = await scheduler
      .submit(repoSpec(repo, 'job-other', { command, requestId: 'req-bound' }))
      .catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(VerificationRequestConflictError);
    // Head drift while the accepted run is live: the same identity attaches
    // to the accepted execution instead of minting a second producer.
    const drifted = scheduler.submit(
      repoSpec(repo, 'job-bound', { command, head: 'f'.repeat(40), requestId: 'req-bound' }),
      () => {},
    );
    const [firstOutcome, secondOutcome] = await Promise.all([first, drifted]);
    expect(secondOutcome.runId).toBe(firstOutcome.runId);
    expect(firstOutcome.ok).toBe(true);
  });

  it('single-flight: a changed head or a fresh request_id is a NEW producer (no permanent suppression)', async () => {
    const repo = makeRepo();
    const { scheduler, records } = makeScheduler();
    scheduler.start();
    const first = await scheduler.run(repoSpec(repo, 'job-change', { requestId: 'req-head-a' }));
    const headB = repo.commitFile('moved.txt', 'moved\n');
    const changedHead = await scheduler.run(
      repoSpec(repo, 'job-change', { head: headB, requestId: 'req-head-a' }),
    ).catch((error: unknown) => error);
    expect(changedHead).toBeInstanceOf(VerificationRequestConflictError);
    const newHeadRun = await scheduler.run(
      repoSpec(repo, 'job-change', { head: headB, requestId: 'req-head-b' }),
    );
    expect(newHeadRun.runId).not.toBe(first.runId);
    expect(records.filter((record) => record.kind === 'verification.started')).toHaveLength(2);
    // A repaired lane mints a NEW request id: it runs, it does not replay.
    const repaired = await scheduler.run(
      repoSpec(repo, 'job-change', { head: headB, requestId: 'req-repair' }),
    );
    expect(repaired.ok).toBe(true);
    expect(records.filter((record) => record.kind === 'verification.started')).toHaveLength(3);
  });

  it('fails a queued run whose lane moved before spawn instead of verifying the new head', async () => {
    const repo = makeRepo();
    const { scheduler, records } = makeScheduler({ maxConcurrent: 1 });
    scheduler.start();
    const holder = await scheduler.acquire(spec('job-holder-drift'));
    const command = 'node -e "require(\'node:fs\').writeFileSync(\'spawned.txt\', \'x\')"';
    const queued = scheduler.submit(repoSpec(repo, 'job-drift', { command }));
    const moved = repo.commitFile('moved.txt', 'moved\n');
    scheduler.release(holder);
    const outcome = await queued;
    expect(outcome.ok).toBe(false);
    expect(String(outcome.error)).toContain('head_changed');
    expect(outcome.sha).toBe(moved);
    expect(existsSync(join(repo.path, 'spawned.txt'))).toBe(false);
    const completed = records.filter((record) => record.kind === 'verification.completed');
    expect(completed[0]?.payload).toMatchObject({ ok: false, sha: moved });
  });

  it('reconciles accepted/running/completed/dirty states by request identity', async () => {
    const repo = makeRepo();
    const head = repo.head();
    const { scheduler } = makeScheduler({ maxConcurrent: 2 });
    scheduler.start();
    expect(scheduler.attemptStatus({ requestId: 'req-unknown' }).state).toBe('unknown');
    const slow = 'node -e "setTimeout(() => {}, 800)"';
    const promise = scheduler.submit(repoSpec(repo, 'job-status', { command: slow, requestId: 'req-status' }));
    await waitFor(() => scheduler.attemptStatus({ requestId: 'req-status' }).state === 'running');
    expect(scheduler.attemptStatus({ requestId: 'req-status' })).toMatchObject({
      state: 'running',
      jobId: 'job-status',
      head,
      started: true,
    });
    // An EXPLICIT unknown identity never borrows another attempt's state
    // through the job fallback.
    expect(
      scheduler.attemptStatus({ requestId: 'req-other-unknown', jobId: 'job-status', head }).state,
    ).toBe('unknown');
    // By job/scope/head lookup, without the request id.
    expect(scheduler.attemptStatus({ jobId: 'job-status', scope: 'full', head }).state).toBe('running');
    const outcome = await promise;
    expect(outcome.ok).toBe(true);
    expect(scheduler.attemptStatus({ requestId: 'req-status' }).state).toBe('completed');
  });

  it('reconciles an accepted run across a fake-clock 15-minute outage without multiplying producers', async () => {
    const repo = makeRepo();
    const storageDir = join(tempDir(), 'verify');
    const records: VerificationRecord[] = [];
    let clock = 1_000_000;
    const scheduler = new VerificationScheduler({
      storageDir,
      now: () => clock,
      limits: { maxConcurrent: 1, workerBudget: 4, lockWaitTimeoutMs: 5_000, runTimeoutMs: 20_000 },
      record: (record) => records.push(record),
      sweepIntervalMs: 20,
    });
    scheduler.start();
    const command = 'node -e "setTimeout(() => process.exit(0), 400)"';
    const first = scheduler.submit(repoSpec(repo, 'job-outage', { command, requestId: 'req-outage' }));
    await waitFor(() => scheduler.attemptStatus({ requestId: 'req-outage' }).state === 'running');
    clock += 15 * 60 * 1000; // the approved outage window
    expect(scheduler.attemptStatus({ requestId: 'req-outage' })).toMatchObject({ state: 'running' });
    const secondFrames: VerificationProgress[] = [];
    const second = scheduler.submit(repoSpec(repo, 'job-outage', { command, requestId: 'req-outage' }), (frame) => {
      secondFrames.push(frame);
    });
    const [firstOutcome, secondOutcome] = await Promise.all([first, second]);
    expect(secondOutcome.runId).toBe(firstOutcome.runId);
    expect(firstOutcome.ok).toBe(true);
    expect(secondFrames[0]?.type).toBe('attached');
    expect(records.filter((record) => record.kind === 'verification.started')).toHaveLength(1);
    await scheduler.dispose();
  });

  it('allows retrying a never-started admission failure under the SAME request_id', async () => {
    const repo = makeRepo();
    // Issue #537: the holder has no run clock, so its bound is the stale cap
    // (100 ms), shorter than the 120 ms floor — the floor ends the wait. The
    // cap is DECLARED here instead of being derived from a tiny `runTimeoutMs`
    // (it defaults to `runTimeoutMs × 2`): the admission arithmetic and the
    // retried run's spawn budget are two different quantities, and one limit
    // must not serve as both. Piggy-backing on `runTimeoutMs: 50` made the
    // retried run race a bare `node` start-up against 50 ms — measured on this
    // host under 12 CPU burners at p95 145 ms, max 176 ms over 60 samples — so
    // the case failed admission arithmetic that was correct.
    //
    // The retried run's budget is therefore its own, MEASURED quantity: 20 s is
    // over 100× the worst spawn measured on this host, so no spawn latency can
    // race it, and the admission arithmetic above is untouched.
    const { scheduler, records } = makeScheduler({
      maxConcurrent: 1,
      lockWaitTimeoutMs: 120,
      staleMaxAgeMs: 100,
      runTimeoutMs: 20_000,
    });
    scheduler.start();
    const holder = await scheduler.acquire(spec('job-holder-admit'));
    // The retried run executes a POSIX shell builtin: the scheduler's own
    // `/bin/sh -c` shell runs it and exits, so no interpreter is forked on its
    // critical path and its success depends on the scheduler's admission and
    // retry behaviour, never on a loaded host's spawn latency. BOTH
    // submissions carry this command because a retry must repeat the SAME
    // submission — the request identity is bound to job/scope/cwd/command/head.
    const submission = repoSpec(repo, 'job-admit', { requestId: 'req-admit', command: 'true' });
    const timedOut = await scheduler.submit(submission).catch((error: unknown) => error);
    expect(timedOut).toBeInstanceOf(VerificationLockTimeoutError);
    expect(scheduler.attemptStatus({ requestId: 'req-admit' })).toMatchObject({
      state: 'admission-failed',
      started: false,
    });
    scheduler.release(holder);
    const retried = await scheduler.submit(submission);
    expect(retried.ok).toBe(true);
    expect(scheduler.attemptStatus({ requestId: 'req-admit' }).state).toBe('completed');
    const timeouts = records.filter((record) => record.kind === 'verification.lock-timeout');
    expect(timeouts[0]?.payload['request_id']).toBe('req-admit');
    // The pinned head travels with the timeout so Silas can resubmit at
    // exactly that revision (issue #163 review).
    expect(timeouts[0]?.payload['head']).toBe(repo.head());
  });

  it('never reruns an evicted terminal identity: status reports it and resubmission is refused', async () => {
    const storageDir = join(tempDir(), 'verify');
    mkdirSync(storageDir, { recursive: true });
    appendFileSync(
      join(storageDir, 'requests.ndjson'),
      `${JSON.stringify({
        request_id: 'req-evicted',
        run_id: 'old-run',
        state: 'completed',
        job_id: 'job-expired',
        scope: 'full',
        command: 'node -e "process.exit(0)"',
        cwd: '/tmp/old-lane',
        head: 'a'.repeat(40),
        started: true,
        completed_at: 1,
      })}\n`,
    );
    const scheduler = new VerificationScheduler({
      storageDir,
      limits: { maxConcurrent: 1, workerBudget: 4, lockWaitTimeoutMs: 5_000, runTimeoutMs: 20_000 },
      sweepIntervalMs: 20,
    });
    scheduler.start();
    const status = scheduler.attemptStatus({ requestId: 'req-evicted' });
    expect(status).toMatchObject({ state: 'completed', runId: 'old-run', started: true });
    expect(status.outcome).toBeUndefined();
    const resubmit = await scheduler
      .submit(headedSpec('job-expired', 'a'.repeat(40), undefined, 'req-evicted'))
      .catch((error: unknown) => error);
    expect(resubmit).toBeInstanceOf(VerificationRequestExpiredError);
    // A NEW identity is the sanctioned path for a re-verification.
    const fresh = await scheduler.run(spec('job-expired'));
    expect(fresh.ok).toBe(true);
    await scheduler.dispose();
  });

  it('marks a crash-interrupted orphan identity interrupted and refuses its replay', async () => {
    const storageDir = join(tempDir(), 'verify');
    const dead = await deadPid();
    seedPersistedSlot(storageDir, {
      run_id: 'interrupted-run',
      pid: dead,
      job_id: 'job-interrupted',
      scope: 'full',
      command: 'node -e "process.exit(0)"',
      cwd: process.cwd(),
      head: null,
      request_ids: ['req-interrupted'],
      granted_at: Date.now(),
    });
    const scheduler = new VerificationScheduler({
      storageDir,
      limits: { maxConcurrent: 1, workerBudget: 4, lockWaitTimeoutMs: 5_000, runTimeoutMs: 20_000 },
      sweepIntervalMs: 20,
    });
    scheduler.start();
    expect(scheduler.attemptStatus({ requestId: 'req-interrupted' })).toMatchObject({
      state: 'interrupted',
      runId: 'interrupted-run',
      started: true,
    });
    const resubmit = await scheduler
      .submit(headedSpec('job-interrupted', 'a'.repeat(40), undefined, 'req-interrupted'))
      .catch((error: unknown) => error);
    expect(resubmit).toBeInstanceOf(VerificationRequestExpiredError);
    await scheduler.dispose();
  });

  it('refuses to mint a producer over a restart orphan holder (typed duplicate)', async () => {
    const storageDir = join(tempDir(), 'verify');
    seedPersistedSlot(storageDir, {
      run_id: 'orphan-run',
      pid: process.pid, // alive: the runner may still be executing
      job_id: 'job-orphan',
      scope: 'full',
      command: 'node -e "process.exit(0)"',
      cwd: process.cwd(),
      head: 'a'.repeat(40),
      request_ids: ['req-orphan'],
      granted_at: Date.now(),
    });
    const records: VerificationRecord[] = [];
    const loaded = new VerificationScheduler({
      storageDir,
      limits: { maxConcurrent: 1, workerBudget: 4, lockWaitTimeoutMs: 150, runTimeoutMs: 20_000 },
      record: (record) => records.push(record),
      sweepIntervalMs: 20,
    });
    loaded.start();
    const duplicate = await loaded
      .submit(headedSpec('job-orphan', 'a'.repeat(40)))
      .catch((error: unknown) => error);
    expect(duplicate).toBeInstanceOf(VerificationDuplicateError);
    expect((duplicate as VerificationDuplicateError).runId).toBe('orphan-run');
    expect(records.filter((record) => record.kind === 'verification.started')).toHaveLength(0);
    expect(loaded.attemptStatus({ jobId: 'job-orphan', head: 'a'.repeat(40) })).toMatchObject({
      state: 'running',
      runId: 'orphan-run',
    });
    // Reconnect by request identity after a restart still names the run.
    expect(loaded.attemptStatus({ requestId: 'req-orphan' })).toMatchObject({
      state: 'running',
      runId: 'orphan-run',
    });
    // A DIFFERENT command is not the identical run: the orphan must not
    // masquerade as a duplicate. It still holds the only slot, so the fresh
    // submission queues behind it. A restored (unowned) holder's release is the
    // stale cap, applied by the sweep on its cadence; here the shutdown ends
    // the wait before either bound, so this case asserts the rejection and the
    // queued frame, not a claim about which bound would have landed first
    // (issue #537).
    const frames: VerificationProgress[] = [];
    const changedCommand = loaded
      .submit(headedSpec('job-orphan', 'a'.repeat(40), 'node -e "process.exit(1)"'), (frame) => { frames.push(frame); })
      .then((): { readonly error?: unknown } => ({}), (error: unknown): { readonly error?: unknown } => ({ error }));
    await waitFor(() => loaded.queuedCount() === 1);
    expect(frames[0]).toMatchObject({ type: 'queued', position: 1 });
    expect(loaded.activeCount()).toBe(1);
    await loaded.dispose();
    expect((await changedCommand).error).toBeInstanceOf(VerificationDisposedError);
  });

  it('persists completed request identities across restart for reconnect reconciliation', async () => {
    const repo = makeRepo();
    const storageDir = join(tempDir(), 'verify');
    const make = (): VerificationScheduler =>
      new VerificationScheduler({
        storageDir,
        limits: { maxConcurrent: 1, workerBudget: 4, lockWaitTimeoutMs: 5_000, runTimeoutMs: 20_000 },
        sweepIntervalMs: 20,
      });
    const first = make();
    first.start();
    const outcome = await first.run(repoSpec(repo, 'job-restart', { requestId: 'req-restart' }));
    await first.dispose();
    const second = make();
    second.start();
    const status = second.attemptStatus({ requestId: 'req-restart' });
    expect(status.state).toBe('completed');
    expect(status.runId).toBe(outcome.runId);
    expect(status.outcome?.outputSha256).toBe(outcome.outputSha256);
    await second.dispose();
  });

  it('round-trips persisted per-step checks through a reload', async () => {
    const storageDir = join(tempDir(), 'verify');
    const cwd = tempDir();
    const checks = [
      {
        command: 'npm run build',
        status: 'reused',
        ran: false,
        exitCode: null,
        signal: null,
        durationMs: 0,
        reusedFromRunId: 'run-prior',
        reuseRefusal: null,
      },
      {
        command: 'npm run config:docs',
        status: 'passed',
        ran: true,
        exitCode: 0,
        signal: null,
        durationMs: 12,
        reusedFromRunId: null,
        reuseRefusal: null,
      },
    ];
    seedPersistedAttempt(storageDir, completedAttempt('req-checks', cwd, { checks }));
    const scheduler = loadedScheduler(storageDir);
    const status = scheduler.attemptStatus({ requestId: 'req-checks' });
    expect(status.state).toBe('completed');
    expect(status.runId).toBe('run-req-checks');
    expect(status.outcome?.checks).toEqual(checks);
    await scheduler.dispose();
  });

  it('keeps across a restart whether the lane moved, whether a tracked file changed and whether the shutdown ended a run (#703)', async () => {
    const storageDir = join(tempDir(), 'verify');
    const cwd = tempDir();
    seedPersistedAttempt(storageDir, completedAttempt('req-moved', cwd, { laneMoved: true, endedByShutdown: true, trackedChanged: true }));
    const moved = loadedScheduler(storageDir);
    expect(moved.attemptStatus({ requestId: 'req-moved' }).outcome).toMatchObject({ laneMoved: true, endedByShutdown: true, trackedChanged: true });
    await moved.dispose();
    const older = join(tempDir(), 'verify');
    seedPersistedAttempt(older, completedAttempt('req-older', cwd, {}));
    const before = loadedScheduler(older);
    const outcome = before.attemptStatus({ requestId: 'req-older' }).outcome;
    expect(outcome?.laneMoved).toBe(false);
    expect(outcome).not.toHaveProperty('endedByShutdown');
    expect(outcome).not.toHaveProperty('trackedChanged');
    await before.dispose();
  });

  it('drops a checks list with one malformed entry, keeping the outcome', async () => {
    const storageDir = join(tempDir(), 'verify');
    const cwd = tempDir();
    seedPersistedAttempt(
      storageDir,
      completedAttempt('req-bad-checks', cwd, {
        checks: [
          { command: 'npm run build', status: 'reused', ran: false, durationMs: 0 },
          { command: 7, status: 'passed', ran: true, durationMs: 1 },
        ],
      }),
    );
    const scheduler = loadedScheduler(storageDir);
    const status = scheduler.attemptStatus({ requestId: 'req-bad-checks' });
    expect(status.state).toBe('completed');
    expect(status.outcome?.command).toBe('npm run build && npm run config:docs');
    expect(status.outcome?.checks).toBeUndefined();
    await scheduler.dispose();
  });

  it('rejects a malformed request_id loud, before any admission', async () => {
    const { scheduler } = makeScheduler();
    scheduler.start();
    await expect(
      scheduler.submit(headedSpec('job-bad-id', 'a'.repeat(40), undefined, 'bad id!')),
    ).rejects.toThrow(/request_id/);
    expect(scheduler.inFlightCount()).toBe(0);
    expect(scheduler.activeCount()).toBe(0);
  });

  it('P41 positive real childless spawn retains exact no-start identity without start hooks frames or restart replay', async () => {
    const storageDir = join(tempDir(), 'verify'); const cwd = join(tempDir(), 'does-not-exist');
    const records: VerificationRecord[] = []; const frames: VerificationProgress[] = []; let spawns = 0;
    const make = () => new VerificationScheduler({ storageDir,
      limits: { maxConcurrent: 1, workerBudget: 4, lockWaitTimeoutMs: 5000, runTimeoutMs: 20000 },
      record: (record) => { if (!records.some((old) => old.kind === record.kind && old.payload['run_id'] === record.payload['run_id'])) records.push(record); },
      onSpawn: () => { spawns += 1; }, sweepIntervalMs: 20, disposeGraceMs: 500 });
    const spec = { jobId: 'P41-original-job', requestId: 'P41-original-request', scope: 'full', command: 'printf never-replayed', cwd, head: null };
    const first = make(); first.start();
    try {
      await expect(first.submit(spec, (frame) => { frames.push(frame); })).rejects.toThrow(/ENOENT/);
      expect(spawns).toBe(0); expect(frames.some((frame) => frame.type === 'started')).toBe(false);
      expect(records.some((record) => record.kind === 'verification.started')).toBe(false);
      const noStart = records.find((record) => record.kind === 'verification.no-start')!;
      expect(noStart).toBeDefined(); expect(noStart.payload).toMatchObject({ request_ids: ['P41-original-request'], cwd, command: spec.command, head: null, started: false, reason: 'spawn_failed' });
      const status = first.attemptStatus({ requestId: spec.requestId });
      expect(status).toMatchObject({ state: 'admission-failed', started: false, runId: noStart.payload['run_id'], cwd, head: null, error: { code: 'spawn_failed' } });
      await expect(first.submit(spec)).rejects.toThrow(/ENOENT/);
      await first.dispose();
      const second = make(); second.start();
      try {
        expect(second.attemptStatus({ requestId: spec.requestId })).toMatchObject({ started: false, runId: status.runId, error: { code: 'spawn_failed' } });
        await expect(second.submit(spec)).rejects.toThrow(/ENOENT/);
        expect(records.filter((record) => record.kind === 'verification.no-start')).toHaveLength(1); expect(spawns).toBe(0);
      } finally { await second.dispose(); }
    } finally { await first.dispose(); }
  });

  it('starts idempotently and keeps the holder file inside the instance storage dir', async () => {
    const { scheduler, storageDir } = makeScheduler();
    scheduler.start();
    scheduler.start();
    const lease = await scheduler.acquire(spec('job-a'));
    scheduler.release(lease);
    expect(existsSync(join(storageDir, 'scheduler.json'))).toBe(true);
  });
});

it('records every verification event with its command lines masked while the run keeps and spawns the raw command (#534 R2)', async () => {
  const secret = 'Kq7ZmW3xP9tR2vLd8Nc4';
  const repo = makeRepo();
  const { scheduler, records } = makeScheduler();
  scheduler.start();
  const command = `node -e "process.exit(0)" -- --token ${secret}`;
  const masked = 'node -e "process.exit(0)" -- --token [REDACTED]';
  try {
    const outcome = await scheduler.submit(repoSpec(repo, 'job-mask', { command, requestId: 'mask-request' }));
    // The run is the raw command: it ran, and its outcome (the caller's own) names it.
    expect(outcome).toMatchObject({ ok: true, exitCode: 0, command });
    const byKind = (kind: string) => records.filter((record) => record.kind === kind);
    for (const kind of ['verification.requested', 'verification.started', 'verification.process-started', 'verification.completed']) {
      expect(byKind(kind), kind).toHaveLength(1);
    }
    expect(byKind('verification.requested')[0]!.payload['command']).toBe(masked);
    expect(byKind('verification.started')[0]!.payload['command']).toBe(masked);
    expect(byKind('verification.process-started')[0]!.payload).toMatchObject({
      command: masked, process_command: `/bin/sh -c ${masked}`, step_command: masked,
    });
    expect(byKind('verification.completed')[0]!.payload['command']).toBe(masked);
    // Nothing the run published carries the credential, the dedupe key and the per-step checks included.
    for (const record of records) {
      expect(JSON.stringify(record), record.kind).not.toContain(secret);
      for (const field of ['command', 'process_command', 'step_command', 'dedupe_key']) {
        if (record.payload[field] !== undefined) expect(String(record.payload[field]), `${record.kind}.${field}`).toContain('[REDACTED]');
      }
    }
    // The shape is unchanged for a command that carries nothing to mask.
    const clean = await scheduler.submit(repoSpec(repo, 'job-clean', { requestId: 'clean-request' }));
    expect(clean).toMatchObject({ ok: true });
    expect(records.filter((record) => record.kind === 'verification.started' && record.jobId === 'job-clean')[0]!.payload['command']).toBe('node -e "process.exit(0)"');
  } finally { await scheduler.dispose(); }
});

it('records a planned run with its per-step checks masked while the run keeps the raw steps (#534 R2)', async () => {
  // `planCommand` decomposes this chain into two steps and records a check per step in the completed outcome; the
  // recorded event must carry each check's command masked, not only the outcome's top-level command line.
  const secret = 'Kq7ZmW3xP9tR2vLd8Nc4';
  const repo = makeRepo();
  repo.commitFile('package.json', `${JSON.stringify({ name: 'verify-fixture', private: true, scripts: { build: 'node -e "process.exit(0)"' } }, null, 2)}\n`);
  const { scheduler, records } = makeScheduler();
  scheduler.start();
  const command = `npm run build && node verify.mjs pass --token ${secret}`;
  const secondStep = 'node verify.mjs pass --token [REDACTED]';
  try {
    const outcome = await scheduler.submit(repoSpec(repo, 'job-checks', { command, requestId: 'checks-request', scope: 'docs' }));
    // The run itself is the raw chain: its outcome (the caller's own) names it and carries both raw steps.
    expect(outcome.command).toBe(command);
    expect(outcome.checks?.map((check) => check.command)).toEqual(['npm run build', `node verify.mjs pass --token ${secret}`]);
    const completed = records.filter((record) => record.kind === 'verification.completed' && record.jobId === 'job-checks');
    expect(completed).toHaveLength(1);
    const checks = completed[0]!.payload['checks'] as { command: string }[];
    expect(checks).toHaveLength(2);
    expect(checks.map((check) => check.command)).toEqual(['npm run build', secondStep]);
    for (const check of checks) expect(check.command).not.toContain(secret);
    expect(JSON.stringify(records)).not.toContain(secret);
  } finally { await scheduler.dispose(); }
});

it('records a credential-bearing no-start refusal with its command masked (#534 R2)', async () => {
  // A run that cannot spawn never emits `verification.started`; its `verification.no-start` record is written at a
  // direct record site, and it carries the scope's command. That site masks too.
  const secret = 'Kq7ZmW3xP9tR2vLd8Nc4';
  const { scheduler, records } = makeScheduler();
  scheduler.start();
  const command = `node verify.mjs pass --token ${secret}`;
  const cwd = join(tempDir(), 'does-not-exist');
  try {
    await expect(scheduler.submit({ jobId: 'job-no-start', scope: 'full', command, cwd, head: null, requestId: 'no-start-request' }))
      .rejects.toThrow(/ENOENT/u);
    const noStart = records.filter((record) => record.kind === 'verification.no-start');
    expect(noStart).toHaveLength(1);
    expect(noStart[0]!.payload).toMatchObject({ request_ids: ['no-start-request'], cwd, command: 'node verify.mjs pass --token [REDACTED]', started: false, reason: 'spawn_failed' });
    expect(JSON.stringify(records)).not.toContain(secret);
  } finally { await scheduler.dispose(); }
});

// Issue #645: a scope is long by how long it ran, not only by a configured
// name. A run's recorded duration comes from the injected clock: the test
// moves it while the real child runs, so no case waits real minutes.
describe('verification scheduler — long by recorded duration (#645)', () => {
  const MINUTE = 60_000;
  type Spec = Parameters<VerificationScheduler['submit']>[0];

  interface Timed {
    readonly scheduler: VerificationScheduler;
    readonly records: VerificationRecord[];
    readonly logs: { readonly level: string; readonly msg: string }[];
    readonly storageDir: string;
    /** Move the scheduler's clock forward. */
    advance(ms: number): void;
  }

  function timedScheduler(opts: {
    storageDir?: string;
    maxConcurrent?: number;
    workerBudget?: number;
    longScopes?: readonly string[];
    runTimeoutMs?: number;
  } = {}): Timed {
    let offset = 0;
    const records: VerificationRecord[] = [];
    const logs: { level: string; msg: string }[] = [];
    const storageDir = opts.storageDir ?? join(tempDir(), 'verify');
    const scheduler = new VerificationScheduler({
      storageDir,
      limits: {
        maxConcurrent: opts.maxConcurrent ?? 2,
        workerBudget: opts.workerBudget ?? 8,
        // Far past every clock jump below, so no queued wait expires in a case.
        lockWaitTimeoutMs: 3_600_000,
        runTimeoutMs: opts.runTimeoutMs ?? 3_600_000,
        ...(opts.longScopes === undefined ? {} : { longScopes: opts.longScopes }),
      },
      record: (record) => records.push(record),
      log: (level, msg) => { logs.push({ level, msg }); },
      sweepIntervalMs: 2_000_000,
      killGraceMs: 100,
      disposeGraceMs: 500,
      now: () => Date.now() + offset,
    });
    return { scheduler, records, logs, storageDir, advance: (ms) => { offset += ms; } };
  }

  let submissions = 0;
  /** A submission of `scope` in `repo` (`null` = no repository identity) that
   * binds no head, so the runner never compares one. */
  function request(scope: string, repo: string | null = 'app', overrides: Partial<Spec> = {}): Spec {
    submissions += 1;
    return {
      jobId: `job-645-${submissions}`,
      scope,
      command: 'true',
      cwd: process.cwd(),
      head: null,
      ...(repo === null ? {} : { repo }),
      ...overrides,
    };
  }

  /** Complete one real run that the injected clock says took `ms`. */
  async function completeRun(timed: Timed, scope: string, ms: number, repo: string | null = 'app'): Promise<void> {
    const outcome = await timed.scheduler.submit(request(scope, repo), (frame) => {
      if (frame.type === 'started') timed.advance(ms);
    });
    expect(outcome).toMatchObject({ ok: true, timedOut: false });
    expect(outcome.durationMs).toBeGreaterThanOrEqual(ms);
  }

  /** One real run that fails, which the injected clock says took `ms`. */
  async function failRun(timed: Timed, scope: string, ms: number): Promise<void> {
    const outcome = await timed.scheduler.submit(request(scope, 'app', { command: 'false' }), (frame) => {
      if (frame.type === 'started') timed.advance(ms);
    });
    expect(outcome).toMatchObject({ ok: false, exitCode: 1, timedOut: false });
    expect(outcome.durationMs).toBeGreaterThanOrEqual(ms);
  }

  /** The class an idle scheduler admits `scope` as, read from its `queued`
   * frame; the slot is handed straight back. */
  async function admittedClass(timed: Timed, scope: string, repo: string | null = 'app'): Promise<unknown> {
    const frames: VerificationProgress[] = [];
    const lease = await timed.scheduler.acquire(request(scope, repo), (frame) => { frames.push(frame); });
    timed.scheduler.release(lease);
    return (frames[0] as { readonly class?: unknown } | undefined)?.class;
  }

  /** A queued or granted lease request, observable without awaiting it. */
  function pending(timed: Timed, spec: Spec): { lease: VerificationLease | null; readonly frames: VerificationProgress[] } {
    const state: { lease: VerificationLease | null; readonly frames: VerificationProgress[] } = { lease: null, frames: [] };
    timed.scheduler.acquire(spec, (frame) => { state.frames.push(frame); }).then(
      (lease) => { state.lease = lease; },
      () => {},
    );
    return state;
  }

  /** Whether the two-slot scheduler, idle on entry and on return, treats the
   * request as long, judged by admission alone: both slots are held, the
   * request queues ahead of a short one, and the first freed slot passes it by
   * for the short only when it is long. */
  async function treatedAsLong(timed: Timed, scope: string, repo: string | null = 'app'): Promise<boolean> {
    const first = await timed.scheduler.acquire(request('probe-holder', null));
    const second = await timed.scheduler.acquire(request('probe-holder', null));
    const candidate = pending(timed, request(scope, repo));
    const short = pending(timed, request('probe-short', null));
    await flush();
    timed.scheduler.release(first);
    await flush();
    const long = candidate.lease === null;
    // The freed slot went to exactly one of the two.
    expect(short.lease === null).toBe(!long);
    timed.scheduler.release(second);
    await flush();
    timed.scheduler.release(candidate.lease!);
    timed.scheduler.release(short.lease!);
    expect(timed.scheduler.activeCount()).toBe(0);
    return long;
  }

  /** A command that runs until the returned `finish` is called. */
  function gate(): { readonly command: string; finish(): void } {
    const marker = join(tempDir(), 'finish');
    return {
      command: `while [ ! -f '${marker}' ]; do sleep 0.02; done`,
      finish: () => writeFileSync(marker, ''),
    };
  }

  function recordedScopes(storageDir: string): { repo: string; scope: string; runs: unknown[] }[] {
    const file = join(storageDir, 'scope-durations.json');
    if (!existsSync(file)) return [];
    return (JSON.parse(readFileSync(file, 'utf8')) as { scopes: { repo: string; scope: string; runs: unknown[] }[] }).scopes;
  }

  it('an unlisted scope whose last run took six minutes is long: a second one is not admitted past a queued short, which takes the freed slot at once', async () => {
    const timed = timedScheduler();
    try {
      await completeRun(timed, 'gate-tail', 6 * MINUTE);
      const first = await timed.scheduler.acquire(request('gate-tail'));
      const other = await timed.scheduler.acquire(request('focused'));
      const second = pending(timed, request('gate-tail'));
      const short = pending(timed, request('static'));
      await flush();
      expect(timed.scheduler.queuedCount()).toBe(2);
      // One long run holds a slot; the other frees. The short behind the second long takes it.
      timed.scheduler.release(other);
      await flush();
      expect(short.lease).not.toBeNull();
      expect(second.lease).toBeNull();
      expect(timed.scheduler.queuedCount()).toBe(1);
      // Each `queued` frame names the class the request was judged as.
      expect(second.frames[0]).toMatchObject({ type: 'queued', position: 1, class: 'long' });
      expect(short.frames[0]).toMatchObject({ type: 'queued', position: 2, class: 'short' });
      timed.scheduler.release(first);
      await flush();
      expect(second.lease).not.toBeNull();
      timed.scheduler.release(short.lease!);
      timed.scheduler.release(second.lease!);
    } finally { await timed.scheduler.dispose(); }
  });

  it('is short again after three successful runs under five minutes', async () => {
    const timed = timedScheduler();
    try {
      await completeRun(timed, 'gate', 5 * MINUTE);
      expect(await treatedAsLong(timed, 'gate')).toBe(true);
      await completeRun(timed, 'gate', 4 * MINUTE);
      await completeRun(timed, 'gate', 4 * MINUTE);
      // The long run is still one of the last three.
      expect(await treatedAsLong(timed, 'gate')).toBe(true);
      await completeRun(timed, 'gate', 4 * MINUTE);
      expect(await treatedAsLong(timed, 'gate')).toBe(false);
      // One long run among the last three is enough again.
      await completeRun(timed, 'gate', 6 * MINUTE);
      expect(await treatedAsLong(timed, 'gate')).toBe(true);
    } finally { await timed.scheduler.dispose(); }
  });

  it('keeps a scope long through quick failed runs, and drops it after quick successful ones', async () => {
    const timed = timedScheduler();
    try {
      await completeRun(timed, 'gate', 25 * MINUTE);
      // Runs that fail in seconds (a lint error, say) say nothing about how long the scope takes.
      for (let run = 0; run < 3; run += 1) await failRun(timed, 'gate', 40_000);
      expect(await treatedAsLong(timed, 'gate')).toBe(true);
      for (let run = 0; run < 3; run += 1) await completeRun(timed, 'gate', 40_000);
      expect(await treatedAsLong(timed, 'gate')).toBe(false);
      // A run that failed only after five minutes did take that long.
      await failRun(timed, 'slow-failure', 6 * MINUTE);
      expect(await treatedAsLong(timed, 'slow-failure')).toBe(true);
    } finally { await timed.scheduler.dispose(); }
  });

  it('counts a recorded run of exactly five minutes as long, and one a millisecond shorter as short', async () => {
    const storageDir = join(tempDir(), 'verify');
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(join(storageDir, 'scope-durations.json'), JSON.stringify({
      version: 1,
      scopes: [300_000, 299_999].map((durationMs) => ({
        repo: 'app', scope: `took-${durationMs}`, runs: [{ duration_ms: durationMs, timed_out: false }],
      })),
    }));
    const timed = timedScheduler({ storageDir });
    try {
      expect(await treatedAsLong(timed, 'took-300000')).toBe(true);
      expect(await treatedAsLong(timed, 'took-299999')).toBe(false);
      // The rule was read from the record alone: nothing ran.
      expect(timed.records).toEqual([]);
    } finally { await timed.scheduler.dispose(); }
  });

  it('classes a scope long when the run timeout cut its run, however short that timeout is', async () => {
    const timed = timedScheduler({ runTimeoutMs: 300 });
    try {
      const outcome = await timed.scheduler.submit(request('stuck', 'app', { command: 'sleep 30' }));
      expect(outcome).toMatchObject({ ok: false, timedOut: true });
      expect(outcome.durationMs).toBeLessThan(5 * MINUTE);
      expect(await treatedAsLong(timed, 'stuck')).toBe(true);
    } finally { await timed.scheduler.dispose(); }
  });

  it('classes the same scope name in two repositories independently, and a request with no repository by name only', async () => {
    const timed = timedScheduler();
    try {
      await completeRun(timed, 'full', 30 * MINUTE, 'service');
      await completeRun(timed, 'full', 30_000, 'website');
      expect(await treatedAsLong(timed, 'full', 'service')).toBe(true);
      expect(await treatedAsLong(timed, 'full', 'website')).toBe(false);
      expect(await treatedAsLong(timed, 'full', null)).toBe(false);
      // A run that names no repository teaches nothing.
      await completeRun(timed, 'nameless', 30 * MINUTE, null);
      expect(await treatedAsLong(timed, 'nameless', null)).toBe(false);
      expect(recordedScopes(timed.storageDir).map((entry) => `${entry.repo}/${entry.scope}`))
        .toEqual(['service/full', 'website/full']);
    } finally { await timed.scheduler.dispose(); }
  });

  it('with no history a scope is short, and a name listed in long_scopes is long', async () => {
    const timed = timedScheduler({ longScopes: ['full'] });
    try {
      expect(await admittedClass(timed, 'focused')).toBe('short');
      expect(await admittedClass(timed, 'full')).toBe('long');
      expect(await admittedClass(timed, 'full', null)).toBe('long');
      // The listed name stays long however fast it ran.
      for (let run = 0; run < 3; run += 1) await completeRun(timed, 'full', 1_000);
      expect(await admittedClass(timed, 'full')).toBe('long');
    } finally { await timed.scheduler.dispose(); }
  });

  it('with long_scopes empty, a long-by-evidence run shares both slots with a short one, and a second long takes the kept slot only when no short is queued', async () => {
    const timed = timedScheduler();
    try {
      await completeRun(timed, 'slow', 20 * MINUTE);
      const long = await timed.scheduler.acquire(request('slow'));
      const short = await timed.scheduler.acquire(request('focused'));
      expect(timed.scheduler.activeCount()).toBe(2);
      const secondLong = pending(timed, request('slow'));
      const secondShort = pending(timed, request('static'));
      await flush();
      expect(timed.scheduler.queuedCount()).toBe(2);
      timed.scheduler.release(long);
      await flush();
      // The queued short gets the freed slot, ahead of the long that queued first.
      expect(secondShort.lease).not.toBeNull();
      expect(secondLong.lease).toBeNull();
      // No short is queued any more: the long takes the next slot beside a short (#651).
      timed.scheduler.release(short);
      await flush();
      expect(secondLong.lease).not.toBeNull();
      expect(timed.scheduler.activeCount()).toBe(2);
      timed.scheduler.release(secondShort.lease!);
      // And the same on an arrival: one long holds, nothing is queued, the next long runs at once.
      const arrival = await timed.scheduler.acquire(request('slow'));
      expect(timed.scheduler.activeCount()).toBe(2);
      expect(timed.scheduler.queuedCount()).toBe(0);
      timed.scheduler.release(arrival);
      timed.scheduler.release(secondLong.lease!);
    } finally { await timed.scheduler.dispose(); }
  });

  it('keeps no slot at an effective concurrency of 1: a long-by-evidence run takes the only slot', async () => {
    for (const limits of [{ maxConcurrent: 1 }, { maxConcurrent: 4, workerBudget: 1 }]) {
      const timed = timedScheduler(limits);
      try {
        expect(timed.scheduler.concurrencyLimit).toBe(1);
        await completeRun(timed, 'slow', 20 * MINUTE);
        const frames: VerificationProgress[] = [];
        const long = await timed.scheduler.acquire(request('slow'), (frame) => { frames.push(frame); });
        expect(frames[0]).toMatchObject({ type: 'queued', position: 0, class: 'long', limit: 1 });
        const short = pending(timed, request('focused'));
        await flush();
        expect(short.lease).toBeNull();
        timed.scheduler.release(long);
        await flush();
        expect(short.lease).not.toBeNull();
        timed.scheduler.release(short.lease!);
        expect(await admittedClass(timed, 'slow')).toBe('long');
      } finally { await timed.scheduler.dispose(); }
    }
  });

  it('reads a waiter\'s class when capacity is decided: a run that finishes long changes how its queued sibling is treated', async () => {
    const timed = timedScheduler();
    try {
      const holder = await timed.scheduler.acquire(request('focused'));
      const running = gate();
      const first = timed.scheduler.submit(request('gate', 'app', { command: running.command }));
      await waitFor(() => timed.records.some((record) => record.kind === 'verification.started'));
      const siblingFrames: VerificationProgress[] = [];
      const sibling = timed.scheduler.submit(request('gate'), (frame) => { siblingFrames.push(frame); });
      const short = pending(timed, request('static'));
      await flush();
      expect(timed.scheduler.queuedCount()).toBe(2);
      timed.advance(6 * MINUTE);
      running.finish();
      expect((await first).durationMs).toBeGreaterThanOrEqual(6 * MINUTE);
      await waitFor(() => short.lease !== null);
      // The freed slot went to the short behind the sibling, which is long now.
      expect(timed.scheduler.queuedCount()).toBe(1);
      expect(siblingFrames.some((frame) => frame.type === 'started')).toBe(false);
      // Nothing was recorded when the sibling queued, so its `queued` frame said short.
      expect(siblingFrames[0]).toMatchObject({ type: 'queued', position: 1, class: 'short' });
      timed.scheduler.release(holder);
      expect((await sibling).ok).toBe(true);
      expect(siblingFrames.find((frame) => frame.type === 'started')).toMatchObject({ class: 'long' });
      timed.scheduler.release(short.lease!);
    } finally { await timed.scheduler.dispose(); }
  });

  it('remembers a long run across a restart, with no new run', async () => {
    const before = timedScheduler();
    try {
      await completeRun(before, 'gate-tail', 6 * MINUTE);
    } finally { await before.scheduler.dispose(); }
    const after = timedScheduler({ storageDir: before.storageDir });
    try {
      expect(await treatedAsLong(after, 'gate-tail')).toBe(true);
      expect(after.records).toEqual([]);
    } finally { await after.scheduler.dispose(); }
  });

  it('keeps at most 500 scopes, dropping the least recently updated, on load and on write', async () => {
    const storageDir = join(tempDir(), 'verify');
    mkdirSync(storageDir, { recursive: true });
    writeFileSync(join(storageDir, 'scope-durations.json'), JSON.stringify({
      version: 1,
      scopes: Array.from({ length: 501 }, (_, index) => ({
        repo: 'app', scope: `scope-${index}`, runs: [{ duration_ms: 6 * MINUTE, timed_out: false }],
      })),
    }));
    const timed = timedScheduler({ storageDir });
    try {
      // 501 were on disk: the stalest (the first) is not loaded.
      expect(await treatedAsLong(timed, 'scope-1')).toBe(true);
      expect(await treatedAsLong(timed, 'scope-0')).toBe(false);
      // A new run of an old scope makes it the most recently updated ...
      await completeRun(timed, 'scope-1', 1_000);
      // ... so one more scope drops the next stalest one instead.
      await completeRun(timed, 'scope-new', 6 * MINUTE);
      const kept = recordedScopes(storageDir).map((entry) => entry.scope);
      expect(kept).toHaveLength(500);
      expect(kept).not.toContain('scope-2');
      expect(kept.slice(-2)).toEqual(['scope-1', 'scope-new']);
      expect(await treatedAsLong(timed, 'scope-2')).toBe(false);
      expect(await treatedAsLong(timed, 'scope-1')).toBe(true);
      expect(await treatedAsLong(timed, 'scope-3')).toBe(true);
    } finally { await timed.scheduler.dispose(); }
  });

  it('starts empty and says so when the durations file is missing, unreadable or the wrong shape, and never throws', async () => {
    const missing = timedScheduler();
    await missing.scheduler.dispose();
    expect(missing.logs.filter((entry) => /run durations/u.test(entry.msg)).map((entry) => entry.level)).toEqual(['info']);
    const damaged: readonly ((file: string) => void)[] = [
      (file) => writeFileSync(file, '{"version": 1, "scopes": [{'),
      (file) => writeFileSync(file, JSON.stringify({ version: 2, scopes: [] })),
      (file) => writeFileSync(file, JSON.stringify({ version: 1, scopes: [{ repo: 'app', scope: 'gate', runs: 'long' }] })),
      (file) => writeFileSync(file, 'null'),
      // Present but not a file at all: the read fails, and so does every rename onto it.
      (file) => mkdirSync(file),
    ];
    for (const [index, damage] of damaged.entries()) {
      const storageDir = join(tempDir(), 'verify');
      mkdirSync(storageDir, { recursive: true });
      damage(join(storageDir, 'scope-durations.json'));
      const timed = timedScheduler({ storageDir });
      try {
        expect(timed.logs.filter((entry) => /run durations/u.test(entry.msg)).map((entry) => entry.level)).toEqual(['warn']);
        expect(await treatedAsLong(timed, 'gate')).toBe(false);
        // It still learns from the next run.
        await completeRun(timed, 'gate', 6 * MINUTE);
        expect(await treatedAsLong(timed, 'gate')).toBe(true);
        await completeRun(timed, 'gate', 6 * MINUTE);
        // Only the last target cannot be replaced; its two failed writes are logged and leave nothing behind.
        const unwritable = index === damaged.length - 1;
        expect(timed.logs.filter((entry) => entry.level === 'error' && /run durations write failed/u.test(entry.msg)))
          .toHaveLength(unwritable ? 2 : 0);
        expect(readdirSync(storageDir).filter((name) => name.startsWith('scope-durations.json.tmp-'))).toEqual([]);
      } finally { await timed.scheduler.dispose(); }
    }
  });

  it('records nothing for a cancelled run, a run that never started, a duplicate attachment or a run a shutdown cut short', async () => {
    const timed = timedScheduler();
    const repo = makeRepo();
    try {
      // One submission, two callers: one run, one remembered duration.
      const shared = gate();
      const submission = request('gate', 'app', { command: shared.command });
      const original = timed.scheduler.submit(submission);
      await waitFor(() => timed.records.some((record) => record.kind === 'verification.started'));
      const duplicate = timed.scheduler.submit(submission);
      await waitFor(() => timed.records.some((record) => record.kind === 'verification.attached'));
      timed.advance(6 * MINUTE);
      shared.finish();
      await Promise.all([original, duplicate]);
      expect(recordedScopes(timed.storageDir)).toMatchObject([{ repo: 'app', scope: 'gate' }]);
      expect(recordedScopes(timed.storageDir)[0]!.runs).toHaveLength(1);
      expect(await treatedAsLong(timed, 'gate')).toBe(true);
      // Runs that never started (the lane head moved) leave the long record as
      // it was.
      for (let run = 0; run < 3; run += 1) {
        const moved = await timed.scheduler.submit(request('gate', 'app', { cwd: repo.path, head: 'a'.repeat(40) }));
        expect(moved.error).toContain('head_changed');
      }
      expect(await treatedAsLong(timed, 'gate')).toBe(true);
      // A running run that is cancelled after six minutes says nothing about its scope.
      const cancelled = request('cancelled', 'app', { command: 'sleep 30' });
      const ended = timed.scheduler.submit(cancelled);
      await waitFor(() => timed.records.some((record) => record.kind === 'verification.started' && record.jobId === cancelled.jobId));
      timed.advance(6 * MINUTE);
      await timed.scheduler.cancelJob(cancelled.jobId, { by: 'owner', reason: 'stop' });
      await ended;
      expect(await treatedAsLong(timed, 'cancelled')).toBe(false);
      // Nor does a queued run cancelled before it spawns.
      const holders = [await timed.scheduler.acquire(request('focused')), await timed.scheduler.acquire(request('focused'))];
      const waiting = request('queued-only');
      const refused = timed.scheduler.submit(waiting).catch((error: unknown) => error);
      await flush();
      await timed.scheduler.cancelJob(waiting.jobId, { by: 'owner', reason: 'stop' });
      expect(await refused).toBeInstanceOf(VerificationCancelledError);
      for (const holder of holders) timed.scheduler.release(holder);
      // Nor does a run the shutdown ends.
      const cut = request('cut-short', 'app', { command: 'sleep 30' });
      const interrupted = timed.scheduler.submit(cut).catch((error: unknown) => error);
      await waitFor(() => timed.records.some((record) => record.kind === 'verification.started' && record.jobId === cut.jobId));
      timed.advance(6 * MINUTE);
      await timed.scheduler.dispose();
      await interrupted;
      expect(recordedScopes(timed.storageDir).map((entry) => entry.scope)).toEqual(['gate']);
      expect(recordedScopes(timed.storageDir)[0]!.runs).toHaveLength(1);
    } finally { await timed.scheduler.dispose(); }
  });
});
