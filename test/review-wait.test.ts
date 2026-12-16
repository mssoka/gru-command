import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventBus, type BusEvent } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { loadConfig, type Role } from '../src/config.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { DispatchService } from '../src/dispatch/service.js';
import { WaveRunner } from '../src/dispatch/perkins.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import { createJobTokenAuthority, jobTokenRoute, type JobTokenAuthority } from '../src/job-token.js';
import type { ReviewRequestReadback } from '../src/dispatch/review-request.js';
import {
  ciObservationOf, ciProgressSince, hostReviewWaits, laneCiWatch, latestCiObservation, parseReviewWaitRequest, PROVIDER_DECIDE_GRACE_MS,
  PROVIDER_OVERDUE_MS, providerResumeOf, providerStopOverdue, ReviewWaits, reviewReportLocation, REVIEW_WAIT_MAX_S, reviewWaitOutcome, type CiWatch, type ReviewResume,
  type ReviewWaitAnswer, type ReviewWaitRow,
} from '../src/dispatch/review-wait.js';
import { GitHubSignalPoll, type GhApiPort, type GhCheckRun, type GhPull } from '../src/dispatch/github-poll.js';
import { GitLabSignalPoll } from '../src/dispatch/gitlab-poll.js';
import type { RepoRemote } from '../src/dispatch/review-path.js';
import type { AgentCapabilities, AgentHandle, SpawnOptions } from '../src/runtime/types.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

/**
 * #704: a lane waits for its reviews and its head's CI with one call that
 * answers as soon as they settle, and otherwise at the limit it states. A
 * failed or stopped review, failed CI, the limit and a service stop each end
 * the wait with a named answer. The wait is settled by the event bus, takes
 * the lane's own job token only, and holds no worker slot. Disposable
 * fixtures, no paid reviewer.
 */

const INSTANCE = 'review-wait-instance-token';
const PR = 'https://git.example.invalid/o/r/pull/704';
const TARGET = 'f'.repeat(40);
const HEAD = 'c'.repeat(40);
const OTHER_HEAD = 'd'.repeat(40);
const CAPS: AgentCapabilities = {
  streaming: true, steer: 'native', resume: 'file', images: false, thinking: false, thinkingLevelControl: false, followUp: false,
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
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
  readonly waits: ReviewWaits;
  readonly authority: JobTokenAuthority;
  readonly repo: FixtureRepo;
  /** A reviewer's briefing turn waits here, per review job. */
  readonly turnOf: (jobId: string) => Hold;
  /** Every reviewer waits here for its worker slot. */
  readonly slot: Hold;
  watch: CiWatch;
  /** Reviews whose reviewer crashes in its turn. */
  readonly crash: Set<string>;
  /** How many readbacks the waits made. */
  readonly reads: () => number;
  /** Whether provider recovery is on for the resume rule. */
  recoveryOn: boolean;
  /** Reviews whose readback fails, as a malformed record does. */
  readonly brokenReads: Set<string>;
  /** When the provider-recovery sensor last completed a check. */
  sensorLookedAt: string | null;
  /** What the dispatch server logged. */
  readonly logged: { readonly level: string; readonly msg: string; readonly fields: Record<string, unknown> | undefined }[];
}

/** `wiring: 'service'` builds the waits exactly as the service does
 * (`hostReviewWaits`, Silas on): the harness's own seams (the CI-watch
 * switch, broken reads, the read count) are then not in play. */
async function boot(opts: { readonly hosted?: boolean; readonly wiring?: 'service' } = {}): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-review-wait-'));
  writeFileSync(join(dir, 'config.toml'), `[auth]\ntoken = "${INSTANCE}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  mkdirSync(join(dir, 'wtroot'));
  const cfg = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  const worktrees = new InMemoryWorktreePort(join(dir, 'wtroot'), ledger);
  const turns = new Map<string, Hold>();
  const turnOf = (jobId: string): Hold => {
    if (!turns.has(jobId)) turns.set(jobId, new Hold());
    return turns.get(jobId)!;
  };
  const slot = new Hold();
  const crash = new Set<string>();
  let spawns = 0;
  const spawner = async (role: Role, options?: SpawnOptions): Promise<AgentHandle> => {
    await slot.pass();
    options?.residentAdmitted?.();
    spawns += 1;
    const id = `agent-${String(spawns)}`;
    const sessionFile = join(dir, `${id}.jsonl`);
    writeFileSync(sessionFile, '');
    return {
      role, id, sessionFile, capabilities: CAPS,
      async prompt(text: string) {
        const job = /^Dispatch briefing — job (\S+)\n/u.exec(text)?.[1];
        if (job !== undefined) await turnOf(job).pass();
        if (job !== undefined && crash.has(job)) throw new Error('the reviewer session exited (code 1)');
      },
      async steer() {}, async followUp() {},
      subscribe() { return () => {}; },
      health() { return { state: 'idle' as const, lastActivity: null, sessionFile }; },
      async dispose() {},
    };
  };
  const dispatch = new DispatchService({
    ledger, worktrees, spawner, allowUnboundBlindPackages: true,
    sessionToolResults: () => [],
    residency: () => ({ capacity: 4, occupied: 0, queued: 0 }),
  });
  let reads = 0;
  const harness: Harness = {
    port: 0, ledger, authority: createJobTokenAuthority(), repo: makeFixtureRepo('fixture-review-wait'), turnOf, slot,
    watch: { watched: true },
    crash,
    reads: () => reads,
    recoveryOn: true,
    brokenReads: new Set<string>(),
    sensorLookedAt: null,
    logged: [],
    waits: undefined as unknown as ReviewWaits,
  };
  const waits = opts.wiring === 'service'
    ? hostReviewWaits({
      bus, ledger, readReview: (jobId) => dispatch.reviewRequest(jobId),
      providerRecovery: { get enabled() { return harness.recoveryOn; }, get lastLookedAt() { return harness.sensorLookedAt; } },
      silas: { enabled: true, pollIntervalMs: 60_000 },
    })
    : new ReviewWaits({
      bus,
      readReview: (jobId) => {
        reads += 1;
        if (harness.brokenReads.has(jobId)) throw new Error(`review job "${jobId}" has a spawn receipt without an agent id`);
        return dispatch.reviewRequest(jobId);
      },
      reportOf: (jobId) => reviewReportLocation(ledger, jobId),
      resumeOf: (jobId) => providerResumeOf(ledger, jobId, { recoveryOn: harness.recoveryOn, now: Date.now(), sensorLookedAt: harness.sensorLookedAt }),
      latestCi: (jobId) => latestCiObservation(ledger, jobId),
      ciSince: (jobId, afterSeq) => ciProgressSince(ledger, jobId, afterSeq),
      ciWatch: () => harness.watch,
    });
  (harness as { waits: ReviewWaits }).waits = waits;
  const wave = new WaveRunner({ ledger, worktrees, spawner, bus });
  const server = createDispatchServer({
    pendingProducerBlockers: () => [], config: cfg, dispatch, wave, ledger, jobTokens: harness.authority,
    log: (level, msg, fields) => { harness.logged.push({ level, msg, fields }); },
    ...(opts.hosted === false ? {} : { reviewWaits: waits }),
  });
  const http: HttpServer = createServer((req, res) => {
    if (server.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
  closers.push(async () => {
    waits.stop();
    slot.open();
    for (const hold of turns.values()) hold.open();
    await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
    await wave.shutdown();
    db.close();
    harness.repo.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  harness.port = (http.address() as AddressInfo).port;
  return harness;
}

async function call(port: number, bearer: string, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${String(port)}${path}`, {
    method,
    headers: { authorization: `Bearer ${bearer}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  return { status: res.status, json: ((await res.json().catch(() => null)) ?? {}) as Record<string, unknown> };
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  expect(check()).toBe(true);
}

/** Let every pending bus evaluation run. */
const settleTicks = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

async function dispatchLane(h: Harness, id: string): Promise<string> {
  const lane = await call(h.port, INSTANCE, 'POST', '/api/dispatch', { job_id: id, repo_path: h.repo.path, title: `feature ${id}`, briefing: 'Build the feature.' });
  expect(lane.status).toBe(202);
  await waitFor(() => h.ledger.latestJobEvent(id, 'job.delivered') !== null);
  return h.authority.mint(id).reveal();
}

/** A review of `parent` commissioned with its job token; its reviewer holds
 * in its turn until the test opens it. */
async function commission(h: Harness, token: string, id: string, parent = 'parent', extra: Record<string, unknown> = {}): Promise<void> {
  h.turnOf(id).close();
  const accepted = await call(h.port, token, 'POST', '/api/dispatch', {
    job_id: id, repo_path: h.repo.path, title: 'review (edges)', briefing: 'Review the change read-only.',
    deliverable: 'review', review_role: 'claims', target_ref: PR, target_sha: TARGET, parent_job_id: parent,
    request_id: `${id}-request`, ...extra,
  });
  expect(accepted.status).toBe(202);
}

const startWait = (h: Harness, token: string, body: Record<string, unknown>, job = 'parent', signal?: AbortSignal) =>
  call(h.port, token, 'POST', `/api/dispatch/jobs/${job}/wait`, body, signal);

const rowsOf = (json: Record<string, unknown>): Record<string, Record<string, unknown>> =>
  Object.fromEntries((json['reviews'] as Record<string, unknown>[]).map((row) => [row['job_id'], row]));

function branchState(h: Harness, sha: string | null, ci: Record<string, unknown> | null, pr: number | null = 704): void {
  h.ledger.appendCustomEvent({
    kind: 'github.branch-state', jobId: 'parent',
    payload: {
      repo: 'o/r', branch: 'gru/parent', sha, merged: false, pr_open: pr === null ? null : true, mergeable_state: pr === null ? null : 'clean',
      pr_number: pr, pr_url: pr === null ? null : PR, merge_commit_sha: null, ci,
    },
  });
}

const ROUTE = 'fixture/model@fp';
const NEXT_CHECK = '2030-01-01T00:00:00.000Z';

/** A review whose reviewer's turn failed, so the dispatch blocked it; its
 * reviewer's agent id. */
async function crashReview(h: Harness, token: string, id: string): Promise<string> {
  h.crash.add(id);
  await commission(h, token, id);
  await waitFor(() => h.ledger.latestJobEvent(id, 'job.minion-spawned') !== null);
  h.turnOf(id).open();
  await waitFor(() => h.ledger.getJob(id)?.status === 'blocked');
  return String((h.ledger.latestJobEvent(id, 'job.minion-error')!.payload as Record<string, unknown>)['agentId']);
}

/** The provider-recovery sensor's wait for a review stopped by its
 * provider's usage limit, on a route it next checks at NEXT_CHECK. */
function providerWait(h: Harness, jobId: string, agentId: string): string {
  const now = new Date().toISOString();
  h.ledger.upsertProviderRoute({
    routeKey: ROUTE, provider: 'fixture', model: 'model', endpoint: 'https://provider.example.invalid/v1', credentialFingerprint: 'fp',
    incidentSeq: 1, windowStart: now, attemptsInWindow: 1, nextCheckAt: NEXT_CHECK, lastAttemptAt: now, lastResult: 'still-limited',
    consecutiveProbeFailures: 0, falseRecoveryCount: 0, suspendedUntil: null, updatedAt: now,
  });
  const id = `wait-${jobId}`;
  h.ledger.recordProviderWait({
    id, routeKey: ROUTE, provider: 'fixture', model: 'model', endpoint: 'https://provider.example.invalid/v1', credentialFingerprint: 'fp',
    waiterKind: 'job-minion', jobId, agentId, slotId: null, sessionFile: null, continuation: null, jobStatusAtEstablishment: 'blocked',
    lineageKey: `job:${jobId}`, incidentId: `incident-${jobId}`, incidentGeneration: 1, reasonClass: 'temporary-recoverable:429',
  });
  return id;
}

/** The provider route as the sensor last recorded it. */
function providerRoute(h: Harness, times: { readonly nextCheckAt: string; readonly suspendedUntil: string | null }): void {
  const now = new Date().toISOString();
  h.ledger.upsertProviderRoute({
    routeKey: ROUTE, provider: 'fixture', model: 'model', endpoint: 'https://provider.example.invalid/v1', credentialFingerprint: 'fp',
    incidentSeq: 1, windowStart: now, attemptsInWindow: 1, nextCheckAt: times.nextCheckAt, lastAttemptAt: now, lastResult: 'still-limited',
    consecutiveProbeFailures: 0, falseRecoveryCount: 0, suspendedUntil: times.suspendedUntil, updatedAt: now,
  });
}

/** The supervisor's stop of a reviewer at its provider's usage limit. */
function quotaStop(h: Harness, agentId: string, failureClass = 'quota_wall'): void {
  h.ledger.appendCustomEvent({ kind: 'supervision.escalated', agentId, payload: { class: failureClass, restarts: 0, slot: null } });
}

describe('waiting for reviews and CI (#704)', () => {
  it('answers once every named review has delivered — not before — with each one\'s coverage and where its report is', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    await commission(h, token, 'rv-a');
    await commission(h, token, 'rv-b');
    await waitFor(() => h.ledger.latestJobEvent('rv-a', 'job.minion-spawned') !== null && h.ledger.latestJobEvent('rv-b', 'job.minion-spawned') !== null);

    const waiting = startWait(h, token, { reviews: ['rv-a', 'rv-b'], wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    h.turnOf('rv-a').open();
    await waitFor(() => h.ledger.getJob('rv-a')?.status === 'delivered');
    await settleTicks();
    // One review is in: the other still runs, so the wait goes on.
    expect(h.waits.openCount).toBe(1);

    h.turnOf('rv-b').open();
    const answer = await waiting;
    expect(answer.status).toBe(200);
    expect(answer.json).toMatchObject({ outcome: 'settled', wait_s: 60, ci: null });
    expect(String(answer.json['detail'])).toBe('All 2 reviews you named have delivered.');
    const rows = rowsOf(answer.json);
    for (const id of ['rv-a', 'rv-b']) {
      const agentId = (h.ledger.latestJobEvent(id, 'job.delivered')!.payload as { agentId: string }).agentId;
      expect(rows[id]).toMatchObject({
        request_id: `${id}-request`, state: 'delivered', counts_as_coverage: true, coverage_reason: 'report delivered',
        report: { agent_id: agentId, session_file: h.ledger.getAgent(agentId)!.sessionFile },
      });
      expect(String((rows[id]!['report'] as Record<string, unknown>)['session_file'])).toMatch(/agent-\d+\.jsonl$/u);
    }
    expect(Number(answer.json['waited_ms'])).toBeLessThan(60_000);
    expect(h.waits.openCount).toBe(0);
  });

  it('answers at once when what it names has already settled', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    await commission(h, token, 'rv-done');
    h.turnOf('rv-done').open();
    await waitFor(() => h.ledger.getJob('rv-done')?.status === 'delivered');
    branchState(h, HEAD, { sha: HEAD, status: 'green', signature: '', failures: [], checks: ['test'], runs: [{ name: 'test', url: 'https://ci.example.invalid/1' }] });

    const answer = await startWait(h, token, { reviews: ['rv-done'], ci_sha: HEAD, wait_s: REVIEW_WAIT_MAX_S });
    expect(answer.json).toMatchObject({
      outcome: 'settled',
      ci: { sha: HEAD, state: 'green', observed_sha: HEAD, checks: [{ name: 'test', url: 'https://ci.example.invalid/1' }], failures: [] },
    });
    expect(String(answer.json['detail'])).toBe(`The review you named has delivered, and CI passed on ${HEAD.slice(0, 12)}.`);
    expect(rowsOf(answer.json)['rv-done']).toMatchObject({ state: 'delivered', counts_as_coverage: true });
    expect(Number(answer.json['waited_ms'])).toBeLessThan(5_000);
    expect(h.waits.openCount).toBe(0);
  });

  it('names the replacement of a review it took the place of as the one to wait for, and keeps the blind words for any other uncounted row (#703)', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    await commission(h, token, 'rv-old');
    h.turnOf('rv-old').open();
    await waitFor(() => h.ledger.getJob('rv-old')?.status === 'delivered');
    // Its report came back unusable: the lens is replaced on the same head, naming it.
    await commission(h, token, 'rv-new', 'parent', { replaces_review: { job_id: 'rv-old', reason: 'its report said the content was missing' } });
    h.turnOf('rv-new').open();
    await waitFor(() => h.ledger.getJob('rv-new')?.status === 'delivered');

    const answer = await startWait(h, token, { reviews: ['rv-old', 'rv-new'], wait_s: 60 });
    expect(answer.json).toMatchObject({ outcome: 'settled' });
    expect(String(answer.json['detail'])).toBe(
      'All 2 reviews you named have delivered. Review "rv-old" does not count: review "rv-new" replaced it, and "rv-new" is the one to wait for.',
    );
    const rows = rowsOf(answer.json);
    expect(rows['rv-old']).toMatchObject({ state: 'delivered', counts_as_coverage: false, replaced_by: 'rv-new' });
    expect(rows['rv-new']).toMatchObject({ state: 'delivered', counts_as_coverage: true, replaced_by: null });

    // A row that does not count for another reason keeps today's words, next to a replaced one.
    const row = (jobId: string, replacedBy: string | null): ReviewWaitRow => ({
      job_id: jobId, request_id: `${jobId}-request`, state: 'delivered', counts_as_coverage: false, coverage_reason: 'test',
      replaced_by: replacedBy, reason: null, queue: null, report: null, resume: null,
    });
    expect(reviewWaitOutcome([row('rv-a', 'rv-a2'), row('rv-blind', null)], null)).toEqual({
      outcome: 'settled',
      detail: 'All 2 reviews you named have delivered. Review "rv-a" does not count: review "rv-a2" replaced it, and "rv-a2" is the one to wait for. ' +
        '"rv-blind" does not count as coverage (see its coverage_reason): replace it under the blind-coverage rules before you rely on it.',
    });
  });

  it('a review that fails ends the wait at once while the others still run', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    await commission(h, token, 'rv-running');
    await commission(h, token, 'rv-dies');
    await waitFor(() => h.ledger.latestJobEvent('rv-dies', 'job.minion-spawned') !== null);

    const waiting = startWait(h, token, { reviews: ['rv-running', 'rv-dies'], wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    // Its job is closed without a report that counts.
    h.ledger.setJobStatus('rv-dies', 'done');
    const answer = await waiting;
    expect(answer.json).toMatchObject({ outcome: 'review_failed' });
    expect(String(answer.json['detail'])).toBe('Review "rv-dies" ended without a report that counts, so its part is not covered. ' +
      'Replace it with a new request and a new job id, then call the wait again naming the new job id in its place and every other review that has not delivered.');
    const rows = rowsOf(answer.json);
    expect(rows['rv-dies']).toMatchObject({ state: 'failed', counts_as_coverage: false, report: null });
    expect(rows['rv-running']).toMatchObject({ state: 'admitted', counts_as_coverage: false, report: null });
  });

  it('a reviewer that crashes ends the wait at once, naming its error', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    await commission(h, token, 'rv-running');
    h.crash.add('rv-crash');
    await commission(h, token, 'rv-crash');
    await waitFor(() => h.ledger.latestJobEvent('rv-crash', 'job.minion-spawned') !== null);

    const waiting = startWait(h, token, { reviews: ['rv-running', 'rv-crash'], wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    h.turnOf('rv-crash').open();
    const answer = await waiting;
    expect(answer.json).toMatchObject({ outcome: 'review_stopped' });
    const rows = rowsOf(answer.json);
    expect(rows['rv-crash']).toMatchObject({ state: 'stopped', counts_as_coverage: false, report: null });
    expect(String(rows['rv-crash']!['reason'])).toContain('the reviewer session exited');
    expect(rows['rv-running']).toMatchObject({ state: 'admitted' });
  });

  it('a reviewer that never starts ends the wait with a named answer once its review stops', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    h.slot.close();
    await commission(h, token, 'rv-never');
    await waitFor(() => h.waits !== undefined && h.ledger.getJob('rv-never') !== null);

    const waiting = startWait(h, token, { reviews: ['rv-never'], wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    // The pool never grants it a slot; operations parks it.
    h.ledger.setJobStatus('rv-never', 'parked');
    const answer = await waiting;
    expect(answer.json).toMatchObject({ outcome: 'review_stopped' });
    expect(String(answer.json['detail'])).toContain('so its part is not covered, and you may not replace it. Report it, naming its request id and state, and end your turn');
    expect(String(answer.json['detail'])).toContain('Do not name it in another wait: the wait answers at once.');
    expect(rowsOf(answer.json)['rv-never']).toMatchObject({ state: 'stopped', counts_as_coverage: false });
    expect(h.ledger.latestJobEvent('rv-never', 'job.minion-spawned')).toBeNull();
  });

  it('the limit ends the wait with every state as it stands', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    await commission(h, token, 'rv-slow');
    await waitFor(() => h.ledger.latestJobEvent('rv-slow', 'job.minion-spawned') !== null);
    branchState(h, OTHER_HEAD, { sha: OTHER_HEAD, status: 'green', signature: '', failures: [], checks: ['test'] });

    const answer = await startWait(h, token, { reviews: ['rv-slow'], ci_sha: HEAD, wait_s: 1 });
    expect(answer.json).toMatchObject({
      outcome: 'limit', wait_s: 1,
      ci: { sha: HEAD, state: 'not-observed', observed_sha: OTHER_HEAD, checks: [], failures: [] },
    });
    expect(String(answer.json['detail'])).toBe(
      `Nothing you named settled within 1 s ("rv-slow" is admitted; GC has not seen a CI result on ${HEAD.slice(0, 12)} yet ` +
      `(the last head it saw is ${OTHER_HEAD.slice(0, 12)})): call the wait again with the same body.`);
    expect(Number(answer.json['waited_ms'])).toBeGreaterThanOrEqual(1_000);
    expect(rowsOf(answer.json)['rv-slow']).toMatchObject({ state: 'admitted', counts_as_coverage: false });
    expect(h.waits.openCount).toBe(0);
  });

  it('a service stop answers every open wait, and every later wait at once', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    await commission(h, token, 'rv-open');

    const waiting = startWait(h, token, { reviews: ['rv-open'], wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    h.waits.stop();
    const answer = await waiting;
    expect(answer.json).toMatchObject({ outcome: 'service_stopping' });
    expect(String(answer.json['detail'])).toContain('GC is stopping or restarting');
    expect(rowsOf(answer.json)['rv-open']).toMatchObject({ counts_as_coverage: false });

    const later = await startWait(h, token, { reviews: ['rv-open'], wait_s: 60 });
    expect(later.json).toMatchObject({ outcome: 'service_stopping' });
    expect(Number(later.json['waited_ms'])).toBeLessThan(5_000);
    expect(h.waits.openCount).toBe(0);
  });

  it('waits for CI on the named head only: another head and a pending run go on, green settles, red ends it', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');

    const waiting = startWait(h, token, { ci_sha: HEAD.toUpperCase(), wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    branchState(h, OTHER_HEAD, { sha: OTHER_HEAD, status: 'green', signature: '', failures: [], checks: ['test'] });
    branchState(h, HEAD, null);
    branchState(h, HEAD, { sha: HEAD, status: 'pending', signature: '', failures: [], checks: [] });
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    branchState(h, HEAD, { sha: HEAD, status: 'green', signature: '', failures: [], checks: ['build', 'test'] });
    expect((await waiting).json).toMatchObject({
      outcome: 'settled', reviews: [], ci: { sha: HEAD, state: 'green', checks: [{ name: 'build', url: null }, { name: 'test', url: null }] },
    });

    const red = startWait(h, token, { ci_sha: OTHER_HEAD.replace(/^d/u, 'e'), wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    const redHead = OTHER_HEAD.replace(/^d/u, 'e');
    branchState(h, redHead, {
      sha: redHead, status: 'failed', signature: 'x', checks: ['lint'],
      failures: [{ name: 'lint', conclusion: 'failure', url: 'https://ci.example.invalid/9' }],
    });
    const failed = (await red).json;
    expect(failed).toMatchObject({
      outcome: 'ci_failed',
      ci: { sha: redHead, state: 'failed', failures: [{ name: 'lint', conclusion: 'failure', url: 'https://ci.example.invalid/9' }] },
    });
    const seq = (failed['ci'] as Record<string, unknown>)['observed_seq'];
    expect(seq).toBe(h.ledger.latestJobEvent('parent', 'github.branch-state')!.seq);
    expect(String(failed['detail'])).toBe(
      `CI failed on ${redHead.slice(0, 12)} (recorded ${String((failed['ci'] as Record<string, unknown>)['observed_at'])}, event ${String(seq)}): lint (failure). ` +
      `Fix it and wait on the new head; if you re-ran CI on this head instead, call the wait again with "ci_after_seq": ${String(seq)}.`);
  });

  it('waits for a GitLab merge request\'s head pipeline the same way', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    const observed = (status: string): void => {
      h.ledger.appendCustomEvent({
        kind: 'gitlab.mr-observed', jobId: 'parent',
        payload: {
          host: 'gitlab.example.invalid', project: 'g/r', mr_iid: 7, state: 'opened', head_sha: HEAD,
          head_pipeline: { id: 31, sha: HEAD, status, source: 'merge_request_event', web_url: 'https://gitlab.example.invalid/g/r/-/pipelines/31' },
        },
      });
    };
    const waiting = startWait(h, token, { ci_sha: HEAD, wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    observed('running');
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    observed('success');
    expect((await waiting).json).toMatchObject({
      outcome: 'settled', ci: { sha: HEAD, state: 'green', checks: [{ name: 'pipeline 31', url: 'https://gitlab.example.invalid/g/r/-/pipelines/31' }] },
    });
  });

  it('takes the lane\'s own job token only, names what it refuses, and waits for nothing it refused', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    const otherToken = await dispatchLane(h, 'other');
    await commission(h, otherToken, 'rv-other', 'other');
    const untracked = await call(h.port, INSTANCE, 'POST', '/api/dispatch', {
      job_id: 'rv-untracked', repo_path: h.repo.path, title: 'review', briefing: 'Review read-only.', deliverable: 'review',
      review_role: 'claims', target_ref: PR, target_sha: TARGET, parent_job_id: 'parent',
    });
    expect(untracked.status).toBe(202);

    const instance = await startWait(h, INSTANCE, { ci_sha: HEAD });
    expect(instance).toMatchObject({ status: 403, json: { error: 'review_wait_job_token_only', job_id: 'parent' } });
    expect(await startWait(h, otherToken, { ci_sha: HEAD })).toMatchObject({ status: 403, json: { error: 'job_token_scope_refused', job_id: 'other' } });
    expect(await startWait(h, token, { reviews: ['rv-other'] })).toMatchObject({ status: 403, json: { error: 'job_token_scope_refused', job_id: 'parent' } });
    expect(await startWait(h, token, { reviews: ['rv-untracked'] })).toMatchObject({ status: 404, json: { error: 'review_request_not_found', job_id: 'rv-untracked' } });
    for (const body of [{}, { reviews: [] }, { ci_sha: 'abc' }, { ci_sha: HEAD, wait_s: REVIEW_WAIT_MAX_S + 1 }, { ci_sha: HEAD, wait_s: 1.5 },
      { reviews: ['rv-a', 'rv-a'] }, { reviews: 'rv-a' }, { ci_sha: HEAD, poll: true }, { reviews: ['rv-a'], ci_after_seq: 3 },
      { ci_sha: HEAD, ci_after_seq: 0 }, { ci_sha: HEAD, ci_after_seq: '3' }, { reviews: ['../escape'] }, { ci_sha: HEAD, wait_s: 0 },
      { reviews: Array.from({ length: 17 }, (_, i) => `rv-${String(i)}`) }]) {
      const refused = await startWait(h, token, body);
      expect(refused, JSON.stringify(body)).toMatchObject({ status: 400, json: { error: 'invalid_request' } });
      expect(String(refused.json['correction'])).toContain('"wait_s" defaults to 100.');
    }
    // A body that is not JSON is refused the same way, never a server error.
    const garbled = await fetch(`http://127.0.0.1:${String(h.port)}/api/dispatch/jobs/parent/wait`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"reviews": [',
    });
    expect(garbled.status).toBe(400);
    expect(await garbled.json()).toMatchObject({
      error: 'invalid_request', detail: expect.stringContaining('request body is not valid JSON'), correction: expect.stringContaining('"wait_s" defaults to 100.'),
    });
    h.watch = { watched: false, reason: 'this lane has neither.' };
    expect(await startWait(h, token, { ci_sha: HEAD })).toMatchObject({
      status: 409, json: { error: 'ci_not_watched', job_id: 'parent', ci_sha: HEAD, retry_authorized: false, detail: 'GC cannot wait for CI on this lane: this lane has neither.' },
    });
    expect(h.waits.openCount).toBe(0);
    // The service-wide gate lets a job token reach this route and no other new one.
    expect(jobTokenRoute('POST', '/api/dispatch/jobs/parent/wait')).toEqual({ kind: 'review-wait', jobId: 'parent' });
    expect(jobTokenRoute('GET', '/api/dispatch/jobs/parent/wait')).toBeNull();
  });

  it('a reviewer stopped by its provider\'s usage limit keeps the wait open while GC waits it out, says so at the limit, and settles once GC resumes it; a cancelled provider wait ends it at once', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    const agent = await crashReview(h, token, 'rv-wall');
    const wait = providerWait(h, 'rv-wall', agent);

    const first = await startWait(h, token, { reviews: ['rv-wall'], wait_s: 1 });
    expect(first.json).toMatchObject({ outcome: 'limit' });
    expect(rowsOf(first.json)['rv-wall']).toMatchObject({
      state: 'stopped', counts_as_coverage: false,
      resume: { by: 'provider-limit', state: 'waiting', retry_at: NEXT_CHECK, decide_by: null, overdue: false },
    });
    expect(String(first.json['detail'])).toBe(
      `Nothing you named settled within 1 s ("rv-wall" is stopped by its provider's usage limit: GC checks the limit again at ${NEXT_CHECK} ` +
      'and resumes it by itself): call the wait again with the same body.');

    const second = startWait(h, token, { reviews: ['rv-wall'], wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    h.ledger.setProviderWaitStatus(wait, 'recovered-pending');
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    // Provider recovery claims the wait and re-opens the review; its reviewer delivers.
    h.ledger.setProviderWaitStatus(wait, 'claimed');
    h.ledger.setJobStatus('rv-wall', 'working');
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    h.ledger.setJobStatus('rv-wall', 'delivered');
    const settled = await second;
    expect(settled.json).toMatchObject({ outcome: 'settled' });
    expect(rowsOf(settled.json)['rv-wall']).toMatchObject({ state: 'delivered', resume: null });

    // A provider wait the sensor cancels leaves a stop nothing resumes: the wait ends at once.
    const other = await crashReview(h, token, 'rv-cancelled');
    const cancelled = providerWait(h, 'rv-cancelled', other);
    const third = startWait(h, token, { reviews: ['rv-cancelled'], wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    h.ledger.setProviderWaitStatus(cancelled, 'cancelled', { why: 'job parked (owner/ops hold)' });
    const stopped = await third;
    expect(stopped.json).toMatchObject({ outcome: 'review_stopped' });
    expect(rowsOf(stopped.json)['rv-cancelled']).toMatchObject({ state: 'stopped', resume: null });
    expect(Number(stopped.json['waited_ms'])).toBeLessThan(10_000);
  });

  it('a provider-limit stop whose block lands before its provider wait keeps the wait open while GC decides, and only then', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    const agent = await crashReview(h, token, 'rv-race');
    quotaStop(h, agent);
    const stoppedAt = Date.parse(h.ledger.latestSupervisionEvent(agent)!.ts);

    const waiting = startWait(h, token, { reviews: ['rv-race'], wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    const deciding = providerResumeOf(h.ledger, 'rv-race', { recoveryOn: true, now: stoppedAt, sensorLookedAt: null });
    expect(deciding).toEqual({
      by: 'provider-limit', state: 'deciding', retry_at: null, decide_by: new Date(stoppedAt + PROVIDER_DECIDE_GRACE_MS).toISOString(), overdue: false,
    });
    // Once the sensor records its wait, the wait goes on for the provider.
    providerWait(h, 'rv-race', agent);
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    expect(providerResumeOf(h.ledger, 'rv-race', { recoveryOn: true, now: stoppedAt, sensorLookedAt: null })).toMatchObject({ state: 'waiting' });
    // A directive recovery hold keeps recovery from resuming it, so the wait does not wait for it.
    const held = new Proxy(h.ledger, { get: (target, key) => key === 'hasOpenDirectiveRecoveryHold' ? () => true : Reflect.get(target, key, target) as unknown });
    expect(providerResumeOf(held, 'rv-race', { recoveryOn: true, now: stoppedAt, sensorLookedAt: null })).toBeNull();
    h.waits.stop();
    expect((await waiting).json).toMatchObject({ outcome: 'service_stopping' });
    // A provider wait the sensor recorded and closed has decided the stop.
    h.ledger.setProviderWaitStatus('wait-rv-race', 'cancelled', { why: 'recovery evidence no longer current' });
    expect(providerResumeOf(h.ledger, 'rv-race', { recoveryOn: true, now: stoppedAt, sensorLookedAt: null })).toBeNull();

    // Without that wait the stop is final once GC had its time to decide, with
    // provider recovery off, after another kind of stop, or after a plain crash.
    const plain = await crashReview(h, token, 'rv-plain');
    expect(providerResumeOf(h.ledger, 'rv-plain', { recoveryOn: true, now: Date.now(), sensorLookedAt: null })).toBeNull();
    quotaStop(h, plain);
    const at = Date.parse(h.ledger.latestSupervisionEvent(plain)!.ts);
    expect(providerResumeOf(h.ledger, 'rv-plain', { recoveryOn: true, now: at, sensorLookedAt: null })).toMatchObject({ state: 'deciding' });
    expect(providerResumeOf(h.ledger, 'rv-plain', { recoveryOn: true, now: at + PROVIDER_DECIDE_GRACE_MS, sensorLookedAt: null })).toBeNull();
    expect(providerResumeOf(h.ledger, 'rv-plain', { recoveryOn: false, now: at, sensorLookedAt: null })).toBeNull();
    quotaStop(h, plain, 'authentication_wall');
    expect(providerResumeOf(h.ledger, 'rv-plain', { recoveryOn: true, now: at, sensorLookedAt: null })).toBeNull();
    // A person's hold is final whatever stopped the reviewer, and so is a
    // block that is not its reviewer's own failing turn, even with a provider wait.
    quotaStop(h, plain);
    h.ledger.setJobStatus('rv-plain', 'parked');
    expect(providerResumeOf(h.ledger, 'rv-plain', { recoveryOn: true, now: at, sensorLookedAt: null })).toBeNull();
    h.ledger.setJobStatus('rv-plain', 'blocked');
    expect(providerResumeOf(h.ledger, 'rv-plain', { recoveryOn: true, now: at, sensorLookedAt: null })).toBeNull();
    providerWait(h, 'rv-plain', plain);
    expect(providerResumeOf(h.ledger, 'rv-plain', { recoveryOn: true, now: at, sensorLookedAt: null })).toBeNull();
  });

  it('waits for a re-run on the same head when told which result it already has', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    branchState(h, HEAD, { sha: HEAD, status: 'failed', signature: 'x', checks: ['test'], failures: [{ name: 'test', conclusion: 'failure', url: null }] });
    const old = h.ledger.latestJobEvent('parent', 'github.branch-state')!;

    const atOnce = await startWait(h, token, { ci_sha: HEAD, wait_s: 60 });
    expect(atOnce.json).toMatchObject({ outcome: 'ci_failed', ci: { state: 'failed', observed_seq: old.seq, observed_at: old.ts, after_seq: null } });

    const rerun = startWait(h, token, { ci_sha: HEAD, ci_after_seq: old.seq, wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    branchState(h, HEAD, { sha: HEAD, status: 'pending', signature: '', checks: [], failures: [] });
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    branchState(h, HEAD, { sha: HEAD, status: 'green', signature: '', checks: ['test'], failures: [] });
    const answer = (await rerun).json;
    expect(answer).toMatchObject({ outcome: 'settled', ci: { state: 'green', after_seq: old.seq } });
    expect(Number((answer['ci'] as Record<string, unknown>)['observed_seq'])).toBeGreaterThan(old.seq);

    // Nothing newer than the green: the answer says the result is the same,
    // and what to do once a full wait still says so.
    const green = h.ledger.latestJobEvent('parent', 'github.branch-state')!.seq;
    const stale = await startWait(h, token, { ci_sha: HEAD, ci_after_seq: green, wait_s: 1 });
    expect(stale.json).toMatchObject({ outcome: 'limit', ci: { state: 'not-observed', observed_sha: HEAD, unseen: 'no-newer-result' } });
    expect(String(stale.json['detail'])).toBe(
      `Nothing you named settled within 1 s (GC has seen no new CI result on ${HEAD.slice(0, 12)} since event ${String(green)}: ` +
      'what it has is the same result with the same runs, and it has seen no run going since): call the wait again with the same body. ' +
      'If a full 540 s wait still says so, read the run on the host yourself and act on what it says.');
    // What the watch recorded since the failure: its result, and the head it saw a run going on.
    expect(ciProgressSince(h.ledger, 'parent', old.seq)).toEqual({ baseline: expect.objectContaining({ seq: old.seq, state: 'failed' }), pendingShas: new Set([HEAD]) });
    // An event that is not this lane's CI is refused by name: another kind, or another lane's CI.
    await dispatchLane(h, 'other');
    h.ledger.appendCustomEvent({
      kind: 'github.branch-state', jobId: 'other',
      payload: { sha: HEAD, pr_number: 9, ci: { sha: HEAD, status: 'green', signature: '', checks: ['test'], failures: [] } },
    });
    for (const seq of [h.ledger.latestJobEvent('parent', 'job.delivered')!.seq, h.ledger.latestJobEvent('other', 'github.branch-state')!.seq]) {
      const foreign = await startWait(h, token, { ci_sha: HEAD, ci_after_seq: seq, wait_s: 1 });
      expect(foreign).toMatchObject({ status: 400, json: { error: 'invalid_request' } });
      expect(String(foreign.json['detail'])).toBe(`"ci_after_seq" ${String(seq)} is not a CI result GC recorded for this lane: pass the "observed_seq" of an earlier answer`);
    }
    expect(h.waits.openCount).toBe(0);
  });

  it('a newer failed read of the merge request withholds the green it read before', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    const mr = { host: 'gitlab.example.invalid', project: 'g/r', mr_iid: 7 };
    h.ledger.appendCustomEvent({
      kind: 'gitlab.mr-observed', jobId: 'parent',
      payload: { ...mr, state: 'opened', head_sha: HEAD, head_pipeline: { id: 31, sha: HEAD, status: 'success', web_url: null } },
    });
    h.ledger.appendCustomEvent({ kind: 'gitlab.mr-read-failed', jobId: 'parent', payload: { ...mr, error: 'the read timed out' } });

    const waiting = startWait(h, token, { ci_sha: HEAD, wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    expect(latestCiObservation(h.ledger, 'parent')).toMatchObject({ sha: null, state: null, readFailed: true });
    // At the limit the answer says why it shows no CI, and the way out once
    // a full wait still says so: GC cannot read the merge request.
    const limited = await startWait(h, token, { ci_sha: HEAD, wait_s: 1 });
    expect(limited.json).toMatchObject({ outcome: 'limit', ci: { state: 'not-observed', observed_sha: null, unseen: 'read-failed' } });
    expect(String(limited.json['detail'])).toBe(
      'Nothing you named settled within 1 s (GC\'s last read of the merge request failed, so it shows no CI until a read succeeds): ' +
      'call the wait again with the same body. If a full 540 s wait still says so, run the full checks yourself and say why in your hand-off.');
    h.ledger.appendCustomEvent({
      kind: 'gitlab.mr-observed', jobId: 'parent',
      payload: { ...mr, state: 'opened', head_sha: HEAD, head_pipeline: { id: 31, sha: HEAD, status: 'success', web_url: null } },
    });
    expect((await waiting).json).toMatchObject({ outcome: 'settled', ci: { state: 'green' } });
  });

  it('a record the wait cannot read answers the lane by name at once, at its first read or later, and leaves nothing waiting', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    await commission(h, token, 'rv-broken');
    h.brokenReads.add('rv-broken');
    const first = await startWait(h, token, { reviews: ['rv-broken'], wait_s: 60 });
    expect(first).toMatchObject({ status: 500, json: { error: 'review_wait_failed', job_id: 'parent', retry_authorized: false } });
    expect(String(first.json['detail'])).toContain('review job "rv-broken" has a spawn receipt without an agent id');
    expect(h.waits.openCount).toBe(0);
    expect(h.logged).toContainEqual({
      level: 'error', msg: 'review wait failed', fields: { job: 'parent', error: 'review job "rv-broken" has a spawn receipt without an agent id' },
    });

    h.brokenReads.delete('rv-broken');
    const later = startWait(h, token, { reviews: ['rv-broken'], wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    h.brokenReads.add('rv-broken');
    h.ledger.noteJob('rv-broken', 'the reviewer wrote a note');
    expect(await later).toMatchObject({ status: 500, json: { error: 'review_wait_failed', job_id: 'parent' } });
    expect(h.waits.openCount).toBe(0);
  });

  it('a service that does not host waits says so by name', async () => {
    const h = await boot({ hosted: false });
    const token = await dispatchLane(h, 'parent');
    expect(await startWait(h, token, { ci_sha: HEAD })).toMatchObject({ status: 503, json: { error: 'review_wait_not_hosted' } });
  });

  it('tells a head with no CI from a run still going and from a lane whose pull request GC has not seen', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    const head = HEAD.slice(0, 12);
    branchState(h, HEAD, null);
    const none = await startWait(h, token, { ci_sha: HEAD, wait_s: 1 });
    expect(none.json).toMatchObject({ outcome: 'limit', ci: { sha: HEAD, state: 'not-observed', observed_sha: HEAD, unseen: null } });
    expect(String(none.json['detail'])).toBe(`Nothing you named settled within 1 s (GC has not seen a CI result on ${head} yet): call the wait again with the same body.`);

    branchState(h, HEAD, { sha: HEAD, status: 'pending', signature: '', checks: [], failures: [] });
    const running = await startWait(h, token, { ci_sha: HEAD, wait_s: 1 });
    expect(running.json).toMatchObject({ outcome: 'limit', ci: { state: 'pending', observed_sha: HEAD } });
    expect(String(running.json['detail'])).toBe(`Nothing you named settled within 1 s (CI on ${head} is still running): call the wait again with the same body.`);

    // The GitHub watch found no pull request for the branch: it reads no CI there.
    branchState(h, null, null, null);
    const unseen = await startWait(h, token, { ci_sha: HEAD, wait_s: 1 });
    expect(unseen.json).toMatchObject({ outcome: 'limit', ci: { state: 'not-observed', observed_sha: null, unseen: 'no-pull-request' } });
    expect(String(unseen.json['detail'])).toBe(
      'Nothing you named settled within 1 s (GC has seen no pull request for this lane\'s branch, and it reads CI only on a pull request): ' +
      'call the wait again with the same body. If a full 540 s wait still says so, publish the head on its pull request; ' +
      'if it is published, run the full checks yourself and say why in your hand-off.');
  });

  it('the service\'s own wiring waits out a provider limit, decides a quota stop on the wall clock, and watches a lane by its origin', async () => {
    const h = await boot({ wiring: 'service' });
    const token = await dispatchLane(h, 'parent');
    // A provider wait keeps the wait open.
    providerWait(h, 'rv-wall', await crashReview(h, token, 'rv-wall'));
    expect((await startWait(h, token, { reviews: ['rv-wall'], wait_s: 1 })).json)
      .toMatchObject({ outcome: 'limit', reviews: [{ job_id: 'rv-wall', state: 'stopped', resume: { state: 'waiting', retry_at: NEXT_CHECK } }] });
    // ...until the sensor reports a check 30 minutes after it was due.
    h.sensorLookedAt = new Date(Date.parse(NEXT_CHECK) + PROVIDER_OVERDUE_MS).toISOString();
    expect((await startWait(h, token, { reviews: ['rv-wall'], wait_s: 1 })).json)
      .toMatchObject({ outcome: 'review_stopped', reviews: [{ job_id: 'rv-wall', resume: { overdue: true } }] });
    h.sensorLookedAt = null;
    // A quota stop with no provider wait yet is held while GC decides, with
    // provider recovery on, and only then.
    quotaStop(h, await crashReview(h, token, 'rv-quota'));
    expect((await startWait(h, token, { reviews: ['rv-quota'], wait_s: 1 })).json)
      .toMatchObject({ outcome: 'limit', reviews: [{ job_id: 'rv-quota', resume: { state: 'deciding' } }] });
    h.recoveryOn = false;
    expect((await startWait(h, token, { reviews: ['rv-quota'], wait_s: 1 })).json).toMatchObject({ outcome: 'review_stopped' });
    h.recoveryOn = true;
    // Its time to decide is read on the wall clock: once it has passed, the stop is final.
    vi.useFakeTimers({ toFake: ['Date'], now: Date.now() + PROVIDER_DECIDE_GRACE_MS + 1_000 });
    expect((await startWait(h, token, { reviews: ['rv-quota'], wait_s: 1 })).json).toMatchObject({ outcome: 'review_stopped' });
    vi.useRealTimers();
    // A lane with no pull request link is watched by its GitHub origin.
    expect(h.waits.ciWatch('parent')).toMatchObject({ watched: false });
    h.repo.git(['remote', 'add', 'origin', 'https://github.com/o/r.git']);
    expect(h.waits.ciWatch('parent')).toEqual({ watched: true });
    // Its CI is read from the watch's record, and a re-run waited for from it.
    branchState(h, HEAD, { sha: HEAD, status: 'failed', signature: 'test', checks: ['test'], failures: [{ name: 'test', conclusion: 'failure', url: null }] });
    const failedAt = h.ledger.latestJobEvent('parent', 'github.branch-state')!.seq;
    expect((await startWait(h, token, { ci_sha: HEAD, wait_s: 60 })).json).toMatchObject({ outcome: 'ci_failed', ci: { observed_seq: failedAt } });
    expect((await startWait(h, token, { ci_sha: HEAD, ci_after_seq: failedAt, wait_s: 1 })).json)
      .toMatchObject({ outcome: 'limit', ci: { unseen: 'no-newer-result', after_seq: failedAt } });
    // A delivered review names its report.
    await commission(h, token, 'rv-done');
    h.turnOf('rv-done').open();
    const done = await startWait(h, token, { reviews: ['rv-done'], wait_s: 60 });
    expect(done.json).toMatchObject({ outcome: 'settled', reviews: [{ job_id: 'rv-done', report: { agent_id: expect.any(String) } }] });
  });

  it('reads a provider limit as the sensor records it: the later of its two times, resuming once it lifted, overdue 30 minutes after either', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    const agent = await crashReview(h, token, 'rv-wall');
    const waitId = providerWait(h, 'rv-wall', agent);
    const at = Date.parse(NEXT_CHECK);
    const read = (now: number, looked: number | null = null): ReviewResume | null =>
      providerResumeOf(h.ledger, 'rv-wall', { recoveryOn: true, now, sensorLookedAt: looked === null ? null : new Date(looked).toISOString() });
    expect(read(at)).toEqual({ by: 'provider-limit', state: 'waiting', retry_at: NEXT_CHECK, decide_by: null, overdue: false });
    // A suspension past the next check: GC checks again only then.
    const later = new Date(at + 6 * 3_600_000).toISOString();
    providerRoute(h, { nextCheckAt: NEXT_CHECK, suspendedUntil: later });
    expect(read(at)).toMatchObject({ retry_at: later, overdue: false });
    // One before it does not bring the check forward.
    providerRoute(h, { nextCheckAt: NEXT_CHECK, suspendedUntil: new Date(at - 3_600_000).toISOString() });
    expect(read(at)).toMatchObject({ retry_at: NEXT_CHECK });
    // Overdue only once the sensor itself has checked 30 minutes or more
    // after it was due: the wall clock alone (a sleep, a restart) is not enough.
    expect(read(at + 2 * PROVIDER_OVERDUE_MS)).toMatchObject({ overdue: false });
    expect(read(at + 2 * PROVIDER_OVERDUE_MS, at + PROVIDER_OVERDUE_MS - 1)).toMatchObject({ overdue: false });
    expect(read(at + 2 * PROVIDER_OVERDUE_MS, at + PROVIDER_OVERDUE_MS)).toMatchObject({ overdue: true });
    // Once the limit lifted, GC is resuming it, and that too is overdue once
    // the sensor has checked 30 minutes after.
    h.ledger.setProviderWaitStatus(waitId, 'recovered-pending');
    const lifted = Date.parse(h.ledger.listProviderWaits().find((row) => row.id === waitId)!.updatedAt);
    expect(read(lifted)).toEqual({ by: 'provider-limit', state: 'resuming', retry_at: null, decide_by: null, overdue: false });
    expect(read(lifted + 2 * PROVIDER_OVERDUE_MS, lifted + PROVIDER_OVERDUE_MS - 1)).toMatchObject({ state: 'resuming', overdue: false });
    expect(read(lifted + 2 * PROVIDER_OVERDUE_MS, lifted + PROVIDER_OVERDUE_MS)).toMatchObject({ state: 'resuming', overdue: true });
    // Only the supervisor's escalation at a quota wall is a stop GC decides about.
    const other = await crashReview(h, token, 'rv-other');
    h.ledger.appendCustomEvent({ kind: 'supervision.breaker', agentId: other, payload: { class: 'quota_wall', restarts: 0, slot: null } });
    expect(providerResumeOf(h.ledger, 'rv-other', { recoveryOn: true, now: Date.now(), sensorLookedAt: null })).toBeNull();
    quotaStop(h, other);
    expect(providerResumeOf(h.ledger, 'rv-other', { recoveryOn: true, now: Date.now(), sensorLookedAt: null })).toMatchObject({ state: 'deciding' });
  });

  it('a provider-limit stop ends the wait as stopped only once the sensor has checked it 30 minutes after it was due and not resumed it', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    providerWait(h, 'rv-late', await crashReview(h, token, 'rv-late'));
    // The check was due 31 minutes ago (a sleep, a long downtime), and the
    // sensor has not looked since the service started: the wait goes on.
    const due = new Date(Date.now() - PROVIDER_OVERDUE_MS - 60_000).toISOString();
    providerRoute(h, { nextCheckAt: due, suspendedUntil: null });
    expect((await startWait(h, token, { reviews: ['rv-late'], wait_s: 1 })).json)
      .toMatchObject({ outcome: 'limit', reviews: [{ job_id: 'rv-late', resume: { state: 'waiting', retry_at: due, overdue: false } }] });
    // One check moves the limit's next check on, and the wait goes on.
    const next = new Date(Date.now() + 300_000).toISOString();
    providerRoute(h, { nextCheckAt: next, suspendedUntil: null });
    h.sensorLookedAt = new Date().toISOString();
    expect((await startWait(h, token, { reviews: ['rv-late'], wait_s: 1 })).json)
      .toMatchObject({ outcome: 'limit', reviews: [{ resume: { retry_at: next, overdue: false } }] });
    // A sensor that has checked late enough and still leaves it waiting: stopped.
    providerRoute(h, { nextCheckAt: due, suspendedUntil: null });
    const answer = await startWait(h, token, { reviews: ['rv-late'], wait_s: 60 });
    expect(answer.json).toMatchObject({
      outcome: 'review_stopped', reviews: [{ job_id: 'rv-late', state: 'stopped', resume: { state: 'waiting', retry_at: due, overdue: true } }],
    });
    expect(String(answer.json['detail'])).toBe(
      'Review "rv-late" is stopped by its provider\'s usage limit, and GC checked it 30 minutes or more after it was due and has not resumed it, ' +
      'so its part is not covered, and you may not replace it. Report it, naming its request id and state, and end your turn: ' +
      'operations resumes or bins it. Do not name it in another wait: the wait answers at once.');
    expect(providerStopOverdue(due, null)).toBe(false);
  });

  it('a caller that leaves ends its wait', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    await commission(h, token, 'rv-left');
    const left = new AbortController();
    const waiting = startWait(h, token, { reviews: ['rv-left'], wait_s: 60 }, 'parent', left.signal).catch((error: unknown) => error);
    await waitFor(() => h.waits.openCount === 1);
    left.abort();
    expect(await waiting).toBeInstanceOf(Error);
    await waitFor(() => h.waits.openCount === 0);
  });
});

const GL_HOST = 'gitlab.example.test';
const GL_MR = `https://${GL_HOST}/g/r/-/merge_requests/7`;

/** The GitHub API as the real poll reads it: the lane's pull request on
 * `head` and the check runs on it. */
function githubApi(state: { head: string; runs: GhCheckRun[]; mergeable?: string; mergeCommit?: string | null }): GhApiPort {
  const pull = (): GhPull => ({
    number: 704, headRef: 'gru/parent', headSha: state.head, state: 'open', merged: false, mergeableState: state.mergeable ?? 'clean',
    mergeCommitSha: state.mergeCommit ?? null, url: 'https://github.com/o/r/pull/704',
  });
  const unused = async (): Promise<never> => { throw new Error('not read by the poll'); };
  return {
    listPulls: async () => [pull()], listPullsForHead: async () => [pull()], getPull: async () => pull(), listCheckRuns: async () => state.runs,
    commentOnPull: unused, listIssueComments: unused,
  };
}

/** The real GitLab poll over a fetch double answering the merge request. */
function gitlabPoll(h: Harness, body: () => Record<string, unknown>): GitLabSignalPoll {
  return new GitLabSignalPoll({
    ledger: h.ledger,
    resolveRemote: () => ({ host: GL_HOST, owner: 'g', repo: 'r' }),
    deps: { fetch: (async () => new Response(JSON.stringify(body()), { status: 200 })) as typeof fetch, env: { GITLAB_TOKEN: 'fixture-token' } },
  });
}

const mergeRequest = (
  sha: string, pipeline: { readonly sha: string; readonly status: string; readonly id?: number } | null, mergeStatus = 'mergeable',
): Record<string, unknown> => ({
  iid: 7, state: 'opened', sha, web_url: GL_MR, merge_commit_sha: null, detailed_merge_status: mergeStatus,
  head_pipeline: pipeline === null ? null : {
    id: pipeline.id ?? 31, sha: pipeline.sha, status: pipeline.status, source: 'merge_request_event',
    web_url: `https://${GL_HOST}/g/r/-/pipelines/${String(pipeline.id ?? 31)}`,
  },
});

describe('the wait settles through the real pull-request watch (#704)', () => {
  it('the GitHub poll\'s check runs on the lane\'s pull request settle it, and a failing run ends it', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    h.ledger.setJobPr('parent', 'https://github.com/o/r/pull/704');
    const gh = { head: HEAD, runs: [{ name: 'test', status: 'in_progress', conclusion: null, url: null }] as GhCheckRun[] };
    const poll = new GitHubSignalPoll({
      ledger: h.ledger, notifications: { postIncident: () => ({}) }, api: githubApi(gh), resolveRemote: () => ({ host: 'github.com', owner: 'o', repo: 'r' }),
    });

    const waiting = startWait(h, token, { ci_sha: HEAD, wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    await poll.pollOnce();
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    gh.runs = [{ name: 'test', status: 'completed', conclusion: 'success', url: 'https://ci.example.invalid/1' }];
    await poll.pollOnce();
    expect((await waiting).json).toMatchObject({ outcome: 'settled', ci: { sha: HEAD, state: 'green', checks: [{ name: 'test' }] } });

    gh.head = OTHER_HEAD;
    gh.runs = [{ name: 'lint', status: 'completed', conclusion: 'failure', url: 'https://ci.example.invalid/2' }];
    const red = startWait(h, token, { ci_sha: OTHER_HEAD, wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    await poll.pollOnce();
    expect((await red).json).toMatchObject({ outcome: 'ci_failed', ci: { sha: OTHER_HEAD, state: 'failed', failures: [{ name: 'lint', conclusion: 'failure' }] } });
  });

  it('the GitLab poll\'s head pipeline settles it, at once when it finished before the call, and the newest observation decides', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    h.ledger.setJobPr('parent', GL_MR);
    let body = mergeRequest(HEAD, { sha: HEAD, status: 'running' });
    const poll = gitlabPoll(h, () => body);

    const waiting = startWait(h, token, { ci_sha: HEAD, wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    await poll.pollOnce();
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    body = mergeRequest(HEAD, { sha: HEAD, status: 'success' });
    await poll.pollOnce();
    expect((await waiting).json).toMatchObject({ outcome: 'settled', ci: { state: 'green', checks: [{ name: 'pipeline 31' }] } });

    // The poll records on change only: a pipeline that finished before the
    // call is read from the record, and answers at once.
    await poll.pollOnce();
    const before = await startWait(h, token, { ci_sha: HEAD, wait_s: 60 });
    expect(before.json).toMatchObject({ outcome: 'settled', ci: { state: 'green' } });
    expect(Number(before.json['waited_ms'])).toBeLessThan(5_000);

    // Whichever host recorded last decides.
    branchState(h, HEAD, { sha: HEAD, status: 'failed', signature: 'x', checks: ['a'], failures: [{ name: 'a', conclusion: 'failure', url: null }] });
    expect(latestCiObservation(h.ledger, 'parent')).toMatchObject({ sha: HEAD, state: 'failed' });
    body = mergeRequest(HEAD, { sha: HEAD, status: 'failed' });
    await poll.pollOnce();
    body = mergeRequest(HEAD, { sha: HEAD, status: 'success' });
    await poll.pollOnce();
    expect(latestCiObservation(h.ledger, 'parent')).toMatchObject({ sha: HEAD, state: 'green', checks: [{ name: 'pipeline 31' }] });
  });

  it('a newer branch state carrying the old failure is not the re-run\'s, and a re-run that fails the same way between two polls is seen by its new links', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    h.ledger.setJobPr('parent', 'https://github.com/o/r/pull/704');
    const failing = (run: number): GhCheckRun[] => [{ name: 'test', status: 'completed', conclusion: 'failure', url: `https://ci.example.invalid/run/${String(run)}` }];
    const gh: { head: string; runs: GhCheckRun[]; mergeable?: string; mergeCommit?: string | null } = { head: HEAD, runs: failing(1) };
    const incidents: string[] = [];
    const poll = new GitHubSignalPoll({
      ledger: h.ledger, notifications: { postIncident: (input) => { incidents.push(input.kind); return {}; } }, api: githubApi(gh),
      resolveRemote: () => ({ host: 'github.com', owner: 'o', repo: 'r' }),
    });
    await poll.pollOnce();
    const first = await startWait(h, token, { ci_sha: HEAD, wait_s: 60 });
    expect(first.json).toMatchObject({ outcome: 'ci_failed', ci: { failures: [{ name: 'test', url: 'https://ci.example.invalid/run/1' }] } });
    const failedAt = Number((first.json['ci'] as Record<string, unknown>)['observed_seq']);
    const raised = incidents.length;

    const rerun = startWait(h, token, { ci_sha: HEAD, ci_after_seq: failedAt, wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    // Only the mergeability changes, then only the merge commit: each is
    // recorded, with the old failure.
    gh.mergeable = 'unstable';
    await poll.pollOnce();
    gh.mergeCommit = 'e'.repeat(40);
    await poll.pollOnce();
    expect(h.ledger.listJobEventsByKinds('parent', ['github.branch-state']).filter((event) => event.seq > failedAt)).toHaveLength(2);
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    // The re-run fails the same way between two polls: only its link is new.
    gh.runs = failing(2);
    await poll.pollOnce();
    expect((await rerun).json).toMatchObject({ outcome: 'ci_failed', ci: { failures: [{ name: 'test', url: 'https://ci.example.invalid/run/2' }] } });
    // The same failing set raises nothing new.
    expect(incidents).toHaveLength(raised);
  });

  it('a check that finishes after an early failure does not make the failure new, and a re-run of the failing check does', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    h.ledger.setJobPr('parent', 'https://github.com/o/r/pull/704');
    const lint = (run: number): GhCheckRun => ({ name: 'lint', status: 'completed', conclusion: 'failure', url: `https://ci.example.invalid/job/lint-${String(run)}` });
    const gh: { head: string; runs: GhCheckRun[] } = { head: HEAD, runs: [lint(1), { name: 'test', status: 'in_progress', conclusion: null, url: null }] };
    const poll = new GitHubSignalPoll({
      ledger: h.ledger, notifications: { postIncident: () => ({}) }, api: githubApi(gh), resolveRemote: () => ({ host: 'github.com', owner: 'o', repo: 'r' }),
    });
    // lint fails while test still runs.
    await poll.pollOnce();
    const first = await startWait(h, token, { ci_sha: HEAD, wait_s: 60 });
    expect(first.json).toMatchObject({ outcome: 'ci_failed', ci: { failures: [{ name: 'lint', url: 'https://ci.example.invalid/job/lint-1' }] } });
    const failedAt = Number((first.json['ci'] as Record<string, unknown>)['observed_seq']);
    // test finishes while the lane reads the failure: the failure is the
    // same, and the watch records nothing for it.
    gh.runs = [lint(1), { name: 'test', status: 'completed', conclusion: 'success', url: 'https://ci.example.invalid/job/test-1' }];
    await poll.pollOnce();
    expect(h.ledger.listJobEventsByKinds('parent', ['github.branch-state']).filter((event) => event.seq > failedAt)).toHaveLength(0);
    // The same answer from a record that does carry test's finish (another
    // change recorded with it) is not the re-run's either.
    h.ledger.appendCustomEvent({
      kind: 'github.branch-state', jobId: 'parent',
      payload: {
        sha: HEAD, pr_number: 704, pr_url: 'https://github.com/o/r/pull/704', mergeable_state: 'unstable',
        ci: { sha: HEAD, status: 'failed', signature: 'lint', failures: [{ name: 'lint', conclusion: 'failure', url: 'https://ci.example.invalid/job/lint-1' }],
          checks: ['lint', 'test'], runs: [{ name: 'lint', url: 'https://ci.example.invalid/job/lint-1' }, { name: 'test', url: 'https://ci.example.invalid/job/test-1' }] },
      },
    });
    const rerun = startWait(h, token, { ci_sha: HEAD, ci_after_seq: failedAt, wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    // The lane re-runs lint, and it fails again: its own link is new.
    gh.runs = [lint(2), { name: 'test', status: 'completed', conclusion: 'success', url: 'https://ci.example.invalid/job/test-1' }];
    await poll.pollOnce();
    expect((await rerun).json).toMatchObject({ outcome: 'ci_failed', ci: { failures: [{ name: 'lint', url: 'https://ci.example.invalid/job/lint-2' }] } });
  });

  it('a GitLab read with the same pipeline is not the re-run\'s; a new pipeline that fails the same way is, and so is a retry seen running', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    h.ledger.setJobPr('parent', GL_MR);
    let body = mergeRequest(HEAD, { sha: HEAD, status: 'failed' });
    const poll = gitlabPoll(h, () => body);
    await poll.pollOnce();
    const first = await startWait(h, token, { ci_sha: HEAD, wait_s: 60 });
    expect(first.json).toMatchObject({ outcome: 'ci_failed', ci: { failures: [{ name: 'pipeline 31' }] } });
    const failedAt = Number((first.json['ci'] as Record<string, unknown>)['observed_seq']);

    const rerun = startWait(h, token, { ci_sha: HEAD, ci_after_seq: failedAt, wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    // The merge request's mergeability changes: recorded, with the same pipeline.
    body = mergeRequest(HEAD, { sha: HEAD, status: 'failed' }, 'not_approved');
    await poll.pollOnce();
    expect(h.ledger.latestJobEvent('parent', 'gitlab.mr-observed')!.seq).toBeGreaterThan(failedAt);
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    // A new pipeline that fails the same way.
    body = mergeRequest(HEAD, { sha: HEAD, status: 'failed', id: 32 });
    await poll.pollOnce();
    const second = (await rerun).json;
    expect(second).toMatchObject({ outcome: 'ci_failed', ci: { failures: [{ name: 'pipeline 32' }] } });

    // The same pipeline retried: seen running, then failed the same way.
    const retry = startWait(h, token, { ci_sha: HEAD, ci_after_seq: Number((second['ci'] as Record<string, unknown>)['observed_seq']), wait_s: 60 });
    await waitFor(() => h.waits.openCount === 1);
    body = mergeRequest(HEAD, { sha: HEAD, status: 'running', id: 32 });
    await poll.pollOnce();
    await settleTicks();
    expect(h.waits.openCount).toBe(1);
    body = mergeRequest(HEAD, { sha: HEAD, status: 'failed', id: 32 });
    await poll.pollOnce();
    expect((await retry).json).toMatchObject({ outcome: 'ci_failed', ci: { failures: [{ name: 'pipeline 32' }] } });
  });

  it('a retry seen running before the call counts once it ends, even the same way', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    h.ledger.setJobPr('parent', GL_MR);
    let body = mergeRequest(HEAD, { sha: HEAD, status: 'failed' });
    const poll = gitlabPoll(h, () => body);
    await poll.pollOnce();
    const failedAt = h.ledger.latestJobEvent('parent', 'gitlab.mr-observed')!.seq;
    body = mergeRequest(HEAD, { sha: HEAD, status: 'running' });
    await poll.pollOnce();
    body = mergeRequest(HEAD, { sha: HEAD, status: 'failed' });
    await poll.pollOnce();
    expect((await startWait(h, token, { ci_sha: HEAD, ci_after_seq: failedAt, wait_s: 60 })).json)
      .toMatchObject({ outcome: 'ci_failed', ci: { failures: [{ name: 'pipeline 31' }] } });
  });

  it('a GitLab pipeline for an older head never settles the new one', async () => {
    const h = await boot();
    const token = await dispatchLane(h, 'parent');
    h.ledger.setJobPr('parent', GL_MR);
    await gitlabPoll(h, () => mergeRequest(OTHER_HEAD, { sha: HEAD, status: 'success' })).pollOnce();
    const answer = await startWait(h, token, { ci_sha: OTHER_HEAD, wait_s: 1 });
    expect(answer.json).toMatchObject({ outcome: 'limit', ci: { sha: OTHER_HEAD, state: 'not-observed', observed_sha: HEAD } });
  });
});

describe('the wait is settled by events (#704)', () => {
  const readback = (jobId: string, state: ReviewRequestReadback['state']): ReviewRequestReadback => ({
    job_id: jobId, request_id: `${jobId}-request`, state, job_status: state === 'delivered' ? 'delivered' : 'working', stage: null,
    queue: null, admission: null, delivery: null, reason: null, counts_as_coverage: state === 'delivered', coverage_reason: 'test',
    coverage_kind: 'round', outside_reviewed: [], replaced_by: null,
  });
  const event = (seq: number, jobId: string | null, kind = 'job.status', payload: unknown = {}): BusEvent => ({
    seq, ts: new Date(0).toISOString(), kind, agentId: null, jobId, roundId: null, lens: null, payload,
  });

  it('reads the record once when it starts, then only the review an event names, and never on a timer', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'] });
    const bus = new EventBus({});
    const states = new Map<string, ReviewRequestReadback['state']>([['rv-1', 'admitted'], ['rv-2', 'admitted']]);
    const reads: string[] = [];
    let ciReads = 0;
    const waits = new ReviewWaits({
      bus,
      readReview: (jobId) => { reads.push(jobId); return readback(jobId, states.get(jobId)!); },
      reportOf: (jobId) => ({ agent_id: `agent-of-${jobId}`, session_file: null }),
      resumeOf: () => null,
      latestCi: () => { ciReads += 1; return null; },
      ciSince: () => null,
      ciWatch: () => ({ watched: true }),
    });
    let answer: ReviewWaitAnswer | null = null;
    void waits.wait('lane', { reviews: ['rv-1', 'rv-2'], ciSha: HEAD, ciAfterSeq: null, limitMs: 60_000 }).then((value) => { answer = value; });
    expect(reads).toEqual(['rv-1', 'rv-2']);
    expect(ciReads).toBe(1);

    // Time passes and other jobs change: nothing is read.
    await vi.advanceTimersByTimeAsync(30_000);
    bus.publish(event(1, 'another-job'));
    bus.publish(event(2, null));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual(['rv-1', 'rv-2']);

    // A burst of events on one review: read once, after the burst.
    states.set('rv-1', 'delivered');
    bus.publish(event(3, 'rv-1'));
    bus.publish(event(4, 'rv-1', 'job.delivered'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual(['rv-1', 'rv-2', 'rv-1']);

    // CI comes from the lane's own observation event, never a read.
    states.set('rv-2', 'delivered');
    bus.publish(event(5, 'lane', 'github.branch-state', { sha: HEAD, ci: { sha: HEAD, status: 'green', failures: [], checks: ['t'] } }));
    bus.publish(event(6, 'rv-2'));
    await vi.advanceTimersByTimeAsync(0);
    expect(ciReads).toBe(1);
    expect(answer).toMatchObject({ outcome: 'settled', waited_ms: 30_000, ci: { state: 'green' } });
    expect(answer!.reviews.map((row) => row.report)).toEqual([
      { agent_id: 'agent-of-rv-1', session_file: null }, { agent_id: 'agent-of-rv-2', session_file: null },
    ]);
    expect(waits.openCount).toBe(0);
    // Once answered it listens to nothing more.
    bus.publish(event(7, 'rv-1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toHaveLength(4);
  });

  it('reads CI as the watch recorded it, from either host, with the event that recorded it', () => {
    const at = { seq: 9, ts: '2026-12-16T10:00:00.000Z' };
    const recorded = { seq: 9, at: at.ts, readFailed: false, noPullRequest: false };
    expect(ciObservationOf({ kind: 'github.branch-state', payload: { sha: HEAD, pr_number: 4, ci: null }, ...at })).toEqual({ sha: HEAD, state: null, checks: [], failures: [], ...recorded });
    expect(ciObservationOf({ kind: 'github.branch-state', payload: { sha: null, pr_number: null, ci: null }, ...at }))
      .toEqual({ sha: null, state: null, checks: [], failures: [], ...recorded, noPullRequest: true });
    expect(ciObservationOf({ kind: 'github.branch-state', payload: { sha: HEAD, ci: { sha: HEAD, status: 'unknown' } }, ...at })).toBeNull();
    expect(ciObservationOf({ kind: 'github.branch-state', payload: { sha: HEAD, ci: { sha: HEAD, status: 'failed', checks: ['a'], failures: [{ name: 'a' }] } }, ...at }))
      .toEqual({ sha: HEAD, state: 'failed', checks: [{ name: 'a', url: null }], failures: [{ name: 'a', conclusion: 'failure', url: null }], ...recorded });
    const gitlab = (status: string | null) => ({
      kind: 'gitlab.mr-observed',
      payload: { host: 'gitlab.example.invalid', project: 'g/r', mr_iid: 1, state: 'opened', head_sha: HEAD,
        head_pipeline: status === null ? null : { id: 2, sha: HEAD, status, web_url: null } },
      ...at,
    });
    expect(ciObservationOf(gitlab(null))).toEqual({ sha: HEAD, state: null, checks: [], failures: [], ...recorded });
    expect(ciObservationOf(gitlab('canceled'))).toMatchObject({ state: 'failed', failures: [{ name: 'pipeline 2', conclusion: 'canceled' }] });
    expect(ciObservationOf(gitlab('manual'))).toMatchObject({ state: 'pending', failures: [] });
    expect(ciObservationOf({ kind: 'gitlab.mr-read-failed', payload: { error: 'timed out' }, ...at }))
      .toEqual({ sha: null, state: null, checks: [], failures: [], seq: 9, at: at.ts, readFailed: true, noPullRequest: false });
    expect(ciObservationOf({ kind: 'github.ci-green', payload: { sha: HEAD }, ...at })).toBeNull();
  });

  /** A bus that counts who listens. */
  const countingBus = (): { readonly bus: EventBus; readonly listeners: () => number } => {
    const bus = new EventBus({});
    let listeners = 0;
    const subscribe = bus.subscribe.bind(bus);
    bus.subscribe = (listener) => {
      listeners += 1;
      const off = subscribe(listener);
      return () => { listeners -= 1; off(); };
    };
    return { bus, listeners: () => listeners };
  };

  it('listens only while it waits: every way a wait ends lets go of the bus', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'] });
    const { bus, listeners } = countingBus();
    const states = new Map<string, ReviewRequestReadback['state']>();
    const broken = new Set<string>();
    const waits = new ReviewWaits({
      bus,
      readReview: (jobId) => {
        if (broken.has(jobId)) throw new Error(`review "${jobId}" is malformed on the record`);
        return readback(jobId, states.get(jobId) ?? 'admitted');
      },
      reportOf: () => null, resumeOf: () => null, latestCi: () => null, ciSince: () => null, ciWatch: () => ({ watched: true }),
    });
    const request = (id: string, limitMs = 60_000) => ({ reviews: [id], ciSha: null, ciAfterSeq: null, limitMs });

    // Settled.
    const settled = waits.wait('lane', request('rv-1'));
    expect(listeners()).toBe(1);
    states.set('rv-1', 'delivered');
    bus.publish(event(1, 'rv-1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await settled).toMatchObject({ outcome: 'settled' });
    expect(listeners()).toBe(0);
    // The limit.
    const limited = waits.wait('lane', request('rv-2', 1_000));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await limited).toMatchObject({ outcome: 'limit' });
    expect(listeners()).toBe(0);
    // The caller leaves.
    const left = new AbortController();
    const abandoned = waits.wait('lane', request('rv-3'), left.signal);
    expect(listeners()).toBe(1);
    left.abort();
    expect(await abandoned).toBeNull();
    expect(listeners()).toBe(0);
    // A read fails later, and at the first read.
    const failing = waits.wait('lane', request('rv-4')).then(() => null, (error: unknown) => error);
    broken.add('rv-4');
    bus.publish(event(2, 'rv-4'));
    await vi.advanceTimersByTimeAsync(0);
    expect(await failing).toEqual(new Error('review "rv-4" is malformed on the record'));
    expect(listeners()).toBe(0);
    await expect(waits.wait('lane', request('rv-4'))).rejects.toThrow('malformed');
    expect(listeners()).toBe(0);
    expect(waits.openCount).toBe(0);
    // The service stops.
    const open = waits.wait('lane', request('rv-5'));
    waits.stop();
    expect(await open).toMatchObject({ outcome: 'service_stopping' });
    expect(listeners()).toBe(0);
    expect(await waits.wait('lane', request('rv-5'))).toMatchObject({ outcome: 'service_stopping' });
    expect(listeners()).toBe(0);
  });

  it('hears an event written in the same tick it starts, and only its own lane\'s CI, which other lane events leave alone', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'] });
    const bus = new EventBus({});
    const states = new Map<string, ReviewRequestReadback['state']>([['rv-1', 'admitted']]);
    const waits = new ReviewWaits({
      bus, readReview: (jobId) => readback(jobId, states.get(jobId)!), reportOf: () => null, resumeOf: () => null, latestCi: () => null,
      ciSince: () => null, ciWatch: () => ({ watched: true }),
    });
    let answer: ReviewWaitAnswer | null = null;
    void waits.wait('lane', { reviews: ['rv-1'], ciSha: HEAD, ciAfterSeq: null, limitMs: 60_000 }).then((value) => { answer = value; });
    // Another lane's green CI on the same head is not this lane's.
    bus.publish(event(1, 'other-lane', 'github.branch-state', { sha: HEAD, pr_number: 1, ci: { sha: HEAD, status: 'green', failures: [], checks: ['t'] } }));
    // This lane's green CI, then a lane event that is not CI.
    bus.publish(event(2, 'lane', 'github.branch-state', { sha: HEAD, pr_number: 1, ci: { sha: HEAD, status: 'green', failures: [], checks: ['t'] } }));
    bus.publish(event(3, 'lane', 'job.note'));
    // The review delivers in the same tick the wait started.
    states.set('rv-1', 'delivered');
    bus.publish(event(4, 'rv-1'));
    await vi.advanceTimersByTimeAsync(0);
    expect(answer).toMatchObject({ outcome: 'settled', ci: { state: 'green', observed_seq: 2 } });

    // Another lane's CI alone settles nothing.
    let other: ReviewWaitAnswer | null = null;
    void waits.wait('lane', { reviews: [], ciSha: OTHER_HEAD, ciAfterSeq: null, limitMs: 60_000 }).then((value) => { other = value; });
    bus.publish(event(5, 'other-lane', 'github.branch-state', { sha: OTHER_HEAD, pr_number: 1, ci: { sha: OTHER_HEAD, status: 'green', failures: [], checks: ['t'] } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(other).toBeNull();
    expect(waits.openCount).toBe(1);
    waits.stop();
  });

  it('takes a limit from 1 to 540 s, 100 s when none is named, and at most 16 reviews', () => {
    expect(parseReviewWaitRequest({ ci_sha: HEAD })).toEqual({ reviews: [], ciSha: HEAD, ciAfterSeq: null, limitMs: 100_000 });
    expect(parseReviewWaitRequest({ ci_sha: HEAD, wait_s: 1 }).limitMs).toBe(1_000);
    expect(parseReviewWaitRequest({ ci_sha: HEAD, wait_s: 540 }).limitMs).toBe(540_000);
    expect(() => parseReviewWaitRequest({ ci_sha: HEAD, wait_s: 0 })).toThrow('"wait_s" must be a whole number of seconds from 1 to 540');
    expect(() => parseReviewWaitRequest({ ci_sha: HEAD, wait_s: 541 })).toThrow('"wait_s" must be a whole number of seconds from 1 to 540');
    const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `rv-${String(i)}`);
    expect(parseReviewWaitRequest({ reviews: ids(16) }).reviews).toHaveLength(16);
    expect(() => parseReviewWaitRequest({ reviews: ids(17) })).toThrow('"reviews" names 17 reviews; one wait takes at most 16');
    expect(() => parseReviewWaitRequest({ reviews: ['../escape'] })).toThrow('"reviews"[0] must be a safe');
    expect(parseReviewWaitRequest({ ci_sha: HEAD, ci_after_seq: 3 }).ciAfterSeq).toBe(3);
    expect(() => parseReviewWaitRequest({ ci_sha: HEAD, ci_after_seq: 1.5 })).toThrow('"ci_after_seq" must be the positive whole number');
  });

  it('takes a re-run as another result by its state, its failing set or its run links, and the same result as none', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'] });
    const seen = (seq: number, state: 'green' | 'failed', links: readonly string[], failing: readonly string[] = []) => ({
      sha: HEAD, state, seq, at: '2026-12-16T10:00:00.000Z', readFailed: false, noPullRequest: false,
      checks: links.map((url) => ({ name: 'test', url })), failures: failing.map((name) => ({ name, conclusion: 'failure', url: null })),
    });
    const baseline = seen(5, 'green', ['https://ci.example.invalid/run/1']);
    let newest = baseline;
    const waits = new ReviewWaits({
      bus: new EventBus({}), readReview: () => null, reportOf: () => null, resumeOf: () => null,
      latestCi: () => newest, ciSince: () => ({ baseline, pendingShas: new Set<string>() }), ciWatch: () => ({ watched: true }),
    });
    const after = async (observation: typeof baseline): Promise<ReviewWaitAnswer | null> => {
      newest = observation;
      const answer = waits.wait('lane', { reviews: [], ciSha: HEAD, ciAfterSeq: 5, limitMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      return answer;
    };
    expect(await after(seen(6, 'green', ['https://ci.example.invalid/run/1']))).toMatchObject({ outcome: 'limit', ci: { unseen: 'no-newer-result' } });
    expect(await after(seen(7, 'green', ['https://ci.example.invalid/run/2']))).toMatchObject({ outcome: 'settled', ci: { state: 'green', observed_seq: 7 } });
    expect(await after(seen(8, 'failed', ['https://ci.example.invalid/run/1'], ['test']))).toMatchObject({ outcome: 'ci_failed' });
  });

  it('takes a failure as new only by its failing set or the failing checks\' own links, never by other checks finishing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'] });
    const failed = (seq: number, checks: readonly { name: string; url: string }[], failing: readonly { name: string; url: string }[]) => ({
      sha: HEAD, state: 'failed' as const, seq, at: '2026-12-16T10:00:00.000Z', readFailed: false, noPullRequest: false,
      checks, failures: failing.map((failure) => ({ ...failure, conclusion: 'failure' })),
    });
    const lint1 = { name: 'lint', url: 'https://ci.example.invalid/job/lint-1' };
    const baseline = failed(5, [lint1], [lint1]);
    let newest = baseline;
    const waits = new ReviewWaits({
      bus: new EventBus({}), readReview: () => null, reportOf: () => null, resumeOf: () => null,
      latestCi: () => newest, ciSince: () => ({ baseline, pendingShas: new Set<string>() }), ciWatch: () => ({ watched: true }),
    });
    const after = async (observation: typeof baseline): Promise<ReviewWaitAnswer | null> => {
      newest = observation;
      const answer = waits.wait('lane', { reviews: [], ciSha: HEAD, ciAfterSeq: 5, limitMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      return answer;
    };
    const test1 = { name: 'test', url: 'https://ci.example.invalid/job/test-1' };
    expect(await after(failed(6, [lint1, test1], [lint1]))).toMatchObject({ outcome: 'limit', ci: { unseen: 'no-newer-result' } });
    const lint2 = { name: 'lint', url: 'https://ci.example.invalid/job/lint-2' };
    expect(await after(failed(7, [lint2, test1], [lint2]))).toMatchObject({ outcome: 'ci_failed', ci: { observed_seq: 7 } });
    expect(await after(failed(8, [lint1, test1], [lint1, test1]))).toMatchObject({ outcome: 'ci_failed', ci: { observed_seq: 8 } });
  });

  it('reads the earliest decision first, and leaves no timer behind', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'] });
    const start = Date.now();
    const decideAt = new Map([['rv-soon', start + 10_000], ['rv-late', start + 50_000]]);
    const waits = new ReviewWaits({
      bus: new EventBus({}), readReview: (jobId) => readback(jobId, 'stopped'), reportOf: () => null,
      resumeOf: (jobId) => Date.now() < decideAt.get(jobId)!
        ? { by: 'provider-limit', state: 'deciding', retry_at: null, decide_by: new Date(decideAt.get(jobId)!).toISOString(), overdue: false }
        : null,
      latestCi: () => null, ciSince: () => null, ciWatch: () => ({ watched: true }),
    });
    let answer: ReviewWaitAnswer | null = null;
    void waits.wait('lane', { reviews: ['rv-late', 'rv-soon'], ciSha: null, ciAfterSeq: null, limitMs: 540_000 }).then((value) => { answer = value; });
    await vi.advanceTimersByTimeAsync(10_001);
    expect(answer).toMatchObject({ outcome: 'review_stopped', reviews: [{ job_id: 'rv-late', resume: { state: 'deciding' } }, { job_id: 'rv-soon', resume: null }] });
    expect(vi.getTimerCount()).toBe(0);
    // A wait that ends at its limit while GC still decides leaves no timer either.
    const limited = waits.wait('lane', { reviews: ['rv-late'], ciSha: null, ciAfterSeq: null, limitMs: 1_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await limited).toMatchObject({ outcome: 'limit' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('reads a stop GC is still deciding about again once its time to decide has passed, with no event', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'] });
    const bus = new EventBus({});
    let resume: ReviewResume | null = { by: 'provider-limit', state: 'deciding', retry_at: null, decide_by: new Date(Date.now() + 5_000).toISOString(), overdue: false };
    const reads: string[] = [];
    const waits = new ReviewWaits({
      bus,
      readReview: (jobId) => { reads.push(jobId); return readback(jobId, 'stopped'); },
      reportOf: () => null,
      resumeOf: () => resume,
      latestCi: () => null,
      ciSince: () => null,
      ciWatch: () => ({ watched: true }),
    });
    let answer: ReviewWaitAnswer | null = null;
    void waits.wait('lane', { reviews: ['rv-1'], ciSha: null, ciAfterSeq: null, limitMs: 60_000 }).then((value) => { answer = value; });
    await vi.advanceTimersByTimeAsync(4_000);
    expect(answer).toBeNull();
    expect(reads).toEqual(['rv-1']);
    resume = null;
    await vi.advanceTimersByTimeAsync(1_100);
    expect(reads).toEqual(['rv-1', 'rv-1']);
    expect(answer).toMatchObject({ outcome: 'review_stopped', waited_ms: 5_001 });
    expect(waits.openCount).toBe(0);
  });

  it('reads every named review once more at the limit, so the answer is current where no event was written', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setImmediate', 'clearImmediate', 'Date'] });
    const bus = new EventBus({});
    const states = new Map<string, ReviewRequestReadback['state']>([['rv-1', 'accepted'], ['rv-2', 'admitted']]);
    const waits = new ReviewWaits({
      bus,
      readReview: (jobId) => readback(jobId, states.get(jobId)!),
      reportOf: () => null,
      resumeOf: () => null,
      latestCi: () => null,
      ciSince: () => null,
      ciWatch: () => ({ watched: true }),
    });
    let answer: ReviewWaitAnswer | null = null;
    void waits.wait('lane', { reviews: ['rv-1', 'rv-2'], ciSha: null, ciAfterSeq: null, limitMs: 10_000 }).then((value) => { answer = value; });
    // The request reaches the worker-slot queue, which writes no event.
    states.set('rv-1', 'queued');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(answer).toMatchObject({ outcome: 'limit' });
    expect(answer!.reviews.map((row) => row.state)).toEqual(['queued', 'admitted']);
    expect(answer!.detail).toContain('"rv-1" is queued');
  });

  it('knows which lanes the pull-request watch sees', () => {
    const ledger = (prUrl: string | null, repoPath: string | null) => ({
      getJob: () => ({ prUrl }) as ReturnType<LedgerApi['getJob']>,
      listWorktrees: () => (repoPath === null ? [] : [{ kind: 'job', status: 'active', repoPath }]) as unknown as ReturnType<LedgerApi['listWorktrees']>,
    });
    const origins: Record<string, RepoRemote | null> = {
      '/repos/hub': { host: 'github.com', owner: 'o', repo: 'r' },
      '/repos/lab': { host: 'gitlab.example.invalid', owner: 'g', repo: 'r' },
      '/repos/none': null,
    };
    const watch = (prUrl: string | null, repoPath: string | null, pollOn = true): CiWatch =>
      laneCiWatch({ ledger: ledger(prUrl, repoPath), pollOn, originRemote: (path) => origins[path] ?? null }, 'lane');
    expect(watch('https://github.com/o/r/pull/1', null, false)).toMatchObject({ watched: false, reason: expect.stringContaining('Silas is off') });
    expect(watch('https://github.com/o/r/pull/1', null)).toEqual({ watched: true });
    // A GitLab link is read only where it names the lane's origin, as the GitLab poll reads it.
    expect(watch('https://gitlab.example.invalid/g/r/-/merge_requests/4', '/repos/lab')).toEqual({ watched: true });
    expect(watch('https://gitlab.example.invalid/G/R/-/merge_requests/4', '/repos/lab')).toEqual({ watched: true });
    expect(watch('https://gitlab.example.invalid/g/other/-/merge_requests/4', '/repos/lab')).toEqual({
      watched: false,
      reason: 'GC\'s merge request watch does not read this link: the merge request link names gitlab.example.invalid/g/other, ' +
        'which is not this lane\'s origin (gitlab.example.invalid/g/r).',
    });
    expect(watch('https://gitlab.example.invalid/g/r/-/merge_requests/4', null)).toMatchObject({
      watched: false, reason: expect.stringContaining('this lane has no resolvable origin remote to bind it to'),
    });
    expect(watch('https://example.invalid/g/r/-/merge_requests/4', null)).toMatchObject({ watched: false, reason: expect.stringContaining('no token') });
    expect(watch(null, '/repos/hub')).toEqual({ watched: true });
    expect(watch(null, '/repos/lab')).toMatchObject({ watched: false, reason: expect.stringContaining('this lane has neither') });
    expect(watch(null, '/repos/none')).toMatchObject({ watched: false });
    expect(watch(null, null)).toMatchObject({ watched: false });
  });
});
