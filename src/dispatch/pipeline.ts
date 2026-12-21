import { randomUUID } from 'node:crypto';
import type { LogLevel } from '../logger.js';
import type { BriefingReviewGateResult, BriefingReviewProvenance, BriefingReviewRequestedProvenance } from '../briefing-review/gate.js';
import type { EventBus } from '../events/bus.js';
import type { LedgerApi } from '../ledger/api.js';
import type { DispatchCorrection } from '../review-inputs/amendments.js';
import {
  evaluatePipelineEntry,
  pipelineBlockingReason,
  pipelineOrder,
  type PipelineBoardView,
  type PipelineCapacityView,
  type PipelineEntryRecord,
  type PipelineEvaluationContext,
  type PipelinePrerequisite,
  type PipelineState,
} from '../ledger/pipeline.js';
import type { AgentEventEnvelope } from '../runtime/registry.js';
import { isJobTerminal, type JobStatus } from '../ledger/states.js';
import type { NotificationCenter } from '../notifications/center.js';
import {
  namedDispatchProfile, profileFromBriefing, profileOutsideGameRepoError, unnamedGameProfile,
  type NameableTaskProfile, type ResolvedTaskProfile,
} from '../game-dev.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * The mechanical Silas-consumed pipeline consumer (owner approvals
 * j-239/j-1064). It watches the durable queue, the ledger bus and the
 * runtime's capacity events, and admits eligible entries through the
 * EXISTING DispatchService — no second scheduler, session or counter:
 *
 * - admission requires the shared resident budget to have a free slot
 *   (`available >= 1`) and no older resident admission queued ahead
 *   (`queued === 0`); the budget itself stays the authority.
 * - a claim is persisted BEFORE dispatch side effects and admits the
 *   entry id as the job id; the job's normal lifecycle takes over from
 *   there (admitted entries leave the pipeline projection).
 * - blocked/high-priority entries are skipped, never head-of-line; a
 *   blocked entry does not stop unrelated eligible work.
 * - reconsideration is triggered by enqueue, relevant bus events
 *   (dependency/job transitions) and runtime capacity events — never a
 *   polling daemon. Boot reconciliation resolves interrupted claims.
 * - dispatch failures never duplicate work: a failed dispatch whose job
 *   row exists is ADOPTED; a failure before any job row requeues with
 *   the reason, bounded attempts then a terminal `failed` + one
 *   machine-attention card.
 */

export interface PipelineCaller {
  readonly by?: string | null;
}

/** The dispatch surface the pipeline needs (DispatchService satisfies it
 * structurally: its outcome carries the background `settled` promise). */
export interface PipelineDispatchPort {
  dispatch(input: {
    readonly jobId: string;
    readonly repoPath: string;
    readonly title: string;
    readonly briefing: string;
    /** The gate's attached provenance; omitted for an advisory admission. */
    readonly briefingReview?: BriefingReviewProvenance;
    /** The entry's attached dispatch correction (#640); omitted without one. */
    readonly correction?: DispatchCorrection;
    /** Internal capability for an entry that underwent guarded supersession. */
    readonly pipelineAdmission?: { readonly token: string };
    /** The task profile the entry was accepted with (#799); omitted without one. */
    readonly profile?: string;
    /** #799: the entry names no profile, on the entry or in its briefing.
     * The enqueue door refuses such an entry for a game repository, so one
     * that reaches admission was accepted before a profile was required of
     * it; dispatch runs it as accepted. */
    readonly acceptedWithoutProfile?: true;
  }): Promise<{ readonly settled: Promise<unknown> }>;
}

/** #799: what the enqueue door needs to refuse a task profile dispatch would
 * refuse anyway, with the same words. The service's own game-repository
 * lookup and profile resolver; absent = every repository is software. */
export interface PipelineTaskProfilePort {
  readonly isGameRepo: (repo: string) => boolean;
  /** Resolves a profile name; an unknown one throws `TaskProfileError`. */
  readonly resolve: (profileName: string) => ResolvedTaskProfile;
  readonly nameable: () => readonly NameableTaskProfile[];
}

/** The briefing-review gate seam: the pure decision only (records nothing),
 * so a deferral can be re-evaluated every pass without minting an event per
 * pass. `BriefingReviewService` satisfies it structurally. */
export interface PipelineBriefingReviewGatePort {
  evaluateDispatch(input: {
    readonly jobId: string;
    readonly repoPath: string;
    readonly title: string;
    readonly briefing: string;
    readonly requested: BriefingReviewRequestedProvenance | undefined;
  }): BriefingReviewGateResult | null;
}

export interface PipelineServiceOptions {
  readonly ledger: LedgerApi;
  readonly dispatch: PipelineDispatchPort;
  /** The same gate `POST /api/dispatch` runs, before any dispatch side effect.
   * Absent means the gate is not wired (a deferral cannot exist then). */
  readonly briefingReview?: PipelineBriefingReviewGatePort;
  /** The shared resident budget's live state — the ONLY capacity
   * authority; never a queue-local counter. */
  readonly capacity: () => PipelineCapacityView;
  /** The shared resident budget itself (optional seam): when eligible work
   * waits on a full pool, the consumer keeps ONE queued acquire open so
   * the budget's own demand-driven idle-minion reclaim can serve approved
   * work — the same mechanism every other admission uses. The permit is
   * released the moment it grants (wake-up only); admission still reads
   * the budget afresh, so no capacity is bypassed or double-held. */
  readonly budget?: {
    readonly acquire: (signal?: AbortSignal) => Promise<() => void>;
  };
  readonly bus?: EventBus;
  readonly notifications?: NotificationCenter;
  /** #799: the enqueue door's task-profile check. */
  readonly taskProfiles?: PipelineTaskProfilePort;
  /** Bounded no-job admission attempts before a terminal `failed`. */
  readonly maxAdmissionFailures?: number;
  /** Bounded error/backoff retry base in ms (default 5000). One-shot
   * recovery arming — never a polling daemon; any natural trigger
   * (enqueue, bus event, capacity event) clears it. */
  readonly retryBackoffMs?: number;
  readonly log?: Log;
}

export interface PipelineEnqueueInput {
  readonly id: string;
  readonly requestId?: string;
  readonly repoPath: string;
  readonly title: string;
  readonly briefing: string;
  readonly priority?: number;
  readonly prerequisites?: readonly PipelinePrerequisite[];
  readonly exclusiveScopes?: readonly string[];
  readonly holdReason?: string | null;
  /** #799: the task profile its job runs on (game-dev repositories only). */
  readonly profile?: string | null;
  readonly by?: string | null;
}

export interface PipelineEnqueueReceipt {
  readonly entryId: string;
  readonly requestId: string;
  readonly state: string;
  readonly priority: number;
  readonly enqueueSeq: number;
  readonly queuedAt: string;
  readonly held: boolean;
  /** The task profile the entry was accepted with, or null (#799). */
  readonly profile: string | null;
  /** True when this was a replay of an already-accepted request. */
  readonly duplicate: boolean;
}

export interface PipelineReconcileReport {
  readonly examined: number;
  readonly adopted: number;
  readonly requeued: number;
}

/** A terminal prerequisite is weighed only as a row (state, job id): its
 * own prerequisites no longer take part in any evaluation or cycle walk. */
function weighsPrerequisites(entry: PipelineEntryRecord): boolean {
  return entry.state !== 'admitted' && entry.state !== 'failed' && entry.state !== 'cancelled';
}

const ADMISSION_HOLDER = 'silas-pipeline';
const DEFAULT_MAX_ADMISSION_FAILURES = 3;
const DEFAULT_RETRY_BACKOFF_MS = 5_000;
/** Consecutive failed passes before the one-shot recovery stands down and
 * waits for a natural trigger (bounded, never a spin). */
const MAX_CONSECUTIVE_PASS_FAILURES = 3;
/** After a budget wake refusal (reclaim exhaustion), do not re-register
 * demand for this window; natural triggers still admit directly. */
const WAKE_REFUSAL_WINDOW_MS = 60_000;
/** Consecutive admission-finalization failures before the backoff stands
 * down for a natural trigger (bounded, never a tight loop). */
const MAX_CONSECUTIVE_FINALIZE_FAILURES = 3;

/** Reconsideration triggers are EXTERNAL facts — exactly the inputs the
 * evaluator reads. New accepted work (pipeline.enqueued), a deliberate
 * owner hold release (pipeline.hold-cleared), every job.* transition
 * (status, delivery, worker start) and a Nefario verdict or push-back (the
 * facts that can lift a briefing-review deferral) can change eligibility.
 * The consumer's own bookkeeping (claim/defer/state/…) and transitive
 * notification events carry no new information — re-triggering on them
 * would spin bounded admission retries back-to-back through an outage. */
function isExternalTrigger(kind: string): boolean {
  return (
    kind.startsWith('job.') ||
    kind === 'pipeline.enqueued' ||
    kind === 'pipeline.hold-cleared' ||
    kind === 'briefing.review-verdict' ||
    kind === 'briefing.review-pushback'
  );
}

/** The durable gate deferral: `<code>: <detail>`, bounded like a hold reason. */
function deferralReason(gate: Extract<BriefingReviewGateResult, { admitted: false }>): string {
  return `${gate.error.code}: ${gate.error.message}`.slice(0, 1000);
}

/** The refusal code at the head of a stored deferral (see `deferralReason`). */
function deferralCode(deferReason: string): string {
  const separator = deferReason.indexOf(':');
  return separator === -1 ? deferReason : deferReason.slice(0, separator);
}

export class PipelineService {
  private readonly opts: PipelineServiceOptions;
  private readonly log: Log;
  private readonly maxAdmissionFailures: number;
  private readonly retryBackoffMs: number;
  private running = false;
  private pending = false;
  /** Open `atomically` calls: a pass waits until the last one closes. */
  private holding = 0;
  /** A pass asked for while `holding`: run after a commit, dropped after a
   * rollback. */
  private heldRequest = false;
  private disposed = false;
  private unsubscribeBus: (() => void) | null = null;
  private readonly idleResolvers: Array<() => void> = [];
  /** One-shot bounded recovery arming (D4): a failed pass or a requeued
   * admission attempt retries after a backoff when no natural trigger
   * arrives first. Any natural trigger clears it — this is error
   * recovery, never a polling daemon. */
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private consecutivePassFailures = 0;
  /** Demand registration with the shared budget (D1): a queued acquire
   * held ONLY while eligible work is capacity-blocked, released the
   * instant it grants. `wakeRefusedUntil` bounds re-arming after the
   * budget surfaces a reclaim exhaustion. */
  private wakeAbort: AbortController | null = null;
  private wakePending = false;
  private wakeRefusedUntil = 0;
  /** Entries with a live in-flight dispatch claim (this process). An
   * `admitting` row NOT in this set is recovery debt a live pass must
   * reconcile — never invisible until a restart (Perkins r1 blocker 3). */
  private readonly inFlightAdmissions = new Set<string>();
  /** Consecutive admission-finalization failures: after three, the
   * backoff stands down and waits for a natural trigger (bounded, never
   * a tight loop — Perkins r1 blocker 4). */
  private consecutiveFinalizeFailures = 0;

  constructor(opts: PipelineServiceOptions) {
    this.opts = opts;
    this.log = opts.log ?? (() => {});
    this.maxAdmissionFailures = opts.maxAdmissionFailures ?? DEFAULT_MAX_ADMISSION_FAILURES;
    this.retryBackoffMs = opts.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
    if (!Number.isSafeInteger(this.maxAdmissionFailures) || this.maxAdmissionFailures < 1) {
      throw new Error(`pipeline maxAdmissionFailures must be a positive safe integer, got ${String(this.maxAdmissionFailures)}`);
    }
    if (!Number.isSafeInteger(this.retryBackoffMs) || this.retryBackoffMs < 1) {
      throw new Error(`pipeline retryBackoffMs must be a positive safe integer, got ${String(this.retryBackoffMs)}`);
    }
    // External facts only (see isExternalTrigger): delivery is
    // synchronous and coalesced by schedule(); self-caused and transitive
    // noise is filtered — no timer, no poller, no self-spin.
    this.unsubscribeBus =
      opts.bus?.subscribe((event) => {
        if (!isExternalTrigger(event.kind)) return;
        this.schedule();
      }) ?? null;
  }

  /** Accept an approved briefing; the durable row exists before this
   * returns and a replay never duplicates work. A replay returns the
   * ACCEPTANCE receipt (the frozen matrix: "the same receipt except
   * `duplicate: true`") — live state is the readback endpoint's job, never
   * a mutated receipt. */
  enqueue(input: PipelineEnqueueInput, internal: { readonly recordedApproval?: true } = {}): PipelineEnqueueReceipt {
    // The door judges an entry id not accepted yet; an id already accepted
    // is not judged again, so its replay or changed body gets the ledger's
    // answer. `recordedApproval` is intake's replay of an approval it has
    // recorded (the HTTP route never sets it): that record is frozen, so
    // the door does not judge its entries at all; admission re-checks each
    // one and fails it loudly if dispatch refuses it.
    if (internal.recordedApproval !== true && this.opts.ledger.getPipelineEntry(input.id) === null) this.admitProfile(input);
    const { record, created } = this.opts.ledger.enqueuePipelineEntry(input);
    // With the bus wired, the durable pipeline.enqueued event IS the
    // trigger (it fired inside the transaction above); a second explicit
    // schedule would disarm a retry an armed pass is already spacing.
    // Without a bus, enqueue self-triggers.
    if (created && this.unsubscribeBus === null) this.schedule();
    return {
      entryId: record.id,
      requestId: record.requestId,
      state: created ? record.state : 'waiting',
      priority: record.priority,
      enqueueSeq: record.enqueueSeq,
      queuedAt: record.queuedAt,
      held: created ? record.holdReason !== null : (input.holdReason ?? null) !== null,
      profile: record.profile,
      duplicate: !created,
    };
  }

  /** #799: refuse at the door what dispatch would refuse at admission, with
   * the same words: a profile on a software repository, an unknown profile,
   * a request and briefing naming different ones, and a game-repository
   * entry that names none (an entry is top-level: no parent, no fallback).
   * Admission still re-checks, as config may change meanwhile. */
  checkEnqueue(input: PipelineEnqueueInput): void {
    this.admitProfile(input);
  }

  private admitProfile(input: PipelineEnqueueInput): void {
    const repo = input.repoPath.split('/').filter(Boolean).pop() ?? input.repoPath;
    const named = namedDispatchProfile(input.id, input.profile, input.briefing);
    const port = this.opts.taskProfiles;
    if (port === undefined || !port.isGameRepo(repo)) {
      if (named !== null) throw profileOutsideGameRepoError(input.id, repo, named);
      return;
    }
    if (named !== null) {
      port.resolve(named);
      return;
    }
    unnamedGameProfile({
      jobId: input.id, repo, deliverable: undefined, parentJobId: undefined,
      parentAssignment: () => null, fallbackProfile: undefined, nameable: port.nameable,
    });
  }

  entry(id: string): PipelineEntryRecord | null {
    return this.opts.ledger.getPipelineEntry(id);
  }

  /** What a reconsider pass makes of each entry now, without writing:
   * `ready` (nothing it waits on is left; it starts once a minion is
   * free), `waiting` (on another entry, a hold or a gate), or its own state
   * once it is past those. An unknown id is left out. It reads what the
   * pass would weigh for these entries, not the whole queue (#693: a Plan
   * page approval assesses inside its write). */
  assess(ids: readonly string[]): ReadonlyMap<string, PipelineState> {
    const entries = this.weighedFor(ids);
    const ctx = this.evalContext(entries);
    const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
    return new Map(ids.flatMap((id): [string, PipelineState][] => {
      const entry = byId.get(id);
      if (entry === undefined) return [];
      if (entry.state !== 'waiting' && entry.state !== 'ready') return [[id, entry.state]];
      return [[id, evaluatePipelineEntry(entry, ctx).state === 'waiting' ? 'waiting' : 'ready']];
    }));
  }

  /** Server-computed board projection (admitted/cancelled excluded;
   * waiting/ready/admitting/failed with exact reasons). */
  view(): PipelineBoardView {
    return this.opts.ledger.pipelineBoardView(this.opts.capacity());
  }

  /** Attach the correction the entry's admission will carry (#640). It
   * changes no eligibility, so it schedules no pass. */
  attachCorrection(id: string, correction: DispatchCorrection, caller: PipelineCaller = {}): PipelineEntryRecord {
    return this.opts.ledger.attachPipelineCorrection({ id, correction, by: caller.by ?? null });
  }

  correctionHistory(id: string) {
    return this.opts.ledger.pipelineCorrectionHistory(id);
  }

  /** This operation preserves the hold and eligibility: no pass is scheduled. */
  supersedeCorrection(input: {
    readonly id: string;
    readonly expectedCorrectionVersion: string;
    readonly expectedHoldWitness: string;
    readonly correction: DispatchCorrection;
    readonly by: string;
  }): PipelineEntryRecord {
    return this.opts.ledger.supersedePipelineCorrection(input);
  }

  hold(id: string, reason: string, caller: PipelineCaller = {}): PipelineEntryRecord {
    const record = this.opts.ledger.holdPipelineEntry({ id, reason, by: caller.by ?? null });
    this.schedule();
    return record;
  }

  clearHold(id: string, reason: string | null, caller: PipelineCaller = {}): PipelineEntryRecord {
    const record = this.opts.ledger.clearPipelineHold({ id, reason, by: caller.by ?? null });
    this.schedule();
    return record;
  }

  cancel(id: string, reason: string, caller: PipelineCaller = {}): PipelineEntryRecord {
    const record = this.opts.ledger.cancelPipelineEntry({ id, reason, by: caller.by ?? null });
    this.schedule();
    return record;
  }

  /** Runtime tap: a disposed worker releases a resident permit, which is
   * exactly the event that can unblock a capacity-waiting entry. */
  noteRuntimeEvent(envelope: AgentEventEnvelope): void {
    if (envelope.phase === 'disposed' || envelope.phase === 'spawned') this.schedule();
  }

  /** Boot reconciliation: an `admitting` claim from a previous process
   * either finds its job (adopt, no duplicate dispatch) or returns the
   * entry to waiting with the accepted brief intact. */
  reconcileAtBoot(): PipelineReconcileReport {
    let examined = 0;
    let adopted = 0;
    let requeued = 0;
    for (const entry of this.opts.ledger.listPipelineEntries({ states: ['admitting'] })) {
      // Re-read the LIVE row: recovering an earlier claim can synchronously
      // start a live pass (bus) that claims and begins dispatching a later
      // one — a stale snapshot must never acquire false recovery debt
      // (Perkins r3 blocker 2).
      const current = this.opts.ledger.getPipelineEntry(entry.id);
      if (current === null || current.state !== 'admitting' || this.inFlightAdmissions.has(current.id)) continue;
      examined += 1;
      if (this.reconcileClaim(current) === 'adopted') adopted += 1;
      else requeued += 1;
    }
    this.schedule();
    return { examined, adopted, requeued };
  }

  /** Whether a committed job carries THIS entry's accepted identity. */
  private adoptionMatches(entry: PipelineEntryRecord, job: { readonly briefing: string | null; readonly repo: string }): boolean {
    return job.briefing === entry.briefing && job.repo === entry.repo &&
      this.opts.ledger.pipelineProtectedAdmissionMatches(entry.id, entry.id);
  }

  /** Make the interrupted-startup recovery obligation DURABLE before an
   * adopted job may leave claim recovery (Perkins r3 blocker 3): block it
   * with a durable note and post ONE machine-attention card. Returns false
   * when the obligation could not be recorded — the claim must then be
   * kept and retried, never silently adopted. Returns true when no
   * obligation is needed (worker started, terminal, or already blocked). */
  private surfaceInterruptedStartup(
    entry: PipelineEntryRecord,
    job: { readonly status: JobStatus; readonly briefing: string | null; readonly repo: string },
  ): boolean {
    if (this.opts.ledger.jobHasWorkerStart(entry.id)) return true;
    if (isJobTerminal(job.status) || job.status === 'blocked') return true;
    try {
      this.opts.ledger.setJobStatus(entry.id, 'blocked');
      this.opts.ledger.noteJob(
        entry.id,
        'pipeline recovery: the job was committed but no worker ever started — resolve the interrupted startup and re-arm',
      );
    } catch (error) {
      this.log('error', 'pipeline interrupted-startup surfacing failed — claim kept for retry', {
        entry: entry.id,
        error: String(error),
      });
      return false;
    }
    try {
      this.opts.notifications?.post({
        kind: 'pipeline.adopted-without-worker',
        routing: 'action-required',
        severity: 'error',
        title: `Interrupted admission: ${entry.title}`.slice(0, 200),
        detail:
          `${entry.id} — the job was committed before any minion started; it is blocked for recovery (never re-dispatched)`.slice(
            0,
            1000,
          ),
      });
    } catch (error) {
      this.log('error', 'pipeline interrupted-startup card failed to post', {
        entry: entry.id,
        error: String(error),
      });
    }
    return true;
  }

  /** Shared claim reconciliation (boot AND live recovery — Perkins r1
   * blocker 3): a claim whose dispatch is NOT in flight is recovery
   * debt. A committed matching job is NEVER re-dispatched; a job that
   * was committed but never started a worker is surfaced through the
   * existing blocked-obligation vocabulary (blocked status + durable
   * note + one machine card) before adoption (Perkins r2 blocker 5).
   * An unadvanced recovery returns 'failed' so the caller can arm the
   * bounded retry (Perkins r2 blocker 4). */
  private reconcileClaim(entry: PipelineEntryRecord): 'adopted' | 'requeued' | 'failed' {
    const job = this.opts.ledger.getJobWithBriefing(entry.id);
    if (job !== null && this.adoptionMatches(entry, job)) {
      // The interrupted-startup obligation must be DURABLE before the
      // entry leaves recovery; a failed write keeps the claim for a retry
      // (Perkins r3 blocker 3).
      if (!this.surfaceInterruptedStartup(entry, job)) return 'failed';
      return this.finalizeAdmission(entry) ? 'adopted' : 'failed';
    }
    if (job !== null && this.opts.ledger.hasPipelineCorrectionSupersession(entry.id)) {
      // An unproven same-id job must not be adopted or retried as new work.
      // Keep its claim as recovery debt; never repair an already-sent prompt.
      this.consecutiveFinalizeFailures += 1;
      this.log('error', 'protected pipeline admission has an unproven job — claim kept', { entry: entry.id });
      return 'failed';
    }
    try {
      this.opts.ledger.releasePipelineClaim({
        id: entry.id,
        reason: 'admission recovery: no committed job for the claim',
        outcome: 'reconciled',
        note: 'reconciled before any admission evidence existed — the accepted brief is intact and will be reconsidered',
      });
      return 'requeued';
    } catch (error) {
      // Counted on the SAME bounded ladder as finalization failures: a
      // persistently failing release must stand down, not retry forever
      // (Perkins r3 warning).
      this.consecutiveFinalizeFailures += 1;
      this.log('error', 'pipeline claim reconciliation failed — bounded retry owns it', {
        entry: entry.id,
        error: String(error),
        consecutive_failures: this.consecutiveFinalizeFailures,
      });
      return 'failed';
    }
  }

  /** Coalesced trigger; safe to call from any event. A natural trigger
   * supersedes any armed backoff retry (the retry exists only for the
   * case where NO trigger arrives). */
  schedule(): void {
    if (this.disposed) return;
    if (this.holding > 0) {
      this.heldRequest = true;
      return;
    }
    this.disarmRetry();
    this.pending = true;
    if (!this.running) void this.run();
  }

  /** Run `write` as one ledger transaction with no pass inside it (#693:
   * the Plan page's approval cancels, queues and records together). A pass
   * it asks for runs once it has committed, and not at all after a
   * rollback; its events reach listeners only after the commit. */
  atomically<T>(write: () => T): T {
    this.holding += 1;
    let committed = false;
    try {
      const result = this.opts.ledger.atomically(write);
      committed = true;
      return result;
    } finally {
      this.holding -= 1;
      if (this.holding === 0) {
        const requested = this.heldRequest;
        this.heldRequest = false;
        if (requested && committed) this.schedule();
      }
    }
  }

  /** Test/ops seam: resolves when no reconsider pass is in flight. */
  whenIdle(): Promise<void> {
    if ((!this.running && !this.pending) || this.disposed) return Promise.resolve();
    return new Promise((resolve) => this.idleResolvers.push(resolve));
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribeBus?.();
    this.unsubscribeBus = null;
    this.disarmRetry();
    this.disarmWake();
    this.settleIdle();
  }

  private settleIdle(): void {
    if ((this.running || this.pending) && !this.disposed) return;
    for (const resolve of this.idleResolvers.splice(0)) resolve();
  }

  private async run(): Promise<void> {
    this.running = true;
    try {
      while (this.pending && !this.disposed) {
        this.pending = false;
        await this.reconsiderOnce();
      }
      // Only a FULLY successful pass resets the failure ladder (Perkins r2
      // warning): an early successful section followed by a claim/scan
      // failure must still count toward the bounded stand-down.
      this.consecutivePassFailures = 0;
    } catch (error) {
      // A pass failure is loud and bounded: the durable queue keeps the
      // truth, a one-shot backoff retry owns recovery when no natural
      // trigger arrives, and after three consecutive failed passes the
      // consumer stands down for a natural trigger (never spins). A
      // claim left admitting by the failure is recovered by the next
      // pass's stale-claim reconciliation (or boot).
      this.consecutivePassFailures += 1;
      this.log('error', 'pipeline reconsider pass failed', {
        error: String(error),
        consecutive_failures: this.consecutivePassFailures,
      });
      if (this.consecutivePassFailures <= MAX_CONSECUTIVE_PASS_FAILURES) this.armRetry();
    } finally {
      this.running = false;
      if (this.pending && !this.disposed) {
        void this.run();
      } else {
        this.settleIdle();
      }
    }
  }

  /** What evaluating `ids` weighs: those entries and every entry their
   * prerequisites reach, read by id; and, when one of them has an exclusive
   * scope, every entry that holds one now (`listPipelineScopeHolders`: an
   * admitting claim, or an admitted entry whose job has not ended).
   * Entries nothing here reaches cannot change the evaluation, so they are
   * not read. */
  private weighedFor(ids: readonly string[]): readonly PipelineEntryRecord[] {
    const ledger = this.opts.ledger;
    const found = new Map<string, PipelineEntryRecord>();
    const seen = new Set<string>();
    const next = [...ids];
    while (next.length > 0) {
      const id = next.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = ledger.getPipelineEntry(id);
      if (entry === null) continue;
      found.set(id, entry);
      if (weighsPrerequisites(entry)) next.push(...entry.prerequisites.map((prerequisite) => prerequisite.id));
    }
    this.includeScopeHolders(found);
    return [...found.values()].sort((left, right) => left.enqueueSeq - right.enqueueSeq);
  }

  /** What a reconsider pass weighs: every live entry (waiting, ready,
   * admitting), every entry their prerequisites reach by id, and every
   * current exclusive-scope holder when a live entry has a scope. Finished
   * queue history cannot change any of those decisions, so the pass never
   * reads it (#727). */
  private liveWeighed(): { readonly live: readonly PipelineEntryRecord[]; readonly entries: readonly PipelineEntryRecord[] } {
    const live = this.opts.ledger.listPipelineEntries({ states: ['waiting', 'ready', 'admitting'] });
    const found = new Map<string, PipelineEntryRecord>(live.map((entry) => [entry.id, entry] as const));
    const seen = new Set<string>();
    const next: string[] = [];
    for (const entry of live) {
      for (const prerequisite of entry.prerequisites) {
        if (!found.has(prerequisite.id)) next.push(prerequisite.id);
      }
    }
    while (next.length > 0) {
      const id = next.pop()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const entry = this.opts.ledger.getPipelineEntry(id);
      if (entry === null) continue;
      if (!found.has(id)) found.set(id, entry);
      if (!weighsPrerequisites(entry)) continue;
      for (const prerequisite of entry.prerequisites) {
        if (!found.has(prerequisite.id)) next.push(prerequisite.id);
      }
    }
    this.includeScopeHolders(found);
    // Durable enqueue order is the full queue's order: when two entries hold
    // the same scope the first one named is the one the owner sees.
    return { live, entries: [...found.values()].sort((left, right) => left.enqueueSeq - right.enqueueSeq) };
  }

  /** Add every current exclusive-scope holder when a weighed entry has a
   * scope: admitting claims and admitted entries whose jobs are live. */
  private includeScopeHolders(found: Map<string, PipelineEntryRecord>): void {
    if (![...found.values()].some((entry) => entry.exclusiveScopes.length > 0)) return;
    for (const holder of this.opts.ledger.listPipelineScopeHolders()) {
      if (!found.has(holder.id)) found.set(holder.id, holder);
    }
  }

  private evalContext(entries: readonly PipelineEntryRecord[]): PipelineEvaluationContext {
    return {
      entries,
      jobStatusOf: (jobId) => this.opts.ledger.getJob(jobId)?.status ?? null,
      jobDeliveredOf: (jobId) => this.opts.ledger.latestCandidateDelivery(jobId) !== null,
      jobStartedOf: (jobId) => this.opts.ledger.jobHasWorkerStart(jobId),
      capacity: this.opts.capacity(),
    };
  }

  /** One bounded pass: normalize waiting/ready honestly, then admit
   * eligible entries in the approved order while the SHARED budget has
   * room. Every step re-reads durable state (a claim changes scope
   * holders), so no stale context can double-admit a scope. */
  private async reconsiderOnce(): Promise<void> {
    // A gate deferral is cleared by the FACT that admitted it (a verdict, a
    // push-back, a config flip), never by a timer and never by another
    // entry's admission. Re-check every deferred entry before normalization
    // and the pick: admitted → clear (the normal pick then dispatches with
    // provenance); a changed refusal code → refresh; unchanged → write
    // nothing, so an idle deferred queue appends no events per pass.
    this.reEvaluateDeferrals();
    const before = this.liveWeighed();
    const beforeCtx = this.evalContext(before.entries);
    for (const entry of before.live) {
      if (entry.state !== 'waiting' && entry.state !== 'ready') continue;
      const evaluation = evaluatePipelineEntry(entry, beforeCtx);
      const target = evaluation.state === 'waiting' ? 'waiting' : 'ready';
      if (entry.state !== target) {
        this.opts.ledger.setPipelineEntryState({ id: entry.id, state: target, reason: evaluation.reason });
      }
    }
    // Live recovery debt (Perkins r1/r2 blockers 3-4): an admitting claim
    // with no in-flight dispatch in THIS process is reconciled by every
    // pass — a transient claim-release/mark failure must not need a
    // restart, and an unadvanced recovery (both writes failing) arms the
    // bounded retry instead of stranding silently.
    let recoveryFailed = false;
    for (const entry of before.live) {
      if (entry.state !== 'admitting' || this.inFlightAdmissions.has(entry.id)) continue;
      if (this.reconcileClaim(entry) === 'failed') recoveryFailed = true;
    }
    if (recoveryFailed) this.armRetry();
    for (;;) {
      if (this.disposed) return;
      const entries = this.liveWeighed().entries;
      const ctx = this.evalContext(entries);
      const next = entries
        .filter((entry) => entry.state === 'waiting' || entry.state === 'ready')
        .sort(pipelineOrder)
        .find((entry) => pipelineBlockingReason(entry, ctx) === null);
      if (next === undefined) {
        this.disarmWake();
        return;
      }
      const capacity = this.opts.capacity();
      if (capacity.available < 1 || capacity.queued > 0) {
        // Eligible work exists but the shared budget is busy: register
        // the queue's demand with the budget itself so its demand-driven
        // idle-minion reclaim can serve approved work (D1).
        this.armWake(next.id);
        return;
      }
      this.disarmWake();
      const protectedToken = randomUUID();
      const claimed = this.opts.ledger.claimPipelineEntry({ id: next.id, holder: ADMISSION_HOLDER, protectedToken });
      if (claimed === null) continue; // raced; re-read and pick the next entry
      const outcome = await this.admit(claimed, protectedToken);
      // A requeued attempt (or a failed finalization — Perkins r1
      // blocker 4) never retries inside the same pass: the bounded
      // backoff (or any natural trigger) spaces the next attempt
      // instead of burning every attempt on one outage.
      if (outcome === 'requeued') {
        this.armRetry();
        return;
      }
      // A gate deferral is NOT a failed attempt and is never polled: the
      // verdict/push-back that can lift it is an external trigger. Carry on
      // with the next eligible entry; this one now carries a blocking reason.
      if (outcome === 'deferred') continue;
    }
  }

  /** Re-check every durable gate deferral against the live review record. */
  private reEvaluateDeferrals(): void {
    for (const entry of this.opts.ledger.listPipelineEntries({ states: ['waiting', 'ready'] })) {
      const stored = entry.deferReason;
      if (stored === null) continue;
      if (this.opts.briefingReview === undefined) {
        throw new Error(
          `pipeline entry "${entry.id}" carries a briefing-review deferral but no gate is wired — ` +
            'construct BriefingReviewService and pass it to PipelineService before the queue runs',
        );
      }
      const gate = this.evaluateGate(entry);
      if (gate === null || gate.admitted) {
        this.opts.ledger.clearPipelineDeferReason({ id: entry.id });
        continue;
      }
      if (deferralCode(stored) !== gate.error.code) {
        this.opts.ledger.refreshPipelineDeferReason({ id: entry.id, reason: deferralReason(gate) });
      }
    }
  }

  private evaluateGate(entry: PipelineEntryRecord): BriefingReviewGateResult | null {
    return (
      this.opts.briefingReview?.evaluateDispatch({
        jobId: entry.id,
        repoPath: entry.repoPath,
        title: entry.title,
        briefing: entry.briefing,
        requested: undefined,
      }) ?? null
    );
  }

  private async admit(
    entry: PipelineEntryRecord,
    protectedToken: string,
  ): Promise<'admitted' | 'adopted' | 'requeued' | 'failed' | 'deferred'> {
    this.inFlightAdmissions.add(entry.id);
    try {
      // The gate decision runs BEFORE and OUTSIDE the dispatch try: nothing
      // has been created yet, a refusal is a wait (never a failure count),
      // and a gate read failure is a pass failure under the bounded backoff.
      const gate = this.evaluateGate(entry);
      if (gate !== null && !gate.admitted) {
        this.opts.ledger.releasePipelineClaim({
          id: entry.id,
          reason: gate.error.message,
          outcome: 'deferred',
          deferReason: deferralReason(gate),
        });
        return 'deferred';
      }
      const provenance = gate?.provenance ?? undefined;
      let settled: Promise<unknown>;
      try {
        const outcome = await this.opts.dispatch.dispatch({
          jobId: entry.id,
          repoPath: entry.repoPath,
          title: entry.title,
          briefing: entry.briefing,
          ...(provenance === undefined ? {} : { briefingReview: provenance }),
          ...(entry.correction === null ? {} : {
            correction: { body: entry.correction.body, supersedes: entry.correction.supersedes, approval: entry.correction.approval },
          }),
          ...(this.opts.ledger.hasPipelineCorrectionSupersession(entry.id)
            ? { pipelineAdmission: { token: protectedToken } }
            : {}),
          ...(entry.profile === null ? {} : { profile: entry.profile }),
          ...(entry.profile === null && profileFromBriefing(entry.briefing) === null ? { acceptedWithoutProfile: true as const } : {}),
        });
        settled = outcome.settled;
        // Observe the background settlement IMMEDIATELY (Perkins r2
        // blocker 3): dispatch returns before bookkeeping runs, and the
        // production unhandled-rejection handler exits the service — a
        // rejection must never depend on the finalization outcome.
        void settled
          .catch(() => {
            /* the job lifecycle recorded the outcome; nothing to duplicate */
          })
          .finally(() => this.schedule());
      } catch (error) {
        const detail = `admission failed: ${String(error).slice(0, 300)}`;
        const job = this.opts.ledger.getJobWithBriefing(entry.id);
        if (job !== null && this.adoptionMatches(entry, job)) {
          // Dispatch committed the job row before failing; its lifecycle
          // owns the failure (blocked + note). Adopt — never re-dispatch.
          // The interrupted-startup obligation must be durable first
          // (Perkins r3 blocker 3) and a failed finalization is bounded
          // recovery debt, never a silent success.
          if (!this.surfaceInterruptedStartup(entry, job)) return 'requeued';
          if (!this.finalizeAdmission(entry)) return 'requeued';
          this.log('warn', 'pipeline entry adopted its pre-existing job after a dispatch failure', {
            entry: entry.id,
            error: detail,
          });
          return 'adopted';
        }
        if (job !== null && this.opts.ledger.hasPipelineCorrectionSupersession(entry.id)) {
          this.consecutiveFinalizeFailures += 1;
          this.log('error', 'protected pipeline admission has an unproven job — claim kept', { entry: entry.id });
          return 'requeued';
        }
        const failures = entry.failureCount + 1;
        if (failures >= this.maxAdmissionFailures) {
          this.opts.ledger.releasePipelineClaim({ id: entry.id, reason: detail, outcome: 'failed' });
          this.notifyAdmissionFailed(entry, detail);
          return 'failed';
        }
        this.opts.ledger.releasePipelineClaim({
          id: entry.id,
          reason: detail,
          outcome: 'requeue',
          note: `attempt ${failures}/${this.maxAdmissionFailures} failed before any job existed`,
        });
        return 'requeued';
      }
      if (!this.finalizeAdmission(entry)) return 'requeued';
      return 'admitted';
    } finally {
      this.inFlightAdmissions.delete(entry.id);
    }
  }

  /** One-shot bounded backoff arming (D3/D4): fires a single reconsider
   * pass after `retryBackoffMs` unless a natural trigger (enqueue, bus or
   * capacity event) arrives first — any of those clears the timer. Never
   * periodic: recovery, not polling. */
  private armRetry(): void {
    if (this.disposed || this.retryTimer !== null) return;
    if (this.consecutiveFinalizeFailures > MAX_CONSECUTIVE_FINALIZE_FAILURES) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.schedule();
    }, this.retryBackoffMs);
  }

  private disarmRetry(): void {
    if (this.retryTimer === null) return;
    clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  /** Register the queue's demand with the shared resident budget (D1):
   * ONE queued acquire stays open while eligible work is capacity-
   * blocked, so the budget's demand-driven idle-minion reclaim works for
   * approved pipeline work exactly as it does for every other admission.
   * The permit is released the instant it grants — admission re-reads the
   * budget afresh; nothing is held, bypassed or double-counted. */
  private armWake(entryId: string): void {
    if (this.disposed || this.opts.budget === undefined) return;
    if (this.wakePending || this.wakeAbort !== null) return;
    if (Date.now() < this.wakeRefusedUntil) return;
    const abort = new AbortController();
    this.wakeAbort = abort;
    this.wakePending = true;
    this.opts.budget
      .acquire(abort.signal)
      .then((release) => {
        release(); // wake-up only — the pass re-reads the budget itself
        if (this.wakeAbort === abort) {
          this.wakeAbort = null;
          this.wakePending = false;
        }
        this.schedule();
      })
      .catch((error: unknown) => {
        if (this.wakeAbort === abort) {
          this.wakeAbort = null;
          this.wakePending = false;
        }
        // An INTENTIONAL disarm (eligibility changed — e.g. the last
        // eligible entry was held) cancels its own acquire: that is not
        // capacity feedback and must never open the refusal window
        // (Perkins r1 blocker 5); nor may a stale wake.
        if (abort.signal.aborted) return;
        // The budget surfaced a real decision (reclaim exhaustion): loud,
        // never a spin — re-arming waits out the refusal window; the next
        // natural trigger can still admit the entry directly.
        this.wakeRefusedUntil = Date.now() + WAKE_REFUSAL_WINDOW_MS;
        this.log('error', 'pipeline budget wake refused — capacity stays blocked', {
          entry: entryId,
          error: String(error),
        });
      });
  }

  private disarmWake(): void {
    const abort = this.wakeAbort;
    if (abort === null) return;
    this.wakeAbort = null;
    this.wakePending = false;
    abort.abort();
  }

  /** Bookkeeping-safe admission: a ledger failure after the dispatch side
   * effect must never leave a permanently admitting claim. When a
   * committed matching job exists (dispatch succeeded or adopted), the
   * claim is KEPT as admitting recovery debt — the row holds its
   * exclusive scopes while its worker is live, and live/boot recovery
   * retries the binding (Perkins r2 blocker 2). Only a claim with NO job
   * is returned to waiting. The failure is PROPAGATED (Perkins r1
   * blocker 4): the caller ends the pass and the bounded backoff owns
   * the retry — after three consecutive finalization failures the
   * backoff stands down for a natural trigger (never a tight loop). */
  private finalizeAdmission(entry: PipelineEntryRecord): boolean {
    try {
      this.opts.ledger.markPipelineAdmitted({ id: entry.id, jobId: entry.id });
      this.consecutiveFinalizeFailures = 0;
      return true;
    } catch (error) {
      this.consecutiveFinalizeFailures += 1;
      this.log('error', 'pipeline admission bookkeeping failed — recovery owns the retry', {
        entry: entry.id,
        error: String(error),
        consecutive_failures: this.consecutiveFinalizeFailures,
      });
      let jobExists = false;
      try {
        jobExists = this.opts.ledger.getJob(entry.id) !== null;
      } catch {
        jobExists = true; // unreadable job state: hold the claim, never orphan live work
      }
      if (!jobExists) {
        try {
          this.opts.ledger.releasePipelineClaim({
            id: entry.id,
            reason: `admission bookkeeping failed: ${String(error).slice(0, 300)}`,
            outcome: 'reconciled',
            note: 'reconciled by the live pass; a retry adopts the existing job rather than duplicating it',
          });
        } catch {
          // The ledger itself is failing; the next pass's stale-claim
          // reconciliation (and boot reconciliation) own the claim.
        }
      }
      return false;
    }
  }

  private notifyAdmissionFailed(entry: PipelineEntryRecord, reason: string): void {
    try {
      this.opts.notifications?.post({
        kind: 'pipeline.admission-failed',
        routing: 'action-required',
        severity: 'error',
        title: `Pipeline admission failed: ${entry.title}`.slice(0, 200),
        detail: `${entry.id} — ${reason}`.slice(0, 1000),
      });
    } catch (error) {
      this.log('error', 'pipeline admission-failure card failed to post', {
        entry: entry.id,
        error: String(error),
      });
    }
  }
}
