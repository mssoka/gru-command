import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolveManagedRepoPathSync } from '../repos/managed-names.js';
import type { MergeConfig } from '../config.js';
import { mergeSettingFor } from '../config.js';
import type { EventRecord, LedgerApi, NotificationRecord } from '../ledger/api.js';
import { NotificationDecisionRefusal } from '../ledger/api.js';
import type { NotificationDecision } from '../ledger/notification-decision.js';
import { notificationIsDecided } from '../ledger/notification-decision.js';
import { LIVE_DIRECTIVE_STATES } from '../ledger/directives.js';
import { isJobTerminal } from '../ledger/states.js';
import type { LogLevel } from '../logger.js';
import type { NotificationCenter } from '../notifications/center.js';
import {
  GhApiError,
  GhBudgetExceededError,
  GhRateLimitedError,
  ghHttpStatus,
  ghRateLimited,
  parseGitHubPrUrl,
  repoFullName,
  summarizeCheckRuns,
  type GhHeadChecks,
  type GhMergePort,
  type GhPull,
  type GhPullReview,
  type LaneRemoteResolver,
  type RepoRef,
  type TrackedLane,
} from './github-poll.js';
import { classCounts, classifyLowRiskChange, LOW_RISK_REFUSAL_TEXT, type LowRiskFile, type LowRiskInput, type LowRiskJudgement } from './low-risk.js';
import { LANE_BASE_BRANCH_EVENT } from './worktree-port.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Automatic merging of low-risk pull requests (issue #702; owner ruling
 * 2026-12-16): on by default, per repository in GC's config, for changes
 * that only touch documentation or tests. The SERVICE merges, in
 * code; no model decides that a change is low-risk.
 *
 * It rides the GitHub signal poll: once Perkins is READY on a lane's exact
 * pull-request head H, this step decides that head once. It either merges
 * the pull request with a merge commit naming H (a push in between is
 * refused by GitHub), or leaves it to the owner with a recorded reason.
 * Every doubt leaves it to the owner. Each head is decided once and asked
 * once: across a restart between "merge asked" and its outcome, the outcome
 * is settled by what GitHub then shows, never by asking again.
 *
 * GitLab merge requests are not merged here: their poll reads less, and
 * the owner merges them.
 */

export const AUTO_MERGE_REQUESTED_EVENT = 'merge.auto-requested';
export const AUTO_MERGE_MERGED_EVENT = 'merge.auto-merged';
export const AUTO_MERGE_LEFT_EVENT = 'merge.auto-left';
/** GitHub throttled the merge request: it was not taken, and the head stays
 * undecided. */
export const AUTO_MERGE_THROTTLED_EVENT = 'merge.auto-throttled';
const OUTCOME_EVENTS = [AUTO_MERGE_MERGED_EVENT, AUTO_MERGE_LEFT_EVENT] as const;

/** The once-per-install FOR YOU card (id and kind), posted when some managed
 * repository merges by default rather than by the owner's own line. */
export const AUTO_MERGE_ON_CARD = 'merge.auto-on';
/** The surfaces whose display receipt means the owner saw the card: the
 * board's FOR YOU band, its notification panel and its toast. A notice
 * written to Gru's chat log is not a sighting. */
export const AUTO_MERGE_BOARD_SURFACES: readonly string[] = ['web-board', 'web-panel', 'web-toast'];

/** How many times the card may be asked again after a withdrawal. */
export const AUTO_MERGE_CARD_MAX_ASKS = 100;

/** The id of the card asked for the `index`-th time (1 = the first). */
export function autoMergeCardId(index: number): string {
  return index === 1 ? AUTO_MERGE_ON_CARD : `${AUTO_MERGE_ON_CARD}:${index}`;
}

function cardIndex(id: string): number {
  return id === AUTO_MERGE_ON_CARD ? 1 : Number(id.slice(AUTO_MERGE_ON_CARD.length + 1));
}

function withdrawnUnanswered(card: NotificationRecord): boolean {
  return card.resolvedBy === 'producer-withdrawn' && !notificationIsDecided(card);
}
export const AUTO_MERGE_KEEP_ON = 'keep-on';
export const AUTO_MERGE_TURN_OFF = 'turn-off';
/** The first automatic merge waits this long after the board first showed
 * the owner the card, unless they answer it first. */
export const AUTO_MERGE_FIRST_DAY_MS = 24 * 60 * 60 * 1000;
/** A head Perkins passed that still waits (on CI, on GitHub's mergeability,
 * on a minion, or on a read GitHub did not answer) this long after the
 * verdict is left to the owner: it never waits for ever, and each waiting
 * head costs reads every pass. */
export const AUTO_MERGE_WAIT_LIMIT_MS = 60 * 60 * 1000;
/** FEED notices about automatic merges. */
export const AUTO_MERGE_MERGED_NOTICE = 'merge.auto-merged';
export const AUTO_MERGE_LEFT_NOTICE = 'merge.auto-left';
/** How many paths a record lists; all are counted and hashed. */
export const AUTO_MERGE_RECORDED_PATHS = 50;

/** Why a head was left to the owner. */
export type AutoMergeLeftReason =
  | 'repository_not_managed'
  | 'auto_off'
  | 'first_day'
  | 'pr_not_registered'
  | 'draft'
  | 'base_branch_differs'
  | 'not_default_branch'
  | 'lane_unavailable'
  | 'lane_base_unrecorded'
  | 'not_mergeable'
  | 'owner_hold'
  | 'work_unsettled'
  | 'open_obligation'
  | 'owner_question'
  | 'checks_unreadable'
  | 'no_ci'
  | 'ci_failed'
  | 'changes_requested'
  | 'not_low_risk'
  | 'still_waiting'
  | 'github_refused'
  | 'outcome_unknown';

/** The reason in the words the owner and Gru read. */
export const AUTO_MERGE_REASON_TEXT: Readonly<Record<AutoMergeLeftReason, string>> = {
  repository_not_managed: 'the repository is not one GC manages',
  auto_off: 'automatic merging is off for this repository',
  first_day: 'automatic merging starts 24 hours after the board first shows you GC\'s question about it',
  pr_not_registered: 'the pull request is not the one recorded for this work',
  draft: 'the pull request is a draft',
  base_branch_differs: 'the pull request targets another branch than the work was given',
  not_default_branch: 'the pull request does not target the repository\'s default branch',
  lane_unavailable: 'GC cannot find the work\'s repository',
  lane_base_unrecorded: 'GC has no record of the commit the work started from',
  not_mergeable: 'GitHub does not report the pull request as ready to merge',
  owner_hold: 'there is a hold on this work',
  work_unsettled: 'the work is being briefed again or recovered',
  open_obligation: 'the work still has something open',
  owner_question: 'a question about this work is waiting for you',
  checks_unreadable: 'GC could not read every check on this commit',
  no_ci: 'no check ran and passed on this commit',
  ci_failed: 'a check failed on this commit',
  changes_requested: 'a reviewer asked for changes',
  not_low_risk: 'it changes more than documentation or tests',
  still_waiting: 'checks or GitHub were still not finished an hour after Perkins passed it',
  github_refused: 'GitHub refused the merge',
  outcome_unknown: 'GC asked GitHub to merge it but never saw the answer',
};

/** The GitHub reads and the write, each counted against the poll tick's
 * call budget. */
export type AutoMergeCall = <T>(label: string, work: () => Promise<T>) => Promise<T>;

export interface AutoMergeConsideration {
  readonly lane: TrackedLane;
  /** This tick's observation of the pull request (the detail read for an
   * open one); null when the tick did not see it. */
  readonly pull: GhPull | null;
  readonly call: AutoMergeCall;
  /** Calls left in this tick's budget. */
  readonly callsLeft: () => number;
}

/** One poll pass: at most one automatic merge per repository, so the next
 * pull request is judged against the base the first one left. */
export interface AutoMergePass {
  readonly repositoriesMerged: Set<string>;
}

/** The step the GitHub signal poll calls for every observed lane. */
export interface AutoMergeStep {
  beginPass(): AutoMergePass;
  consider(pass: AutoMergePass, input: AutoMergeConsideration): Promise<void>;
}

export type AutoMergeLedger = Pick<
  LedgerApi,
  | 'getJob' | 'listJobs' | 'listWorktrees' | 'listRounds' | 'latestRoundEvent' | 'latestJobEvent' | 'latestJobEventByPayloadField'
  | 'appendCustomEvent' | 'listDecisions' | 'listObligations' | 'listNotifications' | 'listAgents'
  | 'getNotification' | 'firstNotificationShownOn' | 'resolveOwnerDecision' | 'withdrawOwnerProposal' | 'countEvents'
  | 'listPendingDirectives' | 'listPendingRebriefs' | 'hasOpenDirectiveRecoveryHold'
>;

export interface AutoMergeOptions {
  readonly ledger: AutoMergeLedger;
  readonly notifications: Pick<NotificationCenter, 'post'>;
  readonly host: GhMergePort;
  /** GC's `[merge]` settings (read at boot). */
  readonly config: () => MergeConfig;
  /** The managed repositories' names (`managed_repos`). */
  readonly managedRepos: () => readonly string[];
  /** The managed name of a lane's repository, or null when it is not one. */
  readonly repoNameFor: (repoPath: string) => string | null;
  /** The origin of a lane's checkout, read as the poll reads it. */
  readonly laneRemote: LaneRemoteResolver;
  /** The classifier; the real one unless a test swaps it. */
  readonly classify?: (input: LowRiskInput) => LowRiskJudgement;
  readonly now?: () => number;
  readonly log?: Log;
}

interface Pending {
  readonly head: string;
  readonly payload: Readonly<Record<string, unknown>>;
  /** When the request was recorded. */
  readonly ts: string;
}

/** What the ledger, the config and the pull request say about one head:
 * nothing to decide now, wait, leave it to the owner, or go on. */
type Go = {
  readonly kind: 'go';
  readonly readyAt: number;
  readonly repoPath: string;
  readonly recorded: { readonly branch: string; readonly sha: string };
  readonly baseRef: string;
};
type Standing =
  | { readonly kind: 'nothing' }
  | { readonly kind: 'wait'; readonly why: string; readonly readyAt: number }
  | { readonly kind: 'leave'; readonly reason: AutoMergeLeftReason; readonly extra: Readonly<Record<string, unknown>> }
  | Go;
const NOTHING: Standing = { kind: 'nothing' };

function sameRepository(left: { readonly host: string; readonly owner: string; readonly repo: string }, right: RepoRef): boolean {
  return left.host.toLowerCase() === right.host.toLowerCase() && left.owner.toLowerCase() === right.owner.toLowerCase() &&
    left.repo.toLowerCase() === right.repo.toLowerCase();
}

/** Waiting: nothing is recorded, and the next pass looks again. */
class AutoMergeWait {
  constructor(readonly why: string) {}
}

/** The job's newest merge request that has no outcome yet (merged, left,
 * or throttled and so never taken). */
export function pendingAutoMerge(
  ledger: Pick<LedgerApi, 'latestJobEvent' | 'latestJobEventByPayloadField'>,
  jobId: string,
): Pending | null {
  const requested = ledger.latestJobEvent(jobId, AUTO_MERGE_REQUESTED_EVENT);
  const payload = payloadOf(requested);
  if (requested === null || payload === null || typeof payload['head'] !== 'string') return null;
  const head = payload['head'];
  const settled = [...OUTCOME_EVENTS, AUTO_MERGE_THROTTLED_EVENT].some((kind) => {
    const outcome = ledger.latestJobEventByPayloadField(jobId, kind, 'head', head);
    return outcome !== null && outcome.seq > requested.seq;
  });
  return settled ? null : { head, payload, ts: requested.ts };
}

/** How long FOR YOU keeps a ready row hidden behind a merge request GC sent
 * and has not seen answered: after this the owner is offered the merge
 * again, whether or not GitHub can be read. */
export const AUTO_MERGE_ROW_HIDE_MS = 5 * 60 * 1000;

/** Whether GC has merged `head` by itself, or asked GitHub to less than
 * {@link AUTO_MERGE_ROW_HIDE_MS} ago and not yet seen the answer: the FOR
 * YOU ready row then waits for GC instead of offering the owner a merge
 * already under way. A head GC left to the owner is never covered. */
export function autoMergeHasHead(
  ledger: Pick<LedgerApi, 'latestJobEvent' | 'latestJobEventByPayloadField'>,
  jobId: string,
  head: string,
  now: number,
): boolean {
  return autoMergeHeadUntil(ledger, jobId, head, now) !== null;
}

/** Until when `autoMergeHasHead` stays true for this head: Infinity once
 * GC merged it, the end of the 5 minutes while its request is unanswered;
 * null when it is false now. A page that shows the answer (the build
 * status, #693) is told again at that moment. */
export function autoMergeHeadUntil(
  ledger: Pick<LedgerApi, 'latestJobEvent' | 'latestJobEventByPayloadField'>,
  jobId: string,
  head: string,
  now: number,
): number | null {
  const normalized = head.toLowerCase();
  if (ledger.latestJobEventByPayloadField(jobId, AUTO_MERGE_MERGED_EVENT, 'head', normalized) !== null) return Number.POSITIVE_INFINITY;
  const pending = pendingAutoMerge(ledger, jobId);
  if (pending === null || pending.head !== normalized) return null;
  const asked = Date.parse(pending.ts);
  if (!Number.isFinite(asked) || now - asked >= AUTO_MERGE_ROW_HIDE_MS) return null;
  return asked + AUTO_MERGE_ROW_HIDE_MS;
}

function payloadOf(event: EventRecord | null): Readonly<Record<string, unknown>> | null {
  const payload = event?.payload;
  return typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
}

const FULL_SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;

/** Whether the newest review round of `jobId` is a complete whole-change
 * Perkins READY on exactly `head`: approved and posted, READY TO MERGE with
 * no blocker, complete, the head unmoved, and no final pass owed (the
 * fields the ledger's own acceptance check demands). Returns the verdict's
 * time, or null. */
export function perkinsReadyAt(ledger: Pick<LedgerApi, 'listRounds' | 'latestRoundEvent'>, jobId: string, head: string): number | null {
  const round = ledger.listRounds(jobId).at(-1);
  if (round === undefined || round.status !== 'verdict-posted' || round.verdict !== 'approved') return null;
  if (round.targetRef?.trim().toLowerCase() !== head) return null;
  const review = ledger.latestRoundEvent(round.id, 'round.perkins-review');
  const payload = payloadOf(review);
  if (review === null || payload === null) return null;
  const ready = payload['canonicalVerdict'] === 'READY TO MERGE' && payload['blockers'] === 0 && payload['complete'] === true &&
    payload['headMoved'] === false && payload['reviewScope'] === 'whole' && payload['finalPassRequired'] !== true &&
    typeof payload['targetSha'] === 'string' && payload['targetSha'].trim().toLowerCase() === head;
  if (!ready) return null;
  const at = Date.parse(review.ts);
  return Number.isFinite(at) ? at : null;
}

/** Whether any reviewer's latest deciding review asks for changes. A later
 * comment does not lift a request for changes (as on GitHub): only a later
 * approval or a dismissal does. */
export function changesRequested(reviews: readonly GhPullReview[]): boolean {
  const latest = new Map<string, GhPullReview>();
  for (const review of [...reviews].sort((left, right) => left.id - right.id)) {
    if (review.state !== 'APPROVED' && review.state !== 'CHANGES_REQUESTED' && review.state !== 'DISMISSED') continue;
    latest.set(review.user ?? `unknown-${review.id}`, review);
  }
  return [...latest.values()].some((review) => review.state === 'CHANGES_REQUESTED');
}

/** CI on one head: `none` when nothing reported or nothing that reported
 * passed (every check skipped or neutral), `unreadable` when GitHub holds
 * more than one page of answers. */
export function headCiStatus(sha: string, checks: GhHeadChecks): 'green' | 'pending' | 'failed' | 'none' | 'unreadable' {
  if (checks.checkRunTotal !== checks.checkRuns.length || checks.statusTotal !== checks.statuses.length) return 'unreadable';
  if (checks.checkRuns.length === 0 && checks.statuses.length === 0) return 'none';
  const runs = summarizeCheckRuns(sha, checks.checkRuns);
  if (runs?.status === 'failed' || checks.statuses.some((status) => status.state !== 'success' && status.state !== 'pending')) return 'failed';
  if (runs?.status === 'pending' || checks.statuses.some((status) => status.state === 'pending')) return 'pending';
  // Green needs something that ran and passed (review M1): a head whose
  // checks were all skipped or neutral was not tested.
  const passed = checks.checkRuns.some((run) => run.status === 'completed' && run.conclusion === 'success') ||
    checks.statuses.some((status) => status.state === 'success');
  return passed ? 'green' : 'none';
}

function describeClasses(files: readonly LowRiskFile[]): string {
  const counts = classCounts(files);
  const parts = (['documentation', 'test'] as const)
    .filter((name) => counts[name] > 0)
    .map((name) => (name === 'test' ? 'tests' : name));
  const listed = parts.length <= 1 ? parts.join('') : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)!}`;
  return `${listed} only`;
}

function filesRecord(files: readonly LowRiskFile[]): Readonly<Record<string, unknown>> {
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file.class}\0${file.path}\0`);
  return {
    file_count: files.length,
    classes: classCounts(files),
    files: files.slice(0, AUTO_MERGE_RECORDED_PATHS).map((file) => ({ path: file.path, class: file.class })),
    files_sha256: hash.digest('hex'),
  };
}

/** The managed name of a lane's repository: the `managed_repos` entry
 * whose project root under the workspace is the lane's repository, or null
 * when none is (a repository outside `managed_repos` is never merged). */
export function managedRepoNameResolver(workspaceRoot: string, names: () => readonly string[]): (repoPath: string) => string | null {
  return (repoPath) => {
    let lane: string;
    try {
      lane = realpathSync(repoPath);
    } catch {
      return null;
    }
    for (const name of names()) {
      const resolved = resolveManagedRepoPathSync(workspaceRoot, name);
      if (resolved.kind === 'available' && resolved.path === lane) return name;
    }
    return null;
  };
}

/** The card's typed decision: leave automatic merging on, or turn it off. */
export function autoMergeOnDecision(): NotificationDecision {
  return {
    question: 'Should GC merge pull requests that only change documentation or tests by itself?',
    context:
      'GC can now merge such a pull request by itself once Perkins approved it and its checks passed. ' +
      'Everything else still waits for you, and GC starts 24 hours after the board first shows you this card unless you answer first.',
    recommendation: 'Leave it on: these changes carry little risk, and every automatic merge shows in the feed with a link.',
    recommendedOption: AUTO_MERGE_KEEP_ON,
    ifNothing: 'If you do nothing, GC starts merging these pull requests by itself 24 hours after the board first showed you this card.',
    reservedClass: 'merge',
    whyNotDelegable: 'Who merges pull requests is your call; Gru and Silas never decide it for you.',
    options: [
      { id: AUTO_MERGE_KEEP_ON, label: 'Leave it on', consequence: 'GC merges these pull requests by itself from now on and tells you about each one in the feed.' },
      { id: AUTO_MERGE_TURN_OFF, label: 'Turn it off', consequence: 'GC merges nothing by itself; every pull request waits for you, as before.' },
    ],
    discussion: false,
  };
}

const AUTO_MERGE_ON_DETAIL = [
  'Settings live in config.toml (apply an edit with `gru restart`; docs/CONFIG.md, "Automatic merging"):',
  '',
  '[merge]',
  'auto = "off"        # the owner merges every pull request',
  '',
  '[merge.repos]',
  'my-site = "off"     # one repository, by its name in managed_repos',
  '',
  'Writing `[merge] auto` (or a repository\'s own line) yourself is your answer for it: GC asks nothing and waits for nothing.',
  'Your answer on this card applies to every repository without its own line, until the config says otherwise.',
  'GitLab merge requests always wait for you.',
].join('\n');

export class AutoMerger implements AutoMergeStep {
  private readonly ledger: AutoMergeLedger;
  private readonly notifications: Pick<NotificationCenter, 'post'>;
  private readonly host: GhMergePort;
  private readonly config: () => MergeConfig;
  private readonly managedRepos: () => readonly string[];
  private readonly repoNameFor: (repoPath: string) => string | null;
  private readonly laneRemote: LaneRemoteResolver;
  private readonly classify: (input: LowRiskInput) => LowRiskJudgement;
  private readonly now: () => number;
  private readonly log: Log;
  private restartSettled = false;
  private readonly boardShown = new Map<string, number>();

  constructor(options: AutoMergeOptions) {
    this.ledger = options.ledger;
    this.notifications = options.notifications;
    this.host = options.host;
    this.config = options.config;
    this.managedRepos = options.managedRepos;
    this.repoNameFor = options.repoNameFor;
    this.laneRemote = options.laneRemote;
    this.classify = options.classify ?? classifyLowRiskChange;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  beginPass(): AutoMergePass {
    if (!this.restartSettled) {
      this.restartSettled = true;
      this.settleFinishedJobs();
    }
    this.followOnCard();
    return { repositoriesMerged: new Set() };
  }

  async consider(pass: AutoMergePass, input: AutoMergeConsideration): Promise<void> {
    const { lane, pull } = input;
    if (pull === null) return;
    const pending = this.pendingRequest(lane.jobId);
    if (pending !== null) {
      this.settleObserved(lane, pull, pending);
      return;
    }
    const head = pull.headSha?.toLowerCase() ?? null;
    if (head === null || !FULL_SHA.test(head)) return;
    const first = this.standing(lane, pull, head);
    if (first.kind !== 'go') {
      this.carryOut(first, lane, pull, head);
      return;
    }
    const repoKey = `${lane.repo.host}/${repoFullName(lane.repo)}`;
    if (pass.repositoriesMerged.has(repoKey)) return;
    try {
      await this.decide(pass, input, head, first, repoKey);
    } catch (error) {
      if (error instanceof AutoMergeWait) {
        this.carryOut({ kind: 'wait', why: error.why, readyAt: first.readyAt }, lane, pull, head);
        return;
      }
      if (error instanceof GhBudgetExceededError || error instanceof GhRateLimitedError) throw error;
      if (error instanceof GhApiError) {
        // A read GitHub did not answer is tried again next pass, up to the
        // same hour as any other wait.
        this.log('warn', 'automatic merge: a GitHub read failed; trying again next pass', { job: lane.jobId, error: error.message.slice(0, 300) });
        this.carryOut({ kind: 'wait', why: 'GitHub could not be read', readyAt: first.readyAt }, lane, pull, head);
        return;
      }
      throw error;
    }
  }

  /**
   * Every condition the ledger, the config and this pass's read of the pull
   * request answer, read at once and synchronously. It runs before the
   * GitHub reads and again after the last one, with no await between that
   * second read and the merge request's record (#702 review H1): a hold, a
   * Bin, a new review round or "Turn it off" that lands while GitHub is read
   * stops the merge. One function serves both, so no condition is checked
   * only once.
   */
  private standing(lane: TrackedLane, pr: GhPull, head: string): Standing {
    const job = this.ledger.getJob(lane.jobId);
    if (job === null || job.status !== 'in-review' || pr.merged || pr.state !== 'open') return NOTHING;
    if (this.decided(lane.jobId, head) || this.pendingRequest(lane.jobId) !== null) return NOTHING;
    const readyAt = perkinsReadyAt(this.ledger, lane.jobId, head);
    if (readyAt === null) return NOTHING;
    const leave = (reason: AutoMergeLeftReason, extra: Readonly<Record<string, unknown>> = {}): Standing => ({ kind: 'leave', reason, extra });
    const laneRecord = this.ledger.listWorktrees({ jobId: lane.jobId }).find((record) => record.kind === 'job' && record.status !== 'swept');
    if (laneRecord === undefined) return leave('lane_unavailable');
    // The pull request must be in the lane's own repository (review M2):
    // the PR link is free text, the checkout's origin is not.
    const origin = this.laneRemote(laneRecord.repoPath);
    if (origin === null || !sameRepository(origin, lane.repo)) return leave('repository_not_managed', { origin: origin === null ? null : `${origin.host}/${origin.owner}/${origin.repo}` });
    const repoName = this.repoNameFor(laneRecord.repoPath);
    if (repoName === null || !this.managedRepos().includes(repoName)) return leave('repository_not_managed');
    const setting = mergeSettingFor(this.config(), repoName);
    if (setting.mode === 'off') return leave('auto_off', { setting: 'config' });
    if (!setting.explicit) {
      const card = this.cardState();
      if (card === 'off') return leave('auto_off', { setting: 'card' });
      if (card === 'waiting') return leave('first_day');
    }
    const registered = job.prUrl === null ? null : parseGitHubPrUrl(job.prUrl);
    if (registered === null || registered.number !== pr.number || registered.owner.toLowerCase() !== lane.repo.owner.toLowerCase() ||
      registered.repo.toLowerCase() !== lane.repo.repo.toLowerCase()) return leave('pr_not_registered');
    if (pr.draft !== false) return leave('draft');
    const recorded = this.recordedLaneBase(lane.jobId, laneRecord.id);
    if (recorded === null) return leave('lane_base_unrecorded');
    const baseRef = pr.baseRef ?? null;
    if (baseRef === null || baseRef !== recorded.branch || (job.baseBranch !== null && job.baseBranch !== baseRef)) {
      return leave('base_branch_differs', { base: baseRef, given: job.baseBranch ?? recorded.branch });
    }
    // Only into the repository's default branch: a stacked lane, whose
    // target is another lane's branch, could bring its own rules.
    const defaultBranch = pr.defaultBranch ?? null;
    if (defaultBranch === null || baseRef !== defaultBranch) return leave('not_default_branch', { base: baseRef, default_branch: defaultBranch });
    if (pr.mergeableState === null || pr.mergeableState === 'unknown') return { kind: 'wait', why: 'GitHub has not worked out whether it can merge', readyAt };
    if (pr.mergeableState !== 'clean') return leave('not_mergeable', { mergeable_state: pr.mergeableState });
    const hold = this.ownerHold(lane, pr);
    if (hold !== null) return leave(hold.reason, hold.extra);
    if (this.ledger.listPendingRebriefs({ jobId: lane.jobId }).length > 0 || this.ledger.hasOpenDirectiveRecoveryHold(lane.jobId)) {
      return leave('work_unsettled');
    }
    if (this.ledger.listPendingDirectives({ jobId: lane.jobId, states: LIVE_DIRECTIVE_STATES }).length > 0) {
      return { kind: 'wait', why: 'a minion is still working on it', readyAt };
    }
    return { kind: 'go', readyAt, repoPath: laneRecord.repoPath, recorded, baseRef };
  }

  /** Act on a standing that is not `go`: record a leave, or a wait that ran
   * past the hour. */
  private carryOut(standing: Exclude<Standing, { readonly kind: 'go' }>, lane: TrackedLane, pr: GhPull, head: string): void {
    if (standing.kind === 'leave') this.leave(lane, pr, head, standing.reason, standing.extra);
    else if (standing.kind === 'wait' && this.now() - standing.readyAt >= AUTO_MERGE_WAIT_LIMIT_MS) {
      this.leave(lane, pr, head, 'still_waiting', { waiting_on: standing.why });
    }
  }

  /** Read GitHub for head `head`, check everything again, then merge it,
   * leave it to the owner, or wait. */
  private async decide(pass: AutoMergePass, input: AutoMergeConsideration, head: string, first: Go, repoKey: string): Promise<void> {
    const { lane, pull } = input;
    const pr = pull!;
    const leave = (reason: AutoMergeLeftReason, extra: Readonly<Record<string, unknown>> = {}): void => {
      this.leave(lane, pr, head, reason, extra);
    };
    const checks = await input.call(`head checks ${repoFullName(lane.repo)}@${head.slice(0, 12)}`, () => this.host.readHeadChecks({ repo: lane.repo, sha: head }));
    const ci = headCiStatus(head, checks);
    if (ci === 'unreadable') return leave('checks_unreadable', { check_runs: checks.checkRunTotal, statuses: checks.statusTotal });
    if (ci === 'none') return leave('no_ci');
    if (ci === 'failed') return leave('ci_failed');
    if (ci === 'pending') throw new AutoMergeWait('CI has not finished');
    const reviews = await input.call(`reviews ${repoFullName(lane.repo)}#${pr.number}`, () => this.host.listPullReviews({ repo: lane.repo, number: pr.number }));
    if (changesRequested(reviews)) return leave('changes_requested');
    const { mergeBase, targetTip } = await input.call(`merge base ${repoFullName(lane.repo)}#${pr.number}`, () => this.host.mergeBase({ repo: lane.repo, base: first.baseRef, head }));
    // The last read from GitHub is done: from here to the record of the
    // request nothing awaits, so the ledger cannot change in between.
    const final = this.standing(lane, pr, head);
    if (final.kind !== 'go') {
      this.carryOut(final, lane, pr, head);
      return;
    }
    const judgement = this.classify({ repoPath: final.repoPath, base: mergeBase, head, target: targetTip, rulesAt: final.recorded.sha });
    if (!judgement.lowRisk) {
      return leave('not_low_risk', { why: LOW_RISK_REFUSAL_TEXT[judgement.reason], merge_base: mergeBase, target: targetTip, refusal: judgement.reason, path: judgement.path });
    }
    // The merge call is the one request that must not be cut off by the
    // budget after its record is written: without room for it, wait.
    if (input.callsLeft() < 1) throw new AutoMergeWait('the poll budget for this pass is spent');
    const identity = { head, pr: pr.number, url: pr.url, repo: repoFullName(lane.repo), branch: lane.branch, base_branch: final.baseRef, merge_base: mergeBase };
    this.ledger.appendCustomEvent({
      kind: AUTO_MERGE_REQUESTED_EVENT,
      jobId: lane.jobId,
      payload: { ...identity, ...filesRecord(judgement.files), rules_at: final.recorded.sha, manifest_blob: judgement.manifestBlob },
    });
    pass.repositoriesMerged.add(repoKey);
    let answer;
    try {
      answer = await input.call(`merge ${repoFullName(lane.repo)}#${pr.number}`, () => this.host.mergePull({ repo: lane.repo, number: pr.number, sha: head }));
    } catch (error) {
      if (ghRateLimited(error)) {
        // A throttle is never a refusal (review L2), whatever status GitHub
        // answered it with: the request was not taken. The head stays
        // undecided, and the pass ends as the poll ends it on any throttle.
        const throttle = error as GhApiError;
        this.ledger.appendCustomEvent({ kind: AUTO_MERGE_THROTTLED_EVENT, jobId: lane.jobId, payload: { head, pr: pr.number, repo: repoFullName(lane.repo) } });
        throw throttle instanceof GhRateLimitedError ? throttle : new GhRateLimitedError(throttle.message, throttle.causeText);
      }
      const status = ghHttpStatus(error);
      if (status !== null && status >= 400 && status < 500) {
        this.leave(lane, pr, head, 'github_refused', { status, message: error instanceof Error ? error.message.slice(0, 300) : String(error) }, judgement.files);
        return;
      }
      // A timeout, a server error or no answer: the merge may have happened.
      // The next pass settles it by what GitHub shows, and never asks again.
      this.log('warn', 'automatic merge: no answer from GitHub; the next pass settles it', { job: lane.jobId, pr: pr.number, error: String(error).slice(0, 300) });
      return;
    }
    if (!answer.merged) {
      this.leave(lane, pr, head, 'github_refused', { status: 200, message: answer.message.slice(0, 300) }, judgement.files);
      return;
    }
    this.recordMerged(lane, pr, head, { merge_commit_sha: answer.sha, files: judgement.files });
  }

  private recordMerged(
    lane: TrackedLane, pr: GhPull, head: string,
    input: { readonly merge_commit_sha: string | null; readonly files: readonly LowRiskFile[] | null; readonly seenAfterRestart?: boolean },
  ): void {
    this.ledger.appendCustomEvent({
      kind: AUTO_MERGE_MERGED_EVENT,
      jobId: lane.jobId,
      payload: {
        head, pr: pr.number, url: pr.url, repo: repoFullName(lane.repo), merge_commit_sha: input.merge_commit_sha,
        ...(input.seenAfterRestart === true ? { seen_after_restart: true } : {}),
      },
    });
    const files = input.files ?? [];
    const what = files.length > 0 ? ` (${describeClasses(files)})` : '';
    this.notifications.post({
      id: `${AUTO_MERGE_MERGED_NOTICE}:${lane.jobId}:${head}`,
      kind: AUTO_MERGE_MERGED_NOTICE,
      routing: 'fyi',
      severity: 'info',
      title: `GC merged ${repoFullName(lane.repo)} PR #${pr.number} by itself${what}`,
      detail: [
        ...(pr.url !== null ? [pr.url] : []),
        input.seenAfterRestart === true
          ? 'GC asked GitHub to merge it before a restart; GitHub shows it merged.'
          : 'It counted as low-risk because every changed file is one of these:',
        ...files.slice(0, AUTO_MERGE_RECORDED_PATHS).map((file) => `- ${file.path}: ${file.class}`),
        ...(files.length > AUTO_MERGE_RECORDED_PATHS ? [`- and ${files.length - AUTO_MERGE_RECORDED_PATHS} more`] : []),
        `Merged head ${head}${input.merge_commit_sha !== null ? `, merge commit ${input.merge_commit_sha}` : ''}.`,
        'To stop automatic merges: [merge] auto = "off" in config.toml, then gru restart (docs/CONFIG.md).',
      ].join('\n'),
    });
    this.log('info', 'automatic merge: merged a low-risk pull request', { job: lane.jobId, pr: pr.number, head });
  }

  /** Record that `head` is left to the owner. A head GC had judged low-risk
   * (`files`) also gets a FEED notice saying why. */
  private leave(
    lane: TrackedLane, pr: GhPull, head: string, reason: AutoMergeLeftReason,
    extra: Readonly<Record<string, unknown>> = {}, files: readonly LowRiskFile[] | null = null,
  ): void {
    this.ledger.appendCustomEvent({
      kind: AUTO_MERGE_LEFT_EVENT,
      jobId: lane.jobId,
      payload: { head, pr: pr.number, url: pr.url, repo: repoFullName(lane.repo), reason, why: AUTO_MERGE_REASON_TEXT[reason], ...extra },
    });
    if (files !== null || reason === 'outcome_unknown') {
      this.notifications.post({
        id: `${AUTO_MERGE_LEFT_NOTICE}:${lane.jobId}:${head}`,
        kind: AUTO_MERGE_LEFT_NOTICE,
        routing: 'fyi',
        severity: 'info',
        title: `${repoFullName(lane.repo)} PR #${pr.number} waits for you to merge it: ${AUTO_MERGE_REASON_TEXT[reason]}`,
        detail: [
          ...(pr.url !== null ? [pr.url] : []),
          `GC did not merge head ${head}: ${AUTO_MERGE_REASON_TEXT[reason]}.`,
          ...(typeof extra['message'] === 'string' && extra['message'] !== '' ? [`GitHub said: ${extra['message']}`] : []),
          'GC will not try this head again.',
        ].join('\n'),
      });
    }
    this.log('info', 'automatic merge: left to the owner', { job: lane.jobId, pr: pr.number, head, reason });
  }

  /** The newest merge request recorded for the job without an outcome. */
  private pendingRequest(jobId: string): Pending | null {
    return pendingAutoMerge(this.ledger, jobId);
  }

  /** Whether `head` already has an outcome (a pending request is read
   * separately; a throttled one leaves the head undecided). */
  private decided(jobId: string, head: string): boolean {
    return OUTCOME_EVENTS.some((kind) => this.ledger.latestJobEventByPayloadField(jobId, kind, 'head', head) !== null);
  }

  /** A request without an outcome, settled by what this pass sees: merged
   * at that head means GC's merge went through; anything else is left to
   * the owner, never asked again. */
  private settleObserved(lane: TrackedLane, pull: GhPull, pending: Pending): void {
    const files = this.recordedFiles(pending.payload);
    if (pull.merged && pull.headSha?.toLowerCase() === pending.head) {
      this.recordMerged(lane, pull, pending.head, { merge_commit_sha: pull.mergeCommitSha, files, seenAfterRestart: true });
      return;
    }
    this.leave(lane, pull, pending.head, 'outcome_unknown', { observed: pull.merged ? 'merged at another head' : pull.state }, files);
  }

  /** At the first pass of a process: a request whose job already finished
   * (its merge was observed before the outcome could be written) is settled
   * from the ledger. A live job's request is settled when its lane is next
   * observed. */
  private settleFinishedJobs(): void {
    if (this.ledger.countEvents(AUTO_MERGE_REQUESTED_EVENT) === 0) return;
    for (const job of this.ledger.listJobs()) {
      if (!isJobTerminal(job.status)) continue;
      const pending = this.pendingRequest(job.id);
      if (pending === null) continue;
      const merged = payloadOf(this.ledger.latestJobEvent(job.id, 'github.pr-merged'));
      const repo = typeof pending.payload['repo'] === 'string' ? pending.payload['repo'] : '';
      const [owner = '', name = ''] = repo.split('/');
      const lane: TrackedLane = { jobId: job.id, repo: { host: 'github.com', owner, repo: name }, branch: String(pending.payload['branch'] ?? ''), prNumber: null, prUrl: job.prUrl };
      const pr: GhPull = {
        number: Number(pending.payload['pr']), headRef: lane.branch, headSha: typeof merged?.['sha'] === 'string' ? merged['sha'] : null,
        state: job.status === 'merged' ? 'closed' : 'unknown', merged: job.status === 'merged' && merged?.['applied'] === true,
        mergeableState: null, mergeCommitSha: typeof merged?.['merge_commit_sha'] === 'string' ? merged['merge_commit_sha'] : null,
        url: typeof pending.payload['url'] === 'string' ? pending.payload['url'] : null,
      };
      this.settleObserved(lane, pr, pending);
    }
  }

  private recordedFiles(payload: Readonly<Record<string, unknown>>): readonly LowRiskFile[] | null {
    const files = payload['files'];
    if (!Array.isArray(files)) return null;
    return files.filter((file): file is LowRiskFile =>
      typeof file === 'object' && file !== null && typeof (file as LowRiskFile).path === 'string' && typeof (file as LowRiskFile).class === 'string');
  }

  private recordedLaneBase(jobId: string, laneId: string): { readonly branch: string; readonly sha: string } | null {
    const payload = payloadOf(this.ledger.latestJobEventByPayloadField(jobId, LANE_BASE_BRANCH_EVENT, 'id', laneId));
    const branch = payload?.['base_branch'];
    const sha = payload?.['base_sha'];
    return typeof branch === 'string' && branch !== '' && typeof sha === 'string' && /^[0-9a-f]{7,64}$/iu.test(sha)
      ? { branch, sha: sha.toLowerCase() }
      : null;
  }

  /** An owner hold, an open obligation or an open owner question about this
   * work. A question counts when it is bound to one of the job's agents or
   * names the job or the pull request. */
  private ownerHold(lane: TrackedLane, pr: GhPull): { readonly reason: AutoMergeLeftReason; readonly extra: Readonly<Record<string, unknown>> } | null {
    const now = this.now();
    // `pr:<repo>#<n>` is written with the repository's full name or its bare name.
    for (const subject of [`job:${lane.jobId}`, `pr:${repoFullName(lane.repo)}#${pr.number}`, `pr:${lane.repo.repo}#${pr.number}`]) {
      const hold = this.ledger.listDecisions({ subject, activeOnly: true, limit: 1000 })
        .find((decision) => decision.decision === 'hold' && (decision.recheckAt === null || Date.parse(decision.recheckAt) > now));
      if (hold !== undefined) return { reason: 'owner_hold', extra: { decision: hold.id } };
    }
    const open = this.ledger.listObligations({ jobId: lane.jobId, states: ['open', 'waiting', 'suspended'], limit: 1 });
    if (open.length > 0) return { reason: 'open_obligation', extra: { obligation: open[0]!.id } };
    const agents = new Set(this.ledger.listAgents().filter((agent) => agent.jobId === lane.jobId).map((agent) => agent.id));
    const names = [lane.jobId, ...(pr.url !== null ? [pr.url] : []), ...(lane.prUrl !== null ? [lane.prUrl] : [])];
    const question = this.openOwnerCards().find((card) =>
      (card.agentId !== null && agents.has(card.agentId)) ||
      names.some((name) => [card.kind, card.title, card.detail ?? '', card.decision === null ? '' : JSON.stringify(card.decision)].some((text) => text.includes(name))));
    return question === undefined ? null : { reason: 'owner_question', extra: { notification: question.id } };
  }

  private openOwnerCards(): readonly NotificationRecord[] {
    const cards: NotificationRecord[] = [];
    for (let offset = 0; ; offset += 500) {
      const page = this.ledger.listNotifications({ unackedOnly: true, routing: 'needs-owner', limit: 500, offset });
      cards.push(...page.filter((card) => card.id !== AUTO_MERGE_ON_CARD));
      if (page.length < 500) return cards;
    }
  }

  /** Whether some managed repository merges by default rather than by the
   * owner's own line: only then is the owner asked. */
  private cardNeeded(): boolean {
    const config = this.config();
    return this.managedRepos().some((name) => {
      const setting = mergeSettingFor(config, name);
      return !setting.explicit && setting.mode === 'low-risk';
    });
  }

  /** The newest card asked (`merge.auto-on`, then `merge.auto-on:2`, …), or
   * null before the first. */
  private currentCard(): NotificationRecord | null {
    let current: NotificationRecord | null = null;
    for (let index = 1; index <= AUTO_MERGE_CARD_MAX_ASKS; index += 1) {
      const card = this.ledger.getNotification(autoMergeCardId(index));
      if (card === null) return current;
      current = card;
    }
    return current;
  }

  /** Ask the owner, once per time it is needed, and carry out an answer. A
   * card withdrawn unanswered is a question never answered (review L1): when
   * a repository comes back into scope without its own line, GC asks again
   * under a new id. */
  private followOnCard(): void {
    let card = this.currentCard();
    if (!this.cardNeeded()) {
      // The config now answers for every repository: an unanswered card
      // asks about nothing any more.
      if (card !== null && card.resolvedAt === null && !notificationIsDecided(card)) {
        this.ledger.withdrawOwnerProposal(card.id, 'Your settings now say for every repository whether GC merges by itself, so this question is closed.');
      }
      return;
    }
    if (card === null || withdrawnUnanswered(card)) {
      const index = card === null ? 1 : cardIndex(card.id) + 1;
      if (index > AUTO_MERGE_CARD_MAX_ASKS) {
        this.log('warn', 'automatic merge: the question was withdrawn too often to ask again; nothing merges by default', { card: card?.id ?? null });
        return;
      }
      card = this.notifications.post({
        id: autoMergeCardId(index),
        kind: AUTO_MERGE_ON_CARD,
        routing: 'needs-owner',
        severity: 'info',
        title: 'GC can now merge low-risk pull requests by itself',
        detail: AUTO_MERGE_ON_DETAIL,
        decision: autoMergeOnDecision(),
      });
      this.log('info', 'automatic merge: asked the owner on FOR YOU', { card: card.id });
    }
    if (notificationIsDecided(card) && card.resolvedAt === null) {
      const off = card.decidedOption === AUTO_MERGE_TURN_OFF;
      try {
        this.ledger.resolveOwnerDecision(card.id, off
          ? 'Automatic merging is off for every repository without its own line in config.toml. To turn it on again, write [merge] auto = "low-risk" there and run gru restart.'
          : 'Automatic merging is on: GC merges low-risk pull requests by itself and tells you about each one in the feed.',
        { credential: 'internal', declaredActor: null });
      } catch (error) {
        if (!(error instanceof NotificationDecisionRefusal)) throw error;
        this.log('warn', 'automatic merge: the card could not be closed', { card: card.id, error: error.message });
      }
    }
  }

  /** When the board itself first showed a card, cached once known (a
   * receipt is never taken back); null while it has not. */
  private boardShownAt(id: string): number | null {
    const cached = this.boardShown.get(id);
    if (cached !== undefined) return cached;
    const receipt = this.ledger.firstNotificationShownOn(id, AUTO_MERGE_BOARD_SURFACES);
    const shown = receipt === null ? Number.NaN : Date.parse(receipt.ts);
    if (!Number.isFinite(shown)) return null;
    this.boardShown.set(id, shown);
    return shown;
  }

  /** The card's word for repositories without their own line. */
  private cardState(): 'on' | 'off' | 'waiting' {
    const card = this.currentCard();
    if (card === null || withdrawnUnanswered(card)) return 'waiting';
    if (card.decidedOption === AUTO_MERGE_TURN_OFF) return 'off';
    if (card.decidedOption === AUTO_MERGE_KEEP_ON) return 'on';
    // The day counts from when the board first showed the owner the card
    // (reviews M3, round 2 H1): on by default, never started behind their
    // back. `shownAt` is not that: the chat log's receipt is written when
    // the notice is logged, whether or not anyone reads it.
    const shown = this.boardShownAt(card.id);
    return shown !== null && this.now() - shown >= AUTO_MERGE_FIRST_DAY_MS ? 'on' : 'waiting';
  }
}
