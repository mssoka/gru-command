/**
 * The Blueprint page's reading of a document (#693 phase 2, step 2;
 * docs/PLAN-ROOM.md "The Blueprint page"): the fixed order of its blocks,
 * the owner's marks and the Assumed counter, where an assumption's quote
 * sits in the words the page shows, and Compare between two revisions.
 * Pure: the page (web/src/ui/plan-blueprint.ts) draws what these return.
 *
 * Compare reads both revisions as Markdown, the way `revisionMarkdown`
 * writes them (phase 1's text as written, a document through
 * `blueprintMarkdown`), section by section, and diffs the words the page
 * shows with the Book of Lessons' `wordDiff`. Between two documents the
 * requirements are compared by id instead.
 */

import {
  BLUEPRINT_FORMAT_DOCUMENT,
  BLUEPRINT_SECTION_TITLES,
  blueprintShownBlock,
  blueprintShownText,
  revisionMarkdown,
  type BlueprintAssumption,
  type BlueprintCard,
  type BlueprintDocument,
  type BlueprintIdea,
  type BlueprintRevision,
  type BlueprintSectionKey,
  type PlanMark,
} from '../../../src/plans/blueprint-doc.js';
import { changeSize, wordDiff, type ChangeSize, type WordDiff } from './lesson-review.js';
import { PLANNER_NAME } from './plan-deck.js';

// ---------------------------------------------------------------------
// The order
// ---------------------------------------------------------------------

export type BlueprintBlockKey = BlueprintSectionKey | 'requirements' | 'decisions' | 'assumed' | 'parked';

/** The Blueprint's blocks in the order `blueprintMarkdown` writes them:
 * "How it works" (the flow) is drawn above them, in its own mount. */
export const BLUEPRINT_BLOCK_ORDER: readonly BlueprintBlockKey[] = [
  'what', 'who', 'done', 'scope', 'today', 'requirements', 'how', 'decisions', 'assumed', 'parked',
];

/** Each block's heading: the same words `blueprintMarkdown` writes, so the
 * page and Compare name a block alike. */
export const BLUEPRINT_BLOCK_TITLES: Readonly<Record<BlueprintBlockKey, string>> = {
  ...BLUEPRINT_SECTION_TITLES,
  requirements: 'Requirements',
  decisions: 'Decisions',
  assumed: 'Assumed',
  parked: 'Parked',
};

/** The blocks a document shows, in order: a section left out (`today`,
 * `how`), an empty list and no answered card leave theirs out. */
export function blueprintBlocks(doc: BlueprintDocument, cards: readonly Pick<BlueprintCard, 'status' | 'answer'>[]): readonly BlueprintBlockKey[] {
  return BLUEPRINT_BLOCK_ORDER.filter((key) => {
    switch (key) {
      case 'requirements': return doc.requirements.length > 0;
      case 'decisions': return cards.some((card) => card.status === 'answered' && card.answer !== null);
      case 'assumed': return doc.assumptions.length > 0;
      case 'parked': return doc.ideas.length > 0;
      default: return doc.sections[key] !== null;
    }
  });
}

// ---------------------------------------------------------------------
// The owner's marks
// ---------------------------------------------------------------------

type MarkFields = Pick<PlanMark, 'kind' | 'key' | 'text'>;

/** The owner kept this assumption as it reads now: a keep on other words
 * has lapsed (GC drops it with the revision that rewords it). */
export function isKept(assumption: BlueprintAssumption, marks: readonly MarkFields[]): boolean {
  return marks.some((mark) => mark.kind === 'kept' && mark.key === assumption.key && mark.text === assumption.says);
}

/** The owner starred this parked idea: it stays in the plan. */
export function isStarred(idea: BlueprintIdea, marks: readonly MarkFields[]): boolean {
  return marks.some((mark) => mark.kind === 'starred' && mark.key === idea.key);
}

export interface AssumptionCounts {
  /** Every assumption in the document. */
  readonly made: number;
  /** Those the owner kept as they read now. */
  readonly kept: number;
}

export function assumptionCounts(doc: BlueprintDocument, marks: readonly MarkFields[]): AssumptionCounts {
  return { made: doc.assumptions.length, kept: doc.assumptions.filter((assumption) => isKept(assumption, marks)).length };
}

/** "7 made by Margo · 3 kept by you". */
export function assumptionCountText(counts: AssumptionCounts): string {
  return `${counts.made} made by ${PLANNER_NAME} · ${counts.kept} kept by you`;
}

// ---------------------------------------------------------------------
// Quotes
// ---------------------------------------------------------------------

export interface QuoteSpan {
  /** The assumption's key. */
  readonly key: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Where each quote shows in `text` (the words the page shows, a line
 * break between lines): its first occurrence that does not cross a line
 * or overlap a quote placed before it. A quote found nowhere has no span.
 * Sorted by where it starts.
 */
export function quoteSpans(text: string, quotes: readonly { readonly key: string; readonly quote: string }[]): readonly QuoteSpan[] {
  const placed: QuoteSpan[] = [];
  for (const { key, quote } of quotes) {
    if (quote === '' || quote.includes('\n')) continue;
    for (let at = text.indexOf(quote); at !== -1; at = text.indexOf(quote, at + 1)) {
      const end = at + quote.length;
      if (placed.some((span) => at < span.end && span.start < end)) continue;
      placed.push({ key, start: at, end });
      break;
    }
  }
  return placed.sort((a, b) => a.start - b.start);
}

/** The assumptions that quote words of this block (a section key or a
 * requirement id), in the document's order. */
export function quotesOn(doc: BlueprintDocument, on: string): readonly { readonly key: string; readonly quote: string }[] {
  return doc.assumptions.flatMap((assumption) => (assumption.on === on && assumption.quote !== null ? [{ key: assumption.key, quote: assumption.quote }] : []));
}

/** Around a quote, at most this much of its line on either side. */
export const QUOTE_CONTEXT_CHARS = 80;

export interface QuoteContext {
  /** The section key or requirement id it rests on. */
  readonly on: string;
  /** Where that is, in words: a section's heading or the requirement's id. */
  readonly where: string;
  /** Its line as the page shows it, cut around the quote with "…". */
  readonly before: string;
  readonly quote: string;
  readonly after: string;
}

/** The words an assumption hangs on, with their line around them, as the
 * page shows them; null for one that quotes nothing or whose words are not
 * there (GC refuses such a document, so that is an older one). */
export function quoteContext(doc: BlueprintDocument, assumption: BlueprintAssumption): QuoteContext | null {
  if (assumption.on === null || assumption.quote === null) return null;
  const shown = blueprintShownBlock(doc, assumption.on);
  if (shown === null || shown === undefined) return null;
  const quote = assumption.quote;
  const line = shown.split('\n').find((candidate) => candidate.includes(quote));
  if (line === undefined) return null;
  const at = line.indexOf(quote);
  const head = line.slice(0, at);
  const tail = line.slice(at + quote.length);
  const section = (BLUEPRINT_SECTION_TITLES as Readonly<Record<string, string>>)[assumption.on];
  return {
    on: assumption.on,
    where: section ?? assumption.on,
    before: head.length > QUOTE_CONTEXT_CHARS ? `…${head.slice(-QUOTE_CONTEXT_CHARS).trimStart()}` : head,
    quote,
    after: tail.length > QUOTE_CONTEXT_CHARS ? `${tail.slice(0, QUOTE_CONTEXT_CHARS).trimEnd()}…` : tail,
  };
}

// ---------------------------------------------------------------------
// Compare
// ---------------------------------------------------------------------

/** A page bug: Compare was handed two revisions it cannot set side by side. */
export class BlueprintCompareError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BlueprintCompareError';
  }
}

export interface MarkdownSection {
  /** The `##` heading's words; '' for what comes before the first one. */
  readonly title: string;
  readonly body: string;
}

const FENCE = /^\s{0,3}(`{3,}|~{3,})/u;
const SECTION_HEADING = /^##[ \t]+(.*?)[ \t#]*$/u;

/** Markdown split at its second-level headings (`## …`), outside code
 * fences. The text before the first heading is a section titled '' when it
 * holds anything. */
export function markdownSections(markdown: string): readonly MarkdownSection[] {
  const sections: { title: string; lines: string[] }[] = [{ title: '', lines: [] }];
  let fence: string | null = null;
  for (const line of markdown.split('\n')) {
    const open = FENCE.exec(line);
    if (fence !== null) {
      if (open !== null && open[1]![0] === fence[0] && open[1]!.length >= fence.length && line.trim() === open[1]) fence = null;
    } else if (open !== null) {
      fence = open[1]!;
    } else {
      const heading = SECTION_HEADING.exec(line);
      if (heading !== null) {
        sections.push({ title: heading[1]!.trim(), lines: [] });
        continue;
      }
    }
    sections[sections.length - 1]!.lines.push(line);
  }
  return sections
    .map((section) => ({ title: section.title, body: section.lines.join('\n').trim() }))
    .filter((section, index) => index > 0 || section.body !== '');
}

export type SectionChange = 'same' | 'changed' | 'added' | 'removed';

export interface ComparedSection {
  /** The heading; '' for the text before the first one (phase 1's title). */
  readonly title: string;
  readonly change: SectionChange;
  /** How much a changed section changed; null otherwise. "rewritten" is
   * shown before and after, side by side, not as a word diff. */
  readonly size: ChangeSize | null;
  /** The words the page shows, older to newer. An added section is all
   * added, a removed one all removed. */
  readonly diff: WordDiff;
}

export type RequirementChangeKind = 'added' | 'changed' | 'dropped' | 'restored';

export interface RequirementChange {
  readonly id: string;
  readonly change: RequirementChangeKind;
  /** Its words in the older revision; null when it is new. */
  readonly before: string | null;
  readonly after: string;
  readonly diff: WordDiff;
  readonly size: ChangeSize;
}

export interface BlueprintComparison {
  readonly before: number;
  readonly after: number;
  /** By requirement id, in the newer revision's order; null when either
   * side is phase 1's Markdown, which has no reliable ids. */
  readonly requirements: readonly RequirementChange[] | null;
  /** Every section, in the newer revision's order, then any the older one
   * had and the newer has not. Between two documents the requirements are
   * compared by id above, not here. */
  readonly sections: readonly ComparedSection[];
  /** Nothing differs. */
  readonly same: boolean;
}

function sectionKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/gu, ' ');
}

/** Each section keyed by its heading, a second one of the same heading by
 * its place among them, so two `## Notes` pair in order. */
function keyedSections(markdown: string): readonly (MarkdownSection & { readonly key: string; readonly shown: string })[] {
  const seen = new Map<string, number>();
  return markdownSections(markdown).map((section) => {
    const base = sectionKey(section.title);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { ...section, key: `${base}#${count}`, shown: blueprintShownText(section.body) };
  });
}

function whole(side: 'removed' | 'added', text: string): WordDiff {
  if (text === '') return { segments: [], ratio: 0 };
  return { segments: [{ kind: 'change', removed: side === 'removed' ? text : '', added: side === 'added' ? text : '' }], ratio: 1 };
}

function compareRequirements(before: BlueprintDocument, after: BlueprintDocument, from: number, to: number): readonly RequirementChange[] {
  const older = new Map(before.requirements.map((requirement) => [requirement.id, requirement]));
  for (const id of older.keys()) {
    if (!after.requirements.some((requirement) => requirement.id === id)) {
      throw new BlueprintCompareError(`revision ${to} has no ${id}, which revision ${from} has: a requirement id is never removed`);
    }
  }
  const changes: RequirementChange[] = [];
  for (const requirement of after.requirements) {
    const was = older.get(requirement.id);
    if (was === undefined) {
      const diff = whole('added', requirement.text);
      changes.push({ id: requirement.id, change: 'added', before: null, after: requirement.text, diff, size: changeSize(diff.ratio) });
      continue;
    }
    const change: RequirementChangeKind | null = !was.dropped && requirement.dropped ? 'dropped'
      : was.dropped && !requirement.dropped ? 'restored'
      : was.text !== requirement.text ? 'changed'
      : null;
    if (change === null) continue;
    const diff = wordDiff(blueprintShownText(was.text), blueprintShownText(requirement.text));
    changes.push({ id: requirement.id, change, before: was.text, after: requirement.text, diff, size: changeSize(diff.ratio) });
  }
  return changes;
}

/**
 * What changed from `before` to `after`, two revisions of one plan, the
 * older first. `cards` are the plan's cards: a document's Decisions and its
 * dashed steps read them, the same on both sides.
 */
export function compareBlueprints(before: BlueprintRevision, after: BlueprintRevision, cards: readonly BlueprintCard[]): BlueprintComparison {
  if (before.planId !== after.planId) {
    throw new BlueprintCompareError(`revision ${before.revision} is of plan "${before.planId}" and revision ${after.revision} of plan "${after.planId}": Compare sets two revisions of one plan side by side`);
  }
  if (before.revision >= after.revision) {
    throw new BlueprintCompareError(`Compare takes the older revision first: ${before.revision} is not older than ${after.revision}`);
  }
  const documents = before.format === BLUEPRINT_FORMAT_DOCUMENT && after.format === BLUEPRINT_FORMAT_DOCUMENT;
  const requirements = documents ? compareRequirements(before.document, after.document, before.revision, after.revision) : null;
  // Between two documents the requirements are compared by id instead.
  const byId = `${sectionKey(BLUEPRINT_BLOCK_TITLES.requirements)}#`;
  const read = (revision: BlueprintRevision) => keyedSections(revisionMarkdown(revision, cards, { flow: true }))
    .filter((section) => !documents || !section.key.startsWith(byId));
  const olderSections = read(before);
  const newerSections = read(after);
  const sections: ComparedSection[] = newerSections.map((section) => {
    const was = olderSections.find((candidate) => candidate.key === section.key);
    if (was === undefined) return { title: section.title, change: 'added', size: null, diff: whole('added', section.shown) };
    const diff = wordDiff(was.shown, section.shown);
    return was.shown === section.shown
      ? { title: section.title, change: 'same', size: null, diff }
      : { title: section.title, change: 'changed', size: changeSize(diff.ratio), diff };
  });
  for (const was of olderSections) {
    if (!newerSections.some((section) => section.key === was.key)) {
      sections.push({ title: was.title, change: 'removed', size: null, diff: whole('removed', was.shown) });
    }
  }
  return {
    before: before.revision,
    after: after.revision,
    requirements,
    sections,
    same: (requirements ?? []).length === 0 && sections.every((section) => section.change === 'same'),
  };
}

/** "3 sections changed · R5 added · R2 changed · R3 dropped", or that
 * nothing changed. */
export function comparisonSummary(comparison: BlueprintComparison): string {
  if (comparison.same) return 'Nothing changed between them.';
  const parts: string[] = [];
  const counted = comparison.sections.filter((section) => section.change !== 'same');
  const count = (change: SectionChange, word: string): void => {
    const n = counted.filter((section) => section.change === change).length;
    if (n > 0) parts.push(`${n} ${n === 1 ? 'section' : 'sections'} ${word}`);
  };
  count('changed', 'changed');
  count('added', 'added');
  count('removed', 'taken out');
  for (const change of comparison.requirements ?? []) parts.push(`${change.id} ${change.change}`);
  return parts.join(' · ');
}
