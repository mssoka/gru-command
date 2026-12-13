import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { createPlanServer, PLAN_MAX_BODY_BYTES } from '../src/plans/server.js';

/**
 * Plan room HTTP surface (#693, docs/PLAN-ROOM.md): the routes the Plan room
 * page and the planner drive, their auth and the refusal each rule answers
 * with.
 */

const TOKEN = 'plans-test-token';
const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

async function fixture(token = TOKEN) {
  const dir = mkdtempSync(join(tmpdir(), 'gru-plans-server-'));
  const db = new LedgerDb(dir);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus() });
  const plans = createPlanServer({ config: { auth: { token }, managedRepos: ['pantry'] }, ledger });
  const unclaimed: string[] = [];
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    // The real service resumes the request before any hook sees it.
    req.resume();
    if (!plans.requestHook(req, res, path)) {
      unclaimed.push(path);
      res.writeHead(404);
      res.end('{}');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closes.push(() => { server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, auth: string | null = TOKEN): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const newPlan = async (): Promise<string> => {
    const created = await call('POST', '/api/plans', { name: 'Pantry Pal', repo: 'pantry' });
    expect(created.status).toBe(201);
    return (created.body['plan'] as { id: string }).id;
  };
  return { call, newPlan, unclaimed, ledger };
}

const dataCard = {
  key: 'data',
  kind: 'options',
  question: 'Where does the list live?',
  context: 'Both of you need the same list on two phones.',
  options: [
    { id: 'shared', label: 'A shared account', consequence: 'Both phones always agree.' },
    { id: 'local', label: 'On each phone', consequence: 'No server.' },
  ],
  recommendedOption: 'shared',
  recommendation: 'A shared account keeps both phones in step.',
};
const openCard = (key: string) => ({ key, kind: 'open', question: 'Anything this must never do?', context: 'One line is enough.' });

describe('plan routes', () => {
  it('carries a plan from its start to an answered question', async () => {
    const { call, newPlan } = await fixture();
    const id = await newPlan();
    expect(id).toMatch(/^plan-[0-9a-f]{12}$/);

    const blueprint = await call('POST', `/api/plans/${id}/blueprint`, { body: '# Pantry Pal\r\n\r\nTwo people, one list.', expectedRevision: 0 });
    expect([blueprint.status, blueprint.body['blueprint']]).toEqual([200, expect.objectContaining({ revision: 1, body: '# Pantry Pal\n\nTwo people, one list.' })]);

    const asked = await call('POST', `/api/plans/${id}/questions`, { questions: [dataCard, openCard('never')] });
    expect(asked.status).toBe(201);
    expect((asked.body['questions'] as { key: string; seq: number }[]).map((question) => [question.key, question.seq])).toEqual([['data', 1], ['never', 2]]);

    const parked = await call('POST', `/api/plans/${id}/questions/never/park`);
    expect([parked.status, (parked.body['question'] as { parkedAt: string | null }).parkedAt]).toEqual([200, expect.any(String)]);

    const answered = await call('POST', `/api/plans/${id}/questions/data/answer`, { answer: { kind: 'option', optionId: 'local' }, note: 'no bills' });
    expect([answered.status, answered.body['question']]).toEqual([200, expect.objectContaining({ status: 'answered', answer: { kind: 'option', optionId: 'local' }, note: 'no bills' })]);

    const withdrawn = await call('POST', `/api/plans/${id}/questions/never/withdraw`);
    expect([withdrawn.status, (withdrawn.body['question'] as { status: string }).status]).toEqual([200, 'withdrawn']);

    const view = await call('GET', `/api/plans/${id}`);
    expect(view.status).toBe(200);
    expect(view.body['plan']).toMatchObject({ id, name: 'Pantry Pal', repo: 'pantry', status: 'planning', blueprintRevision: 1 });
    expect(view.body['blueprint']).toMatchObject({ revision: 1 });
    expect((view.body['questions'] as { key: string; status: string }[]).map((question) => [question.key, question.status])).toEqual([['data', 'answered'], ['never', 'withdrawn']]);

    const list = await call('GET', '/api/plans');
    expect(list.body['plans']).toEqual([expect.objectContaining({ id, openQuestions: 0 })]);

    const archived = await call('POST', `/api/plans/${id}/archive`);
    expect([archived.status, (archived.body['plan'] as { status: string }).status]).toEqual([200, 'archived']);
  });

  it('refuses a request without the instance token before it reads anything', async () => {
    const { call, newPlan } = await fixture();
    const id = await newPlan();
    for (const auth of [null, 'wrong-token']) {
      expect(await call('GET', '/api/plans', undefined, auth)).toEqual({ status: 401, body: { error: 'unauthorized' } });
      expect((await call('POST', '/api/plans', { name: 'Sneaky' }, auth)).status).toBe(401);
      expect((await call('POST', `/api/plans/${id}/archive`, undefined, auth)).status).toBe(401);
    }
    expect(((await call('GET', '/api/plans')).body['plans'] as unknown[])).toHaveLength(1);
    expect(((await call('GET', `/api/plans/${id}`)).body['plan'] as { status: string }).status).toBe('planning');
    const unpaired = await fixture('');
    expect(await unpaired.call('GET', '/api/plans')).toEqual({ status: 503, body: { error: 'not_configured', detail: 'no pairing token configured' } });
  });

  it('answers each broken rule with its own code and says what to do instead', async () => {
    const { call, newPlan } = await fixture();
    const id = await newPlan();
    await call('POST', `/api/plans/${id}/blueprint`, { body: 'one' });
    await call('POST', `/api/plans/${id}/questions`, { questions: [dataCard] });
    await call('POST', `/api/plans/${id}/questions/data/answer`, { answer: { kind: 'your-call' } });

    const cases: [string, string, unknown, number, string, string][] = [
      ['POST', '/api/plans', { name: 'X', repo: 'elsewhere' }, 400, 'plan_invalid', 'managed repositories'],
      ['POST', '/api/plans', { name: '' }, 400, 'plan_invalid', 'plan name must not be blank'],
      ['POST', '/api/plans', '[1]', 400, 'plan_invalid', 'request body must be a JSON object'],
      ['POST', '/api/plans', '{not json', 400, 'plan_invalid', 'request body is not valid JSON'],
      ['GET', '/api/plans/plan-000000000000', undefined, 404, 'plan_not_found', 'plan "plan-000000000000" not found'],
      ['GET', '/api/plans/..%2F..%2Fetc', undefined, 404, 'plan_not_found', 'not found'],
      ['POST', `/api/plans/${id}/blueprint`, { body: 'two', expectedRevision: 0 }, 409, 'revision_conflict', 'revision 1, not 0'],
      ['POST', `/api/plans/${id}/blueprint`, { body: 'two', expectedRevision: '1' }, 400, 'plan_invalid', 'expectedRevision must be a whole number'],
      ['POST', `/api/plans/${id}/blueprint`, { body: 'two', author: 'owner' }, 400, 'plan_invalid', 'unknown field "author"'],
      ['POST', `/api/plans/${id}/blueprint`, {}, 400, 'plan_invalid', 'blueprint body must be a string'],
      ['POST', `/api/plans/${id}/questions`, { questions: [{ ...dataCard, question: 'Asked another way?' }] }, 409, 'question_answered', 'already answered: A shared account'],
      ['POST', `/api/plans/${id}/questions`, { questions: [] }, 400, 'plan_invalid', 'non-empty list of cards'],
      ['POST', `/api/plans/${id}/questions`, { questions: [openCard('a')], plan: id }, 400, 'plan_invalid', 'unknown field "plan"'],
      ['POST', `/api/plans/${id}/questions`, { questions: [{ ...openCard('a'), question: 'Set MAX_ITEMS?' }] }, 400, 'plan_invalid', 'is not owner language'],
      ['POST', `/api/plans/${id}/questions/missing/answer`, { answer: { kind: 'nothing' } }, 404, 'question_not_found', 'has no question "missing"'],
      ['POST', `/api/plans/${id}/questions/Data/answer`, { answer: { kind: 'nothing' } }, 400, 'plan_invalid', 'must be a lowercase slug'],
      ['POST', `/api/plans/${id}/questions/data/answer`, { answer: { kind: 'keep' } }, 400, 'plan_invalid', 'answered with kind "option" or "your-call"'],
      ['POST', `/api/plans/${id}/questions/data/park`, undefined, 409, 'question_answered', 'change the answer instead'],
      ['POST', `/api/plans/${id}/questions/data/withdraw`, undefined, 409, 'question_answered', 'work from the answer'],
      ['POST', `/api/plans/${id}/questions/data/reopen`, undefined, 404, 'not_found', ''],
      ['POST', `/api/plans/${id}/unknown`, undefined, 404, 'not_found', ''],
      ['GET', `/api/plans/${id}/blueprint`, undefined, 404, 'not_found', ''],
    ];
    for (const [method, path, body, status, error, detail] of cases) {
      const reply = await call(method, path, body);
      expect([method, path, reply.status, reply.body['error']]).toEqual([method, path, status, error]);
      if (detail !== '') expect(String(reply.body['detail'])).toContain(detail);
    }

    const nine = Array.from({ length: 8 }, (_, index) => openCard(`q${index}`));
    const full = await call('POST', `/api/plans/${id}/questions`, { questions: nine.slice(0, 8) });
    expect(full.status).toBe(201);
    expect(await call('POST', `/api/plans/${id}/questions`, { questions: [openCard('one-more')] })).toMatchObject({ status: 409, body: { error: 'deck_full' } });

    await call('POST', `/api/plans/${id}/archive`);
    expect(await call('POST', `/api/plans/${id}/blueprint`, { body: 'late' })).toMatchObject({ status: 409, body: { error: 'plan_archived' } });
    expect((await call('PUT', '/api/plans', { name: 'X' })).status).toBe(405);
  });

  it('answers an oversized body with 413 and stores nothing', async () => {
    const { call, newPlan } = await fixture();
    const id = await newPlan();
    const reply = await call('POST', `/api/plans/${id}/blueprint`, { body: 'x'.repeat(PLAN_MAX_BODY_BYTES) });
    expect(reply).toMatchObject({ status: 413, body: { error: 'body_too_large' } });
    expect((await call('GET', `/api/plans/${id}`)).body['blueprint']).toBeNull();
  });

  it('claims only its own prefix', async () => {
    const { call, unclaimed } = await fixture();
    for (const path of ['/api/plansx', '/api/plan', '/api/board', '/health']) {
      expect((await call('GET', path)).status).toBe(404);
    }
    expect((await call('GET', '/api/plans/')).status).toBe(200);
    expect(unclaimed).toEqual(['/api/plansx', '/api/plan', '/api/board', '/health']);
  });
});
