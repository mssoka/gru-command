/**
 * The owner's notes on the Blueprint (#693 phase 4; docs/PLAN-ROOM.md
 * "Notes"), drawn: the blue words a note is on, the form a note is written
 * in, the tray under the Blueprint (notes to send, notes with Margo, and
 * how she closed each one) and the small bar that offers Add a note for
 * selected words. The Blueprint's sections part (plan-blueprint.ts) places
 * them; what they show comes from web/src/lib/plan-notes.ts.
 *
 * On a phone the bar sits at the bottom of the screen, clear of the
 * system's own selection menu, which shows next to the words. Every part
 * also has its own Add a note, for a keyboard and for anyone who would
 * rather not select.
 */

import '../styles/plan-notes.css';
import type { BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import { readerName } from '../lib/plan-challenge.js';
import { PlanClientError, type PlanNoteOnJson } from '../lib/plan-client.js';
import { PLANNER_NAME } from '../lib/plan-deck.js';
import {
  barSpot,
  closedByWords,
  closingWords,
  formPlace,
  noteOnVersion,
  PLAN_NOTE_BUILD_KEY,
  noteChip,
  notePlace,
  noteRefusal,
  noteTextOver,
  quoteStarts,
  selectedWords,
  shownWalk,
  touchBarSpot,
  traySummary,
  trayStatus,
  unreadableWords,
  type NoteTone,
  pictureNotePlace,
  type PlanNoteJson,
  type PlanNotePart,
} from '../lib/plan-notes.js';
import type { PlanPictureJson } from '../lib/plan-client.js';
import { el, holdButton } from './dom.js';

/** Where a new note goes, before the owner writes it. */
export interface NoteTarget {
  readonly part: PlanNotePart;
  readonly key: string;
  /** The selected words, or null for the part as a whole. */
  readonly quote: string | null;
  readonly occurrence: number | null;
}

/** What the tray needs of the page to name and show what closed a note. */
export interface ClosedBy {
  /** The card's question; undefined for a card taken back, or none of the plan's. */
  readonly cardQuestion: (key: string) => string | undefined;
  /** Bring it up: the deck at the card, or the assumption or the idea in
   * the latest version, lit for a moment. */
  readonly show: (how: 'card' | 'assumption' | 'idea', key: string) => void;
}

/** One of the parts a block's own Add a note can be about. */
export interface NoteChoice {
  readonly part: PlanNotePart;
  readonly key: string;
  /** How the owner tells it from the others: a requirement's id and words. */
  readonly label: string;
}

/** What the notes do. Each resolves once the write is in and the plan was
 * read again, and rejects with the route's refusal. */
export interface NoteActions {
  add(text: string, target: NoteTarget): Promise<void>;
  change(id: string, text: string): Promise<void>;
  withdraw(id: string): Promise<void>;
  send(): Promise<void>;
  reopen(id: string): Promise<void>;
}

const CHIP_CLASS: Readonly<Record<NoteTone, string>> = {
  note: 'pp-chip pp-chip--rev',
  done: 'pp-chip pp-chip--done',
  work: 'pp-chip pp-chip--work',
  plain: 'pp-chip',
};

/** The line under a box a note is written in that says it is too long, or
 * nothing: a paste over the limit is shown as over, never cut. */
function overLine(input: HTMLTextAreaElement): HTMLElement {
  const line = el('p', 'plan-note-form__over');
  line.id = `${input.id}-over`;
  line.setAttribute('aria-live', 'polite');
  // Read with the words when the focus goes back to them.
  input.setAttribute('aria-describedby', line.id);
  const read = (): void => {
    const over = noteTextOver(input.value);
    line.textContent = over ?? '';
    line.hidden = over === null;
    input.setAttribute('aria-invalid', String(over !== null));
  };
  input.addEventListener('input', read);
  read();
  return line;
}

// ---------------------------------------------------------------------
// The blue words
// ---------------------------------------------------------------------

/**
 * Mark each note's words in `root` (one part as the page drew it), at the
 * time they show that the note names, or the last time they show when the
 * text has them fewer times now. A note whose words are gone is left
 * unmarked: the tray still shows it. `decorate` is told which piece of a
 * note's words comes first, for the one that takes focus.
 */
export function markNoteWords(
  root: HTMLElement,
  notes: readonly { readonly id: string; readonly quote: string; readonly occurrence: number }[],
  decorate: (mark: HTMLElement, id: string, first: boolean) => void,
): number {
  let marked = 0;
  for (const note of notes) {
    // One note at a time, the text read again after each: marks split text
    // nodes, and a later note's words may overlap an earlier one's.
    const walk = shownWalk(root);
    const starts = quoteStarts(walk.text, note.quote);
    if (starts.length === 0) continue;
    const at = starts[Math.min(note.occurrence, starts.length) - 1]!;
    const span = { start: at, end: at + note.quote.length };
    const touched = walk.pieces.filter((piece) => piece.start < span.end && span.start < piece.start + piece.node.data.length);
    [...touched].reverse().forEach((piece, back) => {
      const from = Math.max(span.start, piece.start) - piece.start;
      const to = Math.min(span.end, piece.start + piece.node.data.length) - piece.start;
      const middle = from === 0 ? piece.node : piece.node.splitText(from);
      if (to - from < middle.data.length) middle.splitText(to - from);
      const mark = el('mark', 'plan-note__mark');
      mark.dataset['note'] = note.id;
      middle.replaceWith(mark);
      mark.append(middle);
      decorate(mark, note.id, back === touched.length - 1);
    });
    marked += 1;
  }
  return marked;
}

// ---------------------------------------------------------------------
// The form a note is written in
// ---------------------------------------------------------------------

/** The one form open on the page, and how the part it is in lets it go. */
let openForm: { readonly form: NoteForm; readonly leave: () => void } | null = null;

/** `form` is open now: one form is open at a time on the page, so the one
 * open before it, in another part (the Blueprint's sections, or the build
 * plan's waves), is left as a draft by its own part. */
export function holdNoteForm(form: NoteForm, leave: () => void): void {
  const before = openForm;
  openForm = { form, leave };
  if (before !== null && before.form !== form) before.leave();
}

/** The parts of the build plan a note can be on, for Which one?: the whole
 * of it, then each heist. */
export function buildNoteChoices(doc: BlueprintDocument): readonly NoteChoice[] {
  return doc.build === null ? [] : [
    { part: 'build', key: PLAN_NOTE_BUILD_KEY, label: 'The whole build plan' },
    ...doc.build.heists.map((heist): NoteChoice => ({ part: 'heist', key: heist.key, label: heist.title })),
  ];
}

/** Words ending a sentence: a full stop after them, unless they end in one
 * already (inside a closing quote, too). */
function sentence(words: string): string {
  return /[.!?][”’"')]*$/u.test(words) ? words : `${words}.`;
}

/**
 * Where a note being written on an earlier version goes on the latest,
 * `doc` at `revision`, and what its form says: as it was, when its part
 * and words are there; on the whole part, when its words are gone; and
 * when its part is gone (`lost`), on another the owner chooses from
 * `choices`, under `title`. A part chosen under Which one? stays chosen
 * while the latest has it; gone, nothing is chosen for them.
 */
export function noteOnLatest(
  form: Pick<NoteForm, 'where' | 'chosen'>,
  doc: BlueprintDocument,
  revision: number,
  title: string,
  choices: readonly NoteChoice[],
): { readonly where: NoteWhere; readonly notice: string; readonly lost: boolean } {
  const moved = `${PLANNER_NAME} wrote version ${revision} while you were writing.`;
  const where = form.where;
  if ('target' in where) {
    const place = formPlace(doc, where.target.part, where.target.key);
    switch (noteOnVersion(doc, where.target)) {
      case 'same':
        return { where: { target: where.target, place }, notice: `${moved} Your note now goes on that version.`, lost: false };
      case 'whole':
        return { where: { target: { ...where.target, quote: null, occurrence: null }, place }, notice: `${moved} The words you selected are no longer in ${place}, so your note now goes on the whole of it.`, lost: false };
      case 'gone':
        return {
          where: { choices, title },
          notice: choices.length === 0
            ? `${moved} It no longer has ${where.place}, and nothing under ${title} can take your note. Copy your words if you want them, then Cancel.`
            : `${moved} ${sentence(`It no longer has ${where.place}`)} Your note can go on another one: choose which.`,
          lost: true,
        };
    }
  }
  const chosen = form.chosen;
  const gone = chosen !== null && !choices.some((choice) => choice.part === chosen.part && choice.key === chosen.key);
  return {
    where: { choices, title },
    notice: choices.length === 0
      ? `${moved} Nothing under ${title} can take your note now. Copy your words if you want them, then Cancel.`
      : gone
        ? `${moved} ${sentence(`It no longer has “${chosen.label}”`)} Your note can go on another one: choose which.`
        : `${moved} Your note now goes on that version.`,
    lost: false,
  };
}

/** Add a note on `target` at `revision` through `add`: a version Margo
 * wrote just as it was added is said in plain words, and the form keeps
 * the owner's. */
export async function addNoteAt(add: (text: string, on: PlanNoteOnJson) => Promise<void>, text: string, target: NoteTarget, revision: number): Promise<void> {
  try {
    await add(text, { ...target, revision });
  } catch (error) {
    if (error instanceof PlanClientError && error.code === 'blueprint_changed') {
      throw new Error(`${PLANNER_NAME} wrote a new version just as you added this. Your words are kept: press Add to your notes again.`, { cause: error });
    }
    throw error;
  }
}

let formIds = 0;

/** Where a note being written goes: one part (or words in it), named as the
 * form says it, or a choice between a block's parts. */
export type NoteWhere =
  | { readonly target: NoteTarget; readonly place: string }
  | { readonly choices: readonly NoteChoice[]; readonly title: string };

/** How a form ends: its note added, or cancelled (Cancel or Escape). */
export type NoteFormEnd = 'added' | 'cancelled';

/** What a form held when the owner left it for another: drawn again as it
 * was when it opens again. */
export interface NoteFormKept {
  readonly words: string;
  /** The part chosen under Which one?, or null for none chosen. */
  readonly choice: Pick<NoteChoice, 'part' | 'key'> | null;
  /** What the form said about a new version of the Blueprint, or null. */
  readonly notice: string | null;
}

const choiceValue = (choice: Pick<NoteChoice, 'part' | 'key'>): string => `${choice.part}:${choice.key}`;

/**
 * Writing one note: where it goes (the selected words, the part, or a
 * choice between a block's parts, none chosen for the owner), the owner's
 * words, Add to your notes and Cancel. Ctrl or Cmd with Enter adds it;
 * Escape cancels. It is on one version of the Blueprint; when Margo writes
 * another, the page moves it there (`moveTo`). What the owner typed stays
 * when the add is refused, and a note too long is shown as over, never cut.
 */
export class NoteForm {
  readonly root: HTMLFormElement;
  private readonly head: HTMLElement;
  private readonly moved: HTMLElement;
  private readonly input: HTMLTextAreaElement;
  private readonly error: HTMLElement;
  private readonly addButton: HTMLButtonElement;
  private readonly id: string;
  private picker: HTMLSelectElement | null = null;
  private busy = false;

  constructor(
    private whereNow: NoteWhere,
    private onRevision: number,
    private readonly add: (text: string, target: NoteTarget, revision: number) => Promise<void>,
    private readonly close: (end: NoteFormEnd) => void,
    kept: NoteFormKept | null = null,
  ) {
    formIds += 1;
    this.id = `plan-note-form-${formIds}`;
    this.root = el('form', 'plan-note-form');
    this.root.setAttribute('aria-label', 'Your note');
    // Placed inside a part (a heist), its words are never the part's.
    this.root.dataset['noteSkip'] = '';
    this.root.noValidate = true;
    this.head = el('div', 'plan-note-form__head');
    this.moved = el('p', 'plan-note-form__moved');
    this.moved.setAttribute('role', 'status');
    this.moved.hidden = true;
    const label = el('label', 'plan-note-form__label', `Your note for ${PLANNER_NAME}`);
    this.input = el('textarea', 'plan-note-form__input');
    this.input.id = `${this.id}-text`;
    label.htmlFor = this.input.id;
    this.input.rows = 3;
    this.input.value = kept?.words ?? '';
    this.input.placeholder = 'What should change, or what do you want to ask?';
    this.error = el('p', 'plan-note-form__error');
    this.error.setAttribute('role', 'alert');
    this.error.hidden = true;
    const actions = el('div', 'plan-note-form__acts');
    this.addButton = el('button', 'pp-btn plan-note-form__add', 'Add to your notes');
    this.addButton.type = 'submit';
    const cancel = el('button', 'pp-btn pp-btn--secondary plan-note-form__cancel', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => { this.close('cancelled'); });
    actions.append(this.addButton, cancel);
    this.root.append(this.head, this.moved, label, this.input, overLine(this.input), this.error, actions);
    if (kept === null) this.drawHead(true);
    else {
      // Opened again: as it was, with nothing chosen when nothing was.
      this.drawHead(false, kept.choice === null ? '' : choiceValue(kept.choice));
      if (kept.notice !== null) {
        this.moved.textContent = kept.notice;
        this.moved.hidden = false;
      }
      holdButton(this.addButton, this.blocked());
    }
    this.root.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submit();
    });
    this.root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close('cancelled');
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void this.submit();
      }
    });
  }

  /** Where the note goes now. */
  get where(): NoteWhere {
    return this.whereNow;
  }

  /** The version the note goes on. */
  get revision(): number {
    return this.onRevision;
  }

  /** The part the owner chose under Which one?; null before they choose,
   * or when the note is on selected words or one part. */
  get chosen(): NoteChoice | null {
    if ('target' in this.whereNow) return null;
    const value = this.picker?.value ?? '';
    return this.whereNow.choices.find((choice) => choiceValue(choice) === value) ?? null;
  }

  /** What the owner has written so far. */
  get text(): string {
    return this.input.value;
  }

  /** What it holds, to open it again as it is. */
  get kept(): NoteFormKept {
    const chosen = this.chosen;
    return { words: this.input.value, choice: chosen === null ? null : { part: chosen.part, key: chosen.key }, notice: this.moved.hidden ? null : this.moved.textContent };
  }

  /** The focus goes to Which one? when there is a choice to make, else to
   * the words. */
  focus(): void {
    const start = this.picker !== null && this.picker.value === '' ? this.picker : this.input;
    start.focus({ preventScroll: false });
  }

  /** Margo wrote `revision`: the note goes on it now, at `where`, and
   * `notice` says what that changed. The words and the focus stay, and so
   * does the owner's choice while `where` still offers it; nothing is
   * chosen for them, not even the only one left. */
  moveTo(revision: number, where: NoteWhere, notice: string): void {
    this.onRevision = revision;
    this.whereNow = where;
    this.drawHead(false);
    this.moved.textContent = notice;
    this.moved.hidden = false;
    holdButton(this.addButton, this.busy || this.blocked());
  }

  /** No part is left for the note to go on. */
  private blocked(): boolean {
    return 'choices' in this.whereNow && this.whereNow.choices.length === 0;
  }

  /** `firstDraw`: a block with one part to choose has it chosen when the
   * form opens new, as the owner opened it on that block; never after a
   * move, and never when it opens again (`was` is what it had chosen). */
  private drawHead(firstDraw: boolean, was: string | null = null): void {
    const keep = was ?? this.picker?.value ?? null;
    const hadFocus = this.picker !== null && document.activeElement === this.picker;
    const where = this.whereNow;
    const on = el('p', 'plan-note-form__on');
    this.picker = null;
    if ('target' in where) {
      on.append('On ', el('b', '', where.place));
      if (where.target.quote === null) on.append(', the whole part');
      else on.append(': ', el('mark', 'plan-note__mark plan-note__mark--still', where.target.quote));
      this.head.replaceChildren(on);
      return;
    }
    on.append('On ', el('b', '', where.title));
    const picker = el('select', 'plan-note-form__pick');
    picker.id = `${this.id}-pick`;
    // None chosen for the owner: the first is not a guess at what they meant.
    const none = el('option', '', 'Choose one');
    none.value = '';
    none.disabled = true;
    picker.append(none);
    for (const choice of where.choices) {
      const option = el('option', '', choice.label);
      option.value = choiceValue(choice);
      picker.append(option);
    }
    const only = firstDraw && where.choices.length === 1 ? choiceValue(where.choices[0]!) : '';
    picker.value = keep !== null && where.choices.some((choice) => choiceValue(choice) === keep) ? keep : only;
    const label = el('label', 'plan-note-form__label', 'Which one?');
    label.htmlFor = picker.id;
    this.picker = picker;
    this.head.replaceChildren(on, label, picker);
    if (hadFocus) picker.focus();
  }

  private target(): NoteTarget | null {
    if ('target' in this.whereNow) return this.whereNow.target;
    const value = this.picker?.value ?? '';
    const choice = this.whereNow.choices.find((candidate) => choiceValue(candidate) === value);
    return choice === undefined ? null : { part: choice.part, key: choice.key, quote: null, occurrence: null };
  }

  private async submit(): Promise<void> {
    if (this.busy || this.blocked()) return;
    const text = this.input.value.trim();
    const target = this.target();
    if (text === '') {
      this.show('Write what you want changed or asked first.');
      this.input.focus();
      return;
    }
    // Over the limit, the line under the words says so already: once.
    if (noteTextOver(text) !== null) {
      this.show(null);
      this.input.focus();
      return;
    }
    if (target === null) {
      this.show('Choose which one your note is on first.');
      this.picker?.focus();
      return;
    }
    this.busy = true;
    holdButton(this.addButton, true);
    this.show(null);
    try {
      await this.add(text, target, this.onRevision);
      this.close('added');
    } catch (error) {
      this.show(noteRefusal(error));
      if (!this.root.contains(document.activeElement)) this.input.focus();
    } finally {
      this.busy = false;
      holdButton(this.addButton, this.blocked());
    }
  }

  private show(message: string | null): void {
    this.error.hidden = message === null;
    this.error.textContent = message ?? '';
  }
}

// ---------------------------------------------------------------------
// The tray
// ---------------------------------------------------------------------

/**
 * The owner's notes under the Blueprint: those to send, with Change and
 * Take back and one Send notes to Margo; those with her; and those she
 * closed, with how and her line, and Reopen. A reply that changed nothing
 * reads as Replied, never as done. It keeps the owner's focus, and a note
 * being changed keeps what they typed, from one read of the plan to the
 * next.
 */
/** The parts that are one of several, named in the tray by their words or
 * title. */
export type NoteItemPart = 'assumption' | 'idea' | 'heist';

function isNoteItemPart(part: PlanNotePart): part is NoteItemPart {
  return part === 'assumption' || part === 'idea' || part === 'heist';
}

export class NotesTray {
  readonly root: HTMLElement;
  private readonly title: HTMLElement;
  private readonly list: HTMLUListElement;
  private readonly footer: HTMLElement;
  private readonly status: HTMLElement;
  private readonly unreadable: HTMLElement;
  private notes: readonly PlanNoteJson[] = [];
  private pictures: readonly PlanPictureJson[] = [];
  private unreadableCount = 0;
  private writable = false;
  private editing: { readonly id: string; text: string } | null = null;
  private busy = new Set<string>();
  private errors = new Map<string, string>();

  /** `showWords` brings a note's words into view in the text, and says
   * false when the latest version no longer has them. `itemWords` gives
   * an assumption's or an idea's words, or a heist's title, in the latest
   * version (undefined once it is gone), so a note on one of them says
   * which, and so does a note Margo closed with one. `closedBy` names the
   * card one was closed with, and leads to what closed it. */
  constructor(
    private readonly actions: NoteActions,
    private readonly showWords: (id: string) => boolean,
    private readonly itemWords: (part: NoteItemPart, key: string) => string | undefined,
    private readonly closedBy: ClosedBy,
    private readonly pictureFigure?: (place: string, refs: readonly string[], label?: string) => HTMLElement,
  ) {
    this.root = el('section', 'plan-notes');
    this.root.setAttribute('aria-labelledby', 'plan-notes-title');
    this.title = el('h3', 'plan-notes__title', 'Your notes');
    this.title.id = 'plan-notes-title';
    // Where the focus goes when a write leaves no note to land on.
    this.title.tabIndex = -1;
    this.status = el('p', 'plan-notes__status');
    this.status.setAttribute('role', 'status');
    this.unreadable = el('p', 'plan-notes__unreadable');
    this.list = el('ul', 'plan-notes__list');
    this.footer = el('div', 'plan-notes__send');
    this.root.append(this.title, this.status, this.unreadable, this.list, this.footer);
  }

  /** The notes as the plan reads now; `writable` is false on an archived
   * plan, which keeps its notes to read; `unreadable` counts the notes an
   * event this version of GC cannot read left out. */
  update(notes: readonly PlanNoteJson[], writable: boolean, unreadable = 0, pictures: readonly PlanPictureJson[] = []): void {
    this.notes = notes;
    this.writable = writable;
    this.unreadableCount = unreadable;
    this.pictures = pictures;
    if (this.editing !== null && !notes.some((note) => note.id === this.editing?.id && note.status === 'draft')) this.editing = null;
    this.draw();
  }

  /** Bring the first note to send into view and give it focus; false when
   * the tray holds none. */
  focusToSend(): boolean {
    const first = this.notes.find((note) => note.status === 'draft');
    if (first === undefined) return false;
    this.focusNote(first.id);
    return true;
  }

  /** Bring this note into view and give it focus; false when the tray
   * holds no such note. */
  showNote(id: string): boolean {
    if (!this.notes.some((note) => note.id === id)) return false;
    this.focusNote(id);
    return true;
  }

  focusNote(id: string): void {
    const item = this.list.querySelector<HTMLElement>(`[data-note="${CSS.escape(id)}"]`);
    item?.scrollIntoView({ block: 'nearest' });
    item?.focus();
  }

  /** After a write: the focus goes to the note, or when it is gone, to
   * the tray's title. */
  private focusAfter(id: string | null): void {
    if (id !== null && this.notes.some((note) => note.id === id)) this.focusNote(id);
    else this.title.focus({ preventScroll: true });
  }

  private draw(): void {
    const focused = this.root.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset['focus'] ?? null : null;
    const tray = this.notes.filter((note) => note.status === 'draft');
    const lost = unreadableWords(this.unreadableCount);
    this.root.hidden = this.notes.length === 0 && lost === null && !this.writable;
    this.status.textContent = trayStatus(this.notes.length, tray.length, this.writable);
    this.status.hidden = this.status.textContent === '';
    this.unreadable.textContent = lost ?? '';
    this.unreadable.hidden = lost === null;
    this.list.replaceChildren(...this.notes.map((note) => this.item(note)));
    this.footer.replaceChildren();
    this.footer.hidden = tray.length === 0 || !this.writable;
    if (!this.footer.hidden) {
      const count = el('span', 'pp-chip pp-chip--rev plan-notes__count', traySummary(tray.length));
      const send = el('button', 'pp-btn plan-notes__sendbtn', this.busy.has('send') ? 'Sending…' : `Send ${tray.length === 1 ? 'your note' : 'notes'} to ${PLANNER_NAME}`);
      send.type = 'button';
      send.dataset['focus'] = 'send';
      holdButton(send, this.busy.size > 0);
      send.addEventListener('click', () => { void this.run('send', () => this.actions.send(), null); });
      this.footer.append(count, send);
      const error = this.errors.get('send');
      if (error !== undefined) this.footer.append(this.errorLine(error));
    }
    if (focused !== null) this.root.querySelector<HTMLElement>(`[data-focus="${CSS.escape(focused)}"]`)?.focus();
  }

  private item(note: PlanNoteJson): HTMLLIElement {
    const item = el('li', `plan-note plan-note--${note.status}`);
    item.dataset['note'] = note.id;
    item.dataset['focus'] = `note:${note.id}`;
    item.tabIndex = -1;
    const chip = noteChip(note.status, this.writable);
    const head = el('div', 'plan-note__head');
    head.append(el('span', CHIP_CLASS[chip.tone], chip.label));
    if (note.on.part === 'picture') {
      const version = note.on.picture?.version;
      const picture = this.pictures.find((candidate) => candidate.key === note.on.key && candidate.version === version);
      head.append(el('span', 'plan-note__place', pictureNotePlace(note, picture?.title)));
      if (this.pictureFigure !== undefined && version !== undefined) {
        const figure = this.pictureFigure(`note:${note.id}`, [`${note.on.key}@${version}`], picture?.title ?? note.on.key);
        figure.classList.add('plan-note__picture');
        item.append(head, figure);
      } else item.append(head);
    } else {
      const onCard = note.on.part === 'card';
      head.append(el('span', 'plan-note__place', notePlace(note.on.part, note.on.key)));
      // One of several: its words, or a heist's title, say which.
      const one = note.on.part !== 'card' && isNoteItemPart(note.on.part) ? this.itemWords(note.on.part, note.on.key) ?? null : undefined;
      if (onCard) head.append(el('q', 'plan-note__item', note.on.quote ?? note.on.key));
      else if (one !== undefined) head.append(one === null ? el('span', 'plan-note__whole', 'no longer in the latest version') : el('q', 'plan-note__item', one));
      if (onCard) {
        // The card's question is quoted in the head; there are no Blueprint words to show.
      } else if (note.on.quote !== null && note.status !== 'draft' && note.status !== 'sent') {
        // A closed note's words are not marked in the text: only quoted here.
        head.append(el('mark', 'plan-note__mark plan-note__mark--still', note.on.quote));
      } else if (note.on.quote !== null) {
        const words = el('button', 'plan-note__words');
        words.type = 'button';
        words.dataset['focus'] = `words:${note.id}`;
        words.setAttribute('aria-label', `Show “${note.on.quote}” in the Blueprint`);
        words.append(el('mark', 'plan-note__mark plan-note__mark--still', note.on.quote));
        words.addEventListener('click', () => {
          if (this.showWords(note.id)) return;
          this.errors.set(note.id, 'These words are not in the latest version any more.');
          this.draw();
        });
        head.append(words);
      } else if (one === undefined) {
        head.append(el('span', 'plan-note__whole', 'the whole part'));
      }
      item.append(head);
    }
    if (this.editing?.id === note.id) {
      item.append(this.editor(note));
    } else {
      const words = el('p', 'plan-note__text');
      // A Challenge reader's or a researcher's words, sent on by the owner: whose they are.
      if (note.finding !== null) words.append(el('b', 'plan-note__from', `${readerName(note.finding.reader)} found: `));
      else if (note.research !== null) words.append(el('b', 'plan-note__from', 'Research found: '));
      words.append(note.text);
      item.append(words);
    }
    const words = closingWords(note);
    if (words !== null && note.closing !== null) {
      const line = el('p', 'plan-note__closing');
      line.append(el('b', '', `${words}: `), el('q', '', note.closing.reply));
      item.append(line);
    }
    const by = this.closedByLine(note);
    if (by !== null) item.append(by);
    const before = note.earlier.at(-1);
    if (note.status !== 'done' && note.status !== 'replied' && before !== undefined) {
      const line = el('p', 'plan-note__earlier');
      line.append(`Reopened. ${PLANNER_NAME} said before: `, el('q', '', before.reply));
      item.append(line);
    }
    const acts = this.acts(note);
    if (acts !== null) item.append(acts);
    const error = this.errors.get(note.id);
    if (error !== undefined) item.append(this.errorLine(error));
    return item;
  }

  /** What Margo closed a note with, when it was a card, an assumption or
   * an idea: GC cannot tell whether it fits the note, so the owner sees
   * which, and goes to it. A card opens in the deck (not on an archived
   * plan); an assumption or an idea shows in the Blueprint. */
  private closedByLine(note: PlanNoteJson): HTMLElement | null {
    const closing = note.closing;
    if (closing === null || closing.key === null || (closing.how !== 'card' && closing.how !== 'assumption' && closing.how !== 'idea')) return null;
    const { how, key } = { how: closing.how, key: closing.key };
    const words = how === 'card' ? this.closedBy.cardQuestion(key) : this.itemWords(how, key);
    const { label, gone } = closedByWords(how);
    const line = el('p', 'plan-note__by');
    if (words === undefined) {
      line.textContent = gone;
      return line;
    }
    line.append(`${label}: `);
    if (how === 'card' && !this.writable) {
      line.append(el('q', 'plan-note__by-words', words));
      return line;
    }
    const link = el('button', 'plan-note__by-link', words);
    link.type = 'button';
    link.dataset['focus'] = `by:${note.id}`;
    link.setAttribute('aria-label', how === 'card' ? `Open the card “${words}”` : `Show the ${how} “${words}” in the Blueprint`);
    link.addEventListener('click', () => this.closedBy.show(how, key));
    line.append(link);
    return line;
  }

  private acts(note: PlanNoteJson): HTMLElement | null {
    if (!this.writable || this.editing?.id === note.id) return null;
    const acts = el('div', 'plan-note__acts');
    const button = (label: string, focus: string, run: () => void, name?: string): void => {
      const b = el('button', 'pp-btn pp-btn--secondary plan-note__btn', label);
      b.type = 'button';
      b.dataset['focus'] = `${focus}:${note.id}`;
      if (name !== undefined) b.setAttribute('aria-label', name);
      holdButton(b, this.busy.size > 0);
      b.addEventListener('click', () => { if (this.busy.size === 0) run(); });
      acts.append(b);
    };
    // Taken back, a note's place goes to the one after it, or before it.
    const at = this.notes.findIndex((candidate) => candidate.id === note.id);
    const next = this.notes[at + 1]?.id ?? this.notes[at - 1]?.id ?? null;
    const takeBack = (): void => { void this.run(note.id, () => this.actions.withdraw(note.id), next); };
    // A note from the Challenge or Research keeps the words it came with: no
    // Change; a fixed picture reaction (Yes, like this / Not this) is the owner's tap.
    const fixedReaction = note.on.part === 'picture' && note.on.picture?.reaction !== 'change';
    if (note.status === 'draft' && note.finding === null && note.research === null && !fixedReaction) {
      button('Change', 'change', () => {
        this.editing = { id: note.id, text: note.text };
        this.errors.delete(note.id);
        this.draw();
        this.list.querySelector<HTMLTextAreaElement>(`[data-note="${CSS.escape(note.id)}"] textarea`)?.focus();
      });
      button('Take back', 'withdraw', takeBack);
    } else if (note.status === 'draft') {
      button('Take back', 'withdraw', takeBack);
    } else if (note.status === 'sent') {
      // With her, it comes back while no turn of hers runs (GC says when not).
      button('Take back', 'withdraw', takeBack, `Take back your note from ${PLANNER_NAME}`);
    } else {
      button('Reopen', 'reopen', () => { void this.run(note.id, () => this.actions.reopen(note.id), note.id); });
    }
    return acts;
  }

  private editor(note: PlanNoteJson): HTMLElement {
    const box = el('div', 'plan-note__edit');
    const input = el('textarea', 'plan-note-form__input');
    input.rows = 3;
    input.value = this.editing?.text ?? note.text;
    input.setAttribute('aria-label', `Your note for ${PLANNER_NAME}`);
    input.dataset['focus'] = `edit:${note.id}`;
    input.addEventListener('input', () => { if (this.editing !== null) this.editing.text = input.value; });
    const acts = el('div', 'plan-note__acts');
    const save = el('button', 'pp-btn plan-note__btn', 'Save');
    save.type = 'button';
    save.dataset['focus'] = `save:${note.id}`;
    holdButton(save, this.busy.size > 0);
    const cancel = el('button', 'pp-btn pp-btn--secondary plan-note__btn', 'Cancel');
    cancel.type = 'button';
    const done = (): void => {
      this.editing = null;
      this.errors.delete(note.id);
      this.draw();
      this.focusNote(note.id);
    };
    save.addEventListener('click', () => {
      if (this.busy.size > 0) return;
      const text = input.value.trim();
      const problem = text === '' ? 'Write the note, or Take back to remove it.' : noteTextOver(text);
      if (problem !== null) {
        this.errors.set(note.id, problem);
        this.draw();
        return;
      }
      void this.run(note.id, async () => {
        await this.actions.change(note.id, text);
        this.editing = null;
      }, note.id);
    });
    cancel.addEventListener('click', done);
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        done();
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        save.click();
      }
    });
    acts.append(save, cancel);
    box.append(input, overLine(input), acts);
    return box;
  }

  private errorLine(message: string): HTMLElement {
    const line = el('p', 'plan-notes__error', message);
    line.setAttribute('role', 'alert');
    return line;
  }

  /** One write at a time. Its buttons keep the focus while it runs; once
   * it is in, the focus goes to `then` (a note), or the tray's title. */
  private async run(key: string, write: () => Promise<void>, then: string | null): Promise<void> {
    if (this.busy.size > 0) return;
    this.busy.add(key);
    this.errors.delete(key);
    this.draw();
    let done = false;
    try {
      await write();
      done = true;
    } catch (error) {
      this.errors.set(key, noteRefusal(error));
    } finally {
      this.busy.delete(key);
      this.draw();
    }
    if (done) this.focusAfter(then);
  }
}

// ---------------------------------------------------------------------
// The bar for selected words
// ---------------------------------------------------------------------

/** A part the owner can select words in: its element and what it is. */
export interface NotablePart {
  readonly root: HTMLElement;
  readonly part: PlanNotePart;
  readonly key: string;
}

/** Why selected words outside every part take no note, and the element
 * whose column the bar keeps to while it says so. */
export interface NoNote {
  readonly reason: string;
  readonly root: HTMLElement;
}

/** What the bar never covers: anything the owner can press or type in. */
const BAR_CONTROLS = 'button, a[href], input, select, textarea, summary, [role="button"], [tabindex]:not([tabindex="-1"])';
/** Areas the bar never covers on a touch screen, as the screen's edge (a
 * chapter's Back and Next, `data-keep-clear`). */
const BAR_KEEP_CLEAR = '[data-keep-clear]';

/**
 * Offers Add a note while the owner has words selected in one part of the
 * Blueprint (`partOf` says which, or null outside every part); where
 * selected words in the Blueprint can take none (`why`: GC's own words, a
 * list with its own Add a note, words over two parts), it says why and what
 * to do instead. With a mouse it sits above the words; on a touch screen
 * at the bottom of the screen, clear of the system's own selection menu,
 * or at the top of the part's column when the words or a control are
 * under it. Its button keeps the selection on a mouse press, and it
 * remembers the words, since a tap may clear the selection before the
 * click lands.
 */
export class SelectionBar {
  readonly root: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly researchButton: HTMLButtonElement;
  private readonly reason: HTMLElement;
  private target: NoteTarget | null = null;
  private frame: number | null = null;
  private readonly onChange = (): void => {
    if (this.frame !== null) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.read();
    });
  };

  constructor(
    private readonly partOf: (node: Node) => NotablePart | null,
    private readonly open: (target: NoteTarget) => void,
    private readonly enabled: () => boolean,
    private readonly why: (node: Node) => NoNote | null,
    private readonly research?: (target: NoteTarget) => void,
  ) {
    this.root = el('div', 'plan-note-bar');
    this.root.hidden = true;
    this.button = el('button', 'pp-btn plan-note-bar__add', 'Add a note on these words');
    this.button.type = 'button';
    this.researchButton = el('button', 'pp-btn pp-btn--secondary plan-note-bar__research', 'Research this');
    this.researchButton.type = 'button';
    this.researchButton.hidden = research === undefined;
    this.reason = el('span', 'plan-note-bar__reason');
    this.reason.setAttribute('aria-live', 'polite');
    this.root.append(this.button, this.researchButton, this.reason);
    this.button.addEventListener('pointerdown', (event) => { event.preventDefault(); });
    this.researchButton.addEventListener('pointerdown', (event) => { event.preventDefault(); });
    this.button.addEventListener('click', () => {
      const target = this.target;
      if (target === null) return;
      this.hide();
      document.getSelection()?.removeAllRanges();
      this.open(target);
    });
    this.researchButton.addEventListener('click', () => {
      const target = this.target;
      if (target === null || this.research === undefined) return;
      this.hide();
      document.getSelection()?.removeAllRanges();
      this.research(target);
    });
    document.body.append(this.root);
    document.addEventListener('selectionchange', this.onChange);
    // The Blueprint scrolls in its own pane: the bar follows the words.
    document.addEventListener('scroll', this.onChange, { capture: true, passive: true });
  }

  /** Read the selection now (the page calls it after it draws again). */
  read(): void {
    const selection = document.getSelection();
    if (!this.enabled() || selection === null || selection.rangeCount === 0 || selection.isCollapsed) {
      this.hide();
      return;
    }
    const range = selection.getRangeAt(0);
    const start = this.partOf(range.startContainer);
    const end = this.partOf(range.endContainer);
    if (start === null || end === null || start.root !== end.root) {
      const outside = start === null ? this.why(range.startContainer) : end === null ? this.why(range.endContainer) : null;
      const across = start !== null && end !== null
        ? { reason: 'These words are in two parts. Select words in one part, or press its Add a note.', root: start.root }
        : outside ?? (start !== null || end !== null ? this.why(range.commonAncestorContainer) : null);
      if (across === null || range.toString().trim() === '') {
        this.hide();
        return;
      }
      this.say(across.reason, range, across.root);
      return;
    }
    const words = selectedWords(start.root, range);
    if (words === null) {
      // In a part, but only on GC's words beside it (a heist's "Done when:").
      const beside = range.toString().trim() === '' ? null : this.why(range.startContainer) ?? this.why(range.endContainer);
      if (beside === null) this.hide();
      else this.say(beside.reason, range, start.root);
      return;
    }
    if (!words.ok) {
      this.say(words.reason, range, start.root);
      return;
    }
    this.target = { part: start.part, key: start.key, quote: words.quote, occurrence: words.occurrence };
    this.button.hidden = false;
    this.researchButton.hidden = this.research === undefined;
    this.reason.textContent = '';
    this.reason.hidden = true;
    this.root.hidden = false;
    this.place(range, start.root);
  }

  /** The bar says why these words take no note, and what to do instead. */
  private say(reason: string, range: Range, column: HTMLElement): void {
    this.target = null;
    this.button.hidden = true;
    this.researchButton.hidden = true;
    this.reason.textContent = reason;
    this.reason.hidden = false;
    this.root.hidden = false;
    this.place(range, column);
  }

  /** With a mouse, above the words and clear of every control, in the
   * column of the part they are in (`barSpot`); on a touch screen at the
   * bottom of the screen, or placed from the top of the part's column when
   * the words, a control or an area kept clear (a chapter's Back and Next)
   * are under it, and not at all when no spot is clear of the words
   * (`touchBarSpot`). */
  private place(range: Range, part: HTMLElement): void {
    const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
    if (rect === null) return;
    const controls = [...document.querySelectorAll<HTMLElement>(BAR_CONTROLS)]
      .filter((control) => !this.root.contains(control))
      .map((control) => control.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0);
    const column = part.getBoundingClientRect();
    if (window.matchMedia?.('(pointer: coarse)').matches === true) {
      const apply = (spot: Exclude<ReturnType<typeof touchBarSpot>, { edge: 'none' }>): void => {
        this.root.classList.toggle('plan-note-bar--top', spot.edge === 'top');
        if (spot.edge === 'top') {
          this.root.style.setProperty('--bar-top', `${spot.top}px`);
          this.root.style.setProperty('--bar-left', `${Math.max(0, column.left) + 12}px`);
          this.root.style.setProperty('--bar-right', `${Math.max(0, document.documentElement.clientWidth - column.right) + 12}px`);
        }
      };
      // The bar is narrower across the part's column at the top than across
      // the screen at the bottom, and with two buttons its text wraps to a
      // different height there. Choose with the taller of the two, so
      // whichever edge is picked the words stay clear.
      this.root.style.setProperty('--bar-left', `${Math.max(0, column.left) + 12}px`);
      this.root.style.setProperty('--bar-right', `${Math.max(0, document.documentElement.clientWidth - column.right) + 12}px`);
      this.root.classList.add('plan-note-bar--top');
      const topHeight = this.root.offsetHeight;
      this.root.classList.remove('plan-note-bar--top');
      const bottomHeight = this.root.offsetHeight;
      const taken = [...document.querySelectorAll<HTMLElement>(BAR_KEEP_CLEAR)]
        .filter((area) => !this.root.contains(area))
        .map((area) => area.getBoundingClientRect())
        .filter((box) => box.width > 0 && box.height > 0);
      const spot = touchBarSpot(rect, Math.max(topHeight, bottomHeight), window.innerHeight, column, controls, taken);
      // Never over the words: with no room, the block's own Add a note does it.
      if (spot.edge === 'none') {
        this.root.hidden = true;
        return;
      }
      apply(spot);
      return;
    }
    this.root.classList.remove('plan-note-bar--top');
    const left = Math.max(0, column.left);
    const area = { left, top: 0, width: Math.min(document.documentElement.clientWidth, column.right) - left, height: window.innerHeight };
    const spot = barSpot(rect, { width: this.root.offsetWidth, height: this.root.offsetHeight }, area, controls);
    this.root.style.left = `${spot.left + window.scrollX}px`;
    this.root.style.top = `${spot.top + window.scrollY}px`;
  }

  private hide(): void {
    this.target = null;
    this.root.hidden = true;
  }

  dispose(): void {
    document.removeEventListener('selectionchange', this.onChange);
    document.removeEventListener('scroll', this.onChange, { capture: true });
    if (this.frame !== null) cancelAnimationFrame(this.frame);
    this.root.remove();
  }
}
