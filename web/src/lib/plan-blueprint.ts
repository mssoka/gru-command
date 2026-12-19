/**
 * The Blueprint page's reading of a document (#693 phase 2, step 2;
 * docs/PLAN-ROOM.md "The Blueprint page"): the fixed order of its blocks,
 * the owner's marks and the Assumed counter, where an assumption's quote
 * sits in the words the page shows, and Compare between two revisions.
 * Pure: the page (web/src/ui/plan-blueprint.ts) draws what these return.
 *
 * Compare diffs the words the page shows with the Book of Lessons'
 * `wordDiff`. Between two documents it goes block by block from the
 * documents themselves: each section, the requirements by id, How it works,
 * the decisions, what Margo assumed, the ideas for later and the build plan
 * (its order and each heist, as `buildPlanMarkdown` writes them). When a side is
 * phase 1's Markdown it reads both as Markdown (`revisionMarkdown`) and
 * pairs their `##` sections by heading.
 */

import {
  BLUEPRINT_FORMAT_DOCUMENT,
  BLUEPRINT_SECTION_TITLES,
  BUILD_PLAN_TITLE,
  blueprintMarkdown,
  buildPlanMarkdown,
  blueprintShownBlock,
  describeCardAnswer,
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
import { findPicture, readPictureRef, type PlanPicture } from '../../../src/plans/pictures.js';
import { changeSize, wordDiff, wordDiffAligns, type ChangeSize, type DiffSegment, type WordDiff } from './lesson-review.js';
import { PLANNER_NAME } from './plan-deck.js';

// ---------------------------------------------------------------------
// The order
// ---------------------------------------------------------------------

export type BlueprintBlockKey = BlueprintSectionKey | 'requirements' | 'decisions' | 'assumed' | 'parked' | 'build';

/** The Blueprint's blocks in the page's order. "How it works" (the flow)
 * is drawn above them, in its own mount; the build plan comes right under
 * it, so what will be built, and what holds it, is read first. The rest
 * follow in the order `blueprintMarkdown` writes them, which puts the
 * build plan last, as a document ends with its plan. */
export const BLUEPRINT_BLOCK_ORDER: readonly BlueprintBlockKey[] = [
  'build', 'what', 'who', 'done', 'scope', 'today', 'requirements', 'how', 'decisions', 'assumed', 'parked',
];

/** Each block's heading on the page, and in Compare. The sections and
 * the requirements read as `blueprintMarkdown` writes them; what it heads
 * "Assumed" and "Parked" the page names in plain words. */
export const BLUEPRINT_BLOCK_TITLES: Readonly<Record<BlueprintBlockKey, string>> = {
  ...BLUEPRINT_SECTION_TITLES,
  requirements: 'Requirements',
  decisions: 'Decisions',
  assumed: `What ${PLANNER_NAME} assumed`,
  parked: 'Ideas for later',
  build: BUILD_PLAN_TITLE,
};

/** The flow diagram's heading, as `blueprintMarkdown` writes it. */
export const FLOW_TITLE = 'How it works';

/** `blueprintMarkdown`'s headings for the blocks the page names otherwise:
 * Compare pairs Markdown sections by heading and shows the page's words. */
const MARKDOWN_HEADINGS: Readonly<Record<string, string>> = {
  assumed: BLUEPRINT_BLOCK_TITLES.assumed,
  parked: BLUEPRINT_BLOCK_TITLES.parked,
};

/** The blocks a document shows, in order: a section left out (`today`,
 * `how`), an empty list, no answered card and no build plan leave theirs
 * out. */
export function blueprintBlocks(doc: BlueprintDocument, cards: readonly Pick<BlueprintCard, 'status' | 'answer'>[]): readonly BlueprintBlockKey[] {
  return BLUEPRINT_BLOCK_ORDER.filter((key) => {
    switch (key) {
      case 'requirements': return doc.requirements.length > 0;
      case 'decisions': return cards.some((card) => card.status === 'answered' && card.answer !== null);
      case 'assumed': return doc.assumptions.length > 0;
      case 'parked': return doc.ideas.length > 0;
      case 'build': return doc.build !== null;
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
  /** Where that is, in words: a section's heading in quotes (“Who it is
   * for”), or "requirement R2". */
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
    // A section's title is quoted, so it reads as a name mid-sentence.
    where: section === undefined ? `requirement ${assumption.on}` : `“${section}”`,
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
  /** What pairs the two sides: a block's key between two documents, the
   * heading (and its place among those alike) between Markdown. */
  readonly key: string;
  /** The heading, as the page names it; '' for the text before the first
   * one. */
  readonly title: string;
  readonly change: SectionChange;
  /** How much a changed section changed; null otherwise, and for one too
   * long to compare word by word. "rewritten" is shown before and after,
   * side by side, not as a word diff. */
  readonly size: ChangeSize | null;
  /** Too long to compare word by word: its changed paragraphs are shown
   * whole, the older struck and the newer marked new. */
  readonly whole: boolean;
  /** The words the page shows, older to newer. An added section is all
   * added, a removed one all removed. */
  readonly diff: WordDiff;
}

export type RequirementChangeKind = 'added' | 'changed' | 'dropped' | 'restored';

export interface RequirementChange {
  readonly id: string;
  readonly change: RequirementChangeKind;
  /** Its words as the page shows them in the older revision; null when it
   * is new. */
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
  /** Every block (two documents) or `##` section (Markdown), in the newer
   * revision's order, then any the older one had and the newer has not.
   * Between two documents the requirements are compared by id above, not
   * here. */
  readonly sections: readonly ComparedSection[];
  /** A section's pictures, between two documents (none for Markdown): the
   * words of a section stay the same when only its picture was redrawn.
   * Until the Blueprint's text carries its pictures (the hand-off's copy,
   * #721), this is how Compare says so. */
  readonly pictures: readonly PictureChange[];
  /** Nothing differs. */
  readonly same: boolean;
}

/** One block of text to compare, as the page shows it. */
interface TextBlock {
  readonly key: string;
  readonly title: string;
  readonly shown: string;
  /** Markdown's opening that is only the plan's `#` title. */
  readonly titleOnly?: boolean;
}

function sectionKey(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/gu, ' ');
}

/** Phase 1's opening when it is only the plan's name as a `#` title. */
const TITLE_ONLY = /^#[ \t]+[^\n]*$/u;

/** The key of the text before the first `##` heading. */
const OPENING = `${sectionKey('')}#1`;

/** Markdown's sections keyed by heading, a second one of the same heading
 * by its place among them, so two `## Notes` pair in order. */
function markdownBlocks(markdown: string): readonly TextBlock[] {
  const seen = new Map<string, number>();
  return markdownSections(markdown).map((section) => {
    const base = sectionKey(section.title);
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const block = { key: `${base}#${count}`, title: MARKDOWN_HEADINGS[base] ?? section.title, shown: blueprintShownText(section.body) };
    return section.title === '' && TITLE_ONLY.test(section.body) ? { ...block, titleOnly: true } : block;
  });
}

/** A side whose opening is only the plan's name, against a side with no
 * opening (a document has none), leaves it out: the name is no part of
 * the plan, so it is not "taken out" or "new". Two openings compare. */
function withoutLoneTitle(older: readonly TextBlock[], newer: readonly TextBlock[]): readonly [readonly TextBlock[], readonly TextBlock[]] {
  const opening = (blocks: readonly TextBlock[]): TextBlock | undefined => blocks.find((block) => block.key === OPENING);
  const lone = (blocks: readonly TextBlock[], other: readonly TextBlock[]): readonly TextBlock[] =>
    opening(blocks)?.titleOnly === true && opening(other) === undefined ? blocks.filter((block) => block.key !== OPENING) : blocks;
  return [lone(older, newer), lone(newer, older)];
}

/** "How it works" as `blueprintMarkdown` writes it, without its heading:
 * the document's Markdown with the flow, less the same without it. */
function flowMarkdown(doc: BlueprintDocument, cards: readonly BlueprintCard[]): string | null {
  if (doc.flow === null) return null;
  const head = `## ${FLOW_TITLE}\n\n`;
  const all = blueprintMarkdown(doc, cards, { flow: true });
  const rest = blueprintMarkdown(doc, cards, { flow: false });
  if (!all.startsWith(head) || !all.endsWith(`\n\n${rest}`)) {
    throw new BlueprintCompareError(`blueprintMarkdown no longer writes "${FLOW_TITLE}" first: Compare cannot read the flow from it`);
  }
  return all.slice(head.length, all.length - rest.length - 2);
}

/** A document's blocks in the page's order, How it works first; the
 * requirements are compared by id instead. */
function documentBlocks(doc: BlueprintDocument, cards: readonly BlueprintCard[]): readonly TextBlock[] {
  const blocks: TextBlock[] = [];
  const flow = flowMarkdown(doc, cards);
  if (flow !== null) blocks.push({ key: 'flow', title: FLOW_TITLE, shown: blueprintShownText(flow) });
  for (const key of blueprintBlocks(doc, cards)) {
    const title = BLUEPRINT_BLOCK_TITLES[key];
    switch (key) {
      case 'requirements': break;
      case 'decisions': {
        const decided = cards.filter((card) => card.status === 'answered' && card.answer !== null);
        const lines = decided.map((card) => [card.card.question, describeCardAnswer(card.card, card.answer!), card.note ?? ''].filter((part) => part !== '').join(' '));
        blocks.push({ key, title, shown: lines.join('\n') });
        break;
      }
      case 'assumed': blocks.push({ key, title, shown: doc.assumptions.map((assumption) => assumption.says).join('\n') }); break;
      case 'parked': blocks.push({ key, title, shown: doc.ideas.map((idea) => idea.text).join('\n') }); break;
      case 'build': blocks.push({ key, title, shown: blueprintShownText(buildPlanMarkdown(doc.build!)) }); break;
      default: blocks.push({ key, title, shown: blueprintShownText(doc.sections[key] ?? '') });
    }
  }
  return blocks;
}

function whole(side: 'removed' | 'added', text: string): WordDiff {
  if (text === '') return { segments: [], ratio: 0 };
  return { segments: [{ kind: 'change', removed: side === 'removed' ? text : '', added: side === 'added' ? text : '' }], ratio: 1 };
}

/** Above this many line pairs, paragraphs are not aligned either. */
const MAX_LINE_CELLS = 4_000_000;

/** Two texts too long for `wordDiff` to align word by word, compared
 * paragraph by paragraph (each line the page shows): the paragraphs alike
 * stay plain, and each run of changed ones is diffed word by word, or shown
 * whole (`whole`) when it too is too long. */
function paragraphDiff(before: string, after: string): { readonly diff: WordDiff; readonly whole: boolean } {
  // Each line with its own line break, so the pieces join back exactly.
  const a = before.split(/(?<=\n)/u);
  const b = after.split(/(?<=\n)/u);
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;
  const midA = a.slice(prefix, a.length - suffix);
  const midB = b.slice(prefix, b.length - suffix);
  const steps: { readonly kind: 'same' | 'removed' | 'added'; readonly text: string }[] = [];
  const n = midA.length;
  const m = midB.length;
  if ((n + 1) * (m + 1) > MAX_LINE_CELLS) {
    for (const line of midA) steps.push({ kind: 'removed', text: line });
    for (const line of midB) steps.push({ kind: 'added', text: line });
  } else {
    const lcs = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        lcs[i]![j] = midA[i] === midB[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        steps.push({ kind: 'same', text: midA[i]! });
        i += 1;
        j += 1;
      } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) {
        steps.push({ kind: 'removed', text: midA[i]! });
        i += 1;
      } else {
        steps.push({ kind: 'added', text: midB[j]! });
        j += 1;
      }
    }
    while (i < n) steps.push({ kind: 'removed', text: midA[i++]! });
    while (j < m) steps.push({ kind: 'added', text: midB[j++]! });
  }
  const segments: DiffSegment[] = [];
  const same = (text: string): void => {
    if (text === '') return;
    const last = segments.at(-1);
    if (last?.kind === 'same') segments[segments.length - 1] = { kind: 'same', text: last.text + text };
    else segments.push({ kind: 'same', text });
  };
  let tooLong = false;
  let removed: string[] = [];
  let added: string[] = [];
  const words = (from: string, to: string): void => {
    for (const segment of wordDiff(from, to).segments) {
      if (segment.kind === 'same') same(segment.text);
      else segments.push(segment);
    }
  };
  const flush = (): void => {
    const from = removed.join('');
    const to = added.join('');
    removed = [];
    added = [];
    if (from === '' && to === '') return;
    if (from === '' || to === '') {
      // Lines only taken out, or only added: nothing to align.
      segments.push({ kind: 'change', removed: from, added: to });
    } else if (wordDiffAligns(from, to)) {
      words(from, to);
    } else if (from.split(/(?<=\n)/u).length === to.split(/(?<=\n)/u).length) {
      // As many lines each side (a word changed in every paragraph): each
      // line against its own, in order.
      const pairs = to.split(/(?<=\n)/u);
      from.split(/(?<=\n)/u).forEach((line, index) => {
        const into = pairs[index]!;
        if (wordDiffAligns(line, into)) {
          words(line, into);
        } else {
          tooLong = true;
          segments.push({ kind: 'change', removed: line, added: into });
        }
      });
    } else {
      // Pairs guessed across a different number of lines would read worse
      // than the whole hunk, marked too long to compare word by word.
      tooLong = true;
      segments.push({ kind: 'change', removed: from, added: to });
    }
  };
  same(a.slice(0, prefix).join(''));
  for (const step of steps) {
    if (step.kind === 'same') {
      flush();
      same(step.text);
    } else if (step.kind === 'removed') removed.push(step.text);
    else added.push(step.text);
  }
  flush();
  same(a.slice(a.length - suffix).join(''));
  const changed = segments.reduce((total, segment) => total + (segment.kind === 'change' ? segment.removed.length + segment.added.length : 0), 0);
  return { diff: { segments, ratio: changed / Math.max(1, before.length + after.length) }, whole: tooLong };
}

/** The words the page shows, compared: word by word, or paragraph by
 * paragraph when they are too long for that. */
function compareText(before: string, after: string): { readonly diff: WordDiff; readonly whole: boolean } {
  return wordDiffAligns(before, after) ? { diff: wordDiff(before, after), whole: false } : paragraphDiff(before, after);
}

function compareRequirements(before: BlueprintDocument, after: BlueprintDocument, from: number, to: number): readonly RequirementChange[] {
  const older = new Map(before.requirements.map((requirement) => [requirement.id, requirement]));
  for (const id of older.keys()) {
    if (!after.requirements.some((requirement) => requirement.id === id)) {
      throw new BlueprintCompareError(`version ${to} has no ${id}, which version ${from} has: a requirement id is never removed`);
    }
  }
  // A requirement as the page shows it: its line through the inline rules.
  const shown = (doc: BlueprintDocument, id: string): string => blueprintShownBlock(doc, id) ?? '';
  const changes: RequirementChange[] = [];
  for (const requirement of after.requirements) {
    const now = shown(after, requirement.id);
    const was = older.get(requirement.id);
    if (was === undefined) {
      const diff = whole('added', now);
      changes.push({ id: requirement.id, change: 'added', before: null, after: now, diff, size: changeSize(diff.ratio) });
      continue;
    }
    const then = shown(before, requirement.id);
    const change: RequirementChangeKind | null = !was.dropped && requirement.dropped ? 'dropped'
      : was.dropped && !requirement.dropped ? 'restored'
      : then !== now ? 'changed'
      : null;
    if (change === null) continue;
    const { diff } = compareText(then, now);
    changes.push({ id: requirement.id, change, before: then, after: now, diff, size: changeSize(diff.ratio) });
  }
  return changes;
}

function compareBlocks(older: readonly TextBlock[], newer: readonly TextBlock[]): readonly ComparedSection[] {
  const sections: ComparedSection[] = newer.map((block) => {
    const was = older.find((candidate) => candidate.key === block.key);
    if (was === undefined) return { key: block.key, title: block.title, change: 'added', size: null, whole: false, diff: whole('added', block.shown) };
    if (was.shown === block.shown) return { key: block.key, title: block.title, change: 'same', size: null, whole: false, diff: wordDiff(was.shown, block.shown) };
    const compared = compareText(was.shown, block.shown);
    return { key: block.key, title: block.title, change: 'changed', size: compared.whole ? null : changeSize(compared.diff.ratio), whole: compared.whole, diff: compared.diff };
  });
  for (const was of older) {
    if (!newer.some((block) => block.key === was.key)) {
      sections.push({ key: was.key, title: was.title, change: 'removed', size: null, whole: false, diff: whole('removed', was.shown) });
    }
  }
  return sections;
}

/**
 * What changed from `before` to `after`, two revisions of one plan, the
 * older first. `cards` are the plan's cards: a document's Decisions and its
 * dashed steps read them, the same on both sides.
 */
export function compareBlueprints(before: BlueprintRevision, after: BlueprintRevision, cards: readonly BlueprintCard[]): BlueprintComparison {
  if (before.planId !== after.planId) {
    throw new BlueprintCompareError(`version ${before.revision} is of plan "${before.planId}" and version ${after.revision} of plan "${after.planId}": Compare sets two versions of one plan side by side`);
  }
  if (before.revision >= after.revision) {
    throw new BlueprintCompareError(`Compare takes the older version first: ${before.revision} is not older than ${after.revision}`);
  }
  let requirements: readonly RequirementChange[] | null = null;
  let sections: readonly ComparedSection[];
  let pictures: readonly PictureChange[] = [];
  if (before.format === BLUEPRINT_FORMAT_DOCUMENT && after.format === BLUEPRINT_FORMAT_DOCUMENT) {
    requirements = compareRequirements(before.document, after.document, before.revision, after.revision);
    pictures = comparePictures(before.document, after.document);
    sections = compareBlocks(documentBlocks(before.document, cards), documentBlocks(after.document, cards));
  } else {
    const read = (revision: BlueprintRevision) => markdownBlocks(revisionMarkdown(revision, cards, { flow: true }));
    sections = compareBlocks(...withoutLoneTitle(read(before), read(after)));
  }
  return {
    before: before.revision,
    after: after.revision,
    requirements,
    sections,
    pictures,
    same: (requirements ?? []).length === 0 && pictures.length === 0 && sections.every((section) => section.change === 'same'),
  };
}

const REQUIREMENT_WORDS: readonly (readonly [RequirementChangeKind, string])[] = [
  ['added', 'new'],
  ['changed', 'changed'],
  ['restored', 'restored'],
  ['dropped', 'dropped'],
];

/** A picture of a section between two versions: drawn again (a new
 * version of the same key), put there, or taken out. */
export interface PictureChange {
  readonly section: BlueprintSectionKey;
  readonly key: string;
  readonly change: 'changed' | 'added' | 'removed';
  /** The version the older Blueprint showed; null when it showed none. */
  readonly from: number | null;
  /** The version the newer one shows; null when it shows none. */
  readonly to: number | null;
}

/** The pictures each section names, by key, pinned (`key@version`), in the
 * Blueprint's section order. */
function comparePictures(before: BlueprintDocument, after: BlueprintDocument): readonly PictureChange[] {
  const read = (doc: BlueprintDocument, section: BlueprintSectionKey): ReadonlyMap<string, number | null> =>
    new Map((doc.pictures?.[section] ?? []).map((ref) => {
      const pinned = readPictureRef(ref);
      if (pinned === null) throw new BlueprintCompareError(`the picture "${ref}" of the section "${section}" is not a picture's key`);
      return [pinned.key, pinned.version];
    }));
  const changes: PictureChange[] = [];
  for (const section of Object.keys(BLUEPRINT_SECTION_TITLES) as BlueprintSectionKey[]) {
    const older = read(before, section);
    const newer = read(after, section);
    for (const [key, to] of newer) {
      if (!older.has(key)) changes.push({ section, key, change: 'added', from: null, to });
      else if (older.get(key) !== to) changes.push({ section, key, change: 'changed', from: older.get(key)!, to });
    }
    for (const [key, from] of older) if (!newer.has(key)) changes.push({ section, key, change: 'removed', from, to: null });
  }
  return changes;
}

/** A picture as the owner knows it: Margo's title, or its key in quotes
 * when this page does not hold that version. */
function pictureName(pictures: readonly Pick<PlanPicture, 'key' | 'version' | 'title'>[], key: string, version: number | null): string {
  const found = findPicture(pictures, version === null ? key : `${key}@${version}`);
  return found === undefined ? `"${key}"` : found.title;
}

/** "2 sections changed, 1 new. Requirements: 1 new (R5), 3 changed (R1,
 * R2, R4), 1 dropped (R3). A picture changed: Pantry Pal: the shared list,
 * version 1 to 2.", or that nothing changed. `pictures` are the plan's, for
 * their titles. */
export function comparisonSummary(comparison: BlueprintComparison, pictures: readonly Pick<PlanPicture, 'key' | 'version' | 'title'>[] = []): string {
  if (comparison.same) return 'Nothing changed between them.';
  const sentences: string[] = [];
  const count = (change: SectionChange): number => comparison.sections.filter((section) => section.change === change).length;
  const counts = ([['changed', count('changed')], ['added', count('added')], ['removed', count('removed')]] as const).filter(([, n]) => n > 0);
  if (counts.length > 0) {
    const noun = (n: number): string => (n === 1 ? 'section' : 'sections');
    sentences.push(`${counts.map(([change, n], index) => {
      const word = change === 'changed' ? 'changed' : change === 'added' ? 'new' : 'taken out';
      if (index > 0) return `${n} ${word}`;
      return change === 'added' ? `${n} new ${noun(n)}` : `${n} ${noun(n)} ${word}`;
    }).join(', ')}.`);
  }
  const changes = comparison.requirements ?? [];
  const groups = REQUIREMENT_WORDS.flatMap(([kind, word]) => {
    const ids = changes.filter((change) => change.change === kind).map((change) => change.id);
    return ids.length === 0 ? [] : [`${ids.length} ${word} (${ids.join(', ')})`];
  });
  if (groups.length > 0) sentences.push(`Requirements: ${groups.join(', ')}.`);
  for (const change of comparison.pictures) sentences.push(pictureChangeWords(change, pictures));
  return sentences.join(' ');
}

/** One picture's change in words, as the summary says it: "A picture was
 * taken out of How it's built: "kitchen"." `pictures` are the plan's. */
export function pictureChangeWords(change: PictureChange, pictures: readonly Pick<PlanPicture, 'key' | 'version' | 'title'>[] = []): string {
  const name = pictureName(pictures, change.key, change.to ?? change.from);
  const where = BLUEPRINT_SECTION_TITLES[change.section];
  if (change.change === 'changed') return `A picture changed: ${name}, version ${change.from ?? 'latest'} to ${change.to ?? 'latest'}.`;
  if (change.change === 'added') return `A picture was added to ${where}: ${name}.`;
  return `A picture was taken out of ${where}: ${name}.`;
}
