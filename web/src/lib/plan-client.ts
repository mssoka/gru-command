/**
 * Plan room client (#693, docs/PLAN-ROOM.md): the page's typed calls to the
 * plan routes and the reader for a plan's live stream.
 *
 * Every route takes the instance token in the Authorization header, so the
 * stream is read with `fetch`, not `EventSource`. A refused request rejects
 * with a `PlanClientError` carrying the API's `code` (`question_changed`,
 * `nothing_owed`, …) and its `detail`, which says what to do instead.
 *
 * The page calls the page's routes only. The planner's four writes
 * (`blueprint`, `questions`, `withdraw`, `settle`) are hers: GC takes them
 * only while her turn of that plan runs, so the page has no use for them.
 *
 * The Blueprint's own types (the document, a revision in either format, the
 * owner's marks, what a message is about) are the backend's, imported from
 * src/plans/blueprint-doc.ts, which is pure; so are `blueprintMarkdown` and
 * `revisionMarkdown`, which the page uses to show and compare a revision.
 */

import type {
  BlueprintRevision,
  BlueprintRevisionInfo,
  BlueprintShape,
  PlanMark,
  PlanMessageAbout,
  PlanPartAbout,
} from '../../../src/plans/blueprint-doc.js';
import type { BuildApprovalView, BuildApproved, BuildDropped, BuildHeistView, BuildLimit, BuildSummary, BuildView, HandedOver } from '../../../src/plans/build-status-types.js';
import type { PlanFinding, PlanHelperRun } from '../../../src/plans/challenge.js';
import type { PlanNote, PlanNotePart, PlanPictureReaction } from '../../../src/plans/notes.js';
import type { PlanResearchRun, ResearchAbout, ResearchFound, ResearchResult } from '../../../src/plans/research.js';
import type { FilmKind, FilmShotList, FilmStep, PlanFilmRun } from '../../../src/plans/film.js';
import { PICTURE_MEDIA_TYPES, type PlanMessageMedia, type PlanPicture } from '../../../src/plans/pictures.js';
import type { PlanAnswerJson, PlanQuestionJson } from './plan-deck.js';
import { isPlanBoardHistoryResponse, type PlanBoardDecisionChoice, type PlanBoardHistoryEntry, type PlanBoardSummary } from '../../../src/plans/board.js';

export type {
  BlueprintAssumption,
  BlueprintDocument,
  BlueprintFlow,
  BlueprintIdea,
  BlueprintRequirement,
  BlueprintSections,
  FlowBranch,
  FlowLane,
  FlowStep,
  FlowStepIcon,
} from '../../../src/plans/blueprint-doc.js';

/** The wire shapes, as the routes send them (they mirror src/ledger/plans.ts
 * and src/plans/planner.ts). */
export type PlanStatusJson = 'planning' | 'archived';

export interface PlanRecordJson {
  readonly id: string;
  readonly name: string;
  readonly repo: string | null;
  readonly status: PlanStatusJson;
  readonly blueprintRevision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Present only for a game plan: its repository is in game-dev mode, or
   * the owner marked it a game when starting it with no repository. */
  readonly gameDev?: true;
  /** The owner's "This is a game" switch, saved with the plan. */
  readonly game?: true;
}

export interface PlanConflictSummaryJson {
  readonly key: string;
  readonly part: string;
  readonly label: string;
  readonly askedAt: string;
}

export interface PlanSummaryJson extends PlanRecordJson {
  readonly openQuestions: number;
  /** When the card that has waited longest was asked; null when none waits. */
  readonly oldestWaitingAt: string | null;
  /** The current Blueprint's shape; null without one, or for phase 1's. */
  readonly shape: BlueprintShape | null;
  /** How its build goes (#693 phase 3): null when the newest Blueprint has
   * no build plan; absent from a GC that predates it. */
  readonly build?: BuildSummary | null;
  /** Open conflict cards (#693 phase 6); absent when none. */
  readonly conflicts?: readonly PlanConflictSummaryJson[];
  /** The change a conflict answer wrote, when a version waits to be approved. */
  readonly conflictChange?: { readonly revision: number; readonly key: string; readonly heistKey: string; readonly heistTitle: string };
  /** A waiting decision board's summary (#745): metadata only. */
  readonly boards?: readonly PlanBoardSummary[];
}

/** One revision: phase 1's Markdown (`format: 1`, `body`) or a document
 * (`format: 2`, `document`). */
export type PlanBlueprintJson = BlueprintRevision;
/** A revision without its content, for the revision list. */
export type PlanBlueprintRevisionJson = BlueprintRevisionInfo;
/** Something the owner marked outside the revisions: a kept assumption or a
 * starred idea. */
export type PlanMarkJson = PlanMark;
/** What an owner message is about: a step or an assumption of the
 * Blueprint it was sent from, or the notes it was sent with. */
export type PlanMessageAboutJson = PlanMessageAbout;
/** The step or assumption a message is sent from (`sayAbout`): notes go
 * through `sendNotes`. */
export type PlanPartAboutJson = PlanPartAbout;
/** One of the owner's notes on the Blueprint (docs/PLAN-ROOM.md "Notes"). */
export type PlanNoteJson = PlanNote;

/** A Challenge run, its readers and their findings (src/plans/challenge.ts). */
export type PlanHelperRunJson = PlanHelperRun;
export type PlanFindingJson = PlanFinding;
/** A Research run, the pages it read and what it found (src/plans/research.ts). */
export type PlanResearchRunJson = PlanResearchRun;
export type PlanFilmRunJson = PlanFilmRun;
export type { FilmKind, FilmShotList, FilmStep, PlanFilmRun, ResearchAbout, ResearchFound, ResearchResult };
export type ResearchAboutJson = ResearchAbout;
/** Where a new note goes: a part of the latest version, the words in it
 * (and which time they show) or the part as a whole, and that version. */
export interface PlanPictureNoteOnJson {
  readonly version: number;
  readonly reaction: PlanPictureReaction;
  readonly spot: { readonly x: number; readonly y: number; readonly number: number } | null;
}

export interface PlanPictureNoteOnInputJson {
  readonly version: number;
  readonly reaction: PlanPictureReaction;
  readonly spot: { readonly x: number; readonly y: number } | null;
}

export interface PlanNoteOnJson {
  readonly part: PlanNotePart;
  readonly key: string;
  readonly quote: string | null;
  readonly occurrence: number | null;
  readonly revision: number;
  /** A picture note's version, reaction and numbered spot (a `change`). */
  readonly picture?: PlanPictureNoteOnJson;
}

/** What the page sends when it adds a note: a picture's spot has no number
 * yet; GC gives it the next one for that picture version. */
export interface PlanNoteOnInputJson extends Omit<PlanNoteOnJson, 'picture'> {
  readonly picture?: PlanPictureNoteOnInputJson;
}

/** The cards: the question deck's own types (web/src/lib/plan-deck.ts),
 * which mirror `PlanQuestion` in src/ledger/plans.ts. */
export type { PlanAnswerJson, PlanCardJson, PlanCardOptionJson, PlanQuestionJson } from './plan-deck.js';

/** One version of one of Margo's pictures (docs/PLAN-ROOM.md "Pictures"):
 * a drawing GC read and writes anew, or a picture or clip from a file.
 * `reads` is a drawing's own words, in reading order, as GC worked them
 * out. */
export type PlanPictureJson = PlanPicture;
export type PlanPictureTheme = 'light' | 'dark';

/** A card as the plan's view gives it. */
export interface PlanViewQuestionJson extends PlanQuestionJson {
  /** Its answer is not the one the current revision was drawn from: a step
   * the card decides may be out of date ("Your answer is newer"). GC
   * decides it; the page only reads it. */
  readonly changedSinceBlueprint: boolean;
}

export interface PlanViewJson {
  readonly plan: PlanRecordJson;
  readonly blueprint: PlanBlueprintJson | null;
  readonly questions: readonly PlanViewQuestionJson[];
  /** Conflicts waiting for a place in the deck, oldest first (#693 phase 6). */
  readonly waitingConflicts?: readonly PlanConflictSummaryJson[];
  /** What the owner marked and still stands: starred ideas, and kept
   * assumptions whose words have not changed since. */
  readonly marks: readonly PlanMarkJson[];
  /** The owner's notes, oldest first: in the tray (`draft`), with the
   * planner (`sent`), and closed (`done` or `replied`). */
  readonly notes: readonly PlanNoteJson[];
  /** The Challenge runs the owner asked for, oldest first. */
  readonly helpers: readonly PlanHelperRunJson[];
  /** Notes left out because this version of GC cannot read an event of theirs. */
  readonly unreadableNotes: number;
  /** Challenge runs left out the same way. */
  readonly unreadableHelpers: number;
  /** The Research runs the owner asked for, oldest first. */
  readonly research: readonly PlanResearchRunJson[];
  /** Research runs left out the same way. */
  readonly unreadableResearch: number;
  /** Films GC's camera ran for Research answers, oldest first (#722). */
  readonly films?: readonly PlanFilmRunJson[];
  /** Film runs left out because this version of GC cannot read them. */
  readonly unreadableFilms?: number;
  /** Whether this GC's runtime can search the web for Research (Claude Code)
   * or only read pages the owner or it can name (Pi). */
  readonly researchSearch: boolean;
  /** Margo's live turn for this plan, when the route sends it (FOR YOU's
   * inline board reads it; absent on older servers). */
  readonly turn?: PlanTurnJson;
  /** Margo's pictures, every version, oldest first. A card, a Blueprint
   * section and a reply name them pinned (`key@version`). Absent from a
   * GC older than pictures. */
  readonly pictures?: readonly PlanPictureJson[];
}

export interface PlanMessageJson {
  readonly id: number;
  readonly planId: string;
  readonly author: 'owner' | 'planner' | 'notice';
  readonly questionKey: string | null;
  /** An owner message sent from a step or an assumption of the Blueprint,
   * or with the owner's notes. */
  readonly about: PlanMessageAboutJson | null;
  readonly createdAt: string;
  readonly deliveredAt: string | null;
  readonly body: string;
  /** The pictures Margo showed under this reply, pinned (`key@version`). */
  readonly pictures?: readonly string[];
  /** A picture or clip the owner attached to this message (GC's copy). */
  readonly media?: PlanMessageMedia;
}

export type PlanTurnStateJson = 'idle' | 'queued' | 'thinking';

export interface PlanTurnJson {
  readonly state: PlanTurnStateJson;
  readonly partial: string;
  /** While a quiet window is armed for owner answers: when it fires. */
  readonly answersWakeAt?: string;
}

export interface PlanConversationJson {
  readonly messages: readonly PlanMessageJson[];
  readonly turn: PlanTurnJson;
  /** The owner's messages no turn has answered yet. */
  readonly owed: number;
  /** Owner card answers newer than the read of her last finished turn. */
  readonly owedAnswers: number;
}

export type PlanStreamEventJson =
  | { readonly type: 'turn'; readonly state: PlanTurnStateJson; readonly partial: string; readonly answersWakeAt?: string }
  | { readonly type: 'delta'; readonly text: string }
  | { readonly type: 'tool'; readonly name: string }
  | { readonly type: 'plan' };

/** An approval of a plan's build, as GC recorded it (`plan.build-approved`). */
export type PlanBuildApprovalJson = BuildApprovalView;

/** How a heist of the newest version stands against what was handed over. */
export type PlanHandover = BuildHeistView['handover'];

/** A heist of the newest version, as GC would hand it over. */
export type PlanBuildHeistJson = BuildHeistView;

/** What is too large to hand over. */
export type PlanBuildLimitJson = BuildLimit;

/** A heist handed over before that the newest version no longer has. */
export type PlanBuildDroppedJson = BuildDropped;

/** `GET /api/plans/:id/build`: the newest version's build plan as GC would
 * hand it over, typed by the one shape the server exports. `status` is what
 * each heist is now; a GC from before the status function sends none, and
 * the page then knows only what was approved. */
export type PlanBuildJson = Omit<BuildView, 'newRepository' | 'agree'> & {
  readonly newRepository?: PlanNewRepositoryJson | null;
  /** Whether the owner can agree the latest version on the page (#808).
   * Null when there is no Blueprint document, or the latest version is
   * agreed; absent from a GC from before the press, and the page then
   * looks and behaves as it did. */
  readonly agree?: PlanBuildAgreeJson | null;
};

/** The build view's `agree` (#808): `ready` with no words, or GC's sentence
 * saying why not and what to do. The page never works the rules out. */
export interface PlanBuildAgreeJson {
  readonly ready: boolean;
  readonly words: string | null;
}

/** What the owner agrees (`POST /api/plans/:id/blueprint/agree`): the
 * version they read, named as the approval names it. */
export interface PlanBlueprintAgreeInput {
  readonly revision: number;
  readonly sha256: string;
}

/** GC's answer to the press: the agreed version it wrote, or had written
 * for that version already. */
export interface PlanBlueprintAgreedJson {
  readonly revision: number;
}

/** The step GC is on while it creates a plan's repository. */
export type PlanRepoStep = 'check' | 'folder' | 'commit' | 'remote' | 'private' | 'push' | 'config' | 'manage';

export interface PlanNewRepositoryJson {
  /** A name from the plan's, for the page's field. */
  readonly suggested: string;
  /** Under way now, in GC's memory. */
  readonly creating: { readonly approvalId: string; readonly name: string; readonly host: string; readonly step: PlanRepoStep; readonly startedAt: string } | null;
  /** The newest try that failed, while the plan has no repository. */
  /** `stays`: GC made it on the host before the step failed; what stays
   * there, and how to finish or delete it. */
  readonly failure: { readonly approvalId: string; readonly name: string; readonly host: string; readonly step: string; readonly words: string; readonly stays?: string | null; readonly failedAt: string } | null;
  readonly created: {
    readonly approvalId: string; readonly name: string; readonly host: string; readonly account: string; readonly url: string; readonly createdAt: string;
    /** Where it was created: the account or an organisation (#805). A
     * record from before #805 has none: read `owner ?? account`. */
    readonly owner?: string | null;
    /** The host said CI can't run there: why and what to do; null when it didn't. */
    readonly ci: string | null;
  } | null;
}

/** `GET /api/plans/:id/build/repository`: whether GC can create the plan's
 * repository under a name, before the press. Only reads. */
export interface PlanRepoCheckJson {
  readonly name: string;
  readonly host: string | null;
  readonly kind: 'github' | 'gitlab' | null;
  readonly account: string | null;
  /** Every host GC could use; more than one when the owner picks. */
  readonly hosts: readonly { readonly host: string; readonly kind: 'github' | 'gitlab'; readonly account: string | null; readonly problem: string | null }[];
  readonly ready: boolean;
  /** One line: what the press does, or why it can't. */
  readonly words: string;
  /** Who the repository belongs to (#805): the signed-in account, or an
   * organisation (on GitLab a group) it belongs to; null when the host has
   * no sign-in. A GC from before #805 sends none: the account. */
  readonly owner?: string | null;
  /** The choices on the chosen host: the account first, then its
   * organisations, sorted by name. One entry when there is nothing to
   * choose, empty when the host has no sign-in; a GC from before #805
   * sends none, read as empty. */
  readonly owners?: readonly PlanRepoOwnerJson[];
  /** Why the list may be short, with the way out; null when GC read it
   * whole, and from a GC before #805. It never holds Approve. */
  readonly ownersNote?: string | null;
}

/** One choice of who a new repository belongs to. */
export interface PlanRepoOwnerJson {
  readonly owner: string;
  readonly kind: 'account' | 'organisation';
}

/** A heist an approval handed over, with its pipeline entry's state. */
export type PlanHandedOverJson = HandedOver;

export type PlanBuildApprovedJson = BuildApproved;

/** What the owner approves: the version read, its sha256, the heists
 * ticked, and whether the Blueprint's copy goes into the repository. */
export interface PlanBuildApproveInput {
  readonly revision: number;
  readonly sha256: string;
  readonly selected: readonly string[];
  readonly blueprintFile: boolean;
  /** The repository GC creates first, for a plan that has none. No
   * `owner`: the signed-in account. */
  readonly repository?: { readonly name: string; readonly host: string; readonly owner?: string };
  /** Game-dev heist profile choices, by heist key. */
  readonly profiles?: Readonly<Record<string, string>>;
  /** The decision board choice this approval records, with its released
   * heists ticked (#745). */
  readonly decision?: PlanBoardDecisionChoice;
}

/** One entry of a board's history (`GET /api/plans/:id/boards/:key/history`). */
export type PlanBoardHistoryEntryJson = PlanBoardHistoryEntry;

/** A managed repository a new plan can be tied to. */
export interface PlanRepositoryJson {
  readonly name: string;
  readonly displayName: string;
}

/** A refused or failed plan request. `code` is the API's stable name;
 * `plan_unreachable` means no answer came back at all. `details` holds the
 * refusal's other fields (a build approval's `holds`, `changes`,
 * `revision`). */
export class PlanClientError extends Error {
  constructor(readonly code: string, message: string, readonly status: number | null = null, readonly details: Readonly<Record<string, unknown>> = {}) {
    super(message);
    this.name = 'PlanClientError';
  }
}

export interface PlanClientOptions {
  readonly token: string;
  readonly host: string;
  readonly secure?: boolean;
  /** Per request, not for the stream. */
  readonly timeoutMs?: number;
  /** How long the stream may say nothing before it counts as lost. */
  readonly streamQuietMs?: number;
  /** Tests hand in their own. */
  readonly fetch?: typeof fetch;
}

const PREFIX = '/api/plans';

/** GC writes a keep-alive on the stream every 25 s (`PLAN_STREAM_PING_MS`,
 * src/plans/server.ts). Silence for well past that is a connection cut
 * without a word (a phone changing networks, a proxy holding the socket). */
export const PLAN_STREAM_QUIET_MS = 60_000;

export class PlanClient {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: PlanClientOptions) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
  }

  /** Every plan, the most recently changed first. `cancel`, as for each
   * read: the page lets the read go (it rejects `read_cancelled`); the
   * request's own timeout still applies. */
  async list(cancel?: AbortSignal): Promise<readonly PlanSummaryJson[]> {
    return (await this.request<{ plans: readonly PlanSummaryJson[] }>('GET', '', undefined, cancel)).plans;
  }

  /** `game`: the owner's "This is a game" switch, for a plan with no
   * repository yet. */
  async create(input: { readonly name: string; readonly repo?: string | null; readonly game?: true }): Promise<PlanRecordJson> {
    const body = input.repo === undefined || input.repo === null
      ? { name: input.name, ...(input.game === true ? { game: true } : {}) }
      : { name: input.name, repo: input.repo };
    return (await this.request<{ plan: PlanRecordJson }>('POST', '', body)).plan;
  }

  view(planId: string, cancel?: AbortSignal): Promise<PlanViewJson> {
    return this.request('GET', `/${encodeURIComponent(planId)}`, undefined, cancel);
  }

  async archive(planId: string): Promise<PlanRecordJson> {
    return (await this.request<{ plan: PlanRecordJson }>('POST', `/${encodeURIComponent(planId)}/archive`)).plan;
  }

  /** `cardRevision` is the wording the owner was shown; a card that moved on
   * is refused with `question_changed` and nothing is recorded. */
  async answer(
    planId: string,
    key: string,
    input: { readonly answer: PlanAnswerJson; readonly note?: string | null; readonly cardRevision: number },
  ): Promise<PlanQuestionJson> {
    const body = input.note === undefined || input.note === null || input.note === ''
      ? { answer: input.answer, cardRevision: input.cardRevision }
      : { answer: input.answer, note: input.note, cardRevision: input.cardRevision };
    return (await this.request<{ question: PlanQuestionJson }>('POST', `${this.card(planId, key)}/answer`, body)).question;
  }

  async park(planId: string, key: string): Promise<PlanQuestionJson> {
    return (await this.request<{ question: PlanQuestionJson }>('POST', `${this.card(planId, key)}/park`)).question;
  }

  /** The conversation, or only the messages newer than `after`. */
  messages(planId: string, after?: number, cancel?: AbortSignal): Promise<PlanConversationJson> {
    const query = after === undefined || after <= 0 ? '' : `?${new URLSearchParams({ after: String(after) })}`;
    return this.request('GET', `/${encodeURIComponent(planId)}/messages${query}`, undefined, cancel);
  }

  /** Say something to the planner; `questionKey` names the card it is about. */
  say(planId: string, text: string, questionKey?: string | null): Promise<{ readonly message: PlanMessageJson; readonly turn: PlanTurnJson }> {
    const body = questionKey === undefined || questionKey === null ? { text } : { text, questionKey };
    return this.request('POST', `/${encodeURIComponent(planId)}/messages`, body);
  }

  /** Say something with a picture or clip attached: GC stores its own copy
   * and sends the planner the picture as an image (a clip is named only). */
  sayWithMedia(
    planId: string,
    input: { readonly text: string; readonly name?: string; readonly content_base64: string },
  ): Promise<{ readonly message: PlanMessageJson; readonly turn: PlanTurnJson }> {
    const media = input.name === undefined || input.name === '' ? { content_base64: input.content_base64 } : { content_base64: input.content_base64, name: input.name };
    return this.request('POST', `/${encodeURIComponent(planId)}/messages`, { text: input.text, media });
  }

  /** Say something about a step or an assumption of the Blueprint: `about`
   * names it, with what the owner wants (`change` or `ask`) and the
   * revision they were looking at. Her turn follows, as with `say`. */
  sayAbout(planId: string, text: string, about: PlanPartAboutJson): Promise<{ readonly message: PlanMessageJson; readonly turn: PlanTurnJson }> {
    return this.request('POST', `/${encodeURIComponent(planId)}/messages`, { text, about });
  }

  /** Every revision of the plan's Blueprint, oldest first, without content. */
  async revisions(planId: string): Promise<readonly PlanBlueprintRevisionJson[]> {
    return (await this.request<{ revisions: readonly PlanBlueprintRevisionJson[] }>('GET', `/${encodeURIComponent(planId)}/blueprint/revisions`)).revisions;
  }

  /** One revision of the plan's Blueprint, in the format it was written. */
  async blueprint(planId: string, revision: number): Promise<PlanBlueprintJson> {
    return (await this.request<{ blueprint: PlanBlueprintJson }>('GET', `/${encodeURIComponent(planId)}/blueprint/${revision}`)).blueprint;
  }

  /** Keep an assumption as it reads in `revision`, with no turn. Refused
   * with `blueprint_changed` when she reworded or took it back since. */
  async keep(planId: string, key: string, revision: number): Promise<PlanMarkJson> {
    return (await this.request<{ mark: PlanMarkJson }>('POST', `/${encodeURIComponent(planId)}/assumptions/${encodeURIComponent(key)}/keep`, { revision })).mark;
  }

  /** Star a parked idea (it stays in the plan) or take the star off, with
   * no turn. Resolves with the mark, or null once it is off. */
  async star(planId: string, key: string, starred: boolean): Promise<PlanMarkJson | null> {
    return (await this.request<{ mark: PlanMarkJson | null }>('POST', `/${encodeURIComponent(planId)}/ideas/${encodeURIComponent(key)}/star`, { starred })).mark;
  }

  /** Put a note in the tray, with no turn. Refused with `blueprint_changed`
   * when `on.revision` is no longer the latest, and with `notes_full` when
   * the tray (or the plan) holds as many as it may. */
  async addNote(planId: string, text: string, on: PlanNoteOnJson | PlanNoteOnInputJson): Promise<PlanNoteJson> {
    return (await this.request<{ note: PlanNoteJson }>('POST', `/${encodeURIComponent(planId)}/notes`, { text, on })).note;
  }

  /** Rewrite a note still in the tray (`note_sent` once it went). */
  async changeNote(planId: string, note: string, text: string): Promise<PlanNoteJson> {
    return (await this.request<{ note: PlanNoteJson }>('POST', `${this.note(planId, note)}/change`, { text })).note;
  }

  /** Take a note back out of the tray: it is gone, never sent. */
  async withdrawNote(planId: string, note: string): Promise<void> {
    await this.request<{ withdrawn: string }>('POST', `${this.note(planId, note)}/withdraw`, {});
  }

  /** Send every note in the tray to the planner, as one message (`no_notes`
   * when the tray is empty); her turn follows, as with `say`. */
  sendNotes(planId: string): Promise<{ readonly message: PlanMessageJson; readonly notes: readonly PlanNoteJson[]; readonly turn: PlanTurnJson }> {
    return this.request('POST', `/${encodeURIComponent(planId)}/notes/send`, {});
  }

  /** Open a note the planner closed again: back in the tray, to change and
   * send, with what she said kept (`note_not_closed` when it is open). */
  async reopenNote(planId: string, note: string): Promise<PlanNoteJson> {
    return (await this.request<{ note: PlanNoteJson }>('POST', `${this.note(planId, note)}/reopen`, {})).note;
  }

  /** Ask readers to challenge the latest version: as many as the plan's
   * stakes say. Refused with `helper_busy` while one still reads. */
  async challenge(planId: string): Promise<PlanHelperRunJson> {
    return (await this.request<{ run: PlanHelperRunJson }>('POST', `/${encodeURIComponent(planId)}/challenge`, {})).run;
  }

  /** Stop a Challenge's readers still waiting or reading; one that ended
   * keeps what it found (`helper_ended` once none is reading). */
  async stopChallenge(planId: string, run: string): Promise<PlanHelperRunJson> {
    return (await this.request<{ run: PlanHelperRunJson }>('POST', `/${encodeURIComponent(planId)}/helpers/${encodeURIComponent(run)}/stop`, {})).run;
  }

  /** Sort a finding: `note` sends it on to Margo as a note in the tray,
   * `dropped` calls it not a problem. Refused with `finding_sorted` when it
   * was sorted already, `finding_part_gone` when the latest version no
   * longer has its part, `notes_full` when the tray is full. */
  sortFinding(planId: string, finding: string, how: 'note' | 'dropped'): Promise<{ readonly run: PlanHelperRunJson; readonly note: PlanNoteJson | null }> {
    return this.request('POST', `/${encodeURIComponent(planId)}/findings/${encodeURIComponent(finding)}/sort`, { how });
  }

  /** Ask Research a question about a waiting card, an assumption or words
   * of the latest version; the question goes out as it is. */
  async research(planId: string, question: string, about: ResearchAbout): Promise<PlanResearchRunJson> {
    return (await this.request<{ run: PlanResearchRunJson }>('POST', `/${encodeURIComponent(planId)}/research`, { question, about })).run;
  }

  /** Stop a Research run still waiting or reading; one that ended keeps its
   * result (`helper_ended` once it is no longer reading). */
  async stopResearch(planId: string, run: string): Promise<PlanResearchRunJson> {
    return (await this.request<{ run: PlanResearchRunJson }>('POST', `/${encodeURIComponent(planId)}/helpers/${encodeURIComponent(run)}/stop`, {})).run;
  }

  /** Sort a Research result: `note` sends it on to Margo as a note in the
   * tray, `dropped` puts it away. */
  sortResearch(planId: string, run: string, how: 'note' | 'dropped'): Promise<{ readonly run: PlanResearchRunJson; readonly note: PlanNoteJson | null }> {
    return this.request('POST', `/${encodeURIComponent(planId)}/research/${encodeURIComponent(run)}/sort`, { how });
  }

  /** The owner pressed Start for a Research answer's filmed page (#722): GC's
   * camera films the confirmed address in its own browser. */
  async film(planId: string, run: string, url: string, kind: FilmKind): Promise<PlanFilmRunJson> {
    return (await this.request<{ film: PlanFilmRunJson }>('POST', `/${encodeURIComponent(planId)}/research/${encodeURIComponent(run)}/film`, { url, kind })).film;
  }

  /** Stop a film run still going; one that ended keeps what it stored. */
  async stopFilm(planId: string, film: string): Promise<PlanFilmRunJson> {
    return (await this.request<{ film: PlanFilmRunJson }>('POST', `/${encodeURIComponent(planId)}/films/${encodeURIComponent(film)}/stop`, {})).film;
  }

  /** Run a turn for every message still owed (`nothing_owed` if none is). */
  async retry(planId: string): Promise<PlanTurnJson> {
    return (await this.request<{ turn: PlanTurnJson }>('POST', `/${encodeURIComponent(planId)}/messages/retry`)).turn;
  }

  /** The managed repositories a plan can be tied to, read from the board's
   * repository overview (its row key is the repository's name). */
  /** The newest version's build plan as GC would hand it over, and what
   * each heist is now. */
  async build(planId: string, cancel?: AbortSignal): Promise<PlanBuildJson> {
    return (await this.request<{ build: PlanBuildJson }>('GET', `/${encodeURIComponent(planId)}/build`, undefined, cancel)).build;
  }

  /** The owner approves heists of the build plan they read, on the Plan
   * page (`surface`: only the owner approves): `revision` and `sha256` bind
   * the approval to it. Refusals carry their own words and `details`
   * (`build_held`'s `holds` and `limits`, `build_stale`'s `changes`,
   * `build_started`'s `heists`). */
  approveBuild(planId: string, input: PlanBuildApproveInput): Promise<PlanBuildApprovedJson> {
    return this.request('POST', `/${encodeURIComponent(planId)}/build/approve`, {
      surface: 'plan-room',
      revision: input.revision,
      sha256: input.sha256,
      selected: input.selected,
      blueprintFile: input.blueprintFile,
      ...(input.repository === undefined ? {} : { repository: { name: input.repository.name, host: input.repository.host, ...(input.repository.owner === undefined ? {} : { owner: input.repository.owner }) } }),
      ...(input.profiles === undefined ? {} : { profiles: input.profiles }),
      ...(input.decision === undefined ? {} : { decision: { key: input.decision.key, optionId: input.decision.optionId, note: input.decision.note, cardRevision: input.decision.cardRevision } }),
    });
  }

  /** The owner agrees the version they read on the Plan page (#808): GC
   * writes the next version itself, that document unchanged with `shape:
   * "agreed"`, and starts no planner turn. Refusals carry GC's words
   * (`build_stale`, `planner_working`, `agree_cards_waiting`,
   * `agree_notes_waiting`, `agree_no_build_plan`, …). */
  async agreeBlueprint(planId: string, input: PlanBlueprintAgreeInput): Promise<PlanBlueprintAgreedJson> {
    const reply = await this.request<unknown>('POST', `/${encodeURIComponent(planId)}/blueprint/agree`, {
      surface: 'plan-room',
      revision: input.revision,
      sha256: input.sha256,
    });
    const revision = typeof reply === 'object' && reply !== null ? (reply as { readonly revision?: unknown }).revision : undefined;
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
      throw new PlanClientError('plan_failed', 'GC answered the agreement without the version it wrote.', 502);
    }
    return { revision };
  }

  /** One board's published snapshots, answers and approvals, newest 20
   * (#745). Read only when the owner opens history. */
  async boardHistory(planId: string, key: string): Promise<readonly PlanBoardHistoryEntryJson[]> {
    const response = await this.request<unknown>('GET', `/${encodeURIComponent(planId)}/boards/${encodeURIComponent(key)}/history`);
    if (!isPlanBoardHistoryResponse(response)) throw new PlanClientError('plan_failed', 'GC sent a malformed board history.', 502);
    return response.entries;
  }

  /** Before the press, only reading: whether GC can create the plan's
   * repository as `name`, on `host` or the one it would choose, under
   * `owner` or the one it would choose (#805). */
  async checkRepository(planId: string, name: string, host: string | null, owner: string | null): Promise<PlanRepoCheckJson> {
    const query = new URLSearchParams({ name, ...(host === null ? {} : { host }), ...(owner === null ? {} : { owner }) });
    return (await this.request<{ check: PlanRepoCheckJson }>('GET', `/${encodeURIComponent(planId)}/build/repository?${query.toString()}`)).check;
  }

  async repositories(): Promise<readonly PlanRepositoryJson[]> {
    const snapshot = await this.fetchJson<{ repoOverview?: { rows?: readonly { key?: unknown; displayName?: unknown }[] } | null }>('GET', '/api/board');
    const rows = snapshot.repoOverview?.rows ?? [];
    return rows.flatMap((row) => typeof row.key === 'string' && row.key !== ''
      ? [{ name: row.key, displayName: typeof row.displayName === 'string' && row.displayName !== '' ? row.displayName : row.key }]
      : []);
  }

  /**
   * Read a plan's live events until the stream ends, `signal` aborts or the
   * connection fails. Resolves when the service ends the stream; rejects
   * with a `PlanClientError` when it is refused (`unauthorized`,
   * `plan_not_found`, `shutting_down`, …) or lost (`plan_unreachable`).
   * Nothing is replayed: after a reconnect the caller reads the plan and
   * the messages after the last id it has. A stream that says nothing, not
   * even a keep-alive, for `streamQuietMs` is dropped and rejects as
   * `plan_unreachable`, so the caller reconnects.
   */
  async stream(planId: string, onEvent: (event: PlanStreamEventJson) => void, signal: AbortSignal): Promise<void> {
    const quietMs = this.options.streamQuietMs ?? PLAN_STREAM_QUIET_MS;
    const cut = new AbortController();
    const forward = (): void => cut.abort();
    if (signal.aborted) cut.abort();
    else signal.addEventListener('abort', forward, { once: true });
    let quiet = false;
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const watch = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        quiet = true;
        cut.abort();
        void reader?.cancel().catch(() => undefined);
      }, quietMs);
    };
    const wentQuiet = (): PlanClientError => new PlanClientError(
      'plan_unreachable',
      `The live stream said nothing for ${Math.round(quietMs / 1_000)} s, though GC sends a keep-alive every 25 s.`,
    );
    try {
      watch();
      let response: Response;
      try {
        response = await this.fetchImpl(this.url(`${PREFIX}/${encodeURIComponent(planId)}/stream`), {
          method: 'GET',
          headers: { authorization: `Bearer ${this.options.token}`, accept: 'text/event-stream' },
          signal: cut.signal,
        });
      } catch (error) {
        throw quiet ? wentQuiet() : unreachable(error);
      }
      if (!response.ok) throw await refusal(response);
      if (response.body === null) throw new PlanClientError('plan_unreachable', 'The live stream answered with no body.', response.status);
      reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = new PlanStreamParser();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (quiet) throw wentQuiet();
          if (done) break;
          // Any bytes at all, a keep-alive included, say the line is up.
          watch();
          for (const event of parser.push(decoder.decode(value, { stream: true }))) onEvent(event);
        }
        for (const event of parser.push(decoder.decode())) onEvent(event);
      } catch (error) {
        if (quiet) throw wentQuiet();
        if (signal.aborted) return;
        throw unreachable(error);
      } finally {
        reader.releaseLock();
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', forward);
    }
  }

  /**
   * One version of a picture, as a Blob of the type GC named: GC's SVG for
   * a drawing, in `theme`, or the file. The page shows it only as an
   * `<img>` or a `<video>` from an object URL, where nothing in it runs or
   * loads; a type other than a picture's is refused here.
   */
  async picture(planId: string, key: string, version: number, theme: PlanPictureTheme): Promise<Blob> {
    const path = `${PREFIX}/${encodeURIComponent(planId)}/pictures/${encodeURIComponent(key)}/${version}?${new URLSearchParams({ theme })}`;
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(path), {
        method: 'GET',
        headers: { authorization: `Bearer ${this.options.token}` },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (error) {
      throw unreachable(error);
    }
    if (!response.ok) throw await refusal(response);
    const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!(PICTURE_MEDIA_TYPES as readonly string[]).includes(type)) {
      throw new PlanClientError('picture_unsupported', `GC sent the picture as "${type}", which is not a picture the page shows.`, response.status);
    }
    try {
      return new Blob([await response.arrayBuffer()], { type });
    } catch (error) {
      throw new PlanClientError('plan_unreachable', `The picture could not be read: ${String(error)}`, response.status);
    }
  }

  /** One owner attachment from a message, as a Blob of its fixed type: the
   * page shows it only as an `<img>` or `<video>` from an object URL. */
  async mediaMessage(planId: string, messageId: number): Promise<Blob> {
    const path = `/${encodeURIComponent(planId)}/messages/${messageId}/media`;
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(`${PREFIX}${path}`), {
        method: 'GET',
        headers: { authorization: `Bearer ${this.options.token}` },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (error) {
      throw unreachable(error);
    }
    if (!response.ok) throw await refusal(response);
    const type = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'video/webm', 'video/mp4'].includes(type)) {
      throw new PlanClientError('media_unsupported', `GC sent the attachment as "${type}", which is not a picture the page shows.`, response.status);
    }
    try {
      return new Blob([await response.arrayBuffer()], { type });
    } catch (error) {
      throw new PlanClientError('plan_unreachable', `The attachment could not be read: ${String(error)}`, response.status);
    }
  }

  private note(planId: string, note: string): string {
    return `/${encodeURIComponent(planId)}/notes/${encodeURIComponent(note)}`;
  }

  private card(planId: string, key: string): string {
    return `/${encodeURIComponent(planId)}/questions/${encodeURIComponent(key)}`;
  }

  private request<T>(method: 'GET' | 'POST', path: string, body?: unknown, cancel?: AbortSignal): Promise<T> {
    return this.fetchJson(method, `${PREFIX}${path}`, body, cancel);
  }

  private url(path: string): string {
    return `${this.options.secure === false ? 'http' : 'https'}://${this.options.host}${path}`;
  }

  private async fetchJson<T>(method: 'GET' | 'POST', path: string, body?: unknown, cancel?: AbortSignal): Promise<T> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 30_000);
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(path), {
        method,
        headers: {
          authorization: `Bearer ${this.options.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: cancel === undefined ? timeout : eitherSignal(cancel, timeout),
      });
    } catch (error) {
      throw cancel?.aborted === true ? cancelled() : unreachable(error);
    }
    if (!response.ok) throw await refusal(response);
    try {
      return (await response.json()) as T;
    } catch (error) {
      if (cancel?.aborted === true) throw cancelled();
      throw new PlanClientError('plan_unreachable', `The answer could not be read: ${String(error)}`, response.status);
    }
  }
}

/** Aborted when either is (not `AbortSignal.any`: Safari has it only from 17.4). */
function eitherSignal(first: AbortSignal, second: AbortSignal): AbortSignal {
  const either = new AbortController();
  for (const signal of [first, second]) {
    if (signal.aborted) {
      either.abort(signal.reason);
      break;
    }
    signal.addEventListener('abort', () => either.abort(signal.reason), { once: true });
  }
  return either.signal;
}

/** The page let a read go (a newer one took its place): not GC's failure. */
function cancelled(): PlanClientError {
  return new PlanClientError('read_cancelled', 'The page let this read go: a newer read took its place.');
}

function unreachable(error: unknown): PlanClientError {
  return new PlanClientError('plan_unreachable', `GC did not answer: ${error instanceof Error ? error.message : String(error)}`);
}

async function refusal(response: Response): Promise<PlanClientError> {
  let code = 'plan_failed';
  let detail = `The request failed (${response.status}).`;
  let details: Record<string, unknown> = {};
  try {
    const body = (await response.json()) as { error?: unknown; detail?: unknown } & Record<string, unknown>;
    if (typeof body.error === 'string' && body.error !== '') code = body.error;
    if (typeof body.detail === 'string' && body.detail !== '') detail = body.detail;
    const { error: _error, detail: _detail, ...rest } = body;
    details = rest;
  } catch {
    /* not JSON: the status alone says what happened */
  }
  return new PlanClientError(code, detail, response.status, details);
}

/**
 * Server-sent events, incrementally. Chunks may split anywhere, a line
 * included; `\n`, `\r\n` and `\r` all end a line; a line starting with `:`
 * is a comment (the 25-second keep-alive) and carries nothing; a blank line
 * ends an event. Events of a type this page does not know, and data that is
 * not the JSON that type carries, are skipped.
 */
export class PlanStreamParser {
  private buffer = '';
  private type = '';
  private data: string[] = [];
  /** A chunk that ended in `\r`: a `\n` starting the next one belongs to it. */
  private pendingCr = false;

  push(chunk: string): PlanStreamEventJson[] {
    let text = chunk;
    if (this.pendingCr && text.startsWith('\n')) text = text.slice(1);
    this.pendingCr = text.endsWith('\r');
    this.buffer += text;
    const events: PlanStreamEventJson[] = [];
    const lineEnd = /\r\n|\r|\n/g;
    let start = 0;
    for (let match = lineEnd.exec(this.buffer); match !== null; match = lineEnd.exec(this.buffer)) {
      // A trailing `\r` may be the first half of `\r\n`: it still ends this
      // line, and the `\n` is dropped when it arrives (pendingCr).
      this.line(this.buffer.slice(start, match.index), events);
      start = match.index + match[0].length;
    }
    this.buffer = this.buffer.slice(start);
    return events;
  }

  private line(line: string, events: PlanStreamEventJson[]): void {
    if (line === '') {
      const event = parseStreamEvent(this.type, this.data.join('\n'));
      this.type = '';
      this.data = [];
      if (event !== null) events.push(event);
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.type = value;
    else if (field === 'data') this.data.push(value);
  }
}

/** One event's data, checked against what its type carries. */
export function parseStreamEvent(type: string, data: string): PlanStreamEventJson | null {
  let raw: unknown;
  try {
    raw = JSON.parse(data);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const name = type === '' ? value['type'] : type;
  if (name === 'turn') {
    const state = value['state'];
    if (state !== 'idle' && state !== 'queued' && state !== 'thinking') return null;
    const partial = typeof value['partial'] === 'string' ? value['partial'] : '';
    // The quiet window armed after a card answer: the page says Margo reads
    // the answers soon, not "Ask her again".
    const wake = value['answersWakeAt'];
    return { type: 'turn', state, partial, ...(typeof wake === 'string' ? { answersWakeAt: wake } : {}) };
  }
  if (name === 'delta') return typeof value['text'] === 'string' ? { type: 'delta', text: value['text'] } : null;
  if (name === 'tool') return { type: 'tool', name: typeof value['name'] === 'string' ? value['name'] : '' };
  if (name === 'plan') return { type: 'plan' };
  return null;
}
