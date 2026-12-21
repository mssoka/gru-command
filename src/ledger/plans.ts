import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { hasRefusedReasonChars, hasVisibleCharacters, invisibleCharacterIn, SOFT_HYPHEN } from '../notifications/owner-language.js';
import {
  BLUEPRINT_DOCUMENT_MAX_CHARS,
  BLUEPRINT_QUOTE_MAX_CHARS,
  BLUEPRINT_FORMAT_DOCUMENT,
  BLUEPRINT_FORMAT_MARKDOWN,
  BLUEPRINT_SHAPES,
  describeCardAnswer,
  echo,
  PLAN_ABOUT_INTENTS,
  PLAN_ABOUT_KINDS,
  PLAN_MARK_KINDS,
  type BlueprintDocument,
  type BlueprintProblem,
  type BlueprintRevision,
  type BlueprintRevisionInfo,
  type BlueprintShape,
  type PlanMark,
  type PlanMarkKind,
  type PlanMessageAbout,
  type PlanPartAbout,
} from '../plans/blueprint-doc.js';
import { BUILD_HEIST_PROFILES } from '../plans/profile-names.js';
import {
  PLAN_NOTE_CLOSINGS,
  PLAN_NOTE_EVENT_KINDS,
  PLAN_NOTE_ID,
  PLAN_NOTE_PARTS,
  PLAN_NOTE_REPLY_MAX_CHARS,
  PLAN_NOTE_TEXT_MAX_CHARS,
  PLAN_PICTURE_REACTION_TEXT,
  type PlanNote,
  type PlanNoteClosingKind,
  type PlanNoteEvent,
  type PlanNotePart,
  type PlanPictureReaction,
} from '../plans/notes.js';
import {
  PICTURE_FILE_MAX_BYTES,
  PICTURE_REF,
  PICTURES_PER_FIGURE_MAX,
  PLAN_PICTURE_ADDED,
  PLAN_PICTURE_EVENT_KINDS,
  OWNER_MEDIA_NAME_MAX_CHARS,
  PLAN_MESSAGE_MEDIA_ADDED,
  type OwnerMediaKind,
  type OwnerMediaType,
  type PlanMessageMedia,
  type PlanMessageMediaEvent,
  type PlanPicture,
  type PlanPictureEvent,
} from '../plans/pictures.js';
import { validateMediaBytes, MediaError } from '../media/store.js';
import { PICTURE_DESCRIPTION_MAX_CHARS, PICTURE_TITLE_MAX_CHARS } from '../plans/drawing.js';
import {
  boardSummaryOf,
  PLAN_BOARD_TRADEOFFS_MAX_CHARS,
  readBoardApprovalDecision,
  readBoardReleases,
  type PlanBoardApprovalDecision,
  type PlanBoardRef,
  type PlanBoardSummary,
} from '../plans/board.js';

export type { BlueprintRevisionInfo, PlanMark, PlanMarkKind, PlanMessageAbout, PlanPartAbout } from '../plans/blueprint-doc.js';
export type { PlanNote } from '../plans/notes.js';
import { PLAN_HELPER_EVENT_KINDS, type PlanHelperEvent, type PlanHelperRun } from '../plans/challenge.js';
export type { PlanHelperRun } from '../plans/challenge.js';
import {
  PLAN_RESEARCH_EVENT_KINDS,
  RESEARCH_QUESTION_MAX_CHARS,
  researchQuestionProblem,
  type PlanResearchEvent,
  type PlanResearchRun,
  type ResearchAbout,
} from '../plans/research.js';
export type { PlanResearchRun } from '../plans/research.js';
import { PLAN_FILM_EVENT_KINDS, type PlanFilmEvent, type PlanFilmRun } from '../plans/film.js';
export type { PlanFilmRun } from '../plans/film.js';

/**
 * Plan room (#693) — durable vocabulary and persistence for planning a
 * project inside GC: a plan, its Blueprint (one living document, kept as
 * numbered revisions), the deck of questions the planner asks the owner, and
 * what the owner marked in the Blueprint (kept assumptions, starred ideas).
 * The Blueprint document itself, its parser and its Markdown are in
 * src/plans/blueprint-doc.ts, which the page imports too.
 *
 * This module owns the three `plan*` tables' rows, the write-boundary
 * parsers and the answer rules; the state changes themselves are `LedgerApi`
 * transactions (row + event together), and those methods parse here, so no
 * caller reaches the tables with an unchecked value. See docs/PLAN-ROOM.md.
 *
 * A question is identified by a key the planner chooses (`data-storage`),
 * unique within its plan. That key is what makes "never asked twice" a
 * storage rule: asking an answered key again returns the stored answer as a
 * conflict, not a second card.
 *
 * What a card says is the planner's job (her role file sets the standard).
 * Storage holds a card to its shape, its limits and visible characters; it
 * does not judge wording, because no pattern tells a file path from a price
 * per month or a forum name.
 */

export const PLAN_STATUSES = ['planning', 'archived'] as const;
export type PlanStatus = (typeof PLAN_STATUSES)[number];

export const PLAN_CARD_KINDS = ['options', 'keep', 'open', 'conflict'] as const;
/** `options`: pick one of 2-4. `keep`: the planner assumed something; keep
 * it or change it. `open`: the owner's own words. `conflict`: a heist found
 * the plan can't be built as it says (#693 phase 6); GC puts it in the deck
 * from the report, never the planner's ask. */
export type PlanCardKind = (typeof PLAN_CARD_KINDS)[number];
/** The kinds the planner asks. */
export const PLAN_ASKED_CARD_KINDS = ['options', 'keep', 'open'] as const;

export const PLAN_QUESTION_STATUSES = ['open', 'answered', 'withdrawn'] as const;
export type PlanQuestionStatus = (typeof PLAN_QUESTION_STATUSES)[number];

/** A deck is short by rule, not by hope: past this many unanswered cards the
 * planner is told to decide the rest herself and mark them as assumptions. */
export const MAX_OPEN_PLAN_QUESTIONS = 8;
/** Cards in one request. The deck rule above decides what may stay open;
 * this only bounds the work one request can ask for. */
export const MAX_PLAN_QUESTION_BATCH = 32;
export const PLAN_NAME_MAX_CHARS = 80;
/** The text a Blueprint holds. With JSON's six-byte escape for a non-ASCII
 * character this still fits the routes' 1 MiB body (src/plans/server.ts). */
export const PLAN_BLUEPRINT_MAX_CHARS = BLUEPRINT_DOCUMENT_MAX_CHARS;
export const PLAN_NOTE_MAX_CHARS = 1_000;
export const PLAN_ANSWER_TEXT_MAX_CHARS = 2_000;
/** One message in the planner's conversation, either way. */
export const PLAN_MESSAGE_MAX_CHARS = 20_000;

export const PLAN_MESSAGE_AUTHORS = ['owner', 'planner', 'notice'] as const;
/** `notice` is GC speaking in the conversation: the planner could not
 * start, or stopped without a reply. */
export type PlanMessageAuthor = (typeof PLAN_MESSAGE_AUTHORS)[number];

export const PLAN_ANSWERERS = ['owner', 'planner'] as const;
/** Who recorded an answer: the owner on the card, or the planner from what
 * the owner said in conversation. */
export type PlanAnswerer = (typeof PLAN_ANSWERERS)[number];

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export type PlanErrorCode =
  | 'plan_invalid'
  | 'plan_not_found'
  | 'plan_archived'
  | 'question_not_found'
  | 'question_answered'
  | 'question_changed'
  | 'question_withdrawn'
  | 'plan_board_releases'
  | 'deck_full'
  | 'nothing_owed'
  | 'not_your_turn'
  | 'blueprint_not_found'
  | 'blueprint_changed'
  | 'blueprint_agreed'
  | 'card_in_blueprint'
  | 'conflict_card'
  | 'build_approved_since'
  | 'note_not_found'
  | 'note_sent'
  | 'note_closed'
  | 'note_not_closed'
  | 'note_unchanged'
  | 'note_from_challenge'
  | 'notes_full'
  | 'no_notes'
  | 'helper_busy'
  | 'helper_not_found'
  | 'helper_ended'
  | 'finding_not_found'
  | 'finding_sorted'
  | 'finding_part_gone'
  | 'research_not_found'
  | 'research_sorted'
  | 'research_part_gone'
  | 'research_busy'
  | 'note_from_research'
  | 'film_not_found'
  | 'film_ended'
  | 'film_busy'
  | 'film_no_shot_list'
  | 'planner_working'
  | 'picture_invalid'
  | 'picture_not_found'
  | 'pictures_full'
  | 'picture_too_large'
  | 'picture_unsupported'
  | 'picture_gone'
  | 'media_unsupported'
  | 'media_too_large'
  | 'media_full'
  | 'media_gone';

const PLAN_ERROR_STATUS: Readonly<Record<PlanErrorCode, number>> = {
  plan_invalid: 400,
  plan_not_found: 404,
  plan_archived: 409,
  question_not_found: 404,
  question_answered: 409,
  question_changed: 409,
  question_withdrawn: 409,
  plan_board_releases: 409,
  deck_full: 409,
  nothing_owed: 409,
  not_your_turn: 409,
  blueprint_not_found: 404,
  blueprint_changed: 409,
  blueprint_agreed: 409,
  card_in_blueprint: 409,
  conflict_card: 409,
  build_approved_since: 409,
  note_not_found: 404,
  note_sent: 409,
  note_closed: 409,
  note_not_closed: 409,
  note_unchanged: 409,
  note_from_challenge: 409,
  notes_full: 409,
  no_notes: 409,
  helper_busy: 409,
  helper_not_found: 404,
  helper_ended: 409,
  finding_not_found: 404,
  finding_sorted: 409,
  finding_part_gone: 409,
  research_not_found: 404,
  research_sorted: 409,
  research_part_gone: 409,
  research_busy: 409,
  note_from_research: 409,
  film_not_found: 404,
  film_ended: 409,
  film_busy: 409,
  film_no_shot_list: 409,
  planner_working: 409,
  picture_invalid: 400,
  picture_not_found: 404,
  pictures_full: 409,
  picture_too_large: 413,
  picture_unsupported: 415,
  picture_gone: 410,
  media_unsupported: 415,
  media_too_large: 413,
  media_full: 409,
  media_gone: 410,
};

/** A refused plan write. `code` is the stable machine name a caller branches
 * on; the message says what to do instead. A refused Blueprint document also
 * names each problem by its path in the request body. */
export class PlanError extends Error {
  readonly status: number;
  constructor(readonly code: PlanErrorCode, message: string, readonly problems: readonly BlueprintProblem[] = []) {
    super(message);
    this.name = 'PlanError';
    this.status = PLAN_ERROR_STATUS[code];
  }
}

export interface PlanRecord {
  readonly id: string;
  readonly name: string;
  /** The managed repository this plan is for, or null for a project that
   * has no repository yet. */
  readonly repo: string | null;
  readonly status: PlanStatus;
  /** 0 until the planner writes the first Blueprint. */
  readonly blueprintRevision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The owner's "This is a game" switch, set when a plan that has no
   * repository yet is started (absent: not set). A plan for an existing
   * repository takes its mode from `[game_dev] repos` instead. */
  readonly game?: true;
}

/**
 * The owner approved (some of) a plan's build plan (#693 phase 3): a
 * `plan.build-approved` event, recorded once intake holds the approval.
 * `approvalId` is the intake request the approval hands over; it is made
 * from the version, the build plan's sha256, the heists ticked, the choice
 * of the repository's copy and the approval before it, so the same approval
 * sent again is the same approval.
 */
export interface PlanBuildApproval {
  readonly approvalId: string;
  readonly planId: string;
  /** The Blueprint version the owner read. */
  readonly revision: number;
  /** sha256 of that version's build plan as GC stores it. */
  readonly sha256: string;
  /** The build heists ticked, by key, in the plan's order. */
  readonly selected: readonly string[];
  /** Heists GC added because they waited on one this approval hands over
   * again: they move onto its new entry. */
  readonly moved: readonly string[];
  /** Heists whose entries, not started yet, this approval cancelled: replaced
   * by this version, moved, or no longer in the plan. */
  readonly cancelled: readonly string[];
  /** True when GC's own heist that puts the Blueprint in the repository
   * comes along: the owner left the copy in, and the one handed over before
   * does not read as this version. */
  readonly blueprintFile: boolean;
  /** The managed repository the heists are built in. */
  readonly repo: string;
  /** The approval of this plan it follows, or null for the first. */
  readonly after: string | null;
  /** Owner-chosen game-dev heist profiles, by heist key; absent when none. */
  readonly profileOverrides?: Readonly<Record<string, string>>;
  /** The board choice this approval carried, when it approved one (#745). */
  readonly boardDecision?: PlanBoardApprovalDecision;
  readonly approvedAt: string;
}

/**
 * GC created the plan's repository (#693 phase 3, docs/PLAN-ROOM.md, "A plan
 * without a repository"): a `plan.repo-created` event, written with
 * `plans.repo` in one transaction, inside the owner's approval it names.
 */
export interface PlanRepoCreated {
  readonly planId: string;
  /** The approval the repository was created in. */
  readonly approvalId: string;
  readonly name: string;
  /** The code host, as a hostname: `github.com`, `gitlab.com`, … */
  readonly host: string;
  /** The account GC was signed in as when it created it. */
  readonly account: string;
  /** Where it lives: the account, or an organisation (GitLab: a group's
   * full path) (#805). An event written before #805 names none and reads as
   * its account. */
  readonly owner: string;
  /** Its remote, as origin names it. */
  readonly url: string;
  /** The first commit, GC's README. */
  readonly commit: string;
  /** The previous config.toml's name, beside it; null when the name was
   * listed already. */
  readonly backup: string | null;
  /** The host said CI can't run there: why and what to do; null when it
   * didn't say so. */
  readonly ci: string | null;
  readonly createdAt: string;
}

/** Why GC could not create the plan's repository: a `plan.repo-failed`
 * event. Nothing was handed over; the build view and FOR YOU show the newest
 * one until a repository is created. */
export interface PlanRepoFailed {
  readonly planId: string;
  readonly approvalId: string;
  readonly name: string;
  readonly host: string;
  /** The step that failed (src/plans/new-repo.ts). */
  readonly step: string;
  /** The owner's one line. */
  readonly words: string;
  /** When GC made the repository on the host before the step failed: that
   * it stays there and how to finish or delete it; null when nothing was
   * made there. */
  readonly stays: string | null;
  readonly failedAt: string;
}

function eventRecord(payload: unknown, kind: string): Record<string, unknown> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) throw new Error(`a ${kind} event is malformed`);
  return payload as Record<string, unknown>;
}

function eventText(raw: Record<string, unknown>, key: string, kind: string): string {
  const value = raw[key];
  if (typeof value !== 'string' || value === '') throw new Error(`a ${kind} event has no ${key}`);
  return value;
}

export function planRepoCreatedOf(payload: unknown, ts: string): PlanRepoCreated {
  const kind = 'plan.repo-created';
  const raw = eventRecord(payload, kind);
  const text = (key: string): string => eventText(raw, key, kind);
  const nullable = (key: string): string | null => {
    const value = raw[key];
    if (value === null) return null;
    if (typeof value !== 'string' || value === '') throw new Error(`a ${kind} event's ${key} is malformed`);
    return value;
  };
  const account = text('account');
  const owner = raw['owner'] === undefined ? account : text('owner');
  return {
    planId: text('planId'), approvalId: text('approvalId'), name: text('name'), host: text('host'), account, owner,
    url: text('url'), commit: text('commit'), backup: nullable('backup'), ci: nullable('ci'), createdAt: ts,
  };
}

export function planRepoFailedOf(payload: unknown, ts: string): PlanRepoFailed {
  const kind = 'plan.repo-failed';
  const raw = eventRecord(payload, kind);
  const text = (key: string): string => eventText(raw, key, kind);
  const stays = raw['stays'];
  if (stays !== undefined && stays !== null && (typeof stays !== 'string' || stays === '')) throw new Error(`a ${kind} event's stays is malformed`);
  return { planId: text('planId'), approvalId: text('approvalId'), name: text('name'), host: text('host'), step: text('step'), words: text('words'), stays: stays ?? null, failedAt: ts };
}

/** A heist's hand-over as the plan keeps it (#693): what the build view and
 * the next approval read, never the briefing, which intake's record of the
 * approval keeps under the intake id `<planId>.<approvalId>`. */
export interface PlanHandOver {
  readonly key: string;
  readonly title: string;
  readonly entryId: string;
  /** `planEntryIdentity` of its briefing: the heist and its slice of the plan. */
  readonly identity: string;
  /** The entries it waits on. */
  readonly prerequisites: readonly string[];
  /** True when this hand-over takes out the dropped heist's work. */
  readonly takeOut?: boolean;
  readonly approvalId: string;
}

/** A plan's build as its newest approval left it: by heist, oldest first,
 * the newest hand-over and the newest that had started before it. */
export interface PlanBuildState {
  readonly approval: PlanBuildApproval;
  readonly handOvers: readonly PlanHandOver[];
}

/** A stored approval event, read back: every field checked, since the build
 * view and the hand-off's replay trust it. */
export function planBuildApprovalOf(payload: unknown, ts: string): PlanBuildApproval {
  const raw = (typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
  const text = (key: string): string => {
    const value = raw[key];
    if (typeof value !== 'string' || value === '') throw new Error(`a plan.build-approved event has no ${key}`);
    return value;
  };
  const keys = (key: string): readonly string[] => {
    const value = raw[key];
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw new Error(`a plan.build-approved event has no ${key} list`);
    return value as string[];
  };
  const revision = raw['revision'];
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || typeof raw['blueprintFile'] !== 'boolean') {
    throw new Error('a plan.build-approved event is malformed');
  }
  const after = raw['after'];
  if (after !== null && (typeof after !== 'string' || after === '')) throw new Error('a plan.build-approved event has no after');
  let profileOverrides: Readonly<Record<string, string>> | undefined;
  if (raw['profileOverrides'] !== undefined) {
    const value = raw['profileOverrides'];
    if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('a plan.build-approved event has malformed profileOverrides');
    const entries: Record<string, string> = {};
    for (const [key, profile] of Object.entries(value as Record<string, unknown>)) {
      if (key === '' || typeof profile !== 'string' || !(BUILD_HEIST_PROFILES as readonly string[]).includes(profile)) {
        throw new Error('a plan.build-approved event has a malformed profileOverrides entry');
      }
      entries[key] = profile;
    }
    if (Object.keys(entries).length > 0) profileOverrides = entries;
  }
  const boardDecision = readBoardApprovalDecision(raw['boardDecision']);
  return {
    approvalId: text('approvalId'), planId: text('planId'), revision, sha256: text('sha256'),
    selected: keys('selected'), moved: keys('moved'), cancelled: keys('cancelled'), blueprintFile: raw['blueprintFile'], repo: text('repo'), after,
    ...(profileOverrides === undefined ? {} : { profileOverrides }),
    ...(boardDecision === null ? {} : { boardDecision }),
    approvedAt: ts,
  };
}

/** The hand-overs a plan.build-approved event keeps; a malformed one fails
 * loud, never reads as nothing handed over. */
export function planHandOversOf(payload: unknown): readonly PlanHandOver[] {
  const raw = (typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? payload : {}) as Record<string, unknown>;
  const list = raw['handOvers'];
  if (!Array.isArray(list)) throw new Error('a plan.build-approved event has no handOvers list');
  return list.map((item: unknown): PlanHandOver => {
    const entry = (typeof item === 'object' && item !== null && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
    const text = (key: string): string => {
      const value = entry[key];
      if (typeof value !== 'string' || value === '') throw new Error(`a plan.build-approved hand-over has no ${key}`);
      return value;
    };
    const prerequisites = entry['prerequisites'];
    if (!Array.isArray(prerequisites) || prerequisites.some((id) => typeof id !== 'string')) throw new Error('a plan.build-approved hand-over has no prerequisites list');
    const takeOut = entry['takeOut'];
    if (takeOut !== undefined && typeof takeOut !== 'boolean') throw new Error('a plan.build-approved hand-over has a malformed takeOut');
    return { key: text('key'), title: text('title'), entryId: text('entryId'), identity: text('identity'), prerequisites: prerequisites as string[], ...(takeOut === true ? { takeOut: true } : {}), approvalId: text('approvalId') };
  });
}

/** An open conflict card of a plan, for FOR YOU's one row per card (#693
 * phase 6): the card's key, its part and the label the owner reads ("R3"). */
export interface PlanConflictSummary {
  readonly key: string;
  readonly part: string;
  readonly label: string;
  readonly askedAt: string;
}

export interface PlanSummary extends PlanRecord {
  /** Cards waiting for the owner, outside conflict cards; 0 for an archived
   * plan, which takes no answers. */
  readonly openQuestions: number;
  /** When the card that has waited longest was asked; null when none waits,
   * and for an archived plan. */
  readonly oldestWaitingAt: string | null;
  /** Open conflict cards, in asking order; left out when there are none. */
  readonly conflicts?: readonly PlanConflictSummary[];
  /** The waiting decision board's summary (#745), metadata only: one per
   * plan, left out when none waits. */
  readonly boards?: readonly PlanBoardSummary[];
  /** The current Blueprint's shape; null while there is none, or while it is
   * phase 1's Markdown, which has no shape. */
  readonly shape: BlueprintShape | null;
}

/** One revision: phase 1's Markdown (`format: 1`, `body`) or a document
 * (`format: 2`, `document`). */
export type PlanBlueprint = BlueprintRevision;

export interface PlanCardOption {
  readonly id: string;
  readonly label: string;
  /** What choosing it means for the owner. */
  readonly consequence: string;
  /** What choosing it gives up (#745 decision boards), in the planner's
   * words; left out when there is none. */
  readonly tradeoffs?: string;
  /** Pictures that show it, pinned (`home@2`): one, or two to six as a
   * flip-through (src/plans/pictures.ts). Left out when there are none. */
  readonly pictures?: readonly string[];
}

export interface PlanCard {
  readonly kind: PlanCardKind;
  readonly question: string;
  readonly context: string;
  /** A short label for why this card exists ("hard to undo later"). */
  readonly tag: string | null;
  /** `options` cards only; empty otherwise. */
  readonly options: readonly PlanCardOption[];
  /** `options` cards only: the planner's pick, always one of `options`. */
  readonly recommendedOption: string | null;
  /** Why the planner picks or assumed it. Required on `options` cards. */
  readonly recommendation: string | null;
  /** `keep` cards only: the thing the planner assumed. */
  readonly keep: string | null;
  /** `conflict` cards only: the facts GC took from the plan and the report.
   * A card's JSON is read back as stored, so a field later phases add (the
   * `pictures` of phase 5) needs no change here. */
  readonly conflict?: PlanConflictFacts;
  /** `options` cards only: a decision board (#745), naming the build heists
   * its choice releases; absent on an ordinary options card. */
  readonly board?: PlanBoardRef;
  /** Pictures for the whole card, pinned; left out when there are none. */
  readonly pictures?: readonly string[];
}

/** A heist named by key and title on a conflict card's facts. */
export interface PlanConflictHeistRef {
  readonly key: string;
  readonly title: string;
}

/** The report's proof, as the card keeps it for the owner: which heist's
 * minion (or Gru for it) said it, and the lines they showed. Never the
 * report's words of what is so: Margo words that. */
export interface PlanConflictProof {
  readonly by: 'minion' | 'gru';
  /** The heist's title, for "From Quick add's minion". */
  readonly title: string;
  readonly text: string;
}

/** What a conflict card stands on. GC writes all but the planner's two. */
export interface PlanConflictFacts {
  /** The part of the plan, by its id in the heist's briefing. */
  readonly part: string;
  /** The part as the owner names it on the card: "R3", "the step “…”". */
  readonly label: string;
  /** The Blueprint version the first heist that ran into it was built from. */
  readonly revision: number;
  /** GC's own quote of that part in that version, never the report's. */
  readonly planSays: string;
  /** What happens while nobody answers, in GC's words. */
  readonly ifNothing: string;
  /** The planner's words of what is so; null until she read the report. */
  readonly turnedOut: string | null;
  /** The planner's judgement of whether the plan can be built as written;
   * null until she read the report. When false, "Leave the plan as it is"
   * is never her pick. */
  readonly buildable: boolean | null;
  /** The heists that ran into this conflict, oldest report first (one entry
   * per heist). Absent on cards written before joins were recorded. */
  readonly ranInto?: readonly PlanConflictHeistRef[];
  /** Every heist whose slice of the plan holds the part (the heists a
   * conflict about it holds). Absent on cards written before. */
  readonly holds?: readonly PlanConflictHeistRef[];
  /** The first report's proof and whose it was, folded under the options
   * as "From <heist>'s minion". Absent on cards written before. */
  readonly proof?: PlanConflictProof;
}

/** The option GC adds to every conflict card, in fixed words. */
export const CONFLICT_LEAVE_OPTION = 'leave';

export type PlanAnswer =
  | { readonly kind: 'option'; readonly optionId: string }
  /** The owner hands the choice back, on any card: the planner's pick, her
   * assumption or her own judgement stands, recorded as an assumption the
   * owner can overturn. */
  | { readonly kind: 'your-call' }
  | { readonly kind: 'keep' }
  | { readonly kind: 'change'; readonly text: string }
  | { readonly kind: 'text'; readonly text: string };

/** Whether a conflict card was answered "Leave the plan as it is": then
 * there is no new version and no redraw, and the plan stays as written. */
export function conflictLeftAsIs(card: PlanCard, answer: PlanAnswer | null | undefined): boolean {
  return card.kind === 'conflict' && answer !== null && answer !== undefined && answer.kind === 'option' && answer.optionId === CONFLICT_LEAVE_OPTION;
}

export interface PlanQuestion {
  readonly planId: string;
  readonly key: string;
  /** Asking order within the plan, from 1. */
  readonly seq: number;
  readonly status: PlanQuestionStatus;
  /** Counts the card's wordings, from 1. An answer names the one it saw. */
  readonly cardRevision: number;
  readonly card: PlanCard;
  readonly answer: PlanAnswer | null;
  /** The owner's own words attached to the answer. */
  readonly note: string | null;
  /** Null until answered. */
  readonly answeredBy: PlanAnswerer | null;
  readonly askedAt: string;
  readonly answeredAt: string | null;
  /** Set while the owner has put an unanswered card to the back of the deck. */
  readonly parkedAt: string | null;
}

/** One card's answer as a planner turn was given it. */
export interface KnownAnswer {
  readonly answer: PlanAnswer;
  readonly note: string | null;
}

/**
 * What a planner turn read of its plan: every answered card's answer and
 * note, and the owner's marks. It is taken when the turn begins, and taken
 * again each time she reads the plan herself during the turn (her read sends
 * `?for=planner`); the answers she records herself during the turn
 * (`settle`) are added as she records them. The turn's prompt lists what
 * changed since the read of the last turn that ended well, and a revision
 * she writes records what its turn knew.
 */
export interface PlannerRead {
  /** Counts the plan's planner turns, from 1. */
  readonly turn: number;
  readonly answers: Readonly<Record<string, KnownAnswer>>;
  /** Kept assumptions, by key, with the words kept. */
  readonly kept: Readonly<Record<string, string>>;
  /** Starred ideas, by key, with their text. */
  readonly starred: Readonly<Record<string, string>>;
}

/** The newest planner turn's read, and whether that turn still runs. */
export interface PlannerTurnRead extends PlannerRead {
  /** True from the turn's start until GC sees it end, well or not. */
  readonly running: boolean;
}

/** What a revision's writer knew of the cards' answers: the read of the
 * turn that wrote it (`turn`), or, for a write outside any running planner
 * turn, which only GC's own tools and tests make, the answers as they
 * stood. */
export interface BlueprintKnowledge {
  readonly turn: number | null;
  readonly answers: Readonly<Record<string, KnownAnswer>>;
}

/** A card as the plan's view gives it. */
export interface PlanViewQuestion extends PlanQuestion {
  /** True when the card's answer is not the one the current revision's
   * writer knew (or the writer knew none): a step drawn from it may be out
   * of date until the planner writes the Blueprint again. False for an
   * unanswered card, and while the Blueprint is absent or phase 1's. */
  readonly changedSinceBlueprint: boolean;
  /** A decision board a heist published (#745 review): which heist, its
   * job, and whether that job still runs. Absent for every other card,
   * Margo's boards included. */
  readonly publishedBy?: { readonly heist: string; readonly jobId: string; readonly running: boolean };
}

export interface PlanView {
  readonly plan: PlanRecord;
  readonly blueprint: PlanBlueprint | null;
  readonly questions: readonly PlanViewQuestion[];
  /** Conflicts waiting for a place in the deck, in the order they were
   * first reported; left out when there are none (#693 phase 6). */
  readonly waitingConflicts?: readonly PlanConflictSummary[];
  /** What the owner marked and still stands: starred ideas, and kept
   * assumptions whose words have not changed since. */
  readonly marks: readonly PlanMark[];
  /** The owner's notes on the Blueprint, oldest first: in the tray, with
   * the planner, or closed (src/plans/notes.ts). The planner's read leaves
   * out the tray. */
  readonly notes: readonly PlanNote[];
  /** The helpers the owner asked for, oldest first: Challenge runs, their
   * readers and their findings (src/plans/challenge.ts). The planner's read
   * leaves them out: a finding reaches her only as a note the owner sent. */
  readonly helpers: readonly PlanHelperRun[];
  /** Notes an event this version of GC cannot read left out (one a later
   * version wrote, say): the page says so in the tray; the log names each. */
  readonly unreadableNotes: number;
  /** Helper runs left out the same way: the page says so over the Blueprint. */
  readonly unreadableHelpers: number;
  /** The Research runs the owner asked for, oldest first (src/plans/research.ts).
   * The planner's HTTP read leaves them out: a result reaches her only as a
   * note the owner sent. */
  readonly research: readonly PlanResearchRun[];
  /** Research runs left out the same way. */
  readonly unreadableResearch: number;
  /** Films GC's camera ran for Research answers, oldest first (#722); left
   * out when there are none, and from the planner's HTTP read. */
  readonly films?: readonly PlanFilmRun[];
  /** Film runs left out because this GC cannot read their events. */
  readonly unreadableFilms?: number;
  /** Every version of every picture, oldest first (src/plans/pictures.ts). */
  readonly pictures: readonly PlanPicture[];
}

export interface PlanMessage {
  /** Grows with every message of every plan; a plan's messages are in id order. */
  readonly id: number;
  readonly planId: string;
  readonly author: PlanMessageAuthor;
  /** The card a message is about: an owner message sent from one, or the
   * planner's reply to a turn that answered only that card's question. */
  readonly questionKey: string | null;
  /** An owner message sent from a step or an assumption of the Blueprint,
   * or the one that sent the tray's notes. */
  readonly about: PlanMessageAbout | null;
  readonly createdAt: string;
  /** Owner messages only: when a planner turn that read it replied. */
  readonly deliveredAt: string | null;
  readonly body: string;
  /** A planner reply's pictures, pinned, shown under it; left out when it
   * shows none. */
  readonly pictures?: readonly string[];
  /** An owner message's picture or clip (GC's own stored copy), when it
   * carried one. */
  readonly media?: PlanMessageMedia;
}

type Row = Record<string, unknown>;

function refuse(message: string): never {
  throw new PlanError('plan_invalid', message);
}

function record(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) refuse(`${what} must be an object`);
  return value as Record<string, unknown>;
}

function onlyKeys(raw: Record<string, unknown>, allowed: readonly string[], what: string): void {
  const unknown = Object.keys(raw).find((key) => !allowed.includes(key));
  if (unknown !== undefined) refuse(`${what} has an unknown field "${echo(unknown)}" (allowed: ${allowed.join(', ')})`);
}

/** A field a card kind does not carry may be left out, null, blank or an
 * empty list: all four mean "not there". */
function absent(value: unknown): boolean {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '') ||
    (Array.isArray(value) && value.length === 0);
}

/**
 * Owner-readable text at the write boundary: a string, CRLF read as LF, no
 * control, line-separator or text-direction characters (they change what the
 * owner reads), trimmed, non-blank and bounded.
 */
function plainText(value: unknown, what: string, max: number, multiline = false): string {
  if (typeof value !== 'string') refuse(`${what} must be a string`);
  const normal = value.replaceAll('\r\n', '\n');
  if (hasRefusedReasonChars(normal)) refuse(`${what} must not contain control or text-direction characters`);
  if (!multiline && normal.includes('\n')) refuse(`${what} must be a single line`);
  const trimmed = normal.trim();
  if (trimmed === '') refuse(`${what} must not be blank`);
  if (trimmed.length > max) refuse(`${what} must be at most ${max} characters`);
  return trimmed;
}

function optionalText(value: unknown, what: string, max: number, multiline = false): string | null {
  return absent(value) ? null : plainText(value, what, max, multiline);
}

/** Text the planner writes on a card: `plainText`, with soft hyphens taken
 * out and no other invisible or text-direction character, named when
 * refused (the Blueprint's rule too, src/plans/blueprint-doc.ts). The
 * owner's own words keep `plainText`: what they paste is theirs. */
function plannerText(value: unknown, what: string, max: number, multiline = false): string {
  if (typeof value !== 'string') return plainText(value, what, max, multiline);
  const shown = value.replaceAll(SOFT_HYPHEN, '');
  const invisible = invisibleCharacterIn(shown);
  if (invisible !== null) refuse(`${what} has ${invisible}: invisible and text-direction characters change what the owner reads, so leave it out`);
  return plainText(shown, what, max, multiline);
}

function optionalPlannerText(value: unknown, what: string, max: number, multiline = false): string | null {
  return absent(value) ? null : plannerText(value, what, max, multiline);
}

export function newPlanId(): string {
  return `plan-${randomUUID().replaceAll('-', '').slice(0, 12)}`;
}


export interface PlanCreateInput {
  readonly name: string;
  readonly repo: string | null;
  readonly game: boolean;
}

/** Strict parse of a new plan. `isManagedRepo` is the instance's own list:
 * a plan can only be tied to a repository GC already manages. */
export function parsePlanCreate(value: unknown, isManagedRepo: (name: string) => boolean): PlanCreateInput {
  const raw = record(value, 'plan');
  onlyKeys(raw, ['name', 'repo', 'game'], 'plan');
  const name = plainText(raw['name'], 'plan name', PLAN_NAME_MAX_CHARS);
  // As a heist's display name: a name of only zero-width, format or
  // combining characters would show the owner nothing.
  if (!hasVisibleCharacters(name)) refuse('plan name must carry a visible character; give the plan a name the owner can read');
  const gameValue = raw['game'];
  if (gameValue !== undefined && typeof gameValue !== 'boolean') refuse('plan game must be true or false');
  const game = gameValue === true;
  const repo = raw['repo'];
  if (repo === undefined || repo === null) return { name, repo: null, game };
  if (typeof repo !== 'string' || !isManagedRepo(repo)) {
    refuse(`plan repo ${JSON.stringify(repo)} is not one of this instance's managed repositories; leave it out for a project that has no repository yet`);
  }
  if (game) refuse('plan game is only for a plan with no repository yet; a repository is a game repository when it is in [game_dev] repos in config.toml');
  return { name, repo, game: false };
}

function parseCardOptions(value: unknown, what: string): readonly PlanCardOption[] {
  if (!Array.isArray(value)) refuse(`${what} options must be a list`);
  if (value.length < 2) refuse(`${what} needs at least 2 options (one choice is a keep card)`);
  if (value.length > 4) refuse(`${what} has ${value.length} options; a card shows at most 4`);
  const seen = new Set<string>();
  return value.map((entry: unknown, index) => {
    const raw = record(entry, `${what} option ${index + 1}`);
    onlyKeys(raw, ['id', 'label', 'consequence', 'tradeoffs', 'pictures'], `${what} option ${index + 1}`);
    const id = raw['id'];
    if (typeof id !== 'string' || !SLUG.test(id)) {
      refuse(`${what} option ${index + 1} id must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters`);
    }
    if (seen.has(id)) refuse(`${what} option id "${id}" is used twice`);
    seen.add(id);
    const pictures = pictureRefs(raw['pictures'], `${what} option "${id}" pictures`);
    const tradeoffs = optionalPlannerText(raw['tradeoffs'], `${what} option "${id}" tradeoffs`, PLAN_BOARD_TRADEOFFS_MAX_CHARS, true);
    return {
      id,
      label: plannerText(raw['label'], `${what} option "${id}" label`, 120),
      consequence: plannerText(raw['consequence'], `${what} option "${id}" consequence`, 400, true),
      ...(tradeoffs === null ? {} : { tradeoffs }),
      ...(pictures === null ? {} : { pictures }),
    };
  });
}

/** What the planner made of a heist's report (#693 phase 6), from her
 * report turn's reply: the card in her words, or the plan's own answer. */
export type PlanConflictReading =
  | { readonly kind: 'card'; readonly card: PlanCard }
  | { readonly kind: 'answer'; readonly part: string; readonly quote: string; readonly words: string };

/** At most this many options of the planner's own on a conflict card; GC
 * adds "Leave the plan as it is" to them. */
export const CONFLICT_OPTIONS_MAX = 3;

/** Strict parse of a report turn's reply against the conflict card it is
 * about: `{"card": {...}}` or `{"answer": {...}}`, nothing else. A reply
 * that asks for anything more (a Blueprint, a settled answer) is refused
 * whole. The card keeps GC's facts and its "Leave" option; when the
 * planner's own words say the plan can't be built as written, leaving it
 * is never her pick. */
export function parsePlanConflictReading(card: PlanCard, value: unknown): PlanConflictReading {
  if (card.kind !== 'conflict' || card.conflict === undefined) refuse('only a conflict card is read from a report');
  const raw = record(value, 'reply');
  const keys = Object.keys(raw);
  if (keys.length !== 1 || (keys[0] !== 'card' && keys[0] !== 'answer')) {
    refuse(`the reply must be one object with exactly one field, "card" or "answer"; it has ${keys.length === 0 ? 'none' : keys.map((key) => `"${echo(key)}"`).join(', ')}`);
  }
  if (keys[0] === 'answer') {
    const answer = record(raw['answer'], 'answer');
    onlyKeys(answer, ['part', 'quote', 'words'], 'answer');
    const part = answer['part'];
    if (typeof part !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/u.test(part)) refuse('answer.part must be the id of the part of the plan that answers it');
    return {
      kind: 'answer', part,
      quote: plannerText(answer['quote'], 'answer.quote', 2_000, true),
      words: plannerText(answer['words'], 'answer.words', 600, true),
    };
  }
  const reading = record(raw['card'], 'card');
  onlyKeys(reading, ['turnedOut', 'buildable', 'question', 'context', 'options', 'recommendedOption', 'recommendation'], 'card');
  const buildable = reading['buildable'];
  if (typeof buildable !== 'boolean') refuse('card.buildable must be true or false: whether the plan can be built as written at all');
  const leave = card.options.find((option) => option.id === CONFLICT_LEAVE_OPTION);
  if (leave === undefined) throw new Error('a conflict card has no "Leave the plan as it is" option');
  const options = reading['options'];
  if (!Array.isArray(options) || options.length < 1 || options.length > CONFLICT_OPTIONS_MAX) {
    refuse(`card.options must hold 1 to ${CONFLICT_OPTIONS_MAX} options of your own; GC adds "${leave.label}"`);
  }
  if (options.some((option: unknown) => typeof option === 'object' && option !== null && (option as { id?: unknown }).id === CONFLICT_LEAVE_OPTION)) {
    refuse(`card.options must not hold "${CONFLICT_LEAVE_OPTION}": GC adds "${leave.label}" in its own words`);
  }
  const own = parseCardOptions([...options, { ...leave }], 'card').slice(0, -1);
  const pick = reading['recommendedOption'];
  if (typeof pick !== 'string' || (pick !== CONFLICT_LEAVE_OPTION && !own.some((option) => option.id === pick))) {
    refuse(`card.recommendedOption must name one of your options or "${CONFLICT_LEAVE_OPTION}": every conflict card carries your pick`);
  }
  if (pick === CONFLICT_LEAVE_OPTION && !buildable) {
    refuse('card.recommendedOption can\'t be "leave": your own words say the plan can\'t be built as written, so leaving it is never your pick');
  }
  return {
    kind: 'card',
    card: {
      ...card,
      question: absent(reading['question']) ? card.question : plannerText(reading['question'], 'card.question', 300),
      context: absent(reading['context']) ? card.context.replace(/ Margo has not read (?:this|the new report) yet\.$/u, '') : plannerText(reading['context'], 'card.context', 600, true),
      options: [...own, leave],
      recommendedOption: pick,
      recommendation: plannerText(reading['recommendation'], 'card.recommendation', 300),
      conflict: { ...card.conflict, turnedOut: plannerText(reading['turnedOut'], 'card.turnedOut', 600, true), buildable },
    },
  };
}

/** A figure's references as written: a list of 1 to 6 picture keys, each
 * `key` or `key@version`. The ledger pins them against the plan's pictures
 * (`pinFigure`). Absent, null or empty: none. */
function pictureRefs(value: unknown, what: string): readonly string[] | null {
  if (absent(value)) return null;
  if (!Array.isArray(value) || value.length > PICTURES_PER_FIGURE_MAX || value.some((ref) => typeof ref !== 'string' || !PICTURE_REF.test(ref))) {
    refuse(`${what} must list 1 to ${PICTURES_PER_FIGURE_MAX} picture keys ("home", or "home@2" for one version)`);
  }
  return value as string[];
}

export interface PlanQuestionInput {
  readonly key: string;
  readonly card: PlanCard;
}

/** Strict parse of one card at the write boundary: a malformed card is a
 * loud planner bug, never something the owner is shown. */
export function parsePlanQuestion(value: unknown): PlanQuestionInput {
  const raw = record(value, 'question');
  onlyKeys(raw, ['key', 'kind', 'question', 'context', 'tag', 'options', 'recommendedOption', 'recommendation', 'keep', 'pictures', 'board'], 'question');
  const key = typeof raw['key'] === 'string' ? raw['key'] : '';
  if (!SLUG.test(key)) refuse(`question key "${key}" must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters`);
  const what = `question "${key}"`;
  const kind = raw['kind'];
  if (kind === 'conflict') refuse(`${what}: a conflict card comes only from a heist's report, which GC puts in the deck; ask with kind ${PLAN_ASKED_CARD_KINDS.join(', ')}`);
  if (kind !== 'options' && kind !== 'keep' && kind !== 'open') refuse(`${what} kind must be one of ${PLAN_ASKED_CARD_KINDS.join(', ')}`);
  const base = {
    question: plannerText(raw['question'], `${what} question`, 300),
    context: plannerText(raw['context'], `${what} context`, 600, true),
    tag: optionalPlannerText(raw['tag'], `${what} tag`, 40),
    recommendation: optionalPlannerText(raw['recommendation'], `${what} recommendation`, 300),
  };
  const pictures = pictureRefs(raw['pictures'], `${what} pictures`);
  const shown = pictures === null ? {} : { pictures };
  if (kind !== 'keep' && !absent(raw['keep'])) refuse(`${what}: only a keep card carries "keep"`);
  if (kind !== 'options' && (!absent(raw['options']) || !absent(raw['recommendedOption']))) {
    refuse(`${what}: only an options card carries "options" and "recommendedOption"`);
  }
  if (kind !== 'options' && raw['board'] !== undefined && raw['board'] !== null) {
    refuse(`${what}: only an options card carries "board"`);
  }
  if (kind === 'options') {
    const options = parseCardOptions(raw['options'], what);
    const recommendedOption = raw['recommendedOption'];
    if (typeof recommendedOption !== 'string' || !options.some((option) => option.id === recommendedOption)) {
      refuse(`${what} recommendedOption must name one of its options: every options card carries your pick, so agreeing is one tap`);
    }
    if (base.recommendation === null) refuse(`${what} recommendation must say why you pick "${recommendedOption}"`);
    let board: PlanBoardRef | undefined;
    if (raw['board'] !== undefined && raw['board'] !== null) {
      const boardRaw = record(raw['board'], `${what} board`);
      onlyKeys(boardRaw, ['releases'], `${what} board`);
      if (boardRaw['releases'] === undefined) refuse(`${what} board needs "releases": the heist keys your choice releases ([] for none)`);
      const releases = readBoardReleases(boardRaw['releases']);
      if ('no' in releases) refuse(`${what} board releases ${releases.no}`);
      board = { releases: releases.ok };
    }
    return { key, card: { kind, ...base, options, recommendedOption, keep: null, ...(board === undefined ? {} : { board }), ...shown } };
  }
  if (kind === 'keep') {
    return { key, card: { kind, ...base, options: [], recommendedOption: null, keep: plannerText(raw['keep'], `${what} keep`, 200), ...shown } };
  }
  return { key, card: { kind, ...base, options: [], recommendedOption: null, keep: null, ...shown } };
}

/** Strict parse of one batch of cards: a non-empty list with distinct keys. */
export function parsePlanQuestions(value: unknown): readonly PlanQuestionInput[] {
  if (!Array.isArray(value) || value.length === 0) refuse('questions must be a non-empty list of cards');
  if (value.length > MAX_PLAN_QUESTION_BATCH) {
    refuse(`questions holds ${value.length} cards; send at most ${MAX_PLAN_QUESTION_BATCH} in one request`);
  }
  const inputs = value.map((entry: unknown) => parsePlanQuestion(entry));
  const seen = new Set<string>();
  for (const input of inputs) {
    if (seen.has(input.key)) refuse(`question key "${input.key}" is used twice in one batch`);
    seen.add(input.key);
  }
  return inputs;
}

export interface PlanAnswerInput {
  readonly answer: PlanAnswer;
  readonly note: string | null;
  /** The card wording the owner was looking at. */
  readonly cardRevision: number;
}

/** The card wording an answer body says it saw. Read before the answer
 * itself, which only makes sense against that wording. */
export function shownCardRevision(value: unknown): number {
  const raw = record(value, 'answer body');
  onlyKeys(raw, ['answer', 'note', 'cardRevision'], 'answer body');
  const cardRevision = raw['cardRevision'];
  if (typeof cardRevision !== 'number' || !Number.isInteger(cardRevision) || cardRevision < 1) {
    refuse('cardRevision must be the whole number the card was shown with');
  }
  return cardRevision;
}

/** Strict parse of the owner's answer against the card it answers. */
export function parsePlanAnswer(card: PlanCard, value: unknown): PlanAnswerInput {
  const cardRevision = shownCardRevision(value);
  const raw = record(value, 'answer body');
  const note = optionalText(raw['note'], 'note', PLAN_NOTE_MAX_CHARS, true);
  const answer = record(raw['answer'], 'answer');
  const kind = answer['kind'];
  // A conflict card: one of its options, or the owner's own words of how
  // the plan changes; handing it back needs the planner's pick to stand.
  const allowed = card.kind === 'options' ? ['option', 'your-call'] : card.kind === 'keep' ? ['keep', 'change', 'your-call']
    : card.kind === 'conflict' ? ['option', 'change', ...(card.recommendedOption === null ? [] : ['your-call'])] : ['text', 'your-call'];
  if (typeof kind !== 'string' || !allowed.includes(kind)) {
    if (card.kind === 'conflict') {
      refuse(card.recommendedOption === null
        ? 'This conflict card takes one of its options, or your own words of how the plan should change. Margo has not picked yet, so there is no "Your call, Margo".'
        : 'This conflict card takes one of its options, "Your call, Margo", or your own words of how the plan should change.');
    }
    const name = card.kind === 'options' ? 'an options' : card.kind === 'keep' ? 'a keep' : 'an open';
    refuse(`${name} card is answered with kind ${allowed.map((option) => `"${option}"`).join(' or ')}`);
  }
  if (kind === 'option') {
    onlyKeys(answer, ['kind', 'optionId'], 'answer');
    const optionId = answer['optionId'];
    if (typeof optionId !== 'string' || !card.options.some((option) => option.id === optionId)) {
      refuse(`answer optionId must be one of: ${card.options.map((option) => option.id).join(', ')}`);
    }
    return { answer: { kind, optionId }, note, cardRevision };
  }
  if (kind === 'change' || kind === 'text') {
    onlyKeys(answer, ['kind', 'text'], 'answer');
    return { answer: { kind, text: plainText(answer['text'], 'answer text', PLAN_ANSWER_TEXT_MAX_CHARS, true) }, note, cardRevision };
  }
  onlyKeys(answer, ['kind'], 'answer');
  return { answer: { kind: kind === 'keep' ? 'keep' : 'your-call' }, note, cardRevision };
}

/** A picture or clip the owner attaches to a message, before GC stores it. */
export interface OwnerMediaInput {
  readonly bytes: Buffer;
  readonly kind: OwnerMediaKind;
  readonly mediaType: OwnerMediaType;
  readonly name: string | null;
  readonly extension: string;
}

export interface PlanMessageInput {
  readonly text: string;
  readonly questionKey: string | null;
  readonly about?: PlanMessageAbout | null;
  readonly media?: OwnerMediaInput | null;
}

function parseMessageMedia(value: unknown): OwnerMediaInput {
  const raw = record(value, 'message media');
  onlyKeys(raw, ['content_base64', 'name'], 'message media');
  const base64Value = raw['content_base64'];
  if (typeof base64Value !== 'string' || base64Value.trim() === '') refuse('message media.content_base64 must be the file, base64');
  const base64 = base64Value.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(base64) || base64.length % 4 !== 0) refuse('message media.content_base64 is not base64');
  // A file of 10 MB is about 13.4 MB of base64; refuse larger before decoding.
  if (base64.length > Math.ceil(PICTURE_FILE_MAX_BYTES / 3) * 4) {
    throw new PlanError('media_too_large', 'the file is over 10 MB; a picture or clip is at most 10 MB: shorten the clip or lower its resolution');
  }
  const bytes = Buffer.from(base64, 'base64');
  if (bytes.length > PICTURE_FILE_MAX_BYTES) {
    throw new PlanError('media_too_large', `the file is ${bytes.length.toLocaleString('en')} bytes; a picture or clip is at most 10 MB: shorten the clip or lower its resolution`);
  }
  if (bytes.length === 0) throw new PlanError('media_unsupported', 'the attachment is empty: choose a picture or a short clip');
  let mediaType: OwnerMediaType;
  try {
    mediaType = validateMediaBytes(bytes) as OwnerMediaType;
  } catch (error) {
    if (!(error instanceof MediaError)) throw error;
    if (error.status === 413) throw new PlanError('media_too_large', `the file is ${bytes.length.toLocaleString('en')} bytes; a picture or clip is at most 10 MB: shorten the clip or lower its resolution`);
    throw new PlanError('media_unsupported', error.code === 'media_invalid'
      ? `that file is not a picture GC can show: ${error.message.replaceAll('the capture', 'the picture')}`
      : 'that file is not a picture or clip GC can use: send a PNG, JPEG, GIF or WebP picture, or a WebM or MP4 clip');
  }
  const kind: OwnerMediaKind = mediaType.startsWith('video/') ? 'clip' : 'picture';
  const name = raw['name'];
  let label: string | null = null;
  if (name !== undefined && name !== null) {
    if (typeof name !== 'string') refuse('message media.name must be the file name, one line');
    const trimmed = name.trim();
    if (trimmed === '') label = null;
    else {
      if (trimmed.length > OWNER_MEDIA_NAME_MAX_CHARS) refuse(`message media.name must be at most ${OWNER_MEDIA_NAME_MAX_CHARS} characters`);
      if (hasRefusedReasonChars(trimmed) || trimmed.includes('\n')) refuse('message media.name must be one line with no control or text-direction characters');
      label = trimmed;
    }
  }
  const extension = mediaType === 'image/png' ? 'png' : mediaType === 'image/jpeg' ? 'jpg' : mediaType === 'image/gif' ? 'gif'
    : mediaType === 'image/webp' ? 'webp' : mediaType === 'video/webm' ? 'webm' : 'mp4';
  return { bytes, kind, mediaType, name: label, extension };
}

function parseAbout(value: unknown): PlanPartAbout {
  const raw = record(value, 'message about');
  onlyKeys(raw, ['kind', 'key', 'intent', 'revision'], 'message about');
  const { kind, key, intent, revision } = raw;
  if (typeof kind !== 'string' || !(PLAN_ABOUT_KINDS as readonly string[]).includes(kind)) refuse(`message about.kind must be one of ${PLAN_ABOUT_KINDS.join(', ')}`);
  if (typeof key !== 'string' || !SLUG.test(key)) refuse('message about.key must be the id of a step or the key of an assumption or a heist');
  if (typeof intent !== 'string' || !(PLAN_ABOUT_INTENTS as readonly string[]).includes(intent)) refuse(`message about.intent must be one of ${PLAN_ABOUT_INTENTS.join(', ')}`);
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) refuse('message about.revision must be the Blueprint revision that was shown');
  return { kind: kind as PlanPartAbout['kind'], key, intent: intent as PlanPartAbout['intent'], revision };
}

/** The Research start route's body: `{question, about}`. Whether `about`
 * names something in the latest Blueprint is the ledger's check. */
export interface PlanResearchStartInput {
  readonly question: string;
  readonly about: ResearchAbout;
}

export function parseResearchStart(value: unknown): PlanResearchStartInput {
  const raw = record(value, 'research');
  onlyKeys(raw, ['question', 'about'], 'research');
  const question = plainText(raw['question'], 'research question', RESEARCH_QUESTION_MAX_CHARS);
  const wrong = researchQuestionProblem(question);
  if (wrong !== null) refuse(`research ${wrong}`);
  const aboutRaw = record(raw['about'], 'research about');
  const kind = aboutRaw['kind'];
  if (kind === 'card') {
    onlyKeys(aboutRaw, ['kind', 'key', 'question'], 'research about');
    const key = aboutRaw['key'];
    if (typeof key !== 'string' || !SLUG.test(key)) refuse('research about.key must be the key of one of the plan\'s questions');
    const cardQuestion = plainText(aboutRaw['question'], 'research about.question', 1_000);
    return { question, about: { kind: 'card', key, question: cardQuestion } };
  }
  if (kind === 'part') {
    onlyKeys(aboutRaw, ['kind', 'part', 'key', 'quote', 'occurrence', 'revision'], 'research about');
    const part = oneOf(aboutRaw, 'part', PLAN_NOTE_PARTS, 'research about');
    const key = aboutRaw['key'];
    if (typeof key !== 'string' || key === '') refuse('research about.key must name the part');
    const revision = aboutRaw['revision'];
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) refuse('research about.revision must be the Blueprint revision that was shown');
    const quote = aboutRaw['quote'];
    if (quote === undefined || quote === null) {
      if (aboutRaw['occurrence'] !== undefined && aboutRaw['occurrence'] !== null) refuse('research about.occurrence goes with quoted words');
      return { question, about: { kind: 'part', part, key, quote: null, occurrence: null, revision } };
    }
    if (typeof quote !== 'string' || quote.trim() === '' || quote !== quote.trim() || quote.length > BLUEPRINT_QUOTE_MAX_CHARS) {
      refuse(`research about.quote must be words of one line, at most ${BLUEPRINT_QUOTE_MAX_CHARS} characters, with no space before or after them`);
    }
    const occurrence = aboutRaw['occurrence'] ?? 1;
    if (typeof occurrence !== 'number' || !Number.isInteger(occurrence) || occurrence < 1) refuse('research about.occurrence must say which time the words show, from 1');
    return { question, about: { kind: 'part', part, key, quote, occurrence, revision } };
  }
  refuse('research about.kind must be "card" or "part"');
}

function oneOf<T extends string>(raw: Record<string, unknown>, name: string, allowed: readonly T[], what: string): T {
  const value = raw[name];
  if (typeof value !== 'string' || !(allowed as readonly string[]).includes(value)) {
    refuse(`${what}.${name} must be one of ${allowed.join(', ')}`);
  }
  return value as T;
}

/** An owner message at the boundary: `{text, questionKey?, about?}`. A
 * message is about one card or one part of the Blueprint, not both. Whether
 * `about` names something in its revision is the ledger's check. */
export function parsePlanMessage(value: unknown): PlanMessageInput & { readonly about: PlanPartAbout | null; readonly media: OwnerMediaInput | null } {
  const raw = record(value, 'message');
  onlyKeys(raw, ['text', 'questionKey', 'about', 'media'], 'message');
  const media = raw['media'] === undefined || raw['media'] === null ? null : parseMessageMedia(raw['media']);
  // A picture or clip alone is a message: text may be left out (or be an
  // empty or blank string) with media; anything else that is not a string
  // is refused, `[]` included.
  const rawText = raw['text'];
  const noText = rawText === undefined || rawText === null || (typeof rawText === 'string' && rawText.trim() === '');
  const text = noText && media !== null ? '' : plainText(rawText, 'message text', PLAN_MESSAGE_MAX_CHARS, true);
  const questionKey = raw['questionKey'];
  const about = raw['about'] === undefined || raw['about'] === null ? null : parseAbout(raw['about']);
  if (questionKey === undefined || questionKey === null) return { text, questionKey: null, about, media };
  if (typeof questionKey !== 'string' || !SLUG.test(questionKey)) refuse('message questionKey must be the key of one of the plan\'s questions');
  if (about !== null) refuse('a message is about one card (questionKey) or one part of the Blueprint (about), not both');
  return { text, questionKey, about: null, media };
}

/** A text's words, for comparing what was quoted with what was said: Unicode
 * compatibility form (so composed and decomposed letters agree), lower case,
 * curly single quotes read as `'`, emoji variation selectors dropped. A word
 * starts with a letter or digit and goes on through letters, digits and
 * combining marks (so a word written with vowel signs or a virama stays
 * whole, and a mark on its own, such as the one in "❤️", is no word), with
 * an apostrophe kept only between them ("don't"). Punctuation, symbols,
 * emoji, line breaks and wrapping quotation marks are not words. Text written
 * without spaces is one word up to the next space, punctuation or symbol. */
function wordsOf(text: string): readonly string[] {
  return text.normalize('NFKC').toLowerCase().replace(/[‘’]/gu, '\'').replace(/[\uFE00-\uFE0F]/gu, '')
    .match(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*(?:'[\p{L}\p{N}][\p{L}\p{M}\p{N}]*)*/gu) ?? [];
}

/** Whether `said` contains every word of `quote`, whole and in order, one
 * after the other. A quote with no words quotes nothing. */
export function quotesWords(quote: string, said: string): boolean {
  const run = wordsOf(quote);
  if (run.length === 0) return false;
  const words = wordsOf(said);
  for (let start = 0; start + run.length <= words.length; start += 1) {
    if (run.every((word, offset) => words[start + offset] === word)) return true;
  }
  return false;
}

/** A Blueprint write at the boundary: `{document}`, the document itself
 * still unread (it is parsed against the plan, src/plans/blueprint-doc.ts).
 * Phase 1's `{body}` of Markdown is refused with where the shape is. */
export function blueprintWriteDocument(value: unknown): unknown {
  const raw = record(value, 'blueprint');
  if ('body' in raw) {
    refuse('a Blueprint is written as a document now, {"document": {...}}, not as Markdown in "body": roles/margo.md ("The Blueprint\'s shape") shows every field');
  }
  onlyKeys(raw, ['document'], 'blueprint');
  if (raw['document'] === undefined) refuse('blueprint document is missing: send {"document": {...}} as roles/margo.md shows');
  return raw['document'];
}

/** The keep route's body: `{revision}`, the Blueprint revision that was shown. */
export function parseKeepBody(value: unknown): number {
  const raw = record(value, 'keep');
  onlyKeys(raw, ['revision'], 'keep');
  const revision = raw['revision'];
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) refuse('revision must be the Blueprint revision that was shown');
  return revision;
}

/** The star route's body: `{starred}`. */
export function parseStarBody(value: unknown): boolean {
  const raw = record(value, 'star');
  onlyKeys(raw, ['starred'], 'star');
  if (typeof raw['starred'] !== 'boolean') refuse('starred must be true or false');
  return raw['starred'];
}

/** A note the owner adds, at the boundary. Whether `on` names words of that
 * version is the ledger's check. */
export type PlanNoteInput = { readonly text: string; readonly on: PlanNoteAddOn };

/** A part's key as a note names it: a section key, a requirement id, or an
 * assumption's or idea's key. Which one it must be is the ledger's check. */
const NOTE_PART_KEY = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
/** Ten thousand times is more than any part holds words. */
const NOTE_MAX_OCCURRENCE = 10_000;

/** A picture spot as the owner's route sends it: fractions of the picture's
 * own frame; the ledger gives it its number for that picture version. */
export interface PlanPictureSpotInput {
  readonly x: number;
  readonly y: number;
}

export interface PlanNoteAddOn {
  readonly part: PlanNotePart;
  readonly key: string;
  readonly quote: string | null;
  readonly occurrence: number | null;
  readonly revision: number;
  readonly picture?: { readonly version: number; readonly reaction: PlanPictureReaction; readonly spot: PlanPictureSpotInput | null };
}

/** The add route's body: `{text, on: {part, key, quote?, occurrence?,
 * revision, picture?}}`. Words (`quote`, with the `occurrence` that says
 * which time they show) or none, for a note on the part as a whole; a
 * picture note names its version, reaction and (for `change`) the pin. */
export function parseNoteAdd(value: unknown): { readonly text: string; readonly on: PlanNoteAddOn } {
  const raw = record(value, 'note');
  onlyKeys(raw, ['text', 'on'], 'note');
  const on = record(raw['on'], 'note on');
  const part = on['part'];
  if (typeof part !== 'string' || !(PLAN_NOTE_PARTS as readonly string[]).includes(part)) refuse(`note on.part must be one of ${PLAN_NOTE_PARTS.join(', ')}`);
  if (part === 'picture') {
    onlyKeys(on, ['part', 'key', 'quote', 'occurrence', 'revision', 'picture'], 'note on');
    const key = on['key'];
    if (typeof key !== 'string' || !NOTE_PART_KEY.test(key)) refuse('note on.key must name the picture by its slug');
    const revision = on['revision'];
    if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) refuse('note on.revision must be the Blueprint version that was shown');
    if (on['quote'] !== undefined && on['quote'] !== null) refuse('a note on a picture quotes no words');
    if (on['occurrence'] !== undefined && on['occurrence'] !== null) refuse('a note on a picture has no occurrence');
    const p = record(on['picture'], 'note on.picture');
    onlyKeys(p, ['version', 'reaction', 'spot'], 'note on.picture');
    const version = p['version'];
    if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) refuse('note on.picture.version must be the picture version the owner saw');
    const reaction = p['reaction'];
    if (typeof reaction !== 'string' || !['like', 'not', 'change'].includes(reaction)) refuse('note on.picture.reaction must be like, not or change');
    const rawSpot = p['spot'];
    let spot: PlanPictureSpotInput | null = null;
    if (rawSpot !== undefined && rawSpot !== null) {
      const spotRaw = record(rawSpot, 'note on.picture.spot');
      onlyKeys(spotRaw, ['x', 'y'], 'note on.picture.spot');
      const x = spotRaw['x'];
      const y = spotRaw['y'];
      if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > 1 || typeof y !== 'number' || !Number.isFinite(y) || y < 0 || y > 1) {
        refuse('note on.picture.spot.x and y must be fractions of the picture from 0 to 1');
      }
      spot = { x, y };
    }
    if ((reaction === 'change') !== (spot !== null)) refuse('a change note pins a spot on the picture (x and y); like and not take none');
    const text = plainText(raw['text'], 'note text', PLAN_NOTE_TEXT_MAX_CHARS, true);
    if (reaction !== 'change' && text !== PLAN_PICTURE_REACTION_TEXT[reaction as 'like' | 'not']) {
      refuse(`a "${reaction}" reaction's text is "${PLAN_PICTURE_REACTION_TEXT[reaction as 'like' | 'not']}"`);
    }
    return {
      text,
      on: { part: 'picture', key, quote: null, occurrence: null, revision, picture: { version, reaction: reaction as PlanPictureReaction, spot } },
    };
  }
  const text = plainText(raw['text'], 'note text', PLAN_NOTE_TEXT_MAX_CHARS, true);
  onlyKeys(on, ['part', 'key', 'quote', 'occurrence', 'revision'], 'note on');
  const { key, revision } = on;
  if (typeof key !== 'string' || !NOTE_PART_KEY.test(key)) refuse('note on.key must name the part: a section key, a requirement id, or the key of an assumption or an idea');
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 1) refuse('note on.revision must be the Blueprint version that was shown');
  const at = { part: part as PlanNotePart, key, revision };
  if (on['quote'] === undefined || on['quote'] === null) {
    if (on['occurrence'] !== undefined && on['occurrence'] !== null) refuse('note on.occurrence says which time the words show, and this note quotes no words');
    return { text, on: { ...at, quote: null, occurrence: null } };
  }
  const quote = plainText(on['quote'], 'note on.quote', BLUEPRINT_QUOTE_MAX_CHARS);
  if (quote !== on['quote']) refuse('note on.quote must be the words as they show, with no space or line break before or after them');
  const occurrence = on['occurrence'];
  if (typeof occurrence !== 'number' || !Number.isInteger(occurrence) || occurrence < 1 || occurrence > NOTE_MAX_OCCURRENCE) {
    refuse('note on.occurrence must say which time the words show in the part, from 1');
  }
  return { text, on: { ...at, quote, occurrence } };
}

/** The change route's body: `{text}`, the note's new words. */
export function parseNoteChange(value: unknown): string {
  const raw = record(value, 'note');
  onlyKeys(raw, ['text'], 'note');
  return plainText(raw['text'], 'note text', PLAN_NOTE_TEXT_MAX_CHARS, true);
}

/** The send route's body: `{text?}`, what the owner says with the notes. */
export function parseNoteSend(value: unknown): string | null {
  const raw = record(value, 'send');
  onlyKeys(raw, ['text'], 'send');
  return optionalText(raw['text'], 'send text', PLAN_MESSAGE_MAX_CHARS, true);
}

/** A body that must carry nothing: withdraw and reopen. */
export function parseNoteEmpty(value: unknown, what: string): void {
  onlyKeys(record(value, what), [], what);
}

/** How the planner closes a note, at the boundary. Whether its key names
 * something of the plan, and whether a version changed the part, is the
 * ledger's check. */
export interface PlanNoteClosingInput {
  readonly how: PlanNoteClosingKind;
  readonly key: string | null;
  readonly reply: string;
}

/** The resolve route's body: `{how, key?, reply}`. A card, an assumption
 * and an idea name their key; a version and a reply name none. */
export function parseNoteResolve(value: unknown): PlanNoteClosingInput {
  const raw = record(value, 'resolve');
  onlyKeys(raw, ['how', 'key', 'reply'], 'resolve');
  const how = raw['how'];
  if (typeof how !== 'string' || !(PLAN_NOTE_CLOSINGS as readonly string[]).includes(how)) refuse(`resolve how must be one of ${PLAN_NOTE_CLOSINGS.join(', ')}`);
  // Her line, read by the owner beside the note: checked as her other words are.
  const reply = plannerText(raw['reply'], 'resolve reply', PLAN_NOTE_REPLY_MAX_CHARS);
  const named = how === 'card' || how === 'assumption' || how === 'idea';
  const key = raw['key'];
  if (!named) {
    if (key !== undefined && key !== null) refuse(`resolve key names a card, an assumption or an idea; "${how}" takes none`);
    return { how: how as PlanNoteClosingKind, key: null, reply };
  }
  if (typeof key !== 'string' || !SLUG.test(key)) refuse(`resolve key must be the key of the ${how} that closes the note`);
  return { how: how as PlanNoteClosingKind, key, reply };
}

/** Whether `id` reads as a note id; an id that does not is not found. */
/** A picture or clip Margo posts from a file: `{title, description,
 * content_base64}`. The bytes are checked by their magic number, not here. */
export interface PictureFileInput {
  readonly title: string;
  readonly description: string;
  readonly contentBase64: string;
}

export function parsePictureFileBody(value: unknown): PictureFileInput {
  const raw = record(value, 'the body');
  onlyKeys(raw, ['title', 'description', 'content_base64'], 'the body');
  const content = raw['content_base64'];
  if (typeof content !== 'string' || content.trim() === '') refuse('content_base64 must be the file, base64');
  return {
    title: plannerText(raw['title'], 'title', PICTURE_TITLE_MAX_CHARS),
    description: plannerText(raw['description'], 'description', PICTURE_DESCRIPTION_MAX_CHARS),
    contentBase64: content,
  };
}

/** What Margo's reply shows: `{pictures: [...]}`, checked here for shape. */
export function parseShowBody(value: unknown): unknown {
  const raw = record(value, 'the body');
  onlyKeys(raw, ['pictures'], 'the body');
  return raw['pictures'];
}

export function isPlanNoteId(id: string): boolean {
  return PLAN_NOTE_ID.test(id);
}

function text(value: unknown, column: string): string {
  if (typeof value !== 'string') throw new Error(`plan row column ${column} is not text`);
  return value;
}

function nullableText(value: unknown, column: string): string | null {
  return value === null || value === undefined ? null : text(value, column);
}

function planFromRow(row: Row): PlanRecord {
  const status = row['status'];
  if (!PLAN_STATUSES.includes(status as PlanStatus)) throw new Error(`plans row has unknown status "${String(status)}"`);
  return {
    id: text(row['id'], 'plans.id'),
    name: text(row['name'], 'plans.name'),
    repo: nullableText(row['repo'], 'plans.repo'),
    status: status as PlanStatus,
    blueprintRevision: Number(row['blueprint_revision']),
    createdAt: text(row['created_at'], 'plans.created_at'),
    updatedAt: text(row['updated_at'], 'plans.updated_at'),
    ...(Number(row['game']) === 1 ? { game: true as const } : {}),
  };
}

function questionFromRow(row: Row): PlanQuestion {
  const status = row['status'];
  if (!PLAN_QUESTION_STATUSES.includes(status as PlanQuestionStatus)) {
    throw new Error(`plan_questions row has unknown status "${String(status)}"`);
  }
  const answer = nullableText(row['answer'], 'plan_questions.answer');
  return {
    planId: text(row['plan_id'], 'plan_questions.plan_id'),
    key: text(row['key'], 'plan_questions.key'),
    seq: Number(row['seq']),
    status: status as PlanQuestionStatus,
    cardRevision: Number(row['card_revision']),
    card: JSON.parse(text(row['card'], 'plan_questions.card')) as PlanCard,
    answer: answer === null ? null : (JSON.parse(answer) as PlanAnswer),
    note: nullableText(row['note'], 'plan_questions.note'),
    answeredBy: answer === null ? null : row['answered_by'] === 'planner' ? 'planner' : 'owner',
    askedAt: text(row['asked_at'], 'plan_questions.asked_at'),
    answeredAt: nullableText(row['answered_at'], 'plan_questions.answered_at'),
    parkedAt: nullableText(row['parked_at'], 'plan_questions.parked_at'),
  };
}

export function selectPlan(db: DatabaseSync, id: string): PlanRecord | null {
  const row = db.prepare('SELECT * FROM plans WHERE id = ?').get(id) as Row | undefined;
  return row === undefined ? null : planFromRow(row);
}

function shapeFromRow(value: unknown): BlueprintShape | null {
  if (value === null || value === undefined) return null;
  if (!(BLUEPRINT_SHAPES as readonly unknown[]).includes(value)) throw new Error(`plan_blueprints row has unknown shape "${String(value)}"`);
  return value as BlueprintShape;
}

/** Every plan (`all`), or only those still in planning (`in-planning`, the
 * board's read: archived plans are left out in SQL), newest change first.
 * The shape is read only from a document revision: phase 1's Markdown is
 * not JSON. */
/** The label a conflict card carries, or one read from its part and question
 * for a card written before labels were stored. */
function conflictLabelOf(card: unknown, part: string): string {
  const raw = record(card, 'plan_questions.card');
  const conflict = raw['conflict'];
  if (typeof conflict === 'object' && conflict !== null) {
    const label = (conflict as Record<string, unknown>)['label'];
    if (typeof label === 'string' && label.trim() !== '') return label;
  }
  const question = raw['question'];
  if (typeof question === 'string' && question.startsWith('The plan and the work disagree about ')) return question.slice('The plan and the work disagree about '.length);
  return part.startsWith('requirement-') ? part.slice('requirement-'.length) : part;
}

export function selectPlanSummaries(db: DatabaseSync, scope: 'all' | 'in-planning'): readonly PlanSummary[] {
  const where = scope === 'in-planning' ? "WHERE p.status <> 'archived'" : '';
  const rows = db.prepare(`
    SELECT p.*,
      CASE WHEN p.status = 'archived' THEN 0 ELSE
        (SELECT COUNT(*) FROM plan_questions q WHERE q.plan_id = p.id AND q.status = 'open' AND COALESCE(json_extract(q.card, '$.kind'), '') <> 'conflict') END AS open_questions,
      CASE WHEN p.status = 'archived' THEN NULL ELSE
        (SELECT MIN(q.asked_at) FROM plan_questions q WHERE q.plan_id = p.id AND q.status = 'open' AND COALESCE(json_extract(q.card, '$.kind'), '') <> 'conflict') END AS oldest_waiting_at,
      (SELECT CASE WHEN b.format = 2 THEN json_extract(b.body, '$.shape') END
        FROM plan_blueprints b WHERE b.plan_id = p.id AND b.revision = p.blueprint_revision) AS shape
    FROM plans p ${where} ORDER BY p.updated_at DESC, p.id`).all() as Row[];
  // One batched read of every open conflict card, keyed by plan: one
  // statement for the whole pass, never one per plan (ledger-shared-reads).
  // The same one batched read covers open conflict cards and open decision
  // boards (#745): one statement for the whole pass, never one per plan, and
  // no extra query for software plans (they have neither kind open).
  const conflictRows = db.prepare(
    `SELECT q.plan_id, q.key, q.card, q.asked_at FROM plan_questions q JOIN plans p ON p.id = q.plan_id
      ${scope === 'in-planning' ? "WHERE p.status <> 'archived' AND" : 'WHERE'} q.status = 'open'
      AND (json_extract(q.card, '$.kind') = 'conflict' OR json_type(q.card, '$.board') = 'object')
      ORDER BY q.seq`,
  ).all() as Row[];
  const conflictsByPlan = new Map<string, PlanConflictSummary[]>();
  const boardsByPlan = new Map<string, PlanBoardSummary>();
  for (const conflict of conflictRows) {
    const raw = JSON.parse(text(conflict['card'], 'plan_questions.card')) as unknown;
    const card = record(raw, 'plan_questions.card');
    const planId = text(conflict['plan_id'], 'plan_questions.plan_id');
    const key = text(conflict['key'], 'plan_questions.key');
    const askedAt = text(conflict['asked_at'], 'plan_questions.asked_at');
    if (card['kind'] === 'conflict') {
      const facts = card['conflict'];
      const part = typeof facts === 'object' && facts !== null && typeof (facts as Record<string, unknown>)['part'] === 'string'
        ? (facts as Record<string, unknown>)['part'] as string : '';
      const list = conflictsByPlan.get(planId) ?? [];
      list.push({ key, part, label: conflictLabelOf(raw, part), askedAt });
      conflictsByPlan.set(planId, list);
      continue;
    }
    if (boardsByPlan.has(planId)) continue;
    const summary = boardSummaryOf({ key, status: 'open', askedAt, card: card as never });
    if (summary !== null) boardsByPlan.set(planId, summary);
  }
  return rows.map((row) => {
    const base = planFromRow(row);
    const conflicts: PlanConflictSummary[] = base.status === 'archived' ? [] : conflictsByPlan.get(base.id) ?? [];
    const board = base.status === 'archived' ? undefined : boardsByPlan.get(base.id);
    return {
      ...base,
      openQuestions: Number(row['open_questions']),
      oldestWaitingAt: nullableText(row['oldest_waiting_at'], 'plan_questions.asked_at'),
      ...(conflicts.length === 0 ? {} : { conflicts }),
      ...(board === undefined ? {} : { boards: [board] }),
      shape: shapeFromRow(row['shape']),
    };
  });
}

export function insertPlan(db: DatabaseSync, plan: PlanRecord): void {
  db.prepare(`INSERT INTO plans (id, name, repo, status, blueprint_revision, created_at, updated_at, game)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(plan.id, plan.name, plan.repo, plan.status, plan.blueprintRevision, plan.createdAt, plan.updatedAt, plan.game === true ? 1 : 0);
}

export function touchPlan(db: DatabaseSync, id: string, now: string): void {
  db.prepare('UPDATE plans SET updated_at = ? WHERE id = ?').run(now, id);
}

export function updatePlanStatus(db: DatabaseSync, id: string, status: PlanStatus, now: string): void {
  db.prepare('UPDATE plans SET status = ?, updated_at = ? WHERE id = ?').run(status, now, id);
}

/** A revision's format, refusing one this build does not know: an older
 * build must not misread a newer document. */
function blueprintFormat(value: unknown): 1 | 2 {
  const format = Number(value);
  if (format !== BLUEPRINT_FORMAT_MARKDOWN && format !== BLUEPRINT_FORMAT_DOCUMENT) {
    throw new Error(`plan_blueprints row has unknown format "${String(value)}"`);
  }
  return format;
}

function blueprintFromRow(row: Row): PlanBlueprint {
  const base = {
    planId: text(row['plan_id'], 'plan_blueprints.plan_id'),
    revision: Number(row['revision']),
    createdAt: text(row['created_at'], 'plan_blueprints.created_at'),
  };
  const body = text(row['body'], 'plan_blueprints.body');
  return blueprintFormat(row['format']) === BLUEPRINT_FORMAT_MARKDOWN
    ? { ...base, format: 1, body }
    : { ...base, format: 2, document: storedDocument(jsonObject(body, 'plan_blueprints.body')) };
}

/** A stored document as GC reads it. A revision written before the build
 * plan existed (#693 phase 3) has no `build`: it had none, so it reads as
 * null, as the parser stores a document sent without one. */
function storedDocument(stored: Record<string, unknown>): BlueprintDocument {
  return ('build' in stored ? stored : { ...stored, build: null }) as unknown as BlueprintDocument;
}

export function selectBlueprint(db: DatabaseSync, planId: string, revision: number): PlanBlueprint | null {
  const row = db.prepare('SELECT * FROM plan_blueprints WHERE plan_id = ? AND revision = ?').get(planId, revision) as Row | undefined;
  return row === undefined ? null : blueprintFromRow(row);
}

/** Every revision of a plan's Blueprint, oldest first, without content. */
export function selectBlueprintRevisions(db: DatabaseSync, planId: string): readonly BlueprintRevisionInfo[] {
  return (db.prepare('SELECT revision, created_at, format FROM plan_blueprints WHERE plan_id = ? ORDER BY revision').all(planId) as Row[])
    .map((row) => ({ revision: Number(row['revision']), createdAt: text(row['created_at'], 'plan_blueprints.created_at'), format: blueprintFormat(row['format']) }));
}

/** A new revision is always a document; Markdown revisions are phase 1's. */
export function insertBlueprint(db: DatabaseSync, planId: string, revision: number, document: BlueprintDocument, knew: BlueprintKnowledge, now: string): void {
  db.prepare('INSERT INTO plan_blueprints (plan_id, revision, created_at, format, body, knew) VALUES (?, ?, ?, ?, ?, ?)')
    .run(planId, revision, now, BLUEPRINT_FORMAT_DOCUMENT, JSON.stringify(document), JSON.stringify(knew));
  db.prepare('UPDATE plans SET blueprint_revision = ?, updated_at = ? WHERE id = ?').run(revision, now, planId);
}

/** A JSON column GC wrote, read back as an object; anything else is a
 * ledger fault, named. */
function jsonObject(value: unknown, column: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text(value, column));
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error(`${column} is not a JSON object`);
  return parsed as Record<string, unknown>;
}

/** What a revision's writer knew; null for phase 1's Markdown revisions,
 * which recorded nothing. */
export function selectBlueprintKnowledge(db: DatabaseSync, planId: string, revision: number): BlueprintKnowledge | null {
  const row = db.prepare('SELECT knew FROM plan_blueprints WHERE plan_id = ? AND revision = ?').get(planId, revision) as Row | undefined;
  if (row === undefined || row['knew'] === null || row['knew'] === undefined) return null;
  return jsonObject(row['knew'], 'plan_blueprints.knew') as unknown as BlueprintKnowledge;
}

export function updateBlueprintKnowledge(db: DatabaseSync, planId: string, revision: number, knew: BlueprintKnowledge): void {
  db.prepare('UPDATE plan_blueprints SET knew = ? WHERE plan_id = ? AND revision = ?').run(JSON.stringify(knew), planId, revision);
}

/** The durable per-answer wake claim's consumed marker: one event per
 * claimed identity (plan id, card key, answered_at), written when the
 * planner wakes for it so a replay, retry or restart never wakes twice. */
/** The owner agreed a version on the Plan page, and GC wrote the next one
 * agreed (#808): `{planId, revision, from, by: "owner", surface}`. */
export const PLAN_BLUEPRINT_AGREED = 'plan.blueprint.agreed';

export const PLAN_ANSWER_WAKE_CLAIMED_EVENT = 'plan.answer-wake.claimed';

export interface PlanAnswerWakeClaim {
  readonly planId: string;
  readonly key: string;
  readonly answeredAt: string;
}

/** The owner-answer wake claims of one plan that no wake has claimed yet:
 * `plan.question.answered` events carrying a `wakeClaim` (written for an
 * owner's answer that may wake her; absent on answers from before this
 * rule, on her own settles and on a conflict's "Leave the plan as it is"),
 * minus identities a `plan.answer-wake.claimed` event already consumed. */
export function selectPendingPlanAnswerWakeClaims(db: DatabaseSync, planId: string): readonly PlanAnswerWakeClaim[] {
  const rows = db.prepare(
    "SELECT kind, payload FROM events WHERE kind IN ('plan.question.answered', ?) AND json_extract(payload, '$.planId') = ? ORDER BY seq",
  ).all(PLAN_ANSWER_WAKE_CLAIMED_EVENT, planId) as Row[];
  const pending = new Map<string, PlanAnswerWakeClaim>();
  const idOf = (key: string, answeredAt: string): string => `${key}\u0000${answeredAt}`;
  for (const row of rows) {
    let payload: unknown;
    try {
      payload = JSON.parse(text(row['payload'], 'events.payload'));
    } catch {
      continue;
    }
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue;
    const record = payload as Record<string, unknown>;
    if (row['kind'] === 'plan.question.answered') {
      const raw = record['wakeClaim'];
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) continue;
      const claim = raw as Record<string, unknown>;
      const claimPlan = claim['planId'];
      const key = claim['key'];
      const answeredAt = claim['answeredAt'];
      if (claimPlan !== planId || typeof key !== 'string' || typeof answeredAt !== 'string') continue;
      pending.set(idOf(key, answeredAt), { planId, key, answeredAt });
    } else {
      const key = record['key'];
      const answeredAt = record['answeredAt'];
      if (typeof key === 'string' && typeof answeredAt === 'string') pending.delete(idOf(key, answeredAt));
    }
  }
  return [...pending.values()];
}

/** Planning plans with an owner-answer wake claim no wake has claimed yet. */
export function selectPlansWithPendingPlanAnswerWakes(db: DatabaseSync): readonly string[] {
  const rows = db.prepare(
    `SELECT DISTINCT p.id AS id FROM plans p
     JOIN events e ON json_extract(e.payload, '$.planId') = p.id
     WHERE p.status = 'planning' AND e.kind = 'plan.question.answered'
       AND json_type(e.payload, '$.wakeClaim') = 'object'`,
  ).all() as Row[];
  return rows.map((row) => text(row['id'], 'plans.id')).filter((id) => selectPendingPlanAnswerWakeClaims(db, id).length > 0);
}

/** Every owner answer of one plan that carries a wake claim, spent or not,
 * by its identity (card key and `answeredAt`, joined by a NUL): what tells
 * an answer that may wake her from one recorded before wake claims existed. */
export function selectPlanAnswerWakeIdentities(db: DatabaseSync, planId: string): ReadonlySet<string> {
  const rows = db.prepare(
    "SELECT json_extract(payload, '$.wakeClaim.key') AS key, json_extract(payload, '$.wakeClaim.answeredAt') AS answered_at FROM events WHERE kind = 'plan.question.answered' AND json_extract(payload, '$.planId') = ? AND json_type(payload, '$.wakeClaim') = 'object'",
  ).all(planId) as Row[];
  const ids = new Set<string>();
  for (const row of rows) {
    if (typeof row['key'] === 'string' && typeof row['answered_at'] === 'string') ids.add(`${row['key']}\u0000${row['answered_at']}`);
  }
  return ids;
}

/** Planning plans whose newest planner turn still says it runs: outside a
 * turn that is a turn GC's stop cut off (a turn that ends, well or not,
 * says it no longer runs). */
export function selectPlansWithRunningPlannerRead(db: DatabaseSync): readonly string[] {
  const rows = db.prepare(
    "SELECT id FROM plans WHERE status = 'planning' AND json_extract(planner_read, '$.running') = 1",
  ).all() as Row[];
  return rows.map((row) => text(row['id'], 'plans.id'));
}

/** The read of the plan's newest planner turn (`read`), and of the newest
 * one that ended well (`dealt`); null before there was one. */
export function selectPlannerReads(db: DatabaseSync, planId: string): { readonly read: PlannerTurnRead | null; readonly dealt: PlannerRead | null } {
  const row = db.prepare('SELECT planner_read, planner_dealt FROM plans WHERE id = ?').get(planId) as Row | undefined;
  if (row === undefined) throw new Error(`plans row "${planId}" is gone`);
  const read = (value: unknown, column: string): Record<string, unknown> | null =>
    value === null || value === undefined ? null : jsonObject(value, column);
  const turnRead = read(row['planner_read'], 'plans.planner_read');
  if (turnRead !== null && typeof turnRead['running'] !== 'boolean') throw new Error(`plans.planner_read of "${planId}" does not say whether its turn runs`);
  return {
    read: turnRead as unknown as PlannerTurnRead | null,
    dealt: read(row['planner_dealt'], 'plans.planner_dealt') as unknown as PlannerRead | null,
  };
}

export function updatePlannerRead(db: DatabaseSync, planId: string, read: PlannerTurnRead): void {
  db.prepare('UPDATE plans SET planner_read = ? WHERE id = ?').run(JSON.stringify(read), planId);
}

/** The running turn ended well: what it read is what she has dealt with. */
export function updatePlannerDealt(db: DatabaseSync, planId: string): void {
  db.prepare(`UPDATE plans SET planner_dealt = json_remove(planner_read, '$.running'), planner_read = json_set(planner_read, '$.running', json('false'))
    WHERE id = ? AND json_extract(planner_read, '$.running') = 1`).run(planId);
}

/** The running turn ended without a reply: it dealt with nothing. */
export function endPlannerRead(db: DatabaseSync, planId: string): void {
  db.prepare(`UPDATE plans SET planner_read = json_set(planner_read, '$.running', json('false'))
    WHERE id = ? AND json_extract(planner_read, '$.running') = 1`).run(planId);
}

/** When the owner wrote the newest message a planner turn delivered (null
 * before one did): phase 1 listed the cards answered after it. */
export function selectNewestDeliveredOwnerMessageAt(db: DatabaseSync, planId: string): string | null {
  const row = db.prepare(`SELECT created_at FROM plan_messages WHERE plan_id = ? AND author = 'owner' AND delivered_at IS NOT NULL ORDER BY id DESC LIMIT 1`)
    .get(planId) as Row | undefined;
  return row === undefined ? null : text(row['created_at'], 'plan_messages.created_at');
}

/** Every answered card's answer and note, by key. */
export function knownAnswers(questions: readonly PlanQuestion[]): Readonly<Record<string, KnownAnswer>> {
  return Object.fromEntries(questions
    .filter((question) => question.status === 'answered' && question.answer !== null)
    .map((question) => [question.key, { answer: question.answer!, note: question.note }]));
}

/** True when `known` is this card's answer and note as they are now. */
export function sameKnownAnswer(known: KnownAnswer | undefined, question: PlanQuestion): boolean {
  return known !== undefined && question.answer !== null &&
    JSON.stringify(known.answer) === JSON.stringify(question.answer) && known.note === question.note;
}

function markFromRow(row: Row): PlanMark {
  const kind = row['kind'];
  if (!PLAN_MARK_KINDS.includes(kind as PlanMarkKind)) throw new Error(`plan_marks row has unknown kind "${String(kind)}"`);
  return {
    kind: kind as PlanMarkKind,
    key: text(row['key'], 'plan_marks.key'),
    text: text(row['text'], 'plan_marks.text'),
    markedAt: text(row['marked_at'], 'plan_marks.marked_at'),
  };
}

/** A plan's marks, oldest first. */
export function selectMarks(db: DatabaseSync, planId: string): readonly PlanMark[] {
  return (db.prepare('SELECT * FROM plan_marks WHERE plan_id = ? ORDER BY marked_at, kind, key').all(planId) as Row[]).map(markFromRow);
}

export function selectMark(db: DatabaseSync, planId: string, kind: PlanMarkKind, key: string): PlanMark | null {
  const row = db.prepare('SELECT * FROM plan_marks WHERE plan_id = ? AND kind = ? AND key = ?').get(planId, kind, key) as Row | undefined;
  return row === undefined ? null : markFromRow(row);
}

export function upsertMark(db: DatabaseSync, planId: string, mark: PlanMark): void {
  db.prepare(`INSERT INTO plan_marks (plan_id, kind, key, text, marked_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (plan_id, kind, key) DO UPDATE SET text = excluded.text, marked_at = excluded.marked_at`)
    .run(planId, mark.kind, mark.key, mark.text, mark.markedAt);
}

export function deleteMark(db: DatabaseSync, planId: string, kind: PlanMarkKind, key: string): void {
  db.prepare('DELETE FROM plan_marks WHERE plan_id = ? AND kind = ? AND key = ?').run(planId, kind, key);
}

export function selectQuestion(db: DatabaseSync, planId: string, key: string): PlanQuestion | null {
  const row = db.prepare('SELECT * FROM plan_questions WHERE plan_id = ? AND key = ?').get(planId, key) as Row | undefined;
  return row === undefined ? null : questionFromRow(row);
}

export function selectQuestions(db: DatabaseSync, planId: string): readonly PlanQuestion[] {
  return (db.prepare('SELECT * FROM plan_questions WHERE plan_id = ? ORDER BY seq').all(planId) as Row[]).map(questionFromRow);
}

/** The deck's unanswered cards, against its eight: conflict cards are
 * counted apart (`countOpenConflictCards`), so a conflict never waits
 * behind parked questions and never fills the planner's deck. */
export function countOpenQuestions(db: DatabaseSync, planId: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM plan_questions WHERE plan_id = ? AND status = 'open' AND json_extract(card, '$.kind') <> 'conflict'`).get(planId) as Row;
  return Number(row['n']);
}

export function countOpenConflictCards(db: DatabaseSync, planId: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM plan_questions WHERE plan_id = ? AND status = 'open' AND json_extract(card, '$.kind') = 'conflict'`).get(planId) as Row;
  return Number(row['n']);
}

export function insertQuestion(db: DatabaseSync, planId: string, input: PlanQuestionInput, now: string): void {
  const next = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM plan_questions WHERE plan_id = ?').get(planId) as Row;
  db.prepare(`INSERT INTO plan_questions (plan_id, key, seq, status, card_revision, asked_at, card) VALUES (?, ?, ?, 'open', 1, ?, ?)`)
    .run(planId, input.key, Number(next['seq']), now, JSON.stringify(input.card));
}

/** Reword an unanswered card: one revision on, unparked, same place in the
 * asking order. */
export function rewordQuestion(db: DatabaseSync, planId: string, key: string, card: PlanCard): void {
  db.prepare('UPDATE plan_questions SET card_revision = card_revision + 1, parked_at = NULL, card = ? WHERE plan_id = ? AND key = ?')
    .run(JSON.stringify(card), planId, key);
}

/** Ask a withdrawn key again: it is a card asked now, so it is open, one
 * revision on and last in the asking order. */
export function reaskQuestion(db: DatabaseSync, planId: string, input: PlanQuestionInput, now: string): void {
  const next = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM plan_questions WHERE plan_id = ?').get(planId) as Row;
  db.prepare(`UPDATE plan_questions SET status = 'open', card_revision = card_revision + 1, seq = ?, asked_at = ?, card = ?
    WHERE plan_id = ? AND key = ?`).run(Number(next['seq']), now, JSON.stringify(input.card), planId, input.key);
}

export function updateQuestionAnswer(db: DatabaseSync, planId: string, key: string, input: PlanAnswerInput, by: PlanAnswerer, now: string): void {
  db.prepare(`UPDATE plan_questions SET status = 'answered', answer = ?, note = ?, answered_by = ?, answered_at = ?, parked_at = NULL
    WHERE plan_id = ? AND key = ?`).run(JSON.stringify(input.answer), input.note, by, now, planId, key);
}

function messageFromRow(row: Row): PlanMessage {
  const author = row['author'];
  if (!PLAN_MESSAGE_AUTHORS.includes(author as PlanMessageAuthor)) throw new Error(`plan_messages row has unknown author "${String(author)}"`);
  return {
    id: Number(row['id']),
    planId: text(row['plan_id'], 'plan_messages.plan_id'),
    author: author as PlanMessageAuthor,
    questionKey: nullableText(row['question_key'], 'plan_messages.question_key'),
    about: row['about'] === null || row['about'] === undefined ? null : JSON.parse(text(row['about'], 'plan_messages.about')) as PlanMessageAbout,
    createdAt: text(row['created_at'], 'plan_messages.created_at'),
    deliveredAt: nullableText(row['delivered_at'], 'plan_messages.delivered_at'),
    body: text(row['body'], 'plan_messages.body'),
  };
}

export function insertMessage(db: DatabaseSync, planId: string, author: PlanMessageAuthor, input: PlanMessageInput, now: string): PlanMessage {
  const about = input.about ?? null;
  const info = db.prepare('INSERT INTO plan_messages (plan_id, author, question_key, about, created_at, body) VALUES (?, ?, ?, ?, ?, ?)')
    .run(planId, author, input.questionKey, about === null ? null : JSON.stringify(about), now, input.text);
  return { id: Number(info.lastInsertRowid), planId, author, questionKey: input.questionKey, about, createdAt: now, deliveredAt: null, body: input.text };
}

/** A plan's messages in order; `afterId` reads only the newer ones. */
export function selectMessages(db: DatabaseSync, planId: string, afterId = 0): readonly PlanMessage[] {
  return (db.prepare('SELECT * FROM plan_messages WHERE plan_id = ? AND id > ? ORDER BY id').all(planId, afterId) as Row[]).map(messageFromRow);
}

/** Owner messages no planner turn has replied to yet, oldest first. */
export function selectUndeliveredMessages(db: DatabaseSync, planId: string): readonly PlanMessage[] {
  return (db.prepare(`SELECT * FROM plan_messages WHERE plan_id = ? AND author = 'owner' AND delivered_at IS NULL ORDER BY id`)
    .all(planId) as Row[]).map(messageFromRow);
}

/** A plan's `plan.note.*` events, oldest first: src/plans/notes.ts folds
 * them into its notes. */
export function selectNoteEvents(db: DatabaseSync, planId: string): readonly PlanNoteEvent[] {
  const kinds = PLAN_NOTE_EVENT_KINDS.map(() => '?').join(', ');
  return (db.prepare(`SELECT seq, kind, payload FROM events WHERE kind IN (${kinds}) AND json_extract(payload, '$.planId') = ? ORDER BY seq`)
    .all(...PLAN_NOTE_EVENT_KINDS, planId) as Row[])
    .map((row) => ({ seq: Number(row['seq']), kind: text(row['kind'], 'events.kind'), payload: parsedOrNull(text(row['payload'], 'events.payload')) }));
}

/** A plan's `plan.message.media.added` events, oldest first: the messages
 * read their attachments from these. */
export function selectMessageMediaEvents(db: DatabaseSync, planId: string): readonly PlanMessageMediaEvent[] {
  return (db.prepare('SELECT seq, kind, payload, ts FROM events WHERE kind = ? AND json_extract(payload, \'$.planId\') = ? ORDER BY seq')
    .all(PLAN_MESSAGE_MEDIA_ADDED, planId) as Row[])
    .map((row) => ({ seq: Number(row['seq']), kind: text(row['kind'], 'events.kind'), payload: parsedOrNull(text(row['payload'], 'events.payload')), ts: text(row['ts'], 'events.ts') }));
}

/** Every owner attachment file an event names, by plan id: what the
 * owner-media store keeps; a file no event names is GC's to sweep. */
export function selectMessageMediaAddedFiles(db: DatabaseSync): readonly { readonly planId: string; readonly file: string }[] {
  const rows = db.prepare('SELECT payload FROM events WHERE kind = ? ORDER BY seq').all(PLAN_MESSAGE_MEDIA_ADDED) as Row[];
  const files: { readonly planId: string; readonly file: string }[] = [];
  for (const row of rows) {
    const payload = parsedOrNull(text(row['payload'], 'events.payload'));
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue;
    const { planId, media } = payload as Record<string, unknown>;
    if (typeof planId !== 'string' || typeof media !== 'object' || media === null || Array.isArray(media)) continue;
    const file = (media as Record<string, unknown>)['file'];
    if (typeof file === 'string') files.push({ planId, file });
  }
  return files;
}

/** The next spot number for one picture version: one more than the highest
 * ever given there, withdrawn spots counted, so no number is reused. */
export function nextPictureSpotNumber(db: DatabaseSync, planId: string, key: string, version: number): number {
  const row = db.prepare(`SELECT COALESCE(MAX(CAST(json_extract(payload, '$.on.picture.spot.number') AS INTEGER)), 0) AS n FROM events
    WHERE kind = 'plan.note.added' AND json_extract(payload, '$.planId') = ? AND json_extract(payload, '$.on.part') = 'picture'
    AND json_extract(payload, '$.on.key') = ? AND json_extract(payload, '$.on.picture.version') = ?
    AND json_type(payload, '$.on.picture.spot') = 'object'`).get(planId, key, version) as Row;
  return Number(row['n']) + 1;
}

/** A plan's `plan.picture.*` events, oldest first: src/plans/pictures.ts
 * folds them. */
export function selectPictureEvents(db: DatabaseSync, planId: string): readonly PlanPictureEvent[] {
  const kinds = PLAN_PICTURE_EVENT_KINDS.map(() => '?').join(', ');
  return (db.prepare(`SELECT seq, kind, payload, ts FROM events WHERE kind IN (${kinds}) AND json_extract(payload, '$.planId') = ? ORDER BY seq`)
    .all(...PLAN_PICTURE_EVENT_KINDS, planId) as Row[])
    .map((row) => ({ seq: Number(row['seq']), kind: text(row['kind'], 'events.kind'), payload: parsedOrNull(text(row['payload'], 'events.payload')), ts: text(row['ts'], 'events.ts') }));
}

/** Every picture file a `plan.picture.added` event names, by plan id: what
 * the picture store keeps; a file no event names is GC's to sweep. */
export function selectPictureAddedFiles(db: DatabaseSync): readonly { readonly planId: string; readonly file: string }[] {
  const rows = db.prepare('SELECT payload FROM events WHERE kind = ? ORDER BY seq').all(PLAN_PICTURE_ADDED) as Row[];
  const files: { readonly planId: string; readonly file: string }[] = [];
  for (const row of rows) {
    const payload = parsedOrNull(text(row['payload'], 'events.payload'));
    if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) continue;
    const { planId, file } = payload as Record<string, unknown>;
    if (typeof planId === 'string' && typeof file === 'string') files.push({ planId, file });
  }
  return files;
}

/** An event's payload, or null when it is not JSON: the fold then names
 * the event as one it cannot read, and only its note is lost. */
function parsedOrNull(payload: string): unknown {
  try {
    return JSON.parse(payload) as unknown;
  } catch {
    return null;
  }
}

/** A plan's `plan.helper.*` events in order (src/plans/challenge.ts). */
export function selectHelperEvents(db: DatabaseSync, planId: string): readonly PlanHelperEvent[] {
  const kinds = PLAN_HELPER_EVENT_KINDS.map(() => '?').join(', ');
  return (db.prepare(`SELECT seq, kind, payload FROM events WHERE kind IN (${kinds}) AND json_extract(payload, '$.planId') = ? ORDER BY seq`)
    .all(...PLAN_HELPER_EVENT_KINDS, planId) as Row[])
    .map((row) => ({ seq: Number(row['seq']), kind: text(row['kind'], 'events.kind'), payload: parsedOrNull(text(row['payload'], 'events.payload')) }));
}

/** How many helper runs a plan ever started: the next is `H` + this + 1,
 * so a run left out as unreadable never has its id given again. */
export function countHelperRunsStarted(db: DatabaseSync, planId: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind = 'plan.helper.started' AND json_extract(payload, '$.planId') = ?`).get(planId) as Row;
  return Number(row['n']);
}

/** A plan's `plan.research.*` events in order (src/plans/research.ts). */
export function selectResearchEvents(db: DatabaseSync, planId: string): readonly PlanResearchEvent[] {
  const kinds = PLAN_RESEARCH_EVENT_KINDS.map(() => '?').join(', ');
  return (db.prepare(`SELECT seq, kind, payload FROM events WHERE kind IN (${kinds}) AND json_extract(payload, '$.planId') = ? ORDER BY seq`)
    .all(...PLAN_RESEARCH_EVENT_KINDS, planId) as Row[])
    .map((row) => ({ seq: Number(row['seq']), kind: text(row['kind'], 'events.kind'), payload: parsedOrNull(text(row['payload'], 'events.payload')) }));
}

/** How many Research runs a plan ever started: the next is `Q` + this + 1,
 * never given again, even for a run left out as unreadable. */
export function countResearchRunsStarted(db: DatabaseSync, planId: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind = 'plan.research.started' AND json_extract(payload, '$.planId') = ?`).get(planId) as Row;
  return Number(row['n']);
}

/** A plan's `plan.film.*` events in order (src/plans/film.ts). */
export function selectFilmEvents(db: DatabaseSync, planId: string): readonly PlanFilmEvent[] {
  const kinds = PLAN_FILM_EVENT_KINDS.map(() => '?').join(', ');
  return (db.prepare(`SELECT seq, kind, payload FROM events WHERE kind IN (${kinds}) AND json_extract(payload, '$.planId') = ? ORDER BY seq`)
    .all(...PLAN_FILM_EVENT_KINDS, planId) as Row[])
    .map((row) => ({ seq: Number(row['seq']), kind: text(row['kind'], 'events.kind'), payload: parsedOrNull(text(row['payload'], 'events.payload')) }));
}

/** How many film runs a plan ever started: the next is `F` + this + 1,
 * never given again. */
export function countFilmsStarted(db: DatabaseSync, planId: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind = 'plan.film.started' AND json_extract(payload, '$.planId') = ?`).get(planId) as Row;
  return Number(row['n']);
}

/** The plans with a film run that has not ended: what a restart closes. */
export function selectPlansWithFilmRuns(db: DatabaseSync): readonly string[] {
  return (db.prepare(`SELECT DISTINCT json_extract(payload, '$.planId') AS plan FROM events WHERE kind = 'plan.film.started' ORDER BY plan`).all() as Row[])
    .map((row) => text(row['plan'], 'events.payload.planId'));
}

/** The plans with a Research run that has not ended: what a restart closes. */
export function selectPlansWithResearchRuns(db: DatabaseSync): readonly string[] {
  return (db.prepare(`SELECT DISTINCT json_extract(payload, '$.planId') AS plan FROM events WHERE kind = 'plan.research.started' ORDER BY plan`).all() as Row[])
    .map((row) => text(row['plan'], 'events.payload.planId'));
}

/** How many findings a plan's readers ever gave, in every run, one left
 * out as unreadable too: the next is `F` + this + 1. */
export function countFindingsGiven(db: DatabaseSync, planId: string): number {
  const row = db.prepare(`SELECT COALESCE(SUM(json_array_length(payload, '$.findings')), 0) AS n FROM events
    WHERE kind = 'plan.helper.ended' AND json_extract(payload, '$.planId') = ? AND json_type(payload, '$.findings') = 'array'`).get(planId) as Row;
  return Number(row['n']);
}

/** The plans with a helper run that has not ended: what a restart closes. */
export function selectPlansWithHelperRuns(db: DatabaseSync): readonly string[] {
  return (db.prepare(`SELECT DISTINCT json_extract(payload, '$.planId') AS plan FROM events WHERE kind = 'plan.helper.started' ORDER BY plan`).all() as Row[])
    .map((row) => text(row['plan'], 'events.payload.planId'));
}

/** The sort route's body: `{how}`, `note` (sent on to Margo as a note in
 * the tray) or `dropped` (not a problem). */
export function parseFindingSort(value: unknown): 'note' | 'dropped' {
  const raw = record(value, 'sort');
  onlyKeys(raw, ['how'], 'sort');
  const how = raw['how'];
  if (how !== 'note' && how !== 'dropped') refuse('sort how must be "note" (send it to Margo as a note) or "dropped" (not a problem)');
  return how;
}

/** How many notes a plan was ever given: the next one is numbered after them. */
export function countNotesAdded(db: DatabaseSync, planId: string): number {
  const row = db.prepare(`SELECT COUNT(*) AS n FROM events WHERE kind = 'plan.note.added' AND json_extract(payload, '$.planId') = ?`).get(planId) as Row;
  return Number(row['n']);
}

export function markMessagesDelivered(db: DatabaseSync, planId: string, throughId: number, now: string): void {
  db.prepare(`UPDATE plan_messages SET delivered_at = ? WHERE plan_id = ? AND author = 'owner' AND delivered_at IS NULL AND id <= ?`)
    .run(now, planId, throughId);
}

export function updateQuestionParked(db: DatabaseSync, planId: string, key: string, now: string): void {
  db.prepare('UPDATE plan_questions SET parked_at = ? WHERE plan_id = ? AND key = ?').run(now, planId, key);
}

export function updateQuestionWithdrawn(db: DatabaseSync, planId: string, key: string): void {
  db.prepare(`UPDATE plan_questions SET status = 'withdrawn', parked_at = NULL WHERE plan_id = ? AND key = ?`).run(planId, key);
}

/** The words an answer stands for, for the planner and for the event log:
 * an option's label, the kept assumption, or the owner's own text. */
export function describePlanAnswer(card: PlanCard, answer: PlanAnswer): string {
  return describeCardAnswer(card, answer);
}
