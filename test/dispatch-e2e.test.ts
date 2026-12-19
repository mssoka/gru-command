import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerDb } from '../src/ledger/db.js';
import { LedgerApi } from '../src/ledger/api.js';
import { EventBus } from '../src/events/bus.js';
import type { FallbackGateOutcome, WaveOutcome } from '../src/dispatch/perkins.js';

function asWave(outcome: WaveOutcome | FallbackGateOutcome): WaveOutcome {
  if (!('route' in outcome)) return outcome;
  throw new Error(`expected a Perkins wave outcome, got ${outcome.route}`);
}
import { BoardEngine } from '../src/board/engine.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { DispatchService } from '../src/dispatch/service.js';
import { WaveRunner } from '../src/dispatch/perkins.js';
import { fakeWholeSpawner } from './helpers/perkins-whole-double.js';
import type { AgentCapabilities, AgentHandle, AgentState, PromptOptions, RuntimeEvent, SpawnOptions } from '../src/runtime/types.js';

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
 * End-to-end dispatch on a fixture repo (EPICS E8 story 4): briefing →
 * job + worktree + minion rooted in the project (ruling 17) → board arc →
 * PR link → review wave → verdict → release sweep. Generic fixture only.
 */

const PR_URL = 'https://git.example.invalid/fixture-owner/fixture-app/pull/3';

interface FakeHandle extends AgentHandle {
  readonly prompts: { text: string; owner?: string }[];
}

interface DispatchHarness {
  ledger: LedgerApi;
  repo: FixtureRepo;
  worktrees: InMemoryWorktreePort;
  dispatch: DispatchService;
  wave: WaveRunner;
  engine: BoardEngine;
  spawns: { role: Role; options: SpawnOptions }[];
  handles: FakeHandle[];
  poster: { post: ReturnType<typeof vi.fn> };
  cleanup(): void;
}

/** The default minion craft: a stub change COMMITTED inside its assigned
 * worktree — exercising the real git path a dispatched agent uses. */
async function defaultMinionSettle(_text: string, cwd: string): Promise<void> {
  writeFileSync(join(cwd, 'minion-deliverable.txt'), 'stub change delivered\n');
  execFileSync('git', ['-C', cwd, 'add', 'minion-deliverable.txt']);
  execFileSync('git', ['-C', cwd, '-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-m', 'test: deliver minion change'], { stdio: 'ignore' });
}

function makeHandle(id: string, role: Role, settle: (text: string) => Promise<void>, wiredTools: readonly string[] = []): FakeHandle {
  const prompts: { text: string; owner?: string }[] = [];
  const listeners = new Set<(event: RuntimeEvent) => void>();
  return {
    role,
    id,
    sessionFile: null,
    capabilities: FAKE_CAPABILITIES,
    // A hosting runtime (pi) records the session tools it wired (#161).
    ...(wiredTools.length > 0 ? { reviewTools: wiredTools } : {}),
    prompts,
    prompt(text: string, options?: PromptOptions) {
      prompts.push({ text, owner: options?.owner });
      return settle(text);
    },
    async steer() {},
    async followUp() {},
    subscribe(listener: (event: RuntimeEvent) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    health() {
      return { state: 'idle' as AgentState, lastActivity: new Date().toISOString(), sessionFile: null };
    },
    async dispose() {},
  };
}

function makeDispatchHarness(opts: {
  minionSettle?: (text: string, cwd: string) => Promise<void>;
  beforeMinionSpawn?: () => Promise<void>;
} = {}): DispatchHarness {
  const repo = makeFixtureRepo('fixture-app');
  attachBareOrigin(repo);
  const dataDir = mkdtempSync(join(tmpdir(), 'gru-command-e2edata-'));
  const ledgerDb = new LedgerDb(dataDir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(ledgerDb.handle, { bus });
  const engine = new BoardEngine({ ledger, bus });
  const worktrees = new InMemoryWorktreePort(mkdtempSync(join(tmpdir(), 'gru-command-e2ewt-')), ledger);
  const spawns: { role: Role; options: SpawnOptions }[] = [];
  const handles: FakeHandle[] = [];
  const reviewSessions = join(dataDir, 'review-sessions');
  mkdirSync(reviewSessions, { recursive: true });
  const hybrid = fakeWholeSpawner(reviewSessions, { childAnswer: () => '[]' });
  let n = 0;
  const spawner = async (role: Role, options?: SpawnOptions): Promise<AgentHandle> => {
    spawns.push({ role, options: options ?? {} });
    if (role === 'perkins') {
      const handle = await hybrid.spawner(role, options);
      engine.onRuntimeEvent({ agentId: handle.id, role, sessionFile: handle.sessionFile, phase: 'spawned' });
      return handle;
    }
    if (opts.beforeMinionSpawn !== undefined) await opts.beforeMinionSpawn();
    // Issue #161: product-owned parent ids are honored (production
    // adapters bind the handle id to SpawnOptions.agentId).
    const id = options?.agentId ?? `agent-${++n}`;
    const cwd = options?.cwd ?? '';
    const handle = makeHandle(
      id,
      role,
      role === 'minion'
        ? async (text: string) => {
            await (opts.minionSettle ?? defaultMinionSettle)(text, cwd);
            // Every minion turn lands on the PR branch: the review freeze
            // fetches THIS tip, not a recorded lane pointer.
            const branch = execFileSync('git', ['-C', cwd, 'symbolic-ref', '--short', 'HEAD'], { encoding: 'utf-8' }).trim();
            execFileSync('git', ['-C', cwd, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], { stdio: 'ignore' });
          }
        : async () => {},
      (options?.nativeTools ?? []).map((tool) => tool.name),
    );
    handles.push(handle);
    engine.onRuntimeEvent({ agentId: handle.id, role, sessionFile: null, phase: 'spawned' });
    return handle;
  };
  const dispatch = new DispatchService({
    ledger,
    worktrees,
    spawner,
    // Issue #161: every dispatched parent gets the GC-mediated child
    // tools bound to its product-owned identity by closure.
    parentTools: (agentId) => [
      {
        name: 'request_child_worker',
        description: 'commission one tracked child',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ text: JSON.stringify({ child_id: `child-of-${agentId}`, state: 'queued' }) }),
      },
    ],
  });
  const poster = { post: vi.fn(async (input: { readonly targetSha: string; readonly body: string; readonly reviewEvent?: string }) => ({ reviewId: '9001', actor: 'gru-bot', event: enactedFor(input.reviewEvent), commitId: input.targetSha, headSha: input.targetSha, baseSha: 'e2e-delivered-base', bodySha256: createHash('sha256').update(input.body, 'utf8').digest('hex') })) };
  const wave = new WaveRunner({
    ledger,
    worktrees,
    spawner,
    poster,
    reviewArtifactRoot: join(dataDir, 'reviews'),
    prHeadProbe: originHeadProbe(),
  });
  return {
    ledger,
    repo,
    worktrees,
    dispatch,
    wave,
    engine,
    spawns,
    handles,
    poster,
    cleanup(): void {
      ledgerDb.close();
      repo.cleanup();
    },
  };
}

const cleanups: DispatchHarness[] = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!.cleanup();
});

function harness(opts: Parameters<typeof makeDispatchHarness>[0] = {}): DispatchHarness {
  const h = makeDispatchHarness(opts);
  cleanups.push(h);
  return h;
}

describe('end-to-end dispatch (E8 story 4)', () => {
  it('an in-flight initial dispatch owns its lane before spawn and cannot be binned mid-admission', async () => {
    let entered!: () => void;
    let release!: () => void;
    const spawned = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ beforeMinionSpawn: async () => { entered(); await gate; } });
    const starting = h.dispatch.dispatch({
      jobId: 'bin-during-dispatch', repoPath: h.repo.path, title: 'keep the lane honest', briefing: 'finish a fixture',
    });
    await spawned;
    try {
      const before = h.ledger.listJobEvents('bin-during-dispatch');
      expect(h.ledger.getJob('bin-during-dispatch')?.status).toBe('working');
      expect(() => h.ledger.setJobStatus('bin-during-dispatch', 'binned')).toThrow(/live work|initial dispatch/u);
      expect(h.ledger.listJobEvents('bin-during-dispatch')).toEqual(before);
    } finally {
      release();
    }
    const outcome = await starting;
    expect(await outcome.settled).toEqual({ ok: true });
    h.ledger.setAgentState(outcome.agentId, 'idle');
    h.ledger.setJobStatus('bin-during-dispatch', 'binned');
    expect(() => h.ledger.setJobStatus('bin-during-dispatch', 'working')).toThrow(/illegal transition/u);
  });

  it('runs the full heist arc on a fixture repo: briefing → minion on a worktree → board → PR → wave → release', async () => {
    const h = harness();

    // --- Gru authors a briefing; ops hands it off; the minion runs. ---
    const outcome = await h.dispatch.dispatch({
      jobId: 'widget-polish',
      repoPath: h.repo.path,
      title: 'polish the widget',
      displayName: 'widget fix',
      briefing: 'Make the widget polish generic and verify it. Acceptance: tests pass.',
    });
    expect(outcome.job.status).toBe('working');
    expect(await outcome.settled).toEqual({ ok: true });
    // Settle truth (2026-09-22): the settling turn lands `delivered`.
    expect(h.ledger.getJob('widget-polish')).toMatchObject({ status: 'delivered', displayName: 'widget fix', title: 'polish the widget' });
    expect(h.engine.snapshot().repos.flatMap((repo) => repo.jobs).find((job) => job.id === 'widget-polish')).toMatchObject({ displayName: 'widget fix', title: 'polish the widget' });

    // Ruling 17: the minion session is ROOTED IN THE PROJECT WORKTREE.
    const minionSpawn = h.spawns.find((spawn) => spawn.role === 'minion');
    expect(minionSpawn?.options.cwd).toBe(outcome.worktree.path);
    // The briefing contract was delivered, shaped for the lane.
    const minion = h.handles.find((handle) => handle.role === 'minion');
    expect(minion?.prompts[0]?.text).toContain('Dispatch briefing — job widget-polish');
    expect(minion?.prompts[0]?.text).toContain('Acceptance: tests pass.');
    expect(minion?.prompts[0]?.text).toContain(outcome.worktree.branch!);
    // Issue #161: the parent learns its own identity and the GC-mediated
    // child tools — never the operator token.
    expect(minion?.prompts[0]?.text).toContain(`Your agent id: ${minion!.id}`);
    expect(minion?.prompts[0]?.text).toContain('request_child_worker');
    expect(minion?.prompts[0]?.text).toContain('list_child_workers');
    expect(minion?.prompts[0]?.text).not.toContain('pairing token');
    // The spawned session actually carries the tools bound to THAT id.
    const nativeTools = minionSpawn?.options.nativeTools ?? [];
    expect(nativeTools.map((tool) => tool.name)).toEqual(['request_child_worker']);
    expect(minionSpawn?.options.agentId).toBe(minion!.id);
    expect(JSON.parse((await nativeTools[0]!.execute({})).text)).toMatchObject({
      child_id: `child-of-${minion!.id}`,
    });
    // The production registration path declares the parent TOP-LEVEL (a
    // legacy/unknown row would render the wrong parentage).
    expect(h.ledger.getAgent(minion!.id)?.parentage).toBe('top-level');
    // The dispatched contract carries the current non-draft PR rule.
    expect(minion?.prompts[0]?.text).toContain('ordinary, non-draft PR');
    expect(minion?.prompts[0]?.text).toContain('gh pr create without --draft/-d');

    // The lane: branch-for-jobs, registered through the port.
    expect(outcome.worktree.branch).toBe('gru/widget-polish');
    expect(existsSync(outcome.worktree.path)).toBe(true);

    // The minion's stub change landed in ITS lane checkout.
    expect(existsSync(join(outcome.worktree.path, 'minion-deliverable.txt'))).toBe(true);
    expect(readFileSync(join(outcome.worktree.path, 'minion-deliverable.txt'), 'utf-8')).toBe(
      'stub change delivered\n',
    );

    // --- The board shows the arc (repo-grouped, agent attached). ---
    let snapshot = h.engine.snapshot();
    const group = snapshot.repos.find((r) => r.name === 'fixture-app');
    expect(group?.jobs).toHaveLength(1);
    expect(group?.jobs[0]?.status).toBe('delivered');
    expect(group?.jobs[0]?.id).toBe('widget-polish');
    const events = h.ledger.listEvents({ limit: 100 });
    expect(events.some((e) => e.kind === 'job.handoff')).toBe(true);
    expect(events.some((e) => e.kind === 'job.minion-spawned')).toBe(true);
    const delivered = events.find((e) => e.kind === 'job.delivered');
    expect(delivered?.payload).toMatchObject({ agentId: outcome.agentId, source: 'dispatch',
      sha: execFileSync('git', ['rev-parse', outcome.worktree.branch!], { cwd: outcome.worktree.path, encoding: 'utf8' }).trim(),
    });
    const agentRow = h.ledger.getAgent(outcome.agentId);
    expect(agentRow?.jobId).toBe('widget-polish');
    expect(agentRow?.role).toBe('minion');

    // --- The PR link lands; review wave runs; verdict consolidates. ---
    h.dispatch.recordPr('widget-polish', PR_URL);
    expect(h.ledger.getJob('widget-polish')?.prUrl).toBe(PR_URL);
    // A registered PR opens the review window: delivered → in-review.
    expect(h.ledger.getJob('widget-polish')?.status).toBe('in-review');
    const jobHops = h.ledger
      .listEvents({ limit: 100 })
      .filter((e) => e.kind === 'job.status' && e.jobId === 'widget-polish')
      .map((e) => (e.payload as { to: string }).to)
      .reverse();
    expect(jobHops).toEqual(['working', 'delivered', 'in-review']);
    const waveOutcome = asWave(await h.wave.runRound({ jobId: 'widget-polish' }));
    expect(waveOutcome.verdict).toBe('approved');
    expect(waveOutcome.posted).toBe(true);
    expect(h.poster.post).toHaveBeenCalledWith(expect.objectContaining({ prUrl: PR_URL }));

    snapshot = h.engine.snapshot();
    const jobView = snapshot.repos.find((r) => r.name === 'fixture-app')?.jobs[0];
    expect(jobView?.status).toBe('in-review');
    expect(jobView?.rounds[0]?.verdict).toBe('approved');
    expect(jobView?.rounds[0]?.lenses.every((chip) => chip.state === 'done')).toBe(true);
    // The review ran DETACHED (no branch debris in the repo).
    expect(h.repo.git(['branch', '--list'])).not.toContain('r1');

    // --- Release: preserve-first sweep closes the lane. ---
    const release = await h.dispatch.release('widget-polish');
    expect(release?.status).toBe('swept');
    expect(h.dispatch.worktreesFor('widget-polish').every((lane) => lane.status === 'swept')).toBe(true);
  });

  it('blocks the job loudly when the minion cannot be spawned (no half lanes)', async () => {
    const h = harness();
    // Build a dispatch whose spawner always fails.
    const dataDir = mkdtempSync(join(tmpdir(), 'gru-command-e2efail-'));
    const ledgerDb = new LedgerDb(dataDir);
    const ledger = new LedgerApi(ledgerDb.handle, { bus: new EventBus({}) });
    const worktrees = new InMemoryWorktreePort(mkdtempSync(join(tmpdir(), 'gru-command-e2efailwt-')), ledger);
    const dispatch = new DispatchService({
      ledger,
      worktrees,
      spawner: async () => {
        throw new Error('runtime down');
      },
    });
    try {
      await expect(
        dispatch.dispatch({
          jobId: 'job-doomed',
          repoPath: h.repo.path,
          title: 'doomed',
          briefing: 'will not start',
        }),
      ).rejects.toThrowError(/runtime down/);
      expect(ledger.getJob('job-doomed')?.status).toBe('blocked');
      // The half-created lane was swept back out through the port.
      expect(worktrees.getWorktree('job-doomed')?.status).toBe('swept');
    } finally {
      ledgerDb.close();
    }
  });

  it('honors the minion\u2019s briefing completion and failure transitions on the record', async () => {
    const failed = harness({
      minionSettle: async () => {
        throw new Error('turn exploded');
      },
    });
    const outcome = await failed.dispatch.dispatch({
      jobId: 'job-fail',
      repoPath: failed.repo.path,
      title: 'will fail',
      briefing: 'attempt the thing',
    });
    const settled = await outcome.settled;
    expect(settled.ok).toBe(false);
    expect(settled.error).toMatch(/turn exploded/);
    // Settle truth: a failed turn blocks the job (which derives the
    // existing blocked notification through the job.status event).
    expect(failed.ledger.getJob('job-fail')?.status).toBe('blocked');
    const kinds = failed.ledger.listEvents({ limit: 100 }).map((e) => e.kind);
    expect(kinds).toContain('job.minion-error');
  });

  it('a PR registered before the turn settles wins: the settle leaves in-review in place', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({ minionSettle: () => gate });

    const outcome = await h.dispatch.dispatch({
      jobId: 'job-early-pr',
      repoPath: h.repo.path,
      title: 'early PR',
      briefing: 'open the PR before the turn ends',
    });
    expect(h.ledger.getJob('job-early-pr')?.status).toBe('working');
    // The PR link lands mid-turn: working → in-review.
    expect(h.dispatch.recordPr('job-early-pr', PR_URL).status).toBe('in-review');
    release();
    expect(await outcome.settled).toEqual({ ok: true });
    // The delivered event is still recorded, but the newer in-review truth
    // stands — no illegal in-review → delivered hop is forced.
    expect(h.ledger.getJob('job-early-pr')?.status).toBe('in-review');
    expect(h.ledger.listEvents({ limit: 100 }).map((e) => e.kind)).toContain('job.delivered');
  });

  it('a turn that ends while a child it commissioned is owed is a wait, not the delivery: one still working, or one that ended unread; a child it read changes nothing (#161 (6), later turns)', async () => {
    const parentOf = (h: DispatchHarness, jobId: string): string => h.ledger.listImplementerMinions(jobId)[0]!.id;
    const commission = (h: DispatchHarness, jobId: string, key: string): string => {
      const id = `child-${key}`;
      h.ledger.admitChildWorker({ id, parentAgentId: parentOf(h, jobId), jobId, purpose: 'read the code', authority: 'read-only', task: 'Read src/.', idempotencyKey: key });
      return id;
    };
    const waiting: DispatchHarness = harness({ minionSettle: async (text, cwd) => { await defaultMinionSettle(text, cwd); commission(waiting, 'job-waits', 'waits'); } });
    const outcome = await waiting.dispatch.dispatch({ jobId: 'job-waits', repoPath: waiting.repo.path, title: 'waits for a child', briefing: 'ask a child, then wait' });
    expect(await outcome.settled).toEqual({ ok: true });
    expect(waiting.ledger.getJob('job-waits')?.status).toBe('working');
    expect(waiting.ledger.latestJobEvent('job-waits', 'job.delivered')).toBeNull();
    expect(waiting.ledger.listObligations({ jobId: 'job-waits', states: ['open', 'waiting', 'suspended'], limit: 10 })).toEqual([]);

    // A child that ended during the turn is owed until the minion reads its
    // result: unread, the turn waits for the wake that carries it. The
    // waker's mark of its first start is written at boot, before any turn.
    for (const read of [true, false]) {
      const jobId = read ? 'job-read' : 'job-unread';
      const h: DispatchHarness = harness({ minionSettle: async (text, cwd) => {
        await defaultMinionSettle(text, cwd);
        const child = commission(h, jobId, jobId);
        h.ledger.recordChildResult(child, { state: 'done', summary: 'read it', ref: null });
        if (read) h.ledger.recordChildResultsSeen(parentOf(h, jobId), [child], 'list');
      } });
      h.ledger.childWakeEpoch();
      const done = await h.dispatch.dispatch({ jobId, repoPath: h.repo.path, title: 'child ended first', briefing: 'ask a child' });
      expect(await done.settled).toEqual({ ok: true });
      expect(h.ledger.getJob(jobId)?.status, jobId).toBe(read ? 'delivered' : 'working');
      expect(h.ledger.latestJobEvent(jobId, 'job.delivered') !== null, jobId).toBe(read);
    }
  });

  it('a turn that opened its PR is the delivery even while a child still works (#161 (6))', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const h = harness({ minionSettle: () => gate });
    const outcome = await h.dispatch.dispatch({ jobId: 'job-pr-child', repoPath: h.repo.path, title: 'PR and a child', briefing: 'open the PR, ask a child' });
    const parent = h.ledger.listImplementerMinions('job-pr-child')[0]!.id;
    h.ledger.admitChildWorker({ id: 'child-late', parentAgentId: parent, jobId: 'job-pr-child', purpose: 'double-check', authority: 'read-only', task: 'Read src/.', idempotencyKey: 'late' });
    expect(h.dispatch.recordPr('job-pr-child', PR_URL).status).toBe('in-review');
    release();
    expect(await outcome.settled).toEqual({ ok: true });
    expect(h.ledger.getJob('job-pr-child')?.status).toBe('in-review');
    expect(h.ledger.latestJobEvent('job-pr-child', 'job.delivered')).not.toBeNull();
  });

  it('a PR link never resurrects a blocked lane (recording only)', async () => {
    const h = harness();
    h.ledger.addJob({ id: 'job-blocked-pr', repo: 'fixture-app', title: 'blocked lane' });
    h.ledger.setJobStatus('job-blocked-pr', 'working');
    h.ledger.setJobStatus('job-blocked-pr', 'blocked');
    const job = h.dispatch.recordPr('job-blocked-pr', PR_URL);
    expect(job.prUrl).toBe(PR_URL);
    expect(job.status).toBe('blocked');
  });
});
