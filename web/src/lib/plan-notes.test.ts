// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from 'vitest';
import { blueprintShownText } from '../../../src/plans/blueprint-doc.js';
import { quoteStarts, type PlanNote } from '../../../src/plans/notes.js';
import { renderMarkdown } from './markdown.js';
import { parseBlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import { PlanClientError } from './plan-client.js';
import {
  barSpot,
  closingWords,
  formPlace,
  NOTE_STATUS_CHIPS,
  noteOnVersion,
  notePlace,
  noteRefusal,
  noteTextOver,
  selectedWords,
  shownWalk,
  touchBarSpot,
  traySummary,
} from './plan-notes.js';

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
  id: 'N1', from: 'owner', finding: null, research: null, text: 'Seconds.', status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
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

describe('plan notes: where the bar for selected words goes', () => {
  const view = { left: 0, top: 0, width: 1000, height: 800 };
  const bar = { width: 200, height: 40 };
  // Words in the middle of a line: 300px from the left, 400px down, 120px wide.
  const words = { left: 300, top: 400, width: 120, height: 20 };
  const box = (left: number, top: number, width = 100, height = 36) => ({ left, top, width, height });

  it('goes above the words, starting where they start, so the words after them stay in sight', () => {
    expect(barSpot(words, bar, view, [])).toEqual({ left: 300, top: 352 });
  });

  it('ends where the words end when a control is in the way of the bar starting where they start, and goes below when both are', () => {
    // The bar is wider than the words: from 300 it reaches 500, from 220 it ends at 420.
    const pastTheirEnd = box(430, 340, 50);
    expect(barSpot(words, bar, view, [pastTheirEnd])).toEqual({ left: 220, top: 352 });
    expect(barSpot(words, bar, view, [pastTheirEnd, box(250, 340, 80)])).toEqual({ left: 300, top: 428 });
    // A control touching the spot's edge is not under it.
    expect(barSpot(words, bar, view, [box(300, 312, 200, 40)])).toEqual({ left: 300, top: 352 });
  });

  it('slides along the row just past a control in the way when neither end is clear, still beside the words', () => {
    // From 200 to 350: in the way starting at 300 and ending at 420; the bar goes on from 358.
    expect(barSpot(words, bar, view, [box(200, 340, 150)])).toEqual({ left: 358, top: 352 });
    // Slid left of a control at 450, it would end at 442; nearer the words' start than the end's 220.
    expect(barSpot(words, bar, view, [box(215, 340, 10), box(450, 340, 100)])).toEqual({ left: 242, top: 352 });
    // Over none of their width, ending 40px before them: still beside them.
    expect(barSpot(words, bar, view, [box(268, 340, 600)])).toEqual({ left: 60, top: 352 });
    // Ending 50px before them is too far: below.
    expect(barSpot(words, bar, view, [box(250, 340, 600)])).toEqual({ left: 300, top: 428 });
  });

  it('stays in the column of the part the words are in', () => {
    const column = { left: 100, top: 0, width: 400, height: 800 };
    // From 300 it would end past the column's 500: it ends 8px inside it.
    expect(barSpot(words, bar, column, [])).toEqual({ left: 292, top: 352 });
    expect(barSpot({ ...words, left: 102 }, bar, column, [])).toEqual({ left: 108, top: 352 });
    // The window's top, not the column's, is the edge above.
    expect(barSpot({ ...words, top: 30 }, bar, { ...column, top: 0 }, [])).toEqual({ left: 292, top: 58 });
  });

  it('goes a row further off, the nearer the better, when both rows by the words are full, never over the words', () => {
    const rows = [box(0, 340, 1000), box(0, 428, 1000)];
    expect(barSpot(words, bar, view, rows)).toEqual({ left: 300, top: 472 });
    expect(barSpot(words, bar, view, [...rows, box(0, 472, 1000)])).toEqual({ left: 300, top: 292 });
  });

  it('goes below when the window has no room above, and above when it has none below', () => {
    expect(barSpot({ ...words, top: 30 }, bar, view, [])).toEqual({ left: 300, top: 58 });
    expect(barSpot({ ...words, top: 760 }, bar, view, [])).toEqual({ left: 300, top: 712 });
  });

  it('keeps inside the window at either edge', () => {
    expect(barSpot({ ...words, left: 2 }, bar, view, [])).toEqual({ left: 8, top: 352 });
    expect(barSpot({ ...words, left: 950, width: 40 }, bar, view, [])).toEqual({ left: 792, top: 352 });
  });

  it('covers a control only when every place does, above the words then', () => {
    const everywhere = box(0, 0, 1000, 800);
    expect(barSpot(words, bar, view, [everywhere])).toEqual({ left: 300, top: 352 });
    expect(barSpot(words, bar, { ...view, height: 60 }, [])).toEqual({ left: 300, top: 352 });
  });
});

describe('plan notes: on a touch screen', () => {
  const column = { left: 0, top: 120, width: 390, height: 2000 };
  // The app's header on a phone: its tabs and the plan picker.
  const header = [{ left: 12, top: 54, width: 366, height: 44 }, { left: 12, top: 110, width: 236, height: 36 }];

  it('keeps the bar at the bottom while nothing is under it', () => {
    expect(touchBarSpot({ left: 20, top: 300, width: 100, height: 20 }, 52, 844, column, header)).toEqual({ edge: 'bottom' });
  });

  it('moves it to the top, under the header\'s controls, when the words or a note\'s buttons are under the bottom', () => {
    expect(touchBarSpot({ left: 20, top: 800, width: 100, height: 20 }, 52, 844, column, header)).toEqual({ edge: 'top', top: 154 });
    expect(touchBarSpot({ left: 20, top: 300, width: 100, height: 20 }, 52, 844, column, [...header, { left: 200, top: 780, width: 120, height: 44 }])).toEqual({ edge: 'top', top: 154 });
    expect(touchBarSpot({ left: 20, top: 800, width: 100, height: 20 }, 52, 844, column, [])).toEqual({ edge: 'top', top: 8 });
  });

  it('only across the part\'s column, never over the words at the top either, and at the bottom as before when the top half has no room', () => {
    expect(touchBarSpot({ left: 280, top: 800, width: 100, height: 20 }, 52, 844, { ...column, left: 260, width: 130 }, [header[1]!])).toEqual({ edge: 'top', top: 8 });
    expect(touchBarSpot({ left: 20, top: 160, width: 100, height: 20 }, 52, 844, column, [...header, { left: 0, top: 790, width: 390, height: 44 }])).toEqual({ edge: 'top', top: 188 });
  });

  it('keeps the words clear before the controls: lower down when the top half has no room, over a control when nothing else is clear of the words, and no bar when nothing is', () => {
    // A short screen (the keyboard open): the header fills the top half.
    const tall = [{ left: 12, top: 54, width: 366, height: 44 }, { left: 12, top: 110, width: 366, height: 97 }];
    expect(touchBarSpot({ left: 20, top: 400, width: 100, height: 20 }, 52, 450, column, tall)).toEqual({ edge: 'top', top: 215 });
    // Controls from the top down to the words: over a control, not the words.
    expect(touchBarSpot({ left: 20, top: 380, width: 100, height: 20 }, 52, 450, column, [{ left: 0, top: 0, width: 390, height: 370 }])).toEqual({ edge: 'top', top: 8 });
    expect(touchBarSpot({ left: 20, top: 30, width: 100, height: 800 }, 52, 844, column, [{ left: 0, top: 790, width: 390, height: 44 }])).toEqual({ edge: 'none' });
  });

  // A chapter's Back and Next hold the bottom of a phone's screen (owner
  // ruling 2026-12-19, look C): taken, as the screen's edge is.
  const foot = { left: 0, top: 756, width: 390, height: 48 };

  it('never covers what is taken, Back and Next under a chapter: with no room below it goes to the top, over a control if it must', () => {
    // Controls from the top down to the words; the words just above Back and Next.
    const filled = [{ left: 0, top: 0, width: 390, height: 700 }];
    expect(touchBarSpot({ left: 20, top: 720, width: 100, height: 16 }, 56, 844, column, filled, [foot])).toEqual({ edge: 'top', top: 8 });
    // With nothing taken, the bottom as before.
    expect(touchBarSpot({ left: 20, top: 720, width: 100, height: 16 }, 56, 844, column, filled)).toEqual({ edge: 'bottom' });
  });

  it('takes a gap between controls that holds the bar but not its margins before it covers a control (CI\'s Arial: Requirements above Back and Next)', () => {
    const part = { left: 46, top: 540, width: 298, height: 204 };
    // The road ends at 449; the part's Add a note starts a fraction under 540,
    // its place link at 648; the words at 688.
    const controls = [{ left: 0, top: 0, width: 390, height: 449 }, { left: 249, top: 539.8, width: 95, height: 44 }, { left: 124, top: 648, width: 114, height: 16 }, { left: 42, top: 756, width: 88, height: 48 }, { left: 156, top: 756, width: 192, height: 48 }];
    expect(touchBarSpot({ left: 113, top: 688, width: 79, height: 16 }, 75, 844, part, controls, [foot])).toEqual({ edge: 'top', top: 457 });
  });
});

describe('plan notes: a note being written on a new version', () => {
  const doc = (more: Record<string, unknown>) => parseBlueprintDocument({
    sections: { what: 'A list with no double items.', who: 'Two people.', done: 'No doubles.', scope: 'The list.' },
    requirements: [{ id: 'R1', text: 'Both phones show the same list.' }],
    assumptions: [{ key: 'one-store', says: 'You shop at one store.' }],
    ideas: [],
    build: { heists: [{ key: 'list', title: 'Shared list', goal: 'Both phones show one list.', verify: 'Add milk on one phone.', covers: ['R1'] }] },
    ...more,
  }, { previous: null, cards: [] });

  it('takes it as it is while its words are there, on the whole part once they are gone, and needs another part once the part is gone', () => {
    const latest = doc({});
    const on = (part: 'section' | 'requirement' | 'assumption' | 'heist', key: string, quote: string | null, occurrence: number | null = quote === null ? null : 1) => noteOnVersion(latest, { part, key, quote, occurrence });
    expect([
      on('section', 'what', 'double'), on('section', 'what', 'double', 2), on('section', 'what', 'triple'), on('section', 'what', null),
      on('requirement', 'R1', null), on('requirement', 'R2', 'phones'), on('assumption', 'two-stores', null), on('heist', 'list', 'Shared'),
    ]).toEqual(['same', 'whole', 'whole', 'same', 'same', 'gone', 'gone', 'same']);
  });

  it('names a heist, an assumption or an idea by its words in the form', () => {
    const latest = doc({ ideas: [{ key: 'recipes', text: 'Recipes later.' }] });
    expect([formPlace(latest, 'heist', 'list'), formPlace(latest, 'assumption', 'one-store'), formPlace(latest, 'idea', 'recipes'), formPlace(latest, 'requirement', 'R1'), formPlace(latest, 'heist', 'gone')]).toEqual([
      'Build plan, “Shared list”', 'What Margo assumed, “You shop at one store.”', 'Ideas for later, “Recipes later.”', 'Requirement R1', 'Build plan',
    ]);
  });
});

describe('plan notes: in words', () => {
  it('says a refusal in the page\'s own words: no plan id, no "Failed to fetch"', () => {
    expect([
      noteRefusal(new PlanClientError('plan_unreachable', 'GC did not answer: Failed to fetch')),
      noteRefusal(new PlanClientError('notes_full', 'plan "plan-0123456789ab" has 40 open notes, as many as a plan holds at once: there is room again once Margo closes some', 409)),
      noteRefusal(new PlanClientError('note_not_found', 'plan "plan-0123456789ab" has no note "N9"', 404)),
      noteRefusal(new PlanClientError('plan_failed', 'The request failed (500).', 500)),
      noteRefusal(new PlanClientError('plan_failed', 'The request failed (502).', 502)),
      noteRefusal(new Error('')),
    ]).toEqual([
      'GC did not answer. Check the connection and try again.',
      'This plan has 40 open notes, as many as a plan holds at once: there is room again once Margo closes some',
      'This note is not there any more: the tray shows your notes as they are now.',
      'GC had a problem. Try again.',
      'GC had a problem. Try again.',
      'That did not go through. Try again.',
    ]);
  });

  it('says a note over the limit is over, by how much, and nothing at the limit', () => {
    expect([noteTextOver('x'.repeat(1000)), noteTextOver(` ${'x'.repeat(1000)} `), noteTextOver('x'.repeat(1001)), noteTextOver('x'.repeat(1116))]).toEqual([
      null, null, 'Your note is 1,001 characters; a note holds 1,000. Shorten it to add it.', 'Your note is 1,116 characters; a note holds 1,000. Shorten it to add it.',
    ]);
  });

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
