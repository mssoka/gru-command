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
import type { ObservedToolResult } from '../src/dispatch/blind-input.js';
import type { WorkerPoolOccupancy } from '../src/dispatch/review-request.js';
import type { LogLevel } from '../src/logger.js';
import type { AgentCapabilities, AgentHandle } from '../src/runtime/types.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * #678: a lane asks for a tracked review with a `request_id` and is answered
 * once the review job is on the record, not once a worker slot frees. It
 * reads the request back (accepted, queued, admitted, delivered, failed,
 * interrupted); the same request again starts no second reviewer; only a
 * delivered report counts as coverage. Disposable fixtures, no paid reviewer.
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

interface Harness {
  port: number;
  readonly ledger: LedgerApi;
  readonly worktrees: InMemoryWorktreePort;
  readonly spawner: (role: Role) => Promise<AgentHandle>;
  readonly prompts: string[];
  readonly logs: { level: LogLevel; msg: string; fields?: Record<string, unknown> }[];
  /** Minion spawns that went through, counted per job (by the prompt). */
  spawnsFor: (jobId: string) => number;
  /** From now on a minion spawn waits, as at a full worker pool. */
  holdSpawns: () => void;
  releaseSpawns: () => void;
  pool: WorkerPoolOccupancy;
  repo: FixtureRepo;
}

async function boot(opts: {
  sessionToolResults?: (file: string | null) => readonly ObservedToolResult[] | null;
  /** The server reads the ledger through this (the dispatch does not). */
  serverLedger?: (ledger: LedgerApi) => LedgerApi;
  /** Lane creation fails for this job. */
  failLaneOf?: string;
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
  const logs: Harness['logs'] = [];
  let spawns = 0;
  let hold: Promise<void> | null = null;
  let release: () => void = () => {};
  const spawner = async (role: Role): Promise<AgentHandle> => {
    if (role === 'minion' && hold !== null) await hold;
    spawns += 1;
    const id = `agent-${spawns}`;
    const sessionFile = join(dir, `${id}.jsonl`);
    writeFileSync(sessionFile, '');
    return {
      role, id, sessionFile, capabilities: CAPS,
      async prompt(text: string) { if (role === 'minion') prompts.push(text); },
      async steer() {}, async followUp() {},
      subscribe() { return () => {}; },
      health() { return { state: 'idle' as const, lastActivity: null, sessionFile }; },
      async dispose() {},
    };
  };
  const harness: Harness = {
    port: 0, ledger, worktrees, spawner, prompts, logs,
    spawnsFor: (jobId) => prompts.filter((prompt) => prompt.startsWith(`Dispatch briefing — job ${jobId}\n`)).length,
    holdSpawns: () => { hold = new Promise<void>((resolveHold) => { release = resolveHold; }); },
    releaseSpawns: () => { hold = null; release(); },
    pool: { capacity: 2, occupied: 2, queued: 1 },
    repo: makeFixtureRepo('fixture-review-request'),
  };
  const dispatch = new DispatchService({
    ledger, worktrees, spawner,
    allowUnboundBlindPackages: true,
    residency: () => harness.pool,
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
    harness.releaseSpawns();
    await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
    await wave.shutdown();
    db.close();
    harness.repo.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  harness.port = (http.address() as AddressInfo).port;
  return harness;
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

async function waitForState(h: Harness, jobId: string, state: string): Promise<Record<string, unknown>> {
  let last: Record<string, unknown> = {};
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    last = (await call(h.port, 'GET', `/api/dispatch/jobs/${jobId}/review-request`)).json;
    if (last['state'] === state) return last;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(last['state']).toBe(state);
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
    h.holdSpawns();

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
    expect(String(queued['reason'])).toContain('2 of 2 in use');
    expect(h.ledger.latestJobEvent('rv-edges', 'job.minion-spawned')).toBeNull();

    // A free slot is not "queued": the request is only accepted.
    h.pool = { capacity: 2, occupied: 1, queued: 0 };
    const starting = await call(h.port, 'GET', '/api/dispatch/jobs/rv-edges/review-request');
    expect(starting.json).toMatchObject({ state: 'accepted', stage: 'worker-slot', queue: null });

    h.releaseSpawns();
    await waitFor(() => h.ledger.latestJobEvent('rv-edges', 'job.delivered') !== null);
    const delivered = await call(h.port, 'GET', '/api/dispatch/jobs/rv-edges/review-request');
    expect(delivered.status).toBe(200);
    expect(delivered.json).toMatchObject({
      state: 'delivered', stage: null, queue: null, counts_as_coverage: true, coverage_reason: 'report delivered',
      admission: { agent_id: expect.stringMatching(/^agent-/u) },
    });
    expect(h.spawnsFor('rv-edges')).toBe(1);
  });

  it('the same request again starts no second reviewer; a changed or reused one is refused and writes nothing', async () => {
    const h = await boot();
    await dispatchParent(h);
    h.holdSpawns();
    const body = review(h, 'rv-intent');
    expect((await call(h.port, 'POST', '/api/dispatch', body)).status).toBe(202);
    await waitForState(h, 'rv-intent', 'queued');

    // The same request, its keys in another order: the record, not a new reviewer.
    const reordered = Object.fromEntries(Object.entries(body).reverse());
    const again = await call(h.port, 'POST', '/api/dispatch', reordered);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ replayed: true, job_id: 'rv-intent', request_id: 'rv-intent-request', state: 'queued' });

    const eventsBefore = h.ledger.listJobEventsByKinds('rv-intent', ['job.created', 'job.handoff', 'job.status']).length;
    const changed = await call(h.port, 'POST', '/api/dispatch', { ...body, briefing: 'Review something else.' });
    expect(changed.status).toBe(409);
    expect(changed.json).toMatchObject({ error: 'review_request_conflict', retry_authorized: false });
    expect(String(changed.json['detail'])).toContain('different body');
    const otherRequest = await call(h.port, 'POST', '/api/dispatch', { ...body, request_id: 'another-request' });
    expect(otherRequest.status).toBe(409);
    expect(String(otherRequest.json['detail'])).toContain('was created by request "rv-intent-request"');
    const reusedId = await call(h.port, 'POST', '/api/dispatch', { ...body, job_id: 'rv-intent-2' });
    expect(reusedId.status).toBe(409);
    expect(String(reusedId.json['detail'])).toContain('already names job "rv-intent"');
    expect(h.ledger.getJob('rv-intent-2')).toBeNull();
    expect(h.ledger.listJobEventsByKinds('rv-intent', ['job.created', 'job.handoff', 'job.status']).length).toBe(eventsBefore);

    h.releaseSpawns();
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
      serverLedger: (ledger) => new Proxy(ledger, {
        get(target, prop) {
          if (prop === 'getJob') return (id: string) => (hideOnce.has(id) ? null : target.getJob(id));
          if (prop === 'reviewRequestJob') {
            return (requestId: string) => {
              const owner = target.reviewRequestJob(requestId);
              if (owner === null || !hideOnce.delete(owner)) return owner;
              return null;
            };
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }),
    });
    await dispatchParent(h);
    h.holdSpawns();
    const body = review(h, 'rv-race');
    expect((await call(h.port, 'POST', '/api/dispatch', body)).status).toBe(202);
    await waitForState(h, 'rv-race', 'queued');
    hideOnce.add('rv-race');
    const second = await call(h.port, 'POST', '/api/dispatch', body);
    expect(hideOnce.has('rv-race')).toBe(false);
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ replayed: true, job_id: 'rv-race', state: 'queued' });
    h.releaseSpawns();
    await waitFor(() => h.ledger.latestJobEvent('rv-race', 'job.delivered') !== null);
    expect(h.spawnsFor('rv-race')).toBe(1);
  });

  it('a request refused before acceptance answers at once and creates nothing', async () => {
    const h = await boot();
    await dispatchParent(h);
    h.holdSpawns();
    const noTarget = await call(h.port, 'POST', '/api/dispatch', { ...review(h, 'rv-no-target'), target_sha: undefined });
    expect(noTarget.status).toBe(400);
    expect(String(noTarget.json['detail'])).toContain('requires a review target');
    const notReview = await call(h.port, 'POST', '/api/dispatch', { job_id: 'lane-2', repo_path: h.repo.path, title: 'lane', briefing: 'Build.', request_id: 'lane-2-request' });
    expect(notReview.status).toBe(400);
    expect(String(notReview.json['detail'])).toContain('deliverable "review"');
    const blank = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-blank', { request_id: '  ' }));
    expect(blank.status).toBe(400);
    // Blind isolation is judged before acceptance, exactly as without a request id.
    const blindRefused = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-blind-refused', {
      title: 'review (blind)', review_role: 'blind',
      input_package: { ...blindPackage, files: [...blindPackage.files, { path: '_bmad-output/implementation-artifacts/deferred-work.md', content: '- deferred' }] },
    }));
    expect(blindRefused.status).toBe(422);
    expect(blindRefused.json['error']).toBe('blind_input_refused');
    for (const id of ['rv-no-target', 'lane-2', 'rv-blank', 'rv-blind-refused']) expect(h.ledger.getJob(id)).toBeNull();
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

  it('a failure after acceptance reads back failed with the job note', async () => {
    const h = await boot({ failLaneOf: 'rv-lane-fails' });
    await dispatchParent(h);
    const accepted = await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-lane-fails'));
    expect(accepted.status).toBe(202);
    await waitFor(() => h.ledger.getJob('rv-lane-fails')?.status === 'blocked');
    const failed = await call(h.port, 'GET', '/api/dispatch/jobs/rv-lane-fails/review-request');
    expect(failed.json).toMatchObject({ state: 'failed', job_status: 'blocked', stage: null, counts_as_coverage: false });
    expect(String(failed.json['reason'])).toContain('dispatch failed: Error: worktree setup command timed out');
    await waitFor(() => h.logs.some((line) => line.msg === 'review request failed after acceptance'));
    expect(h.spawnsFor('rv-lane-fails')).toBe(0);
  });

  it('a request the service no longer holds reads back interrupted, and plain or unknown jobs have none', async () => {
    const h = await boot();
    await dispatchParent(h);
    h.holdSpawns();
    expect((await call(h.port, 'POST', '/api/dispatch', review(h, 'rv-held'))).status).toBe(202);
    await waitForState(h, 'rv-held', 'queued');
    // The same record read by a service that holds nothing (after a restart).
    const restarted = new DispatchService({ ledger: h.ledger, worktrees: h.worktrees, spawner: h.spawner });
    expect(restarted.reviewRequest('rv-held')).toMatchObject({ state: 'interrupted', stage: null, counts_as_coverage: false });
    expect(restarted.reviewRequest('rv-held')?.reason).toContain('commission a new request');

    expect((await call(h.port, 'GET', '/api/dispatch/jobs/parent/review-request'))).toMatchObject({ status: 404, json: { error: 'review_request_not_found' } });
    expect((await call(h.port, 'GET', '/api/dispatch/jobs/nobody/review-request'))).toMatchObject({ status: 404, json: { error: 'job_not_found' } });
    h.releaseSpawns();
    await waitFor(() => h.ledger.latestJobEvent('rv-held', 'job.delivered') !== null);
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
