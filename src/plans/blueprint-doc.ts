import { hasRefusedReasonChars, invisibleCharacterIn, isRefusedReasonCharacter, SOFT_HYPHEN } from '../notifications/owner-language.js';
import { BUILD_HEIST_PROFILES, type BuildHeistProfileName } from './profile-names.js';
import { buildCycle, buildOrderLines, BUILD_TOGETHER_NOTE, markdownLiteral, markdownUnescape, markdownWithoutHeadings, orderPartsMarkdown } from './build-plan.js';

/**
 * The Blueprint as a document (#693 phase 2, docs/PLAN-ROOM.md "The
 * Blueprint"). Pure, with no Node import, so the page imports it as it is:
 * the backend parses a write with it, and the page draws and compares what
 * it parsed.
 *
 * A revision is one of two formats. Format 1 is phase 1's Markdown, which
 * stays readable but is no longer written. Format 2 is a JSON document with
 * fixed sections, requirement ids, the planner's assumptions, parked ideas
 * and the flow ("How it works"), which GC draws. Decisions are not in the
 * document: they are the plan's answered cards, and `blueprintMarkdown`
 * reads them from there, so the planner never retypes an answer.
 *
 * What the owner marks (an assumption kept, an idea starred) lives outside
 * revisions (`PlanMark`), so a new revision cannot erase it.
 */

/** Phase 1's Markdown: still read, never written again. */
export const BLUEPRINT_FORMAT_MARKDOWN = 1;
/** The JSON document below. */
export const BLUEPRINT_FORMAT_DOCUMENT = 2;
export const BLUEPRINT_FORMATS = [BLUEPRINT_FORMAT_MARKDOWN, BLUEPRINT_FORMAT_DOCUMENT] as const;
export type BlueprintFormat = (typeof BLUEPRINT_FORMATS)[number];

export const BLUEPRINT_SHAPES = ['drafting', 'agreed'] as const;
/** `agreed`: the owner agreed to the requirements and to how it is built,
 * and no card waits (roles/margo.md, "When it is settled"). */
export type BlueprintShape = (typeof BLUEPRINT_SHAPES)[number];

export const BLUEPRINT_SECTION_KEYS = ['what', 'who', 'done', 'scope', 'today', 'how'] as const;
export type BlueprintSectionKey = (typeof BLUEPRINT_SECTION_KEYS)[number];
/** Every document has these four; `today` and `how` may be null. */
export const BLUEPRINT_REQUIRED_SECTIONS: readonly BlueprintSectionKey[] = ['what', 'who', 'done', 'scope'];
export const BLUEPRINT_SECTION_TITLES: Readonly<Record<BlueprintSectionKey, string>> = {
  what: 'What this is',
  who: 'Who it is for',
  done: 'What done looks like',
  scope: 'In and out',
  today: 'What is there today',
  how: 'How it is built',
};

export const FLOW_STEP_KINDS = ['start', 'step', 'decision', 'end'] as const;
export type FlowStepKind = (typeof FLOW_STEP_KINDS)[number];

/** The pictures a step can carry in the flow diagram (look A): the names
 * of the drawing's icon set. A step without one gets the question mark. */
export const FLOW_STEP_ICONS = [
  'flag', 'barcode', 'list', 'server', 'eye', 'check', 'signal', 'sync', 'phone', 'clock', 'listcheck',
  'home', 'done', 'bell', 'basket', 'sheet', 'oven', 'map', 'van', 'message', 'calendar', 'question',
] as const;
export type FlowStepIcon = (typeof FLOW_STEP_ICONS)[number];

/** The limits a document is held to. The whole document's text stays within
 * `BLUEPRINT_DOCUMENT_MAX_CHARS`, which with JSON's six-byte escape for a
 * non-ASCII character still fits the routes' 1 MiB body. */
export const BLUEPRINT_DOCUMENT_MAX_CHARS = 100_000;
export const BLUEPRINT_SECTION_MAX_CHARS = 20_000;
export const BLUEPRINT_REQUIREMENT_MAX_CHARS = 500;
export const BLUEPRINT_MAX_REQUIREMENTS = 200;
export const BLUEPRINT_ASSUMPTION_MAX_CHARS = 300;
export const BLUEPRINT_QUOTE_MAX_CHARS = 200;
export const BLUEPRINT_MAX_ASSUMPTIONS = 100;
export const BLUEPRINT_IDEA_MAX_CHARS = 300;
export const BLUEPRINT_MAX_IDEAS = 100;
export const FLOW_MAX_LANES = 6;
export const FLOW_MAX_STEPS = 40;
export const FLOW_LANE_NAME_MAX_CHARS = 40;
export const FLOW_STEP_TITLE_MAX_CHARS = 60;
export const FLOW_STEP_SUB_MAX_CHARS = 60;
export const FLOW_STEP_WHAT_MAX_CHARS = 600;
export const FLOW_BRANCH_LABEL_MAX_CHARS = 30;
/** A decision shows two or three ways on. */
export const FLOW_MIN_BRANCHES = 2;
export const FLOW_MAX_BRANCHES = 3;
/** Names in one step's `decidedBy` or `requirements`. */
export const FLOW_MAX_REFS = 12;
/** The build plan's limits (#693 phase 3). A heist is one pull request, so
 * it covers a handful of requirements and waits on a few others; its words
 * are a short name, a paragraph of what it delivers, and how it is checked. */
export const BUILD_MAX_HEISTS = 30;
export const BUILD_HEIST_TITLE_MAX_CHARS = 60;
/** GC's name for the heist that sets a new repository up, whatever the
 * repository is called (docs/PLAN-ROOM.md, "A plan without a repository"). */
export const SET_UP_TITLE = 'Set up the repository';
export const BUILD_HEIST_GOAL_MAX_CHARS = 1_000;
export const BUILD_HEIST_VERIFY_MAX_CHARS = 1_000;
export const BUILD_HEIST_BECAUSE_MAX_CHARS = 200;
/** Requirement ids one heist covers. */
export const BUILD_MAX_COVERS = 12;
/** Heists one heist waits on. */
export const BUILD_MAX_AFTER = 8;
/** A refusal lists at most this many problems, then counts the rest. */
export const BLUEPRINT_MAX_PROBLEMS = 20;
/** A refusal repeats at most this much of any name it was sent. */
export const BLUEPRINT_ECHO_MAX_CHARS = 64;

export interface BlueprintSections {
  readonly what: string;
  readonly who: string;
  readonly done: string;
  readonly scope: string;
  /** For a plan tied to a repository: what is there that the plan builds on. */
  readonly today: string | null;
  readonly how: string | null;
}

export interface BlueprintRequirement {
  /** `R1`, `R2`, …: never changed, never reused, never removed. */
  readonly id: string;
  readonly text: string;
  /** A dropped requirement keeps its id and says so. */
  readonly dropped: boolean;
}

export interface BlueprintAssumption {
  readonly key: string;
  /** What the planner decided without asking, in one line. */
  readonly says: string;
  /** Where it shows in the text: a section key or a requirement id, with
   * `quote` the exact words there. Both are null for one that shows only in
   * the Assumed list. */
  readonly on: string | null;
  readonly quote: string | null;
}

export interface BlueprintIdea {
  readonly key: string;
  readonly text: string;
}

export interface FlowLane {
  readonly id: string;
  /** One of the plan's own people ("Your partner"), or the app itself. */
  readonly name: string;
  readonly app: boolean;
}

export interface FlowBranch {
  readonly label: string;
  readonly to: string;
  /** A side trip; the other branch is the usual way. */
  readonly side: boolean;
}

export interface FlowStep {
  readonly id: string;
  /** Null exactly when `behind` is true. */
  readonly lane: string | null;
  readonly kind: FlowStepKind;
  readonly title: string;
  readonly sub: string | null;
  /** What happens, for the step's panel. */
  readonly what: string | null;
  /** Its picture in the diagram; null draws the question mark. */
  readonly icon: FlowStepIcon | null;
  /** Start and step kinds only. */
  readonly next: string | null;
  /** Decisions only: 2 or 3. */
  readonly branches: readonly FlowBranch[];
  /** Behind the scenes: drawn only when the owner asks to see it. */
  readonly behind: boolean;
  /** A dashed step (plain steps only): the key of the card, still waiting
   * when the revision was written, that decides it. Drawn solid as soon as
   * that card is answered. */
  readonly unsure: string | null;
  /** The answered cards (by key) and the assumptions (by key) this step
   * comes from. A card key and an assumption key are never the same. When
   * one of these cards reads `changedSinceBlueprint` in the plan's view, its
   * answer is no longer the one the revision was drawn from. */
  readonly decidedBy: readonly string[];
  readonly requirements: readonly string[];
}

export interface BlueprintFlow {
  readonly lanes: readonly FlowLane[];
  readonly steps: readonly FlowStep[];
}

export { BUILD_HEIST_PROFILES, type BuildHeistProfileName } from './profile-names.js';

/** One heist of the build plan: one pull request's worth of the plan. */
export interface BuildHeist {
  /** A slug, unique in the plan; what `after` names. */
  readonly key: string;
  /** A short name that reads inside a sentence ("Shared list"), unique in
   * the plan. */
  readonly title: string;
  /** What it delivers, in plain words. */
  readonly goal: string;
  /** How anyone can tell it works ("Done when"). */
  readonly verify: string;
  /** The requirement ids it builds: at least one, none dropped. */
  readonly covers: readonly string[];
  /** The heists that must be merged before it starts. */
  readonly after: readonly string[];
  /** Why it waits, a clause that follows "because"; null exactly when
   * `after` is empty. */
  readonly because: string | null;
  /** The game-dev task profile (designer, engineer or quick) a game plan
   * assigns to this heist; absent in a software plan. */
  readonly profile?: BuildHeistProfileName;
}

/** How the plan is built (#693 phase 3): the heists, each covering
 * requirements, and what waits for what. GC orders them into waves
 * (src/plans/build-plan.ts); every live requirement is covered. */
export interface BuildPlan {
  readonly heists: readonly BuildHeist[];
}

/** Format 2: what the planner writes, as GC stores it (every field present). */
export interface BlueprintDocument {
  readonly shape: BlueprintShape;
  readonly sections: BlueprintSections;
  readonly requirements: readonly BlueprintRequirement[];
  readonly assumptions: readonly BlueprintAssumption[];
  readonly ideas: readonly BlueprintIdea[];
  /** "How it works"; null until the planner draws it. */
  readonly flow: BlueprintFlow | null;
  /** The build plan; null until the planner writes one. A revision stored
   * before the build plan existed reads as null (src/ledger/plans.ts). */
  readonly build: BuildPlan | null;
  /** Pictures shown under a section's words, by section, each list pinned
   * (`home@2`, src/plans/pictures.ts). Left out when there are none, so a
   * document written before pictures reads the same. */
  readonly pictures?: BlueprintPictures;
}

/** A section's pictures: one, or a flip-through of two to six. */
export type BlueprintPictures = Readonly<Partial<Record<BlueprintSectionKey, readonly string[]>>>;

interface BlueprintRevisionBase {
  readonly planId: string;
  readonly revision: number;
  readonly createdAt: string;
}

/** One revision of a plan's Blueprint, as the routes send it. */
export type BlueprintRevision =
  | (BlueprintRevisionBase & { readonly format: 1; readonly body: string })
  | (BlueprintRevisionBase & { readonly format: 2; readonly document: BlueprintDocument });

/** A revision without its content, for the revision list. */
export interface BlueprintRevisionInfo {
  readonly revision: number;
  readonly createdAt: string;
  readonly format: BlueprintFormat;
}

export const PLAN_MARK_KINDS = ['kept', 'starred'] as const;
/** `kept`: the owner keeps an assumption as it is. `starred`: a parked idea
 * stays in the plan. */
export type PlanMarkKind = (typeof PLAN_MARK_KINDS)[number];

/** Something the owner marked, outside the revisions. */
export interface PlanMark {
  readonly kind: PlanMarkKind;
  readonly key: string;
  /** What was marked, as it read then: the assumption's `says` or the
   * idea's text. A keep lapses when the assumption's `says` changes. */
  readonly text: string;
  readonly markedAt: string;
}

export const PLAN_ABOUT_KINDS = ['step', 'assumption', 'heist'] as const;
export const PLAN_ABOUT_INTENTS = ['change', 'ask'] as const;

/** What an owner message is about, when it was sent from a step, an
 * assumption or a heist of the build plan rather than from a card. */
export interface PlanPartAbout {
  readonly kind: (typeof PLAN_ABOUT_KINDS)[number];
  /** The step's id, the assumption's key or the heist's key. */
  readonly key: string;
  /** `change`: the owner wants it different. `ask`: a question about it. */
  readonly intent: (typeof PLAN_ABOUT_INTENTS)[number];
  /** The revision the owner was looking at. */
  readonly revision: number;
}

/** The owner message that sent the tray's notes to the planner
 * (src/plans/notes.ts). Only GC writes it: the message route takes a part. */
export interface PlanNotesAbout {
  readonly kind: 'notes';
  /** The notes it carried, by id, in order. */
  readonly notes: readonly string[];
  /** The latest revision when they were sent. */
  readonly revision: number;
}

export type PlanMessageAbout = PlanPartAbout | PlanNotesAbout;

/** What a parse needs to know about the plan's cards. */
export interface BlueprintCardRef {
  readonly key: string;
  readonly status: 'open' | 'answered' | 'withdrawn';
  /** The card's kind, where the caller has it: an open `conflict` card
   * (#693 phase 6) holds only the heists whose part it is about, never the
   * version's agreement. */
  readonly card?: { readonly kind?: string; readonly conflict?: { readonly part?: string }; readonly board?: unknown };
}

export interface BlueprintParseContext {
  /** The plan's current document, when its current revision is one: every
   * requirement id in it must still be there. */
  readonly previous: BlueprintDocument | null;
  readonly cards: readonly BlueprintCardRef[];
  /** The plan's repository is one GC creates for it (it has none yet) or
   * created: its first heist sets the repository up and may build no
   * requirement (docs/PLAN-ROOM.md, "A plan without a repository").
   * Absent: false, as for every reader that checks a document on its own
   * (the page, the mock). */
  readonly setUpFirst?: boolean;
  /** The notes the owner sent that the planner has not closed, by id
   * (src/plans/notes.ts): while one waits, the Blueprint is not agreed. */
  readonly openNotes?: readonly string[];
  /** Pins one section's pictures against the plan's (`pinFigure`, in
   * src/plans/pictures.ts), or says what is wrong. Without it a document
   * naming pictures is refused. */
  readonly pinPictures?: (value: unknown) => { readonly ok: readonly string[] } | { readonly no: string };
  /** The plan's repository is an explicit game-dev repository: every build
   * heist not yet handed over carries a profile (`designer`, `engineer` or
   * `quick`); a software plan refuses profiles. Absent: false (software). */
  readonly gameDev?: boolean;
  /** Build heist keys an approval of this plan has handed over already: in
   * a game-dev plan they need no profile (work handed over before the
   * repository turned game-dev keeps the role settings it was given). */
  readonly handedOver?: ReadonlySet<string>;
}

export interface BlueprintProblem {
  /** Where, from the request body: `document.flow.steps[3].next`. */
  readonly path: string;
  readonly detail: string;
}

/** A document refused, with every problem found (up to
 * `BLUEPRINT_MAX_PROBLEMS`), so the planner can fix them all at once. */
export class BlueprintDocumentError extends Error {
  constructor(readonly problems: readonly BlueprintProblem[], readonly more: number) {
    const count = problems.length + more;
    super([
      `the Blueprint document has ${count === 1 ? 'a problem' : `${count} problems`}; fix ${count === 1 ? 'it' : 'them all'} and send the whole document again:`,
      ...problems.map((problem) => `- ${problem.path}: ${problem.detail}`),
      ...(more > 0 ? [`- and ${more} more`] : []),
    ].join('\n'));
    this.name = 'BlueprintDocumentError';
  }
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REQUIREMENT_ID = /^R[1-9][0-9]{0,3}$/;
const SLUG_RULE = 'a lowercase slug (a-z, 0-9, hyphen), at most 64 characters';

/** Something the request sent, as a refusal repeats it: without control or
 * text-direction characters (line breaks and tabs included), and cut to
 * `BLUEPRINT_ECHO_MAX_CHARS`, so a refusal stays short whatever was sent. */
export function echo(value: string): string {
  const shown = [...value].filter((char) => {
    const code = char.codePointAt(0) ?? 0;
    return code >= 0x20 && !isRefusedReasonCharacter(code);
  }).join('');
  return shown.length <= BLUEPRINT_ECHO_MAX_CHARS ? shown : `${shown.slice(0, BLUEPRINT_ECHO_MAX_CHARS)}…`;
}

type Raw = Record<string, unknown>;

/** The problems found so far. A parse records a problem and goes on, so one
 * refusal names everything wrong. Shared with the "How it works" drawing's
 * parser (src/explainers/explainer-doc.ts), which holds its own fields and
 * its flow to these rules. */
export class Problems {
  readonly list: BlueprintProblem[] = [];
  more = 0;
  add(path: string, detail: string): void {
    if (this.list.length < BLUEPRINT_MAX_PROBLEMS) this.list.push({ path, detail });
    else this.more += 1;
  }
  get any(): boolean {
    return this.list.length > 0;
  }
  throwIfAny(): void {
    if (this.any) throw new BlueprintDocumentError(this.list, this.more);
  }
}

function absent(value: unknown): boolean {
  return value === undefined || value === null;
}

function object(p: Problems, value: unknown, path: string, allowed: readonly string[]): Raw | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    p.add(path, 'must be an object');
    return undefined;
  }
  const raw = value as Raw;
  for (const key of Object.keys(raw)) {
    if (!allowed.includes(key)) p.add(`${path}.${echo(key)}`, `is not a field here (allowed: ${allowed.join(', ')})`);
  }
  return raw;
}

function list(p: Problems, value: unknown, path: string, max: number, min = 0): readonly unknown[] | undefined {
  if (absent(value)) {
    if (min > 0) p.add(path, `must be a list of at least ${min}`);
    return min > 0 ? undefined : [];
  }
  if (!Array.isArray(value)) {
    p.add(path, 'must be a list');
    return undefined;
  }
  if (value.length < min) p.add(path, `has ${value.length}; it needs at least ${min}`);
  if (value.length > max) p.add(path, `has ${value.length}; at most ${max} are allowed`);
  return value;
}

interface TextRule {
  readonly max: number;
  readonly multiline?: boolean;
  /** Stored in NFC, with each run of blanks in a line as one space: a
   * heist's title, goal and reason, which the order puts side by side. */
  readonly tidy?: boolean;
}

/** NFC, and each run of blanks (spaces of any width, tabs) in a line as one
 * space, with none at a line's end. */
export function tidyPlanText(value: string): string {
  return value.normalize('NFC').split('\n').map((line) => line.replace(/[\t\p{Zs}]+/gu, ' ').trimEnd()).join('\n');
}

/** Owner-readable text: a string, CRLF read as LF, no control, line-separator,
 * invisible or text-direction characters (an invisible one is named:
 * `invisibleCharacterIn`), trimmed, non-blank and bounded. The same rule as
 * every other text the planner writes (src/ledger/plans.ts). */
function text(p: Problems, value: unknown, path: string, rule: TextRule): string | undefined {
  if (typeof value !== 'string') {
    p.add(path, 'must be a string');
    return undefined;
  }
  const normal = value.replaceAll('\r\n', '\n').replaceAll(SOFT_HYPHEN, '');
  const invisible = invisibleCharacterIn(normal);
  if (invisible !== null) {
    p.add(path, `has ${invisible}: invisible and text-direction characters change what the owner reads, so leave it out`);
    return undefined;
  }
  if (hasRefusedReasonChars(normal)) {
    p.add(path, 'must not contain control or text-direction characters');
    return undefined;
  }
  if (rule.multiline !== true && normal.includes('\n')) {
    p.add(path, 'must be a single line');
    return undefined;
  }
  const trimmed = rule.tidy === true ? tidyPlanText(normal).trim() : normal.trim();
  if (trimmed === '') {
    p.add(path, 'must not be blank');
    return undefined;
  }
  if (trimmed.length > rule.max) {
    p.add(path, `must be at most ${rule.max} characters (it has ${trimmed.length})`);
    return undefined;
  }
  return trimmed;
}

/** Null when left out or null. */
function optionalText(p: Problems, value: unknown, path: string, rule: TextRule): string | null | undefined {
  return absent(value) ? null : text(p, value, path, rule);
}

/** The owner-readable text rules, shared with the drawing's parser
 * (src/explainers/explainer-doc.ts) so its title, question and sources are
 * held to what every flow text is held to. */
export { absent as isAbsent, list as parseList, object as parseObject, optionalText as parseOptionalText, text as parseText, type TextRule };

function flag(p: Problems, value: unknown, path: string): boolean | undefined {
  if (absent(value)) return false;
  if (typeof value !== 'boolean') {
    p.add(path, 'must be true or false');
    return undefined;
  }
  return value;
}

function slug(p: Problems, value: unknown, path: string): string | undefined {
  if (typeof value !== 'string' || !SLUG.test(value)) {
    p.add(path, `must be ${SLUG_RULE}`);
    return undefined;
  }
  return value;
}

function names(p: Problems, value: unknown, path: string, max = FLOW_MAX_REFS): readonly string[] | undefined {
  const entries = list(p, value, path, max);
  if (entries === undefined) return undefined;
  const out: string[] = [];
  entries.forEach((entry, index) => {
    if (typeof entry !== 'string' || entry === '') p.add(`${path}[${index}]`, 'must be a key or an id');
    else if (out.includes(entry)) p.add(`${path}[${index}]`, `"${echo(entry)}" is named twice`);
    else out.push(entry);
  });
  return out;
}

function parseSections(p: Problems, value: unknown): BlueprintSections | undefined {
  const raw = object(p, value, 'document.sections', BLUEPRINT_SECTION_KEYS);
  if (raw === undefined) return undefined;
  const rule = { max: BLUEPRINT_SECTION_MAX_CHARS, multiline: true };
  const required = (key: BlueprintSectionKey): string | undefined => text(p, raw[key], `document.sections.${key}`, rule);
  const sections = {
    what: required('what'),
    who: required('who'),
    done: required('done'),
    scope: required('scope'),
    today: optionalText(p, raw['today'], 'document.sections.today', rule),
    how: optionalText(p, raw['how'], 'document.sections.how', rule),
  };
  const { what, who, done, scope, today, how } = sections;
  if (what === undefined || who === undefined || done === undefined || scope === undefined || today === undefined || how === undefined) return undefined;
  return { what, who, done, scope, today, how };
}

function parseRequirements(p: Problems, value: unknown): readonly BlueprintRequirement[] | undefined {
  const entries = list(p, value, 'document.requirements', BLUEPRINT_MAX_REQUIREMENTS);
  if (entries === undefined) return undefined;
  const seen = new Set<string>();
  const out = entries.map((entry, index): BlueprintRequirement | undefined => {
    const path = `document.requirements[${index}]`;
    const raw = object(p, entry, path, ['id', 'text', 'dropped']);
    if (raw === undefined) return undefined;
    const id = raw['id'];
    if (typeof id !== 'string' || !REQUIREMENT_ID.test(id)) {
      p.add(`${path}.id`, 'must be R and a number from 1 (R1, R2, …)');
      return undefined;
    }
    if (seen.has(id)) p.add(`${path}.id`, `${id} is used twice; every requirement has its own id`);
    seen.add(id);
    const body = text(p, raw['text'], `${path}.text`, { max: BLUEPRINT_REQUIREMENT_MAX_CHARS });
    const dropped = flag(p, raw['dropped'], `${path}.dropped`);
    if (body === undefined || dropped === undefined) return undefined;
    return { id, text: body, dropped };
  });
  return out.every((entry) => entry !== undefined) ? (out as BlueprintRequirement[]) : undefined;
}

function parseAssumptions(p: Problems, value: unknown): readonly BlueprintAssumption[] | undefined {
  const entries = list(p, value, 'document.assumptions', BLUEPRINT_MAX_ASSUMPTIONS);
  if (entries === undefined) return undefined;
  const seen = new Set<string>();
  const out = entries.map((entry, index): BlueprintAssumption | undefined => {
    const path = `document.assumptions[${index}]`;
    const raw = object(p, entry, path, ['key', 'says', 'on', 'quote']);
    if (raw === undefined) return undefined;
    const key = slug(p, raw['key'], `${path}.key`);
    if (key !== undefined && seen.has(key)) p.add(`${path}.key`, `"${key}" is used twice`);
    if (key !== undefined) seen.add(key);
    const says = text(p, raw['says'], `${path}.says`, { max: BLUEPRINT_ASSUMPTION_MAX_CHARS });
    const on = absent(raw['on']) ? null : typeof raw['on'] === 'string' ? raw['on'] : undefined;
    if (on === undefined) p.add(`${path}.on`, 'must be a section key or a requirement id');
    const quote = optionalText(p, raw['quote'], `${path}.quote`, { max: BLUEPRINT_QUOTE_MAX_CHARS });
    if (on !== undefined && quote !== undefined && (on === null) !== (quote === null)) {
      p.add(`${path}.${on === null ? 'on' : 'quote'}`, '"on" and "quote" go together: name where the assumption shows and the exact words there, or leave both out');
    }
    if (key === undefined || says === undefined || on === undefined || quote === undefined) return undefined;
    return { key, says, on, quote };
  });
  return out.every((entry) => entry !== undefined) ? (out as BlueprintAssumption[]) : undefined;
}

function parseIdeas(p: Problems, value: unknown): readonly BlueprintIdea[] | undefined {
  const entries = list(p, value, 'document.ideas', BLUEPRINT_MAX_IDEAS);
  if (entries === undefined) return undefined;
  const seen = new Set<string>();
  const out = entries.map((entry, index): BlueprintIdea | undefined => {
    const path = `document.ideas[${index}]`;
    const raw = object(p, entry, path, ['key', 'text']);
    if (raw === undefined) return undefined;
    const key = slug(p, raw['key'], `${path}.key`);
    if (key !== undefined && seen.has(key)) p.add(`${path}.key`, `"${key}" is used twice`);
    if (key !== undefined) seen.add(key);
    const body = text(p, raw['text'], `${path}.text`, { max: BLUEPRINT_IDEA_MAX_CHARS });
    if (key === undefined || body === undefined) return undefined;
    return { key, text: body };
  });
  return out.every((entry) => entry !== undefined) ? (out as BlueprintIdea[]) : undefined;
}

const STEP_FIELDS = ['id', 'lane', 'kind', 'title', 'sub', 'what', 'icon', 'next', 'branches', 'behind', 'unsure', 'decidedBy', 'requirements'] as const;

/** A drawing of what exists has no plan around it: its steps leave the
 * plan's fields out (or empty), and any other value is refused by name. */
const PLAN_ONLY_STEP_FIELDS: Readonly<Record<'unsure' | 'decidedBy' | 'requirements', string>> = {
  unsure: 'is a plan\'s field (a step that waits on the owner\'s card); a drawing of what exists has no cards, so leave it out',
  decidedBy: 'is a plan\'s field (the cards and assumptions a step comes from); a drawing of what exists has neither, so leave it out',
  requirements: 'is a plan\'s field (the requirements a step builds); a drawing of what exists has none, so leave it out',
};

function parseStep(p: Problems, value: unknown, path: string, planFields: boolean): FlowStep | undefined {
  const raw = object(p, value, path, STEP_FIELDS);
  if (raw === undefined) return undefined;
  const id = slug(p, raw['id'], `${path}.id`);
  const kind = raw['kind'];
  if (typeof kind !== 'string' || !(FLOW_STEP_KINDS as readonly string[]).includes(kind)) {
    p.add(`${path}.kind`, `must be one of ${FLOW_STEP_KINDS.join(', ')}`);
  }
  const lane = absent(raw['lane']) ? null : slug(p, raw['lane'], `${path}.lane`);
  const title = text(p, raw['title'], `${path}.title`, { max: FLOW_STEP_TITLE_MAX_CHARS });
  const sub = optionalText(p, raw['sub'], `${path}.sub`, { max: FLOW_STEP_SUB_MAX_CHARS });
  const what = optionalText(p, raw['what'], `${path}.what`, { max: FLOW_STEP_WHAT_MAX_CHARS, multiline: true });
  const iconValue = raw['icon'];
  const icon = absent(iconValue) ? null
    : typeof iconValue === 'string' && (FLOW_STEP_ICONS as readonly string[]).includes(iconValue) ? iconValue as FlowStepIcon : undefined;
  if (icon === undefined) p.add(`${path}.icon`, `must be one of ${FLOW_STEP_ICONS.join(', ')}`);
  const next = absent(raw['next']) ? null : slug(p, raw['next'], `${path}.next`);
  const behind = flag(p, raw['behind'], `${path}.behind`);
  let unsure: string | null | undefined;
  let decidedBy: readonly string[] | undefined;
  let requirements: readonly string[] | undefined;
  if (planFields) {
    unsure = absent(raw['unsure']) ? null : slug(p, raw['unsure'], `${path}.unsure`);
    decidedBy = names(p, raw['decidedBy'], `${path}.decidedBy`);
    requirements = names(p, raw['requirements'], `${path}.requirements`);
  } else {
    const set = Object.entries(PLAN_ONLY_STEP_FIELDS).filter(([field]) => {
      const given = raw[field];
      return !absent(given) && !(Array.isArray(given) && given.length === 0);
    });
    for (const [field, detail] of set) p.add(`${path}.${field}`, detail);
    // A refused field leaves the step unparsed, like any other bad field.
    unsure = set.length === 0 ? null : undefined;
    decidedBy = [];
    requirements = [];
  }
  const branchList = list(p, raw['branches'], `${path}.branches`, FLOW_MAX_BRANCHES);
  const branches = branchList?.map((entry, index): FlowBranch | undefined => {
    const at = `${path}.branches[${index}]`;
    const branch = object(p, entry, at, ['label', 'to', 'side']);
    if (branch === undefined) return undefined;
    const label = text(p, branch['label'], `${at}.label`, { max: FLOW_BRANCH_LABEL_MAX_CHARS });
    const to = slug(p, branch['to'], `${at}.to`);
    const side = flag(p, branch['side'], `${at}.side`);
    if (label === undefined || to === undefined || side === undefined) return undefined;
    return { label, to, side };
  });
  if (id === undefined || lane === undefined || title === undefined || sub === undefined || what === undefined || icon === undefined || next === undefined ||
      behind === undefined || unsure === undefined || decidedBy === undefined || requirements === undefined ||
      branches === undefined || branches.some((branch) => branch === undefined) || !(FLOW_STEP_KINDS as readonly unknown[]).includes(kind)) {
    return undefined;
  }
  return {
    id, lane, kind: kind as FlowStepKind, title, sub, what, icon, next, branches: branches as FlowBranch[], behind, unsure, decidedBy, requirements,
  };
}

function parseFlow(p: Problems, value: unknown): BlueprintFlow | null | undefined {
  if (absent(value)) return null;
  return parseFlowAt(p, value, 'document.flow', true);
}

/** A flow's lanes and steps by shape, each problem under `root`
 * (`document.flow` in a Blueprint, `flow` in a drawing). Without
 * `planFields`, a step's plan fields must be left out. */
function parseFlowAt(p: Problems, value: unknown, root: string, planFields: boolean): BlueprintFlow | undefined {
  const raw = object(p, value, root, ['lanes', 'steps']);
  if (raw === undefined) return undefined;
  const laneList = list(p, raw['lanes'], `${root}.lanes`, FLOW_MAX_LANES, 1);
  const seenLanes = new Set<string>();
  let appLane: string | null = null;
  const lanes = laneList?.map((entry, index): FlowLane | undefined => {
    const path = `${root}.lanes[${index}]`;
    const lane = object(p, entry, path, ['id', 'name', 'app']);
    if (lane === undefined) return undefined;
    const id = slug(p, lane['id'], `${path}.id`);
    if (id !== undefined && seenLanes.has(id)) p.add(`${path}.id`, `"${id}" is used twice`);
    if (id !== undefined) seenLanes.add(id);
    const name = text(p, lane['name'], `${path}.name`, { max: FLOW_LANE_NAME_MAX_CHARS });
    const app = flag(p, lane['app'], `${path}.app`);
    if (app === true) {
      if (appLane !== null) p.add(`${path}.app`, `only one lane is the app, and "${appLane}" already is: mark the plan's people without "app"`);
      else appLane = id ?? `lanes[${index}]`;
    }
    if (id === undefined || name === undefined || app === undefined) return undefined;
    return { id, name, app };
  });
  const stepList = list(p, raw['steps'], `${root}.steps`, FLOW_MAX_STEPS, 2);
  const seenSteps = new Set<string>();
  const steps = stepList?.map((entry, index): FlowStep | undefined => {
    const step = parseStep(p, entry, `${root}.steps[${index}]`, planFields);
    if (step !== undefined && seenSteps.has(step.id)) p.add(`${root}.steps[${index}].id`, `"${step.id}" is used twice`);
    if (step !== undefined) seenSteps.add(step.id);
    return step;
  });
  if (lanes === undefined || steps === undefined || lanes.some((lane) => lane === undefined) || steps.some((step) => step === undefined)) return undefined;
  return { lanes: lanes as FlowLane[], steps: steps as FlowStep[] };
}

const HEIST_FIELDS = ['key', 'title', 'goal', 'verify', 'covers', 'after', 'because', 'profile'] as const;

/** Punctuation a heist's title may not end in: the order puts titles inside
 * its sentences ("once Accounts is merged"). */
const TITLE_END = /[.,;:!?…。、，！？；：؟،؛]$/u;

/** Two titles are the same name when they match like this: compatibility
 * forms folded (NFKC), case folded, and the zero-width joiners some scripts
 * and emoji need left out. */
function titleKey(title: string): string {
  return title.normalize('NFKC').replace(/[\u200c\u200d]/gu, '').toUpperCase().toLowerCase();
}

function parseHeist(p: Problems, value: unknown, path: string): BuildHeist | undefined {
  const raw = object(p, value, path, HEIST_FIELDS);
  if (raw === undefined) return undefined;
  const key = slug(p, raw['key'], `${path}.key`);
  const title = text(p, raw['title'], `${path}.title`, { max: BUILD_HEIST_TITLE_MAX_CHARS, tidy: true });
  if (title !== undefined && !/[\p{L}\p{N}]/u.test(title)) {
    p.add(`${path}.title`, 'has no letter or digit: a title is a name the owner reads in the order');
  } else if (title !== undefined && TITLE_END.test(title)) {
    p.add(`${path}.title`, `ends in "${[...title].at(-1)!}": a title is a name, not a sentence, so leave it off`);
  }
  const goal = text(p, raw['goal'], `${path}.goal`, { max: BUILD_HEIST_GOAL_MAX_CHARS, multiline: true, tidy: true });
  const verify = text(p, raw['verify'], `${path}.verify`, { max: BUILD_HEIST_VERIFY_MAX_CHARS, multiline: true });
  const covers = names(p, raw['covers'], `${path}.covers`, BUILD_MAX_COVERS);
  const after = names(p, raw['after'], `${path}.after`, BUILD_MAX_AFTER);
  const because = optionalText(p, raw['because'], `${path}.because`, { max: BUILD_HEIST_BECAUSE_MAX_CHARS, tidy: true });
  if (typeof because === 'string' && /^because\b/iu.test(because)) {
    p.add(`${path}.because`, 'starts with "because": GC writes that word, so give only the reason ("lists belong to an account")');
  }
  const profileValue = raw['profile'];
  let profile: BuildHeistProfileName | undefined;
  if (profileValue !== undefined && profileValue !== null) {
    if (typeof profileValue !== 'string' || !(BUILD_HEIST_PROFILES as readonly string[]).includes(profileValue)) {
      p.add(`${path}.profile`, `must be one of ${BUILD_HEIST_PROFILES.join(', ')}`);
    } else {
      profile = profileValue as BuildHeistProfileName;
    }
  }
  if (key === undefined || title === undefined || goal === undefined || verify === undefined || covers === undefined || after === undefined || because === undefined) return undefined;
  return { key, title, goal, verify, covers, after, because, ...(profile === undefined ? {} : { profile }) };
}

function parseBuild(p: Problems, value: unknown): BuildPlan | null | undefined {
  if (absent(value)) return null;
  const raw = object(p, value, 'document.build', ['heists']);
  if (raw === undefined) return undefined;
  const entries = list(p, raw['heists'], 'document.build.heists', BUILD_MAX_HEISTS, 1);
  if (entries === undefined) return undefined;
  const heists = entries.map((entry, index) => parseHeist(p, entry, `document.build.heists[${index}]`));
  if (heists.some((heist) => heist === undefined)) return undefined;
  return { heists: heists as BuildHeist[] };
}

function documentChars(doc: BlueprintDocument): number {
  let total = 0;
  const add = (value: string | null): void => { total += value?.length ?? 0; };
  for (const key of BLUEPRINT_SECTION_KEYS) add(doc.sections[key]);
  for (const requirement of doc.requirements) add(requirement.text);
  for (const assumption of doc.assumptions) { add(assumption.says); add(assumption.quote); }
  for (const idea of doc.ideas) add(idea.text);
  for (const lane of doc.flow?.lanes ?? []) add(lane.name);
  for (const step of doc.flow?.steps ?? []) {
    add(step.title); add(step.sub); add(step.what);
    for (const branch of step.branches) add(branch.label);
  }
  for (const heist of doc.build?.heists ?? []) {
    add(heist.title); add(heist.goal); add(heist.verify); add(heist.because); add(heist.profile ?? null);
  }
  return total;
}

/** The text an assumption's `on` names, as written, or undefined when it
 * names nothing. */
export function blueprintBlockText(doc: BlueprintDocument, on: string): string | null | undefined {
  if ((BLUEPRINT_SECTION_KEYS as readonly string[]).includes(on)) return doc.sections[on as BlueprintSectionKey];
  return doc.requirements.find((requirement) => requirement.id === on)?.text;
}

/** The text an assumption's `on` names as the page shows it: a section's
 * Markdown through `blueprintShownText`, a requirement's line through the
 * same inline rules. An assumption's `quote` is found in this. */
export function blueprintShownBlock(doc: BlueprintDocument, on: string): string | null | undefined {
  const block = blueprintBlockText(doc, on);
  if (block === null || block === undefined) return block;
  return (BLUEPRINT_SECTION_KEYS as readonly string[]).includes(on) ? blueprintShownText(block) : shownInline(block);
}

/** `pictures`: by section key, a list of picture keys, each section one the
 * document writes; pinned by the context. Absent, null or empty: none. */
function parsePictures(p: Problems, value: unknown, sections: BlueprintSections | undefined, context: BlueprintParseContext): BlueprintPictures | null {
  if (value === undefined || value === null) return null;
  const raw = object(p, value, 'document.pictures', BLUEPRINT_SECTION_KEYS);
  if (raw === undefined) return null;
  const pictures: Partial<Record<BlueprintSectionKey, readonly string[]>> = {};
  for (const key of BLUEPRINT_SECTION_KEYS) {
    const listed = raw[key];
    if (listed === undefined || listed === null || (Array.isArray(listed) && listed.length === 0)) continue;
    const path = `document.pictures.${key}`;
    if (sections !== undefined && sections[key] === null) {
      p.add(path, `names pictures for “${BLUEPRINT_SECTION_TITLES[key]}”, which this document leaves out: write the section, or show them in another`);
      continue;
    }
    if (context.pinPictures === undefined) {
      p.add(path, 'names pictures, which this plan cannot show');
      continue;
    }
    const pinned = context.pinPictures(listed);
    if ('no' in pinned) p.add(path, pinned.no);
    else pictures[key] = pinned.ok;
  }
  return Object.keys(pictures).length === 0 ? null : pictures;
}

function checkReferences(p: Problems, doc: BlueprintDocument, context: BlueprintParseContext): void {
  const ids = new Set(doc.requirements.map((requirement) => requirement.id));
  for (const earlier of context.previous?.requirements ?? []) {
    if (!ids.has(earlier.id)) {
      p.add('document.requirements', `${earlier.id} is missing: an id is never removed or reused; keep it with "dropped": true`);
    }
  }
  const cardKeys = new Set(context.cards.map((card) => card.key));
  doc.assumptions.forEach((assumption, index) => {
    if (cardKeys.has(assumption.key)) {
      p.add(`document.assumptions[${index}].key`, `"${assumption.key}" is the key of a card of this plan: give the assumption a key of its own, so a step's "decidedBy" names one thing`);
    }
    if (assumption.on === null || assumption.quote === null) return;
    const block = blueprintShownBlock(doc, assumption.on);
    if (block === undefined) {
      p.add(`document.assumptions[${index}].on`, `"${echo(assumption.on)}" is not a section (${BLUEPRINT_SECTION_KEYS.join(', ')}) or a requirement id`);
    } else if (block === null) {
      p.add(`document.assumptions[${index}].on`, `the section "${assumption.on}" is empty in this document`);
    } else if (!block.includes(assumption.quote)) {
      p.add(`document.assumptions[${index}].quote`,
        `"${echo(assumption.quote)}" is not in ${assumption.on} as the page shows it (Markdown marks such as ** taken out): quote its exact words, so the page can mark them`);
    }
  });
  if (doc.shape === 'agreed') for (const problem of agreeBlockProblems(doc, context)) p.add(problem.path, problem.detail);
}

/** The problems `agreeBlocks` gives an agreed document, in the planner's
 * words: the parse says them, and the owner's agree on the Plan page tells
 * them from every other problem of the same parse (`agree_redraw`). */
export function agreeBlockProblems(doc: Pick<BlueprintDocument, 'build' | 'requirements'>, context: Pick<BlueprintParseContext, 'cards' | 'openNotes'>): readonly BlueprintProblem[] {
  const blocks = agreeBlocks(doc, context);
  const out: BlueprintProblem[] = [];
  if (blocks.cards.length > 0) {
    out.push({ path: 'document.shape', detail: `cannot be "agreed" while cards wait for the owner (${blocks.cards.join(', ')}); a Blueprint is settled only when no card is waiting` });
  }
  if (blocks.notes.length > 0) {
    out.push({ path: 'document.shape', detail: `cannot be "agreed" while notes the owner sent wait for you to close them (${blocks.notes.join(', ')}); close each one first` });
  }
  if (blocks.noBuildPlan) {
    const live = doc.requirements.some((requirement) => !requirement.dropped);
    out.push({ path: 'document.build', detail: `is missing: an "agreed" Blueprint is built from, so it carries its build plan. ${live ? '' : 'Write the requirements first, then '}${live ? 'Add' : 'add'} "build": {"heists": [...]}, each heist with key, title, goal, verify and covers, so every requirement that still applies is built (roles/margo.md, "The build plan")` });
  }
  return out;
}

/** What keeps a version from being agreed: the cards that wait for the
 * owner, the notes the owner sent that wait for the planner, and a missing
 * build plan. One set of rules for the planner's agreed write (the parse
 * above), the owner's press on the Plan page and the build view that says
 * before it whether the press goes through (#808). */
export interface AgreeBlocks {
  /** The waiting cards' keys, in the deck's order. */
  readonly cards: readonly string[];
  /** The waiting notes' ids. */
  readonly notes: readonly string[];
  readonly noBuildPlan: boolean;
}

/** The newest version as the owner's agree on the Plan page reads it
 * (#808, the ledger's `planBlueprintAgreeable`): an agreed version, read
 * no further, or a draft with what keeps it from being agreed. Whether the
 * plan is archived rides along, so one function (`agreeStanding`,
 * src/plans/build-rules.ts) answers the build view and the plans' summary
 * alike. */
export type AgreeRead =
  | { readonly revision: number; readonly archived: boolean; readonly shape: 'agreed' }
  | AgreeDraft;

/** A draft as the agree rules read it: `agreeBlocks`, and `redraw` when
 * the draft, as the agreed copy GC would write, fails the planner's own
 * parse against the plan as it stands now for any other reason (a step
 * dashed on a card answered since). */
export interface AgreeDraft extends AgreeBlocks {
  readonly revision: number;
  readonly archived: boolean;
  readonly shape: 'drafting';
  /** The cards answered since the draft was drawn, by key in the deck's
   * order: answered after the version was written, or before it but after
   * its writer read the answers (its `changedSinceBlueprint`), cards settled
   * outside the flow left out as `agreeBlocks` leaves them (#808 A2). GC's
   * agreed copy keeps the draft's knowledge, so it would not be drawn from
   * them; the owner agrees the next version Margo writes from them. A rule
   * of the page's agree only: Margo's own agreed write records what her
   * turn read. */
  readonly answersSince: readonly string[];
  readonly redraw: boolean;
}

/** A card the Blueprint's flow is drawn from: not a heist's conflict card
 * and not a decision board, which are settled outside the flow. A heist's
 * conflict with the plan holds only the heists whose part it is about
 * (#693 phase 6): with two open, the answer to the first must still reach
 * a version that can be agreed and approved. A board (#745) may wait on an
 * agreed plan. */
export function drawnInTheFlow(card: BlueprintCardRef): boolean {
  return card.card?.kind !== 'conflict' && card.card?.board === undefined;
}

export function agreeBlocks(doc: Pick<BlueprintDocument, 'build'>, context: Pick<BlueprintParseContext, 'cards' | 'openNotes'>): AgreeBlocks {
  const cards = context.cards.filter((card) => card.status === 'open' && drawnInTheFlow(card)).map((card) => card.key);
  return { cards, notes: context.openNotes ?? [], noBuildPlan: doc.build === null };
}

/** A plan view's draft as `answersOnlyMargoDraws` (src/plans/build-rules.ts)
 * reads it, without parsing it: the same holds as `planBlueprintAgreeable`'s
 * but `redraw`, with each card's `changedSinceBlueprint` (the same notion,
 * against the same knowledge) as `answersSince`. Null without a format-2
 * version. */
export function agreeWaitOf(view: {
  readonly plan: { readonly status: string };
  readonly blueprint: BlueprintRevision | null;
  readonly questions: readonly (BlueprintCardRef & { readonly changedSinceBlueprint: boolean })[];
  readonly notes: readonly { readonly id: string; readonly status: string }[];
}): AgreeWaitRead | null {
  if (view.blueprint?.format !== 2) return null;
  const { document } = view.blueprint;
  if (document.shape === 'agreed') return { shape: 'agreed' };
  const openNotes = view.notes.filter((note) => note.status === 'sent').map((note) => note.id);
  return {
    shape: 'drafting',
    archived: view.plan.status === 'archived',
    ...agreeBlocks(document, { cards: view.questions, openNotes }),
    answersSince: view.questions.filter((question) => drawnInTheFlow(question) && question.changedSinceBlueprint).map((question) => question.key),
  };
}

/** `agreeWaitOf`'s answer: an agreed version, or a draft's holds but `redraw`. */
export type AgreeWaitRead = { readonly shape: 'agreed' } | (AgreeBlocks & { readonly shape: 'drafting'; readonly archived: boolean; readonly answersSince: readonly string[] });

/** The Blueprint's flow: the flow's own rules, and each step's plan fields
 * against the plan's cards, assumptions and requirements, checked in the
 * step's turn so the problems keep their order. */
function checkFlow(p: Problems, doc: BlueprintDocument, flow: BlueprintFlow, context: BlueprintParseContext): void {
  const requirementIds = new Set(doc.requirements.map((requirement) => requirement.id));
  const assumptionKeys = new Set(doc.assumptions.map((assumption) => assumption.key));
  const cards = new Map(context.cards.map((card) => [card.key, card.status]));
  checkFlowRules(p, flow, 'document.flow', (step, path, named) => {
    if (step.unsure !== null) {
      const status = cards.get(step.unsure);
      if (status === undefined) p.add(`${path}.unsure`, `"${step.unsure}" is not a card of this plan: ask the card first, then draw the step that waits on it`);
      else if (status === 'withdrawn') p.add(`${path}.unsure`, `the card "${step.unsure}" was withdrawn: ask it again or draw the step as decided`);
      else if (status === 'answered') {
        p.add(`${path}.unsure`, `the card "${step.unsure}" is answered: draw the step as decided (leave "unsure" out and name the card in "decidedBy")`);
      }
      if (step.kind !== 'step') p.add(`${path}.unsure`, `${named} is ${step.kind === 'end' ? 'an' : 'a'} ${step.kind}; only a plain step waits on a card`);
      else if (step.behind) p.add(`${path}.unsure`, `${named} waits on the owner's answer, so it cannot be behind the scenes`);
    }
    step.decidedBy.forEach((name, at) => {
      const status = cards.get(name);
      if (status === 'open') {
        p.add(`${path}.decidedBy[${at}]`, `the card "${name}" still waits for the owner: a step that waits on it names it in "unsure"; "decidedBy" names answered cards and assumptions`);
      } else if (status !== 'answered' && !assumptionKeys.has(name)) {
        p.add(`${path}.decidedBy[${at}]`, `"${echo(name)}" is neither an answered card of this plan nor an assumption in this document`);
      }
    });
    step.requirements.forEach((id, at) => {
      if (!requirementIds.has(id)) p.add(`${path}.requirements[${at}]`, `${echo(id)} is not a requirement in this document`);
    });
  });
}

/** What a caller checks of one step beyond the flow's own rules. */
type FlowStepCheck = (step: FlowStep, path: string, named: string) => void;

/**
 * The flow's own rules, each problem under `at`: lanes, steps, branches and
 * the roads between them (one start, an end, every step reached and
 * reaching an end, the same with the behind-the-scenes steps hidden).
 * `stepCheck` runs at the end of each step's own checks.
 */
function checkFlowRules(p: Problems, flow: BlueprintFlow, root: string, stepCheck?: FlowStepCheck): void {
  const laneIds = flow.lanes.map((lane) => lane.id);
  const stepIds = flow.steps.map((step) => step.id);
  const byId = new Map(flow.steps.map((step) => [step.id, step]));
  const stepNames = (): string => stepIds.join(', ');
  const edges = new Map<string, string[]>();

  /** Where a target shows once behind-the-scenes steps are hidden (the
   * diagram's default): the first step on from it that is not behind, with
   * the hidden steps passed on the way; null for a hidden step that never
   * comes out again (reported as never reaching an end). */
  const shownTarget = (id: string): { readonly to: string; readonly through: readonly string[] } | null => {
    const through: string[] = [];
    for (let at: string | null = id; at !== null;) {
      const step = byId.get(at);
      if (step === undefined || through.includes(at)) return null;
      if (!step.behind) return { to: at, through };
      through.push(at);
      at = step.next;
    }
    return null;
  };

  flow.steps.forEach((step, index) => {
    const path = `${root}.steps[${index}]`;
    const named = `step "${step.id}"`;
    if (step.behind) {
      if (step.lane !== null) p.add(`${path}.lane`, `${named} is behind the scenes, which has no lane: leave "lane" out`);
      if (step.kind !== 'step') p.add(`${path}.behind`, `${named} is ${step.kind === 'end' ? 'an' : 'a'} ${step.kind}; only a plain step can be behind the scenes`);
    } else if (step.lane === null) {
      p.add(`${path}.lane`, `${named} needs a lane (one of: ${laneIds.join(', ')}), or "behind": true`);
    } else if (!laneIds.includes(step.lane)) {
      p.add(`${path}.lane`, `"${step.lane}" is not a lane (lanes: ${laneIds.join(', ')})`);
    }

    // Each way on, with the path that names it: `next`, or a branch by its place.
    const ways: { readonly to: string; readonly where: string }[] = [];
    if (step.kind === 'end') {
      if (step.next !== null) p.add(`${path}.next`, `${named} is an end and leads nowhere: leave "next" out`);
      if (step.branches.length > 0) p.add(`${path}.branches`, `${named} is an end and leads nowhere: leave "branches" out`);
    } else if (step.kind === 'decision') {
      if (step.next !== null) p.add(`${path}.next`, `${named} is a decision and goes on through its branches: leave "next" out`);
      if (step.branches.length < FLOW_MIN_BRANCHES) {
        p.add(`${path}.branches`, `${named} is a decision and needs ${FLOW_MIN_BRANCHES} or ${FLOW_MAX_BRANCHES} labelled branches, not ${step.branches.length}`);
      }
      const labels = new Set<string>();
      step.branches.forEach((branch, at) => {
        if (labels.has(branch.label)) p.add(`${path}.branches[${at}].label`, `"${branch.label}" is used twice in ${named}`);
        labels.add(branch.label);
        if (ways.some((way) => way.to === branch.to)) p.add(`${path}.branches[${at}].to`, `two branches of ${named} go to "${branch.to}"`);
        else ways.push({ to: branch.to, where: `${path}.branches[${at}].to` });
      });
    } else {
      if (step.next === null) p.add(`${path}.next`, `${named} is a ${step.kind} and needs "next"`);
      else ways.push({ to: step.next, where: `${path}.next` });
      if (step.branches.length > 0) p.add(`${path}.branches`, `${named} is a ${step.kind}; only a decision has branches`);
    }
    const valid: string[] = [];
    const shown = new Map<string, readonly string[]>();
    for (const way of ways) {
      if (way.to === step.id) {
        p.add(way.where, `${named} cannot lead to itself`);
        continue;
      }
      if (!byId.has(way.to)) {
        p.add(way.where, `"${way.to}" is not a step (steps: ${stepNames()})`);
        continue;
      }
      valid.push(way.to);
      // The same two rules hold in the diagram as drawn, hidden steps
      // hidden: a way into them shows where it comes out. A direct way to
      // itself or a direct repeat was refused above, so any clash here
      // passes through hidden steps.
      const target = step.behind ? null : shownTarget(way.to);
      if (target === null) continue;
      const earlier = shown.get(target.to);
      if (target.to === step.id) {
        p.add(way.where, `${named} leads back to itself once the behind-the-scenes steps (${target.through.join(', ')}) are hidden: lead it on to another step`);
      } else if (earlier !== undefined) {
        const hidden = [...earlier, ...target.through].join(', ');
        p.add(way.where, `two branches of ${named} reach "${target.to}" once the behind-the-scenes steps (${hidden}) are hidden: lead them to different steps`);
      } else {
        shown.set(target.to, target.through);
      }
    }
    edges.set(step.id, valid);
    stepCheck?.(step, path, named);
  });

  const starts = flow.steps.filter((step) => step.kind === 'start');
  const ends = flow.steps.filter((step) => step.kind === 'end');
  if (starts.length !== 1) {
    p.add(`${root}.steps`, starts.length === 0
      ? 'has no start: one step has "kind": "start"'
      : `has ${starts.length} starts (${starts.map((step) => step.id).join(', ')}); a flow has exactly one`);
  }
  if (ends.length === 0) p.add(`${root}.steps`, 'has no end: at least one step has "kind": "end"');
  if (starts.length !== 1 || ends.length === 0) return;

  // Loops are fine; a step the start never reaches, or one that never
  // reaches an end, is not.
  const reached = new Set<string>([starts[0]!.id]);
  const forward = [starts[0]!.id];
  for (let id = forward.pop(); id !== undefined; id = forward.pop()) {
    for (const to of edges.get(id) ?? []) if (!reached.has(to)) { reached.add(to); forward.push(to); }
  }
  const finishes = new Set<string>(ends.map((step) => step.id));
  for (let grew = true; grew;) {
    grew = false;
    for (const [id, targets] of edges) {
      if (!finishes.has(id) && targets.some((to) => finishes.has(to))) { finishes.add(id); grew = true; }
    }
  }
  flow.steps.forEach((step, index) => {
    if (!reached.has(step.id)) p.add(`${root}.steps[${index}]`, `step "${step.id}" cannot be reached from the start "${starts[0]!.id}"`);
    else if (!finishes.has(step.id)) p.add(`${root}.steps[${index}]`, `step "${step.id}" never reaches an end`);
  });
}

/**
 * The flow's rules for a bare `{ lanes, steps }` with no plan around it (a
 * "How it works" drawing of what exists, src/explainers/explainer-doc.ts):
 * every lane, step, branch and road rule the Blueprint's flow is held to,
 * word for word, each problem under `root` (`flow` gives
 * `flow.steps[3].next`). A step's plan fields (`unsure`, `decidedBy`,
 * `requirements`) are left out or empty; any other value is refused by
 * name. As in the Blueprint, the roads are checked only once the flow's
 * shape has no problem (problems elsewhere in the caller's document do not
 * hold them back). Returns the flow as stored (every optional field filled
 * in), or undefined when it has a problem of its shape.
 */
export function parseBareFlow(p: Problems, value: unknown, root: string): BlueprintFlow | undefined {
  const before = p.list.length + p.more;
  const flow = parseFlowAt(p, value, root, false);
  if (flow === undefined || p.list.length + p.more !== before) return undefined;
  checkFlowRules(p, flow, root);
  return flow;
}

/** The build plan against the document: what it covers is there and still
 * applies, every requirement that still applies is built, the waits name
 * heists and say why, and no heists wait on each other in a circle. */
function checkBuild(p: Problems, doc: BlueprintDocument, build: BuildPlan, context: BlueprintParseContext): void {
  const requirements = new Map(doc.requirements.map((requirement) => [requirement.id, requirement]));
  const keys = build.heists.map((heist) => heist.key);
  // A new repository's set-up heist: the one heist that waits on nothing.
  const firsts = build.heists.filter((heist) => heist.after.length === 0);
  const setUp = context.setUpFirst === true && firsts.length === 1 ? firsts[0]!.key : null;
  const covered = new Set<string>();
  const firstKey = new Map<string, number>();
  const firstTitle = new Map<string, number>();
  let refsKnown = true;
  build.heists.forEach((heist, index) => {
    const path = `document.build.heists[${index}]`;
    const named = `heist "${heist.key}"`;
    const sameKey = firstKey.get(heist.key);
    if (sameKey !== undefined) p.add(`${path}.key`, `"${heist.key}" is the key of heists[${sameKey}] too: every heist has its own key`);
    else firstKey.set(heist.key, index);
    const title = titleKey(heist.title);
    const sameTitle = firstTitle.get(title);
    if (sameTitle !== undefined) p.add(`${path}.title`, `"${echo(heist.title)}" is the title of heists[${sameTitle}] too: every heist has its own name, so the order can say which waits for which`);
    else firstTitle.set(title, index);
    if (heist.key === setUp && heist.covers.length === 0 && heist.title !== SET_UP_TITLE) {
      p.add(`${path}.title`, `is the heist that sets up the new repository: its title is GC's, "${SET_UP_TITLE}", whatever the repository is called`);
    }
    if (context.gameDev === true) {
      if (heist.profile === undefined && context.handedOver?.has(heist.key) !== true) {
        p.add(`${path}.profile`, `${named} is in a game-dev repository, so it needs a task profile: one of ${BUILD_HEIST_PROFILES.join(', ')} (designer for design/model work, engineer for code, quick for small changes)`);
      }
    } else if (heist.profile !== undefined) {
      p.add(`${path}.profile`, `is only for a game-dev repository; leave it out in a software repository`);
    }
    if (heist.covers.length === 0 && heist.key !== setUp) {
      p.add(`${path}.covers`, context.setUpFirst === true
        ? 'names no requirement: every heist builds at least one (R1, R2, …), except the one heist that sets up the new repository, which every other heist waits on'
        : 'names no requirement: every heist builds at least one (R1, R2, …)');
    }
    heist.covers.forEach((id, at) => {
      const requirement = requirements.get(id);
      if (requirement === undefined) p.add(`${path}.covers[${at}]`, `${echo(id)} is not a requirement in this document`);
      else if (requirement.dropped) p.add(`${path}.covers[${at}]`, `${id} is dropped: a heist builds only requirements that still apply`);
      else covered.add(id);
    });
    heist.after.forEach((key, at) => {
      if (key === heist.key) {
        p.add(`${path}.after[${at}]`, `${named} cannot wait on itself`);
        refsKnown = false;
      } else if (!keys.includes(key)) {
        p.add(`${path}.after[${at}]`, `"${echo(key)}" is not a heist of this build plan (heists: ${keys.join(', ')})`);
        refsKnown = false;
      }
    });
    if (heist.after.length > 0 && heist.because === null) {
      p.add(`${path}.because`, `${named} waits on ${heist.after.join(', ')}: say why in a few plain words, as the rest of a sentence after "because"`);
    } else if (heist.after.length === 0 && heist.because !== null) {
      p.add(`${path}.because`, `${named} waits on nothing: leave "because" out`);
    }
  });
  const uncovered = doc.requirements.filter((requirement) => !requirement.dropped && !covered.has(requirement.id)).map((requirement) => requirement.id);
  if (uncovered.length > 0) {
    p.add('document.build.heists', `${uncovered.join(', ')} ${uncovered.length === 1 ? 'is' : 'are'} in no heist: every requirement that still applies is built by at least one heist ("covers")`);
  }
  if (!refsKnown) return;
  const cycle = buildCycle(build.heists);
  if (cycle !== null) {
    p.add('document.build.heists', `heists wait on each other in a circle (${cycle.join(' → ')}): one of them must go first`);
  }
}

// ---------------------------------------------------------------------
// The text a section shows. The page draws a section's Markdown with
// web/src/lib/markdown.ts; these are its rules, as text, so a quote is
// checked against what the owner reads, not against the markup. The rules
// are kept in step by web/src/ui/plan-blueprint.test.ts, which renders a
// set of samples both ways and compares them.
// ---------------------------------------------------------------------

const MD_FENCE = /^\s{0,3}(`{3,}|~{3,})(.*)$/;
const MD_HEADING = /^(#{1,6})\s+(.*)$/;
const MD_HR = /^\s{0,3}([-*_])[ \t]*\1[ \t]*\1[ \t*\-_]*$/;
const MD_QUOTE = /^\s{0,3}>\s?/;
const MD_ROW = /^\s{0,3}\|/;
const MD_LIST = /^(\s*)([-*+]|\d{1,9}[.)])[ \t]+(.*)$/;
const MD_SEPARATOR_CELL = /^:?-+:?$/;
const MD_CODE_SPAN = /(?<!\\)(`+)([\s\S]*?[^`])\1(?!`)/;
const MD_LINK = /!?\[([^\]]*)\]\((\S*?)(?:\s+"[^"]*")?\)/;

/** The inline marks in the renderer's order: the earliest match wins. */
const MD_INLINE: readonly { readonly re: RegExp; readonly text: (match: RegExpExecArray) => string }[] = [
  {
    re: MD_LINK,
    text: (match) => {
      // A link the page will not make shows its syntax as written.
      if (shownHref(match[2] ?? '') === null) return match[0];
      return shownInline(match[0].startsWith('!') ? `🖼 ${match[1] ?? 'image'}` : (match[1] ?? ''));
    },
  },
  // An escaped mark (`\*`) neither opens nor closes, as on the page.
  { re: /(?<!\\)\*\*(?=\S)([\s\S]*?\S)(?<!\\)\*\*/, text: (match) => shownInline(match[1] ?? '') },
  { re: /(?<!\\)__(?=\S)([\s\S]*?\S)(?<!\\)__/, text: (match) => shownInline(match[1] ?? '') },
  { re: /(?<!\\)~~(?=\S)([\s\S]*?\S)(?<!\\)~~/, text: (match) => shownInline(match[1] ?? '') },
  { re: /(?<!\\)\*(?=\S)([\s\S]*?\S)(?<!\\)\*/, text: (match) => shownInline(match[1] ?? '') },
  { re: /(?<![\w\\])_(?=\S)([\s\S]*?\S)(?<!\\)_(?!\w)/, text: (match) => shownInline(match[1] ?? '') },
];

function shownHref(href: string): string | null {
  const trimmed = href.trim();
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed) || trimmed.startsWith('/') || trimmed.startsWith('#')) return trimmed;
  return null;
}

function shownUnescaped(text: string): string {
  return markdownUnescape(text);
}

function shownFormatted(text: string): string {
  let out = '';
  let rest = text;
  for (;;) {
    let hit: { readonly at: number; readonly text: (match: RegExpExecArray) => string; readonly match: RegExpExecArray } | null = null;
    for (const pattern of MD_INLINE) {
      const match = pattern.re.exec(rest);
      if (match !== null && (hit === null || match.index < hit.at)) hit = { at: match.index, text: pattern.text, match };
    }
    if (hit === null) break;
    out += shownUnescaped(rest.slice(0, hit.at)) + hit.text(hit.match);
    rest = rest.slice(hit.at + hit.match[0].length);
  }
  return out + shownUnescaped(rest);
}

/** One line of inline Markdown as the page shows it. */
function shownInline(text: string): string {
  let out = '';
  let rest = text;
  for (let code = MD_CODE_SPAN.exec(rest); code !== null; code = MD_CODE_SPAN.exec(rest)) {
    out += shownFormatted(rest.slice(0, code.index));
    let payload = code[2] ?? '';
    if (payload.startsWith(' ') && payload.endsWith(' ') && payload.trim() !== '') payload = payload.slice(1, -1);
    out += payload.replace(/\n/g, ' ');
    rest = rest.slice(code.index + code[0].length);
  }
  return out + shownFormatted(rest);
}

function shownOpensBlock(line: string): boolean {
  return MD_FENCE.test(line) || MD_HEADING.test(line) || MD_HR.test(line) || MD_QUOTE.test(line) || MD_ROW.test(line) || MD_LIST.test(line);
}

function shownRow(line: string): string[] {
  const escaped = '';
  const stripped = line.replace(/^\s{0,3}\|/, '').replace(/\|\s*$/, '').replace(/\\\|/g, escaped);
  return stripped.split('|').map((cell) => cell.replaceAll(escaped, '|').trim());
}

function shownIsSeparator(line: string): boolean {
  if (!/^[\s|:-]+$/.test(line) || !line.includes('-')) return false;
  return shownRow(line).every((cell) => MD_SEPARATOR_CELL.test(cell));
}

function shownTable(lines: readonly string[], start: number, out: string[]): number {
  const rows: string[] = [];
  let i = start;
  while (i < lines.length && MD_ROW.test(lines[i] ?? '')) {
    rows.push(lines[i] ?? '');
    i += 1;
  }
  const [header, ...rest] = rows;
  if (header === undefined) return i;
  const cells = shownRow(header);
  for (const cell of cells) out.push(shownInline(cell));
  let separated = false;
  for (const line of rest) {
    if (!separated && shownIsSeparator(line)) {
      separated = true;
      continue;
    }
    const row = shownRow(line);
    for (let column = 0; column < cells.length; column += 1) out.push(shownInline(row[column] ?? ''));
  }
  return i;
}

function shownList(lines: readonly string[], start: number, out: string[]): number {
  const first = MD_LIST.exec(lines[start] ?? '');
  if (first === null) return start + 1;
  const baseIndent = (first[1] ?? '').length;
  const orderedMarker = (marker: string): boolean => /\d/.test(marker[0] ?? '');
  const ordered = orderedMarker(first[2] ?? '-');
  let i = start;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim() === '') break;
    const item = MD_LIST.exec(line);
    if (item === null || (item[1] ?? '').length > baseIndent + 1 || orderedMarker(item[2] ?? '-') !== ordered) break;
    const itemLines = [item[3] ?? ''];
    const contentIndent = baseIndent + (item[2] ?? '').length + 1;
    i += 1;
    while (i < lines.length) {
      const next = lines[i] ?? '';
      if (next.trim() === '') break;
      const deeper = MD_LIST.exec(next);
      const indented = /^\s{2,}\S/.test(next) && next.length - next.trimStart().length >= contentIndent;
      if ((deeper !== null && (deeper[1] ?? '').length >= contentIndent) || indented) {
        itemLines.push(next.slice(Math.min(contentIndent, next.length)));
        i += 1;
        continue;
      }
      break;
    }
    shownBlocks(itemLines, out);
  }
  return i;
}

function shownBlocks(lines: readonly string[], out: string[]): void {
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const fence = MD_FENCE.exec(line);
    if (fence !== null) {
      const marker = fence[1] ?? '```';
      const lang = (fence[2] ?? '').trim().split(/\s+/)[0] ?? '';
      const close = new RegExp(`^\\s{0,3}${marker[0] === '`' ? '`' : '~'}{${marker.length},}\\s*$`);
      const body: string[] = [];
      i += 1;
      while (i < lines.length) {
        const inner = lines[i] ?? '';
        i += 1;
        if (close.test(inner)) break;
        body.push(inner);
      }
      if (lang !== '') out.push(lang);
      out.push(body.join('\n').replace(/\n$/, ''));
      continue;
    }
    const heading = MD_HEADING.exec(line);
    if (heading !== null) {
      out.push(shownInline((heading[2] ?? '').replace(/\s+#+\s*$/, '')));
      i += 1;
      continue;
    }
    if (MD_HR.test(line)) {
      i += 1;
      continue;
    }
    if (MD_QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && MD_QUOTE.test(lines[i] ?? '')) {
        inner.push((lines[i] ?? '').replace(MD_QUOTE, ''));
        i += 1;
      }
      shownBlocks(inner, out);
      continue;
    }
    if (MD_ROW.test(line)) {
      i = shownTable(lines, i, out);
      continue;
    }
    if (MD_LIST.test(line)) {
      i = shownList(lines, i, out);
      continue;
    }
    // A paragraph: each line shows on its own line.
    while (i < lines.length && (lines[i] ?? '').trim() !== '' && !shownOpensBlock(lines[i] ?? '')) {
      out.push(shownInline(lines[i] ?? ''));
      i += 1;
    }
  }
}

/**
 * Markdown as the page shows it, as text: marks (`**`, `_`, `` ` ``, link
 * syntax, list and heading markers, table pipes) taken out by the page's own
 * rules, with a line break between lines, blocks and table cells. A quote
 * must be found in this, within one line.
 */
export function blueprintShownText(markdown: string): string {
  const out: string[] = [];
  shownBlocks(markdown.split('\n'), out);
  return out.join('\n');
}

/**
 * Strict parse of a format-2 document at the write boundary, against the
 * plan it is for. Returns the document as GC stores it: every optional field
 * filled in (`null`, `false` or an empty list). Throws a
 * `BlueprintDocumentError` naming every problem by its path.
 */
export function parseBlueprintDocument(value: unknown, context: BlueprintParseContext): BlueprintDocument {
  const p = new Problems();
  const raw = object(p, value, 'document', ['shape', 'sections', 'requirements', 'assumptions', 'ideas', 'flow', 'build', 'pictures']);
  if (raw === undefined) p.throwIfAny();
  const shape = absent(raw!['shape']) ? 'drafting' : raw!['shape'];
  if (typeof shape !== 'string' || !(BLUEPRINT_SHAPES as readonly string[]).includes(shape)) {
    p.add('document.shape', `must be one of ${BLUEPRINT_SHAPES.join(', ')}`);
  }
  const sections = parseSections(p, raw!['sections']);
  const requirements = parseRequirements(p, raw!['requirements']);
  const assumptions = parseAssumptions(p, raw!['assumptions']);
  const ideas = parseIdeas(p, raw!['ideas']);
  const flow = parseFlow(p, raw!['flow']);
  const build = parseBuild(p, raw!['build']);
  const pictures = parsePictures(p, raw!['pictures'], sections, context);
  p.throwIfAny();
  const doc: BlueprintDocument = {
    shape: shape as BlueprintShape, sections: sections!, requirements: requirements!, assumptions: assumptions!, ideas: ideas!, flow: flow!, build: build!,
    ...(pictures === null ? {} : { pictures }),
  };
  const chars = documentChars(doc);
  if (chars > BLUEPRINT_DOCUMENT_MAX_CHARS) {
    p.add('document', `holds ${chars} characters of text; a Blueprint holds at most ${BLUEPRINT_DOCUMENT_MAX_CHARS}`);
  }
  checkReferences(p, doc, context);
  if (doc.flow !== null) checkFlow(p, doc, doc.flow, context);
  if (doc.build !== null) checkBuild(p, doc, doc.build, context);
  p.throwIfAny();
  return doc;
}

// ---------------------------------------------------------------------
// The document as Markdown: the page until it draws the document itself,
// Compare across formats, and later the repository's copy.
// ---------------------------------------------------------------------

export type BlueprintCardAnswer =
  | { readonly kind: 'option'; readonly optionId: string }
  | { readonly kind: 'your-call' }
  | { readonly kind: 'keep' }
  | { readonly kind: 'change'; readonly text: string }
  | { readonly kind: 'text'; readonly text: string };

/** The face of a card, as far as saying its answer needs it. */
export interface BlueprintCardFace {
  readonly kind?: string;
  readonly question: string;
  readonly options: readonly { readonly id: string; readonly label: string; readonly pictures?: readonly string[] }[];
  readonly recommendedOption: string | null;
  readonly keep: string | null;
  /** Pictures for the whole card, pinned (`home@2`), when it has any. */
  readonly pictures?: readonly string[];
}

/** A card as `blueprintMarkdown` reads it: the plan's `PlanQuestion` (or the
 * page's `PlanQuestionJson`) fits as it is. */
export interface BlueprintCard extends BlueprintCardRef {
  readonly card: BlueprintCardFace;
  readonly answer: BlueprintCardAnswer | null;
  readonly note: string | null;
}

/** The words an answer stands for: an option's label, the kept assumption,
 * or the owner's own text. */
export function describeCardAnswer(card: BlueprintCardFace, answer: BlueprintCardAnswer): string {
  switch (answer.kind) {
    case 'option':
      return card.options.find((option) => option.id === answer.optionId)?.label ?? answer.optionId;
    case 'your-call': {
      const pick = card.options.find((option) => option.id === card.recommendedOption)?.label ?? card.keep;
      return pick === null ? 'Left to the planner' : `${pick} (the planner's call)`;
    }
    case 'keep':
      return `${card.keep ?? ''} (kept)`;
    case 'change':
      return `Change to: ${answer.text}`;
    case 'text':
      return answer.text;
  }
}

export interface BlueprintMarkdownOptions {
  /** A first-level heading: the plan's name. */
  readonly title?: string | null;
  /** "How it works" as a list of steps; true unless said otherwise. A page
   * that draws the flow leaves it out. */
  readonly flow?: boolean;
  /** The owner's marks: kept assumptions and starred ideas say so. */
  readonly marks?: readonly Pick<PlanMark, 'kind' | 'key' | 'text'>[];
  /** The copy GC puts in the plan's repository, which anyone who can see
   * the repository reads: no notes on answers, no parked ideas, no dropped
   * requirements and no "today". The answers stay. */
  readonly repositoryCopy?: boolean;
  /** A picture's words by its pinned ref (`home@2`), or null when the plan
   * has none. When given, a section's pictures and the chosen option's
   * pictures (and the card's own) are written under them as
   * `Picture: **title**: description`, title and description escaped as
   * Markdown literal text so neither Markdown nor HTML in them runs. */
  readonly pictures?: (ref: string) => { readonly title: string; readonly description: string } | null;
}

/** A picture's words as Markdown literal text: hostile Markdown and HTML
 * stay what was written, never a link, a tag or code. */
function pictureLiterals(refs: readonly string[] | undefined, pictures: BlueprintMarkdownOptions['pictures']): readonly string[] {
  if (pictures === undefined) return [];
  return (refs ?? []).flatMap((ref) => {
    const picture = pictures(ref);
    if (picture === null) return [];
    const title = markdownLiteral(picture.title.replace(/[\r\n]+/gu, ' '));
    const description = markdownLiteral(picture.description.replace(/[\r\n]+/gu, ' '));
    return [`Picture: **${title}**: ${description}`];
  });
}

/** Ends a phrase with a full stop unless it already ends a sentence. */
function sentence(text: string): string {
  return /[.!?…]$/u.test(text) ? text : `${text}.`;
}

function stepLine(step: FlowStep, flow: BlueprintFlow, cards: readonly BlueprintCard[]): string {
  const titleOf = (id: string): string => flow.steps.find((candidate) => candidate.id === id)?.title ?? id;
  const where = step.behind ? 'behind the scenes' : flow.lanes.find((lane) => lane.id === step.lane)?.name ?? step.lane ?? '';
  const kind = step.kind === 'step' ? '' : `, ${step.kind}`;
  const parts = [`**${step.title}**${step.sub === null ? '' : `, ${step.sub}`} (${where}${kind}).`];
  if (step.unsure !== null) {
    const card = cards.find((candidate) => candidate.key === step.unsure);
    if (card?.answer !== null && card?.answer !== undefined && card.status === 'answered') parts.push(sentence(`You chose: ${describeCardAnswer(card.card, card.answer)}`));
    else parts.push(card === undefined ? 'Waiting on your answer.' : sentence(`Waiting on your answer: ${card.card.question}`));
  }
  if (step.what !== null) parts.push(sentence(step.what.replaceAll('\n', ' ')));
  if (step.kind === 'decision') parts.push(step.branches.map((branch) => sentence(`${branch.label}: ${titleOf(branch.to)}`)).join(' '));
  else if (step.next !== null) parts.push(sentence(`Then: ${titleOf(step.next)}`));
  if (step.requirements.length > 0) parts.push(`(${step.requirements.join(', ')})`);
  return parts.join(' ');
}

/** The build plan's heading, in the Blueprint and on its page. */
export const BUILD_PLAN_TITLE = 'Build plan';

/** The build plan as Markdown: the order, one line per wave, what "at the
 * same time" means, then each heist with what it builds and how it is
 * checked. */
export function buildPlanMarkdown(build: BuildPlan): string {
  const order = buildOrderLines(build).flatMap((line) => (line.said === ''
    ? [`- **${line.lead}, at the same time:**`, ...line.items.map((item) => `  - ${orderPartsMarkdown(item.parts)}`)]
    : [`- **${line.lead}:** ${orderPartsMarkdown(line.saidParts)}`]));
  const heists = build.heists.flatMap((heist) => [
    `**${markdownLiteral(heist.title)}** · builds ${heist.covers.join(', ')}${heist.profile === undefined ? '' : ` · profile ${heist.profile}`}`,
    '',
    markdownWithoutHeadings(heist.goal),
    '',
    `Done when: ${markdownWithoutHeadings(heist.verify)}`,
    '',
  ]);
  return [...order, '', BUILD_TOGETHER_NOTE, '', ...heists].join('\n').trimEnd();
}

/**
 * A format-2 document as Markdown, in the Blueprint's order: How it works,
 * the sections, the requirements, the decisions (the plan's answered cards,
 * in asking order), the assumptions, the parked ideas and the build plan.
 */
export function blueprintMarkdown(doc: BlueprintDocument, cards: readonly BlueprintCard[], options: BlueprintMarkdownOptions = {}): string {
  const out: string[] = [];
  const section = (heading: string, body: string): void => { out.push(`## ${heading}`, '', body, ''); };
  if (options.title !== undefined && options.title !== null) out.push(`# ${options.title}`, '');
  if (doc.flow !== null && options.flow !== false) {
    const people = doc.flow.lanes.map((lane) => (lane.app ? `${lane.name} (the app)` : lane.name)).join(', ');
    section('How it works', [`Who takes part: ${people}.`, '', ...doc.flow.steps.map((step, index) => `${index + 1}. ${stepLine(step, doc.flow!, cards)}`)].join('\n'));
  }
  const copy = options.repositoryCopy === true;
  for (const key of ['what', 'who', 'done', 'scope', 'today'] as const) {
    const body = doc.sections[key];
    if (body === null || (copy && key === 'today')) continue;
    const lines = pictureLiterals(doc.pictures?.[key], options.pictures);
    section(BLUEPRINT_SECTION_TITLES[key], lines.length === 0 ? body : `${body}\n\n${lines.join('\n')}`);
  }
  const requirements = copy ? doc.requirements.filter((requirement) => !requirement.dropped) : doc.requirements;
  if (requirements.length > 0) {
    section('Requirements', requirements.map((requirement) => (requirement.dropped
      ? `- ~~**${requirement.id}** ${requirement.text}~~ (dropped)`
      : `- **${requirement.id}** ${requirement.text}`)).join('\n'));
  }
  if (doc.sections.how !== null) section(BLUEPRINT_SECTION_TITLES.how, doc.sections.how);
  const decided = cards.filter((card) => card.status === 'answered' && card.answer !== null);
  if (decided.length > 0) {
    section('Decisions', decided.flatMap((card) => {
      const note = card.note === null || copy ? '' : ` Note: ${card.note.replaceAll('\n', ' ')}`;
      const answer = card.answer!;
      const chosen = answer.kind === 'option' ? card.card.options.find((option) => option.id === answer.optionId) : undefined;
      const refs = [...new Set([...(card.card.pictures ?? []), ...(chosen?.pictures ?? [])])];
      return [
        `- **${card.card.question}** ${sentence(describeCardAnswer(card.card, answer))}${note}`,
        ...pictureLiterals(refs, options.pictures).map((line) => `  ${line}`),
      ];
    }).join('\n'));
  }
  const marked = (kind: PlanMarkKind, key: string, said: string): boolean =>
    (options.marks ?? []).some((mark) => mark.kind === kind && mark.key === key && (kind === 'starred' || mark.text === said));
  if (doc.assumptions.length > 0) {
    section('Assumed', doc.assumptions.map((assumption) => `- ${assumption.says}${marked('kept', assumption.key, assumption.says) ? ' (kept by you)' : ''}`).join('\n'));
  }
  if (doc.ideas.length > 0 && !copy) {
    section('Parked', doc.ideas.map((idea) => `- ${idea.text}${marked('starred', idea.key, idea.text) ? ' ★ (starred: it stays)' : ''}`).join('\n'));
  }
  if (doc.build !== null) section(BUILD_PLAN_TITLE, buildPlanMarkdown(doc.build));
  return out.join('\n').trimEnd();
}

/** Any revision as Markdown: format 1 as it was written, format 2 through
 * `blueprintMarkdown`. What Compare reads across formats. */
export function revisionMarkdown(revision: BlueprintRevision, cards: readonly BlueprintCard[], options: BlueprintMarkdownOptions = {}): string {
  return revision.format === BLUEPRINT_FORMAT_MARKDOWN ? revision.body : blueprintMarkdown(revision.document, cards, options);
}
