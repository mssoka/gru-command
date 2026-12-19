/**
 * Challenge on the page (#693 phase 4, docs/PLAN-ROOM.md "Challenge"): the
 * words the panel shows, worked out from the plan as read. The model and
 * its rules are the backend's (src/plans/challenge.ts), imported here, as
 * the Blueprint's are; this module only words them for the owner.
 */

import type { BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import {
  CHALLENGE_READER_NAMES,
  challengeCostWords,
  CHALLENGE_READER_MS,
  challengeReaders,
  FINDING_WEIGHT_WORDS,
  findingsToSort,
  PLAN_STAKES_KEY,
  type ChallengeReader,
  type HelperWait,
  type PlanFinding,
  type PlanHelperRun,
} from '../../../src/plans/challenge.js';
import { notePartText, PLAN_NOTES_OPEN_MAX, PLAN_NOTES_TRAY_MAX, quoteStarts } from '../../../src/plans/notes.js';
import { PlanClientError, type PlanViewQuestionJson } from './plan-client.js';
import { PLANNER_NAME } from './plan-deck.js';
import { formPlace, noteRefusal, notePlace } from './plan-notes.js';

export { CHALLENGE_READER_NAMES, FINDING_WEIGHT_WORDS, findingsToSort };
export type { ChallengeReader };

/** The readers a Challenge asks now: as the stakes card was answered. */
export function readersFor(questions: readonly PlanViewQuestionJson[]): readonly ChallengeReader[] {
  const stakes = questions.find((question) => question.key === PLAN_STAKES_KEY);
  const answer = stakes?.status === 'answered' ? stakes.answer : null;
  return challengeReaders(answer?.kind === 'option' ? answer.optionId : null);
}

/** "The skeptic", "The skeptic and Someone new", "The skeptic, Someone new and The person it is for". */
export function readerList(readers: readonly ChallengeReader[]): string {
  const names = readers.map((reader, index) => (index === 0 ? CHALLENGE_READER_NAMES[reader] : lowerFirst(CHALLENGE_READER_NAMES[reader])));
  return names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)!}`;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}

/** What each reader looks for, in the ask's short words. */
export const READER_LOOKS_FOR: Readonly<Record<ChallengeReader, string>> = {
  skeptic: 'looks for what could go wrong',
  newcomer: 'looks for what only the people who planned it would know',
  audience: 'looks for what they would miss or trip over',
};

/** One reader in the ask: its name, then what it looks for. */
export interface AskLine {
  readonly name: string;
  readonly rest: string;
}

/** What pressing Challenge it does, said before the owner starts it: one
 * short line for each reader, the first naming the version. */
export function challengeAsk(readers: readonly ChallengeReader[], revision: number): { readonly readers: readonly AskLine[]; readonly cost: string } {
  return {
    readers: readers.map((reader, index) => ({
      name: CHALLENGE_READER_NAMES[reader],
      rest: ` ${READER_LOOKS_FOR[reader]}${index === 0 ? ` in version ${revision}` : ''}.`,
    })),
    // Readers run on Margo's runtime and model, so it is her account,
    // whichever runtime and provider that is.
    cost: `It uses the same account as ${PLANNER_NAME}, ${challengeCostWords(readers.length)}, and takes a few minutes (a reader stops at ${CHALLENGE_READER_MS / 60_000}).`,
  };
}

function named(run: PlanHelperRun, state: 'reading' | 'waiting'): readonly ChallengeReader[] {
  return run.readers.filter((reader) => reader.state === state).map((reader) => reader.reader);
}

/** What waiting readers do, as GC knows it (`HelperWait`): one reader's
 * words, then several's, then with "still" for one, and for several. A
 * reader that waits for nothing is starting; Perkins's reviews are named
 * only when one is in front of it. */
const WAITING_WORDS: Readonly<Record<HelperWait | 'start', readonly [string, string, string, string]>> = {
  start: ['is starting', 'are starting', 'is still starting', 'are still starting'],
  place: ['waits for a free place', 'wait for a free place', 'still waits for a free place', 'still wait for a free place'],
  reviews: [
    'waits for their turn behind Perkins\'s reviews', 'wait for their turn behind Perkins\'s reviews',
    'still waits for their turn behind Perkins\'s reviews', 'still wait for their turn behind Perkins\'s reviews',
  ],
  turn: ['waits for their turn', 'wait for their turn', 'still waits for their turn', 'still wait for their turn'],
};

/** The readers still waiting, by what they wait for, in the run's order:
 * "The skeptic waits for a free place, someone new is starting". */
function waitingWords(run: PlanHelperRun, still: boolean): string {
  const groups = new Map<HelperWait | 'start', ChallengeReader[]>();
  for (const reader of run.readers) {
    if (reader.state !== 'waiting') continue;
    const key = reader.waits ?? 'start';
    groups.set(key, [...(groups.get(key) ?? []), reader.reader]);
  }
  return [...groups].map(([key, readers], index) => {
    const names = readerList(readers);
    const words = WAITING_WORDS[key][(readers.length === 1 ? 0 : 1) + (still ? 2 : 0)];
    return `${index === 0 ? names : lowerFirst(names)} ${words}`;
  }).join(', ');
}

/** Where one reader is, on the reading card that holds the pile's place
 * until the first finding comes: "Reading", "Waits for a free place",
 * "Found nothing that could sink it" (nothing is found yet while it is up). */
export function readerStateWords(reader: PlanHelperRun['readers'][number]): string {
  switch (reader.state) {
    case 'reading': return 'Reading';
    case 'waiting': {
      const waits = reader.waits ?? 'start';
      return waits === 'start' ? 'Starting' : `W${WAITING_WORDS[waits][0].slice(1)}`;
    }
    case 'done': return 'Found nothing that could sink it';
    case 'stopped': return 'Stopped';
    case 'limit': return 'Stopped at a usage limit';
    case 'timeout': return 'Ran out of time';
    case 'failed': return 'Could not finish';
  }
}

/** Who is reading ("The skeptic is reading", "The skeptic and someone
 * new are reading"), or, before any reads, what each waits for. */
export function workingWords(run: PlanHelperRun): string {
  const reading = named(run, 'reading');
  if (reading.length > 0) return `${readerList(reading)} ${reading.length === 1 ? 'is' : 'are'} reading`;
  const waiting = waitingWords(run, false);
  return waiting === '' ? 'Starting' : waiting;
}

/** Every finding so far is sorted and a reader is still at work: "Sorted
 * so far. Someone new is still reading." */
export function sortedSoFarWords(run: PlanHelperRun): string {
  const reading = named(run, 'reading');
  if (reading.length > 0) return `Sorted so far. ${readerList(reading)} ${reading.length === 1 ? 'is' : 'are'} still reading.`;
  return `Sorted so far. ${waitingWords(run, true)}.`;
}

/** What a reader brought, said once when it ends: "The skeptic found 3
 * things to sort", or that it found nothing. */
export function foundWords(reader: ChallengeReader, count: number): string {
  const name = CHALLENGE_READER_NAMES[reader];
  if (count === 0) return `${name} found nothing that could sink it.`;
  return `${name} found ${count} ${count === 1 ? 'thing' : 'things'} to sort.`;
}

/** The card's head: how many are left, this one with them ("5 to sort"). */
export function leftWords(count: number): string {
  return `${count} to sort`;
}

/** The line a finding is about, from the latest version: the words before,
 * the quoted words, the words after, on their own line of the part, cut at
 * a word to a readable length. Null when it is on a part as a whole, or the
 * latest version no longer has its words there. */
export interface FindingLine {
  readonly before: string;
  readonly words: string;
  readonly after: string;
}

const AROUND = 60;
/** A line this long or shorter is shown whole. */
const LINE_WHOLE = 160;

export function findingLine(doc: BlueprintDocument | null, finding: PlanFinding): FindingLine | null {
  const { part, key, quote } = finding.on;
  if (quote === null || doc === null) return null;
  const text = notePartText(doc, part, key);
  if (text === undefined || text === null) return null;
  const starts = quoteStarts(text, quote);
  const at = starts[Math.min(finding.on.occurrence ?? 1, starts.length) - 1];
  if (at === undefined) return null;
  const lineStart = text.lastIndexOf('\n', at - 1) + 1;
  const lineEnd = text.indexOf('\n', at + quote.length);
  const line = text.slice(lineStart, lineEnd === -1 ? text.length : lineEnd);
  const from = at - lineStart;
  const before = line.slice(0, from);
  const after = line.slice(from + quote.length);
  if (line.length <= LINE_WHOLE) return { before, words: quote, after };
  return { before: wordsBefore(before), words: quote, after: wordsAfter(after) };
}

/** At most `AROUND` characters of what comes before, from a word's start. */
function wordsBefore(text: string): string {
  if (text.length <= AROUND) return text;
  const cut = text.slice(text.length - AROUND);
  const space = cut.indexOf(' ');
  return `…${space === -1 ? cut : cut.slice(space + 1)}`;
}

/** At most `AROUND` characters of what comes after, to a word's end. */
function wordsAfter(text: string): string {
  if (text.length <= AROUND) return text;
  const cut = text.slice(0, AROUND);
  const space = cut.lastIndexOf(' ');
  return `${space <= 0 ? cut : cut.slice(0, space)}…`;
}

/** Where a finding is, in the page's words, when no line of the latest
 * version shows it. */
export function findingPlace(doc: BlueprintDocument | null, finding: PlanFinding): string {
  const { part, key, quote } = finding.on;
  const there = doc === null ? undefined : notePartText(doc, part, key);
  if (doc === null || there === undefined || there === null) {
    switch (part) {
      case 'assumption': return 'About an assumption the latest version no longer has.';
      case 'idea': return 'About an idea for later the latest version no longer has.';
      case 'heist': return 'About a heist the latest version no longer has.';
      default: return `About ${notePlace(part, key)}, which the latest version no longer has.`;
    }
  }
  const where = formPlace(doc, part, key);
  if (quote === null) {
    // A requirement is named by its id: its words say which it is.
    const words = part === 'requirement' ? there : null;
    return words === null || words.trim() === '' ? `About ${where} as a whole.` : `About ${where} as a whole: “${clip(words.trim())}”`;
  }
  return `About “${quote}” in ${where}, words the latest version no longer has there.`;
}

/** Words cut at a word to a readable length. */
function clip(text: string, max = 200): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return `${space <= 0 ? cut : cut.slice(0, space)}…`;
}

/** The latest version no longer has the finding's part, or has it empty:
 * GC takes no note on it (`finding_part_gone`), so Send is not offered. */
export function findingPartGone(doc: BlueprintDocument | null, finding: PlanFinding): boolean {
  const text = doc === null ? undefined : notePartText(doc, finding.on.part, finding.on.key);
  return text === undefined || text === null;
}

/** Which part a quoted finding is in, as the Blueprint titles it: "Ideas
 * for later", "Requirement R2", the build plan with the heist's title. */
export function findingPartName(doc: BlueprintDocument | null, finding: PlanFinding): string {
  const { part, key } = finding.on;
  const title = notePlace(part, key);
  if (part !== 'heist' || doc === null) return title;
  const heist = doc.build?.heists.find((candidate) => candidate.key === key);
  return heist === undefined ? title : `${title} · ${heist.title}`;
}

/** What one reader that did not finish says, for the owner, in plain words
 * with what to do; nothing for one that finished or that the owner stopped.
 * `open`: the plan is still being planned, so it can be challenged again. */
export function readerEndTrouble(reader: PlanHelperRun['readers'][number], open: boolean): string | null {
  const name = CHALLENGE_READER_NAMES[reader.reader];
  const again = open ? ' Challenge it again when you are ready.' : '';
  switch (reader.state) {
    case 'limit':
      return `${name} stopped at a usage limit${reader.detail === null ? '' : ` (${reader.detail})`}.${open ? ' Challenge it again once the limit resets.' : ''}`;
    case 'timeout':
      return `${name} ran out of time: ${reader.detail ?? 'they did not send their findings in time'}.${again}`;
    case 'failed':
      // What failed is in GC's log, in its own words; the page says what to do.
      return `${name} could not finish.${open ? ' Challenge it again; if it fails again, GC\'s log says why.' : ''}`;
    case 'stopped':
      // Stopped by the owner, nothing to say; by a restart or archiving, why.
      return reader.detail === null ? null : `${name} stopped: ${reader.detail}.${again}`;
    default:
      return null;
  }
}

/** What each reader of a run that did not finish says (`readerEndTrouble`). */
export function readerTrouble(run: PlanHelperRun, open = true): readonly string[] {
  return run.readers.flatMap((reader) => {
    const line = readerEndTrouble(reader, open);
    return line === null ? [] : [line];
  });
}

/** The readers that finished and found nothing, said plainly and no more
 * than that ("The skeptic found nothing that could sink it."): never praise
 * the reading did not earn. Null when every reader that finished found
 * something. */
export function nothingFoundWords(run: PlanHelperRun): string | null {
  const quiet = run.readers
    .filter((reader) => reader.state === 'done' && !run.findings.some((finding) => finding.reader === reader.reader))
    .map((reader) => reader.reader);
  return quiet.length === 0 ? null : `${readerList(quiet)} found nothing that could sink it.`;
}

/** A reader's name from a note's finding, which names it as text. */
export function readerName(reader: string): string {
  return (CHALLENGE_READER_NAMES as Readonly<Record<string, string>>)[reader] ?? 'A Challenge reader';
}

/** Challenge runs an event this version of GC cannot read left out, said
 * once over the Blueprint; null when none was. */
export function unreadableRunWords(count: number): string | null {
  if (count === 0) return null;
  return count === 1 ? 'One Challenge can\'t be read by this version of Gru Command.' : `${count} Challenges can't be read by this version of Gru Command.`;
}

/** Why Send to Margo cannot put a finding in the tray now, and so the
 * card leads to the tray instead; null when there is room. GC refuses a
 * note past the tray's limit and past the plan's open notes (`notes_full`). */
export function noRoomWords(notes: readonly { readonly status: string }[]): string | null {
  const open = notes.filter((note) => note.status === 'draft' || note.status === 'sent').length;
  if (open >= PLAN_NOTES_OPEN_MAX) return `This plan holds ${PLAN_NOTES_OPEN_MAX} open notes, as many as it can: there is room again once ${PLANNER_NAME} closes some.`;
  const tray = notes.filter((note) => note.status === 'draft').length;
  if (tray >= PLAN_NOTES_TRAY_MAX) return `Your notes hold ${PLAN_NOTES_TRAY_MAX}, as many as they can: send them to ${PLANNER_NAME} first.`;
  return null;
}

/** A Challenge write GC refused, in the page's words: no ids the page
 * never shows. */
export function challengeRefusal(error: unknown): string {
  if (error instanceof PlanClientError) {
    switch (error.code) {
      case 'finding_sorted': return 'This one was sorted already, in another window.';
      case 'finding_not_found': return 'This finding is not there any more.';
      case 'finding_part_gone': return 'The latest version no longer has that part: say it in the conversation, or call it not a problem.';
      case 'helper_busy': return 'A Challenge is still reading: wait for what it finds, or stop it.';
      case 'helper_ended': return 'That Challenge has ended already: what its readers found is kept.';
      case 'helper_not_found': return 'That Challenge is not there any more.';
      case 'notes_full': return error.message.includes('tray')
        ? `Your notes hold ${PLAN_NOTES_TRAY_MAX}, as many as they can: send them to ${PLANNER_NAME} first.`
        : `This plan holds ${PLAN_NOTES_OPEN_MAX} open notes, as many as it can: there is room again once ${PLANNER_NAME} closes some.`;
      default: break;
    }
  }
  return noteRefusal(error);
}

/** "Challenge · 3 to sort", in the Blueprint's head. */
export function toSortWords(count: number): string {
  return `Challenge · ${count} to sort`;
}

/** Where Send to Margo puts a finding: in Your notes, which go to Margo
 * only when the owner sends them. */
export const WITH_YOUR_NOTES = 'With your notes, not sent yet';

/** The end of a run's findings: how they were sorted ("1 with your notes,
 * not sent yet · 2 not a problem"), leaving out a side with none. */
export function sortedWords(kept: number, dropped: number): string {
  return [
    ...(kept > 0 ? [`${kept} ${WITH_YOUR_NOTES.toLowerCase()}`] : []),
    ...(dropped > 0 ? [`${dropped} not a problem`] : []),
  ].join(' · ');
}
