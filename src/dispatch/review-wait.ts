import type { BusEvent, EventBus } from '../events/bus.js';
import { requireSafeRecordId, type LedgerApi } from '../ledger/api.js';
import type { LogLevel } from '../logger.js';
import { blockedByOwnWallSettle } from '../provider-recovery/settle-attribution.js';
import {
  CI_BRANCH_STATE_EVENT,
  GITLAB_MR_OBSERVED_EVENT,
  GITLAB_MR_READ_FAILED_EVENT,
  gitlabPipelineCiState,
  readGitLabMrObservation,
} from '../review-inputs/ci-evidence.js';
import { parseGitHubPrUrl } from './github-poll.js';
import { originMismatch } from './perkins-review/gitlab-mr-read.js';
import { isGitHubRemote, parseGitLabMrLink, repoRemote, type RepoRemote } from './review-path.js';
import type { ReviewRequestReadback, ReviewRequestState } from './review-request.js';

/**
 * Waiting for reviews and CI (#704). A lane that commissioned its reviewers,
 * or published a head for CI, makes one call that answers as soon as what it
 * named has settled, and otherwise at a limit it states. The answer carries
 * what the lane needs next: each review's state, whether it counts as
 * coverage and where its report is, and the CI result on the named head.
 *
 * The wait is driven by the ledger's event bus: one read of the record when
 * it starts, then a review is read again only when an event names its job,
 * and CI is taken from the observation events the pull-request watch records
 * (`github.branch-state`, `gitlab.mr-observed`, `gitlab.mr-read-failed`).
 * Nothing polls the ledger. A review stopped by its provider's usage limit
 * that GC resumes by itself keeps the wait open (see `providerResumeOf`).
 * A wait holds an HTTP connection and a timer, never a worker slot, and the
 * lane's open command keeps its session from counting as silent on both
 * runtimes (an open tool call is activity, see SUPERVISION.md).
 *
 * Every wait ends with a named outcome: `settled`, `review_failed`,
 * `review_stopped`, `ci_failed`, `limit`, or `service_stopping` when the
 * service stops. A stopped service answers every later wait at once.
 */

/** The limit a wait takes when it names none: under Claude Code's default
 * two-minute command timeout, so a call made without a longer one still
 * gets its answer. Pi's bash tool has no default timeout. */
export const REVIEW_WAIT_DEFAULT_S = 100;
/** The longest limit: under Claude Code's longest command timeout (600 s)
 * with room for the answer to arrive. */
export const REVIEW_WAIT_MAX_S = 540;
/** The most reviews one wait may name. */
export const REVIEW_WAIT_MAX_REVIEWS = 16;

export type ReviewWaitOutcome = 'settled' | 'review_failed' | 'review_stopped' | 'ci_failed' | 'limit' | 'service_stopping';

export interface ReviewWaitRequest {
  readonly reviews: readonly string[];
  /** The full commit id whose CI to wait for, or null for none. */
  readonly ciSha: string | null;
  /** Take only a CI result recorded after this event (a re-run on the same
   * head), or null for any. */
  readonly ciAfterSeq: number | null;
  readonly limitMs: number;
}

/** A review the wait names that can no longer be read back. */
export class ReviewWaitRecordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewWaitRecordError';
  }
}

/** A wait request that is malformed: answered 400 with a correction. */
export class ReviewWaitRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReviewWaitRequestError';
  }
}

export const REVIEW_WAIT_CORRECTION =
  `Send a JSON object {"reviews":["<review job id>", …],"ci_sha":"<full commit id>","ci_after_seq":<event seq>,"wait_s":<1-${String(REVIEW_WAIT_MAX_S)}>}: ` +
  `at least one of "reviews" and "ci_sha"; "ci_after_seq" (optional, only with "ci_sha") takes only a CI result recorded after that event; ` +
  `"wait_s" defaults to ${String(REVIEW_WAIT_DEFAULT_S)}.`;

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const KEYS = new Set(['reviews', 'ci_sha', 'ci_after_seq', 'wait_s']);

export function parseReviewWaitRequest(body: Readonly<Record<string, unknown>>): ReviewWaitRequest {
  for (const key of Object.keys(body)) {
    if (!KEYS.has(key)) throw new ReviewWaitRequestError(`unknown field "${key}"`);
  }
  const rawReviews = body['reviews'];
  let reviews: string[] = [];
  if (rawReviews !== undefined) {
    if (!Array.isArray(rawReviews)) throw new ReviewWaitRequestError('"reviews" must be an array of review job ids');
    if (rawReviews.length > REVIEW_WAIT_MAX_REVIEWS) {
      throw new ReviewWaitRequestError(`"reviews" names ${String(rawReviews.length)} reviews; one wait takes at most ${String(REVIEW_WAIT_MAX_REVIEWS)}`);
    }
    reviews = rawReviews.map((entry, index) => {
      if (typeof entry !== 'string') throw new ReviewWaitRequestError(`"reviews"[${String(index)}] must be a review job id`);
      try {
        requireSafeRecordId(entry, `"reviews"[${String(index)}]`);
      } catch (error) {
        throw new ReviewWaitRequestError(error instanceof Error ? error.message : String(error));
      }
      return entry;
    });
    const repeated = reviews.find((id, index) => reviews.indexOf(id) !== index);
    if (repeated !== undefined) throw new ReviewWaitRequestError(`"reviews" names "${repeated}" twice`);
  }
  const rawSha = body['ci_sha'];
  let ciSha: string | null = null;
  if (rawSha !== undefined && rawSha !== null) {
    if (typeof rawSha !== 'string' || !FULL_SHA.test(rawSha.toLowerCase())) {
      throw new ReviewWaitRequestError('"ci_sha" must be a full commit id (40 or 64 hexadecimal characters)');
    }
    ciSha = rawSha.toLowerCase();
  }
  if (reviews.length === 0 && ciSha === null) {
    throw new ReviewWaitRequestError('name what to wait for: "reviews", "ci_sha" or both');
  }
  const rawAfter = body['ci_after_seq'];
  let ciAfterSeq: number | null = null;
  if (rawAfter !== undefined && rawAfter !== null) {
    if (ciSha === null) throw new ReviewWaitRequestError('"ci_after_seq" goes with "ci_sha"');
    if (typeof rawAfter !== 'number' || !Number.isSafeInteger(rawAfter) || rawAfter < 1) {
      throw new ReviewWaitRequestError('"ci_after_seq" must be the positive whole number of a CI result\'s "observed_seq"');
    }
    ciAfterSeq = rawAfter;
  }
  const rawWait = body['wait_s'];
  let waitS = REVIEW_WAIT_DEFAULT_S;
  if (rawWait !== undefined) {
    if (typeof rawWait !== 'number' || !Number.isSafeInteger(rawWait) || rawWait < 1 || rawWait > REVIEW_WAIT_MAX_S) {
      throw new ReviewWaitRequestError(`"wait_s" must be a whole number of seconds from 1 to ${String(REVIEW_WAIT_MAX_S)}`);
    }
    waitS = rawWait;
  }
  return { reviews, ciSha, ciAfterSeq, limitMs: waitS * 1000 };
}

/** CI as the pull-request watch last recorded it for a lane. */
export interface CiObservation {
  /** The head the observation is about. */
  readonly sha: string | null;
  /** null: the watch saw the head, but no CI on it yet, or its last read of
   * the merge request failed (`readFailed`). */
  readonly state: 'green' | 'pending' | 'failed' | null;
  readonly checks: readonly { readonly name: string; readonly url: string | null }[];
  readonly failures: readonly { readonly name: string; readonly conclusion: string; readonly url: string | null }[];
  /** The event that recorded it, and when. */
  readonly seq: number;
  readonly at: string;
  /** The watch's newest read of the merge request failed: what it read
   * before is withheld, as owner readiness withholds it. */
  readonly readFailed: boolean;
  /** The GitHub watch found no pull request for the lane's branch: it reads
   * CI only on a pull request. */
  readonly noPullRequest: boolean;
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The CI observation one recorded event carries, or null when the event is
 * not one or does not parse. The GitHub watch records `github.branch-state`
 * on every change; the GitLab watch records `gitlab.mr-observed`, and
 * `gitlab.mr-read-failed` when a read fails, which withholds what it read
 * before. */
export function ciObservationOf(event: { readonly kind: string; readonly payload: unknown; readonly seq: number; readonly ts: string }): CiObservation | null {
  const recorded = { seq: event.seq, at: event.ts, readFailed: false, noPullRequest: false } as const;
  if (event.kind === GITLAB_MR_READ_FAILED_EVENT) {
    return { sha: null, state: null, checks: [], failures: [], ...recorded, readFailed: true };
  }
  if (event.kind === CI_BRANCH_STATE_EVENT) {
    const payload = record(event.payload);
    if (payload === null) return null;
    const ci = record(payload['ci']);
    const noPullRequest = payload['pr_number'] === null || payload['pr_number'] === undefined;
    if (ci === null) return { sha: text(payload['sha']), state: null, checks: [], failures: [], ...recorded, noPullRequest };
    const status = ci['status'];
    if (status !== 'green' && status !== 'pending' && status !== 'failed') return null;
    const listed = Array.isArray(ci['runs']) ? ci['runs'] : Array.isArray(ci['checks']) ? ci['checks'] : [];
    const checks = listed.flatMap((entry: unknown) => {
      if (typeof entry === 'string') return [{ name: entry, url: null }];
      const run = record(entry);
      const name = run === null ? null : text(run['name']);
      return run === null || name === null ? [] : [{ name, url: text(run['url']) }];
    });
    const failures = (Array.isArray(ci['failures']) ? ci['failures'] : []).flatMap((entry: unknown) => {
      const failure = record(entry);
      const name = failure === null ? null : text(failure['name']);
      return failure === null || name === null ? []
        : [{ name, conclusion: text(failure['conclusion']) ?? 'failure', url: text(failure['url']) }];
    });
    return { sha: text(ci['sha']), state: status, checks, failures, ...recorded };
  }
  if (event.kind === GITLAB_MR_OBSERVED_EVENT) {
    const observation = readGitLabMrObservation(event.payload);
    if (observation === null) return null;
    const pipeline = observation.headPipeline;
    if (pipeline === null) return { sha: observation.headSha, state: null, checks: [], failures: [], ...recorded };
    const state = gitlabPipelineCiState(pipeline.status);
    const name = `pipeline ${String(pipeline.id)}`;
    return {
      sha: pipeline.sha,
      state,
      checks: [{ name, url: pipeline.webUrl }],
      failures: state === 'failed' ? [{ name, conclusion: pipeline.status, url: pipeline.webUrl }] : [],
      ...recorded,
    };
  }
  return null;
}

/** What the watch recorded since the event a lane named in `ci_after_seq`:
 * the result at that event, and every head it saw a run going on after it. */
export interface CiProgress {
  readonly baseline: CiObservation;
  readonly pendingShas: ReadonlySet<string>;
}

const CI_EVENT_KINDS = [CI_BRANCH_STATE_EVENT, GITLAB_MR_OBSERVED_EVENT, GITLAB_MR_READ_FAILED_EVENT] as const;

/** The CI the watch recorded for a lane since event `afterSeq`, or null when
 * that event is not one of the lane's CI observations. Bounded to the
 * lane's newest 200 CI events. */
export function ciProgressSince(ledger: Pick<LedgerApi, 'getEvent' | 'listJobEventsByKinds'>, jobId: string, afterSeq: number): CiProgress | null {
  const event = ledger.getEvent(afterSeq);
  const baseline = event === null || event.jobId !== jobId ? null : ciObservationOf(event);
  if (baseline === null) return null;
  const pendingShas = new Set<string>();
  for (const later of ledger.listJobEventsByKinds(jobId, CI_EVENT_KINDS, { limit: 200 })) {
    if (later.seq <= afterSeq) break;
    const observed = ciObservationOf(later);
    if (observed?.state === 'pending' && observed.sha !== null) pendingShas.add(observed.sha);
  }
  return { baseline, pendingShas };
}

const linkKey = (entries: readonly { readonly name: string; readonly url: string | null; readonly conclusion?: string }[]): string =>
  entries.map((entry) => `${entry.name}\u0000${entry.conclusion ?? ''}\u0000${entry.url ?? ''}`).sort().join('\n');

/** Whether an observation is another result than the one a lane already
 * has: another head, state or failing set, or new links of the failing
 * checks themselves (a re-run of a failing check gets new ones); for a pass,
 * new links of any check. Other checks finishing after an early failure never
 * make the old failure new. */
function differsFrom(baseline: CiObservation, observation: CiObservation): boolean {
  if (baseline.sha !== observation.sha || baseline.state !== observation.state) return true;
  if (linkKey(baseline.failures) !== linkKey(observation.failures)) return true;
  return observation.state === 'green' && linkKey(baseline.checks) !== linkKey(observation.checks);
}

/** The newest CI observation the watch recorded for a lane, of either host:
 * the newest event decides, so a newer failed GitLab read withholds an older
 * success rather than falling back to it (as owner readiness does). */
export function latestCiObservation(ledger: Pick<LedgerApi, 'latestJobEvent'>, jobId: string): CiObservation | null {
  const newest = CI_EVENT_KINDS
    .map((kind) => ledger.latestJobEvent(jobId, kind))
    .reduce<ReturnType<typeof ledger.latestJobEvent>>((best, event) => event !== null && (best === null || event.seq > best.seq) ? event : best, null);
  return newest === null ? null : ciObservationOf(newest);
}

/** Whether GC's pull-request watch can see a lane's CI. */
export type CiWatch = { readonly watched: true } | { readonly watched: false; readonly reason: string };

/** Whether the watch reads a lane's CI: it runs only with Silas on and a
 * poll interval above 0, and reads a GitHub pull request (by its link, or by
 * the lane's branch on a GitHub origin) or a GitLab merge request whose link
 * is on the job's record and names the lane's origin remote, by the GitLab
 * poll's own rule (`originMismatch`). */
export function laneCiWatch(input: {
  readonly ledger: Pick<LedgerApi, 'getJob' | 'listWorktrees'>;
  readonly pollOn: boolean;
  /** A repository's origin remote, or null when it has none. */
  readonly originRemote: (repoPath: string) => RepoRemote | null;
}, jobId: string): CiWatch {
  if (!input.pollOn) {
    return { watched: false, reason: 'GC does not watch pull requests on this instance: Silas is off, or its poll interval is 0.' };
  }
  const lane = input.ledger.listWorktrees({ jobId }).find((row) => row.kind === 'job' && row.status !== 'swept');
  const origin = lane === undefined ? null : input.originRemote(lane.repoPath);
  const prUrl = input.ledger.getJob(jobId)?.prUrl ?? null;
  if (prUrl !== null) {
    if (parseGitHubPrUrl(prUrl) !== null) return { watched: true };
    const gitlab = parseGitLabMrLink(prUrl);
    if (gitlab?.kind === 'supported') {
      const mismatch = originMismatch({ host: gitlab.host, project: gitlab.project, iid: gitlab.iid }, origin);
      if (mismatch === null) return { watched: true };
      return { watched: false, reason: `GC's merge request watch does not read this link: ${mismatch.replace(/; no request was made$/u, '')}.` };
    }
    if (gitlab?.kind === 'unsupported-host') {
      return { watched: false, reason: 'the job\'s merge request link is on a host GC sends no token to, so GC does not read its CI.' };
    }
  }
  if (origin !== null && isGitHubRemote(origin.host)) return { watched: true };
  return {
    watched: false,
    reason: 'GC watches CI on a GitHub pull request, or on a GitLab merge request whose link is on the job\'s record; this lane has neither.',
  };
}

/** Where a delivered review's report is: the reviewer's last message in its
 * session transcript. */
export interface ReviewReportLocation {
  readonly agent_id: string;
  readonly session_file: string | null;
}

/** The reviewer that delivered a review, and its session transcript. */
export function reviewReportLocation(ledger: Pick<LedgerApi, 'latestJobEvent' | 'getAgent'>, jobId: string): ReviewReportLocation | null {
  const delivered = ledger.latestJobEvent(jobId, 'job.delivered');
  if (delivered === null) return null;
  // The delivery names its reviewer in its payload (the event's own agent
  // column is not always set).
  const named = record(delivered.payload)?.['agentId'];
  const agentId = typeof named === 'string' && named !== '' ? named : delivered.agentId;
  if (agentId === null) return null;
  return { agent_id: agentId, session_file: ledger.getAgent(agentId)?.sessionFile ?? null };
}

/** How long a review stopped by its provider's usage limit is given for GC
 * to record whether it waits the limit out. The supervisor records the stop
 * first; the dispatch can record the block before the provider wait is
 * written (the settle races it), and the sensor decides within moments. */
export const PROVIDER_DECIDE_GRACE_MS = 60_000;

/** How long past its due time (GC's next check of the limit, or the limit
 * lifting) the provider-recovery sensor must have looked at a provider-limit
 * stop, and left it unresumed, before the wait treats it as stopped. */
export const PROVIDER_OVERDUE_MS = 30 * 60_000;

/** Whether the provider-recovery sensor itself has looked at a stop 30
 * minutes or more after it was due, and so left it unresumed: its last
 * completed check started then. After a restart or a sleep it has not looked
 * yet, and the stop is not overdue until it has. */
export function providerStopOverdue(dueAt: string, sensorLookedAt: string | null): boolean {
  if (sensorLookedAt === null) return false;
  const due = Date.parse(dueAt);
  const looked = Date.parse(sensorLookedAt);
  return Number.isFinite(due) && Number.isFinite(looked) && looked - due >= PROVIDER_OVERDUE_MS;
}

/** A stopped review that GC resumes by itself: its reviewer was stopped by
 * its provider's usage limit, and the provider-recovery sensor holds a wait
 * for it (`waiting`, or `resuming` once the limit lifted), or is still
 * deciding whether it does (`deciding`, until `decide_by`). */
export interface ReviewResume {
  readonly by: 'provider-limit';
  readonly state: 'waiting' | 'resuming' | 'deciding';
  /** When GC next checks whether the limit lifted, when known. */
  readonly retry_at: string | null;
  /** `deciding` only: if no provider wait is recorded by then, the stop is
   * final for the wait. */
  readonly decide_by: string | null;
  /** The provider-recovery sensor checked it 30 minutes or more after it
   * was due to check the limit again (or after the limit lifted) and has not
   * resumed it (`providerStopOverdue`): the wait treats it as stopped. */
  readonly overdue: boolean;
}

/** Whether GC resumes a stopped review by itself, by the rules provider
 * recovery resumes it by (src/provider-recovery/resume.ts): the job is
 * blocked by its reviewer's own failing turn, no directive recovery hold
 * stands, and an open provider wait names the job — or the reviewer's last
 * supervision stop was a provider usage limit and the sensor, which is on,
 * has not decided yet. Any other stop (a crash, a person's stop, a parked
 * job) is final for the wait. */
export function providerResumeOf(
  ledger: Pick<LedgerApi, 'getJob' | 'listJobEvents' | 'latestJobEvent' | 'hasOpenDirectiveRecoveryHold' | 'openProviderWaitForJob' | 'getProviderRoute' | 'latestSupervisionEvent' | 'listProviderWaits'>,
  jobId: string,
  opts: {
    readonly recoveryOn: boolean;
    readonly now: number;
    /** When the provider-recovery sensor last completed a check (its tick's
     * start), or null before its first since the service started. */
    readonly sensorLookedAt: string | null;
  },
): ReviewResume | null {
  const job = ledger.getJob(jobId);
  if (job === null || job.status !== 'blocked' || ledger.hasOpenDirectiveRecoveryHold(jobId)) return null;
  const wait = ledger.openProviderWaitForJob(jobId);
  if (wait !== null) {
    if (wait.waiterKind !== 'job-minion' || !blockedByOwnWallSettle(ledger, { jobId, agentId: wait.agentId })) return null;
    const overdueSince = (at: string): boolean => providerStopOverdue(at, opts.sensorLookedAt);
    if (wait.status === 'recovered-pending') {
      return { by: 'provider-limit', state: 'resuming', retry_at: null, decide_by: null, overdue: overdueSince(wait.updatedAt) };
    }
    const route = ledger.getProviderRoute(wait.routeKey);
    const times = [route?.nextCheckAt ?? null, route?.suspendedUntil ?? null].filter((at): at is string => at !== null && Number.isFinite(Date.parse(at)));
    const retryAt = times.length === 0 ? null : times.reduce((a, b) => Date.parse(a) >= Date.parse(b) ? a : b);
    return { by: 'provider-limit', state: 'waiting', retry_at: retryAt, decide_by: null, overdue: overdueSince(retryAt ?? wait.updatedAt) };
  }
  if (!opts.recoveryOn) return null;
  const error = ledger.latestJobEvent(jobId, 'job.minion-error');
  const failing = record(error?.payload)?.['agentId'];
  if (typeof failing !== 'string' || !blockedByOwnWallSettle(ledger, { jobId, agentId: failing })) return null;
  const stop = ledger.latestSupervisionEvent(failing);
  if (stop === null || stop.kind !== 'supervision.escalated' || record(stop.payload)?.['class'] !== 'quota_wall') return null;
  // A wait recorded for this stop and already closed has decided it.
  if (ledger.listProviderWaits().some((row) => row.jobId === jobId && row.agentId === failing && Date.parse(row.createdAt) >= Date.parse(stop.ts))) return null;
  const decideBy = Date.parse(stop.ts) + PROVIDER_DECIDE_GRACE_MS;
  if (!Number.isFinite(decideBy) || opts.now >= decideBy) return null;
  return { by: 'provider-limit', state: 'deciding', retry_at: null, decide_by: new Date(decideBy).toISOString(), overdue: false };
}

export interface ReviewWaitRow {
  readonly job_id: string;
  readonly request_id: string;
  readonly state: ReviewRequestState;
  readonly counts_as_coverage: boolean;
  readonly coverage_reason: string;
  /** #703: the review that replaced this one, which is the one to wait for;
   * null when none did. */
  readonly replaced_by: string | null;
  readonly reason: string | null;
  readonly queue: ReviewRequestReadback['queue'];
  /** Set once the review is delivered: the reviewer's report is its last
   * message in this session transcript. */
  readonly report: ReviewReportLocation | null;
  /** Set while a `stopped` review is one GC resumes by itself: the wait goes
   * on for it. */
  readonly resume: ReviewResume | null;
}

export interface ReviewWaitCi {
  /** The head the lane asked about. */
  readonly sha: string;
  /** `not-observed`: the watch has recorded no CI on that head yet. */
  readonly state: 'green' | 'pending' | 'failed' | 'not-observed';
  /** The head the watch last recorded, which may be another one. */
  readonly observed_sha: string | null;
  /** The event that recorded the watch's last observation, and when: pass
   * `observed_seq` as `ci_after_seq` to wait for a re-run on the same head. */
  readonly observed_seq: number | null;
  readonly observed_at: string | null;
  /** Why the watch has no CI to show, when it knows: it found no pull
   * request for the lane's branch, its last read of the merge request
   * failed, or (with `after_seq`) what it has on the head is the same
   * result as at that event, with no run seen going since. */
  readonly unseen: 'no-pull-request' | 'read-failed' | 'no-newer-result' | null;
  /** The `ci_after_seq` the lane named: an observation at or before it does
   * not count. */
  readonly after_seq: number | null;
  readonly checks: CiObservation['checks'];
  readonly failures: CiObservation['failures'];
}

export interface ReviewWaitAnswer {
  readonly outcome: ReviewWaitOutcome;
  readonly detail: string;
  readonly waited_ms: number;
  readonly wait_s: number;
  readonly reviews: readonly ReviewWaitRow[];
  readonly ci: ReviewWaitCi | null;
}

/** A stopped row the wait treats as stopped for good: GC does not resume it
 * by itself, or it is overdue. */
const isFinalStop = (row: ReviewWaitRow): boolean => row.state === 'stopped' && (row.resume === null || row.resume.overdue);

/** A row the wait no longer waits for: delivered, failed, or stopped for
 * good. A stop GC resumes by itself is still moving. */
const isSettledRow = (row: ReviewWaitRow): boolean => row.state === 'delivered' || row.state === 'failed' || isFinalStop(row);

/** The lane's CI row. With `after_seq`, an observation counts only when it
 * is newer than that event and either another result than the one recorded
 * there or one after a run was seen going on the head: a newer event that
 * carries the old result (the watch records other changes too) is not the
 * re-run's. */
function ciRow(sha: string, afterSeq: number | null, progress: CiProgress | null, observation: CiObservation | null): ReviewWaitCi {
  const later = observation !== null && (afterSeq === null || observation.seq > afterSeq);
  const rerun = afterSeq === null || progress === null || observation === null
    || progress.pendingShas.has(sha) || differsFrom(progress.baseline, observation);
  const fresh = later && rerun;
  const onHead = fresh && observation.sha === sha && observation.state !== null;
  const sameAsBefore = afterSeq !== null && !fresh && observation !== null && observation.sha === sha && observation.state !== null;
  return {
    sha,
    state: onHead ? observation.state! : 'not-observed',
    observed_sha: observation?.sha ?? null,
    observed_seq: observation?.seq ?? null,
    observed_at: observation?.at ?? null,
    unseen: observation?.noPullRequest === true ? 'no-pull-request'
      : observation?.readFailed === true ? 'read-failed'
        : sameAsBefore ? 'no-newer-result' : null,
    after_seq: afterSeq,
    checks: onHead ? observation.checks : [],
    failures: onHead ? observation.failures : [],
  };
}

const short = (sha: string): string => sha.slice(0, 12);
const names = (rows: readonly ReviewWaitRow[]): string => rows.map((row) => `"${row.job_id}"`).join(', ');

/** The outcome what the lane named has reached, or null while it is still
 * moving. A review that failed or stopped for good, or CI that failed, ends
 * the wait at once, and its detail says what the lane does next. A review
 * GC resumes by itself keeps the wait going. */
export function reviewWaitOutcome(rows: readonly ReviewWaitRow[], ci: ReviewWaitCi | null): { readonly outcome: ReviewWaitOutcome; readonly detail: string } | null {
  const failed = rows.filter((row) => row.state === 'failed');
  if (failed.length > 0) {
    return {
      outcome: 'review_failed',
      detail: `Review ${names(failed)} ended without a report that counts, so its part is not covered. ` +
        'Replace it with a new request and a new job id, then call the wait again naming the new job id in its place ' +
        'and every other review that has not delivered.',
    };
  }
  const stopped = rows.filter(isFinalStop);
  if (stopped.length > 0) {
    const plain = stopped.filter((row) => row.resume === null);
    const overdue = stopped.filter((row) => row.resume !== null);
    const why = [
      ...(plain.length > 0 ? [`Review ${names(plain)} stopped and GC does not resume it by itself (a failure, a hold, or a restart before it started)`] : []),
      ...(overdue.length > 0 ? [`review ${names(overdue)} is stopped by its provider's usage limit, and GC checked it 30 minutes or more after it was due and has not resumed it`] : []),
    ].join('; ');
    return {
      outcome: 'review_stopped',
      detail: `${why.charAt(0).toUpperCase()}${why.slice(1)}, so its part is not covered, and you may not replace it. ` +
        'Report it, naming its request id and state, and end your turn: operations resumes or bins it. ' +
        'Do not name it in another wait: the wait answers at once.',
    };
  }
  if (ci !== null && ci.state === 'failed') {
    return {
      outcome: 'ci_failed',
      detail: `CI failed on ${short(ci.sha)} (recorded ${ci.observed_at ?? 'earlier'}, event ${String(ci.observed_seq)}): ` +
        `${ci.failures.map((failure) => `${failure.name} (${failure.conclusion})`).join(', ') || 'see the checks'}. ` +
        'Fix it and wait on the new head; if you re-ran CI on this head instead, call the wait again with ' +
        `"ci_after_seq": ${String(ci.observed_seq)}.`,
    };
  }
  if (rows.every(isSettledRow) && (ci === null || ci.state === 'green')) {
    const parts = [
      ...(rows.length > 0 ? [rows.length === 1 ? 'The review you named has delivered' : `All ${String(rows.length)} reviews you named have delivered`] : []),
      ...(ci !== null ? [`CI passed on ${short(ci.sha)}`] : []),
    ];
    const uncounted = rows.filter((row) => !row.counts_as_coverage);
    // #703: a review a replacement took the place of is not uncovered: the
    // replacement is the one to wait for.
    const replaced = uncounted.flatMap((row) => row.replaced_by === null ? [] : [
      ` Review "${row.job_id}" does not count: review "${row.replaced_by}" replaced it, and "${row.replaced_by}" is the one to wait for.`,
    ]);
    const others = uncounted.filter((row) => row.replaced_by === null);
    const coverage = others.length === 0 ? '' : ` ${names(others)} does not count as coverage (see its coverage_reason): ` +
      'replace it under the blind-coverage rules before you rely on it.';
    return { outcome: 'settled', detail: `${parts.join(', and ')}.${replaced.join('')}${coverage}` };
  }
  return null;
}

function rowProgress(row: ReviewWaitRow): string {
  const resume = row.resume;
  if (resume === null) return `"${row.job_id}" is ${row.state}`;
  const when = resume.state === 'resuming' ? 'GC is resuming it now'
    : resume.state === 'deciding' ? 'GC is recording whether it waits the limit out'
      : resume.retry_at === null ? 'GC resumes it by itself once the limit lifts'
        : `GC checks the limit again at ${resume.retry_at} and resumes it by itself`;
  return `"${row.job_id}" is stopped by its provider's usage limit: ${when}`;
}

/** What a lane does once a full 540 s wait still shows no CI for a reason
 * the watch knows: the watch will not see more by itself. */
const UNSEEN_NEXT: Readonly<Record<NonNullable<ReviewWaitCi['unseen']>, string>> = {
  'no-pull-request': 'publish the head on its pull request; if it is published, run the full checks yourself and say why in your hand-off',
  'read-failed': 'run the full checks yourself and say why in your hand-off',
  'no-newer-result': 'read the run on the host yourself and act on what it says',
};

function limitDetail(waitS: number, rows: readonly ReviewWaitRow[], ci: ReviewWaitCi | null): string {
  const parts = rows.filter((row) => !isSettledRow(row)).map(rowProgress);
  if (ci !== null && ci.state !== 'green') {
    const newer = ci.after_seq === null ? '' : ` newer than event ${String(ci.after_seq)}`;
    parts.push(ci.state === 'pending'
      ? `CI on ${short(ci.sha)} is still running`
      : ci.unseen === 'no-pull-request'
        ? 'GC has seen no pull request for this lane\'s branch, and it reads CI only on a pull request'
        : ci.unseen === 'read-failed'
          ? 'GC\'s last read of the merge request failed, so it shows no CI until a read succeeds'
          : ci.unseen === 'no-newer-result'
            ? `GC has seen no new CI result on ${short(ci.sha)} since event ${String(ci.after_seq)}: what it has is the same result with the same runs, and it has seen no run going since`
            : ci.observed_sha !== null && ci.observed_sha !== ci.sha
              ? `GC has not seen a CI result on ${short(ci.sha)}${newer} yet (the last head it saw is ${short(ci.observed_sha)})`
              : `GC has not seen a CI result on ${short(ci.sha)}${newer} yet`);
  }
  const unseen = ci !== null && ci.state === 'not-observed' && ci.unseen !== null
    ? ` If a full ${String(REVIEW_WAIT_MAX_S)} s wait still says so, ${UNSEEN_NEXT[ci.unseen]}.` : '';
  return `Nothing you named settled within ${String(waitS)} s (${parts.join('; ')}): call the wait again with the same body.${unseen}`;
}

export const SERVICE_STOPPING_DETAIL =
  'GC is stopping or restarting. Your session stops with it and resumes after GC is back: then call the wait again ' +
  '(your environment then carries the current job token).';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

export interface ReviewWaitsOptions {
  readonly bus: Pick<EventBus, 'subscribe'>;
  /** One review's readback; null for a job that is not a review request. */
  readonly readReview: (jobId: string) => ReviewRequestReadback | null;
  /** Where a delivered review's report is, or null when no reviewer delivered it. */
  readonly reportOf: (jobId: string) => ReviewReportLocation | null;
  /** Whether GC resumes a stopped review by itself (`providerResumeOf`). */
  readonly resumeOf: (jobId: string) => ReviewResume | null;
  /** The newest CI observation recorded for a lane: read once, when a wait starts. */
  readonly latestCi: (jobId: string) => CiObservation | null;
  /** What the watch recorded for a lane since an event (`ciProgressSince`),
   * or null when that event is not one of the lane's CI observations. */
  readonly ciSince: (jobId: string, afterSeq: number) => CiProgress | null;
  /** Whether the pull-request watch sees a lane's CI. */
  readonly ciWatch: (jobId: string) => CiWatch;
  readonly now?: () => number;
  readonly log?: Log;
}

interface OpenWait {
  readonly finish: (outcome: ReviewWaitOutcome, detail: string) => void;
}

/** The open waits of one service. */
export class ReviewWaits {
  private readonly open = new Set<OpenWait>();
  private stopped = false;
  private readonly now: () => number;
  private readonly log: Log;

  constructor(private readonly opts: ReviewWaitsOptions) {
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => {});
  }

  /** How many waits are open now. */
  get openCount(): number {
    return this.open.size;
  }

  ciWatch(jobId: string): CiWatch {
    return this.opts.ciWatch(jobId);
  }

  /**
   * Wait for what `request` names on behalf of `jobId`'s lane. Resolves with
   * the answer, or with null when `signal` aborts first (the caller left).
   * The caller has checked that every review is one this job commissioned.
   */
  wait(jobId: string, request: ReviewWaitRequest, signal?: AbortSignal): Promise<ReviewWaitAnswer | null> {
    const started = this.now();
    const waitS = request.limitMs / 1000;
    const reviews = new Set(request.reviews);
    const rows = new Map<string, ReviewWaitRow>();
    let observation: CiObservation | null = null;
    let progress: { baseline: CiObservation; pendingShas: Set<string> } | null = null;
    const dirty = new Set<string>();
    let scheduled: ReturnType<typeof setImmediate> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let decideTimer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    let done = false;

    return new Promise<ReviewWaitAnswer | null>((resolveWait, rejectWait) => {
      const cleanup = (): void => {
        done = true;
        unsubscribe?.();
        if (timer !== null) clearTimeout(timer);
        if (decideTimer !== null) clearTimeout(decideTimer);
        if (scheduled !== null) clearImmediate(scheduled);
        signal?.removeEventListener('abort', onAbort);
        this.open.delete(entry);
      };
      const rowOf = (id: string): ReviewWaitRow => {
        const readback = this.opts.readReview(id);
        if (readback === null) throw new ReviewWaitRecordError(`review "${id}" of job "${jobId}" can no longer be read back`);
        return {
          job_id: readback.job_id,
          request_id: readback.request_id,
          state: readback.state,
          counts_as_coverage: readback.counts_as_coverage,
          coverage_reason: readback.coverage_reason,
          replaced_by: readback.replaced_by,
          reason: readback.reason,
          queue: readback.queue,
          report: readback.state === 'delivered' ? this.opts.reportOf(id) : null,
          resume: readback.state === 'stopped' ? this.opts.resumeOf(id) : null,
        };
      };
      const ciNow = (): ReviewWaitCi | null => request.ciSha === null ? null : ciRow(request.ciSha, request.ciAfterSeq, progress, observation);
      // The CI recorded since the event the lane named, read at the start
      // and at the limit; refused when that event is not the lane's CI.
      const readProgress = (): void => {
        if (request.ciAfterSeq === null) return;
        const since = this.opts.ciSince(jobId, request.ciAfterSeq);
        if (since === null) {
          throw new ReviewWaitRequestError(`"ci_after_seq" ${String(request.ciAfterSeq)} is not a CI result GC recorded for this lane: pass the "observed_seq" of an earlier answer`);
        }
        progress = { baseline: since.baseline, pendingShas: new Set(since.pendingShas) };
      };
      const answer = (outcome: ReviewWaitOutcome, detail: string): ReviewWaitAnswer => ({
        outcome,
        detail,
        waited_ms: Math.max(0, this.now() - started),
        wait_s: waitS,
        reviews: request.reviews.map((id) => rows.get(id)!),
        ci: ciNow(),
      });
      const finish = (outcome: ReviewWaitOutcome, detail: string): void => {
        if (done) return;
        cleanup();
        this.log('info', 'review wait answered', { job: jobId, outcome, waited_ms: Math.max(0, this.now() - started) });
        resolveWait(answer(outcome, detail));
      };
      const fail = (error: unknown): void => {
        if (done) return;
        cleanup();
        rejectWait(error instanceof Error ? error : new Error(String(error)));
      };
      const settle = (): void => {
        const decided = reviewWaitOutcome(request.reviews.map((id) => rows.get(id)!), ciNow());
        if (decided !== null) {
          finish(decided.outcome, decided.detail);
          return;
        }
        armDecision();
      };
      // A provider-limit stop GC is still deciding about is read again once
      // its time to decide has passed, whether or not an event names it.
      const armDecision = (): void => {
        if (decideTimer !== null) clearTimeout(decideTimer);
        decideTimer = null;
        const deciding = [...rows.values()].filter((row) => row.resume?.decide_by != null);
        if (deciding.length === 0) return;
        const at = Math.min(...deciding.map((row) => Date.parse(row.resume!.decide_by!)));
        decideTimer = setTimeout(() => {
          decideTimer = null;
          for (const row of deciding) dirty.add(row.job_id);
          evaluate();
        }, Math.max(0, at - this.now()) + 1);
        decideTimer.unref?.();
      };
      const evaluate = (): void => {
        scheduled = null;
        if (done) return;
        try {
          for (const id of dirty) rows.set(id, rowOf(id));
          dirty.clear();
          settle();
        } catch (error) {
          fail(error);
        }
      };
      const onEvent = (event: BusEvent): void => {
        if (done || event.jobId === null) return;
        if (reviews.has(event.jobId)) {
          dirty.add(event.jobId);
        } else if (event.jobId === jobId && request.ciSha !== null) {
          const next = ciObservationOf(event);
          if (next === null) return;
          observation = next;
          if (next.state === 'pending' && next.sha !== null) progress?.pendingShas.add(next.sha);
        } else {
          return;
        }
        // Read after the writer's transaction and coalesce a burst of events.
        scheduled ??= setImmediate(evaluate);
      };
      function onAbort(): void {
        if (done) return;
        cleanup();
        resolveWait(null);
      }
      const entry: OpenWait = { finish };

      if (signal?.aborted === true) {
        resolveWait(null);
        return;
      }
      try {
        // Subscribe before the one read, in the same tick: no event between
        // them can be missed.
        if (!this.stopped) unsubscribe = this.opts.bus.subscribe(onEvent);
        for (const id of request.reviews) rows.set(id, rowOf(id));
        if (request.ciSha !== null) observation = this.opts.latestCi(jobId);
        readProgress();
      } catch (error) {
        fail(error);
        return;
      }
      if (this.stopped) {
        finish('service_stopping', SERVICE_STOPPING_DETAIL);
        return;
      }
      this.open.add(entry);
      this.log('info', 'review wait opened', { job: jobId, reviews: request.reviews.length, ci: request.ciSha !== null, wait_s: waitS });
      signal?.addEventListener('abort', onAbort, { once: true });
      settle();
      if (done) return;
      timer = setTimeout(() => {
        // Read everything once more, so the answer is current even where a
        // change wrote no event (a request reaching the worker-slot queue).
        try {
          if (request.ciSha !== null) observation = this.opts.latestCi(jobId);
          readProgress();
        } catch (error) {
          fail(error);
          return;
        }
        for (const id of request.reviews) dirty.add(id);
        evaluate();
        if (!done) finish('limit', limitDetail(waitS, request.reviews.map((id) => rows.get(id)!), ciNow()));
      }, request.limitMs);
      timer.unref?.();
    });
  }

  /** The service is stopping: every open wait answers `service_stopping`
   * now, and every later one at once. */
  stop(): void {
    this.stopped = true;
    for (const entry of [...this.open]) entry.finish('service_stopping', SERVICE_STOPPING_DETAIL);
  }
}

/** What the service hands the waits it hosts. */
export interface HostedReviewWaitsDeps {
  readonly bus: Pick<EventBus, 'subscribe'>;
  readonly ledger: LedgerApi;
  /** One review's readback (the dispatcher's `reviewRequest`). */
  readonly readReview: (jobId: string) => ReviewRequestReadback | null;
  /** The provider-recovery sensor: whether it is on, and when it last
   * completed a check, are read at every check. */
  readonly providerRecovery: { readonly enabled: boolean; readonly lastLookedAt: string | null };
  /** The pull-request watch runs while Silas is on and polls. */
  readonly silas: { readonly enabled: boolean; readonly pollIntervalMs: number };
  readonly log?: Log;
}

/** The waits the service hosts, wired to its ledger: reports, the provider
 * resume rule on the wall clock, the watch's CI records, and whether the
 * watch sees a lane (the lane's origin is read when a CI wait starts, as the
 * GitLab poll reads it on every tick). */
export function hostReviewWaits(deps: HostedReviewWaitsDeps): ReviewWaits {
  const { ledger } = deps;
  return new ReviewWaits({
    bus: deps.bus,
    readReview: deps.readReview,
    reportOf: (jobId) => reviewReportLocation(ledger, jobId),
    resumeOf: (jobId) => providerResumeOf(ledger, jobId, {
      recoveryOn: deps.providerRecovery.enabled, now: Date.now(), sensorLookedAt: deps.providerRecovery.lastLookedAt,
    }),
    latestCi: (jobId) => latestCiObservation(ledger, jobId),
    ciSince: (jobId, afterSeq) => ciProgressSince(ledger, jobId, afterSeq),
    ciWatch: (jobId) => laneCiWatch({
      ledger,
      pollOn: deps.silas.enabled && deps.silas.pollIntervalMs > 0,
      originRemote: (repoPath) => repoRemote(repoPath),
    }, jobId),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  });
}
