import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, ReviewRequestConflictError } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { loadConfig, type Role } from '../src/config.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { DispatchService } from '../src/dispatch/service.js';
import { WaveRunner } from '../src/dispatch/perkins.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import { INTERRUPTED_DISPATCH_NOTE, reconcileInterruptedDispatches } from '../src/dispatch/interrupted-dispatch.js';
import type { ObservedToolResult } from '../src/dispatch/blind-input.js';
import type { WorkerPoolOccupancy } from '../src/dispatch/review-request.js';
import { DISK_FLOOR_READ_TIMEOUT_MS, DiskFloorGate, GIB, type DiskSpace } from '../src/maintenance/disk.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { PacingGate } from '../src/runtime/pacing.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import type { SessionStore } from '../src/sessions/store.js';
import type { LogLevel } from '../src/logger.js';
import type { AgentCapabilities, AgentHandle, SpawnOptions } from '../src/runtime/types.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * #678: a lane asks for a tracked review with a `request_id` and is answered
 * once the review job is on the record, not once a worker slot frees. It
 * reads the request back (accepted, queued, admitted, delivered, stopped,
 * failed); the same request again starts no second reviewer; only a
 * delivery GC counts is coverage. Disposable fixtures, no paid reviewer.
 */

const TOKEN = 'review-request-token';
const PR = 'https://git.example.invalid/o/r/pull/678';
const TARGET = 'f'.repeat(40);
const BASE = 'a'.repeat(40);
const CAPS: AgentCapabilities = {
  streaming: true, steer: 'native', resume: 'file', images: false, thinking: false, thinkingLevelControl: false, followUp: false,
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

/** A point a fake reviewer waits at until the test lets it through. */
class Hold {
  private held: Promise<void> | null = null;
  private let: () => void = () => {};
  close(): void { this.held = new Promise<void>((resolveHold) => { this.let = resolveHold; }); }
  open(): void { this.held = null; this.let(); }
  pass(): Promise<void> { return this.held ?? Promise.resolve(); }
}

interface Harness {
  port: number;
  readonly ledger: LedgerApi;
  readonly worktrees: InMemoryWorktreePort;
  readonly spawner: (role: Role, options?: SpawnOptions) => Promise<AgentHandle>;
  readonly prompts: readonly string[];
  readonly logs: readonly { readonly level: LogLevel; readonly msg: string; readonly fields?: Record<string, unknown> }[];
  /** Minion spawns that went through, counted per job (by the prompt). */
  readonly spawnsFor: (jobId: string) => number;
  /** A minion spawn waits here for its worker slot, as at a full pool… */
  readonly slot: Hold;
  /** …then, holding the slot, here while its session starts… */
  readonly start: Hold;
  /** …and its briefing turn here before it delivers. */
  readonly turn: Hold;
  pool: WorkerPoolOccupancy;
  readonly repo: FixtureRepo;
  /** The same ledger file opened afresh, as by a restarted service. */
  readonly reopen: () => LedgerApi;
}

async function boot(opts: {
  readonly sessionToolResults?: (file: string | null) => readonly ObservedToolResult[] | null;
  /** The server reads the ledger through this. */
  readonly serverLedger?: (ledger: LedgerApi) => LedgerApi;
  /** The dispatch reads and writes the ledger through this. */
  readonly serviceLedger?: (ledger: LedgerApi) => LedgerApi;
  /** Lane creation fails for this job. */
  readonly failLaneOf?: string;
  readonly diskFloor?: Pick<DiskFloorGate, 'admitLane'>;
  readonly workerGate?: PacingGate;
} = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-review-request-'));
  writeFileSync(join(dir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  mkdirSync(join(dir, 'wtroot'));
  const cfg = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  const worktrees = new InMemoryWorktreePort(join(dir, 'wtroot'), ledger);
  if (opts.failLaneOf !== undefined) {
    const create = worktrees.createJobWorktree.bind(worktrees);
    worktrees.createJobWorktree = async (input) => {
      if (input.jobId === opts.failLaneOf) throw new Error('worktree setup command timed out after 120000ms: sh scripts/fetch-deps.sh');
      return create(input);
    };
  }
  const prompts: string[] = [];
  const logs: { level: LogLevel; msg: string; fields?: Record<string, unknown> }[] = [];
  const slot = new Hold();
  const start = new Hold();
  const turn = new Hold();
  let spawns = 0;
  const spawner = async (role: Role, options?: SpawnOptions): Promise<AgentHandle> => {
    if (role === 'minion') {
      await slot.pass();
      options?.residentAdmitted?.();
      await start.pass();
    }
    spawns += 1;
    const id = `agent-${spawns}`;
    const sessionFile = join(dir, `${id}.jsonl`);
    writeFileSync(sessionFile, '');
    return {
      role, id, sessionFile, capabilities: CAPS,
      async prompt(text: string) {
        if (role !== 'minion') return;
        prompts.push(text);
        await turn.pass();
      },
      async steer() {}, async followUp() {},
      subscribe() { return () => {}; },
      health() { return { state: 'idle' as const, lastActivity: null, sessionFile }; },
      async dispose() {},
    };
  };
  const harness: Harness = {
    port: 0, ledger, worktrees, spawner, prompts, logs, slot, start, turn,
    spawnsFor: (jobId) => prompts.filter((prompt) => prompt.startsWith(`Dispatch briefing — job ${jobId}\n`)).length,
    pool: { capacity: 2, occupied: 2, queued: 1 },
    repo: makeFixtureRepo('fixture-review-request'),
    reopen: () => new LedgerApi(db.handle, { bus: new EventBus({}) }),
  };
  const dispatch = new DispatchService({
    ledger: opts.serviceLedger === undefined ? ledger : opts.serviceLedger(ledger),
    worktrees, spawner,
    allowUnboundBlindPackages: true,
    residency: () => harness.pool,
    ...(opts.diskFloor !== undefined ? { diskFloor: opts.diskFloor } : {}),
    ...(opts.workerGate !== undefined ? { workerGate: opts.workerGate } : {}),
    ...(opts.sessionToolResults !== undefined ? { sessionToolResults: opts.sessionToolResults } : {}),
    log: (level, msg, fields) => { logs.push({ level, msg, ...(fields !== undefined ? { fields } : {}) }); },
  });
  const wave = new WaveRunner({ ledger, worktrees, spawner, bus });
  const server = createDispatchServer({
    pendingProducerBlockers: () => [], config: cfg, dispatch, wave,
    ledger: opts.serverLedger === undefined ? ledger : opts.serverLedger(ledger),
    log: (level, msg, fields) => { logs.push({ level, msg, ...(fields !== undefined ? { fields } : {}) }); },
  });
  const http: HttpServer = createServer((req, res) => {
    if (server.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
  closers.push(async () => {
    slot.open(); start.open(); turn.open();
    await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
    await wave.shutdown();
    db.close();
    harness.repo.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  harness.port = (http.address() as AddressInfo).port;
  return harness;
}

/** A ledger seen through a proxy that swaps the named methods. */
function swapping(ledger: LedgerApi, swaps: Readonly<Record<string, (target: LedgerApi) => unknown>>): LedgerApi {
  return new Proxy(ledger, {
    get(target, prop) {
      if (typeof prop === 'string' && Object.hasOwn(swaps, prop)) return swaps[prop]!(target);
      const value = Reflect.get(target, prop, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** Every call has a deadline: a request that waits for a worker slot fails
 * here instead of hanging the suite. */
async function call(port: number, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(5_000),
  });
  return { status: res.status, json: ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown> };
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(check()).toBe(true);
}

async function waitForState(h: Harness, jobId: string, state: string, stage?: string): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    last = (await call(h.port, 'GET', `/api/dispatch/jobs/${jobId}/review-request`)).json;
    if (last['state'] === state && (stage === undefined || last['stage'] === stage)) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect({ state: last['state'], stage: last['stage'] }).toEqual({ state, stage: stage ?? last['stage'] });
  return last;
}

async function dispatchParent(h: Harness): Promise<void> {
  const parent = await call(h.port, 'POST', '/api/dispatch', { job_id: 'parent', repo_path: h.repo.path, title: 'feature', briefing: 'Build the feature.' });
  expect(parent.status).toBe(202);
  await waitFor(() => h.ledger.latestJobEvent('parent', 'job.delivered') !== null);
}

const review = (h: Harness, id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  job_id: id,
  repo_path: h.repo.path,
  title: 'review (edges)',
  briefing: 'Review the change read-only.',
  deliverable: 'review',
  review_role: 'claims',
  target_ref: PR,
  target_sha: TARGET,
  parent_job_id: 'parent',
  request_id: `${id}-request`,
  ...extra,
});

const blindPackage = { base_sha: BASE, target_sha: TARGET, files: [{ path: 'src/feature.ts', content: 'export const privateBlindInput = 1;\n' }] };

describe('asynchronous review requests (#678)', () => {
  it('answers at acceptance while the reviewer waits for a worker slot, then reads back admitted and delivered', async () => {
    const h = await boot();
    await dispatchParent(h);
    h.slot.close();

    const accepted = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-edges'));
    expect(accepted.status).toBe(202);
    // Answered once the job is on the record, before any reviewer exists.
    expect(accepted.json).toMatchObject({
      job_id: 'rv-edges', request_id: 'rv-edges-request',
      readback: '/api/dispatch/jobs/rv-edges/review-request',
      admission: null, delivery: null, counts_as_coverage: false,
    });
    expect(['accepted', 'queued']).toContain(accepted.json['state']);
    expect(h.ledger.getJob('rv-edges')?.status).toBe('working');
    const queued = await waitForState(h, 'rv-edges', 'queued');
    expect(queued).toMatchObject({
      stage: 'worker-slot', queue: { gate: 'worker-slot', pool: { capacity: 2, occupied: 2, queued: 1 } },
      admission: null, counts_as_coverage: false,
    });
    expect(String(queued['reason'])).toContain('waiting for a worker slot: 2 of 2 in use, 1 waiting');
    expect(h.ledger.latestJobEvent('rv-edges', 'job.minion-spawned')).toBeNull();

    // The pool granted the slot: the reviewer is starting, no longer queued.
    h.start.close();
    h.turn.close();
    h.slot.open();
    expect(await waitForState(h, 'rv-edges', 'accepted')).toMatchObject({ stage: 'starting-reviewer', queue: null, admission: null });

    h.start.open();
    const admitted = await waitForState(h, 'rv-edges', 'admitted');
    expect(admitted).toMatchObject({
      stage: null, queue: null, delivery: null, counts_as_coverage: false,
      admission: { agent_id: expect.stringMatching(/^agent-/u), event_seq: expect.any(Number) },
    });

    h.turn.open();
    await waitFor(() => h.ledger.latestJobEvent('rv-edges', 'job.delivered') !== null);
    const delivered = await call(h.port, 'GET', '/api/dispatch/jobs/rv-edges/review-request');
    expect(delivered.status).toBe(200);
    expect(delivered.json).toMatchObject({
      state: 'delivered', stage: null, queue: null, counts_as_coverage: true, coverage_reason: 'report delivered',
      admission: admitted['admission'],
    });
    expect(h.spawnsFor('rv-edges')).toBe(1);
  });

  it('reads back queued at the disk floor and the worker gate, keeping the time it started waiting', async () => {
    const floor = new Hold();
    let floorQueued: ((info: { readonly reason: string; readonly position: number }) => void) | undefined;
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 1 });
    const h = await boot({
      workerGate: gate,
      diskFloor: {
        admitLane: async (input) => {
          if (input.jobId === 'rv-gates') {
            floorQueued = input.queued;
            input.queued?.({ reason: 'disk floor: 4 GB free, 10 GB needed', position: 1 });
            await floor.pass();
          }
          return { waitedMs: 0, done: () => {} };
        },
      },
    });
    await dispatchParent(h);
    floor.close();
    expect((await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-gates'))).status).toBe(202);
    const atFloor = await waitForState(h, 'rv-gates', 'queued');
    expect(atFloor).toMatchObject({ stage: 'disk-floor', queue: { gate: 'disk-floor', reason: 'disk floor: 4 GB free, 10 GB needed' } });
    // A new reason at the same gate, a moment later, keeps the time the wait began.
    await new Promise((resolve) => setTimeout(resolve, 15));
    floorQueued?.({ reason: 'disk floor: 6 GB free, 10 GB needed', position: 1 });
    const stillAtFloor = (await call(h.port, 'GET', '/api/dispatch/jobs/rv-gates/review-request')).json;
    expect(stillAtFloor).toMatchObject({ queue: { gate: 'disk-floor', reason: 'disk floor: 6 GB free, 10 GB needed' } });
    expect((stillAtFloor['queue'] as Record<string, unknown>)['since']).toBe((atFloor['queue'] as Record<string, unknown>)['since']);

    // Every worker turn is taken: past the floor, the request waits at the gate.
    const busy = await gate.acquireWorkerTurn({ id: 'busy', label: 'another lane', jobId: null });
    floor.open();
    const atGate = await waitForState(h, 'rv-gates', 'queued', 'worker-pacing');
    expect(atGate).toMatchObject({ queue: { gate: 'worker-pacing' }, admission: null });
    expect(String((atGate['queue'] as Record<string, unknown>)['reason'])).not.toBe('');

    busy.release();
    await waitFor(() => h.ledger.latestJobEvent('rv-gates', 'job.delivered') !== null);
    expect((await call(h.port, 'GET', '/api/dispatch/jobs/rv-gates/review-request')).json).toMatchObject({ state: 'delivered', counts_as_coverage: true });
    expect(h.spawnsFor('rv-gates')).toBe(1);
  });

  it('a request whose disk-floor read never answers (#625) shows on the floor queue while it waits, and is admitted and delivered once the read\'s deadline passes', async () => {
    const timers: { readonly ms: number; readonly run: () => void; cleared: boolean }[] = [];
    let hangs = false;
    const floor = new DiskFloorGate({
      floorGb: 10,
      volumes: [{ name: 'lanes', path: tmpdir() }],
      // A jammed I/O thread pool: statfs is asked and never answers.
      statfs: () => (hangs ? new Promise<DiskSpace>(() => {}) : Promise.resolve({ freeBytes: 115 * GIB, totalBytes: 500 * GIB })),
      device: async () => 'disk',
      pollMs: 60_000,
      setTimeout: ((run: () => void, ms: number) => {
        const timer = { ms, run, cleared: false };
        timers.push(timer);
        return Object.assign(timer, { unref: () => {} });
      }) as unknown as typeof setTimeout,
      clearTimeout: ((timer: { cleared: boolean } | undefined) => { if (timer !== undefined) timer.cleared = true; }) as unknown as typeof clearTimeout,
    });
    const h = await boot({ diskFloor: floor });
    await dispatchParent(h);
    hangs = true;

    // Answered at acceptance; the admission goes on in the background.
    expect((await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-floor-read'))).status).toBe(202);
    await waitFor(() => floor.view().length === 1);
    expect(floor.view()).toMatchObject([{
      id: 'rv-floor-read', jobId: 'rv-floor-read', queued: false,
      reason: 'waiting: GC is reading the free space against the 10 GB floor ([worktrees] min_free_disk_gb)',
    }]);
    expect(await waitForState(h, 'rv-floor-read', 'accepted', 'preparing-lane')).toMatchObject({ admission: null });
    expect(h.spawnsFor('rv-floor-read')).toBe(0);

    // The read's deadline passes: a disk that cannot be read holds no lane.
    const deadlines = timers.filter((timer) => timer.ms === DISK_FLOOR_READ_TIMEOUT_MS && !timer.cleared);
    expect(deadlines).toHaveLength(1);
    deadlines[0]!.run();
    await waitFor(() => h.ledger.latestJobEvent('rv-floor-read', 'job.delivered') !== null);
    expect((await call(h.port, 'GET', '/api/dispatch/jobs/rv-floor-read/review-request')).json).toMatchObject({ state: 'delivered', counts_as_coverage: true });
    expect(floor.view()).toEqual([]);
    expect(h.spawnsFor('rv-floor-read')).toBe(1);
  });

  it('the same request again starts no second reviewer; a changed or reused one is refused and writes nothing', async () => {
    const h = await boot();
    await dispatchParent(h);
    h.slot.close();
    const body = review(h, 'rv-intent');
    expect((await call(h.port, 'POST', '/api/dispatch', body)).status).toBe(202);
    await waitForState(h, 'rv-intent', 'queued');

    // The same request, its keys in another order: the record, not a new reviewer.
    const reordered = Object.fromEntries(Object.entries(body).reverse());
    const again = await call(h.port, 'POST', '/api/dispatch', reordered);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ replayed: true, job_id: 'rv-intent', request_id: 'rv-intent-request', state: 'queued' });

    const seqBefore = h.ledger.latestEventSeq();
    // The same review rebuilt with a different body: refused, but pointed at the review that exists.
    const changed = await call(h.port, 'POST', '/api/dispatch', { ...body, briefing: 'Review the change read-only, please.' });
    expect(changed.status).toBe(409);
    expect(changed.json).toMatchObject({
      error: 'review_request_conflict', retry_authorized: false,
      readback: '/api/dispatch/jobs/rv-intent/review-request', state: 'queued',
    });
    expect(String(changed.json['detail'])).toContain('This review exists: read it back');
    // A retry whose ids changed is pointed at the review that exists too.
    const otherRequest = await call(h.port, 'POST', '/api/dispatch', { ...body, request_id: 'another-request' });
    expect(otherRequest.status).toBe(409);
    expect(otherRequest.json).toMatchObject({ readback: '/api/dispatch/jobs/rv-intent/review-request', state: 'queued' });
    expect(String(otherRequest.json['detail'])).toContain('was created by request "rv-intent-request"');
    const reusedId = await call(h.port, 'POST', '/api/dispatch', { ...body, job_id: 'rv-intent-2' });
    expect(reusedId.status).toBe(409);
    expect(reusedId.json).toMatchObject({ readback: '/api/dispatch/jobs/rv-intent/review-request', state: 'queued' });
    expect(String(reusedId.json['detail'])).toContain('already names job "rv-intent"');
    // A job that exists without any request.
    const plainJob = await call(h.port, 'POST', '/api/dispatch', { ...body, job_id: 'parent', request_id: 'parent-request' });
    expect(plainJob.status).toBe(409);
    expect(String(plainJob.json['detail'])).toContain('was not created by a review request');
    expect(h.ledger.getJob('rv-intent-2')).toBeNull();
    expect(h.ledger.latestEventSeq()).toBe(seqBefore);

    h.slot.open();
    await waitFor(() => h.ledger.latestJobEvent('rv-intent', 'job.delivered') !== null);
    expect(h.spawnsFor('rv-intent')).toBe(1);
    // A request without request_id is still answered the old way.
    const plain = await call(h.port, 'POST', '/api/dispatch', { ...review(h, 'rv-plain'), request_id: undefined });
    expect(plain.status).toBe(202);
    expect(plain.json).toMatchObject({ job_id: 'rv-plain', agent_id: expect.stringMatching(/^agent-/u) });
    expect(plain.json).not.toHaveProperty('state');
  });

  it('two calls of one request racing to create its job end with one job and one reviewer', async () => {
    // The second call looks before the first call's job (and the request
    // recorded with it) exists; its own creation then finds the job taken.
    const hideOnce = new Set<string>();
    const h = await boot({
      serverLedger: (ledger) => swapping(ledger, {
        getJob: (target) => (id: string) => (hideOnce.has(id) ? null : target.getJob(id)),
        reviewRequestJob: (target) => (requestId: string) => {
          const owner = target.reviewRequestJob(requestId);
          if (owner === null || !hideOnce.delete(owner)) return owner;
          return null;
        },
      }),
    });
    await dispatchParent(h);
    h.slot.close();
    const body = review(h, 'rv-race');
    expect((await call(h.port, 'POST', '/api/dispatch', body)).status).toBe(202);
    await waitForState(h, 'rv-race', 'queued');
    hideOnce.add('rv-race');
    const second = await call(h.port, 'POST', '/api/dispatch', body);
    expect(hideOnce.has('rv-race')).toBe(false);
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ replayed: true, job_id: 'rv-race', state: 'queued' });
    h.slot.open();
    await waitFor(() => h.ledger.latestJobEvent('rv-race', 'job.delivered') !== null);
    expect(h.spawnsFor('rv-race')).toBe(1);
  });

  it('a request refused before acceptance answers at once and creates nothing', async () => {
    const h = await boot();
    await dispatchParent(h);
    h.slot.close();
    const noTarget = await call(h.port, 'POST', '/api/dispatch', { ...review(h, 'rv-no-target'), target_sha: undefined });
    expect(noTarget.status).toBe(400);
    expect(String(noTarget.json['detail'])).toContain('requires a review target');
    const notReview = await call(h.port, 'POST', '/api/dispatch', { job_id: 'lane-2', repo_path: h.repo.path, title: 'lane', briefing: 'Build.', request_id: 'lane-2-request' });
    expect(notReview.status).toBe(400);
    expect(String(notReview.json['detail'])).toContain('deliverable "review"');
    const blank = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-blank', { request_id: '  ' }));
    expect(blank.status).toBe(400);
    const unsafe = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-unsafe', { request_id: '../escape' }));
    expect(unsafe.status).toBe(400);
    // Blind isolation is judged before acceptance, exactly as without a request id.
    const blindRefused = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-blind-refused', {
      title: 'review (blind)', review_role: 'blind',
      input_package: { ...blindPackage, files: [...blindPackage.files, { path: '_bmad-output/implementation-artifacts/deferred-work.md', content: '- deferred' }] },
    }));
    expect(blindRefused.status).toBe(422);
    expect(blindRefused.json['error']).toBe('blind_input_refused');
    for (const id of ['rv-no-target', 'lane-2', 'rv-blank', 'rv-unsafe', 'rv-blind-refused']) expect(h.ledger.getJob(id)).toBeNull();
    expect(h.ledger.reviewRequestJob('rv-blind-refused-request')).toBeNull();
  });

  it('a blind request keeps its package private and counts only qualifying coverage', async () => {
    let forbidden = false;
    const h = await boot({
      sessionToolResults: () => forbidden ? [{ index: 0, toolName: 'bash', text: '_bmad-output/lessons/synthetic-canary.md:1:synthetic forbidden result' }] : [],
    });
    await dispatchParent(h);
    const accepted = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-blind', { title: 'review (blind)', review_role: 'blind', input_package: blindPackage }));
    expect(accepted.status).toBe(202);
    expect(JSON.stringify(accepted.json)).not.toContain('privateBlindInput');
    await waitFor(() => h.ledger.latestJobEvent('rv-blind', 'job.delivered') !== null);
    const readback = await call(h.port, 'GET', '/api/dispatch/jobs/rv-blind/review-request');
    expect(readback.json).toMatchObject({ state: 'delivered', counts_as_coverage: true, coverage_reason: 'report delivered; blind coverage qualifies' });
    expect(JSON.stringify(readback.json)).not.toContain('privateBlindInput');
    // The reviewer got its package, and only the reviewer did.
    expect(h.prompts.find((prompt) => prompt.startsWith('Dispatch briefing — job rv-blind\n'))).toContain('privateBlindInput');

    forbidden = true;
    // Another target: a delivered blind report owns its target's coverage.
    const otherTarget = 'e'.repeat(40);
    expect((await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-blind-read', {
      title: 'review (blind)', review_role: 'blind', target_sha: otherTarget, input_package: { ...blindPackage, target_sha: otherTarget },
    }))).status).toBe(202);
    await waitFor(() => h.ledger.latestJobEvent('rv-blind-read', 'job.delivered') !== null);
    expect((await call(h.port, 'GET', '/api/dispatch/jobs/rv-blind-read/review-request')).json).toMatchObject({
      state: 'delivered', counts_as_coverage: false, coverage_reason: 'report delivered, but blind coverage does not qualify (invalidated)',
    });
  });

  it('a delivery counts only while GC counts it: re-opened, blocked or binned it no longer does', async () => {
    const h = await boot({ failLaneOf: 'rv-binned' });
    await dispatchParent(h);
    for (const id of ['rv-reopened', 'rv-closed']) {
      expect((await call(h.port, 'POST', '/api/dispatch', review(h, id))).status).toBe(202);
      await waitFor(() => h.ledger.getJob(id)?.status === 'delivered');
    }
    const read = async (id: string): Promise<Record<string, unknown>> => (await call(h.port, 'GET', `/api/dispatch/jobs/${id}/review-request`)).json;
    // A follow-through re-opens the review: its fresh attempt supersedes the delivery.
    h.ledger.setJobStatus('rv-reopened', 'working');
    expect(await read('rv-reopened')).toMatchObject({ state: 'admitted', counts_as_coverage: false, delivery: { event_seq: expect.any(Number) } });
    expect(String((await read('rv-reopened'))['coverage_reason'])).toContain('no longer counts (the review job is working)');
    h.ledger.setJobStatus('rv-reopened', 'blocked');
    const stopped = await read('rv-reopened');
    expect(stopped).toMatchObject({ state: 'stopped', counts_as_coverage: false });
    expect(String(stopped['reason'])).toContain('never replace it with a duplicate');
    // The reason is the newer of the last reviewer error and the last note.
    h.ledger.appendCustomEvent({ kind: 'job.minion-error', jobId: 'rv-reopened', payload: { agentId: 'agent-x', error: 'synthetic reviewer crash' } });
    expect(String((await read('rv-reopened'))['reason'])).toContain('the review job is blocked (last reviewer error: synthetic reviewer crash)');
    h.ledger.noteJob('rv-reopened', 'triaged by operations');
    expect(String((await read('rv-reopened'))['reason'])).toContain('the review job is blocked (last note: triaged by operations)');
    // A stopped request operations bins: finished without a delivery, so
    // only now does the lane make a new one.
    expect((await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-binned'))).status).toBe(202);
    expect(await waitForState(h, 'rv-binned', 'stopped')).toMatchObject({ job_status: 'blocked' });
    h.ledger.setJobStatus('rv-binned', 'parked');
    expect(await read('rv-binned')).toMatchObject({ state: 'stopped', job_status: 'parked', counts_as_coverage: false });
    h.ledger.setJobStatus('rv-binned', 'binned');
    const failed = await read('rv-binned');
    expect(failed).toMatchObject({ state: 'failed', job_status: 'binned', counts_as_coverage: false });
    expect(String(failed['reason'])).toContain('make a new request with a new job id');
    // Closed out with its delivery, a review still counts.
    h.ledger.setJobStatus('rv-closed', 'done');
    expect(await read('rv-closed')).toMatchObject({ state: 'delivered', job_status: 'done', counts_as_coverage: true });
  });

  it('a failure after acceptance reads back stopped with the dispatch failure', async () => {
    const h = await boot({ failLaneOf: 'rv-lane-fails' });
    await dispatchParent(h);
    const accepted = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-lane-fails'));
    expect(accepted.status).toBe(202);
    await waitFor(() => h.ledger.getJob('rv-lane-fails')?.status === 'blocked');
    const stopped = await call(h.port, 'GET', '/api/dispatch/jobs/rv-lane-fails/review-request');
    expect(stopped.json).toMatchObject({ state: 'stopped', job_status: 'blocked', stage: null, counts_as_coverage: false });
    expect(String(stopped.json['reason'])).toContain('the review job is blocked (last note: dispatch failed: Error: worktree setup command timed out');
    await waitFor(() => h.logs.some((line) => line.msg === 'review request failed after acceptance'));
    expect(h.spawnsFor('rv-lane-fails')).toBe(0);
  });

  it('a failure in the same step as acceptance is still answered with the request, never an error', async () => {
    const h = await boot({
      serviceLedger: (ledger) => swapping(ledger, {
        setJobStatus: (target) => (id: string, status: string, ...rest: unknown[]) => {
          if (id === 'rv-sync-fails' && status === 'working') throw new Error('synthetic status write failure');
          return (target.setJobStatus as (...args: unknown[]) => unknown).call(target, id, status, ...rest);
        },
      }),
    });
    await dispatchParent(h);
    const answer = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-sync-fails'));
    expect(answer.status).toBe(202);
    expect(answer.json).toMatchObject({ job_id: 'rv-sync-fails', state: 'stopped', job_status: 'blocked', readback: '/api/dispatch/jobs/rv-sync-fails/review-request' });
    expect(String(answer.json['reason'])).toContain('synthetic status write failure');
    expect(h.logs.some((line) => line.msg === 'review request failed after acceptance')).toBe(true);
  });

  it('a failure after the record but before acceptance is answered with the request, never an error', async () => {
    const h = await boot({
      serviceLedger: (ledger) => swapping(ledger, {
        appendCustomEvent: (target) => (input: { readonly kind: string; readonly jobId?: string | null }) => {
          if (input.kind === 'job.handoff' && input.jobId === 'rv-pre-accept') throw new Error('synthetic handoff write failure');
          return target.appendCustomEvent(input as Parameters<LedgerApi['appendCustomEvent']>[0]);
        },
      }),
    });
    await dispatchParent(h);
    const answer = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-pre-accept'));
    expect(answer.status).toBe(202);
    expect(answer.json).toMatchObject({ job_id: 'rv-pre-accept', state: 'stopped', counts_as_coverage: false });
    expect(String(answer.json['reason'])).toContain('never replace it with a duplicate');
    // Sent again, it is the same record: no second job, no reviewer.
    expect((await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-pre-accept')))).toMatchObject({ status: 200, json: { replayed: true, state: 'stopped' } });
    expect(h.spawnsFor('rv-pre-accept')).toBe(0);
  });

  it('the worker pool tells a spawn when it holds its slot, and a failing notice hands the slot back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-review-request-pool-'));
    closers.push(async () => { rmSync(dir, { recursive: true, force: true }); });
    const config = { ...loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester'), concurrency: { maxWorkers: 1 } };
    const registry = new RuntimeRegistry({ config, store: {} as SessionStore, canReclaim: () => false });
    const occupant = await registry.reserveResident();
    let notices = 0;
    const spawn = registry.spawn('minion', {
      residentAdmitted: () => {
        notices += 1;
        throw new Error('synthetic notice failure');
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    // Waiting for the slot: no notice yet.
    expect(notices).toBe(0);
    expect(registry.residencySnapshot()).toMatchObject({ capacity: 1, occupied: 1, queued: 1 });
    occupant();
    await expect(spawn).rejects.toThrow('synthetic notice failure');
    expect(notices).toBe(1);
    // The slot it was granted went back to the pool.
    expect(registry.residencySnapshot()).toMatchObject({ occupied: 0, queued: 0 });
  });

  it('after a restart a request nobody holds reads back stopped, and the boot pass keeps it so', async () => {
    const h = await boot();
    await dispatchParent(h);
    h.slot.close();
    expect((await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-held'))).status).toBe(202);
    await waitForState(h, 'rv-held', 'queued');
    // The same record read by a restarted service, which holds nothing.
    const ledger = h.reopen();
    const restarted = new DispatchService({ ledger, worktrees: h.worktrees, spawner: h.spawner });
    expect(restarted.reviewRequest('rv-held')).toMatchObject({ state: 'stopped', job_status: 'working', stage: null, counts_as_coverage: false });
    expect(restarted.reviewRequest('rv-held')?.reason).toContain('a restart interrupted it');
    // The boot pass then blocks it as an interrupted dispatch: still stopped, never a duplicate.
    const report = reconcileInterruptedDispatches({ ledger, notifications: new NotificationCenter({ ledger, bus: new EventBus({}) }) });
    expect(report.blocked, report.skipped.join('; ')).toContain('rv-held');
    const afterBoot = restarted.reviewRequest('rv-held');
    expect(afterBoot).toMatchObject({ state: 'stopped', job_status: 'blocked' });
    expect(afterBoot?.reason).toContain(INTERRUPTED_DISPATCH_NOTE.slice(0, 40));
    expect(afterBoot?.reason).toContain('never replace it with a duplicate');

    expect((await call(h.port, 'GET', '/api/dispatch/jobs/parent/review-request'))).toMatchObject({ status: 404, json: { error: 'review_request_not_found' } });
    expect((await call(h.port, 'GET', '/api/dispatch/jobs/nobody/review-request'))).toMatchObject({ status: 404, json: { error: 'job_not_found' } });
  });

  it('the ledger records one request per job and refuses a request id on anything but a review', async () => {
    const h = await boot();
    await dispatchParent(h);
    const identity = { requestId: 'ledger-request', payloadSha256: 'b'.repeat(64) };
    h.ledger.addJob({ id: 'rv-ledger', repo: 'fixture-review-request', title: 'review', deliverable: 'review', targetRef: PR, targetSha: TARGET, reviewRequest: identity });
    expect(h.ledger.getJobReviewRequest('rv-ledger')).toEqual(identity);
    expect(h.ledger.reviewRequestJob('ledger-request')).toBe('rv-ledger');
    expect(h.ledger.getJobReviewRequest('parent')).toBeNull();
    expect(() => h.ledger.addJob({ id: 'rv-ledger-2', repo: 'fixture-review-request', title: 'review', deliverable: 'review', targetRef: PR, targetSha: TARGET, reviewRequest: identity }))
      .toThrow(ReviewRequestConflictError);
    expect(() => h.ledger.addJob({ id: 'lane-3', repo: 'fixture-review-request', title: 'lane', reviewRequest: { ...identity, requestId: 'lane-request' } }))
      .toThrow(/deliverable "review" only/u);
    expect(() => h.ledger.addJob({ id: 'rv-ledger-3', repo: 'fixture-review-request', title: 'review', deliverable: 'review', targetRef: PR, targetSha: TARGET, reviewRequest: { requestId: 'r3', payloadSha256: 'not-a-digest' } }))
      .toThrow(/SHA-256/u);
    for (const id of ['rv-ledger-2', 'lane-3', 'rv-ledger-3']) expect(h.ledger.getJob(id)).toBeNull();
  });
});
