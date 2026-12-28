import { autoMergeHasHead, autoMergeNote } from '../dispatch/auto-merge.js';
import { GruMailbox } from '../gru-mailbox/service.js';
import type { MailboxSnapshot } from '../ledger/mailbox.js';
import type { Role } from '../config.js';
import type { LogLevel } from '../logger.js';
import type { AgentHandle, AgentState } from '../runtime/types.js';
import type { AgentEventEnvelope } from '../runtime/registry.js';
import type { EventBus } from '../events/bus.js';
import type { AgentSupervisionView } from '../supervision/supervisor.js';
import type { DeployDriftView } from './deploy-drift.js';
import type { RepoOverviewView } from '../repos/overview.js';
import type { VerificationQueueView } from '../verify/scheduler.js';
import type { PacingGateView } from '../runtime/pacing.js';
import type { DiskBoardView } from '../maintenance/disk.js';
import type { VectorBoardView } from '../vector/board.js';
import { briefingReviewBoardView, type BriefingReviewBoardView } from '../briefing-review/board.js';
import type { BriefingReviewStage } from '../briefing-review/types.js';
import type { PipelineBoardView } from '../ledger/pipeline.js';
import type { PlanConflictSummary } from '../ledger/plans.js';
import type { PlanBoardSummary } from '../plans/board.js';
import { ownerReadyRow, type OwnerPrView } from './owner-actions.js';
import type { TestChecklistView } from '../game/checklist-types.js';
import { JOB_TEST_CHECKLIST_EVENT, checklistEventSetFromLedger, evaluateChecklist } from '../game/checklist.js';
import { JOB_TASK_PROFILE_EVENT, parseTaskProfileEvent } from '../game-dev.js';
import { ownerPrMediaView } from '../media/publisher.js';
import type { PrMediaConfig } from '../config.js';
import {
  DEFAULT_LENSES,
  LedgerApi,
  type AgentParentage,
  type AgentRecord,
  type ChildWorkerCounts,
  type ChildWorkerRecord,
  type DecisionActor,
  type DecisionKind,
  type DecisionRecord,
  type JobSummary,
  type RoundRecord,
  type WorktreeRecord,
} from '../ledger/api.js';
import { LIVE_DIRECTIVE_STATES } from '../ledger/directives.js';
import type { NotificationDecision } from '../ledger/notification-decision.js';
import { isJobTerminal, type JobStatus } from '../ledger/states.js';
import type { EventRecord } from '../ledger/api.js';
import { producerFollowsDecisionThrough } from '../notifications/attention.js';
import type { BlueprintShape } from '../plans/blueprint-doc.js';
import type { BuildSummary } from '../plans/build-status-types.js';
import type { BuildStatusPlan, PlanBuildsView } from '../plans/build-status-reader.js';
import type { ResolvedTaskProfile } from '../task-profiles.js';
import type { DailyLessonView } from '../lessons/daily.js';
import type { DailyCard } from '../lessons/daily-card.js';

/** Newest closed receipts kept in every snapshot (D3): older ones are
 * served by the paged `GET /api/notifications/receipts` route. */
const RECEIPT_WINDOW = 30;

/** An owner card stays in the snapshot this long after it resolves, at most
 * RESOLVED_OWNER_LIMIT of them, so the result its follow-through closed it
 * with can be read even when the card is older than the newest rows (#523). */
const RESOLVED_OWNER_WINDOW_MS = 24 * 60 * 60 * 1000;
const RESOLVED_OWNER_LIMIT = 20;

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Board engine (EPICS E6 story 2): maps runtime adapter events into ledger
 * events + rows, derives lens-chip live state, and serves repo-grouped
 * board snapshots. The LEDGER is the source of truth — this engine only
 * translates events and queries; every snapshot is read straight from the
 * record so a restart (or a dropped in-memory cache) can never diverge.
 */

export interface LensChipView {
  readonly lens: string;
  readonly state: string;
  readonly agentId: string | null;
  readonly note: string | null;
  /** Structured verdict parsed off the outcome note (null until a lens
   * records `verdict — evidence`; error/pending chips stay null). */
  readonly verdict: string | null;
}

/** One lens's retry count inside a round (the wave's attempt counter,
 * read back off the child agents registered for the round). */
export interface LensAttemptView {
  readonly lens: string;
  readonly attempts: number;
}

export interface RoundView {
  readonly id: string;
  readonly seq: number;
  readonly status: string;
  readonly verdict: string | null;
  readonly targetRef: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lenses: readonly LensChipView[];
  /** Per-lens attempt counts — only lenses with ≥1 bound child appear. */
  readonly lensAttempts: readonly LensAttemptView[];
  /** Lenses whose recorded outcome verdict is `blocker` (0 until outcomes land). */
  readonly blockers: number;
}

/** The job's managed worktree lane as the board's lane strip renders it
 * (null when the job has no worktree row at all). */
export interface LaneView {
  readonly branch: string | null;
  readonly sha: string;
  readonly status: string;
  readonly createdAt: string;
}

/** PR state the board buckets on (board UX v4). `open`/`merged` are
 * derived from the record today; `conflicting` is the cascade-promoter
 * signal the PR-state sweep will write — the board consumes it the day
 * it appears, and never invents it. */
export type JobPrState = 'open' | 'conflicting' | 'merged';

export interface JobView {
  readonly id: string;
  readonly repo: string;
  readonly title: string;
  readonly displayName: string | null;
  readonly status: JobStatus;
  readonly updatedAt: string;
  readonly prUrl: string | null;
  readonly prState: JobPrState | null;
  readonly baseBranch: string | null;
  readonly note: string | null;
  readonly rounds: readonly RoundView[];
  /** The job's lane (active preferred), null when never created. */
  readonly lane: LaneView | null;
  /** Newest lastActivity across the job's bound agents (null when none). */
  readonly lastAgentActivity: string | null;
  /** The commissioning job when this one is a megaminion (a specialist a
   * minion dispatched); null for a top-level heist. */
  readonly parentJobId: string | null;
  /** The plan whose heist this job builds (#693 phase 3); null for a job
   * no plan's approval made. */
  readonly plan: { readonly id: string; readonly name: string } | null;
  /** True only for a job in an explicit game-dev repository. */
  readonly gameDev?: true;
  /** The heist's chosen game-dev task profile, when any. */
  readonly profile?: string;
  /** The job's recorded resolved profile/runtime/model, once dispatched:
   * every game job with a `job.task-profile` record, plan or not (#799). */
  readonly taskProfile?: ResolvedTaskProfile;
  /** Issue #746: the game test checklist (planned or frozen), for game jobs. */
  readonly testChecklist?: TestChecklistView;
}

/** Issue #171 runtime ownership: the agent ids the LIVE process owns
 * (registry handles ∪ supervision records ∪ durable stops — the caller
 * unions them). `null` from the probe means "cannot answer" (unwired),
 * which the board reports as `unverified` — never a guessed class. */
export interface RuntimeOwnership {
  readonly ownedAgentIds: ReadonlySet<string>;
}

/** Issue #171 membership classification for one agent record:
 * - `current` — the live runtime owns the record (live handle,
 *   supervision adoption, or a hydrated durable stop — a stopped or
 *   restoring lane stays current, never retired);
 * - `historical` — ownership probes are wired and the record is NOT in
 *   the live ownership set: a previous run/import left it. Transcripts
 *   stay accessible; it is never counted or sorted as an active worker;
 * - `unverified` — no ownership evidence either way (probes unwired or
 *   unavailable): an explicit conservative state, never fabricated
 *   certainty in either direction. */
export type AgentRuntimeClass = 'current' | 'historical' | 'unverified';

/** Issue #161: one tracked child worker as the board renders it. The
 * child's own record is the durable result surface; `resultSummary` is
 * the child's own final report text (never fabricated). */
export interface ChildWorkerView {
  readonly id: string;
  readonly agentId: string | null;
  readonly parentAgentId: string;
  readonly jobId: string;
  readonly purpose: string;
  readonly authority: 'read-only' | 'writer';
  readonly state: ChildWorkerRecord['state'];
  readonly worktreeId: string | null;
  readonly branch: string | null;
  readonly resultState: ChildWorkerRecord['resultState'];
  readonly resultSummary: string | null;
  readonly resultRef: string | null;
  readonly createdAt: string;
  readonly admittedAt: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

export interface AgentView {
  readonly id: string;
  readonly role: Role;
  readonly label: string | null;
  readonly state: AgentState;
  /** Issue #161 parentage category. `null` = genuinely unknown (a legacy
   * row written before tracked parentage existed) — never guessed from
   * names or job patterns. */
  readonly parentage: AgentParentage | null;
  /** Issue #161 durable parent link (parent navigation for a child). */
  readonly parentAgentId: string | null;
  /** The child record when this agent IS a tracked child (null otherwise). */
  readonly child: ChildWorkerView | null;
  /** Family counters for a parent row with admitted children (null when
   * none): present-state plus lifetime logical creations. */
  readonly childCounts: ChildWorkerCounts | null;
  /** Issue #171 truthful display status: the raw adapter state corrected
   * by supervision activity evidence — a raw `idle` with an open turn,
   * open control or open tool call is WORKING and reads `streaming`, so a
   * live agent never presents a settled idle turn. `state` keeps the raw
   * record for the transcript/archaeology surface. */
  readonly status: AgentState;
  /** Issue #171 runtime ownership classification (AgentRuntimeClass). */
  readonly runtime: AgentRuntimeClass;
  readonly lastActivity: string | null;
  /** Row registration stamp: the board's stall clock floor for a fresh
   * worker that has not sent its first frame (twelve-followthrough A1/E1). */
  readonly createdAt: string;
  readonly sessionFile: string | null;
  readonly jobId: string | null;
  readonly roundId: string | null;
  /** E7 supervision view (null when the agent is unsupervised/not live). */
  readonly supervision: AgentSupervisionView | null;
}

export interface NotificationView {
  readonly id: string;
  readonly ts: string;
  readonly kind: string;
  readonly routing: 'fyi' | 'action-required' | 'needs-owner';
  readonly severity: 'info' | 'error';
  readonly title: string;
  readonly detail: string | null;
  readonly agentId: string | null;
  readonly shownAt: string | null;
  readonly ackedAt: string | null;
  readonly resolvedAt: string | null;
  readonly resolvedBy: string | null;
  /** The result the card was closed with (a follow-through's outcome or a
   * producer's withdrawal): shown on the card itself, not only in the audit
   * event (#523). Null while open or when the resolution gave none. */
  readonly resolutionDetail: string | null;
  /** Typed owner-decision metadata (owner release 2026-10-11; null on
   * legacy/machine rows). */
  readonly decision: NotificationDecision | null;
  /** A recorded owner decision — distinct from ack and resolution. */
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
  readonly decidedOption: string | null;
  /** The owner's note with the recorded decision; null when none. */
  readonly decidedNote: string | null;
  /** True when GC's own code carries out the option the owner presses
   * (`producerFollowsDecisionThrough`): such a card takes no note, and the
   * board offers only "Ask Gru" on it. */
  readonly carriedOutByGc: boolean;
}

/** Silas ops health (board UX v4, issue #163): the newest wake (sweep or
 * event), the newest accepted tick/reconciliation observations, the
 * current open model-turn start, and today's state-correction actions —
 * all derived from the durable event stream. `lastWakeAt` is deliberately
 * the wake START marker, never a completed scan; `lastReconcileAt` only
 * advances on a successfully completed deterministic pass. */
export interface SilasView {
  readonly lastWakeAt: string | null;
  /** Newest accepted trigger (timer tick or bus event). */
  readonly lastTickAt: string | null;
  /** Newest SUCCESSFUL deterministic reconciliation pass. */
  readonly lastReconcileAt: string | null;
  /** Newest FAILED deterministic reconciliation pass (never counted as
   * completion). */
  readonly lastReconcileFailedAt: string | null;
  /** True when the newest pass failure is NEWER than the newest pass
   * success (compared by durable event sequence, so same-millisecond
   * passes cannot tie-break wrongly). */
  readonly reconcileFailedNewer: boolean;
  /** Newest state-correction action (register PR, trigger review,
   * directive, settlement, rebrief, escalation). */
  readonly lastUsefulActionAt: string | null;
  /** The oldest live obligation's durable next action, pre-rendered: the
   * truthful "what is owed next" projection (null when none is live). */
  readonly nextAction: string | null;
  /** The current open model turn's start (latest wake marker while
   * supervision reports an open turn); null when no turn is open. */
  readonly openTurnSince: string | null;
  readonly reconciliationsToday: number;
  readonly checkedAt: string;
}

/** Self-healing stats (board UX v4): sessions resumed vs orphaned since
 * boot. Null until a producer exists — the board renders `n/a` rather
 * than a fabricated zero. */
export interface SelfHealView {
  readonly sessionsResumed: number;
  readonly sessionsOrphaned: number;
  readonly since: string | null;
}

/** Decision memory on the board (issue #218): active (not cleared)
 * decisions — the holds and dispositions that currently suppress or
 * explain a signal. Newest first, bounded. A UI panel can follow later;
 * the payload carries the truth today. */
export interface ActiveDecisionView {
  readonly id: string;
  readonly subject: string;
  readonly decision: DecisionKind;
  readonly by: DecisionActor;
  readonly recheckAt: string | null;
  readonly createdAt: string;
}

/** One plan on the PLANS band (#693 phase 2): what the band and the FOR YOU
 * plan row need, read from the plan list. Archived plans are left out:
 * they take no answers and have no stage left to show. */
function repoFailureOf(failure: { readonly name: string; readonly words: string; readonly failedAt: string } | null): PlanBoardView['repoFailure'] {
  return failure === null ? null : { name: failure.name, words: failure.words, failedAt: failure.failedAt };
}

export interface PlanBoardView {
  readonly id: string;
  readonly name: string;
  /** The current Blueprint's revision; 0 until Margo draws the first one. */
  readonly blueprintRevision: number;
  /** The current Blueprint's shape; null while there is none, and for a
   * phase-1 Markdown revision, which has no shape. */
  readonly shape: BlueprintShape | null;
  /** Cards waiting for the owner, parked ones included. */
  readonly openQuestions: number;
  /** When the card that has waited longest was asked; null when none waits. */
  readonly oldestWaitingAt: string | null;
  readonly updatedAt: string;
  /** Its build in a few numbers (src/plans/build-status.ts); null while the
   * newest Blueprint has no build plan, and when the build status is not
   * wired. */
  readonly build: BuildSummary | null;
  /** Open conflict cards, in asking order; left out when there are none. */
  readonly conflicts?: readonly PlanConflictSummary[];
  /** The change a conflict answer just wrote into the newest version, when
   * it has something for the owner to approve (#693 phase 6): FOR YOU names
   * the version and the heist's change. Left out when none. */
  readonly conflictChange?: { readonly revision: number; readonly key: string; readonly heistKey: string; readonly heistTitle: string };
  /** Why GC could not create the repository of a plan that has none, the
   * newest try (src/plans/new-repo.ts); null otherwise. */
  readonly repoFailure: { readonly name: string; readonly words: string; readonly failedAt: string } | null;
  /** True only for a plan in an explicit game-dev repository. */
  readonly gameDev?: true;
  /** The waiting decision board's summary (#745): metadata only, one per
   * plan; absent when none waits. */
  readonly boards?: readonly PlanBoardSummary[];
}

export interface BreakRoomView {
  /** UTC day (`YYYY-MM-DD`) the lesson was selected for. */
  readonly date: string;
  readonly lesson: DailyLessonView | null;
  /** GIPHY beta key for the browser's client-side call; null when unset. */
  readonly giphyApiKey: string | null;
  /** The card's line for the lesson and the GIF moods to search, from the
   * daily card's cache (src/lessons/daily-card.ts); null without a lesson. */
  readonly card: DailyCard | null;
}

/**
 * For board tabs opened before the update only. Jev is removed (owner ruling
 * 2026-12-19) and the board no longer reads `decisions`, but a tab left open
 * across the update still runs the old page, whose snapshot check refuses
 * any snapshot without this field: it would keep its last board under a
 * "Board unavailable" banner until reloaded. So the server keeps sending
 * this fixed "off" value, the one the removed status gave, for one release.
 * It ships in the first release after v1.1.1; remove it (and its pin in
 * test/board-engine.test.ts) in the release after that one.
 */
export const OLD_PAGE_DECISIONS_FIELD = Object.freeze({
  enabled: false,
  status: 'disabled',
  reason: 'disabled',
  model: '~typesafe/jev-latest',
  endpoint: 'https://openrouter.ai/api/alpha/decisions',
  credentialPresent: false,
  credentialSource: 'none',
  checkedAt: null,
  incarnation: 'jev-removed',
  generation: 0,
} as const);

export interface BoardSnapshot {
  readonly mailbox: MailboxSnapshot;
  readonly repos: readonly { readonly name: string; readonly jobs: readonly JobView[] }[];
  readonly agents: readonly AgentView[];
  readonly notifications: readonly NotificationView[];
  /** Old pages only: see {@link OLD_PAGE_DECISIONS_FIELD}. */
  readonly decisions: typeof OLD_PAGE_DECISIONS_FIELD;
  /** NEEDS GRU: machine-attention rows still awaiting a disposition
   * (self-clearing machine queue; never rings the owner bell). Counted
   * LIVE: rows bound to a terminal (merged/done/binned) job are closed
   * receipts —
   * the record keeps them, this count (and the banding) does not. Read
   * from the table, not the 30-row feed window, so the tracker is true. */
  readonly unackedActionRequired: number;
  /** FOR YOU: registered needs-owner rows still owed an owner decision or
   * notice resolution — the only class that rings the bell. */
  readonly unackedNeedsOwner: number;
  /** Autonomous Gru turns recorded as durable `gru.wake` events. */
  readonly wakes: {
    readonly count: number;
    readonly lastAt: string | null;
    /** Issue #219: wakes that did NOT open (avoidance), with per-reason
     * counts. Reasons: 'duplicate' (incident already woken), 'covered'
     * (hold-covered deferral, #218), 'failed' (bounded retries spent; the
     * truthful owner escalation replaced the autonomous path, #115).
     * `truncated` flags a tally that hit the scan cap — the counts are a
     * lower bound, never silently presented as the total. */
    readonly deferred: { readonly count: number; readonly reasons: Readonly<Record<string, number>>; readonly truncated: boolean };
  };
  /** Running build vs origin/main (null when the tracker is unwired). */
  readonly build: DeployDriftView | null;
  /** Managed repository overview (owner-approved compact rows A): the
   * read-only projection of the configured managed-repo registry. Null
   * until the tracker's first refresh pass or when unwired — the web
   * hides the section rather than claiming an empty registry. */
  readonly repoOverview: RepoOverviewView | null;
  /** Crew-rail Break Room: today's Book of Lessons entry and the GIPHY
   * beta key for the client-side daily minion GIF (null when lessons are
   * off). A null overall block hides the card. */
  readonly breakRoom: BreakRoomView | null;
  /** Silas ops health, derived from the ledger event stream. */
  readonly silas: SilasView;
  /** Verification scheduler queue (null until its API is wired). */
  readonly verify: VerificationQueueView | null;
  /** GC's disk usage, free space, budget and floor (#427 PR 3; null when
   * unwired — the board then shows no disk row). */
  readonly disk: DiskBoardView | null;
  /** Vector's raids at a glance (#351; null when unwired — the board then
   * shows no raids card). Sent with raids off too, as `enabled: false`. */
  readonly vector: VectorBoardView | null;
  /** Nefario's live passes (GH-505): always present from this server; null
   * when the event read fails or the bounded read hits its limit — logged,
   * never a broken snapshot. */
  readonly briefingReview: BriefingReviewBoardView | null;
  /** Provider pacing gate (limits, running, queued with reasons). Null when
   * the pacing feature is off — the pre-pacing snapshot shape. */
  readonly pacing: PacingGateView | null;
  /** Durable approved pipeline queue (owner approvals j-239/j-1064):
   * waiting/ready work with exact reasons, deterministic order. Null when
   * the queue is not hosted (pre-upgrade/pre-wiring shape). */
  readonly pipeline: PipelineBoardView | null;
  /** Issue #161: tracker-wide child counters. Present-state counts
   * (queued/active/finished) are derived from the durable child_workers
   * rows; `lifetimeCreations` is the row count (one per LOGICAL child
   * creation), so restarts, retries and session resumes cannot
   * double-count. */
  readonly children: ChildWorkerCounts;
  /** Self-healing session stats (null until its producer exists). */
  readonly selfHeal: SelfHealView | null;
  /** Decision memory (issue #218): active holds and dispositions with
   * subject, decision, by and recheck — the state behind suppressed
   * signals, visible instead of prose-only. Bounded newest-first window;
   * `activeDecisionCount` is the truthful total so an overflow past the
   * window is visible, never silent (the D3 receipts pattern). */
  readonly activeDecisions: readonly ActiveDecisionView[];
  readonly activeDecisionCount: number;
  /** FOR YOU (owner approval 2026-09-28): PRs with exact-head evidence
   * that they are genuinely ready for the owner — approved head-bound
   * review round + clean mergeable state + green CI at the same sha.
   * Fail-closed: absent readiness renders no row, never a guess. */
  readonly ownerPrs: readonly OwnerPrView[];
  /** The PLANS band and FOR YOU's plan rows (#693 phase 2): every plan that
   * is not archived, newest change first. Null when the plans could not be
   * read (logged): the board then says so instead of showing no plans. */
  readonly plans: readonly PlanBoardView[] | null;
}

/** Agent-rail ordering: the standing crew first, workers after. */
const ROLE_ORDER: Readonly<Record<Role, number>> = { gru: 0, silas: 1, perkins: 2, minion: 3, bob: 4, margo: 5 };

/** Issue #171 membership bands come FIRST — a historical record must
 * never outrank any current or unverified row, whatever stale state it
 * froze in. `unverified` sits between: not claimed active, not retired. */
const RUNTIME_ORDER: Readonly<Record<AgentRuntimeClass, number>> = {
  current: 0,
  unverified: 1,
  historical: 2,
};

/** Liveness-first rail order INSIDE a membership band: agents actively
 * working float to the top, the graveyard sinks. Liveness IS the primary
 * key inside the band — an old disposed chat epoch must never outrank a
 * streaming lens (role order and recency are only tiebreakers inside one
 * liveness band). Keyed on the DERIVED status (#171): a raw-idle agent
 * with an open supervision turn sorts as the live work it is. */
const STATE_ORDER: Readonly<Record<AgentState, number>> = {
  streaming: 0,
  spawning: 1,
  idle: 2,
  error: 3,
  disposed: 4,
};

/** Lens outcomes mint notes as `${verdict} — ${evidence}` (the Perkins
 * wave); the verdict prefix is the only structured part, so it is parsed
 * ONCE here and every board surface sees one shape. */
const LENS_VERDICTS = ['blocker', 'warning', 'note', 'clean'] as const;

/** Silas event kinds the health card reads: the wake is the activity
 * marker, reconciliations are the state-correction events that moved the
 * board (registering a PR, triggering review, directives, rebriefs,
 * escalations). */
const SILAS_WAKE_KINDS = ['silas.wake'] as const;
/** Tick observations and deterministic-pass outcomes (issue #163). */
const SILAS_TICK_KINDS = ['silas.tick'] as const;
const SILAS_RECONCILE_KINDS = ['silas.reconcile'] as const;
const SILAS_RECONCILE_FAILED_KINDS = ['silas.reconcile-failed'] as const;
/** State-correction and machine-action events that moved the board
 * (registering a PR, triggering review, directives, settlements,
 * rebriefs, escalations). */
const SILAS_ACTION_KINDS = [
  'silas.pr-registered',
  'silas.review-triggered',
  'silas.directive-sent',
  'silas.directive-settled',
  'silas.rebrief',
  'silas.escalated',
  // The sweep-ack release receipt (issue #117): a rule-based close-out
  // the trackers count like every other recorded reaction.
  'silas.lane-released',
  // Pass-ATTRIBUTED progress: emitted only by the deterministic pass when
  // it actually advanced durable work (a generic phase-completion or
  // obligation event from an unrelated lane is deliberately NOT counted).
  'silas.reconcile-advanced',
  // `silas.directive-retired` is deliberately NOT counted here: retirement
  // is an operator/owner control closure (no work was advanced, no turn
  // ran) — counting it as Silas follow-through yield would misattribute
  // activity the record explicitly declines to claim as progress.
] as const;

/** PR state from the record: a terminal `merged` job is merged; a
 * registered URL is open. `conflicting` has no writer yet — the PR-state
 * sweep will land it, and the board already buckets on it. */
/** The board projection of one tracked child worker. */
function childView(child: ChildWorkerRecord): ChildWorkerView {
  return {
    id: child.id,
    agentId: child.agentId,
    parentAgentId: child.parentAgentId,
    jobId: child.jobId,
    purpose: child.purpose,
    authority: child.authority,
    state: child.state,
    worktreeId: child.worktreeId,
    branch: child.branch,
    resultState: child.resultState,
    resultSummary: child.resultSummary,
    resultRef: child.resultRef,
    createdAt: child.createdAt,
    admittedAt: child.admittedAt,
    startedAt: child.startedAt,
    finishedAt: child.finishedAt,
  };
}

interface MutableChildCounts {
  queued: number;
  active: number;
  finished: number;
  lifetimeCreations: number;
}

function prStateOf(job: Pick<JobSummary, 'status' | 'prUrl'>): JobView['prState'] {
  if (job.status === 'merged') return 'merged';
  // A terminal non-merge lane — `done` (including a closed-without-merge
  // administrative closeout) or `binned` (discarded, never resuming) — is
  // a closed receipt: its registered PR is never presented as open, and
  // closure never infers a merge.
  if (isJobTerminal(job.status)) return null;
  if (job.prUrl !== null) return 'open';
  return null;
}

function lensVerdictFromNote(note: string | null): string | null {
  if (note === null) return null;
  for (const verdict of LENS_VERDICTS) {
    if (note.startsWith(`${verdict} — `)) return verdict;
  }
  return null;
}

/** Issue #171 truthful status: supervision activity evidence wins over a
 * raw `idle` — an open turn, an open control phase or an open tool call
 * IS live work (fresh events/growing session file), never a settled idle
 * turn. Only positive evidence upgrades; absence of supervision never
 * downgrades a raw `streaming` (no hang diagnosis from silence — the
 * watchdog owns that call). */
function derivedStatus(state: AgentState, supervision: AgentSupervisionView | null): AgentState {
  if (supervision === null || state !== 'idle') return state;
  const openWork =
    supervision.openTurn || supervision.openControl === true || supervision.openToolCalls > 0;
  return openWork ? 'streaming' : state;
}

/** Whole-PR review specialists mint bare `lens` labels; a retry appends
 * `#attempt` (`blind#2`). Legacy chunk-era `lens:chunk` labels are still
 * parsed so historical agent rows keep resolving. */
function lensFromAgentLabel(label: string | null): string | null {
  if (label === null || label === '') return null;
  const withoutAttempt = label.split('#', 1)[0]!;
  if (withoutAttempt === '') return null;
  const cut = withoutAttempt.indexOf(':');
  if (cut > 0) return withoutAttempt.slice(0, cut);
  return withoutAttempt.includes('/') || withoutAttempt === 'lead' ? null : withoutAttempt;
}

export interface BoardEngineOptions {
  readonly ledger: LedgerApi;
  readonly bus: EventBus;
  readonly log?: Log;
  /** E7: live supervision views per agent id (late-bound — main wires it
   * to the supervisor after both exist). */
  readonly supervisionFor?: (agentId: string) => AgentSupervisionView | null;
  /** Issue #171: current-runtime ownership probe (live registry handles).
   * Wiring EITHER probe makes absence-of-evidence authoritative for
   * `historical` classification; wiring NEITHER yields `unverified`. */
  readonly runtimeOwnership?: () => RuntimeOwnership | null;
  /** Board UX v4: deploy drift view (late-bound tracker). */
  readonly buildDrift?: () => DeployDriftView | null;
  /** Managed repository overview (late-bound tracker; null until its
   * first refresh pass, and when the feature is not wired). */
  readonly repoOverview?: () => RepoOverviewView | null;
  /** Crew-rail Break Room (late-bound; null when lessons are off). */
  readonly breakRoom?: () => BreakRoomView | null;
  /** Board UX v4: verification queue view (late-bound scheduler). */
  readonly verifyQueue?: () => VerificationQueueView | null;
  /** #427 PR 3: the disk row (late-bound disk service). */
  readonly disk?: () => DiskBoardView | null;
  /** #351: the raids card (late-bound Vector service). */
  readonly vector?: () => VectorBoardView | null;
  /** GH-505: Nefario's block (late-bound briefing-review service counts).
   * Absent = no block (`null`); the effective stage maps 1→advisory,
   * 2→high, 3/auto→high+medium. */
  readonly briefingReview?: () => Parameters<typeof briefingReviewBoardView>[0]['counts'];
  /** GH-505: the configured rollout stage the wire literal maps from. */
  readonly briefingReviewStage?: BriefingReviewStage;
  /** Provider pacing: gate view (late-bound; null when the feature is off). */
  readonly pacing?: () => PacingGateView | null;
  /** Durable pipeline queue projection (late-bound; null when unwired). */
  readonly pipeline?: () => PipelineBoardView | null;
  /** Board UX v4: self-heal stats (no producer yet; null renders n/a). */
  readonly selfHeal?: () => SelfHealView | null;
  /** Clock seam for the day-boundary health derivations. */
  readonly now?: () => number;
  /** `[pr_media]` (late-bound config read): the FOR YOU ready-PR rows carry
   * the captures bound to their head. Absent = no media on the board. */
  readonly prMedia?: () => PrMediaConfig;
  /** Whether the PR media publisher actually runs (it rides the Silas
   * signal poll). False shows "off" with the reason instead of a "posting"
   * that would never happen. Absent = running. */
  readonly prMediaPublishing?: () => boolean;
  /** #693 phase 3: each plan's build in a few numbers and the jobs its
   * heists became, read in one pass for every plan on the band
   * (src/plans/build-status-reader.ts). Absent = no build numbers on the
   * band and no plan named on a job row. */
  readonly planBuilds?: (plans: readonly BuildStatusPlan[]) => PlanBuildsView;
  /** Explicit game-dev repository lookup, cached by config; absent means
   * no repository is in game mode. */
  readonly isGameRepo?: (repo: string) => boolean;
}

export class BoardEngine {
  readonly mailbox: GruMailbox;
  private readonly prMedia: (() => PrMediaConfig) | null;
  private readonly planBuilds: ((plans: readonly BuildStatusPlan[]) => PlanBuildsView) | null;
  private readonly prMediaPublishing: () => boolean;
  private readonly repoIsGame: ((repo: string) => boolean) | null;
  /** Malformed checklist records already logged (job id and seq). */
  private readonly badChecklistLogged = new Set<string>();
  /** Malformed task-profile records already logged (job id and seq). */
  private readonly badTaskProfileLogged = new Set<string>();
  private readonly ledger: LedgerApi;
  private readonly bus: EventBus;
  private readonly log: Log;
  /** True while the PLANS band's read fails, so it is logged once. */
  private plansReadFailing = false;
  /** listeners fired after any ledger event (snapshot may have changed). */
  private readonly changeListeners = new Set<() => void>();

  constructor(opts: BoardEngineOptions) {
    this.ledger = opts.ledger;
    this.prMedia = opts.prMedia ?? null;
    this.planBuilds = opts.planBuilds ?? null;
    this.repoIsGame = opts.isGameRepo ?? null;
    this.prMediaPublishing = opts.prMediaPublishing ?? (() => true);
    this.mailbox = new GruMailbox(opts.ledger, opts.now);
    this.bus = opts.bus;
    this.log = opts.log ?? (() => {});
    this.supervisionFor = opts.supervisionFor ?? (() => null);
    this.ownershipProbe = opts.runtimeOwnership ?? null;
    this.membershipWired = opts.supervisionFor !== undefined || opts.runtimeOwnership !== undefined;
    this.buildDrift = opts.buildDrift ?? (() => null);
    this.repoOverview = opts.repoOverview ?? (() => null);
    this.breakRoom = opts.breakRoom ?? (() => null);
    this.verifyQueue = opts.verifyQueue ?? (() => null);
    this.disk = opts.disk ?? (() => null);
    this.vector = opts.vector ?? (() => null);
    this.briefingReview = opts.briefingReview ?? (() => null);
    this.briefingReviewStage = opts.briefingReviewStage ?? 'auto';
    this.pacing = opts.pacing ?? (() => null);
    this.pipeline = opts.pipeline ?? (() => null);
    this.selfHeal = opts.selfHeal ?? (() => null);
    this.now = opts.now ?? Date.now;
    this.bus.subscribe(() => this.notifyChanged());
  }

  private readonly supervisionFor: (agentId: string) => AgentSupervisionView | null;
  /** Issue #171: the registry-handle ownership probe (null when unwired). */
  private readonly ownershipProbe: (() => RuntimeOwnership | null) | null;
  /** Issue #171: whether ANY ownership probe is wired (supervision feed or
   * the registry probe) — without one, membership is `unverified`. */
  private readonly membershipWired: boolean;
  private readonly buildDrift: () => DeployDriftView | null;
  private readonly repoOverview: () => RepoOverviewView | null;
  private readonly breakRoom: () => BreakRoomView | null;
  private readonly verifyQueue: () => VerificationQueueView | null;
  private readonly disk: () => DiskBoardView | null;
  private readonly vector: () => VectorBoardView | null;
  private readonly briefingReview: () => Parameters<typeof briefingReviewBoardView>[0]['counts'];
  private readonly briefingReviewStage: BriefingReviewStage;
  private readonly pacing: () => PacingGateView | null;
  private readonly pipeline: () => PipelineBoardView | null;
  private readonly selfHeal: () => SelfHealView | null;
  private readonly now: () => number;
  private readonly runtimeSources = new Map<string, symbol>();
  private readonly runtimeHandleSources = new WeakMap<AgentHandle, symbol>();

  /** Fired after any event that may have changed the board. */
  onChange(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private notifyChanged(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch (error) {
        this.log('error', 'board change listener failed', { error: String(error) });
      }
    }
  }

  // ------------------------------------------------------------------
  // Runtime event feed (adapter events → ledger events)
  // ------------------------------------------------------------------

  onRuntimeEvent(envelope: AgentEventEnvelope): void {
    try {
      // A logical id survives replacement; the old object's late disposal
      // must not retire the newer writer's durable session/state.
      const current = this.runtimeSources.get(envelope.agentId);
      const source = envelope.handle === undefined ? undefined : this.runtimeHandleSources.get(envelope.handle);
      if (envelope.handle !== undefined && envelope.phase === 'spawned') {
        if (source !== undefined && current !== undefined && source !== current) return;
        const token = source ?? Symbol();
        this.runtimeHandleSources.set(envelope.handle, token);
        this.runtimeSources.set(envelope.agentId, token);
      } else if (current !== undefined && source !== current) {
        return;
      } else if (envelope.handle !== undefined && current === undefined) {
        const token = source ?? Symbol();
        this.runtimeHandleSources.set(envelope.handle, token);
        this.runtimeSources.set(envelope.agentId, token);
      }
      switch (envelope.phase) {
        case 'spawned': {
          const known = this.ledger.getAgent(envelope.agentId);
          this.ledger.registerAgent({
            id: envelope.agentId,
            // A controlled recovery may have explicitly restored a job-bound
            // fallback role before granting this neutral registration tap.
            role: envelope.handle !== undefined && known?.jobId != null ? known.role : envelope.role,
            sessionFile: envelope.sessionFile,
          });
          break;
        }
        case 'disposed':
          if (this.ledger.getAgent(envelope.agentId) !== null) {
            this.ledger.setAgentState(envelope.agentId, 'disposed');
          }
          break;
        case 'event':
          this.onRuntimeEventInner(envelope);
          break;
      }
    } catch (error) {
      // The board is an observer of the runtime — a ledger hiccup (e.g. a
      // known-but-unregistered id) must never take the runtime path down.
      this.log('error', 'board engine failed to record runtime event', {
        agent_id: envelope.agentId,
        phase: envelope.phase,
        error: String(error),
      });
    }
  }

  private onRuntimeEventInner(envelope: AgentEventEnvelope): void {
    const event = envelope.event;
    if (event === undefined) return;
    if (this.ledger.getAgent(envelope.agentId) === null) {
      // Late subscriber: an agent spawned before the engine attached —
      // register it now so the event below has a row to update.
      this.ledger.registerAgent({
        id: envelope.agentId,
        role: envelope.role,
        sessionFile: envelope.sessionFile,
      });
    }
    switch (event.type) {
      case 'state':
        this.ledger.setAgentState(envelope.agentId, event.state, event.error);
        if (event.state === 'error') this.deriveLensError(envelope.agentId);
        break;
      case 'turn_start': {
        // A live turn keeps last_activity fresh and flips a bound lens chip live.
        const agent = this.ledger.getAgent(envelope.agentId);
        if (agent !== null) this.ledger.setAgentState(envelope.agentId, agent.state);
        this.deriveLensLive(envelope.agentId);
        break;
      }
      case 'turn_end':
        this.ledger.setAgentState(envelope.agentId, 'idle');
        break;
      case 'error':
        if (event.fatal) this.deriveLensError(envelope.agentId);
        this.ledger.appendCustomEvent({
          kind: 'agent.error',
          agentId: envelope.agentId,
          payload: { error: event.error, fatal: event.fatal },
        });
        break;
      default:
        break; // deltas/tool traffic need no ledger rows (bounded history)
    }
  }

  /** All (round, lens) chips bound to this agent id — indexed query. */
  private lensBindingsFor(agentId: string): { roundId: string; lens: string }[] {
    return this.ledger
      .listLensBindings(agentId)
      .filter((binding) => this.ledger.getRound(binding.roundId) !== null);
  }

  private deriveLensLive(agentId: string): void {
    for (const binding of this.lensBindingsFor(agentId)) {
      this.ledger.markLensLive(binding.roundId, binding.lens);
    }
  }

  private deriveLensError(agentId: string): void {
    for (const binding of this.lensBindingsFor(agentId)) {
      const round = this.ledger.getRound(binding.roundId);
      const chip = round?.lenses.find((entry) => entry.lens === binding.lens);
      if (chip !== undefined && (chip.state === 'pending' || chip.state === 'live')) {
        this.ledger.setLensOutcome(binding.roundId, binding.lens, 'error', 'agent session errored');
      }
    }
  }

  // ------------------------------------------------------------------
  // Snapshot (repo-grouped) — read straight from the record
  // ------------------------------------------------------------------

  snapshot(): BoardSnapshot {
    const planIndex = this.planIndex();
    const jobs = this.ledger.listJobs();
    const agentRows = this.ledger.listAgents();
    // Issue #161: ONE child read per snapshot serves the child views, the
    // parent-family counters and the tracker-wide counters.
    const childRows = this.ledger.listChildWorkers();
    const childByAgent = new Map<string, ChildWorkerView>();
    const childCountsByParent = new Map<string, MutableChildCounts>();
    // A child admitted but not yet session-bound (no session file) is NOT
    // historical: its runtime ownership is simply not established yet, so
    // it classifies `unverified` and stays in the live rail until spawn.
    const pendingChildAgentIds = new Set(
      childRows
        .filter((child) => child.resultState === null && child.sessionFile === null && child.agentId !== null)
        .map((child) => child.agentId as string),
    );
    let childrenQueued = 0;
    let childrenActive = 0;
    let childrenFinished = 0;
    for (const child of childRows) {
      // `admitted` still means waiting on the resident budget — the
      // session is not live until `active` (queued truthfulness).
      const bucket =
        child.state === 'queued' || child.state === 'admitted'
          ? 'queued'
          : child.state === 'active'
            ? 'active'
            : 'finished';
      if (bucket === 'queued') childrenQueued += 1;
      else if (bucket === 'active') childrenActive += 1;
      else childrenFinished += 1;
      const counts = childCountsByParent.get(child.parentAgentId) ?? {
        queued: 0,
        active: 0,
        finished: 0,
        lifetimeCreations: 0,
      };
      counts[bucket] += 1;
      counts.lifetimeCreations += 1;
      childCountsByParent.set(child.parentAgentId, counts);
      if (child.agentId !== null) childByAgent.set(child.agentId, childView(child));
    }
    // Issue #171: ONE ownership read per snapshot (the probe rebuilds a
    // set of every live handle) and ONE supervision lookup per row — the
    // same evidence serves the activity projection and the agent views.
    const ownership = this.ownershipProbe?.() ?? null;
    const supervisionById = new Map<string, AgentSupervisionView | null>(
      agentRows.map((agent) => [agent.id, this.supervisionFor(agent.id)]),
    );
    const runtimeClassOf = (agent: AgentRecord): AgentRuntimeClass =>
      this.classifyRuntime(
        agent.id,
        supervisionById.get(agent.id) ?? null,
        ownership,
        pendingChildAgentIds.has(agent.id),
      );
    // Per-job newest agent activity and per-round lens attempt counts are
    // derived once per snapshot. Attempt counts come from the ledger's
    // `round.specialist-started` events — the budget authority — merged
    // with the legacy agent-label derivation at the MAX (never a sum: one
    // lens with two charged starts and one registered child shows two):
    // a charged start whose spawn crashed still counts as a started
    // attempt even though no agent row exists for it (gh-169 counter
    // truth), and a pre-event legacy round keeps its label-derived count.
    // ONE read per relation for the whole snapshot: the board renders every
    // job, so per-job round and lane statements only re-derived the same rows
    // one synchronous `node:sqlite` call at a time. See
    // docs/EVENT-LOOP-STALLS.md.
    const roundsByJob = this.ledger.listRoundsByJob();
    const lanesByJob = this.ledger.listWorktreesByJob();
    const startsByRound = this.ledger.specialistStartsByRound();
    const activityByJob = new Map<string, string>();
    const attemptsByRound = new Map<string, Map<string, number>>();
    const agentAttemptsByRound = new Map<string, Map<string, number>>();
    const countInto = (
      target: Map<string, Map<string, number>>, roundId: string, lens: string,
    ): void => {
      const perLens = target.get(roundId) ?? new Map<string, number>();
      perLens.set(lens, (perLens.get(lens) ?? 0) + 1);
      target.set(roundId, perLens);
    };
    for (const agent of agentRows) {
      // Issue #171: a verified-historical record's frozen stamp is not
      // current activity — it must never warm the lane's stall clock.
      if (
        agent.jobId !== null &&
        agent.lastActivity !== null &&
        runtimeClassOf(agent) !== 'historical'
      ) {
        const newest = activityByJob.get(agent.jobId);
        if (newest === undefined || agent.lastActivity > newest) activityByJob.set(agent.jobId, agent.lastActivity);
      }
      const lens = lensFromAgentLabel(agent.label);
      if (agent.roundId !== null && lens !== null) countInto(agentAttemptsByRound, agent.roundId, lens);
    }
    for (const job of jobs) {
      for (const round of roundsByJob.get(job.id) ?? []) {
        for (const start of startsByRound.get(round.id) ?? []) {
          const lens = typeof start.payload === 'object' && start.payload !== null
            ? (start.payload as { readonly lens?: unknown }).lens : null;
          if (typeof lens === 'string' && lens !== '') countInto(attemptsByRound, round.id, lens);
        }
      }
    }
    for (const [roundId, agentLenses] of agentAttemptsByRound) {
      const ledgerLenses = attemptsByRound.get(roundId) ?? new Map<string, number>();
      for (const [lens, agentCount] of agentLenses) {
        ledgerLenses.set(lens, Math.max(ledgerLenses.get(lens) ?? 0, agentCount));
      }
      attemptsByRound.set(roundId, ledgerLenses);
    }
    // Closed-receipt rule (owner decisions D1/D3): a machine row bound
    // through an agent to a terminal (merged/done/binned) job is a
    // receipt, not live work.
    const concludedJobs = new Set(
      jobs.filter((job) => isJobTerminal(job.status)).map((job) => job.id),
    );
    const agentJob = new Map(
      agentRows.filter((agent) => agent.jobId !== null).map((agent) => [agent.id, agent.jobId as string]),
    );
    const isReceipt = (agentId: string | null): boolean => {
      if (agentId === null || concludedJobs.size === 0) return false;
      const jobId = agentJob.get(agentId);
      return jobId !== undefined && concludedJobs.has(jobId);
    };
    const repos = [...this.jobViews(jobs, activityByJob, attemptsByRound, roundsByJob, lanesByJob, planIndex.jobs).entries()]
      .map(([name, group]) => ({ name, jobs: group }))
      .sort((a, b) => a.name.localeCompare(b.name));
    const agents = agentRows
      .map((agent) =>
        this.agentView(
          agent,
          supervisionById.get(agent.id) ?? null,
          ownership,
          childByAgent.get(agent.id) ?? null,
          (childCountsByParent.get(agent.id) as ChildWorkerCounts | undefined) ?? null,
          pendingChildAgentIds.has(agent.id),
        ),
      )
      .sort(
        (a, b) =>
          RUNTIME_ORDER[a.runtime] - RUNTIME_ORDER[b.runtime] ||
          STATE_ORDER[a.status] - STATE_ORDER[b.status] ||
          (ROLE_ORDER[a.role] ?? 99) - (ROLE_ORDER[b.role] ?? 99) ||
          (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''),
      );
    // Issue #163: the open-turn start is a led+supervision fact, never a
    // wake-marker age. A silas record whose live supervision says an open
    // turn exists is the only source of "a turn is open right now".
    const silasTurnOpen = agentRows.some(
      (agent) => agent.role === 'silas' && supervisionById.get(agent.id)?.openTurn === true,
    );
    return {
      repos,
      mailbox: this.mailbox.snapshot(),
      agents,
      notifications: this.notifications(isReceipt),
      decisions: OLD_PAGE_DECISIONS_FIELD,
      unackedActionRequired: this.ledger.countLivePendingActionRequired(),
      unackedNeedsOwner: this.ledger.countPendingNeedsOwner(),
      wakes: {
        count: this.ledger.countEvents('gru.wake'),
        lastAt: this.ledger.latestEventOfKind('gru.wake')?.ts ?? null,
        deferred: this.deferredWakes(),
      },
      build: this.buildDrift(),
      repoOverview: this.repoOverview(),
      breakRoom: this.breakRoom(),
      children: {
        queued: childrenQueued,
        active: childrenActive,
        finished: childrenFinished,
        lifetimeCreations: childRows.length,
      },
      silas: this.silasView(silasTurnOpen),
      verify: this.verifyQueue(),
      disk: this.diskView(),
      vector: this.vectorView(),
      briefingReview: this.briefingReviewView(),
      pacing: this.pacing(),
      pipeline: this.pipeline(),
      selfHeal: this.selfHeal(),
      activeDecisions: this.activeDecisions(),
      activeDecisionCount: this.ledger.countDecisions({ activeOnly: true }),
      ownerPrs: this.ownerPrs(repos),
      plans: planIndex.plans,
    };
  }

  /** The PLANS band (#693 phase 2): the plans still in planning (archived
   * ones are left out in SQL), newest change first. A failing read is sent
   * as `null`, never a broken snapshot and never an empty list, and logged
   * once when the read starts failing and once when it reads again, not on
   * every snapshot. */
  private planIndex(): { readonly plans: readonly PlanBoardView[] | null; readonly jobs: PlanBuildsView['jobs'] } {
    let plans: readonly PlanBoardView[];
    let jobs: PlanBuildsView['jobs'] = new Map();
    try {
      const listed = this.ledger.listPlansInPlanning();
      const builds = this.planBuilds?.(listed) ?? null;
      jobs = builds?.jobs ?? jobs;
      const repoFailures = this.ledger.latestPlanRepoFailuresOf(listed.map((plan) => plan.id));
      plans = listed.map((plan) => {
        const build = builds?.summaries.get(plan.id) ?? null;
        const conflictChange = plan.shape === 'agreed' && build?.approvable === true ? this.ledger.planConflictChange(plan.id) : null;
        return {
          id: plan.id,
          name: plan.name,
          blueprintRevision: plan.blueprintRevision,
          shape: plan.shape,
          openQuestions: plan.openQuestions,
          oldestWaitingAt: plan.oldestWaitingAt,
          updatedAt: plan.updatedAt,
          build,
          repoFailure: repoFailureOf(repoFailures.get(plan.id) ?? null),
          ...(plan.conflicts === undefined ? {} : { conflicts: plan.conflicts }),
          ...(plan.boards === undefined ? {} : { boards: plan.boards }),
          ...(conflictChange === null ? {} : { conflictChange }),
          ...(plan.repo !== null && this.repoIsGame?.(plan.repo) === true ? { gameDev: true as const } : {}),
        };
      });
    } catch (error) {
      if (!this.plansReadFailing) {
        this.plansReadFailing = true;
        this.log('error', 'plans view read failed; the PLANS band says so until it reads again', { error: String(error) });
      }
      return { plans: null, jobs: new Map() };
    }
    if (this.plansReadFailing) {
      this.plansReadFailing = false;
      this.log('info', 'plans view reads again');
    }
    return { plans, jobs };
  }

  /** The disk row (#427 PR 3); a failing read is logged and shows no row,
   * never a broken snapshot. */
  private diskView(): DiskBoardView | null {
    try {
      return this.disk();
    } catch (error) {
      this.log('error', 'disk view read failed', { error: String(error) });
      return null;
    }
  }

  /** The raids card (#351); a failing read is logged and sent as `null`
   * (the board shows the card as unavailable), never a broken snapshot. */
  private vectorView(): VectorBoardView | null {
    try {
      return this.vector();
    } catch (error) {
      this.log('error', 'vector view read failed', { error: String(error) });
      return null;
    }
  }

  /** Nefario's block (GH-505): the config stage maps onto the wire literal,
   * and any failed or truncated read becomes `null` (the card then says it
   * could not read), never a broken snapshot. */
  private briefingReviewView(): BriefingReviewBoardView | null {
    try {
      return briefingReviewBoardView({ counts: this.briefingReview(), stage: this.briefingReviewStage });
    } catch (error) {
      this.log('error', 'briefing review view read failed', { error: String(error) });
      return null;
    }
  }

  /** Decision memory projection (issue #218): bounded active decisions,
   * newest first (the ledger listing's own deterministic order); the
   * snapshot's `activeDecisionCount` carries the untruncated total. */
  private activeDecisions(): readonly ActiveDecisionView[] {
    const rows: readonly DecisionRecord[] = this.ledger.listDecisions({ activeOnly: true, limit: 50 });
    return rows.map((row) => ({
      id: row.id,
      subject: row.subject,
      decision: row.decision,
      by: row.by,
      recheckAt: row.recheckAt,
      createdAt: row.createdAt,
    }));
  }

  /** Deferred-wake tally (issue #219): per-reason counts over the durable
   * `gru.wake-deferred` avoidance stream. Paged and capped — the stream
   * grows once per suppressed wake, never per notification event. */
  private deferredWakes(): { readonly count: number; readonly reasons: Readonly<Record<string, number>>; readonly truncated: boolean } {
    const MAX_SCAN = 20_000;
    const reasons: Record<string, number> = {};
    let count = 0;
    let cursor = 0;
    let scanned = 0;
    let truncated = false;
    for (;;) {
      const page = this.ledger.listEventsAfter(cursor, { kinds: ['gru.wake-deferred'], limit: 500 });
      for (const event of page) {
        cursor = event.seq;
        scanned += 1;
        const reason =
          typeof event.payload === 'object' && event.payload !== null
            ? (event.payload as Record<string, unknown>)['reason']
            : undefined;
        const key = typeof reason === 'string' && reason !== '' ? reason : 'unknown';
        reasons[key] = (reasons[key] ?? 0) + 1;
        count += 1;
      }
      if (page.length < 500) break;
      if (scanned >= MAX_SCAN) {
        truncated = true;
        break;
      }
    }
    return { count, reasons, truncated };
  }

  /** The FOR YOU PR projection: one authoritative, evidence-bound ready
   * list over the snapshot's own job views (deterministic job-id order —
   * a stable row order across pushes). Only in-review jobs with a PR
   * reach the evidence read — the cheap gates run first. */
  private ownerPrs(
    repos: readonly { readonly name: string; readonly jobs: readonly JobView[] }[],
  ): readonly OwnerPrView[] {
    return repos
      .flatMap((repo) => repo.jobs)
      .filter((job) => job.status === 'in-review' && job.prUrl !== null)
      .map((job) => {
        const row = ownerReadyRow(this.ledger, job, this.now());
        // GC merges low-risk pull requests by itself (#702): for 5 minutes
        // while its merge request for this head is out, or once it has
        // merged it (or the owner's MERGE has), the owner is not offered the same merge. A head GC left
        // to the owner is never covered, so its row shows as before.
        if (row !== null && autoMergeHasHead(this.ledger, job.id, row.sha, this.now())) return null;
        if (row === null) return null;
        // A heist of a plan names it, as its job row does (#693 phase 3).
        const planned = {
          ...(job.plan === null ? row : { ...row, plan: job.plan }),
          ...(job.testChecklist === undefined ? {} : { testChecklist: job.testChecklist }),
        };
        // #712: where GC merges code by itself, the row says why it did not
        // merge this one, such as a branch that waits to be updated.
        const note = autoMergeNote(this.ledger, job.id, row.sha);
        const noted = note === null ? planned : { ...planned, autoMergeNote: note };
        const prMedia = this.prMedia?.();
        if (prMedia === undefined) return noted;
        const media = ownerPrMediaView(this.ledger, noted, prMedia, this.prMediaPublishing());
        return media === null ? noted : { ...noted, media };
      })
      .filter((row): row is OwnerPrView => row !== null)
      .sort((left, right) => left.jobId.localeCompare(right.jobId));
  }

  /** Silas ops health from the durable event stream: newest wake (start
   * marker), newest accepted tick, newest successful/failed deterministic
   * pass, newest corrective action and — when supervision says a turn is
   * open — that turn's start (issue #163). `reconciliationsToday` stays the
   * state-correction count; a tick or a failed pass never claims it. */
  private silasView(openTurn: boolean): SilasView {
    const now = this.now();
    const dayStart = new Date(now);
    dayStart.setHours(0, 0, 0, 0);
    const wake = this.ledger.latestEventOfKinds(SILAS_WAKE_KINDS);
    const reconcileOk = this.ledger.latestEventOfKinds(SILAS_RECONCILE_KINDS);
    const reconcileFailed = this.ledger.latestEventOfKinds(SILAS_RECONCILE_FAILED_KINDS);
    return {
      lastWakeAt: wake?.ts ?? null,
      lastTickAt: this.ledger.latestEventOfKinds(SILAS_TICK_KINDS)?.ts ?? null,
      // The success timestamp only ever advances on a completed pass; a
      // later failure does not erase it, and a failure never sets it.
      lastReconcileAt: reconcileOk?.ts ?? null,
      lastReconcileFailedAt: reconcileFailed?.ts ?? null,
      reconcileFailedNewer:
        reconcileFailed !== null && (reconcileOk === null || reconcileFailed.seq > reconcileOk.seq),
      lastUsefulActionAt: this.ledger.latestEventOfKinds(SILAS_ACTION_KINDS)?.ts ?? null,
      nextAction: this.nextActionProjection(),
      openTurnSince: openTurn ? (wake?.ts ?? null) : null,
      reconciliationsToday: this.ledger.countEventsSince(SILAS_ACTION_KINDS, dayStart.toISOString()),
      checkedAt: new Date(now).toISOString(),
    };
  }

  /** The oldest live debt as the durable next action (issue #163): a live
   * obligation, else a live directive request, else the newest recorded
   * verification wait its own scope has not answered. Every read is
   * state-filtered before any bound and per-row isolated, so settled
   * history or one damaged row can never blank the board's projection. */
  private nextActionProjection(): string | null {
    for (const state of ['open', 'waiting'] as const) {
      const row = this.ledger.listObligationsDetailed({ state, limit: 5 }).readable[0];
      if (row !== undefined) {
        const next = row.nextAction;
        const detail =
          next.kind === 'silas-mechanical'
            ? next.action
            : next.kind === 'external-wait'
              ? next.condition
              : next.decision;
        const bounded = detail.length > 120 ? `${detail.slice(0, 117)}...` : detail;
        return `${next.kind}: ${bounded} (${row.jobId})`;
      }
    }
    try {
      const directive = this.ledger.listPendingDirectives({ states: LIVE_DIRECTIVE_STATES, limit: 1 })[0];
      if (directive !== undefined) {
        return `directive ${directive.requestId}: ${directive.state} (${directive.jobId})`;
      }
      // A retirement's open continuation hold is durable debt too: the lane
      // will not self-continue, and the board must say so truthfully. A
      // hold on a terminal job is inert (terminal lanes take no work and
      // can never accept the releasing request) — showing it would name a
      // dead lane forever and mask newer live holds.
      const damaged: string[] = [];
      const hold = this.ledger.listDirectiveRecoveryHolds({ openOnly: true,
        onMalformed: (requestId, jobId, error) => {
          this.log?.('error', 'silas health: retired directive audit is inconsistent', { requestId, jobId, error: String(error) });
          damaged.push(`directive ${requestId}: inconsistent retirement audit requires repair (${jobId})`);
        },
      }).find((candidate) => {
        const job = this.ledger.getJob(candidate.jobId);
        return job !== null && !isJobTerminal(job.status);
      });
      if (hold !== undefined) {
        return hold.kind === 'retired'
          ? `directive ${hold.requestId}: retired — continuation requires a fresh request (${hold.jobId})`
          : `${hold.kind === 'abandoned' ? 'directive' : 're-brief'} ${hold.requestId}: abandoned by the owner, outcome unknown — continuation requires a fresh request the owner accepts (${hold.jobId})`;
      }
      if (damaged.length > 0) return damaged[0] ?? null;
    } catch (error) {
      // One malformed directive row must never take the board down; the
      // malformed debt stays visible to the boot reconciler instead.
      this.log?.('error', 'silas health: live directive read failed', { error: String(error) });
    }
    return this.verificationWaitProjection();
  }

  /** The newest recorded verification wait that its own scope has not
   * answered (a newer same-scope completion/request retires it; so does a
   * newer `verification.cancelled` — a stopped run answers the wait without
   * being evidence about the suite, issue #559). */
  private verificationWaitProjection(): string | null {
    const timeout = this.ledger.latestEventOfKinds(['verification.lock-timeout']);
    if (timeout === null || timeout.jobId === null) return null;
    const scope =
      typeof timeout.payload === 'object' && timeout.payload !== null
        ? ((timeout.payload as { scope?: unknown }).scope ?? null)
        : null;
    const scopeLabel = typeof scope === 'string' && scope !== '' ? scope : null;
    const scoped = this.ledger.latestJobEventsByPayloadScope(timeout.jobId, [
      'verification.completed',
      'verification.cancelled',
      'verification.lock-timeout',
      'verification.requested',
    ]);
    let latestTimeout: EventRecord | null = null;
    let latestAnswer: EventRecord | null = null;
    for (const event of scoped) {
      const eventScope =
        typeof event.payload === 'object' && event.payload !== null
          ? (event.payload as { scope?: unknown }).scope
          : undefined;
      if (scopeLabel !== null && eventScope !== scopeLabel) continue;
      if (event.kind === 'verification.lock-timeout') {
        if (latestTimeout === null || event.seq > latestTimeout.seq) latestTimeout = event;
      } else if (latestAnswer === null || event.seq > latestAnswer.seq) {
        latestAnswer = event;
      }
    }
    if (latestTimeout === null) return null;
    if (latestAnswer !== null && latestAnswer.seq > latestTimeout.seq) return null;
    const head =
      typeof latestTimeout.payload === 'object' && latestTimeout.payload !== null
        ? (latestTimeout.payload as { head?: unknown }).head
        : null;
    const headLabel = typeof head === 'string' && head !== '' ? head : 'head unrecorded';
    return `verification wait: ${scopeLabel ?? 'scope unrecorded'}@${headLabel} (${timeout.jobId})`;
  }

  /** Repo-grouped job views (the group map preserves ledger job order). */
  private jobViews(
    jobs: readonly JobSummary[],
    activityByJob: ReadonlyMap<string, string>,
    attemptsByRound: ReadonlyMap<string, ReadonlyMap<string, number>>,
    roundsByJob: ReadonlyMap<string, readonly RoundRecord[]>,
    lanesByJob: ReadonlyMap<string, readonly WorktreeRecord[]>,
    jobPlans: PlanBuildsView['jobs'],
  ): Map<string, JobView[]> {
    const byRepo = new Map<string, JobView[]>();
    const isGame = (job: JobSummary): boolean =>
      jobPlans.get(job.id)?.gameDev === true || this.repoIsGame?.(job.repo) === true;
    // Issue #746, #749 review: one batched read finds the newest checklist of
    // every open game job; a finished job's checklist is history and is not
    // read or pushed. Only a job that has one reads its evidence. Software
    // jobs add no query at all.
    const openGameJobIds = jobs.filter((job) => !isJobTerminal(job.status) && isGame(job)).map((job) => job.id);
    const latestChecklists = openGameJobIds.length === 0
      ? new Map<string, EventRecord>()
      : this.ledger.latestJobEventsOfKind(JOB_TEST_CHECKLIST_EVENT, openGameJobIds);
    // Issue #799: the profile a game job ran on shows on its card whichever
    // path dispatched it. A game plan's build reader already read its jobs'
    // records; one batched read finds the rest. Finished jobs are read too,
    // so a Settled or Cold card keeps the profile it ran on (the read is the
    // same one query, and a record is a few short strings). Software jobs
    // add no query at all.
    const unreadProfileJobIds = jobs
      .filter((job) => jobPlans.get(job.id)?.gameDev !== true && isGame(job))
      .map((job) => job.id);
    const recordedProfiles = unreadProfileJobIds.length === 0
      ? new Map<string, EventRecord>()
      : this.ledger.latestJobEventsOfKind(JOB_TASK_PROFILE_EVENT, unreadProfileJobIds);
    for (const job of jobs) {
      const plan = jobPlans.get(job.id);
      const gameDev = isGame(job);
      let testChecklist: TestChecklistView | undefined;
      const latest = latestChecklists.get(job.id);
      if (latest !== undefined) testChecklist = this.checklistView(job.id, latest);
      const recorded = recordedProfiles.get(job.id);
      const taskProfile = plan?.taskProfile ?? (recorded === undefined ? undefined : this.taskProfileView(job.id, recorded));
      const view = {
        ...this.jobView(job, activityByJob.get(job.id) ?? null, attemptsByRound, roundsByJob, lanesByJob),
        plan: plan === undefined ? null : { id: plan.planId, name: plan.planName },
        ...(gameDev ? { gameDev: true as const } : {}),
        ...(plan?.profile === undefined ? {} : { profile: plan.profile }),
        ...(taskProfile === undefined ? {} : { taskProfile }),
        ...(testChecklist === undefined ? {} : { testChecklist }),
      };
      const group = byRepo.get(job.repo) ?? [];
      group.push(view);
      byRepo.set(job.repo, group);
    }
    return byRepo;
  }

  /** One game job's recorded task profile, parsed as strictly as dispatch
   * and the plan build reader parse it. A malformed record costs that row
   * its profile line (logged once per record, as an error: the job cannot
   * resume on it either), never the snapshot. */
  private taskProfileView(jobId: string, recorded: EventRecord): ResolvedTaskProfile | undefined {
    try {
      return parseTaskProfileEvent(recorded.payload, jobId);
    } catch (error) {
      const key = `${jobId}:${String(recorded.seq)}`;
      if (!this.badTaskProfileLogged.has(key)) {
        this.badTaskProfileLogged.add(key);
        this.log('error', 'board: task-profile record unreadable; the job row shows no profile', {
          job: jobId, seq: recorded.seq, error: String(error instanceof Error ? error.message : error).slice(0, 300),
        });
      }
      return undefined;
    }
  }

  /** One open game job's checklist view. A malformed record costs that
   * row its checklist (logged once per record), never the snapshot. */
  private checklistView(jobId: string, latest: EventRecord): TestChecklistView | undefined {
    try {
      const events = checklistEventSetFromLedger(this.ledger, jobId, { latest });
      return events === null ? undefined : evaluateChecklist(events);
    } catch (error) {
      const key = `${jobId}:${String(latest.seq)}`;
      if (!this.badChecklistLogged.has(key)) {
        this.badChecklistLogged.add(key);
        this.log('warn', 'board: game test checklist unreadable; the job row shows none', {
          job: jobId, seq: latest.seq, error: String(error instanceof Error ? error.message : error).slice(0, 300),
        });
      }
      return undefined;
    }
  }

  private jobView(
    job: JobSummary,
    lastAgentActivity: string | null,
    attemptsByRound: ReadonlyMap<string, ReadonlyMap<string, number>>,
    roundsByJob: ReadonlyMap<string, readonly RoundRecord[]>,
    lanesByJob: ReadonlyMap<string, readonly WorktreeRecord[]>,
  ): Omit<JobView, 'plan'> {
    // Lane strip data (E8 registry): the active lane wins; a swept/paused
    // lane still renders the last known position for the record.
    const lanes = (lanesByJob.get(job.id) ?? []).filter((lane) => lane.kind === 'job');
    const lane = lanes.find((candidate) => candidate.status === 'active') ?? lanes.at(-1) ?? null;
    return {
      id: job.id,
      repo: job.repo,
      title: job.title,
      displayName: job.displayName,
      status: job.status,
      updatedAt: job.updatedAt,
      prUrl: job.prUrl,
      prState: prStateOf(job),
      baseBranch: job.baseBranch,
      note: job.note,
      rounds: (roundsByJob.get(job.id) ?? [])
        .map((round) => this.roundView(round, attemptsByRound.get(round.id) ?? new Map<string, number>())),
      lane:
        lane === null
          ? null
          : { branch: lane.branch, sha: lane.sha, status: lane.status, createdAt: lane.createdAt },
      lastAgentActivity,
      parentJobId: job.parentJobId,
    };
  }

  private roundView(round: RoundRecord, attemptsByLens: ReadonlyMap<string, number>): RoundView {
    const lenses = round.lenses.map((chip) => ({
      lens: chip.lens,
      state: chip.state,
      agentId: chip.agentId,
      note: chip.note,
      verdict: lensVerdictFromNote(chip.note),
    }));
    return {
      id: round.id,
      seq: round.seq,
      status: round.status,
      verdict: round.verdict,
      targetRef: round.targetRef,
      createdAt: round.createdAt,
      updatedAt: round.updatedAt,
      lenses,
      lensAttempts: [...attemptsByLens.entries()]
        .filter(([lens]) => round.lenses.some((chip) => chip.lens === lens))
        .map(([lens, attempts]) => ({ lens, attempts }))
        .sort((left, right) => left.lens.localeCompare(right.lens)),
      blockers: lenses.filter((chip) => chip.verdict === 'blocker').length,
    };
  }

  private agentView(
    agent: AgentRecord,
    supervision: AgentSupervisionView | null,
    ownership: RuntimeOwnership | null,
    child: ChildWorkerView | null,
    childCounts: ChildWorkerCounts | null,
    pendingChild: boolean,
  ): AgentView {
    return {
      id: agent.id,
      role: agent.role,
      label: agent.label,
      state: agent.state,
      parentage: agent.parentage,
      parentAgentId: agent.parentAgentId,
      child,
      childCounts,
      status: derivedStatus(agent.state, supervision),
      runtime: this.classifyRuntime(agent.id, supervision, ownership, pendingChild),
      lastActivity: agent.lastActivity,
      // The row's registration stamp: the board's stall clock floor for a
      // fresh worker that has not sent its first frame (twelve-followthrough A1/E1).
      createdAt: agent.createdAt,
      sessionFile: agent.sessionFile,
      jobId: agent.jobId,
      roundId: agent.roundId,
      supervision,
    };
  }

  /** Issue #171 membership for one record. A supervision view (live
   * adoption or a hydrated durable stop — a stopped/restoring lane is
   * OWNED, never retired) or a live registry handle proves `current`.
   * With a probe wired and ANSWERING, absence from the ownership set is
   * VERIFIED non-membership → `historical` (the record predates this
   * runtime: unclean stop, restart, or import). A wired probe answering
   * `null` (temporarily unavailable) is missing evidence → `unverified`,
   * as is a board with no witness wired at all. */
  private classifyRuntime(
    agentId: string,
    supervision: AgentSupervisionView | null,
    ownership: RuntimeOwnership | null,
    pendingChild = false,
  ): AgentRuntimeClass {
    if (supervision !== null) return 'current';
    // An admitted-but-unspawned child has no runtime owner YET — that is
    // missing evidence, never a verified historical record.
    if (pendingChild) return 'unverified';
    if (this.ownershipProbe !== null) {
      // The registry probe is the wired witness: an ANSWER classifies
      // (member → current, verified absence → historical); a null answer
      // is missing evidence → unverified, never a guessed class.
      if (ownership === null) return 'unverified';
      return ownership.ownedAgentIds.has(agentId) ? 'current' : 'historical';
    }
    // No registry probe: the supervision feed (which sees every spawn via
    // the registry tap) is the sole wired witness — its verified absence
    // is authoritative. With no witness at all, unverified.
    return this.membershipWired ? 'historical' : 'unverified';
  }

  /**
   * The closed-receipt rule (owner decisions D1/D3) for out-of-band
   * callers (the paged receipt route): a row bound through an agent to a
   * terminal (merged/done/binned) job. The snapshot scan uses a
   * map-built predicate instead so the unbounded walk stays one query
   * per page.
   */
  isClosedReceipt(agentId: string | null): boolean {
    if (agentId === null) return false;
    const agent = this.ledger.getAgent(agentId);
    if (agent === null || agent.jobId === null) return false;
    const job = this.ledger.getJob(agent.jobId);
    return job !== null && isJobTerminal(job.status);
  }

  /**
   * Notification center feed (E7): the durable notification log, newest
   * first. Since E7 the feed is the LEDGER's notifications table —
   * FYI rows derive once at event time (the notification center posts
   * them), action-required rows carry acks; nothing is computed here.
   *
   * Boundedness (owner decision D3, code review 2026-10-04): closed
   * receipts stay unacked forever by design, so the unbounded pending scan
   * now carries LIVE rows only; the newest RECEIPT_WINDOW receipts stay in
   * the snapshot and older ones are served by the paged receipt route.
   */
  notifications(isReceipt?: (agentId: string | null) => boolean, limit = 30): readonly NotificationView[] {
    // The snapshot passes its map-built predicate (one query per page);
    // direct callers keep the single-row lookup fallback.
    const receiptOf =
      isReceipt ?? ((agentId: string | null): boolean => this.isClosedReceipt(agentId));
    const byId = new Map(this.ledger.listNotifications({ limit }).map((row) => [row.id, row]));
    for (const routing of ['needs-owner', 'action-required'] as const) {
      let retainedReceipts = 0;
      for (let offset = 0;; offset += 50) {
        const page = this.ledger.listNotifications({ unackedOnly: true, routing, limit: 50, offset });
        for (const row of page) {
          // needs-owner rows stay on the owner path by contract; only
          // action-required rows participate in the receipt rule.
          if (routing === 'action-required' && receiptOf(row.agentId)) {
            if (retainedReceipts < RECEIPT_WINDOW) {
              byId.set(row.id, row);
              retainedReceipts += 1;
            }
            continue;
          }
          byId.set(row.id, row);
        }
        if (page.length < 50) break;
      }
    }
    const resolvedSince = new Date(this.now() - RESOLVED_OWNER_WINDOW_MS).toISOString();
    for (const row of this.ledger.listRecentlyResolvedOwnerNotifications(resolvedSince, RESOLVED_OWNER_LIMIT)) byId.set(row.id, row);
    return [...byId.values()]
      .sort((a, b) => b.ts.localeCompare(a.ts) || a.id.localeCompare(b.id))
      .map((row) => ({
        id: row.id,
        ts: row.ts,
        kind: row.kind,
        routing: row.routing,
        severity: row.severity,
        title: row.title,
        detail: row.detail,
        agentId: row.agentId,
        shownAt: row.shownAt,
        ackedAt: row.ackedAt,
        resolvedAt: row.resolvedAt,
        resolvedBy: row.resolvedBy,
        resolutionDetail: row.resolutionDetail,
        decision: row.decision,
        decidedAt: row.decidedAt,
        decidedBy: row.decidedBy,
        decidedOption: row.decidedOption,
        decidedNote: row.decidedNote,
        carriedOutByGc: producerFollowsDecisionThrough(row.kind),
      }));
  }

  /** Default lens set (exposed for the write API's docs + tests). */
  static get defaultLenses(): readonly string[] {
    return DEFAULT_LENSES;
  }
}
