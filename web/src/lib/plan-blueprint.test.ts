import { describe, expect, it } from 'vitest';
import { blueprintShownText, type BlueprintDocument, type BlueprintRevision } from '../../../src/plans/blueprint-doc.js';
import { exampleDocument, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import {
  BLUEPRINT_BLOCK_ORDER,
  BlueprintCompareError,
  QUOTE_CONTEXT_CHARS,
  assumptionCounts,
  assumptionCountText,
  blueprintBlocks,
  compareBlueprints,
  comparisonSummary,
  isKept,
  isStarred,
  markdownSections,
  quoteContext,
  quoteSpans,
  quotesOn,
} from './plan-blueprint.js';

/**
 * The Blueprint page's reading of a document (#693 phase 2, step 2): the
 * fixed order, the Assumed counter, where a quote sits in the words the
 * page shows, and Compare between revisions of either format.
 */

const pantry: BlueprintDocument = exampleDocument(PLAN_EXAMPLES[0]!);
const PLAN = 'plan-0123456789ab';

function doc(revision: number, document: BlueprintDocument): BlueprintRevision {
  return { planId: PLAN, revision, createdAt: `2026-12-16T10:0${revision}:00.000Z`, format: 2, document };
}

function text(revision: number, body: string): BlueprintRevision {
  return { planId: PLAN, revision, createdAt: `2026-12-16T10:0${revision}:00.000Z`, format: 1, body };
}

/** The diff's two sides, read back: what was there and what is now. */
function sides(segments: readonly ({ kind: 'same'; text: string } | { kind: 'change'; removed: string; added: string })[]): { readonly before: string; readonly after: string } {
  return {
    before: segments.map((segment) => (segment.kind === 'same' ? segment.text : segment.removed)).join(''),
    after: segments.map((segment) => (segment.kind === 'same' ? segment.text : segment.added)).join(''),
  };
}

describe('the Blueprint page: order, marks and the Assumed counter', () => {
  it('shows the blocks in the fixed order, leaving out a section left out, an empty list and Decisions until a card is answered', () => {
    expect(BLUEPRINT_BLOCK_ORDER).toEqual(['what', 'who', 'done', 'scope', 'today', 'requirements', 'how', 'decisions', 'assumed', 'parked']);
    expect(blueprintBlocks(pantry, [])).toEqual(['what', 'who', 'done', 'scope', 'requirements', 'how', 'assumed', 'parked']);
    expect(blueprintBlocks(pantry, [{ status: 'answered', answer: { kind: 'your-call' } }, { status: 'open', answer: null }]))
      .toEqual(['what', 'who', 'done', 'scope', 'requirements', 'how', 'decisions', 'assumed', 'parked']);
    // A withdrawn card's answer is no decision.
    expect(blueprintBlocks(pantry, [{ status: 'withdrawn', answer: { kind: 'your-call' } }])).not.toContain('decisions');
    const bare: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, today: 'An old spreadsheet.', how: null }, requirements: [], assumptions: [], ideas: [] };
    expect(blueprintBlocks(bare, [])).toEqual(['what', 'who', 'done', 'scope', 'today']);
  });

  it('counts what Margo assumed and what the owner kept as it reads now: a keep on older words and a star count for nothing', () => {
    const syncSpeed = pantry.assumptions.find((assumption) => assumption.key === 'sync-speed')!;
    const marks = [
      { kind: 'kept' as const, key: 'sync-speed', text: syncSpeed.says },
      { kind: 'kept' as const, key: 'household', text: 'Words she has since changed.' },
      { kind: 'starred' as const, key: 'newest-wins', text: 'x' },
    ];
    expect(isKept(syncSpeed, marks)).toBe(true);
    expect(isKept(pantry.assumptions.find((assumption) => assumption.key === 'household')!, marks)).toBe(false);
    expect(isKept(pantry.assumptions.find((assumption) => assumption.key === 'newest-wins')!, marks)).toBe(false);
    expect(assumptionCounts(pantry, marks)).toEqual({ made: 5, kept: 1 });
    expect(assumptionCountText(assumptionCounts(pantry, marks))).toBe('5 made by Margo · 1 kept by you');
    expect(assumptionCountText(assumptionCounts(pantry, []))).toBe('5 made by Margo · 0 kept by you');
    const recipes = pantry.ideas.find((idea) => idea.key === 'recipes')!;
    expect(isStarred(recipes, [{ kind: 'starred', key: 'recipes', text: 'whatever it read then' }])).toBe(true);
    expect(isStarred(recipes, [{ kind: 'kept', key: 'recipes', text: recipes.text }])).toBe(false);
  });
});

describe('the Blueprint page: where a quote sits', () => {
  it('places each quote at its first occurrence that crosses no line and overlaps no quote placed before it, sorted by place', () => {
    const shown = 'two people share it\nthe two people again, within a\nminute or two';
    expect(quoteSpans(shown, [
      { key: 'again', quote: 'people again' },
      { key: 'two', quote: 'two people' },
      { key: 'minute', quote: 'within a minute' },
      { key: 'empty', quote: '' },
      { key: 'nowhere', quote: 'three people' },
    ])).toEqual([
      { key: 'two', start: 0, end: 10 },
      // "people again" was placed first, so the second "two people" overlaps
      // it, and the first one is taken.
      { key: 'again', start: 28, end: 40 },
    ]);
    // Alone, the second quote takes its first place.
    expect(quoteSpans(shown, [{ key: 'two', quote: 'two people' }, { key: 'again', quote: 'two people' }]))
      .toEqual([{ key: 'two', start: 0, end: 10 }, { key: 'again', start: 24, end: 34 }]);
  });

  it('finds an assumption\'s words in the line the page shows, with the section\'s heading or the requirement\'s id, marks taken out', () => {
    const household = pantry.assumptions.find((assumption) => assumption.key === 'household')!;
    expect(quoteContext(pantry, household)).toEqual({
      on: 'who',
      where: 'Who it is for',
      before: 'The ',
      quote: 'two people',
      after: ' who share a kitchen, each on their own phone.',
    });
    const syncSpeed = pantry.assumptions.find((assumption) => assumption.key === 'sync-speed')!;
    expect(quoteContext(pantry, syncSpeed)).toMatchObject({ on: 'R2', where: 'R2', before: 'A change made by one shows for the other ', quote: 'within a minute', after: '.' });
    // Markdown marks are not in the words the page shows.
    const marked: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, done: 'First line.\nThey agree **within** a minute, _always_.' } };
    expect(quoteContext(marked, { key: 'k', says: 's', on: 'done', quote: 'agree within a minute' }))
      .toEqual({ on: 'done', where: 'What done looks like', before: 'They ', quote: 'agree within a minute', after: ', always.' });
    // A long line is cut around it.
    const long: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, done: `${'a'.repeat(200)} the quote ${'b'.repeat(200)}` } };
    const cut = quoteContext(long, { key: 'k', says: 's', on: 'done', quote: 'the quote' })!;
    expect(cut.before).toBe(`…${'a'.repeat(QUOTE_CONTEXT_CHARS - 1)} `);
    expect(cut.after).toBe(` ${'b'.repeat(QUOTE_CONTEXT_CHARS - 1)}…`);
    expect(cut.before.startsWith('…')).toBe(true);
    expect(cut.after.endsWith('…')).toBe(true);
    expect(cut.before.length).toBeLessThanOrEqual(QUOTE_CONTEXT_CHARS + 1);
    expect(cut.after.length).toBeLessThanOrEqual(QUOTE_CONTEXT_CHARS + 1);
    // One that quotes nothing, or whose words are not there.
    expect(quoteContext(pantry, pantry.assumptions.find((assumption) => assumption.key === 'quiet-buzz')!)).toBeNull();
    expect(quoteContext(pantry, { key: 'k', says: 's', on: 'who', quote: 'three people' })).toBeNull();
    expect(quoteContext(pantry, { key: 'k', says: 's', on: 'R99', quote: 'x' })).toBeNull();
    expect(quotesOn(pantry, 'who')).toEqual([{ key: 'household', quote: 'two people' }]);
    expect(quotesOn(pantry, 'R2')).toEqual([{ key: 'sync-speed', quote: 'within a minute' }]);
    expect(quotesOn(pantry, 'done')).toEqual([]);
  });
});

describe('the Blueprint page: Compare', () => {
  it('splits Markdown at its second-level headings, outside code fences, with what comes first as the opening', () => {
    expect(markdownSections('# Pantry Pal\n\nIntro.\n\n## Why\n\nBecause.\n\n```\n## not a heading\n```\n\n## Requirements ##\n\n- R1 x')).toEqual([
      { title: '', body: '# Pantry Pal\n\nIntro.' },
      { title: 'Why', body: 'Because.\n\n```\n## not a heading\n```' },
      { title: 'Requirements', body: '- R1 x' },
    ]);
    expect(markdownSections('## Only\n\ntext')).toEqual([{ title: 'Only', body: 'text' }]);
  });

  it('compares two documents section by section on the words the page shows, and the requirements by id: added, changed, dropped and restored', () => {
    const older: BlueprintDocument = {
      ...pantry,
      requirements: [...pantry.requirements.slice(0, 3), { id: 'R4', text: pantry.requirements[3]!.text, dropped: true }],
    };
    const newer: BlueprintDocument = {
      ...pantry,
      sections: { ...pantry.sections, who: 'The **three** people who share a kitchen, each on their own phone.', today: 'A list on the fridge.' },
      requirements: [
        pantry.requirements[0]!,
        { id: 'R2', text: 'A change made by one shows for the other within a few seconds.', dropped: false },
        { id: 'R3', text: pantry.requirements[2]!.text, dropped: true },
        { id: 'R4', text: pantry.requirements[3]!.text, dropped: false },
        { id: 'R5', text: 'Works for a third person too.', dropped: false },
      ],
    };
    const comparison = compareBlueprints(doc(1, older), doc(2, newer), []);
    expect(comparison.requirements!.map((change) => [change.id, change.change, change.before === null])).toEqual([
      ['R2', 'changed', false], ['R3', 'dropped', false], ['R4', 'restored', false], ['R5', 'added', true],
    ]);
    const r2 = comparison.requirements![0]!;
    expect(sides(r2.diff.segments)).toEqual({ before: 'A change made by one shows for the other within a minute.', after: 'A change made by one shows for the other within a few seconds.' });
    expect(r2.diff.segments.filter((segment) => segment.kind === 'change')).toEqual([{ kind: 'change', removed: 'minute', added: 'few seconds' }]);
    expect(comparison.requirements![3]!.diff.segments).toEqual([{ kind: 'change', removed: '', added: 'Works for a third person too.' }]);
    // The sections: the Requirements are compared by id, not here.
    expect(comparison.sections.map((section) => [section.title, section.change])).toEqual([
      ['How it works', 'same'], ['What this is', 'same'], ['Who it is for', 'changed'], ['What done looks like', 'same'], ['In and out', 'same'],
      ['What is there today', 'added'], ['How it is built', 'same'], ['Assumed', 'same'], ['Parked', 'same'],
    ]);
    const who = comparison.sections[2]!;
    expect(who.size).toBe('small');
    // Words, not marks: "**three**" reads "three".
    expect(who.diff.segments.filter((segment) => segment.kind === 'change')).toEqual([{ kind: 'change', removed: 'two', added: 'three' }]);
    expect(comparison.sections[5]!.diff.segments).toEqual([{ kind: 'change', removed: '', added: 'A list on the fridge.' }]);
    expect(comparison.same).toBe(false);
    expect(comparisonSummary(comparison)).toBe('1 section changed · 1 section added · R2 changed · R3 dropped · R4 restored · R5 added');
    // The other way round, the section is taken out.
    const back = compareBlueprints(doc(2, newer), doc(3, { ...newer, sections: { ...newer.sections, today: null } }), []);
    expect(back.sections.filter((section) => section.change !== 'same')).toEqual([
      { title: 'What is there today', change: 'removed', size: null, diff: { segments: [{ kind: 'change', removed: 'A list on the fridge.', added: '' }], ratio: 1 } },
    ]);
    expect(comparisonSummary(back)).toBe('1 section taken out');
  });

  it('calls a big change "rewritten", and two revisions that read the same, the same', () => {
    const newer: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, done: 'Every phone in the house shows a different picture, live.' } };
    const comparison = compareBlueprints(doc(1, pantry), doc(2, newer), []);
    const done = comparison.sections.find((section) => section.title === 'What done looks like')!;
    expect([done.change, done.size]).toEqual(['changed', 'rewritten']);
    expect(comparisonSummary(comparison)).toBe('1 section changed');
    const same = compareBlueprints(doc(1, pantry), doc(4, pantry), []);
    expect(same.same).toBe(true);
    expect(same.requirements).toEqual([]);
    expect(comparisonSummary(same)).toBe('Nothing changed between them.');
  });

  it('compares phase 1\'s Markdown with a document through the Markdown, section by heading, with no ids to compare', () => {
    const phase1 = text(1, '# Pantry Pal\n\nA first draft.\n\n## Who it is for\n\nThe **two people** who share a kitchen.\n\n## Requirements\n\n- **R1** Both phones agree.\n\n## Risks\n\nNone yet.');
    const comparison = compareBlueprints(phase1, doc(2, pantry), []);
    expect(comparison.requirements).toBeNull();
    const byTitle = new Map(comparison.sections.map((section) => [section.title, section]));
    // Matched by heading: the words the page shows, on both sides.
    const who = byTitle.get('Who it is for')!;
    expect(who.change).toBe('changed');
    expect(sides(who.diff.segments)).toEqual({ before: 'The two people who share a kitchen.', after: blueprintShownText(pantry.sections.who) });
    // The Requirements are a section here, compared as text.
    expect(byTitle.get('Requirements')!.change).toBe('changed');
    expect(sides(byTitle.get('Requirements')!.diff.segments).before).toBe('R1 Both phones agree.');
    // Only in the document: added; only in phase 1's text: taken out, last.
    expect(byTitle.get('What this is')!.change).toBe('added');
    expect(comparison.sections.slice(-2).map((section) => [section.title, section.change])).toEqual([['', 'removed'], ['Risks', 'removed']]);
    expect(sides(comparison.sections.at(-2)!.diff.segments).before).toBe('Pantry Pal\nA first draft.');
  });

  it('refuses by name two revisions of different plans, the newer first, and a document that lost a requirement id', () => {
    const other: BlueprintRevision = { ...doc(1, pantry), planId: 'plan-ffffffffffff' };
    expect(() => compareBlueprints(other, doc(2, pantry), [])).toThrow(BlueprintCompareError);
    expect(() => compareBlueprints(other, doc(2, pantry), [])).toThrow('Compare sets two revisions of one plan side by side');
    expect(() => compareBlueprints(doc(2, pantry), doc(1, pantry), [])).toThrow('Compare takes the older revision first: 2 is not older than 1');
    expect(() => compareBlueprints(doc(2, pantry), doc(2, pantry), [])).toThrow(BlueprintCompareError);
    const lost: BlueprintDocument = { ...pantry, requirements: pantry.requirements.slice(0, 3) };
    expect(() => compareBlueprints(doc(1, pantry), doc(2, lost), [])).toThrow('revision 2 has no R4, which revision 1 has: a requirement id is never removed');
  });
});
