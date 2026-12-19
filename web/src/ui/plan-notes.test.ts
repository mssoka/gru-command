// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlanNote } from '../../../src/plans/notes.js';
import { renderMarkdown } from '../lib/markdown.js';
import { markNoteWords, NoteForm, NotesTray, SelectionBar, type ClosedBy, type NoteActions, type NoteTarget } from './plan-notes.js';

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
  id, from: 'owner', finding: null, research: null, text: `Note ${id}.`, status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
  on: { part: 'section', key: 'what', quote: 'a few minutes', occurrence: 1, revision: 1 }, ...more,
});

/** A tray whose notes no card, assumption or idea closed. */
const NO_CLOSED_BY: ClosedBy = {
  cardQuestion: () => { throw new Error('no note here was closed with a card'); },
  show: () => { throw new Error('no note here was closed with a card, an assumption or an idea'); },
};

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
    const added: [string, NoteTarget, number][] = [];
    const closed: string[] = [];
    const form = new NoteForm({ target, place: 'What this is' }, 3, async (text, at, revision) => { added.push([text, at, revision]); }, (end) => { closed.push(end); });
    document.body.append(form.root);
    expect(form.root.querySelector('.plan-note-form__on')?.textContent).toBe('On What this is: a few minutes');
    const input = form.root.querySelector('textarea')!;
    button(form.root, 'Add to your notes').click();
    await settle();
    expect([added, closed, form.root.querySelector('[role="alert"]')?.textContent]).toEqual([[], [], 'Write what you want changed or asked first.']);
    input.value = '  Seconds, please.  ';
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true }));
    await settle();
    expect([added, closed]).toEqual([[['Seconds, please.', target, 3]], ['added']]);
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(closed).toEqual(['added', 'cancelled']);
  });

  it('keeps the owner\'s words and says why when the add is refused, and picks a part of a block, none chosen for the owner', async () => {
    const closed: string[] = [];
    let refuse = true;
    const added: NoteTarget[] = [];
    const form = new NoteForm(
      { title: 'Requirements', choices: [{ part: 'requirement', key: 'R1', label: 'R1 Both phones' }, { part: 'requirement', key: 'R2', label: 'R2 Offline' }] },
      1,
      async (_text, at) => {
        if (refuse) throw new Error('Margo wrote a new version: add the note on it.');
        added.push(at);
      },
      (end) => { closed.push(end); },
    );
    document.body.append(form.root);
    // The focus starts on Which one?, with none chosen.
    form.focus();
    const pick = form.root.querySelector('select')!;
    expect([texts(form.root, 'option'), pick.value, document.activeElement === pick, form.root.querySelector(`label[for="${pick.id}"]`)?.textContent]).toEqual([['Choose one', 'R1 Both phones', 'R2 Offline'], '', true, 'Which one?']);
    form.root.querySelector('textarea')!.value = 'Even on a plane?';
    button(form.root, 'Add to your notes').click();
    await settle();
    expect([added, form.root.querySelector('[role="alert"]')?.textContent, document.activeElement === pick]).toEqual([[], 'Choose which one your note is on first.', true]);
    pick.value = 'requirement:R2';
    button(form.root, 'Add to your notes').click();
    await settle();
    expect([closed, form.root.querySelector('textarea')!.value, form.root.querySelector('[role="alert"]')?.textContent]).toEqual([[], 'Even on a plane?', 'Margo wrote a new version: add the note on it.']);
    refuse = false;
    button(form.root, 'Add to your notes').click();
    await settle();
    expect([added, closed]).toEqual([[{ part: 'requirement', key: 'R2', quote: null, occurrence: null }], ['added']]);
  });

  it('starts on the words when there is no choice to make: one choice is made', () => {
    const form = new NoteForm({ title: 'Ideas for later', choices: [{ part: 'idea', key: 'recipes', label: 'Recipes' }] }, 1, async () => {}, () => {});
    document.body.append(form.root);
    form.focus();
    expect([form.root.querySelector('select')!.value, document.activeElement === form.root.querySelector('textarea')]).toEqual(['idea:recipes', true]);
  });

  it('moves to a new version with the words and the focus kept, says what that changed, and adds on it; with no part left it adds nothing', async () => {
    const added: [NoteTarget, number][] = [];
    const target: NoteTarget = { part: 'requirement', key: 'R2', quote: 'double', occurrence: 1 };
    const form = new NoteForm({ target, place: 'Requirement R2' }, 2, async (_text, at, revision) => { added.push([at, revision]); }, () => {});
    document.body.append(form.root);
    const input = form.root.querySelector('textarea')!;
    input.value = 'No doubles at all.';
    input.focus();
    form.moveTo(3, { target: { ...target, quote: null, occurrence: null }, place: 'Requirement R2' }, 'Margo wrote version 3 while you were writing. The words you selected are no longer in Requirement R2, so your note now goes on the whole of it.');
    expect([form.revision, form.text, document.activeElement === input, form.root.querySelector('[role="status"]')?.textContent, form.root.querySelector('.plan-note-form__on')?.textContent]).toEqual([
      3, 'No doubles at all.', true,
      'Margo wrote version 3 while you were writing. The words you selected are no longer in Requirement R2, so your note now goes on the whole of it.',
      'On Requirement R2, the whole part',
    ]);
    button(form.root, 'Add to your notes').click();
    await settle();
    expect(added).toEqual([[{ part: 'requirement', key: 'R2', quote: null, occurrence: null }, 3]]);
    // Nothing left under the title to take it: Add holds, the words stay.
    form.moveTo(4, { title: 'Requirements', choices: [] }, 'Margo wrote version 4 while you were writing. Nothing under Requirements can take your note now. Copy your words if you want them, then Cancel.');
    button(form.root, 'Add to your notes').click();
    await settle();
    expect([added.length, button(form.root, 'Add to your notes').getAttribute('aria-disabled'), form.text]).toEqual([1, 'true', 'No doubles at all.']);
  });

  it('shows a note over the limit as over and refuses it, never cutting what was typed or pasted', async () => {
    const added: string[] = [];
    const form = new NoteForm({ target: { part: 'section', key: 'what', quote: null, occurrence: null }, place: 'What this is' }, 1, async (text) => { added.push(text); }, () => {});
    document.body.append(form.root);
    const input = form.root.querySelector('textarea')!;
    input.value = 'x'.repeat(1116);
    input.dispatchEvent(new Event('input'));
    const over = form.root.querySelector<HTMLElement>('.plan-note-form__over')!;
    expect([input.maxLength, input.value.length, over.hidden, over.textContent, input.getAttribute('aria-invalid')]).toEqual([
      -1, 1116, false, 'Your note is 1,116 characters; a note holds 1,000. Shorten it to add it.', 'true',
    ]);
    button(form.root, 'Add to your notes').click();
    await settle();
    // Said once, under the words, and read with them as the focus goes back.
    const said = [...form.root.querySelectorAll<HTMLElement>('p')].filter((line) => !line.hidden && line.textContent === over.textContent);
    expect([added, said, document.activeElement, input.getAttribute('aria-describedby'), input.value.length]).toEqual([[], [over], input, over.id, 1116]);
    input.value = 'x'.repeat(1000);
    input.dispatchEvent(new Event('input'));
    button(form.root, 'Add to your notes').click();
    await settle();
    expect([over.hidden, added.map((text) => text.length)]).toEqual([true, [1000]]);
  });

  it('keeps the focus on Add to your notes while it adds: the button is held, not disabled, and a second press adds nothing', async () => {
    let finish: () => void = () => {};
    const added: string[] = [];
    const form = new NoteForm({ target: { part: 'section', key: 'what', quote: null, occurrence: null }, place: 'What this is' }, 1, (text) => new Promise<void>((resolve) => { added.push(text); finish = resolve; }), () => {});
    document.body.append(form.root);
    form.root.querySelector('textarea')!.value = 'Seconds.';
    const add = button(form.root, 'Add to your notes');
    add.focus();
    add.click();
    add.click();
    await settle();
    expect([add.disabled, add.getAttribute('aria-disabled'), added]).toEqual([false, 'true', ['Seconds.']]);
    finish();
    await settle();
    expect(add.getAttribute('aria-disabled')).toBeNull();
  });
});

describe('plan notes: the tray', () => {
  it('shows each note\'s state and Margo\'s closing, a reply as Replied, with Change and Take back in the tray, Reopen once closed, and one Send', async () => {
    const a = actions();
    const tray = new NotesTray(a, () => true, () => undefined, NO_CLOSED_BY);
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
      ['With Margo', 'Requirement R2', null, ['Take back']],
      ['Done', 'What this is', 'Changed in version 2: Seconds now.', ['Reopen']],
      ['Replied', 'What this is', 'Margo replied and changed nothing: Minutes is what phones can do.', ['Reopen']],
    ]);
    expect([tray.root.querySelector('.plan-notes__status')?.textContent, texts(tray.root, '.plan-notes__send > *')]).toEqual(['1 note to send. Margo sees it once you send it.', ['1 note to send', 'Send your note to Margo']]);
    button(tray.root, 'Send your note to Margo').click();
    await settle();
    button(tray.root, 'Take back').click();
    await settle();
    button(tray.root, 'Reopen').click();
    await settle();
    // A note with her comes back too: her turn is GC's to check.
    tray.root.querySelector<HTMLButtonElement>('[data-note="N2"] button.plan-note__btn')!.click();
    await settle();
    expect(a.calls).toEqual(['send', 'withdraw N1', 'reopen N3', 'withdraw N2']);
    expect(tray.root.querySelector('[data-note="N2"] button.plan-note__btn')?.getAttribute('aria-label')).toBe('Take back your note from Margo');
  });

  it('holds its buttons while a write runs, never disabling the one with the focus, and then puts the focus on the note, or on its title when the note went', async () => {
    let finish: () => void = () => {};
    let shown: PlanNote[] = [note('N1'), note('N2'), note('N3', { status: 'done', closing: { how: 'reply', key: null, revision: 1, reply: 'No.', at: 't' } })];
    const calls: string[] = [];
    const write = (call: string, after: () => PlanNote[]) => new Promise<void>((resolve) => {
      calls.push(call);
      finish = () => { shown = after(); tray.update(shown, true); resolve(); };
    });
    const tray: NotesTray = new NotesTray({
      add: async () => {},
      change: (id, text) => write(`change ${id}`, () => shown.map((one) => (one.id === id ? { ...one, text } : one))),
      withdraw: (id) => write(`withdraw ${id}`, () => shown.filter((one) => one.id !== id)),
      send: () => write('send', () => shown.map((one) => (one.status === 'draft' ? { ...one, status: 'sent' } : one))),
      reopen: (id) => write(`reopen ${id}`, () => shown.map((one) => (one.id === id ? { ...one, status: 'draft', closing: null } : one))),
    }, () => true, () => undefined, NO_CLOSED_BY);
    document.body.append(tray.root);
    tray.update(shown, true);
    const pressed = (label: string, id: string): HTMLButtonElement => [...tray.root.querySelectorAll<HTMLButtonElement>(`[data-note="${id}"] button`)].find((one) => one.textContent === label)!;
    const focused = (): string | null => (document.activeElement as HTMLElement | null)?.dataset['focus'] ?? null;
    // Take back: while it runs every button is held, the pressed one keeps the
    // focus, and a second press does nothing; then the focus goes to the next note.
    pressed('Take back', 'N1').focus();
    pressed('Take back', 'N1').click();
    pressed('Take back', 'N1').click();
    pressed('Change', 'N2').click();
    expect([focused(), [...tray.root.querySelectorAll('button')].filter((one) => one.disabled).length, pressed('Reopen', 'N3').getAttribute('aria-disabled'), calls]).toEqual(['withdraw:N1', 0, 'true', ['withdraw N1']]);
    finish();
    await settle();
    expect(focused()).toBe('note:N2');
    // Save: the note it changed.
    pressed('Change', 'N2').click();
    tray.root.querySelector('textarea')!.value = 'Seconds.';
    button(tray.root, 'Save').click();
    finish();
    await settle();
    expect(focused()).toBe('note:N2');
    // Reopen: the note it reopened.
    pressed('Reopen', 'N3').click();
    finish();
    await settle();
    expect(focused()).toBe('note:N3');
    // Send: pressed twice, it sends once; no one note to land on, so the tray's title.
    button(tray.root, 'Send notes to Margo').click();
    tray.root.querySelector<HTMLButtonElement>('.plan-notes__sendbtn')!.click();
    finish();
    await settle();
    expect([document.activeElement?.id, calls]).toEqual(['plan-notes-title', ['withdraw N1', 'change N2', 'reopen N3', 'send']]);
  });

  it('leads a note from the Challenge with the reader who found it, and gives it Take back but no Change: its words are the reader\'s', () => {
    const tray = new NotesTray(actions(), () => true, () => undefined, NO_CLOSED_BY);
    document.body.append(tray.root);
    tray.update([
      note('N1', { from: 'challenge', finding: { run: 'H1', id: 'F2', reader: 'newcomer' }, text: 'Nothing says what to add first.' }),
      note('N2'),
    ], true);
    const first = tray.root.querySelector('[data-note="N1"]')!;
    expect([first.querySelector('.plan-note__text')?.textContent, texts(first, 'button.plan-note__btn')]).toEqual([
      'Someone new found: Nothing says what to add first.', ['Take back'],
    ]);
    expect(texts(tray.root.querySelector('[data-note="N2"]')!, 'button.plan-note__btn')).toEqual(['Change', 'Take back']);
  });

  it('says the words that are true: one note is "it", an archived plan\'s unsent note is Not sent, and notes it cannot read are counted', () => {
    const tray = new NotesTray(actions(), () => true, () => undefined, NO_CLOSED_BY);
    document.body.append(tray.root);
    tray.update([note('N1'), note('N2')], true, 1);
    expect([tray.root.querySelector('.plan-notes__status')?.textContent, tray.root.querySelector('.plan-notes__unreadable')?.textContent]).toEqual([
      '2 notes to send. Margo sees them once you send them.', 'One note can\'t be read by this version of Gru Command.',
    ]);
    tray.update([note('N1')], false, 2);
    expect([tray.root.querySelector('.pp-chip')?.textContent, tray.root.querySelector('.plan-notes__status')?.textContent, tray.root.querySelector('.plan-notes__unreadable')?.textContent]).toEqual([
      'Not sent', '1 note was not sent before the plan was archived.', '2 notes can\'t be read by this version of Gru Command.',
    ]);
    tray.update([], false, 1);
    expect([tray.root.hidden, (tray.root.querySelector('.plan-notes__unreadable') as HTMLElement).hidden]).toEqual([false, false]);
    tray.update([note('N1')], true, 0);
    expect((tray.root.querySelector('.plan-notes__unreadable') as HTMLElement).hidden).toBe(true);
  });

  it('changes a note in place, keeping what the owner typed through a new read, and says why a write was refused', async () => {
    const a = actions();
    const failing: NoteActions = { ...a, change: async () => { throw new Error('Margo has it already: add a new note instead.'); } };
    const tray = new NotesTray(failing, () => true, () => undefined, NO_CLOSED_BY);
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
    const tray = new NotesTray(actions(), () => true, () => undefined, NO_CLOSED_BY);
    document.body.append(tray.root);
    tray.update([note('N1'), note('N2', { status: 'replied', closing: { how: 'reply', key: null, revision: 1, reply: 'No.', at: 't' } })], false);
    expect([texts(tray.root, 'button.plan-note__btn'), (tray.root.querySelector('.plan-notes__send') as HTMLElement).hidden]).toEqual([[], true]);
    tray.update([], false);
    expect(tray.root.hidden).toBe(true);
  });

  it('shows a note\'s words in the Blueprint from the tray, and says so when the latest version no longer has them', () => {
    const shown: string[] = [];
    let there = true;
    const tray = new NotesTray(actions(), (id) => { shown.push(id); return there; }, () => undefined, NO_CLOSED_BY);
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
    const tray = new NotesTray(actions(), () => true, (part, key) => (part === 'idea' && key === 'recipes' ? 'Suggest a recipe.' : undefined), NO_CLOSED_BY);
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
  it('names what Margo closed a note with, a card by its question and an assumption or an idea by its words, and leads to it; says when it is gone; no card link on an archived plan', () => {
    const shown: string[] = [];
    const closedBy: ClosedBy = {
      cardQuestion: (key) => (key === 'kids' ? 'Do the kids add things?' : undefined),
      show: (how, key) => { shown.push(`${how} ${key}`); },
    };
    const tray = new NotesTray(actions(), () => true, (part, key) => ({ 'assumption two-stores': 'Now and then a second store.', 'idea recipes': 'Recipes, once the list works.' } as Record<string, string>)[`${part} ${key}`], closedBy);
    document.body.append(tray.root);
    const closed = (id: string, how: 'version' | 'card' | 'assumption' | 'idea' | 'reply', key: string | null): PlanNote =>
      note(id, { status: how === 'reply' ? 'replied' : 'done', closing: { how, key, revision: 2, reply: 'Seen to.', at: 't' } });
    const notes = [
      closed('N1', 'card', 'kids'), closed('N2', 'assumption', 'two-stores'), closed('N3', 'idea', 'recipes'),
      closed('N4', 'card', 'gone'), closed('N5', 'assumption', 'old'), closed('N6', 'idea', 'old'), closed('N7', 'version', null), closed('N8', 'reply', null),
    ];
    tray.update(notes, true);
    const lines = () => [...tray.root.querySelectorAll('.plan-note')].map((item) => item.querySelector('.plan-note__by')?.textContent ?? null);
    expect(lines()).toEqual([
      'The card: Do the kids add things?', 'The assumption: Now and then a second store.', 'The idea: Recipes, once the list works.',
      'The card was taken back.', 'The assumption is no longer in the latest version.', 'The idea is no longer in the latest version.', null, null,
    ]);
    const links = [...tray.root.querySelectorAll<HTMLButtonElement>('.plan-note__by-link')];
    expect(links.map((link) => [link.type, link.getAttribute('aria-label')])).toEqual([
      ['button', 'Open the card “Do the kids add things?”'],
      ['button', 'Show the assumption “Now and then a second store.” in the Blueprint'],
      ['button', 'Show the idea “Recipes, once the list works.” in the Blueprint'],
    ]);
    for (const link of links) link.click();
    expect(shown).toEqual(['card kids', 'assumption two-stores', 'idea recipes']);
    // Archived, the deck does not open: the card's question is only named.
    tray.update(notes, false);
    expect([lines()[0], [...tray.root.querySelectorAll('.plan-note__by-link')].map((link) => link.textContent)]).toEqual([
      'The card: Do the kids add things?', ['Now and then a second store.', 'Recipes, once the list works.'],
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
      () => null,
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

  it('offers Research this beside Add a note for selected words, and gives it the same words', () => {
    const part = renderMarkdown('Syncs in a few minutes.', document.createElement('div'));
    part.dataset['notePart'] = 'section:what';
    document.body.append(part);
    const asked: NoteTarget[] = [];
    const bar = new SelectionBar(
      () => ({ root: part, part: 'section' as const, key: 'what' }),
      () => { throw new Error('Add a note should not be used'); },
      () => true,
      () => null,
      (target) => { asked.push(target); },
    );
    const words = part.querySelector('p')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(words, 9);
    range.setEnd(words, 22);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    bar.read();
    const research = bar.root.querySelector<HTMLButtonElement>('.plan-note-bar__research')!;
    expect([research.hidden, research.textContent]).toEqual([false, 'Research this']);
    research.click();
    expect(asked).toEqual([{ part: 'section', key: 'what', quote: 'a few minutes', occurrence: 1 }]);
    expect(bar.root.hidden).toBe(true);
    bar.dispose();
  });

  it('says why, in one sentence with what to do instead, where selected words take no note: over two parts, or where the page says why', () => {
    const one = renderMarkdown('Two people.', document.createElement('div'));
    const two = renderMarkdown('No doubles.', document.createElement('div'));
    const list = renderMarkdown('You shop at one store.', document.createElement('div'));
    document.body.append(one, two, list);
    const parts = new Map<Node, string>([[one, 'who'], [two, 'done']]);
    const bar = new SelectionBar(
      (node) => {
        const root = [...parts.keys()].find((candidate) => candidate.contains(node)) as HTMLElement | undefined;
        return root === undefined ? null : { root, part: 'section', key: parts.get(root)! };
      },
      () => {},
      () => true,
      (node) => (list.contains(node) ? { reason: 'Words here take a note through Add a note by What Margo assumed: choose the assumption there.', root: list } : null),
    );
    const select = (from: Node, start: number, to: Node, end: number): void => {
      const range = document.createRange();
      range.setStart(from, start);
      range.setEnd(to, end);
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
      bar.read();
    };
    const text = (root: HTMLElement): Text => root.querySelector('p')!.firstChild as Text;
    const said = (): [boolean, boolean, string | null | undefined] => [bar.root.hidden, bar.root.querySelector<HTMLElement>('.plan-note-bar__add')!.hidden, bar.root.querySelector('.plan-note-bar__reason')?.textContent];
    select(text(one), 4, text(two), 3);
    expect(said()).toEqual([false, true, 'These words are in two parts. Select words in one part, or press its Add a note.']);
    select(text(list), 0, text(list), 8);
    expect(said()).toEqual([false, true, 'Words here take a note through Add a note by What Margo assumed: choose the assumption there.']);
    select(text(one), 0, text(list), 3);
    expect(said()).toEqual([false, true, 'Words here take a note through Add a note by What Margo assumed: choose the assumption there.']);
    bar.dispose();
  });

  it('on a touch screen sits at the bottom, and at the top, across the part\'s column, when the words are under it, and not at all when they fill the screen', () => {
    const part = renderMarkdown('Syncs in a few minutes.', document.createElement('div'));
    document.body.append(part);
    const bar = new SelectionBar(() => ({ root: part, part: 'section', key: 'what' }), () => {}, () => true, () => null);
    const touch = vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({ matches: query === '(pointer: coarse)' }) as MediaQueryList);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(844);
    vi.spyOn(bar.root, 'offsetHeight', 'get').mockReturnValue(52);
    vi.spyOn(part, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 200, width: 390, height: 900 }));
    const words = vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 20, y: 300, width: 100, height: 20 }));
    const first = part.querySelector('p')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(first, 9);
    range.setEnd(first, 22);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    bar.read();
    expect(bar.root.classList.contains('plan-note-bar--top')).toBe(false);
    words.mockReturnValue(DOMRect.fromRect({ x: 20, y: 800, width: 100, height: 20 }));
    bar.read();
    expect([bar.root.classList.contains('plan-note-bar--top'), bar.root.style.getPropertyValue('--bar-top')]).toEqual([true, '8px']);
    // Words that fill the screen: no bar at all, never one over them.
    words.mockReturnValue(DOMRect.fromRect({ x: 20, y: 0, width: 100, height: 844 }));
    bar.read();
    expect(bar.root.hidden).toBe(true);
    // Room again: it shows.
    words.mockReturnValue(DOMRect.fromRect({ x: 20, y: 300, width: 100, height: 20 }));
    bar.read();
    expect([bar.root.hidden, bar.root.classList.contains('plan-note-bar--top')]).toEqual([false, false]);
    touch.mockRestore();
    bar.dispose();
    vi.restoreAllMocks();
  });

  it('on a touch screen never sits over an area kept clear (a chapter\'s Back and Next): with one at the bottom it goes to the top', () => {
    const part = renderMarkdown('Syncs in a few minutes.', document.createElement('div'));
    const foot = document.createElement('div');
    foot.dataset['keepClear'] = '';
    document.body.append(part, foot);
    const bar = new SelectionBar(() => ({ root: part, part: 'section', key: 'what' }), () => {}, () => true, () => null);
    vi.spyOn(window, 'matchMedia').mockImplementation((query: string) => ({ matches: query === '(pointer: coarse)' }) as MediaQueryList);
    vi.spyOn(window, 'innerHeight', 'get').mockReturnValue(844);
    vi.spyOn(bar.root, 'offsetHeight', 'get').mockReturnValue(52);
    vi.spyOn(part, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 200, width: 390, height: 500 }));
    const kept = vi.spyOn(foot, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 0, y: 756, width: 390, height: 48 }));
    vi.spyOn(Range.prototype, 'getBoundingClientRect').mockReturnValue(DOMRect.fromRect({ x: 20, y: 300, width: 100, height: 20 }));
    const first = part.querySelector('p')!.firstChild as Text;
    const range = document.createRange();
    range.setStart(first, 9);
    range.setEnd(first, 22);
    document.getSelection()!.removeAllRanges();
    document.getSelection()!.addRange(range);
    bar.read();
    expect([bar.root.hidden, bar.root.classList.contains('plan-note-bar--top'), bar.root.style.getPropertyValue('--bar-top')]).toEqual([false, true, '8px']);
    // Hidden (the end card shows), it takes no room: the bottom again.
    kept.mockReturnValue(DOMRect.fromRect({ x: 0, y: 0, width: 0, height: 0 }));
    bar.read();
    expect(bar.root.classList.contains('plan-note-bar--top')).toBe(false);
    bar.dispose();
    vi.restoreAllMocks();
  });

  it('puts itself above the words with a mouse, clear of the page\'s controls and of its own button, scrolled with the page', () => {
    const part = renderMarkdown('Syncs in a few minutes.', document.createElement('div'));
    part.dataset['notePart'] = 'section:what';
    const control = Object.assign(document.createElement('button'), { textContent: 'Add a note' });
    const hiddenControl = document.createElement('button');
    document.body.append(part, control, hiddenControl);
    const bar = new SelectionBar((node) => (node.parentElement?.closest<HTMLElement>('[data-note-part]') ? { root: part, part: 'section', key: 'what' } : null), () => {}, () => true, () => null);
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
    const bar = new SelectionBar(() => null, () => {}, () => true, () => null);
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
