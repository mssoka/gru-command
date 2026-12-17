import { SOFT_HYPHEN } from '../notifications/owner-language.js';
import { HELPER_OUTCOMES, textProblem, type HelperOutcome, type HelperReaderState } from './challenge.js';
import { filmAddressCheck, filmStepsCheck, type FilmShotList } from './film.js';
import { PLAN_NOTE_PARTS, type PlanNotePart } from './notes.js';

/**
 * Research (#693 phase 4, docs/PLAN-ROOM.md "Research"). The owner asks one
 * question about a waiting card, an assumption or words of the Blueprint,
 * and sees the exact words before they go: the question goes out to the
 * web, and nothing else of the plan does. One fresh, isolated session reads
 * pages through GC (`fetch_page`, src/plans/fetch-page.ts) and, on Claude
 * Code, searches the web; it never sees the plan or a repository. It
 * submits a short answer, facts that each quote a page it read (GC finds
 * the words in the page as fetched), and options for a card. The owner
 * sends the result to Margo as a note in the tray, or drops it.
 *
 * A run is `plan.research.*` events, never rows: this module folds them
 * into what the plan's view shows (`research`), and checks what the
 * researcher submits against the pages it read. It is pure, so the page
 * imports it too. The session itself runs in src/plans/helpers.ts.
 */

/** The question, at most: what goes out to the web. */
export const RESEARCH_QUESTION_MAX_CHARS = 500;
export const RESEARCH_ANSWER_MAX_CHARS = 1_500;
export const RESEARCH_FACTS_MAX = 8;
export const RESEARCH_FACT_SAYS_MAX_CHARS = 400;
export const RESEARCH_QUOTE_MAX_CHARS = 300;
export const RESEARCH_OPTIONS_MAX = 4;
export const RESEARCH_OPTION_LABEL_MAX_CHARS = 80;
export const RESEARCH_OPTION_WHY_MAX_CHARS = 300;
/** Pages one Research reads, at most. */
export const RESEARCH_PAGES_MAX = 12;
/** How long one Research may take before it is stopped. */
export const RESEARCH_MS = 10 * 60_000;
/** Research runs reading at once on one plan. */
export const RESEARCH_AT_ONCE = 2;

export const PLAN_RESEARCH_ID = /^Q[1-9][0-9]{0,5}$/;

/** The two tools a researcher has: GC's page reader and one submission. */
export const RESEARCH_FETCH_TOOL = 'fetch_page';
export const RESEARCH_SUBMIT_TOOL = 'gc_submit_research';
/** What the panel says before the press when there is no web search (Pi). */
export const RESEARCH_NO_SEARCH_WORDS = 'reads pages you or it can name';
/** What the panel says about what goes out. */
export const RESEARCH_GOES_OUT_WORDS = 'This question goes out to the web';

/** What a question is about: a card waiting for the owner (its question as
 * it was asked), or words of a part of the latest version, or the part as a
 * whole (`quote` null). */
export type ResearchAbout =
  | { readonly kind: 'card'; readonly key: string; readonly question: string }
  | {
      readonly kind: 'part';
      readonly part: PlanNotePart;
      readonly key: string;
      readonly quote: string | null;
      readonly occurrence: number | null;
      readonly revision: number;
    };

/** How much it found: enough to answer, too little, or nothing to stand on. */
export const RESEARCH_FOUND = ['enough', 'little', 'nothing'] as const;
export type ResearchFound = (typeof RESEARCH_FOUND)[number];

/** A page it read, as the owner reads its source. */
export interface ResearchSource {
  readonly url: string;
  readonly site: string;
  readonly title: string | null;
}

/** One fact: what it says, the words of a page it stands on, and the page. */
export interface ResearchFact {
  readonly says: string;
  readonly quote: string;
  readonly source: ResearchSource;
}

/** What it would mean for the plan's question: an option for a card. */
export interface ResearchOption {
  readonly label: string;
  readonly why: string;
}

export interface ResearchResult {
  readonly found: ResearchFound;
  readonly answer: string;
  readonly facts: readonly ResearchFact[];
  readonly options: readonly ResearchOption[];
  /** A short shot list GC's camera could film for one cited source; absent
   * when the researcher proposed none. */
  readonly shotList?: FilmShotList;
}

/** How the owner sorted a result: sent to Margo as a note, or dropped. */
export interface PlanResearchSorted {
  readonly how: 'note' | 'dropped';
  readonly note: string | null;
  readonly at: string;
}

export interface PlanResearchRun {
  readonly id: string;
  /** The latest version when it was asked. */
  readonly revision: number;
  readonly startedAt: string;
  /** The exact words that went out. */
  readonly question: string;
  readonly about: ResearchAbout;
  /** It could search the web (Claude Code), not only read pages. */
  readonly search: boolean;
  readonly state: HelperReaderState;
  /** Why it ended as it did, in plain words; null when there is nothing to say. */
  readonly detail: string | null;
  readonly endedAt: string | null;
  /** Every page it read, in order. */
  readonly pages: readonly ResearchSource[];
  /** What it searched the web for, once it ended (Claude Code). */
  readonly queries: readonly string[];
  /** What it found; null unless it ended `done`. */
  readonly result: ResearchResult | null;
  readonly sorted: PlanResearchSorted | null;
  readonly running: boolean;
}

/** A page as GC read it for one run: what facts are checked against. */
export interface ResearchPage extends ResearchSource {
  /** The address the researcher asked for, before any redirect. */
  readonly asked: string;
  /** Other addresses the researcher asked for that ended on this same page
   * (a redirect, or a second address for it): every one a fact may name. */
  readonly alsoAsked?: readonly string[];
  readonly text: string;
}

type Raw = Record<string, unknown>;

function isRaw(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Words as compared: every run of white space one space. */
function spaced(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** Words as a researcher or the owner gives them: CRLF a line break, soft
 * hyphens out, no space at either end. */
function words(value: unknown): string {
  return typeof value === 'string' ? value.replaceAll('\r\n', '\n').replaceAll(SOFT_HYPHEN, '').trim() : '';
}

export type ResearchCheck =
  | { readonly ok: true; readonly result: ResearchResult }
  | { readonly ok: false; readonly problems: readonly string[] };

/**
 * Checks what a researcher submitted against the pages it read. `found`,
 * an `answer` (plain text, `RESEARCH_ANSWER_MAX_CHARS`), at most
 * `RESEARCH_FACTS_MAX` facts and `RESEARCH_OPTIONS_MAX` options. Each fact
 * names a page it read (`url`, as asked or as read) and quotes words GC
 * finds in that page's text, white space aside; a fact that quotes words the
 * page does not have is refused by name. Every problem is listed.
 */
export function checkResearch(input: unknown, pages: readonly ResearchPage[]): ResearchCheck {
  const problems: string[] = [];
  if (!isRaw(input)) return { ok: false, problems: ['send {"found": ..., "answer": ..., "facts": [...], "options": [...]}'] };
  const unknown = Object.keys(input).filter((key) => !['found', 'answer', 'facts', 'options', 'shot_list'].includes(key));
  if (unknown.length > 0) problems.push(`unknown fields ${unknown.map((key) => `"${key}"`).join(', ')}: send found, answer, facts, options and shot_list`);
  const found = input['found'];
  if (typeof found !== 'string' || !(RESEARCH_FOUND as readonly string[]).includes(found)) {
    problems.push('found must be "enough" (the facts answer it), "little" (too little to go on) or "nothing" (nothing to stand on)');
  }
  const answer = words(input['answer']);
  const wrongAnswer = textProblem(answer, true);
  if (answer === '') problems.push('answer must say in plain words what you found, or that you found nothing');
  else if (answer.length > RESEARCH_ANSWER_MAX_CHARS) problems.push(`answer is ${answer.length} characters; keep it to ${RESEARCH_ANSWER_MAX_CHARS}`);
  else if (wrongAnswer !== null) problems.push(`answer ${wrongAnswer}`);
  const facts: ResearchFact[] = [];
  const factList = input['facts'] ?? [];
  if (!Array.isArray(factList)) problems.push('facts must be a list, empty when no page said anything to stand on');
  else {
    if (factList.length > RESEARCH_FACTS_MAX) problems.push(`${factList.length} facts: send the ${RESEARCH_FACTS_MAX} that matter most`);
    factList.slice(0, RESEARCH_FACTS_MAX).forEach((item, index) => {
      const at = `fact ${index + 1}`;
      if (!isRaw(item)) {
        problems.push(`${at} must be an object with says, quote and url`);
        return;
      }
      const extra = Object.keys(item).filter((key) => !['says', 'quote', 'url'].includes(key));
      if (extra.length > 0) problems.push(`${at} has unknown fields ${extra.map((key) => `"${key}"`).join(', ')}`);
      const before = problems.length;
      const says = words(item['says']);
      const wrong = textProblem(says, false);
      if (says === '') problems.push(`${at}: says must be the fact, in plain words`);
      else if (says.length > RESEARCH_FACT_SAYS_MAX_CHARS) problems.push(`${at}: says is ${says.length} characters; keep it to ${RESEARCH_FACT_SAYS_MAX_CHARS}`);
      else if (wrong !== null) problems.push(`${at}: says ${wrong}`);
      const url = typeof item['url'] === 'string' ? item['url'].trim() : '';
      const page = pages.find((candidate) => candidate.url === url || candidate.asked === url || (candidate.alsoAsked ?? []).includes(url));
      if (page === undefined) {
        problems.push(`${at}: ${url === '' ? 'url must name' : `"${url.slice(0, 200)}" is not`} a page you read with fetch_page; a fact stands on a page GC read for you`);
        return;
      }
      const quote = words(item['quote']);
      if (quote === '' || quote.length > RESEARCH_QUOTE_MAX_CHARS || textProblem(quote, false) !== null) {
        problems.push(`${at}: quote must be words of the page, exactly as given, at most ${RESEARCH_QUOTE_MAX_CHARS} characters`);
        return;
      }
      if (!spaced(page.text).includes(spaced(quote))) {
        problems.push(`${at}: the words "${quote.slice(0, 120)}" are not in ${page.url} as GC read it: quote the page exactly, or leave the fact out`);
        return;
      }
      if (problems.length === before) facts.push({ says, quote: spaced(quote), source: { url: page.url, site: page.site, title: page.title } });
    });
  }
  const options: ResearchOption[] = [];
  const optionList = input['options'] ?? [];
  if (!Array.isArray(optionList)) problems.push('options must be a list, empty when it means no choice');
  else {
    if (optionList.length > RESEARCH_OPTIONS_MAX) problems.push(`${optionList.length} options: send the ${RESEARCH_OPTIONS_MAX} that matter most`);
    optionList.slice(0, RESEARCH_OPTIONS_MAX).forEach((item, index) => {
      const at = `option ${index + 1}`;
      if (!isRaw(item)) {
        problems.push(`${at} must be an object with label and why`);
        return;
      }
      const extra = Object.keys(item).filter((key) => !['label', 'why'].includes(key));
      if (extra.length > 0) problems.push(`${at} has unknown fields ${extra.map((key) => `"${key}"`).join(', ')}`);
      const label = words(item['label']);
      const why = words(item['why']);
      const before = problems.length;
      if (label === '' || label.length > RESEARCH_OPTION_LABEL_MAX_CHARS || textProblem(label, false) !== null) {
        problems.push(`${at}: label must be a short choice in plain words, at most ${RESEARCH_OPTION_LABEL_MAX_CHARS} characters`);
      }
      if (why === '' || why.length > RESEARCH_OPTION_WHY_MAX_CHARS || textProblem(why, false) !== null) {
        problems.push(`${at}: why must say in plain words what it would mean for the plan, at most ${RESEARCH_OPTION_WHY_MAX_CHARS} characters`);
      }
      if (problems.length === before) options.push({ label, why });
    });
  }
  let shotList: FilmShotList | undefined;
  const rawShotList = input['shot_list'] ?? null;
  if (rawShotList !== null) {
    if (!isRaw(rawShotList)) problems.push('shot_list must be an object with url and steps, or left out');
    else {
      const extra = Object.keys(rawShotList).filter((key) => !['url', 'steps'].includes(key));
      if (extra.length > 0) problems.push(`shot_list has unknown fields ${extra.map((key) => `"${key}"`).join(', ')}`);
      const before = problems.length;
      const url = typeof rawShotList['url'] === 'string' ? rawShotList['url'].trim() : '';
      const page = pages.find((candidate) => candidate.url === url || candidate.asked === url || (candidate.alsoAsked ?? []).includes(url));
      const filmable = page === undefined ? null : filmAddressCheck(page.url);
      if (page === undefined) {
        problems.push(`shot_list.url: ${url === '' ? 'url must name' : `"${url.slice(0, 200)}" is not`} a page you read with fetch_page; a shot list is for a page GC read for you`);
      } else if (!facts.some((fact) => fact.source.url === page.url)) {
        problems.push(`shot_list.url: "${page.url.slice(0, 200)}" is not a source your facts cite: propose a shot list for one of them, or leave it out`);
      } else if (filmable !== null && !filmable.ok) {
        problems.push(`shot_list.url: "${page.url.slice(0, 200)}" cannot be filmed: ${filmable.problem}`);
      }
      const steps = filmStepsCheck(rawShotList['steps'], 'shot_list.steps');
      if (!steps.ok) problems.push(...steps.problems);
      if (page !== undefined && facts.some((fact) => fact.source.url === page.url) && filmable?.ok === true && steps.ok && extra.length === 0 && problems.length === before) {
        shotList = { url: filmable.url, steps: steps.steps };
      }
    }
  }
  if (found === 'enough' && facts.length === 0 && problems.length === 0) problems.push('found "enough" stands on at least one fact: send the facts, or say "little" or "nothing"');
  if (found === 'nothing' && facts.length > 0 && problems.length === 0) problems.push('found "nothing" has no facts that stand on a page: send none, or say "little"');
  if (problems.length > 0) return { ok: false, problems };
  return { ok: true, result: { found: found as ResearchFound, answer, facts, options, ...(shotList === undefined ? {} : { shotList }) } };
}

/** What is wrong with a question the owner asks, or null: it goes out to
 * the web as it is, so it is plain words of one paragraph. */
export function researchQuestionProblem(question: string): string | null {
  if (question === '') return 'the question is empty: say what to find out';
  if (question.length > RESEARCH_QUESTION_MAX_CHARS) return `the question is ${question.length} characters; keep it to ${RESEARCH_QUESTION_MAX_CHARS}`;
  const wrong = textProblem(question, false);
  return wrong === null ? null : `the question ${wrong}`;
}

/**
 * What a question might give away, before it goes out: the plan's name, a
 * name from the plan, or an address. Hints, never a block: the owner sees
 * them beside the exact words and may send them as they are.
 */
export type ResearchHintKind = 'plan-name' | 'person' | 'address';

export interface ResearchHint {
  readonly kind: ResearchHintKind;
  /** The words in the question that brought the hint. */
  readonly found: string;
}

export interface ResearchHintSource {
  /** People and roles the plan names (flow lanes, names in "Who it is for"). */
  readonly names: readonly string[];
  /** Plain text of the plan, to match a capitalised name in the question. */
  readonly text: string;
}

/** A minimal card as hints read it (the plan view's cards fit). */
export interface PlanForHintsQuestion {
  readonly card: {
    readonly question: string;
    readonly context: string;
    readonly options: readonly { readonly label: string; readonly consequence: string }[];
    readonly keep: string | null;
    readonly recommendation: string | null;
  };
  readonly note?: string | null;
}

/** Names and text a question is checked against: people and roles the plan
 * names, and its words (the Blueprint's and the cards'). */
export function researchHintSource(
  document: import('./blueprint-doc.js').BlueprintDocument | null,
  questions: readonly PlanForHintsQuestion[] = [],
): ResearchHintSource {
  if (document === null && questions.length === 0) return { names: [], text: '' };
  const names: string[] = [];
  const pieces: string[] = [];
  if (document !== null) {
    for (const value of Object.values(document.sections)) if (value !== null) pieces.push(value);
    for (const requirement of document.requirements) pieces.push(requirement.text);
    for (const assumption of document.assumptions) pieces.push(assumption.says, assumption.quote ?? '');
    for (const idea of document.ideas) pieces.push(idea.text);
    for (const heist of document.build?.heists ?? []) pieces.push(heist.title, heist.goal, heist.verify, heist.because ?? '');
    for (const lane of document.flow?.lanes ?? []) {
      pieces.push(lane.name);
      if (!lane.app) names.push(lane.name);
    }
    for (const step of document.flow?.steps ?? []) {
      pieces.push(step.title, step.sub ?? '', step.what ?? '', ...step.branches.map((branch) => branch.label));
    }
    for (const name of whoNames(document.sections.who)) names.push(name);
  }
  for (const question of questions) {
    pieces.push(question.card.question, question.card.context, question.card.keep ?? '', question.card.recommendation ?? '', question.note ?? '');
    for (const option of question.card.options) pieces.push(option.label, option.consequence);
  }
  const seen = new Set<string>();
  return {
    names: names.filter((name) => {
      const key = name.toLocaleLowerCase();
      if (name.trim() === '' || seen.has(key) || GENERIC_PEOPLE.has(key) || COMMON_WORDS.has(key)) return false;
      seen.add(key);
      return true;
    }),
    text: pieces.join('\n'),
  };
}

const GENERIC_PEOPLE = new Set(['you', 'your partner', 'the user', 'the app', 'anyone', 'someone', 'people']);

const COMMON_WORDS = new Set([
  'a', 'an', 'as', 'at', 'by', 'i', 'in', 'of', 'on', 'or', 'to', 'up', 'if', 'so', 'my', 'me', 'him',
  'the', 'this', 'that', 'these', 'those', 'what', 'when', 'where', 'which', 'while', 'who', 'whom', 'whose', 'why', 'how',
  'and', 'but', 'for', 'nor', 'not', 'yet', 'with', 'without', 'from', 'into', 'onto', 'over', 'under', 'about', 'after',
  'before', 'between', 'through', 'during', 'since', 'until', 'unless', 'because', 'although', 'though', 'while', 'then',
  'than', 'also', 'just', 'only', 'very', 'much', 'many', 'more', 'most', 'some', 'any', 'all', 'each', 'every', 'both',
  'either', 'neither', 'other', 'another', 'such', 'same', 'different', 'new', 'old', 'first', 'second', 'third', 'last',
  'next', 'one', 'two', 'three', 'four', 'five', 'own', 'our', 'your', 'their', 'his', 'her', 'its', 'they', 'them',
  'she', 'he', 'it', 'we', 'us', 'are', 'was', 'were', 'been', 'being', 'is', 'am', 'be', 'has', 'have', 'had', 'does',
  'did', 'do', 'can', 'could', 'should', 'would', 'will', 'shall', 'may', 'might', 'must', 'let', 'make', 'made', 'take',
  'took', 'keep', 'kept', 'need', 'needs', 'use', 'used', 'uses', 'using', 'get', 'gets', 'got', 'put', 'add', 'adds',
  'show', 'shows', 'tell', 'tells', 'give', 'gives', 'see', 'sees', 'know', 'knows', 'say', 'says', 'said', 'like', 'want',
  'plan', 'blueprint', 'requirement', 'requirements', 'assumption', 'assumptions', 'idea', 'ideas', 'build', 'heist', 'card',
  'section', 'user', 'users', 'web', 'app', 'phone', 'list', 'data', 'text', 'line', 'lines', 'file', 'files', 'code',
  'families', 'households', 'couples', 'roommates', 'teams', 'shoppers', 'customers',
  'no', 'nothing', 'nobody', 'none', 'everything', 'everyone', 'everybody', 'anything', 'anyone', 'anybody',
  'something', 'someone', 'somebody', 'nowhere', 'everywhere', 'anywhere', 'somewhere',
]);

function capitalised(text: string): readonly string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/\b[\p{Lu}][\p{L}\p{M}'’-]{2,}\b/gu)) {
    const word = match[0];
    if (!COMMON_WORDS.has(word.toLocaleLowerCase())) found.push(word);
  }
  return found;
}

/** Where a CJK clause stops being a name: Japanese particles and common
 * Chinese verbs (共用, 使用, ...). */
const CJK_PARTICLE = /[はがをもにでへ]/u;
const CJK_VERB = /共[用享]|分[享用]|使[用]|需[要]|想[要]|喜[欢]|管[理]|负[责]|买|用|吃|喝|住|做|去|来|看|玩/u;

function cjkName(piece: string): string {
  let end = piece.length;
  for (const boundary of [CJK_PARTICLE, CJK_VERB]) {
    const match = boundary.exec(piece);
    if (match !== null && match.index < end) end = match.index;
  }
  return piece.slice(0, end);
}

/** People the "Who it is for" section names, in any script or case: its
 * capitalised Latin words, and the first word of every clause (split on
 * punctuation and conjunctions, without needing spaces for CJK names),
 * cut at particles, minus stop words and generic people. */
function whoNames(who: string): readonly string[] {
  const names = new Set<string>(capitalised(who));
  const clauses = who.split(/[.,;:!?/\\|()[\]{}"“”‘’<>、。，；：！？・]+/u)
    .flatMap((part) => part.split(/\s+(?:and|or|with|plus|et|und|y|e)\s+|\s*[&+]\s*/iu))
    .flatMap((part) => part.split(/[とや和与及]/u));
  for (const clause of clauses) {
    const first = clause.trim().split(/\s+/u)[0];
    if (first === undefined) continue;
    const stripped = first.replace(/['’]s$/iu, '').replace(/[.,;:!?、。，；：！？・]+$/u, '');
    const token = cjkName(stripped);
    if (token === '') continue;
    const key = token.toLocaleLowerCase();
    if (COMMON_WORDS.has(key) || GENERIC_PEOPLE.has(key)) continue;
    names.add(token);
  }
  return [...names];
}

function hasPhrase(text: string, phrase: string): boolean {
  const needle = phrase.trim();
  if (needle === '') return false;
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'iu').test(text);
}

/** A name in a question, in any script: Latin names on word boundaries,
 * caseless scripts anywhere in the text (田中さんは…). */
function mentionsName(text: string, name: string): boolean {
  const needle = name.trim();
  if (needle === '') return false;
  if (/^[\p{Script=Latin}\p{N}\s'’-]+$/u.test(needle)) return hasPhrase(text, needle);
  return text.toLocaleLowerCase().includes(needle.toLocaleLowerCase());
}

const ADDRESS_PATTERNS: readonly { readonly pattern: RegExp; readonly street?: boolean }[] = [
  { pattern: /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/iu },
  { pattern: /\bhttps?:\/\/[^\s<>"']+/iu },
  { pattern: /\bwww\.[^\s<>"']+/iu },
  { pattern: /\b(?:\d{1,3}\.){3}\d{1,3}\b/u },
  { pattern: /\b(?:[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?\.)+(?:com|org|net|io|dev|app|co|uk|de|fr|es|it|nl|se|no|fi|dk|au|ca|us|info|biz|me|ai|site|xyz|online|shop|store)\b/iu },
  { pattern: /\b\d{1,5}\s+(?:[A-Z][\p{L}.'’-]*\s+){0,3}(?:Street|St|Road|Rd|Avenue|Ave|Lane|Ln|Drive|Dr|Boulevard|Blvd|Way|Court|Ct|Place|Pl)\b/iu, street: true },
];

/** Hints for a question about to go out: its plan's name, a person's name
 * from the plan, or an address. Empty when there is nothing to point out. */
export function researchQuestionHints(question: string, planName: string, source: ResearchHintSource): readonly ResearchHint[] {
  const hints: ResearchHint[] = [];
  const text = question.trim();
  if (text === '') return hints;
  const name = planName.trim();
  const named = name !== '' && mentionsName(text, name);
  if (named) hints.push({ kind: 'plan-name', found: name });
  const seen = new Set<string>([name.toLocaleLowerCase()]);
  // The plan's own name is one hint, not each of its words as a person.
  const escapedName = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const rest = named
    ? text.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escapedName}(?![\\p{L}\\p{N}])`, 'giu'), ' ')
    : text;
  for (const candidate of source.names) {
    const key = candidate.toLocaleLowerCase();
    if (seen.has(key) || !mentionsName(rest, candidate)) continue;
    seen.add(key);
    hints.push({ kind: 'person', found: candidate });
  }
  for (const { pattern } of ADDRESS_PATTERNS) {
    const found = pattern.exec(text)?.[0];
    if (found !== undefined) {
      hints.push({ kind: 'address', found });
      break;
    }
  }
  return hints;
}

/** A hint in the owner's words. */
export function researchHintWords(hint: ResearchHint): string {
  switch (hint.kind) {
    case 'plan-name': return `This names the plan, “${hint.found}”. You can leave it out: the web does not need it.`;
    case 'person': return `This names “${hint.found}”, a name from the plan. You can leave it out: the web does not need it.`;
    case 'address': return `This holds an address, “${hint.found}”. The web does not need it: leave it out if you can.`;
  }
}

export const PLAN_RESEARCH_EVENT_KINDS = [
  'plan.research.started',
  'plan.research.reading',
  'plan.research.page',
  'plan.research.ended',
  'plan.research.sorted',
] as const;

export interface PlanResearchEvent {
  readonly seq: number;
  readonly kind: string;
  readonly payload: unknown;
}

export class PlanResearchEventError extends Error {
  constructor(seq: number, detail: string) {
    super(`plan research event ${seq} ${detail}; the events table holds a Research run GC did not write`);
    this.name = 'PlanResearchEventError';
  }
}

function field(event: PlanResearchEvent, raw: Raw, name: string): string {
  const value = raw[name];
  if (typeof value !== 'string') throw new PlanResearchEventError(event.seq, `has no "${name}"`);
  return value;
}

function nullable(event: PlanResearchEvent, raw: Raw, name: string): string | null {
  return raw[name] === null ? null : field(event, raw, name);
}

function whole(event: PlanResearchEvent, raw: Raw, name: string): number {
  const value = raw[name];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw new PlanResearchEventError(event.seq, `has no whole "${name}"`);
  return value;
}

function oneOf<T extends string>(event: PlanResearchEvent, raw: Raw, name: string, allowed: readonly T[]): T {
  const value = field(event, raw, name);
  if (!(allowed as readonly string[]).includes(value)) throw new PlanResearchEventError(event.seq, `has "${name}" "${value}"`);
  return value as T;
}

function rawOf(event: PlanResearchEvent, value: unknown, what: string): Raw {
  if (!isRaw(value)) throw new PlanResearchEventError(event.seq, `has no "${what}"`);
  return value;
}

function list(event: PlanResearchEvent, raw: Raw, name: string): readonly unknown[] {
  const value = raw[name];
  if (!Array.isArray(value)) throw new PlanResearchEventError(event.seq, `has no "${name}"`);
  return value;
}

function aboutOf(event: PlanResearchEvent, value: unknown): ResearchAbout {
  const raw = rawOf(event, value, 'about');
  const kind = oneOf(event, raw, 'kind', ['card', 'part'] as const);
  if (kind === 'card') return { kind, key: field(event, raw, 'key'), question: field(event, raw, 'question') };
  const quote = nullable(event, raw, 'quote');
  return {
    kind,
    part: oneOf(event, raw, 'part', PLAN_NOTE_PARTS),
    key: field(event, raw, 'key'),
    quote,
    occurrence: quote === null ? null : whole(event, raw, 'occurrence'),
    revision: whole(event, raw, 'revision'),
  };
}

function sourceOf(event: PlanResearchEvent, value: unknown): ResearchSource {
  const raw = rawOf(event, value, 'source');
  return { url: field(event, raw, 'url'), site: field(event, raw, 'site'), title: nullable(event, raw, 'title') };
}

function shotListOf(event: PlanResearchEvent, value: unknown): FilmShotList | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = rawOf(event, value, 'shotList');
  const extra = Object.keys(raw).filter((key) => key !== 'url' && key !== 'steps');
  if (extra.length > 0) throw new PlanResearchEventError(event.seq, 'has a shot list with unknown fields');
  const address = filmAddressCheck(raw['url']);
  if (!address.ok) throw new PlanResearchEventError(event.seq, 'has a shot list with an address GC does not film');
  const steps = filmStepsCheck(raw['steps'], 'steps');
  if (!steps.ok) throw new PlanResearchEventError(event.seq, 'has a shot list with steps GC does not write');
  return { url: address.url, steps: steps.steps };
}

function resultOf(event: PlanResearchEvent, value: unknown): ResearchResult | null {
  if (value === null) return null;
  const raw = rawOf(event, value, 'result');
  const shotList = shotListOf(event, raw['shotList']);
  return {
    found: oneOf(event, raw, 'found', RESEARCH_FOUND),
    answer: field(event, raw, 'answer'),
    facts: list(event, raw, 'facts').map((item) => {
      const fact = rawOf(event, item, 'fact');
      return { says: field(event, fact, 'says'), quote: field(event, fact, 'quote'), source: sourceOf(event, fact['source']) };
    }),
    options: list(event, raw, 'options').map((item) => {
      const option = rawOf(event, item, 'option');
      return { label: field(event, option, 'label'), why: field(event, option, 'why') };
    }),
    ...(shotList === undefined ? {} : { shotList }),
  };
}

export interface PlanResearchUnreadable {
  readonly seq: number;
  readonly run: string | null;
  readonly error: PlanResearchEventError;
}

export interface PlanResearchRead {
  readonly runs: readonly PlanResearchRun[];
  readonly unreadable: readonly PlanResearchUnreadable[];
}

/**
 * A plan's Research runs from their `plan.research.*` events, oldest
 * first. An event GC would not have written costs the run it names, not
 * the plan: that run is left out, with the events after it that name it,
 * and the event is listed in `unreadable`; nothing is guessed. A run whose
 * start cannot be read is one run, however many of its events follow.
 */
export function readPlanResearch(events: readonly PlanResearchEvent[]): PlanResearchRead {
  const runs = new Map<string, PlanResearchRun>();
  const unreadable: PlanResearchUnreadable[] = [];
  const lost = new Set<string>();
  const unnamedStarts: number[] = [];
  for (const event of events) {
    const name = isRaw(event.payload) && typeof event.payload['run'] === 'string' ? event.payload['run'] : null;
    if (name !== null && lost.has(name)) continue;
    if (name !== null && event.kind !== 'plan.research.started' && !runs.has(name) && unnamedStarts.length > 0) {
      const at = unnamedStarts.shift()!;
      unreadable[at] = { ...unreadable[at]!, run: name };
      lost.add(name);
      continue;
    }
    try {
      applyResearchEvent(runs, event);
    } catch (error) {
      if (!(error instanceof PlanResearchEventError)) throw error;
      if (name === null && event.kind === 'plan.research.started') unnamedStarts.push(unreadable.length);
      unreadable.push({ seq: event.seq, run: name, error });
      if (name !== null) {
        lost.add(name);
        runs.delete(name);
      }
    }
  }
  return { runs: [...runs.values()].sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))), unreadable };
}

function applyResearchEvent(runs: Map<string, PlanResearchRun>, event: PlanResearchEvent): void {
  const raw = rawOf(event, event.payload, 'payload');
  const at = field(event, raw, 'at');
  const need = (): PlanResearchRun => {
    const id = field(event, raw, 'run');
    const run = runs.get(id);
    if (run === undefined) throw new PlanResearchEventError(event.seq, `names run ${id}, which is not there`);
    return run;
  };
  switch (event.kind) {
    case 'plan.research.started': {
      const id = field(event, raw, 'run');
      if (!PLAN_RESEARCH_ID.test(id)) throw new PlanResearchEventError(event.seq, `starts a run named "${id.slice(0, 20)}"`);
      if (runs.has(id)) throw new PlanResearchEventError(event.seq, `starts run ${id} again`);
      const search = raw['search'];
      if (typeof search !== 'boolean') throw new PlanResearchEventError(event.seq, 'has no "search"');
      runs.set(id, {
        id, revision: whole(event, raw, 'revision'), startedAt: at, question: field(event, raw, 'question'), about: aboutOf(event, raw['about']), search,
        state: 'waiting', detail: null, endedAt: null, pages: [], queries: [], result: null, sorted: null, running: true,
      });
      return;
    }
    case 'plan.research.reading': {
      const run = need();
      if (run.state !== 'waiting') throw new PlanResearchEventError(event.seq, `reads run ${run.id}, which is ${run.state}`);
      runs.set(run.id, { ...run, state: 'reading' });
      return;
    }
    case 'plan.research.page': {
      const run = need();
      if (run.state !== 'reading') throw new PlanResearchEventError(event.seq, `adds a page to run ${run.id}, which is ${run.state}`);
      runs.set(run.id, { ...run, pages: [...run.pages, sourceOf(event, raw['page'])] });
      return;
    }
    case 'plan.research.ended': {
      const run = need();
      if (!run.running) throw new PlanResearchEventError(event.seq, `ends run ${run.id} again`);
      const outcome: HelperOutcome = oneOf(event, raw, 'outcome', HELPER_OUTCOMES);
      const result = resultOf(event, raw['result']);
      if ((outcome === 'done') !== (result !== null)) throw new PlanResearchEventError(event.seq, `ends run ${run.id} ${outcome} ${result === null ? 'with no result' : 'with a result'}`);
      const queries = list(event, raw, 'queries').map((query) => {
        if (typeof query !== 'string') throw new PlanResearchEventError(event.seq, 'holds a search that is not words');
        return query;
      });
      runs.set(run.id, { ...run, state: outcome, detail: nullable(event, raw, 'detail'), endedAt: at, queries, result, running: false });
      return;
    }
    case 'plan.research.sorted': {
      const run = need();
      if (run.result === null) throw new PlanResearchEventError(event.seq, `sorts run ${run.id}, which has no result`);
      if (run.sorted !== null) throw new PlanResearchEventError(event.seq, `sorts run ${run.id} again`);
      const how = oneOf(event, raw, 'how', ['note', 'dropped'] as const);
      runs.set(run.id, { ...run, sorted: { how, note: how === 'note' ? field(event, raw, 'note') : null, at } });
      return;
    }
    default:
      throw new PlanResearchEventError(event.seq, `is a "${event.kind}"`);
  }
}

/** The results still to sort, oldest first. */
export function researchToSort(runs: readonly PlanResearchRun[]): readonly PlanResearchRun[] {
  return runs.filter((run) => run.result !== null && run.sorted === null);
}

/** What one Research takes, as the button says it. */
export const RESEARCH_COST_WORDS = 'about as much as one review of a pull request';
