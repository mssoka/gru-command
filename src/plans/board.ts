/**
 * Native decision boards (#745, docs/PLAN-ROOM.md "Decision boards"): the
 * shapes, bounds, parsers and history fold shared by the ledger, the build
 * hand-off, the plan page and the mock. Pure, with no Node import, so the web
 * bundle and the server read a board the same way.
 *
 * A board is still a plan question: an `options` card whose `card.board` names
 * the heists its choice releases (`releases`). Its options carry a short
 * `tradeoffs` line beside what choosing them means. Nothing here is a ledger
 * table or a media store: pictures are the plan's existing Pictures, pinned
 * by key and version, and history is append-only `events`.
 */

/** A board card's options: two to four, as any options card. */
export const PLAN_BOARD_OPTIONS_MIN = 2;
export const PLAN_BOARD_OPTIONS_MAX = 4;
/** The heists a board's choice may release, at most. */
export const PLAN_BOARD_RELEASES_MAX = 12;
/** What choosing an option gives up, in the planner's words. */
export const PLAN_BOARD_TRADEOFFS_MAX_CHARS = 300;
/** A board decision's note: the same bound as any answer's note. */
export const PLAN_BOARD_DECISION_NOTE_MAX_CHARS = 1_000;
/** Pictures one heist may post to its plan's board. */
export const JOB_PICTURES_MAX = 12;
export const JOB_PICTURE_BYTES_MAX = 80_000_000;
/** The newest history entries an opened board returns. */
export const BOARD_HISTORY_MAX = 20;

export const PLAN_BOARD_PUBLISHED = 'plan.board.published';

import { hasRefusedReasonChars } from '../notifications/owner-language.js';

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/u;

/** The card-side shape of a board: the released heists, by build-plan key. */
export interface PlanBoardRef {
  readonly releases: readonly string[];
}

export interface PlanBoardOptionSnapshot {
  readonly id: string;
  readonly label: string;
  readonly consequence: string;
  readonly tradeoffs?: string;
  readonly pictures?: readonly string[];
}

export interface PlanBoardCardSnapshot {
  readonly question: string;
  readonly context: string;
  readonly tag: string | null;
  readonly options: readonly PlanBoardOptionSnapshot[];
  readonly recommendedOption: string;
  readonly recommendation: string;
  readonly pictures?: readonly string[];
}

/** Who published a board: the planner (Margo, or Gru for her) or a heist's
 * minion with its own job token. */
export type PlanBoardPublisher =
  | { readonly kind: 'planner' }
  | { readonly kind: 'heist'; readonly jobId: string; readonly heist: string };

/** `plan.board.published` as stored: text and pinned picture refs only, never
 * bytes, base64 or HTML. */
export interface PlanBoardPublished {
  readonly planId: string;
  readonly key: string;
  readonly cardRevision: number;
  readonly by: PlanBoardPublisher;
  readonly releases: readonly string[];
  readonly card: PlanBoardCardSnapshot;
  readonly at: string;
}

/** One board waiting for the owner, as FOR YOU's one row per plan carries it:
 * metadata only, no card text beyond its question. */
export interface PlanBoardSummary {
  readonly key: string;
  readonly question: string;
  readonly optionCount: number;
  readonly recommendedLabel: string;
  readonly askedAt: string;
  /** How many heists approving the board releases (`board.releases`), 0 to
   * `PLAN_BOARD_RELEASES_MAX`: the row says what approving does with it. */
  readonly releaseCount: number;
}

/** What the owner chooses on a board and sends with one approval. */
export interface PlanBoardDecisionChoice {
  readonly key: string;
  readonly optionId: string;
  readonly note: string | null;
  readonly cardRevision: number;
}

/** A pending board choice applied to a build source before it is answered:
 * previews and briefings read the same source the approval's transaction
 * will record (#745). */
export interface PendingBoardChoice {
  readonly key: string;
  readonly optionId: string;
  readonly note: string | null;
}

/** The board choice recorded on `plan.build-approved`. */
export interface PlanBoardApprovalDecision {
  readonly key: string;
  readonly optionId: string;
  readonly note: string | null;
  readonly says: string;
}

/** One board history entry: a published snapshot, the owner's answer, or the
 * approval that carried a decision. */
export type PlanBoardHistoryEntry =
  | {
    readonly kind: 'published';
    readonly at: string;
    readonly cardRevision: number;
    readonly by: PlanBoardPublisher;
    readonly releases: readonly string[];
    readonly card: PlanBoardCardSnapshot;
  }
  | {
    readonly kind: 'answered';
    readonly at: string;
    readonly cardRevision: number;
    readonly by: 'owner' | 'planner';
    readonly optionId: string | null;
    readonly note: string | null;
    readonly says: string;
    readonly changed: boolean;
  }
  | {
    readonly kind: 'approved';
    readonly at: string;
    readonly approvalId: string;
    readonly optionId: string;
    readonly note: string | null;
    readonly says: string;
  };

/** A refused board operation, by a stable name a caller branches on. */
export type PlanBoardErrorCode =
  | 'plan_board_job'
  | 'plan_board_ended'
  | 'plan_board_not_plan'
  | 'plan_board_invalid'
  | 'plan_board_releases'
  | 'plan_board_owned';

const PLAN_BOARD_ERROR_STATUS: Readonly<Record<PlanBoardErrorCode, number>> = {
  plan_board_job: 404,
  plan_board_ended: 409,
  plan_board_not_plan: 409,
  plan_board_invalid: 400,
  plan_board_releases: 409,
  plan_board_owned: 409,
};

export class PlanBoardError extends Error {
  readonly status: number;
  constructor(readonly code: PlanBoardErrorCode, message: string) {
    super(message);
    this.name = 'PlanBoardError';
    this.status = PLAN_BOARD_ERROR_STATUS[code];
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSlug(value: unknown): value is string {
  return typeof value === 'string' && SLUG.test(value);
}

/** Whether a card is a board: an options card carrying `card.board`. */
export function isBoardCard(card: { readonly kind?: string; readonly board?: unknown } | null | undefined): boolean {
  return card !== null && card !== undefined && card.kind === 'options' && isRecord(card.board);
}

/** The released heist keys of a card, or [] when it is not a board. */
export function boardReleasesOf(card: { readonly kind?: string; readonly board?: unknown } | null | undefined): readonly string[] {
  if (!isBoardCard(card)) return [];
  const releases = (card as { readonly board?: { readonly releases?: unknown } }).board?.releases;
  return Array.isArray(releases) && releases.every((key) => isSlug(key)) ? releases as readonly string[] : [];
}

/** A `releases` list read strictly: lowercase slugs, at most
 * `PLAN_BOARD_RELEASES_MAX`, each once. Returns why it is wrong, or null. */
export function boardReleasesProblem(value: unknown): string | null {
  if (!Array.isArray(value)) return `must list the heists the choice releases, by key (at most ${PLAN_BOARD_RELEASES_MAX})`;
  if (value.length > PLAN_BOARD_RELEASES_MAX) return `has ${value.length} releases; at most ${PLAN_BOARD_RELEASES_MAX} heists are released by one choice`;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isSlug(entry)) return 'must list lowercase slug heist keys (a-z, 0-9, hyphen)';
    if (seen.has(entry)) return `names "${entry}" twice`;
    seen.add(entry);
  }
  return null;
}

/** `releases` read: the list, or why it is wrong. */
export function readBoardReleases(value: unknown): { readonly ok: readonly string[] } | { readonly no: string } {
  const problem = boardReleasesProblem(value);
  return problem === null ? { ok: value as readonly string[] } : { no: problem };
}

/** Release keys that are not heists of `heists`, in the list's order. */
export function unknownBoardReleases(releases: readonly string[], heists: readonly string[]): readonly string[] {
  const known = new Set(heists);
  return releases.filter((key) => !known.has(key));
}

/** The strict shape of an approval body's `decision`, before the route reads
 * the plan: `{key, optionId, note?, cardRevision}`. */
export function parseBoardDecision(value: unknown): { readonly ok: PlanBoardDecisionChoice } | { readonly no: string } {
  if (!isRecord(value)) return { no: 'decision names the board choice: {key, optionId, note?, cardRevision}' };
  const unknown = Object.keys(value).find((key) => !['key', 'optionId', 'note', 'cardRevision'].includes(key));
  if (unknown !== undefined) return { no: `decision has an unknown field "${unknown}" (allowed: key, optionId, note, cardRevision)` };
  const key = value['key'];
  const optionId = value['optionId'];
  if (!isSlug(key)) return { no: 'decision.key must be the card key of an open board, a lowercase slug (a-z, 0-9, hyphen), at most 64 characters' };
  if (!isSlug(optionId)) return { no: 'decision.optionId must be the id of one of the board\'s options, a lowercase slug' };
  const cardRevision = value['cardRevision'];
  if (typeof cardRevision !== 'number' || !Number.isInteger(cardRevision) || cardRevision < 1) {
    return { no: 'decision.cardRevision must be the whole number the board was shown with' };
  }
  const rawNote = value['note'];
  if (rawNote !== undefined && rawNote !== null && typeof rawNote !== 'string') return { no: 'decision.note must be a string' };
  let note: string | null = null;
  if (typeof rawNote === 'string') {
    const normal = rawNote.replaceAll('\r\n', '\n');
    if (hasRefusedReasonChars(normal)) return { no: 'decision.note must not contain control or text-direction characters' };
    const trimmed = normal.trim();
    if (trimmed !== '') {
      if (trimmed.length > PLAN_BOARD_DECISION_NOTE_MAX_CHARS) return { no: `decision.note must be at most ${PLAN_BOARD_DECISION_NOTE_MAX_CHARS} characters` };
      note = trimmed;
    }
  }
  return { ok: { key, optionId, note, cardRevision } };
}

/** The board snapshot a `plan.board.published` event carries from a card. */
export function boardCardSnapshot(card: {
  readonly question: string;
  readonly context: string;
  readonly tag: string | null;
  readonly options: readonly { readonly id: string; readonly label: string; readonly consequence: string; readonly tradeoffs?: string; readonly pictures?: readonly string[] }[];
  readonly recommendedOption: string | null;
  readonly recommendation: string | null;
  readonly pictures?: readonly string[];
}): PlanBoardCardSnapshot {
  if (card.recommendedOption === null || card.recommendation === null) {
    throw new Error('a board card has no recommendedOption and recommendation to snapshot');
  }
  return {
    question: card.question,
    context: card.context,
    tag: card.tag,
    options: card.options.map((option) => ({
      id: option.id,
      label: option.label,
      consequence: option.consequence,
      ...(option.tradeoffs === undefined ? {} : { tradeoffs: option.tradeoffs }),
      ...(option.pictures === undefined ? {} : { pictures: [...option.pictures] }),
    })),
    recommendedOption: card.recommendedOption,
    recommendation: card.recommendation,
    ...(card.pictures === undefined ? {} : { pictures: [...card.pictures] }),
  };
}

/** A stored board card snapshot read back strictly, or null (never shown). */
export function readBoardCardSnapshot(value: unknown): PlanBoardCardSnapshot | null {
  if (!isRecord(value)) return null;
  const { question, context, tag, options, recommendedOption, recommendation, pictures } = value;
  if (typeof question !== 'string' || question === '' || question.length > 300 || typeof context !== 'string' || context === '' || context.length > 600) return null;
  if (tag !== null && (typeof tag !== 'string' || tag === '' || tag.length > 40)) return null;
  if (!Array.isArray(options) || options.length < PLAN_BOARD_OPTIONS_MIN || options.length > PLAN_BOARD_OPTIONS_MAX) return null;
  const seen = new Set<string>();
  const opts: PlanBoardOptionSnapshot[] = [];
  for (const option of options) {
    if (!isRecord(option)) return null;
    const { id, label, consequence, tradeoffs, pictures: optionPictures } = option;
    if (!isSlug(id) || seen.has(id) || typeof label !== 'string' || label === '' || label.length > 120 || typeof consequence !== 'string' || consequence === '' || consequence.length > 400) return null;
    if (tradeoffs !== undefined && (typeof tradeoffs !== 'string' || tradeoffs === '' || tradeoffs.length > PLAN_BOARD_TRADEOFFS_MAX_CHARS)) return null;
    if (optionPictures !== undefined && (!Array.isArray(optionPictures) || optionPictures.length === 0 || optionPictures.some((ref) => typeof ref !== 'string' || ref === ''))) return null;
    seen.add(id);
    opts.push({
      id, label, consequence,
      ...(tradeoffs === undefined ? {} : { tradeoffs }),
      ...(optionPictures === undefined ? {} : { pictures: optionPictures as readonly string[] }),
    });
  }
  if (typeof recommendedOption !== 'string' || !seen.has(recommendedOption) || typeof recommendation !== 'string' || recommendation === '' || recommendation.length > 300) return null;
  if (pictures !== undefined && (!Array.isArray(pictures) || pictures.length === 0 || pictures.some((ref) => typeof ref !== 'string' || ref === ''))) return null;
  return {
    question, context, tag: tag ?? null, options: opts, recommendedOption, recommendation,
    ...(pictures === undefined ? {} : { pictures: pictures as readonly string[] }),
  };
}

/** One stored `plan.board.published` event read back; null when the payload
 * does not read as GC writes them (never shown as history). */
export function readBoardPublished(payload: unknown, ts: string): PlanBoardPublished | null {
  if (!isRecord(payload)) return null;
  const { planId, key, cardRevision, by, releases, card } = payload;
  if (typeof planId !== 'string' || planId === '' || !isSlug(key)) return null;
  if (typeof cardRevision !== 'number' || !Number.isSafeInteger(cardRevision) || cardRevision < 1) return null;
  let publisher: PlanBoardPublisher;
  if (isRecord(by) && by['kind'] === 'planner' && Object.keys(by).length === 1) {
    publisher = { kind: 'planner' };
  } else if (isRecord(by) && by['kind'] === 'heist' && typeof by['jobId'] === 'string' && by['jobId'] !== '' && typeof by['heist'] === 'string' && by['heist'] !== '') {
    publisher = { kind: 'heist', jobId: by['jobId'], heist: by['heist'] };
  } else return null;
  const parsedReleases = readBoardReleases(releases);
  if ('no' in parsedReleases) return null;
  const parsedCard = readBoardCardSnapshot(card);
  if (parsedCard === null) return null;
  return { planId, key, cardRevision, by: publisher, releases: parsedReleases.ok, card: parsedCard, at: ts };
}

/** The answer a `plan.question.answered` event records for a board. */
function readBoardAnswered(event: { readonly kind: string; readonly payload: unknown; readonly ts: string }, key: string): PlanBoardHistoryEntry | null {
  if (event.kind !== 'plan.question.answered' || !isRecord(event.payload)) return null;
  const p = event.payload;
  if (p['key'] !== key) return null;
  const answer = p['answer'];
  const optionId = isRecord(answer) && answer['kind'] === 'option' && typeof answer['optionId'] === 'string' ? answer['optionId'] : null;
  const note = p['note'] === null || p['note'] === undefined ? null : typeof p['note'] === 'string' ? p['note'] : null;
  const cardRevision = typeof p['cardRevision'] === 'number' && Number.isSafeInteger(p['cardRevision']) && p['cardRevision'] >= 1 ? p['cardRevision'] : null;
  const says = typeof p['says'] === 'string' && p['says'] !== '' ? p['says'] : null;
  const by = p['by'] === 'planner' ? 'planner' : p['by'] === 'owner' ? 'owner' : null;
  if (cardRevision === null || says === null || by === null) return null;
  return { kind: 'answered', at: event.ts, cardRevision, by, optionId, note, says, changed: p['changed'] === true };
}

/** The board decision an approval event records. */
function readBoardApproved(event: { readonly kind: string; readonly payload: unknown; readonly ts: string }, key: string): PlanBoardHistoryEntry | null {
  if (event.kind !== 'plan.build-approved' || !isRecord(event.payload)) return null;
  const p = event.payload;
  const approvalId = p['approvalId'];
  const decision = p['boardDecision'];
  if (typeof approvalId !== 'string' || approvalId === '' || !isRecord(decision) || decision['key'] !== key) return null;
  const optionId = decision['optionId'];
  const note = decision['note'] === null || decision['note'] === undefined ? null : typeof decision['note'] === 'string' ? decision['note'] : null;
  const says = decision['says'];
  if (typeof optionId !== 'string' || optionId === '' || typeof says !== 'string' || says === '') return null;
  return { kind: 'approved', at: event.ts, approvalId, optionId, note, says };
}

/** A board's history from its plan's events, bounded to the newest
 * `BOARD_HISTORY_MAX` entries. Only called when the owner opens history. */
export function foldBoardHistory(events: readonly { readonly kind: string; readonly payload: unknown; readonly ts: string }[], key: string): readonly PlanBoardHistoryEntry[] {
  const entries: PlanBoardHistoryEntry[] = [];
  for (const event of events) {
    if (event.kind === PLAN_BOARD_PUBLISHED) {
      const read = readBoardPublished(event.payload, event.ts);
      if (read === null || read.key !== key) continue;
      entries.push({
        kind: 'published', at: read.at, cardRevision: read.cardRevision, by: read.by,
        releases: read.releases, card: read.card,
      });
      continue;
    }
    if (event.kind === 'plan.question.answered') {
      const read = readBoardAnswered(event, key);
      if (read !== null) entries.push(read);
      continue;
    }
    if (event.kind === 'plan.build-approved') {
      const read = readBoardApproved(event, key);
      if (read !== null) entries.push(read);
    }
  }
  return entries.slice(-BOARD_HISTORY_MAX);
}

/** The FOR YOU summary of one waiting board card, metadata only. */
export function boardSummaryOf(question: {
  readonly key: string;
  readonly status?: string;
  readonly askedAt: string;
  readonly card: {
    readonly kind?: string;
    readonly question: string;
    readonly options: readonly { readonly id: string; readonly label: string }[];
    readonly recommendedOption: string | null;
    readonly board?: unknown;
  };
}): PlanBoardSummary | null {
  if (question.status !== undefined && question.status !== 'open') return null;
  if (!isBoardCard(question.card)) return null;
  if (question.card.options.length < PLAN_BOARD_OPTIONS_MIN || question.card.options.length > PLAN_BOARD_OPTIONS_MAX) return null;
  const recommendedLabel = question.card.options.find((option) => option.id === question.card.recommendedOption)?.label ?? question.card.recommendedOption ?? '';
  return {
    key: question.key,
    question: question.card.question,
    optionCount: question.card.options.length,
    recommendedLabel,
    askedAt: question.askedAt,
    releaseCount: boardReleasesOf(question.card).length,
  };
}

/** The one board summary a plan carries to FOR YOU: its first waiting board
 * card, or undefined when none waits. */
export function boardSummaryOfPlan(questions: readonly Parameters<typeof boardSummaryOf>[0][]): PlanBoardSummary | undefined {
  for (const question of questions) {
    const summary = boardSummaryOf(question);
    if (summary !== null) return summary;
  }
  return undefined;
}

/** Whether a `plan.build-approved` event's boardDecision reads as GC writes
 * it; null when absent or malformed. */
export function readBoardApprovalDecision(value: unknown): PlanBoardApprovalDecision | null {
  if (value === undefined) return null;
  if (!isRecord(value)) throw new Error('a plan.build-approved event has malformed boardDecision');
  const unknown = Object.keys(value).find((key) => !['key', 'optionId', 'note', 'says'].includes(key));
  if (unknown !== undefined) throw new Error('a plan.build-approved event has malformed boardDecision');
  const { key, optionId, note, says } = value;
  if (!isSlug(key) || !isSlug(optionId) || typeof says !== 'string' || says === '') throw new Error('a plan.build-approved event has malformed boardDecision');
  if (note !== undefined && note !== null && (typeof note !== 'string' || note === '')) throw new Error('a plan.build-approved event has malformed boardDecision');
  return { key, optionId, note: note === undefined || note === null ? null : note, says };
}

/** One board history entry read back strictly (#745), or false when it is not
 * a shape GC writes (a malformed route answer is never shown). */
export function isPlanBoardHistoryEntry(value: unknown): value is PlanBoardHistoryEntry {
  if (!isRecord(value)) return false;
  const at = value['at'];
  if (typeof at !== 'string' || at === '') return false;
  const keysAre = (kind: string, allowed: readonly string[]): boolean => value['kind'] === kind && Object.keys(value).every((field) => allowed.includes(field));
  if (keysAre('published', ['kind', 'at', 'cardRevision', 'by', 'releases', 'card'])) {
    const { cardRevision, by, releases, card } = value;
    if (typeof cardRevision !== 'number' || !Number.isSafeInteger(cardRevision) || cardRevision < 1) return false;
    let publisher: PlanBoardPublisher;
    if (isRecord(by) && by['kind'] === 'planner' && Object.keys(by).length === 1) publisher = { kind: 'planner' };
    else if (isRecord(by) && by['kind'] === 'heist' && typeof by['jobId'] === 'string' && by['jobId'] !== '' && typeof by['heist'] === 'string' && by['heist'] !== '') publisher = { kind: 'heist', jobId: by['jobId'], heist: by['heist'] };
    else return false;
    const readReleases = readBoardReleases(releases);
    return 'no' in readReleases ? false : readBoardCardSnapshot(card) !== null && publisher !== null;
  }
  if (keysAre('answered', ['kind', 'at', 'cardRevision', 'by', 'optionId', 'note', 'says', 'changed'])) {
    const { cardRevision, by, optionId, note, says, changed } = value;
    if (typeof cardRevision !== 'number' || !Number.isSafeInteger(cardRevision) || cardRevision < 1) return false;
    if (by !== 'owner' && by !== 'planner') return false;
    if (optionId !== null && !isSlug(optionId)) return false;
    if (note !== null && (typeof note !== 'string' || note.length > PLAN_BOARD_DECISION_NOTE_MAX_CHARS)) return false;
    return typeof says === 'string' && says !== '' && typeof changed === 'boolean';
  }
  if (keysAre('approved', ['kind', 'at', 'approvalId', 'optionId', 'note', 'says'])) {
    const { approvalId, optionId, note, says } = value;
    if (typeof approvalId !== 'string' || approvalId === '') return false;
    if (!isSlug(optionId) || typeof says !== 'string' || says === '') return false;
    return note === null || (typeof note === 'string' && note.length <= PLAN_BOARD_DECISION_NOTE_MAX_CHARS);
  }
  return false;
}

/** A `GET /api/plans/:id/boards/:key/history` answer: a bounded list of whole
 * entries. */
export function isPlanBoardHistoryResponse(value: unknown): value is { readonly entries: readonly PlanBoardHistoryEntry[] } {
  return isRecord(value) && Array.isArray(value['entries']) && value['entries'].length <= BOARD_HISTORY_MAX && value['entries'].every(isPlanBoardHistoryEntry);
}
