import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { loadConfig, type Role, type RuntimeId } from '../src/config.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { DispatchService } from '../src/dispatch/service.js';
import { WaveRunner } from '../src/dispatch/perkins.js';
import { createDispatchServer, type DispatchServer } from '../src/dispatch/server.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import type { SessionStore } from '../src/sessions/store.js';
import type { LogLevel } from '../src/logger.js';
import type { AgentCapabilities, AgentHandle, AgentRuntime, SpawnOptions } from '../src/runtime/types.js';
import {
  JOB_TOKEN_ENV, createJobTokenAuthority, jobTokenForLane, jobTokenRoute, jobTokenRouteGate, type JobTokenAuthority,
} from '../src/job-token.js';
import { carriesLaneEnv, laneProvenanceFromLedger, newLaneToken, sessionLaneEnv, withoutLaneEnv } from '../src/worktrees/lane-provenance.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * #678: a worker commissions and reads back tracked reviews of its own job
 * with a per-job token GC hands its sessions, never the instance token. The
 * token works on three routes for its own job only, is refused by name
 * everywhere else, dies with its job, and is re-minted by a restart.
 * Disposable fixtures, no paid reviewer.
 */

const INSTANCE = 'job-token-instance-token';
const PR = 'https://git.example.invalid/o/r/pull/678';
const TARGET = 'f'.repeat(40);
const CAPS: AgentCapabilities = {
  streaming: true, steer: 'native', resume: 'file', images: false, thinking: false, thinkingLevelControl: false, followUp: false,
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

type Log = { readonly level: LogLevel; readonly msg: string; readonly fields?: Record<string, unknown> };

interface Harness {
  /** The service as main.ts composes it: the job-token gate, the dispatch
   * routes, then every other handler (here one that answers anyone). */
  readonly port: number;
  /** The dispatch routes alone, without the service-wide gate. */
  readonly bare: number;
  readonly ledger: LedgerApi;
  readonly logs: readonly Log[];
  readonly repo: FixtureRepo;
  authority: JobTokenAuthority;
  /** A restarted service: the same ledger, a new boot's job tokens. */
  restart(): void;
}

async function boot(opts: {
  readonly instanceToken?: string;
  /** The server reads the ledger through this (the dispatch writes the real one). */
  readonly serverLedger?: (ledger: LedgerApi) => LedgerApi;
} = {}): Promise<Harness> {
  const instanceToken = opts.instanceToken ?? INSTANCE;
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-job-token-'));
  writeFileSync(join(dir, 'config.toml'), `[auth]\ntoken = "${instanceToken}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  mkdirSync(join(dir, 'wtroot'));
  const cfg = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  const worktrees = new InMemoryWorktreePort(join(dir, 'wtroot'), ledger);
  const logs: Log[] = [];
  const log = (level: LogLevel, msg: string, fields?: Record<string, unknown>): void => {
    logs.push({ level, msg, ...(fields !== undefined ? { fields } : {}) });
  };
  let spawns = 0;
  const spawner = async (role: Role, options?: SpawnOptions): Promise<AgentHandle> => {
    options?.residentAdmitted?.();
    spawns += 1;
    const id = `agent-${String(spawns)}`;
    const sessionFile = join(dir, `${id}.jsonl`);
    writeFileSync(sessionFile, '');
    return {
      role, id, sessionFile, capabilities: CAPS,
      async prompt() {}, async steer() {}, async followUp() {},
      subscribe() { return () => {}; },
      health() { return { state: 'idle' as const, lastActivity: null, sessionFile }; },
      async dispose() {},
    };
  };
  const dispatch = new DispatchService({
    ledger, worktrees, spawner, allowUnboundBlindPackages: true,
    // Every reviewer's transcript is read and shows nothing forbidden.
    sessionToolResults: () => [],
    residency: () => ({ capacity: 4, occupied: 0, queued: 0 }), log,
  });
  const wave = new WaveRunner({ ledger, worktrees, spawner, bus });
  const serverFor = (jobTokens: JobTokenAuthority): DispatchServer =>
    createDispatchServer({
      pendingProducerBlockers: () => [], config: cfg, dispatch, wave, jobTokens, log,
      ledger: opts.serverLedger === undefined ? ledger : opts.serverLedger(ledger),
    });
  const gate = jobTokenRouteGate({ instanceToken, log });
  const harness = {
    port: 0, bare: 0, ledger, logs, repo: makeFixtureRepo('fixture-job-token'),
    authority: createJobTokenAuthority(),
    restart() {
      harness.authority = createJobTokenAuthority();
      server = serverFor(harness.authority);
    },
  };
  let server = serverFor(harness.authority);
  const pathOf = (req: IncomingMessage): string => new URL(req.url ?? '/', 'http://localhost').pathname;
  // Any later handler (the board, the static files): it would answer anyone.
  const elsewhere = (res: ServerResponse): void => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ reached: 'another handler' }));
  };
  const gated: HttpServer = createServer((req, res) => {
    const path = pathOf(req);
    if (gate(req, res, path) || server.requestHook(req, res, path)) return;
    elsewhere(res);
  });
  const bare: HttpServer = createServer((req, res) => {
    if (server.requestHook(req, res, pathOf(req))) return;
    res.writeHead(404);
    res.end();
  });
  for (const http of [gated, bare]) await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
  closers.push(async () => {
    for (const http of [gated, bare]) await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
    await wave.shutdown();
    db.close();
    harness.repo.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  harness.port = (gated.address() as AddressInfo).port;
  harness.bare = (bare.address() as AddressInfo).port;
  return harness;
}

async function call(port: number, bearer: string, method: string, path: string, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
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

/** A lane job dispatched with the instance token, its turn delivered. */
async function dispatchLane(h: Harness, id: string): Promise<void> {
  const lane = await call(h.port, INSTANCE, 'POST', '/api/dispatch', { job_id: id, repo_path: h.repo.path, title: `feature ${id}`, briefing: 'Build the feature.' });
  expect(lane.status).toBe(202);
  await waitFor(() => h.ledger.latestJobEvent(id, 'job.delivered') !== null);
}

const review = (h: Harness, id: string, parent: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  job_id: id,
  repo_path: h.repo.path,
  title: 'review (edges)',
  briefing: 'Review the change read-only.',
  deliverable: 'review',
  review_role: 'claims',
  target_ref: PR,
  target_sha: TARGET,
  parent_job_id: parent,
  request_id: `${id}-request`,
  ...extra,
});

const blindPackage = { base_sha: 'a'.repeat(40), target_sha: TARGET, files: [{ path: 'src/feature.ts', content: 'export const blindInput = 1;\n' }] };

/** A review of `parent` dispatched with the instance token and delivered. */
async function deliveredReview(h: Harness, id: string, parent: string, extra: Record<string, unknown> = {}): Promise<void> {
  expect((await call(h.port, INSTANCE, 'POST', '/api/dispatch', review(h, id, parent, extra))).status).toBe(202);
  await waitFor(() => h.ledger.getJob(id)?.status === 'delivered');
}

describe('job tokens (#678)', () => {
  it('a job token commissions, reads back and settles its own job\'s reviews', async () => {
    const h = await boot();
    await dispatchLane(h, 'parent');
    const token = h.authority.mint('parent').reveal();

    const accepted = await call(h.port, token, 'POST', '/api/dispatch', review(h, 'rv-own', 'parent'));
    expect(accepted.status).toBe(202);
    expect(accepted.json).toMatchObject({ job_id: 'rv-own', request_id: 'rv-own-request', readback: '/api/dispatch/jobs/rv-own/review-request' });
    // Commissioned by the token's job: nested under it and owed to it.
    expect(h.ledger.getJob('rv-own')).toMatchObject({ parentJobId: 'parent', commissioner: 'parent', deliverable: 'review' });
    await waitFor(() => h.ledger.getJob('rv-own')?.status === 'delivered');
    // The same request again is the record, as with the instance token.
    expect(await call(h.port, token, 'POST', '/api/dispatch', review(h, 'rv-own', 'parent'))).toMatchObject({ status: 200, json: { replayed: true, state: 'delivered' } });

    const readback = await call(h.port, token, 'GET', '/api/dispatch/jobs/rv-own/review-request');
    expect(readback).toMatchObject({ status: 200, json: { job_id: 'rv-own', state: 'delivered', counts_as_coverage: true } });

    // The rest of a lane's review workflow: its contract, a review's blind
    // coverage, whether coverage carries, and a release (the service then judges each).
    expect(await call(h.port, token, 'GET', '/api/dispatch/jobs/parent/contract')).toMatchObject({ status: 200, json: { job_id: 'parent' } });
    expect(await call(h.port, token, 'GET', '/api/dispatch/jobs/rv-own/blind-coverage')).toMatchObject({ status: 200, json: { jobId: 'rv-own', state: 'not-blind' } });
    const carry = await call(h.port, token, 'POST', '/api/dispatch/jobs/parent/coverage-carry', { last_reviewed_sha: TARGET, target_sha: 'e'.repeat(40) });
    expect(carry).toMatchObject({ status: 200, json: { carried: false, reason: 'last_reviewed_unknown' } });
    // #703: and the job's review rounds, to confirm final-head coverage.
    expect(await call(h.port, token, 'GET', '/api/dispatch/jobs/parent/review-rounds')).toMatchObject({ status: 200, json: { job_id: 'parent' } });
    const release = await call(h.port, token, 'POST', '/api/dispatch/jobs/rv-own/blind-coverage/release', { reason: 'not a blind report', by: 'gru' });
    expect(release).toMatchObject({ status: 409, json: { error: 'blind_coverage_not_blind' } });

    const settled = await call(h.port, token, 'POST', '/api/jobs/rv-own/disposition', { outcome: 'acted', directive_job_id: 'parent' });
    expect(settled).toMatchObject({ status: 200, json: { job_id: 'rv-own', status: 'done', outcome: 'acted' } });
    // The disposition is recorded as the token's job, never as gru.
    expect(h.ledger.latestJobEvent('rv-own', 'job.report-disposition')?.payload).toMatchObject({ by: 'parent', directive_job_id: 'parent' });
    // The token itself is in no log line.
    expect(JSON.stringify(h.logs)).not.toContain(token);
  });

  it('a job token is refused by name on another job\'s reviews — dispatch, readback and disposition — and nothing is written', async () => {
    const h = await boot();
    await dispatchLane(h, 'parent');
    await dispatchLane(h, 'other');
    await deliveredReview(h, 'rv-other', 'other');
    await deliveredReview(h, 'rv-hidden', 'other', { request_id: 'shared-request' });
    await deliveredReview(h, 'rv-mine', 'parent');
    const token = h.authority.mint('parent').reveal();
    const seqBefore = h.ledger.latestEventSeq();
    const refused = (answer: { status: number; json: Record<string, unknown> }, detail: string): void => {
      expect(answer.status).toBe(403);
      expect(answer.json).toMatchObject({ error: 'job_token_scope_refused', job_id: 'parent', retry_authorized: false });
      expect(String(answer.json['detail'])).toContain(detail);
      expect(answer.json).not.toHaveProperty('readback');
      expect(answer.json).not.toHaveProperty('state');
    };

    // Dispatch: another parent, another deliverable, another debtor, another job's id.
    refused(await call(h.port, token, 'POST', '/api/dispatch', review(h, 'rv-cross', 'other')), 'parent_job_id must be "parent"');
    refused(await call(h.port, token, 'POST', '/api/dispatch', { ...review(h, 'rv-lane', 'parent'), deliverable: 'pr', request_id: undefined }), 'review dispatches only');
    refused(await call(h.port, token, 'POST', '/api/dispatch', { job_id: 'plain', repo_path: h.repo.path, title: 'lane', briefing: 'Build.' }), 'review dispatches only');
    refused(await call(h.port, token, 'POST', '/api/dispatch', review(h, 'rv-silas', 'parent', { commissioner: 'silas' })), 'commissioner must be "parent"');
    refused(await call(h.port, token, 'POST', '/api/dispatch', review(h, 'rv-gru', 'parent', { by: 'gru' })), 'by must be "parent"');
    refused(await call(h.port, token, 'POST', '/api/dispatch', review(h, 'rv-other', 'parent', { request_id: 'rv-other-retry' })), 'job "rv-other" exists and is not a review job "parent" commissioned');
    // Another job's request id: a conflict that names no review the token may not see.
    const reused = await call(h.port, token, 'POST', '/api/dispatch', review(h, 'rv-new', 'parent', { request_id: 'shared-request' }));
    expect(reused.status).toBe(409);
    expect(reused.json).toMatchObject({ error: 'review_request_conflict' });
    expect(reused.json).not.toHaveProperty('readback');
    expect(reused.json).not.toHaveProperty('state');
    expect(String(reused.json['detail'])).toContain('already used by another job\'s review');
    expect(JSON.stringify(reused.json)).not.toContain('rv-hidden');

    // Readback of another job's review, of the lane itself, of a job that does not exist.
    refused(await call(h.port, token, 'GET', '/api/dispatch/jobs/rv-other/review-request'), 'job "rv-other" is not a review job "parent" commissioned');
    refused(await call(h.port, token, 'GET', '/api/dispatch/jobs/other/review-request'), 'is not a review');
    refused(await call(h.port, token, 'GET', '/api/dispatch/jobs/nobody/review-request'), 'is not a review');

    // Disposition of another job's report; of its own report as gru, or routed elsewhere.
    refused(await call(h.port, token, 'POST', '/api/jobs/rv-other/disposition', { outcome: 'acted', directive_job_id: 'parent' }), 'job "rv-other" is not a report job "parent" commissioned');
    refused(await call(h.port, token, 'POST', '/api/jobs/rv-other/disposition', { outcome: 'bogus' }), 'is not a report');
    refused(await call(h.port, token, 'POST', '/api/jobs/rv-mine/disposition', { outcome: 'dismissed', note: 'no', by: 'gru' }), 'by must be "parent"');
    refused(await call(h.port, token, 'POST', '/api/jobs/rv-mine/disposition', { outcome: 'acted', directive_job_id: 'other' }), 'directive_job_id must be "parent"');
    // The rest of the review workflow, on another job.
    refused(await call(h.port, token, 'GET', '/api/dispatch/jobs/other/contract'), 'reads its own job\'s contract only');
    refused(await call(h.port, token, 'GET', '/api/dispatch/jobs/rv-other/blind-coverage'), 'is not a review job "parent" commissioned');
    refused(await call(h.port, token, 'POST', '/api/dispatch/jobs/other/coverage-carry', { last_reviewed_sha: TARGET, target_sha: 'e'.repeat(40) }), 'its own job\'s coverage only');
    refused(await call(h.port, token, 'GET', '/api/dispatch/jobs/other/review-rounds'), 'reads its own job\'s review rounds only');
    refused(await call(h.port, token, 'POST', '/api/dispatch/jobs/rv-other/blind-coverage/release', { reason: 'not mine', by: 'gru' }), 'is not a report job "parent" commissioned');

    expect(h.ledger.latestEventSeq()).toBe(seqBefore);
    for (const id of ['rv-cross', 'rv-lane', 'plain', 'rv-silas', 'rv-gru', 'rv-new']) expect(h.ledger.getJob(id)).toBeNull();
    expect(h.ledger.getJob('rv-other')?.status).toBe('delivered');
    expect(h.ledger.getJob('rv-mine')?.status).toBe('delivered');
    // The same calls are refused by the dispatch routes alone, without the service gate.
    refused(await call(h.bare, token, 'GET', '/api/dispatch/jobs/rv-other/review-request'), 'is not a review');
    expect(h.logs.filter((entry) => entry.fields?.['code'] === 'job_token_scope_refused').length).toBeGreaterThan(0);
    expect(JSON.stringify(h.logs)).not.toContain(token);
  });

  it('a job token is refused by name on every other route, before any handler sees it, and never counts as the instance token', async () => {
    const h = await boot();
    await dispatchLane(h, 'parent');
    const token = h.authority.mint('parent').reveal();
    const offRoute = { error: 'job_token_route_refused' };
    // Dispatch routes that take only the instance token, Silas's, the board's and the static files.
    for (const [method, path] of [
      ['GET', '/api/dispatch/jobs/parent/worktrees'],
      ['GET', '/api/dispatch/jobs/parent/fences'],
      ['GET', '/api/dispatch/jobs/parent/children'],
      ['POST', '/api/dispatch/review'],
      ['POST', '/api/dispatch/amendment'],
      ['GET', '/api/silas/digest'],
      ['POST', '/api/pipeline/enqueue'],
      ['GET', '/api/jobs/parent/status'],
      ['GET', '/api/jobs'],
      ['GET', '/'],
      ['PUT', '/api/dispatch'],
      ['POST', '/api/dispatch/jobs/parent/review-request'],
      ['POST', '/api/dispatch/jobs/parent/review-rounds'],
      ['POST', '/api/jobs/parent/plan-pictures'],
    ] as const) {
      const answer = await call(h.port, token, method, path, method === 'GET' ? undefined : {});
      expect({ method, path, status: answer.status, json: answer.json }).toMatchObject({ status: 403, json: offRoute });
    }
    // The dispatch routes refuse it by name too when no gate runs before them.
    expect(await call(h.bare, token, 'GET', '/api/dispatch/jobs/parent/worktrees')).toMatchObject({ status: 403, json: offRoute });
    expect(await call(h.bare, token, 'GET', '/api/silas/digest')).toMatchObject({ status: 403, json: offRoute });
    // A forged or stale one is not current; one that is not a job token at all is unauthorized.
    const forged = `${token.slice(0, -4)}AAAA`;
    expect(await call(h.port, forged, 'POST', '/api/dispatch', review(h, 'rv-forged', 'parent'))).toMatchObject({ status: 401, json: { error: 'job_token_invalid' } });
    expect(await call(h.port, forged, 'GET', '/api/jobs')).toMatchObject({ status: 403, json: offRoute });
    expect(await call(h.port, 'not-a-token', 'POST', '/api/dispatch', review(h, 'rv-anon', 'parent'))).toMatchObject({ status: 401, json: { error: 'unauthorized' } });
    expect(h.ledger.getJob('rv-forged')).toBeNull();
    expect(h.logs.some((entry) => entry.msg === 'job token refused off its routes' && entry.fields?.['path'] === '/api/jobs')).toBe(true);
    expect(JSON.stringify(h.logs)).not.toContain(token);
    // The routes a job token may call: a lane's review workflow, and nothing else.
    expect(jobTokenRoute('POST', '/api/dispatch')).toEqual({ kind: 'review-dispatch' });
    expect(jobTokenRoute('GET', '/api/dispatch/jobs/rv%2Da/review-request')).toEqual({ kind: 'review-readback', jobId: 'rv-a' });
    expect(jobTokenRoute('GET', '/api/dispatch/jobs/rv-a/blind-coverage')).toEqual({ kind: 'blind-coverage', jobId: 'rv-a' });
    expect(jobTokenRoute('POST', '/api/jobs/rv-a/disposition')).toEqual({ kind: 'review-disposition', jobId: 'rv-a' });
    expect(jobTokenRoute('POST', '/api/dispatch/jobs/rv-a/blind-coverage/release')).toEqual({ kind: 'blind-coverage-release', jobId: 'rv-a' });
    expect(jobTokenRoute('GET', '/api/dispatch/jobs/lane/contract')).toEqual({ kind: 'contract', jobId: 'lane' });
    expect(jobTokenRoute('POST', '/api/dispatch/jobs/lane/coverage-carry')).toEqual({ kind: 'coverage-carry', jobId: 'lane' });
    expect(jobTokenRoute('GET', '/api/dispatch/jobs/lane/review-rounds')).toEqual({ kind: 'review-rounds', jobId: 'lane' });
    expect(jobTokenRoute('POST', '/api/test-checklist/evidence')).toEqual({ kind: 'checklist-evidence' });
    expect(jobTokenRoute('GET', '/api/test-checklist/jobs/job-a')).toEqual({ kind: 'test-checklist', jobId: 'job-a' });
    expect(jobTokenRoute('POST', '/api/test-checklist/jobs/job-a')).toBeNull();
    // The owner's tick and waiver are never a job token's (#749 review).
    expect(jobTokenRoute('POST', '/api/test-checklist/done')).toBeNull();
    expect(jobTokenRoute('POST', '/api/test-checklist/waiver')).toBeNull();
    expect(jobTokenRoute('POST', '/api/jobs/job-a/plan-board')).toEqual({ kind: 'plan-board', jobId: 'job-a' });
    expect(jobTokenRoute('POST', '/api/jobs/job-a/plan-pictures/hero')).toEqual({ kind: 'plan-picture', jobId: 'job-a' });
    expect(jobTokenRoute('GET', '/api/jobs/job-a/plan-board')).toBeNull();
    expect(jobTokenRoute('POST', '/api/jobs/job-a/plan-pictures')).toBeNull();
    expect(jobTokenRoute('GET', '/api/jobs/rv-a/disposition')).toBeNull();
    expect(jobTokenRoute('POST', '/api/dispatch/jobs/lane/contract')).toBeNull();
    expect(jobTokenRoute('POST', '/api/jobs/a/b/disposition')).toBeNull();
    expect(jobTokenRoute('GET', '/api/dispatch/jobs/%E0/review-request')).toBeNull();
  });

  it('the instance token keeps working on every route for any job, even when it looks like a job token', async () => {
    const h = await boot();
    await dispatchLane(h, 'parent');
    await deliveredReview(h, 'rv-any', 'parent');
    expect(await call(h.port, INSTANCE, 'GET', '/api/dispatch/jobs/rv-any/review-request')).toMatchObject({ status: 200, json: { state: 'delivered' } });
    expect(await call(h.port, INSTANCE, 'GET', '/api/dispatch/jobs/parent/worktrees')).toMatchObject({ status: 200 });
    expect(await call(h.port, INSTANCE, 'GET', '/api/jobs')).toMatchObject({ status: 200, json: { reached: 'another handler' } });
    expect(await call(h.port, INSTANCE, 'POST', '/api/jobs/rv-any/disposition', { outcome: 'dismissed', note: 'covered elsewhere', by: 'gru' }))
      .toMatchObject({ status: 200, json: { status: 'done' } });

    // An instance token that happens to look like a job token is still the instance token.
    const shaped = createJobTokenAuthority().mint('someone').reveal();
    const odd = await boot({ instanceToken: shaped });
    const answer = await call(odd.port, shaped, 'POST', '/api/dispatch', { job_id: 'lane', repo_path: odd.repo.path, title: 'lane', briefing: 'Build.' });
    expect(answer.status).toBe(202);
    expect(await call(odd.port, shaped, 'GET', '/api/dispatch/jobs/lane/worktrees')).toMatchObject({ status: 200 });
    expect(await call(odd.port, shaped, 'GET', '/api/jobs')).toMatchObject({ status: 200, json: { reached: 'another handler' } });
  });

  it('a lane releases the blind coverage of a report its job commissioned, and the release names its job', async () => {
    const h = await boot();
    await dispatchLane(h, 'parent');
    const token = h.authority.mint('parent').reveal();
    const blind = (id: string): Record<string, unknown> => review(h, id, 'parent', { title: 'review (blind)', review_role: 'blind', input_package: blindPackage });
    expect((await call(h.port, token, 'POST', '/api/dispatch', blind('rv-blind'))).status).toBe(202);
    await waitFor(() => h.ledger.getJob('rv-blind')?.status === 'delivered');
    expect(await call(h.port, token, 'GET', '/api/dispatch/jobs/rv-blind/blind-coverage')).toMatchObject({ status: 200, json: { state: 'qualifying', qualifying: true } });

    const reason = 'the reviewer was handed the task spec';
    const released = await call(h.port, token, 'POST', '/api/dispatch/jobs/rv-blind/blind-coverage/release', { reason, by: 'gru' });
    expect(released).toMatchObject({ status: 200, json: { job_id: 'rv-blind', idempotent: false } });
    expect(h.ledger.latestJobEvent('rv-blind', 'review.blind-coverage-released')?.payload).toEqual({
      reason, by: 'gru', target_sha: TARGET, package_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u), job_token_of: 'parent',
    });

    // The corrected review is admitted; released with the instance token, its release names no job.
    expect((await call(h.port, token, 'POST', '/api/dispatch', blind('rv-blind-2'))).status).toBe(202);
    await waitFor(() => h.ledger.getJob('rv-blind-2')?.status === 'delivered');
    expect((await call(h.port, INSTANCE, 'POST', '/api/dispatch/jobs/rv-blind-2/blind-coverage/release', { reason, by: 'gru' })).status).toBe(200);
    expect(h.ledger.latestJobEvent('rv-blind-2', 'review.blind-coverage-released')?.payload).not.toHaveProperty('job_token_of');
  });

  it('a job token that loses a creation race to another job\'s review is told nothing about it', async () => {
    // The server's first two looks at the job (the token's scope check and
    // the replay check) run before the other lane's review exists; the
    // dispatch then finds it taken.
    let hidden = 0;
    const h = await boot({
      serverLedger: (ledger) => new Proxy(ledger, {
        get(target, prop) {
          if (prop === 'getJob') return (id: string) => (id === 'rv-raced' && hidden++ < 2 ? null : target.getJob(id));
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
        },
      }),
    });
    await dispatchLane(h, 'parent');
    await dispatchLane(h, 'other');
    await deliveredReview(h, 'rv-raced', 'other', { request_id: 'their-request' });
    const token = h.authority.mint('parent').reveal();
    hidden = 0;
    const seqBefore = h.ledger.latestEventSeq();
    const raced = await call(h.port, token, 'POST', '/api/dispatch', review(h, 'rv-raced', 'parent', { request_id: 'my-request' }));
    expect(hidden).toBeGreaterThanOrEqual(2);
    expect(raced.status).toBe(409);
    expect(raced.json).toMatchObject({ error: 'review_request_conflict', job_id: 'rv-raced', request_id: 'my-request' });
    expect(String(raced.json['detail'])).toContain('is not a review of your job');
    expect(raced.json).not.toHaveProperty('readback');
    expect(raced.json).not.toHaveProperty('state');
    expect(JSON.stringify(raced.json)).not.toContain('their-request');
    expect(h.ledger.latestEventSeq()).toBe(seqBefore);
    expect(h.ledger.getJob('rv-raced')?.parentJobId).toBe('other');
  });

  it('a job token stops working once its job is terminal', async () => {
    const h = await boot();
    await dispatchLane(h, 'parent');
    await deliveredReview(h, 'rv-late', 'parent');
    const token = h.authority.mint('parent').reveal();
    expect((await call(h.port, token, 'GET', '/api/dispatch/jobs/rv-late/review-request')).status).toBe(200);
    for (const status of ['in-review', 'merged']) h.ledger.setJobStatus('parent', status);
    const expired = { status: 403, json: { error: 'job_token_expired', job_id: 'parent' } };
    expect(await call(h.port, token, 'GET', '/api/dispatch/jobs/rv-late/review-request')).toMatchObject(expired);
    expect(await call(h.port, token, 'POST', '/api/dispatch', review(h, 'rv-after', 'parent'))).toMatchObject(expired);
    expect(await call(h.port, token, 'POST', '/api/jobs/rv-late/disposition', { outcome: 'acted', directive_job_id: 'parent' })).toMatchObject(expired);
    expect(await call(h.port, token, 'GET', '/api/dispatch/jobs/parent/contract')).toMatchObject(expired);
    expect(await call(h.port, token, 'GET', '/api/dispatch/jobs/parent/review-rounds')).toMatchObject(expired);
    expect(String((await call(h.port, token, 'GET', '/api/dispatch/jobs/rv-late/review-request')).json['detail'])).toContain('is merged');
    expect(h.ledger.getJob('rv-after')).toBeNull();
    expect(h.ledger.getJob('rv-late')?.status).toBe('delivered');
  });

  it('a restart re-mints every token: one minted before it no longer verifies, and the next one does', async () => {
    const h = await boot();
    await dispatchLane(h, 'parent');
    const before = h.authority.mint('parent').reveal();
    // The same boot mints the same token for every session of the job.
    expect(h.authority.mint('parent').reveal()).toBe(before);
    expect(h.authority.jobOf(before)).toBe('parent');
    h.restart();
    expect(h.authority.jobOf(before)).toBeNull();
    const stale = await call(h.port, before, 'POST', '/api/dispatch', review(h, 'rv-stale', 'parent'));
    expect(stale).toMatchObject({ status: 401, json: { error: 'job_token_invalid' } });
    expect(String(stale.json['detail'])).toContain('next turn of your lane carries the current one in GRU_JOB_TOKEN');
    expect(h.ledger.getJob('rv-stale')).toBeNull();
    const after = h.authority.mint('parent').reveal();
    expect(after).not.toBe(before);
    expect((await call(h.port, after, 'POST', '/api/dispatch', review(h, 'rv-fresh', 'parent'))).status).toBe(202);
    // A token is bound to its own key: another boot's token for any job is not current.
    expect(createJobTokenAuthority().jobOf(after)).toBeNull();
    expect(() => createJobTokenAuthority(Buffer.alloc(8))).toThrow(/at least 32 bytes/u);
  });

  it('the registry hands the token to sessions in the job\'s own lane, the same one to a re-briefed minion, and none to a child, a review round, a commissioned reviewer or an isolated review', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-job-token-registry-'));
    const db = new LedgerDb(dir);
    closers.push(async () => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
    ledger.addJob({ id: 'job-a', repo: 'fixture', title: 'lane a' });
    const lane = (id: string, kind: 'job' | 'child' | 'review', extra: { jobId?: string; roundId?: string }): string => {
      const path = join(dir, id);
      mkdirSync(path);
      ledger.registerWorktree({ id, kind, repoPath: join(dir, 'repo'), repoName: 'fixture', path, sha: 'a'.repeat(40), ...extra });
      return path;
    };
    const jobLane = lane('job-a', 'job', { jobId: 'job-a' });
    const childLane = lane('child-1', 'child', { jobId: 'job-a' });
    const round = ledger.addRound({ jobId: 'job-a', targetRef: 'a'.repeat(40) }).id;
    const roundLane = lane(round, 'review', { roundId: round, jobId: 'job-a' });
    // A review job-a commissioned runs in a job lane of its own, as a minion.
    ledger.addJob({ id: 'rv-a', repo: 'fixture', title: 'review of a', deliverable: 'review', parentJobId: 'job-a', targetRef: PR, targetSha: TARGET });
    const reviewerLane = lane('rv-a', 'job', { jobId: 'rv-a' });
    const spawned: SpawnOptions[] = [];
    let next = 0;
    const runtime: AgentRuntime = {
      id: 'pi', capabilities: CAPS, health: () => ({ state: 'ok' }), dispose: async () => {},
      spawn: async (role: Role, options: SpawnOptions = {}): Promise<AgentHandle> => {
        spawned.push(options);
        const id = `worker-${String(++next)}`;
        return {
          id, role, sessionFile: join(dir, `${id}.jsonl`), capabilities: CAPS,
          health: () => ({ state: 'idle', lastActivity: null, sessionFile: join(dir, `${id}.jsonl`) }),
          cessationEvidence: () => 'ceased', subscribe: () => () => {},
          prompt: async () => {}, steer: async () => {}, followUp: async () => {},
          hasLiveProcess: () => false, isCompacting: () => false, dispose: async () => {},
        };
      },
    };
    class TestRegistry extends RuntimeRegistry {
      override runtimeIdFor(): RuntimeId { return 'pi'; }
      override runtimeFor(): AgentRuntime { return runtime; }
    }
    const authority = createJobTokenAuthority();
    const config = { ...loadConfig({ GRU_COMMAND_HOME: dir }), concurrency: { maxWorkers: 8 } };
    const registry = new TestRegistry({
      config, store: {} as SessionStore,
      laneProvenanceFor: (cwd) => laneProvenanceFromLedger(ledger, () => {})(cwd),
      jobTokenFor: jobTokenForLane(ledger, authority),
    });
    for (const cwd of [jobLane, jobLane, childLane, roundLane, reviewerLane, join(dir, 'elsewhere')]) {
      const handle = await registry.spawn('minion', { cwd });
      await handle.dispose();
    }
    const isolated = await registry.spawn('minion', { cwd: jobLane, isolatedReview: { systemPrompt: 'Review.', tools: ['read'] } });
    await isolated.dispose();
    const tokens = spawned.map((options) => options.jobToken?.reveal() ?? null);
    // A minion and the fresh minion a re-brief starts on the same lane carry the same token.
    expect(tokens[0]).not.toBeNull();
    expect(tokens[1]).toBe(tokens[0]);
    expect(authority.jobOf(tokens[0]!)).toBe('job-a');
    expect(tokens.slice(2)).toEqual([null, null, null, null, null]);
    expect(spawned[2]?.laneProvenance?.laneId).toBe('child-1');
    expect(spawned[3]?.laneProvenance?.laneId).toBe(round);
    expect(spawned[4]?.laneProvenance).toMatchObject({ laneId: 'rv-a', jobId: 'rv-a' });
  });

  it('a token shows only its job when printed, logged or serialised, rides only its own lane, and never an inherited environment', () => {
    const authority = createJobTokenAuthority();
    const token = authority.mint('job-a');
    const secret = token.reveal();
    expect(secret).toMatch(/^gcjob\./u);
    for (const shown of [String(token), `${token}`, JSON.stringify({ token }), inspect(token), inspect({ nested: { token } })]) {
      expect(shown).not.toContain(secret);
      expect(shown).toContain('job token of job-a');
    }
    const lane = { laneId: 'job-a', jobId: 'job-a', token: newLaneToken() };
    expect(sessionLaneEnv(lane, token)).toEqual({ GRU_LANE_TOKEN: lane.token, GRU_LANE_JOB: 'job-a', [JOB_TOKEN_ENV]: secret });
    expect(sessionLaneEnv(lane, undefined)).toEqual({ GRU_LANE_TOKEN: lane.token, GRU_LANE_JOB: 'job-a' });
    expect(sessionLaneEnv(undefined, undefined)).toBeUndefined();
    expect(() => sessionLaneEnv({ ...lane, laneId: 'job-b', jobId: 'job-b' }, token)).toThrow(/job token of job-a was handed to a session in lane job-b/u);
    expect(() => sessionLaneEnv(undefined, token)).toThrow(/outside any lane/u);
    // GC started from inside a lane never passes on a job token it inherited.
    expect(carriesLaneEnv({ [JOB_TOKEN_ENV]: secret })).toBe(true);
    expect(withoutLaneEnv({ PATH: '/bin', [JOB_TOKEN_ENV]: secret })).toEqual({ PATH: '/bin' });
    // Malformed, re-spelt or foreign tokens never verify.
    expect(authority.jobOf('gcjob.')).toBeNull();
    expect(authority.jobOf(secret.replace('gcjob.', 'gcjob.=='))).toBeNull();
    expect(authority.jobOf(`${secret}x`)).toBeNull();
    // The MAC's last character holds two bits the decoder ignores: a
    // re-spelling decodes to the same bytes and is still refused.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const mac = secret.slice(secret.lastIndexOf('.') + 1);
    const respelt = `${mac.slice(0, -1)}${alphabet[alphabet.indexOf(mac.at(-1)!) ^ 1]!}`;
    expect(Buffer.from(respelt, 'base64url').equals(Buffer.from(mac, 'base64url'))).toBe(true);
    expect(authority.jobOf(`${secret.slice(0, secret.lastIndexOf('.') + 1)}${respelt}`)).toBeNull();
    expect(authority.jobOf(INSTANCE)).toBeNull();
    expect(() => authority.mint(' ')).toThrow(/needs a job id/u);
  });
});
