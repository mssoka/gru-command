import type { BusEvent } from '../events/bus.js';
import type { LedgerApi } from '../ledger/api.js';
import { RecordNotFound, type AgentRecord } from '../ledger/api.js';
import type { LogLevel } from '../logger.js';
import { jobStopUnprovenKind } from '../notifications/attention.js';
import type { NotificationCenter } from '../notifications/center.js';
import { adapterCessationEvidence, type AgentHandle } from '../runtime/types.js';
import type { ChildWorkerService } from './child-workers.js';
import type { WaveRunner } from './perkins.js';

/** How long a stop pass waits for the job's in-flight admissions to be
 * released once their workers are disposed (#810): the disposed turn's owner
 * still has to unwind. Inside the shutdown join (`JOB_STOP_JOIN_WAIT_MS`); an
 * admission that outlives it is residue, read again when it is released. */
export const JOB_STOP_ADMISSION_WAIT_MS = 2_000;

/** How often a pass sweeps for workers that reached the runtime while it ran,
 * before it stops and names them as residue. */
const MAX_LATE_SWEEPS = 5;

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/** One target's verdict. `stopped` is only ever recorded on positive
 * cessation evidence; `unproven` preserves the truth when the service
 * cannot prove the producer is gone (issue #455). A pass records `stopped`
 * only when every live target is proven AND at least one target was proven;
 * registry absence is never evidence of cessation (#562). */
export type JobStopTargetState = 'stopped' | 'unproven';

export interface JobStopAgentOutcome {
  readonly agentId: string;
  readonly role: string;
  readonly state: JobStopTargetState;
  readonly detail: string | null;
}

export interface JobStopChildOutcome {
  readonly childId: string;
  readonly state: JobStopTargetState;
  readonly detail: string | null;
}

export interface JobStopReviewOutcome {
  /** `skipped` means no review service is wired AND the ledger records no
   * live round — it is never a claim that review stopped. */
  readonly state: JobStopTargetState | 'skipped';
  readonly roundIds: readonly string[];
  readonly detail: string | null;
}

export interface JobStopOutcome {
  readonly jobId: string;
  /** `stopped` requires EVERY live target to be positively proven stopped
   * AND at least one proven target. Anything less is `unproven` with the
   * exact residue named; an empty target set is never `stopped`. */
  readonly state: JobStopTargetState;
  /** True when the job left the owner hold while this pass was awaited:
   * the physical results are still reported, but the verdict no longer
   * governs the lane and must not read as a current stop. */
  readonly superseded: boolean;
  readonly by: string;
  readonly reason: string;
  readonly agents: readonly JobStopAgentOutcome[];
  readonly children: readonly JobStopChildOutcome[];
  readonly reviews: JobStopReviewOutcome;
  readonly outstanding: readonly string[];
}

/** What a running pass has already read, and whether some of it changed since
 * (the pass is then followed by a fresh one). */
interface PassReads {
  readonly done: Set<ResidueKind>;
  missed: boolean;
}

/** What a pass can name as residue that later settles with a ledger event. */
export type ResidueKind = 'review' | 'verification';

export interface JobStopDeps {
  readonly ledger: Pick<
    LedgerApi,
    | 'getJob'
    | 'listJobs'
    | 'latestJobEvent'
    | 'listJobEventsByKinds'
    | 'listAgents'
    | 'listRounds'
    | 'listChildWorkers'
    | 'listJobAdmissions'
    | 'whenJobAdmissionsSettle'
    | 'hasUnsettledVerificationRun'
    | 'appendCustomEvent'
  >;
  /** The runtime's own live-handle view. A ledger row claiming an open
   * turn is never proof of a handle, and a handle is never proof of a
   * ledger row — both are consulted. */
  readonly handles: { readonly list: () => readonly AgentHandle[] };
  /** Tracked child workers, when the service hosts them. */
  readonly children: Pick<ChildWorkerService, 'cancel'> | null;
  /** The review service, when the service hosts it. */
  readonly reviews: Pick<WaveRunner, 'supersedeReviews'> | null;
  /** Issue #559: stop the job's scheduled verification through the
   * scheduler's per-job seam, and say whether its process group is proven
   * gone. Absent: a run this pass cannot reach stays the residue today's text
   * names, and is never reported stopped. */
  readonly cancelVerification?: (input: {
    readonly jobId: string;
    readonly by: string;
    readonly reason: string;
  }) => Promise<{ readonly state: 'stopped' | 'unproven'; readonly detail?: string | null }>;
  /** Called once for every unproven pass, including boot re-proofs. */
  readonly notifyUnproven?: (outcome: JobStopOutcome) => void;
  /** Called when a later pass proves the stop (or the owner resumed):
   * the producer-side incident is settled, never left ringing. */
  readonly notifyResolved?: (jobId: string) => void;
  /** Called when a pass this service started itself (a re-proof) failed
   * outright: no caller awaits it, so nobody else would tell the owner. */
  readonly notifyFailed?: (jobId: string, error: unknown) => void;
  /** Test seam; {@link JOB_STOP_ADMISSION_WAIT_MS} otherwise. */
  readonly admissionWaitMs?: number;
  readonly log: Log;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The residue an owner must inspect when a stop is not proven. Pure and
 * exported so the owner-facing notice and the durable event cannot drift. */
export function jobStopResidue(outcome: JobStopOutcome): readonly string[] {
  return [
    ...outcome.agents
      .filter((agent) => agent.state === 'unproven')
      .map((agent) => `${agent.agentId}: ${agent.detail ?? 'unproven'}`),
    ...outcome.children
      .filter((child) => child.state === 'unproven')
      .map((child) => `${child.childId}: ${child.detail ?? 'unproven'}`),
    ...(outcome.reviews.state === 'unproven' ? [`review: ${outcome.reviews.detail ?? 'unproven'}`] : []),
    ...outcome.outstanding,
  ];
}

/** The owner-facing notice for an unproven stop. Pure and exported so the
 * incident title/detail can be asserted, and so the residue text an owner
 * reads is the same text the durable event records. */
export function jobStopUnprovenNotice(outcome: JobStopOutcome): { readonly title: string; readonly detail: string } {
  return {
    // Plain language (issue #570): the job id and the residue live in `detail`.
    title: 'A parked job could not be proven stopped',
    detail:
      `Job ${outcome.jobId} is parked by your hold, but the service cannot prove everything it started has stopped: ${jobStopResidue(outcome).join('; ')}. ` +
      'The job stays parked and new verifications, child workers and initial dispatches are refused until the residue settles. ' +
      'Where nothing is running for the lane, resuming or closing the job lifts the hold and settles this notice.',
  };
}

/** The owner-facing notice for a stop pass that failed outright (the
 * `watchParkedJobs` failure path, not an unproven verdict). The title is
 * fixed plain language; the job id and the raw error are evidence and stay
 * in `detail`, where the boundary never reads them. */
export function jobStopFailedNotice(jobId: string, error: unknown): { readonly title: string; readonly detail: string } {
  return {
    title: 'A parked job could not be stopped',
    detail: `Job ${jobId}: the stop pass failed: ${describe(error)}. Live producers may remain; inspect the job before resuming.`,
  };
}

/** The one owner card about a job's stop. It is only ever opened over a hold
 * that still stands: a pass that fails after the owner resumed or closed the
 * job has no hold to report on, and nothing would settle its card (#810). */
export function jobStopIncidents(deps: {
  readonly ledger: Pick<LedgerApi, 'getJob'>;
  readonly notifications: Pick<NotificationCenter, 'openIncident' | 'updateDetail' | 'resolveExactKind'>;
}): {
  readonly open: (jobId: string, notice: { readonly title: string; readonly detail: string }) => void;
  readonly resolve: (jobId: string) => void;
} {
  return {
    open: (jobId, { title, detail }) => {
      if (deps.ledger.getJob(jobId)?.status !== 'parked') return;
      const { record, created } = deps.notifications.openIncident({
        kind: jobStopUnprovenKind(jobId),
        routing: 'needs-owner',
        severity: 'error',
        title,
        detail,
        dedupe: 'active',
      });
      // A re-proof or a re-park reuses the one open owner row; a changed
      // residue refreshes it instead of ringing the bell again.
      if (!created) deps.notifications.updateDetail(record.id, detail, title);
    },
    resolve: (jobId) => {
      deps.notifications.resolveExactKind(jobStopUnprovenKind(jobId), 'job-service-stop');
    },
  };
}

/**
 * Physical producer stop for an explicit owner hold (issue #455).
 *
 * Parking records an administrative hold; this service answers the
 * SEPARATE question a hold cannot: is a live producer actually gone?
 * It disposes every runtime handle bound to the job (regardless of what
 * the durable agent row currently says), cancels tracked child workers,
 * supersedes live reviews, and then reports each target's own evidence.
 * A disposal that returned, a client that exited, or a job row that reads
 * parked are never treated as cessation.
 *
 * The durable `job.execution-stop` event is written twice: `requested`
 * before any effect (so a crash mid-stop leaves honest intent), then the
 * final verdict. A caller may retry; only an in-flight pass is joined.
 *
 * A `stopped` verdict needs every live target proven AND at least one
 * proven target: an empty registry (nothing spawned, nothing left after a
 * restart, everything already disposed) is not evidence of cessation, and
 * a vacuous review confirmation proves nothing (#562).
 */
export class JobExecutionStop {
  private readonly inFlight = new Map<string, Promise<JobStopOutcome>>();
  /** Jobs whose unproven pass is read again once their admissions settle. */
  private readonly awaitingAdmissions = new Set<string>();
  /** What this process's own passes proved about a job's current hold (#810).
   * In memory on purpose: a restart also forgets the admissions a pass left
   * as residue, so after one the earlier proof no longer covers the lane. */
  private readonly holdProofs = new Map<string, { readonly holdSeq: number; readonly proven: boolean; readonly lost: boolean;
    /** Open turns no handle ever answered for: every later pass names them. */
    readonly ghosts: readonly AgentRecord[]; }>();
  /** Per in-flight pass: the settling events it can no longer see itself. */
  private readonly passReads = new Map<string, PassReads>();
  private draining = false;
  private endDrainWait!: () => void;
  private readonly drained = new Promise<void>((resolve) => { this.endDrainWait = resolve; });

  constructor(private readonly deps: JobStopDeps) {}

  stop(input: { readonly jobId: string; readonly by: string; readonly reason: string }): Promise<JobStopOutcome> {
    const running = this.inFlight.get(input.jobId);
    if (running !== undefined) return running;
    const reads: PassReads = { done: new Set(), missed: false };
    this.passReads.set(input.jobId, reads);
    const pass = this.run(input, reads).finally(() => {
      this.inFlight.delete(input.jobId);
      this.passReads.delete(input.jobId);
      if (reads.missed) this.recheckLogged(input.jobId, 'residue the last stop pass named settled while it ran');
    });
    this.inFlight.set(input.jobId, pass);
    return pass;
  }

  /** Work an unproven pass may have named as residue settled (#810): prove a
   * still-parked lane's stop again. While a pass runs, its own cancels settle
   * things too, so only what it has already read counts, and is read again
   * after it. During shutdown nothing starts; the next boot re-proves. */
  residueSettled(jobId: string, kind: ResidueKind): void {
    const reads = this.passReads.get(jobId);
    if (reads !== undefined) {
      if (reads.done.has(kind)) reads.missed = true;
      return;
    }
    this.recheckLogged(jobId, `${kind} work the last stop pass may have named settled`);
  }

  private async recheck(jobId: string, reason: string): Promise<void> {
    if (this.draining) return;
    if (this.deps.ledger.getJob(jobId)?.status !== 'parked') return;
    const latest = this.deps.ledger.latestJobEvent(jobId, 'job.execution-stop');
    if ((latest?.payload as { readonly state?: unknown } | null | undefined)?.state !== 'unproven') return;
    await this.stop({ jobId, by: 'service:residue-settled', reason });
  }

  private recheckLogged(jobId: string, reason: string): void {
    void this.recheck(jobId, reason).catch((error: unknown) => {
      this.deps.log('error', 'job execution stop re-proof failed', { job: jobId, error: describe(error) });
      try {
        this.deps.notifyFailed?.(jobId, error);
      } catch (notifyError) {
        this.deps.log('error', 'job stop: re-proof failure notice failed', { job: jobId, error: describe(notifyError) });
      }
    });
  }

  private recheckOnceAdmissionsSettle(jobId: string): void {
    if (this.awaitingAdmissions.has(jobId)) return;
    this.awaitingAdmissions.add(jobId);
    void this.deps.ledger.whenJobAdmissionsSettle(jobId)
      .then(async () => {
        this.awaitingAdmissions.delete(jobId);
        await this.inFlight.get(jobId)?.catch(() => {}); // its own caller reports a failed pass
        this.recheckLogged(jobId, 'the in-flight producer admission the last stop pass named was released');
      });
  }

  /** Wait, within the bound, for the job's in-flight admissions to be
   * released. Shutdown ends the wait: it joins the pass under its own bound. */
  private async admissionsSettled(jobId: string): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.admissionWaitMs ?? JOB_STOP_ADMISSION_WAIT_MS);
    });
    try {
      await Promise.race([this.deps.ledger.whenJobAdmissionsSettle(jobId), bound, this.drained]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Await every pass started so far (shutdown join). */
  async settled(): Promise<void> {
    this.draining = true;
    this.endDrainWait();
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight.values()]);
    }
  }

  /** Re-prove stops a restart interrupted (`requested`) or could not prove
   * (`unproven`) for lanes that are still parked, and settle an open
   * producer incident for a lane the owner resumed. Returns the pass count. */
  async reconcileOnBoot(): Promise<number> {
    let passes = 0;
    for (const job of this.deps.ledger.listJobs()) {
      const latest = this.deps.ledger.latestJobEvent(job.id, 'job.execution-stop');
      const hasEvent = latest !== null;
      const state = (latest?.payload as { readonly state?: unknown } | null)?.state;
      if (hasEvent && state !== 'requested' && state !== 'unproven') continue;
      if (job.status !== 'parked') {
        // The hold was lifted (or the job moved on): no stop pass will run
        // again, so the open owner incident is settled here. Without any
        // stop event there is nothing to settle — and no write, so boot
        // does not open a transaction for every historical lane.
        if (hasEvent) this.deps.notifyResolved?.(job.id);
        continue;
      }
      passes += 1;
      try {
        await this.stop({
          jobId: job.id,
          by: 'service:boot',
          reason: 're-proving an interrupted or unproven producer stop for a parked lane',
        });
      } catch (error) {
        this.deps.log('error', 'job execution stop boot re-proof failed', {
          job: job.id,
          error: describe(error),
        });
      }
    }
    return passes;
  }

  private async run(input: {
    readonly jobId: string;
    readonly by: string;
    readonly reason: string;
  }, reads: PassReads): Promise<JobStopOutcome> {
    const { ledger, log } = this.deps;
    const job = ledger.getJob(input.jobId);
    if (job === null) throw new RecordNotFound(`job "${input.jobId}" not found`);

    // The hold this pass answers for: `job.status` rows come newest first, so
    // `.find` is the latest park.
    const latestPark = () => ledger
      .listJobEventsByKinds(input.jobId, ['job.status'])
      .find((event) => (event.payload as { readonly to?: unknown } | null)?.to === 'parked');
    const parkedAt = latestPark();

    // Captured before this pass writes its own intent: a lane with no
    // `job.execution-stop` history at all was parked before stop events
    // existed, so an empty registry says nothing about its producers.
    const priorStopEvent = ledger.latestJobEvent(input.jobId, 'job.execution-stop');
    const legacy = priorStopEvent === null;
    const requested = ledger.appendCustomEvent({
      kind: 'job.execution-stop',
      jobId: input.jobId,
      payload: { state: 'requested', by: input.by, reason: input.reason, job_status: job.status },
    });

    const openChildren = ledger.listChildWorkers({ jobId: input.jobId }).filter((child) => child.resultState === null);
    // A tracked child's own agent row is answered by the child cancellation
    // target below; reporting it twice would make a proven stop look unproven.
    const childAgentIds = new Set(openChildren.flatMap((child) => (child.agentId === null ? [] : [child.agentId])));
    // Rows with an open turn when the pass began: one that closes while the
    // pass awaits something else was still never proven stopped by it.
    const openAtStart = ledger.listAgents().filter((agent) =>
      agent.jobId === input.jobId && (agent.state === 'spawning' || agent.state === 'streaming'));
    // One outcome per handle, not per agent id: the registry keeps a handle
    // whose cessation is unknown beside its same-id replacement, and proving
    // one says nothing about the other.
    const agents: JobStopAgentOutcome[] = [];
    const disposed = new Set<AgentHandle>();
    // A live handle is a producer even when its agent row reads idle/error:
    // the row is a projection, the runtime handle is the process.
    const stopLiveHandles = async (): Promise<boolean> => {
      let found = false;
      const jobAgentIds = new Set(ledger.listAgents().filter((agent) => agent.jobId === input.jobId).map((agent) => agent.id));
      for (const handle of this.deps.handles.list()) {
        if (!jobAgentIds.has(handle.id) || disposed.has(handle)) continue;
        disposed.add(handle);
        found = true;
        const { id: agentId, role } = handle;
        try {
          await handle.dispose();
        } catch (error) {
          agents.push({ agentId, role, state: 'unproven', detail: `dispose failed: ${describe(error)}` });
          continue;
        }
        const ceased = adapterCessationEvidence(handle) === 'ceased';
        agents.push({
          agentId,
          role,
          state: ceased ? 'stopped' : 'unproven',
          detail: ceased
            ? null
            : 'disposal returned without the adapter observing cessation of every owned run and child',
        });
      }
      return found;
    };
    await stopLiveHandles();

    const children: JobStopChildOutcome[] = [];
    if (openChildren.length > 0 && this.deps.children === null) {
      for (const child of openChildren) {
        children.push({
          childId: child.id,
          state: 'unproven',
          detail: 'a non-terminal child worker exists but this service hosts no child-worker cancellation',
        });
      }
    } else if (this.deps.children !== null) {
      for (const child of openChildren) {
        try {
          const record = await this.deps.children.cancel(child.id, `${input.reason} (owner hold)`);
          children.push({
            childId: child.id,
            state: record.resultState === null ? 'unproven' : 'stopped',
            detail: record.resultState === null ? 'cancellation did not reach a terminal result' : null,
          });
        } catch (error) {
          children.push({ childId: child.id, state: 'unproven', detail: `cancel failed: ${describe(error)}` });
        }
      }
    }

    let reviews: JobStopReviewOutcome;
    if (this.deps.reviews !== null) {
      try {
        const outcome = await this.deps.reviews.supersedeReviews({
          jobId: input.jobId,
          reason: input.reason,
          by: input.by,
        });
        reviews = {
          state: outcome.confirmed ? 'stopped' : 'unproven',
          roundIds: outcome.roundIds,
          detail: outcome.detail,
        };
      } catch (error) {
        reviews = { state: 'unproven', roundIds: [], detail: `review supersession failed: ${describe(error)}` };
      }
    } else {
      // No review service here: only a ledger with no live round makes
      // `skipped` honest.
      const liveRounds = ledger
        .listRounds(input.jobId)
        .filter((round) => round.status === 'pending' || round.status === 'live');
      reviews = liveRounds.length > 0
        ? {
            state: 'unproven',
            roundIds: liveRounds.map((round) => round.id),
            detail: 'live review round(s) are recorded but this service hosts no review stop',
          }
        : { state: 'skipped', roundIds: [], detail: 'no review service is wired and no live round is recorded' };
    }

    reads.done.add('review');

    // Review evidence proves a stop only when it proves something: a
    // genuine round supersession (already proven terminal by
    // `supersedeReviews`) or the job-level receipt for a fallback gate
    // written after the current hold began. `fence` is therefore the CURRENT
    // HOLD's start — the later of the `job.status` park that opened the hold
    // and the lane's prior stop event — so a receipt written after that park
    // proves review cessation for THIS hold, including one an interrupted
    // pass of this same hold wrote before it died (the boot re-proof honours
    // it: the hold did not change, so neither does the fence). A receipt
    // written before the hold (the writer gate, an accepted material
    // amendment) proves nothing about it and can never prove a stop it has
    // nothing to do with. Only a lane with no park event at all — legacy —
    // falls back to this pass's own `requested` write, the only fence such a
    // lane has. The vacuous `confirmed: true` a lane with no review
    // operation gets back is evidence of nothing, so it can neither prove a
    // stop nor count as a target.
    const fence = parkedAt !== undefined
      ? Math.max(priorStopEvent?.seq ?? 0, parkedAt.seq)
      : (priorStopEvent?.seq ?? requested.seq);
    const reviewProven =
      reviews.state === 'stopped' &&
      (reviews.roundIds.length > 0 ||
        (ledger.latestJobEvent(input.jobId, 'job.review-supersession-confirmed')?.seq ?? 0) > fence);

    // A verification the job holds is the job's producer too (issue #559):
    // stop it, then re-read the predicate — a cancel whose process group is
    // proven gone settles the run, and only that proof drops the residue.
    // An unproven cancel (a live group, a holder this process cannot signal)
    // stays residue with the scheduler's own reason.
    const outstanding: string[] = [];
    let unsettledVerification = ledger.hasUnsettledVerificationRun(input.jobId);
    if (unsettledVerification && this.deps.cancelVerification !== undefined) {
      let verdict: { readonly state: 'stopped' | 'unproven'; readonly detail?: string | null };
      try {
        verdict = await this.deps.cancelVerification({ jobId: input.jobId, by: input.by, reason: input.reason });
      } catch (error) {
        verdict = { state: 'unproven', detail: `the verification cancel failed: ${describe(error)}` };
      }
      unsettledVerification = ledger.hasUnsettledVerificationRun(input.jobId);
      if (verdict.state === 'unproven') {
        // The run settled under a cancel that could not prove it: the
        // residue is already stale, so a fresh pass reads the lane again.
        if (!unsettledVerification) reads.missed = true;
        outstanding.push(verdict.detail ?? 'a scheduled verification is still unproven');
      } else if (unsettledVerification) {
        outstanding.push(
          'a scheduled verification was cancelled, but its run is still recorded as unsettled — it may still run',
        );
      }
    } else if (unsettledVerification) {
      outstanding.push(
        'an unsettled verification run remains — it may finish; this service hosts no per-job verification stop',
      );
    }
    reads.done.add('verification');

    // An admission is a producer between its reservation and its end, and the
    // turn just disposed still holds its own until its owner unwinds: reading
    // it now would report a proven stop as unproven (#810). Wait for that.
    if (ledger.listJobAdmissions(input.jobId).length > 0) await this.admissionsSettled(input.jobId);
    // Then stop any worker that reached the runtime while this pass awaited,
    // while the hold stands. This is the pass's last await: everything below
    // is read in one turn of the event loop.
    let settledHandles = false;
    for (let sweep = 0; sweep < MAX_LATE_SWEEPS && !settledHandles; sweep += 1) {
      if (ledger.getJob(input.jobId)?.status !== 'parked') break;
      settledHandles = !(await stopLiveHandles());
    }
    if (!settledHandles && ledger.getJob(input.jobId)?.status === 'parked') {
      outstanding.push('new workers kept reaching the runtime while the job was being stopped');
    }
    const holdSeq = parkedAt?.seq ?? 0;
    const earlier = this.holdProofs.get(input.jobId);
    const sameHold = earlier !== undefined && earlier.holdSeq === holdSeq ? earlier : undefined;
    // The other direction: the ledger claims an open turn the runtime no
    // longer holds. That is not a proven stop either.
    const openNow = ledger.listAgents().filter((agent) =>
      agent.jobId === input.jobId && (agent.state === 'spawning' || agent.state === 'streaming'));
    const answered = new Set([...childAgentIds, ...agents.map((agent) => agent.agentId)]);
    const ghosts: AgentRecord[] = [];
    for (const agent of [...openAtStart, ...openNow, ...(sameHold?.ghosts ?? [])]) {
      if (answered.has(agent.id)) continue;
      answered.add(agent.id);
      ghosts.push(agent);
      agents.push({
        agentId: agent.id,
        role: agent.role,
        state: 'unproven',
        detail: `ledger records an open ${agent.state} turn but the runtime holds no handle — cessation is unproven (not a claim of stop)`,
      });
    }
    // Resumed and parked again while this pass ran: the new park joined it, but
    // what it read belongs to the hold that ended. A fresh pass answers.
    const reparked = latestPark()?.seq !== parkedAt?.seq;
    if (reparked) {
      reads.missed = true;
      outstanding.push('the job was resumed and parked again while this pass ran — a new pass answers for the new hold');
    }
    // A run requested since the cancel above was never asked to stop.
    if (!unsettledVerification && ledger.hasUnsettledVerificationRun(input.jobId)) {
      unsettledVerification = true;
      reads.missed = true;
      outstanding.push('a verification run was requested while the job was being stopped');
    }
    // The scheduler gives up on an earlier process's holder by age alone,
    // dead or not. That frees its slot; it proves nothing about the process.
    for (const event of ledger.listJobEventsByKinds(input.jobId, ['verification.stale-released'])) {
      const release = event.payload as { readonly run_id?: unknown; readonly reason?: unknown } | null;
      if (event.seq <= holdSeq || release?.reason !== 'max-age') continue;
      outstanding.push(`verification run ${String(release.run_id)} was released by age, not proven gone — its process may still run`);
    }

    // A proven-gone cancel IS a proven stop target — the run was a live
    // producer — and the proof is the LEDGER row, never this pass's verdict:
    // the pass that cancels writes `verification.cancelled` and a later pass
    // (the boot re-proof) reads it back, so the lane is not left concluding
    // that absence proves nothing. Like `reviewProven`, only a row written
    // after the hold's fence proves THIS hold, and a `process_group_gone:
    // false` row is an unproven cancel: neither a target nor a residue.
    const verificationProven = !unsettledVerification &&
      ledger
        .listJobEventsByKinds(input.jobId, ['verification.cancelled'])
        .some((event) =>
          (event.payload as { readonly process_group_gone?: unknown } | null)?.process_group_gone === true &&
          event.seq > fence);
    // The worker an earlier pass of this hold disposed is gone, so this pass
    // has no target left to prove. Its proof counts, unless any worker or
    // child in the hold was left unproven: its absence now is not evidence.
    const provenTargets =
      agents.filter((agent) => agent.state === 'stopped').length +
      children.filter((child) => child.state === 'stopped').length +
      (reviewProven ? 1 : 0) +
      (verificationProven ? 1 : 0) +
      (sameHold?.proven === true && !sameHold.lost ? 1 : 0);
    this.holdProofs.set(input.jobId, {
      holdSeq,
      proven: provenTargets > 0,
      lost: sameHold?.lost === true || [...agents, ...children].some((target) => target.state === 'unproven'),
      ghosts,
    });

    // A vacuous review `stopped` (no rounds, no job-level receipt) is "no
    // review target": it is neither proof nor residue. A failed/unknown
    // review stays residue.
    const cleanBesidesAdmissions =
      agents.every((agent) => agent.state === 'stopped') &&
      children.every((child) => child.state === 'stopped') &&
      reviews.state !== 'unproven' &&
      outstanding.length === 0;
    const admissions = ledger.listJobAdmissions(input.jobId);
    if (admissions.length > 0) {
      outstanding.push(`in-flight producer admission(s) remain: ${admissions.join(', ')}`);
    }
    const noResidue = cleanBesidesAdmissions && admissions.length === 0;
    // With no proven target, the residue channel carries the reason to the
    // owner notice and `jobStopResidue()`: the pass cannot settle on absence.
    if (noResidue && provenTargets === 0) {
      outstanding.push(
        legacy
          ? 'parked before stop events existed; registry absence is not evidence'
          : 'no stop target exists — registry absence is not evidence of cessation',
      );
    }
    const state: JobStopTargetState = noResidue && provenTargets > 0 ? 'stopped' : 'unproven';
    const current = ledger.getJob(input.jobId);
    const superseded = current === null || current.status !== 'parked';

    const outcome: JobStopOutcome = {
      jobId: input.jobId,
      state,
      superseded,
      by: input.by,
      reason: input.reason,
      agents,
      children,
      reviews,
      outstanding,
    };
    ledger.appendCustomEvent({
      kind: 'job.execution-stop',
      jobId: input.jobId,
      payload: {
        state: superseded ? 'superseded' : state,
        physical_state: state,
        superseded,
        job_status: current?.status ?? null,
        by: input.by,
        reason: input.reason,
        agents: outcome.agents,
        children: outcome.children,
        reviews: outcome.reviews,
        outstanding: outcome.outstanding,
      },
    });
    log(superseded || state === 'stopped' ? 'info' : 'warn', `job execution stop ${superseded ? 'superseded' : state}`, {
      job: input.jobId,
      agents: outcome.agents.length,
      children: outcome.children.length,
      reviews: outcome.reviews.state,
      outstanding: outcome.outstanding.length,
    });
    // Over a new hold the fresh pass speaks to the owner, not this one.
    if (!superseded && reparked) return outcome;
    if (!superseded && state === 'unproven') this.deps.notifyUnproven?.(outcome);
    else this.deps.notifyResolved?.(input.jobId);
    // Only where the admission is all that is left: its release can then prove
    // the stop, and a worker it started late is stopped. With other residue a
    // new pass would only repeat the verdict.
    if (!superseded && cleanBesidesAdmissions && admissions.length > 0) {
      this.recheckOnceAdmissionsSettle(input.jobId);
    }
    return outcome;
  }
}

/** Events that can settle residue an unproven pass named: a verification's
 * end, or a review stop confirmed late. */
const RESIDUE_SETTLING_KINDS: ReadonlyMap<string, ResidueKind> = new Map([
  ['verification.completed', 'verification'],
  ['verification.cancelled', 'verification'],
  ['verification.stale-released', 'verification'],
  ['verification.reconciled', 'verification'],
  ['verification.lock-timeout', 'verification'],
  ['verification.no-start', 'verification'],
  ['round.supersession-confirmed', 'review'],
  ['job.review-supersession-confirmed', 'review'],
]);

export interface JobStopWatcherDeps {
  readonly bus: { subscribe(listener: (event: BusEvent) => void): () => void };
  readonly stop: Pick<JobExecutionStop, 'stop' | 'residueSettled'>;
  readonly notifyFailed: (jobId: string, error: unknown) => void;
  readonly log: Log;
}

/** Watch the durable park transition and run the physical stop, and prove an
 * unproven one again when its residue settles (#810). Kept as a small seam so
 * the wiring itself (not just the stop pass) is testable. */
export function watchParkedJobs(deps: JobStopWatcherDeps): () => void {
  return deps.bus.subscribe((event) => {
    const jobId = event.jobId;
    if (jobId === null) return;
    const settled = RESIDUE_SETTLING_KINDS.get(event.kind);
    if (settled !== undefined) {
      deps.stop.residueSettled(jobId, settled);
      return;
    }
    if (event.kind !== 'job.status') return;
    const to = (event.payload as { readonly to?: unknown } | null)?.to;
    if (to !== 'parked') return;
    void deps.stop
      .stop({
        jobId,
        by: 'service:park',
        reason: 'job parked — the explicit owner hold stops live producers',
      })
      .catch((error: unknown) => {
        deps.log('error', 'job parked: producer stop failed', { job: jobId, error: describe(error) });
        try {
          deps.notifyFailed(jobId, error);
        } catch (notifyError) {
          deps.log('error', 'job parked: stop-failure notice failed', {
            job: jobId,
            error: describe(notifyError),
          });
        }
      });
  });
}
