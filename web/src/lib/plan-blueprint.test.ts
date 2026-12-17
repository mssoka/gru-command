import { describe, expect, it } from 'vitest';
import { blueprintShownText, type BlueprintCard, type BlueprintDocument, type BlueprintRevision } from '../../../src/plans/blueprint-doc.js';
import { exampleDocument, PANTRY_AGREED, PLAN_EXAMPLES } from '../../mock/plan-examples.js';
import { wordDiffAligns } from './lesson-review.js';
import {
  BLUEPRINT_BLOCK_ORDER,
  BLUEPRINT_BLOCK_TITLES,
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
  type ComparedSection,
} from './plan-blueprint.js';

/**
 * The Blueprint page's reading of a document (#693 phase 2, step 2): the
 * fixed order, the Assumed counter, where a quote sits in the words the
 * page shows, and Compare between revisions of either format.
 */

const PANTRY = PLAN_EXAMPLES[0]!;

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
    expect(BLUEPRINT_BLOCK_ORDER).toEqual(['build', 'what', 'who', 'done', 'scope', 'today', 'requirements', 'how', 'decisions', 'assumed', 'parked']);
    expect(blueprintBlocks(pantry, [])).toEqual(['what', 'who', 'done', 'scope', 'requirements', 'how', 'assumed', 'parked']);
    expect(blueprintBlocks(pantry, [{ status: 'answered', answer: { kind: 'your-call' } }, { status: 'open', answer: null }]))
      .toEqual(['what', 'who', 'done', 'scope', 'requirements', 'how', 'decisions', 'assumed', 'parked']);
    // A withdrawn card's answer is no decision.
    expect(blueprintBlocks(pantry, [{ status: 'withdrawn', answer: { kind: 'your-call' } }])).not.toContain('decisions');
    const bare: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, today: 'An old spreadsheet.', how: null }, requirements: [], assumptions: [], ideas: [] };
    expect(blueprintBlocks(bare, [])).toEqual(['what', 'who', 'done', 'scope', 'today']);
  });

  it('shows the build plan first, titled "Build plan", only when the document has one', () => {
    const agreed = exampleDocument(PANTRY_AGREED);
    expect(BLUEPRINT_BLOCK_TITLES.build).toBe('Build plan');
    // The build plan is read first, right under How it works.
    expect(blueprintBlocks(agreed, [])[0]).toBe('build');
    expect(blueprintBlocks({ ...agreed, ideas: [], assumptions: [] }, [])).toEqual(['build', 'what', 'who', 'done', 'scope', 'requirements', 'how']);
    expect(blueprintBlocks({ ...agreed, build: null }, [])).not.toContain('build');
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
      where: '“Who it is for”',
      before: 'The ',
      quote: 'two people',
      after: ' who share a kitchen, each on their own phone.',
    });
    const syncSpeed = pantry.assumptions.find((assumption) => assumption.key === 'sync-speed')!;
    expect(quoteContext(pantry, syncSpeed)).toMatchObject({ on: 'R2', where: 'requirement R2', before: 'A change made by one shows for the other ', quote: 'within a minute', after: '.' });
    // Markdown marks are not in the words the page shows.
    const marked: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, done: 'First line.\nThey agree **within** a minute, _always_.' } };
    expect(quoteContext(marked, { key: 'k', says: 's', on: 'done', quote: 'agree within a minute' }))
      .toEqual({ on: 'done', where: '“What done looks like”', before: 'They ', quote: 'agree within a minute', after: ', always.' });
    // A long line is cut around it.
    const long: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, done: `${'a'.repeat(200)} the quote ${'b'.repeat(200)}` } };
    const cut = quoteContext(long, { key: 'k', says: 's', on: 'done', quote: 'the quote' })!;
    expect(cut.before).toBe(`…${'a'.repeat(QUOTE_CONTEXT_CHARS - 1)} `);
    expect(cut.after).toBe(` ${'b'.repeat(QUOTE_CONTEXT_CHARS - 1)}…`);
    expect(cut.before.startsWith('…')).toBe(true);
    expect(cut.after.endsWith('…')).toBe(true);
    expect(cut.before.length).toBeLessThanOrEqual(QUOTE_CONTEXT_CHARS + 1);
    expect(cut.after.length).toBeLessThanOrEqual(QUOTE_CONTEXT_CHARS + 1);
    // Exactly the limit is not cut; a cut that lands on a space drops it.
    const edge: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, done: `${'a'.repeat(QUOTE_CONTEXT_CHARS - 1)} the quote` } };
    expect(quoteContext(edge, { key: 'k', says: 's', on: 'done', quote: 'the quote' })!.before).toBe(`${'a'.repeat(QUOTE_CONTEXT_CHARS - 1)} `);
    const spaced: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, done: `${'x'.repeat(50)} ${'y'.repeat(QUOTE_CONTEXT_CHARS - 1)}the quote` } };
    expect(quoteContext(spaced, { key: 'k', says: 's', on: 'done', quote: 'the quote' })!.before).toBe(`…${'y'.repeat(QUOTE_CONTEXT_CHARS - 1)}`);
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
    // A fence line with an info string opens a fence; only a bare one closes it.
    expect(markdownSections('```ts\n```js\n## inside\n```\n## After\n\nx')).toEqual([
      { title: '', body: '```ts\n```js\n## inside\n```' },
      { title: 'After', body: 'x' },
    ]);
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
    expect(comparison.sections.map((section) => [section.key, section.title, section.change])).toEqual([
      ['flow', 'How it works', 'same'], ['what', 'What this is', 'same'], ['who', 'Who it is for', 'changed'], ['done', 'What done looks like', 'same'], ['scope', 'In and out', 'same'],
      ['today', 'What is there today', 'added'], ['how', 'How it is built', 'same'], ['assumed', 'What Margo assumed', 'same'], ['parked', 'Ideas for later', 'same'],
    ]);
    const who = comparison.sections[2]!;
    expect(who.size).toBe('small');
    // Words, not marks: "**three**" reads "three".
    expect(who.diff.segments.filter((segment) => segment.kind === 'change')).toEqual([{ kind: 'change', removed: 'two', added: 'three' }]);
    expect(comparison.sections[5]!.diff.segments).toEqual([{ kind: 'change', removed: '', added: 'A list on the fridge.' }]);
    expect(comparison.same).toBe(false);
    expect(comparisonSummary(comparison)).toBe('1 section changed, 1 new. Requirements: 1 new (R5), 1 changed (R2), 1 restored (R4), 1 dropped (R3).');
    // The other way round, the section is taken out.
    const back = compareBlueprints(doc(2, newer), doc(3, { ...newer, sections: { ...newer.sections, today: null } }), []);
    expect(back.sections.filter((section) => section.change !== 'same')).toEqual([
      { key: 'today', title: 'What is there today', change: 'removed', size: null, whole: false, diff: { segments: [{ kind: 'change', removed: 'A list on the fridge.', added: '' }], ratio: 1 } },
    ]);
    expect(comparisonSummary(back)).toBe('1 section taken out.');
    expect(comparisonSummary(compareBlueprints(doc(1, { ...newer, sections: { ...newer.sections, today: null } }), doc(2, newer), []))).toBe('1 new section.');
  });

  it('calls a big change "rewritten", and two revisions that read the same, the same', () => {
    const newer: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, done: 'Every phone in the house shows a different picture, live.' } };
    const comparison = compareBlueprints(doc(1, pantry), doc(2, newer), []);
    const done = comparison.sections.find((section) => section.title === 'What done looks like')!;
    expect([done.change, done.size]).toEqual(['changed', 'rewritten']);
    expect(comparisonSummary(comparison)).toBe('1 section changed.');
    const same = compareBlueprints(doc(1, pantry), doc(4, pantry), []);
    expect(same.same).toBe(true);
    expect(same.requirements).toEqual([]);
    expect(comparisonSummary(same)).toBe('Nothing changed between them.');
  });

  it('says a picture changed when the words did not: redrawn, put in, taken out', () => {
    const pictures = [
      { key: 'front', version: 1, title: 'Pantry Pal: the shared list' },
      { key: 'front', version: 2, title: 'Pantry Pal: the shared list, scan first' },
      { key: 'empty', version: 1, title: 'An empty pantry' },
    ];
    const at = (refs: Record<string, readonly string[]>): BlueprintDocument => ({ ...pantry, pictures: refs });
    const redrawn = compareBlueprints(doc(1, at({ what: ['front@1'] })), doc(2, at({ what: ['front@2'] })), []);
    expect(redrawn.sections.every((section) => section.change === 'same')).toBe(true);
    expect([redrawn.same, redrawn.pictures]).toEqual([false, [{ section: 'what', key: 'front', change: 'changed', from: 1, to: 2 }]]);
    expect(comparisonSummary(redrawn, pictures)).toBe('A picture changed: Pantry Pal: the shared list, scan first, version 1 to 2.');
    const moved = compareBlueprints(doc(2, at({ what: ['front@2'] })), doc(3, at({ who: ['empty@1'] })), []);
    expect(comparisonSummary(moved, pictures)).toBe('A picture was taken out of What this is: Pantry Pal: the shared list, scan first. A picture was added to Who it is for: An empty pantry.');
    // A version this page does not hold is named by its key.
    expect(comparisonSummary(redrawn)).toBe('A picture changed: "front", version 1 to 2.');
    // Words and a picture both: both are said.
    const both = compareBlueprints(doc(1, at({ what: ['front@1'] })), doc(2, { ...at({ what: ['front@2'] }), sections: { ...pantry.sections, done: 'Every phone in the house shows a different picture, live.' } }), []);
    expect(comparisonSummary(both, pictures)).toBe('1 section changed. A picture changed: Pantry Pal: the shared list, scan first, version 1 to 2.');
    expect(compareBlueprints(doc(1, at({ what: ['front@1'] })), doc(2, at({ what: ['front@1'] })), []).same).toBe(true);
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
    // The document's "Assumed" and "Parked" go by the page's names.
    expect(byTitle.get(BLUEPRINT_BLOCK_TITLES.assumed)!.change).toBe('added');
    expect(byTitle.get(BLUEPRINT_BLOCK_TITLES.parked)!.change).toBe('added');
  });

  it('leaves out phase 1\'s opening when it is only the plan\'s name, so the name is not "taken out"', () => {
    const phase1 = text(1, '# Pantry Pal\n\n## Who it is for\n\nThe two people who share a kitchen, each on their own phone.');
    const comparison = compareBlueprints(phase1, doc(2, pantry), []);
    expect(comparison.sections.some((section) => section.title === '')).toBe(false);
    // The other way round, the name is not "new" either.
    expect(compareBlueprints(text(1, '## What this is\n\nA list.'), text(2, '# Pantry Pal\n\n## What this is\n\nA list.'), []).same).toBe(true);
    expect(comparison.sections.find((section) => section.title === 'Who it is for')!.change).toBe('same');
    expect(comparisonSummary(comparison)).not.toContain('taken out');
  });

  it('compares two openings of phase 1 when both have one, so a new name, or the name against a name with words, is a change', () => {
    const renamed = compareBlueprints(text(1, '# Pantry Pal\n\n## What this is\n\nA list.'), text(2, '# Pantry Pal for two\n\n## What this is\n\nA list.'), []);
    expect(renamed.same).toBe(false);
    expect(renamed.sections.filter((section) => section.change !== 'same').map((section) => [section.title, section.change])).toEqual([['', 'changed']]);
    expect(renamed.sections[0]!.diff.segments.filter((segment) => segment.kind === 'change')).toEqual([{ kind: 'change', removed: '', added: ' for two' }]);
    const said = compareBlueprints(text(1, '# Pantry Pal\n\n## What this is\n\nA list.'), text(2, '# Pantry Pal\n\nOur first plan.\n\n## What this is\n\nA list.'), []);
    expect(said.sections.filter((section) => section.change !== 'same').map((section) => [section.title, section.change])).toEqual([['', 'changed']]);
  });

  it('pairs Markdown headings whatever their case, and two alike in order', () => {
    const older = text(1, '## who it is for\n\nThe two people.\n\n## Notes\n\nFirst.\n\n## Notes\n\nSecond.');
    const newer = text(2, '## Who It Is For\n\nThe two people.\n\n## Notes\n\nFirst.\n\n## Notes\n\nSecond, changed.');
    const comparison = compareBlueprints(older, newer, []);
    expect(comparison.sections.map((section) => [section.key, section.change])).toEqual([['who it is for#1', 'same'], ['notes#1', 'same'], ['notes#2', 'changed']]);
    expect(sides(comparison.sections[2]!.diff.segments)).toEqual({ before: 'Second.', after: 'Second, changed.' });
  });

  it('between two documents compares each block from the document, so a "##" line inside a section stays in it', () => {
    const how = (last: string): BlueprintDocument => ({ ...pantry, sections: { ...pantry.sections, how: `Spine.\n\n## Requirements\n\n${last}\n\n## Who it is for\n\nNobody new.` } });
    const comparison = compareBlueprints(doc(1, how('The server keeps one list.')), doc(2, how('Each phone keeps its own list.')), []);
    expect(comparison.same).toBe(false);
    expect(comparison.sections.filter((section) => section.change !== 'same').map((section) => [section.key, section.change])).toEqual([['how', 'changed']]);
    expect(comparison.sections.filter((section) => section.title === 'Who it is for')).toHaveLength(1);
    expect(comparisonSummary(comparison)).toBe('1 section changed.');
  });

  it('compares How it works, what Margo assumed and the ideas for later from their own lists, and the decisions alike on both sides', () => {
    const cards: BlueprintCard[] = PANTRY.cards.map((ref) => ({
      ...ref,
      status: ref.key === 'data-storage' ? 'answered' : ref.status,
      card: { question: `Card ${ref.key}?`, options: [{ id: 'shared', label: 'A shared account' }], recommendedOption: 'shared', keep: null },
      answer: ref.key === 'data-storage' ? { kind: 'option', optionId: 'shared' } : null,
      note: ref.key === 'data-storage' ? 'We both shop.' : null,
    }));
    const newer: BlueprintDocument = {
      ...pantry,
      flow: { ...pantry.flow!, steps: pantry.flow!.steps.map((step) => (step.id === 'tick' ? { ...step, title: 'They tick it off fast' } : step)) },
      assumptions: pantry.assumptions.map((assumption) => (assumption.key === 'quiet-buzz' ? { ...assumption, says: 'Your partner\'s phone stays silent.' } : assumption)),
      ideas: [...pantry.ideas, { key: 'barcodes', text: 'Scan a receipt.' }],
    };
    const comparison = compareBlueprints(doc(1, pantry), doc(2, newer), cards);
    expect(comparison.sections.map((section) => [section.key, section.change])).toEqual([
      ['flow', 'changed'], ['what', 'same'], ['who', 'same'], ['done', 'same'], ['scope', 'same'], ['how', 'same'],
      ['decisions', 'same'], ['assumed', 'changed'], ['parked', 'changed'],
    ]);
    const flow = comparison.sections[0]!;
    // Its own line and the step before it ("Then: They tick it off").
    expect(flow.diff.segments.filter((segment) => segment.kind === 'change')).toEqual([{ kind: 'change', removed: '', added: ' fast' }, { kind: 'change', removed: '', added: ' fast' }]);
    expect(sides(comparison.sections[7]!.diff.segments).after).toContain('Your partner\'s phone stays silent.');
    expect(sides(comparison.sections[8]!.diff.segments).after.endsWith('\nScan a receipt.')).toBe(true);
    expect([comparison.sections[6]!.title, sides(comparison.sections[6]!.diff.segments).after]).toEqual(['Decisions', 'Card data-storage? A shared account We both shop.']);
  });

  it('compares the build plan by its order in words and each heist: a new one is added, a changed reason is a change', () => {
    const agreed = exampleDocument(PANTRY_AGREED);
    const added = compareBlueprints(doc(1, { ...agreed, build: null }), doc(2, agreed), []);
    const build = added.sections.find((section) => section.key === 'build');
    expect([build?.title, build?.change]).toEqual(['Build plan', 'added']);
    // Compare reads in the page's order: the build plan before the sections.
    const keys = added.sections.map((section) => section.key);
    expect(keys.indexOf('build')).toBeLessThan(keys.indexOf('what'));
    expect(sides(build!.diff.segments).after).toContain('First: Shared list and Barcode scanning, at the same time.');
    const heists = agreed.build!.heists.map((heist) => (heist.key === 'quick-add' ? { ...heist, because: 'it needs both of them' } : heist));
    const changed = compareBlueprints(doc(1, agreed), doc(2, { ...agreed, build: { heists } }), []).sections.find((section) => section.key === 'build')!;
    expect(changed.change).toBe('changed');
    expect(changed.diff.segments.filter((segment) => segment.kind === 'change').map((segment) => segment.kind === 'change' && segment.added)).toEqual(['needs both of them']);
    const gone = compareBlueprints(doc(1, agreed), doc(2, { ...agreed, build: null }), []).sections.find((section) => section.key === 'build');
    expect(gone?.change).toBe('removed');
  });

  it('counts a requirement changed only when the words the page shows changed, and diffs those words', () => {
    const marked: BlueprintDocument = { ...pantry, requirements: pantry.requirements.map((requirement) => (requirement.id === 'R2' ? { ...requirement, text: 'A change made by one shows for the other **within a minute**.' } : requirement)) };
    const same = compareBlueprints(doc(1, pantry), doc(2, marked), []);
    expect(same.requirements).toEqual([]);
    expect(same.same).toBe(true);
    const reworded: BlueprintDocument = { ...marked, requirements: marked.requirements.map((requirement) => (requirement.id === 'R2' ? { ...requirement, text: 'A change made by one shows for the other **within a few seconds**.' } : requirement)) };
    const changed = compareBlueprints(doc(2, marked), doc(3, reworded), []).requirements!;
    expect(changed.map((change) => [change.id, change.change, change.before, change.after])).toEqual([
      ['R2', 'changed', 'A change made by one shows for the other within a minute.', 'A change made by one shows for the other within a few seconds.'],
    ]);
    expect(changed[0]!.diff.segments.filter((segment) => segment.kind === 'change')).toEqual([{ kind: 'change', removed: 'minute', added: 'few seconds' }]);
    // The diff is of the words shown: no Markdown marks in it.
    expect(sides(changed[0]!.diff.segments)).toEqual({ before: changed[0]!.before, after: changed[0]!.after });
    // A change to a requirement alone is a change.
    expect(comparisonSummary(compareBlueprints(doc(2, marked), doc(3, reworded), []))).toBe('Requirements: 1 changed (R2).');
    // Rewritten end to end.
    const rewritten: BlueprintDocument = { ...pantry, requirements: pantry.requirements.map((requirement) => (requirement.id === 'R1' ? { ...requirement, text: 'Every phone in the house gets its own copy, emailed nightly.' } : requirement)) };
    expect(compareBlueprints(doc(1, pantry), doc(2, rewritten), []).requirements!.map((change) => [change.id, change.size])).toEqual([['R1', 'rewritten']]);
  });

  it('compares a section too long to align word by word paragraph by paragraph, and says when even a paragraph is too long', () => {
    const paragraph = (n: number): string => `Paragraph ${n} ${'word '.repeat(100).trim()}.`;
    const many = Array.from({ length: 30 }, (_, index) => paragraph(index + 1));
    const before = many.join('\n\n');
    const after = [`${many[0]!} Edited.`, ...many.slice(1, -1), many.at(-1)!.replace('Paragraph 30', 'Paragraph thirty')].join('\n\n');
    const older: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, how: before } };
    const newer: BlueprintDocument = { ...pantry, sections: { ...pantry.sections, how: after } };
    // Too long for the word diff as a whole.
    expect(wordDiffAligns(blueprintShownText(before), blueprintShownText(after))).toBe(false);
    const how = compareBlueprints(doc(1, older), doc(2, newer), []).sections.find((section) => section.key === 'how')!;
    expect([how.change, how.size, how.whole]).toEqual(['changed', 'small', false]);
    expect(how.diff.segments.filter((segment) => segment.kind === 'change')).toEqual([
      { kind: 'change', removed: '', added: ' Edited.' },
      { kind: 'change', removed: '30', added: 'thirty' },
    ]);
    expect(sides(how.diff.segments)).toEqual({ before: blueprintShownText(before), after: blueprintShownText(after) });
    // One paragraph, edited at both ends, is shown whole: too long to compare.
    const long = `Start ${'word '.repeat(1500).trim()} end.`;
    const one = compareBlueprints(
      doc(1, { ...pantry, sections: { ...pantry.sections, how: long } }),
      doc(2, { ...pantry, sections: { ...pantry.sections, how: long.replace('Start', 'Begin').replace('end.', 'finish.') } }),
      [],
    ).sections.find((section) => section.key === 'how')!;
    expect([one.change, one.size, one.whole]).toEqual(['changed', null, true]);
    expect(one.diff.segments).toEqual([{ kind: 'change', removed: long, added: long.replace('Start', 'Begin').replace('end.', 'finish.') }]);
  });

  it('keeps the first and last paragraphs of a long section when the edits are inside them, and an insertion between two edits is a small change', () => {
    const paragraph = (n: number): string => `Paragraph ${n} ${'word '.repeat(100).trim()}.`;
    const many = Array.from({ length: 30 }, (_, index) => paragraph(index + 1));
    const before = many.join('\n\n');
    const how = (after: string): ComparedSection => compareBlueprints(
      doc(1, { ...pantry, sections: { ...pantry.sections, how: before } }),
      doc(2, { ...pantry, sections: { ...pantry.sections, how: after } }),
      [],
    ).sections.find((section) => section.key === 'how')!;
    // Edits in paragraphs 2 and 29: paragraphs 1 and 30, the same on both
    // sides, are still in the diff.
    const inner = [many[0]!, `${many[1]!} Edited.`, ...many.slice(2, 28), many[28]!.replace('Paragraph 29', 'Paragraph twenty-nine'), many[29]!].join('\n\n');
    expect(wordDiffAligns(blueprintShownText(before), blueprintShownText(inner))).toBe(false);
    const edges = how(inner);
    expect(sides(edges.diff.segments)).toEqual({ before: blueprintShownText(before), after: blueprintShownText(inner) });
    expect([edges.size, edges.whole]).toEqual(['small', false]);
    expect(edges.diff.segments[0]).toEqual({ kind: 'same', text: expect.stringMatching(/^Paragraph 1 word/u) as unknown as string });
    expect(edges.diff.segments.at(-1)).toEqual({ kind: 'same', text: expect.stringMatching(/Paragraph 30 word[^]*\.$/u) as unknown as string });
    // A paragraph added between two edits: lines only added are a change,
    // not too long to compare.
    const inserted = [`${many[0]!} Edited.`, ...many.slice(1, 15), 'A new paragraph.', ...many.slice(15, -1), many.at(-1)!.replace('Paragraph 30', 'Paragraph thirty')].join('\n\n');
    const added = how(inserted);
    expect([added.size, added.whole]).toEqual(['small', false]);
    expect(added.diff.segments).toContainEqual({ kind: 'change', removed: '', added: 'A new paragraph.\n' });
    expect(sides(added.diff.segments)).toEqual({ before: blueprintShownText(before), after: blueprintShownText(inserted) });
    // A quarter of the paragraphs reworded: some changes, measured against
    // both sides, not mostly rewritten.
    const quarter = how(many.map((text, index) => (index % 4 === 0 ? text.replace(/word/gu, 'term') : text)).join('\n\n'));
    expect([quarter.size, quarter.whole]).toEqual(['some', false]);
  });

  it('compares a long section changed in every paragraph line by line, and a hunk of unlike lengths as too long to compare', () => {
    const paragraph = (n: number): string => `Paragraph ${n}: Sam ${'word '.repeat(40).trim()} and the rest.`;
    const many = Array.from({ length: 30 }, (_, index) => paragraph(index + 1));
    const before = many.join('\n\n');
    const after = many.map((text) => text.replace('Sam', 'Alex')).join('\n\n');
    expect(wordDiffAligns(blueprintShownText(before), blueprintShownText(after))).toBe(false);
    const compare = (to: string): ComparedSection => compareBlueprints(
      doc(1, { ...pantry, sections: { ...pantry.sections, how: before } }),
      doc(2, { ...pantry, sections: { ...pantry.sections, how: to } }),
      [],
    ).sections.find((section) => section.key === 'how')!;
    const renamed = compare(after);
    expect([renamed.change, renamed.size, renamed.whole]).toEqual(['changed', 'small', false]);
    const changes = renamed.diff.segments.filter((segment) => segment.kind === 'change');
    expect(changes).toHaveLength(30);
    expect(changes.every((change) => change.kind === 'change' && change.removed === 'Sam' && change.added === 'Alex')).toBe(true);
    expect(sides(renamed.diff.segments)).toEqual({ before: blueprintShownText(before), after: blueprintShownText(after) });
    // One paragraph more on the new side, every one renamed: no pairs to
    // trust, so it is shown whole.
    const longer = `${after}\n\nOne more paragraph.`;
    const whole = compare(longer);
    expect([whole.size, whole.whole]).toEqual([null, true]);
    expect(sides(whole.diff.segments)).toEqual({ before: blueprintShownText(before), after: blueprintShownText(longer) });
  });

  it('refuses by name two revisions of different plans, the newer first, and a document that lost a requirement id', () => {
    const other: BlueprintRevision = { ...doc(1, pantry), planId: 'plan-ffffffffffff' };
    expect(() => compareBlueprints(other, doc(2, pantry), [])).toThrow(BlueprintCompareError);
    expect(() => compareBlueprints(other, doc(2, pantry), [])).toThrow('Compare sets two versions of one plan side by side');
    expect(() => compareBlueprints(doc(2, pantry), doc(1, pantry), [])).toThrow('Compare takes the older version first: 2 is not older than 1');
    expect(() => compareBlueprints(doc(2, pantry), doc(2, pantry), [])).toThrow(BlueprintCompareError);
    const lost: BlueprintDocument = { ...pantry, requirements: pantry.requirements.slice(0, 3) };
    expect(() => compareBlueprints(doc(1, pantry), doc(2, lost), [])).toThrow('version 2 has no R4, which version 1 has: a requirement id is never removed');
  });
});
