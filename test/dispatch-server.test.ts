import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { loadConfig, DEFAULT_SILAS_CONFIG } from '../src/config.js';
import { nameableTaskProfiles, resolveTaskProfile, TaskProfileError } from '../src/game-dev.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { withNativeDirectiveFixture } from './helpers/directive-native-fixture.js';
import { inspectDirectiveCheckpoint } from '../src/runtime/directive-checkpoint.js';
import { DispatchService } from '../src/dispatch/service.js';
import { GhPrPoster, WaveRunner } from '../src/dispatch/perkins.js';
import { fakeWholeSpawner } from './helpers/perkins-whole-double.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import { PreBootstrapPatchError } from '../src/worktrees/prebootstrap-patch.js';
import { admitBlindReview, blindCoverageOf, observeBlindSessionAccess, recordBlindAdmission, BLIND_ACCESS_EVENT } from '../src/dispatch/blind-review.js';
import { PacingGate, type RetrySettlement } from '../src/runtime/pacing.js';
import { computeSilasDigest } from '../src/dispatch/silas-driver.js';
import { PUBLICATION_ABSENT_EVENT, PUBLICATION_ATTEMPT_EVENT, PUBLICATION_IDENTITY_EVENT, PUBLICATION_RECEIPT_EVENT, PUBLICATION_REBIND_UNRESOLVED_EVENT, pendingPublicationAttempt } from '../src/dispatch/publication-evidence.js';
import { NotificationCenter } from '../src/notifications/center.js';
import type { AgentCapabilities, AgentHandle, SpawnOptions } from '../src/runtime/types.js';
import type { LessonsReferencePort } from '../src/lessons/types.js';

const FAKE_CAPABILITIES: AgentCapabilities = {
  streaming: true,
  steer: 'native',
  resume: 'file',
  images: false,
  thinking: false,
  thinkingLevelControl: false,
  followUp: false,
};
import type { Role } from '../src/config.js';
import { makeFixtureRepo, attachBareOrigin, type FixtureRepo } from './helpers/fixture-repo.js';
import { originHeadProbe } from './helpers/pr-head-probe.js';

/** The enacted provider state a fixture publisher reports for the intent the
 * host hands it. An intent-less call (a base-era poster) keeps the historical
 * COMMENTED shape, so the overlay stays compilable against the old build. */
const ENACTED_REVIEW_STATE: Record<string, string> = {
  APPROVE: 'APPROVED', REQUEST_CHANGES: 'CHANGES_REQUESTED', COMMENT: 'COMMENTED',
};
const enactedFor = (event: string | undefined): string => ENACTED_REVIEW_STATE[event ?? 'COMMENT'] ?? 'COMMENTED';

/**
 * Dispatch HTTP surface (E8 story 2): authenticated flow endpoints —
 * dispatch, PR link, review wave, release — same token discipline as
 * the board.
 */

const TOKEN = 'test-token-éphémeral';
const PR_URL = 'https://git.example.invalid/fixture-owner/fixture-app/pull/5';

/** `keepPackage: false` = the legacy shape, admitted before packages were kept. */
function admitJobAsBlind(ledger: LedgerApi, jobId: string, keepPackage = true): void {
  const targetSha = 'f'.repeat(40);
  const inputPackage = { baseSha: 'a'.repeat(40), targetSha, files: [{ path: 'src/feature.ts', content: 'export const feature = 1;\n' }] };
  const admission = admitBlindReview({
    ledger, jobId, title: 'review (blind)', deliverable: 'review',
    briefing: 'Review the immutable package read-only.', targetSha, repoName: 'fixture', inputPackage,
  });
  if (admission === null) throw new Error(`job "${jobId}" was not admitted as a blind review`);
  recordBlindAdmission(ledger, jobId, admission, keepPackage ? inputPackage : undefined);
}

const cleanupDirs: string[] = [];
const cleanupRepos: FixtureRepo[] = [];
afterEach(() => {
  while (cleanupRepos.length > 0) cleanupRepos.pop()!.cleanup();
  while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

interface ServerHarness {
  port: number;
  ledger: LedgerApi;
  spawns: { role: Role; options: SpawnOptions }[];
  minionPrompts: string[];
  minionTurnTexts: string[];
  liveHandles: Map<string, AgentHandle>;
  disposedHandles: string[];
  notifications: NotificationCenter;
  worktrees: InMemoryWorktreePort;
  dispatch: DispatchService;
  reviewArtifactRoot: string;
  close: () => Promise<void>;
}
async function boot(opts: {
  token?: string;
  reviewPreflight?: ConstructorParameters<typeof WaveRunner>[0]['reviewPreflight'];
  fallbackGate?: ConstructorParameters<typeof WaveRunner>[0]['fallbackGate'];
  /** false = boot without the silas ops surface (endpoints answer 503). */
  silasOps?: boolean;
  /** Poster seam for provider-recovery tests; defaults to the ordinary safe fixture poster. */
  poster?: ConstructorParameters<typeof WaveRunner>[0]['poster'];
  /** Wired digest computation for GET /api/silas/digest (issue #217). */
  silasDigest?: () => Promise<import('../src/dispatch/silas-driver.js').SilasOpsDigest>;
  /** Gate selected minion turns before they settle (in-flight assertions). */
  minionPromptGate?: (text: string) => Promise<void> | undefined;
  /** Capture service log lines (with their fields) for operator-surface assertions. */
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string, fields?: Record<string, unknown>) => void;
  /** Test-only seam: wrap the ledger the server and dispatch see, so
   * defensive ledger dispositions can be forced deterministically. */
  wrapLedger?: (ledger: LedgerApi) => LedgerApi;
  /** The health a minion handle reports AFTER its prompt settles — the
   * fulfilled-but-error outcome both real adapters can produce. */
  minionTurnHealth?: (text: string) => 'idle' | 'error';
  /** Provider pacing: the bounded retry settlement to report for a
   * delivered directive/re-brief turn. Absent = no interlock. */
  retrySettlement?: (agentId: string) => Promise<RetrySettlement>;
  /** Provider pacing: worker gate forwarded to the silas routes. */
  workerGate?: PacingGate;
  observeBlindTurn?: (jobId: string, sessionFile: string | null) => void;
  /** The actual native fixture path, not a second unrelated fake transcript. */
  minionPromptEffect?: (text: string, sessionFile: string) => void;
  lessons?: LessonsReferencePort;
  /** #799: game repositories (by name) and their task profiles, resolved
   * from this harness's config as GC does; `failSpawn` makes a named
   * profile fail at spawn, after the job exists, as the registry would. */
  taskProfiles?: { readonly gameRepos: readonly string[]; readonly failSpawn?: (profile: string) => boolean };
} = {}): Promise<ServerHarness & { wave: WaveRunner }> {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-dispatch-server-'));
  cleanupDirs.push(dir);
  const token = opts.token ?? TOKEN;
  writeFileSync(
    join(dir, 'config.toml'),
    `[auth]\ntoken = "${token}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`,
    'utf-8',
  );
  mkdirSync(join(dir, 'wtroot'));
  mkdirSync(join(dir, 'wtpreserve'));
  const cfg = loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester');
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const rawLedger = new LedgerApi(db.handle, { bus });
  const ledger = opts.wrapLedger === undefined ? rawLedger : opts.wrapLedger(rawLedger);
  const notifications = new NotificationCenter({ ledger, bus });
  const worktrees = new InMemoryWorktreePort(join(dir, 'wtroot'), ledger);
  const createJobLane = worktrees.createJobWorktree.bind(worktrees);
  vi.spyOn(worktrees, 'createJobWorktree').mockImplementation(async (input) => {
    const lane = await createJobLane(input); if (ledger.getWorktree(lane.id) === null) ledger.registerWorktree(lane); return lane;
  }); // original lane creation, not recovery evidence
  const spawns: { role: Role; options: SpawnOptions }[] = [];
  const reviewSessions = join(dir, 'review-sessions');
  mkdirSync(reviewSessions, { recursive: true });
  const hybrid = fakeWholeSpawner(reviewSessions, { childAnswer: () => '[]' });
  const spawner = async (role: Role, options?: SpawnOptions): Promise<AgentHandle> => {
    spawns.push({ role, options: options ?? {} });
    if (role === 'perkins') return hybrid.spawner(role, options);
    const failing = options?.taskProfile;
    if (failing !== undefined && opts.taskProfiles?.failSpawn?.(failing) === true) {
      throw new TaskProfileError(`task profile "${failing}" could not resolve or spawn on runtime "${String(options?.runtimeId)}": model not found`, failing);
    }
    const id = options?.resumeFile === undefined ? `agent-${spawns.length}` : options.agentId ?? `agent-${spawns.length}`;
    const nativeFile = options?.resumeFile ?? join(dir, 'native-sessions', `${id}.jsonl`);
    let turnHealth: 'idle' | 'error' = 'idle';
    return withNativeDirectiveFixture({
      role,
      id,
      sessionFile: null,
      capabilities: FAKE_CAPABILITIES,
      async prompt(text: string) {
        if (role !== 'minion' || options?.cwd === undefined) return;
        minionPrompts.push(`cwd=${options.cwd}`);
        minionTurnTexts.push(text);
        const gate = opts.minionPromptGate?.(text);
        if (gate !== undefined) await gate;
        // idempotent per prompt: a fresh file per turn, so a second minion
        // turn on the same lane (silas re-brief) always has a commit to make.
        opts.minionPromptEffect?.(text, nativeFile);
        const file = join(options.cwd, `http-deliverable-${id}-${minionTurnTexts.length}.txt`);
        writeFileSync(file, 'review me\n');
        execFileSync('git', ['-C', options.cwd, 'add', file]);
        execFileSync('git', ['-C', options.cwd, '-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-m', 'test: http deliverable'], { stdio: 'ignore' });
        // Lanes with an origin publish each turn: the review freeze reads
        // the pushed tip, never the recorded lane pointer.
        const remotes = execFileSync('git', ['-C', options.cwd, 'remote'], { encoding: 'utf-8' }).trim().split('\n');
        if (remotes.includes('origin')) {
          const branch = execFileSync('git', ['-C', options.cwd, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf-8' }).trim();
          execFileSync('git', ['-C', options.cwd, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], { stdio: 'ignore' });
        }
        turnHealth = opts.minionTurnHealth?.(text) ?? 'idle';
      },
      async steer() {},
      async followUp() {},
      subscribe() {
        return () => {};
      },
      health() {
        return turnHealth === 'error'
          ? { state: 'error' as const, lastActivity: null, sessionFile: null, error: 'runtime settled the turn with an in-band error' }
          : { state: 'idle' as const, lastActivity: null, sessionFile: null };
      },
      async dispose() {
        // The directive route disposes a freshly spawned fallback minion
        // itself; record it so tests can assert the cleanup ran.
        if (role === 'minion') disposedHandles.push(id);
      },
    }, nativeFile, (state) => { if (ledger.getAgent(id) !== null) ledger.setAgentState(id, state); }, options?.cwd === undefined ? undefined : () => execFileSync('git', ['-C', options.cwd!, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), options?.cwd);
  };
  const games = opts.taskProfiles;
  const dispatch = new DispatchService({
    ledger, worktrees, spawner,
    ...(games === undefined ? {} : {
      isGameRepo: (repo: string) => games.gameRepos.includes(repo),
      resolveTaskProfile: (name: string) => resolveTaskProfile(cfg, name, 'minion'),
      nameableTaskProfiles: () => nameableTaskProfiles(cfg),
    }),
  });
  const minionPrompts: string[] = [];
  const minionTurnTexts: string[] = [];
  const liveHandles = new class extends Map<string, AgentHandle> {
    override set(id: string, handle: AgentHandle): this {
      const row = ledger.getAgent(id);
      const originalLane = row?.jobId == null ? undefined : worktrees.listWorktrees({ jobId: row.jobId }).find((lane) => lane.kind === 'job' && lane.status !== 'swept');
      const wrapped = withNativeDirectiveFixture(handle, join(dir, 'native-live', `${id}.jsonl`), (state) => { if (ledger.getAgent(id) !== null) ledger.setAgentState(id, state); }, (identity) => {
        const lane = worktrees.listWorktrees({ jobId: identity.jobId }).find((row) => row.kind === 'job' && row.status !== 'swept');
        return lane === undefined ? null : execFileSync('git', ['-C', lane.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      }, originalLane?.path);
      if (row !== null) {
        ledger.registerAgent({ id, role: row.role, jobId: row.jobId, sessionFile: wrapped.sessionFile });
        ledger.setAgentState(id, wrapped.health().state); // fixture's completed native initialization
      }
      return super.set(id, wrapped);
    }
  }();
  const disposedHandles: string[] = [];
  const reviewArtifactRoot = join(dir, 'reviews');
  const wave = new WaveRunner({
    ledger,
    worktrees,
    spawner,
    bus,
    poster: opts.poster ?? { async post(input: { readonly targetSha: string; readonly body: string; readonly reviewEvent?: string }) { return { reviewId: '9001', actor: 'gru-bot', event: enactedFor(input.reviewEvent), commitId: input.targetSha, headSha: input.targetSha, baseSha: 'stub-base', bodySha256: createHash('sha256').update(input.body, 'utf8').digest('hex') }; } },
    reviewArtifactRoot,
    prHeadProbe: originHeadProbe(),
    ...(opts.reviewPreflight !== undefined ? { reviewPreflight: opts.reviewPreflight } : {}),
    ...(opts.fallbackGate !== undefined ? { fallbackGate: opts.fallbackGate } : {}),
  });
  const server = createDispatchServer({
    pendingProducerBlockers: () => [],
    config: cfg,
    dispatch,
    wave,
    ledger,
    ...(opts.log !== undefined ? { log: opts.log } : {}),
    ...(opts.retrySettlement !== undefined ? { retrySettlement: opts.retrySettlement } : {}),
    ...(opts.workerGate !== undefined ? { workerGate: opts.workerGate } : {}),
    ...(opts.observeBlindTurn !== undefined ? { observeBlindTurn: opts.observeBlindTurn } : {}),
    ...(opts.lessons !== undefined ? { lessons: opts.lessons } : {}),
    ...(opts.silasOps === false
      ? {}
      : {
          silasOps: {
            registry: {
              getHandle: (id: string) => liveHandles.get(id) ?? null,
              spawn: (role: Role, spawnOptions?: SpawnOptions) => spawner(role, spawnOptions),
              disposeHandle: async (handle: AgentHandle) => {
                await handle.dispose();
                disposedHandles.push(handle.id);
                liveHandles.delete(handle.id);
              },
            },
            worktrees,
            notifications,
            ...(opts.silasDigest !== undefined ? { digest: opts.silasDigest } : {}),
          },
        }),
  });
  const http: HttpServer = createServer((req, res) => {
    if (server.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolveListen) => http.listen(0, '127.0.0.1', resolveListen));
  const port = (http.address() as AddressInfo).port;
  return {
    port,
    ledger,
    spawns,
    wave,
    minionPrompts,
    minionTurnTexts,
    liveHandles,
    disposedHandles,
    notifications,
    worktrees,
    dispatch,
    reviewArtifactRoot,
    close: async () => {
      await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
      await wave.shutdown();
      db.close();
    },
  };
}

async function call(
  port: number,
  method: string,
  path: string,
  body?: unknown,
  token?: string,
): Promise<{ status: number; json: unknown }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

function field<T>(json: unknown, key: string): T {
  if (typeof json !== 'object' || json === null) throw new Error(`no json for field ${key}`);
  return (json as Record<string, unknown>)[key] as T;
}

/** Wait for the dispatched minion's briefing turn to settle on the record
 * before a PR/review request reads the lane: the review freeze reads the
 * pushed origin tip, which only exists after the turn. Deadline keeps the
 * failure honest (no unbounded wait), matching the file's other cases. */
async function waitForDelivery(h: ServerHarness, jobId: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (h.ledger.latestJobEvent(jobId, 'job.delivered') === null && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  expect(h.ledger.latestJobEvent(jobId, 'job.delivered')).not.toBeNull();
}


async function awaitBlindNativeCessation(h: { ledger: LedgerApi }, jobId: string, requestId: string) {
  await vi.waitFor(() => {
    expect(h.ledger.latestJobEventByRequestId(jobId, 'silas.directive-producer-ceased', requestId)).not.toBeNull();
    expect(h.ledger.latestJobEvent(jobId, BLIND_ACCESS_EVENT)).not.toBeNull();
  }, { timeout: 10_000, interval: 10 });
  const row = h.ledger.getDirective(requestId);
  if (row == null || row.nativeTarget === null) throw new Error('blind continuation lacks its actual native target');
  expect(row.nativeBinding).not.toBeNull();
  expect(inspectDirectiveCheckpoint(row.nativeTarget.sessionFile, h.ledger.directiveTurnIdentity(requestId))).toMatchObject({
    state: 'unknown', reason: 'native checkpoint has a malformed or duplicate entry identity',
  });
  return row;
}

async function awaitDirectiveRecovery(h: { ledger: LedgerApi }, requestId: string, needle: string) {
  const deadline = Date.now() + 10_000;
  for (;;) { const row = h.ledger.getDirective(requestId); if (row !== null && row.failReason?.includes(needle)) return row;
    if (Date.now() > deadline) throw new Error('missing exact recovery readback: ' + requestId + ' (' + JSON.stringify(row) + ')');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
async function awaitDirectiveAdmission(h: { ledger: LedgerApi }, requestId: string) {
  const deadline = Date.now() + 10_000;
  for (;;) { const row = h.ledger.getDirective(requestId); if (row?.state === 'admitted') return row;
    if (Date.now() > deadline) throw new Error('native admission never recorded: ' + JSON.stringify(row));
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Prepare a proven clean service-restart abort: dispatch, settle the
 * delivery, link the PR, and abort the newest round on the unchanged head. */
async function prepareCleanAbort(
  h: ServerHarness,
  repo: FixtureRepo,
  jobId: string,
): Promise<{ lanePath: string; sha: string; roundId: string }> {
  await call(h.port, 'POST', '/api/dispatch', {
    job_id: jobId, repo_path: repo.path, title: jobId, briefing: 'b',
  }, TOKEN);
  await waitForDelivery(h, jobId);
  expect((await call(h.port, 'POST', '/api/dispatch/pr', { job_id: jobId, url: PR_URL }, TOKEN)).status).toBe(200);
  const lane = h.worktrees.listWorktrees({ jobId }).find((row) => row.kind === 'job')!;
  const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: lane.path, encoding: 'utf8' }).trim();
  expect(h.ledger.latestJobEvent(jobId, 'job.delivered')?.payload).toMatchObject({ sha, source: 'dispatch' });
  const round = h.ledger.addRound({ jobId, targetRef: sha, lenses: ['blind'] });
  // The clean abort is known to precede any spawn; the incomplete reason
  // alone cannot prove an old writer is gone.
  h.ledger.abortReviewSetupWithoutSpawn(round.id);
  h.ledger.appendCustomEvent({
    kind: 'round.perkins-incomplete', jobId, roundId: round.id, payload: { reason: 'service_restart' },
  });
  return { lanePath: lane.path, sha, roundId: round.id };
}

/** Advance and publish a lane branch past the recorded delivery — the live
 * PR head the clean-abort re-arm must never silently freeze. */
function movePublishedHead(lanePath: string, branch: string): string {
  execFileSync('git', [
    '-C', lanePath, '-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid',
    'commit', '--allow-empty', '-m', 'fixture: moved live head',
  ], { stdio: 'ignore' });
  const moved = execFileSync('git', ['-C', lanePath, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  execFileSync('git', ['-C', lanePath, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], { stdio: 'ignore' });
  return moved;
}

/** The directive endpoint now records durable intent first and answers 202:
 * the async turn settles on the request record — poll it deterministically
 * (no wall-clock sleeps in the assertions themselves). */
async function awaitDirectiveTerminal(
  h: { ledger: LedgerApi },
  requestId: string,
  timeoutMs = 10_000,
): Promise<{ state: string; failReason: string | null }> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = h.ledger.getDirective(requestId);
    if (row !== null && (row.state === 'settled' || row.state === 'failed')) {
      return { state: row.state, failReason: row.failReason };
    }
    if (Date.now() > deadline) throw new Error(`directive ${requestId} did not reach a terminal state`);
    await new Promise((resolveTick) => setTimeout(resolveTick, 20));
  }
}


/** A round that already posted its NEEDS CHANGES verdict (the shape a fix
 * directive answers). A round still pending/live is a running review: a
 * writer on that lane answers review_in_progress (owner rule 5). */
function postVerdictRound(
  h: { readonly ledger: LedgerApi },
  input: Parameters<LedgerApi['addRound']>[0],
): ReturnType<LedgerApi['addRound']> {
  const round = h.ledger.addRound(input);
  h.ledger.setRoundStatus(round.id, 'live');
  return h.ledger.setRoundVerdict(round.id, 'changes-requested');
}

describe('dispatch server (E8)', () => {
  it('rejects unauthenticated and unconfigured access like the board does', async () => {
    const h = await boot();
    try {
      const anon = await call(h.port, 'POST', '/api/dispatch', { job_id: 'x' });
      expect(anon.status).toBe(401);
      const wrong = await call(h.port, 'POST', '/api/dispatch', { job_id: 'x' }, 'nope');
      expect(wrong.status).toBe(401);
      const unknown = await call(h.port, 'GET', '/api/unknown', undefined, TOKEN);
      expect(unknown.status).toBe(404);
    } finally {
      await h.close();
    }
  });

  it('validates the optional deliverable kind and persists it (E19)', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-deliverable');
    cleanupRepos.push(repo);
    try {
      const ok = await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-review-job',
          repo_path: repo.path,
          title: 'read-only review',
          briefing: 'read-only review brief',
          deliverable: 'review',
          target_ref: 'https://git.example.invalid/o/r/pull/5',
          target_sha: 'abc123',
        },
        TOKEN,
      );
      expect(ok.status).toBe(202);
      expect(h.ledger.getJob('http-review-job')?.deliverable).toBe('review');
      // The DISPATCHED prompt must carry the review closing orders — a
      // dropped renderer forwarding would keep response/ledger green.
      expect(h.minionTurnTexts.at(-1)).toContain('READ-ONLY');
      expect(h.minionTurnTexts.at(-1)).not.toContain('commit your work to the branch');
      // The other non-PR kinds admit through HTTP too.
      for (const kind of ['artifact', 'investigation'] as const) {
        const nonPr = await call(
          h.port,
          'POST',
          '/api/dispatch',
          { job_id: `http-${kind}-job`, repo_path: repo.path, title: kind, briefing: 'handback job', deliverable: kind },
          TOKEN,
        );
        expect(nonPr.status).toBe(202);
        expect(h.ledger.getJob(`http-${kind}-job`)?.deliverable).toBe(kind);
        // Non-PR handbacks: no PR order, and only review is READ-ONLY.
        expect(h.minionTurnTexts.at(-1)).toContain('do not open a');
        expect(h.minionTurnTexts.at(-1)).not.toContain('READ-ONLY');
        expect(h.minionTurnTexts.at(-1)).not.toContain('never merge your own pull request');
      }
      // Present-but-invalid values fail loud before any job exists; an
      // unknown string, a null, a number, and a blank are all rejected.
      for (const [id, value] of [['http-bogus', 'merge'], ['http-null', null], ['http-number', 3], ['http-blank', ' ']] as const) {
        const bad = await call(
          h.port,
          'POST',
          '/api/dispatch',
          { job_id: id, repo_path: repo.path, title: 'x', briefing: 'b', deliverable: value },
          TOKEN,
        );
        expect(bad.status).toBe(400);
        expect(h.ledger.getJob(id)).toBeNull();
      }
    } finally {
      await h.close();
    }
  });


  it('records a megaminion\'s parent job from parent_job_id and refuses a bad parent before any job exists', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-parent');
    cleanupRepos.push(repo);
    try {
      const parent = await call(
        h.port,
        'POST',
        '/api/dispatch',
        { job_id: 'http-impl', repo_path: repo.path, title: 'implementation', briefing: 'build it' },
        TOKEN,
      );
      expect(parent.status).toBe(202);
      const review = {
        repo_path: repo.path,
        title: 'review (blind)',
        briefing: 'read-only review brief',
        deliverable: 'review',
        target_ref: 'https://git.example.invalid/o/r/pull/9',
        target_sha: 'c3f3b35',
      };
      const child = await call(h.port, 'POST', '/api/dispatch', { ...review, job_id: 'http-impl-blind', parent_job_id: 'http-impl' }, TOKEN);
      expect(child.status).toBe(202);
      expect(h.ledger.getJob('http-impl-blind')?.parentJobId).toBe('http-impl');
      expect(h.ledger.getJob('http-impl')?.parentJobId).toBeNull();
      // The parent job owes the megaminion's disposition by default (owner
      // ruling 2026-10-08); an explicit commissioner still wins.
      expect(h.ledger.getJob('http-impl-blind')?.commissioner).toBe('http-impl');
      const named = await call(
        h.port,
        'POST',
        '/api/dispatch',
        { ...review, job_id: 'http-impl-edge', parent_job_id: 'http-impl', commissioner: 'silas' },
        TOKEN,
      );
      expect(named.status).toBe(202);
      expect(h.ledger.getJob('http-impl-edge')?.commissioner).toBe('silas');
      // A PR-owing lane never hides under another heist.
      const lane = await call(
        h.port,
        'POST',
        '/api/dispatch',
        { job_id: 'http-sub-lane', repo_path: repo.path, title: 'sub lane', briefing: 'b', parent_job_id: 'http-impl' },
        TOKEN,
      );
      expect(lane.status).toBe(400);
      expect(String(field<unknown>(lane.json, 'detail'))).toMatch(/not a report-type job/u);
      expect(h.ledger.getJob('http-sub-lane')).toBeNull();
      // Unknown parent, non-string parent, and a grandchild all fail loud
      // with a 400 and leave no job row behind.
      for (const [id, value, detail] of [
        ['http-orphan', 'no-such-job', /does not exist/u],
        ['http-number-parent', 7, /parent_job_id must be a non-empty job id/u],
        ['http-blank-parent', '  ', /parent_job_id must be a non-empty job id/u],
        ['http-null-parent', null, /parent_job_id must be a non-empty job id/u],
        ['http-grandchild', 'http-impl-blind', /one level deep/u],
      ] as const) {
        const bad = await call(h.port, 'POST', '/api/dispatch', { ...review, job_id: id, parent_job_id: value }, TOKEN);
        expect(bad.status).toBe(400);
        expect(String(field<unknown>(bad.json, 'detail'))).toMatch(detail);
        expect(h.ledger.getJob(id)).toBeNull();
      }
    } finally {
      await h.close();
    }
  });
  it('dispatches a job: 202 with the lane, minion spawned in the worktree, board record lives', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http');
    cleanupRepos.push(repo);
    try {
      const res = await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-job',
          repo_path: repo.path,
          title: 'http dispatched',
          display_name: 'Wake Alerts',
          briefing: 'do the thing via http',
        },
        TOKEN,
      );
      if (res.status !== 202) throw new Error(`dispatch failed: ${JSON.stringify(res.json)}`);
      expect(field<string>(res.json, 'job_id')).toBe('http-job');
      expect(field<string>(res.json, 'branch')).toBe('gru/http-job');
      expect(field<string>(res.json, 'status')).toBe('working');
      // The authored name persists, and the job.created event carries it
      // (G10) so the event stream stays a complete record of authorship.
      expect(h.ledger.getJob('http-job')?.displayName).toBe('Wake Alerts');
      const created = h.ledger.latestJobEvent('http-job', 'job.created');
      expect(created?.payload).toMatchObject({ repo: expect.any(String), display_name: 'Wake Alerts' });
      // Ruling 17: the minion spawn carried the worktree as cwd.
      expect(h.spawns[0]?.options.cwd).toBe(field<string>(res.json, 'worktree'));
      expect(h.ledger.getJobWithBriefing('http-job')).toMatchObject({ briefing: 'do the thing via http', title: 'http dispatched', displayName: 'Wake Alerts' });
      // The whole-job write responses keep the briefing too: a caller that
      // read the record from POST /api/dispatch/pr must not lose a field.
      const linked = await call(h.port, 'POST', '/api/dispatch/pr', { job_id: 'http-job', url: 'https://github.com/acme/demo/pull/1' }, TOKEN);
      expect(linked.status).toBe(200);
      expect(linked.json).toMatchObject({ briefing: 'do the thing via http', prUrl: 'https://github.com/acme/demo/pull/1' });
      // Worktree rows are queryable through the flow API.
      const wt = await call(h.port, 'GET', '/api/dispatch/jobs/http-job/worktrees', undefined, TOKEN);
      expect(wt.status).toBe(200);
      const worktreeRows = field<{ branch: string }[]>(wt.json, 'worktrees');
      expect(worktreeRows).toHaveLength(1);
      expect(worktreeRows[0]?.branch).toBe('gru/http-job');
    } finally {
      await h.close();
    }
  });

  it('dispatches a marked completion phase: the intent is durable before the turn, the response still 202s', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-handoff');
    cleanupRepos.push(repo);
    try {
      const res = await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-marked',
          repo_path: repo.path,
          title: 'marked artifact phase',
          briefing: 'audit only; no commit expected',
          completion_handoff: { kind: 'gru-decision', decision: 'rule on the audit' },
        },
        TOKEN,
      );
      expect(res.status).toBe(202);
      // The guard row exists BEFORE the minion turn completes, bound to the
      // spawned worker: the completion observer matches on this identity.
      const phases = h.ledger.listPhaseHandoffs({ jobId: 'http-marked' });
      expect(phases).toHaveLength(1);
      expect(phases[0]).toMatchObject({
        source: 'dispatch',
        state: 'awaiting',
        decision: 'rule on the audit',
      });
      expect(phases[0]?.minionId).not.toBeNull();
    } finally {
      await h.close();
    }
  });

  it('refuses a malformed completion_handoff before any job or phase exists', async () => {
    const h = await boot();
    try {
      const badDispatch = await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-bad-handoff',
          repo_path: '/tmp/not-a-repo',
          title: 't',
          briefing: 'b',
          completion_handoff: { kind: 'owner-decision', decision: 'no' },
        },
        TOKEN,
      );
      expect(badDispatch.status).toBe(400);
      expect(h.ledger.getJob('http-bad-handoff')).toBeNull();

      h.ledger.addJob({ id: 'http-bad-directive', repo: 'r', title: 't' });
      h.ledger.setJobStatus('http-bad-directive', 'working');
      const badDirective = await call(
        h.port,
        'POST',
        '/api/silas/directive',
        { job_id: 'http-bad-directive', directive: 'x', completion_handoff: { kind: 'gru-decision' } },
        TOKEN,
      );
      expect(badDirective.status).toBe(400);
      expect(h.ledger.listPhaseHandoffs({ jobId: 'http-bad-directive' })).toHaveLength(0);

      const badRebrief = await call(
        h.port,
        'POST',
        '/api/silas/rebrief',
        { job_id: 'http-bad-directive', note: 'n', completion_handoff: 'gru' },
        TOKEN,
      );
      expect(badRebrief.status).toBe(400);
      expect(h.ledger.listPendingRebriefs({ jobId: 'http-bad-directive' })).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('returns a durable 202 review receipt to an implementing minion without waiting on its open turn', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const skillDir = mkdtempSync(join(tmpdir(), 'bmad-review-handoff-'));
    cleanupDirs.push(skillDir);
    const skillFile = join(skillDir, 'SKILL.md');
    writeFileSync(skillFile, '---\nname: bmad-review\n---\ninstalled', 'utf8');
    const h = await boot({
      minionPromptGate: () => gate,
      reviewPreflight: async () => ({ ok: false, failures: [{ leg: 'review-policy', detail: 'disabled', remediation: 'enable review' }] }),
      fallbackGate: { skillPath: skillFile, runFallbackReview: async () => [],
        fixDirectiveSink: async () => ({ delivered: true }),
      },
    });
    const repo = makeFixtureRepo('fixture-http-handoff');
    cleanupRepos.push(repo);
    try {
      const dispatch = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'http-handoff', repo_path: repo.path, title: 'reviewable', briefing: 'ship it',
      }, TOKEN);
      expect(dispatch.status).toBe(202);
      const review = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'http-handoff', by: 'minion',
      }, TOKEN);
      expect(review.status).toBe(202);
      expect(review.json).toMatchObject({ route: 'queued', job_id: 'http-handoff' });
      expect(h.ledger.listRounds('http-handoff')).toHaveLength(0);
      expect(h.ledger.latestJobEvent('http-handoff', 'job.delivered')).toBeNull();
      release();
      for (let tick = 0; tick < 40 && h.ledger.latestJobEvent('http-handoff', 'job.review-handoff-started') === null; tick += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      expect(h.ledger.latestJobEvent('http-handoff', 'job.review-handoff-started')?.payload).toMatchObject({
        route: 'bmad-review-fallback',
      });
      for (let tick = 0; tick < 40 &&
        (h.ledger.latestJobEvent('http-handoff', 'job.fallback-review')?.payload as { phase?: string } | undefined)?.phase !== 'pass'; tick += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
      expect(h.ledger.latestJobEvent('http-handoff', 'job.fallback-review')?.payload).toMatchObject({ phase: 'pass' });
    } finally {
      release();
      await h.close();
    }
  });

  it('carries claimed-fixed prior indexes through the review endpoint into the queued handoff', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = await boot({
      minionPromptGate: () => gate,
      reviewPreflight: async () => ({
        ok: true, failures: [],
        reviewModel: { role: 'perkins', modelRef: 'fixture-model-v1', settings: {}, authEnv: {}, routingSha256: 'fixture-safe-route' },
      }),
    });
    const repo = makeFixtureRepo('fixture-http-claims');
    cleanupRepos.push(repo);
    try {
      const dispatch = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'http-claims', repo_path: repo.path, title: 'reviewable', briefing: 'ship it',
      }, TOKEN);
      expect(dispatch.status).toBe(202);
      const review = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'http-claims', by: 'minion', claimed_fixed_priors: [2, 5],
      }, TOKEN);
      expect(review.status).toBe(202);
      expect(review.json).toMatchObject({ route: 'queued', job_id: 'http-claims' });
      // The durable queued input carries the claims: a replay after a crash
      // re-verifies exactly the priors the minion claimed fixed.
      const queued = h.ledger.latestJobEvent('http-claims', 'job.review-handoff-queued')?.payload as
        { input?: { claimedFixedPriors?: unknown } } | undefined;
      expect(queued?.input?.claimedFixedPriors).toEqual([2, 5]);
      // A second queued request with DIFFERENT claims keeps first-wins but
      // is never silent: the conflict record names the folded claims.
      const conflicting = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'http-claims', by: 'minion', claimed_fixed_priors: [7],
      }, TOKEN);
      expect(conflicting.status).toBe(202);
      const conflict = h.ledger.latestJobEvent('http-claims', 'job.review-handoff-conflict')?.payload as
        { folded?: { claimedFixedPriors?: unknown } } | undefined;
      expect(conflict?.folded?.claimedFixedPriors).toEqual([7]);
      expect(queued?.input?.claimedFixedPriors).toEqual([2, 5]);
      // A malformed list is refused at the boundary, never silently dropped.
      const invalid = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'http-claims', by: 'minion', claimed_fixed_priors: ['nope'],
      }, TOKEN);
      expect(invalid.status).not.toBe(202);
    } finally {
      release();
      await h.close();
    }
  });

  it('records the PR link and kicks a review wave', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-review');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-review',
          repo_path: repo.path,
          title: 'reviewable',
          briefing: 'ship it',
        },
        TOKEN,
      );
      const pr = await call(h.port, 'POST', '/api/dispatch/pr', { job_id: 'http-review', url: PR_URL }, TOKEN);
      expect(pr.status).toBe(200);
      expect(field<string>(pr.json, 'prUrl')).toBe(PR_URL);
      const review = await call(h.port, 'POST', '/api/dispatch/review', { job_id: 'http-review' }, TOKEN);
      if (review.status !== 202) throw new Error(`review failed: ${JSON.stringify(review)}`);
      expect(review.status).toBe(202);
      expect(field<string>(review.json, 'round_id')).toBe('http-review-r1');
      expect(field<string[]>(review.json, 'lenses')).toHaveLength(9);
      const deadline = Date.now() + 5_000;
      while (h.ledger.getRound('http-review-r1')?.verdict !== 'approved' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(h.ledger.getRound('http-review-r1')?.verdict).toBe('approved');
    } finally {
      await h.close();
    }
  });


  it('accepts explicit no_spec=true as eight lenses and rejects non-boolean no_spec', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-no-spec');
    cleanupRepos.push(repo);
    try {
      const dispatched = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'http-no-spec', repo_path: repo.path, title: 'no spec', briefing: 'ordinary briefing',
      }, TOKEN);
      expect(dispatched.status).toBe(202);
      const invalid = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'http-no-spec', no_spec: 'true',
      }, TOKEN);
      expect(invalid.status).toBe(400);
      expect(field<string>(invalid.json, 'detail')).toContain('no_spec must be a boolean');
      expect(h.ledger.listRounds('http-no-spec')).toHaveLength(0);

      const review = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'http-no-spec', no_spec: true,
      }, TOKEN);
      expect(review.status).toBe(202);
      expect(field<string[]>(review.json, 'lenses')).toEqual([
        'blind', 'edge', 'security', 'architecture', 'codebase', 'tests', 'performance', 'operations',
      ]);
    } finally {
      await h.close();
    }
  });

  it('rejects traversal and overlong job ids while accepting the 128-character boundary', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-safe-job-id');
    cleanupRepos.push(repo);
    try {
      for (const jobId of ['../escape', 'a'.repeat(129)]) {
        const response = await call(h.port, 'POST', '/api/dispatch', {
          job_id: jobId, repo_path: repo.path, title: 'unsafe id', briefing: 'must reject before lane creation',
        }, TOKEN);
        expect(response.status).toBe(400);
        expect(field<string>(response.json, 'detail')).toContain('safe 128-character record identifier');
        expect(h.ledger.getJob(jobId)).toBeNull();
      }
      const boundary = 'a'.repeat(128);
      const accepted = await call(h.port, 'POST', '/api/dispatch', {
        job_id: boundary, repo_path: repo.path, title: 'boundary id', briefing: 'accepted exact limit',
      }, TOKEN);
      expect(accepted.status).toBe(202);
      expect(field<string>(accepted.json, 'job_id')).toBe(boundary);
    } finally {
      await h.close();
    }
  });

  it('rejects a ledger-safe uppercase job id before creating GC dispatch state or a lane', async () => {
    const h = await boot();
    try {
      const response = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'ABC-123', repo_path: '/fixture', title: 'uppercase', briefing: 'must reject before effects',
      }, TOKEN);
      expect(response.status).toBe(400);
      expect(field<string>(response.json, 'detail')).toContain('safe lowercase job id');
      expect(h.ledger.getJob('ABC-123')).toBeNull();
      expect(h.ledger.listEvents().filter((event) => event.jobId === 'ABC-123')).toEqual([]);
      expect(h.worktrees.listWorktrees()).toEqual([]);
      expect(h.spawns).toEqual([]);
    } finally { await h.close(); }
  });

  it('validates request bodies loudly (400, never a silent lane)', async () => {
    const h = await boot();
    try {
      const bad = await call(h.port, 'POST', '/api/dispatch', { job_id: 'x' }, TOKEN);
      expect(bad.status).toBe(400);
      expect(field<string>(bad.json, 'error')).toBe('bad_request');
      // Optional-field idiom (G2 ruling 2026-09-29): absent, null, blank,
      // or mistyped display_name means "no authored name" — accepted, and
      // the job carries no display name. A too-long name is a hard 400.
      let seq = 0;
      for (const display_name of [undefined, null, '', '  ', 42]) {
        const accepted = await call(h.port, 'POST', '/api/dispatch', {
          job_id: `unnamed-${(seq += 1)}`, repo_path: '/fixture', title: 'T', briefing: 'B',
          ...(display_name !== undefined ? { display_name } : {}),
        }, TOKEN);
        expect(accepted.status).toBe(202);
        expect(h.ledger.getJob(`unnamed-${seq}`)?.displayName).toBeNull();
      }
      const oversized = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'name-too-long', repo_path: '/fixture', title: 'T', briefing: 'B', display_name: 'x'.repeat(101),
      }, TOKEN);
      expect(oversized.status).toBe(400);
      expect(h.ledger.getJob('name-too-long')).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('caps the trimmed authored-name value consistently at the HTTP and ledger boundaries', async () => {
    const h = await boot();
    try {
      for (const [jobId, displayName] of [
        ['name-at-cap', 'x'.repeat(100)],
        ['name-padded-cap', `  ${'x'.repeat(100)}  `],
      ]) {
        const accepted = await call(h.port, 'POST', '/api/dispatch', {
          job_id: jobId, repo_path: '/fixture', title: 'Full title', briefing: 'B', display_name: displayName,
        }, TOKEN);
        expect(accepted.status).toBe(202);
        expect(h.ledger.getJob(jobId!)?.displayName).toBe('x'.repeat(100));
      }
      const oversized = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'name-padded-over-cap', repo_path: '/fixture', title: 'T', briefing: 'B',
        display_name: ` ${'x'.repeat(101)} `,
      }, TOKEN);
      expect(oversized.status).toBe(400);
      expect(h.ledger.getJob('name-padded-over-cap')).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('routes a failed pre-flight to the bmad-review fallback gate over HTTP', async () => {
    const skillDir = mkdtempSync(join(tmpdir(), 'bmad-review-skill-'));
    cleanupDirs.push(skillDir);
    const skillFile = join(skillDir, 'SKILL.md');
    writeFileSync(skillFile, '---\nname: bmad-review\n---\ninstalled', 'utf8');
    const h = await boot({
      reviewPreflight: async () => ({
        ok: false,
        failures: [{
          leg: 'review-policy',
          detail: 'the Perkins review gate is disabled in config',
          remediation: 'Enable the Perkins review gate in config: set [review] enabled = true in the instance config.',
        }],
      }),
      fallbackGate: {
        skillPath: skillFile,
        runFallbackReview: async () => [],
        fixDirectiveSink: async () => ({ delivered: true }),
      },
    });
    const repo = makeFixtureRepo('fixture-http-fallback');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'http-fallback', repo_path: repo.path, title: 'fallback', briefing: 'gate me',
      }, TOKEN);
      // Let the minion's briefing turn settle, then register the PR: the
      // digest's review-overdue state is PR-registered + no round.
      const deliverDeadline = Date.now() + 5_000;
      while (h.ledger.latestJobEvent('http-fallback', 'job.delivered') === null && Date.now() < deliverDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(h.ledger.latestJobEvent('http-fallback', 'job.delivered')).not.toBeNull();
      await call(h.port, 'POST', '/api/dispatch/pr', { job_id: 'http-fallback', url: PR_URL }, TOKEN);
      const digestOf = () =>
        computeSilasDigest({
          ledger: h.ledger,
          blockersForRound: async () => ({ blockers: [], note: null }),
          config: DEFAULT_SILAS_CONFIG,
          trigger: 'sweep',
        });
      expect((await digestOf()).prWithoutReview.map((row) => row.jobId)).toEqual(['http-fallback']);

      const review = await call(h.port, 'POST', '/api/dispatch/review', { job_id: 'http-fallback' }, TOKEN);
      expect(review.status).toBe(202);
      expect(field<string>(review.json, 'route')).toBe('bmad-review-fallback');
      const legs = (review.json as { failed_legs: Array<{ leg: string; remediation: string }> }).failed_legs;
      expect(legs).toHaveLength(1);
      expect(legs[0]?.leg).toBe('review-policy');
      expect(legs[0]?.remediation).toContain('[review] enabled = true');
      expect(field<boolean>(review.json, 'skill_installed')).toBe(true);
      const deadline = Date.now() + 5_000;
      while (
        !h.ledger.listEvents({ limit: 50 }).some((event) =>
          event.kind === 'job.fallback-review' &&
          event.jobId === 'http-fallback' &&
          (event.payload as { phase?: string }).phase === 'pass')
        && Date.now() < deadline
      ) await new Promise((resolve) => setTimeout(resolve, 20));
      const passEvent = h.ledger.listEvents({ limit: 50 }).find((event) =>
        event.kind === 'job.fallback-review' &&
        (event.payload as { phase?: string }).phase === 'pass');
      expect(passEvent).not.toBeNull();
      expect((passEvent!.payload as { clearToMerge?: boolean }).clearToMerge).toBe(true);
      expect(h.ledger.listRounds('http-fallback')).toHaveLength(0);
      // With the gate engaged (no round, job still working), the digest
      // retires the review-overdue row instead of re-triggering every sweep.
      expect((await digestOf()).prWithoutReview).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('keeps the Perkins route annotated when the pre-flight passes', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-perkins-route');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'http-route-perkins', repo_path: repo.path, title: 'perkins route', briefing: 'gate me',
      }, TOKEN);
      const review = await call(h.port, 'POST', '/api/dispatch/review', { job_id: 'http-route-perkins' }, TOKEN);
      expect(review.status).toBe(202);
      expect(field<string>(review.json, 'route')).toBe('perkins');
      expect(field<string>(review.json, 'round_id')).toBe('http-route-perkins-r1');
    } finally {
      await h.close();
    }
  });

  it('GET /api/silas/digest: read-only, authenticated, 503 unhosted or unwired, 500 on compute failure (issue #217)', async () => {
    const unhosted = await boot({ silasOps: false });
    try {
      const res = await call(unhosted.port, 'GET', '/api/silas/digest', undefined, TOKEN);
      expect(res.status).toBe(503);
      expect(field<string>(res.json, 'error')).toBe('silas_ops_not_hosted');
    } finally {
      await unhosted.close();
    }
    const unwired = await boot();
    try {
      const res = await call(unwired.port, 'GET', '/api/silas/digest', undefined, TOKEN);
      expect(res.status).toBe(503);
      expect(field<string>(res.json, 'error')).toBe('silas_digest_not_hosted');
    } finally {
      await unwired.close();
    }
    let computeCalls = 0;
    const h = await boot({
      silasDigest: async () => {
        computeCalls += 1;
        return {
          computedAt: '2026-10-05T00:00:00.000Z',
          trigger: 'api',
          deliveredWithoutPr: [{ jobId: 'job-api', repo: 'fixture-app', branch: null, lanePath: null, minionSessionFile: null, deliveredAt: null, abortedRounds: 0 }],
          prWithoutReview: [],
          verdictsAwaitingDirective: [],
          stalledWorking: [],
          minionErrors: [],
          verificationFailures: [],
          verificationWaits: [],
          providerRecoveryPending: [],
          conflictingPrs: [],
          releaseEligible: [], revisionContinuations: [], verificationsOwed: [], currentInspections: [],
        };
      },
    });
    try {
      const anon = await call(h.port, 'GET', '/api/silas/digest');
      expect(anon.status).toBe(401);
      const wrong = await call(h.port, 'GET', '/api/silas/digest', undefined, 'nope');
      expect(wrong.status).toBe(401);
      const res = await call(h.port, 'GET', '/api/silas/digest', undefined, TOKEN);
      expect(res.status).toBe(200);
      expect(computeCalls).toBe(1);
      const digest = res.json as Record<string, unknown>;
      expect(digest['trigger']).toBe('api');
      expect((digest['deliveredWithoutPr'] as { jobId: string }[])[0]?.jobId).toBe('job-api');
    } finally {
      await h.close();
    }
    const failing = await boot({
      silasDigest: async () => {
        throw new Error('ledger locked');
      },
    });
    try {
      const res = await call(failing.port, 'GET', '/api/silas/digest', undefined, TOKEN);
      expect(res.status).toBe(500);
      expect(field<string>(res.json, 'error')).toBe('digest_failed');
    } finally {
      await failing.close();
    }
  });

  it('silas ops surface: 401 unauthenticated, 503 when not hosted', async () => {
    const unhosted = await boot({ silasOps: false });
    try {
      const res = await call(unhosted.port, 'POST', '/api/silas/escalate', { title: 'x' }, TOKEN);
      expect(res.status).toBe(503);
      expect(field<string>(res.json, 'error')).toBe('silas_ops_not_hosted');
      const rebrief = await call(unhosted.port, 'POST', '/api/silas/rebrief', { job_id: 'x', note: 'y' }, TOKEN);
      expect(rebrief.status).toBe(503);
    } finally {
      await unhosted.close();
    }
    const h = await boot();
    try {
      const anon = await call(h.port, 'POST', '/api/silas/escalate', { title: 'x' });
      expect(anon.status).toBe(401);
      const wrong = await call(h.port, 'POST', '/api/silas/directive', { job_id: 'x', directive: 'y' }, 'nope');
      expect(wrong.status).toBe(401);
      const rebriefAnon = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: 'x', note: 'y' });
      expect(rebriefAnon.status).toBe(401);
    } finally {
      await h.close();
    }
  });

  it('by=silas on the pr/review endpoints records silas attribution events', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-silas-by');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'by-silas-job', repo_path: repo.path, title: 'attribution', briefing: 'b',
      }, TOKEN);
      await waitForDelivery(h, 'by-silas-job');
      const pr = await call(h.port, 'POST', '/api/dispatch/pr', {
        job_id: 'by-silas-job', url: PR_URL, by: 'silas',
      }, TOKEN);
      expect(pr.status).toBe(200);
      const review = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'by-silas-job', by: 'silas',
      }, TOKEN);
      expect(review.status).toBe(202);
      const kinds = h.ledger.listJobEvents('by-silas-job').map((event) => event.kind);
      expect(kinds).toContain('silas.pr-registered');
      expect(kinds).toContain('silas.review-triggered');
      const reviewEvent = h.ledger.listJobEvents('by-silas-job').find((event) => event.kind === 'silas.review-triggered');
      expect((reviewEvent?.payload as { route?: string }).route).toBe('perkins');
    } finally {
      await h.close();
    }
  });

  it('the two new autopilot rules are accepted and persist their durable attribution (issue #243 R2-M6)', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-silas-rules');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'silas-rule-job', repo_path: repo.path, title: 'rules', briefing: 'b',
      }, TOKEN);
      await waitForDelivery(h, 'silas-rule-job');
      const pr = await call(h.port, 'POST', '/api/dispatch/pr', {
        job_id: 'silas-rule-job', url: PR_URL, by: 'silas', rule_id: 'delivered-pr-register',
      }, TOKEN);
      expect(pr.status).toBe(200);
      const review = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'silas-rule-job', by: 'silas', rule_id: 'pr-review-trigger',
      }, TOKEN);
      expect(review.status).toBe(202);
      expect(h.ledger.latestJobEvent('silas-rule-job', 'silas.pr-registered')?.payload).toMatchObject({
        url: PR_URL,
        rule_id: 'delivered-pr-register',
      });
      expect(h.ledger.latestJobEvent('silas-rule-job', 'silas.review-triggered')?.payload).toMatchObject({
        route: 'perkins',
        rule_id: 'pr-review-trigger',
      });
    } finally {
      await h.close();
    }
  });

  it('without by, the pr/review endpoints record no silas attribution events', async () => {
    // One scenario per case: the combined form ran two complete review
    // setups under one inherited 30s default and overran it under
    // co-tenant load. This arm proves the absence on a fully processed
    // request (PR 200, review 202), never on a silently failed call.
    const h = await boot();
    const repo = makeFixtureRepo('fixture-silas-none');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'by-none-job', repo_path: repo.path, title: 'plain', briefing: 'b',
      }, TOKEN);
      await waitForDelivery(h, 'by-none-job');
      const pr = await call(h.port, 'POST', '/api/dispatch/pr', { job_id: 'by-none-job', url: PR_URL }, TOKEN);
      expect(pr.status).toBe(200);
      const review = await call(h.port, 'POST', '/api/dispatch/review', { job_id: 'by-none-job' }, TOKEN);
      expect(review.status).toBe(202);
      const plainKinds = h.ledger.listJobEvents('by-none-job').map((event) => event.kind);
      expect(plainKinds).not.toContain('silas.pr-registered');
      expect(plainKinds).not.toContain('silas.review-triggered');
    } finally {
      await h.close();
    }
  });

  it('holds a Silas same-head service-restart re-arm when the old review owner has no cessation proof', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-clean-abort');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: 'clean-abort', repo_path: repo.path, title: 'clean', briefing: 'b' }, TOKEN);
      const deadline = Date.now() + 10_000;
      while (h.ledger.latestJobEvent('clean-abort', 'job.delivered') === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(h.ledger.latestJobEvent('clean-abort', 'job.delivered')).not.toBeNull();
      expect((await call(h.port, 'POST', '/api/dispatch/pr', { job_id: 'clean-abort', url: PR_URL }, TOKEN)).status).toBe(200);
      const lane = h.worktrees.listWorktrees({ jobId: 'clean-abort' }).find((row) => row.kind === 'job')!;
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: lane.path, encoding: 'utf8' }).trim();
      expect(h.ledger.latestJobEvent('clean-abort', 'job.delivered')?.payload).toMatchObject({ sha, source: 'dispatch' });
      const round = h.ledger.addRound({ jobId: 'clean-abort', targetRef: sha, lenses: ['blind'] });
      h.ledger.setRoundStatus(round.id, 'aborted');
      const body = { job_id: 'clean-abort', by: 'silas', rule_id: 'clean-abort-service-restart', source_round_id: round.id };
      expect((await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN)).status).toBe(400);
      h.ledger.appendCustomEvent({ kind: 'round.perkins-incomplete', jobId: 'clean-abort', roundId: round.id, payload: { reason: 'cancelled' } });
      expect((await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN)).status).toBe(400);
      h.ledger.appendCustomEvent({ kind: 'round.perkins-incomplete', jobId: 'clean-abort', roundId: round.id, payload: { reason: 'service_restart' } });
      h.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'clean-abort', payload: { sha: 'new-unreviewed-head' } });
      expect((await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN)).status).toBe(400);
      h.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'clean-abort', payload: { sha } });
      expect((await call(h.port, 'POST', '/api/dispatch/review', { ...body, force: true }, TOKEN)).status).toBe(400);
      expect((await call(h.port, 'POST', '/api/dispatch/review', { ...body, by: 'gru' }, TOKEN)).status).toBe(400);
      const digest = await computeSilasDigest({ ledger: h.ledger, blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG, trigger: 'sweep' });
      expect(digest.prWithoutReview).toMatchObject([{ jobId: 'clean-abort', cleanAbort: { roundId: round.id } }]);
      const review = await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      expect(review).toMatchObject({ status: 400, json: { error: 'bad_request',
        detail: expect.stringMatching(/no trusted no-spawn proof or owner marker; ownership is unknown/) } });
      expect(h.ledger.latestJobEvent('clean-abort', 'silas.review-triggered')).toBeNull();
      expect(h.ledger.listRounds('clean-abort')).toHaveLength(1);
      // A later historical-only delivery naming another head is no candidate: the
      // re-arm is still judged against the reviewed candidate's head (#363 S06-2-02).
      // It passes that check and meets the lane's own fence — the historical
      // delivery owes a current inspection, so review stays busy — never a
      // changed-head refusal.
      h.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'clean-abort', payload: { sha: 'b'.repeat(40), work_revision: 0, candidate_delivery_proven: false } });
      const fenced = await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      expect(fenced.status).toBe(409);
      expect(fenced.json).toMatchObject({ error: 'branch_busy' });
      expect(JSON.stringify(fenced.json)).not.toMatch(/unchanged delivered head/u);
    } finally { await h.close(); }
  }, 90_000);

  it('refuses a clean-abort re-arm while a recorded delivery stays unbound (formal GitHub)', async () => {
    // Native correction cycle amendment #1: the automatic same-head re-arm
    // must refuse while a durable publication attempt holds an unresolved
    // rebind — the provider write may already exist for this head.
    const h = await boot();
    const repo = makeFixtureRepo('fixture-clean-abort-held');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const { sha, roundId } = await prepareCleanAbort(h, repo, 'clean-abort-held');
      const body = {
        job_id: 'clean-abort-held', by: 'silas',
        rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      };
      // The pre-upgrade failure shape: a recorded delivery with NO durable
      // publication intent whose re-binding failed at restart.
      h.ledger.appendCustomEvent({
        kind: 'round.posted', jobId: 'clean-abort-held', roundId,
        payload: {
          verdict: 'approved', canonicalVerdict: 'READY TO MERGE', url: PR_URL, host: new URL(PR_URL).host,
          targetSha: sha, baseSha: 'b'.repeat(40),
          publicationFile: '/tmp/held/perkins-report.publication.md', publicationSha256: 'a'.repeat(64),
          // Historical COMMENT-era record: no reviewEvent, COMMENTED receipt.
          receipt: {
            reviewId: '9001', actor: 'gru-bot', event: 'COMMENTED', commitId: sha,
            headSha: sha, baseSha: 'b'.repeat(40), bodySha256: 'a'.repeat(64),
          },
          reconciled: false,
        },
      });
      h.ledger.appendCustomEvent({
        kind: PUBLICATION_REBIND_UNRESOLVED_EVENT, jobId: 'clean-abort-held', roundId,
        payload: { targetSha: sha, reviewId: '9001', detail: 'recorded delivery could not be re-bound' },
      });
      const refused = await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      expect(refused).toMatchObject({
        status: 400,
        json: { error: 'bad_request', detail: expect.stringMatching(/could not be re-bound|reconcile it before re-arming/u) },
      });
      expect(h.ledger.latestJobEvent('clean-abort-held', 'silas.review-triggered')).toBeNull();
      expect(h.ledger.listRounds('clean-abort-held')).toHaveLength(1);
    } finally { await h.close(); }
  }, 90_000);

  it('refuses a clean-abort re-arm for an already-aborted round with a recorded historical delivery (revision 3)', async () => {
    // Amendment #3 (j-1717): the mechanical dispatch admission must refuse
    // an already-terminal historical delivery with no intent and no marker.
    const h = await boot();
    const repo = makeFixtureRepo('fixture-clean-abort-historical');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const { sha, roundId } = await prepareCleanAbort(h, repo, 'clean-abort-historical');
      h.ledger.appendCustomEvent({ kind: 'round.posted', jobId: 'clean-abort-historical', roundId, payload: {
        verdict: 'approved', canonicalVerdict: 'READY TO MERGE', url: PR_URL, host: new URL(PR_URL).host,
        targetSha: sha, baseSha: 'b'.repeat(40),
        publicationFile: '/tmp/historical/perkins-report.publication.md', publicationSha256: 'a'.repeat(64),
        receipt: {
          reviewId: '9002', actor: 'gru-bot', event: 'COMMENTED', commitId: sha,
          headSha: sha, baseSha: 'b'.repeat(40), bodySha256: 'a'.repeat(64),
        },
        reconciled: false,
      } });
      const refused = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'clean-abort-historical', by: 'silas', rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      }, TOKEN);
      expect(refused).toMatchObject({
        status: 400,
        json: { error: 'bad_request', detail: expect.stringMatching(/was never credited|reconcile it before re-arming/u) },
      });
      expect(h.ledger.latestJobEvent('clean-abort-historical', 'silas.review-triggered')).toBeNull();
      expect(h.ledger.listRounds('clean-abort-historical')).toHaveLength(1);
    } finally { await h.close(); }
  }, 90_000);

  it('refuses a clean-abort re-arm while a durable publication attempt has no conclusive outcome (native R2)', async () => {
    // Shared consequence of the native R2 false-absence findings: a held
    // recovery leaves the attempt unresolved, and the mechanical admission
    // must refuse rather than start a second same-head publication.
    const h = await boot();
    const repo = makeFixtureRepo('fixture-clean-abort-r2-attempt');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const { sha, roundId } = await prepareCleanAbort(h, repo, 'clean-abort-r2-attempt');
      h.ledger.appendCustomEvent({ kind: PUBLICATION_ATTEMPT_EVENT, jobId: 'clean-abort-r2-attempt', roundId, payload: {
        verdict: 'approved', canonicalVerdict: 'READY TO MERGE', url: PR_URL, host: new URL(PR_URL).host,
        targetSha: sha, baseSha: 'b'.repeat(40),
        publicationFile: '/tmp/r2/perkins-report.publication.md', publicationSha256: 'a'.repeat(64),
        reviewEvent: 'APPROVE',
      } });
      const refused = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'clean-abort-r2-attempt', by: 'silas', rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      }, TOKEN);
      expect(refused).toMatchObject({
        status: 400,
        json: { error: 'bad_request', detail: expect.stringMatching(/reconcile it before re-arming|publication attempt/u) },
      });
      expect(h.ledger.latestJobEvent('clean-abort-r2-attempt', 'silas.review-triggered')).toBeNull();
      expect(h.ledger.listRounds('clean-abort-r2-attempt')).toHaveLength(1);
    } finally { await h.close(); }
  }, 90_000);

  it('refuses a clean-abort re-arm for an uncredited receipt without its publication attempt', async () => {
    const h = await boot();
    try {
      let failedFixtureRoot: string | undefined;
      expect(() => makeFixtureRepo('fixture-init-failure-cleanup', (step, tempDir) => {
        if (step === 'git-init') {
          failedFixtureRoot = tempDir;
          throw new Error('controlled fixture initialization failure');
        }
      })).toThrow('controlled fixture initialization failure');
      expect(failedFixtureRoot).toBeDefined();
      if (failedFixtureRoot === undefined) throw new Error('fixture initialization probe did not expose its temp root');
      expect(existsSync(failedFixtureRoot)).toBe(false);

      const initializationError = new Error('controlled initialization error');
      const cleanupError = new Error('controlled cleanup error');
      let aggregateFixtureRoot: string | undefined;
      let cleanupCallbackRoot: string | undefined;
      try {
        let observedError: unknown;
        try {
          makeFixtureRepo('fixture-init-cleanup-aggregate', (step, tempDir) => {
            if (step === 'tempdir') aggregateFixtureRoot = tempDir;
            if (step === 'git-init') throw initializationError;
          }, (tempDir) => {
            cleanupCallbackRoot = tempDir;
            throw cleanupError;
          });
        } catch (error) {
          observedError = error;
        }
        expect(observedError).toBeInstanceOf(AggregateError);
        if (!(observedError instanceof AggregateError)) throw new Error('fixture cleanup failure did not aggregate');
        expect(observedError.errors).toHaveLength(2);
        expect(observedError.errors[0]).toBe(initializationError);
        expect(observedError.errors[1]).toBe(cleanupError);
        expect(cleanupCallbackRoot).toBe(aggregateFixtureRoot);
      } finally {
        if (aggregateFixtureRoot !== undefined) rmSync(aggregateFixtureRoot, { recursive: true, force: true });
      }
      if (aggregateFixtureRoot === undefined) throw new Error('aggregate cleanup probe did not expose its temp root');
      expect(existsSync(aggregateFixtureRoot)).toBe(false);

      const repo = makeFixtureRepo('fixture-clean-abort-receipt-only');
      cleanupRepos.push(repo);
      attachBareOrigin(repo);
      const jobId = 'clean-abort-receipt-only';
      const { sha, roundId } = await prepareCleanAbort(h, repo, jobId);
      const publicationSha256 = 'c'.repeat(64);
      h.ledger.appendCustomEvent({
        kind: PUBLICATION_RECEIPT_EVENT, jobId, roundId,
        payload: {
          verdict: 'approved', canonicalVerdict: 'READY TO MERGE', url: PR_URL, host: new URL(PR_URL).host,
          targetSha: sha, baseSha: 'b'.repeat(40),
          publicationFile: '/tmp/receipt-only/perkins-report.publication.md', publicationSha256,
          reviewEvent: 'APPROVE',
          receipt: {
            reviewId: '9003', actor: 'gru-bot', event: 'APPROVED', commitId: sha,
            headSha: sha, baseSha: 'b'.repeat(40), bodySha256: publicationSha256,
          },
          credited: false, reason: 'finality checks remain unresolved',
        },
      });
      h.ledger.appendCustomEvent({
        kind: PUBLICATION_ABSENT_EVENT, jobId, roundId,
        payload: { targetSha: sha, publicationSha256, detail: 'contradictory later absence without an attempt' },
      });
      expect(h.ledger.latestRoundEvent(roundId, PUBLICATION_ATTEMPT_EVENT)).toBeNull();
      expect(h.ledger.latestRoundEvent(roundId, PUBLICATION_ABSENT_EVENT)).not.toBeNull();
      const refused = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: jobId, by: 'silas', rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      }, TOKEN);
      expect(refused).toMatchObject({
        status: 400,
        json: { error: 'bad_request', detail: expect.stringMatching(/uncredited provider receipt.*9003/u) },
      });
      expect(field<string>(refused.json, 'detail')).toContain(`frozen head ${sha}`);
      expect(h.ledger.latestJobEvent(jobId, 'silas.review-triggered')).toBeNull();
      expect(h.ledger.listRounds(jobId)).toHaveLength(1);
    } finally { await h.close(); }
  }, 90_000);

  it('refuses a clean-abort re-arm for the held native-R5 recovery state (native R5)', async () => {
    // Native R5 F1/F2: a held App/gh reconciliation (an omitted-body or
    // foreign-actor review that could not certify absence) leaves exactly
    // this state — a durable attempt with its prepared posting identity
    // bound and NO absence certificate. The authenticated dispatch
    // admission must refuse the same-head re-arm rather than start a
    // second publication.
    const h = await boot();
    const repo = makeFixtureRepo('fixture-clean-abort-r5-held');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const { sha, roundId } = await prepareCleanAbort(h, repo, 'clean-abort-r5-held');
      h.ledger.appendCustomEvent({ kind: PUBLICATION_ATTEMPT_EVENT, jobId: 'clean-abort-r5-held', roundId, payload: {
        verdict: 'approved', canonicalVerdict: 'READY TO MERGE', url: PR_URL, host: new URL(PR_URL).host,
        targetSha: sha, baseSha: 'b'.repeat(40),
        publicationFile: '/tmp/r5/perkins-report.publication.md', publicationSha256: 'a'.repeat(64),
        reviewEvent: 'APPROVE',
      } });
      h.ledger.appendCustomEvent({ kind: PUBLICATION_IDENTITY_EVENT, jobId: 'clean-abort-r5-held', roundId, payload: {
        actor: 'gru-bot', host: new URL(PR_URL).host, targetSha: sha,
      } });
      const refused = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: 'clean-abort-r5-held', by: 'silas', rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      }, TOKEN);
      expect(refused).toMatchObject({
        status: 400,
        json: { error: 'bad_request', detail: expect.stringMatching(/reconcile it before re-arming|publication attempt/u) },
      });
      expect(h.ledger.latestJobEvent('clean-abort-r5-held', 'silas.review-triggered')).toBeNull();
      expect(h.ledger.listRounds('clean-abort-r5-held')).toHaveLength(1);
    } finally { await h.close(); }
  }, 90_000);

  it('keeps a foreign DISMISSED review unresolved through real recovery, digest, and dispatch admission (native R6 F1)', async () => {
    const ghRoot = mkdtempSync(join(tmpdir(), 'dispatch-r6-gh-'));
    cleanupDirs.push(ghRoot);
    const providerReviewPath = join(ghRoot, 'provider-review.json');
    const callLogPath = join(ghRoot, 'calls.jsonl');
    const binary = join(ghRoot, 'gh-double.mjs');
    const poster = new GhPrPoster(binary);
    const h = await boot({ poster });
    const repo = makeFixtureRepo('fixture-clean-abort-r6-dismissed');
    cleanupRepos.push(repo);
    const githubPrUrl = 'https://github.com/acme/fixture/pull/77';
    try {
      // Delivery pushes remain wholly local while repoRemote sees the exact
      // GitHub identity the deterministic gh double serves.
      const localPushOrigin = attachBareOrigin(repo);
      repo.git(['remote', 'set-url', 'origin', 'https://github.com/acme/fixture.git']);
      repo.git(['remote', 'set-url', '--push', 'origin', localPushOrigin]);
      const jobId = 'clean-abort-r6-dismissed';
      expect((await call(h.port, 'POST', '/api/dispatch', {
        job_id: jobId, repo_path: repo.path, title: jobId, briefing: 'b',
      }, TOKEN)).status).toBe(202);
      await waitForDelivery(h, jobId);
      expect((await call(h.port, 'POST', '/api/dispatch/pr', { job_id: jobId, url: githubPrUrl }, TOKEN)).status).toBe(200);
      const delivered = h.ledger.latestJobEvent(jobId, 'job.delivered');
      const targetSha = (delivered?.payload as { sha?: unknown } | undefined)?.sha;
      expect(typeof targetSha).toBe('string');
      const frozenHead = targetSha as string;
      expect(delivered?.payload).toMatchObject({ sha: frozenHead, source: 'dispatch' });

      const round = h.ledger.addRound({ jobId, targetRef: frozenHead, lenses: ['blind'] });
      h.ledger.setRoundStatus(round.id, 'live');
      await h.worktrees.createReviewWorktree({ repoPath: repo.path, roundId: round.id, ref: frozenHead, jobId });
      expect(h.ledger.listRoundSpecialistStarts(round.id)).toEqual([]); // no writer existed to outlive cessation
      const roundDir = join(h.reviewArtifactRoot, round.id);
      mkdirSync(roundDir, { recursive: true });
      const publicationBody = '# Perkins Code Review\n\n**Verdict: READY TO MERGE**\n';
      const publicationFile = join(roundDir, 'perkins-report.publication.md');
      writeFileSync(publicationFile, publicationBody, 'utf8');
      writeFileSync(join(roundDir, 'manifest.json'), JSON.stringify({ repoPath: repo.path }), 'utf8');
      const publicationSha256 = createHash('sha256').update(publicationBody, 'utf8').digest('hex');
      const attemptPayload = {
        verdict: 'approved', canonicalVerdict: 'READY TO MERGE', url: githubPrUrl, host: 'github.com',
        targetSha: frozenHead, baseSha: '2'.repeat(40), publicationFile, publicationSha256, reviewEvent: 'APPROVE',
      };
      h.ledger.appendCustomEvent({ kind: PUBLICATION_ATTEMPT_EVENT, jobId, roundId: round.id, payload: attemptPayload });

      writeFileSync(binary, String.raw`#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(callLogPath)}, JSON.stringify({ argv, input }) + '\n');
if (argv.includes('--method') && argv.includes('POST')) {
  const posted = JSON.parse(input);
  writeFileSync(${JSON.stringify(providerReviewPath)}, JSON.stringify({ id: 9601, user: { login: 'account-b' }, state: 'APPROVED', commit_id: posted.commit_id, body: posted.body }));
  process.stderr.write('simulated response loss after provider commit');
  process.exit(1);
} else if (argv.some((entry) => entry.includes('/reviews?'))) {
  const review = existsSync(${JSON.stringify(providerReviewPath)}) ? JSON.parse(readFileSync(${JSON.stringify(providerReviewPath)}, 'utf8')) : null;
  process.stdout.write(JSON.stringify(review === null ? [] : [review]));
} else if (argv.includes('user') && !argv.some((entry) => entry.includes('/'))) {
  process.stdout.write('account-a');
} else {
  process.stdout.write(${JSON.stringify(`${frozenHead}\t${'3'.repeat(40)}\n`)});
}
`, 'utf8');
      chmodSync(binary, 0o755);
      await expect(poster.post({
        prUrl: githubPrUrl, host: 'github.com', repoPath: repo.path,
        body: publicationBody, targetSha: frozenHead, baseSha: '2'.repeat(40), reviewEvent: 'APPROVE',
        onPreparedIdentity: (actor) => h.ledger.appendCustomEvent({
          kind: PUBLICATION_IDENTITY_EVENT, jobId, roundId: round.id,
          payload: { actor, host: 'github.com', targetSha: frozenHead },
        }),
      })).rejects.toThrow(/review delivery exited 1/u);
      expect(h.ledger.latestRoundEvent(round.id, PUBLICATION_IDENTITY_EVENT)?.payload)
        .toMatchObject({ actor: 'account-a', host: 'github.com', targetSha: frozenHead });
      const committed = JSON.parse(readFileSync(providerReviewPath, 'utf8')) as {
        id: number; user: { login: string }; state: string; commit_id: string; body: string;
      };
      expect(committed).toMatchObject({ user: { login: 'account-b' }, state: 'APPROVED', commit_id: frozenHead, body: publicationBody });
      // The provider then dismisses that exact same-head/body submission; the
      // state transition does not mean the POST failed to land.
      writeFileSync(providerReviewPath, JSON.stringify({ ...committed, state: 'DISMISSED' }), 'utf8');
      const dismissed = JSON.parse(readFileSync(providerReviewPath, 'utf8')) as typeof committed;
      expect(dismissed).toMatchObject({ user: { login: 'account-b' }, state: 'DISMISSED', commit_id: frozenHead, body: publicationBody });

      // The actual restart recovery runs through the real GhPrPoster as A.
      // The deterministic PR identity probe keeps the frozen head unchanged.
      await h.wave.recoverInterruptedRounds();
      expect(h.ledger.latestRoundEvent(round.id, PUBLICATION_ABSENT_EVENT)).toBeNull();
      expect(pendingPublicationAttempt(h.ledger, round.id)?.kind).toBe('unresolved-attempt');
      expect(h.ledger.getRound(round.id)?.status).toBe('aborted');
      expect(h.ledger.latestRoundEvent(round.id, 'round.perkins-incomplete')?.payload).toMatchObject({ reason: 'service_restart' });
      expect(h.ledger.latestRoundEvent(round.id, 'round.posted')).toBeNull();

      // A clean-abort sibling with the same real delivered-head proof is the
      // positive control: the digest offers it when no publication attempt
      // exists, while the recovered target stays fenced by the unresolved one.
      const controlJobId = 'clean-abort-r6-control';
      h.ledger.addJob({ id: controlJobId, repo: 'fixture', title: 'clean abort control', baseBranch: 'main', briefing: 'review' });
      h.ledger.setJobStatus(controlJobId, 'working');
      h.ledger.setJobStatus(controlJobId, 'delivered');
      h.ledger.setJobPr(controlJobId, githubPrUrl);
      h.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: controlJobId, payload: { sha: frozenHead, source: 'dispatch' } });
      const controlRound = h.ledger.addRound({ jobId: controlJobId, lenses: ['blind'], targetRef: frozenHead });
      h.ledger.abortReviewSetupWithoutSpawn(controlRound.id);
      h.ledger.appendCustomEvent({ kind: 'round.perkins-incomplete', jobId: controlJobId, roundId: controlRound.id, payload: { reason: 'service_restart' } });
      const digest = await computeSilasDigest({
        ledger: h.ledger, blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
      });
      expect(digest.prWithoutReview.find((row) => row.jobId === controlJobId)?.cleanAbort)
        .toEqual({ roundId: controlRound.id, ruleId: 'clean-abort-service-restart' });
      expect(digest.prWithoutReview.some((row) => row.jobId === jobId)).toBe(false);

      const refused = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: jobId, by: 'silas', rule_id: 'clean-abort-service-restart', source_round_id: round.id,
      }, TOKEN);
      expect(refused).toMatchObject({
        status: 400,
        json: { error: 'bad_request', detail: expect.stringMatching(/publication attempt|reconcile it before re-arming/u) },
      });
      expect(h.ledger.latestJobEvent(jobId, 'silas.review-triggered')).toBeNull();
      expect(h.ledger.listRounds(jobId)).toHaveLength(1);
      const calls = readFileSync(callLogPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { argv: string[] });
      expect(calls.filter((entry) => entry.argv.includes('--method') && entry.argv.includes('POST'))).toHaveLength(1);
      expect(calls.some((entry) => entry.argv.some((arg) => arg.includes('/reviews?')))).toBe(true);
    } finally {
      await h.close();
    }
  }, 120_000);

  it('admits the replacement review after a crash between round admission and its owner marker (#466)', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-pre-marker-crash');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const jobId = 'pre-marker-crash';
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: jobId, briefing: 'b' }, TOKEN);
      await waitForDelivery(h, jobId);
      expect((await call(h.port, 'POST', '/api/dispatch/pr', { job_id: jobId, url: PR_URL }, TOKEN)).status).toBe(200);
      // The process that admitted the round dies inside setup: its review
      // lane exists, its owner marker was never written.
      const createReview = h.worktrees.createReviewWorktree.bind(h.worktrees);
      let crash!: () => void;
      const crashed = new Promise<void>((resolveCrash) => { crash = resolveCrash; });
      vi.spyOn(h.worktrees, 'createReviewWorktree').mockImplementationOnce(async (input) => {
        await createReview(input);
        crash();
        return new Promise<never>(() => {});
      });
      const dying = new WaveRunner({
        ledger: h.ledger, worktrees: h.worktrees, reviewArtifactRoot: h.reviewArtifactRoot, prHeadProbe: originHeadProbe(),
        spawner: async () => { throw new Error('the crashed setup never reaches a spawn'); },
        reviewRuntimeIdentity: () => ({ id: 'claude-code', version: 'fixture' }),
      });
      // A setup that settles before the crash point fails with its own cause.
      await Promise.race([crashed, dying.runRound({ jobId }).then(() => { throw new Error('review setup settled before the injected crash'); })]);
      const [round] = h.ledger.listRounds(jobId);
      expect(round?.status).toBe('pending');
      expect(h.ledger.latestRoundEvent(round!.id, 'round.review-owner')).toBeNull();

      // The restarted service never saw that setup; startup recovery proves
      // the never-live round spawned nothing.
      await h.wave.recoverInterruptedRounds();
      expect(h.ledger.getRound(round!.id)?.status).toBe('aborted');
      expect(h.ledger.uniqueRoundNoSpawnReceipt(round!.id)?.payload).toMatchObject({ roundId: round!.id, ownerGeneration: null });
      expect(h.ledger.latestRoundEvent(round!.id, 'round.parent-incident')).toBeNull();
      expect(h.ledger.latestRoundEvent(round!.id, 'round.perkins-incomplete')?.payload).toMatchObject({ reason: 'service_restart' });
      const digest = await computeSilasDigest({ ledger: h.ledger, blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG, trigger: 'sweep' });
      expect(digest.prWithoutReview).toMatchObject([{ jobId, cleanAbort: { roundId: round!.id, ruleId: 'clean-abort-service-restart' } }]);
      const review = await call(h.port, 'POST', '/api/dispatch/review', {
        job_id: jobId, by: 'silas', rule_id: 'clean-abort-service-restart', source_round_id: round!.id,
      }, TOKEN);
      expect(review).toMatchObject({ status: 202, json: { route: 'perkins', source_round_id: round!.id } });
      expect(h.ledger.listRounds(jobId)).toHaveLength(2);
    } finally { await h.close(); }
  }, 90_000);

  it('binds a clean-abort re-arm to the proved delivered head, never a moved live PR head', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-clean-abort-target');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const { lanePath, sha, roundId } = await prepareCleanAbort(h, repo, 'clean-abort-target');
      const body = {
        job_id: 'clean-abort-target', by: 'silas',
        rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      };
      const moved = movePublishedHead(lanePath, 'gru/clean-abort-target');
      expect(moved).not.toBe(sha);

      // An explicit target_ref naming anything but the proved delivered sha
      // is refused before any round or receipt exists.
      const refused = await call(h.port, 'POST', '/api/dispatch/review', { ...body, target_ref: moved }, TOKEN);
      expect(refused.status).toBe(400);
      expect(h.ledger.listRounds('clean-abort-target')).toHaveLength(1);
      expect(h.ledger.latestJobEvent('clean-abort-target', 'silas.review-triggered')).toBeNull();

      // With no target_ref the re-arm freezes the PROVED delivered sha; the
      // moved live head is never silently substituted.
      const review = await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      expect(review).toMatchObject({
        status: 202,
        json: { route: 'perkins', rule_id: 'clean-abort-service-restart', source_round_id: roundId },
      });
      const armed = h.ledger.getRound((review.json as { round_id: string }).round_id);
      expect(armed?.targetRef).toBe(sha);
      expect(armed?.targetRef).not.toBe(moved);
    } finally { await h.close(); }
  }, 90_000);

  it('a clean-abort re-arm that cannot engage the fallback consumes nothing', async () => {
    const missingSkill = join(mkdtempSync(join(tmpdir(), 'bmad-review-missing-')), 'SKILL.md');
    cleanupDirs.push(dirname(missingSkill));
    const h = await boot({
      reviewPreflight: async () => ({
        ok: false,
        failures: [{
          leg: 'review-policy',
          detail: 'the Perkins review gate is disabled in config',
          remediation: 'Enable the Perkins review gate in config: set [review] enabled = true in the instance config.',
        }],
      }),
      fallbackGate: { skillPath: missingSkill, fixDirectiveSink: async () => ({ delivered: true }) },
    });
    const repo = makeFixtureRepo('fixture-clean-abort-unavailable');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const { sha, roundId } = await prepareCleanAbort(h, repo, 'clean-abort-unavailable');
      const body = {
        job_id: 'clean-abort-unavailable', by: 'silas',
        rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      };
      const first = await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      expect(first).toMatchObject({ status: 202, json: { route: 'bmad-review-fallback', skill_installed: false } });
      // No consuming source-round receipt: the trigger kind stays absent and
      // the deferral records why nothing reviewed the unchanged head.
      expect(h.ledger.listJobEvents('clean-abort-unavailable').filter((event) => event.kind === 'silas.review-triggered')).toEqual([]);
      expect(h.ledger.latestJobEvent('clean-abort-unavailable', 'silas.review-deferred')?.payload).toMatchObject({
        reason: 'fallback_unavailable', rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      });
      // The abort stays eligible for the next sweep...
      const digest = await computeSilasDigest({
        ledger: h.ledger, blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
      });
      expect(digest.prWithoutReview).toMatchObject([{
        jobId: 'clean-abort-unavailable', cleanAbort: { roundId, ruleId: 'clean-abort-service-restart' },
      }]);
      // ...and a second re-arm is accepted again, never refused as consumed.
      const second = await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      expect(second).toMatchObject({ status: 202, json: { route: 'bmad-review-fallback', skill_installed: false } });
      expect(h.ledger.getRound(roundId)?.targetRef).toBe(sha);
    } finally { await h.close(); }
  }, 90_000);

  it('a clean-abort re-arm whose fallback blocks before its receipt records a non-consuming deferral', async () => {
    const skillDir = mkdtempSync(join(tmpdir(), 'bmad-review-blocked-'));
    cleanupDirs.push(skillDir);
    const skillFile = join(skillDir, 'SKILL.md');
    writeFileSync(skillFile, '---\nname: bmad-review\n---\ninstalled', 'utf8');
    const h = await boot({
      reviewPreflight: async () => ({
        ok: false,
        failures: [{ leg: 'review-policy', detail: 'disabled', remediation: 'enable review' }],
      }),
      fallbackGate: {
        skillPath: skillFile,
        // Synchronous failure: the gate reaches `blocked` INSIDE
        // requestReview, before the handler can record any receipt.
        runFallbackReview: () => { throw new Error('fallback reviewer exploded'); },
        fixDirectiveSink: async () => ({ delivered: true }),
      },
    });
    const repo = makeFixtureRepo('fixture-clean-abort-blocked');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const { roundId } = await prepareCleanAbort(h, repo, 'clean-abort-blocked');
      const body = {
        job_id: 'clean-abort-blocked', by: 'silas',
        rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      };
      const first = await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      expect(first).toMatchObject({ status: 202, json: { route: 'bmad-review-fallback', skill_installed: true } });
      // The failure belongs to THIS request (post-baseline) even though it
      // landed before the receipt: no trigger, a non-consuming deferral.
      expect(h.ledger.listJobEvents('clean-abort-blocked').filter((event) => event.kind === 'silas.review-triggered')).toEqual([]);
      expect(h.ledger.latestJobEvent('clean-abort-blocked', 'job.fallback-review')?.payload).toMatchObject({ phase: 'blocked' });
      expect(h.ledger.latestJobEvent('clean-abort-blocked', 'silas.review-deferred')?.payload).toMatchObject({
        reason: 'fallback_failed', rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      });
      const digest = await computeSilasDigest({
        ledger: h.ledger, blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
      });
      expect(digest.prWithoutReview).toMatchObject([{
        jobId: 'clean-abort-blocked', cleanAbort: { roundId, ruleId: 'clean-abort-service-restart' },
      }]);
      // A retry is accepted again: nothing consumed the abort.
      expect((await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN)).status).toBe(202);
    } finally { await h.close(); }
  }, 90_000);

  it('an installed fallback records a non-consuming trigger and retires the row only when it passes', async () => {
    const skillDir = mkdtempSync(join(tmpdir(), 'bmad-review-pass-'));
    cleanupDirs.push(skillDir);
    const skillFile = join(skillDir, 'SKILL.md');
    writeFileSync(skillFile, '---\nname: bmad-review\n---\ninstalled', 'utf8');
    const h = await boot({
      reviewPreflight: async () => ({
        ok: false,
        failures: [{ leg: 'review-policy', detail: 'disabled', remediation: 'enable review' }],
      }),
      fallbackGate: { skillPath: skillFile, runFallbackReview: async () => [], fixDirectiveSink: async () => ({ delivered: true }) },
    });
    const repo = makeFixtureRepo('fixture-clean-abort-fallback-pass');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const { roundId } = await prepareCleanAbort(h, repo, 'clean-abort-fallback-pass');
      const body = {
        job_id: 'clean-abort-fallback-pass', by: 'silas',
        rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      };
      const first = await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      expect(first).toMatchObject({ status: 202, json: { route: 'bmad-review-fallback', skill_installed: true } });
      const trigger = h.ledger.latestJobEvent('clean-abort-fallback-pass', 'silas.review-triggered');
      expect(trigger?.payload).toMatchObject({ route: 'bmad-review-fallback' });
      expect((trigger?.payload as { rule_id?: unknown }).rule_id).toBeUndefined();
      const digest = () => computeSilasDigest({
        ledger: h.ledger, blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
      });
      // The live gate answers the state while it runs...
      expect((await digest()).prWithoutReview).toEqual([]);
      const deadline = Date.now() + 5_000;
      const phase = (): unknown => {
        const event = h.ledger.latestJobEvent('clean-abort-fallback-pass', 'job.fallback-review');
        return typeof event?.payload === 'object' && event.payload !== null
          ? (event.payload as { phase?: unknown }).phase : undefined;
      };
      while (phase() !== 'pass' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      expect(phase()).toBe('pass');
      expect((await digest()).prWithoutReview).toEqual([]);
    } finally { await h.close(); }
  }, 90_000);

  it('refuses a clean-abort re-arm whose delivered head moves during the review setup wait', async () => {
    let enterPreflight!: () => void;
    let releasePreflight!: () => void;
    const entered = new Promise<void>((resolve) => { enterPreflight = resolve; });
    const gate = new Promise<void>((resolve) => { releasePreflight = resolve; });
    const h = await boot({
      reviewPreflight: async () => {
        enterPreflight();
        await gate;
        return { ok: true, failures: [] };
      },
    });
    const repo = makeFixtureRepo('fixture-clean-abort-moved-during-setup');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      const { roundId } = await prepareCleanAbort(h, repo, 'clean-abort-moved');
      const body = {
        job_id: 'clean-abort-moved', by: 'silas',
        rule_id: 'clean-abort-service-restart', source_round_id: roundId,
      };
      const pending = call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      await entered;
      // A newer delivery lands while the awaited pre-flight is open: the
      // unchanged-delivered-head precondition no longer holds at the freeze.
      h.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'clean-abort-moved', payload: { sha: 'sha-moved-during-setup' } });
      releasePreflight();
      const refused = await pending;
      expect(refused.status).toBe(400);
      expect(h.ledger.latestJobEvent('clean-abort-moved', 'silas.review-triggered')).toBeNull();
      const rounds = h.ledger.listRounds('clean-abort-moved');
      expect(rounds.some((round) => round.status === 'pending' || round.status === 'live')).toBe(false);
      // The digest now offers the changed-head re-review, not the abort.
      // (The refused setup round remains in history aborted, so priorRounds
      // counts both the source abort and that aborted setup attempt.)
      const digest = await computeSilasDigest({
        ledger: h.ledger, blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
      });
      expect(digest.prWithoutReview).toMatchObject([{ jobId: 'clean-abort-moved', priorRounds: 2 }]);
      expect(digest.prWithoutReview[0]?.cleanAbort).toBeUndefined();
    } finally { releasePreflight(); await h.close(); }
  }, 90_000);

  it('re-arms a proven same-head service_restart_missing_review_lane abort too (#113)', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-clean-abort-lane');
    cleanupRepos.push(repo);
    attachBareOrigin(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: 'clean-abort-lane', repo_path: repo.path, title: 'clean', briefing: 'b' }, TOKEN);
      const deadline = Date.now() + 10_000;
      while (h.ledger.latestJobEvent('clean-abort-lane', 'job.delivered') === null && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(h.ledger.latestJobEvent('clean-abort-lane', 'job.delivered')).not.toBeNull();
      expect((await call(h.port, 'POST', '/api/dispatch/pr', { job_id: 'clean-abort-lane', url: PR_URL }, TOKEN)).status).toBe(200);
      const lane = h.worktrees.listWorktrees({ jobId: 'clean-abort-lane' }).find((row) => row.kind === 'job')!;
      const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: lane.path, encoding: 'utf8' }).trim();
      const round = h.ledger.addRound({ jobId: 'clean-abort-lane', targetRef: sha, lenses: ['blind'] });
      // This fixture models a missing review lane after a proven pre-spawn
      // abort, not a service-restart reason standing in for cessation proof.
      h.ledger.abortReviewSetupWithoutSpawn(round.id);
      const body = { job_id: 'clean-abort-lane', by: 'silas', rule_id: 'clean-abort-service-restart', source_round_id: round.id };
      h.ledger.appendCustomEvent({ kind: 'round.perkins-incomplete', jobId: 'clean-abort-lane', roundId: round.id, payload: { reason: 'service_restart_missing_review_lane' } });
      const review = await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN);
      expect(review).toMatchObject({ status: 202, json: { route: 'perkins', round_id: 'clean-abort-lane-r2',
        rule_id: 'clean-abort-service-restart', source_round_id: round.id } });
      expect(h.ledger.latestJobEvent('clean-abort-lane', 'silas.review-triggered')?.payload).toMatchObject({
        rule_id: 'clean-abort-service-restart', source_round_id: round.id, round_id: 'clean-abort-lane-r2',
      });
      expect((await call(h.port, 'POST', '/api/dispatch/review', body, TOKEN)).status).toBe(400);
    } finally { await h.close(); }
  }, 90_000);

  it('/api/silas/directive routes to the live minion, flips the lane back to working, records the event', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-silas-directive');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'dir-job', repo_path: repo.path, title: 'directive lane', briefing: 'b',
      }, TOKEN);
      // The dispatched minion was the last spawn; simulate its LIVE handle
      // in the registry (the same surface the real RuntimeRegistry provides).
      const minionId = `agent-${h.spawns.length}`;
      h.ledger.registerAgent({ id: minionId, role: 'minion', jobId: 'dir-job' });
      h.liveHandles.set(minionId, {
        role: 'minion',
        id: minionId,
        sessionFile: null,
        capabilities: FAKE_CAPABILITIES,
        prompt: async () => {},
        async steer() {},
        async followUp() {},
        subscribe: () => () => {},
        health: () => ({ state: 'idle' as const, lastActivity: null, sessionFile: null }),
        async dispose() {},
      });
      h.ledger.setJobStatus('dir-job', 'in-review');
      const res = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'dir-job',
        directive: 'Fix the null deref at src/a.ts and re-run the suite.',
        blocker_fingerprint: 'correctness::src/a.ts::null deref',
      }, TOKEN);
      // Accepted ≠ admitted: 202 reports the durable intent; the turn settles
      // on the request record (readback) instead of the HTTP response.
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      expect(field<string>(res.json, 'state')).toBe('dispatching');
      expect((await awaitDirectiveTerminal(h, requestId)).state).toBe('settled');
      const job = h.ledger.getJob('dir-job');
      expect(job?.status).toBe('working');
      expect(job?.note ?? '').toContain('working');
      const event = h.ledger.listJobEvents('dir-job').find((candidate) => candidate.kind === 'silas.directive-sent');
      expect(event).not.toBeNull();
      expect((event?.payload as { blocker_fingerprint?: string }).blocker_fingerprint).toBe('correctness::src/a.ts::null deref');
      // The follow-up delivery signal: the settled directive turn is recorded
      // as a delivery carrying the lane's head (no-op minion → unchanged head),
      // correlated to THIS request so it can only settle this one.
      const lane = h.worktrees.listWorktrees({ jobId: 'dir-job' }).find((candidate) => candidate.kind === 'job');
      const head = execFileSync('git', ['-C', lane!.path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
      const delivered = h.ledger.listJobEvents('dir-job').find((candidate) => candidate.kind === 'job.delivered');
      expect(delivered).not.toBeNull();
      expect(delivered?.payload).toMatchObject({ agentId: minionId, source: 'silas-directive', sha: head, request_id: requestId });
      const readback = h.ledger.getDirective(requestId);
      expect(readback?.deliverySeq).toBe(delivered?.seq);
      expect(readback?.admissionMinion).toBe(minionId);
    } finally {
      await h.close();
    }
  });

  it('/api/silas/directive records admission but NO delivery or phase completion when the turn settles with an in-band error', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-silas-inband-directive');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'inband-dir', repo_path: repo.path, title: 'error lane', briefing: 'b',
      }, TOKEN);
      const minionId = `agent-${h.spawns.length}`;
      h.ledger.registerAgent({ id: minionId, role: 'minion', jobId: 'inband-dir' });
      h.liveHandles.set(minionId, {
        role: 'minion',
        id: minionId,
        sessionFile: null,
        capabilities: FAKE_CAPABILITIES,
        prompt: async () => {}, // resolves — the failure is in-band health
        async steer() {},
        async followUp() {},
        subscribe: () => () => {},
        health: () => ({ state: 'error' as const, lastActivity: null, sessionFile: null, error: 'assistant stopReason error' }),
        async dispose() {},
      });
      h.ledger.setJobStatus('inband-dir', 'in-review');
      const res = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'inband-dir',
        directive: 'fix it',
        completion_handoff: { kind: 'gru-decision', decision: 'never owed by a failed turn' },
      }, TOKEN);
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      // The turn settled with an error: the request is admitted with a
      // durable reconcile note and NEVER records a delivery.
      const deadline = Date.now() + 10_000;
      while ((h.ledger.getDirective(requestId)?.failReason ?? '').indexOf('in-band runtime error') === -1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const readback = h.ledger.getDirective(requestId);
      expect(readback?.state).toBe('admitted');
      expect(readback?.deliverySeq).toBeNull();
      expect(readback?.failReason).toContain('in-band runtime error');
      // The creation dispatch legitimately recorded its own delivery; the
      // failed directive turn must not add a REQUEST-sourced delivery.
      expect(h.ledger.listJobEvents('inband-dir').some((event) =>
        event.kind === 'job.delivered' && (event.payload as { source?: string }).source === 'silas-directive',
      )).toBe(false);
      expect(h.ledger.latestJobEvent('inband-dir', 'job.minion-error')).not.toBeNull();
      // The marked phase stays awaiting — never completed, never published.
      const phase = h.ledger.listPhaseHandoffs({ jobId: 'inband-dir' })[0];
      expect(phase?.state).toBe('awaiting');
      expect(phase?.completionSeq).toBeNull();
      expect(h.ledger.getJob('inband-dir')?.status).toBe('in-review'); // no false working flip
      expect(
        h.ledger.listNotifications({ limit: 200 }).filter((row) => row.kind.includes('phase-handback')),
      ).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  it('/api/silas/directive keeps a superseded post-prompt turn LIVE for reconciliation (never a no-effect failure)', async () => {
    // The pre-prompt interlock is clean; the retry is superseded AFTER the
    // prompt call — admission is UNKNOWN, not a no-effect failure (r5
    // blocker 2).
    let settleCalls = 0;
    const h = await boot({ retrySettlement: async () => (++settleCalls === 1 ? 'none' : 'superseded') });
    const repo = makeFixtureRepo('fixture-silas-directive-settle');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'dir-settle', repo_path: repo.path, title: 'settle lane', briefing: 'b',
      }, TOKEN);
      const minionId = `agent-${h.spawns.length}`;
      h.ledger.registerAgent({ id: minionId, role: 'minion', jobId: 'dir-settle' });
      h.liveHandles.set(minionId, {
        role: 'minion',
        id: minionId,
        sessionFile: null,
        capabilities: FAKE_CAPABILITIES,
        prompt: async () => {},
        async steer() {},
        async followUp() {},
        subscribe: () => () => {},
        health: () => ({ state: 'idle' as const, lastActivity: null, sessionFile: null }),
        async dispose() {},
      });
      h.ledger.setJobStatus('dir-settle', 'in-review');
      const res = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'dir-settle',
        directive: 'Fix the retry settlement path.',
      }, TOKEN);
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      // The reconcile note lands; the request stays dispatching (live).
      const deadline = Date.now() + 10_000;
      while (!(h.ledger.getDirective(requestId)?.failReason ?? '').includes('superseded') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const readback = h.ledger.getDirective(requestId);
      expect(readback?.state).toBe('admitted');
      expect(readback?.failReason).toContain('superseded');
      expect(readback?.failReason).toContain('superseded');
      // The single-writer guard holds: a different request id is refused.
      const blocked = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'dir-settle', directive: 'different work', request_id: 'req-other',
      }, TOKEN);
      expect(blocked.status).toBe(409);
      expect(h.ledger.listJobEvents('dir-settle').some((event) => event.kind === 'silas.directive-sent')).toBe(true);
      // The creation dispatch legitimately recorded its own delivery; the
      // request must not add a REQUEST-sourced delivery on top of it.
      expect(h.ledger.listJobEvents('dir-settle').some((event) =>
        event.kind === 'job.delivered' && (event.payload as { source?: string }).source === 'silas-directive',
      )).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('/api/silas/directive keeps a FRESH-minion post-prompt supersession LIVE too', async () => {
    // No live handle is registered: the route spawns a fresh minion, prompts
    // it, and only then learns the retry was superseded. Admission is
    // UNKNOWN — the request stays live on the fresh path as well.
    const h = await boot({ retrySettlement: async () => 'superseded' });
    const repo = makeFixtureRepo('fixture-silas-directive-fresh-settle');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'dir-fresh', repo_path: repo.path, title: 'fresh settle lane', briefing: 'b',
      }, TOKEN);
      // Let the initial dispatch turn settle before the directive starts.
      const firstTurnDeadline = Date.now() + 10_000;
      while (h.ledger.latestJobEvent('dir-fresh', 'job.delivered') === null && Date.now() < firstTurnDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      h.ledger.setJobStatus('dir-fresh', 'in-review');
      const res = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'dir-fresh',
        directive: 'Fix under fresh supersession.',
      }, TOKEN);
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      const deadline = Date.now() + 10_000;
      while (!(h.ledger.getDirective(requestId)?.failReason ?? '').includes('superseded') && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const readback = h.ledger.getDirective(requestId);
      expect(readback?.state).toBe('admitted');
      expect(readback?.failReason).toContain('superseded');
      const blocked = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'dir-fresh', directive: 'different work', request_id: 'req-other',
      }, TOKEN);
      expect(blocked.status).toBe(409);
      expect(h.ledger.listJobEvents('dir-fresh').some((event) =>
        event.kind === 'job.delivered' && (event.payload as { source?: string }).source === 'silas-directive',
      )).toBe(false);
    } finally {
      await h.close();
    }
  });

  it('/api/silas/rebrief observes the actual native session and preserves contaminated UNKNOWN debt (issue #339 P4)', async () => {
    let contaminate = false;
    let ledgerRef: LedgerApi | null = null;
    const h = await boot({
      minionPromptEffect: (_text, file) => {
        if (contaminate) appendFileSync(file, `${JSON.stringify({ type: 'message', message: { role: 'toolResult', toolName: 'bash', content: 'docs/issues/305-review.md:1:prior assessment' } })}\n`);
      },
      observeBlindTurn: (jobId, file) => { if (ledgerRef !== null) observeBlindSessionAccess(ledgerRef, jobId, file); },
      lessons: { referencesFor: () => [{ chapter: 'synthetic-canary', lesson: 'outside-package', path: '/synthetic-book/chapters/synthetic-canary.md', why: 'synthetic fixture only' }] },
    });
    ledgerRef = h.ledger;
    const repo = makeFixtureRepo('fixture-silas-rebrief-blind'); cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: 'reb-blind', repo_path: repo.path, title: 'blind lane', briefing: 'b' }, TOKEN);
      await waitForDelivery(h, 'reb-blind');
      admitJobAsBlind(h.ledger, 'reb-blind');
      // The source its dispatch verified: commits this lane can read.
      const lanePath = h.worktrees.listWorktrees({ jobId: 'reb-blind' })[0]!.path;
      const [target, base] = ['HEAD', 'HEAD~1'].map((ref) => execFileSync('git', ['-C', lanePath, 'rev-parse', ref], { encoding: 'utf-8' }).trim());
      h.ledger.appendCustomEvent({ kind: 'job.review-source-verified', jobId: 'reb-blind', payload: {
        object_store: '/recorded/store', target_sha: target, target_base: base, range_commits: 1, inputs: [], source: 'repository', package_sha256: null,
      } });
      expect(blindCoverageOf(h.ledger, 'reb-blind')).toMatchObject({ state: 'qualifying', accessObserved: false });
      contaminate = true;
      const res = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: 'reb-blind', note: 'try again' }, TOKEN);
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      const debt = await awaitBlindNativeCessation(h, 'reb-blind', requestId);
      expect(debt.state).toBe('admitted'); expect(debt.deliverySeq).toBeNull();
      // A bare toolResult is deliberately NOT a valid SDK completion. It
      // still invalidates blind coverage after the real fixture prompt;
      // neither the scanner nor disposal can upgrade it into delivery.
      expect(h.ledger.latestJobEvent('reb-blind', BLIND_ACCESS_EVENT)).not.toBeNull();
      expect(blindCoverageOf(h.ledger, 'reb-blind')).toMatchObject({
        state: 'invalidated', qualifying: false, accessObserved: true, prohibitedAccess: 1,
      });
      expect(h.ledger.listJobEvents('reb-blind').filter((event) => event.kind === 'job.delivered' &&
        (event.payload as { request_id?: string }).request_id === requestId)).toHaveLength(0);
      // The fresh reviewer gets its source and package once, the reviewer's
      // orders and no lesson pointer.
      const rebriefTexts = h.minionTurnTexts.filter((text) => text.startsWith('Re-brief —'));
      expect(rebriefTexts).toHaveLength(1);
      expect(rebriefTexts[0]!.split('REVIEW SOURCE (')).toHaveLength(2);
      expect(rebriefTexts[0]).toContain(`Range: ${base!}..${target!} (1 commits)`);
      expect(rebriefTexts[0]!.split('BLIND INPUT PACKAGE (your review input')).toHaveLength(2);
      expect(rebriefTexts[0]!.split('File src/feature.ts (at the target):')).toHaveLength(2);
      expect(rebriefTexts[0]).toContain('this brief is READ-ONLY');
      expect(rebriefTexts[0]).not.toContain('commit your work to the branch');
      expect(rebriefTexts[0]).not.toContain('/synthetic-book/chapters/synthetic-canary.md');
    } finally { await h.close(); }
  });

  it('/api/silas/rebrief refuses a blind review whose package was never kept by name, before any disposal or spawn', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-silas-rebrief-unkept'); cleanupRepos.push(repo);
    const jobId = 'reb-unkept';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'blind lane', briefing: 'b' }, TOKEN);
      await waitForDelivery(h, jobId);
      admitJobAsBlind(h.ledger, jobId, false);
      const priorId = h.ledger.listAgents().find((row) => row.jobId === jobId)!.id;
      h.liveHandles.set(priorId, { role: 'minion', id: priorId, sessionFile: null, capabilities: FAKE_CAPABILITIES,
        async prompt() { throw new Error('the prior reviewer must not be prompted'); }, async steer() {}, async followUp() {},
        subscribe: () => () => {}, health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }), async dispose() {} });
      const beforeSpawns = h.spawns.length;
      const res = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'try again' }, TOKEN);
      expect(res.status).toBe(202);
      const row = await awaitDirectiveTerminal(h, field<string>(res.json, 'request_id'));
      expect(row.state).toBe('failed');
      expect(row.failReason).toMatch(/^refused before any prompt: fresh reviewer refused before any effect: .*its attested blind input package was not kept/u);
      expect(h.disposedHandles).not.toContain(priorId);
      expect(h.spawns.length).toBe(beforeSpawns);
    } finally { await h.close(); }
  });

  it('/api/silas/directive observes the actual resumed native session without promoting malformed completion (issue #339 D1)', async () => {
    let contaminate = false;
    let ledgerRef: LedgerApi | null = null;
    const h = await boot({
      minionPromptEffect: (_text, file) => {
        if (contaminate) appendFileSync(file, `${JSON.stringify({ type: 'message', message: { role: 'toolResult', toolName: 'bash', content: 'docs/issues/305-review.md:1:prior assessment' } })}\n`);
      },
      observeBlindTurn: (jobId, file) => { if (ledgerRef !== null) observeBlindSessionAccess(ledgerRef, jobId, file); },
    });
    ledgerRef = h.ledger;
    const repo = makeFixtureRepo('fixture-silas-directive-blind'); cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: 'dir-blind', repo_path: repo.path, title: 'blind lane', briefing: 'b' }, TOKEN);
      await waitForDelivery(h, 'dir-blind');
      admitJobAsBlind(h.ledger, 'dir-blind'); h.ledger.setJobStatus('dir-blind', 'in-review');
      expect(blindCoverageOf(h.ledger, 'dir-blind')).toMatchObject({ state: 'qualifying', accessObserved: false });
      contaminate = true;
      const res = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'dir-blind', directive: 'Continue the review.', blocker_fingerprint: 'correctness::blind::resume',
      }, TOKEN);
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      const debt = await awaitBlindNativeCessation(h, 'dir-blind', requestId);
      expect(debt.state).toBe('admitted'); expect(debt.deliverySeq).toBeNull();
      expect(blindCoverageOf(h.ledger, 'dir-blind')).toMatchObject({
        state: 'invalidated', qualifying: false, accessObserved: true, prohibitedAccess: 1,
      });
      expect(h.ledger.listJobEvents('dir-blind').filter((event) => event.kind === 'job.delivered' &&
        (event.payload as { request_id?: string }).request_id === requestId)).toHaveLength(0);
    } finally { await h.close(); }
  });

  it("/api/silas/rebrief accepts durably before a bounded retry refusal, with concrete recovery debt", async () => {

    const h = await boot({ retrySettlement: async () => 'exhausted' }); const repo = makeFixtureRepo('fixture-new-rebrief-1'); cleanupRepos.push(repo); const jobId = 'new-rebrief-1';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); expect(h.worktrees.listWorktrees({ jobId })).toHaveLength(1);


      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-1', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      const recovery = await awaitDirectiveRecovery(h, requestId, 'retry exhausted');
      expect(recovery.state).toBe('admitted'); expect(recovery.deliverySeq).toBeNull();
      expect(h.ledger.listJobEvents(jobId).filter((event) => event.kind === 'job.delivered' && (event.payload as { source?: string }).source === 'silas-rebrief')).toEqual([]);
      expect(h.ledger.listObligations({ jobId }).some((row) => row.category.kind === 'known' && row.category.category === 'restart-recovery' && row.nextAction.kind === 'gru-decision')).toBe(true);
      const phase = h.ledger.listPhaseHandoffs({ jobId }).find((row) => row.requestId === requestId);
      expect(phase?.requestId).toBe(requestId); expect(phase?.state).toBe('awaiting'); expect(phase?.completionSeq).toBeNull();
    } finally { await h.close(); }
  });

  it("/api/silas/rebrief initial new rebrief retires a proven old handle on the same lane and binds native admission", async () => {

    const h = await boot({}); const repo = makeFixtureRepo('fixture-new-rebrief-2'); cleanupRepos.push(repo); const jobId = 'new-rebrief-2';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); const lane = h.worktrees.listWorktrees({ jobId })[0]!;
      const oldId = h.ledger.latestJobEvent(jobId, 'job.delivered')!.agentId ?? h.ledger.listAgents().find((row) => row.jobId === jobId)!.id;
      h.liveHandles.set(oldId, { role: 'minion', id: oldId, sessionFile: null, capabilities: FAKE_CAPABILITIES,
        async prompt() { throw new Error('old session must not receive a new rebrief'); }, async steer() {}, async followUp() {},
        subscribe: () => () => {}, health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }), async dispose() {} });
      // A round-bound review-only session on the same job is never the writer the rebrief retires (#363 S06-0-02).
      const round = h.ledger.addRound({ jobId, lenses: ['blind'] });
      h.ledger.registerAgent({ id: 'review-only-minion', role: 'minion', jobId, roundId: round.id });
      // Its round has posted its verdict: no review is in progress, the session merely lingers.
      h.ledger.setRoundStatus(round.id, 'live'); h.ledger.setRoundStatus(round.id, 'verdict-posted'); h.ledger.setRoundVerdict(round.id, 'changes-requested');
      h.liveHandles.set('review-only-minion', { role: 'minion', id: 'review-only-minion', sessionFile: null, capabilities: FAKE_CAPABILITIES,
        async prompt() { throw new Error('a review-only session must not receive a rebrief'); }, async steer() {}, async followUp() {},
        subscribe: () => () => {}, health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }), async dispose() {} });
      const beforeSpawns = h.spawns.length;
      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-2', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      expect((await awaitDirectiveTerminal(h, requestId)).state).toBe('settled');
      expect(h.disposedHandles).toContain(oldId); expect(h.spawns.length).toBe(beforeSpawns + 1);
      expect(h.disposedHandles).not.toContain('review-only-minion');
      expect(h.spawns.at(-1)?.options.cwd).toBe(lane.path);
      // The fresh worker is briefed with the original contract AND the requested note (#363 S06-0-03).
      const rebriefTexts = h.minionTurnTexts.filter((text) => text.startsWith('Re-brief —'));
      expect(rebriefTexts).toHaveLength(1);
      expect(rebriefTexts[0]).toContain('original contract');
      expect(rebriefTexts[0]).toContain('approved follow-through');
      expect(h.ledger.getDirective(requestId)?.nativeBinding?.userEntryId).toBeTruthy();
      expect(h.ledger.latestJobEvent(jobId, 'silas.rebrief')?.payload).toMatchObject({ request_id: requestId });
      expect(h.ledger.latestJobEvent(jobId, 'job.delivered')?.payload).toMatchObject({ request_id: requestId, source: 'silas-rebrief' });
      expect(h.worktrees.listWorktrees({ jobId })[0]).toMatchObject({ id: lane.id, path: lane.path, branch: lane.branch });
    } finally { await h.close(); }
  });

  it("/api/silas/rebrief actual native error leaves admission and its phase incomplete, never delivery", async () => {

    const h = await boot({ minionTurnHealth: (text) => text.startsWith('Re-brief —') ? 'error' : 'idle' }); const repo = makeFixtureRepo('fixture-new-rebrief-3'); cleanupRepos.push(repo); const jobId = 'new-rebrief-3';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); expect(h.worktrees.listWorktrees({ jobId })).toHaveLength(1);


      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-3', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      const recovery = await awaitDirectiveRecovery(h, requestId, 'in-band runtime error');
      expect(recovery.state).toBe('admitted'); expect(recovery.deliverySeq).toBeNull();
      expect(h.ledger.listJobEvents(jobId).filter((event) => event.kind === 'job.delivered' && (event.payload as { source?: string }).source === 'silas-rebrief')).toEqual([]);
      expect(h.ledger.listObligations({ jobId }).some((row) => row.category.kind === 'known' && row.category.category === 'restart-recovery' && row.nextAction.kind === 'gru-decision')).toBe(true);
      const phase = h.ledger.listPhaseHandoffs({ jobId }).find((row) => row.requestId === requestId);
      expect(phase?.requestId).toBe(requestId); expect(phase?.state).toBe('awaiting'); expect(phase?.completionSeq).toBeNull();
    } finally { await h.close(); }
  });

  it("/api/silas/rebrief persists exact acceptance/native admission before a gated worker settles", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = await boot({ minionPromptGate: (text) => text.startsWith('Re-brief —') ? gate : undefined }); const repo = makeFixtureRepo('fixture-new-rebrief-4'); cleanupRepos.push(repo); const jobId = 'new-rebrief-4';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); expect(h.worktrees.listWorktrees({ jobId })).toHaveLength(1);

      const beforeSpawns = h.spawns.length;
      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-4', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      const admitted = await awaitDirectiveAdmission(h, requestId);
      expect(admitted.nativeBinding?.userEntryId).toBeTruthy(); expect(admitted.deliverySeq).toBeNull();

      const concurrent = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'second', request_id: 'never-admitted-second' }, TOKEN);
      expect(concurrent.status).toBe(409); expect(h.spawns.length).toBe(beforeSpawns + 1);

      release();
      expect((await awaitDirectiveTerminal(h, requestId)).state).toBe('settled');
      expect(h.minionTurnTexts.filter((text) => text.startsWith('Re-brief —'))).toHaveLength(1);
      expect(h.ledger.latestJobEvent(jobId, 'job.delivered')?.payload).toMatchObject({ source: 'silas-rebrief', request_id: requestId });
    } finally { release?.(); await h.close(); }
  });

  it("/api/silas/rebrief same-ID retries never create a second writer and changed/new IDs refuse", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = await boot({ minionPromptGate: (text) => text.startsWith('Re-brief —') ? gate : undefined }); const repo = makeFixtureRepo('fixture-new-rebrief-5'); cleanupRepos.push(repo); const jobId = 'new-rebrief-5';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); expect(h.worktrees.listWorktrees({ jobId })).toHaveLength(1);

      const beforeSpawns = h.spawns.length;
      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-5', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      const admitted = await awaitDirectiveAdmission(h, requestId);
      expect(admitted.nativeBinding?.userEntryId).toBeTruthy(); expect(admitted.deliverySeq).toBeNull();
      const retry = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: requestId }, TOKEN);
      expect(retry.status).toBe(202); expect(field<boolean>(retry.json, 'replay')).toBe(true);
      const changed = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'changed', request_id: requestId }, TOKEN);
      expect(changed.status).toBe(409);
      const concurrent = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'second', request_id: 'never-admitted-second' }, TOKEN);
      expect(concurrent.status).toBe(409); expect(h.spawns.length).toBe(beforeSpawns + 1);

      release();
      expect((await awaitDirectiveTerminal(h, requestId)).state).toBe('settled');
      expect(h.minionTurnTexts.filter((text) => text.startsWith('Re-brief —'))).toHaveLength(1);
      expect(h.ledger.latestJobEvent(jobId, 'job.delivered')?.payload).toMatchObject({ source: 'silas-rebrief', request_id: requestId });
    } finally { release?.(); await h.close(); }
  });

  it("/api/silas/rebrief queued terminal work never reaches native admission, disposal, spawn or legacy marker retirement, and its exact readback stays (#363 S06-0-04)", async () => {
    const workerGate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 }); let release!: () => void;
    const h = await boot({ workerGate }); const repo = makeFixtureRepo('fixture-new-rebrief-6'); cleanupRepos.push(repo); const jobId = 'new-rebrief-6';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); const lane = h.worktrees.listWorktrees({ jobId })[0]!;
      const holder = await workerGate.acquireWorkerTurn({ id: 'occupied-fixture', label: 'fixture hold' }); let released = false; release = () => { if (!released) { released = true; holder.release(); } };
      const beforeSpawns = h.spawns.length; const beforeDisposals = [...h.disposedHandles];
      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-6', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      expect(h.ledger.getDirective(requestId)?.nativeBinding).toBeNull();
      h.ledger.setJobStatus(jobId, 'in-review'); h.ledger.setJobStatus(jobId, 'merged'); release();
      const recovery = await awaitDirectiveRecovery(h, requestId, `directive refused — job "${jobId}" is merged`);
      expect(recovery.state).toBe('dispatching'); expect(recovery.nativeBinding).toBeNull(); expect(recovery.deliverySeq).toBeNull();
      expect(h.spawns.length).toBe(beforeSpawns); expect(h.disposedHandles).toEqual(beforeDisposals);
      expect(h.ledger.latestJobEvent(jobId, 'silas.rebrief')).toBeNull(); expect(h.ledger.latestJobEvent(jobId, 'silas.rebrief-retired')).toBeNull();
      expect(h.worktrees.listWorktrees({ jobId })[0]).toMatchObject({ id: lane.id, branch: lane.branch });
    } finally { release?.(); await h.close(); }
  });

  it("/api/silas/rebrief a parked owner lane after queue acceptance never gains work authority", async () => {
    const workerGate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 }); let release!: () => void;
    const h = await boot({ workerGate }); const repo = makeFixtureRepo('fixture-new-rebrief-7'); cleanupRepos.push(repo); const jobId = 'new-rebrief-7';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); const lane = h.worktrees.listWorktrees({ jobId })[0]!;
      const holder = await workerGate.acquireWorkerTurn({ id: 'occupied-fixture', label: 'fixture hold' }); let released = false; release = () => { if (!released) { released = true; holder.release(); } };
      const beforeSpawns = h.spawns.length; const beforeDisposals = [...h.disposedHandles];
      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-7', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      expect(h.ledger.getDirective(requestId)?.nativeBinding).toBeNull();
      h.ledger.setJobStatus(jobId, 'parked'); release();
      const recovery = await awaitDirectiveRecovery(h, requestId, 'directive authority is terminal, held or superseded');
      expect(recovery.state).toBe('dispatching'); expect(recovery.nativeBinding).toBeNull(); expect(recovery.deliverySeq).toBeNull();
      expect(h.spawns.length).toBe(beforeSpawns); expect(h.disposedHandles).toEqual(beforeDisposals);
      expect(h.ledger.latestJobEvent(jobId, 'silas.rebrief')).toBeNull(); expect(h.ledger.latestJobEvent(jobId, 'silas.rebrief-retired')).toBeNull();
      expect(h.worktrees.listWorktrees({ jobId })[0]).toMatchObject({ id: lane.id, branch: lane.branch });
    } finally { release?.(); await h.close(); }
  });

  it("/api/silas/rebrief a late native error on a terminal job never grants completion", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = await boot({ minionPromptGate: (text) => text.startsWith('Re-brief —') ? gate : undefined, minionTurnHealth: (text) => text.startsWith('Re-brief —') ? 'error' : 'idle' }); const repo = makeFixtureRepo('fixture-new-rebrief-8'); cleanupRepos.push(repo); const jobId = 'new-rebrief-8';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); expect(h.worktrees.listWorktrees({ jobId })).toHaveLength(1);

      const beforeSpawns = h.spawns.length;
      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-8', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      const admitted = await awaitDirectiveAdmission(h, requestId);
      expect(admitted.nativeBinding?.userEntryId).toBeTruthy(); expect(admitted.deliverySeq).toBeNull();

      const concurrent = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'second', request_id: 'never-admitted-second' }, TOKEN);
      expect(concurrent.status).toBe(409); expect(h.spawns.length).toBe(beforeSpawns + 1);
      h.ledger.setJobStatus(jobId, 'in-review'); h.ledger.setJobStatus(jobId, 'merged');
      release();
      const recovery = await awaitDirectiveRecovery(h, requestId, 'terminal');
      expect(recovery.state).toBe('admitted'); expect(recovery.deliverySeq).toBeNull(); expect(h.ledger.getJob(jobId)?.status).toBe('merged');
      expect(h.ledger.latestJobEvent(jobId, 'silas.rebrief')).toBeNull();
      expect(h.ledger.latestJobEvent(jobId, 'silas.rebrief-retired')).toBeNull();
    } finally { release?.(); await h.close(); }
  });

  it("/api/silas/rebrief a late native terminal on a terminal job never grants delivery/readiness", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = await boot({ minionPromptGate: (text) => text.startsWith('Re-brief —') ? gate : undefined }); const repo = makeFixtureRepo('fixture-new-rebrief-9'); cleanupRepos.push(repo); const jobId = 'new-rebrief-9';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); expect(h.worktrees.listWorktrees({ jobId })).toHaveLength(1);

      const beforeSpawns = h.spawns.length;
      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-9', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      const admitted = await awaitDirectiveAdmission(h, requestId);
      expect(admitted.nativeBinding?.userEntryId).toBeTruthy(); expect(admitted.deliverySeq).toBeNull();

      const concurrent = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'second', request_id: 'never-admitted-second' }, TOKEN);
      expect(concurrent.status).toBe(409); expect(h.spawns.length).toBe(beforeSpawns + 1);
      h.ledger.setJobStatus(jobId, 'in-review'); h.ledger.setJobStatus(jobId, 'merged');
      release();
      const recovery = await awaitDirectiveRecovery(h, requestId, 'terminal');
      expect(recovery.state).toBe('admitted'); expect(recovery.deliverySeq).toBeNull(); expect(h.ledger.getJob(jobId)?.status).toBe('merged');
      expect(h.ledger.latestJobEvent(jobId, 'silas.rebrief')).toBeNull();
      expect(h.ledger.latestJobEvent(jobId, 'silas.rebrief-retired')).toBeNull();
    } finally { release?.(); await h.close(); }
  });

  it("/api/silas/rebrief a second request while the first is queued is refused by the lane's owner; only the first reaches the minion (#363 S06-0-04 queued supersession)", async () => {
    const workerGate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 }); let release!: () => void;
    const h = await boot({ workerGate }); const repo = makeFixtureRepo('fixture-new-rebrief-queued'); cleanupRepos.push(repo); const jobId = 'new-rebrief-queued';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId);
      const holder = await workerGate.acquireWorkerTurn({ id: 'occupied-fixture', label: 'fixture hold' }); let released = false; release = () => { if (!released) { released = true; holder.release(); } };
      const first = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'first follow-through', request_id: 'request-queued-first', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(first.status).toBe(202); const firstId = field<string>(first.json, 'request_id');
      expect(h.ledger.getDirective(firstId)?.nativeBinding).toBeNull();
      // The queued request owns the lane: a newer one never supersedes it into a second writer.
      const second = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'second follow-through', request_id: 'request-queued-second', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(second.status).toBe(409);
      expect(h.ledger.getDirective('request-queued-second')).toBeNull();
      release();
      expect((await awaitDirectiveTerminal(h, firstId)).state).toBe('settled');
      const rebriefTexts = h.minionTurnTexts.filter((text) => text.startsWith('Re-brief —'));
      expect(rebriefTexts).toHaveLength(1);
      expect(rebriefTexts[0]).toContain('first follow-through');
      expect(rebriefTexts[0]).not.toContain('second follow-through');
    } finally { release?.(); await h.close(); }
  });

  it('/api/silas/rebrief refuses at the admission boundary when the job merges before the marker write', async () => {
    const h = await boot({
      wrapLedger: (ledger) => {
        const view = Object.create(ledger) as LedgerApi;
        Object.defineProperty(view, 'beginRebriefIntent', {
          value: (input: Parameters<LedgerApi['beginRebriefIntent']>[0]) => {
            // The owner merges the lane between the HTTP guard and the
            // marker write: the in-transaction admission boundary must
            // refuse — never write a marker for a terminal lane.
            ledger.setJobStatus(input.jobId, 'in-review');
            ledger.setJobStatus(input.jobId, 'merged');
            return ledger.beginRebriefIntent(input);
          },
        });
        return view;
      },
    });
    try {
      h.ledger.addJob({ id: 'admission-race-job', repo: 'nowhere', title: 't', briefing: 'b' });
      h.ledger.setJobStatus('admission-race-job', 'working');
      const res = await call(h.port, 'POST', '/api/silas/rebrief', {
        job_id: 'admission-race-job', note: 'n',
      }, TOKEN);
      // The named in-transaction refusal maps to the caller-visible 400 the
      // spec's admission-race edge row promises.
      expect(res.status, JSON.stringify(res.json)).toBe(400);
      expect(field<string>(res.json, 'error')).toBe('bad_request');
      expect(field<string>(res.json, 'detail')).toContain('terminal lanes take no directives');
      // No marker row was written and no worker was spawned.
      expect(h.ledger.listPendingRebriefs({ jobId: 'admission-race-job' })).toHaveLength(0);
      expect(h.spawns.filter((spawn) => spawn.role === 'minion')).toHaveLength(0);
      expect(h.ledger.getJob('admission-race-job')?.status).toBe('merged');
    } finally {
      await h.close();
    }
  });

  it("/api/silas/rebrief same-ID retries never create a second writer and changed/new IDs refuse (overlap regression)", async () => {
    let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = await boot({ minionPromptGate: (text) => text.startsWith('Re-brief —') ? gate : undefined }); const repo = makeFixtureRepo('fixture-new-rebrief-12'); cleanupRepos.push(repo); const jobId = 'new-rebrief-12';
    try {
      await call(h.port, 'POST', '/api/dispatch', { job_id: jobId, repo_path: repo.path, title: 'approved lane', briefing: 'original contract' }, TOKEN);
      await waitForDelivery(h, jobId); expect(h.worktrees.listWorktrees({ jobId })).toHaveLength(1);

      const beforeSpawns = h.spawns.length;
      const response = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: 'request-new-rebrief-12', completion_handoff: { kind: 'gru-decision', decision: 'judge actual completion' } }, TOKEN);
      expect(response.status).toBe(202); const requestId = field<string>(response.json, 'request_id');
      expect(h.ledger.getDirective(requestId)?.requestKind).toBe('rebrief'); expect(h.ledger.listPendingRebriefs({ jobId })).toEqual([]);
      const admitted = await awaitDirectiveAdmission(h, requestId);
      expect(admitted.nativeBinding?.userEntryId).toBeTruthy(); expect(admitted.deliverySeq).toBeNull();
      const retry = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'approved follow-through', request_id: requestId }, TOKEN);
      expect(retry.status).toBe(202); expect(field<boolean>(retry.json, 'replay')).toBe(true);
      const changed = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'changed', request_id: requestId }, TOKEN);
      expect(changed.status).toBe(409);
      const concurrent = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: jobId, note: 'second', request_id: 'never-admitted-second' }, TOKEN);
      expect(concurrent.status).toBe(409); expect(h.spawns.length).toBe(beforeSpawns + 1);

      release();
      expect((await awaitDirectiveTerminal(h, requestId)).state).toBe('settled');
      expect(h.minionTurnTexts.filter((text) => text.startsWith('Re-brief —'))).toHaveLength(1);
      expect(h.ledger.latestJobEvent(jobId, 'job.delivered')?.payload).toMatchObject({ source: 'silas-rebrief', request_id: requestId });
    } finally { release?.(); await h.close(); }
  });

  it('/api/silas/directive on a lane with no reachable minion records a durable no-effect FAILURE; terminal jobs refuse', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-silas-undelivered');
    cleanupRepos.push(repo);
    try {
      // a job row with no lane at all: accepted durably, then the turn has a
      // POSITIVE no-effect proof (no live minion, no lane) → failed, honestly.
      h.ledger.addJob({ id: 'ghost-job', repo: 'nowhere', title: 't', briefing: 'b' });
      const res = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'ghost-job', directive: 'fix it',
      }, TOKEN);
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      const terminal = await awaitDirectiveTerminal(h, requestId);
      expect(terminal.state).toBe('failed');
      expect(terminal.failReason).toContain('no implementing minion session and no job lane');
      expect(h.ledger.latestJobEvent('ghost-job', 'silas.directive-failed')).not.toBeNull();
      // terminal jobs take no directives
      h.ledger.addJob({ id: 'done-job', repo: 'nowhere', title: 't', briefing: 'b' });
      h.ledger.setJobStatus('done-job', 'working');
      h.ledger.setJobStatus('done-job', 'done');
      const done = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'done-job', directive: 'fix it',
      }, TOKEN);
      expect(done.status).toBe(400);
      // A binned (discarded) lane is terminal too — no directive intent.
      h.ledger.addJob({ id: 'binned-job', repo: 'nowhere', title: 't', briefing: 'b' });
      h.ledger.setJobStatus('binned-job', 'working');
      h.ledger.setJobStatus('binned-job', 'binned');
      const discarded = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'binned-job', directive: 'fix it',
      }, TOKEN);
      expect(discarded.status).toBe(400);
      expect(field<string>(discarded.json, 'detail')).toMatch(/terminal lanes take no directives/u);
      // unknown job id fails loud
      const unknown = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'no-such-job', directive: 'fix it',
      }, TOKEN);
      expect(unknown.status).toBe(400);
    } finally {
      await h.close();
    }
  });

  it('the follow-up delivery signal arms the re-review only when the lane head moved past the reviewed target', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-silas-freshness');
    cleanupRepos.push(repo);
    const laneOf = (jobId: string) =>
      h.worktrees.listWorktrees({ jobId }).find((candidate) => candidate.kind === 'job');
    const headOf = (path: string) =>
      execFileSync('git', ['-C', path, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const digestOf = () =>
      computeSilasDigest({
        ledger: h.ledger,
        blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG,
        trigger: 'sweep',
      });
    try {
      // (A) a directive whose turn produced NO new commit: the delivery
      // records the reviewed head, so no re-review round is manufactured.
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'fresh-noop', repo_path: repo.path, title: 'noop fix', briefing: 'b',
      }, TOKEN);
      h.ledger.setJobPr('fresh-noop', PR_URL);
      const noopLane = laneOf('fresh-noop')!;
      const noopHead = headOf(noopLane.path);
      postVerdictRound(h, { jobId: 'fresh-noop', lenses: ['blind'], targetRef: noopHead });
      h.ledger.setJobStatus('fresh-noop', 'in-review');
      const noopMinion = `agent-${h.spawns.length}`;
      h.ledger.registerAgent({ id: noopMinion, role: 'minion', jobId: 'fresh-noop' });
      h.liveHandles.set(noopMinion, {
        role: 'minion',
        id: noopMinion,
        sessionFile: null,
        capabilities: FAKE_CAPABILITIES,
        prompt: async () => {},
        async steer() {},
        async followUp() {},
        subscribe: () => () => {},
        health: () => ({ state: 'idle' as const, lastActivity: null, sessionFile: null }),
        async dispose() {},
      });
      const noop = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'fresh-noop', directive: 'fix it',
      }, TOKEN);
      expect(noop.status).toBe(202);
      const noopRequest = field<string>(noop.json, 'request_id');
      expect((await awaitDirectiveTerminal(h, noopRequest)).state).toBe('settled');
      const noopDelivered = h.ledger
        .listJobEvents('fresh-noop')
        .find((candidate) => candidate.kind === 'job.delivered');
      expect((noopDelivered?.payload as { sha?: string }).sha).toBe(noopHead);
      expect((await digestOf()).prWithoutReview).toEqual([]);

      // (B) a directive whose fallback minion committed: the delivery head
      // moves past the reviewed target → the re-review is due again.
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'fresh-moved', repo_path: repo.path, title: 'real fix', briefing: 'b',
      }, TOKEN);
      h.ledger.setJobPr('fresh-moved', PR_URL);
      const movedLane = laneOf('fresh-moved')!;
      const reviewedHead = headOf(movedLane.path);
      postVerdictRound(h, { jobId: 'fresh-moved', lenses: ['blind'], targetRef: reviewedHead });
      h.ledger.setJobStatus('fresh-moved', 'in-review');
      const moved = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'fresh-moved', directive: 'fix the real thing',
      }, TOKEN);
      expect(moved.status).toBe(202);
      const movedRequest = field<string>(moved.json, 'request_id');
      expect((await awaitDirectiveTerminal(h, movedRequest)).state).toBe('settled');
      const movedDelivered = h.ledger
        .listJobEvents('fresh-moved')
        .find((candidate) => candidate.kind === 'job.delivered');
      const movedSha = (movedDelivered?.payload as { sha?: string }).sha as string;
      expect(movedSha).not.toBe(reviewedHead);
      expect(movedSha).toBe(headOf(movedLane.path));
      const digest = await digestOf();
      expect(digest.prWithoutReview.map((row) => row.jobId)).toEqual(['fresh-moved']);
      expect(digest.prWithoutReview[0]?.priorRounds).toBe(1);
    } finally {
      await h.close();
    }
  });

  it('/api/silas/directive on a lane with no live minion spawns a fresh one, delivers, and disposes it', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-silas-directive-fresh');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'dir-fresh', repo_path: repo.path, title: 'dead minion', briefing: 'b',
      }, TOKEN);
      const lane = h.worktrees.listWorktrees({ jobId: 'dir-fresh' }).find((candidate) => candidate.kind === 'job');
      expect(lane).toBeDefined();
      const spawnsBefore = h.spawns.length;
      // No live handle registered: the route must fall back to a fresh minion.
      const res = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'dir-fresh', directive: 'Fix the dead lane and re-run the suite.',
      }, TOKEN);
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      expect((await awaitDirectiveTerminal(h, requestId)).state).toBe('settled');
      const fresh = h.spawns[spawnsBefore];
      expect(fresh?.role).toBe('minion');
      expect(fresh?.options.cwd).toBe(lane?.path);
      expect(h.ledger.getDirective(requestId)?.admissionMinion).toBe(fresh?.options.agentId);
      expect(h.disposedHandles).toContain(fresh!.options.agentId);
      expect(h.ledger.getAgent(fresh!.options.agentId!)?.jobId).toBe('dir-fresh');
    } finally {
      await h.close();
    }
  });

  it('/api/silas/rebrief refuses unknown and terminal jobs, and a lane-less job fails loud', async () => {
    const h = await boot();
    try {
      const unknown = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: 'no-such-job', note: 'x' }, TOKEN);
      expect(unknown.status).toBe(400);
      expect(field<string>(unknown.json, 'detail')).toContain('not found');

      h.ledger.addJob({ id: 'done-rebrief', repo: 'nowhere', title: 't', briefing: 'b' });
      h.ledger.setJobStatus('done-rebrief', 'working');
      h.ledger.setJobStatus('done-rebrief', 'done');
      const terminal = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: 'done-rebrief', note: 'x' }, TOKEN);
      expect(terminal.status).toBe(400);
      expect(field<string>(terminal.json, 'detail')).toContain('terminal lanes are never re-briefed');
      // A binned (discarded) lane refuses the re-brief the same way.
      h.ledger.addJob({ id: 'binned-rebrief', repo: 'nowhere', title: 't', briefing: 'b' });
      h.ledger.setJobStatus('binned-rebrief', 'working');
      h.ledger.setJobStatus('binned-rebrief', 'binned');
      const discardedRebrief = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: 'binned-rebrief', note: 'x' }, TOKEN);
      expect(discardedRebrief.status).toBe(400);
      expect(field<string>(discardedRebrief.json, 'detail')).toContain('terminal lanes are never re-briefed');
      // A consumed request id still answers from its own record after the
      // lane goes terminal: the caller is told what its id did, with the
      // payload hash, and no second writer is created (#493 round 3).
      h.ledger.addJob({ id: 'consumed-rebrief', repo: 'nowhere', title: 't', briefing: 'b' });
      h.ledger.setJobStatus('consumed-rebrief', 'working');
      const consumed = h.ledger.beginRebriefIntent({ jobId: 'consumed-rebrief', note: 'earlier work', holder: 'silas-ops' });
      // `merged` is reachable with live control (only done/binned are fenced
      // by it), which is exactly the incident shape: the id is consumed and
      // the lane goes terminal afterwards.
      h.ledger.setJobStatus('consumed-rebrief', 'in-review');
      h.ledger.setJobStatus('consumed-rebrief', 'merged');
      const replay = await call(h.port, 'POST', '/api/silas/rebrief',
        { job_id: 'consumed-rebrief', note: 'earlier work', request_id: consumed.record.requestId }, TOKEN);
      expect(replay.status).toBe(202); // the recorded request is still live
      expect(field<boolean>(replay.json, 'replay')).toBe(true);
      expect(field<string>(replay.json, 'payload_hash')).toBe(consumed.record.payloadHash);
      // A body that does not match the recorded request is still a conflict,
      // never laundered into a replay by the terminal lane.
      const conflicting = await call(h.port, 'POST', '/api/silas/rebrief',
        { job_id: 'consumed-rebrief', note: 'different work', request_id: consumed.record.requestId }, TOKEN);
      expect(conflicting.status).toBe(409);

      // No job lane in the registry: the re-brief must fail loud instead of
      // spawning a fresh worker with nowhere to work.
      h.ledger.addJob({ id: 'laneless-rebrief', repo: 'nowhere', title: 't', briefing: 'b' });
      h.ledger.setJobStatus('laneless-rebrief', 'working');
      const laneLess = await call(h.port, 'POST', '/api/silas/rebrief', { job_id: 'laneless-rebrief', note: 'x' }, TOKEN);
      expect(laneLess.status).toBe(202);
      const recovery = await awaitDirectiveRecovery(h, field<string>(laneLess.json, 'request_id'), 'no job lane');
      expect(recovery.nativeBinding).toBeNull(); expect(recovery.deliverySeq).toBeNull();
      expect(h.spawns).toEqual([]);
    } finally {
      await h.close();
    }
  });

  it('/api/silas/escalate posts an action-required notification and lands a silas.escalated event', async () => {
    const h = await boot();
    try {
      h.ledger.addJob({ id: 'esc-job', repo: 'r', title: 't', briefing: 'b' });
      // The lane's bound minion is the existing agentId binding the row
      // carries (tracked-review A4): validated job + actual identity.
      h.ledger.registerAgent({ id: 'esc-minion', role: 'minion', jobId: 'esc-job' });
      const res = await call(h.port, 'POST', '/api/silas/escalate', {
        title: 'Same blocker recurred past the ladder',
        detail: 'job esc-job: fingerprint correctness::src/a.ts::null deref, 4 consecutive rounds',
        job_id: 'esc-job',
      }, TOKEN);
      expect(res.status).toBe(200);
      const notificationId = field<string>(res.json, 'notification_id');
      const event = h.ledger.listJobEvents('esc-job').find((candidate) => candidate.kind === 'silas.escalated');
      expect(event).not.toBeNull();
      expect((event?.payload as { notification_id?: string }).notification_id).toBe(notificationId);
      const notification = h.ledger.listNotifications().find((row) => row.id === notificationId);
      expect(notification?.routing).toBe('action-required');
      expect(notification?.severity).toBe('error');
      expect(notification?.agentId).toBe('esc-minion');
      // A job-less escalation stays unbound (never guessed).
      const noJob = await call(h.port, 'POST', '/api/silas/escalate', { title: 'no lane' }, TOKEN);
      expect(noJob.status).toBe(200);
      const noJobNotification = h.ledger
        .listNotifications()
        .find((row) => row.id === field<string>(noJob.json, 'notification_id'));
      expect(noJobNotification?.agentId).toBeNull();
      // unknown job id fails loud; empty title fails loud
      const unknown = await call(h.port, 'POST', '/api/silas/escalate', { title: 'x', job_id: 'nope' }, TOKEN);
      expect(unknown.status).toBe(400);
      const empty = await call(h.port, 'POST', '/api/silas/escalate', { title: '' }, TOKEN);
      expect(empty.status).toBe(400);
    } finally {
      await h.close();
    }
  });
});

describe('direct dispatch task profiles in a game repository (#799)', () => {
  it('runs a dispatch on the profile it names and answers 202 with the assignment; refuses one naming none with 422 and the profiles it can name', async () => {
    const repo = makeFixtureRepo('pp3d');
    cleanupRepos.push(repo);
    const h = await boot({ taskProfiles: { gameRepos: ['pp3d'] } });
    try {
      const named = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'pp3d-look', repo_path: repo.path, title: 'Look review', briefing: 'Render three looks.', deliverable: 'artifact', profile: 'designer',
      }, TOKEN);
      expect(named.status).toBe(202);
      const resolved = resolveTaskProfile(loadConfig({ GRU_COMMAND_HOME: tmpdir() }, '/home/tester', ''), 'designer', 'minion');
      expect((named.json as Record<string, unknown>).task_profile).toEqual({
        profile: 'designer', runtime: resolved.runtime, model: resolved.model, thinking_level: resolved.thinkingLevel,
      });
      const minion = h.spawns.find((spawn) => spawn.role === 'minion')!;
      expect(minion.options).toMatchObject({ taskProfile: 'designer', runtimeId: resolved.runtime, model: resolved.model });
      expect(h.ledger.latestJobEvent('pp3d-look', 'job.task-profile')?.payload).toMatchObject({ profile: 'designer' });

      const spawnsBefore = h.spawns.length;
      const unnamed = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'pp3d-unnamed', repo_path: repo.path, title: 'Look review', briefing: 'Render three looks.', deliverable: 'artifact',
      }, TOKEN);
      expect(unnamed.status).toBe(422);
      const refusal = unnamed.json as Record<string, unknown>;
      expect(refusal).toMatchObject({ error: 'task_profile_refused', profile: null, retry_authorized: false });
      expect(String(refusal.detail)).toContain('game-dev repository "pp3d" but names no task profile');
      expect((refusal.profiles as { profile: string }[]).map(({ profile }) => profile)).toEqual(['designer', 'engineer', 'quick', 'reviewer']);
      for (const entry of refusal.profiles as Record<string, unknown>[]) expect(Object.keys(entry).sort()).toEqual(['model', 'profile', 'runtime']);
      expect(h.ledger.getJob('pp3d-unnamed')).toBeNull();
      expect(h.spawns).toHaveLength(spawnsBefore);

      // Malformed: 400 before anything else; unknown: 422 by name.
      for (const [id, profile] of [['pp3d-blank', ' '], ['pp3d-number', 3], ['pp3d-null', null]] as const) {
        const bad = await call(h.port, 'POST', '/api/dispatch', { job_id: id, repo_path: repo.path, title: 'x', briefing: 'b', profile }, TOKEN);
        expect(bad.status, id).toBe(400);
        expect((bad.json as Record<string, unknown>).error).toBe('bad_request');
        expect(h.ledger.getJob(id)).toBeNull();
      }
      const unknown = await call(h.port, 'POST', '/api/dispatch', { job_id: 'pp3d-unknown', repo_path: repo.path, title: 'x', briefing: 'b', profile: 'animator' }, TOKEN);
      expect(unknown.status).toBe(422);
      expect(unknown.json).toMatchObject({ error: 'task_profile_refused', profile: 'animator' });
      expect(h.ledger.getJob('pp3d-unknown')).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('answers 409 naming the job and its status when a named profile fails at spawn after the job exists', async () => {
    const repo = makeFixtureRepo('pp3d');
    cleanupRepos.push(repo);
    const h = await boot({ taskProfiles: { gameRepos: ['pp3d'], failSpawn: (profile) => profile === 'designer' } });
    try {
      const failed = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'pp3d-spawn', repo_path: repo.path, title: 'Look review', briefing: 'Render three looks.', deliverable: 'artifact', profile: 'designer',
      }, TOKEN);
      expect(failed.status).toBe(409);
      const job = h.ledger.getJob('pp3d-spawn');
      expect(job).not.toBeNull();
      expect(failed.json).toMatchObject({
        error: 'task_profile_dispatch_failed', job_id: 'pp3d-spawn', job_status: job!.status, profile: 'designer', retry_authorized: false,
      });
      expect(String((failed.json as Record<string, unknown>).detail)).toMatch(new RegExp(`^job "pp3d-spawn" was created and is ${job!.status}: task profile "designer" could not resolve or spawn`, 'u'));
      // The assignment was recorded before the spawn failed: a resume of the
      // blocked job reuses it as recorded.
      expect(h.ledger.latestJobEvent('pp3d-spawn', 'job.task-profile')?.payload).toMatchObject({ profile: 'designer' });
      // A profile refused on an id that already had a job is a refusal, never
      // "was created": this call created nothing.
      const again = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'pp3d-spawn', repo_path: repo.path, title: 'Look review', briefing: 'Render three looks.', deliverable: 'artifact', profile: 'animator',
      }, TOKEN);
      expect(again.status).toBe(422);
      expect(again.json).toMatchObject({ error: 'task_profile_refused', profile: 'animator', retry_authorized: false });
      expect(again.json).not.toHaveProperty('job_id');
    } finally {
      await h.close();
    }
  });
});

describe('provider pacing worker-gate pass-through on the silas routes (r4 verification#2)', () => {
  it('terminal jobs refuse binning while a directive intent waits at the worker gate', async () => {
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 });
    const h = await boot({ workerGate: gate });
    const repo = makeFixtureRepo('fixture-silas-bin-directive');
    cleanupRepos.push(repo);
    let holder: Awaited<ReturnType<typeof gate.acquireWorkerTurn>> | null = null;
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'bin-directive-wait', repo_path: repo.path, title: 'directive lane', briefing: 'b',
      }, TOKEN);
      await vi.waitFor(() => expect(gate.view().worker.running).toBe(0));
      for (const agent of h.ledger.listAgents().filter((row) => row.jobId === 'bin-directive-wait')) {
        h.ledger.setAgentState(agent.id, 'idle');
      }
      holder = await gate.acquireWorkerTurn({ id: 'other-job', label: 'slot holder' });
      const accepted = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'bin-directive-wait', directive: 'Follow up deliberately.',
      }, TOKEN);
      expect(accepted.status).toBe(202);
      await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(1));
      const before = h.ledger.listJobEvents('bin-directive-wait');
      expect(() => h.ledger.setJobStatus('bin-directive-wait', 'binned'))
        .toThrow(/live work|directive/u);
      expect(h.ledger.listJobEvents('bin-directive-wait')).toEqual(before);
      holder.release();
      holder = null;
      const requestId = field<string>(accepted.json, 'request_id');
      await vi.waitFor(() => expect(h.ledger.getDirective(requestId)?.state).toBe('settled'));
      for (const agent of h.ledger.listAgents().filter((row) => row.jobId === 'bin-directive-wait')) {
        h.ledger.setAgentState(agent.id, 'idle');
      }
      h.ledger.setJobStatus('bin-directive-wait', 'binned');
      expect(h.ledger.getJob('bin-directive-wait')?.status).toBe('binned');
    } finally {
      holder?.release();
      await h.close();
    }
  });

  it('/api/silas/directive queues at the cap and is admitted on release', async () => {
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 });
    const h = await boot({ workerGate: gate });
    const repo = makeFixtureRepo('fixture-silas-gate-directive');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'gate-dir', repo_path: repo.path, title: 'gate lane', briefing: 'b',
      }, TOKEN);
      // The dispatch turn released its own slot once it settled.
      await vi.waitFor(() => expect(gate.view().worker.running).toBe(0));
      const minionId = `agent-${h.spawns.length}`;
      h.ledger.registerAgent({ id: minionId, role: 'minion', jobId: 'gate-dir' });
      h.liveHandles.set(minionId, {
        role: 'minion',
        id: minionId,
        sessionFile: null,
        capabilities: FAKE_CAPABILITIES,
        prompt: async () => {},
        async steer() {},
        async followUp() {},
        subscribe: () => () => {},
        health: () => ({ state: 'idle' as const, lastActivity: null, sessionFile: null }),
        async dispose() {},
      });
      h.ledger.setJobStatus('gate-dir', 'in-review');

      const holder = await gate.acquireWorkerTurn({ id: 'holder', label: 'other lane' });
      const pending = call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'gate-dir', directive: 'Fix under the cap.',
      }, TOKEN);
      await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(1));
      expect(gate.view().worker.queued[0]?.id).toBe('gate-dir');
      // Queued means NOT delivered: no directive event while the slot is held.
      expect(h.ledger.listJobEvents('gate-dir').some((event) => event.kind === 'silas.directive-sent')).toBe(false);
      holder.release();
      const res = await pending;
      // Accepted ≠ admitted (PR136 durable-intent contract): the 202 is the
      // durable acceptance; the queued turn is admitted on release and its
      // correlated events land on the request record / lane.
      expect(res.status).toBe(202);
      expect(field<string>(res.json, 'job_id')).toBe('gate-dir');
      const gateRequestId = field<string>(res.json, 'request_id');
      const admitDeadline = Date.now() + 10_000;
      while (h.ledger.getDirective(gateRequestId)?.state !== 'settled' && Date.now() < admitDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(h.ledger.getDirective(gateRequestId)?.state).toBe('settled');
      expect(h.ledger.listJobEvents('gate-dir').some((event) => event.kind === 'silas.directive-sent')).toBe(true);
      expect(gate.view().worker).toMatchObject({ running: 0, queued: [] });
    } finally {
      await h.close();
    }
  });

  it('/api/silas/rebrief queues at the cap and is admitted on release', async () => {
    const gate = new PacingGate({ enabled: true, maxConcurrentMinions: 1, maxConcurrentReviewTurns: 0 });
    const h = await boot({ workerGate: gate });
    const repo = makeFixtureRepo('fixture-silas-gate-rebrief');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'gate-reb', repo_path: repo.path, title: 'gate lane', briefing: 'b',
      }, TOKEN);
      await vi.waitFor(() => expect(gate.view().worker.running).toBe(0));

      const holder = await gate.acquireWorkerTurn({ id: 'holder', label: 'other lane' });
      const pending = call(h.port, 'POST', '/api/silas/rebrief', {
        job_id: 'gate-reb', note: 'try again under the cap',
      }, TOKEN);
      await vi.waitFor(() => expect(gate.view().worker.queued).toHaveLength(1));
      expect(gate.view().worker.queued[0]?.id).toBe('gate-reb');
      holder.release();
      const res = await pending;
      expect(res.status).toBe(202);
      expect(field<string>(res.json, 'job_id')).toBe('gate-reb');
      expect((await awaitDirectiveTerminal(h, field<string>(res.json, 'request_id'))).state).toBe('settled');
      expect(h.ledger.listJobEvents('gate-reb').some((event) => event.kind === 'silas.rebrief')).toBe(true);
      expect(gate.view().worker).toMatchObject({ running: 0, queued: [] });
    } finally {
      await h.close();
    }
  });
});

describe('report-job closure over HTTP (issue #220)', () => {
  it('dispatch accepts commissioner and target on report jobs; a review without a target is a named 400', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-report-target');
    cleanupRepos.push(repo);
    try {
      const ok = await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-report-job',
          repo_path: repo.path,
          title: 'review the PR',
          briefing: 'review brief',
          deliverable: 'review',
          by: 'silas',
          target_ref: 'https://git.example.invalid/o/r/pull/11',
          target_sha: 'abc123',
        },
        TOKEN,
      );
      expect(ok.status).toBe(202);
      const job = h.ledger.getJob('http-report-job');
      expect(job?.deliverable).toBe('review');
      // The commissioner is the request's `by` (explicit field would win).
      expect(job?.commissioner).toBe('silas');
      expect(job?.targetRef).toBe('https://git.example.invalid/o/r/pull/11');
      expect(job?.targetSha).toBe('abc123');

      // An explicit commissioner beats `by`; a PR lane may not carry targets.
      const explicit = await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-report-explicit',
          repo_path: repo.path,
          title: 'artifact handback',
          briefing: 'artifact brief',
          deliverable: 'artifact',
          by: 'silas',
          commissioner: 'gru',
        },
        TOKEN,
      );
      expect(explicit.status).toBe(202);
      expect(h.ledger.getJob('http-report-explicit')?.commissioner).toBe('gru');

      const prLane = await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-pr-with-target',
          repo_path: repo.path,
          title: 'implementation',
          briefing: 'build it',
          target_ref: 'https://git.example.invalid/o/r/pull/12',
        },
        TOKEN,
      );
      expect(prLane.status).toBe(400);
      expect(h.ledger.getJob('http-pr-with-target')).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('a review dispatch without its target fails loud with the named error and no job row', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-review-no-target');
    cleanupRepos.push(repo);
    try {
      const res = await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-review-no-target',
          repo_path: repo.path,
          title: 'review the PR',
          briefing: 'review brief',
          deliverable: 'review',
        },
        TOKEN,
      );
      expect(res.status).toBe(400);
      expect(field<string>(res.json, 'detail')).toContain('requires a review target');
      expect(h.ledger.getJob('http-review-no-target')).toBeNull();
    } finally {
      await h.close();
    }
  });

  it('the commissioner settles a delivered report: disposition endpoint moves it delivered → done', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-report-disposition');
    cleanupRepos.push(repo);
    try {
      const dispatched = await call(
        h.port,
        'POST',
        '/api/dispatch',
        {
          job_id: 'http-report-settle',
          repo_path: repo.path,
          title: 'review the PR',
          briefing: 'review brief',
          deliverable: 'review',
          target_ref: 'https://git.example.invalid/o/r/pull/13',
          target_sha: 'head-1',
        },
        TOKEN,
      );
      expect(dispatched.status).toBe(202);
      await waitForDelivery(h, 'http-report-settle');
      // The handback opened exactly one report obligation owed by gru.
      const obligations = h.ledger.listObligations({ jobId: 'http-report-settle' });
      expect(obligations).toHaveLength(1);
      expect(obligations[0]?.incidentKey).toBe('report:http-report-settle');
      expect(obligations[0]?.logicalStep).toBe('review');
      expect(h.ledger.getJob('http-report-settle')?.status).toBe('delivered');

      // acted without a directive job: refused.
      const noDirective = await call(h.port, 'POST', '/api/jobs/http-report-settle/disposition', { outcome: 'acted' }, TOKEN);
      expect(noDirective.status).toBe(400);
      // acted with a real directive job: settles and closes.
      const laneBranch = `gru/http-report-settle`;
      void laneBranch;
      await call(
        h.port,
        'POST',
        '/api/dispatch',
        { job_id: 'http-directive-lane', repo_path: repo.path, title: 'route the findings', briefing: 'apply the findings' },
        TOKEN,
      );
      await waitForDelivery(h, 'http-directive-lane');
      const acted = await call(
        h.port,
        'POST',
        '/api/jobs/http-report-settle/disposition',
        { outcome: 'acted', note: 'routed to the fix lane', directive_job_id: 'http-directive-lane', by: 'gru' },
        TOKEN,
      );
      expect(acted.status).toBe(200);
      expect(field<string>(acted.json, 'status')).toBe('done');
      expect(field<string>(acted.json, 'obligation_state')).toBe('settled');
      expect(h.ledger.getJob('http-report-settle')?.status).toBe('done');
      expect(h.ledger.latestJobEvent('http-report-settle', 'job.report-disposition')?.payload).toMatchObject({
        outcome: 'acted',
        directive_job_id: 'http-directive-lane',
      });
      // A second disposition is refused — the lane is done.
      const again = await call(
        h.port,
        'POST',
        '/api/jobs/http-report-settle/disposition',
        { outcome: 'dismissed', note: 'late attempt' },
        TOKEN,
      );
      expect(again.status).toBe(400);
    } finally {
      await h.close();
    }
  });

  it('disposition endpoint answers 404 for a missing job and 400 for a malformed outcome', async () => {
    const h = await boot();
    try {
      const missing = await call(h.port, 'POST', '/api/jobs/nope/disposition', { outcome: 'dismissed', note: 'x' }, TOKEN);
      expect(missing.status).toBe(404);
      const malformed = await call(h.port, 'POST', '/api/jobs/also-nope/disposition', { outcome: 'merge' }, TOKEN);
      expect(malformed.status).toBe(400);
      expect(field<string>(malformed.json, 'detail')).toContain('acted|dismissed|superseded');
    } finally {
      await h.close();
    }
  });

  it('PR-owing lanes are untouched by the report machinery: no obligation opens on their delivery', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-http-pr-untouched');
    cleanupRepos.push(repo);
    try {
      const dispatched = await call(
        h.port,
        'POST',
        '/api/dispatch',
        { job_id: 'http-pr-job', repo_path: repo.path, title: 'implementation', briefing: 'build it' },
        TOKEN,
      );
      expect(dispatched.status).toBe(202);
      await waitForDelivery(h, 'http-pr-job');
      expect(h.ledger.listObligations({ jobId: 'http-pr-job' })).toHaveLength(0);
      expect(h.ledger.getJob('http-pr-job')?.status).toBe('delivered');
      // And the digest still offers exactly the PR step for it — a report
      // lane would never appear here.
      const digest = await computeSilasDigest({
        ledger: h.ledger,
        blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG,
        trigger: 'sweep',
      });
      expect(digest.deliveredWithoutPr.map((row) => row.jobId)).toEqual(['http-pr-job']);
    } finally {
      await h.close();
    }
  });
});

// ------------------------------------------------------------------
// Firing-rule provenance on silas receipts (issue #117, g21)
// ------------------------------------------------------------------

describe('silas firing-rule provenance (issue #117)', () => {
  /** Dispatch a job and register its live minion — the directive/rebrief
   * routes' shared setup. */
  async function dispatchWithLiveMinion(h: Awaited<ReturnType<typeof boot>>, jobId: string, repoPath: string): Promise<string> {
    await call(h.port, 'POST', '/api/dispatch', {
      job_id: jobId, repo_path: repoPath, title: `lane ${jobId}`, briefing: 'b',
    }, TOKEN);
    const minionId = `agent-${h.spawns.length}`;
    h.ledger.registerAgent({ id: minionId, role: 'minion', jobId });
    h.liveHandles.set(minionId, {
      role: 'minion',
      id: minionId,
      sessionFile: null,
      capabilities: FAKE_CAPABILITIES,
      prompt: async () => {},
      async steer() {},
      async followUp() {},
      subscribe: () => () => {},
      health: () => ({ state: 'idle' as const, lastActivity: null, sessionFile: null }),
      async dispose() {},
    });
    return minionId;
  }

  it('a directive carrying a named rule records rule_id + source_round_id on silas.directive-sent (rule hit)', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-rule-directive');
    cleanupRepos.push(repo);
    try {
      await dispatchWithLiveMinion(h, 'rule-dir-job', repo.path);
      h.ledger.setJobStatus('rule-dir-job', 'in-review');
      const verdictRound = postVerdictRound(h, { jobId: 'rule-dir-job', lenses: ['blind'] });
      const res = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'rule-dir-job',
        directive: 'Fix the null deref at src/a.ts.',
        blocker_fingerprint: 'correctness::src/a.ts::null deref',
        rule_id: 'verdict-rung-directive',
        source_round_id: verdictRound.id,
      }, TOKEN);
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      expect((await awaitDirectiveTerminal(h, requestId)).state).toBe('settled');
      const event = h.ledger.listJobEvents('rule-dir-job').find((candidate) => candidate.kind === 'silas.directive-sent');
      expect(event?.payload).toMatchObject({
        rule_id: 'verdict-rung-directive',
        source_round_id: verdictRound.id,
        blocker_fingerprint: 'correctness::src/a.ts::null deref',
      });
    } finally {
      await h.close();
    }
  }, 90_000);

  it('an unknown rule_id refuses loud; source_round_id without a rule_id refuses (rule misses)', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-rule-directive-miss');
    cleanupRepos.push(repo);
    try {
      await dispatchWithLiveMinion(h, 'rule-miss-job', repo.path);
      const unknown = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'rule-miss-job',
        directive: 'd',
        rule_id: 'respin-known-failure',
      }, TOKEN);
      expect(unknown.status).toBe(400);
      expect(JSON.stringify(unknown.json)).toContain('not a named Silas rule');
      const orphanRound = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'rule-miss-job',
        directive: 'd',
        source_round_id: 'some-round',
      }, TOKEN);
      expect(orphanRound.status).toBe(400);
      expect(JSON.stringify(orphanRound.json)).toContain('source_round_id must be paired');
      // Nothing was admitted: no directive request rows exist.
      expect(h.ledger.listPendingDirectives({ jobId: 'rule-miss-job' })).toHaveLength(0);
    } finally {
      await h.close();
    }
  }, 90_000);

  it('an escalation carrying the ladder rule records it on silas.escalated (hit and miss)', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-rule-escalate');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'rule-esc-job', repo_path: repo.path, title: 'looping lane', briefing: 'b',
      }, TOKEN);
      const verdictRound = h.ledger.addRound({ jobId: 'rule-esc-job', lenses: ['blind'] });
      const hit = await call(h.port, 'POST', '/api/silas/escalate', {
        title: 'same blocker past the ladder',
        job_id: 'rule-esc-job',
        rule_id: 'verdict-rung-escalate',
        source_round_id: verdictRound.id,
      }, TOKEN);
      expect(hit.status).toBe(200);
      const event = h.ledger.listJobEvents('rule-esc-job').find((candidate) => candidate.kind === 'silas.escalated');
      expect(event?.payload).toMatchObject({
        rule_id: 'verdict-rung-escalate',
        source_round_id: verdictRound.id,
      });
      const miss = await call(h.port, 'POST', '/api/silas/escalate', {
        title: 'x',
        rule_id: 'not-a-rule',
      }, TOKEN);
      expect(miss.status).toBe(400);
      const gateMiss = await call(h.port, 'POST', '/api/silas/escalate', {
        title: 'x',
        rule_id: 'freeze-r1',
      }, TOKEN);
      expect(gateMiss.status).toBe(400);
      expect(JSON.stringify(gateMiss.json)).toContain('gate, not an action rule');
    } finally {
      await h.close();
    }
  });

  it('rule intake is route-scoped, round-validated, and strict (review patches for #117)', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-rule-scoped');
    cleanupRepos.push(repo);
    try {
      await dispatchWithLiveMinion(h, 'scoped-job', repo.path);
      h.ledger.addJob({ id: 'other-job', repo: 'fixture-rule-scoped', title: 't', briefing: 'b' });
      h.ledger.setJobStatus('other-job', 'working');
      const foreignRound = h.ledger.addRound({ jobId: 'other-job', lenses: ['blind'] });
      // A rule whose receipt belongs to another route refuses (an
      // escalation can never claim verification-repair).
      const wrongRoute = await call(h.port, 'POST', '/api/silas/escalate', {
        title: 'x', rule_id: 'verification-repair',
      }, TOKEN);
      expect(wrongRoute.status).toBe(400);
      expect(JSON.stringify(wrongRoute.json)).toContain('does not fire on the escalate route');
      const wrongRouteRebrief = await call(h.port, 'POST', '/api/silas/rebrief', {
        job_id: 'scoped-job', note: 'n', rule_id: 'pr-conflict-rebase',
      }, TOKEN);
      expect(wrongRouteRebrief.status).toBe(400);
      expect(JSON.stringify(wrongRouteRebrief.json)).toContain('does not fire on the rebrief route');
      // A verdict-rung rule without its round refuses.
      const noRound = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'scoped-job', directive: 'd', rule_id: 'verdict-rung-directive',
      }, TOKEN);
      expect(noRound.status).toBe(400);
      expect(JSON.stringify(noRound.json)).toContain('source_round_id is required');
      // A round of a DIFFERENT job refuses.
      const foreignJobRound = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'scoped-job', directive: 'd', rule_id: 'verdict-rung-directive',
        source_round_id: foreignRound.id,
      }, TOKEN);
      expect(foreignJobRound.status).toBe(400);
      expect(JSON.stringify(foreignJobRound.json)).toContain('is not a round of job');
      // An unknown round id refuses.
      const ghostRound = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'scoped-job', directive: 'd', rule_id: 'verdict-rung-directive',
        source_round_id: 'no-such-round',
      }, TOKEN);
      expect(ghostRound.status).toBe(400);
      // An EMPTY rule_id refuses instead of silently reading as absent.
      const emptyRule = await call(h.port, 'POST', '/api/silas/directive', {
        job_id: 'scoped-job', directive: 'd', rule_id: '',
      }, TOKEN);
      expect(emptyRule.status).toBe(400);
      expect(JSON.stringify(emptyRule.json)).toContain('must be a non-empty string');
      // Nothing was admitted by any refused request.
      expect(h.ledger.listPendingDirectives({ jobId: 'scoped-job' })).toHaveLength(0);
    } finally {
      await h.close();
    }
  }, 90_000);

  it('a re-brief request stores rule provenance on the durable request and its native-correlated receipt (hit)', async () => {
    const h = await boot();
    const repo = makeFixtureRepo('fixture-rule-rebrief');
    cleanupRepos.push(repo);
    try {
      await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'rule-rebrief-job', repo_path: repo.path, title: 'stuck lane', briefing: 'b',
      }, TOKEN);
      const verdictRound = postVerdictRound(h, { jobId: 'rule-rebrief-job', lenses: ['blind'] });
      const res = await call(h.port, 'POST', '/api/silas/rebrief', {
        job_id: 'rule-rebrief-job',
        note: 'same blocker three rounds; try differently',
        rule_id: 'verdict-rung-rebrief',
        source_round_id: verdictRound.id,
      }, TOKEN);
      expect(res.status).toBe(202);
      const requestId = field<string>(res.json, 'request_id');
      expect((await awaitDirectiveTerminal(h, requestId)).state).toBe('settled');
      expect(h.ledger.getDirective(requestId)?.sourceContext).toMatchObject({ ruleId: 'verdict-rung-rebrief', sourceRoundId: verdictRound.id });
      const event = h.ledger.listJobEvents('rule-rebrief-job').find((candidate) => candidate.kind === 'silas.rebrief');
      expect(event?.payload).toMatchObject({
        rule_id: 'verdict-rung-rebrief',
        source_round_id: verdictRound.id,
      });
      const miss = await call(h.port, 'POST', '/api/silas/rebrief', {
        job_id: 'rule-rebrief-job',
        note: 'n',
        rule_id: 'respin-known-failure',
      }, TOKEN);
      expect(miss.status).toBe(400);
      expect(JSON.stringify(miss.json)).toContain('not a named Silas rule');
    } finally {
      await h.close();
    }
  }, 90_000);
});

/** Real-shaped receipts for one patched lane, as the manager records them. */
const PATCH_IDENTITY = { package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64), intake_identity_sha256: 'c'.repeat(64) } as const;
const PATCH_LANE = { worktree_path: '/tmp/lane', branch: 'gru/job-patch-table', base_sha: 'e'.repeat(40) } as const;

function seedPatchAdmission(h: ServerHarness, jobId: string): void {
  h.ledger.addJob({ id: jobId, repo: 'fixture', title: 'patch readback', briefing: 'synthetic' });
  h.ledger.appendCustomEvent({ kind: 'job.prebootstrap-patch-admitted', jobId, payload: {
    version: 1, package_file: 'fixture.json', ...PATCH_IDENTITY, repository_path: '/tmp/fixture', origin_sha256: 'd'.repeat(64),
    expected_base_sha: 'e'.repeat(40), expected_base_tree: 'f'.repeat(40), contract_sha256: '1'.repeat(64),
    work_revision: 0, authority_epoch: 0, allowlist: ['requirements.txt'], request_path: '/tmp/fixture',
  } });
}

function seedPatchClaim(h: ServerHarness, jobId: string): void {
  h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-patch-creation-claimed', jobId, payload: {
    version: 1, ...PATCH_IDENTITY, repository_path: '/tmp/fixture', expected_base_sha: 'e'.repeat(40), expected_base_tree: 'f'.repeat(40),
    producer_host: 'fixture-host', producer_pid: 17,
  } });
}

function seedPatchedSetup(h: ServerHarness, jobId: string): void {
  const producer = { version: 1, ...PATCH_IDENTITY, ...PATCH_LANE, producer_host: 'fixture-host', producer_pid: 17, creation_token_sha256: '3'.repeat(64) };
  h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-patch-started', jobId, payload: { ...producer, base_tree: 'f'.repeat(40) } });
  h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-patch-applied', jobId, payload: { ...producer, before_tree: 'f'.repeat(40), after_tree: '4'.repeat(40), changed_paths: ['requirements.txt'] } });
  const command = { setup_index: 0, command_sha256: '2'.repeat(64) };
  h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-setup-started', jobId, payload: { ...producer, ...command } });
  h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-setup-spawned', jobId, payload: { ...producer, ...command, pid: 19, process_group_id: 19 } });
  h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-setup-process-settled', jobId, payload: { ...producer, ...command, exit_code: 0, signal: null, timed_out: false, stopped: false } });
  h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-setup-succeeded', jobId, payload: { version: 1, ...PATCH_IDENTITY, ...PATCH_LANE,
    before_tree: 'f'.repeat(40), patched_tree: '4'.repeat(40), manifest_blob: null, setup_made: [] } });
}

async function patchReadback(h: ServerHarness, jobId: string): Promise<Record<string, unknown>> {
  const response = await call(h.port, 'GET', `/api/dispatch/jobs/${jobId}/prebootstrap-patch`, undefined, TOKEN);
  expect(response.status).toBe(200);
  return response.json as Record<string, unknown>;
}

describe('prebootstrap dependency patch readback', () => {
  it('reads two admission receipts as conflicted_admission_receipts', async () => {
    const h = await boot();
    try {
      seedPatchAdmission(h, 'job-patch-table');
      h.ledger.appendCustomEvent({ kind: 'job.prebootstrap-patch-admitted', jobId: 'job-patch-table', payload: { version: 1, ...PATCH_IDENTITY } });
      expect(await patchReadback(h, 'job-patch-table')).toMatchObject({ state: 'conflicted_admission_receipts', worker_admission: 'unproven' });
    } finally { await h.close(); }
  });

  it('reads a creation claim with no lane receipt as creation_claimed_not_started_or_unknown', async () => {
    const h = await boot();
    try {
      seedPatchAdmission(h, 'job-patch-table');
      seedPatchClaim(h, 'job-patch-table');
      const body = await patchReadback(h, 'job-patch-table');
      expect(body).toMatchObject({ state: 'creation_claimed_not_started_or_unknown', worker_admission: 'unproven', unmatched_receipt_count: 0 });
      expect(String(body['recovery'])).toMatch(/^Do not replay/u);
    } finally { await h.close(); }
  });

  it('counts a lane receipt for another package as unmatched and reads the lane as conflicted', async () => {
    const h = await boot();
    try {
      seedPatchAdmission(h, 'job-patch-table');
      seedPatchClaim(h, 'job-patch-table');
      seedPatchedSetup(h, 'job-patch-table');
      expect(await patchReadback(h, 'job-patch-table')).toMatchObject({ state: 'setup_succeeded', unmatched_receipt_count: 0 });
      h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-patch-failed', jobId: 'job-patch-table', payload: {
        version: 1, ...PATCH_IDENTITY, package_sha256: '9'.repeat(64), ...PATCH_LANE, stage: 'patch', error_class: 'Error', error_sha256: '5'.repeat(64) } });
      expect(await patchReadback(h, 'job-patch-table')).toMatchObject({ state: 'conflicted_receipts_unknown', unmatched_receipt_count: 1 });
    } finally { await h.close(); }
  });

  it('reads two worker spawns as a conflicted worker admission', async () => {
    const h = await boot();
    try {
      seedPatchAdmission(h, 'job-patch-table');
      seedPatchClaim(h, 'job-patch-table');
      seedPatchedSetup(h, 'job-patch-table');
      const spawned = { worktree: PATCH_LANE.worktree_path, branch: PATCH_LANE.branch };
      h.ledger.appendCustomEvent({ kind: 'job.minion-spawned', jobId: 'job-patch-table', payload: { agentId: 'minion-1', ...spawned } });
      expect(await patchReadback(h, 'job-patch-table')).toMatchObject({ state: 'setup_succeeded', worker_admission: 'recorded' });
      h.ledger.appendCustomEvent({ kind: 'job.minion-spawned', jobId: 'job-patch-table', payload: { agentId: 'minion-2', ...spawned } });
      expect(await patchReadback(h, 'job-patch-table')).toMatchObject({ state: 'conflicted_receipts_unknown', worker_admission: 'conflicted' });
    } finally { await h.close(); }
  });


  it('returns authenticated append-only state without inferring producer cessation or replay authority', async () => {
    const h = await boot();
    try {
      h.ledger.addJob({ id: 'job-patch-readback', repo: 'fixture', title: 'patch readback', briefing: 'synthetic' });
      h.ledger.appendCustomEvent({ kind: 'job.prebootstrap-patch-admitted', jobId: 'job-patch-readback', payload: {
        version: 1, package_file: 'fixture.json', package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64),
        intake_identity_sha256: 'c'.repeat(64), repository_path: '/tmp/fixture', origin_sha256: 'd'.repeat(64),
        expected_base_sha: 'e'.repeat(40), expected_base_tree: 'f'.repeat(40), contract_sha256: '1'.repeat(64),
        work_revision: 0, authority_epoch: 0, allowlist: ['requirements.txt'],
      } });
      h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-patch-creation-claimed', jobId: 'job-patch-readback', payload: {
        version: 1, package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64),
        intake_identity_sha256: 'c'.repeat(64), repository_path: '/tmp/fixture',
        expected_base_sha: 'e'.repeat(40), expected_base_tree: 'f'.repeat(40),
      } });
      h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-patch-started', jobId: 'job-patch-readback', payload: {
        version: 1, package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64), intake_identity_sha256: 'c'.repeat(64),
        worktree_path: '/tmp/lane', branch: 'gru/job-patch-readback', base_sha: 'e'.repeat(40), base_tree: 'f'.repeat(40),
      } });
      const unauthenticated = await call(h.port, 'GET', '/api/dispatch/jobs/job-patch-readback/prebootstrap-patch');
      expect(unauthenticated.status).toBe(401);
      const response = await call(h.port, 'GET', '/api/dispatch/jobs/job-patch-readback/prebootstrap-patch', undefined, TOKEN);
      expect(response.status).toBe(200);
      expect(field(response.json, 'state')).toBe('patch_in_progress_or_unknown');
      expect(field(response.json, 'worker_admission')).toBe('unproven');
      expect(field<readonly unknown[]>(response.json, 'setup_producers')).toHaveLength(0);
      expect(String(field(response.json, 'recovery'))).toMatch(/Do not replay/u);
      h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-patch-applied', jobId: 'job-patch-readback', payload: {
        version: 1, package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64), intake_identity_sha256: 'c'.repeat(64),
        worktree_path: '/tmp/lane', branch: 'gru/job-patch-readback', base_sha: 'e'.repeat(40),
        base_tree: 'f'.repeat(40),
      } });
      h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-setup-started', jobId: 'job-patch-readback', payload: {
        setup_index: 0, command_sha256: '2'.repeat(64), producer_host: 'fixture-host', producer_pid: 17,
        package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64), intake_identity_sha256: 'c'.repeat(64), worktree_path: '/tmp/lane',
        branch: 'gru/job-patch-readback', base_sha: 'e'.repeat(40),
      } });
      h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-setup-spawned', jobId: 'job-patch-readback', payload: {
        setup_index: 0, command_sha256: '2'.repeat(64), worktree_path: '/tmp/lane', pid: 19, process_group_id: 19, producer_host: 'fixture-host',
        package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64), intake_identity_sha256: 'c'.repeat(64), branch: 'gru/job-patch-readback', base_sha: 'e'.repeat(40),
      } });
      const inProgress = await call(h.port, 'GET', '/api/dispatch/jobs/job-patch-readback/prebootstrap-patch', undefined, TOKEN);
      expect(field(inProgress.json, 'state')).toBe('setup_in_progress_or_unknown');
      const producers = field<readonly Record<string, unknown>[]>(inProgress.json, 'setup_producers');
      expect(producers[0]).toMatchObject({ producer_state: 'unknown', setup_index: 0, spawn: { pid: 19, process_group_id: 19 }, outcome: null });
      h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-setup-process-settled', jobId: 'job-patch-readback', payload: {
        setup_index: 0, command_sha256: '2'.repeat(64), worktree_path: '/tmp/lane', exit_code: 9, signal: null, timed_out: false, stopped: false,
        package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64), intake_identity_sha256: 'c'.repeat(64), branch: 'gru/job-patch-readback', base_sha: 'e'.repeat(40),
      } });
      h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-setup-failed', jobId: 'job-patch-readback', payload: {
        setup_index: 0, worktree_path: '/tmp/lane', branch: 'gru/job-patch-readback', base_sha: 'e'.repeat(40),
        package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64), intake_identity_sha256: 'c'.repeat(64), error_sha256: '2'.repeat(64),
      } });
      const failed = await call(h.port, 'GET', '/api/dispatch/jobs/job-patch-readback/prebootstrap-patch', undefined, TOKEN);
      expect(field(failed.json, 'state')).toBe('setup_failed');
      expect(field(failed.json, 'worker_admission')).toBe('unproven');
      const failedProducers = field<readonly Record<string, unknown>[]>(failed.json, 'setup_producers');
      expect(failedProducers[0]).toMatchObject({ producer_state: 'child_exit_result_recorded_group_state_unknown', outcome: { exit_code: 9, timed_out: false } });
      h.ledger.appendCustomEvent({ kind: 'worktree.prebootstrap-setup-succeeded', jobId: 'job-patch-readback', payload: {
        package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64), intake_identity_sha256: 'c'.repeat(64), worktree_path: '/tmp/lane',
        branch: 'gru/job-patch-readback', base_sha: 'e'.repeat(40),
      } });
      const contradictory = await call(h.port, 'GET', '/api/dispatch/jobs/job-patch-readback/prebootstrap-patch', undefined, TOKEN);
      expect(field(contradictory.json, 'state')).toBe('conflicted_receipts_unknown');
      const missing = await call(h.port, 'GET', '/api/dispatch/jobs/missing/prebootstrap-patch', undefined, TOKEN);
      expect(missing.status).toBe(404);
    } finally { await h.close(); }
  });
});

describe('prebootstrap dependency patch request admission', () => {
  it('returns an observational readback link rather than a pre-admission refusal after dispatch failure', async () => {
    const h = await boot();
    try {
      h.ledger.addJob({ id: 'http-patch-dispatch-failed', repo: 'fixture', title: 'patch failure', briefing: 'authorized' });
      h.ledger.appendCustomEvent({ kind: 'job.prebootstrap-patch-admitted', jobId: 'http-patch-dispatch-failed', payload: {
        package_sha256: 'a'.repeat(64), request_payload_sha256: 'b'.repeat(64),
      } });
      vi.spyOn(h.dispatch, 'dispatch').mockRejectedValue(new PreBootstrapPatchError('dispatch_failed',
        'pre-bootstrap dispatch failed (WorktreeSetupError; error_sha256=cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc); use authenticated prebootstrap readback'));
      const response = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'http-patch-dispatch-failed', repo_path: '/tmp/synthetic', title: 'patch failure', briefing: 'authorized',
        prebootstrap_patch: { package_file: 'fixture.json', package_sha256: 'a'.repeat(64) },
      }, TOKEN);
      expect(response.status).toBe(409);
      expect(field(response.json, 'error')).toBe('prebootstrap_patch_dispatch_failed');
      expect(field(response.json, 'readback')).toBe('/api/dispatch/jobs/http-patch-dispatch-failed/prebootstrap-patch');
      expect(field(response.json, 'retry_authorized')).toBe(false);
      const readback = await call(h.port, 'GET', '/api/dispatch/jobs/http-patch-dispatch-failed/prebootstrap-patch', undefined, TOKEN);
      expect(field(readback.json, 'state')).toBe('admitted_not_started_or_unknown');
    } finally { await h.close(); }
  });

  it('refuses an explicit commissioner on a patched lane but not the request\'s by', async () => {
    const h = await boot();
    try {
      const request = { repo_path: '/tmp/synthetic', title: 'patch', briefing: 'explicit',
        prebootstrap_patch: { package_file: 'fixture.json', package_sha256: 'a'.repeat(64) } };
      const withBy = await call(h.port, 'POST', '/api/dispatch', { ...request, job_id: 'http-patch-by', by: 'gru' }, TOKEN);
      expect(withBy.status).toBe(422);
      expect(field<string>(withBy.json, 'code')).toBe('package_unavailable');
      const explicit = await call(h.port, 'POST', '/api/dispatch', { ...request, job_id: 'http-patch-commissioner', commissioner: 'gru' }, TOKEN);
      expect(explicit.status).toBe(422);
      expect(field<string>(explicit.json, 'code')).toBe('lane_unsupported');
      expect(h.ledger.getJob('http-patch-by')).toBeNull();
      expect(h.ledger.getJob('http-patch-commissioner')).toBeNull();
    } finally { await h.close(); }
  });

  it('validates the optional package reference before any job row is created', async () => {
    const h = await boot();
    try {
      const invalid = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'http-patch-invalid', repo_path: '/tmp/synthetic', title: 'patch', briefing: 'explicit',
        prebootstrap_patch: { package_file: '../outside.json', package_sha256: 'a'.repeat(64) },
      }, TOKEN);
      expect(invalid.status).toBe(400);
      expect(field<string>(invalid.json, 'error')).toBe('prebootstrap_patch_refused');
      expect(h.ledger.getJob('http-patch-invalid')).toBeNull();

      const unavailable = await call(h.port, 'POST', '/api/dispatch', {
        job_id: 'http-patch-root-unwired', repo_path: '/tmp/synthetic', title: 'patch', briefing: 'explicit',
        prebootstrap_patch: { package_file: 'fixture.json', package_sha256: 'a'.repeat(64) },
      }, TOKEN);
      expect(unavailable.status).toBe(422);
      expect(field<string>(unavailable.json, 'code')).toBe('package_unavailable');
      expect(field<boolean>(unavailable.json, 'retry_authorized')).toBe(false);
      expect(h.ledger.getJob('http-patch-root-unwired')).toBeNull();
    } finally { await h.close(); }
  });
});
