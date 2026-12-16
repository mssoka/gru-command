/**
 * The owner's notes on the Blueprint, as the page reads them (#693 phase 4;
 * docs/PLAN-ROOM.md "Notes"): what a note's state and Margo's closing say
 * in words, where selected words sit in the text the page shows (the
 * `quote` and `occurrence` GC checks), and where a note's words are marked.
 * The DOM is only read here; web/src/ui/plan-notes.ts draws.
 */

import { BLUEPRINT_QUOTE_MAX_CHARS, BLUEPRINT_SECTION_TITLES, BUILD_PLAN_TITLE, type BlueprintSectionKey } from '../../../src/plans/blueprint-doc.js';
import { quoteStarts, type PlanNote, type PlanNotePart, type PlanNoteStatus } from '../../../src/plans/notes.js';
import { PLANNER_NAME } from './plan-deck.js';

export { PLAN_NOTE_BUILD_KEY, PLAN_NOTE_TEXT_MAX_CHARS, PLAN_NOTES_TRAY_MAX, quoteStarts } from '../../../src/plans/notes.js';
export type { PlanNote as PlanNoteJson, PlanNotePart } from '../../../src/plans/notes.js';

/** A chip's colour: blue is a note, green done, yellow for a reply the
 * owner may want to answer, plain for one still in the tray. */
export type NoteTone = 'note' | 'done' | 'work' | 'plain';

/** How a note's state reads on its chip. */
export const NOTE_STATUS_CHIPS: Readonly<Record<PlanNoteStatus, { readonly label: string; readonly tone: NoteTone }>> = {
  draft: { label: 'To send', tone: 'plain' },
  sent: { label: `With ${PLANNER_NAME}`, tone: 'note' },
  done: { label: 'Done', tone: 'done' },
  replied: { label: 'Replied', tone: 'work' },
};

/** How Margo closed a note, in words, before her own line. Only a reply
 * says she changed nothing: it is never read as done. */
export function closingWords(note: PlanNote): string | null {
  const closing = note.closing;
  if (closing === null) return null;
  switch (closing.how) {
    case 'version': return `Changed in version ${closing.revision}`;
    case 'card': return 'Asked you on a card';
    case 'assumption': return `Now in What ${PLANNER_NAME} assumed`;
    case 'idea': return 'Now in Ideas for later';
    case 'reply': return `${PLANNER_NAME} replied and changed nothing`;
  }
}

/** "1 note to send", "3 notes to send". */
export function traySummary(count: number): string {
  return count === 1 ? '1 note to send' : `${count} notes to send`;
}

/** Where a note is, as the page heads it. */
export function notePlace(part: PlanNotePart, key: string): string {
  switch (part) {
    case 'section': return key in BLUEPRINT_SECTION_TITLES ? BLUEPRINT_SECTION_TITLES[key as BlueprintSectionKey] : key;
    case 'requirement': return `Requirement ${key}`;
    case 'assumption': return `What ${PLANNER_NAME} assumed`;
    case 'idea': return 'Ideas for later';
    case 'build':
    case 'heist': return BUILD_PLAN_TITLE;
  }
}

// ---------------------------------------------------------------------
// The text the page shows, and words in it
// ---------------------------------------------------------------------

const BLOCK_TAGS = new Set(['P', 'LI', 'UL', 'OL', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TD', 'TH', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE', 'DIV', 'HR']);

/** A part's text as the page shows it, with the text node each piece comes
 * from: a line break between lines and blocks, as `blueprintShownText`
 * reads the source, so words GC finds are found here at the same place. */
export interface ShownWalk {
  readonly text: string;
  readonly pieces: readonly { readonly node: Text; readonly start: number }[];
}

export function shownWalk(root: Node): ShownWalk {
  const pieces: { node: Text; start: number }[] = [];
  let text = '';
  const lineBreak = (): void => {
    if (text !== '' && !text.endsWith('\n')) text += '\n';
  };
  const collect = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      pieces.push({ node: node as Text, start: text.length });
      text += (node as Text).data;
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const element = node as Element;
    // GC's own words beside a part's (a code block's language, a heist's
    // "Builds R1" and "Done when:") are not the part's text.
    if (element.classList.contains('md-code__lang') || element.hasAttribute('data-note-skip')) return;
    if (element.tagName === 'BR') {
      text += '\n';
      return;
    }
    const block = BLOCK_TAGS.has(element.tagName);
    if (block) lineBreak();
    for (const child of [...element.childNodes]) collect(child);
    if (block) lineBreak();
  };
  collect(root);
  return { text, pieces };
}

/** Where a range's boundary falls in the walk's text: inside a text node
 * at its offset, or between nodes at the first text after it. */
function offsetOf(walk: ShownWalk, container: Node, offset: number): number | null {
  if (container.nodeType === Node.TEXT_NODE) {
    const piece = walk.pieces.find((candidate) => candidate.node === container);
    return piece === undefined ? null : piece.start + offset;
  }
  const point = (container.ownerDocument ?? document).createRange();
  point.setStart(container, offset);
  point.collapse(true);
  const next = walk.pieces.find((piece) => point.comparePoint(piece.node, 0) >= 0);
  return next?.start ?? walk.text.length;
}

/** Words the owner selected, as a note's `quote` and `occurrence`, or why
 * they cannot be one, in words the page shows. */
export type SelectedWords =
  | { readonly ok: true; readonly quote: string; readonly occurrence: number }
  | { readonly ok: false; readonly reason: string };

/**
 * The selected words in `root` (one part as the page drew it): trimmed, on
 * one line, at most `BLUEPRINT_QUOTE_MAX_CHARS` characters, with which time
 * they show in the part's text, counting overlapping times as GC does
 * (`quoteStarts`). Null when the range is not inside `root` or selects
 * nothing but spaces.
 */
export function selectedWords(root: Node, range: Range): SelectedWords | null {
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null;
  const walk = shownWalk(root);
  const from = offsetOf(walk, range.startContainer, range.startOffset);
  const to = offsetOf(walk, range.endContainer, range.endOffset);
  if (from === null || to === null || to <= from) return null;
  const raw = walk.text.slice(from, to);
  const quote = raw.trim();
  if (quote === '') return null;
  if (quote.includes('\n')) return { ok: false, reason: 'Select words on one line, or use Add a note for the whole part.' };
  if (quote.length > BLUEPRINT_QUOTE_MAX_CHARS) return { ok: false, reason: `Select fewer words (${BLUEPRINT_QUOTE_MAX_CHARS} characters at most), or use Add a note for the whole part.` };
  const start = from + (raw.length - raw.trimStart().length);
  const occurrence = quoteStarts(walk.text, quote).filter((at) => at <= start).length;
  return { ok: true, quote, occurrence: Math.max(occurrence, 1) };
}
