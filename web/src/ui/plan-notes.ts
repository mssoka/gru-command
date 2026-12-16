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
import { PLANNER_NAME } from '../lib/plan-deck.js';
import {
  barSpot,
  closingWords,
  NOTE_STATUS_CHIPS,
  notePlace,
  PLAN_NOTE_TEXT_MAX_CHARS,
  quoteStarts,
  selectedWords,
  shownWalk,
  traySummary,
  type NoteTone,
  type PlanNoteJson,
  type PlanNotePart,
} from '../lib/plan-notes.js';
import { el } from './dom.js';

/** Where a new note goes, before the owner writes it. */
export interface NoteTarget {
  readonly part: PlanNotePart;
  readonly key: string;
  /** The selected words, or null for the part as a whole. */
  readonly quote: string | null;
  readonly occurrence: number | null;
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

function failure(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.trim() === '' ? 'That did not go through. Try again.' : text;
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

let formIds = 0;

/**
 * Writing one note: where it goes (the selected words, the part, or a
 * choice between a block's parts), the owner's words, Add to your notes and
 * Cancel. Ctrl or Cmd with Enter adds it; Escape cancels. What the owner
 * typed stays when the add is refused.
 */
export class NoteForm {
  readonly root: HTMLFormElement;
  private readonly input: HTMLTextAreaElement;
  private readonly error: HTMLElement;
  private readonly addButton: HTMLButtonElement;
  private readonly picker: HTMLSelectElement | null;
  private busy = false;

  constructor(
    private readonly where: { readonly target: NoteTarget } | { readonly choices: readonly NoteChoice[]; readonly title: string },
    private readonly add: (text: string, target: NoteTarget) => Promise<void>,
    private readonly close: (added: boolean) => void,
  ) {
    formIds += 1;
    const id = `plan-note-form-${formIds}`;
    this.root = el('form', 'plan-note-form');
    this.root.setAttribute('aria-label', 'Your note');
    // Placed inside a part (a heist), its words are never the part's.
    this.root.dataset['noteSkip'] = '';
    this.root.noValidate = true;
    const on = el('p', 'plan-note-form__on');
    if ('target' in where) {
      on.append('On ', el('b', '', notePlace(where.target.part, where.target.key)));
      if (where.target.quote === null) on.append(', the whole part');
      else on.append(': ', el('mark', 'plan-note__mark plan-note__mark--still', where.target.quote));
      this.picker = null;
    } else {
      on.append('On ', el('b', '', where.title));
      this.picker = el('select', 'plan-note-form__pick');
      this.picker.id = `${id}-pick`;
      for (const choice of where.choices) {
        const option = el('option', '', choice.label);
        option.value = `${choice.part}:${choice.key}`;
        this.picker.append(option);
      }
    }
    this.root.append(on);
    if (this.picker !== null) {
      const label = el('label', 'plan-note-form__label', 'Which one');
      label.htmlFor = this.picker.id;
      this.root.append(label, this.picker);
    }
    const label = el('label', 'plan-note-form__label', `Your note for ${PLANNER_NAME}`);
    this.input = el('textarea', 'plan-note-form__input');
    this.input.id = `${id}-text`;
    label.htmlFor = this.input.id;
    this.input.rows = 3;
    this.input.maxLength = PLAN_NOTE_TEXT_MAX_CHARS;
    this.input.placeholder = 'What should change, or what do you want to ask?';
    this.error = el('p', 'plan-note-form__error');
    this.error.setAttribute('role', 'alert');
    this.error.hidden = true;
    const actions = el('div', 'plan-note-form__acts');
    this.addButton = el('button', 'pp-btn plan-note-form__add', 'Add to your notes');
    this.addButton.type = 'submit';
    const cancel = el('button', 'pp-btn pp-btn--secondary plan-note-form__cancel', 'Cancel');
    cancel.type = 'button';
    cancel.addEventListener('click', () => { this.close(false); });
    actions.append(this.addButton, cancel);
    this.root.append(label, this.input, this.error, actions);
    this.root.addEventListener('submit', (event) => {
      event.preventDefault();
      void this.submit();
    });
    this.root.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        this.close(false);
      } else if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void this.submit();
      }
    });
  }

  focus(): void {
    this.input.focus({ preventScroll: false });
  }

  private target(): NoteTarget {
    if ('target' in this.where) return this.where.target;
    const [part, key] = (this.picker?.value ?? '').split(':') as [PlanNotePart, string];
    return { part, key, quote: null, occurrence: null };
  }

  private async submit(): Promise<void> {
    if (this.busy) return;
    const text = this.input.value.trim();
    if (text === '') {
      this.show('Write what you want changed or asked first.');
      this.input.focus();
      return;
    }
    this.busy = true;
    this.addButton.disabled = true;
    this.show(null);
    try {
      await this.add(text, this.target());
      this.close(true);
    } catch (error) {
      this.show(failure(error));
      this.input.focus();
    } finally {
      this.busy = false;
      this.addButton.disabled = false;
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
  private readonly list: HTMLUListElement;
  private readonly footer: HTMLElement;
  private readonly status: HTMLElement;
  private notes: readonly PlanNoteJson[] = [];
  private writable = false;
  private editing: { readonly id: string; text: string } | null = null;
  private busy = new Set<string>();
  private errors = new Map<string, string>();

  /** `showWords` brings a note's words into view in the text, and says
   * false when the latest version no longer has them. `itemWords` gives
   * an assumption's or an idea's words, or a heist's title, in the latest
   * version (undefined once it is gone), so a note on one of them says
   * which. */
  constructor(
    private readonly actions: NoteActions,
    private readonly showWords: (id: string) => boolean,
    private readonly itemWords: (part: NoteItemPart, key: string) => string | undefined,
  ) {
    this.root = el('section', 'plan-notes');
    this.root.setAttribute('aria-labelledby', 'plan-notes-title');
    const title = el('h3', 'plan-notes__title', 'Your notes');
    title.id = 'plan-notes-title';
    this.status = el('p', 'plan-notes__status');
    this.status.setAttribute('role', 'status');
    this.list = el('ul', 'plan-notes__list');
    this.footer = el('div', 'plan-notes__send');
    this.root.append(title, this.status, this.list, this.footer);
  }

  /** The notes as the plan reads now; `writable` is false on an archived
   * plan, which keeps its notes to read. */
  update(notes: readonly PlanNoteJson[], writable: boolean): void {
    this.notes = notes;
    this.writable = writable;
    if (this.editing !== null && !notes.some((note) => note.id === this.editing?.id && note.status === 'draft')) this.editing = null;
    this.draw();
  }

  /** Bring a note into view and give it focus. */
  /** Bring the first note to send into view and give it focus; false when
   * the tray holds none. */
  focusToSend(): boolean {
    const first = this.notes.find((note) => note.status === 'draft');
    if (first === undefined) return false;
    this.focusNote(first.id);
    return true;
  }

  focusNote(id: string): void {
    const item = this.list.querySelector<HTMLElement>(`[data-note="${CSS.escape(id)}"]`);
    item?.scrollIntoView({ block: 'nearest' });
    item?.focus();
  }

  private draw(): void {
    const focused = this.root.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset['focus'] ?? null : null;
    const tray = this.notes.filter((note) => note.status === 'draft');
    this.root.hidden = this.notes.length === 0 && !this.writable;
    this.status.textContent = this.notes.length === 0
      ? `Select words in the Blueprint, or press Add a note on a part, to tell ${PLANNER_NAME} what to change.`
      : tray.length > 0 ? `${traySummary(tray.length)}. ${PLANNER_NAME} sees them once you send them.` : '';
    this.status.hidden = this.status.textContent === '';
    this.list.replaceChildren(...this.notes.map((note) => this.item(note)));
    this.footer.replaceChildren();
    this.footer.hidden = tray.length === 0 || !this.writable;
    if (!this.footer.hidden) {
      const count = el('span', 'pp-chip pp-chip--rev plan-notes__count', traySummary(tray.length));
      const send = el('button', 'pp-btn plan-notes__sendbtn', this.busy.has('send') ? 'Sending…' : `Send notes to ${PLANNER_NAME}`);
      send.type = 'button';
      send.dataset['focus'] = 'send';
      send.disabled = this.busy.size > 0;
      send.addEventListener('click', () => { void this.run('send', () => this.actions.send()); });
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
    const chip = NOTE_STATUS_CHIPS[note.status];
    const head = el('div', 'plan-note__head');
    head.append(el('span', CHIP_CLASS[chip.tone], chip.label), el('span', 'plan-note__place', notePlace(note.on.part, note.on.key)));
    // One of several: its words, or a heist's title, say which.
    const one = isNoteItemPart(note.on.part) ? this.itemWords(note.on.part, note.on.key) ?? null : undefined;
    if (one !== undefined) head.append(one === null ? el('span', 'plan-note__whole', 'no longer in the latest version') : el('q', 'plan-note__item', one));
    if (note.on.quote !== null && note.status !== 'draft' && note.status !== 'sent') {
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
    if (this.editing?.id === note.id) {
      item.append(this.editor(note));
    } else {
      item.append(el('p', 'plan-note__text', note.text));
    }
    const words = closingWords(note);
    if (words !== null && note.closing !== null) {
      const line = el('p', 'plan-note__closing');
      line.append(el('b', '', `${words}: `), el('q', '', note.closing.reply));
      item.append(line);
    }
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

  private acts(note: PlanNoteJson): HTMLElement | null {
    if (!this.writable || this.editing?.id === note.id) return null;
    const acts = el('div', 'plan-note__acts');
    const button = (label: string, focus: string, run: () => void): void => {
      const b = el('button', 'pp-btn pp-btn--secondary plan-note__btn', label);
      b.type = 'button';
      b.dataset['focus'] = `${focus}:${note.id}`;
      b.disabled = this.busy.size > 0;
      b.addEventListener('click', run);
      acts.append(b);
    };
    if (note.status === 'draft') {
      button('Change', 'change', () => {
        this.editing = { id: note.id, text: note.text };
        this.errors.delete(note.id);
        this.draw();
        this.list.querySelector<HTMLTextAreaElement>(`[data-note="${CSS.escape(note.id)}"] textarea`)?.focus();
      });
      button('Take back', 'withdraw', () => { void this.run(note.id, () => this.actions.withdraw(note.id)); });
    } else if (note.status === 'done' || note.status === 'replied') {
      button('Reopen', 'reopen', () => { void this.run(note.id, () => this.actions.reopen(note.id)); });
    } else {
      return null;
    }
    return acts;
  }

  private editor(note: PlanNoteJson): HTMLElement {
    const box = el('div', 'plan-note__edit');
    const input = el('textarea', 'plan-note-form__input');
    input.rows = 3;
    input.maxLength = PLAN_NOTE_TEXT_MAX_CHARS;
    input.value = this.editing?.text ?? note.text;
    input.setAttribute('aria-label', `Your note for ${PLANNER_NAME}`);
    input.dataset['focus'] = `edit:${note.id}`;
    input.addEventListener('input', () => { if (this.editing !== null) this.editing.text = input.value; });
    const acts = el('div', 'plan-note__acts');
    const save = el('button', 'pp-btn plan-note__btn', 'Save');
    save.type = 'button';
    save.dataset['focus'] = `save:${note.id}`;
    save.disabled = this.busy.size > 0;
    const cancel = el('button', 'pp-btn pp-btn--secondary plan-note__btn', 'Cancel');
    cancel.type = 'button';
    const done = (): void => {
      this.editing = null;
      this.errors.delete(note.id);
      this.draw();
      this.focusNote(note.id);
    };
    save.addEventListener('click', () => {
      const text = input.value.trim();
      if (text === '') {
        this.errors.set(note.id, 'Write the note, or Take back to remove it.');
        this.draw();
        return;
      }
      void this.run(note.id, async () => {
        await this.actions.change(note.id, text);
        this.editing = null;
      });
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
    box.append(input, acts);
    return box;
  }

  private errorLine(message: string): HTMLElement {
    const line = el('p', 'plan-notes__error', message);
    line.setAttribute('role', 'alert');
    return line;
  }

  private async run(key: string, write: () => Promise<void>): Promise<void> {
    if (this.busy.size > 0) return;
    this.busy.add(key);
    this.errors.delete(key);
    this.draw();
    try {
      await write();
    } catch (error) {
      this.errors.set(key, failure(error));
    } finally {
      this.busy.delete(key);
      this.draw();
    }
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

/**
 * Offers Add a note while the owner has words selected in one part of the
 * Blueprint (`partOf` says which, or null outside every part). With a
 * mouse it sits under the words; on a touch screen it sits at the bottom
 * of the screen, clear of the system's own selection menu. Its button
 * keeps the selection on a mouse press, and it remembers the words, since
 * a tap may clear the selection before the click lands.
 */
/** What the bar never covers: anything the owner can press or type in. */
const BAR_CONTROLS = 'button, a[href], input, select, textarea, summary, [role="button"], [tabindex]:not([tabindex="-1"])';

export class SelectionBar {
  readonly root: HTMLElement;
  private readonly button: HTMLButtonElement;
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
  ) {
    this.root = el('div', 'plan-note-bar');
    this.root.hidden = true;
    this.button = el('button', 'pp-btn plan-note-bar__add', 'Add a note on these words');
    this.button.type = 'button';
    this.reason = el('span', 'plan-note-bar__reason');
    this.reason.setAttribute('aria-live', 'polite');
    this.root.append(this.button, this.reason);
    this.button.addEventListener('pointerdown', (event) => { event.preventDefault(); });
    this.button.addEventListener('click', () => {
      const target = this.target;
      if (target === null) return;
      this.hide();
      document.getSelection()?.removeAllRanges();
      this.open(target);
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
      this.hide();
      return;
    }
    const words = selectedWords(start.root, range);
    if (words === null) {
      this.hide();
      return;
    }
    this.target = words.ok ? { part: start.part, key: start.key, quote: words.quote, occurrence: words.occurrence } : null;
    this.button.hidden = !words.ok;
    this.reason.textContent = words.ok ? '' : words.reason;
    this.reason.hidden = words.ok;
    this.root.hidden = false;
    this.place(range, start.root);
  }

  /** With a mouse, above the words and clear of every control, in the
   * column of the part they are in (`barSpot`); on a touch screen the
   * stylesheet keeps it at the bottom of the screen instead, clear of the
   * system's own menu. */
  private place(range: Range, part: HTMLElement): void {
    const rect = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
    if (rect === null) return;
    const controls = [...document.querySelectorAll<HTMLElement>(BAR_CONTROLS)]
      .filter((control) => !this.root.contains(control))
      .map((control) => control.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0);
    const column = part.getBoundingClientRect();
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
