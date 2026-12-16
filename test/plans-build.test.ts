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
    parseBlueprintDocument(raw, { previous: null, cards });
    return [];
  } catch (error) {
    if (!(error instanceof BlueprintDocumentError)) throw error;
    return error.problems.map((problem) => `${problem.path}: ${problem.detail}`);
  }
}

const built = (raw: unknown, cards: readonly BlueprintCardRef[] = []): BlueprintDocument => parseBlueprintDocument(raw, { previous: null, cards });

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
      '- **First:** Shared list and Barcode scanning, at the same time.',
      '- **Then, at the same time:**',
      '  - Quick add, once both are merged, because it puts what you scan on the shared list.',
      '  - Live updates, once Shared list is merged, because it sends each change to the list both phones share.',
      '- **Last:** Offline ticks, once Live updates is merged, because a tick made with no signal catches up through the same updates.',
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
    expect(problems(withBuild([heist('a', { covers: ['R1', 'R9', 'R3'] }), heist('b', { covers: [] })]))).toEqual([
      'document.build.heists[1].covers: names no requirement: every heist builds at least one (R1, R2, …)',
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
      'document.build.heists[0].owner: is not a field here (allowed: key, title, goal, verify, covers, after, because)',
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

  it('refuses, by name, to order a plan the parser would refuse: a circle, or a wait on a heist it lacks', () => {
    const plain = { title: 'A', goal: 'g', verify: 'v', covers: ['R1'], because: 'why' };
    expect(() => buildWaves({ heists: [{ ...plain, key: 'a', after: ['b'] }, { ...plain, key: 'b', after: ['a'] }] }))
      .toThrow(new BuildPlanError('the build plan\'s heists wait on each other in a circle (a → b → a)'));
    expect(() => buildWaves({ heists: [{ ...plain, key: 'a', after: ['zzz'] }] }))
      .toThrow(new BuildPlanError('heist "a" waits on "zzz", which is not a heist of this build plan'));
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
    expect(buildHolds(drafting, cards({ 'data-storage': 'answered', 'sign-in': 'answered' }, ['sign-in']))).toEqual([
      { key: 'sign-in', reason: 'answered', steps: [{ id: 'add', title: 'You add oat milk' }], wholePlan: false, heists: ['barcode-scanning', 'quick-add'] },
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
      { key: 'data-storage', reason: 'changed', steps: [{ id: 'save', title: 'It goes on the shared list' }], wholePlan: false, heists: ['shared-list'] },
    ]);
    // A step drawn from it that names no requirement: nothing says what it
    // decides, so it holds every heist.
    const flow = agreed.flow!;
    const vague: BlueprintDocument = { ...agreed, flow: { ...flow, steps: flow.steps.map((step) => (step.id === 'server' ? { ...step, decidedBy: ['data-storage'] } : step)) } };
    expect(buildHolds(vague, cards({ 'data-storage': 'answered' }, ['data-storage']))).toEqual([
      {
        key: 'data-storage', reason: 'changed', wholePlan: true,
        steps: [{ id: 'save', title: 'It goes on the shared list' }, { id: 'server', title: 'A small server keeps the list' }],
        heists: ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'],
      },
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
