import { createHash } from 'node:crypto';
import type { LedgerApi } from '../ledger/api.js';
import { isJobTerminal } from '../ledger/states.js';
import { canonicalJson } from '../property/freeze.js';
import type { BlindCoverage } from './blind-review.js';

/**
 * Asynchronous review requests (#678). A lane that asks for a review with a
 * `request_id` is answered once the review job is on the record, not once a
 * reviewer has a worker slot: the worktree, the disk floor, the worker gate
 * and the spawn continue in the background on the ordinary dispatch path.
 * The request is read back from the ledger, so a lost answer or a restart
 * never leaves the lane guessing, and a retry never starts a second
 * reviewer. Only a delivered report counts as coverage.
 */

/** Where a request stands. `queued` waits for capacity it does not control;
 * `interrupted` means this service holds no admission for a request that
 * never reached a reviewer (it restarted in between). */
export type ReviewRequestState = 'accepted' | 'queued' | 'admitted' | 'delivered' | 'failed' | 'interrupted';

/** The step a request this service still holds has reached, before its
 * reviewer exists. Kept in memory: after a restart there is none. */
export type ReviewRequestStageName = 'preparing-lane' | 'disk-floor' | 'worker-pacing' | 'worker-slot';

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
  readonly admission: { readonly agent_id: string; readonly event_seq: number } | null;
  readonly delivery: { readonly event_seq: number; readonly sha: string | null } | null;
  readonly reason: string | null;
  /** True only for a delivered report — and for a blind lens only while its
   * coverage qualifies. Never true for a queued, failed or missing review. */
  readonly counts_as_coverage: boolean;
  readonly coverage_reason: string;
}

/** The identity a retry is matched by: the SHA-256 of the request body as
 * canonical JSON (keys sorted), so key order and whitespace never matter. */
export function reviewRequestPayloadSha256(body: Readonly<Record<string, unknown>>): string {
  return createHash('sha256').update(canonicalJson(body), 'utf8').digest('hex');
}

const STOPPED_STATUSES = new Set(['blocked', 'parked']);

/** Read one request back from the record plus, while this service holds it,
 * the step it has reached. Null when the job does not exist or was not
 * created by a review request. */
export function readReviewRequest(input: {
  readonly ledger: LedgerApi;
  readonly jobId: string;
  readonly live: ReviewRequestStage | undefined;
  readonly pool: WorkerPoolOccupancy | null;
  readonly blindCoverage: (jobId: string) => BlindCoverage;
}): ReviewRequestReadback | null {
  const job = input.ledger.getJob(input.jobId);
  if (job === null) return null;
  const identity = input.ledger.getJobReviewRequest(input.jobId);
  if (identity === null) return null;
  const spawned = input.ledger.latestJobEvent(input.jobId, 'job.minion-spawned');
  const delivered = input.ledger.latestJobEvent(input.jobId, 'job.delivered');
  const spawnedAgent = (spawned?.payload as Record<string, unknown> | null | undefined)?.['agentId'];
  const deliveredSha = (delivered?.payload as Record<string, unknown> | null | undefined)?.['sha'];

  let state: ReviewRequestState;
  let reason: string | null = null;
  if (delivered !== null) {
    state = 'delivered';
  } else if (STOPPED_STATUSES.has(job.status) || isJobTerminal(job.status)) {
    state = 'failed';
    reason = job.note ?? `the review job is ${job.status} without a delivered report`;
  } else if (spawned !== null) {
    state = 'admitted';
  } else if (input.live !== undefined) {
    const waitsForSlot = input.live.stage === 'worker-slot' && input.pool !== null && input.pool.occupied >= input.pool.capacity;
    state = input.live.stage === 'disk-floor' || input.live.stage === 'worker-pacing' || waitsForSlot ? 'queued' : 'accepted';
    reason = input.live.reason ?? (waitsForSlot
      ? `waiting for a free worker slot: ${input.pool!.occupied} of ${input.pool!.capacity} in use`
      : null);
  } else {
    state = 'interrupted';
    reason = 'the service holds no admission for this request: it stopped before a reviewer started. ' +
      'Its restart marks the job blocked as an interrupted dispatch; this request will not start a reviewer — commission a new request.';
  }

  const live = state === 'accepted' || state === 'queued' ? input.live : undefined;
  let countsAsCoverage = false;
  let coverageReason = `no delivered report (the request is ${state})`;
  if (state === 'delivered') {
    const coverage = input.blindCoverage(input.jobId);
    if (coverage.role === 'blind') {
      countsAsCoverage = coverage.qualifying;
      coverageReason = coverage.qualifying
        ? 'report delivered; blind coverage qualifies'
        : `report delivered, but blind coverage does not qualify (${coverage.released !== null ? 'released' : coverage.state})`;
    } else {
      countsAsCoverage = true;
      coverageReason = 'report delivered';
    }
  }

  return {
    job_id: input.jobId,
    request_id: identity.requestId,
    state,
    job_status: job.status,
    stage: live?.stage ?? null,
    queue: state === 'queued' && live !== undefined
      ? { gate: live.stage, reason, since: live.since, pool: input.pool }
      : null,
    admission: spawned !== null && typeof spawnedAgent === 'string' ? { agent_id: spawnedAgent, event_seq: spawned.seq } : null,
    delivery: delivered === null ? null : { event_seq: delivered.seq, sha: typeof deliveredSha === 'string' ? deliveredSha : null },
    reason,
    counts_as_coverage: countsAsCoverage,
    coverage_reason: coverageReason,
  };
}
