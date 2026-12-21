import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus, type BusEvent } from '../src/events/bus.js';
import {
  JobExecutionStop,
  jobStopFailedNotice,
  jobStopIncidents,
  jobStopResidue,
  jobStopUnprovenNotice,
  watchParkedJobs,
  type JobStopDeps,
} from '../src/dispatch/job-stop.js';
import { DispatchService } from '../src/dispatch/service.js';
import { LedgerApi, type ChildWorkerRecord } from '../src/ledger/api.js';
import { ownerAttentionFor } from '../src/notifications/attention.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { LedgerDb } from '../src/ledger/db.js';
import type { AgentHandle } from '../src/runtime/types.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';

const JOB = 'job-stop';

interface Fixture {
  readonly ledger: LedgerApi;
  readonly db: LedgerDb;
  readonly stop: JobExecutionStop;
  readonly incidents: ReturnType<typeof jobStopIncidents>;
  readonly cards: () => ReturnType<LedgerApi['listOpenNotificationsByKinds']>;
  readonly close: () => void;
}

const dirs: string[] = [];
const repos: FixtureRepo[] = [];
afterEach(() => {
  while (repos.length > 0) repos.pop()!.cleanup();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface FakeHandleOptions {
  readonly reject?: boolean;
  readonly gate?: Promise<void>;
  readonly dispose?: () => void;
}

function fakeHandle(id: string, evidence: 'ceased' | 'unknown', opts: FakeHandleOptions = {}): AgentHandle {
  return {
    id,
    role: 'minion',
    sessionFile: null,
    capabilities: {},
    health: () => ({ state: 'streaming', lastActivity: null, sessionFile: null }),
    dispose: async () => {
      opts.dispose?.();
      await opts.gate;
      if (opts.reject === true) throw new Error('dispose rejected');
    },
    cessationEvidence: () => evidence,
  } as unknown as AgentHandle;
}

function fixture(opts: {
  readonly agents?: readonly { readonly id: string; readonly state: 'spawning' | 'idle' | 'streaming' | 'error' }[];
  readonly handles?: ReadonlyMap<string, AgentHandle>;
  /** Like `handles`, but read live: a test adds and removes entries. */
  readonly liveHandles?: ReadonlyMap<string, AgentHandle>;
  readonly reviews?: JobStopDeps['reviews'];
  readonly notifyUnproven?: JobStopDeps['notifyUnproven'];
  readonly notifyResolved?: JobStopDeps['notifyResolved'];
  /** Issue #559: the scheduler's per-job verification cancel. */
  readonly cancelVerification?: JobStopDeps['cancelVerification'];
  /** Runs after the lane is working and BEFORE the park that opens the
   * hold, so a test can seed events that genuinely predate the hold. */
  readonly beforePark?: (ledger: LedgerApi) => void;
  /** Wire the owner card and the park watcher as `main.ts` does (#810). */
  readonly wired?: boolean;
  readonly admissionWaitMs?: number;
} = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'gru-job-stop-'));
  dirs.push(dir);
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  const incidents = jobStopIncidents({ ledger, notifications: new NotificationCenter({ ledger, bus, log: () => {} }) });
  ledger.addJob({ id: JOB, repo: 'gru-command', title: 'stop the producers', briefing: 'b' });
  ledger.setJobStatus(JOB, 'working');
  opts.beforePark?.(ledger);
  ledger.setJobStatus(JOB, 'parked');
  for (const agent of opts.agents ?? []) {
    ledger.registerAgent({ id: agent.id, role: 'minion', jobId: JOB, parentage: 'top-level' });
    ledger.setAgentState(agent.id, agent.state);
  }
  const handles = opts.liveHandles ?? new Map(opts.handles ?? []);
  const stop = new JobExecutionStop({
    ledger,
    handles: { list: () => [...handles.values()] },
    children: null,
    reviews: opts.reviews === undefined ? null : opts.reviews,
    ...(opts.wired !== true ? {} : {
      notifyUnproven: (outcome) => incidents.open(outcome.jobId, jobStopUnprovenNotice(outcome)),
      notifyResolved: incidents.resolve,
      notifyFailed: (jobId, error) => incidents.open(jobId, jobStopFailedNotice(jobId, error)),
    }),
    ...(opts.admissionWaitMs === undefined ? {} : { admissionWaitMs: opts.admissionWaitMs }),
    ...(opts.notifyUnproven === undefined ? {} : { notifyUnproven: opts.notifyUnproven }),
    ...(opts.notifyResolved === undefined ? {} : { notifyResolved: opts.notifyResolved }),
    ...(opts.cancelVerification === undefined ? {} : { cancelVerification: opts.cancelVerification }),
    log: () => {},
  });
  if (opts.wired === true) {
    watchParkedJobs({ bus, stop, notifyFailed: (jobId, error) => incidents.open(jobId, jobStopFailedNotice(jobId, error)), log: () => {} });
  }
  return {
    ledger, db, stop, incidents,
    cards: () => ledger.listOpenNotificationsByKinds([`job-stop-unproven:${JOB}`]),
    close: () => db.close(),
  };
}

function eventStates(ledger: LedgerApi): readonly string[] {
  return ledger
    .listJobEventsByKinds(JOB, ['job.execution-stop'])
    .map((event) => (event.payload as { state: string }).state)
    .reverse();
}

describe('job execution stop (issue #455)', () => {
  it('records stopped only on positive adapter cessation evidence', async () => {
    const notifyUnproven = vi.fn();
    const notifyResolved = vi.fn();
    const f = fixture({
      agents: [{ id: 'minion-1', state: 'streaming' }],
      handles: new Map([['minion-1', fakeHandle('minion-1', 'ceased')]]),
      reviews: { supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null }) },
      notifyUnproven,
      notifyResolved,
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('stopped');
      expect(outcome.superseded).toBe(false);
      expect(outcome.agents).toEqual([{ agentId: 'minion-1', role: 'minion', state: 'stopped', detail: null }]);
      expect(outcome.reviews.state).toBe('stopped');
      expect(eventStates(f.ledger)).toEqual(['requested', 'stopped']);
      expect(notifyUnproven).not.toHaveBeenCalled();
      expect(notifyResolved).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  });

  it('disposes a live handle whose ledger row reads idle, and proves it from the adapter', async () => {
    // The durable agent row is a projection: a turn_end leaves it idle while
    // the runtime session still owns the process. The stop must not trust it.
    const dispose = vi.fn();
    const f = fixture({
      agents: [{ id: 'minion-idle', state: 'idle' }],
      handles: new Map([['minion-idle', fakeHandle('minion-idle', 'ceased', { dispose })]]),
      reviews: { supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null }) },
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(outcome.agents).toEqual([{ agentId: 'minion-idle', role: 'minion', state: 'stopped', detail: null }]);
      expect(outcome.state).toBe('stopped');
    } finally {
      f.close();
    }
  });

  it('preserves unproven when disposal returns without cessation evidence', async () => {
    const f = fixture({
      agents: [{ id: 'minion-2', state: 'streaming' }],
      handles: new Map([['minion-2', fakeHandle('minion-2', 'unknown')]]),
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.agents[0]?.state).toBe('unproven');
      expect(outcome.agents[0]?.detail).toMatch(/without the adapter observing cessation/);
      expect(eventStates(f.ledger).at(-1)).toBe('unproven');
    } finally {
      f.close();
    }
  });

  it('treats a ledger open turn with no runtime handle as unproven, never stopped', async () => {
    const f = fixture({ agents: [{ id: 'minion-3', state: 'streaming' }] });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.agents[0]?.detail).toMatch(/runtime holds no handle/);
    } finally {
      f.close();
    }
  });

  it('names a failed dispose instead of claiming the producer stopped', async () => {
    const f = fixture({
      agents: [{ id: 'minion-4', state: 'streaming' }],
      handles: new Map([['minion-4', fakeHandle('minion-4', 'ceased', { reject: true })]]),
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.agents[0]?.detail).toMatch(/dispose failed/);
    } finally {
      f.close();
    }
  });

  it('does not hide an unsettled verification behind a stopped verdict', async () => {
    const f = fixture({
      agents: [{ id: 'minion-5', state: 'streaming' }],
      handles: new Map([['minion-5', fakeHandle('minion-5', 'ceased')]]),
    });
    try {
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-open' } });
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.outstanding.join(' ')).toMatch(/unsettled verification run/);
      expect(jobStopResidue(outcome).join(' ')).toMatch(/unsettled verification run/);
    } finally {
      f.close();
    }
  });

  it('drops the verification residue only on the cancel\'s proven-gone record', async () => {
    // Issue #559: the physically stopped run's own terminal is what settles it.
    const f = fixture({
      agents: [{ id: 'minion-5', state: 'streaming' }],
      handles: new Map([['minion-5', fakeHandle('minion-5', 'ceased')]]),
      cancelVerification: async ({ jobId, by, reason }) => {
        f.ledger.appendCustomEvent({
          kind: 'verification.cancelled',
          jobId,
          payload: { run_id: 'run-open', cancelled: true, started: true, ok: false, by, reason, process_group_gone: true },
        });
        return { state: 'stopped', detail: null };
      },
    });
    try {
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-open' } });
      expect(f.ledger.hasUnsettledVerificationRun(JOB)).toBe(true);
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.outstanding).toEqual([]);
      expect(jobStopResidue(outcome)).toEqual([]);
      expect(outcome.state).toBe('stopped');
      expect(eventStates(f.ledger)).toEqual(['requested', 'stopped']);
      expect(f.ledger.hasUnsettledVerificationRun(JOB)).toBe(false);
    } finally {
      f.close();
    }
  });

  it('a proven-gone verification is its own proven stop target', async () => {
    // The #559 lane: a parked job whose ONLY live producer is a scheduled
    // verification (no agent handle, no child, no review round). The cancel
    // proves the run's process group gone, so the pass has a proven target
    // and must record `stopped` — registry absence is not what settles it.
    const f = fixture({
      cancelVerification: async ({ jobId, by, reason }) => {
        f.ledger.appendCustomEvent({
          kind: 'verification.cancelled',
          jobId,
          payload: { run_id: 'run-open', cancelled: true, started: true, ok: false, by, reason, process_group_gone: true },
        });
        return { state: 'stopped', detail: null };
      },
    });
    try {
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-open' } });
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('stopped');
      expect(outcome.outstanding).toEqual([]);
      expect(jobStopResidue(outcome)).toEqual([]);
      expect(f.ledger.hasUnsettledVerificationRun(JOB)).toBe(false);
      expect(eventStates(f.ledger)).toEqual(['requested', 'stopped']);
    } finally {
      f.close();
    }
  });

  it('credits a proven-gone cancel on a later pass that holds no live run', async () => {
    // The boot re-proof: the pass that cancelled is gone and the run is
    // settled, so no cancel is called. The proof must come from the ledger
    // row, not from absence — the lane reached `stopped` once and must stay
    // stopped instead of falling back to 'no stop target exists'.
    const cancelVerification = vi.fn();
    const f = fixture({ cancelVerification });
    try {
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-open' } });
      f.ledger.appendCustomEvent({
        kind: 'verification.cancelled',
        jobId: JOB,
        payload: { run_id: 'run-open', cancelled: true, started: true, ok: false, process_group_gone: true },
      });
      expect(f.ledger.hasUnsettledVerificationRun(JOB)).toBe(false);
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(cancelVerification).not.toHaveBeenCalled();
      expect(outcome.outstanding).toEqual([]);
      expect(outcome.state).toBe('stopped');
      expect(eventStates(f.ledger)).toEqual(['requested', 'stopped']);
    } finally {
      f.close();
    }
  });

  it('does not credit a proven-gone cancel written before the hold began', async () => {
    // A row from an earlier hold proves nothing about this one: the fence is
    // the hold's own start, exactly as for a review receipt.
    const f = fixture({
      beforePark: (ledger) => {
        ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-old' } });
        ledger.appendCustomEvent({
          kind: 'verification.cancelled',
          jobId: JOB,
          payload: { run_id: 'run-old', cancelled: true, started: true, ok: false, process_group_gone: true },
        });
      },
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.outstanding.join(' ')).toMatch(/registry absence is not evidence/u);
    } finally {
      f.close();
    }
  });

  it('names an unproven cancel that carries no reason of its own as still unproven', async () => {
    // The scheduler always names its reason; a cancel that answers without one
    // must not invent a claim about a process group this host may not hold.
    const f = fixture({ cancelVerification: async () => ({ state: 'unproven', detail: null }) });
    try {
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-open' } });
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.outstanding).toEqual(['a scheduled verification is still unproven']);
    } finally {
      f.close();
    }
  });

  it('keeps an unproven cancel as residue carrying the scheduler\'s own reason', async () => {
    const f = fixture({
      agents: [{ id: 'minion-5', state: 'streaming' }],
      handles: new Map([['minion-5', fakeHandle('minion-5', 'ceased')]]),
      cancelVerification: async ({ jobId }) => {
        // The group survived the SIGKILL: the run is terminal but NOT settled.
        f.ledger.appendCustomEvent({
          kind: 'verification.cancelled',
          jobId,
          payload: { run_id: 'run-open', cancelled: true, started: true, ok: false, process_group_gone: false },
        });
        return { state: 'unproven', detail: "run run-open's process group 4242 is still alive after SIGTERM and SIGKILL" };
      },
    });
    try {
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-open' } });
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      // The scheduler's reason reaches the owner, never a generic claim about
      // a process group this host may not even hold.
      expect(outcome.outstanding).toEqual([
        "run run-open's process group 4242 is still alive after SIGTERM and SIGKILL",
      ]);
      expect(jobStopResidue(outcome).join(' ')).toMatch(/process group 4242 is still alive/u);
      // The unproven cancel settles nothing: the run still holds the lane.
      expect(f.ledger.hasUnsettledVerificationRun(JOB)).toBe(true);
      expect(eventStates(f.ledger)).toEqual(['requested', 'unproven']);
    } finally {
      f.close();
    }
  });

  it('carries a foreign-holder reason into the residue instead of claiming the group is alive', async () => {
    // A restored holder was never signalled: the residue must say so, not
    // repeat a claim this process never made.
    const f = fixture({
      agents: [{ id: 'minion-5', state: 'streaming' }],
      handles: new Map([['minion-5', fakeHandle('minion-5', 'ceased')]]),
      cancelVerification: async () => ({
        state: 'unproven',
        detail: 'the run was started by an earlier process — this one holds no signal for its process group, so its stop is unproven',
      }),
    });
    try {
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-open' } });
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.outstanding).toEqual([
        'the run was started by an earlier process — this one holds no signal for its process group, so its stop is unproven',
      ]);
      expect(jobStopResidue(outcome).join(' ')).toMatch(/started by an earlier process/u);
      expect(jobStopResidue(outcome).join(' ')).not.toMatch(/process group is still alive/u);
    } finally {
      f.close();
    }
  });

  it('records an unconfirmed review stop as unproven', async () => {
    const f = fixture({
      reviews: {
        supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 1, confirmed: false, detail: 'session still live' }),
      },
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.reviews).toEqual({ state: 'unproven', roundIds: [], detail: 'session still live' });
    } finally {
      f.close();
    }
  });

  it('without a review service, a recorded live round is unproven — not a skipped pass', async () => {
    const f = fixture();
    try {
      f.ledger.addRound({ jobId: JOB });
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.reviews.state).toBe('unproven');
      expect(outcome.reviews.roundIds).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('cancels tracked child workers and proves a terminal child result', async () => {
    const f = fixture({ agents: [{ id: 'minion-6', state: 'streaming' }] });
    try {
      f.ledger.admitChildWorker({
        id: 'child-1',
        parentAgentId: 'minion-6',
        jobId: JOB,
        purpose: 'research',
        authority: 'read-only',
        task: 'read the lane',
        idempotencyKey: 'k-child',
      });
      const record = f.ledger.getChildWorker('child-1')!;
      const cancel = vi.fn(async (): Promise<ChildWorkerRecord> => ({ ...record, resultState: 'cancelled' }));
      const handle = fakeHandle('minion-6', 'ceased');
      const stop = new JobExecutionStop({
        ledger: f.ledger,
        handles: { list: () => [handle] },
        children: { cancel },
        reviews: { supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null }) },
        log: () => {},
      });
      const outcome = await stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(cancel).toHaveBeenCalledWith('child-1', expect.stringContaining('owner cancelled implementation'));
      expect(outcome.children).toEqual([{ childId: 'child-1', state: 'stopped', detail: null }]);
      expect(outcome.state).toBe('stopped');
    } finally {
      f.close();
    }
  });

  it('notifies the owner exactly once when the stop is unproven', async () => {
    const notify = vi.fn();
    const f = fixture({
      agents: [{ id: 'minion-7', state: 'streaming' }],
      handles: new Map([['minion-7', fakeHandle('minion-7', 'unknown')]]),
      notifyUnproven: notify,
    });
    try {
      await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(notify).toHaveBeenCalledTimes(1);
      expect((notify.mock.calls[0]?.[0] as { state: string }).state).toBe('unproven');
    } finally {
      f.close();
    }
  });

  it('escalates a job-scoped owner incident kind', () => {
    expect(ownerAttentionFor('job-stop-unproven:job-1')).toBe('owner-required');
  });

  it('marks a pass superseded when the owner resumes the lane mid-stop', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const f = fixture({
      agents: [{ id: 'minion-8', state: 'streaming' }],
      handles: new Map([['minion-8', fakeHandle('minion-8', 'ceased', { gate })]]),
      reviews: { supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null }) },
    });
    try {
      f.ledger.setJobStatus(JOB, 'parked');
      const running = f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      f.ledger.setJobStatus(JOB, 'working');
      release();
      const outcome = await running;
      expect(outcome.superseded).toBe(true);
      expect(eventStates(f.ledger).at(-1)).toBe('superseded');
    } finally {
      f.close();
    }
  });

  it('re-proves an interrupted or unproven stop at boot for parked lanes', async () => {
    let disposed = 0;
    const f = fixture({
      agents: [{ id: 'minion-9', state: 'streaming' }],
      handles: new Map([['minion-9', fakeHandle('minion-9', 'ceased', { dispose: () => { disposed += 1; } })]]),
      reviews: { supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null }) },
    });
    try {
      f.ledger.setJobStatus(JOB, 'parked');
      f.ledger.appendCustomEvent({ kind: 'job.execution-stop', jobId: JOB, payload: { state: 'requested', by: 'crash', reason: 'interrupted' } });
      const passes = await f.stop.reconcileOnBoot();
      expect(passes).toBe(1);
      expect(disposed).toBe(1);
      expect(eventStates(f.ledger).at(-1)).toBe('stopped');
    } finally {
      f.close();
    }
  });

  it('settles an open producer incident at boot when the owner already resumed', async () => {
    const notifyResolved = vi.fn();
    const f = fixture({ notifyResolved });
    try {
      f.ledger.appendCustomEvent({ kind: 'job.execution-stop', jobId: JOB, payload: { state: 'unproven' } });
      f.ledger.setJobStatus(JOB, 'working');
      const passes = await f.stop.reconcileOnBoot();
      expect(passes).toBe(0);
      expect(notifyResolved).toHaveBeenCalledWith(JOB);
    } finally {
      f.close();
    }
  });

  it('watches park transitions and escalates a failed pass', async () => {
    const bus = new EventBus({});
    const stop = { stop: vi.fn(async () => { throw new Error('ledger unavailable'); }), residueSettled: vi.fn() };
    const notifyFailed = vi.fn();
    const log = vi.fn();
    const unsubscribe = watchParkedJobs({ bus, stop, notifyFailed, log });
    try {
      bus.publish({
        seq: 1,
        ts: '0',
        kind: 'job.status',
        jobId: JOB,
        agentId: null,
        roundId: null,
        lens: null,
        payload: { from: 'working', to: 'parked' },
      } satisfies BusEvent);
      await new Promise((resolve) => setImmediate(resolve));
      expect(stop.stop).toHaveBeenCalledWith(expect.objectContaining({ jobId: JOB, by: 'service:park' }));
      expect(notifyFailed).toHaveBeenCalledWith(JOB, expect.any(Error));
      expect(log).toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  // #562: an empty registry proves nothing — `Array#every` over empty lists
  // used to yield `stopped`. A lane with no stop event at all is the legacy
  // case, and its residue names that exact fact.
  it('records unproven for an empty registry instead of stopped: registry absence is not evidence', async () => {
    const notifyUnproven = vi.fn();
    const f = fixture({ notifyUnproven });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.agents).toEqual([]);
      expect(outcome.children).toEqual([]);
      expect(outcome.outstanding).toContain('parked before stop events existed; registry absence is not evidence');
      expect(eventStates(f.ledger)).toEqual(['requested', 'unproven']);
      expect(f.ledger.latestJobEvent(JOB, 'job.execution-stop')?.payload).toMatchObject({
        state: 'unproven',
        physical_state: 'unproven',
        agents: [],
        children: [],
        outstanding: ['parked before stop events existed; registry absence is not evidence'],
      });
      expect(notifyUnproven).toHaveBeenCalledTimes(1);
    } finally {
      f.close();
    }
  });

  // The failure path (#570 P0): the old title carried `job-<id>` and the
  // boundary refused it, so the throw was swallowed and no card was ever
  // written. The fixed plain title posts, and the id is evidence in detail.
  it('posts the stop-failure notice through the owner boundary with the job id in detail', () => {
    const f = fixture();
    try {
      const notifications = new NotificationCenter({ ledger: f.ledger, bus: new EventBus({}) });
      const notice = jobStopFailedNotice(JOB, new Error('ledger unavailable'));
      const { record } = notifications.openIncident({
        kind: `job-stop-unproven:${JOB}`,
        routing: 'needs-owner',
        severity: 'error',
        title: notice.title,
        detail: notice.detail,
        dedupe: 'active',
      });
      expect(record.title).toBe('A parked job could not be stopped');
      expect(record.routing).toBe('needs-owner');
      expect(record.detail).toContain(`Job ${JOB}: the stop pass failed: ledger unavailable`);
    } finally {
      f.close();
    }
  });

  // The owner notice is user-visible (AGENTS.md): the residue an owner reads
  // and the way out of the hold are pinned here, not only in `main.ts`.
  it('tells the owner what an unproven stop means and how the hold lifts', async () => {
    const f = fixture();
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(jobStopUnprovenNotice(outcome)).toEqual({
        title: 'A parked job could not be proven stopped',
        detail:
          `Job ${JOB} is parked by your hold, but the service cannot prove everything it started has stopped: parked before stop events existed; registry absence is not evidence. ` +
          'The job stays parked and new verifications, child workers and initial dispatches are refused until the residue settles. ' +
          'Where nothing is running for the lane, resuming or closing the job lifts the hold and settles this notice.',
      });
    } finally {
      f.close();
    }
  });

  it('names a non-legacy empty target set as unproven with the stop-target residue', async () => {
    const f = fixture();
    try {
      f.ledger.appendCustomEvent({ kind: 'job.execution-stop', jobId: JOB, payload: { state: 'unproven', by: 'crash', reason: 'interrupted' } });
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.outstanding).toContain('no stop target exists — registry absence is not evidence of cessation');
      expect(eventStates(f.ledger).at(-1)).toBe('unproven');
    } finally {
      f.close();
    }
  });

  it('re-proves a legacy parked lane at boot: idle rows without handles are unproven, not stopped', async () => {
    const notifyUnproven = vi.fn();
    const f = fixture({ agents: [{ id: 'minion-legacy', state: 'idle' }], notifyUnproven });
    try {
      expect(f.ledger.latestJobEvent(JOB, 'job.execution-stop')).toBeNull();
      expect(await f.stop.reconcileOnBoot()).toBe(1);
      expect(f.ledger.getJob(JOB)?.status).toBe('parked');
      expect(eventStates(f.ledger)).toEqual(['requested', 'unproven']);
      expect(f.ledger.latestJobEvent(JOB, 'job.execution-stop')?.payload).toMatchObject({
        physical_state: 'unproven',
        outstanding: ['parked before stop events existed; registry absence is not evidence'],
      });
      expect(notifyUnproven).toHaveBeenCalledTimes(1);
      // No producer effect: the idle row is not an open turn and no handle exists.
      expect(f.ledger.listAgents().find((agent) => agent.id === 'minion-legacy')?.state).toBe('idle');
      // The next boot visits the now-unproven lane and still refuses to claim stop.
      expect(await f.stop.reconcileOnBoot()).toBe(1);
      expect(eventStates(f.ledger)).toEqual(['requested', 'unproven', 'requested', 'unproven']);
      expect(f.ledger.getJob(JOB)?.status).toBe('parked');
    } finally {
      f.close();
    }
  });

  it('re-proves a legacy parked lane whose only row settled to error: unproven, never stopped', async () => {
    const f = fixture({ agents: [{ id: 'minion-ghost', state: 'error' }] });
    try {
      expect(await f.stop.reconcileOnBoot()).toBe(1);
      expect(eventStates(f.ledger)).toEqual(['requested', 'unproven']);
      expect(f.ledger.latestJobEvent(JOB, 'job.execution-stop')?.payload).toMatchObject({
        physical_state: 'unproven',
        agents: [],
        outstanding: ['parked before stop events existed; registry absence is not evidence'],
      });
      expect(f.ledger.getJob(JOB)?.status).toBe('parked');
    } finally {
      f.close();
    }
  });

  // BLOCKER from the plan review: perkins.ts returns the vacuous
  // `{ confirmed: true, roundIds: [] }` when the lane owns no review
  // operation. It must not prove a stop on its own.
  it('does not count a vacuous review confirmation as a stop target', async () => {
    const f = fixture({
      reviews: { supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null }) },
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.reviews.state).toBe('stopped');
      expect(outcome.reviews.roundIds).toEqual([]);
      expect(outcome.outstanding).toContain('parked before stop events existed; registry absence is not evidence');
    } finally {
      f.close();
    }
  });

  it('counts a job-level review-supersession-confirmed written by this pass as proven review evidence', async () => {
    const f = fixture({
      // The real `WaveRunner.supersedeReviews` writes the job-level receipt
      // itself, i.e. during the pass and after its `requested` fence.
      reviews: {
        supersedeReviews: async () => {
          f.ledger.appendCustomEvent({ kind: 'job.review-supersession-confirmed', jobId: JOB, payload: { by: 'perkins', operations: 1 } });
          return { jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null };
        },
      },
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('stopped');
      expect(outcome.reviews.state).toBe('stopped');
      expect(outcome.outstanding).toEqual([]);
    } finally {
      f.close();
    }
  });

  // A receipt from an earlier supersession (the writer gate, an accepted
  // material amendment) proves nothing about this hold: it predates both the
  // park that opened the hold and this pass's own `requested` write.
  it('ignores a review-supersession-confirmed written before the current hold', async () => {
    const f = fixture({
      // Seeded BEFORE the park, so the receipt genuinely predates the hold.
      beforePark: (ledger) => {
        ledger.appendCustomEvent({ kind: 'job.review-supersession-confirmed', jobId: JOB, payload: { by: 'writer', operations: 1 } });
      },
      reviews: { supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null }) },
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(outcome.reviews.state).toBe('stopped');
      expect(outcome.outstanding).toContain('parked before stop events existed; registry absence is not evidence');
    } finally {
      f.close();
    }
  });

  // The crash-mid-pass shape `perkins.ts` names ("A restart that interrupted
  // the pass leaves exactly this shape"): the interrupted pass wrote its
  // `requested`, superseded the fallback review and wrote the job-level
  // receipt, then died before the verdict. The hold did not change, so the
  // boot re-proof must honour that receipt — otherwise every retry writes a
  // newer `requested` and the lane can never be proven while parked.
  it('honours a review-supersession-confirmed the interrupted pass of this hold wrote', async () => {
    const f = fixture({
      reviews: { supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null }) },
    });
    try {
      f.ledger.appendCustomEvent({ kind: 'job.execution-stop', jobId: JOB, payload: { state: 'requested', by: 'crash', reason: 'interrupted' } });
      f.ledger.appendCustomEvent({ kind: 'job.review-supersession-confirmed', jobId: JOB, payload: { by: 'perkins', operations: 1 } });
      const outcome = await f.stop.stop({
        jobId: JOB,
        by: 'service:boot',
        reason: 're-proving an interrupted producer stop for a parked lane',
      });
      expect(outcome.state).toBe('stopped');
      expect(outcome.reviews.state).toBe('stopped');
      expect(outcome.outstanding).toEqual([]);
      expect(eventStates(f.ledger)).toEqual(['requested', 'requested', 'stopped']);
    } finally {
      f.close();
    }
  });

  // The amendment that keeps today's behaviour: a proven agent stop still
  // settles with the vacuous review stub because that stub is no review
  // target — it is neither proof nor residue.
  it('keeps a proven agent stop stopped with a vacuous review confirmation', async () => {
    const f = fixture({
      agents: [{ id: 'minion-real', state: 'streaming' }],
      handles: new Map([['minion-real', fakeHandle('minion-real', 'ceased')]]),
      reviews: { supersedeReviews: async () => ({ jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null }) },
    });
    try {
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('stopped');
      expect(outcome.reviews.state).toBe('stopped');
      expect(outcome.outstanding).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('proves a stop from a live handle even when the lane already carries a stop event', async () => {
    const f = fixture({
      agents: [{ id: 'minion-reproof', state: 'streaming' }],
      handles: new Map([['minion-reproof', fakeHandle('minion-reproof', 'ceased')]]),
    });
    try {
      f.ledger.appendCustomEvent({ kind: 'job.execution-stop', jobId: JOB, payload: { state: 'unproven', by: 'crash', reason: 'interrupted' } });
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('stopped');
      expect(outcome.agents).toEqual([{ agentId: 'minion-reproof', role: 'minion', state: 'stopped', detail: null }]);
      expect(eventStates(f.ledger)).toEqual(['unproven', 'requested', 'stopped']);
    } finally {
      f.close();
    }
  });

  it('leaves the owner hold untouched when the stop stays unproven', async () => {
    const notifyUnproven = vi.fn();
    const notifyResolved = vi.fn();
    const f = fixture({
      agents: [{ id: 'minion-hold', state: 'streaming' }],
      handles: new Map([['minion-hold', fakeHandle('minion-hold', 'unknown')]]),
      notifyUnproven,
      notifyResolved,
    });
    try {
      const statusEventsBefore = f.ledger.listJobEventsByKinds(JOB, ['job.status']).length;
      const outcome = await f.stop.stop({ jobId: JOB, by: 'tester', reason: 'owner cancelled implementation' });
      expect(outcome.state).toBe('unproven');
      expect(f.ledger.getJob(JOB)?.status).toBe('parked');
      expect(f.ledger.listJobEventsByKinds(JOB, ['job.status'])).toHaveLength(statusEventsBefore);
      expect(notifyUnproven).toHaveBeenCalledTimes(1);
      expect(notifyResolved).not.toHaveBeenCalled();
    } finally {
      f.close();
    }
  });

  // A disposal makes the producer's briefing turn reject. That rejection is
  // the CONSEQUENCE of the hold and must not rewrite the explicit owner
  // hold into a fresh `blocked` blocker.
  it('keeps the lane parked when a disposed producer settles with an error', async () => {
    const repo = makeFixtureRepo('job-stop-settle');
    repos.push(repo);
    const laneRoot = mkdtempSync(join(tmpdir(), 'gru-job-stop-lanes-'));
    dirs.push(laneRoot);
    const dir = mkdtempSync(join(tmpdir(), 'gru-job-stop-ledger-'));
    dirs.push(dir);
    const db = new LedgerDb(dir);
    const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
    try {
      const worktrees = new InMemoryWorktreePort(laneRoot, ledger);
      let failTurn!: (error: unknown) => void;
      const turn = new Promise<void>((_, reject) => {
        failTurn = reject;
      });
      const handle = {
        id: 'minion-parked',
        role: 'minion',
        sessionFile: null,
        capabilities: {},
        prompt: () => turn,
        health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }),
        dispose: async () => {},
      } as unknown as AgentHandle;
      const service = new DispatchService({ ledger, worktrees, spawner: async () => handle });
      const run = await service.dispatch({
        jobId: 'job-parked-settle',
        repoPath: repo.path,
        title: 'parked settle',
        briefing: 'work',
      });
      expect(ledger.getJob('job-parked-settle')?.status).toBe('working');
      ledger.setJobStatus('job-parked-settle', 'parked');
      failTurn(new Error('turn aborted by the explicit owner hold'));
      await run.settled;
      expect(ledger.getJob('job-parked-settle')?.status).toBe('parked');
      expect(ledger.latestJobEvent('job-parked-settle', 'job.minion-error')).not.toBeNull();
    } finally {
      db.close();
    }
  });
});

// Issue #810: an admission is released only once the disposed turn's owner has
// unwound, a moment after the worker is proven stopped.
describe('job stop residue that settles without a restart (issue #810)', () => {
  const REQUEST = `directive restart-resume:${JOB}:1`;
  const REASON = { jobId: JOB, by: 'tester', reason: 'owner stop order' };
  const outstandingOf = (ledger: LedgerApi): unknown =>
    (ledger.latestJobEvent(JOB, 'job.execution-stop')?.payload as { outstanding?: unknown }).outstanding;

  it('raises no card when the disposed directive releases its admission while it unwinds', async () => {
    const releases: (() => void)[] = [];
    const f = fixture({
      wired: true,
      agents: [{ id: 'minion-d', state: 'streaming' }],
      handles: new Map([['minion-d', fakeHandle('minion-d', 'ceased', {
        dispose: () => { setTimeout(() => { for (const release of releases) release(); }, 5); },
      })]]),
    });
    try {
      // The HTTP route and the executor each reserve the one request.
      releases.push(f.ledger.beginJobAdmission(JOB, REQUEST), f.ledger.beginJobAdmission(JOB, REQUEST));
      const outcome = await f.stop.stop(REASON);
      expect(outcome.outstanding).toEqual([]);
      expect(outcome.state).toBe('stopped');
      expect(f.cards()).toEqual([]);
      expect(f.ledger.listJobEventsByKinds(JOB, ['job.execution-stop'])).toHaveLength(2);
    } finally {
      f.close();
    }
  });

  it('names a held admission once, and settles the card when it is released', async () => {
    const f = fixture({
      wired: true,
      admissionWaitMs: 5,
      agents: [{ id: 'minion-h', state: 'streaming' }],
      handles: new Map([['minion-h', fakeHandle('minion-h', 'ceased')]]),
    });
    try {
      const releases = [f.ledger.beginJobAdmission(JOB, REQUEST), f.ledger.beginJobAdmission(JOB, REQUEST)];
      const outcome = await f.stop.stop(REASON);
      expect(outcome.outstanding).toEqual([`in-flight producer admission(s) remain: ${REQUEST}`]);
      expect(f.cards()).toHaveLength(1);
      releases[0]!();
      await new Promise((resolve) => setImmediate(resolve));
      expect(f.cards()).toHaveLength(1); // the nested reservation still stands
      releases[1]!();
      await vi.waitFor(() => expect(f.cards()).toEqual([]));
      expect(eventStates(f.ledger)).toEqual(['requested', 'unproven', 'requested', 'stopped']);
    } finally {
      f.close();
    }
  });

  it('credits the earlier proof when the worker it disposed has left the runtime', async () => {
    const live: Map<string, AgentHandle> = new Map();
    live.set('minion-g', fakeHandle('minion-g', 'ceased', { dispose: () => { live.delete('minion-g'); } }));
    const f = fixture({ wired: true, admissionWaitMs: 5, agents: [{ id: 'minion-g', state: 'idle' }], liveHandles: live });
    try {
      const release = f.ledger.beginJobAdmission(JOB, REQUEST);
      expect((await f.stop.stop(REASON)).state).toBe('unproven');
      release();
      await vi.waitFor(() => expect(f.cards()).toEqual([]));
      expect(eventStates(f.ledger).at(-1)).toBe('stopped');
      expect((f.ledger.latestJobEvent(JOB, 'job.execution-stop')?.payload as { agents: unknown }).agents).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('never credits an earlier proof over a worker whose own stop stayed unproven', async () => {
    const live: Map<string, AgentHandle> = new Map();
    live.set('minion-ok', fakeHandle('minion-ok', 'ceased', { dispose: () => { live.delete('minion-ok'); } }));
    live.set('minion-lost', fakeHandle('minion-lost', 'unknown', { dispose: () => { live.delete('minion-lost'); } }));
    const f = fixture({
      wired: true,
      agents: [{ id: 'minion-ok', state: 'idle' }, { id: 'minion-lost', state: 'idle' }],
      liveHandles: live,
    });
    try {
      expect((await f.stop.stop(REASON)).state).toBe('unproven');
      const again = await f.stop.stop(REASON);
      expect(again.state).toBe('unproven');
      expect(again.outstanding).toEqual(['no stop target exists — registry absence is not evidence of cessation']);
      expect(f.cards()).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('stops a worker an admission registered while the pass waited for it', async () => {
    const live: Map<string, AgentHandle> = new Map();
    const dispose = vi.fn();
    const f = fixture({ wired: true, liveHandles: live });
    try {
      const release = f.ledger.beginJobAdmission(JOB, 'initial dispatch');
      setTimeout(() => {
        f.ledger.registerAgent({ id: 'minion-late', role: 'minion', jobId: JOB, parentage: 'top-level' });
        live.set('minion-late', fakeHandle('minion-late', 'ceased', { dispose }));
        release();
      }, 5);
      const outcome = await f.stop.stop(REASON);
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(outcome.agents).toEqual([{ agentId: 'minion-late', role: 'minion', state: 'stopped', detail: null }]);
      expect(outcome.state).toBe('stopped');
    } finally {
      f.close();
    }
  });

  it('settles the card when the verification it named ends', async () => {
    const f = fixture({
      wired: true,
      agents: [{ id: 'minion-v', state: 'idle' }],
      handles: new Map([['minion-v', fakeHandle('minion-v', 'ceased')]]),
    });
    try {
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-v' } });
      expect((await f.stop.stop(REASON)).state).toBe('unproven');
      expect(f.cards()).toHaveLength(1);
      f.ledger.appendCustomEvent({ kind: 'verification.completed', jobId: JOB, payload: { run_id: 'run-v', ok: false } });
      await vi.waitFor(() => expect(f.cards()).toEqual([]));
      expect(outstandingOf(f.ledger)).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('settles the card in the write that ends the hold, with no boot reconcile', async () => {
    for (const next of ['binned', 'working'] as const) {
      const f = fixture({ wired: true });
      try {
        await f.stop.stop(REASON);
        expect(f.cards()).toHaveLength(1);
        // One transaction: a rolled-back bin leaves the job parked AND the card open.
        expect(() => f.ledger.atomically(() => {
          f.ledger.setJobStatus(JOB, next);
          expect(f.cards()).toEqual([]);
          throw new Error('roll back');
        })).toThrow('roll back');
        expect(f.ledger.getJob(JOB)?.status).toBe('parked');
        expect(f.cards()).toHaveLength(1);
        const [card] = f.cards();
        f.ledger.setJobStatus(JOB, next);
        expect(f.cards()).toEqual([]);
        expect(f.ledger.getNotification(card!.id)?.resolvedBy).toBe('job-hold-ended');
      } finally {
        f.close();
      }
    }
  });

  it('opens no card over a hold that already ended', async () => {
    const f = fixture({ wired: true });
    try {
      f.ledger.setJobStatus(JOB, 'binned');
      f.incidents.open(JOB, jobStopFailedNotice(JOB, new Error('late failure')));
      expect(f.cards()).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('starts no new pass once shutdown has joined the running ones', async () => {
    const f = fixture({
      wired: true,
      admissionWaitMs: 5,
      agents: [{ id: 'minion-s', state: 'idle' }],
      handles: new Map([['minion-s', fakeHandle('minion-s', 'ceased')]]),
    });
    try {
      const release = f.ledger.beginJobAdmission(JOB, REQUEST);
      await f.stop.stop(REASON);
      await f.stop.settled();
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(eventStates(f.ledger)).toEqual(['requested', 'unproven']);
    } finally {
      f.close();
    }
  });

  it('keeps an unproven handle unproven beside its proven same-id replacement', async () => {
    const live = new Map([['old', fakeHandle('minion-r', 'unknown')], ['new', fakeHandle('minion-r', 'ceased')]]);
    const f = fixture({ wired: true, agents: [{ id: 'minion-r', state: 'idle' }], liveHandles: live });
    try {
      const outcome = await f.stop.stop(REASON);
      expect(outcome.agents.map((agent) => agent.state)).toEqual(['unproven', 'stopped']);
      expect(outcome.state).toBe('unproven');
      expect(f.cards()).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('does not carry an earlier proof across a restart, which also forgets the admission', async () => {
    const live: Map<string, AgentHandle> = new Map();
    live.set('minion-b', fakeHandle('minion-b', 'ceased', { dispose: () => { live.delete('minion-b'); } }));
    const f = fixture({ wired: true, admissionWaitMs: 5, agents: [{ id: 'minion-b', state: 'idle' }], liveHandles: live });
    try {
      f.ledger.beginJobAdmission(JOB, REQUEST);
      expect((await f.stop.stop(REASON)).state).toBe('unproven');
      const ledger = new LedgerApi(f.db.handle, { bus: new EventBus({}) });
      const incidents = jobStopIncidents({ ledger, notifications: new NotificationCenter({ ledger, bus: new EventBus({}), log: () => {} }) });
      const restarted = new JobExecutionStop({
        ledger, handles: { list: () => [] }, children: null, reviews: null,
        notifyUnproven: (outcome) => incidents.open(outcome.jobId, jobStopUnprovenNotice(outcome)),
        notifyResolved: incidents.resolve, log: () => {},
      });
      await restarted.reconcileOnBoot();
      expect(eventStates(ledger).at(-1)).toBe('unproven');
      expect(f.cards()).toHaveLength(1);
    } finally {
      f.close();
    }
  });

  it('never reads a verification released by age as a stop', async () => {
    for (const reason of ['max-age', 'holder-dead'] as const) {
      const f = fixture({
        wired: true,
        agents: [{ id: 'minion-a', state: 'idle' }],
        handles: new Map([['minion-a', fakeHandle('minion-a', 'ceased')]]),
      });
      try {
        f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-a' } });
        await f.stop.stop(REASON);
        f.ledger.appendCustomEvent({ kind: 'verification.stale-released', jobId: JOB, payload: { run_id: 'run-a', reason } });
        await vi.waitFor(() => expect(eventStates(f.ledger)).toHaveLength(4));
        expect(eventStates(f.ledger).at(-1)).toBe(reason === 'max-age' ? 'unproven' : 'stopped');
        expect(f.cards()).toHaveLength(reason === 'max-age' ? 1 : 0);
        if (reason === 'max-age') expect(f.cards()[0]?.detail).toContain('run-a was released by age, not proven gone');
      } finally {
        f.close();
      }
    }
  });

  it('answers for a turn that opened or closed while the pass awaited the reviews', async () => {
    for (const registered of ['before', 'during', 'no-handle'] as const) {
      const live: Map<string, AgentHandle> = new Map([['minion-1', fakeHandle('minion-1', 'ceased')]]);
      const dispose = vi.fn();
      const f = fixture({
        wired: true,
        agents: [{ id: 'minion-1', state: 'idle' }],
        liveHandles: live,
        reviews: { supersedeReviews: async () => {
          if (registered === 'during') f.ledger.registerAgent({ id: 'minion-2', role: 'minion', jobId: JOB, parentage: 'top-level' });
          if (registered !== 'no-handle') live.set('minion-2', fakeHandle('minion-2', 'ceased', { dispose }));
          f.ledger.setAgentState('minion-2', 'idle');
          return { jobId: JOB, roundIds: [], operations: 0, confirmed: true, detail: null };
        } },
      });
      try {
        if (registered !== 'during') {
          f.ledger.registerAgent({ id: 'minion-2', role: 'minion', jobId: JOB, parentage: 'top-level' });
          f.ledger.setAgentState('minion-2', 'spawning');
        }
        const outcome = await f.stop.stop(REASON);
        expect(dispose).toHaveBeenCalledTimes(registered === 'no-handle' ? 0 : 1);
        expect(outcome.agents.map((agent) => [agent.agentId, agent.state])).toEqual([
          ['minion-1', 'stopped'], ['minion-2', registered === 'no-handle' ? 'unproven' : 'stopped'],
        ]);
      } finally {
        f.close();
      }
    }
  });

  it('settles the card on a late review confirmation, for a round and for the job, after or during a pass', async () => {
    for (const kind of ['round.supersession-confirmed', 'job.review-supersession-confirmed']) {
      for (const during of [false, true]) {
        let confirmed = false;
        const f = fixture({
          wired: true,
          agents: [{ id: 'minion-c', state: 'idle' }],
          handles: new Map([['minion-c', fakeHandle('minion-c', 'ceased')]]),
          reviews: { supersedeReviews: async () => ({
            jobId: JOB, roundIds: [], operations: 0, confirmed, detail: confirmed ? null : 'review still alive',
          }) },
        });
        const confirm = (): void => {
          confirmed = true;
          f.ledger.appendCustomEvent({ kind, jobId: JOB, payload: {} });
        };
        try {
          const release = during ? f.ledger.beginJobAdmission(JOB, REQUEST) : () => {};
          // The pass has read its reviews and waits for the admission.
          if (during) setTimeout(() => { confirm(); release(); }, 20);
          expect((await f.stop.stop(REASON)).state).toBe('unproven');
          if (!during) confirm();
          await vi.waitFor(() => expect(eventStates(f.ledger)).toEqual(['requested', 'unproven', 'requested', 'stopped']));
          expect(f.cards()).toEqual([]);
        } finally {
          f.close();
        }
      }
    }
  });

  it('reads the lane again after an admission with nothing proven: corrects the card, or stops its late worker', async () => {
    for (const late of [false, true]) {
      const live: Map<string, AgentHandle> = new Map();
      const f = fixture({ wired: true, admissionWaitMs: 5, liveHandles: live });
      try {
        const release = f.ledger.beginJobAdmission(JOB, 'initial dispatch');
        await f.stop.stop(REASON);
        expect(f.cards()[0]?.detail).toContain('initial dispatch.');
        if (late) {
          f.ledger.registerAgent({ id: 'minion-l', role: 'minion', jobId: JOB, parentage: 'top-level' });
          live.set('minion-l', fakeHandle('minion-l', 'ceased'));
        }
        release();
        await vi.waitFor(() => expect(eventStates(f.ledger)).toEqual(['requested', 'unproven', 'requested', late ? 'stopped' : 'unproven']));
        expect(f.cards()).toHaveLength(late ? 0 : 1);
        if (!late) expect(f.cards()[0]?.detail).toContain('no stop target exists');
      } finally {
        f.close();
      }
    }
  });

  it('answers a resume and re-park during a pass with a fresh pass, never with its own verdict', async () => {
    const cancelVerification = vi.fn(async () => {
      f.ledger.appendCustomEvent({
        kind: 'verification.cancelled', jobId: JOB, payload: { run_id: 'run-new', process_group_gone: true },
      });
      return { state: 'stopped' as const };
    });
    const f = fixture({
      wired: true,
      cancelVerification,
      agents: [{ id: 'minion-p', state: 'idle' }],
      handles: new Map([['minion-p', fakeHandle('minion-p', 'ceased')]]),
    });
    try {
      const release = f.ledger.beginJobAdmission(JOB, REQUEST);
      const pass = f.stop.stop(REASON);
      await new Promise((resolve) => setTimeout(resolve, 10));
      f.ledger.setJobStatus(JOB, 'working');
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-new' } });
      f.ledger.setJobStatus(JOB, 'parked');
      release();
      const outcome = await pass;
      expect(outcome.state).toBe('unproven');
      expect(outcome.outstanding.join(' ')).toContain('resumed and parked again');
      await vi.waitFor(() => expect(eventStates(f.ledger)).toEqual(['requested', 'unproven', 'requested', 'stopped']));
      expect(cancelVerification).toHaveBeenCalledTimes(1);
      expect(f.ledger.hasUnsettledVerificationRun(JOB)).toBe(false);
      // The pass over the ended hold never rang the owner.
      expect(f.ledger.listJobEventsByKinds(JOB, ['job.status'])).toHaveLength(4);
      expect(f.db.handle.prepare("SELECT COUNT(*) AS n FROM notifications WHERE kind LIKE 'job-stop-unproven%'").get()).toEqual({ n: 0 });
    } finally {
      f.close();
    }
  });

  it('tells the owner when the fresh pass after a re-park fails outright', async () => {
    const handle = fakeHandle('minion-f', 'ceased');
    // The registry fails for the second pass only: the one after the re-park.
    const live = { values: () => {
      if (eventStates(f.ledger).filter((state) => state === 'requested').length > 1) throw new Error('registry unavailable');
      return new Map([['f', handle]]).values();
    } };
    const f: Fixture = fixture({
      wired: true,
      agents: [{ id: 'minion-f', state: 'idle' }],
      liveHandles: live as unknown as ReadonlyMap<string, AgentHandle>,
    });
    try {
      const release = f.ledger.beginJobAdmission(JOB, REQUEST);
      const pass = f.stop.stop(REASON);
      await new Promise((resolve) => setTimeout(resolve, 10));
      f.ledger.setJobStatus(JOB, 'working');
      f.ledger.setJobStatus(JOB, 'parked');
      release();
      expect((await pass).state).toBe('unproven');
      await vi.waitFor(() => expect(f.cards()[0]?.detail).toContain('registry unavailable'));
    } finally {
      f.close();
    }
  });

  it('cancels a verification requested while the pass ran, in a fresh pass', async () => {
    const f = fixture({
      wired: true,
      agents: [{ id: 'minion-q', state: 'idle' }],
      handles: new Map([['minion-q', fakeHandle('minion-q', 'ceased')]]),
      cancelVerification: async () => {
        f.ledger.appendCustomEvent({ kind: 'verification.cancelled', jobId: JOB, payload: { run_id: 'run-q', process_group_gone: true } });
        return { state: 'stopped' };
      },
    });
    try {
      const release = f.ledger.beginJobAdmission(JOB, REQUEST);
      setTimeout(() => {
        f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-q' } });
        release();
      }, 10);
      expect((await f.stop.stop(REASON)).state).toBe('unproven');
      await vi.waitFor(() => expect(eventStates(f.ledger).at(-1)).toBe('stopped'));
      expect(f.cards()).toEqual([]);
    } finally {
      f.close();
    }
  });

  it('reads again when the run settled under a cancel that could not prove it', async () => {
    const f = fixture({
      wired: true,
      agents: [{ id: 'minion-u', state: 'idle' }],
      handles: new Map([['minion-u', fakeHandle('minion-u', 'ceased')]]),
      cancelVerification: async () => {
        f.ledger.appendCustomEvent({ kind: 'verification.stale-released', jobId: JOB, payload: { run_id: 'run-u', reason: 'holder-dead' } });
        return { state: 'unproven', detail: 'held by an earlier process' };
      },
    });
    try {
      f.ledger.appendCustomEvent({ kind: 'verification.requested', jobId: JOB, payload: { run_id: 'run-u' } });
      expect((await f.stop.stop(REASON)).state).toBe('unproven');
      await vi.waitFor(() => expect(f.cards()).toEqual([]));
      expect(eventStates(f.ledger)).toEqual(['requested', 'unproven', 'requested', 'stopped']);
    } finally {
      f.close();
    }
  });

  it('keeps naming an open turn no handle answered for, whatever a later pass proves', async () => {
    const f = fixture({ wired: true, agents: [{ id: 'minion-z', state: 'streaming' }] });
    try {
      expect((await f.stop.stop(REASON)).state).toBe('unproven');
      f.ledger.setAgentState('minion-z', 'error');
      f.ledger.appendCustomEvent({ kind: 'verification.cancelled', jobId: JOB, payload: { run_id: 'run-z', process_group_gone: true } });
      await vi.waitFor(() => expect(eventStates(f.ledger)).toHaveLength(4));
      expect(eventStates(f.ledger).at(-1)).toBe('unproven');
      expect(f.cards()[0]?.detail).toContain('minion-z');
    } finally {
      f.close();
    }
  });

  it('ends unproven when new workers never stop arriving', async () => {
    const f = fixture({ agents: [{ id: 'minion-n', state: 'idle' }] });
    try {
      const stop = new JobExecutionStop({
        ledger: f.ledger, handles: { list: () => [fakeHandle('minion-n', 'ceased')] }, children: null, reviews: null, log: () => {},
      });
      const outcome = await stop.stop(REASON);
      expect(outcome.state).toBe('unproven');
      expect(outcome.outstanding).toEqual(['new workers kept reaching the runtime while the job was being stopped']);
    } finally {
      f.close();
    }
  });

  it('ends the admission wait when shutdown joins the pass', async () => {
    const f = fixture({ wired: true, admissionWaitMs: 600_000 });
    try {
      f.ledger.beginJobAdmission(JOB, REQUEST);
      const pass = f.stop.stop(REASON);
      await f.stop.settled();
      expect((await pass).state).toBe('unproven');
    } finally {
      f.close();
    }
  });
});
