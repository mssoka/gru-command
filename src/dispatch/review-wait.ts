import type { BusEvent, EventBus } from '../events/bus.js';
import { requireSafeRecordId, type LedgerApi } from '../ledger/api.js';
import type { LogLevel } from '../logger.js';
import {
  CI_BRANCH_STATE_EVENT,
  GITLAB_MR_OBSERVED_EVENT,
  gitlabPipelineCiState,
  readGitLabMrObservation,
} from '../review-inputs/ci-evidence.js';
import { parseGitHubPrUrl } from './github-poll.js';
import { isGitHubRemote, parseGitLabMrLink } from './review-path.js';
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
 * (`github.branch-state`, `gitlab.mr-observed`). Nothing polls the ledger.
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
  `Send a JSON object {"reviews":["<review job id>", …],"ci_sha":"<full commit id>","wait_s":<1-${String(REVIEW_WAIT_MAX_S)}>}: ` +
  `at least one of "reviews" and "ci_sha"; "wait_s" defaults to ${String(REVIEW_WAIT_DEFAULT_S)}.`;

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const KEYS = new Set(['reviews', 'ci_sha', 'wait_s']);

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
  const rawWait = body['wait_s'];
  let waitS = REVIEW_WAIT_DEFAULT_S;
  if (rawWait !== undefined) {
    if (typeof rawWait !== 'number' || !Number.isSafeInteger(rawWait) || rawWait < 1 || rawWait > REVIEW_WAIT_MAX_S) {
      throw new ReviewWaitRequestError(`"wait_s" must be a whole number of seconds from 1 to ${String(REVIEW_WAIT_MAX_S)}`);
    }
    waitS = rawWait;
  }
  return { reviews, ciSha, limitMs: waitS * 1000 };
}

/** CI as the pull-request watch last recorded it for a lane. */
export interface CiObservation {
  /** The head the observation is about. */
  readonly sha: string | null;
  /** null: the watch saw the head, but no CI on it yet. */
  readonly state: 'green' | 'pending' | 'failed' | null;
  readonly checks: readonly { readonly name: string; readonly url: string | null }[];
  readonly failures: readonly { readonly name: string; readonly conclusion: string; readonly url: string | null }[];
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The CI observation one recorded event carries, or null when the event is
 * not one or does not parse. The GitHub watch records `github.branch-state`
 * on every change; the GitLab watch records `gitlab.mr-observed`. */
export function ciObservationOf(event: { readonly kind: string; readonly payload: unknown }): CiObservation | null {
  if (event.kind === CI_BRANCH_STATE_EVENT) {
    const payload = record(event.payload);
    if (payload === null) return null;
    const ci = record(payload['ci']);
    if (ci === null) return { sha: text(payload['sha']), state: null, checks: [], failures: [] };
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
    return { sha: text(ci['sha']), state: status, checks, failures };
  }
  if (event.kind === GITLAB_MR_OBSERVED_EVENT) {
    const observation = readGitLabMrObservation(event.payload);
    if (observation === null) return null;
    const pipeline = observation.headPipeline;
    if (pipeline === null) return { sha: observation.headSha, state: null, checks: [], failures: [] };
    const state = gitlabPipelineCiState(pipeline.status);
    const name = `pipeline ${String(pipeline.id)}`;
    return {
      sha: pipeline.sha,
      state,
      checks: [{ name, url: pipeline.webUrl }],
      failures: state === 'failed' ? [{ name, conclusion: pipeline.status, url: pipeline.webUrl }] : [],
    };
  }
  return null;
}

/** The newest CI observation the watch recorded for a lane, of either host. */
export function latestCiObservation(ledger: Pick<LedgerApi, 'latestJobEvent'>, jobId: string): CiObservation | null {
  const github = ledger.latestJobEvent(jobId, CI_BRANCH_STATE_EVENT);
  const gitlab = ledger.latestJobEvent(jobId, GITLAB_MR_OBSERVED_EVENT);
  const newest = github === null ? gitlab : gitlab === null || github.seq > gitlab.seq ? github : gitlab;
  return newest === null ? null : ciObservationOf(newest);
}

/** Whether GC's pull-request watch can see a lane's CI. */
export type CiWatch = { readonly watched: true } | { readonly watched: false; readonly reason: string };

/** Whether the watch reads a lane's CI: it runs only with Silas on and a
 * poll interval above 0, and reads a GitHub pull request (by its link, or by
 * the lane's branch on a GitHub origin) or a GitLab merge request whose link
 * is on the job's record. */
export function laneCiWatch(input: {
  readonly ledger: Pick<LedgerApi, 'getJob' | 'listWorktrees'>;
  readonly pollOn: boolean;
  /** The host of a repository's origin remote, or null when it has none. */
  readonly originHost: (repoPath: string) => string | null;
}, jobId: string): CiWatch {
  if (!input.pollOn) {
    return { watched: false, reason: 'GC does not watch pull requests on this instance: Silas is off, or its poll interval is 0.' };
  }
  const prUrl = input.ledger.getJob(jobId)?.prUrl ?? null;
  if (prUrl !== null) {
    if (parseGitHubPrUrl(prUrl) !== null) return { watched: true };
    const gitlab = parseGitLabMrLink(prUrl);
    if (gitlab?.kind === 'supported') return { watched: true };
    if (gitlab?.kind === 'unsupported-host') {
      return { watched: false, reason: 'the job\'s merge request link is on a host GC sends no token to, so GC does not read its CI.' };
    }
  }
  const lane = input.ledger.listWorktrees({ jobId }).find((row) => row.kind === 'job' && row.status !== 'swept');
  const host = lane === undefined ? null : input.originHost(lane.repoPath);
  if (host !== null && isGitHubRemote(host)) return { watched: true };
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

export interface ReviewWaitRow {
  readonly job_id: string;
  readonly request_id: string;
  readonly state: ReviewRequestState;
  readonly counts_as_coverage: boolean;
  readonly coverage_reason: string;
  readonly reason: string | null;
  readonly queue: ReviewRequestReadback['queue'];
  /** Set once the review is delivered: the reviewer's report is its last
   * message in this session transcript. */
  readonly report: ReviewReportLocation | null;
}

export interface ReviewWaitCi {
  /** The head the lane asked about. */
  readonly sha: string;
  /** `not-observed`: the watch has recorded no CI on that head yet. */
  readonly state: 'green' | 'pending' | 'failed' | 'not-observed';
  /** The head the watch last recorded, which may be another one. */
  readonly observed_sha: string | null;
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

const SETTLED: ReadonlySet<ReviewRequestState> = new Set(['delivered', 'failed', 'stopped']);

function ciRow(sha: string, observation: CiObservation | null): ReviewWaitCi {
  const onHead = observation !== null && observation.sha === sha && observation.state !== null;
  return {
    sha,
    state: onHead ? observation.state! : 'not-observed',
    observed_sha: observation?.sha ?? null,
    checks: onHead ? observation.checks : [],
    failures: onHead ? observation.failures : [],
  };
}

const short = (sha: string): string => sha.slice(0, 12);
const names = (rows: readonly ReviewWaitRow[]): string => rows.map((row) => `"${row.job_id}"`).join(', ');

/** The outcome what the lane named has reached, or null while it is still
 * moving. A review that failed or stopped, or CI that failed, ends the wait
 * at once: the lane acts on it while the rest go on. */
export function reviewWaitOutcome(rows: readonly ReviewWaitRow[], ci: ReviewWaitCi | null): { readonly outcome: ReviewWaitOutcome; readonly detail: string } | null {
  const failed = rows.filter((row) => row.state === 'failed');
  if (failed.length > 0) {
    return {
      outcome: 'review_failed',
      detail: `Review ${names(failed)} ended without a report that counts: replace it with a new request and a new job id, then wait again for the rest.`,
    };
  }
  const stopped = rows.filter((row) => row.state === 'stopped');
  if (stopped.length > 0) {
    return {
      outcome: 'review_stopped',
      detail: `Review ${names(stopped)} stopped (blocked, parked, or never started because a restart interrupted it): ` +
        'report it; never replace it with a duplicate. Operations resumes or bins it.',
    };
  }
  if (ci !== null && ci.state === 'failed') {
    return {
      outcome: 'ci_failed',
      detail: `CI failed on ${short(ci.sha)}: ${ci.failures.map((failure) => `${failure.name} (${failure.conclusion})`).join(', ') || 'see the checks'}.`,
    };
  }
  if (rows.every((row) => SETTLED.has(row.state)) && (ci === null || ci.state === 'green')) {
    const parts = [
      ...(rows.length > 0 ? [rows.length === 1 ? 'The review you named has delivered' : `All ${String(rows.length)} reviews you named have delivered`] : []),
      ...(ci !== null ? [`CI passed on ${short(ci.sha)}`] : []),
    ];
    return { outcome: 'settled', detail: `${parts.join(', and ')}.` };
  }
  return null;
}

function limitDetail(waitS: number, rows: readonly ReviewWaitRow[], ci: ReviewWaitCi | null): string {
  const moving = rows.filter((row) => !SETTLED.has(row.state));
  const parts = moving.map((row) => `"${row.job_id}" is ${row.state}`);
  if (ci !== null && ci.state !== 'green') {
    parts.push(ci.state === 'pending'
      ? `CI on ${short(ci.sha)} is still running`
      : ci.observed_sha !== null && ci.observed_sha !== ci.sha
        ? `GC has not seen CI on ${short(ci.sha)} yet (the last head it saw is ${short(ci.observed_sha)})`
        : `GC has not seen CI on ${short(ci.sha)} yet`);
  }
  return `Nothing you named settled within ${String(waitS)} s (${parts.join('; ')}): call the wait again.`;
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
  /** The newest CI observation recorded for a lane: read once, when a wait starts. */
  readonly latestCi: (jobId: string) => CiObservation | null;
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
    const dirty = new Set<string>();
    let scheduled: ReturnType<typeof setImmediate> | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let unsubscribe: (() => void) | null = null;
    let done = false;

    return new Promise<ReviewWaitAnswer | null>((resolveWait, rejectWait) => {
      const cleanup = (): void => {
        done = true;
        unsubscribe?.();
        if (timer !== null) clearTimeout(timer);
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
          reason: readback.reason,
          queue: readback.queue,
          report: readback.state === 'delivered' ? this.opts.reportOf(id) : null,
        };
      };
      const answer = (outcome: ReviewWaitOutcome, detail: string): ReviewWaitAnswer => ({
        outcome,
        detail,
        waited_ms: Math.max(0, this.now() - started),
        wait_s: waitS,
        reviews: request.reviews.map((id) => rows.get(id)!),
        ci: request.ciSha === null ? null : ciRow(request.ciSha, observation),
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
        const decided = reviewWaitOutcome(request.reviews.map((id) => rows.get(id)!),
          request.ciSha === null ? null : ciRow(request.ciSha, observation));
        if (decided !== null) finish(decided.outcome, decided.detail);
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
      } catch (error) {
        fail(error);
        return;
      }
      if (this.stopped) {
        finish('service_stopping', SERVICE_STOPPING_DETAIL);
        return;
      }
      this.open.add(entry);
      signal?.addEventListener('abort', onAbort, { once: true });
      settle();
      if (done) return;
      timer = setTimeout(() => {
        // An event that has not been read yet still counts.
        if (dirty.size > 0) evaluate();
        if (!done) finish('limit', limitDetail(waitS, request.reviews.map((id) => rows.get(id)!), request.ciSha === null ? null : ciRow(request.ciSha, observation)));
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
