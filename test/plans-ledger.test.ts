import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus, type BusEvent } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import {
  MAX_OPEN_PLAN_QUESTIONS,
  parseBlueprintBody,
  parsePlanCreate,
  parsePlanQuestion,
  parsePlanQuestions,
  PLAN_BLUEPRINT_MAX_CHARS,
  PlanError,
  type PlanQuestionInput,
} from '../src/ledger/plans.js';
import { assertOwnerFacingText, assertOwnerPlainText } from '../src/notifications/owner-language.js';

/**
 * Plan room storage (#693, docs/PLAN-ROOM.md): a plan, its Blueprint
 * revisions and the question deck, with the rules the storage enforces
 * (never asked twice, a short deck, plain words on the card face).
 */

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gru-plans-ledger-'));
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const events: BusEvent[] = [];
  bus.subscribe((event) => { if (event.kind.startsWith('plan.')) events.push(event); });
  const ledger = new LedgerApi(db.handle, { bus });
  closes.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const kinds = (): string[] => events.map((event) => event.kind);
  return { ledger, events, kinds };
}

const optionsCard = (key: string, extra: Record<string, unknown> = {}): PlanQuestionInput => parsePlanQuestion({
  key,
  kind: 'options',
  question: 'Where does the list live?',
  context: 'Both of you need the same list on two phones.',
  tag: 'hard to undo later',
  options: [
    { id: 'shared', label: 'A shared account', consequence: 'Both phones always agree. Needs a small server.' },
    { id: 'local', label: 'On each phone', consequence: 'No server. The list can be hours out of date.' },
  ],
  recommendedOption: 'shared',
  recommendation: 'A shared account: the only one that keeps both phones in step.',
  ...extra,
});
const keepCard = (key: string): PlanQuestionInput => parsePlanQuestion({
  key, kind: 'keep', question: 'Keep it as a web app?', context: 'It works on both phones today.', keep: 'A web app',
});
const openCard = (key: string): PlanQuestionInput => parsePlanQuestion({
  key, kind: 'open', question: 'Is there anything this must never do?', context: 'One line is enough.',
});

function refusal(run: () => unknown): PlanError {
  try {
    run();
  } catch (error) {
    if (error instanceof PlanError) return error;
    throw error;
  }
  throw new Error('expected a PlanError, and nothing was refused');
}

describe('plans: the plan and its Blueprint', () => {
  it('starts a plan in planning with no Blueprint and no questions, and lists it', () => {
    const { ledger, events } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null }, '2026-12-13T10:00:00.000Z');
    expect(plan).toMatchObject({ name: 'Pantry Pal', repo: null, status: 'planning', blueprintRevision: 0 });
    expect(plan.id).toMatch(/^plan-[0-9a-f]{12}$/);
    expect(ledger.getPlanView(plan.id)).toEqual({ plan, blueprint: null, questions: [] });
    expect(ledger.listPlans()).toEqual([{ ...plan, openQuestions: 0 }]);
    expect(events.map((event) => [event.kind, event.payload])).toEqual([
      ['plan.created', { planId: plan.id, name: 'Pantry Pal', repo: null }],
    ]);
  });

  it('keeps the Blueprint as numbered revisions and treats the same text as no change', () => {
    const { ledger, kinds } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: 'pantry' });
    const first = ledger.recordPlanBlueprint(plan.id, { body: '# Pantry Pal\n\nWho it is for.' }, '2026-12-13T10:01:00.000Z');
    expect(first).toEqual({ planId: plan.id, revision: 1, createdAt: '2026-12-13T10:01:00.000Z', body: '# Pantry Pal\n\nWho it is for.' });
    expect(ledger.recordPlanBlueprint(plan.id, { body: '# Pantry Pal\n\nWho it is for.' })).toEqual(first);
    const second = ledger.recordPlanBlueprint(plan.id, { body: '# Pantry Pal\n\nTwo people, one list.', expectedRevision: 1 });
    expect(second.revision).toBe(2);
    const view = ledger.getPlanView(plan.id);
    expect(view.plan.blueprintRevision).toBe(2);
    expect(view.blueprint?.body).toBe('# Pantry Pal\n\nTwo people, one list.');
    expect(kinds()).toEqual(['plan.created', 'plan.blueprint', 'plan.blueprint']);
  });

  it('refuses a Blueprint written against an older revision and keeps the newer one', () => {
    const { ledger } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    ledger.recordPlanBlueprint(plan.id, { body: 'one' });
    ledger.recordPlanBlueprint(plan.id, { body: 'two' });
    const stale = refusal(() => ledger.recordPlanBlueprint(plan.id, { body: 'three', expectedRevision: 1 }));
    expect(stale.code).toBe('revision_conflict');
    expect(stale.status).toBe(409);
    expect(stale.message).toContain('revision 2, not 1');
    expect(ledger.getPlanView(plan.id).blueprint?.body).toBe('two');
  });

  it('archives a plan once, and an archived plan refuses every write', () => {
    const { ledger, kinds } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    ledger.askPlanQuestions(plan.id, [openCard('never')]);
    expect(ledger.archivePlan(plan.id).status).toBe('archived');
    expect(ledger.archivePlan(plan.id).status).toBe('archived');
    expect(kinds().filter((kind) => kind === 'plan.archived')).toHaveLength(1);
    const writes = [
      () => ledger.recordPlanBlueprint(plan.id, { body: 'late' }),
      () => ledger.askPlanQuestions(plan.id, [keepCard('web')]),
      () => ledger.answerPlanQuestion(plan.id, 'never', { answer: { kind: 'nothing' } }),
      () => ledger.parkPlanQuestion(plan.id, 'never'),
      () => ledger.withdrawPlanQuestion(plan.id, 'never'),
    ];
    for (const write of writes) expect(refusal(write).code).toBe('plan_archived');
    expect(ledger.getPlanView(plan.id).questions[0]?.status).toBe('open');
  });

  it('names a plan or a question that does not exist', () => {
    const { ledger } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    expect(refusal(() => ledger.getPlanView('plan-000000000000')).code).toBe('plan_not_found');
    expect(refusal(() => ledger.recordPlanBlueprint('plan-000000000000', { body: 'x' })).status).toBe(404);
    expect(refusal(() => ledger.answerPlanQuestion(plan.id, 'missing', { answer: { kind: 'nothing' } })).code).toBe('question_not_found');
  });
});

describe('plans: the question deck', () => {
  it('asks cards in order, one event each, and a repeated identical batch changes nothing', () => {
    const { ledger, kinds } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    const batch = [optionsCard('data'), keepCard('web'), openCard('never')];
    const asked = ledger.askPlanQuestions(plan.id, batch, '2026-12-13T10:02:00.000Z');
    expect(asked.map((question) => [question.key, question.seq, question.status, question.card.kind])).toEqual([
      ['data', 1, 'open', 'options'], ['web', 2, 'open', 'keep'], ['never', 3, 'open', 'open'],
    ]);
    expect(asked[0]?.card).toMatchObject({ recommendedOption: 'shared', tag: 'hard to undo later', keep: null });
    expect(asked[1]?.card).toMatchObject({ keep: 'A web app', options: [], recommendedOption: null });
    expect(ledger.listPlans()[0]?.openQuestions).toBe(3);
    const before = kinds().length;
    expect(ledger.askPlanQuestions(plan.id, batch)).toEqual(asked);
    expect(kinds()).toHaveLength(before);
    expect(kinds().filter((kind) => kind === 'plan.question.asked')).toHaveLength(3);
  });

  it('gives an unanswered key its new wording and keeps its place in the deck', () => {
    const { ledger, kinds } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    ledger.askPlanQuestions(plan.id, [optionsCard('data'), keepCard('web')]);
    const [revised] = ledger.askPlanQuestions(plan.id, [optionsCard('data', { question: 'Where should the shared list live?' })]);
    expect(revised).toMatchObject({ key: 'data', seq: 1, status: 'open' });
    expect(revised?.card.question).toBe('Where should the shared list live?');
    expect(kinds().at(-1)).toBe('plan.question.revised');
  });

  it('records an answer with its note, treats the same answer as no change, and marks a changed one', () => {
    const { ledger, events } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    ledger.askPlanQuestions(plan.id, [optionsCard('data')]);
    const body = { answer: { kind: 'option', optionId: 'shared' }, note: '  only if it stays cheap  ' };
    const answered = ledger.answerPlanQuestion(plan.id, 'data', body, '2026-12-13T10:03:00.000Z');
    expect(answered).toMatchObject({
      status: 'answered', answer: { kind: 'option', optionId: 'shared' }, note: 'only if it stays cheap', answeredAt: '2026-12-13T10:03:00.000Z',
    });
    expect(ledger.listPlans()[0]?.openQuestions).toBe(0);
    const answers = (): BusEvent[] => events.filter((event) => event.kind === 'plan.question.answered');
    expect(answers()).toHaveLength(1);
    expect(answers()[0]?.payload).toEqual({
      planId: plan.id, key: 'data', answer: { kind: 'option', optionId: 'shared' }, note: 'only if it stays cheap', says: 'A shared account', changed: false,
    });
    expect(ledger.answerPlanQuestion(plan.id, 'data', body)).toEqual(answered);
    expect(answers()).toHaveLength(1);
    const changed = ledger.answerPlanQuestion(plan.id, 'data', { answer: { kind: 'option', optionId: 'local' } });
    expect(changed).toMatchObject({ answer: { kind: 'option', optionId: 'local' }, note: null });
    expect(answers()[1]?.payload).toMatchObject({ says: 'On each phone', changed: true, note: null });
  });

  it('never asks an answered question twice: the refusal carries the stored answer', () => {
    const { ledger } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    ledger.askPlanQuestions(plan.id, [optionsCard('data')]);
    ledger.answerPlanQuestion(plan.id, 'data', { answer: { kind: 'option', optionId: 'local' }, note: 'no bills' });
    const again = refusal(() => ledger.askPlanQuestions(plan.id, [optionsCard('data', { question: 'Asked another way?' })]));
    expect(again.code).toBe('question_answered');
    expect(again.message).toContain('already answered: On each phone (note: no bills)');
    expect(again.message).toContain('a different decision needs a new key');
    const [same] = ledger.askPlanQuestions(plan.id, [optionsCard('data')]);
    expect(same?.status).toBe('answered');
    expect(ledger.getPlanView(plan.id).questions[0]?.card.question).toBe('Where does the list live?');
  });

  it('takes every answer a card kind allows and refuses the ones it does not', () => {
    const { ledger, events } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    ledger.askPlanQuestions(plan.id, [optionsCard('data'), keepCard('web'), keepCard('phone'), keepCard('login'), openCard('never'), openCard('else')]);
    const says = (key: string, answer: unknown): unknown => {
      ledger.answerPlanQuestion(plan.id, key, { answer });
      return (events.at(-1)?.payload as { says: string }).says;
    };
    expect(says('data', { kind: 'your-call' })).toBe("A shared account (the planner's call)");
    expect(says('web', { kind: 'keep' })).toBe('A web app (kept)');
    expect(says('phone', { kind: 'your-call' })).toBe("A web app (the planner's call)");
    expect(says('login', { kind: 'change', text: 'a real phone app' })).toBe('Change to: a real phone app');
    expect(says('never', { kind: 'text', text: 'never share the list' })).toBe('never share the list');
    expect(says('else', { kind: 'nothing' })).toBe('Nothing to add');
    const wrong: [string, unknown][] = [
      ['data', { kind: 'keep' }],
      ['data', { kind: 'option', optionId: 'cloud' }],
      ['data', { kind: 'option' }],
      ['web', { kind: 'option', optionId: 'shared' }],
      ['web', { kind: 'change' }],
      ['web', { kind: 'change', text: '   ' }],
      ['never', { kind: 'your-call' }],
      ['never', { kind: 'text' }],
      ['never', 'free text'],
    ];
    for (const [key, answer] of wrong) {
      const refused = refusal(() => ledger.answerPlanQuestion(plan.id, key, { answer }));
      expect([key, refused.code, refused.status]).toEqual([key, 'plan_invalid', 400]);
    }
    expect(refusal(() => ledger.answerPlanQuestion(plan.id, 'data', { answer: { kind: 'your-call' }, by: 'owner' })).message)
      .toContain('unknown field "by"');
    expect(refusal(() => ledger.answerPlanQuestion(plan.id, 'data', { answer: { kind: 'your-call' }, note: 'x'.repeat(1001) })).message)
      .toContain('at most 1000 characters');
  });

  it('holds a deck to eight unanswered cards and refuses the whole batch that would exceed it', () => {
    const { ledger } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    const cards = Array.from({ length: MAX_OPEN_PLAN_QUESTIONS }, (_, index) => openCard(`q${index + 1}`));
    ledger.askPlanQuestions(plan.id, cards.slice(0, 7));
    const full = refusal(() => ledger.askPlanQuestions(plan.id, [cards[7] as PlanQuestionInput, openCard('q9')]));
    expect(full.code).toBe('deck_full');
    expect(full.message).toContain('leave 9 unanswered questions; a deck holds at most 8');
    expect(full.message).toContain('mark it in the Blueprint as assumed');
    expect(ledger.getPlanView(plan.id).questions.map((question) => question.key)).toEqual(['q1', 'q2', 'q3', 'q4', 'q5', 'q6', 'q7']);
    ledger.askPlanQuestions(plan.id, [cards[7] as PlanQuestionInput]);
    expect(refusal(() => ledger.askPlanQuestions(plan.id, [openCard('q9')])).code).toBe('deck_full');
    ledger.answerPlanQuestion(plan.id, 'q1', { answer: { kind: 'nothing' } });
    expect(ledger.askPlanQuestions(plan.id, [openCard('q9')])[0]).toMatchObject({ key: 'q9', seq: 9 });
  });

  it('asks a batch all or none: one refused card leaves the others out', () => {
    const { ledger, kinds } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    ledger.askPlanQuestions(plan.id, [optionsCard('data')]);
    ledger.answerPlanQuestion(plan.id, 'data', { answer: { kind: 'your-call' } });
    const before = kinds().length;
    const refused = refusal(() => ledger.askPlanQuestions(plan.id, [keepCard('web'), optionsCard('data', { tag: 'changed' })]));
    expect(refused.code).toBe('question_answered');
    expect(ledger.getPlanView(plan.id).questions.map((question) => question.key)).toEqual(['data']);
    expect(kinds()).toHaveLength(before);
  });

  it('parks an unanswered card until it is answered, and refuses to park an answered one', () => {
    const { ledger, kinds } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    ledger.askPlanQuestions(plan.id, [keepCard('web')]);
    expect(ledger.parkPlanQuestion(plan.id, 'web', '2026-12-13T10:04:00.000Z')).toMatchObject({ status: 'open', parkedAt: '2026-12-13T10:04:00.000Z' });
    expect(ledger.parkPlanQuestion(plan.id, 'web', '2026-12-13T10:05:00.000Z').parkedAt).toBe('2026-12-13T10:05:00.000Z');
    expect(ledger.listPlans()[0]?.openQuestions).toBe(1);
    expect(ledger.answerPlanQuestion(plan.id, 'web', { answer: { kind: 'keep' } })).toMatchObject({ status: 'answered', parkedAt: null });
    expect(refusal(() => ledger.parkPlanQuestion(plan.id, 'web')).code).toBe('question_answered');
    expect(kinds().filter((kind) => kind === 'plan.question.parked')).toHaveLength(2);
  });

  it('withdraws a card nobody answered, for good, and never an answered one', () => {
    const { ledger, kinds } = fixture();
    const plan = ledger.createPlan({ name: 'Pantry Pal', repo: null });
    ledger.askPlanQuestions(plan.id, [keepCard('web'), openCard('never')]);
    ledger.parkPlanQuestion(plan.id, 'web');
    expect(ledger.withdrawPlanQuestion(plan.id, 'web')).toMatchObject({ status: 'withdrawn', parkedAt: null, answer: null });
    expect(ledger.withdrawPlanQuestion(plan.id, 'web').status).toBe('withdrawn');
    expect(kinds().filter((kind) => kind === 'plan.question.withdrawn')).toHaveLength(1);
    expect(ledger.listPlans()[0]?.openQuestions).toBe(1);
    expect(refusal(() => ledger.answerPlanQuestion(plan.id, 'web', { answer: { kind: 'keep' } })).code).toBe('question_withdrawn');
    expect(refusal(() => ledger.parkPlanQuestion(plan.id, 'web')).code).toBe('question_withdrawn');
    const reasked = refusal(() => ledger.askPlanQuestions(plan.id, [keepCard('web')]));
    expect([reasked.code, reasked.message]).toEqual(['question_withdrawn', 'question "web" was withdrawn; ask it under a new key']);
    ledger.answerPlanQuestion(plan.id, 'never', { answer: { kind: 'nothing' } });
    expect(refusal(() => ledger.withdrawPlanQuestion(plan.id, 'never')).code).toBe('question_answered');
  });
});

describe('plans: what the write boundary accepts', () => {
  it('refuses machine wording on a card face and allows the product words a FOR YOU card may not use', () => {
    const face = 'Should the gate open a lane and dispatch a driver?';
    expect(() => assertOwnerFacingText('question', face)).toThrow(/internal vocabulary "lane"/);
    expect(() => assertOwnerPlainText('question', face)).not.toThrow();
    expect(parsePlanQuestion({ key: 'gate', kind: 'open', question: face, context: 'The yard has one gate.' }).card.question).toBe(face);
    const machine: Record<string, unknown>[] = [
      { question: 'Set MAX_ITEMS to 50?' },
      { context: 'It is stored under /var/data on the server.' },
      { tag: 'job-42' },
      { recommendation: `Use ${'a'.repeat(40)} as the base.` },
      { options: [{ id: 'a', label: 'Set cache_ttl = 5', consequence: 'Faster.' }, { id: 'b', label: 'Leave it', consequence: 'Slower.' }], recommendedOption: 'a' },
      { options: [{ id: 'a', label: 'Yes', consequence: 'Edits .github/ci.yml for you.' }, { id: 'b', label: 'No', consequence: 'Nothing.' }], recommendedOption: 'a' },
    ];
    for (const extra of machine) {
      const refused = refusal(() => optionsCard('data', extra));
      expect([Object.keys(extra)[0], refused.code]).toEqual([Object.keys(extra)[0], 'plan_invalid']);
      expect(refused.message).toContain('is not owner language');
    }
    expect(refusal(() => parsePlanQuestion({ key: 'web', kind: 'keep', question: 'Keep it?', context: 'Why.', keep: 'The API_KEY login' })).message)
      .toContain('question "web" keep');
  });

  it('holds each card kind to its shape', () => {
    const base = { question: 'A question?', context: 'Some context.' };
    const two = [{ id: 'a', label: 'A', consequence: 'First.' }, { id: 'b', label: 'B', consequence: 'Second.' }];
    const bad: [string, Record<string, unknown>][] = [
      ['kind must be one of options, keep, open', { key: 'k', ...base, kind: 'picture' }],
      ['needs at least 2 options', { key: 'k', ...base, kind: 'options', options: [two[0]], recommendedOption: 'a', recommendation: 'A.' }],
      ['at most 4 options', { key: 'k', ...base, kind: 'options', options: [...two, ...two, two[0]], recommendedOption: 'a', recommendation: 'A.' }],
      ['recommendedOption must name one of its options', { key: 'k', ...base, kind: 'options', options: two, recommendation: 'A.' }],
      ['recommendedOption must name one of its options', { key: 'k', ...base, kind: 'options', options: two, recommendedOption: 'c', recommendation: 'A.' }],
      ['recommendation must say why you pick "a"', { key: 'k', ...base, kind: 'options', options: two, recommendedOption: 'a' }],
      ['only a keep card carries "keep"', { key: 'k', ...base, kind: 'options', options: two, recommendedOption: 'a', recommendation: 'A.', keep: 'x' }],
      ['question "k" keep must be a string', { key: 'k', ...base, kind: 'keep' }],
      ['only an options card carries "options"', { key: 'k', ...base, kind: 'keep', keep: 'x', options: two }],
      ['only an options card carries "options"', { key: 'k', ...base, kind: 'open', recommendedOption: 'a' }],
      ['only a keep card carries "keep"', { key: 'k', ...base, kind: 'open', keep: 'x' }],
      ['unknown field "by"', { key: 'k', ...base, kind: 'open', by: 'planner' }],
      ['must be a lowercase slug', { key: 'Data Storage', ...base, kind: 'open' }],
      ['must be a lowercase slug', { ...base, kind: 'open' }],
      ['question "k" question must be a string', { key: 'k', kind: 'open', context: 'Some context.' }],
      ['question "k" question must be at most 300 characters', { key: 'k', kind: 'open', question: 'q'.repeat(301), context: 'c' }],
    ];
    for (const [message, value] of bad) {
      const refused = refusal(() => parsePlanQuestion(value));
      expect([message, refused.code, refused.message.includes(message)]).toEqual([message, 'plan_invalid', true]);
    }
    expect(refusal(() => parsePlanQuestion(['not', 'a', 'card'])).message).toBe('question must be an object');
  });

  it('takes a batch only as a non-empty list of distinct keys no longer than a deck', () => {
    expect(parsePlanQuestions([{ key: 'a', kind: 'open', question: 'A?', context: 'c' }]).map((input) => input.key)).toEqual(['a']);
    expect(refusal(() => parsePlanQuestions([])).message).toBe('questions must be a non-empty list of cards');
    expect(refusal(() => parsePlanQuestions({ key: 'a' })).message).toBe('questions must be a non-empty list of cards');
    const card = { kind: 'open', question: 'A?', context: 'c' };
    expect(refusal(() => parsePlanQuestions([{ key: 'a', ...card }, { key: 'a', ...card }])).message).toBe('question key "a" is used twice in one batch');
    const nine = Array.from({ length: 9 }, (_, index) => ({ key: `q${index}`, ...card }));
    expect(refusal(() => parsePlanQuestions(nine)).message).toBe('questions holds 9 cards; a deck holds at most 8');
  });

  it('ties a plan only to a managed repository, or to none', () => {
    const managed = (name: string): boolean => name === 'pantry';
    expect(parsePlanCreate({ name: '  Pantry Pal  ', repo: 'pantry' }, managed)).toEqual({ name: 'Pantry Pal', repo: 'pantry' });
    expect(parsePlanCreate({ name: 'New thing' }, managed)).toEqual({ name: 'New thing', repo: null });
    expect(parsePlanCreate({ name: 'New thing', repo: null }, managed)).toEqual({ name: 'New thing', repo: null });
    expect(refusal(() => parsePlanCreate({ name: 'X', repo: 'elsewhere' }, managed)).message)
      .toContain('"elsewhere" is not one of this instance\'s managed repositories');
    expect(refusal(() => parsePlanCreate({ name: '   ' }, managed)).message).toBe('plan name must not be blank');
    expect(refusal(() => parsePlanCreate({ name: 'n'.repeat(81) }, managed)).message).toBe('plan name must be at most 80 characters');
    expect(refusal(() => parsePlanCreate({ name: 'X', status: 'archived' }, managed)).message).toContain('unknown field "status"');
    expect(refusal(() => parsePlanCreate('Pantry Pal', managed)).message).toBe('plan must be an object');
  });

  it('takes Blueprint text that is non-blank, bounded and free of control characters', () => {
    expect(parseBlueprintBody('  # Title\r\n\r\nBody\twith a tab.\n')).toBe('# Title\n\nBody\twith a tab.');
    expect(parseBlueprintBody('x'.repeat(PLAN_BLUEPRINT_MAX_CHARS))).toHaveLength(PLAN_BLUEPRINT_MAX_CHARS);
    expect(refusal(() => parseBlueprintBody('x'.repeat(PLAN_BLUEPRINT_MAX_CHARS + 1))).message).toBe('blueprint body must be at most 200000 characters');
    expect(refusal(() => parseBlueprintBody(' \n ')).message).toBe('blueprint body must not be blank');
    expect(refusal(() => parseBlueprintBody(42)).message).toBe('blueprint body must be a string');
    expect(refusal(() => parseBlueprintBody(`bell${String.fromCharCode(7)}`)).message).toBe('blueprint body must not contain control characters');
  });
});
