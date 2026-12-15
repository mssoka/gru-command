import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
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
    const plan = ledger.createPlan({ name: '  Pantry Pal  ', repo: 'pantry' }, managed, at(0));
    expect(plan).toEqual({ id: plan.id, name: 'Pantry Pal', repo: 'pantry', status: 'planning', blueprintRevision: 0, createdAt: at(0), updatedAt: at(0) });
    expect(plan.id).toMatch(/^plan-[0-9a-f]{12}$/);
    expect(ledger.getPlanView(plan.id)).toEqual({ plan, blueprint: null, questions: [] });
    expect(ledger.listPlans()).toEqual([{ ...plan, openQuestions: 0 }]);
    expect(events.map((event) => [event.kind, event.payload])).toEqual([
      ['plan.created', { planId: plan.id, name: 'Pantry Pal', repo: 'pantry' }],
    ]);
  });

  it('keeps the Blueprint as numbered revisions, earlier ones included, and treats the same text as no change', () => {
    const { db, ledger, events, start } = fixture();
    const id = start();
    const first = ledger.recordPlanBlueprint(id, { body: '# Pantry Pal\r\n\r\nWho it is for.\n' }, at(1));
    expect(first).toEqual({ planId: id, revision: 1, createdAt: at(1), body: '# Pantry Pal\n\nWho it is for.' });
    expect(ledger.recordPlanBlueprint(id, { body: '# Pantry Pal\n\nWho it is for.' }, at(2))).toEqual(first);
    const second = ledger.recordPlanBlueprint(id, { body: '# Pantry Pal\n\nTwo people, one list.' }, at(3));
    expect(second.revision).toBe(2);
    const view = ledger.getPlanView(id);
    expect([view.plan.blueprintRevision, view.blueprint?.body]).toEqual([2, '# Pantry Pal\n\nTwo people, one list.']);
    expect(db.handle.prepare('SELECT revision, body FROM plan_blueprints WHERE plan_id = ? ORDER BY revision').all(id)).toEqual([
      { revision: 1, body: '# Pantry Pal\n\nWho it is for.' },
      { revision: 2, body: '# Pantry Pal\n\nTwo people, one list.' },
    ]);
    expect(events.filter((event) => event.kind === 'plan.blueprint').map((event) => event.payload)).toEqual([
      { planId: id, revision: 1, chars: 28 },
      { planId: id, revision: 2, chars: 35 },
    ]);
  });

  it('takes a Blueprint full of identifiers and refuses blank, oversized or hidden-character text', () => {
    const { ledger, start } = fixture();
    const id = start();
    const technical = `See src/ledger/plans.ts and /var/data/app, set MAX_ITEMS, base ${'a'.repeat(40)}, branch refs/heads/main.\n\tA tab is fine.`;
    expect(ledger.recordPlanBlueprint(id, { body: technical }).body).toBe(technical);
    expect(ledger.recordPlanBlueprint(id, { body: 'x'.repeat(PLAN_BLUEPRINT_MAX_CHARS) }).body).toHaveLength(100_000);
    const bad: [string, unknown][] = [
      ['blueprint body must be at most 100000 characters', { body: 'x'.repeat(100_001) }],
      ['blueprint body must not be blank', { body: ' \n ' }],
      ['blueprint body must be a string', { body: 42 }],
      ['blueprint body must be a string', {}],
      ['blueprint has an unknown field "expectedRevision" (allowed: body)', { body: 'x', expectedRevision: 1 }],
      ['blueprint must be an object', 'just text'],
      ['blueprint body must not contain control or text-direction characters', { body: `bell${String.fromCharCode(7)}` }],
      ['blueprint body must not contain control or text-direction characters', { body: `del${String.fromCharCode(0x7f)}` }],
      ['blueprint body must not contain control or text-direction characters', { body: 'bare\rreturn' }],
      ['blueprint body must not contain control or text-direction characters', { body: `flipped${String.fromCodePoint(0x202e)}text` }],
    ];
    for (const [message, value] of bad) {
      const refused = refusal(() => ledger.recordPlanBlueprint(id, value));
      expect([refused.code, refused.status, refused.message]).toEqual(['plan_invalid', 400, message]);
    }
    expect(ledger.getPlanView(id).plan.blueprintRevision).toBe(2);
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
    ledger.recordPlanBlueprint(b, { body: 'B' }, at(5));
    ledger.recordPlanBlueprint(b, { body: 'B' }, at(6));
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
      () => ledger.recordPlanBlueprint(id, { body: 'late' }),
      () => ledger.recordPlanBlueprint(id, {}),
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
      () => ledger.recordPlanBlueprint(missing, { body: 'x' }),
      () => ledger.recordPlanBlueprint(missing, {}),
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
    expect(first).toEqual({ id: first.id, planId: id, author: 'owner', questionKey: null, createdAt: at(2), deliveredAt: null, body: 'A shared list.\nFor two phones.' });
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
      { planId: id, messageId: first.id, author: 'owner', questionKey: null },
      { planId: id, messageId: second.id, author: 'owner', questionKey: 'never' },
      { planId: id, messageId: reply?.id, author: 'planner', questionKey: null },
      { planId: id, messageId: notice.id, author: 'notice', questionKey: null },
      { planId: id, messageId: third.id, author: 'owner', questionKey: 'never' },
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
      ['plan_invalid', 'message has an unknown field "author" (allowed: text, questionKey)', { text: 'Hi.', author: 'planner' }],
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
      ['question "k" option 1 has an unknown field "picture" (allowed: id, label, consequence)', { key: 'k', ...base, kind: 'options', options: [{ ...option('a'), picture: 'a.png' }, option('b')], recommendedOption: 'a', recommendation: 'A.' }],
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
      ['question has an unknown field "by" (allowed: key, kind, question, context, tag, options, recommendedOption, recommendation, keep)', { key: 'k', ...base, kind: 'open', by: 'planner' }],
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
      expect(hidden.message).toBe(`${field} must not contain control or text-direction characters`);
      const lined = (): unknown => parsePlanQuestion(card('one\r\ntwo'));
      if (field.endsWith('context') || field.endsWith('consequence')) expect(lined).not.toThrow();
      else expect(refusal(lined).message).toBe(`${field} must be a single line`);
    }
    expect(parsePlanQuestion(openCard('q', { context: 'one\r\ntwo' })).card.context).toBe('one\ntwo');
    for (const code of [0x85, 0x2028, 0x202a, 0x7f, 0x1b]) {
      expect(refusal(() => parsePlanQuestion(openCard('q', { question: `a${String.fromCodePoint(code)}b` }))).message)
        .toBe('question "q" question must not contain control or text-direction characters');
    }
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
    expect(parsePlanCreate({ name: '  Pantry Pal  ', repo: 'pantry' }, managed)).toEqual({ name: 'Pantry Pal', repo: 'pantry' });
    expect(parsePlanCreate({ name: 'New thing' }, managed)).toEqual({ name: 'New thing', repo: null });
    expect(parsePlanCreate({ name: 'New thing', repo: null }, managed)).toEqual({ name: 'New thing', repo: null });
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
      ['plan has an unknown field "status" (allowed: name, repo)', { name: 'X', status: 'archived' }],
      ['plan must be an object', 'Pantry Pal'],
    ];
    for (const [message, value] of bad) {
      const refused = refusal(() => parsePlanCreate(value, managed));
      expect([refused.code, refused.message]).toEqual(['plan_invalid', message]);
    }
  });
});
