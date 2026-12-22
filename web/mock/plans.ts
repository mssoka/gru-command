/**
 * ──────────────────────────── DEV TOOLING ONLY ────────────────────────────
 * The mock's Plan room routes (#693, docs/PLAN-ROOM.md): the page's routes
 * in memory, the live stream, and a scripted planner whose replies are the
 * same every run. Her turns run one at a time, like the real planner's:
 * working talk, a tool call, then she writes through her routes while she
 * is still thinking (the first turn of a plan asks two questions and writes
 * the Blueprint, Pantry Pal's document from web/mock/plan-examples.ts with
 * the demo's flow; every later one adds to it and drafts Pantry Pal's build
 * plan, and once no card waits, an owner message with the word "agree" has
 * her write it agreed), each write sending `plan`;
 * then her reply word by word, recorded at the end of the turn. Every
 * document she writes goes through the real parser
 * (src/plans/blueprint-doc.ts), as GC's would. The owner's keep and star
 * routes, the revision list and one revision answer as GC's do; so do the
 * owner's notes (the tray, send, change, take back, reopen), checked
 * against the latest version with src/plans/notes.ts. Her later turns close
 * each note sent to her: as changed in her new version when it is on What
 * this is (the section those turns rewrite), else as a reply that changed
 * nothing. Challenge answers as GC's (as many readers as the stakes card
 * says, one Challenge at a time, Stop, sorting a finding into the tray or
 * away): its readers start reading after a moment and end with the same
 * findings on Pantry Pal every run (`MOCK_FINDINGS`), those whose words the
 * version no longer has on their part as a whole.
 *
 * Test controls (token-authed, on the mock's own server): POST
 * /__plan-turn-hold parks the next turn after its last words until POST
 * /__plan-turn-release (a release that arrives before the turn reaches its
 * last words is kept: the turn goes straight on); POST /__plan-turn-fail
 * makes the next turn fail the way a real one does (a notice, the message
 * left owed) before she writes anything. POST /__plan-challenge-hold keeps
 * Challenge's readers reading until POST /__plan-challenge-release; POST
 * /__plan-challenge-limit has the next Challenge's readers stop at a usage limit,
 * and POST /__plan-challenge-nothing has them find nothing. As GC's, the
 * readers end one after the other, and Stop answers before they have ended.
 * While held, POST /__plan-challenge-step ends the next reader only. POST
 * /__plan-challenge-fail has the next Challenge's last reader fail, POST
 * /__plan-challenge-many has its readers find four things each, on every
 * kind of part, POST /__plan-challenge-restart ends every reader still at
 * work as a restart of GC does, POST /__plan-challenge-three gives the
 * next new plan a stakes card answered for everyone (three readers), and
 * POST /__plan-challenge-wait?for=place (or reviews, or turn) has the next
 * Challenge's readers wait for that first, as GC's say when they have to.
 * /__reset clears it all through `resetPlans`. GRU_MOCK_PLAN_DELTA_MS sets
 * the wait between her words, GRU_MOCK_CHALLENGE_MS how long the first
 * reader reads, GRU_MOCK_CHALLENGE_GAP_MS how long each next one reads on,
 * and GRU_MOCK_CHALLENGE_STOP_MS how long readers take to end after Stop.
 * ───────────────────────────────────────────────────────────────────────────
 */

import { createHash, randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { agreeBlocks, BlueprintDocumentError, describeCardAnswer, drawnInTheFlow, parseBlueprintDocument, type AgreeRead, type BlueprintDocument, type BuildPlan } from '../../src/plans/blueprint-doc.js';
import { buildHolds, joinNames, type BuildHold } from '../../src/plans/build-plan.js';
import { boardCardSnapshot, boardSummaryOfPlan, type PlanBoardHistoryEntry } from '../../src/plans/board.js';
import {
  AGREE_WORDS,
  BUILD_REFUSAL_WORDS,
  alreadyWords,
  gameRepoProposalWords,
  approvalEffect,
  boardPress,
  openBoardPress,
  approvalWords,
  agreeRefusal,
  agreeStanding,
  answersOnlyMargoDraws,
  heldRefusal,
  isAgreeBodyRefusal,
  isBodyRefusal,
  readAgreeBody,
  readApproveBody,
  tickKind,
  versionChanges,
  type ApproveBody,
} from '../../src/plans/build-rules.js';
import { BLUEPRINT_FILE_TITLE, HEIST_STATES, attentionState, takeOutHeistId, takenOutKey, type BuildHeistChange, type BuildStatus, type BuildSummary, type HeistState, type HeistStatus } from '../../src/plans/build-status-types.js';
import type {
  PlanBuildApprovalJson,
  PlanHandedOverJson,
  PlanBuildAgreeJson,
  PlanBuildApprovedJson,
  PlanBuildDroppedJson,
  PlanBuildJson,
  PlanBuildLimitJson,
  PlanHandover,
  PlanAnswerJson,
  PlanCardJson,
  PlanBlueprintJson,
  PlanMarkJson,
  PlanMessageAboutJson,
  PlanMessageJson,
  PlanNewRepositoryJson,
  PlanQuestionJson,
  PlanRecordJson,
  PlanRepoCheckJson,
  PlanRepoOwnerJson,
  PlanRepoStep,
  PlanStreamEventJson,
  PlanSummaryJson,
  PlanTurnJson,
  PlanViewQuestionJson,
} from '../src/lib/plan-client.js';
import { approvableNow, buildFactsOf, type BuildViewFacts } from '../src/lib/plan-waves.js';
import { notePartChanged, notePartName, notePartText, partWordsIn, PLAN_NOTE_CLOSINGS, PLAN_NOTE_PARTS, PLAN_NOTES_OPEN_MAX, PLAN_NOTES_TRAY_MAX, PLAN_PICTURE_REACTION_TEXT, quoteStarts, type PlanNote, type PlanNoteClosingKind, type PlanNoteOn, type PlanNotePart, type PlanPictureReaction } from '../../src/plans/notes.js';
import { challengeReaders, HELPER_WAITS, PLAN_STAKES_KEY, type ChallengeReader, type FindingDraft, type HelperWait, type PlanHelperRun } from '../../src/plans/challenge.js';
import {
  RESEARCH_AT_ONCE,
  RESEARCH_QUESTION_MAX_CHARS,
  researchQuestionProblem,
  type PlanResearchRun,
  type ResearchAbout,
  type ResearchResult,
  type ResearchSource,
} from '../../src/plans/research.js';
import { hasVisibleCharacters } from '../src/lib/visible-text.js';
import { hasRefusedReasonChars } from '../../src/notifications/owner-language.js';
import { PANTRY_BUILD, PANTRY_NEW_REPO_BUILD, PANTRY_ONE_HEIST_BUILD, pantryPalDocument, pantryPalFamilyFlow, pantryWideBuild } from './plan-examples.js';
import { checkDrawing, drawingSvg, DrawingError, type Drawing, type DrawingTheme } from '../../src/plans/drawing.js';
import {
  PICTURE_FILE_MAX_BYTES, PICTURE_KEY_RESERVED_MESSAGE, PLAN_PICTURE_BYTES_MAX, PLAN_PICTURES_MAX,
  OWNER_MEDIA_BYTES_MAX, OWNER_MEDIA_PER_PLAN_MAX, OWNER_MEDIA_NAME_MAX_CHARS,
  messageMediaView, pictureKeyProblem, pinFigure, type OwnerMediaKind, type OwnerMediaType, type PictureMediaType, type PlanPicture, type StoredPlanMessageMedia,
} from '../../src/plans/pictures.js';
import { EXTREME_DRAWINGS, hostileDrawing, MOCK_CLIP_BASE64, MOCK_DRAWINGS, MOCK_STILL_BASE64 } from './plan-pictures.js';
import { filmLabel, filmPictureDescription, filmPictures, parseFilmStart, type FilmKind, type PlanFilmRun } from '../../src/plans/film.js';

const PREFIX = '/api/plans';
const DELTA_MS = Number(process.env.GRU_MOCK_PLAN_DELTA_MS ?? 40);
const CHALLENGE_MS = Number(process.env.GRU_MOCK_CHALLENGE_MS ?? 900);
/** Between one reader's end and the next one's, as GC's end one after the other. */
const CHALLENGE_GAP_MS = Number(process.env.GRU_MOCK_CHALLENGE_GAP_MS ?? 700);
/** From Stop's answer to its readers' end: GC closes their sessions first. */
const CHALLENGE_STOP_MS = Number(process.env.GRU_MOCK_CHALLENGE_STOP_MS ?? 600);
const RESEARCH_MS = Number(process.env.GRU_MOCK_RESEARCH_MS ?? 700);
const RESEARCH_GAP_MS = Number(process.env.GRU_MOCK_RESEARCH_GAP_MS ?? 450);
const RESEARCH_STOP_MS = Number(process.env.GRU_MOCK_RESEARCH_STOP_MS ?? 600);
const FILM_GAP_MS = Number(process.env.GRU_MOCK_FILM_MS ?? 400);
const FILM_STOP_MS = Number(process.env.GRU_MOCK_FILM_STOP_MS ?? 600);
const INITIAL_RESEARCH_SEARCH = process.env.GRU_MOCK_RESEARCH_SEARCH !== '0';
const PING_MS = Number(process.env.GRU_MOCK_PLAN_PING_MS ?? 25_000);
/** The mock manages no repository: a plan starts without one. */
const MANAGED_REPOS: readonly string[] = [];

interface MockPlan {
  record: PlanRecordJson;
  blueprint: PlanBlueprintJson | null;
  /** Every revision, oldest first. */
  revisions: PlanBlueprintJson[];
  marks: PlanMarkJson[];
  /** The owner's notes, oldest first (none withdrawn), and how many were
   * ever added: the next id. */
  notes: PlanNote[];
  /** Notes an event GC cannot read left out: only an example sets it. */
  unreadableNotes?: number;
  notesAdded: number;
  /** Challenge runs, oldest first. */
  helpers: PlanHelperRun[];
  /** Helper runs an event GC cannot read left out: only an example sets it. */
  unreadableHelpers?: number;
  /** Research runs, oldest first. */
  research: PlanResearchRun[];
  /** Films GC's camera ran for Research answers, oldest first (#722). */
  films: PlanFilmRun[];
  /** Research runs an event GC cannot read left out: only an example sets it. */
  unreadableResearch?: number;
  questions: PlanQuestionJson[];
  messages: PlanMessageJson[];
  partial: string;
  /** Each answered card's answer and note, as JSON, as her running turn
   * last read them (GC's planner read, taken when she reads the plan); null
   * while no turn of hers runs. */
  turnRead: Record<string, string> | null;
  /** The same, as the read of her last turn that ended well (GC's
   * `planner_dealt`); null before one. */
  dealt: Record<string, string> | null;
  /** Board choices an approval recorded, by card key, with their
   * `answeredAt`: GC writes them with no wake claim, so they owe her no
   * turn (owner ruling 2026-12-19). */
  approvedBoardAnswers?: Record<string, string>;
  /** The same, as the current revision's writer knew them (GC's `knew`). */
  knew: Record<string, string>;
  readonly streams: Set<(event: PlanStreamEventJson) => void>;
  /** Margo's pictures, every version: a drawing's tree as GC keeps it, raw
   * text served as it is (the lock test's), or a file's bytes. */
  pictures: { readonly picture: PlanPicture; readonly drawing: Drawing | null; readonly raw: string | null; readonly bytes: Buffer | null }[];
  /** Owner pictures and clips attached to messages, by message id. */
  ownerMedia: Map<number, { readonly media: StoredPlanMessageMedia; readonly bytes: Buffer }>;
  /** Next spot number for each `key@version` (never reused). */
  spotSeq: Map<string, number>;
  /** The picture count when each notes tray was sent: a redraw after the
   * send appends a picture at an index at or past it. */
  sentPictureOrder: Map<number, number>;
  /** The owner's approvals of its build plan, oldest first. */
  approvals: PlanBuildApprovalJson[];
  /** Each heist handed over, by key: as it read then (JSON), with its entry. */
  handed: Map<string, MockHanded>;
  /** When a change follows work that started: the base entry and its state. */
  bases: Map<string, { readonly handed: MockHanded; readonly state: HeistState }>;
  /** The build plan (its sha256) the repository's copy of the Blueprint reads as. */
  copyFor: string | null;
  /** The repository GC creates for it (new-repository mode): the step it is
   * on, how the newest try failed, what it created. */
  repository?: { -readonly [K in keyof PlanNewRepositoryJson]: PlanNewRepositoryJson[K] };
  /** What each approval handed over, by its id: the answer a repeat of it gets, as the route keeps its entries. */
  handedBy: Map<string, readonly PlanHandedOverJson[]>;
  /** Conflict cards' heist, the mock's own note for FOR YOU and amendments. */
  conflicts: Map<string, MockConflictMeta>;
  /** Heists the test says are held for a plan conflict, by heist key: the reason. */
  conflictHeld: Map<string, string>;
  /** Heists whose conflict-held job archiving the plan binned, as GC does. */
  binned: Set<string>;
  /** Conflict reports waiting for a free place among the four open cards. */
  waitingConflicts: MockWaitingConflict[];
  /** Decision board history, by card key: published, answered, approved (#745). */
  boards: Map<string, PlanBoardHistoryEntry[]>;
}

interface MockWaitingConflict {
  readonly key: string;
  readonly part: string;
  readonly label: string;
  readonly askedAt: string;
  readonly card: PlanCardJson;
  readonly meta: MockConflictMeta;
}

interface MockConflictMeta {
  readonly key: string;
  readonly part: string;
  readonly label: string;
  readonly heistKey: string;
  readonly heistTitle: string;
  /** The quote and report details the conflict was made from, for the
   * report route's same-report check (keyed by part and words, not heist). */
  readonly says?: string;
  readonly instead?: string;
  readonly proof?: string;
  readonly jobId?: string;
}

interface MockHanded {
  readonly heist: string;
  readonly title: string;
  readonly entryId: string;
  readonly revision: number;
  /** A change handed over after started work: never "the new try" of the base. */
  readonly change?: boolean;
  /** The heist's slice identity at hand-over: the heist plus the words of
   * its requirements, steps and How it is built, as the real briefing's
   * identity covers them. */
  readonly identity?: string;
  readonly requirements?: readonly { readonly id: string; readonly text: string }[];
  readonly steps?: readonly MockSliceStep[];
  readonly how?: string | null;
  readonly answers?: readonly { readonly key: string; readonly question: string; readonly answer: string }[];
}

interface MockSliceStep {
  readonly id: string;
  readonly who: string | null;
  readonly title: string;
  readonly sub: string | null;
  readonly what: string | null;
  readonly requirements: readonly string[];
  readonly decidedBy: readonly string[];
  readonly unsure: string | null;
}

const plans = new Map<string, MockPlan>();
const queue: string[] = [];
let running: string | null = null;
let messageSeq = 0;
let planSeq = 0;
/** The next turn waits here after its last words. Released early, the
 * promise is already settled, so the turn does not wait at all. */
let hold: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
let failNext = false;
/** Her turns read the plan and reply but write no Blueprint (POST
 * /__plan-write-nothing?on=1, off with on=0): the LLM's choice GC can't
 * rule out, after which an answer given since the draft holds its
 * agreement until she writes it again (#808 A6). */
let writeNothing = false;
/** Follow-up turns GC runs by itself for a plan since the owner last said
 * or did something (`FOLLOW_UP_TURNS` in src/plans/planner.ts): two, then
 * a notice and the page's retry row. */
const MOCK_FOLLOW_UP_TURNS = 2;
const followUps = new Map<string, number>();
/** The build test controls (POST /__plan-build-*): the repository every
 * plan builds in, how many heists her build plan has, what each heist is
 * now (else worked out from the approvals), and a refusal for the next
 * approval. */
let buildRepo: string | null = null;
let buildSize: 1 | 5 | 30 = 5;
/** How many requirements a one-heist build plan covers
 * (`/__plan-build-size?heists=1&requirements=7`): the lone heist of a
 * larger plan, R5 to R7 added to her requirements. */
let buildRequirements: 4 | 7 = 4;
const MORE_REQUIREMENTS: readonly { readonly id: string; readonly text: string }[] = [
  { id: 'R5', text: 'Signing in takes one emailed link, with no password to remember.' },
  { id: 'R6', text: 'Each item shows who added it and when, so nobody buys it twice.' },
  { id: 'R7', text: 'Nothing on the list is lost when a phone is replaced or reset.' },
];
/** What is there today in her next versions, her first included (`/__plan-today?shape=`): none,
 * a plain opening with the crew's points under "For the crew:" (roles/margo.md),
 * or only the crew's points, as a Blueprint written before the plain
 * opening has it. */
let todayShape: 'none' | 'plain' | 'old' = 'none';
/** Her first draft draws Pantry Pal for a whole family, six lanes tall
 * (`/__plan-flow-tall`, plan-examples.ts `pantryPalFamilyFlow`), in place
 * of Pantry Pal's three. */
let tallFlow = false;
const TODAY_TEXT: Readonly<Record<'plain' | 'old', string>> = {
  plain: 'Pantry Pal already has a shopping list, but it lives on one phone only. Nothing yet shares it with a second phone, so two people cannot see the same list.\n\n**For the crew:**\n\n- `src/list/store.ts` keeps the list in the phone\'s `localStorage` under `pantry`.\n- `src/app.tsx` renders it; there is no server, no sign-in and no service worker.\n- `npm test` runs Vitest over `src/**/*.test.ts`.',
  old: '- `src/list/store.ts` keeps the list in the phone\'s `localStorage` under `pantry`.\n- `src/app.tsx` renders it; there is no server, no sign-in and no service worker.',
};
/** Quiet pause after an answer while cards still wait (mirrors GC). */
const MOCK_ANSWER_QUIET_MS = 90_000;
const answerTimers = new Map<string, { readonly timer: ReturnType<typeof setTimeout>; readonly at: number }>();

function clearAnswerTimer(planId: string): boolean {
  const armed = answerTimers.get(planId);
  if (armed === undefined) return false;
  clearTimeout(armed.timer);
  answerTimers.delete(planId);
  return true;
}

/** One coalesced turn per deck: at once when no card waits (parked cards
 * do not count), or for a conflict answered with a change (a minion is
 * held on it), else after the quiet window since the latest answer. */
function scheduleAnswerWake(entry: MockPlan, answered: PlanQuestionJson): void {
  if (entry.record.status === 'archived') return;
  const hadTimer = clearAnswerTimer(entry.record.id);
  const waiting = entry.questions.some((question) => question.status === 'open' && question.parkedAt === null);
  const conflictChange = answered.card.kind === 'conflict' && !conflictLeftAsIs(answered.card, answered.answer);
  if (!waiting || conflictChange) {
    if (hadTimer) emit(entry, { type: 'turn', ...turnOf(entry.record.id) });
    enqueue(entry);
    return;
  }
  const at = Date.now() + MOCK_ANSWER_QUIET_MS;
  const timer = setTimeout(() => {
    const armed = answerTimers.get(entry.record.id);
    if (armed?.timer !== timer) return;
    answerTimers.delete(entry.record.id);
    emit(entry, { type: 'turn', ...turnOf(entry.record.id) });
    if (entry.record.status === 'planning') enqueue(entry);
  }, MOCK_ANSWER_QUIET_MS);
  timer.unref?.();
  answerTimers.set(entry.record.id, { timer, at });
  emit(entry, { type: 'turn', ...turnOf(entry.record.id) });
}

/** While a quiet window is armed, a card that stops waiting another way
 * (parked or withdrawn) with no card left waiting fires it now, as GC does. */
function wakeIfDeckDone(entry: MockPlan): void {
  if (!answerTimers.has(entry.record.id)) return;
  if (entry.questions.some((question) => question.status === 'open' && question.parkedAt === null)) return;
  clearAnswerTimer(entry.record.id);
  emit(entry, { type: 'turn', ...turnOf(entry.record.id) });
  if (entry.record.status === 'planning') enqueue(entry);
}


/** What her turn or the owner's retry still owes, as GC counts it
 * (`plannerOwedAnswers`): owner answers her last turn that ended well did
 * not read, conflict answers no version is drawn from, and the answers
 * that alone hold the newest draft's agreement, read or not (GC's
 * `answersOnlyMargoDraws`, #808 A6). Each card once. */
function owedAnswersOf(entry: MockPlan): readonly PlanQuestionJson[] {
  const unread = entry.questions.filter((question) => question.status === 'answered' && question.answeredBy === 'owner' && question.answer !== null
    && !conflictLeftAsIs(question.card, question.answer) && entry.dealt?.[question.key] !== JSON.stringify({ answer: question.answer, note: question.note })
    && !(question.card.board !== undefined && entry.approvedBoardAnswers?.[question.key] === question.answeredAt));
  const listed = new Set(unread.map((question) => question.key));
  const undrawn = pendingConflicts(entry).filter((question) => !listed.has(question.key));
  for (const question of undrawn) listed.add(question.key);
  const only = new Set(entry.record.status === 'planning' ? answersOnlyMargoDraws(agreeRead(entry)) : []);
  return [...unread, ...undrawn, ...entry.questions.filter((question) => only.has(question.key) && !listed.has(question.key))];
}

/** Game-dev mode for the mock (POST /__plan-game-dev): off, profiles on
 * every heist, or a legacy game Blueprint whose heists have no profile. */
let gameDevMode: 'off' | 'profiles' | 'missing' = 'off';
const MOCK_GAME_PROFILES: NonNullable<PlanBuildJson['profiles']> = [
  { profile: 'designer', runtime: 'claude-code', model: 'fable', thinkingLevel: 'default' },
  { profile: 'engineer', runtime: 'claude-code', model: 'opus', thinkingLevel: 'default' },
  { profile: 'quick', runtime: 'claude-code', model: 'sonnet', thinkingLevel: 'default' },
];
const buildStates = new Map<string, HeistState>();
/** When the build was all merged (`BuildSummary.doneAt`, owner 2026-12-20:
 * a done plan sinks to Settled, then Cold): the time the test made each
 * heist merged, or the time `/__plan-build-merged-at?at=&plan=` says a plan's
 * (or, with no plan, every plan's) last heist merged. */
const buildMergedAt = new Map<string, string>();
const planMergedAt = new Map<string, string>();
let refuseNext: string | null = null;
/** New-repository mode (POST /__plan-new-repo): a plan without a repository
 * starts with a set-up heist, and its approval creates one, a step each
 * `slowMs`; `fail` makes the next try fail at its step, `taken` names what
 * the host has already. `orgs` are the account's organisations (#805), none
 * by default, and `ownersNote` which of GC's notes says the list could not
 * be read whole (POST /__plan-new-repo-owners). Off, a plan without a
 * repository can't be built. */
let newRepo: {
  slowMs: number; fail: { step: PlanRepoStep; words: string } | null; readonly taken: Set<string>; readonly ciOff: boolean; noWorkflow: boolean;
  orgs: readonly string[]; ownersNote: MockOwnersNote | null;
} | null = null;
/** GC's marker for each name a press began for a plan (#805, A2): the
 * owner it was for, and whether the host was asked (`remote`: the
 * repository is on the host, and the owner pinned). Keyed by plan and name. */
const repoMarkers = new Map<string, { readonly owner: string; remote: boolean }>();
const markerKey = (planId: string, name: string): string => `${planId}\n${name}`;
/** Who merges the pull requests in the build's repository, as the test sets it. */
let buildMergedBy: 'owner' | 'gc' = 'owner';
/** The host reason a set-up CI job never started, as `/__plan-build-ci` sets it. */
let buildCiReason: 'billing' | 'minutes' | 'identity' | 'no-runner' | null = null;
/** Her next version is a draft of a change (POST /__plan-draft-next), not
 * agreed, as GC's planner writes one when the owner asks for a change to an
 * agreed plan: the standing band's "Margo is drafting version N". */
let draftNext = false;
/** The test's word for how a heist stands, over what the approvals say. */
const buildHandovers = new Map<string, PlanHandover>();
/** Heists the test says a newer version dropped, on every plan. */
const buildDropped: { readonly key: string; readonly title: string; readonly entryId: string; readonly started: boolean; readonly covers: readonly string[]; readonly moves?: readonly string[]; readonly sameWork?: readonly string[] }[] = [];
/** What the test says changed since the hand-over, by heist key. */
const buildChanges = new Map<string, readonly BuildHeistChange[]>();
/** Dropped heists the test has handed a take-out for, its state and version. */
const buildTakeOuts = new Set<string>();
const buildTakeOutStates = new Map<string, HeistState>();
const buildTakeOutRevisions = new Map<string, number>();
/** When set, the mock's build status is unreadable, as a reader failure is. */
let buildUnreadable: readonly string[] | null = null;
/** What the test says is too large, on every plan. */
const buildLimits: { readonly kind: PlanBuildLimitJson['kind']; readonly heists: readonly string[] }[] = [];
/** While set, Challenge's readers keep reading until it is released. */
let challengeHold: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
/** How the next Challenge's readers end: with their findings, at a usage
 * limit, or with nothing found. */
let nextEnd: 'found' | 'limit' | 'nothing' | 'fail' = 'found';
/** The next Challenge's readers find four things each, on every kind of part. */
let manyNext = false;
/** What the next Challenge's readers wait for before they read, if anything. */
let waitsNext: HelperWait | null = null;
/** While set, Research's run waits before it starts reading, until released. */
let researchWait: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
/** While set, Research's run reads its pages then waits until released. */
let researchHold: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
/** Whether the mock's runtime can search the web (Claude Code) or only read pages (Pi). */
let researchSearch = INITIAL_RESEARCH_SEARCH;
/** How the next Research ends. */
let nextResearchEnd: 'found' | 'nothing' | 'little' | 'limit' | 'fail' = 'found';
/** While set, a film keeps filming until it is released. */
let filmHold: { readonly promise: Promise<void>; readonly release: () => void } | null = null;
/** How the next film ends (a named failure, or done with pictures). */
type MockFilmEnd = 'done' | 'time' | 'size' | 'pages' | 'step' | 'tool';
let nextFilmEnd: MockFilmEnd = 'done';
/** Films whose Stop has answered and whose end waits a moment. */
const stoppingFilms = new Set<string>();
/** The next new plan gets a stakes card answered for everyone. */
let stakesNext = false;
/** Steps asked for while no held reader waited, and the one that waits. */
let stepsOwed = 0;
let stepWaiter: (() => void) | null = null;
/** In-process tests only: the next turn waits here, at its read or at its
 * write, until released. */
let pause: { readonly at: 'read' | 'write'; readonly reached: () => void; readonly promise: Promise<void> } | null = null;
/** Every pause not yet released: a reset lets its turn go. */
const pauseReleases = new Set<() => void>();
/** Bumped by a reset: a turn from before it never writes again. */
let generation = 0;
const openStreams = new Set<() => void>();

class Refusal extends Error {
  constructor(readonly status: number, readonly code: string, detail: string, readonly problems?: readonly unknown[]) {
    super(detail);
  }
}

function now(): string {
  return new Date().toISOString();
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(`${JSON.stringify(body)}\n`);
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let text = '';
    req.on('data', (chunk: Buffer) => {
      text += chunk.toString('utf-8');
    });
    req.on('end', () => {
      if (text === '') {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(text) as unknown;
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('not an object');
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Refusal(400, 'plan_invalid', 'request body must be a JSON object'));
      }
    });
    req.on('error', () => reject(new Refusal(400, 'plan_invalid', 'request body could not be read')));
  });
}

/** The picture route's raw body, up to 14 MiB (like PLAN_PICTURE_BODY_MAX_BYTES). */
function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let seen = 0;
    let refused = false;
    req.on('data', (chunk: Buffer) => {
      if (refused) return;
      seen += chunk.length;
      if (seen > 14 * 1024 * 1024) {
        refused = true;
        chunks.length = 0;
        reject(new Refusal(413, 'picture_too_large', 'the request is over 14680064 bytes: a picture or clip is at most 10000000 bytes'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { if (!refused) resolve(Buffer.concat(chunks)); });
    req.on('error', () => { if (!refused) reject(new Refusal(400, 'picture_invalid', 'the body could not be read')); });
  });
}

function plan(id: string): MockPlan {
  const found = plans.get(id);
  if (found === undefined) throw new Refusal(404, 'plan_not_found', `no plan "${id}"; GET /api/plans lists them`);
  return found;
}

function planning(entry: MockPlan): void {
  if (entry.record.status === 'archived') throw new Refusal(409, 'plan_archived', 'this plan is archived and takes no more changes');
}

function touch(entry: MockPlan): void {
  entry.record = { ...entry.record, updatedAt: now() };
}

/** Told of every change a plan's stream announces: the mock board pushes
 * a fresh snapshot then, as GC's board does on each bus event (the PLANS
 * band and FOR YOU follow the plans live). */
const planChangeListeners = new Set<() => void>();

export function onPlanChange(listener: () => void): () => void {
  planChangeListeners.add(listener);
  return () => planChangeListeners.delete(listener);
}

function emit(entry: MockPlan, event: PlanStreamEventJson): void {
  for (const send of entry.streams) send(event);
  if (event.type === 'plan') for (const listener of planChangeListeners) listener();
}

function turnOf(id: string): PlanTurnJson {
  const armed = answerTimers.get(id);
  const wake = armed === undefined ? {} : { answersWakeAt: new Date(armed.at).toISOString() };
  if (running === id) return { state: 'thinking', partial: plans.get(id)?.partial ?? '', ...wake };
  return { state: queue.includes(id) ? 'queued' : 'idle', partial: '', ...wake };
}

function owed(entry: MockPlan): readonly PlanMessageJson[] {
  return entry.messages.filter((message) => message.author === 'owner' && message.deliveredAt === null);
}

function text(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Refusal(400, 'plan_invalid', `${what} must be a non-blank string`);
  if (value.trim().length > max) throw new Refusal(400, 'plan_invalid', `${what} must be at most ${max} characters`);
  return value.trim();
}

function record(entry: MockPlan, author: PlanMessageJson['author'], body: string, questionKey: string | null, about: PlanMessageAboutJson | null = null): PlanMessageJson {
  messageSeq += 1;
  const message: PlanMessageJson = { id: messageSeq, planId: entry.record.id, author, questionKey, about, createdAt: now(), deliveredAt: null, body };
  entry.messages.push(message);
  return message;
}

/** Every answered card's answer and note, as GC compares them. */
function answersOf(entry: MockPlan): Record<string, string> {
  return Object.fromEntries(entry.questions
    .filter((question) => question.status === 'answered')
    .map((question) => [question.key, JSON.stringify({ answer: question.answer, note: question.note })]));
}

/** Push one entry onto a board's history, kept to the newest 20 (#745). */
function boardHistoryPush(entry: MockPlan, key: string, item: PlanBoardHistoryEntry): void {
  const list = entry.boards.get(key) ?? [];
  list.push(item);
  entry.boards.set(key, list.slice(-20));
}

/** The view's cards, each saying whether its answer changed since the
 * current revision was drawn, as GC decides it. */
function conflictLeftAsIs(card: PlanCardJson, answer: PlanAnswerJson | null): boolean {
  return card.kind === 'conflict' && answer !== null && answer.kind === 'option' && answer.optionId === 'leave';
}

function viewQuestions(entry: MockPlan): readonly PlanViewQuestionJson[] {
  const document = entry.blueprint?.format === 2;
  return entry.questions.map((question) => ({
    ...question,
    changedSinceBlueprint: document && question.status === 'answered' && !conflictLeftAsIs(question.card, question.answer) &&
      entry.knew[question.key] !== JSON.stringify({ answer: question.answer, note: question.note }),
  }));
}

/** Conflict cards the owner answered with a change whose answer the newest
 * Blueprint is not drawn from yet. */
function pendingConflicts(entry: MockPlan): readonly PlanQuestionJson[] {
  return viewQuestions(entry).filter((question) => question.card.kind === 'conflict' && question.status === 'answered'
    && question.answer !== null && !conflictLeftAsIs(question.card, question.answer) && question.changedSinceBlueprint);
}

/** The slice identity of a heist, as the real briefing's identity changes
 * when requirement, step or How it is built words change (a conflict answer
 * changes R3, so the raising heist reads changed/started, not handed-over). */
function mockSliceOf(doc: BlueprintDocument, heist: Heist): { requirements: { id: string; text: string }[]; steps: MockSliceStep[]; how: string | null } {
  const covers = new Set(heist.covers);
  return {
    requirements: heist.covers.flatMap((id) => {
      const requirement = doc.requirements.find((candidate) => candidate.id === id);
      return requirement === undefined ? [] : [{ id, text: requirement.text }];
    }),
    steps: (doc.flow?.steps ?? []).filter((step) => step.requirements.some((id) => covers.has(id))).map((step) => ({
      id: step.id, who: step.lane === null ? null : doc.flow?.lanes.find((lane) => lane.id === step.lane)?.name ?? step.lane, title: step.title, sub: step.sub ?? null, what: step.what ?? null,
      requirements: [...step.requirements], decidedBy: [...step.decidedBy], unsure: step.unsure ?? null,
    })),
    how: doc.sections.how,
  };
}

function mockHeistIdentity(doc: BlueprintDocument, heist: Heist): string {
  return JSON.stringify({ heist, ...mockSliceOf(doc, heist) });
}

/** The answered cards as a heist's briefing carries them (its decisions):
 * all answered cards for now; a changed answer shows as a change line. */
function mockAnswersOf(entry: MockPlan): readonly { readonly key: string; readonly question: string; readonly answer: string }[] {
  return entry.questions.flatMap((question) => (question.status === 'answered' && question.answer !== null
    ? [{ key: question.key, question: question.card.question, answer: describeCardAnswer(question.card, question.answer) }]
    : []));
}

/** The heists whose newest version is drawn from an answered conflict card
 * (the real `planConflictRaisers`): their held minion is amended in place. */
function mockRaisingKeys(entry: MockPlan, doc: BlueprintDocument): ReadonlySet<string> {
  const keys = new Set<string>();
  const decided = new Set((doc.flow?.steps ?? []).flatMap((step) => step.decidedBy));
  if (decided.size === 0) return keys;
  const answers = answersOf(entry);
  for (const question of entry.questions) {
    if (question.card.kind !== 'conflict' || question.status !== 'answered' || question.answer === null || conflictLeftAsIs(question.card, question.answer)) continue;
    if (!decided.has(question.key) || entry.knew[question.key] !== answers[question.key]) continue;
    const meta = entry.conflicts.get(question.key);
    if (meta !== undefined) keys.add(meta.heistKey);
  }
  return keys;
}

/** Whether approving `key`'s change amends its held minion in place, as the
 * hand-off decides it: a raising heist whose newest hand-over stands, and
 * whose newest started work is not merged (that change is a follow-up). */
function mockAmends(entry: MockPlan, doc: Doc, key: string, handover: PlanHandover, state: HeistState | undefined): boolean {
  if (handover !== 'started' && handover !== 'changed') return false;
  const work = state !== undefined && STARTED.has(state) ? state : entry.bases.get(key)?.state;
  return work !== undefined && STARTED.has(work) && work !== 'merged' && mockRaisingKeys(entry, doc).has(key);
}

const MOCK_CONFLICT_OPEN_MAX = 4;

function openMockConflicts(entry: MockPlan): number {
  return entry.questions.filter((question) => question.status === 'open' && question.card.kind === 'conflict').length;
}

/** Add a conflict card, or park it waiting behind the four open cards as
 * the real ledger does. */
function pushMockConflict(entry: MockPlan, key: string, card: PlanCardJson, meta: MockConflictMeta): 'carded' | 'waiting' {
  entry.conflicts.set(key, meta);
  const askedAt = now();
  if (openMockConflicts(entry) >= MOCK_CONFLICT_OPEN_MAX) {
    entry.waitingConflicts.push({ key, part: meta.part, label: meta.label, askedAt, card, meta });
    return 'waiting';
  }
  entry.questions.push({
    planId: entry.record.id, key, seq: entry.questions.length + 1, status: 'open', cardRevision: 1,
    answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null, askedAt, card,
  });
  return 'carded';
}

function promoteMockConflicts(entry: MockPlan): void {
  while (openMockConflicts(entry) < MOCK_CONFLICT_OPEN_MAX && entry.waitingConflicts.length > 0) {
    const next = entry.waitingConflicts.shift()!;
    entry.questions.push({
      planId: entry.record.id, key: next.key, seq: entry.questions.length + 1, status: 'open', cardRevision: 1,
      answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null, askedAt: next.askedAt, card: next.card,
    });
  }
}

function currentDocument(entry: MockPlan): BlueprintDocument | null {
  return entry.blueprint?.format === 2 ? entry.blueprint.document : null;
}

/** Her write, through the real parser: a mock document that breaks a rule
 * fails as loudly as GC would refuse it. A keep whose words changed lapses. */
function withMockGameProfiles(sent: unknown, game: boolean): unknown {
  if (!game || typeof sent !== 'object' || sent === null) return sent;
  const document = sent as Record<string, unknown>;
  const build = document['build'];
  if (typeof build !== 'object' || build === null || Array.isArray(build)) return sent;
  const heists = (build as { readonly heists?: unknown }).heists;
  if (!Array.isArray(heists)) return sent;
  const profiles = ['designer', 'engineer', 'quick'] as const;
  return {
    ...document,
    build: {
      ...(build as Record<string, unknown>),
      heists: heists.map((heist, index) => {
        if (typeof heist !== 'object' || heist === null || Array.isArray(heist)) return heist;
        const raw = heist as Record<string, unknown>;
        return raw['profile'] === undefined ? { ...raw, profile: profiles[index % profiles.length]! } : raw;
      }),
    },
  };
}

function writeBlueprint(entry: MockPlan, sent: unknown): void {
  let document: BlueprintDocument;
  try {
    // A plan marked a game gets profiles as the 'profiles' mode does.
    const game = gameDevMode === 'profiles' || entry.record.game === true;
    document = parseBlueprintDocument(withMockGameProfiles(sent, game), {
      previous: currentDocument(entry), cards: entry.questions,
      gameDev: game,
      setUpFirst: newRepo !== null && (entry.record.repo === null || (entry.repository?.created ?? null) !== null),
      pinPictures: (listed) => pinFigure(listed, entry.pictures.map((stored) => stored.picture)),
    });
  } catch (error) {
    if (error instanceof BlueprintDocumentError) throw new Error(`the mock planner wrote a document GC would refuse: ${error.message}`);
    throw error;
  }
  // What she knew when she wrote it: her turn's read (GC's planner read),
  // or the answers as they stand for a write outside her turn.
  entry.knew = entry.turnRead ?? answersOf(entry);
  if (JSON.stringify(currentDocument(entry)) === JSON.stringify(document)) return;
  const revision = (entry.blueprint?.revision ?? 0) + 1;
  entry.blueprint = { planId: entry.record.id, revision, createdAt: now(), format: 2, document };
  entry.revisions.push(entry.blueprint);
  entry.marks = entry.marks.filter((mark) => mark.kind !== 'kept' || document.assumptions.some((assumption) => assumption.key === mark.key && assumption.says === mark.text));
  entry.record = { ...entry.record, blueprintRevision: revision };
  touch(entry);
}

function firstQuestions(entry: MockPlan): void {
  // Asked one after the other, a millisecond apart: the list's longest wait
  // is the first card's.
  const at = Date.parse(now());
  const askedAt = (index: number): string => new Date(at + index).toISOString();
  const base = { planId: entry.record.id, status: 'open' as const, cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null };
  entry.questions.push(
    {
      ...base,
      key: 'data-storage',
      seq: entry.questions.length + 1,
      askedAt: askedAt(0),
      card: {
        kind: 'options',
        question: 'Where does the list live?',
        context: 'Both of you need the same list on two phones.',
        tag: 'hard to undo later',
        options: [
          { id: 'shared', label: 'A shared account', consequence: 'Both phones always agree. Needs a small server.' },
          { id: 'local', label: 'On each phone', consequence: 'No server. The list can be hours out of date.' },
        ],
        recommendedOption: 'shared',
        recommendation: 'A shared account: the only one that keeps both phones in step.',
        keep: null,
      },
    },
    {
      ...base,
      key: 'sign-in',
      seq: entry.questions.length + 2,
      askedAt: askedAt(1),
      card: {
        kind: 'keep',
        question: 'How do you two sign in?',
        context: 'Nobody wants another password.',
        tag: null,
        options: [],
        recommendedOption: null,
        recommendation: 'An emailed link: nothing to remember.',
        keep: 'Sign in with a link sent by email',
      },
    },
  );
  if (stakesNext) {
    stakesNext = false;
    entry.questions.push({
      ...base, key: PLAN_STAKES_KEY, seq: entry.questions.length + 1, askedAt: askedAt(2),
      status: 'answered', answer: { kind: 'option', optionId: 'launch' }, answeredBy: 'owner', answeredAt: askedAt(3),
      card: {
        kind: 'options', question: 'Who is it for, in the end?', context: 'It sets how hard the plan is pushed on the details.', tag: null,
        options: [
          { id: 'hobby', label: 'Just us', consequence: 'A short plan.' },
          { id: 'internal', label: 'Our team', consequence: 'Enough to maintain.' },
          { id: 'launch', label: 'Everyone', consequence: 'Full requirements.' },
        ],
        recommendedOption: 'hobby', recommendation: 'Just us: it is a household app.', keep: null,
      },
    });
  }
  touch(entry);
}

function words(reply: string): string[] {
  return reply.match(/\S+\s*/g) ?? [reply];
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function say(entry: MockPlan, mine: number, reply: string): Promise<void> {
  for (const word of words(reply)) {
    if (mine !== generation) return;
    entry.partial += word;
    emit(entry, { type: 'delta', text: word });
    await wait(DELTA_MS);
  }
}

/** Waits at `at` when an in-process test paused the turn there. */
async function pauseAt(at: 'read' | 'write'): Promise<void> {
  const paused = pause;
  if (paused?.at !== at) return;
  pause = null;
  paused.reached();
  await paused.promise;
}

/** One turn; true when a message sent while she replied is still owed. */
async function runTurn(id: string, mine: number): Promise<boolean> {
  const entry = plans.get(id);
  if (entry === undefined) return false;
  try {
    return await serveTurn(entry, mine);
  } finally {
    // Her turn is over, well or not: a write after it is outside any turn.
    entry.turnRead = null;
  }
}

/** The Blueprint with the owner's conflict answers drawn in: the part's
 * words changed and the card's key in the decidedBy of the steps it decides. */
function applyConflictAnswers(entry: MockPlan, current: BlueprintDocument, conflicts: readonly PlanQuestionJson[]): BlueprintDocument {
  type Draw = {
    requirements: { id: string; text: string }[];
    flow: { steps: { id: string; kind: string; requirements: string[]; decidedBy: string[]; what?: string; unsure: string | null }[] } | null;
  };
  const doc = JSON.parse(JSON.stringify(current)) as unknown as Draw;
  for (const question of conflicts) {
    const answer = question.answer;
    if (answer === null) continue;
    const said = answer.kind === 'change' ? answer.text : answer.kind === 'option' ? question.card.options.find((option) => option.id === answer.optionId)?.label ?? '' : '';
    const part = question.card.conflict?.part ?? entry.conflicts.get(question.key)?.part ?? '';
    const reqId = part.startsWith('requirement-') ? part.slice('requirement-'.length) : null;
    const stepId = part.startsWith('step-') ? part.slice('step-'.length) : null;
    if (reqId !== null && said !== '') {
      const requirement = doc.requirements.find((candidate) => candidate.id === reqId);
      if (requirement !== undefined) requirement.text = said;
    }
    if (doc.flow !== null) {
      let named = false;
      for (const step of doc.flow.steps) {
        if (stepId !== null && step.id === stepId && said !== '') step.what = said;
        const decides = (reqId !== null && step.requirements.includes(reqId)) || (stepId !== null && step.id === stepId);
        if (decides) {
          named = true;
          if (!step.decidedBy.includes(question.key)) step.decidedBy = [...step.decidedBy, question.key];
        }
      }
      if (!named) {
        const step = doc.flow.steps.find((candidate) => candidate.kind === 'step') ?? doc.flow.steps[0];
        if (step !== undefined && !step.decidedBy.includes(question.key)) step.decidedBy = [...step.decidedBy, question.key];
      }
    }
  }
  return doc as unknown as BlueprintDocument;
}

async function serveTurn(entry: MockPlan, mine: number): Promise<boolean> {
  entry.partial = '';
  // Her turn reads every answer given so far: a quiet window armed for them
  // ends as it begins (GC spends their wake claims with the turn's read).
  clearAnswerTimer(entry.record.id);
  emit(entry, { type: 'turn', state: 'thinking', partial: '' });
  await say(entry, mine, 'Reading the plan first. ');
  if (mine !== generation) return false;
  entry.partial = '';
  emit(entry, { type: 'tool', name: 'Bash' });
  await wait(DELTA_MS * 3);
  await pauseAt('read');
  if (mine !== generation) return false;
  // Her read of the plan: what she draws from (GC's `?for=planner`).
  entry.turnRead = answersOf(entry);
  await pauseAt('write');
  if (mine !== generation) return false;
  if (failNext) {
    // She stops before she writes anything: GC records why, the message stays owed.
    failNext = false;
    const messages = owed(entry).length;
    const answers = owedAnswersOf(entry).length;
    const kept = messages === 0 && answers > 0
      ? (answers === 1 ? 'Your answer is kept' : 'Your answers are kept')
      : messages > 0 && answers > 0 ? 'Your message and your answers are kept' : 'Your message is kept';
    record(entry, 'notice', `Margo stopped before she finished (the mock was told to fail this turn). ${kept}: ask her again.`, null);
    touch(entry);
    entry.partial = '';
    emit(entry, { type: 'plan' });
    return false;
  }
  const heard = owed(entry);
  const last = heard.at(-1);
  const first = entry.blueprint === null;
  // Whether this turn writes the Blueprint: her first always does.
  const writes = first || !writeNothing;
  const conflicts = first ? [] : pendingConflicts(entry);
  const answerNews = first ? [] : viewQuestions(entry).filter((question) => question.status === 'answered' && question.answer !== null && question.changedSinceBlueprint);
  // Agreed only when no card waits and the owner says they agree, as she
  // asks them to before she calls it settled.
  const agrees = !first && !entry.questions.some((question) => question.status === 'open') && heard.some((message) => /\bagree/iu.test(message.body));
  const reply = !writes
    ? 'I have read the plan as it stands.'
    : first
    ? 'Got it. Before I draft more: who uses it first, and what goes wrong for them today? I have started the Blueprint and put two questions in your deck.'
    : conflicts.length > 0
      ? `The owner's answer to the conflict is in the Blueprint (version ${(entry.blueprint?.revision ?? 0) + 1}).`
      : agrees
        ? `Agreed, then: the Blueprint is settled (version ${(entry.blueprint?.revision ?? 0) + 1}), with its build plan.`
        : heard.length === 0 && answerNews.length > 0
          ? `Noted your ${answerNews.length === 1 ? 'answer' : 'answers'}: ${answerNews.map((question) => `“${question.card.question}” — ${describeCardAnswer(question.card, question.answer!)}`).join('; ')}. The Blueprint is drawn from ${answerNews.length === 1 ? 'it' : 'them'}.`
          : `Noted. I have added that to the Blueprint (version ${(entry.blueprint?.revision ?? 0) + 1}).`;
  // She writes through her routes while she is still thinking, as the real
  // planner does: the page hears `plan` mid-turn. The cards first: a dashed
  // step names the card it waits on.
  const current = currentDocument(entry);
  if (first) {
    firstQuestions(entry);
    // The cards she just asked (including a stakes card already answered) are
    // what this turn read; the first write knows them and wakes no follow-up.
    entry.turnRead = answersOf(entry);
    const opening = tallFlow ? { ...pantryPalDocument(last?.body ?? null), flow: pantryPalFamilyFlow() } : pantryPalDocument(last?.body ?? null);
    writeBlueprint(entry, todayShape === 'none' ? opening : { ...opening, sections: { ...(opening['sections'] as Record<string, unknown>), today: TODAY_TEXT[todayShape] } });
  } else if (current !== null && writes) {
    const notes = heard.map((message) => message.body.replaceAll('\n', ' ')).join(' / ');
    // An assumption the owner asked to change takes their words, as she
    // would reword it: a keep on its old words lapses.
    const reworded = new Map(heard.flatMap((message) => (message.about?.kind === 'assumption' && message.about.intent === 'change'
      ? [[message.about.key, message.body.split('\n')[0]!.slice(0, 300)] as const]
      : [])));
    // A dashed step names only a card that waits, as GC holds her to: one
    // whose card is answered by now is drawn as decided by it. An answer
    // given after her read is not one she drew from, so its step still
    // reads "You changed this since".
    const answered = answersOf(entry);
    const drawn = conflicts.length > 0 ? applyConflictAnswers(entry, current, conflicts) : current;
    const decided = {...answered};
    writeBlueprint(entry, {
      ...drawn,
      shape: agrees ? 'agreed' : draftNext ? 'drafting' : drawn.shape,
      // Her build plan, drafted from her second turn on (roles/margo.md,
      // "The build plan").
      build: drawn.build ?? (newRepo !== null && repoOf(entry) === null ? PANTRY_NEW_REPO_BUILD
        : buildSize === 1 ? (buildRequirements === 7 ? { heists: [{ ...(PANTRY_ONE_HEIST_BUILD['heists'] as readonly Record<string, unknown>[])[0]!, covers: ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7'] }] } : PANTRY_ONE_HEIST_BUILD)
        : buildSize === 30 ? pantryWideBuild() : PANTRY_BUILD),
      requirements: drawn.build === null && buildSize === 1 && buildRequirements === 7
        ? [...drawn.requirements, ...MORE_REQUIREMENTS.filter((more) => !drawn.requirements.some((known) => known.id === more.id))]
        : drawn.requirements,
      sections: {
        ...(heard.length === 0 ? drawn.sections : conflicts.length > 0 ? drawn.sections : { ...drawn.sections, what: `${drawn.sections.what}\n\n**Notes from you:** ${notes}` }),
        ...(todayShape === 'none' ? {} : { today: TODAY_TEXT[todayShape] }),
      },
      assumptions: drawn.assumptions.map((assumption) => ({ ...assumption, says: reworded.get(assumption.key) ?? assumption.says })),
      flow: drawn.flow === null ? null : {
        ...drawn.flow,
        steps: drawn.flow.steps.map((step) => (step.unsure !== null && step.unsure in {...decided, ...answersOf(entry)}
          ? { ...step, unsure: null, decidedBy: [...step.decidedBy, step.unsure] }
          : step)),
      },
    });
  }
  if (!first && writes) closeNotes(entry);
  if (!first && writes) draftNext = false;
  emit(entry, { type: 'plan' });
  await say(entry, mine, reply);
  const held = hold;
  if (held !== null) {
    await held.promise;
    if (hold === held) hold = null;
  }
  if (mine !== generation) return false;
  const about = heard.length > 0 && heard.every((message) => message.questionKey === heard[0]!.questionKey) ? heard[0]!.questionKey : null;
  const delivered = now();
  entry.messages = entry.messages.map((message) => (heard.includes(message) ? { ...message, deliveredAt: delivered } : message));
  record(entry, 'planner', reply, about);
  touch(entry);
  entry.partial = '';
  emit(entry, { type: 'plan' });
  // The turn ended well: what it read is what she dealt with (GC's planner_dealt).
  entry.dealt = entry.turnRead;
  // A turn follows by itself for a message, a conflict answer no version is
  // drawn from, or answers she has not read, unless a quiet window is armed
  // for them (cards still wait): the window wakes her once for the deck.
  const unreadAnswers = owedAnswersOf(entry).length > pendingConflicts(entry).length;
  return owed(entry).length > 0 || pendingConflicts(entry).length > 0 || (unreadAnswers && !answerTimers.has(entry.record.id));
}

async function drain(): Promise<void> {
  if (running !== null) return;
  const mine = generation;
  for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
    running = next;
    let more = false;
    try {
      more = await runTurn(next, mine);
    } finally {
      if (mine === generation) {
        running = null;
        const entry = plans.get(next);
        if (entry !== undefined) emit(entry, { type: 'turn', state: 'idle', partial: '' });
      }
    }
    if (mine !== generation) return;
    // A message sent while she replied: she answers it in a turn of its
    // own, as the real planner's follow-up turn does (src/plans/planner.ts),
    // up to two such turns; then GC's notice, and the page's retry row.
    if (more && !queue.includes(next)) {
      const count = (followUps.get(next) ?? 0) + 1;
      followUps.set(next, count);
      const entry = plans.get(next);
      if (count <= MOCK_FOLLOW_UP_TURNS) queue.push(next);
      else if (entry !== undefined) {
        record(entry, 'notice', followUpLimitWords(entry), null);
        touch(entry);
        emit(entry, { type: 'plan' });
      }
    }
  }
}

/** GC's notice at the follow-up limit (`followUpLimitWords` in
 * src/plans/planner.ts), naming answers when no message waits. */
function followUpLimitWords(entry: MockPlan): string {
  const messages = owed(entry).length;
  const answers = owedAnswersOf(entry).length;
  if (messages === 0 && answers > 0) return `${answers === 1 ? 'Margo has not drawn your latest answer' : `Margo has not drawn your latest ${answers} answers`} into the plan yet. Try again when you are ready.`;
  if (messages > 0 && answers > 0) return 'Margo has not answered your latest messages or drawn your latest answers into the plan yet. Try again when you are ready.';
  return 'Margo has not answered your latest messages yet. Try again when you are ready.';
}

function enqueue(entry: MockPlan): void {
  // The owner said or did something: the limit on turns that follow by
  // themselves starts again, as GC's does.
  followUps.delete(entry.record.id);
  if (running === entry.record.id || queue.includes(entry.record.id)) return;
  queue.push(entry.record.id);
  if (running !== null) emit(entry, { type: 'turn', ...turnOf(entry.record.id) });
  void drain();
}

function stream(req: IncomingMessage, res: ServerResponse, entry: MockPlan): void {
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  const send = (event: PlanStreamEventJson): void => {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  };
  send({ type: 'turn', ...turnOf(entry.record.id) });
  entry.streams.add(send);
  const ping = setInterval(() => res.write(': keep-alive\n\n'), PING_MS);
  const end = (): void => {
    if (!openStreams.delete(end)) return;
    clearInterval(ping);
    entry.streams.delete(send);
    res.end();
  };
  openStreams.add(end);
  res.on('close', end);
  req.resume();
}

function answerOf(question: PlanQuestionJson, value: unknown): PlanAnswerJson {
  if (typeof value !== 'object' || value === null) throw new Refusal(400, 'plan_invalid', 'answer must be an object');
  const raw = value as Record<string, unknown>;
  const { kind } = question.card;
  switch (raw['kind']) {
    case 'your-call':
      if (question.card.kind === 'conflict' && question.card.recommendedOption === null) break;
      return { kind: 'your-call' };
    case 'option':
      if ((kind === 'options' || kind === 'conflict') && question.card.options.some((option) => option.id === raw['optionId'])) return { kind: 'option', optionId: String(raw['optionId']) };
      break;
    case 'keep':
      if (kind === 'keep') return { kind: 'keep' };
      break;
    case 'change':
      if (kind === 'keep' || kind === 'conflict') return { kind: 'change', text: text(raw['text'], 'change text', 2_000) };
      break;
    case 'text':
      if (kind === 'open') return { kind: 'text', text: text(raw['text'], 'answer text', 2_000) };
      break;
  }
  throw new Refusal(400, 'plan_invalid', `that answer does not fit a ${kind} card`);
}

/** She closes every note sent to her, in the version she just wrote: one
 * on What this is (which her later turns rewrite) as changed there, any
 * other as a reply that changed nothing, which the page never shows as done. */
function closeNotes(entry: MockPlan): void {
  const revision = entry.blueprint?.revision ?? 0;
  const at = now();
  entry.notes = entry.notes.map((note): PlanNote => {
    if (note.status !== 'sent') return note;
    if (note.on.part === 'section' && note.on.key === 'what') {
      return { ...note, status: 'done', closing: { how: 'version', key: null, revision, reply: 'I put your note into What this is.', at } };
    }
    if (note.on.part === 'picture') {
      return { ...note, status: 'replied', closing: { how: 'reply', key: null, revision, reply: 'I read your reaction to the picture and answered in the conversation.', at } };
    }
    return { ...note, status: 'replied', closing: { how: 'reply', key: null, revision, reply: 'I read it and kept this as it is for now: my reply says why.', at } };
  });
}

/** What each reader finds in Pantry Pal's Blueprint, the same every run:
 * what a good reader could find in it, never what the plan already answers
 * (the newest change wins a clash, and a few typed letters add what has no
 * barcode). */
const MOCK_FINDINGS: Readonly<Record<ChallengeReader, readonly FindingDraft[]>> = {
  skeptic: [
    { weight: 'sink', says: 'When two changes clash the newest wins, but newest by when it was made or when it arrives? A phone with no signal all afternoon can catch up and tick off the oat milk your partner added again since.', on: { part: 'requirement', key: 'R4', quote: 'catches up later', occurrence: 1 } },
    { weight: 'look', says: 'Nobody counts what they did not buy, so a month with no doubles is hard to tell.', on: { part: 'section', key: 'done', quote: 'Nobody buys a double for a month.', occurrence: 1 } },
    { weight: 'look', says: 'It names a small server but not who looks after it or keeps a copy of the list: lose the server and the household loses its list.', on: { part: 'section', key: 'how', quote: null, occurrence: null } },
  ],
  newcomer: [
    { weight: 'look', says: 'Nothing says how a new version of the app reaches both phones, or what happens to a list an older version saved.', on: { part: 'section', key: 'how', quote: 'A web app you add to the home screen', occurrence: 1 } },
  ],
  audience: [
    { weight: 'look', says: "Adding ten things after a look in the cupboard buzzes your partner's phone ten times.", on: { part: 'assumption', key: 'quiet-buzz', quote: 'buzzes quietly when you add something', occurrence: 1 } },
  ],
};

/** What each reader finds when asked for many: four each, on every kind of
 * part, one of them as long as a finding may be. Parts the version does not
 * have (the build plan before it is written) are left out. */
const MANY_FINDINGS: Readonly<Record<ChallengeReader, readonly FindingDraft[]>> = {
  skeptic: [
    { weight: 'sink', says: 'A minute is long in a shop: both of you can buy the same thing inside it.', on: { part: 'requirement', key: 'R2', quote: 'within a minute', occurrence: 1 } },
    { weight: 'look', says: 'Trying every few seconds with no signal drains the battery over a long shop.', on: { part: 'assumption', key: 'retry-often', quote: 'every few seconds', occurrence: 1 } },
    { weight: 'look', says: 'Recipes are out of scope, yet an idea for later is recipes: say which it is.', on: { part: 'idea', key: 'recipes', quote: null, occurrence: null } },
    { weight: 'sink', says: 'When the signal comes back after a long time in a shop with no signal, the phone sends every tick it kept, and the other phone may have changed the same things meanwhile: one of you added oat milk again at home while the other ticked it off in the shop. The plan says the newest change wins, but the newest by whose clock? Two phones keep their own time, and a phone that was offline for an hour may hold a tick older than the add, so the add wins and the oat milk stays on the list though it was bought.', on: { part: 'assumption', key: 'newest-wins', quote: 'the newest one wins', occurrence: 1 } },
  ],
  newcomer: [
    { weight: 'look', says: 'The order of the heists never says what can ship on its own if time runs out.', on: { part: 'build', key: 'build', quote: null, occurrence: null } },
    { weight: 'look', says: 'Out of scope names prices, but nothing says whether a price on a scanned packet is shown or hidden.', on: { part: 'section', key: 'scope', quote: 'prices, recipes and meal plans', occurrence: 1 } },
    { weight: 'look', says: 'Who keeps the small server going, and who pays for it after the first year?', on: { part: 'section', key: 'how', quote: 'a small server', occurrence: 1 } },
    { weight: 'look', says: 'A household of two is assumed, but a flatshare of four is the same kitchen.', on: { part: 'assumption', key: 'household', quote: null, occurrence: null } },
  ],
  audience: [
    { weight: 'sink', says: 'If my partner has an old phone, does it still open the list?', on: { part: 'requirement', key: 'R1', quote: null, occurrence: null } },
    { weight: 'look', says: 'I would want to see who added what, so I can ask them.', on: { part: 'section', key: 'what', quote: 'so nobody buys a double', occurrence: 1 } },
    { weight: 'sink', says: 'Most fresh food has no barcode: scanning helps only with packets.', on: { part: 'heist', key: 'barcode-scanning', quote: null, occurrence: null } },
    { weight: 'look', says: 'A reminder that buzzes at night would annoy me.', on: { part: 'idea', key: 'expiry-reminders', quote: 'goes off', occurrence: 1 } },
  ],
};

/** A reader of a run moves on: from waiting to reading, or to its end. */
function setReader(entry: MockPlan, runId: string, reader: ChallengeReader, from: readonly string[], next: Omit<PlanHelperRun['readers'][number], 'reader'>, found: readonly FindingDraft[] = []): void {
  entry.helpers = entry.helpers.map((run) => {
    const was = run.readers.find((candidate) => candidate.reader === reader);
    if (run.id !== runId || was === undefined || !from.includes(was.state)) return run;
    const readers = run.readers.map((candidate) => (candidate.reader === reader ? { reader, ...next } : candidate));
    let given = entry.helpers.reduce((total, candidate) => total + candidate.findings.length, 0);
    const findings = found.map((finding) => ({ id: `F${(given += 1)}`, reader, ...finding, sorted: null }));
    return { ...run, readers, findings: [...run.findings, ...findings], running: readers.some((candidate) => candidate.endedAt === null) };
  });
}

/** A reader's findings on the version it read: words that version no
 * longer has there go on their part as a whole. */
function foundIn(entry: MockPlan, reader: ChallengeReader, many: boolean): readonly FindingDraft[] {
  const doc = currentDocument(entry);
  return (many ? MANY_FINDINGS : MOCK_FINDINGS)[reader].flatMap((finding) => {
    const shown = doc === null ? undefined : notePartText(doc, finding.on.part, finding.on.key);
    if (shown === undefined || shown === null) return [];
    const quote = finding.on.quote;
    return [quote === null || quoteStarts(shown, quote).length > 0 ? finding : { ...finding, on: { ...finding.on, quote: null, occurrence: null } }];
  });
}

/** One reader's time to read: `ms`, or, while the readers are held,
 * until a step ends this one or the hold is released. */
async function readerTurn(ms: number): Promise<void> {
  const held = challengeHold;
  if (held === null) {
    await wait(ms);
    return;
  }
  if (stepsOwed > 0) {
    stepsOwed -= 1;
    return;
  }
  await new Promise<void>((resolve) => {
    stepWaiter = resolve;
    void held.promise.then(resolve);
  });
  stepWaiter = null;
}

function stillReading(entry: MockPlan, runId: string): boolean {
  return entry.helpers.some((run) => run.id === runId && run.running);
}

/** The readers of a run read, then end one after the other, as GC's do:
 * with their findings, at a usage limit, or the last one failing. */
async function readRun(entry: MockPlan, runId: string, readers: readonly ChallengeReader[], end: typeof nextEnd, many: boolean, waits: HelperWait | null): Promise<void> {
  const mine = generation;
  if (waits !== null) {
    await wait(DELTA_MS);
    if (mine !== generation) return;
    for (const reader of readers) setReader(entry, runId, reader, ['waiting'], { state: 'waiting', waits, detail: null, endedAt: null });
    emit(entry, { type: 'plan' });
    // Held: they wait until the hold is released.
    await readerTurn(DELTA_MS * 6);
    if (mine !== generation) return;
  }
  await wait(DELTA_MS * 3);
  if (mine !== generation) return;
  for (const reader of readers) setReader(entry, runId, reader, ['waiting'], { state: 'reading', waits: null, detail: null, endedAt: null });
  emit(entry, { type: 'plan' });
  for (const [index, reader] of readers.entries()) {
    await readerTurn(index === 0 ? CHALLENGE_MS : CHALLENGE_GAP_MS);
    if (mine !== generation || !stillReading(entry, runId)) return;
    const from = ['waiting', 'reading'];
    if (end === 'limit') setReader(entry, runId, reader, from, { state: 'limit', waits: null, detail: 'the limit resets in about two hours', endedAt: now() });
    // GC records a failed session's own first words; the page says what to do.
    else if (end === 'fail' && index === readers.length - 1) setReader(entry, runId, reader, from, { state: 'failed', waits: null, detail: 'Error: socket hang up', endedAt: now() });
    else setReader(entry, runId, reader, from, { state: 'done', waits: null, detail: null, endedAt: now() }, end === 'nothing' ? [] : foundIn(entry, reader, many));
    touch(entry);
    emit(entry, { type: 'plan' });
  }
}

/** GC's Stop: it answers at once, and each reader ends once its session
 * has closed. */
async function stopRun(entry: MockPlan, runId: string): Promise<void> {
  const mine = generation;
  await wait(CHALLENGE_STOP_MS);
  const run = entry.helpers.find((candidate) => candidate.id === runId);
  for (const reader of run?.readers ?? []) {
    if (mine !== generation) return;
    setReader(entry, runId, reader.reader, ['waiting', 'reading'], { state: 'stopped', waits: null, detail: null, endedAt: now() });
    touch(entry);
    emit(entry, { type: 'plan' });
    await wait(DELTA_MS * 2);
  }
}

/** GC's room for one more note (src/ledger/api.ts, `roomForANote`): the
 * plan's open notes first, then the tray, in GC's words. */
function roomForANote(entry: MockPlan): void {
  const open = entry.notes.filter((note) => note.status === 'draft' || note.status === 'sent').length;
  if (open >= PLAN_NOTES_OPEN_MAX) {
    throw new Refusal(409, 'notes_full', `plan "${entry.record.id}" has ${open} open notes, as many as a plan holds at once: there is room again once Margo closes some`);
  }
  const tray = entry.notes.filter((note) => note.status === 'draft').length;
  if (tray >= PLAN_NOTES_TRAY_MAX) throw new Refusal(409, 'notes_full', `${tray} notes wait in the tray, as many as it holds: send them to Margo first`);
}



/** Challenge's routes, as GC's: start, stop, and sort a finding. */
function challenge(entry: MockPlan, res: ServerResponse, part: string, key: string | undefined, action: string | undefined, body: Record<string, unknown>): void {
  planning(entry);
  if (part === 'challenge' && key === undefined) {
    const latest = entry.blueprint;
    if (latest === null || latest.format !== 2) throw new Refusal(400, 'plan_invalid', 'this plan has no Blueprint yet: Challenge reads one');
    const busy = entry.helpers.find((run) => run.running);
    if (busy !== undefined) throw new Refusal(409, 'helper_busy', `Challenge ${busy.id} is still reading version ${busy.revision}: stop it, or wait for its findings`);
    const stakes = entry.questions.find((question) => question.key === PLAN_STAKES_KEY);
    const readers = challengeReaders(stakes?.status === 'answered' && stakes.answer?.kind === 'option' ? stakes.answer.optionId : null);
    const run: PlanHelperRun = {
      id: `H${entry.helpers.length + 1}`, kind: 'challenge', revision: latest.revision, startedAt: now(),
      readers: readers.map((reader) => ({ reader, state: 'waiting', waits: null, detail: null, endedAt: null })), findings: [], running: true,
    };
    entry.helpers = [...entry.helpers, run];
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 202, { run });
    void readRun(entry, run.id, readers, nextEnd, manyNext, waitsNext);
    nextEnd = 'found';
    manyNext = false;
    waitsNext = null;
    return;
  }
  if (part === 'helpers' && key !== undefined && action === 'stop') {
    const run = entry.helpers.find((candidate) => candidate.id === key);
    if (run === undefined) throw new Refusal(404, 'helper_not_found', `this plan has no helper run "${key}"`);
    if (!run.running) throw new Refusal(409, 'helper_ended', `Challenge ${run.id} has ended: what its readers found is kept`);
    json(res, 200, { run });
    void stopRun(entry, run.id);
    return;
  }
  if (part === 'findings' && key !== undefined && action === 'sort') {
    const how = body['how'];
    if (how !== 'note' && how !== 'dropped') throw new Refusal(400, 'plan_invalid', 'how must be "note" or "dropped"');
    const run = entry.helpers.find((candidate) => candidate.findings.some((finding) => finding.id === key));
    const finding = run?.findings.find((candidate) => candidate.id === key);
    if (run === undefined || finding === undefined) throw new Refusal(404, 'finding_not_found', `this plan has no finding "${key}"`);
    if (finding.sorted !== null) throw new Refusal(409, 'finding_sorted', `finding ${finding.id} is sorted already`);
    let note: PlanNote | null = null;
    if (how === 'note') {
      const latest = entry.blueprint;
      const where = notePartName(finding.on.part, finding.on.key);
      const shown = latest?.format === 2 ? notePartText(latest.document, finding.on.part, finding.on.key) : undefined;
      if (latest === null || shown === undefined || shown === null) {
        throw new Refusal(409, 'finding_part_gone', `version ${latest?.revision ?? 0} of the Blueprint no longer has ${where}: say it in the conversation, or call it not a problem`);
      }
      roomForANote(entry);
      const times = finding.on.quote === null ? 0 : quoteStarts(shown, finding.on.quote).length;
      entry.notesAdded += 1;
      note = {
        id: `N${entry.notesAdded}`, from: 'challenge', finding: { run: run.id, id: finding.id, reader: finding.reader }, research: null, text: finding.says,
        on: times === 0
          ? { part: finding.on.part, key: finding.on.key, quote: null, occurrence: null, revision: latest.revision }
          : { ...finding.on, occurrence: Math.min(finding.on.occurrence ?? 1, times), revision: latest.revision },
        status: 'draft', addedAt: now(), sent: null, closing: null, earlier: [],
      };
      entry.notes = [...entry.notes, note];
    }
    const sorted = { how, note: note?.id ?? null, at: now() } as const;
    entry.helpers = entry.helpers.map((candidate) => (candidate === run
      ? { ...candidate, findings: candidate.findings.map((one) => (one.id === finding.id ? { ...one, sorted } : one)) }
      : candidate));
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { run: entry.helpers.find((candidate) => candidate.id === run.id), note });
    return;
  }
  throw new Refusal(404, 'not_found', `no Challenge route "${part}"`);
}

/** The resolve body, as GC checks it. */
function parseMockResolve(body: Record<string, unknown>): { readonly how: PlanNoteClosingKind; readonly key: string | null; readonly reply: string } {
  const unknown = Object.keys(body).find((field) => !['how', 'key', 'reply'].includes(field));
  if (unknown !== undefined) throw new Refusal(400, 'plan_invalid', `resolve has an unknown field "${unknown}" (allowed: how, key, reply)`);
  const how = body['how'];
  if (typeof how !== 'string' || !(PLAN_NOTE_CLOSINGS as readonly string[]).includes(how)) {
    throw new Refusal(400, 'plan_invalid', `resolve how must be one of ${PLAN_NOTE_CLOSINGS.join(', ')}`);
  }
  const rawReply = body['reply'];
  if (typeof rawReply !== 'string' || rawReply.trim() === '') throw new Refusal(400, 'plan_invalid', 'resolve reply must be a non-blank string');
  const reply = rawReply.trim();
  if (reply.includes('\n') || reply.includes('\r')) throw new Refusal(400, 'plan_invalid', 'resolve reply must be a single line');
  if ([...reply].length > 500) throw new Refusal(400, 'plan_invalid', 'resolve reply must be at most 500 characters');
  if (hasRefusedReasonChars(reply)) throw new Refusal(400, 'plan_invalid', 'resolve reply must not contain control or text-direction characters');
  const named = how === 'card' || how === 'assumption' || how === 'idea';
  const key = body['key'];
  if (!named) {
    if (key !== undefined && key !== null) throw new Refusal(400, 'plan_invalid', `resolve key names a card, an assumption or an idea; "${how}" takes none`);
    return { how: how as PlanNoteClosingKind, key: null, reply };
  }
  if (typeof key !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/u.test(key)) throw new Refusal(400, 'plan_invalid', `resolve key must be the key of the ${how} that closes the note`);
  return { how: how as PlanNoteClosingKind, key, reply };
}

const MOCK_RESEARCH_PAGES: readonly ResearchSource[] = [
  { url: 'https://www.pantryapps.example/shared-list-pricing', site: 'pantryapps.example', title: 'Shared list pricing' },
  { url: 'https://reviews.example/best-shared-lists', site: 'reviews.example', title: 'Best shared lists' },
];

const MOCK_RESEARCH_RESULT: ResearchResult = {
  found: 'enough',
  answer: 'A shared list for two phones is usually free; paid plans cost a few dollars a month and sync within seconds.',
  facts: [
    { says: 'A shared list for two phones is free on most apps; paid plans cost a few dollars a month.', quote: 'free for a household of two', source: MOCK_RESEARCH_PAGES[0]! },
    { says: 'Most apps sync a change within seconds, not a minute.', quote: 'syncs within a few seconds', source: MOCK_RESEARCH_PAGES[1]! },
  ],
  options: [
    { label: 'Keep one shared list, free', why: 'Matches what most apps offer a household.' },
    { label: 'Use a paid plan', why: 'Costs a few dollars a month for faster sync and more lists.' },
  ],
  shotList: {
    url: MOCK_RESEARCH_PAGES[0]!.url,
    steps: [
      { action: 'open' },
      { action: 'scroll', direction: 'down', pixels: 600 },
      { action: 'press', name: 'Shared list pricing' },
    ],
  },
};

function stillResearching(entry: MockPlan, runId: string): boolean {
  return entry.research.some((run) => run.id === runId && run.running);
}

function updateResearchRun(entry: MockPlan, runId: string, change: (run: PlanResearchRun) => PlanResearchRun): PlanResearchRun | null {
  let next: PlanResearchRun | null = null;
  entry.research = entry.research.map((run) => {
    if (run.id !== runId) return run;
    next = change(run);
    return next;
  });
  return next;
}

/** One Research reads its pages, then ends: with what it found, nothing,
 * too little, a usage limit or a failure. Held, it waits after its pages
 * until released. */
async function readResearchRun(entry: MockPlan, runId: string, end: typeof nextResearchEnd): Promise<void> {
  const mine = generation;
  await wait(DELTA_MS * 3);
  if (mine !== generation || !stillResearching(entry, runId)) return;
  if (researchWait !== null) await researchWait.promise;
  if (mine !== generation || !stillResearching(entry, runId)) return;
  updateResearchRun(entry, runId, (run) => ({ ...run, state: 'reading' }));
  touch(entry);
  emit(entry, { type: 'plan' });
  for (const page of MOCK_RESEARCH_PAGES) {
    if (mine !== generation || !stillResearching(entry, runId)) return;
    await wait(RESEARCH_GAP_MS);
    if (mine !== generation || !stillResearching(entry, runId)) return;
    updateResearchRun(entry, runId, (run) => ({ ...run, pages: [...run.pages, page] }));
    touch(entry);
    emit(entry, { type: 'plan' });
  }
  if (researchHold !== null) await researchHold.promise;
  else await wait(RESEARCH_MS);
  if (mine !== generation || !stillResearching(entry, runId)) return;
  const queries = researchSearch ? ['shared pantry list app pricing', 'shared list sync speed'] : [];
  if (end === 'limit') {
    updateResearchRun(entry, runId, (run) => ({ ...run, state: 'limit', detail: 'resets Dec 22 at 7pm (Europe/Dublin) (HTTP 429, rate_limit)', queries, endedAt: now(), running: false }));
  } else if (end === 'fail') {
    updateResearchRun(entry, runId, (run) => ({ ...run, state: 'failed', detail: 'Error: socket hang up', queries, endedAt: now(), running: false }));
  } else if (end === 'nothing') {
    updateResearchRun(entry, runId, (run) => ({
      ...run, state: 'done', detail: null, queries, endedAt: now(), running: false,
      result: { found: 'nothing', answer: 'Nothing on the web answered this question plainly.', facts: [], options: [] },
    }));
  } else if (end === 'little') {
    updateResearchRun(entry, runId, (run) => ({
      ...run, state: 'done', detail: null, queries, endedAt: now(), running: false,
      result: { found: 'little', answer: 'Only one page touched on it, and not enough to go on.', facts: [MOCK_RESEARCH_RESULT.facts[0]!], options: [] },
    }));
  } else {
    updateResearchRun(entry, runId, (run) => ({ ...run, state: 'done', detail: null, queries, endedAt: now(), running: false, result: MOCK_RESEARCH_RESULT }));
  }
  touch(entry);
  emit(entry, { type: 'plan' });
}

/** GC's Stop for Research: it answers at once, and the run ends once its
 * session has closed. */
async function stopResearchRun(entry: MockPlan, runId: string): Promise<void> {
  const mine = generation;
  await wait(RESEARCH_STOP_MS);
  if (mine !== generation || !stillResearching(entry, runId)) return;
  updateResearchRun(entry, runId, (run) => ({
    ...run, state: 'stopped', detail: null, queries: run.search ? ['shared list app pricing'] : [], endedAt: now(), running: false,
  }));
  touch(entry);
  emit(entry, { type: 'plan' });
}

function stillFilming(entry: MockPlan, filmId: string): boolean {
  return entry.films.some((film) => film.id === filmId && film.running);
}

function updateFilm(entry: MockPlan, filmId: string, change: (film: PlanFilmRun) => PlanFilmRun): PlanFilmRun | null {
  let next: PlanFilmRun | null = null;
  entry.films = entry.films.map((film) => {
    if (film.id !== filmId) return film;
    next = change(film);
    return next;
  });
  return next;
}

const MOCK_FILM_END_DETAIL: Readonly<Record<Exclude<MockFilmEnd, 'done'>, string>> = {
  time: 'it ran past 2 minutes',
  size: 'the clip is 10,000,001 bytes; one picture or clip is at most 10 MB',
  pages: 'the page loaded more than 12 times',
  step: 'shot "F1" step 2 (press link "Shared list pricing") failed at desktop: element not found',
  tool: 'agent-browser is not installed on the Gru Command host',
};

/** One film runs in the mock: it waits, then stores two stills or one clip
 * (or ends with the named failure the test chose). */
async function readFilmRun(entry: MockPlan, filmId: string, end: MockFilmEnd): Promise<void> {
  const mine = generation;
  const key = `${entry.record.id}/${filmId}`;
  await wait(FILM_GAP_MS);
  if (mine !== generation || !stillFilming(entry, filmId) || stoppingFilms.has(key)) return;
  if (filmHold !== null) await filmHold.promise;
  if (mine !== generation || !stillFilming(entry, filmId) || stoppingFilms.has(key)) return;
  if (end === 'done') {
    const film = entry.films.find((candidate) => candidate.id === filmId)!;
    const at = now();
    const refs: string[] = [];
    for (const spec of filmPictures(film.id, film.kind)) {
      const bytes = Buffer.from(spec.kind === 'clip' ? MOCK_CLIP_BASE64 : MOCK_STILL_BASE64, 'base64');
      const mediaType: PictureMediaType = spec.kind === 'clip' ? 'video/webm' : 'image/png';
      const pictureKey = spec.key;
      const version = nextPictureVersion(entry, pictureKey);
      const title = filmLabel(film.site, at);
      const description = filmPictureDescription({ url: film.url, at, kind: spec.kind, viewport: spec.viewport, local: film.local });
      const picture: PlanPicture = {
        key: pictureKey, version, kind: spec.kind, mediaType, title, description, reads: [], width: null, height: null,
        bytes: bytes.length, addedAt: at, filmed: { film: film.id, url: film.url, site: film.site, at },
      };
      entry.pictures.push({ picture, drawing: null, raw: null, bytes });
      refs.push(`${pictureKey}@${version}`);
    }
    updateFilm(entry, filmId, (filmRun) => ({ ...filmRun, state: 'done', detail: null, endedAt: at, pictures: refs, running: false }));
  } else {
    updateFilm(entry, filmId, (filmRun) => ({ ...filmRun, state: end, detail: MOCK_FILM_END_DETAIL[end], endedAt: now(), pictures: [], running: false }));
  }
  touch(entry);
  emit(entry, { type: 'plan' });
}

/** GC's Stop for a film: answers at once, then the run ends stopped. */
async function stopFilmRun(entry: MockPlan, filmId: string): Promise<void> {
  const mine = generation;
  const key = `${entry.record.id}/${filmId}`;
  await wait(FILM_STOP_MS);
  stoppingFilms.delete(key);
  if (mine !== generation || !stillFilming(entry, filmId)) return;
  updateFilm(entry, filmId, (film) => ({ ...film, state: 'stopped', detail: null, endedAt: now(), pictures: [], running: false }));
  touch(entry);
  emit(entry, { type: 'plan' });
}

/** The owner pressed Start for a Research answer's page (#722). */
function filmStartRoute(entry: MockPlan, res: ServerResponse, runId: string, body: Record<string, unknown>): void {
  planning(entry);
  const parsed = parseFilmStart(body);
  if (!parsed.ok) throw new Refusal(400, 'plan_invalid', `film ${parsed.problem}`);
  const run = entry.research.find((candidate) => candidate.id === runId);
  if (run === undefined) throw new Refusal(404, 'research_not_found', `plan "${entry.record.id}" has no Research "${runId}"`);
  if (run.result === null) throw new Refusal(409, 'film_no_shot_list', `Research ${run.id} has no answer to film yet`);
  const shotList = run.result.shotList;
  if (shotList === undefined) throw new Refusal(409, 'film_no_shot_list', `Research ${run.id} proposed no shot list to film: research again, or leave the pictures out`);
  if (entry.films.some((film) => film.running)) throw new Refusal(409, 'film_busy', 'GC is filming for this plan already: stop it, or wait for it to end');
  const film: PlanFilmRun = {
    id: `F${entry.films.length + 1}`, run: run.id, url: parsed.input.url, site: parsed.input.site, kind: parsed.input.kind as FilmKind,
    steps: shotList.steps, local: parsed.input.local, state: 'filming', detail: null, startedAt: now(), endedAt: null, pictures: [], running: true,
  };
  entry.films.push(film);
  touch(entry);
  emit(entry, { type: 'plan' });
  json(res, 202, { film });
  const next = nextFilmEnd;
  nextFilmEnd = 'done';
  void readFilmRun(entry, film.id, next);
}

/** The owner pressed Stop for a film still going (#722). */
function filmStopRoute(entry: MockPlan, res: ServerResponse, filmId: string, body: Record<string, unknown>): void {
  planning(entry);
  const extra = Object.keys(body)[0];
  if (extra !== undefined) throw new Refusal(400, 'plan_invalid', `Stop takes no fields, and the body has "${extra}"`);
  const film = entry.films.find((candidate) => candidate.id === filmId);
  if (film === undefined) throw new Refusal(404, 'film_not_found', `plan "${entry.record.id}" has no film "${filmId}"`);
  if (!film.running) throw new Refusal(409, 'film_ended', `film ${film.id} is not filming any more`);
  stoppingFilms.add(`${entry.record.id}/${film.id}`);
  json(res, 200, { film });
  void stopFilmRun(entry, film.id);
}

/** Research's routes, as GC's: start (the question as it is, about a waiting
 * card, an assumption or words), stop, and sort a result into the tray or
 * away. */
function onlyKeys(raw: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const unknown = Object.keys(raw).find((key) => !allowed.includes(key));
  if (unknown !== undefined) throw new Refusal(400, 'plan_invalid', `${what} has an unknown field "${unknown}" (allowed: ${allowed.join(', ')})`);
}

function researchRoute(entry: MockPlan, res: ServerResponse, part: string, key: string | undefined, action: string | undefined, body: Record<string, unknown>): void {
  planning(entry);
  const latest = entry.blueprint;
  if (part === 'research' && key !== undefined && action === 'film') {
    filmStartRoute(entry, res, key, body);
    return;
  }
  if (part === 'helpers' && key !== undefined) {
    if (action !== 'stop') throw new Refusal(404, 'not_found', `no Research route "${action ?? ''}"`);
    const extra = Object.keys(body)[0];
    if (extra !== undefined) throw new Refusal(400, 'plan_invalid', `Stop takes no fields, and the body has "${extra}"`);
    const run = entry.research.find((candidate) => candidate.id === key);
    if (run === undefined) throw new Refusal(404, 'helper_not_found', `this plan has no Research ${key}`);
    if (!run.running) throw new Refusal(409, 'helper_ended', `Research ${run.id} is not reading any more`);
    json(res, 200, { run });
    void stopResearchRun(entry, run.id);
    return;
  }
  if (key === undefined) {
    onlyKeys(body, ['question', 'about'], 'research');
    if (latest === null || latest.revision === 0) throw new Refusal(400, 'plan_invalid', 'this plan has no Blueprint yet: Research asks about a waiting card, an assumption or words of one');
    const question = text(body['question'], 'research question', RESEARCH_QUESTION_MAX_CHARS);
    if (question.includes('\n')) throw new Refusal(400, 'plan_invalid', 'research question must be a single line');
    const wrong = researchQuestionProblem(question);
    if (wrong !== null) throw new Refusal(400, 'plan_invalid', `research ${wrong}`);
    const rawAbout = typeof body['about'] === 'object' && body['about'] !== null && !Array.isArray(body['about']) ? body['about'] as Record<string, unknown> : null;
    if (rawAbout === null) throw new Refusal(400, 'plan_invalid', 'research about must be an object');
    let about: ResearchAbout;
    if (rawAbout['kind'] === 'card') {
      onlyKeys(rawAbout, ['kind', 'key', 'question'], 'research about');
      const cardKey = typeof rawAbout['key'] === 'string' ? rawAbout['key'] : '';
      const card = entry.questions.find((candidate) => candidate.key === cardKey);
      if (card === undefined) throw new Refusal(404, 'question_not_found', `no card "${cardKey}" in this plan`);
      if (card.status === 'withdrawn') throw new Refusal(409, 'question_withdrawn', `question "${card.key}" was withdrawn: there is nothing left to research on it`);
      if (card.status === 'answered') throw new Refusal(409, 'question_answered', `question "${card.key}" is already answered: change the answer on the card instead of researching it`);
      const cardQuestion = typeof rawAbout['question'] === 'string' ? rawAbout['question'] : '';
      if (cardQuestion !== card.card.question) throw new Refusal(409, 'question_changed', `the card "${card.key}" changed since you read it: read the plan and ask Research again`);
      about = { kind: 'card', key: card.key, question: card.card.question };
    } else if (rawAbout['kind'] === 'part') {
      onlyKeys(rawAbout, ['kind', 'part', 'key', 'quote', 'occurrence', 'revision'], 'research about');
      const partName = rawAbout['part'];
      if (typeof partName !== 'string' || !(PLAN_NOTE_PARTS as readonly string[]).includes(partName)) throw new Refusal(400, 'plan_invalid', `research about.part must be one of ${PLAN_NOTE_PARTS.join(', ')}`);
      const partKey = typeof rawAbout['key'] === 'string' ? rawAbout['key'] : '';
      const revision = rawAbout['revision'];
      if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) throw new Refusal(400, 'plan_invalid', 'research about.revision must be the Blueprint revision that was shown');
      if (revision !== latest.revision) throw new Refusal(409, 'blueprint_changed', 'Research asks about the latest version: read it again');
      if (latest.format !== 2) throw new Refusal(400, 'plan_invalid', `version ${latest.revision} of the Blueprint is phase 1's Markdown, which Research does not read`);
      const where = notePartName(partName as PlanNotePart, partKey);
      const shown = notePartText(latest.document, partName as PlanNotePart, partKey);
      if (shown === undefined) throw new Refusal(400, 'plan_invalid', `version ${latest.revision} of the Blueprint does not have ${where}`);
      if (shown === null) throw new Refusal(400, 'plan_invalid', `${where} is empty in version ${latest.revision} of the Blueprint`);
      const rawQuote = rawAbout['quote'];
      const quote = rawQuote === undefined || rawQuote === null ? null : rawQuote;
      if (quote !== null && (typeof quote !== 'string' || quote.trim() === '' || quote !== quote.trim() || quote.length > 200)) {
        throw new Refusal(400, 'plan_invalid', 'research about.quote must be words of one line, at most 200 characters, with no space before or after them');
      }
      const rawOccurrence = rawAbout['occurrence'];
      if (quote === null && rawOccurrence !== undefined && rawOccurrence !== null) throw new Refusal(400, 'plan_invalid', 'research about.occurrence goes with quoted words');
      const occurrence = quote === null ? null : (rawOccurrence ?? 1);
      if (quote !== null && (typeof occurrence !== 'number' || !Number.isInteger(occurrence) || occurrence < 1)) throw new Refusal(400, 'plan_invalid', 'research about.occurrence must say which time the words show, from 1');
      if (quote !== null && quoteStarts(shown, quote).length < (occurrence as number)) throw new Refusal(400, 'plan_invalid', `the words do not show that often in ${where}`);
      about = { kind: 'part', part: partName as PlanNotePart, key: partKey, quote, occurrence: occurrence as number | null, revision: latest.revision };
    } else {
      throw new Refusal(400, 'plan_invalid', 'research about.kind must be "card" or "part"');
    }
    if (entry.research.filter((run) => run.running).length >= RESEARCH_AT_ONCE) {
      throw new Refusal(409, 'research_busy', `this plan has ${RESEARCH_AT_ONCE} Research runs reading already: stop one, or wait for its result`);
    }
    const run: PlanResearchRun = {
      id: `Q${entry.research.length + 1}`, revision: latest.revision, startedAt: now(), question, about, search: researchSearch,
      state: 'waiting', detail: null, endedAt: null, pages: [], queries: [], result: null, sorted: null, running: true,
    };
    entry.research = [...entry.research, run];
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 202, { run });
    const next = nextResearchEnd;
    nextResearchEnd = 'found';
    void readResearchRun(entry, run.id, next);
    return;
  }
  if (action === 'sort') {
    onlyKeys(body, ['how'], 'sort');
    if (latest === null) throw new Refusal(409, 'blueprint_changed', 'this plan has no Blueprint to sort against');
    const run = entry.research.find((candidate) => candidate.id === key);
    if (run === undefined) throw new Refusal(404, 'research_not_found', `this plan has no Research "${key}"`);
    if (run.result === null) throw new Refusal(400, 'plan_invalid', `Research ${run.id} has no result to sort: it did not finish`);
    if (run.sorted !== null) throw new Refusal(409, 'research_sorted', `Research ${run.id} is sorted already`);
    const how = body['how'];
    if (how !== 'note' && how !== 'dropped') throw new Refusal(400, 'plan_invalid', 'how must be "note" or "dropped"');
    let note: PlanNote | null = null;
    if (how === 'note') {
      let on: PlanNote['on'];
      const about = run.about;
      if (about.kind === 'card') {
        on = { part: 'card', key: about.key, quote: about.question, occurrence: null, revision: latest.revision };
      } else {
        const doc = latest.format === 2 ? latest.document : null;
        const shown = doc === null ? undefined : notePartText(doc, about.part, about.key);
        if (doc === null || shown === undefined || shown === null) {
          throw new Refusal(409, 'research_part_gone', `version ${latest.revision} of the Blueprint no longer has ${notePartName(about.part, about.key)}: say it in the conversation, or drop it`);
        }
        const times = about.quote === null ? 0 : quoteStarts(shown, about.quote).length;
        on = times === 0
          ? { part: about.part, key: about.key, quote: null, occurrence: null, revision: latest.revision }
          : { part: about.part, key: about.key, quote: about.quote, occurrence: Math.min(about.occurrence ?? 1, times), revision: latest.revision };
      }
      roomForANote(entry);
      entry.notesAdded += 1;
      note = {
        id: `N${entry.notesAdded}`, from: 'research', finding: null, research: { run: run.id }, text: run.result.answer, on,
        status: 'draft', addedAt: now(), sent: null, closing: null, earlier: [],
      };
      entry.notes = [...entry.notes, note];
    }
    const sorted = { how, note: note?.id ?? null, at: now() } as const;
    const updated = updateResearchRun(entry, run.id, (candidate) => ({ ...candidate, sorted }))!;
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { run: updated, note });
    return;
  }
  throw new Refusal(404, 'not_found', `no Research route "${action ?? ''}"`);
}

/** The owner's note routes, as GC's: the tray holds what is not sent yet. */
function notes(entry: MockPlan, res: ServerResponse, key: string | undefined, action: string | undefined, body: Record<string, unknown>): void {
  planning(entry);
  const latest = entry.blueprint;
  if (key === undefined) {
    const on = typeof body['on'] === 'object' && body['on'] !== null ? body['on'] as Record<string, unknown> : {};
    const part = on['part'] as PlanNotePart;
    const partKey = String(on['key'] ?? '');
    if (!PLAN_NOTE_PARTS.includes(part)) throw new Refusal(400, 'plan_invalid', `note on.part must be one of ${PLAN_NOTE_PARTS.join(', ')}`);
    if (part === 'picture') {
      const revision = on['revision'];
      if (revision !== entry.record.blueprintRevision) {
        throw new Refusal(409, 'blueprint_changed', 'that is not the latest version of the Blueprint any more; read it again');
      }
      if (on['quote'] !== undefined && on['quote'] !== null) throw new Refusal(400, 'plan_invalid', 'a note on a picture quotes no words');
      if (on['occurrence'] !== undefined && on['occurrence'] !== null) throw new Refusal(400, 'plan_invalid', 'a note on a picture has no occurrence');
      const p = typeof on['picture'] === 'object' && on['picture'] !== null ? on['picture'] as Record<string, unknown> : null;
      if (p === null) throw new Refusal(400, 'plan_invalid', 'a note on a picture names on.picture');
      const version = p['version'];
      if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) throw new Refusal(400, 'plan_invalid', 'note on.picture.version must be the picture version the owner saw');
      const stored = entry.pictures.find((candidate) => candidate.picture.key === partKey && candidate.picture.version === version);
      if (stored === undefined) throw new Refusal(400, 'plan_invalid', `version ${version} of the picture "${partKey}" is not in this plan: read the plan again`);
      const latestVersion = entry.pictures.filter((candidate) => candidate.picture.key === partKey).reduce((latest, candidate) => Math.max(latest, candidate.picture.version), 0);
      if (version !== latestVersion) throw new Refusal(400, 'plan_invalid', `version ${version} of the picture "${partKey}" is not the latest (version ${latestVersion} is): react on the latest version`);
      const reaction = p['reaction'];
      if (reaction !== 'like' && reaction !== 'not' && reaction !== 'change') throw new Refusal(400, 'plan_invalid', 'note on.picture.reaction must be like, not or change');
      const rawSpot = p['spot'];
      let spot: { x: number; y: number } | null = null;
      if (rawSpot !== undefined && rawSpot !== null) {
        if (typeof rawSpot !== 'object' || Array.isArray(rawSpot)) throw new Refusal(400, 'plan_invalid', 'note on.picture.spot must name x and y');
        const spotRaw = rawSpot as Record<string, unknown>;
        const x = spotRaw['x'];
        const y = spotRaw['y'];
        if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1 || typeof y !== 'number' || !Number.isFinite(y) || y < 0 || y > 1) {
          throw new Refusal(400, 'plan_invalid', 'note on.picture.spot.x and y must be fractions of the picture from 0 to 1');
        }
        spot = { x, y };
      }
      if ((reaction === 'change') !== (spot !== null)) throw new Refusal(400, 'plan_invalid', 'a change note pins a spot on the picture (x and y); like and not take none');
      const noteText = text(body['text'], 'note text', 1000);
      if (reaction !== 'change' && noteText !== PLAN_PICTURE_REACTION_TEXT[reaction]) {
        throw new Refusal(400, 'plan_invalid', `a "${reaction}" reaction's text is "${PLAN_PICTURE_REACTION_TEXT[reaction]}"`);
      }
      roomForANote(entry);
      const keyAt = `${partKey}@${String(version)}`;
      let number: number | null = null;
      if (spot !== null) {
        number = (entry.spotSeq.get(keyAt) ?? 0) + 1;
        entry.spotSeq.set(keyAt, number);
      }
      const pictureOn = { version, reaction: reaction as PlanPictureReaction, spot: spot === null ? null : { x: spot.x, y: spot.y, number: number! } };
      const onNote: PlanNoteOn = { part: 'picture', key: partKey, quote: null, occurrence: null, revision: Number(revision), picture: pictureOn };
      entry.notesAdded += 1;
      const note: PlanNote = {
        id: `N${entry.notesAdded}`, from: 'owner', finding: null, research: null, text: noteText, on: onNote,
        status: 'draft', addedAt: now(), sent: null, closing: null, earlier: [],
      };
      entry.notes = [...entry.notes, note];
      touch(entry);
      emit(entry, { type: 'plan' });
      json(res, 201, { note });
      return;
    }
    const noteText = text(body['text'], 'note text', 1000);
    if (latest === null || latest.format !== 2 || on['revision'] !== latest.revision) {
      throw new Refusal(409, 'blueprint_changed', 'that is not the latest version of the Blueprint any more; read it again');
    }
    const shown = notePartText(latest.document, part, partKey);
    if (shown === undefined) throw new Refusal(400, 'plan_invalid', `version ${latest.revision} of the Blueprint does not have ${notePartName(part, partKey)}`);
    if (shown === null) throw new Refusal(400, 'plan_invalid', `${notePartName(part, partKey)} is empty in version ${latest.revision} of the Blueprint`);
    const quote = typeof on['quote'] === 'string' ? on['quote'] : null;
    const occurrence = quote === null ? null : Number(on['occurrence']);
    if (quote !== null && quoteStarts(shown, quote).length < (occurrence ?? 1)) {
      throw new Refusal(400, 'plan_invalid', `the words do not show that often in ${notePartName(part, partKey)}`);
    }
    roomForANote(entry);
    entry.notesAdded += 1;
    const note: PlanNote = {
      id: `N${entry.notesAdded}`, from: 'owner', finding: null, research: null, text: noteText,
      on: { part, key: partKey, quote, occurrence, revision: latest.revision },
      status: 'draft', addedAt: now(), sent: null, closing: null, earlier: [],
    };
    entry.notes = [...entry.notes, note];
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 201, { note });
    return;
  }
  if (key === 'send' && action === undefined) {
    const tray = entry.notes.filter((note) => note.status === 'draft');
    if (tray.length === 0) throw new Refusal(409, 'no_notes', 'the tray is empty: add a note first');
    const revision = latest?.revision ?? entry.record.blueprintRevision;
    const message = record(entry, 'owner', tray.length === 1 ? 'Here is a note on the Blueprint.' : `Here are ${tray.length} notes on the Blueprint.`, null,
      { kind: 'notes', notes: tray.map((note) => note.id), revision });
    entry.sentPictureOrder.set(message.id, entry.pictures.length);
    const sending = { at: message.createdAt, messageId: message.id, revision };
    entry.notes = entry.notes.map((note) => (note.status === 'draft' ? { ...note, status: 'sent', sent: sending } : note));
    touch(entry);
    emit(entry, { type: 'plan' });
    enqueue(entry);
    json(res, 202, { message, notes: entry.notes.filter((note) => note.sent?.messageId === message.id), turn: turnOf(entry.record.id) });
    return;
  }
  const note = entry.notes.find((candidate) => candidate.id === key);
  if (note === undefined) throw new Refusal(404, 'note_not_found', `this plan has no note ${key}`);
  if (action === 'resolve') {
    const { how, key: closeKey, reply } = parseMockResolve(body);
    if (note.status === 'draft') throw new Refusal(404, 'note_not_found', `plan "${entry.record.id}" has no sent note "${note.id}"`);
    if (note.status !== 'sent') throw new Refusal(409, 'note_closed', `note ${note.id} is closed already; only the owner can open it again, by reopening it`);
    const latest = entry.blueprint?.revision ?? 0;
    const sentAt = note.sent!.revision;
    const docAt = (revision: number): BlueprintDocument | null => {
      const found = entry.revisions.find((candidate) => candidate.revision === revision);
      return found?.format === 2 ? found.document : null;
    };
    const before = docAt(sentAt);
    const current = currentDocument(entry);
    let revision: number;
    if (how === 'reply') {
      revision = latest;
    } else if (how === 'version') {
      const where = notePartName(note.on.part, note.on.key, note.on.picture?.version);
      if (note.on.part === 'picture' && note.on.picture !== undefined) {
        const pinned = note.on.picture.version;
        const sentOrder = entry.sentPictureOrder.get(note.sent!.messageId) ?? entry.pictures.length;
        const newer = entry.pictures
          .map((stored, index) => ({ stored, index }))
          .filter(({ stored, index }) => stored.picture.key === note.on.key && stored.picture.version > pinned && index >= sentOrder);
        if (newer.length === 0) {
          throw new Refusal(409, 'note_unchanged', `the picture "${note.on.key}" has no version after version ${pinned} since the owner sent note ${note.id}: draw a new version of the picture first, or close the note another way`);
        }
        revision = newer.reduce((best, candidate) => candidate.stored.picture.version > best.stored.picture.version ? candidate : best).stored.picture.version;
      } else {
        if (note.on.part === 'card') {
          throw new Refusal(400, 'plan_invalid', `note ${note.id} is on a card, not a part of the Blueprint: close it with a card, an assumption, an idea or a reply`);
        }
        if (latest <= sentAt) throw new Refusal(409, 'note_unchanged', `the Blueprint is at version ${latest}, as it was when the owner sent note ${note.id}: write a version that changes ${where} first, or close the note another way`);
        if (before === null || current === null || !notePartChanged(before, current, note.on.part, note.on.key)) {
          throw new Refusal(409, 'note_unchanged', `version ${latest} has ${where} as version ${sentAt} had it when the owner sent note ${note.id}, as the owner reads it: change its words in a new version first, or close the note another way`);
        }
        revision = latest;
      }
    } else if (how === 'card') {
      const card = entry.questions.find((candidate) => candidate.key === closeKey);
      if (card === undefined || card.status === 'withdrawn') throw new Refusal(409, 'question_withdrawn', `the card "${closeKey}" was taken back: ask it again before you close note ${note.id} with it`);
      if (card.askedAt < note.sent!.at) throw new Refusal(409, 'note_unchanged', `the card "${card.key}" was asked before the owner sent note ${note.id}, and not reworded since: ask a card about it, or close the note another way`);
      revision = latest;
    } else {
      const kind = how === 'assumption' ? 'assumption' : 'idea for later';
      const nowWords = current === null ? undefined : how === 'assumption'
        ? current.assumptions.find((candidate) => candidate.key === closeKey)?.says
        : current.ideas.find((candidate) => candidate.key === closeKey)?.text;
      if (nowWords === undefined) throw new Refusal(400, 'plan_invalid', `version ${latest} of the Blueprint has no ${kind} "${closeKey}": write it into the Blueprint first, then close note ${note.id} with it`);
      if (before !== null && partWordsIn(before, how, nowWords)) throw new Refusal(409, 'note_unchanged', `the words of the ${kind} "${closeKey}" were in version ${sentAt} already, which the owner sent note ${note.id} on: add or reword it in a new version first, or close the note another way`);
      revision = latest;
    }
    const at = now();
    const closing: PlanNote['closing'] = { how, key: closeKey, revision, reply, at };
    const resolved: PlanNote = { ...note, status: how === 'reply' ? 'replied' : 'done', closing };
    entry.notes = entry.notes.map((candidate) => (candidate === note ? resolved : candidate));
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { note: resolved });
    return;
  }
  let next: PlanNote | null;
  if (action === 'withdraw' && note.status === 'sent') {
    // With her, it comes back while no turn of hers runs, as GC's.
    if (turnOf(entry.record.id).state === 'thinking') throw new Refusal(409, 'note_sent', `Margo is working with note ${key} now: take it back once her turn ends`);
    next = null;
  } else if (action === 'change' || action === 'withdraw') {
    if (note.status !== 'draft') throw new Refusal(409, 'note_sent', `note ${key} went to the planner already`);
    if (action === 'change' && note.finding !== null) {
      throw new Refusal(409, 'note_from_challenge', `note ${key} is what a Challenge reader found, in their words: take it back, or add a note of your own`);
    }
    if (action === 'change' && note.research !== null) {
      throw new Refusal(409, 'note_from_research', `note ${key} is what Research found, in the researcher's words: take it back, or add a note of your own`);
    }
    next = action === 'change' ? { ...note, text: text(body['text'], 'note text', 1000) } : null;
  } else if (action === 'reopen') {
    if (note.closing === null) throw new Refusal(409, 'note_not_closed', `note ${key} is not closed`);
    next = { ...note, status: 'draft', sent: null, closing: null, earlier: [...note.earlier, note.closing] };
  } else {
    throw new Refusal(404, 'not_found', `no note route "${action ?? ''}"`);
  }
  entry.notes = next === null ? entry.notes.filter((candidate) => candidate !== note) : entry.notes.map((candidate) => (candidate === note ? next! : candidate));
  touch(entry);
  emit(entry, { type: 'plan' });
  json(res, 200, next === null ? { withdrawn: key } : { note: next });
}

function nextPictureVersion(entry: MockPlan, key: string): number {
  return entry.pictures.filter((stored) => stored.picture.key === key).reduce((latest, stored) => Math.max(latest, stored.picture.version), 0) + 1;
}

/** The picture limits before a file is stored (versions and bytes). */
function checkPictureRoom(entry: MockPlan, bytes: number): void {
  if (entry.pictures.length >= PLAN_PICTURES_MAX) {
    throw new Refusal(409, 'pictures_full', `this plan holds ${entry.pictures.length} pictures, every version counted, as many as a plan holds: show the ones you have`);
  }
  const total = entry.pictures.reduce((sum, stored) => sum + stored.picture.bytes, 0);
  if (total + bytes > PLAN_PICTURE_BYTES_MAX) {
    throw new Refusal(409, 'pictures_full', `this plan's pictures hold ${total} bytes, and this one would take them past ${PLAN_PICTURE_BYTES_MAX}: show the ones you have, or a smaller file`);
  }
}

/** The six picture-from-file types by their magic number (dev tooling: a
 * small local sniff rather than the service's media store). */
function sniffPictureType(bytes: Buffer): Exclude<PictureMediaType, 'image/svg+xml'> | null {
  const ascii = (from: number, to: number): string => bytes.subarray(from, to).toString('latin1');
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 && ascii(4, Math.min(64, bytes.length)).includes('webm')) return 'video/webm';
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp') return 'video/mp4';
  return null;
}

/** An owner message's picture or clip, checked as GC checks it (dev tooling:
 * magic number of the six types, 10 MB, plan limits). */
function parseOwnerMedia(entry: MockPlan, value: unknown): { readonly media: StoredPlanMessageMedia; readonly bytes: Buffer } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Refusal(400, 'plan_invalid', 'message media must be an object');
  const raw = value as Record<string, unknown>;
  const unknown = Object.keys(raw).find((field) => !['content_base64', 'name'].includes(field));
  if (unknown !== undefined) throw new Refusal(400, 'plan_invalid', `message media has an unknown field "${unknown}" (allowed: content_base64, name)`);
  if (typeof raw['content_base64'] !== 'string' || raw['content_base64'].trim() === '') throw new Refusal(400, 'plan_invalid', 'message media.content_base64 must be the file, base64');
  const base64 = raw['content_base64'].replace(/\s+/gu, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(base64) || base64.length % 4 !== 0) throw new Refusal(400, 'plan_invalid', 'message media.content_base64 is not base64');
  if (base64.length > Math.ceil(PICTURE_FILE_MAX_BYTES / 3) * 4) {
    throw new Refusal(413, 'media_too_large', 'the file is over 10 MB; a picture or clip is at most 10 MB: shorten the clip or lower its resolution');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > PICTURE_FILE_MAX_BYTES) throw new Refusal(413, 'media_too_large', `the file is ${bytes.length.toLocaleString('en')} bytes; a picture or clip is at most 10 MB: shorten the clip or lower its resolution`);
  if (bytes.length === 0) throw new Refusal(415, 'media_unsupported', 'the attachment is empty: choose a picture or a short clip');
  const mediaType = ownerMediaType(bytes);
  if (mediaType === null) throw new Refusal(415, 'media_unsupported', 'that file is not a picture or clip GC can use: send a PNG, JPEG, GIF or WebP picture, or a WebM or MP4 clip');
  if (!mediaType.startsWith('video/') && !decodablePicture(mediaType, bytes)) {
    throw new Refusal(415, 'media_unsupported', `that file is not a picture GC can show: the picture is not a structurally valid ${mediaType} image (truncated or missing image data)`);
  }
  const kind: OwnerMediaKind = mediaType.startsWith('video/') ? 'clip' : 'picture';
  let name: string | null = null;
  if (raw['name'] !== undefined && raw['name'] !== null) {
    if (typeof raw['name'] !== 'string') throw new Refusal(400, 'plan_invalid', 'message media.name must be the file name, one line');
    const trimmed = raw['name'].trim();
    if (trimmed !== '') {
      if (trimmed.length > OWNER_MEDIA_NAME_MAX_CHARS) throw new Refusal(400, 'plan_invalid', `message media.name must be at most ${OWNER_MEDIA_NAME_MAX_CHARS} characters`);
      if (trimmed.includes('\n') || trimmed.includes('\r') || hasRefusedReasonChars(trimmed)) throw new Refusal(400, 'plan_invalid', 'message media.name must be one line with no control or text-direction characters');
      name = trimmed;
    }
  }
  if (entry.ownerMedia.size >= OWNER_MEDIA_PER_PLAN_MAX) {
    throw new Refusal(409, 'media_full', `this plan holds ${entry.ownerMedia.size} pictures and clips from you, as many as it holds: reuse one in a new plan, or ask Margo to draw it`);
  }
  const total = [...entry.ownerMedia.values()].reduce((sum, item) => sum + item.bytes.length, 0);
  if (total + bytes.length > OWNER_MEDIA_BYTES_MAX) {
    throw new Refusal(409, 'media_full', `this plan's pictures and clips from you hold ${total.toLocaleString('en')} bytes, and this one would take them past 100 MB: send a smaller file`);
  }
  const extension = mediaType === 'image/png' ? 'png' : mediaType === 'image/jpeg' ? 'jpg' : mediaType === 'image/gif' ? 'gif'
    : mediaType === 'image/webp' ? 'webp' : mediaType === 'video/webm' ? 'webm' : 'mp4';
  const at = now();
  const media: StoredPlanMessageMedia = {
    kind, mediaType: mediaType as OwnerMediaType, bytes: bytes.length, name, width: null, height: null,
    addedBy: 'owner', at, sha256: createHash('sha256').update(bytes).digest('hex'), file: `o-${randomUUID()}.${extension}`,
  };
  return { media, bytes };
}

/** The six types as real GC's validateMediaBytes takes them (magic number
 * and MP4 video brands; an 8-byte PNG signature or an ftypheic box is not
 * one). */
function ownerMediaType(bytes: Buffer): OwnerMediaType | null {
  const ascii = (from: number, to: number): string => bytes.subarray(from, to).toString('latin1');
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 && ascii(4, Math.min(64, bytes.length)).includes('webm')) return 'video/webm';
  const brands = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash']);
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp' && brands.has(ascii(8, 12))) return 'video/mp4';
  return null;
}

/** The structural image checks real GC runs on a still (truncated or
 * corrupt bytes are refused even when the magic bytes match). */
function decodablePicture(mediaType: OwnerMediaType, bytes: Buffer): boolean {
  if (mediaType === 'image/png') {
    if (bytes.length < 45) return false;
    if (bytes.subarray(12, 16).toString('latin1') !== 'IHDR') return false;
    if (bytes.readUInt32BE(16) === 0 || bytes.readUInt32BE(20) === 0) return false;
    return bytes.subarray(bytes.length - 8, bytes.length - 4).toString('latin1') === 'IEND';
  }
  if (mediaType === 'image/jpeg') {
    return bytes.length >= 4 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9;
  }
  if (mediaType === 'image/gif') {
    return bytes.length >= 13 && bytes.readUInt16LE(6) !== 0 && bytes.readUInt16LE(8) !== 0;
  }
  if (mediaType === 'image/webp') {
    if (bytes.length < 16) return false;
    const chunk = bytes.subarray(12, 16).toString('latin1');
    return chunk === 'VP8 ' || chunk === 'VP8L' || chunk === 'VP8X';
  }
  return true;
}

function pictureWords(value: unknown, what: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') throw new Refusal(400, 'plan_invalid', `${what} must be a non-blank string`);
  if (value.includes('\n') || value.includes('\r')) throw new Refusal(400, 'plan_invalid', `${what} must be a single line`);
  if (value.trim().length > max) throw new Refusal(400, 'plan_invalid', `${what} must be at most ${max} characters`);
  return value.trim();
}

/** Store one posted picture (SVG or JSON file) as the real route does. */
function addPicture(entry: MockPlan, res: ServerResponse, key: string, raw: Buffer, contentType: string): void {
  planning(entry);
  const keyProblem = pictureKeyProblem(key);
  if (keyProblem !== null) throw new Refusal(400, 'picture_invalid', keyProblem);
  if (contentType === 'image/svg+xml') {
    let source: string;
    try {
      source = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    } catch {
      throw new Refusal(400, 'picture_invalid', 'the drawing is not UTF-8 text');
    }
    let checked: ReturnType<typeof checkDrawing>;
    try {
      checked = checkDrawing(source);
    } catch (error) {
      if (error instanceof DrawingError) throw new Refusal(400, 'picture_invalid', error.message, error.problems);
      throw error;
    }
    const bytes = Buffer.byteLength(JSON.stringify(checked.drawing));
    checkPictureRoom(entry, bytes);
    const [, , width, height] = checked.drawing.viewBox;
    const picture: PlanPicture = {
      key, version: nextPictureVersion(entry, key), kind: 'drawing', mediaType: 'image/svg+xml',
      title: checked.drawing.title, description: checked.drawing.description, reads: checked.reads,
      width, height, bytes, addedAt: now(),
    };
    entry.pictures.push({ picture, drawing: checked.drawing, raw: null, bytes: null });
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 201, { picture, hints: checked.hints });
    return;
  }
  if (contentType === 'application/json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf-8')) as unknown;
    } catch {
      throw new Refusal(400, 'picture_invalid', 'the body is not valid JSON');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Refusal(400, 'plan_invalid', 'the body must be an object');
    const record = parsed as Record<string, unknown>;
    const unknown = Object.keys(record).find((field) => !['title', 'description', 'content_base64'].includes(field));
    if (unknown !== undefined) throw new Refusal(400, 'plan_invalid', `the body has an unknown field "${unknown}" (allowed: title, description, content_base64)`);
    if (typeof record['content_base64'] !== 'string' || record['content_base64'].trim() === '') throw new Refusal(400, 'plan_invalid', 'content_base64 must be the file, base64');
    const title = pictureWords(record['title'], 'title', 120);
    const description = pictureWords(record['description'], 'description', 1_000);
    const base64 = record['content_base64'].replace(/\s+/gu, '');
    if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(base64) || base64.length % 4 !== 0) throw new Refusal(400, 'picture_invalid', 'content_base64 is not base64');
    const bytes = Buffer.from(base64, 'base64');
    if (bytes.length > PICTURE_FILE_MAX_BYTES) {
      throw new Refusal(413, 'picture_too_large', `the file is ${bytes.length} bytes; a picture or clip is at most ${PICTURE_FILE_MAX_BYTES}: shorten the clip or lower its resolution`);
    }
    if (bytes.subarray(0, 512).toString('utf-8').trimStart().startsWith('<')) {
      throw new Refusal(415, 'picture_unsupported', 'that is text, not a picture: send a drawing as the SVG itself, with Content-Type: image/svg+xml');
    }
    const mediaType = sniffPictureType(bytes);
    if (mediaType === null) {
      throw new Refusal(415, 'picture_unsupported', 'unsupported picture: send PNG, JPEG, GIF or WebP stills, or WebM/MP4 clips');
    }
    checkPictureRoom(entry, bytes.length);
    const picture: PlanPicture = {
      key, version: nextPictureVersion(entry, key), kind: mediaType.startsWith('video/') ? 'clip' : 'picture',
      mediaType, title, description, reads: [], width: null, height: null, bytes: bytes.length, addedAt: now(),
    };
    entry.pictures.push({ picture, drawing: null, raw: null, bytes });
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 201, { picture, hints: [] });
    return;
  }
  throw new Refusal(415, 'picture_unsupported', 'send a drawing as the SVG itself with Content-Type: image/svg+xml, or a picture or clip as JSON {title, description, content_base64} with Content-Type: application/json');
}

async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
  const method = req.method ?? 'GET';
  const segments = url.pathname.slice(PREFIX.length).split('/').filter((segment) => segment !== '').map((segment) => decodeURIComponent(segment));
  const contentType = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
  const picturePost = method === 'POST' && segments.length === 3 && segments[1] === 'pictures' && segments[2] !== 'show';
  const showPost = method === 'POST' && segments.length === 3 && segments[1] === 'pictures' && segments[2] === 'show';
  let rawPicture: Buffer | null = null;
  let body: Record<string, unknown> = {};
  if (method === 'POST') {
    if (picturePost || (showPost && contentType === 'image/svg+xml')) rawPicture = await readRawBody(req);
    else body = await readBody(req);
  } else req.resume();
  if (segments.length === 0) {
    if (method === 'GET') {
      json(res, 200, { plans: listPlanSummaries() });
      return;
    }
    const name = text(body['name'], 'plan name', 80);
    // As GC's ledger: a name of only zero-width, format or combining
    // characters would show the owner nothing.
    if (!hasVisibleCharacters(name)) throw new Refusal(400, 'plan_invalid', 'plan name must carry a visible character; give the plan a name the owner can read');
    const repo = body['repo'];
    if (repo !== undefined && repo !== null && (typeof repo !== 'string' || !MANAGED_REPOS.includes(repo))) {
      throw new Refusal(400, 'plan_invalid', `plan repo ${JSON.stringify(repo)} is not one of this instance's managed repositories; leave it out for a project that has no repository yet`);
    }
    // As GC's ledger: the owner's "This is a game" switch, only for a plan
    // with no repository yet.
    const game = body['game'];
    if (game !== undefined && typeof game !== 'boolean') throw new Refusal(400, 'plan_invalid', 'plan game must be true or false');
    if (game === true && typeof repo === 'string') {
      throw new Refusal(400, 'plan_invalid', 'plan game is only for a plan with no repository yet; a repository is a game repository when it is in [game_dev] repos in config.toml');
    }
    planSeq += 1;
    const at = now();
    const id = `plan-${planSeq.toString(16).padStart(12, '0')}`;
    const record: PlanRecordJson = withGameMode({
      id, name, repo: typeof repo === 'string' ? repo : null, status: 'planning', blueprintRevision: 0, createdAt: at, updatedAt: at,
      ...(game === true ? { game: true as const } : {}),
    });
    plans.set(id, { record, blueprint: null, revisions: [], marks: [], notes: [], notesAdded: 0, helpers: [], research: [], films: [], pictures: [], ownerMedia: new Map(), spotSeq: new Map(), sentPictureOrder: new Map(), questions: [], messages: [], partial: '', turnRead: null, dealt: null, knew: {}, streams: new Set(), approvals: [], handed: new Map(), bases: new Map(), copyFor: null, handedBy: new Map(), conflicts: new Map(), conflictHeld: new Map(), binned: new Set(), waitingConflicts: [], boards: new Map() });
    json(res, 201, { plan: record });
    return;
  }
  const entry = plan(segments[0] ?? '');
  const [, part, key, action] = segments;
  if (method === 'GET' && part === undefined) {
    const reader = url.searchParams.get('for');
    if (reader !== null && reader !== 'planner') throw new Refusal(400, 'plan_invalid', '"for" names who reads the plan, and only "planner" is one: the planner\'s turn sends it');
    const waitingConflicts = entry.waitingConflicts.map((conflict) => ({ key: conflict.key, part: conflict.part, label: conflict.label, askedAt: conflict.askedAt }));
    const base = {
      plan: withGameMode(entry.record), blueprint: entry.blueprint, questions: viewQuestions(entry), marks: entry.marks,
      ...(waitingConflicts.length === 0 ? {} : { waitingConflicts }),
      notes: reader === 'planner' ? entry.notes.filter((note) => note.status !== 'draft') : entry.notes,
      unreadableNotes: entry.unreadableNotes ?? 0, unreadableHelpers: entry.unreadableHelpers ?? 0,
      unreadableResearch: entry.unreadableResearch ?? 0, researchSearch, turn: { state: turnOf(entry.record.id).state, partial: '' },
      pictures: entry.pictures.map((stored) => stored.picture),
    };
    json(res, 200, reader === 'planner' ? base : { ...base, helpers: entry.helpers, research: entry.research, ...(entry.films.length === 0 ? {} : { films: entry.films }) });
    return;
  }
  if (method === 'GET' && part === 'pictures' && key !== undefined && action !== undefined) {
    if (!/^[1-9][0-9]{0,4}$/u.test(action)) throw new Refusal(400, 'plan_invalid', "a picture's version is a whole number from 1");
    const themeText = url.searchParams.get('theme');
    if (themeText !== null && themeText !== 'light' && themeText !== 'dark') throw new Refusal(400, 'plan_invalid', 'theme is light or dark');
    const version = Number(action);
    const stored = entry.pictures.find((each) => each.picture.key === key && each.picture.version === version);
    if (stored === undefined) throw new Refusal(404, 'picture_not_found', `plan "${entry.record.id}" has no picture "${key}" at version ${version}`);
    const theme: DrawingTheme = themeText === 'dark' ? 'dark' : 'light';
    let responseType: string;
    let responseBody: string | Buffer;
    if (stored.raw !== null) {
      responseType = 'image/svg+xml; charset=utf-8';
      responseBody = stored.raw;
    } else if (stored.drawing !== null) {
      responseType = 'image/svg+xml; charset=utf-8';
      responseBody = drawingSvg(stored.drawing, theme);
    } else if (stored.bytes !== null) {
      responseType = stored.picture.mediaType;
      responseBody = stored.bytes;
    } else {
      throw new Refusal(404, 'picture_not_found', `plan "${entry.record.id}" has no picture "${key}" at version ${version}`);
    }
    res.writeHead(200, {
      'content-type': responseType,
      'content-length': String(Buffer.byteLength(responseBody)),
      'cache-control': 'private, no-store',
      'x-content-type-options': 'nosniff',
      // The lock test's drawing is served without GC's sandbox: the page's
      // own lock is what is tested.
      ...(stored.raw === null ? { 'content-security-policy': "default-src 'none'; sandbox" } : {}),
      'cross-origin-resource-policy': 'same-origin',
    });
    res.end(responseBody);
    return;
  }
  if (method === 'GET' && part === 'blueprint' && key !== undefined && action === undefined) {
    if (key === 'revisions') {
      json(res, 200, { revisions: entry.revisions.map(({ revision, createdAt, format }) => ({ revision, createdAt, format })) });
      return;
    }
    const found = entry.revisions.find((revision) => String(revision.revision) === key);
    if (found === undefined) throw new Refusal(404, 'blueprint_not_found', `this plan has no Blueprint revision ${key}`);
    json(res, 200, { blueprint: found });
    return;
  }
  if (method === 'GET' && part === 'build' && key === undefined) {
    json(res, 200, { build: buildView(entry) });
    return;
  }
  if (method === 'GET' && part === 'build' && key === 'repository') {
    json(res, 200, { check: repoCheck(entry, url.searchParams.get('name') ?? '', url.searchParams.get('host'), url.searchParams.get('owner')) });
    return;
  }
  if (method === 'POST' && part === 'blueprint' && key === 'agree' && action === undefined) {
    json(res, 200, agreeBlueprint(entry, body));
    return;
  }
  if (method === 'POST' && part === 'build' && key === 'approve') {
    const { repository, ...rest } = body;
    const created = entry.record.repo === null && repository !== undefined;
    if (repository !== undefined) await createRepo(entry, repository);
    const approved = approveBuild(entry, rest);
    // As GC: a plan marked a game proposes its new repository for
    // [game_dev] repos (the mock's config lists none).
    json(res, 200, created && entry.record.game === true && entry.record.repo !== null
      ? { ...approved, words: `${approved.words} ${gameRepoProposalWords(entry.record.repo)}` }
      : approved);
    return;
  }
  if (method === 'GET' && part === 'messages' && key === undefined) {
    const after = Number(url.searchParams.get('after') ?? '0');
    json(res, 200, { messages: entry.messages.filter((message) => message.id > after), turn: turnOf(entry.record.id), owed: owed(entry).length, owedAnswers: owedAnswersOf(entry).length });
    return;
  }
  if (method === 'GET' && part === 'messages' && key !== undefined && action === 'media') {
    if (!/^[1-9][0-9]{0,15}$/u.test(key)) throw new Refusal(400, 'plan_invalid', 'a message id is a whole number from 1');
    const attached = entry.ownerMedia.get(Number(key));
    if (attached === undefined) throw new Refusal(410, 'media_gone', 'This file is gone from the plan.');
    res.writeHead(200, {
      'content-type': attached.media.mediaType, 'content-length': String(attached.bytes.length),
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'none'; sandbox", 'cross-origin-resource-policy': 'same-origin',
    });
    res.end(attached.bytes);
    return;
  }
  if (method === 'GET' && part === 'stream') {
    stream(req, res, entry);
    return;
  }
  if (method === 'GET' && part === 'boards' && key !== undefined && action === 'history') {
    if (!entry.questions.some((question) => question.key === key)) throw new Refusal(404, 'question_not_found', `no card "${key}" in this plan`);
    json(res, 200, { entries: entry.boards.get(key) ?? [] });
    return;
  }
  if (method !== 'POST') throw new Refusal(404, 'not_found', url.pathname);
  if (part === 'pictures' && key !== undefined && action === undefined) {
    if (key === 'show') {
      planning(entry);
      if (rawPicture !== null || Object.hasOwn(body, 'content_base64') || Object.hasOwn(body, 'title') || Object.hasOwn(body, 'description')) {
        throw new Refusal(400, 'picture_invalid', PICTURE_KEY_RESERVED_MESSAGE);
      }
      const unknown = Object.keys(body).find((field) => field !== 'pictures');
      if (unknown !== undefined) throw new Refusal(400, 'plan_invalid', `the body has an unknown field "${unknown}" (allowed: pictures)`);
      const pinned = pinFigure(body['pictures'], entry.pictures.map((stored) => stored.picture));
      if ('no' in pinned) throw new Refusal(400, 'picture_invalid', `pictures ${pinned.no}`);
      json(res, 200, { pictures: pinned.ok });
      return;
    }
    addPicture(entry, res, key, rawPicture ?? Buffer.alloc(0), contentType);
    return;
  }
  if (part === 'messages' && key === undefined) {
    planning(entry);
    const questionKey = typeof body['questionKey'] === 'string' ? body['questionKey'] : null;
    const about = typeof body['about'] === 'object' && body['about'] !== null ? body['about'] as PlanMessageAboutJson : null;
    const unknown = Object.keys(body).find((field) => !['text', 'questionKey', 'about', 'media'].includes(field));
    if (unknown !== undefined) throw new Refusal(400, 'plan_invalid', `message has an unknown field "${unknown}" (allowed: text, questionKey, about, media)`);
    const attached = body['media'] === undefined || body['media'] === null ? null : parseOwnerMedia(entry, body['media']);
    const rawText = body['text'];
    const messageText = (rawText === undefined || rawText === null || (typeof rawText === 'string' && rawText.trim() === '')) && attached !== null
      ? ''
      : text(rawText, 'message text', 20_000);
    let message = record(entry, 'owner', messageText, questionKey, about);
    if (attached !== null) {
      entry.ownerMedia.set(message.id, attached);
      message = { ...message, media: messageMediaView(attached.media) };
      entry.messages[entry.messages.length - 1] = message;
    }
    touch(entry);
    emit(entry, { type: 'plan' });
    enqueue(entry);
    json(res, 202, { message, turn: turnOf(entry.record.id) });
    return;
  }
  if (part === 'messages' && key === 'retry') {
    planning(entry);
    if (owed(entry).length === 0 && owedAnswersOf(entry).length === 0) throw new Refusal(409, 'nothing_owed', 'every message has its answer; say something new instead');
    enqueue(entry);
    json(res, 202, { turn: turnOf(entry.record.id) });
    return;
  }
  if (part === 'archive') {
    // Archiving an archived plan changes nothing, as on GC.
    if (entry.record.status === 'archived') {
      json(res, 200, { plan: withGameMode(entry.record) });
      return;
    }
    entry.record = { ...entry.record, status: 'archived', updatedAt: now() };
    // Every plan-conflict hold is released and its blocked job binned.
    for (const key of entry.conflictHeld.keys()) entry.binned.add(key);
    entry.conflictHeld.clear();
    if (clearAnswerTimer(entry.record.id)) emit(entry, { type: 'turn', ...turnOf(entry.record.id) });
    for (const run of entry.research.filter((candidate) => candidate.running)) {
      updateResearchRun(entry, run.id, (candidate) => ({
        ...candidate, state: 'stopped', detail: 'the plan was archived', queries: candidate.search ? ['shared list app pricing'] : [], endedAt: now(), running: false,
      }));
    }
    for (const film of entry.films.filter((candidate) => candidate.running)) {
      updateFilm(entry, film.id, (candidate) => ({ ...candidate, state: 'stopped', detail: 'the plan was archived', endedAt: now(), pictures: [], running: false }));
    }
    for (const run of entry.helpers.filter((candidate) => candidate.running)) {
      for (const reader of run.readers) {
        if (reader.endedAt !== null) continue;
        setReader(entry, run.id, reader.reader, ['waiting', 'reading'], { state: 'stopped', waits: null, detail: 'the plan was archived', endedAt: now() });
      }
    }
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { plan: withGameMode(entry.record) });
    return;
  }
  if (part === 'assumptions' && key !== undefined && action === 'keep') {
    planning(entry);
    const shown = entry.revisions.find((revision) => revision.revision === body['revision']);
    const was = shown?.format === 2 ? shown.document.assumptions.find((assumption) => assumption.key === key) : undefined;
    if (was === undefined) throw new Refusal(400, 'plan_invalid', `that revision of the Blueprint has no assumption "${key}"`);
    const reads = currentDocument(entry)?.assumptions.find((assumption) => assumption.key === key);
    if (reads === undefined || reads.says !== was.says) throw new Refusal(409, 'blueprint_changed', `the planner changed the assumption "${key}" since; read the Blueprint again`);
    const mark: PlanMarkJson = entry.marks.find((candidate) => candidate.kind === 'kept' && candidate.key === key) ?? { kind: 'kept', key, text: reads.says, markedAt: now() };
    entry.marks = [...entry.marks.filter((candidate) => candidate !== mark), mark];
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { mark });
    return;
  }
  if (part === 'notes') {
    notes(entry, res, key, action, body);
    return;
  }
  if (part === 'research') {
    researchRoute(entry, res, part, key, action, body);
    return;
  }
  if (part === 'films' && key !== undefined && action === 'stop') {
    filmStopRoute(entry, res, key, body);
    return;
  }
  if (part === 'helpers' && key !== undefined && /^Q[0-9]{1,6}$/.test(key)) {
    researchRoute(entry, res, part, key, action, body);
    return;
  }
  if (part === 'challenge' || part === 'helpers' || part === 'findings') {
    challenge(entry, res, part, key, action, body);
    return;
  }
  if (part === 'ideas' && key !== undefined && action === 'star') {
    planning(entry);
    if (typeof body['starred'] !== 'boolean') throw new Refusal(400, 'plan_invalid', 'starred must be true or false');
    const existing = entry.marks.find((candidate) => candidate.kind === 'starred' && candidate.key === key) ?? null;
    let mark: PlanMarkJson | null = null;
    if (body['starred']) {
      const idea = currentDocument(entry)?.ideas.find((candidate) => candidate.key === key);
      if (idea === undefined) throw new Refusal(409, 'blueprint_changed', `the Blueprint has no parked idea "${key}" now; read it again`);
      mark = existing ?? { kind: 'starred', key, text: idea.text, markedAt: now() };
      if (existing === null) entry.marks = [...entry.marks, mark];
    } else {
      entry.marks = entry.marks.filter((candidate) => candidate !== existing);
    }
    touch(entry);
    emit(entry, { type: 'plan' });
    json(res, 200, { mark });
    return;
  }
  if (part === 'questions' && key !== undefined && action === 'withdraw') {
    planning(entry);
    const index = entry.questions.findIndex((question) => question.key === key);
    const question = entry.questions[index];
    if (question === undefined) throw new Refusal(404, 'question_not_found', `no card "${key}" in this plan`);
    if (question.card.kind === 'conflict') {
      throw new Refusal(409, 'conflict_card', `"${key}" is a heist's conflict with the plan: it stays until the owner answers it; if the plan already answers the report, say so on the card`);
    }
    if (question.status === 'answered') throw new Refusal(409, 'question_answered', `question "${key}" is already answered; work from the answer`);
    const next: PlanQuestionJson = question.status === 'withdrawn' ? question : { ...question, status: 'withdrawn', parkedAt: null };
    entry.questions[index] = next;
    touch(entry);
    emit(entry, { type: 'plan' });
    wakeIfDeckDone(entry);
    json(res, 200, { question: next });
    return;
  }
  if (part === 'questions' && key !== undefined && (action === 'answer' || action === 'park')) {
    planning(entry);
    const index = entry.questions.findIndex((question) => question.key === key);
    const question = entry.questions[index];
    if (question === undefined) throw new Refusal(404, 'question_not_found', `no card "${key}" in this plan`);
    if (question.status === 'withdrawn') throw new Refusal(409, 'question_withdrawn', 'the planner took this card back');
    let next: PlanQuestionJson;
    if (action === 'park') {
      if (question.status !== 'open') throw new Refusal(409, 'question_answered', 'an answered card cannot be parked');
      next = { ...question, parkedAt: now() };
    } else {
      if (body['cardRevision'] !== question.cardRevision) {
        throw new Refusal(409, 'question_changed', 'the card was reworded since you saw it; read the plan again and answer the card as it is now');
      }
      const note = typeof body['note'] === 'string' && body['note'].trim() !== '' ? body['note'].trim() : null;
      next = { ...question, status: 'answered', answer: answerOf(question, body['answer']), note, answeredBy: 'owner', answeredAt: now(), parkedAt: null };
    }
    entry.questions[index] = next;
    if (action === 'answer' && next.status === 'answered' && next.answer !== null && next.card.board !== undefined) {
      boardHistoryPush(entry, key, {
        kind: 'answered', at: next.answeredAt ?? now(), cardRevision: next.cardRevision, by: 'owner',
        optionId: next.answer.kind === 'option' ? next.answer.optionId : null, note: next.note,
        says: describeCardAnswer(next.card, next.answer), changed: question.status === 'answered',
      });
    }
    if (action === 'answer' && next.card.kind === 'conflict' && next.status === 'answered') {
      const meta = entry.conflicts.get(key);
      if (meta !== undefined) {
        if (conflictLeftAsIs(next.card, next.answer) && entry.conflictHeld.has(meta.heistKey)) {
          // Leaving the plan as it is resumes the held job (the hold cleared,
          // the heist working again).
          entry.conflictHeld.delete(meta.heistKey);
          buildStates.set(meta.heistKey, 'working');
          buildHandovers.delete(meta.heistKey);
        } else if (!conflictLeftAsIs(next.card, next.answer) && entry.conflictHeld.has(meta.heistKey)) {
          // The hold no longer says "decide on the Plan page": the change
          // waits for approval (or Margo's version first).
          entry.conflictHeld.set(meta.heistKey, `the owner answered the conflict about ${meta.label}: the change waits for your approval on the Plan page`);
        }
      }
      promoteMockConflicts(entry);
    }
    touch(entry);
    emit(entry, { type: 'plan' });
    if (action === 'answer' && next.status === 'answered' && next.answer !== null && next.answeredBy === 'owner' && !conflictLeftAsIs(next.card, next.answer)) scheduleAnswerWake(entry, next);
    else wakeIfDeckDone(entry);
    json(res, 200, { question: next });
    return;
  }
  throw new Refusal(404, 'not_found', url.pathname);
}

// ---------------------------------------------------------------------
// The build view and the approval (#693 phase 3), as GC's routes answer
// ---------------------------------------------------------------------

class BuildRefusal extends Refusal {
  constructor(status: number, code: string, detail: string, readonly details: Record<string, unknown> = {}) {
    super(status, code, detail);
  }
}

const sha256 = (build: BuildPlan): string => createHash('sha256').update(JSON.stringify(build)).digest('hex');

/** The repository a plan builds in: its own, or the one the test set. */
function repoOf(entry: MockPlan): string | null {
  return entry.record.repo ?? buildRepo;
}

/** A game plan: the test turned game mode on, or the owner marked the
 * plan a game when starting it. */
function isGamePlan(record: PlanRecordJson): boolean {
  return gameDevMode !== 'off' || record.game === true;
}

function withGameMode(record: PlanRecordJson): PlanRecordJson {
  return isGamePlan(record) ? { ...record, gameDev: true } : record;
}

const STARTED: ReadonlySet<HeistState> = new Set<HeistState>(['working', 'with-perkins', 'ready-to-merge', 'merging', 'merged']);
const OVER: ReadonlySet<HeistState> = new Set<HeistState>(['merged', 'failed']);

type Doc = BlueprintDocument & { readonly build: BuildPlan };
type Heist = BuildPlan['heists'][number];

/** How a heist stands against what was handed over: the test's word for
 * it, else compared with the heist as it was handed over. */
function handoverOf(entry: MockPlan, heist: Heist, doc: BlueprintDocument | null = currentDocument(entry)): PlanHandover {
  const set = buildHandovers.get(heist.key);
  if (set !== undefined) return set;
  const current = entry.handed.get(heist.key);
  if (current === undefined) return 'new';
  const base = entry.bases.get(heist.key);
  const override = buildStates.get(heist.key);
  if (base !== undefined && (base.state === 'failed')) return 'failed';
  if (override === 'failed') return 'failed';
  const same = current.identity !== undefined && doc !== null
    ? current.identity === mockHeistIdentity(doc, heist)
    : current.heist === JSON.stringify(heist);
  if (same) return 'handed-over';
  const state = override ?? (base === undefined ? undefined : base.state === 'merged' ? 'queued' : 'waiting');
  return state !== undefined && STARTED.has(state) ? 'started' : 'changed';
}

/** Each heist's current (newest) entry state: the test's word for it, else
 * planned/new, the follow-up waiting on its base, or a handed-over entry
 * waiting on what it waits for. */
function heistStates(entry: MockPlan, doc: Doc): ReadonlyMap<string, HeistState> {
  const states = new Map<string, HeistState>();
  const pending: Heist[] = [];
  for (const heist of doc.build.heists) {
    const key = heist.key;
    const base = entry.bases.get(key);
    if (base !== undefined && (base.state === 'failed')) { states.set(key, 'failed'); continue; }
    const override = buildStates.get(key);
    if (override !== undefined) { states.set(key, override); continue; }
    const handover = handoverOf(entry, heist, doc);
    if (base !== undefined) { pending.push(heist); continue; }
    if (handover === 'new') states.set(key, 'planned');
    else if (handover === 'failed') states.set(key, 'failed');
    else if (handover === 'started') states.set(key, 'working');
    else pending.push(heist);
  }
  for (const heist of pending) {
    const key = heist.key;
    const base = entry.bases.get(key);
    const depsMerged = heist.after.every((other) => (states.get(other) ?? buildStates.get(other)) === 'merged');
    if (base !== undefined) states.set(key, base.state === 'merged' && depsMerged ? 'queued' : 'waiting');
    else states.set(key, depsMerged ? 'queued' : 'waiting');
  }
  return states;
}

/** The state of the base work of a dropped heist, as the test set it or
 * working once it started. */
function droppedBaseState(entry: MockPlan, key: string, started: boolean): HeistState {
  return entry.bases.get(key)?.state ?? buildStates.get(key) ?? (started ? 'working' : 'queued');
}

/** The state of a dropped heist's take-out: explicit by the test, else
 * waiting on its base, or queued once the base is merged. */
function takeOutStateOf(entry: MockPlan, key: string, started: boolean): HeistState {
  const explicit = buildTakeOutStates.get(key);
  if (explicit !== undefined) return explicit;
  const base = droppedBaseState(entry, key, started);
  if (base === 'merged') return 'queued';
  if (base === 'failed') return 'failed';
  return 'waiting';
}

function baseRevisionOf(entry: MockPlan, key: string): number {
  const base = entry.bases.get(key)?.handed ?? entry.handed.get(key);
  if (base !== undefined) return base.revision;
  const approval = [...entry.approvals].reverse().find((item) => item.selected.includes(key) || item.moved.includes(key));
  return approval?.revision ?? latestOf(entry);
}

function droppedTitle(entry: MockPlan, key: string): string {
  return entry.handed.get(key)?.title ?? buildDropped.find((item) => item.key === key)?.title ?? key;
}

/** Heists handed over before that this version no longer has. */
function droppedOf(entry: MockPlan, doc: Doc): readonly PlanBuildDroppedJson[] {
  const keys = new Set(doc.build.heists.map((heist) => heist.key));
  const gone = [...entry.handed]
    .filter(([key]) => !keys.has(key))
    .map(([key, was]) => {
      let covers: readonly string[] = [];
      try { covers = ((JSON.parse(was.heist) as Heist).covers ?? []); } catch { covers = []; }
      const started = entry.bases.has(key) ? STARTED.has(entry.bases.get(key)!.state) : STARTED.has(buildStates.get(key) ?? 'queued');
      return { key, title: was.title, entryId: was.entryId, started, covers };
    });
  return [...gone, ...buildDropped.filter((heist) => !keys.has(heist.key) && !gone.some((other) => other.key === heist.key))]
    .flatMap((raw) => {
      const heist = raw as typeof raw & { readonly moves?: readonly string[]; readonly sameWork?: readonly string[] };
      const takeOut = buildTakeOuts.has(heist.key);
      if (takeOut && takeOutStateOf(entry, heist.key, heist.started) === 'merged') return [];
      return [{
        key: heist.key, title: heist.title, entryId: heist.entryId, started: heist.started,
        moves: heist.moves ?? droppedMoves(entry, doc, heist.key),
        sameWork: heist.sameWork ?? doc.build.heists.filter((other) => other.key !== heist.key && other.covers.some((id) => heist.covers.includes(id))).map((other) => other.key),
        takeOut,
      }];
    });
}

/** A state the test asked for that no build can be in. */
export class MockBuildStateError extends Error {
  override readonly name = 'MockBuildStateError';
}

/** Only what all it waits for is merged has started (or stopped); queued
 * means nothing it waits for is left, waiting that something is; merged
 * stays merged. Checked on every plan whose build plan has the heist, so a
 * picture taken from the mock is one a build can be in. */
function checkState(key: string, state: HeistState): void {
  for (const entry of plans.values()) {
    const doc = currentDocument(entry);
    if (doc === null || doc.build === null) continue;
    const full = doc as Doc;
    const heist = full.build.heists.find((each) => each.key === key);
    if (heist === undefined) continue;
    const states = heistStates(entry, full);
    const base = entry.bases.get(key);
    const open = heist.after.filter((other) => states.get(other) !== 'merged');
    const title = (other: string): string => full.build.heists.find((each) => each.key === other)?.title ?? other;
    if (base !== undefined) {
      if (states.get(key) === 'merged' && state !== 'merged') throw new MockBuildStateError(`${heist.title} is merged: it stays merged`);
      if (base.state !== 'merged' && (STARTED.has(state) || state === 'queued' || state === 'merged')) {
        throw new MockBuildStateError(`${heist.title} can't be ${state}: it waits for its earlier version, not merged yet`);
      }
      if (base.state === 'merged' && state === 'waiting') throw new MockBuildStateError(`${heist.title} can't be waiting: its earlier version is merged`);
      continue;
    }
    if (states.get(key) === 'merged' && state !== 'merged') throw new MockBuildStateError(`${heist.title} is merged: it stays merged`);
    if ((STARTED.has(state) || state === 'failed' || state === 'queued') && open.length > 0) {
      throw new MockBuildStateError(`${heist.title} can't be ${state}: it waits for ${joinNames(open.map(title))}, not merged yet`);
    }
    if (state === 'waiting' && open.length === 0) throw new MockBuildStateError(`${heist.title} can't be waiting: all it waits for is merged`);
  }
}

function stateWords(state: HeistState, waitsOn: readonly { readonly title: string; readonly state: HeistState }[]): string {
  switch (state) {
    case 'planned': return 'Not approved yet';
    case 'waiting': {
      // As GC's status function says it (src/plans/build-status.ts).
      const open = waitsOn.filter((other) => other.state !== 'merged');
      const yours = open.filter((other) => other.state === 'ready-to-merge').map((other) => other.title);
      const rest = open.filter((other) => other.state !== 'ready-to-merge').map((other) => other.title);
      const failed = open.filter((other) => other.state === 'failed').map((other) => other.title);
      const base = yours.length > 0
        ? `Waiting for you to merge ${joinNames(yours)}${rest.length > 0 ? `, and on ${joinNames(rest)}` : ''}`
        : `Waiting on ${joinNames(rest)}`;
      return failed.length === 0 ? base : `${base}: ${joinNames(failed)} ${failed.length === 1 ? 'has' : 'have'} failed`;
    }
    // As GC's status function says them (src/plans/build-status.ts).
    case 'queued': return 'Queued for the next free minion';
    case 'working': return 'A minion is building it';
    case 'with-perkins': return 'With Perkins';
    case 'ready-to-merge': return 'Ready for you to merge';
    case 'merging': return 'Passed: GC is merging it';
    case 'merged': return 'Merged';
    case 'failed': return `Failed: ${FAILED_REASON}`;
    case 'held': return `Held: ${HELD_REASON}`;
  }
}

/** Why a heist failed or is held, in the words GC's status function uses
 * for a job that ended without a pull request, and one Gru parked. */
const FAILED_REASON = 'it ended without a pull request to merge';
/** GC's words for a heist whose job was binned (archiving bins a conflict-held one). */
const BINNED_REASON = 'its job was binned';
const HELD_REASON = 'Gru parked it: ask Gru why, or to start it again';

/** How a heist handed over stands against the version it was approved on,
 * as GC's status function says it. */
function movedWords(state: HeistState, revision: number): string {
  const how = state === 'merged' ? 'Merged' : STARTED.has(state) ? 'Being built' : 'Approved';
  return `${how} as version ${revision} read it`;
}

function statusOtherWords(state: HeistState, beside: boolean, olderState: HeistState, prUrl: string | null = null): string {
  const ready = prUrl === null ? '' : `: ${prUrl}`;
  switch (state) {
    case 'merged': return beside ? 'is already merged' : olderState === 'merged' ? 'is merged too' : 'is merged';
    case 'failed': return `${olderState === 'failed' ? 'failed too' : 'failed'}: ${FAILED_REASON}`;
    case 'working':
    case 'with-perkins': return beside ? 'is also being built' : 'is being built';
    case 'ready-to-merge': return `${beside ? 'is also ready' : 'is ready'} for you to merge${ready}`;
    case 'merging': return beside ? 'is also being merged' : 'is being merged';
    case 'held': return 'is held';
    case 'queued': return beside ? 'follows once this is merged' : 'is queued';
    case 'waiting':
    case 'planned': return beside ? 'follows once this is merged' : 'waits its turn';
  }
}

function pairStatusWords(baseState: HeistState, baseRevision: number, baseIdentity: string, currentState: HeistState, currentRevision: number, currentIdentity: string, takeOut: boolean, prUrl: string | null = null, retryAllowed = true): string {
  const retry = retryAllowed && !takeOut && baseIdentity !== '' && baseIdentity === currentIdentity;
  const name = retry ? 'the new try' : takeOut ? `version ${currentRevision}'s take-out` : `version ${currentRevision}'s change`;
  const first = baseState === 'merged'
    ? `Merged as version ${baseRevision} read it`
    : baseState === 'failed'
      ? `${retry ? 'An earlier try' : `Version ${baseRevision}'s work`} failed: ${FAILED_REASON}`
      : movedWords(baseState, baseRevision);
  return `${first}; ${name} ${statusOtherWords(currentState, !OVER.has(baseState), baseState, prUrl)}`;
}

function buildStatus(entry: MockPlan, doc: Doc): BuildStatus {
  if (buildUnreadable !== null) {
    return {
      heists: [], requirements: [], steps: [],
      summary: { total: 0, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: true, approvable: false, agreeable: false },
      lines: buildUnreadable,
    };
  }
  const titles = new Map(doc.build.heists.map((heist) => [heist.key, heist.title]));
  const states = heistStates(entry, doc);
  const created = entry.repository?.created ?? null;
  const heists: HeistStatus[] = doc.build.heists.map((heist, index) => {
    const base = entry.bases.get(heist.key);
    const current = states.get(heist.key)!;
    const currentHanded = entry.handed.get(heist.key);
    const approvedAs = currentHanded?.revision ?? latestOf(entry);
    const waitingOn = heist.after.map((key) => ({ key, title: titles.get(key)!, state: states.get(key)! }));
    const shown = base !== undefined && !OVER.has(base.state)
      ? { state: base.state, revision: base.handed.revision }
      : { state: current, revision: approvedAs };
    const forcedHeld = entry.conflictHeld.get(heist.key);
    const binned = entry.binned.has(heist.key) && !OVER.has(shown.state);
    const state = binned ? 'failed' : forcedHeld !== undefined && !OVER.has(shown.state) ? 'held' : shown.state;
    const note = state !== 'merged' && buildCiReason !== null && heist.key === 'set-up' && created !== null
      ? mockCiNote(buildCiReason, `${MOCK_ACCOUNT}/${created.name}`)
      : null;
    const prUrl = PR_STATES.has(state) ? `https://example.com/pantry-pal/pull/${index + 1}` : null;
    let changed: string | null;
    if (base !== undefined) {
      changed = pairStatusWords(base.state, base.handed.revision, base.handed.heist, current, approvedAs, currentHanded?.heist ?? '', false, PR_STATES.has(current) ? `https://example.com/pantry-pal/pull/${index + 1}` : null, currentHanded?.change !== true);
      const handover = handoverOf(entry, heist, doc);
      const same = currentHanded?.identity !== undefined ? currentHanded.identity === mockHeistIdentity(doc, heist) : currentHanded?.heist === JSON.stringify(heist);
      if (currentHanded !== undefined && !same && (handover === 'changed' || handover === 'started')) {
        changed = `${changed}; version ${latestOf(entry)} changes it: ${mockAmends(entry, doc, heist.key, handover, current) ? 'approving sends the change to its held minion now' : 'ticking it queues the change'}`;
      }
    } else {
      changed = changedWords(entry, doc, heist, shown.state, approvedAs);
    }
    return {
      key: heist.key,
      state,
      requirements: heist.covers,
      steps: (doc.flow?.steps ?? []).filter((step) => step.requirements.some((id) => heist.covers.includes(id))).map((step) => step.id),
      words: binned ? `Failed: ${BINNED_REASON}` : forcedHeld !== undefined && state === 'held' ? `Held by you: ${forcedHeld}` : stateWords(state, state === 'waiting' ? waitingOn : []),
      waitingOn: state === 'waiting' ? waitingOn : [],
      reason: binned ? BINNED_REASON : state === 'failed' ? FAILED_REASON : state === 'held' ? (forcedHeld ?? HELD_REASON) : null,
      heldBy: state === 'held' ? (forcedHeld !== undefined ? 'owner' : 'gru') : null,
      jobId: state === 'planned' ? null : `job-${index + 1}`,
      prUrl,
      revision: state === 'planned' ? null : shown.revision,
      changed,
      ...(note === null ? {} : { ciNote: note }),
      ...(forcedHeld !== undefined && state === 'held' ? { conflictHeld: true as const } : {}),
    };
  });
  // Dropped heists come after the plan's, as GC's status function puts them.
  const dropped = droppedOf(entry, doc).flatMap((heist): HeistStatus[] => {
    const baseState = droppedBaseState(entry, heist.key, heist.started);
    const baseRevision = baseRevisionOf(entry, heist.key);
    let state: HeistState;
    let words: string;
    let changed: string;
    let revision: number;
    if (heist.takeOut) {
      const takeOutState = takeOutStateOf(entry, heist.key, heist.started);
      if (takeOutState === 'merged') return [];
      const takeOutRevision = buildTakeOutRevisions.get(heist.key) ?? latestOf(entry);
      changed = pairStatusWords(baseState, baseRevision, entry.handed.get(heist.key)?.heist ?? '', takeOutState, takeOutRevision, 'take-out', true);
      if (!OVER.has(baseState)) {
        // The base's work is the oldest unsettled entry: it shows, with the take-out beside it.
        state = baseState;
        revision = baseRevision;
        words = stateWords(baseState, []);
      } else {
        state = takeOutState;
        revision = takeOutRevision;
        words = state === 'failed'
          ? (baseState === 'failed' ? 'Failed: the work it changes failed' : stateWords(state, []))
          : state === 'waiting' ? 'Waiting for its earlier version to be merged before taking it out'
            : state === 'queued' ? 'Queued to take it out for the next free minion'
              : stateWords(state, []);
      }
    } else {
      state = buildStates.get(heist.key) ?? (heist.started ? 'working' : 'queued');
      if (state === 'merged') return [];
      revision = baseRevision;
      words = stateWords(state, []);
      changed = `${movedWords(state, baseRevision)}; version ${latestOf(entry)} drops it`;
    }
    return [{
      key: heist.key, state, requirements: [], steps: [], words, waitingOn: [],
      reason: state === 'failed' ? FAILED_REASON : state === 'held' ? HELD_REASON : null, heldBy: state === 'held' ? 'gru' : null,
      jobId: `job-${heist.key}`, prUrl: PR_STATES.has(state) ? `https://example.com/pantry-pal/pull/${heist.key}` : null, revision,
      changed,
    }];
  });
  const part = (id: string, keys: readonly string[]): { id: string; state: HeistState; heists: readonly string[] } =>
    ({ id, state: attentionState(keys.map((key) => states.get(key)!)), heists: keys });
  const of = (state: HeistState): number => heists.filter((heist) => heist.state === state).length;
  return {
    heists: [...heists, ...dropped],
    requirements: doc.requirements.map((requirement) => part(requirement.id, doc.build.heists.filter((heist) => heist.covers.includes(requirement.id)).map((heist) => heist.key))),
    steps: (doc.flow?.steps ?? []).map((step) => part(step.id, doc.build.heists.filter((heist) => heist.covers.some((id) => step.requirements.includes(id))).map((heist) => heist.key))),
    // Ready counts every pull request of the plan waiting for the owner, a
    // dropped heist's too, as FOR YOU offers them.
    summary: {
      total: heists.length, merged: of('merged'), ready: [...heists, ...dropped].filter((heist) => heist.state === 'ready-to-merge').length,
      failed: of('failed'), held: of('held'), started: heists.some((heist) => heist.state !== 'planned'), unreadable: false,
      approvable: approvableNow(doc, { ...viewFacts(entry, doc), repo: repoOf(entry) }),
      // GC's one answer (#808 A3): the build view's agree.ready, on every plan.
      agreeable: agreeStanding(agreeRead(entry)).kind === 'ready',
      ...doneAtOf(entry, heists),
    },
    lines: [],
  };
}

/** `doneAt` once every heist is merged, as GC dates it (its last merge);
 * none while one is not, or when a heist's merge time is not known. */
function doneAtOf(entry: MockPlan, heists: readonly HeistStatus[]): { readonly doneAt?: string } {
  if (heists.length === 0 || heists.some((heist) => heist.state !== 'merged')) return {};
  const set = planMergedAt.get(entry.record.id) ?? planMergedAt.get('*');
  if (set !== undefined) return { doneAt: set };
  const times = heists.map((heist) => buildMergedAt.get(heist.key));
  if (times.some((time) => time === undefined)) return {};
  return { doneAt: (times as string[]).sort().at(-1)! };
}

/** The states a heist has a pull request in. */
const PR_STATES: ReadonlySet<HeistState> = new Set<HeistState>(['ready-to-merge', 'merging', 'merged']);

function latestOf(entry: MockPlan): number {
  return entry.blueprint?.revision ?? 0;
}

/** A heist approved before that this version reads differently, as GC's
 * status function says it: ticking it queues the change, unless its work
 * has started (until step 6 it is built as approved). */
function changedWords(entry: MockPlan, doc: Doc, heist: Heist, state: HeistState, approvedAs: number): string | null {
  const handover = handoverOf(entry, heist, doc);
  if (handover !== 'changed' && handover !== 'started') return null;
  const changes = `version ${latestOf(entry)} changes it: ${mockAmends(entry, doc, heist.key, handover, state) ? 'approving sends the change to its held minion now' : 'ticking it queues the change'}`;
  return `${movedWords(state, approvedAs)}; ${changes}`;
}

/** What the shared rules read from the build view (`buildFactsOf`). */
function viewFacts(entry: MockPlan, doc: Doc): BuildViewFacts {
  return {
    heists: heistViews(entry, doc),
    dropped: droppedOf(entry, doc),
    holds: buildHolds(doc, viewQuestions(entry)),
    limits: limitsOf(entry, doc),
    approvals: entry.approvals,
  };
}

/** Each heist as GC's build view lists it. */
/** What a heist's hand-over to this version changed, in the mock's own
 * words: the test's lines, else what its build heist fields say. */
function changesFor(entry: MockPlan, doc: Doc, heist: Heist, handover: PlanHandover): readonly BuildHeistChange[] {
  if (handover !== 'changed' && handover !== 'started') return [];
  const set = buildChanges.get(heist.key);
  if (set !== undefined) return set;
  const was = entry.handed.get(heist.key);
  if (was === undefined) return [];
  const before = JSON.parse(was.heist) as Heist;
  const changes: BuildHeistChange[] = [];
  if (before.title !== heist.title) changes.push({ what: 'Its name now says', now: heist.title, before: before.title });
  if (before.goal !== heist.goal) changes.push({ what: 'What it builds now says', now: heist.goal, before: before.goal });
  if (before.verify !== heist.verify) changes.push({ what: 'How to check it now says', now: heist.verify, before: before.verify });
  const currentSlice = mockSliceOf(doc, heist);
  const beforeReqs = new Map((was.requirements ?? []).map((requirement) => [requirement.id, requirement.text]));
  const afterReqs = new Map(currentSlice.requirements.map((requirement) => [requirement.id, requirement.text]));
  for (const id of [...new Set([...beforeReqs.keys(), ...afterReqs.keys()])]) {
    const beforeText = beforeReqs.get(id);
    const afterText = afterReqs.get(id);
    if (beforeText === afterText) continue;
    if (beforeText !== undefined && afterText !== undefined) changes.push({ what: `${id} now says`, now: afterText, before: beforeText });
    else if (afterText !== undefined) changes.push({ what: `It now also builds ${id}`, now: afterText, before: null });
    else if (beforeText !== undefined) changes.push({ what: `It no longer builds ${id}`, now: null, before: beforeText });
  }
  if (was.how !== undefined && was.how !== currentSlice.how) {
    changes.push({ what: currentSlice.how === null ? 'How it is built no longer says anything' : 'How it is built now says', now: currentSlice.how, before: was.how });
  }
  const stepText = (step: MockSliceStep): string => step.what ?? step.sub ?? step.title;
  const beforeSteps = new Map((was.steps ?? []).map((step) => [step.title, step]));
  const afterSteps = new Map(currentSlice.steps.map((step) => [step.title, step]));
  for (const [title, step] of afterSteps) {
    const earlier = beforeSteps.get(title);
    if (earlier === undefined) {
      if ((was.steps ?? []).length > 0 || currentSlice.steps.length > 0) changes.push({ what: `A new step: “${title}”`, now: stepText(step), before: null });
    } else if (stepText(earlier) !== stepText(step) || earlier.requirements.join(',') !== step.requirements.join(',')) {
      changes.push({ what: `The step “${title}” now says`, now: stepText(step), before: stepText(earlier) });
    }
  }
  for (const [title, step] of beforeSteps) {
    if (!afterSteps.has(title)) changes.push({ what: `The step “${title}” is no longer part of it`, now: null, before: stepText(step) });
  }
  const after = (heist.after ?? []).join(',');
  if ((before.after ?? []).join(',') !== after) changes.push({ what: 'What it waits on now says', now: after === '' ? 'nothing' : (heist.after ?? []).join(', '), before: (before.after ?? []).length === 0 ? 'nothing' : (before.after ?? []).join(', ') });
  // The answered cards its briefing carries (its decisions): a new or
  // changed answer is a line, as GC's `planChanges` says it.
  const beforeAnswers = new Map((was.answers ?? []).map((answer) => [answer.key, answer]));
  const nowAnswers = new Map(mockAnswersOf(entry).map((answer) => [answer.key, answer]));
  for (const [key, answer] of nowAnswers) {
    const earlier = beforeAnswers.get(key);
    if (earlier === undefined) changes.push({ what: `A new answer it builds on: “${answer.question}”`, now: answer.answer, before: null });
    else if (earlier.answer !== answer.answer) changes.push({ what: `The answer to “${answer.question}” now says`, now: answer.answer, before: earlier.answer });
  }
  return changes;
}

function heistViews(entry: MockPlan, doc: Doc): PlanBuildJson['heists'] {
  const states = heistStates(entry, doc);
  return doc.build.heists.map((heist) => {
    const handover = handoverOf(entry, heist, doc);
    const was = entry.handed.get(heist.key);
    const base = entry.bases.get(heist.key);
    const state = states.get(heist.key);
    const started = state !== undefined && STARTED.has(state);
    const baseView = base !== undefined
      ? { id: base.handed.entryId, job: base.state === 'merged' ? 'merged' : null }
      : was !== undefined && handover !== 'new' && handover !== 'failed' && started ? { id: was.entryId, job: state === 'merged' ? 'merged' : null } : null;
    return {
      key: heist.key,
      title: heist.title,
      ...(heist.profile === undefined ? {} : { profile: heist.profile }),
      handover,
      entry: handover === 'new' ? null : {
        id: was?.entryId ?? `entry-${heist.key}`,
        state: entryState(state),
        job: state === 'merged' ? 'merged' : null,
      },
      base: baseView,
      changes: changesFor(entry, doc, heist, handover),
      moves: movesOf(entry, doc, heist.key),
      ...(mockAmends(entry, doc, heist.key, handover, state) ? { amend: true as const } : {}),
    };
  });
}

/** The heists whose entries, not started, wait on `key`'s, near or far. */
function movesOf(entry: MockPlan, doc: Doc, key: string): readonly string[] {
  if (!entry.handed.has(key) && !buildHandovers.has(key)) return [];
  const states = heistStates(entry, doc);
  const found = new Set<string>();
  let grew = true;
  while (grew) {
    grew = false;
    for (const heist of doc.build.heists) {
      if (found.has(heist.key) || heist.key === key) continue;
      const handover = handoverOf(entry, heist, doc);
      if (handover !== 'handed-over' && handover !== 'changed') continue;
      if (STARTED.has(states.get(heist.key)!)) continue;
      if (heist.after.some((other) => other === key || found.has(other))) {
        found.add(heist.key);
        grew = true;
      }
    }
  }
  return doc.build.heists.map((heist) => heist.key).filter((other) => found.has(other));
}

/** The heists whose entries, not started, wait on a dropped heist's. */
function droppedMoves(entry: MockPlan, doc: Doc, key: string): readonly string[] {
  const states = heistStates(entry, doc);
  const found = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const heist of doc.build.heists) {
      if (found.has(heist.key) || !entry.handed.has(heist.key) || STARTED.has(states.get(heist.key)!)) continue;
      const was = JSON.parse(entry.handed.get(heist.key)!.heist) as Heist;
      if (was.after.some((other) => other === key || found.has(other))) {
        found.add(heist.key);
        grew = true;
      }
    }
  }
  return doc.build.heists.map((heist) => heist.key).filter((other) => found.has(other));
}

/** What GC says is too large, in its words: a follow-up measured with
 * what changed, and a take-out with its work. */
function limitsOf(entry: MockPlan, doc: Doc): readonly PlanBuildLimitJson[] {
  const titles = new Map(doc.build.heists.map((heist) => [heist.key, heist.title]));
  const holds = 'its briefing needs 161 KiB, and one heist\'s briefing holds at most 160 KiB';
  return buildLimits.map((limit): PlanBuildLimitJson => {
    switch (limit.kind) {
      case 'answers': return { kind: 'answers', heists: doc.build.heists.map((heist) => heist.key), words: 'The answers are too long for a minion to read whole: fold them into the Blueprint.' };
      case 'heist': {
        const key = limit.heists[0] ?? '';
        const dropped = takenOutKey(key);
        if (dropped !== null) {
          const title = `Take out ${droppedTitle(entry, dropped)}`;
          return { kind: 'heist', heists: limit.heists, words: `"${title}" is too much for one minion: ${holds}. Leave it unticked: that work stays as it was built.` };
        }
        const heist = doc.build.heists.find((item) => item.key === key);
        const handover = heist === undefined ? null : handoverOf(entry, heist, doc);
        const hasBase = entry.bases.has(key) || handover === 'started'
          || (heist !== undefined && entry.handed.has(key) && handover !== 'handed-over' && handover !== 'new' && STARTED.has(heistStates(entry, doc).get(key) ?? 'planned'));
        const title = titles.get(key) ?? key;
        return hasBase
          ? { kind: 'heist', heists: limit.heists, words: `"${title}" with what changed since it was built is too much for one minion: ${holds}. Leave its change unticked, so it stays as it was built, or ask Margo to split it into smaller heists, or to shorten what it builds on.` }
          : { kind: 'heist', heists: limit.heists, words: `“${title}” carries too much of the plan for one minion: split it into smaller heists, or shorten what it builds on.` };
      }
      case 'plan': return { kind: 'plan', heists: doc.build.heists.map((heist) => heist.key), words: 'The plan is too long to hand to the minions in one piece: shorten the Blueprint.' };
      case 'blueprint': return { kind: 'blueprint', heists: [], words: 'The Blueprint is too long to put in the repository as one file: shorten it.' };
      case 'approval': return { kind: 'approval', heists: [], words: 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.' };
      case 'setup': return { kind: 'setup', heists: doc.build.heists.map((heist) => heist.key), words: `${doc.build.heists[0]?.title ?? 'A heist'} and the others wait on nothing: one heist sets the new repository up first.` };
    }
  });
}

/** Where the Blueprint's copy goes in the repository. */
function copyPath(entry: MockPlan): string {
  const slug = entry.record.name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-|-$/gu, '') || 'plan';
  return `.gru-command/plans/${slug}-${entry.record.id.replace(/^plan-/u, '').slice(0, 8)}.md`;
}

/** The plans list's build words, as GC's GET /api/plans gives them: null
 * when the newest Blueprint has no build plan, else the status summary. */
function buildSummary(entry: MockPlan): BuildSummary | null {
  const doc = currentDocument(entry);
  if (doc === null || doc.build === null) return null;
  return buildStatus(entry, doc as Doc).summary;
}

/** The notes the owner sent that Margo has not closed, as the route names
 * them: while one waits, nothing of the plan is approved. */
function notesWaiting(entry: MockPlan): readonly { readonly id: string; readonly on: string }[] {
  return entry.notes.filter((note) => note.status === 'sent').map((note) => ({ id: note.id, on: notePartName(note.on.part, note.on.key, note.on.picture?.version) }));
}

function buildView(entry: MockPlan): PlanBuildJson {
  const doc = currentDocument(entry);
  const build = doc?.build ?? null;
  const full = doc === null || build === null ? null : (doc as Doc);
  return {
    planId: entry.record.id,
    revision: entry.blueprint?.revision ?? 0,
    shape: doc?.shape ?? null,
    sha256: build === null ? null : sha256(build),
    repo: repoOf(entry),
    holds: doc === null ? [] : buildHolds(doc, viewQuestions(entry)),
    limits: full === null ? [] : limitsOf(entry, full),
    heists: full === null ? [] : heistViews(entry, full),
    dropped: full === null ? [] : droppedOf(entry, full),
    mergedBy: buildMergedBy,
    notesWaiting: notesWaiting(entry),
    blueprintFile: { path: copyPath(entry), current: build !== null && entry.copyFor === sha256(build) },
    approvals: entry.approvals,
    ...(full === null ? {} : { status: buildStatus(entry, full) }),
    ...(isGamePlan(entry.record) ? { gameDev: true as const, profiles: MOCK_GAME_PROFILES } : {}),
    newRepository: newRepo === null || (repoOf(entry) !== null && (entry.repository?.created ?? null) === null) ? null : repositoryOf(entry),
    agree: agreeOf(entry),
  };
}

// ---------------------------------------------------------------------
// The owner agrees the Blueprint on the page (#808)
// ---------------------------------------------------------------------

/** Versions GC agreed on the owner's press, by plan and the version read:
 * the version it wrote. A second press for one answers with it again. */
const agreedOnPage = new Map<string, number>();

/** The newest version as GC's agree reads it (`AgreeRead`, the ledger's
 * `planBlueprintAgreeable`): an agreed version, or a draft with what keeps
 * it back by an agreed Blueprint's rules (`agreeBlocks`), the cards drawn
 * in the flow answered since it was written (`answersSince`, #808 A2: the
 * view's own `changedSinceBlueprint`, GC's notion), and `redraw` for the
 * dashed step on a card answered since that GC's parse refuses. Null
 * without a Blueprint document. */
function agreeRead(entry: MockPlan): AgreeRead | null {
  const doc = currentDocument(entry);
  if (doc === null) return null;
  const revision = entry.blueprint?.revision ?? 0;
  const archived = entry.record.status === 'archived';
  if (doc.shape === 'agreed') return { revision, archived, shape: 'agreed' };
  const answered = new Set(entry.questions.filter((question) => question.status === 'answered').map((question) => question.key));
  return {
    revision, archived, shape: 'drafting',
    ...agreeBlocks(doc, { cards: entry.questions, openNotes: notesWaiting(entry).map((note) => note.id) }),
    answersSince: viewQuestions(entry).filter((question) => drawnInTheFlow(question) && question.changedSinceBlueprint).map((question) => question.key),
    redraw: (doc.flow?.steps ?? []).some((step) => step.unsure !== null && answered.has(step.unsure)),
  };
}

/** Why the latest version can't be agreed now, with GC's code and words, or
 * null when it can, by GC's one answer (`agreeStanding`,
 * src/plans/build-rules.ts) in GC's words (`agreeRefusal`). A planner turn
 * is not one of them (#808 A1): the press refuses one. Undefined when
 * there is nothing to agree. */
function agreeHeld(entry: MockPlan): { readonly code: string; readonly words: string } | null | undefined {
  const standing = agreeStanding(agreeRead(entry));
  if (standing.kind === 'nothing') return undefined;
  const name = entry.record.name;
  if (standing.kind === 'archived') return { code: 'plan_archived', words: AGREE_WORDS.archived(name) };
  if (standing.kind === 'ready') return null;
  const { draft } = standing;
  const questions = new Map(entry.questions.map((question) => [question.key, question.card.question]));
  const notes = notesWaiting(entry);
  const refusal = agreeRefusal(name, draft.revision, {
    cards: draft.cards.map((key) => questions.get(key) ?? key),
    notes: draft.notes.map((id) => ({ id, on: notes.find((note) => note.id === id)?.on ?? id })),
    answersSince: draft.answersSince.map((key) => questions.get(key) ?? key),
    noBuildPlan: draft.noBuildPlan,
    redraw: draft.redraw,
  });
  if (refusal === null) throw new Error(`mock plan ${entry.record.id}: version ${draft.revision} is held from being agreed, but no rule says why`);
  return refusal;
}

/** The build view's `agree`: null with no Blueprint document or an agreed
 * latest version, else whether it can be agreed and GC's words why not. */
function agreeOf(entry: MockPlan): PlanBuildAgreeJson | null {
  const held = agreeHeld(entry);
  if (held === undefined) return null;
  return held === null ? { ready: true, words: null } : { ready: false, words: held.words };
}

/** `POST /api/plans/:id/blueprint/agree`, in the contract's order (#808
 * A4): the body (the owner alone, the version read named as the approval
 * names it), archived (the view's words), no document, a version too
 * high, pressed again or already agreed (200, even while a turn runs: a
 * retry after a lost reply), a planner turn, a newer version, the agree
 * rules, the build plan's sha256. GC writes the next version, that
 * document with `shape: "agreed"`, with a line in the conversation, and
 * starts no turn; its ledger events reach every open page as `plan`, as
 * here. The same press again writes nothing. */
function agreeBlueprint(entry: MockPlan, body: Record<string, unknown>): { readonly revision: number } {
  const input = readAgreeBody(body);
  if (isAgreeBodyRefusal(input)) throw new BuildRefusal(input.status, input.code, input.words);
  const { revision } = input;
  const name = entry.record.name;
  if (entry.record.status === 'archived') throw new Refusal(409, 'plan_archived', AGREE_WORDS.archived(name));
  const doc = currentDocument(entry);
  if (doc === null) throw new BuildRefusal(409, 'agree_no_blueprint', AGREE_WORDS.noBlueprint(name));
  const latest = entry.blueprint?.revision ?? 0;
  if (revision > latest) throw new BuildRefusal(400, 'plan_invalid', AGREE_WORDS.noVersion(name, revision, latest));
  if (revision === latest - 1 && agreedOnPage.get(`${entry.record.id}:${revision}`) === latest) return { revision: latest };
  if (revision === latest && doc.shape === 'agreed') return { revision: latest };
  if (running !== null) throw new BuildRefusal(409, 'planner_working', AGREE_WORDS.plannerWorking(plans.get(running)?.record.name ?? name));
  if (revision < latest) throw new BuildRefusal(409, 'build_stale', AGREE_WORDS.stale(revision, latest, doc.shape === 'agreed'), { revision: latest, changes: [] });
  const held = agreeHeld(entry);
  if (held !== null && held !== undefined) throw new BuildRefusal(409, held.code, held.words);
  if (doc.build === null || sha256(doc.build) !== input.sha256) throw new BuildRefusal(409, 'build_changed', AGREE_WORDS.changed(latest));
  // The version read, unchanged, agreed: no turn of Margo's starts.
  const next = latest + 1;
  entry.blueprint = { planId: entry.record.id, revision: next, createdAt: now(), format: 2, document: { ...doc, shape: 'agreed' } };
  entry.revisions.push(entry.blueprint);
  entry.record = { ...entry.record, blueprintRevision: next };
  agreedOnPage.set(`${entry.record.id}:${revision}`, next);
  record(entry, 'notice', AGREE_WORDS.agreed(name, latest, next), null);
  touch(entry);
  // GC's ledger events become `plan` on every open page's stream.
  emit(entry, { type: 'plan' });
  return { revision: next };
}

// A plan without a repository (new-repository mode), as GC's routes answer
// ---------------------------------------------------------------------

const MOCK_ACCOUNT = 'mona';

/** The host's reason a set-up CI job never started, in GC's GitHub words. */
function mockCiNote(reason: 'billing' | 'minutes' | 'identity' | 'no-runner', full: string): string {
  const cannot = "so the set-up heist's CI can't run";
  switch (reason) {
    case 'billing':
      return `GitHub didn't start the job for ${full}: the account's payments failed or its spending limit needs raising, ${cannot}. In GitHub, open Settings → Billing and plans and fix the payment or raise the spending limit, then run the workflow again.`;
    case 'minutes':
      return `GitHub didn't start the job for ${full}: the account has used its Actions minutes or reached its usage limit, ${cannot}. In GitHub, open Settings → Billing and plans to add minutes or raise the spending limit, then run the workflow again.`;
    case 'identity':
      return `GitHub didn't start the job for ${full}: the account still has to verify its identity (or add a payment method), ${cannot}. In GitHub, follow the verification banner or open Settings → Billing and plans and verify the account, then run the workflow again.`;
    case 'no-runner':
      return `GitHub didn't start the job for ${full}: no runner is available for it, ${cannot}. In GitHub, check the repository's runner settings (Settings → Actions → Runners), then run the workflow again.`;
  }
}

function repositoryOf(entry: MockPlan): NonNullable<MockPlan['repository']> {
  const suggested = entry.record.name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 64) || 'new-project';
  entry.repository ??= { suggested, creating: null, failure: null, created: null };
  return entry.repository;
}

/** GC's notes when it could not read the organisations whole, word for
 * word (src/plans/new-repo.ts, `listNotes`): the sign-in can't read them
 * (a command to run) or GitHub didn't list them just now (none), and GC
 * offers the account alone; or the list stands but may be short: GitHub
 * left out organisations that require single sign-on, or GC read only the
 * first 100. */
type MockOwnersNote = 'hidden' | 'unlisted' | 'sso' | 'cut';
const MOCK_OWNERS_NOTES: Readonly<Record<MockOwnersNote, string>> = {
  hidden: "GC can't see your organisations on GitHub: gh's sign-in may not read them. To create the repository in one of them, run `gh auth refresh -h github.com -s read:org`, then check again.",
  unlisted: `GitHub didn't list your organisations just now, so GC offers only ${MOCK_ACCOUNT}'s own account: check again to see them.`,
  sso: "GitHub left out organisations that require single sign-on, since gh's sign-in isn't authorised for them: for each, sign in at https://github.com/orgs/<organisation>/sso, then run `gh auth refresh -h github.com` and check again.",
  cut: 'GC read only the first 100 of your organisations on GitHub, so one you belong to may be missing from the list.',
};
const isMockOwnersNote = (note: string): note is MockOwnersNote => Object.hasOwn(MOCK_OWNERS_NOTES, note);

/** By name, case aside, as GC sorts them (`byOwnerName`). */
function byOwnerName(a: string, b: string): number {
  const left = a.toLowerCase();
  const right = b.toLowerCase();
  if (left !== right) return left < right ? -1 : 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Who a new repository can belong to on GitHub, as GC lists them (#805):
 * the account first, then its organisations by name, case aside. A note
 * means GC couldn't read them: the account alone. `keep` is a pinned owner,
 * offered even when the list no longer holds it. */
function mockOwners(keep: string | null): { readonly owners: readonly PlanRepoOwnerJson[]; readonly note: string | null } {
  const note = newRepo?.ownersNote ?? null;
  const orgs = note === 'hidden' || note === 'unlisted' ? [] : [...(newRepo?.orgs ?? [])];
  if (keep !== null && keep !== MOCK_ACCOUNT && !orgs.includes(keep)) orgs.push(keep);
  return {
    owners: [{ owner: MOCK_ACCOUNT, kind: 'account' }, ...orgs.sort(byOwnerName).map((owner) => ({ owner, kind: 'organisation' as const }))],
    note: note === null ? null : MOCK_OWNERS_NOTES[note],
  };
}

/** GC's words for an owner it does not offer (`ownerRefusal`). */
function ownerRefusalWords(owner: string): string {
  return `GC doesn't create repositories under ${owner} on GitHub: choose one of the owners it offers.`;
}

/** GC's words for another owner than the one a started repository is
 * pinned to (`pinnedProblem`). */
function pinnedOwnerWords(name: string, pinned: string): string {
  const asked = pinned === MOCK_ACCOUNT ? `as ${MOCK_ACCOUNT}` : `under ${pinned}, as ${MOCK_ACCOUNT}`;
  return `GC already asked GitHub for ${name} ${asked}: put it under ${pinned} again, or use another name.`;
}

/** As GC answers the check (#805, contract A1, A2): no owner asked means
 * the owner of GC's marker for this name, else the account; an owner it
 * does not offer comes back as null; under a pin, the pinned owner alone
 * and no note. The name's shape first, as GC checks it. */
function repoCheck(entry: MockPlan, name: string, host: string | null, wanted: string | null): PlanRepoCheckJson {
  const marker = repoMarkers.get(markerKey(entry.record.id, name)) ?? null;
  const pinned = marker?.remote === true ? marker.owner : null;
  const listed = mockOwners(pinned);
  const owners = pinned === null ? listed.owners : listed.owners.filter((choice) => choice.owner === pinned);
  const asked = wanted ?? marker?.owner ?? MOCK_ACCOUNT;
  const owner = owners.some((choice) => choice.owner === asked) ? asked : null;
  const base = {
    name, host: 'github.com', kind: 'github' as const, account: MOCK_ACCOUNT, hosts: [{ host: 'github.com', kind: 'github' as const, account: MOCK_ACCOUNT, problem: null }],
    owner, owners, ownersNote: pinned === null ? listed.note : null,
  };
  const no = (words: string): PlanRepoCheckJson => ({ ...base, ready: false, words });
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/u.test(name)) return no('A repository name is lowercase letters, digits and dashes, at most 64, starting and ending with a letter or digit: change the name to fit.');
  if (host !== null && host !== 'github.com') return { ...base, host: null, kind: null, account: null, owner: null, owners: [], ownersNote: null, ready: false, words: `GC doesn't create repositories on ${host}: choose one of the hosts it offers.` };
  if (owner === null) return no(pinned !== null && listed.owners.some((choice) => choice.owner === asked) ? pinnedOwnerWords(name, pinned) : ownerRefusalWords(asked));
  if (MANAGED_REPOS.includes(name)) return no(`${name} is one of GC's repositories already. Choose another name.`);
  if (newRepo?.noWorkflow === true) return no("gh's sign-in can't push the CI file a new repository needs: run `gh auth refresh -h github.com -s workflow`, then check again.");
  if (pinned === null && newRepo?.taken.has(name) === true) return no(`${name} is taken on GitHub (${owner}/${name}). Choose another name.`);
  const where = owner === MOCK_ACCOUNT ? `GitHub as ${MOCK_ACCOUNT}` : `GitHub under ${owner}, as ${MOCK_ACCOUNT}`;
  return {
    ...base, ready: true,
    words: pinned !== null ? `GC will finish the private repository ${name} it started on ${where}, when you approve.` : `GC will create a private repository, ${name}, on ${where}, when you approve.`,
  };
}

/** Why the press refuses `owner` at its check step, as GC does: one it does
 * not offer (with the list's note), or another than the pinned one. */
function mockPressRefusal(name: string, owner: string, marker: { readonly owner: string; readonly remote: boolean } | null): string | null {
  const pinned = marker?.remote === true ? marker.owner : null;
  const listed = mockOwners(pinned);
  if (!listed.owners.some((choice) => choice.owner === owner)) return listed.note === null ? ownerRefusalWords(owner) : `${ownerRefusalWords(owner)} ${listed.note}`;
  return pinned !== null && owner !== pinned ? pinnedOwnerWords(name, pinned) : null;
}

/** Each step in turn, a pause apart; a failure the test asked for at its
 * step, recorded for the page and FOR YOU, nothing handed over. */
async function createRepo(entry: MockPlan, sent: unknown): Promise<void> {
  if (newRepo === null || repoOf(entry) !== null) throw new Refusal(400, 'plan_invalid', 'this plan takes no repository');
  const wanted = sent as { name?: unknown; host?: unknown; owner?: unknown };
  if (typeof wanted?.name !== 'string' || typeof wanted.host !== 'string' || (wanted.owner !== undefined && typeof wanted.owner !== 'string')) throw new Refusal(400, 'plan_invalid', 'repository is { name, host, owner? }');
  const { name, host } = wanted as { name: string; host: string };
  // No owner: the owner of GC's marker for this name, else the account (#805, A2).
  const key = markerKey(entry.record.id, name);
  const marker = repoMarkers.get(key) ?? null;
  const owner = typeof wanted.owner === 'string' ? wanted.owner : marker?.owner ?? MOCK_ACCOUNT;
  const repository = repositoryOf(entry);
  const startedAt = now();
  const mode = newRepo;
  try {
    for (const step of ['check', 'folder', 'commit', 'remote', 'private', 'push', 'config', 'manage'] as const) {
      repository.creating = { approvalId: 'v-mock', name, host, step, startedAt };
      await wait(mode.slowMs);
      const failing = mode.fail;
      const takenNow = step === 'remote' && mode.taken.has(name);
      // An owner GC does not offer: refused at the check, nothing made.
      const refused = step === 'check' ? mockPressRefusal(name, owner, marker) : null;
      if (failing?.step === step || takenNow || refused !== null) {
        if (refused === null) mode.fail = null;
        const words = refused ?? (takenNow ? `${name} is taken on GitHub (${owner}/${name}). Choose another name.` : failing!.words);
        // Past the remote step the repository is on GitHub: it stays.
        const past = ['private', 'push', 'config', 'manage'].indexOf(step);
        const finish = step === 'private' ? 'make it private there, then Try again finishes it.' : 'Try again finishes it.';
        const stays = takenNow || refused !== null || past < 0
          ? null
          : `${name} is on GitHub now, ${step === 'private' ? 'public' : 'private'} and ${past >= 2 ? 'with only its first page' : 'empty'}: ${finish} With another name it stays there as it is, since GC never deletes a repository; you can delete it on GitHub, in its Settings, under Danger Zone.`;
        repository.failure = { approvalId: 'v-mock', name, host, step, words, stays, failedAt: now() };
        touch(entry);
        throw new BuildRefusal(409, 'build_repository', words, { step, name, host });
      }
      // GC's marker: written with its folder, pinned once the host has it.
      if (step === 'folder') repoMarkers.set(key, { owner, remote: repoMarkers.get(key)?.remote ?? false });
      if (step === 'remote') repoMarkers.set(key, { owner, remote: true });
    }
  } finally {
    repository.creating = null;
  }
  repository.failure = null;
  repoMarkers.delete(key);
  const ci = mode.ciOff
    ? `GitHub Actions is off for ${owner}/${name}, so its CI can't run and the set-up heist can't pass: turn Actions on in ${owner}/${name}'s Settings, under Actions → General.`
    : null;
  repository.created = { approvalId: 'v-mock', name, host, account: MOCK_ACCOUNT, owner, url: `https://github.com/${owner}/${name}.git`, createdAt: now(), ci };
  entry.record = { ...entry.record, repo: name };
  touch(entry);
}

/** Why GC could not create a plan's repository, for the board's FOR YOU row. */
export function planRepoFailure(id: string): { readonly name: string; readonly words: string; readonly failedAt: string } | null {
  const failure = plans.get(id)?.repository?.failure ?? null;
  return failure === null ? null : { name: failure.name, words: failure.words, failedAt: failure.failedAt };
}

/** A refusal the test asked for, in GC's own words. */
function askedRefusal(entry: MockPlan, code: string): BuildRefusal {
  const name = entry.record.name;
  const latest = entry.blueprint?.revision ?? 0;
  const firstHeist = currentDocument(entry)?.build?.heists[0]?.title ?? 'Quick add';
  switch (code) {
    case 'planner_working': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.plannerWorking(name));
    case 'build_no_repository': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.noRepository(name));
    case 'build_not_ready': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.draft(name, latest));
    // The queue moved under the press: the route names the heists.
    case 'build_stale': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.queueMoved([firstHeist]), { heists: [currentDocument(entry)?.build?.heists[0]?.key ?? 'quick-add'], revision: latest, changes: [] });
    // A newer version (its own control, so both are drawn).
    case 'build_newer': return new BuildRefusal(409, 'build_stale', BUILD_REFUSAL_WORDS.stale(latest, latest + 1, 'she changed Live updates'), { revision: latest + 1, changes: [] });
    case 'build_changed': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.changed(latest));
    case 'build_overtaken': return new BuildRefusal(409, code, BUILD_REFUSAL_WORDS.overtaken(name));
    case 'build_owner_only': {
      // What the route says to a body that is not from the Plan page.
      const body = readApproveBody({});
      return isBodyRefusal(body) ? new BuildRefusal(body.status, body.code, body.words) : new BuildRefusal(403, code, '');
    }
    case 'build_selection': return new BuildRefusal(409, code, 'Quick add waits on Shared list and Barcode scanning: tick Shared list and Barcode scanning too, or approve them first.');
    case 'build_held': {
      const sign = entry.questions.find((question) => question.key === 'sign-in');
      const hold: BuildHold = { key: 'sign-in', reason: 'waiting', steps: [{ id: 'sign-in', title: 'Sign in' }], wholePlan: false, heists: ['barcode-scanning'] };
      const held = heldRefusal([hold], [], new Set(['barcode-scanning']), () => sign?.card.question ?? 'How do you two sign in?', new Map([['barcode-scanning', 'Barcode scanning']]));
      return new BuildRefusal(409, code, held!.words, { holds: [hold] });
    }
    case 'build_too_large': return new BuildRefusal(413, code, BUILD_REFUSAL_WORDS.approvalTooLarge());
    case 'build_interrupted': return new BuildRefusal(503, code, BUILD_REFUSAL_WORDS.interrupted());
    default: return new BuildRefusal(409, code, `GC refused the approval (${code}).`);
  }
}

/** The approval id of a body, as the route makes it: the version, and a
 * digest of what was ticked and the approval it follows. */
function approvalIdOf(input: ApproveBody, after: string | null): string {
  const what = JSON.stringify({
    after, blueprintFile: input.blueprintFile, selected: [...input.selected].sort(), sha256: input.sha256,
    ...(input.decision === undefined ? {} : { decision: { key: input.decision.key, optionId: input.decision.optionId, note: input.decision.note, cardRevision: input.decision.cardRevision } }),
  });
  return `v${input.revision}-${createHash('sha256').update(what).digest('hex').slice(0, 16)}`;
}

/** A board decision checked against the plan's cards and build plan (#745),
 * as GC's hand-off checks it. */
function verifyMockBoardDecision(entry: MockPlan, decision: NonNullable<ApproveBody['decision']>, build: BuildPlan): { readonly index: number; readonly question: PlanQuestionJson; readonly releases: readonly string[] } {
  const index = entry.questions.findIndex((question) => question.key === decision.key);
  const question = entry.questions[index];
  if (question === undefined || question.card.kind !== 'options' || question.card.board === undefined) {
    throw new BuildRefusal(400, 'plan_invalid', `decision.key must name a decision board of this plan: "${decision.key}" is no board card`);
  }
  if (question.status === 'withdrawn') throw new BuildRefusal(409, 'question_withdrawn', `question "${decision.key}" was withdrawn and no longer needs an answer`);
  if (question.cardRevision !== decision.cardRevision) {
    throw new BuildRefusal(409, 'question_changed',
      `question "${decision.key}" is not the card that was shown (it is at revision ${question.cardRevision}, not ${decision.cardRevision}): show the card as it is now and answer that`);
  }
  if (!question.card.options.some((option) => option.id === decision.optionId)) {
    throw new BuildRefusal(400, 'plan_invalid', `decision.optionId must be one of: ${question.card.options.map((option) => option.id).join(', ')}`);
  }
  const releases = question.card.board.releases;
  const unknown = releases.filter((key) => !build.heists.some((heist) => heist.key === key));
  if (unknown.length > 0) {
    throw new BuildRefusal(409, 'plan_board_releases',
      `the board "${question.card.question}" releases ${unknown.map((key) => `"${key}"`).join(', ')}, which this build plan has no heist for: ask Margo to reword the board, or answer it again`);
  }
  return { index, question, releases };
}

/** The pipeline's state of a heist's entry, as GC's build view gives it. */
function entryState(state: HeistState | undefined): NonNullable<PlanBuildJson['heists'][number]['entry']>['state'] {
  switch (state) {
    case undefined:
    case 'planned':
    case 'waiting':
    case 'held':
      return 'waiting';
    case 'queued': return 'ready';
    case 'failed': return 'failed';
    default: return 'admitted';
  }
}

/** The approval, as GC's route takes it: its body read and refused as the
 * route reads and refuses it, its ticks judged by the shared rules
 * (src/plans/build-rules.ts), and handing over what was ticked and what
 * moves with it, cancelling what was replaced or dropped. */
function approveBuild(entry: MockPlan, body: Record<string, unknown>): PlanBuildApprovedJson {
  const read = readApproveBody(body);
  if (isBodyRefusal(read)) throw new BuildRefusal(read.status, read.code, read.words);
  if (refuseNext !== null) {
    const code = refuseNext;
    refuseNext = null;
    throw askedRefusal(entry, code);
  }
  const name = entry.record.name;
  if (running !== null) throw new BuildRefusal(409, 'planner_working', BUILD_REFUSAL_WORDS.plannerWorking(name));
  planning(entry);
  if (repoOf(entry) === null) throw new BuildRefusal(409, 'build_no_repository', BUILD_REFUSAL_WORDS.noRepository(name));
  const view = buildView(entry);
  const doc = currentDocument(entry);
  const latest = entry.blueprint?.revision ?? 0;
  const last = entry.approvals.at(-1);
  // The same approval sent again: it went through already, unless a heist
  // of it failed since; then what failed goes again.
  const same = last !== undefined && last.approvalId === approvalIdOf(read, entry.approvals.at(-2)?.approvalId ?? null);
  const full = doc as Doc;
  const failedSince = same && full.build !== null && last.selected.some((key) => view.heists.find((heist) => heist.key === key)?.handover === 'failed');
  if (same && !failedSince) {
    // Its own entries, as the pipeline sees them now.
    const handed = (entry.handedBy.get(last.approvalId) ?? []).map((item) => ({ ...item, state: view.heists.find((heist) => heist.key === item.key)?.entry?.state ?? item.state }));
    return { approval: last, handedOver: handed, cancelled: [], again: true, words: alreadyWords(name) };
  }
  if (read.revision > latest) throw new BuildRefusal(400, 'plan_invalid', BUILD_REFUSAL_WORDS.noVersion(name, read.revision, latest));
  if (read.revision < latest) {
    const before = entry.revisions.find((revision) => revision.revision === read.revision);
    const changed = before?.format === 2 && doc !== null ? versionChanges(before.document, doc) : { words: 'the Blueprint changed', changes: [] };
    throw new BuildRefusal(409, 'build_stale', BUILD_REFUSAL_WORDS.stale(read.revision, latest, changed.words), { revision: latest, changes: changed.changes });
  }
  if (doc?.shape !== 'agreed' || doc.build === null) throw new BuildRefusal(409, 'build_not_ready', BUILD_REFUSAL_WORDS.draft(name, latest));
  const waiting = notesWaiting(entry);
  if (waiting.length > 0) throw new BuildRefusal(409, 'build_not_ready', BUILD_REFUSAL_WORDS.notesWaiting(waiting), { notes: waiting.map((note) => note.id) });
  const sha = sha256(full.build);
  if (read.sha256 !== sha) throw new BuildRefusal(409, 'build_changed', BUILD_REFUSAL_WORDS.changed(latest));
  // An open or parked board whose released heists left the build plan is a
  // loud refusal (#745), never a silent hold loss.
  for (const question of entry.questions) {
    if (question.status !== 'open' || question.card.kind !== 'options' || question.card.board === undefined) continue;
    const unknown = question.card.board.releases.filter((key) => !full.build.heists.some((heist) => heist.key === key));
    if (unknown.length > 0) {
      throw new BuildRefusal(409, 'plan_board_releases',
        `the board "${question.card.question}" releases ${unknown.map((key) => `"${key}"`).join(', ')}, which this build plan has no heist for: ask Margo to reword the board, or answer it again`);
    }
  }
  const boardDecisionInput = read.decision;
  const decisionCheck = boardDecisionInput === undefined ? null : verifyMockBoardDecision(entry, boardDecisionInput, full.build);
  const previewQuestions = boardDecisionInput === undefined || decisionCheck === null
    ? viewQuestions(entry)
    : viewQuestions(entry).map((question) => question.key === boardDecisionInput.key
      ? { ...question, status: 'answered' as const, answer: { kind: 'option' as const, optionId: boardDecisionInput.optionId }, note: boardDecisionInput.note, changedSinceBlueprint: false }
      : question);
  const byKey = new Map(full.build.heists.map((heist) => [heist.key, heist]));
  const titles = new Map(full.build.heists.map((heist) => [heist.key, heist.title]));
  const droppedNow = droppedOf(entry, full);
  const takeOutIds = new Set(droppedNow.filter((heist) => heist.started && !heist.takeOut).map((heist) => takeOutHeistId(heist.key)));
  const unknown = read.selected.filter((key) => !byKey.has(key) && !takeOutIds.has(key));
  const unknownTakeOuts = unknown.filter((key) => takenOutKey(key) !== null);
  const unknownHeists = unknown.filter((key) => takenOutKey(key) === null);
  if (unknownHeists.length > 0) throw new BuildRefusal(400, 'plan_invalid', BUILD_REFUSAL_WORDS.unknownHeists(latest, unknownHeists));
  if (unknownTakeOuts.length > 0) {
    const keys = unknownTakeOuts.map((key) => takenOutKey(key)!);
    const names = keys.map((key) => droppedTitle(entry, key));
    throw new BuildRefusal(409, 'build_stale', BUILD_REFUSAL_WORDS.alreadyTakingOut(names), { heists: keys, revision: latest, changes: [] });
  }
  const holdsNow = buildHolds(full, previewQuestions);
  const limits = limitsOf(entry, full);
  // A board's press, by the rule the route reads; sent again, its choice is
  // in the hand-overs already.
  const board = boardDecisionInput === undefined || decisionCheck === null ? null : { key: boardDecisionInput.key, releases: decisionCheck.releases };
  const pressView = { ...view, holds: holdsNow, limits };
  const press = board === null ? null : decisionCheck!.question.status === 'answered' ? boardPress(full, full.build, pressView, board) : openBoardPress(full, full.build, pressView, board);
  const facts = press?.facts ?? buildFactsOf(full.build, { ...view, holds: [], limits: [] }, true);
  const asked = new Set(same ? read.selected.filter((key) => takenOutKey(key) !== null || facts.standing.get(key)?.handover !== 'handed-over') : read.selected);
  const ticked = new Set([...asked, ...(press?.ticks ?? [])]);
  const copyWanted = read.blueprintFile && !view.blueprintFile.current;
  const effect = approvalEffect(facts, ticked, copyWanted, boardDecisionInput !== undefined);
  if (effect.refusal !== null) throw new BuildRefusal(409, effect.refusal.code, effect.refusal.words, effect.refusal.heists.length === 0 ? {} : { heists: effect.refusal.heists });
  const goingKeys = new Set([...effect.going, ...effect.takeOuts.map(takeOutHeistId)]);
  const holds = press?.holds ?? holdsNow;
  const held = heldRefusal(holds, limits.filter((limit) => limit.kind !== 'blueprint' && limit.kind !== 'approval'), goingKeys, (key) => entry.questions.find((question) => question.key === key)?.card.question ?? key, titles);
  const copyLimit = copyWanted ? limits.find((limit) => limit.kind === 'blueprint') : undefined;
  if (held !== null || copyLimit !== undefined) {
    throw new BuildRefusal(409, 'build_held', [held?.words ?? '', copyLimit === undefined ? '' : BUILD_REFUSAL_WORDS.copyHeld(copyLimit.words)].filter(Boolean).join(' '), {
      holds: holds.filter((hold) => hold.heists.some((key) => goingKeys.has(key))).map((hold) => ({ ...hold, heists: hold.heists.filter((key) => goingKeys.has(key)) })),
      limits: limits.filter((limit) => limit.heists.some((key) => goingKeys.has(key)) || limit === copyLimit),
    });
  }
  if (press !== null) {
    if (press.blocked.size > 0) {
      throw new BuildRefusal(409, 'build_selection', [...press.blocked].map(([key, why]) => `${titles.get(key) ?? key}: ${why}`).join(' '), { heists: [...press.blocked.keys()] });
    }
    const missing = board!.releases.filter((key) => ['build', 'again'].includes(tickKind(facts, key) ?? '') && !asked.has(key));
    if (missing.length > 0) {
      const names = missing.map((key) => titles.get(key) ?? key);
      throw new BuildRefusal(409, 'build_selection',
        `${joinNames(names)} ${missing.length === 1 ? 'waits' : 'wait'} on the board's choice: tick ${missing.length === 1 ? 'it' : 'them'} too, so the choice and ${missing.length === 1 ? 'its heist' : 'its heists'} go together.`,
        { heists: missing });
    }
  }
  // What another open board still decides waits in its new entry (#819).
  const decidedElsewhere = new Set(holdsNow.filter((hold) => hold.board === true && hold.key !== board?.key).flatMap((hold) => hold.heists));
  const dropped = droppedOf(entry, full).filter((heist) => !heist.started);
  const replaced = effect.going.filter((key) => entry.handed.has(key) && ['changed', 'handed-over'].includes(facts.standing.get(key)?.handover ?? 'new'));
  const failedAgain = effect.ticked.filter((key) => facts.standing.get(key)?.handover === 'failed').map((key) => titles.get(key)!);
  let boardDecision: { readonly key: string; readonly optionId: string; readonly note: string | null; readonly says: string } | undefined;
  if (boardDecisionInput !== undefined && decisionCheck !== null) {
    const card = decisionCheck.question.card;
    const already = decisionCheck.question.status === 'answered' && decisionCheck.question.answer?.kind === 'option'
      && decisionCheck.question.answer.optionId === boardDecisionInput.optionId && decisionCheck.question.note === boardDecisionInput.note;
    if (!already) {
      const previous = entry.questions[decisionCheck.index]!;
      const next: PlanQuestionJson = {
        ...previous, status: 'answered', answer: { kind: 'option', optionId: boardDecisionInput.optionId }, note: boardDecisionInput.note,
        answeredBy: 'owner', answeredAt: now(), parkedAt: null,
      };
      entry.questions[decisionCheck.index] = next;
      entry.approvedBoardAnswers = { ...(entry.approvedBoardAnswers ?? {}), [boardDecisionInput.key]: next.answeredAt! };
      boardHistoryPush(entry, boardDecisionInput.key, {
        kind: 'answered', at: next.answeredAt!, cardRevision: next.cardRevision, by: 'owner', optionId: boardDecisionInput.optionId,
        note: boardDecisionInput.note, says: describeCardAnswer(next.card, next.answer!), changed: previous.status === 'answered',
      });
    }
    boardDecision = {
      key: boardDecisionInput.key, optionId: boardDecisionInput.optionId, note: boardDecisionInput.note,
      says: describeCardAnswer(card, { kind: 'option', optionId: boardDecisionInput.optionId }),
    };
  }
  const approval: PlanBuildApprovalJson = {
    approvalId: approvalIdOf(read, last?.approvalId ?? null), planId: entry.record.id, revision: latest, sha256: sha,
    selected: [...effect.ticked, ...effect.takeOuts.map(takeOutHeistId)], moved: effect.moved, cancelled: [...replaced, ...dropped.map((heist) => heist.key)],
    blueprintFile: effect.copy, repo: repoOf(entry)!, after: last?.approvalId ?? null,
    ...(boardDecision === undefined ? {} : { boardDecision }),
    approvedAt: now(),
  };
  const cancelled = [
    ...replaced.map((key) => ({ key, title: titles.get(key)!, entryId: entry.handed.get(key)!.entryId })),
    ...dropped.map((heist) => ({ key: heist.key, title: heist.title, entryId: heist.entryId })),
  ];
  const amended = new Set(effect.ticked.filter((key) => facts.standing.get(key)?.amend === true));
  for (const key of effect.going) {
    const was = entry.handed.get(key);
    const handover = facts.standing.get(key)?.handover;
    if (amended.has(key)) {
      // A held conflict job is amended in place: its entry stays, and its
      // identity becomes this version's.
      if (was !== undefined) {
        const heist = byKey.get(key)!;
        const slice = mockSliceOf(full, heist);
        entry.handed.set(key, { ...was, heist: JSON.stringify(heist), identity: mockHeistIdentity(full, heist), ...slice, answers: mockAnswersOf(entry), title: titles.get(key)!, revision: latest });
      }
      buildStates.set(key, 'working');
      entry.conflictHeld.delete(key);
      buildHandovers.delete(key);
      buildChanges.delete(key);
      continue;
    }
    if (was !== undefined && handover === 'started') {
      // A change to started work: the started entry becomes the base of a follow-up.
      const baseState = buildStates.get(key) ?? 'working';
      entry.bases.set(key, { handed: was, state: baseState });
      buildStates.delete(key);
    } else if (entry.bases.has(key)) {
      // A change to a waiting follow-up, or a failed follow-up tried again on its base.
      buildStates.delete(key);
    } else if (buildStates.get(key) === 'failed') {
      buildStates.delete(key);
    }
    const change = handover === 'started' || handover === 'changed' || (handover === 'failed' && entry.bases.has(key));
    const heist = byKey.get(key)!;
    const slice = mockSliceOf(full, heist);
    entry.handed.set(key, { heist: JSON.stringify(heist), title: titles.get(key)!, entryId: `entry-${key}-${entry.approvals.length + 1}`, revision: latest, ...(change ? { change: true } : {}), identity: mockHeistIdentity(full, heist), ...slice, answers: mockAnswersOf(entry) });
    buildHandovers.delete(key);
    buildChanges.delete(key);
  }
  for (const heist of dropped) {
    entry.handed.delete(heist.key);
    const at = buildDropped.findIndex((other) => other.key === heist.key);
    if (at >= 0) buildDropped.splice(at, 1);
    entry.bases.delete(heist.key);
  }
  for (const key of effect.takeOuts) {
    buildTakeOuts.add(key);
    buildTakeOutStates.delete(key);
    buildTakeOutRevisions.set(key, latest);
  }
  if (effect.copy) entry.copyFor = sha;
  entry.approvals.push(approval);
  if (boardDecision !== undefined) {
    boardHistoryPush(entry, boardDecision.key, { kind: 'approved', at: approval.approvedAt, approvalId: approval.approvalId, optionId: boardDecision.optionId, note: boardDecision.note, says: boardDecision.says });
  }
  touch(entry);
  emit(entry, { type: 'plan' });
  // The pipeline's states once it has looked: free to start, or waiting.
  const handedOver = [
    ...effect.going.map((key) => ({
      key, title: titles.get(key)!, entryId: entry.handed.get(key)!.entryId || `entry-${key}`,
      state: amended.has(key) ? 'admitted' : (effect.waits.get(key) ?? []).length === 0 && !decidedElsewhere.has(key) ? 'ready' : 'waiting',
    })),
    ...effect.takeOuts.map((key) => {
      const baseState = droppedBaseState(entry, key, droppedNow.find((item) => item.key === key)?.started === true);
      return { key, title: droppedNow.find((item) => item.key === key)?.title ?? titles.get(key) ?? key, entryId: `entry-take-out-${key}`, state: baseState === 'merged' ? 'ready' : 'waiting' };
    }),
  ];
  const own = [...handedOver, ...(effect.copy ? [{ key: 'plan.blueprint', title: BLUEPRINT_FILE_TITLE, entryId: `entry-blueprint-${entry.approvals.length}`, state: 'ready' }] : [])]
    .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  entry.handedBy.set(approval.approvalId, own);
  return {
    approval,
    handedOver: own,
    cancelled,
    again: false,
    words: approvalWords(name, handedOver, effect.copy, cancelled, failedAgain),
  };
}

/** The jobs the mock board holds for the plans' heists, so a heist's link
 * to its job on BUILD opens a row there. */
export function listPlanJobs(repo: string): readonly {
  readonly id: string; readonly repo: string; readonly title: string; readonly status: string; readonly updatedAt: string;
  readonly prUrl: string | null; readonly prState: string | null; readonly baseBranch: string | null; readonly note: string | null;
  readonly rounds: readonly never[]; readonly lane: null; readonly lastAgentActivity: null;
}[] {
  const jobs = new Map<string, ReturnType<typeof listPlanJobs>[number]>();
  for (const entry of plans.values()) {
    if (entry.record.status === 'archived') continue;
    const doc = currentDocument(entry);
    if (doc === null || doc.build === null) continue;
    const full = doc as Doc;
    const status = buildStatus(entry, full);
    for (const heist of status.heists) {
      if (heist.jobId === null || jobs.has(heist.jobId)) continue;
      const title = full.build.heists.find((item) => item.key === heist.key)?.title ?? entry.handed.get(heist.key)?.title ?? buildDropped.find((item) => item.key === heist.key)?.title ?? heist.key;
      const jobStatus = heist.state === 'merged' ? 'merged' : heist.state === 'failed' ? 'done'
        : heist.state === 'with-perkins' || heist.state === 'ready-to-merge' || heist.state === 'merging' ? 'in-review' : 'working';
      jobs.set(heist.jobId, {
        id: heist.jobId, repo, title, status: jobStatus, updatedAt: entry.record.updatedAt,
        prUrl: heist.prUrl, prState: heist.prUrl === null ? null : heist.state === 'merged' ? 'merged' : 'open',
        baseBranch: 'main', note: heist.words, rounds: [], lane: null, lastAgentActivity: null,
      });
    }
  }
  return [...jobs.values()];
}

/** FOR YOU's ready pull requests for the plans' heists, as GC's board
 * projects them (#693 phase 3): a heist ready to merge, with its plan. */
export function listPlanOwnerPrs(repo: string): readonly {
  readonly id: string; readonly jobId: string; readonly jobTitle: string; readonly repo: string; readonly prUrl: string;
  readonly sha: string; readonly checkedAt: string; readonly plan: { readonly id: string; readonly name: string };
}[] {
  const rows: ReturnType<typeof listPlanOwnerPrs>[number][] = [];
  for (const entry of plans.values()) {
    if (entry.record.status === 'archived') continue;
    const doc = currentDocument(entry);
    if (doc === null || doc.build === null) continue;
    const full = doc as Doc;
    for (const heist of buildStatus(entry, full).heists) {
      if (heist.state !== 'ready-to-merge' || heist.jobId === null || heist.prUrl === null) continue;
      const title = full.build.heists.find((item) => item.key === heist.key)?.title ?? entry.handed.get(heist.key)?.title ?? heist.key;
      rows.push({
        id: `owner-pr:${heist.jobId}`, jobId: heist.jobId, jobTitle: title, repo, prUrl: heist.prUrl,
        sha: 'c'.repeat(40), checkedAt: entry.record.updatedAt, plan: { id: entry.record.id, name: entry.record.name },
      });
    }
  }
  return rows;
}

/** Every plan as `GET /api/plans` lists it, newest change first: the
 * board's mock reads the plans' state from here too. */
function conflictChangeOf(entry: MockPlan): { readonly revision: number; readonly key: string; readonly heistKey: string; readonly heistTitle: string } | null {
  const doc = currentDocument(entry);
  if (doc === null || entry.record.status === 'archived') return null;
  const decided = new Set((doc.flow?.steps ?? []).flatMap((step) => step.decidedBy));
  if (decided.size === 0) return null;
  const answers = answersOf(entry);
  for (const question of entry.questions) {
    if (question.card.kind !== 'conflict' || question.status !== 'answered' || question.answer === null || conflictLeftAsIs(question.card, question.answer)) continue;
    if (!decided.has(question.key) || entry.knew[question.key] !== answers[question.key]) continue;
    const meta = entry.conflicts.get(question.key);
    const heistKey = meta?.heistKey ?? 'quick-add';
    const heist = doc.build?.heists.find((candidate) => candidate.key === heistKey);
    const handed = entry.handed.get(heistKey);
    if (heist === undefined) continue;
    if (handed?.identity !== undefined && handed.identity === mockHeistIdentity(doc, heist)) continue;
    if (handoverOf(entry, heist, doc) === 'handed-over') continue;
    return { revision: entry.record.blueprintRevision, key: question.key, heistKey, heistTitle: meta?.heistTitle ?? 'Quick add' };
  }
  return null;
}

export function listPlanSummaries(): readonly PlanSummaryJson[] {
  return [...plans.values()]
    .map((entry): PlanSummaryJson => {
      const open = entry.record.status === 'archived' ? [] : entry.questions.filter((question) => question.status === 'open');
      const waiting = open.filter((question) => question.card.kind !== 'conflict');
      const conflicts = open.filter((question) => question.card.kind === 'conflict').map((question) => ({
        key: question.key, part: question.card.conflict?.part ?? '',
        label: question.card.conflict?.label ?? question.card.conflict?.part ?? '', askedAt: question.askedAt,
      }));
      const build = buildSummary(entry);
      const conflictChange = entry.blueprint?.format === 2 && entry.blueprint.document.shape === 'agreed' && build?.approvable === true ? conflictChangeOf(entry) : null;
      const board = entry.record.status === 'archived' ? undefined : boardSummaryOfPlan(entry.questions);
      return {
        ...withGameMode(entry.record),
        openQuestions: waiting.length,
        oldestWaitingAt: waiting.map((question) => question.askedAt).sort()[0] ?? null,
        shape: entry.blueprint?.format === 2 ? entry.blueprint.document.shape : null,
        build,
        ...(conflicts.length === 0 ? {} : { conflicts }),
        ...(board === undefined ? {} : { boards: [board] }),
        ...(conflictChange === null ? {} : { conflictChange }),
      };
    })
    .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0));
}

/** In-process tests only: the next turn stops at `at` ('read': before she
 * reads the plan; 'write': after, before she writes) until `release`;
 * `reached` resolves when it got there. */
export function pausePlanTurn(at: 'read' | 'write'): { readonly reached: Promise<void>; readonly release: () => void } {
  let reached: () => void = () => undefined;
  let release: () => void = () => undefined;
  const got = new Promise<void>((resolve) => { reached = resolve; });
  const promise = new Promise<void>((resolve) => {
    release = () => {
      pauseReleases.delete(release);
      resolve();
    };
  });
  pauseReleases.add(release);
  pause = { at, reached, promise };
  return { reached: got, release };
}

/** Claim the request when it is a plan route; false lets the mock go on. */
export function handlePlanRequest(req: IncomingMessage, res: ServerResponse, url: URL, token: string): boolean {
  if (url.pathname !== PREFIX && !url.pathname.startsWith(`${PREFIX}/`)) return false;
  if (req.headers.authorization !== `Bearer ${token}`) {
    req.resume();
    json(res, 401, { error: 'unauthorized' });
    return true;
  }
  handle(req, res, url).catch((error: unknown) => {
    if (res.headersSent) return;
    if (error instanceof BuildRefusal) json(res, error.status, { error: error.code, detail: error.message, ...error.details });
    else if (error instanceof Refusal) json(res, error.status, { error: error.code, detail: error.message, ...(error.problems === undefined ? {} : { problems: error.problems }) });
    else json(res, 500, { error: 'plan_failed', detail: String(error) });
  });
  return true;
}

/** The mock's dev-only job conflict report route (#693 phase 6): POST
 * `/api/jobs/:jobId/plan-conflict` with the instance token, the report body
 * `{part, says, instead, proof, proposal?}` and optional `?plan=` (else the
 * newest plan). It reports for a heist whose slice holds the part (else
 * Quick add) through the same card/cap path as `/__plan-conflict`, and
 * answers as the real route does: 201 carded, or 200 for the same report
 * again. Real minions authenticate with their job token; the mock has one
 * token and documents that difference. */
export function handleMockJobPlanConflict(req: IncomingMessage, res: ServerResponse, url: URL, token: string): boolean {
  const match = /^\/api\/jobs\/([^/]+)\/plan-conflict$/u.exec(url.pathname);
  if (match === null) return false;
  if (req.method !== 'POST') {
    req.resume();
    res.writeHead(405, { 'content-type': 'application/json' });
    res.end('{"error":"method_not_allowed"}\n');
    return true;
  }
  if (req.headers.authorization !== `Bearer ${token}`) {
    req.resume();
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end('{"error":"unauthorized"}\n');
    return true;
  }
  const jobId = decodeURIComponent(match[1]!);
  void readBody(req).then((body) => {
    try {
      const wanted = url.searchParams.get('plan');
      const entry = wanted === null ? [...plans.values()].at(-1) : plans.get(wanted);
      if (entry === undefined) throw new Refusal(404, 'plan_not_found', 'the mock has no plan to report a conflict on');
      planning(entry);
      const doc = currentDocument(entry);
      if (doc?.build == null) throw new Refusal(409, 'plan_conflict_not_plan', 'this job holds no slice of a plan with a build plan');
      const part = typeof body['part'] === 'string' ? body['part'] : '';
      const says = typeof body['says'] === 'string' && body['says'].trim() !== '' ? body['says'].trim() : '';
      const instead = typeof body['instead'] === 'string' && body['instead'].trim() !== '' ? body['instead'].trim() : '';
      const proof = typeof body['proof'] === 'string' && body['proof'].trim() !== '' ? body['proof'].trim() : '';
      if (part === '' || says === '' || instead === '' || proof === '') throw new Refusal(400, 'plan_invalid', 'the report needs part, says, instead and proof');
      const heist = doc.build.heists.find((candidate) => {
        const covers = new Set(candidate.covers);
        if (part.startsWith('requirement-')) return covers.has(part.slice('requirement-'.length));
        if (part.startsWith('heist-')) return candidate.key === part.slice('heist-'.length);
        if (part.startsWith('step-')) {
          const step = doc.flow?.steps.find((candidateStep) => candidateStep.id === part.slice('step-'.length));
          return step !== undefined && step.requirements.some((id) => covers.has(id));
        }
        return false;
      }) ?? doc.build.heists[0];
      if (heist === undefined) throw new Refusal(409, 'plan_conflict_part', 'no heist of this plan holds that part');
      const requirement = part.startsWith('requirement-') ? doc.requirements.find((candidate) => candidate.id === part.slice('requirement-'.length)) : undefined;
      const label = part.startsWith('requirement-') ? part.slice('requirement-'.length) : part.replace(/^(?:step|assumption|heist|decision)-/u, '');
      const normalWords = (text: string): string => text.replace(/\s+/gu, ' ').trim();
      // The quote must be the plan part's own words when the part names a requirement:
      // checked before any same-report shortcut.
      if (requirement !== undefined && !normalWords(requirement.text).includes(normalWords(says))) {
        throw new Refusal(400, 'plan_conflict_quote', `"says" is not in ${label} as this heist's briefing gives it: quote the plan's own words exactly (line breaks may differ), so the owner reads what it says`);
      }
      // One card per contradiction: keyed by part and words, never by heist.
      const sameConflict = [...entry.conflicts.values()].find((meta) => meta.part === part && meta.says !== undefined && normalWords(meta.says) === normalWords(says));
      if (sameConflict !== undefined) {
        const question = entry.questions.find((candidate) => candidate.key === sameConflict.key);
        const sameReport = sameConflict.jobId === jobId && sameConflict.heistKey === heist.key && sameConflict.instead === instead && sameConflict.proof === proof;
        json(res, sameReport ? 200 : 201, {
          planId: entry.record.id, key: sameConflict.key, reportId: `${jobId}:${sameConflict.key}`,
          state: question?.status === 'answered' ? 'decided' : question === undefined ? 'waiting' : 'carded',
          again: sameReport, reportsLeft: sameReport ? 2 : 1,
          detail: sameReport ? 'This report is already recorded.' : 'This report joins the card already on the Plan page for the same words.',
        });
        return;
      }
      const key = `conflict-${part.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}-${createHash('sha256').update(`${part}\u0000${normalWords(says)}`).digest('hex').slice(0, 8)}`;
      const meta: MockConflictMeta = { key, part, label, heistKey: heist.key, heistTitle: heist.title, says, instead, proof, jobId };
      const card: PlanCardJson = {
        kind: 'conflict', question: `The plan and the work disagree about ${label}`,
        context: `${heist.title}'s minion found that the plan can't be built as it says here. Margo has not read this yet.`,
        tag: null,
        options: [{ id: 'leave', label: 'Leave the plan as it is', consequence: `If it can't be built as written, ${heist.title} stops and is not merged. Otherwise its minion builds the plan as it says.` }],
        recommendedOption: null, recommendation: null, keep: null,
        conflict: {
          part, label, revision: entry.blueprint?.revision ?? 1, planSays: `${label}: ${requirement?.text ?? says}`,
          ifNothing: `${heist.title} stays stopped at this point, and the heists that wait on it wait. The rest of the build goes on.`,
          turnedOut: null, buildable: null,
          proof: { by: 'minion', title: heist.title, text: proof },
        },
      };
      const state = pushMockConflict(entry, key, card, meta);
      touch(entry);
      emit(entry, { type: 'plan' });
      const detail = state === 'waiting'
        ? 'The report waits for a free place among the conflicts the owner is shown; it is kept and the job can go on with the rest.'
        : 'The report is on the Plan page for the owner; the job can go on with the rest of its slice and is held when its turn ends.';
      json(res, 201, { planId: entry.record.id, key, reportId: `${jobId}:${key}`, state, again: false, reportsLeft: 2, planAnswer: null, decision: null, detail });
    } catch (error) {
      if (error instanceof Refusal) json(res, error.status, { error: error.code, detail: error.message });
      else json(res, 500, { error: 'plan_failed', detail: String(error) });
    }
  });
  return true;
}

/** The test controls: hold, release and fail the planner's next turn; and
 * for the build (#693 phase 3): `/__plan-build-repo?name=` (every plan
 * builds there), `/__plan-build-size?heists=1|5|30` (her build plan from
 * the next version on; `&requirements=7` with one heist: it covers seven,
 * R5 to R7 added), `/__plan-today?shape=none|plain|old` (What is there
 * today from her next version on, a first one included: none, a plain opening with the crew's
 * points under "For the crew:", or only the crew's points), `/__plan-build-state?key=&state=` (what a heist is
 * now; every plan hears it; one no build can be in is refused with 409 and
 * why), `/__plan-build-merged-at?at=&plan=` (when a plan's last heist
 * merged, every plan's with no plan: its done time), `/__plan-build-refuse?code=` (the next
 * approval is refused so), `/__plan-build-handover?key=&handover=` (how a
 * heist stands against what was handed over), `/__plan-build-drop?key=&title=&started=1`
 * (a heist a newer version dropped), `/__plan-build-limit?kind=&heists=a,b`
 * (what is too large), `/__plan-build-merged-by?who=owner|gc` (who
 * merges the pull requests), `/__plan-build-ci?reason=billing|minutes|identity|no-runner`
 * (the host reason the set-up heist's CI never started) and `/__plan-draft-next`
 * (her next version is a draft of a change, not agreed); Challenge's
 * controls hold and release its readers or stop the next ones at a limit. */
export function planControl(path: string, query: URLSearchParams = new URLSearchParams()): boolean {
  if (path === '/__plan-conflict-held') {
    const wanted = query.get('plan');
    const entry = wanted === null ? [...plans.values()].at(-1) : plans.get(wanted);
    if (entry === undefined) throw new Error('/__plan-conflict-held needs a plan: create one first or name ?plan=');
    const key = query.get('key');
    if (key === null || key === '') throw new Error('/__plan-conflict-held needs ?key=<heist key>');
    const reason = query.get('reason');
    if (reason === null || query.get('clear') === '1') entry.conflictHeld.delete(key);
    else entry.conflictHeld.set(key, reason);
    touch(entry);
    emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-conflict') {
    const wanted = query.get('plan');
    const entry = wanted === null ? [...plans.values()].at(-1) : plans.get(wanted);
    if (entry === undefined) throw new Error('/__plan-conflict needs a plan: create one first or name ?plan=');
    const doc = currentDocument(entry);
    const part = query.get('part') ?? 'requirement-R3';
    const label = query.get('label') ?? (part.startsWith('requirement-') ? part.slice('requirement-'.length) : part);
    const heistKey = query.get('heistKey') ?? 'quick-add';
    const heistTitle = query.get('heistTitle') ?? 'Quick add';
    const requirement = part.startsWith('requirement-') && doc !== null ? doc.requirements.find((candidate) => candidate.id === label) : undefined;
    const says = query.get('says') ?? requirement?.text ?? 'The plan says this.';
    const key = query.get('key') ?? `conflict-${part.toLowerCase().replace(/[^a-z0-9]+/gu, '-')}-mock`;
    if (entry.questions.some((question) => question.key === key) || entry.waitingConflicts.some((conflict) => conflict.key === key)) {
      throw new Error(`/__plan-conflict: this plan already has a conflict "${key}"`);
    }
    const turnedOut = query.get('turnedOut');
    const recommendation = query.get('recommendation');
    const buildable = query.get('buildable');
    // A card Margo has not read is GC's fallback: context says so, no pick,
    // only "Leave the plan as it is". Her reading fills buildable, a pick,
    // her reason and at least one option of her own beside Leave.
    const hasRead = turnedOut !== null || recommendation !== null || buildable !== null;
    const readBuildable = hasRead ? (buildable === null ? true : buildable === 'true') : null;
    const readRecommendation = hasRead ? (recommendation ?? 'Change this part of the plan to match what is so.') : null;
    const leave = {
      id: 'leave', label: 'Leave the plan as it is',
      consequence: `If it can't be built as written, ${heistTitle} stops and is not merged. Otherwise its minion builds the plan as it says.`,
    };
    const options = hasRead
      ? [
        { id: 'adjust-plan', label: 'Adjust this part of the plan', consequence: 'Change this part of the plan to match what is so.' },
        leave,
      ]
      : [leave];
    const context = query.get('context') ?? (hasRead
      ? `${heistTitle}'s minion found that the plan can't be built as it says here.`
      : `${heistTitle}'s minion found that the plan can't be built as it says here. Margo has not read this yet.`);
    const proofText = query.get('proof') ?? 'src/pantry.ts:12 · the library reads QR codes only';
    const by = query.get('by') === 'gru' ? 'gru' as const : 'minion' as const;
    const meta: MockConflictMeta = { key, part, label, heistKey, heistTitle, says };
    const card: PlanCardJson = {
      kind: 'conflict',
      question: query.get('question') ?? `The plan and the work disagree about ${label}`,
      context,
      tag: null,
      options,
      recommendedOption: hasRead ? (query.get('recommendedOption') ?? 'adjust-plan') : null,
      recommendation: readRecommendation,
      keep: null,
      conflict: {
        part, label, revision: entry.blueprint?.revision ?? 1, planSays: query.get('planSays') ?? `${label}: ${says}`,
        ifNothing: `${heistTitle} stays stopped at this point, and the heists that wait on it wait. The rest of the build goes on.`,
        turnedOut, buildable: readBuildable,
        proof: { by, title: heistTitle, text: proofText },
      },
    };
    const state = pushMockConflict(entry, key, card, meta);
    touch(entry);
    emit(entry, { type: 'plan' });
    return state === 'carded' || state === 'waiting';
  }
  // New-repository mode: `/__plan-new-repo?slow=ms` turns it on;
  // `/__plan-new-repo-fail?step=&words=` fails the next try at that step;
  // `/__plan-new-repo-taken?name=` says the host has that name already.
  if (path === '/__plan-new-repo') {
    newRepo = { slowMs: Number(query.get('slow') ?? '0') || 0, fail: null, taken: new Set(), ciOff: query.get('ci') === 'off', noWorkflow: false, orgs: [], ownersNote: null };
    return true;
  }
  // `/__plan-new-repo-owners?orgs=a,b&note=hidden|unlisted` (#805): the
  // account's organisations, and which of GC's notes says it could not read
  // them (then GC offers the account alone).
  if (path === '/__plan-new-repo-owners' && newRepo !== null) {
    const note = query.get('note');
    if (note !== null && !isMockOwnersNote(note)) throw new MockBuildStateError(`/__plan-new-repo-owners: note is hidden, unlisted, sso or cut, not ${JSON.stringify(note)}`);
    newRepo.orgs = (query.get('orgs') ?? '').split(',').filter((org) => org !== '');
    newRepo.ownersNote = note;
    return true;
  }
  if (path === '/__plan-new-repo-scope' && newRepo !== null) {
    newRepo.noWorkflow = query.get('workflow') === 'missing';
    return true;
  }
  if (path === '/__plan-new-repo-fail' && newRepo !== null) {
    newRepo.fail = { step: (query.get('step') ?? 'remote') as PlanRepoStep, words: query.get('words') ?? 'GitHub refused to create it.' };
    return true;
  }
  if (path === '/__plan-new-repo-taken' && newRepo !== null) {
    newRepo.taken.add(query.get('name') ?? '');
    return true;

  }
  if (path === '/__plan-game-dev') {
    const mode = query.get('mode') ?? 'profiles';
    if (mode !== 'off' && mode !== 'profiles' && mode !== 'missing') return false;
    gameDevMode = mode;
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-repo') {
    buildRepo = query.get('name');
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-today') {
    const shape = query.get('shape');
    if (shape !== 'none' && shape !== 'plain' && shape !== 'old') return false;
    todayShape = shape;
    return true;
  }
  if (path === '/__plan-build-size') {
    const size = Number(query.get('heists'));
    const covers = Number(query.get('requirements') ?? '4');
    if (size !== 1 && size !== 5 && size !== 30) return false;
    if (covers !== 4 && !(covers === 7 && size === 1)) return false;
    buildSize = size;
    buildRequirements = covers;
    return true;
  }
  if (path === '/__plan-build-state') {
    const key = query.get('key');
    const state = query.get('state');
    if (key === null || state === null || !(HEIST_STATES as readonly string[]).includes(state)) return false;
    checkState(key, state as HeistState);
    buildStates.set(key, state as HeistState);
    if (state === 'merged' && !buildMergedAt.has(key)) buildMergedAt.set(key, now());
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-merged-at') {
    const at = query.get('at');
    if (at === null || !Number.isFinite(Date.parse(at))) return false;
    planMergedAt.set(query.get('plan') ?? '*', new Date(at).toISOString());
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-refuse') {
    refuseNext = query.get('code');
    return refuseNext !== null;
  }
  if (path === '/__plan-build-handover') {
    const key = query.get('key');
    const handover = query.get('handover');
    if (key === null || handover === null || !['new', 'handed-over', 'changed', 'started', 'failed'].includes(handover)) return false;
    buildHandovers.set(key, handover as PlanHandover);
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-drop') {
    const key = query.get('key');
    const title = query.get('title');
    if (key === null || title === null) return false;
    buildDropped.push({
      key, title, entryId: `entry-${key}`, started: query.get('started') === '1',
      covers: (query.get('covers') ?? '').split(',').filter((id) => id !== ''),
      ...(query.get('moves') === null ? {} : { moves: (query.get('moves') ?? '').split(',').filter((item) => item !== '') }),
      ...(query.get('sameWork') === null ? {} : { sameWork: (query.get('sameWork') ?? '').split(',').filter((item) => item !== '') }),
    });
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-takeout') {
    const key = query.get('key');
    const state = query.get('state');
    if (key === null || state === null || !(HEIST_STATES as readonly string[]).includes(state)) return false;
    buildTakeOutStates.set(key, state as HeistState);
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-unreadable') {
    const on = query.get('on');
    if (on !== '0' && on !== '1') return false;
    buildUnreadable = on === '1' ? ['GC can\'t tell how this build stands: ask Gru to look into it.'] : null;
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-change') {
    const key = query.get('key');
    const what = query.get('what');
    if (key === null || what === null) return false;
    buildChanges.set(key, [{ what, now: query.get('now'), before: query.get('before') }]);
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-flow-tall') {
    tallFlow = true;
    return true;
  }
  if (path === '/__plan-draft-next') {
    draftNext = true;
    return true;
  }
  if (path === '/__plan-write-nothing') {
    const on = query.get('on');
    if (on !== '1' && on !== '0') return false;
    writeNothing = on === '1';
    return true;
  }
  if (path === '/__plan-build-merged-by') {
    const who = query.get('who');
    if (who !== 'owner' && who !== 'gc') return false;
    buildMergedBy = who;
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-ci') {
    const reason = query.get('reason');
    if (reason !== 'billing' && reason !== 'minutes' && reason !== 'identity' && reason !== 'no-runner') return false;
    buildCiReason = reason;
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-build-limit') {
    const kind = query.get('kind');
    if (kind !== 'answers' && kind !== 'plan' && kind !== 'heist' && kind !== 'blueprint' && kind !== 'approval') return false;
    buildLimits.push({ kind, heists: (query.get('heists') ?? '').split(',').filter((key) => key !== '') });
    for (const entry of plans.values()) emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-turn-hold') {
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    hold = { promise, release };
    return true;
  }
  if (path === '/__plan-turn-release') {
    // Kept when the turn has not reached its last words yet.
    hold?.release();
    return true;
  }
  if (path === '/__plan-turn-fail') {
    failNext = true;
    return true;
  }
  if (path === '/__plan-pictures-redraw') {
    const entry = [...plans.values()].at(-1);
    if (entry === undefined) return false;
    const key = query.get('key') ?? 'pantry-home';
    const source = MOCK_DRAWINGS[key];
    if (source === undefined) return false;
    const ref = addDrawingPicture(entry, key, source);
    const version = Number(ref.split('@')[1]);
    const doc = currentDocument(entry);
    if (doc !== null && doc.pictures !== undefined) {
      const pictures: Record<string, readonly string[]> = {};
      for (const [section, refs] of Object.entries(doc.pictures)) {
        pictures[section] = refs.map((one) => one.split('@')[0] === key ? ref : one);
      }
      writeBlueprint(entry, { ...JSON.parse(JSON.stringify(doc)), pictures });
    }
    const at = now();
    entry.notes = entry.notes.map((note): PlanNote => note.status === 'sent' && note.on.part === 'picture' && note.on.key === key
      ? { ...note, status: 'done', closing: { how: 'version', key: null, revision: version, reply: 'I redrew the picture.', at } }
      : note);
    touch(entry);
    emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-board') {
    const wanted = query.get('plan');
    const entry = wanted === null ? newestPlan() : plans.get(wanted);
    if (entry === undefined) throw new Error('/__plan-board needs a plan: create one first or name ?plan=');
    const key = query.get('key') ?? 'board-layout';
    const doc = currentDocument(entry);
    const build = doc?.build ?? null;
    // Pictures through GC's own drawing reader, as Margo's would be.
    const refs = {
      list: addDrawingPicture(entry, 'board-list', MOCK_DRAWINGS['layout-list']!),
      grid: addDrawingPicture(entry, 'board-grid', MOCK_DRAWINGS['layout-grid']!),
      scan: addDrawingPicture(entry, 'board-scan', MOCK_DRAWINGS['pantry-scan']!),
    };
    const releases = query.get('releases') !== null
      ? (query.get('releases') ?? '').split(',').filter((one) => one !== '')
      : (build?.heists.slice(0, 2).map((heist) => heist.key) ?? []);
    const existing = entry.questions.find((question) => question.key === key);
    const cardRevision = existing === undefined ? 1 : existing.cardRevision + 1;
    const card: PlanCardJson = {
      kind: 'options',
      question: query.get('question') ?? 'How should the pantry look?',
      context: query.get('context') ?? 'The shared list is where you check what you have. Three ways it could look, each quick to use in the shop.',
      tag: query.get('tag') ?? 'look',
      options: [
        { id: 'list', label: 'A list', consequence: 'One item a row, running low on top: quickest to read in the shop.', tradeoffs: 'Slower to tap than cards.', pictures: [refs.list] },
        { id: 'grid', label: 'A grid', consequence: 'Cards two across with bigger pictures: easiest to spot at a glance.', tradeoffs: 'Fewer items fit on one screen.', pictures: [refs.grid] },
        { id: 'scan', label: 'Scan first', consequence: 'Opens the camera straight away: fastest to add something.', tradeoffs: 'Browsing what you have takes an extra tap.', pictures: [refs.scan] },
        // `?options=4` adds a fourth option, the most a board compares.
        ...(query.get('options') === '4'
          ? [{ id: 'tiles', label: 'Big tiles', consequence: 'One big tile a row with its picture: easiest with wet hands.', tradeoffs: 'Only a few items show at once.', pictures: [refs.grid] }]
          : []),
      ],
      recommendedOption: 'list',
      recommendation: 'A list: the shop is where you check it, and one row reads quickest.',
      keep: null,
      board: { releases },
    };
    if (existing === undefined) {
      entry.questions.push({
        planId: entry.record.id, key, seq: entry.questions.length + 1, status: 'open', cardRevision: 1,
        answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null, askedAt: now(), card,
      });
    } else {
      const index = entry.questions.findIndex((question) => question.key === key);
      entry.questions[index] = {
        ...existing, status: 'open', cardRevision, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null, askedAt: now(), card,
      };
    }
    const stored = entry.questions.find((question) => question.key === key)!;
    boardHistoryPush(entry, key, {
      kind: 'published', at: now(), cardRevision, by: { kind: 'planner' }, releases,
      card: boardCardSnapshot({ ...stored.card, recommendedOption: stored.card.recommendedOption!, recommendation: stored.card.recommendation! }),
    });
    touch(entry);
    emit(entry, { type: 'plan' });
    return true;
  }
  if (path === '/__plan-pictures' || path === '/__plan-pictures-hostile') {
    showPictures(path === '/__plan-pictures-hostile');
    return true;
  }
  if (path === '/__plan-pictures-media') {
    seedMediaPictures();
    return true;
  }
  if (path === '/__plan-pictures-extreme') {
    seedExtremePictures();
    return true;
  }
  if (path === '/__plan-pictures-tile-shapes') {
    seedTileShapePictures();
    return true;
  }
  if (path === '/__plan-challenge-hold') {
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    challengeHold = { promise, release };
    return true;
  }
  if (path === '/__plan-challenge-release') {
    challengeHold?.release();
    challengeHold = null;
    return true;
  }
  if (path === '/__plan-challenge-limit') {
    nextEnd = 'limit';
    return true;
  }
  if (path === '/__plan-challenge-nothing') {
    nextEnd = 'nothing';
    return true;
  }
  if (path === '/__plan-challenge-fail') {
    nextEnd = 'fail';
    return true;
  }
  if (path === '/__plan-challenge-many') {
    manyNext = true;
    return true;
  }
  if (path === '/__plan-challenge-three') {
    stakesNext = true;
    return true;
  }
  if (path === '/__plan-challenge-wait') {
    const waits = query.get('for');
    if (!(HELPER_WAITS as readonly (string | null)[]).includes(waits)) throw new Error('/__plan-challenge-wait needs ?for=place, reviews or turn');
    waitsNext = waits as HelperWait;
    return true;
  }
  if (path === '/__plan-challenge-step') {
    if (stepWaiter === null) stepsOwed += 1;
    else stepWaiter();
    return true;
  }
  if (path === '/__plan-challenge-restart') {
    // As GC's start after a restart: every reader still at work ends, saying why.
    for (const entry of plans.values()) {
      for (const run of entry.helpers.filter((candidate) => candidate.running)) {
        for (const reader of run.readers) {
          const detail = reader.state === 'reading' ? 'GC restarted while they were reading' : 'GC restarted before they could start';
          setReader(entry, run.id, reader.reader, ['waiting', 'reading'], { state: 'stopped', waits: null, detail, endedAt: now() });
        }
      }
      touch(entry);
      emit(entry, { type: 'plan' });
    }
    return true;
  }
  if (path === '/__plan-research-wait') {
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    researchWait = { promise, release };
    return true;
  }
  if (path === '/__plan-research-hold') {
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    researchHold = { promise, release };
    return true;
  }
  if (path === '/__plan-research-release') {
    researchWait?.release();
    researchWait = null;
    researchHold?.release();
    researchHold = null;
    return true;
  }
  if (path === '/__plan-research-limit') {
    nextResearchEnd = 'limit';
    return true;
  }
  if (path === '/__plan-research-nothing') {
    nextResearchEnd = 'nothing';
    return true;
  }
  if (path === '/__plan-research-little') {
    nextResearchEnd = 'little';
    return true;
  }
  if (path === '/__plan-research-fail') {
    nextResearchEnd = 'fail';
    return true;
  }
  if (path === '/__plan-research-search') {
    researchSearch = query.get('search') !== '0';
    return true;
  }
  if (path === '/__plan-film-hold') {
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    filmHold = { promise, release };
    return true;
  }
  if (path === '/__plan-film-release') {
    filmHold?.release();
    filmHold = null;
    return true;
  }
  if (path === '/__plan-film-time') {
    nextFilmEnd = 'time';
    return true;
  }
  if (path === '/__plan-film-size') {
    nextFilmEnd = 'size';
    return true;
  }
  if (path === '/__plan-film-pages') {
    nextFilmEnd = 'pages';
    return true;
  }
  if (path === '/__plan-film-step') {
    nextFilmEnd = 'step';
    return true;
  }
  if (path === '/__plan-film-tool') {
    nextFilmEnd = 'tool';
    return true;
  }
  if (path === '/__plan-research-restart') {
    for (const entry of plans.values()) {
      for (const run of entry.research.filter((candidate) => candidate.running)) {
        updateResearchRun(entry, run.id, (candidate) => ({ ...candidate, state: 'stopped', detail: 'GC restarted while it was reading', endedAt: now(), running: false }));
      }
      touch(entry);
      emit(entry, { type: 'plan' });
    }
    return true;
  }
  return false;
}

function withPictures(entry: MockPlan, message: PlanMessageJson, pictures: readonly string[]): void {
  entry.messages[entry.messages.indexOf(message)] = { ...message, pictures };
}

/** Margo shows pictures on the newest plan: a card whose options each
 * have one, Pantry Pal's three screens under "What this is" and under a
 * reply of hers. With `hostile`, a reply shows the drawing GC would refuse,
 * served as it is. */
function showPictures(hostile: boolean): void {
  const entry = [...plans.values()].at(-1);
  if (entry === undefined) throw new Error('the mock has no plan to show pictures in: start one first');
  const at = now();
  const add = (key: string, source: string | null, raw: string | null): string => {
    const version = entry.pictures.filter((stored) => stored.picture.key === key).length + 1;
    if (raw !== null) {
      entry.pictures.push({
        picture: { key, version, kind: 'drawing', mediaType: 'image/svg+xml', title: 'A drawing that tries everything', description: 'For the page\'s own lock.', reads: [], width: 390, height: 200, bytes: raw.length, addedAt: at },
        drawing: null,
        raw,
        bytes: null,
      });
      return `${key}@${version}`;
    }
    const checked = checkDrawing(source!);
    const [, , width, height] = checked.drawing.viewBox;
    entry.pictures.push({
      picture: { key, version, kind: 'drawing', mediaType: 'image/svg+xml', title: checked.drawing.title, description: checked.drawing.description, reads: checked.reads, width, height, bytes: JSON.stringify(checked.drawing).length, addedAt: at },
      drawing: checked.drawing,
      raw: null,
      bytes: null,
    });
    return `${key}@${version}`;
  };
  if (hostile) {
    const ref = add('hostile', null, hostileDrawing(`http://localhost:${process.env.GRU_MOCK_PORT ?? 8788}`));
    withPictures(entry, record(entry, 'planner', 'This one tries to run and to load things: it is shown as a picture, so nothing in it does.', null), [ref]);
  } else {
    for (const [key, source] of Object.entries(MOCK_DRAWINGS)) add(key, source, null);
    const pictures = entry.pictures.map((stored) => stored.picture);
    const pin = (listed: readonly string[]): readonly string[] => {
      const pinned = pinFigure(listed, pictures);
      if ('no' in pinned) throw new Error(`the mock's pictures do not pin: ${pinned.no}`);
      return pinned.ok;
    };
    const screens = pin(['pantry-home', 'pantry-empty', 'pantry-scan']);
    const document = currentDocument(entry);
    if (document !== null) writeBlueprint(entry, { ...JSON.parse(JSON.stringify(document)), pictures: { what: screens } });
    entry.questions.push({
      key: 'list-layout', seq: entry.questions.length + 1, planId: entry.record.id, status: 'open', cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null,
      askedAt: now(),
      card: {
        kind: 'options', question: 'How should the pantry look?', context: 'Both of you open it in the shop, often with one hand.', tag: 'your taste',
        options: [
          { id: 'list', label: 'A list', consequence: 'Quickest to read down in the shop.', pictures: pin(['layout-list']) },
          { id: 'tiles', label: 'Tiles', consequence: 'Bigger to tap, fewer on a screen.', pictures: pin(['layout-grid']) },
        ],
        recommendedOption: 'list', recommendation: 'A list: in the shop you read more than you tap.', keep: null,
      },
    });
    withPictures(entry, record(entry, 'planner', 'Here are the three screens you will see most, in the order you meet them.', null), screens);
  }
  touch(entry);
  emit(entry, { type: 'plan' });
}

function newestPlan(): MockPlan {
  const entry = [...plans.values()].at(-1);
  if (entry === undefined) throw new Error('the mock has no plan to show pictures in: start one first');
  return entry;
}

function addDrawingPicture(entry: MockPlan, key: string, source: string): string {
  const checked = checkDrawing(source);
  const [, , width, height] = checked.drawing.viewBox;
  const version = nextPictureVersion(entry, key);
  const picture: PlanPicture = {
    key, version, kind: 'drawing', mediaType: 'image/svg+xml', title: checked.drawing.title, description: checked.drawing.description,
    reads: checked.reads, width, height, bytes: Buffer.byteLength(JSON.stringify(checked.drawing)), addedAt: now(),
  };
  entry.pictures.push({ picture, drawing: checked.drawing, raw: null, bytes: null });
  return `${key}@${version}`;
}

function addFilePicture(entry: MockPlan, key: string, kind: 'picture' | 'clip', mediaType: PictureMediaType, bytes: Buffer, title: string, description: string): string {
  const version = nextPictureVersion(entry, key);
  const picture: PlanPicture = { key, version, kind, mediaType, title, description, reads: [], width: null, height: null, bytes: bytes.length, addedAt: now() };
  entry.pictures.push({ picture, drawing: null, raw: null, bytes });
  return `${key}@${version}`;
}

/** Seed a still and a clip on the newest plan: a reply with each, and a
 * card whose options show them. */
function seedMediaPictures(): void {
  const entry = newestPlan();
  addFilePicture(entry, 'shelf', 'picture', 'image/png', Buffer.from(MOCK_STILL_BASE64, 'base64'), 'The pantry shelf', 'A photo of the pantry shelf.');
  addFilePicture(entry, 'walk', 'clip', 'video/webm', Buffer.from(MOCK_CLIP_BASE64, 'base64'), 'A walk to the shop', 'A short clip of the walk to the shop.');
  const pictures = entry.pictures.map((stored) => stored.picture);
  const pin = (listed: readonly string[]): readonly string[] => {
    const pinned = pinFigure(listed, pictures);
    if ('no' in pinned) throw new Error(`the mock's pictures do not pin: ${pinned.no}`);
    return pinned.ok;
  };
  withPictures(entry, record(entry, 'planner', 'Here is the shelf photo.', null), pin(['shelf']));
  withPictures(entry, record(entry, 'planner', 'Here is the walk clip.', null), pin(['walk']));
  record(entry, 'planner', 'Both are in the plan now.', null);
  entry.questions.push({
    key: 'media-choice', seq: entry.questions.length + 1, planId: entry.record.id, status: 'open', cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null,
    askedAt: now(),
    card: {
      kind: 'options', question: 'Photo or clip?', context: 'Two ways to see the shelf and the walk.', tag: 'your taste',
      options: [
        { id: 'still', label: 'The photo', consequence: 'One clear picture.', pictures: pin(['shelf']) },
        { id: 'clip', label: 'The clip', consequence: 'A few seconds of walking.', pictures: pin(['walk']) },
      ], recommendedOption: 'still', recommendation: 'The photo is quickest to see.', keep: null,
    },
  });
  touch(entry);
  emit(entry, { type: 'plan' });
}

/** Seed two extreme drawings (a very wide board and a very tall list) on a
 * card whose options show them. */
function seedExtremePictures(): void {
  const entry = newestPlan();
  const wide = addDrawingPicture(entry, 'wide-board', EXTREME_DRAWINGS['wide-board']!);
  const tall = addDrawingPicture(entry, 'tall-list', EXTREME_DRAWINGS['tall-list']!);
  entry.questions.push({
    key: 'extreme-choice', seq: entry.questions.length + 1, planId: entry.record.id, status: 'open', cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null,
    askedAt: now(),
    card: {
      kind: 'options', question: 'Which shape?', context: 'A very wide board or a very tall list.', tag: 'your taste',
      options: [
        { id: 'wide', label: 'The wide board', consequence: 'Everything in one row.', pictures: [wide] },
        { id: 'tall', label: 'The tall list', consequence: 'Everything down one screen.', pictures: [tall] },
      ], recommendedOption: 'wide', recommendation: 'The board fits one glance.', keep: null,
    },
  });
  touch(entry);
  emit(entry, { type: 'plan' });
}

/** Seed a normal screen, a phone screen and a 4:3 still on one card. */
function seedTileShapePictures(): void {
  const entry = newestPlan();
  const normal = addDrawingPicture(entry, 'tile-normal', MOCK_DRAWINGS['layout-list']!);
  const phone = addDrawingPicture(entry, 'tile-phone', MOCK_DRAWINGS['pantry-scan']!);
  const still = addFilePicture(entry, 'tile-still', 'picture', 'image/png', Buffer.from(MOCK_STILL_BASE64, 'base64'), 'The pantry shelf', 'A photo of the pantry shelf.');
  entry.questions.push({
    key: 'tile-shapes', seq: entry.questions.length + 1, planId: entry.record.id, status: 'open', cardRevision: 1, answer: null, note: null, answeredBy: null, answeredAt: null, parkedAt: null,
    askedAt: now(),
    card: {
      kind: 'options', question: 'Which picture shape?', context: 'A normal screen, a phone screen or a photo.', tag: 'your taste',
      options: [
        { id: 'normal', label: 'The normal screen', consequence: 'A 390 by 600 screen.', pictures: [normal] },
        { id: 'phone', label: 'The phone screen', consequence: 'A 390 by 844 screen.', pictures: [phone] },
        { id: 'still', label: 'The photo', consequence: 'A 4:3 photo.', pictures: [still] },
      ], recommendedOption: 'normal', recommendation: 'The normal screen is easiest to read.', keep: null,
    },
  });
  touch(entry);
  emit(entry, { type: 'plan' });
}

export function resetPlans(): void {
  generation += 1;
  for (const armed of answerTimers.values()) clearTimeout(armed.timer);
  answerTimers.clear();
  for (const end of [...openStreams]) end();
  plans.clear();
  queue.length = 0;
  running = null;
  messageSeq = 0;
  planSeq = 0;
  failNext = false;
  buildRepo = null;
  buildSize = 5;
  buildRequirements = 4;
  todayShape = 'none';
  tallFlow = false;
  gameDevMode = 'off';
  buildStates.clear();
  buildMergedAt.clear();
  planMergedAt.clear();
  refuseNext = null;
  agreedOnPage.clear();
  buildHandovers.clear();
  buildDropped.length = 0;
  buildChanges.clear();
  buildTakeOuts.clear();
  buildTakeOutStates.clear();
  buildTakeOutRevisions.clear();
  buildUnreadable = null;
  buildLimits.length = 0;
  newRepo = null;
  repoMarkers.clear();
  buildMergedBy = 'owner';
  buildCiReason = null;
  draftNext = false;
  writeNothing = false;
  followUps.clear();
  challengeHold?.release();
  challengeHold = null;
  researchWait?.release();
  researchWait = null;
  researchHold?.release();
  researchHold = null;
  researchSearch = INITIAL_RESEARCH_SEARCH;
  nextResearchEnd = 'found';
  filmHold?.release();
  filmHold = null;
  nextFilmEnd = 'done';
  stoppingFilms.clear();
  nextEnd = 'found';
  manyNext = false;
  waitsNext = null;
  stakesNext = false;
  stepsOwed = 0;
  stepWaiter = null;
  hold?.release();
  hold = null;
  pause = null;
  for (const release of [...pauseReleases]) release();
}
