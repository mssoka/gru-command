import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolveManagedRepoPathSync } from '../repos/managed-names.js';
import type { MergeConfig } from '../config.js';
import { mergeSettingFor, mergeWaitFor, mergeWaitMatch, type MergeRepoMode } from '../config.js';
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
import { classCounts, classifyLowRiskChange, LOW_RISK_REFUSAL_TEXT, type LowRiskFile, type LowRiskInput, type LowRiskJudgement, type WordingChange } from './low-risk.js';
import { judgeReviewedChange, REVIEWED_REFUSAL_TEXT, reviewedRefusalWhy, type ReviewedFile, type ReviewedInput, type ReviewedJudgement } from './reviewed-change.js';
import {
  AUTO_MERGE_HELD_EVENT,
  AUTO_MERGE_LOST_EVENT,
  AUTO_MERGE_MAIN_CHECKED_EVENT,
  AUTO_MERGE_REVERT_SCAN_EVENT,
  AUTO_MERGE_REVIEWED_ON_NOTICE,
  AUTO_MERGE_SETTING_EVENT,
  AUTO_MERGE_STOP_CARD,
  AUTO_MERGE_RED_EXPIRED_NOTICE,
  AUTO_MERGE_UNDO_FAILED_EVENT,
  AUTO_MERGE_UNDO_FAILED_NOTICE,
  AUTO_MERGE_UNDO_NOTICE,
  AUTO_MERGE_UNDO_OPENED_EVENT,
  AUTO_MERGE_UNDO_REQUESTED_EVENT,
  currentStop,
  followStopCards,
  githubSentence,
  latestSetting,
  LATE_WATCHED_MERGES,
  LOST_MERGE_WATCH_MS,
  MAIN_CHECKS_LIMIT_MS,
  mainChecksOutcome,
  ghAnswerStatus,
  mergeLost,
  recordedAutoMerges,
  recordedMainChecks,
  recordStop,
  redMainWorkflow,
  REVERT_WATCHED_MERGES,
  repoKeyOf,
  revertedMerge,
  RevertScanGapError,
  revertSurelyMissing,
  postStopCard,
  standingStop,
  stopAnswered,
  stopLiftedAt,
  type AutoMergeStopReason,
  type GhReviewedPort,
  type RecordedAutoMerge,
} from './reviewed-merge.js';
import { LANE_BASE_BRANCH_EVENT } from './worktree-port.js';
import { checklistEventSetFromLedger, evaluateChecklist, JOB_TEST_CHECKLIST_WAIVER_EVENT } from '../game/checklist.js';
import type { RepoMergeView } from '../repos/overview.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Automatic merging of low-risk pull requests (issue #702; owner ruling
 * 2026-12-16): on by default, per repository in GC's config, for changes
 * that only touch documentation, tests, or wording (changed sentences in
 * quoted strings). The mechanical classifier is a first filter; a wording
 * change ALSO needs Perkins's verdict to confirm the exact changed strings
 * are only shown to people (#711). The SERVICE merges, in code; no model
 * decides that a change is low-risk.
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

/** A merge the owner asked for with MERGE on a ready row
 * (src/dispatch/owner-merge.ts): asked, merged, or refused by GitHub. */
export const OWNER_MERGE_REQUESTED_EVENT = 'merge.owner-requested';
export const OWNER_MERGE_MERGED_EVENT = 'merge.owner-merged';
export const OWNER_MERGE_REFUSED_EVENT = 'merge.owner-refused';

/** Whether the owner asked GC to merge `head` and GitHub did not refuse:
 * GC then never asks for the same merge by itself. */
export function ownerMergeAsked(ledger: Pick<LedgerApi, 'latestJobEventByPayloadField'>, jobId: string, head: string): boolean {
  const asked = ledger.latestJobEventByPayloadField(jobId, OWNER_MERGE_REQUESTED_EVENT, 'head', head);
  if (asked === null) return false;
  const refused = ledger.latestJobEventByPayloadField(jobId, OWNER_MERGE_REFUSED_EVENT, 'head', head);
  return refused === null || refused.seq < asked.seq;
}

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
  | 'wording_unconfirmed'
  | 'behind_base'
  | 'kept_for_owner'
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
  not_low_risk: 'it changes more than documentation, tests or wording',
  wording_unconfirmed: 'it changes text in a string that Perkins did not confirm is only shown to people',
  behind_base:
    'the main branch moved on since Perkins passed it, so it waits until its branch is updated and Perkins and CI pass it again',
  kept_for_owner: 'it changes something that always waits for you',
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
  /** Repositories whose last merge and reverts this pass already looked at
   * (#712). A pass made without it looks each time. */
  readonly repositoriesWatched?: Set<string>;
  /** Repositories whose reverts this pass already looked for. A pass made
   * without it looks each time. */
  readonly revertsScanned?: Set<string>;
}

/** The step the GitHub signal poll calls for every observed lane, then
 * once for the repositories no lane brought up. */
export interface AutoMergeStep {
  beginPass(): AutoMergePass;
  consider(pass: AutoMergePass, input: AutoMergeConsideration): Promise<void>;
  watchRepositories(pass: AutoMergePass, call: AutoMergeConsideration['call'], callsLeft: () => number): Promise<void>;
}

export type AutoMergeLedger = Pick<
  LedgerApi,
  | 'getJob' | 'listJobs' | 'listWorktrees' | 'listRounds' | 'latestRoundEvent' | 'latestJobEvent' | 'latestJobEventByPayloadField' | 'listJobEventsByKinds'
  | 'appendCustomEvent' | 'listDecisions' | 'listObligations' | 'listNotifications' | 'listAgents'
  | 'getNotification' | 'firstNotificationShownOn' | 'resolveOwnerDecision' | 'withdrawOwnerProposal' | 'countEvents'
  | 'listPendingDirectives' | 'listPendingRebriefs' | 'hasOpenDirectiveRecoveryHold'
  | 'listEventsByPayloadFieldNoCase' | 'latestEventsPerPayloadGroup' | 'latestEventByPayloadField'
  | 'resolveNotificationById' | 'resolveNotificationsByIdPrefix' | 'listOpenNotificationsByKinds' | 'getEvent'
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
  /** What a `"reviewed"` repository merges (#712); the real one unless a
   * test swaps it. */
  readonly judgeReviewed?: (input: ReviewedInput) => ReviewedJudgement;
  /** The default branch's commits and GitHub's revert (#712). Needed only
   * when a repository is set to `"reviewed"`, or for Undo. */
  readonly reviewedHost?: GhReviewedPort;
  /** Whether a managed repository runs in game mode (#749 review): only
   * there do its owner checks hold a merge. Left out, every repository's
   * ledger is read (a software job has no checklist, so nothing holds). */
  readonly isGameRepo?: (repoName: string) => boolean;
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
  readonly repoName: string;
  readonly mode: Exclude<MergeRepoMode, 'off'>;
  readonly recorded: { readonly branch: string; readonly sha: string };
  readonly baseRef: string;
};
type Standing =
  | { readonly kind: 'nothing' }
  | {
    readonly kind: 'wait';
    readonly why: string;
    readonly readyAt: number;
    readonly reviewed?: boolean;
    /** The stop that holds it (#712): a stop never ends in a leave, and its
     * hour starts again once the stop is lifted. */
    readonly stop?: EventRecord;
    /** The owner check that holds it (#749 review): like a stop it never
     * ends in a leave; its hour starts again once the owner ticks or waives
     * the check. */
    readonly ownerCheck?: OwnerCheckHold;
  }
  | { readonly kind: 'leave'; readonly reason: AutoMergeLeftReason; readonly extra: Readonly<Record<string, unknown>> }
  | Go;
const NOTHING: Standing = { kind: 'nothing' };

function sameRepository(left: { readonly host: string; readonly owner: string; readonly repo: string }, right: RepoRef): boolean {
  return left.host.toLowerCase() === right.host.toLowerCase() && left.owner.toLowerCase() === right.owner.toLowerCase() &&
    left.repo.toLowerCase() === right.repo.toLowerCase();
}

/** How often a `"reviewed"` repository's main branch is read for reverts
 * when no merge is about to happen (#712). */
export const REVERT_SCAN_EVERY_MS = 5 * 60 * 1000;

export interface AutoMergeUndoResult {
  readonly revertNumber: number;
  readonly revertUrl: string;
  /** The revert was opened by an earlier Undo. */
  readonly already: boolean;
}

/** Undo refused before GitHub was asked. */
export class AutoMergeUndoRefusal extends Error {
  constructor(readonly code: 'not_found' | 'not_undoable' | 'in_progress', message: string) {
    super(message);
    this.name = 'AutoMergeUndoRefusal';
  }
}

/** Undo asked GitHub and failed: `title` and `lines` are what its FOR YOU
 * row says, true whether or not a revert exists (review L-e). */
export class AutoMergeUndoFailed extends Error {
  readonly title: string;
  readonly lines: readonly string[];

  constructor(title: string, lines: readonly string[], cause: unknown) {
    super(`${title}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'AutoMergeUndoFailed';
    this.title = title;
    this.lines = lines;
  }
}

const REVIEWED_ON_DETAIL = [
  'Code that Perkins passed reaches your main branch without you reading it first. Where that main branch goes live by itself, these merges go live too.',
  'GC merges a pull request only when Perkins passed its exact head, every check on it is green, the main branch is green and the branch is up to date with it.',
  'It merges one at a time: the checks on its last merge must pass first.',
  'Changes to CI, agent instructions, dependencies, deploys, migrations, build settings and the paths under [merge.wait] always wait for you.',
  'Every merge shows in this feed with Undo, which opens a pull request that reverts it, for you to merge.',
  'Undo, a revert, or failed checks on GC\'s merge stop GC here until you start it again on FOR YOU.',
  'To stop: set the repository to "low-risk" or "off" under [merge.repos] in config.toml, then gru restart (docs/CONFIG.md).',
].join('\n');

/** Waiting: nothing is recorded, and the next pass looks again. */
/** A required owner check of a game change's frozen test checklist that the
 * owner has neither ticked done nor waived (#749 review). */
export interface OwnerCheckHold {
  readonly id: string;
  readonly label: string;
}

/**
 * #749 review (owner ruling 2026-12-19): the first required owner check of
 * the job's frozen game test checklist that the owner has neither ticked done
 * nor waived for the checklist's commit, or null. No checklist, a planned one,
 * or only optional owner checks hold nothing. A checklist GC cannot read holds
 * (fails closed) under its own name.
 */
export function pendingOwnerCheck(
  ledger: Pick<LedgerApi, 'latestJobEvent' | 'listJobEventsByKinds'>,
  jobId: string,
): OwnerCheckHold | null {
  let events;
  try {
    events = checklistEventSetFromLedger(ledger, jobId);
  } catch {
    return { id: 'checklist-unreadable', label: 'GC could not read the game test checklist' };
  }
  if (events === null || events.checklist.source !== 'review' || events.checklist.headSha === null) return null;
  const view = evaluateChecklist(events);
  const item = view.ownerItems.find((entry) => entry.required && entry.state !== 'waived' && entry.state !== 'passed');
  return item === undefined ? null : { id: item.id, label: item.label };
}

class AutoMergeWait {
  constructor(readonly why: string) {}
}

/** In a `"reviewed"` repository (#712), why GC left `head` to the owner,
 * for the FOR YOU ready row: what it waits for. Null for any other head. */
export function autoMergeNote(
  ledger: Pick<LedgerApi, 'latestJobEventByPayloadField' | 'getEvent' | 'listEventsByPayloadFieldNoCase' | 'latestEventByPayloadField' | 'latestJobEvent' | 'listJobEventsByKinds'>,
  jobId: string,
  head: string,
): string | null {
  // A stop holds it (#712): it waits, in either setting.
  const held = payloadOf(ledger.latestJobEventByPayloadField(jobId, AUTO_MERGE_HELD_EVENT, 'head', head.toLowerCase()));
  const stop = typeof held?.['stop'] === 'number' ? standingStop(ledger, held['stop']) : null;
  if (stop !== null) {
    const why = payloadOf(stop)?.['why'];
    return `Waits: GC stopped merging by itself in this repository${typeof why === 'string' ? ` (${why})` : ''}. ` +
      'Once you answer "Start again" on FOR YOU, GC looks at this one again; you can also merge it yourself.';
  }
  // An owner check holds it (#749 review): in either setting, while the
  // owner has neither ticked nor waived it.
  if (typeof held?.['owner_check'] === 'string') {
    const check = pendingOwnerCheck(ledger, jobId);
    if (check !== null) {
      return `Waits for your check "${check.label}": tick it Done or waive it with a reason on its game test checklist, ` +
        'and GC merges it by itself. You can also merge it yourself.';
    }
  }
  const payload = payloadOf(ledger.latestJobEventByPayloadField(jobId, AUTO_MERGE_LEFT_EVENT, 'head', head.toLowerCase()));
  if (payload === null || payload['mode'] !== 'reviewed') return null;
  if (payload['reason'] === 'behind_base') {
    return 'Waits for its branch to be updated: the main branch moved on since Perkins passed it. GC merges it by itself once Perkins and CI pass the updated branch, or you can merge it now.';
  }
  if (payload['reason'] === 'still_waiting' && typeof payload['waiting_on'] === 'string') {
    return `GC left this one to you: an hour after Perkins passed it, it still waited (${payload['waiting_on']}).`;
  }
  const why = payload['why'];
  return typeof why === 'string' && why !== '' ? `GC left this one to you: ${why}.` : null;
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

/** Whether `head` is merged (by GC itself, or by the owner's MERGE), or GC asked GitHub to less than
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
 * it was merged, the end of the 5 minutes while its request is unanswered;
 * null when it is false now. A page that shows the answer (the build
 * status, #693) is told again at that moment. */
export function autoMergeHeadUntil(
  ledger: Pick<LedgerApi, 'latestJobEvent' | 'latestJobEventByPayloadField'>,
  jobId: string,
  head: string,
  now: number,
): number | null {
  const normalized = head.toLowerCase();
  for (const kind of [AUTO_MERGE_MERGED_EVENT, OWNER_MERGE_MERGED_EVENT]) {
    if (ledger.latestJobEventByPayloadField(jobId, kind, 'head', normalized) !== null) return Number.POSITIVE_INFINITY;
  }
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
const SHA256_HEX = /^[0-9a-f]{64}$/u;

/** Canonical key of one changed string: exact path, line and contents. */
function wordingChangeKey(change: WordingChange): string {
  return `${change.path}\0${change.line}\0${change.before}\0${change.after}`;
}

/** Compare the mechanical first filter's changed strings with Perkins's
 * confirmed list as multisets: order-independent, duplicates counted. */
function compareWordingLists(expected: readonly WordingChange[], confirmed: readonly WordingChange[]): 'ok' | 'incomplete' | 'disagree' {
  const remaining = new Map<string, number>();
  for (const change of confirmed) {
    const key = wordingChangeKey(change);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  let missing = false;
  for (const change of expected) {
    const key = wordingChangeKey(change);
    const count = remaining.get(key) ?? 0;
    if (count === 0) missing = true;
    else remaining.set(key, count - 1);
  }
  const extra = [...remaining.values()].some((count) => count > 0);
  if (missing && !extra) return 'incomplete';
  if (missing || extra) return 'disagree';
  return 'ok';
}

/** Why Perkins's wording confirmation cannot authorize a low-risk merge, or
 * null when none is needed or the mechanical list and verdict agree exactly
 * (#711). The confirmation must be bound to the exact head, the merge base
 * the change was judged against, and the frozen diff/spec hashes. The head
 * and base are re-checked here; the diff/spec hashes are shape-checked only
 * because the ledger writer copies them from the frozen manifest (`whole.ts`
 * -> `perkins.ts`). Whether a listed string is truly only shown to people is
 * Perkins's judgment: GC checks list completeness and binding, not semantics
 * (the pinned policy forbids queries, compared text, keys and model
 * instructions). */
function wordingConfirmationProblem(
  ledger: Pick<LedgerApi, 'listRounds' | 'latestRoundEvent'>,
  jobId: string,
  head: string,
  mergeBase: string,
  expected: readonly WordingChange[],
): string | null {
  const round = ledger.listRounds(jobId).at(-1);
  const review = round === undefined ? null : ledger.latestRoundEvent(round.id, 'round.perkins-review');
  const payload = payloadOf(review);
  const raw = payload?.['humanText'];
  if (raw === undefined) return expected.length > 0 ? 'missing' : null;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'malformed';
  const block = raw as Readonly<Record<string, unknown>>;
  const target = block['targetSha'];
  if (typeof target !== 'string' || target.trim().toLowerCase() !== head.toLowerCase()) return 'other_commit';
  const diffBase = block['diffBaseSha'];
  if (typeof diffBase !== 'string' || diffBase.trim().toLowerCase() !== mergeBase.toLowerCase()) return 'other_diff_base';
  const diffSha = block['diffSha256'];
  const specSha = block['specSha256'];
  if (typeof diffSha !== 'string' || !SHA256_HEX.test(diffSha) || typeof specSha !== 'string' || !SHA256_HEX.test(specSha)) return 'missing_frozen_binding';
  const strings = block['strings'];
  if (!Array.isArray(strings)) return 'malformed';
  const confirmed: WordingChange[] = [];
  for (const entry of strings) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return 'malformed';
    const value = entry as Readonly<Record<string, unknown>>;
    if (Object.keys(value).sort().join('\0') !== ['after', 'before', 'line', 'path'].sort().join('\0')) return 'malformed';
    const { path, line, before, after } = value;
    if (typeof path !== 'string' || !Number.isSafeInteger(line) || typeof before !== 'string' || typeof after !== 'string') return 'malformed';
    confirmed.push({ path, line: Number(line), before, after });
  }
  if (expected.length === 0) return confirmed.length === 0 ? null : 'disagree';
  const comparison = compareWordingLists(expected, confirmed);
  return comparison === 'ok' ? null : comparison;
}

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

/** A changed file as an automatic merge's notice lists it. */
interface MergedFile {
  readonly path: string;
  /** Its class (documentation, test) or, for code, what happened to it. */
  readonly label: string;
}

const STATUS_WORD: Readonly<Record<ReviewedFile['status'], string>> = { A: 'added', M: 'changed', D: 'deleted', T: 'type changed' };

function lowRiskFileView(file: LowRiskFile): MergedFile {
  return { path: file.path, label: file.class };
}

function reviewedFileView(file: ReviewedFile): MergedFile {
  return { path: file.path, label: STATUS_WORD[file.status] };
}

function reviewedFilesRecord(files: readonly ReviewedFile[]): Readonly<Record<string, unknown>> {
  const hash = createHash('sha256');
  for (const file of files) hash.update(`${file.status}\0${file.path}\0`);
  return {
    file_count: files.length,
    files: files.slice(0, AUTO_MERGE_RECORDED_PATHS).map((file) => ({ path: file.path, status: file.status })),
    files_sha256: hash.digest('hex'),
  };
}

function describeClasses(files: readonly MergedFile[]): string {
  const counts = {
    documentation: files.filter((file) => file.label === 'documentation').length,
    test: files.filter((file) => file.label === 'test').length,
    wording: files.filter((file) => file.label === 'wording').length,
  };
  const parts = (['documentation', 'test', 'wording'] as const)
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
    question: 'Should GC merge pull requests that only change documentation, tests or text people read by itself?',
    context:
      'GC can now merge such a pull request by itself once Perkins approved it and its checks passed. ' +
      'Text inside code merges only when Perkins confirms every changed string is only shown to people. ' +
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
  private readonly judgeReviewed: (input: ReviewedInput) => ReviewedJudgement;
  private readonly reviewedHost: GhReviewedPort | null;
  private readonly isGameRepo: (repoName: string) => boolean;
  private readonly now: () => number;
  private readonly log: Log;
  private restartSettled = false;
  /** When each repository's reverts were last looked for (#712). */
  private readonly revertsReadAt = new Map<string, number>();
  /** Undo requests under way, by notification id. */
  private readonly undoing = new Set<string>();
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
    this.judgeReviewed = options.judgeReviewed ?? judgeReviewedChange;
    this.reviewedHost = options.reviewedHost ?? null;
    this.isGameRepo = options.isGameRepo ?? (() => true);
    this.now = options.now ?? Date.now;
    this.log = options.log ?? (() => {});
  }

  beginPass(): AutoMergePass {
    if (!this.restartSettled) {
      this.restartSettled = true;
      this.settleFinishedJobs();
    }
    this.recordSettings();
    this.followOnCard();
    followStopCards(this.ledger, (msg, fields) => this.log('info', msg, fields));
    return { repositoriesMerged: new Set(), repositoriesWatched: new Set(), revertsScanned: new Set() };
  }

  async consider(pass: AutoMergePass, input: AutoMergeConsideration): Promise<void> {
    const { lane, pull } = input;
    if (pull === null) return;
    const pending = this.pendingRequest(lane.jobId);
    if (pending !== null) {
      this.settleObserved(lane, pull, pending);
      return;
    }
    // A stop whose card could not be posted gets it now (review M1).
    const stop = currentStop(this.ledger, lane.repo);
    if (stop !== null) postStopCard(this.ledger, this.notifications, stop);
    if (this.mergingOn(lane)) this.noteExpiredRed(lane.repo);
    // One spelling of a repository in both watches (round 3, L4).
    const repoKey = repoKeyOf(lane.repo);
    await this.watchOncePerPass(pass, input, repoKey);
    const head = pull.headSha?.toLowerCase() ?? null;
    if (head === null || !FULL_SHA.test(head)) return;
    const first = this.standing(lane, pull, head);
    if (first.kind !== 'go') {
      this.carryOut(first, lane, pull, head);
      return;
    }
    if (pass.repositoriesMerged.has(repoKey)) return;
    try {
      await this.decide(pass, input, head, first, repoKey);
    } catch (error) {
      if (error instanceof AutoMergeWait) {
        this.carryOut({ kind: 'wait', why: error.why, readyAt: first.readyAt, reviewed: first.mode === 'reviewed' }, lane, pull, head);
        return;
      }
      if (error instanceof GhBudgetExceededError || error instanceof GhRateLimitedError) throw error;
      if (error instanceof GhApiError) {
        // A read GitHub did not answer is tried again next pass, up to the
        // same hour as any other wait.
        this.log('warn', 'automatic merge: a GitHub read failed; trying again next pass', { job: lane.jobId, error: error.message.slice(0, 300) });
        this.carryOut({ kind: 'wait', why: 'GitHub could not be read', readyAt: first.readyAt, reviewed: first.mode === 'reviewed' }, lane, pull, head);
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
    const passedAt = perkinsReadyAt(this.ledger, lane.jobId, head);
    if (passedAt === null) return NOTHING;
    // A head a stop held counts its hour from when the stop was lifted.
    const liftedAt = stopLiftedAt(this.ledger, lane.repo);
    let readyAt = liftedAt !== null && liftedAt > passedAt ? liftedAt : passedAt;
    // Once the repository's setting is known, a `"reviewed"` repository's
    // leaves say so: its FOR YOU row then says why (#712).
    let reviewed = false;
    const leave = (reason: AutoMergeLeftReason, extra: Readonly<Record<string, unknown>> = {}): Standing =>
      ({ kind: 'leave', reason, extra: reviewed ? { ...extra, mode: 'reviewed' } : extra });
    const laneRecord = this.ledger.listWorktrees({ jobId: lane.jobId }).find((record) => record.kind === 'job' && record.status !== 'swept');
    if (laneRecord === undefined) return leave('lane_unavailable');
    // The pull request must be in the lane's own repository (review M2):
    // the PR link is free text, the checkout's origin is not.
    const origin = this.laneRemote(laneRecord.repoPath);
    if (origin === null || !sameRepository(origin, lane.repo)) return leave('repository_not_managed', { origin: origin === null ? null : `${origin.host}/${origin.owner}/${origin.repo}` });
    const repoName = this.repoNameFor(laneRecord.repoPath);
    if (repoName === null || !this.managedRepos().includes(repoName)) return leave('repository_not_managed');
    const setting = mergeSettingFor(this.config(), repoName);
    const mode = setting.mode;
    reviewed = mode === 'reviewed';
    if (mode === 'off') return leave('auto_off', { setting: 'config' });
    if (!setting.explicit) {
      const card = this.cardState();
      if (card === 'off') return leave('auto_off', { setting: 'card' });
      if (card === 'waiting') return leave('first_day');
    }
    // A stop (#712: Undo, a revert, or failed or unfinished checks on GC's
    // own merge) holds every automatic merge in the repository until the
    // owner starts it again or writes a new setting. It is a wait, never a
    // leave: after "Start again" GC looks at the same head again.
    const stop = currentStop(this.ledger, lane.repo);
    if (stop !== null) return { kind: 'wait', why: 'GC has stopped merging by itself in this repository', readyAt, reviewed, stop };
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
    if (pr.mergeableState === null || pr.mergeableState === 'unknown') return { kind: 'wait', why: 'GitHub has not worked out whether it can merge', readyAt, reviewed };
    if (reviewed && pr.mergeableState === 'behind') return leave('behind_base', { mergeable_state: pr.mergeableState });
    if (pr.mergeableState !== 'clean') return leave('not_mergeable', { mergeable_state: pr.mergeableState });
    const hold = this.ownerHold(lane, pr);
    if (hold !== null) return leave(hold.reason, hold.extra);
    // A required owner check of a game change holds it (#749 review, owner
    // ruling 2026-12-19), in either setting and for every class of change,
    // until the owner ticks it done or waives it with a reason. Like a stop
    // it is a wait, never a leave, and its hour starts from the release.
    if (this.isGameRepo(repoName)) {
      const ownerCheck = pendingOwnerCheck(this.ledger, lane.jobId);
      if (ownerCheck !== null) return { kind: 'wait', why: `it waits for your check "${ownerCheck.label}"`, readyAt, reviewed, ownerCheck };
      const released = this.ledger.latestJobEvent(lane.jobId, JOB_TEST_CHECKLIST_WAIVER_EVENT);
      const releasedAt = released === null ? Number.NaN : Date.parse(released.ts);
      if (Number.isFinite(releasedAt) && releasedAt > readyAt) readyAt = releasedAt;
    }
    if (this.ledger.listPendingRebriefs({ jobId: lane.jobId }).length > 0 || this.ledger.hasOpenDirectiveRecoveryHold(lane.jobId)) {
      return leave('work_unsettled');
    }
    if (this.ledger.listPendingDirectives({ jobId: lane.jobId, states: LIVE_DIRECTIVE_STATES }).length > 0) {
      return { kind: 'wait', why: 'a minion is still working on it', readyAt, reviewed };
    }
    // A red main branch pauses every automatic merge in the repository
    // (#712), whoever turned it red; green lifts the pause.
    if (redMainWorkflow(this.ledger, lane.repo, this.now()).red !== null) return { kind: 'wait', why: 'the main branch is red', readyAt, reviewed };
    if (mode === 'reviewed') {
      const previous = this.previousMergeUnsettled(lane.repo, repoName);
      if (previous !== null) return { kind: 'wait', why: previous, readyAt, reviewed };
    }
    return { kind: 'go', readyAt, repoPath: laneRecord.repoPath, repoName, mode, recorded, baseRef };
  }

  /**
   * One at a time (#712): in a `"reviewed"` repository, GC merges only once
   * its previous merge there is settled: GitHub answered the merge request,
   * and the checks on the merge commit passed, or nothing ran on it (see
   * {@link mainChecksOutcome}). Merges from before the repository was set to
   * `"reviewed"` do not count. Returns what it waits for, or null.
   */
  private previousMergeUnsettled(repo: RepoRef, repoName: string): string | null {
    const since = latestSetting(this.ledger, repoName)?.seq ?? 0;
    const requested = this.ledger.listEventsByPayloadFieldNoCase(AUTO_MERGE_REQUESTED_EVENT, 'repo', repoFullName(repo), 1)[0] ?? null;
    if (requested !== null && requested.seq > since && requested.jobId !== null && pendingAutoMerge(this.ledger, requested.jobId) !== null) {
      return 'GitHub has not answered GC\'s last merge in this repository';
    }
    const latest = recordedAutoMerges(this.ledger, AUTO_MERGE_MERGED_EVENT, repo, 1)[0];
    if (latest === undefined || latest.seq <= since) return null;
    const outcome = recordedMainChecks(this.ledger, latest);
    // A failed or unfinished outcome recorded a stop: while it stands the
    // head is left above, and once the owner starts GC again it is settled.
    // A merge gone from the main branch was settled by its own stop.
    if (outcome !== null || mergeLost(this.ledger, latest)) return null;
    return 'the checks on GC\'s last merge in this repository have not finished';
  }

  /** Act on a standing that is not `go`: record a leave, or a wait that ran
   * past the hour. */
  private carryOut(standing: Exclude<Standing, { readonly kind: 'go' }>, lane: TrackedLane, pr: GhPull, head: string): void {
    if (standing.kind === 'leave') this.leave(lane, pr, head, standing.reason, standing.extra);
    else if (standing.kind === 'wait' && standing.stop !== undefined) this.recordHeld(lane, pr, head, standing.stop);
    else if (standing.kind === 'wait' && standing.ownerCheck !== undefined) this.recordOwnerCheckHeld(lane, pr, head, standing.ownerCheck);
    else if (standing.kind === 'wait' && this.now() - standing.readyAt >= AUTO_MERGE_WAIT_LIMIT_MS) {
      this.leave(lane, pr, head, 'still_waiting', { waiting_on: standing.why, ...(standing.reviewed === true ? { mode: 'reviewed' } : {}) });
    }
  }

  /** Read GitHub for head `head`, check everything again, then merge it,
   * leave it to the owner, or wait. */
  private async decide(pass: AutoMergePass, input: AutoMergeConsideration, head: string, first: Go, repoKey: string): Promise<void> {
    const { lane, pull } = input;
    const pr = pull!;
    const leave = (reason: AutoMergeLeftReason, extra: Readonly<Record<string, unknown>> = {}): void => {
      this.leave(lane, pr, head, reason, first.mode === 'reviewed' ? { ...extra, mode: 'reviewed' } : extra);
    };
    // A revert that landed since the last look stops this merge (#712).
    if (first.mode === 'reviewed') await this.watchRepository(pass, input, first.repoName, first.baseRef, true);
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
    let files: readonly MergedFile[];
    let record: Readonly<Record<string, unknown>>;
    if (final.mode === 'reviewed') {
      // Perkins read the change against the main branch as it then was. A
      // branch behind the main branch's tip would bring in, untested
      // together, whatever landed since: it waits to be updated, then for
      // Perkins and CI to pass the new head (owner, 2026-12-16).
      const reviewedBase = this.reviewedDiffBase(lane.jobId, head);
      if (mergeBase !== targetTip || reviewedBase !== mergeBase) {
        return leave('behind_base', { merge_base: mergeBase, target: targetTip, reviewed_base: reviewedBase });
      }
      const judgement = this.judgeReviewed({
        repoPath: final.repoPath, base: mergeBase, head, target: targetTip,
        ownerWait: mergeWaitFor(this.config(), final.repoName),
      });
      if (!judgement.mergeable) {
        return leave('kept_for_owner', {
          why: reviewedRefusalWhy(judgement), refusal: judgement.reason, path: judgement.path, ...(judgement.word !== undefined ? { word: judgement.word } : {}), merge_base: mergeBase,
        });
      }
      files = judgement.files.map(reviewedFileView);
      record = reviewedFilesRecord(judgement.files);
    } else {
      const judgement = this.classify({ repoPath: final.repoPath, base: mergeBase, head, target: targetTip, rulesAt: final.recorded.sha });
      if (!judgement.lowRisk) {
        return leave('not_low_risk', { why: LOW_RISK_REFUSAL_TEXT[judgement.reason], merge_base: mergeBase, target: targetTip, refusal: judgement.reason, path: judgement.path });
      }
      // The owner's own paths wait in both modes (#712).
      const held = judgement.files.find((file) => mergeWaitMatch(mergeWaitFor(this.config(), final.repoName), file.path) !== null);
      if (held !== undefined) {
        return leave('kept_for_owner', { why: REVIEWED_REFUSAL_TEXT.owner_wait_path, refusal: 'owner_wait_path', path: held.path, merge_base: mergeBase });
      }
      // Wording is never accepted on the mechanical first filter alone
      // (#711): Perkins's verdict must list the exact same changed strings,
      // bound to this head and frozen review, or the head waits for the owner.
      const wording = judgement.wording;
      if (!Array.isArray(wording)) throw new Error('automatic merge: the low-risk classifier returned no wording list');
      const wordingFileCount = judgement.files.filter((file) => file.class === 'wording').length;
      if (wordingFileCount > 0 && wording.length === 0) {
        throw new Error('automatic merge: the low-risk classifier marked a file as wording but returned no changed strings');
      }
      if (wordingFileCount === 0 && wording.length > 0) {
        throw new Error('automatic merge: the low-risk classifier returned changed strings but no wording file');
      }
      const wordingProblem = wordingConfirmationProblem(this.ledger, lane.jobId, head, mergeBase, wording);
      if (wordingProblem !== null) {
        return leave('wording_unconfirmed', { wording_problem: wordingProblem, wording_strings: wording.length, merge_base: mergeBase });
      }
      const wordingDigest = wording.length === 0 ? null : createHash('sha256')
        .update(wording.map((change) => `${wordingChangeKey(change)}\0`).join(''))
        .digest('hex');
      files = judgement.files.map(lowRiskFileView);
      record = {
        ...filesRecord(judgement.files),
        ...(wording.length > 0 ? { wording_count: wording.length, wording_sha256: wordingDigest, human_text_confirmed: true } : {}),
        manifest_blob: judgement.manifestBlob,
      };
    }
    // The merge call is the one request that must not be cut off by the
    // budget after its record is written: without room for it, wait.
    if (input.callsLeft() < 1) throw new AutoMergeWait('the poll budget for this pass is spent');
    const identity = {
      head, pr: pr.number, url: pr.url, repo: repoFullName(lane.repo), host: lane.repo.host, repo_name: final.repoName, mode: final.mode,
      branch: lane.branch, base_branch: final.baseRef, merge_base: mergeBase,
    };
    this.ledger.appendCustomEvent({
      kind: AUTO_MERGE_REQUESTED_EVENT,
      jobId: lane.jobId,
      payload: { ...identity, ...record, rules_at: final.recorded.sha },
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
        this.leave(lane, pr, head, 'github_refused', { status, message: error instanceof Error ? error.message.slice(0, 300) : String(error) }, files);
        return;
      }
      // A timeout, a server error or no answer: the merge may have happened.
      // The next pass settles it by what GitHub shows, and never asks again.
      this.log('warn', 'automatic merge: no answer from GitHub; the next pass settles it', { job: lane.jobId, pr: pr.number, error: String(error).slice(0, 300) });
      return;
    }
    if (!answer.merged) {
      this.leave(lane, pr, head, 'github_refused', { status: 200, message: answer.message.slice(0, 300) }, files);
      return;
    }
    this.recordMerged(lane, pr, head, { merge_commit_sha: answer.sha, files, mode: final.mode, repoName: final.repoName });
  }

  private recordMerged(
    lane: TrackedLane, pr: GhPull, head: string,
    input: {
      readonly merge_commit_sha: string | null;
      readonly files: readonly MergedFile[] | null;
      readonly mode: Exclude<MergeRepoMode, 'off'>;
      readonly repoName: string | null;
      readonly seenAfterRestart?: boolean;
    },
  ): void {
    this.ledger.appendCustomEvent({
      kind: AUTO_MERGE_MERGED_EVENT,
      jobId: lane.jobId,
      payload: {
        head, pr: pr.number, url: pr.url, repo: repoFullName(lane.repo), host: lane.repo.host, repo_name: input.repoName, mode: input.mode,
        merge_commit_sha: input.merge_commit_sha,
        // The main branch it went into: GC's merge is watched by it after
        // its lane is gone (review round 2).
        ...(pr.defaultBranch !== undefined && pr.defaultBranch !== null ? { branch: pr.defaultBranch } : {}),
        ...(pr.title !== undefined ? { title: pr.title.slice(0, 300) } : {}),
        ...(input.seenAfterRestart === true ? { seen_after_restart: true } : {}),
      },
    });
    const files = input.files ?? [];
    const reviewed = input.mode === 'reviewed';
    const what = reviewed ? ' (code Perkins passed)' : files.length > 0 ? ` (${describeClasses(files)})` : '';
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
          : reviewed
            ? 'Perkins passed this exact head (his review is on the pull request), every check on it was green, the main branch was green and the branch was up to date with it. The changed files:'
            : 'It counted as low-risk because every changed file is one of these:',
        ...files.slice(0, AUTO_MERGE_RECORDED_PATHS).map((file) => `- ${file.path}: ${file.label}`),
        ...(files.length > AUTO_MERGE_RECORDED_PATHS ? [`- and ${files.length - AUTO_MERGE_RECORDED_PATHS} more`] : []),
        `Merged head ${head}${input.merge_commit_sha !== null ? `, merge commit ${input.merge_commit_sha}` : ''}.`,
        ...(reviewed
          ? [
            'GC merges nothing else here until the checks on this merge pass, or until ten minutes pass with nothing running on it; if they fail within the hour, it stops and asks you.',
            'Undo opens a pull request that reverts this one, for you to merge; GC never merges it. Undo also stops GC merging by itself here until you start it again.',
            'To stop automatic merges here: set the repository to "low-risk" or "off" under [merge.repos] in config.toml, then gru restart (docs/CONFIG.md).',
          ]
          : ['To stop automatic merges: [merge] auto = "off" in config.toml, then gru restart (docs/CONFIG.md).']),
      ].join('\n'),
    });
    this.log('info', reviewed ? 'automatic merge: merged code Perkins passed' : 'automatic merge: merged a low-risk pull request', { job: lane.jobId, pr: pr.number, head });
  }

  /** Record that `head` is left to the owner. A head GC had judged it could
   * merge (`files`), and in a `"reviewed"` repository a head that waits for
   * an update or for the owner, also get a FEED notice saying why. */
  private leave(
    lane: TrackedLane, pr: GhPull, head: string, reason: AutoMergeLeftReason,
    extra: Readonly<Record<string, unknown>> = {}, files: readonly MergedFile[] | null = null,
  ): void {
    const why = typeof extra['why'] === 'string' && reason === 'kept_for_owner' ? extra['why'] : AUTO_MERGE_REASON_TEXT[reason];
    this.ledger.appendCustomEvent({
      kind: AUTO_MERGE_LEFT_EVENT,
      jobId: lane.jobId,
      payload: { head, pr: pr.number, url: pr.url, repo: repoFullName(lane.repo), reason, why: AUTO_MERGE_REASON_TEXT[reason], ...extra },
    });
    if (files !== null || reason === 'outcome_unknown' || reason === 'behind_base' || reason === 'kept_for_owner' || reason === 'wording_unconfirmed') {
      const behind = reason === 'behind_base';
      this.notifications.post({
        id: `${AUTO_MERGE_LEFT_NOTICE}:${lane.jobId}:${head}`,
        kind: AUTO_MERGE_LEFT_NOTICE,
        routing: 'fyi',
        severity: 'info',
        title: behind
          ? `${repoFullName(lane.repo)} PR #${pr.number} waits for its branch to be updated`
          : `${repoFullName(lane.repo)} PR #${pr.number} waits for you to merge it: ${why}`,
        detail: [
          ...(pr.url !== null ? [pr.url] : []),
          `GC did not merge head ${head}: ${why}.`,
          ...(typeof extra['path'] === 'string' && extra['path'] !== '' ? [`The file: ${extra['path']}`] : []),
          ...(typeof extra['message'] === 'string' && extra['message'] !== '' ? [`GitHub said: ${extra['message']}`] : []),
          behind
            ? 'GC merges it by itself once its branch is updated and Perkins and CI pass the new head. You can also merge it yourself.'
            : 'GC will not try this head again.',
        ].join('\n'),
      });
    }
    this.log('info', 'automatic merge: left to the owner', { job: lane.jobId, pr: pr.number, head, reason });
  }

  /** The base Perkins read the newest round's change against. */
  private reviewedDiffBase(jobId: string, head: string): string | null {
    const round = this.ledger.listRounds(jobId).at(-1);
    if (round === undefined || round.targetRef?.trim().toLowerCase() !== head) return null;
    const base = payloadOf(this.ledger.latestRoundEvent(round.id, 'round.perkins-review'))?.['diffBaseSha'];
    return typeof base === 'string' && FULL_SHA.test(base.trim().toLowerCase()) ? base.trim().toLowerCase() : null;
  }

  /** Record each managed repository's setting when it changes; a repository
   * that is now `"reviewed"` gets one FEED notice (#712). */
  private recordSettings(): void {
    const config = this.config();
    for (const name of this.managedRepos()) {
      const mode = mergeSettingFor(config, name).mode;
      if (payloadOf(latestSetting(this.ledger, name))?.['mode'] === mode) continue;
      const event = this.ledger.appendCustomEvent({ kind: AUTO_MERGE_SETTING_EVENT, payload: { repo_name: name, mode } }) as EventRecord;
      if (mode !== 'reviewed') continue;
      this.notifications.post({
        id: `${AUTO_MERGE_REVIEWED_ON_NOTICE}:${name}:${event.seq}`,
        kind: AUTO_MERGE_REVIEWED_ON_NOTICE,
        routing: 'fyi',
        severity: 'info',
        title: `GC now merges code Perkins passed in ${name} by itself`,
        detail: REVIEWED_ON_DETAIL,
      });
      this.log('info', 'automatic merge: a repository merges code Perkins passed by itself', { repo: name });
    }
  }

  /** Whether GC merges by itself in the lane's repository (review L-d): its
   * setting is not off, and a setting the owner did not write waits for the
   * card's answer. */
  private mergingOn(lane: TrackedLane): boolean {
    const laneRecord = this.ledger.listWorktrees({ jobId: lane.jobId }).find((record) => record.kind === 'job' && record.status !== 'swept');
    if (laneRecord === undefined) return false;
    const repoName = this.repoNameFor(laneRecord.repoPath);
    if (repoName === null || !this.managedRepos().includes(repoName)) return false;
    const setting = mergeSettingFor(this.config(), repoName);
    return setting.mode !== 'off' && (setting.explicit || this.cardState() === 'on');
  }

  /** In a `"reviewed"` repository, the GitHub repository and default branch
   * the lane works in; null otherwise. */
  private reviewedTarget(lane: TrackedLane, pull: GhPull): { readonly repoName: string; readonly branch: string } | null {
    const laneRecord = this.ledger.listWorktrees({ jobId: lane.jobId }).find((record) => record.kind === 'job' && record.status !== 'swept');
    if (laneRecord === undefined) return null;
    const origin = this.laneRemote(laneRecord.repoPath);
    if (origin === null || !sameRepository(origin, lane.repo)) return null;
    const repoName = this.repoNameFor(laneRecord.repoPath);
    if (repoName === null || !this.managedRepos().includes(repoName)) return null;
    if (mergeSettingFor(this.config(), repoName).mode !== 'reviewed') return null;
    const branch = pull.defaultBranch ?? null;
    return branch === null ? null : { repoName, branch };
  }

  /** Once per pass per repository: in a `"reviewed"` repository, settle the
   * checks on GC's last merge and look for reverts, so a failure stops GC
   * even when no pull request is waiting to merge. A read GitHub does not
   * answer is tried again next pass. */
  private async watchOncePerPass(pass: AutoMergePass, input: AutoMergeConsideration, repoKey: string): Promise<void> {
    if (pass.repositoriesWatched?.has(repoKey) === true || input.pull === null) return;
    pass.repositoriesWatched?.add(repoKey);
    const target = this.reviewedTarget(input.lane, input.pull);
    if (target === null) return;
    try {
      await this.watchRepository(pass, input, target.repoName, target.branch, false);
    } catch (error) {
      if (!(error instanceof GhApiError) || error instanceof GhBudgetExceededError || error instanceof GhRateLimitedError) throw error;
      this.log('warn', 'automatic merge: watching the main branch failed; trying again next pass', { repo: repoFullName(input.lane.repo), error: error.message.slice(0, 300) });
    }
  }

  /**
   * Review round 2 (what waits): a `"reviewed"` repository where GC merged in
   * the last 7 days is watched each pass even when no open lane with a pull
   * request brought it up (the merged job's lane is gone once it merged), so
   * failed checks, a revert or a lost merge still stop GC there at once.
   */
  async watchRepositories(pass: AutoMergePass, call: AutoMergeConsideration['call'], callsLeft: () => number): Promise<void> {
    const config = this.config();
    for (const repoName of this.managedRepos()) {
      if (mergeSettingFor(config, repoName).mode !== 'reviewed') continue;
      const merged = this.ledger.latestEventByPayloadField(AUTO_MERGE_MERGED_EVENT, 'repo_name', repoName);
      const payload = payloadOf(merged);
      if (merged === null || payload === null || merged.seq <= (latestSetting(this.ledger, repoName)?.seq ?? 0)) continue;
      if (this.now() - Date.parse(merged.ts) >= LOST_MERGE_WATCH_MS) continue;
      const url = typeof payload['url'] === 'string' ? parseGitHubPrUrl(payload['url']) : null;
      const branch = payload['branch'];
      if (url === null || typeof branch !== 'string' || branch === '') continue;
      const repo: RepoRef = { host: url.host, owner: url.owner, repo: url.repo };
      const repoKey = repoKeyOf(repo);
      if (pass.repositoriesWatched?.has(repoKey) === true) continue;
      pass.repositoriesWatched?.add(repoKey);
      const input: AutoMergeConsideration = {
        lane: { jobId: merged.jobId ?? '', repo, branch, prNumber: url.number, prUrl: payload['url'] as string },
        pull: null, call, callsLeft,
      };
      try {
        await this.watchRepository(pass, input, repoName, branch, false);
      } catch (error) {
        if (!(error instanceof GhApiError) || error instanceof GhBudgetExceededError || error instanceof GhRateLimitedError) throw error;
        this.log('warn', 'automatic merge: watching the main branch failed; trying again next pass', { repo: repoFullName(repo), error: error.message.slice(0, 300) });
      }
    }
  }

  /** Settle the checks on GC's last merge in the repository, then look for
   * reverts: every few minutes, and always (`force`) right before a merge. */
  private async watchRepository(pass: AutoMergePass, input: AutoMergeConsideration, repoName: string, branch: string, force: boolean): Promise<void> {
    const repo = input.lane.repo;
    await this.settleLastMerge(input, repo, repoName, branch);
    const key = repoKeyOf(repo);
    if (pass.revertsScanned?.has(key) === true) return;
    const last = this.revertsReadAt.get(key);
    if (!force && last !== undefined && this.now() - last < REVERT_SCAN_EVERY_MS) return;
    // Only a look GitHub answered counts: a failed one is tried again, and
    // right before a merge it holds the merge.
    if (await this.scanReverts(input, repo, repoName, branch)) this.revertsReadAt.set(key, this.now());
    pass.revertsScanned?.add(key);
    await this.endRevertedUndoRows(input, repo);
  }

  /**
   * Waits review round 2, L2: an unseen row that says Undo failed ends once
   * a revert of that merge is merged, made with GitHub's Revert button, even
   * when the setting changed meanwhile and the revert scan never read it.
   */
  private async endRevertedUndoRows(input: AutoMergeConsideration, repo: RepoRef): Promise<void> {
    const host = this.requireReviewedHost();
    const asked = new Set<string>();
    for (const row of this.ledger.listOpenNotificationsByKinds([AUTO_MERGE_UNDO_FAILED_NOTICE])) {
      if (row.ackedAt !== null) continue;
      const parts = row.id.slice(AUTO_MERGE_UNDO_FAILED_NOTICE.length + 1).split(':');
      const failed = payloadOf(this.ledger.getEvent(Number(parts.at(-1))));
      const pr = failed?.['pr'];
      if (failed === null || typeof pr !== 'number' || typeof failed['repo'] !== 'string' || failed['repo'].toLowerCase() !== repoFullName(repo).toLowerCase()) continue;
      const prefix = row.id.slice(0, row.id.lastIndexOf(':') + 1);
      if (asked.has(prefix)) continue;
      asked.add(prefix);
      const found = await input.call(`reverts of ${repoFullName(repo)}#${pr}`, () => host.findRevertPull({ repo, number: pr }));
      if (found?.merged === true) this.ledger.resolveNotificationsByIdPrefix(prefix, 'revert-found');
    }
  }

  /** Settle the checks on GC's merges since the setting: the newest until it
   * has an outcome, and (review M2) every one that counted as "nothing ran"
   * until its hour is over, so checks that report late still stop GC on a
   * failure. */
  private async settleLastMerge(input: AutoMergeConsideration, repo: RepoRef, repoName: string, branch: string): Promise<void> {
    const since = latestSetting(this.ledger, repoName)?.seq ?? 0;
    const merges = recordedAutoMerges(this.ledger, AUTO_MERGE_MERGED_EVENT, repo, LATE_WATCHED_MERGES).filter((merge) => merge.seq > since);
    for (const [index, merge] of merges.entries()) {
      if (mergeLost(this.ledger, merge)) continue;
      const recorded = recordedMainChecks(this.ledger, merge);
      const late = recorded === 'nothing_ran' && this.now() - merge.at < MAIN_CHECKS_LIMIT_MS;
      if (late || (index === 0 && recorded === null)) await this.settleMerge(input, repo, repoName, branch, merge, late);
    }
  }

  /** Read the checks on one merge GC made and record their outcome; `late`
   * when it already counted as "nothing ran", where only a failure or a pass
   * changes it. */
  private async settleMerge(
    input: AutoMergeConsideration, repo: RepoRef, repoName: string, branch: string, latest: RecordedAutoMerge, late: boolean,
  ): Promise<void> {
    let ci: ReturnType<typeof headCiStatus> = 'unreadable';
    let decidedLater = false;
    const commit = latest.mergeCommit;
    if (commit !== null) {
      const own = await this.mainChecks(input, repo, commit);
      ci = own.ci;
      // A cancelled run decides nothing: the next finished run of the same
      // workflow on a later commit does, and nothing else (review L-b); the
      // hour still ends the wait.
      if (own.cancelled && (own.ci === 'green' || own.ci === 'none')) {
        const host = this.requireReviewedHost();
        const later = await input.call(`later runs ${repoFullName(repo)}@${commit.slice(0, 12)}`, () => host.laterRunsVerdict({ repo, sha: commit, branch }));
        ci = later === 'passed' ? 'green' : later;
        decidedLater = later !== 'pending';
      }
    }
    const outcome = late ? (ci === 'failed' ? 'failed' : ci === 'green' ? 'passed' : null) : mainChecksOutcome(ci, this.now() - latest.at);
    if (outcome === null) return;
    // The stop is written before the outcome (review L1): an outcome settles
    // the merge, so one written without its stop would let the next merge go.
    if (outcome === 'failed' || outcome === 'undecided') {
      this.stop(repo, repoName, outcome === 'failed' ? 'main_red_after_merge' : 'main_checks_undecided', {
        pull_request: latest.url ?? `#${latest.pr}`, ...(commit !== null ? { merge_commit: commit } : {}),
      });
    }
    this.ledger.appendCustomEvent({
      kind: AUTO_MERGE_MAIN_CHECKED_EVENT,
      jobId: latest.jobId,
      payload: {
        merged_seq: String(latest.seq), repo: repoFullName(repo), pr: latest.pr, merge_commit_sha: commit, result: outcome, checks: ci,
        ...(late ? { late: true } : {}), ...(decidedLater ? { decided_by: 'later_runs' } : {}),
      },
    });
  }

  /** The checks on one commit of the default branch, without cancelled runs,
   * and whether any was cancelled. */
  private async mainChecks(input: AutoMergeConsideration, repo: RepoRef, sha: string): Promise<{ readonly ci: ReturnType<typeof headCiStatus>; readonly cancelled: boolean }> {
    const checks = await input.call(`main checks ${repoFullName(repo)}@${sha.slice(0, 12)}`, () => this.host.readHeadChecks({ repo, sha }));
    const kept = checks.checkRuns.filter((run) => run.conclusion !== 'cancelled');
    const dropped = checks.checkRuns.length - kept.length;
    return { ci: headCiStatus(sha, { ...checks, checkRuns: kept, checkRunTotal: checks.checkRunTotal - dropped }), cancelled: dropped > 0 };
  }

  /** Look for reverts of GC's merges since the repository's setting; true
   * when GitHub was read. */
  private async scanReverts(input: AutoMergeConsideration, repo: RepoRef, repoName: string, branch: string): Promise<boolean> {
    const host = this.requireReviewedHost();
    const since = latestSetting(this.ledger, repoName)?.seq ?? 0;
    const recorded = recordedAutoMerges(this.ledger, AUTO_MERGE_MERGED_EVENT, repo, REVERT_WATCHED_MERGES).filter((merge) => merge.seq > since);
    if (recorded.length === 0) return false;
    const key = repoKeyOf(repo);
    // A merge the owner undid with Undo already stopped GC: its revert
    // (the one GitHub opened, or one made by hand) stops nothing again, and
    // ends the row that said GitHub did not open it.
    const undone = (merge: RecordedAutoMerge): boolean => merge.jobId !== null &&
      this.ledger.latestJobEventByPayloadField(merge.jobId, AUTO_MERGE_UNDO_REQUESTED_EVENT, 'head', merge.head) !== null;
    const lost = await this.lostMerges(input, host, repo, branch, recorded.filter((merge) => !undone(merge)));
    // The branch is gone: its merges were settled, and there is nothing to read.
    if (lost === null) return true;
    // A merge settled as lost, now or on an earlier look, has nothing left to revert.
    const merges = recorded.filter((merge) => !lost.includes(merge) && !mergeLost(this.ledger, merge));
    const dropped = lost[0];
    if (merges.length === 0 && dropped === undefined) return false;
    const cursor = this.ledger.listEventsByPayloadFieldNoCase(AUTO_MERGE_REVERT_SCAN_EVENT, 'repo_key', key, 1)[0] ?? null;
    const mark = cursor !== null && cursor.seq > since ? payloadOf(cursor)?.['tip'] : null;
    let from = typeof mark === 'string' ? mark : null;
    if (dropped !== undefined) {
      // A loss does not skip the revert scan (round 3, L1): GC reads from the
      // last mark if it is still on the branch, else from the oldest merge
      // left, and only then moves the mark.
      if (from !== null && (await this.onBranchOrGone(input, host, repo, from, branch)) !== true) from = null;
      from ??= merges.filter((merge) => merge.mergeCommit !== null).at(-1)?.mergeCommit ?? null;
    } else if (from === null) {
      // No mark yet (or a gap reset it): start at the oldest merge since.
      const after = Math.max(since, cursor?.seq ?? 0);
      from = merges.filter((merge) => merge.seq > after && merge.mergeCommit !== null).at(-1)?.mergeCommit ?? null;
      if (from === null) return false;
    }
    // One stop names the lost merge, and a revert found with it.
    const stopForLoss = (extra: Readonly<Record<string, string | number>>): void => {
      if (dropped === undefined) return;
      this.stop(repo, repoName, 'merge_dropped', {
        pull_request: dropped.url ?? `#${dropped.pr}`, merge_commit: dropped.mergeCommit!, ...(lost.length > 1 ? { merges_gone: lost.length } : {}), ...extra,
      });
    };
    // Then what settles it (review L1's order): each lost merge, and the mark.
    const recordLoss = (): void => {
      for (const merge of lost) {
        this.ledger.appendCustomEvent({
          kind: AUTO_MERGE_LOST_EVENT, jobId: merge.jobId,
          payload: { merged_seq: String(merge.seq), repo_key: key, repo: repoFullName(repo), pr: merge.pr, merge_commit_sha: merge.mergeCommit },
        });
      }
    };
    if (from === null) {
      // Every merge GC made here is gone: there is no revert left to read.
      const tip = await input.call(`tip ${repoFullName(repo)} ${branch}`, () => host.branchTip({ repo, branch }));
      stopForLoss({});
      recordLoss();
      this.ledger.appendCustomEvent({ kind: AUTO_MERGE_REVERT_SCAN_EVENT, payload: { repo_key: key, repo: repoFullName(repo), tip, lost: lost.length } });
      return true;
    }
    const start = from;
    let read: Awaited<ReturnType<GhReviewedPort['commitsSince']>>;
    try {
      read = await input.call(`commits ${repoFullName(repo)} since ${start.slice(0, 12)}`, () => host.commitsSince({ repo, from: start, branch }));
    } catch (error) {
      if (!(error instanceof RevertScanGapError)) throw error;
      // The stop first (review L1): a gap mark without its stop would let
      // later looks start past commits nobody read.
      if (dropped !== undefined) stopForLoss({ commits_since_last_look: error.total });
      else this.stop(repo, repoName, 'reverts_unreadable', { commits_since_last_look: error.total });
      recordLoss();
      // The next look starts at the tip the gap was found at (review L3), so
      // nothing after it goes unread; without a tip, at GC's next merge.
      this.ledger.appendCustomEvent({ kind: AUTO_MERGE_REVERT_SCAN_EVENT, payload: { repo_key: key, repo: repoFullName(repo), tip: error.tip, gap: error.total } });
      return true;
    }
    // A revert titled only `Revert "<title>"` counts for merges since the
    // last look (review L-c): an older merge of the same title is someone
    // else's change as often as GC's.
    const lastLook = cursor?.seq ?? 0;
    const watched = merges.filter((merge) => !undone(merge)).map((merge) => {
      if (merge.seq > lastLook) return merge;
      const { title: _title, ...untitled } = merge;
      return untitled;
    });
    const hit = revertedMerge(read.commits, watched, repo);
    if (dropped !== undefined) {
      stopForLoss(hit === null ? {} : { reverted_pull_request: hit.merge.url ?? `#${hit.merge.pr}`, revert_commit: hit.commit });
    } else if (hit !== null) {
      this.stop(repo, repoName, 'reverted', { pull_request: hit.merge.url ?? `#${hit.merge.pr}`, revert_commit: hit.commit });
    }
    for (const merge of merges.filter(undone)) {
      if (revertedMerge(read.commits, [merge], repo) === null) continue;
      this.ledger.resolveNotificationsByIdPrefix(`${AUTO_MERGE_UNDO_FAILED_NOTICE}:${merge.jobId!}:${merge.head}:`, 'revert-found');
    }
    recordLoss();
    if (read.tip !== start || dropped !== undefined) {
      this.ledger.appendCustomEvent({
        kind: AUTO_MERGE_REVERT_SCAN_EVENT, payload: { repo_key: key, repo: repoFullName(repo), tip: read.tip, ...(dropped !== undefined ? { lost: lost.length } : {}) },
      });
    }
    return true;
  }

  /**
   * Review F1: which of GC's merges are gone from the branch they went into.
   * For 7 days after GC's newest merge, each look asks whether that merge is
   * still there (one compare); when it is gone, the older ones are checked
   * once. Round 3: a merge is checked only against its own branch. Merges into
   * another branch than today's main branch, and every merge into a branch
   * GitHub no longer has, are settled without a stop, and the log says why.
   * Null when the branch is gone.
   */
  private async lostMerges(
    input: AutoMergeConsideration, host: GhReviewedPort, repo: RepoRef, branch: string, merges: readonly RecordedAutoMerge[],
  ): Promise<readonly RecordedAutoMerge[] | null> {
    const here: RecordedAutoMerge[] = [];
    for (const merge of merges.filter((candidate) => candidate.mergeCommit !== null && !mergeLost(this.ledger, candidate))) {
      if (merge.branch === undefined || merge.branch === branch) here.push(merge);
      else this.settleLost(repo, [merge], 'other_branch', `it went into ${merge.branch}, and the main branch is ${branch} now`);
    }
    const newest = here[0];
    if (newest === undefined || this.now() - newest.at >= LOST_MERGE_WATCH_MS) return [];
    const there = await this.onBranchOrGone(input, host, repo, newest.mergeCommit!, branch);
    if (there === 'gone') {
      this.settleLost(repo, here, 'branch_gone', `GitHub no longer has the branch ${branch}`);
      return null;
    }
    if (there) return [];
    const lost = [newest];
    for (const merge of here.slice(1, LATE_WATCHED_MERGES)) {
      if ((await this.onBranchOrGone(input, host, repo, merge.mergeCommit!, branch)) === false) lost.push(merge);
    }
    return lost;
  }

  /** Whether `sha` is on `branch`; `'gone'` when GitHub has no such branch.
   * GitHub answers 404 for an unknown commit as for an unknown branch: the
   * branch's own ref tells which. */
  private async onBranchOrGone(input: AutoMergeConsideration, host: GhReviewedPort, repo: RepoRef, sha: string, branch: string): Promise<boolean | 'gone'> {
    try {
      return await input.call(`${repoFullName(repo)} ${sha.slice(0, 12)} on ${branch}`, () => host.onBranch({ repo, sha, branch }));
    } catch (error) {
      if (ghAnswerStatus(error) !== 404) throw error;
      try {
        await input.call(`tip ${repoFullName(repo)} ${branch}`, () => host.branchTip({ repo, branch }));
      } catch (tipError) {
        if (ghAnswerStatus(tipError) === 404) return 'gone';
        throw tipError;
      }
      return false;
    }
  }

  /** Settle merges GC no longer watches, without a stop, and say why in the log. */
  private settleLost(repo: RepoRef, merges: readonly RecordedAutoMerge[], settled: 'other_branch' | 'branch_gone', why: string): void {
    for (const merge of merges) {
      this.ledger.appendCustomEvent({
        kind: AUTO_MERGE_LOST_EVENT, jobId: merge.jobId,
        payload: {
          merged_seq: String(merge.seq), repo_key: repoKeyOf(repo), repo: repoFullName(repo), pr: merge.pr, merge_commit_sha: merge.mergeCommit, settled,
          ...(merge.branch !== undefined ? { branch: merge.branch } : {}),
        },
      });
    }
    this.log('info', 'automatic merge: merges GC made are settled without a stop', { repo: repoFullName(repo), why, pull_requests: merges.map((merge) => merge.pr) });
  }

  private stop(repo: RepoRef, repoName: string | null, reason: AutoMergeStopReason, detail: Readonly<Record<string, string | number>>): void {
    // A stop for a cause the owner already answered is not asked again (a
    // follow-up write was cut off after the first one).
    if (stopAnswered(this.ledger, repo, reason, detail)) return;
    const before = currentStop(this.ledger, repo);
    const stop = recordStop(this.ledger, this.notifications, { repo, repoName, reason, detail });
    if (before === null) this.log('warn', 'automatic merge: stopped in a repository', { repo: repoFullName(repo), reason, stop: stop.seq });
  }

  private requireReviewedHost(): GhReviewedPort {
    if (this.reviewedHost === null) throw new Error('automatic merge: a "reviewed" repository and Undo need the GitHub reviewed port, and none was given');
    return this.reviewedHost;
  }

  /** What a repository's board row says about automatic merging (#712):
   * code merges by itself here, or GC stopped; null otherwise. */
  repositoryLabel(row: { readonly key: string; readonly host: string | null; readonly fullName: string | null }): RepoMergeView | null {
    if (!this.managedRepos().includes(row.key)) return null;
    const mode = mergeSettingFor(this.config(), row.key).mode;
    if (mode === 'off') return null;
    const [owner = '', name = '', ...more] = row.fullName?.split('/') ?? [];
    if (row.host !== null && owner !== '' && name !== '' && more.length === 0) {
      const stop = currentStop(this.ledger, { host: row.host, owner, repo: name });
      if (stop !== null) {
        const why = payloadOf(stop)?.['why'];
        return {
          state: 'stopped',
          label: 'Automatic merges stopped',
          detail: `${typeof why === 'string' ? `GC stopped: ${why}. ` : ''}Every pull request here waits for you until you start GC again on FOR YOU.`,
        };
      }
    }
    if (mode !== 'reviewed') return null;
    return {
      state: 'reviewed',
      label: 'Merges code Perkins passed by itself',
      detail: 'Code that Perkins passed reaches your main branch without you reading it first. Where that main branch goes live by itself, these merges go live too.',
    };
  }

  /**
   * Undo (#712): open GitHub's revert pull request for a pull request GC
   * merged, for the owner to merge; GC never merges it. The stop is recorded
   * first, so GC merges nothing more in the repository by itself even when
   * GitHub then fails. Asking again for the same merge returns the revert
   * already opened.
   */
  async undo(notificationId: string): Promise<AutoMergeUndoResult> {
    const notice = this.ledger.getNotification(notificationId);
    if (notice === null || notice.kind !== AUTO_MERGE_MERGED_NOTICE) {
      throw new AutoMergeUndoRefusal('not_found', `"${notificationId}" is not a notice of a merge GC made`);
    }
    const rest = notificationId.slice(AUTO_MERGE_MERGED_NOTICE.length + 1);
    const cut = rest.lastIndexOf(':');
    const jobId = rest.slice(0, cut);
    const head = rest.slice(cut + 1);
    const merged = cut < 1 ? null : this.ledger.latestJobEventByPayloadField(jobId, AUTO_MERGE_MERGED_EVENT, 'head', head);
    const payload = payloadOf(merged);
    const url = typeof payload?.['url'] === 'string' ? payload['url'] : null;
    const parsed = url === null ? null : parseGitHubPrUrl(url);
    if (merged === null || payload === null || parsed === null || parsed.number !== payload['pr']) {
      throw new AutoMergeUndoRefusal('not_undoable', 'GC has no record of which pull request this merge was');
    }
    const repo: RepoRef = { host: parsed.host, owner: parsed.owner, repo: parsed.repo };
    const opened = payloadOf(this.ledger.latestEventByPayloadField(AUTO_MERGE_UNDO_OPENED_EVENT, 'notification', notificationId));
    if (opened !== null && typeof opened['revert_pr'] === 'number' && typeof opened['revert_url'] === 'string') {
      return { revertNumber: opened['revert_pr'], revertUrl: opened['revert_url'], already: true };
    }
    if (this.undoing.has(notificationId)) throw new AutoMergeUndoRefusal('in_progress', 'GC is already asking GitHub to revert this pull request');
    const host = this.requireReviewedHost();
    this.undoing.add(notificationId);
    try {
      const repoName = typeof payload['repo_name'] === 'string' ? payload['repo_name'] : null;
      this.stop(repo, repoName, 'undo', { pull_request: url! });
      this.ledger.appendCustomEvent({ kind: AUTO_MERGE_UNDO_REQUESTED_EVENT, jobId, payload: { notification: notificationId, repo: repoFullName(repo), pr: parsed.number, head } });
      let revert: { readonly number: number; readonly url: string };
      let found = false;
      let asked = false;
      try {
        // A revert already there (opened before a crash cut off its record,
        // or with the Revert button by hand) is used, never a second one.
        const existing = await host.findRevertPull({ repo, number: parsed.number });
        found = existing !== null;
        asked = existing === null;
        revert = existing ?? await host.revertPull({ repo, number: parsed.number });
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
        const failed = this.ledger.appendCustomEvent({ kind: AUTO_MERGE_UNDO_FAILED_EVENT, jobId, payload: { notification: notificationId, repo: repoFullName(repo), pr: parsed.number, message } });
        // Each failure leaves its own unseen row (review M2). The rows stay
        // until the owner marks them seen, Undo works, or a revert of the
        // merge appears on the main branch. Every sentence stays true
        // (review L-e): only a revert GitHub refused is surely missing.
        const missing = asked && revertSurelyMissing(error);
        const said = githubSentence(error);
        const title = missing
          ? `GitHub did not open a revert of ${repoFullName(repo)} PR #${parsed.number}`
          : `GC could not tell whether a revert of ${repoFullName(repo)} PR #${parsed.number} exists`;
        const lines = [
          said !== null ? `GitHub said: "${said}".` : 'GitHub did not answer in time, or GC could not read its answer.',
          missing
            ? `To undo it by hand, open ${url!} on GitHub, press Revert, then merge the pull request GitHub opens. You can also press Undo again.`
            : `Look on GitHub for a pull request that reverts ${url!}; if there is none, press Undo again, or press Revert there yourself.`,
        ];
        this.notifications.post({
          id: `${AUTO_MERGE_UNDO_FAILED_NOTICE}:${jobId}:${head}:${failed.seq}`,
          kind: AUTO_MERGE_UNDO_FAILED_NOTICE,
          routing: 'fyi',
          severity: 'error',
          title,
          detail: [...lines, 'Pressing Undo stopped GC merging by itself in this repository until you start it again on FOR YOU.'].join('\n'),
        });
        throw new AutoMergeUndoFailed(title, lines, error);
      }
      this.ledger.appendCustomEvent({
        kind: AUTO_MERGE_UNDO_OPENED_EVENT, jobId,
        payload: {
          notification: notificationId, repo: repoFullName(repo), pr: parsed.number, head, revert_pr: revert.number, revert_url: revert.url,
          ...(found ? { found: true } : {}),
        },
      });
      this.notifications.post({
        id: `${AUTO_MERGE_UNDO_NOTICE}:${jobId}:${head}`,
        kind: AUTO_MERGE_UNDO_NOTICE,
        routing: 'fyi',
        severity: 'info',
        title: found
          ? `PR #${revert.number} already reverts ${repoFullName(repo)} PR #${parsed.number}: if it is still open, merge it to undo the change`
          : `GC opened PR #${revert.number}, which reverts ${repoFullName(repo)} PR #${parsed.number}: merge it to undo the change`,
        detail: [
          revert.url,
          `It reverts ${url!}. GC never merges it: merge it yourself on GitHub, or close it to keep the change.`,
          'Pressing Undo stopped GC merging by itself in this repository until you start it again on FOR YOU.',
        ].join('\n'),
      });
      this.ledger.resolveNotificationById(notificationId, 'undo');
      this.ledger.resolveNotificationsByIdPrefix(`${AUTO_MERGE_UNDO_FAILED_NOTICE}:${jobId}:${head}:`, 'undo');
      this.log('info', 'automatic merge: the owner pressed Undo; GitHub opened the revert', { job: jobId, pr: parsed.number, revert: revert.number });
      return { revertNumber: revert.number, revertUrl: revert.url, already: found };
    } finally {
      this.undoing.delete(notificationId);
    }
  }

  /** The newest merge request recorded for the job without an outcome. */
  private pendingRequest(jobId: string): Pending | null {
    return pendingAutoMerge(this.ledger, jobId);
  }

  /** Say once in the feed, per run, that a red workflow with no newer run for
   * seven days holds merges no more (review M3). */
  private noteExpiredRed(repo: RepoRef): void {
    for (const expired of redMainWorkflow(this.ledger, repo, this.now()).expired) {
      const id = `${AUTO_MERGE_RED_EXPIRED_NOTICE}:${repoKeyOf(repo)}:${expired.workflowId}:${expired.runId}`;
      if (this.ledger.getNotification(id) !== null) continue;
      this.notifications.post({
        id,
        kind: AUTO_MERGE_RED_EXPIRED_NOTICE,
        routing: 'fyi',
        severity: 'info',
        title: `GC no longer waits for the workflow "${expired.workflow}" in ${repoFullName(repo)}`,
        detail: 'It failed on the main branch more than 7 days ago and has not run there since, so it no longer holds '
          + 'automatic merges. Once it runs again on the main branch, its newest result counts again.',
      });
    }
  }

  /** Record once per head and stop that the stop holds it, for its FOR YOU
   * note; the head stays undecided. */
  private recordHeld(lane: TrackedLane, pr: GhPull, head: string, stop: EventRecord): void {
    const held = payloadOf(this.ledger.latestJobEventByPayloadField(lane.jobId, AUTO_MERGE_HELD_EVENT, 'head', head));
    if (held !== null && held['stop'] === stop.seq) return;
    this.ledger.appendCustomEvent({
      kind: AUTO_MERGE_HELD_EVENT,
      jobId: lane.jobId,
      payload: { head, pr: pr.number, repo: repoFullName(lane.repo), stop: stop.seq, stop_reason: payloadOf(stop)?.['reason'] ?? null },
    });
  }

  /** Record, once per check, that an owner check holds `head` (#749
   * review): FOR YOU's ready row reads it to say which check it waits on. */
  private recordOwnerCheckHeld(lane: TrackedLane, pr: GhPull, head: string, check: OwnerCheckHold): void {
    const held = payloadOf(this.ledger.latestJobEventByPayloadField(lane.jobId, AUTO_MERGE_HELD_EVENT, 'head', head));
    if (held !== null && held['owner_check'] === check.id) return;
    this.ledger.appendCustomEvent({
      kind: AUTO_MERGE_HELD_EVENT,
      jobId: lane.jobId,
      payload: { head, pr: pr.number, repo: repoFullName(lane.repo), owner_check: check.id, owner_check_label: check.label },
    });
    this.log('info', 'automatic merge: held for an owner check', { job: lane.jobId, pr: pr.number, head, check: check.id });
  }

  /** Whether `head` already has an outcome, or the owner asked for its merge (a pending request is read
   * separately; a throttled one leaves the head undecided). */
  private decided(jobId: string, head: string): boolean {
    return ownerMergeAsked(this.ledger, jobId, head) ||
      OUTCOME_EVENTS.some((kind) => this.ledger.latestJobEventByPayloadField(jobId, kind, 'head', head) !== null);
  }

  /** A request without an outcome, settled by what this pass sees: merged
   * at that head means GC's merge went through; anything else is left to
   * the owner, never asked again. */
  private settleObserved(lane: TrackedLane, pull: GhPull, pending: Pending): void {
    if (this.ledger.latestJobEventByPayloadField(lane.jobId, OWNER_MERGE_MERGED_EVENT, 'head', pending.head) !== null) {
      // GitHub took the owner's MERGE, so GC's own unanswered request did
      // not merge it: no notice says GC did.
      this.ledger.appendCustomEvent({
        kind: AUTO_MERGE_LEFT_EVENT,
        jobId: lane.jobId,
        payload: { head: pending.head, pr: pull.number, url: pull.url, repo: repoFullName(lane.repo), reason: 'outcome_unknown', why: 'you merged it from the board' },
      });
      return;
    }
    const files = this.recordedFiles(pending.payload);
    if (pull.merged && pull.headSha?.toLowerCase() === pending.head) {
      // A request from before #712 carries no mode: it was a low-risk one.
      const mode = pending.payload['mode'] === 'reviewed' ? 'reviewed' : 'low-risk';
      const repoName = typeof pending.payload['repo_name'] === 'string' ? pending.payload['repo_name'] : null;
      this.recordMerged(lane, pull, pending.head, { merge_commit_sha: pull.mergeCommitSha, files, mode, repoName, seenAfterRestart: true });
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

  private recordedFiles(payload: Readonly<Record<string, unknown>>): readonly MergedFile[] | null {
    const files = payload['files'];
    if (!Array.isArray(files)) return null;
    return files.flatMap((file): MergedFile[] => {
      if (typeof file !== 'object' || file === null) return [];
      const { path, class: fileClass, status } = file as { readonly path?: unknown; readonly class?: unknown; readonly status?: unknown };
      if (typeof path !== 'string') return [];
      if (typeof fileClass === 'string') return [{ path, label: fileClass }];
      if (typeof status === 'string' && Object.hasOwn(STATUS_WORD, status)) return [{ path, label: STATUS_WORD[status as ReviewedFile['status']] }];
      return [];
    });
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
      // Repository-wide cards are no question about one piece of work.
      cards.push(...page.filter((card) => card.id !== AUTO_MERGE_ON_CARD && card.kind !== AUTO_MERGE_STOP_CARD));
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
