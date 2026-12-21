import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { BoardEngine, type BoardSnapshot } from '../src/board/engine.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { sweepPausedKind } from '../src/worktrees/sweep-card.js';
import type { AgentEventEnvelope } from '../src/runtime/registry.js';
import type { Role } from '../src/config.js';
import type { RepoOverviewView } from '../src/repos/overview.js';
import type { BriefingReviewBoardCounts } from '../src/briefing-review/board.js';
import { storeMedia } from '../src/media/store.js';
import { isValidSnapshot } from '../web/src/lib/board-protocol.js';
import { JOB_TASK_PROFILE_EVENT, taskProfileEventPayload } from '../src/game-dev.js';
import { minimalPng } from './helpers/images.js';

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-board-'));
  cleanupDirs.push(dir);
  return dir;
}

/** Build an envelope the registry tap would emit. */
function envelope(
  agentId: string,
  role: Role,
  event: AgentEventEnvelope['event'],
): AgentEventEnvelope {
  return {
    agentId,
    role,
    sessionFile: `/tmp/sessions/${role}/x.jsonl`,
    phase: 'event',
    event,
  };
}

/** The old page's check of `snapshot.decisions`: the same checks as v1.1.1's
 * `isValidDecisionStatus` (web/src/lib/board-protocol.ts). */
function oldPageAcceptsDecisions(value: unknown): boolean {
  const isRecord = (input: unknown): input is Record<string, unknown> => typeof input === 'object' && input !== null;
  return isRecord(value) &&
    typeof value.enabled === 'boolean' &&
    typeof value.status === 'string' &&
    ['disabled', 'checking', 'ready', 'degraded'].includes(value.status) &&
    (value.reason === null || typeof value.reason === 'string') &&
    typeof value.model === 'string' &&
    typeof value.endpoint === 'string' &&
    typeof value.credentialPresent === 'boolean' &&
    typeof value.credentialSource === 'string' &&
    ['none', 'environment', 'file'].includes(value.credentialSource) &&
    (value.checkedAt === null || typeof value.checkedAt === 'string') &&
    typeof value.incarnation === 'string' && value.incarnation.length > 0 &&
    Number.isSafeInteger(value.generation) &&
    Number(value.generation) >= 0;
}

describe('board engine — adapter events → ledger events → board state', () => {
  let api: LedgerApi;
  let bus: EventBus;
  let engine: BoardEngine;

  beforeAll(() => {
    const db = new LedgerDb(tmpDir());
    bus = new EventBus();
    api = new LedgerApi(db.handle, { bus });
    // E7: the notification center owns derivation (FYI rows land once,
    // at event time); the engine renders the durable table.
    new NotificationCenter({ ledger: api, bus });
    engine = new BoardEngine({ ledger: api, bus });
  });

  // Jev is removed and the board no longer reads `decisions`, but a board
  // tab left open across the update runs the old page, whose snapshot check
  // (copied below from v1.1.1's web/src/lib/board-protocol.ts) refuses a
  // snapshot without it: the tab would freeze under "Board unavailable"
  // until reloaded. The server sends a fixed "off" field for one release;
  // this pin goes with OLD_PAGE_DECISIONS_FIELD in the release after.
  it('keeps the fixed decisions field a board tab opened before the update requires', () => {
    const decisions: unknown = engine.snapshot().decisions;
    expect(decisions).toEqual({
      enabled: false,
      status: 'disabled',
      reason: 'disabled',
      model: '~typesafe/jev-latest',
      endpoint: 'https://openrouter.ai/api/alpha/decisions',
      credentialPresent: false,
      credentialSource: 'none',
      checkedAt: null,
      incarnation: 'jev-removed',
      generation: 0,
    });
    expect(oldPageAcceptsDecisions(decisions)).toBe(true);
    expect(oldPageAcceptsDecisions(undefined)).toBe(false);
  });

  it('a spawned agent lands in the ledger + snapshot agent rail', () => {
    engine.onRuntimeEvent({ agentId: 'gru-main', role: 'gru', sessionFile: null, phase: 'spawned' });
    const snapshot = engine.snapshot();
    expect(snapshot.agents.some((a) => a.id === 'gru-main' && a.role === 'gru')).toBe(true);
  });

  it('state + turn events map to agent rows: streaming during a turn, idle at end', () => {
    engine.onRuntimeEvent({ agentId: 'silas-ops', role: 'silas', sessionFile: null, phase: 'spawned' });
    engine.onRuntimeEvent(envelope('silas-ops', 'silas', { type: 'state', state: 'idle' }));
    engine.onRuntimeEvent(envelope('silas-ops', 'silas', { type: 'turn_start' }));
    engine.onRuntimeEvent(envelope('silas-ops', 'silas', { type: 'text_delta', delta: 'x' }));
    let agent = api.getAgent('silas-ops');
    expect(agent?.state).toBe('idle'); // deltas do not change state rows
    engine.onRuntimeEvent(envelope('silas-ops', 'silas', { type: 'state', state: 'streaming' }));
    expect(api.getAgent('silas-ops')?.state).toBe('streaming');
    engine.onRuntimeEvent(envelope('silas-ops', 'silas', { type: 'turn_end' }));
    agent = api.getAgent('silas-ops');
    expect(agent?.state).toBe('idle');
  });

  it('an agent spawned BEFORE the engine attached is registered on its first event (late subscriber)', () => {
    engine.onRuntimeEvent(envelope('bob-dream', 'bob', { type: 'state', state: 'idle' }));
    expect(api.getAgent('bob-dream')?.role).toBe('bob');
  });

  it('lens-chip lifecycle: pending → live on turn_start → done on outcome; 9 chips by default', () => {
    const job = api.addJob({ id: 'engine-job', repo: 'demo-repo', title: 'Lifecycle job' });
    api.setJobStatus(job.id, 'working');
    const round = api.addRound({ jobId: job.id, targetRef: 'sha-abc' });
    expect(round.lenses.length).toBe(9);
    // Spawn + bind lens agents for two lenses.
    engine.onRuntimeEvent({ agentId: 'lens-blind', role: 'perkins', sessionFile: null, phase: 'spawned' });
    engine.onRuntimeEvent({ agentId: 'lens-edge', role: 'perkins', sessionFile: null, phase: 'spawned' });
    api.registerAgent({ id: 'lens-blind', role: 'perkins', roundId: round.id, label: 'lens: blind' });
    api.registerAgent({ id: 'lens-edge', role: 'perkins', roundId: round.id, label: 'lens: edge' });
    api.bindLens(round.id, 'blind', 'lens-blind');
    api.bindLens(round.id, 'edge', 'lens-edge');
    // Live turns flip their chips live.
    engine.onRuntimeEvent(envelope('lens-blind', 'perkins', { type: 'turn_start' }));
    engine.onRuntimeEvent(envelope('lens-edge', 'perkins', { type: 'turn_start' }));
    let current = api.getRound(round.id);
    expect(current?.lenses.find((c) => c.lens === 'blind')?.state).toBe('live');
    expect(current?.lenses.find((c) => c.lens === 'edge')?.state).toBe('live');
    expect(current?.lenses.find((c) => c.lens === 'security')?.state).toBe('pending'); // untouched
    // Outcome resolves one lens; the other keeps streaming.
    engine.onRuntimeEvent({ agentId: 'lens-blind', role: 'perkins', sessionFile: null, phase: 'disposed' });
    api.setLensOutcome(round.id, 'blind', 'done', 'verdict json recorded');
    current = api.getRound(round.id);
    expect(current?.lenses.find((c) => c.lens === 'blind')?.state).toBe('done');
    expect(current?.lenses.find((c) => c.lens === 'edge')?.state).toBe('live');
  });

  it('an errored lens agent flips its chip error (event-derived)', () => {
    const job = api.addJob({ id: 'err-job', repo: 'demo-repo', title: 'Error path' });
    const round = api.addRound({ jobId: job.id, lenses: ['solo'] });
    engine.onRuntimeEvent({ agentId: 'lens-solo', role: 'perkins', sessionFile: null, phase: 'spawned' });
    api.registerAgent({ id: 'lens-solo', role: 'perkins', roundId: round.id });
    api.bindLens(round.id, 'solo', 'lens-solo');
    engine.onRuntimeEvent(envelope('lens-solo', 'perkins', { type: 'turn_start' }));
    engine.onRuntimeEvent(
      envelope('lens-solo', 'perkins', { type: 'state', state: 'error', error: 'provider cap' }),
    );
    const current = api.getRound(round.id);
    expect(current?.lenses.find((c) => c.lens === 'solo')?.state).toBe('error');
  });

  it('a fatal adapter error records an agent.error event and surfaces a notification', () => {
    engine.onRuntimeEvent(
      envelope('lens-solo', 'perkins', { type: 'error', error: 'connection lost', fatal: true }),
    );
    const events = api.listEvents();
    expect(
      events.some(
        (e) => e.kind === 'agent.error' && (e.payload as { error: string }).error === 'connection lost',
      ),
    ).toBe(true);
    const notifications = engine.notifications();
    expect(
      notifications.some(
        (n) => n.kind === 'agent.error' && n.routing === 'fyi' && (n.detail ?? '').includes('connection lost'),
      ),
    ).toBe(true);
  });

  it('snapshot is repo-grouped with rounds + lens chips; blocked jobs raise notifications', () => {
    api.setJobStatus('err-job', 'blocked');
    const snapshot: BoardSnapshot = engine.snapshot();
    const demoRepo = snapshot.repos.find((r) => r.name === 'demo-repo');
    expect(demoRepo).toBeDefined();
    const jobIds = demoRepo?.jobs.map((j) => j.id) ?? [];
    expect(jobIds).toContain('engine-job');
    expect(jobIds).toContain('err-job');
    const engineJob = demoRepo?.jobs.find((j) => j.id === 'engine-job');
    expect(engineJob?.rounds[0]?.lenses.filter((c) => c.state === 'done' || c.state === 'live').length).toBe(2);
    expect(snapshot.notifications.some((n) => n.title.includes('blocked') && n.routing === 'fyi')).toBe(true);
    // Other repos form their own groups.
    api.addJob({ id: 'solo-job', repo: 'website', title: 'Copy pass' });
    expect(engine.snapshot().repos.some((r) => r.name === 'website')).toBe(true);
  });

  it('board state REBUILDS from the ledger alone (engine restart parity)', () => {
    const db2 = new LedgerDb(cleanupDirs[0] as string);
    const bus2 = new EventBus();
    const api2 = new LedgerApi(db2.handle, { bus: bus2 });
    const engine2 = new BoardEngine({ ledger: api2, bus: bus2 });
    const snapshot = engine2.snapshot();
    const job = snapshot.repos.flatMap((r) => r.jobs).find((j) => j.id === 'engine-job');
    expect(job?.status).toBe('working');
    const chips = job?.rounds[0]?.lenses ?? [];
    expect(chips.find((c) => c.lens === 'blind')?.state).toBe('done');
    expect(chips.find((c) => c.lens === 'edge')?.state).toBe('live');
    expect(snapshot.agents.some((a) => a.id === 'gru-main' && a.role === 'gru')).toBe(true);
    db2.close();
  });

  it('change listeners fire on bus events (the WS push trigger)', () => {
    let fired = 0;
    const unsubscribe = engine.onChange(() => {
      fired += 1;
    });
    api.addJob({ id: 'change-job', repo: 'demo-repo', title: 'Trigger' });
    expect(fired).toBe(1);
    unsubscribe();
    api.addJob({ id: 'after-unsub', repo: 'demo-repo', title: 'No trigger' });
    expect(fired).toBe(1);
  });

  it('E6 r1: a TAP-shape agent (registered WITHOUT roundId) derives its chip after bindLens alone', () => {
    const job = api.addJob({ id: 'tap-job', repo: 'demo-repo', title: 'Tap wiring' });
    const round = api.addRound({ jobId: job.id, lenses: ['blind'] });
    // Exactly what the registry tap produces at spawn time: no round context.
    engine.onRuntimeEvent({ agentId: 'tap-lens', role: 'perkins', sessionFile: null, phase: 'spawned' });
    // The documented ONE-call wiring: bind the chip to the agent.
    api.bindLens(round.id, 'blind', 'tap-lens');
    // The agent's round row got backfilled — the derivation now finds it.
    expect(api.getAgent('tap-lens')?.roundId).toBe(round.id);
    engine.onRuntimeEvent(envelope('tap-lens', 'perkins', { type: 'turn_start' }));
    expect(api.getRound(round.id)?.lenses.find((c) => c.lens === 'blind')?.state).toBe('live');
    engine.onRuntimeEvent(
      envelope('tap-lens', 'perkins', { type: 'state', state: 'error', error: 'boom' }),
    );
    expect(api.getRound(round.id)?.lenses.find((c) => c.lens === 'blind')?.state).toBe('error');
    // listLensBindings drives the derivation directly (indexed, no scans).
    expect(api.listLensBindings('tap-lens')).toEqual([{ roundId: round.id, lens: 'blind' }]);
  });

  it('a blocked job notification row is durable — it outlives the event window', () => {
    api.addJob({ id: 'old-blocked', repo: 'demo-repo', title: 'Blocked long ago' });
    api.setJobStatus('old-blocked', 'working');
    api.setJobStatus('old-blocked', 'blocked');
    // Push 200+ newer events so the blocked transition leaves any event
    // window — the durable notification ROW keeps the item pinned.
    for (let i = 0; i < 210; i += 1) {
      api.appendCustomEvent({ kind: 'noise', payload: { i } });
    }
    const feed = engine.notifications();
    expect(feed.some((n) => n.title.includes('old-blocked') && n.severity === 'error')).toBe(true);
    // Derivation fired exactly once at event time.
    expect(feed.filter((n) => n.title.includes('old-blocked')).length).toBe(1);
  });

  it('E7 r1-16: a breaker-stopped agent renders its supervision state on the board (degraded board)', () => {
    engine.onRuntimeEvent({ agentId: 'stopped-minion', role: 'minion', sessionFile: null, phase: 'spawned' });
    const supervised = new BoardEngine({
      ledger: api,
      bus,
      supervisionFor: (agentId) =>
        agentId === 'stopped-minion'
          ? {
              agentId,
              role: 'minion',
              slotId: null,
              state: 'stopped',
              restarts: 3,
              breakerOpen: true,
              stopReason: 'crash loop',
              openTurn: false,
              openToolCalls: 0,
              lastEventAt: '2026-09-18T00:00:00.000Z',
              lastFileBytes: 0,
            }
          : null,
    });
    const snapshot = supervised.snapshot();
    const row = snapshot.agents.find((a) => a.id === 'stopped-minion');
    expect(row?.supervision).toMatchObject({ state: 'stopped', restarts: 3, breakerOpen: true, stopReason: 'crash loop' });
    // Unsupervised agents carry null — the UI renders no chip for them.
    const plain = supervised.snapshot().agents.find((a) => a.id === 'gru-main');
    expect(plain?.supervision).toBeNull();
  });

  it('a ledger hiccup never takes the runtime path down (observer isolation)', () => {
    // Unknown agent + no registration possible is the failure shape; the
    // engine must swallow + continue (logged), not throw upward.
    expect(() =>
      engine.onRuntimeEvent(envelope('never-spawned', 'minion', { type: 'turn_start' })),
    ).not.toThrow();
    // Late-subscriber registration rescued it.
    expect(api.getAgent('never-spawned')).not.toBeNull();
  });
});

describe('board engine — liveness-first rail and job trackers', () => {
  function fresh(): { api: LedgerApi; bus: EventBus; engine: BoardEngine } {
    const db = new LedgerDb(tmpDir());
    const bus = new EventBus();
    const api = new LedgerApi(db.handle, { bus });
    return { api, bus, engine: new BoardEngine({ ledger: api, bus }) };
  }

  it('projects heist metadata and retains full worker/job IDs through observer lifecycle', () => {
    const { api, engine } = fresh();
    const job = api.addJob({ id: 'wake-crew', repo: 'fixture', title: 'Full wake-up alert contract', displayName: 'wake alerts' });
    api.registerAgent({ id: 'full-worker-uuid-dec9', role: 'minion', jobId: job.id });
    engine.onRuntimeEvent({ agentId: 'full-worker-uuid-dec9', role: 'minion', sessionFile: '/session', phase: 'spawned' });
    api.setAgentState('full-worker-uuid-dec9', 'idle');
    api.setAgentState('full-worker-uuid-dec9', 'disposed');
    expect(engine.snapshot().repos.flatMap((repo) => repo.jobs).find((row) => row.id === job.id)).toMatchObject({ title: job.title, displayName: 'wake alerts' });
    expect(engine.snapshot().agents.find((row) => row.id === 'full-worker-uuid-dec9')).toMatchObject({ jobId: job.id, state: 'disposed', sessionFile: '/session' });
  });

  it('projects the parent job of a megaminion (and null for a top-level heist)', () => {
    const { api, engine } = fresh();
    api.addJob({ id: 'impl', repo: 'fixture', title: 'Implementation' });
    api.addJob({
      id: 'impl-review-blind',
      repo: 'fixture',
      title: 'Review (blind)',
      deliverable: 'review',
      targetRef: 'https://github.com/acme/fixture/pull/1',
      targetSha: 'c3f3b35',
      parentJobId: 'impl',
    });
    const jobs = engine.snapshot().repos.flatMap((repo) => repo.jobs);
    expect(jobs.find((row) => row.id === 'impl')?.parentJobId).toBeNull();
    expect(jobs.find((row) => row.id === 'impl-review-blind')?.parentJobId).toBe('impl');
  });

  it('sorts the rail by liveness before role: disposed gru BELOW streaming perkins; streaming above idle', () => {
    const { api, engine } = fresh();
    api.registerAgent({ id: 'chat-gru', role: 'gru' });
    api.setAgentState('chat-gru', 'disposed');
    api.registerAgent({ id: 'lens-perkins', role: 'perkins' });
    api.setAgentState('lens-perkins', 'streaming');
    api.registerAgent({ id: 'ops-silas', role: 'silas' });
    api.setAgentState('ops-silas', 'idle');
    api.registerAgent({ id: 'err-perkins', role: 'perkins' });
    api.setAgentState('err-perkins', 'error');
    api.registerAgent({ id: 'spawn-bob', role: 'bob' }); // spawning
    const ids = engine.snapshot().agents.map((agent) => agent.id);
    // The observed bug: a disposed gru epoch outranked a streaming lens.
    expect(ids.indexOf('lens-perkins')).toBeLessThan(ids.indexOf('ops-silas'));
    expect(ids.indexOf('lens-perkins')).toBeLessThan(ids.indexOf('chat-gru'));
    expect(ids.indexOf('spawn-bob')).toBeLessThan(ids.indexOf('ops-silas'));
    expect(ids.indexOf('ops-silas')).toBeLessThan(ids.indexOf('err-perkins'));
    expect(ids.indexOf('err-perkins')).toBeLessThan(ids.indexOf('chat-gru'));
  });

  it('breaks liveness ties by role order, then newest activity', () => {
    const { api, engine } = fresh();
    for (const [id, role] of [
      ['minion-a', 'minion'],
      ['gru-a', 'gru'],
      ['silas-a', 'silas'],
      ['bob-a', 'bob'],
    ] as const) {
      api.registerAgent({ id, role });
      api.setAgentState(id, 'idle');
    }
    expect(engine.snapshot().agents.map((agent) => agent.id)).toEqual([
      'gru-a',
      'silas-a',
      'minion-a',
      'bob-a',
    ]);
    api.registerAgent({ id: 'minion-b', role: 'minion' });
    api.setAgentState('minion-b', 'idle');
    // minion-b's state change is newer — it leads minion-a inside the band.
    expect(engine.snapshot().agents.map((agent) => agent.id)).toEqual([
      'gru-a',
      'silas-a',
      'minion-b',
      'minion-a',
      'bob-a',
    ]);
  });

  it('lane strip + round trackers carry branch, base sha, attempts, blockers and activity from the record', () => {
    const { api, engine } = fresh();
    const job = api.addJob({ id: 'track-job', repo: 'demo-repo', title: 'Tracked' });
    api.setJobStatus(job.id, 'working');
    api.registerWorktree({
      id: job.id,
      kind: 'job',
      repoPath: '/repos/demo-repo',
      repoName: 'demo-repo',
      path: '/worktrees/demo-repo/job-track-job',
      branch: 'gru/track-job',
      sha: 'abc123base',
      jobId: job.id,
    });
    const round = api.addRound({ jobId: job.id, targetRef: 'abc123base' });
    // One lens attempt, then a retry with the attempt-suffixed label.
    api.registerAgent({ id: 'lens-blind-1', role: 'perkins', label: 'blind:001', roundId: round.id, jobId: job.id });
    api.registerAgent({ id: 'lens-blind-2', role: 'perkins', label: 'blind:001#2', roundId: round.id, jobId: job.id });
    api.registerAgent({ id: 'lens-edge-1', role: 'perkins', label: 'edge:001', roundId: round.id, jobId: job.id });
    api.setAgentState('lens-blind-2', 'streaming');
    api.setLensOutcome(round.id, 'blind', 'done', 'blocker — two unsafe retries remain');
    api.setLensOutcome(round.id, 'edge', 'done', 'clean — nothing found');
    const view = engine.snapshot().repos.flatMap((repo) => repo.jobs).find((entry) => entry.id === job.id);
    expect(view?.lane).toMatchObject({ branch: 'gru/track-job', sha: 'abc123base', status: 'active' });
    expect(view?.lastAgentActivity).not.toBeNull();
    const roundView = view?.rounds[0];
    expect(roundView?.lensAttempts).toEqual([
      { lens: 'blind', attempts: 2 },
      { lens: 'edge', attempts: 1 },
    ]);
    expect(roundView?.blockers).toBe(1);
    expect(roundView?.lenses.find((chip) => chip.lens === 'blind')?.verdict).toBe('blocker');
    expect(roundView?.lenses.find((chip) => chip.lens === 'edge')?.verdict).toBe('clean');
  });

  it('counts a charged ledger start with NO registered child as a started attempt (gh-169 P11)', () => {
    const { api, engine } = fresh();
    const job = api.addJob({ id: 'charged-job', repo: 'demo-repo', title: 'Charged' });
    api.setJobStatus(job.id, 'working');
    api.registerWorktree({
      id: job.id,
      kind: 'job',
      repoPath: '/repos/demo-repo',
      repoName: 'demo-repo',
      path: '/worktrees/demo-repo/job-charged-job',
      branch: 'gru/charged-job',
      sha: 'ab12cdbase',
      jobId: job.id,
    });
    const round = api.addRound({ jobId: job.id, targetRef: 'ab12cdbase' });
    // The specialist start was journaled (the budget authority) but the
    // spawn crashed before any agent row existed: the attempt still
    // counts, and the MAX merge never lets it fall back to zero.
    api.appendCustomEvent({
      kind: 'round.specialist-started',
      jobId: job.id,
      roundId: round.id,
      payload: { lens: 'blind', attempt: 1, originRoundId: round.id },
    });
    const view = engine.snapshot().repos.flatMap((repo) => repo.jobs).find((entry) => entry.id === job.id);
    expect(view?.rounds[0]?.lensAttempts).toEqual([{ lens: 'blind', attempts: 1 }]);
    // A later registered child for the SAME lens never doubles the count
    // (MAX, not sum).
    api.registerAgent({ id: 'sp-blind-late', role: 'perkins', label: 'blind', roundId: round.id, jobId: job.id });
    const after = engine.snapshot().repos.flatMap((repo) => repo.jobs).find((entry) => entry.id === job.id);
    expect(after?.rounds[0]?.lensAttempts).toEqual([{ lens: 'blind', attempts: 1 }]);
  });

  it('counts a ledger-only RETRY as ×2 with a single registered child (gh-169 R4-8)', () => {
    const { api, engine } = fresh();
    const job = api.addJob({ id: 'retry-job', repo: 'demo-repo', title: 'Retry' });
    api.setJobStatus(job.id, 'working');
    api.registerWorktree({
      id: job.id,
      kind: 'job',
      repoPath: '/repos/demo-repo',
      repoName: 'demo-repo',
      path: '/worktrees/demo-repo/job-retry-job',
      branch: 'gru/retry-job',
      sha: 'cd34efbase',
      jobId: job.id,
    });
    const round = api.addRound({ jobId: job.id, targetRef: 'cd34efbase' });
    // Two charged starts (a retry) in the journal, ONE registered child:
    // the board multiplier must show ×2 from the journal alone.
    for (const attempt of [1, 2] as const) {
      api.appendCustomEvent({
        kind: 'round.specialist-started',
        jobId: job.id,
        roundId: round.id,
        payload: { lens: 'blind', attempt, originRoundId: round.id },
      });
    }
    api.registerAgent({ id: 'sp-blind-only', role: 'perkins', label: 'blind', roundId: round.id, jobId: job.id });
    const view = engine.snapshot().repos.flatMap((repo) => repo.jobs).find((entry) => entry.id === job.id);
    expect(view?.rounds[0]?.lensAttempts).toEqual([{ lens: 'blind', attempts: 2 }]);
  });

  it('counts whole-PR bare-lens specialist attempts (blind, blind#2) alongside legacy lens:chunk labels', () => {
    const { api, engine } = fresh();
    const job = api.addJob({ id: 'whole-job', repo: 'demo-repo', title: 'Whole' });
    api.setJobStatus(job.id, 'working');
    api.registerWorktree({
      id: job.id,
      kind: 'job',
      repoPath: '/repos/demo-repo',
      repoName: 'demo-repo',
      path: '/worktrees/demo-repo/job-whole-job',
      branch: 'gru/whole-job',
      sha: 'def456base',
      jobId: job.id,
    });
    const round = api.addRound({ jobId: job.id, targetRef: 'def456base' });
    // Whole-PR specialists mint bare lens labels; retries append #attempt.
    api.registerAgent({ id: 'sp-blind-1', role: 'perkins', label: 'blind', roundId: round.id, jobId: job.id });
    api.registerAgent({ id: 'sp-blind-2', role: 'perkins', label: 'blind#2', roundId: round.id, jobId: job.id });
    api.registerAgent({ id: 'sp-security-1', role: 'perkins', label: 'security', roundId: round.id, jobId: job.id });
    api.setAgentState('sp-blind-2', 'streaming');
    api.setLensOutcome(round.id, 'blind', 'done', 'clean — lead retained no finding sourced from this specialist');
    api.setLensOutcome(round.id, 'security', 'done', 'not used — lead-owned whole-PR review');
    const view = engine.snapshot().repos.flatMap((repo) => repo.jobs).find((entry) => entry.id === job.id);
    const roundView = view?.rounds[0];
    expect(roundView?.lensAttempts).toEqual([
      { lens: 'blind', attempts: 2 },
      { lens: 'security', attempts: 1 },
    ]);
    // The 'lead' agent label is not a lens and never becomes an attempt.
    api.registerAgent({ id: 'lead-1', role: 'perkins', label: 'lead', roundId: round.id, jobId: job.id });
    const after = engine.snapshot().repos.flatMap((repo) => repo.jobs).find((entry) => entry.id === job.id)?.rounds[0];
    expect(after?.lensAttempts).toEqual([
      { lens: 'blind', attempts: 2 },
      { lens: 'security', attempts: 1 },
    ]);
  });

  it('counts unacked action-required rows from the whole table, not the feed window', () => {
    const { api, engine } = fresh();
    api.recordNotification({ id: 'n-action', kind: 'test.notice', routing: 'action-required', severity: 'error', title: 'Ack me' });
    api.recordNotification({ id: 'n-fyi', kind: 'test.notice', routing: 'fyi', severity: 'info', title: 'FYI' });
    expect(engine.snapshot().unackedActionRequired).toBe(1);
    expect(() => api.ackNotification('n-action', 'web')).toThrow(/require a Gru disposition/);
    expect(engine.snapshot().unackedActionRequired).toBe(1);
    api.disposeMachineNotification('n-action', 'Fixed the cause');
    expect(engine.snapshot().unackedActionRequired).toBe(0);
    const resolved = api.recordNotification({ id: 'n-resolved', kind: 'test.notice', routing: 'action-required', severity: 'error', title: 'Resolved' });
    expect(engine.snapshot().unackedActionRequired).toBe(1);
    api.resolveNotificationsByKindPrefix('test.', 'runtime');
    expect(api.getNotification(resolved.id)?.resolvedAt).not.toBeNull();
    expect(engine.snapshot().unackedActionRequired).toBe(0);
  });

  it('unackedActionRequired counts LIVE rows only — rows bound to terminal (merged/done/binned) jobs are closed receipts', () => {
    const { api, engine } = fresh();
    // An unbound row stays global (no job → cannot be terminal).
    api.recordNotification({ id: 'n-global', kind: 'test.notice', routing: 'action-required', severity: 'error', title: 'Global' });

    const live = api.addJob({ id: 'live-job', repo: 'demo-repo', title: 'Live lane' });
    api.setJobStatus(live.id, 'working');
    api.registerAgent({ id: 'live-minion', role: 'minion', jobId: live.id });
    api.recordNotification({
      id: 'n-live',
      kind: 'test.live.notice',
      routing: 'action-required',
      severity: 'error',
      title: 'Agent live-minion stopped: quota wall',
      agentId: 'live-minion',
    });
    expect(engine.snapshot().unackedActionRequired).toBe(2);

    const merged = api.addJob({ id: 'merged-job', repo: 'demo-repo', title: 'Merged lane' });
    api.registerAgent({ id: 'merged-minion', role: 'minion', jobId: merged.id });
    api.recordNotification({
      id: 'n-merged',
      kind: 'test.merged.notice',
      routing: 'action-required',
      severity: 'error',
      title: 'Leftover escalation on a merged lane',
      agentId: 'merged-minion',
    });
    api.setJobStatus(merged.id, 'working');
    api.setJobStatus(merged.id, 'delivered');
    api.setJobStatus(merged.id, 'in-review');
    api.setJobStatus(merged.id, 'merged');
    // The merged lane's leftover escalation is a closed receipt: the live
    // count drops it while the row itself stays durable in the bell.
    expect(engine.snapshot().unackedActionRequired).toBe(2); // global + live

    const done = api.addJob({ id: 'done-job', repo: 'demo-repo', title: 'Done lane' });
    api.registerAgent({ id: 'done-minion', role: 'minion', jobId: done.id });
    api.recordNotification({
      id: 'n-done',
      kind: 'test.notice',
      routing: 'action-required',
      severity: 'error',
      title: 'Leftover on a done lane',
      agentId: 'done-minion',
    });
    api.setJobStatus(done.id, 'working');
    api.setJobStatus(done.id, 'done');
    expect(engine.snapshot().unackedActionRequired).toBe(2);

    // Nothing was acked or resolved — the record keeps the receipts.
    for (const id of ['n-merged', 'n-done']) {
      const row = api.getNotification(id);
      expect(row?.ackedAt).toBeNull();
      expect(row?.resolvedAt).toBeNull();
    }

    // Merging the live job closes its row the same way.
    api.setJobStatus(live.id, 'delivered');
    api.setJobStatus(live.id, 'in-review');
    api.setJobStatus(live.id, 'merged');
    expect(engine.snapshot().unackedActionRequired).toBe(1); // the unbound global row
  });

  it('the shared live/receipt fixture classifies identically for the chip and the bands', () => {
    // ONE fixture file is consumed by this suite and by
    // web/src/lib/board-signals.test.ts; the SQL live count and the web
    // attribution must agree on the same rows (followup review A4/V4).
    const fixture = JSON.parse(
      readFileSync(join(import.meta.dirname, 'fixtures', 'live-receipt-classification.json'), 'utf-8'),
    ) as {
      readonly jobs: readonly { readonly id: string; readonly status: string }[];
      readonly agents: readonly { readonly id: string; readonly jobId: string }[];
      readonly notifications: readonly {
        readonly id: string;
        readonly kind: string;
        readonly routing: string;
        readonly agentId: string | null;
      }[];
      readonly expected: { readonly liveCount: number; readonly receiptIds: readonly string[] };
    };
    const { api, engine } = fresh();
    for (const job of fixture.jobs) {
      api.addJob({ id: job.id, repo: 'fixture', title: job.id, briefing: 'b' });
      if (job.status === 'working') api.setJobStatus(job.id, 'working');
      if (job.status === 'done') {
        api.setJobStatus(job.id, 'working');
        api.setJobStatus(job.id, 'done');
      }
      if (job.status === 'merged') {
        api.setJobStatus(job.id, 'working');
        api.setJobStatus(job.id, 'delivered');
        api.setJobStatus(job.id, 'in-review');
        api.setJobStatus(job.id, 'merged');
      }
      if (job.status === 'binned') {
        api.setJobStatus(job.id, 'working');
        api.setJobStatus(job.id, 'binned');
      }
    }
    for (const agent of fixture.agents) {
      api.registerAgent({ id: agent.id, role: 'minion', jobId: agent.jobId });
    }
    for (const notification of fixture.notifications) {
      api.recordNotification({
        id: notification.id,
        kind: notification.kind,
        routing: notification.routing as 'action-required' | 'fyi',
        severity: 'error',
        title: notification.id,
        ...(notification.agentId !== null ? { agentId: notification.agentId } : {}),
      });
    }
    expect(api.countLivePendingActionRequired()).toBe(fixture.expected.liveCount);
    // The snapshot classification rides the same rule (SQL + engine agree).
    expect(engine.snapshot().unackedActionRequired).toBe(fixture.expected.liveCount);
    // The durable record keeps the terminal-bound receipts.
    expect(api.countPendingActionRequiredIncludingReceipts()).toBe(
      fixture.expected.liveCount + fixture.expected.receiptIds.length,
    );
  });

  it('counts needs-owner rows separately (the FOR YOU band never borrows the machine queue)', () => {
    const { api, engine } = fresh();
    api.recordNotification({ id: 'n-machine', kind: 'test.notice', routing: 'action-required', severity: 'error', title: 'Machine' });
    api.recordNotification({ id: 'n-owner', kind: 'test.notice', routing: 'needs-owner', severity: 'error', title: 'Owner' });
    let snapshot = engine.snapshot();
    expect(snapshot.unackedActionRequired).toBe(1);
    expect(snapshot.unackedNeedsOwner).toBe(1);
    api.ackNotification('n-owner', 'web');
    snapshot = engine.snapshot();
    expect(snapshot.unackedActionRequired).toBe(1);
    expect(snapshot.unackedNeedsOwner).toBe(0);
  });

  it('keeps pending owner-only stops visible despite thirty newer machine/FYI rows', () => {
    const { api, engine } = fresh();
    const owner = api.recordNotification({ id: 'owner-stop', kind: 'supervision.breaker', routing: 'needs-owner', severity: 'info', title: 'Owner-only re-arm' });
    for (let i = 0; i < 35; i += 1) {
      api.recordNotification({ id: `noise-${i}`, kind: 'noise', routing: i % 2 ? 'fyi' : 'action-required', severity: 'info', title: `Noise ${i}` });
    }
    const snap = engine.snapshot();
    expect(snap.unackedNeedsOwner).toBe(1);
    expect(snap.notifications.find((row) => row.id === owner.id)).toMatchObject({ routing: 'needs-owner', ackedAt: null });
  });

  it('keeps pending machine incidents visible beyond the recent feed while closed rows stay bounded', () => {
    const { api, engine } = fresh();
    api.recordNotification({ id: 'old-machine', kind: 'test.machine', routing: 'action-required', severity: 'error', title: 'Still needs Gru' });
    for (let i = 0; i < 35; i += 1) {
      api.recordNotification({ id: `feed-${i}`, kind: 'noise', routing: 'fyi', severity: 'info', title: `Noise ${i}` });
    }
    expect(engine.snapshot().notifications.find((row) => row.id === 'old-machine')).toMatchObject({ routing: 'action-required', resolvedAt: null });
    api.disposeMachineNotification('old-machine', 'Remediated');
    expect(engine.snapshot().notifications.some((row) => row.id === 'old-machine')).toBe(false);
  });

  it('tracks autonomous wakes from the durable gru.wake events', () => {
    const { api, engine } = fresh();
    expect(engine.snapshot().wakes).toEqual({ count: 0, lastAt: null, deferred: { count: 0, reasons: {}, truncated: false } });
    api.appendCustomEvent({ kind: 'gru.wake', payload: { notification_ids: ['n1'], count: 1 } });
    const first = engine.snapshot().wakes;
    expect(first.count).toBe(1);
    expect(first.lastAt).not.toBeNull();
    api.appendCustomEvent({ kind: 'gru.wake', payload: { notification_ids: ['n2'], count: 1 } });
    expect(engine.snapshot().wakes.count).toBe(2);
  });

  it('tallies deferred wakes by reason from the avoidance stream (issue #219)', () => {
    const { api, engine } = fresh();
    api.appendCustomEvent({ kind: 'gru.wake-deferred', payload: { reason: 'duplicate', notification_id: 'n1', incident_key: 'k1' } });
    api.appendCustomEvent({ kind: 'gru.wake-deferred', payload: { reason: 'covered', notification_id: 'n2', incident_key: 'k2', decision_id: 'd1' } });
    api.appendCustomEvent({ kind: 'gru.wake-deferred', payload: { reason: 'covered', notification_id: 'n3', incident_key: 'k3', decision_id: 'd1' } });
    api.appendCustomEvent({ kind: 'gru.wake-deferred', payload: { reason: 'failed', notification_id: 'n4', incident_key: 'k4' } });
    expect(engine.snapshot().wakes.deferred).toEqual({ count: 4, reasons: { duplicate: 1, covered: 2, failed: 1 }, truncated: false });
    // Unknown reasons tally honestly instead of vanishing.
    api.appendCustomEvent({ kind: 'gru.wake-deferred', payload: { notification_id: 'n5', incident_key: 'k5' } });
    expect(engine.snapshot().wakes.deferred).toEqual({ count: 5, reasons: { duplicate: 1, covered: 2, failed: 1, unknown: 1 }, truncated: false });
  });
});

describe('board engine — FOR YOU owner-PR projection on the snapshot', () => {
  function fresh(now?: () => number): { api: LedgerApi; bus: EventBus; engine: BoardEngine } {
    const db = new LedgerDb(tmpDir());
    const bus = new EventBus();
    const api = new LedgerApi(db.handle, { bus });
    return { api, bus, engine: new BoardEngine({ ledger: api, bus, now }) };
  }

  const SHA = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
  const PR_URL = 'https://github.com/example/demo/pull/7';

  /** Stage one job exactly as the real flow would: in-review + PR + a
   * head-bound approved round + a matching branch-state observation. */
  function stageReadyJob(api: LedgerApi, id: string, sha: string = SHA): void {
    const job = api.addJob({ id, repo: 'demo', title: `Heist ${id}` });
    api.setJobPr(id, PR_URL);
    // The legal staging path: dispatched → working → in-review (a PR on
    // record is exactly what moves a lane into review).
    api.setJobStatus(id, 'working');
    api.setJobStatus(id, 'in-review');
    const round = api.addRound({ jobId: id, targetRef: sha });
    api.setRoundStatus(round.id, 'live');
    api.setRoundVerdict(round.id, 'approved');
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: id,
      payload: {
        repo: 'example/demo',
        branch: `gru/${id}`,
        sha,
        merged: false,
        pr_open: true,
        mergeable_state: 'clean',
        pr_number: 7,
        pr_url: PR_URL,
        merge_commit_sha: null,
        ci: { sha, status: 'green', signature: '', failures: [], checks: ['ci'] },
      },
    });
    void job;
  }

  const MR_HOST = 'gitlab.example.test';
  const MR_PROJECT = 'acme/platform/app';
  const MR_URL = `https://${MR_HOST}/${MR_PROJECT}/-/merge_requests/7`;

  /** Stage one GitLab merge-request job exactly as the real flow would:
   * in-review + MR link + a head-bound approved round + the round's read. */
  function stageReadyGitLabMrJob(api: LedgerApi, id: string, sha: string = SHA, observed: Record<string, unknown> = {}): void {
    api.addJob({ id, repo: 'demo', title: `Heist ${id}` });
    api.setJobPr(id, MR_URL);
    api.setJobStatus(id, 'working');
    api.setJobStatus(id, 'in-review');
    const round = api.addRound({ jobId: id, targetRef: sha });
    api.setRoundStatus(round.id, 'live');
    api.setRoundVerdict(round.id, 'approved');
    api.appendCustomEvent({
      kind: 'gitlab.mr-observed',
      jobId: id,
      roundId: round.id,
      payload: {
        host: MR_HOST,
        project: MR_PROJECT,
        mr_iid: 7,
        state: 'opened',
        head_sha: sha,
        mergeable: 'clean',
        head_pipeline: {
          id: 4242, sha, status: 'success', source: 'merge_request_event',
          web_url: `https://${MR_HOST}/${MR_PROJECT}/-/pipelines/4242`,
        },
        round_id: round.id,
        ...observed,
      },
    });
  }

  it('A1: ships one provider-tagged ownerPrs row for an exact-head ready GitLab merge request', () => {
    const { api, engine } = fresh();
    stageReadyGitLabMrJob(api, 'job-gl');
    const rows = engine.snapshot().ownerPrs;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ jobId: 'job-gl', prUrl: MR_URL, sha: SHA, provider: 'gitlab' });
  });

  it('renders a GitHub ready PR and a GitLab ready MR in one snapshot, sorted by job id', () => {
    const { api, engine } = fresh();
    stageReadyJob(api, 'job-b');
    stageReadyGitLabMrJob(api, 'job-a');
    const rows = engine.snapshot().ownerPrs;
    expect(rows.map((row) => `${row.jobId}:${row.provider}`)).toEqual(['job-a:gitlab', 'job-b:github']);
  });

  it('offers no merge GC is making by itself, and offers every one GC left to the owner (#702)', () => {
    let clock = Date.now();
    const { api, engine } = fresh(() => clock);
    stageReadyJob(api, 'job-a');
    stageReadyJob(api, 'job-b');
    stageReadyJob(api, 'job-c');
    // job-a: GC asked GitHub to merge this head and has no answer yet.
    api.appendCustomEvent({ kind: 'merge.auto-requested', jobId: 'job-a', payload: { head: SHA, pr: 7 } });
    // job-b: GC merged this head; the poll has not yet seen it merged.
    api.appendCustomEvent({ kind: 'merge.auto-requested', jobId: 'job-b', payload: { head: SHA, pr: 7 } });
    api.appendCustomEvent({ kind: 'merge.auto-merged', jobId: 'job-b', payload: { head: SHA, pr: 7 } });
    // job-c: GC asked, and GitHub refused: it is the owner's again.
    api.appendCustomEvent({ kind: 'merge.auto-requested', jobId: 'job-c', payload: { head: SHA, pr: 7 } });
    api.appendCustomEvent({ kind: 'merge.auto-left', jobId: 'job-c', payload: { head: SHA, pr: 7, reason: 'github_refused' } });
    expect(engine.snapshot().ownerPrs.map((row) => row.jobId)).toEqual(['job-c']);
    // A throttled request was never taken: the row shows again.
    api.appendCustomEvent({ kind: 'merge.auto-throttled', jobId: 'job-a', payload: { head: SHA, pr: 7 } });
    expect(engine.snapshot().ownerPrs.map((row) => row.jobId)).toEqual(['job-a', 'job-c']);
    // A request with no answer hides the row for 5 minutes, then the owner is offered it again.
    stageReadyJob(api, 'job-d');
    api.appendCustomEvent({ kind: 'merge.auto-requested', jobId: 'job-d', payload: { head: SHA, pr: 7 } });
    clock = Date.parse(api.latestJobEvent('job-d', 'merge.auto-requested')!.ts) + 5 * 60 * 1000 - 1;
    expect(engine.snapshot().ownerPrs.map((row) => row.jobId)).toEqual(['job-a', 'job-c']);
    clock += 1;
    expect(engine.snapshot().ownerPrs.map((row) => row.jobId)).toEqual(['job-a', 'job-c', 'job-d']);
    // A merge GC made stays hidden however long ago it was.
    clock += 24 * 60 * 60 * 1000;
    expect(engine.snapshot().ownerPrs.map((row) => row.jobId)).not.toContain('job-b');
  });

  it('drops the GitLab row when the MR is merged after the approval', () => {
    const { api, engine } = fresh();
    stageReadyGitLabMrJob(api, 'job-gl-merged', SHA, { state: 'merged', mergeable: 'unknown' });
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('drops the GitLab row when the MR is closed without a merge', () => {
    const { api, engine } = fresh();
    stageReadyGitLabMrJob(api, 'job-gl-closed', SHA, { state: 'closed', mergeable: 'unknown' });
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('drops the GitLab row when the MR is conflicted (mergeability not clean)', () => {
    const { api, engine } = fresh();
    stageReadyGitLabMrJob(api, 'job-gl-conflict', SHA, { mergeable: 'not-clean' });
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('drops the GitLab row when the MR has no head pipeline', () => {
    const { api, engine } = fresh();
    stageReadyGitLabMrJob(api, 'job-gl-no-pipeline', SHA, { head_pipeline: null });
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('drops the GitLab row when the pipeline ran at an older head', () => {
    const { api, engine } = fresh();
    stageReadyGitLabMrJob(api, 'job-gl-old-pipeline', SHA, {
      head_pipeline: { id: 4243, sha: 'ffff0000aaaa1111bbbb2222cccc3333dddd4444', status: 'success', source: 'merge_request_event', web_url: null },
    });
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('drops the GitLab row when a newer read failed', () => {
    const { api, engine } = fresh();
    stageReadyGitLabMrJob(api, 'job-gl-read-failed');
    api.appendCustomEvent({
      kind: 'gitlab.mr-read-failed',
      jobId: 'job-gl-read-failed',
      payload: { host: MR_HOST, project: MR_PROJECT, mr_iid: 7, error_kind: 'timeout', detail: 'timed out', round_id: 'round-1' },
    });
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('drops the GitLab row once the observation is older than the 24h evidence bound', () => {
    let now = Date.now();
    const { api, engine } = fresh(() => now);
    stageReadyGitLabMrJob(api, 'job-gl-stale');
    // No GitLab poll exists: the newest read ages out instead of certifying
    // forever. The bound comes from the engine's clock seam, not `Date.now()`.
    now += 24 * 60 * 60 * 1000 + 60_000;
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('ships one ownerPrs row for the exact-head ready job (stable id, job order)', () => {
    const { api, engine } = fresh();
    stageReadyJob(api, 'job-b');
    stageReadyJob(api, 'job-a');
    const snap = engine.snapshot();
    expect(snap.ownerPrs.map((row) => row.id)).toEqual(['owner-pr:job-a', 'owner-pr:job-b']);
    expect(snap.ownerPrs[0]).toMatchObject({ jobId: 'job-a', prUrl: PR_URL, sha: SHA });
  });

  it('PR media: a ready row carries its head-bound captures, the web validator accepts the snapshot, and off means none', () => {
    const { api, bus } = fresh();
    const dataDir = tmpDir();
    stageReadyJob(api, 'job-media');
    storeMedia({ dataDir, ledger: api, jobId: 'job-media', headSha: 'b'.repeat(40), caption: 'Older head', role: 'after', bytes: minimalPng() });
    const current = storeMedia({ dataDir, ledger: api, jobId: 'job-media', headSha: SHA, caption: 'New card', role: 'after', bytes: minimalPng() });
    let config = { enabled: true, publish: 'autonomous' as const };
    const wired = new BoardEngine({ ledger: api, bus, prMedia: () => config, prMediaPublishing: () => false });
    const snap = wired.snapshot();
    expect(snap.ownerPrs[0]?.media).toEqual({
      headSha: SHA,
      items: [{ id: current.id, kind: 'image', mediaType: 'image/png', role: 'after', caption: 'New card', bytes: current.bytes, capturedBy: 'minion' }],
      superseded: 1,
      publication: { state: 'off', at: null, detail: 'publishing runs on the Silas signal poll, which is off on this instance' },
      coverage: null,
    });
    expect(isValidSnapshot(JSON.parse(JSON.stringify(snap)) as unknown)).toBe(true);
    config = { enabled: false, publish: 'autonomous' };
    expect(wired.snapshot().ownerPrs[0]).not.toHaveProperty('media');
    expect(new BoardEngine({ ledger: api, bus }).snapshot().ownerPrs[0]).not.toHaveProperty('media');
  });

  it('drops the row when the head moves after the approval (stale CI/verdict at the old sha)', () => {
    const { api, engine } = fresh();
    stageReadyJob(api, 'job-moved', SHA);
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: 'job-moved',
      payload: {
        repo: 'example/demo',
        branch: 'gru/job-moved',
        sha: 'ffff0000aaaa1111bbbb2222cccc3333dddd4444',
        merged: false,
        pr_open: true,
        // The FIXED poll writes null here: GitHub had not computed
        // mergeability for the new head, and the old head's 'clean' no
        // longer certifies it.
        mergeable_state: null,
        pr_number: 7,
        pr_url: PR_URL,
        merge_commit_sha: null,
        ci: null,
      },
    });
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('keeps a delta READY gated until its final whole-change pass closes', () => {
    const { api, engine } = fresh();
    // (a) ONLY the pre-commit marker exists: a crash between the verdict
    // commit and the review event must not expose owner-ready.
    stageReadyJob(api, 'job-marker-only');
    api.appendCustomEvent({
      kind: 'round.final-pass-required',
      jobId: 'job-marker-only',
      roundId: api.listRounds('job-marker-only').at(-1)!.id,
      payload: { targetSha: SHA, reviewScope: 'delta' },
    });
    expect(engine.snapshot().ownerPrs).toEqual([]);

    // (b) ONLY the review-event flag exists (legacy/post-commit shape).
    stageReadyJob(api, 'job-event-only');
    api.appendCustomEvent({
      kind: 'round.perkins-review',
      jobId: 'job-event-only',
      roundId: api.listRounds('job-event-only').at(-1)!.id,
      payload: { canonicalVerdict: 'READY TO MERGE', reviewScope: 'delta', finalPassRequired: true },
    });
    expect(engine.snapshot().ownerPrs).toEqual([]);

    // (c) The whole-scope round closes and its review event carries no
    // pending flag: the newest round is whole and owner-ready.
    stageReadyJob(api, 'job-final-pass');
    api.appendCustomEvent({
      kind: 'round.final-pass-required',
      jobId: 'job-final-pass',
      roundId: api.listRounds('job-final-pass').at(-1)!.id,
      payload: { targetSha: SHA, reviewScope: 'delta' },
    });
    expect(engine.snapshot().ownerPrs).toEqual([]);
    const finalRound = api.addRound({ jobId: 'job-final-pass', targetRef: SHA });
    api.setRoundStatus(finalRound.id, 'live');
    api.setRoundVerdict(finalRound.id, 'approved');
    api.appendCustomEvent({
      kind: 'round.perkins-review',
      jobId: 'job-final-pass',
      roundId: finalRound.id,
      payload: { canonicalVerdict: 'READY TO MERGE', reviewScope: 'whole' },
    });
    expect(engine.snapshot().ownerPrs.map((row) => row.id)).toEqual(['owner-pr:job-final-pass']);
  });

  it('ships an integration READY that retained whole-complete coverage without a whole replay', () => {
    const { api, engine } = fresh();
    stageReadyJob(api, 'job-integration');
    // The integration round reviewed the advanced-base candidate, retained
    // whole-complete prior coverage, and recorded it: no final-pass marker and
    // no finalPassRequired — the head itself is owner-ready.
    api.appendCustomEvent({
      kind: 'round.perkins-review',
      jobId: 'job-integration',
      roundId: api.listRounds('job-integration').at(-1)!.id,
      payload: { canonicalVerdict: 'READY TO MERGE', reviewScope: 'integration', coverageComplete: true },
    });
    const rows = engine.snapshot().ownerPrs;
    expect(rows.map((row) => row.id)).toEqual(['owner-pr:job-integration']);
    expect(rows[0]).toMatchObject({ jobId: 'job-integration', sha: SHA });
  });

  it('withholds a partial-coverage integration READY until the whole pass closes, across an interrupted pass', () => {
    const { api, engine } = fresh();
    stageReadyJob(api, 'job-integration-partial');
    const round = api.listRounds('job-integration-partial').at(-1)!;
    api.appendCustomEvent({
      kind: 'round.final-pass-required',
      jobId: 'job-integration-partial',
      roundId: round.id,
      payload: { targetSha: SHA, reviewScope: 'integration' },
    });
    api.appendCustomEvent({
      kind: 'round.perkins-review',
      jobId: 'job-integration-partial',
      roundId: round.id,
      payload: { canonicalVerdict: 'READY TO MERGE', reviewScope: 'integration', finalPassRequired: true },
    });
    expect(engine.snapshot().ownerPrs).toEqual([]);

    // The chained whole pass is INTERRUPTED: a newer, non-verdict-posted round
    // must keep the debt visible (and the projection closed).
    const interrupted = api.addRound({ jobId: 'job-integration-partial', targetRef: SHA });
    api.setRoundStatus(interrupted.id, 'live');
    api.setRoundStatus(interrupted.id, 'aborted');
    expect(engine.snapshot().ownerPrs).toEqual([]);

    // A later whole-scope READY at the same head closes the obligation.
    const whole = api.addRound({ jobId: 'job-integration-partial', targetRef: SHA });
    api.setRoundStatus(whole.id, 'live');
    api.setRoundVerdict(whole.id, 'approved');
    api.appendCustomEvent({
      kind: 'round.perkins-review',
      jobId: 'job-integration-partial',
      roundId: whole.id,
      payload: { canonicalVerdict: 'READY TO MERGE', reviewScope: 'whole', coverageComplete: true },
    });
    expect(engine.snapshot().ownerPrs.map((row) => row.id)).toEqual(['owner-pr:job-integration-partial']);
  });

  it('drops the row when the job takes a hold (blocked) or a newer round is changes-requested', () => {
    const { api, engine } = fresh();
    stageReadyJob(api, 'job-hold');
    api.setJobStatus('job-hold', 'blocked');
    expect(engine.snapshot().ownerPrs).toEqual([]);

    stageReadyJob(api, 'job-rejected');
    const round = api.addRound({ jobId: 'job-rejected', targetRef: SHA });
    api.setRoundStatus(round.id, 'live');
    api.setRoundVerdict(round.id, 'changes-requested');
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('settles the row only on confirmed merged state, never on a link click', () => {
    const { api, engine } = fresh();
    stageReadyJob(api, 'job-merged');
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: 'job-merged',
      payload: {
        repo: 'example/demo',
        branch: 'gru/job-merged',
        sha: SHA,
        merged: true,
        pr_open: false,
        mergeable_state: 'clean',
        pr_number: 7,
        pr_url: PR_URL,
        merge_commit_sha: 'abcd0000abcd0000abcd0000abcd0000abcd0000',
        ci: { sha: SHA, status: 'green', signature: '', failures: [], checks: ['ci'] },
      },
    });
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('FOR YOU r1: drops the row when the PR closes WITHOUT merging (close-after-ready transition)', () => {
    const { api, engine } = fresh();
    stageReadyJob(api, 'job-closed');
    // The PR is closed on GitHub but never merged: only the explicitly-open
    // gate settles it now — the row must not survive on stale readiness.
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: 'job-closed',
      payload: {
        repo: 'example/demo',
        branch: 'gru/job-closed',
        sha: SHA,
        merged: false,
        pr_open: false,
        mergeable_state: 'clean',
        pr_number: 7,
        pr_url: PR_URL,
        merge_commit_sha: null,
        ci: { sha: SHA, status: 'green', signature: '', failures: [], checks: ['ci'] },
      },
    });
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('FOR YOU r1: a legacy branch-state event without pr_open fails closed until the poll re-observes', () => {
    const { api, engine } = fresh();
    // Exactly stageReadyJob but with the pre-r1 payload (no pr_open key) —
    // an event written before this change parses to prOpen null and must
    // not qualify; the next poll tick rewrites the cursor with the status.
    const job = api.addJob({ id: 'job-legacy', repo: 'demo', title: 'Heist job-legacy' });
    api.setJobPr('job-legacy', PR_URL);
    api.setJobStatus('job-legacy', 'working');
    api.setJobStatus('job-legacy', 'in-review');
    const round = api.addRound({ jobId: 'job-legacy', targetRef: SHA });
    api.setRoundStatus(round.id, 'live');
    api.setRoundVerdict(round.id, 'approved');
    api.appendCustomEvent({
      kind: 'github.branch-state',
      jobId: 'job-legacy',
      payload: {
        repo: 'example/demo',
        branch: 'gru/job-legacy',
        sha: SHA,
        merged: false,
        mergeable_state: 'clean',
        pr_number: 7,
        pr_url: PR_URL,
        merge_commit_sha: null,
        ci: { sha: SHA, status: 'green', signature: '', failures: [], checks: ['ci'] },
      },
    });
    void job;
    expect(engine.snapshot().ownerPrs).toEqual([]);
  });

  it('keeps an old pending owner stop AND a fresh ownerPrs row in one snapshot (distinct classes coexist)', () => {
    const { api, engine } = fresh();
    stageReadyJob(api, 'job-ready');
    api.recordNotification({
      id: 'old-owner-stop',
      kind: 'supervision.breaker',
      routing: 'needs-owner',
      severity: 'info',
      title: 'Owner-only re-arm',
    });
    for (let i = 0; i < 35; i += 1) {
      api.recordNotification({ id: `feed-${i}`, kind: 'noise', routing: 'fyi', severity: 'info', title: `Noise ${i}` });
    }
    const snap = engine.snapshot();
    expect(snap.unackedNeedsOwner).toBe(1);
    expect(snap.notifications.find((row) => row.id === 'old-owner-stop')).toMatchObject({ ackedAt: null });
    expect(snap.ownerPrs.map((row) => row.jobId)).toEqual(['job-ready']);
  });

  it('the main assembly binds the supervisor stop truth into the board engine (assembly alarm)', () => {
    // Twelve-followthrough A3: the waiting-chip truth rides a main.ts
    // closure; engine unit tests inject their own supervisionFor and the
    // browser gate runs against the mock, so dropping the production
    // binding stayed green. This is the repo's established source-drift
    // alarm pattern (the same shape as the driver/notifier pins).
    const mainSource = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(mainSource).toMatch(
      /new BoardEngine\(\{[\s\S]*?supervisionFor:\s*\(agentId\)\s*=>\s*supervisor\?\.viewFor\(agentId\)\s*\?\?\s*null/,
    );
  });

  it('the main assembly binds the owner-decision surfaces into their producers (assembly alarm)', () => {
    // Owner release 2026-10-11: the disposition→re-arm binding, the
    // port-squat boot clearance, the legacy owner-row migration and the
    // sweep-completion resolution all live in main.ts closures. Unit tests
    // on both sides inject the seam, so dropping a production binding
    // stayed green — this source-drift pin is the repo's established
    // assembly-alarm shape.
    const mainSource = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(mainSource).toMatch(/onNotificationDisposition:\s*bindSupervisorNotificationDisposition\(supervisorLive\)/u);
    expect(mainSource).toMatch(/supervisorLive\.setActiveReviewProbe\(\(jobId\) => wave\.activeReview\(jobId\) !== null\)/u);
    expect(mainSource).toMatch(/notifications\.resolveExactKind\('port-squat', 'service-boot'\)/u);
    expect(mainSource).toMatch(/notifications\.resolveExactKind\('roll-port-squat', 'service-boot'\)/u);
    expect(mainSource).toMatch(/reconcileLegacyOwnerAttention\(\{/u);
    // #486: the completed sweep settles exactly its own lane's cards.
    expect(mainSource).toMatch(/onSwept: \(\{ worktree \}\) => \{[\s\S]{0,600}settleSweptLaneCards\(\{ ledger, log: [^}]+\}, worktree\.id\);/u);
    // Both sides of the coupling: the posted kind template must carry the
    // same `worktree-sweep-paused:<id>:<pause>` shape the resolver strips
    // (#486: the card is posted by postSweepPausedCard, named by its pause).
    expect(mainSource).toMatch(/postSweepPausedCard\(\{ ledger, notifications, log: [^}]+\}, \{ worktree, pauseId, details \}\)/u);
    expect(mainSource).toMatch(/new SweepDecisionFollower\(\{/u);
    expect(sweepPausedKind('lane-a', 'pause-1')).toBe('worktree-sweep-paused:lane-a:pause-1');
  });

  it('bounds the snapshot to the newest receipt window while live rows stay complete (D3)', () => {
    // Owner decision D3: closed receipts stay unacked forever by design, so
    // the unbounded scan must carry live rows only plus a bounded receipt
    // window; the paged route serves older receipts on demand.
    const dir = mkdtempSync(join(tmpdir(), 'gru-d3-'));
    const db = new LedgerDb(dir);
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    try {
      ledger.addJob({ id: 'job-d3', repo: 'r', title: 'D3', briefing: 'b' });
      ledger.setJobStatus('job-d3', 'working');
      ledger.registerAgent({ id: 'minion-d3', role: 'minion', jobId: 'job-d3' });
      const center = new NotificationCenter({ ledger, bus });
      for (let i = 0; i < 35; i += 1) {
        center.post({
          kind: `receipt-${i}`,
          routing: 'action-required',
          severity: 'error',
          title: `receipt ${i}`,
          agentId: 'minion-d3',
        });
      }
      center.post({ kind: 'live-row', routing: 'action-required', severity: 'error', title: 'live row' });
      ledger.setJobStatus('job-d3', 'delivered');
      ledger.setJobStatus('job-d3', 'in-review');
      ledger.setJobStatus('job-d3', 'merged');
      const engine = new BoardEngine({ ledger, bus });
      const snapshot = engine.snapshot();
      expect(
        snapshot.notifications.filter((row) => row.agentId === 'minion-d3' && row.ackedAt === null),
      ).toHaveLength(30);
      expect(snapshot.notifications.some((row) => row.title === 'live row')).toBe(true);
      expect(engine.isClosedReceipt('minion-d3')).toBe(true);
      expect(engine.isClosedReceipt(null)).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('board engine — managed repository overview wiring', () => {
  it('carries the late-bound repository overview view additively and defaults to null when unwired', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-repo-overview-'));
    const db = new LedgerDb(dir);
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    try {
      const view: RepoOverviewView = { rows: [] };
      const wired = new BoardEngine({ ledger, bus, repoOverview: () => view });
      expect(wired.snapshot().repoOverview).toEqual(view);
      const unwired = new BoardEngine({ ledger, bus });
      expect(unwired.snapshot().repoOverview).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('carries the Break Room block additively and defaults to null when lessons are off', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-break-room-'));
    const db = new LedgerDb(dir);
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    try {
      const view = {
        date: '2026-12-19',
        lesson: { chapter: 'ops', chapterTitle: 'Ops chapter', slug: 'retry-bounded', text: 'Keep retries bounded.' },
        giphyApiKey: null,
        card: { adage: 'Knocking harder will not open a door that is locked until morning.', source: 'gru' as const, gif: [] },
      };
      const wired = new BoardEngine({ ledger, bus, breakRoom: () => view });
      expect(wired.snapshot().breakRoom).toEqual(view);
      expect(isValidSnapshot(wired.snapshot())).toBe(true);
      const unwired = new BoardEngine({ ledger, bus });
      expect(unwired.snapshot().breakRoom).toBeNull();
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the main assembly binds, starts and stops the managed repository overview tracker (assembly alarm)', () => {
    // The same source-drift alarm shape as the supervisor-stop binding: the
    // engine unit tests inject their own producer, so dropping the
    // production tracker stayed green without this pin.
    const mainSource = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(mainSource).toMatch(/createManagedRepoOverviewTracker\(config,/);
    // GitLab rows (#480) are observed only through the wired glab port;
    // without it every production GitLab row reads "not wired".
    expect(mainSource).toContain('gitlabApi: new GitLabRepoOverviewApi(),');
    expect(mainSource).toContain('const resolveIntakeRepos = live.intake;');
    expect(mainSource).toContain('managedRepos: resolveIntakeRepos');
    const runtimeSource = readFileSync(join(import.meta.dirname, '..', 'src', 'repos', 'runtime.ts'), 'utf8');
    expect(runtimeSource).toMatch(/managedRepos:\s*config\.managedRepos/);
    // #712 decorates each row with whether GC merges code there by itself,
    // and the board's Undo reaches the same merger.
    expect(mainSource).toMatch(/repoOverview:\s*\(\)\s*=>\s*\{\s*const view = repoOverview\.view\(\);/);
    expect(mainSource).toContain('return { rows: view.rows.map((row) => ({ ...row, merge: merger.repositoryLabel(row) })) };');
    expect(mainSource).toMatch(/undoAutoMerge: \(id\) => \{[\s\S]{0,200}return autoMerger\.undo\(id\);/u);
    expect(mainSource).toMatch(/autoMerge: \(autoMerger = new AutoMerger\(\{[\s\S]{0,400}reviewedHost: new GhReviewedApi\(\),/u);
    expect(mainSource).toMatch(/repoOverview\.start\(\)/);
    // The default-branch CI alert (#446) is fed by the tracker, and the
    // tracker starts only once the notification center and the watch exist
    // (a first pass before them would be lost to the alert).
    expect(mainSource).toContain('onDefaultBranchRuns: (observation) => defaultBranchCi.observe(observation)');
    const centerAt = mainSource.indexOf('const notifications = new NotificationCenter(');
    const watchAt = mainSource.indexOf('const defaultBranchCi = new DefaultBranchCiWatch(');
    const startAt = mainSource.indexOf('repoOverview.start()');
    expect(centerAt).toBeGreaterThan(0);
    expect(watchAt).toBeGreaterThan(centerAt);
    expect(startAt).toBeGreaterThan(watchAt);
    expect(mainSource.indexOf('repoOverview.start()', startAt + 1)).toBe(-1);
    // The stop moved into the extracted shutdown orchestration (issue #341),
    // which main.ts invokes; the alarm follows the production wiring.
    const shutdownSource = readFileSync(join(import.meta.dirname, '..', 'src', 'service-shutdown.ts'), 'utf8');
    expect(shutdownSource).toMatch(/state\.repoOverview\?\.stop\(\)/);
  });
});


describe('GH-305 shared mailbox board readback', () => {
  it('projects child attention independently of terminal parent and keeps delivery-only receipts unresolved', () => {
    const db = new LedgerDb(tmpDir());
    const bus = new EventBus();
    const api = new LedgerApi(db.handle, { bus });
    try {
      api.addJob({ id: 'parent', repo: 'r', title: 'parent' });
      api.setJobStatus('parent', 'working');
      api.setJobStatus('parent', 'done');
      api.addJob({ id: 'child', repo: 'r', title: 'child', parentJobId: 'parent', deliverable: 'review' });
      api.setJobStatus('child', 'blocked');
      const engine = new BoardEngine({ ledger: api, bus });
      const item = engine.snapshot().mailbox.items[0]!;
      expect(item.jobId).toBe('child');
      engine.mailbox.received(item.id, item.basis, 'wake', 'accepted-turn');
      expect(engine.snapshot().mailbox.items[0]?.state).toBe('needs-gru');
      expect(engine.snapshot().mailbox.counts).toMatchObject({ threads: 1, incidents: 0, notifications: 0 });
      expect(engine.snapshot().mailbox).toEqual(engine.mailbox.snapshot());
    } finally { db.close(); }
  });
});

describe('board engine — Nefario briefing-review wiring (GH-505)', () => {
  it('maps the briefing-review counts onto the wire block with the configured stage, and sends null when unwired', () => {
    const db = new LedgerDb(tmpDir());
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    try {
      const counts = (): BriefingReviewBoardCounts => ({ armed: 2, round: 3, tier: 'high', verdictsToday: 1, caught: 4, refusalsToday: 0 });
      const stageOne = new BoardEngine({ ledger, bus, briefingReview: counts, briefingReviewStage: 1 });
      expect(stageOne.snapshot().briefingReview).toEqual({ ...counts(), stage: 'advisory' });
      const stageTwo = new BoardEngine({ ledger, bus, briefingReview: counts, briefingReviewStage: 2 });
      expect(stageTwo.snapshot().briefingReview).toMatchObject({ stage: 'high' });
      const stageThree = new BoardEngine({ ledger, bus, briefingReview: counts, briefingReviewStage: 3 });
      expect(stageThree.snapshot().briefingReview).toMatchObject({ stage: 'high+medium' });
      const stageAuto = new BoardEngine({ ledger, bus, briefingReview: counts, briefingReviewStage: 'auto' });
      expect(stageAuto.snapshot().briefingReview).toMatchObject({ stage: 'high+medium' });
      const stageDefault = new BoardEngine({ ledger, bus, briefingReview: counts });
      expect(stageDefault.snapshot().briefingReview).toMatchObject({ stage: 'high+medium' });
      // No wiring (a build without the review): the field is still present,
      // as null, so an old client never reads a missing block as "all clear".
      expect(new BoardEngine({ ledger, bus }).snapshot().briefingReview).toBeNull();
    } finally {
      db.close();
    }
  });

  it('sends null for a failed or truncated review read and still snapshots the rest of the board', () => {
    const db = new LedgerDb(tmpDir());
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    try {
      ledger.addJob({ id: 'job-1', repo: 'demo', title: 'heist' });
      const truncated = new BoardEngine({ ledger, bus, briefingReview: () => null });
      expect(truncated.snapshot().briefingReview).toBeNull();
      expect(truncated.snapshot().repos[0]?.jobs.map((job) => job.id)).toEqual(['job-1']);
      const errors: string[] = [];
      const throwing = new BoardEngine({
        ledger,
        bus,
        briefingReview: () => { throw new Error('review events unreadable'); },
        log: (level, message) => { if (level === 'error') errors.push(message); },
      });
      expect(throwing.snapshot().briefingReview).toBeNull();
      expect(errors).toContain('briefing review view read failed');
    } finally {
      db.close();
    }
  });
});

describe('board engine — the task profile on every game job (#799)', () => {
  it('carries a non-plan game job\'s recorded profile, open or finished, in one batched read; software adds none; a malformed record costs only its row', () => {
    const db = new LedgerDb(tmpDir());
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    try {
      const designer = { profile: 'designer', runtime: 'pi' as const, model: 'astern/astra', thinkingLevel: 'high' };
      const engineer = { profile: 'engineer', runtime: 'claude-code' as const, model: 'opus', thinkingLevel: 'default' };
      for (const id of ['job-direct', 'job-direct-done', 'job-no-record', 'job-bad', 'job-plan']) {
        ledger.addJob({ id, repo: 'game-fixture', title: id, baseBranch: 'main', briefing: 'Look review' });
      }
      ledger.addJob({ id: 'job-soft', repo: 'app', title: 'Software row', baseBranch: 'main', briefing: 'Fix' });
      ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-direct', payload: taskProfileEventPayload(designer) });
      ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-direct-done', payload: taskProfileEventPayload(engineer) });
      ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-bad', payload: { profile: 'designer', runtime: 'no-such-runtime' } });
      // A software job never gets a record; even a stray one is never read.
      ledger.appendCustomEvent({ kind: JOB_TASK_PROFILE_EVENT, jobId: 'job-soft', payload: taskProfileEventPayload(designer) });
      ledger.setJobStatus('job-direct-done', 'working');
      ledger.setJobStatus('job-direct-done', 'done');
      const logs: string[] = [];
      const engine = new BoardEngine({
        ledger, bus, isGameRepo: (repo) => repo === 'game-fixture',
        log: (level, message, fields) => logs.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`),
        // A game plan's build reader has already read its job's record.
        planBuilds: () => ({
          summaries: new Map(),
          jobs: new Map([['job-plan', { planId: 'plan-1', planName: 'A game', key: 'k', title: 'job-plan', requirements: [], gameDev: true as const, profile: 'engineer', taskProfile: engineer }]]),
        }),
      });
      const batched = vi.spyOn(ledger, 'latestJobEventsOfKind');
      const single = vi.spyOn(ledger, 'latestJobEvent');
      const snapshot = engine.snapshot();
      const rows = snapshot.repos.flatMap((repo) => repo.jobs);
      const row = (id: string): (typeof rows)[number] => rows.find((job) => job.id === id)!;
      expect(row('job-direct')).toMatchObject({ gameDev: true, plan: null, taskProfile: designer });
      expect('profile' in row('job-direct')).toBe(false);
      // A finished card keeps the profile it ran on (Settled, Cold).
      expect(row('job-direct-done')).toMatchObject({ status: 'done', taskProfile: engineer });
      expect(row('job-plan')).toMatchObject({ profile: 'engineer', taskProfile: engineer });
      expect(row('job-no-record').gameDev).toBe(true);
      expect('taskProfile' in row('job-no-record')).toBe(false);
      expect('taskProfile' in row('job-soft')).toBe(false);
      expect('gameDev' in row('job-soft')).toBe(false);
      // A malformed record drops only its own row's profile, logged once as an error.
      expect('taskProfile' in row('job-bad')).toBe(false);
      const badLogs = logs.filter((line) => line.includes('job-bad'));
      expect(badLogs).toHaveLength(1);
      expect(badLogs[0]).toMatch(/^error board: task-profile record unreadable/u);
      expect(isValidSnapshot(JSON.parse(JSON.stringify(snapshot)) as unknown)).toBe(true);
      // One batched read for the game jobs no plan reader read; no per-job read.
      const profileReads = batched.mock.calls.filter((call) => call[0] === JOB_TASK_PROFILE_EVENT);
      expect(profileReads).toHaveLength(1);
      expect([...profileReads[0]![1]].sort()).toEqual(['job-bad', 'job-direct', 'job-direct-done', 'job-no-record']);
      expect(single.mock.calls.filter((call) => call[1] === JOB_TASK_PROFILE_EVENT)).toHaveLength(0);
      // The same bad record is not logged again on the next push.
      engine.snapshot();
      expect(logs.filter((line) => line.includes('job-bad'))).toHaveLength(1);

      // A software-only board reads no task profile at all.
      const soloDb = new LedgerDb(tmpDir());
      try {
        const solo = new LedgerApi(soloDb.handle, { bus: new EventBus() });
        solo.addJob({ id: 'job-solo', repo: 'app', title: 'Solo', baseBranch: 'main', briefing: 'x' });
        const soloBatched = vi.spyOn(solo, 'latestJobEventsOfKind');
        const soloSingle = vi.spyOn(solo, 'latestJobEvent');
        const soloSnapshot = new BoardEngine({ ledger: solo, bus: new EventBus(), isGameRepo: () => false }).snapshot();
        expect(soloBatched.mock.calls.filter((call) => call[0] === JOB_TASK_PROFILE_EVENT)).toHaveLength(0);
        expect(soloSingle.mock.calls.filter((call) => call[1] === JOB_TASK_PROFILE_EVENT)).toHaveLength(0);
        expect(JSON.stringify(soloSnapshot)).not.toContain('taskProfile');
      } finally {
        soloDb.close();
      }
    } finally {
      db.close();
    }
  });
});
