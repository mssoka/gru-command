import { expect, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { EventBus } from '../../src/events/bus.js';
import { LedgerApi } from '../../src/ledger/api.js';
import { LedgerDb } from '../../src/ledger/db.js';
import type { DispatchCorrection } from '../../src/review-inputs/amendments.js';
import { loadConfig } from '../../src/config.js';
import { DispatchService, type DispatchServiceOptions } from '../../src/dispatch/service.js';
import { createDispatchServer } from '../../src/dispatch/server.js';
import type { BriefingReviewService } from '../../src/briefing-review/service.js';
import type { WaveRunner } from '../../src/dispatch/perkins.js';
import type { AgentHandle, SpawnOptions } from '../../src/runtime/types.js';
import type { LogLevel } from '../../src/logger.js';
import { repositoryGitEnv } from '../../src/dispatch/perkins-review/artifacts.js';
import { WorktreeManager, type WorktreeManagerOptions } from '../../src/worktrees/manager.js';
import { writeCreationIntent } from '../../src/worktrees/creation-intent.js';
import { makeFixtureRepo, type FixtureRepo } from './fixture-repo.js';

/** Shared fixtures for the same-job retained-creation continuation suites:
 * synthetic Git wrappers, retained receipts, and a real HTTP dispatch route. */

export const TOKEN = 'synthetic-continuation-test-token';
const repos: FixtureRepo[] = [];
const dirs: string[] = [];
const dbs: LedgerDb[] = [];
/** The data directory each tracked ledger was opened on, so a restart can reopen the same file. */
const dbDirs = new WeakMap<LedgerDb, string>();
interface RunningServer { readonly server: HttpServer; readonly api: ReturnType<typeof createDispatchServer> }
const servers: RunningServer[] = [];

async function closeServer(current: RunningServer): Promise<void> {
  current.api.dispose();
  await new Promise<void>((resolve, reject) => current.server.close((error) => error ? reject(error) : resolve()));
}

/** Polls a holder makes before it stops waiting for its release. At 50 ms a
 * poll that is at least five minutes, past the 120 s heavy-test timeout. It
 * bounds a holder whose test process was killed, so no afterEach ran (#596). */
const HOLDER_MAX_POLLS = 6_000;
/** How long cleanup waits for a killed holder to be gone before it fails. */
const HOLDER_STOP_MS = 5_000;

const shellQuote = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** A `/bin/sh` loop that waits for `releaseFile`. It also ends when the
 * directory holding that file is gone (cleanup deleted it) or after
 * `maxPolls` polls, so a holder never outlives its test (#596). */
export function holderLoop(releaseFile: string, maxPolls: number = HOLDER_MAX_POLLS): string {
  if (!Number.isInteger(maxPolls) || maxPolls < 1) throw new Error(`holderLoop needs a positive whole number of polls, got ${maxPolls}`);
  return `i=0; while [ ! -e ${shellQuote(releaseFile)} ] && [ -d ${shellQuote(dirname(releaseFile))} ] && [ "$i" -lt ${maxPolls} ]; do sleep 0.05; i=$((i+1)); done`;
}

/** A detached process running {@link holderLoop}: its pid lands in `pidFile`. */
interface Holder { readonly pidFile: string; readonly releaseFile: string }
const holders: Holder[] = [];

/** Register a detached holder so cleanup releases and stops it even when its
 * test failed or timed out before the release (#596). Call it before the
 * holder is spawned. */
export function trackHolder(pidFile: string, releaseFile: string): void {
  holders.push({ pidFile, releaseFile });
}

/** The pid in `pidFile` while that process is still the holder waiting on
 * `releaseFile` (its command line names the file), else null. A pid the
 * system has since given to another process is never signalled. `ps` exits
 * 1 when no such process exists; any other failure throws, since cleanup
 * could not tell whether a holder still runs. */
function liveHolder({ pidFile, releaseFile }: Holder): number | null {
  if (!existsSync(pidFile)) return null; // never spawned: the test failed first
  const text = readFileSync(pidFile, 'utf8').trim();
  const pid = Number(text);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`holder pid file ${pidFile} holds ${JSON.stringify(text)}, not a pid: cannot stop the holder waiting on ${releaseFile}`);
  const listed = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  if (listed.error !== undefined || (listed.status !== 0 && listed.status !== 1)) {
    const reason = listed.error?.message ?? `exit ${listed.status ?? `signal ${listed.signal}`}: ${listed.stderr.trim()}`;
    throw new Error(`cannot tell whether holder ${pid} waiting on ${releaseFile} still runs: ps failed (${reason})`);
  }
  return listed.status === 0 && listed.stdout.includes(releaseFile) ? pid : null;
}

/** Release every tracked holder, kill the process group of any still
 * waiting, and wait until each is gone. Runs while the directories and
 * ledgers are still there, so a holder never polls a deleted directory. */
async function stopHolders(): Promise<void> {
  const tracked = holders.splice(0);
  for (const { releaseFile } of tracked) {
    if (existsSync(dirname(releaseFile))) writeFileSync(releaseFile, '');
  }
  const live = tracked.flatMap((holder) => {
    const pid = liveHolder(holder);
    return pid === null ? [] : [{ ...holder, pid }];
  });
  for (const { pid } of live) {
    // Holders are spawned detached, so each leads its own process group.
    try { process.kill(-pid, 'SIGKILL'); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  const deadline = Date.now() + HOLDER_STOP_MS;
  for (const { pid, releaseFile } of live) {
    while (!processGone(pid)) {
      if (Date.now() > deadline) throw new Error(`holder ${pid} waiting on ${releaseFile} still runs ${HOLDER_STOP_MS} ms after cleanup released it and killed its process group`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
}

/** afterEach: stop holders, then close servers, ledgers, temp directories
 * and fixture repos. */
export async function cleanupContinuationFixtures(): Promise<void> {
  vi.unstubAllEnvs();
  try {
    await stopHolders();
  } finally {
    while (servers.length > 0) await closeServer(servers.pop()!);
    while (dbs.length > 0) dbs.pop()!.close();
    while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
    while (repos.length > 0) repos.pop()!.cleanup();
  }
}

export function directory(): string {
  const path = mkdtempSync(join(tmpdir(), 'gru-creation-continuation-'));
  dirs.push(path);
  return path;
}

export function trackedDb(dataDir: string = directory()): LedgerDb {
  const db = new LedgerDb(dataDir);
  dbDirs.set(db, dataDir);
  dbs.push(db);
  return db;
}

export function git(repo: FixtureRepo, args: readonly string[]): string {
  return execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-C', repo.path, ...args], {
    encoding: 'utf8', env: { ...repositoryGitEnv(false), GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid' },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function fixtureManager(ledger: LedgerApi, root: string, preserveRoot: string, options: Partial<WorktreeManagerOptions>): WorktreeManager {
  return new WorktreeManager({ ledger, root, preserveRoot, setupTimeoutMs: 30_000, enumerateProcesses: () => [], ...options });
}

export function managerFixture(name: string, options: Partial<WorktreeManagerOptions> = {}) {
  const repo = makeFixtureRepo(name);
  repos.push(repo);
  const root = directory();
  const preserveRoot = directory();
  const bus = new EventBus();
  const db = trackedDb();
  const ledger = new LedgerApi(db.handle, { bus });
  const worktrees = fixtureManager(ledger, root, preserveRoot, options);
  return { repo, root, preserveRoot, managerOptions: options, bus, db, ledger, worktrees };
}

/** Put a synthetic `git` first on PATH; returns the PATH to restore. */
export function gitWrapper(lines: readonly string[]): string {
  const root = directory();
  const originalPath = process.env.PATH ?? '';
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const script = join(root, 'git');
  writeFileSync(script, [
    '#!/usr/bin/env node',
    'const cp = require("node:child_process"), fs = require("node:fs");',
    'const args = process.argv.slice(2);',
    `const real = ${JSON.stringify(realGit)};`,
    `const root = ${JSON.stringify(root)};`,
    `if (args[0] !== 'update-ref' || !args.includes('--stdin')) { const r = cp.spawnSync(real, args, {stdio:'inherit'}); process.exit(r.status ?? 1); }`,
    'const child = cp.spawn(real, args, {stdio:["pipe","pipe","pipe"]});',
    'child.stdin.on("error", () => {}); process.stdin.pipe(child.stdin); child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);',
    ...lines,
  ].join('\n') + '\n');
  chmodSync(script, 0o755);
  vi.stubEnv('PATH', `${root}:${originalPath}`);
  return originalPath;
}

/** A synthetic Git wrapper commits its first update-ref, then remains alive
 * past the close budget. WorktreeManager sends signals only to this owned
 * fixture child and records its later Node close event as producer cessation. */
export function committedStall(): string {
  return gitWrapper([
    'const once = require("node:path").join(root, "stalled");',
    'const stall = !fs.existsSync(once); if (stall) fs.writeFileSync(once, "1");',
    'process.on("SIGTERM", () => {});',
    'child.on("close", code => { if (!stall) { process.exit(code ?? 1); } setInterval(() => {}, 1000); });',
  ]);
}

/** A synthetic Git wrapper commits its update-ref normally and exits `delayMs`
 * after the real Git child closed: a healthy transaction that is only slow to
 * close, as under load. The delay starts after the service has ended the
 * child's stdin, so its close is never earlier than `delayMs` after the
 * service began waiting for it. */
export function committedSlowClose(delayMs: number): string {
  return gitWrapper([
    `child.on("close", code => { setTimeout(() => process.exit(code ?? 1), ${delayMs}); });`,
  ]);
}

/** The wrapper commits and exits, but a detached descendant keeps the
 * service's pipes open until `releaseFile` exists; its pid is written to
 * `pidFile`. Cleanup stops it if the test never releases it. */
export function committedExitWithoutClose(pidFile: string, releaseFile: string): string {
  trackHolder(pidFile, releaseFile);
  const hold = holderLoop(releaseFile);
  return gitWrapper([
    `child.on("close", code => { const holder = cp.spawn("/bin/sh", ["-c", ${JSON.stringify(hold)}], {stdio:["ignore","inherit","inherit"], detached:true}); fs.writeFileSync(${JSON.stringify(pidFile)}, String(holder.pid)); holder.unref(); process.exit(code ?? 1); });`,
  ]);
}

export function processGone(pid: number): boolean {
  try { process.kill(pid, 0); return false; } catch { return true; }
}

export async function retainedFixture(jobId: string, options: { readonly prepare?: (repo: FixtureRepo) => void; readonly manager?: Partial<WorktreeManagerOptions> } = {}) {
  const h = managerFixture(`retained-${jobId}`, { committedRefCloseMs: 1_000, ...options.manager });
  options.prepare?.(h.repo);
  const job = h.ledger.addJob({ id: jobId, repo: basename(h.repo.path), title: `Title ${jobId}`, baseBranch: 'main', briefing: `Original briefing ${jobId}` });
  h.ledger.appendCustomEvent({ kind: 'job.handoff', jobId, payload: { repo: job.repo, repoPath: h.repo.path } });
  h.ledger.setJobStatus(jobId, 'working');
  const originalPath = committedStall();
  await expect(h.worktrees.createJobWorktree({ repoPath: h.repo.path, jobId })).rejects.toThrow(/did not close within 1000ms/u);
  vi.stubEnv('PATH', originalPath);
  h.ledger.setJobStatus(jobId, 'blocked');
  expect(h.ledger.getWorktree(jobId)).toBeNull();
  const inspection = await h.worktrees.inspectRetainedJobCreation({ repoPath: h.repo.path, jobId });
  expect(inspection.sha).toBe(git(h.repo, ['rev-parse', `refs/heads/gru/${jobId}`]));
  return { ...h, job: h.ledger.getJobWithBriefing(jobId)!, inspection };
}

export type RetainedFixture = Awaited<ReturnType<typeof retainedFixture>>;

export const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** A blocked job's retained state without a stalled child: its receipt, the
 * committed ref with the receipt's reflog entry, and (unless `settle` is
 * false) the producer settlement the manager journals on close. */
export function syntheticRetained(h: ReturnType<typeof managerFixture>, jobId: string, options: {
  readonly settle?: boolean; readonly deliverable?: 'artifact'; readonly handoffRepoPath?: string;
  /** The job's creating dispatch carried this correction (#640). */
  readonly correction?: DispatchCorrection;
} = {}) {
  const job = h.ledger.addJob({ id: jobId, repo: basename(h.repo.path), title: `Title ${jobId}`, baseBranch: 'main', briefing: `Original briefing ${jobId}`,
    ...(options.deliverable === undefined ? {} : { deliverable: options.deliverable }),
    ...(options.correction === undefined ? {} : { correction: options.correction }) });
  h.ledger.appendCustomEvent({ kind: 'job.handoff', jobId, payload: { repo: job.repo, repoPath: options.handoffRepoPath ?? h.repo.path } });
  h.ledger.setJobStatus(jobId, 'working');
  h.ledger.setJobStatus(jobId, 'blocked');
  const branch = `gru/${jobId}`;
  const sha = git(h.repo, ['rev-parse', 'HEAD']);
  const token = `gru-creation:${randomUUID()}`;
  writeCreationIntent(git(h.repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']), {
    lane: { id: jobId, kind: 'job', jobId, roundId: null, path: join(h.root, basename(h.repo.path), `job-${jobId}`) },
    repoPath: realpathSync(h.repo.path), branch, sha, baseSource: 'local-head-fallback', token,
  });
  git(h.repo, ['update-ref', '-m', token, `refs/heads/${branch}`, sha]);
  if (options.settle !== false) {
    h.ledger.recordCreationProducerSettlement({ jobId, branch, sha, tokenSha256: sha256(token), pid: 4242, exitCode: 0, signal: null });
  }
  return { job: h.ledger.getJobWithBriefing(jobId)!, token, branch, sha };
}

export function fakeHandle(id: string, prompts: string[], options: {
  readonly prompt?: (text: string) => Promise<void>; readonly disposed?: string[]; readonly health?: AgentHandle['health'];
  readonly disposeFailure?: Error;
} = {}): AgentHandle {
  const capabilities = {
    streaming: true, steer: 'native' as const, resume: 'file' as const,
    images: false, thinking: false, thinkingLevelControl: false, followUp: false,
  };
  return {
    role: 'minion', id, sessionFile: null, capabilities,
    async prompt(text) { prompts.push(text); await options.prompt?.(text); },
    async steer() {}, async followUp() {}, subscribe() { return () => {}; },
    health: options.health ?? (() => ({ state: 'idle', lastActivity: null, sessionFile: null })),
    async dispose() {
      if (options.disposeFailure !== undefined) throw options.disposeFailure;
      options.disposed?.push(id);
    },
  };
}

export interface HarnessOptions {
  readonly spawnFailure?: Error;
  /** Runs after each prompt is recorded: hold it, or reject the turn. */
  readonly prompt?: (text: string) => Promise<void>;
  readonly health?: AgentHandle['health'];
  readonly disposeFailure?: Error;
  /** Runs once a minion is spawned, before dispatch checks the job again. */
  readonly afterSpawn?: () => void;
  readonly service?: Partial<Omit<DispatchServiceOptions, 'ledger' | 'worktrees' | 'spawner'>>;
  readonly serverLog?: (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;
}

type HarnessSource = Pick<RetainedFixture, 'ledger' | 'worktrees' | 'repo' | 'job'> & { readonly inspection?: RetainedFixture['inspection'] };

export async function httpHarness(h: HarnessSource, options: HarnessOptions = {}) {
  const configDir = directory();
  writeFileSync(join(configDir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf8');
  const config = loadConfig({ GRU_COMMAND_HOME: configDir }, '/home/tester');
  const prompts: string[] = [];
  const spawns: string[] = [];
  /** What each spawn was asked for (#799: its task profile). */
  const spawnOptions: SpawnOptions[] = [];
  const disposed: string[] = [];
  const dispatch = new DispatchService({
    ledger: h.ledger,
    worktrees: h.worktrees,
    ...options.service,
    spawner: async (_role, asked) => {
      if (options.spawnFailure !== undefined) throw options.spawnFailure;
      const id = `fixture-minion-${spawns.length + 1}`;
      spawns.push(id);
      spawnOptions.push(asked ?? {});
      options.afterSpawn?.();
      return fakeHandle(id, prompts, {
        disposed, ...(options.prompt === undefined ? {} : { prompt: options.prompt }), ...(options.health === undefined ? {} : { health: options.health }),
        ...(options.disposeFailure === undefined ? {} : { disposeFailure: options.disposeFailure }),
      });
    },
  });
  const api = createDispatchServer({ config, dispatch, wave: {} as WaveRunner, ledger: h.ledger, pendingProducerBlockers: () => [],
    ...(options.serverLog === undefined ? {} : { log: options.serverLog }) });
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (!api.requestHook(req, res, path)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'not_found' })); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const running: RunningServer = { server, api };
  servers.push(running);
  const address = server.address() as AddressInfo;
  /** Dispose this service and close its HTTP server, as a stopping process does. */
  const stop = async (): Promise<void> => {
    const index = servers.indexOf(running);
    if (index >= 0) servers.splice(index, 1);
    await closeServer(running);
  };
  return { base: `http://127.0.0.1:${address.port}`, dispatch, ledger: h.ledger, worktrees: h.worktrees, prompts, spawns, spawnOptions, disposed, repo: h.repo, jobId: h.job.id, inspection: h.inspection ?? null, stop };
}

export type ContinuationHarness = Awaited<ReturnType<typeof httpHarness>>;

/** A service restart over the same ledger FILE: stop the running HTTP
 * service, close the ledger, reopen the same database file, and build a fresh
 * manager, dispatch service and HTTP server over the reopened ledger. Only the
 * ledger file, the repository and the checkout roots carry over, so a fact the
 * old process held only in memory is gone. */
export async function restartService(h: RetainedFixture, running: ContinuationHarness, options: HarnessOptions = {}) {
  const dataDir = dbDirs.get(h.db);
  if (dataDir === undefined || !dbs.includes(h.db)) {
    throw new Error('restartService needs the fixture whose ledger is still open (opened through trackedDb()): pass the fixture the previous restartService returned for a further restart');
  }
  await running.stop();
  dbs.splice(dbs.indexOf(h.db), 1);
  h.db.close();
  const db = trackedDb(dataDir);
  const bus = new EventBus();
  const ledger = new LedgerApi(db.handle, { bus });
  const worktrees = fixtureManager(ledger, h.root, h.preserveRoot, h.managerOptions);
  const job = ledger.getJobWithBriefing(h.job.id);
  if (job === null) throw new Error(`job "${h.job.id}" is missing from the reopened ledger ${db.dbPath}`);
  const fixture: RetainedFixture = { ...h, bus, db, ledger, worktrees, job };
  return { fixture, api: await httpHarness(fixture, options) };
}

/** A route-only server over a stand-in dispatch service. */
export async function routeHarness(dispatch: DispatchService, options: { readonly briefingReview?: BriefingReviewService } = {}) {
  const configDir = directory();
  writeFileSync(join(configDir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf8');
  const config = loadConfig({ GRU_COMMAND_HOME: configDir }, '/home/tester');
  const ledger = new LedgerApi(trackedDb().handle, { bus: new EventBus() });
  const api = createDispatchServer({ config, dispatch, wave: {} as WaveRunner, ledger, pendingProducerBlockers: () => [],
    ...(options.briefingReview === undefined ? {} : { briefingReview: options.briefingReview }) });
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (!api.requestHook(req, res, path)) { res.writeHead(404, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'not_found' })); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push({ server, api });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export async function request(base: string, method: 'GET' | 'POST', body?: unknown, token: string | null = TOKEN, signal?: AbortSignal) {
  const response = await fetch(`${base}/api/dispatch/creation-continuation${method === 'GET' ? `?job_id=${encodeURIComponent(String((body as { job_id?: string } | undefined)?.job_id ?? ''))}&request_id=${encodeURIComponent(String((body as { request_id?: string } | undefined)?.request_id ?? ''))}` : ''}`, {
    method,
    ...(signal === undefined ? {} : { signal }),
    ...(body === undefined || method === 'GET' ? {} : { headers: { 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) }),
    ...(method === 'GET' ? { headers: token === null ? {} : { authorization: `Bearer ${token}` } } : {}),
  });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}

export async function waitForState(base: string, jobId: string, requestId: string, expected: string) {
  let last: Record<string, unknown> = {};
  await vi.waitFor(async () => {
    const current = await request(base, 'GET', { job_id: jobId, request_id: requestId });
    last = current.body;
    expect((current.body['readback'] as Record<string, unknown>)?.['state']).toBe(expected);
  }, { timeout: 10_000 });
  return last['readback'] as Record<string, unknown>;
}

/** Wait for the in-process owner to finish, then return its readback. */
export async function waitInactive(dispatch: DispatchService, jobId: string, requestId: string) {
  await vi.waitFor(() => { expect(dispatch.getCreationContinuationReadback(jobId, requestId)?.active).toBe(false); }, { timeout: 20_000, interval: 50 });
  return dispatch.getCreationContinuationReadback(jobId, requestId)!;
}

export function requestPayloadSha256(values: unknown): string {
  return createHash('sha256').update(JSON.stringify(values), 'utf8').digest('hex');
}

/** Accept a request straight through the ledger with the fixture's exact
 * retained identity (a request whose owner is not this process). */
export function acceptDirectly(h: RetainedFixture, requestId: string) {
  const handoff = h.ledger.listJobEventsByKinds(h.job.id, ['job.handoff'], { limit: 2 })[0]!;
  const briefingSha256 = createHash('sha256').update(h.job.briefing!, 'utf8').digest('hex');
  return h.ledger.acceptCreationContinuation({
    jobId: h.job.id, requestId, payloadSha256: requestPayloadSha256({ requestId }),
    handoffSeq: handoff.seq, briefingSha256, handoffRepoPath: h.repo.path, repoPath: h.inspection.repoPath,
    branch: h.inspection.branch, baseSha: h.inspection.sha, baseSource: h.inspection.baseSource,
    producerSettlementSeq: h.inspection.producerSettlementSeq, receiptTokenSha256: h.inspection.receiptTokenSha256,
  });
}

/** Leave a request where an owner lost with its process leaves it: accepted
 * with its exact identity, custody adopted into a registered lane, the job
 * working and the minion's spawn receipt recorded, with no delivery. Every
 * write goes through the ledger, so a reopen of the same file must keep it. */
export async function admitDirectly(h: RetainedFixture, requestId: string, agentId = 'admitted-before-restart') {
  const handoff = h.ledger.listJobEventsByKinds(h.job.id, ['job.handoff'], { limit: 2 })[0]!;
  const briefingSha256 = sha256(h.job.briefing!);
  const identityPayload = {
    schema: 'same-job-retained-creation-continuation-v1', job_id: h.job.id, request_id: requestId,
    handoff_seq: handoff.seq, briefing_sha256: briefingSha256, handoff_repo_path: h.repo.path, repo_path: h.inspection.repoPath,
    branch: h.inspection.branch, base_sha: h.inspection.sha, base_source: h.inspection.baseSource,
    producer_settlement_seq: h.inspection.producerSettlementSeq,
    receipt_token_sha256: h.inspection.receiptTokenSha256,
  };
  const accepted = h.ledger.acceptCreationContinuation({
    jobId: h.job.id, requestId, payloadSha256: requestPayloadSha256(identityPayload),
    handoffSeq: handoff.seq, briefingSha256, handoffRepoPath: h.repo.path, repoPath: h.inspection.repoPath,
    branch: h.inspection.branch, baseSha: h.inspection.sha, baseSource: h.inspection.baseSource,
    producerSettlementSeq: h.inspection.producerSettlementSeq, receiptTokenSha256: h.inspection.receiptTokenSha256,
  });
  expect(accepted.timeline.state).toBe('accepted');
  const { generation } = accepted.timeline.identity;
  const lane = await h.worktrees.createRetainedJobWorktree({ repoPath: h.repo.path, jobId: h.job.id, expected: h.inspection });
  h.ledger.recordCreationContinuationState({
    jobId: h.job.id, requestId, generation, stage: 'custody-adopted',
    details: { worktree_id: lane.id, path: lane.path, branch: lane.branch, sha: lane.sha, base_source: lane.baseSource, worktree_status: lane.status },
  });
  h.ledger.setJobStatus(h.job.id, 'working');
  h.ledger.registerAgent({ id: agentId, role: 'minion', jobId: h.job.id, parentage: 'top-level' });
  const spawned = h.ledger.appendCustomEvent({
    kind: 'job.minion-spawned', jobId: h.job.id,
    payload: { agentId, worktree: lane.path, branch: lane.branch, creation_continuation_request_id: requestId, creation_continuation_generation: generation },
  });
  h.ledger.recordCreationContinuationState({ jobId: h.job.id, requestId, generation, state: 'admitted', stage: 'minion-spawned', details: { agent_id: agentId } });
  return { generation, lane, agentId, spawnedSeq: spawned.seq };
}

export const receiptFiles = (repo: FixtureRepo): string[] => {
  const common = git(repo, ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const receipts = join(common, 'gru-creation');
  return existsSync(receipts) ? readdirSync(receipts).filter((entry) => entry.endsWith('.json')) : [];
};

export const hasRawCreationToken = (text: string): boolean => /gru-creation:[0-9a-f]{8}-/u.test(text);
