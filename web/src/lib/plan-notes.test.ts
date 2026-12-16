// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { blueprintShownText } from '../../../src/plans/blueprint-doc.js';
import { quoteStarts, type PlanNote } from '../../../src/plans/notes.js';
import { renderMarkdown } from './markdown.js';
import { closingWords, NOTE_STATUS_CHIPS, notePlace, selectedWords, shownWalk, traySummary } from './plan-notes.js';

/**
 * The page's reading of the owner's notes (#693 phase 4): words selected in
 * a part become the `quote` and `occurrence` GC checks against the same
 * text, and a note's state and Margo's closing read in plain words, a reply
 * that changed nothing never as done.
 */

afterEach(() => {
  document.body.replaceChildren();
});

function drawn(markdown: string): HTMLElement {
  const root = renderMarkdown(markdown, document.createElement('div'));
  document.body.append(root);
  return root;
}

/** A range over the `nth` time `words` show in a text node of `root`. */
function rangeOver(root: HTMLElement, words: string, nth = 1): Range {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let seen = 0;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = (node as Text).data;
    for (let at = text.indexOf(words); at !== -1; at = text.indexOf(words, at + 1)) {
      seen += 1;
      if (seen === nth) {
        const range = document.createRange();
        range.setStart(node, at);
        range.setEnd(node, at + words.length);
        return range;
      }
    }
  }
  throw new Error(`"${words}" does not show ${nth} times`);
}

const note = (more: Partial<PlanNote>): PlanNote => ({
  id: 'N1', from: 'owner', text: 'Seconds.', status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
  on: { part: 'section', key: 'what', quote: 'a few minutes', occurrence: 1, revision: 1 }, ...more,
});

describe('plan notes: selected words', () => {
  it('reads selected words as GC finds them in the text the page shows, with which time they show', () => {
    const markdown = 'It syncs in **a few minutes**.\n\n- a few minutes at most\n- or less';
    const root = drawn(markdown);
    const shown = blueprintShownText(markdown);
    const second = selectedWords(root, rangeOver(root, 'a few minutes', 2));
    expect(second).toEqual({ ok: true, quote: 'a few minutes', occurrence: 2 });
    // What GC counts in its own reading of the source lands on the same words.
    expect(shown.slice(quoteStarts(shown, 'a few minutes')[1]!, quoteStarts(shown, 'a few minutes')[1]! + 13)).toBe('a few minutes');
    expect(shownWalk(root).text.replace(/\n$/u, '')).toBe(shown);
    expect(selectedWords(root, rangeOver(root, 'a few minutes'))).toEqual({ ok: true, quote: 'a few minutes', occurrence: 1 });
  });

  it('trims spaces, counts overlapping times, and refuses words across lines or too long, in words the owner reads', () => {
    const root = drawn('aaa and more\n\nanother line');
    const range = document.createRange();
    const text = root.querySelector('p')!.firstChild as Text;
    range.setStart(text, 1);
    range.setEnd(text, 3);
    expect(selectedWords(root, range)).toEqual({ ok: true, quote: 'aa', occurrence: 2 });
    range.setStart(text, 3);
    range.setEnd(text, 8);
    expect(selectedWords(root, range)).toEqual({ ok: true, quote: 'and', occurrence: 1 });
    const across = document.createRange();
    across.setStart(text, 4);
    across.setEnd(root.querySelectorAll('p')[1]!.firstChild!, 7);
    expect(selectedWords(root, across)).toEqual({ ok: false, reason: 'Select words on one line, or use Add a note for the whole part.' });
    const long = drawn('x'.repeat(250));
    const all = document.createRange();
    all.selectNodeContents(long);
    expect(selectedWords(long, all)).toEqual({ ok: false, reason: 'Select fewer words (200 characters at most), or use Add a note for the whole part.' });
    const spaces = document.createRange();
    spaces.setStart(text, 3);
    spaces.setEnd(text, 4);
    expect(selectedWords(root, spaces)).toBeNull();
    expect(selectedWords(long, rangeOver(root, 'and'))).toBeNull();
  });
});

describe('plan notes: in words', () => {
  it('says how Margo closed a note, and a reply that changed nothing is never done', () => {
    const closing = (how: 'version' | 'card' | 'assumption' | 'idea' | 'reply') => note({
      status: how === 'reply' ? 'replied' : 'done', closing: { how, key: how === 'version' || how === 'reply' ? null : 'k', revision: 5, reply: 'r', at: 't' },
    });
    expect((['version', 'card', 'assumption', 'idea', 'reply'] as const).map((how) => closingWords(closing(how)))).toEqual([
      'Changed in version 5', 'Asked you on a card', 'Now in What Margo assumed', 'Now in Ideas for later', 'Margo replied and changed nothing',
    ]);
    expect(closingWords(note({}))).toBeNull();
    expect(Object.entries(NOTE_STATUS_CHIPS).map(([status, chip]) => [status, chip.label, chip.tone])).toEqual([
      ['draft', 'To send', 'plain'], ['sent', 'With Margo', 'note'], ['done', 'Done', 'done'], ['replied', 'Replied', 'work'],
    ]);
    expect([traySummary(1), traySummary(3)]).toEqual(['1 note to send', '3 notes to send']);
    expect([notePlace('section', 'done'), notePlace('requirement', 'R2'), notePlace('assumption', 'k'), notePlace('idea', 'k')]).toEqual([
      'What done looks like', 'Requirement R2', 'What Margo assumed', 'Ideas for later',
    ]);
  });
});
