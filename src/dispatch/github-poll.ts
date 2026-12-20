import { spawn } from 'node:child_process';
import { TextDecoder } from 'node:util';
import type { LogLevel } from '../logger.js';
import type {
  EventRecord,
  JobSummary,
  NotificationRouting,
  NotificationSeverity,
  WorktreeRecord,
} from '../ledger/api.js';
import { githubCommitStatusPath, isGitHubRemote } from './review-path.js';
import type { AutoMergeStep } from './auto-merge.js';
import type { HeadChecksStep } from './head-checks.js';
import { isJobTerminal } from '../ledger/states.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * GitHub signal ingestion, POLL-ONLY (owner ruling 2026-09-23; the
 * webhook route is descoped — no tunnel, see README).
 *
 * The Silas watchtower gains a fast `gh`-based poll beside the slow sweep:
 * once per tick it reads the state of every tracked branch through
 * authenticated `gh api` — merged state and mergeable_state from
 * `repos/{owner}/{repo}/pulls`, latest check-run conclusions from
 * `repos/{owner}/{repo}/commits/{sha}/check-runs` — and mechanically applies
 * the state-change mappings:
 *
 *   PR merged            -> live job in-review -> merged + `github.pr-merged`;
 *                           an in-flight observation after binning records
 *                           only a no-effect receipt, never a status hop
 *   PR conflicting       -> `github.pr-conflict` + fyi notification
 *                           (mechanical tier: Silas coordinates the conflict
 *                           integration within his existing mandate — the
 *                           conflict lands in his digest's conflictingPrs
 *                           rows, never as a Gru wake; issue #215)
 *   CI failed (tracked)  -> `github.ci-failed` + notification with the run URL,
 *                           routed by check kind (mechanical -> fyi, Silas may
 *                           act; judgment -> action-required, wake-eligible)
 *   CI green             -> `github.ci-green` review-gate signal event
 *
 * DEDUPE IS BY OBSERVED STATE-CHANGE, NEVER BY RE-APPLICATION: every tick
 * normalizes the observation into a `NormalizedBranchState`, diffs it against
 * the last `github.branch-state` event recorded for the job, and applies only
 * the transitions. A tick whose observation equals the recorded state writes
 * nothing — no event, no notification, no second transition. A restart
 * re-reads the same ledger events, so dedupe survives process restarts.
 *
 * The tier ladder is UNCHANGED (no new autonomy): mechanical bookkeeping and
 * notifications are tier 0/1 acts inside the existing mandate; judgment
 * observations surface as wake-eligible action-required notifications and
 * never auto-act.
 *
 * Rate-limit headroom: every API call goes through a per-tick budget
 * (`GITHUB_POLL_MAX_CALLS_PER_TICK`, default 50). At the default 60 s poll
 * that is at most 3 000 REST calls/hour against the authenticated 5 000/hour
 * GitHub budget — 40 % headroom for reviews, PR registration, and branch
 * operations. A rate-limit response from `gh` aborts the rest of the tick
 * instead of hammering the API; the next tick retries.
 */

/** Default `gh` calls allowed per poll tick (see module headroom note). */
export const GITHUB_POLL_MAX_CALLS_PER_TICK = 50;

/** PRs read per repo per tick — the merge-detection window. A merged tracked
 * PR is always among the most recently UPDATED PRs when it merges; a PR
 * carried in the registry by number is additionally fetched directly if the
 * window misses it. */
export const GITHUB_POLL_MAX_PULLS_PER_REPO = 100;

// ------------------------------------------------------------------
// Repo + raw GitHub shapes
// ------------------------------------------------------------------

export interface RepoRef {
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
}

export function repoFullName(repo: RepoRef): string {
  return `${repo.owner}/${repo.repo}`;
}

/** The open pull requests whose head is `branch` on a lane's origin, for
 * Perkins publication to find a PR its lane opened but never registered.
 * Only a GitHub origin is asked; any other remote fails loud, naming the
 * lane. */
export async function openPullRequestsForBranch(
  api: Pick<GhApiPort, 'listPullsForHead'>,
  input: { readonly repoPath: string; readonly remote: RepoRef | null; readonly branch: string },
): Promise<readonly GhPull[]> {
  if (input.remote === null || !isGitHubRemote(input.remote.host)) {
    throw new GhApiError(`no GitHub remote resolves for lane "${input.repoPath}"`);
  }
  return api.listPullsForHead({ repo: input.remote, head: input.branch });
}

/** Parse an https GitHub pull-request URL into its coordinates. */
export function parseGitHubPrUrl(url: string): { host: string; owner: string; repo: string; number: number } | null {
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return null;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return null;
  }
  const match = /^\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)\/?$/u.exec(parsed.pathname);
  if (match === null || !isGitHubRemote(parsed.host)) return null;
  return { host: parsed.host, owner: match[1]!, repo: match[2]!, number: Number(match[3]) };
}

/** One pull request as the poll consumes it (list or detail endpoint). */
export interface GhPull {
  readonly number: number;
  readonly headRef: string;
  readonly headSha: string | null;
  readonly state: string;
  readonly merged: boolean;
  readonly mergeableState: string | null;
  readonly mergeCommitSha: string | null;
  readonly url: string | null;
  /** Whether the pull request is a draft; absent when the read did not say
   * (an automatic merge then refuses, #702). */
  readonly draft?: boolean;
  /** The branch the pull request merges into (`base.ref`); absent or null
   * when the read did not say. */
  readonly baseRef?: string | null;
  /** The target repository's default branch; absent when the read did not
   * say. */
  readonly defaultBranch?: string | null;
  /** The pull request's title; absent when the read did not say (#712
   * matches a revert squash-merged under its title only). */
  readonly title?: string;
}

/** One check run as the poll consumes it. */
export interface GhCheckRun {
  readonly name: string;
  readonly status: string;
  readonly conclusion: string | null;
  readonly url: string | null;
  /** The check run's id, when the host sent it (needed to read annotations). */
  readonly id?: number | null;
  /** How many annotations the check run carries, when the host sent it. */
  readonly annotationCount?: number;
  /** The check run's own output title, summary and text, when it sent any. */
  readonly output?: string | null;
  /** The check run's annotation messages, when read. */
  readonly annotations?: readonly string[];
}

/** One pull-request conversation comment (the issues comments endpoint). */
/** One legacy commit status (the combined status endpoint's newest per
 * context): `success`, `pending`, `failure` or `error`. */
export interface GhCommitStatus {
  readonly context: string;
  readonly state: string;
}

/** Everything CI reported on one head, with GitHub's own totals so a reader
 * can tell a complete answer from one page of it (#702). */
export interface GhHeadChecks {
  readonly checkRuns: readonly GhCheckRun[];
  readonly checkRunTotal: number;
  readonly statuses: readonly GhCommitStatus[];
  readonly statusTotal: number;
}

/** One submitted review on a pull request. */
export interface GhPullReview {
  readonly id: number;
  readonly user: string | null;
  /** `APPROVED`, `CHANGES_REQUESTED`, `COMMENTED`, `DISMISSED`, `PENDING`. */
  readonly state: string;
  readonly submittedAt: string | null;
}

/** What GitHub answered a merge request with. */
export interface GhMergeResult {
  readonly merged: boolean;
  readonly sha: string | null;
  readonly message: string;
}

/** The reads and the one write an automatic merge needs (#702; real
 * implementation: {@link GhCliApi}). */
/** A merge base and the target branch tip it was computed against. */
export interface GhMergeBase {
  readonly mergeBase: string;
  readonly targetTip: string;
}

export interface GhMergePort {
  /** Check runs and commit statuses on `sha`, with GitHub's totals. */
  readHeadChecks(input: { readonly repo: RepoRef; readonly sha: string }): Promise<GhHeadChecks>;
  /** Every submitted review, oldest first. Fails loud past what it reads. */
  listPullReviews(input: { readonly repo: RepoRef; readonly number: number }): Promise<readonly GhPullReview[]>;
  /** The merge base of `head` with the tip of branch `base`, as GitHub
   * computes it (the compare endpoint), and that tip. */
  mergeBase(input: { readonly repo: RepoRef; readonly base: string; readonly head: string }): Promise<GhMergeBase>;
  /** Merge the pull request with a merge commit, only while its head is
   * still `sha` (GitHub refuses it otherwise). */
  mergePull(input: { readonly repo: RepoRef; readonly number: number; readonly sha: string }): Promise<GhMergeResult>;
}

export interface GhIssueComment {
  readonly id: number;
  readonly body: string;
  readonly url: string | null;
  /** When GitHub created it (`created_at`); null when it does not say. */
  readonly createdAt: string | null;
}

/** The outbound GitHub port (real implementation: {@link GhCliApi}). */
export interface GhApiPort {
  listPulls(input: { readonly repo: RepoRef; readonly limit: number }): Promise<readonly GhPull[]>;
  /** Open pulls whose head branch is `head` — the `gh pr list --repo <repo>
   * --head <branch> --state open` filter the delivered→PR registration rule
   * (issue #243) asks through this port instead of shelling out itself. The
   * API filters head by `owner:branch`, so the repo's owner is part of the
   * query, never assumed from the branch name. */
  listPullsForHead(input: { readonly repo: RepoRef; readonly head: string }): Promise<readonly GhPull[]>;
  getPull(input: { readonly repo: RepoRef; readonly number: number }): Promise<GhPull>;
  listCheckRuns(input: { readonly repo: RepoRef; readonly sha: string }): Promise<readonly GhCheckRun[]>;
  /** One check run's annotation messages, for a job that never started; the
   * annotations endpoint. Optional: a stand-in without it reads none. */
  listCheckRunAnnotations?(input: { readonly repo: RepoRef; readonly checkRunId: number }): Promise<readonly string[]>;
  /** Post one conversation comment on a pull request; the created comment. */
  commentOnPull(input: { readonly repo: RepoRef; readonly number: number; readonly body: string }): Promise<GhIssueComment>;
  /** Every conversation comment on a pull request, oldest first. Fails loud
   * when the history is longer than the adapter reads: absence is then unknown. */
  listIssueComments(input: { readonly repo: RepoRef; readonly number: number }): Promise<readonly GhIssueComment[]>;
}

// ------------------------------------------------------------------
// Normalized branch state (the dedupe cursor) + pure mapping
// ------------------------------------------------------------------

export type CiStatus = 'pending' | 'failed' | 'green';
/** Mechanical failures are tier 0/1 (fixable within the lane mandate);
 * judgment failures are tier 2 and surface wake-eligible. */
export type CiFailureTier = 'mechanical' | 'judgment';

export interface CiFailure {
  readonly name: string;
  readonly conclusion: string;
  readonly url: string | null;
  /** The host's own words for a job that never started (GitHub's
   * annotation), when it sent any. */
  readonly annotation?: string | null;
  /** The check run's id and annotation count, when the host sent them: the
   * branch-state cursor skips re-reading an annotation it already has. */
  readonly checkRunId?: number | null;
  readonly annotationCount?: number;
}

/** One completed check run's identity (name + optional run/details URL). */
export interface CiCheckRun {
  readonly name: string;
  readonly url: string | null;
}

export interface CiState {
  readonly sha: string;
  readonly status: CiStatus;
  /** Stable identity of the FAILING set (sorted names) — extending the set
   * is a state change; a flaky re-run of the same checks is not. */
  readonly signature: string;
  readonly failures: readonly CiFailure[];
  readonly checks: readonly string[];
  /** Completed check-run identities with their URLs when the host exposed
   * them. Present on freshly summarized states; absent on legacy payloads. */
  readonly runs?: readonly CiCheckRun[];
}

export interface NormalizedBranchState {
  readonly sha: string | null;
  readonly merged: boolean;
  /** The PR's observed open/closed status (null = not observed this
   * tick and never before). A CLOSED pull is a state change even when
   * unmerged — closed-without-merge must never keep masquerading as an
   * open obligation (FOR YOU r1: carry it, compare it, project on it). */
  readonly prOpen: boolean | null;
  readonly mergeableState: string | null;
  readonly ci: CiState | null;
  readonly prNumber: number | null;
  readonly prUrl: string | null;
  readonly mergeCommitSha: string | null;
}

/** One tick's observation of a tracked branch (PR + CI may be partial). */
export interface BranchObservation {
  readonly pull: GhPull | null;
  /** null = CI not observed this tick (no sha, merged, or a fetch failure) —
   * carry-forward rules keep the previous state rather than inventing one. */
  readonly ci: CiState | null;
}

const FAILURE_CONCLUSIONS: ReadonlySet<string> = new Set([
  'failure',
  'timed_out',
  'cancelled',
  'action_required',
  'stale',
]);

const MAX_CHECK_ANNOTATION_CHARS = 1000;
const MAX_CHECK_ANNOTATIONS = 20;
const MAX_FAILURE_ANNOTATION_CHARS = 2000;

/** Host text as one bounded, control-free line. */
function cleanCheckText(raw: string, max = MAX_CHECK_ANNOTATION_CHARS): string {
  const cleaned = raw.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return [...cleaned].slice(0, max).join('');
}

/** Summarize latest check runs into the CI state (null = no runs observed). */
export function summarizeCheckRuns(sha: string, runs: readonly GhCheckRun[]): CiState | null {
  if (runs.length === 0) return null;
  const failures: CiFailure[] = runs
    .filter((run) => run.conclusion !== null && FAILURE_CONCLUSIONS.has(run.conclusion))
    .map((run) => {
      const parts = [run.output ?? '', ...(run.annotations ?? []).slice(0, MAX_CHECK_ANNOTATIONS)]
        .map((part) => cleanCheckText(part))
        .filter((part) => part !== '');
      const annotation = cleanCheckText(parts.join(' '), MAX_FAILURE_ANNOTATION_CHARS);
      return {
        name: run.name, conclusion: run.conclusion as string, url: run.url,
        ...(annotation === '' ? {} : { annotation }),
        ...(run.id === undefined || run.id === null ? {} : { checkRunId: run.id }),
        ...(run.annotationCount === undefined ? {} : { annotationCount: run.annotationCount }),
      };
    });
  const pending = runs.some((run) => run.status !== 'completed');
  const completed = runs
    .filter((run) => run.status === 'completed')
    .map((run) => ({ name: run.name, url: run.url }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  const checks = completed.map((run) => run.name);
  const signature = failures.map((failure) => failure.name).sort().join('|');
  if (failures.length > 0) return { sha, status: 'failed', signature, failures, checks, runs: completed };
  if (pending) return { sha, status: 'pending', signature: '', failures: [], checks, runs: completed };
  return { sha, status: 'green', signature: '', failures: [], checks, runs: completed };
}

/** Mechanical checks are build/test/lint-style kinds a lane can fix; every
 * other kind (review gates, scans, deploys) is judgment — fail toward
 * attention, per the notification center's routing doctrine. */
const MECHANICAL_CHECK_PATTERN = /(build|test|lint|type|compile|check|ci|suite|format|unit|integration|e2e)/iu;

export function classifyCheck(name: string): CiFailureTier {
  return MECHANICAL_CHECK_PATTERN.test(name) ? 'mechanical' : 'judgment';
}

/** The tier of a failing set: one judgment failure makes the whole incident
 * judgment (never quietly mechanical). */
export function ciFailureTier(failures: readonly CiFailure[]): CiFailureTier {
  return failures.some((failure) => classifyCheck(failure.name) === 'judgment') ? 'judgment' : 'mechanical';
}

/**
 * Carry-forward normalization. Rules, each pinned by tests:
 * - merged is monotonic once observed;
 * - sha/prNumber/prUrl/mergeCommitSha carry past observations forward when
 *   this tick did not see the PR (window miss or fetch failure);
 * - prOpen reflects the observed open/closed status and carries forward
 *   only while the pull was not seen this tick;
 * - mergeableState 'unknown'/absent is NOT a state change (GitHub computes
 *   it asynchronously) — the previous value persists ONLY while the head
 *   sha is unchanged: a moved head invalidates the old conclusion (fail
 *   closed until mergeability is observed for the NEW head) — a 'clean'
 *   read for the old head must never certify the new one (FOR YOU r1);
 * - CI carries only for the same sha: a moved head resets CI to "unobserved"
 *   rather than mislabeling the old conclusion.
 */
export function nextBranchState(
  prev: NormalizedBranchState | null,
  obs: BranchObservation,
): NormalizedBranchState {
  const pull = obs.pull;
  const sha = pull?.headSha ?? prev?.sha ?? null;
  const merged = pull?.merged === true || prev?.merged === true;
  const prOpen =
    pull === null
      ? prev?.prOpen ?? null
      : pull.state === 'open'
        ? true
        : pull.state === 'closed'
          ? false
          : prev?.prOpen ?? null;
  const rawMergeable = pull?.mergeableState ?? null;
  // Head-invalidation: carry the previous mergeability only when the head
  // did not move (a never-observed sha is not a move — the async-unknown
  // retry keeps its pinned same-PR behavior). An unknown value at a NEW
  // head yields null — the board fails closed on anything but 'clean'.
  const observedHead = pull?.headSha ?? null;
  const headMoved = observedHead !== null && prev?.sha != null && observedHead !== prev.sha;
  const mergeableState =
    rawMergeable !== null && rawMergeable !== 'unknown'
      ? rawMergeable
      : headMoved
        ? null
        : prev?.mergeableState ?? null;
  const ci = obs.ci ?? (prev?.ci != null && prev.ci.sha === sha ? prev.ci : null);
  return {
    sha,
    merged,
    prOpen,
    mergeableState,
    ci,
    prNumber: pull?.number ?? prev?.prNumber ?? null,
    prUrl: pull?.url ?? prev?.prUrl ?? null,
    mergeCommitSha: pull?.mergeCommitSha ?? prev?.mergeCommitSha ?? null,
  };
}

export function sameBranchState(left: NormalizedBranchState | null, right: NormalizedBranchState): boolean {
  if (left === null) return false;
  return (
    left.sha === right.sha &&
    left.merged === right.merged &&
    left.prOpen === right.prOpen &&
    left.mergeableState === right.mergeableState &&
    left.prNumber === right.prNumber &&
    left.prUrl === right.prUrl &&
    left.mergeCommitSha === right.mergeCommitSha &&
    sameCiState(left.ci, right.ci)
  );
}

function sameCiState(left: CiState | null, right: CiState | null): boolean {
  if (left === null || right === null) return left === right;
  return left.sha === right.sha && left.status === right.status && left.signature === right.signature && sameRunLinks(left, right);
}

/** A re-run on the same head that ended the same way has new links (#704):
 * a failure whose failing checks' own links changed, or a pass whose run
 * links changed, is recorded, so a lane waiting for the re-run sees it. Other
 * checks finishing after an early failure leave the failure as it was. It
 * applies no new signal (`diffBranchState` compares status and the failing
 * set). A pending state, and a legacy record without links, compare equal. */
function sameRunLinks(left: CiState, right: CiState): boolean {
  if (left.status === 'pending' || left.runs === undefined || right.runs === undefined) return true;
  const key = (runs: readonly CiCheckRun[]): string => runs.map((run) => `${run.name}\u0000${run.url ?? ''}`).sort().join('\n');
  const failureKey = (runs: readonly CiFailure[]): string => runs.map((run) => `${run.name}\u0000${run.url ?? ''}\u0000${run.annotation ?? ''}\u0000${run.checkRunId ?? ''}\u0000${run.annotationCount ?? ''}`).sort().join('\n');
  if (left.status === 'failed') return failureKey(left.failures) === failureKey(right.failures);
  return key(left.runs) === key(right.runs);
}

// ------------------------------------------------------------------
// Signals (the applied transitions)
// ------------------------------------------------------------------

export interface GitHubSignalContext {
  readonly jobId: string;
  readonly repo: RepoRef;
  readonly branch: string;
}

interface GitHubSignalBase extends GitHubSignalContext {
  readonly prNumber: number | null;
  readonly prUrl: string | null;
  readonly sha: string | null;
}

export interface PrMergedSignal extends GitHubSignalBase {
  readonly kind: 'pr-merged';
  readonly mergeCommitSha: string | null;
}

export interface PrConflictSignal extends GitHubSignalBase {
  readonly kind: 'pr-conflict';
  readonly mergeableState: 'dirty';
}

export interface CiFailedSignal extends GitHubSignalBase {
  readonly kind: 'ci-failed';
  readonly sha: string;
  readonly tier: CiFailureTier;
  readonly failures: readonly CiFailure[];
}

export interface CiGreenSignal extends GitHubSignalBase {
  readonly kind: 'ci-green';
  readonly sha: string;
  readonly checks: readonly string[];
  /** Completed check-run identities/URLs when observed. */
  readonly runs?: readonly CiCheckRun[];
}

export type GitHubSignal = PrMergedSignal | PrConflictSignal | CiFailedSignal | CiGreenSignal;

/**
 * The state-change mappings, pure: every signal is a transition of the
 * normalized state, and every transition fires exactly once per change —
 * merged (first merge observed), conflict (state becomes dirty), CI failed
 * (sha moved OR the failing set changed), CI green (green on a sha/status
 * not already green).
 */
export function diffBranchState(
  context: GitHubSignalContext,
  prev: NormalizedBranchState | null,
  next: NormalizedBranchState,
): readonly GitHubSignal[] {
  const base = {
    jobId: context.jobId,
    repo: context.repo,
    branch: context.branch,
    prNumber: next.prNumber,
    prUrl: next.prUrl,
    sha: next.sha,
  };
  const signals: GitHubSignal[] = [];
  if (next.merged && prev?.merged !== true) {
    signals.push({ kind: 'pr-merged', ...base, mergeCommitSha: next.mergeCommitSha });
  }
  if (next.mergeableState === 'dirty' && prev?.mergeableState !== 'dirty') {
    signals.push({ kind: 'pr-conflict', ...base, mergeableState: 'dirty' });
  }
  const ci = next.ci;
  if (ci !== null && ci.status === 'failed') {
    const alreadyApplied =
      prev?.ci != null && prev.ci.sha === ci.sha && prev.ci.status === 'failed' && prev.ci.signature === ci.signature;
    if (!alreadyApplied) {
      signals.push({
        kind: 'ci-failed',
        ...base,
        sha: ci.sha,
        tier: ciFailureTier(ci.failures),
        failures: ci.failures,
      });
    }
  }
  if (ci !== null && ci.status === 'green') {
    const alreadyApplied = prev?.ci != null && prev.ci.sha === ci.sha && prev.ci.status === 'green';
    if (!alreadyApplied) {
      signals.push({ kind: 'ci-green', ...base, sha: ci.sha, checks: ci.checks, ...(ci.runs !== undefined ? { runs: ci.runs } : {}) });
    }
  }
  return signals;
}

// ------------------------------------------------------------------
// Tracked lanes (from the ledger + the lane's git remote)
// ------------------------------------------------------------------

export interface TrackedLane {
  readonly jobId: string;
  readonly repo: RepoRef;
  readonly branch: string;
  readonly prNumber: number | null;
  readonly prUrl: string | null;
}

export type LaneRemoteResolver = (repoPath: string) => { host: string; owner: string; repo: string } | null;

export interface TrackedLaneLedger {
  listJobs(): readonly JobSummary[];
  listWorktrees(opts?: { jobId?: string }): readonly WorktreeRecord[];
}

const TRACKABLE_STATUSES: ReadonlySet<string> = new Set([
  'working',
  'delivered',
  'in-review',
  'blocked',
  'parked',
]);

/**
 * Every open job lane on a GitHub repo. The repo comes from the recorded PR
 * URL when one exists, else from the lane's git origin remote. Lanes without
 * either, or on non-GitHub hosts, are not trackable and are skipped.
 */
export function trackedLanes(input: {
  readonly ledger: TrackedLaneLedger;
  readonly resolveRemote: LaneRemoteResolver;
}): readonly TrackedLane[] {
  const lanes: TrackedLane[] = [];
  const seen = new Set<string>();
  const jobs = [...input.ledger.listJobs()].sort((a, b) => a.id.localeCompare(b.id));
  for (const job of jobs) {
    if (!TRACKABLE_STATUSES.has(job.status)) continue;
    const laneRecord = input.ledger
      .listWorktrees({ jobId: job.id })
      .find((candidate) => candidate.kind === 'job' && candidate.status !== 'swept');
    const prFromUrl = job.prUrl !== null ? parseGitHubPrUrl(job.prUrl) : null;
    let repo: RepoRef | null = prFromUrl !== null ? { host: prFromUrl.host, owner: prFromUrl.owner, repo: prFromUrl.repo } : null;
    if (repo === null && laneRecord !== undefined) {
      const remote = input.resolveRemote(laneRecord.repoPath);
      if (remote !== null && isGitHubRemote(remote.host)) repo = { host: remote.host, owner: remote.owner, repo: remote.repo };
    }
    if (repo === null) continue;
    const branch = laneRecord?.branch ?? `gru/${job.id}`;
    const key = `${repo.host}/${repoFullName(repo)}#${branch}`;
    if (seen.has(key)) continue;
    seen.add(key);
    lanes.push({
      jobId: job.id,
      repo,
      branch,
      prNumber: prFromUrl?.number ?? null,
      prUrl: job.prUrl,
    });
  }
  return lanes;
}

// ------------------------------------------------------------------
// gh CLI adapter
// ------------------------------------------------------------------

export class GhApiError extends Error {
  /** The raw failure detail the message was composed from (gh stderr or a
   * spawn/timeout detail), kept separate from the annotated label so
   * classification can never read repository names as provider semantics. */
  readonly causeText: string | null;

  constructor(message: string, causeText: string | null = null) {
    super(message);
    this.name = 'GhApiError';
    this.causeText = causeText;
  }
}

/** The HTTP status GitHub answered a failed `gh api` call with, as gh
 * prints it in stderr (`… (HTTP 403)`, kept as {@link GhApiError.causeText});
 * null for any other error, or when gh named no status. */
export function ghHttpStatus(error: unknown): number | null {
  if (!(error instanceof GhApiError) || error.causeText === null) return null;
  const status = /\(HTTP (\d{3})\)/u.exec(error.causeText);
  return status === null ? null : Number(status[1]);
}

/** A rate-limit response — the tick must stop calling, never hammer. */
export class GhRateLimitedError extends GhApiError {
  constructor(message: string, causeText: string | null = null) {
    super(message, causeText);
    this.name = 'GhRateLimitedError';
  }
}

/** A gh run the runner killed at its time bound (`timedOut`). Every reader
 * of GhApiError is unchanged, its `name` included (intake records the name
 * as a gap code); a caller that acts per host (Silas's delivered-branch
 * discovery) tells it apart with `instanceof` and names it a timeout. */
export class GhTimeoutError extends GhApiError {}

/** GitHub's throttling texts: a primary or secondary rate limit, the abuse
 * detection mechanism, and content created too fast (`422 … was submitted
 * too quickly`). */
const GH_THROTTLED = /rate limit|abuse detection|submitted too quickly|secondary rate/iu;

/** A rate limit or other throttling, whatever status GitHub answered it
 * with (a secondary limit on content creation answers `HTTP 403`, content
 * created too fast `HTTP 422`): a caller retries it later and never reads
 * it as a refusal for good. */
export function ghRateLimited(error: unknown): boolean {
  return error instanceof GhRateLimitedError || (error instanceof GhApiError && error.causeText !== null && GH_THROTTLED.test(error.causeText));
}

/** Per-tick call budget exhausted — the rest of the tick defers. */
export class GhBudgetExceededError extends GhApiError {
  constructor(message: string) {
    super(message);
    this.name = 'GhBudgetExceededError';
  }
}

export interface GhCommandResult {
  /** Exit code; -1 when the process could not run (spawn error/timeout). */
  readonly status: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
  /** Set only when the runner killed the command at its time bound, so a
   * caller can name a timeout without reading the error text. */
  readonly timedOut?: true;
}

export type GhCommandRunner = (args: readonly string[]) => Promise<GhCommandResult>;

const GH_COMMAND_TIMEOUT_MS = 30_000;
const GH_MAX_OUTPUT_BYTES = 16 * 1024 * 1024;

export interface GhRunnerLimits {
  readonly maxOutputBytes?: number;
  readonly maxStderrBytes?: number;
  readonly timeoutMs?: number;
  /** Intake requires exact UTF-8; ordinary shared callers retain replacement decoding. */
  readonly strictUtf8?: boolean;
}

/** Spawn the real `gh` binary; byte-bounded output, timeout kills loud.
 * Decode only complete byte buffers: OS chunks may split UTF-8 codepoints. */
export function defaultGhRunner(binary = 'gh', limits: GhRunnerLimits = {}): GhCommandRunner {
  const maxOutputBytes = limits.maxOutputBytes ?? GH_MAX_OUTPUT_BYTES;
  const maxStderrBytes = limits.maxStderrBytes ?? GH_MAX_OUTPUT_BYTES;
  const timeoutMs = limits.timeoutMs ?? GH_COMMAND_TIMEOUT_MS;
  for (const value of [maxOutputBytes, maxStderrBytes, timeoutMs]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new RangeError('gh runner limits must be positive safe integers');
  }
  return (args) =>
    new Promise<GhCommandResult>((resolve) => {
      let settled = false;
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      const captured = (): { stdout: string; stderr: string; error?: string } => {
        const bytes = Buffer.concat(stdout, stdoutBytes);
        const errorText = Buffer.concat(stderr, stderrBytes).toString('utf8');
        try {
          return { stdout: limits.strictUtf8 === true ? new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) : bytes.toString('utf8'), stderr: errorText };
        } catch {
          return { stdout: '', stderr: errorText, error: 'gh api output is not valid UTF-8; no exact text snapshot can be captured' };
        }
      };
      const child = spawn(binary, [...args], { stdio: ['ignore', 'pipe', 'pipe'] });
      const finish = (result: GhCommandResult): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        const output = captured();
        finish({ status: -1, ...output, error: `gh api timed out after ${timeoutMs} ms${output.error === undefined ? '' : `; ${output.error}`}`, timedOut: true });
      }, timeoutMs);
      child.stdout.on('data', (chunk: Buffer) => {
        if (settled) return;
        if (stdoutBytes + chunk.length > maxOutputBytes) {
          child.kill('SIGKILL');
          // A truncated response is not an exact source snapshot.
          finish({ status: -1, stdout: '', stderr: Buffer.concat(stderr, stderrBytes).toString('utf8'), error: `gh api output exceeds ${maxOutputBytes} bytes` });
          return;
        }
        stdout.push(chunk);
        stdoutBytes += chunk.length;
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (settled || stderrBytes >= maxStderrBytes) return;
        const bounded = chunk.subarray(0, maxStderrBytes - stderrBytes);
        stderr.push(Buffer.from(bounded));
        stderrBytes += bounded.length;
      });
      child.on('error', (error) => {
        finish({ status: -1, stdout: '', stderr: '', error: String(error) });
      });
      child.on('close', (code) => {
        if (!settled) {
          const output = captured();
          if (output.error !== undefined && code !== null && code !== 0) {
            // Preserve failed-CLI stderr/rate-limit classification, but never
            // return unrepresentable stdout as an exact source snapshot.
            finish({ status: code, stdout: '', stderr: output.stderr });
          } else finish({ status: output.error === undefined ? code ?? -1 : -1, ...output });
        }
      });
    });
}

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** Read one `gh api` JSON document with the shared fail-loud rules: a
 * spawn/unavailable failure is named, a rate-limit response is classified
 * so the caller can abort instead of hammering, and invalid JSON is a hard
 * error. Used by the tracked-lane signal poll and the repository overview
 * (one seam, one classification). */
export async function ghApiJson(
  run: GhCommandRunner,
  binary: string,
  label: string,
  host: string,
  path: string,
): Promise<unknown> {
  return ghResultJson(await run(['api', '--hostname', host, path]), binary, label);
}

/** POST one `gh api` request with raw string fields (`-f key=value`: never
 * read as a file or typed value) under the same fail-loud rules as
 * {@link ghApiJson}; the response document. */
export async function ghApiPostJson(
  run: GhCommandRunner,
  binary: string,
  label: string,
  host: string,
  path: string,
  fields: Readonly<Record<string, string>>,
): Promise<unknown> {
  return ghApiWriteJson(run, binary, label, host, 'POST', path, fields);
}

/** One writing `gh api` request (`POST`, `PUT`) with raw string fields,
 * under the rules of {@link ghApiPostJson}. */
export async function ghApiWriteJson(
  run: GhCommandRunner,
  binary: string,
  label: string,
  host: string,
  method: 'POST' | 'PUT',
  path: string,
  fields: Readonly<Record<string, string>>,
): Promise<unknown> {
  const raw = Object.entries(fields).flatMap(([key, value]) => ['-f', `${key}=${value}`]);
  return ghResultJson(await run(['api', '--hostname', host, '--method', method, path, ...raw]), binary, label);
}

function ghResultJson(result: GhCommandResult, binary: string, label: string): unknown {
  if (result.status !== 0) {
    const stderr = result.stderr.trim().slice(0, 300);
    if (result.error !== undefined && result.error !== '') {
      if (result.timedOut === true) throw new GhTimeoutError(`${label}: gh is unavailable (${result.error})`, result.error);
      throw new GhApiError(`${label}: gh is unavailable (${result.error})`, result.error);
    }
    if (/rate limit/i.test(stderr)) {
      throw new GhRateLimitedError(`${label}: GitHub rate limit (${stderr})`, stderr);
    }
    throw new GhApiError(`${label}: ${binary} exited ${result.status}: ${stderr}`, stderr);
  }
  try {
    return JSON.parse(result.stdout) as unknown;
  } catch (error) {
    throw new GhApiError(`${label}: gh returned invalid JSON (${String(error)})`);
  }
}

function strOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Map a raw pulls JSON object; null when the entry carries no usable head
 * (e.g. a deleted fork head) — the entry is then simply not observable. */
function mapPull(value: unknown): GhPull | null {
  const raw = record(value);
  if (raw === null) return null;
  const number = numOrNull(raw['number']);
  const head = record(raw['head']);
  const headRef = head !== null ? strOrNull(head['ref']) : null;
  if (number === null || headRef === null) return null;
  const base = record(raw['base']);
  const baseRef = base !== null ? strOrNull(base['ref']) : null;
  const baseRepo = base !== null ? record(base['repo']) : null;
  const defaultBranch = baseRepo !== null ? strOrNull(baseRepo['default_branch']) : null;
  return {
    number,
    headRef,
    headSha: head !== null ? strOrNull(head['sha']) : null,
    state: strOrNull(raw['state']) ?? 'unknown',
    merged: raw['merged_at'] !== null && raw['merged_at'] !== undefined,
    mergeableState: strOrNull(raw['mergeable_state']),
    mergeCommitSha: strOrNull(raw['merge_commit_sha']),
    url: strOrNull(raw['html_url']),
    ...(typeof raw['draft'] === 'boolean' ? { draft: raw['draft'] } : {}),
    ...(baseRef !== null ? { baseRef } : {}),
    ...(defaultBranch !== null ? { defaultBranch } : {}),
    ...(typeof raw['title'] === 'string' ? { title: raw['title'] } : {}),
  };
}

function mapCheckRun(value: unknown): GhCheckRun | null {
  const raw = record(value);
  if (raw === null) return null;
  const name = strOrNull(raw['name']);
  if (name === null) return null;
  const id = numOrNull(raw['id']);
  const output = record(raw['output']);
  const annotationCount = output !== null ? numOrNull(output['annotations_count']) : null;
  const outputText = output === null
    ? ''
    : cleanCheckText([strOrNull(output['title']), strOrNull(output['summary']), strOrNull(output['text'])]
      .filter((part): part is string => part !== null && part.trim() !== '')
      .map((part) => cleanCheckText(part))
      .filter((part) => part !== '')
      .join(' '));
  return {
    name,
    status: strOrNull(raw['status']) ?? 'unknown',
    conclusion: strOrNull(raw['conclusion']),
    url: strOrNull(raw['details_url']) ?? strOrNull(raw['html_url']),
    ...(id === null ? {} : { id }),
    ...(annotationCount === null ? {} : { annotationCount }),
    ...(outputText === '' ? {} : { output: outputText }),
  };
}

/**
 * The real port: `gh api` with `--hostname` (GitHub Enterprise-safe, the
 * same discipline as the Perkins verdict poster). Query parameters ride the
 * URL; responses are parsed as JSON with a fail-loud shape check.
 */
export class GhCliApi implements GhApiPort, GhMergePort {
  constructor(
    private readonly run: GhCommandRunner = defaultGhRunner(),
    private readonly binary = 'gh',
  ) {}

  private async apiJson(label: string, repo: RepoRef, path: string): Promise<unknown> {
    return ghApiJson(this.run, this.binary, label, repo.host, path);
  }

  async listPulls(input: { readonly repo: RepoRef; readonly limit: number }): Promise<readonly GhPull[]> {
    const path =
      `repos/${input.repo.owner}/${input.repo.repo}/pulls` +
      `?state=all&sort=updated&direction=desc&per_page=${input.limit}`;
    const parsed = await this.apiJson(`list pulls ${repoFullName(input.repo)}`, input.repo, path);
    if (!Array.isArray(parsed)) {
      throw new GhApiError(`list pulls ${repoFullName(input.repo)}: expected a JSON array`);
    }
    return parsed.map(mapPull).filter((pull): pull is GhPull => pull !== null);
  }

  async listPullsForHead(input: { readonly repo: RepoRef; readonly head: string }): Promise<readonly GhPull[]> {
    const path =
      `repos/${input.repo.owner}/${input.repo.repo}/pulls` +
      `?state=open&per_page=20&head=${encodeURIComponent(`${input.repo.owner}:${input.head}`)}`;
    const parsed = await this.apiJson(`list pulls head ${repoFullName(input.repo)}#${input.head}`, input.repo, path);
    if (!Array.isArray(parsed)) {
      throw new GhApiError(`list pulls head ${repoFullName(input.repo)}: expected a JSON array`);
    }
    return parsed.map(mapPull).filter((pull): pull is GhPull => pull !== null);
  }

  async getPull(input: { readonly repo: RepoRef; readonly number: number }): Promise<GhPull> {
    const path = `repos/${input.repo.owner}/${input.repo.repo}/pulls/${input.number}`;
    const parsed = await this.apiJson(`get pull ${repoFullName(input.repo)}#${input.number}`, input.repo, path);
    const pull = mapPull(parsed);
    if (pull === null) {
      throw new GhApiError(`get pull ${repoFullName(input.repo)}#${input.number}: malformed pull object`);
    }
    return pull;
  }

  async listCheckRuns(input: { readonly repo: RepoRef; readonly sha: string }): Promise<readonly GhCheckRun[]> {
    const path =
      `repos/${input.repo.owner}/${input.repo.repo}/commits/${input.sha}/check-runs` +
      `?per_page=100&filter=latest`;
    const parsed = await this.apiJson(`check runs ${repoFullName(input.repo)}@${input.sha.slice(0, 12)}`, input.repo, path);
    const wrapper = record(parsed);
    const runs = wrapper !== null ? wrapper['check_runs'] : null;
    if (!Array.isArray(runs)) {
      throw new GhApiError(`check runs ${repoFullName(input.repo)}: response carries no check_runs array`);
    }
    return runs.map(mapCheckRun).filter((run): run is GhCheckRun => run !== null);
  }

  async listCheckRunAnnotations(input: { readonly repo: RepoRef; readonly checkRunId: number }): Promise<readonly string[]> {
    const label = `check run annotations ${repoFullName(input.repo)}#${String(input.checkRunId)}`;
    const parsed = await this.apiJson(label, input.repo,
      `repos/${input.repo.owner}/${input.repo.repo}/check-runs/${String(input.checkRunId)}/annotations?per_page=100`);
    if (!Array.isArray(parsed)) throw new GhApiError(`${label}: expected a JSON array`);
    const out: string[] = [];
    for (const value of parsed) {
      const raw = record(value);
      const message = raw !== null ? strOrNull(raw['message']) : null;
      const cleaned = message === null ? '' : cleanCheckText(message);
      if (cleaned === '') continue;
      out.push(cleaned);
      if (out.length >= MAX_CHECK_ANNOTATIONS) break;
    }
    return out;
  }

  async readHeadChecks(input: { readonly repo: RepoRef; readonly sha: string }): Promise<GhHeadChecks> {
    const label = `head checks ${repoFullName(input.repo)}@${input.sha.slice(0, 12)}`;
    const runs = record(await this.apiJson(label, input.repo,
      `repos/${input.repo.owner}/${input.repo.repo}/commits/${input.sha}/check-runs?per_page=100&filter=latest`));
    const runList = runs !== null ? runs['check_runs'] : null;
    const runTotal = runs !== null ? numOrNull(runs['total_count']) : null;
    if (!Array.isArray(runList) || runTotal === null) throw new GhApiError(`${label}: the check-run answer carries no check_runs array or total_count`);
    // The combined status (the endpoint #635's review-gate count reads):
    // GitHub's newest status per context.
    const combined = record(await this.apiJson(label, input.repo, `${githubCommitStatusPath(input.repo.owner, input.repo.repo, input.sha)}?per_page=100`));
    const statusList = combined !== null ? combined['statuses'] : null;
    const statusTotal = combined !== null ? numOrNull(combined['total_count']) : null;
    if (!Array.isArray(statusList) || statusTotal === null) throw new GhApiError(`${label}: the combined status carries no statuses array or total_count`);
    const statuses = statusList.map((value) => {
      const raw = record(value);
      const context = raw !== null ? strOrNull(raw['context']) : null;
      const state = raw !== null ? strOrNull(raw['state']) : null;
      return context === null || state === null ? null : { context, state };
    });
    const checkRuns = runList.map(mapCheckRun);
    // A malformed entry is never dropped: it could be the failing one.
    if (statuses.includes(null) || checkRuns.includes(null)) throw new GhApiError(`${label}: a check run or status could not be read`);
    return {
      checkRuns: checkRuns as GhCheckRun[],
      checkRunTotal: runTotal,
      statuses: statuses as GhCommitStatus[],
      statusTotal,
    };
  }

  async listPullReviews(input: { readonly repo: RepoRef; readonly number: number }): Promise<readonly GhPullReview[]> {
    const label = `list reviews ${repoFullName(input.repo)}#${input.number}`;
    const reviews: GhPullReview[] = [];
    for (let page = 1; page <= GITHUB_COMMENT_PAGES; page += 1) {
      const parsed = await this.apiJson(label, input.repo,
        `repos/${input.repo.owner}/${input.repo.repo}/pulls/${input.number}/reviews?per_page=100&page=${page}`);
      if (!Array.isArray(parsed)) throw new GhApiError(`${label}: expected a JSON array`);
      for (const value of parsed) {
        const raw = record(value);
        const id = raw !== null ? numOrNull(raw['id']) : null;
        const state = raw !== null ? strOrNull(raw['state']) : null;
        if (raw === null || id === null || state === null) throw new GhApiError(`${label}: a review could not be read`);
        const user = record(raw['user']);
        reviews.push({ id, user: user !== null ? strOrNull(user['login']) : null, state, submittedAt: strOrNull(raw['submitted_at']) });
      }
      if (parsed.length < 100) return reviews;
    }
    throw new GhApiError(`${label}: more than ${GITHUB_COMMENT_PAGES * 100} reviews; the rest were not read`);
  }

  async mergeBase(input: { readonly repo: RepoRef; readonly base: string; readonly head: string }): Promise<GhMergeBase> {
    const label = `merge base ${repoFullName(input.repo)} ${input.base}...${input.head.slice(0, 12)}`;
    const parsed = record(await this.apiJson(label, input.repo,
      `repos/${input.repo.owner}/${input.repo.repo}/compare/${encodeURIComponent(input.base)}...${input.head}?per_page=1`));
    const shaOf = (field: string): string | null => {
      const commit = parsed !== null ? record(parsed[field]) : null;
      const sha = commit !== null ? strOrNull(commit['sha']) : null;
      return sha !== null && /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u.test(sha) ? sha : null;
    };
    const mergeBase = shaOf('merge_base_commit');
    if (mergeBase === null) throw new GhApiError(`${label}: the answer names no merge base commit`);
    const targetTip = shaOf('base_commit');
    if (targetTip === null) throw new GhApiError(`${label}: the answer names no base commit`);
    return { mergeBase, targetTip };
  }

  async mergePull(input: { readonly repo: RepoRef; readonly number: number; readonly sha: string }): Promise<GhMergeResult> {
    const label = `merge ${repoFullName(input.repo)}#${input.number}`;
    const parsed = record(await ghApiWriteJson(this.run, this.binary, label, input.repo.host, 'PUT',
      `repos/${input.repo.owner}/${input.repo.repo}/pulls/${input.number}/merge`, { sha: input.sha, merge_method: 'merge' }));
    if (parsed === null) throw new GhApiError(`${label}: the answer is not a JSON object`);
    return { merged: parsed['merged'] === true, sha: strOrNull(parsed['sha']), message: typeof parsed['message'] === 'string' ? parsed['message'] : '' };
  }

  async commentOnPull(input: { readonly repo: RepoRef; readonly number: number; readonly body: string }): Promise<GhIssueComment> {
    const label = `comment on ${repoFullName(input.repo)}#${input.number}`;
    const parsed = await ghApiPostJson(this.run, this.binary, label, input.repo.host,
      `repos/${input.repo.owner}/${input.repo.repo}/issues/${input.number}/comments`, { body: input.body });
    const comment = mapIssueComment(parsed);
    if (comment === null) throw new GhApiError(`${label}: the response is not a comment`);
    return comment;
  }

  async listIssueComments(input: { readonly repo: RepoRef; readonly number: number }): Promise<readonly GhIssueComment[]> {
    const label = `list comments ${repoFullName(input.repo)}#${input.number}`;
    const comments: GhIssueComment[] = [];
    for (let page = 1; page <= GITHUB_COMMENT_PAGES; page += 1) {
      const parsed = await this.apiJson(label, input.repo,
        `repos/${input.repo.owner}/${input.repo.repo}/issues/${input.number}/comments?per_page=100&page=${page}`);
      if (!Array.isArray(parsed)) throw new GhApiError(`${label}: expected a JSON array`);
      comments.push(...parsed.map(mapIssueComment).filter((comment): comment is GhIssueComment => comment !== null));
      if (parsed.length < 100) return comments;
    }
    throw new GhApiError(`${label}: more than ${GITHUB_COMMENT_PAGES * 100} comments; the rest were not read`);
  }

}

/** Pages of 100 comments {@link GhCliApi.listIssueComments} reads before it gives up. */
export const GITHUB_COMMENT_PAGES = 10;

function mapIssueComment(value: unknown): GhIssueComment | null {
  const raw = record(value);
  if (raw === null) return null;
  const id = numOrNull(raw['id']);
  const body = typeof raw['body'] === 'string' ? raw['body'] : null;
  if (id === null || body === null) return null;
  return { id, body, url: strOrNull(raw['html_url']), createdAt: strOrNull(raw['created_at']) };
}

// ------------------------------------------------------------------
// The poll engine
// ------------------------------------------------------------------

export interface GitHubPollLedger {
  listJobs(): readonly JobSummary[];
  getJob(id: string): JobSummary | null;
  listWorktrees(opts?: { jobId?: string }): readonly WorktreeRecord[];
  latestJobEvent(jobId: string, kind: string): EventRecord | null;
  /** The lane's bound agent rows — used to bind escalation rows to their
   * lane's worker through the existing notification agentId field. */
  listAgents(): readonly {
    readonly id: string;
    readonly jobId: string | null;
    readonly role: string;
    /** Issue #161: primary-minion selection excludes child workers. */
    readonly parentage?: 'top-level' | 'child' | null;
  }[];
  appendCustomEvent(fields: {
    kind: string;
    jobId?: string | null;
    payload?: unknown;
  }): unknown;
  setJobStatus(id: string, status: string): JobSummary;
}

/** The ledger slice the shared merge map writes through. */
export type MergeMapLedger = Pick<
  GitHubPollLedger,
  'getJob' | 'latestJobEvent' | 'setJobStatus' | 'appendCustomEvent'
>;

/** What the merge map did to the lane (the polls only count it). */
export type MergeMapOutcome = 'applied' | 'refused' | 'noop' | 'unknown-job';

export interface MergeMapInput {
  readonly ledger: MergeMapLedger;
  readonly log: Log;
  /** The provider's merge event kind (`github.pr-merged`, `gitlab.mr-merged`). */
  readonly eventKind: string;
  readonly jobId: string;
  /** The provider's identity payload, without `applied` (and a refusal's
   * `reason`, which this function adds). */
  readonly payload: Record<string, unknown>;
  /** The field set each log line carries, per provider: the unknown-job and
   * applied lines use theirs whole; the refusal line adds `status` and
   * `error` to its own. */
  readonly logFields: {
    readonly unknown: Record<string, unknown>;
    readonly applied: Record<string, unknown>;
    readonly refused: Record<string, unknown>;
  };
  readonly logText: {
    readonly unknown: string;
    readonly applied: string;
    readonly refused: string;
  };
}

/**
 * The merge map both signal polls share: bring the lane to `in-review` when
 * the hop is legal (merged is terminal truth — a lane whose change landed
 * while it sat blocked or delivered must not stay open), then
 * `in-review -> merged`, then the provider's merge event. An unappliable live
 * transition is recorded loud, never coerced; a binned lane stays terminal
 * even if a request already in flight independently observes its change
 * merge. The providers differ only in the event kind, the identity payload
 * and the log wording — never in the hop sequence, the binned receipt, the
 * refusal capture or the log levels.
 */
export function applyMergedLane(input: MergeMapInput): MergeMapOutcome {
  const job = input.ledger.getJob(input.jobId);
  if (job === null) {
    input.log('warn', input.logText.unknown, input.logFields.unknown);
    return 'unknown-job';
  }
  if (isJobTerminal(job.status)) {
    // A change observed by an already-running poll may merge while its job
    // is being discarded. Record the REAL observation once, but neither
    // resurrect the lane nor call its abandonment a successful closeout.
    // A job binned before this tick was never tracked, so no extra provider
    // calls are made to discover future merges of discarded work.
    if (job.status === 'binned' && input.ledger.latestJobEvent(input.jobId, input.eventKind) === null) {
      input.ledger.appendCustomEvent({
        kind: input.eventKind, jobId: input.jobId,
        payload: { ...input.payload, applied: false, reason: 'job is binned' },
      });
    }
    return 'noop';
  }
  try {
    if (job.status !== 'in-review') input.ledger.setJobStatus(input.jobId, 'in-review');
    input.ledger.setJobStatus(input.jobId, 'merged');
    input.ledger.appendCustomEvent({ kind: input.eventKind, jobId: input.jobId, payload: { ...input.payload, applied: true } });
    input.log('info', input.logText.applied, input.logFields.applied);
    return 'applied';
  } catch (error) {
    input.ledger.appendCustomEvent({
      kind: input.eventKind,
      jobId: input.jobId,
      payload: { ...input.payload, applied: false, reason: String(error).slice(0, 300) },
    });
    input.log('error', input.logText.refused, {
      ...input.logFields.refused,
      status: job.status,
      error: String(error).slice(0, 300),
    });
    return 'refused';
  }
}

export interface GitHubPollNotifications {
  postIncident(input: {
    kind: string;
    routing: NotificationRouting;
    severity: NotificationSeverity;
    title: string;
    detail?: string | null;
    dedupe: 'unacked' | 'active' | 'all';
    agentId?: string | null;
  }): unknown;
  /** Producer-side routing migration (issue #215): re-triage an UNACKED
   * row of this kind left by an older producer tier to the routing the
   * producer now uses, so a mechanical downgrade cannot keep waking Gru
   * through its own historical row. Optional — test fakes may omit it. */
  retriageUnacked?(kind: string, routing: NotificationRouting, by: string): unknown;
}

export interface GitHubPollOptions {
  readonly ledger: GitHubPollLedger;
  readonly notifications: GitHubPollNotifications;
  readonly api: GhApiPort;
  readonly resolveRemote: LaneRemoteResolver;
  /** Per-tick `gh api` call budget; default {@link GITHUB_POLL_MAX_CALLS_PER_TICK}. */
  readonly maxCallsPerTick?: number;
  /** PRs read per repo per tick; default {@link GITHUB_POLL_MAX_PULLS_PER_REPO}. */
  readonly maxPullsPerRepo?: number;
  /** Automatic merging of low-risk pull requests (#702), considered for
   * every observed lane after its signals; absent = never merges. */
  readonly autoMerge?: AutoMergeStep;
  /** The "no checks run on this pull request" read (src/dispatch/head-checks.ts),
   * considered for every observed lane after its branch state is recorded and
   * before automatic merging, so a hold that stops GC's own merge never stops
   * the read; absent = never read, and no head without checks reaches FOR YOU. */
  readonly headChecks?: HeadChecksStep;
  readonly log?: Log;
}

/** The dedupe cursor event: one per observed state CHANGE, never per tick. */
export const BRANCH_STATE_EVENT = 'github.branch-state';

export function branchStatePayload(lane: TrackedLane, state: NormalizedBranchState): Record<string, unknown> {
  return {
    repo: repoFullName(lane.repo),
    branch: lane.branch,
    sha: state.sha,
    merged: state.merged,
    pr_open: state.prOpen,
    mergeable_state: state.mergeableState,
    pr_number: state.prNumber,
    pr_url: state.prUrl,
    merge_commit_sha: state.mergeCommitSha,
    ci:
      state.ci === null
        ? null
        : {
            sha: state.ci.sha,
            status: state.ci.status,
            signature: state.ci.signature,
            failures: state.ci.failures,
            checks: state.ci.checks,
            ...(state.ci.runs !== undefined ? { runs: state.ci.runs } : {}),
          },
  };
}

/** Read the recorded dedupe cursor for a job; malformed payloads re-observe. */
export function readBranchState(ledger: Pick<GitHubPollLedger, 'latestJobEvent'>, jobId: string, log?: Log): NormalizedBranchState | null {
  const event = ledger.latestJobEvent(jobId, BRANCH_STATE_EVENT);
  if (event === null) return null;
  const payload = record(event.payload);
  if (payload === null) {
    log?.('warn', 'github poll: branch-state event has a non-object payload — re-observing', { jobId });
    return null;
  }
  const ciRaw = record(payload['ci']);
  const ci: CiState | null =
    ciRaw === null
      ? null
      : {
          sha: strOrNull(ciRaw['sha']) ?? '',
          status:
            ciRaw['status'] === 'failed' || ciRaw['status'] === 'green' || ciRaw['status'] === 'pending'
              ? (ciRaw['status'] as CiStatus)
              : 'pending',
          signature: strOrNull(ciRaw['signature']) ?? '',
          failures: Array.isArray(ciRaw['failures'])
            ? (ciRaw['failures'] as unknown[]).flatMap((entry): CiFailure[] => {
                const failure = record(entry);
                const name = failure !== null ? strOrNull(failure['name']) : null;
                if (failure === null || name === null) return [];
                const checkRunId = numOrNull(failure['checkRunId']);
                const annotationCount = numOrNull(failure['annotationCount']);
                return [
                  {
                    name,
                    conclusion: strOrNull(failure['conclusion']) ?? 'failure',
                    url: strOrNull(failure['url']),
                    ...(strOrNull(failure['annotation']) === null ? {} : { annotation: strOrNull(failure['annotation']) as string }),
                    ...(checkRunId === null ? {} : { checkRunId }),
                    ...(annotationCount === null ? {} : { annotationCount }),
                  },
                ];
              })
            : [],
          checks: Array.isArray(ciRaw['checks'])
            ? (ciRaw['checks'] as unknown[]).filter((entry): entry is string => typeof entry === 'string')
            : [],
          ...(Array.isArray(ciRaw['runs'])
            ? {
                runs: (ciRaw['runs'] as unknown[]).flatMap((entry): CiCheckRun[] => {
                  const run = record(entry);
                  const name = run !== null ? strOrNull(run['name']) : null;
                  return run === null || name === null ? [] : [{ name, url: strOrNull(run['url']) }];
                }),
              }
            : {}),
        };
  return {
    sha: strOrNull(payload['sha']),
    merged: payload['merged'] === true,
    prOpen: payload['pr_open'] === true ? true : payload['pr_open'] === false ? false : null,
    mergeableState: strOrNull(payload['mergeable_state']),
    ci,
    prNumber: numOrNull(payload['pr_number']),
    prUrl: strOrNull(payload['pr_url']),
    mergeCommitSha: strOrNull(payload['merge_commit_sha']),
  };
}

/** The recorded annotation for this failed check run, when the previous
 * branch-state already carries one for the same sha, id and annotation count. */
function recordedAnnotation(previous: NormalizedBranchState | null, sha: string, run: GhCheckRun): string | null {
  if (previous === null || previous.sha !== sha || previous.ci === null || previous.ci.sha !== sha || previous.ci.status !== 'failed') return null;
  const id = run.id ?? null;
  if (id === null) return null;
  const prior = previous.ci.failures.find((failure) => failure.checkRunId === id
    && failure.annotation !== undefined && failure.annotation !== null && failure.annotation !== '');
  if (prior === undefined) return null;
  if (run.annotationCount !== undefined && (prior.annotationCount === undefined || prior.annotationCount <= 0 || prior.annotationCount !== run.annotationCount)) return null;
  return prior.annotation as string;
}

export interface GitHubPollTickResult {
  readonly tracked: number;
  readonly observed: number;
  readonly calls: number;
  readonly budgetExhausted: boolean;
  readonly rateLimited: boolean;
  readonly signals: readonly GitHubSignal[];
}

interface RepoGroup {
  readonly repo: RepoRef;
  readonly lanes: TrackedLane[];
}

export class GitHubSignalPoll {
  private readonly ledger: GitHubPollLedger;
  private readonly notifications: GitHubPollNotifications;
  private readonly api: GhApiPort;
  private readonly resolveRemote: LaneRemoteResolver;
  private readonly maxCallsPerTick: number;
  private readonly maxPullsPerRepo: number;
  private readonly autoMerge: AutoMergeStep | null;
  private readonly headChecks: HeadChecksStep | null;
  private readonly log: Log;

  constructor(opts: GitHubPollOptions) {
    this.ledger = opts.ledger;
    this.notifications = opts.notifications;
    this.api = opts.api;
    this.resolveRemote = opts.resolveRemote;
    this.maxCallsPerTick = opts.maxCallsPerTick ?? GITHUB_POLL_MAX_CALLS_PER_TICK;
    this.maxPullsPerRepo = opts.maxPullsPerRepo ?? GITHUB_POLL_MAX_PULLS_PER_REPO;
    this.autoMerge = opts.autoMerge ?? null;
    this.headChecks = opts.headChecks ?? null;
    this.log = opts.log ?? (() => {});
  }

  /**
   * One poll tick: observe every tracked branch and apply the state-change
   * mappings. Budget exhaustion or a GitHub rate limit ends the tick early
   * (loudly); already-applied signals stay applied and the next tick
   * re-observes from the ledger.
   */
  async pollOnce(): Promise<GitHubPollTickResult> {
    const lanes = trackedLanes({ ledger: this.ledger, resolveRemote: this.resolveRemote });
    const groups = new Map<string, RepoGroup>();
    for (const lane of lanes) {
      const key = `${lane.repo.host}/${repoFullName(lane.repo)}`;
      const existing = groups.get(key);
      if (existing !== undefined) existing.lanes.push(lane);
      else groups.set(key, { repo: lane.repo, lanes: [lane] });
    }
    const budget = { used: 0, limit: this.maxCallsPerTick };
    const checkRunCache = new Map<string, readonly GhCheckRun[]>();
    const annotationCache = new Map<number, readonly string[] | null>();
    const applied: GitHubSignal[] = [];
    let observed = 0;
    let budgetExhausted = false;
    let rateLimited = false;
    const mergePass = this.autoMerge?.beginPass() ?? null;
    const headTick = this.headChecks?.beginTick() ?? null;
    try {
      for (const group of groups.values()) {
        let pulls: readonly GhPull[];
        try {
          pulls = await this.call(budget, `list pulls ${repoFullName(group.repo)}`, () =>
            this.api.listPulls({ repo: group.repo, limit: this.maxPullsPerRepo }),
          );
        } catch (error) {
          if (this.abortTick(error, group.repo, 'list pulls')) throw error;
          continue;
        }
        const byBranch = new Map<string, GhPull>();
        for (const pull of pulls) {
          if (!byBranch.has(pull.headRef)) byBranch.set(pull.headRef, pull);
        }
        for (const lane of group.lanes) {
          try {
            const prev = readBranchState(this.ledger, lane.jobId, this.log);
            const observation = await this.observeLane(budget, lane, byBranch, checkRunCache, annotationCache, prev);
            if (observation === null) continue;
            observed += 1;
            const next = nextBranchState(prev, observation);
            const signals = diffBranchState(
              { jobId: lane.jobId, repo: lane.repo, branch: lane.branch },
              prev,
              next,
            );
            for (const signal of signals) this.applySignal(signal);
            applied.push(...signals);
            if (!sameBranchState(prev, next)) {
              this.ledger.appendCustomEvent({
                kind: BRANCH_STATE_EVENT,
                jobId: lane.jobId,
                payload: branchStatePayload(lane, next),
              });
            }
            if (this.headChecks !== null && headTick !== null) {
              await this.headChecks.consider(headTick, {
                lane,
                pull: observation.pull,
                state: next,
                call: (label, work) => this.call(budget, label, work),
              });
            }
            if (this.autoMerge !== null && mergePass !== null) {
              await this.autoMerge.consider(mergePass, {
                lane,
                pull: observation.pull,
                call: (label, work) => this.call(budget, label, work),
                callsLeft: () => budget.limit - budget.used,
              });
            }
          } catch (error) {
            if (this.abortTick(error, group.repo, `lane ${lane.jobId}`)) throw error;
          }
        }
      }
      // #712: GC's own recent merges are watched with no lane to bring them up.
      if (this.autoMerge !== null && mergePass !== null) {
        await this.autoMerge.watchRepositories(mergePass, (label, work) => this.call(budget, label, work), () => budget.limit - budget.used);
      }
    } catch (error) {
      if (!(error instanceof GhBudgetExceededError) && !(error instanceof GhRateLimitedError)) throw error;
      if (error instanceof GhBudgetExceededError) {
        budgetExhausted = true;
        this.log('warn', 'github poll: per-tick gh budget exhausted — remaining lanes defer to the next tick', {
          budget: this.maxCallsPerTick,
        });
      } else {
        rateLimited = true;
        this.log('warn', 'github poll: GitHub rate limit hit — tick aborted, retrying next interval', {
          error: String(error).slice(0, 300),
        });
      }
    }
    return {
      tracked: lanes.length,
      observed,
      calls: budget.used,
      budgetExhausted,
      rateLimited,
      signals: applied,
    };
  }

  /** Observe one lane: match the PR, fetch mergeability for open PRs, fetch
   * latest check runs for the head (cached per repo+sha within the tick). */
  private async observeLane(
    budget: { used: number; limit: number },
    lane: TrackedLane,
    byBranch: Map<string, GhPull>,
    checkRunCache: Map<string, readonly GhCheckRun[]>,
    annotationCache: Map<number, readonly string[] | null>,
    previous: NormalizedBranchState | null,
  ): Promise<BranchObservation | null> {
    let pull = byBranch.get(lane.branch) ?? null;
    // The tick's lane snapshot may outlive an awaited provider call. A
    // binned lane cannot start another request; a merge already returned
    // by THAT request is independent evidence for the no-effect receipt.
    const terminalObservation = (): BranchObservation | null | undefined => {
      const job = this.ledger.getJob(lane.jobId);
      if (job !== null && !isJobTerminal(job.status)) return undefined;
      return job?.status === 'binned' && pull?.merged === true ? { pull, ci: null } : null;
    };
    const atStart = terminalObservation();
    if (atStart !== undefined) return atStart;
    let detailed = false;
    if (pull === null && lane.prNumber !== null) {
      // The batched window (100 most recently updated PRs) missed the
      // registry-known PR — fetch it directly so merge detection stays exact.
      const number = lane.prNumber;
      pull = await this.call(budget, `get pull ${repoFullName(lane.repo)}#${number}`, () =>
        this.api.getPull({ repo: lane.repo, number }),
      );
      detailed = true;
      const afterLookup = terminalObservation();
      if (afterLookup !== undefined) return afterLookup;
    }
    // The list endpoint returns mergeable_state as null; the single-PR
    // endpoint is the only place GitHub computes it. One detail call per
    // OPEN tracked PR per tick — the unavoidable share of the budget.
    if (pull !== null && !pull.merged && pull.state === 'open' && !detailed) {
      const number = pull.number;
      pull = await this.call(budget, `get pull ${repoFullName(lane.repo)}#${number}`, () =>
        this.api.getPull({ repo: lane.repo, number }),
      );
      const afterDetail = terminalObservation();
      if (afterDetail !== undefined) return afterDetail;
    }
    let ci: CiState | null = null;
    const sha = pull?.headSha ?? null;
    if (pull !== null && !pull.merged && sha !== null) {
      const cacheKey = `${repoFullName(lane.repo)}@${sha}`;
      let rawRuns = checkRunCache.get(cacheKey);
      if (rawRuns === undefined) {
        rawRuns = await this.call(budget, `check runs ${repoFullName(lane.repo)}@${sha.slice(0, 12)}`, () =>
          this.api.listCheckRuns({ repo: lane.repo, sha }),
        );
        const afterChecks = terminalObservation();
        if (afterChecks !== undefined) return afterChecks;
        checkRunCache.set(cacheKey, rawRuns);
      }
      let runs = rawRuns;
      const readAnnotations = this.api.listCheckRunAnnotations?.bind(this.api);
      if (readAnnotations !== undefined) {
        runs = await Promise.all(rawRuns.map(async (run) => {
          const id = run.id ?? null;
          if (run.annotations !== undefined || id === null || (run.annotationCount !== undefined && run.annotationCount <= 0)
            || run.conclusion === null || !FAILURE_CONCLUSIONS.has(run.conclusion)) return run;
          const prior = recordedAnnotation(previous, sha, run);
          if (prior !== null) return { ...run, output: null, annotations: [prior] };
          if (annotationCache.has(id)) {
            const cached = annotationCache.get(id);
            return cached === null || cached === undefined ? run : { ...run, annotations: cached };
          }
          try {
            const annotations = await this.call(budget, `check annotations ${repoFullName(lane.repo)}#${String(id)}`, () => readAnnotations({ repo: lane.repo, checkRunId: id }));
            annotationCache.set(id, annotations);
            return { ...run, annotations };
          } catch (error) {
            if (error instanceof GhBudgetExceededError || error instanceof GhRateLimitedError) throw error;
            annotationCache.set(id, null);
            return run;
          }
        }));
      }
      ci = summarizeCheckRuns(sha, runs);
    }
    return { pull, ci };
  }

  /** Returns true when the error ends the tick; otherwise logs and returns false. */
  private abortTick(error: unknown, repo: RepoRef, scope: string): boolean {
    if (error instanceof GhBudgetExceededError || error instanceof GhRateLimitedError) return true;
    this.log('warn', 'github poll: gh call failed — lane/repo skipped this tick', {
      repo: repoFullName(repo),
      scope,
      error: String(error).slice(0, 300),
    });
    return false;
  }

  private async call<T>(
    budget: { used: number; limit: number },
    label: string,
    work: () => Promise<T>,
  ): Promise<T> {
    if (budget.used >= budget.limit) throw new GhBudgetExceededError(`gh call budget exceeded at ${label}`);
    budget.used += 1;
    return work();
  }

  // ------------------------------------------------------------------
  // Mechanical applications (tier 0/1 — the existing Silas mandate)
  // ------------------------------------------------------------------

  private applySignal(signal: GitHubSignal): void {
    // A lane can be discarded while the provider request is in flight.
    // Only a genuinely observed merge has independent evidence worth a
    // no-effect receipt; conflict/CI alerts must not wake anyone about
    // work that is already terminal, particularly an unbound job.
    if (signal.kind !== 'pr-merged') {
      const job = this.ledger.getJob(signal.jobId);
      if (job !== null && isJobTerminal(job.status)) return;
    }
    switch (signal.kind) {
      case 'pr-merged':
        this.applyMerged(signal);
        return;
      case 'pr-conflict':
        this.applyConflict(signal);
        return;
      case 'ci-failed':
        this.applyCiFailed(signal);
        return;
      case 'ci-green':
        this.applyCiGreen(signal);
        return;
    }
  }

  /**
   * The GitHub arm of the shared merge map (see {@link applyMergedLane}):
   * the lane's `github.pr-merged` event with its PR identity and the
   * GitHub poll's own log lines.
   */
  private applyMerged(signal: PrMergedSignal): void {
    applyMergedLane({
      ledger: this.ledger,
      log: this.log,
      eventKind: 'github.pr-merged',
      jobId: signal.jobId,
      payload: {
        repo: repoFullName(signal.repo),
        branch: signal.branch,
        pr: signal.prNumber,
        url: signal.prUrl,
        sha: signal.sha,
        merge_commit_sha: signal.mergeCommitSha,
      },
      logFields: {
        unknown: { job: signal.jobId },
        applied: { job: signal.jobId, repo: repoFullName(signal.repo), pr: signal.prNumber },
        refused: { job: signal.jobId },
      },
      logText: {
        unknown: 'github poll: merged PR for an unknown job',
        applied: 'github poll: PR merged, lane closed',
        refused: 'github poll: merged PR could not close the lane',
      },
    });
  }

  /** Conflict cascade: the event is the record; the fyi notification is
   * the cascade (mechanical tier — Silas coordinates the conflict
   * integration within his existing mandate, so the row routes fyi into
   * his digest and must never wake Gru; issue #215, the same tier rule as
   * mechanical CI). */
  private applyConflict(signal: PrConflictSignal): void {
    const prLabel = signal.prNumber !== null ? `#${signal.prNumber}` : '(unknown PR)';
    const detail = [
      `Branch ${signal.branch} of ${repoFullName(signal.repo)} is conflicting with its base.`,
      `Mechanical tier: Silas coordinates the conflict integration within mandate for ${prLabel}; tracked in his digest, not a Gru wake.`,
      ...(signal.prUrl !== null ? [signal.prUrl] : []),
    ].join(' ');
    this.ledger.appendCustomEvent({
      kind: 'github.pr-conflict',
      jobId: signal.jobId,
      payload: {
        repo: repoFullName(signal.repo),
        branch: signal.branch,
        pr: signal.prNumber,
        url: signal.prUrl,
        mergeable_state: signal.mergeableState,
      },
    });
    this.notifications.postIncident({
      kind: `github.pr-conflict:${signal.jobId}`,
      routing: 'fyi',
      severity: 'error',
      title: `PR ${prLabel} conflicts with its base (${repoFullName(signal.repo)})`,
      detail,
      dedupe: 'unacked',
      // Mechanical (fyi) rows never wake Gru; the binding stays so a
      // terminal (merged/done/binned) lane's leftover row is classified
      // as a closed
      // receipt. The job is already validated by the poll; no bound
      // worker → unbound and live (unknown historical rows are never
      // guessed; tracked-review A4).
      agentId: this.laneMinionId(signal.jobId),
    });
    // A pre-#215 unacked row of this kind still carries the old
    // action-required cascade, and postIncident dedupe reuses it forever.
    // Re-triage it to this producer's tier so the historical row cannot
    // keep waking Gru for work that is now Silas's digest row (issue
    // #215); the row stays visible as passive context.
    this.notifications.retriageUnacked?.(`github.pr-conflict:${signal.jobId}`, 'fyi', 'github-poll');
    this.log('info', 'github poll: PR conflict observed', {
      job: signal.jobId,
      repo: repoFullName(signal.repo),
      pr: signal.prNumber,
    });
  }

  /** CI failure: notification with the run URL(s); routing follows the
   * failing check kind (mechanical -> fyi, judgment -> action-required). */
  private applyCiFailed(signal: CiFailedSignal): void {
    const tierLabel = signal.tier === 'mechanical' ? 'tier 1 (mechanical)' : 'tier 2 (judgment)';
    const detail = [
      ...signal.failures.map((failure) => `${failure.name}: ${failure.conclusion}${failure.url !== null ? ` ${failure.url}` : ''}`),
      `${tierLabel} — ${signal.tier === 'mechanical' ? 'Silas may direct the fix within mandate' : 'wake-eligible action-required'}.`,
      ...(signal.prUrl !== null ? [signal.prUrl] : []),
    ].join('\n');
    this.ledger.appendCustomEvent({
      kind: 'github.ci-failed',
      jobId: signal.jobId,
      payload: {
        repo: repoFullName(signal.repo),
        branch: signal.branch,
        pr: signal.prNumber,
        sha: signal.sha,
        tier: signal.tier,
        failures: signal.failures,
      },
    });
    this.notifications.postIncident({
      kind: `github.ci-failed:${signal.jobId}:${signal.sha}`,
      routing: signal.tier === 'judgment' ? 'action-required' : 'fyi',
      severity: 'error',
      title: `CI failed on ${signal.branch} (${repoFullName(signal.repo)})`,
      detail,
      dedupe: 'unacked',
      // Judgment-tier rows are machine attention for the lane: bind the
      // lane's current worker through the existing agentId (the same
      // pattern as pr-conflict) so a terminal lane's leftover row is a
      // closed receipt. Mechanical (fyi) rows stay unbound.
      ...(signal.tier === 'judgment' ? { agentId: this.laneMinionId(signal.jobId) } : {}),
    });
    this.log('info', 'github poll: CI failure observed', {
      job: signal.jobId,
      sha: signal.sha,
      tier: signal.tier,
    });
  }

  /** The lane's current worker id for the existing notification.agentId
   * binding; null when no worker is bound (the row stays unbound and
   * live). Selection follows ledger.listAgents() order like the A4
   * resolver; any same-job minion classifies against the same job. */
  private laneMinionId(jobId: string): string | null {
    // Issue #161: a child worker is never the lane's writer.
    return this.ledger
      .listAgents()
      .find((agent) => agent.jobId === jobId && agent.role === 'minion' && agent.parentage !== 'child')?.id ?? null;
  }

  /** CI green: the review-gate signal event (no notification — green is a
   * go-signal, the review-due digest row owns the actual request). */
  private applyCiGreen(signal: CiGreenSignal): void {
    this.ledger.appendCustomEvent({
      kind: 'github.ci-green',
      jobId: signal.jobId,
      payload: {
        repo: repoFullName(signal.repo),
        branch: signal.branch,
        pr: signal.prNumber,
        sha: signal.sha,
        checks: signal.checks,
        ...(signal.runs !== undefined ? { runs: signal.runs } : {}),
      },
    });
    this.log('info', 'github poll: CI green signal recorded', {
      job: signal.jobId,
      sha: signal.sha,
    });
  }
}
