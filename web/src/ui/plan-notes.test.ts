// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlanNote } from '../../../src/plans/notes.js';
import { renderMarkdown } from '../lib/markdown.js';
import { markNoteWords, NoteForm, NotesTray, SelectionBar, type NoteActions, type NoteTarget } from './plan-notes.js';

/**
 * The owner's notes drawn (#693 phase 4): the blue words, the form a note
 * is written in, the tray with Send notes to Margo and how she closed each
 * note, and the bar that offers Add a note for selected words.
 */

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

const note = (id: string, more: Partial<PlanNote> = {}): PlanNote => ({
  id, from: 'owner', finding: null, text: `Note ${id}.`, status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
  on: { part: 'section', key: 'what', quote: 'a few minutes', occurrence: 1, revision: 1 }, ...more,
});

function actions(): NoteActions & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    add: async (text, target) => { calls.push(`add ${text} ${JSON.stringify(target)}`); },
    change: async (id, text) => { calls.push(`change ${id} ${text}`); },
    withdraw: async (id) => { calls.push(`withdraw ${id}`); },
    send: async () => { calls.push('send'); },
    reopen: async (id) => { calls.push(`reopen ${id}`); },
  };
}

const settle = (): Promise<void> => new Promise((resolve) => { setTimeout(resolve, 0); });
const texts = (root: ParentNode, selector: string): string[] => [...root.querySelectorAll(selector)].map((node) => node.textContent ?? '');
const button = (root: ParentNode, label: string): HTMLButtonElement => {
  const found = [...root.querySelectorAll('button')].find((candidate) => candidate.textContent === label);
  if (found === undefined) throw new Error(`no button "${label}"`);
  return found;
};

describe('plan notes: the blue words', () => {
  it('marks the time a note names, across inline marks, overlapping notes too, and leaves gone words unmarked', () => {
    const root = renderMarkdown('Syncs in a **few minutes**, a few minutes at most.', document.createElement('div'));
    const firsts: string[] = [];
    const marked = markNoteWords(root, [
      { id: 'N1', quote: 'a few minutes', occurrence: 2 },
      { id: 'N2', quote: 'in a few', occurrence: 1 },
      { id: 'N3', quote: 'a few hours', occurrence: 1 },
    ], (mark, id, first) => { if (first) firsts.push(`${id}:${mark.textContent}`); });
    expect(marked).toBe(2);
    expect(root.textContent).toBe('Syncs in a few minutes, a few minutes at most.');
    expect(texts(root, '[data-note="N1"]').join('')).toBe('a few minutes');
    expect(texts(root, '[data-note="N2"]').join('')).toBe('in a few');
    expect(firsts).toEqual(['N1:a few minutes', 'N2:in a ']);
  });

  it('marks the last time the words show when the text has them fewer times now', () => {
    const root = renderMarkdown('One a few minutes.', document.createElement('div'));
    expect(markNoteWords(root, [{ id: 'N1', quote: 'a few minutes', occurrence: 3 }], () => {})).toBe(1);
    expect(texts(root, 'mark')).toEqual(['a few minutes']);
  });
});

describe('plan notes: the form', () => {
  it('adds the owner\'s words for the target, by button or Ctrl+Enter, and closes; Escape cancels', async () => {
    const target: NoteTarget = { part: 'section', key: 'what', quote: 'a few minutes', occurrence: 2 };
    const added: [string, NoteTarget][] = [];
    const closed: boolean[] = [];
    const form = new NoteForm({ target }, async (text, at) => { added.push([text, at]); }, (done) => { closed.push(done); });
    document.body.append(form.root);
    expect(form.root.querySelector('.plan-note-form__on')?.textContent).toBe('On What this is: a few minutes');
    const input = form.root.querySelector('textarea')!;
    button(form.root, 'Add to your notes').click();
    await settle();
    expect([added, closed, form.root.querySelector('[role="alert"]')?.textContent]).toEqual([[], [], 'Write what you want changed or asked first.']);
    input.value = '  Seconds, please.  ';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    await settle();
    expect([added, closed]).toEqual([[['Seconds, please.', target]], [true]]);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(closed).toEqual([true, false]);
  });

  it('keeps the owner\'s words and says why when the add is refused, and picks a part of a block', async () => {
    const closed: boolean[] = [];
    let refuse = true;
    const added: NoteTarget[] = [];
    const form = new NoteForm(
      { title: 'Requirements', choices: [{ part: 'requirement', key: 'R1', label: 'R1 Both phones' }, { part: 'requirement', key: 'R2', label: 'R2 Offline' }] },
      async (_text, at) => {
        if (refuse) throw new Error('Margo wrote a new version: add the note on it.');
        added.push(at);
      },
      (done) => { closed.push(done); },
    );
    document.body.append(form.root);
    expect(texts(form.root, 'option')).toEqual(['R1 Both phones', 'R2 Offline']);
    form.root.querySelector('select')!.value = 'requirement:R2';
    form.root.querySelector('textarea')!.value = 'Even on a plane?';
    button(form.root, 'Add to your notes').click();
    await settle();
    expect([closed, form.root.querySelector('textarea')!.value, form.root.querySelector('[role="alert"]')?.textContent]).toEqual([[], 'Even on a plane?', 'Margo wrote a new version: add the note on it.']);
    refuse = false;
    button(form.root, 'Add to your notes').click();
    await settle();
    expect([added, closed]).toEqual([[{ part: 'requirement', key: 'R2', quote: null, occurrence: null }], [true]]);
  });
});

describe('plan notes: the tray', () => {
  it('shows each note\'s state and Margo\'s closing, a reply as Replied, with Change and Take back in the tray, Reopen once closed, and one Send', async () => {
    const a = actions();
    const tray = new NotesTray(a, () => true, () => undefined);
    document.body.append(tray.root);
    tray.update([
      note('N1'),
      note('N2', { status: 'sent', on: { part: 'requirement', key: 'R2', quote: null, occurrence: null, revision: 1 } }),
      note('N3', { status: 'done', closing: { how: 'version', key: null, revision: 2, reply: 'Seconds now.', at: 't' } }),
      note('N4', { status: 'replied', closing: { how: 'reply', key: null, revision: 2, reply: 'Minutes is what phones can do.', at: 't' } }),
    ], true);
    expect([...tray.root.querySelectorAll('.plan-note')].map((item) => [
      item.querySelector('.pp-chip')?.textContent, item.querySelector('.plan-note__place')?.textContent,
      item.querySelector('.plan-note__closing')?.textContent ?? null, texts(item, 'button.plan-note__btn'),
    ])).toEqual([
      ['To send', 'What this is', null, ['Change', 'Take back']],
      ['With Margo', 'Requirement R2', null, []],
      ['Done', 'What this is', 'Changed in version 2: Seconds now.', ['Reopen']],
      ['Replied', 'What this is', 'Margo replied and changed nothing: Minutes is what phones can do.', ['Reopen']],
    ]);
    expect(texts(tray.root, '.plan-notes__send > *')).toEqual(['1 note to send', 'Send notes to Margo']);
    button(tray.root, 'Send notes to Margo').click();
    await settle();
    button(tray.root, 'Take back').click();
    await settle();
    button(tray.root, 'Reopen').click();
    await settle();
    expect(a.calls).toEqual(['send', 'withdraw N1', 'reopen N3']);
  });

  it('changes a note in place, keeping what the owner typed through a new read, and says why a write was refused', async () => {
    const a = actions();
    const failing: NoteActions = { ...a, change: async () => { throw new Error('Margo has it already: add a new note instead.'); } };
    const tray = new NotesTray(failing, () => true, () => undefined);
    document.body.append(tray.root);
    tray.update([note('N1')], true);
    button(tray.root, 'Change').click();
    const input = tray.root.querySelector('textarea')!;
    expect(document.activeElement).toBe(input);
    input.value = 'Seconds.';
    input.dispatchEvent(new Event('input'));
    tray.update([note('N1')], true);
    expect(tray.root.querySelector('textarea')!.value).toBe('Seconds.');
    button(tray.root, 'Save').click();
    await settle();
    expect(texts(tray.root, '[role="alert"]')).toEqual(['Margo has it already: add a new note instead.']);
  });

  it('on an archived plan keeps the notes to read, with no way to write', () => {
    const tray = new NotesTray(actions(), () => true, () => undefined);
    document.body.append(tray.root);
    tray.update([note('N1'), note('N2', { status: 'replied', closing: { how: 'reply', key: null, revision: 1, reply: 'No.', at: 't' } })], false);
    expect([texts(tray.root, 'button.plan-note__btn'), (tray.root.querySelector('.plan-notes__send') as HTMLElement).hidden]).toEqual([[], true]);
    tray.update([], false);
    expect(tray.root.hidden).toBe(true);
  });

  it('shows a note\'s words in the Blueprint from the tray, and says so when the latest version no longer has them', () => {
    const shown: string[] = [];
    let there = true;
    const tray = new NotesTray(actions(), (id) => { shown.push(id); return there; }, () => undefined);
    document.body.append(tray.root);
    tray.update([note('N1')], true);
    (tray.root.querySelector('.plan-note__words') as HTMLButtonElement).click();
    expect(shown).toEqual(['N1']);
    expect(tray.root.querySelector('[role="alert"]')).toBeNull();
    there = false;
    (tray.root.querySelector('.plan-note__words') as HTMLButtonElement).click();
    expect(tray.root.querySelector('[data-note="N1"] [role="alert"]')?.textContent).toBe('These words are not in the latest version any more.');
  });
  it('names the assumption or idea a note is on by its words in the latest version, or says it is gone', () => {
    const tray = new NotesTray(actions(), () => true, (part, key) => (part === 'idea' && key === 'recipes' ? 'Suggest a recipe.' : undefined));
    document.body.append(tray.root);
    const whole = { quote: null, occurrence: null, revision: 1 };
    tray.update([
      note('N1', { on: { part: 'idea', key: 'recipes', ...whole } }),
      note('N2', { on: { part: 'assumption', key: 'household', ...whole } }),
    ], true);
    expect([...tray.root.querySelectorAll('.plan-note__head')].map((head) => [...head.children].slice(1).map((child) => `${child.tagName}:${child.textContent}`))).toEqual([
      ['SPAN:Ideas for later', 'Q:Suggest a recipe.'],
      ['SPAN:What Margo assumed', 'SPAN:no longer in the latest version'],
    ]);
  });
});

describe('plan notes: the bar for selected words', () => {
  it('offers Add a note for words selected in one part, says why for words across lines, and hides outside the parts', () => {
    const part = renderMarkdown('Syncs in a few minutes.\n\nSecond line.', document.createElement('div'));
    part.dataset['notePart'] = 'section:what';
    const other = renderMarkdown('Two people.', document.createElement('div'));
    document.body.append(part, other);
    const opened: NoteTarget[] = [];
    const bar = new SelectionBar(
      (node) => {
        const root = (node instanceof Element ? node : node.parentElement)?.closest<HTMLElement>('[data-note-part]') ?? null;
        return root === null ? null : { root, part: 'section', key: 'what' };
      },
      (target) => { opened.push(target); },
      () => true,
    );
    const select = (from: Node, start: number, to: Node, end: number): void => {
      const range = document.createRange();
      range.setStart(from, start);
      range.setEnd(to, end);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);
      bar.read();
    };
    const first = part.querySelector('p')!.firstChild as Text;
    select(first, 9, first, 22);
    const add = bar.root.querySelector<HTMLButtonElement>('.plan-note-bar__add')!;
    expect([bar.root.hidden, add.hidden, add.textContent]).toEqual([false, false, 'Add a note on these words']);
    add.click();
    expect([opened, bar.root.hidden]).toEqual([[{ part: 'section', key: 'what', quote: 'a few minutes', occurrence: 1 }], true]);
    select(first, 9, part.querySelectorAll('p')[1]!.firstChild!, 6);
    expect([bar.root.hidden, bar.root.querySelector('.plan-note-bar__reason')?.textContent]).toEqual([false, 'Select words on one line, or use Add a note for the whole part.']);
    select(first, 9, other.querySelector('p')!.firstChild!, 3);
    expect(bar.root.hidden).toBe(true);
    bar.dispose();
    expect(document.querySelector('.plan-note-bar')).toBeNull();
  });

  it('puts itself above the words with a mouse, clear of the page\'s controls and of its own button, scrolled with the page', () => {
    const part = renderMarkdown('Syncs in a few minutes.', document.createElement('div'));
    part.dataset['notePart'] = 'section:what';
    const control = Object.assign(document.createElement('button'), { textContent: 'Add a note' });
    const hiddenControl = document.createElement('button');
    document.body.append(part, control, hiddenControl);
    const bar = new SelectionBar((node) => (node.parentElement?.closest<HTMLElement>('[data-note-part]') ? { root: part, part: 'section', key: 'what' } : null), () => {}, () => true);
    const box = (left: number, top: number, width: number, height: number): DOMRect => DOMRect.fromRect({ x: left, y: top, width, height });
    // Words 300px from the left and 400px down; a bar 200 by 40.
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(box(300, 400, 120, 20));
    // The part's column, from 250 to 900.
    vi.spyOn(part, 'getBoundingClientRect').mockReturnValue(box(250, 380, 650, 60));
    Object.defineProperties(bar.root, { offsetWidth: { value: 200 }, offsetHeight: { value: 40 } });
    vi.spyOn(bar.root.querySelector('.plan-note-bar__add')!, 'getBoundingClientRect').mockReturnValue(box(300, 352, 200, 40));
    // A control not shown has no size, wherever it would be.
    vi.spyOn(hiddenControl, 'getBoundingClientRect').mockReturnValue(box(350, 360, 0, 0));
    const controlAt = vi.spyOn(control, 'getBoundingClientRect').mockReturnValue(box(600, 0, 50, 30));
    vi.spyOn(window, 'scrollY', 'get').mockReturnValue(1000);
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(1000);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(800);
    const select = (): void => {
      const text = part.querySelector('p')!.firstChild as Text;
      const range = document.createRange();
      range.setStart(text, 9);
      range.setEnd(text, 22);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      bar.read();
    };
    select();
    expect([bar.root.style.left, bar.root.style.top]).toEqual(['300px', '1352px']);
    // A control above the words, where the bar would start and end: below them.
    controlAt.mockReturnValue(box(200, 340, 400, 36));
    select();
    expect([bar.root.style.left, bar.root.style.top]).toEqual(['300px', '1428px']);
    // Words near the column's end: it ends 8px inside the column, not the window.
    vi.mocked(Range.prototype.getBoundingClientRect).mockReturnValue(box(800, 400, 60, 20));
    controlAt.mockReturnValue(box(600, 0, 50, 30));
    select();
    expect([bar.root.style.left, bar.root.style.top]).toEqual(['692px', '1352px']);
    bar.dispose();
    vi.restoreAllMocks();
  });

  it('reads the selection again when the page or a pane in it scrolls, so it stays with the words, and stops once it is let go', async () => {
    const pane = document.createElement('div');
    document.body.append(pane);
    const bar = new SelectionBar(() => null, () => {}, () => true);
    const read = vi.spyOn(bar, 'read');
    pane.dispatchEvent(new Event('scroll'));
    await new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); });
    expect(read).toHaveBeenCalledTimes(1);
    bar.dispose();
    pane.dispatchEvent(new Event('scroll'));
    await new Promise<void>((resolve) => { requestAnimationFrame(() => resolve()); });
    expect(read).toHaveBeenCalledTimes(1);
  });
});
