/**
 * The owner's notes on the Blueprint, as the page reads them (#693 phase 4;
 * docs/PLAN-ROOM.md "Notes"): what a note's state and Margo's closing say
 * in words, where selected words sit in the text the page shows (the
 * `quote` and `occurrence` GC checks), and where a note's words are marked.
 * The DOM is only read here; web/src/ui/plan-notes.ts draws.
 */

import { BLUEPRINT_QUOTE_MAX_CHARS, BLUEPRINT_SECTION_TITLES, BUILD_PLAN_TITLE, type BlueprintDocument, type BlueprintSectionKey } from '../../../src/plans/blueprint-doc.js';
import { notePartText, PLAN_NOTE_TEXT_MAX_CHARS, quoteStarts, type PlanNote, type PlanNoteAnchor, type PlanNotePart, type PlanNoteStatus, type PlanPictureReaction } from '../../../src/plans/notes.js';
import { PlanClientError } from './plan-client.js';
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

/** A note's chip: on an archived plan, one never sent reads Not sent. */
export function noteChip(status: PlanNoteStatus, writable: boolean): { readonly label: string; readonly tone: NoteTone } {
  return status === 'draft' && !writable ? { label: 'Not sent', tone: 'plain' } : NOTE_STATUS_CHIPS[status];
}

/** What the tray says above its notes, or '' for nothing. */
export function trayStatus(notes: number, toSend: number, writable: boolean): string {
  if (notes === 0) return writable ? `Select words in the Blueprint, or press Add a note on a part, to tell ${PLANNER_NAME} what to change.` : '';
  if (toSend === 0) return '';
  if (!writable) return toSend === 1 ? '1 note was not sent before the plan was archived.' : `${toSend} notes were not sent before the plan was archived.`;
  return toSend === 1 ? `1 note to send. ${PLANNER_NAME} sees it once you send it.` : `${toSend} notes to send. ${PLANNER_NAME} sees them once you send them.`;
}

/** The tray's line for notes this version of GC cannot read, or null. */
export function unreadableWords(count: number): string | null {
  if (count <= 0) return null;
  return count === 1 ? 'One note can\'t be read by this version of Gru Command.' : `${count} notes can't be read by this version of Gru Command.`;
}

/** Why a note's words cannot be added as they are, or null: a note holds
 * `PLAN_NOTE_TEXT_MAX_CHARS` characters, and a longer one (a paste, say) is
 * shown as over, never cut. */
export function noteTextOver(text: string): string | null {
  const length = text.trim().length;
  if (length <= PLAN_NOTE_TEXT_MAX_CHARS) return null;
  return `Your note is ${length.toLocaleString('en')} characters; a note holds ${PLAN_NOTE_TEXT_MAX_CHARS.toLocaleString('en')}. Shorten it to add it.`;
}

/** A refused or failed note write, in the page's own words: GC's sentences
 * are written for the owner, but name a plan by its id, which the page
 * calls "this plan". */
export function noteRefusal(error: unknown): string {
  if (error instanceof PlanClientError) {
    if (error.code === 'plan_unreachable') return 'GC did not answer. Check the connection and try again.';
    if (error.code === 'plan_failed' || (error.status !== null && error.status >= 500)) return 'GC had a problem. Try again.';
    if (error.code === 'note_not_found') return 'This note is not there any more: the tray shows your notes as they are now.';
    if (error.code === 'note_from_research') return `This note is what Research found, in the researcher's words: take it back, or add a note of your own.`;
  }
  const text = (error instanceof Error ? error.message : String(error)).trim();
  if (text === '') return 'That did not go through. Try again.';
  const plain = text.replace(/\bplan "plan-[0-9a-f]+"/gu, 'this plan');
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

/** Where a note being written goes, as its form names it: a heist by its
 * title, an assumption or an idea by its words. */
export function formPlace(doc: BlueprintDocument, part: PlanNotePart, key: string): string {
  const named = (words: string | undefined): string => (words === undefined ? notePlace(part, key) : `${notePlace(part, key)}, “${words}”`);
  switch (part) {
    case 'heist': return named(doc.build?.heists.find((heist) => heist.key === key)?.title);
    case 'assumption': return named(doc.assumptions.find((assumption) => assumption.key === key)?.says);
    case 'idea': return named(doc.ideas.find((idea) => idea.key === key)?.text);
    case 'picture': return named(undefined);
    default: return notePlace(part, key);
  }
}

/** What a newer version does to a note being written on `target`: it takes
 * it as it is, its words are gone (the note goes on the whole part), or the
 * part is gone (or empty), so it needs another. */
export type NoteOnVersion = 'same' | 'whole' | 'gone';

export function noteOnVersion(doc: BlueprintDocument, target: { readonly part: PlanNotePart; readonly key: string; readonly quote: string | null; readonly occurrence: number | null }): NoteOnVersion {
  const text = notePartText(doc, target.part, target.key);
  if (text === undefined || text === null) return 'gone';
  if (target.quote === null) return 'same';
  return quoteStarts(text, target.quote).length >= (target.occurrence ?? 1) ? 'same' : 'whole';
}

/** How Margo closed a note, in words, before her own line. Only a reply
 * says she changed nothing: it is never read as done. */
export function closingWords(note: PlanNote): string | null {
  const closing = note.closing;
  if (closing === null) return null;
  switch (closing.how) {
    case 'version': return note.on.part === 'picture' ? `Changed in picture version ${closing.revision}` : `Changed in version ${closing.revision}`;
    case 'card': return 'Asked you on a card';
    case 'assumption': return `Now in What ${PLANNER_NAME} assumed`;
    case 'idea': return 'Now in Ideas for later';
    case 'reply': return `${PLANNER_NAME} replied and changed nothing`;
  }
}

/** What a note closed with a card, an assumption or an idea names: its
 * label before the card's question or the words, and what the tray says
 * once the card was taken back or the latest version no longer has it. */
export function closedByWords(how: 'card' | 'assumption' | 'idea'): { readonly label: string; readonly gone: string } {
  switch (how) {
    case 'card': return { label: 'The card', gone: 'The card was taken back.' };
    case 'assumption': return { label: 'The assumption', gone: 'The assumption is no longer in the latest version.' };
    case 'idea': return { label: 'The idea', gone: 'The idea is no longer in the latest version.' };
  }
}

/** "1 note to send", "3 notes to send". */
export function traySummary(count: number): string {
  return count === 1 ? '1 note to send' : `${count} notes to send`;
}

/** Where a note is, as the page heads it. */
export function notePlace(part: PlanNoteAnchor, key: string): string {
  switch (part) {
    case 'section': return key in BLUEPRINT_SECTION_TITLES ? BLUEPRINT_SECTION_TITLES[key as BlueprintSectionKey] : key;
    case 'requirement': return `Requirement ${key}`;
    case 'assumption': return `What ${PLANNER_NAME} assumed`;
    case 'idea': return 'Ideas for later';
    case 'build':
    case 'heist': return BUILD_PLAN_TITLE;
    case 'picture': return `Picture “${key}”`;
    case 'card': return 'The card';
  }
}

/** What each of the three picture reactions is called on the page. */
export const PICTURE_REACTION_WORDS: Readonly<Record<PlanPictureReaction, string>> = {
  like: 'Yes, like this',
  not: 'Not this',
  change: 'Change this part',
};

/** A picture note's place and spot, in words for the tray and a screen
 * reader: `the picture "Pantry list", version 2, spot 1`. */
export function pictureNotePlace(note: Pick<PlanNote, 'on'>, title: string | undefined): string {
  const version = note.on.picture?.version;
  const spot = note.on.picture?.spot ?? null;
  const name = title === undefined ? note.on.key : title;
  return `the picture “${name}”${version === undefined ? '' : `, version ${version}`}${spot === null ? '' : `, spot ${spot.number}`}`;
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

// ---------------------------------------------------------------------
// Where the bar for selected words goes
// ---------------------------------------------------------------------

/** A box in the window, as `getBoundingClientRect` gives it. */
export interface WindowBox {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** How far the bar keeps from the words and from the edges of its room. */
export const BAR_GAP = 8;

/** How far to one side of the words the bar may end: some of it is over
 * their width, or it ends or starts this close to them. */
export const BAR_REACH = 48;

/**
 * Where the bar for selected words goes with a mouse, in the window, inside
 * `area` (the window, as wide as the part the words are in, so it stays in
 * their column), beside the words (over their width, or within `BAR_REACH`
 * of them) and never over them:
 *
 * - above them, so the words after them stay in sight, starting where they
 *   start, else ending where they end, else slid along the row just past
 *   the control in the way, the nearer to their start the better;
 * - else below them, the same way (no room above: the window's top, or
 *   controls all along the row);
 * - else a row further off, just past a control above or below, the nearer
 *   the words the better.
 *
 * It never covers a control (`controls`: the page's buttons, links, fields
 * and her yellow words) and keeps `BAR_GAP` inside `area`. Only when
 * every such place covers a control or leaves the window, as in a window
 * too small for any, does it go above the words where they start, or below
 * them when above leaves the window.
 */
export function barSpot(
  words: WindowBox,
  bar: { readonly width: number; readonly height: number },
  area: WindowBox,
  controls: readonly WindowBox[],
): { readonly left: number; readonly top: number } {
  const inside = (left: number): number => Math.max(area.left + BAR_GAP, Math.min(left, area.left + area.width - bar.width - BAR_GAP));
  const right = words.left + words.width;
  const above = words.top - BAR_GAP - bar.height;
  const below = words.top + words.height + BAR_GAP;
  const start = inside(words.left);
  // The controls a bar beside the words could meet.
  const near = controls.filter((box) => box.left < right + BAR_REACH + bar.width && box.left + box.width > words.left - BAR_REACH - bar.width);
  const beside = (left: number): boolean => left < right + BAR_REACH && left + bar.width > words.left - BAR_REACH;
  const slid = near
    .flatMap((box) => [box.left + box.width + BAR_GAP, box.left - BAR_GAP - bar.width])
    .map(inside)
    .sort((a, b) => Math.abs(a - start) - Math.abs(b - start));
  const lefts = [...new Set([start, inside(right - bar.width), ...slid])].filter(beside);
  const fits = (top: number): boolean => top >= area.top + BAR_GAP && top + bar.height <= area.top + area.height - BAR_GAP;
  // How far a row is from the words; above before below at the same distance.
  const off = (top: number): number => (top <= above ? above - top : top - below + 0.5);
  const tops = [...new Set([above, below, ...near.flatMap((box) => [box.top - BAR_GAP - bar.height, box.top + box.height + BAR_GAP])])]
    .filter((top) => (top <= above || top >= below) && fits(top))
    .sort((a, b) => off(a) - off(b));
  const clear = (left: number, top: number): boolean => near.every((box) =>
    box.left >= left + bar.width || box.left + box.width <= left || box.top >= top + bar.height || box.top + box.height <= top);
  for (const top of tops) {
    const left = lefts.find((candidate) => clear(candidate, top));
    if (left !== undefined) return { left, top };
  }
  return { left: start, top: above >= area.top + BAR_GAP ? above : below };
}

/** Where the bar for selected words goes on a touch screen. The selected
 * words stay clear, always, and so does what is `taken` (a chapter's Back
 * and Next, which hold the bottom of a phone's screen), as the screen's
 * edge is; then the controls. At the bottom of the screen, out of the way
 * of the system's own menu by the words, unless it would cover the words,
 * what is taken or a control there (a note's buttons, say); then placed
 * from the top (`top`, in the window), in the part's column (`column`,
 * across): at the top or just under a control that stands there (on a
 * phone, the app's own header) or under the words, in the top half of the
 * screen first, then lower down. With no spot clear of the controls and
 * its margin, one clear of the controls themselves (a gap that holds the
 * bar but not its margins); then one over a control; with none clear of
 * the words (a short screen, the words filling it), no bar (`none`): the
 * block's own Add a note does it. */
export function touchBarSpot(
  words: WindowBox,
  barHeight: number,
  screenHeight: number,
  column: WindowBox,
  controls: readonly WindowBox[],
  taken: readonly WindowBox[] = [],
): { readonly edge: 'bottom' } | { readonly edge: 'top'; readonly top: number } | { readonly edge: 'none' } {
  const band = (top: number): WindowBox => ({ left: column.left, top: top - BAR_GAP, width: column.width, height: barHeight + 2 * BAR_GAP });
  const own = (top: number): WindowBox => ({ left: column.left, top, width: column.width, height: barHeight });
  const meets = (a: WindowBox, b: WindowBox): boolean => a.top < b.top + b.height && b.top < a.top + a.height && a.left < b.left + b.width && b.left < a.left + a.width;
  const clearOfWords = (top: number): boolean => !meets(band(top), words) && taken.every((box) => !meets(band(top), box));
  const clear = (top: number): boolean => clearOfWords(top) && controls.every((box) => !meets(band(top), box));
  const clearOfControls = (top: number): boolean => clearOfWords(top) && controls.every((box) => !meets(own(top), box));
  const bottom = screenHeight - barHeight - BAR_GAP;
  const tops = [BAR_GAP, ...[...controls, ...taken, words].map((box) => box.top + box.height + BAR_GAP)]
    .filter((candidate) => candidate >= BAR_GAP && candidate <= bottom)
    .sort((a, b) => a - b);
  const upper = tops.filter((candidate) => candidate + barHeight <= screenHeight / 2);
  for (const fits of [clear, clearOfControls, clearOfWords]) {
    if (fits(bottom)) return { edge: 'bottom' };
    const top = upper.find(fits) ?? tops.find(fits);
    if (top !== undefined) return { edge: 'top', top };
  }
  return { edge: 'none' };
}
