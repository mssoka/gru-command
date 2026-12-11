import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LaneWriterConflictError, LedgerApi, type AddJobAmendmentResult } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { DEFAULT_SILAS_CONFIG, loadConfig, type Role } from '../src/config.js';
import { NotificationCenter } from '../src/notifications/center.js';
import {
  amendmentSupersessions,
  renderEffectiveContract,
  requiredWorkRevision,
  type JobAmendmentRecord,
} from '../src/review-inputs/amendments.js';
import { findBusyLanes, laneIsBusy } from '../src/dispatch/branch-idle.js';
import { recordFollowUpDelivery, routeFixDirectiveToMinion, type DirectiveRegistry } from '../src/dispatch/fix-directive.js';
import { reconcilePendingRebriefs } from '../src/dispatch/rebrief-recovery.js';
import {
  ReviewInProgressError,
  ReviewSupersessionUnconfirmedError,
  WaveRunner,
  type WaveOutcome,
} from '../src/dispatch/perkins.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import type { DispatchService } from '../src/dispatch/service.js';
import { computeSilasDigest, silasWakeEvent } from '../src/dispatch/silas-driver.js';
import { MIGRATIONS } from '../src/ledger/db.js';
import { BoardEngine } from '../src/board/engine.js';
import { createHash } from 'node:crypto';
import { renderRevisionContinuation } from '../src/dispatch/work-revision.js';
import { liveReviewSessionIds } from '../src/dispatch/service-review-wave.js';
import { readFileSync } from 'node:fs';
import type { ResidentReviewRound } from '../src/runtime/registry.js';
import type { AgentCapabilities, AgentHandle, AgentState, PromptOptions, SpawnOptions } from '../src/runtime/types.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { GitReviewPort } from './helpers/git-review-port.js';
import { admitNativeDirectiveFixture, bindOriginalRebriefSdkOwner, withNativeDirectiveFixture } from './helpers/directive-native-fixture.js';
import { resolveGitCommit } from '../src/dispatch/perkins-review/artifacts.js';

/**
 * Supersede-and-resume (owner rules, 2026-10-08): material vs
 * administrative amendments, the pending-correction review fence, one
 * revision-stamped continuation, supersession of an obsolete review with a
 * PROVEN stop before any writer prompts, and one writer per lane. The R2
 * incident shape (PR256): a correction accepted while a continuation ran
 * must not let the next review freeze, and a correction sent while review
 * runs must stop that review first.
 */

const TOKEN = 'review-supersession-token';
const BRIEFING = 'Goal: ship the slim strip.\nAcceptance 1: the strip renders one row.';

const dirs: string[] = [];
const repos: FixtureRepo[] = [];
const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
  while (repos.length > 0) repos.pop()!.cleanup();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

const CAPABILITIES: AgentCapabilities = {
  streaming: true,
  steer: 'native',
  resume: 'file',
  images: false,
  thinking: false,
  thinkingLevelControl: false,
  followUp: false,
};

function bootLedger(): { ledger: LedgerApi; db: LedgerDb } {
  const db = new LedgerDb(temp('gru-supersession-db-'));
  closers.push(async () => db.close());
  return { ledger: new LedgerApi(db.handle, { bus: new EventBus() }), db };
}

function accepted(result: AddJobAmendmentResult): Extract<AddJobAmendmentResult, { status: 'accepted' }> {
  if (result.status !== 'accepted') throw new Error(`expected accepted, got ${result.status}: ${result.reason}`);
  return result;
}

function amend(ledger: LedgerApi, jobId: string, effect: 'material' | 'evidence' | 'administrative', body: string): JobAmendmentRecord {
  return accepted(ledger.addJobAmendment({
    jobId,
    body,
    approval: { by: 'gru', reference: `j-test ${effect}` },
    expectedContractSha256: ledger.effectiveContract(jobId)!.contractSha256,
    effect,
  })).amendment;
}

function deliver(ledger: LedgerApi, jobId: string, workRevision?: number): void {
  ledger.appendCustomEvent({
    kind: 'job.delivered',
    jobId,
    payload: { sha: 'fixture-settled', ...(workRevision !== undefined ? { work_revision: workRevision } : {}) },
  });
}

/** A completed scheduler verification of `sha` (the receipt option A
 * requires before a corrective delivery may be reviewed). */
function verified(ledger: LedgerApi, jobId: string, sha: string, ok = true): void {
  ledger.appendCustomEvent({
    kind: 'verification.completed',
    jobId,
    payload: { run_id: `run-${sha}-${String(ok)}`, scope: 'unit', sha, ok, exit_code: ok ? 0 : 1 },
  });
}

describe('rule 1 — material vs administrative amendments', () => {
  it('requires an explicit effect, audits the refusal, and records it on acceptance', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-1', repo: 'r', title: 't', briefing: BRIEFING });
    const refused = ledger.addJobAmendment({
      jobId: 'job-1',
      body: 'x',
      approval: { by: 'gru', reference: 'j-1' },
      expectedContractSha256: ledger.effectiveContract('job-1')!.contractSha256,
      effect: 'sometimes' as never,
    });
    expect(refused.status).toBe('rejected');
    if (refused.status !== 'rejected') throw new Error('unreachable');
    expect(refused.code).toBe('invalid');
    expect(refused.reason).toMatch(/effect must be "material"/);
    expect(ledger.listEvents().filter((event) => event.kind === 'job.amendment-rejected')).toHaveLength(1);
    const material = amend(ledger, 'job-1', 'material', 'Remove the unauthorized broad import.');
    expect(material.effect).toBe('material');
    const event = ledger.latestJobEvent('job-1', 'job.amendment-accepted');
    expect(event?.payload).toMatchObject({ effect: 'material', required_work_revision: 1 });
    expect(ledger.effectiveContract('job-1')!.text).toContain('effect: MATERIAL — requires implementation');
  });

  it('renders unclassified (pre-effect) rows byte-identically, so frozen contract hashes never move', () => {
    const legacy: JobAmendmentRecord = {
      id: 'a1', jobId: 'job-1', version: 1, body: 'Old clarification.', bodySha256: 'b', supersedes: [],
      approval: { by: 'owner', reference: 'j-1' }, effect: null, previousContractSha256: 'p', contractSha256: 'c',
      requestSha256: 'r', idempotencyKey: null, createdAt: '2026-10-01T00:00:00.000Z',
    };
    const rendered = renderEffectiveContract(BRIEFING, [legacy]);
    expect(rendered.text).not.toContain('effect:');
    expect(rendered.text).toContain('status: EFFECTIVE');
    // Unclassified history never gates review; only material versions do.
    expect(requiredWorkRevision([legacy])).toBe(0);
    expect(requiredWorkRevision([legacy, { version: 2, effect: 'administrative' }, { version: 3, effect: 'material' }])).toBe(3);
  });

  it('an administrative amendment never marks the candidate outdated; a material one does', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-1', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-1', 'working');
    deliver(ledger, 'job-1');
    amend(ledger, 'job-1', 'administrative', 'Typo fix in the acceptance wording.');
    expect(ledger.workRevisionState('job-1')).toEqual({ required: 0, delivered: 0 });
    expect(laneIsBusy(ledger, ledger.getJob('job-1')!)).toBe(false);
    amend(ledger, 'job-1', 'material', 'The strip must also show the review chip.');
    expect(ledger.workRevisionState('job-1')).toEqual({ required: 2, delivered: 0 });
    expect(laneIsBusy(ledger, ledger.getJob('job-1')!)).toBe(true);
  });
});

describe('rule 2 — a pending correction prevents review from starting', () => {
  it('fences the lane until a delivery carries the required revision (the R2 shape)', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-r2', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-r2', 'working');
    // v3 continuation is running; v4 and v5 land meanwhile.
    amend(ledger, 'job-r2', 'material', 'v1 conflict-resolution continuation.');
    const v4 = amend(ledger, 'job-r2', 'material', 'v2 scope enforcement.');
    amend(ledger, 'job-r2', 'administrative', 'v3 report linkage bookkeeping.');
    // The running continuation was composed at revision 1 and delivers it.
    deliver(ledger, 'job-r2', 1);
    expect(ledger.workRevisionState('job-r2')).toEqual({ required: v4.version, delivered: 1 });
    expect(laneIsBusy(ledger, ledger.getJob('job-r2')!)).toBe(true);
    const blockers = findBusyLanes({ ledger, lanes: [], targetBranch: 'gru/job-r2' });
    expect(blockers).toEqual([{ jobId: 'job-r2', status: 'working', branch: 'gru/job-r2', revision: { required: 2, delivered: 1 } }]);
    // Only a delivery stamped with the required revision releases the fence…
    deliver(ledger, 'job-r2', 2);
    // …and, being corrective, it is reviewed only on a verified head
    // (owner decision 2026-10-09, option A).
    expect(laneIsBusy(ledger, ledger.getJob('job-r2')!)).toBe(true);
    expect(findBusyLanes({ ledger, lanes: [], targetBranch: 'gru/job-r2' })).toEqual([
      { jobId: 'job-r2', status: 'working', branch: 'gru/job-r2', verification: { revision: 2, head: 'fixture-settled' } },
    ]);
    verified(ledger, 'job-r2', 'other-head');
    verified(ledger, 'job-r2', 'fixture-settled', false);
    expect(laneIsBusy(ledger, ledger.getJob('job-r2')!)).toBe(true);
    verified(ledger, 'job-r2', 'fixture-settled');
    expect(laneIsBusy(ledger, ledger.getJob('job-r2')!)).toBe(false);
  });

  it('stamps every continuation with the revision it was composed with', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-s', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-s', 'working');
    amend(ledger, 'job-s', 'material', 'First correction.');
    const directive = ledger.beginDirectiveIntent({ jobId: 'job-s', directive: 'fix', holder: 'silas-ops', requestId: 'req-1' });
    expect(directive.record.workRevision).toBe(1);
    expect(ledger.latestJobEvent('job-s', 'silas.directive-intent')?.payload).toMatchObject({ work_revision: 1 });
    const recorded = recordFollowUpDelivery({
      ledger, worktrees: { listWorktrees: () => [] }, jobId: 'job-s', agentId: null, source: 'silas-directive',
      requestId: 'req-1', workRevision: directive.record.workRevision ?? 0,
    });
    expect(ledger.listEvents().find((event) => event.seq === recorded.eventSeq)?.payload).toMatchObject({ work_revision: 1 });
    expect(() => recordFollowUpDelivery({
      ledger, worktrees: { listWorktrees: () => [] }, jobId: 'job-s', agentId: null, source: 'dispatch', workRevision: -1,
    })).toThrow(/non-negative integer/);
  });
});

describe('rule 4 — one combined, revision-stamped continuation', () => {
  it('renders every pending material amendment once, in version order, with its canonical bytes', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-c', repo: 'r', title: 't', briefing: BRIEFING });
    const first = amend(ledger, 'job-c', 'material', 'Amendment body ONE.');
    amend(ledger, 'job-c', 'administrative', 'Bookkeeping that never travels.');
    const third = amend(ledger, 'job-c', 'material', 'Amendment body THREE.');
    const block = renderRevisionContinuation({ jobId: 'job-c', revision: 3, deliveredRevision: 0, pending: [first, third] });
    expect(block).toContain('CONTRACT REVISION 3');
    expect(block.indexOf('Amendment body ONE.')).toBeLessThan(block.indexOf('Amendment body THREE.'));
    expect(block.split('Amendment body ONE.')).toHaveLength(2);
    expect(block).not.toContain('Bookkeeping that never travels.');
    expect(block).toContain('Name "contract revision 3" in your completion report.');
    expect(renderRevisionContinuation({ jobId: 'job-c', revision: 3, deliveredRevision: 3, pending: [] })).toBe('');
  });
});

describe('rule 5 — one writer per lane', () => {
  it('refuses a directive while a re-brief stands, and a re-brief while a directive is live', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-w', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-w', 'working');
    const markers = ledger.beginPendingRebrief({ jobId: 'job-w', note: 'fresh worker', briefing: BRIEFING });
    expect(markers.every((marker) => marker.workRevision === 0)).toBe(true);
    expect(() => ledger.beginDirectiveIntent({ jobId: 'job-w', directive: 'fix', holder: 'silas-ops' }))
      .toThrow(LaneWriterConflictError);
    ledger.addJob({ id: 'job-x', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-x', 'working');
    ledger.beginDirectiveIntent({ jobId: 'job-x', directive: 'fix', holder: 'silas-ops', requestId: 'live-x' });
    expect(() => ledger.beginPendingRebrief({ jobId: 'job-x', note: 'n', briefing: BRIEFING }))
      .toThrow(/live directive request \(live-x/);
  });
});

/** A fake resident review session: prompt never settles on its own (the
 * review is "running"); dispose removes it from the live set. */
function hangingHandle(id: string, live: Set<string>, sessionDir: string, leaks = false, onCeased: () => void = () => {}): AgentHandle {
  live.add(id);
  return {
    role: 'perkins',
    id,
    reviewIsolation: true,
    sessionFile: join(sessionDir, `${id}.jsonl`),
    capabilities: CAPABILITIES,
    prompt: () => new Promise<void>(() => {}),
    async steer() {},
    async followUp() {},
    subscribe: () => () => {},
    health: () => ({ state: live.has(id) ? 'streaming' as const : 'disposed' as const, lastActivity: null, sessionFile: null }),
    async dispose() {
      // A leaking session reports disposed to its caller but keeps running.
      if (!leaks) { live.delete(id); onCeased(); }
    },
  };
}

interface ReviewHarness {
  readonly ledger: LedgerApi;
  readonly wave: WaveRunner;
  readonly repo: FixtureRepo;
  readonly port: GitReviewPort;
  readonly escalations: string[];
  readonly informs: string[];
  readonly liveSessions: Set<string>;
  readonly jobId: string;
}

/** A real wave whose round is HELD: `mode: 'queued'` holds it at resident
 * admission (round pending — a queued review); `mode: 'running'` admits it
 * and hangs the lead session (round live — a running review). */
async function heldReview(input: {
  readonly mode: 'queued' | 'running';
  /** The resident reservation's disposal stalls until the test releases
   * it (an unproven stop); released in teardown so shutdown completes. */
  readonly closeHangs?: boolean;
  readonly deadlineMs?: number;
  /** Sessions survive disposal (an unproven stop after the run settled). */
  readonly leakSessions?: boolean;
  /** The runtime's owner-cessation proof (default: proven). */
  readonly ownerCeased?: () => boolean;
}): Promise<ReviewHarness & { readonly run: Promise<WaveOutcome>; readonly releaseClose: () => void }> {
  const repo = makeFixtureRepo('review-supersession');
  repos.push(repo);
  repo.git(['checkout', '-b', 'feature/review']);
  const target = repo.commitFile('src/main.ts', 'export const rows = 1;\n');
  const { ledger } = bootLedger();
  const port = new GitReviewPort(temp('supersession-port-'), 'feature/review', target, ledger);
  const jobId = 'job-held';
  await port.createJobWorktree({ repoPath: repo.path, jobId });
  ledger.addJob({ id: jobId, repo: 'fixture', title: 'held', baseBranch: 'main', briefing: BRIEFING });
  ledger.setJobStatus(jobId, 'working');
  ledger.registerWorktree(port.listWorktrees({ jobId })[0]!); // original fixture creation, before review/native work
  deliver(ledger, jobId);
  const escalations: string[] = [];
  const informs: string[] = [];
  const liveSessions = new Set<string>();
  let sessionSeq = 0;
  let releaseClose: () => void = () => {};
  const closeGate = new Promise<void>((resolve) => {
    releaseClose = resolve;
  });
  const sessionDir = temp('supersession-sessions-');
  const reservation: ResidentReviewRound = {
    spawn: async (_options: SpawnOptions) => {
      const id = `perkins-${++sessionSeq}`;
      return hangingHandle(id, liveSessions, sessionDir, input.leakSessions === true, () => {
        if (ledger.getAgent(id) !== null) ledger.setAgentState(id, 'disposed');
      });
    },
    beginChildren: (maxChildren: number) => ({ concurrency: maxChildren, finish: () => {} }),
    close: () => (input.closeHangs === true ? closeGate : Promise.resolve()),
    reconcileCleanup: () => {},
    cleanupDebt: () => [],
  };
  const wave = new WaveRunner({
    ledger,
    worktrees: port,
    spawner: async (role: Role) => {
      throw new Error(`no direct ${role} spawn in the held-review harness`);
    },
    reviewArtifactRoot: temp('supersession-artifacts-'),
    reconcileReviewAgent: async () => input.ownerCeased?.() ?? true,
    reserveReviewRound: (signal) => input.mode === 'running'
      ? Promise.resolve(reservation)
      : new Promise<ResidentReviewRound>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
    liveReviewSessions: (agentIds) => agentIds.filter((id) => liveSessions.has(id)),
    escalate: (title, detail) => escalations.push(`${title}: ${detail}`),
    inform: (title) => informs.push(title),
    ...(input.deadlineMs !== undefined ? { supersessionDeadlineMs: input.deadlineMs } : {}),
  });
  closers.push(async () => {
    releaseClose();
    await wave.shutdown();
  });
  const begun = await wave.beginRound({ jobId });
  const run = begun.run.catch((error: unknown) => {
    throw error;
  });
  run.catch(() => {});
  if (input.mode === 'running') {
    // Wait (event-driven) until the lead session exists and the round is live.
    for (let spins = 0; spins < 400 && (liveSessions.size === 0 || ledger.getRound(begun.round.id)?.status !== 'live'); spins += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    if (ledger.getRound(begun.round.id)?.status !== 'live') {
      throw new Error(`held round did not go live: ${JSON.stringify(ledger.listEvents().filter((event) => event.roundId === begun.round.id).map((event) => [event.kind, event.payload]))}`);
    }
  } else {
    expect(ledger.getRound(begun.round.id)?.status).toBe('pending');
  }
  return { ledger, wave, repo, port, escalations, informs, liveSessions, jobId, run, releaseClose };
}

describe('rule 3 — a material change supersedes a review safely', () => {
  it('a current review refuses a writer; an approved material change makes it obsolete', async () => {
    const h = await heldReview({ mode: 'queued' });
    const active = h.wave.activeReview(h.jobId);
    expect(active?.roundIds).toHaveLength(1);
    expect(() => h.wave.assertWriterAdmissible(h.jobId)).toThrow(ReviewInProgressError);
    amend(h.ledger, h.jobId, 'material', 'Approved correction: remove the broad import.');
    expect(() => h.wave.assertWriterAdmissible(h.jobId)).not.toThrow();
    await h.wave.supersedeReviews({ jobId: h.jobId, reason: 'material amendment #1 accepted', by: 'gru' });
  });

  it('withdraws a queued round: superseded receipt first, confirmed stop, routine FYI only', async () => {
    const h = await heldReview({ mode: 'queued' });
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
    const outcome = await h.wave.supersedeReviews({ jobId: h.jobId, reason: 'material amendment #1 accepted', by: 'gru' });
    expect(outcome).toMatchObject({ roundIds: [roundId], confirmed: true, detail: null });
    expect(h.ledger.getRound(roundId)?.status).toBe('aborted');
    expect(h.wave.activeReview(h.jobId)).toBeNull();
    const superseded = h.ledger.latestRoundEvent(roundId, 'round.superseded');
    const confirmed = h.ledger.latestRoundEvent(roundId, 'round.supersession-confirmed');
    expect(superseded?.payload).toMatchObject({ reason: 'material amendment #1 accepted', by: 'gru', status: 'pending' });
    expect(confirmed).not.toBeNull();
    expect(superseded!.seq).toBeLessThan(confirmed!.seq);
    expect(h.escalations).toEqual([]);
    expect(h.informs).toEqual([`Review of job ${h.jobId} superseded`]);
    await expect(h.run).rejects.toThrow(/superseded/);
  });

  it('cancels a running round and its sessions, preserves the record, and proves the stop', async () => {
    const h = await heldReview({ mode: 'running' });
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
    expect(h.liveSessions.size).toBeGreaterThan(0);
    const writerGate = await h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive req-1' });
    expect(writerGate.confirmed).toBe(true);
    expect(h.liveSessions.size).toBe(0);
    expect(h.ledger.getRound(roundId)?.status).toBe('aborted');
    const incomplete = h.ledger.latestRoundEvent(roundId, 'round.perkins-incomplete');
    expect(incomplete?.payload).toMatchObject({ reason: 'superseded' });
    expect(h.ledger.latestRoundEvent(roundId, 'round.superseded')?.payload).toMatchObject({
      status: 'live', settled_specialists: [],
    });
    // The round's own INCOMPLETE notice is routine for a superseded round —
    // never an action-required escalation.
    expect(h.escalations).toEqual([]);
    expect(h.informs.some((title) => title.includes('INCOMPLETE (superseded)'))).toBe(true);
    const outcome = await h.run;
    expect(outcome.canonicalVerdict).toBe('INCOMPLETE');
  });

  it('an unproven stop blocks the writer and escalates once — never both running', async () => {
    const h = await heldReview({ mode: 'running', closeHangs: true, deadlineMs: 50 });
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
    await expect(h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive req-2' }))
      .rejects.toThrow(ReviewSupersessionUnconfirmedError);
    expect(h.ledger.latestRoundEvent(roundId, 'round.supersession-unconfirmed')?.payload)
      .toMatchObject({ detail: expect.stringMatching(/did not settle within the bound/) });
    expect(h.escalations).toHaveLength(1);
    expect(h.escalations[0]).toMatch(/could not be confirmed stopped — its writer is blocked/);
    // The aborted operation is still unsettled: a retry is refused too,
    // never confirmed by an early return.
    await expect(h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive req-3' }))
      .rejects.toThrow(ReviewSupersessionUnconfirmedError);
  });
});

describe('rule 3 — the bmad-review fallback gate is a review too', () => {
  it('a running fallback gate refuses a current writer, then is superseded and proven stopped', async () => {
    const repo = makeFixtureRepo('review-supersession-fallback');
    repos.push(repo);
    repo.git(['checkout', '-b', 'feature/review']);
    const target = repo.commitFile('src/main.ts', 'export const rows = 1;\n');
    const { ledger } = bootLedger();
    const port = new GitReviewPort(temp('supersession-fallback-port-'), 'feature/review', target, ledger);
    const jobId = 'job-fallback';
    await port.createJobWorktree({ repoPath: repo.path, jobId });
    ledger.addJob({ id: jobId, repo: 'fixture', title: 'fallback', baseBranch: 'main', briefing: BRIEFING });
    ledger.setJobStatus(jobId, 'working');
    deliver(ledger, jobId);
    const skillPath = join(temp('supersession-skill-'), 'SKILL.md');
    writeFileSync(skillPath, '---\nname: bmad-review\n---\n', 'utf8');
    let reviewing = false;
    const escalations: string[] = [];
    const wave = new WaveRunner({
      ledger,
      worktrees: port,
      spawner: async (role: Role) => {
        throw new Error(`no ${role} spawn on the fallback route`);
      },
      reviewArtifactRoot: temp('supersession-fallback-artifacts-'),
      escalate: (title) => escalations.push(title),
      reviewPreflight: async () => ({
        ok: false as const,
        failures: [{ leg: 'review-policy' as const, detail: 'Perkins disabled', remediation: 'enable it' }],
      }),
      fallbackGate: {
        skillPath,
        // The fallback reviewer runs until its signal aborts.
        runFallbackReview: (input) => new Promise((resolve, reject) => {
          reviewing = true;
          // A reviewer that ANSWERS (clean, no blockers) after cancellation:
          // its findings must never become a PASS on the obsolete diff.
          input.signal?.addEventListener('abort', () => resolve([]), { once: true });
          void reject;
        }),
        fixDirectiveSink: async () => ({ delivered: true as const }),
      },
    });
    closers.push(() => wave.shutdown());
    const outcome = await wave.requestReview({ jobId });
    expect(outcome.route).toBe('bmad-review-fallback');
    for (let spins = 0; spins < 400 && !reviewing; spins += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reviewing).toBe(true);
    expect(wave.activeReview(jobId)).toEqual({ roundIds: [], operations: 1 });
    expect(() => wave.assertWriterAdmissible(jobId)).toThrow(ReviewInProgressError);
    amend(ledger, jobId, 'material', 'Approved correction during the fallback review.');
    const cleared = await wave.clearLaneForWriter({ jobId, writer: 'directive req-f' });
    expect(cleared).toMatchObject({ roundIds: [], operations: 1, confirmed: true });
    expect(wave.activeReview(jobId)).toBeNull();
    expect(ledger.latestJobEvent(jobId, 'job.review-superseded')?.payload).toMatchObject({ route: 'bmad-review-fallback' });
    expect(ledger.latestJobEvent(jobId, 'job.review-supersession-confirmed')).not.toBeNull();
    // Only the pre-existing engagement notice; the superseded gate's own
    // terminal record is routine (no BLOCKED/ABORTED incident).
    expect(escalations).toEqual([`Perkins gate unavailable for job ${jobId} — the bmad-review gate is engaged`]);
    const terminal = ledger.latestJobEvent(jobId, 'job.fallback-review');
    expect(terminal?.payload).toMatchObject({ phase: 'aborted', superseded: true });
    const phases = ledger.listJobEvents(jobId, { limit: 50 })
      .filter((event) => event.kind === 'job.fallback-review')
      .map((event) => (event.payload as { phase?: string }).phase);
    expect(phases).not.toContain('pass');
  });
});

/** Captured prompts with durable native admission/terminal evidence. */
class CapturingMinions implements DirectiveRegistry {
  readonly prompts: string[] = [];
  readonly spawns: SpawnOptions[] = [];
  readonly disposals: string[] = [];
  private readonly handles = new Map<string, AgentHandle>();
  private readonly sessionDir = temp('supersession-native-');
  /** Runs inside the admitted native turn, before it completes (#632). */
  duringTurn: ((options: PromptOptions | undefined) => Promise<void>) | null = null;
  constructor(private readonly ledger?: LedgerApi, private readonly completionCwd?: string) {}
  register(id: string, file = join(this.sessionDir, `${id}.jsonl`), cwd = this.completionCwd): void {
    const prompts = this.prompts;
    const duringTurn = async (options?: PromptOptions): Promise<void> => { await this.duringTurn?.(options); };
    let state: AgentState = 'idle';
    const handle = withNativeDirectiveFixture({
      role: 'minion', id, sessionFile: file, capabilities: CAPABILITIES,
      async prompt(text: string, options?: PromptOptions) { prompts.push(text); await duringTurn(options); state = 'idle'; },
      async steer() {},
      async followUp() {},
      subscribe: () => () => {},
      health: () => ({ state, lastActivity: null, sessionFile: file }),
      async dispose() { state = 'disposed'; },
    }, file, (next) => {
      state = next;
      const ledger = this.ledger;
      if (ledger !== undefined && ledger.getAgent(id) !== null) ledger.setAgentState(id, next);
    }, cwd === undefined ? undefined : () => resolveGitCommit(cwd, 'HEAD'), cwd);
    this.handles.set(id, handle);
  }
  getHandle(id: string): AgentHandle | null { return this.handles.get(id) ?? null; }
  async spawn(_role: Role, options: SpawnOptions = {}): Promise<AgentHandle> {
    this.spawns.push(options);
    const id = options.agentId ?? `spawned-${this.handles.size + 1}`;
    this.register(id, options.resumeFile ?? join(this.sessionDir, `${id}.jsonl`), options.cwd ?? this.completionCwd);
    return this.handles.get(id)!;
  }
  async disposeHandle(handle: AgentHandle): Promise<void> {
    await handle.dispose(); this.disposals.push(handle.id); this.handles.delete(handle.id);
  }
}

async function serve(
  h: Pick<ReviewHarness, 'ledger' | 'wave' | 'port' | 'jobId'>,
  extra: { readonly providerClaims?: string[] } = {},
): Promise<{ port: number; registry: CapturingMinions }> {
  const dir = temp('supersession-server-');
  writeFileSync(join(dir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  const lane = h.port.listWorktrees({ jobId: h.jobId }).find((row) => row.kind === 'job');
  if (lane === undefined) throw new Error('review HTTP fixture requires its original job lane for native completion HEAD');
  const registry = new CapturingMinions(h.ledger, lane.path);
  registry.register('minion-lane');
  h.ledger.registerAgent({ id: 'minion-lane', role: 'minion', sessionFile: registry.getHandle('minion-lane')!.sessionFile, jobId: h.jobId });
  h.ledger.setAgentState('minion-lane', registry.getHandle('minion-lane')!.health().state); // native fixture initialization has settled
  const server = createDispatchServer({
    pendingProducerBlockers: () => [],
    config: loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester'),
    dispatch: null as unknown as DispatchService,
    wave: h.wave,
    ledger: h.ledger,
    silasOps: {
      registry,
      worktrees: h.port,
      notifications: new NotificationCenter({ ledger: h.ledger, bus: new EventBus() }),
      ...(extra.providerClaims !== undefined
        ? {
            providerRecovery: {
              claim: async (waitId: string) => {
                extra.providerClaims!.push(waitId);
                return { claimed: true };
              },
            } as never,
          }
        : {}),
    },
  });
  const http: HttpServer = createServer((req, res) => {
    if (server.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => http.close(() => resolve())));
  return { port: (http.address() as AddressInfo).port, registry };
}

async function post(port: number, path: string, body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as Record<string, unknown> };
}

async function settledDirective(ledger: LedgerApi, requestId: string): Promise<string> {
  for (let spins = 0; spins < 2000; spins += 1) {
    const state = ledger.getDirective(requestId)?.state;
    if (state === 'settled' || state === 'failed') return state;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`directive ${requestId} never settled: ${JSON.stringify({ request: ledger.getDirective(requestId), epoch: ledger.directiveRecoveryEpoch(ledger.getDirective(requestId)!.jobId), agents: ledger.listAgents() })}`);
}

async function unreconciledDirective(ledger: LedgerApi, requestId: string, reason: string) {
  for (let spins = 0; spins < 2000; spins += 1) {
    const row = ledger.getDirective(requestId);
    if (row?.failReason?.includes(reason)) return row;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`directive ${requestId} never reported ${reason}: ${JSON.stringify(ledger.getDirective(requestId))}`);
}

async function assertRecoverySuccessorClearsObsoleteReview(kind: 'successor' | 'rebrief-successor') {
  const h = await heldReview({ mode: 'queued' }); const { port, registry } = await serve(h);
  const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
  amend(h.ledger, h.jobId, 'material', 'Approved current remaining scope replaces the candidate held by this original review.');
  h.wave.assertWriterAdmissible(h.jobId); // the original accepted intake is legal; this is not a current-review override
  const original = h.ledger.beginDirectiveIntent({ jobId: h.jobId, requestId: 'R14-original-pre-native', directive: 'original approved remaining correction', holder: 'silas-ops' }).record;
  const debt = h.ledger.openDirectiveRecoveryDebt(original.requestId, 'original intake owner interrupted before native dispatch');
  const lane = h.port.listWorktrees({ jobId: h.jobId }).find((row) => row.kind === 'job')!;
  const authority = h.ledger.directiveCurrentAuthority(h.jobId);
  const body = { by: 'gru', expected_generation: debt.generation, expected_payload_hash: original.payloadHash,
    expected_head: resolveGitCommit(lane.path, 'HEAD'), expected_epoch: authority.authorityEpoch,
    expected_work_revision: authority.workRevision, expected_contract_sha256: authority.contractSha256,
    reason: 'separate exact current successor after positively stopping the obsolete original review',
    decision: kind === 'successor'
      ? { kind, request_id: 'R14-fresh-successor', directive: 'inspect preserved progress and finish only current approved remaining scope' }
      : { kind, request_id: 'R14-fresh-successor', note: 'inspect preserved progress and finish only current approved remaining scope' } };
  const clearance = vi.spyOn(h.wave, 'clearLaneForWriter');
  try {
    for (const stale of [{ expected_generation: debt.generation + 1 }, { expected_epoch: authority.authorityEpoch + 1 },
      { expected_head: '0'.repeat(40) }, { expected_payload_hash: '0'.repeat(64) },
      { expected_work_revision: authority.workRevision + 1 }, { expected_contract_sha256: '0'.repeat(64) }]) {
      expect((await post(port, `/api/silas/directives/${original.requestId}/recover`, { ...body, ...stale })).status).toBe(409);
      expect(clearance).not.toHaveBeenCalled(); expect(h.ledger.latestRoundEvent(roundId, 'round.superseded')).toBeNull();
      expect(registry.spawns).toEqual([]); expect(registry.prompts).toEqual([]);
    }
    const accepted = await post(port, `/api/silas/directives/${original.requestId}/recover`, body);
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(202);
    expect(h.ledger.latestRoundEvent(roundId, 'round.supersession-confirmed')).not.toBeNull();
    expect(h.wave.activeReview(h.jobId)).toBeNull();
    expect(await settledDirective(h.ledger, 'R14-fresh-successor')).toBe('settled');
    const sent = h.ledger.latestJobEventByRequestId(h.jobId, 'silas.directive-sent', 'R14-fresh-successor')!;
    expect(h.ledger.latestRoundEvent(roundId, 'round.supersession-confirmed')!.seq).toBeLessThan(sent.seq);
    expect(h.ledger.getObligation(debt.id)?.state).toBe('settled');
    // The route clears for the successor's own writer; a rebrief successor
    // clears the lane again on dispatch, like any accepted rebrief (#470).
    const writer = `${kind === 'successor' ? 'directive' : 'rebrief'} R14-fresh-successor`;
    expect(clearance.mock.calls.map(([input]) => input.writer)).toEqual(kind === 'successor' ? [writer] : [writer, writer]);
    expect(h.ledger.getDirective('R14-fresh-successor')?.requestKind).toBe(kind === 'successor' ? 'directive' : 'rebrief');
    const prompts = [...registry.prompts]; const spawns = [...registry.spawns]; const watermark = h.ledger.latestEventSeq(); const clears = clearance.mock.calls.length;
    const replay = await post(port, `/api/silas/directives/${original.requestId}/recover`, body);
    expect(replay.status).toBe(200); expect(replay.json).toMatchObject({ idempotent: true });
    expect(registry.prompts).toEqual(prompts); expect(registry.spawns).toEqual(spawns); expect(h.ledger.latestEventSeq()).toBe(watermark);
    expect(clearance).toHaveBeenCalledTimes(clears);
  } finally {
    // The fixture's real tracked queued owner is withdrawn, not falsely marked ceased.
    await h.wave.supersedeReviews({ jobId: h.jobId, reason: 'end isolated HTTP recovery fixture', by: 'fixture-cleanup' }); clearance.mockRestore();
  }
}
it('R14 authenticated recovery successor positively clears its obsolete queued review before native admission', () => assertRecoverySuccessorClearsObsoleteReview('successor'));
it('a fresh-session rebrief successor positively clears its obsolete queued review before native admission (#470)', () => assertRecoverySuccessorClearsObsoleteReview('rebrief-successor'));

it('R14 first-implementation coverage revalidates original recovery authority after actual awaited obsolete-review clearance', async () => {
  const h = await heldReview({ mode: 'queued' }); const { port, registry } = await serve(h);
  const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
  amend(h.ledger, h.jobId, 'material', 'Separately approved current recovery scope makes original review obsolete.');
  h.wave.assertWriterAdmissible(h.jobId);
  const original = h.ledger.beginDirectiveIntent({ jobId: h.jobId, requestId: 'R14-await-original', directive: 'original remaining scope', holder: 'silas-ops' }).record;
  const debt = h.ledger.openDirectiveRecoveryDebt(original.requestId, 'original pre-native intake interrupted');
  const lane = h.port.listWorktrees({ jobId: h.jobId }).find((entry) => entry.kind === 'job')!;
  const authority = h.ledger.directiveCurrentAuthority(h.jobId);
  const body = { by: 'gru', expected_generation: debt.generation, expected_payload_hash: original.payloadHash,
    expected_head: resolveGitCommit(lane.path, 'HEAD'), expected_epoch: authority.authorityEpoch,
    expected_work_revision: authority.workRevision, expected_contract_sha256: authority.contractSha256,
    reason: 'new separately accepted scope requires original controls to stay current after clearance',
    decision: { kind: 'successor', request_id: 'R14-await-successor', directive: 'only the separately approved original remaining scope' } };
  let enter!: () => void; const entered = new Promise<void>((resolve) => { enter = resolve; });
  let release!: () => void; const gate = new Promise<void>((resolve) => { release = resolve; });
  const clear = h.wave.clearLaneForWriter.bind(h.wave);
  const clearance = vi.spyOn(h.wave, 'clearLaneForWriter').mockImplementationOnce(async (input) => {
    enter(); await gate; return clear(input); // real original queued-owner cessation, not a fulfilled no-op
  });
  const response = post(port, `/api/silas/directives/${original.requestId}/recover`, body);
  try {
    await entered;
    amend(h.ledger, h.jobId, 'material', 'Genuine new approved authority arrives during the original review-clearance await.');
    release();
    const refused = await response;
    expect(refused.status, JSON.stringify(refused.json)).toBe(409);
    expect(h.ledger.latestRoundEvent(roundId, 'round.supersession-confirmed')).not.toBeNull();
    expect(h.ledger.getDirective('R14-await-successor')).toBeNull();
    expect(h.ledger.getDirective(original.requestId)?.state).toBe('dispatching');
    expect(h.ledger.getObligation(debt.id)?.state).toBe('open');
    expect(h.ledger.recoveryDecisionHistory('directive', original.requestId)).toEqual([]);
    expect(registry.prompts).toEqual([]); expect(registry.spawns).toEqual([]);
  } finally {
    release(); await response;
    await h.wave.supersedeReviews({ jobId: h.jobId, reason: 'end original-await coverage', by: 'fixture-cleanup' }); clearance.mockRestore();
  }
});

it('R14 first-implementation coverage preserves actual legacy ownership while clearing only its obsolete HTTP successor review', async () => {
  const h = await heldReview({ mode: 'queued' }); const { port, registry } = await serve(h);
  const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
  amend(h.ledger, h.jobId, 'material', 'Approved remaining legacy scope replaces the old reviewed candidate.');
  const lane = h.port.listWorktrees({ jobId: h.jobId }).find((entry) => entry.kind === 'job')!;
  const markers = h.ledger.beginPendingRebrief({ jobId: h.jobId, note: 'original approved historical remaining work', briefing: 'original approved current contract' });
  await bindOriginalRebriefSdkOwner(h.ledger, markers, { cwd: lane.path, dataDir: temp('r14-original-legacy-sdk-'), agentId: 'minion-lane' });
  const marker = h.ledger.listPendingRebriefs({ jobId: h.jobId }).find((entry) => entry.kind === 'silas.rebrief')!;
  const bytes = readFileSync(marker.sessionFile!, 'utf8');
  const debt = h.ledger.openRebriefRecoveryDebt(marker.id, 'original legacy callback absent; exact new remaining scope requires separate judgment');
  const authority = h.ledger.directiveCurrentAuthority(h.jobId);
  const body = { by: 'gru', expected_generation: debt.generation, expected_payload_hash: marker.payloadHash,
    expected_head: resolveGitCommit(lane.path, 'HEAD'), expected_epoch: authority.authorityEpoch,
    expected_work_revision: authority.workRevision, expected_contract_sha256: authority.contractSha256,
    expected_receipt_evidence_sha256: h.ledger.rebriefReceiptEvidence(marker.id).sha256,
    reason: 'separate remaining scope, never replay the original completed native user',
    decision: { kind: 'successor', request_id: 'R14-legacy-fresh-successor', directive: 'inspect current artifacts and finish only separately approved remaining scope' } };
  const clearance = vi.spyOn(h.wave, 'clearLaneForWriter');
  try {
    const stale = await post(port, `/api/silas/rebriefs/${marker.id}/recover`, { ...body, expected_receipt_evidence_sha256: '0'.repeat(64) });
    expect(stale.status).toBe(409); expect(clearance).not.toHaveBeenCalled(); expect(h.ledger.latestRoundEvent(roundId, 'round.superseded')).toBeNull();
    const accepted = await post(port, `/api/silas/rebriefs/${marker.id}/recover`, body);
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(202);
    expect(await settledDirective(h.ledger, 'R14-legacy-fresh-successor')).toBe('settled');
    const sent = h.ledger.latestJobEventByRequestId(h.jobId, 'silas.directive-sent', 'R14-legacy-fresh-successor')!;
    expect(h.ledger.latestRoundEvent(roundId, 'round.supersession-confirmed')!.seq).toBeLessThan(sent.seq);
    expect(readFileSync(marker.sessionFile!, 'utf8')).toBe(bytes);
    const clears = clearance.mock.calls.length; const prompts = [...registry.prompts];
    const replay = await post(port, `/api/silas/rebriefs/${marker.id}/recover`, body);
    expect(replay.status).toBe(200); expect(replay.json).toMatchObject({ idempotent: true });
    expect(clearance).toHaveBeenCalledTimes(clears); expect(registry.prompts).toEqual(prompts);
  } finally { await h.wave.supersedeReviews({ jobId: h.jobId, reason: 'end legacy HTTP coverage fixture', by: 'fixture-cleanup' }); clearance.mockRestore(); }
});

describe('#633 — an evidence amendment over HTTP', () => {
  it('updates the contract the next frozen round judges against, raises no work revision and supersedes the running review not at all', async () => {
    const h = await heldReview({ mode: 'running' });
    const { port } = await serve(h);
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
    const evidence = await post(port, '/api/dispatch/amendment', {
      job_id: h.jobId, body: 'EVIDENCE-BODY: the PR body must say 15 checks, not 16.', effect: 'evidence',
      approval: { by: 'gru', reference: 'j-633' }, expected_contract_sha256: h.ledger.effectiveContract(h.jobId)!.contractSha256,
    });
    expect(evidence.status).toBe(200);
    expect(evidence.json).toMatchObject({
      review_supersession: 'none',
      work_revision: { required: 0, delivered: 0, pending: false },
      amendment: { effect: 'evidence', version: 1 },
    });
    expect(h.wave.activeReview(h.jobId)?.roundIds).toEqual([roundId]);
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-superseded')).toBeNull();
    const read = await fetch(`http://127.0.0.1:${port}/api/dispatch/jobs/${h.jobId}/contract`, { headers: { authorization: `Bearer ${TOKEN}` } });
    const contract = (await read.json()) as { effective_contract: string; work_revision: { pending: boolean }; amendments: { effect: string }[] };
    expect(contract.effective_contract).toContain('effect: EVIDENCE — corrects the record only');
    expect(contract.effective_contract).toContain('EVIDENCE-BODY: the PR body must say 15 checks, not 16.');
    expect(contract.work_revision.pending).toBe(false);
    expect(contract.amendments.map((row) => row.effect)).toEqual(['evidence']);
  });
});

describe('the service-enforced sequence over HTTP (R1/R2 replayed)', () => {
  it('refuses writers during a current review, then supersede → confirm → one continuation → revision delivered', async () => {
    const h = await heldReview({ mode: 'running' });
    const { port, registry } = await serve(h);
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;

    // R1: a directive while the review is running and nothing approved it.
    const early = await post(port, '/api/silas/directive', { job_id: h.jobId, directive: 'restore strict viewport tests' });
    expect(early.status).toBe(409);
    expect(early.json).toMatchObject({ error: 'review_in_progress', round_ids: [roundId] });
    expect(h.ledger.listPendingDirectives({ jobId: h.jobId })).toHaveLength(0);
    const rebrief = await post(port, '/api/silas/rebrief', { job_id: h.jobId, note: 'fresh worker' });
    expect(rebrief.status).toBe(409);
    expect(rebrief.json).toMatchObject({ error: 'review_in_progress' });
    expect(h.ledger.listPendingRebriefs({ jobId: h.jobId })).toHaveLength(0);

    // An amendment without its effect is refused loudly and audited.
    const contract = h.ledger.effectiveContract(h.jobId)!;
    const missing = await post(port, '/api/dispatch/amendment', {
      job_id: h.jobId, body: 'x', approval: { by: 'gru', reference: 'j-1406' },
      expected_contract_sha256: contract.contractSha256,
    });
    expect(missing.status).toBe(400);
    expect(String(missing.json['detail'])).toMatch(/^effect is required/);

    // The approved correction: material → the running review is superseded now.
    const material = await post(port, '/api/dispatch/amendment', {
      job_id: h.jobId, body: 'Remove the unauthorized broad import.', effect: 'material',
      approval: { by: 'gru', reference: 'j-1406' }, expected_contract_sha256: contract.contractSha256,
    });
    expect(material.status).toBe(200);
    expect(material.json).toMatchObject({
      review_supersession: 'started',
      work_revision: { required: 1, delivered: 0, pending: true },
      amendment: { effect: 'material', version: 1 },
    });

    // R2: the corrective directive is admitted only after the stop is proven.
    const directive = await post(port, '/api/silas/directive', {
      job_id: h.jobId, directive: 'Carry the outstanding findings forward.', request_id: 'slim-v5-correction',
    });
    expect(directive.status).toBe(202);
    expect(directive.json).toMatchObject({ work_revision: 1 });
    expect(await settledDirective(h.ledger, 'slim-v5-correction')).toBe('settled');
    expect(h.ledger.getRound(roundId)?.status).toBe('aborted');
    expect(h.liveSessions.size).toBe(0);
    const confirmed = h.ledger.latestRoundEvent(roundId, 'round.supersession-confirmed');
    const sent = h.ledger.latestJobEvent(h.jobId, 'silas.directive-sent');
    expect(confirmed).not.toBeNull();
    expect(sent).not.toBeNull();
    expect(confirmed!.seq).toBeLessThan(sent!.seq);

    // One continuation, carrying the canonical amendment once, stamped.
    expect(registry.prompts).toHaveLength(1);
    expect(registry.prompts[0]).toContain('Carry the outstanding findings forward.');
    expect(registry.prompts[0]).toContain('Approved contract revision 1 at request acceptance:');
    expect(registry.prompts[0]!.split('Remove the unauthorized broad import.')).toHaveLength(2);
    expect(h.ledger.latestJobEvent(h.jobId, 'job.delivered')?.payload).toMatchObject({
      request_id: 'slim-v5-correction', work_revision: 1,
    });
    expect(h.ledger.workRevisionState(h.jobId)).toEqual({ required: 1, delivered: 1 });
    // Implement → verify → review: the corrective head owes its pass.
    const correctedHead = (h.ledger.latestJobEvent(h.jobId, 'job.delivered')!.payload as { sha: string }).sha;
    expect(h.ledger.correctiveVerificationDebt(h.jobId)).toEqual({ revision: 1, head: correctedHead });
    expect(laneIsBusy(h.ledger, h.ledger.getJob(h.jobId)!)).toBe(true);
    verified(h.ledger, h.jobId, correctedHead);
    expect(laneIsBusy(h.ledger, h.ledger.getJob(h.jobId)!)).toBe(false);
  });

  it('a superseded round is never a clean-abort re-arm candidate', async () => {
    const h = await heldReview({ mode: 'queued' });
    const { port } = await serve(h);
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
    await h.wave.supersedeReviews({ jobId: h.jobId, reason: 'material amendment accepted', by: 'gru' });
    // Even when a restart labels the interrupted round service_restart.
    h.ledger.appendCustomEvent({
      kind: 'round.perkins-incomplete', jobId: h.jobId, roundId, payload: { reason: 'service_restart' },
    });
    const rearm = await post(port, '/api/dispatch/review', {
      job_id: h.jobId, by: 'silas', rule_id: 'clean-abort-service-restart', source_round_id: roundId,
    });
    expect(rearm.status).toBe(400);
    expect(String(rearm.json['detail'])).toMatch(/clean service-restart abort|superseded/);
  });
});

describe('the Silas digest owes ONE continuation while a revision is pending', () => {
  it('offers revisionContinuations, withholds review rows, and retires on a live writer', async () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-d', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-d', 'working');
    deliver(ledger, 'job-d');
    ledger.setJobPr('job-d', 'https://github.com/acme/fixture/pull/9');
    ledger.setJobStatus('job-d', 'in-review');
    const digest = () => computeSilasDigest({
      ledger,
      blockersForRound: async () => ({ blockers: [], note: null }),
      config: DEFAULT_SILAS_CONFIG,
      trigger: 'sweep',
    });
    expect((await digest()).prWithoutReview.map((row) => row.jobId)).toEqual(['job-d']);
    amend(ledger, 'job-d', 'material', 'First correction.');
    amend(ledger, 'job-d', 'administrative', 'Clarification.');
    amend(ledger, 'job-d', 'material', 'Second correction.');
    const pending = await digest();
    expect(pending.prWithoutReview).toEqual([]);
    expect(pending.revisionContinuations).toEqual([
      { jobId: 'job-d', repo: 'r', requiredRevision: 3, deliveredRevision: 0, pendingVersions: [1, 3] },
    ]);
    ledger.beginDirectiveIntent({ jobId: 'job-d', directive: 'implement revision 3', holder: 'silas-ops', requestId: 'cont-1' });
    expect((await digest()).revisionContinuations).toEqual([]);
  });

  it('never offers a clean-abort re-arm for a superseded round', async () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-e', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-e', 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-e', payload: { sha: 'a'.repeat(40) } });
    ledger.setJobPr('job-e', 'https://github.com/acme/fixture/pull/10');
    ledger.setJobStatus('job-e', 'in-review');
    const round = ledger.addRound({ jobId: 'job-e', targetRef: 'a'.repeat(40), lenses: ['blind'] });
    ledger.abortReviewSetupWithoutSpawn(round.id);
    ledger.appendCustomEvent({ kind: 'round.perkins-incomplete', jobId: 'job-e', roundId: round.id, payload: { reason: 'service_restart' } });
    const digest = () => computeSilasDigest({
      ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
    });
    expect((await digest()).prWithoutReview[0]?.cleanAbort?.roundId).toBe(round.id);
    ledger.appendCustomEvent({ kind: 'round.superseded', jobId: 'job-e', roundId: round.id, payload: { reason: 'material amendment' } });
    expect((await digest()).prWithoutReview.some((row) => row.cleanAbort !== undefined)).toBe(false);
  });
});

describe('#632 — an amendment accepted while a directive turn runs never errors that turn', () => {
  it('the admitted turn absorbs it at its tool boundary, delivers the revision it ran, and the amendment stays owed to the one continuation', async () => {
    const h = await plainLane('job-absorb');
    deliver(h.ledger, h.jobId);
    const { port, registry } = await serve(h);
    const boundaries: string[] = [];
    registry.duringTurn = async (options) => {
      const directive = options?.directive;
      if (directive === undefined) throw new Error('the turn must carry its directive authority');
      expect(h.ledger.getDirective('absorb-1')).toMatchObject({ state: 'admitted', workRevision: 0 });
      const material = await post(port, '/api/dispatch/amendment', {
        job_id: h.jobId, body: 'ADDED: also pin the stderr half.', effect: 'material',
        approval: { by: 'gru', reference: 'j-632 material' }, expected_contract_sha256: h.ledger.effectiveContract(h.jobId)!.contractSha256,
      });
      expect(material.status).toBe(200);
      amend(h.ledger, h.jobId, 'administrative', 'Clarified wording.');
      // The runtime's tool fence runs this before every tool effect.
      directive.beforeAdmission();
      boundaries.push('tool boundary passed');
    };
    const sent = await post(port, '/api/silas/directive', { job_id: h.jobId, directive: 'Implement.', request_id: 'absorb-1' });
    expect(sent.status).toBe(202);
    expect(await settledDirective(h.ledger, 'absorb-1')).toBe('settled');
    expect(boundaries).toEqual(['tool boundary passed']);
    expect(h.ledger.getDirective('absorb-1')?.failReason ?? null).toBeNull();
    expect(h.ledger.listJobEventsByKinds(h.jobId, ['job.minion-error'])).toEqual([]);
    expect(h.ledger.listJobEventsByKinds(h.jobId, ['silas.directive-current-gates-owed'])).toEqual([]);
    expect(h.ledger.latestJobEvent(h.jobId, 'silas.directive-settled')?.payload).toMatchObject({ request_id: 'absorb-1', candidate_delivery_proven: true });
    // The delivery names the revision the turn ran, never the one it did not carry.
    expect(h.ledger.latestJobEvent(h.jobId, 'job.delivered')?.payload).toMatchObject({ request_id: 'absorb-1', work_revision: 0, candidate_delivery_proven: true });
    expect(h.ledger.workRevisionState(h.jobId)).toEqual({ required: 1, delivered: 0 });
    h.ledger.setJobPr(h.jobId, 'https://github.com/acme/fixture/pull/632');
    h.ledger.setJobStatus(h.jobId, 'in-review');
    const digest = await computeSilasDigest({
      ledger: h.ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
    });
    expect(digest.revisionContinuations).toEqual([
      { jobId: h.jobId, repo: 'fixture', requiredRevision: 1, deliveredRevision: 0, pendingVersions: [1] },
    ]);
    // The one owed continuation carries the amendment and delivers its revision.
    registry.duringTurn = null;
    const continuation = await post(port, '/api/silas/directive', {
      job_id: h.jobId, directive: 'Implement contract revision 1.', request_id: 'absorb-continuation-1', blocker_fingerprint: 'contract-revision:1',
    });
    expect(continuation.status, JSON.stringify(continuation.json)).toBe(202);
    expect(continuation.json).toMatchObject({ work_revision: 1 });
    expect(await settledDirective(h.ledger, 'absorb-continuation-1')).toBe('settled');
    expect(registry.prompts.at(-1)!.split('ADDED: also pin the stderr half.')).toHaveLength(2);
    expect(h.ledger.latestJobEvent(h.jobId, 'job.delivered')?.payload).toMatchObject({ request_id: 'absorb-continuation-1', work_revision: 1 });
    expect(h.ledger.workRevisionState(h.jobId)).toEqual({ required: 1, delivered: 1 });
    const after = await computeSilasDigest({
      ledger: h.ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
    });
    expect(after.revisionContinuations).toEqual([]);
  });

  it('a control change that is not an amendment (a blocked status) still refuses the admitted turn at its tool boundary', async () => {
    const h = await plainLane('job-absorb-stop');
    deliver(h.ledger, h.jobId);
    const { port, registry } = await serve(h);
    const refusals: string[] = [];
    registry.duringTurn = async (options) => {
      h.ledger.setJobStatus(h.jobId, 'blocked');
      try { options!.directive!.beforeAdmission(); } catch (error) { refusals.push(String(error)); }
    };
    const sent = await post(port, '/api/silas/directive', { job_id: h.jobId, directive: 'Implement.', request_id: 'absorb-stop-1' });
    expect(sent.status).toBe(202);
    await unreconciledDirective(h.ledger, 'absorb-stop-1', 'directive authority is terminal, held or superseded');
    expect(refusals).toEqual([expect.stringContaining('directive authority is terminal, held or superseded')]);
  });
});

describe('#632 — which turns absorb an amendment (ledger)', () => {
  it('only a running, natively admitted turn absorbs purely additive amendments that amend its own contract', () => {
    const { ledger } = bootLedger();
    const nativeDir = temp('gru-absorb-native-');
    const admitted = (jobId: string, deliverable?: 'review') => {
      ledger.addJob({ id: jobId, repo: 'r', title: 't', briefing: BRIEFING, ...(deliverable === undefined ? {} : { deliverable }) });
      ledger.setJobStatus(jobId, 'working');
      ledger.beginDirectiveIntent({ jobId, directive: 'Implement.', holder: 'gru', requestId: `${jobId}-req` });
      admitNativeDirectiveFixture(ledger, `${jobId}-req`, `${jobId}-minion`, join(nativeDir, `${jobId}.jsonl`));
      return ledger.directiveTurnIdentity(`${jobId}-req`);
    };
    const HELD = /directive authority is terminal, held or superseded/;
    const strict = (identity: ReturnType<LedgerApi['directiveTurnIdentity']>) => () => ledger.assertDirectiveAuthority(identity, { absorbAmendments: true });
    // No change: nothing to absorb, and the strict rule passes.
    const quiet = admitted('job-quiet');
    expect(ledger.directiveAuthorityDrift(quiet)).toBe('none');
    expect(() => ledger.assertDirectiveAuthority(quiet)).not.toThrow();
    // Running (its own admission held), additive amendments: absorbed — but only for a caller that opts in.
    const running = admitted('job-running');
    const release = ledger.beginJobAdmission('job-running', 'directive job-running-req');
    amend(ledger, 'job-running', 'material', 'ADDED: pin the stderr half.');
    amend(ledger, 'job-running', 'administrative', 'Clarified wording.');
    expect(ledger.directiveAuthorityDrift(running)).toBe('amendments-only');
    expect(ledger.directiveAuthorityAbsorbed(running)).toBe(true);
    expect(strict(running)).not.toThrow();
    expect(() => ledger.assertDirectiveAuthority(running)).toThrow(HELD);
    // The same turn once its admission is released (a restart's reconcile, a crash continuation): strict.
    release();
    expect(ledger.directiveAuthorityAbsorbed(running)).toBe(false);
    expect(strict(running)).toThrow(HELD);
    // Not yet natively admitted: an amendment still refuses a turn that would deliver a superseded revision.
    ledger.addJob({ id: 'job-unstarted', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-unstarted', 'working');
    ledger.beginDirectiveIntent({ jobId: 'job-unstarted', directive: 'Implement.', holder: 'gru', requestId: 'job-unstarted-req' });
    const unstarted = ledger.directiveTurnIdentity('job-unstarted-req');
    const releaseUnstarted = ledger.beginJobAdmission('job-unstarted', 'directive job-unstarted-req');
    amend(ledger, 'job-unstarted', 'material', 'ADDED: one more.');
    expect(ledger.directiveAuthorityAbsorbed(unstarted)).toBe(false);
    expect(strict(unstarted)).toThrow(HELD);
    releaseUnstarted();
    // A retraction or replacement is never absorbed: the turn could finish work the contract no longer asks for.
    ledger.addJob({ id: 'job-retract', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-retract', 'working');
    const earlier = amend(ledger, 'job-retract', 'material', 'Build the widget.');
    ledger.beginDirectiveIntent({ jobId: 'job-retract', directive: 'Implement.', holder: 'gru', requestId: 'job-retract-req' });
    admitNativeDirectiveFixture(ledger, 'job-retract-req', 'job-retract-minion', join(nativeDir, 'job-retract.jsonl'));
    const retract = ledger.directiveTurnIdentity('job-retract-req');
    const releaseRetract = ledger.beginJobAdmission('job-retract', 'directive job-retract-req');
    accepted(ledger.addJobAmendment({ jobId: 'job-retract', body: 'Do not build the widget.', supersedes: [`amendment:${earlier.id}`],
      approval: { by: 'gru', reference: 'j-632 retract' }, expectedContractSha256: ledger.effectiveContract('job-retract')!.contractSha256, effect: 'administrative' }));
    expect(ledger.directiveAuthorityDrift(retract)).toBe('amendments-only');
    expect(ledger.directiveAuthorityAbsorbed(retract)).toBe(false);
    expect(strict(retract)).toThrow(HELD);
    releaseRetract();
    // A briefing rewrite before the amendment is a contract change no amendment explains: strict.
    const rewritten = admitted('job-rewritten');
    const releaseRewritten = ledger.beginJobAdmission('job-rewritten', 'directive job-rewritten-req');
    ledger.setJobBriefing('job-rewritten', `${BRIEFING}\nAcceptance 2: a rewritten line.`);
    amend(ledger, 'job-rewritten', 'material', 'ADDED: one more.');
    expect(ledger.directiveAuthorityAbsorbed(rewritten)).toBe(false);
    expect(strict(rewritten)).toThrow(/superseded/);
    releaseRewritten();
    // A report lane hands its report back at once: it never absorbs.
    const report = admitted('job-report', 'review');
    const releaseReport = ledger.beginJobAdmission('job-report', 'directive job-report-req');
    amend(ledger, 'job-report', 'material', 'ADDED: one more.');
    expect(ledger.directiveAuthorityAbsorbed(report)).toBe(false);
    expect(strict(report)).toThrow(HELD);
    releaseReport();
    // An amendment plus any other control change is `changed`: strict.
    const mixed = admitted('job-mixed');
    const releaseMixed = ledger.beginJobAdmission('job-mixed', 'directive job-mixed-req');
    amend(ledger, 'job-mixed', 'material', 'ADDED: one more.');
    ledger.setJobStatus('job-mixed', 'blocked');
    expect(ledger.directiveAuthorityDrift(mixed)).toBe('changed');
    expect(strict(mixed)).toThrow(HELD);
    releaseMixed();
  });
});

/** A laned job with a real wave but no review: writer paths, re-briefs and
 * queued handoffs (bus-backed) without any running round. */
async function plainLane(jobId = 'job-plain'): Promise<ReviewHarness> {
  const repo = makeFixtureRepo('review-supersession-plain');
  repos.push(repo);
  repo.git(['checkout', '-b', 'feature/review']);
  const target = repo.commitFile('src/main.ts', 'export const rows = 1;\n');
  const db = new LedgerDb(temp('gru-supersession-plain-db-'));
  closers.push(async () => db.close());
  const bus = new EventBus();
  const ledger = new LedgerApi(db.handle, { bus });
  const port = new GitReviewPort(temp('supersession-plain-port-'), 'feature/review', target, ledger);
  await port.createJobWorktree({ repoPath: repo.path, jobId });
  ledger.addJob({ id: jobId, repo: 'fixture', title: 'plain', baseBranch: 'main', briefing: BRIEFING });
  ledger.setJobStatus(jobId, 'working');
  ledger.registerWorktree(port.listWorktrees({ jobId })[0]!); // original fixture creation, before native work
  const escalations: string[] = [];
  const informs: string[] = [];
  const wave = new WaveRunner({
    ledger,
    worktrees: port,
    bus,
    spawner: async (role: Role) => {
      throw new Error(`no ${role} spawn in the plain-lane harness`);
    },
    reviewArtifactRoot: temp('supersession-plain-artifacts-'),
    escalate: (title, detail) => escalations.push(`${title}: ${detail}`),
    inform: (title) => informs.push(title),
  });
  closers.push(() => wave.shutdown());
  return { ledger, wave, repo, port, escalations, informs, liveSessions: new Set(), jobId };
}

describe('review round 1 — the fences hold under force, restart and re-proof', () => {
  it('force never reviews a candidate an approved material change made obsolete', async () => {
    const h = await plainLane('job-forced');
    deliver(h.ledger, h.jobId);
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    await expect(h.wave.requestReview({ jobId: h.jobId, force: true })).rejects.toThrow(/is busy/);
    const refusal = h.ledger.latestJobEvent(h.jobId, 'branch-idle.refused');
    expect(refusal?.payload).toMatchObject({ forced: false, blockers: [{ jobId: h.jobId, revision: { required: 1, delivered: 0 } }] });
    expect(h.ledger.latestJobEvent(h.jobId, 'branch-idle.forced')).toBeNull();
    expect(h.ledger.listRounds(h.jobId)).toHaveLength(0);
  });

  it('an unproven stop keeps owning the lane until a later writer re-proves it', async () => {
    const h = await heldReview({ mode: 'running', leakSessions: true, deadlineMs: 2000 });
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    // The run settles and the round terminalizes, but a session survives.
    await expect(h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive a' }))
      .rejects.toThrow(/still alive/);
    expect(h.ledger.getRound(roundId)?.status).toBe('aborted');
    // The terminal round still owns the lane: the next writer is refused too.
    expect(h.wave.activeReview(h.jobId)?.roundIds).toEqual([roundId]);
    await expect(h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive b' }))
      .rejects.toThrow(ReviewSupersessionUnconfirmedError);
    // Only once the runtime proves the session gone does a writer pass.
    h.liveSessions.clear();
    // The same stuck stop is reported action-required once; a re-proof
    // that fails again is an FYI.
    expect(h.escalations.filter((line) => line.includes('could not be confirmed stopped'))).toHaveLength(1);
    expect(h.informs.some((title) => title.includes('still not proven stopped'))).toBe(true);
    const proven = await h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive c' });
    expect(proven.confirmed).toBe(true);
    expect(h.wave.activeReview(h.jobId)).toBeNull();
    expect(h.ledger.listEvents().filter((event) => event.roundId === roundId && event.kind === 'round.superseded')).toHaveLength(1);
    expect(h.ledger.latestRoundEvent(roundId, 'round.supersession-confirmed')).not.toBeNull();
  });

  it('confirmation demands the runtime owner-cessation proof the next round already requires', async () => {
    let ceased = false;
    const h = await heldReview({ mode: 'running', ownerCeased: () => ceased });
    await expect(h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive o' }))
      .rejects.toThrow(/not proven ceased/);
    ceased = true;
    expect((await h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive o2' })).confirmed).toBe(true);
  });

  it('a material change withdraws the queued review request, durably — a delivery or restart never replays it', async () => {
    const h = await plainLane('job-queued-handoff');
    // The minion asks for review while its own turn is still open.
    const queued = await h.wave.requestReview({ jobId: h.jobId, handoff: true, targetRef: 'feature/review' });
    expect(queued.route).toBe('queued');
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    await h.wave.supersedeReviews({ jobId: h.jobId, reason: 'material amendment #1 accepted', by: 'gru' });
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-withdrawn')?.payload)
      .toMatchObject({ reason: 'material amendment #1 accepted' });
    if (queued.route === 'queued') await queued.run;
    deliver(h.ledger, h.jobId, 1);
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-claimed')).toBeNull();
    const restarted = new WaveRunner({
      ledger: h.ledger, worktrees: h.port, bus: new EventBus(),
      spawner: async () => {
        throw new Error('no spawn');
      },
      reviewArtifactRoot: temp('supersession-restart-artifacts-'),
    });
    closers.push(() => restarted.shutdown());
    restarted.resumeQueuedHandoffs();
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-skipped')).toBeNull();
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-claimed')).toBeNull();
  });

  it('a superseded round that a restart interrupted recovers as routine history', async () => {
    const h = await plainLane('job-restart');
    const round = h.ledger.addRound({ jobId: h.jobId, lenses: ['blind'] });
    h.ledger.setRoundStatus(round.id, 'live');
    h.ledger.appendCustomEvent({
      kind: 'round.superseded', jobId: h.jobId, roundId: round.id, payload: { reason: 'material amendment accepted' },
    });
    await h.wave.recoverInterruptedRounds();
    expect(h.ledger.getRound(round.id)?.status).toBe('aborted');
    expect(h.ledger.latestRoundEvent(round.id, 'round.perkins-incomplete')?.payload).toMatchObject({ reason: 'superseded' });
    expect(h.escalations).toEqual([]);
    expect(h.informs.some((title) => title.includes('(superseded)'))).toBe(true);
  });
});

describe('review round 1 — writer gates over HTTP', () => {
  it('an unproven stop refuses the directive with positive no-effect proof: no prompt, no delivery', async () => {
    const h = await heldReview({ mode: 'running', closeHangs: true, deadlineMs: 50 });
    const { port, registry } = await serve(h);
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    const accepted = await post(port, '/api/silas/directive', { job_id: h.jobId, directive: 'fix', request_id: 'refused-1' });
    expect(accepted.status).toBe(202);
    expect(await settledDirective(h.ledger, 'refused-1')).toBe('failed');
    expect(h.ledger.getDirective('refused-1')?.failReason).toMatch(/refused before any prompt/);
    expect(h.ledger.latestJobEvent(h.jobId, 'silas.directive-sent')).toBeNull();
    expect(registry.prompts).toEqual([]);
    expect(h.ledger.listEvents().filter((event) => event.kind === 'job.delivered' && event.jobId === h.jobId)).toHaveLength(1);
    expect(h.escalations.filter((line) => line.includes('could not be confirmed stopped'))).toHaveLength(1);
  });

  it('a re-brief carries the material amendment to the fresh minion and its delivery acknowledges the revision', async () => {
    const h = await plainLane('job-rebrief');
    deliver(h.ledger, h.jobId);
    amend(h.ledger, h.jobId, 'material', 'CORRECTION-BODY: remove the broad import.');
    const { port, registry } = await serve(h);
    const res = await post(port, '/api/silas/rebrief', { job_id: h.jobId, note: 'fresh worker for the correction' });
    expect(res.status).toBe(202);
    const requestId = String(res.json['request_id']);
    expect(await settledDirective(h.ledger, requestId)).toBe('settled');
    expect(h.ledger.getDirective(requestId)).toMatchObject({ requestKind: 'rebrief', workRevision: 1, admissionMinion: registry.spawns[0]?.agentId });
    expect(h.ledger.getDirective(requestId)?.nativeBinding).not.toBeNull();
    expect(h.ledger.listPendingRebriefs({ jobId: h.jobId })).toEqual([]);
    expect(registry.prompts).toHaveLength(1);
    expect(registry.prompts[0]).toContain('CONTRACT — revision 1');
    expect(registry.prompts[0]!.split('CORRECTION-BODY: remove the broad import.')).toHaveLength(2);
    expect(h.ledger.latestJobEvent(h.jobId, 'job.delivered')?.payload).toMatchObject({ source: 'silas-rebrief', work_revision: 1 });
    expect(h.ledger.workRevisionState(h.jobId)).toEqual({ required: 1, delivered: 1 });
  });

  it('an unproven historical re-brief preserves its contract/revision and requires judgment without restart replay', async () => {
    const h = await plainLane('job-rebrief-boot');
    deliver(h.ledger, h.jobId);
    amend(h.ledger, h.jobId, 'material', 'BOOT-CORRECTION: restore the strict viewport tests.');
    const markers = h.ledger.beginPendingRebrief({ jobId: h.jobId, note: 'fresh worker', briefing: h.ledger.effectiveContract(h.jobId)!.text });
    const registry = new CapturingMinions(h.ledger);
    const notices: string[] = [];
    const report = await reconcilePendingRebriefs({
      registry, ledger: h.ledger, worktrees: h.port,
      notifications: { postIncident: (input) => { notices.push(input.detail ?? ''); } },
    }, { limit: 100 });
    await report.settled;
    expect(report.redispatched).toBe(0); expect(report.completed).toBe(0);
    expect(registry.prompts).toEqual([]); expect(registry.spawns).toEqual([]); expect(registry.disposals).toEqual([]);
    expect(h.ledger.listPendingRebriefs({ jobId: h.jobId })).toEqual(markers);
    expect(markers.every((row) => row.workRevision === 1 && row.briefing?.includes('BOOT-CORRECTION: restore the strict viewport tests.'))).toBe(true);
    expect(h.ledger.latestJobEvent(h.jobId, 'silas.rebrief')).toBeNull();
    expect(h.ledger.workRevisionState(h.jobId)).toEqual({ required: 1, delivered: 0 });
    expect(notices.join('\n')).toContain('concrete Gru recovery');
    expect(h.ledger.listObligations({ jobId: h.jobId }).some((row) => row.nextAction.kind === 'gru-decision' && row.incidentKey?.startsWith('rebrief-recovery:'))).toBe(true);
  });

  it('provider continuations take the same gate: current review → 409; obsolete review → superseded first', async () => {
    const h = await heldReview({ mode: 'running' });
    const claims: string[] = [];
    const { port } = await serve(h, { providerClaims: claims });
    h.ledger.recordProviderWait({
      id: 'wait-p', routeKey: 'route-p', provider: 'p', model: 'm', endpoint: 'e', credentialFingerprint: 'fp',
      waiterKind: 'job-minion', jobId: h.jobId, agentId: null, slotId: null, sessionFile: null, continuation: null,
      jobStatusAtEstablishment: 'working', lineageKey: null, incidentId: 'incident-p', incidentGeneration: 1,
      reasonClass: 'temporary-limit',
    });
    const current = await post(port, '/api/silas/provider-recovery/claim', { wait_id: 'wait-p', by: 'silas' });
    expect(current.status).toBe(409);
    expect(current.json).toMatchObject({ error: 'review_in_progress' });
    expect(claims).toEqual([]);
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    const obsolete = await post(port, '/api/silas/provider-recovery/claim', { wait_id: 'wait-p', by: 'silas' });
    expect(obsolete.status).toBe(200);
    expect(claims).toEqual(['wait-p']);
    expect(h.wave.activeReview(h.jobId)).toBeNull();
    expect(h.liveSessions.size).toBe(0);
  });
});

describe('review round 1 — one continuation, never contradictory', () => {
  it('a superseded pending amendment is named NOT EFFECTIVE and its body withheld', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-sup', repo: 'r', title: 't', briefing: BRIEFING });
    const first = amend(ledger, 'job-sup', 'material', 'OLD-RULE: render two rows.');
    const second = accepted(ledger.addJobAmendment({
      jobId: 'job-sup', body: 'NEW-RULE: render one row.', supersedes: [`amendment:${first.id}`],
      approval: { by: 'gru', reference: 'j-2' }, expectedContractSha256: ledger.effectiveContract('job-sup')!.contractSha256,
      effect: 'material',
    })).amendment;
    const block = renderRevisionContinuation({
      jobId: 'job-sup', revision: 2, deliveredRevision: 0, pending: [first, second],
      supersededBy: amendmentSupersessions(ledger.listJobAmendments('job-sup')),
    });
    expect(block).not.toContain('OLD-RULE: render two rows.');
    expect(block).toContain('status: NOT EFFECTIVE — superseded by amendment #2; do not implement it (body withheld)');
    expect(block).toContain('NEW-RULE: render one row.');
  });

  it('a fresh fallback session reads the amendment once (effective contract), not twice', async () => {
    const lanePath = temp('supersession-fresh-lane-');
    const prompts: string[] = [];
    const spawnFresh = async (_role: Role, options: SpawnOptions = {}): Promise<AgentHandle> => {
      if (options.resumeFile !== undefined && options.resumeFile !== null) throw new Error('session file is gone');
      return {
        role: 'minion', id: 'fresh-1', sessionFile: null, capabilities: CAPABILITIES,
        async prompt(text: string) {
          prompts.push(text);
        },
        async steer() {},
        async followUp() {},
        subscribe: () => () => {},
        health: () => ({ state: 'idle' as const, lastActivity: null, sessionFile: null }),
        async dispose() {},
      };
    };
    const contract = `${BRIEFING}\n\nAMENDMENT-BODY-ONCE`;
    const outcome = await routeFixDirectiveToMinion({
      registry: { getHandle: () => null, spawn: spawnFresh, disposeHandle: async () => {} },
      ledger: {
        getAgent: () => null,
        listAgents: () => [],
        listImplementerMinions: () => [{ id: 'minion-old', role: 'minion', jobId: 'job-f', sessionFile: '/sessions/old.jsonl' }],
        registerAgent: () => {},
        getJob: () => ({ briefing: BRIEFING, status: 'working' }),
        getJobWithBriefing: () => ({ briefing: BRIEFING, status: 'working' }),
        latestJobEvent: () => null,
        openPolicyStop: () => null,
      } as never,
      worktrees: { listWorktrees: () => [{ id: 'job-f', kind: 'job', path: lanePath, branch: null, jobId: 'job-f', status: 'active' }] } as never,
      jobId: 'job-f',
      directive: 'Implement contract revision 1.',
      contract,
      continuation: { block: 'CONTINUATION-BLOCK\nAMENDMENT-BODY-ONCE', freshNote: 'FRESH-NOTE revision 1' },
      signal: new AbortController().signal,
    });
    expect(outcome.delivered).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.split('AMENDMENT-BODY-ONCE')).toHaveLength(2);
    expect(prompts[0]).toContain('FRESH-NOTE revision 1');
    expect(prompts[0]).not.toContain('CONTINUATION-BLOCK');
  });

  it('the digest withholds the PR offer for an outdated candidate until the corrective delivery', async () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-nopr', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-nopr', 'working');
    deliver(ledger, 'job-nopr');
    const digest = () => computeSilasDigest({
      ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
    });
    expect((await digest()).deliveredWithoutPr.map((row) => row.jobId)).toEqual(['job-nopr']);
    amend(ledger, 'job-nopr', 'material', 'Correction.');
    const pending = await digest();
    expect(pending.deliveredWithoutPr).toEqual([]);
    expect(pending.revisionContinuations.map((row) => row.jobId)).toEqual(['job-nopr']);
    deliver(ledger, 'job-nopr', 1);
    // The corrective delivery owes its verification first (option A).
    const owed = await digest();
    expect(owed.deliveredWithoutPr).toEqual([]);
    expect(owed.verificationsOwed).toEqual([{ jobId: 'job-nopr', repo: 'r', revision: 1, head: 'fixture-settled' }]);
    verified(ledger, 'job-nopr', 'fixture-settled');
    const cleared = await digest();
    expect(cleared.verificationsOwed).toEqual([]);
    expect(cleared.deliveredWithoutPr.map((row) => row.jobId)).toEqual(['job-nopr']);
  });
});

describe('review round 2 — durable debts, handoffs and verification (option A)', () => {
  it('a minion review request for a candidate a material change made obsolete is refused, not queued', async () => {
    const h = await plainLane('job-handoff-refused');
    deliver(h.ledger, h.jobId);
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    await expect(h.wave.requestReview({ jobId: h.jobId, handoff: true })).rejects.toThrow(/is busy/);
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-queued')).toBeNull();
  });

  it('a queued request older than a material amendment is withdrawn on restart even if the withdrawal was lost', async () => {
    const h = await plainLane('job-handoff-crash');
    const queued = await h.wave.requestReview({ jobId: h.jobId, handoff: true });
    expect(queued.route).toBe('queued');
    // The amendment commits; the service dies before its supersession pass.
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    const restarted = new WaveRunner({
      ledger: h.ledger, worktrees: h.port, bus: new EventBus(),
      spawner: async () => {
        throw new Error('no spawn');
      },
      reviewArtifactRoot: temp('supersession-crash-artifacts-'),
    });
    closers.push(() => restarted.shutdown());
    restarted.resumeQueuedHandoffs();
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-withdrawn')?.payload)
      .toMatchObject({ reason: 'an approved material amendment was accepted after this review request' });
  });

  it('a supersession a restart interrupted (receipt, no confirmation) is re-proven before any writer', async () => {
    const h = await plainLane('job-unproven-round');
    const round = h.ledger.addRound({ jobId: h.jobId, lenses: ['blind'] });
    h.ledger.abortReviewSetupWithoutSpawn(round.id);
    h.ledger.appendCustomEvent({ kind: 'round.superseded', jobId: h.jobId, roundId: round.id, payload: { reason: 'material' } });
    expect(h.wave.activeReview(h.jobId)?.roundIds).toEqual([round.id]);
    expect(() => h.wave.assertWriterAdmissible(h.jobId)).toThrow(ReviewInProgressError);
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    expect((await h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive r' })).confirmed).toBe(true);
    expect(h.ledger.latestRoundEvent(round.id, 'round.supersession-confirmed')).not.toBeNull();
    expect(h.wave.activeReview(h.jobId)).toBeNull();
  });

  it('an unproven fallback stop is durable on the job until a writer re-proves it', async () => {
    const h = await plainLane('job-unproven-fallback');
    h.ledger.appendCustomEvent({ kind: 'job.review-superseded', jobId: h.jobId, payload: { route: 'bmad-review-fallback' } });
    h.ledger.appendCustomEvent({ kind: 'job.review-supersession-unconfirmed', jobId: h.jobId, payload: { detail: 'session alive' } });
    expect(h.wave.activeReview(h.jobId)).toEqual({ roundIds: [], operations: 0 });
    expect(() => h.wave.assertWriterAdmissible(h.jobId)).toThrow(ReviewInProgressError);
    // The fallback reviewer session is still registered live: unproven.
    h.ledger.registerAgent({ id: 'fallback-reviewer', role: 'perkins', label: 'fallback-review', jobId: h.jobId, sessionFile: null });
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    await expect(h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive f' })).rejects.toThrow(/fallback-reviewer/);
    h.ledger.setAgentState('fallback-reviewer', 'disposed');
    expect((await h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'directive f2' })).confirmed).toBe(true);
    expect(h.wave.activeReview(h.jobId)).toBeNull();
  });

  it('a pass on the corrective head re-offers a request that waited on its verification', async () => {
    const h = await plainLane('job-verify-replay');
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    deliver(h.ledger, h.jobId, 1);
    expect(h.ledger.correctiveVerificationDebt(h.jobId)).toEqual({ revision: 1, head: 'fixture-settled' });
    const queued = await h.wave.requestReview({ jobId: h.jobId, handoff: true });
    expect(queued.route).toBe('queued');
    verified(h.ledger, h.jobId, 'fixture-settled');
    for (let spins = 0; spins < 200 && h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-claimed') === null; spins += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-claimed')).not.toBeNull();
  });

  it('the debt follows the newest delivery until a review admits it, and only the corrective revision owes one', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-debt', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-debt', 'working');
    deliver(ledger, 'job-debt');
    expect(ledger.correctiveVerificationDebt('job-debt')).toBeNull(); // ordinary delivery: today's behavior
    amend(ledger, 'job-debt', 'material', 'Correction.');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-debt', payload: { sha: 'h1', work_revision: 1 } });
    verified(ledger, 'job-debt', 'h1', false);
    // The failed verification is repaired: the repair delivery owes its own pass.
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-debt', payload: { sha: 'h2', work_revision: 1 } });
    expect(ledger.correctiveVerificationDebt('job-debt')).toEqual({ revision: 1, head: 'h2' });
    verified(ledger, 'job-debt', 'h2');
    expect(ledger.correctiveVerificationDebt('job-debt')).toBeNull();
    // Once a review admitted the corrected work, later ordinary fix
    // deliveries at the same revision are not corrective.
    const admitted = ledger.addRound({ jobId: 'job-debt', targetRef: 'h2', lenses: ['blind'] });
    ledger.setRoundStatus(admitted.id, 'live');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-debt', payload: { sha: 'h3', work_revision: 1 } });
    expect(ledger.correctiveVerificationDebt('job-debt')).toBeNull();
  });

  it('accepting a material amendment alone stops a running review — no writer needed', async () => {
    const h = await heldReview({ mode: 'running' });
    const { port } = await serve(h);
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
    const accepted = await post(port, '/api/dispatch/amendment', {
      job_id: h.jobId, body: 'Approved correction.', effect: 'material',
      approval: { by: 'gru', reference: 'j-only-amendment' },
      expected_contract_sha256: h.ledger.effectiveContract(h.jobId)!.contractSha256,
    });
    expect(accepted.json).toMatchObject({ review_supersession: 'started' });
    for (let spins = 0; spins < 2000 && h.ledger.latestRoundEvent(roundId, 'round.supersession-confirmed') === null; spins += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(h.ledger.latestRoundEvent(roundId, 'round.supersession-confirmed')).not.toBeNull();
    expect(h.ledger.getRound(roundId)?.status).toBe('aborted');
    expect(h.liveSessions.size).toBe(0);
    expect(h.ledger.listPendingDirectives({ jobId: h.jobId })).toHaveLength(0);
  });

  it('a fresh session with nothing to resume is briefed with the effective contract', async () => {
    const lanePath = temp('supersession-nosession-lane-');
    const prompts: string[] = [];
    await routeFixDirectiveToMinion({
      registry: {
        getHandle: () => null,
        spawn: async (): Promise<AgentHandle> => ({
          role: 'minion', id: 'fresh-2', sessionFile: null, capabilities: CAPABILITIES,
          async prompt(text: string) {
            prompts.push(text);
          },
          async steer() {},
          async followUp() {},
          subscribe: () => () => {},
          health: () => ({ state: 'idle' as const, lastActivity: null, sessionFile: null }),
          async dispose() {},
        }),
        disposeHandle: async () => {},
      },
      ledger: {
        getAgent: () => null, listAgents: () => [], listImplementerMinions: () => [], registerAgent: () => {},
        getJob: () => ({ briefing: BRIEFING, status: 'working' }),
        getJobWithBriefing: () => ({ briefing: BRIEFING, status: 'working' }), latestJobEvent: () => null, openPolicyStop: () => null,
      } as never,
      worktrees: { listWorktrees: () => [{ id: 'job-n', kind: 'job', path: lanePath, branch: null, jobId: 'job-n', status: 'active' }] } as never,
      jobId: 'job-n',
      directive: 'Implement contract revision 1.',
      contract: `${BRIEFING}\n\nEFFECTIVE-AMENDMENT`,
      continuation: { block: 'BLOCK EFFECTIVE-AMENDMENT', freshNote: 'FRESH-NOTE' },
      signal: new AbortController().signal,
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Effective contract (original briefing plus accepted amendments)');
    expect(prompts[0]!.split('EFFECTIVE-AMENDMENT')).toHaveLength(2);
    expect(prompts[0]).toContain('FRESH-NOTE');
  });

  it('an amendment accepted while the writer gate waits fences the old intent without relabeling its accepted contract', async () => {
    const h = await plainLane('job-intent-contract');
    deliver(h.ledger, h.jobId);
    amend(h.ledger, h.jobId, 'material', 'FIRST-CORRECTION');
    const gatedWave = {
      activeReview: () => null,
      assertWriterAdmissible: () => undefined,
      clearLaneForWriter: async (input: { jobId: string }) => {
        // Accepted while the writer gate waits.
        amend(h.ledger, input.jobId, 'material', 'SECOND-CORRECTION');
        return { jobId: input.jobId, roundIds: [], operations: 0, confirmed: true, detail: null };
      },
      supersedeReviews: async (input: { jobId: string }) => ({ jobId: input.jobId, roundIds: [], operations: 0, confirmed: true, detail: null }),
    } as unknown as WaveRunner;
    const dir = temp('supersession-intent-server-');
    writeFileSync(join(dir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
    const registry = new CapturingMinions();
    const server = createDispatchServer({
      pendingProducerBlockers: () => [],
      config: loadConfig({ GRU_COMMAND_HOME: dir }, '/home/tester'),
      dispatch: null as unknown as DispatchService,
      wave: gatedWave,
      ledger: h.ledger,
      silasOps: { registry, worktrees: h.port, notifications: new NotificationCenter({ ledger: h.ledger, bus: new EventBus() }) },
    });
    const http: HttpServer = createServer((req, res) => {
      if (server.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    closers.push(() => new Promise<void>((resolve) => http.close(() => resolve())));
    const res = await post((http.address() as AddressInfo).port, '/api/silas/directive', {
      job_id: h.jobId, directive: 'Implement the correction.', request_id: 'intent-1',
    });
    expect(res.json).toMatchObject({ work_revision: 1 });
    const row = await unreconciledDirective(h.ledger, 'intent-1', 'authority');
    expect(row.state).toBe('dispatching'); expect(row.workRevision).toBe(1);
    expect(row.contractSnapshot).toContain('FIRST-CORRECTION'); expect(row.contractSnapshot).not.toContain('SECOND-CORRECTION');
    expect(row.nativeBinding).toBeNull(); expect(row.deliverySeq).toBeNull();
    expect(registry.prompts).toEqual([]); expect(registry.spawns).toEqual([]);
    expect(h.ledger.latestJobEvent(h.jobId, 'silas.directive-sent')).toBeNull();
    expect(h.ledger.workRevisionState(h.jobId)).toEqual({ required: 2, delivered: 0 });
  });

  it('a pre-revision amendment survives migration 24 unclassified: same contract hash, no review fence', () => {
    const dir = temp('supersession-migration-');
    const old = new LedgerDb(dir, { migrations: MIGRATIONS.slice(0, 23) });
    old.handle.prepare("INSERT INTO jobs (id, repo, title, status, briefing, created_at, updated_at) VALUES ('j', 'r', 't', 'working', ?, 't', 't')").run(BRIEFING);
    const legacy: JobAmendmentRecord = {
      id: 'legacy-1', jobId: 'j', version: 1, body: 'A historical clarification.', bodySha256: 'b', supersedes: [],
      approval: { by: 'owner', reference: 'j-old' }, effect: null, previousContractSha256: 'p', contractSha256: '',
      requestSha256: 'r', idempotencyKey: null, createdAt: '2026-10-01T00:00:00.000Z',
    };
    // The pre-migration rendering, spelled out byte for byte (NOT via the
    // current renderer): an unclassified row must keep exactly this hash.
    const legacyText = [
      BRIEFING, '',
      '===== CANONICAL AMENDMENTS (append-only; accepted amendments affect later review rounds only) =====',
      '', '## Amendment #1 — accepted 2026-10-01T00:00:00.000Z', 'approval: owner — j-old', 'supersedes: none',
      'body_sha256: b', 'status: EFFECTIVE', '', 'A historical clarification.',
    ].join('\n');
    const contractSha256 = createHash('sha256').update(legacyText, 'utf8').digest('hex');
    expect(renderEffectiveContract(BRIEFING, [legacy]).contractSha256).toBe(contractSha256);
    old.handle.prepare(
      `INSERT INTO job_amendments (id, job_id, version, body, body_sha256, supersedes, approval_by, approval_reference,
         previous_contract_sha256, contract_sha256, request_sha256, idempotency_key, created_at)
       VALUES ('legacy-1', 'j', 1, 'A historical clarification.', 'b', '[]', 'owner', 'j-old', 'p', ?, 'r', NULL, '2026-10-01T00:00:00.000Z')`,
    ).run(contractSha256);
    old.close();
    const upgraded = new LedgerDb(dir);
    closers.push(async () => upgraded.close());
    const api = new LedgerApi(upgraded.handle);
    expect(api.listJobAmendments('j')[0]?.effect).toBeNull();
    expect(api.effectiveContract('j')!.contractSha256).toBe(contractSha256);
    expect(api.workRevisionState('j')).toEqual({ required: 0, delivered: 0 });
  });

  it('an accepted MATERIAL amendment wakes Silas; an administrative one does not', () => {
    expect(silasWakeEvent({ kind: 'job.amendment-accepted', payload: { effect: 'material' } })).toBe(true);
    expect(silasWakeEvent({ kind: 'job.amendment-accepted', payload: { effect: 'administrative' } })).toBe(false);
  });
});

describe('review round 3 — admitted reviews, retractions, fresh offers', () => {
  it('only a review that went live discharges a corrective verification debt', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-live', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-live', 'working');
    amend(ledger, 'job-live', 'material', 'Correction.');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-live', payload: { sha: 'hc', work_revision: 1 } });
    const refused = ledger.addRound({ jobId: 'job-live', lenses: ['blind'] });
    ledger.abortReviewSetupWithoutSpawn(refused.id); // created, refused at admission: reviewed nothing
    expect(ledger.correctiveVerificationDebt('job-live')).toEqual({ revision: 1, head: 'hc' });
    const admitted = ledger.addRound({ jobId: 'job-live', targetRef: 'hc', lenses: ['blind'] });
    ledger.setRoundStatus(admitted.id, 'live');
    expect(ledger.correctiveVerificationDebt('job-live')).toBeNull();
  });

  it('a material amendment a later amendment retracted owes no continuation', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-retract', repo: 'r', title: 't', briefing: BRIEFING });
    const material = amend(ledger, 'job-retract', 'material', 'Add the review chip.');
    expect(ledger.workRevisionState('job-retract').required).toBe(1);
    accepted(ledger.addJobAmendment({
      jobId: 'job-retract', body: 'Retracted: the chip is out of scope.', supersedes: [`amendment:${material.id}`],
      approval: { by: 'gru', reference: 'j-retract' }, expectedContractSha256: ledger.effectiveContract('job-retract')!.contractSha256,
      effect: 'administrative',
    }));
    expect(ledger.workRevisionState('job-retract')).toEqual({ required: 0, delivered: 0 });
  });

  it('after a superseded round the corrected delivery is offered a fresh review even on the same SHA', async () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-same', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-same', 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-same', payload: { sha: 'same-sha' } });
    ledger.setJobPr('job-same', 'https://github.com/acme/fixture/pull/11');
    ledger.setJobStatus('job-same', 'in-review');
    const round = ledger.addRound({ jobId: 'job-same', targetRef: 'same-sha', lenses: ['blind'] });
    ledger.setRoundStatus(round.id, 'live');
    amend(ledger, 'job-same', 'material', 'A process-only correction: no code change needed.');
    ledger.appendCustomEvent({ kind: 'round.superseded', jobId: 'job-same', roundId: round.id, payload: { reason: 'material' } });
    ledger.setRoundStatus(round.id, 'aborted');
    // The continuation delivers the SAME head, stamped with the revision.
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-same', payload: { sha: 'same-sha', work_revision: 1 } });
    verified(ledger, 'job-same', 'same-sha');
    const digest = await computeSilasDigest({
      ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
    });
    expect(digest.prWithoutReview.map((row) => row.jobId)).toEqual(['job-same']);
  });

  it('a failed run on the corrective head owes a repair, not a second verification of the same bytes', async () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-failed', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-failed', 'working');
    amend(ledger, 'job-failed', 'material', 'Correction.');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-failed', payload: { sha: 'hf', work_revision: 1 } });
    verified(ledger, 'job-failed', 'hf', false);
    const digest = await computeSilasDigest({
      ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
    });
    expect(digest.verificationFailures.map((row) => row.head)).toEqual(['hf']);
    expect(digest.verificationsOwed).toEqual([]);
  });

  it('a supersession accepted during the gate fences the original immutable continuation before admission', async () => {
    const h = await plainLane('job-intent-block');
    deliver(h.ledger, h.jobId);
    const first = amend(h.ledger, h.jobId, 'material', 'FIRST-BODY');
    const gatedWave = {
      activeReview: () => null,
      assertWriterAdmissible: () => undefined,
      clearLaneForWriter: async (input: { jobId: string }) => {
        accepted(h.ledger.addJobAmendment({
          jobId: input.jobId, body: 'REPLACEMENT-BODY', supersedes: [`amendment:${first.id}`],
          approval: { by: 'gru', reference: 'j-replace' }, expectedContractSha256: h.ledger.effectiveContract(input.jobId)!.contractSha256,
          effect: 'material',
        }));
        return { jobId: input.jobId, roundIds: [], operations: 0, confirmed: true, detail: null };
      },
      supersedeReviews: async (input: { jobId: string }) => ({ jobId: input.jobId, roundIds: [], operations: 0, confirmed: true, detail: null }),
    } as unknown as WaveRunner;
    const { port, registry } = await serve({ ledger: h.ledger, wave: gatedWave, port: h.port, jobId: h.jobId });
    const res = await post(port, '/api/silas/directive', { job_id: h.jobId, directive: 'Implement.', request_id: 'block-1' });
    expect(res.json).toMatchObject({ work_revision: 1 });
    const row = await unreconciledDirective(h.ledger, 'block-1', 'directive authority is terminal, held or superseded');
    expect(row.state).toBe('dispatching'); expect(row.workRevision).toBe(1);
    expect(row.contractSnapshot).toContain('FIRST-BODY'); expect(row.contractSnapshot).not.toContain('NOT EFFECTIVE'); expect(row.contractSnapshot).not.toContain('REPLACEMENT-BODY');
    expect(row.nativeBinding).toBeNull(); expect(row.deliverySeq).toBeNull();
    expect(registry.prompts).toEqual([]); expect(registry.spawns).toEqual([]); expect(registry.disposals).toEqual([]);
    expect(h.ledger.latestJobEvent(h.jobId, 'silas.directive-sent')).toBeNull();
    expect(h.ledger.workRevisionState(h.jobId)).toEqual({ required: 2, delivered: 0 });
  });

  it('a pass recorded before a restart re-offers the queued request that waited on it', async () => {
    const h = await plainLane('job-verify-restart');
    amend(h.ledger, h.jobId, 'material', 'Correction.');
    deliver(h.ledger, h.jobId, 1);
    const queued = await h.wave.requestReview({ jobId: h.jobId, handoff: true });
    expect(queued.route).toBe('queued');
    await h.wave.shutdown();
    verified(h.ledger, h.jobId, 'fixture-settled'); // landed while no listener ran
    const restarted = new WaveRunner({
      ledger: h.ledger, worktrees: h.port, bus: new EventBus(),
      spawner: async () => {
        throw new Error('no spawn');
      },
      reviewArtifactRoot: temp('supersession-verify-restart-artifacts-'),
    });
    closers.push(() => restarted.shutdown());
    restarted.resumeQueuedHandoffs();
    for (let spins = 0; spins < 200 && h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-claimed') === null; spins += 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-claimed')).not.toBeNull();
  });

  it('a superseded fallback gate cancelled during its fix directive still records its routine terminal', async () => {
    const h = await plainLane('job-fallback-fix');
    deliver(h.ledger, h.jobId);
    const skillPath = join(temp('supersession-fix-skill-'), 'SKILL.md');
    writeFileSync(skillPath, '---\nname: bmad-review\n---\n', 'utf8');
    let sinkEntered = false;
    const wave = new WaveRunner({
      ledger: h.ledger, worktrees: h.port,
      spawner: async () => {
        throw new Error('no spawn');
      },
      reviewArtifactRoot: temp('supersession-fix-artifacts-'),
      reviewPreflight: async () => ({ ok: false as const, failures: [{ leg: 'review-policy' as const, detail: 'off', remediation: 'on' }] }),
      fallbackGate: {
        skillPath,
        runFallbackReview: async () => [{ title: 'null deref', category: 'correctness', location: 'src/main.ts', evidence: 'x', detail: 'y' }],
        // The fix directive is mid-turn when the gate is superseded; it
        // returns delivered after the cancellation.
        fixDirectiveSink: (input) => new Promise((resolve) => {
          sinkEntered = true;
          input.signal.addEventListener('abort', () => resolve({ delivered: true as const }), { once: true });
        }),
      },
    });
    closers.push(() => wave.shutdown());
    await wave.requestReview({ jobId: h.jobId });
    for (let spins = 0; spins < 400 && !sinkEntered; spins += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    amend(h.ledger, h.jobId, 'material', 'Correction.');
    expect((await wave.supersedeReviews({ jobId: h.jobId, reason: 'material amendment', by: 'gru' })).confirmed).toBe(true);
    expect(h.ledger.latestJobEvent(h.jobId, 'job.fallback-review')?.payload).toMatchObject({ phase: 'aborted', superseded: true });
  });

  it('production proves review sessions stopped from runtime handles, never from ledger rows', () => {
    const states = new Map<string, string>([['live', 'streaming'], ['gone', 'disposed']]);
    const registry = {
      getHandle: (id: string) => (states.has(id) ? { health: () => ({ state: states.get(id)! }) } : null),
    };
    expect(liveReviewSessionIds(registry, ['live', 'gone', 'missing'])).toEqual(['live']);
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toMatch(/liveReviewSessions:\s*\(agentIds\)\s*=>\s*liveReviewSessionIds\(registry,\s*agentIds\)/);
  });
});

describe('review round 4 — fences that cannot be talked around', () => {
  it('an administrative amendment during a running review supersedes nothing', async () => {
    const h = await heldReview({ mode: 'running' });
    const { port } = await serve(h);
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
    const res = await post(port, '/api/dispatch/amendment', {
      job_id: h.jobId, body: 'Typo fix in the acceptance wording.', effect: 'administrative',
      approval: { by: 'gru', reference: 'j-typo' },
      expected_contract_sha256: h.ledger.effectiveContract(h.jobId)!.contractSha256,
    });
    expect(res.json).toMatchObject({ review_supersession: 'none', work_revision: { pending: false } });
    await new Promise<void>((resolve) => setTimeout(resolve, 50));
    expect(h.ledger.getRound(roundId)?.status).toBe('live');
    expect(h.ledger.latestRoundEvent(roundId, 'round.superseded')).toBeNull();
    expect(h.liveSessions.size).toBeGreaterThan(0);
  });

  it('an accepted re-brief whose obsolete review cannot be proven stopped never admits, spawns or fabricates completion', async () => {
    const h = await heldReview({ mode: 'running', closeHangs: true, deadlineMs: 50 });
    const { port, registry } = await serve(h);
    const roundId = h.wave.activeReview(h.jobId)!.roundIds[0]!;
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    const res = await post(port, '/api/silas/rebrief', { job_id: h.jobId, note: 'fresh worker', request_id: 'unconfirmed-rebrief' });
    expect(res.status).toBe(202);
    const row = await unreconciledDirective(h.ledger, 'unconfirmed-rebrief', 'ReviewSupersessionUnconfirmedError: review supersession');
    expect(row.state).toBe('dispatching'); expect(row.nativeBinding).toBeNull(); expect(row.deliverySeq).toBeNull();
    expect(h.ledger.latestJobEvent(h.jobId, 'silas.directive-sent')).toBeNull();
    expect(h.ledger.latestJobEvent(h.jobId, 'silas.rebrief')).toBeNull();
    expect(h.ledger.listPendingRebriefs({ jobId: h.jobId })).toEqual([]);
    expect(registry.prompts).toEqual([]); expect(registry.spawns).toEqual([]); expect(registry.disposals).toEqual([]);
    expect(h.ledger.listEvents().filter((event) => event.kind === 'job.delivered' && event.jobId === h.jobId)).toHaveLength(1);
    expect(h.ledger.latestRoundEvent(roundId, 'round.supersession-unconfirmed')).not.toBeNull();
    expect(h.escalations.filter((line) => line.includes('could not be confirmed stopped'))).toHaveLength(1);
    await expect(h.wave.clearLaneForWriter({ jobId: h.jobId, writer: 'retry after unconfirmed rebrief' })).rejects.toThrow(ReviewSupersessionUnconfirmedError);
  });

  it('a pending-revision refusal never advises force', async () => {
    const h = await plainLane('job-hint');
    deliver(h.ledger, h.jobId);
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    const { port } = await serve(h);
    const res = await post(port, '/api/dispatch/review', { job_id: h.jobId, by: 'silas' });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({
      error: 'branch_busy',
      blockers: [{ job_id: h.jobId, required_revision: 1, delivered_revision: 0 }],
    });
    expect(String(res.json['hint'])).toMatch(/force cannot review an obsolete candidate/);
    expect(String(res.json['hint'])).not.toMatch(/or dispatch with force/);
  });

  it('a pass recorded before the approved correction does not pay the corrective debt, even on the same bytes', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-prior', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-prior', 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-prior', payload: { sha: 'same' } });
    verified(ledger, 'job-prior', 'same'); // before the amendment
    amend(ledger, 'job-prior', 'material', 'Correction needing no code change.');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-prior', payload: { sha: 'same', work_revision: 1 } });
    expect(ledger.correctiveVerificationDebt('job-prior')).toEqual({ revision: 1, head: 'same' });
    // A live round of ANOTHER head does not admit the corrected work either.
    const other = ledger.addRound({ jobId: 'job-prior', targetRef: 'other-head', lenses: ['blind'] });
    ledger.setRoundStatus(other.id, 'live');
    expect(ledger.correctiveVerificationDebt('job-prior')).toEqual({ revision: 1, head: 'same' });
    verified(ledger, 'job-prior', 'same');
    expect(ledger.correctiveVerificationDebt('job-prior')).toBeNull();
  });

  it('a correction delivered after a READY verdict is offered a fresh review even on the same SHA', async () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-ready', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-ready', 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-ready', payload: { sha: 'ready-sha' } });
    ledger.setJobPr('job-ready', 'https://github.com/acme/fixture/pull/12');
    ledger.setJobStatus('job-ready', 'in-review');
    const round = ledger.addRound({ jobId: 'job-ready', targetRef: 'ready-sha', lenses: ['blind'] });
    ledger.appendCustomEvent({
      kind: 'round.review-inputs-frozen', jobId: 'job-ready', roundId: round.id,
      payload: { acceptance: { version: 0 }, evidence: [], ci: { state: 'unavailable' } },
    });
    ledger.setRoundStatus(round.id, 'live');
    ledger.setRoundVerdict(round.id, 'approved');
    amend(ledger, 'job-ready', 'material', 'Owner changed a requirement after READY; already satisfied by the code.');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-ready', payload: { sha: 'ready-sha', work_revision: 1 } });
    verified(ledger, 'job-ready', 'ready-sha');
    const digest = await computeSilasDigest({
      ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
    });
    expect(digest.prWithoutReview.map((row) => row.jobId)).toEqual(['job-ready']);
  });

  it('a provider claim re-proves review ownership in the same tick as its claim', async () => {
    const h = await plainLane('job-provider-race');
    const claims: string[] = [];
    let admitted = false;
    const racingWave = {
      activeReview: () => (admitted ? { roundIds: ['raced-r1'], operations: 1 } : null),
      assertWriterAdmissible: () => undefined,
      clearLaneForWriter: async (input: { jobId: string }) => {
        admitted = true; // a review arms while the gate awaits
        return { jobId: input.jobId, roundIds: [], operations: 0, confirmed: true, detail: null };
      },
      supersedeReviews: async (input: { jobId: string }) => ({ jobId: input.jobId, roundIds: [], operations: 0, confirmed: true, detail: null }),
    } as unknown as WaveRunner;
    const { port } = await serve({ ledger: h.ledger, wave: racingWave, port: h.port, jobId: h.jobId }, { providerClaims: claims });
    h.ledger.recordProviderWait({
      id: 'wait-race', routeKey: 'route-r', provider: 'p', model: 'm', endpoint: 'e', credentialFingerprint: 'fp',
      waiterKind: 'job-minion', jobId: h.jobId, agentId: null, slotId: null, sessionFile: null, continuation: null,
      jobStatusAtEstablishment: 'working', lineageKey: null, incidentId: 'incident-r', incidentGeneration: 1,
      reasonClass: 'temporary-limit',
    });
    const res = await post(port, '/api/silas/provider-recovery/claim', { wait_id: 'wait-race', by: 'silas' });
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ error: 'review_in_progress', round_ids: ['raced-r1'] });
    expect(claims).toEqual([]);
  });
});

describe('review round 5 — nothing strands the heist', () => {
  it('a correction retracted after it superseded the review re-offers a review of the standing delivery', async () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-retracted', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-retracted', 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-retracted', payload: { sha: 'stand-sha' } });
    ledger.setJobPr('job-retracted', 'https://github.com/acme/fixture/pull/13');
    ledger.setJobStatus('job-retracted', 'in-review');
    const round = ledger.addRound({ jobId: 'job-retracted', targetRef: 'stand-sha', lenses: ['blind'] });
    // The arm that started the round is newer than the standing delivery.
    ledger.appendCustomEvent({ kind: 'silas.review-triggered', jobId: 'job-retracted', payload: { route: 'perkins', round_id: round.id } });
    ledger.setRoundStatus(round.id, 'live');
    const material = amend(ledger, 'job-retracted', 'material', 'Add the review chip.');
    ledger.appendCustomEvent({ kind: 'round.superseded', jobId: 'job-retracted', roundId: round.id, payload: { reason: 'material' } });
    ledger.setRoundStatus(round.id, 'aborted');
    const digest = () => computeSilasDigest({
      ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
    });
    expect((await digest()).prWithoutReview).toEqual([]); // the correction is owed first
    accepted(ledger.addJobAmendment({
      jobId: 'job-retracted', body: 'Retracted: no chip.', supersedes: [`amendment:${material.id}`],
      approval: { by: 'gru', reference: 'j-retract-2' }, expectedContractSha256: ledger.effectiveContract('job-retracted')!.contractSha256,
      effect: 'administrative',
    }));
    expect((await digest()).prWithoutReview.map((row) => row.jobId)).toEqual(['job-retracted']);
  });

  it('a pending revision fences a review of a FOREIGN target too, and force cannot waive it', async () => {
    const h = await plainLane('job-foreign-target');
    deliver(h.ledger, h.jobId);
    amend(h.ledger, h.jobId, 'material', 'Approved correction.');
    h.repo.git(['tag', 'feature/review', h.repo.head()]);
    const refs = h.repo.git(['show-ref']);
    const lanes = h.port.listWorktrees();
    for (const targetRef of ['main', 'gru/nonexistent', 'feature/review']) {
      for (const force of [false, true]) {
        const input = { jobId: h.jobId, targetRef, ...(force ? { force: true } : {}) };
        for (const entry of ['requestReview', 'beginRound'] as const) {
          const request = h.wave[entry](input);
          await expect(request).rejects.toMatchObject({ name: 'BranchBusyError' });
          await expect(request).rejects.toThrow(/force cannot review an obsolete candidate/);
        }
      }
    }
    const refusal = h.ledger.latestJobEvent(h.jobId, 'branch-idle.refused');
    expect(refusal?.payload).toMatchObject({ forced: false, blockers: [{ jobId: h.jobId, revision: { required: 1, delivered: 0 } }] });
    expect(h.ledger.latestJobEvent(h.jobId, 'branch-idle.forced')).toBeNull();
    expect(h.ledger.latestJobEvent(h.jobId, 'round.admission-preflight')).toBeNull();
    expect(h.ledger.latestJobEvent(h.jobId, 'job.review-handoff-queued')).toBeNull();
    expect(h.ledger.listRounds(h.jobId)).toHaveLength(0);
    expect(h.port.listWorktrees()).toEqual(lanes);
    expect(h.repo.git(['show-ref'])).toBe(refs);
  });
});

describe('review round 6 — READY binds to the reviewed contract', () => {
  const SHA = 'aaaa1111bbbb2222cccc3333dddd4444eeee5555';
  const PR_URL = 'https://github.com/example/demo/pull/7';

  function stageReady(api: LedgerApi, id: string, frozenVersion: number): string {
    api.addJob({ id, repo: 'demo', title: `Heist ${id}`, briefing: BRIEFING });
    api.setJobPr(id, PR_URL);
    api.setJobStatus(id, 'working');
    api.setJobStatus(id, 'in-review');
    approveRound(api, id, frozenVersion);
    api.appendCustomEvent({
      kind: 'github.branch-state', jobId: id,
      payload: {
        repo: 'example/demo', branch: `gru/${id}`, sha: SHA, merged: false, pr_open: true, mergeable_state: 'clean',
        pr_number: 7, pr_url: PR_URL, merge_commit_sha: null,
        ci: { sha: SHA, status: 'green', signature: '', failures: [], checks: ['ci'] },
      },
    });
    return id;
  }

  function approveRound(api: LedgerApi, id: string, frozenVersion: number): void {
    const round = api.addRound({ jobId: id, targetRef: SHA, lenses: ['blind'] });
    api.appendCustomEvent({
      kind: 'round.review-inputs-frozen', jobId: id, roundId: round.id,
      payload: { acceptance: { version: frozenVersion }, evidence: [], ci: { state: 'green' } },
    });
    api.setRoundStatus(round.id, 'live');
    api.setRoundVerdict(round.id, 'approved');
  }

  it('a material amendment withdraws READY until a review of the corrected contract approves it', () => {
    const db = new LedgerDb(temp('supersession-ready-db-'));
    closers.push(async () => db.close());
    const bus = new EventBus();
    const api = new LedgerApi(db.handle, { bus });
    const engine = new BoardEngine({ ledger: api, bus });
    stageReady(api, 'job-ready-gate', 0);
    expect(engine.snapshot().ownerPrs.map((row) => row.jobId)).toEqual(['job-ready-gate']);
    amend(api, 'job-ready-gate', 'material', 'Owner changed a requirement after READY.');
    expect(engine.snapshot().ownerPrs).toEqual([]); // correction pending delivery
    api.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-ready-gate', payload: { sha: SHA, work_revision: 1 } });
    expect(engine.snapshot().ownerPrs).toEqual([]); // the approval judged contract version 0
    approveRound(api, 'job-ready-gate', 1);
    expect(engine.snapshot().ownerPrs.map((row) => row.jobId)).toEqual(['job-ready-gate']);
    // An administrative amendment never withdraws READY.
    amend(api, 'job-ready-gate', 'administrative', 'Typo.');
    expect(engine.snapshot().ownerPrs.map((row) => row.jobId)).toEqual(['job-ready-gate']);
  });
});

describe('review round 6 — verification evidence and explicit targets', () => {
  it('a dirty-tree pass never pays the corrective debt', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-dirty', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-dirty', 'working');
    amend(ledger, 'job-dirty', 'material', 'Correction.');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-dirty', payload: { sha: 'hd', work_revision: 1 } });
    ledger.appendCustomEvent({
      kind: 'verification.completed', jobId: 'job-dirty',
      payload: { run_id: 'dirty-1', scope: 'unit', sha: 'hd', ok: true, exit_code: 0, tracked_dirty: true },
    });
    expect(ledger.correctiveVerificationDebt('job-dirty')).toEqual({ revision: 1, head: 'hd' });
    verified(ledger, 'job-dirty', 'hd');
    expect(ledger.correctiveVerificationDebt('job-dirty')).toBeNull();
  });

  it('a retracted correction re-offers the standing delivery after a superseded FALLBACK gate too', async () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-fb-retract', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-fb-retract', 'working');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-fb-retract', payload: { sha: 'fb-sha' } });
    ledger.setJobPr('job-fb-retract', 'https://github.com/acme/fixture/pull/14');
    ledger.setJobStatus('job-fb-retract', 'in-review');
    ledger.appendCustomEvent({ kind: 'job.fallback-review', jobId: 'job-fb-retract', payload: { phase: 'engaged' } });
    const material = amend(ledger, 'job-fb-retract', 'material', 'Correction.');
    ledger.appendCustomEvent({ kind: 'job.review-superseded', jobId: 'job-fb-retract', payload: { route: 'bmad-review-fallback' } });
    ledger.appendCustomEvent({ kind: 'job.fallback-review', jobId: 'job-fb-retract', payload: { phase: 'aborted', superseded: true } });
    accepted(ledger.addJobAmendment({
      jobId: 'job-fb-retract', body: 'Retracted.', supersedes: [`amendment:${material.id}`],
      approval: { by: 'gru', reference: 'j-fb' }, expectedContractSha256: ledger.effectiveContract('job-fb-retract')!.contractSha256,
      effect: 'administrative',
    }));
    const digest = await computeSilasDigest({
      ledger, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
    });
    expect(digest.prWithoutReview.map((row) => row.jobId)).toEqual(['job-fb-retract']);
  });

  it('an unpaid corrective verification fences an explicit foreign target', async () => {
    const h = await plainLane('job-verify-foreign');
    amend(h.ledger, h.jobId, 'material', 'Correction.');
    deliver(h.ledger, h.jobId, 1);
    await expect(h.wave.requestReview({ jobId: h.jobId, targetRef: 'main' })).rejects.toThrow(/is busy/);
    expect(h.ledger.latestJobEvent(h.jobId, 'branch-idle.refused')?.payload).toMatchObject({
      forced: false, blockers: [{ jobId: h.jobId, verification: { revision: 1, head: 'fixture-settled' } }],
    });
    expect(h.ledger.listRounds(h.jobId)).toHaveLength(0);
  });

  it('owner force MAY review over an unpaid verification (the escape hatch), audited — unlike a pending revision', async () => {
    const h = await plainLane('job-verify-force');
    amend(h.ledger, h.jobId, 'material', 'Correction.');
    deliver(h.ledger, h.jobId, 1);
    const outcome = await h.wave.requestReview({ jobId: h.jobId, force: true });
    expect(outcome.route).toBe('perkins');
    if (outcome.route === 'perkins') await outcome.run.catch(() => undefined);
    expect(h.ledger.latestJobEvent(h.jobId, 'branch-idle.forced')?.payload).toMatchObject({
      forced: true, blockers: [{ jobId: h.jobId, verification: { revision: 1 } }],
    });
    expect(h.ledger.listRounds(h.jobId)).toHaveLength(1);
  });
});

describe('review round 7 — latest evidence and quiet withdrawal', () => {
  it('the LATEST clean run on the head decides: a later failure re-fences review', () => {
    const { ledger } = bootLedger();
    ledger.addJob({ id: 'job-flaky', repo: 'r', title: 't', briefing: BRIEFING });
    ledger.setJobStatus('job-flaky', 'working');
    amend(ledger, 'job-flaky', 'material', 'Correction.');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-flaky', payload: { sha: 'hx', work_revision: 1 } });
    verified(ledger, 'job-flaky', 'hx');
    expect(ledger.correctiveVerificationDebt('job-flaky')).toBeNull();
    verified(ledger, 'job-flaky', 'hx', false);
    expect(ledger.correctiveVerificationDebt('job-flaky')).toEqual({ revision: 1, head: 'hx' });
  });

  it('a queued request whose replay setup is superseded is withdrawn quietly — no failure, no Ack', async () => {
    const repo = makeFixtureRepo('review-supersession-held-setup');
    repos.push(repo);
    repo.git(['checkout', '-b', 'feature/review']);
    const target = repo.commitFile('src/main.ts', 'export const rows = 1;\n');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    class HeldSetupPort extends GitReviewPort {
      override async createReviewWorktree(input: { repoPath: string; roundId: string; ref: string; jobId?: string }) {
        entered = true;
        await gate;
        return super.createReviewWorktree(input);
      }
    }
    const db = new LedgerDb(temp('gru-supersession-held-setup-db-'));
    closers.push(async () => db.close());
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    const port = new HeldSetupPort(temp('supersession-held-setup-port-'), 'feature/review', target, ledger);
    const jobId = 'job-held-setup';
    await port.createJobWorktree({ repoPath: repo.path, jobId });
    ledger.addJob({ id: jobId, repo: 'fixture', title: 'held setup', baseBranch: 'main', briefing: BRIEFING });
    ledger.setJobStatus(jobId, 'working');
    const escalations: string[] = [];
    const wave = new WaveRunner({
      ledger, worktrees: port, bus,
      spawner: async () => {
        throw new Error('no spawn');
      },
      reviewArtifactRoot: temp('supersession-held-setup-artifacts-'),
      reconcileReviewAgent: async () => true,
      escalate: (title) => escalations.push(title),
    });
    closers.push(async () => {
      release();
      await wave.shutdown();
    });
    const queued = await wave.requestReview({ jobId, handoff: true });
    expect(queued.route).toBe('queued');
    deliver(ledger, jobId); // the replay starts and its setup holds at the review worktree
    for (let spins = 0; spins < 400 && !entered; spins += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(entered).toBe(true);
    amend(ledger, jobId, 'material', 'Approved correction.');
    const superseding = wave.supersedeReviews({ jobId, reason: 'material amendment #1 accepted', by: 'gru' });
    release();
    expect((await superseding).confirmed).toBe(true);
    for (let spins = 0; spins < 200; spins += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    expect(ledger.listEvents().filter((event) => event.jobId === jobId && event.kind === 'job.review-handoff-withdrawn')).toHaveLength(1);
    expect(ledger.latestJobEvent(jobId, 'job.review-handoff-failed')).toBeNull();
    expect(escalations).toEqual([]);
  });
});

describe('#464 — a review lane swept over processes that exited never fences the next directive', () => {
  const TRANSIENT = (lanePath: string) => [
    { pid: 9619, command: `node -e probe ${lanePath}`, evidence: 'argv' },
    { pid: 9644, command: `git -C ${lanePath} ls-remote --exit-code origin`, evidence: 'argv' },
    { pid: 9645, command: 'ssh git@github.com git-upload-pack', evidence: 'cwd' },
  ];

  async function interruptedReviewLane(jobId: string) {
    const h = await plainLane(jobId);
    deliver(h.ledger, h.jobId);
    const round = h.ledger.addRound({ jobId: h.jobId, targetRef: h.repo.head(), lenses: ['blind'] });
    const lane = await h.port.createReviewWorktree({ repoPath: h.repo.path, roundId: round.id, ref: h.repo.head(), jobId: h.jobId });
    h.ledger.setRoundStatus(round.id, 'aborted');
    return { h, lane };
  }

  it('a paused sweep over transient processes, a plain release, then a directive is admitted and settles', async () => {
    const { h, lane } = await interruptedReviewLane('job-transient-sweep');
    // The sweep paused on three processes rooted in the review lane.
    h.ledger.recordWorktreeProcesses({ worktreeId: lane.id, processes: TRANSIENT(lane.path), state: 'live' });
    h.ledger.setWorktreeStatus(lane.id, 'paused', 'sweep paused: 3 live process(es) — acknowledge to proceed');
    // They exited on their own; a plain release sweeps the lane.
    await h.port.release({ worktreeId: lane.id });
    expect(h.ledger.listWorktreeProcesses(lane.id).map((proc) => proc.state)).toEqual(['exited', 'exited', 'exited']);
    const { port } = await serve(h);
    const res = await post(port, '/api/silas/directive', { job_id: h.jobId, directive: 'Rebuild after the amendment.', request_id: 'rebuild-464' });
    expect(res.status).toBe(202);
    expect(await settledDirective(h.ledger, 'rebuild-464')).toBe('settled');
  });

  it('rows a sweep left live before the fix never fence a directive either', async () => {
    const { h, lane } = await interruptedReviewLane('job-stale-rows');
    await h.port.release({ worktreeId: lane.id });
    // The live case's ledger: the lane is swept, its three rows still live.
    h.ledger.recordWorktreeProcesses({ worktreeId: lane.id, processes: TRANSIENT(lane.path), state: 'live' });
    expect(h.ledger.listWorktreeProcesses(lane.id).map((proc) => proc.state)).toEqual(['live', 'live', 'live']);
    const { port } = await serve(h);
    const res = await post(port, '/api/silas/directive', { job_id: h.jobId, directive: 'Rebuild after the amendment.', request_id: 'rebuild-stale-464' });
    expect(res.status).toBe(202);
    expect(await settledDirective(h.ledger, 'rebuild-stale-464')).toBe('settled');
  });
});
