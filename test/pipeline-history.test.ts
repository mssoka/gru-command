import { mkdtempSync, rmSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BriefingReviewGateResult } from '../src/briefing-review/gate.js';
import { BriefingReviewError } from '../src/briefing-review/types.js';
import { PipelineService, type PipelineDispatchPort } from '../src/dispatch/pipeline.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import {
  evaluatePipelineEntry,
  pipelineBlockingReason,
  pipelineOrder,
  pipelineWaitWords,
  PIPELINE_MILESTONES,
  type PipelineCapacityView,
  type PipelineEntryRecord,
  type PipelineEvaluationContext,
  type PipelineMilestone,
} from '../src/ledger/pipeline.js';
import { isJobTerminal, JOB_STATUSES, type JobStatus } from '../src/ledger/states.js';
import { spyOnSql } from './helpers/sql-spy.js';

/**
 * A reconsider pass weighs only the live queue, what its prerequisites reach
 * by id (stopping at terminal entries), and the current scope holders
 * (#727): it makes the same decisions as the old full-queue pass over
 * generated queues, and its reads do not grow with the cancelled and
 * finished entries of earlier approvals.
 *
 * The parity reference mirrors the old full-queue pass over the generated
 * queues. Its fixtures intentionally omit protected correction supersession,
 * in-flight admissions (the service runs only after the fixture settles), and
 * the interrupted-startup notification card (recovering fixtures carry a
 * worker start); those paths are covered by dispatch-correction.test.ts.
 */

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function boot(): { readonly dir: string; readonly db: LedgerDb; readonly ledger: LedgerApi } {
  const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-history-'));
  cleanupDirs.push(dir);
  const db = new LedgerDb(dir);
  const ledger = new LedgerApi(db.handle);
  return { dir, db, ledger };
}

function contextFor(ledger: LedgerApi, entries: readonly PipelineEntryRecord[], capacity: PipelineCapacityView): PipelineEvaluationContext {
  return {
    entries,
    jobStatusOf: (jobId) => ledger.getJob(jobId)?.status ?? null,
    jobDeliveredOf: (jobId) => ledger.latestCandidateDelivery(jobId) !== null,
    jobStartedOf: (jobId) => ledger.jobHasWorkerStart(jobId),
    capacity,
  };
}

function stream(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

type GateOutcome =
  | { readonly kind: 'admit' }
  | { readonly kind: 'refuse'; readonly code: 'briefing_review_pending' | 'briefing_review_not_ready'; readonly detail: string };

type SeedState = 'waiting' | 'ready' | 'deferred' | 'admitting-no-job' | 'admitting-job' | 'admitted' | 'failed' | 'cancelled';

interface PlannedEntry {
  readonly id: string;
  readonly repoPath: string;
  readonly title: string;
  readonly briefing: string;
  readonly priority: number;
  readonly scopes: readonly string[];
  readonly hold: string | null;
  readonly prerequisites: readonly { readonly id: string; readonly milestone: PipelineMilestone }[];
  readonly seedState: SeedState;
  readonly jobStatus: JobStatus | null;
  readonly jobMissing: boolean;
  readonly workerStart: boolean;
  readonly delivery: boolean;
  readonly deferredCode: string | null;
  readonly gate: GateOutcome;
  readonly initialReady: boolean;
}

interface PlannedQueue {
  readonly entries: readonly PlannedEntry[];
  readonly gate: (jobId: string) => BriefingReviewGateResult | null;
  readonly maxSlots: number;
}

function planQueue(seed: number): PlannedQueue {
  const r = stream(seed * 7919 + 17);
  const count = 7 + Math.floor(r() * 4);
  const ids = Array.from({ length: count }, (_, index) => `q${index}`);
  const gateMap = new Map<string, GateOutcome>();
  const entries: PlannedEntry[] = ids.map((id, index) => {
    const scopes: string[] = [];
    if (index === 4 || index === 6 || r() < 0.3) scopes.push('shared');
    if (r() < 0.2) scopes.push(index % 2 === 0 ? 'alpha' : 'beta');
    const prerequisites: { readonly id: string; readonly milestone: PipelineMilestone }[] = [];
    if (index === 0) prerequisites.push({ id: ids[1]!, milestone: 'admitted' });
    else if (index === 1) prerequisites.push({ id: ids[0]!, milestone: 'merged' });
    else {
      const offset = 1 + Math.floor(r() * (count - 1));
      const target = ids[(index + offset) % count]!;
      prerequisites.push({ id: target, milestone: PIPELINE_MILESTONES[(index + seed) % PIPELINE_MILESTONES.length]! });
      if (r() < 0.35) {
        let second = ids[Math.floor(r() * count)]!;
        if (second === id) second = ids[(index + 1) % count]!;
        if (second !== target) prerequisites.push({ id: second, milestone: PIPELINE_MILESTONES[Math.floor(r() * PIPELINE_MILESTONES.length)]! });
      }
    }
    let gate: GateOutcome = { kind: 'admit' };
    if (index === 5) {
      gate = seed % 3 === 0 ? { kind: 'admit' }
        : seed % 3 === 1 ? { kind: 'refuse', code: 'briefing_review_pending', detail: 'still waiting for review' }
          : { kind: 'refuse', code: 'briefing_review_not_ready', detail: 'review asked for changes' };
    } else if (index >= 7 && r() < 0.2) {
      gate = r() < 0.5
        ? { kind: 'refuse', code: 'briefing_review_pending', detail: 'still waiting for review' }
        : { kind: 'refuse', code: 'briefing_review_not_ready', detail: 'review asked for changes' };
    }
    gateMap.set(id, gate);

    let seedState: SeedState;
    let jobStatus: JobStatus | null = null;
    let jobMissing = false;
    let workerStart = false;
    let delivery = false;
    let deferredCode: string | null = null;
    if (index === 0 || index === 1) seedState = 'ready';
    else if (index === 2) {
      seedState = 'admitted';
      jobStatus = JOB_STATUSES[(seed + index) % JOB_STATUSES.length]!;
      workerStart = seed % 2 === 0;
      delivery = seed % 3 === 0;
    } else if (index === 3) {
      seedState = 'admitted';
      jobStatus = JOB_STATUSES[(seed + 4) % JOB_STATUSES.length]!;
      workerStart = seed % 3 !== 0;
      delivery = seed % 2 === 0;
      jobMissing = seed % 5 === 0;
    } else if (index === 4) {
      seedState = 'admitting-job';
      jobStatus = 'working';
      workerStart = true;
    } else if (index === 5) {
      seedState = 'deferred';
      deferredCode = seed % 3 === 2 ? 'briefing_review_pending' : gate.kind === 'refuse' ? gate.code : 'briefing_review_pending';
    } else if (index === 6) {
      seedState = r() < 0.5 ? 'waiting' : 'ready';
    } else {
      const pick = r();
      seedState = pick < 0.18 ? 'waiting'
        : pick < 0.34 ? 'ready'
          : pick < 0.48 ? 'deferred'
            : pick < 0.6 ? 'admitting-no-job'
              : pick < 0.76 ? 'admitted'
                : pick < 0.88 ? 'failed'
                  : 'cancelled';
      if (seedState === 'deferred') deferredCode = 'briefing_review_pending';
      if (seedState === 'admitted') {
        jobStatus = JOB_STATUSES[(seed + index * 3) % JOB_STATUSES.length]!;
        workerStart = r() < 0.6;
        delivery = r() < 0.5;
        jobMissing = r() < 0.15;
      }
    }
    const hold = index <= 6 ? null : r() < 0.25 ? `hold-${index}` : null;
    return {
      id, repoPath: `/tmp/repo-${index % 3}`, title: `Entry ${id}`, briefing: `Briefing for ${id}`,
      priority: Math.floor(r() * 10), scopes, hold, prerequisites, seedState, jobStatus, jobMissing, workerStart, delivery,
      deferredCode, gate, initialReady: seedState === 'ready' || (index === 5 && r() < 0.5),
    };
  });
  const gate = (jobId: string): BriefingReviewGateResult => {
    const outcome = gateMap.get(jobId) ?? { kind: 'admit' as const };
    if (outcome.kind === 'admit') return { admitted: true, provenance: null };
    return { admitted: false, error: new BriefingReviewError(outcome.code, outcome.detail, 409), refusal: null };
  };
  return { entries, gate, maxSlots: seed % 4 };
}

function applyJobStatus(ledger: LedgerApi, id: string, status: JobStatus): void {
  if (status === 'dispatched') return;
  if (status === 'working') { ledger.setJobStatus(id, 'working'); return; }
  if (status === 'blocked' || status === 'parked' || status === 'binned') {
    ledger.setJobStatus(id, 'working');
    ledger.setJobStatus(id, status);
    return;
  }
  ledger.setJobStatus(id, 'working');
  if (status === 'delivered') { ledger.setJobStatus(id, 'delivered'); return; }
  ledger.setJobStatus(id, 'delivered');
  if (status === 'done') { ledger.setJobStatus(id, 'done'); return; }
  ledger.setJobStatus(id, 'in-review');
  if (status === 'merged') ledger.setJobStatus(id, 'merged');
}

function populateQueue(ledger: LedgerApi, db: DatabaseSync, plan: PlannedQueue): void {
  for (const entry of plan.entries) {
    ledger.enqueuePipelineEntry({
      id: entry.id, repoPath: entry.repoPath, title: entry.title, briefing: entry.briefing,
      priority: entry.priority, exclusiveScopes: entry.scopes,
    });
  }
  for (const entry of plan.entries) {
    db.prepare('UPDATE pipeline_entries SET prerequisites = ? WHERE id = ?')
      .run(JSON.stringify(entry.prerequisites), entry.id);
  }
  for (const entry of plan.entries) {
    if (entry.seedState === 'admitted') {
      ledger.claimPipelineEntry({ id: entry.id, holder: 'seed' });
      ledger.addJob({ id: entry.id, repo: entry.repoPath.split('/').filter(Boolean).pop()!, title: entry.title, briefing: entry.briefing });
      if (entry.workerStart) ledger.appendCustomEvent({ kind: 'job.minion-spawned', jobId: entry.id, payload: {} });
      ledger.markPipelineAdmitted({ id: entry.id, jobId: entry.id });
      if (entry.delivery && entry.jobStatus !== null && ['delivered', 'in-review', 'merged', 'done'].includes(entry.jobStatus)) {
        ledger.setJobStatus(entry.id, 'working');
        ledger.setJobStatus(entry.id, 'delivered');
        ledger.appendCustomEvent({ kind: 'job.delivered', jobId: entry.id, payload: { sha: 'a'.repeat(40) } });
        if (entry.jobStatus === 'in-review') ledger.setJobStatus(entry.id, 'in-review');
        if (entry.jobStatus === 'merged') { ledger.setJobStatus(entry.id, 'in-review'); ledger.setJobStatus(entry.id, 'merged'); }
        if (entry.jobStatus === 'done') ledger.setJobStatus(entry.id, 'done');
      } else if (entry.jobStatus !== null) {
        applyJobStatus(ledger, entry.id, entry.jobStatus);
      }
      if (entry.jobMissing) {
        db.prepare('UPDATE pipeline_entries SET job_id = ? WHERE id = ?').run(`ghost-${entry.id}`, entry.id);
      }
    } else if (entry.seedState === 'admitting-job' || entry.seedState === 'admitting-no-job') {
      ledger.claimPipelineEntry({ id: entry.id, holder: 'seed' });
      if (entry.seedState === 'admitting-job') {
        ledger.addJob({ id: entry.id, repo: entry.repoPath.split('/').filter(Boolean).pop()!, title: entry.title, briefing: entry.briefing });
        if (entry.workerStart) ledger.appendCustomEvent({ kind: 'job.minion-spawned', jobId: entry.id, payload: {} });
      }
    } else if (entry.seedState === 'failed') {
      ledger.claimPipelineEntry({ id: entry.id, holder: 'seed' });
      ledger.releasePipelineClaim({ id: entry.id, reason: `admission failed: ${entry.id}`, outcome: 'failed' });
    } else if (entry.seedState === 'cancelled') {
      ledger.cancelPipelineEntry({ id: entry.id, reason: `cancelled ${entry.id}` });
    } else if (entry.seedState === 'deferred') {
      ledger.claimPipelineEntry({ id: entry.id, holder: 'seed' });
      ledger.releasePipelineClaim({
        id: entry.id, reason: 'review pending', outcome: 'deferred',
        deferReason: `${entry.deferredCode}: detail for ${entry.id}`,
      });
    }
    if (entry.hold !== null && (entry.seedState === 'waiting' || entry.seedState === 'ready' || entry.seedState === 'deferred')) {
      ledger.holdPipelineEntry({ id: entry.id, reason: entry.hold });
    }
    if (entry.seedState === 'ready' || entry.seedState === 'deferred' && entry.initialReady) {
      db.prepare("UPDATE pipeline_entries SET state = 'ready' WHERE id = ? AND state = 'waiting'").run(entry.id);
    }
  }
}

function makeDispatch(ledger: LedgerApi, calls: string[]): PipelineDispatchPort {
  return {
    async dispatch(input) {
      calls.push(input.jobId);
      const row = ledger.getPipelineEntry(input.jobId)!;
      ledger.addJob({ id: input.jobId, repo: row.repo, title: input.title, briefing: input.briefing });
      ledger.appendCustomEvent({ kind: 'job.minion-spawned', jobId: input.jobId, payload: {} });
      return { settled: Promise.resolve() };
    },
  };
}

function deferralReasonOf(gate: Extract<BriefingReviewGateResult, { admitted: false }>): string {
  return `${gate.error.code}: ${gate.error.message}`.slice(0, 1000);
}

function deferralCodeOf(reason: string): string {
  const at = reason.indexOf(':');
  return at === -1 ? reason : reason.slice(0, at);
}

/** The full-queue reconsider pass as it ran before #727, over the same
 * ledger writes and dispatch port. The generated fixtures do not exercise
 * protected correction supersession, in-flight admission skips or the
 * interrupted-startup notification card; those paths keep their own tests in
 * dispatch-correction.test.ts. */
function oldFullQueuePass(
  ledger: LedgerApi,
  gate: (jobId: string) => BriefingReviewGateResult | null,
  dispatch: PipelineDispatchPort,
  capacity: () => PipelineCapacityView,
): void {
  for (const entry of ledger.listPipelineEntries({ states: ['waiting', 'ready'] })) {
    if (entry.deferReason === null) continue;
    const outcome = gate(entry.id);
    if (outcome === null || outcome.admitted) ledger.clearPipelineDeferReason({ id: entry.id });
    else if (deferralCodeOf(entry.deferReason) !== outcome.error.code) {
      ledger.refreshPipelineDeferReason({ id: entry.id, reason: deferralReasonOf(outcome) });
    }
  }
  const before = ledger.listPipelineEntries();
  for (const entry of before) {
    if (entry.state !== 'waiting' && entry.state !== 'ready') continue;
    const evaluation = evaluatePipelineEntry(entry, contextFor(ledger, before, capacity()));
    const target = evaluation.state === 'waiting' ? 'waiting' : 'ready';
    if (entry.state !== target) ledger.setPipelineEntryState({ id: entry.id, state: target, reason: evaluation.reason });
  }
  for (const entry of before) {
    if (entry.state !== 'admitting') continue;
    const job = ledger.getJobWithBriefing(entry.id);
    if (job !== null && job.briefing === entry.briefing && job.repo === entry.repo) {
      if (!ledger.jobHasWorkerStart(entry.id) && !isJobTerminal(job.status) && job.status !== 'blocked') {
        ledger.setJobStatus(entry.id, 'blocked');
        ledger.noteJob(entry.id, 'pipeline recovery: the job was committed but no worker ever started — resolve the interrupted startup and re-arm');
      }
      ledger.markPipelineAdmitted({ id: entry.id, jobId: entry.id });
    } else {
      ledger.releasePipelineClaim({
        id: entry.id, reason: 'admission recovery: no committed job for the claim', outcome: 'reconciled',
        note: 'reconciled before any admission evidence existed — the accepted brief is intact and will be reconsidered',
      });
    }
  }
  for (;;) {
    const entries = ledger.listPipelineEntries();
    const ctx = contextFor(ledger, entries, capacity());
    const next = entries
      .filter((entry) => entry.state === 'waiting' || entry.state === 'ready')
      .sort(pipelineOrder)
      .find((entry) => pipelineBlockingReason(entry, ctx) === null);
    if (next === undefined) return;
    const available = capacity();
    if (available.available < 1 || available.queued > 0) return;
    const claimed = ledger.claimPipelineEntry({ id: next.id, holder: 'silas-pipeline' });
    if (claimed === null) continue;
    const outcome = gate(claimed.id);
    if (outcome !== null && !outcome.admitted) {
      ledger.releasePipelineClaim({
        id: claimed.id, reason: outcome.error.message, outcome: 'deferred', deferReason: deferralReasonOf(outcome),
      });
      continue;
    }
    void dispatch.dispatch({
      jobId: claimed.id, repoPath: claimed.repoPath, title: claimed.title, briefing: claimed.briefing,
    });
    ledger.markPipelineAdmitted({ id: claimed.id, jobId: claimed.id });
  }
}

function settledFields(entry: PipelineEntryRecord): Record<string, unknown> {
  return {
    id: entry.id, state: entry.state, holdReason: entry.holdReason, deferReason: entry.deferReason,
    failureReason: entry.failureReason, failureCount: entry.failureCount, jobId: entry.jobId,
    prerequisites: entry.prerequisites, exclusiveScopes: entry.exclusiveScopes,
    claim: entry.claim === null ? null : { holder: entry.claim.holder },
    reconcileNote: entry.reconcileNote,
  };
}

function eventsAfter(ledger: LedgerApi, seq: number): readonly Record<string, unknown>[] {
  return ledger.listEventsAfter(seq).map((event) => ({ kind: event.kind, jobId: event.jobId, payload: event.payload }));
}

function maxSeq(db: DatabaseSync): number {
  return Number((db.prepare('SELECT COALESCE(MAX(seq), 0) AS seq FROM events').get() as { seq: number }).seq);
}

function rowsRead(handle: DatabaseSync): { readonly rows: () => number; readonly restore: () => void } {
  let count = 0;
  const original = handle.prepare.bind(handle);
  const spy = vi.spyOn(handle, 'prepare').mockImplementation((sql: string) => original(sql) as never);
  const prepared = spy.getMockImplementation()!;
  spy.mockImplementation((sql: string) => {
    const statement = prepared(sql) as ReturnType<typeof original>;
    return new Proxy(statement, {
      get(target, property) {
        const value: unknown = Reflect.get(target, property);
        if (typeof value !== 'function') return value;
        const call = (args: unknown[]): unknown => (value as (...given: unknown[]) => unknown).apply(target, args);
        if (property === 'all') return (...args: unknown[]) => { const rows = call(args) as unknown[]; count += rows.length; return rows; };
        if (property === 'get') return (...args: unknown[]) => { const row = call(args); count += row === undefined ? 0 : 1; return row; };
        if (property === 'iterate') return function* iterate(...args: unknown[]) { for (const row of call(args) as Iterable<unknown>) { count += 1; yield row; } };
        return (value as (...given: unknown[]) => unknown).bind(target);
      },
    });
  });
  return { rows: () => count, restore: () => spy.mockRestore() };
}

describe('the pipeline pass reads live work and scope holders, not queue history (#727)', () => {
  it('lists only entries holding an exclusive scope now: admitting claims and admitted entries with a live job', () => {
    const { db, ledger } = boot();
    try {
      ledger.enqueuePipelineEntry({ id: 'admitting', repoPath: '/tmp/demo', title: 'Admitting', briefing: 'A', exclusiveScopes: ['s'] });
      ledger.claimPipelineEntry({ id: 'admitting', holder: 'seed' });
      ledger.enqueuePipelineEntry({ id: 'live-job', repoPath: '/tmp/demo', title: 'Live job', briefing: 'B', exclusiveScopes: ['s'] });
      ledger.claimPipelineEntry({ id: 'live-job', holder: 'seed' });
      ledger.addJob({ id: 'live-job', repo: 'demo', title: 'Live job', briefing: 'B' });
      ledger.markPipelineAdmitted({ id: 'live-job', jobId: 'live-job' });
      ledger.setJobStatus('live-job', 'working');
      ledger.enqueuePipelineEntry({ id: 'ended-job', repoPath: '/tmp/demo', title: 'Ended job', briefing: 'C', exclusiveScopes: ['s'] });
      ledger.claimPipelineEntry({ id: 'ended-job', holder: 'seed' });
      ledger.addJob({ id: 'ended-job', repo: 'demo', title: 'Ended job', briefing: 'C' });
      ledger.markPipelineAdmitted({ id: 'ended-job', jobId: 'ended-job' });
      ledger.setJobStatus('ended-job', 'working');
      ledger.setJobStatus('ended-job', 'done');
      ledger.enqueuePipelineEntry({ id: 'waiting', repoPath: '/tmp/demo', title: 'Waiting', briefing: 'D', exclusiveScopes: ['s'] });
      ledger.enqueuePipelineEntry({ id: 'unscoped', repoPath: '/tmp/demo', title: 'Unscoped', briefing: 'E' });
      expect(ledger.listPipelineScopeHolders().map((entry) => entry.id)).toEqual(['admitting', 'live-job']);

      // An admitted entry whose job row is missing holds nothing (the same
      // rule `heldExclusiveScopes` applies to a null job status).
      ledger.enqueuePipelineEntry({ id: 'missing-job', repoPath: '/tmp/demo', title: 'Missing', briefing: 'F', exclusiveScopes: ['s'] });
      ledger.claimPipelineEntry({ id: 'missing-job', holder: 'seed' });
      ledger.addJob({ id: 'missing-job', repo: 'demo', title: 'Missing', briefing: 'F' });
      ledger.markPipelineAdmitted({ id: 'missing-job', jobId: 'missing-job' });
      db.handle.prepare("UPDATE pipeline_entries SET job_id = 'gone' WHERE id = 'missing-job'").run();
      expect(ledger.listPipelineScopeHolders().map((entry) => entry.id)).toEqual(['admitting', 'live-job']);
      // The admission contract binds entry and job under one id so the
      // indexed holder lookup cannot miss a live admitted holder.
      expect(() => ledger.markPipelineAdmitted({ id: 'admitting', jobId: 'other-job' }))
        .toThrow(/must use the entry id as the job id/u);
    } finally {
      db.close();
    }
  });

  it('makes the same decisions as the full-queue pass over generated queues with holds, deferrals, scopes, cycles and every milestone', async () => {
    const coverage = {
      reasons: new Set<string>(),
      milestones: new Set<string>(),
      admissions: 0,
    };
    for (let seed = 1; seed <= 24; seed += 1) {
      const plan = planQueue(seed);
      const actualWorld = boot();
      const referenceWorld = boot();
      try {
        populateQueue(actualWorld.ledger, actualWorld.db.handle, plan);
        populateQueue(referenceWorld.ledger, referenceWorld.db.handle, plan);
        const capacityOf = (ledger: LedgerApi) => (): PipelineCapacityView => {
          const occupied = ledger.listJobs().filter((job) => !isJobTerminal(job.status)).length;
          return { capacity: plan.maxSlots, occupied, available: Math.max(0, plan.maxSlots - occupied), queued: 0 };
        };
        const actualCalls: string[] = [];
        const referenceCalls: string[] = [];
        const service = new PipelineService({
          ledger: actualWorld.ledger,
          dispatch: makeDispatch(actualWorld.ledger, actualCalls),
          capacity: capacityOf(actualWorld.ledger),
          briefingReview: { evaluateDispatch: (input) => plan.gate(input.jobId) },
        });

        // The bounded view the pass weighs gives every waiting/ready entry
        // the same state, blocking reason and owner words as the full list.
        const weighed = (service as unknown as { liveWeighed(): { entries: readonly PipelineEntryRecord[] } }).liveWeighed().entries;
        const full = actualWorld.ledger.listPipelineEntries();
        const weighedCtx = contextFor(actualWorld.ledger, weighed, capacityOf(actualWorld.ledger)());
        const fullCtx = contextFor(actualWorld.ledger, full, capacityOf(actualWorld.ledger)());
        for (const entry of full) {
          if (entry.state === 'failed' || entry.state === 'admitted' || entry.state === 'cancelled') continue;
          expect(evaluatePipelineEntry(entry, weighedCtx), `seed ${seed} ${entry.id} state`).toEqual(evaluatePipelineEntry(entry, fullCtx));
          if (entry.state === 'waiting' || entry.state === 'ready') {
            expect(pipelineBlockingReason(entry, weighedCtx), `seed ${seed} ${entry.id} reason`).toBe(pipelineBlockingReason(entry, fullCtx));
            expect(pipelineWaitWords(entry, weighedCtx), `seed ${seed} ${entry.id} words`).toBe(pipelineWaitWords(entry, fullCtx));
          }
        }
        for (const entry of full) {
          if (entry.state !== 'waiting' && entry.state !== 'ready') continue;
          const reason = pipelineBlockingReason(entry, fullCtx);
          if (reason !== null) coverage.reasons.add(reason);
          const words = pipelineWaitWords(entry, fullCtx);
          if (words !== null) coverage.reasons.add(words);
          for (const milestone of PIPELINE_MILESTONES) if (reason?.includes(`to be ${milestone}`)) coverage.milestones.add(milestone);
        }

        const actualBefore = maxSeq(actualWorld.db.handle);
        const referenceBefore = maxSeq(referenceWorld.db.handle);
        service.schedule();
        await service.whenIdle();
        oldFullQueuePass(referenceWorld.ledger, plan.gate, makeDispatch(referenceWorld.ledger, referenceCalls), capacityOf(referenceWorld.ledger));
        coverage.admissions += actualCalls.length;

        const at = `seed ${seed}`;
        expect(actualWorld.ledger.listPipelineEntries().map(settledFields), at).toEqual(referenceWorld.ledger.listPipelineEntries().map(settledFields));
        expect(actualCalls, at).toEqual(referenceCalls);
        expect(eventsAfter(actualWorld.ledger, actualBefore), at).toEqual(eventsAfter(referenceWorld.ledger, referenceBefore));

        // `assess` uses the same bounded view after the pass.
        const liveIds = actualWorld.ledger.listPipelineEntries()
          .filter((entry) => entry.state === 'waiting' || entry.state === 'ready').map((entry) => entry.id);
        const assessed = service.assess(liveIds);
        const after = actualWorld.ledger.listPipelineEntries();
        const afterCtx = contextFor(actualWorld.ledger, after, capacityOf(actualWorld.ledger)());
        for (const entry of after) {
          if (!liveIds.includes(entry.id)) continue;
          const expected = evaluatePipelineEntry(entry, afterCtx).state === 'waiting' ? 'waiting' : 'ready';
          expect(assessed.get(entry.id), `${at} assess ${entry.id}`).toBe(expected);
        }
        service.dispose();
      } finally {
        actualWorld.db.close();
        referenceWorld.db.close();
      }
    }
    expect(coverage.admissions).toBeGreaterThan(0);
    expect(coverage.milestones).toEqual(new Set(PIPELINE_MILESTONES));
    expect([...coverage.reasons].some((reason) => reason.includes('dependency cycle'))).toBe(true);
    expect([...coverage.reasons].some((reason) => reason.includes('exclusive scope'))).toBe(true);
    expect([...coverage.reasons].some((reason) => reason.startsWith('owner hold:'))).toBe(true);
    expect([...coverage.reasons].some((reason) => reason.startsWith('briefing_review_'))).toBe(true);
  });

  it('costs the same rows and statements in a pass after 5 earlier approvals as after 500', async () => {
    const cost = async (approvals: number): Promise<{ readonly rows: number; readonly statements: number; readonly plan: readonly string[] }> => {
      const { db, ledger } = boot();
      try {
        const dbHandle = db.handle;
        const now = '2026-01-01T00:00:00.000Z';
        const insertJob = dbHandle.prepare(
          `INSERT INTO jobs (id, repo, title, status, created_at, updated_at)
           VALUES (?, 'demo', ?, ?, ?, ?)`,
        );
        const insertEntry = dbHandle.prepare(
          `INSERT INTO pipeline_entries
             (id, repo_path, repo, title, briefing, briefing_hash, priority, enqueue_seq, state,
              hold_reason, prerequisites, exclusive_scopes, request_id, payload_hash, failure_count,
              job_id, queued_at, updated_at)
           VALUES (?, '/tmp/demo', 'demo', ?, ?, 'hash', 5, ?, ?, NULL, '[]', ?, ?, 'payload', 0, ?, ?, ?)`,
        );
        dbHandle.exec('BEGIN');
        let seq = 0;
        for (let index = 0; index < approvals; index += 1) {
          for (const part of ['cancelled', 'merged', 'done']) {
            seq += 1;
            const id = `old-${index}-${part}`;
            const scope = JSON.stringify([`history-${index % 5}`]);
            if (part === 'cancelled') {
              insertEntry.run(id, `Earlier ${id}`, `Briefing ${id}`, seq, 'cancelled', scope, `req-${id}`, null, now, now);
            } else {
              insertJob.run(id, `Earlier ${id}`, part, now, now);
              insertEntry.run(id, `Earlier ${id}`, `Briefing ${id}`, seq, 'admitted', scope, `req-${id}`, id, now, now);
            }
          }
        }
        dbHandle.exec('COMMIT');

        const calls: string[] = [];
        ledger.enqueuePipelineEntry({ id: 'holder', repoPath: '/tmp/demo', title: 'Holder', briefing: 'Holder work', exclusiveScopes: ['live-scope'] });
        ledger.claimPipelineEntry({ id: 'holder', holder: 'seed' });
        ledger.addJob({ id: 'holder', repo: 'demo', title: 'Holder', briefing: 'Holder work' });
        ledger.markPipelineAdmitted({ id: 'holder', jobId: 'holder' });
        ledger.setJobStatus('holder', 'working');
        ledger.enqueuePipelineEntry({ id: 'scoped', repoPath: '/tmp/demo', title: 'Scoped', briefing: 'Scoped work', exclusiveScopes: ['live-scope'] });
        dbHandle.prepare("UPDATE pipeline_entries SET state = 'ready' WHERE id = 'scoped'").run();
        ledger.enqueuePipelineEntry({ id: 'free', repoPath: '/tmp/demo', title: 'Free', briefing: 'Free work' });
        const service = new PipelineService({
          ledger,
          dispatch: makeDispatch(ledger, calls),
          capacity: () => ({ capacity: 4, occupied: 3, available: 1, queued: 0 }),
        });
        const sql = spyOnSql();
        const counted = rowsRead(dbHandle);
        try {
          sql.clear();
          service.schedule();
          await service.whenIdle();
          const holderSql = sql.statements.map((statement) => statement.sql)
            .find((sqlText) => sqlText.includes('UNION ALL') && sqlText.includes('FROM pipeline_entries e'));
          if (holderSql === undefined) throw new Error('the pass did not issue the scope-holder query');
          const liveStatuses = JOB_STATUSES.filter((status) => !isJobTerminal(status));
          const plan = (dbHandle.prepare(`EXPLAIN QUERY PLAN ${holderSql}`).all(...liveStatuses) as { readonly detail?: unknown }[])
            .map((row) => String(row.detail ?? row));
          return { rows: counted.rows(), statements: sql.statements.length, plan };
        } finally {
          counted.restore();
          sql.restore();
          service.dispose();
        }
      } finally {
        db.close();
      }
    };
    const few = await cost(5);
    const many = await cost(500);
    expect(few.rows).toBeGreaterThan(0);
    expect(few.statements).toBeGreaterThan(0);
    expect(many).toEqual(few);
    // The plan touches no finished admitted row: admitting via the state
    // index, admitted through live jobs' status index and the entry PK.
    expect(few.plan.some((line) => /SEARCH e USING (?:COVERING )?INDEX idx_pipeline_entries_state/u.test(line))).toBe(true);
    expect(few.plan.some((line) => /SEARCH j USING (?:COVERING )?INDEX idx_jobs_status/u.test(line))).toBe(true);
    expect(few.plan.some((line) => /SEARCH e USING INDEX sqlite_autoindex_pipeline_entries_1/u.test(line))).toBe(true);
    expect(few.plan.filter((line) => /\bSCAN\b/u.test(line))).toEqual([]);
    expect(few.plan.some((line) => /TEMP B-TREE|MULTI-INDEX OR/u.test(line))).toBe(false);
  });

  it('stops prerequisite reads at a terminal entry, so a live entry waits on a long terminal chain without reading it', async () => {
    const cost = async (chain: number): Promise<{ readonly rows: number; readonly statements: number; readonly reads: readonly string[] }> => {
      const { db, ledger } = boot();
      try {
        const dbHandle = db.handle;
        const now = '2026-01-01T00:00:00.000Z';
        const insert = dbHandle.prepare(
          `INSERT INTO pipeline_entries
             (id, repo_path, repo, title, briefing, briefing_hash, priority, enqueue_seq, state,
              hold_reason, prerequisites, exclusive_scopes, request_id, payload_hash, failure_count,
              job_id, failure_reason, queued_at, updated_at)
           VALUES (?, '/tmp/demo', 'demo', ?, 'brief', 'hash', 5, ?, 'cancelled', NULL, ?, '[]', ?, 'payload', 0, NULL, 'stop', ?, ?)`,
        );
        dbHandle.exec('BEGIN');
        for (let index = 0; index < chain; index += 1) {
          const id = `chain-${index}`;
          const prerequisites = index === 0 ? [] : [{ id: `chain-${index - 1}`, milestone: 'merged' }];
          insert.run(id, `Chain ${index}`, index + 1, JSON.stringify(prerequisites), `req-${id}`, now, now);
        }
        dbHandle.exec('COMMIT');
        ledger.enqueuePipelineEntry({
          id: 'live', repoPath: '/tmp/demo', title: 'Live', briefing: 'Live work',
          prerequisites: [{ id: `chain-${chain - 1}`, milestone: 'merged' }],
        });
        const calls: string[] = [];
        const service = new PipelineService({
          ledger,
          dispatch: makeDispatch(ledger, calls),
          capacity: () => ({ capacity: 4, occupied: 4, available: 0, queued: 0 }),
        });
        const reads = vi.spyOn(ledger, 'getPipelineEntry');
        const sql = spyOnSql();
        const counted = rowsRead(dbHandle);
        try {
          sql.clear();
          reads.mockClear();
          service.schedule();
          await service.whenIdle();
          return {
            rows: counted.rows(), statements: sql.statements.length,
            reads: reads.mock.calls.map(([id]) => id),
          };
        } finally {
          reads.mockRestore();
          counted.restore();
          sql.restore();
          service.dispose();
        }
      } finally {
        db.close();
      }
    };
    const short = await cost(1);
    const long = await cost(500);
    expect(long.rows).toBe(short.rows);
    expect(long.statements).toBe(short.statements);
    expect(long.reads).toHaveLength(short.reads.length);
    expect(new Set(long.reads)).toEqual(new Set(['chain-499']));
  });
});
