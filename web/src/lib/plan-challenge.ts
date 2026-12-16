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
  type PlanFinding,
  type PlanHelperRun,
} from '../../../src/plans/challenge.js';
import { notePartText, quoteStarts } from '../../../src/plans/notes.js';
import type { PlanViewQuestionJson } from './plan-client.js';
import { PLANNER_NAME } from './plan-deck.js';
import { formPlace, notePlace } from './plan-notes.js';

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

/** Who is reading ("The skeptic is reading", "The skeptic and someone
 * new are reading"), or, before any has started, who waits for a turn. */
export function workingWords(run: PlanHelperRun): string {
  const named = (state: 'reading' | 'waiting'): readonly ChallengeReader[] =>
    run.readers.filter((reader) => reader.state === state).map((reader) => reader.reader);
  const reading = named('reading');
  if (reading.length > 0) return `${readerList(reading)} ${reading.length === 1 ? 'is' : 'are'} reading`;
  const waiting = named('waiting');
  if (waiting.length === 0) return 'Waiting for a turn';
  return `${readerList(waiting)} ${waiting.length === 1 ? 'waits' : 'wait'} for a turn`;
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
  if (quote === null) return `About ${where} as a whole.`;
  return `About “${quote}” in ${where}, words the latest version no longer has there.`;
}

/** What each reader that did not finish says, for the owner: nothing for
 * one that finished or that they stopped. */
export function readerTrouble(run: PlanHelperRun): readonly string[] {
  return run.readers.flatMap((reader) => {
    const name = CHALLENGE_READER_NAMES[reader.reader];
    switch (reader.state) {
      case 'limit':
        return [`${name} stopped at a usage limit${reader.detail === null ? '' : ` (${reader.detail})`}. Challenge it again once the limit resets.`];
      case 'timeout':
        return [`${name} ran out of time: ${reader.detail ?? 'it did not send its findings in time'}.`];
      case 'failed':
        return [`${name} could not finish: ${reader.detail ?? 'its session failed'}.`];
      default:
        return [];
    }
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

/** "Challenge · 3 to sort", for Waiting on you. */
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
