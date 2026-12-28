/**
 * Board view (E6): the live dashboard. v6 ("the cockpit") renders the
 * board as a DENSE ROW LIST, not a card grid: one single-line row pair
 * per job, sticky attention-band separators, inline disclosure.
 *
 * The surface stack:
 *   - the cockpit (rework 2026-10-17): the command bar's health pill
 *     (system checks, wake tracker) and the KPI cards at the top
 *     of the board column (`lib/cockpit.ts`);
 *   - FOR YOU, the attention card, with the live machine (NEEDS GRU)
 *     count on its Gru line;
 *   - attention-bucketed job rows (NEEDS GRU / IN FLIGHT / SETTLED /
 *     COLD) with sticky headers and counts;
 *   - the crew rail (CREW/TRANSCRIPTS tabs, dense rows, disposed overflow);
 *   - the notification center (bell + panel).
 *
 * v3 semantics survive the redesign: rows collapse to their summary face
 * and expand inline; actionable state (unacked action-required, failed or
 * aborted rounds) rides the collapsed face. v4.1's rolling settled window
 * (latest 10 + expand footer, stale pills suppressed on concluded jobs)
 * is carried here; the v5 fill/hover restraint stays.
 */

import {
  agentActivityOf,
  agentRailBand,
  agentRuntimeOf,
  agentStateTone,
  agentStatusOf,
  hasRuntimeClassification,
  isCountedCrewAgent,
  isJobConcluded,
  jobChipTone,
  jobStatusTone,
  lensChipState,
  lensChipTone,
  type AgentView,
  type BoardSnapshot,
  type JobView,
  type LessonProposalView,
  type NotificationView,
  type PipelineEntryView,
  type RoundView,
} from '../lib/board-protocol.js';
import { loadExpandedJobs, saveExpandedJobs } from '../lib/board-collapse.js';
import {
  BAND_LABELS,
  stoppedWorkersByJob,
  workerStopLabel,
  type BandId,
  type BandedJob,
  type WorkerStopView,
} from '../lib/board-bands.js';
import {
  boardSections,
  inFlightWindow,
  pipelineStateLabel,
  pipelineStateTone,
  pipelineWindow,
  mailboxCountText,
  PLANS_NAV_ID,
  sectionNav,
  settledJobs,
  settledPreview,
  snapshotSections,
  IN_FLIGHT_PREVIEW_SIZE,
  PIPELINE_PREVIEW_SIZE,
  SETTLED_PREVIEW_SIZE,
  type SectionId,
} from '../lib/board-sections.js';
import { cockpitCards, gruQueueLine, healthPill, isQuietCard, type CockpitCard } from '../lib/cockpit.js';
import {
  UPDATE_BUTTON_TITLE,
  UPDATE_FOLLOW_TIMEOUT_MS,
  UPDATE_IDLE,
  UPDATE_POLL_MS,
  UPDATE_TIMED_OUT_DETAIL,
  followRoll,
  lostContact,
  updateControl,
  type UpdateFollow,
} from '../lib/board-update.js';
import { BOARD_WORDS, heistCount, megaminionCount } from '../lib/board-vocabulary.js';
import { familyStatusBreakdown, isLiveMegaminion, subMinionTree } from '../lib/board-family.js';
import { formatAge, formatClockTime } from '../lib/board-time.js';
import { ForYouAsk, type ChatAsk } from './for-you-ask-box.js';
import { askKey, type AskRowState } from '../lib/for-you-ask.js';
import { prLinkLabel } from '../lib/pr-link.js';
import {
  jobSignal,
  mailboxSignal,
  pluralCount,
  roundSummary,
  terminalBoundNotificationIds,
  unackedByJob,
  type RoundSummary,
} from '../lib/board-signals.js';
import {
  decidedOptionLabel,
  isAnsweredNotification,
  isDestructiveAsk,
  isNoRecommendation,
  kindOfAsk,
  ownerAttention,
  ownerCounts,
  ownerHiddenLabel,
  ownerNoticeGuidance,
  ownerRows,
  ownerRowsLapseAt,
  ownerWindow,
  prReadyChecksEvidence,
  prReadyNote,
  prReadyWords,
  recommendedOptionId,
  safeOwnerLinkUrl,
  safePrUrl,
  planBoardRowConsequence,
  PLAN_AGREE_ROW_CONSEQUENCE,
  PLAN_BUILD_ROW_CONSEQUENCE,
  PLAN_CONFLICT_ROW_CONSEQUENCE,
  PLAN_ROW_CONSEQUENCE,
  type OwnerDecisionRow,
  type OwnerNoticeRow,
  type OwnerPlanRow,
  type OwnerPrRow,
  type OwnerProposalRow,
} from '../lib/owner-band.js';
import {
  PLAN_ALL_HREF,
  jobAsked,
  planDisplayName,
  planNameInText,
  planRoomHref,
  planStage,
  planStepTable,
  buildReadyWords,
  buildStoppedWords,
  PLANS_FOLDED_ID,
  questionCount,
} from '../lib/plan-stage.js';
import { plansBandList, plansColdWords, plansFoldedReason, type PlansBandEntry, type PlansBandList } from '../lib/plan-band.js';
import { roomCounts } from '../lib/plan-for-you.js';
// The planner's working name lives in one place, the deck's state module.
import { PLANNER_NAME } from '../lib/plan-deck.js';
import type { NotificationDecisionView, OwnerPrMediaCoverageView, OwnerPrMediaItemView, OwnerPrMediaView, PlanBoardView, TestChecklistView } from '../lib/board-protocol.js';
import type { PlanClient, PlanBuildJson, PlanViewJson } from '../lib/plan-client.js';
import { mountPlanBoard, type PlanBoardHandle } from './plan-board.js';
import { PlanPictureShelf } from './plan-pictures.js';

/** Detail text shown verbatim on the card face when it is short and
 * single-paragraph; anything longer lives behind the Details disclosure
 * in full. A mechanical length rule — never a semantic summary. */
const DETAIL_FACE_LIMIT = 160;

/** Attention-channel labels — the band a row lives in. */
const ROUTING_LABEL: Readonly<Record<NotificationView['routing'], string>> = {
  fyi: 'FEED',
  'action-required': 'NEEDS GRU',
  'needs-owner': 'FOR YOU',
};

/** Whether the page is out of sight (a background tab, a minimised
 * window): nothing drawn in it counts as seen. */
function pageHidden(): boolean {
  return document.visibilityState !== 'visible';
}

/** Whether a board element is in the page and not inside a hidden one. */
function drawnInPage(node: HTMLElement): boolean {
  return node.isConnected && !node.hidden && node.closest('[hidden]') === null;
}

/** Why the Update button's request was refused: the server's own reason,
 * or `noAnswer` when the request got none. */
/** Text with every number in a reserved two-digit slot (`.num`): a check
 * reading 9 and one reading 10 take the same room, so the pill's lines
 * wrap the same and the bar keeps its height (#714). */
function withNumberSlots(text: string): Node[] {
  const nodes: Node[] = [];
  let from = 0;
  for (const match of text.matchAll(NUMBER_TOKEN)) {
    if (match.index > from) nodes.push(document.createTextNode(text.slice(from, match.index)));
    nodes.push(el('span', 'num', match[0]));
    from = match.index + match[0].length;
  }
  if (from < text.length) nodes.push(document.createTextNode(text.slice(from)));
  return nodes;
}

function updateRefusal(error: unknown, noAnswer: string): string {
  if (!(error instanceof BoardApiError)) return noAnswer;
  return error.detail ?? error.code ?? `HTTP ${error.status}`;
}

/** Truthful lens progress for whole-PR rounds: show what actually ran —
 * including lenses that ran and failed — and name unused lenses instead of
 * counting them as coverage (R9). */
function lensProgressLabel(summary: RoundSummary): string {
  const parts = [`${summary.ran}/${summary.total} lenses ran`];
  if (summary.failures > 0) parts.push(`${summary.failures} failed`);
  if (summary.unused > 0) parts.push(`${summary.unused} not used`);
  if (parts.length === 1) {
    // Clean full-usage round keeps the compact historical label.
    return `${summary.done}/${summary.total} lenses`;
  }
  return parts.join(' · ');
}
import { BoardApiError, type BoardClient, type BoardConnectionState, type BoardSnapshotSource } from '../lib/board-client.js';

/** The FEED notice of a merge GC made by itself (#702, #712), which offers
 * Undo. */
const AUTO_MERGE_MERGED_KIND = 'merge.auto-merged';

/** Where MERGE on one ready row stands. */
interface OwnerMergeState {
  phase: 'idle' | 'asking' | 'busy' | 'merged';
  message: string;
  /** When the question was asked, and what takes it back. */
  askedAt: number;
  expiry: ReturnType<typeof setTimeout> | null;
}

/** A press this soon after the question is the same double click, never an
 * answer to it. */
const OWNER_MERGE_SETTLE_MS = 700;
/** A question nobody answers is taken back. */
const OWNER_MERGE_ASK_MS = 15_000;
/** How long the band says what became of a merge whose row is gone. */
const OWNER_MERGE_OUTCOME_MS = 10_000;
import type { StorageLike } from '../theme.js';
import { el, mustGet } from './dom.js';
import { analyseProposal, droppableKeys, plural, proposalHeadline } from '../lib/lesson-review.js';
import {
  LESSON_FILTERS,
  filterCounts,
  lessonChanges,
  lessonChecks,
  lessonOverview,
  lessonStoryText,
  lessonTally,
  type LessonFilter,
} from './lesson-review-view.js';
import { captureLabel, openCaptureViewer, type CaptureViewerHandle } from './media-viewer.js';
import { RepoOverviewPanel } from './repo-overview.js';
import { settleRail } from './rail-stick.js';
import { CREW_ROWS_FOLDED, countWindow, type CountWindow } from '../lib/count-window.js';
import { BreakRoomPanel } from './break-room.js';
import { watchSteadyPress, type SteadyPress } from './steady-press.js';
import { NUMBER_TOKEN } from './health-row.js';

const ROLE_EMOJI: Readonly<Record<string, string>> = {
  gru: '🧠',
  silas: '📋',
  minion: '🔧',
  perkins: '🔍',
  bob: '🌙',
  margo: '🗺️',
};

const LENS_STATE_LABEL: Readonly<Record<string, string>> = {
  pending: '○',
  live: '◉',
  done: '✓',
  error: '✕',
  unused: '—',
};

function validWakeStamp(stamp: string | null): string | null {
  if (stamp === null || stamp === '') return null;
  const parsed = Date.parse(stamp);
  if (!Number.isFinite(parsed)) return null;
  // Require a full timestamp with a zone; date-times without one use the
  // viewer's local time and date-only values do not identify a zoned instant.
  // Date.parse can also normalize impossible ISO calendar days (for example
  // Feb 30), so validate the date before showing an age; the snapshot remains
  // usable and the UI can say the time is unknown.
  const dateParts =
    /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u.exec(stamp);
  if (dateParts === null) return null;
  const year = Number(dateParts[1]);
  const month = Number(dateParts[2]);
  const day = Number(dateParts[3]);
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  if (
    calendar.getUTCFullYear() !== year ||
    calendar.getUTCMonth() !== month - 1 ||
    calendar.getUTCDate() !== day
  ) {
    return null;
  }
  return stamp;
}

export interface TranscriptOpenRequest {
  readonly file: string;
  readonly label: string;
}

/** The FOR YOU lines for a head's media coverage (docs/PR-MEDIA.md, "When
 * media is owed"): media owed (the diff touches `[capture] paths` with no
 * capture and no skip reason), the shot list's skip reason, and where GC's
 * camera stands. Exported for its tests. */
export function coverageLines(coverage: OwnerPrMediaCoverageView | null): readonly HTMLElement[] {
  if (coverage === null) return [];
  const lines: HTMLElement[] = [];
  if (coverage.state === 'owed') {
    const listed = coverage.paths.slice(0, 3).join(', ');
    const more = coverage.touched - Math.min(coverage.touched, 3, coverage.paths.length);
    lines.push(el(
      'div',
      'lbl board-owner__media-note board-owner__media-note--owed',
      `📸 media owed: ${coverage.touched} changed file${coverage.touched === 1 ? '' : 's'} under [capture] paths (${listed}${more > 0 ? ` +${more} more` : ''}) — no capture and no skip reason`,
    ));
  } else if (coverage.state === 'skipped') {
    lines.push(el('div', 'lbl board-owner__media-note', `📸 no media: ${coverage.skip ?? 'the shot list gives a skip reason'}`));
  } else if (coverage.state === 'unknown') {
    lines.push(el('div', 'lbl board-owner__media-note board-owner__media-note--owed', `📸 media check failed: ${coverage.detail ?? 'see the service log'}`));
    return lines;
  }
  const camera = coverage.camera;
  const detail = coverage.detail;
  if (camera === 'filming') lines.push(el('div', 'lbl board-owner__media-note', '🎬 Gru Command is filming the shot list…'));
  else if (camera === 'pending') {
    lines.push(el('div', 'lbl board-owner__media-note',
      `🎬 Gru Command films the shot list once the head settles${detail === null ? '' : ` (last try: ${detail})`}`));
  } else if (camera === 'failed') {
    lines.push(el('div', 'lbl board-owner__media-note board-owner__media-note--owed', `🎬 Gru Command could not film the shot list: ${detail ?? 'see the service log'}`));
  } else if (camera === 'unconfigured') {
    lines.push(el('div', 'lbl board-owner__media-note', `🎬 ${detail ?? 'the repository declares no [capture] serve, so the shot list is not filmed'}`));
  } else if (camera === null && detail !== null) {
    lines.push(el('div', 'lbl board-owner__media-note board-owner__media-note--owed', `🎬 shot list refused: ${detail}`));
  }
  return lines;
}

/** How long a capture's preview outlives the last card that showed it. */
export const MEDIA_PREVIEW_GRACE_MS = 10 * 60_000;

/** The open capture viewer's line once its card shows different captures. */
export const CAPTURE_VIEWER_STALE_NOTICE = '📸 this card changed while you were looking — close the viewer to see its captures as they stand';

/** One FOR YOU board row's inline state (#745). */
interface BoardRowState {
  readonly surface: 'band' | 'bell';
  readonly planId: string;
  readonly key: string;
  readonly focusPrefix: string;
  open: boolean;
  loading: boolean;
  refreshing: boolean;
  error: string | null;
  refusal: string | null;
  view: PlanViewJson | null;
  build: PlanBuildJson | null;
  turn: 'idle' | 'queued' | 'thinking';
  element: HTMLElement | null;
  handle: PlanBoardHandle | null;
  questionSig: string | null;
  pageSig: string | null;
  summaryKey: string | null;
  draft: { optionId: string | null; note: string } | null;
  timer: ReturnType<typeof setTimeout> | null;
  attempts: number;
}

export class BoardView {
  private readonly mount: HTMLElement;
  private readonly ownerMount: HTMLElement;
  /** The PLANS band (#693 phase 2), right after FOR YOU. */
  private readonly plansMount: HTMLElement;
  private readonly boardNav: HTMLElement;
  /** Cockpit: the command bar's health pill and the KPI cards. */
  private readonly healthMount: HTMLElement;
  /** Update Now counts a pointer press only once it has held still: a
   * double-click on "details" must never press it (#714). */
  private readonly updatePress: SteadyPress;
  private readonly healthSummary: HTMLElement;
  private readonly healthParts: HTMLElement;
  private readonly kpiMount: HTMLElement;
  private readonly agentsCount: HTMLElement;
  /** Managed repository overview (compact rows A) — rendered below the
   * crew list inside the same rail panel. */
  private readonly repoOverview: RepoOverviewPanel;
  /** Crew-rail Break Room: today's lesson + one GIPHY minion GIF. */
  private readonly breakRoom: BreakRoomPanel;
  private readonly notificationBell: HTMLButtonElement;
  private readonly notificationBadge: HTMLElement;
  private readonly notificationPanel: HTMLElement;
  private readonly wakesChip: HTMLElement;
  private readonly onOpenTranscript: (request: TranscriptOpenRequest) => void;
  /** v3: collapsed-by-default job rows. The expanded set loads once from
   * the injected storage (null = session-only) and persists on every
   * operator toggle; a snapshot push re-reads it and never auto-expands. */
  private readonly collapseStorage: StorageLike | null;
  /** Brings Gru's chat into view (ConsoleShell.openChat): "Discuss with
   * Gru" opens it. */
  private readonly openChat: (() => void) | null;
  private readonly expandedJobs: Set<string>;
  /** Rounds whose lens chips the operator revealed (transient per view). */
  private readonly expandedRounds = new Set<string>();
  /** Unique aria-controls ids for lazily built bodies / lens-chip rows. */
  private nextRegionId = 0;
  /** Disposed rows are collapsed by default; the toggle state survives
   * snapshot pushes so a live board does not re-open the graveyard. */
  private disposedExpanded = false;
  /** The last rendered agent list (parent navigation resolves against it
   * and can expand a collapsed section before scrolling). */
  private lastAgents: readonly AgentView[] = [];
  /** Issue #171: verified-historical rows are collapsed behind their own
   * disclosure (past sessions), separate from the disposed graveyard;
   * the toggle state survives snapshot pushes. */
  private historyExpanded = false;
  /** Age counters (lane age, round elapsed, streaming turn age): registered
   * per render and refreshed by one shared ticker. */
  private readonly ageNodes = new Set<HTMLElement>();
  private ageTimer: ReturnType<typeof setInterval> | null = null;
  /** When FOR YOU's rows next change by the clock alone (a no-checks ready
   * row lapsing); the age ticker re-renders the last snapshot then. */
  private ownerLapseAt: number | null = null;
  /** E7: notification receipts + acks ride the board client (optional —
   * the mock feed carries ack-ready rows without a client; rebound on
   * re-pair). */
  private boardClient: BoardClient | null;
  /** Game test checklist waiver forms (issue #746): open/typed reason
   * survive live snapshot pushes; busy prevents double submission. */
  private readonly checklistWaiverStates = new Map<string, {
    open: boolean; reason: string; message: string; busy: boolean; doneMessage?: string;
  }>();
  /** MERGE on a ready row, by job and head: the pressed-once question, the
   * request and its answer survive live snapshot pushes. */
  private readonly ownerMergeStates = new Map<string, OwnerMergeState>();
  /** What became of the last merge, said in the band once its row is gone. */
  private ownerMergeOutcome: string | null = null;
  private ownerMergeOutcomeTimer: ReturnType<typeof setTimeout> | null = null;
  /** Reads MERGE's question and answer out; it outlives the redrawn rows. */
  private readonly ownerMergeLive = el('div', 'board-owner__live');
  /** PR media previews (docs/PR-MEDIA.md): one object URL per capture,
   * fetched once per pairing with the token, and one preview node per
   * surface so a re-render never restarts a playing clip. */
  private readonly mediaUrls = new Map<string, Promise<{ readonly url: string } | { readonly error: string }>>();
  private readonly mediaObjectUrls = new Map<string, string>();
  private readonly mediaNodes = new Map<string, HTMLElement>();
  /** When each capture was last on a card (ms): previews outlive a card that
   * blinks out for a snapshot. */
  private readonly mediaSeen = new Map<string, number>();
  /** The open capture viewer and the card state it was opened on: its
   * previews stay loaded while it is open, and it is told when that card
   * has changed underneath it. */
  private captureViewer: {
    readonly handle: CaptureViewerHandle;
    readonly prId: string;
    readonly headSha: string;
    readonly ids: readonly string[];
  } | null = null;
  /** Lesson proposal rows' UI state by notification id, shared by the band
   * and the bell and kept across snapshot re-renders (review disclosure,
   * fetched review, in-flight decision, last refusal). Pruned when the
   * proposal leaves FOR YOU; cleared on re-pair. */
  private readonly proposalStates = new Map<string, ProposalRowState>();
  /** The review sheet (one modal dialog, made on first open): which
   * proposal it shows and the state its content was drawn from. */
  private lessonSheet: { readonly dialog: HTMLDialogElement; forId: string | null; key: string | null } | null = null;
  /** Decision boards shown inline in FOR YOU (#745): one row's open state,
   * lazily read board view and build view, and the mounted board element
   * kept across snapshot pushes while its question and build read the same. */
  private planClient: PlanClient | null = null;
  private readonly boardStates = new Map<string, BoardRowState>();
  /** Where a board row sat when it left the snapshot holding the focus (in
   * its board in the row, or in its wide view over the page): the next
   * render lands focus on a control there, never on the page itself. */
  private boardFocusLost: { readonly surface: 'band' | 'bell'; readonly index: number } | null = null;
  private readonly boardViews = new Map<string, PlanViewJson>();
  private boardShelfInstance: PlanPictureShelf | null = null;
  /** Bumped on every re-pair: work started for an older client never
   * changes state, re-renders, or posts through the new one. */
  private clientGeneration = 0;
  /** The Update button (board-update.ts): the update this page started
   * and is following, its poll timer and its follow deadline. Reset on
   * re-pair: a new pairing may be another service. */
  private updateFollow: UpdateFollow = UPDATE_IDLE;
  private updateTimer: ReturnType<typeof setTimeout> | null = null;
  private updateDeadline = 0;
  /** Reloads the page into the new board once the update is done. */
  private reloadPage: () => void = () => location.reload();
  /** Toast + browser-notification surface (E7). */
  private onToast: ((notification: NotificationView) => (() => boolean) | void) | null = null;
  private snapshot: BoardSnapshot | null = null;
  /** Actions and receipts are live only for a snapshot from the currently bound client. */
  private snapshotIsCurrent = false;
  /** The board socket was lost (stale, reconnecting, offline) and has not
   * reopened: an HTTP catch-up during the outage is still last-known. */
  private socketLost = false;
  /** Invalidates work started before a same-client disconnect, even if the
   * reconnect snapshot arrives before that work's HTTP reply. */
  private snapshotFreshnessGeneration = 0;
  private snapshotRevision = 0;
  private unavailableReason: string | null = null;
  /** ONE sections derivation per render (classification truth is shared
   * by the shortcut strip and the section bodies — computed from the SAME
   * stopped/live-worker inputs so they can never disagree). */
  private currentSections: ReturnType<typeof boardSections> | null = null;
  /** The PLANS band's plans for the snapshot being drawn: one derivation
   * per render, read by the band, its shortcut and the Empty row. */
  private currentPlans: PlansBandList<PlanBoardView> | null = null;
  /** The job the page's address asks to open (`/?job=<id>`), until the
   * first snapshot has opened it. */
  private jobToOpen: string | null = typeof location === 'undefined' ? null : jobAsked(location.search);
  /** A job the address asked for that the board does not hold: said in
   * words under the top of the jobs list. */
  private missingJob: string | null = null;
  /** The per-render signal maps a nested megaminion row reads (the same
   * maps its parent's section passed to the parent row). */
  private jobSignals: {
    readonly unacked: ReadonlyMap<string, number>;
    readonly stoppedWorkers: ReadonlyMap<string, WorkerStopView>;
  } | null = null;
  /** D3: older receipt pages fetched on demand (merged into FEED). */
  private extraReceipts: NotificationView[] = [];
  /** Unique ids for "Gru's pick" tags (see pickTag). */
  private pickTagSeq = 0;
  /** Whether the crew rail shows every row instead of scrolling. */
  private crewExpanded = false;
  /** Whether the health pill shows its calm readings (remembered per browser). */
  private healthDetailsOpen = readHealthDetailsPref();
  /** Open Details disclosures, keyed by notification id — a snapshot push
   * never collapses what the operator opened. */
  private readonly openNotificationDetails = new Set<string>();
  /** Answered owner cards whose "What you were asked" recap is open. */
  private readonly openNotificationRecaps = new Set<string>();
  /** Authoritative rows returned by a decision submission, applied until
   * the next snapshot carries the same state. */
  private readonly decisionOverrides = new Map<string, NotificationView>();
  /** In-flight decision submissions, keyed by notification id and SHARED
   * by the band and the bell: a live push mid-submit re-renders the same
   * phase on both surfaces, no duplicate action can start anywhere, and
   * the refusal or unconfirmed message survives the push (it lives here,
   * never in the DOM). Entries are generation-scoped — a re-pair drops
   * work begun for the old client. */
  private readonly decisionSubmissions = new Map<string, DecisionSubmission>();
  /** FOR YOU "Add context or ask": each row's box and draft, shared by the
   * band and the bell (a push rebuilds both and keeps the words). */
  private readonly forYouAsk: ForYouAsk;
  private receiptsNextOffset = 0;
  private receiptsLoading = false;
  private receiptsExhausted = false;
  /** Owner notification ids seen in the panel; every pending owner stop,
   * including informational destructive-op asks, earns a bell badge. */
  private readonly seenOwnerIds = new Set<string>();
  /** E7: display receipts already sent (id → surfaces sent). */
  private readonly sentShown = new Map<string, Set<string>>();
  /** Display receipts held while the page is not visible (a background
   * tab, a minimised window), each with how to tell whether its card is
   * still drawn when the page is seen again (#702: a receipt starts the
   * first day of automatic merging). */
  private readonly heldShown = new Map<string, { readonly notification: NotificationView; readonly surface: string; readonly drawn: () => boolean }>();
  /** E7: notification ids previously seen (new arrivals toast). */
  private readonly knownNotificationIds = new Set<string>();
  /** v4.1/v5: the SETTLED rolling window — now reversible (3-preview). */
  private settledExpanded = false;
  /** Compact section disclosures (owner approval j-1064): session state,
   * preserved across ordinary live snapshot pushes so a push never
   * reopens a section or resets the operator's view. */
  private inFlightExpanded = false;
  private pipelineExpanded = false;
  private forGruExpanded = false;
  private coldExpanded = false;
  /** Binned rows inside COLD stay behind their own explicit disclosure
   * (default view hides them; the head count still carries them). */
  private binnedExpanded = false;
  /** v5: job ids already on screen (new rows slide in; old ones do not). */
  private readonly knownJobIds = new Set<string>();
  private firstJobsRender = true;
  /** FOR YOU: the older pending tail lives behind the expander
   * (session-expanded, like the SETTLED window). */
  private ownerExpanded = false;

  constructor(
    onOpenTranscript: (request: TranscriptOpenRequest) => void,
    boardClient: BoardClient | null = null,
    collapseStorage: StorageLike | null = null,
    openChat: (() => void) | null = null,
  ) {
    this.openChat = openChat;
    this.forYouAsk = new ForYouAsk({
      rerender: () => this.rerenderNotifications(),
      openChat: () => this.openChatComposer(),
      clock: formatClockTime,
    });
    this.mount = mustGet('board-jobs');
    this.ownerMount = mustGet('board-owner');
    document.addEventListener('visibilitychange', () => this.releaseHeldShown());
    // The PLANS band sits right after FOR YOU; it is the board's own
    // element, hidden until a snapshot carries a plan.
    this.plansMount = el('section', 'board-band board-band--plans');
    this.plansMount.id = 'board-plans';
    this.plansMount.hidden = true;
    this.plansMount.setAttribute('aria-labelledby', 'board-plans-head');
    this.ownerMount.after(this.plansMount);
    this.boardNav = mustGet('board-nav');
    // Splitter drags and chat collapse change the strip's width WITHOUT a
    // window resize; a wrapping strip changes height while the sticky
    // offsets would keep the prior measurement. Re-measure on actual size
    // changes (Perkins r3 warning). Absent in non-DOM test shims.
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(() => this.measureNav());
      observer.observe(this.boardNav);
    }
    this.healthMount = mustGet('command-health');
    this.updatePress = watchSteadyPress(
      this.healthMount.parentElement ?? this.healthMount,
      () => this.healthMount.querySelector<HTMLElement>('.command-health__update'),
      window,
    );
    this.healthSummary = mustGet('command-health-summary');
    this.healthParts = mustGet('command-health-parts');
    this.kpiMount = mustGet('board-kpis');
    this.agentsCount = mustGet('rail-agents-count');
    this.repoOverview = new RepoOverviewPanel(mustGet('board-repos'), {
      ageNode: (className, since, prefix, suffix) => this.ageNode(className, since, prefix, suffix),
    });
    this.breakRoom = new BreakRoomPanel(mustGet('board-break-room'), { storage: collapseStorage });
    this.notificationBell = mustGet<HTMLButtonElement>('notification-bell');
    this.notificationBadge = mustGet('notification-badge');
    this.notificationPanel = mustGet('notification-panel');
    this.wakesChip = mustGet('board-wakes');
    this.onOpenTranscript = onOpenTranscript;
    this.boardClient = boardClient;
    this.collapseStorage = collapseStorage;
    this.expandedJobs = collapseStorage === null ? new Set() : loadExpandedJobs(collapseStorage);
    // The strip's measured height feeds the sticky offsets; re-measure on
    // viewport changes so wrapped rows never cover a focused target.
    window.addEventListener('resize', () => this.measureNav());
    this.notificationBell.addEventListener('click', () => {
      this.notificationPanel.hidden = !this.notificationPanel.hidden;
      this.notificationBell.dataset.open = String(!this.notificationPanel.hidden);
      if (!this.notificationPanel.hidden) {
        // Opening the panel proves display only against a current snapshot.
        this.markNotificationPanelShown(this.snapshot?.notifications ?? []);
      }
    });
  }

  /** FOR YOU "Ask Gru": the chat console's one method the board calls to
   * send the owner's words about a row (main binds ChatClient.ask). */
  bindChatAsk(ask: ChatAsk | null): void {
    this.forYouAsk.bind(ask);
  }

  /** E7: wire the live toast surface (main wires toasts + browser
   * notifications after construction). A handler that returns whether its
   * toast is still on screen earns the `web-toast` receipt; one that
   * returns nothing proves no display. */
  setToastHandler(handler: (notification: NotificationView) => (() => boolean) | void): void {
    this.onToast = handler;
  }

  /** The plan client for FOR YOU's inline decision boards (#745), rebound
   * on every pairing beside the board client. */
  setPlanClient(client: PlanClient | null): void {
    this.planClient = client;
    this.resetBoardRows();
  }

  /** Drop every inline board's loaded view and mounted element (re-pair). */
  private resetBoardRows(): void {
    for (const state of this.boardStates.values()) {
      if (state.timer !== null) clearTimeout(state.timer);
      state.handle?.destroy();
    }
    this.boardStates.clear();
    this.boardViews.clear();
    this.boardShelfInstance?.dispose();
    this.boardShelfInstance = null;
  }

  /** The picture shelf the inline boards share: the plan's existing
   * Pictures store, served by its authenticated routes on demand. */
  private boardShelf(): PlanPictureShelf {
    if (this.boardShelfInstance !== null) return this.boardShelfInstance;
    this.boardShelfInstance = new PlanPictureShelf({
      pictures: (planId) => this.boardViews.get(planId)?.pictures ?? [],
      load: (planId, key, version, theme) => {
        if (this.planClient === null) return Promise.reject(new Error('This page cannot fetch pictures.'));
        return this.planClient.picture(planId, key, version, theme);
      },
      notes: (planId) => this.boardViews.get(planId)?.notes ?? [],
      addPictureNote: async (planId, text, on) => {
        if (this.planClient === null) throw new Error('This page cannot add notes.');
        await this.planClient.addNote(planId, text, on);
        await this.reloadBoardPlan(planId);
      },
      canReact: (planId) => {
        const view = this.boardViews.get(planId);
        return view !== undefined && view.plan.status === 'planning';
      },
      revision: (planId) => this.boardViews.get(planId)?.blueprint?.revision ?? 0,
      reactOffWords: (planId, _place, picture) => {
        const view = this.boardViews.get(planId);
        if (view === undefined) return 'Reactions are off on this picture now.';
        if (view.plan.status === 'archived') return 'This plan is archived: reactions are read only.';
        const latest = (view.pictures ?? []).filter((candidate) => candidate.key === picture.key).reduce((most, candidate) => Math.max(most, candidate.version), 0);
        if (picture.version < latest) return 'This is an older version of the picture. React on the latest version.';
        return 'Reactions are off on this picture now.';
      },
    });
    return this.boardShelfInstance;
  }

  /** Read a plan's view again after an inline board note was added, and keep
   * every open row of that plan on the newest notes. */
  private async reloadBoardPlan(planId: string): Promise<void> {
    const client = this.planClient;
    if (client === null) return;
    const generation = this.clientGeneration;
    try {
      const [view, build] = await Promise.all([client.view(planId), client.build(planId)]);
      if (generation !== this.clientGeneration) return;
      this.boardViews.set(planId, view);
      for (const state of this.boardStates.values()) {
        if (state.view?.plan.id !== planId) continue;
        state.view = view;
        state.build = build;
        state.turn = view.turn?.state ?? state.turn;
      }
      this.boardShelfInstance?.refreshAll();
      this.rerenderOwner();
    } catch {
      /* the row keeps its last read; the next open tries again */
    }
  }

  private boardStateOf(row: OwnerPlanRow, surface: 'band' | 'bell'): BoardRowState {
    const slot = `${surface}:${row.actionId}`;
    let state = this.boardStates.get(slot);
    if (state === undefined) {
      const key = row.board?.key ?? '';
      state = {
        surface, planId: row.plan.id, key,
        focusPrefix: `board:${surface}:${row.plan.id}:${key}`,
        open: false, loading: false, refreshing: false, error: null, refusal: null,
        view: null, build: null, turn: 'idle', element: null, handle: null,
        questionSig: null, pageSig: null, summaryKey: null, draft: null, timer: null, attempts: 0,
      };
      this.boardStates.set(slot, state);
    }
    return state;
  }

  /** Drop every inline board whose plan or board row left the snapshot, so a
   * row that goes (answered, archived, taken back) leaves no stale state. */
  private pruneBoardRows(snapshot: BoardSnapshot): void {
    const keep = new Set<string>();
    for (const plan of snapshot.plans ?? []) {
      for (const board of plan.boards ?? []) {
        keep.add(`band:owner-plan-board:${plan.id}:${board.key}`);
        keep.add(`bell:owner-plan-board:${plan.id}:${board.key}`);
      }
    }
    const active = document.activeElement;
    for (const [slot, state] of [...this.boardStates]) {
      if (keep.has(slot)) continue;
      if (state.timer !== null) clearTimeout(state.timer);
      if (state.handle !== null && active instanceof HTMLElement && state.handle.root.contains(active)) {
        const row = state.element?.closest<HTMLElement>('.board-owner__row') ?? null;
        const index = row?.parentElement ? [...row.parentElement.children].indexOf(row) : 0;
        this.boardFocusLost = { surface: state.surface, index: Math.max(0, index) };
      }
      state.handle?.destroy();
      this.boardStates.delete(slot);
    }
  }

  /** A board row that left with the focus (approved in its wide view, say)
   * hands it to the row now in its place, else the nearest one before it,
   * else the band's own controls, else its heading: never to the page. A
   * control something else already restored keeps it. */
  private landBoardFocus(): void {
    const lost = this.boardFocusLost;
    this.boardFocusLost = null;
    if (lost === null) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active.isConnected) return;
    const surface = lost.surface === 'band' ? this.ownerMount : mustGet('notification-list');
    const list = surface.querySelector<HTMLElement>(lost.surface === 'band' ? '.board-owner__rows' : '.board-notification-section--for-you');
    const items = list === null ? [] : [...list.children].filter((node): node is HTMLElement => node instanceof HTMLElement);
    for (const item of [...items.slice(lost.index), ...items.slice(0, lost.index).reverse(), surface]) {
      const control = firstControlIn(item);
      if (control !== null) {
        control.focus({ preventScroll: true });
        return;
      }
    }
    const head = lost.surface === 'band' ? this.ownerMount.querySelector<HTMLElement>('#board-owner-head') : mustGet('notification-bell');
    if (head === null) return;
    if (lost.surface === 'band') head.tabIndex = -1;
    head.focus({ preventScroll: true });
  }

  private summaryKeyOf(row: OwnerPlanRow): string {
    return JSON.stringify([
      row.plan.blueprintRevision, row.plan.updatedAt, row.plan.shape, row.plan.build ?? null, row.plan.openQuestions,
      row.board?.key ?? '', row.board?.question ?? '', row.board?.optionCount ?? 0,
      row.board?.recommendedLabel ?? '', row.board?.askedAt ?? '', row.board?.releaseCount ?? 0,
    ]);
  }

  private clearBoardTimer(state: BoardRowState): void {
    if (state.timer !== null) clearTimeout(state.timer);
    state.timer = null;
  }

  /** While Margo's turn runs, read the plan and build view again until it
   * ends (never a timer while idle): after 2 s, then 3 s and 4 s, then every
   * 5 s, for about five minutes (#745 review). Her reply also changes the
   * row's summary on the next snapshot push, which reads the board at once;
   * this is the fallback, not the main signal. */
  private scheduleBoardTurn(row: OwnerPlanRow, state: BoardRowState): void {
    this.clearBoardTimer(state);
    if (!state.open || state.turn === 'idle' || state.attempts >= 60) return;
    state.timer = setTimeout(() => {
      state.timer = null;
      if (!state.open || this.boardStates.get(`${state.surface}:${row.actionId}`) !== state) return;
      state.attempts += 1;
      void this.loadBoard(row, state);
    }, Math.min(5_000, 2_000 + state.attempts * 1_000));
  }

  /** Read one board's plan view and build view on demand. Always refetches
   * on expand/reopen, and keeps an already mounted board in place while the
   * fresh state arrives so typing and focus survive. */
  private async loadBoard(row: OwnerPlanRow, state: BoardRowState): Promise<void> {
    const client = this.planClient;
    if (client === null) {
      state.error = 'This page cannot read the board: pair it again.';
      this.rerenderOwner();
      return;
    }
    const generation = this.clientGeneration;
    const first = state.view === null || state.build === null;
    state.refreshing = true;
    state.error = null;
    if (first && state.open) {
      state.loading = true;
      this.rerenderOwner();
    }
    try {
      const [view, build] = await Promise.all([client.view(row.plan.id), client.build(row.plan.id)]);
      if (generation !== this.clientGeneration) return;
      state.loading = false;
      state.refreshing = false;
      state.view = view;
      state.build = build;
      state.turn = view.turn?.state ?? 'idle';
      state.summaryKey = this.summaryKeyOf(row);
      this.boardViews.set(row.plan.id, view);
      if (state.turn === 'idle') state.attempts = 0;
      this.rerenderOwner();
      this.scheduleBoardTurn(row, state);
    } catch (error) {
      if (generation !== this.clientGeneration) return;
      state.loading = false;
      state.refreshing = false;
      state.error = error instanceof Error ? error.message : String(error);
      this.rerenderOwner();
    }
  }

  /** Expand or fold a FOR YOU board row; opening always reads the plan view
   * and build view again, never trusting a cache from an earlier turn. */
  private async toggleBoard(row: OwnerPlanRow, state: BoardRowState): Promise<void> {
    state.open = !state.open;
    if (!state.open) {
      this.clearBoardTimer(state);
      this.rerenderOwner();
      return;
    }
    state.summaryKey = this.summaryKeyOf(row);
    state.attempts = 0;
    state.error = null;
    this.rerenderOwner();
    await this.loadBoard(row, state);
  }

  private boardOptionsFor(row: OwnerPlanRow, state: BoardRowState, question: NonNullable<PlanViewJson['questions'][number]>): Parameters<typeof mountPlanBoard>[1] {
    const view = state.view!;
    const build = state.build!;
    return {
      planId: row.plan.id,
      planName: row.plan.name,
      question,
      document: view.blueprint?.format === 2 ? view.blueprint.document : null,
      build,
      revision: view.blueprint?.revision ?? null,
      turn: state.turn,
      archived: view.plan.status === 'archived',
      focusPrefix: state.focusPrefix,
      wider: true,
      ...(question.status === 'open' && state.draft !== null ? { draft: state.draft } : {}),
      onDraft: (draft) => { state.draft = { optionId: draft.optionId, note: draft.note }; },
      initialError: state.refusal,
      onErrorChange: (message) => { state.refusal = message; },
      pictures: this.boardShelf(),
      onApprove: async (input) => {
        if (this.planClient === null) throw new Error('This page cannot approve a plan.');
        try {
          const result = await this.planClient.approveBuild(row.plan.id, input);
          state.refusal = null;
          state.draft = null;
          this.boardClient?.wake();
          return result;
        } catch (error) {
          state.refusal = error instanceof Error ? error.message : String(error);
          // Read the newest card and build view again so the refusal lands
          // on the current wording, with the owner's note and choice kept.
          await this.loadBoard(row, state);
          throw error;
        }
      },
      onAsk: async (text) => {
        if (this.planClient === null) throw new Error('This page cannot message the planner.');
        const sent = await this.planClient.say(row.plan.id, text, question.key);
        state.turn = sent.turn.state;
        state.attempts = 0;
        this.boardClient?.wake();
        this.rerenderOwner();
        this.scheduleBoardTurn(row, state);
      },
      onHistory: () => {
        if (this.planClient === null) return Promise.reject(new Error('This page cannot read board history.'));
        return this.planClient.boardHistory(row.plan.id, question.key);
      },
    };
  }

  /** The mounted inline board for one row, updated in place while its card
   * wording stays the same (keeping typing and focus), and remounted with
   * the kept draft when the card is reworded. */
  private boardElement(row: OwnerPlanRow, state: BoardRowState, question: NonNullable<PlanViewJson['questions'][number]>): HTMLElement {
    const view = state.view!;
    const build = state.build!;
    const questionSig = JSON.stringify([question.cardRevision, question.status, question.answer, question.note, question.card]);
    const pageSig = JSON.stringify([
      build.revision, build.sha256, build.shape, build.repo, build.blueprintFile.current,
      build.holds, build.limits, build.heists, build.dropped, build.approvals, build.status?.summary ?? null,
      view.plan.status, view.blueprint?.revision ?? null, state.turn,
    ]);
    const optionsNow = this.boardOptionsFor(row, state, question);
    if (state.element !== null && state.handle !== null && state.questionSig === questionSig) {
      if (state.pageSig !== pageSig) state.handle.update(optionsNow);
      state.pageSig = pageSig;
      return state.element;
    }
    state.handle?.destroy();
    const host = el('div', 'board-owner__board-mount');
    const handle = mountPlanBoard(host, optionsNow);
    state.element = host;
    state.handle = handle;
    state.questionSig = questionSig;
    state.pageSig = pageSig;
    return host;
  }

  /** Tests replace the page reload that follows a finished update. */
  setReloadHandler(handler: () => void): void {
    this.reloadPage = handler;
  }

  /** E7: bind the board client (receipts + acks) — rebound on re-pair.
   * Receipt paging is per-connection state: a re-pair must not surface the
   * previous server's fetched receipts or resume its pagination cursor. */
  bindClient(client: BoardClient): void {
    this.boardClient = client;
    this.clientGeneration += 1;
    this.resetOwnerMerges();
    this.resetMedia();
    this.resetBoardRows();
    this.stopUpdateFollow();
    this.updateFollow = UPDATE_IDLE;
    this.socketLost = false;
    for (const [id, state] of this.proposalStates) {
      if (state.pendingDecision === null) {
        this.invalidateProposalState(state);
        this.proposalStates.delete(id);
        continue;
      }
      // The old client may still deliver a submitted decision after re-pair.
      // Keep its choice as the only retryable action until the new server
      // confirms what happened; an opposite POST must never race it.
      this.invalidateProposalState(state, true);
      state.message ??= `${CHOICE_WORDS[state.pendingDecision].maybe} may have been recorded. The other choices are locked until the server confirms the outcome.`;
    }
    this.decisionSubmissions.clear();
    this.decisionOverrides.clear();
    this.sentShown.clear();
    this.extraReceipts = [];
    this.receiptsNextOffset = 0;
    this.receiptsExhausted = false;
    this.receiptsLoading = false;
    this.snapshotIsCurrent = false;
    if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
  }

  render(snapshot: BoardSnapshot, source: BoardSnapshotSource = 'http'): void {
    this.unavailableReason = null;
    this.snapshotIsCurrent = true;
    this.snapshotRevision += 1;
    this.renderSnapshot(snapshot, source);
  }

  markUnavailable(message: string): void {
    this.unavailableReason = message;
    if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
  }

  /** The board socket's state (the board client's connection events). Lost
   * on stale, reconnecting or offline; found again only when it reopens —
   * an HTTP snapshot fetched while it is down never makes the board live. */
  setSocketState(state: BoardConnectionState): void {
    const lost = state === 'open' ? false : state === 'stale' || state === 'reconnecting' || state === 'offline' ? true : this.socketLost;
    if (lost === this.socketLost) return;
    this.socketLost = lost;
    if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
  }

  /** The snapshot on screen is last-known: the board is unavailable, its
   * socket is lost, or no fresh snapshot arrived since a re-pair. Surfaces
   * that would otherwise claim calm (the health pill, the Gru queue lines)
   * say so. */
  private lastKnown(): boolean {
    return this.unavailableReason !== null || this.socketLost || !this.snapshotIsCurrent;
  }

  /** A disconnected board cannot authorize actions from its last-known snapshot. */
  markSnapshotStale(): void {
    if (!this.snapshotIsCurrent) return;
    this.snapshotIsCurrent = false;
    this.snapshotFreshnessGeneration += 1;
    // A question asked of a board that is now stale is taken back.
    for (const state of this.ownerMergeStates.values()) {
      if (state.phase === 'asking') this.setOwnerMerge(state, 'idle', '');
    }
    for (const state of this.proposalStates.values()) {
      // A submitted decision stays locked. Retire review work begun against
      // stale text, but preserve an ambiguous submitted choice as the only
      // retryable action until its outcome is reconciled.
      if (state.decisionSubmitting) continue;
      this.invalidateProposalState(state, state.pendingDecision !== null);
    }
    if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
  }

  private invalidateProposalState(state: ProposalRowState, preservePendingDecision = false): void {
    state.loadGeneration += 1;
    state.actionGeneration += 1;
    state.loadController?.abort();
    state.loadController = null;
    state.loading = null;
    state.review = null;
    state.inFlight = null;
    state.decisionSubmitting = false;
    if (!preservePendingDecision) state.pendingDecision = null;
    if (!preservePendingDecision && state.recorded !== 'keep') state.submittedDrop = null;
    state.loadFailed = false;
    if (state.recorded === null && !preservePendingDecision) state.message = null;
    // An open review sheet stays open across a connection blip: it shows
    // "refreshing" with every choice locked, and the next fresh snapshot
    // reads the review again. A re-pair drops the row state, which closes it.
  }

  private renderSnapshot(snapshot: BoardSnapshot, source: BoardSnapshotSource | 'local' = 'local'): void {
    // The RAW snapshot is kept; decision overrides are DERIVED per render,
    // so a stale override can never compound across pushes (the override
    // dies the moment the snapshot carries the recorded state).
    const effective = this.withDecisionOverrides(snapshot);
    const previous = this.snapshot;
    this.snapshot = snapshot;
    this.pruneMedia(snapshot);
    this.pruneOwnerMerges(snapshot);
    // Submissions end only when an authoritative snapshot carries an
    // outcome, removes the row, or an HTTP refresh after an option-state refusal
    // proves the current state (even when it matches the old content).
    for (const [id, submission] of [...this.decisionSubmissions]) {
      const row = snapshot.notifications.find((notification) => notification.id === id);
      const optionsReconciled =
        source === 'http' &&
        submission.reconcileAfterSnapshotRevision !== null &&
        this.snapshotRevision > submission.reconcileAfterSnapshotRevision;
      if (row === undefined || row.resolvedAt !== null || (row.decidedAt !== null && row.decidedAt !== undefined) || optionsReconciled) {
        this.decisionSubmissions.delete(id);
      }
    }
    const pendingProposals = new Set(
      ownerRows(effective).filter((row) => row.kind === 'proposal').map((row) => row.notification.id),
    );
    for (const [id, state] of this.proposalStates) {
      if (!pendingProposals.has(id)) {
        this.invalidateProposalState(state);
        this.proposalStates.delete(id);
      }
    }
    // Focus preservation across live pushes: the control the operator was
    // on keeps its place (stable focus keys), so a snapshot update never
    // steals focus or resets a disclosure mid-interaction. Every restore in
    // a render focuses with preventScroll: a plain focus() scrolls the
    // control into view, so an owner who scrolled away from FOR YOU was
    // pulled back to it on every push (#791).
    const focusKey = this.captureFocusKey();
    const ownerFocus = captureOwnerFocusKey(this.ownerMount);
    // A FOR YOU box being typed in keeps its words, caret and focus.
    const askFocus = this.forYouAsk.capture([this.ownerMount, mustGet('notification-list')]);
    this.pruneAskDrafts(effective);
    this.currentSections = null; // one fresh derivation per render
    this.currentPlans = null;
    this.pruneBoardRows(effective);
    this.renderOwnerActions(effective);
    this.renderPlans(effective);
    this.syncLessonSheet();
    this.renderHealth(effective);
    this.renderKpis(effective);
    this.renderNav(effective);
    this.renderJobs(effective);
    this.restoreFocusKey(focusKey);
    this.renderAgents(effective.agents);
    this.repoOverview.render(effective.repoOverview);
    this.breakRoom.render(effective.breakRoom);
    this.renderNotifications(effective);
    restoreOwnerFocusKey(ownerFocus, this.ownerMount);
    this.forYouAsk.restore(askFocus);
    this.landBoardFocus();
    this.surfaceNewNotifications(previous, effective.notifications);
    // A link to one job (`/?job=<id>`, the Plan page's link to a heist
    // that stopped): the first snapshot opens it, if the board has it.
    if (this.jobToOpen !== null) {
      const jobId = this.jobToOpen;
      this.jobToOpen = null;
      this.revealJob(jobId);
    }
  }

  /** Apply decision overrides until the next authoritative snapshot
   * carries the same state — the server's reply IS authoritative, and the
   * snapshot replaces it as soon as it arrives. */
  private withDecisionOverrides(snapshot: BoardSnapshot): BoardSnapshot {
    if (this.decisionOverrides.size === 0) return snapshot;
    const byId = new Map(snapshot.notifications.map((row) => [row.id, row]));
    let changed = false;
    for (const [id, override] of [...this.decisionOverrides]) {
      const current = byId.get(id);
      if (current === undefined) continue; // keep until the row is seen again
      if (current.decidedAt !== null && current.decidedAt !== undefined) {
        this.decisionOverrides.delete(id); // the snapshot now carries it
        continue;
      }
      byId.set(id, override);
      changed = true;
    }
    return changed ? { ...snapshot, notifications: [...byId.values()] } : snapshot;
  }

  // ------------------------------------------------------------------
  // Sticky section shortcut strip (owner approval j-1064)
  // ------------------------------------------------------------------

  /** One compact sticky row of labelled, uncapped counts that jumps to
   * each section. Every section always exists (empty sections carry a
   * compact empty state), so every shortcut has a valid labelled target. */
  private renderNav(snapshot: BoardSnapshot): void {
    // SAME worker-aware derivation as the section bodies (one source per
    // render): a fresh worker on an old lane moves the band in both the
    // counts and the rows, never in one alone.
    const sections = this.sectionsFor(snapshot);
    const nav = this.boardNav;
    nav.hidden = false;
    nav.replaceChildren();
    for (const row of sectionNav(sections.counts, sections.pipelineAvailable, sections.mailboxAvailable, this.plansFor(snapshot))) {
      const link = document.createElement('a');
      link.className = 'board-nav__link';
      link.href = row.href;
      link.dataset.nav = row.id;
      link.dataset.focusKey = `nav:${row.id}`;
      link.append(
        el('span', 'board-nav__label', row.label),
        el('span', 'board-nav__count', row.counted ? String(row.count) : '—'),
      );
      link.title = row.counted
        ? `${row.label}: ${row.count} — jump to section`
        : `${row.label}: not hosted on this server`;
      if (row.id === 'for-gru' && this.unavailableReason !== null) link.title = `${row.label}: last-known count — current mailbox unavailable`;
      if (row.id === PLANS_NAV_ID && !row.counted) link.title = `${row.label}: the plans could not be read — jump to section`;
      // The number counts what the band lists; its name says what that is.
      if (row.words !== undefined) {
        link.title = `${row.label}: ${row.words} — jump to section`;
        link.setAttribute('aria-label', `${row.label} ${row.count}: ${row.words}`);
      }
      nav.append(link);
    }
    this.measureNav();
  }

  /** Focus key of the control the operator is on (inside the job list,
   * the PLANS band or the strip), or null when focus is elsewhere. */
  private captureFocusKey(): string | null {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return null;
    if (!this.mount.contains(active) && !this.boardNav.contains(active) && !this.plansMount.contains(active)) return null;
    return active.dataset.focusKey ?? null;
  }

  /** The section a job currently lives in, resolved from the SAME
   * per-render derivation the sections were rendered from (works even
   * when the job's row is inside a collapsed/count-only section and no
   * DOM node exists to walk). */
  private sectionOfJob(jobId: string): string | null {
    const sections = this.currentSections;
    if (sections === null) return null;
    for (const [band, entries] of sections.bands) {
      if (entries.some((entry) => entry.job.id === jobId)) {
        // needs-you renders as the FOR GRU section; every other band name
        // is the section id.
        return band === 'needs-you' ? 'for-gru' : band;
      }
    }
    return null;
  }

  /** The job owning a round (round focus keys must resolve a section even
   * when the round control itself is gone). */
  private jobIdOfRound(roundId: string): string | null {
    for (const repo of this.snapshot?.repos ?? []) {
      for (const job of repo.jobs) {
        if (job.rounds.some((round) => round.id === roundId)) return job.id;
      }
    }
    return null;
  }

  private restoreFocusKey(key: string | null): void {
    if (key === null) return;
    for (const node of [
      ...this.mount.querySelectorAll<HTMLElement>('[data-focus-key]'),
      ...this.plansMount.querySelectorAll<HTMLElement>('[data-focus-key]'),
      ...this.boardNav.querySelectorAll<HTMLElement>('[data-focus-key]'),
    ]) {
      if (node.dataset.focusKey === key) {
        node.focus({ preventScroll: true });
        return;
      }
    }
    // The PLANS band and its shortcut come and go with the plans (every
    // other shortcut always exists): a plan that left the band hands the
    // focus to All plans, on the band or, with no open plan, on the PLANS
    // pill in the Empty row (both carry the `plans:all` key, so a focus on
    // one moves to the other above); with no PLANS at all it goes to the
    // next shortcut along, IN FLIGHT.
    if (key === `nav:${PLANS_NAV_ID}` || key.startsWith('plans:')) {
      const all = this.plansMount.querySelector<HTMLElement>('.board-plans__all') // a hidden band is empty
        ?? this.mount.querySelector<HTMLElement>(`#${PLANS_FOLDED_ID}`);
      (key.startsWith('plans:') && all !== null ? all : this.boardNav.querySelector<HTMLElement>('.board-nav__link[data-nav="in-flight"]'))?.focus({ preventScroll: true });
      return;
    }
    // The exact control is gone. Focus must land somewhere intentional,
    // never on <body> (Perkins r1 blocker 7 / r2 warning): a section
    // disclosure that disappeared falls back to its ALWAYS-PRESENT
    // shortcut in the sticky strip; a job or round control that vanished
    // resolves its OWNING SECTION from the same snapshot-derived
    // classification the render used (correct even for a job inside a
    // collapsed section with no DOM row), then falls back to that
    // section's disclosure toggle (if it has one) and finally its
    // shortcut — one gesture away, never an unrelated section.
    const sectionKey = /^section:([a-z-]+)$/u.exec(key);
    if (sectionKey !== null) {
      // The binned disclosure lives INSIDE COLD but carries its own focus
      // key; if it vanished mid-render, focus falls back to the COLD
      // shortcut, never <body>.
      const navId = sectionKey[1] === 'cold-binned' ? 'cold' : sectionKey[1];
      this.boardNav.querySelector<HTMLElement>(`.board-nav__link[data-nav="${navId}"]`)?.focus({ preventScroll: true });
      return;
    }
    let jobId: string | null = null;
    const jobKey = /^job:(.+)$/u.exec(key);
    const roundKey = /^round:(.+)$/u.exec(key);
    if (jobKey !== null && jobKey[1] !== undefined) jobId = jobKey[1];
    else if (roundKey !== null && roundKey[1] !== undefined) jobId = this.jobIdOfRound(roundKey[1]);
    if (jobId === null) return;
    const section = this.sectionOfJob(jobId);
    if (section !== null) {
      const toggle = this.mount.querySelector<HTMLElement>(
        `.board-band[data-section="${section}"] .board-band__more`,
      );
      if (toggle !== null && toggle.getAttribute('aria-expanded') === 'false') {
        toggle.focus({ preventScroll: true });
        return;
      }
      const navLink = this.boardNav.querySelector<HTMLElement>(`.board-nav__link[data-nav="${section}"]`);
      if (navLink !== null) {
        navLink.focus({ preventScroll: true });
        return;
      }
    }
    // Last resort: the row exists but its section could not be resolved
    // (defensive) — the collapsed disclosures, then anything stable.
    this.mount.querySelector<HTMLElement>('.board-band__more')?.focus({ preventScroll: true });
  }

  private measureNav(): void {
    if (this.boardNav.hidden) return;
    const height = this.boardNav.offsetHeight;
    if (height > 0) document.documentElement.style.setProperty('--board-nav-h', `${height}px`);
  }

  // ------------------------------------------------------------------
  // FOR YOU — the permanent owner-action band (owner approval 2026-09-28)
  // ------------------------------------------------------------------

  /** FOR YOU drafts after a snapshot: kept while their row is on FOR YOU,
   * spent when the card was answered with them, named on the card when it
   * was answered without them, dropped when the row leaves the board. */
  private pruneAskDrafts(snapshot: BoardSnapshot): void {
    const rows = new Map<string, AskRowState>();
    const state = (item: NotificationView, open: boolean): AskRowState => ({
      open,
      decided: item.decidedAt !== null && item.decidedAt !== undefined,
      decidedNote: item.decidedNote ?? null,
      takesNote: item.carriedOutByGc !== true,
    });
    // Every card on the board, FOR YOU or not: words a card was answered
    // without stay on it (band or bell) until sent or discarded.
    for (const item of snapshot.notifications) rows.set(askKey({ kind: 'notification', id: item.id }), state(item, false));
    for (const row of ownerRows(snapshot)) {
      if (row.kind === 'plan') continue;
      if (row.kind === 'pr') rows.set(askKey({ kind: 'pr', id: row.pr.id }), { open: true, decided: false, decidedNote: null, takesNote: false });
      else rows.set(askKey({ kind: 'notification', id: row.notification.id }), state(row.notification, true));
    }
    this.forYouAsk.prune(rows);
  }

  /** The owner's pending obligations, always at the top of the board:
   * unacked needs-owner rows (Ack closes them on the authoritative
   * snapshot) plus the server-projected, evidence-bound ready PRs (OPEN
   * PR only — a link click never claims a merge). Viewing completes
   * nothing: the count is owed actions, not unseen rows. */
  private renderOwnerActions(snapshot: BoardSnapshot): void {
    const mount = this.ownerMount;
    const rows = ownerRows(snapshot);
    this.ownerLapseAt = ownerRowsLapseAt(rows);
    // Focus preservation: a snapshot push re-renders the band; a focused
    // control keeps its place (stable action ids make it the same
    // control, not a lookalike).
    const active = document.activeElement;
    const focusId =
      active instanceof HTMLElement && mount.contains(active)
        ? active.dataset.ownerFocusKey ?? active.dataset.focusKey ?? active.dataset.actionId ?? null
        : null;
    const bandVisible = !mount.hidden && mount.closest('[hidden]') === null;
    // Sync the open-Details state from the live DOM BEFORE the rebuild: the
    // browser's toggle event timing must never collapse what the operator
    // opened on the next snapshot push.
    this.captureOpenDetails(mount);
    mount.replaceChildren();
    const head = el('h2', 'board-band__head');
    head.id = 'board-owner-head';
    // The pending number rides its own reserved tabular slot (9→10 moves
    // no label), the same contract as the cockpit's counts.
    // An answered decision keeps its row until its follow-through resolves,
    // but it is Gru's work now: it leaves the pending count and the headline
    // (owner pick 2026-11-20) and is named on its own line.
    const counts = ownerCounts(rows);
    const count = el('span', 'board-band__count lbl');
    count.append(el('span', 'num board-band__count-num', String(counts.needsYou)), document.createTextNode(' pending'));
    head.append(el('span', 'board-band__label', 'FOR YOU'), count);
    // The attention card (cockpit rework): what needs you, then one line
    // about Gru's own queue (NEEDS GRU — the live machine count the strip's
    // ALERTS pair used to carry). Both sit outside the heading, so its
    // accessible name stays `FOR YOU N pending`.
    const gru = gruQueueLine(snapshot.unackedActionRequired, this.lastKnown());
    const gruLine = (className: string): HTMLElement => {
      const node = el('span', className, gru.text);
      node.title = gru.title;
      return node;
    };
    mount.append(head);
    if (this.ownerMergeOutcome !== null) mount.append(el('div', 'board-owner__merge-outcome', this.ownerMergeOutcome));
    if (rows.length > 0) {
      const summary = el('div', 'board-owner__summary');
      summary.append(
        el(
          'span',
          'board-owner__headline',
          counts.needsYou === 0
            ? 'Nothing needs you'
            : `${counts.needsYou} ${counts.needsYou === 1 ? 'thing needs' : 'things need'} you`,
        ),
      );
      if (counts.answered > 0) {
        summary.append(
          el(
            'span',
            'lbl board-owner__answered',
            `Gru is carrying out ${counts.answered} ${counts.answered === 1 ? 'answer' : 'answers'}`,
          ),
        );
      }
      // "nothing needs Gru either" would contradict the line before it while
      // Gru is carrying out an answer: the quiet line steps aside then. A
      // last-known board keeps it (it carries the last-known marker), and a
      // busy machine queue is always named.
      const gruQuiet = snapshot.unackedActionRequired === 0 && !this.lastKnown();
      if (!(counts.answered > 0 && gruQuiet)) summary.append(gruLine('lbl board-owner__gru'));
      mount.append(summary);
    }
    mount.hidden = false;
    mount.dataset.empty = String(rows.length === 0);
    // The pill's colour says what is waiting (a question, good news only,
    // or nothing) — the count beside it still carries the fact.
    mount.dataset.attention = ownerAttention(rows);
    if (rows.length === 0) {
      // An empty owner list is healthy, not absence — the calm clear
      // state NEEDS GRU uses (never hidden, never a false alarm).
      const clear = el('div', 'board-band__clear board-owner__clear');
      clear.append(
        el('span', 'board-band__clear-mark', '✓'),
        el('div', 'board-band__clear-text', 'nothing needs you'),
        gruLine('lbl board-band__clear-hint board-owner__gru'),
      );
      mount.append(clear);
    } else {
      const window = ownerWindow(rows, this.ownerExpanded);
      const list = el('div', 'board-band__rows board-owner__rows');
      for (const row of window.rows) {
        if (row.kind === 'decision') {
          list.append(this.ownerDecisionRow(row, bandVisible));
        } else if (row.kind === 'notice') {
          list.append(this.ownerNoticeRow(row, bandVisible));
        } else if (row.kind === 'proposal') {
          list.append(this.ownerProposalRow(row, bandVisible));
        } else if (row.kind === 'plan') {
          list.append(this.ownerPlanRow(row));
        } else {
          list.append(this.ownerPrRow(row));
        }
      }
      mount.append(list);
      if (window.hidden > 0) {
        const more = el('button', 'board-band__more', ownerHiddenLabel(rows.slice(window.rows.length)));
        more.type = 'button';
        more.setAttribute('aria-expanded', String(this.ownerExpanded));
        more.addEventListener('click', () => {
          this.ownerExpanded = true;
          if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
        });
        mount.append(more);
      }
    }
    if (focusId !== null) this.refocusAction(focusId);
  }

  private refocusAction(focusKey: string): void {
    for (const node of this.ownerMount.querySelectorAll<HTMLElement>('[data-action-id],[data-owner-focus-key]')) {
      if (node.dataset.actionId === focusKey || node.dataset.ownerFocusKey === focusKey) {
        node.focus({ preventScroll: true });
        return;
      }
    }
    // The focused control may have changed state (an option just recorded):
    // land on its card so focus stays inside the item the operator acted on.
    const id = notificationIdFromFocusKey(focusKey);
    if (id !== null) this.focusNotification(id, this.ownerMount);
    // MERGE takes its own row away: the band's heading keeps the place.
    if (/:merge(?:-cancel)?$/u.test(focusKey)) {
      const head = this.ownerMount.querySelector<HTMLElement>('#board-owner-head');
      if (head !== null) {
        head.tabIndex = -1;
        head.focus({ preventScroll: true });
      }
    }
  }

  /** One pending owner decision or owner-only notice (owner release
   * 2026-10-11): the SHARED readable card, wrapped for band layout. A
   * decision's option buttons record the choice; a notice carries no
   * in-app control (its action is outside the app) and no generic Ack. */
  private ownerDecisionRow(row: OwnerDecisionRow, bandVisible: boolean): HTMLElement {
    const node = el('article', `board-owner__row board-owner__row--${row.notification.severity} board-owner__row--decision`);
    node.append(this.notificationCard(row.notification, false, bandVisible));
    return node;
  }

  private ownerNoticeRow(row: OwnerNoticeRow, bandVisible: boolean): HTMLElement {
    const node = el('article', `board-owner__row board-owner__row--${row.notification.severity} board-owner__row--notice`);
    node.append(this.notificationCard(row.notification, false, bandVisible));
    return node;
  }

  /** A Book of Lessons proposal (owner decision 2026-10-07): the owner
   * reviews every change — lesson text, metadata, removals, index entries —
   * then Accept writes it or Reject discards it. The row's state lives in
   * proposalStates, shared by the band and the bell, so a snapshot push
   * never closes a disclosure, drops the fetched text, moves focus, or
   * re-enables an in-flight decision. Work begun for an older client (before
   * a re-pair) is dropped. Like Ack, only the authoritative snapshot closes
   * the row. */
  private ownerProposalRow(row: OwnerProposalRow, bandVisible: boolean): HTMLElement {
    const item = row.notification;
    let state = this.proposalStates.get(item.id);
    if (state === undefined) {
      state = {
        open: false,
        review: null,
        loading: null,
        loadController: null,
        loadGeneration: 0,
        actionGeneration: 0,
        inFlight: null,
        decisionSubmitting: false,
        pendingDecision: null,
        recorded: null,
        message: null,
        loadFailed: false,
        filter: 'all',
        dropped: new Set(),
        submittedDrop: null,
        actions: null,
      };
      this.proposalStates.set(item.id, state);
    }
    const current = state;
    const focusBase = `owner-proposal:${item.id}`;
    const generation = this.clientGeneration;
    const live = (): boolean => generation === this.clientGeneration;
    const load = (): Promise<LessonProposalView> => {
      if (current.review !== null) return Promise.resolve(current.review);
      if (current.loading !== null) return current.loading;
      const client = this.boardClient;
      const freshnessGeneration = this.snapshotFreshnessGeneration;
      const loadGeneration = ++current.loadGeneration;
      const controller = new AbortController();
      current.loadController = controller;
      const pending: Promise<LessonProposalView> =
        client === null
          ? Promise.reject(new Error('board is not connected'))
          : client.getLessonProposal(controller.signal).then((proposal) => {
            if (freshnessGeneration !== this.snapshotFreshnessGeneration || loadGeneration !== current.loadGeneration) {
              throw new Error('the board went stale while the proposal was loading; wait for a fresh review');
            }
            if (proposal.notificationId !== item.id) {
              throw new Error('this notice belongs to an older proposal — the next snapshot retires it');
            }
            return proposal;
          });
      current.loading = pending.then(
        (proposal) => {
          if (!live()) throw new Error('re-paired');
          if (freshnessGeneration !== this.snapshotFreshnessGeneration || loadGeneration !== current.loadGeneration) {
            throw new Error('the board went stale while the proposal was loading; wait for a fresh review');
          }
          current.review = proposal;
          current.loading = null;
          current.loadController = null;
          if (current.loadFailed) {
            // A retry that worked: the earlier failure no longer applies.
            current.loadFailed = false;
            current.message = null;
          }
          if (proposal.decision !== null) {
            // Recorded elsewhere (another device, or before a restart): only
            // the same decision can finish it. This authoritative review also
            // releases any ambiguous local submission lock.
            const dropped = proposal.decision.dropped ?? [];
            const recorded: LessonChoice = proposal.decision.kind === 'rejected' ? 'reject' : dropped.length > 0 ? 'keep' : 'accept';
            current.recorded = recorded;
            if (recorded === 'keep') {
              // Only these choices can finish it: show them, send them.
              current.dropped = new Set(dropped);
              current.submittedDrop = [...dropped];
            }
            current.pendingDecision = null;
            current.inFlight = null;
            current.decisionSubmitting = false;
            current.message ??= recordedMessage(recorded, proposal.recovery?.conflict ?? null);
          }
          this.rerenderOwner();
          return proposal;
        },
        (error: unknown) => {
          if (!live() || freshnessGeneration !== this.snapshotFreshnessGeneration || loadGeneration !== current.loadGeneration) {
            throw error;
          }
          current.loading = null; // a later open/decision retries the fetch
          current.loadController = null;
          current.loadFailed = true;
          if (error instanceof BoardApiError && error.status === 404) {
            // Decided elsewhere before this page loaded it: an unknown
            // outcome, not a failure — refresh to show what happened.
            current.message = describeDecisionFailure(error, current.recorded);
            client?.wake();
          } else {
            current.message = `Couldn’t load the proposal: ${describeProposalError(error)}`;
          }
          this.rerenderOwner();
          throw error;
        },
      );
      return current.loading;
    };
    /** An unconfirmed decision (#277): the cached proposal metadata may be
     * stale — the server may have recorded the choice and lost only the
     * reply. Reload it; the FETCHED durable decision (never the choice
     * attempted here) locks the opposite button and replaces the outdated
     * uncertainty wording. No recorded decision leaves the row undecided,
     * with the uncertainty wording as it was. */
    const reconcile = (uncertain: string): void => {
      const previous = current.review;
      current.review = null;
      void load()
        .then((proposal) => {
          if (!live()) return;
          // The read answered the ambiguity, so the pending-choice fence ends:
          // a recorded decision locks the opposite action itself, and no
          // recorded decision leaves both choices available (#277) — with the
          // owner's current Keep / Drop, never the drops of the lost attempt.
          current.pendingDecision = null;
          if (current.recorded !== 'keep') current.submittedDrop = null;
          if (proposal.decision === null || current.recorded === null) {
            this.rerenderOwner();
            return;
          }
          if (current.message === uncertain) current.message = recordedMessage(current.recorded, proposal.recovery?.conflict ?? null);
          this.rerenderOwner();
        })
        .catch((error: unknown) => {
          if (!live()) return;
          current.review ??= previous; // nothing newer was learned: keep what the owner was reading
          // A 404 already carries its own, more specific explanation.
          if (error instanceof BoardApiError && error.status === 404) return;
          // The reload itself failed (the network is still down): the
          // decision stays unconfirmed — say so, not "couldn't load".
          current.loadFailed = false;
          current.message = uncertain;
          this.rerenderOwner();
        });
    };
    const decide = (decision: LessonChoice): void => {
      if (!this.snapshotIsCurrent || current.inFlight !== null ||
        (current.pendingDecision !== null && current.pendingDecision !== decision)) return;
      if (decision === 'keep' && current.submittedDrop === null && current.dropped.size === 0) return;
      const client = this.boardClient;
      if (client === null) return;
      const freshnessGeneration = this.snapshotFreshnessGeneration;
      const actionGeneration = ++current.actionGeneration;
      const currentAction = (): boolean => live() && actionGeneration === current.actionGeneration;
      current.inFlight = decision;
      current.decisionSubmitting = false;
      current.message = null;
      this.rerenderOwner();
      void load()
        .then((proposal) => {
          if (!currentAction()) return null;
          if (!this.snapshotIsCurrent || freshnessGeneration !== this.snapshotFreshnessGeneration) {
            current.message = 'The board is catching up; your choice was not sent. Wait for a fresh snapshot and review it again.';
            return null;
          }
          if (current.recorded !== null && current.recorded !== decision) {
            current.message = `Not applied — this lesson proposal was already ${CHOICE_WORDS[current.recorded].done}.`;
            return null; // never flip a recorded decision
          }
          if (current.pendingDecision !== null && current.pendingDecision !== decision) return null;
          // The dropped changes travel with the choice; a retry of an
          // unconfirmed "Save my choices" resends exactly what was sent.
          const drop = decision === 'keep'
            ? (current.submittedDrop ?? droppableKeys(proposal).filter((key) => current.dropped.has(key)).sort())
            : [];
          if (decision === 'keep' && drop.length === 0) return null; // nothing this review can drop
          current.submittedDrop = decision === 'keep' ? drop : null;
          current.pendingDecision = decision;
          current.decisionSubmitting = true;
          return decision === 'keep'
            ? client.decideLessonProposal(proposal.id, 'accept', drop)
            : client.decideLessonProposal(proposal.id, decision);
        })
        .then((result) => {
          if (!currentAction()) return;
          if (result === null) {
            current.inFlight = null;
            current.decisionSubmitting = false;
            this.rerenderOwner();
            return;
          }
          if (result.incomplete === true) {
            current.inFlight = null;
            current.decisionSubmitting = false;
            current.pendingDecision = null;
            current.recorded = decision;
            current.message =
              `${CHOICE_WORDS[decision].yours} recorded, but finishing it hit a problem` +
              `${result.detail !== undefined ? ` (${result.detail})` : ''}. Press ${CHOICE_WORDS[decision].button} again to finish it.`;
            this.rerenderOwner();
            return;
          }
          // A successful response confirms this recorded choice, but only
          // the authoritative snapshot closes the row. Releasing the local
          // lock still leaves the opposite choice disabled via `recorded`.
          current.inFlight = null;
          current.decisionSubmitting = false;
          current.pendingDecision = null;
          current.recorded = decision;
          current.review = null;
          current.message = `${CHOICE_WORDS[decision].yours} recorded; the board is refreshing.`;
          this.rerenderOwner();
          client.wake();
        })
        .catch((error: unknown) => {
          if (!currentAction()) return;
          current.inFlight = null;
          current.decisionSubmitting = false;
          // Never reuse review text after a failed submission. An ambiguous
          // result keeps its original choice as the only retryable action;
          // proven stale/mismatch refusals explicitly release that intent.
          const provenNotApplied = error instanceof BoardApiError &&
            ['proposal_stale', 'proposal_mismatch'].includes(error.code ?? '');
          const decidedElsewhere = error instanceof BoardApiError && error.code === 'proposal_decided';
          // Kept choices the server refused before recording anything (a
          // change it cannot drop, or a cut the owner never saw): nothing was
          // written, the review stays, and the owner may choose again.
          const choicesRefused = error instanceof BoardApiError &&
            ['proposal_overflow', 'proposal_choices'].includes(error.code ?? '');
          if (choicesRefused) {
            current.pendingDecision = null;
            current.submittedDrop = null;
            current.message = describeDecisionFailure(error, current.recorded);
            this.rerenderOwner();
            return;
          }
          // An unconfirmed outcome is reconciled below: the reload either
          // learns the durable decision or hands back the review the owner
          // was reading, so its text is only kept when a read confirmed it.
          if (provenNotApplied || decidedElsewhere) current.review = null;
          if (provenNotApplied || decidedElsewhere) {
            current.pendingDecision = null;
            current.submittedDrop = null;
          }
          // A refusal or lost reply needs an authoritative catch-up; the
          // pending-choice fence remains until that read confirms a result.
          client.wake();
          current.message = describeDecisionFailure(error, current.recorded);
          const uncertain = current.message;
          this.rerenderOwner();
          if (!provenNotApplied && !decidedElsewhere) reconcile(uncertain);
        });
    };
    current.actions = {
      decide,
      load: () => {
        void load().catch(() => {});
      },
    };
    // The card shows what KIND of change this is (counts, things to check)
    // before the owner opens anything, so an untouched proposal reads its
    // review as soon as it is on a live board. A failed read waits for the
    // owner's next open; after any decision attempt only the decision path
    // reads again (its outcome must never be overwritten by a fresh read).
    if (
      this.snapshotIsCurrent && current.review === null && current.loading === null && !current.loadFailed &&
      current.message === null && current.recorded === null && current.pendingDecision === null && current.inFlight === null
    ) {
      void load().catch(() => {});
    }
    const node = this.lessonProposalCard(row, current, focusBase);
    // A question for Gru about the proposed change (Accept and Reject stay
    // the answer).
    if (this.snapshotIsCurrent && current.recorded === null) {
      node.append(this.forYouAsk.render({
        about: { kind: 'notification', id: item.id },
        title: item.title,
        mode: 'ask',
        focusPrefix: focusBase,
        band: bandVisible,
      }));
    }
    if (current.open) this.renderLessonSheet(item.id, current);
    if (bandVisible) this.sendShown(item, 'web-board', () => drawnInPage(node));
    return node;
  }

  /** The FOR YOU card of a lesson proposal (owner look A, 2026-11-20; owner
   * redesign 2026-11-26): a coral strip with a plain headline, the counts
   * and "Things to check" on the left, the owner's call on the right —
   * See what changes, Accept all, Reject all. */
  private lessonProposalCard(row: OwnerProposalRow, current: ProposalRowState, focusBase: string): HTMLElement {
    const item = row.notification;
    const review = current.review;
    const analysis = review === null ? null : analyseProposal(review);
    const node = el('article', 'board-owner__row board-owner__row--proposal board-lessons');
    node.dataset.proposalId = item.id;
    const strip = el('header', 'board-lessons__strip');
    strip.append(
      el('span', 'pp-chip board-lessons__kind', '📖 Book of Lessons'),
      el('div', 'board-owner__title board-lessons__headline', analysis === null ? item.title : proposalHeadline(analysis)),
      el('span', 'board-owner__meta lbl board-lessons__when', `${formatClockTime(item.ts)} · owner decision owed`),
    );
    const body = el('div', 'board-lessons__body');
    const story = el('div', 'board-lessons__story');
    if (review === null || analysis === null) {
      // Not read yet (or the read failed): the notice's own words.
      if (item.detail !== null && item.detail !== '') story.append(el('div', 'board-owner__context board-lessons__context', item.detail));
      if (current.loading !== null) story.append(el('div', 'board-lessons__quiet', 'Reading the changes…'));
      else if (current.loadFailed) story.append(el('div', 'board-lessons__quiet', 'The changes could not be read yet: “See what changes” tries again.'));
    } else {
      const overview = lessonOverview(review);
      if (overview !== null) story.append(overview);
      story.append(el('div', 'board-owner__context board-lessons__context', lessonStoryText(review)), lessonTally(analysis), lessonChecks(analysis));
    }
    const call = el('div', 'board-lessons__call');
    call.append(el('div', 'lbl board-lessons__kicker', 'Your call'), el('div', 'board-lessons__question', 'Write these changes into the Book of Lessons?'));
    const see = el('button', 'board-lessons__see', 'See what changes →');
    see.type = 'button';
    see.dataset.ownerFocusKey = `${focusBase}:review`;
    see.disabled = !this.snapshotIsCurrent && !current.open;
    see.addEventListener('click', () => this.openLessonSheet(item.id));
    const choices = el('div', 'board-lessons__choices');
    const buttons = this.lessonDecisionButtons(current, row.actionId, `${focusBase}`);
    if (this.lessonKeepShown(current) && review !== null) {
      const count = droppedCount(review, current);
      const keepTile = el('div', 'board-lessons__choice board-lessons__choice--keep');
      keepTile.append(
        buttons.keep,
        el(
          'div',
          'board-lessons__consequence',
          count === 1
            ? 'Writes everything except the 1 change you dropped, which stays as it is.'
            : `Writes everything except the ${count} changes you dropped, which stay as they are.`,
        ),
      );
      choices.append(keepTile);
    }
    const acceptTile = el('div', 'board-lessons__choice board-lessons__choice--accept');
    acceptTile.append(buttons.accept);
    const rejectTile = el('div', 'board-lessons__choice');
    rejectTile.append(buttons.reject);
    if (review !== null && analysis !== null) {
      acceptTile.append(el(
        'div',
        'board-lessons__consequence',
        `Writes ${analysis.changes === 1 ? 'the 1 change' : `all ${analysis.changes} changes`}. Minions get them from their next job.`,
      ));
      rejectTile.append(el(
        'div',
        'board-lessons__consequence',
        `Keeps the book as it is; these ${plural(review.entries, 'journal note')} won’t be proposed again.`,
      ));
    }
    choices.append(acceptTile, rejectTile);
    // Not read yet: the static copy says what each choice does.
    if (review === null) choices.append(el('div', 'board-lessons__consequence board-lessons__consequence--both', row.consequence));
    call.append(see, choices);
    body.append(story, call);
    node.append(strip, body);
    if (current.message !== null) {
      const message = el('div', 'board-owner__error board-lessons__message', current.message);
      message.setAttribute('role', 'alert');
      node.append(message);
    }
    return node;
  }

  /** Accept all / Reject all / Save my choices for one surface (the card or
   * the sheet): the same locks everywhere — a recorded decision can only be
   * finished, never flipped, and an in-flight one locks every choice. */
  private lessonDecisionButtons(
    current: ProposalRowState,
    actionId: string | null,
    focusBase: string,
  ): { readonly accept: HTMLButtonElement; readonly reject: HTMLButtonElement; readonly keep: HTMLButtonElement } {
    const locked = (choice: LessonChoice): boolean =>
      !this.snapshotIsCurrent || current.inFlight !== null ||
      (current.recorded !== null && current.recorded !== choice) ||
      (current.pendingDecision !== null && current.pendingDecision !== choice);
    const button = (choice: LessonChoice, className: string, label: string, busy: string): HTMLButtonElement => {
      const node = document.createElement('button');
      node.type = 'button';
      node.className = className;
      node.dataset.ownerFocusKey = `${focusBase}:${choice}`;
      node.textContent = current.inFlight === choice ? busy : label;
      node.disabled = locked(choice);
      node.addEventListener('click', () => current.actions?.decide(choice));
      return node;
    };
    const accept = button('accept', 'board-owner__accept board-lessons__accept', '✓ Accept all', 'accepting…');
    if (actionId !== null) accept.dataset.actionId = actionId;
    const reject = button('reject', 'board-owner__reject board-lessons__reject', '✕ Reject all', 'rejecting…');
    const keep = button('keep', 'board-lessons__keep', '✓ Save my choices', 'saving…');
    if (current.submittedDrop === null && current.dropped.size === 0) keep.disabled = true;
    return { accept, reject, keep };
  }

  /** Whether Keep / Drop may still change: not while a decision is in
   * flight, pending or recorded, and not on a stale board. */
  private lessonChoicesLocked(current: ProposalRowState): boolean {
    return !this.snapshotIsCurrent || current.inFlight !== null || current.pendingDecision !== null || current.recorded !== null;
  }

  /** "Save my choices" shows once something is dropped — or while one is
   * pending or recorded, so only it can finish. */
  private lessonKeepShown(current: ProposalRowState): boolean {
    return current.dropped.size > 0 || current.pendingDecision === 'keep' || current.recorded === 'keep';
  }

  /** Open the review sheet over the board (a modal dialog: the review needs
   * the whole width, and Accept all / Reject all stay in reach at its
   * foot). A stale board cannot start a new read. */
  private openLessonSheet(id: string): void {
    const current = this.proposalStates.get(id);
    if (current === undefined) return;
    if (!this.snapshotIsCurrent && !current.open) return;
    current.open = true;
    // A failed read is retried by the owner's open.
    if (current.review === null && current.loading === null) current.actions?.load();
    this.renderLessonSheet(id, current);
  }

  /** Close every modal the board owns (the lesson review sheet) — the app
   * calls this before it swaps the board for the pairing screen, so no
   * modal is left over a hidden board. */
  closeOverlays(): void {
    this.closeLessonSheet(false);
  }

  private closeLessonSheet(restoreFocus = true): void {
    const sheet = this.lessonSheet;
    if (sheet === null) return;
    const id = sheet.forId;
    sheet.forId = null;
    sheet.key = null;
    if (id !== null) {
      const current = this.proposalStates.get(id);
      if (current !== undefined) current.open = false;
    }
    if (sheet.dialog.open) sheet.dialog.close();
    sheet.dialog.replaceChildren();
    if (restoreFocus && id !== null) {
      const see = [...this.ownerMount.querySelectorAll<HTMLElement>('[data-owner-focus-key]')].find(
        (node) => node.dataset.ownerFocusKey === `owner-proposal:${id}:review`,
      );
      see?.focus();
    }
  }

  /** Close the sheet when its proposal is gone or no longer open (decided,
   * a re-pair, a stale board): run after every owner render. */
  private syncLessonSheet(): void {
    const sheet = this.lessonSheet;
    if (sheet === null || sheet.forId === null) return;
    const current = this.proposalStates.get(sheet.forId);
    if (current === undefined || !current.open) this.closeLessonSheet(current !== undefined);
  }

  /** (Re)draw the sheet's content — only when something it shows changed,
   * so a live push never resets its scroll, its filter or the control in
   * focus. */
  private renderLessonSheet(id: string, current: ProposalRowState): void {
    let sheet = this.lessonSheet;
    if (sheet === null || !sheet.dialog.isConnected) {
      const dialog = document.createElement('dialog');
      dialog.className = 'board-lessons-sheet';
      dialog.setAttribute('aria-labelledby', 'board-lessons-sheet-title');
      dialog.addEventListener('cancel', (event) => {
        // Esc closes through the same path as the Close button.
        event.preventDefault();
        this.closeLessonSheet();
      });
      (document.getElementById('board-view') ?? document.body).append(dialog);
      sheet = { dialog, forId: null, key: null };
      this.lessonSheet = sheet;
    }
    if (sheet.forId !== null && sheet.forId !== id) {
      const other = this.proposalStates.get(sheet.forId);
      if (other !== undefined) other.open = false;
    }
    const key = JSON.stringify([
      id,
      current.loadGeneration,
      current.review === null ? (current.loading !== null ? 'loading' : current.loadFailed ? 'failed' : 'none') : current.review.id,
      current.filter,
      [...current.dropped].sort(),
      current.submittedDrop,
      current.inFlight,
      current.recorded,
      current.pendingDecision,
      current.decisionSubmitting,
      current.message,
      this.snapshotIsCurrent,
    ]);
    const dialog = sheet.dialog;
    if (sheet.forId === id && sheet.key === key && dialog.open) return;
    const scroller = dialog.querySelector<HTMLElement>('.board-lessons-sheet__body');
    const scrollTop = sheet.forId === id ? (scroller?.scrollTop ?? 0) : 0;
    const active = document.activeElement;
    const focusKey = active instanceof HTMLElement && dialog.contains(active) ? (active.dataset.sheetFocus ?? null) : null;
    sheet.forId = id;
    sheet.key = key;
    dialog.replaceChildren(this.lessonSheetContent(id, current));
    if (!dialog.open) {
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
    }
    const body = dialog.querySelector<HTMLElement>('.board-lessons-sheet__body');
    if (body !== null && scrollTop > 0) body.scrollTop = scrollTop;
    if (focusKey !== null) dialog.querySelector<HTMLElement>(`[data-sheet-focus="${CSS.escape(focusKey)}"]`)?.focus({ preventScroll: true });
  }

  private lessonSheetContent(id: string, current: ProposalRowState): HTMLElement {
    const review = current.review;
    const analysis = review === null ? null : analyseProposal(review);
    const frame = el('div', 'board-lessons-sheet__frame');
    const top = el('div', 'board-lessons-sheet__top');
    const titleRow = el('div', 'board-lessons-sheet__title-row');
    const title = el('h2', 'board-lessons-sheet__title', `📖 ${analysis === null ? 'Book of Lessons update' : proposalHeadline(analysis)}`);
    title.id = 'board-lessons-sheet-title';
    const close = el('button', 'board-lessons-sheet__close', '✕ Close');
    close.type = 'button';
    close.dataset.sheetFocus = 'close';
    close.addEventListener('click', () => this.closeLessonSheet());
    titleRow.append(title, close);
    top.append(titleRow);
    const body = el('div', 'board-lessons-sheet__body');
    if (review === null || analysis === null) {
      if (current.loading !== null) body.append(el('div', 'board-lessons__quiet', 'Reading the changes…'));
      else if (!current.loadFailed) body.append(el('div', 'board-lessons__quiet', 'The board is refreshing.'));
      else {
        body.append(el('div', 'board-lessons__quiet', 'The changes could not be read.'));
        const retry = el('button', 'board-lessons__retry', 'Try again');
        retry.type = 'button';
        retry.dataset.sheetFocus = 'retry';
        retry.addEventListener('click', () => current.actions?.load());
        body.append(retry);
      }
    } else {
      const overview = lessonOverview(review);
      if (overview !== null) top.append(overview);
      top.append(lessonTally(analysis));
      const counts = filterCounts(review);
      const filters = el('div', 'board-lessons-sheet__filters');
      filters.setAttribute('role', 'group');
      filters.setAttribute('aria-label', 'Show');
      for (const filter of LESSON_FILTERS) {
        const count = counts[filter.id];
        if (filter.id !== 'all' && count === 0) continue;
        const chip = el('button', 'board-lessons-sheet__filter', `${filter.label} · ${count}`);
        chip.type = 'button';
        chip.dataset.sheetFocus = `filter:${filter.id}`;
        chip.dataset.filter = filter.id;
        chip.setAttribute('aria-pressed', String(current.filter === filter.id));
        chip.addEventListener('click', () => {
          current.filter = filter.id;
          this.renderLessonSheet(id, current);
        });
        filters.append(chip);
      }
      top.append(filters);
      body.append(lessonChanges(review, current.filter, {
        offered: new Set(droppableKeys(review)),
        dropped: current.dropped,
        locked: this.lessonChoicesLocked(current),
        onChange: (key, drop) => {
          if (this.lessonChoicesLocked(current)) return;
          if (drop) current.dropped.add(key);
          else current.dropped.delete(key);
          this.rerenderOwner();
          // A stale board has no snapshot to re-render from; the sheet still redraws.
          this.renderLessonSheet(id, current);
        },
      }));
    }
    const foot = el('div', 'board-lessons-sheet__foot');
    const hint = el('div', 'board-lessons-sheet__hint');
    if (review !== null && this.lessonKeepShown(current)) {
      const count = droppedCount(review, current);
      if (current.recorded === 'keep') {
        hint.append(`Your choices are recorded: ${plural(count, 'change')} dropped. This review shows what will be written.`);
      } else {
        hint.append(`Dropping ${plural(count, 'change')}. Save my choices writes everything else. `);
        if (!this.lessonChoicesLocked(current)) {
          const reset = el('button', 'board-lessons-sheet__reset', 'Keep all again');
          reset.type = 'button';
          reset.dataset.sheetFocus = 'reset';
          reset.addEventListener('click', () => {
            if (this.lessonChoicesLocked(current)) return;
            current.dropped.clear();
            this.rerenderOwner();
            this.renderLessonSheet(id, current);
          });
          hint.append(reset);
        }
      }
    } else {
      hint.append(
        review === null
          ? 'Accept all writes every change; Reject all keeps the book as it is.'
          : `From ${plural(review.entries, 'journal note')}. Keep or drop any change, or decide them all: Accept all writes every change above; Reject all keeps the book as it is.`,
      );
    }
    foot.append(hint);
    if (current.message !== null) {
      const message = el('div', 'board-owner__error board-lessons-sheet__message', current.message);
      message.setAttribute('role', 'alert');
      foot.append(message);
    }
    const actions = el('div', 'board-lessons-sheet__actions');
    const buttons = this.lessonDecisionButtons(current, null, `sheet:${id}`);
    buttons.accept.dataset.sheetFocus = 'accept';
    buttons.reject.dataset.sheetFocus = 'reject';
    buttons.keep.dataset.sheetFocus = 'keep';
    if (this.lessonKeepShown(current)) actions.append(buttons.keep);
    actions.append(buttons.accept, buttons.reject);
    foot.append(actions);
    frame.append(top, body, foot);
    return frame;
  }

  /** The bell's copy of a lesson proposal is a pointer, not a control
   * (owner decision 2026-10-07): the review and the decision live only in
   * the For You band, so the two can never disagree. */
  private ownerProposalPointer(row: OwnerProposalRow): HTMLElement {
    const item = row.notification;
    const node = el('article', 'board-owner__row board-owner__row--pointer');
    node.append(
      el('div', 'board-owner__title', `📖 ${item.title}`),
      el('div', 'board-owner__meta lbl', `${formatClockTime(item.ts)} · waiting for you`),
      el('div', 'board-owner__pointer-text', 'Review the changes and decide in FOR YOU — the bell is only a pointer.'),
    );
    const go = document.createElement('button');
    go.type = 'button';
    go.className = 'board-owner__goto';
    go.textContent = 'Go to For You';
    go.addEventListener('click', () => {
      this.notificationPanel.hidden = true;
      this.notificationBell.dataset.open = 'false';
      // C3: an older proposal can sit behind the band's window — reveal the
      // whole owner list before looking for it.
      if (!this.ownerExpanded) {
        this.ownerExpanded = true;
        this.rerenderOwner();
      }
      const target = document.querySelector<HTMLElement>(`#board-owner [data-proposal-id="${CSS.escape(item.id)}"]`);
      const landing = target?.querySelector<HTMLElement>('.board-lessons__see') ?? null;
      if (target === null || landing === null) {
        // Nothing to land on (already decided): focus never stays inside
        // the hidden panel.
        this.notificationBell.focus();
        return;
      }
      target.scrollIntoView?.({ block: 'center' });
      landing.focus();
    });
    node.append(go);
    return node;
  }

  /** Re-render the owner surfaces from the last snapshot (proposal state
   * changed between pushes). */
  private rerenderOwner(): void {
    if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
  }

  /** One evidence-bound ready PR/MR: affected heist, the exact head every
   * piece of evidence is bound to, its observation age, OPEN PR /
   * OPEN MR (an external link), and MERGE for a GitHub pull request. */
  private ownerPrRow(row: OwnerPrRow, surface: 'band' | 'bell' = 'band'): HTMLElement {
    const pr = row.pr;
    const gitlab = pr.provider === 'gitlab';
    const node = el('article', 'board-owner__row board-owner__row--pr');
    // Good news that needs one step from the owner wears a GREEN headline
    // strip (owner look 2026-11-20): the colour says "ready, all fine"
    // before a word is read.
    const strip = el('div', 'board-owner__strip');
    strip.append(
      el('div', 'board-owner__title', `🔀 ${pr.jobTitle}`),
      el('span', 'pp-chip board-owner__ready', 'ready for you'),
      // The facts below held when the evidence was last observed; the strip
      // says how long ago that was, in the same breath as "ready".
      el('span', 'lbl board-owner__checked', `checked ${formatAge(pr.checkedAt)} ago`),
    );
    // The three facts the evidence line proves, in plain words; the exact
    // evidence (repo, head, observation age) stays on the line below them.
    // A pull request that runs no checks says so, and what was run instead.
    const ticks = el('div', 'board-owner__ticks');
    ticks.append(...prReadyWords(pr).map((words) => el('span', 'board-owner__tick', words)));
    const facts = el('div', 'board-owner__facts');
    // A heist of a plan names it, as its job row does (#693 phase 3): two
    // heists of one name in two plans are told apart.
    const plan = pr.plan ?? null;
    if (plan !== null) {
      const link = el('a', 'board-owner__plan', `📐 ${planDisplayName(plan.name)}`);
      link.href = planRoomHref(plan.id);
      link.title = `A heist of ${planNameInText(plan.name)}: open the plan`;
      if (surface === 'band') link.dataset.ownerFocusKey = `${row.actionId}:plan`;
      facts.append(link);
    }
    facts.append(
      ticks,
      el(
        'div',
        'board-owner__meta lbl',
        `📦 ${pr.repo} · review approved @ ${pr.sha.slice(0, 8)} · ${prReadyChecksEvidence(pr)} · mergeable · observed ${formatAge(pr.checkedAt)} ago`,
      ),
    );
    node.append(strip, facts);
    const basis = prReadyNote(pr);
    if (basis !== null) node.append(el('div', 'board-owner__basis', basis));
    // #712: where GC merges code by itself, why it left this one to wait.
    if (pr.autoMergeNote !== undefined && pr.autoMergeNote !== null) {
      node.append(el('div', 'board-owner__auto-merge-note', pr.autoMergeNote));
    }
    const href = safePrUrl(pr.prUrl);
    if (href !== null) {
      const open = el('a', 'board-owner__open', gitlab ? 'OPEN MR ↗' : 'OPEN PR ↗');
      open.href = href;
      open.target = '_blank';
      open.rel = 'noreferrer';
      open.dataset.actionId = row.actionId;
      open.title = gitlab
        ? 'Opens the merge request on GitLab — merging stays your call there'
        : 'Opens the PR on GitHub';
      node.append(open);
      // GC merges GitHub pull requests only; a merge request is merged on
      // GitLab.
      if (!gitlab && this.boardClient !== null && this.snapshotIsCurrent) {
        const { merge, answer } = this.ownerMergeControl(row, surface);
        const actions = el('div', 'board-owner__actions');
        node.append(actions, answer);
        actions.append(open, merge);
      }
    } else {
      // Fail closed: an unsafe URL never becomes a link (the server
      // already refuses to project these; this is the browser guard).
      node.append(el('span', 'lbl board-owner__nolink', 'PR link unavailable'));
    }
    if (pr.testChecklist !== undefined && pr.testChecklist !== null) {
      node.append(this.testChecklistNode(pr.testChecklist, { jobId: pr.jobId, waive: true }));
    }
    if (pr.media !== undefined && pr.media !== null) node.append(this.ownerPrMedia(pr.media, pr.provider, surface));
    // A question for Gru about this pull request (merging stays the owner's).
    if (this.snapshotIsCurrent) {
      node.append(this.forYouAsk.render({
        about: { kind: 'pr', id: pr.id },
        title: pr.jobTitle,
        mode: 'ask',
        focusPrefix: row.actionId,
        band: surface === 'band',
      }));
    }
    return node;
  }

  /** MERGE beside OPEN PR: the first press asks to be sure, the second has
   * GC merge exactly the head this row shows. The server asks the readiness
   * gate again; its refusal is shown in its own words. The band and the bell
   * draw one shared state, so every change redraws both. */
  private ownerMergeControl(row: OwnerPrRow, surface: 'band' | 'bell'): { readonly merge: HTMLElement; readonly answer: HTMLElement } {
    const { jobId, jobTitle, sha } = row.pr;
    const key = `${jobId}\n${sha}`;
    const state: OwnerMergeState = this.ownerMergeStates.get(key) ?? { phase: 'idle', message: '', askedAt: 0, expiry: null };
    this.ownerMergeStates.set(key, state);
    const words = { idle: 'MERGE', asking: 'YES, MERGE', busy: 'MERGING…', merged: 'MERGED ✓' }[state.phase];
    const merge = el('button', 'board-owner__merge-button', words);
    merge.type = 'button';
    merge.setAttribute('aria-label', `${words} — ${jobTitle}`);
    // Not `disabled`: that would drop the keyboard focus to the page.
    merge.setAttribute('aria-disabled', String(state.phase === 'busy' || state.phase === 'merged'));
    const cancel = el('button', 'board-owner__merge-cancel', 'Cancel');
    cancel.type = 'button';
    cancel.hidden = state.phase !== 'asking';
    const mergeKey = `${row.actionId}:merge`;
    if (surface === 'band') {
      merge.dataset.ownerFocusKey = mergeKey;
      cancel.dataset.ownerFocusKey = `${mergeKey}-cancel`;
    } else {
      merge.dataset.focusKey = mergeKey;
      cancel.dataset.focusKey = `${mergeKey}-cancel`;
    }
    const answer = el('div', 'board-owner__merge-answer');
    answer.hidden = state.message === '';
    answer.append(el('span', 'board-owner__merge-note', state.message), cancel);

    const move = (phase: OwnerMergeState['phase'], message: string): void => {
      this.setOwnerMerge(state, phase, message);
      this.sayOwnerMerge(message);
      const active = document.activeElement;
      const onCancel = active instanceof HTMLElement &&
        (active.dataset.ownerFocusKey === `${mergeKey}-cancel` || active.dataset.focusKey === `${mergeKey}-cancel`);
      // Cancel leaves with its question: MERGE beside it takes the focus.
      if (onCancel && phase !== 'asking') {
        active.closest('.board-owner__row--pr')?.querySelector<HTMLElement>('.board-owner__merge-button')?.focus({ preventScroll: true });
      }
      this.rerenderOwner();
    };
    // A held key repeats the press: it never answers the question.
    merge.addEventListener('keydown', (event) => {
      if (event.repeat) event.preventDefault();
    });
    merge.addEventListener('click', () => {
      const client = this.boardClient;
      if (client === null || !this.snapshotIsCurrent || state.phase === 'busy' || state.phase === 'merged') return;
      if (state.phase === 'idle') {
        move('asking', `Merge this pull request (at ${sha.slice(0, 8)}) on GitHub now?`);
        state.askedAt = Date.now();
        state.expiry = setTimeout(() => {
          if (state.phase === 'asking') move('idle', '');
        }, OWNER_MERGE_ASK_MS);
        return;
      }
      if (Date.now() - state.askedAt < OWNER_MERGE_SETTLE_MS) return;
      move('busy', 'Asking GitHub…');
      void client.mergeOwnerPr(jobId, sha).then(
        () => {
          // An answer from before a re-pair is not this board's.
          if (this.ownerMergeStates.get(key) !== state) return;
          this.showOwnerMergeOutcome(`✓ Merged on GitHub: ${jobTitle}`);
          move('merged', 'Merged on GitHub.');
          // The next snapshot has no such row; a failed read only delays it.
          void client.refetchSnapshot().catch(() => undefined);
        },
        (error: unknown) => {
          if (this.ownerMergeStates.get(key) !== state) return;
          const message = error instanceof BoardApiError && error.detail !== null
            ? error.detail
            : 'GC could not tell whether it was merged. Open the PR to check, or press Merge again.';
          // The row may have left while GitHub answered.
          if (this.snapshot?.ownerPrs?.some((pr) => pr.jobId === jobId && pr.sha === sha) !== true) {
            this.showOwnerMergeOutcome(`${jobTitle}: ${message}`);
          }
          move('idle', message);
        },
      );
    });
    cancel.addEventListener('click', () => {
      if (state.phase === 'asking') move('idle', '');
    });
    return { merge, answer };
  }

  private setOwnerMerge(state: OwnerMergeState, phase: OwnerMergeState['phase'], message: string): void {
    if (state.expiry !== null) clearTimeout(state.expiry);
    state.expiry = null;
    state.phase = phase;
    state.message = message;
  }

  private sayOwnerMerge(message: string): void {
    if (!this.ownerMergeLive.isConnected) {
      this.ownerMergeLive.setAttribute('role', 'status');
      this.ownerMergeLive.setAttribute('aria-live', 'polite');
      this.ownerMount.after(this.ownerMergeLive);
    }
    this.ownerMergeLive.textContent = message;
  }

  private showOwnerMergeOutcome(text: string): void {
    if (this.ownerMergeOutcomeTimer !== null) clearTimeout(this.ownerMergeOutcomeTimer);
    this.ownerMergeOutcome = text;
    this.ownerMergeOutcomeTimer = setTimeout(() => {
      this.ownerMergeOutcome = null;
      this.ownerMergeOutcomeTimer = null;
      this.rerenderOwner();
    }, OWNER_MERGE_OUTCOME_MS);
  }

  /** A row that left takes its question and its old answer with it; a
   * request still out keeps its state for the answer. */
  private pruneOwnerMerges(snapshot: BoardSnapshot): void {
    const shown = new Set((snapshot.ownerPrs ?? []).map((pr) => `${pr.jobId}\n${pr.sha}`));
    for (const [key, state] of this.ownerMergeStates) {
      if (shown.has(key) || state.phase === 'busy') continue;
      this.setOwnerMerge(state, 'idle', '');
      this.ownerMergeStates.delete(key);
    }
  }

  private resetOwnerMerges(): void {
    for (const state of this.ownerMergeStates.values()) this.setOwnerMerge(state, 'idle', '');
    this.ownerMergeStates.clear();
    if (this.ownerMergeOutcomeTimer !== null) clearTimeout(this.ownerMergeOutcomeTimer);
    this.ownerMergeOutcomeTimer = null;
    this.ownerMergeOutcome = null;
  }

  /** Issue #746: the one checklist renderer on the board surfaces (job
   * detail and FOR YOU). Plain text only; owner checks never read as passed
   * and FOR YOU offers the recorded-reason waiver action. */
  private testChecklistNode(
    view: TestChecklistView,
    options: { readonly jobId: string; readonly waive: boolean },
  ): HTMLElement {
    const node = el('section', 'board-checklist');
    node.dataset.checklistSource = view.source;
    this.nextRegionId += 1;
    const titleId = `board-checklist-title-${this.nextRegionId}`;
    node.setAttribute('aria-labelledby', titleId);
    const head = el('div', 'board-checklist__head');
    const title = el('h3', 'board-checklist__title', view.source === 'review' && view.headSha !== null
      ? `Game test checklist · commit ${view.headSha.slice(0, 12)}`
      : 'Game test checklist · planned');
    title.id = titleId;
    head.append(title);
    node.append(head);

    const changed = el('div', 'board-checklist__changed');
    changed.append(el('h4', 'board-checklist__heading', 'What changed'));
    if (view.changed.title !== null) changed.append(el('div', '', view.changed.title));
    if (view.changed.planName !== null) changed.append(el('div', 'lbl', `Plan: ${view.changed.planName}`));
    if (view.changed.goal !== null) changed.append(el('div', '', view.changed.goal));
    if (view.changed.requirementIds.length > 0) changed.append(el('div', 'lbl', `Requirements: ${view.changed.requirementIds.join(', ')}`));
    if (view.changed.verify.length > 0) changed.append(el('div', 'lbl', `Verify: ${view.changed.verify.join(' | ')}`));
    for (const area of view.changed.areas) {
      const paths = area.paths.length === 0 ? '' : `: ${area.paths.join(', ')}`;
      changed.append(el('div', 'lbl', `${area.label} (${area.count})${paths}`));
    }
    if (view.changed.areas.length === 0) {
      changed.append(el('div', 'lbl', 'Areas are decided when the review starts, from the commits in this change.'));
    }
    node.append(changed);

    const agent = el('div', 'board-checklist__agent');
    agent.append(el('h4', 'board-checklist__heading', 'Agent checks'));
    const agentStateWord = (state: string): string => state === 'passed'
      ? 'passed'
      : state === 'failed'
        ? 'failed'
        : state === 'stale'
          ? 'needs new evidence'
          : state === 'planned'
            ? 'planned'
            : 'missing';
    for (const item of view.agentItems) {
      const row = el('div', `board-checklist__item board-checklist__item--${item.state}`);
      row.dataset.checklistItem = item.id;
      row.append(
        el('span', `board-checklist__state board-checklist__state--${item.state}`, agentStateWord(item.state)),
        el('span', 'board-checklist__label', `${item.label}${item.required ? '' : ' (optional)'}`),
      );
      if (item.detail !== undefined) row.append(el('span', 'lbl board-checklist__detail', item.detail));
      agent.append(row);
    }
    if (view.agentItems.length === 0) agent.append(el('div', 'lbl', 'No agent checks.'));
    node.append(agent);

    const owner = el('div', 'board-checklist__owner');
    owner.append(el('h4', 'board-checklist__heading', 'Owner checks (you)'));
    for (const item of view.ownerItems) {
      const row = el('div', `board-checklist__item board-checklist__item--${item.state}`);
      row.dataset.checklistItem = item.id;
      const ownerStateWord = item.state === 'waived'
        ? 'waived by you'
        : item.state === 'passed'
          ? 'checked by you'
          : item.state === 'failed'
          ? 'an agent tried to tick this'
          : item.state === 'planned'
            ? 'planned'
            : 'waits for you';
      row.append(
        el('span', `board-checklist__state board-checklist__state--${item.state}`, ownerStateWord),
        el('span', 'board-checklist__label', `${item.label}${item.required ? '' : ' (optional)'}`),
      );
      if (item.detail !== undefined) row.append(el('span', 'lbl board-checklist__detail', item.detail));
      if (options.waive && item.state === 'pending' && this.boardClient !== null) {
        const client = this.boardClient;
        const key = `${options.jobId}\n${item.id}`;
        let state = this.checklistWaiverStates.get(key);
        if (state === undefined) {
          state = { open: false, reason: '', message: '', busy: false };
          this.checklistWaiverStates.set(key, state);
        }
        const current = state;
        // #749 review (#6): "Done" ticks the check for this commit; with a
        // waiver it is what releases an automatic merge held on it.
        const done = el('button', 'board-checklist__done', current.busy ? 'Recording…' : 'Done') as HTMLButtonElement;
        done.type = 'button';
        done.disabled = current.busy;
        done.hidden = current.open;
        done.dataset.focusKey = `checklist-done:${options.jobId}:${item.id}`;
        done.dataset.ownerFocusKey = `checklist-done:${options.jobId}:${item.id}`;
        done.setAttribute('aria-label', `Mark owner check done for this commit: ${item.label}`);
        // The tick's own status line joins the row only once there is
        // something to say, so the waiver form's status stays the row's one.
        const doneMessage = el('span', 'lbl board-checklist__done-message', current.doneMessage ?? '');
        doneMessage.setAttribute('role', 'status');
        doneMessage.setAttribute('aria-live', 'polite');
        const sayDone = (text: string): void => {
          doneMessage.textContent = text;
          if (!doneMessage.isConnected) row.append(doneMessage);
        };
        done.addEventListener('click', () => {
          if (current.busy) return;
          current.busy = true;
          current.doneMessage = 'Recording…';
          done.disabled = true;
          done.textContent = 'Recording…';
          sayDone(current.doneMessage);
          void client.tickTestChecklist(options.jobId, item.id).then(
            () => {
              current.busy = false;
              current.doneMessage = '';
              void client.refetchSnapshot().then(
                () => {
                  if (this.checklistWaiverStates.get(key) === current) this.checklistWaiverStates.delete(key);
                },
                () => {
                  current.doneMessage = 'Saved; the board could not refresh — reload to see it.';
                  this.checklistWaiverStates.set(key, current);
                  if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
                },
              );
            },
            (error: unknown) => {
              current.busy = false;
              current.doneMessage = error instanceof BoardApiError
                ? `Not recorded — ${error.detail ?? 'the server refused the tick'}.`
                : 'Not recorded — the tick could not be saved; try again.';
              if (this.checklistWaiverStates.get(key) === current) {
                done.disabled = false;
                done.textContent = 'Done';
                sayDone(current.doneMessage);
              }
            },
          );
        });
        const button = el('button', 'board-checklist__waive', 'Waive');
        button.type = 'button';
        button.dataset.focusKey = `checklist-waive:${options.jobId}:${item.id}`;
        button.dataset.ownerFocusKey = `checklist-waive:${options.jobId}:${item.id}`;
        button.setAttribute('aria-label', `Waive owner check: ${item.label}`);
        button.setAttribute('aria-expanded', String(current.open));
        button.hidden = current.open;
        const form = el('div', 'board-checklist__waive-form');
        form.hidden = !current.open;
        const input = el('input', 'board-checklist__waive-reason') as HTMLInputElement;
        input.type = 'text';
        input.placeholder = 'Why are you waiving this check?';
        input.maxLength = 500;
        input.value = current.reason;
        input.setAttribute('aria-label', `Reason for waiving ${item.label}`);
        input.dataset.focusKey = `checklist-reason:${options.jobId}:${item.id}`;
        input.dataset.ownerFocusKey = `checklist-reason:${options.jobId}:${item.id}`;
        const confirm = el('button', 'board-checklist__waive-confirm', current.busy ? 'Recording…' : 'Record waiver') as HTMLButtonElement;
        confirm.type = 'button';
        confirm.disabled = current.busy;
        confirm.setAttribute('aria-disabled', String(current.busy));
        confirm.dataset.focusKey = `checklist-confirm:${options.jobId}:${item.id}`;
        confirm.dataset.ownerFocusKey = `checklist-confirm:${options.jobId}:${item.id}`;
        const message = el('span', 'lbl board-checklist__waive-message', current.message);
        message.setAttribute('role', 'status');
        message.setAttribute('aria-live', 'polite');
        button.addEventListener('click', () => {
          current.open = true;
          done.hidden = true;
          button.hidden = true;
          button.setAttribute('aria-expanded', 'true');
          form.hidden = false;
          input.focus();
        });
        input.addEventListener('input', () => { current.reason = input.value; });
        confirm.addEventListener('click', () => {
          if (current.busy) return;
          const reason = current.reason.trim();
          if (reason === '') {
            current.message = 'A waiver needs a reason.';
            message.textContent = current.message;
            input.focus();
            return;
          }
          current.busy = true;
          current.message = 'Recording…';
          confirm.disabled = true;
          confirm.setAttribute('aria-disabled', 'true');
          confirm.textContent = 'Recording…';
          message.textContent = current.message;
          void client.waiveTestChecklist(options.jobId, item.id, reason).then(
            () => {
              current.open = false;
              current.reason = '';
              current.busy = false;
              current.message = '';
              void client.refetchSnapshot().then(
                () => {
                  if (this.checklistWaiverStates.get(key) === current) this.checklistWaiverStates.delete(key);
                },
                () => {
                  // The waiver was recorded; a failed refresh is named in the
                  // form so the owner knows to reload rather than retry.
                  current.open = true;
                  current.busy = false;
                  current.message = 'Saved; the board could not refresh — reload to see it.';
                  this.checklistWaiverStates.set(key, current);
                  if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
                },
              );
            },
            (error: unknown) => {
              current.busy = false;
              current.message = error instanceof BoardApiError
                ? `Not recorded — ${error.detail ?? 'the server refused the waiver'}.`
                : 'Not recorded — the waiver could not be saved; try again.';
              if (this.checklistWaiverStates.get(key) === current) {
                confirm.disabled = false;
                confirm.setAttribute('aria-disabled', 'false');
                confirm.textContent = 'Record waiver';
                message.textContent = current.message;
              }
            },
          );
        });
        form.append(input, confirm, message);
        row.append(done, button, form);
        if ((current.doneMessage ?? '') !== '') row.append(doneMessage);
      }
      owner.append(row);
    }
    if (view.ownerItems.length === 0) owner.append(el('div', 'lbl', 'No owner checks.'));
    node.append(owner);
    return node;
  }

  /** A plan that waits for the owner: one card per plan, never one per
   * question, in look A. Cards waiting (#693 phase 2): a coral strip (a
   * question only the owner can answer) naming how many wait, what waiting
   * means, and "Open the deck", which opens the plan's deck in the Plan
   * room. A build plan ready to approve (phase 3): a yellow strip, what
   * approving means, and "Open the build plan". */
  private ownerPlanRow(row: OwnerPlanRow, surface: 'band' | 'bell' = 'band'): HTMLElement {
    const build = row.reason === 'build';
    // A draft to agree (#808) is shown as a build plan to approve is: green,
    // ready, with the way to that plan's build plan on PLAN.
    const agree = row.reason === 'agree';
    const conflict = row.reason === 'conflict';
    const repository = row.reason === 'repository';
    const board = row.reason === 'board';
    const node = el('article', `board-owner__row board-owner__row--plan${build ? ' board-owner__row--plan-build' : ''}${agree ? ' board-owner__row--plan-agree' : ''}${conflict ? ' board-owner__row--plan-conflict' : ''}${repository ? ' board-owner__row--plan-repository' : ''}${board ? ' board-owner__row--plan-board' : ''}`);
    node.dataset.planId = row.plan.id;
    node.dataset.reason = row.reason;
    const strip = el('div', 'board-owner__plan-strip');
    strip.append(
      el('span', 'pp-chip board-owner__plan-kind', '🗺️ Plan'),
      el('h3', 'board-owner__plan-headline', row.headline),
      this.ageNode('lbl board-owner__plan-when', row.ts, build || agree ? 'ready ' : repository ? 'failed ' : 'waiting ', ''),
    );
    const body = el('div', 'board-owner__plan-body');
    if (board && row.board !== undefined) {
      const summary = row.board;
      const state = this.boardStateOf(row, surface);
      const meta = el('p', 'lbl board-owner__board-meta', `${summary.optionCount} options · Recommended: ${summary.recommendedLabel}`);
      const consequence = el('p', 'board-owner__plan-consequence', planBoardRowConsequence(summary.releaseCount));
      const controls = el('div', 'board-owner__board-controls');
      const expand = el('button', 'pp-btn board-owner__plan-open', state.open ? 'Hide the board' : 'Review the board');
      expand.type = 'button';
      expand.setAttribute('aria-expanded', String(state.open));
      expand.setAttribute('aria-controls', `${row.actionId}-board`);
      expand.title = `Shows the board and its pictures without leaving this page`;
      if (surface === 'band') expand.dataset.actionId = row.actionId;
      else expand.dataset.focusKey = `bell:${row.actionId}`;
      expand.dataset.ownerFocusKey = `${surface}:${row.actionId}:toggle`;
      expand.addEventListener('click', () => { void this.toggleBoard(row, state); });
      const link = el('a', 'board-owner__board-link', 'Open in the Plan room');
      link.href = row.href;
      link.title = `Opens ${planNameInText(row.plan.name)} in the Plan room at the board`;
      controls.append(expand, link);
      const panel = el('div', 'board-owner__board');
      panel.id = `${row.actionId}-board`;
      panel.hidden = !state.open;
      if (state.open) {
        const summaryKey = this.summaryKeyOf(row);
        if (state.summaryKey !== summaryKey && !state.refreshing) {
          state.summaryKey = summaryKey;
          void this.loadBoard(row, state);
        }
        if (state.loading && state.view === null) panel.append(el('p', 'board-owner__board-loading', 'Reading the board…'));
        else if (state.error !== null && state.view === null) panel.append(el('p', 'board-owner__board-error', state.error));
        else if (state.view !== null && state.build !== null) {
          const question = state.view.questions.find((candidate) => candidate.key === summary.key);
          if (question === undefined) panel.append(el('p', 'board-owner__board-error', 'This board is not on the plan any more.'));
          else panel.append(this.boardElement(row, state, question));
        }
      }
      body.append(meta, consequence, controls, panel);
      node.append(strip, body);
      return node;
    }
    const open = el('a', 'pp-btn board-owner__plan-open', build || agree || repository ? 'Open the build plan' : conflict ? 'Open the card' : 'Open the deck');
    open.href = row.href;
    open.title = build || agree || repository
      ? `Opens ${planNameInText(row.plan.name)} in the Plan room at its build plan`
      : conflict
        ? `Opens ${planNameInText(row.plan.name)} in the Plan room at the conflict card`
        : `Opens ${planNameInText(row.plan.name)} in the Plan room with ${questionCount(row.plan.openQuestions)} ready, one at a time`;
    if (conflict) open.setAttribute('aria-label', `Open the card: ${row.conflictLabel ?? 'conflict'} on ${planDisplayName(row.plan.name)}`);
    if (surface === 'band') open.dataset.actionId = row.actionId;
    else open.dataset.focusKey = `bell:${row.actionId}`;
    body.append(el('p', 'board-owner__plan-consequence', conflict ? PLAN_CONFLICT_ROW_CONSEQUENCE : row.words ?? (build ? PLAN_BUILD_ROW_CONSEQUENCE : agree ? PLAN_AGREE_ROW_CONSEQUENCE : PLAN_ROW_CONSEQUENCE)), open);
    node.append(strip, body);
    return node;
  }

  /** The PLANS band (#693 phase 2): after FOR YOU, the plans in motion and
   * those settled today, in BUILD's order (plan-band.ts: what waits on the
   * owner, then in flight, then settled today in the calm done look), up to
   * five beside every plan that waits on the owner, with the stage each is
   * at; then "All plans", the plans past five and the cold ones (done
   * before today) behind it. Not drawn with nothing in motion and nothing
   * settled today (PLANS folds into the Empty row then, renderJobs) nor
   * when the server sends no plans block (one from before the band); a
   * server that could not read the plans gets a dashed line saying so, so a
   * plan with questions waiting is never silently missing. */
  private renderPlans(snapshot: BoardSnapshot): void {
    const mount = this.plansMount;
    const list = this.plansFor(snapshot);
    // The focus on a control here is put back with the rest of the board's
    // (captureFocusKey / restoreFocusKey), after the strip is drawn.
    if (list.state === 'absent' || list.state === 'folded') {
      mount.hidden = true;
      mount.replaceChildren();
      delete mount.dataset.state;
      return;
    }
    mount.hidden = false;
    const head = el('h2', 'board-band__head');
    head.id = 'board-plans-head';
    head.append(el('span', 'board-band__label', 'PLANS'));
    const all = el('a', 'board-plans__all', 'All plans');
    all.href = PLAN_ALL_HREF;
    all.dataset.focusKey = 'plans:all';
    if (list.state === 'unreadable') {
      mount.dataset.state = 'unreadable';
      const line = el('div', 'board-plans__unreadable');
      line.setAttribute('role', 'status');
      line.append(el('span', '', `The plans could not be read, so questions from ${PLANNER_NAME} may be waiting. Open them in the Plan room.`), all);
      mount.replaceChildren(head, line);
      return;
    }
    mount.dataset.state = 'listed';
    // "2 in motion · 1 settled today": what the band lists, in the words
    // its rows use; the cold plans are said under it, behind All plans.
    const count = el('span', 'board-band__count lbl');
    const parts = [[list.inMotion, ' in motion'], [list.settled, ' settled today']] as const;
    for (const [index, [number, words]] of parts.filter(([number]) => number > 0).entries()) {
      if (index > 0) count.append(document.createTextNode(' · '));
      count.append(el('span', 'num board-band__count-num', String(number)), document.createTextNode(words));
    }
    head.append(count);
    const rows = el('ul', 'board-plans__rows');
    for (const entry of list.shown) rows.append(this.planBandRow(entry));
    const foot = el('div', 'board-plans__foot');
    foot.append(all);
    if (list.more > 0) foot.append(el('span', 'lbl board-plans__more', `+${list.more} more`));
    const cold = plansColdWords(list.cold);
    if (cold !== null) {
      // Seen as BUILD's quiet count ("+K older settled"); a screen reader
      // hears what it is.
      const behind = el('span', 'lbl board-plans__cold', cold);
      behind.append(el('span', 'board-plan__sr', `, done before today, in All plans`));
      foot.append(behind);
    }
    mount.replaceChildren(head, rows, foot);
  }

  /** One plan: its name (the whole row opens it in the Plan room) and its
   * three stages as the Plan room's strip draws them (planStepTable):
   * passed ticked green, in motion yellow, the cards that wait coral with
   * their count, the rest dashed. A plan settled today says so beside its
   * name, in the calm done look. */
  private planBandRow({ plan, band }: PlansBandEntry<PlanBoardView>): HTMLElement {
    const row = el('li', 'board-plan');
    row.dataset.planId = plan.id;
    row.dataset.stage = planStage(plan);
    row.dataset.band = band;
    const shown = planDisplayName(plan.name);
    const name = el('a', shown === plan.name ? 'board-plan__name' : 'board-plan__name board-plan__name--unnamed', shown);
    name.href = planRoomHref(plan.id);
    name.dataset.focusKey = `plans:${plan.id}`;
    const stages = el('ol', 'board-plan__stages');
    stages.setAttribute('aria-label', `Where ${planNameInText(plan.name)} stands`);
    // The strip's table (planStepTable): the chip shows the step, a tick
    // once passed and the count while cards wait; the step's words follow
    // for a screen reader, as the strip shows them.
    for (const step of planStepTable({ ...plan, planning: true })) {
      const chip = el('li', 'pp-chip board-plan__stage', step.label);
      chip.dataset.step = step.id;
      chip.dataset.state = step.state;
      chip.dataset.tone = step.tone;
      if (step.state === 'now') chip.setAttribute('aria-current', 'step');
      const mark = step.state === 'done'
        ? ' ✓'
        : step.id === 'decide' && step.state === 'now'
          ? ` · ${plan.openQuestions}`
          : step.id === 'build' && (plan.build?.started === true || plan.build?.unreadable === true) ? ` · ${step.word}` : null;
      if (mark !== null) {
        const seen = el('span', 'board-plan__mark', mark);
        seen.setAttribute('aria-hidden', 'true');
        chip.append(seen);
      }
      // The mark is for the eye; a screen reader hears the step's words
      // once, here: "Build plan, 2 of 8 merged".
      chip.append(el('span', 'board-plan__sr', `, ${step.word}`));
      stages.append(chip);
    }
    const tags = [
      ...(plan.gameDev === true ? [el('span', 'pp-chip board-plan__mode', 'GAME DEV')] : []),
      ...(band === 'settled' ? [el('span', 'lbl board-plan__settled', 'settled today')] : []),
    ];
    if (tags.length > 0) {
      const lead = el('div', 'board-plan__lead');
      lead.append(name, ...tags);
      row.append(lead);
    } else {
      row.append(name);
    }
    row.append(stages);
    // A heist that waits for the owner's merge (#693 phase 3): said in
    // green, the colour of a pull request ready to merge; beside it, in
    // coral, the heists that stopped or are held.
    const ready = buildReadyWords(plan.build);
    const stopped = buildStoppedWords(plan.build);
    if (ready !== null || stopped !== null) {
      const notes = el('div', 'board-plan__notes');
      if (ready !== null) notes.append(el('span', 'pp-chip board-plan__ready', ready));
      if (stopped !== null) notes.append(el('span', 'pp-chip board-plan__stopped', stopped));
      row.append(notes);
    }
    return row;
  }

  /** The ready card's media block: the captures bound to its exact head
   * (stills open the capture viewer, clips play in place), then one line saying
   * where they stand on the PR/MR. Captures of older heads are counted as
   * superseded and never shown as current. */
  private ownerPrMedia(media: OwnerPrMediaView, provider: 'github' | 'gitlab' | undefined, surface: 'band' | 'bell'): HTMLElement {
    const block = el('div', 'board-owner__media');
    const plural = (count: number): string => (count === 1 ? '' : 's');
    const change = provider === 'gitlab' ? 'MR' : 'PR';
    const coverage = media.coverage ?? null;
    if (media.items.length === 0) {
      if (media.superseded > 0) {
        block.append(el(
          'div',
          'lbl board-owner__media-note',
          `📸 ${media.superseded} capture${plural(media.superseded)} from an older head — superseded, not shown`,
        ));
      }
      for (const line of coverageLines(coverage)) block.append(line);
      return block;
    }
    const strip = el('div', 'board-owner__media-strip');
    for (const item of media.items) strip.append(this.mediaPreview(item, surface));
    const publication = media.publication;
    const detail = publication?.detail ?? null;
    const where = publication === null
      ? ''
      : publication.state === 'published'
        ? ` · posted to the ${change} ✓`
        : publication.state === 'pending'
          ? ` · posting to the ${change}…${detail === null ? '' : ` (${detail})`}`
          : publication.state === 'failed'
            ? ` · not posted to the ${change}: ${detail ?? 'see the service log'}`
            : ` · board only${detail === null ? '' : `: ${detail}`}`;
    const older = media.superseded > 0 ? ` · ${media.superseded} older superseded` : '';
    const filmed = media.items.filter((item) => item.capturedBy === 'gc').length;
    const by = filmed === 0 ? '' : filmed === media.items.length ? ' · filmed by Gru Command' : ` · ${filmed} filmed by Gru Command`;
    block.append(
      strip,
      el('div', 'lbl board-owner__media-note', `📸 ${media.items.length} capture${plural(media.items.length)} at ${media.headSha.slice(0, 8)}${by}${older}${where}`),
    );
    for (const line of coverageLines(coverage)) block.append(line);
    return block;
  }

  /** One capture's preview node, reused across renders on its surface. */
  private mediaPreview(item: OwnerPrMediaItemView, surface: 'band' | 'bell'): HTMLElement {
    const key = `${surface}:${item.id}`;
    this.mediaSeen.set(item.id, Date.now());
    const cached = this.mediaNodes.get(key);
    if (cached !== undefined) return cached;
    const label = captureLabel(item);
    const figure = el('figure', `board-owner__shot board-owner__shot--${item.kind}`);
    figure.dataset.mediaId = item.id;
    const frame = el('div', 'board-owner__shot-frame', 'loading…');
    figure.append(frame, el('figcaption', 'board-owner__shot-caption', `${label} · ${item.caption}`));
    this.mediaNodes.set(key, figure);
    void this.mediaUrl(item.id).then((loaded) => {
      if ('error' in loaded) {
        frame.textContent = `preview unavailable: ${loaded.error}`;
        return;
      }
      frame.textContent = '';
      if (item.kind === 'video') {
        const video = document.createElement('video');
        video.src = loaded.url;
        video.controls = true;
        video.preload = 'metadata';
        video.muted = true;
        video.playsInline = true;
        video.setAttribute('aria-label', item.caption);
        // The player owns every click on a clip, so its way into the viewer
        // is a button of its own.
        const expand = el('button', 'board-owner__shot-expand', '🖼️');
        expand.type = 'button';
        expand.title = 'Open in the capture viewer';
        expand.setAttribute('aria-label', `Open in the capture viewer: ${item.caption}`);
        expand.addEventListener('click', () => this.openCaptures(item.id));
        frame.append(video, expand);
        return;
      }
      // The still is the button: it opens the viewer on this capture, inside
      // the board, with the card's other captures one arrow key away.
      const open = el('button', 'board-owner__shot-link');
      open.type = 'button';
      open.title = 'Open in the capture viewer';
      open.addEventListener('click', () => this.openCaptures(item.id));
      const image = document.createElement('img');
      image.src = loaded.url;
      image.alt = item.caption;
      image.loading = 'lazy';
      open.append(image);
      frame.append(open);
    });
    return figure;
  }

  /** Open the capture viewer on one capture of a ready card. The card is
   * read from the current snapshot at the click, since a preview node
   * outlives the render that built it and its neighbours may have changed. */
  private openCaptures(id: string): void {
    const pr = (this.snapshot?.ownerPrs ?? []).find((row) => row.media?.items.some((item) => item.id === id) === true);
    const media = pr?.media;
    // A preview on screen always has its card in the snapshot; a click that
    // races the card's removal opens nothing.
    if (pr === undefined || media === undefined || media === null) return;
    this.captureViewer?.handle.close();
    // One clip plays at a time: the card's players stop behind the viewer.
    for (const video of document.querySelectorAll<HTMLVideoElement>('.board-owner__shot video')) video.pause();
    const handle = openCaptureViewer({
      title: pr.jobTitle,
      headSha: media.headSha,
      items: media.items,
      startId: id,
      load: (itemId) => this.mediaUrl(itemId),
      onClose: () => {
        if (this.captureViewer?.handle === handle) this.captureViewer = null;
      },
    });
    this.captureViewer = { handle, prId: pr.id, headSha: media.headSha, ids: media.items.map((item) => item.id) };
  }

  /** Tell the open viewer when its card no longer shows the captures it was
   * opened on (a new head, or a capture added or removed). A card that is
   * merely missing from one snapshot says nothing about its captures. */
  private syncCaptureViewer(snapshot: BoardSnapshot): void {
    const viewer = this.captureViewer;
    if (viewer === null) return;
    const row = (snapshot.ownerPrs ?? []).find((pr) => pr.id === viewer.prId);
    const media = row?.media ?? null;
    const changed =
      row !== undefined &&
      (media === null ||
        media.headSha !== viewer.headSha ||
        media.items.length !== viewer.ids.length ||
        media.items.some((item, at) => item.id !== viewer.ids[at]));
    viewer.handle.setNotice(changed ? CAPTURE_VIEWER_STALE_NOTICE : null);
  }

  /** A capture's object URL, fetched once per pairing. A refused fetch keeps
   * its named reason until the next pairing, never a retry storm. */
  private mediaUrl(id: string): Promise<{ readonly url: string } | { readonly error: string }> {
    const cached = this.mediaUrls.get(id);
    if (cached !== undefined) return cached;
    const client = this.boardClient;
    if (client === null) return Promise.resolve({ error: 'board not paired' });
    if (typeof URL.createObjectURL !== 'function') return Promise.resolve({ error: 'this browser cannot show previews' });
    const generation = this.clientGeneration;
    const pending: Promise<{ readonly url: string } | { readonly error: string }> = client
      .fetchMedia(id)
      .then((blob) => {
        // A fetch that outlived its pairing or its cache entry creates nothing.
        if (generation !== this.clientGeneration || this.mediaUrls.get(id) !== pending) return { error: 'superseded' };
        const url = URL.createObjectURL(blob);
        this.mediaObjectUrls.set(id, url);
        return { url };
      })
      .catch((error: unknown) => ({
        error: error instanceof BoardApiError ? (error.code ?? `HTTP ${error.status}`) : 'network error',
      }));
    this.mediaUrls.set(id, pending);
    return pending;
  }

  /** Drop the previews and object URLs of captures no card has shown for
   * {@link MEDIA_PREVIEW_GRACE_MS}: a card that blinks out for one snapshot
   * keeps its previews (and a playing clip keeps playing). */
  private pruneMedia(snapshot: BoardSnapshot): void {
    const now = Date.now();
    // Every capture on a card in THIS snapshot is current, however long the
    // board was quiet before it arrived.
    for (const pr of snapshot.ownerPrs ?? []) for (const item of pr.media?.items ?? []) this.mediaSeen.set(item.id, now);
    // So is every capture in the open viewer, even after its card has left.
    for (const id of this.captureViewer?.ids ?? []) this.mediaSeen.set(id, now);
    this.syncCaptureViewer(snapshot);
    const cutoff = now - MEDIA_PREVIEW_GRACE_MS;
    for (const [id, seen] of this.mediaSeen) {
      if (seen >= cutoff) continue;
      const url = this.mediaObjectUrls.get(id);
      if (url !== undefined) URL.revokeObjectURL(url);
      this.mediaObjectUrls.delete(id);
      this.mediaUrls.delete(id);
      this.mediaSeen.delete(id);
      for (const key of [...this.mediaNodes.keys()]) if (key.slice(key.indexOf(':') + 1) === id) this.mediaNodes.delete(key);
    }
  }

  private resetMedia(): void {
    // The viewer shows these object URLs: it closes before they are revoked.
    this.captureViewer?.handle.close();
    for (const url of this.mediaObjectUrls.values()) URL.revokeObjectURL(url);
    this.mediaObjectUrls.clear();
    this.mediaUrls.clear();
    this.mediaNodes.clear();
    this.mediaSeen.clear();
  }

  // ------------------------------------------------------------------
  // Cockpit (owner-approved rework 2026-10-17): the command bar's health
  // pill and the KPI cards at the top of the board column. They replace
  // the slim status strip and read its derivations, so neither can
  // disagree with the board below them.
  // ------------------------------------------------------------------

  /** The health pill: the checks that need a look first (pink, with their
   * flag), then the rest; the wake chip rides at its end. The dot
   * is decoration — the summary text carries the fact (never colour alone). */
  private renderHealth(snapshot: BoardSnapshot): void {
    const pill = healthPill(snapshot, Date.now(), this.lastKnown());
    this.healthMount.hidden = false;
    this.healthMount.dataset.state = pill.state;
    this.healthMount.dataset.lastKnown = String(pill.lastKnown);
    this.healthMount.title = pill.title;
    this.healthSummary.replaceChildren(...withNumberSlots(pill.summary));
    // One calm line (owner pick 2026-11-20): the readings that need no look
    // fold behind "details"; a reading that needs a look always shows, by
    // name. The choice is the operator's and is remembered on this browser.
    this.syncHealthDetails(pill.parts.filter((part) => !part.problem).length);
    this.healthParts.replaceChildren();
    for (const part of pill.parts) {
      const node = el('span', `command-health__part command-health__part--${part.tone}`);
      node.dataset.check = part.id;
      node.dataset.problem = String(part.problem);
      node.title = part.title;
      // The reading, then its flag: one node each.
      const reading = el('span', 'command-health__reading');
      reading.append(...withNumberSlots(part.text));
      node.append(reading);
      if (part.flag !== null) {
        const flag = el('span', `pp-chip ${part.tone === 'alert' ? 'pp-chip--alert' : 'pp-chip--work'} command-health__flag`);
        flag.append(...withNumberSlots(part.flag));
        node.append(flag);
      }
      this.healthParts.append(node);
    }
    this.renderUpdateControl(snapshot);
    this.renderTrackerChips(snapshot);
  }

  /** The Update Now button and its progress (owner request 2026-11-26):
   * one press runs what a terminal `gru update` runs. It lives in its own
   * slot before the readings, never inside them: a laptop-width pill cuts
   * the readings off ("deploy 3 behind…"), and the button went with them. */
  private renderUpdateControl(snapshot: BoardSnapshot): void {
    let slot = this.healthMount.querySelector<HTMLElement>('.command-health__update-slot');
    if (slot === null) {
      slot = el('span', 'command-health__update-slot');
      this.healthParts.before(slot);
    }
    const control = updateControl(this.updateFollow, snapshot.build ?? null);
    // Offered only on a live board: a last-known snapshot authorizes no
    // action, and a press could not reach the service anyway. The progress
    // text stays, since an update's own restart drops the board's socket.
    const offered = control.offer && this.boardClient !== null && !this.lastKnown();
    slot.dataset.update = this.updateFollow.step;
    slot.replaceChildren();
    slot.hidden = control.status === null && !offered;
    if (control.status !== null) {
      const status = el('span', `command-health__update-status command-health__update-status--${control.tone ?? 'work'}`, control.status);
      status.setAttribute('role', 'status');
      slot.append(status);
    }
    if (!offered) return;
    const button = document.createElement('button');
    button.type = 'button';
    // A pp-btn (filled, shadowed), so it never reads as one of the pills.
    button.className = 'pp-btn command-health__update';
    const icon = el('span', 'command-health__update-icon', '↻');
    icon.setAttribute('aria-hidden', 'true');
    button.append(icon, document.createTextNode('Update Now'));
    button.title = UPDATE_BUTTON_TITLE;
    button.setAttribute('aria-label', UPDATE_BUTTON_TITLE);
    button.dataset.actionId = 'deploy-update';
    // A pointer press on a button that just moved or appeared under the
    // pointer is a press meant for something else: it does nothing.
    button.addEventListener('click', (event) => {
      if (this.updatePress.counts(event)) this.startUpdate();
    });
    slot.append(button);
  }

  private setUpdateFollow(next: UpdateFollow): void {
    this.updateFollow = next;
    if (this.snapshot !== null) this.renderHealth(this.snapshot);
  }

  private stopUpdateFollow(): void {
    if (this.updateTimer !== null) clearTimeout(this.updateTimer);
    this.updateTimer = null;
  }

  private startUpdate(): void {
    const client = this.boardClient;
    if (client === null || this.updateFollow.step === 'starting' || this.updateFollow.step === 'running') return;
    const generation = this.clientGeneration;
    this.updateDeadline = Date.now() + UPDATE_FOLLOW_TIMEOUT_MS;
    this.setUpdateFollow({ step: 'starting', previousRollId: null });
    void (async () => {
      // The record before the press, so a POST that gets no answer is never
      // followed onto an older update. No answer here: nothing was started.
      let previousRollId: string | null;
      try {
        previousRollId = (await client.rollState())?.rollId ?? null;
      } catch (error) {
        if (generation !== this.clientGeneration) return;
        this.setUpdateFollow({ step: 'failed', detail: updateRefusal(error, 'the service did not answer, so no update was started') });
        return;
      }
      if (generation !== this.clientGeneration) return;
      this.updateFollow = { step: 'starting', previousRollId };
      try {
        // 202: our update. 409: one already running (a terminal gru
        // update, another tab), which this page follows instead.
        const { roll } = await client.startUpdate();
        if (generation !== this.clientGeneration) return;
        this.advanceUpdate(followRoll(this.updateFollow, roll), generation);
      } catch (error) {
        if (generation !== this.clientGeneration) return;
        if (error instanceof BoardApiError) {
          this.setUpdateFollow({ step: 'failed', detail: updateRefusal(error, '') });
        } else {
          // No answer: the update may have started. Follow the record.
          this.advanceUpdate(lostContact(this.updateFollow), generation);
        }
      }
    })();
  }

  /** Show the next step; keep polling while the update runs, reload once
   * the relaunched service has marked it done. */
  private advanceUpdate(next: UpdateFollow, generation: number): void {
    this.setUpdateFollow(next);
    this.stopUpdateFollow();
    if (next.step === 'done') {
      this.reloadPage();
      return;
    }
    if (next.step !== 'running') return;
    this.updateTimer = setTimeout(() => {
      this.updateTimer = null;
      void this.pollUpdate(generation);
    }, UPDATE_POLL_MS);
  }

  private async pollUpdate(generation: number): Promise<void> {
    const client = this.boardClient;
    if (generation !== this.clientGeneration || client === null) return;
    if (Date.now() > this.updateDeadline) {
      this.setUpdateFollow({ step: 'failed', detail: UPDATE_TIMED_OUT_DETAIL });
      return;
    }
    let next: UpdateFollow;
    try {
      next = followRoll(this.updateFollow, await client.rollState());
    } catch {
      next = lostContact(this.updateFollow);
    }
    if (generation !== this.clientGeneration) return;
    this.advanceUpdate(next, generation);
  }

  /** The health pill's "details" control: created once beside the summary,
   * shown only while there are calm readings to fold, and kept in step with
   * the remembered choice. */
  private syncHealthDetails(calm: number): void {
    let toggle = this.healthMount.querySelector<HTMLButtonElement>('.command-health__more');
    if (toggle === null) {
      toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'command-health__more';
      toggle.setAttribute('aria-controls', this.healthParts.id);
      toggle.addEventListener('click', () => {
        this.healthDetailsOpen = !this.healthDetailsOpen;
        writeHealthDetailsPref(this.healthDetailsOpen);
        this.applyHealthDetails();
      });
      this.healthSummary.after(toggle);
    }
    toggle.hidden = calm === 0;
    toggle.dataset.calm = String(calm);
    this.applyHealthDetails();
  }

  private applyHealthDetails(): void {
    const toggle = this.healthMount.querySelector<HTMLButtonElement>('.command-health__more');
    this.healthMount.dataset.details = this.healthDetailsOpen ? 'open' : 'closed';
    if (toggle === null) return;
    const calm = Number(toggle.dataset.calm ?? '0');
    // The label in a span: the toggle keeps the longer label's width either
    // way (components.css), so opening or closing details never moves
    // Update Now beside it (#714).
    toggle.replaceChildren(el('span', 'command-health__more-label', this.healthDetailsOpen ? 'hide details' : 'details'));
    toggle.setAttribute('aria-expanded', String(this.healthDetailsOpen));
    // The name starts with the visible text (a voice user says "details").
    toggle.setAttribute(
      'aria-label',
      this.healthDetailsOpen
        ? 'hide details: the system health readings that need no look'
        : `details: show ${calm} system health ${calm === 1 ? 'reading' : 'readings'} that ${calm === 1 ? 'needs' : 'need'} no look`,
    );
  }

  /** Six KPI cards (five when the server sends no raids block): a headline
   * number that stands alone, then labelled facts. Every number keeps its
   * `data-kpi` identity; zeros fade, alerts carry a ▲ beside the colour. */
  private renderKpis(snapshot: BoardSnapshot): void {
    this.kpiMount.hidden = false;
    const cards = cockpitCards(snapshot, Date.now(), this.sectionsFor(snapshot));
    const grid = el('div', 'cockpit-kpis__grid');
    // Five cards (no raids block) fill five columns, never six with a hole.
    grid.dataset.count = String(cards.length);
    grid.append(...cards.map((card) => this.kpiCard(card)));
    this.kpiMount.replaceChildren(grid);
  }

  private kpiCard(card: CockpitCard): HTMLElement {
    // A labelled group, not a heading or region landmark (#401): the cards
    // render on every page, and six headings ahead of FOR YOU would pad
    // screen-reader navigation. The visible label is its accessible name.
    // A card whose own headline is zero steps back (owner pick 2026-11-20):
    // colour only, so nothing moves when the count leaves zero. An alert on
    // the card keeps it at full strength.
    const quiet = isQuietCard(card);
    const node = el(
      'article',
      `cockpit-card cockpit-card--${card.id}${card.off ? ' cockpit-card--off' : ''}${quiet ? ' cockpit-card--quiet' : ''}`,
    );
    node.dataset.card = card.id;
    node.setAttribute('role', 'group');
    node.setAttribute('aria-label', card.label);
    const head = el('div', 'cockpit-card__head');
    const mark = el('span', 'cockpit-card__mark');
    mark.setAttribute('aria-hidden', 'true');
    head.append(mark, el('span', 'cockpit-card__label', card.label));
    if (card.aside !== null) {
      const aside = el('span', 'cockpit-card__aside', card.aside);
      if (card.asideTitle !== undefined && card.asideTitle !== null) aside.title = card.asideTitle;
      head.append(aside);
    }
    const headline = el('div', 'cockpit-card__headline');
    const big = el('span', 'num cockpit-card__big', card.headline.value);
    if (card.headline.kpi !== null) big.dataset.kpi = card.headline.kpi;
    big.title = card.headline.title;
    headline.append(big, el('span', 'cockpit-card__unit', card.headline.unit));
    // The card is the strip grid's own two-track subgrid: head above, body
    // below. The head track is shared by the row, so every card's head is
    // exactly as tall as the row's tallest without reserving blank height.
    const body = el('div', 'cockpit-card__body');
    body.append(headline);
    node.append(head, body);
    const flow = card.flow;
    if (flow !== null) {
      const bar = el('div', 'cockpit-flow');
      bar.setAttribute('role', 'img');
      bar.setAttribute('aria-label', flow.map((stage) => `${stage.value} ${stage.stage.replace('-', ' ')}`).join(', '));
      for (const stage of flow) {
        if (stage.value === 0) continue;
        const segment = el('span', `cockpit-flow__seg cockpit-flow__seg--${stage.stage}`);
        segment.style.flexGrow = String(stage.value);
        bar.append(segment);
      }
      body.append(bar);
    }
    const facts = el('p', 'cockpit-card__facts');
    for (const fact of card.facts) {
      const stage = fact.stage;
      const item = el(
        'span',
        `cockpit-fact${fact.value === 0 ? ' cockpit-fact--zero' : ''}${fact.alert ? ' cockpit-fact--alert' : ''}${stage === undefined ? '' : ` cockpit-fact--stage cockpit-fact--${stage}`}`,
      );
      item.title = fact.title;
      const num = el('span', 'num cockpit-fact__num', String(fact.value));
      num.dataset.kpi = fact.kpi;
      num.title = fact.title;
      item.append(num, el('span', 'cockpit-fact__label', fact.label));
      facts.append(item);
    }
    for (const text of card.notes) facts.append(el('span', 'cockpit-fact cockpit-fact--note', text));
    if (facts.childElementCount > 0) body.append(facts);
    return node;
  }

  // ------------------------------------------------------------------
  // Tracker chip: wake count (the tracker
  // GROUPS themselves render in stripGroupsNode from the same derivation).
  // ------------------------------------------------------------------

  private renderTrackerChips(snapshot: BoardSnapshot): void {
    // NEEDS GRU (the LIVE machine queue) renders once, as the attention
    // card's Gru line, whose title carries the full explanation (alertsCard). It never
    // rings the owner bell — the FOR YOU band is the human-facing surface.
    // Wake tracker: every autonomous wake is a durable `gru.wake` event.
    // Count and last-wake time are INDEPENDENT facts derived ONLY from
    // snapshot.wakes (never from Silas): only 0 + no/invalid stamp is the
    // honest no-wakes state; a supplied valid stamp is never discarded, and
    // a missing stamp with a count is "last wake unknown", never
    // fabricated. Issue #219: deferred (avoided) wakes render beside the
    // count — counts and reasons — so suppression is as visible as firing.
    const wakes = snapshot.wakes;
    const deferred = wakes.deferred;
    const deferredCount = deferred?.count ?? 0;
    const stamp = wakes.lastAt;
    const parsed = validWakeStamp(stamp);
    // 0 + no/invalid stamp is the honest no-wakes state even when avoidances
    // are tallied alongside it: no wake ever fired, so the fire time is not
    // "unknown" — the deferred demand is an additional, separate fact.
    this.wakesChip.hidden = false;
    this.wakesChip.replaceChildren();
    if (wakes.count === 0 && parsed === null) {
      this.wakesChip.append(
        document.createTextNode('⚡ no wakes yet · '),
        el('span', 'num board-wakes__count', '0'),
      );
      this.wakesChip.title = 'No autonomous Gru wakes yet.';
    } else {
      this.wakesChip.append(
        document.createTextNode('⚡ '),
        el('span', 'num board-wakes__count', String(wakes.count)),
        document.createTextNode(` wake${wakes.count === 1 ? '' : 's'} · `),
      );
      if (parsed !== null) {
        this.wakesChip.append(this.ageSplitNode('wake', parsed, ' ago'));
        this.wakesChip.title = `${wakes.count} autonomous Gru wake turn${wakes.count === 1 ? '' : 's'} opened; last ${formatClockTime(parsed)}.`;
      } else {
        this.wakesChip.append(el('span', 'board-wakes__unknown', 'last wake unknown'));
        this.wakesChip.title = `${wakes.count} autonomous Gru wake turn${wakes.count === 1 ? '' : 's'} opened; last wake time unknown.`;
      }
    }
    if (deferredCount > 0) {
      this.wakesChip.append(
        document.createTextNode(' · '),
        el('span', 'num board-wakes__deferred', String(deferredCount)),
        document.createTextNode(` deferred${deferred?.truncated === true ? '+' : ''}`),
      );
      this.wakesChip.title +=
        ` ${deferredCount}${deferred?.truncated === true ? '+' : ''} wake demand${deferredCount === 1 ? '' : 's'} deferred (avoided): ` +
        (Object.entries(deferred?.reasons ?? {}).length === 0
          ? 'reasons unavailable'
          : Object.entries(deferred?.reasons ?? {})
              .sort(([a], [b]) => b.localeCompare(a))
              .map(([reason, n]) => `${n} ${reason}`)
              .join(', ')) +
        (deferred?.truncated === true ? ' — tally truncated at the scan cap' : '');
    }
  }

  // ------------------------------------------------------------------
  // Client-side age counters
  // ------------------------------------------------------------------

  private ageNode(className: string, since: string | null, prefix = '', suffix = ''): HTMLElement {
    const node = el('span', className);
    node.dataset.since = since ?? '';
    node.dataset.prefix = prefix;
    node.dataset.suffix = suffix;
    this.refreshAge(node);
    this.ageNodes.add(node);
    return node;
  }

  /** Live age with its numeric part in a reserved tabular slot: lead word
   * ("wake"), the digits, then the unit letter + tail ("m ago") — a refresh
   * grows the digits inside the reserved box (9m → 10m moves nothing). */
  private ageSplitNode(lead: string, since: string, tail: string): HTMLElement {
    const node = el('span', 'board-age-split');
    node.dataset.mode = 'split';
    node.dataset.since = since;
    node.dataset.tail = tail;
    if (lead !== '') node.append(el('span', 'board-age-split__lead', `${lead} `));
    node.append(el('span', 'num board-age-split__num'), el('span', 'board-age-split__unit'));
    this.refreshAge(node);
    this.ageNodes.add(node);
    return node;
  }

  private refreshAge(node: HTMLElement): void {
    const since = node.dataset.since !== undefined && node.dataset.since !== '' ? node.dataset.since : null;
    if (node.dataset.mode === 'split') {
      const num = node.querySelector<HTMLElement>('.board-age-split__num');
      const unit = node.querySelector<HTMLElement>('.board-age-split__unit');
      if (num === null || unit === null) return;
      const age = formatAge(since);
      const parts = /^(\d+)([smhd])$/.exec(age);
      if (parts === null) {
        // Honest em dash: no fabricated number, no reserved gap.
        num.hidden = true;
        unit.textContent = `${age}${node.dataset.tail ?? ''}`;
      } else {
        num.hidden = false;
        num.textContent = parts[1]!;
        unit.textContent = `${parts[2]!}${node.dataset.tail ?? ''}`;
      }
      return;
    }
    node.textContent = `${node.dataset.prefix ?? ''}${formatAge(since)}${node.dataset.suffix ?? ''}`;
  }

  private ensureAgeTicker(): void {
    if (this.ageTimer !== null) return;
    this.ageTimer = setInterval(() => {
      // A no-checks ready row lapsed with no newer snapshot: the board
      // says so on its own clock (owner-band.ts prRowLapsed).
      if (this.ownerLapseAt !== null && Date.now() >= this.ownerLapseAt && this.snapshot !== null) {
        this.renderSnapshot(this.snapshot);
      }
      for (const node of this.ageNodes) {
        if (!node.isConnected) {
          this.ageNodes.delete(node);
          continue;
        }
        this.refreshAge(node);
      }
    }, 1_000);
  }

  get current(): BoardSnapshot | null {
    return this.snapshot;
  }

  // ------------------------------------------------------------------
  // Attention-bucketed dense job rows
  // ------------------------------------------------------------------

  /** The approved six-section stack, in order: For you (owner mount,
   * rendered above) → In flight → Pipeline → For Gru → Settled → Cold.
   * Every section always exists (a valid shortcut target) with either
   * rows or a compact empty state. In flight previews 5, Pipeline 5,
   * Settled 3; For Gru and Cold render no rows until deliberately
   * expanded; disclosures are reversible and survive snapshot pushes. */
  /** The single per-render sections derivation (memoized for this
   * render pass): the nav strip, the cockpit's KPI cards and the
   * section bodies read the SAME classification — stopped/live-worker
   * truth included — so their counts cannot drift apart between renders. */
  private sectionsFor(snapshot: BoardSnapshot): ReturnType<typeof boardSections> {
    // Snapshot-only: the stopped/live-worker truth derives from the same
    // snapshot, so the cards and the section bodies cannot drift.
    this.currentSections ??= snapshotSections(snapshot, Date.now());
    return this.currentSections;
  }

  /** The PLANS band's plans (plan-band.ts): each plan's band from its own
   * facts and what FOR YOU counts for it, BUILD's rows. */
  private plansFor(snapshot: BoardSnapshot): PlansBandList<PlanBoardView> {
    this.currentPlans ??= plansBandList(snapshot.plans, { forYou: roomCounts(ownerRows(snapshot)).byPlan, now: Date.now() });
    return this.currentPlans;
  }

  private renderJobs(snapshot: BoardSnapshot): void {
    const missingFocused = document.activeElement instanceof HTMLElement && document.activeElement.id === 'board-job-missing';
    this.mount.replaceChildren();
    if (this.missingJob !== null) {
      const missing = el('p', 'board-jobs__missing', 'That heist is no longer on the board.');
      missing.id = 'board-job-missing';
      missing.setAttribute('role', 'status');
      missing.tabIndex = -1;
      this.mount.append(missing);
      if (missingFocused) missing.focus({ preventScroll: true });
    }
    const unacked = unackedByJob(snapshot);
    // Section truth: the live needs-Gru view counts only LIVE rows. The
    // stopped-worker map carries the supervision stop (waiting-on-rearm)
    // truth for working lanes; terminal-job notifications stay in the bell.
    // The live-worker stamps keep a re-dispatched lane's fresh registration
    // on the stall clock's floor (never falsely COLD — twelve-followthrough
    // A1/E1). The SAME derivation feeds the shortcut strip (one source:
    // strip counts and section bodies can never disagree).
    const sections = this.sectionsFor(snapshot);
    const stoppedWorkers = stoppedWorkersByJob(snapshot.agents);
    this.jobSignals = { unacked, stoppedWorkers };
    const nodes = [
      this.jobsSection('in-flight', sections.bands.get('in-flight') ?? [], unacked, stoppedWorkers),
      this.pipelineSection(sections),
      this.forGruSection(sections.bands.get('needs-you') ?? [], unacked, stoppedWorkers, snapshot),
      this.jobsSection('settled', settledJobs(sections.bands.get('settled') ?? []), unacked, stoppedWorkers),
      this.coldSection(sections.bands.get('cold') ?? [], unacked, stoppedWorkers),
    ];
    // Cockpit rework: a section with rows is a card, in the approved order;
    // only EMPTY sections fold into the one Empty row after the cards.
    // PLANS with no open plan folds there too, first, as the shortcut
    // strip orders it (its band after FOR YOU is not drawn then).
    const empty = [
      ...(this.plansFor(snapshot).state === 'folded' ? [this.plansPill(this.plansFor(snapshot).cold)] : []),
      ...nodes.filter((node) => node.dataset.empty === 'true'),
    ];
    this.mount.append(...nodes.filter((node) => node.dataset.empty !== 'true'));
    if (empty.length > 0) {
      const row = el('div', 'board-folded');
      row.append(el('span', 'board-folded__lead lbl', 'Empty'), ...empty);
      this.mount.append(row);
    }
    const seenIds = new Set<string>();
    for (const group of sections.bands.values()) for (const entry of group) seenIds.add(entry.job.id);
    for (const group of sections.children.values()) for (const entry of group) seenIds.add(entry.job.id);
    for (const id of seenIds) this.knownJobIds.add(id);
    this.firstJobsRender = false;
  }

  /** Shared section shell: sticky head (label + authoritative count) and
   * the body region every disclosure targets by a stable id. */
  private sectionShell(
    sectionId: SectionId,
    cssBand: string,
    label: string,
    countText: string,
  ): { section: HTMLElement; head: HTMLElement; body: HTMLElement; bodyId: string } {
    const section = el('section', `board-band board-band--${cssBand}`);
    section.id = `board-section-${sectionId}`;
    section.dataset.section = sectionId;
    const headId = `${section.id}-head`;
    const bodyId = `${section.id}-body`;
    section.setAttribute('aria-labelledby', headId);
    const head = el('h2', 'board-band__head');
    head.id = headId;
    head.append(el('span', 'board-band__label', label), el('span', 'board-band__count lbl', countText));
    const body = el('div', 'board-band__body');
    body.id = bodyId;
    section.append(head, body);
    return { section, head, body, bodyId };
  }

  /** A disclosure control with proper name/state/controls and a stable
   * focus key — the SAME control before and after a snapshot push. */
  private sectionToggle(input: {
    sectionId: SectionId;
    bodyId: string;
    expanded: boolean;
    label: string;
  }): HTMLButtonElement {
    const button = el('button', 'board-band__more');
    button.type = 'button';
    button.dataset.focusKey = `section:${input.sectionId}`;
    button.setAttribute('aria-expanded', String(input.expanded));
    button.setAttribute('aria-controls', input.bodyId);
    button.textContent = input.label;
    return button;
  }

  private rerender(): void {
    if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
  }

  private emptyLine(text: string): HTMLElement {
    return el('div', 'board-band__empty lbl', text);
  }

  /** An empty section folds into the Empty row (cockpit rework): a pill
   * that keeps the section's id — the shortcut strip still lands on it —
   * and carries why it is empty for screen readers and the tooltip. */
  private emptySection(sectionId: SectionId, label: string, count: '0' | '—', reason: string): HTMLElement {
    const pill = el('span', 'board-folded__pill');
    pill.id = `board-section-${sectionId}`;
    pill.dataset.section = sectionId;
    pill.dataset.empty = 'true';
    // `—` is unknown (the server does not send that section), never a zero:
    // its pill is dashed so it cannot pass for a verified empty one.
    pill.dataset.unknown = String(count === '—');
    pill.tabIndex = -1;
    pill.title = reason;
    pill.append(
      el('span', 'board-folded__label', label),
      el('span', 'num board-folded__count', count),
      el('span', 'board-folded__reason', reason),
    );
    return pill;
  }

  /** PLANS in the Empty row with nothing in motion and nothing settled
   * today (no plan open, or every open plan done before today): the jobs
   * sections' pill, count 0, that is also the way to All plans — a link, so
   * a tap or Enter opens the Plan room. Its reason says which, with the
   * cold plans behind it. It carries the band's All plans focus key: a
   * focus on one lands on the other when the band folds or comes back. */
  private plansPill(cold: number): HTMLElement {
    const pill = el('a', 'board-folded__pill board-folded__pill--link');
    pill.id = PLANS_FOLDED_ID;
    pill.href = PLAN_ALL_HREF;
    pill.dataset.section = PLANS_NAV_ID;
    pill.dataset.empty = 'true';
    pill.dataset.unknown = 'false';
    pill.dataset.focusKey = 'plans:all';
    const reason = plansFoldedReason(cold);
    pill.title = reason;
    // The name says the visible label first, then where the link goes.
    pill.setAttribute('aria-label', `PLANS 0, ${reason}`);
    pill.append(
      el('span', 'board-folded__label', 'PLANS'),
      el('span', 'num board-folded__count', '0'),
      el('span', 'board-folded__reason', reason),
    );
    return pill;
  }

  /** In flight (preview 5) and Settled (preview 3): the existing
   * authoritative band order, bounded; Show all/Show fewer reversible. */
  private jobsSection(
    band: 'in-flight' | 'settled',
    jobs: readonly BandedJob[],
    unacked: ReadonlyMap<string, number>,
    stoppedWorkers: ReadonlyMap<string, WorkerStopView>,
  ): HTMLElement {
    const label = band === 'in-flight' ? BAND_LABELS['in-flight'] : BAND_LABELS.settled;
    if (jobs.length === 0) {
      return this.emptySection(band, label, '0', band === 'in-flight' ? 'nothing in flight right now' : 'nothing settled yet');
    }
    const { section, body, bodyId } = this.sectionShell(band, band, label, heistCount(jobs.length));
    const expanded = band === 'in-flight' ? this.inFlightExpanded : this.settledExpanded;
    const window = band === 'in-flight' ? inFlightWindow(jobs, expanded) : settledPreview(jobs, expanded);
    const rows = el('div', 'board-band__rows');
    for (const entry of window.rows) {
      rows.append(
        this.jobRow(entry.job, unacked.get(entry.job.id) ?? 0, entry.stale, band, stoppedWorkers.get(entry.job.id) ?? null),
      );
    }
    body.append(rows);
    if (window.hidden > 0) {
      const more = this.sectionToggle({
        sectionId: band,
        bodyId,
        expanded: false,
        label: band === 'in-flight' ? `Show all ${jobs.length} (${window.hidden} more)` : `Show older settled (+${window.hidden})`,
      });
      more.addEventListener('click', () => {
        if (band === 'in-flight') this.inFlightExpanded = true;
        else this.settledExpanded = true;
        this.rerender();
      });
      body.append(more);
    } else if (expanded && jobs.length > (band === 'in-flight' ? IN_FLIGHT_PREVIEW_SIZE : SETTLED_PREVIEW_SIZE)) {
      const fewer = this.sectionToggle({ sectionId: band, bodyId, expanded: true, label: 'Show fewer' });
      fewer.addEventListener('click', () => {
        if (band === 'in-flight') this.inFlightExpanded = false;
        else this.settledExpanded = false;
        this.rerender();
      });
      body.append(fewer);
    }
    return section;
  }

  /** Pipeline: the server-evaluated durable queue in its deterministic
   * priority order, preview 5 + Show all. Each waiting entry carries its
   * real dependency/resource/capacity/hold reason as plain text; ready
   * entries are labelled honestly. */
  private pipelineSection(sections: ReturnType<typeof boardSections>): HTMLElement {
    const entries = sections.pipelineEntries;
    if (!sections.pipelineAvailable) {
      return this.emptySection('pipeline', 'PIPELINE', '—', 'pipeline queue unavailable on this server');
    }
    if (entries.length === 0 && sections.counts.pipeline === 0) {
      return this.emptySection('pipeline', 'PIPELINE', '0', 'no approved work waiting');
    }
    const { section, body, bodyId } = this.sectionShell(
      'pipeline',
      'pipeline',
      'PIPELINE',
      // The head carries the FULL pending count (never the loaded slice);
      // the preview window only bounds the rows.
      `${sections.counts.pipeline} queued`,
    );
    if (entries.length === 0) {
      body.append(this.emptyLine('no approved work waiting'));
      return section;
    }
    const window = pipelineWindow(entries, this.pipelineExpanded);
    const rows = el('div', 'board-band__rows board-pipeline__rows');
    for (const entry of window.rows) rows.append(this.pipelineRow(entry));
    body.append(rows);
    if (window.hidden > 0) {
      const more = this.sectionToggle({
        sectionId: 'pipeline',
        bodyId,
        expanded: false,
        label: `Show all ${entries.length} (${window.hidden} more)`,
      });
      more.addEventListener('click', () => {
        this.pipelineExpanded = true;
        this.rerender();
      });
      body.append(more);
    } else if (this.pipelineExpanded && entries.length > PIPELINE_PREVIEW_SIZE) {
      const fewer = this.sectionToggle({ sectionId: 'pipeline', bodyId, expanded: true, label: 'Show fewer' });
      fewer.addEventListener('click', () => {
        this.pipelineExpanded = false;
        this.rerender();
      });
      body.append(fewer);
    }
    return section;
  }

  /** For Gru: the existing machine band, collapsed by default with its
   * complete count; expanding inspects the machine queue. Genuine
   * owner-only matters stay in For you. Collapse never resolves or
   * suppresses anything — it only hides rows. */
  private forGruSection(
    jobs: readonly BandedJob[],
    unacked: ReadonlyMap<string, number>,
    stoppedWorkers: ReadonlyMap<string, WorkerStopView>,
    snapshot: BoardSnapshot,
  ): HTMLElement {
    // A last-known board keeps the full card: its warning must stay visible.
    if (this.unavailableReason === null) {
      if (snapshot.mailbox === undefined || snapshot.mailbox === null) {
        return this.emptySection('for-gru', BAND_LABELS['needs-you'], '—', 'FOR GRU mailbox unavailable on this server');
      }
      const open = snapshot.mailbox.items.some((item) => item.kind === 'incident' && item.state !== 'resolved');
      if (jobs.length === 0 && !open && snapshot.mailbox.counts.threads + snapshot.mailbox.counts.incidents === 0) {
        return this.emptySection('for-gru', BAND_LABELS['needs-you'], '0', `${this.lastKnown() ? 'last-known · ' : ''}nothing needs Gru · the crew is on it`);
      }
    }
    const { section, head, body, bodyId } = this.sectionShell(
      'for-gru',
      'needs-you',
      BAND_LABELS['needs-you'],
      snapshot.mailbox === undefined || snapshot.mailbox === null ? 'unavailable' : `${this.unavailableReason === null ? '' : 'last-known · '}${mailboxCountText(snapshot.mailbox.counts)}`,
    );
    if (this.unavailableReason !== null) {
      section.dataset.mailboxStatus = 'last-known';
      const warning = this.emptyLine(`FOR GRU unavailable — rows and counts are last-known. ${this.unavailableReason}`);
      warning.setAttribute('role', 'status');
      section.insertBefore(warning, body); // Visible even when the cached queue is collapsed.
    }
    if (snapshot.mailbox === undefined || snapshot.mailbox === null) {
      body.append(this.emptyLine('FOR GRU mailbox unavailable on this server'));
      return section;
    }
    const incidents = snapshot.mailbox.items.filter((item) => item.kind === 'incident' && item.state !== 'resolved');
    if (jobs.length === 0 && incidents.length === 0) {
      body.append(this.unavailableReason === null ? this.clearForGru() : this.emptyLine('Last-known mailbox was empty; current membership is unavailable.'));
      return section;
    }
    const toggle = this.sectionToggle({
      sectionId: 'for-gru',
      bodyId,
      expanded: this.forGruExpanded,
      label: this.forGruExpanded ? 'Hide machine queue' : 'Show machine queue',
    });
    toggle.addEventListener('click', () => {
      this.forGruExpanded = !this.forGruExpanded;
      this.rerender();
    });
    head.append(toggle);
    if (!this.forGruExpanded) {
      body.hidden = true;
      return section;
    }
    const rows = el('div', 'board-band__rows');
    for (const entry of jobs) {
      const jobRow = this.jobRow(entry.job, unacked.get(entry.job.id) ?? 0, entry.stale, 'needs-you', stoppedWorkers.get(entry.job.id) ?? null);
      const item = snapshot.mailbox.items.find((row) => row.jobId === entry.job.id);
      if (item !== undefined) jobRow.append(this.mailboxDetail(item));
      rows.append(jobRow);
    }
    for (const item of incidents) {
      const incident = el('article', 'mailbox-incident');
      incident.dataset.mailboxId = item.id;
      incident.append(el('strong', '', item.title), this.mailboxDetail(item));
      rows.append(incident);
    }
    body.append(rows);
    return section;
  }

  private mailboxDetail(item: NonNullable<BoardSnapshot['mailbox']>['items'][number]): HTMLElement {
    const detail = el('div', 'mailbox-detail');
    detail.append(el('span', '', `${item.state === 'needs-gru' ? 'needs Gru' : item.state} · owner: ${item.owner} · ${item.reasons.map((reason) => reason.label).join(' · ')}`));
    detail.append(el('div', '', `dependency: ${item.disposition?.dependency ?? 'next action owed'} · recheck: ${item.disposition?.recheckAt ?? item.followUpAt?.join(', ') ?? 'not recorded'}`));
    detail.append(el('div', '', `receipt: ${item.receipt === null ? 'not delivered' : `${item.receipt.source} ${item.receipt.receivedAt}`} · basis: ${item.basis}`));
    if (item.references.length > 0) detail.append(el('div', '', `controls/follow-up: ${item.references.map((ref) => `${ref.kind}:${ref.id}`).join(', ')}`));
    if (item.restrictions.length > 0) detail.append(el('div', '', item.restrictions.join(' · ')));
    return detail;
  }

  /** Cold: COUNT ONLY by default — zero job rows render until the
   * operator deliberately expands; expansion shows the retained records
   * and can be collapsed again. Binned rows are terminal DISCARDED lanes:
   * they stay in this band (and in its complete count) but their rows sit
   * behind their own explicit disclosure — the default view never shows
   * them, and opening the disclosure is inspection only (no ACK, no
   * transition, no approval). Never a deletion or a completion. */
  private coldSection(
    jobs: readonly BandedJob[],
    unacked: ReadonlyMap<string, number>,
    stoppedWorkers: ReadonlyMap<string, WorkerStopView>,
  ): HTMLElement {
    if (jobs.length === 0) return this.emptySection('cold', BAND_LABELS.cold, '0', 'no cold records');
    const { section, head, body, bodyId } = this.sectionShell('cold', 'cold', BAND_LABELS.cold, heistCount(jobs.length));
    const toggle = this.sectionToggle({
      sectionId: 'cold',
      bodyId,
      expanded: this.coldExpanded,
      label: this.coldExpanded ? 'Hide records' : 'Show records',
    });
    toggle.addEventListener('click', () => {
      this.coldExpanded = !this.coldExpanded;
      this.rerender();
    });
    head.append(toggle);
    if (!this.coldExpanded) {
      body.hidden = true;
      return section;
    }
    const binned = jobs.filter((entry) => entry.job.status === 'binned');
    const visible = jobs.filter((entry) => entry.job.status !== 'binned');
    if (visible.length > 0) {
      const rows = el('div', 'board-band__rows');
      for (const entry of visible) {
        rows.append(
          this.jobRow(entry.job, unacked.get(entry.job.id) ?? 0, entry.stale, 'cold', stoppedWorkers.get(entry.job.id) ?? null),
        );
      }
      body.append(rows);
    }
    if (binned.length > 0) {
      this.nextRegionId += 1;
      const binnedBodyId = `${bodyId}-binned-${this.nextRegionId}`;
      const binnedToggle = el('button', 'board-band__more board-band__more--binned');
      binnedToggle.type = 'button';
      binnedToggle.dataset.focusKey = 'section:cold-binned';
      binnedToggle.setAttribute('aria-expanded', String(this.binnedExpanded));
      binnedToggle.setAttribute('aria-controls', binnedBodyId);
      binnedToggle.textContent = this.binnedExpanded
        ? 'Hide binned'
        : `Show ${binned.length} binned ${binned.length === 1 ? 'record' : 'records'}`;
      binnedToggle.addEventListener('click', () => {
        this.binnedExpanded = !this.binnedExpanded;
        this.rerender();
      });
      body.append(binnedToggle);
      const binnedRows = el('div', 'board-band__rows board-band__rows--binned');
      binnedRows.id = binnedBodyId;
      binnedRows.hidden = !this.binnedExpanded;
      if (this.binnedExpanded) {
        for (const entry of binned) {
          binnedRows.append(
            this.jobRow(entry.job, unacked.get(entry.job.id) ?? 0, entry.stale, 'cold', stoppedWorkers.get(entry.job.id) ?? null),
          );
        }
      }
      body.append(binnedRows);
    }
    return section;
  }

  /** One pipeline entry row: state chip + title + priority; meta line
   * carries repo, durable enqueue order, age and the exact wait reason
   * (untrusted text renders as text, never markup/instructions). */
  private pipelineRow(entry: PipelineEntryView): HTMLElement {
    const row = el('article', `board-pipeline board-pipeline--${entry.state}`);
    row.dataset.entryId = entry.id;
    row.dataset.state = entry.state;
    const head = el('div', 'board-pipeline__head');
    const title = el('span', 'board-pipeline__title', entry.title);
    title.title = entry.title;
    head.append(
      el('span', `pp-chip board-pipeline__state ${pipelineStateTone(entry)}`, pipelineStateLabel(entry)),
      title,
      el('span', 'pp-chip pp-chip--park board-pipeline__priority', `P${entry.priority}`),
    );
    const meta = el('div', 'board-pipeline__meta lbl');
    meta.append(
      el('span', 'board-pipeline__repo', `📦 ${entry.repo}`),
      el('span', 'board-pipeline__seq', `#${entry.enqueueSeq}`),
      this.ageNode('board-pipeline__age', entry.queuedAt, 'queued ', ''),
    );
    // The owner's words: the heist it waits on by its title (an older
    // server sends only the reason with ids).
    const why = entry.words ?? entry.reason;
    if (why !== null && why !== '') {
      meta.append(el('span', 'board-pipeline__reason', why));
    }
    row.append(head, meta);
    return row;
  }

  /** An empty FOR GRU band is good news, not absence: a calm green
   * satisfied state that is never hidden. */
  private clearForGru(): HTMLElement {
    const node = el('div', 'board-band__clear');
    node.append(
      el('span', 'board-band__clear-mark', '✓'),
      el('div', 'board-band__clear-text', 'nothing needs Gru'),
      el('div', 'lbl board-band__clear-hint', 'the crew is on it'),
    );
    return node;
  }

  /**
   * One dense row. Line 1: status dot + chevron + title + (stale flag /
   * compact signal) + status chip, right-aligned. Line 2 (small, muted):
   * repo + branch + lane age + agent age + PR link. Clicking anywhere on
   * the summary expands the v3 detail inline — the row is never a card
   * until it is expanded. Error/failing rows carry the alert accent.
   *
   * Megaminions: a heist's nested specialists render inside its row — the
   * live ones as indented sub-rows under the meta line, the concluded ones
   * inside the expanded body — and the meta line carries the family chip.
   * A nested row (`child`) drops the repo (its parent's) and its worker
   * reads `megaminion`, never `minion`.
   */
  private jobRow(
    job: JobView,
    unackedActionRequired: number,
    stale: boolean,
    band: BandId,
    workerStop: WorkerStopView | null,
    child = false,
  ): HTMLElement {
    const row = el('article', child ? 'board-job board-job--child' : 'board-job');
    row.dataset.jobId = job.id;
    row.dataset.band = band;
    row.dataset.status = job.status;
    // Defect truth (2026-09-29): a supervision-stopped worker is waiting
    // on a human re-arm — the row says so instead of a bare "working".
    // The swap is scoped to working lanes (where the status lies); other
    // statuses keep their true chip, and the agent rail carries the ⛔.
    const waiting = workerStop !== null && job.status === 'working';
    if (waiting) row.dataset.workerState = 'waiting';
    if (jobFailing(job)) row.classList.add('board-job--alert');
    // v5: a job that was not on screen slides in (8px); a snapshot push
    // re-rendering known rows stays still.
    if (!this.firstJobsRender && !this.knownJobIds.has(job.id)) {
      row.classList.add('board-job--enter');
    }

    const head = el('div', 'board-job__head');
    const toggle = el('button', 'board-job__toggle');
    toggle.type = 'button';
    toggle.dataset.focusKey = `job:${job.id}`;
    const chevron = el('span', 'board-job__chevron', '▸');
    chevron.setAttribute('aria-hidden', 'true');
    const dot = el('span', `board-job__dot board-job__dot--${jobStatusTone(job.status)}`);
    dot.setAttribute('aria-hidden', 'true');
    const name = el('span', 'board-job__name', job.title);
    name.title = job.title;
    toggle.append(dot, chevron, name);
    if (stale) {
      const flag = el('span', 'pp-chip pp-chip--alert board-job__stale', 'stalled');
      flag.title = 'working with no minion frames past the stall window';
      toggle.append(flag);
    }
    const signal = this.snapshot?.mailbox !== undefined && this.snapshot.mailbox !== null
      ? mailboxSignal(this.snapshot, job.id) ?? jobSignal(job, 0) : jobSignal(job, 0);
    if (signal !== null) {
      const chip = el('span', `pp-chip board-job__signal pp-chip--${signal.tone}`, signal.label);
      chip.title = signal.title;
      toggle.append(chip);
    }
    const status = el(
      'span',
      `pp-chip board-job__status ${waiting ? 'pp-chip--park' : jobChipTone(job.status)}`,
      waiting ? workerStopLabel(workerStop) : job.status,
    );
    if (job.status === 'binned') {
      status.title = 'discarded — terminal and never resuming; not a merge, a completion or a passed gate';
    }
    if (waiting && workerStop !== null) {
      status.title =
        `worker stopped by supervision` +
        (workerStop.reason === null ? '' : ` (${workerStop.reason.replaceAll('_', ' ')})`) +
        `${workerStop.restarts > 0 ? ` after ${workerStop.restarts} restart${workerStop.restarts === 1 ? '' : 's'}` : ''} — ` +
        'the lane is not running: resolve the condition, then Gru dispositions the machine alert to re-arm';
    }
    toggle.append(status);
    head.append(toggle);
    row.append(head);

    // A surfaced megaminion (top-level by the NEEDS-YOU exception) still
    // names the heist it belongs to.
    const surfacedParent = child ? undefined : this.currentSections?.surfacedParents.get(job.id);
    const workerWord = child || surfacedParent !== undefined ? BOARD_WORDS.megaminion : BOARD_WORDS.minion;
    const family = child ? [] : (this.currentSections?.children.get(job.id) ?? []);
    if (child || surfacedParent !== undefined) row.dataset.megaminion = 'true';

    const meta = el('div', 'board-job__meta lbl');
    if (!child) meta.append(el('span', 'board-job__repo', `📦 ${job.repo}`));
    if (job.gameDev === true) meta.append(el('span', 'pp-chip board-job__game', 'GAME DEV'));
    const profileWords = job.taskProfile !== undefined
      ? `${job.taskProfile.profile} · ${job.taskProfile.runtime}/${job.taskProfile.model}`
      : job.profile ?? null;
    if (profileWords !== null) meta.append(el('span', 'board-job__profile', `Profile: ${profileWords}`));
    if (job.testChecklist !== undefined && job.testChecklist !== null) {
      const c = job.testChecklist.counts;
      const chip = el('span', 'board-job__checklist-chip', `Checklist ${c.agentPassed}/${c.agentRequired} agent · ${c.ownerWaived + (c.ownerDone ?? 0)}/${c.ownerTotal} owner`);
      chip.title = job.testChecklist.blocked
        ? 'Game test checklist: a required agent check is not passed'
        : 'Game test checklist';
      if (job.testChecklist.blocked) chip.classList.add('board-job__checklist-chip--blocked');
      meta.append(chip);
    }
    // A heist of a plan names it (#693 phase 3), and opens it in the Plan room.
    const plan = job.plan ?? null;
    if (plan !== null) {
      const link = el('a', 'board-job__plan', `📐 ${planDisplayName(plan.name)}`);
      link.href = planRoomHref(plan.id);
      link.title = `A heist of ${planNameInText(plan.name)}: open the plan`;
      link.dataset.focusKey = `job-plan:${job.id}`;
      link.addEventListener('click', (event) => event.stopPropagation());
      meta.append(link);
    }
    if (surfacedParent !== undefined) {
      // The ↳ link jumps to the heist this specialist belongs to (opening
      // the section that holds it), like the crew rail's parent link.
      const parentName = surfacedParent.displayName ?? surfacedParent.title;
      const of = el('button', 'board-job__parent', `↳ ${BOARD_WORDS.megaminion} of ${parentName}`);
      of.type = 'button';
      of.dataset.focusKey = `job-parent:${job.id}`;
      of.title = `${BOARD_WORDS.megaminion} of ${surfacedParent.title} (${surfacedParent.id}) — show that ${BOARD_WORDS.heist}`;
      of.addEventListener('click', (event) => {
        event.stopPropagation();
        this.revealJob(surfacedParent.id);
      });
      meta.append(of);
    }
    if (job.lane !== null) {
      meta.append(el('span', 'board-job__branch', `🌿 ${job.lane.branch ?? 'detached'}`));
      // A nested specialist is not a heist: its parent row carries the
      // heist age, the nested row only its own worker's activity.
      if (!child) {
        meta.append(this.ageNode('board-job__age board-job__lane-age', job.lane.createdAt, `${BOARD_WORDS.heist} `, ''));
      }
      meta.append(this.ageNode('board-job__age board-job__agent-age', job.lastAgentActivity, `${workerWord} `, ''));
    } else if (job.baseBranch !== null) {
      meta.append(el('span', 'board-job__branch', `⌂ ${job.baseBranch}`));
    }
    if (job.prUrl !== null) {
      // Owner approval j-982: show the canonical request number when the
      // URL carries one; an unprovable URL keeps the generic label.
      const link = el('a', 'board-job__pr', prLinkLabel(job.prUrl));
      link.href = job.prUrl;
      link.target = '_blank';
      link.rel = 'noreferrer';
      // Opening the PR is not a disclosure gesture.
      link.addEventListener('click', (event) => event.stopPropagation());
      meta.append(link);
    }
    if (family.length > 0) meta.append(this.familyChip(family));
    meta.title = `${job.repo}${job.lane !== null ? ` · ${job.lane.branch ?? 'detached'}` : ''} · ${job.id}`;
    row.append(meta);
    const liveFamily = family.filter((entry) => isLiveMegaminion(entry.job));
    const concludedFamily = family.filter((entry) => !isLiveMegaminion(entry.job));
    if (liveFamily.length > 0) row.append(this.familyRows(liveFamily, 'live'));

    let body: HTMLElement | null = null;
    const setExpanded = (expanded: boolean, persist = true): void => {
      if (expanded) {
        body ??= this.jobBody(job, concludedFamily, workerWord, child);
        row.append(body);
        toggle.setAttribute('aria-controls', body.id);
      } else if (body !== null) {
        body.remove();
      }
      toggle.setAttribute('aria-expanded', String(expanded));
      row.dataset.expanded = String(expanded);
      chevron.textContent = expanded ? '▾' : '▸';
      if (persist) this.setJobExpanded(job.id, expanded);
    };
    const flip = (): void => setExpanded(row.dataset.expanded !== 'true');
    toggle.addEventListener('click', flip);
    // Whole-row click target for the summary face; interactive children
    // (PR link, controls), the expanded body and nested megaminion rows
    // keep their own behavior. Only matches INSIDE this row count: a
    // megaminion row nested in its parent's body must still flip itself.
    row.addEventListener('click', (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      const inner = target.closest('a, button, .board-job__body, .board-job__family');
      if (inner !== null && row.contains(inner)) return;
      flip();
    });
    setExpanded(this.expandedJobs.has(job.id), false);
    return row;
  }

  /** Expanded detail (the v2/v3 surface): lane strip, note, condensed
   * rounds. merged/done suppress their round history here — a merged
   * job's aborted round is noise, not live state (v4.1 stale-pill
   * suppression); a binned (discarded) lane deliberately keeps its full
   * history inspectable. */
  private jobBody(
    job: JobView,
    concludedFamily: readonly BandedJob[] = [],
    workerWord: string = BOARD_WORDS.minion,
    child = false,
  ): HTMLElement {
    const body = el('div', 'board-job__body');
    this.nextRegionId += 1;
    body.id = `board-job-body-${this.nextRegionId}`;
    if (job.lane !== null) {
      const lane = el('div', 'board-lane');
      lane.append(
        el('span', 'pp-chip board-lane__branch', `🌿 ${job.lane.branch ?? 'detached'}`),
        el('span', 'board-lane__base lbl', `⌂ ${job.lane.sha.slice(0, 8)}`),
      );
      if (!child) lane.append(this.ageNode('board-lane__age lbl', job.lane.createdAt, `${BOARD_WORDS.heist} `, ''));
      lane.append(this.ageNode('board-lane__activity lbl', job.lastAgentActivity, `${workerWord} `, ''));
      if (job.lane.status !== 'active') {
        lane.append(el('span', 'pp-chip pp-chip--park board-lane__status', job.lane.status));
      }
      body.append(lane);
    }
    if (job.note !== null && job.note !== '') body.append(el('div', 'board-job__note', job.note));
    if (job.testChecklist !== undefined && job.testChecklist !== null) {
      body.append(this.testChecklistNode(job.testChecklist, { jobId: job.id, waive: false }));
    }
    // merged/done are quiescent: only their newest round is glanceable
    // (older review noise). A binned lane is DISCARDED history the
    // operator may still need to inspect in full — it keeps every round.
    const quiescent = job.status === 'merged' || job.status === 'done';
    const rounds = quiescent ? job.rounds.slice(-1) : job.rounds;
    for (const round of rounds) body.append(this.roundRow(round, quiescent));
    if (quiescent && rounds.length > 0) {
      body.append(el('div', 'lbl board-job__reviewed', 'review history on the ledger'));
    }
    if (concludedFamily.length > 0) body.append(this.familyRows(concludedFamily, 'concluded'));
    return body;
  }

  /** `↳ 3 megaminions · 2 working · 1 delivered` on the parent heist. */
  private familyChip(family: readonly BandedJob[]): HTMLElement {
    const breakdown = familyStatusBreakdown(family.map((entry) => entry.job))
      .map(({ status, count }) => `${count} ${status}`)
      .join(' · ');
    const chip = el('span', 'board-job__family-chip', `↳ ${megaminionCount(family.length)} · ${breakdown}`);
    chip.title = `specialists this heist's minion commissioned: ${family.map((entry) => entry.job.title).join(', ')}`;
    return chip;
  }

  /** Nested megaminion rows: the live ones always visible under the
   * parent's meta line, the concluded ones inside its expanded body. */
  private familyRows(family: readonly BandedJob[], kind: 'live' | 'concluded'): HTMLElement {
    const rows = el('div', `board-job__family board-job__family--${kind}`);
    if (kind === 'concluded') rows.append(el('div', 'lbl board-job__family-label', BOARD_WORDS.megaminions));
    const signals = this.jobSignals;
    for (const entry of family) {
      rows.append(
        this.jobRow(
          entry.job,
          signals?.unacked.get(entry.job.id) ?? 0,
          entry.stale,
          entry.band,
          signals?.stoppedWorkers.get(entry.job.id) ?? null,
          true,
        ),
      );
    }
    return rows;
  }

  /** One round header row: `round N` chip + status + verdict + lens
   * summary with failures counted inline. The per-lens chips are revealed
   * by clicking the row — seven near-identical pills per round were the
   * noise v3 removes, so they are never default-open. */
  private roundRow(round: RoundView, quiescent = false): HTMLElement {
    const roundRow = el('div', 'board-round');
    if (quiescent) roundRow.classList.add('board-round--quiescent');
    const summary = roundSummary(round);
    const toggle = el('button', 'board-round__toggle');
    toggle.type = 'button';
    toggle.dataset.focusKey = `round:${round.id}`;
    const chevron = el('span', 'board-round__chevron', '▸');
    chevron.setAttribute('aria-hidden', 'true');
    toggle.append(
      el('span', 'pp-chip pp-chip--perkins', `round ${round.seq}`),
      el('span', 'lbl board-round__status', round.status),
    );
    if (round.verdict !== null) {
      toggle.append(el('span', 'lbl board-round__verdict', `· ${round.verdict}`));
    }
    toggle.append(el('span', 'lbl board-round__lens-progress', lensProgressLabel(summary)));
    if (summary.blockers > 0 && !quiescent) {
      toggle.append(
        el('span', 'pp-chip pp-chip--alert board-round__blockers', `⛔ ${pluralCount(summary.blockers, 'blocker')}`),
      );
    }
    if (summary.failures > 0 && !quiescent) {
      toggle.append(
        el('span', 'pp-chip pp-chip--alert board-round__failures', `✕ ${pluralCount(summary.failures, 'lens failure')}`),
      );
    }
    if (round.status === 'live' || round.status === 'pending') {
      toggle.append(this.ageNode('lbl board-round__elapsed', round.createdAt, '', ' elapsed'));
    }
    toggle.append(chevron);

    let chips: HTMLElement | null = null;
    const setExpanded = (expanded: boolean, remember = true): void => {
      if (remember) {
        if (expanded) this.expandedRounds.add(round.id);
        else this.expandedRounds.delete(round.id);
      }
      if (expanded) {
        chips ??= this.lensChips(round);
        roundRow.append(chips);
        toggle.setAttribute('aria-controls', chips.id);
      } else if (chips !== null) {
        chips.remove();
      }
      toggle.setAttribute('aria-expanded', String(expanded));
      chevron.textContent = expanded ? '▾' : '▸';
    };
    toggle.addEventListener('click', () => setExpanded(!this.expandedRounds.has(round.id)));
    roundRow.append(toggle);
    setExpanded(this.expandedRounds.has(round.id), false);
    return roundRow;
  }

  private lensChips(round: RoundView): HTMLElement {
    const chips = el('div', 'board-round__lenses');
    this.nextRegionId += 1;
    chips.id = `board-round-chips-${this.nextRegionId}`;
    const attempts = new Map(round.lensAttempts.map((entry) => [entry.lens, entry.attempts]));
    for (const chip of round.lenses) {
      const attemptCount = attempts.get(chip.lens) ?? 0;
      const state = lensChipState(chip);
      const unused = state === 'unused';
      const node = el(
        'span',
        `pp-chip board-lens ${lensChipTone(state)}${chip.verdict === 'blocker' ? ' board-lens--blocker' : ''}`,
        `${LENS_STATE_LABEL[state] ?? '?'} ${chip.lens}${attemptCount > 1 ? ` ×${attemptCount}` : ''}${unused ? ' · not used' : ''}`,
      );
      if (chip.verdict === 'blocker') node.title = chip.note ?? 'lens recorded a blocker';
      else if (state === 'error') node.title = chip.note ?? 'lens errored';
      else if (unused) node.title = chip.note ?? 'not used';
      else if (attemptCount > 1) node.title = `${attemptCount} attempts`;
      chips.append(node);
    }
    return chips;
  }

  /** Show one heist row: open the section (or preview window) holding
   * it, re-render, then bring the row into view with its toggle focused.
   * Opening is the same reversible disclosure the operator would click. */
  private revealJob(jobId: string): void {
    const sections = this.currentSections;
    if (sections === null) return;
    let found = false;
    for (const [band, entries] of sections.bands) {
      const entry = entries.find((candidate) => candidate.job.id === jobId);
      if (entry === undefined) continue;
      found = true;
      if (band === 'in-flight') this.inFlightExpanded = true;
      if (band === 'settled') this.settledExpanded = true;
      if (band === 'needs-you') this.forGruExpanded = true;
      if (band === 'cold') {
        this.coldExpanded = true;
        if (entry.job.status === 'binned') this.binnedExpanded = true;
      }
      break;
    }
    if (!found) {
      this.missingJob = jobId;
      this.rerender();
      this.mount.querySelector<HTMLElement>('.board-jobs__missing')?.focus({ preventScroll: true });
      return;
    }
    this.missingJob = null;
    this.rerender();
    const row = this.mount.querySelector<HTMLElement>(`.board-job[data-job-id="${CSS.escape(jobId)}"]`);
    row?.scrollIntoView?.({ block: 'nearest' });
    row?.querySelector<HTMLButtonElement>(':scope > .board-job__head .board-job__toggle')?.focus();
  }

  private setJobExpanded(jobId: string, expanded: boolean): void {
    if (expanded) this.expandedJobs.add(jobId);
    else this.expandedJobs.delete(jobId);
    if (this.collapseStorage !== null) saveExpandedJobs(this.collapseStorage, this.expandedJobs);
  }

  // ------------------------------------------------------------------
  // Crew rail (dense rows, tabs, disposed overflow)
  // ------------------------------------------------------------------

  private renderAgents(agents: readonly AgentView[]): void {
    this.lastAgents = agents;
    const rail = mustGet('board-agents');
    // A snapshot push rebuilds the rail: a focused "show all" control keeps
    // its place.
    const crewToggleFocused = document.activeElement instanceof HTMLElement && document.activeElement.dataset.section === 'crew-all';
    // Rebuilding the rail empties it for a moment. Shown in full it holds up
    // the page's height, so the page (or the pane that scrolls it) was
    // clamped to the top and the reader lost their place on every push.
    // Whatever scrolls around the rail is put back where it was.
    const restoreScroll = keepScrollAround(rail);
    // The focused control is about to be removed. Let go of focus while the
    // rail is still whole: a browser that settles focus on removal does its
    // layout work now, not while the rail is empty.
    if (crewToggleFocused && document.activeElement instanceof HTMLElement) document.activeElement.blur();
    rail.replaceChildren();
    rail.classList.toggle('board-agents--all', this.crewExpanded);
    this.ensureAgeTicker();
    // Issue #171 truthful agent status: liveness is RUNTIME OWNERSHIP,
    // not the raw stored state. The live crew = current members plus
    // explicitly-ambiguous unverified rows (missing evidence is never
    // death — the row stays visible and marked); on a classifying server
    // only CONFIRMED current rows count toward CREW (n), so the count
    // never claims ambiguous ownership as active. Owner-held stops or
    // restarts stay in the live crew even when the released handle left
    // the ledger state disposed — the current runtime still owns the
    // lane. Verified-historical records (a previous run/import left them)
    // collapse behind a history disclosure with their transcripts intact;
    // fully disposed rows keep their graveyard. A pre-upgrade snapshot
    // (no classification at all) keeps today's attribution and counting.
    const classificationPresent = hasRuntimeClassification(agents);
    const disposed: AgentView[] = [];
    const historical: AgentView[] = [];
    const live: AgentView[] = [];
    for (const agent of agents) {
      const band = agentRailBand(agent);
      if (band === 'disposed') disposed.push(agent);
      else if (band === 'historical') historical.push(agent);
      else live.push(agent);
    }
    this.agentsCount.textContent = String(
      live.filter((agent) => isCountedCrewAgent(agent, classificationPresent)).length,
    );
    if (agents.length === 0) {
      rail.append(el('div', 'lbl', 'no crew yet'));
      restoreScroll();
      return;
    }
    // Membership-first order arrives from the server; disposed rows collapse
    // behind a toggle so the graveyard never crowds live work.
    // A genuine duplicate CURRENT singleton-role owner is an anomaly the
    // service must surface, never silently discard: mark every row of a
    // duplicated singleton role so the operator can investigate (#171).
    const duplicateRoles = duplicatedSingletonRoles(live);
    const labelById = new Map(agents.map((entry) => [entry.id, agentLabel(entry)]));
    // Resolve identities across live AND disposed workers so a collapsed
    // row cannot change the suffix of a visible worker (crew-heist-labels).
    const jobs = new Map(this.snapshot?.repos.flatMap((repo) => repo.jobs.map((job) => [job.id, job] as const)) ?? []);
    const suffixes = minionSuffixes(agents, jobs);
    // Sub-minions sit indented under the minion that created them (owner
    // pick, cockpit rework), within each band. The live crew shows its
    // first rows by count, with "Show all N" for the rest: the list has no
    // scrollbar of its own (owner, 2026-12-20: "what am I scrolling?").
    const liveRows = subMinionTree(live);
    const crewWindow = countWindow(liveRows.length, CREW_ROWS_FOLDED, this.crewExpanded);
    for (const { agent, depth } of liveRows.slice(0, crewWindow.shown)) {
      rail.append(
        this.agentRow(
          agent,
          'live',
          duplicateRoles.has(agent.id),
          classificationPresent && agentRuntimeOf(agent) === 'unverified',
          labelById,
          jobs,
          suffixes,
          depth,
        ),
      );
    }
    // "Show all N" / "Show fewer" closes the live band; the history and
    // disposed bands follow behind their own toggles, as before.
    this.appendCrewToggle(rail, agents, crewWindow, liveRows.length, crewToggleFocused);
    if (historical.length > 0) {
      const toggle = el(
        'button',
        'board-agent-toggle',
        `${this.historyExpanded ? '−' : '+'}${historical.length} history`,
      );
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(this.historyExpanded));
      toggle.setAttribute('data-section', 'history');
      toggle.title =
        'verified historical sessions — no current runtime owner; transcripts stay accessible';
      toggle.addEventListener('click', () => {
        this.historyExpanded = !this.historyExpanded;
        this.renderAgents(agents);
        if (this.historyExpanded) {
          settleRail(rail);
          rail
            .querySelector<HTMLElement>('.board-agent--historical')
            ?.scrollIntoView?.({ block: 'nearest' });
        }
      });
      rail.append(toggle);
      if (this.historyExpanded) {
        for (const { agent, depth } of subMinionTree(historical)) {
          rail.append(this.agentRow(agent, 'historical', false, false, labelById, jobs, suffixes, depth));
        }
      }
    }
    if (disposed.length > 0) {
      const toggle = el(
        'button',
        'board-agent-toggle',
        `${this.disposedExpanded ? '−' : '+'}${disposed.length} disposed`,
      );
      toggle.type = 'button';
      toggle.setAttribute('aria-expanded', String(this.disposedExpanded));
      toggle.setAttribute('data-section', 'disposed');
      toggle.addEventListener('click', () => {
        this.disposedExpanded = !this.disposedExpanded;
        this.renderAgents(agents);
        // Reveal the disclosed row instead of leaving it below the fold.
        if (this.disposedExpanded) {
          settleRail(rail);
          rail.querySelector<HTMLElement>('.board-agent--disposed')?.scrollIntoView?.({ block: 'nearest' });
        }
      });
      rail.append(toggle);
      if (this.disposedExpanded) {
        for (const { agent, depth } of subMinionTree(disposed)) rail.append(this.agentRow(agent, 'disposed', false, false, labelById, jobs, suffixes, depth));
      }
    }
    restoreScroll();
  }

  /** A long crew shows its first rows (owner pick 2026-11-20; by count, not
   * a scrolling height, since 2026-12-20). One control under them shows all
   * `liveRows` and folds them again; it appears only when there is
   * something to show or fold. */
  private appendCrewToggle(rail: HTMLElement, agents: readonly AgentView[], crewWindow: CountWindow, liveRows: number, refocus: boolean): void {
    if (crewWindow.control === 'none') return;
    const toggle = el('button', 'board-agent-toggle board-agents__all', crewWindow.control === 'show-fewer' ? 'Show fewer' : `Show all ${liveRows}`);
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(crewWindow.control === 'show-fewer'));
    toggle.setAttribute('data-section', 'crew-all');
    toggle.addEventListener('click', () => {
      this.crewExpanded = !this.crewExpanded;
      this.renderAgents(agents);
      // Focus follows the control. When folding leaves a list that fits,
      // the control is gone: focus lands on the rail itself, never <body>.
      const next = rail.querySelector<HTMLElement>('[data-section="crew-all"]');
      if (next !== null) next.focus({ preventScroll: true });
      else {
        rail.tabIndex = -1;
        rail.focus({ preventScroll: true });
      }
      // Folding takes the rows above the control away, so the control may
      // have left the window: bring it back, once the rail has settled.
      if (!this.crewExpanded && next !== null) {
        settleRail(rail);
        next.scrollIntoView?.({ block: 'nearest' });
      }
    });
    rail.append(toggle);
    // Restoring focus after a snapshot push must never scroll: a reader who
    // left the control focused and scrolled away would be yanked back to
    // the rail on every push.
    if (refocus) toggle.focus({ preventScroll: true });
  }

  /** One dense agent row: status dot, name + short hash, role·state
   * subline, right-aligned status chip. Error rows carry the alert
   * accent (tint + left border) so a fault never hides in the list.
   * Issue #171: the chip and subline read the DERIVED status (a raw-idle
   * agent with open supervision work shows the work it is doing), and
   * historical rows are marked as past sessions rather than live crew. */
  private agentRow(
    agent: AgentView,
    section: 'live' | 'historical' | 'disposed',
    duplicateSingleton: boolean,
    ambiguousOwnership: boolean,
    labelById: ReadonlyMap<string, string>,
    jobs: ReadonlyMap<string, JobView>,
    suffixes: ReadonlyMap<string, string>,
    /** Sub-minion indent: rows under the minion that created them. */
    depth = 0,
  ): HTMLElement {
    // Crew-heist-labels: resolve the minion's job once — the heist name
    // drives the primary line, the tooltip keeps the FULL job title, and
    // the accessible name keeps the full identity (G7).
    const job = agent.role === 'minion' ? jobs.get(agent.jobId ?? '') : undefined;
    const name = agent.role === 'minion' ? heistName(job?.displayName ?? job?.title) : agentLabel(agent);
    // A div with button semantics (NOT <button>): the row contains its own
    // parent-navigation button for child rows, and interactive elements
    // must not nest. Keyboard activation matches a button (Enter/Space).
    const row = el(
      'div',
      `board-agent${section === 'disposed' ? ' board-agent--disposed' : ''}${section === 'historical' ? ' board-agent--historical' : ''}`,
    );
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    const status = agentStatusOf(agent);
    row.dataset.state = status;
    row.dataset.role = agent.role;
    // Issue #161: parent navigation target + honest parentage marker
    // (`unknown` when the server gave no information — legacy rows are
    // never inferred as top-level).
    row.dataset.agentId = agent.id;
    row.dataset.parentage = agent.parentage ?? 'unknown';
    if (depth > 0) {
      row.classList.add('board-agent--sub');
      row.style.setProperty('--sub-depth', String(depth));
    }
    if (status === 'error') row.classList.add('board-agent--error');
    row.title =
      agent.sessionFile !== null
        ? `${[...(job !== undefined ? [job.title] : []), agent.id].join(' — ')} — open transcript`
        : `${[...(job !== undefined ? [job.title] : []), agent.id].join(' — ')} — no session file yet`;
    // Issue #161: top-level minions vs minion-created child workers. The
    // marker renders from the durable parentage field only; an omitted
    // field (pre-upgrade server) or a null field (server says unknown)
    // renders no marker — legacy rows are never claimed either way.
    const parentage = agent.parentage;
    const isChild = parentage === 'child';
    // Cockpit rework: the worker of a megaminion heist reads megaminion,
    // and Vector's raid session (Perkins's read-only role under the
    // `vector` label, #351) reads as the raid it is. A child worker keeps
    // its role word; its 🧬 marker names it a sub-minion (the word CREW
    // counts).
    const vectorRaid = agent.role === 'perkins' && agent.label === 'vector';
    const roleWord = vectorRaid
      ? 'vector raid'
      : agent.role === 'minion' && (job?.parentJobId ?? null) !== null
        ? BOARD_WORDS.megaminion
        : agent.role;
    // G7: every rail row carries an accessible name; minions keep their
    // full-identity shape, other roles announce label · id — role · state,
    // with the words the row shows (a sub-minion's marker last).
    const marker = isChild ? ' · sub-minion' : '';
    row.setAttribute('aria-label', agent.role === 'minion'
      ? `${name} · ${agent.id}${job !== undefined ? ` — ${job.title}` : ''} — ${roleWord} · ${status}${marker}`
      : `${name} · ${agent.id} — ${roleWord} · ${status}${marker}`);
    if (section === 'historical') {
      row.title += ' · historical: no current runtime owner — record retained';
    }
    const openTranscript = (): void => {
      if (agent.sessionFile !== null) {
        // G6: minion tabs read under the heist rail name; the session file
        // (never the label) drives the actual transcript selection. The
        // suffix joins the title so several workers on one heist stay
        // distinguishable, exactly as the rail row shows them.
        const label = agent.role === 'minion' ? `${name} · ${railSuffix(suffixes, agent.id)}` : name;
        this.onOpenTranscript({ file: agent.sessionFile, label });
      }
    };
    row.addEventListener('click', openTranscript);
    row.addEventListener('keydown', (event) => {
      // Keys on the nested parent-navigation button belong to THAT button:
      // the row must not hijack Enter/Space bubbling from a descendant.
      if (event.target !== row) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openTranscript();
      }
    });
    const body = el('span', 'board-agent__body');
    const top = el('span', 'board-agent__top');
    top.append(
      el('span', 'board-agent__name', name),
      el(
        'span',
        'board-agent__hash lbl',
        agent.role === 'minion' ? railSuffix(suffixes, agent.id) : agent.id.slice(0, 8),
      ),
    );
    const subline = el('span', 'board-agent__sub lbl');
    subline.append(
      el('span', 'board-agent__emoji', vectorRaid ? '🦑' : ROLE_EMOJI[agent.role] ?? '🤖'),
      el('span', 'board-agent__role', `${roleWord} · ${status}`),
    );
    if (parentage === 'top-level' || parentage === 'child') {
      subline.append(
        el(
          'span',
          `board-agent__parentage board-agent__parentage--${parentage}`,
          isChild ? '🧬 sub-minion' : 'top-level',
        ),
      );
    }
    if (isChild && agent.parentAgentId !== null && agent.parentAgentId !== undefined) {
      const parentId = agent.parentAgentId;
      const parentLink = el(
        'button',
        'board-agent__parent-link',
        `↳ ${labelById.get(parentId) ?? parentId.slice(0, 8)}`,
      );
      parentLink.type = 'button';
      parentLink.title = `parent minion ${parentId} — jump to the parent row`;
      parentLink.addEventListener('click', (event) => {
        event.stopPropagation();
        this.revealAgent(parentId);
      });
      subline.append(parentLink);
      row.title += ` · child worker of ${parentId}`;
    }
    const childCounts = agent.childCounts;
    if (childCounts !== null && childCounts !== undefined && childCounts.lifetimeCreations > 0) {
      const family = el(
        'span',
        'board-agent__child-counts',
        `↳ ${childCounts.lifetimeCreations} ${childCounts.lifetimeCreations === 1 ? 'child' : 'children'}` +
          ` (${childCounts.active} active, ${childCounts.queued} queued, ${childCounts.finished} finished)`,
      );
      family.title =
        'family counters: active / queued / finished children, with lifetime logical creations';
      subline.append(family);
    }
    // Turn-age counter: a working agent shows how long its current turn
    // has been quiet — the operator's "is it stuck?" glance. The clock
    // prefers the supervision event stream (#171): deltas never touch the
    // ledger's last_activity, so a busy turn must not read as days-quiet.
    if (status === 'streaming') {
      subline.append(this.ageNode('board-agent__age lbl', agentActivityOf(agent), '', ' quiet'));
    }
    // A Claude minion that has replied and still waits on background work it
    // left running: busy for that reason only, until GC's wait limit.
    const waitingOn = agent.supervision?.backgroundTasks ?? [];
    if (status === 'streaming' && waitingOn.length > 0) {
      const more = waitingOn.length > 1 ? ` +${waitingOn.length - 1}` : '';
      const chip = el('span', 'board-agent__background lbl', `⏳ waiting on: ${waitingOn[0]}${more}`);
      chip.title = `replied; still waiting on background work: ${waitingOn.join('; ')}`;
      subline.append(chip);
    }
    // Issue #171: ambiguous ownership is explicit — an unverified row is
    // visible, marked, and never claimed active or dead by the board (on
    // a pre-upgrade server no row is marked: the whole board is legacy).
    if (ambiguousOwnership) {
      subline.append(el('span', 'board-agent__runtime board-agent__runtime--unknown', '❓ unverified'));
      row.title += ' · runtime ownership unverified (no ownership evidence)';
    }
    if (section === 'historical') {
      subline.append(el('span', 'board-agent__runtime board-agent__runtime--historical', '🕘 history'));
    }
    // Issue #171: a duplicated CURRENT singleton-role owner is surfaced as
    // an anomaly (the service supervises one of each) — never discarded.
    if (duplicateSingleton) {
      subline.append(el('span', 'board-agent__runtime board-agent__runtime--alert', '⚠ duplicate'));
      row.title += ` · anomaly: more than one current ${agent.role} owner — investigate`;
    }
    // E7: supervision mark — a stopped (breaker-tripped) or restarting
    // agent carries its supervision state on the subline (the right chip
    // stays the single status surface the row reads on).
    if (agent.supervision !== null && agent.supervision !== undefined) {
      const supervision = agent.supervision;
      if (supervision.state === 'stopped' || supervision.state === 'restarting') {
        subline.append(
          el(
            'span',
            `board-agent__supervision ${supervision.state === 'stopped' ? 'board-agent__supervision--alert' : 'board-agent__supervision--warn'}`,
            supervision.state === 'stopped' ? '⛔ stopped' : '⏳ restarting',
          ),
        );
        row.title += ` · supervision: ${supervision.state} (${supervision.restarts} restarts)`;
      }
    }
    body.append(top, subline);
    row.append(el('span', 'board-agent__dot'), body);
    row.append(el('span', `pp-chip board-agent__state ${agentStateTone(status)}`, status));
    return row;
  }

  /** Issue #161 parent navigation: reveal the parent row even when its
   * historical/disposed section is collapsed, then scroll to it. The row
   * is located by dataset comparison — a manually registered agent id can
   * contain selector metacharacters, so ids never enter a CSS selector. */
  private revealAgent(agentId: string): void {
    const target = this.lastAgents.find((agent) => agent.id === agentId);
    if (target === undefined) return;
    const band = agentRailBand(target);
    if (band === 'historical') this.historyExpanded = true;
    if (band === 'disposed') this.disposedExpanded = true;
    this.renderAgents(this.lastAgents);
    const rail = mustGet('board-agents');
    const find = (): HTMLElement | undefined =>
      [...rail.querySelectorAll<HTMLElement>('.board-agent')].find((row) => row.dataset.agentId === agentId);
    let row = find();
    if (row === undefined && !this.crewExpanded) {
      // Past the folded crew's first rows: show them all.
      this.crewExpanded = true;
      this.renderAgents(this.lastAgents);
      row = find();
    }
    if (row !== undefined) {
      settleRail(rail);
      row.scrollIntoView?.({ block: 'nearest' });
    }
  }

  // ------------------------------------------------------------------
  // Notification center
  // ------------------------------------------------------------------

  private renderNotifications(snapshot: BoardSnapshot): void {
    const notifications = snapshot.notifications;
    const list = mustGet('notification-list');
    // Focus preservation across live pushes; a control that no longer
    // renders (a recorded option) falls back to its card.
    const active = document.activeElement;
    const listFocusKey =
      active instanceof HTMLElement && list.contains(active)
        ? active.dataset.focusKey ?? active.dataset.ownerFocusKey ?? null
        : null;
    this.captureOpenDetails(list);
    list.replaceChildren();
    this.updateBadge(notifications);
    this.notificationBell.hidden = false;
    // Routing split (owner ruling 2026-09-23): FOR YOU is the only
    // human-facing band; NEEDS GRU is the self-clearing machine queue
    // (Gru dispositions, the owner bell stays quiet); everything else is
    // the standing feed.
    // A pre-disposition release could Ack machine rows. Those legacy rows
    // are closed receipts, not active NEEDS GRU work, even if unresolved.
    // A row bound to a TERMINAL job is the same kind of receipt (section
    // truth, 2026-09-29): the record keeps it — FEED renders it as a
    // closed receipt — but the live queue never counts or lists it.
    const unresolved = (item: NotificationView): boolean => item.resolvedAt === null && item.ackedAt === null;
    const receipts = terminalBoundNotificationIds(snapshot);
    const needsGru = notifications.filter(
      (item) => item.routing === 'action-required' && unresolved(item) && !receipts.has(item.id),
    );
    const feed = [
      ...notifications.filter(
        (item) => item.routing === 'fyi' || !unresolved(item) || receipts.has(item.id),
      ),
      ...this.extraReceipts.filter((extra) => !notifications.some((item) => item.id === extra.id)),
    ];
    // Every snapshot renders the full band structure — an empty feed is
    // good news, not absence. No early return may skip FOR YOU / NEEDS GRU
    // and their clear states (g9).
    // FOR YOU parity (FOR YOU r1): the bell renders the SAME authoritative
    // owner projection the board band renders — pending acks AND ready PRs
    // — so the two surfaces can never disagree about what the owner owes.
    // Alert/history behavior is untouched: the badge and toasts still ride
    // needs-owner notifications only, and acked/resolved rows stay in FEED.
    const ownerRowsForBell = ownerRows(snapshot);
    const forYou = el('section', 'board-notification-section board-notification-section--for-you');
    forYou.append(el('div', 'board-notification-section__head lbl', 'FOR YOU'));
    if (ownerRowsForBell.length === 0) {
      forYou.append(el('div', 'board-notification-section__empty lbl', 'nothing needs you'));
    } else {
      for (const row of ownerRowsForBell) {
        forYou.append(
          row.kind === 'decision' || row.kind === 'notice'
            ? this.notificationCard(row.notification)
            : row.kind === 'proposal'
              ? this.ownerProposalPointer(row)
              : row.kind === 'plan'
                ? this.ownerPlanRow(row, 'bell')
                : this.ownerPrRow(row, 'bell'),
        );
      }
    }
    list.append(forYou);
    this.renderNotificationSection(list, 'NEEDS GRU', needsGru, 'live machine queue is clear', receipts);
    if (feed.length > 0) {
      this.renderNotificationSection(list, 'FEED', feed, null, receipts);
      // D3: the snapshot carries the newest receipt window only; older
      // receipts are fetched on demand. The control appears only when a
      // receipt is actually on screen.
      if (
        this.boardClient !== null &&
        !this.receiptsExhausted &&
        feed.some((item) => receipts.has(item.id) || this.extraReceipts.some((extra) => extra.id === item.id))
      ) {
        const more = el(
          'button',
          'board-notification__more lbl',
          this.receiptsLoading ? 'loading older receipts…' : 'load older receipts',
        );
        more.type = 'button';
        (more as HTMLButtonElement).disabled = this.receiptsLoading;
        more.addEventListener('click', () => void this.loadOlderReceipts());
        list.append(more);
      }
    }
    if (listFocusKey !== null) this.restoreListFocus(list, listFocusKey);
    this.markNotificationPanelShown(notifications);
  }

  private markNotificationPanelShown(notifications: readonly NotificationView[]): void {
    // A panel left open in a page nobody is looking at shows nothing: its
    // rows are marked seen, and receipted, when the page is seen again.
    if (this.notificationPanel.hidden || this.notificationPanel.closest('[hidden]') !== null || !this.snapshotIsCurrent || pageHidden()) return;
    // An open panel can start displaying new current rows after a reconnect;
    // receipt that render just as we do an explicit open.
    for (const notification of notifications) {
      if (notification.routing === 'needs-owner') this.seenOwnerIds.add(notification.id);
      this.sendShown(notification, 'web-panel', () => drawnInPage(this.notificationPanel));
    }
    this.updateBadge(notifications);
  }

  private restoreListFocus(list: HTMLElement, key: string): void {
    for (const node of list.querySelectorAll<HTMLElement>('[data-focus-key],[data-owner-focus-key]')) {
      if (node.dataset.focusKey === key || node.dataset.ownerFocusKey === key) {
        node.focus({ preventScroll: true });
        return;
      }
    }
    const id = notificationIdFromFocusKey(key);
    if (id !== null) this.focusNotification(id, list);
  }

  /** D3: fetch the next page of closed receipts and merge it into FEED.
   * A failed page is non-fatal: the control stays for retry. */
  private async loadOlderReceipts(): Promise<void> {
    const client = this.boardClient;
    if (client === null || this.receiptsLoading) return;
    this.receiptsLoading = true;
    const current = this.effectiveSnapshot();
    if (current !== null) this.renderNotifications(current);
    try {
      const page = await client.fetchReceipts(this.receiptsNextOffset);
      // Re-paired mid-fetch: the page belongs to the previous server's record.
      if (this.boardClient !== client) return;
      for (const row of page.receipts) {
        if (!this.extraReceipts.some((existing) => existing.id === row.id)) this.extraReceipts.push(row);
      }
      this.receiptsNextOffset = page.nextOffset;
      if (!page.hasMore) this.receiptsExhausted = true;
    } catch {
      // The button remains; a later click retries the same cursor.
    } finally {
      if (this.boardClient === client) {
        this.receiptsLoading = false;
        const effective = this.effectiveSnapshot();
        if (effective !== null) this.renderNotifications(effective);
      }
    }
  }

  private renderNotificationSection(
    list: HTMLElement,
    label: string,
    rows: readonly NotificationView[],
    empty: string | null,
    receipts: ReadonlySet<string>,
  ): void {
    const section = el('section', 'board-notification-section');
    section.append(el('div', 'board-notification-section__head lbl', label));
    if (rows.length === 0) {
      if (empty !== null) section.append(el('div', 'board-notification-section__empty lbl', empty));
    } else {
      for (const item of rows) section.append(this.notificationCard(item, receipts.has(item.id)));
    }
    list.append(section);
  }

  /** ONE readable notification card (owner release 2026-10-11), shared
   * by the board's FOR YOU band and the bell. The face is scannable —
   * icon, title, a short metadata label, typed context/decision — and the
   * full diagnostic text stays available verbatim behind Details. Controls
   * match supported server behavior: option buttons submit a typed
   * decision, `Mark seen` is a feed receipt, and machine or owner-notice
   * rows carry no control at all. */
  private notificationCard(item: NotificationView, closedReceipt = false, bandVisible = false): HTMLElement {
    const receipt = closedReceipt;
    const decided = item.decidedAt !== null && item.decidedAt !== undefined;
    const decision = item.decision ?? null;
    // The owner face (owner look 2026-11-20): an OPEN owner row — awaiting
    // the owner's answer or its follow-through — wears the headline strip
    // and the split body. Machine rows, feed rows and closed receipts keep
    // the compact card.
    // An acked row is a feed row, not an open ask (the band no longer
    // lists it), so it keeps the compact card as well.
    const ownerFace = item.routing === 'needs-owner' && !receipt && item.resolvedAt === null && item.ackedAt === null;
    const destructive = ownerFace && decision !== null && isDestructiveAsk(decision.reservedClass);
    const card = el(
      'article',
      `board-notification board-notification--${item.severity}${receipt ? ' board-notification--receipt' : ''}${decided ? ' board-notification--decided' : ''}${ownerFace ? ' board-notification--owner' : ''}${destructive ? ' board-notification--destructive' : ''}`,
    );
    card.dataset.notificationId = item.id;
    card.dataset.focusTarget = 'card';
    // Stable card key: when the focused control no longer renders (an
    // option just recorded, a push replaced it), focus lands HERE.
    card.dataset.focusKey = `notif:${item.id}:card`;
    if (bandVisible) card.dataset.ownerFocusKey = `notif:${item.id}:card`;
    card.tabIndex = -1;
    if (receipt) card.dataset.receipt = 'closed';
    const icon =
      item.routing === 'needs-owner' ? '🔔' : item.routing === 'action-required' ? '🛠' : item.severity === 'error' ? '🚨' : 'ℹ️';
    const head = el('header', 'board-notification__head');
    head.append(
      el('span', 'board-notification__icon', icon),
      el('div', 'board-notification__title', item.title),
    );
    const state = receipt
      ? 'closed receipt'
      : item.resolvedAt !== null
        ? 'resolved'
        : decided
          ? 'decision recorded'
          : item.ackedAt !== null
            ? 'seen'
            : null;
    // What KIND of ask this is, in plain words, before the owner reads it.
    const kind = ownerFace && decision !== null ? kindOfAsk(decision.reservedClass) : null;
    if (kind !== null) head.append(el('span', 'pp-chip board-notification__kind', `${kind.icon} ${kind.label}`));
    if (state !== null) head.append(el('span', 'pp-chip board-notification__state', state));
    // Metadata stays a SHORT label line: timestamp + attention channel —
    // never prose, never the long detail. On the owner face it rides the
    // headline strip; the compact card keeps it on its own line.
    const meta = el('div', 'board-notification__meta lbl', `${formatClockTime(item.ts)} · ${ROUTING_LABEL[item.routing]}`);
    if (ownerFace) head.append(meta);
    card.append(head);
    if (!ownerFace) card.append(meta);
    const detail = item.detail === null || item.detail === '' ? null : item.detail;
    const shortDetail = detail !== null && detail.length <= DETAIL_FACE_LIMIT && !detail.includes('\n');
    // The face is guidance and choices only (issue #570): an owner row never
    // promotes its short detail to the face, because that slot belongs to the
    // typed context and evidence stays behind Details — a one-line log line
    // with an id is exactly what the standard keeps off the face.
    const detailOnFace = decision === null && shortDetail && item.routing !== 'needs-owner';
    const submission = this.decisionSubmissions.get(item.id) ?? null;
    const submissionStatus = (): HTMLElement | null => {
      if (submission === null || decided || item.resolvedAt !== null) return null;
      // The submission state lives in BoardView, not in the DOM: a live
      // push mid-submit re-renders the SAME phase on both surfaces.
      const status = el(
        'div',
        `board-notification__submission board-notification__submission--${submission.phase}`,
        submission.phase === 'submitting'
          ? `Recording “${submission.label}”${submission.noted ? ' with your note' : ''}…`
          : (submission.message ?? 'The outcome is unconfirmed — the board will show the recorded state.'),
      );
      status.setAttribute('role', submission.phase === 'submitting' || submission.phase === 'reconciling' ? 'status' : 'alert');
      return status;
    };
    const decidedLine = (shown: NotificationDecisionView): HTMLElement =>
      el(
        'div',
        'board-notification__decided',
        item.resolvedAt === null
          ? `Decision recorded: “${decidedOptionLabel(shown, item.decidedOption)}” — awaiting follow-through.`
          : `Decision recorded: “${decidedOptionLabel(shown, item.decidedOption)}” — follow-through resolved.`,
      );
    // The note the owner sent with the answer, as they wrote it.
    const decidedNote = (): HTMLElement | null => {
      const note = item.decidedNote ?? null;
      if (note === null) return null;
      const said = el('div', 'board-notification__decided-note');
      said.append(el('span', 'board-notification__decided-note-label', 'Your note: '), document.createTextNode(note));
      return said;
    };
    // Words the card was answered without (another tab, or the answer landed
    // first): kept on the answered card, named, until sent or discarded.
    const unsentBox = (): HTMLElement | null => {
      const about = { kind: 'notification', id: item.id } as const;
      if (!this.snapshotIsCurrent || !this.forYouAsk.unsent(about)) return null;
      return this.forYouAsk.render({ about, title: item.title, mode: 'unsent', focusPrefix: `notif:${item.id}`, band: bandVisible });
    };
    if (ownerFace) {
      const body = el('div', 'board-notification__body');
      if (decision !== null) {
        // The story on one side, the owner's call on the other (they stack
        // on a narrow surface): what happened, why it reached the owner and
        // what waiting costs — then the question, Gru's advice, the choices.
        const story = el('div', 'board-notification__story');
        story.append(
          el('div', 'board-notification__kicker lbl', 'What happened'),
          el('div', 'board-notification__context', decision.context),
        );
        const notes = el('div', 'board-notification__notes');
        notes.append(this.decisionWhy(decision));
        const ifNothing = this.decisionIfNothing(decision);
        if (ifNothing !== null) notes.append(ifNothing);
        story.append(notes);
        body.append(story, this.decisionBlock(item, decision, submission, bandVisible, true, true, !decided));
        if (decided) {
          // Answered: the recorded choice leads, and the ask itself folds
          // under a recap — the ball is with Gru now, the record stays.
          card.append(decidedLine(decision));
          const noteLine = decidedNote();
          if (noteLine !== null) card.append(noteLine);
          const unsent = unsentBox();
          if (unsent !== null) card.append(unsent);
          // The provider link stays on the answered card face (not hidden
          // inside the folded recap) until follow-through resolves it.
          const answeredLink = this.decisionLink(item, decision, bandVisible);
          if (answeredLink !== null) {
            const action = el('div', 'board-notification__decided-action');
            action.append(answeredLink);
            card.append(action);
          }
          const recap = document.createElement('details');
          recap.className = 'board-notification__recap';
          recap.open = this.openNotificationRecaps.has(item.id);
          const summary = document.createElement('summary');
          summary.textContent = 'What you were asked';
          summary.dataset.focusKey = `notif:${item.id}:recap`;
          if (bandVisible) summary.dataset.ownerFocusKey = `notif:${item.id}:recap`;
          recap.append(summary, body);
          recap.addEventListener('toggle', () => {
            if (recap.open) this.openNotificationRecaps.add(item.id);
            else this.openNotificationRecaps.delete(item.id);
          });
          card.append(recap);
        } else {
          card.append(body);
          const status = submissionStatus();
          if (status !== null) card.append(status);
        }
      } else {
        // Owner-only notice: why it is here, what happens if the owner does
        // nothing, and the manual step — structured, and no fake control.
        const guidance = ownerNoticeGuidance(item.kind);
        if (guidance !== null) {
          const box = el('div', 'board-notification__guidance');
          box.append(
            el('div', 'board-notification__guidance-why', `Why you’re seeing this: ${guidance.whyAsked}`),
            // The stored line already opens with "If you do nothing, …"; the
            // static label would say it twice on every notice (#570).
            el('div', 'board-notification__guidance-nothing', guidance.ifNothing),
            el('div', 'board-notification__guidance-how', `What to do: ${guidance.howTo}`),
          );
          body.append(box);
          card.append(body);
        }
      }
    } else {
      if (decision !== null) card.append(el('div', 'board-notification__context', decision.context));
      else if (detailOnFace && detail !== null) card.append(el('div', 'board-notification__context', detail));
      if (decision !== null) {
        card.append(this.decisionBlock(item, decision, submission, bandVisible, !receipt && item.routing === 'needs-owner', false));
        const status = submissionStatus();
        if (status !== null) card.append(status);
        if (decided) {
          card.append(decidedLine(decision));
          const noteLine = decidedNote();
          if (noteLine !== null) card.append(noteLine);
          const unsent = unsentBox();
          if (unsent !== null) card.append(unsent);
        }
      }
    }
    // What the card was closed with (#523): the follow-through's result, or a
    // producer's withdrawal, on the card itself and not only in the audit
    // event. A line per blocker, so it reads as the producer wrote it.
    const resolution = item.resolvedAt !== null && item.resolutionDetail !== undefined && item.resolutionDetail !== null && item.resolutionDetail !== ''
      ? item.resolutionDetail
      : null;
    if (resolution !== null) card.append(el('div', 'board-notification__result', `Result: ${resolution}`));
    if (detail !== null && !detailOnFace) {
      card.append(this.detailsDisclosure(item.id, item.kind, detail, bandVisible));
    }
    // An owner notice takes a question for Gru at its foot (it has nothing
    // to answer), as a ready pull request and a lesson proposal do.
    if (ownerFace && decision === null && this.snapshotIsCurrent) {
      card.append(this.forYouAsk.render({
        about: { kind: 'notification', id: item.id },
        title: item.title,
        mode: 'ask',
        focusPrefix: `notif:${item.id}`,
        band: bandVisible,
      }));
    }
    // A feed row earns a receipt-style "Mark seen" only where an ack has
    // meaning; machine and owner rows never show it.
    if (item.routing === 'fyi' && !receipt && item.ackedAt === null && item.resolvedAt === null && this.snapshotIsCurrent) {
      const seen = document.createElement('button');
      seen.type = 'button';
      seen.className = 'board-notification__ack';
      seen.textContent = 'Mark seen';
      seen.dataset.actionId = `fyi-seen:${item.id}`;
      seen.dataset.focusKey = `notif:${item.id}:seen`;
      seen.addEventListener('click', () => {
        if (!this.snapshotIsCurrent) return;
        seen.disabled = true;
        void this.boardClient
          ?.ackNotification(item.id)
          .then(() => {
            this.seenOwnerIds.add(item.id);
            seen.textContent = '✓';
          })
          .catch(() => {
            seen.disabled = false;
          });
      });
      card.append(seen);
    }
    if (item.kind === AUTO_MERGE_MERGED_KIND && item.resolvedAt === null && this.snapshotIsCurrent) card.append(this.undoControl(item.id));
    if (bandVisible) this.sendShown(item, 'web-board', () => drawnInPage(card));
    return card;
  }

  /** Undo on a merge GC made (#712): the first press asks to be sure, the
   * second has GitHub open a pull request that reverts it, for the owner to
   * merge. GC never merges that pull request. */
  private undoControl(notificationId: string): HTMLElement {
    const wrap = el('div', 'board-notification__undo');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'board-notification__undo-button';
    button.textContent = 'Undo';
    button.dataset.actionId = `merge-undo:${notificationId}`;
    button.dataset.focusKey = `notif:${notificationId}:undo`;
    const note = el('span', 'board-notification__undo-note');
    // What Undo did, or why it could not, is read out as it changes.
    note.setAttribute('role', 'status');
    note.setAttribute('aria-live', 'polite');
    let armed = false;
    button.addEventListener('click', () => {
      if (!this.snapshotIsCurrent || this.boardClient === null) return;
      if (!armed) {
        armed = true;
        button.textContent = 'Open a revert pull request';
        note.textContent = 'GitHub opens a pull request that reverts this one; you merge it. GC stops merging by itself here until you start it again.';
        return;
      }
      button.disabled = true;
      note.textContent = 'Asking GitHub…';
      void this.boardClient
        .undoAutoMerge(notificationId)
        .then((result) => {
          button.remove();
          const link = document.createElement('a');
          link.href = result.revertUrl;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          link.textContent = `Revert pull request #${result.revertNumber}`;
          // A revert already there may be merged by now: say only what is sure.
          note.replaceChildren(link, document.createTextNode(result.already
            ? ' already exists: if it is still open, merge it on GitHub to undo the change.'
            : ' is open: merge it on GitHub to undo the change.'));
        })
        .catch((error: unknown) => {
          button.disabled = false;
          note.textContent = error instanceof BoardApiError && error.detail !== null
            ? error.detail
            : 'GC could not tell whether a revert exists: look on GitHub, or press Undo again.';
        });
    });
    wrap.append(button, note);
    return wrap;
  }

  /** Full diagnostics, verbatim — never truncated, never upper-cased and
   * never letter-spaced. Open state survives snapshot pushes. */
  private detailsDisclosure(notificationId: string, kind: string, detail: string, bandVisible = false): HTMLElement {
    const details = document.createElement('details');
    details.className = 'board-notification__details';
    details.open = this.openNotificationDetails.has(notificationId);
    const summary = document.createElement('summary');
    summary.textContent = 'Details';
    summary.dataset.focusKey = `notif:${notificationId}:details`;
    // Owner-band focus addressing only: the bell keeps its own focus key so
    // the two surfaces' restore passes can never steal each other's focus.
    if (bandVisible) summary.dataset.ownerFocusKey = `notif:${notificationId}:details`;
    const body = el('div', 'board-notification__detail');
    body.append(el('div', 'board-notification__detail-kind', `kind: ${kind}`), el('div', 'board-notification__detail-text', detail));
    details.append(summary, body);
    details.addEventListener('toggle', () => {
      if (details.open) this.openNotificationDetails.add(notificationId);
      else this.openNotificationDetails.delete(notificationId);
    });
    return details;
  }

  /** The optional question-card link (#691): the same OPEN PR ↗ action the
   * ready row uses, external and https-only (credentials and alternate
   * ports fail closed too). The link opens the provider page and records
   * nothing — a link click is never a merge. It is kept on an answered card
   * until its follow-through resolves. */
  private decisionLink(
    item: NotificationView,
    decision: NotificationDecisionView,
    bandVisible: boolean,
  ): HTMLAnchorElement | null {
    const link = decision.link ?? null;
    if (link === null || item.resolvedAt !== null) return null;
    const href = safeOwnerLinkUrl(link.url);
    if (href === null) return null;
    const anchor = el('a', 'board-owner__open board-notification__open', 'OPEN PR ↗');
    anchor.href = href;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    anchor.title = link.label;
    // Keep the visible action text in the accessible name (WCAG 2.5.3
    // label-in-name / voice control); the label names the destination.
    anchor.setAttribute('aria-label', `OPEN PR ↗ — ${link.label}`);
    anchor.dataset.focusKey = `notif:${item.id}:link`;
    if (bandVisible) anchor.dataset.ownerFocusKey = `notif:${item.id}:link`;
    return anchor;
  }

  /** The typed decision block: the question, Gru's recommendation, why it
   * cannot be delegated, and the concrete options with consequences. Every
   * option RECORDS the owner's choice; nothing here executes a fix. */
  private decisionBlock(
    item: NotificationView,
    decision: NotificationDecisionView,
    submission: DecisionSubmission | null,
    bandVisible: boolean,
    allowOptions: boolean,
    split: boolean,
    withLink = true,
  ): HTMLElement {
    const block = el('section', 'board-notification__decision');
    if (split) block.append(el('div', 'board-notification__kicker lbl', 'Your call'));
    const question = el('div', 'board-notification__question', decision.question);
    const openLink = withLink ? this.decisionLink(item, decision, bandVisible) : null;
    if (openLink !== null) {
      const questionRow = el('div', 'board-notification__question-row');
      questionRow.append(question, openLink);
      block.append(questionRow);
    } else {
      // No link = the question's original DOM, unwrapped.
      block.append(question);
    }
    if (decision.recommendation !== null) {
      // A producer with no preference states that form explicitly; it is not
      // dressed up as a recommendation (#570).
      const plain = isNoRecommendation(decision.recommendation);
      if (split) {
        // The owner face: Gru's advice reads as Gru talking — the brain coin
        // and a speech bubble — and still says the same words in order.
        const line = el('div', 'board-notification__recommendation');
        const coin = el('span', 'board-notification__gru-coin', '🧠');
        coin.setAttribute('aria-hidden', 'true');
        const bubble = el('div', 'board-notification__gru-bubble');
        if (plain) bubble.textContent = decision.recommendation;
        else {
          bubble.append(
            el('span', 'board-notification__gru-label', 'Gru recommends:'),
            document.createTextNode(` ${decision.recommendation}`),
          );
        }
        line.append(coin, bubble);
        block.append(line);
      } else {
        block.append(
          el(
            'div',
            'board-notification__recommendation',
            plain ? decision.recommendation : `Gru recommends: ${decision.recommendation}`,
          ),
        );
      }
    }
    // On the owner face the why/if-nothing notes sit with the story.
    if (!split) block.append(this.decisionWhy(decision));
    // Gru's pick (owner pick 2026-11-20): the option the producer marked as
    // recommended wears a tag on the owner face, so "choose the first
    // option" never has to be mapped onto a button. The compact card keeps
    // its plain list.
    const pick = split ? recommendedOptionId(decision) : null;
    const decided = item.decidedAt !== null && item.decidedAt !== undefined;
    // Options are live only on an open OWNER row: machine queue rows and
    // closed receipts render their options read-only (no fake control).
    const open = allowOptions && this.snapshotIsCurrent && !decided && item.resolvedAt === null && item.ackedAt === null;
    if (open && decision.discussion && decision.options.length === 0) {
      // A discussion-only decision: chat is the supported way forward, and
      // the action actually OPENS the composer — the card stays pending
      // until a choice is recorded through the typed path.
      // Its box is out from the start: the words go to Gru's chat with the
      // card, so Gru knows which decision the conversation is about.
      const discuss = el('div', 'board-notification__discuss');
      discuss.append(
        el(
          'div',
          'board-notification__discuss-text',
          'This decision needs a conversation with Gru — write your first words here and agree the options in the chat. The card stays pending until a choice is recorded.',
        ),
        this.forYouAsk.render({
          about: { kind: 'notification', id: item.id },
          title: item.title,
          mode: 'discuss',
          focusPrefix: `notif:${item.id}`,
          band: bandVisible,
        }),
      );
      block.append(discuss);
    } else if (open) {
      const options = el('div', 'board-notification__options');
      for (const option of decision.options) {
        const optionNode = el('div', 'board-notification__option');
        const pickTag = option.id === pick ? this.pickTag() : null;
        if (pickTag !== null) {
          optionNode.classList.add('board-notification__option--pick');
          optionNode.append(pickTag);
        }
        const button = document.createElement('button');
        // The tag describes the button without renaming it: a screen reader
        // hears the choice, then "Gru's pick".
        if (pickTag !== null) button.setAttribute('aria-describedby', pickTag.id);
        button.type = 'button';
        button.className = 'board-notification__option-button';
        button.textContent = option.label;
        const key = `notif:${item.id}:option:${option.id}`;
        button.dataset.actionId = key;
        button.dataset.focusKey = key;
        if (bandVisible) button.dataset.ownerFocusKey = key;
        if (submission !== null && (submission.phase === 'submitting' || submission.phase === 'reconciling')) {
          // No duplicate action from ANY surface: the chosen button keeps
          // focus (aria-disabled, never the disabled property) while the
          // others are plain-disabled; the shared state guard also refuses
          // repeats. Reconciliation also locks choices until authoritative
          // state arrives after a stale-state conflict.
          if (submission.optionId === option.id) {
            button.setAttribute('aria-disabled', 'true');
            button.textContent = `recording “${option.label}”…`;
          } else {
            button.disabled = true;
          }
        }
        button.addEventListener('click', () => {
          const surfaceRoot = button.closest<HTMLElement>('#notification-list, #board-owner') ?? document.body;
          this.submitDecision(item, option.id, surfaceRoot);
        });
        optionNode.append(button, el('div', 'board-notification__option-consequence', option.consequence));
        options.append(optionNode);
      }
      block.append(options);
      // Under the options, quiet until used: words that go with the press
      // as its note, or a question for Gru first (PLAN's box).
      if (split) {
        block.append(this.forYouAsk.render({
          about: { kind: 'notification', id: item.id },
          title: item.title,
          // GC's own code carries the option out as pressed: a note would
          // reach nobody, so the card takes a question only.
          mode: item.carriedOutByGc === true ? 'carried' : 'note',
          focusPrefix: `notif:${item.id}`,
          band: bandVisible,
        }));
      }
    } else if (decision.options.length > 0) {
      // Read-only rows keep the options and their consequences visible.
      const options = el('div', 'board-notification__options board-notification__options--readonly');
      for (const option of decision.options) {
        const optionNode = el('div', 'board-notification__option');
        if (option.id === pick) {
          optionNode.classList.add('board-notification__option--pick');
          optionNode.append(this.pickTag());
        }
        optionNode.append(
          el('div', 'board-notification__option-label', option.label),
          el('div', 'board-notification__option-consequence', option.consequence),
        );
        options.append(optionNode);
      }
      block.append(options);
    }
    if (!split) {
      const ifNothing = this.decisionIfNothing(decision);
      if (ifNothing !== null) block.append(ifNothing);
    }
    return block;
  }

  /** The "Gru's pick" tag: the star is decoration, the words are the
   * content, and each tag has its own id (the same card renders on the band
   * and in the bell) so the choice it marks can point at it. */
  private pickTag(): HTMLElement {
    const tag = el('span', 'board-notification__pick');
    this.pickTagSeq += 1;
    tag.id = `gru-pick-${this.pickTagSeq}`;
    const star = el('span', 'board-notification__pick-star', '★ ');
    star.setAttribute('aria-hidden', 'true');
    tag.append(star, document.createTextNode('Gru’s pick'));
    return tag;
  }

  /** Why the decision reached the owner and cannot be delegated. */
  private decisionWhy(decision: NotificationDecisionView): HTMLElement {
    return el('div', 'board-notification__why', `Why this needs you: ${decision.whyNotDelegable}`);
  }

  /** What happens if the owner does nothing (#570). A pre-upgrade row has no
   * line and gets none invented. Rendered bare: every producer line already
   * reads "If you do nothing, …". */
  private decisionIfNothing(decision: NotificationDecisionView): HTMLElement | null {
    const ifNothing = decision.ifNothing ?? null;
    return ifNothing !== null && ifNothing !== '' ? el('div', 'board-notification__if-nothing', ifNothing) : null;
  }

  /** Submit an owner decision through the SHARED submission state
   * (surface-independent and generation-scoped): a live push mid-submit
   * re-renders the same phase on both surfaces, no duplicate action can
   * start anywhere, and the outcome message survives the push. On success
   * the server's row (authoritative) applies until the next snapshot; known
   * stale-state conflicts refresh before the board offers another choice. */
  private submitDecision(item: NotificationView, optionId: string, surfaceRoot: HTMLElement): void {
    const client = this.boardClient;
    if (client === null || !this.snapshotIsCurrent) return;
    const existing = this.decisionSubmissions.get(item.id);
    if (existing !== undefined && (existing.phase === 'submitting' || existing.phase === 'reconciling')) {
      return; // one action; no retries until authoritative refresh resolves the conflict
    }
    const expectedDecision = item.decision;
    if (expectedDecision === undefined || expectedDecision === null) return;
    const option = expectedDecision.options.find((candidate) => candidate.id === optionId);
    if (option === undefined) return; // the card no longer offers this choice
    // Words in the card's box go with the press as its note. A note past
    // its bound is refused here by name, never cut to fit. A card GC's own
    // code carries out takes none, and words on their way to Gru as a
    // question are the question's (ForYouAsk.note).
    const about = { kind: 'notification', id: item.id } as const;
    const takesNote = item.carriedOutByGc !== true;
    const tooLong = takesNote ? this.forYouAsk.noteProblem(about) : null;
    if (tooLong !== null) {
      this.forYouAsk.refuse(about, tooLong);
      this.rerenderNotifications();
      return;
    }
    const note = takesNote ? this.forYouAsk.note(about) : null;
    const submission: DecisionSubmission = {
      optionId,
      label: option.label,
      noted: note !== null,
      generation: this.clientGeneration,
      phase: 'submitting',
      message: null,
      reconcileAfterSnapshotRevision: null,
    };
    this.decisionSubmissions.set(item.id, submission);
    this.rerenderNotifications();
    void client
      .decideNotification(item.id, optionId, expectedDecision, item.kind, note)
      .then((row) => {
        if (submission.generation !== this.clientGeneration) return; // re-paired: old work is dropped
        this.decisionSubmissions.delete(item.id);
        this.decisionOverrides.set(item.id, row);
        // The note went with the answer: the box's draft is spent. Words
        // that did not go (a question on its way, or a card that takes no
        // note) are left for the snapshot to name as unsent.
        if (note !== null) this.forYouAsk.answered(about);
        this.rerenderNotifications();
        this.focusNotification(item.id, surfaceRoot);
      })
      .catch((error: unknown) => {
        if (submission.generation !== this.clientGeneration || this.decisionSubmissions.get(item.id) !== submission) return;
        // A conflict can mean the open card is stale because another view
        // recorded/resolved it or changed a discussion's supported options.
        // Do not offer a dead-end choice: clear any local success override,
        // lock both surfaces, and fetch authoritative board state. Ordinary refusals remain retryable;
        // transport failures are still ambiguous and same-option retry-safe.
        if (
          error instanceof BoardApiError &&
          (error.code === 'decision_recorded' || error.code === 'decision_changed' || error.code === 'not_open' || error.code === 'unknown_option')
        ) {
          submission.phase = 'reconciling';
          if (error.code === 'unknown_option' || error.code === 'decision_changed') {
            // Only a post-refusal HTTP snapshot can discharge this lock. A
            // changed content signature is not proof: options may change
            // A→B→A while the authoritative refresh is in flight.
            submission.reconcileAfterSnapshotRevision = this.snapshotRevision;
          }
          submission.message = 'The decision changed elsewhere. Refreshing the board before showing current choices.';
          this.decisionOverrides.delete(item.id);
          this.rerenderNotifications();
          this.focusNotification(item.id, surfaceRoot);
          void client.refetchSnapshot();
          return;
        }
        submission.phase = error instanceof BoardApiError ? 'refused' : 'unconfirmed';
        submission.message =
          error instanceof BoardApiError
            ? `Not recorded — ${error.detail ?? 'the server refused the choice'}. Press a choice to retry.`
            : 'Outcome unconfirmed — the request failed before the server replied. The board will show the recorded state; retrying the same choice is safe.';
        this.rerenderNotifications();
        this.focusNotification(item.id, surfaceRoot);
      });
  }

  /** Re-render both notification surfaces from the last RAW snapshot
   * (submission state changed between pushes). */
  private rerenderNotifications(): void {
    if (this.snapshot !== null) this.renderSnapshot(this.snapshot);
  }

  /** The EFFECTIVE view of the last snapshot (decision overrides applied):
   * every re-render path that bypasses render() must use this — the raw
   * snapshot alone resurrects an already-recorded decision on one surface. */
  private effectiveSnapshot(): BoardSnapshot | null {
    return this.snapshot === null ? null : this.withDecisionOverrides(this.snapshot);
  }

  /** The discussion action: reveal the console/chat pane and focus the
   * composer so the conversation can actually start. */
  private openChatComposer(): void {
    if (this.openChat === null) {
      throw new Error('BoardView: "Discuss with Gru" has no chat to open; pass ConsoleShell.openChat as the fourth constructor argument');
    }
    // The pane in the cockpit (expanded if collapsed), the overlay sheet
    // below it; the shell knows which.
    this.openChat();
    const input = document.getElementById('chat-input');
    if (input instanceof HTMLElement) {
      input.scrollIntoView?.({ block: 'nearest' });
      input.focus();
    }
  }

  /** Persist every currently-open notification Details before a rebuild. */
  private captureOpenDetails(root: HTMLElement): void {
    for (const details of root.querySelectorAll<HTMLDetailsElement>('.board-notification__details')) {
      const id = details.closest<HTMLElement>('[data-notification-id]')?.dataset.notificationId;
      if (id === undefined) continue;
      if (details.open) this.openNotificationDetails.add(id);
      else this.openNotificationDetails.delete(id);
    }
    // The answered card's recap keeps its open state the same way.
    for (const recap of root.querySelectorAll<HTMLDetailsElement>('.board-notification__recap')) {
      const id = recap.closest<HTMLElement>('[data-notification-id]')?.dataset.notificationId;
      if (id === undefined) continue;
      if (recap.open) this.openNotificationRecaps.add(id);
      else this.openNotificationRecaps.delete(id);
    }
  }

  /** Sane focus after a state-changing submit: land on the item's card
   * within the SURFACE that owned the interaction (the band and the bell
   * render the same card; an unscoped lookup would jump surfaces). */
  private focusNotification(notificationId: string, root: ParentNode): void {
    const target = [...root.querySelectorAll<HTMLElement>('[data-focus-target="card"]')].find(
      (node) => node.dataset.notificationId === notificationId,
    );
    target?.focus({ preventScroll: true });
  }

  /**
   * E7: NEWLY-ARRIVED notifications earn the live surface — a toast +
   * browser notification + a shown receipt (nothing displayed is
   * unproven). History present at first render never toasts (the badge
   * + panel carry standing state; reloads must not re-tap the shoulder).
   */
  private surfaceNewNotifications(_previous: BoardSnapshot | null, notifications: readonly NotificationView[]): void {
    const firstRender = !this.notificationsInitialized;
    this.notificationsInitialized = true;
    for (const notification of notifications) {
      if (this.knownNotificationIds.has(notification.id)) continue;
      this.knownNotificationIds.add(notification.id);
      // Only needs-owner rings the shoulder; machine/fyi rows live in the
      // panel bands and reach Gru through the wake path instead.
      if (notification.routing !== 'needs-owner') continue;
      // History and already-handled rows (acked on ANY device) never toast,
      // and neither does a decision that arrives already answered (the owner
      // answered it on another device): nothing is asked of them here.
      if (firstRender || notification.ackedAt !== null || notification.resolvedAt !== null) continue;
      if (isAnsweredNotification(notification)) continue;
      const onScreen = this.onToast?.(notification);
      if (typeof onScreen === 'function') this.sendShown(notification, 'web-toast', onScreen);
    }
  }

  private notificationsInitialized = false;

  /** One display receipt per (id, surface) — receipts never spam. The
   * server upgrades shown_at per surface, so a toast receipt never
   * suppresses a later panel receipt. */
  private sendShown(notification: NotificationView, surface: string, drawn: () => boolean): void {
    if (!this.snapshotIsCurrent) return;
    const key = `${notification.id}\n${surface}`;
    if (pageHidden()) {
      this.heldShown.set(key, { notification, surface, drawn });
      return;
    }
    this.heldShown.delete(key);
    let surfaces = this.sentShown.get(notification.id);
    if (surfaces === undefined) {
      surfaces = new Set<string>();
      this.sentShown.set(notification.id, surfaces);
    }
    if (surfaces.has(surface)) return;
    surfaces.add(surface);
    void this.boardClient?.markNotificationShown(notification.id, surface).then((landed) => {
      if (!landed) surfaces.delete(surface); // retry on the next upgrade
    });
  }

  /** The page is seen again: send each held receipt whose card is still
   * drawn (a toast that came and went while hidden was never seen), and
   * mark an open panel's rows seen. */
  private releaseHeldShown(): void {
    if (pageHidden()) return;
    const held = [...this.heldShown.values()];
    this.heldShown.clear();
    for (const receipt of held) {
      if (receipt.drawn()) this.sendShown(receipt.notification, receipt.surface, receipt.drawn);
    }
    if (!this.notificationPanel.hidden) this.markNotificationPanelShown(this.snapshot?.notifications ?? []);
  }

  /** Badge = unacked needs-owner items not yet seen here, at ANY severity
   * (panel-open marks seen; an ack from ANY device clears it via ackedAt).
   * Machine (action-required) and FYI rows never count — they are not the
   * owner's shoulder — and neither does a decision the owner has already
   * answered. */
  private updateBadge(
    notifications: readonly {
      id: string;
      routing: string;
      severity: string;
      ackedAt: string | null;
      resolvedAt: string | null;
      decision?: unknown;
      decidedAt?: string | null;
    }[],
  ): void {
    // An answered decision is Gru's work now: it never rings as unread on a
    // browser that has not shown it (owner pick 2026-11-20). The same rule
    // as the band's count (isAnsweredNotification).
    const unseen = notifications.filter(
      (n) =>
        n.routing === 'needs-owner' &&
        n.ackedAt === null &&
        n.resolvedAt === null &&
        !isAnsweredNotification(n) &&
        !this.seenOwnerIds.has(n.id),
    ).length;
    this.notificationBell.dataset.unread = String(unseen);
    this.notificationBadge.textContent = String(unseen);
  }
}

/** A row is "failing" when the record itself says so: blocked/error
 * status, an aborted newest round, or errored lenses in a round that has
 * not posted a verdict. Conflicting-PR-only rows stay calm — the band
 * already shouts. A CONCLUDED job (merged/done/binned) is a closed
 * receipt: its history renders quiescent and never carries the alert
 * accent. */
export function jobFailing(job: JobView): boolean {
  if (isJobConcluded(job.status)) return false;
  if (job.status === 'blocked' || job.status === 'error') return true;
  const round = job.rounds.at(-1) ?? null;
  if (round === null) return false;
  if (round.status === 'aborted') return true;
  if (round.status !== 'verdict-posted' && round.lenses.some((lens) => lens.state === 'error')) return true;
  return false;
}

type GraphemeSplitter = (text: string) => readonly string[];

/** True when the engine has a real grapheme segmenter. The code-point
 * fallback (very old browsers) cannot see ZWJ emoji clusters or combining
 * sequences, so the invisible-grapheme FILTER inside `heistName` must not
 * run there — it would strip the ZWJ of a family emoji and change the
 * authored label. Visibility is already enforced at every write boundary
 * (ledger + protocol), so skipping the filter on such engines only keeps
 * their rendering faithful to the stored string. */
export const GRAPHEME_SEGMENTATION_AVAILABLE = typeof Intl.Segmenter === 'function';

/** One grapheme splitter serves every rail name and suffix (G8); engines
 * without `Intl.Segmenter` fall back to code points so an old browser
 * renders the rail instead of aborting it (G12). The availability check
 * is re-read at CALL time — a test (or a polyfill) can remove the
 * constructor after module load. */
export function makeGraphemeSplitter(): GraphemeSplitter {
  if (typeof Intl.Segmenter !== 'function') return (text) => [...text];
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  return (text) => [...segmenter.segment(text)].map((part) => part.segment);
}

const graphemes: GraphemeSplitter = makeGraphemeSplitter();

/** Named failure for a rail identity the rail's own inputs cannot
 * produce; a miss is a programming error, never a rendered guess. */
export class RailIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RailIdentityError';
  }
}

/** Total lookup over the suffix map `minionSuffixes` computes for the
 * rendered agents; a miss fails loud instead of printing a silent tail. */
export function railSuffix(suffixes: ReadonlyMap<string, string>, id: string): string {
  const suffix = suffixes.get(id);
  if (suffix === undefined) throw new RailIdentityError(`crew rail suffix missing for agent ${id}`);
  return suffix;
}

/** Graphemes that carry no visible ink: format/control characters
 * (ZWSP, ZWJ, bidi marks) and bare combining marks. A grapheme
 * containing a visible base — including a ZWJ emoji cluster — is never
 * dropped. */
const INVISIBLE_GRAPHEME = /^[\p{Cf}\p{Cc}\p{M}\s]+$/u;

// The authored name is shared by a heist. Older titles are shortened only
// for display; the full title stays on the job and in the row's tooltip.
// Invisible-only graphemes are ignored BEFORE the bound is applied: an
// authored name may start with a run of them, and counting those against
// the 24-grapheme bound shortened the readable letters away (r5
// display-correctness warning). The ledger and protocol keep and validate
// the raw authored value; only the shortened rail label filters.
/** Visible form of one rail word: invisible-only graphemes (ZWSP,
 * format/control characters, bare combining marks) are dropped under a
 * REAL segmenter; the code-point fallback returns the word verbatim —
 * code points cannot see that a ZWJ joiner belongs to the cluster, and
 * stripping it there would change the authored label (edge review
 * 2026-10-05). */
export function visibleWord(word: string, segmentationAvailable: boolean): string {
  if (!segmentationAvailable) return word;
  return graphemes(word).filter((part) => !INVISIBLE_GRAPHEME.test(part)).join('');
}

function heistName(source: string | undefined): string {
  if (source === undefined || source.trim() === '') return 'unassigned';
  const words = source.toLowerCase().trim().split(/\s+/u);
  let result = '';
  for (const word of words) {
    const visible = visibleWord(word, GRAPHEME_SEGMENTATION_AVAILABLE);
    if (visible.trim() === '') continue;
    const next = result === '' ? visible : `${result} ${visible}`;
    if (graphemes(next).length > 24 && result !== '') break;
    result = next;
    if (graphemes(result).length >= 24) break;
  }
  // Don't split emoji sequences or combining marks in a long first word.
  const shortened = graphemes(result).slice(0, 24).join('');
  // Write boundaries reject an invisible-only name; a legacy/foreign row
  // that still carries one renders the neutral fallback, never a blank.
  return shortened.trim() === '' ? 'unassigned' : shortened;
}

/** The normally four-character ID suffix; identical suffixes extend on
 * grapheme boundaries (never halving an astral character) until the
 * peers diverge, independent of row order (G11).
 *
 * A peer can only collide at a length >= 4 when both IDs share the same
 * four trailing graphemes, so long IDs are bucketed by that tail: a
 * one-member bucket keeps four characters with no peer scan at all, and
 * only a genuinely colliding bucket extends. IDs shorter than four
 * graphemes cannot extend and are returned whole (unchanged semantics). */
export function minionSuffixes(agents: readonly AgentView[], jobs: ReadonlyMap<string, JobView>): ReadonlyMap<string, string> {
  const groups = new Map<string, string[]>();
  for (const agent of agents) {
    if (agent.role !== 'minion') continue;
    // Missing jobs share the neutral label with null bindings; distinguish
    // their IDs against every other unassigned worker in that one group.
    const key = agent.jobId !== null && jobs.has(agent.jobId) ? agent.jobId : '';
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [agent.id]);
    else bucket.push(agent.id);
  }
  const suffixes = new Map<string, string>();
  const cut = (source: readonly string[], length: number): string =>
    source.slice(source.length - length).join('');
  for (const ids of groups.values()) {
    const parts = new Map(ids.map((id) => [id, graphemes(id)] as const));
    const tails = new Map<string, string[]>();
    for (const [id, own] of parts) {
      if (own.length < 4) {
        suffixes.set(id, own.join(''));
        continue;
      }
      const tail = cut(own, 4);
      const bucket = tails.get(tail);
      if (bucket === undefined) tails.set(tail, [id]);
      else bucket.push(id);
    }
    for (const bucket of tails.values()) {
      if (bucket.length === 1) {
        const only = bucket[0]!;
        suffixes.set(only, cut(parts.get(only) ?? [], 4));
        continue;
      }
      for (const id of bucket) {
        const own = parts.get(id) ?? [];
        // For each ID find the shortest suffix which distinguishes it from
        // every colliding peer at that length, independent of row order.
        let length = 4;
        while (
          length < own.length &&
          bucket.some((peer) => peer !== id && cut(parts.get(peer) ?? [], length) === cut(own, length))
        ) length++;
        suffixes.set(id, cut(own, length));
      }
    }
  }
  return suffixes;
}

function agentLabel(agent: AgentView): string {
  if (agent.label !== null && agent.label !== '') return agent.label;
  return `${agent.role} · ${agent.id.slice(0, 12)}`;
}

/** Roles the service hosts ONE of (the standing crew + bob). Minions are
 * a pool and never duplicate — and NEITHER is perkins: a review round
 * runs its lead alongside specialist children under the same role, so a
 * concurrent-review fan-out is normal, not a duplicate-owner anomaly. */
const SINGLETON_ROLES: ReadonlySet<string> = new Set(['gru', 'silas', 'bob', 'margo']);

/** Issue #171: agent ids of the live rail's rows whose singleton role has
 * MORE THAN ONE current owner — an unexpected concurrent owner is an
 * anomaly to surface, never to silently discard. Only explicitly-current
 * rows count (unverified rows are already marked ambiguous; a historical
 * epoch of the same role is expected, not an anomaly). */
function duplicatedSingletonRoles(liveAgents: readonly AgentView[]): Set<string> {
  const counts = new Map<string, string[]>();
  for (const agent of liveAgents) {
    if (agentRuntimeOf(agent) !== 'current' || !SINGLETON_ROLES.has(agent.role)) continue;
    const ids = counts.get(agent.role) ?? [];
    ids.push(agent.id);
    counts.set(agent.role, ids);
  }
  const duplicated = new Set<string>();
  for (const ids of counts.values()) {
    if (ids.length > 1) for (const id of ids) duplicated.add(id);
  }
  return duplicated;
}

/** UI state of one lesson proposal row (see BoardView.proposalStates). */
interface ProposalRowState {
  open: boolean;
  review: LessonProposalView | null;
  loading: Promise<LessonProposalView> | null;
  loadController: AbortController | null;
  loadGeneration: number;
  actionGeneration: number;
  inFlight: LessonChoice | null;
  decisionSubmitting: boolean;
  /** Submitted intent preserved while its outcome is ambiguous. */
  pendingDecision: LessonChoice | null;
  /** A decision the server recorded but has not finished (202). */
  recorded: LessonChoice | null;
  message: string | null;
  /** The message is a failed review load (cleared by a successful retry). */
  loadFailed: boolean;
  /** Which lessons the review sheet shows. */
  filter: LessonFilter;
  /** The changes the owner dropped (Keep / Drop, owner request 2026-11-26). */
  dropped: Set<string>;
  /** The drops sent with a "Save my choices" whose outcome is pending or
   * recorded: a retry resends exactly these. */
  submittedDrop: readonly string[] | null;
  /** The latest render's decide/load (their closures carry the client
   * generation), so the sheet's buttons act exactly like the card's. */
  actions: { readonly decide: (decision: LessonChoice) => void; readonly load: () => void } | null;
}

/** ONE decision submission, shared by every surface that renders the
 * card. Phases: submitting (buttons locked everywhere), refused (an
 * ordinary server refusal; retry is safe), unconfirmed (transport failure;
 * same-choice retry is idempotent), or reconciling (known stale-state
 * conflict; choices stay locked until fresh state arrives). */
interface DecisionSubmission {
  readonly optionId: string;
  readonly label: string;
  /** The owner's note rides the press. */
  readonly noted: boolean;
  readonly generation: number;
  phase: 'submitting' | 'refused' | 'unconfirmed' | 'reconciling';
  message: string | null;
  reconcileAfterSnapshotRevision: number | null;
}

/** Remember where the window, `node` and every scrolling ancestor of it are
 * scrolled, and return a function that puts back any that moved. */
function keepScrollAround(node: HTMLElement): () => void {
  const view = node.ownerDocument.defaultView;
  const windowAt = view === null ? null : { x: view.scrollX, y: view.scrollY };
  const scrolled: { readonly el: HTMLElement; readonly top: number; readonly left: number }[] = [];
  for (let parent: HTMLElement | null = node; parent !== null; parent = parent.parentElement) {
    if (parent.scrollTop !== 0 || parent.scrollLeft !== 0) scrolled.push({ el: parent, top: parent.scrollTop, left: parent.scrollLeft });
  }
  return () => {
    for (const { el: parent, top, left } of scrolled) {
      if (parent.scrollTop !== top) parent.scrollTop = top;
      if (parent.scrollLeft !== left) parent.scrollLeft = left;
    }
    if (view !== null && windowAt !== null && (view.scrollX !== windowAt.x || view.scrollY !== windowAt.y)) {
      view.scrollTo(windowAt.x, windowAt.y);
    }
  };
}

const HEALTH_DETAILS_KEY = 'gru-command.health-details';

/** The remembered "show the calm health readings" choice. Storage that is
 * unavailable (private mode, a test DOM without it) reads as closed. */
function readHealthDetailsPref(): boolean {
  try {
    return globalThis.localStorage?.getItem(HEALTH_DETAILS_KEY) === 'open';
  } catch {
    return false;
  }
}

function writeHealthDetailsPref(open: boolean): void {
  try {
    globalThis.localStorage?.setItem(HEALTH_DETAILS_KEY, open ? 'open' : 'closed');
  } catch {
    // The choice still holds for this page; it is just not remembered.
  }
}

/** Owner-surface focus (FOR YOU band + bell): stable keys survive the
 * re-render a snapshot push causes, so focus never falls to <body>. */
/** The notification id inside a focus key. Keys are `notif:<id>:…` or the
 * band's `owner-<kind>:<id>` forms — and a notification id may itself
 * contain ':' (e.g. `lessons-proposal-withdrawn:<uuid>`), so a fixed
 * split(':')[1] parses the wrong segment and drops focus to <body>. */
function notificationIdFromFocusKey(key: string): string | null {
  // The key suffix is known (`:details`, `:recap`, `:seen`, `:option:<id>`); parse it
  // from the RIGHT so an id containing ':' survives intact.
  if (key.startsWith('notif:')) {
    const rest = key.slice('notif:'.length);
    const optionAt = rest.lastIndexOf(':option:');
    if (optionAt !== -1) return rest.slice(0, optionAt) || null;
    if (rest.endsWith(':details')) return rest.slice(0, -':details'.length) || null;
    if (rest.endsWith(':recap')) return rest.slice(0, -':recap'.length) || null;
    if (rest.endsWith(':seen')) return rest.slice(0, -':seen'.length) || null;
    if (rest.endsWith(':card')) return rest.slice(0, -':card'.length) || null;
    if (rest.endsWith(':discuss')) return rest.slice(0, -':discuss'.length) || null;
    if (rest.endsWith(':ask')) return rest.slice(0, -':ask'.length) || null;
    if (rest.endsWith(':ask-send')) return rest.slice(0, -':ask-send'.length) || null;
    if (rest.endsWith(':ask-discard')) return rest.slice(0, -':ask-discard'.length) || null;
    return rest || null;
  }
  const parts = key.split(':');
  return parts.length >= 2 && parts[1] !== '' ? parts[1]! : null;
}

/** The first control a person can reach in `root`: enabled, in the tab
 * order and not inside anything hidden. */
function firstControlIn(root: HTMLElement): HTMLElement | null {
  for (const node of root.querySelectorAll<HTMLElement>('button, a[href], input, textarea, select, [tabindex]')) {
    if (node.hasAttribute('disabled') || node.getAttribute('tabindex') === '-1' || node.getAttribute('aria-hidden') === 'true') continue;
    if (node.closest('[hidden], [inert]') !== null) continue;
    return node;
  }
  return null;
}

function captureOwnerFocusKey(root: HTMLElement): string | null {
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
  return active.dataset.ownerFocusKey ?? null;
}

function restoreOwnerFocusKey(key: string | null, root: HTMLElement): void {
  if (key === null) return;
  // Scoped to the owner band: the bell renders its own copies of the same
  // cards, and a global lookup would jump focus from the open bell to the
  // band's lookalike (shared builder, distinct surfaces).
  const target = [...root.querySelectorAll<HTMLElement>('[data-owner-focus-key]')].find(
    (node) => node.dataset.ownerFocusKey === key,
  );
  if (target !== undefined) {
    // Already on the restored control: never re-run the fallback (which
    // would steal focus to the card the moment the control is focused).
    if (document.activeElement !== target) target.focus({ preventScroll: true });
    return;
  }
  // The focused control may no longer render (an option just recorded, or
  // a live push dropped it): land on the item's card so focus stays inside
  // the item the operator acted on instead of falling to <body>.
  const id = notificationIdFromFocusKey(key);
  if (id !== null) {
    const fallback = [...root.querySelectorAll<HTMLElement>('[data-focus-target="card"]')].find(
      (node) => node.dataset.notificationId === id,
    );
    fallback?.focus({ preventScroll: true });
  }
}

/** How many changes the owner dropped: what a pending or recorded "Save
 * my choices" sent (a recorded one's review shows the plan being written,
 * which no longer lists them), else the current Keep / Drop. */
function droppedCount(review: LessonProposalView, current: ProposalRowState): number {
  if (current.submittedDrop !== null) return current.submittedDrop.length;
  return droppableKeys(review).filter((key) => current.dropped.has(key)).length;
}

/** The owner's three choices on a lesson proposal: Accept all, Reject all,
 * or "Save my choices" — an Accept without the dropped changes. */
type LessonChoice = 'accept' | 'keep' | 'reject';

const CHOICE_WORDS: Readonly<Record<LessonChoice, { readonly yours: string; readonly maybe: string; readonly button: string; readonly done: string }>> = {
  accept: { yours: 'Your Accept is', maybe: 'Your Accept', button: 'Accept', done: 'accepted' },
  keep: { yours: 'Your choices are', maybe: 'Your choices', button: 'Save my choices', done: 'accepted with your choices' },
  reject: { yours: 'Your Reject is', maybe: 'Your Reject', button: 'Reject', done: 'rejected' },
};

/** A decision the server holds but has not finished: what to press. */
function recordedMessage(recorded: LessonChoice, conflict: string | null): string {
  const words = CHOICE_WORDS[recorded];
  return conflict === null
    ? `${words.yours} recorded but not finished — press ${words.button} to finish it.`
    : `${words.yours} recorded but blocked — ${conflict}. See the conflict notice, then press ${words.button} again.`;
}

function describeProposalError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The owner-facing reason a decision did not land: the server's refusal
 * (stale, already decided, mismatched), a proposal that is gone — whose
 * outcome is unknown, not refused — or an ambiguous network failure. A
 * decision that is recorded but blocked arrives as 202 incomplete instead. */
function describeDecisionFailure(error: unknown, recorded: LessonChoice | null): string {
  if (error instanceof BoardApiError) {
    // Kept choices refused before anything was recorded (owner request
    // 2026-11-26): the server says what they would have cut.
    if (error.code === 'proposal_overflow') {
      const detail = error.detail ?? 'nothing was written — your choices would cut something the review did not show';
      return `${detail.charAt(0).toUpperCase()}${detail.slice(1)}.`;
    }
    if (error.code === 'proposal_choices') return `Not written — ${error.detail ?? 'the server refused these choices'}.`;
    // "Not applied" only where the server PROVED nothing happened (C8).
    if (error.code === 'proposal_stale') {
      return `Not applied — ${error.detail ?? 'the Book of Lessons changed'}. A fresh proposal will follow.`;
    }
    if (error.code === 'proposal_decided') return `Not applied — ${error.detail ?? 'this proposal was already decided'}.`;
    if (error.code === 'proposal_mismatch') return `Not applied — ${error.detail ?? 'this is not the pending proposal'}.`;
    if (error.status === 404) {
      return 'This proposal is no longer pending — it may already have been decided, here or on another device. ' +
        'The board is refreshing; check the Book of Lessons or the receipt for what happened.';
    }
  }
  const reason = error instanceof BoardApiError
    ? `the server failed (${error.status}${error.detail !== null ? `: ${error.detail}` : ''})`
    : describeProposalError(error);
  if (recorded !== null) {
    const words = CHOICE_WORDS[recorded];
    return `${words.yours} recorded, but finishing it could not be confirmed (${reason}). The board is refreshing; press ${words.button} again to finish it.`;
  }
  return `Couldn’t confirm the decision (${reason}) — it may or may not have been recorded. The board is refreshing; check the book or retry.`;
}

