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
import type { BuildHold } from '../../../src/plans/build-plan.js';
import type { BuildStatus, BuildSummary } from '../../../src/plans/build-status-types.js';
import type { PlanNote, PlanNotePart } from '../../../src/plans/notes.js';
import type { PlanAnswerJson, PlanQuestionJson } from './plan-deck.js';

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
/** Where a new note goes: a part of the latest version, the words in it
 * (and which time they show) or the part as a whole, and that version. */
export interface PlanNoteOnJson {
  readonly part: PlanNotePart;
  readonly key: string;
  readonly quote: string | null;
  readonly occurrence: number | null;
  readonly revision: number;
}

/** The cards: the question deck's own types (web/src/lib/plan-deck.ts),
 * which mirror `PlanQuestion` in src/ledger/plans.ts. */
export type { PlanAnswerJson, PlanCardJson, PlanCardOptionJson, PlanQuestionJson } from './plan-deck.js';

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
  /** What the owner marked and still stands: starred ideas, and kept
   * assumptions whose words have not changed since. */
  readonly marks: readonly PlanMarkJson[];
  /** The owner's notes, oldest first: in the tray (`draft`), with the
   * planner (`sent`), and closed (`done` or `replied`). */
  readonly notes: readonly PlanNoteJson[];
  /** Notes left out because this version of GC cannot read an event of theirs. */
  readonly unreadableNotes: number;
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
}

export type PlanTurnStateJson = 'idle' | 'queued' | 'thinking';

export interface PlanTurnJson {
  readonly state: PlanTurnStateJson;
  readonly partial: string;
}

export interface PlanConversationJson {
  readonly messages: readonly PlanMessageJson[];
  readonly turn: PlanTurnJson;
  /** The owner's messages no turn has answered yet. */
  readonly owed: number;
}

export type PlanStreamEventJson =
  | { readonly type: 'turn'; readonly state: PlanTurnStateJson; readonly partial: string }
  | { readonly type: 'delta'; readonly text: string }
  | { readonly type: 'tool'; readonly name: string }
  | { readonly type: 'plan' };

/** An approval of a plan's build, as GC recorded it (`plan.build-approved`). */
export interface PlanBuildApprovalJson {
  readonly approvalId: string;
  readonly planId: string;
  readonly revision: number;
  readonly sha256: string;
  /** The heists ticked, by key, in the plan's order. */
  readonly selected: readonly string[];
  /** Heists GC added: their not-started entries waited on a ticked heist's
   * old entry, so they moved onto its new one. */
  readonly moved: readonly string[];
  /** Heists whose not-started entries this approval cancelled: replaced,
   * moved or dropped. */
  readonly cancelled: readonly string[];
  readonly blueprintFile: boolean;
  readonly repo: string;
  readonly approvedAt: string;
}

/** How a heist of the newest version stands against what was handed over:
 *  - `new`: never handed over; ticking hands it over.
 *  - `handed-over`: handed over as it reads now; it can't be ticked.
 *  - `changed`: handed over as it read before, not started; ticking
 *    replaces that entry, unticked it keeps its place as approved.
 *  - `started`: handed over as it read before, and started (or merged);
 *    ticking queues this version as a follow-up.
 *  - `failed`: its entry failed or was cancelled; ticking hands it over
 *    again. */
export type PlanHandover = 'new' | 'handed-over' | 'changed' | 'started' | 'failed';

/** A heist of the newest version, as GC would hand it over. */
export interface PlanBuildHeistJson {
  readonly key: string;
  readonly title: string;
  readonly handover: PlanHandover;
  /** Its current pipeline entry, or null; `version`, the Blueprint
   * version it was handed over on, where GC says it. */
  readonly entry: { readonly id: string; readonly state: string; readonly job: string | null; readonly version?: number } | null;
  /** Heists whose not-started entries wait on this one's entry, near or
   * far: ticking a `changed` or `failed` heist moves them onto its new one. */
  readonly moves: readonly string[];
}

/** What is too large to hand over. `answers`: the heists the answers push
 * over, often all; `plan`: every heist (the whole plan is too long); `heist`:
 * the heist it names; `blueprint`: only the repository's copy; `approval`:
 * nothing (tick fewer heists). */
export interface PlanBuildLimitJson {
  readonly kind: 'answers' | 'plan' | 'heist' | 'blueprint' | 'approval';
  readonly heists: readonly string[];
  readonly words: string;
}

/** A heist handed over before that the newest version no longer has. Not
 * started: the next approval cancels it. Started: it finishes as approved. */
export interface PlanBuildDroppedJson {
  readonly key: string;
  readonly title: string;
  readonly entryId: string;
  readonly started: boolean;
  /** Heists whose not-started entries wait on its entry, near or far: any
   * approval that cancels it moves them; absent from a GC that does not
   * say. */
  readonly moves?: readonly string[];
}

/** `GET /api/plans/:id/build`: the newest version's build plan as GC would
 * hand it over. `status` is what each heist is now; a GC from before the
 * status function sends none, and the page then knows only what was
 * approved. */
export interface PlanBuildJson {
  readonly planId: string;
  /** The newest Blueprint version; 0 with none. */
  readonly revision: number;
  readonly shape: BlueprintShape | null;
  /** What an approval of this version sends; null with no build plan. */
  readonly sha256: string | null;
  readonly repo: string | null;
  /** What holds heists back now (`buildHolds`). */
  readonly holds: readonly BuildHold[];
  readonly limits: readonly PlanBuildLimitJson[];
  /** One per heist of the newest version, in the plan's order. */
  readonly heists: readonly PlanBuildHeistJson[];
  readonly dropped: readonly PlanBuildDroppedJson[];
  /** Where the Blueprint's copy goes in the repository; `current` when the
   * copy handed over already reads as this version. */
  readonly blueprintFile: { readonly path: string; readonly current: boolean };
  /** Oldest first. */
  readonly approvals: readonly PlanBuildApprovalJson[];
  /** Who merges each heist's pull request: the owner, or GC once Perkins
   * passed it (the repository is set to merge by itself and GC has not
   * stopped doing so there). Absent from a GC that does not say: the owner. */
  readonly mergedBy?: 'owner' | 'gc';
  /** The notes the owner sent that Margo has not closed, with what each is
   * on: while one waits, GC refuses an approval (`build_not_ready`, with
   * `notes`). Absent from a GC that does not say: none known. */
  readonly notesWaiting?: readonly { readonly id: string; readonly on: string }[];
  readonly status?: BuildStatus;
}

/** A heist an approval handed over, with its pipeline entry's state (null
 * while intake holds it and the queue does not yet). */
export interface PlanHandedOverJson {
  readonly key: string;
  readonly title: string;
  readonly entryId: string;
  readonly state: string | null;
}

export interface PlanBuildApprovedJson {
  readonly approval: PlanBuildApprovalJson;
  readonly handedOver: readonly PlanHandedOverJson[];
  readonly cancelled: readonly { readonly key: string; readonly title: string; readonly entryId: string }[];
  /** The same approval sent again: it finished what an interruption left,
   * and handed nothing over twice. */
  readonly again: boolean;
  /** What GC says of it on the FEED and in the conversation. */
  readonly words: string;
}

/** What the owner approves: the version read, its sha256, the heists
 * ticked, and whether the Blueprint's copy goes into the repository. */
export interface PlanBuildApproveInput {
  readonly revision: number;
  readonly sha256: string;
  readonly selected: readonly string[];
  readonly blueprintFile: boolean;
}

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

  /** Every plan, the most recently changed first. */
  async list(): Promise<readonly PlanSummaryJson[]> {
    return (await this.request<{ plans: readonly PlanSummaryJson[] }>('GET', '')).plans;
  }

  async create(input: { readonly name: string; readonly repo?: string | null }): Promise<PlanRecordJson> {
    const body = input.repo === undefined || input.repo === null ? { name: input.name } : { name: input.name, repo: input.repo };
    return (await this.request<{ plan: PlanRecordJson }>('POST', '', body)).plan;
  }

  view(planId: string): Promise<PlanViewJson> {
    return this.request('GET', `/${encodeURIComponent(planId)}`);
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
  messages(planId: string, after?: number): Promise<PlanConversationJson> {
    const query = after === undefined || after <= 0 ? '' : `?${new URLSearchParams({ after: String(after) })}`;
    return this.request('GET', `/${encodeURIComponent(planId)}/messages${query}`);
  }

  /** Say something to the planner; `questionKey` names the card it is about. */
  say(planId: string, text: string, questionKey?: string | null): Promise<{ readonly message: PlanMessageJson; readonly turn: PlanTurnJson }> {
    const body = questionKey === undefined || questionKey === null ? { text } : { text, questionKey };
    return this.request('POST', `/${encodeURIComponent(planId)}/messages`, body);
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
  async addNote(planId: string, text: string, on: PlanNoteOnJson): Promise<PlanNoteJson> {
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

  /** Run a turn for every message still owed (`nothing_owed` if none is). */
  async retry(planId: string): Promise<PlanTurnJson> {
    return (await this.request<{ turn: PlanTurnJson }>('POST', `/${encodeURIComponent(planId)}/messages/retry`)).turn;
  }

  /** The managed repositories a plan can be tied to, read from the board's
   * repository overview (its row key is the repository's name). */
  /** The newest version's build plan as GC would hand it over, and what
   * each heist is now. */
  async build(planId: string): Promise<PlanBuildJson> {
    return (await this.request<{ build: PlanBuildJson }>('GET', `/${encodeURIComponent(planId)}/build`)).build;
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
    });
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

  private note(planId: string, note: string): string {
    return `/${encodeURIComponent(planId)}/notes/${encodeURIComponent(note)}`;
  }

  private card(planId: string, key: string): string {
    return `/${encodeURIComponent(planId)}/questions/${encodeURIComponent(key)}`;
  }

  private request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    return this.fetchJson(method, `${PREFIX}${path}`, body);
  }

  private url(path: string): string {
    return `${this.options.secure === false ? 'http' : 'https'}://${this.options.host}${path}`;
  }

  private async fetchJson<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.url(path), {
        method,
        headers: {
          authorization: `Bearer ${this.options.token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 30_000),
      });
    } catch (error) {
      throw unreachable(error);
    }
    if (!response.ok) throw await refusal(response);
    try {
      return (await response.json()) as T;
    } catch (error) {
      throw new PlanClientError('plan_unreachable', `The answer could not be read: ${String(error)}`, response.status);
    }
  }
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
    return { type: 'turn', state, partial: typeof value['partial'] === 'string' ? value['partial'] : '' };
  }
  if (name === 'delta') return typeof value['text'] === 'string' ? { type: 'delta', text: value['text'] } : null;
  if (name === 'tool') return { type: 'tool', name: typeof value['name'] === 'string' ? value['name'] : '' };
  if (name === 'plan') return { type: 'plan' };
  return null;
}
