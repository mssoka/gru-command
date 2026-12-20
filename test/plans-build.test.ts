import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import {
  BlueprintDocumentError,
  blueprintMarkdown,
  BUILD_HEIST_BECAUSE_MAX_CHARS,
  BUILD_HEIST_GOAL_MAX_CHARS,
  BUILD_HEIST_TITLE_MAX_CHARS,
  BUILD_HEIST_VERIFY_MAX_CHARS,
  BUILD_MAX_AFTER,
  BUILD_MAX_COVERS,
  BUILD_MAX_HEISTS,
  blueprintShownText,
  buildPlanMarkdown,
  parseBlueprintDocument,
  type BlueprintCardRef,
  type BlueprintDocument,
} from '../src/plans/blueprint-doc.js';
import {
  BUILD_TOGETHER_NOTE,
  buildHolds,
  buildOrderLines,
  buildOrderText,
  BuildPlanError,
  buildWaves,
  markdownLiteral,
  markdownUnescape,
  markdownWithoutHeadings,
  type BuildCardRef,
} from '../src/plans/build-plan.js';
import {
  exampleDocument,
  largestBuildDocument,
  PANTRY_AGREED,
  PANTRY_BUILD,
  PLAN_EXAMPLES,
  pantryPalDocument,
} from '../web/mock/plan-examples.js';

/**
 * The build plan (#693 phase 3, docs/PLAN-ROOM.md "The build plan"): the
 * Blueprint's last block, which slices the plan into heists, says in plain
 * words which run first and which wait and why, and which of the owner's
 * questions hold which heists back.
 */

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

const requirements = [
  { id: 'R1', text: 'Both people see the same list.' },
  { id: 'R2', text: 'A change shows within a minute.' },
  { id: 'R3', text: 'It prints the list.', dropped: true },
];

/** A heist with every field it needs: `key` names it, R1 is what it builds. */
const heist = (key: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  key, title: `Heist ${key}`, goal: 'It works.', verify: 'Someone checks it.', covers: ['R1', 'R2'], ...more,
});

/** The smallest document with a build plan. */
const withBuild = (heists: readonly Record<string, unknown>[]): Record<string, unknown> => ({
  sections: { what: 'A list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.' },
  requirements,
  build: { heists },
});

/** Every problem the parser names, as `path: detail`, or [] when it takes it. */
function problems(raw: unknown, cards: readonly BlueprintCardRef[] = []): readonly string[] {
  try {
    parseBlueprintDocument(raw, { previous: null, cards, setUpFirst: false });
    return [];
  } catch (error) {
    if (!(error instanceof BlueprintDocumentError)) throw error;
    return error.problems.map((problem) => `${problem.path}: ${problem.detail}`);
  }
}

const built = (raw: unknown, cards: readonly BlueprintCardRef[] = []): BlueprintDocument => parseBlueprintDocument(raw, { previous: null, cards, setUpFirst: false });

describe('build plan: in the Blueprint document', () => {
  it('stores the build plan as the document\'s last part, and reads a revision stored before the build plan as having none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-plans-build-'));
    const db = new LedgerDb(dir);
    closes.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    const ledger = new LedgerApi(db.handle);
    const id = ledger.createPlan({ name: 'Pantry Pal' }, () => false).id;
    ledger.askPlanQuestions(id, PANTRY_AGREED.cards.map((card) => ({ key: card.key, kind: 'open', question: `What about ${card.key}?`, context: 'One line is enough.' })));
    for (const card of PANTRY_AGREED.cards) ledger.answerPlanQuestion(id, card.key, { answer: { kind: 'your-call' }, cardRevision: 1 });
    const written = ledger.recordPlanBlueprint(id, { document: PANTRY_AGREED.sent });
    const document = written.format === 2 ? written.document : null;
    expect(document).toEqual(exampleDocument(PANTRY_AGREED));
    expect(Object.keys(document ?? {}).at(-1)).toBe('build');
    expect(document?.build?.heists.map((entry) => [entry.key, entry.covers, entry.after, entry.because !== null])).toEqual([
      ['shared-list', ['R1'], [], false],
      ['barcode-scanning', ['R3'], [], false],
      ['quick-add', ['R3'], ['shared-list', 'barcode-scanning'], true],
      ['live-updates', ['R2'], ['shared-list'], true],
      ['offline-ticks', ['R4'], ['live-updates'], true],
    ]);
    // A revision stored before the build plan existed has no "build" at all.
    const older = Object.fromEntries(Object.entries(exampleDocument(PLAN_EXAMPLES[0]!)).filter(([key]) => key !== 'build'));
    const plan = ledger.createPlan({ name: 'Older plan' }, () => false).id;
    ledger.askPlanQuestions(plan, PLAN_EXAMPLES[0]!.cards.map((card) => ({ key: card.key, kind: 'open', question: `What about ${card.key}?`, context: 'One line is enough.' })));
    ledger.recordPlanBlueprint(plan, { document: PLAN_EXAMPLES[0]!.sent });
    db.handle.prepare('UPDATE plan_blueprints SET body = ? WHERE plan_id = ? AND revision = 1').run(JSON.stringify(older), plan);
    const read = ledger.getPlanBlueprint(plan, 1);
    expect(read.format === 2 && read.document.build).toBeNull();
    // Read so, the same document sent again is no change.
    expect(ledger.recordPlanBlueprint(plan, { document: PLAN_EXAMPLES[0]!.sent }).revision).toBe(1);
    expect(ledger.listPlanBlueprints(plan)).toHaveLength(1);
  });

  it('writes the build plan as the Blueprint\'s last section: the order in words, what "at the same time" means, then each heist', () => {
    const markdown = blueprintMarkdown(exampleDocument(PANTRY_AGREED), [], {});
    const section = markdown.slice(markdown.indexOf('## Build plan'));
    expect(markdown.endsWith(section)).toBe(true);
    expect(section.split('\n').slice(0, 9)).toEqual([
      '## Build plan',
      '',
      '- **First:** **Shared list** and **Barcode scanning**, at the same time.',
      '- **Then, at the same time:**',
      '  - **Quick add**, once both are merged, because it puts what you scan on the shared list.',
      '  - **Live updates**, once **Shared list** is merged, because it sends each change to the list both phones share.',
      '- **Last:** **Offline ticks**, once **Live updates** is merged, because a tick made with no signal catches up through the same updates.',
      '',
      BUILD_TOGETHER_NOTE,
    ]);
    expect(section).toContain([
      '**Quick add** · builds R3',
      '',
      'Adding something takes one scan or a few typed letters, and it lands on the shared list.',
      '',
      'Done when: One scan puts oat milk on the list both phones show.',
    ].join('\n'));
    // No build plan, no section.
    expect(blueprintMarkdown(exampleDocument(PLAN_EXAMPLES[0]!), [], {})).not.toContain('## Build plan');
  });

  it('builds every requirement that still applies, and only those, and names each heist once', () => {
    expect(problems(withBuild([heist('a', { covers: ['R1'] })]))).toEqual([
      'document.build.heists: R2 is in no heist: every requirement that still applies is built by at least one heist ("covers")',
    ]);
    // Found with the plan's other build problems, so all are fixed at once.
    expect(problems(withBuild([heist('a', { covers: ['R1', 'R9', 'R3'] }), heist('b', { covers: [] })]))).toEqual([
      'document.build.heists[0].covers[1]: R9 is not a requirement in this document',
      'document.build.heists[0].covers[2]: R3 is dropped: a heist builds only requirements that still apply',
      'document.build.heists[1].covers: names no requirement: every heist builds at least one (R1, R2, …)',
      'document.build.heists: R2 is in no heist: every requirement that still applies is built by at least one heist ("covers")',
    ]);
    expect(problems(withBuild([heist('a', { covers: ['R1', 'R9', 'R3'] }), heist('b', { covers: ['R2'] })]))).toEqual([
      'document.build.heists[0].covers[1]: R9 is not a requirement in this document',
      'document.build.heists[0].covers[2]: R3 is dropped: a heist builds only requirements that still apply',
    ]);
    expect(problems(withBuild([heist('a'), heist('a', { title: 'Other' }), heist('c', { title: 'HEIST A' })]))).toEqual([
      'document.build.heists[1].key: "a" is the key of heists[0] too: every heist has its own key',
      'document.build.heists[2].title: "HEIST A" is the title of heists[0] too: every heist has its own name, so the order can say which waits for which',
    ]);
    expect(problems(withBuild([]))).toEqual(['document.build.heists: has 0; it needs at least 1']);
    expect(problems(withBuild([heist('a', { owner: 'x' })]))).toEqual([
      'document.build.heists[0].owner: is not a field here (allowed: key, title, goal, verify, covers, after, because, profile)',
    ]);
    // Left out or null, there is no build plan.
    expect(built({ ...withBuild([]), build: null }).build).toBeNull();
  });

  it('holds every wait to another heist of the plan, with a reason, and never in a circle', () => {
    expect(problems(withBuild([heist('a'), heist('b', { after: ['a'] })]))).toEqual([
      'document.build.heists[1].because: heist "b" waits on a: say why in a few plain words, as the rest of a sentence after "because"',
    ]);
    expect(problems(withBuild([heist('a', { because: 'it is first' }), heist('b', { after: ['b', 'zzz'], because: 'it needs them' })]))).toEqual([
      'document.build.heists[0].because: heist "a" waits on nothing: leave "because" out',
      'document.build.heists[1].after[0]: heist "b" cannot wait on itself',
      'document.build.heists[1].after[1]: "zzz" is not a heist of this build plan (heists: a, b)',
    ]);
    expect(problems(withBuild([heist('a', { after: ['b'], because: 'b first' }), heist('b', { after: ['a'], because: 'a first' })]))).toEqual([
      'document.build.heists: heists wait on each other in a circle (a → b → a): one of them must go first',
    ]);
    expect(problems(withBuild([heist('a'), heist('b', { after: ['a'], because: 'Because lists belong to an account' })]))).toEqual([
      'document.build.heists[1].because: starts with "because": GC writes that word, so give only the reason ("lists belong to an account")',
    ]);
    expect(problems(withBuild([heist('a', { after: ['a', 'a'] })]))).toEqual(['document.build.heists[0].after[1]: "a" is named twice']);
  });

  it('holds the build plan to its limits by name, and takes the largest plan the limits allow, but not one character more', () => {
    const long = (count: number): string => 'x'.repeat(count);
    expect(problems(withBuild(Array.from({ length: BUILD_MAX_HEISTS + 1 }, (_, index) => heist(`h${index}`))))).toEqual([
      `document.build.heists: has ${BUILD_MAX_HEISTS + 1}; at most ${BUILD_MAX_HEISTS} are allowed`,
    ]);
    expect(problems(withBuild([heist('a', {
      title: long(BUILD_HEIST_TITLE_MAX_CHARS + 1),
      goal: long(BUILD_HEIST_GOAL_MAX_CHARS + 1),
      verify: long(BUILD_HEIST_VERIFY_MAX_CHARS + 1),
      covers: Array.from({ length: BUILD_MAX_COVERS + 1 }, (_, index) => `R${index + 1}`),
      after: Array.from({ length: BUILD_MAX_AFTER + 1 }, (_, index) => `h${index}`),
      because: long(BUILD_HEIST_BECAUSE_MAX_CHARS + 1),
    })]))).toEqual([
      `document.build.heists[0].title: must be at most ${BUILD_HEIST_TITLE_MAX_CHARS} characters (it has ${BUILD_HEIST_TITLE_MAX_CHARS + 1})`,
      `document.build.heists[0].goal: must be at most ${BUILD_HEIST_GOAL_MAX_CHARS} characters (it has ${BUILD_HEIST_GOAL_MAX_CHARS + 1})`,
      `document.build.heists[0].verify: must be at most ${BUILD_HEIST_VERIFY_MAX_CHARS} characters (it has ${BUILD_HEIST_VERIFY_MAX_CHARS + 1})`,
      `document.build.heists[0].covers: has ${BUILD_MAX_COVERS + 1}; at most ${BUILD_MAX_COVERS} are allowed`,
      `document.build.heists[0].after: has ${BUILD_MAX_AFTER + 1}; at most ${BUILD_MAX_AFTER} are allowed`,
      `document.build.heists[0].because: must be at most ${BUILD_HEIST_BECAUSE_MAX_CHARS} characters (it has ${BUILD_HEIST_BECAUSE_MAX_CHARS + 1})`,
    ]);
    expect(problems(withBuild([heist('a', { title: 'Two\nlines', goal: 'Two\nlines are fine.', verify: 'So\nhere.', because: 'one\nline' })]))).toEqual([
      'document.build.heists[0].title: must be a single line',
      'document.build.heists[0].because: must be a single line',
    ]);
    const largest = largestBuildDocument();
    const parsed = built(largest);
    expect(parsed.build?.heists).toHaveLength(BUILD_MAX_HEISTS);
    expect(parsed.build?.heists.every((entry) => entry.covers.length === BUILD_MAX_COVERS)).toBe(true);
    expect(parsed.build?.heists.filter((entry) => entry.after.length === BUILD_MAX_AFTER)).toHaveLength(BUILD_MAX_HEISTS - BUILD_MAX_AFTER);
    const sections = largest['sections'] as Record<string, string>;
    expect(problems({ ...largest, sections: { ...sections, today: `${sections['today']}x` } })).toEqual([
      'document: holds 100001 characters of text; a Blueprint holds at most 100000',
    ]);
  });
});

describe('build plan: the order in words', () => {
  it('says what runs first, what runs at the same time, and what waits for what and why', () => {
    const build = exampleDocument(PANTRY_AGREED).build!;
    expect(buildWaves(build).map((wave) => wave.heists.map((entry) => entry.key))).toEqual([
      ['shared-list', 'barcode-scanning'],
      ['quick-add', 'live-updates'],
      ['offline-ticks'],
    ]);
    expect(buildOrderText(build)).toBe([
      'First: Shared list and Barcode scanning, at the same time.',
      'Then, at the same time:',
      '- Quick add, once both are merged, because it puts what you scan on the shared list.',
      '- Live updates, once Shared list is merged, because it sends each change to the list both phones share.',
      'Last: Offline ticks, once Live updates is merged, because a tick made with no signal catches up through the same updates.',
    ].join('\n'));
    expect(buildOrderLines(build).map((line) => [line.lead, line.together, line.said])).toEqual([
      ['First', true, 'Shared list and Barcode scanning, at the same time.'],
      ['Then', true, ''],
      ['Last', false, 'Offline ticks, once Live updates is merged, because a tick made with no signal catches up through the same updates.'],
    ]);
    expect(buildOrderLines(build)[1]?.items.map((item) => item.waitsOn)).toEqual([['Shared list', 'Barcode scanning'], ['Shared list']]);
  });

  it('says "all three" only for the whole line above, names the heists otherwise, and says "Last" only after three lines or more', () => {
    const three = built(withBuild([
      heist('accounts', { title: 'Accounts' }),
      heist('lists', { title: 'Lists' }),
      heist('photos', { title: 'Photos' }),
      heist('sharing', { title: 'Sharing', after: ['photos', 'lists', 'accounts'], because: 'a shared list belongs to an account' }),
    ])).build!;
    expect(buildOrderText(three)).toBe([
      'First: Accounts, Lists and Photos, at the same time.',
      'Then: Sharing, once all three are merged, because a shared list belongs to an account.',
    ].join('\n'));
    const some = built(withBuild([
      heist('accounts', { title: 'Accounts' }),
      heist('lists', { title: 'Lists' }),
      heist('photos', { title: 'Photos' }),
      heist('sharing', { title: 'Sharing', after: ['lists', 'accounts'], because: 'a shared list belongs to an account.' }),
    ])).build!;
    expect(buildOrderText(some)).toBe([
      'First: Accounts, Lists and Photos, at the same time.',
      'Then: Sharing, once Accounts and Lists are merged, because a shared list belongs to an account.',
    ].join('\n'));
    const one = built(withBuild([heist('accounts', { title: 'Accounts' })])).build!;
    expect(buildOrderText(one)).toBe('First: Accounts.');
  });

  it('puts a heist one line after the latest heist it waits on, and names the heists it waits on unless they are exactly the line above', () => {
    const plan = built(withBuild([
      heist('accounts', { title: 'Accounts' }),
      heist('lists', { title: 'Lists', after: ['accounts'], because: 'a list belongs to an account!' }),
      heist('photos', { title: 'Photos', after: ['accounts'], because: 'whose photos are they?' }),
      // Waits on the line above and one more: named, not "both".
      heist('notes', { title: 'Notes', after: ['photos', 'accounts', 'lists'], because: 'a note sits on a list…' }),
      // Waits on half the line above: named, not "both".
      heist('tags', { title: 'Tags', after: ['lists', 'accounts'], because: 'a tag sorts a list' }),
      // Listed with the later heist first: still one line after it.
      heist('search', { title: 'Search and filter', after: ['tags', 'accounts'], because: 'it finds tags' }),
    ])).build!;
    expect(buildWaves(plan).map((wave) => wave.heists.map((entry) => entry.key))).toEqual([['accounts'], ['lists', 'photos'], ['notes', 'tags'], ['search']]);
    expect(buildOrderText(plan)).toBe([
      'First: Accounts.',
      'Then, at the same time:',
      // A line of one above: its name, never "all one". A reason that ends
      // a sentence gets no second full stop.
      '- Lists, once Accounts is merged, because a list belongs to an account!',
      '- Photos, once Accounts is merged, because whose photos are they?',
      'Then, at the same time:',
      '- Notes, once Accounts, Lists and Photos are merged, because a note sits on a list…',
      '- Tags, once Accounts and Lists are merged, because a tag sorts a list.',
      'Last: Search and filter, once Accounts and Tags are merged, because it finds tags.',
    ].join('\n'));
    // Each title is marked, so the page and the Markdown make it stand out.
    expect(buildOrderLines(plan).at(-1)?.saidParts).toEqual([
      { text: 'Search and filter', title: true }, { text: ', once ', title: false }, { text: 'Accounts', title: true }, { text: ' and ', title: false },
      { text: 'Tags', title: true }, { text: ' are merged, because it finds tags.', title: false },
    ]);
    expect(blueprintMarkdown(built(withBuild([heist('a', { title: 'Search_and*filter' }), heist('b', { title: 'Tags [new]', after: ['a'], because: 'it finds them' })])), []))
      .toContain('- **First:** **Search\\_and\\*filter**.\n- **Then:** **Tags \\[new\\]**, once **Search\\_and\\*filter** is merged, because it finds them.');
    expect(BUILD_TOGETHER_NOTE).toBe('Heists listed together may run at the same time; how many run at once depends on how many minions are free.');
  });

  it('writes titles, reasons and goals escaped, and reads them back as written: one writer, one reader', () => {
    for (const hard of ['C++ *beta*', 'Code `x`', '===', '<b>x</b> & y', 'a\\b [c] ~d~ |e| _f_']) {
      expect(markdownUnescape(markdownLiteral(hard))).toBe(hard);
      expect(markdownUnescape(markdownWithoutHeadings(hard))).toBe(hard);
    }
    expect(markdownLiteral('<b>x</b> & y')).toBe('\\<b\\>x\\</b\\> \\& y');
    const build = built(withBuild([
      heist('a', { title: 'C++ *beta*', goal: 'Fine\n===' }),
      heist('b', { title: 'Code `x`' }),
      heist('c', { title: '<b>x</b> & y', after: ['a', 'b'], because: 'it uses *both* & <i>more</i>' }),
    ])).build!;
    // Compare reads the Markdown as the page shows it.
    const shown = blueprintShownText(buildPlanMarkdown(build));
    expect(shown).toContain('First: C++ *beta* and Code `x`, at the same time.');
    expect(shown).toContain('Then: <b>x</b> & y, once both are merged, because it uses *both* & <i>more</i>.');
    expect(shown).toContain('Fine\n===\n');
    expect(shown).not.toContain('\\');
  });

  it('never lets a line of a heist\'s goal or check open a heading in the Blueprint\'s Markdown', () => {
    expect(markdownWithoutHeadings('Lists:\n## Decisions\n   # also\nText\n===\nMore\n---\n- a list item\n#hashtag')).toBe(
      'Lists:\n\\## Decisions\n   \\# also\nText\n\\===\nMore\n\\---\n- a list item\n#hashtag',
    );
    const markdown = blueprintMarkdown(built(withBuild([heist('a', { goal: 'It works.\n## Decisions', verify: 'Checked.\n# Done' })])), []);
    expect(markdown.slice(markdown.indexOf('## Build plan')).split('\n').filter((line) => line.startsWith('#'))).toEqual(['## Build plan']);
    expect(markdown).toContain('It works.\n\\## Decisions\n\nDone when: Checked.\n\\# Done');
  });

  it('refuses, by name, to order a plan the parser would refuse: a circle, or a wait on a heist it lacks', () => {
    const plain = { title: 'A', goal: 'g', verify: 'v', covers: ['R1'], because: 'why' };
    expect(() => buildWaves({ heists: [{ ...plain, key: 'a', after: ['b'] }, { ...plain, key: 'b', after: ['a'] }] }))
      .toThrow(new BuildPlanError('the build plan\'s heists wait on each other in a circle (a → b → a)'));
    expect(() => buildWaves({ heists: [{ ...plain, key: 'a', after: ['zzz'] }] }))
      .toThrow(new BuildPlanError('heist "a" waits on "zzz", which is not a heist of this build plan'));
  });
});

describe('build plan: the text of a heist', () => {
  it('stores a title, goal and reason in NFC with runs of blanks as one, and takes two titles as one name when they read the same', () => {
    const decomposed = 'Cafe\u0301 list';
    const parsed = built(withBuild([
      heist('a', { title: `  ${decomposed}  `, goal: 'One\t\tlist,  two\u00a0 phones.\nNext   line.  ' }),
      heist('b', { title: 'Shared\tlist', after: ['a'], because: 'it   needs a list' }),
    ])).build!;
    expect(parsed.heists.map((entry) => [entry.title, entry.goal, entry.because])).toEqual([
      ['Café list', 'One list, two phones.\nNext line.', null],
      ['Shared list', 'It works.', 'it needs a list'],
    ]);
    // Stored as it reads, the second of each pair is the first's name again.
    for (const [same, stored] of [['Shared  list', 'Shared list'], ['Shared\tlist', 'Shared list'], ['SHARED LIST', 'SHARED LIST'], ['Ｓhared list', 'Ｓhared list'], ['Shared\u200d list', 'Shared\u200d list']]) {
      expect(problems(withBuild([heist('a', { title: 'Shared list' }), heist('b', { title: same })]))).toEqual([
        `document.build.heists[1].title: "${stored}" is the title of heists[0] too: every heist has its own name, so the order can say which waits for which`,
      ]);
    }
    expect(problems(withBuild([heist('a', { title: decomposed }), heist('b', { title: 'Café list' })]))).toHaveLength(1);
  });

  it('refuses, by name, an invisible or text-direction character in any text the planner writes', () => {
    expect(problems(withBuild([
      heist('a', { title: 'Shared\u200b list' }),
      heist('b', { title: 'Shared list\u200f' }),
      heist('c', { title: '\u200b' }),
      heist('d', { goal: 'It works\u2066 here.', after: ['a'], because: '\u200bbecause it needs one' }),
    ]))).toEqual([
      'document.build.heists[0].title: has a zero-width space (U+200B): invisible and text-direction characters change what the owner reads, so leave it out',
      'document.build.heists[1].title: has a right-to-left mark (U+200F): invisible and text-direction characters change what the owner reads, so leave it out',
      'document.build.heists[2].title: has a zero-width space (U+200B): invisible and text-direction characters change what the owner reads, so leave it out',
      'document.build.heists[3].goal: has a text-direction control (U+2066): invisible and text-direction characters change what the owner reads, so leave it out',
      'document.build.heists[3].because: has a zero-width space (U+200B): invisible and text-direction characters change what the owner reads, so leave it out',
    ]);
    // The rest of the Blueprint too, and the cards she writes; the owner's
    // own words are theirs.
    expect(problems({ ...withBuild([heist('a')]), requirements: [{ id: 'R1', text: 'Both\u200e see it.' }, { id: 'R2', text: 'Fast.' }] })).toEqual([
      'document.requirements[0].text: has a left-to-right mark (U+200E): invisible and text-direction characters change what the owner reads, so leave it out',
    ]);
    // What real text needs stays: a soft hyphen is taken out, Arabic number
    // signs show, and a flag's tags make the flag; tags elsewhere can hide
    // text.
    const scotland = '\u{1f3f4}\u{e0067}\u{e0062}\u{e0073}\u{e0063}\u{e0074}\u{e007f}';
    const kept = built({ ...withBuild([heist('a', { title: `Lists ${scotland}`, goal: 'Prices in \u0600١٢ work.' })]), requirements: [{ id: 'R1', text: 'Both\u00ad see it.' }, { id: 'R2', text: 'Fast.' }] });
    expect([kept.requirements[0]!.text, kept.build!.heists[0]!.title, kept.build!.heists[0]!.goal]).toEqual(['Both see it.', `Lists ${scotland}`, 'Prices in \u0600١٢ work.']);
    expect(problems(withBuild([heist('a', { title: 'Lists\u{e0067}\u{e0062}' }), heist('b', { title: 'Tags \u{1f3f4}\u{e007f}' })]))).toEqual([
      'document.build.heists[0].title: has an invisible character (U+E0067): invisible and text-direction characters change what the owner reads, so leave it out',
      'document.build.heists[1].title: has an invisible character (U+E007F): invisible and text-direction characters change what the owner reads, so leave it out',
    ]);
    const dir = mkdtempSync(join(tmpdir(), 'gru-plans-build-'));
    const db = new LedgerDb(dir);
    closes.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
    const ledger = new LedgerApi(db.handle);
    const id = ledger.createPlan({ name: 'Pantry Pal' }, () => false).id;
    expect(() => ledger.askPlanQuestions(id, [{ key: 'k', kind: 'open', question: 'Where\u200b does it live?', context: 'One line.' }]))
      .toThrow('question "k" question has a zero-width space (U+200B): invisible and text-direction characters change what the owner reads, so leave it out');
    ledger.askPlanQuestions(id, [{ key: 'k', kind: 'open', question: 'Where does it live? 👨‍👩‍👧', context: 'One line.' }]);
    expect(ledger.answerPlanQuestion(id, 'k', { answer: { kind: 'text', text: 'Pasted\u200b text' }, cardRevision: 1 }).answer).toEqual({ kind: 'text', text: 'Pasted\u200b text' });
  });

  it('refuses a title with no letter or digit, or that ends in punctuation, and a reason that starts with "because" however it is written', () => {
    expect(problems(withBuild([heist('a', { title: '\u200d' }), heist('b', { title: '***' }), heist('c', { title: 'Lists؟' }), heist('d', { title: 'قوائم، ' }), heist('e', { title: '3D view' })]))).toEqual([
      'document.build.heists[0].title: has no letter or digit: a title is a name the owner reads in the order',
      'document.build.heists[1].title: has no letter or digit: a title is a name the owner reads in the order',
      'document.build.heists[2].title: ends in "؟": a title is a name, not a sentence, so leave it off',
      'document.build.heists[3].title: ends in "،": a title is a name, not a sentence, so leave it off',
    ]);
    expect(problems(withBuild([
      heist('a', { title: 'Accounts.' }),
      heist('b', { title: 'Lists:' }),
      heist('c', { title: 'Search and filter, shared' , after: ['a'], because: 'because, it needs one' }),
      heist('d', { title: 'Photos?', after: ['a'], because: 'Because it needs one' }),
    ]))).toEqual([
      'document.build.heists[0].title: ends in ".": a title is a name, not a sentence, so leave it off',
      'document.build.heists[1].title: ends in ":": a title is a name, not a sentence, so leave it off',
      'document.build.heists[2].because: starts with "because": GC writes that word, so give only the reason ("lists belong to an account")',
      'document.build.heists[3].title: ends in "?": a title is a name, not a sentence, so leave it off',
      'document.build.heists[3].because: starts with "because": GC writes that word, so give only the reason ("lists belong to an account")',
    ]);
  });

  it('refuses a heist that waits on itself as that, not as a circle', () => {
    expect(problems(withBuild([heist('a', { after: ['a'], because: 'it loops' })]))).toEqual([
      'document.build.heists[0].after[0]: heist "a" cannot wait on itself',
    ]);
  });

  it('refuses an agreed Blueprint without its build plan, saying what to add; a draft needs none', () => {
    const { build: _, ...bare } = withBuild([heist('a')]);
    expect(problems(bare)).toEqual([]);
    expect(problems({ ...bare, shape: 'agreed' })).toEqual([
      'document.build: is missing: an "agreed" Blueprint is built from, so it carries its build plan. Add "build": {"heists": [...]}, each heist with key, title, goal, verify and covers, so every requirement that still applies is built (roles/margo.md, "The build plan")',
    ]);
    expect(problems({ ...bare, shape: 'agreed', requirements: [] })).toEqual([
      'document.build: is missing: an "agreed" Blueprint is built from, so it carries its build plan. Write the requirements first, then add "build": {"heists": [...]}, each heist with key, title, goal, verify and covers, so every requirement that still applies is built (roles/margo.md, "The build plan")',
    ]);
    expect(problems({ ...bare, shape: 'agreed', build: { heists: [heist('a')] } })).toEqual([]);
  });
});

describe('build plan: what holds it back', () => {
  const cards = (open: Record<string, 'open' | 'answered' | 'withdrawn'>, changed: readonly string[] = []): BuildCardRef[] =>
    Object.entries(open).map(([key, status]) => ({ key, status, changedSinceBlueprint: changed.includes(key) }));

  it('a question that waits holds the heists that build what its dashed steps name', () => {
    const drafting = built({ ...pantryPalDocument(), build: PANTRY_BUILD }, [{ key: 'data-storage', status: 'open' }, { key: 'sign-in', status: 'open' }]);
    expect(buildHolds(drafting, cards({ 'data-storage': 'open', 'sign-in': 'open' }))).toEqual([
      { key: 'data-storage', reason: 'waiting', steps: [{ id: 'save', title: 'It goes on the shared list' }], wholePlan: false, heists: ['shared-list'] },
      { key: 'sign-in', reason: 'waiting', steps: [{ id: 'add', title: 'You add oat milk' }], wholePlan: false, heists: ['barcode-scanning', 'quick-add'] },
    ]);
    // Answered after the version, which drew its step dashed: it holds the
    // same heists until she redraws it, as a first answer, not a change.
    // An answer that reads as one the version knew holds them too while its
    // step is still dashed: a dashed step is never handed over (#787).
    expect(buildHolds(drafting, cards({ 'data-storage': 'answered', 'sign-in': 'answered' }, ['sign-in']))).toEqual([
      { key: 'data-storage', reason: 'newer', steps: [{ id: 'save', title: 'It goes on the shared list' }], wholePlan: false, heists: ['shared-list'] },
      { key: 'sign-in', reason: 'newer', steps: [{ id: 'add', title: 'You add oat milk' }], wholePlan: false, heists: ['barcode-scanning', 'quick-add'] },
    ]);
    // A question no step rests on may change anything: it holds every heist.
    expect(buildHolds(drafting, cards({ colour: 'open' }))).toEqual([
      { key: 'colour', reason: 'waiting', steps: [], wholePlan: true, heists: ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'] },
    ]);
    expect(buildHolds(exampleDocument(PLAN_EXAMPLES[0]!), cards({ 'data-storage': 'open' }))).toEqual([]);
  });

  it('an answer changed since the version holds what was drawn from it; one it was drawn from, or a withdrawn card, holds nothing', () => {
    const agreed = exampleDocument(PANTRY_AGREED);
    expect(buildHolds(agreed, cards({ 'data-storage': 'answered', 'sign-in': 'answered', gone: 'withdrawn' }))).toEqual([]);
    expect(buildHolds(agreed, cards({ 'data-storage': 'answered', 'sign-in': 'answered' }, ['data-storage']))).toEqual([
      { key: 'data-storage', reason: 'newer', steps: [{ id: 'save', title: 'It goes on the shared list' }], wholePlan: false, heists: ['shared-list'] },
    ]);
    // A step drawn from it that names no requirement: nothing says what it
    // decides, so it holds every heist.
    const flow = agreed.flow!;
    const vague: BlueprintDocument = { ...agreed, flow: { ...flow, steps: flow.steps.map((step) => (step.id === 'server' ? { ...step, decidedBy: ['data-storage'] } : step)) } };
    expect(buildHolds(vague, cards({ 'data-storage': 'answered' }, ['data-storage']))).toEqual([
      {
        key: 'data-storage', reason: 'newer', wholePlan: true,
        steps: [{ id: 'save', title: 'It goes on the shared list' }, { id: 'server', title: 'A small server keeps the list' }],
        heists: ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'],
      },
    ]);
  });
});

describe('build plan: what holds it back, at its edges', () => {
  const cards = (open: Record<string, 'open' | 'answered'>): BuildCardRef[] =>
    Object.entries(open).map(([key, status]) => ({ key, status, changedSinceBlueprint: false }));
  const drafting = (): BlueprintDocument => built({ ...pantryPalDocument(), build: PANTRY_BUILD }, [{ key: 'data-storage', status: 'open' }, { key: 'sign-in', status: 'open' }]);

  it('holds a heist that builds any requirement a waiting step names, not only one that builds nothing else', () => {
    const doc = drafting();
    const wide: BlueprintDocument = { ...doc, build: { heists: doc.build!.heists.map((entry) => (entry.key === 'shared-list' ? { ...entry, covers: ['R1', 'R2'] } : entry)) } };
    expect(buildHolds(wide, cards({ 'data-storage': 'open' }))).toEqual([
      { key: 'data-storage', reason: 'waiting', steps: [{ id: 'save', title: 'It goes on the shared list' }], wholePlan: false, heists: ['shared-list'] },
    ]);
  });

  it('says nothing of a question whose steps name only requirements no heist builds', () => {
    const doc = drafting();
    const requirements = [...doc.requirements, { id: 'R5', text: 'It prints the list.', dropped: true }];
    const steps = doc.flow!.steps.map((step) => (step.id === 'add' ? { ...step, requirements: ['R5'] } : step));
    // Sign-in's step names only R5, so it holds nothing; Where the list
    // lives holds Shared list by its step still dashed (#787).
    expect(buildHolds({ ...doc, requirements, flow: { ...doc.flow!, steps } }, cards({ 'data-storage': 'answered', 'sign-in': 'open' }))).toEqual([
      { key: 'data-storage', reason: 'newer', steps: [{ id: 'save', title: 'It goes on the shared list' }], wholePlan: false, heists: ['shared-list'] },
    ]);
  });
});

describe('build plan: Margo\'s role', () => {
  it('takes the build plan example in roles/margo.md as it is written there, with the Blueprint example above it', () => {
    const role = readFileSync(join(import.meta.dirname, '..', 'roles', 'margo.md'), 'utf-8');
    const blocks = [...role.matchAll(/```json\n([\s\S]*?)\n```/gu)].map((match) => JSON.parse(match[1]!) as Record<string, unknown>);
    const blueprint = blocks[0]!;
    const build = blocks.find((block) => 'heists' in block);
    expect(build).toBeDefined();
    const parsed = built({ ...blueprint, build }, [{ key: 'data-storage', status: 'open' }, { key: 'sign-in', status: 'answered' }]);
    expect(buildOrderText(parsed.build!).split('\n')[0]).toMatch(/^First: /u);
    expect(parsed.build!.heists.some((entry) => entry.after.length > 0)).toBe(true);
  });
});
