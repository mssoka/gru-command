import { hasRefusedReasonChars, hasVisibleCharacters, invisibleCharacterIn, SOFT_HYPHEN } from '../notifications/owner-language.js';
import type { BlueprintDocument } from './blueprint-doc.js';
import { notePartName, notePartText, PLAN_NOTE_PARTS, quoteStarts, type PlanNotePart } from './notes.js';

/**
 * Challenge (#693 phase 4, docs/PLAN-ROOM.md "Challenge"). The owner asks
 * readers to challenge the latest version of the Blueprint: one to three
 * fresh, read-only sessions, as many as the plan's stakes call for, each
 * reading it as someone else would (the skeptic, someone new, the person
 * it is for). A reader sees the version, the decisions and the repository,
 * never the conversation or the owner's notes, and has no network. Each
 * submits at most four findings, each on one part of that version, quoting
 * its words or not. The owner sorts every finding: sent on to Margo as a
 * note in the tray, or not a problem.
 *
 * A run is `plan.helper.*` events, never rows: this module folds them into
 * what the plan's view shows (`helpers`), and checks a reader's findings
 * against the version it read. It is pure, so the page imports it too. The
 * sessions themselves run in src/plans/helpers.ts.
 */

/** The readers a Challenge can ask, in the order they are added. */
export const CHALLENGE_READERS = ['skeptic', 'newcomer', 'audience'] as const;
export type ChallengeReader = (typeof CHALLENGE_READERS)[number];

/** Who each reader is, as the owner reads it. */
export const CHALLENGE_READER_NAMES: Readonly<Record<ChallengeReader, string>> = {
  skeptic: 'The skeptic',
  newcomer: 'Someone new',
  audience: 'The person it is for',
};

/** The key of the card that asks the plan's stakes (roles/margo.md), and
 * its options' ids: how many readers each one asks for. */
export const PLAN_STAKES_KEY = 'stakes';
export const PLAN_STAKES_READERS: Readonly<Record<string, number>> = { hobby: 1, internal: 2, launch: 3 };

/**
 * The readers for a plan's stakes, the option id its stakes card was
 * answered with: one for a hobby, two for internal use, three for a launch.
 * Unanswered, answered in the owner's own words or with another option, it
 * is one: a Challenge costs no more than the plan says it is worth.
 */
export function challengeReaders(stakes: string | null): readonly ChallengeReader[] {
  const count = stakes === null ? 1 : PLAN_STAKES_READERS[stakes] ?? 1;
  return CHALLENGE_READERS.slice(0, count);
}

/** How much a finding weighs: `sink` could sink the plan, `look` is worth a look. */
export const FINDING_WEIGHTS = ['sink', 'look'] as const;
export type FindingWeight = (typeof FINDING_WEIGHTS)[number];
export const FINDING_WEIGHT_WORDS: Readonly<Record<FindingWeight, string>> = { sink: 'could sink it', look: 'worth a look' };

/** At most this many findings from one reader. */
export const FINDINGS_PER_READER = 4;
/** A finding's words, at most. */
export const FINDING_SAYS_MAX_CHARS = 600;
/** The words a finding quotes, at most: one line of a part. */
export const FINDING_QUOTE_MAX_CHARS = 300;
/** How long one reader may read before it is stopped. */
export const CHALLENGE_READER_MS = 8 * 60_000;

/** How a reader ended: it submitted (`done`, with no findings when it found
 * nothing), the owner stopped it or GC restarted (`stopped`), it ended
 * without submitting or its session failed (`failed`), a usage limit
 * stopped it (`limit`), or it ran out of time (`timeout`). */
export const HELPER_OUTCOMES = ['done', 'stopped', 'failed', 'limit', 'timeout'] as const;
export type HelperOutcome = (typeof HELPER_OUTCOMES)[number];

/** Where a reader is: waiting to start, reading, or ended. */
export type HelperReaderState = 'waiting' | 'reading' | HelperOutcome;

/** What a waiting reader waits for, once it has to: a free place for its
 * session (`place`, the factory's sessions are all taken), or a review turn
 * from the pacing gate, with Perkins's reviews in front of it (`reviews`) or
 * only other readers (`turn`). A reader that waits for neither is starting. */
export const HELPER_WAITS = ['place', 'reviews', 'turn'] as const;
export type HelperWait = (typeof HELPER_WAITS)[number];

export const PLAN_HELPER_KINDS = ['challenge'] as const;
export type PlanHelperKind = (typeof PLAN_HELPER_KINDS)[number];

export const PLAN_HELPER_ID = /^H[1-9][0-9]{0,5}$/;
export const PLAN_FINDING_ID = /^F[1-9][0-9]{0,5}$/;

/** What a finding is on: one part of the version the reader read, its
 * words or the part as a whole (`quote` null). */
export interface PlanFindingOn {
  readonly part: PlanNotePart;
  readonly key: string;
  readonly quote: string | null;
  /** Which time the words show in the part, from 1; null exactly when `quote` is. */
  readonly occurrence: number | null;
}

/** How the owner sorted a finding: sent on as a note in the tray, or not a problem. */
export interface PlanFindingSorted {
  readonly how: 'note' | 'dropped';
  /** The note it became; null when dropped. */
  readonly note: string | null;
  readonly at: string;
}

export interface PlanFinding {
  readonly id: string;
  readonly reader: ChallengeReader;
  readonly weight: FindingWeight;
  readonly says: string;
  readonly on: PlanFindingOn;
  /** Null until the owner sorts it. */
  readonly sorted: PlanFindingSorted | null;
}

export interface PlanHelperReader {
  readonly reader: ChallengeReader;
  readonly state: HelperReaderState;
  /** What a `waiting` reader waits for; null while it is only starting,
   * and once it reads or ended. */
  readonly waits: HelperWait | null;
  /** Why it ended as it did, in plain words (a usage limit's own words
   * about when it resets, or what failed); null when there is nothing to say. */
  readonly detail: string | null;
  readonly endedAt: string | null;
}

export interface PlanHelperRun {
  readonly id: string;
  readonly kind: PlanHelperKind;
  /** The version the readers read. */
  readonly revision: number;
  readonly startedAt: string;
  readonly readers: readonly PlanHelperReader[];
  /** Every finding, in the order the readers submitted them. */
  readonly findings: readonly PlanFinding[];
  /** True while a reader has not ended. */
  readonly running: boolean;
}

/** A finding as a reader submits it, before GC numbers it. */
export interface FindingDraft {
  readonly weight: FindingWeight;
  readonly says: string;
  readonly on: PlanFindingOn;
}

/** A submission GC refuses: every problem, so the reader can submit again. */
export type FindingCheck =
  | { readonly ok: true; readonly findings: readonly FindingDraft[] }
  | { readonly ok: false; readonly problems: readonly string[] };

type Raw = Record<string, unknown>;

function isRaw(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What is wrong with words a reader wrote, by the rule Margo's own text
 * keeps (`plannerText`, src/ledger/plans.ts): no invisible or
 * text-direction character (named), no control character or line
 * separator, a line break only where `lines` allows one, and something the
 * owner can see. Null when they are fine. A reader's words reach the
 * owner's card and Margo's prompt, so they are held to her rule, not
 * looser.
 */
export function textProblem(text: string, lines: boolean): string | null {
  const invisible = invisibleCharacterIn(text);
  if (invisible !== null) return `has ${invisible}: invisible and text-direction characters change what the owner reads, so leave it out`;
  if (hasRefusedReasonChars(text)) return lines ? 'must have no control characters or line separators: break lines with a plain line break' : 'must have no control characters or line separators';
  if (!lines && text.includes('\n')) return 'must be words of one line';
  if (!hasVisibleCharacters(text)) return 'must have words the owner can see';
  return null;
}

/**
 * Checks what a reader submitted (`{findings: [...]}`) against the version
 * it read: at most `FINDINGS_PER_READER`, each with a weight, its words
 * (one paragraph of plain text, `FINDING_SAYS_MAX_CHARS` at most) and the
 * part it is on, which that version has. Quoted words must show in the part
 * as the page shows it (`notePartText`), the time they show given by
 * `occurrence` (1 when left out). Every problem is listed.
 */
export function checkFindings(doc: BlueprintDocument, input: unknown): FindingCheck {
  const problems: string[] = [];
  if (!isRaw(input) || !Array.isArray(input['findings'])) return { ok: false, problems: ['send {"findings": [...]}: a list of at most 4 findings, empty when you found nothing'] };
  const unknown = Object.keys(input).filter((key) => key !== 'findings');
  if (unknown.length > 0) problems.push(`unknown fields ${unknown.map((key) => `"${key}"`).join(', ')}: send only "findings"`);
  const list = input['findings'] as unknown[];
  if (list.length > FINDINGS_PER_READER) problems.push(`${list.length} findings: send the ${FINDINGS_PER_READER} that matter most`);
  const findings: FindingDraft[] = [];
  list.slice(0, FINDINGS_PER_READER).forEach((item, index) => {
    const at = `finding ${index + 1}`;
    if (!isRaw(item)) {
      problems.push(`${at} must be an object with weight, says, part, key and, for words, quote`);
      return;
    }
    const extra = Object.keys(item).filter((key) => !['weight', 'says', 'part', 'key', 'quote', 'occurrence'].includes(key));
    if (extra.length > 0) problems.push(`${at} has unknown fields ${extra.map((key) => `"${key}"`).join(', ')}`);
    const { weight, says, part, key } = item;
    const before = problems.length;
    if (typeof weight !== 'string' || !(FINDING_WEIGHTS as readonly string[]).includes(weight)) problems.push(`${at}: weight must be "sink" (could sink the plan) or "look" (worth a look)`);
    // As Margo's text: CRLF read as a line break, soft hyphens taken out.
    const words = typeof says === 'string' ? says.replaceAll('\r\n', '\n').replaceAll(SOFT_HYPHEN, '').trim() : '';
    const wrong = textProblem(words, true);
    if (words === '') problems.push(`${at}: says must be what you found, in plain words`);
    else if (words.length > FINDING_SAYS_MAX_CHARS) problems.push(`${at}: says is ${words.length} characters; keep it to ${FINDING_SAYS_MAX_CHARS}`);
    else if (wrong !== null) problems.push(`${at}: says ${wrong}`);
    if (typeof part !== 'string' || !(PLAN_NOTE_PARTS as readonly string[]).includes(part)) {
      problems.push(`${at}: part must be one of ${PLAN_NOTE_PARTS.join(', ')}`);
      return;
    }
    if (typeof key !== 'string' || key === '') {
      problems.push(`${at}: key must name the ${part} (as the list of parts gives it)`);
      return;
    }
    const shown = notePartText(doc, part as PlanNotePart, key);
    const where = notePartName(part as PlanNotePart, key);
    if (shown === undefined) {
      problems.push(`${at}: this version has no ${where}`);
      return;
    }
    let on: PlanFindingOn = { part: part as PlanNotePart, key, quote: null, occurrence: null };
    const quote = item['quote'];
    if (quote !== undefined && quote !== null) {
      if (typeof quote !== 'string' || quote.trim() === '' || quote !== quote.trim() || textProblem(quote, false) !== null || quote.length > FINDING_QUOTE_MAX_CHARS) {
        problems.push(`${at}: quote must be words of one line of ${where}, exactly as given, with no space before or after them (${FINDING_QUOTE_MAX_CHARS} characters at most)`);
        return;
      }
      const times = shown === null ? 0 : quoteStarts(shown, quote).length;
      const occurrence = item['occurrence'] ?? 1;
      if (times === 0) problems.push(`${at}: the words "${quote}" are not in ${where} as given: quote them exactly, or leave quote out for the part as a whole`);
      else if (typeof occurrence !== 'number' || !Number.isInteger(occurrence) || occurrence < 1 || occurrence > times) {
        problems.push(`${at}: occurrence says which time the words show in ${where}, from 1 to ${times}`);
      } else on = { ...on, quote, occurrence };
    } else if (item['occurrence'] !== undefined && item['occurrence'] !== null) {
      problems.push(`${at}: occurrence goes with quoted words, and this finding quotes none`);
    }
    if (problems.length === before) findings.push({ weight: weight as FindingWeight, says: words, on });
  });
  return problems.length === 0 ? { ok: true, findings } : { ok: false, problems };
}

export const PLAN_HELPER_EVENT_KINDS = [
  'plan.helper.started',
  'plan.helper.waiting',
  'plan.helper.reading',
  'plan.helper.ended',
  'plan.helper.sorted',
] as const;
export type PlanHelperEventKind = (typeof PLAN_HELPER_EVENT_KINDS)[number];

/** One `plan.helper.*` event as the ledger stored it, in order. */
export interface PlanHelperEvent {
  readonly seq: number;
  readonly kind: string;
  readonly payload: unknown;
}

/** A stored helper event that does not read as GC writes them. */
export class PlanHelperEventError extends Error {
  constructor(seq: number, detail: string) {
    super(`plan helper event ${seq} ${detail}; the events table holds a helper run GC did not write`);
    this.name = 'PlanHelperEventError';
  }
}

function field(event: PlanHelperEvent, raw: Raw, name: string): string {
  const value = raw[name];
  if (typeof value !== 'string') throw new PlanHelperEventError(event.seq, `has no "${name}"`);
  return value;
}

function oneOf<T extends string>(event: PlanHelperEvent, raw: Raw, name: string, allowed: readonly T[]): T {
  const value = field(event, raw, name);
  if (!(allowed as readonly string[]).includes(value)) throw new PlanHelperEventError(event.seq, `has "${name}" "${value}"`);
  return value as T;
}

function whole(event: PlanHelperEvent, raw: Raw, name: string): number {
  const value = raw[name];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new PlanHelperEventError(event.seq, `has no whole "${name}"`);
  return value;
}

function findingOf(event: PlanHelperEvent, value: unknown, reader: ChallengeReader): PlanFinding {
  if (!isRaw(value)) throw new PlanHelperEventError(event.seq, 'holds a finding that is not an object');
  const on = value['on'];
  if (!isRaw(on)) throw new PlanHelperEventError(event.seq, 'holds a finding with no "on"');
  const quote = on['quote'] === null ? null : field(event, on, 'quote');
  return {
    id: field(event, value, 'id'),
    reader,
    weight: oneOf(event, value, 'weight', FINDING_WEIGHTS),
    says: field(event, value, 'says'),
    on: {
      part: oneOf(event, on, 'part', PLAN_NOTE_PARTS),
      key: field(event, on, 'key'),
      quote,
      occurrence: quote === null ? null : whole(event, on, 'occurrence'),
    },
    sorted: null,
  };
}

/**
 * A plan's helper runs from their `plan.helper.*` events, oldest first:
 * what the plan's view shows. Throws a `PlanHelperEventError` on an event
 * GC would not have written (a run started twice, a reader ended twice or
 * not in its run, a finding sorted twice): nothing is guessed.
 */
/** A helper event GC could not read: the run it names is left out. */
export interface PlanHelperUnreadable {
  readonly seq: number;
  /** The run it names; null when it names none GC can read. */
  readonly run: string | null;
  readonly error: PlanHelperEventError;
}

export interface PlanHelpersRead {
  readonly runs: readonly PlanHelperRun[];
  readonly unreadable: readonly PlanHelperUnreadable[];
}

function namedRun(payload: unknown): string | null {
  return isRaw(payload) && typeof payload['run'] === 'string' ? payload['run'] : null;
}

/**
 * A plan's helper runs from their `plan.helper.*` events, oldest first: what
 * the plan's view shows. An event GC would not have written (a run started
 * twice, a reader that was not asked, a field missing, a payload that is
 * not JSON) costs the run it names, not the plan: that run is left out, the
 * events after it that name it too, and the event is listed in
 * `unreadable`; nothing is guessed.
 */
export function readPlanHelpers(events: readonly PlanHelperEvent[]): PlanHelpersRead {
  const runs = new Map<string, PlanHelperRun>();
  const unreadable: PlanHelperUnreadable[] = [];
  const lost = new Set<string>();
  // Starts GC could not read, and so could not name: the first run an event
  // names that was never started is theirs, one run, counted once.
  const unnamedStarts: number[] = [];
  for (const event of events) {
    const name = namedRun(event.payload);
    if (name !== null && lost.has(name)) continue;
    if (name !== null && event.kind !== 'plan.helper.started' && !runs.has(name) && unnamedStarts.length > 0) {
      const at = unnamedStarts.shift()!;
      unreadable[at] = { ...unreadable[at]!, run: name };
      lost.add(name);
      continue;
    }
    try {
      applyHelperEvent(runs, event);
    } catch (error) {
      if (!(error instanceof PlanHelperEventError)) throw error;
      if (name === null && event.kind === 'plan.helper.started') unnamedStarts.push(unreadable.length);
      unreadable.push({ seq: event.seq, run: name, error });
      if (name !== null) {
        lost.add(name);
        runs.delete(name);
      }
    }
  }
  return { runs: [...runs.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))), unreadable };
}

/** `readPlanHelpers`, strictly: throws the first event's `PlanHelperEventError`. */
export function foldPlanHelpers(events: readonly PlanHelperEvent[]): readonly PlanHelperRun[] {
  const read = readPlanHelpers(events);
  const first = read.unreadable[0];
  if (first !== undefined) throw first.error;
  return read.runs;
}

function applyHelperEvent(runs: Map<string, PlanHelperRun>, event: PlanHelperEvent): void {
  const need = (event: PlanHelperEvent, id: string): PlanHelperRun => {
    const run = runs.get(id);
    if (run === undefined) throw new PlanHelperEventError(event.seq, `names run ${id}, which is not there`);
    return run;
  };
  const withReader = (event: PlanHelperEvent, run: PlanHelperRun, reader: ChallengeReader, allowed: readonly HelperReaderState[], next: PlanHelperReader): PlanHelperRun => {
    const found = run.readers.find((candidate) => candidate.reader === reader);
    if (found === undefined) throw new PlanHelperEventError(event.seq, `names the reader ${reader}, which run ${run.id} did not ask`);
    if (!allowed.includes(found.state)) throw new PlanHelperEventError(event.seq, `names the reader ${reader} of run ${run.id}, which is ${found.state}`);
    const readers = run.readers.map((candidate) => (candidate.reader === reader ? next : candidate));
    return { ...run, readers, running: readers.some((candidate) => candidate.endedAt === null) };
  };
  {
    if (!isRaw(event.payload)) throw new PlanHelperEventError(event.seq, 'has no payload');
    const raw = event.payload;
    const at = field(event, raw, 'at');
    switch (event.kind) {
      case 'plan.helper.started': {
        const id = field(event, raw, 'run');
        if (runs.has(id)) throw new PlanHelperEventError(event.seq, `starts run ${id} again`);
        const names = raw['readers'];
        if (!Array.isArray(names) || names.length === 0) throw new PlanHelperEventError(event.seq, 'asks no readers');
        const readers = names.map((name): PlanHelperReader => {
          if (typeof name !== 'string' || !(CHALLENGE_READERS as readonly string[]).includes(name)) throw new PlanHelperEventError(event.seq, `asks the reader "${String(name)}"`);
          return { reader: name as ChallengeReader, state: 'waiting', waits: null, detail: null, endedAt: null };
        });
        runs.set(id, {
          id, kind: oneOf(event, raw, 'kind', PLAN_HELPER_KINDS), revision: whole(event, raw, 'revision'), startedAt: at,
          readers, findings: [], running: true,
        });
        break;
      }
      case 'plan.helper.waiting': {
        const run = need(event, field(event, raw, 'run'));
        const reader = oneOf(event, raw, 'reader', CHALLENGE_READERS);
        const waits = oneOf(event, raw, 'for', HELPER_WAITS);
        runs.set(run.id, withReader(event, run, reader, ['waiting'], { reader, state: 'waiting', waits, detail: null, endedAt: null }));
        break;
      }
      case 'plan.helper.reading': {
        const run = need(event, field(event, raw, 'run'));
        const reader = oneOf(event, raw, 'reader', CHALLENGE_READERS);
        runs.set(run.id, withReader(event, run, reader, ['waiting'], { reader, state: 'reading', waits: null, detail: null, endedAt: null }));
        break;
      }
      case 'plan.helper.ended': {
        const run = need(event, field(event, raw, 'run'));
        const reader = oneOf(event, raw, 'reader', CHALLENGE_READERS);
        const outcome = oneOf(event, raw, 'outcome', HELPER_OUTCOMES);
        const detail = raw['detail'] === null ? null : field(event, raw, 'detail');
        const list = raw['findings'];
        if (!Array.isArray(list)) throw new PlanHelperEventError(event.seq, 'has no "findings"');
        const ended = withReader(event, run, reader, ['waiting', 'reading'], { reader, state: outcome, waits: null, detail, endedAt: at });
        runs.set(run.id, { ...ended, findings: [...ended.findings, ...list.map((item) => findingOf(event, item, reader))] });
        break;
      }
      case 'plan.helper.sorted': {
        const run = need(event, field(event, raw, 'run'));
        const id = field(event, raw, 'finding');
        const finding = run.findings.find((candidate) => candidate.id === id);
        if (finding === undefined) throw new PlanHelperEventError(event.seq, `sorts finding ${id}, which run ${run.id} does not have`);
        if (finding.sorted !== null) throw new PlanHelperEventError(event.seq, `sorts finding ${id} again`);
        const how = oneOf(event, raw, 'how', ['note', 'dropped'] as const);
        const sorted: PlanFindingSorted = { how, note: how === 'note' ? field(event, raw, 'note') : null, at };
        runs.set(run.id, { ...run, findings: run.findings.map((candidate) => (candidate.id === id ? { ...candidate, sorted } : candidate)) });
        break;
      }
    }
  }
}

/** The findings still to sort, oldest run first, in the order they came. */
export function findingsToSort(runs: readonly PlanHelperRun[]): readonly PlanFinding[] {
  return runs.flatMap((run) => run.findings.filter((finding) => finding.sorted === null));
}

/** What a run of `count` readers takes, as the button says it. */
export function challengeCostWords(count: number): string {
  const n = ['no', 'one', 'two', 'three'][count] ?? String(count);
  return `about as much as ${n} review${count === 1 ? '' : 's'} of a pull request`;
}
