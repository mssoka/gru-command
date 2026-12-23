/**
 * The Plan room page (#693, docs/PLAN-ROOM.md "The Plan room page"): the
 * plan picker, the planner's conversation for the shown plan with her live
 * words, the Blueprint as a formatted page, and what is waiting on the
 * owner, with the question deck mounted on demand.
 *
 * Planning never happens in the Gru chat: this page talks to the plan
 * routes only, and each plan keeps its own conversation.
 */

import {
  PlanClientError,
  type PlanBuildJson,
  type PlanClient,
  type PlanConversationJson,
  type PlanMessageJson,
  type PlanQuestionJson,
  type PlanRepositoryJson,
  type PlanStreamEventJson,
  type PlanSummaryJson,
  type PlanTurnJson,
  type PlanViewJson,
} from '../lib/plan-client.js';
import { renderMarkdown } from '../lib/markdown.js';
import { isLongReply } from '../lib/chat-reply.js';
import { stampMs } from '../lib/chat-time.js';
// The planner's working name lives in one place, the deck's state module.
import { PLANNER_NAME, describeAnswer } from '../lib/plan-deck.js';
import { traySummary } from '../lib/plan-notes.js';
import { findingsToSort, toSortWords } from '../lib/plan-challenge.js';
import { assumptionResearchQuestion, cardResearchQuestion, selectionResearchQuestion } from '../lib/plan-research.js';
import { el, keepingFocus } from './dom.js';
import { BLUEPRINT_SHOWN_EVENT, blueprintPaneTitle, blueprintSections, mountPlanBlueprint, type BlueprintActions, type BlueprintResearchTarget, type PlanBlueprintHost, type PlanBlueprintParts } from './plan-blueprint.js';
import { ChallengePanel, type ChallengeActions } from './plan-challenge.js';
import { ResearchPanel, type ResearchActions } from './plan-research.js';
import { flowPart } from './plan-flow.js';
import { spendWavesProfileChoices, wavesProfileChoice, wavesPart } from './plan-waves.js';
import { jobHref } from '../lib/plan-waves.js';
import type { BlueprintDocument, BuildPlan } from '../../../src/plans/blueprint-doc.js';
import { PICTURE_FILE_MAX_BYTES, type OwnerMediaKind, type OwnerMediaType } from '../../../src/plans/pictures.js';
import type { BuildSummary, HeistState } from '../../../src/plans/build-status-types.js';
import { isComposing, type PlanDeckHandle, type PlanDeckOptions } from './plan-deck.js';
import { mountPlanBoard, type PlanBoardHandle } from './plan-board.js';
import { PlanPictureShelf } from './plan-pictures.js';
import { mountPlanStageStrip, planStageRows, type PlanStageStrip } from './plan-stage-strip.js';
import { PlanChapters, chapterOfPlace, openingChapter, type ChapterDot, type ChapterKey } from './plan-chapters.js';
import { PlanForYouBand } from './plan-for-you.js';
import { PlanStandingBand } from './plan-standing.js';
import { allMergedOffer, buildingWords, foldsByItself, heistsToApprove, planStanding, standingFoldKey, standingWords, type PlanStandingView } from '../lib/plan-standing.js';
import { approvalAnswerWords, approvalLeavesSome, firstWithoutRow, pickerCountWords, planOwnerRows, roomCounts, type RoomCounts } from '../lib/plan-for-you.js';
import { PLAN_GROUP_LABELS, PLAN_GROUP_ORDER, planGroup, type PlanGroup } from '../lib/plan-band.js';
import { liveOwnerRows, type OwnerRow } from '../lib/owner-band.js';
import { confirmModal } from './modal.js';
import { ChatTimeline } from './chat-timeline.js';
import { coarsePointerQuery, wireComposerBehavior, type ComposerBehavior } from './chat-composer-behavior.js';

/** How the page puts the question deck up: `mountPlanDeck` from
 * ./plan-deck.ts, or a test double. The page owns the handlers; the deck
 * owns the cards. */
export type PlanDeckMount = (root: HTMLElement, options: PlanDeckOptions) => PlanDeckHandle;

export type PlanRoomClient = Pick<
  PlanClient,
  | 'list' | 'create' | 'view' | 'answer' | 'park' | 'messages' | 'say' | 'sayAbout' | 'keep' | 'star' | 'revisions' | 'blueprint'
  | 'addNote' | 'changeNote' | 'withdrawNote' | 'sendNotes' | 'reopenNote'
  | 'challenge' | 'stopChallenge' | 'sortFinding'
  | 'research' | 'stopResearch' | 'sortResearch' | 'film' | 'stopFilm'
  | 'retry' | 'repositories' | 'stream' | 'build' | 'approveBuild' | 'archive'
> & Partial<Pick<PlanClient, 'checkRepository' | 'picture' | 'sayWithMedia' | 'mediaMessage' | 'boardHistory' | 'agreeBlueprint'>>;

/** How often the build view is read while GC creates a plan's repository,
 * so the page shows the step it is on. */
const CREATION_READ_MS = 1_000;

/** Distance from the log's bottom that still counts as "near the bottom". */
const STICK_THRESHOLD_PX = 40;

/** Where the room shows one pane at a time, by its Margo | Blueprint
 * switch (web/src/styles/plan-room.css). */
const PHONE_QUERY = '(max-width: 1099px)';

/**
 * What draws the Blueprint's two mounts (web/src/ui/plan-blueprint.ts). Left
 * out, the sections are the revision as Markdown and "How it works" stays
 * empty.
 */
export const BLUEPRINT_PARTS: PlanBlueprintParts = {
  // The Blueprint page (#693 phase 2, step 2).
  sections: blueprintSections,
  // How it works, the flow diagram (#693 phase 2, step 3): one page with the
  // sections, showing the version they show.
  flow: flowPart,
  // The build plan as waves, with Approve (#693 phase 3): above How it
  // works, showing the version the sections show.
  build: wavesPart,
};

/** Where the shown plan lives in the address bar: `/plan/<id>`. */
export interface PlanRoomRouter {
  /** The plan id the address names, or null for `/plan`. */
  current(): string | null;
  go(planId: string, replace: boolean): void;
  /** Back and forward. */
  listen(onChange: () => void): void;
}

export const PLAN_ROOM_PATH = '/plan';
/** The plan this browser showed last, opened again at a bare `/plan`. */
export const LAST_PLAN_KEY = 'gru-plan-last';

export function planIdFromPath(pathname: string): string | null {
  if (pathname !== PLAN_ROOM_PATH && !pathname.startsWith(`${PLAN_ROOM_PATH}/`)) return null;
  const segment = pathname.slice(PLAN_ROOM_PATH.length + 1).split('/')[0] ?? '';
  if (segment === '') return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

export function planPath(planId: string): string {
  return `${PLAN_ROOM_PATH}/${encodeURIComponent(planId)}`;
}

export interface PlanRoomOptions {
  /** The room's own area under the top bar. */
  readonly root: HTMLElement;
  /** Where the plan picker goes, in the top bar. */
  readonly pickerRoot: HTMLElement;
  readonly client: PlanRoomClient;
  readonly router: PlanRoomRouter;
  readonly storage: Pick<Storage, 'getItem' | 'setItem'>;
  /** Puts the question deck up (`mountPlanDeck`). */
  readonly mountDeck: PlanDeckMount;
  /** The pairing was refused: the page cannot go on without a new one. */
  readonly onUnauthorized: (detail: string) => void;
  /** Waits before each stream reconnect; the last repeats. */
  readonly reconnectDelaysMs?: readonly number[];
  /** How long a read may run before the next one asked for overtakes it
   * (it doubles after each read let go in a row); `STUCK_READ_MS` unless a
   * test says. */
  readonly stuckReadMs?: number;
  /** What draws the Blueprint; `BLUEPRINT_PARTS` unless a test says. */
  readonly blueprintParts?: PlanBlueprintParts;
  /** The address asked for the deck (`?deck=1`, the board's "Open the
   * deck"): it opens after the first read of the plan the address names,
   * when a card of it waits. */
  readonly deckAsked?: boolean;
  /** The card the address asked to open at (`?card=<key>`, FOR YOU's
   * conflict row): the deck opens at it after the first read. */
  readonly cardAsked?: string | null;
  /** The address asked for the build plan (`?build=1`, BUILD's "Open the
   * build plan"): once the plan and BUILD's rows are read, its FOR YOU row
   * opens under it, else the Build plan chapter. */
  readonly buildAsked?: boolean;
  /** FOR YOU's band, above the room at the page's width (owner ruling
   * 2026-12-19, option A); made just before the room when absent. */
  readonly forYouRoot?: HTMLElement;
  /** The counts for the PLAN and BUILD tabs, each time they change. */
  readonly onCounts?: (counts: RoomCounts) => void;
}

const RECONNECT_DELAYS_MS: readonly number[] = [1_000, 2_000, 5_000, 10_000, 15_000];

/** A read of the shown plan still out after this long, with another one
 * asked for, is let go and the next one starts: one request that hangs
 * (each may take 30 s before it times out) never holds her reply back. */
export const STUCK_READ_MS = 4_000;

/** Reads let go in a row before the next is let run to its answer. Each
 * one let go doubles the next one's limit (4, 8, 16 s): on a link where
 * every read is slow, reads asked for every few seconds would otherwise
 * each be let go, and nothing would paint until the asks stopped. */
const STUCK_READS_IN_A_ROW = 3;

interface LiveTurn {
  /** What she has said since her last tool call. */
  partial: string;
  /** The tool she is running, until she says more. */
  working: string | null;
  /** Her turn ended; the bubble stays until the recorded reply is read. */
  settling: boolean;
}

/** Owner-facing words for a refused request, by the API's code. */
function failureWords(error: unknown): string {
  if (error instanceof PlanClientError) {
    if (error.code === 'plan_unreachable') return 'GC did not answer. Check the connection and try again.';
    if (error.code === 'plan_failed' || (error.status !== null && error.status >= 500)) return 'GC had a problem. Try again.';
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** `work`, or a rejection as soon as `signal` aborts: an overtaken read is
 * let go though a request it made has not settled (a stand-in, or a
 * browser, may not end it on the abort). */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abandon = (): void => reject(signal.reason);
    if (signal.aborted) abandon();
    else signal.addEventListener('abort', abandon, { once: true });
    work.then(
      (value) => { signal.removeEventListener('abort', abandon); resolve(value); },
      (error: unknown) => { signal.removeEventListener('abort', abandon); reject(error); },
    );
  });
}

/** A draw's error in its own words, as a sentence after a space; empty when it has none. */
function drawFailureWords(error: unknown): string {
  const words = (error instanceof Error ? error.message : String(error)).trim();
  if (words === '') return '';
  return /[.!?…]$/u.test(words) ? ` ${words}` : ` ${words}.`;
}

/** A file's size in the owner's words: "1.2 MB", "340 KB", "512 bytes". */
function mediaSize(bytes: number): string {
  if (bytes >= 1_000_000) return `${(bytes / 1_000_000).toFixed(1).replace(/\.0$/u, '')} MB`;
  if (bytes >= 1_000) return `${Math.round(bytes / 1_000)} KB`;
  return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
}

/** The owner-media type from a file's first bytes, as GC sniffs it: the
 * browser's declared MIME can be empty or wrong. */
function sniffOwnerMediaType(bytes: Uint8Array): OwnerMediaType | null {
  const ascii = (from: number, to: number): string => String.fromCharCode(...bytes.slice(from, Math.min(to, bytes.length)));
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (bytes.length >= 6 && (ascii(0, 6) === 'GIF87a' || ascii(0, 6) === 'GIF89a')) return 'image/gif';
  if (bytes.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'image/webp';
  if (bytes.length >= 4 && bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3 && ascii(4, 64).includes('webm')) return 'video/webm';
  const brands = new Set(['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V ', 'dash']);
  if (bytes.length >= 12 && ascii(4, 8) === 'ftyp' && brands.has(ascii(8, 12))) return 'video/mp4';
  return null;
}

/** A File as base64, in chunks so a 10 MB clip does not overflow one call. */
async function fileBase64(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = '';
  const chunk = 0x8000;
  for (let at = 0; at < bytes.length; at += chunk) {
    binary += String.fromCharCode(...bytes.subarray(at, Math.min(bytes.length, at + chunk)));
  }
  return btoa(binary);
}

/** Why an owner's picture or clip could not be shown, in plain words. */
function ownerMediaFailure(error: unknown): string {
  if (error instanceof PlanClientError) {
    if (error.code === 'media_gone') return 'This file is gone from the plan.';
    if (error.code === 'plan_unreachable') return 'GC did not answer. Check the connection and try again.';
  }
  return 'This file could not be shown.';
}

/** Why a read of the build view failed, in the owner's words; null for a
 * GC that has no build view (it hands nothing over, and says nothing). */
function buildReadFailure(error: unknown): string | null {
  if (error instanceof PlanClientError && error.code === 'not_found') return null;
  if (error instanceof PlanClientError && /^The request failed \(\d+\)\.$/u.test(error.message)) return 'GC did not answer. Check the connection and try again.';
  return failureWords(error);
}

/** The plan's open cards as the plan list counts them (`openQuestions`,
 * src/ledger/plans.ts `selectPlanSummaries`): open and not a conflict,
 * none on an archived plan. */
export function openQuestionsOf(view: PlanViewJson): number {
  if (view.plan.status === 'archived') return 0;
  return view.questions.filter((question) => question.status === 'open' && question.card.kind !== 'conflict').length;
}

/** The cards still waiting, in deck order: the unparked ones as asked, then
 * the parked ones, the longest parked first. */
export function waitingQuestions(questions: readonly PlanQuestionJson[]): readonly PlanQuestionJson[] {
  const open = questions.filter((question) => question.status === 'open');
  const active = open.filter((question) => question.parkedAt === null).sort((a, b) => a.seq - b.seq);
  const parked = open
    .filter((question) => question.parkedAt !== null)
    .sort((a, b) => (a.parkedAt! < b.parkedAt! ? -1 : a.parkedAt! > b.parkedAt! ? 1 : a.seq - b.seq));
  return [...active, ...parked];
}

/** The words a plan done says, and where its Archive offer is: the
 * standing band's (web/src/lib/plan-standing.ts). */
export { allMergedOffer };

/** Where this browser keeps the owner's own Read / Fold the Blueprint, per
 * plan, with the standing it was chosen in. */
export const READER_FOLD_KEY = 'gru-plan-reader';
/** Plans whose choice is kept: the oldest goes past this. */
const READER_FOLD_PLANS = 20;

/** Heists whose work goes on after the plan is archived: handed over, not
 * merged, not stopped, not held. */
const STILL_BUILDING: ReadonlySet<HeistState> = new Set(['waiting', 'queued', 'working', 'with-perkins', 'ready-to-merge', 'merging']);

/** One thing the build waits on the owner for (`buildWaits`). */
interface BuildWait {
  readonly key: string;
  readonly tone: 'ready' | 'stopped';
  /** Its sentence (the end card says `named`). */
  readonly words: string;
  /** As the end card names it: "Approve the build plan.", "Merge Shared list.". */
  readonly named: string;
  /** The control that goes there, made with a button's or a link's class. */
  readonly way: (buttonClass: string, linkClass: string) => HTMLElement;
}

/** What archiving a plan does to it now, from what its page holds. */
export interface ArchiveEffects {
  /** Cards still waiting on the owner: they stay unanswered. */
  readonly cardsWaiting: number;
  /** Heists still being built: they keep going. */
  readonly building: number;
  /** Heists held on a plan conflict: GC bins their jobs. */
  readonly conflictHeld: number;
  /** GC can't tell how the build stands (its status is unreadable, or the
   * last read of the build view failed): the counts above leave it out. */
  readonly buildUnknown: boolean;
}

/** What archiving `view`'s plan does now: its waiting cards, and the heists
 * of `build` (GC's build view of it, or null without one). A build view kept
 * from before a read of it failed (`buildError`) counts no heist: they may
 * have moved since, so the confirm says only that GC can't tell. */
export function archiveEffects(view: PlanViewJson, build: PlanBuildJson | null, buildError: string | null): ArchiveEffects {
  if (build !== null && build.planId !== view.plan.id) throw new Error(`archiveEffects: the build view is plan "${build.planId}"'s, not "${view.plan.id}"'s`);
  const status = build?.status ?? null;
  const heists = status?.summary.unreadable === true || buildError !== null ? [] : status?.heists ?? [];
  return {
    cardsWaiting: waitingQuestions(view.questions).length,
    building: heists.filter((heist) => heist.conflictHeld !== true && STILL_BUILDING.has(heist.state)).length,
    conflictHeld: heists.filter((heist) => heist.conflictHeld === true).length,
    buildUnknown: status?.summary.unreadable === true || buildError !== null,
  };
}

/** Archive's confirm in plain words: it is for good, then one line for
 * each thing it does to this plan now. */
export function archiveWords(name: string, effects: ArchiveEffects): { readonly title: string; readonly body: string; readonly points: readonly string[] } {
  const points: string[] = [];
  const { cardsWaiting, building, conflictHeld } = effects;
  if (cardsWaiting > 0) points.push(cardsWaiting === 1 ? '1 card still waiting stays unanswered.' : `${cardsWaiting} cards still waiting stay unanswered.`);
  if (building > 0) points.push(building === 1 ? '1 heist still being built keeps going.' : `${building} heists still being built keep going.`);
  if (conflictHeld > 0) {
    points.push(conflictHeld === 1
      ? '1 heist held on a plan conflict is binned: its minion stops, and it is not merged.'
      : `${conflictHeld} heists held on a plan conflict are binned: their minions stop, and they are not merged.`);
  }
  if (effects.buildUnknown) points.push('GC can\'t tell how its build stands right now: heists being built keep going, and any held on a plan conflict are binned.');
  return {
    title: `Archive ${name}?`,
    body: `This closes ${name} for good: it takes no more changes, ${PLANNER_NAME} stops working on it, and it leaves PLANS.`,
    points,
  };
}

export class PlanRoomView {
  private readonly client: PlanRoomClient;
  private readonly router: PlanRoomRouter;
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'>;
  private readonly mountDeck: PlanDeckMount;
  private readonly onUnauthorized: (detail: string) => void;
  private readonly reconnectDelays: readonly number[];
  private readonly stuckReadMs: number;

  // Top bar
  private readonly pickerSelect: HTMLSelectElement;
  private readonly newButton: HTMLButtonElement;
  // Room
  private readonly notice: HTMLElement;
  private readonly newForm: HTMLFormElement;
  /** Where the form opens above a shown plan: a centred modal dialog, so
   * the room behind it stays where it is (owner 2026-12-19). With no plan
   * yet the form is the room itself and stays in the page. */
  private readonly newDialog: HTMLDialogElement;
  /** The form as the dialog opened it (name, repository, the game switch):
   * a press around the dialog puts it away only while it is still so, so a
   * stray click never takes away what the owner began (lead 2026-12-19). */
  private newOpenedAs = '';
  private readonly newName: HTMLInputElement;
  private readonly newRepo: HTMLSelectElement;
  /** "This is a game": shown only while no repository is picked (a
   * repository's mode is config's: `[game_dev] repos`). */
  private readonly newGameField: HTMLLabelElement;
  private readonly newGame: HTMLInputElement;
  private readonly newStatus: HTMLElement;
  private readonly newCancel: HTMLButtonElement;
  private readonly panes: HTMLElement;
  private readonly turnChip: HTMLElement;
  /** Scrolls: the log, then her live words. */
  private readonly scroller: HTMLElement;
  /** The recorded conversation, a polite log: only a message that is new is
   * put into it, so a screen reader reads each message once. */
  private readonly log: HTMLElement;
  /** The scroller and its ↓ Latest pill, above the composer. */
  private readonly logWrap: HTMLElement;
  private readonly jumpRow: HTMLElement;
  private readonly jumpButton: HTMLButtonElement;
  /** The owner's time marks: clock under each bubble, day and gap dividers. */
  private readonly timeline: ChatTimeline;
  /** Enter/newline, touch enterkeyhint and auto-grow, shared with Gru's chat. */
  private readonly composer: ComposerBehavior;
  private stickToBottom = true;
  /** The deck up was opened from the end card's Answer the deck. */
  private deckFromEnd = false;
  /** A read of the plan list out for the picker; null with none. */
  private listing: Promise<void> | null = null;
  /** Watches the log's box; null where the browser has no ResizeObserver. */
  private readonly logResize: ResizeObserver | null;
  /** Her replies that landed while a phone showed the Blueprint, counted on
   * the Margo switch as Gru's button counts his. */
  private unread = 0;
  private readonly talkBadge: HTMLElement;
  private readonly talkUnreadWords: HTMLElement;
  /** The shown plan's conversation is on screen: a reply after this is new. */
  private logDrawn = false;
  /** Whether the log had a box when its size was last looked at. */
  private logHadBox = false;
  private lastLogScrollTop = 0;
  private readonly logEmpty: HTMLElement;
  /** Her live words: outside the log, so they are not read out word by
   * word; the finished reply is, once, when it is recorded. */
  private readonly live: HTMLElement;
  private readonly retryRow: HTMLElement;
  private readonly retryText: HTMLElement;
  private readonly retryButton: HTMLButtonElement;
  private readonly composeForm: HTMLFormElement;
  private readonly composeInput: HTMLTextAreaElement;
  private readonly composeAttach: HTMLButtonElement;
  private readonly composeFile: HTMLInputElement;
  private readonly composePending: HTMLElement;
  private readonly composeSend: HTMLButtonElement;
  private readonly composeStatus: HTMLElement;
  /** A picture or clip chosen for the next message, not sent yet. */
  private pendingMedia: { readonly file: File; readonly kind: OwnerMediaKind; readonly name: string; readonly preview: string | null } | null = null;
  /** Owner attachments already shown in the conversation, by message id:
   * each object URL is revoked when the page moves on. */
  private readonly ownerMediaUrls = new Map<number, string>();
  private readonly scope: HTMLElement;
  private readonly docTitle: HTMLElement;
  private readonly modeChip: HTMLElement;
  private readonly docBody: HTMLElement;
  private readonly blueprint: PlanBlueprintHost;
  /** The earlier revision the Blueprint page shows; null for the latest. */
  private shownRevision: number | null = null;
  /** FOR YOU for the plan shown (owner ruling 2026-12-19, option A): what
   * waits on the owner, from BUILD's rows; at the head of the right column
   * from 1100px (owner 2026-12-20), above the room under it. */
  private readonly forYou: PlanForYouBand;
  /** BUILD's FOR YOU rows, from the board's snapshot; null until the first. */
  private ownerRowsNow: readonly OwnerRow[] | null = null;
  private readonly onCounts: ((counts: RoomCounts) => void) | null;
  /** The counts the tabs were last told. */
  private countsSaid = '';
  /** Cards answered in the deck that is up, for FOR YOU's yellow row. */
  private deckAnswers = 0;
  private readonly answeredListeners: (() => void)[] = [];
  /** Each plan's FOR YOU count, for the picker. */
  private pickerCounts: ReadonlyMap<string, number> = new Map();
  /** "Where this stands": Shape, Decide, Build plan, as three chips. */
  private readonly stageStrip: PlanStageStrip;
  /** The Blueprint as six chapters on a road (look C, owner ruling
   * 2026-12-19). */
  private readonly chapters: PlanChapters;
  /** The plan whose opening chapter was chosen: a plan's first read picks
   * it, later reads leave the owner where they are. */
  private chapterFor: string | null = null;
  /** The plan whose opening pane (on a phone) was chosen, at its first read. */
  private paneFor: string | null = null;
  /** A phone's Margo | Blueprint switch. */
  private readonly viewSwitch: HTMLElement;
  /** Archive, at the right of the second header row before Challenge it,
   * on a plan not archived; once every heist is merged the standing band
   * says the plan is done and has its own Archive. */
  private readonly archiveRow: HTMLElement;
  private readonly archiveButton: HTMLButtonElement;
  /** An archive this page sent has not answered yet. */
  private archiving = false;
  /** Where an approved plan stands, at the top of the Blueprint (owner
   * 2026-12-20): Plan approved, Being built or Built. */
  private readonly standingBand: PlanStandingBand;
  /** The reading walk of the plan shown while it has a standing band:
   * folded or not, for the standing it was decided in (`standingFoldKey`).
   * A link that opens the walk leaves the key; a new key decides again. */
  private reader: { readonly planId: string; readonly key: string; folded: boolean } | null = null;
  /** What the band last drew, to draw it again when the walk opens. */
  private bandDrawn: { readonly planId: string; readonly words: ReturnType<typeof standingWords>; readonly said: string } | null = null;
  /** The Blueprint's first header row: Where this stands, then the notes
   * to send and a Challenge's findings to sort, when there are. */
  private readonly waitRow: HTMLElement;
  /** The Blueprint pane: what the focus goes back to when nothing else is
   * there to take it. */
  private readonly docPane: HTMLElement;
  /** The boundary between Margo's pane and the right column, from 1100px:
   * BUILD's chat boundary (owner 2026-12-20); plan-main.ts drives it. */
  private readonly splitter: HTMLElement;
  /** The room's own root: FOR YOU sits just before it under 1100px. */
  private readonly roomRoot: HTMLElement;
  /** A press outside the open waiting list closes it. */
  private readonly outside = new AbortController();
  /** The plan whose deck the address asked for, until its first read. */
  private deckFor: string | null;
  private buildFor: string | null;
  private readonly cardFor: string | null;
  /** The card a link opened the deck at, whose FOR YOU row is to show. */
  private revealFor: { readonly planId: string; readonly key: string } | null = null;
  /** What waits besides FOR YOU's rows, for the end card's count. */
  private endCount = 0;
  /** "2 notes to send", in the first header row while notes wait in the
   * tray: it leads to them. */
  private readonly notesRow: HTMLButtonElement;
  /** "Challenge · 3 to sort", while a Challenge's findings wait: it leads to the card. */
  private readonly challengeRow: HTMLButtonElement;
  /** "2 reports wait for a free place in the order reported." */
  private readonly conflictQueue: HTMLElement;
  /** Challenge it, its readers at work, and its findings one at a time (look B). */
  private readonly challenge: ChallengePanel;
  /** Research: the ask, runs at work, and their results one at a time. */
  private readonly research: ResearchPanel;
  private readonly deckStatus: HTMLElement;
  /** "Decided", under a phase-1 Blueprint only: a document has its
   * Decisions chapter. */
  private readonly decidedBox: HTMLElement;
  private readonly decidedHead: HTMLElement;
  private readonly decidedList: HTMLElement;
  private readonly deckLayer: HTMLElement;

  private plans: readonly PlanSummaryJson[] = [];
  private planId: string | null = null;
  /** Margo's pictures, for the plan shown (web/src/ui/plan-pictures.ts). */
  private readonly pictures = new PlanPictureShelf({
    pictures: (planId) => (this.view?.plan.id === planId ? this.view.pictures ?? [] : []),
    load: (planId, key, version, theme) => {
      if (this.client.picture === undefined) return Promise.reject(new Error('This page cannot fetch pictures.'));
      return this.client.picture(planId, key, version, theme);
    },
    notes: (planId) => (this.view?.plan.id === planId ? this.view.notes : []),
    addPictureNote: (planId, text, on) => this.cardWrite(planId, async () => {
      if (this.client.addNote === undefined) throw new Error('This page cannot add notes.');
      await this.client.addNote(planId, text, on);
    }),
    canReact: (planId, place) => this.view?.plan.id === planId && this.view.plan.status === 'planning' && this.shownRevision === null &&
      !place.startsWith('card:') && !place.startsWith('option:'),
    revision: (planId) => (this.view?.plan.id === planId ? this.view.blueprint?.revision ?? 0 : 0),
    showNote: (planId, noteId) => { if (planId === this.planId) this.blueprint.showNote(noteId); },
    reactOffWords: (planId, _place, picture) => {
      if (this.view?.plan.id !== planId) return 'Reactions are off on this picture now.';
      if (this.view.plan.status === 'archived') return 'This plan is archived: reactions are read only.';
      if (this.shownRevision !== null) return 'Reactions are for the latest version of a plan being planned.';
      const latest = (this.view.pictures ?? []).filter((candidate) => candidate.key === picture.key).reduce((most, candidate) => Math.max(most, candidate.version), 0);
      if (picture.version < latest) return 'This is an older version of the picture. React on the latest version.';
      return 'Reactions are off on this picture now.';
    },
  });
  private view: PlanViewJson | null = null;
  /** The shown plan's build view (`GET /api/plans/:id/build`): kept when a
   * read of it fails, so Approve and the cards do not blink away. */
  private build: PlanBuildJson | null = null;
  /** Why the last read of the build view failed, in the owner's words; null
   * once one is read. The page says it, with Try again. */
  private buildError: string | null = null;
  private messages: PlanMessageJson[] = [];
  /** The newest message id a read brought: the next read asks for what came
   * after it. A message added from a write's answer never moves it, so one
   * recorded before that message but not read yet is still read. */
  private readCursor = 0;
  /** One entry (display: contents) per message, holding its divider, bubble and stamp. */
  private readonly messageNodes = new Map<number, HTMLElement>();
  private turn: PlanTurnJson = { state: 'idle', partial: '' };
  private owed = 0;
  /** Owner card answers the planner's last finished turn has not read. */
  private owedAnswers = 0;
  /** The retry row's words while it offers Ask her again for answers Margo
   * owes (#808 A6); null otherwise. */
  private askAgain: string | null = null;
  private liveTurn: LiveTurn = { partial: '', working: null, settling: false };
  private deck: PlanDeckHandle | null = null;
  private deckPlanId: string | null = null;
  /** Each plan's last closed deck: what the owner typed there and did not
   * send, and the lines on its cards, are where the next sitting starts. A
   * closed deck (Escape, Close, Done or another plan) never drops typed
   * words, and settles what was still being sent when it closed. */
  private readonly closedDecks = new Map<string, PlanDeckHandle>();
  /** Mounted decision boards in the deck, updated in place when the plan,
   * build view or turn changes so a typed note and choice stay (#745). */
  private readonly mountedBoards = new Map<string, { readonly root: HTMLElement; readonly handle: PlanBoardHandle; readonly planId: string; readonly key: string; readonly place: 'deck' | 'band' }>();
  /** Words typed in a board's "another take" box and not sent, by card. */
  private readonly boardAsks = new Map<string, string>();
  /** What the owner typed/chose on each board while it waits, kept across a
   * reword so the newest wording opens with the same choice and note. */
  private readonly boardDrafts = new Map<string, { readonly optionId: string | null; readonly note: string }>();
  /** The refusal a board last showed, so a refreshed card shows it again. */
  private readonly boardErrors = new Map<string, string>();
  /** Everything outside the deck's layer that the deck made inert. */
  private inertBehindDeck: HTMLElement[] = [];
  private streamAbort: AbortController | null = null;
  /** The stream has spoken on this connection: it, not a read, says what
   * the turn is doing (a read can be older than the stream's last word). */
  private streamLive = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  /** Bumped whenever another plan is shown: older work never paints. */
  private generation = 0;
  /** Reads of the shown plan are numbered as they start; `paintedRead` is
   * the number of the one whose plan is on screen. A read that lands after
   * a later-started one painted is older than what is shown. */
  private readsStarted = 0;
  private paintedRead = 0;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  /** The running read: let go once it has run `stuckReadMs` while another
   * read is asked for (`stuck` says it has). */
  private runningRead: { readonly abort: AbortController; stuck: boolean } | null = null;
  /** Reads let go since one last ran to its end: the next one's limit is
   * `stuckReadMs` doubled this many times, none from `STUCK_READS_IN_A_ROW`. */
  private readsLetGo = 0;
  /** A read failed: it is tried again after the next of the reconnect waits. */
  private rereadTimer: ReturnType<typeof setTimeout> | null = null;
  /** The next read of the build view while GC creates a repository. */
  private creationTimer: ReturnType<typeof setTimeout> | null = null;
  /** The plan whose approval, creating its repository, this page awaits. */
  private creatingFor: string | null = null;
  private readFailures = 0;
  private readFailedNotice: string | null = null;
  /** A draw threw: the notice it put up, which the next whole draw that
   * works takes down. A draw is never a failed read: nothing reads again. */
  private drawFailedNotice: string | null = null;
  /** The first read of the plan list or of the shown plan failed: tried
   * again after the waits, and at once when the tab wakes. */
  private openAgain: (() => Promise<void>) | null = null;
  private sending = false;
  private retrying = false;
  private repositoriesLoaded = false;
  private stopped = false;

  constructor(options: PlanRoomOptions) {
    this.client = options.client;
    this.router = options.router;
    this.storage = options.storage;
    this.mountDeck = options.mountDeck;
    this.onUnauthorized = options.onUnauthorized;
    this.reconnectDelays = options.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;
    this.stuckReadMs = options.stuckReadMs ?? STUCK_READ_MS;
    this.cardFor = options.cardAsked ?? null;
    this.deckFor = options.deckAsked === true || this.cardFor !== null ? this.router.current() : null;
    this.buildFor = options.buildAsked === true ? this.router.current() : null;
    this.onCounts = options.onCounts ?? null;

    // ── Top bar: the picker and "New plan".
    this.pickerSelect = el('select', 'pp-input plan-picker__select');
    this.pickerSelect.id = 'plan-picker';
    this.pickerSelect.setAttribute('aria-label', 'Plan');
    // Opened (a press, or the focus from the keyboard): the list is read
    // again for the other plans' news, one read at a time.
    this.pickerSelect.addEventListener('pointerdown', () => void this.readPlans());
    this.pickerSelect.addEventListener('focus', () => void this.readPlans());
    this.pickerSelect.addEventListener('change', () => {
      const id = this.pickerSelect.value;
      if (id !== '' && id !== this.planId) {
        this.router.go(id, false);
        void this.show(id);
      }
    });
    this.newButton = el('button', 'pp-btn pp-btn--secondary plan-picker__new', '+ New plan');
    this.newButton.type = 'button';
    this.newButton.id = 'plan-new';
    this.newButton.addEventListener('click', () => this.openNewForm());
    options.pickerRoot.replaceChildren(this.pickerSelect, this.newButton);
    this.pickerSelect.hidden = true;

    // ── Notices (a refused plan, an archived one, a lost connection).
    this.notice = el('div', 'plan-room__notice');
    this.notice.setAttribute('role', 'status');
    this.notice.hidden = true;

    // ── New plan form.
    this.newForm = el('form', 'pp-card plan-new');
    this.newForm.id = 'plan-new-form';
    this.newForm.hidden = true;
    const newTitle = el('h2', 'plan-new__title', 'Start a plan');
    newTitle.id = 'plan-new-title';
    const newLede = el('p', 'plan-new__lede', `Give it a name. Then tell ${PLANNER_NAME} the idea, in your own words.`);
    const nameLabel = el('label', 'plan-new__field');
    nameLabel.append(el('span', 'lbl', 'Name'));
    this.newName = el('input', 'pp-input');
    this.newName.id = 'plan-new-name';
    this.newName.maxLength = 80;
    this.newName.autocomplete = 'off';
    this.newName.placeholder = 'Pantry Pal';
    nameLabel.append(this.newName);
    const repoLabel = el('label', 'plan-new__field');
    repoLabel.append(el('span', 'lbl', 'Repository'));
    this.newRepo = el('select', 'pp-input');
    this.newRepo.id = 'plan-new-repo';
    this.newRepo.append(this.noRepoOption());
    repoLabel.append(this.newRepo);
    this.newGameField = el('label', 'plan-new__check');
    this.newGameField.id = 'plan-new-game-field';
    this.newGame = el('input', 'plan-new__game-box');
    this.newGame.type = 'checkbox';
    this.newGame.id = 'plan-new-game';
    this.newGameField.append(this.newGame, 'This is a game');
    this.newRepo.addEventListener('change', () => { this.newGameField.hidden = this.newRepo.value !== ''; });
    this.newStatus = el('div', 'plan-new__status');
    this.newStatus.setAttribute('role', 'status');
    const newStart = el('button', 'pp-btn', 'Start planning');
    newStart.type = 'submit';
    newStart.id = 'plan-new-start';
    this.newCancel = el('button', 'pp-btn pp-btn--secondary', 'Cancel');
    this.newCancel.type = 'button';
    this.newCancel.addEventListener('click', () => this.closeNewForm(true));
    const newActions = el('div', 'plan-new__actions');
    newActions.append(newStart, this.newCancel);
    this.newForm.append(newTitle, newLede, nameLabel, repoLabel, this.newGameField, newActions, this.newStatus);
    this.newForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.createPlan(newStart);
    });
    this.newDialog = el('dialog', 'plan-new-dialog');
    this.newDialog.setAttribute('aria-labelledby', 'plan-new-title');
    // Escape cancels, as Cancel does; a press on the dimmed room around
    // the card (the dialog's own box, outside the form) too, while the form
    // is untouched.
    this.newDialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.closeNewForm(true);
    });
    this.newDialog.addEventListener('click', (event) => {
      if (event.target === this.newDialog && this.newFormState() === this.newOpenedAs) this.closeNewForm(true);
    });

    // ── The conversation.
    const talk = el('section', 'plan-pane plan-talk');
    talk.id = 'plan-talk';
    talk.setAttribute('aria-label', `${PLANNER_NAME}'s conversation`);
    const talkHead = el('div', 'plan-pane__head');
    this.turnChip = el('span', 'pp-chip plan-turn-chip');
    this.turnChip.id = 'plan-turn';
    talkHead.append(el('span', 'lbl', `${PLANNER_NAME} · planner`), this.turnChip);
    this.scroller = el('div', 'plan-talk__log');
    this.log = el('div', 'plan-talk__msgs');
    this.log.id = 'plan-log';
    this.log.setAttribute('role', 'log');
    this.log.setAttribute('aria-live', 'polite');
    this.logEmpty = el('p', 'plan-talk__empty', `Tell ${PLANNER_NAME} the idea: what it is, who it is for, and what goes wrong for them today. She drafts the Blueprint from it and asks you only what matters.`);
    this.live = el('div', 'plan-msg plan-msg--planner plan-msg--live');
    this.live.id = 'plan-live';
    this.live.hidden = true;
    this.scroller.append(this.log, this.live);
    this.timeline = new ChatTimeline(this.log);
    this.logWrap = el('div', 'plan-talk__log-wrap');
    this.jumpRow = el('div', 'plan-talk__jump-row');
    this.jumpRow.hidden = true;
    this.jumpButton = el('button', 'chat-jump plan-talk__jump', '↓ Latest');
    this.jumpButton.type = 'button';
    this.jumpButton.setAttribute('aria-label', 'Jump to the latest message');
    this.jumpButton.addEventListener('click', () => this.scrollToEnd());
    this.jumpRow.append(this.jumpButton);
    this.logWrap.append(this.scroller, this.jumpRow);
    this.scroller.addEventListener('scroll', () => this.onLogScroll(), { passive: true });
    // Its box changes size when a phone's switch shows it again, the keyboard
    // comes up or the window is resized: the end stays in view for a reader
    // who was there.
    this.logResize = typeof ResizeObserver === 'function' ? new ResizeObserver(() => this.onLogResize()) : null;
    this.logResize?.observe(this.scroller);
    this.retryRow = el('div', 'plan-talk__retry');
    this.retryRow.id = 'plan-retry';
    this.retryRow.hidden = true;
    this.retryText = el('span', 'plan-talk__retry-text');
    this.retryButton = el('button', 'pp-btn pp-btn--secondary', 'Ask her again');
    this.retryButton.type = 'button';
    this.retryButton.addEventListener('click', () => void this.retry());
    this.retryRow.append(this.retryText, this.retryButton);
    this.composeForm = el('form', 'plan-talk__compose');
    this.composeForm.id = 'plan-compose';
    this.composeInput = el('textarea', 'pp-input plan-talk__input');
    this.composeInput.id = 'plan-input';
    this.composeInput.rows = 1;
    this.composeInput.maxLength = 20_000;
    this.composeInput.placeholder = `Tell ${PLANNER_NAME}…`;
    this.composeInput.setAttribute('aria-label', `Message ${PLANNER_NAME}`);
    this.composeAttach = el('button', 'pp-btn pp-btn--icon plan-talk__attach', '📎');
    this.composeAttach.type = 'button';
    this.composeAttach.id = 'plan-attach';
    this.composeAttach.setAttribute('aria-label', 'Attach a picture or clip');
    this.composeAttach.title = 'Attach a picture or clip';
    this.composeAttach.addEventListener('click', () => { this.composeFile.click(); });
    this.composeFile = el('input', 'plan-talk__file');
    this.composeFile.type = 'file';
    this.composeFile.id = 'plan-file';
    this.composeFile.hidden = true;
    this.composeFile.accept = 'image/png,image/jpeg,image/gif,image/webp,video/webm,video/mp4';
    this.composeFile.addEventListener('change', () => {
      const file = this.composeFile.files?.[0];
      if (file !== undefined) this.takeMedia(file);
      this.composeFile.value = '';
    });
    this.composeSend = el('button', 'pp-btn plan-talk__send', 'Send 🚀');
    this.composeSend.type = 'submit';
    this.composeSend.id = 'plan-send';
    const composeRow = el('div', 'plan-talk__compose-row');
    composeRow.append(this.composeAttach, this.composeInput, this.composeSend);
    this.composePending = el('div', 'plan-talk__pending');
    this.composePending.id = 'plan-pending';
    this.composePending.setAttribute('role', 'status');
    this.composePending.setAttribute('aria-live', 'polite');
    this.composePending.hidden = true;
    this.composeForm.append(this.composePending, composeRow, this.composeFile);
    this.composeForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.send();
    });
    this.composer = wireComposerBehavior({ form: this.composeForm, input: this.composeInput, coarse: coarsePointerQuery() });
    // A picture or clip can be dropped anywhere on the composer. The
    // browser's own file handler never gets the drop, even on an archived plan.
    this.composeForm.addEventListener('dragover', (event) => {
      event.preventDefault();
      if (this.view?.plan.status !== 'planning') return;
      this.composeForm.classList.add('plan-talk__compose--drag');
    });
    this.composeForm.addEventListener('dragleave', (event) => {
      if (event.relatedTarget instanceof Node && this.composeForm.contains(event.relatedTarget)) return;
      this.composeForm.classList.remove('plan-talk__compose--drag');
    });
    this.composeForm.addEventListener('drop', (event) => {
      event.preventDefault();
      this.composeForm.classList.remove('plan-talk__compose--drag');
      if (this.view?.plan.status !== 'planning') return;
      const file = event.dataTransfer?.files?.[0];
      if (file === undefined) return;
      this.takeMedia(file);
    });
    this.composeInput.addEventListener('paste', (event) => {
      if (this.view?.plan.status !== 'planning') return;
      const file = [...(event.clipboardData?.files ?? [])][0];
      if (file === undefined) return;
      event.preventDefault();
      this.takeMedia(file);
    });
    this.composeStatus = el('div', 'plan-talk__status');
    this.composeStatus.setAttribute('role', 'status');
    this.scope = el('p', 'plan-talk__scope');
    this.scope.id = 'plan-scope';
    talk.append(talkHead, this.logWrap, this.retryRow, this.composeForm, this.composeStatus, this.scope);

    // ── The Blueprint: two header rows, the road of six chapters, and the
    // chapter card (look C, owner ruling 2026-12-19). No third pane: what
    // waits on the owner is a chip in the first row that opens its list.
    const doc = el('section', 'plan-pane plan-doc');
    doc.id = 'plan-doc';
    doc.setAttribute('aria-label', 'Blueprint');
    // Takes the focus back when the deck closes with nothing left to answer
    // and no chip to go back to.
    doc.tabIndex = -1;
    this.docPane = doc;
    this.docTitle = el('span', 'lbl', 'Blueprint');
    this.docTitle.id = 'plan-doc-title';
    this.modeChip = el('span', 'pp-chip plan-mode-chip', 'GAME DEV');
    this.modeChip.hidden = true;
    this.challenge = new ChallengePanel();
    this.research = new ResearchPanel();

    // Row 1: Where this stands as three chips; at the right end the notes
    // to send and a Challenge's findings to sort, when there are. What
    // waits on the owner is FOR YOU's, above the room (owner ruling
    // 2026-12-19, option A): no chip and no Answer the deck here.
    this.stageStrip = mountPlanStageStrip();
    this.waitRow = el('div', 'plan-doc__row plan-doc__row--wait');

    this.deckStatus = el('div', 'plan-doc__status');
    this.deckStatus.setAttribute('role', 'status');

    this.notesRow = el('button', 'pp-btn pp-btn--secondary plan-sm plan-doc__aside');
    this.notesRow.type = 'button';
    this.notesRow.id = 'plan-notes-waiting';
    this.notesRow.hidden = true;
    this.notesRow.addEventListener('click', () => {
      this.chapters.unfold();
      this.blueprint.showNotes();
    });
    this.challengeRow = el('button', 'pp-btn pp-btn--secondary plan-sm plan-doc__aside plan-doc__aside--challenge');
    this.challengeRow.type = 'button';
    this.challengeRow.id = 'plan-challenge-waiting';
    this.challengeRow.hidden = true;
    this.challengeRow.addEventListener('click', () => {
      this.chapters.unfold();
      this.challenge.focusCard();
    });
    this.conflictQueue = el('span', 'lbl plan-doc__queue');
    this.conflictQueue.id = 'plan-conflict-queue';
    this.conflictQueue.hidden = true;
    this.waitRow.append(this.stageStrip.root, el('span', 'plan-doc__spacer'), this.conflictQueue, this.notesRow, this.challengeRow);

    // Row 2: the version, What changed?, the profile chip, and Challenge it
    // at the right end, with Archive before it (feat/plan-archive).
    const versionBar = el('span', 'plan-doc__version');
    versionBar.id = 'plan-bp-bar';
    const docHeadline = el('span', 'plan-pane__title plan-doc__headline');
    docHeadline.append(this.docTitle, versionBar, this.modeChip);
    // Archive closes the plan for good, and only on the owner's press: a
    // quiet button here; once every heist is merged a line offers it on
    // the Build plan chapter and the end card. Nothing archives by itself.
    this.archiveRow = el('span', 'plan-archive plan-doc__archive');
    this.archiveRow.id = 'plan-archive';
    this.archiveRow.hidden = true;
    this.archiveButton = el('button', 'pp-btn pp-btn--secondary plan-archive__btn', 'Archive plan');
    this.archiveButton.type = 'button';
    this.archiveButton.id = 'plan-archive-open';
    this.archiveButton.addEventListener('click', () => void this.confirmArchive());
    this.archiveRow.append(this.archiveButton);
    const versionRow = el('div', 'plan-doc__row plan-doc__row--version');
    versionRow.append(docHeadline, el('span', 'plan-doc__spacer'), this.archiveRow, this.research.head, this.challenge.head);
    const docHead = el('div', 'plan-doc__head');
    docHead.append(this.waitRow, this.deckStatus, versionRow);

    this.docBody = el('div', 'plan-doc__body');
    this.docBody.id = 'plan-doc-body';
    // What the pointer or finger is on in the Blueprint stays where it is
    // when Challenge's or Research's stage above it changes (keep-in-place.ts).
    this.docBody.dataset['anchor'] = 'blueprint';
    this.blueprint = mountPlanBlueprint(this.docBody, options.blueprintParts ?? BLUEPRINT_PARTS, {
      bar: versionBar,
      // A link into the Blueprint opens the chapter its spot is in (and, on
      // a phone, the Blueprint) before the spot takes the focus.
      reveal: (target) => {
        this.showPane('doc');
        this.chapters.reveal(target);
      },
    });
    this.chapters = new PlanChapters({
      body: this.docBody,
      version: () => this.view?.blueprint?.revision ?? null,
      endRows: (into) => this.fillEnd(into),
      onChange: (_key, ending) => {
        // The end card is about the plan as it stands: What changed? is
        // put away, not left pressed over it.
        if (ending) this.drawAlone(() => this.blueprint.endComparing());
      },
      // A link, What changed? or an earlier version opened the walk: it
      // stays open until the owner folds it or the standing changes.
      onUnfold: () => this.readerOpened(),
    });
    this.standingBand = new PlanStandingBand({
      toggle: () => this.toggleReader(),
      changePlan: () => this.changePlan(),
      goApprove: () => {
        this.showPane('doc');
        this.blueprint.showApprove();
      },
    });
    // A phase-1 Blueprint is one text: what was decided is listed under it,
    // as a document lists it in its Decisions chapter.
    this.decidedBox = el('div', 'plan-decided-box');
    this.decidedHead = el('span', 'lbl plan-decided-box__head', 'Decided');
    this.decidedHead.hidden = true;
    this.decidedList = el('div', 'plan-wait__list plan-decided-box__list');
    this.decidedList.id = 'plan-decided';
    this.decidedBox.append(this.decidedHead, this.decidedList);
    this.chapters.panel.append(this.decidedBox);
    doc.append(this.standingBand.root, docHead, this.challenge.stage, this.research.stage, this.chapters.road, this.chapters.card);
    this.challenge.keepInPlace(doc);
    // The pane's heading names an earlier revision while the page shows one.
    this.docBody.addEventListener(BLUEPRINT_SHOWN_EVENT, (event) => {
      this.shownRevision = (event as CustomEvent<number | null>).detail;
      // An earlier version is read page by page: the walk opens.
      if (this.shownRevision !== null) this.chapters.unfold();
      this.docTitle.textContent = blueprintPaneTitle(this.view?.blueprint?.revision ?? null, this.shownRevision);
      this.updateBoards();
    });
    // "R7" in Margo's words opens Requirements at it.
    this.log.addEventListener('click', (event) => {
      const place = (event.target as Element | null)?.closest<HTMLElement>('[data-requirement]');
      if (place === null || place === undefined) return;
      this.showRequirement(place.dataset['requirement']!);
    });

    // BUILD's chat boundary between Margo's pane and the right column
    // (owner 2026-12-20): the same words, keys and gestures; hidden under
    // 1100px, where one pane shows at a time.
    this.splitter = el('div', 'splitter plan-splitter');
    this.splitter.id = 'plan-splitter';
    this.splitter.setAttribute('role', 'separator');
    this.splitter.setAttribute('aria-orientation', 'vertical');
    this.splitter.setAttribute('aria-label', `Resize ${PLANNER_NAME}'s pane`);
    this.splitter.title = 'Drag to resize · double-click to reset';
    this.splitter.tabIndex = 0;

    this.panes = el('div', 'plan-room__panes');
    this.panes.hidden = true;
    this.panes.dataset['view'] = 'doc';
    this.panes.append(talk, this.splitter, doc);

    // ── A phone's switch: Margo or the Blueprint, one at a time.
    this.viewSwitch = el('div', 'plan-switch');
    this.viewSwitch.id = 'plan-switch';
    this.viewSwitch.setAttribute('role', 'group');
    this.viewSwitch.setAttribute('aria-label', 'Show');
    this.viewSwitch.hidden = true;
    this.talkBadge = el('span', 'plan-switch__badge');
    this.talkBadge.setAttribute('aria-hidden', 'true');
    this.talkBadge.hidden = true;
    this.talkUnreadWords = el('span', 'plan-switch__sr');
    for (const [view, words] of [['talk', PLANNER_NAME], ['doc', 'Blueprint']] as const) {
      const button = el('button', 'plan-switch__btn', words);
      button.type = 'button';
      button.id = `plan-show-${view}`;
      button.dataset['view'] = view;
      button.setAttribute('aria-pressed', String(view === 'doc'));
      button.addEventListener('click', () => this.showPane(view));
      if (view === 'talk') {
        button.dataset['unread'] = '0';
        button.append(this.talkBadge, this.talkUnreadWords);
      }
      this.viewSwitch.append(button);
    }
    // Two panes side by side: every reply is in view.
    window.matchMedia(PHONE_QUERY).addEventListener('change', (event) => {
      if (!event.matches) this.setUnread(0);
      this.placeBand();
    }, { signal: this.outside.signal });

    // ── The deck's layer: over the page, the deck inside. While it is up
    // the page behind takes no focus, and Escape puts the deck away.
    this.deckLayer = el('div', 'plan-deck-layer');
    this.deckLayer.id = 'plan-deck-layer';
    this.deckLayer.hidden = true;
    this.deckLayer.setAttribute('role', 'dialog');
    this.deckLayer.setAttribute('aria-modal', 'true');
    this.deckLayer.setAttribute('aria-label', `${PLANNER_NAME}'s questions`);
    this.deckLayer.addEventListener('keydown', (event) => {
      // An Escape that cancels an input method's composition is not for us.
      if (event.key !== 'Escape' || event.defaultPrevented || isComposing(event)) return;
      event.preventDefault();
      this.closeDeck();
    });

    // FOR YOU (owner ruling 2026-12-19, option A): BUILD's rows for the
    // plan shown, answered under their row. From 1100px it heads the right
    // column beside Margo, as BUILD's does beside Gru (owner 2026-12-20);
    // under it, above the room.
    this.roomRoot = options.root;
    const bandRoot = options.forYouRoot ?? el('section');
    if (options.forYouRoot === undefined) options.root.before(bandRoot);
    this.forYou = new PlanForYouBand(bandRoot, {
      // The questions row names no card: past the ones with their own row.
      openDeck: (cardKey) => this.openDeck(cardKey ?? this.moreQuestionsAt()),
      mountBoard: (host, cardKey) => this.mountBandBoard(host, cardKey),
      lendBuild: (host) => this.blueprint.lendBuild(host),
      showBuildPlan: (approve) => {
        this.showPane('doc');
        if (approve && this.blueprint.showApprove()) return;
        this.chapters.show('build', { focus: 'heading' });
      },
    });

    options.root.replaceChildren(this.notice, this.newForm, this.viewSwitch, this.panes, this.deckLayer, this.newDialog);
    this.placeBand();
    this.router.listen(() => {
      const id = this.router.current();
      if (id !== null && id !== this.planId) void this.show(id);
    });
  }

  /** Read the plans and show the one the address names, or the last one
   * this browser showed, or the newest. */
  async start(): Promise<void> {
    const generation = this.generation;
    let plans: readonly PlanSummaryJson[];
    try {
      plans = await this.client.list();
    } catch (error) {
      if (generation !== this.generation || this.refused(error)) return;
      this.say(`The plans could not be read. ${failureWords(error)} Trying again…`);
      this.tryOpenAgain(generation, () => this.start());
      return;
    }
    // A plan started or picked meanwhile is the one shown.
    if (generation !== this.generation || this.stopped) return;
    this.plans = plans;
    this.stopReread();
    this.clearNotice();
    this.renderPicker();
    const named = this.router.current();
    if (named !== null) {
      await this.show(named);
      return;
    }
    const last = this.storage.getItem(LAST_PLAN_KEY);
    const pick = this.plans.find((plan) => plan.id === last) ?? this.plans[0];
    if (pick === undefined) {
      this.openNewForm();
      return;
    }
    this.router.go(pick.id, true);
    await this.show(pick.id);
  }

  /** Stop the stream, close the deck and let the Blueprint's parts go (the
   * page is going away). */
  stop(): void {
    this.stopped = true;
    this.forYou.dispose();
    this.timeline.reset();
    this.pictures.dispose();
    this.generation += 1;
    this.endStream();
    this.stopReread();
    if (this.creationTimer !== null) clearTimeout(this.creationTimer);
    this.creationTimer = null;
    this.closeDeck();
    this.blueprint.showEmpty();
    this.challenge.update(null);
    this.research.update(null);
    this.chapters.dispose();
    this.logResize?.disconnect();
    this.outside.abort();
  }

  /** FOR YOU's place for the window's width: from 1100px at the head of
   * the right column, over the Blueprint (BUILD's layout, owner
   * 2026-12-20); under it, or while no plan is on screen, just before the
   * room, above the switch. The DOM order is the order seen, so the keys
   * go Margo, FOR YOU, the Blueprint where they sit side by side. What
   * had the focus in it keeps it across the move. */
  private placeBand(): void {
    const band = this.forYou.root;
    const beside = !this.panes.hidden && !window.matchMedia(PHONE_QUERY).matches;
    if (beside ? band.nextElementSibling === this.docPane : band.nextElementSibling === this.roomRoot) return;
    const active = band.ownerDocument.activeElement;
    const focused = active instanceof HTMLElement && band.contains(active) ? active : null;
    if (beside) this.panes.insertBefore(band, this.docPane);
    else this.roomRoot.before(band);
    focused?.focus({ preventScroll: true });
  }

  /** The tab woke or came back online: a stream a sleep cut off may end
   * without a word, so open it again and read what was missed. */
  wake(): void {
    if (this.stopped) return;
    const again = this.openAgain;
    if (again !== null) {
      // The first read failed: try it now, not after the wait.
      this.stopReread();
      void again();
      return;
    }
    if (this.planId === null || this.view === null) return;
    this.endStream();
    this.reconnectAttempt = 1;
    this.openStream(this.generation);
  }

  /** Wake when the tab is shown again or the network comes back. */
  wakeOn(doc: Pick<Document, 'addEventListener' | 'visibilityState'>, win: Pick<Window, 'addEventListener'>): void {
    doc.addEventListener('visibilitychange', () => {
      if (doc.visibilityState === 'visible') this.wake();
    });
    win.addEventListener('online', () => this.wake());
  }

  /** Called after each answer given on this page (a card, a board, the
   * build plan): the page reads BUILD's rows again at once. */
  onAnswered(listener: () => void): void {
    this.answeredListeners.push(listener);
  }

  private tellAnswered(): void {
    for (const listener of this.answeredListeners) listener();
  }

  /** The shown plan, for tests and the page. */
  get shownPlanId(): string | null {
    return this.planId;
  }

  // ------------------------------------------------------------------
  // Showing a plan
  // ------------------------------------------------------------------

  async show(planId: string): Promise<void> {
    const generation = ++this.generation;
    // The deck the address asked for is that plan's only.
    if (planId !== this.deckFor) this.deckFor = null;
    if (planId !== this.buildFor) this.buildFor = null;
    if (planId !== this.revealFor?.planId) this.revealFor = null;
    this.endStream();
    this.stopReread();
    this.closeDeck();
    this.planId = planId;
    this.view = null;
    this.build = null;
    this.buildError = null;
    this.paintedRead = 0;
    this.messages = [];
    this.readCursor = 0;
    this.messageNodes.clear();
    this.timeline.reset();
    this.logDrawn = false;
    this.setUnread(0);
    this.stickToBottom = true;
    this.lastLogScrollTop = 0;
    this.scroller.scrollTop = 0;
    this.jumpRow.hidden = true;
    this.clearOwnerMedia();
    this.clearPendingMedia();
    this.log.replaceChildren();
    this.turn = { state: 'idle', partial: '' };
    this.owed = 0;
    this.owedAnswers = 0;
    this.askAgain = null;
    this.liveTurn = { partial: '', working: null, settling: false };
    this.composeStatus.textContent = '';
    this.deckStatus.textContent = '';
    this.closeNewForm();
    this.clearNotice();
    this.forYou.close();
    this.chapterFor = null;
    this.paneFor = null;
    this.renderPicker();
    // The last plan's Blueprint parts are let go; this plan's are made
    // when it is read.
    this.renderBlueprint();
    await this.firstRead(planId, generation);
  }

  /** The shown plan's first read; a failed one is tried again. */
  private async firstRead(planId: string, generation: number): Promise<void> {
    const read = ++this.readsStarted;
    let view: PlanViewJson;
    let conversation: PlanConversationJson;
    let build: PlanBuildJson | null;
    let buildFailed: string | null = null;
    try {
      [view, conversation, build] = await Promise.all([
        this.client.view(planId),
        this.client.messages(planId),
        this.client.build(planId).catch((error: unknown): PlanBuildJson | null => {
          buildFailed = buildReadFailure(error);
          return null;
        }),
      ]);
    } catch (error) {
      if (generation !== this.generation || this.refused(error)) return;
      // A read that began after this one has the plan on screen: it stays,
      // and only what this read would have opened is left to open.
      if (this.paintedRead > read) {
        this.opened(planId, generation);
        return;
      }
      this.panes.hidden = true;
      this.placeBand();
      this.viewSwitch.hidden = true;
      if (error instanceof PlanClientError && error.code === 'plan_not_found') {
        this.say(this.notHere('This plan is not here.'));
      } else {
        this.say(`The plan could not be read. ${failureWords(error)} Trying again…`);
        this.tryOpenAgain(generation, () => this.firstRead(planId, generation));
      }
      return;
    }
    if (generation !== this.generation || this.stopped) return;
    // A read of this plan that began after this one may have painted it
    // already (one folded into a read of the plan shown before): it is the
    // newer, so this one is dropped. One that began before is older.
    if (read > this.paintedRead) {
      this.paintedRead = read;
      this.view = view;
      if (build !== null) this.build = build;
      this.buildError = buildFailed;
      this.mergeConversation(conversation);
    }
    this.opened(planId, generation);
  }

  /** The shown plan is on screen: what its first read opens. */
  private opened(planId: string, generation: number): void {
    this.pictures.keepOnly(planId);
    this.stopReread();
    this.clearNotice();
    this.storage.setItem(LAST_PLAN_KEY, planId);
    this.panes.hidden = false;
    this.placeBand();
    this.viewSwitch.hidden = false;
    this.renderAll();
    this.drawAlone(() => this.openChapter(planId));
    if (this.streamAbort === null && this.reconnectTimer === null) this.openStream(generation);
    if (this.deckFor === planId) {
      this.deckFor = null;
      const at = this.cardFor;
      if (at !== null) {
        if (this.view !== null && this.view.questions.some((question) => question.key === at && question.status !== 'withdrawn')) {
          // A card's link leads into the Blueprint: the walk is open behind it.
          this.chapters.unfold();
          this.openDeck(at);
          // Its FOR YOU row shows under the deck, past BUILD's window if
          // need be, once BUILD's rows are read (drawForYou).
          this.revealFor = { planId, key: at };
          this.drawForYou();
        } else this.say('That card is not here on this plan.');
      } else if (this.view !== null && waitingQuestions(this.view.questions).length > 0) this.openDeck(this.moreQuestionsAt());
    }
  }

  /** Read the plan list again, for the picker: when it opens, and after a
   * plan is started or archived. A read already out is the one. A failed
   * read says so; the picker keeps what it had, and its next opening reads
   * again. */
  private readPlans(): Promise<void> {
    this.listing ??= (async () => {
      try {
        const plans = await this.client.list();
        if (this.stopped) return;
        this.plans = plans;
        this.renderPicker();
      } catch (error) {
        if (this.stopped || this.refused(error)) return;
        this.say(`The plan list could not be read again. ${failureWords(error)} It is read again when you open it.`);
      } finally {
        this.listing = null;
      }
    })();
    return this.listing;
  }

  /** "Not here": pick another plan if there is one, else start one. */
  private notHere(what: string): string {
    const others = this.plans.some((plan) => plan.id !== this.planId);
    return others ? `${what} Pick another one above, or start a new plan.` : `${what} Start a new plan.`;
  }

  /** Read the plan and the messages after the last one again. Calls that
   * arrive while one runs fold into one more read after it; a running read
   * already out for `stuckReadMs` is let go so that one starts at once. */
  private refresh(): Promise<void> {
    if (this.refreshing !== null) {
      this.refreshAgain = true;
      if (this.runningRead?.stuck === true) this.runningRead.abort.abort();
      return this.refreshing;
    }
    const run = async (): Promise<void> => {
      do {
        this.refreshAgain = false;
        await this.refreshOnce();
      } while (this.refreshAgain && !this.stopped);
    };
    this.refreshing = run().finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refreshOnce(): Promise<void> {
    const planId = this.planId;
    if (planId === null) return;
    const generation = this.generation;
    const read = ++this.readsStarted;
    const after = this.readCursor;
    const settled = this.liveTurn.settling;
    let buildFailed: string | null = null;
    const running = { abort: new AbortController(), stuck: false };
    const { signal } = running.abort;
    this.runningRead = running;
    // Out this long: overtaken by a read already asked for, or the next one.
    const stuckTimer = this.readsLetGo >= STUCK_READS_IN_A_ROW ? undefined : setTimeout(() => {
      running.stuck = true;
      if (this.refreshAgain) running.abort.abort();
    }, this.stuckReadMs * 2 ** this.readsLetGo);
    try {
      // Let go at once when overtaken, though a request has not settled:
      // its late answer is never painted and never merges a message.
      // The plan list is not read here: only the picker shows it, and it is
      // read when the picker opens and after a plan is started or archived.
      const [view, conversation, build] = await untilAborted(Promise.all([
        this.client.view(planId, signal),
        this.client.messages(planId, after, signal),
        // A read of the build view that fails leaves it as it was and says
        // why: the plan itself still reads.
        this.client.build(planId, signal).catch((error: unknown): PlanBuildJson | null => {
          buildFailed = buildReadFailure(error);
          return null;
        }),
      ]), signal);
      if (generation !== this.generation) return;
      // A read of this plan that began after this one painted it already (a
      // first read tried again): it is the newer, so this one is dropped
      // whole, as an older first read is. What she owes and her turn it
      // brought are older than what is on screen.
      if (read <= this.paintedRead) return;
      this.paintedRead = read;
      this.view = view;
      if (build !== null) this.build = build;
      this.buildError = buildFailed;
      this.readFailures = 0;
      if (this.readFailedNotice !== null && this.notice.textContent === this.readFailedNotice) this.clearNotice();
      this.readFailedNotice = null;
      const answered = this.mergeConversation(conversation);
      // Her turn ended: a read that began after that has her reply, and any
      // read that brings her reply (or GC's notice) has it too. Either way
      // the live bubble goes, so the reply is never on screen twice.
      if (settled || answered) this.liveTurn.settling = false;
      this.renderAll();
      // Her first version of a plan begun from nothing opens at the stop that waits.
      const shown = this.planId;
      if (shown !== null) this.drawAlone(() => this.openChapter(shown));
    } catch (error) {
      // Overtaken: not a failure. No notice, no wait; the next read runs now.
      if (signal.aborted) {
        this.readsLetGo += 1;
        return;
      }
      if (generation !== this.generation || this.refused(error)) return;
      if (error instanceof PlanClientError && error.code === 'plan_not_found') {
        this.say(this.notHere('This plan is not here any more.'));
        return;
      }
      // Tried again, so her ended turn's bubble is never left up for good.
      this.readFailedNotice = `The plan could not be read again. ${failureWords(error)} Trying again…`;
      this.say(this.readFailedNotice);
      this.scheduleReread(generation, () => this.refresh());
    } finally {
      clearTimeout(stuckTimer);
      if (this.runningRead === running) this.runningRead = null;
      // It ran to its end (an answer or a failure): the link answers.
      if (!signal.aborted) this.readsLetGo = 0;
    }
  }

  /** A first read failed: `read` runs again after the next wait, or when the tab wakes. */
  private tryOpenAgain(generation: number, read: () => Promise<void>): void {
    // It reads everything a read again would: it takes the timer's place.
    if (this.rereadTimer !== null) clearTimeout(this.rereadTimer);
    this.rereadTimer = null;
    this.openAgain = read;
    this.scheduleReread(generation, read);
  }

  private scheduleReread(generation: number, read: () => Promise<void>): void {
    if (this.rereadTimer !== null) return;
    const delay = this.reconnectDelays[Math.min(this.readFailures, this.reconnectDelays.length - 1)] ?? 1_000;
    this.readFailures += 1;
    this.rereadTimer = setTimeout(() => {
      this.rereadTimer = null;
      this.openAgain = null;
      if (generation === this.generation && !this.stopped) void read();
    }, delay);
  }

  private stopReread(): void {
    if (this.rereadTimer !== null) clearTimeout(this.rereadTimer);
    this.rereadTimer = null;
    this.readFailures = 0;
    this.readFailedNotice = null;
    this.openAgain = null;
  }

  /** Merge what a read brought; true when it brought a message from her or
   * from GC that was not here yet. */
  private mergeConversation(conversation: PlanConversationJson): boolean {
    const known = new Set(this.messages.map((message) => message.id));
    let answered = false;
    for (const message of conversation.messages) {
      this.readCursor = Math.max(this.readCursor, message.id);
      if (known.has(message.id)) continue;
      this.messages.push(message);
      if (message.author !== 'owner') answered = true;
    }
    this.messages.sort((a, b) => a.id - b.id);
    this.owed = conversation.owed;
    this.owedAnswers = conversation.owedAnswers;
    // The stream is the live truth while it runs; a read only says what the
    // turn is doing before the stream has spoken, or while it is down.
    if (!this.streamLive) {
      this.turn = conversation.turn;
      if (this.turn.state === 'thinking') this.liveTurn.partial = this.turn.partial;
    }
    return answered;
  }

  // ------------------------------------------------------------------
  // The live stream
  // ------------------------------------------------------------------

  private openStream(generation: number): void {
    const planId = this.planId;
    if (planId === null || this.stopped) return;
    const controller = new AbortController();
    this.streamAbort = controller;
    let opened = false;
    const reconnecting = this.reconnectAttempt > 0;
    this.client
      .stream(planId, (event) => {
        if (generation !== this.generation) return;
        if (!opened) {
          opened = true;
          this.streamLive = true;
          this.reconnectAttempt = 0;
          // Only the connection notice goes when the stream speaks: a
          // notice the first read left (an unknown ?card=, say) stays.
          if (reconnecting && this.notice.textContent === 'Lost the live connection to GC. Reconnecting…') this.clearNotice();
          // Nothing is replayed: what happened while the stream was down
          // is read from the plan and the conversation.
          if (reconnecting) void this.refresh();
        }
        this.onStreamEvent(event);
      }, controller.signal)
      .then(
        () => this.streamEnded(generation, controller, null),
        (error: unknown) => this.streamEnded(generation, controller, error),
      );
  }

  private streamEnded(generation: number, controller: AbortController, error: unknown): void {
    if (controller.signal.aborted || generation !== this.generation || this.stopped) return;
    if (this.streamAbort === controller) this.streamAbort = null;
    this.streamLive = false;
    if (error !== null && this.refused(error)) return;
    if (error instanceof PlanClientError && error.code === 'plan_not_found') {
      this.say(this.notHere('This plan is not here any more.'));
      return;
    }
    const delay = this.reconnectDelays[Math.min(this.reconnectAttempt, this.reconnectDelays.length - 1)] ?? 1_000;
    this.reconnectAttempt += 1;
    if (this.reconnectAttempt > 1) this.say('Lost the live connection to GC. Reconnecting…');
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (generation === this.generation) this.openStream(generation);
    }, delay);
  }

  private endStream(): void {
    this.streamAbort?.abort();
    this.streamAbort = null;
    this.streamLive = false;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
  }

  private onStreamEvent(event: PlanStreamEventJson): void {
    switch (event.type) {
      case 'turn': {
        const wasRunning = this.turn.state === 'thinking';
        this.turn = { state: event.state, partial: event.partial, ...(event.answersWakeAt === undefined ? {} : { answersWakeAt: event.answersWakeAt }) };
        if (event.state === 'thinking') {
          this.liveTurn = { partial: event.partial, working: wasRunning ? this.liveTurn.working : null, settling: false };
        } else {
          // Her turn ended (or has not begun): keep what she said on screen
          // until the recorded reply is read, so nothing blinks away.
          this.liveTurn.working = null;
          this.liveTurn.settling = wasRunning;
          if (wasRunning) void this.refresh();
        }
        break;
      }
      case 'delta':
        this.liveTurn.partial += event.text;
        this.liveTurn.working = null;
        break;
      case 'tool':
        // What she said before a tool call was working talk; her reply
        // starts again after it.
        this.liveTurn.partial = '';
        this.liveTurn.working = event.name;
        break;
      case 'plan':
        void this.refresh();
        return;
    }
    this.drawAlone(() => this.renderTurn());
  }

  // ------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------

  /** Choose or drop a picture or clip for the next message: sniffed from
   * its first bytes (the browser's MIME can be empty), checked against the
   * same 10 MB cap GC holds it to, with plain words when it cannot go. */
  private takeMedia(file: File): void {
    if (this.view?.plan.status !== 'planning') return;
    this.composeStatus.textContent = '';
    if (file.size > PICTURE_FILE_MAX_BYTES) {
      this.composeStatus.textContent = 'That file is over 10 MB; a picture or clip is at most 10 MB. Shorten the clip or lower its resolution.';
      return;
    }
    if (file.size === 0) {
      this.composeStatus.textContent = 'That file is empty: choose a picture or a short clip.';
      return;
    }
    const planId = this.planId;
    void this.sniffAndTakeMedia(file, planId);
  }

  private async sniffAndTakeMedia(file: File, planId: string | null): Promise<void> {
    let mediaType: OwnerMediaType | null = null;
    try {
      const head = new Uint8Array(await file.slice(0, 64).arrayBuffer());
      mediaType = sniffOwnerMediaType(head);
    } catch {
      mediaType = null;
    }
    if (planId !== this.planId || this.view?.plan.status !== 'planning') return;
    if (mediaType === null) {
      this.composeStatus.textContent = 'That file is not a picture or clip GC can use: send a PNG, JPEG, GIF or WebP picture, or a WebM or MP4 clip.';
      return;
    }
    this.clearPendingMedia();
    const kind: OwnerMediaKind = mediaType.startsWith('video/') ? 'clip' : 'picture';
    const name = file.name === '' ? (kind === 'picture' ? 'picture' : 'clip') : file.name;
    const preview = kind === 'picture' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(file) : null;
    this.pendingMedia = { file, kind, name, preview };
    this.renderPendingMedia();
    this.revealPending();
    this.composeInput.focus();
  }

  /** Bring the pending attachment into view on a phone, where the composer
   * sits near the bottom of the screen. */
  private revealPending(): void {
    const scroll = (): void => { this.composePending.scrollIntoView?.({ block: 'nearest' }); };
    scroll();
    const view = this.composePending.ownerDocument.defaultView;
    view?.requestAnimationFrame?.(() => scroll());
  }

  /** Take the pending picture or clip back out of the composer. */
  private clearPendingMedia(): void {
    if (this.pendingMedia?.preview !== null && this.pendingMedia?.preview !== undefined) {
      URL.revokeObjectURL(this.pendingMedia.preview);
    }
    this.pendingMedia = null;
    if (this.composePending !== undefined) this.renderPendingMedia();
  }

  private renderPendingMedia(): void {
    const pending = this.pendingMedia;
    this.composePending.hidden = pending === null;
    this.composePending.replaceChildren();
    if (pending === null) return;
    const chip = el('div', 'plan-talk__chip');
    if (pending.preview !== null) {
      const image = el('img', 'plan-talk__chip-thumb');
      image.src = pending.preview;
      image.alt = '';
      chip.append(image);
    }
    const words = el('span', 'plan-talk__chip-words');
    words.append(
      el('b', '', pending.kind === 'picture' ? 'Picture' : 'Clip'),
      ` ${pending.name} · ${mediaSize(pending.file.size)}`,
    );
    const remove = el('button', 'pp-btn pp-btn--secondary plan-talk__chip-remove', 'Remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', `Remove ${pending.kind === 'picture' ? 'picture' : 'clip'} ${pending.name}`);
    remove.addEventListener('click', () => {
      this.clearPendingMedia();
      this.composeAttach.focus();
    });
    chip.append(words, remove);
    const line = el('div', 'plan-talk__pending-line');
    line.append(chip);
    const note = el('span', 'plan-talk__pending-kind', pending.kind === 'picture'
      ? `${PLANNER_NAME} sees this picture.`
      : `${PLANNER_NAME} is told a clip was sent; she does not see its frames.`);
    line.append(note);
    this.composePending.append(line);
  }

  private clearOwnerMedia(): void {
    for (const url of this.ownerMediaUrls.values()) URL.revokeObjectURL(url);
    this.ownerMediaUrls.clear();
  }

  private async send(): Promise<void> {
    const planId = this.planId;
    const typed = this.composeInput.value;
    const text = typed.trim();
    const pending = this.pendingMedia;
    if (planId === null || (text === '' && pending === null) || this.sending || this.view?.plan.status !== 'planning') return;
    this.sending = true;
    this.composeSend.disabled = true;
    this.composeAttach.disabled = true;
    this.composeFile.disabled = true;
    this.composeStatus.textContent = '';
    try {
      const sent = pending === null
        ? await this.client.say(planId, text)
        : await this.sendWithMedia(planId, text, pending);
      if (planId !== this.planId) return;
      // The box is emptied only of what was sent: words typed after it stay,
      // and a box the owner changed meanwhile is left as they made it.
      const now = this.composeInput.value;
      if (now === typed) this.composeInput.value = '';
      else if (now.startsWith(typed)) this.composeInput.value = now.slice(typed.length).trimStart();
      this.composer.autosize();
      if (pending !== null && this.pendingMedia === pending) this.clearPendingMedia();
      this.addMessages([sent.message]);
      this.scrollToEnd();
      this.owed = Math.max(this.owed, 1);
      this.applyTurn(sent.turn);
    } catch (error) {
      if (this.refused(error)) return;
      if (planId === this.planId) this.composeStatus.textContent = `Not sent: ${failureWords(error)}`;
    } finally {
      this.sending = false;
      const withheld: string | undefined = this.view?.plan.status;
      const archived = withheld === 'archived';
      this.composeSend.disabled = archived;
      this.composeAttach.disabled = archived;
      this.composeFile.disabled = archived;
    }
  }

  private async sendWithMedia(
    planId: string,
    text: string,
    pending: NonNullable<PlanRoomView['pendingMedia']>,
  ): Promise<Awaited<ReturnType<PlanClient['say']>>> {
    if (this.client.sayWithMedia === undefined) throw new Error('This page cannot attach pictures.');
    const content_base64 = await fileBase64(pending.file);
    return this.client.sayWithMedia(planId, { text, name: pending.name, content_base64 });
  }

  /** A write's answer says what the turn is doing; the stream, while it
   * is live, has said it already, and maybe something newer since. */
  private applyTurn(turn: PlanTurnJson): void {
    if (!this.streamLive) this.turn = turn;
    this.drawAlone(() => this.renderTurn());
  }

  /** Draw one part outside renderAll. A throw is said, never thrown into a
   * read's catch (it would read again for good), into the stream (it would
   * take it for a lost connection and connect again) or into a write's
   * catch (the write went through: "Not sent" would be untrue). */
  private drawAlone(draw: () => void): void {
    try {
      draw();
    } catch (error) {
      this.drawFailed(error);
    }
  }

  private async retry(): Promise<void> {
    const planId = this.planId;
    if (planId === null || this.retrying) return;
    this.retrying = true;
    this.retryButton.disabled = true;
    try {
      const turn = await this.client.retry(planId);
      if (planId !== this.planId) return;
      this.applyTurn(turn);
    } catch (error) {
      if (this.refused(error)) return;
      if (error instanceof PlanClientError && error.code === 'nothing_owed') {
        await this.refresh();
      } else if (planId === this.planId) {
        this.composeStatus.textContent = `Could not ask again: ${failureWords(error)}`;
      }
    } finally {
      this.retrying = false;
      this.retryButton.disabled = false;
    }
  }

  private openNewForm(): void {
    const above = this.plans.length > 0;
    this.newForm.hidden = false;
    this.newCancel.hidden = !above;
    this.newStatus.textContent = '';
    if (above) {
      // Above a shown plan: in the dialog, the room left as it is.
      if (this.newForm.parentElement !== this.newDialog) this.newDialog.append(this.newForm);
      if (!this.newDialog.open) {
        if (typeof this.newDialog.showModal === 'function') this.newDialog.showModal();
        else this.newDialog.setAttribute('open', '');
        this.newOpenedAs = this.newFormState();
      }
    } else if (this.newForm.parentElement === this.newDialog) {
      // No plan left to go back to: the form is the room again.
      this.notice.after(this.newForm);
    }
    this.newName.focus();
    if (!this.repositoriesLoaded) {
      this.repositoriesLoaded = true;
      void this.loadRepositories();
    }
  }

  /** What the New plan form holds, to tell whether it was touched. */
  private newFormState(): string {
    return JSON.stringify([this.newName.value, this.newRepo.value, this.newGame.checked]);
  }

  /** Put the form away; `returnFocus` (Cancel, Escape, a press around it)
   * puts the focus back on "+ New plan". */
  private closeNewForm(returnFocus = false): void {
    const wasOpen = !this.newForm.hidden;
    this.newForm.hidden = true;
    if (this.newDialog.open) {
      if (typeof this.newDialog.close === 'function') this.newDialog.close();
      else this.newDialog.removeAttribute('open');
    }
    if (returnFocus && wasOpen) this.newButton.focus();
  }

  private noRepoOption(): HTMLOptionElement {
    const option = el('option', '', 'No repository yet');
    option.value = '';
    return option;
  }

  private async loadRepositories(): Promise<void> {
    let repositories: readonly PlanRepositoryJson[];
    try {
      repositories = await this.client.repositories();
    } catch {
      // The plan still starts without one; a repository can be named later.
      repositories = [];
    }
    const chosen = this.newRepo.value;
    this.newRepo.replaceChildren(
      this.noRepoOption(),
      ...repositories.map((repository) => {
        const option = el('option', '', repository.displayName === repository.name ? repository.name : `${repository.displayName} (${repository.name})`);
        option.value = repository.name;
        return option;
      }),
    );
    this.newRepo.value = repositories.some((repository) => repository.name === chosen) ? chosen : '';
    this.newGameField.hidden = this.newRepo.value !== '';
  }

  private async createPlan(button: HTMLButtonElement): Promise<void> {
    const name = this.newName.value.trim();
    if (name === '') {
      this.newStatus.textContent = 'Give the plan a name first.';
      return;
    }
    button.disabled = true;
    this.newStatus.textContent = '';
    try {
      const repo = this.newRepo.value === '' ? null : this.newRepo.value;
      const plan = await this.client.create({ name, repo, ...(repo === null && this.newGame.checked ? { game: true } : {}) });
      this.newName.value = '';
      this.newGame.checked = false;
      this.plans = [{ ...plan, openQuestions: 0, oldestWaitingAt: null, shape: null }, ...this.plans.filter((known) => known.id !== plan.id)];
      this.router.go(plan.id, false);
      await this.show(plan.id);
      void this.readPlans();
      this.composeInput.focus();
    } catch (error) {
      if (this.refused(error)) return;
      this.newStatus.textContent = `The plan was not started: ${failureWords(error)}`;
    } finally {
      button.disabled = false;
    }
  }

  // ------------------------------------------------------------------
  // The deck
  // ------------------------------------------------------------------

  /** The card FOR YOU's questions row and its link (`?deck=1`) open; null
   * for the deck's own first. */
  private moreQuestionsAt(): string | null {
    const waiting = this.view === null ? [] : waitingQuestions(this.view.questions);
    const key = firstWithoutRow(waiting);
    return key === waiting[0]?.key ? null : key;
  }

  /** Put the deck up, at `startAt` when a card is named (the Blueprint
   * opens it at a step's card) and at the first that waits otherwise. */
  private openDeck(startAt: string | null = null): void {
    const view = this.view;
    if (this.deck !== null || view === null) return;
    const target = startAt === null ? undefined : view.questions.find((question) => question.key === startAt);
    const boardTarget = target !== undefined && target.card.kind === 'options' && target.card.board !== undefined;
    // An archived plan (or an older revision shown read-only) still opens a
    // board for reading; other cards take no answer there.
    if (view.plan.status !== 'planning' && !boardTarget) return;
    const planId = view.plan.id;
    const root = el('div', 'plan-deck-layer__root');
    this.deckLayer.replaceChildren(root);
    this.deckLayer.hidden = false;
    document.body.classList.add('plan-deck-open');
    this.deckPlanId = planId;
    const deck = this.mountDeck(root, {
      planName: view.plan.name,
      // Every card, every status: the deck picks what it shows, and reads a
      // card missing from its list as taken back. An archived plan opened at
      // a board shows that board alone, read-only.
      questions: view.plan.status === 'planning' ? view.questions : view.questions.filter((question) => question.key === startAt),
      readOnly: () => this.view?.plan.status !== 'planning' || this.shownRevision !== null,
      drafts: this.closedDecks.get(planId)?.drafts() ?? {},
      notices: this.closedDecks.get(planId)?.notices() ?? {},
      ...(startAt === null ? {} : { startAt }),
      hasFlow: this.blueprint.drawsFlow(view.blueprint),
      figure: this.figureFor(planId),
      tile: (place, refs, label) => this.pictures.tile({ planId, place, refs, label }),
      board: (root, question) => { this.mountBoard(planId, root, question); },
      onShowFlow: () => this.showFlow(),
      onAnswer: async (question, answer, note) => {
        await this.cardWrite(planId, () => this.client.answer(planId, question.key, { answer, note, cardRevision: question.cardRevision }));
        if (this.deck === deck) this.deckAnswers += 1;
        this.tellAnswered();
      },
      onPark: async (question) => {
        await this.cardWrite(planId, () => this.client.park(planId, question.key));
      },
      onAsk: async (question, text) => {
        const sent = await this.client.say(planId, text, question.key);
        // Closed and opened again while it was sent: the deck this plan's
        // next sitting starts from (the open one, else the last closed one)
        // began with these words in the box, and they reached her.
        const next = this.deck !== null && this.deckPlanId === planId ? this.deck : this.closedDecks.get(planId);
        if (next !== undefined && next !== deck) next.asked(question, text);
        if (planId !== this.planId) return;
        this.addMessages([sent.message]);
        this.owed = Math.max(this.owed, 1);
        this.applyTurn(sent.turn);
      },
      partLinks: (part) => this.partLinks(view, part),
      onResearch: (question) => {
        this.closeDeck();
        if (planId !== this.planId) return;
        this.research.openAsk({
          question: cardResearchQuestion(question.card.question),
          about: { kind: 'card', key: question.key, question: question.card.question },
          returnFocus: () => { this.forYou.fallbackFocus().focus({ preventScroll: true }); },
        });
      },
      onClose: () => this.closeDeck(),
    });
    this.deck = deck;
    this.behindDeck(true);
    // The deck's keys work where the focus is: put it on the card.
    root.querySelector<HTMLElement>('.plan-deck__card')?.focus({ preventScroll: true });
  }

  /** Put a native decision board (#745) in the deck or at a card: the same
   * component FOR YOU uses, with the plan's Pictures and this page's build
   * view and approval. A refusal keeps the board's note and selection, and
   * the newest card is read again after it. */
  private mountBoard(planId: string, root: HTMLElement, question: PlanQuestionJson, place: 'deck' | 'band' = 'deck'): void {
    const view = this.view;
    if (view === null || view.plan.id !== planId) throw new Error(`mountBoard: plan "${planId}" is not on screen`);
    // The deck's board and FOR YOU's are two mounts of one card: each keeps
    // its own, and they share the owner's draft.
    const slot = `${planId}:${question.key}:${place}`;
    const previous = this.mountedBoards.get(slot);
    if (previous !== undefined && previous.root !== root) previous.handle.destroy();
    const handle = mountPlanBoard(root, this.boardOptions(planId, question, place));
    // Words for another take, typed and not sent, are there again when the
    // owner comes back to the board from another question (#820).
    const askBox = root.querySelector<HTMLInputElement>('.plan-board__ask-box');
    const card = `${planId}:${question.key}`;
    if (askBox !== null) {
      askBox.value = this.boardAsks.get(card) ?? '';
      askBox.addEventListener('input', () => { this.boardAsks.set(card, askBox.value); });
    }
    this.mountedBoards.set(slot, { root, handle, planId, key: question.key, place });
  }

  /** FOR YOU's board row, unfolded: the card's board under it, drawing its
   * own head (the deck draws the card's itself). False while the plan's
   * read does not hold the card. */
  private mountBandBoard(host: HTMLElement, cardKey: string): boolean {
    const view = this.view;
    if (view === null || view.plan.id !== this.planId) return false;
    const question = view.questions.find((candidate) => candidate.key === cardKey);
    if (question === undefined || question.card.kind !== 'options' || question.card.board === undefined) return false;
    this.mountBoard(view.plan.id, host, question, 'band');
    return true;
  }

  /** A board in the deck is sending: the deck stays on it until it settles. */
  private async deckWaits<T>(place: 'deck' | 'band', send: () => Promise<T>): Promise<T> {
    const deck = place === 'deck' ? this.deck : null;
    deck?.sending(true);
    try {
      return await send();
    } finally {
      deck?.sending(false);
    }
  }

  /** One board's options from the page's current plan, build view and turn. */
  private boardOptions(planId: string, question: PlanQuestionJson, place: 'deck' | 'band' = 'deck'): Parameters<typeof mountPlanBoard>[1] {
    const view = this.view;
    if (view === null || view.plan.id !== planId) throw new Error(`mountBoard: plan "${planId}" is not on screen`);
    const slot = `${planId}:${question.key}`;
    const document = view.blueprint?.format === 2 ? view.blueprint.document : null;
    const build = this.build?.planId === planId ? this.build : null;
    const older = this.shownRevision !== null;
    return {
      planId,
      planName: view.plan.name,
      question,
      document,
      build,
      revision: view.blueprint?.revision ?? null,
      turn: this.turn.state,
      archived: view.plan.status === 'archived',
      embedded: place === 'deck',
      readOnlyReason: older ? 'You are reading an older Blueprint version: return to the latest version to approve this board.' : null,
      // A game plan: a profile picked on the waves goes with the board's
      // approval of that heist.
      ...(document === null ? {} : { profileFor: (key: string) => wavesProfileChoice(planId, document, key) }),
      ...(question.status === 'open' && this.boardDrafts.has(slot) ? { draft: this.boardDrafts.get(slot)! } : {}),
      onDraft: (draft) => { this.boardDrafts.set(slot, draft); },
      initialError: this.boardErrors.get(slot) ?? null,
      onErrorChange: (message) => {
        if (message === null) this.boardErrors.delete(slot);
        else this.boardErrors.set(slot, message);
      },
      pictures: this.pictures,
      onApprove: (input) => this.deckWaits(place, async () => {
        try {
          const result = await this.client.approveBuild(planId, input);
          spendWavesProfileChoices(planId, result.handedOver.map((entry) => entry.key));
          this.boardDrafts.delete(slot);
          this.boardErrors.delete(slot);
          // FOR YOU's board row turns yellow: the choice, and what GC did.
          const choice = input.decision === undefined || question.card.kind !== 'options' ? null
            : question.card.options.find((option) => option.id === input.decision!.optionId)?.label ?? null;
          this.tellAnswered();
          if (planId === this.planId) {
            this.forYou.answeredLine((line) => line.kind === 'board' && line.cardKey === question.key, {
              who: 'GC', words: approvalAnswerWords(result.words, choice), handed: result.handedOver.map((entry) => entry.key), at: new Date().toISOString(),
            });
          }
          if (planId === this.planId) await this.refresh();
          return result;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          this.boardErrors.set(slot, message);
          // Read the newest wording and build view again: the refusal stays
          // on the card, with the owner's note and choice kept.
          if (planId === this.planId) await this.refresh();
          throw error;
        }
      }),
      onAsk: (text) => this.deckWaits(place, async () => {
        const sent = await this.client.say(planId, text, question.key);
        this.boardAsks.delete(slot);
        if (planId !== this.planId) return;
        this.addMessages([sent.message]);
        this.owed = Math.max(this.owed, 1);
        this.applyTurn(sent.turn);
      }),
      ...(this.client.boardHistory === undefined ? {} : { onHistory: () => this.client.boardHistory!(planId, question.key) }),
    };
  }

  /** Refresh every mounted board in place after a plan, build or turn read:
   * same card wording keeps the owner's note and chosen option. */
  private updateBoards(): void {
    for (const [slot, item] of [...this.mountedBoards]) {
      if (!item.root.isConnected) {
        this.mountedBoards.delete(slot);
        continue;
      }
      if (this.view === null || this.view.plan.id !== item.planId) continue;
      const question = this.view.questions.find((candidate) => candidate.key === item.key);
      if (question === undefined) continue;
      try {
        item.handle.update(this.boardOptions(item.planId, question, item.place));
      } catch {
        /* a board whose card moved on is re-rendered by the deck */
      }
    }
  }

  /** Everything outside the deck's layer — the panes, the picker, and the
   * top bar's PLAN | BUILD links and theme toggle the layer covers — is out
   * of reach while the deck is up: nothing but the deck takes the focus. */
  private behindDeck(covered: boolean): void {
    for (const node of this.inertBehindDeck) node.removeAttribute('inert');
    this.inertBehindDeck = [];
    if (!covered) return;
    for (let node: Element = this.deckLayer; node !== document.body && node.parentElement !== null; node = node.parentElement) {
      for (const sibling of node.parentElement.children) {
        if (sibling === node || !(sibling instanceof HTMLElement) || sibling.hasAttribute('inert')) continue;
        sibling.setAttribute('inert', '');
        this.inertBehindDeck.push(sibling);
      }
    }
  }

  /** A write from the deck or the Blueprint: the plan is read again after
   * it, and after a refusal too, so each card and each mark shows as it is
   * now (a card that moved on is `question_changed`, an assumption reworded
   * since is `blueprint_changed`). The refusal still reaches the caller. */
  private async cardWrite(planId: string, write: () => Promise<unknown>): Promise<void> {
    try {
      await write();
    } catch (error) {
      if (planId === this.planId) await this.refresh();
      throw error;
    }
    if (planId === this.planId) await this.refresh();
  }

  /** The place a conflict part has on the Plan page (#693 phase 6): the
   * requirement in the Blueprint's sections, the step in How it works (and
   * the requirements it names), an assumption under What Margo assumed, a
   * heist in the build plan. */
  private partLinks(view: PlanViewJson, part: string): readonly { readonly label: string; readonly open: () => void }[] {
    const doc = view.blueprint?.format === 2 ? view.blueprint.document : null;
    if (doc === null) return [];
    const links: { readonly label: string; readonly open: () => void }[] = [];
    const requirement = (id: string): void => {
      if (!doc.requirements.some((candidate) => candidate.id === id)) return;
      links.push({ label: `See ${id} on the Blueprint`, open: () => { this.closeDeck(); this.blueprint.showRequirement(id); } });
    };
    if (part.startsWith('requirement-')) requirement(part.slice('requirement-'.length));
    else if (part.startsWith('step-')) {
      const id = part.slice('step-'.length);
      const step = doc.flow?.steps.find((candidate) => candidate.id === id);
      if (step !== undefined) {
        for (const requirementId of step.requirements) requirement(requirementId);
        links.push({ label: `See the step “${step.title}” in How it works`, open: () => { this.closeDeck(); this.blueprint.showStep(id); } });
      }
    } else if (part.startsWith('assumption-')) {
      const key = part.slice('assumption-'.length);
      if (doc.assumptions.some((candidate) => candidate.key === key)) {
        links.push({ label: 'See what Margo assumed on the Blueprint', open: () => { this.closeDeck(); this.blueprint.showAssumption(key); } });
      }
    } else if (part.startsWith('heist-')) {
      const key = part.slice('heist-'.length);
      if (doc.build?.heists.some((candidate) => candidate.key === key)) {
        links.push({ label: 'See the heist in the build plan', open: () => { this.closeDeck(); this.blueprint.showHeist(key); } });
      }
    }
    return links;
  }

  /** The deck's way to the diagram: close it and open "How it works" in
   * its large view, with the focus in it. A diagram drawn with no large
   * view is put in view under the top bar instead. */
  private showFlow(): void {
    this.closeDeck();
    if (this.blueprint.showFlow()) return;
    const flow = this.blueprint.flowMount;
    if (flow.hidden) return;
    flow.tabIndex = -1;
    flow.scrollIntoView?.({ block: 'start' });
    flow.focus({ preventScroll: true });
  }

  private closeDeck(): void {
    const deck = this.deck;
    if (deck === null) return;
    this.deck = null;
    if (this.deckPlanId !== null) this.closedDecks.set(this.deckPlanId, deck);
    this.deckPlanId = null;
    const hadFocus = this.deckLayer.contains(document.activeElement);
    const fromEnd = this.deckFromEnd;
    this.deckFromEnd = false;
    // Cards answered in this sitting: FOR YOU's row turns yellow, Margo
    // reads them next.
    const answered = this.deckAnswers;
    this.deckAnswers = 0;
    if (this.view !== null && this.view.plan.id === this.planId) {
      this.forYou.deckAnswered(answered, waitingQuestions(this.view.questions).length === 0, this.view.plan.id);
    }
    const opener = this.forYou.deckClosed();
    deck.destroy();
    this.deckLayer.replaceChildren();
    this.deckLayer.hidden = true;
    document.body.classList.remove('plan-deck-open');
    this.behindDeck(false);
    // Back where the owner opened it: the end card's Answer the deck (the
    // card itself once nothing waits), else FOR YOU's row that opened it,
    // else the band's first button or its headline.
    if (hadFocus && fromEnd && this.chapters.atEnd) this.chapters.focusEnd('end:deck');
    else if (hadFocus) (opener ?? this.forYou.fallbackFocus()).focus({ preventScroll: true });
  }

  // ------------------------------------------------------------------
  // Rendering
  // ------------------------------------------------------------------

  /** Draw the whole page from what the reads brought. It never throws, so
   * no read's catch takes a draw for a failed read (that read again every
   * second, for good). A part that throws (a Blueprint this page cannot
   * draw, say) leaves the other parts drawn and is said and logged; the
   * next read draws again, and a draw that works takes the notice down. */
  private renderAll(): void {
    let failed: { readonly error: unknown } | null = null;
    const parts = [
      () => this.renderPicker(), () => this.renderPlan(), () => this.renderMessages(), () => this.renderTurn(),
      () => this.renderBlueprint(), () => this.challenge.holdPlace(() => this.renderWaiting()), () => this.renderArchive(), () => this.pictures.refreshAll(),
    ];
    for (const part of parts) {
      try {
        part();
      } catch (error) {
        failed ??= { error };
      }
    }
    if (failed !== null) {
      this.drawFailed(failed.error);
      return;
    }
    if (this.drawFailedNotice !== null && this.notice.textContent === this.drawFailedNotice) this.clearNotice();
    this.drawFailedNotice = null;
  }

  /** A draw threw: a fault in this page, not in GC's answer. The notice
   * says so in the error's words, and the console has its stack to report. */
  private drawFailed(error: unknown): void {
    console.error('The Plan room could not draw the plan:', error);
    this.drawFailedNotice = `The plan could not be shown.${drawFailureWords(error)} Reload the page, or tell Gru if it keeps happening.`;
    this.say(this.drawFailedNotice);
  }

  private renderPicker(): void {
    // The plan shown is named as its own reads have it: the list is read
    // only when the picker opens. The counts are FOR YOU's. The plans are
    // grouped as BUILD's bands are (plan-band.ts): Needs you, In progress,
    // Settled, Cold, then Archived, leaving out a group with none.
    const shownView = this.view !== null && this.view.plan.id === this.planId ? this.view : null;
    const now = Date.now();
    const groups = new Map<PlanGroup, HTMLOptionElement[]>();
    const put = (group: PlanGroup, option: HTMLOptionElement): void => {
      groups.set(group, [...(groups.get(group) ?? []), option]);
    };
    for (const listed of this.plans) {
      const plan = shownView !== null && listed.id === shownView.plan.id
        ? { ...listed, name: shownView.plan.name, status: shownView.plan.status }
        : listed;
      // Its count is FOR YOU's, from BUILD's rows: the same as the band's.
      const count = this.pickerCounts.get(plan.id);
      const said = plan.status === 'archived' ? ' · archived' : pickerCountWords(count, this.ownerRowsNow !== null);
      const option = el('option', '', `${plan.name}${said}`);
      option.value = plan.id;
      put(planGroup(plan, { forYou: count ?? 0, now }), option);
    }
    let shown = this.planId !== null && this.plans.some((plan) => plan.id === this.planId);
    if (this.planId !== null && !shown && this.view?.plan.id === this.planId) {
      // Shown but not listed yet (just started): it is real, so it is named,
      // first of the plans in progress.
      const option = el('option', '', this.view.plan.name);
      option.value = this.planId;
      const group: PlanGroup = this.view.plan.status === 'archived' ? 'archived' : 'in-flight';
      groups.set(group, [option, ...(groups.get(group) ?? [])]);
      shown = true;
    }
    const nodes: (HTMLOptionElement | HTMLOptGroupElement)[] = PLAN_GROUP_ORDER.flatMap((group) => {
      const options = groups.get(group) ?? [];
      if (options.length === 0) return [];
      const optgroup = el('optgroup');
      optgroup.label = PLAN_GROUP_LABELS[group];
      optgroup.append(...options);
      return [optgroup];
    });
    if (this.planId !== null && !shown && nodes.length > 0) {
      // A plan that is not here is never listed: the picker asks for one.
      const pick = el('option', '', 'Pick a plan');
      pick.value = '';
      pick.disabled = true;
      nodes.unshift(pick);
    }
    // Drawn again only when it changed: a list open on screen is left alone.
    const said = (list: readonly HTMLOptionElement[]): string => JSON.stringify(list.map((option) => [
      option.parentElement?.tagName === 'OPTGROUP' ? (option.parentElement as HTMLOptGroupElement).label : '', option.value, option.textContent, option.disabled,
    ]));
    const options = nodes.flatMap((node) => (node instanceof HTMLOptionElement ? [node] : [...node.querySelectorAll('option')]));
    if (said(options) !== said([...this.pickerSelect.querySelectorAll('option')])) this.pickerSelect.replaceChildren(...nodes);
    this.pickerSelect.hidden = options.length === 0;
    this.pickerSelect.value = shown && this.planId !== null ? this.planId : '';
  }

  private renderPlan(): void {
    const view = this.view;
    if (view === null) return;
    const archived = view.plan.status === 'archived';
    this.modeChip.hidden = view.plan.gameDev !== true;
    this.scope.textContent = `This is ${PLANNER_NAME}'s conversation about ${view.plan.name} only. Factory alerts and the Gru chat stay in BUILD.`;
    this.composeInput.disabled = archived;
    this.composeAttach.disabled = archived || this.sending;
    this.composeFile.disabled = archived || this.sending;
    this.composeSend.disabled = archived || this.sending;
    if (archived) this.say('This plan is archived: it is kept as it was and takes no more changes.');
    document.title = `${view.plan.name} · Plan room`;
  }

  private addMessages(messages: readonly PlanMessageJson[]): void {
    const known = new Set(this.messages.map((message) => message.id));
    for (const message of messages) if (!known.has(message.id)) this.messages.push(message);
    this.messages.sort((a, b) => a.id - b.id);
    this.renderMessages();
  }

  private renderMessages(): void {
    const questions = new Map((this.view?.questions ?? []).map((question) => [question.key, question]));
    let replies = 0;
    const nodes = this.messages.map((message) => {
      let entry = this.messageNodes.get(message.id);
      if (entry === undefined) {
        if (message.author === 'planner') replies += 1;
        const bubble = this.messageNode(message, questions.get(message.questionKey ?? ''));
        entry = el('div', 'plan-talk__entry');
        entry.append(bubble);
        const at = stampMs(message.createdAt);
        this.timeline.observe(at);
        if (at !== null) {
          this.timeline.mark(bubble, at, false);
          this.timeline.stamp(bubble, message.author === 'planner' ? 'gru' : 'user', at);
        }
        this.messageNodes.set(message.id, entry);
      }
      return entry;
    });
    // Only what is not in place yet goes in: the log is read out as it
    // grows, so a message already there is never put in again.
    let at: ChildNode | null = this.log.firstChild;
    for (const node of nodes.length === 0 ? [this.logEmpty] : nodes) {
      if (node === at) {
        at = at.nextSibling;
        continue;
      }
      this.log.insertBefore(node, at);
    }
    while (at !== null) {
      const next: ChildNode | null = at.nextSibling;
      at.remove();
      at = next;
    }
    // A plan's first messages open at the last one; later ones glide in.
    if (this.stickToBottom) this.scrollToEnd(this.logDrawn ? 'auto' : 'instant');
    else this.showJump();
    // A reply that lands while a phone shows the Blueprint is counted on the
    // Margo switch; what she said before the plan was shown is not new.
    if (replies > 0 && this.logDrawn && this.panes.dataset['view'] === 'doc' && window.matchMedia(PHONE_QUERY).matches) this.setUnread(this.unread + replies);
    if (this.view !== null) this.logDrawn = true;
  }

  private setUnread(count: number): void {
    this.unread = count;
    const talk = this.talkBadge.parentElement;
    if (talk !== null) talk.dataset['unread'] = String(count);
    this.talkBadge.hidden = count === 0;
    this.talkBadge.textContent = count === 0 ? '' : String(count);
    this.talkUnreadWords.textContent = count === 0 ? '' : `, ${count === 1 ? 'a new reply' : `${count} new replies`}`;
  }

  private messageNode(message: PlanMessageJson, question: PlanQuestionJson | undefined): HTMLElement {
    const node = el('div', `plan-msg plan-msg--${message.author}`);
    if (message.author === 'planner' && isLongReply(message.body)) node.classList.add('plan-msg--long');
    if (message.pictures !== undefined && message.pictures.length > 0) node.classList.add('plan-msg--pictured');
    if (message.media !== undefined) node.classList.add('plan-msg--media');
    node.dataset['messageId'] = String(message.id);
    node.title = new Date(message.createdAt).toLocaleString();
    if (question !== undefined) node.append(el('div', 'plan-msg__about', `About: ${question.card.question}`));
    else if (message.about?.kind === 'notes') {
      const count = message.about.notes.length;
      node.append(el('div', 'plan-msg__about', `With ${count === 1 ? 'your note' : `your ${count} notes`} on version ${message.about.revision} of the Blueprint`));
    }
    if (message.author === 'planner') {
      node.append(this.placeLinks(renderMarkdown(message.body, el('div', 'plan-msg__body'))));
      // The pictures she showed with it, as they were then.
      if (message.pictures !== undefined && message.pictures.length > 0) {
        node.append(this.figureFor(message.planId)(`reply:${message.id}`, message.pictures, `${PLANNER_NAME}'s reply`));
      }
    } else {
      if (message.body !== '') node.append(el('div', 'plan-msg__body', message.body));
      if (message.media !== undefined) {
        node.append(this.ownerMediaNode(message));
        void this.fillOwnerMedia(message, node);
      }
    }
    if (message.media !== undefined || (message.pictures?.length ?? 0) > 0) this.followGrowth(node, this.logDrawn);
    return node;
  }

  /** The frame an owner's own picture or clip shows in: loaded from GC's
   * copy into a Blob URL, shown as an `<img>` or muted `<video>`, never
   * autoplayed. */
  private ownerMediaNode(message: PlanMessageJson): HTMLElement {
    const media = message.media!;
    const figure = el('figure', `plan-msg__media plan-msg__media--${media.kind}`);
    figure.dataset['mediaMessage'] = String(message.id);
    const box = el('div', 'plan-msg__media-box', media.kind === 'picture' ? 'Loading the picture…' : 'Loading the clip…');
    box.setAttribute('role', 'status');
    const caption = el('figcaption', 'plan-msg__media-cap', media.kind === 'picture' ? 'Picture you sent' : 'Clip you sent');
    if (media.name !== null) caption.append(` · ${media.name}`);
    figure.append(box, caption);
    return figure;
  }

  /** A picture or clip is read after its message is in place, and the message
   * grows then: a log at its end stays there (#825). */
  private followGrowth(message: HTMLElement, live: boolean): void {
    if (typeof ResizeObserver !== 'function') return;
    new ResizeObserver(() => {
      if (this.stickToBottom && this.scroller.clientHeight > 0 && message.isConnected) this.scrollToEnd(live ? 'auto' : 'instant');
    }).observe(message);
  }

  private async fillOwnerMedia(message: PlanMessageJson, node: HTMLElement): Promise<void> {
    const media = message.media;
    if (media === undefined) return;
    const box = node.querySelector<HTMLElement>('.plan-msg__media-box');
    if (box === null) return;
    try {
      let url = this.ownerMediaUrls.get(message.id);
      if (url === undefined) {
        if (this.client.mediaMessage === undefined) throw new Error('This page cannot fetch files.');
        const blob = await this.client.mediaMessage(message.planId, message.id);
        url = URL.createObjectURL(blob);
        this.ownerMediaUrls.set(message.id, url);
      }
      if (!box.isConnected) return;
      if (media.kind === 'picture') {
        const image = el('img', 'plan-msg__media-img');
        image.alt = media.name === null ? 'The picture you sent' : `The picture you sent: ${media.name}`;
        image.decoding = 'async';
        image.addEventListener('error', () => {
          box.replaceChildren(el('span', 'plan-msg__media-gone', 'This picture could not be shown.'));
        });
        image.src = url;
        box.replaceChildren(image);
      } else {
        const video = el('video', 'plan-msg__media-video');
        video.controls = true;
        video.muted = true;
        video.autoplay = false;
        video.playsInline = true;
        video.preload = 'metadata';
        video.setAttribute('aria-label', media.name === null ? 'The clip you sent' : `The clip you sent: ${media.name}`);
        video.addEventListener('error', () => {
          box.replaceChildren(el('span', 'plan-msg__media-gone', 'This clip could not be shown.'));
        });
        video.src = url;
        box.replaceChildren(video);
      }
      box.removeAttribute('role');
    } catch (error) {
      if (box.isConnected) {
        box.removeAttribute('role');
        box.replaceChildren(el('span', 'plan-msg__media-gone', ownerMediaFailure(error)));
      }
    }
  }

  private renderTurn(): void {
    const { state } = this.turn;
    const live = this.liveTurn;
    // An archived plan takes no more messages: she is not "ready" for one.
    const archived = this.view?.plan.status === 'archived';
    this.turnChip.dataset['state'] = archived && state === 'idle' ? 'archived' : state;
    this.turnChip.textContent = state === 'thinking' ? 'thinking' : state === 'queued' ? 'waiting her turn' : archived ? 'archived' : 'ready';
    const planning = this.view?.plan.status === 'planning';
    const idle = state === 'idle' && !live.settling;
    const armedWake = idle && planning && this.turn.answersWakeAt !== undefined;
    // A conflict answer no version is drawn from yet: she writes the next
    // version while her turn is on; idle without it, she is not writing it,
    // so the page offers Ask her again instead.
    const conflictUndrawn = this.view !== null && planning
      && this.view.questions.some((question) => question.card.kind === 'conflict' && question.status === 'answered' && question.answer !== null && question.changedSinceBlueprint);
    const nextVersion = (this.view?.blueprint?.revision ?? 0) + 1;
    const conflictStalled = conflictUndrawn && idle && !armedWake;
    const writingConflict = conflictUndrawn && !conflictStalled;
    const writingWords = writingConflict ? `Margo is writing version ${nextVersion} from your answer.` : null;
    const showLive = state !== 'idle' || live.settling || writingWords !== null;
    this.live.hidden = !showLive;
    this.live.classList.toggle('plan-msg--long', live.partial !== '' && isLongReply(live.partial));
    if (showLive) {
      const parts: HTMLElement[] = [];
      if (writingWords !== null) parts.push(el('div', 'plan-msg__working plan-msg__writing', writingWords));
      if (state === 'queued' && writingWords === null) {
        parts.push(el('div', 'plan-msg__working', `${PLANNER_NAME} answers as soon as she is free.`));
      } else if (live.partial === '' && !writingConflict) {
        const working = el('div', 'plan-msg__working', live.working === null ? `${PLANNER_NAME} is thinking…` : `${PLANNER_NAME} is working…`);
        if (live.working !== null && live.working !== '') working.append(' ', el('span', 'pp-chip plan-msg__tool', live.working));
        parts.push(working);
      } else if (live.partial !== '') {
        parts.push(renderMarkdown(live.partial, el('div', 'plan-msg__body'), { streaming: !live.settling }));
        if (!live.settling) parts.push(el('div', 'plan-msg__working', live.working === null ? 'still thinking…' : 'working…'));
      }
      this.live.replaceChildren(...parts);
    }
    const retry = idle && !armedWake && planning && (this.owed > 0 || this.owedAnswers > 0 || conflictStalled);
    this.retryRow.hidden = !retry && !armedWake;
    this.retryRow.classList.toggle('plan-talk__wake', armedWake);
    this.retryButton.hidden = armedWake;
    if (armedWake) {
      this.retryText.textContent = `${PLANNER_NAME} reads your answers when the deck is done, or in about a minute.`;
    } else if (retry) {
      const messages = this.owed === 1 ? 'message' : `${this.owed} messages`;
      const answers = this.owedAnswers === 1 ? 'answer' : `${this.owedAnswers} answers`;
      this.retryText.textContent = this.owed > 0 && this.owedAnswers > 0
        ? `${PLANNER_NAME} has not answered your last ${messages} or drawn your ${answers} into the plan yet.`
        : this.owed > 0
          ? `${PLANNER_NAME} has not answered your last ${messages}.`
          : conflictStalled
            ? `${PLANNER_NAME} has not written version ${nextVersion} from your answer yet.`
            : `${PLANNER_NAME} has not drawn your last ${answers} into the plan yet.`;
    }
    // Answers she owes and is not drawing (#808 A6): only her next version
    // can be agreed, so the Agree box and the end card say so too, with the
    // way to Ask her again.
    const askAgain = retry && this.owedAnswers > 0 ? this.retryText.textContent : null;
    if (askAgain !== this.askAgain) {
      this.askAgain = askAgain;
      this.chapters.refreshEnd();
    }
    if (this.stickToBottom) this.scrollToEnd();
    else if (showLive) this.showJump();
    // The boards and the Blueprint last: a part of theirs that cannot be
    // drawn never leaves her bubble up over a reply already read.
    this.updateBoards();
    // Approve waits while she works on the plan.
    if (this.view !== null) this.blueprint.setTurn(state, this.turn.answersWakeAt !== undefined, this.askAgain);
    // Margo at work keeps FOR YOU's yellow row for answers she reads.
    this.drawForYou();
  }

  private renderBlueprint(): void {
    const view = this.view;
    const blueprint = view?.blueprint ?? null;
    // A focused control in the Blueprint stays in sight when this read moves it:
    // a new version can insert its build plan above the flow, pushing the
    // focused step or Expand off screen. Only one in sight before the read is
    // brought back; a reader who already scrolled away is not yanked. In
    // sight is inside the chapter card, which scrolls inside the window.
    const focused = document.activeElement instanceof HTMLElement && this.docBody.contains(document.activeElement) ? document.activeElement : null;
    const focusRect = focused?.getBoundingClientRect() ?? null;
    const focusWasInView = focusRect !== null && this.inSight(focusRect);
    this.docTitle.textContent = blueprintPaneTitle(blueprint?.revision ?? null, this.shownRevision);
    if (view === null) {
      this.blueprint.showEmpty();
      // Nothing to page until the next plan is drawn: no watch, no timer.
      this.chapters.rest();
      this.challenge.update(null);
      this.research.update(null);
    } else {
      this.blueprint.render({
        plan: view.plan, blueprint, questions: view.questions, marks: view.marks, notes: view.notes, unreadableNotes: view.unreadableNotes, actions: this.blueprintActions(view.plan.id),
        figure: this.figureFor(view.plan.id), pictures: view.pictures ?? [],
        build: this.build?.planId === view.plan.id ? this.build : null, buildError: this.buildError, turn: this.turn.state, answersWake: this.turn.answersWakeAt !== undefined,
        askAgain: this.askAgain,
      });
      this.chapters.follow();
      this.challenge.update({
        plan: view.plan, blueprint, questions: view.questions, helpers: view.helpers, unreadableHelpers: view.unreadableHelpers, notes: view.notes, actions: this.challengeActions(view.plan.id),
      });
      this.research.update({
        plan: view.plan, blueprint, questions: view.questions, research: view.research, unreadableResearch: view.unreadableResearch,
        films: view.films ?? [], unreadableFilms: view.unreadableFilms ?? 0, figure: this.figureFor(view.plan.id),
        researchSearch: view.researchSearch, notes: view.notes, actions: this.researchActions(view.plan.id),
      });
      if (this.build?.planId === view.plan.id && (this.build.newRepository?.creating ?? null) !== null) this.watchCreation(view.plan.id);
    }
    if (focusWasInView && focused !== null && focused.isConnected && document.activeElement === focused) {
      const rect = focused.getBoundingClientRect();
      const sight = this.sight();
      if (rect.top < sight.top || rect.bottom > sight.bottom) focused.scrollIntoView?.({ block: 'nearest' });
    }
  }

  /** What of the Blueprint is in sight: the chapter card's box, which
   * scrolls, within the window; the window while the card has no box. */
  private sight(): { readonly top: number; readonly bottom: number } {
    const panel = this.chapters.panel.getBoundingClientRect();
    if (panel.height === 0) return { top: 0, bottom: window.innerHeight };
    return { top: Math.max(0, panel.top), bottom: Math.min(window.innerHeight, panel.bottom) };
  }

  private inSight(rect: DOMRect): boolean {
    const sight = this.sight();
    return rect.bottom > sight.top && rect.top < sight.bottom;
  }

  /** While GC creates the plan's repository (this page's press, or one made
   * before the page was opened), its build view is read every second so the
   * page shows the step it is on. When it ends, the plan is read again. */
  private watchCreation(planId: string): void {
    if (this.creationTimer !== null || this.stopped) return;
    this.creationTimer = setTimeout(() => {
      this.creationTimer = null;
      if (planId !== this.planId || this.stopped) return;
      void this.client.build(planId).then((build) => {
        if (planId !== this.planId || this.stopped) return;
        const was = this.build?.newRepository?.creating ?? null;
        this.build = build;
        const now = build.newRepository?.creating ?? null;
        if (was !== null && now === null && this.creatingFor !== planId) void this.refresh();
        else this.renderBlueprint();
        // A creation shown keeps the reads going (renderBlueprint); the page's own press does too.
        if (this.creatingFor === planId) this.watchCreation(planId);
      }, () => {
        if (planId === this.planId && !this.stopped) this.watchCreation(planId);
      });
    }, CREATION_READ_MS);
  }

  /** What Research can do, for the plan shown: each write reads the plan
   * again after it, refused or not. Starting sends only the question. */
  private researchActions(planId: string): ResearchActions {
    return {
      start: (question, about) => this.cardWrite(planId, () => this.client.research(planId, question, about)),
      stop: (run) => this.cardWrite(planId, () => this.client.stopResearch(planId, run)),
      sort: (run, how) => this.cardWrite(planId, () => this.client.sortResearch(planId, run, how)),
      film: (run, url, kind) => this.cardWrite(planId, () => this.client.film(planId, run, url, kind)),
      stopFilm: (film) => this.cardWrite(planId, () => this.client.stopFilm(planId, film)),
      showNotes: () => { if (planId === this.planId) this.blueprint.showNotes(); },
    };
  }

  /** Open Research's ask for an assumption or selected words, as the
   * Blueprint's parts ask; only the question and nothing else of the plan
   * goes out when the owner presses Start. */
  private openResearchAbout(target: BlueprintResearchTarget): void {
    if (target.quote === null) {
      this.research.openAsk({
        question: assumptionResearchQuestion(target.subject),
        about: { kind: 'part', part: target.part, key: target.key, quote: null, occurrence: null, revision: target.revision },
        returnFocus: () => { this.blueprint.sectionsMount.querySelector<HTMLElement>(`[data-focus="research:${CSS.escape(target.key)}"]`)?.focus({ preventScroll: true }); },
      });
      return;
    }
    const block = target.part === 'section' ? target.key : target.part === 'requirement' ? 'requirements' : target.part === 'assumption' ? 'assumed' : target.part === 'idea' ? 'parked' : 'build';
    this.research.openAsk({
      question: selectionResearchQuestion(target.subject),
      about: { kind: 'part', part: target.part, key: target.key, quote: target.quote, occurrence: target.occurrence, revision: target.revision },
      returnFocus: () => { this.blueprint.sectionsMount.querySelector<HTMLElement>(`.plan-bp__block[data-block="${CSS.escape(block)}"] .plan-note-add`)?.focus({ preventScroll: true }); },
    });
  }

  /** A figure of Margo's pictures in the plan `planId`, at `place`. */
  private figureFor(planId: string): (place: string, refs: readonly string[], label?: string) => HTMLElement {
    return (place, refs, label) => this.pictures.figure({ planId, place, refs, ...(label === undefined ? {} : { label }) });
  }

  /** What Challenge can do, for the plan shown: none starts a turn of
   * Margo's. Each reads the plan again after it, refused or not. */
  private challengeActions(planId: string): ChallengeActions {
    return {
      start: () => this.cardWrite(planId, () => this.client.challenge(planId)),
      stop: (run) => this.cardWrite(planId, () => this.client.stopChallenge(planId, run)),
      sort: (finding, how) => this.cardWrite(planId, () => this.client.sortFinding(planId, finding, how)),
      showNotes: () => { if (planId === this.planId) this.blueprint.showNotes(); },
    };
  }

  /** What the Blueprint's parts can do, for the plan shown. Keeping,
   * starring and the notes in the tray start no turn; writing about a step
   * or an assumption, sending the notes, and the owner's card answers (which
   * wake her from the routes) do. Each write reads the plan
   * again after it, refused or not. */
  private blueprintActions(planId: string): BlueprintActions {
    return {
      goAskAgain: () => { if (planId === this.planId) this.goAskAgain(); },
      keep: (key, revision) => this.cardWrite(planId, () => this.client.keep(planId, key, revision)),
      star: (key, starred) => this.cardWrite(planId, () => this.client.star(planId, key, starred)),
      say: (text, about) => this.cardWrite(planId, async () => {
        const sent = await this.client.sayAbout(planId, text, about);
        if (planId !== this.planId) return;
        this.addMessages([sent.message]);
        this.owed = Math.max(this.owed, 1);
        this.applyTurn(sent.turn);
      }),
      approveBuild: async (input) => {
        let approved: Awaited<ReturnType<PlanRoomClient['approveBuild']>> | null = null;
        // Creating the repository first can take a while: the page reads
        // which step GC is on until the approval answers.
        if (input.repository !== undefined) {
          this.creatingFor = planId;
          this.watchCreation(planId);
        }
        // With heists left to approve, FOR YOU's row stays open: the waves
        // say what was approved, and Approve the rest.
        const standing = this.view !== null ? this.buildStanding(this.view) : null;
        const leaves = standing !== null && approvalLeavesSome(standing.doc.build, standing.build, input.selected);
        try {
          await this.cardWrite(planId, async () => {
            approved = await this.client.approveBuild(planId, input);
            this.tellAnswered();
            // Else FOR YOU's build plan row turns yellow with GC's words, the
            // waves lent to it back on their chapter.
            if (planId === this.planId && !leaves) {
              const done: Awaited<ReturnType<PlanRoomClient['approveBuild']>> = approved;
              this.forYou.answeredLine((line) => line.kind === 'build' || line.kind === 'repository', {
                who: 'GC', words: done.words, handed: done.handedOver.map((entry) => entry.key), at: new Date().toISOString(),
              });
            }
          });
        } finally {
          if (this.creatingFor === planId) this.creatingFor = null;
        }
        return approved!;
      },
      ...(this.client.checkRepository === undefined ? {} : {
        checkRepository: (name: string, host: string | null, owner: string | null) => this.client.checkRepository!(planId, name, host, owner),
      }),
      // The owner agrees the draft they read (#808): GC writes the agreed
      // version and starts no turn of Margo's. The plan is read again before
      // it answers, so Approve is live in the same box when it does.
      ...(this.client.agreeBlueprint === undefined ? {} : {
        agreeBlueprint: async (input: { readonly revision: number; readonly sha256: string }) => {
          let agreed: Awaited<ReturnType<PlanClient['agreeBlueprint']>> | null = null;
          await this.cardWrite(planId, async () => {
            agreed = await this.client.agreeBlueprint!(planId, input);
          });
          // BUILD's snapshot is read again, as after an approval: the
          // Blueprint row goes and the build plan's comes (#808 A5).
          this.tellAnswered();
          return agreed!;
        },
      }),
      readBuildAgain: () => {
        if (planId === this.planId) void this.refresh();
      },
      addNote: (text, on) => this.cardWrite(planId, () => this.client.addNote(planId, text, on)),
      changeNote: (note, text) => this.cardWrite(planId, () => this.client.changeNote(planId, note, text)),
      withdrawNote: (note) => this.cardWrite(planId, () => this.client.withdrawNote(planId, note)),
      reopenNote: (note) => this.cardWrite(planId, () => this.client.reopenNote(planId, note)),
      sendNotes: () => this.cardWrite(planId, async () => {
        const sent = await this.client.sendNotes(planId);
        if (planId !== this.planId) return;
        this.addMessages([sent.message]);
        this.owed = Math.max(this.owed, 1);
        this.applyTurn(sent.turn);
      }),
      revisions: () => this.client.revisions(planId),
      revision: (revision) => this.client.blueprint(planId, revision),
      openDeckAt: (cardKey) => {
        if (planId !== this.planId) return;
        if (!(this.view?.questions ?? []).some((question) => question.key === cardKey && question.status !== 'withdrawn')) {
          throw new Error(`openDeckAt: "${cardKey}" is not a card the deck holds: no card of the plan shown that waits or is answered`);
        }
        this.openDeck(cardKey);
      },
      research: (target) => {
        if (planId !== this.planId) return;
        this.openResearchAbout(target);
      },
    };
  }

  private renderWaiting(): void {
    const view = this.view;
    if (view === null) return;
    const waiting = waitingQuestions(view.questions);
    const planning = view.plan.status === 'planning';
    // The build's part, as the end card says it: Approve, a pull request
    // to merge, a heist that stopped.
    const build = this.buildStanding(view);
    const builds = planning && build !== null ? this.buildWaits(build) : [];
    // Notes in the tray wait on the owner too: a button in the first row
    // leads to them. So do a Challenge's findings, until each is sorted.
    const toSend = planning ? view.notes.filter((note) => note.status === 'draft').length : 0;
    const toSort = planning ? findingsToSort(view.helpers).length : 0;
    // What the end card counts: each card, the build's, the notes and the
    // Challenge. What waits on the owner is FOR YOU's, above the room.
    this.endCount = waiting.length + builds.length + (toSend > 0 ? 1 : 0) + (toSort > 0 ? 1 : 0);
    this.waitRow.dataset['count'] = String(this.endCount);
    const queued = planning ? view.waitingConflicts?.length ?? 0 : 0;
    this.conflictQueue.hidden = queued === 0;
    this.conflictQueue.textContent = queued === 0 ? '' : `${queued} ${queued === 1 ? 'report waits' : 'reports wait'} for a free place in the order reported.`;
    this.stageStrip.update(view, build?.summary ?? null);
    // The standing band reads the facts the strip just drew from.
    this.renderStanding(view);
    this.notesRow.hidden = toSend === 0;
    this.notesRow.textContent = traySummary(toSend);
    this.notesRow.title = 'In Your notes, under each chapter';
    this.challengeRow.hidden = toSort === 0;
    this.challengeRow.textContent = toSortWords(toSort);
    this.challengeRow.title = 'One at a time, over the Blueprint';
    // Under 1100px the row holds only these (plan-for-you.css): none, no row.
    this.waitRow.dataset['aside'] = String((queued > 0 ? 1 : 0) + (toSend > 0 ? 1 : 0) + (toSort > 0 ? 1 : 0));
    this.deck?.update(view.questions, this.blueprint.drawsFlow(view.blueprint));
    const decided = view.questions.filter((question) => question.status === 'answered').sort((a, b) => a.seq - b.seq);
    this.decidedHead.hidden = decided.length === 0;
    keepingFocus(this.decidedList, () => this.decidedList.replaceChildren(...decided.map((question) => this.decidedRow(question))), () => null);
    this.chapters.setDots(this.chapterDots(view));
    this.chapters.refreshEnd();
    this.drawForYou();
  }

  /** BUILD's FOR YOU rows, from each board snapshot (plan-main.ts): the
   * band, and the counts on the tabs and in the picker. */
  setOwnerRows(rows: readonly OwnerRow[]): void {
    this.ownerRowsNow = rows;
    this.drawForYou();
  }

  /** FOR YOU for the plan shown, then the counts of the tabs and the
   * picker: BUILD's rows, less what the owner answered here that BUILD
   * still lists (lib/plan-for-you.ts). */
  private drawForYou(): void {
    if (this.stopped) return;
    // The rows of the last snapshot, less a no-checks ready row that has
    // lapsed since (owner-band.ts prRowLapsed).
    const rows = this.ownerRowsNow === null ? null : liveOwnerRows(this.ownerRowsNow, Date.now());
    const planId = this.view !== null && this.view.plan.id === this.planId ? this.planId : null;
    const own = rows === null || planId === null ? [] : planOwnerRows(rows, planId);
    this.forYou.update({
      planId,
      planName: this.view?.plan.name ?? '',
      known: rows !== null,
      rows: own,
      buildOthers: roomCounts(rows ?? []).build - roomCounts(own).build,
      margoBusy: this.turn.state !== 'idle' || this.turn.answersWakeAt !== undefined,
      notStarted: (keys) => this.notStarted(keys),
    });
    if (rows === null) return;
    if (planId !== null && planId === this.buildFor) {
      this.buildFor = null;
      if (!this.forYou.openKind(['build', 'repository', 'agree'])) {
        this.showPane('doc');
        this.chapters.show('build', { focus: 'heading' });
      }
    }
    if (planId !== null && planId === this.revealFor?.planId) {
      this.forYou.revealCard(this.revealFor.key);
      this.revealFor = null;
    }
    const counts = roomCounts(rows, this.forYou.answeredIds());
    const said = JSON.stringify([counts.plan, counts.build, [...counts.byPlan]]);
    if (said === this.countsSaid) return;
    this.countsSaid = said;
    this.pickerCounts = counts.byPlan;
    this.onCounts?.(counts);
    this.renderPicker();
  }

  /** Of these heists an approval handed over, how many no minion has
   * started yet, as the build view last read says (unknown counts as not
   * started). */
  private notStarted(keys: readonly string[]): number {
    const build = this.build !== null && this.build.planId === this.planId ? this.build : null;
    const states = new Map((build?.status?.heists ?? []).map((heist) => [heist.key, heist.state] as const));
    return keys.filter((key) => {
      const state = states.get(key);
      return state === undefined || state === 'planned' || state === 'waiting' || state === 'queued';
    }).length;
  }

  /** The stops' dots, for what waits on the owner that FOR YOU does not
   * list (owner ruling 2026-12-19, option A: what is on the band gets no
   * dot, the band is where it waits, on every chapter): a Challenge's
   * findings still to sort where they stand, and Build plan for a heist
   * that stopped or is held. A plan that takes no answers has none. */
  private chapterDots(view: PlanViewJson): Map<ChapterKey, ChapterDot> {
    const dots = new Map<ChapterKey, ChapterDot>();
    if (view.plan.status !== 'planning') return dots;
    // A Challenge's findings still to sort wait on the owner where they
    // stand (owner ruling 2026-12-19, look C: "Challenge findings to sort").
    for (const finding of findingsToSort(view.helpers)) {
      const key = chapterOfPlace(finding.on.part, finding.on.key);
      if (key !== null) dots.set(key, 'wait');
    }
    const standing = this.buildStanding(view);
    if (standing !== null && !dots.has('build')) {
      const heists = standing.build.status?.heists ?? [];
      if (heists.some((heist) => heist.state === 'failed' || heist.state === 'held')) dots.set('build', 'wait');
    }
    return dots;
  }

  /** The plan's first read picks, on a phone, the pane it opens on: the
   * Blueprint, or Margo while there is none. Its first read with a
   * Blueprint picks the chapter (a stop with a dot, else Build plan once
   * approved, else The idea): a plan begun from nothing opens version 1 at
   * the stop that waits. Later reads leave the owner where they are. */
  private openChapter(planId: string): void {
    const view = this.view;
    if (view === null || view.plan.id !== planId) return;
    if (this.paneFor !== planId) {
      this.paneFor = planId;
      this.showPane(view.blueprint === null ? 'talk' : 'doc');
    }
    if (this.chapterFor === planId || view.blueprint === null) return;
    this.chapterFor = planId;
    // Folded, Build plan is on screen already, under the standing band.
    if (this.chapters.folded) return;
    const approved = this.build?.planId === planId && this.build.approvals.length > 0;
    this.chapters.show(openingChapter(approved), { focus: 'none' });
  }

  /** A phone shows one pane at a time: Margo's conversation or the Blueprint. */
  private showPane(pane: 'talk' | 'doc'): void {
    this.panes.dataset['view'] = pane;
    for (const button of this.viewSwitch.querySelectorAll<HTMLElement>('[data-view]')) {
      button.setAttribute('aria-pressed', String(button.dataset['view'] === pane));
    }
    // Her log, laid out again: at its end for a reader who was there, and
    // her replies are in view.
    if (pane === 'talk') {
      this.onLogResize();
      this.setUnread(0);
    }
  }

  /** A requirement named in Margo's words: Requirements, at it. */
  private showRequirement(id: string): void {
    this.showPane('doc');
    if (!this.blueprint.showRequirement(id)) this.chapters.show('requirements', { focus: 'heading' });
  }

  /** "R7" in Margo's words, for a requirement the Blueprint has: a link
   * that opens Requirements at it. Code and links are left as they are. */
  private placeLinks(body: HTMLElement): HTMLElement {
    const doc = this.view?.blueprint?.format === 2 ? this.view.blueprint.document : null;
    const ids = new Set((doc?.requirements ?? []).map((requirement) => requirement.id));
    if (ids.size === 0) return body;
    const texts: Text[] = [];
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if (node.parentElement?.closest('a, button, code, pre') === null) texts.push(node as Text);
    }
    for (const text of texts) {
      const value = text.data;
      const parts: (string | HTMLElement)[] = [];
      let at = 0;
      for (const match of value.matchAll(/\bR[1-9][0-9]{0,3}\b/gu)) {
        if (!ids.has(match[0])) continue;
        parts.push(value.slice(at, match.index));
        const link = el('button', 'plan-msg__place', match[0]);
        link.type = 'button';
        link.dataset['requirement'] = match[0];
        link.title = `See ${match[0]} in Requirements`;
        parts.push(link);
        at = match.index + match[0].length;
      }
      if (parts.length === 0) continue;
      parts.push(value.slice(at));
      text.replaceWith(...parts);
    }
    return body;
  }

  /** The end card's rows: what waits on the owner, then the build plan's
   * state. Only a plan with no heist handed over has an end card: once one
   * is, the standing band says all it said (owner 2026-12-20). */
  private fillEnd(into: HTMLElement): void {
    const view = this.view;
    if (view === null) return;
    const planning = view.plan.status === 'planning';
    const waiting = waitingQuestions(view.questions);
    const count = this.endCount;
    const standingNow = planning ? this.buildStanding(view) : null;
    const builds = standingNow === null ? [] : this.buildWaits(standingNow);
    const wait = el('div', 'plan-chapter__end-row');
    wait.id = 'plan-end-waiting';
    if (!planning) {
      wait.dataset['tone'] = 'calm';
      wait.append(el('b', '', 'This plan is archived.'), ' It is kept as it was and takes no more answers.');
    } else if (waiting.length > 0) {
      wait.dataset['tone'] = 'wait';
      wait.append(el('b', '', waiting.length === 1 ? '1 question waits on you:' : `${waiting.length} questions wait on you.`));
      if (waiting.length === 1) wait.append(' ', waiting[0]!.card.question);
      const answer = el('button', 'pp-btn plan-sm plan-chapter__end-act', 'Answer the deck');
      answer.type = 'button';
      answer.dataset['focus'] = 'end:deck';
      answer.addEventListener('click', () => {
        this.openDeck();
        // Put away, the deck gives the focus back here.
        this.deckFromEnd = this.deck !== null;
      });
      wait.append(el('span', 'plan-chapter__spacer'), answer);
      // A board or a conflict card does not hold the agreement (#808): the
      // draft to agree is named too, with its way there, since the board
      // itself says to agree first.
      const agree = builds.find((item) => item.key === 'agree');
      if (agree !== undefined) {
        const line = el('div', 'plan-chapter__end-item');
        line.append(el('span', '', agree.named), el('span', 'plan-chapter__spacer'), agree.way('pp-btn plan-sm plan-chapter__end-act', 'pp-btn pp-btn--secondary plan-sm plan-chapter__end-act'));
        wait.append(line);
      }
    } else if (count > 0 && builds.length === count) {
      // All that waits is the build's: each is named, with its way there.
      wait.dataset['tone'] = 'wait';
      const way = (item: BuildWait): HTMLElement => item.way('pp-btn plan-sm plan-chapter__end-act', 'pp-btn pp-btn--secondary plan-sm plan-chapter__end-act');
      if (builds.length === 1) wait.append(el('b', '', builds[0]!.named), el('span', 'plan-chapter__spacer'), way(builds[0]!));
      else {
        wait.append(el('b', '', `${builds.length} things wait on you:`));
        for (const item of builds) {
          const line = el('div', 'plan-chapter__end-item');
          line.append(el('span', '', item.named), el('span', 'plan-chapter__spacer'), way(item));
          wait.append(line);
        }
      }
    } else if (count > 0) {
      wait.dataset['tone'] = 'wait';
      wait.append(el('b', '', count === 1 ? '1 thing waits on you.' : `${count} things wait on you.`));
      const see = el('button', 'pp-btn plan-sm plan-chapter__end-act', 'See what waits');
      see.type = 'button';
      see.dataset['focus'] = 'end:waits';
      // FOR YOU, above the room, lists it: its first button takes the focus.
      see.addEventListener('click', () => { this.forYou.focusFirst(); });
      wait.append(el('span', 'plan-chapter__spacer'), see);
    } else if (this.askAgain !== null) {
      // Margo owes answers she is not drawing (#808 A6): she does not carry
      // on by herself, so the owner is told, with the way to Ask her again.
      wait.dataset['tone'] = 'wait';
      const go = el('button', 'pp-btn plan-sm plan-chapter__end-act', `Go to ${PLANNER_NAME}`);
      go.type = 'button';
      go.dataset['focus'] = 'end:ask-again';
      go.addEventListener('click', () => this.goAskAgain());
      wait.append(el('b', '', this.askAgain), el('span', 'plan-chapter__spacer'), go);
    } else {
      wait.dataset['tone'] = 'calm';
      wait.append(el('b', '', 'Nothing waits on you.'), ` ${PLANNER_NAME} carries on with the plan as it is.`);
    }
    into.append(wait);
    const doc = view.blueprint?.format === 2 ? view.blueprint.document : null;
    if (doc === null) return;
    const build = el('div', 'plan-chapter__end-row');
    build.id = 'plan-end-build';
    build.dataset['tone'] = 'work';
    if (doc.build === null) {
      build.append(el('b', '', 'Build plan:'), ' this version has none yet.');
      into.append(build);
      return;
    }
    const standing = this.buildStanding(view);
    const summary = standing?.summary ?? null;
    const word = planStageRows(view, summary).find((row) => row.id === 'build')?.word ?? null;
    build.append(el('b', '', word === null ? 'Build plan.' : `Build plan · ${word}.`));
    const building = standing === null ? [] : this.workingTitles(standing);
    if (summary?.approvable === true && planning) build.append(' It is ready for you to approve.');
    else if (building.length === 1) build.append(` ${buildingWords(building)}`);
    else if (planning && standing !== null && view.plan.repo === null && standing.build.repo === null && (standing.build.newRepository ?? null) === null && summary?.started !== true) {
      // Why it can't be approved yet, as Approve says it.
      build.append(` ${view.plan.name} has no repository yet, so its build can't start.`);
    }
    else if (building.length > 1) build.append(` ${buildingWords(building)}`);
    const see = el('button', 'pp-btn pp-btn--secondary plan-sm plan-chapter__end-act', 'See the build plan');
    see.type = 'button';
    see.dataset['focus'] = 'end:build';
    see.addEventListener('click', () => this.chapters.show('build', { focus: 'heading', slide: 'back' }));
    build.append(el('span', 'plan-chapter__spacer'), see);
    into.append(build);
  }

  /** The titles of the heists a minion has now, in the build plan's order. */
  private workingTitles(standing: NonNullable<ReturnType<PlanRoomView['buildStanding']>>): readonly string[] {
    return (standing.build.status?.heists ?? []).filter((heist) => heist.state === 'working')
      .map((heist) => standing.doc.build.heists.find((candidate) => candidate.key === heist.key)?.title ?? heist.key);
  }

  /** Where the plan shown stands (web/src/lib/plan-standing.ts), from the
   * facts "Where this stands" reads: its build as the cards read it. */
  private standingOf(view: PlanViewJson): { readonly now: PlanStandingView; readonly standing: ReturnType<PlanRoomView['buildStanding']> } {
    const standing = this.buildStanding(view);
    const now = planStanding({
      planning: view.plan.status === 'planning',
      blueprintRevision: view.blueprint?.revision ?? 0,
      shape: view.blueprint?.format === 2 ? view.blueprint.document.shape : null,
      build: standing?.summary ?? null,
      heists: standing?.build.status?.heists ?? [],
      approvals: standing?.build.approvals ?? [],
      agreeable: standing?.summary?.agreeable === true,
    });
    return { now, standing };
  }

  /** The standing band at the top of the Blueprint, and the walk folded or
   * not by it (owner 2026-12-20). An open plan, an archived one, one whose
   * build GC can't read: no band, no fold, the end card as before. */
  private renderStanding(view: PlanViewJson): void {
    const planId = view.plan.id;
    const { now, standing } = this.standingOf(view);
    if (now.standing === 'open' || standing === null || standing.summary === null) {
      this.reader = null;
      this.bandDrawn = null;
      this.chapters.setEndless(false);
      this.chapters.fold(false);
      this.standingBand.update(planId, null);
      return;
    }
    const revision = view.blueprint?.revision ?? 0;
    const key = standingFoldKey(now, revision);
    if (this.reader === null || this.reader.planId !== planId || this.reader.key !== key) {
      this.reader = { planId, key, folded: this.storedFold(planId, key) ?? foldsByItself(now) };
    }
    // No Finish and no end card: the band says what the end card said.
    this.chapters.setEndless(true);
    this.applyFold(this.reader.folded);
    const words = standingWords({
      view: now,
      build: standing.summary,
      handedOver: (standing.build.status?.heists ?? []).filter((heist) => heist.state !== 'planned').length,
      building: this.workingTitles(standing),
      toApprove: now.moreToApprove ? heistsToApprove(standing.doc.build, standing.build) : 0,
      blueprintRevision: revision,
    });
    this.bandDrawn = { planId, words, said: [now.standing, now.moreToApprove, now.changing, now.toAgree].join(':') };
    this.drawBand();
  }

  private drawBand(): void {
    const drawn = this.bandDrawn;
    if (drawn === null) return;
    this.standingBand.update(drawn.planId, { words: drawn.words, folded: this.chapters.folded, said: drawn.said });
  }

  /** Fold the walk away, back at the latest version with What changed? put
   * away (the band and the build plan are about the plan as it stands), or
   * open it where it is. */
  private applyFold(folded: boolean): void {
    if (folded === this.chapters.folded) return;
    if (folded) this.drawAlone(() => this.blueprint.showLatest());
    this.chapters.fold(folded);
  }

  /** Read the Blueprint / Fold the Blueprint: the owner's own choice, kept
   * for this plan in this browser while the standing stays as it is. The
   * focus stays on the toggle. */
  private toggleReader(): void {
    const reader = this.reader;
    if (reader === null) return;
    reader.folded = !this.chapters.folded;
    this.storeFold(reader.planId, reader.key, reader.folded);
    this.applyFold(reader.folded);
    this.drawBand();
  }

  /** A link, What changed? or an earlier version opened the walk: it stays
   * open (not kept: a reload folds it again by the owner's choice). */
  private readerOpened(): void {
    if (this.reader !== null) this.reader.folded = false;
    this.drawBand();
  }

  /** Change the plan: the focus in Margo's composer (her pane first, on a
   * phone, as its switch shows it). The composer is hers, unchanged. */
  private changePlan(): void {
    if (window.matchMedia(PHONE_QUERY).matches) this.showPane('talk');
    this.composeInput.focus();
  }

  /** The way to Ask her again, under Margo's conversation (#808 A6). */
  private goAskAgain(): void {
    if (window.matchMedia(PHONE_QUERY).matches) this.showPane('talk');
    this.retryButton.focus();
  }

  /** The owner's stored Read / Fold for `planId`, when it was chosen in the
   * standing `key`; null otherwise (or when the store can't be read). */
  private storedFold(planId: string, key: string): boolean | null {
    const entry = this.foldStore()[planId];
    return entry !== undefined && entry.at === key ? entry.folded : null;
  }

  private storeFold(planId: string, key: string, folded: boolean): void {
    const { [planId]: _old, ...rest } = this.foldStore();
    const kept = Object.entries(rest).slice(-(READER_FOLD_PLANS - 1));
    this.storage.setItem(READER_FOLD_KEY, JSON.stringify(Object.fromEntries([...kept, [planId, { at: key, folded }]])));
  }

  private foldStore(): Readonly<Record<string, { readonly at: string; readonly folded: boolean }>> {
    const raw = this.storage.getItem(READER_FOLD_KEY);
    if (raw === null) return {};
    // A choice written by an older page, or edited by hand, is no choice:
    // the reader folds by the standing, as with none stored.
    try {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
      return Object.fromEntries(Object.entries(parsed as Record<string, unknown>).filter((entry): entry is [string, { at: string; folded: boolean }] => {
        const value = entry[1] as { at?: unknown; folded?: unknown } | null;
        return typeof value === 'object' && value !== null && typeof value.at === 'string' && typeof value.folded === 'boolean';
      }));
    } catch {
      return {};
    }
  }

  /** Archive in the second header row on a plan not archived: the one
   * Archive, a done plan's too (lead 2026-12-20). */
  private renderArchive(): void {
    const view = this.view;
    const open = view !== null && view.plan.status === 'planning';
    this.archiveRow.hidden = !open;
    this.archiveButton.disabled = this.archiving;
  }

  /** Archive's confirm, in GC's themed dialog: what archiving does to this
   * plan now, from what the page holds. Only its confirm archives; a
   * refusal says GC's words in the notice. */
  private async confirmArchive(): Promise<void> {
    const view = this.view;
    if (view === null || view.plan.status !== 'planning' || this.archiving) return;
    const planId = view.plan.id;
    const words = archiveWords(view.plan.name, archiveEffects(view, this.build?.planId === planId ? this.build : null, this.buildError));
    const accepted = await confirmModal({
      glyph: '🗄️', title: words.title, body: words.body, points: words.points, confirmLabel: 'Archive it', cancelLabel: 'Keep it open',
    });
    if (!accepted || this.stopped) return;
    this.archiving = true;
    this.renderArchive();
    let archived = false;
    try {
      const plan = await this.client.archive(planId);
      this.plans = this.plans.map((known) => (known.id === plan.id ? { ...known, ...plan } : known));
      if (this.view?.plan.id === plan.id) this.view = { ...this.view, plan };
      archived = true;
    } catch (error) {
      if (this.refused(error)) return;
      if (planId === this.planId) this.say(`${view.plan.name} was not archived. ${failureWords(error)}`);
    } finally {
      this.archiving = false;
      this.renderArchive();
    }
    if (planId !== this.planId) return;
    if (!archived) {
      // The browser dropped the focus to the page while Archive was
      // disabled: it goes back to Archive, to try again or move on from.
      if (document.activeElement === null || document.activeElement === document.body) {
        this.archiveButton.focus({ preventScroll: true });
      }
      return;
    }
    // The button goes with the plan's open state: the focus moves to the
    // Blueprint pane it stood in, not to the page's start.
    const hadFocus = document.activeElement === this.archiveButton || document.activeElement === document.body;
    this.renderAll();
    if (hadFocus) this.docPane.focus({ preventScroll: true });
    void this.readPlans();
    await this.refresh();
  }

  /** The shown plan's build as the cards read it: its view, and its
   * numbers with `approvable` by the same rules; null with no build plan,
   * or before GC's build view of this plan is read. */
  private buildStanding(view: PlanViewJson): { readonly build: PlanBuildJson; readonly doc: BlueprintDocument & { readonly build: BuildPlan }; readonly summary: BuildSummary | null } | null {
    const build = this.build?.planId === view.plan.id ? this.build : null;
    const doc = view.blueprint?.format === 2 ? view.blueprint.document : null;
    if (build === null || doc === null || doc.build === null || build.revision !== view.blueprint?.revision) return null;
    const summary = build.status === undefined || build.status === null ? null : build.status.summary;
    return { build, doc: doc as BlueprintDocument & { readonly build: BuildPlan }, summary };
  }

  /** What the build waits on the owner for: Agree the Blueprint, Approve, each pull request
   * ready to merge, each heist that stopped or is held. `named` says it on
   * the end card, and `way` makes the control that goes there (a button's
   * class, a link's class). */
  private buildWaits(standing: NonNullable<ReturnType<PlanRoomView['buildStanding']>>): readonly BuildWait[] {
    const { build, doc } = standing;
    const title = (key: string): string => doc.build.heists.find((heist) => heist.key === key)?.title ?? build.dropped.find((heist) => heist.key === key)?.title ?? key;
    const inPlan = (key: string): boolean => doc.build.heists.some((heist) => heist.key === key);
    const waits: BuildWait[] = [];
    const button = (words: string, focus: string, go: () => void, label: string | null = null) => (className: string): HTMLElement => {
      const control = el('button', className, words);
      control.type = 'button';
      if (label !== null) control.setAttribute('aria-label', label);
      control.dataset['focus'] = focus;
      control.addEventListener('click', go);
      return control;
    };
    // A draft to agree (#808): the fact FOR YOU's row is made from
    // (`BuildSummary.agreeable`), so the two never disagree.
    if (standing.summary?.agreeable === true) {
      waits.push({
        key: 'agree', tone: 'ready', words: `Version ${build.revision} of the Blueprint is a draft that waits for you to agree it.`, named: 'The Blueprint waits for you to agree it.',
        way: button('Go to Agree', 'agree', () => this.blueprint.showApprove()),
      });
    }
    if (standing.summary?.approvable === true) {
      waits.push({
        key: 'approve', tone: 'ready', words: `The build plan of version ${build.revision} is ready for you to approve.`, named: 'Approve the build plan.',
        way: button('Go to Approve', 'approve', () => this.blueprint.showApprove()),
      });
    }
    for (const heist of build.status?.heists ?? []) {
      if (heist.state === 'ready-to-merge' && heist.prUrl !== null) {
        const url = heist.prUrl;
        const words = `Merge ${title(heist.key)}.`;
        waits.push({
          key: heist.key, tone: 'ready', words, named: words,
          way: (_button, linkClass) => {
            const pr = el('a', linkClass, 'Its pull request ↗');
            pr.href = url;
            pr.target = '_blank';
            pr.rel = 'noopener noreferrer';
            pr.setAttribute('aria-label', `The pull request for ${title(heist.key)}`);
            pr.dataset['focus'] = `pr:${heist.key}`;
            return pr;
          },
        });
      } else if (heist.state === 'failed' || heist.state === 'held') {
        const words = heist.state === 'failed' ? `${title(heist.key)} stopped.` : `${title(heist.key)} is held.`;
        if (inPlan(heist.key)) {
          waits.push({ key: heist.key, tone: 'stopped', words, named: words, way: button('Look at it', `look:${heist.key}`, () => this.blueprint.showHeist(heist.key), `Look at ${title(heist.key)}`) });
        } else if (heist.jobId !== null) {
          const jobId = heist.jobId;
          waits.push({
            key: heist.key, tone: 'stopped', words, named: words,
            way: (_button, linkClass) => {
              const job = el('a', linkClass, 'See it on BUILD');
              job.href = jobHref(jobId);
              job.dataset['focus'] = `job:${heist.key}`;
              return job;
            },
          });
        }
      }
    }
    return waits;
  }

  private decidedRow(question: PlanQuestionJson): HTMLElement {
    const row = el('div', 'plan-q plan-q--decided');
    row.dataset['key'] = question.key;
    row.append(el('b', 'plan-q__question', question.card.question));
    if (question.answer !== null) row.append(el('span', 'plan-q__line', describeAnswer(question.card, question.answer)));
    if (question.answeredBy === 'planner') row.append(el('span', 'plan-q__by', `${PLANNER_NAME} recorded it from what you said`));
    if (question.note !== null) row.append(el('span', 'plan-q__note', `Your note: ${question.note}`));
    if (question.card.kind === 'options' && question.card.board !== undefined) {
      const openBoard = el('button', 'plan-q__part-link', 'Open board');
      openBoard.type = 'button';
      openBoard.dataset['focus'] = `decided:${question.key}`;
      openBoard.addEventListener('click', () => this.openDeck(question.key));
      row.append(openBoard);
    }
    return row;
  }

  private onLogScroll(): void {
    // A log a phone's switch put away has no box: that says nothing of where
    // the owner was reading.
    if (this.scroller.clientHeight === 0) return;
    const top = this.scroller.scrollTop;
    const distance = this.scroller.scrollHeight - top - this.scroller.clientHeight;
    if (distance <= STICK_THRESHOLD_PX) this.setStuck(true);
    else if (top < this.lastLogScrollTop) this.setStuck(false);
    this.lastLogScrollTop = top;
  }

  private setStuck(stuck: boolean): void {
    this.stickToBottom = stuck;
    this.jumpRow.hidden = stuck || this.scroller.scrollHeight <= this.scroller.clientHeight;
  }

  /** The log's box changed size, or a phone's switch showed it again: a
   * reader at the end stays there (a log laid out while it had no box was
   * never scrolled to it); one who scrolled up keeps their place, with
   * ↓ Latest when there is more below. */
  private onLogResize(): void {
    const shown = !this.logHadBox;
    this.logHadBox = this.scroller.clientHeight > 0;
    if (!this.logHadBox) return;
    // Only a log just shown goes there at once: a sent message empties the
    // composer, the log's box grows, and that message still glides in.
    if (this.stickToBottom) this.scrollToEnd(shown ? 'instant' : 'auto');
    else this.showJump();
  }

  private showJump(): void {
    this.jumpRow.hidden = this.stickToBottom || this.scroller.scrollHeight <= this.scroller.clientHeight;
  }

  /** To the last message; at once (`instant`) for a log just drawn or shown,
   * which the log's smooth scroll would run through from the top (#825). */
  private scrollToEnd(behavior: 'instant' | 'auto' = 'auto'): void {
    this.setStuck(true);
    if (behavior === 'instant') this.scroller.scrollTo({ top: this.scroller.scrollHeight, behavior });
    else this.scroller.scrollTop = this.scroller.scrollHeight;
    this.jumpRow.hidden = true;
  }

  // ------------------------------------------------------------------
  // Notices
  // ------------------------------------------------------------------

  private say(text: string): void {
    this.notice.textContent = text;
    this.notice.hidden = false;
  }

  private clearNotice(): void {
    this.notice.textContent = '';
    this.notice.hidden = true;
    if (this.view?.plan.status === 'archived') this.say('This plan is archived: it is kept as it was and takes no more changes.');
  }

  /** A refused pairing ends the page's work; true when that happened. */
  private refused(error: unknown): boolean {
    if (!(error instanceof PlanClientError) || (error.code !== 'unauthorized' && error.code !== 'not_configured')) return false;
    this.stop();
    this.onUnauthorized(error.code === 'unauthorized'
      ? 'This browser\'s pairing was refused. Pair it again in BUILD, then come back.'
      : 'GC has no pairing token set up yet.');
    return true;
  }
}
