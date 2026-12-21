import { afterEach, describe, expect, it } from 'vitest';
import { lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { EventBus } from '../src/events/bus.js';
import { createJobTokenAuthority, jobTokenRouteGate } from '../src/job-token.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { IntakeError } from '../src/intake/types.js';
import { PLAN_BLUEPRINT_MAX_CHARS, PlanError } from '../src/ledger/plans.js';
import { BLUEPRINT_SECTION_MAX_CHARS } from '../src/plans/blueprint-doc.js';
import { createPlanner } from '../src/plans/planner.js';
import { createPlanServer, PLAN_MAX_BODY_BYTES, PLAN_MESSAGE_BODY_MAX_BYTES, PLAN_STREAM_PING_MS, type PlanServerLedger, type PlanServerOptions } from '../src/plans/server.js';
import { planKey, planOwnerMediaDir } from '../src/plans/picture-store.js';
import { minimalPng, minimalWebm } from './helpers/images.js';
import type { AgentHandle, PromptTurnVerdict, RuntimeEventListener } from '../src/runtime/types.js';

/**
 * Plan room HTTP surface (#693, docs/PLAN-ROOM.md): the routes the Plan room
 * page and the planner drive, their auth, the refusal each rule answers
 * with, and where the service mounts them.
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

interface LogLine {
  readonly level: string;
  readonly msg: string;
  readonly fields: Record<string, unknown>;
}

/** A planner session that answers each turn with what its script says. */
class StubSession {
  readonly id = 'margo-1';
  readonly prompts: string[] = [];
  private readonly listeners = new Set<RuntimeEventListener>();
  script: (session: StubSession) => PromptTurnVerdict | Promise<PromptTurnVerdict> = (session) => {
    session.say('Noted.');
    return { ok: true, error: null };
  };

  subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  say(text: string): void {
    for (const listener of [...this.listeners]) listener({ type: 'text_delta', delta: text });
  }

  async promptWithVerdict(text: string): Promise<PromptTurnVerdict> {
    this.prompts.push(text);
    return this.script(this);
  }
}

/**
 * `fenced: true` gives the routes the real planner, so her writes are taken
 * only during a turn. Without it every plan reads as mid-turn, for the tests
 * that are about what a route does once it is allowed.
 */
/** A wait that ran out: the condition named in the message never held. */
class WaitTimeout extends Error {
  constructor(what: string) {
    super(`gave up after 2 s waiting for ${what}`);
    this.name = 'WaitTimeout';
  }
}

/** Waits up to 2 s for `holds`, and throws a WaitTimeout naming `what`
 * (worked out when it gives up, so it shows what had arrived by then) if it
 * never does. */
async function waitFor(what: string | (() => string), holds: () => boolean): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (holds()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  if (!holds()) throw new WaitTimeout(typeof what === 'string' ? what : what());
}

/** The source with every comment taken out and everything else as it was:
 * a commented-out line is not code, and a `//` inside a string stays. */
function withoutComments(source: string): string {
  const file = ts.createSourceFile('main.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const comments = new Map<number, number>();
  const visit = (node: ts.Node): void => {
    if (node.kind >= ts.SyntaxKind.FirstJSDocNode && node.kind <= ts.SyntaxKind.LastJSDocNode) return;
    const children = node.getChildren(file);
    if (children.length > 0) {
      children.forEach(visit);
      return;
    }
    for (const range of [...(ts.getLeadingCommentRanges(source, node.pos) ?? []), ...(ts.getTrailingCommentRanges(source, node.end) ?? [])]) {
      comments.set(range.pos, range.end);
    }
  };
  visit(file);
  let kept = '';
  let at = 0;
  for (const [pos, end] of [...comments].sort(([a], [b]) => a - b)) {
    kept += source.slice(at, pos);
    at = end;
  }
  return kept + source.slice(at);
}

async function fixture(options: { token?: string; ledger?: (real: LedgerApi) => PlanServerLedger; gate?: boolean; fenced?: boolean; build?: PlanServerOptions['build'] } = {}) {
  const token = options.token ?? TOKEN;
  /** Every content type this fixture's replies carried. */
  const contentTypes = new Set<string | null>();
  const dir = mkdtempSync(join(tmpdir(), 'gru-plans-server-'));
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const real = new LedgerApi(db.handle, { bus });
  const logs: LogLine[] = [];
  const session = new StubSession();
  const planner = createPlanner({
    ledger: real, bus, slot: { ensure: async () => session as unknown as AgentHandle },
    ops: () => ({ baseUrl: 'http://127.0.0.1:7665', configPath: '/srv/gru/config.toml' }),
    dataDir: dir,
  });
  let pages = 0;
  const stopped: string[] = [];
  const plans = createPlanServer({
    config: { auth: { token }, managedRepos: ['pantry'], dataDir: dir },
    ledger: options.ledger === undefined ? real : options.ledger(real),
    planner: {
      say: (id, value, writeMedia) => planner.say(id, value, writeMedia),
      sendNotes: (id, value) => planner.sendNotes(id, value),
      retry: (id) => { planner.retry(id); },
      turnOf: (id) => (options.fenced === true ? planner.turnOf(id) : { state: 'thinking', partial: '' }),
      busy: () => (options.fenced === true ? planner.busy() : null),
      subscribe: (id, listener) => {
        pages += 1;
        const stop = planner.subscribe(id, listener);
        return () => { pages -= 1; stop(); };
      },
    },
    // The readers themselves are src/plans/helpers.ts's (test/plans-helpers.test.ts):
    // here a run starts in the ledger, and Stop ends its readers there.
    helpers: {
      searchAvailable: true,
      challenge: (id) => real.startPlanChallenge(id),
      research: (id, value) => real.startPlanResearch(id, value, true),
      stop: (id, runId) => {
        stopped.push(runId);
        if (/^Q[0-9]{1,6}$/.test(runId)) {
          const run = real.getPlanView(id).research.find((candidate) => candidate.id === runId);
          if (run === undefined) throw new PlanError('helper_not_found', `this plan has no Research ${runId}`);
          real.endPlanResearch(id, runId, { outcome: 'stopped', detail: null, queries: [], result: null });
          return real.getPlanView(id).research.find((candidate) => candidate.id === runId)!;
        }
        const run = real.getPlanView(id).helpers.find((candidate) => candidate.id === runId);
        if (run === undefined) throw new PlanError('helper_not_found', `this plan has no Challenge ${runId}`);
        for (const reader of run.readers.filter((candidate) => candidate.endedAt === null)) {
          real.endPlanHelperReader(id, runId, reader.reader, { outcome: 'stopped', detail: null, findings: [] });
        }
        return run;
      },
      archived: (id) => {
        stopped.push(`archived ${id}`);
        for (const run of real.getPlanView(id).helpers.filter((candidate) => candidate.running)) {
          for (const reader of run.readers.filter((candidate) => candidate.endedAt === null)) {
            real.endPlanHelperReader(id, run.id, reader.reader, { outcome: 'stopped', detail: 'the plan was archived', findings: [] });
          }
        }
        for (const run of real.getPlanView(id).research.filter((candidate) => candidate.running)) {
          real.endPlanResearch(id, run.id, { outcome: 'stopped', detail: 'the plan was archived', queries: [], result: null });
        }
      },
    },
    films: {
      start: () => { throw new Error('no film in these tests'); },
      stop: () => { throw new Error('no film in these tests'); },
      archived: () => {},
    },
    streamPingMs: 20,
    ...(options.build === undefined ? {} : { build: options.build }),
    log: (level, msg, fields) => { logs.push({ level, msg, fields: fields ?? {} }); },
  });
  const gate = jobTokenRouteGate({ instanceToken: token, log: () => {} });
  const unclaimed: string[] = [];
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    // The real service resumes the request before any hook sees it.
    req.resume();
    if ((options.gate === true && gate(req, res, path)) || plans.requestHook(req, res, path)) return;
    unclaimed.push(path);
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closes.push(() => { plans.dispose(); planner.dispose(); server.close(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, auth: string | null = TOKEN): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    if (response.status !== 403) contentTypes.add(response.headers.get('content-type'));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const newPlan = async (): Promise<string> => {
    const created = await call('POST', '/api/plans', { name: 'Pantry Pal', repo: 'pantry' });
    expect(created.status).toBe(201);
    return (created.body['plan'] as { id: string }).id;
  };
  /** Open a plan's stream and collect its lines until `stop` is called. */
  const listen = async (planId: string, auth: string | null = TOKEN) => {
    const abort = new AbortController();
    const response = await fetch(`${base}/api/plans/${planId}/stream`, {
      headers: auth === null ? {} : { authorization: `Bearer ${auth}` }, signal: abort.signal,
    });
    let text = '';
    const reader = response.body?.getReader();
    const done = (async () => {
      const decoder = new TextDecoder();
      try {
        for (;;) {
          const chunk = await reader!.read();
          if (chunk.done) return;
          text += decoder.decode(chunk.value, { stream: true });
        }
      } catch {
        // aborted by the test
      }
    })();
    // Only whole blocks: the last piece may still be arriving. Each block's
    // event name must be its data's type.
    const events = (): unknown[] => text.split('\n\n').slice(0, -1).filter((block) => block.startsWith('event: ')).map((block) => {
      const [name, data] = block.slice('event: '.length).split('\ndata: ');
      const parsed = JSON.parse(data ?? 'null') as { type?: string };
      if (parsed.type !== name) throw new Error(`stream event "${String(name)}" carries data of type "${String(parsed.type)}"`);
      return parsed;
    });
    const until = async (seen: (events: unknown[]) => boolean): Promise<unknown[]> => {
      await waitFor(() => `stream events of plan ${planId}, so far ${JSON.stringify(events())}`, () => seen(events()));
      return events();
    };
    return { response, events, until, raw: () => text, done, stop: () => { abort.abort(); return done; } };
  };
  return { call, newPlan, listen, unclaimed, logs, contentTypes, ledger: real, planner, session, plans, pages: () => pages, stopped, dir, base };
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
/** The smallest Blueprint document: the four sections every one has. */
const doc = (what: string, more: Record<string, unknown> = {}): Record<string, unknown> => ({
  sections: { what, who: 'Two people.', done: 'No doubles.', scope: 'The list.' },
  ...more,
});

describe('plan routes', () => {
  it('carries a plan from its start to an answered question', async () => {
    const { call, newPlan } = await fixture();
    const id = await newPlan();
    expect(id).toMatch(/^plan-[0-9a-f]{12}$/);

    const blueprint = await call('POST', `/api/plans/${id}/blueprint`, { document: doc('Two people,\r\none list.') });
    expect([blueprint.status, blueprint.body['blueprint']]).toEqual([200, expect.objectContaining({ revision: 1, format: 2 })]);
    expect((blueprint.body['blueprint'] as { document: { sections: { what: string } } }).document.sections.what).toBe('Two people,\none list.');

    const asked = await call('POST', `/api/plans/${id}/questions`, { questions: [dataCard, openCard('never')] });
    expect(asked.status).toBe(201);
    expect((asked.body['questions'] as { key: string; seq: number; cardRevision: number }[]).map((question) => [question.key, question.seq, question.cardRevision]))
      .toEqual([['data', 1, 1], ['never', 2, 1]]);

    const parked = await call('POST', `/api/plans/${id}/questions/never/park`);
    expect([parked.status, (parked.body['question'] as { parkedAt: string | null }).parkedAt]).toEqual([200, expect.any(String)]);

    const answered = await call('POST', `/api/plans/${id}/questions/data/answer`, { answer: { kind: 'option', optionId: 'local' }, note: 'no bills', cardRevision: 1 });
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

  it('serves the Blueprint\'s revisions, takes the owner\'s keeps, stars and messages about a part at any time, and answers a stale one with blueprint_changed', async () => {
    const { call, newPlan, planner, session } = await fixture({ fenced: true });
    const id = await newPlan();
    const first = doc('A list.', { assumptions: [{ key: 'speed', says: 'A minute.' }], ideas: [{ key: 'expiry', text: 'Remind me.' }] });
    session.script = async (stub) => {
      const written = await call('POST', `/api/plans/${id}/blueprint`, { document: first });
      const broken = await call('POST', `/api/plans/${id}/blueprint`, { document: { ...first, requirements: [{ id: 'R1', text: 'x' }, { id: 'R1', text: 'y' }], ideas: [{ key: 'Bad Key', text: 'x' }] } });
      stub.say(`${written.status} ${broken.status} ${broken.body['error']} ${JSON.stringify(broken.body['problems'])}`);
      return { ok: true, error: null };
    };
    await call('POST', `/api/plans/${id}/messages`, { text: 'Draft it.' });
    await planner.idle();
    const messages = (await call('GET', `/api/plans/${id}/messages`)).body['messages'] as { body: string }[];
    expect(messages.at(-1)?.body).toBe(`200 400 plan_invalid ${JSON.stringify([
      { path: 'document.requirements[1].id', detail: 'R1 is used twice; every requirement has its own id' },
      { path: 'document.ideas[0].key', detail: 'must be a lowercase slug (a-z, 0-9, hyphen), at most 64 characters' },
    ])}`);

    // The owner's marks are never fenced to a turn, and start none.
    const turns = session.prompts.length;
    const kept = await call('POST', `/api/plans/${id}/assumptions/speed/keep`, { revision: 1 });
    expect([kept.status, kept.body['mark']]).toEqual([200, expect.objectContaining({ kind: 'kept', key: 'speed', text: 'A minute.' })]);
    const starred = await call('POST', `/api/plans/${id}/ideas/expiry/star`, { starred: true });
    expect([starred.status, starred.body['mark']]).toEqual([200, expect.objectContaining({ kind: 'starred', key: 'expiry' })]);
    expect(((await call('GET', `/api/plans/${id}`)).body['marks'] as { key: string }[]).map((mark) => mark.key)).toEqual(['speed', 'expiry']);
    expect(await call('POST', `/api/plans/${id}/ideas/expiry/star`, { starred: false })).toEqual({ status: 200, body: { mark: null } });
    await planner.idle();
    expect(session.prompts).toHaveLength(turns);

    session.script = async (stub) => {
      await call('POST', `/api/plans/${id}/blueprint`, { document: doc('A list.', { assumptions: [{ key: 'speed', says: 'Ten seconds.' }] }) });
      stub.say('Reworded.');
      return { ok: true, error: null };
    };
    const about = { kind: 'assumption', key: 'speed', intent: 'ask', revision: 1 };
    const asked = await call('POST', `/api/plans/${id}/messages`, { text: 'Why a minute?', about });
    expect([asked.status, (asked.body['message'] as { about: unknown }).about]).toEqual([202, about]);
    await planner.idle();
    expect(session.prompts.at(-1)).toContain('The owner asks about your assumption "speed", as revision 1 of the Blueprint has it:\n> Why a minute?');
    expect((await call('GET', `/api/plans/${id}/blueprint/revisions`)).body).toEqual({ revisions: [
      { revision: 1, createdAt: expect.any(String), format: 2 },
      { revision: 2, createdAt: expect.any(String), format: 2 },
    ] });
    const old = await call('GET', `/api/plans/${id}/blueprint/1`);
    expect((old.body['blueprint'] as { document: { assumptions: { says: string }[] } }).document.assumptions[0]?.says).toBe('A minute.');
    expect((await call('GET', `/api/plans/${id}`)).body['marks']).toEqual([]);
    const stale = await call('POST', `/api/plans/${id}/assumptions/speed/keep`, { revision: 1 });
    expect([stale.status, stale.body['error'], stale.body['detail']]).toEqual([409, 'blueprint_changed',
      'the planner reworded the assumption "speed" after revision 1: read the Blueprint again and keep it as it reads now']);
    const cases: [string, string, unknown, number, string][] = [
      ['POST', `/api/plans/${id}/assumptions/missing/keep`, { revision: 2 }, 400, 'plan_invalid'],
      ['POST', `/api/plans/${id}/assumptions/speed/keep`, {}, 400, 'plan_invalid'],
      ['POST', `/api/plans/${id}/ideas/expiry/star`, { starred: true }, 409, 'blueprint_changed'],
      ['POST', `/api/plans/${id}/ideas/expiry/star`, {}, 400, 'plan_invalid'],
      ['POST', `/api/plans/${id}/messages`, { text: 'Hi.', about: { ...about, revision: 3 } }, 400, 'plan_invalid'],
      ['POST', '/api/plans/nope/assumptions/speed/keep', { revision: 1 }, 404, 'plan_not_found'],
      ['POST', `/api/plans/${id}/assumptions/speed`, { revision: 1 }, 404, 'not_found'],
      ['POST', `/api/plans/${id}/ideas/expiry/star/now`, { starred: true }, 404, 'not_found'],
      // As on every plan route, GET and POST swapped name no route.
      ['GET', `/api/plans/${id}/assumptions/speed/keep`, undefined, 404, 'not_found'],
      ['POST', `/api/plans/${id}/blueprint/revisions`, undefined, 404, 'not_found'],
      ['DELETE', `/api/plans/${id}/ideas/expiry/star`, undefined, 405, 'method_not_allowed'],
    ];
    for (const [method, path, body, status, error] of cases) {
      const reply = await call(method, path, body);
      expect([method, path, reply.status, reply.body['error']]).toEqual([method, path, status, error]);
    }
    const guarded: [string, string, unknown][] = [
      ['POST', `/api/plans/${id}/assumptions/speed/keep`, { revision: 2 }],
      ['POST', `/api/plans/${id}/ideas/expiry/star`, { starred: true }],
      ['GET', `/api/plans/${id}/blueprint/revisions`, undefined],
      ['GET', `/api/plans/${id}/blueprint/1`, undefined],
    ];
    for (const [method, path, body] of guarded) expect((await call(method, path, body, 'wrong-token')).status).toBe(401);
  });

  it('refuses a request without the instance token before it reads the body or the method', async () => {
    const { call, newPlan } = await fixture();
    const id = await newPlan();
    for (const auth of [null, 'wrong-token']) {
      expect(await call('GET', '/api/plans', undefined, auth)).toEqual({ status: 401, body: { error: 'unauthorized' } });
      expect((await call('POST', '/api/plans', { name: 'Sneaky' }, auth)).status).toBe(401);
      expect((await call('POST', '/api/plans', '{not json', auth)).status).toBe(401);
      expect((await call('POST', `/api/plans/${id}/blueprint`, { body: 'x'.repeat(PLAN_MAX_BODY_BYTES * 2) }, auth)).status).toBe(401);
      expect((await call('POST', `/api/plans/${id}/archive`, undefined, auth)).status).toBe(401);
      expect((await call('PUT', '/api/plans', { name: 'Sneaky' }, auth)).status).toBe(401);
      expect((await call('GET', '/api/plans/not-a-plan', undefined, auth)).status).toBe(401);
    }
    expect(((await call('GET', '/api/plans')).body['plans'] as unknown[])).toHaveLength(1);
    expect(((await call('GET', `/api/plans/${id}`)).body['plan'] as { status: string }).status).toBe('planning');
    const unpaired = await fixture({ token: '' });
    expect(await unpaired.call('GET', '/api/plans')).toEqual({ status: 503, body: { error: 'not_configured', detail: 'no pairing token configured' } });
    expect((await unpaired.call('POST', '/api/plans', { name: 'X' }, null)).status).toBe(503);
  });

  it('answers each broken rule with its own code and says what to do instead', async () => {
    const { call, newPlan, contentTypes } = await fixture();
    const id = await newPlan();
    await call('POST', `/api/plans/${id}/blueprint`, { document: doc('one') });
    await call('POST', `/api/plans/${id}/questions`, { questions: [dataCard, openCard('gone'), openCard('later')] });
    await call('POST', `/api/plans/${id}/questions/data/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await call('POST', `/api/plans/${id}/questions/gone/withdraw`);
    await call('POST', `/api/plans/${id}/questions`, { questions: [{ ...openCard('later'), question: 'Reworded?' }] });

    const yourCall = { answer: { kind: 'your-call' }, cardRevision: 1 };
    const cases: [string, string, unknown, number, string, string][] = [
      ['POST', '/api/plans', { name: 'X', repo: 'elsewhere' }, 400, 'plan_invalid', 'managed repositories'],
      ['POST', '/api/plans', { name: '' }, 400, 'plan_invalid', 'plan name must not be blank'],
      ['POST', '/api/plans', '[1]', 400, 'plan_invalid', 'request body must be a JSON object'],
      ['POST', '/api/plans', 'null', 400, 'plan_invalid', 'request body must be a JSON object'],
      ['POST', '/api/plans', '{not json', 400, 'plan_invalid', 'request body is not valid JSON'],
      ['GET', '/api/plans/plan-000000000000', undefined, 404, 'plan_not_found', 'plan "plan-000000000000" not found'],
      ['GET', '/api/plans/..%2F..%2Fetc', undefined, 404, 'plan_not_found', 'not found'],
      ['GET', '/api/plans/not-a-plan', undefined, 404, 'plan_not_found', 'plan "not-a-plan" not found'],
      ['POST', '/api/plans/plan-000000000000/archive', undefined, 404, 'plan_not_found', 'not found'],
      ['POST', '/api/plans/plan-000000000000/questions', { questions: [openCard('a')] }, 404, 'plan_not_found', 'not found'],
      ['POST', '/api/plans/nope/questions', { questions: [] }, 404, 'plan_not_found', 'plan "nope" not found'],
      ['POST', '/api/plans/nope/blueprint', {}, 404, 'plan_not_found', 'plan "nope" not found'],
      ['POST', `/api/plans/${id}/blueprint`, { document: doc('two'), expectedRevision: 1 }, 400, 'plan_invalid', 'unknown field "expectedRevision"'],
      ['POST', `/api/plans/${id}/blueprint`, {}, 400, 'plan_invalid', 'blueprint document is missing'],
      ['POST', `/api/plans/${id}/blueprint`, { body: '# Two' }, 400, 'plan_invalid', 'roles/margo.md'],
      ['POST', `/api/plans/${id}/blueprint`, { document: doc('two', { shape: 'done' }) }, 400, 'plan_invalid', 'document.shape: must be one of drafting, agreed'],
      ['GET', `/api/plans/${id}/blueprint/0`, undefined, 400, 'plan_invalid', 'a whole number from 1'],
      ['GET', `/api/plans/${id}/blueprint/one`, undefined, 400, 'plan_invalid', 'a whole number from 1'],
      ['GET', `/api/plans/${id}/blueprint/2`, undefined, 404, 'blueprint_not_found', 'its revisions are 1 to 1'],
      ['GET', '/api/plans/nope/blueprint/1', undefined, 404, 'plan_not_found', 'plan "nope" not found'],
      ['GET', `/api/plans/${id}/blueprint/1/2`, undefined, 404, 'not_found', ''],
      ['POST', `/api/plans/${id}/questions`, { questions: [{ ...dataCard, question: 'Asked another way?' }] }, 409, 'question_answered', 'already answered: A shared account'],
      ['POST', `/api/plans/${id}/questions`, { questions: [] }, 400, 'plan_invalid', 'non-empty list of cards'],
      ['POST', `/api/plans/${id}/questions`, {}, 400, 'plan_invalid', 'non-empty list of cards'],
      ['POST', `/api/plans/${id}/questions`, { questions: [openCard('a')], plan: id }, 400, 'plan_invalid', 'unknown field "plan"'],
      ['POST', `/api/plans/${id}/questions`, { questions: [{ ...openCard('a'), kind: 'picture' }] }, 400, 'plan_invalid', 'kind must be one of options, keep, open'],
      ['POST', `/api/plans/${id}/questions`, { questions: null }, 400, 'plan_invalid', 'non-empty list of cards'],
      ['POST', `/api/plans/${id}/questions/missing/answer`, yourCall, 404, 'question_not_found', 'has no question "missing"'],
      ['POST', `/api/plans/${id}/questions/Data/answer`, yourCall, 404, 'question_not_found', 'has no question "Data"'],
      ['POST', `/api/plans/${id}/questions/data/answer`, { answer: null, cardRevision: 1 }, 400, 'plan_invalid', 'answer must be an object'],
      ['POST', `/api/plans/${id}/questions/data/answer`, { answer: { kind: 'keep' }, cardRevision: 1 }, 400, 'plan_invalid', 'answered with kind "option" or "your-call"'],
      ['POST', `/api/plans/${id}/questions/data/answer`, { answer: { kind: 'your-call' } }, 400, 'plan_invalid', 'cardRevision must be the whole number'],
      ['POST', `/api/plans/${id}/questions/later/answer`, yourCall, 409, 'question_changed', 'it is at revision 2, not 1'],
      ['POST', `/api/plans/${id}/questions/gone/answer`, yourCall, 409, 'question_withdrawn', 'no longer needs an answer'],
      ['POST', `/api/plans/${id}/questions/gone/park`, undefined, 409, 'question_withdrawn', 'no longer needs an answer'],
      ['POST', `/api/plans/${id}/questions/data/park`, undefined, 409, 'question_answered', 'change the answer instead'],
      ['POST', `/api/plans/${id}/questions/data/withdraw`, undefined, 409, 'question_answered', 'work from the answer'],
      ['POST', `/api/plans/${id}/questions/data/reopen`, undefined, 404, 'not_found', ''],
      ['POST', `/api/plans/${id}/unknown`, undefined, 404, 'not_found', ''],
      ['POST', `/api/plans/${id}/archive/now`, undefined, 404, 'not_found', ''],
      ['POST', `/api/plans/${id}/answers/data/answer`, yourCall, 404, 'not_found', ''],
      ['POST', `/api/plans/${id}/questions/data`, yourCall, 404, 'not_found', ''],
      ['POST', `/api/plans/${id}`, { name: 'Renamed' }, 404, 'not_found', ''],
      ['GET', `/api/plans/${id}/blueprint`, undefined, 404, 'not_found', ''],
      ['PUT', '/api/plans', { name: 'X' }, 405, 'method_not_allowed', ''],
      ['DELETE', `/api/plans/${id}`, undefined, 405, 'method_not_allowed', ''],
    ];
    for (const [method, path, body, status, error, detail] of cases) {
      const reply = await call(method, path, body);
      expect([method, path, reply.status, reply.body['error']]).toEqual([method, path, status, error]);
      if (detail !== '') expect(String(reply.body['detail'])).toContain(detail);
    }

    // The cards and the Blueprint stay in step: redraw first, then withdraw or ask.
    const other = await newPlan();
    const flow = (unsure: string | null) => ({ lanes: [{ id: 'you', name: 'You' }], steps: [
      { id: 'start', lane: 'you', kind: 'start', title: 'Start', next: 'add' },
      { id: 'add', lane: 'you', kind: 'step', title: 'Add', next: 'end', ...(unsure === null ? {} : { unsure }) },
      { id: 'end', lane: 'you', kind: 'end', title: 'End' },
    ] });
    await call('POST', `/api/plans/${other}/questions`, { questions: [openCard('c')] });
    await call('POST', `/api/plans/${other}/blueprint`, { document: doc('one', { flow: flow('c') }) });
    const resting = await call('POST', `/api/plans/${other}/questions/c/withdraw`);
    expect([resting.status, resting.body['error'], resting.body['detail']]).toEqual([409, 'card_in_blueprint',
      'the Blueprint\'s step "add" rests on the card "c": write the Blueprint without it first, then withdraw the card']);
    await call('POST', `/api/plans/${other}/questions/c/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    expect((await call('POST', `/api/plans/${other}/blueprint`, { document: doc('one', { flow: flow(null), shape: 'agreed', requirements: [{ id: 'R1', text: 'One list.' }], build: { heists: [{ key: 'list', title: 'One list', goal: 'One list for both.', verify: 'Both phones show it.', covers: ['R1'] }] } }) })).status).toBe(200);
    const agreed = await call('POST', `/api/plans/${other}/questions`, { questions: [openCard('late')] });
    expect([agreed.status, agreed.body['error'], String(agreed.body['detail'])]).toEqual([409, 'blueprint_agreed',
      'the Blueprint is agreed, and an agreed Blueprint has no card waiting: write the Blueprint back to drafting first ("shape": "drafting"), then ask']);
    const listed = (await call('GET', '/api/plans')).body['plans'] as { id: string; shape: string | null; oldestWaitingAt: string | null }[];
    expect(listed.find((plan) => plan.id === other)).toMatchObject({ shape: 'agreed', oldestWaitingAt: null });

    const nine = Array.from({ length: 9 }, (_, index) => openCard(`q${index}`));
    expect(await call('POST', `/api/plans/${id}/questions`, { questions: nine })).toMatchObject({ status: 409, body: { error: 'deck_full' } });
    expect((await call('POST', `/api/plans/${id}/questions`, { questions: nine.slice(0, 7) })).status).toBe(201);

    await call('POST', `/api/plans/${id}/archive`);
    expect(await call('POST', `/api/plans/${id}/blueprint`, { document: doc('late') })).toMatchObject({ status: 409, body: { error: 'plan_archived' } });
    const view = await call('GET', `/api/plans/${id}`);
    expect([(view.body['blueprint'] as { document: { sections: { what: string } } }).document.sections.what, (view.body['plan'] as { status: string }).status])
      .toEqual(['one', 'archived']);
    expect([...contentTypes]).toEqual(['application/json; charset=utf-8']);
  });

  it('fits a full-size Blueprint with every character escaped, and answers a larger body with 413', async () => {
    const { call, newPlan, logs } = await fixture();
    const id = await newPlan();
    expect([PLAN_MAX_BODY_BYTES, PLAN_BLUEPRINT_MAX_CHARS, BLUEPRINT_SECTION_MAX_CHARS]).toEqual([1_048_576, 100_000, 20_000]);
    // Five full sections are the whole 100 000 characters a Blueprint holds.
    const full = `"${'\\u00e9'.repeat(BLUEPRINT_SECTION_MAX_CHARS)}"`;
    const escaped = `{"document":{"sections":{"what":${full},"who":${full},"done":${full},"scope":${full},"today":${full}}}}`;
    expect(Buffer.byteLength(escaped)).toBeGreaterThan(600_000);
    const stored = await call('POST', `/api/plans/${id}/blueprint`, escaped);
    expect([stored.status, (stored.body['blueprint'] as { revision: number }).revision]).toEqual([200, 1]);
    expect((stored.body['blueprint'] as { document: { sections: { today: string } } }).document.sections.today).toBe('é'.repeat(20_000));

    const [head, tail] = ['{"document":{"sections":{"what":"', '"}}}'];
    const length = PLAN_MAX_BODY_BYTES - head.length - tail.length;
    const exact = `${head}${'x'.repeat(length)}${tail}`;
    expect(Buffer.byteLength(exact)).toBe(1_048_576);
    const tooLong = await call('POST', `/api/plans/${id}/blueprint`, exact);
    expect([tooLong.status, tooLong.body['error']]).toEqual([400, 'plan_invalid']);
    expect(tooLong.body['problems']).toContainEqual({ path: 'document.sections.what', detail: `must be at most 20000 characters (it has ${length})` });
    expect(await call('POST', `/api/plans/${id}/blueprint`, `${exact} `)).toMatchObject({ status: 413, body: { error: 'body_too_large', detail: 'request body exceeds 1048576 bytes' } });
    expect(logs.at(-1)).toEqual({
      level: 'info', msg: 'plan api request refused',
      fields: { method: 'POST', path: `/api/plans/${id}/blueprint`, status: 413, error: 'body_too_large' },
    });
    expect(await call('POST', `/api/plans/${id}/blueprint`, { body: 'x'.repeat(PLAN_MAX_BODY_BYTES * 3) })).toMatchObject({ status: 413, body: { error: 'body_too_large' } });
    expect(((await call('GET', `/api/plans/${id}`)).body['plan'] as { blueprintRevision: number }).blueprintRevision).toBe(1);
  });

  it('stores an owner picture or clip safely on a message, serves it back with locks, and refuses bad, oversized, full or archived uploads', async () => {
    const { call, newPlan, dir, base, ledger } = await fixture();
    expect(PLAN_MESSAGE_BODY_MAX_BYTES).toBe(14 * 1024 * 1024);
    const id = await newPlan();
    const png = minimalPng();
    const sent = await call('POST', `/api/plans/${id}/messages`, { text: '', media: { content_base64: png.toString('base64'), name: 'shelf.png' } });
    expect(sent.status).toBe(202);
    const message = sent.body['message'] as { id: number; body: string; media: Record<string, unknown> };
    expect(message).toMatchObject({
      body: '', media: { kind: 'picture', mediaType: 'image/png', bytes: png.length, name: 'shelf.png', addedBy: 'owner', at: expect.any(String) },
    });
    expect(Object.keys(message.media).sort()).toEqual(['addedBy', 'at', 'bytes', 'height', 'kind', 'mediaType', 'name', 'width']);
    const listed = await call('GET', `/api/plans/${id}/messages`);
    expect((listed.body['messages'] as { media?: unknown }[])[0]?.media).toEqual(message.media);
    const served = await fetch(`${base}/api/plans/${id}/messages/${message.id}/media`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect([served.status, served.headers.get('content-type'), served.headers.get('x-content-type-options'), served.headers.get('content-security-policy')]).toEqual([
      200, 'image/png', 'nosniff', "default-src 'none'; sandbox",
    ]);
    expect(Buffer.from(await served.arrayBuffer()).equals(png)).toBe(true);
    const folder = planOwnerMediaDir(dir, id);
    expect(folder).toBe(join(dir, 'plans', planKey(id), 'owner-media'));
    for (const path of [join(dir, 'plans'), join(dir, 'plans', planKey(id)), folder]) expect(lstatSync(path).mode & 0o777).toBe(0o700);
    const files = readdirSync(folder);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^o-[0-9a-f-]{36}\.png$/u);
    expect(lstatSync(join(folder, files[0]!)).mode & 0o777).toBe(0o600);
    // A clip is stored and served the same way; the planner is told of it later.
    const webm = minimalWebm();
    const clip = await call('POST', `/api/plans/${id}/messages`, { media: { content_base64: webm.toString('base64'), name: 'walk.webm' } });
    expect(clip.status).toBe(202);
    expect((clip.body['message'] as { media: Record<string, unknown> }).media).toMatchObject({ kind: 'clip', mediaType: 'video/webm', bytes: webm.length, name: 'walk.webm' });
    const clipServed = await fetch(`${base}/api/plans/${id}/messages/${(clip.body['message'] as { id: number }).id}/media`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect([clipServed.status, clipServed.headers.get('content-type')]).toEqual([200, 'video/webm']);
    expect(Buffer.from(await clipServed.arrayBuffer()).equals(webm)).toBe(true);
    // Altered same-size bytes are caught by the stored hash, and a link is
    // refused without following it (O_NOFOLLOW).
    const beforeTamper = readdirSync(folder);
    const tamperId = (await call('POST', `/api/plans/${id}/messages`, { media: { content_base64: png.toString('base64'), name: 'tamper.png' } })).body['message'] as { id: number };
    const tamperFile = readdirSync(folder).find((file) => !beforeTamper.includes(file))!;
    const altered = Buffer.from(png);
    altered[altered.length - 1] = altered[altered.length - 1]! ^ 0xff;
    expect(altered.length).toBe(png.length);
    writeFileSync(join(folder, tamperFile), altered);
    expect((await fetch(`${base}/api/plans/${id}/messages/${tamperId.id}/media`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(410);
    unlinkSync(join(folder, tamperFile));
    symlinkSync(join(folder, files[0]!), join(folder, tamperFile));
    expect((await fetch(`${base}/api/plans/${id}/messages/${tamperId.id}/media`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(410);
    // A changed or missing file is never served.
    unlinkSync(join(folder, files[0]!));
    expect((await fetch(`${base}/api/plans/${id}/messages/${message.id}/media`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(410);
    const remaining = readdirSync(folder).sort();
    // Refusals are plain and named, nothing written for them.
    expect((await call('POST', `/api/plans/${id}/messages`, { text: 'x', media: { content_base64: Buffer.from('<svg/>').toString('base64') } })).body)
      .toMatchObject({ error: 'media_unsupported', detail: 'that file is not a picture or clip GC can use: send a PNG, JPEG, GIF or WebP picture, or a WebM or MP4 clip' });
    expect((await call('POST', `/api/plans/${id}/messages`, { text: 'x', media: { content_base64: 'not base64' } })).body)
      .toMatchObject({ error: 'plan_invalid', detail: 'message media.content_base64 is not base64' });
    expect((await call('POST', `/api/plans/${id}/messages`, { text: 'x', media: { content_base64: Buffer.alloc(10_000_001).toString('base64') } })).body)
      .toMatchObject({ error: 'media_too_large' });
    expect((await call('POST', `/api/plans/${id}/messages`, { text: 'x', extra: 1 })).body).toMatchObject({ error: 'plan_invalid' });
    expect((await call('GET', `/api/plans/${id}/messages/0/media`)).body).toMatchObject({ error: 'plan_invalid' });
    expect((await call('POST', `/api/plans/${id}/messages`, { text: [], media: { content_base64: png.toString('base64') } })).body)
      .toMatchObject({ error: 'plan_invalid', detail: 'message text must be a string' });
    expect(readdirSync(folder).sort()).toEqual(remaining);
    // The plan holds 40 owner attachments; the 41st is refused by name.
    const capPlan = await newPlan();
    const write = (extension: string) => ({ file: `o-00000000-0000-4000-8000-${String(capPlan.length).padStart(12, '0')}.${extension}`, sha256: 'a'.repeat(64) });
    for (let at = 0; at < 40; at += 1) {
      ledger.addPlanOwnerMessage(capPlan, { text: `File ${at}.`, media: { content_base64: png.toString('base64') } }, undefined, write);
    }
    const full = (() => {
      try {
        ledger.addPlanOwnerMessage(capPlan, { text: 'One more.', media: { content_base64: png.toString('base64') } }, undefined, write);
      } catch (error) {
        return error as PlanError;
      }
      throw new Error('expected a refusal');
    })();
    expect([full.code, full.message]).toEqual(['media_full', `this plan holds 40 pictures and clips from you, as many as it holds: reuse one in a new plan, or ask Margo to draw it`]);
    // An archived plan takes no uploads.
    const archived = await newPlan();
    await call('POST', `/api/plans/${archived}/archive`);
    expect((await call('POST', `/api/plans/${archived}/messages`, { text: 'x', media: { content_base64: png.toString('base64') } })).body).toMatchObject({ error: 'plan_archived' });
  });

  it('claims only its own prefix', async () => {
    const { call, unclaimed } = await fixture();
    for (const path of ['/api/plansx', '/api/plan', '/api/board', '/health']) {
      expect((await call('GET', path)).status).toBe(404);
    }
    expect((await call('GET', '/api/plans/')).status).toBe(200);
    expect((await call('GET', '/api/plans?all=1')).status).toBe(200);
    expect(unclaimed).toEqual(['/api/plansx', '/api/plan', '/api/board', '/health']);
  });

  it('keeps the owner\'s words out of the log and an internal fault out of the reply', async () => {
    const { call, newPlan, logs } = await fixture();
    const id = await newPlan();
    expect(logs).toEqual([{ level: 'info', msg: 'plan created', fields: { plan_id: id, repo: 'pantry' } }]);
    await call('POST', `/api/plans/${id}/questions`, { questions: [dataCard] });
    await call('POST', `/api/plans/${id}/questions/data/answer`, { answer: { kind: 'option', optionId: 'local' }, note: 'my private reason', cardRevision: 1 });
    const again = await call('POST', `/api/plans/${id}/questions`, { questions: [{ ...dataCard, question: 'Asked another way?' }] });
    expect(String(again.body['detail'])).toContain('(note: my private reason)');
    expect(logs.at(-1)).toEqual({
      level: 'info', msg: 'plan api request refused',
      fields: { method: 'POST', path: `/api/plans/${id}/questions`, status: 409, error: 'question_answered' },
    });
    expect(JSON.stringify(logs)).not.toContain('my private reason');

    const broken = await fixture({
      ledger: (real) => ({ ...plansOf(real), listPlans: () => { throw new Error('SQLITE_CONSTRAINT: plans.secret_column'); } }),
    });
    expect(await broken.call('GET', '/api/plans')).toEqual({
      status: 500, body: { error: 'plan_failed', detail: 'the plan request failed inside GC; the service log has the cause' },
    });
    expect(broken.logs).toEqual([{
      level: 'error', msg: 'plan api request failed',
      fields: { method: 'GET', path: '/api/plans', status: 500, error: 'SQLITE_CONSTRAINT: plans.secret_column' },
    }]);
  });

  /** A hand-off whose limits fail as GC's own fault until told not to,
   * whose build view meets intake's refusal of a dashed step, and whose
   * approval meets one of intake's own failures (#787). */
  const DASHED = 'the step "Their phone keeps the tick" still waits on the owner\'s answer, so no heist that builds it can be handed over';
  const failingBuild = (limits: { fail: boolean }): PlanServerOptions['build'] => ({
    view: () => { throw new IntakeError('intake_invalid_plan', DASHED, 409); },
    approve: () => { throw new IntakeError('intake_storage_error', 'the plan\'s capture has no part step-hold', 500); },
    agree: () => { throw new Error('no agreeing in this test'); },
    limits: () => { if (limits.fail) throw new Error('the limits could not be measured'); return []; },
    repository: () => { throw new Error('no repository in this test'); },
  });

  it('answers a recorded Blueprint with 200 when its build limits fail, leaving them out and logging it once (#787)', async () => {
    const limits = { fail: true };
    const { call, newPlan, logs, ledger } = await fixture({ build: failingBuild(limits) });
    const id = await newPlan();
    logs.splice(0);
    const saved = await call('POST', `/api/plans/${id}/blueprint`, { document: doc('one') });
    // The version is recorded, so the reply says so: no buildLimits, one line in the log.
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect([(saved.body['blueprint'] as { revision: number }).revision, Object.hasOwn(saved.body, 'buildLimits')]).toEqual([1, false]);
    expect(ledger.getPlanView(id).blueprint?.revision).toBe(1);
    expect(logs).toEqual([{ level: 'error', msg: 'plan build limits could not be worked out', fields: { plan_id: id, error: 'Error: the limits could not be measured' } }]);
    limits.fail = false;
    expect(await call('POST', `/api/plans/${id}/blueprint`, { document: doc('two') })).toMatchObject({ status: 200, body: { blueprint: { revision: 2 }, buildLimits: [] } });
  });

  it('answers intake\'s refusal on a plan route with its own status and code, its words to the caller only; intake\'s own failure stays plan_failed (#787)', async () => {
    const { call, newPlan, logs } = await fixture({ build: failingBuild({ fail: false }) });
    const id = await newPlan();
    logs.splice(0);
    expect(await call('GET', `/api/plans/${id}/build`)).toEqual({ status: 409, body: { error: 'intake_invalid_plan', detail: DASHED } });
    expect(logs).toEqual([{ level: 'info', msg: 'plan api request refused', fields: { method: 'GET', path: `/api/plans/${id}/build`, status: 409, error: 'intake_invalid_plan' } }]);
    logs.splice(0);
    expect(await call('POST', `/api/plans/${id}/build/approve`, {})).toEqual({
      status: 500, body: { error: 'plan_failed', detail: 'the plan request failed inside GC; the service log has the cause' },
    });
    expect(logs).toEqual([{ level: 'error', msg: 'plan api request failed', fields: { method: 'POST', path: `/api/plans/${id}/build/approve`, status: 500, error: 'the plan\'s capture has no part step-hold' } }]);
  });

  it('carries the conversation: the owner says something, the planner replies, and a failed turn can be retried', async () => {
    const { call, newPlan, planner, session } = await fixture({ fenced: true });
    const id = await newPlan();
    expect((await call('GET', `/api/plans/${id}/messages`)).body).toEqual({ messages: [], turn: { state: 'idle', partial: '' }, owed: 0, owedAnswers: 0 });

    session.script = () => ({ ok: false, error: 'rate limited' });
    const sent = await call('POST', `/api/plans/${id}/messages`, { text: 'A shared pantry list.' });
    expect(sent.status).toBe(202);
    expect(sent.body['message']).toMatchObject({ author: 'owner', body: 'A shared pantry list.', deliveredAt: null });
    expect(['queued', 'thinking']).toContain((sent.body['turn'] as { state: string }).state);
    await planner.idle();
    const after = await call('GET', `/api/plans/${id}/messages`);
    expect((after.body['messages'] as { author: string; body: string }[]).map((message) => [message.author, message.body])).toEqual([
      ['owner', 'A shared pantry list.'],
      ['notice', 'Margo stopped before she finished (rate limited). Your message is kept; try again when you are ready.'],
    ]);
    expect([after.body['owed'], after.body['owedAnswers'], after.body['turn']]).toEqual([1, 0, { state: 'idle', partial: '' }]);

    session.script = (stub) => { stub.say('Drafted the Blueprint.'); return { ok: true, error: null }; };
    expect((await call('POST', `/api/plans/${id}/messages/retry`)).status).toBe(202);
    await planner.idle();
    const firstId = (after.body['messages'] as { id: number }[])[0]!.id;
    const newer = await call('GET', `/api/plans/${id}/messages?after=${firstId + 1}`);
    expect((newer.body['messages'] as { author: string; body: string }[]).map((message) => [message.author, message.body])).toEqual([['planner', 'Drafted the Blueprint.']]);
    expect([newer.body['turn'], newer.body['owed'], newer.body['owedAnswers']]).toEqual([{ state: 'idle', partial: '' }, 0, 0]);

    const cases: [string, string, unknown, number, string][] = [
      ['POST', `/api/plans/${id}/messages/retry`, undefined, 409, 'nothing_owed'],
      ['POST', `/api/plans/${id}/messages`, { text: '' }, 400, 'plan_invalid'],
      ['POST', `/api/plans/${id}/messages`, { text: 'About it.', questionKey: 'missing' }, 404, 'question_not_found'],
      ['POST', '/api/plans/nope/messages', { text: 'Hi.' }, 404, 'plan_not_found'],
      ['POST', '/api/plans/nope/messages/retry', undefined, 404, 'plan_not_found'],
      ['GET', '/api/plans/nope/messages', undefined, 404, 'plan_not_found'],
      ['GET', `/api/plans/${id}/messages?after=-1`, undefined, 400, 'plan_invalid'],
      ['GET', `/api/plans/${id}/messages?after=1.5`, undefined, 400, 'plan_invalid'],
      ['POST', `/api/plans/${id}/messages/again`, undefined, 404, 'not_found'],
    ];
    for (const [method, path, body, status, error] of cases) {
      const reply = await call(method, path, body);
      expect([method, path, reply.status, reply.body['error']]).toEqual([method, path, status, error]);
    }
    expect((await call('POST', `/api/plans/${id}/messages`, { text: 'Sneaky.' }, 'wrong-token')).status).toBe(401);
    await call('POST', `/api/plans/${id}/archive`);
    expect(await call('POST', `/api/plans/${id}/messages/retry`)).toMatchObject({ status: 409, body: { error: 'plan_archived' } });
  });

  it('takes the planner\'s writes only during the turn of the plan they name', async () => {
    const { call, newPlan, planner, session, ledger } = await fixture({ fenced: true });
    const a = await newPlan();
    const b = await newPlan();
    ledger.askPlanQuestions(a, [openCard('old')]);
    ledger.askPlanQuestions(b, [openCard('other')]);
    const hers = (id: string): [string, string, unknown][] => [
      ['blueprint', `/api/plans/${id}/blueprint`, { document: doc('Draft.') }],
      ['questions', `/api/plans/${id}/questions`, { questions: [openCard('new')] }],
      ['withdraw', `/api/plans/${id}/questions/${id === a ? 'old' : 'other'}/withdraw`, undefined],
      ['settle', `/api/plans/${id}/questions/${id === a ? 'old' : 'other'}/settle`, { answer: { kind: 'text', text: 'x' }, note: 'x', cardRevision: 1 }],
    ];
    for (const [name, path, body] of hers(a)) {
      const outside = await call('POST', path, body);
      expect([name, outside.status, outside.body['error']]).toEqual([name, 409, 'not_your_turn']);
      expect(String(outside.body['detail'])).toBe('this route is the planner\'s, and it takes a write only during the turn of the plan it names; no turn of this plan is running');
    }
    expect((await call('GET', `/api/plans/${a}`)).body).toMatchObject({ blueprint: null });

    const inTurn: [string, number, unknown][] = [];
    session.script = async (stub) => {
      for (const [name, path, body] of [...hers(a).slice(0, 3), ...hers(b)]) {
        const reply = await call('POST', path, body);
        inTurn.push([`${name} ${path.includes(a) ? 'this plan' : 'another plan'}`, reply.status, reply.body['error']]);
      }
      stub.say('Done.');
      return { ok: true, error: null };
    };
    await call('POST', `/api/plans/${a}/messages`, { text: 'Go.' });
    await planner.idle();
    expect(inTurn).toEqual([
      ['blueprint this plan', 200, undefined],
      ['questions this plan', 201, undefined],
      ['withdraw this plan', 200, undefined],
      ['blueprint another plan', 409, 'not_your_turn'],
      ['questions another plan', 409, 'not_your_turn'],
      ['withdraw another plan', 409, 'not_your_turn'],
      ['settle another plan', 409, 'not_your_turn'],
    ]);
    expect((await call('POST', `/api/plans/${a}/blueprint`, { document: doc('After the turn.') })).body['error']).toBe('not_your_turn');
    // The owner's routes are never fenced, and an unknown or archived plan answers as itself.
    expect((await call('POST', `/api/plans/${b}/questions/other/park`)).status).toBe(200);
    expect((await call('POST', '/api/plans/nope/blueprint', { document: doc('x') })).body['error']).toBe('plan_not_found');
    await call('POST', `/api/plans/${b}/archive`);
    expect((await call('POST', `/api/plans/${b}/blueprint`, { document: doc('x') })).body['error']).toBe('plan_archived');
  });

  it('takes her own read of the plan as what she draws from, only during her turn, and refuses any other reader', async () => {
    const reads: string[] = [];
    const { call, newPlan, planner, session, ledger } = await fixture({
      fenced: true,
      ledger: (real) => ({ ...plansOf(real), plannerReadsPlan: (id) => { reads.push(id); return real.plannerReadsPlan(id); } }),
    });
    const a = await newPlan();
    ledger.askPlanQuestions(a, [dataCard]);
    const drawn = doc('Draft.', { flow: { lanes: [{ id: 'you', name: 'You' }], steps: [
      { id: 'start', lane: 'you', kind: 'start', title: 'Open', next: 'keep' },
      { id: 'keep', lane: 'you', kind: 'step', title: 'Keep it', next: 'end', decidedBy: ['data'] },
      { id: 'end', lane: 'you', kind: 'end', title: 'Done' },
    ] } });
    // Outside her turn it only reads, without the Challenge or Research runs; another reader is refused.
    const { helpers, research, ...page } = (await call('GET', `/api/plans/${a}`)).body;
    expect([helpers, research, (await call('GET', `/api/plans/${a}?for=planner`)).body]).toEqual([[], [], page]);
    const other = await call('GET', `/api/plans/${a}?for=page`);
    expect([other.status, other.body['error'], other.body['detail']]).toEqual([400, 'plan_invalid', '"for" names who reads the plan, and only "planner" is one: the planner\'s turn sends it']);
    expect(reads).toEqual([]);

    session.script = async (stub) => {
      // The owner answers after her turn began; her read shows it, and she draws from it.
      await call('POST', `/api/plans/${a}/questions/data/answer`, { answer: { kind: 'option', optionId: 'local' }, cardRevision: 1 });
      await call('GET', `/api/plans/${a}?for=planner`);
      await call('POST', `/api/plans/${a}/blueprint`, { document: drawn });
      stub.say('Drawn.');
      return { ok: true, error: null };
    };
    await call('POST', `/api/plans/${a}/messages`, { text: 'Draw it.' });
    await planner.idle();
    expect(reads).toEqual([a]);
    expect((await call('GET', `/api/plans/${a}`)).body['questions']).toMatchObject([{ key: 'data', changedSinceBlueprint: false }]);
  });

  it('carries Research: the owner starts one, stops it, sorts its result into the tray or away, and the runtime says whether it can search', async () => {
    const { call, newPlan, ledger, stopped } = await fixture({ fenced: true });
    const id = await newPlan();
    ledger.recordPlanBlueprint(id, { document: doc('A list that syncs within a minute.') });
    const about = { kind: 'part', part: 'section', key: 'what', quote: null, occurrence: null, revision: 1 };
    const started = await call('POST', `/api/plans/${id}/research`, { question: 'What do shared list apps cost?', about });
    expect([started.status, started.body['run']]).toMatchObject([202, { id: 'Q1', revision: 1, question: 'What do shared list apps cost?', about, search: true, state: 'waiting', running: true }]);
    const page = (await call('GET', `/api/plans/${id}`)).body;
    expect([page['researchSearch'], (page['research'] as { id: string }[]).map((run) => run.id)]).toEqual([true, ['Q1']]);
    const planner = (await call('GET', `/api/plans/${id}?for=planner`)).body;
    expect(['research' in planner, 'helpers' in planner]).toEqual([false, false]);
    const bad = await call('POST', `/api/plans/${id}/research`, { question: 'Q?', about, extra: true });
    expect([bad.status, bad.body['error']]).toEqual([400, 'plan_invalid']);

    ledger.recordPlanResearchReading(id, 'Q1');
    ledger.recordPlanResearchPage(id, 'Q1', { url: 'https://site.test/pricing', site: 'site.test', title: 'Pricing' });
    ledger.endPlanResearch(id, 'Q1', {
      outcome: 'done', detail: null, queries: ['shared list pricing'],
      result: { found: 'enough', answer: 'About five dollars a month.', facts: [{ says: 'It costs five dollars.', quote: 'costs five dollars a month', source: { url: 'https://site.test/pricing', site: 'site.test', title: 'Pricing' } }], options: [] },
    });
    const kept = await call('POST', `/api/plans/${id}/research/Q1/sort`, { how: 'note' });
    expect([kept.status, kept.body['note']]).toMatchObject([200, { id: 'N1', from: 'research', research: { run: 'Q1' }, text: 'About five dollars a month.', status: 'draft' }]);
    const twice = await call('POST', `/api/plans/${id}/research/Q1/sort`, { how: 'dropped' });
    expect([twice.status, twice.body['error']]).toEqual([409, 'research_sorted']);
    const unknown = await call('POST', `/api/plans/${id}/research/Q9/sort`, { how: 'dropped' });
    expect([unknown.status, unknown.body['error']]).toEqual([404, 'research_not_found']);

    expect((await call('POST', `/api/plans/${id}/research`, { question: 'Another question?', about })).status).toBe(202);
    const fields = await call('POST', `/api/plans/${id}/helpers/Q2/stop`, { now: true });
    expect([fields.status, fields.body['detail']]).toEqual([400, 'Stop takes no fields, and the body has "now"']);
    expect((await call('POST', `/api/plans/${id}/helpers/Q2/stop`)).status).toBe(200);
    expect(stopped).toEqual(['Q2']);
  });

  it('carries notes: the owner fills the tray and sends it, she closes each one only during her turn, and her read leaves out the tray', async () => {
    const { call, newPlan, planner, session, ledger } = await fixture({ fenced: true });
    const id = await newPlan();
    ledger.recordPlanBlueprint(id, { document: doc('A list that syncs in a few minutes.') });
    const on = { part: 'section', key: 'what', quote: 'a few minutes', occurrence: 1, revision: 1 };
    const added = await call('POST', `/api/plans/${id}/notes`, { text: 'Seconds.', on });
    expect([added.status, added.body['note']]).toMatchObject([201, { id: 'N1', status: 'draft', on }]);
    expect((await call('POST', `/api/plans/${id}/notes`, { text: 'Who else?', on: { part: 'section', key: 'who', revision: 1 } })).body['note']).toMatchObject({ id: 'N2' });
    expect((await call('POST', `/api/plans/${id}/notes/N1/change`, { text: 'Seconds, please.' })).body['note']).toMatchObject({ text: 'Seconds, please.' });
    expect((await call('POST', `/api/plans/${id}/notes/N2/withdraw`)).body).toEqual({ withdrawn: 'N2' });
    const unknown = await call('POST', `/api/plans/${id}/notes/N9/change`, { text: 'x' });
    expect([unknown.status, unknown.body['error']]).toEqual([404, 'note_not_found']);
    const outside = await call('POST', `/api/plans/${id}/notes/N1/resolve`, { how: 'reply', reply: 'Seen.' });
    expect([outside.status, outside.body['error']]).toEqual([409, 'not_your_turn']);

    const inTurn: unknown[] = [];
    session.script = async (stub) => {
      // The owner adds another note while she works: it stays in the tray, out of her read.
      await call('POST', `/api/plans/${id}/notes`, { text: 'Later.', on: { part: 'section', key: 'who', revision: 1 } });
      inTurn.push(((await call('GET', `/api/plans/${id}?for=planner`)).body['notes'] as { id: string; status: string }[]).map((note) => [note.id, note.status]));
      // A note with her comes back only once her turn ends.
      const back = await call('POST', `/api/plans/${id}/notes/N1/withdraw`);
      inTurn.push([back.status, back.body['error']]);
      const closed = await call('POST', `/api/plans/${id}/notes/N1/resolve`, { how: 'reply', reply: 'Minutes is what the phones can do.' });
      inTurn.push([closed.status, (closed.body['note'] as { status: string }).status]);
      stub.say('Done.');
      return { ok: true, error: null };
    };
    const sent = await call('POST', `/api/plans/${id}/notes/send`, {});
    expect([sent.status, (sent.body['message'] as { body: string }).body, (sent.body['notes'] as { id: string }[]).map((note) => note.id)]).toEqual([202, 'Here is a note on the Blueprint.', ['N1']]);
    await planner.idle();
    expect(inTurn).toEqual([[['N1', 'sent']], [409, 'note_sent'], [200, 'replied']]);
    expect(session.prompts[0]).toContain('- N1, on the section "What this is" as version 1 has it, where these words show the first time:\n> a few minutes\n  The owner\'s note:\n> Seconds, please.');
    expect((await call('POST', `/api/plans/${id}/notes/N1/reopen`)).body['note']).toMatchObject({ id: 'N1', status: 'draft', earlier: [{ reply: 'Minutes is what the phones can do.' }] });
    expect(((await call('GET', `/api/plans/${id}`)).body['notes'] as { id: string; status: string }[]).map((note) => [note.id, note.status])).toEqual([['N1', 'draft'], ['N3', 'draft']]);
    const empty = await call('POST', `/api/plans/${id}/notes/send`, { words: 'x' });
    expect([empty.status, empty.body['error']]).toEqual([400, 'plan_invalid']);
  });

  it('carries a Challenge: the owner starts one and stops it, sorts each finding into the tray or away, and her read leaves the runs out', async () => {
    const { call, newPlan, ledger, stopped } = await fixture({ fenced: true });
    const id = await newPlan();
    const none = await call('POST', `/api/plans/${id}/challenge`);
    expect([none.status, none.body['error'], none.body['detail']]).toEqual([400, 'plan_invalid', 'this plan has no Blueprint yet: Challenge reads one']);
    ledger.recordPlanBlueprint(id, { document: doc('A list that syncs within a minute.') });
    const started = await call('POST', `/api/plans/${id}/challenge`);
    expect([started.status, started.body['run']]).toMatchObject([202, { id: 'H1', revision: 1, running: true, readers: [{ reader: 'skeptic', state: 'waiting' }] }]);
    const busy = await call('POST', `/api/plans/${id}/challenge`);
    expect([busy.status, busy.body['error']]).toEqual([409, 'helper_busy']);
    const fields = await call('POST', `/api/plans/${id}/helpers/H1/stop`, { now: true });
    expect([fields.status, fields.body['detail']]).toEqual([400, 'Stop takes no fields, and the body has "now"']);
    expect((await call('POST', `/api/plans/${id}/helpers/H1/stop`)).status).toBe(200);
    expect(stopped).toEqual(['H1']);
    expect(((await call('GET', `/api/plans/${id}`)).body['helpers'] as { running: boolean }[])[0]?.running).toBe(false);

    expect((await call('POST', `/api/plans/${id}/challenge`)).status).toBe(202);
    ledger.endPlanHelperReader(id, 'H2', 'skeptic', { outcome: 'done', detail: null, findings: [
      { weight: 'sink', says: 'Within a minute needs signal.', on: { part: 'section', key: 'what', quote: 'within a minute', occurrence: 1 } },
      { weight: 'look', says: 'Two people, or more?', on: { part: 'section', key: 'who', quote: null, occurrence: null } },
    ] });
    const kept = await call('POST', `/api/plans/${id}/findings/F1/sort`, { how: 'note' });
    expect([kept.status, kept.body['note'], (kept.body['run'] as { findings: unknown[] }).findings[0]]).toMatchObject([
      200, { id: 'N1', from: 'challenge', finding: { run: 'H2', id: 'F1', reader: 'skeptic' }, status: 'draft', text: 'Within a minute needs signal.' }, { sorted: { how: 'note', note: 'N1' } },
    ]);
    expect((await call('POST', `/api/plans/${id}/findings/F2/sort`, { how: 'dropped' })).body['note']).toBeNull();
    const twice = await call('POST', `/api/plans/${id}/findings/F2/sort`, { how: 'note' });
    expect([twice.status, twice.body['error']]).toEqual([409, 'finding_sorted']);
    const unknown = await call('POST', `/api/plans/${id}/findings/F9/sort`, { how: 'note' });
    expect([unknown.status, unknown.body['error']]).toEqual([404, 'finding_not_found']);
    const extra = await call('POST', `/api/plans/${id}/findings/F2/sort`, { how: 'note', note: 'N9' });
    expect([extra.status, extra.body['error']]).toEqual([400, 'plan_invalid']);
    const planner = (await call('GET', `/api/plans/${id}?for=planner`)).body;
    expect(['helpers' in planner, ((await call('GET', `/api/plans/${id}`)).body['helpers'] as unknown[]).length]).toEqual([false, 2]);
    // Archiving ends a Challenge still reading as Stop does, and says why.
    expect((await call('POST', `/api/plans/${id}/challenge`)).status).toBe(202);
    expect((await call('POST', `/api/plans/${id}/archive`)).status).toBe(200);
    const runs = (await call('GET', `/api/plans/${id}`)).body['helpers'] as { running: boolean; readers: { state: string; detail: string | null }[] }[];
    expect([stopped.at(-1), runs[2]?.running, runs[2]?.readers[0]]).toEqual([`archived ${id}`, false, expect.objectContaining({ state: 'stopped', detail: 'the plan was archived' })]);
  });

  it('refuses her writes to a plan whose turn is only queued behind the running one', async () => {
    const { call, newPlan, planner, session, ledger } = await fixture({ fenced: true });
    const a = await newPlan();
    const b = await newPlan();
    ledger.askPlanQuestions(b, [openCard('other')]);
    const toB: [string, string, unknown][] = [
      ['blueprint', `/api/plans/${b}/blueprint`, { document: doc('Draft.') }],
      ['questions', `/api/plans/${b}/questions`, { questions: [openCard('new')] }],
      ['withdraw', `/api/plans/${b}/questions/other/withdraw`, undefined],
      ['settle', `/api/plans/${b}/questions/other/settle`, { answer: { kind: 'text', text: 'For B.' }, note: 'For B.', cardRevision: 1 }],
    ];
    const during: [string, string, number, unknown][] = [];
    let turns = 0;
    session.script = async (stub) => {
      turns += 1;
      if (turns === 1) {
        // The owner says something in B while A's turn runs: B waits its turn.
        await call('POST', `/api/plans/${b}/messages`, { text: 'For B.' });
        for (const [name, path, body] of toB) {
          const reply = await call('POST', path, body);
          during.push([name, planner.turnOf(b).state, reply.status, reply.body['error']]);
        }
      }
      stub.say('Done.');
      return { ok: true, error: null };
    };
    await call('POST', `/api/plans/${a}/messages`, { text: 'For A.' });
    await planner.idle();
    expect(during).toEqual([
      ['blueprint', 'queued', 409, 'not_your_turn'],
      ['questions', 'queued', 409, 'not_your_turn'],
      ['withdraw', 'queued', 409, 'not_your_turn'],
      ['settle', 'queued', 409, 'not_your_turn'],
    ]);
    expect(turns).toBe(2);
    const view = (await call('GET', `/api/plans/${b}`)).body;
    expect([view['blueprint'], (view['questions'] as { key: string; status: string }[]).map((question) => [question.key, question.status])])
      .toEqual([null, [['other', 'open']]]);
  });

  it('reports unread owner answers as owed and retries a failed answer-woken turn with no message', async () => {
    const { call, newPlan, planner, session, ledger } = await fixture({ fenced: true });
    const id = await newPlan();
    ledger.askPlanQuestions(id, [{ key: 'never', kind: 'open', question: 'Anything it must never do?', context: 'One line.' }]);
    session.script = () => ({ ok: false, error: 'rate limited' });
    const answered = await call('POST', `/api/plans/${id}/questions/never/answer`, { answer: { kind: 'text', text: 'Never sell it.' }, cardRevision: 1 });
    expect(answered.status).toBe(200);
    await planner.idle();
    const after = await call('GET', `/api/plans/${id}/messages`);
    expect([after.body['owed'], after.body['owedAnswers']]).toEqual([0, 1]);
    expect((after.body['messages'] as { author: string; body: string }[]).at(-1)).toEqual({
      author: 'notice',
      body: 'Margo stopped before she finished (rate limited). Your answer is kept; try again when you are ready.',
      id: expect.any(Number), planId: id, questionKey: null, about: null, createdAt: expect.any(String), deliveredAt: null,
    });
    session.script = (stub) => { stub.say('Drawn.'); return { ok: true, error: null }; };
    expect((await call('POST', `/api/plans/${id}/messages/retry`)).status).toBe(202);
    await planner.idle();
    const done = await call('GET', `/api/plans/${id}/messages`);
    expect([done.body['owed'], done.body['owedAnswers']]).toEqual([0, 0]);
  });

  it('lets the planner record what the owner decided in conversation, only in the owner\'s words and never over the owner\'s own answer', async () => {
    const { call, newPlan, planner, session } = await fixture({ fenced: true });
    const id = await newPlan();
    const replies: Reply[] = [];
    const local = { kind: 'option', optionId: 'local' };
    session.script = async (stub) => {
      await call('POST', `/api/plans/${id}/questions`, { questions: [dataCard, openCard('never')] });
      for (const body of [
        { answer: local, cardRevision: 1 },
        { answer: local, note: 'put it in the cloud', cardRevision: 1 },
        { answer: local, note: 'Keep it on   THE phones', cardRevision: 1 },
      ]) replies.push(await call('POST', `/api/plans/${id}/questions/data/settle`, body));
      stub.say('Recorded.');
      return { ok: true, error: null };
    };
    await call('POST', `/api/plans/${id}/messages`, { text: 'Storage? Keep it on the\nphones, I think.' });
    await planner.idle();
    expect(replies.map((reply) => [reply.status, reply.body['error']])).toEqual([[400, 'plan_invalid'], [400, 'plan_invalid'], [200, undefined]]);
    expect(String(replies[0]?.body['detail'])).toBe(
      'note must quote the owner\'s own words from this plan\'s conversation: the planner records an answer only when the owner said it, and otherwise leaves the card to the owner');
    expect(replies[2]?.body['question']).toMatchObject({ status: 'answered', answeredBy: 'planner', note: 'Keep it on   THE phones' });

    const owner = await call('POST', `/api/plans/${id}/questions/data/answer`, { answer: { kind: 'option', optionId: 'shared' }, cardRevision: 1 });
    expect(owner.body['question']).toMatchObject({ answeredBy: 'owner', answer: { kind: 'option', optionId: 'shared' }, note: null });
    replies.length = 0;
    session.script = async (stub) => {
      replies.push(await call('POST', `/api/plans/${id}/questions/data/settle`, { answer: local, note: 'keep it on the phones', cardRevision: 1 }));
      stub.say('Left it.');
      return { ok: true, error: null };
    };
    await call('POST', `/api/plans/${id}/messages`, { text: 'Actually, a shared account.' });
    await planner.idle();
    expect([replies[0]?.status, replies[0]?.body['error'], replies[0]?.body['detail']]).toEqual(
      [409, 'question_answered', 'the owner answered question "data" on the card (A shared account); that answer stands until the owner changes it']);
    expect(((await call('GET', `/api/plans/${id}`)).body['questions'] as { answeredBy: string }[])[0]?.answeredBy).toBe('owner');
  });

  it('streams a plan\'s live events to an open page: the turn first, then her words and each change, until the page leaves', async () => {
    const { call, newPlan, listen, planner, session, plans, pages } = await fixture({ fenced: true });
    const id = await newPlan();
    expect(PLAN_STREAM_PING_MS).toBe(25_000);
    const page = await listen(id);
    expect([page.response.status, page.response.headers.get('content-type'), page.response.headers.get('cache-control'), page.response.headers.get('x-accel-buffering')])
      .toEqual([200, 'text/event-stream; charset=utf-8', 'no-store', 'no']);
    expect(await page.until((events) => events.length >= 1)).toEqual([{ type: 'turn', state: 'idle', partial: '' }]);
    expect(pages()).toBe(1);

    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    session.script = async (stub) => {
      stub.say('Reading the plan. ');
      for (const listener of [...(stub as unknown as { listeners: Set<RuntimeEventListener> }).listeners]) listener({ type: 'tool_start', callId: 'c1', tool: 'bash' });
      stub.say('Half');
      await held;
      stub.say('way done.');
      return { ok: true, error: null };
    };
    await call('POST', `/api/plans/${id}/messages`, { text: 'Go.' });
    await page.until((seen) => seen.some((event) => (event as { text?: string }).text === 'Half'));
    // A page that opens in the middle of a turn is told her words so far.
    const late = await listen(id);
    expect(await late.until((events) => events.length >= 1)).toEqual([{ type: 'turn', state: 'thinking', partial: 'Half' }]);
    expect(pages()).toBe(2);
    release();
    await planner.idle();
    const idleAgain = (seen: unknown[]): boolean => seen.filter((event) => JSON.stringify(event) === '{"type":"turn","state":"idle","partial":""}').length >= 2;
    const events = await page.until(idleAgain);
    expect(events.filter((event) => (event as { type: string }).type !== 'plan')).toEqual([
      { type: 'turn', state: 'idle', partial: '' },
      { type: 'turn', state: 'queued', partial: '' },
      { type: 'turn', state: 'thinking', partial: '' },
      { type: 'delta', text: 'Reading the plan. ' },
      { type: 'tool', name: 'bash' },
      { type: 'delta', text: 'Half' },
      { type: 'delta', text: 'way done.' },
      { type: 'turn', state: 'idle', partial: '' },
    ]);
    expect(events.filter((event) => (event as { type: string }).type === 'plan').length).toBeGreaterThanOrEqual(2);
    await waitFor('a keep-alive comment', () => page.raw().includes(': keep-alive\n\n'));

    // A page that leaves stops costing anything; the other keeps receiving.
    await page.stop();
    await waitFor('the page that left to unsubscribe', () => pages() === 1);
    expect(pages()).toBe(1);
    // The late page has seen the turn end before its count is taken.
    expect((await late.until((seen) => seen.some((event) => JSON.stringify(event) === '{"type":"turn","state":"idle","partial":""}'))).at(-1))
      .toEqual({ type: 'turn', state: 'idle', partial: '' });
    const lateCount = late.events().length;
    await call('POST', `/api/plans/${id}/archive`);
    expect((await late.until((seen) => seen.length > lateCount)).at(-1)).toEqual({ type: 'plan' });

    // At shutdown every stream ends, and a page that reconnects is told to wait.
    plans.dispose();
    await late.done;
    expect(pages()).toBe(0);
    expect(await call('GET', `/api/plans/${id}/stream`)).toEqual({
      status: 503, body: { error: 'shutting_down', detail: 'the service is stopping; open the stream again once it is back' },
    });
    expect((await call('GET', '/api/plans/nope/stream')).status).toBe(404);
    expect((await call('GET', `/api/plans/${id}/stream`, undefined, 'wrong-token')).status).toBe(401);
    expect((await call('POST', `/api/plans/${id}/stream`)).status).toBe(404);
  });

  it('is mounted in the service behind the job-token gate and ahead of the board\'s catch-all', async () => {
    // Comments are taken out first: a commented-out statement is not wiring.
    const main = withoutComments(readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8'));
    expect(main).toMatch(/const plannerSlot = supervisorLive\.declareSlot\(\{\s*id: 'margo-planner',\s*role: 'margo',\s*spawn: \(spawnOptions\) => registry\.spawn\('margo', spawnOptions \?\? \{\}\),/u);
    // The hand-off is made as soon as intake's approval exists; an approval
    // is one transaction, so nothing is left to finish at start (#693).
    expect(main).toContain([
      '',
      '  let plannerBusy: () => string | null = () => null;',
      '  const buildHandoff = createBuildHandoff({',
      '    ledger,',
      '    intake,',
      '    approval: intakeApproval,',
      '    pipeline,',
      '    repoPath: live.repoPath,',
      '    busy: () => plannerBusy(),',
      "    notify: (row) => { notifications.post({ id: row.id, kind: row.kind, routing: 'fyi', severity: 'info', title: row.title }); },",
      '    log: (level, msg, fields) => logger.log(level, msg, fields),',
      '    newRepo,',
      '    gameDev: {',
      '      isGameRepo: (repo) => isGame(repo),',
      '      listedInConfig: (repo) => isGameRepo(config, repo),',
      '      profileChoices: heistProfileChoices(config, runtimeInstalled),',
      '    },',
      // Two comment lines, taken out, leave their indentation.
      '    ',
      '    ',
      '    mergedBy: (name) => {',
      "      if (autoMerger === undefined) return 'owner';",
      '      const row = repoOverview.view()?.rows.find((candidate) => candidate.key === name) ?? { key: name, host: null, fullName: null };',
      "      return autoMerger.repositoryLabel(row)?.state === 'reviewed' ? 'gc' : 'owner';",
      '    },',
      '  });',
      '',
    ].join('\n'));
    expect(main).not.toContain('finishInterrupted');
    // GC creates a plan's repository with the real CLIs and git, writes
    // config.toml as the defaults step does, and manages it at once.
    expect(main).toContain([
      '',
      '  const newRepo = createNewRepoService({',
      '    workspaceRoot: config.workspaceRoot,',
      '    managedRepos: live.names,',
      '    gh: defaultGhRunner(),',
      "    glab: defaultGhRunner('glab'),",
      '    git: defaultGitRunner(),',
      '    configProblem: (name) => managedRepoAddProblem(configPathFor(config.instanceDir), name),',
      '    addToConfig: (name) => addManagedRepo(configPathFor(config.instanceDir), name, {',
      '      guard: (next) => assertWorktreeListenPort({ checkoutRoot: defaultPackageRoot(), port: next.server.port, env: process.env }),',
      '    }),',
      '    manage: live.add,',
      '  });',
    ].join('\n'));
    // The whole statement at its own indentation: a commented-out or nested line does not match.
    expect(main).toContain([
      '',
      '  let gamePlanTemplate: string | undefined;',
      '  const planner = createPlanner({',
      '    ledger,',
      '    bus,',
      '    slot: plannerSlot,',
      '    gameTemplate: (plan) => {',
      '      if (plan.game !== true && !isGame(plan.repo)) return null;',
      '      if (gamePlanTemplate === undefined) {',
      '        const bundle = loadBundledWorkflowRuntime();',
      '        const bytes = bundle.files.get(REQUIRED_GAME_PLAN_WORKFLOW_FILE);',
      '        if (bytes === undefined) throw new Error(`GC workflow package lacks ${REQUIRED_GAME_PLAN_WORKFLOW_FILE}; rebuild or reinstall GC`);',
      "        gamePlanTemplate = bytes.toString('utf-8');",
      '      }',
      '      return gamePlanTemplate;',
      '    },',
      '    ops: () => {',
      "      if (state.handle === undefined) throw new Error('the service is not listening yet');",
      '      return { baseUrl: `http://${dialHost(state.handle.host)}:${state.handle.port}`, configPath: configPathFor(config.instanceDir) };',
      '    },',
      '    buildLimits: (planId) => buildHandoff.limits(planId),',
      '    approvable: (plan) => buildStatus.status(plan)?.summary.approvable === true,',
      '    pendingTurnPlans: () => ledger.plansWithPendingPlannerTurns(),',
      '    dataDir: config.dataDir,',
      '    log: (level, msg, fields) => logger.log(level, msg, fields),',
      '  });',
      '  plannerBusy = () => planner.busy();',
      '',
    ].join('\n'));
    // Every option, so one more (a different stream ping, say) does not match.
    expect(main).toContain([
      '',
      '  const planServer = createPlanServer({',
      '    config,',
      '    isManagedRepo: live.has,',
      '    isGameRepo: isGame,',
      '    ledger,',
      '    planner,',
      '    helpers: planHelpers,',
      '    films: planFilms,',
      '    build: buildHandoff,',
      '    status: buildStatus,',
      '    jobTokens,',
      '    log: (level, msg, fields) => logger.log(level, msg, fields),',
      '  });',
      '',
    ].join('\n'));
    expect(main.match(/plannerBusy = /gu)).toHaveLength(1);
    // Margo reads a heist's report in a session with no tools at all (#693 phase 6).
    expect(main).toContain([
      '',
      '  const conflictReader = createConflictReader({',
      '    ledger,',
      '    bus,',
      "    session: () => registry.spawn('margo', { roleTools: [] }),",
      '    log: (level, msg, fields) => logger.log(level, msg, fields),',
      '  });',
      '',
    ].join('\n'));
    // Challenge's readers: isolated sessions on Margo's runtime and model,
    // each on a place under the cap on sessions (waited for, or taken only
    // when free), review turns from the pacing gate, readers a restart left
    // open closed before the routes serve.
    expect(main).toContain([
      '',
      '  const closedReaders = ledger.closeUnfinishedPlanHelpers();',
      "  if (closedReaders > 0) logger.log('info', 'challenge readers closed after a restart', { readers: closedReaders });",
      '  const closedResearch = ledger.closeUnfinishedPlanResearch();',
      "  if (closedResearch > 0) logger.log('info', 'research runs closed after a restart', { runs: closedResearch });",
      '  const planHelpers = createPlanHelpers({',
      '    ledger,',
      '    workspaceRoot: config.workspaceRoot,',
      "    emptyDir: join(config.dataDir, 'plans', 'challenge-empty'),",
      '    reservePlace: (signal) => registry.reserveResident(signal),',
      '    tryPlace: () => registry.tryReserveResident(),',
      "    searchAvailable: registry.runtimeIdFor('margo') === 'claude-code',",
      '    fetchOptions: { ownPorts: () => (state.handle === undefined ? [] : [state.handle.port]) },',
      '    spawnReader: async ({ kind, policy, cwd, signal, place }) => {',
      "      const handle = await registry.spawnWithResident('margo', { cwd, signal, isolatedReview: policy }, place);",
      "      ledger.registerAgent({ id: handle.id, role: 'margo', label: kind, sessionFile: handle.sessionFile, parentage: 'top-level' });",
      '      return handle;',
      '    },',
      '    disposeReader: (handle) => registry.disposeHandle(handle),',
      '    acquireTurn: (input) => pacing.gate.acquireReviewTurn(input),',
      '    limitPatterns: compileRateLimitPatterns(config.pacing),',
      '    log: (level, msg, fields) => logger.log(level, msg, fields),',
      '  });',
      '',
    ].join('\n'));
    expect(main.match(/createConflictReader\(/gu)).toHaveLength(1);
    expect(main.match(/createConflictResumer\(/gu)).toHaveLength(1);
    expect(main).toContain('  planner.wakePendingTurns();\n');
    expect(main).toContain([
      '  state.planRoom = {',
      '    dispose: () => {',
      '      planServer.dispose();',
      '      planner.dispose();',
      '      conflictReader.dispose();',
      '      conflictResumer.dispose();',
      '      for (const controller of conflictResumeControllers) controller.abort();',
      '      buildStatus.dispose();',
      "      void planHelpers.dispose().catch((error: unknown) => logger.log('error', 'helper readers shutdown failed', { error: String(error) }));",
      "      void planFilms.dispose().catch((error: unknown) => logger.log('error', 'film runs shutdown failed', { error: String(error) }));",
      '    },',
      '  };',
    ].join('\n'));
    expect(main.match(/state\.planRoom/gu)).toHaveLength(1);
    // Each line of the chain is one hook call and nothing else, so a
    // commented-out or reordered line does not match.
    const hook = String.raw`\n +\w+\.requestHook\(req, res, path\) \|\|`;
    expect(main).toMatch(new RegExp(
      String.raw`requestHook: \(req, res, path\) =>\n +jobTokenGate\(req, res, path\) \|\|(?:${hook})*\n +planServer\.requestHook\(req, res, path\) \|\|(?:${hook})*\n +board\.requestHook\(req, res, path\),\n`, 'u'));

    const { call } = await fixture({ gate: true });
    const jobToken = createJobTokenAuthority().mint('some-job').reveal();
    for (const [method, path] of [['GET', '/api/plans'], ['POST', '/api/plans'], ['POST', '/api/plans/plan-000000000000/questions/data/answer']] as const) {
      const refused = await call(method, path, method === 'POST' ? { name: 'From a worker' } : undefined, jobToken);
      expect([method, path, refused.status, refused.body['error']]).toEqual([method, path, 403, 'job_token_route_refused']);
    }
    expect((await call('GET', '/api/plans')).body).toEqual({ plans: [] });
  });
});

/** The ledger's plan methods, bound, so a test can swap one of them. */
function plansOf(ledger: LedgerApi): PlanServerLedger {
  return {
    createPlan: (value, isManagedRepo) => ledger.createPlan(value, isManagedRepo),
    listPlans: () => ledger.listPlans(),
    getPlanView: (id) => ledger.getPlanView(id),
    plannerReadsPlan: (id) => ledger.plannerReadsPlan(id),
    archivePlan: (id) => ledger.archivePlan(id),
    recordPlanBlueprint: (id, value) => ledger.recordPlanBlueprint(id, value),
    listPlanBlueprints: (id) => ledger.listPlanBlueprints(id),
    getPlanBlueprint: (id, revision) => ledger.getPlanBlueprint(id, revision),
    keepPlanAssumption: (id, key, value) => ledger.keepPlanAssumption(id, key, value),
    starPlanIdea: (id, key, value) => ledger.starPlanIdea(id, key, value),
    askPlanQuestions: (id, value) => ledger.askPlanQuestions(id, value),
    answerPlanQuestion: (id, key, value, by) => ledger.answerPlanQuestion(id, key, value, by),
    parkPlanQuestion: (id, key) => ledger.parkPlanQuestion(id, key),
    withdrawPlanQuestion: (id, key) => ledger.withdrawPlanQuestion(id, key),
    listPlanMessages: (id, afterId) => ledger.listPlanMessages(id, afterId),
    pendingPlanMessages: (id) => ledger.pendingPlanMessages(id),
    plannerOwedAnswers: (id) => ledger.plannerOwedAnswers(id),
    reportPlanConflict: (input) => ledger.reportPlanConflict(input),
    addPlanNote: (id, value) => ledger.addPlanNote(id, value),
    changePlanNote: (id, note, value) => ledger.changePlanNote(id, note, value),
    withdrawPlanNote: (id, note, value) => { ledger.withdrawPlanNote(id, note, value); },
    resolvePlanNote: (id, note, value) => ledger.resolvePlanNote(id, note, value),
    reopenPlanNote: (id, note, value) => ledger.reopenPlanNote(id, note, value),
    sortPlanFinding: (id, finding, value) => ledger.sortPlanFinding(id, finding, value),
    sortPlanResearch: (id, run, value) => ledger.sortPlanResearch(id, run, value),
    addPlanPicture: (id, key, input, write) => ledger.addPlanPicture(id, key, input, write),
    addPlanPictureFromJob: (jobId, key, input, write, digest) => ledger.addPlanPictureFromJob(jobId, key, input, write, digest),
    publishPlanBoard: (input) => ledger.publishPlanBoard(input),
    listPlanBoardHistory: (id, key) => ledger.listPlanBoardHistory(id, key),
    getPlanPicture: (id, key, version) => ledger.getPlanPicture(id, key, version),
    getPlanMessageMedia: (id, messageId) => ledger.getPlanMessageMedia(id, messageId),
    showPlanPictures: (id, value) => ledger.showPlanPictures(id, value),
  };
}
