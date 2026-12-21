import type { MailboxSnapshot, MailboxItem } from '../../../src/gru-mailbox/types.js';
import type { BuildSummary } from '../../../src/plans/build-status-types.js';
import type { TestChecklistView } from '../../../src/game/checklist-types.js';
export type { TestChecklistView } from '../../../src/game/checklist-types.js';
import { PLAN_BOARD_RELEASES_MAX, type PlanBoardSummary } from '../../../src/plans/board.js';
import { hasVisibleCharacters } from './visible-text.js';
export type MailboxView = MailboxSnapshot;
export type MailboxItemView = MailboxItem;
/**
 * Board socket + API contract (client side, E6) — the mirror of the
 * service's src/board/frames.ts. Snapshots are idempotent and
 * last-write-wins: no replay/seq machinery, the server pushes a fresh
 * snapshot after auth and on every change; a reconnect starts over.
 */

export const BOARD_WS_PATH = '/board/ws';

export interface LensChipView {
  readonly lens: string;
  readonly state: string;
  readonly agentId: string | null;
  readonly note: string | null;
  /** Verdict parsed off the outcome note (`blocker — evidence`); null until one lands. */
  readonly verdict: string | null;
}

/** One lens's retry count inside a round. */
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
  readonly lensAttempts: readonly LensAttemptView[];
  readonly blockers: number;
}

/** The job's managed worktree lane (branch, base sha, age). */
export interface LaneView {
  readonly branch: string | null;
  readonly sha: string;
  readonly status: string;
  readonly createdAt: string;
}

/** PR state the board buckets and counts on (board UX v4). `open` and
 * `merged` derive from the record today; `conflicting` is the
 * cascade-promoter signal the PR-state sweep will write — the board
 * consumes it the day it appears and never invents it. */
export type JobPrState = 'open' | 'conflicting' | 'merged';

export interface JobView {
  readonly id: string;
  readonly repo: string;
  readonly title: string;
  /** Absent on older servers; null for jobs without an authored name. */
  readonly displayName?: string | null;
  readonly status: string;
  readonly updatedAt: string;
  readonly prUrl: string | null;
  readonly prState: JobPrState | null;
  readonly baseBranch: string | null;
  readonly note: string | null;
  readonly rounds: readonly RoundView[];
  readonly lane: LaneView | null;
  readonly lastAgentActivity: string | null;
  /** The commissioning job when this one is a megaminion; null for a
   * top-level heist. Absent on older servers (treated as top-level). */
  readonly parentJobId?: string | null;
  /** The plan whose heist this job builds (#693 phase 3); null for a job no
   * plan made. Absent on older servers. The name is any text a plan name
   * reads back as (`planDisplayName` draws it). */
  readonly plan?: { readonly id: string; readonly name: string } | null;
  /** True only for a job in an explicit game-dev repository. */
  readonly gameDev?: true;
  /** The heist's chosen game-dev task profile, when any. */
  readonly profile?: string;
  /** The job's resolved profile/runtime/model, once dispatched. */
  readonly taskProfile?: { readonly profile: string; readonly runtime: string; readonly model: string; readonly thinkingLevel: string };
  /** Issue #746: the game test checklist (planned or frozen), for game jobs. */
  readonly testChecklist?: TestChecklistView | null;
}

/** Issue #161: one tracked child worker (sub-minion). */
export interface ChildWorkerView {
  readonly id: string;
  readonly agentId: string | null;
  readonly parentAgentId: string;
  readonly jobId: string;
  readonly purpose: string;
  readonly authority: 'read-only' | 'writer';
  readonly state: 'queued' | 'admitted' | 'active' | 'done' | 'error' | 'cancelled';
  readonly worktreeId: string | null;
  readonly branch: string | null;
  readonly resultState: 'done' | 'error' | 'cancelled' | null;
  readonly resultSummary: string | null;
  readonly resultRef: string | null;
  readonly createdAt: string;
  readonly admittedAt: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

/** Issue #161: child counters. Present-state counts are derived from the
 * durable records; `lifetimeCreations` counts LOGICAL creations (one per
 * admitted child request), so retries and resumes never double-count. */
export interface ChildWorkerCounts {
  readonly queued: number;
  readonly active: number;
  readonly finished: number;
  readonly lifetimeCreations: number;
}

export interface AgentView {
  readonly id: string;
  readonly role: string;
  readonly label: string | null;
  readonly state: string;
  /** Issue #161 parentage category. Optional: pre-upgrade servers omit it
   * and the board renders no top-level/child distinction (`undefined` =
   * no information; `null` = the server says genuinely unknown). */
  readonly parentage?: 'top-level' | 'child' | null;
  /** Issue #161 parent link for child rows (parent navigation). */
  readonly parentAgentId?: string | null;
  /** The child record when this row IS a tracked child. */
  readonly child?: ChildWorkerView | null;
  /** Family counters on a parent row with admitted children. */
  readonly childCounts?: ChildWorkerCounts | null;
  /** Issue #171 truthful display status: the raw adapter state corrected
   * by supervision activity evidence (raw `idle` + open turn →
   * `streaming`). Optional: pre-upgrade servers omit it and the board
   * falls back to the raw `state`. */
  readonly status?: string;
  /** Issue #171 runtime ownership classification. Optional: pre-upgrade
   * servers omit it and the board treats membership as `unverified`
   * (visible, explicitly ambiguous — never guessed historical). */
  readonly runtime?: 'current' | 'historical' | 'unverified';
  readonly lastActivity: string | null;
  /** Row registration stamp. Optional: pre-upgrade servers did not send
   * it, and the board then falls back to lastActivity-only stall truth. */
  readonly createdAt?: string;
  readonly sessionFile: string | null;
  readonly jobId: string | null;
  readonly roundId: string | null;
  /** E7 supervision view (null when unsupervised). `stopReason` is absent
   * on pre-reason servers — the board renders the stop without a cause;
   * `stoppedAt` is absent on pre-stop-time servers and null/ignored while
   * running. Issue #171 activity fields (`openTurn`, `openControl`,
   * `openToolCalls`, `lastEventAt`) are optional on pre-#171 servers. */
  readonly supervision: {
    readonly state: 'watching' | 'restarting' | 'stopped';
    readonly restarts: number;
    readonly breakerOpen: boolean;
    readonly stopReason?: string | null;
    readonly stoppedAt?: string | null;
    readonly openTurn?: boolean;
    readonly openControl?: boolean;
    readonly openToolCalls?: number;
    /** Background work a replied Claude turn still waits on (absent on
     * servers that predate it). */
    readonly backgroundTasks?: readonly string[];
    readonly lastEventAt?: string | null;
  } | null;
}

export interface NotificationDecisionOptionView {
  readonly id: string;
  readonly label: string;
  readonly consequence: string;
}

/** Optional https-only provider link on a question card (#691), shown as the
 * same OPEN PR ↗ action the ready row uses; the label names it plainly. */
export interface NotificationDecisionLinkView {
  readonly url: string;
  readonly label: string;
}

/** Typed owner-decision metadata (owner release 2026-10-11). The browser
 * renders these as data — it never derives questions, options or actions
 * from notification prose, and it never invents an action. */
export interface NotificationDecisionView {
  readonly question: string;
  readonly context: string;
  readonly recommendation: string | null;
  /** The option the recommendation picks, by id (absent when the producer
   * marked none): the card marks that choice. Never derived from prose. */
  readonly recommendedOption?: string | null;
  /** What happens if the owner does nothing (absent on pre-upgrade rows; a
   * card with no line invents none). */
  readonly ifNothing?: string | null;
  /** Optional https-only provider link (#691); absent on pre-upgrade rows. */
  readonly link?: NotificationDecisionLinkView | null;
  readonly reservedClass: string;
  readonly whyNotDelegable: string;
  readonly options: readonly NotificationDecisionOptionView[];
  readonly discussion: boolean;
}

export function isNotificationDecisionView(value: unknown): value is NotificationDecisionView {
  if (!isRecord(value)) return false;
  return (
    typeof value.question === 'string' &&
    typeof value.context === 'string' &&
    (value.recommendation === null || typeof value.recommendation === 'string') &&
    (value.recommendedOption === undefined || value.recommendedOption === null || typeof value.recommendedOption === 'string') &&
    (value.ifNothing === undefined || value.ifNothing === null || typeof value.ifNothing === 'string') &&
    (value.link === undefined || value.link === null || isNotificationDecisionLinkView(value.link)) &&
    typeof value.reservedClass === 'string' &&
    typeof value.whyNotDelegable === 'string' &&
    typeof value.discussion === 'boolean' &&
    Array.isArray(value.options) &&
    value.options.every(
      (option) =>
        isRecord(option) &&
        typeof option.id === 'string' &&
        typeof option.label === 'string' &&
        typeof option.consequence === 'string',
    )
  );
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
  /** What the card was closed with (a follow-through's result or a producer's
   * withdrawal); optional on pre-upgrade servers, strictly typed when present. */
  readonly resolutionDetail?: string | null;
  /** Optional on pre-upgrade servers; strictly typed when present. */
  readonly decision?: NotificationDecisionView | null;
  readonly decidedAt?: string | null;
  readonly decidedBy?: string | null;
  readonly decidedOption?: string | null;
  /** The owner's note with the recorded decision (FOR YOU "Add context or
   * ask"); optional on pre-upgrade servers, null when none. */
  readonly decidedNote?: string | null;
  /** GC's own code carries out the option the owner presses, so the card
   * takes no note, only a question for Gru (the server's
   * `producerFollowsDecisionThrough`); optional on pre-upgrade servers. */
  readonly carriedOutByGc?: boolean;
}

export function isNotificationView(value: unknown): value is NotificationView {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.ts === 'string' &&
    typeof value.kind === 'string' &&
    (value.severity === 'info' || value.severity === 'error') &&
    (value.routing === 'fyi' || value.routing === 'action-required' || value.routing === 'needs-owner') &&
    typeof value.title === 'string' &&
    (value.detail === null || typeof value.detail === 'string') &&
    (value.agentId === null || typeof value.agentId === 'string') &&
    (value.shownAt === null || typeof value.shownAt === 'string') &&
    (value.ackedAt === null || typeof value.ackedAt === 'string') &&
    (value.resolvedAt === null || typeof value.resolvedAt === 'string') &&
    (value.resolvedBy === null || typeof value.resolvedBy === 'string') &&
    (value.resolutionDetail === undefined || value.resolutionDetail === null || typeof value.resolutionDetail === 'string') &&
    // Owner-decision fields are optional (pre-upgrade servers) but strictly
    // typed when present: a junk decision must never render as a readable
    // question or an executable option.
    (value.decision === undefined || value.decision === null || isNotificationDecisionView(value.decision)) &&
    (value.decidedAt === undefined || value.decidedAt === null || typeof value.decidedAt === 'string') &&
    (value.decidedBy === undefined || value.decidedBy === null || typeof value.decidedBy === 'string') &&
    (value.decidedOption === undefined || value.decidedOption === null || typeof value.decidedOption === 'string') &&
    (value.decidedNote === undefined || value.decidedNote === null || typeof value.decidedNote === 'string') &&
    (value.carriedOutByGc === undefined || typeof value.carriedOutByGc === 'boolean')
  );
}

/** Deploy drift (board UX v4): the running service build vs origin/main.
 * Computed service-side (git) and shipped on the live snapshot; null
 * blocks render an honest unknown, never a guessed count. */
export interface BuildView {
  /** Git rev the running service was built from. */
  readonly buildRev: string | null;
  readonly buildCommittedAt: string | null;
  readonly originMainRev: string | null;
  readonly originMainCommittedAt: string | null;
  /** origin/main commits not reachable from the build. */
  readonly commitsBehind: number | null;
  /** Newest stable release tag on origin (null = unknown). */
  readonly latestTag: string | null;
  /** Highest stable release tag reachable from the build (null = unknown). */
  readonly buildTag: string | null;
  /** Whether origin has a newer release than the build contains (null =
   * unknown — the card never fabricates an update). */
  readonly updateAvailable: boolean | null;
  readonly checkedAt: string | null;
  /** Why the last check could not fully prove the count (null = clean). */
  readonly checkError: string | null;
}

/** Silas ops health (board UX v4, issue #163), derived from the durable
 * event stream. `lastWakeAt` is the wake START marker; `lastReconcileAt`
 * only advances on a successfully completed deterministic pass. */
export interface SilasView {
  readonly lastWakeAt: string | null;
  readonly lastTickAt: string | null;
  readonly lastReconcileAt: string | null;
  readonly lastReconcileFailedAt: string | null;
  readonly reconcileFailedNewer: boolean;
  readonly lastUsefulActionAt: string | null;
  readonly nextAction: string | null;
  readonly openTurnSince: string | null;
  readonly reconciliationsToday: number;
  readonly checkedAt: string;
}

/** Verification scheduler queue (board UX v4, from the #52 scheduler). */
export interface VerifyQueueView {
  readonly lockInUse: boolean;
  readonly activeRuns: number;
  readonly queuedRuns: number;
  readonly workerBudget: number;
  readonly workersPerRun: number;
}

/** GC's disk usage, the disk's free space, the budget and the floor
 * (#427 PR 3; server mirror of `DiskBoardView`). Byte counts; null where
 * the server could not read them yet. */
export interface DiskView {
  readonly usedBytes: number | null;
  /** Bytes of files also hard-linked from outside their walk (not in `usedBytes`). */
  readonly sharedBytes: number | null;
  readonly categories: Readonly<Record<'lanes' | 'reviews' | 'preserves' | 'probes' | 'ledger' | 'logs' | 'plans' | 'other', number>> | null;
  /** The watched disk with the least free space. */
  readonly freeBytes: number | null;
  readonly totalBytes: number | null;
  /** Each disk the floor watches (where lanes are created, and data_dir's). */
  readonly volumes: readonly DiskVolumeView[];
  /** 0 = the budget is off. */
  readonly budgetBytes: number;
  /** 0 = the floor is off. */
  readonly floorBytes: number;
  readonly reclaimMode: 'automatic' | 'proposed';
  readonly overBudget: boolean;
  readonly belowFloor: boolean;
  /** Lanes waiting at the floor. */
  readonly queuedLanes: number;
  /** Those lanes, in order, each with its honest reason. */
  readonly floorQueue: readonly DiskFloorQueueEntryView[];
  readonly computedAt: string | null;
}

/** The raid modes the server can send (mirrors `VECTOR_MODES`; the drift
 * alarm in test/board-frames.test.ts pins both lists). */
export const VECTOR_RAID_MODES = ['proposed', 'autonomous'] as const;

/** Vector's raids at a glance (#351; server mirror of `VectorBoardView`).
 * With raids off the block says only that: nothing follows decisions,
 * starts or closes a raid, so it claims no live counts. */
export type VectorView = VectorOffView | VectorOnView;

export interface VectorOffView {
  readonly enabled: false;
  readonly raidMode: (typeof VECTOR_RAID_MODES)[number];
  readonly maxRaidsPerDay: number;
}

export interface VectorOnView {
  readonly enabled: true;
  readonly raidMode: (typeof VECTOR_RAID_MODES)[number];
  /** Raids Gru picked whose FOR YOU card is open and unanswered. */
  readonly proposed: number;
  /** Launched raids waiting in Silas's raid queue. */
  readonly queued: number;
  /** Raids running now, newest start first (one per host in normal operation). */
  readonly running: readonly VectorRunningRaidView[];
  /** Repositories using their daily cap now, busiest first. */
  readonly capUse: readonly VectorCapUseView[];
  /** The per-repository cap on raids in any rolling 24 hours. */
  readonly maxRaidsPerDay: number;
  /** Every confirmed break-in so far. */
  readonly breakIns: number;
  /** Break-ins whose fix card is open and unanswered in FOR YOU. */
  readonly fixesAwaitingOwner: number;
}

/** A raid running right now (#351). */
export interface VectorRunningRaidView {
  readonly repo: string;
  readonly packageDir: string;
  /** Attacks that finished so far; the one in progress is not counted. */
  readonly roundsDone: number;
  readonly maxRounds: number;
  readonly startedAt: string;
}

/** One repository's use of its daily cap, counted as a pick is refused. */
export interface VectorCapUseView {
  readonly repo: string;
  readonly used: number;
}

/** One disk the floor watches (#427 PR 3). */
export interface DiskVolumeView {
  /** What lives on it: `lanes`, `data_dir`, or both. */
  readonly names: readonly string[];
  readonly path: string;
  readonly freeBytes: number;
  readonly totalBytes: number;
  readonly belowFloor: boolean;
}

/** One lane waiting at the disk floor (#427 PR 3). */
export interface DiskFloorQueueEntryView {
  readonly id: string;
  readonly label: string;
  readonly queuedAt: string;
  readonly reason: string;
}

/** Provider pacing gate (server mirror; board protocol parity). A capped
 * pool's honest state: the configured limit, how many turns run, and every
 * queued entry with its queue time and reason. */
export interface PacingQueueEntryView {
  readonly id: string;
  readonly kind: 'worker' | 'review';
  readonly label: string;
  readonly queuedAt: string;
  readonly reason: string;
}

export interface PacingPoolView {
  /** Configured limit; 0 = unlimited. */
  readonly limit: number;
  readonly running: number;
  readonly queued: readonly PacingQueueEntryView[];
}

export interface PacingGateView {
  readonly enabled: boolean;
  readonly worker: PacingPoolView;
  readonly review: PacingPoolView;
}

/** Self-healing session stats (board UX v4; null until a producer exists). */
export interface SelfHealView {
  readonly sessionsResumed: number;
  readonly sessionsOrphaned: number;
  readonly since: string | null;
}

/** Decision memory (issue #218): one active hold/disposition — the state
 * behind a suppressed signal, visible instead of prose-only. A UI panel
 * can follow later; the payload carries the truth today. */
export interface ActiveDecisionView {
  readonly id: string;
  readonly subject: string;
  readonly decision: string;
  readonly by: string;
  readonly recheckAt: string | null;
  readonly createdAt: string;
}

/** FOR YOU (owner approval 2026-09-28): one PR genuinely ready for the
 * owner — the SERVER-computed, evidence-bound projection (approved
 * head-bound review round + clean mergeable state + green CI at the
 * exact head). The browser never re-derives readiness. */
export interface OwnerPrView {
  /** Stable row/action id: `owner-pr:{jobId}`. */
  readonly id: string;
  readonly jobId: string;
  readonly jobTitle: string;
  readonly repo: string;
  /** https PR/MR URL — the OPEN target, never an in-app merge. */
  readonly prUrl: string;
  /** The exact head sha every piece of evidence is bound to. */
  readonly sha: string;
  /** ISO stamp of the observation the row rests on. */
  readonly checkedAt: string;
  /** The code host the readiness evidence came from (#527): a GitHub row
   * opens a PR, a GitLab row a merge request. Absent on pre-#527 servers,
   * which only ever projected GitHub rows. */
  readonly provider?: RepoProvider;
  /** PR media (docs/PR-MEDIA.md): captures bound to `sha`. Absent on
   * servers before PR media, null when the job has none. */
  readonly media?: OwnerPrMediaView | null;
  /** Where GC merges code by itself (#712), why it did not merge this head. */
  readonly autoMergeNote?: string | null;
  /** The plan whose heist it builds (#693 phase 3), as the job row names
   * it; absent for a job no plan made and on older servers. */
  readonly plan?: { readonly id: string; readonly name: string } | null;
  /** Issue #746: the frozen game test checklist, for game jobs; absent on
   * software jobs and older servers. */
  readonly testChecklist?: TestChecklistView | null;
  /** Present when no checks run on this pull request, so the row rests on
   * that observed fact instead of green checks: whether GC's full test run
   * passed at the head or nothing was run, and when the proof lapses.
   * Absent on rows whose checks passed and on older servers. */
  readonly noChecks?: OwnerPrNoChecksView | null;
}

/** What a ready row with no checks rests on. */
export interface OwnerPrNoChecksView {
  readonly testRun: 'passed' | 'not-run';
  readonly validUntil: string;
}

/** One capture on the FOR YOU card; its bytes come from
 * `GET /api/media/<id>` (authenticated, so the board fetches them). */
export interface OwnerPrMediaItemView {
  readonly id: string;
  readonly kind: 'image' | 'video';
  readonly mediaType: string;
  readonly role: 'after' | 'before';
  readonly caption: string;
  readonly bytes: number;
  /** `gc` when GC's camera filmed it from the minion's shot list; absent on
   * servers before the camera (every capture was the minion's). */
  readonly capturedBy?: 'minion' | 'gc';
}

/** Whether the head owes media and where GC's camera stands (docs/PR-MEDIA.md,
 * "When media is owed"). */
export interface OwnerPrMediaCoverageView {
  readonly state: 'owed' | 'skipped' | 'covered' | 'not-owed' | 'unknown';
  readonly touched: number;
  readonly paths: readonly string[];
  readonly skip: string | null;
  readonly camera: 'pending' | 'filming' | 'filmed' | 'failed' | 'unconfigured' | null;
  readonly detail: string | null;
}

export interface OwnerPrMediaView {
  readonly headSha: string;
  readonly items: readonly OwnerPrMediaItemView[];
  /** Captures of earlier heads: superseded, never shown as current. */
  readonly superseded: number;
  /** Where the current captures stand on the PR/MR description; null when
   * none is bound to the current head. */
  readonly publication: {
    readonly state: 'published' | 'pending' | 'failed' | 'off';
    readonly at: string | null;
    readonly detail: string | null;
  } | null;
  /** Absent on servers before the camera; null when none was recorded. */
  readonly coverage?: OwnerPrMediaCoverageView | null;
}

const MEDIA_ID_RE = /^m-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MEDIA_TYPES: readonly string[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/webm', 'video/mp4'];

function isOwnerPrMediaItem(value: unknown): value is OwnerPrMediaItemView {
  return (
    isRecord(value) &&
    typeof value.id === 'string' && MEDIA_ID_RE.test(value.id) &&
    (value.kind === 'image' || value.kind === 'video') &&
    typeof value.mediaType === 'string' && MEDIA_TYPES.includes(value.mediaType) &&
    (value.mediaType.startsWith('video/') ? value.kind === 'video' : value.kind === 'image') &&
    (value.role === 'after' || value.role === 'before') &&
    typeof value.caption === 'string' && value.caption !== '' &&
    typeof value.bytes === 'number' && Number.isSafeInteger(value.bytes) && value.bytes > 0 &&
    (value.capturedBy === undefined || value.capturedBy === 'minion' || value.capturedBy === 'gc')
  );
}

const COVERAGE_STATES: readonly unknown[] = ['owed', 'skipped', 'covered', 'not-owed', 'unknown'];
const CAMERA_STATES: readonly unknown[] = ['pending', 'filming', 'filmed', 'failed', 'unconfigured'];

function isOwnerPrMediaCoverage(value: unknown): value is OwnerPrMediaCoverageView {
  return (
    isRecord(value) &&
    COVERAGE_STATES.includes(value.state) &&
    typeof value.touched === 'number' && Number.isSafeInteger(value.touched) && value.touched >= 0 &&
    Array.isArray(value.paths) && value.paths.every((path) => typeof path === 'string') &&
    value.paths.length <= value.touched &&
    (value.skip === null || typeof value.skip === 'string') &&
    (value.camera === null || CAMERA_STATES.includes(value.camera)) &&
    (value.detail === null || typeof value.detail === 'string')
  );
}

/** Strict when present: a malformed media block fails the row's snapshot
 * rather than rendering a guessed capture or a stale one as current. */
function isOwnerPrMediaView(value: unknown, rowSha: string): value is OwnerPrMediaView {
  if (!isRecord(value)) return false;
  if (value.headSha !== rowSha) return false;
  if (!Array.isArray(value.items) || !value.items.every(isOwnerPrMediaItem)) return false;
  if (typeof value.superseded !== 'number' || !Number.isSafeInteger(value.superseded) || value.superseded < 0) return false;
  if (!(value.coverage === undefined || value.coverage === null || isOwnerPrMediaCoverage(value.coverage))) return false;
  const publication = value.publication;
  if (publication === null) return value.items.length === 0;
  return (
    value.items.length > 0 &&
    isRecord(publication) &&
    (publication.state === 'published' || publication.state === 'pending' || publication.state === 'failed' || publication.state === 'off') &&
    (publication.at === null || typeof publication.at === 'string') &&
    (publication.detail === null || typeof publication.detail === 'string')
  );
}

/** The For You notification kind for a Book of Lessons proposal (owner
 * decision 2026-10-07): nothing is written until the owner accepts. */
export const LESSONS_PROPOSAL_KIND = 'lessons.proposal';

/** The slug of a chapter's archive record — the journal handles of lessons
 * the cap dropped (mirrors ARCHIVED_LESSON_SLUG in src/lessons/types.ts). */
export const ARCHIVED_LESSON_SLUG = 'archived-provenance';

/** The marker the chapter cap appends to a lesson body it shortened
 * (mirrors TRIM_MARKER in src/lessons/bible.ts). */
export const LESSON_TRIM_MARKER = ' … [trimmed to fit the chapter cap]';

/** One lesson as the owner reviews it (previous* null = new lesson). */
export interface LessonChangeView {
  readonly slug: string;
  readonly body: string;
  readonly recurred: number;
  readonly tags: readonly string[];
  readonly previousBody: string | null;
  readonly previousRecurred: number | null;
  readonly previousTags: readonly string[] | null;
  /** The lesson writer added or changed it (a change the owner may keep or
   * drop); false when only the chapter cap touched it. Absent from a server
   * that predates Keep / Drop. */
  readonly byWriter?: boolean;
  /** The whole text when the chapter cap cut the lesson (null when not cut);
   * absent from a server that predates it. */
  readonly fullBody?: string | null;
}

/** A lesson the proposal removes, with the text and tags that disappear:
 * `cap` — an existing lesson dropped to fit; `retired` — its chapter is
 * retired; `discarded` — an incoming lesson the cap left out. */
export interface RemovedLessonView {
  readonly slug: string;
  readonly body: string;
  readonly recurred: number;
  readonly tags: readonly string[];
  readonly reason: 'cap' | 'retired' | 'discarded';
}

export interface LessonChapterChangeView {
  readonly slug: string;
  /** Title before (null = new chapter) and after. */
  readonly title: { readonly before: string | null; readonly after: string };
  readonly retired: boolean;
  readonly summary: { readonly before: string | null; readonly after: string };
  readonly tags: { readonly before: readonly string[]; readonly after: readonly string[] };
  readonly added: readonly LessonChangeView[];
  readonly changed: readonly LessonChangeView[];
  readonly removed: readonly RemovedLessonView[];
  readonly provenanceTrimmed: number;
  readonly bodiesTrimmed: number;
}

/** An INDEX.md entry the proposal changes (including untouched chapters'). */
export interface LessonIndexChangeView {
  readonly slug: string;
  readonly before: { readonly summary: string; readonly tags: readonly string[] } | null;
  readonly after: { readonly summary: string; readonly tags: readonly string[] } | null;
}

/** POST …/accept|reject: the recorded outcome. `incomplete` (HTTP 202)
 * means the decision IS recorded but finishing it hit a problem. */
export interface LessonProposalDecisionView {
  readonly id: string;
  readonly decision: 'accepted' | 'rejected' | 'withdrawn';
  readonly incomplete?: boolean;
  readonly detail?: string;
}

/** GET /api/lessons/proposal — the pending proposal's review payload. */
export interface LessonProposalView {
  readonly id: string;
  readonly createdAt: string;
  readonly notificationId: string;
  readonly entries: number;
  readonly throughSeq: number;
  readonly chapters: readonly LessonChapterChangeView[];
  readonly index: readonly LessonIndexChangeView[];
  /** Gru's one-sentence summary of the update (owner pick 2026-11-26);
   * absent from a pre-summary server, null when none was written. */
  readonly overview?: string | null;
  /** The changes the owner may drop with Keep / Drop, named by the server
   * (`<chapter>/<lesson>`, or `<chapter>` for a retirement). Absent from a
   * server that cannot take kept choices: then nothing is offered. */
  readonly choices?: readonly string[];
  /** A decision recorded but not yet finished: only the same one finishes
   * it — for "Save my choices", with the same dropped changes. */
  readonly decision: { readonly kind: 'accepted' | 'rejected'; readonly at: string; readonly dropped?: readonly string[] } | null;
  /** Why that recorded decision is blocked (the conflict notice explains). */
  readonly recovery: { readonly conflict: string; readonly at: string } | null;
}

/** Durable pipeline queue (owner approvals j-239/j-1064): one active
 * entry as the SERVER evaluated it — waiting/ready/admitting/failed
 * with the exact wait reason. Admitted/cancelled entries are excluded
 * server-side (admitted work lives in the normal job lifecycle). The
 * browser never re-derives eligibility. */
export interface PipelineEntryView {
  readonly id: string;
  readonly repo: string;
  readonly title: string;
  readonly priority: number;
  readonly enqueueSeq: number;
  readonly state: 'waiting' | 'ready' | 'admitting' | 'failed';
  /** Why it waits, with ids (what Gru reads). */
  readonly reason: string | null;
  /** The same in the owner's words, the heist it waits on by its title:
   * what the board shows. Absent on older servers (the board shows
   * `reason`). */
  readonly words?: string | null;
  readonly queuedAt: string;
}

export interface PipelineView {
  readonly entries: readonly PipelineEntryView[];
  /** All active entries — full count, never the preview window. */
  readonly pending: number;
}

/** Crew-rail Break Room: today's Book of Lessons entry and the GIPHY
 * beta key for the client-side daily minion GIF. Null on a server where
 * lessons are off and absent on pre-upgrade servers (the card hides). */
export interface BreakRoomLessonView {
  readonly chapter: string;
  readonly chapterTitle: string;
  readonly slug: string;
  readonly text: string;
}

/** The card's line for the day's lesson (src/lessons/daily-card.ts): one
 * sentence of plain wisdom, written for the lesson in Gru's voice (`gru`)
 * or GC's own words for its mood (`code`), and the GIF moods the browser
 * searches in order ("minions <mood>", then plain "minions"). */
export interface BreakRoomCardView {
  readonly adage: string;
  readonly source: 'gru' | 'code';
  readonly gif: readonly string[];
}

export interface BreakRoomView {
  /** UTC day (`YYYY-MM-DD`) the lesson was selected for. */
  readonly date: string;
  readonly lesson: BreakRoomLessonView | null;
  /** GIPHY beta key for the browser's client-side call; null when unset. */
  readonly giphyApiKey: string | null;
  /** Absent on servers from before the daily card; null without a lesson
   * (or when a malformed card was dropped). The card then shows the
   * lesson's title. */
  readonly card?: BreakRoomCardView | null;
}

/** Managed repository overview (owner-approved compact rows A): one
 * row per configured managed repository. Server-computed and additive —
 * absent/null on pre-upgrade servers and until the tracker's first
 * refresh pass, in which case the board hides the section entirely.
 * Counts are repo-wide exact totals (issues excluding PRs/MRs); the run
 * is the newest Actions run or GitLab pipeline on the repository's
 * discovered default branch, never deployment health. */
export const REPO_OVERVIEW_RUN_STATES = [
  'passed',
  'failed',
  'timed-out',
  'startup-failure',
  'action-required',
  'cancelled',
  'skipped',
  'neutral',
  'stale-run',
  'running',
  'queued',
  'no-workflow',
  'never-run',
  'no-branch',
  'unavailable',
  'unknown',
] as const;

export type RepoOverviewRunState = (typeof REPO_OVERVIEW_RUN_STATES)[number];

export const REPO_OVERVIEW_FRESHNESS = ['unchecked', 'fresh', 'stale', 'unavailable'] as const;

export type RepoOverviewFreshness = (typeof REPO_OVERVIEW_FRESHNESS)[number];

/** The code host a linked row is observed through; the row's wording
 * (PRs/Actions vs MRs/pipelines) follows it. */
export const REPO_PROVIDERS = ['github', 'gitlab'] as const;

export type RepoProvider = (typeof REPO_PROVIDERS)[number];

/** One observed run. `status`/`conclusion` are raw provider strings
 * (untrusted display text); `url` is https on the repository host only. */
export interface RepoOverviewRunView {
  readonly state: RepoOverviewRunState;
  readonly status: string | null;
  readonly conclusion: string | null;
  readonly workflow: string | null;
  readonly branch: string | null;
  readonly runNumber: number | null;
  readonly url: string | null;
  /** Actual provider creation time (the newest-run selection key). */
  readonly runCreatedAt: string | null;
  /** Actual attempt start; null while queued. Distinct from creation. */
  readonly runStartedAt: string | null;
  readonly runUpdatedAt: string | null;
}

export interface RepoOverviewRowView {
  /** Stable registry identity (repository directory name). */
  readonly key: string;
  readonly displayName: string;
  readonly linked: boolean;
  /** The code host the row is observed through (null when not linked). */
  readonly provider: RepoProvider | null;
  /** The code host the identity was read from (null when not linked). */
  readonly host: string | null;
  readonly link: string | null;
  readonly linkReason: string | null;
  readonly fullName: string | null;
  /** Exact repo-wide open pull-request count (null = not proven). */
  readonly openPrs: number | null;
  /** Exact open-issue count EXCLUDING pull requests (null = not proven). */
  readonly openIssues: number | null;
  readonly run: RepoOverviewRunView | null;
  readonly freshness: RepoOverviewFreshness;
  /** Last successful complete observation (ISO); null = none yet. */
  readonly checkedAt: string | null;
  /** Last observation attempt (ISO); null = never attempted. */
  readonly lastAttemptAt: string | null;
  /** Last failed attempt detail; null = clean. */
  readonly error: string | null;
  /** Whether GC merges code by itself here (#712). */
  readonly merge?: RepoMergeView | null;
}

/** A repository's automatic merging, as its row shows it (#712). */
export interface RepoMergeView {
  readonly state: 'reviewed' | 'stopped';
  readonly label: string;
  readonly detail: string;
}

function isRepoMergeView(value: unknown): value is RepoMergeView {
  return isRecord(value) && (value.state === 'reviewed' || value.state === 'stopped') &&
    typeof value.label === 'string' && hasVisibleCharacters(value.label) && typeof value.detail === 'string' && hasVisibleCharacters(value.detail);
}

export interface RepoOverviewView {
  readonly rows: readonly RepoOverviewRowView[];
}

/** The effective enforcement the server can send: 1→advisory, 2→high,
 * 3/auto→high+medium. */
export const BRIEFING_REVIEW_STAGE_NAMES = ['advisory', 'high', 'high+medium'] as const;

export type BriefingReviewStageName = (typeof BRIEFING_REVIEW_STAGE_NAMES)[number];

/** Nefario's live passes (GH-505; server mirror of `BriefingReviewBoardView`).
 * `stage` is the effective enforcement: 1→advisory, 2→high, 3/auto→high+medium.
 * A disabled install sends this block with zeros. */
export interface BriefingReviewView {
  /** Reviews whose newest armed generation has no decisive verdict. */
  readonly armed: number;
  /** The round of the newest live review; null when nothing is live. */
  readonly round: number | null;
  readonly tier: 'low' | 'medium' | 'high' | null;
  readonly verdictsToday: number;
  readonly caught: number;
  readonly refusalsToday: number;
  readonly stage: BriefingReviewStageName;
}

/** The two shapes a Blueprint document has (src/plans/blueprint-doc.ts). */
export const PLAN_SHAPES = ['drafting', 'agreed'] as const;
export type PlanShapeName = (typeof PLAN_SHAPES)[number];

/** One open conflict card of a plan (#693 phase 6): FOR YOU links to it and
 * the Plan page shows the card. */
export interface PlanConflictBoardView {
  readonly key: string;
  readonly part: string;
  readonly label: string;
  readonly askedAt: string;
}

/** One plan on the PLANS band (#693 phase 2; server mirror of
 * `PlanBoardView` in src/board/engine.ts). Archived plans are never sent. */
export interface PlanBoardView {
  readonly id: string;
  /** As stored: any text the ledger reads back, which may show nothing
   * (a row from before plan names needed a visible character); the board
   * draws such a name readably (`planDisplayName`). */
  readonly name: string;
  /** The current Blueprint's revision; 0 until Margo draws the first one. */
  readonly blueprintRevision: number;
  /** Null while there is no Blueprint, and for a phase-1 Markdown one. */
  readonly shape: PlanShapeName | null;
  /** Cards waiting for the owner, parked ones included, outside conflict
   * cards (#693 phase 6: each conflict card has its own FOR YOU row). */
  readonly openQuestions: number;
  /** When the card that has waited longest was asked; null when none waits. */
  readonly oldestWaitingAt: string | null;
  readonly updatedAt: string;
  /** Its build in a few numbers (#693 phase 3): null while the newest
   * Blueprint has no build plan; absent from a server older than the
   * build status. */
  readonly build?: BuildSummary | null;
  /** Open conflict cards, in asking order; absent when none (or from an
   * older server that does not send them). */
  readonly conflicts?: readonly PlanConflictBoardView[];
  /** The change a conflict answer just wrote into the newest version, when
   * it has something to approve (#693 phase 6): FOR YOU names it. */
  readonly conflictChange?: { readonly revision: number; readonly key: string; readonly heistKey: string; readonly heistTitle: string };
  /** Why GC could not create the repository of a plan that has none (its
   * newest try): one line, for a FOR YOU row that opens the plan. Absent
   * from a server from before GC created repositories. */
  readonly repoFailure?: { readonly name: string; readonly words: string; readonly failedAt: string } | null;
  /** True only for a plan in an explicit game-dev repository. */
  readonly gameDev?: true;
  /** The waiting decision board's summary (#745), metadata only: one per
   * plan, absent when none waits (and from a server older than boards). */
  readonly boards?: readonly PlanBoardSummary[];
}

export interface BoardSnapshot {
  /** Absent means unavailable: eligibility must never be guessed by the browser. */
  readonly mailbox?: MailboxView | null;
  readonly repos: readonly { readonly name: string; readonly jobs: readonly JobView[] }[];
  readonly agents: readonly AgentView[];
  readonly notifications: readonly NotificationView[];
  /** NEEDS GRU: LIVE machine-attention rows awaiting a disposition
   * (terminal-bound rows are closed receipts and are not counted here). */
  readonly unackedActionRequired: number;
  /** FOR YOU: needs-owner rows awaiting a human ack (the bell class). */
  readonly unackedNeedsOwner: number;
  /** Autonomous Gru wakes fired by the policy (`gru.wake` events). */
  readonly wakes: {
    readonly count: number;
    readonly lastAt: string | null;
    /** Issue #219: avoidance counts with reasons; absent on pre-upgrade
     * servers (validator tolerates). `truncated` = the server tally hit
     * its scan cap (counts are a lower bound). */
    readonly deferred?: {
      readonly count: number;
      readonly reasons: Readonly<Record<string, number>>;
      readonly truncated?: boolean;
    } | null;
  };
  /** Absent on pre-v4 servers (validator tolerates; consumers render n/a). */
  readonly build?: BuildView | null;
  readonly silas?: SilasView | null;
  readonly verify?: VerifyQueueView | null;
  /** #427 PR 3: absent on older servers and null when unwired (the strip
   * then shows no disk pair); a present block is validated strictly. */
  readonly disk?: DiskView | null;
  /** #351: absent on older servers (the board then shows no raids card);
   * a present block is validated strictly. */
  readonly vector?: VectorView | null;
  /** GH-505: absent on older servers (no Nefario card), null when the server
   * could not read it (a dashed `unavailable` card). A present block is
   * validated strictly. */
  readonly briefingReview?: BriefingReviewView | null;
  /** Provider pacing gate (server mirror; absent on pre-pacing servers). */
  readonly pacing?: PacingGateView | null;
  /** Durable pipeline queue; absent on pre-upgrade servers (tolerated). */
  readonly pipeline?: PipelineView | null;
  readonly selfHeal?: SelfHealView | null;
  /** Decision memory (issue #218): active holds/dispositions; absent on
  * pre-upgrade servers (validator tolerates). */
  readonly activeDecisions?: readonly ActiveDecisionView[] | null;
  /** Truthful total of active decisions — the snapshot's activeDecisions
  * is a bounded newest-first window, so the count exposes overflow. */
  readonly activeDecisionCount?: number | null;
  /** FOR YOU PR rows (owner approval 2026-09-28); absent on pre-upgrade
  * servers (validator tolerates; the band renders ack rows only). */
  readonly ownerPrs?: readonly OwnerPrView[] | null;
  /** Managed repository overview (owner-approved compact rows A); absent
  * on pre-upgrade servers and null until the tracker's first refresh
  * pass (the board then hides the section rather than claiming an empty
  * registry). A present block is validated strictly below. */
  readonly repoOverview?: RepoOverviewView | null;
  /** Crew-rail Break Room (Book of Lessons + GIPHY): absent on older
   * servers and null when lessons are off. Validated strictly below. */
  readonly breakRoom?: BreakRoomView | null;
  /** Issue #161: tracker-wide child counters; absent on pre-upgrade
  * servers (the strip then renders no child numbers). */
  readonly children?: ChildWorkerCounts | null;
  /** The PLANS band and FOR YOU's plan rows (#693 phase 2). Absent on a
  * server from before the band (no band, no plan rows); null when the
  * server could not read the plans (the band says so, never "no plans");
  * a present list is validated strictly below — a malformed one refuses
  * the snapshot, as any malformed block does. */
  readonly plans?: readonly PlanBoardView[] | null;
}

export interface TranscriptInfo {
  readonly file: string;
  readonly role: string;
  readonly sizeBytes: number;
  readonly modifiedAt: string;
  readonly agentId: string | null;
  readonly agentLabel: string | null;
}

export interface TranscriptEntry {
  readonly index: number;
  readonly ts: number | null;
  readonly kind: 'user' | 'assistant' | 'tool_result' | 'system' | 'other';
  readonly role: string | null;
  readonly text: string;
  readonly thinking: string | null;
  readonly toolName: string | null;
  readonly isError: boolean;
}

export interface TranscriptPage {
  readonly file: string;
  readonly total: number;
  readonly entries: readonly TranscriptEntry[];
  readonly nextCursor: number | null;
  readonly skippedTornLines: number;
}

export interface TranscriptMatch {
  readonly index: number;
  readonly kind: TranscriptEntry['kind'];
  readonly snippet: string;
}

export interface TranscriptSearchResult {
  readonly file: string;
  readonly query: string;
  readonly matches: readonly TranscriptMatch[];
  readonly scanned: number;
  /** Total entries in the file — scanned < total discloses truncation. */
  readonly total: number;
}

export interface BoardAuthOkFrame {
  readonly type: 'auth_ok';
}

/** Application-level keepalive: the server proves liveness while the board
 * is otherwise quiet; the client refreshes its stale clock on ANY frame.
 * No sequence or snapshot semantics — a dropped ping is simply retried by
 * the next one. */
export interface BoardPingFrame {
  readonly type: 'ping';
}

export interface BoardSnapshotFrame {
  readonly type: 'board';
  readonly snapshot: BoardSnapshot;
}

export interface BoardErrorFrame {
  readonly type: 'error';
  readonly message: string;
  readonly fatal: boolean;
}

export type BoardServerFrame = BoardAuthOkFrame | BoardPingFrame | BoardSnapshotFrame | BoardErrorFrame;

/** Parse + validate one inbound server frame; null when malformed. */
export function parseBoardServerFrame(raw: unknown): BoardServerFrame | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const frame = raw as Record<string, unknown>;
  if (frame.type === 'auth_ok') return { type: 'auth_ok' };
  if (frame.type === 'ping') return { type: 'ping' };
  if (frame.type === 'error' && typeof frame.message === 'string' && typeof frame.fatal === 'boolean') {
    return { type: 'error', message: frame.message, fatal: frame.fatal };
  }
  if (frame.type === 'board') {
    const snapshot = withoutMalformedBreakRoom(frame.snapshot);
    if (isValidSnapshot(snapshot)) return { type: 'board', snapshot };
  }
  return null;
}

// The ledger's visibility rule (web/src/lib/visible-text.ts): a server
// that somehow persisted an invisible-only job display name is rejected
// here instead of rendering an empty card. (The ledger's 100-code-unit
// length ceiling is not mirrored; the rail shortens for display anyway.)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

const SUPERVISION_STATES = ['watching', 'restarting', 'stopped'] as const;

/** Issue #171 runtime membership classes: an unknown value is a server
 * bug, never a silently tolerated value. */
const RUNTIME_CLASSES = ['current', 'historical', 'unverified'] as const;

/** Issue #161: honest parentage categories (null = genuinely unknown). */
const PARENTAGES = ['top-level', 'child'] as const;

function isParentage(value: unknown): value is (typeof PARENTAGES)[number] {
  return typeof value === 'string' && (PARENTAGES as readonly string[]).includes(value);
}

/** Issue #161: a present child counter block is typed strictly — a
 * malformed count must never render as a number the server did not
 * prove. */
function isChildCounts(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (['queued', 'active', 'finished', 'lifetimeCreations'] as const).every(
    (key) => typeof value[key] === 'number' && Number.isSafeInteger(value[key]) && (value[key] as number) >= 0,
  );
}

/** Issue #161: a present child view must at least carry a real identity
 * and lifecycle state; the rest of the projection is renderable. */
function isChildView(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.parentAgentId === 'string' &&
    typeof value.jobId === 'string' &&
    typeof value.purpose === 'string' &&
    (value.authority === 'read-only' || value.authority === 'writer') &&
    (['queued', 'admitted', 'active', 'done', 'error', 'cancelled'] as readonly unknown[]).includes(value.state)
  );
}

function isRuntimeClass(value: unknown): value is (typeof RUNTIME_CLASSES)[number] {
  return typeof value === 'string' && (RUNTIME_CLASSES as readonly string[]).includes(value);
}

/** Issue #171: the known agent display states. An unknown `status` is a
 * server bug, never a silently tolerated value (mirrors the supervision
 * state validation rule). */
const AGENT_STATE_NAMES = ['spawning', 'idle', 'streaming', 'error', 'disposed'] as const;

function isAgentStateName(value: unknown): value is (typeof AGENT_STATE_NAMES)[number] {
  return typeof value === 'string' && (AGENT_STATE_NAMES as readonly string[]).includes(value);
}

/** The E7 supervision block's known states: an unknown state is a server
 * bug, never a silently tolerated value. */
function isSupervisionState(value: unknown): value is (typeof SUPERVISION_STATES)[number] {
  return typeof value === 'string' && (SUPERVISION_STATES as readonly string[]).includes(value);
}

/** A restart count must be a finite non-negative number. A malformed value
 * must not reach the chip/stop predicate as a false-live read (tracked-
 * review A9). */
function isRestartCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Parse one OUTBOUND client frame (the auth frame clients send); null on
 * anything malformed. Lives here so server and web share the same rules
 * (parity-tested in test/board-frames.test.ts). */
export function parseBoardClientFrame(raw: unknown): { type: 'auth'; token: string } | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const frame = raw as Record<string, unknown>;
  // Shape-level only: an empty-string token PARSES here and fails token
  // MATCHING on the server.
  if (frame.type !== 'auth' || typeof frame.token !== 'string') return null;
  return { type: 'auth', token: frame.token };
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function nstr(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function isCount(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

function isStringList(value: unknown): boolean {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isLessonChange(value: unknown, added: boolean): boolean {
  return isRecord(value) &&
    typeof value.slug === 'string' &&
    typeof value.body === 'string' &&
    isCount(value.recurred) &&
    isStringList(value.tags) &&
    (value.byWriter === undefined || typeof value.byWriter === 'boolean') &&
    (value.fullBody === undefined || value.fullBody === null || typeof value.fullBody === 'string') &&
    (added
      ? value.previousBody === null && value.previousRecurred === null && value.previousTags === null
      : typeof value.previousBody === 'string' && isCount(value.previousRecurred) && isStringList(value.previousTags));
}

function isRemovedLesson(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.slug === 'string' &&
    typeof value.body === 'string' &&
    isCount(value.recurred) &&
    isStringList(value.tags) &&
    (value.reason === 'cap' || value.reason === 'retired' || value.reason === 'discarded');
}

/** POST /api/lessons/proposal/:id/(accept|reject) — 200 finished, or 202
 * recorded-but-incomplete with the reason. */
export function isValidLessonProposalDecision(value: unknown): value is LessonProposalDecisionView {
  return isRecord(value) &&
    typeof value.id === 'string' && value.id !== '' &&
    (value.decision === 'accepted' || value.decision === 'rejected' || value.decision === 'withdrawn') &&
    (value.incomplete === undefined || typeof value.incomplete === 'boolean') &&
    (value.detail === undefined || typeof value.detail === 'string');
}

export function isValidLessonProposal(value: unknown): value is LessonProposalView {
  return isRecord(value) &&
    typeof value.id === 'string' && value.id !== '' &&
    typeof value.createdAt === 'string' &&
    typeof value.notificationId === 'string' &&
    isCount(value.entries) &&
    isCount(value.throughSeq) &&
    (value.overview === undefined || value.overview === null || typeof value.overview === 'string') &&
    (value.choices === undefined || isStringList(value.choices)) &&
    (value.decision === null ||
      (isRecord(value.decision) &&
        (value.decision.kind === 'accepted' || value.decision.kind === 'rejected') &&
        typeof value.decision.at === 'string' &&
        (value.decision.dropped === undefined || isStringList(value.decision.dropped)))) &&
    (value.recovery === null ||
      (isRecord(value.recovery) && typeof value.recovery.conflict === 'string' && typeof value.recovery.at === 'string')) &&
    Array.isArray(value.chapters) &&
    value.chapters.every((chapter: unknown) =>
      isRecord(chapter) &&
      typeof chapter.slug === 'string' &&
      isRecord(chapter.title) &&
      (chapter.title.before === null || typeof chapter.title.before === 'string') &&
      typeof chapter.title.after === 'string' &&
      typeof chapter.retired === 'boolean' &&
      isRecord(chapter.summary) &&
      (chapter.summary.before === null || typeof chapter.summary.before === 'string') &&
      typeof chapter.summary.after === 'string' &&
      isRecord(chapter.tags) && isStringList(chapter.tags.before) && isStringList(chapter.tags.after) &&
      Array.isArray(chapter.added) && chapter.added.every((lesson: unknown) => isLessonChange(lesson, true)) &&
      Array.isArray(chapter.changed) && chapter.changed.every((lesson: unknown) => isLessonChange(lesson, false)) &&
      Array.isArray(chapter.removed) && chapter.removed.every(isRemovedLesson) &&
      isCount(chapter.provenanceTrimmed) &&
      isCount(chapter.bodiesTrimmed)) &&
    Array.isArray(value.index) &&
    value.index.every((entry: unknown) =>
      isRecord(entry) &&
      typeof entry.slug === 'string' &&
      (entry.before === null || isIndexEntry(entry.before)) &&
      (entry.after === null || isIndexEntry(entry.after)) &&
      (entry.before !== null || entry.after !== null));
}

function isIndexEntry(value: unknown): boolean {
  return isRecord(value) && typeof value.summary === 'string' && isStringList(value.tags);
}

function isLensAttempt(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.lens === 'string' &&
    typeof value.attempts === 'number' &&
    Number.isSafeInteger(value.attempts) &&
    value.attempts >= 0
  );
}

function isLane(value: unknown): boolean {
  return (
    isRecord(value) &&
    (value.branch === null || typeof value.branch === 'string') &&
    typeof value.sha === 'string' &&
    typeof value.status === 'string' &&
    typeof value.createdAt === 'string'
  );
}

function isPrState(value: unknown): value is JobPrState {
  return value === 'open' || value === 'conflicting' || value === 'merged';
}

/** Tolerant null checks for the v4 optional blocks: absent/null passes
 * (pre-v4 servers), a present block must match its full shape. */
function isBuildView(value: unknown): value is BuildView {
  return (
    isRecord(value) &&
    (value.buildRev === null || typeof value.buildRev === 'string') &&
    (value.buildCommittedAt === null || typeof value.buildCommittedAt === 'string') &&
    (value.originMainRev === null || typeof value.originMainRev === 'string') &&
    (value.originMainCommittedAt === null || typeof value.originMainCommittedAt === 'string') &&
    (value.commitsBehind === null ||
      (typeof value.commitsBehind === 'number' && Number.isSafeInteger(value.commitsBehind) && value.commitsBehind >= 0)) &&
    // The tag fields are absent from a pre-change server's frames. A roll
    // builds the new web bundle while the OLD process still serves, so a
    // reload can see the old snapshot shape; accept absence, reject junk.
    (value.latestTag === undefined || value.latestTag === null || typeof value.latestTag === 'string') &&
    (value.buildTag === undefined || value.buildTag === null || typeof value.buildTag === 'string') &&
    (value.updateAvailable === undefined || value.updateAvailable === null || typeof value.updateAvailable === 'boolean') &&
    // An "update available" with no named release is self-contradictory;
    // the card would silently demote it to the count branch.
    !(value.updateAvailable === true && (value.latestTag === undefined || value.latestTag === null)) &&
    (value.checkedAt === null || typeof value.checkedAt === 'string') &&
    (value.checkError === null || typeof value.checkError === 'string')
  );
}

function isSilasView(value: unknown): value is SilasView {
  return (
    isRecord(value) &&
    (value.lastWakeAt === null || typeof value.lastWakeAt === 'string') &&
    (value.lastTickAt === null || typeof value.lastTickAt === 'string') &&
    (value.lastReconcileAt === null || typeof value.lastReconcileAt === 'string') &&
    (value.lastReconcileFailedAt === null || typeof value.lastReconcileFailedAt === 'string') &&
    typeof value.reconcileFailedNewer === 'boolean' &&
    (value.lastUsefulActionAt === null || typeof value.lastUsefulActionAt === 'string') &&
    (value.nextAction === null || typeof value.nextAction === 'string') &&
    (value.openTurnSince === null || typeof value.openTurnSince === 'string') &&
    typeof value.reconciliationsToday === 'number' &&
    Number.isSafeInteger(value.reconciliationsToday) &&
    value.reconciliationsToday >= 0 &&
    typeof value.checkedAt === 'string'
  );
}

function isVerifyQueueView(value: unknown): value is VerifyQueueView {
  return (
    isRecord(value) &&
    typeof value.lockInUse === 'boolean' &&
    (typeof value.activeRuns === 'number' && Number.isSafeInteger(value.activeRuns) && value.activeRuns >= 0) &&
    (typeof value.queuedRuns === 'number' && Number.isSafeInteger(value.queuedRuns) && value.queuedRuns >= 0) &&
    (typeof value.workerBudget === 'number' && Number.isSafeInteger(value.workerBudget) && value.workerBudget >= 0) &&
    (typeof value.workersPerRun === 'number' && Number.isSafeInteger(value.workersPerRun) && value.workersPerRun >= 0)
  );
}

const DISK_CATEGORY_KEYS = ['lanes', 'reviews', 'preserves', 'probes', 'ledger', 'logs', 'plans', 'other'] as const;

function isByteCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isDiskVolumeView(value: unknown): value is DiskVolumeView {
  return (
    isRecord(value) &&
    Array.isArray(value.names) &&
    value.names.every((name) => typeof name === 'string') &&
    typeof value.path === 'string' &&
    isByteCount(value.freeBytes) &&
    isByteCount(value.totalBytes) &&
    typeof value.belowFloor === 'boolean'
  );
}

function isDiskFloorQueueEntryView(value: unknown): value is DiskFloorQueueEntryView {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.label === 'string' &&
    typeof value.queuedAt === 'string' &&
    typeof value.reason === 'string'
  );
}

function isDiskView(value: unknown): value is DiskView {
  if (!isRecord(value)) return false;
  const categories = value.categories;
  return (
    (value.usedBytes === null || isByteCount(value.usedBytes)) &&
    (value.sharedBytes === null || isByteCount(value.sharedBytes)) &&
    (categories === null || (isRecord(categories) && DISK_CATEGORY_KEYS.every((key) => isByteCount(categories[key])))) &&
    (value.freeBytes === null || isByteCount(value.freeBytes)) &&
    (value.totalBytes === null || isByteCount(value.totalBytes)) &&
    Array.isArray(value.volumes) &&
    value.volumes.every(isDiskVolumeView) &&
    isByteCount(value.budgetBytes) &&
    isByteCount(value.floorBytes) &&
    (value.reclaimMode === 'automatic' || value.reclaimMode === 'proposed') &&
    typeof value.overBudget === 'boolean' &&
    typeof value.belowFloor === 'boolean' &&
    isByteCount(value.queuedLanes) &&
    Array.isArray(value.floorQueue) &&
    value.floorQueue.every(isDiskFloorQueueEntryView) &&
    (value.computedAt === null || typeof value.computedAt === 'string')
  );
}

function isVectorRunningRaidView(value: unknown): value is VectorRunningRaidView {
  return (
    isRecord(value) &&
    typeof value.repo === 'string' &&
    typeof value.packageDir === 'string' &&
    isCount(value.roundsDone) &&
    isCount(value.maxRounds) &&
    typeof value.startedAt === 'string'
  );
}

function isVectorCapUseView(value: unknown): value is VectorCapUseView {
  return isRecord(value) && typeof value.repo === 'string' && isCount(value.used);
}

function isVectorView(value: unknown): value is VectorView {
  if (!isRecord(value) || !(VECTOR_RAID_MODES as readonly unknown[]).includes(value.raidMode) || !isCount(value.maxRaidsPerDay)) return false;
  if (value.enabled === false) return true;
  return (
    value.enabled === true &&
    isCount(value.proposed) &&
    isCount(value.queued) &&
    Array.isArray(value.running) &&
    value.running.every(isVectorRunningRaidView) &&
    Array.isArray(value.capUse) &&
    value.capUse.every(isVectorCapUseView) &&
    isCount(value.breakIns) &&
    isCount(value.fixesAwaitingOwner)
  );
}

export const BRIEFING_REVIEW_TIERS = ['low', 'medium', 'high'] as const;

function isBriefingReviewView(value: unknown): value is BriefingReviewView {
  return (
    isRecord(value) &&
    isCount(value.armed) &&
    (value.round === null || isCount(value.round)) &&
    (value.tier === null || (BRIEFING_REVIEW_TIERS as readonly unknown[]).includes(value.tier)) &&
    isCount(value.verdictsToday) &&
    isCount(value.caught) &&
    isCount(value.refusalsToday) &&
    (BRIEFING_REVIEW_STAGE_NAMES as readonly unknown[]).includes(value.stage)
  );
}

function isPacingQueueEntryView(value: unknown): value is PacingQueueEntryView {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    (value.kind === 'worker' || value.kind === 'review') &&
    typeof value.label === 'string' &&
    typeof value.queuedAt === 'string' &&
    typeof value.reason === 'string'
  );
}

function isPacingPoolView(value: unknown): value is PacingPoolView {
  return (
    isRecord(value) &&
    (typeof value.limit === 'number' && Number.isSafeInteger(value.limit) && value.limit >= 0) &&
    (typeof value.running === 'number' && Number.isSafeInteger(value.running) && value.running >= 0) &&
    Array.isArray(value.queued) &&
    value.queued.every(isPacingQueueEntryView)
  );
}

function isPacingGateView(value: unknown): value is PacingGateView {
  return (
    isRecord(value) &&
    typeof value.enabled === 'boolean' &&
    isPacingPoolView(value.worker) &&
    isPacingPoolView(value.review)
  );
}

function isSelfHealView(value: unknown): value is SelfHealView {
  return (
    isRecord(value) &&
    (typeof value.sessionsResumed === 'number' && Number.isSafeInteger(value.sessionsResumed) && value.sessionsResumed >= 0) &&
    (typeof value.sessionsOrphaned === 'number' && Number.isSafeInteger(value.sessionsOrphaned) && value.sessionsOrphaned >= 0) &&
    (value.since === null || typeof value.since === 'string')
  );
}

function isActiveDecisionView(value: unknown): value is ActiveDecisionView {
  return (
    isRecord(value) &&
    typeof value.id === 'string' && value.id !== '' &&
    typeof value.subject === 'string' && value.subject !== '' &&
    typeof value.decision === 'string' && value.decision !== '' &&
    typeof value.by === 'string' && value.by !== '' &&
    (value.recheckAt === null || typeof value.recheckAt === 'string') &&
    typeof value.createdAt === 'string' && value.createdAt !== ''
  );
}

function isPipelineEntryView(value: unknown): value is PipelineEntryView {
  return (
    isRecord(value) &&
    typeof value.id === 'string' && value.id !== '' &&
    typeof value.repo === 'string' &&
    typeof value.title === 'string' &&
    typeof value.priority === 'number' && Number.isSafeInteger(value.priority) && value.priority >= 0 &&
    typeof value.enqueueSeq === 'number' && Number.isSafeInteger(value.enqueueSeq) && value.enqueueSeq >= 1 &&
    (value.state === 'waiting' || value.state === 'ready' || value.state === 'admitting' || value.state === 'failed') &&
    (value.reason === null || typeof value.reason === 'string') &&
    (value.words === undefined || value.words === null || typeof value.words === 'string') &&
    typeof value.queuedAt === 'string'
  );
}

function isPipelineView(value: unknown): value is PipelineView {
  return (
    isRecord(value) &&
    Array.isArray(value.entries) &&
    value.entries.every(isPipelineEntryView) &&
    typeof value.pending === 'number' && Number.isSafeInteger(value.pending) && value.pending >= 0
  );
}

/** The plan a job's heist belongs to, on its row and its FOR YOU card:
 * absent or null for a job no plan made. */
function isPlanLink(value: unknown): boolean {
  return value === undefined || value === null ||
    (isRecord(value) && typeof value.id === 'string' && value.id.trim() !== '' && typeof value.name === 'string');
}

const CHECKLIST_STATES = ['planned', 'pending', 'missing', 'passed', 'failed', 'stale', 'waived'] as const;

function isTestChecklistItem(value: unknown): boolean {
  if (!isRecord(value)) return false;
  return typeof value.id === 'string' && value.id !== '' &&
    typeof value.label === 'string' && value.label !== '' &&
    typeof value.required === 'boolean' && typeof value.ownerOnly === 'boolean' &&
    typeof value.evidence === 'string' && value.evidence !== '' &&
    typeof value.state === 'string' && (CHECKLIST_STATES as readonly string[]).includes(value.state) &&
    (value.detail === undefined || typeof value.detail === 'string');
}

function isTestChecklistView(value: unknown): value is TestChecklistView {
  if (!isRecord(value)) return false;
  if (value.version !== 1) return false;
  if (value.source !== 'plan' && value.source !== 'review') return false;
  if (value.headSha !== null && (typeof value.headSha !== 'string' || value.headSha === '')) return false;
  if (!Array.isArray(value.agentItems) || value.agentItems.length > 64 || !value.agentItems.every(isTestChecklistItem)) return false;
  if (!Array.isArray(value.ownerItems) || value.ownerItems.length > 64 || !value.ownerItems.every(isTestChecklistItem)) return false;
  if (typeof value.blocked !== 'boolean') return false;
  if (!isRecord(value.changed)) return false;
  const changed = value.changed;
  const nullableText = (input: unknown): boolean => input === null || typeof input === 'string';
  if (!nullableText(changed.title) || !nullableText(changed.goal) || !nullableText(changed.planName)) return false;
  if (!Array.isArray(changed.verify) || !changed.verify.every((entry) => typeof entry === 'string')) return false;
  if (!Array.isArray(changed.requirementIds) || !changed.requirementIds.every((entry) => typeof entry === 'string')) return false;
  if (!Array.isArray(changed.areas) || !changed.areas.every((area) => isRecord(area) &&
    typeof area.area === 'string' && typeof area.label === 'string' &&
    typeof area.count === 'number' && Number.isSafeInteger(area.count) && area.count >= 0 &&
    Array.isArray(area.paths) && area.paths.every((path) => typeof path === 'string'))) return false;
  if (!isRecord(value.counts)) return false;
  const counts = value.counts;
  return ['agentRequired', 'agentPassed', 'agentFailed', 'agentMissing', 'ownerTotal', 'ownerWaived', 'ownerPending']
    .every((key) => typeof counts[key] === 'number' && Number.isSafeInteger(counts[key]) && Number(counts[key]) >= 0) &&
    (counts.ownerDone === undefined || (typeof counts.ownerDone === 'number' && Number.isSafeInteger(counts.ownerDone) && counts.ownerDone >= 0));
}

/** A no-checks basis names one of its two cases and a readable time; an
 * unknown case is a server bug, never shown as one of them. */
function isOwnerPrNoChecksView(value: unknown): value is OwnerPrNoChecksView {
  return isRecord(value) && (value.testRun === 'passed' || value.testRun === 'not-run') &&
    typeof value.validUntil === 'string' && Number.isFinite(Date.parse(value.validUntil));
}

function isOwnerPrView(value: unknown): value is OwnerPrView {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' || value.id === '' ||
    typeof value.jobId !== 'string' || value.jobId === '' ||
    typeof value.jobTitle !== 'string' ||
    typeof value.repo !== 'string' ||
    typeof value.prUrl !== 'string' ||
    typeof value.sha !== 'string' || value.sha === '' ||
    typeof value.checkedAt !== 'string' ||
    !(value.provider === undefined || isRepoProvider(value.provider)) ||
    !(value.media === undefined || value.media === null || isOwnerPrMediaView(value.media, value.sha)) ||
    !(value.autoMergeNote === undefined || value.autoMergeNote === null || (typeof value.autoMergeNote === 'string' && hasVisibleCharacters(value.autoMergeNote))) ||
    !isPlanLink(value.plan) ||
    !(value.testChecklist === undefined || value.testChecklist === null || isTestChecklistView(value.testChecklist)) ||
    !(value.noChecks === undefined || value.noChecks === null || isOwnerPrNoChecksView(value.noChecks))
  ) {
    return false;
  }
  // OPEN PR targets are https only — a non-https prUrl can never render a
  // link, so it fails closed at the validator, the projection, AND the
  // render (three guards, one rule).
  try {
    return new URL(value.prUrl).protocol === 'https:';
  } catch {
    return false;
  }
}

/** Managed repository overview: known run states and freshness classes —
 * an unknown string is a server bug, never a silently tolerated value. */
function isRepoOverviewRunState(value: unknown): value is RepoOverviewRunState {
  return typeof value === 'string' && (REPO_OVERVIEW_RUN_STATES as readonly string[]).includes(value);
}

function isRepoOverviewFreshness(value: unknown): value is RepoOverviewFreshness {
  return typeof value === 'string' && (REPO_OVERVIEW_FRESHNESS as readonly string[]).includes(value);
}

function isRepoProvider(value: unknown): value is RepoProvider {
  return typeof value === 'string' && (REPO_PROVIDERS as readonly string[]).includes(value);
}

function isNullableIso(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)));
}

function isSafeCountOrNull(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
}

/** Mirror of the server's decision-link URL guard: no ASCII controls or
 * whitespace, and the shared https/no-credentials/no-alternate-port rule. */
function isDecisionLinkUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || /\s/u.test(char)) return false;
  }
  return isHttpsUrlOrNull(value) === true;
}

/** Mirror of the server's short plain link label: one line, bounded, with
 * visible characters and no controls, format/invisible characters, bidi
 * controls or drawn-as-nothing code points. */
function isDecisionLinkLabel(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > 120) return false;
  if (!hasVisibleCharacters(trimmed)) return false;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return false;
    if (code === 0x2028 || code === 0x2029) return false;
    if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return false;
    if (/\p{Cf}/u.test(char)) return false;
    if (/[\u034f\u115f\u1160\u2800\u3164\uffa0]/u.test(char)) return false;
  }
  return true;
}

function isNotificationDecisionLinkView(value: unknown): value is NotificationDecisionLinkView {
  return isRecord(value) && isDecisionLinkUrl(value.url) && isDecisionLinkLabel(value.label);
}

/** hrefs are https-or-nothing (the same fail-closed rule as ownerPrs). */
function isHttpsUrlOrNull(value: unknown): value is string | null {
  if (value === null) return true;
  if (typeof value !== 'string') return false;
  try {
    const url = new URL(value);
    // Credentials and alternate ports never validate (fail closed).
    return url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === '';
  } catch {
    return false;
  }
}

function isNonEmptyOrNull(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value !== '');
}

function isRepoOverviewRunView(value: unknown): value is RepoOverviewRunView {
  return (
    isRecord(value) &&
    isRepoOverviewRunState(value.state) &&
    isNonEmptyOrNull(value.status) &&
    isNonEmptyOrNull(value.conclusion) &&
    isNonEmptyOrNull(value.workflow) &&
    isNonEmptyOrNull(value.branch) &&
    (value.runNumber === null ||
      (typeof value.runNumber === 'number' && Number.isSafeInteger(value.runNumber) && value.runNumber >= 0)) &&
    isHttpsUrlOrNull(value.url) &&
    isNullableIso(value.runCreatedAt) &&
    isNullableIso(value.runStartedAt) &&
    isNullableIso(value.runUpdatedAt)
  );
}

function isSafeHost(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && /^[A-Za-z0-9.-]+$/u.test(value);
}

function isRepoOverviewRowView(value: unknown): value is RepoOverviewRowView {
  if (
    !isRecord(value) ||
    typeof value.key !== 'string' ||
    value.key === '' ||
    typeof value.displayName !== 'string' ||
    !hasVisibleCharacters(value.displayName) ||
    typeof value.linked !== 'boolean' ||
    !(value.provider === null || isRepoProvider(value.provider)) ||
    !(value.host === null || isSafeHost(value.host)) ||
    !isHttpsUrlOrNull(value.link) ||
    (value.linkReason !== null && typeof value.linkReason !== 'string') ||
    (value.fullName !== null && typeof value.fullName !== 'string') ||
    !isSafeCountOrNull(value.openPrs) ||
    !isSafeCountOrNull(value.openIssues) ||
    (value.run !== null && !isRepoOverviewRunView(value.run)) ||
    !isRepoOverviewFreshness(value.freshness) ||
    !isNullableIso(value.checkedAt) ||
    !isNullableIso(value.lastAttemptAt) ||
    (value.error !== null && typeof value.error !== 'string') ||
    !(value.merge === undefined || value.merge === null || isRepoMergeView(value.merge))
  ) {
    return false;
  }
  // Empty strings on the disclosure fields would render dangling
  // punctuation; the server normalizes them to null.
  if (typeof value.linkReason === 'string' && value.linkReason === '') return false;
  if (typeof value.error === 'string' && value.error === '') return false;
  // Freshness coherence mirrors the server's one-atomic-observation rule:
  // fresh/stale REQUIRE a successful observation (checkedAt, a run and
  // exact counts, and a clean error for fresh); the pre-success classes
  // never carry observed data, and unavailable MUST name its failure.
  const observed = value.freshness === 'fresh' || value.freshness === 'stale';
  if (observed && value.checkedAt === null) return false;
  // A completed observation always carries its attempt stamp; so does
  // `unavailable` (the failed attempt is what makes it unavailable).
  if (observed && value.lastAttemptAt === null) return false;
  if (value.freshness === 'unavailable' && value.lastAttemptAt === null) return false;
  if (observed && (value.openPrs === null || value.openIssues === null)) return false;
  if (observed && value.run === null) return false;
  if (value.freshness === 'fresh' && value.error !== null) return false;
  if (value.freshness === 'unchecked') {
    if (value.checkedAt !== null || value.lastAttemptAt !== null) return false;
    if (value.openPrs !== null || value.openIssues !== null || value.run !== null || value.error !== null) return false;
  }
  if (value.freshness === 'unavailable') {
    if (value.checkedAt !== null) return false;
    if (value.openPrs !== null || value.openIssues !== null || value.run !== null) return false;
    if (value.error === null) return false;
  }
  // Coherence: a linked row has a provider, a link and no reason; an
  // unlinked row has a reason and no provider or link. A linked row must
  // also carry a safe full name that the link path actually addresses — a
  // row can never validate as a guessed or mismatched identity.
  if (!value.linked) {
    return (
      value.link === null &&
      value.linkReason !== null &&
      value.provider === null &&
      value.host === null &&
      value.openPrs === null &&
      value.openIssues === null &&
      value.run === null &&
      // The server always emits an unlinked row as never-observed.
      value.freshness === 'unchecked'
    );
  }
  if (value.link === null || value.linkReason !== null || value.host === null || value.provider === null) return false;
  if (typeof value.fullName !== 'string' || value.fullName === '') return false;
  const segments = value.fullName.split('/');
  if (
    segments.length < 2 ||
    segments.some(
      (segment) =>
        segment === '' || segment === '.' || segment === '..' || !/^[A-Za-z0-9_.-]+$/u.test(segment),
    )
  ) {
    return false;
  }
  try {
    const link = new URL(value.link);
    if (link.pathname !== `/${value.fullName}`) return false;
    // The link and any run link must live on the host the identity was
    // read from — an off-host URL can never present as this repository.
    if (link.hostname.toLowerCase() !== value.host.toLowerCase()) return false;
    if (value.run !== null && value.run.url !== null) {
      if (new URL(value.run.url).hostname.toLowerCase() !== value.host.toLowerCase()) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isRepoOverviewView(value: unknown): value is RepoOverviewView {
  return isRecord(value) && Array.isArray(value.rows) && value.rows.every(isRepoOverviewRowView);
}

function isWakesView(value: unknown): boolean {
  if (
    !(
      isRecord(value) &&
      typeof value.count === 'number' &&
      Number.isSafeInteger(value.count) &&
      value.count >= 0 &&
      (value.lastAt === null || typeof value.lastAt === 'string')
    )
  ) {
    return false;
  }
  // Issue #219 deferred block: optional (pre-upgrade servers) but strictly
  // typed when present.
  if (value.deferred !== undefined && value.deferred !== null) {
    const deferred = value.deferred;
    if (!isRecord(deferred)) return false;
    if (typeof deferred.count !== 'number' || !Number.isSafeInteger(deferred.count) || deferred.count < 0) return false;
    if (!isRecord(deferred.reasons)) return false;
    for (const count of Object.values(deferred.reasons)) {
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return false;
    }
    if (deferred.truncated !== undefined && typeof deferred.truncated !== 'boolean') return false;
  }
  return true;
}

function isMailboxView(value: unknown): value is MailboxView {
  if (!isRecord(value) || !Array.isArray(value.items) || !isRecord(value.counts)) return false;
  const counts = value.counts;
  if (!['threads', 'incidents', 'notifications', 'needsGru'].every((key) => Number.isSafeInteger(counts[key]) && Number(counts[key]) >= 0)) return false;
  const nonblank = (input: unknown): input is string => typeof input === 'string' && input.trim() !== '';
  const nullableText = (input: unknown): boolean => input === null || nonblank(input);
  const refs = (input: unknown): boolean => Array.isArray(input) && input.every((ref) => isRecord(ref) && typeof ref.kind === 'string' && ['decision', 'directive', 'obligation', 'agent', 'event'].includes(ref.kind) && nonblank(ref.id));
  const states = ['needs-gru', 'delegated', 'waiting', 'resolved'];
  return value.items.every((item) => {
    if (!isRecord(item) || !nonblank(item.id) || !nonblank(item.subject) || !nonblank(item.title) || !nonblank(item.basis) || !nonblank(item.attentionKey) || !nonblank(item.owner)) return false;
    if (typeof item.kind !== 'string' || !['job', 'incident'].includes(item.kind) || typeof item.state !== 'string' || !states.includes(item.state) || !nullableText(item.jobId) || typeof item.producerOwned !== 'boolean') return false;
    if (!Array.isArray(item.reasons) || !item.reasons.every((reason) => isRecord(reason) && nonblank(reason.signal) && nonblank(reason.label) && nonblank(reason.basis))) return false;
    if (!Array.isArray(item.notificationIds) || !item.notificationIds.every(nonblank) || !refs(item.references) || !Array.isArray(item.restrictions) || !item.restrictions.every(nonblank)) return false;
    if (item.followUpAt !== undefined && (!Array.isArray(item.followUpAt) || !item.followUpAt.every(nonblank))) return false;
    if (item.severity !== undefined && item.severity !== 'info' && item.severity !== 'error') return false;
    const disposition = item.disposition;
    if (disposition !== null && (!isRecord(disposition) || !nonblank(disposition.basis) || typeof disposition.state !== 'string' || !states.includes(disposition.state) || !nonblank(disposition.owner) || !nonblank(disposition.detail) || !nonblank(disposition.recordedAt) || !nullableText(disposition.dependency) || !nullableText(disposition.recheckAt) || !refs(disposition.references) || (disposition.sourceObligationId !== undefined && !nonblank(disposition.sourceObligationId)))) return false;
    const receipt = item.receipt;
    if (receipt !== null && (!isRecord(receipt) || !nonblank(receipt.basis) || !nonblank(receipt.attentionKey) || !nonblank(receipt.deliveryId) || !nonblank(receipt.receivedAt) || typeof receipt.source !== 'string' || !['chat', 'wake'].includes(receipt.source))) return false;
    return true;
  });
}

function isIsoStamp(value: unknown): value is string {
  return typeof value === 'string' && value !== '' && Number.isFinite(Date.parse(value));
}

/** One plan of the PLANS band. Beyond the field types it holds GC's own
 * rules, so a board never shows a stage the ledger cannot be in: a waiting
 * count comes with the time the oldest card was asked (and only then), a
 * shape comes from a drawn revision, and an agreed Blueprint has no card
 * waiting (GC refuses each). The name takes exactly what the ledger reads
 * back from its `plans.name` column, any text: the rule a new name meets
 * today (a visible character) is newer than some stored rows, and one plan
 * must never refuse the whole board. */
export function isPlanBoardView(value: unknown): value is PlanBoardView {
  if (!isRecord(value)) return false;
  const { id, name, blueprintRevision, shape, openQuestions, oldestWaitingAt, updatedAt } = value;
  if (typeof id !== 'string' || id.trim() === '' || typeof name !== 'string') return false;
  if (typeof blueprintRevision !== 'number' || !Number.isSafeInteger(blueprintRevision) || blueprintRevision < 0) return false;
  if (shape !== null && !(typeof shape === 'string' && (PLAN_SHAPES as readonly string[]).includes(shape))) return false;
  if (shape !== null && blueprintRevision === 0) return false;
  if (typeof openQuestions !== 'number' || !Number.isSafeInteger(openQuestions) || openQuestions < 0) return false;
  if (oldestWaitingAt !== null && !isIsoStamp(oldestWaitingAt)) return false;
  if (!isIsoStamp(updatedAt)) return false;
  if ((openQuestions > 0) !== (oldestWaitingAt !== null)) return false;
  if (value.build !== undefined && value.build !== null && !isBuildSummary(value.build)) return false;
  if (value.conflicts !== undefined) {
    if (!Array.isArray(value.conflicts) || !value.conflicts.every((conflict) => isRecord(conflict)
      && typeof conflict.key === 'string' && conflict.key !== ''
      && typeof conflict.part === 'string' && conflict.part !== ''
      && typeof conflict.label === 'string' && conflict.label !== ''
      && isIsoStamp(conflict.askedAt))) return false;
  }
  if (value.conflictChange !== undefined) {
    const change = value.conflictChange;
    if (!isRecord(change) || typeof change.revision !== 'number' || !Number.isSafeInteger(change.revision) || change.revision < 1
      || typeof change.key !== 'string' || change.key === ''
      || typeof change.heistKey !== 'string' || change.heistKey === ''
      || typeof change.heistTitle !== 'string' || change.heistTitle === '') return false;
  }
  if (value.repoFailure !== undefined && value.repoFailure !== null && !isRepoFailure(value.repoFailure)) return false;
  if (value.gameDev !== undefined && value.gameDev !== true) return false;
  if (value.boards !== undefined) {
    if (!Array.isArray(value.boards) || value.boards.length === 0 || value.boards.length > 1 || !value.boards.every(isPlanBoardSummary)) return false;
    // A board summary describes a waiting card: never with zero waiting.
    if (openQuestions === 0) return false;
  }
  // An agreed Blueprint takes no ordinary card, but a waiting decision board
  // is a build-stage choice beside it (#745): a waiting count on an agreed
  // plan is valid only when the board summary is present.
  if (shape === 'agreed' && openQuestions > 0) return Array.isArray(value.boards) && value.boards.length > 0;
  return true;
}

/** One waiting decision board's metadata (#745): a card key slug, bounded
 * question and label, its waiting time, and how many heists approving it
 * releases. */
function isPlanBoardSummary(value: unknown): value is PlanBoardSummary {
  if (!isRecord(value)) return false;
  const { key, question, optionCount, recommendedLabel, askedAt, releaseCount } = value;
  return typeof key === 'string' && /^[a-z0-9][a-z0-9-]{0,63}$/u.test(key)
    && typeof question === 'string' && question.trim() !== '' && question.length <= 300
    && typeof optionCount === 'number' && Number.isSafeInteger(optionCount) && optionCount >= 2 && optionCount <= 4
    && typeof recommendedLabel === 'string' && recommendedLabel.trim() !== '' && recommendedLabel.length <= 120
    && isIsoStamp(askedAt)
    && typeof releaseCount === 'number' && Number.isSafeInteger(releaseCount) && releaseCount >= 0 && releaseCount <= PLAN_BOARD_RELEASES_MAX;
}

/** Why GC could not create a plan's repository: its name and one line. */
function isRepoFailure(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const { name, words, failedAt } = value;
  return typeof name === 'string' && name !== '' && typeof words === 'string' && words.trim() !== '' && isIsoStamp(failedAt);
}

/** A plan's build numbers: whole counts, the heists merged, failed or held
 * none past the total, and a build with any of them, or a pull request
 * ready, has started. `ready` counts every pull request of the plan ready
 * for the owner (a dropped heist's and a change's too), so it may pass the
 * total. One GC can't read (`unreadable`) has no counts and has not
 * started. A time it was all merged (`doneAt`) comes only with every heist
 * merged. */
export function isBuildSummary(value: unknown): value is BuildSummary {
  if (!isRecord(value)) return false;
  const { total, merged, ready, failed, held, started, unreadable } = value;
  const counts = [total, merged, failed, held, ready];
  if (!counts.every((count) => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0)) return false;
  if (typeof started !== 'boolean' || typeof unreadable !== 'boolean') return false;
  if (value.approvable !== undefined && typeof value.approvable !== 'boolean') return false;
  if (value.agreeable !== undefined && typeof value.agreeable !== 'boolean') return false;
  if (value.doneAt !== undefined && !(isIsoStamp(value.doneAt) && !unreadable && (total as number) > 0 && merged === total)) return false;
  const [all, ...parts] = counts as number[];
  if (unreadable) return !started && all === 0 && parts.every((count) => count === 0);
  if ((merged as number) + (failed as number) + (held as number) > all!) return false;
  return started || parts.every((count) => count === 0);
}

function isBreakRoomLessonView(value: unknown): value is BreakRoomLessonView {
  return (
    isRecord(value) &&
    typeof value.chapter === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.chapter) && value.chapter.length <= 64 &&
    typeof value.chapterTitle === 'string' && hasVisibleCharacters(value.chapterTitle) && value.chapterTitle.length <= 200 &&
    typeof value.slug === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(value.slug) && value.slug.length <= 64 &&
    typeof value.text === 'string' && hasVisibleCharacters(value.text) && value.text.length <= 8192
  );
}

/** The server's caps (src/lessons/daily-card.ts): 140 characters, two
 * written moods and the code-only one, each one lowercase word. */
const BREAK_ROOM_ADAGE_MAX_CHARS = 140;
const BREAK_ROOM_GIF_MOODS_MAX = 3;

function isBreakRoomCardView(value: unknown): value is BreakRoomCardView {
  return (
    isRecord(value) &&
    typeof value.adage === 'string' && hasVisibleCharacters(value.adage) && value.adage.length <= BREAK_ROOM_ADAGE_MAX_CHARS &&
    (value.source === 'gru' || value.source === 'code') &&
    Array.isArray(value.gif) && value.gif.length <= BREAK_ROOM_GIF_MOODS_MAX &&
    value.gif.every((mood) => typeof mood === 'string' && /^[a-z]{3,12}$/u.test(mood) && !mood.startsWith('minion'))
  );
}

/** The block without its card: what is checked first, so a malformed card
 * alone never hides the lesson. */
function isBreakRoomBlock(value: unknown): value is BreakRoomView {
  if (!isRecord(value)) return false;
  if (typeof value.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(value.date)) return false;
  if (!(value.lesson === null || isBreakRoomLessonView(value.lesson))) return false;
  if (!(value.giphyApiKey === null ||
    (typeof value.giphyApiKey === 'string' && value.giphyApiKey.trim() !== '' && value.giphyApiKey.length <= 256))) return false;
  return true;
}

function isBreakRoomView(value: unknown): value is BreakRoomView {
  return isBreakRoomBlock(value) && (value.card === undefined || value.card === null || isBreakRoomCardView(value.card));
}

/** The crew rail's Break Room is decoration: a malformed block (a hand-edited
 * lesson the validator refuses, say) is dropped, so the card hides, never
 * the whole snapshot; a malformed card alone is dropped from a block that
 * is otherwise fine, so the lesson still shows. Anything else passes
 * through unchanged for `isValidSnapshot` to judge. */
export function withoutMalformedBreakRoom(value: unknown): unknown {
  if (!isRecord(value) || value.breakRoom === undefined || value.breakRoom === null || isBreakRoomView(value.breakRoom)) return value;
  if (isBreakRoomBlock(value.breakRoom)) return { ...value, breakRoom: { ...value.breakRoom, card: null } };
  return { ...value, breakRoom: null };
}

/** The PLANS list: every plan valid and each named once. */
function isPlanBoardList(value: unknown): value is readonly PlanBoardView[] {
  if (!Array.isArray(value) || !value.every(isPlanBoardView)) return false;
  return new Set(value.map((plan) => plan.id)).size === value.length;
}

export function isValidSnapshot(value: unknown): value is BoardSnapshot {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.repos) || !Array.isArray(value.agents) || !Array.isArray(value.notifications)) {
    return false;
  }
  if (value.mailbox !== undefined && value.mailbox !== null && !isMailboxView(value.mailbox)) return false;
  if (
    typeof value.unackedActionRequired !== 'number' ||
    !Number.isSafeInteger(value.unackedActionRequired) ||
    value.unackedActionRequired < 0 ||
    typeof value.unackedNeedsOwner !== 'number' ||
    !Number.isSafeInteger(value.unackedNeedsOwner) ||
    value.unackedNeedsOwner < 0 ||
    !isWakesView(value.wakes)
  ) {
    return false;
  }
  // v4 blocks are absent on pre-v4 servers (tolerated) but a present
  // block must match its shape — a malformed health read is a server bug.
  if (value.build !== undefined && value.build !== null && !isBuildView(value.build)) return false;
  if (value.silas !== undefined && value.silas !== null && !isSilasView(value.silas)) return false;
  if (value.verify !== undefined && value.verify !== null && !isVerifyQueueView(value.verify)) return false;
  if (value.disk !== undefined && value.disk !== null && !isDiskView(value.disk)) return false;
  if (value.vector !== undefined && value.vector !== null && !isVectorView(value.vector)) return false;
  if (value.briefingReview !== undefined && value.briefingReview !== null && !isBriefingReviewView(value.briefingReview)) return false;
  if (value.pacing !== undefined && value.pacing !== null && !isPacingGateView(value.pacing)) return false;
  if (value.pipeline !== undefined && value.pipeline !== null && !isPipelineView(value.pipeline)) return false;
  if (value.selfHeal !== undefined && value.selfHeal !== null && !isSelfHealView(value.selfHeal)) return false;
  // Decision memory (issue #218): optional (pre-upgrade servers) but
  // strictly typed when present.
  if (value.activeDecisions !== undefined && value.activeDecisions !== null && !Array.isArray(value.activeDecisions)) return false;
  if (Array.isArray(value.activeDecisions) && !value.activeDecisions.every(isActiveDecisionView)) return false;
  if (value.activeDecisionCount !== undefined && value.activeDecisionCount !== null &&
    (typeof value.activeDecisionCount !== 'number' || !Number.isInteger(value.activeDecisionCount) || value.activeDecisionCount < 0)) return false;
  // FOR YOU PR rows: absent on pre-upgrade servers (tolerated), but a
  // present block must match its shape — readiness is server authority.
  if (value.ownerPrs !== undefined && value.ownerPrs !== null && !Array.isArray(value.ownerPrs)) return false;
  if (Array.isArray(value.ownerPrs) && !value.ownerPrs.every(isOwnerPrView)) return false;
  // The PLANS band (#693 phase 2): absent on a server from before it, null
  // when the server could not read the plans; a present list is strict.
  if (value.plans !== undefined && value.plans !== null && !isPlanBoardList(value.plans)) return false;
  // Managed repository overview: optional (pre-upgrade/not-yet-refreshed)
  // but strictly typed when present — a malformed row must never render a
  // guessed identity, count or link.
  if (value.repoOverview !== undefined && value.repoOverview !== null && !isRepoOverviewView(value.repoOverview)) {
    return false;
  }
  // Crew-rail Break Room: optional on pre-upgrade servers, strictly typed
  // when present — a malformed key or lesson must never render as a card.
  // Readers drop a malformed block first (`withoutMalformedBreakRoom`).
  if (value.breakRoom !== undefined && value.breakRoom !== null && !isBreakRoomView(value.breakRoom)) return false;
  // Issue #161: the tracker-wide child counters are optional (pre-upgrade
  // servers) but strictly typed when present.
  if (value.children !== undefined && value.children !== null && !isChildCounts(value.children)) return false;
  const agentsOk = value.agents.every(
    (agent) =>
      isRecord(agent) &&
      typeof agent.id === 'string' &&
      typeof agent.role === 'string' &&
      typeof agent.state === 'string' &&
      // Issue #171 fields are optional (pre-upgrade servers); present,
      // they are typed strictly — a junk runtime class or an unknown
      // status string must never reach the rail split as a false read.
      (agent.status === undefined || isAgentStateName(agent.status)) &&
      (agent.runtime === undefined || agent.runtime === null || isRuntimeClass(agent.runtime)) &&
      // Issue #161 child fields are optional (pre-upgrade servers); when a
      // server does send them, the parentage marker and counters are typed.
      (agent.parentage === undefined || agent.parentage === null || isParentage(agent.parentage)) &&
      (agent.parentAgentId === undefined ||
        agent.parentAgentId === null ||
        typeof agent.parentAgentId === 'string') &&
      (agent.child === undefined || agent.child === null || isChildView(agent.child)) &&
      (agent.childCounts === undefined ||
        agent.childCounts === null ||
        isChildCounts(agent.childCounts)) &&
      // createdAt is optional (pre-upgrade servers); present, it must be
      // a parseable date — the stall floor reads it directly and a junk
      // string would silently remove the floor (code review 2026-10-04).
      (agent.createdAt === undefined ||
        agent.createdAt === null ||
        (typeof agent.createdAt === 'string' && Number.isFinite(Date.parse(agent.createdAt)))) &&
      // supervision is optional (null when the agent is unsupervised);
      // stopReason is optional too (pre-reason servers) — present, it is
      // a nullable string. The whole PRESENT block is typed strictly (A9):
      // known state, boolean breakerOpen, finite non-negative restarts —
      // a truthy non-boolean breaker must never read as a false-live lane.
      (agent.supervision === null ||
        agent.supervision === undefined ||
        (isRecord(agent.supervision) &&
          isSupervisionState(agent.supervision.state) &&
          typeof agent.supervision.breakerOpen === 'boolean' &&
          isRestartCount(agent.supervision.restarts) &&
          (agent.supervision.stopReason === undefined ||
            agent.supervision.stopReason === null ||
            typeof agent.supervision.stopReason === 'string') &&
          (agent.supervision.stoppedAt === undefined ||
            agent.supervision.stoppedAt === null ||
            typeof agent.supervision.stoppedAt === 'string') &&
          (agent.supervision.openTurn === undefined ||
            typeof agent.supervision.openTurn === 'boolean') &&
          (agent.supervision.openControl === undefined ||
            typeof agent.supervision.openControl === 'boolean') &&
          (agent.supervision.openToolCalls === undefined || isRestartCount(agent.supervision.openToolCalls)) &&
          (agent.supervision.backgroundTasks === undefined ||
            (Array.isArray(agent.supervision.backgroundTasks) &&
              agent.supervision.backgroundTasks.every((task) => typeof task === 'string'))) &&
          (agent.supervision.lastEventAt === undefined ||
            agent.supervision.lastEventAt === null ||
            (typeof agent.supervision.lastEventAt === 'string' &&
              Number.isFinite(Date.parse(agent.supervision.lastEventAt)))))),
  );
  const notificationsOk = value.notifications.every((notification) => isNotificationView(notification));
  if (!agentsOk || !notificationsOk) return false;
  return value.repos.every(
    (repo) =>
      isRecord(repo) &&
      typeof repo.name === 'string' &&
      Array.isArray(repo.jobs) &&
      repo.jobs.every(
        (job) =>
          isRecord(job) &&
          typeof job.id === 'string' &&
          typeof job.title === 'string' &&
          (job.displayName === undefined || job.displayName === null ||
            (typeof job.displayName === 'string' && job.displayName.trim() !== '' && hasVisibleCharacters(job.displayName))) &&
          typeof job.status === 'string' &&
          (job.prState === null || job.prState === undefined || isPrState(job.prState)) &&
          (job.lane === null || isLane(job.lane)) &&
          (job.lastAgentActivity === null || typeof job.lastAgentActivity === 'string') &&
          (job.parentJobId === undefined || job.parentJobId === null ||
            (typeof job.parentJobId === 'string' && job.parentJobId.trim() !== '' && job.parentJobId !== job.id)) &&
          isPlanLink(job.plan) &&
          (job.gameDev === undefined || job.gameDev === true) &&
          (job.testChecklist === undefined || job.testChecklist === null || isTestChecklistView(job.testChecklist)) &&
          (job.profile === undefined || (typeof job.profile === 'string' && job.profile.trim() !== '')) &&
          (job.taskProfile === undefined || (isRecord(job.taskProfile) &&
            typeof job.taskProfile.profile === 'string' && job.taskProfile.profile.trim() !== '' &&
            typeof job.taskProfile.runtime === 'string' && job.taskProfile.runtime.trim() !== '' &&
            typeof job.taskProfile.model === 'string' && job.taskProfile.model.trim() !== '' &&
            typeof job.taskProfile.thinkingLevel === 'string' && job.taskProfile.thinkingLevel.trim() !== '')) &&
          Array.isArray(job.rounds) &&
          job.rounds.every(
            (round) =>
              isRecord(round) &&
              typeof round.id === 'string' &&
              typeof round.status === 'string' &&
              typeof round.createdAt === 'string' &&
              typeof round.blockers === 'number' &&
              Number.isSafeInteger(round.blockers) &&
              round.blockers >= 0 &&
              Array.isArray(round.lensAttempts) &&
              round.lensAttempts.every(isLensAttempt) &&
              Array.isArray(round.lenses) &&
              round.lenses.every(
                (chip) =>
                  isRecord(chip) &&
                  typeof chip.lens === 'string' &&
                  typeof chip.state === 'string' &&
                  (chip.verdict === null || typeof chip.verdict === 'string'),
              ),
          ),
      ),
  );
}

/** Shape helpers shared by the views (defensive against schema drift). */
export function agentViewOf(agent: AgentView): { id: string; role: string; state: string } {
  return { id: agent.id, role: agent.role, state: agent.state };
}

/** Issue #171 runtime membership, with the pre-upgrade fallback: a
 * server that cannot classify reports nothing and the board keeps the
 * row visible and explicitly ambiguous (`unverified`) — it never guesses
 * the record historical (visible-only evidence is not death evidence). */
export function agentRuntimeOf(agent: AgentView): 'current' | 'historical' | 'unverified' {
  return agent.runtime ?? 'unverified';
}

/** Issue #171 truthful display status, with the pre-upgrade fallback to
 * the raw adapter state. */
export function agentStatusOf(agent: AgentView): string {
  return agent.status ?? agent.state;
}

/** Issue #171: whether this snapshot carries runtime classification AT ALL
 * (a pre-upgrade server sends none on any row). The board then keeps the
 * legacy attribution rules — every non-disposed row is live crew — so an
 * unclassified board never silently drops rows from its counts. */
export function hasRuntimeClassification(agents: readonly AgentView[]): boolean {
  return agents.some((agent) => agent.runtime !== undefined);
}

/** Issue #171: the rail band one agent renders in. An owner-held stop or
 * restart (supervision view present) stays in the LIVE crew even when the
 * released handle left the ledger state `disposed`: the current runtime
 * still owns the lane and waits on the owner's re-arm. */
export function agentRailBand(agent: AgentView): 'live' | 'historical' | 'disposed' {
  const supervision = agent.supervision;
  const ownerHeld =
    supervision !== null &&
    supervision !== undefined &&
    (supervision.state === 'stopped' || supervision.state === 'restarting');
  if (agent.state === 'disposed' && !ownerHeld) return 'disposed';
  if (agentRuntimeOf(agent) === 'historical') return 'historical';
  return 'live';
}

/** Issue #171: whether a live-band row counts as CONFIRMED crew. On a
 * classifying server only `current` owners count — an unverified row is
 * visible with its explicit mark but is never claimed active, so the
 * active count cannot overstate what the runtime proves. A pre-upgrade
 * server (no classification at all) keeps today's attribution. */
export function isCountedCrewAgent(agent: AgentView, classificationPresent: boolean): boolean {
  if (!classificationPresent) return true;
  return agentRuntimeOf(agent) === 'current';
}

/** Issue #171: the freshest known activity stamp for a working row — the
 * newer of the ledger's last_activity and the supervision event clock
 * (deltas never touch the ledger, and a ledger write can lag the event
 * stream; the newer parseable stamp wins). */
export function agentActivityOf(agent: AgentView): string | null {
  const supervision = agent.supervision;
  const eventAt =
    supervision !== null && supervision !== undefined ? (supervision.lastEventAt ?? null) : null;
  if (eventAt === null) return agent.lastActivity;
  if (agent.lastActivity === null) return eventAt;
  const ledgerMs = Date.parse(agent.lastActivity);
  const eventMs = Date.parse(eventAt);
  if (!Number.isFinite(eventMs)) return agent.lastActivity;
  if (!Number.isFinite(ledgerMs)) return eventAt;
  return eventMs >= ledgerMs ? eventAt : agent.lastActivity;
}

/** One presentation classification for every lens chip. A lens recorded
 * `done` with the canonical note (`not used — …`) never ran: it is
 * `unused` — settled, never a pass. Only that canonical record downgrades,
 * and it downgrades to neutral, not to success. `lensChipTone`, the chip
 * icon/wording and `roundSummary` all read this result so they cannot
 * disagree; unknown states pass through so the defensive `?` + park
 * rendering still applies — except a raw `unused` state string, which is
 * renamed aside (`unrecognized`) so schema drift can never collide with
 * the derived value, steal the `—` marker, or distort used/ran counts. */
export function lensChipState(lens: Pick<LensChipView, 'state' | 'note'>): string {
  if (lens.state === 'done' && lens.note !== null && lens.note.startsWith('not used')) return 'unused';
  return lens.state === 'unused' ? 'unrecognized' : lens.state;
}

export function lensChipTone(state: string): string {
  switch (state) {
    case 'live':
      return 'pp-chip--work';
    case 'done':
      return 'pp-chip--done';
    case 'unused':
      return 'pp-chip--unused';
    case 'error':
      return 'pp-chip--alert';
    default:
      return 'pp-chip--park';
  }
}

/** One status → tone mapping for every surface that renders it (chip
 * fills, job-row dots): a status can never be two colors in one view. */
export type JobTone = 'work' | 'rev' | 'done' | 'alert' | 'park' | 'binned' | 'none';

export function jobStatusTone(status: string): JobTone {
  switch (status) {
    case 'working':
    case 'dispatched':
      return 'work';
    // Yellow means IN MOTION only (owner pick 2026-11-20): delivered work is
    // out of the worker's hands, like work in review, so it shares the
    // review blue and never reads as still running.
    case 'delivered':
    case 'in-review':
      return 'rev';
    case 'merged':
    case 'done':
      return 'done';
    case 'blocked':
    case 'error':
      return 'alert';
    case 'parked':
      return 'park';
    case 'binned':
      // Discarded terminal lane: a distinct badge, never the parked fill
      // (resumable) or the success fill (merged/done).
      return 'binned';
    default:
      return 'none';
  }
}

export function jobChipTone(status: string): string {
  const tone = jobStatusTone(status);
  return tone === 'none' ? '' : `pp-chip--${tone}`;
}

export function agentStateTone(state: string): string {
  switch (state) {
    case 'streaming':
      return 'pp-chip--work';
    case 'idle':
      return 'pp-chip--done';
    case 'error':
      return 'pp-chip--alert';
    case 'spawning':
      return 'pp-chip--park';
    default:
      return 'pp-chip--park';
  }
}

/** A terminal job (merged/done/binned) is a closed receipt: it can never
 * be live Gru work, so no leftover unacked escalation row, aborted
 * historical round, or stale lens noise may promote it back into NEEDS
 * YOU. Shared by the banding and signal derivations — the web twin of the
 * ledger's `isJobTerminal` (separate builds; keep the two in step; the
 * `board-signals` cross-build alarm fails when the ledger terminal set
 * changes without this mirror). */
export function isJobConcluded(status: string): boolean {
  return status === 'merged' || status === 'done' || status === 'binned';
}

export { str as boardStr, nstr as boardNstr };
