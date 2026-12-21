import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BriefingReviewService } from '../src/briefing-review/service.js';
import { BRIEFING_REVIEW_DISPATCHED } from '../src/briefing-review/events.js';
import type { BriefingReviewProvenance } from '../src/briefing-review/gate.js';
import { BRIEFING_REVIEW_CAP_ROUTE, lensJobId, type BriefingReviewLens, type BriefingReviewStage, type BriefingReviewTier } from '../src/briefing-review/types.js';
import { DispatchService } from '../src/dispatch/service.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, PipelineConflictError } from '../src/ledger/api.js';
import { LedgerDb, MIGRATIONS } from '../src/ledger/db.js';
import { TaskProfileError, TaskProfileMissingError, type ResolvedTaskProfile } from '../src/game-dev.js';
import type { PipelineCapacityView } from '../src/ledger/pipeline.js';
import { PipelineService, type PipelineDispatchPort, type PipelineServiceOptions } from '../src/dispatch/pipeline.js';
import { NotificationCenter } from '../src/notifications/center.js';
import type { AgentHandle, SpawnOptions } from '../src/runtime/types.js';
import type { AgentEventEnvelope } from '../src/runtime/registry.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';

/**
 * The mechanical pipeline consumer: eligibility order, shared-capacity
 * admission, exclusive-scope serialization, crash/restart reconciliation
 * and the honesty of the projection — all against a real ledger and a
 * fake dispatch port (the real DispatchService owns its own suite).
 */

const cleanupDirs: string[] = [];
const liveServices: PipelineService[] = [];
const fixtures: FixtureRepo[] = [];
afterEach(() => {
  while (liveServices.length > 0) liveServices.pop()!.dispose();
  while (fixtures.length > 0) fixtures.pop()!.cleanup();
  while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

type DispatchMode = 'ok' | 'throw-after-job' | 'throw-before-job' | 'throw-after-handoff';

/** The repo name DispatchService derives from the path: its last segment. */
function repoOf(repoPath: string): string {
  return repoPath.split('/').filter((segment) => segment !== '').at(-1) ?? repoPath;
}

interface Harness {
  readonly dir: string;
  readonly ledger: LedgerApi;
  readonly db: LedgerDb;
  readonly service: PipelineService;
  readonly calls: {
    readonly jobId: string;
    readonly title: string;
    readonly briefing: string;
    readonly briefingReview: BriefingReviewProvenance | undefined;
    readonly profile?: string | undefined;
    readonly acceptedWithoutProfile?: true | undefined;
  }[];
  capacity: PipelineCapacityView;
  mode: DispatchMode;
  /** When set, dispatch yields here (a delayed worktree-creation shape). */
  holdDispatch: Promise<void> | null;
}

interface BootOverrides {
  readonly retryBackoffMs?: number;
  readonly budget?: { acquire: (signal?: AbortSignal) => Promise<() => void> };
  readonly ledger?: LedgerApi;
  readonly bus?: EventBus;
  readonly capacityFn?: () => PipelineCapacityView;
  readonly briefingReview?: (deps: {
    readonly ledger: LedgerApi;
    readonly notifications: NotificationCenter;
  }) => PipelineServiceOptions['briefingReview'];
  readonly taskProfiles?: PipelineServiceOptions['taskProfiles'];
}

function boot(
  capacity: PipelineCapacityView = { capacity: 4, occupied: 0, queued: 0, available: 4 },
  overrides: BootOverrides = {},
): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-'));
  cleanupDirs.push(dir);
  const db = new LedgerDb(dir);
  const bus = overrides.bus ?? new EventBus({});
  const ledger = overrides.ledger ?? new LedgerApi(db.handle, { bus });
  const notifications = new NotificationCenter({ ledger, bus });
  const calls: Harness['calls'] = [];
  const harness = { capacity, mode: 'ok' as DispatchMode, calls, holdDispatch: null } as {
    capacity: PipelineCapacityView;
    mode: DispatchMode;
    calls: Harness['calls'];
    holdDispatch: Promise<void> | null;
  };
  const port: PipelineDispatchPort = {
    async dispatch(input) {
      calls.push({
        jobId: input.jobId,
        title: input.title,
        briefing: input.briefing,
        briefingReview: input.briefingReview,
        profile: input.profile,
        acceptedWithoutProfile: input.acceptedWithoutProfile,
      });
      if (harness.mode === 'throw-before-job') throw new Error('spawn failed before any job');
      if (harness.holdDispatch !== null) await harness.holdDispatch;
      ledger.addJob({ id: input.jobId, repo: repoOf(input.repoPath), title: input.title, briefing: input.briefing });
      if (harness.mode === 'throw-after-job') {
        ledger.setJobStatus(input.jobId, 'working');
        ledger.setJobStatus(input.jobId, 'blocked');
        ledger.noteJob(input.jobId, 'dispatch failed: spawn failed');
        throw new Error('spawn failed after the job row');
      }
      if (harness.mode === 'throw-after-handoff') {
        // Job committed and moved to working, then the handoff write threw
        // BEFORE any worker registration — the live adopt path's shape.
        ledger.setJobStatus(input.jobId, 'working');
        throw new Error('handoff write failed after the job commit');
      }
      // Realistic evidence, as the real DispatchService records it: the
      // worker started (milestone proof) and the briefing turn delivered.
      ledger.appendCustomEvent({ kind: 'job.minion-spawned', jobId: input.jobId, payload: {} });
      return { settled: Promise.resolve() };
    },
  };
  const briefingReview = overrides.briefingReview?.({ ledger, notifications });
  const service = new PipelineService({
    ledger,
    dispatch: port,
    capacity: overrides.capacityFn ?? (() => ({ ...harness.capacity })),
    ...(overrides.budget === undefined ? {} : { budget: overrides.budget }),
    ...(overrides.retryBackoffMs === undefined ? {} : { retryBackoffMs: overrides.retryBackoffMs }),
    ...(briefingReview === undefined ? {} : { briefingReview }),
    ...(overrides.taskProfiles === undefined ? {} : { taskProfiles: overrides.taskProfiles }),
    bus,
    notifications,
  });
  liveServices.push(service);
  return Object.assign(harness, { dir, ledger, db, service });
}

interface ReviewHarness extends Harness {
  readonly repo: FixtureRepo;
  readonly review: BriefingReviewService;
}

const REVIEW_TITLE = 'Refunds endpoint';
const REVIEW_BRIEFING = [
  'Heist: add the refunds endpoint.',
  "- GET /api/refunds returns the caller's own refunds, newest first.",
  '- Acceptance: one test adds a refund then reads it back in the same order.',
  '- Do not touch the payments module sources.',
].join('\n');
const REVIEW_SPAN = "GET /api/refunds returns the caller's own refunds";

type ArmedForTest = Awaited<ReturnType<BriefingReviewService['commission']>>['body'];

/** The real Nefario service over the harness ledger and a real fixture repo. */
function reviewFixture(input: {
  readonly ledger: LedgerApi;
  readonly repo: FixtureRepo;
  readonly notifications: NotificationCenter;
  readonly enabled?: boolean;
  readonly stage?: BriefingReviewStage;
}): BriefingReviewService {
  const repo = repoOf(input.repo.path);
  return new BriefingReviewService({
    config: { enabled: input.enabled ?? true, stage: input.stage ?? 3 },
    ledger: input.ledger,
    notifications: input.notifications,
    dispatch: async (lensInput) => {
      input.ledger.addJob({
        id: lensInput.jobId,
        repo,
        title: lensInput.title,
        briefing: lensInput.briefing,
        deliverable: lensInput.deliverable,
      });
      return { settled: Promise.resolve() };
    },
    apiBase: () => 'http://127.0.0.1:4100',
    headSha: () => input.repo.head(),
  });
}

function bootWithReview(input: {
  readonly stage?: BriefingReviewStage;
  readonly enabled?: boolean;
  readonly retryBackoffMs?: number;
} = {}): ReviewHarness {
  const repo = makeFixtureRepo('refunds-api');
  fixtures.push(repo);
  let review: BriefingReviewService | undefined;
  const h = boot(undefined, {
    ...(input.retryBackoffMs === undefined ? {} : { retryBackoffMs: input.retryBackoffMs }),
    briefingReview: ({ ledger, notifications }) =>
      (review = reviewFixture({ ledger, repo, notifications, enabled: input.enabled, stage: input.stage })),
  });
  if (review === undefined) throw new Error('review fixture was not constructed');
  return Object.assign(h, { repo, review });
}

async function armReview(
  review: BriefingReviewService,
  repo: FixtureRepo,
  options: { readonly briefing?: string; readonly tier?: BriefingReviewTier } = {},
): Promise<ArmedForTest> {
  const outcome = await review.commission({
    repoPath: repo.path,
    title: REVIEW_TITLE,
    briefing: options.briefing ?? REVIEW_BRIEFING,
    tier: options.tier ?? 'low',
    justification: 'Touches the refunds API and its tests.',
  });
  return outcome.body;
}

function submitLens(
  review: BriefingReviewService,
  repo: FixtureRepo,
  armed: ArmedForTest,
  lens: BriefingReviewLens,
  verdict: 'READY' | 'CHANGES-NEEDED' = 'READY',
  findings: readonly Record<string, unknown>[] = [],
) {
  return review.submitResult({
    repoPath: repo.path,
    briefingSha256: armed.briefingSha256,
    jobId: lensJobId(armed.reviewId, lens),
    lens,
    verdict,
    findings,
  });
}

function blockFinding(): Record<string, unknown> {
  return {
    code: 'refund-order',
    severity: 'blocking',
    evidence: REVIEW_SPAN,
    why_it_blocks: 'The briefing never fixes the read-back order the acceptance test needs.',
  };
}

describe('pipeline service — admission and ordering', () => {
  it('R13 production pipeline consumer never admits a dependent from historical-only delivery', async () => {
    const h = boot();
    try {
      h.service.enqueue({ id: 'r13-source', repoPath: '/tmp/demo', title: 'Original', briefing: 'original prerequisite' });
      await h.service.whenIdle();
      expect(h.calls.map((call) => call.jobId)).toEqual(['r13-source']);
      h.ledger.setJobStatus('r13-source', 'working'); h.ledger.setJobStatus('r13-source', 'delivered');
      const historical = h.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'r13-source', payload: {
        sha: 'original-completed-head', candidate_delivery_proven: false, historical_bookkeeping_only: true,
      } });
      h.service.enqueue({ id: 'r13-dependent', repoPath: '/tmp/demo', title: 'Dependent', briefing: 'dependent work', prerequisites: [{ id: 'r13-source', milestone: 'delivered' }] });
      h.service.schedule(); await h.service.whenIdle();
      expect(h.calls.map((call) => call.jobId)).toEqual(['r13-source']); expect(h.service.entry('r13-dependent')?.state).toBe('waiting');
      h.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'r13-source', payload: { sha: 'later-current-delivered-head' } });
      h.service.schedule(); await h.service.whenIdle(); h.service.schedule(); await h.service.whenIdle();
      expect(h.calls.map((call) => call.jobId)).toEqual(['r13-source', 'r13-dependent']);
      expect(h.service.entry('r13-dependent')?.state).toBe('admitted');
      expect(h.ledger.getEvent(historical.seq)).toEqual(historical);
    } finally { h.service.dispose(); h.db.close(); }
  });

  it('runs no pass inside atomically: work it cancels and queues is claimed only after the commit, and nothing after a rollback (#693)', async () => {
    const bus = new EventBus({});
    const h = boot({ capacity: 4, occupied: 4, queued: 0, available: 0 }, { bus });
    h.service.enqueue({ id: 'pipe-old', repoPath: '/tmp/demo', title: 'Old', briefing: 'Do the old version' });
    await h.service.whenIdle();
    h.capacity = { capacity: 4, occupied: 3, queued: 0, available: 1 };
    const inside = h.service.atomically(() => {
      h.service.enqueue({ id: 'pipe-new', repoPath: '/tmp/demo', title: 'New', briefing: 'Do the new version' });
      h.service.cancel('pipe-old', 'replaced by the new version');
      return [h.calls.length, h.service.entry('pipe-new')?.state];
    });
    expect(inside).toEqual([0, 'waiting']);
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-new']);
    expect(h.service.entry('pipe-old')?.state).toBe('cancelled');
    // A rollback leaves no row, publishes nothing and runs no pass.
    const run = vi.spyOn(h.service as unknown as { run: () => Promise<void> }, 'run');
    const published: string[] = [];
    bus.subscribe((event) => { published.push(event.kind); });
    expect(() => h.service.atomically(() => {
      h.service.enqueue({ id: 'pipe-gone', repoPath: '/tmp/demo', title: 'Gone', briefing: 'Never queued' });
      h.service.hold('pipe-gone', 'asks for a pass');
      throw new Error('the last write failed');
    })).toThrow('the last write failed');
    await h.service.whenIdle();
    expect([h.service.entry('pipe-gone'), h.service.entry('pipe-new')?.state, run.mock.calls.length, published]).toEqual([null, 'admitted', 0, []]);
    h.db.close();
  });

  it('assesses entries as a pass leaves them, reading only what weighs on them: their prerequisites by id, and the live scope holders when one has a scope (#693, #727)', async () => {
    const h = boot();
    // Earlier work nothing below reaches.
    for (let index = 0; index < 50; index += 1) {
      h.service.enqueue({ id: `old-${index}`, repoPath: '/tmp/demo', title: `Old ${index}`, briefing: 'Earlier work.', holdReason: 'replaced' });
      h.service.cancel(`old-${index}`, 'replaced by newer work', { by: 'owner' });
    }
    h.service.enqueue({ id: 'holder', repoPath: '/tmp/demo', title: 'Holder', briefing: 'Holds the scope.', exclusiveScopes: ['repo:demo'] });
    await h.service.whenIdle();
    h.capacity = { capacity: 4, occupied: 4, queued: 0, available: 0 };
    h.service.enqueue({ id: 'scoped', repoPath: '/tmp/demo', title: 'Scoped', briefing: 'Needs the scope.', exclusiveScopes: ['repo:demo'] });
    h.service.enqueue({ id: 'first', repoPath: '/tmp/demo', title: 'First', briefing: 'Held.', holdReason: 'owner deciding' });
    h.service.enqueue({ id: 'second', repoPath: '/tmp/demo', title: 'Second', briefing: 'After first.', prerequisites: [{ id: 'first', milestone: 'merged' }] });
    h.service.enqueue({ id: 'free', repoPath: '/tmp/demo', title: 'Free', briefing: 'Nothing to wait on.' });
    await h.service.whenIdle();
    const ids = ['scoped', 'first', 'second', 'free', 'holder', 'old-0', 'nowhere'];
    const asThePassLeft = new Map(ids.flatMap((id): [string, string][] => {
      const entry = h.ledger.getPipelineEntry(id);
      return entry === null ? [] : [[id, entry.state]];
    }));
    expect(asThePassLeft).toEqual(new Map([['scoped', 'waiting'], ['first', 'waiting'], ['second', 'waiting'], ['free', 'ready'], ['holder', 'admitted'], ['old-0', 'cancelled']]));
    const lists = vi.spyOn(h.ledger, 'listPipelineEntries');
    const holders = vi.spyOn(h.ledger, 'listPipelineScopeHolders');
    const reads = vi.spyOn(h.ledger, 'getPipelineEntry');
    expect(h.service.assess(['second', 'free'])).toEqual(new Map([['second', 'waiting'], ['free', 'ready']]));
    expect([lists.mock.calls, holders.mock.calls]).toEqual([[], []]);
    expect(reads.mock.calls.map(([id]) => id).sort()).toEqual(['first', 'free', 'second']);
    expect(h.service.assess(['scoped'])).toEqual(new Map([['scoped', 'waiting']]));
    expect(lists).not.toHaveBeenCalled();
    expect(holders).toHaveBeenCalledTimes(1);
    expect(h.service.assess(ids)).toEqual(asThePassLeft);
    // The holder's job ends: the scope is free.
    h.ledger.setJobStatus('holder', 'working');
    h.ledger.setJobStatus('holder', 'done');
    expect(h.service.assess(['scoped'])).toEqual(new Map([['scoped', 'ready']]));
    h.db.close();
  });

  it('enqueues durably without a minion while capacity is full, then admits exactly once on release', async () => {
    const h = boot({ capacity: 4, occupied: 4, queued: 0, available: 0 });
    const receipt = h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'Alpha', briefing: 'Do alpha' });
    expect(receipt.duplicate).toBe(false);
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(0);
    const waiting = h.service.view().entries[0];
    expect(waiting?.state).toBe('ready');
    expect(waiting?.reason).toContain('resident worker slot');

    h.capacity = { capacity: 4, occupied: 3, queued: 0, available: 1 };
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a']);
    expect(h.service.entry('pipe-a')?.state).toBe('admitted');
    expect(h.service.view().entries).toHaveLength(0);
    h.db.close();
  });

  it('never head-of-line blocks: a blocked high-priority entry waits while unrelated work proceeds', async () => {
    const h = boot();
    h.service.enqueue({
      id: 'pipe-blocked',
      repoPath: '/tmp/demo',
      title: 'Blocked urgent',
      briefing: 'Urgent but blocked',
      priority: 0,
      prerequisites: [{ id: 'pipe-ghost', milestone: 'merged' }],
    });
    h.service.enqueue({ id: 'pipe-free', repoPath: '/tmp/demo', title: 'Free', briefing: 'Ready to go', priority: 7 });
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-free']);
    const blocked = h.service.view().entries.find((entry) => entry.id === 'pipe-blocked');
    expect(blocked?.state).toBe('waiting');
    expect(blocked?.reason).toBe('waiting for pipe-ghost — not enqueued');
    h.db.close();
  });

  it('serializes a shared exclusive scope until the holding job terminates, without preempting it', async () => {
    const h = boot();
    h.service.enqueue({
      id: 'pipe-a',
      repoPath: '/tmp/demo',
      title: 'A',
      briefing: 'A',
      exclusiveScopes: ['repo:demo'],
    });
    h.service.enqueue({
      id: 'pipe-b',
      repoPath: '/tmp/demo',
      title: 'B',
      briefing: 'B',
      exclusiveScopes: ['repo:demo'],
    });
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a']);
    expect(h.service.view().entries.find((entry) => entry.id === 'pipe-b')?.reason).toContain(
      'exclusive scope "repo:demo" held by pipe-a',
    );
    // The active worker is never preempted: only job termination frees it.
    h.ledger.setJobStatus('pipe-a', 'working');
    h.ledger.setJobStatus('pipe-a', 'done');
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a', 'pipe-b']);
    h.db.close();
  });

  it('preserves durable FIFO order for equal priority across a restart', async () => {
    const first = boot({ capacity: 4, occupied: 4, queued: 0, available: 0 });
    first.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    first.service.enqueue({ id: 'pipe-b', repoPath: '/tmp/demo', title: 'B', briefing: 'B' });
    await first.service.whenIdle();
    expect(first.calls).toHaveLength(0);
    first.service.dispose();

    const db2 = new LedgerDb(first.dir);
    const bus = new EventBus({});
    const ledger2 = new LedgerApi(db2.handle, { bus });
    const calls2: string[] = [];
    const service2 = new PipelineService({
      ledger: ledger2,
      dispatch: {
        async dispatch(input) {
          calls2.push(input.jobId);
          ledger2.addJob({ id: input.jobId, repo: 'demo', title: input.title, briefing: input.briefing });
          return { settled: Promise.resolve() };
        },
      },
      capacity: () => ({ capacity: 4, occupied: 2, queued: 0, available: 2 }),
      bus,
    });
    liveServices.push(service2);
    // Boot reconciliation is the production trigger (main.ts) — without it
    // a fresh service is dormant until an event arrives.
    service2.reconcileAtBoot();
    await service2.whenIdle();
    expect(calls2).toEqual(['pipe-a', 'pipe-b']);
    db2.close();
  });

  it('a duplicate enqueue never dispatches twice', async () => {
    const h = boot();
    const input = { id: 'pipe-a', requestId: 'req-1', repoPath: '/tmp/demo', title: 'A', briefing: 'A' };
    expect(h.service.enqueue(input).duplicate).toBe(false);
    await h.service.whenIdle();
    expect(h.service.enqueue(input).duplicate).toBe(true);
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    h.db.close();
  });

  it('waits for an explicit owner hold and admits only after a deliberate release', async () => {
    const h = boot();
    h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A', holdReason: 'owner deciding' });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(0);
    expect(h.service.view().entries[0]?.reason).toBe('owner hold: owner deciding');
    h.service.clearHold('pipe-a', 'owner approved', { by: 'owner' });
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a']);
    h.db.close();
  });

  it('does not admit while an older resident admission is queued ahead', async () => {
    const h = boot({ capacity: 4, occupied: 1, queued: 1, available: 3 });
    h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(0);
    h.capacity = { capacity: 4, occupied: 1, queued: 0, available: 3 };
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    h.db.close();
  });

  it('reconsiders on dependency transitions without a user ping', async () => {
    const h = boot();
    h.service.enqueue({ id: 'pipe-dep', repoPath: '/tmp/demo', title: 'Dep', briefing: 'Dep' });
    h.service.enqueue({
      id: 'pipe-follower',
      repoPath: '/tmp/demo',
      title: 'Follower',
      briefing: 'Follower',
      prerequisites: [{ id: 'pipe-dep', milestone: 'delivered' }],
    });
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-dep']);
    expect(h.service.view().entries.find((entry) => entry.id === 'pipe-follower')?.reason).toContain(
      'waiting for pipe-dep to be delivered',
    );
    h.ledger.setJobStatus('pipe-dep', 'working');
    h.ledger.setJobStatus('pipe-dep', 'delivered');
    // Durable delivery proof (a bare status transition never releases a
    // dependent — the milestone needs the recorded delivery event).
    h.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'pipe-dep', payload: {} });
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-dep', 'pipe-follower']);
    h.db.close();
  });

  it('reconsiders on a worker-disposal event (capacity release)', async () => {
    const h = boot({ capacity: 4, occupied: 4, queued: 0, available: 0 });
    h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(0);
    h.capacity = { capacity: 4, occupied: 3, queued: 0, available: 1 };
    const envelope = { agentId: 'agent-x', role: 'minion', sessionFile: null, phase: 'disposed' } as AgentEventEnvelope;
    h.service.noteRuntimeEvent(envelope);
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    h.db.close();
  });

  it('coalesces duplicate triggers into a single dispatch', async () => {
    const h = boot();
    h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    h.service.schedule();
    h.service.schedule();
    h.service.schedule();
    await h.service.whenIdle();
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    h.db.close();
  });
});

describe('pipeline service — failure and crash reconciliation', () => {
  it('adopts a job that dispatch committed before failing instead of re-dispatching', async () => {
    const h = boot();
    h.mode = 'throw-after-job';
    h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    expect(h.service.entry('pipe-a')?.state).toBe('admitted');
    expect(h.ledger.getJob('pipe-a')?.status).toBe('blocked');
    // The dispatch service already blocked the job and noted the failure, so the
    // pipeline posts no adopted-without-worker card (docs/PIPELINE.md "Admission").
    expect(
      h.ledger.listNotifications().filter((row) => row.kind === 'pipeline.adopted-without-worker'),
    ).toHaveLength(0);
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1); // never re-dispatched
    h.db.close();
  });

  it('requeues a failure with no job, bounded and SPACED by a one-shot backoff, then lands failed with one machine card', async () => {
    vi.useFakeTimers();
    try {
      const h = boot(undefined, { retryBackoffMs: 5_000 });
      h.mode = 'throw-before-job';
      h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
      await h.service.whenIdle();
      // One attempt per pass: the next attempts wait for the bounded
      // backoff (or a natural trigger), never burned inside one outage.
      expect(h.calls).toHaveLength(1);
      expect(h.service.entry('pipe-a')?.state).toBe('waiting');
      expect(h.service.entry('pipe-a')?.failureCount).toBe(1);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.calls).toHaveLength(2);
      expect(h.service.entry('pipe-a')?.failureCount).toBe(2);
      await vi.advanceTimersByTimeAsync(5_000);
      const entry = h.service.entry('pipe-a');
      expect(entry?.state).toBe('failed');
      expect(entry?.failureCount).toBe(3);
      expect(h.calls).toHaveLength(3);
      const cards = h.ledger.listNotifications().filter((row) => row.kind === 'pipeline.admission-failed');
      expect(cards).toHaveLength(1);
      expect(cards[0]?.routing).toBe('action-required');
      h.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers a failed reconsider pass through the bounded one-shot retry (no stranding)', async () => {
    vi.useFakeTimers();
    try {
      const real = (() => {
        const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-d4-'));
        cleanupDirs.push(dir);
        const db = new LedgerDb(dir);
        const bus = new EventBus({});
        return { dir, db, bus, ledger: new LedgerApi(db.handle, { bus }) };
      })();
      // The ledger reads fine for the enqueue, then the FIRST reconsider
      // pass hits a transient failure (call #2), then reads are healthy.
      let callsToList = 0;
      const flaky: LedgerApi = new Proxy(real.ledger, {
        get(target, property, receiver) {
          if (property === 'listPipelineEntries') {
            const seen = ++callsToList;
            if (seen === 2) {
              return () => {
                throw new Error('transient ledger failure');
              };
            }
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const h = boot(undefined, { retryBackoffMs: 5_000, ledger: flaky, bus: real.bus });
      h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
      await h.service.whenIdle();
      // The pass failed loudly; the entry is stranded only until the
      // one-shot backoff (no bus event is coming for it).
      expect(h.calls).toHaveLength(0);
      expect(h.service.entry('pipe-a')?.state).toBe('waiting');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a']);
      expect(h.service.entry('pipe-a')?.state).toBe('admitted');
      h.db.close();
      real.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('registers queue demand with the shared budget while capacity-blocked and admits on the wake grant (D1)', async () => {
    const waiters: Array<(release: () => void) => void> = [];
    const refusals: Array<(error: Error) => void> = [];
    const acquiredSignals: Array<AbortSignal | undefined> = [];
    const budget = {
      acquire: (signal?: AbortSignal) =>
        new Promise<() => void>((resolve, reject) => {
          acquiredSignals.push(signal);
          waiters.push(resolve);
          refusals.push(reject);
        }),
    };
    const h = boot({ capacity: 4, occupied: 4, queued: 0, available: 0 }, { budget });
    h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    await h.service.whenIdle();
    // Eligible work + full pool: exactly ONE demand registration is open.
    expect(h.calls).toHaveLength(0);
    expect(waiters).toHaveLength(1);
    // The permit frees (a worker finished): the wake resolves, releases
    // immediately, and the triggered pass admits through the fresh read.
    h.capacity = { capacity: 4, occupied: 3, queued: 0, available: 1 };
    waiters[0]!(() => {});
    // Let the wake's release → schedule → pass microtasks run before the
    // idle gate is observed.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a']);
    expect(h.service.entry('pipe-a')?.state).toBe('admitted');
    // The demand registration is gone: no lingering acquire stays queued.
    expect(acquiredSignals.length).toBe(1);
    h.db.close();
  });

  it('adopts an interrupted claim whose job exists and requeues one whose job does not', async () => {
    const h = boot();
    h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    h.service.enqueue({ id: 'pipe-b', repoPath: '/tmp/demo', title: 'B', briefing: 'B' });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(2);
    // Freeze capacity so the live service cannot race the hand-crafted
    // crash claims below.
    h.capacity = { capacity: 4, occupied: 4, queued: 0, available: 0 };
    // Simulate a crash: an admitting claim for a job that committed.
    h.ledger.enqueuePipelineEntry({ id: 'pipe-c', repoPath: '/tmp/demo', title: 'C', briefing: 'C' });
    h.ledger.claimPipelineEntry({ id: 'pipe-c', holder: 'silas-pipeline' });
    h.ledger.addJob({ id: 'pipe-c', repo: 'demo', title: 'C', briefing: 'C' });
    // ... and an admitting claim with no job evidence at all.
    h.ledger.enqueuePipelineEntry({ id: 'pipe-d', repoPath: '/tmp/demo', title: 'D', briefing: 'D' });
    h.ledger.claimPipelineEntry({ id: 'pipe-d', holder: 'silas-pipeline' });

    const report = h.service.reconcileAtBoot();
    expect(report).toEqual({ examined: 2, adopted: 1, requeued: 1 });
    expect(h.service.entry('pipe-c')?.state).toBe('admitted');
    expect(h.service.entry('pipe-d')?.state).toBe('waiting');
    h.capacity = { capacity: 4, occupied: 2, queued: 0, available: 2 };
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a', 'pipe-b', 'pipe-d']);
    expect(h.service.entry('pipe-d')?.state).toBe('admitted');
    h.db.close();
  });
});

describe('pipeline service — live recovery (Perkins r1 blockers 3-5)', () => {
  it('reconciles an admitting claim with no in-flight dispatch in a LIVE pass (no restart needed)', async () => {
    const h = boot();
    h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    // Freeze capacity so the live service cannot race the hand-crafted
    // stuck claim (as if a claim-release write failed after dispatch).
    h.capacity = { capacity: 4, occupied: 4, queued: 0, available: 0 };
    h.ledger.enqueuePipelineEntry({ id: 'pipe-b', repoPath: '/tmp/demo', title: 'B', briefing: 'B' });
    expect(h.ledger.claimPipelineEntry({ id: 'pipe-b', holder: 'silas-pipeline' })?.state).toBe('admitting');
    // The next live pass reconciles the stale claim — no restart.
    h.capacity = { capacity: 4, occupied: 0, queued: 0, available: 4 };
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.service.entry('pipe-b')?.state).toBe('admitted');
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a', 'pipe-b']);
    h.db.close();
  });

  it('live recovery ADOPTS a stale claim whose job already exists — never re-dispatches it', async () => {
    const h = boot();
    h.capacity = { capacity: 4, occupied: 4, queued: 0, available: 0 };
    h.ledger.enqueuePipelineEntry({ id: 'pipe-c', repoPath: '/tmp/demo', title: 'C', briefing: 'C' });
    h.ledger.claimPipelineEntry({ id: 'pipe-c', holder: 'silas-pipeline' });
    h.ledger.addJob({ id: 'pipe-c', repo: 'demo', title: 'C', briefing: 'C' });
    h.capacity = { capacity: 4, occupied: 0, queued: 0, available: 4 };
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.service.entry('pipe-c')?.state).toBe('admitted');
    expect(h.calls).toHaveLength(0); // adopted, never dispatched
    h.db.close();
  });

  it('propagates a transient finalization failure through the bounded backoff, then adopts once bookkeeping heals', async () => {
    vi.useFakeTimers();
    try {
      const real = (() => {
        const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-b4a-'));
        cleanupDirs.push(dir);
        const db = new LedgerDb(dir);
        const bus = new EventBus({});
        return { db, bus, ledger: new LedgerApi(db.handle, { bus }) };
      })();
      let markCalls = 0;
      const flaky: LedgerApi = new Proxy(real.ledger, {
        get(target, property, receiver) {
          if (property === 'markPipelineAdmitted') {
            return (input: Parameters<LedgerApi['markPipelineAdmitted']>[0]) => {
              markCalls += 1;
              if (markCalls === 1) throw new Error('transient bookkeeping failure');
              return target.markPipelineAdmitted(input);
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const h = boot(undefined, { retryBackoffMs: 5_000, ledger: flaky, bus: real.bus });
      h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
      await h.service.whenIdle();
      // The dispatch side effect committed the job; finalization failed.
      // The claim is KEPT (its live worker holds the scopes) and recovery
      // owns the retry — the port's own minion-spawned event is a natural
      // trigger, so the binding retry runs immediately: admitted exactly
      // once, never re-dispatched, never duplicated.
      expect(h.service.entry('pipe-a')?.state).toBe('admitted');
      expect(markCalls).toBe(2);
      const jobs = h.ledger.listJobs().filter((job) => job.id === 'pipe-a');
      expect(jobs).toHaveLength(1);
      expect(h.calls).toHaveLength(1); // adopted, never re-dispatched
      // No further work is owed: advancing time changes nothing.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(markCalls).toBe(2);
      expect(h.calls).toHaveLength(1);
      h.db.close();
      real.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stands down a persistently failing finalization after the bounded attempts (no tight loop)', async () => {
    vi.useFakeTimers();
    try {
      const real = (() => {
        const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-b4b-'));
        cleanupDirs.push(dir);
        const db = new LedgerDb(dir);
        const bus = new EventBus({});
        return { db, bus, ledger: new LedgerApi(db.handle, { bus }) };
      })();
      let markCalls = 0;
      const broken: LedgerApi = new Proxy(real.ledger, {
        get(target, property, receiver) {
          if (property === 'markPipelineAdmitted') {
            return () => {
              markCalls += 1;
              throw new Error('persistent bookkeeping failure');
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const h = boot(undefined, { retryBackoffMs: 5_000, ledger: broken, bus: real.bus });
      h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
      await h.service.whenIdle();
      // One immediate binding retry via the port's natural job event. The
      // claim STAYS admitting (the live worker owns its exclusive scopes —
      // Perkins r2 blocker 2), so nothing re-enters the executable queue.
      expect(markCalls).toBe(2);
      expect(h.service.entry('pipe-a')?.state).toBe('admitting');
      // Timed retries continue only while the bounded counter allows:
      // attempts stop after the fourth failed finalization (stand-down),
      // and NEVER spin.
      for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(5_000);
      expect(markCalls).toBe(4);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(markCalls).toBe(4);
      expect(h.service.entry('pipe-a')?.state).toBe('admitting');
      expect(h.calls).toHaveLength(1); // never re-dispatched
      h.db.close();
      real.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('an intentional wake disarm never opens the refusal window — hold then clear-hold still admits on the real budget', async () => {
    const { ResidentBudget } = await import('../src/runtime/resident-budget.js');
    const budget = new ResidentBudget(1);
    const held = await budget.acquire(1); // the pool is full
    const h = boot(undefined, {
      budget: { acquire: (signal) => budget.acquire(1, signal) },
      capacityFn: () => ({
        capacity: budget.capacity,
        occupied: budget.occupied,
        queued: budget.queued,
        available: budget.capacity - budget.occupied,
      }),
    });
    h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(0);
    expect(budget.queued).toBe(1); // demand registered with the real budget
    // Hold the ONLY eligible entry: the pass disarms its wake acquire —
    // an intentional cancellation, not capacity feedback.
    h.service.hold('pipe-a', 'owner deciding');
    await h.service.whenIdle();
    expect(budget.queued).toBe(0);
    // Clear the hold while the pool is STILL full: demand must re-register
    // (a refusal-window bug would block this for 60 s).
    h.service.clearHold('pipe-a', 'approved');
    await h.service.whenIdle();
    expect(budget.queued).toBe(1);
    // Freeing the permit grants the queued demand; admission follows.
    held();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await h.service.whenIdle();
    expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a']);
    expect(h.service.entry('pipe-a')?.state).toBe('admitted');
    h.db.close();
  });
});

describe('pipeline service — r2 blocker repairs', () => {
  it('keeps exclusive scope ownership while a dispatched worker is live (mark failure never requeues it)', async () => {
    vi.useFakeTimers();
    try {
      const real = (() => {
        const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-b2-'));
        cleanupDirs.push(dir);
        const db = new LedgerDb(dir);
        const bus = new EventBus({});
        return { db, bus, ledger: new LedgerApi(db.handle, { bus }) };
      })();
      let broken = true;
      const flaky: LedgerApi = new Proxy(real.ledger, {
        get(target, property, receiver) {
          if (property === 'markPipelineAdmitted') {
            return (input: Parameters<LedgerApi['markPipelineAdmitted']>[0]) => {
              if (broken) throw new Error('transient bookkeeping failure');
              return target.markPipelineAdmitted(input);
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const h = boot(undefined, { retryBackoffMs: 5_000, ledger: flaky, bus: real.bus });
      h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A', exclusiveScopes: ['repo:demo'] });
      h.service.enqueue({ id: 'pipe-b', repoPath: '/tmp/demo', title: 'B', briefing: 'B', priority: 1, exclusiveScopes: ['repo:demo'] });
      await h.service.whenIdle();
      // A's worker is live but its binding failed: A stays ADMITTING and
      // keeps the scope — the higher-priority follower B must wait.
      expect(h.service.entry('pipe-a')?.state).toBe('admitting');
      const blocked = (): string | null =>
        h.service.view().entries.find((entry) => entry.id === 'pipe-b')?.reason ?? null;
      expect(blocked()).toContain('exclusive scope "repo:demo" held by pipe-a');
      expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a']);
      // Storage heals; the bounded retry binds A without an external event.
      broken = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(h.service.entry('pipe-a')?.state).toBe('admitted');
      // The live admitted job still owns the scope until it terminates.
      expect(blocked()).toContain('exclusive scope "repo:demo" held by pipe-a');
      h.ledger.setJobStatus('pipe-a', 'working');
      h.ledger.setJobStatus('pipe-a', 'delivered');
      h.ledger.setJobStatus('pipe-a', 'in-review');
      h.ledger.setJobStatus('pipe-a', 'merged');
      h.service.schedule();
      await h.service.whenIdle();
      expect(h.service.entry('pipe-b')?.state).toBe('admitted');
      expect(h.calls.map((call) => call.jobId)).toEqual(['pipe-a', 'pipe-b']);
      h.db.close();
      real.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('observes a background settlement rejection even when finalization fails (never exits the service)', async () => {
    vi.useFakeTimers();
    try {
      const real = (() => {
        const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-b3-'));
        cleanupDirs.push(dir);
        const db = new LedgerDb(dir);
        const bus = new EventBus({});
        return { db, bus, ledger: new LedgerApi(db.handle, { bus }) };
      })();
      let broken = true;
      const flaky: LedgerApi = new Proxy(real.ledger, {
        get(target, property, receiver) {
          if (property === 'markPipelineAdmitted') {
            return (input: Parameters<LedgerApi['markPipelineAdmitted']>[0]) => {
              if (broken) throw new Error('transient bookkeeping failure');
              return target.markPipelineAdmitted(input);
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-b3-port-'));
      cleanupDirs.push(dir);
      const port: PipelineDispatchPort = {
        async dispatch(input) {
          real.ledger.addJob({ id: input.jobId, repo: 'demo', title: input.title, briefing: input.briefing });
          real.ledger.appendCustomEvent({ kind: 'job.minion-spawned', jobId: input.jobId, payload: {} });
          return {
            settled: new Promise((_, reject) => {
              setTimeout(() => reject(new Error('background settlement failed')), 1_000);
            }),
          };
        },
      };
      const service = new PipelineService({
        ledger: flaky,
        dispatch: port,
        capacity: () => ({ capacity: 4, occupied: 0, queued: 0, available: 4 }),
        retryBackoffMs: 5_000,
        bus: real.bus,
      });
      liveServices.push(service);
      service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
      await service.whenIdle();
      expect(service.entry('pipe-a')?.state).toBe('admitting');
      broken = false;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(service.entry('pipe-a')?.state).toBe('admitted');
      // The deferred settlement rejection fires AFTER finalization — an
      // unobserved rejection would surface as an unhandled rejection and
      // (in production) exit the service. The test passes only if watched.
      await vi.advanceTimersByTimeAsync(5_000);
      real.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('re-arms recovery while a claim stays unadvanced, and heals without any external event', async () => {
    vi.useFakeTimers();
    try {
      const real = (() => {
        const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-b4-'));
        cleanupDirs.push(dir);
        const db = new LedgerDb(dir);
        const bus = new EventBus({});
        return { db, bus, ledger: new LedgerApi(db.handle, { bus }) };
      })();
      let broken = true;
      let markCalls = 0;
      const flaky: LedgerApi = new Proxy(real.ledger, {
        get(target, property, receiver) {
          if (property === 'markPipelineAdmitted') {
            return (input: Parameters<LedgerApi['markPipelineAdmitted']>[0]) => {
              markCalls += 1;
              if (broken) throw new Error('persistent bookkeeping failure');
              return target.markPipelineAdmitted(input);
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const h = boot(undefined, { retryBackoffMs: 5_000, ledger: flaky, bus: real.bus });
      h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
      await h.service.whenIdle();
      expect(h.service.entry('pipe-a')?.state).toBe('admitting');
      expect(markCalls).toBeGreaterThanOrEqual(1);
      // Bounded retries run while the storage is broken (never a tight
      // loop), and the ladder still permits attempts...
      await vi.advanceTimersByTimeAsync(5_000);
      const during = markCalls;
      expect(during).toBeGreaterThanOrEqual(2);
      // ...storage heals with NO external event, and a bounded retry binds.
      broken = false;
      for (let i = 0; i < 4 && h.service.entry('pipe-a')?.state !== 'admitted'; i += 1) {
        await vi.advanceTimersByTimeAsync(5_000);
      }
      expect(h.service.entry('pipe-a')?.state).toBe('admitted');
      h.db.close();
      real.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces an interrupted startup (job committed, no worker) through the blocked-obligation path before adopting', async () => {
    const h = boot();
    h.capacity = { capacity: 4, occupied: 4, queued: 0, available: 0 };
    // Crash shape: the job row committed and moved to working, no worker
    // ever registered — then the process restarted with the claim intact.
    h.ledger.enqueuePipelineEntry({ id: 'pipe-crash', repoPath: '/tmp/demo', title: 'Crash', briefing: 'Crash brief' });
    h.ledger.claimPipelineEntry({ id: 'pipe-crash', holder: 'silas-pipeline' });
    h.ledger.addJob({ id: 'pipe-crash', repo: 'demo', title: 'Crash', briefing: 'Crash brief' });
    h.ledger.setJobStatus('pipe-crash', 'working');
    const report = h.service.reconcileAtBoot();
    expect(report).toEqual({ examined: 1, adopted: 1, requeued: 0 });
    expect(h.service.entry('pipe-crash')?.state).toBe('admitted');
    // The job is blocked with a durable note and ONE machine card.
    expect(h.ledger.getJob('pipe-crash')?.status).toBe('blocked');
    expect(h.ledger.getJob('pipe-crash')?.note).toContain('no worker ever started');
    const cards = h.ledger
      .listNotifications()
      .filter((row) => row.kind === 'pipeline.adopted-without-worker');
    expect(cards).toHaveLength(1);
    expect(cards[0]?.routing).toBe('action-required');
    // Never re-dispatched.
    expect(h.calls).toHaveLength(0);
    h.db.close();
  });

  it('stands down the pass-failure ladder only after a FULLY successful pass (no invariant reset mid-pass)', async () => {
    vi.useFakeTimers();
    try {
      const real = (() => {
        const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-w2-'));
        cleanupDirs.push(dir);
        const db = new LedgerDb(dir);
        const bus = new EventBus({});
        return { db, bus, ledger: new LedgerApi(db.handle, { bus }) };
      })();
      let broken = true;
      let claimCalls = 0;
      const flaky: LedgerApi = new Proxy(real.ledger, {
        get(target, property, receiver) {
          if (property === 'claimPipelineEntry') {
            return (input: Parameters<LedgerApi['claimPipelineEntry']>[0]) => {
              claimCalls += 1;
              if (broken) throw new Error('persistent claim-write failure');
              return target.claimPipelineEntry(input);
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const h = boot(undefined, { retryBackoffMs: 5_000, ledger: flaky, bus: real.bus });
      h.service.enqueue({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
      await h.service.whenIdle();
      const afterFirst = claimCalls;
      expect(afterFirst).toBe(1);
      // Eight windows: the ladder stands down after four failed passes —
      // a mid-pass reset would keep retrying forever.
      for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(5_000);
      expect(claimCalls).toBe(4);
      // Healing plus a natural trigger recovers.
      broken = false;
      h.service.schedule();
      await h.service.whenIdle();
      expect(h.service.entry('pipe-a')?.state).toBe('admitted');
      h.db.close();
      real.db.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('pipeline service — r3 blocker repairs', () => {
  it('boot reconciliation re-reads live rows and never blocks a dispatch its own recovery started (B2)', async () => {
    const h = boot();
    // Fixture writes go through a BUSLESS ledger handle on the same
    // database: the service must observe exactly the crash snapshot at
    // reconcileAtBoot, not react to the setup itself.
    const setup = new LedgerApi(h.db.handle);
    // A: committed but never started (crash shape). B: no job yet.
    h.capacity = { capacity: 4, occupied: 4, queued: 0, available: 0 };
    setup.enqueuePipelineEntry({ id: 'pipe-a', repoPath: '/tmp/demo', title: 'A', briefing: 'A' });
    setup.claimPipelineEntry({ id: 'pipe-a', holder: 'silas-pipeline' });
    setup.addJob({ id: 'pipe-a', repo: 'demo', title: 'A', briefing: 'A' });
    setup.setJobStatus('pipe-a', 'working');
    setup.enqueuePipelineEntry({ id: 'pipe-b', repoPath: '/tmp/demo', title: 'B', briefing: 'B' });
    setup.claimPipelineEntry({ id: 'pipe-b', holder: 'silas-pipeline' });
    // The nested pass that A's recovery starts will claim and dispatch B
    // and YIELD there (delayed startup); the boot loop must then skip its
    // stale B record instead of blocking a live dispatch.
    let releaseHold!: () => void;
    h.holdDispatch = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    h.capacity = { capacity: 4, occupied: 0, queued: 0, available: 4 };
    const report = h.service.reconcileAtBoot();
    expect(h.ledger.getPipelineEntry('pipe-b')?.state).toBe('admitting');
    expect(h.ledger.getJob('pipe-b')).toBeNull(); // dispatch still in flight
    releaseHold();
    await h.service.whenIdle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await h.service.whenIdle();
    expect(report.examined).toBe(1); // only A was still un-owned at its turn
    expect(h.service.entry('pipe-a')?.state).toBe('admitted');
    expect(h.service.entry('pipe-b')?.state).toBe('admitted');
    expect(h.ledger.getJob('pipe-b')?.status).not.toBe('blocked');
    const cards = h.ledger
      .listNotifications()
      .filter((row) => row.kind === 'pipeline.adopted-without-worker');
    expect(cards.map((card) => card.title)).toEqual(['Interrupted admission: A']);
    h.db.close();
  });

  it('keeps the claim when the interrupted-startup obligation cannot be recorded, then adopts after healing (B3)', async () => {
    const real = (() => {
      const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-b3-'));
      cleanupDirs.push(dir);
      const db = new LedgerDb(dir);
      const bus = new EventBus({});
      return { db, bus, ledger: new LedgerApi(db.handle, { bus }) };
    })();
    let broken = true;
    const flaky: LedgerApi = new Proxy(real.ledger, {
      get(target, property, receiver) {
        if (property === 'setJobStatus') {
          return (id: string, status: string) => {
            if (broken && status === 'blocked') throw new Error('transient status write failure');
            return target.setJobStatus(id, status);
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const h = boot(undefined, { ledger: flaky, bus: real.bus });
    const setup = new LedgerApi(real.db.handle);
    h.capacity = { capacity: 4, occupied: 4, queued: 0, available: 0 };
    setup.enqueuePipelineEntry({ id: 'pipe-crash', repoPath: '/tmp/demo', title: 'Crash', briefing: 'Crash' });
    setup.claimPipelineEntry({ id: 'pipe-crash', holder: 'silas-pipeline' });
    setup.addJob({ id: 'pipe-crash', repo: 'demo', title: 'Crash', briefing: 'Crash' });
    setup.setJobStatus('pipe-crash', 'working');
    h.capacity = { capacity: 4, occupied: 0, queued: 0, available: 4 };
    const report = h.service.reconcileAtBoot();
    // The obligation was not durable: the claim is KEPT (never adopted
    // without follow-through) and the entry stays in recovery.
    expect(report).toEqual({ examined: 1, adopted: 0, requeued: 1 });
    expect(h.service.entry('pipe-crash')?.state).toBe('admitting');
    expect(
      h.ledger.listNotifications().filter((row) => row.kind === 'pipeline.adopted-without-worker'),
    ).toHaveLength(0);
    // Healing plus a retry records the obligation and adopts.
    broken = false;
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.service.entry('pipe-crash')?.state).toBe('admitted');
    expect(h.ledger.getJob('pipe-crash')?.status).toBe('blocked');
    expect(
      h.ledger.listNotifications().filter((row) => row.kind === 'pipeline.adopted-without-worker'),
    ).toHaveLength(1);
    h.db.close();
    real.db.close();
  });

  it('applies the interrupted-startup check to a live dispatch failure too (B3)', async () => {
    const h = boot();
    // A dispatch that committed the job and moved it to working, then
    // threw outside its own blocking handler (e.g. the handoff write).
    h.mode = 'throw-after-handoff';
    h.service.enqueue({ id: 'pipe-live', repoPath: '/tmp/demo', title: 'L', briefing: 'L' });
    await h.service.whenIdle();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await h.service.whenIdle();
    expect(h.service.entry('pipe-live')?.state).toBe('admitted');
    // No worker ever started: the live adoption path surfaced the durable
    // obligation (blocked + note + one card) instead of silently adopting.
    expect(h.ledger.getJob('pipe-live')?.status).toBe('blocked');
    expect(h.ledger.getJob('pipe-live')?.note).toContain('no worker ever started');
    const cards = h.ledger
      .listNotifications()
      .filter((row) => row.kind === 'pipeline.adopted-without-worker');
    expect(cards).toHaveLength(1);
    expect(h.calls).toHaveLength(1); // never re-dispatched
    h.db.close();
  });

  it('bounds a persistently failing claim release on the recovery ladder (W1)', async () => {
    vi.useFakeTimers();
    try {
      const real = (() => {
        const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-service-w1b-'));
        cleanupDirs.push(dir);
        const db = new LedgerDb(dir);
        const bus = new EventBus({});
        return { db, bus, ledger: new LedgerApi(db.handle, { bus }) };
      })();
      let broken = true;
      let releaseCalls = 0;
      const flaky: LedgerApi = new Proxy(real.ledger, {
        get(target, property, receiver) {
          if (property === 'releasePipelineClaim') {
            return (input: Parameters<LedgerApi['releasePipelineClaim']>[0]) => {
              releaseCalls += 1;
              if (broken) throw new Error('persistent release failure');
              return target.releasePipelineClaim(input);
            };
          }
          return Reflect.get(target, property, receiver);
        },
      });
      const h = boot(undefined, { retryBackoffMs: 5_000, ledger: flaky, bus: real.bus });
      // Hand-crafted stale claim with no job: the only recovery is release.
      // The fixture is written through a busless handle so no setup pass
      // races the claim.
      const setup = new LedgerApi(real.db.handle);
      h.capacity = { capacity: 4, occupied: 4, queued: 0, available: 0 };
      setup.enqueuePipelineEntry({ id: 'pipe-stuck', repoPath: '/tmp/demo', title: 'S', briefing: 'S' });
      setup.claimPipelineEntry({ id: 'pipe-stuck', holder: 'silas-pipeline' });
      h.capacity = { capacity: 4, occupied: 0, queued: 0, available: 4 };
      h.service.schedule();
      await h.service.whenIdle();
      expect(h.service.entry('pipe-stuck')?.state).toBe('admitting');
      // Bounded: attempts stand down after four failures, never spin.
      for (let i = 0; i < 8; i += 1) await vi.advanceTimersByTimeAsync(5_000);
      expect(releaseCalls).toBe(4);
      // Healing plus a natural trigger recovers the accepted brief.
      broken = false;
      h.service.schedule();
      await h.service.whenIdle();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.service.entry('pipe-stuck')?.state).toBe('admitted');
      h.db.close();
      real.db.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('pipeline admission — the briefing-review gate (#551)', () => {
  it('A1: a READY review admits through the pipeline and dispatches with its provenance (#551)', async () => {
    const h = bootWithReview();
    const armed = await armReview(h.review, h.repo);
    for (const lens of armed.lenses) submitLens(h.review, h.repo, armed, lens as BriefingReviewLens);
    h.service.enqueue({ id: 'pipe-review-ready', repoPath: h.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.briefingReview).toMatchObject({
      reviewId: armed.reviewId,
      briefingSha256: armed.briefingSha256,
      round: 1,
      generation: 1,
      verdict: 'READY',
      tier: 'low',
      pushbackReason: null,
    });
    expect(h.service.entry('pipe-review-ready')?.state).toBe('admitted');
    expect(h.ledger.getJob('pipe-review-ready')).not.toBeNull();
    h.db.close();
  });

  it('auto-attaches a recorded push-back as the dispatch provenance (#551)', async () => {
    const h = bootWithReview();
    const armed = await armReview(h.review, h.repo);
    h.review.pushback({
      repoPath: h.repo.path,
      briefingSha256: armed.briefingSha256,
      reason: 'owner ruled the finding out of scope',
      by: 'gru',
    });
    h.service.enqueue({ id: 'pipe-review-pushed', repoPath: h.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.briefingReview).toMatchObject({
      verdict: 'PUSHED-BACK',
      pushbackReason: 'owner ruled the finding out of scope',
    });
    h.db.close();
  });

  it('defers a pending enforced-tier entry without dispatching, counting a failure, or arming a retry (#551)', async () => {
    vi.useFakeTimers();
    try {
      const h = bootWithReview({ retryBackoffMs: 5_000 });
      await armReview(h.review, h.repo, { tier: 'medium' });
      h.service.enqueue({ id: 'pipe-pending', repoPath: h.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
      await h.service.whenIdle();
      const entry = h.service.entry('pipe-pending');
      expect(entry?.state).toBe('waiting');
      expect(entry?.deferReason).toContain('briefing_review_pending');
      expect(entry?.failureCount).toBe(0);
      expect(entry?.failureReason).toBeNull();
      expect(h.calls).toHaveLength(0);
      const claims = (): number =>
        h.ledger.listEvents({ limit: 100 }).filter((event) => event.kind === 'pipeline.claimed').length;
      expect(claims()).toBe(1);
      // No 5-second retry poller: a gate deferral is lifted by a verdict or
      // push-back (an external trigger), never by the bounded backoff.
      await vi.advanceTimersByTimeAsync(30_000);
      expect(claims()).toBe(1);
      expect(h.calls).toHaveLength(0);
      expect(h.ledger.getJob('pipe-pending')).toBeNull();
      h.db.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('appends no event when a pass re-checks an unchanged deferral (#551)', async () => {
    const h = bootWithReview();
    await armReview(h.review, h.repo, { tier: 'medium' });
    h.service.enqueue({ id: 'pipe-still-pending', repoPath: h.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await h.service.whenIdle();
    expect(h.service.entry('pipe-still-pending')?.deferReason).toContain('briefing_review_pending');
    const before = h.ledger.listEvents({ limit: 500 }).length;
    h.service.schedule();
    await h.service.whenIdle();
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.ledger.listEvents({ limit: 500 }).length).toBe(before);
    h.db.close();
  });

  it('defers a CHANGES-NEEDED enforced-tier entry as a wait, not a failure (#551)', async () => {
    const h = bootWithReview();
    const armed = await armReview(h.review, h.repo, { tier: 'medium' });
    submitLens(h.review, h.repo, armed, 'stranger', 'CHANGES-NEEDED', [blockFinding()]);
    h.service.enqueue({ id: 'pipe-changes', repoPath: h.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await h.service.whenIdle();
    const entry = h.service.entry('pipe-changes');
    expect(entry?.state).toBe('waiting');
    expect(entry?.deferReason).toContain('briefing_review_not_ready');
    expect(entry?.failureCount).toBe(0);
    expect(h.calls).toHaveLength(0);
    h.db.close();
  });

  it('defers a revised briefing whose chain has an enforced review for another sha (#551)', async () => {
    const h = bootWithReview();
    await armReview(h.review, h.repo, {
      tier: 'medium',
      briefing: `${REVIEW_BRIEFING}\n- Revision 2 settles the empty-history case.`,
    });
    h.service.enqueue({ id: 'pipe-required', repoPath: h.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await h.service.whenIdle();
    const entry = h.service.entry('pipe-required');
    expect(entry?.state).toBe('waiting');
    expect(entry?.deferReason).toContain('briefing_review_required');
    expect(entry?.failureCount).toBe(0);
    expect(h.calls).toHaveLength(0);
    h.db.close();
  });

  it('admits advisory tiers with no provenance: stage 1 and a low tier at auto (#551)', async () => {
    const stageOne = bootWithReview({ stage: 1 });
    await armReview(stageOne.review, stageOne.repo, { tier: 'medium' });
    stageOne.service.enqueue({ id: 'pipe-stage-one', repoPath: stageOne.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await stageOne.service.whenIdle();
    expect(stageOne.calls).toHaveLength(1);
    expect(stageOne.calls[0]?.briefingReview).toBeUndefined();
    expect(stageOne.service.entry('pipe-stage-one')?.state).toBe('admitted');
    stageOne.db.close();

    const autoLow = bootWithReview({ stage: 'auto' });
    await armReview(autoLow.review, autoLow.repo, { tier: 'low' });
    autoLow.service.enqueue({ id: 'pipe-auto-low', repoPath: autoLow.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await autoLow.service.whenIdle();
    expect(autoLow.calls).toHaveLength(1);
    expect(autoLow.calls[0]?.briefingReview).toBeUndefined();
    expect(autoLow.service.entry('pipe-auto-low')?.state).toBe('admitted');
    autoLow.db.close();
  });

  it('clears the deferral when the verdict lands and admits with provenance (#551)', async () => {
    const h = bootWithReview();
    const armed = await armReview(h.review, h.repo, { tier: 'medium' });
    h.service.enqueue({ id: 'pipe-verdict', repoPath: h.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await h.service.whenIdle();
    expect(h.service.entry('pipe-verdict')?.deferReason).toContain('briefing_review_pending');
    for (const lens of armed.lenses) submitLens(h.review, h.repo, armed, lens as BriefingReviewLens);
    await h.service.whenIdle();
    expect(h.service.entry('pipe-verdict')?.state).toBe('admitted');
    expect(h.service.entry('pipe-verdict')?.deferReason).toBeNull();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.briefingReview).toMatchObject({ reviewId: armed.reviewId, verdict: 'READY' });
    expect(h.ledger.listEvents({ limit: 100 }).filter((event) => event.kind === 'pipeline.deferred-cleared')).toHaveLength(1);
    h.db.close();
  });

  it('refreshes a pending deferral in place when a lens lands CHANGES-NEEDED (#551)', async () => {
    const h = bootWithReview();
    const armed = await armReview(h.review, h.repo, { tier: 'medium' });
    h.service.enqueue({ id: 'pipe-refresh', repoPath: h.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await h.service.whenIdle();
    expect(h.service.entry('pipe-refresh')?.deferReason).toContain('briefing_review_pending');
    const refreshes = (): number =>
      h.ledger.listEvents({ limit: 500 }).filter((event) => event.kind === 'pipeline.deferred-refreshed').length;
    expect(refreshes()).toBe(0);
    // One lens's blocking finding decides the review: the same pass that the
    // verdict event schedules rewrites the wait's refusal code in place.
    submitLens(h.review, h.repo, armed, 'stranger', 'CHANGES-NEEDED', [blockFinding()]);
    await h.service.whenIdle();
    const refreshed = h.service.entry('pipe-refresh');
    expect(refreshed?.state).toBe('waiting');
    expect(refreshed?.deferReason).toContain('briefing_review_not_ready');
    expect(refreshed?.failureCount).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(refreshes()).toBe(1);
    // The next pass reads the same code: no write and no duplicate event.
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.service.entry('pipe-refresh')?.deferReason).toContain('briefing_review_not_ready');
    expect(refreshes()).toBe(1);
    expect(h.calls).toHaveLength(0);
    h.db.close();
  });

  it('admits with no provenance when the briefing review is disabled (#551)', async () => {
    const h = bootWithReview({ enabled: false });
    h.service.enqueue({ id: 'pipe-disabled', repoPath: h.repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]?.briefingReview).toBeUndefined();
    expect(h.service.entry('pipe-disabled')?.state).toBe('admitted');
    expect(h.service.entry('pipe-disabled')?.deferReason).toBeNull();
    h.db.close();
  });

  it('adopts an existing matching job without consulting the gate again (#551)', async () => {
    const repo = makeFixtureRepo('refunds-api');
    fixtures.push(repo);
    const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-adopt-'));
    cleanupDirs.push(dir);
    const db = new LedgerDb(dir);
    const bus = new EventBus({});
    const ledger = new LedgerApi(db.handle, { bus });
    const gateCalls: unknown[] = [];
    const h = boot(undefined, {
      ledger,
      bus,
      briefingReview: () => ({
        evaluateDispatch: (input) => {
          gateCalls.push(input);
          throw new Error('the gate must never run when an existing matching job is adopted');
        },
      }),
    });
    // Setup through a busless handle: no pass may claim the entry first.
    const setup = new LedgerApi(db.handle);
    setup.enqueuePipelineEntry({ id: 'pipe-adopt', repoPath: repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    setup.claimPipelineEntry({ id: 'pipe-adopt', holder: 'silas-pipeline' });
    setup.addJob({ id: 'pipe-adopt', repo: 'refunds-api', title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    setup.appendCustomEvent({ kind: 'job.minion-spawned', jobId: 'pipe-adopt', payload: {} });
    const report = h.service.reconcileAtBoot();
    await h.service.whenIdle();
    expect(report).toEqual({ examined: 1, adopted: 1, requeued: 0 });
    expect(gateCalls).toHaveLength(0);
    expect(h.service.entry('pipe-adopt')?.state).toBe('admitted');
    expect(h.ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_DISPATCHED] })).toHaveLength(0);
    db.close();
    h.db.close();
  });

  it('records briefing.review-dispatched through the real DispatchService (#551)', async () => {
    const repo = makeFixtureRepo('refunds-api');
    fixtures.push(repo);
    const dataDir = mkdtempSync(join(tmpdir(), 'gru-pipeline-e2e-'));
    cleanupDirs.push(dataDir);
    const laneRoot = mkdtempSync(join(tmpdir(), 'gru-pipeline-e2e-lanes-'));
    cleanupDirs.push(laneRoot);
    const db = new LedgerDb(dataDir);
    const bus = new EventBus({});
    const ledger = new LedgerApi(db.handle, { bus });
    const notifications = new NotificationCenter({ ledger, bus });
    const worktrees = new InMemoryWorktreePort(laneRoot, ledger);
    let spawned = 0;
    const dispatch = new DispatchService({
      ledger,
      worktrees,
      bus,
      spawner: async () => {
        spawned += 1;
        return {
          id: `e2e-minion-${String(spawned)}`,
          role: 'minion',
          sessionFile: null,
          prompt: async () => {},
        } as unknown as AgentHandle;
      },
    });
    const review = reviewFixture({ ledger, repo, notifications });
    const armed = await armReview(review, repo);
    for (const lens of armed.lenses) submitLens(review, repo, armed, lens as BriefingReviewLens);
    const service = new PipelineService({
      ledger,
      dispatch,
      briefingReview: review,
      capacity: () => ({ capacity: 4, occupied: 0, queued: 0, available: 4 }),
      bus,
      notifications,
    });
    liveServices.push(service);
    service.enqueue({ id: 'pipe-e2e', repoPath: repo.path, title: REVIEW_TITLE, briefing: REVIEW_BRIEFING });
    await vi.waitFor(() => expect(ledger.getJob('pipe-e2e')).not.toBeNull());
    await service.whenIdle();
    const recorded = ledger.listEventsAfter(0, { kinds: [BRIEFING_REVIEW_DISPATCHED] });
    expect(recorded).toHaveLength(1);
    expect(recorded[0]?.payload).toMatchObject({
      job_id: 'pipe-e2e',
      review_id: armed.reviewId,
      briefing_sha_256: armed.briefingSha256,
      verdict: 'READY',
    });
    service.dispose();
    db.close();
  });
});

describe('pipeline admission — a correction at the briefing-review cap (#640)', () => {
  it('at the cap an entry with no hold takes its correction BEFORE the push-back; a push-back first admits it without one', async () => {
    const correction = { body: 'Read the refunds back newest first.', approval: { by: 'gru', reference: 'journal j-1200' } };
    for (const order of ['attach-first', 'push-back-first'] as const) {
      const repo = makeFixtureRepo('refunds-api');
      fixtures.push(repo);
      const dataDir = mkdtempSync(join(tmpdir(), 'gru-pipeline-cap-'));
      cleanupDirs.push(dataDir);
      const db = new LedgerDb(dataDir);
      const bus = new EventBus({});
      const ledger = new LedgerApi(db.handle, { bus });
      const notifications = new NotificationCenter({ ledger, bus });
      const prompts: string[] = [];
      const dispatch = new DispatchService({
        ledger,
        worktrees: new InMemoryWorktreePort(join(dataDir, 'lanes'), ledger),
        bus,
        spawner: async () => ({
          id: 'cap-minion',
          role: 'minion',
          sessionFile: null,
          prompt: async (text: string) => { prompts.push(text); },
          health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }),
        }) as unknown as AgentHandle,
      });
      const review = reviewFixture({ ledger, repo, notifications });
      // Three trailing CHANGES-NEEDED rounds of one heist: the cap.
      let last: ArmedForTest | undefined;
      let briefing = REVIEW_BRIEFING;
      for (const round of [1, 2, 3]) {
        briefing = `${REVIEW_BRIEFING}\n- Revision ${String(round)}.`;
        last = await armReview(review, repo, { briefing, tier: 'medium' });
        submitLens(review, repo, last, 'stranger', 'CHANGES-NEEDED', [blockFinding()]);
      }
      const service = new PipelineService({
        ledger,
        dispatch,
        briefingReview: review,
        capacity: () => ({ capacity: 4, occupied: 0, queued: 0, available: 4 }),
        bus,
        notifications,
      });
      liveServices.push(service);
      service.enqueue({ id: 'pipe-capped', repoPath: repo.path, title: REVIEW_TITLE, briefing });
      await service.whenIdle();
      const deferred = service.entry('pipe-capped')!;
      expect(deferred).toMatchObject({ state: 'waiting', holdReason: null });
      // The deferral Gru reads states the order, and is stored whole.
      expect(deferred.deferReason).toContain('at the briefing-review round cap');
      expect(deferred.deferReason!.endsWith(BRIEFING_REVIEW_CAP_ROUTE)).toBe(true);
      expect(deferred.deferReason).toContain(
        'Pipeline entry, held or not: attach it FIRST (POST /api/pipeline/entries/<id>/correction), then push back',
      );
      const pushBack = () => review.pushback({
        repoPath: repo.path, briefingSha256: last!.briefingSha256, reason: 'shipping with a correction', by: 'gru',
      });
      if (order === 'attach-first') {
        service.attachCorrection('pipe-capped', correction);
        expect(ledger.getJob('pipe-capped')).toBeNull(); // still deferred
        pushBack();
        await vi.waitFor(() => expect(ledger.latestJobEvent('pipe-capped', 'job.delivered')).not.toBeNull());
        await service.whenIdle();
        expect(ledger.listJobAmendments('pipe-capped')).toMatchObject([{ version: 1, effect: 'material', body: correction.body }]);
        expect(prompts).toHaveLength(1);
        expect(prompts[0]).toContain(correction.body);
        expect(ledger.latestJobEvent('pipe-capped', 'job.delivered')!.payload).toMatchObject({ work_revision: 1 });
      } else {
        // Why the order matters: the push-back claims the entry in the same call.
        pushBack();
        expect(() => service.attachCorrection('pipe-capped', correction))
          .toThrow(expect.objectContaining({ code: 'pipeline_correction_too_late' }));
        await vi.waitFor(() => expect(ledger.latestJobEvent('pipe-capped', 'job.delivered')).not.toBeNull());
        await service.whenIdle();
        expect(ledger.listJobAmendments('pipe-capped')).toEqual([]);
        expect(prompts[0]).not.toContain(correction.body);
      }
      expect(service.entry('pipe-capped')!.state).toBe('admitted');
      service.dispose();
      db.close();
    }
  });
});

describe('pipeline delivery eligibility gate (#363 S06-0-07)', () => {
  it('the restart-recovery gate runs this file: its historical-only prerequisite regression is part of that focused gate', () => {
    const toml = readFileSync(join(import.meta.dirname, '..', '.gru-command', 'worktree.toml'), 'utf8');
    const gate = /^restart-recovery-progress = "([^"]*)"$/mu.exec(toml)?.[1];
    expect(gate, 'the restart-recovery-progress scope exists').toBeDefined();
    expect(gate!.split(' ')).toContain('test/pipeline-service.test.ts');
  });
});

describe('pipeline task profiles (#799)', () => {
  /** A game repository set the test can grow, and designer/engineer/quick
   * resolving as config would (anything else is unknown). */
  function profilePort(gameRepos: Set<string>): NonNullable<PipelineServiceOptions['taskProfiles']> {
    const known = new Map<string, ResolvedTaskProfile>([
      ['designer', { profile: 'designer', runtime: 'pi', model: 'astern/astra', thinkingLevel: 'high' }],
      ['engineer', { profile: 'engineer', runtime: 'claude-code', model: 'opus', thinkingLevel: 'default' }],
    ]);
    return {
      isGameRepo: (repo) => gameRepos.has(repo),
      resolve: (name) => {
        const resolved = known.get(name);
        if (resolved === undefined) throw new TaskProfileError(`unknown task profile "${name}" (configured profiles: designer, engineer)`, name);
        return resolved;
      },
      nameable: () => [...known.values()].map(({ profile, runtime, model }) => ({ profile, runtime, model })),
    };
  }

  it('stores the profile an entry names, passes it to dispatch at admission, and refuses at the door what dispatch would', async () => {
    const games = new Set(['pp3d']);
    const h = boot(undefined, { taskProfiles: profilePort(games) });
    const receipt = h.service.enqueue({ id: 'look-a', repoPath: '/tmp/pp3d', title: 'Look review', briefing: 'Render three looks.', profile: 'designer' });
    expect(receipt).toMatchObject({ entryId: 'look-a', profile: 'designer', duplicate: false });
    expect(h.service.entry('look-a')?.profile).toBe('designer');
    // A replay returns the acceptance receipt, profile included.
    expect(h.service.enqueue({ id: 'look-a', repoPath: '/tmp/pp3d', title: 'Look review', briefing: 'Render three looks.', profile: 'designer' }))
      .toMatchObject({ profile: 'designer', duplicate: true });
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ jobId: 'look-a', profile: 'designer' });
    expect(h.calls[0]?.acceptedWithoutProfile).toBeUndefined();

    // The door: nothing named on a game repository (listing what can be),
    // an unknown profile, a profile on a software repository, and a
    // request and briefing that disagree. None leaves a row or an event.
    const refusals: [string, Parameters<PipelineService['enqueue']>[0], RegExp][] = [
      ['unnamed', { id: 'look-b', repoPath: '/tmp/pp3d', title: 'Look', briefing: 'Render.' }, /game-dev repository "pp3d" but names no task profile.*designer \(pi, model astern\/astra\)/u],
      ['unknown', { id: 'look-c', repoPath: '/tmp/pp3d', title: 'Look', briefing: 'Render.', profile: 'animator' }, /unknown task profile "animator"/u],
      ['software', { id: 'app-a', repoPath: '/tmp/app', title: 'App', briefing: 'Build.', profile: 'engineer' }, /task profile "engineer", but repository "app" is not in game_dev\.repos/u],
      ['conflict', { id: 'look-d', repoPath: '/tmp/pp3d', title: 'Look', briefing: JSON.stringify({ heist: { profile: 'designer' } }), profile: 'engineer' }, /names task profile "engineer", but its briefing carries "designer"/u],
    ];
    const events = h.ledger.listEvents().length;
    for (const [label, input, words] of refusals) {
      expect(() => h.service.enqueue(input), label).toThrow(words);
      expect(() => h.service.enqueue(input), label).toThrow(TaskProfileError);
      expect(h.service.entry(input.id), label).toBeNull();
    }
    expect(() => h.service.enqueue(refusals[0]![1])).toThrow(TaskProfileMissingError);
    expect(h.ledger.listEvents()).toHaveLength(events);
    // A briefing's own profile passes the door; a software entry naming none too.
    expect(h.service.enqueue({ id: 'look-e', repoPath: '/tmp/pp3d', title: 'Look', briefing: JSON.stringify({ heist: { profile: 'designer' } }) }).profile).toBeNull();
    expect(h.service.enqueue({ id: 'app-b', repoPath: '/tmp/app', title: 'App', briefing: 'Build.' }).profile).toBeNull();
  });

  it('admits an entry accepted before its repository needed a profile as accepted, never refused, and marks only that one', async () => {
    const games = new Set<string>();
    const h = boot(undefined, { taskProfiles: profilePort(games) });
    h.capacity = { capacity: 4, occupied: 4, queued: 0, available: 0 };
    // Accepted while the repository was software.
    h.service.enqueue({ id: 'old-a', repoPath: '/tmp/pp3d', title: 'Old', briefing: 'Old work.' });
    // The repository joins [game_dev] repos; new work there must name one.
    games.add('pp3d');
    // An id already accepted is not judged again: its replay gets the
    // acceptance receipt, and a changed body the ledger's conflict.
    expect(h.service.enqueue({ id: 'old-a', repoPath: '/tmp/pp3d', title: 'Old', briefing: 'Old work.' })).toMatchObject({ entryId: 'old-a', duplicate: true, profile: null });
    expect(() => h.service.enqueue({ id: 'old-a', repoPath: '/tmp/pp3d', title: 'Old', briefing: 'Changed work.' })).toThrow(PipelineConflictError);
    expect(() => h.service.enqueue({ id: 'new-a', repoPath: '/tmp/pp3d', title: 'New', briefing: 'New work.' })).toThrow(TaskProfileMissingError);
    h.service.enqueue({ id: 'new-b', repoPath: '/tmp/pp3d', title: 'New', briefing: 'New work.', profile: 'engineer' });
    h.capacity = { capacity: 4, occupied: 0, queued: 0, available: 4 };
    h.service.schedule();
    await h.service.whenIdle();
    expect(h.calls.map((call) => [call.jobId, call.profile ?? null, call.acceptedWithoutProfile ?? null]))
      .toEqual([['old-a', null, true], ['new-b', 'engineer', null]]);
    expect(h.service.entry('old-a')?.state).toBe('admitted');
  });

  it('runs a profile-less game entry written before migration 51 on role config through the real dispatcher, with a warning', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'gru-pipeline-799-'));
    cleanupDirs.push(dataDir);
    const repoPath = join(dataDir, 'pp3d');
    mkdirSync(repoPath, { recursive: true });
    const old = new LedgerDb(dataDir, { migrations: MIGRATIONS.slice(0, 50) });
    new LedgerApi(old.handle).enqueuePipelineEntry({ id: 'before-51', repoPath, title: 'Old entry', briefing: 'Old work.' });
    old.close();
    const db = new LedgerDb(dataDir);
    const bus = new EventBus({});
    const ledger = new LedgerApi(db.handle, { bus });
    expect(ledger.getPipelineEntry('before-51')?.profile).toBeNull();
    const logs: string[] = [];
    const spawned: SpawnOptions[] = [];
    const dispatch = new DispatchService({
      ledger, bus,
      worktrees: new InMemoryWorktreePort(join(dataDir, 'lanes'), ledger),
      isGameRepo: (repo) => repo === 'pp3d',
      resolveTaskProfile: () => { throw new Error('no profile is resolved for this entry'); },
      log: (_level, msg) => { logs.push(msg); },
      spawner: async (_role, options) => {
        spawned.push(options ?? {});
        return { id: 'old-minion', role: 'minion', sessionFile: null, prompt: async () => {} } as unknown as AgentHandle;
      },
    });
    const service = new PipelineService({
      ledger, dispatch, bus, capacity: () => ({ capacity: 2, occupied: 0, queued: 0, available: 2 }),
      taskProfiles: profilePort(new Set(['pp3d'])),
    });
    liveServices.push(service);
    service.schedule();
    await service.whenIdle();
    expect(service.entry('before-51')?.state).toBe('admitted');
    expect(spawned).toHaveLength(1);
    expect(spawned[0]?.taskProfile).toBeUndefined();
    expect(ledger.latestJobEvent('before-51', 'job.task-profile')).toBeNull();
    expect(logs).toContain('pipeline entry runs on role config: it was accepted before game task profiles were required of it');
    db.close();
  });
});
