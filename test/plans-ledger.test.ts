import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus, type BusEvent } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import {
  MAX_OPEN_PLAN_QUESTIONS,
  MAX_PLAN_QUESTION_BATCH,
  parsePlanCreate,
  parsePlanQuestion,
  parsePlanQuestions,
  PLAN_BLUEPRINT_MAX_CHARS,
  PlanError,
} from '../src/ledger/plans.js';
import {
  BLUEPRINT_SECTION_MAX_CHARS,
  blueprintMarkdown,
  parseBlueprintDocument,
  revisionMarkdown,
  type BlueprintProblem,
} from '../src/plans/blueprint-doc.js';
import { changedSinceRead } from '../src/plans/planner.js';
import { exampleDocument, PLAN_EXAMPLES } from '../web/mock/plan-examples.js';

/**
 * Plan room storage (#693, docs/PLAN-ROOM.md): a plan, its Blueprint
 * revisions and the question deck, with the rules the storage enforces
 * (never asked twice, an answer names the wording it saw, a short deck,
 * plain words on the card face).
 */

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

const managed = (name: string): boolean => name === 'pantry';
const at = (minute: number): string => `2026-12-13T10:${String(minute).padStart(2, '0')}:00.000Z`;

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gru-plans-ledger-'));
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const events: BusEvent[] = [];
  bus.subscribe((event) => { if (event.kind.startsWith('plan.')) events.push(event); });
  const ledger = new LedgerApi(db.handle, { bus });
  closes.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const kinds = (): string[] => events.map((event) => event.kind);
  const last = (): [string, unknown] => [events.at(-1)?.kind ?? '', events.at(-1)?.payload];
  const start = (name = 'Pantry Pal', now?: string): string => ledger.createPlan({ name }, managed, now).id;
  const answer = (id: string, key: string, value: unknown, more: Record<string, unknown> = {}) =>
    ledger.answerPlanQuestion(id, key, { answer: value, cardRevision: 1, ...more });
  return { db, ledger, events, kinds, last, start, answer };
}

const optionsCard = (key: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  key,
  kind: 'options',
  question: 'Where does the list live?',
  context: 'Both of you need the same list on two phones.',
  tag: 'hard to undo later',
  options: [
    { id: 'shared-account', label: 'A shared account', consequence: 'Both phones always agree. Needs a small server.' },
    { id: 'on-phone', label: 'On each phone', consequence: 'No server. The list can be hours out of date.' },
  ],
  recommendedOption: 'shared-account',
  recommendation: 'A shared account: the only one that keeps both phones in step.',
  ...extra,
});
const keepCard = (key: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  key, kind: 'keep', question: 'Keep it as a web app?', context: 'It works on both phones today.', keep: 'A web app', ...extra,
});
const openCard = (key: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  key, kind: 'open', question: 'Is there anything this must never do?', context: 'One line is enough.', ...extra,
});

/** The smallest Blueprint document: the four sections every one has. */
const doc = (what = 'Two people, one list.', more: Record<string, unknown> = {}): Record<string, unknown> => ({
  sections: { what, who: 'Two people.', done: 'No doubles.', scope: 'The list.' },
  ...more,
});

/** What an agreed Blueprint carries besides its shape: a requirement and the
 * build plan that builds it. */
const AGREED = {
  shape: 'agreed',
  requirements: [{ id: 'R1', text: 'One list.' }],
  build: { heists: [{ key: 'list', title: 'One list', goal: 'One list for both.', verify: 'Both phones show it.', covers: ['R1'] }] },
} as const;

function refusal(run: () => unknown): PlanError {
  try {
    run();
  } catch (error) {
    if (error instanceof PlanError) return error;
    throw error;
  }
  throw new Error('expected a PlanError, and nothing was refused');
}

/** A refused document's problems, each with its path. */
function problems(run: () => unknown): readonly BlueprintProblem[] {
  const refused = refusal(run);
  expect([refused.code, refused.message.split('\n').slice(1)]).toEqual(['plan_invalid', refused.problems.map((problem) => `- ${problem.path}: ${problem.detail}`)]);
  return refused.problems;
}

describe('plans: the plan and its Blueprint', () => {
  it('starts a plan in planning with no Blueprint and no questions, and lists it', () => {
    const { ledger, events } = fixture();
    const plan = ledger.createPlan({ name: '  Pantry Pal  ', repo: 'pantry' }, managed, at(0));
    expect(plan).toEqual({ id: plan.id, name: 'Pantry Pal', repo: 'pantry', status: 'planning', blueprintRevision: 0, createdAt: at(0), updatedAt: at(0) });
    expect(plan.id).toMatch(/^plan-[0-9a-f]{12}$/);
    expect(ledger.getPlanView(plan.id)).toEqual({ plan, blueprint: null, questions: [], marks: [], notes: [], unreadableNotes: 0, helpers: [], unreadableHelpers: 0, research: [], unreadableResearch: 0, pictures: [] });
    expect(ledger.listPlans()).toEqual([{ ...plan, openQuestions: 0, oldestWaitingAt: null, shape: null }]);
    expect(events.map((event) => [event.kind, event.payload])).toEqual([
      ['plan.created', { planId: plan.id, name: 'Pantry Pal', repo: 'pantry' }],
    ]);
  });

  it('keeps the Blueprint as numbered revisions, earlier ones included, and treats the same document as no change', () => {
    const { db, ledger, events, start } = fixture();
    const id = start();
    const first = ledger.recordPlanBlueprint(id, { document: doc('Who it is for.\r\nTwo people.\n') }, at(1));
    const stored = { shape: 'drafting', sections: { what: 'Who it is for.\nTwo people.', who: 'Two people.', done: 'No doubles.', scope: 'The list.', today: null, how: null }, requirements: [], assumptions: [], ideas: [], flow: null, build: null };
    expect(first).toEqual({ planId: id, revision: 1, createdAt: at(1), format: 2, document: stored });
    // The same document, spelled with its defaults or without, is no change.
    expect(ledger.recordPlanBlueprint(id, { document: stored }, at(2))).toEqual(first);
    const second = ledger.recordPlanBlueprint(id, { document: doc('Two people, one list.') }, at(3));
    expect(second.revision).toBe(2);
    const view = ledger.getPlanView(id);
    expect([view.plan.blueprintRevision, view.blueprint?.format === 2 && view.blueprint.document.sections.what]).toEqual([2, 'Two people, one list.']);
    expect(db.handle.prepare('SELECT revision, format, created_at FROM plan_blueprints WHERE plan_id = ? ORDER BY revision').all(id)).toEqual([
      { revision: 1, format: 2, created_at: at(1) },
      { revision: 2, format: 2, created_at: at(3) },
    ]);
    expect(ledger.listPlanBlueprints(id)).toEqual([{ revision: 1, createdAt: at(1), format: 2 }, { revision: 2, createdAt: at(3), format: 2 }]);
    expect(ledger.getPlanBlueprint(id, 1)).toEqual(first);
    expect(events.filter((event) => event.kind === 'plan.blueprint').map((event) => event.payload)).toEqual([
      { planId: id, revision: 1, format: 2, shape: 'drafting', chars: JSON.stringify(stored).length },
      { planId: id, revision: 2, format: 2, shape: 'drafting', chars: JSON.stringify(second.format === 2 ? second.document : null).length },
    ]);
    const missing = refusal(() => ledger.getPlanBlueprint(id, 3));
    expect([missing.code, missing.status, missing.message]).toEqual(['blueprint_not_found', 404, `plan "${id}" has no Blueprint revision 3; its revisions are 1 to 2`]);
    const none = refusal(() => ledger.getPlanBlueprint(start('Empty'), 1));
    expect(none.message).toMatch(/has no Blueprint yet$/u);
  });

  it('takes a Blueprint full of identifiers and refuses a request that is not a document, or blank, oversized or hidden-character text', () => {
    const { ledger, start } = fixture();
    const id = start();
    const technical = `See src/ledger/plans.ts and /var/data/app, set MAX_ITEMS, base ${'a'.repeat(40)}, branch refs/heads/main.\n\tA tab is fine.`;
    const written = ledger.recordPlanBlueprint(id, { document: doc(technical) });
    expect(written.format === 2 && written.document.sections.what).toBe(technical);
    const envelope: [string, unknown][] = [
      ['a Blueprint is written as a document now, {"document": {...}}, not as Markdown in "body": roles/margo.md ("The Blueprint\'s shape") shows every field', { body: '# Pantry Pal' }],
      ['a Blueprint is written as a document now, {"document": {...}}, not as Markdown in "body": roles/margo.md ("The Blueprint\'s shape") shows every field', { body: '# Pantry Pal', document: doc('x') }],
      ['blueprint document is missing: send {"document": {...}} as roles/margo.md shows', {}],
      ['blueprint has an unknown field "expectedRevision" (allowed: document)', { document: doc('x'), expectedRevision: 1 }],
      ['blueprint must be an object', 'just text'],
    ];
    for (const [message, value] of envelope) {
      const refused = refusal(() => ledger.recordPlanBlueprint(id, value));
      expect([refused.code, refused.status, refused.message, refused.problems]).toEqual(['plan_invalid', 400, message, []]);
    }
    const sections: [string, unknown][] = [
      ['must be at most 20000 characters (it has 20001)', 'x'.repeat(20_001)],
      ['must not be blank', ' \n '],
      ['must be a string', 42],
      ['must not contain control or text-direction characters', `bell${String.fromCharCode(7)}`],
      ['must not contain control or text-direction characters', `del${String.fromCharCode(0x7f)}`],
      ['must not contain control or text-direction characters', 'bare\rreturn'],
      ['has a text-direction control (U+202E): invisible and text-direction characters change what the owner reads, so leave it out', `flipped${String.fromCodePoint(0x202e)}text`],
      ['has a combining grapheme joiner (U+034F): invisible and text-direction characters change what the owner reads, so leave it out', 'word\u034fword'],
      ['has a Hangul filler (U+3164): invisible and text-direction characters change what the owner reads, so leave it out', 'word\u3164word'],
      ['has a blank Braille pattern (U+2800): invisible and text-direction characters change what the owner reads, so leave it out', 'word\u2800word'],
    ];
    for (const [detail, what] of sections) {
      expect(problems(() => ledger.recordPlanBlueprint(id, { document: doc(what as string) }))).toEqual([{ path: 'document.sections.what', detail }]);
    }
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: { sections: { what: 'x' } } }))).toEqual([
      { path: 'document.sections.who', detail: 'must be a string' },
      { path: 'document.sections.done', detail: 'must be a string' },
      { path: 'document.sections.scope', detail: 'must be a string' },
    ]);
    // Six full sections are more text than a Blueprint holds.
    const full = 'x'.repeat(BLUEPRINT_SECTION_MAX_CHARS);
    const six = { sections: { what: full, who: full, done: full, scope: full, today: full, how: full } };
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: six }))).toEqual([
      { path: 'document', detail: `holds 120000 characters of text; a Blueprint holds at most ${PLAN_BLUEPRINT_MAX_CHARS}` },
    ]);
    expect(ledger.getPlanView(id).plan.blueprintRevision).toBe(1);
  });

  it('lists plans newest change first, and only a real change moves a plan up', () => {
    const { ledger, start } = fixture();
    const a = start('Plan A', at(1));
    const b = start('Plan B', at(2));
    const order = (): [string, string, number][] => ledger.listPlans().map((plan) => [plan.name, plan.updatedAt, plan.openQuestions]);
    expect(order()).toEqual([['Plan B', at(2), 0], ['Plan A', at(1), 0]]);
    ledger.askPlanQuestions(a, [openCard('q')], at(3));
    expect(order()).toEqual([['Plan A', at(3), 1], ['Plan B', at(2), 0]]);
    ledger.askPlanQuestions(a, [openCard('q')], at(4));
    expect(order()[0]).toEqual(['Plan A', at(3), 1]);
    ledger.recordPlanBlueprint(b, { document: doc('B') }, at(5));
    ledger.recordPlanBlueprint(b, { document: doc('B') }, at(6));
    expect(order()).toEqual([['Plan B', at(5), 0], ['Plan A', at(3), 1]]);
    ledger.parkPlanQuestion(a, 'q', at(7));
    expect(order()[0]).toEqual(['Plan A', at(7), 1]);
    ledger.askPlanQuestions(b, [openCard('w'), keepCard('k')], at(8));
    ledger.withdrawPlanQuestion(b, 'w', at(9));
    ledger.withdrawPlanQuestion(b, 'w', at(10));
    expect(order()[0]).toEqual(['Plan B', at(9), 1]);
    const text = { answer: { kind: 'text', text: 'never share' }, cardRevision: 1 };
    ledger.answerPlanQuestion(a, 'q', text, 'owner', at(11));
    ledger.answerPlanQuestion(a, 'q', text, 'owner', at(12));
    expect(order()[0]).toEqual(['Plan A', at(11), 0]);
    ledger.askPlanQuestions(b, [keepCard('k', { keep: 'A phone app' })], at(13));
    expect(order()[0]).toEqual(['Plan B', at(13), 1]);
    ledger.askPlanQuestions(a, [openCard('q2')], at(14));
    ledger.archivePlan(b, at(15));
    ledger.archivePlan(b, at(16));
    expect(order()).toEqual([['Plan B', at(15), 0], ['Plan A', at(14), 1]]);
    expect(ledger.listPlans()[0]?.status).toBe('archived');
    expect(ledger.getPlanView(b).questions.map((question) => question.status)).toEqual(['withdrawn', 'open']);
  });

  it('archives a plan once, and an archived plan refuses every change', () => {
    const { ledger, events, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [openCard('never')]);
    expect(ledger.archivePlan(id).status).toBe('archived');
    expect(ledger.archivePlan(id).status).toBe('archived');
    expect(events.filter((event) => event.kind === 'plan.archived').map((event) => event.payload)).toEqual([{ planId: id }]);
    const writes = [
      () => ledger.recordPlanBlueprint(id, { document: doc('late') }),
      () => ledger.recordPlanBlueprint(id, {}),
      () => ledger.keepPlanAssumption(id, 'k', { revision: 1 }),
      () => ledger.starPlanIdea(id, 'i', { starred: true }),
      () => ledger.askPlanQuestions(id, [keepCard('web')]),
      () => ledger.askPlanQuestions(id, 'not a list'),
      () => ledger.answerPlanQuestion(id, 'never', { answer: { kind: 'your-call' }, cardRevision: 1 }),
      () => ledger.parkPlanQuestion(id, 'never'),
      () => ledger.withdrawPlanQuestion(id, 'never'),
    ];
    for (const write of writes) {
      const refused = refusal(write);
      expect([refused.code, refused.status, refused.message]).toEqual(['plan_archived', 409, 'plan "Pantry Pal" is archived and takes no more changes']);
    }
    expect(ledger.getPlanView(id).questions[0]?.status).toBe('open');
  });

  it('names a plan or a question that does not exist', () => {
    const { ledger, start } = fixture();
    const id = start();
    const missing = 'plan-000000000000';
    const onMissingPlan = [
      () => ledger.getPlanView(missing),
      () => ledger.archivePlan(missing),
      () => ledger.recordPlanBlueprint(missing, { document: doc('x') }),
      () => ledger.recordPlanBlueprint(missing, {}),
      () => ledger.listPlanBlueprints(missing),
      () => ledger.getPlanBlueprint(missing, 1),
      () => ledger.keepPlanAssumption(missing, 'k', {}),
      () => ledger.starPlanIdea(missing, 'i', {}),
      () => ledger.askPlanQuestions(missing, [openCard('q')]),
      () => ledger.askPlanQuestions(missing, []),
      () => ledger.answerPlanQuestion(missing, 'q', { answer: { kind: 'your-call' }, cardRevision: 1 }),
    ];
    for (const run of onMissingPlan) {
      const refused = refusal(run);
      expect([refused.code, refused.status, refused.message]).toEqual(['plan_not_found', 404, 'plan "plan-000000000000" not found']);
    }
    const onMissingQuestion = [
      () => ledger.answerPlanQuestion(id, 'missing', { answer: { kind: 'your-call' }, cardRevision: 1 }),
      () => ledger.parkPlanQuestion(id, 'missing'),
      () => ledger.withdrawPlanQuestion(id, 'missing'),
    ];
    for (const run of onMissingQuestion) {
      const refused = refusal(run);
      expect([refused.code, refused.status, refused.message]).toEqual(['question_not_found', 404, `plan "${id}" has no question "missing"`]);
    }
  });

  it('refuses to read a row whose status this build does not know', () => {
    const { db, ledger, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [openCard('q')]);
    db.handle.prepare(`UPDATE plan_questions SET status = 'snoozed' WHERE plan_id = ?`).run(id);
    expect(() => ledger.getPlanView(id)).toThrow('plan_questions row has unknown status "snoozed"');
    db.handle.prepare(`UPDATE plans SET status = 'building' WHERE id = ?`).run(id);
    expect(() => ledger.listPlans()).toThrow('plans row has unknown status "building"');
  });
});

describe('plans: the question deck', () => {
  it('asks cards in order, one event each, and a repeated identical batch changes nothing', () => {
    const { ledger, events, kinds, start } = fixture();
    const id = start();
    const batch = [optionsCard('data-storage'), keepCard('web'), openCard('never')];
    const asked = ledger.askPlanQuestions(id, batch, at(2));
    expect(asked.map((question) => [question.key, question.seq, question.status, question.cardRevision, question.card.kind, question.askedAt])).toEqual([
      ['data-storage', 1, 'open', 1, 'options', at(2)], ['web', 2, 'open', 1, 'keep', at(2)], ['never', 3, 'open', 1, 'open', at(2)],
    ]);
    expect(asked[0]?.card).toMatchObject({ recommendedOption: 'shared-account', tag: 'hard to undo later', keep: null });
    expect(asked[1]?.card).toEqual({
      kind: 'keep', question: 'Keep it as a web app?', context: 'It works on both phones today.', tag: null, recommendation: null,
      options: [], recommendedOption: null, keep: 'A web app',
    });
    expect(events.filter((event) => event.kind === 'plan.question.asked').map((event) => event.payload)).toEqual([
      { planId: id, key: 'data-storage', kind: 'options', cardRevision: 1 },
      { planId: id, key: 'web', kind: 'keep', cardRevision: 1 },
      { planId: id, key: 'never', kind: 'open', cardRevision: 1 },
    ]);
    const before = kinds().length;
    expect(ledger.askPlanQuestions(id, batch, at(3))).toEqual(asked);
    expect(kinds()).toHaveLength(before);
    expect(ledger.listPlans()[0]).toMatchObject({ openQuestions: 3, updatedAt: at(2) });
    const other = start('Another plan');
    expect(ledger.askPlanQuestions(other, [openCard('never')])[0]).toMatchObject({ planId: other, key: 'never', seq: 1 });
    expect(ledger.getPlanView(id).questions).toHaveLength(3);
  });

  it('gives an unanswered key its new wording: same place, one revision on, back in the deck', () => {
    const { ledger, last, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data'), keepCard('web')]);
    ledger.parkPlanQuestion(id, 'data');
    const [revised] = ledger.askPlanQuestions(id, [optionsCard('data', { question: 'Where should the shared list live?' })]);
    expect(revised).toMatchObject({ key: 'data', seq: 1, status: 'open', cardRevision: 2, parkedAt: null });
    expect(revised?.card.question).toBe('Where should the shared list live?');
    expect(last()).toEqual(['plan.question.revised', { planId: id, key: 'data', kind: 'options', cardRevision: 2 }]);
  });

  it('refuses an answer to a wording the card no longer has, and records nothing', () => {
    const { ledger, kinds, start, answer } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data')]);
    const swapped = optionsCard('data', {
      options: [
        { id: 'shared-account', label: 'On each phone', consequence: 'No server.' },
        { id: 'on-phone', label: 'A shared account', consequence: 'Needs a small server.' },
      ],
    });
    ledger.askPlanQuestions(id, [swapped]);
    const before = kinds().length;
    for (const stale of [{ kind: 'option', optionId: 'shared-account' }, { kind: 'your-call' }]) {
      const refused = refusal(() => answer(id, 'data', stale));
      expect([refused.code, refused.status]).toEqual(['question_changed', 409]);
      expect(refused.message).toBe('question "data" is not the card that was shown (it is at revision 2, not 1): show the card as it is now and answer that');
    }
    expect(refusal(() => answer(id, 'data', { kind: 'your-call' }, { cardRevision: 3 })).code).toBe('question_changed');
    ledger.askPlanQuestions(id, [optionsCard('drop'), optionsCard('kind')]);
    const dropped = optionsCard('drop', { options: [{ id: 'shared-account', label: 'A shared account', consequence: 'x' }, { id: 'cloud', label: 'A cloud drive', consequence: 'y' }] });
    ledger.askPlanQuestions(id, [dropped, openCard('kind')]);
    for (const key of ['drop', 'kind']) {
      const gone = refusal(() => answer(id, key, { kind: 'option', optionId: 'on-phone' }));
      expect([key, gone.code, gone.status]).toEqual([key, 'question_changed', 409]);
    }
    expect(ledger.getPlanView(id).questions.map((question) => [question.status, question.answer])).toEqual([['open', null], ['open', null], ['open', null]]);
    expect(kinds().filter((kind) => kind === 'plan.question.answered')).toEqual([]);
    expect(before).toBeGreaterThan(0);
    expect(answer(id, 'data', { kind: 'option', optionId: 'shared-account' }, { cardRevision: 2 })).toMatchObject({ status: 'answered', cardRevision: 2 });
  });

  it('records an answer with its note, treats the same answer as no change, and marks a changed one', () => {
    const { ledger, events, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data')]);
    const body = { answer: { kind: 'option', optionId: 'shared-account' }, note: '  only if it stays cheap\r\nand simple  ', cardRevision: 1 };
    const answered = ledger.answerPlanQuestion(id, 'data', body, 'owner', at(3));
    expect(answered).toMatchObject({
      status: 'answered', answer: { kind: 'option', optionId: 'shared-account' }, note: 'only if it stays cheap\nand simple', answeredAt: at(3),
    });
    expect(ledger.listPlans()[0]?.openQuestions).toBe(0);
    const answers = (): unknown[] => events.filter((event) => event.kind === 'plan.question.answered').map((event) => event.payload);
    expect(answers()).toEqual([{
      planId: id, key: 'data', cardRevision: 1, answer: { kind: 'option', optionId: 'shared-account' }, note: 'only if it stays cheap\nand simple', by: 'owner',
      says: 'A shared account', changed: false,
      wakeClaim: { planId: id, key: 'data', answeredAt: at(3) },
    }]);
    expect(ledger.answerPlanQuestion(id, 'data', body, 'owner', at(4))).toEqual(answered);
    expect(answers()).toHaveLength(1);
    const renoted = ledger.answerPlanQuestion(id, 'data', { ...body, note: 'whatever it costs' }, 'owner', at(5));
    expect(renoted).toMatchObject({ answer: { kind: 'option', optionId: 'shared-account' }, note: 'whatever it costs', answeredAt: at(5) });
    expect(answers()[1]).toMatchObject({ says: 'A shared account', note: 'whatever it costs', changed: true });
    const changed = ledger.answerPlanQuestion(id, 'data', { answer: { kind: 'option', optionId: 'on-phone' }, cardRevision: 1 });
    expect(changed).toMatchObject({ answer: { kind: 'option', optionId: 'on-phone' }, note: null });
    expect(answers()[2]).toMatchObject({ says: 'On each phone', changed: true, note: null });
  });

  it('writes an owner-answer wake claim once, never for her own settle or a conflict left as it is, and consumes it once', () => {
    const { ledger, events, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data'), keepCard('web')]);
    ledger.addPlanOwnerMessage(id, { text: 'Keep it on the phones.' });
    ledger.answerPlanQuestion(id, 'data', { answer: { kind: 'option', optionId: 'on-phone' }, note: 'Keep it on the phones.', cardRevision: 1 }, 'planner');
    expect(ledger.planAnswerWakeClaims(id)).toEqual([]);
    expect(ledger.plannerUnreadOwnerAnswers(id)).toEqual([]);
    ledger.answerPlanQuestion(id, 'web', { answer: { kind: 'keep' }, cardRevision: 1 }, 'owner', at(2));
    expect(ledger.planAnswerWakeClaims(id)).toEqual([{ planId: id, key: 'web', answeredAt: at(2) }]);
    expect(ledger.plannerUnreadOwnerAnswers(id).map((question) => question.key)).toEqual(['web']);
    // The same answer again records nothing new; a changed answer is a new claim.
    ledger.answerPlanQuestion(id, 'web', { answer: { kind: 'keep' }, cardRevision: 1 }, 'owner', at(3));
    expect(ledger.planAnswerWakeClaims(id)).toHaveLength(1);
    expect(ledger.claimPlanAnswerWakes(id)).toEqual([{ planId: id, key: 'web', answeredAt: at(2) }]);
    expect(ledger.planAnswerWakeClaims(id)).toEqual([]);
    expect(ledger.claimPlanAnswerWakes(id)).toEqual([]);
    const claims = events.filter((event) => event.kind === 'plan.answer-wake.claimed');
    expect(claims.map((event) => event.payload)).toEqual([{ planId: id, key: 'web', answeredAt: at(2) }]);
    ledger.answerPlanQuestion(id, 'web', { answer: { kind: 'change', text: 'A web page.' }, cardRevision: 1 }, 'owner', at(4));
    expect(ledger.planAnswerWakeClaims(id)).toEqual([{ planId: id, key: 'web', answeredAt: at(4) }]);
  });

  it('spends the pending owner-answer wake claims when a planner turn begins, and names a turn a stop cut off while it owed them', () => {
    const { ledger, events, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data'), keepCard('web')]);
    ledger.answerPlanQuestion(id, 'web', { answer: { kind: 'keep' }, cardRevision: 1 }, 'owner', at(2));
    expect(ledger.plansWithPendingPlannerTurns()).toEqual([id]);
    ledger.beginPlannerTurn(id);
    expect(ledger.planAnswerWakeClaims(id)).toEqual([]);
    expect(events.filter((event) => event.kind === 'plan.answer-wake.claimed').map((event) => event.payload)).toEqual([{ planId: id, key: 'web', answeredAt: at(2) }]);
    // GC stopped mid-turn: its read still says it runs, and the answer is unread.
    expect(ledger.plannerTurnCutWithAnswers(id)).toBe(true);
    expect(ledger.plansWithPendingPlannerTurns()).toEqual([id]);
    // A turn that ended, even without a reply, was not cut off.
    ledger.endPlannerTurn(id);
    expect(ledger.plannerTurnCutWithAnswers(id)).toBe(false);
    expect(ledger.plansWithPendingPlannerTurns()).toEqual([]);
  });

  it('never asks an answered question twice: the refusal carries the stored answer', () => {
    const { ledger, start, answer } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data')]);
    answer(id, 'data', { kind: 'option', optionId: 'on-phone' }, { note: 'no bills' });
    const again = refusal(() => ledger.askPlanQuestions(id, [optionsCard('data', { question: 'Asked another way?' })]));
    expect([again.code, again.status]).toEqual(['question_answered', 409]);
    expect(again.message).toBe(
      'question "data" is already answered: On each phone (note: no bills). Work from that answer; a different decision needs a new key');
    const [same] = ledger.askPlanQuestions(id, [optionsCard('data')]);
    expect(same).toMatchObject({ status: 'answered', cardRevision: 1 });
    expect(ledger.getPlanView(id).questions[0]?.card.question).toBe('Where does the list live?');
  });

  it('takes every answer a card kind allows, "your call" on all three, and names the kinds it does not', () => {
    const { ledger, events, start, answer } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data'), keepCard('web'), keepCard('phone'), keepCard('login'), openCard('never'), openCard('else')]);
    const wrong: [string, unknown, string][] = [
      ['data', { kind: 'keep' }, 'an options card is answered with kind "option" or "your-call"'],
      ['data', { kind: 'text', text: 'x' }, 'an options card is answered with kind "option" or "your-call"'],
      ['data', { kind: 'option', optionId: 'cloud' }, 'answer optionId must be one of: shared-account, on-phone'],
      ['data', { kind: 'option' }, 'answer optionId must be one of: shared-account, on-phone'],
      ['web', { kind: 'option', optionId: 'shared-account' }, 'a keep card is answered with kind "keep" or "change" or "your-call"'],
      ['web', { kind: 'change' }, 'answer text must be a string'],
      ['web', { kind: 'change', text: '   ' }, 'answer text must not be blank'],
      ['never', { kind: 'keep' }, 'an open card is answered with kind "text" or "your-call"'],
      ['never', { kind: 'nothing' }, 'an open card is answered with kind "text" or "your-call"'],
      ['never', { kind: 'text' }, 'answer text must be a string'],
      ['never', 'free text', 'answer must be an object'],
      ['never', {}, 'an open card is answered with kind "text" or "your-call"'],
    ];
    for (const [key, value, message] of wrong) {
      const refused = refusal(() => answer(id, key, value));
      expect([key, refused.code, refused.status, refused.message]).toEqual([key, 'plan_invalid', 400, message]);
    }
    expect(events.some((event) => event.kind === 'plan.question.answered')).toBe(false);
    const says = (key: string, value: unknown): unknown => {
      answer(id, key, value);
      return (events.at(-1)?.payload as { says: string }).says;
    };
    expect(says('data', { kind: 'your-call' })).toBe("A shared account (the planner's call)");
    expect(says('web', { kind: 'keep' })).toBe('A web app (kept)');
    expect(says('phone', { kind: 'your-call' })).toBe("A web app (the planner's call)");
    expect(says('login', { kind: 'change', text: 'a real phone app' })).toBe('Change to: a real phone app');
    expect(says('never', { kind: 'text', text: '  never share the list\r\nand never sell it  ' })).toBe('never share the list\nand never sell it');
    expect(says('else', { kind: 'your-call' })).toBe('Left to the planner');
  });

  it('refuses stray fields in an answer, a missing card revision and text past its limits', () => {
    const { ledger, start, answer } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data'), keepCard('web'), openCard('never')]);
    const stray: [string, unknown, string][] = [
      ['web', { kind: 'keep', text: 'use something else' }, 'answer has an unknown field "text" (allowed: kind)'],
      ['data', { kind: 'your-call', optionId: 'on-phone' }, 'answer has an unknown field "optionId" (allowed: kind)'],
      ['data', { kind: 'option', optionId: 'on-phone', text: 'x' }, 'answer has an unknown field "text" (allowed: kind, optionId)'],
      ['never', { kind: 'text', text: 'x', optionId: 'a' }, 'answer has an unknown field "optionId" (allowed: kind, text)'],
    ];
    for (const [key, value, message] of stray) expect(refusal(() => answer(id, key, value)).message).toBe(message);
    const bodies: [unknown, string][] = [
      [{ answer: { kind: 'your-call' } }, 'cardRevision must be the whole number the card was shown with'],
      [{ answer: { kind: 'your-call' }, cardRevision: 0 }, 'cardRevision must be the whole number the card was shown with'],
      [{ answer: { kind: 'your-call' }, cardRevision: 1.5 }, 'cardRevision must be the whole number the card was shown with'],
      [{ answer: { kind: 'your-call' }, cardRevision: '1' }, 'cardRevision must be the whole number the card was shown with'],
      [{ answer: { kind: 'your-call' }, cardRevision: 1, by: 'owner' }, 'answer body has an unknown field "by" (allowed: answer, note, cardRevision)'],
      [{ answer: { kind: 'your-call' }, cardRevision: 1, note: 'x'.repeat(1001) }, 'note must be at most 1000 characters'],
      [{ answer: { kind: 'your-call' }, cardRevision: 1, note: `a${String.fromCodePoint(0x202e)}b` }, 'note must not contain control or text-direction characters'],
      [{ answer: { kind: 'your-call' }, cardRevision: 1, note: 7 }, 'note must be a string'],
      [['your-call'], 'answer body must be an object'],
      [null, 'answer body must be an object'],
      [{ answer: null, cardRevision: 1 }, 'answer must be an object'],
    ];
    for (const [body, message] of bodies) expect(refusal(() => ledger.answerPlanQuestion(id, 'data', body)).message).toBe(message);
    expect(refusal(() => answer(id, 'never', { kind: 'text', text: 'x'.repeat(2001) })).message).toBe('answer text must be at most 2000 characters');
    expect(ledger.getPlanView(id).questions.map((question) => question.status)).toEqual(['open', 'open', 'open']);
    expect(answer(id, 'never', { kind: 'text', text: 'x'.repeat(2000) }, { note: 'n'.repeat(1000) })).toMatchObject({ status: 'answered' });
    expect(answer(id, 'data', { kind: 'your-call' }, { note: '   ' }).note).toBeNull();
  });

  it('holds a deck to eight unanswered cards, parked ones included, and counts what would stay open', () => {
    const { ledger, start, answer } = fixture();
    const id = start();
    const cards = Array.from({ length: 9 }, (_, index) => openCard(`q${index + 1}`));
    const nine = refusal(() => ledger.askPlanQuestions(id, cards));
    expect([nine.code, nine.status]).toEqual(['deck_full', 409]);
    expect(nine.message).toBe(
      'this would leave 9 unanswered questions; a deck holds at most 8. Ask only what is costly to undo or depends on taste or money, ' +
        'decide the rest yourself and mark it in the Blueprint as assumed');
    expect(ledger.getPlanView(id).questions).toEqual([]);
    expect(MAX_OPEN_PLAN_QUESTIONS).toBe(8);
    ledger.askPlanQuestions(id, cards.slice(0, 7));
    expect(refusal(() => ledger.askPlanQuestions(id, [cards[7], cards[8]])).code).toBe('deck_full');
    expect(ledger.getPlanView(id).questions.map((question) => question.key)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']);
    ledger.withdrawPlanQuestion(id, 'q7');
    ledger.askPlanQuestions(id, [cards[7], openCard('filler')]);
    expect(refusal(() => ledger.askPlanQuestions(id, [cards[6]])).code).toBe('deck_full');
    expect(ledger.getPlanView(id).questions.find((question) => question.key === 'q7')?.status).toBe('withdrawn');
    answer(id, 'filler', { kind: 'your-call' });
    expect(ledger.askPlanQuestions(id, [cards[6]])[0]).toMatchObject({ key: 'q7', status: 'open' });
    expect(ledger.askPlanQuestions(start('Another plan'), cards.slice(0, 8))).toHaveLength(8);
    ledger.parkPlanQuestion(id, 'q1');
    expect(refusal(() => ledger.askPlanQuestions(id, [cards[8]])).code).toBe('deck_full');
    answer(id, 'q1', { kind: 'your-call' });
    expect(ledger.askPlanQuestions(id, [cards[8]])[0]).toMatchObject({ key: 'q9', status: 'open' });
    for (const question of ledger.getPlanView(id).questions.filter((candidate) => candidate.status === 'open')) {
      answer(id, question.key, { kind: 'your-call' }, { cardRevision: question.cardRevision });
    }
    expect(ledger.askPlanQuestions(id, cards).map((question) => question.status)).toEqual(Array.from({ length: 9 }, () => 'answered'));
  });

  it('asks a batch all or none: one refused card leaves the others out', () => {
    const { ledger, kinds, start, answer } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data')]);
    answer(id, 'data', { kind: 'your-call' });
    const before = kinds().length;
    const refused = refusal(() => ledger.askPlanQuestions(id, [keepCard('web'), optionsCard('data', { tag: 'changed' })]));
    expect(refused.code).toBe('question_answered');
    expect(ledger.getPlanView(id).questions.map((question) => question.key)).toEqual(['data']);
    expect(kinds()).toHaveLength(before);
    expect(refusal(() => ledger.askPlanQuestions(id, [keepCard('web'), { ...openCard('bad'), kind: 'picture' }])).code).toBe('plan_invalid');
    expect(ledger.getPlanView(id).questions.map((question) => question.key)).toEqual(['data']);
  });

  it('parks an unanswered card until it is answered, and refuses to park an answered one', () => {
    const { ledger, events, start, answer } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [keepCard('web')]);
    expect(ledger.parkPlanQuestion(id, 'web', at(4))).toMatchObject({ status: 'open', parkedAt: at(4) });
    expect(ledger.parkPlanQuestion(id, 'web', at(5)).parkedAt).toBe(at(5));
    expect(ledger.listPlans()[0]?.openQuestions).toBe(1);
    expect(answer(id, 'web', { kind: 'keep' })).toMatchObject({ status: 'answered', parkedAt: null });
    const refused = refusal(() => ledger.parkPlanQuestion(id, 'web'));
    expect([refused.code, refused.message]).toEqual(['question_answered', 'question "web" is already answered; change the answer instead']);
    expect(events.filter((event) => event.kind === 'plan.question.parked').map((event) => event.payload)).toEqual([
      { planId: id, key: 'web' }, { planId: id, key: 'web' },
    ]);
  });

  it('withdraws a card nobody answered, never an answered one, and asking its key again puts it back', () => {
    const { ledger, events, last, start, answer } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [keepCard('web'), openCard('never')]);
    ledger.parkPlanQuestion(id, 'web');
    expect(ledger.withdrawPlanQuestion(id, 'web')).toMatchObject({ status: 'withdrawn', parkedAt: null, answer: null });
    expect(ledger.withdrawPlanQuestion(id, 'web').status).toBe('withdrawn');
    expect(events.filter((event) => event.kind === 'plan.question.withdrawn').map((event) => event.payload)).toEqual([{ planId: id, key: 'web' }]);
    expect(ledger.listPlans()[0]?.openQuestions).toBe(1);
    for (const run of [() => answer(id, 'web', { kind: 'keep' }), () => ledger.parkPlanQuestion(id, 'web')]) {
      const refused = refusal(run);
      expect([refused.code, refused.status, refused.message]).toEqual(['question_withdrawn', 409, 'question "web" was withdrawn and no longer needs an answer']);
    }
    const [back] = ledger.askPlanQuestions(id, [keepCard('web')], at(9));
    expect(back).toMatchObject({ key: 'web', seq: 3, status: 'open', cardRevision: 2, askedAt: at(9) });
    expect(ledger.getPlanView(id).questions.map((question) => question.key)).toEqual(['never', 'web']);
    expect(last()).toEqual(['plan.question.asked', { planId: id, key: 'web', kind: 'keep', cardRevision: 2 }]);
    ledger.withdrawPlanQuestion(id, 'web');
    expect(ledger.askPlanQuestions(id, [keepCard('web', { keep: 'A phone app' })])[0]).toMatchObject({ status: 'open', cardRevision: 3 });
    answer(id, 'never', { kind: 'your-call' });
    const refused = refusal(() => ledger.withdrawPlanQuestion(id, 'never'));
    expect([refused.code, refused.message]).toEqual(['question_answered', 'question "never" is already answered; work from the answer']);
  });
});

describe('plans: the conversation and who recorded an answer', () => {
  it('keeps what the owner said in order and owed until a planner reply covers it', () => {
    const { ledger, events, start } = fixture();
    const id = start('Pantry Pal', at(0));
    ledger.askPlanQuestions(id, [openCard('never')], at(1));
    const first = ledger.addPlanOwnerMessage(id, { text: '  A shared list.\r\nFor two phones.  ' }, at(2));
    expect(first).toEqual({ id: first.id, planId: id, author: 'owner', questionKey: null, about: null, createdAt: at(2), deliveredAt: null, body: 'A shared list.\nFor two phones.' });
    const second = ledger.addPlanOwnerMessage(id, { text: 'What does never mean?', questionKey: 'never' }, at(3));
    expect(second).toMatchObject({ questionKey: 'never', deliveredAt: null });
    expect(second.id).toBeGreaterThan(first.id);
    expect(ledger.pendingPlanMessages(id).map((message) => message.id)).toEqual([first.id, second.id]);
    expect(ledger.listPlans()[0]?.updatedAt).toBe(at(3));

    const reply = ledger.recordPlannerReply(id, { text: '  Drafted it.  ', throughMessageId: first.id }, at(4));
    expect(reply).toMatchObject({ author: 'planner', body: 'Drafted it.', createdAt: at(4), deliveredAt: null });
    expect(ledger.pendingPlanMessages(id).map((message) => message.id)).toEqual([second.id]);
    expect(ledger.listPlanMessages(id).map((message) => [message.author, message.deliveredAt])).toEqual([
      ['owner', at(4)], ['owner', null], ['planner', null],
    ]);
    expect(ledger.listPlanMessages(id, first.id).map((message) => message.id)).toEqual([second.id, reply?.id]);
    expect(ledger.listPlanMessages(id, reply?.id)).toEqual([]);

    expect(ledger.recordPlannerReply(id, { text: '   ', throughMessageId: second.id }, at(5))).toBeNull();
    expect(ledger.pendingPlanMessages(id)).toEqual([]);
    expect(ledger.listPlans()[0]?.updatedAt).toBe(at(4));
    const notice = ledger.recordPlanNotice(id, 'Margo could not start.', at(6));
    expect(notice).toMatchObject({ author: 'notice', body: 'Margo could not start.' });
    expect(ledger.listPlans()[0]?.updatedAt).toBe(at(4));
    const third = ledger.addPlanOwnerMessage(id, { text: 'And what about never?', questionKey: 'never' }, at(7));
    const onCard = ledger.recordPlannerReply(id, { text: 'It means a hard rule.', throughMessageId: third.id, questionKey: 'never' }, at(8));
    expect(onCard).toMatchObject({ author: 'planner', questionKey: 'never' });
    // Only the owner's messages are ever marked, and each keeps its first time.
    expect(ledger.listPlanMessages(id).map((message) => [message.author, message.deliveredAt])).toEqual([
      ['owner', at(4)], ['owner', at(5)], ['planner', null], ['notice', null], ['owner', at(8)], ['planner', null],
    ]);
    expect(events.filter((event) => event.kind === 'plan.message').map((event) => event.payload)).toEqual([
      { planId: id, messageId: first.id, author: 'owner', questionKey: null, about: null },
      { planId: id, messageId: second.id, author: 'owner', questionKey: 'never', about: null },
      { planId: id, messageId: reply?.id, author: 'planner', questionKey: null },
      { planId: id, messageId: notice.id, author: 'notice', questionKey: null },
      { planId: id, messageId: third.id, author: 'owner', questionKey: 'never', about: null },
      { planId: id, messageId: onCard?.id, author: 'planner', questionKey: 'never' },
    ]);
  });

  it('keeps each plan\'s conversation apart and refuses a message it cannot place', () => {
    const { ledger, start } = fixture();
    const a = start('Plan A');
    const b = start('Plan B');
    ledger.addPlanOwnerMessage(a, { text: 'For A.' });
    const forB = ledger.addPlanOwnerMessage(b, { text: 'For B.' });
    expect(ledger.listPlanMessages(a).map((message) => message.body)).toEqual(['For A.']);
    expect(ledger.pendingPlanMessages(b).map((message) => message.body)).toEqual(['For B.']);
    ledger.recordPlannerReply(a, { text: 'Reply.', throughMessageId: forB.id });
    expect(ledger.pendingPlanMessages(b)).toHaveLength(1);
    const bad: [string, string, unknown][] = [
      ['plan_invalid', 'message text must not be blank', { text: '  ' }],
      ['plan_invalid', 'message text must be a string', {}],
      ['plan_invalid', 'message text must be at most 20000 characters', { text: 'x'.repeat(20_001) }],
      ['plan_invalid', 'message text must not contain control or text-direction characters', { text: `a${String.fromCodePoint(0x202e)}b` }],
      ['plan_invalid', 'message questionKey must be the key of one of the plan\'s questions', { text: 'Hi.', questionKey: 'Not A Key' }],
      ['plan_invalid', 'message has an unknown field "author" (allowed: text, questionKey, about, media)', { text: 'Hi.', author: 'planner' }],
      ['question_not_found', `plan "${a}" has no question "missing"`, { text: 'Hi.', questionKey: 'missing' }],
    ];
    for (const [code, message, value] of bad) {
      const refused = refusal(() => ledger.addPlanOwnerMessage(a, value));
      expect([refused.code, refused.message]).toEqual([code, message]);
    }
    expect(ledger.addPlanOwnerMessage(a, { text: 'x'.repeat(20_000), questionKey: null }).body).toHaveLength(20_000);
    expect(refusal(() => ledger.addPlanOwnerMessage('plan-000000000000', { text: 'Hi.' })).code).toBe('plan_not_found');
    expect(refusal(() => ledger.listPlanMessages('plan-000000000000')).code).toBe('plan_not_found');
    ledger.archivePlan(a);
    expect(refusal(() => ledger.addPlanOwnerMessage(a, { text: 'Late.' })).code).toBe('plan_archived');
    expect(ledger.recordPlannerReply(a, { text: 'A reply to a turn that was already running.', throughMessageId: 0 })?.author).toBe('planner');
  });

  it('says who recorded an answer, and holds the planner to the owner\'s own words and the owner\'s own answer', () => {
    const { db, ledger, events, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [optionsCard('data'), keepCard('web')]);
    expect(ledger.getPlanView(id).questions[0]?.answeredBy).toBeNull();
    ledger.addPlanOwnerMessage(id, { text: 'Storage: keep it on the\nphones, I think.' });
    ledger.recordPlanNotice(id, 'a shared account would be nicer');
    ledger.recordPlannerReply(id, { text: 'maybe in the cloud', throughMessageId: 0 });
    const body = { answer: { kind: 'option', optionId: 'on-phone' }, cardRevision: 1 };
    // Nothing, a blank, words nobody said, and words only GC or she herself said.
    for (const note of [undefined, '   ', 'put it on a server', 'a shared account would be nicer', 'maybe in the cloud']) {
      const refused = refusal(() => ledger.answerPlanQuestion(id, 'data', note === undefined ? body : { ...body, note }, 'planner'));
      expect([note, refused.code, refused.message]).toEqual([note, 'plan_invalid',
        'note must quote the owner\'s own words from this plan\'s conversation: the planner records an answer only when the owner said it, and otherwise leaves the card to the owner']);
    }
    expect(ledger.getPlanView(id).questions[0]?.status).toBe('open');

    const quoted = { ...body, note: '  Keep it on   THE phones ' };
    expect(ledger.answerPlanQuestion(id, 'data', quoted, 'planner')).toMatchObject({ status: 'answered', answeredBy: 'planner', note: 'Keep it on   THE phones' });
    const answered = (): unknown[] => events.filter((event) => event.kind === 'plan.question.answered').map((event) => event.payload);
    expect(answered()).toEqual([expect.objectContaining({ key: 'data', by: 'planner', changed: false })]);
    ledger.answerPlanQuestion(id, 'data', quoted, 'planner');
    expect(answered()).toHaveLength(1);
    // She may correct her own record.
    expect(ledger.answerPlanQuestion(id, 'data', { answer: { kind: 'your-call' }, note: 'I think', cardRevision: 1 }, 'planner')).toMatchObject({ answeredBy: 'planner', answer: { kind: 'your-call' } });
    expect(answered()[1]).toMatchObject({ by: 'planner', changed: true });

    // A row answered before answered_by existed was the owner's.
    db.handle.prepare(`UPDATE plan_questions SET answered_by = NULL WHERE plan_id = ? AND key = 'data'`).run(id);
    expect(ledger.getPlanView(id).questions[0]?.answeredBy).toBe('owner');
    // What the owner answered on the card stands.
    expect(ledger.answerPlanQuestion(id, 'data', { answer: { kind: 'option', optionId: 'shared-account' }, cardRevision: 1 }, 'owner')).toMatchObject({ answeredBy: 'owner' });
    expect(answered()[2]).toMatchObject({ by: 'owner', changed: true });
    const over = refusal(() => ledger.answerPlanQuestion(id, 'data', quoted, 'planner'));
    expect([over.code, over.status, over.message]).toEqual(['question_answered', 409,
      'the owner answered question "data" on the card (A shared account); that answer stands until the owner changes it']);
    expect(ledger.getPlanView(id).questions[0]).toMatchObject({ answeredBy: 'owner', answer: { kind: 'option', optionId: 'shared-account' } });
    expect(ledger.answerPlanQuestion(id, 'web', { answer: { kind: 'keep' }, cardRevision: 1 })).toMatchObject({ answeredBy: 'owner' });
  });

  it('matches the planner\'s note to one owner message of this plan as whole words, whatever the case, punctuation and quote marks', () => {
    const { ledger, start } = fixture();
    const id = start('Plan A');
    const other = start('Plan B');
    ledger.askPlanQuestions(id, [optionsCard('data')]);
    ledger.addPlanOwnerMessage(id, { text: 'I don\'t want a server now.' });
    ledger.addPlanOwnerMessage(id, { text: 'Storage:\n“keep it local” — on each phone, café-style.' });
    ledger.addPlanOwnerMessage(id, { text: 'मुझे सर्वर नहीं चाहिए' });
    ledger.addPlanOwnerMessage(id, { text: 'Love it ❤️' });
    ledger.addPlanOwnerMessage(other, { text: 'Put it in the cloud.' });
    const settle = (note: string) => ledger.answerPlanQuestion(id, 'data', { answer: { kind: 'option', optionId: 'on-phone' }, note, cardRevision: 1 }, 'planner');
    // A piece of a word ("no" in "now", "वर" in "सर्वर", which a virama, a
    // combining mark, joins; "don" in "don't"), the owner's words with a gap
    // ("I want a server" from "I don't want a server") or out of order
    // ("local it keep" from "keep it local"), words that span two messages,
    // no words at all (an emoji, whose variation selector is a combining
    // mark, as in the owner's "❤️"), and the owner's exact words in another
    // plan.
    for (const note of ['no', 'वर', 'I don', 'I want a server', 'local it keep', 'now. Storage', '“ — ”', '✔️', 'Put it in the cloud.']) {
      expect([note, refusal(() => settle(note)).code]).toEqual([note, 'plan_invalid']);
    }
    expect(ledger.getPlanView(id).questions[0]?.status).toBe('open');
    // A curly apostrophe, whole Devanagari words, wrapping quotation marks,
    // decomposed letters, and other punctuation and line breaks between the
    // same words.
    for (const note of ['I don’t want', 'सर्वर नहीं', '"keep it local"', `'On each phone, cafe${'́'}'`, 'storage keep it\nLOCAL on each']) {
      expect([note, settle(note).note]).toEqual([note, note]);
    }
    expect(ledger.getPlanView(id).questions[0]).toMatchObject({ status: 'answered', answeredBy: 'planner' });
  });
});

describe('plans: what the write boundary accepts', () => {
  it('does not judge what a card says: product words, addresses, paths and identifiers all pass', () => {
    const card = parsePlanQuestion(optionsCard('yard', {
      question: 'Should the gate open a lane and dispatch a driver on /r/cooking?',
      context: 'The job-board lists PID controller roles as [optional] at $5 /month/user.\nSee https://shop.example.com/help/start. Error: card declined.',
      tag: 'COVID_19 data',
      options: [
        { id: 'a', label: 'Keep src/config/app.yml', consequence: `Stay on ${'a'.repeat(40)} and MAX_ITEMS.` },
        { id: 'b', label: 'Move to ~/notes', consequence: 'Under /var/data/app, on refs/heads/main.' },
      ],
      recommendedOption: 'a',
      recommendation: 'Keep it: fewer lanes to watch.',
    })).card;
    expect(card.question).toBe('Should the gate open a lane and dispatch a driver on /r/cooking?');
    expect(card.context).toContain('\nSee https://shop.example.com/help/start.');
    expect(card.options.map((option) => option.label)).toEqual(['Keep src/config/app.yml', 'Move to ~/notes']);
    expect(parsePlanQuestion(keepCard('k', { keep: 'The pid loop at the gate' })).card.keep).toBe('The pid loop at the gate');
  });

  it('holds each card kind to its shape and says which card is wrong', () => {
    const base = { question: 'A question?', context: 'Some context.' };
    const option = (id: string): Record<string, unknown> => ({ id, label: id.toUpperCase(), consequence: `Choosing ${id}.` });
    const two = [option('a'), option('b')];
    const bad: [string, unknown][] = [
      ['question "k" kind must be one of options, keep, open', { key: 'k', ...base, kind: 'picture' }],
      ['question "k" options must be a list', { key: 'k', ...base, kind: 'options', recommendedOption: 'a', recommendation: 'A.' }],
      ['question "k" needs at least 2 options (one choice is a keep card)', { key: 'k', ...base, kind: 'options', options: [option('a')], recommendedOption: 'a', recommendation: 'A.' }],
      ['question "k" has 5 options; a card shows at most 4', { key: 'k', ...base, kind: 'options', options: ['a', 'b', 'c', 'd', 'e'].map(option), recommendedOption: 'a', recommendation: 'A.' }],
      ['question "k" option id "a" is used twice', { key: 'k', ...base, kind: 'options', options: [option('a'), option('a')], recommendedOption: 'a', recommendation: 'A.' }],
      ['question "k" option 2 id must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters', { key: 'k', ...base, kind: 'options', options: [option('a'), option('Not A Slug')], recommendedOption: 'a', recommendation: 'A.' }],
      ['question "k" option 1 has an unknown field "picture" (allowed: id, label, consequence, tradeoffs, pictures)', { key: 'k', ...base, kind: 'options', options: [{ ...option('a'), picture: 'a.png' }, option('b')], recommendedOption: 'a', recommendation: 'A.' }],
      ['question "k" option 2 must be an object', { key: 'k', ...base, kind: 'options', options: [option('a'), 'b'], recommendedOption: 'a', recommendation: 'A.' }],
      ['question "k" option "b" consequence must be a string', { key: 'k', ...base, kind: 'options', options: [option('a'), { id: 'b', label: 'B' }], recommendedOption: 'a', recommendation: 'A.' }],
      ['question "k" recommendedOption must name one of its options: every options card carries your pick, so agreeing is one tap', { key: 'k', ...base, kind: 'options', options: two, recommendation: 'A.' }],
      ['question "k" recommendedOption must name one of its options: every options card carries your pick, so agreeing is one tap', { key: 'k', ...base, kind: 'options', options: two, recommendedOption: 'c', recommendation: 'A.' }],
      ['question "k" recommendation must say why you pick "a"', { key: 'k', ...base, kind: 'options', options: two, recommendedOption: 'a' }],
      ['question "k": only a keep card carries "keep"', { key: 'k', ...base, kind: 'options', options: two, recommendedOption: 'a', recommendation: 'A.', keep: 'x' }],
      ['question "k" keep must be a string', { key: 'k', ...base, kind: 'keep' }],
      ['question "k": only an options card carries "options" and "recommendedOption"', { key: 'k', ...base, kind: 'keep', keep: 'x', options: two }],
      ['question "k": only an options card carries "options" and "recommendedOption"', { key: 'k', ...base, kind: 'open', recommendedOption: 'a' }],
      ['question "k": only a keep card carries "keep"', { key: 'k', ...base, kind: 'open', keep: 'x' }],
      ['question has an unknown field "by" (allowed: key, kind, question, context, tag, options, recommendedOption, recommendation, keep, pictures, board)', { key: 'k', ...base, kind: 'open', by: 'planner' }],
      ['question key "Data Storage" must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters', { key: 'Data Storage', ...base, kind: 'open' }],
      ['question key "-lead" must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters', { key: '-lead', ...base, kind: 'open' }],
      ['question key "" must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters', { ...base, kind: 'open' }],
      [`question key "${'k'.repeat(65)}" must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters`, { key: 'k'.repeat(65), ...base, kind: 'open' }],
      ['question "k" question must be a string', { key: 'k', kind: 'open', context: 'Some context.' }],
      ['question must be an object', ['not', 'a', 'card']],
    ];
    for (const [message, value] of bad) {
      const refused = refusal(() => parsePlanQuestion(value));
      expect([refused.code, refused.message]).toEqual(['plan_invalid', message]);
    }
    expect(parsePlanQuestion({ key: 'k'.repeat(64), ...base, kind: 'open' }).key).toHaveLength(64);
    expect(parsePlanQuestion({ key: 'k', ...base, kind: 'options', options: ['a', 'b', 'c', 'd'].map(option), recommendedOption: 'd', recommendation: 'D.' }).card.options).toHaveLength(4);
  });

  it('reads a field a card kind does not carry as absent when it is null, blank or empty', () => {
    const keep = parsePlanQuestion(keepCard('k', { options: null, recommendedOption: null, tag: '', recommendation: '   ' }));
    expect(keep.card).toMatchObject({ options: [], recommendedOption: null, tag: null, recommendation: null, keep: 'A web app' });
    expect(parsePlanQuestion(keepCard('k', { options: [], recommendedOption: '' })).card.options).toEqual([]);
    expect(parsePlanQuestion(openCard('o', { keep: null, options: null })).card.keep).toBeNull();
    expect(parsePlanQuestion(openCard('o', { keep: '  ' })).card.keep).toBeNull();
    expect(parsePlanQuestion(optionsCard('d', { keep: '', tag: null })).card).toMatchObject({ keep: null, tag: null });
  });

  it('holds every text field to its length, its lines and visible characters only', () => {
    const limits: [string, number, (text: string) => Record<string, unknown>][] = [
      ['question "q" question', 300, (text) => openCard('q', { question: text })],
      ['question "q" context', 600, (text) => openCard('q', { context: text })],
      ['question "q" tag', 40, (text) => openCard('q', { tag: text })],
      ['question "q" recommendation', 300, (text) => openCard('q', { recommendation: text })],
      ['question "q" keep', 200, (text) => keepCard('q', { keep: text })],
      ['question "q" option "a" label', 120, (text) => optionsCard('q', { options: [{ id: 'a', label: text, consequence: 'x' }, { id: 'b', label: 'B', consequence: 'y' }], recommendedOption: 'a' })],
      ['question "q" option "a" consequence', 400, (text) => optionsCard('q', { options: [{ id: 'a', label: 'A', consequence: text }, { id: 'b', label: 'B', consequence: 'y' }], recommendedOption: 'a' })],
    ];
    for (const [field, max, card] of limits) {
      expect(() => parsePlanQuestion(card(`  ${'x'.repeat(max)}  `))).not.toThrow();
      expect(refusal(() => parsePlanQuestion(card('x'.repeat(max + 1)))).message).toBe(`${field} must be at most ${max} characters`);
      const hidden = refusal(() => parsePlanQuestion(card(`left${String.fromCodePoint(0x2066)}right`)));
      expect(hidden.message).toBe(`${field} has a text-direction control (U+2066): invisible and text-direction characters change what the owner reads, so leave it out`);
      const lined = (): unknown => parsePlanQuestion(card('one\r\ntwo'));
      if (field.endsWith('context') || field.endsWith('consequence')) expect(lined).not.toThrow();
      else expect(refusal(lined).message).toBe(`${field} must be a single line`);
    }
    expect(parsePlanQuestion(openCard('q', { context: 'one\r\ntwo' })).card.context).toBe('one\ntwo');
    for (const code of [0x85, 0x2028, 0x7f, 0x1b]) {
      expect(refusal(() => parsePlanQuestion(openCard('q', { question: `a${String.fromCodePoint(code)}b` }))).message)
        .toBe('question "q" question must not contain control or text-direction characters');
    }
    expect(refusal(() => parsePlanQuestion(openCard('q', { question: `a${String.fromCodePoint(0x202a)}b` }))).message)
      .toBe('question "q" question has a text-direction control (U+202A): invisible and text-direction characters change what the owner reads, so leave it out');
  });

  it('takes a batch only as a non-empty list of distinct keys, 32 at most', () => {
    expect(parsePlanQuestions([openCard('a')]).map((input) => input.key)).toEqual(['a']);
    expect(refusal(() => parsePlanQuestions([])).message).toBe('questions must be a non-empty list of cards');
    expect(refusal(() => parsePlanQuestions({ key: 'a' })).message).toBe('questions must be a non-empty list of cards');
    expect(refusal(() => parsePlanQuestions(undefined)).message).toBe('questions must be a non-empty list of cards');
    expect(refusal(() => parsePlanQuestions([openCard('a'), openCard('a')])).message).toBe('question key "a" is used twice in one batch');
    expect(MAX_PLAN_QUESTION_BATCH).toBe(32);
    expect(parsePlanQuestions(Array.from({ length: 32 }, (_, index) => openCard(`q${index}`)))).toHaveLength(32);
    expect(refusal(() => parsePlanQuestions(Array.from({ length: 33 }, (_, index) => openCard(`q${index}`)))).message)
      .toBe('questions holds 33 cards; send at most 32 in one request');
  });

  it('ties a plan only to a managed repository, by its exact name, or to none', () => {
    expect(parsePlanCreate({ name: '  Pantry Pal  ', repo: 'pantry' }, managed)).toEqual({ name: 'Pantry Pal', repo: 'pantry', game: false });
    expect(parsePlanCreate({ name: 'New thing' }, managed)).toEqual({ name: 'New thing', repo: null, game: false });
    expect(parsePlanCreate({ name: 'New thing', repo: null }, managed)).toEqual({ name: 'New thing', repo: null, game: false });
    expect(parsePlanCreate({ name: 'n'.repeat(80) }, managed).name).toHaveLength(80);
    const bad: [string, unknown][] = [
      ['plan repo "elsewhere" is not one of this instance\'s managed repositories; leave it out for a project that has no repository yet', { name: 'X', repo: 'elsewhere' }],
      ['plan repo " pantry" is not one of this instance\'s managed repositories; leave it out for a project that has no repository yet', { name: 'X', repo: ' pantry' }],
      ['plan repo "" is not one of this instance\'s managed repositories; leave it out for a project that has no repository yet', { name: 'X', repo: '' }],
      ['plan repo 7 is not one of this instance\'s managed repositories; leave it out for a project that has no repository yet', { name: 'X', repo: 7 }],
      ['plan name must not be blank', { name: '   ' }],
      ['plan name must be a string', {}],
      ['plan name must be at most 80 characters', { name: 'n'.repeat(81) }],
      ['plan name must be a single line', { name: 'two\nlines' }],
      ['plan name must not contain control or text-direction characters', { name: `Pal${String.fromCodePoint(0x202e)}` }],
      ['plan has an unknown field "status" (allowed: name, repo, game)', { name: 'X', status: 'archived' }],
      ['plan must be an object', 'Pantry Pal'],
    ];
    for (const [message, value] of bad) {
      const refused = refusal(() => parsePlanCreate(value, managed));
      expect([refused.code, refused.message]).toEqual(['plan_invalid', message]);
    }
  });
});

describe('plans: the Blueprint document', () => {
  /** A plan with the cards an example's document names: open ones asked,
   * answered ones answered "your call". */
  function planFor(ledger: LedgerApi, start: (name?: string) => string, cards: readonly { key: string; status: string }[], name = 'Example'): string {
    const id = start(name);
    if (cards.length > 0) ledger.askPlanQuestions(id, cards.map((card) => openCard(card.key)));
    for (const card of cards) if (card.status === 'answered') ledger.answerPlanQuestion(id, card.key, { answer: { kind: 'your-call' }, cardRevision: 1 });
    return id;
  }

  const lanes = [{ id: 'you', name: 'You' }, { id: 'app', name: 'The app', app: true }];
  const steps = (...more: Record<string, unknown>[]): Record<string, unknown>[] => [
    { id: 'start', lane: 'you', kind: 'start', title: 'Running low', next: 'add' },
    { id: 'add', lane: 'you', kind: 'step', title: 'You add it', next: 'end' },
    { id: 'end', lane: 'app', kind: 'end', title: 'On the list' },
    ...more,
  ];
  const withFlow = (flowSteps: Record<string, unknown>[], more: Record<string, unknown> = {}) => doc('A list.', { flow: { lanes, steps: flowSteps }, ...more });

  it('refuses a part that is not an object, a list left out, and a name that is not a key, with the path of each', () => {
    const { ledger, start } = fixture();
    const id = start();
    const step = (more: Record<string, unknown>) => steps().map((entry) => (entry['id'] === 'add' ? { ...entry, ...more } : entry));
    const rows: [string, unknown, readonly BlueprintProblem[]][] = [
      ['a document', 'a Blueprint', [{ path: 'document', detail: 'must be an object' }]],
      ['its sections', { ...doc(), sections: 'x' }, [{ path: 'document.sections', detail: 'must be an object' }]],
      ['the flow', doc('A list.', { flow: 7 }), [{ path: 'document.flow', detail: 'must be an object' }]],
      ['a step', doc('A list.', { flow: { lanes, steps: [...steps(), 'oops'] } }), [{ path: 'document.flow.steps[3]', detail: 'must be an object' }]],
      ['an idea', doc('A list.', { ideas: [3] }), [{ path: 'document.ideas[0]', detail: 'must be an object' }]],
      ['the lanes', doc('A list.', { flow: { steps: steps() } }), [{ path: 'document.flow.lanes', detail: 'must be a list of at least 1' }]],
      ['the steps', doc('A list.', { flow: { lanes } }), [{ path: 'document.flow.steps', detail: 'must be a list of at least 2' }]],
      ['a decidedBy entry', withFlow(step({ decidedBy: [7] })), [{ path: 'document.flow.steps[1].decidedBy[0]', detail: 'must be a key or an id' }]],
      ['a requirement entry', withFlow(step({ requirements: [''] })), [{ path: 'document.flow.steps[1].requirements[0]', detail: 'must be a key or an id' }]],
    ];
    for (const [what, document, expected] of rows) {
      expect([what, problems(() => ledger.recordPlanBlueprint(id, { document }))]).toEqual([what, expected]);
    }
    expect(ledger.getPlanView(id).plan.blueprintRevision).toBe(0);
  });

  it('takes the demo\'s three plans, fills in what was left out, and gives them back as stored', () => {
    const { ledger, start } = fixture();
    expect(PLAN_EXAMPLES.map((example) => example.name)).toEqual(['Pantry Pal', 'Saturday bread', 'Physio reminders']);
    for (const example of PLAN_EXAMPLES) {
      const id = planFor(ledger, start, example.cards, example.name);
      const written = ledger.recordPlanBlueprint(id, { document: example.sent });
      expect(written.format === 2 && written.document, example.name).toEqual(exampleDocument(example));
      expect(ledger.getPlanView(id).blueprint).toEqual(written);
    }
    const pantry = exampleDocument(PLAN_EXAMPLES[0]!);
    expect(pantry.sections.today).toBeNull();
    expect(pantry.flow?.lanes.map((lane) => [lane.id, lane.app])).toEqual([['you', false], ['app', true], ['partner', false]]);
    expect(pantry.flow?.steps.find((step) => step.id === 'server')).toEqual({
      id: 'server', lane: null, kind: 'step', title: 'A small server keeps the list', sub: 'a coffee a month',
      what: 'The list lives on a small server, not on either phone, so both phones show the same thing.', icon: 'server', next: 'buzz',
      branches: [], behind: true, unsure: null, decidedBy: [], requirements: [],
    });
    expect(pantry.flow?.steps.find((step) => step.id === 'signal')?.branches).toEqual([{ label: 'Yes', to: 'sync', side: false }, { label: 'No signal', to: 'hold', side: true }]);
    expect(pantry.assumptions.find((assumption) => assumption.key === 'quiet-buzz')).toMatchObject({ on: null, quote: null });
    // Physio's "moves it" loops back to a new reminder; a loop is fine.
    expect(exampleDocument(PLAN_EXAMPLES[2]!).flow?.steps.find((step) => step.id === 'move')?.next).toBe('remind');
    expect(exampleDocument(PLAN_EXAMPLES[1]!).requirements.at(-1)).toEqual({ id: 'R6', text: 'Cafés pay online when they order.', dropped: true });
  });

  it('names every problem by its path in one refusal, so the planner fixes them all at once', () => {
    const { ledger, start } = fixture();
    const id = start();
    const broken = {
      shape: 'settled',
      sections: { what: 'x', who: '', done: 'x', scope: 'x', notes: 'x' },
      requirements: [{ id: 'R0', text: 'x' }, { id: 'R1', text: 'two\nlines' }, { id: 'R1', text: 'again' }],
      assumptions: [{ key: 'Big Key', says: 'x', on: 'R1' }],
      ideas: 'none',
      flow: { lanes: [], steps: [{ id: 'a', kind: 'middle', title: 'x', behind: 'yes' }] },
      extra: true,
    };
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: broken }))).toEqual([
      { path: 'document.extra', detail: 'is not a field here (allowed: shape, sections, requirements, assumptions, ideas, flow, build, pictures)' },
      { path: 'document.shape', detail: 'must be one of drafting, agreed' },
      { path: 'document.sections.notes', detail: 'is not a field here (allowed: what, who, done, scope, today, how)' },
      { path: 'document.sections.who', detail: 'must not be blank' },
      { path: 'document.requirements[0].id', detail: 'must be R and a number from 1 (R1, R2, …)' },
      { path: 'document.requirements[1].text', detail: 'must be a single line' },
      { path: 'document.requirements[2].id', detail: 'R1 is used twice; every requirement has its own id' },
      { path: 'document.assumptions[0].key', detail: 'must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters' },
      { path: 'document.assumptions[0].quote', detail: '"on" and "quote" go together: name where the assumption shows and the exact words there, or leave both out' },
      { path: 'document.ideas', detail: 'must be a list' },
      { path: 'document.flow.lanes', detail: 'has 0; it needs at least 1' },
      { path: 'document.flow.steps', detail: 'has 1; it needs at least 2' },
      { path: 'document.flow.steps[0].kind', detail: 'must be one of start, step, decision, end' },
      { path: 'document.flow.steps[0].behind', detail: 'must be true or false' },
    ]);
    // Past twenty problems the refusal counts the rest.
    const many = refusal(() => ledger.recordPlanBlueprint(id, { document: doc('x', { ideas: Array.from({ length: 25 }, () => ({ key: 'X' })) }) }));
    expect([many.problems.length, many.message.split('\n').at(-1)]).toEqual([20, '- and 30 more']);
    expect(ledger.getPlanView(id).plan.blueprintRevision).toBe(0);
  });

  it('keeps every requirement id: a dropped one stays with its number, and one left out is refused', () => {
    const { ledger, start } = fixture();
    const id = start();
    const requirements = (...list: Record<string, unknown>[]) => doc('A list.', { requirements: list });
    ledger.recordPlanBlueprint(id, { document: requirements({ id: 'R1', text: 'One list.' }, { id: 'R2', text: 'Within a minute.' }) });
    const dropped = ledger.recordPlanBlueprint(id, { document: requirements({ id: 'R1', text: 'One list for both.' }, { id: 'R2', text: 'Within a minute.', dropped: true }, { id: 'R3', text: 'Offline.' }) });
    expect(dropped.format === 2 && dropped.document.requirements.map((requirement) => [requirement.id, requirement.dropped])).toEqual([['R1', false], ['R2', true], ['R3', false]]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: requirements({ id: 'R1', text: 'One list.' }) }))).toEqual([
      { path: 'document.requirements', detail: 'R2 is missing: an id is never removed or reused; keep it with "dropped": true' },
      { path: 'document.requirements', detail: 'R3 is missing: an id is never removed or reused; keep it with "dropped": true' },
    ]);
    // Only the plan's own earlier document binds: another plan starts afresh.
    expect(ledger.recordPlanBlueprint(start('Other'), { document: requirements({ id: 'R7', text: 'Its own.' }) }).revision).toBe(1);
  });

  it('marks an assumption only where its exact words are, in the section or requirement it names', () => {
    const { ledger, start } = fixture();
    const id = start();
    const assumed = (...list: Record<string, unknown>[]) => doc('Both phones agree within a minute.', {
      requirements: [{ id: 'R1', text: 'A change shows on the other phone.' }],
      sections: { what: 'Both phones agree within a minute.', who: 'Two people.', done: 'No doubles.', scope: 'The list.' },
      assumptions: list,
    });
    const taken = ledger.recordPlanBlueprint(id, { document: assumed(
      { key: 'speed', says: 'A minute is fast enough.', on: 'what', quote: 'within a minute' },
      { key: 'phones', says: 'Phones only.', on: 'R1', quote: 'other phone' },
      { key: 'quiet', says: 'No sound.' },
    ) });
    expect(taken.format === 2 && taken.document.assumptions.map((assumption) => [assumption.key, assumption.on, assumption.quote])).toEqual([
      ['speed', 'what', 'within a minute'], ['phones', 'R1', 'other phone'], ['quiet', null, null],
    ]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: assumed(
      { key: 'speed', says: 'x', on: 'what', quote: 'Within A Minute' },
      { key: 'phones', says: 'x', on: 'R9', quote: 'other phone' },
      { key: 'later', says: 'x', on: 'how', quote: 'later' },
      { key: 'quiet', says: 'x', quote: 'No sound' },
      { key: 'quiet', says: 'x' },
    ) }))).toEqual([
      { path: 'document.assumptions[3].on', detail: '"on" and "quote" go together: name where the assumption shows and the exact words there, or leave both out' },
      { path: 'document.assumptions[4].key', detail: '"quiet" is used twice' },
    ]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: assumed(
      { key: 'speed', says: 'x', on: 'what', quote: 'Within A Minute' },
      { key: 'phones', says: 'x', on: 'R9', quote: 'other phone' },
      { key: 'later', says: 'x', on: 'how', quote: 'later' },
    ) }))).toEqual([
      { path: 'document.assumptions[0].quote', detail: '"Within A Minute" is not in what as the page shows it (Markdown marks such as ** taken out): quote its exact words, so the page can mark them' },
      { path: 'document.assumptions[1].on', detail: '"R9" is not a section (what, who, done, scope, today, how) or a requirement id' },
      { path: 'document.assumptions[2].on', detail: 'the section "how" is empty in this document' },
    ]);
  });

  it('holds the flow to one start, an end, real lanes and targets, and steps that are reached and reach an end', () => {
    const { ledger, start } = fixture();
    const id = start();
    expect(ledger.recordPlanBlueprint(id, { document: withFlow(steps()) }).revision).toBe(1);
    const cases: [string, Record<string, unknown>[], BlueprintProblem[]][] = [
      ['two starts and no end', [
        { id: 'a', lane: 'you', kind: 'start', title: 'A', next: 'b' },
        { id: 'b', lane: 'you', kind: 'start', title: 'B', next: 'a' },
      ], [{ path: 'document.flow.steps', detail: 'has 2 starts (a, b); a flow has exactly one' }, { path: 'document.flow.steps', detail: 'has no end: at least one step has "kind": "end"' }]],
      ['a target that is not a step, and one that leads to itself', steps({ id: 'odd', lane: 'you', kind: 'step', title: 'Odd', next: 'odd' }).map((step) => (step['id'] === 'add' ? { ...step, next: 'nowhere' } : step)), [
        { path: 'document.flow.steps[1].next', detail: '"nowhere" is not a step (steps: start, add, end, odd)' },
        { path: 'document.flow.steps[3].next', detail: 'step "odd" cannot lead to itself' },
        // What a broken target leaves stranded is named too.
        { path: 'document.flow.steps[0]', detail: 'step "start" never reaches an end' },
        { path: 'document.flow.steps[1]', detail: 'step "add" never reaches an end' },
        { path: 'document.flow.steps[2]', detail: 'step "end" cannot be reached from the start "start"' },
        { path: 'document.flow.steps[3]', detail: 'step "odd" cannot be reached from the start "start"' },
      ]],
      ['a loop with no way out', [
        { id: 'start', lane: 'you', kind: 'start', title: 'S', next: 'a' },
        { id: 'a', lane: 'you', kind: 'decision', title: 'A?', branches: [{ label: 'On', to: 'b' }, { label: 'Done', to: 'end', side: true }] },
        { id: 'b', lane: 'app', kind: 'step', title: 'B', next: 'c' },
        { id: 'c', lane: 'app', kind: 'step', title: 'C', next: 'b' },
        { id: 'end', lane: 'you', kind: 'end', title: 'E' },
      ], [
        { path: 'document.flow.steps[2]', detail: 'step "b" never reaches an end' },
        { path: 'document.flow.steps[3]', detail: 'step "c" never reaches an end' },
      ]],
      ['kinds that carry the wrong way on', steps(
        { id: 'one', lane: 'you', kind: 'decision', title: 'One way?', next: 'end', branches: [{ label: 'Only', to: 'end' }] },
        { id: 'twice', lane: 'you', kind: 'decision', title: 'Same?', branches: [{ label: 'Yes', to: 'end' }, { label: 'Yes', to: 'end' }] },
        { id: 'stop', lane: 'you', kind: 'end', title: 'Stop', next: 'end', branches: [{ label: 'x', to: 'end' }] },
        { id: 'plain', lane: 'you', kind: 'step', title: 'Plain', branches: [{ label: 'x', to: 'end' }] },
      ).map((step) => (step['id'] === 'add' ? { ...step, next: 'one' } : step)), [
        { path: 'document.flow.steps[3].next', detail: 'step "one" is a decision and goes on through its branches: leave "next" out' },
        { path: 'document.flow.steps[3].branches', detail: 'step "one" is a decision and needs 2 or 3 labelled branches, not 1' },
        { path: 'document.flow.steps[4].branches[1].label', detail: '"Yes" is used twice in step "twice"' },
        { path: 'document.flow.steps[4].branches[1].to', detail: 'two branches of step "twice" go to "end"' },
        { path: 'document.flow.steps[5].next', detail: 'step "stop" is an end and leads nowhere: leave "next" out' },
        { path: 'document.flow.steps[5].branches', detail: 'step "stop" is an end and leads nowhere: leave "branches" out' },
        { path: 'document.flow.steps[6].next', detail: 'step "plain" is a step and needs "next"' },
        { path: 'document.flow.steps[6].branches', detail: 'step "plain" is a step; only a decision has branches' },
        { path: 'document.flow.steps[4]', detail: 'step "twice" cannot be reached from the start "start"' },
        { path: 'document.flow.steps[5]', detail: 'step "stop" cannot be reached from the start "start"' },
        { path: 'document.flow.steps[6]', detail: 'step "plain" cannot be reached from the start "start"' },
      ]],
      ['lanes and behind the scenes', steps(
        { id: 'nolane', kind: 'step', title: 'No lane', next: 'end' },
        { id: 'stranger', lane: 'them', kind: 'step', title: 'Them', next: 'end' },
        { id: 'hidden', lane: 'you', behind: true, kind: 'end', title: 'Hidden end' },
      ).map((step) => (step['id'] === 'start' ? { ...step, next: 'nolane' } : step['id'] === 'add' ? { ...step, next: 'stranger' } : step['id'] === 'nolane' ? { ...step, next: 'add' } : step)), [
        { path: 'document.flow.steps[3].lane', detail: 'step "nolane" needs a lane (one of: you, app), or "behind": true' },
        { path: 'document.flow.steps[4].lane', detail: '"them" is not a lane (lanes: you, app)' },
        { path: 'document.flow.steps[5].lane', detail: 'step "hidden" is behind the scenes, which has no lane: leave "lane" out' },
        { path: 'document.flow.steps[5].behind', detail: 'step "hidden" is an end; only a plain step can be behind the scenes' },
        { path: 'document.flow.steps[5]', detail: 'step "hidden" cannot be reached from the start "start"' },
      ]],
    ];
    for (const [what, flowSteps, expected] of cases) {
      expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow(flowSteps) })), what).toEqual(expected);
    }
    const crowded = { lanes: Array.from({ length: 7 }, (_, index) => ({ id: `l${index}`, name: `Lane ${index}` })), steps: Array.from({ length: 41 }, (_, index) => ({ id: `s${index}`, lane: 'l0', kind: 'step', title: 'x', next: 's0' })) };
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: doc('x', { flow: crowded }) })).slice(0, 2)).toEqual([
      { path: 'document.flow.lanes', detail: 'has 7; at most 6 are allowed' },
      { path: 'document.flow.steps', detail: 'has 41; at most 40 are allowed' },
    ]);
    expect(ledger.getPlanView(id).plan.blueprintRevision).toBe(1);
  });

  it('draws a dashed step only for a card of the plan that waits, names what decided a step, and is agreed only with no card waiting and no step dashed', () => {
    const { ledger, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [openCard('buzz'), openCard('gone'), openCard('sync')]);
    ledger.withdrawPlanQuestion(id, 'gone');
    const flowWith = (add: Record<string, unknown>, more: Record<string, unknown> = {}) => withFlow(steps().map((step) => (step['id'] === 'add' ? { ...step, ...add } : step)), {
      requirements: [{ id: 'R1', text: 'One list.' }],
      assumptions: [{ key: 'quiet', says: 'Quietly.' }],
      ...more,
    });
    const dashed = ledger.recordPlanBlueprint(id, { document: flowWith({ unsure: 'buzz', decidedBy: ['quiet'], requirements: ['R1'] }) });
    expect(dashed.format === 2 && dashed.document.flow?.steps[1]).toMatchObject({ unsure: 'buzz', decidedBy: ['quiet'], requirements: ['R1'] });
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: flowWith({ unsure: 'missing', decidedBy: ['gone', 'nothing', 'quiet', 'quiet'], requirements: ['R2'] }) }))).toEqual([
      { path: 'document.flow.steps[1].decidedBy[3]', detail: '"quiet" is named twice' },
    ]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: flowWith({ unsure: 'missing', decidedBy: ['gone', 'nothing'], requirements: ['R2'] }) }))).toEqual([
      { path: 'document.flow.steps[1].unsure', detail: '"missing" is not a card of this plan: ask the card first, then draw the step that waits on it' },
      { path: 'document.flow.steps[1].decidedBy[0]', detail: '"gone" is neither an answered card of this plan nor an assumption in this document' },
      { path: 'document.flow.steps[1].decidedBy[1]', detail: '"nothing" is neither an answered card of this plan nor an assumption in this document' },
      { path: 'document.flow.steps[1].requirements[0]', detail: 'R2 is not a requirement in this document' },
    ]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: flowWith({ unsure: 'gone', behind: true, lane: null }) }))).toEqual([
      { path: 'document.flow.steps[1].unsure', detail: 'the card "gone" was withdrawn: ask it again or draw the step as decided' },
      { path: 'document.flow.steps[1].unsure', detail: 'step "add" waits on the owner\'s answer, so it cannot be behind the scenes' },
    ]);
    // Agreed waits for the deck to be empty, parked cards included.
    ledger.parkPlanQuestion(id, 'sync');
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: flowWith({ unsure: 'buzz' }, AGREED) }))).toEqual([
      { path: 'document.shape', detail: 'cannot be "agreed" while cards wait for the owner (buzz, sync); a Blueprint is settled only when no card is waiting' },
    ]);
    ledger.answerPlanQuestion(id, 'buzz', { answer: { kind: 'text', text: 'A quiet buzz.' }, cardRevision: 1 });
    ledger.answerPlanQuestion(id, 'sync', { answer: { kind: 'your-call' }, cardRevision: 1 });
    // A dashed step names only a card that waits: answered, the step is drawn
    // as decided, so an agreed Blueprint never has one. Sent again as it
    // was, the dashed step is refused too.
    const answered = { path: 'document.flow.steps[1].unsure', detail: 'the card "buzz" is answered: draw the step as decided (leave "unsure" out and name the card in "decidedBy")' };
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: flowWith({ unsure: 'buzz' }, AGREED) }))).toEqual([answered]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: flowWith({ unsure: 'buzz', decidedBy: ['quiet'], requirements: ['R1'] }) }))).toEqual([answered]);
    const agreed = ledger.recordPlanBlueprint(id, { document: flowWith({ decidedBy: ['buzz'] }, AGREED) });
    expect(agreed.format === 2 && [agreed.document.shape, agreed.document.flow?.steps.filter((step) => step.unsure !== null)]).toEqual(['agreed', []]);
  });

  it('reads a phase-1 Markdown revision as format 1, writes the next one as a document, and refuses a format it does not know', () => {
    const { db, ledger, start } = fixture();
    const id = start();
    // A revision written before migration 47: its format column defaults to 1.
    db.handle.prepare('INSERT INTO plan_blueprints (plan_id, revision, created_at, body) VALUES (?, 1, ?, ?)').run(id, at(1), '# Pantry Pal\n\n- **R1** One list.');
    db.handle.prepare('UPDATE plans SET blueprint_revision = 1 WHERE id = ?').run(id);
    const markdown = { planId: id, revision: 1, createdAt: at(1), format: 1, body: '# Pantry Pal\n\n- **R1** One list.' };
    expect(ledger.getPlanView(id).blueprint).toEqual(markdown);
    // The Markdown's ids are not read: the first document starts its own.
    const next = ledger.recordPlanBlueprint(id, { document: doc('A list.', { requirements: [{ id: 'R1', text: 'One list.' }] }) }, at(2));
    expect([next.revision, next.format]).toEqual([2, 2]);
    expect(ledger.listPlanBlueprints(id)).toEqual([{ revision: 1, createdAt: at(1), format: 1 }, { revision: 2, createdAt: at(2), format: 2 }]);
    expect(ledger.getPlanBlueprint(id, 1)).toEqual(markdown);
    expect(revisionMarkdown(ledger.getPlanBlueprint(id, 1), [])).toBe('# Pantry Pal\n\n- **R1** One list.');
    db.handle.prepare('UPDATE plan_blueprints SET format = 3 WHERE plan_id = ? AND revision = 1').run(id);
    expect(() => ledger.getPlanBlueprint(id, 1)).toThrow('plan_blueprints row has unknown format "3"');
    expect(() => ledger.listPlanBlueprints(id)).toThrow('plan_blueprints row has unknown format "3"');
  });

  it('keeps an assumption outside the revisions, with no turn, until the planner rewords it or takes it back', () => {
    const { ledger, events, start } = fixture();
    const id = start('Pantry Pal', at(0));
    const assumed = (says: string, more: Record<string, unknown>[] = []) => doc('A list.', { assumptions: [{ key: 'speed', says }, ...more] });
    ledger.recordPlanBlueprint(id, { document: assumed('A minute is fast enough.') }, at(1));
    const kept = ledger.keepPlanAssumption(id, 'speed', { revision: 1 }, at(2));
    expect(kept).toEqual({ kind: 'kept', key: 'speed', text: 'A minute is fast enough.', markedAt: at(2) });
    expect(ledger.keepPlanAssumption(id, 'speed', { revision: 1 }, at(3))).toEqual(kept);
    expect(ledger.listPlans()[0]?.updatedAt).toBe(at(2));
    // A revision that leaves its words alone leaves the keep alone.
    ledger.recordPlanBlueprint(id, { document: assumed('A minute is fast enough.', [{ key: 'other', says: 'Other.' }]) }, at(4));
    expect(ledger.getPlanView(id).marks).toEqual([kept]);
    // Reworded: the keep lapses, and keeping the old wording is refused.
    ledger.recordPlanBlueprint(id, { document: assumed('Ten seconds at most.', [{ key: 'other', says: 'Other.' }]) }, at(5));
    expect(ledger.getPlanView(id).marks).toEqual([]);
    const reworded = refusal(() => ledger.keepPlanAssumption(id, 'speed', { revision: 2 }, at(6)));
    expect([reworded.code, reworded.status, reworded.message]).toEqual(['blueprint_changed', 409,
      'the planner reworded the assumption "speed" after revision 2: read the Blueprint again and keep it as it reads now']);
    expect(ledger.keepPlanAssumption(id, 'speed', { revision: 3 }, at(7))).toMatchObject({ text: 'Ten seconds at most.' });
    ledger.keepPlanAssumption(id, 'other', { revision: 3 }, at(8));
    ledger.recordPlanBlueprint(id, { document: assumed('Ten seconds at most.') }, at(9));
    expect(ledger.getPlanView(id).marks.map((mark) => mark.key)).toEqual(['speed']);
    const gone = refusal(() => ledger.keepPlanAssumption(id, 'other', { revision: 3 }));
    expect([gone.code, gone.message]).toEqual(['blueprint_changed', 'the planner took the assumption back "other" after revision 3: read the Blueprint again and keep it as it reads now']);
    const bad: [string, unknown, string][] = [
      ['speed', { revision: 9 }, 'revision 9 is not a revision of this plan\'s Blueprint (it has 4)'],
      ['speed', { revision: 0 }, 'revision must be the Blueprint revision that was shown'],
      ['speed', {}, 'revision must be the Blueprint revision that was shown'],
      ['speed', { revision: 4, note: 'x' }, 'keep has an unknown field "note" (allowed: revision)'],
      ['missing', { revision: 4 }, 'revision 4 of the Blueprint has no assumption "missing"'],
    ];
    for (const [key, value, message] of bad) {
      const refused = refusal(() => ledger.keepPlanAssumption(id, key, value));
      expect([refused.code, refused.message]).toEqual(['plan_invalid', message]);
    }
    expect(events.filter((event) => event.kind === 'plan.mark').map((event) => event.payload)).toEqual([
      { planId: id, kind: 'kept', key: 'speed', marked: true, revision: 1 },
      { planId: id, kind: 'kept', key: 'speed', marked: false, lapsed: true },
      { planId: id, kind: 'kept', key: 'speed', marked: true, revision: 3 },
      { planId: id, kind: 'kept', key: 'other', marked: true, revision: 3 },
      { planId: id, kind: 'kept', key: 'other', marked: false, lapsed: true },
    ]);
  });

  it('stars a parked idea and takes the star off, with no turn, and a new revision cannot erase a star', () => {
    const { ledger, events, start } = fixture();
    const id = start('Pantry Pal', at(0));
    const refusedEarly = refusal(() => ledger.starPlanIdea(id, 'expiry', { starred: true }));
    expect([refusedEarly.code, refusedEarly.message]).toEqual(['blueprint_changed', 'the Blueprint has no parked idea "expiry" now: read it again']);
    ledger.recordPlanBlueprint(id, { document: doc('A list.', { ideas: [{ key: 'expiry', text: 'Remind before food goes off.' }] }) }, at(1));
    const star = ledger.starPlanIdea(id, 'expiry', { starred: true }, at(2));
    expect(star).toEqual({ kind: 'starred', key: 'expiry', text: 'Remind before food goes off.', markedAt: at(2) });
    expect(ledger.starPlanIdea(id, 'expiry', { starred: true }, at(3))).toEqual(star);
    ledger.recordPlanBlueprint(id, { document: doc('A list.') }, at(4));
    expect(ledger.getPlanView(id).marks).toEqual([star]);
    expect(ledger.starPlanIdea(id, 'expiry', { starred: false }, at(5))).toBeNull();
    expect(ledger.starPlanIdea(id, 'expiry', { starred: false }, at(6))).toBeNull();
    expect(ledger.getPlanView(id).marks).toEqual([]);
    expect(ledger.listPlans()[0]?.updatedAt).toBe(at(5));
    for (const [value, message] of [[{}, 'starred must be true or false'], [{ starred: 'yes' }, 'starred must be true or false'], [{ starred: true, why: 'x' }, 'star has an unknown field "why" (allowed: starred)']] as const) {
      const refused = refusal(() => ledger.starPlanIdea(id, 'expiry', value));
      expect([refused.code, refused.message]).toEqual(['plan_invalid', message]);
    }
    expect(events.filter((event) => event.kind === 'plan.mark').map((event) => event.payload)).toEqual([
      { planId: id, kind: 'starred', key: 'expiry', marked: true },
      { planId: id, kind: 'starred', key: 'expiry', marked: false },
    ]);
  });

  it('takes an owner message about a step, an assumption or a heist of the revision it names', () => {
    const { db, ledger, events, start } = fixture();
    const id = start();
    ledger.recordPlanBlueprint(id, { document: withFlow(steps(), { assumptions: [{ key: 'speed', says: 'A minute.' }] }) });
    ledger.recordPlanBlueprint(id, { document: doc('No flow any more.') });
    const about = { kind: 'step', key: 'add', intent: 'change', revision: 1 } as const;
    const message = ledger.addPlanOwnerMessage(id, { text: 'Scan it instead.', about });
    expect(message).toMatchObject({ author: 'owner', questionKey: null, about, body: 'Scan it instead.' });
    expect(ledger.listPlanMessages(id).at(-1)?.about).toEqual(about);
    expect(ledger.addPlanOwnerMessage(id, { text: 'Why?', about: { kind: 'assumption', key: 'speed', intent: 'ask', revision: 1 } }).about).toMatchObject({ kind: 'assumption' });
    // A heist of the build plan the owner was shown (the waves view's Ask
    // Margo): one the revision has, and no other.
    const built = start('Built');
    ledger.recordPlanBlueprint(built, { document: withFlow(steps(), { requirements: [{ id: 'R1', text: 'One list.' }], build: { heists: [{ key: 'shared-list', title: 'Shared list', goal: 'One list.', verify: 'Both see it.', covers: ['R1'] }] } }) });
    expect(ledger.addPlanOwnerMessage(built, { text: 'Why first?', about: { kind: 'heist', key: 'shared-list', intent: 'ask', revision: 1 } }).about).toEqual({ kind: 'heist', key: 'shared-list', intent: 'ask', revision: 1 });
    expect(refusal(() => ledger.addPlanOwnerMessage(built, { text: 'Hi.', about: { kind: 'heist', key: 'add', intent: 'ask', revision: 1 } })).message).toBe('revision 1 of the Blueprint has no heist "add"');
    expect(events.filter((event) => event.kind === 'plan.message').at(0)?.payload).toEqual({ planId: id, messageId: message.id, author: 'owner', questionKey: null, about });
    ledger.askPlanQuestions(id, [openCard('q')]);
    const bad: [unknown, string][] = [
      [{ ...about, revision: 2 }, 'revision 2 of the Blueprint has no step "add"'],
      [{ ...about, revision: 3 }, 'message about.revision 3 is not a Blueprint document of this plan'],
      [{ ...about, kind: 'assumption' }, 'revision 1 of the Blueprint has no assumption "add"'],
      [{ ...about, kind: 'card' }, 'message about.kind must be one of step, assumption, heist'],
      [{ ...about, kind: 'heist' }, 'revision 1 of the Blueprint has no heist "add"'],
      [{ ...about, intent: 'drop' }, 'message about.intent must be one of change, ask'],
      [{ ...about, revision: 0 }, 'message about.revision must be the Blueprint revision that was shown'],
      [{ ...about, key: 'Add' }, 'message about.key must be the id of a step or the key of an assumption or a heist'],
      [{ ...about, extra: 1 }, 'message about has an unknown field "extra" (allowed: kind, key, intent, revision)'],
    ];
    for (const [value, detail] of bad) {
      const refused = refusal(() => ledger.addPlanOwnerMessage(id, { text: 'Hi.', about: value }));
      expect([refused.code, refused.message]).toEqual(['plan_invalid', detail]);
    }
    const both = refusal(() => ledger.addPlanOwnerMessage(id, { text: 'Hi.', questionKey: 'q', about }));
    expect(both.message).toBe('a message is about one card (questionKey) or one part of the Blueprint (about), not both');
    // Phase 1's Markdown revision is a revision, but no document: nothing in it to be about.
    const old = start('Old');
    db.handle.prepare('INSERT INTO plan_blueprints (plan_id, revision, created_at, body) VALUES (?, 1, ?, ?)').run(old, at(1), '# Old\n\n- **R1** One list.');
    db.handle.prepare('UPDATE plans SET blueprint_revision = 1 WHERE id = ?').run(old);
    const markdown = refusal(() => ledger.addPlanOwnerMessage(old, { text: 'Hi.', about: { ...about, revision: 1 } }));
    expect([markdown.code, markdown.message]).toEqual(['plan_invalid', 'message about.revision 1 is not a Blueprint document of this plan']);
  });

  it('writes a document as Markdown in the Blueprint\'s order, with the decisions read from the answered cards', () => {
    const { ledger, start } = fixture();
    const pantry = PLAN_EXAMPLES[0]!;
    const id = planFor(ledger, start, pantry.cards, pantry.name);
    // Drawn while its two cards wait; the owner answers them after.
    const written = ledger.recordPlanBlueprint(id, { document: pantry.sent });
    ledger.answerPlanQuestion(id, 'data-storage', { answer: { kind: 'text', text: 'A shared account.' }, note: 'only if it stays cheap', cardRevision: 1 });
    ledger.answerPlanQuestion(id, 'sign-in', { answer: { kind: 'your-call' }, cardRevision: 1 });
    const view = ledger.getPlanView(id);
    ledger.starPlanIdea(id, 'recipes', { starred: true });
    ledger.keepPlanAssumption(id, 'household', { revision: 1 });
    const marks = ledger.getPlanView(id).marks;
    if (written.format !== 2) throw new Error('expected a document');
    const markdown = blueprintMarkdown(written.document, view.questions, { title: 'Pantry Pal', marks });
    const headings = markdown.split('\n').filter((line) => line.startsWith('#'));
    expect(headings).toEqual(['# Pantry Pal', '## How it works', '## What this is', '## Who it is for', '## What done looks like', '## In and out', '## Requirements', '## How it is built', '## Decisions', '## Assumed', '## Parked']);
    expect(markdown).toContain('Who takes part: You, Pantry Pal (the app), Your partner.');
    expect(markdown).toContain('3. **It goes on the shared list**, one list for both (Pantry Pal). You chose: A shared account. Pantry Pal puts oat milk on the one list you both share. Then: A small server keeps the list. (R1)');
    expect(markdown).toContain('4. **A small server keeps the list**, a coffee a month (behind the scenes).');
    expect(markdown).toContain('8. **Signal in the shop?** (Your partner, decision). Shops often have poor signal. Pantry Pal checks whether the tick can be sent now. Yes: Sync sends the tick. No signal: Their phone keeps the tick. (R4)');
    expect(markdown).toContain('- **R2** A change made by one shows for the other within a minute.');
    expect(markdown).toContain('- **Is there anything this must never do?** A shared account. Note: only if it stays cheap');
    // A card answered "your call" is a decision too, in the planner's words.
    expect(markdown).toContain('- **Is there anything this must never do?** Left to the planner.');
    expect(markdown).toContain('- One household of two people; no sharing beyond it. (kept by you)');
    expect(markdown).toContain('- Suggest a recipe from what is in the pantry. ★ (starred: it stays)');
    // The page leaves the flow out when it draws it; with no title, no heading.
    const page = blueprintMarkdown(written.document, view.questions, { flow: false });
    expect(page.split('\n')[0]).toBe('## What this is');
    expect(page).not.toContain('How it works');
    const dropped = exampleDocument(PLAN_EXAMPLES[1]!);
    expect(blueprintMarkdown(dropped, [])).toContain('- ~~**R6** Cafés pay online when they order.~~ (dropped)');
  });

  it('refuses each text past its length, each list past its size, and a name used twice, with the path of each', () => {
    const { ledger, start } = fixture();
    const id = start();
    const x = (length: number): string => 'x'.repeat(length);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: doc('A list.', {
      requirements: [{ id: 'R1', text: x(501) }],
      assumptions: [{ key: 'a', says: x(301), on: 'R1', quote: x(201) }, { key: 'b', says: 'B.', on: 7, quote: 'q' }],
      ideas: [{ key: 'i', text: x(301) }, { key: 'i', text: 'Again.' }],
      flow: { lanes: [{ id: 'you', name: x(41) }, { id: 'you', name: 'Again' }], steps: [
        { id: 'start', lane: 'you', kind: 'start', title: x(61), sub: x(61), what: x(601), next: 'd', colour: 'red' },
        { id: 'd', lane: 'you', kind: 'decision', title: 'D?', branches: [{ label: x(31), to: 'e' }, { label: 'b', to: 'e' }, { label: 'c', to: 'e' }, { label: 'd', to: 'e' }] },
        { id: 'e', lane: 'you', kind: 'end', title: 'E' },
      ] },
    }) }))).toEqual([
      { path: 'document.requirements[0].text', detail: 'must be at most 500 characters (it has 501)' },
      { path: 'document.assumptions[0].says', detail: 'must be at most 300 characters (it has 301)' },
      { path: 'document.assumptions[0].quote', detail: 'must be at most 200 characters (it has 201)' },
      { path: 'document.assumptions[1].on', detail: 'must be a section key or a requirement id' },
      { path: 'document.ideas[0].text', detail: 'must be at most 300 characters (it has 301)' },
      { path: 'document.ideas[1].key', detail: '"i" is used twice' },
      { path: 'document.flow.lanes[0].name', detail: 'must be at most 40 characters (it has 41)' },
      { path: 'document.flow.lanes[1].id', detail: '"you" is used twice' },
      { path: 'document.flow.steps[0].colour', detail: 'is not a field here (allowed: id, lane, kind, title, sub, what, icon, next, branches, behind, unsure, decidedBy, requirements)' },
      { path: 'document.flow.steps[0].title', detail: 'must be at most 60 characters (it has 61)' },
      { path: 'document.flow.steps[0].sub', detail: 'must be at most 60 characters (it has 61)' },
      { path: 'document.flow.steps[0].what', detail: 'must be at most 600 characters (it has 601)' },
      { path: 'document.flow.steps[1].branches', detail: 'has 4; at most 3 are allowed' },
      { path: 'document.flow.steps[1].branches[0].label', detail: 'must be at most 30 characters (it has 31)' },
    ]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: doc('A list.', {
      requirements: Array.from({ length: 201 }, (_, index) => ({ id: `R${index + 1}`, text: 'One.' })),
      assumptions: Array.from({ length: 101 }, (_, index) => ({ key: `a${index}`, says: 'One.' })),
      ideas: Array.from({ length: 101 }, (_, index) => ({ key: `i${index}`, text: 'One.' })),
    }) }))).toEqual([
      { path: 'document.requirements', detail: 'has 201; at most 200 are allowed' },
      { path: 'document.assumptions', detail: 'has 101; at most 100 are allowed' },
      { path: 'document.ideas', detail: 'has 101; at most 100 are allowed' },
    ]);
    const thirteen = (prefix: string): string[] => Array.from({ length: 13 }, (_, index) => `${prefix}${index + 1}`);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow(steps().map((step) => (step['id'] === 'add' ? { ...step, decidedBy: thirteen('k'), requirements: thirteen('R') } : step))) }))).toEqual([
      { path: 'document.flow.steps[1].decidedBy', detail: 'has 13; at most 12 are allowed' },
      { path: 'document.flow.steps[1].requirements', detail: 'has 13; at most 12 are allowed' },
    ]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow(steps({ id: 'add', lane: 'you', kind: 'step', title: 'Again', next: 'end' })) }))).toEqual([
      { path: 'document.flow.steps[3].id', detail: '"add" is used twice' },
    ]);
    expect(ledger.getPlanView(id).plan.blueprintRevision).toBe(0);
  });

  it('repeats at most 64 characters of any name it was sent, without control or text-direction characters, and names a branch by its place', () => {
    const { ledger, start } = fixture();
    const id = start();
    const x = (length: number): string => 'x'.repeat(length);
    const cut = (name: string): string => `${name.slice(0, 64)}…`;
    const refused = refusal(() => ledger.recordPlanBlueprint(id, { document: doc('A list.', {
      sections: { what: 'A list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.', [`k‮\n${x(200_000)}`]: 'x' },
    }) }));
    expect(refused.problems).toEqual([{ path: `document.sections.${cut(`k${x(200)}`)}`, detail: 'is not a field here (allowed: what, who, done, scope, today, how)' }]);
    expect(refused.message.length).toBeLessThan(300);
    // The plan's own envelope repeats a name the same way.
    expect(refusal(() => parsePlanCreate({ name: 'P', [`k‮\n${x(200)}`]: 1 }, managed)).message).toBe(`plan has an unknown field "${cut(`k${x(200)}`)}" (allowed: name, repo, game)`);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow(steps().map((step) => (step['id'] === 'add' ? { ...step, decidedBy: [`k‮${x(100)}`], requirements: [`R1${x(100)}`] } : step)), {
      requirements: [{ id: 'R1', text: 'One.' }],
      assumptions: [{ key: 'a', says: 'A.', on: `R‮${x(100)}`, quote: 'q' }, { key: 'b', says: 'B.', on: 'R1', quote: x(150) }],
    }) }))).toEqual([
      { path: 'document.assumptions[0].on', detail: `"${cut(`R${x(100)}`)}" is not a section (what, who, done, scope, today, how) or a requirement id` },
      { path: 'document.assumptions[1].quote', detail: `"${cut(x(150))}" is not in R1 as the page shows it (Markdown marks such as ** taken out): quote its exact words, so the page can mark them` },
      { path: 'document.flow.steps[1].decidedBy[0]', detail: `"${cut(`k${x(100)}`)}" is neither an answered card of this plan nor an assumption in this document` },
      { path: 'document.flow.steps[1].requirements[0]', detail: `${cut(`R1${x(100)}`)} is not a requirement in this document` },
    ]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow(steps().map((step) => (step['id'] === 'add' ? { ...step, decidedBy: [x(100), x(100)] } : step))) }))).toEqual([
      { path: 'document.flow.steps[1].decidedBy[1]', detail: `"${cut(x(100))}" is named twice` },
    ]);
    // Each branch is named by its own place in the list.
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow([
      { id: 'start', lane: 'you', kind: 'start', title: 'S', next: 'd' },
      { id: 'd', lane: 'you', kind: 'decision', title: 'D?', branches: [{ label: 'A', to: 'end' }, { label: 'B', to: 'nope' }, { label: 'C', to: 'nope' }] },
      { id: 'end', lane: 'app', kind: 'end', title: 'E' },
    ]) }))).toEqual([
      { path: 'document.flow.steps[1].branches[2].to', detail: 'two branches of step "d" go to "nope"' },
      { path: 'document.flow.steps[1].branches[1].to', detail: '"nope" is not a step (steps: start, d, end)' },
    ]);
  });

  it('finds a quote in the words the page shows, Markdown marks taken out, and not in the marks themselves', () => {
    const { ledger, start } = fixture();
    const id = start();
    const quoted = (quote: string, on = 'what') => doc('Both phones agree **within** a minute, on [the shared list](https://example.com).\n\n- one `fast` sync', {
      requirements: [{ id: 'R1', text: 'A change shows on the _other_ phone.' }],
      assumptions: [{ key: 'speed', says: 'A minute is fast enough.', on, quote }],
    });
    for (const [quote, on] of [['agree within a minute', 'what'], ['on the shared list', 'what'], ['one fast sync', 'what'], ['on the other phone', 'R1']] as const) {
      expect(ledger.recordPlanBlueprint(id, { document: quoted(quote, on) }).format, quote).toBe(2);
    }
    for (const [quote, on] of [['**within**', 'what'], ['(https://example.com)', 'what'], ['- one', 'what'], ['_other_', 'R1'], ['a minute, on the shared list.\none', 'what']] as const) {
      expect(problems(() => ledger.recordPlanBlueprint(id, { document: quoted(quote, on) })).map((problem) => problem.path), quote).toEqual(['document.assumptions[0].quote']);
    }
  });

  it('gives a step a picture from the drawing\'s set, none when it is left out, and refuses a name outside the set', () => {
    const { ledger, start } = fixture();
    const id = start();
    const written = ledger.recordPlanBlueprint(id, { document: withFlow(steps().map((step) => (step['id'] === 'add' ? { ...step, icon: 'barcode' } : step))) });
    expect(written.format === 2 && written.document.flow?.steps.map((step) => step.icon)).toEqual([null, 'barcode', null]);
    // `null` is how a stored step says it has none: sent back as stored, it is taken.
    const stored = ledger.recordPlanBlueprint(id, { document: written.format === 2 ? { ...written.document, sections: { ...written.document.sections, what: 'Sent back.' } } : null });
    expect(stored.format === 2 && stored.document.flow?.steps.map((step) => step.icon)).toEqual([null, 'barcode', null]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow(steps().map((step) => (step['id'] === 'add' ? { ...step, icon: 'rocket' } : step['id'] === 'end' ? { ...step, icon: 7 } : step))) }))).toEqual([
      { path: 'document.flow.steps[1].icon', detail: 'must be one of flag, barcode, list, server, eye, check, signal, sync, phone, clock, listcheck, home, done, bell, basket, sheet, oven, map, van, message, calendar, question' },
      { path: 'document.flow.steps[2].icon', detail: 'must be one of flag, barcode, list, server, eye, check, signal, sync, phone, clock, listcheck, home, done, bell, basket, sheet, oven, map, van, message, calendar, question' },
    ]);
    expect(PLAN_EXAMPLES.every((example) => exampleDocument(example).flow?.steps.every((step) => step.icon !== null))).toBe(true);
  });

  it('holds the flow\'s rules in the diagram as drawn, behind-the-scenes steps hidden: one app lane, and a dashed step only where a plain step is', () => {
    const { ledger, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [openCard('c')]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: doc('A list.', { flow: { lanes: [...lanes, { id: 'app2', name: 'Second app', app: true }], steps: steps() } }) }))).toEqual([
      { path: 'document.flow.lanes[2].app', detail: 'only one lane is the app, and "app" already is: mark the plan\'s people without "app"' },
    ]);
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow([
      { id: 'start', lane: 'you', kind: 'start', title: 'S', next: 'ask', unsure: 'c' },
      { id: 'ask', lane: 'you', kind: 'decision', title: 'A?', branches: [{ label: 'Round', to: 'h1' }, { label: 'On', to: 'h2' }, { label: 'Direct', to: 'end' }], unsure: 'c' },
      { id: 'h1', behind: true, kind: 'step', title: 'H1', next: 'ask' },
      { id: 'h2', behind: true, kind: 'step', title: 'H2', next: 'h3' },
      { id: 'h3', behind: true, kind: 'step', title: 'H3', next: 'end' },
      { id: 'end', lane: 'app', kind: 'end', title: 'E', unsure: 'c' },
    ]) }))).toEqual([
      { path: 'document.flow.steps[0].unsure', detail: 'step "start" is a start; only a plain step waits on a card' },
      { path: 'document.flow.steps[1].branches[0].to', detail: 'step "ask" leads back to itself once the behind-the-scenes steps (h1) are hidden: lead it on to another step' },
      { path: 'document.flow.steps[1].branches[2].to', detail: 'two branches of step "ask" reach "end" once the behind-the-scenes steps (h2, h3) are hidden: lead them to different steps' },
      { path: 'document.flow.steps[1].unsure', detail: 'step "ask" is a decision; only a plain step waits on a card' },
      { path: 'document.flow.steps[5].unsure', detail: 'step "end" is an end; only a plain step waits on a card' },
    ]);
    // A shown step that leads into hidden steps that loop among themselves:
    // refused, never followed for ever.
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow([
      { id: 'start', lane: 'you', kind: 'start', title: 'S', next: 'h1' },
      { id: 'h1', behind: true, kind: 'step', title: 'H1', next: 'h2' },
      { id: 'h2', behind: true, kind: 'step', title: 'H2', next: 'h1' },
      { id: 'end', lane: 'app', kind: 'end', title: 'E' },
    ]) }))).toEqual([
      { path: 'document.flow.steps[0]', detail: 'step "start" never reaches an end' },
      { path: 'document.flow.steps[1]', detail: 'step "h1" never reaches an end' },
      { path: 'document.flow.steps[2]', detail: 'step "h2" never reaches an end' },
      { path: 'document.flow.steps[3]', detail: 'step "end" cannot be reached from the start "start"' },
    ]);
    // Through hidden steps that lead on to different steps: fine. (A hidden
    // step has one way on, so a loop of hidden steps never comes out.)
    expect(ledger.recordPlanBlueprint(id, { document: withFlow([
      { id: 'start', lane: 'you', kind: 'start', title: 'S', next: 'ask' },
      { id: 'ask', lane: 'you', kind: 'decision', title: 'A?', branches: [{ label: 'Round', to: 'h1' }, { label: 'On', to: 'add' }] },
      { id: 'h1', behind: true, kind: 'step', title: 'H1', next: 'end' },
      { id: 'add', lane: 'you', kind: 'step', title: 'Add', next: 'end', unsure: 'c' },
      { id: 'end', lane: 'app', kind: 'end', title: 'E' },
    ]) }).revision).toBe(1);
  });

  it('keeps card keys and assumption keys apart, and names in decidedBy only answered cards: a waiting card belongs in unsure', () => {
    const { ledger, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [openCard('buzz'), openCard('sync')]);
    ledger.answerPlanQuestion(id, 'sync', { answer: { kind: 'your-call' }, cardRevision: 1 });
    expect(problems(() => ledger.recordPlanBlueprint(id, { document: withFlow(steps().map((step) => (step['id'] === 'add' ? { ...step, decidedBy: ['sync', 'buzz'] } : step)), {
      assumptions: [{ key: 'sync', says: 'Sync is quick.' }],
    }) }))).toEqual([
      { path: 'document.assumptions[0].key', detail: '"sync" is the key of a card of this plan: give the assumption a key of its own, so a step\'s "decidedBy" names one thing' },
      { path: 'document.flow.steps[1].decidedBy[1]', detail: 'the card "buzz" still waits for the owner: a step that waits on it names it in "unsure"; "decidedBy" names answered cards and assumptions' },
    ]);
    ledger.recordPlanBlueprint(id, { document: withFlow(steps().map((step) => (step['id'] === 'add' ? { ...step, decidedBy: ['sync', 'quick'], unsure: 'buzz' } : step)), {
      assumptions: [{ key: 'quick', says: 'Sync is quick.' }],
    }) });
    // Nor may a card take an assumption's key.
    const taken = refusal(() => ledger.askPlanQuestions(id, [openCard('quick')]));
    expect([taken.code, taken.status, taken.message]).toEqual(['plan_invalid', 400,
      'card key "quick" is the key of an assumption in the Blueprint: give the card a key of its own, so a step\'s "decidedBy" names one thing']);
    expect(ledger.getPlanView(id).questions.map((question) => question.key)).toEqual(['buzz', 'sync']);
  });

  it('keeps the cards and the Blueprint in step: no card is asked while it is agreed, none withdrawn while a step rests on it, so the Blueprint is redrawn first', () => {
    const { ledger, events, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [openCard('buzz')]);
    const resting = (more: Record<string, unknown> = {}) => withFlow(steps(
      { id: 'also', lane: 'you', kind: 'step', title: 'Also', next: 'end', unsure: 'buzz' },
    ).map((step) => (step['id'] === 'add' ? { ...step, next: 'also', unsure: 'buzz' } : step)), more);
    ledger.recordPlanBlueprint(id, { document: resting() });
    const withdrawn = refusal(() => ledger.withdrawPlanQuestion(id, 'buzz'));
    expect([withdrawn.code, withdrawn.status, withdrawn.message]).toEqual(['card_in_blueprint', 409,
      'the Blueprint\'s steps "add", "also" rest on the card "buzz": write the Blueprint without it first, then withdraw the card']);
    ledger.recordPlanBlueprint(id, { document: withFlow(steps()) });
    ledger.withdrawPlanQuestion(id, 'buzz');
    expect(ledger.getPlanView(id).questions[0]?.status).toBe('withdrawn');

    // Agreed: a new card, a reworded one or one asked again waits for the Blueprint back in drafting.
    ledger.askPlanQuestions(id, [openCard('settled')]);
    ledger.answerPlanQuestion(id, 'settled', { answer: { kind: 'your-call' }, cardRevision: 1 });
    ledger.recordPlanBlueprint(id, { document: withFlow(steps(), AGREED) });
    const before = events.length;
    // A card sent again as it stands changes nothing, so it is no ask.
    expect(ledger.askPlanQuestions(id, [openCard('settled')]).map((question) => question.status)).toEqual(['answered']);
    for (const card of [openCard('late'), openCard('buzz')]) {
      const agreed = refusal(() => ledger.askPlanQuestions(id, [card]));
      expect([agreed.code, agreed.status, agreed.message]).toEqual(['blueprint_agreed', 409,
        'the Blueprint is agreed, and an agreed Blueprint has no card waiting: write the Blueprint back to drafting first ("shape": "drafting"), then ask']);
    }
    expect([events.length, ledger.getPlanView(id).questions.map((question) => question.status)]).toEqual([before, ['withdrawn', 'answered']]);
    ledger.recordPlanBlueprint(id, { document: withFlow(steps(), { ...AGREED, shape: 'drafting' }) });
    expect(ledger.askPlanQuestions(id, [openCard('late')]).map((question) => question.key)).toEqual(['late']);
  });

  it('lists each plan with the shape of its current Blueprint, read only from a document, and when its longest-waiting card was asked', () => {
    const { db, ledger, start } = fixture();
    const markdown = start('Markdown', at(0));
    db.handle.prepare('INSERT INTO plan_blueprints (plan_id, revision, created_at, body) VALUES (?, 1, ?, ?)').run(markdown, at(1), '# Not JSON {');
    db.handle.prepare('UPDATE plans SET blueprint_revision = 1, updated_at = ? WHERE id = ?').run(at(1), markdown);
    const drafting = start('Drafting', at(2));
    ledger.askPlanQuestions(drafting, [openCard('first')], at(3));
    ledger.askPlanQuestions(drafting, [openCard('second')], at(4));
    ledger.parkPlanQuestion(drafting, 'first', at(5));
    ledger.recordPlanBlueprint(drafting, { document: doc() }, at(6));
    const agreed = start('Agreed', at(7));
    ledger.askPlanQuestions(agreed, [openCard('answered')], at(8));
    ledger.answerPlanQuestion(agreed, 'answered', { answer: { kind: 'your-call' }, cardRevision: 1 }, 'owner', at(9));
    ledger.recordPlanBlueprint(agreed, { document: doc('A list.', AGREED) }, at(10));
    const archived = start('Archived', at(11));
    ledger.askPlanQuestions(archived, [openCard('left')], at(12));
    ledger.archivePlan(archived, at(13));
    const none = start('None', at(14));
    const summary = (id: string) => {
      const plan = ledger.listPlans().find((entry) => entry.id === id)!;
      return [plan.name, plan.shape, plan.openQuestions, plan.oldestWaitingAt];
    };
    expect([markdown, drafting, agreed, archived, none].map(summary)).toEqual([
      ['Markdown', null, 0, null],
      ['Drafting', 'drafting', 2, at(3)],
      ['Agreed', 'agreed', 0, null],
      ['Archived', null, 0, null],
      ['None', null, 0, null],
    ]);
  });

  it('writes a dashed step with its card\'s question while the card waits, and says "kept by you" only while the assumption reads as it was kept', () => {
    const { ledger, start } = fixture();
    const id = start();
    ledger.askPlanQuestions(id, [openCard('buzz')]);
    const written = ledger.recordPlanBlueprint(id, { document: withFlow(steps().map((step) => (step['id'] === 'add' ? { ...step, unsure: 'buzz' } : step)), {
      assumptions: [{ key: 'speed', says: 'A minute is fast enough.' }],
    }) });
    if (written.format !== 2) throw new Error('expected a document');
    const kept = ledger.keepPlanAssumption(id, 'speed', { revision: 1 });
    const markdown = blueprintMarkdown(written.document, ledger.getPlanView(id).questions, { marks: [kept] });
    expect(markdown).toContain('2. **You add it** (You). Waiting on your answer: Is there anything this must never do? Then: On the list.');
    expect(markdown).toContain('- A minute is fast enough. (kept by you)');
    // An older revision's words, or a mark on other words: no "kept by you".
    const reworded = { ...written.document, assumptions: [{ ...written.document.assumptions[0]!, says: 'Ten seconds at most.' }] };
    const older = blueprintMarkdown(reworded, ledger.getPlanView(id).questions, { marks: [kept] });
    expect(older.split('\n')).toContain('- Ten seconds at most.');
    expect(older).not.toContain('kept by you');
  });

  it('takes the example in roles/margo.md as it is written there', () => {
    const role = readFileSync(join(import.meta.dirname, '..', 'roles', 'margo.md'), 'utf-8');
    const example = /```json\n([\s\S]*?)\n```/u.exec(role)?.[1];
    expect(example).toBeDefined();
    const parsed = parseBlueprintDocument(JSON.parse(example!), { previous: null, cards: [{ key: 'data-storage', status: 'open' }, { key: 'sign-in', status: 'answered' }], setUpFirst: false });
    expect(parsed.flow?.steps.map((step) => step.kind)).toEqual(['start', 'step', 'step', 'decision', 'step', 'step', 'end']);
    expect(parsed.requirements.map((requirement) => requirement.id)).toEqual(['R1', 'R2', 'R3']);
  });
});

describe('plans: what the Blueprint was drawn from', () => {
  /** A plan with one card, `speed`, and the owner's words a settle can quote. */
  function speedPlan(f: ReturnType<typeof fixture>): string {
    const id = f.start('Pantry Pal', at(0));
    f.ledger.askPlanQuestions(id, [optionsCard('speed')], at(0));
    f.ledger.addPlanOwnerMessage(id, { text: 'Put it on a shared account.' }, at(0));
    return id;
  }
  const choose = (f: ReturnType<typeof fixture>, id: string, optionId: string, minute: number, note: string | null = null) =>
    f.ledger.answerPlanQuestion(id, 'speed', { answer: { kind: 'option', optionId }, note, cardRevision: 1 }, 'owner', at(minute));
  const changed = (f: ReturnType<typeof fixture>, id: string): boolean | undefined =>
    f.ledger.getPlanView(id).questions.find((question) => question.key === 'speed')?.changedSinceBlueprint;
  /** A Blueprint whose step `keep` is drawn from the card `speed`. */
  const drawn = (keep: Record<string, unknown> = {}): Record<string, unknown> => doc('Two people, one list.', { flow: { lanes: [{ id: 'you', name: 'You' }], steps: [
    { id: 'start', lane: 'you', kind: 'start', title: 'Open the list', next: 'keep' },
    { id: 'keep', lane: 'you', kind: 'step', title: 'Keep it', next: 'end', decidedBy: ['speed'], ...keep },
    { id: 'end', lane: 'you', kind: 'end', title: 'Done' },
  ] } });
  const owedThrough = (f: ReturnType<typeof fixture>, id: string): number => f.ledger.pendingPlanMessages(id).at(-1)!.id;
  const readRow = (f: ReturnType<typeof fixture>, id: string): unknown =>
    f.db.handle.prepare('SELECT planner_read, planner_dealt FROM plans WHERE id = ?').get(id);

  it('an answer given after her turn began, before she read the plan herself, is one she drew from; a card that waits has no answer to be out of date', () => {
    const f = fixture();
    const id = speedPlan(f);
    f.ledger.beginPlannerTurn(id);
    // The owner answers while her turn's message is on its way; her own read shows it.
    choose(f, id, 'on-phone', 1);
    expect(f.ledger.plannerReadsPlan(id).questions.find((question) => question.key === 'speed')?.answer).toEqual({ kind: 'option', optionId: 'on-phone' });
    f.ledger.recordPlanBlueprint(id, { document: drawn() }, at(2));
    expect(changed(f, id)).toBe(false);
    f.ledger.askPlanQuestions(id, [openCard('later')], at(3));
    expect(f.ledger.getPlanView(id).questions.map((question) => [question.key, question.changedSinceBlueprint])).toEqual([['speed', false], ['later', false]]);
  });

  it('an answer changed after her own read, and back to what her turn began with, reads as changed: she drew from what she read', () => {
    const f = fixture();
    const id = speedPlan(f);
    choose(f, id, 'on-phone', 1);
    f.ledger.beginPlannerTurn(id);
    choose(f, id, 'shared-account', 2);
    f.ledger.plannerReadsPlan(id);
    f.ledger.recordPlanBlueprint(id, { document: drawn() }, at(3));
    expect(changed(f, id)).toBe(false);
    choose(f, id, 'on-phone', 4);
    expect(changed(f, id)).toBe(true);
  });

  it('her read outside a running turn only reads, and an answer recorded as hers outside one joins no read', () => {
    const f = fixture();
    const id = speedPlan(f);
    f.ledger.plannerReadsPlan(id);
    expect(readRow(f, id)).toEqual({ planner_read: null, planner_dealt: null });
    f.ledger.beginPlannerTurn(id);
    f.ledger.endPlannerTurn(id);
    const ended = readRow(f, id);
    f.ledger.answerPlanQuestion(id, 'speed', { answer: { kind: 'option', optionId: 'shared-account' }, note: 'a shared account', cardRevision: 1 }, 'planner', at(1));
    expect(readRow(f, id)).toEqual(ended);
    expect(f.ledger.plannerReadsPlan(id)).toEqual(f.ledger.getPlanView(id));
    expect(readRow(f, id)).toEqual(ended);
  });

  it('an answer she settled before she wrote, in the same turn, is one the revision knew, and her next turn does not list it', () => {
    const f = fixture();
    const id = speedPlan(f);
    f.ledger.beginPlannerTurn(id);
    f.ledger.answerPlanQuestion(id, 'speed', { answer: { kind: 'option', optionId: 'shared-account' }, note: 'a shared account', cardRevision: 1 }, 'planner', at(1));
    f.ledger.recordPlanBlueprint(id, { document: drawn() }, at(2));
    f.ledger.recordPlannerReply(id, { text: 'Noted.', throughMessageId: owedThrough(f, id) }, at(3));
    expect(changed(f, id)).toBe(false);
    const next = f.ledger.beginPlannerTurn(id);
    expect(changedSinceRead(next.view, next.dealt).answered).toEqual([]);
  });

  it('a write outside a running turn records the answers as they stand, after a turn that ended well and after one that did not', () => {
    const f = fixture();
    const id = speedPlan(f);
    f.ledger.beginPlannerTurn(id);
    f.ledger.recordPlannerReply(id, { text: 'Noted.', throughMessageId: owedThrough(f, id) }, at(1));
    choose(f, id, 'on-phone', 2);
    f.ledger.recordPlanBlueprint(id, { document: drawn() }, at(3));
    expect(changed(f, id)).toBe(false);
    f.ledger.beginPlannerTurn(id);
    f.ledger.endPlannerTurn(id);
    choose(f, id, 'shared-account', 4);
    f.ledger.recordPlanBlueprint(id, { document: drawn({ title: 'Keep it on the account' }) }, at(5));
    expect([changed(f, id), f.ledger.getPlanView(id).plan.blueprintRevision]).toEqual([false, 2]);
  });

  it('her read takes the answers only: a mark the owner makes or takes off after her turn began is news on her next turn', () => {
    const f = fixture();
    const id = f.start('Pantry Pal', at(0));
    f.ledger.recordPlanBlueprint(id, { document: doc('A list.', { assumptions: [{ key: 'quiet', says: 'Quietly.' }], ideas: [{ key: 'reminders', text: 'Remind before food goes off.' }] }) }, at(0));
    f.ledger.starPlanIdea(id, 'reminders', { starred: true }, at(1));
    f.ledger.addPlanOwnerMessage(id, { text: 'Keep the reminders.' }, at(1));
    f.ledger.beginPlannerTurn(id);
    f.ledger.recordPlannerReply(id, { text: 'Noted.', throughMessageId: owedThrough(f, id) }, at(2));
    // Her next turn's message is on its way when the owner takes the star off
    // and keeps the assumption; she then reads the plan, which shows neither
    // mark as a change.
    f.ledger.addPlanOwnerMessage(id, { text: 'Next.' }, at(3));
    f.ledger.beginPlannerTurn(id);
    f.ledger.starPlanIdea(id, 'reminders', { starred: false }, at(4));
    f.ledger.keepPlanAssumption(id, 'quiet', { revision: 1 }, at(4));
    f.ledger.plannerReadsPlan(id);
    expect(readRow(f, id)).toMatchObject({ planner_read: expect.stringContaining('"starred":{"reminders":"Remind before food goes off."}') });
    f.ledger.recordPlannerReply(id, { text: 'Noted.', throughMessageId: owedThrough(f, id) }, at(5));
    f.ledger.addPlanOwnerMessage(id, { text: 'And now?' }, at(6));
    const next = f.ledger.beginPlannerTurn(id);
    expect(changedSinceRead(next.view, next.dealt).marks).toEqual([
      { kind: 'kept', key: 'quiet', text: 'Quietly.' },
      { kind: 'unstarred', key: 'reminders', text: 'Remind before food goes off.' },
    ]);
  });

  it('a dashed step names only a card that waits: answered before her read or after it, the step is refused dashed and drawn as decided', () => {
    const answered = { path: 'document.flow.steps[1].unsure', detail: 'the card "speed" is answered: draw the step as decided (leave "unsure" out and name the card in "decidedBy")' };
    const dashed = drawn({ decidedBy: [], unsure: 'speed' });
    // Answered after her turn began, before her read: she read it.
    const before = fixture();
    const read = speedPlan(before);
    before.ledger.beginPlannerTurn(read);
    choose(before, read, 'on-phone', 1);
    before.ledger.plannerReadsPlan(read);
    expect(problems(() => before.ledger.recordPlanBlueprint(read, { document: dashed }, at(2)))).toEqual([answered]);
    expect(problems(() => before.ledger.recordPlanBlueprint(read, { document: { ...dashed, ...AGREED } }, at(2)))).toEqual([answered]);
    before.ledger.recordPlanBlueprint(read, { document: drawn() }, at(2));
    expect(changed(before, read)).toBe(false);
    // Answered after her read, before her write: drawn as decided, from an
    // answer she did not read, so the step reads as changed since.
    const after = fixture();
    const unread = speedPlan(after);
    after.ledger.beginPlannerTurn(unread);
    after.ledger.plannerReadsPlan(unread);
    choose(after, unread, 'on-phone', 1);
    expect(problems(() => after.ledger.recordPlanBlueprint(unread, { document: dashed }, at(2)))).toEqual([answered]);
    after.ledger.recordPlanBlueprint(unread, { document: drawn() }, at(2));
    expect(changed(after, unread)).toBe(true);
  });

  it('a read stored without saying whether its turn runs is refused by name', () => {
    const f = fixture();
    const id = speedPlan(f);
    f.db.handle.prepare('UPDATE plans SET planner_read = ? WHERE id = ?').run(JSON.stringify({ turn: 1, answers: {}, kept: {}, starred: {} }), id);
    expect(() => f.ledger.beginPlannerTurn(id)).toThrow(`plans.planner_read of "${id}" does not say whether its turn runs`);
  });

  it('a plan phase 1 served counts the cards answered by the owner\'s newest delivered message, in its millisecond too, as dealt with, so her first turn lists only the later ones', () => {
    const f = fixture();
    const id = f.start('Pantry Pal', at(0));
    f.ledger.askPlanQuestions(id, [optionsCard('speed'), optionsCard('store'), optionsCard('colour'), optionsCard('later')], at(0));
    const option = (key: string, optionId: string, minute: number) =>
      f.ledger.answerPlanQuestion(id, key, { answer: { kind: 'option', optionId }, cardRevision: 1 }, 'owner', at(minute));
    // Phase 1's two turns: each message delivered and replied to, and no read of the plan recorded.
    option('speed', 'on-phone', 1);
    const first = f.ledger.addPlanOwnerMessage(id, { text: 'Go on.' }, at(2));
    f.ledger.recordPlannerReply(id, { text: 'Noted.', throughMessageId: first.id }, at(3));
    option('store', 'shared-account', 4);
    // Answered in the same millisecond as the newest delivered message: phase 1 listed only later ones.
    option('colour', 'on-phone', 5);
    const second = f.ledger.addPlanOwnerMessage(id, { text: 'And the store?' }, at(5));
    f.ledger.recordPlannerReply(id, { text: 'Noted.', throughMessageId: second.id }, at(6));
    f.db.handle.prepare('UPDATE plans SET planner_read = NULL, planner_dealt = NULL WHERE id = ?').run(id);
    option('later', 'shared-account', 7);
    f.ledger.addPlanOwnerMessage(id, { text: 'And later?' }, at(8));
    const turn = f.ledger.beginPlannerTurn(id);
    const chosen = (optionId: string) => ({ answer: { kind: 'option', optionId }, note: null });
    expect(turn.dealt).toEqual({ turn: 0, answers: { speed: chosen('on-phone'), store: chosen('shared-account'), colour: chosen('on-phone') }, kept: {}, starred: {} });
    expect(changedSinceRead(turn.view, turn.dealt).answered.map((question) => question.key)).toEqual(['later']);
    // A plan no turn served has dealt with nothing yet.
    const fresh = speedPlan(f);
    choose(f, fresh, 'on-phone', 6);
    expect(f.ledger.beginPlannerTurn(fresh).dealt).toBeNull();
  });

  it('an answer changed and changed back reads as the one the revision was drawn from', () => {
    const f = fixture();
    const id = speedPlan(f);
    choose(f, id, 'on-phone', 1);
    // No Blueprint yet: nothing to be out of date with.
    expect(changed(f, id)).toBe(false);
    f.ledger.beginPlannerTurn(id);
    f.ledger.recordPlanBlueprint(id, { document: doc() }, at(2));
    expect(changed(f, id)).toBe(false);
    choose(f, id, 'shared-account', 3);
    expect(changed(f, id)).toBe(true);
    choose(f, id, 'on-phone', 4);
    expect(changed(f, id)).toBe(false);
    // The note is part of the answer.
    choose(f, id, 'on-phone', 5, 'only if it stays cheap');
    expect(changed(f, id)).toBe(true);
  });

  it('a turn that read the new answer and sent the same document again brings the revision up to date', () => {
    const f = fixture();
    const id = speedPlan(f);
    choose(f, id, 'on-phone', 1);
    f.ledger.beginPlannerTurn(id);
    const first = f.ledger.recordPlanBlueprint(id, { document: doc() }, at(2));
    choose(f, id, 'shared-account', 3);
    expect(changed(f, id)).toBe(true);
    // Sent again before a turn read the change: it still knows the old answer.
    expect(f.ledger.recordPlanBlueprint(id, { document: doc() }, at(4))).toEqual(first);
    expect(changed(f, id)).toBe(true);
    f.ledger.beginPlannerTurn(id);
    const before = f.events.length;
    expect(f.ledger.recordPlanBlueprint(id, { document: doc() }, at(5))).toEqual(first);
    expect([changed(f, id), f.ledger.getPlanView(id).plan.blueprintRevision]).toEqual([false, 1]);
    expect(f.events.slice(before).map((event) => [event.kind, event.payload])).toEqual([['plan.blueprint.read', { planId: id, revision: 1 }]]);
    // Once more: nothing new to record, no event.
    f.ledger.recordPlanBlueprint(id, { document: doc() }, at(6));
    expect(f.events.length).toBe(before + 1);
  });

  it('an answer she settles after she wrote the revision is newer than it, in the same turn and from the same message', () => {
    const f = fixture();
    const id = speedPlan(f);
    f.ledger.beginPlannerTurn(id);
    f.ledger.recordPlanBlueprint(id, { document: doc() }, at(1));
    f.ledger.answerPlanQuestion(id, 'speed', { answer: { kind: 'option', optionId: 'shared-account' }, note: 'a shared account', cardRevision: 1 }, 'planner', at(2));
    expect(changed(f, id)).toBe(true);
    // Settled, drawn from, then settled again from the same owner message:
    // the step was drawn from the first answer, so the second is newer.
    const again = speedPlan(f);
    f.ledger.beginPlannerTurn(again);
    f.ledger.answerPlanQuestion(again, 'speed', { answer: { kind: 'option', optionId: 'shared-account' }, note: 'a shared account', cardRevision: 1 }, 'planner', at(1));
    f.ledger.recordPlanBlueprint(again, { document: drawn() }, at(2));
    expect(changed(f, again)).toBe(false);
    f.ledger.answerPlanQuestion(again, 'speed', { answer: { kind: 'option', optionId: 'on-phone' }, note: 'Put it on a shared account.', cardRevision: 1 }, 'planner', at(3));
    expect(changed(f, again)).toBe(true);
    // A later turn's settle is news to a revision an earlier turn wrote.
    const other = speedPlan(f);
    f.ledger.beginPlannerTurn(other);
    f.ledger.recordPlanBlueprint(other, { document: doc() }, at(1));
    f.ledger.beginPlannerTurn(other);
    f.ledger.answerPlanQuestion(other, 'speed', { answer: { kind: 'option', optionId: 'shared-account' }, note: 'a shared account', cardRevision: 1 }, 'planner', at(2));
    expect(changed(f, other)).toBe(true);
  });

  it('an owner answer given while her turn ran, after it read the plan, is one the revision it wrote did not know', () => {
    const f = fixture();
    const id = speedPlan(f);
    f.ledger.beginPlannerTurn(id);
    choose(f, id, 'on-phone', 1);
    // Her revision is written after the answer: the clock would call it known.
    f.ledger.recordPlanBlueprint(id, { document: doc() }, at(2));
    expect(changed(f, id)).toBe(true);
  });

  it('a card answered twice, the second time while her turn ran, reads as changed', () => {
    const f = fixture();
    const id = speedPlan(f);
    choose(f, id, 'on-phone', 1);
    f.ledger.beginPlannerTurn(id);
    choose(f, id, 'shared-account', 2);
    f.ledger.recordPlanBlueprint(id, { document: doc() }, at(3));
    expect(changed(f, id)).toBe(true);
    // A phase-1 Markdown revision records nothing: no card reads as changed against it.
    f.db.handle.prepare('INSERT INTO plan_blueprints (plan_id, revision, created_at, body) VALUES (?, 2, ?, ?)').run(id, at(4), '# Old');
    f.db.handle.prepare('UPDATE plans SET blueprint_revision = 2 WHERE id = ?').run(id);
    expect(changed(f, id)).toBe(false);
  });
});
