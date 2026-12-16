import { createHash } from 'node:crypto';
import type { LedgerApi } from '../ledger/api.js';
import { isJobTerminal } from '../ledger/states.js';
import { canonicalJson } from '../property/freeze.js';
import type { BlindCoverage } from './blind-review.js';
import type { ReviewDeltaBinding, ReviewDeltaKind, ReviewOutsideReviewed } from './review-source.js';

/**
 * Asynchronous review requests (#678). A lane that asks for a review with a
 * `request_id` is answered once the review job is on the record, not once a
 * reviewer has a worker slot: the worktree, the disk floor, the worker gate
 * and the spawn continue in the background on the ordinary dispatch path.
 * The request is read back from the ledger, so a lost answer or a restart
 * never leaves the lane guessing, and a retry never starts a second
 * reviewer. Only a delivered report counts as coverage.
 */

/** Where a request stands. `queued` waits for capacity it does not control.
 * `stopped` is a review job that is blocked or parked, or that neither a
 * dispatch in this service nor a reviewer holds (a restart interrupted it):
 * it may still be resumed, so it is never replaced by a duplicate — the
 * operations layer resumes or bins it. `failed` is a review job that
 * finished without a delivery that counts: only then is a new request
 * made, with a new job id. */
export type ReviewRequestState = 'accepted' | 'queued' | 'admitted' | 'delivered' | 'stopped' | 'failed';

/** The step a request this service still holds has reached, before its
 * reviewer exists. Kept in memory: after a restart there is none. */
export type ReviewRequestStageName = 'preparing-lane' | 'disk-floor' | 'worker-pacing' | 'worker-slot' | 'starting-reviewer';

export interface ReviewRequestStage {
  readonly stage: ReviewRequestStageName;
  readonly reason: string | null;
  readonly since: string;
}

/** The shared resident worker pool (`[concurrency] max_workers`). */
export interface WorkerPoolOccupancy {
  readonly capacity: number;
  readonly occupied: number;
  /** Spawns waiting for a slot, this one included when it waits. */
  readonly queued: number;
}

export interface ReviewRequestReadback {
  readonly job_id: string;
  readonly request_id: string;
  readonly state: ReviewRequestState;
  readonly job_status: string;
  /** The step reached while this service holds the request; null once a
   * reviewer exists or when the service holds it no longer. */
  readonly stage: ReviewRequestStageName | null;
  readonly queue: {
    readonly gate: ReviewRequestStageName;
    readonly reason: string | null;
    readonly since: string;
    readonly pool: WorkerPoolOccupancy | null;
  } | null;
  /** The reviewer's spawn receipt; null before one started, and for a
   * reviewer a later directive started (it writes no spawn receipt). */
  readonly admission: { readonly agent_id: string; readonly event_seq: number } | null;
  readonly delivery: { readonly event_seq: number; readonly sha: string | null } | null;
  readonly reason: string | null;
  /** True only for a delivery GC counts ({@link deliveryCounts}) — and for a
   * blind lens only while its coverage qualifies. Never true for a queued,
   * stopped, failed or missing review. */
  readonly counts_as_coverage: boolean;
  readonly coverage_reason: string;
  /** #703: the kind of coverage a delivery gives: `round` (a first or full
   * round) or `fix-check` (a focused check of one fix commit, which covers
   * that commit for the findings it answers, not a round). */
  readonly coverage_kind: ReviewDeltaKind;
  /** #703: a fix-check's files outside the reviewed change, each with the
   * reason it was admitted on; empty for a round. */
  readonly outside_reviewed: readonly ReviewOutsideReviewed[];
  /** #703: the review of the same lens that replaced this one (it is on
   * record and no longer counts); null when none did. */
  readonly replaced_by: string | null;
}

/** The identity a retry is matched by: the SHA-256 of the request body as
 * canonical JSON (keys sorted), so key order and whitespace never matter. */
export function reviewRequestPayloadSha256(body: Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

/** A request whose readback is malformed on the record. */
export class ReviewRequestRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewRequestRecordError';
  }
}

/** GC's one rule for a review delivery that still counts (shared with the
 * coverage carry): the job is `delivered`, or `done` with its delivery
 * receipt. A delivery the job was re-opened, blocked or binned past no
 * longer counts. */
export function deliveryCounts(ledger: Pick<LedgerApi, 'latestJobEvent'>, job: { readonly id: string; readonly status: string }): boolean {
  return job.status === 'delivered' || (job.status === 'done' && ledger.latestJobEvent(job.id, 'job.delivered') !== null);
}

const STOPPED_STATUSES = new Set(['blocked', 'parked']);

/** Why a stopped or failed review job stands where it does: its status and
 * the newer of its last note and its last reviewer error, labelled as such
 * because an owner hold writes no note of its own. */
function stopReason(ledger: LedgerApi, job: { readonly id: string; readonly status: string; readonly note: string | null }): string {
  const note = ledger.latestJobEvent(job.id, 'job.note');
  const error = ledger.latestJobEvent(job.id, 'job.minion-error');
  const errorText = (error?.payload as Record<string, unknown> | null | undefined)?.['error'];
  const last = error !== null && typeof errorText === 'string' && (note === null || error.seq > note.seq)
    ? `last reviewer error: ${errorText}`
    : job.note !== null ? `last note: ${job.note}` : null;
  return `the review job is ${job.status}${last === null ? '' : ` (${last})`}`;
}

/** Read one request back from the record plus, while this service holds it,
 * the step it has reached. Null when the job does not exist or was not
 * created by a review request. */
export function readReviewRequest(input: {
  readonly ledger: LedgerApi;
  readonly jobId: string;
  readonly live: ReviewRequestStage | undefined;
  readonly pool: WorkerPoolOccupancy | null;
  readonly blindCoverage: (jobId: string) => BlindCoverage;
  /** The review delta the job's dispatch bound (null: a first round). */
  readonly reviewDelta: (jobId: string) => ReviewDeltaBinding | null;
  /** #703: the later review of its lens that replaced it, and why (null:
   * not replaced). Absent: none is read. */
  readonly replacedBy?: ((jobId: string) => { readonly by: string; readonly reason: string } | null) | undefined;
}): ReviewRequestReadback | null {
  const { ledger, jobId } = input;
  const job = ledger.getJob(jobId);
  if (job === null) return null;
  const identity = ledger.getJobReviewRequest(jobId);
  if (identity === null) return null;
  const spawned = ledger.latestJobEvent(jobId, 'job.minion-spawned');
  const delivered = ledger.latestJobEvent(jobId, 'job.delivered');
  const spawnedAgent = (spawned?.payload as Record<string, unknown> | null | undefined)?.['agentId'];
  if (spawned !== null && typeof spawnedAgent !== 'string') {
    throw new ReviewRequestRecordError(`review job "${jobId}" has a spawn receipt (event ${spawned.seq}) without an agent id`);
  }
  const deliveredSha = (delivered?.payload as Record<string, unknown> | null | undefined)?.['sha'];

  let state: ReviewRequestState;
  let reason: string | null = null;
  if (deliveryCounts(ledger, job)) {
    state = 'delivered';
  } else if (isJobTerminal(job.status)) {
    state = 'failed';
    reason = `${stopReason(ledger, job)} without a delivery that counts: make a new request with a new job id`;
  } else if (STOPPED_STATUSES.has(job.status)) {
    state = 'stopped';
    reason = `${stopReason(ledger, job)}: it may still be resumed, so never replace it with a duplicate — operations resumes or bins it`;
  } else if (ledger.jobHasWorkerStart(jobId)) {
    state = 'admitted';
  } else if (input.live !== undefined) {
    const gate = input.live.stage === 'disk-floor' || input.live.stage === 'worker-pacing' || input.live.stage === 'worker-slot';
    state = gate ? 'queued' : 'accepted';
    reason = input.live.reason ?? (input.live.stage === 'worker-slot' && input.pool !== null
      ? `waiting for a worker slot: ${input.pool.occupied} of ${input.pool.capacity} in use, ${input.pool.queued} waiting`
      : null);
  } else {
    state = 'stopped';
    reason = 'no dispatch in this service holds the request and no reviewer started (for example, a restart interrupted it): ' +
      'never replace it with a duplicate — operations resumes or bins it';
  }

  const live = state === 'accepted' || state === 'queued' ? input.live : undefined;
  let countsAsCoverage = false;
  let coverageReason = delivered !== null && state !== 'delivered'
    ? `a delivery is on the record, but it no longer counts (the review job is ${job.status})`
    : `no delivered report (the request is ${state})`;
  const delta = input.reviewDelta(jobId);
  const coverageKind = delta?.kind ?? 'round';
  const replaced = input.replacedBy?.(jobId) ?? null;
  if (state === 'delivered') {
    const coverage = input.blindCoverage(jobId);
    if (coverage.role === 'blind') {
      countsAsCoverage = coverage.qualifying;
      coverageReason = coverage.qualifying
        ? 'report delivered; blind coverage qualifies'
        : `report delivered, but blind coverage does not qualify (${coverage.released !== null ? 'released' : coverage.state})`;
    } else {
      countsAsCoverage = true;
      coverageReason = 'report delivered';
    }
    if (countsAsCoverage && replaced !== null) {
      countsAsCoverage = false;
      coverageReason = `report delivered, but review "${replaced.by}" replaced it (${replaced.reason}): it is on record and no longer counts`;
    }
    if (countsAsCoverage && coverageKind === 'fix-check') {
      coverageReason += `; a fix-check: it covers the one fix commit ${delta!.lastReviewedSha}..${delta!.targetSha} for the findings it answers, ` +
        'not a full round — the lenses not commissioned for it have not seen that commit';
    }
  }

  return {
    job_id: jobId,
    request_id: identity.requestId,
    state,
    job_status: job.status,
    stage: live?.stage ?? null,
    queue: state === 'queued' && live !== undefined
      ? { gate: live.stage, reason, since: live.since, pool: input.pool }
      : null,
    admission: spawned !== null ? { agent_id: spawnedAgent as string, event_seq: spawned.seq } : null,
    delivery: delivered === null ? null : { event_seq: delivered.seq, sha: typeof deliveredSha === 'string' ? deliveredSha : null },
    reason,
    counts_as_coverage: countsAsCoverage,
    coverage_reason: coverageReason,
    coverage_kind: coverageKind,
    outside_reviewed: delta?.outsideReviewed.map(({ path, reason }) => ({ path, reason })) ?? [],
    replaced_by: replaced?.by ?? null,
  };
}
