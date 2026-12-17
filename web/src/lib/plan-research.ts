/**
 * Research on the page (#693 phase 4, docs/PLAN-ROOM.md "Research"): the
 * words the panel shows, worked out from the plan as read. The model and its
 * rules are the backend's (src/plans/research.ts), imported here; this
 * module only words them for the owner.
 */

import type { BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import {
  FILM_BYTES_MAX,
  FILM_MS,
  FILM_PAGE_LOADS_MAX,
  filmAddressCheck,
  filmLocalNotice,
  filmOpensWords,
  filmStepWords,
  type FilmKind,
  type FilmStep,
  type PlanFilmRun,
} from '../../../src/plans/film.js';
import {
  PLAN_RESEARCH_ID,
  RESEARCH_ANSWER_MAX_CHARS,
  RESEARCH_GOES_OUT_WORDS,
  RESEARCH_NO_SEARCH_WORDS,
  RESEARCH_OPTION_LABEL_MAX_CHARS,
  RESEARCH_OPTION_WHY_MAX_CHARS,
  RESEARCH_OPTIONS_MAX,
  RESEARCH_PAGES_MAX,
  RESEARCH_QUESTION_MAX_CHARS,
  RESEARCH_COST_WORDS,
  RESEARCH_MS,
  researchHintSource,
  researchHintWords,
  researchQuestionHints,
  researchQuestionProblem as coreQuestionProblem,
  researchToSort,
  type PlanResearchRun,
  type ResearchAbout,
  type ResearchFound,
  type ResearchHint,
  type ResearchHintSource,
} from '../../../src/plans/research.js';
import { noteRefusal } from './plan-notes.js';
import { PlanClientError, type PlanViewQuestionJson } from './plan-client.js';
import { PLANNER_NAME } from './plan-deck.js';
import { noRoomWords, WITH_YOUR_NOTES } from './plan-challenge.js';

export {
  PLAN_RESEARCH_ID,
  RESEARCH_GOES_OUT_WORDS,
  RESEARCH_NO_SEARCH_WORDS,
  researchToSort,
  type PlanResearchRun,
  type ResearchAbout,
  type ResearchFound,
  type ResearchHint,
};
export type PlanResearchRunJson = PlanResearchRun;
export type PlanFilmRunJson = PlanFilmRun;
export type { FilmKind, FilmStep };
export { filmLocalNotice, filmOpensWords, filmStepWords };

/** How long a stamped result stays before it goes, and how long it goes. */
export const RESEARCH_STAMP_MS = 520;
export const RESEARCH_FLY_MS = 430;
/** How long a result sorted in another window says so before the next comes. */
export const RESEARCH_ELSEWHERE_MS = 1_400;
/** How long a result that came by itself holds its buttons. */
export const RESEARCH_SEEN_MS = 600;

/** The words that go out: one line, at most `RESEARCH_QUESTION_MAX_CHARS`. */
export function questionProblem(question: string): string | null {
  if (question.trim() === '') return 'Say what to find out first.';
  const wrong = coreQuestionProblem(question);
  if (wrong === null) return null;
  const text = wrong.charAt(0).toUpperCase() + wrong.slice(1);
  return text.startsWith('The question is empty') ? 'Say what to find out first.' : `${text}.`;
}

/** The question a waiting card starts with: its own question, as it asks it. */
export function cardResearchQuestion(question: string): string {
  return clipQuestion(question.trim());
}

/** The question an assumption's panel starts with. */
export function assumptionResearchQuestion(says: string): string {
  const words = says.trim();
  const asked = `Is this true: ${words}`;
  return clipQuestion(/[.!?]$/u.test(asked) ? asked : `${asked}?`);
}

/** The question selected words start with. */
export function selectionResearchQuestion(quote: string): string {
  return clipQuestion(`What does the web say about “${quote.trim()}”?`);
}

function clipQuestion(text: string): string {
  return text.length <= RESEARCH_QUESTION_MAX_CHARS ? text : `${text.slice(0, RESEARCH_QUESTION_MAX_CHARS - 1).trimEnd()}…`;
}

/** What a Research takes, said before the press: the same account as
 * Margo, and what this runtime can do (Claude Code searches; Pi reads
 * pages the owner or it can name). */
export function researchCostWords(search: boolean): string {
  const minutes = Math.round(RESEARCH_MS / 60_000);
  const can = search ? 'It can search the web and read pages.' : `It has no web search here: it ${RESEARCH_NO_SEARCH_WORDS}.`;
  return `It uses the same account as ${PLANNER_NAME}, ${RESEARCH_COST_WORDS}, and takes a few minutes (it stops at ${minutes} and reads ${RESEARCH_PAGES_MAX} pages). ${can}`;
}

/** Hints for a question about to go out, in the owner's words. Never a block. */
export function researchHintsFor(
  question: string,
  planName: string,
  document: BlueprintDocument | null,
  questions: readonly PlanViewQuestionJson[],
): readonly { readonly kind: ResearchHint['kind']; readonly found: string; readonly words: string }[] {
  const source: ResearchHintSource = researchHintSource(document, questions);
  return researchQuestionHints(question, planName, source).map((hint) => ({ ...hint, words: researchHintWords(hint) }));
}

/** What a run at work says in its chip: how many pages it has read, or that
 * it waits behind the reviews ahead of it. */
export function workingWords(run: PlanResearchRun): string {
  if (run.state === 'reading') return `Researching… ${run.pages.length} ${run.pages.length === 1 ? 'page' : 'pages'} read`;
  if (run.state === 'waiting') return 'Research waits for its turn behind Perkins\'s reviews';
  return 'Research';
}

/** How much it found, as a chip says it. */
export function foundWords(found: ResearchFound): string {
  switch (found) {
    case 'enough': return 'Enough to go on';
    case 'little': return 'Too little to go on';
    case 'nothing': return 'Nothing found';
  }
}

/** What a finished run brought, said once by the voice: what it found or
 * what it ran into, and how many facts stand on pages. */
export function arrivedWords(run: PlanResearchRun, open = true): string {
  if (run.state === 'done' && run.result !== null) {
    if (run.result.found === 'nothing') return 'Research found nothing.';
    if (run.result.found === 'little') return 'Research found too little to go on.';
    const facts = run.result.facts.length;
    const pages = run.pages.length;
    return `Research finished: ${facts} ${facts === 1 ? 'fact' : 'facts'} from ${pages} ${pages === 1 ? 'page' : 'pages'}.`;
  }
  if (run.state === 'stopped' && run.detail === null) return 'Research stopped when you pressed Stop.';
  return troubleWords(run, open) ?? 'Research stopped.';
}

/** A provider's limit detail without the wire's technical tail (HTTP/JSON
 * codes, underscore identifiers): only what tells the owner when it resets. */
export function cleanLimitDetail(detail: string | null): string | null {
  if (detail === null) return null;
  let words = detail.replace(/\s*\(\s*HTTP\b[\s\S]*$/iu, '').trim();
  words = words.split(/\s+/u).filter((word) => !/^\w+_\w+$/u.test(word)).join(' ');
  return words === '' ? null : words;
}

/** What a run that did not finish says, in plain words with what to do;
 * null for one that finished or that the owner stopped with nothing to add. */
export function troubleWords(run: PlanResearchRun, open: boolean): string | null {
  const again = open ? ' Research it again when you are ready.' : '';
  const detail = cleanLimitDetail(run.detail);
  switch (run.state) {
    case 'limit':
      return `Research stopped at a usage limit${detail === null ? '' : ` (${detail})`}.${open ? ' Research it again once the limit resets.' : ''}`;
    case 'timeout':
      return `Research ran out of time: ${run.detail ?? 'it did not send its answer in time'}.${again}`;
    case 'failed':
      return `Research could not finish.${open ? ' Research it again; if it fails again, GC\'s log says why.' : ''}`;
    case 'stopped':
      return run.detail === null ? null : `Research stopped: ${run.detail}.${again}`;
    default:
      return null;
  }
}

/** What it searched the web for, shown after it ended (Claude Code only). */
export function queriesWords(queries: readonly string[]): string | null {
  if (queries.length === 0) return null;
  return `Searched the web for: ${queries.map((query) => `“${query}”`).join(', ')}.`;
}

/** Runs an event this version of GC cannot read left out, said once over
 * the Blueprint; null when none was. */
export function unreadableResearchWords(count: number): string | null {
  if (count === 0) return null;
  return count === 1 ? 'One Research can\'t be read by this version of Gru Command.' : `${count} Research results can't be read by this version of Gru Command.`;
}

/** Film runs an event this version of GC cannot read left out, said once
 * alongside the stage; null when none were. */
export function unreadableFilmsWords(count: number): string | null {
  if (count === 0) return null;
  return count === 1 ? 'One filming can\'t be read by this version of Gru Command.' : `${count} filmings can't be read by this version of Gru Command.`;
}

/** Why Send to Margo cannot put a Research result in the tray now; null
 * when there is room (the tray holds 20, the plan 40 open notes). */
export function researchNoRoomWords(notes: readonly { readonly status: string }[]): string | null {
  return noRoomWords(notes);
}

/** The words before Start: what opens, and the local notice when it is local. */
export function filmOpensLine(address: string): string {
  return filmOpensWords(address);
}

/** The steps in the owner's words, one line each. */
export function filmStepsWords(steps: readonly FilmStep[]): readonly string[] {
  return steps.map(filmStepWords);
}

/** What is wrong with the confirmed address, in the page's words; null when it is fine. */
export function filmAddressProblem(address: string): string | null {
  const checked = filmAddressCheck(address);
  if (checked.ok) return null;
  const text = checked.problem;
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}${/[.!?]$/u.test(text) ? '' : '.'}`;
}

/** What a film run at work says in its chip. */
export function filmWorkingWords(): string {
  return 'Filming…';
}

/** What a film run that ended says, in plain words; null for one that
 * stored its pictures. */
export function filmTroubleWords(film: PlanFilmRun, open = true): string | null {
  const again = open ? ' Try again when you are ready.' : '';
  switch (film.state) {
    case 'filming':
    case 'done':
      return null;
    case 'stopped':
      return film.detail === null ? 'Filming stopped when you pressed Stop. Nothing was kept.' : `Filming stopped: ${film.detail}. Nothing was kept.${again}`;
    case 'time':
      return `Filming ran out of time after ${Math.round(FILM_MS / 60_000)} minutes. Nothing was kept.${again}`;
    case 'size':
      return film.detail === null
        ? `Filming passed the ${Math.round(FILM_BYTES_MAX / 1_000_000)} MB cap and stopped. Nothing was kept.${again}`
        : `Filming stopped at the size cap: ${film.detail}. Nothing was kept.${again}`;
    case 'pages':
      return `Filming passed the ${FILM_PAGE_LOADS_MAX}-page cap and stopped. Nothing was kept.${again}`;
    case 'step':
      return `Filming stopped at a step: ${film.detail ?? 'the page did not answer as expected'}. Nothing was kept.${again}`;
    case 'tool':
      return `GC could not film this page: ${film.detail ?? 'the camera did not start'}. Nothing was kept.${again}`;
    case 'failed':
      return `GC could not keep the pictures: ${film.detail ?? 'something went wrong'}. Nothing was kept.${again}`;
  }
}

/** A Research or filming write GC refused, in the page's words: no ids the
 * page never shows. */
export function researchRefusal(error: unknown): string {
  if (error instanceof PlanClientError) {
    switch (error.code) {
      case 'research_sorted': return 'This result was sorted already, in another window.';
      case 'research_not_found': return 'This Research is not there any more.';
      case 'research_part_gone': return 'The latest version no longer has that part: say it in the conversation, or drop it.';
      case 'research_busy': return 'Two Research runs are reading already: stop one, or wait for its result.';
      case 'helper_ended': return 'That Research has ended already: what it found is kept.';
      case 'helper_not_found': return 'That Research is not there any more.';
      case 'question_answered': return `That card is answered already: change the answer on the card instead of researching it.`;
      case 'question_withdrawn': return 'That card was taken back: there is nothing left to research on it.';
      case 'question_changed': return 'That card changed since you read it: read the plan and ask Research again.';
      case 'question_not_found': return 'That card is not there any more.';
      case 'blueprint_changed': return `${PLANNER_NAME} wrote a new version: read it and ask Research again.`;
      case 'notes_full': return error.message.includes('tray')
        ? `Your notes hold 20, as many as they can: send them to ${PLANNER_NAME} first.`
        : `This plan holds 40 open notes, as many as it can: there is room again once ${PLANNER_NAME} closes some.`;
      case 'film_busy': return 'GC is filming for this plan already: stop it, or wait for it to end.';
      case 'film_no_shot_list': return 'This Research answer has no shot list to film: research again, or leave the pictures out.';
      case 'film_not_found': return 'That filming is not there any more.';
      case 'film_ended': return 'That filming has ended already.';
      default: break;
    }
  }
  return noteRefusal(error);
}

export { WITH_YOUR_NOTES };
export const RESEARCH_ANSWER_LIMIT = RESEARCH_ANSWER_MAX_CHARS;
export const RESEARCH_OPTIONS_LIMIT = RESEARCH_OPTIONS_MAX;
export const RESEARCH_OPTION_LABEL_LIMIT = RESEARCH_OPTION_LABEL_MAX_CHARS;
export const RESEARCH_OPTION_WHY_LIMIT = RESEARCH_OPTION_WHY_MAX_CHARS;
