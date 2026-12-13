import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { PlanError } from '../src/ledger/plans.js';
import { buildPlannerPrompt, createPlanner, PLAN_ROOM_OWNER, type PlanStreamEvent } from '../src/plans/planner.js';
import type { AgentHandle, PromptOptions, PromptTurnVerdict, RuntimeEvent, RuntimeEventListener } from '../src/runtime/types.js';

/**
 * The planner's turns (#693, docs/PLAN-ROOM.md): an owner message becomes a
 * turn of the planner session, her reply is recorded, and a message stays
 * owed until a turn that read it succeeds.
 */

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

const OPS = { baseUrl: 'http://127.0.0.1:7665', configPath: '/srv/gru/config.toml' };
const OK: PromptTurnVerdict = { ok: true, error: null };

/** A scripted planner session: each prompt runs the script, which may speak. */
class StubSession {
  readonly prompts: string[] = [];
  readonly owners: (string | undefined)[] = [];
  private readonly listeners = new Set<RuntimeEventListener>();
  script: (session: StubSession, prompt: string) => PromptTurnVerdict | Promise<PromptTurnVerdict> = (session) => {
    session.say('Noted.');
    return OK;
  };

  constructor(readonly id: string) {}

  subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  emit(event: RuntimeEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  say(text: string): void {
    this.emit({ type: 'text_delta', delta: text });
  }

  async promptWithVerdict(text: string, options?: PromptOptions): Promise<PromptTurnVerdict> {
    this.prompts.push(text);
    this.owners.push(options?.owner);
    return this.script(this, text);
  }

  get listening(): number {
    return this.listeners.size;
  }
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gru-plans-planner-'));
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const ledger = new LedgerApi(db.handle, { bus });
  let session = new StubSession('margo-1');
  let ensureError: Error | null = null;
  const intents: (string | undefined)[] = [];
  const planner = createPlanner({
    ledger,
    bus,
    slot: {
      ensure: async (options) => {
        intents.push(options?.intent);
        if (ensureError !== null) throw ensureError;
        return session as unknown as AgentHandle;
      },
    },
    ops: () => OPS,
  });
  closes.push(() => { planner.dispose(); db.close(); rmSync(dir, { recursive: true, force: true }); });
  const start = (name = 'Pantry Pal', repo?: string): string => ledger.createPlan(repo === undefined ? { name } : { name, repo }, () => true).id;
  const talk = (id: string): [string, string][] => ledger.listPlanMessages(id).map((message) => [message.author, message.body]);
  const watch = (id: string): PlanStreamEvent[] => {
    const seen: PlanStreamEvent[] = [];
    planner.subscribe(id, (event) => { seen.push(event); });
    return seen;
  };
  return {
    ledger, bus, planner, start, talk, watch, intents,
    session: () => session,
    swap: (next: StubSession) => { session = next; },
    failStart: (error: Error | null) => { ensureError = error; },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function refusal(run: () => unknown): PlanError {
  try {
    run();
  } catch (error) {
    if (error instanceof PlanError) return error;
    throw error;
  }
  throw new Error('expected a PlanError, and nothing was refused');
}

describe('the planner\'s turns', () => {
  it('turns what the owner said into one turn and records her reply', async () => {
    const f = fixture();
    const id = f.start('Pantry Pal', 'pantry');
    const seen = f.watch(id);
    f.session().script = (session) => {
      session.say('I will read the plan.');
      session.emit({ type: 'tool_start', callId: 'c1', tool: 'bash' });
      session.say('Drafted the Blueprint. ');
      session.say('Two questions are waiting for you.');
      return OK;
    };
    const said = f.planner.say(id, { text: 'A shared pantry list for two phones.' });
    expect(said).toMatchObject({ author: 'owner', body: 'A shared pantry list for two phones.', deliveredAt: null, questionKey: null });
    expect(f.planner.turnOf(id).state).not.toBe('idle');
    await f.planner.idle();

    expect(f.session().prompts).toHaveLength(1);
    expect(f.session().owners).toEqual([PLAN_ROOM_OWNER]);
    expect(f.intents).toEqual(['user']);
    expect(f.session().prompts[0]).toBe([
      `Plan room turn — plan "Pantry Pal" (${id}), for the repository "pantry" in the workspace.`,
      '',
      'GC is at http://127.0.0.1:7665. Its token is the [auth] token in /srv/gru/config.toml. Read it into a variable and never print it:',
      `  TOKEN=$(sed -n 's/^token = "\\(.*\\)"/\\1/p' /srv/gru/config.toml)`,
      `  curl -sf -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7665/api/plans/${id}`,
      'That call reads the plan. Make it before anything else.',
      '',
      'The owner says:',
      '> A shared pantry list for two phones.',
    ].join('\n'));
    expect(f.talk(id)).toEqual([
      ['owner', 'A shared pantry list for two phones.'],
      ['planner', 'I will read the plan.\n\nDrafted the Blueprint. Two questions are waiting for you.'],
    ]);
    expect(f.ledger.pendingPlanMessages(id)).toEqual([]);
    expect(f.ledger.listPlanMessages(id)[0]?.deliveredAt).toEqual(expect.any(String));
    expect(f.planner.turnOf(id)).toEqual({ state: 'idle', partial: '' });
    expect(f.session().listening).toBe(0);
    expect(seen.filter((event) => event.type !== 'plan')).toEqual([
      { type: 'turn', state: 'queued', partial: '' },
      { type: 'turn', state: 'thinking', partial: '' },
      { type: 'delta', text: 'I will read the plan.' },
      { type: 'delta', text: '\n\n' },
      { type: 'tool', name: 'bash' },
      { type: 'delta', text: 'Drafted the Blueprint. ' },
      { type: 'delta', text: 'Two questions are waiting for you.' },
      { type: 'turn', state: 'idle', partial: '' },
    ]);
  });

  it('shows the words so far to a page that opens in the middle of a turn', async () => {
    const f = fixture();
    const id = f.start();
    const gate = deferred<PromptTurnVerdict>();
    f.session().script = (session) => {
      session.say('Thinking about storage');
      return gate.promise;
    };
    f.planner.say(id, { text: 'Go.' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.planner.turnOf(id)).toEqual({ state: 'thinking', partial: 'Thinking about storage' });
    gate.resolve(OK);
    await f.planner.idle();
    expect(f.planner.turnOf(id)).toEqual({ state: 'idle', partial: '' });
  });

  it('gives the earlier conversation only to a session that has not just served this plan', async () => {
    const f = fixture();
    const a = f.start('Plan A');
    const b = f.start('Plan B');
    f.planner.say(a, { text: 'First thing.' });
    await f.planner.idle();
    f.planner.say(a, { text: 'Second thing.' });
    await f.planner.idle();
    expect(f.session().prompts[1]).not.toContain('Earlier in this conversation');
    expect(f.session().prompts[1]).toContain('The owner says:\n> Second thing.');

    f.planner.say(b, { text: 'Other plan.' });
    await f.planner.idle();
    expect(f.session().prompts[2]).not.toContain('Earlier in this conversation');

    f.planner.say(a, { text: 'Back to A.' });
    await f.planner.idle();
    expect(f.session().prompts[3]).toContain([
      'Earlier in this conversation (oldest first):',
      'Owner: First thing.',
      'You: Noted.',
      'Owner: Second thing.',
      'You: Noted.',
      '',
      'The owner says:',
      '> Back to A.',
    ].join('\n'));

    const restarted = new StubSession('margo-2');
    f.swap(restarted);
    f.planner.say(a, { text: 'After a restart.' });
    await f.planner.idle();
    expect(restarted.prompts[0]).toContain('Earlier in this conversation (oldest first):\nOwner: First thing.');
    expect(restarted.prompts[0]).toContain('You: Noted.\n\nThe owner says:\n> After a restart.');
  });

  it('bounds the earlier conversation to the last twelve messages, each clipped', async () => {
    const f = fixture();
    const id = f.start();
    for (let index = 1; index <= 8; index += 1) {
      f.planner.say(id, { text: index === 8 ? 'x'.repeat(1_600) : `Message ${index}.` });
      await f.planner.idle();
    }
    const fresh = new StubSession('margo-2');
    f.swap(fresh);
    f.planner.say(id, { text: 'Latest.' });
    await f.planner.idle();
    const recap = fresh.prompts[0]!.split('Earlier in this conversation (oldest first):\n')[1]!.split('\n\nThe owner says:')[0]!.split('\n');
    expect(recap).toHaveLength(12);
    expect(recap[0]).toBe('Owner: Message 3.');
    expect(recap[10]).toBe(`Owner: ${'x'.repeat(1_500)} […]`);
    expect(recap[11]).toBe('You: Noted.');
  });

  it('tells her which cards were answered since her last reply, by whom, and which card a message is about', async () => {
    const f = fixture();
    const id = f.start();
    f.ledger.askPlanQuestions(id, [
      { key: 'data-storage', kind: 'options', question: 'Where does the list live?', context: 'Two phones.',
        options: [{ id: 'shared', label: 'A shared account', consequence: 'A small server.' }, { id: 'local', label: 'On each phone', consequence: 'No server.' }],
        recommendedOption: 'shared', recommendation: 'Keeps both in step.' },
      { key: 'web', kind: 'keep', question: 'Keep it as a web app?', context: 'Works today.', keep: 'A web app' },
      { key: 'never', kind: 'open', question: 'Anything it must never do?', context: 'One line.' },
    ]);
    f.ledger.answerPlanQuestion(id, 'data-storage', { answer: { kind: 'option', optionId: 'local' }, note: 'no bills', cardRevision: 1 });
    f.ledger.answerPlanQuestion(id, 'web', { answer: { kind: 'keep' }, note: 'I said: keep it on the web', cardRevision: 1 }, 'planner');
    f.planner.say(id, { text: 'What do you mean by never?\nGive me an example.', questionKey: 'never' });
    await f.planner.idle();
    expect(f.session().prompts[0]).toContain([
      'Cards answered since your last reply:',
      '- data-storage: On each phone — note: no bills',
      '- web: A web app (kept) (you recorded it) — note: I said: keep it on the web',
      '',
      'The owner says, about the card "never" (Anything it must never do?):',
      '> What do you mean by never?',
      '> Give me an example.',
    ].join('\n'));

    f.ledger.answerPlanQuestion(id, 'never', { answer: { kind: 'your-call' }, cardRevision: 1 }, 'owner', '2999-01-01T00:00:00.000Z');
    f.planner.say(id, { text: 'Done with the cards.' });
    await f.planner.idle();
    expect(f.session().prompts[1]).toContain('Cards answered since your last reply:\n- never: Left to the planner\n\nThe owner says:');
    expect(f.session().prompts[1]).not.toContain('data-storage');
  });

  it('answers everything said during a turn in one following turn', async () => {
    const f = fixture();
    const id = f.start();
    const gate = deferred<PromptTurnVerdict>();
    let calls = 0;
    f.session().script = (session) => {
      calls += 1;
      session.say(`Reply ${calls}.`);
      return calls === 1 ? gate.promise : OK;
    };
    f.planner.say(id, { text: 'One.' });
    await new Promise((resolve) => setImmediate(resolve));
    f.planner.say(id, { text: 'Two.' });
    f.planner.say(id, { text: 'Three.' });
    expect(f.planner.turnOf(id).state).toBe('thinking');
    gate.resolve(OK);
    await f.planner.idle();
    expect(f.session().prompts).toHaveLength(2);
    expect(f.session().prompts[1]).toContain('The owner says:\n> Two.\n\nThe owner says:\n> Three.');
    expect(f.session().prompts[1]).not.toContain('> One.');
    expect(f.talk(id)).toEqual([['owner', 'One.'], ['owner', 'Two.'], ['owner', 'Three.'], ['planner', 'Reply 1.'], ['planner', 'Reply 2.']]);
    expect(f.ledger.pendingPlanMessages(id)).toEqual([]);
  });

  it('runs one turn at a time across plans, in the order they were asked', async () => {
    const f = fixture();
    const a = f.start('Plan A');
    const b = f.start('Plan B');
    const gate = deferred<PromptTurnVerdict>();
    let live = 0;
    let most = 0;
    f.session().script = async (session, prompt) => {
      live += 1;
      most = Math.max(most, live);
      if (prompt.includes('"Plan A"')) await gate.promise;
      session.say('Done.');
      live -= 1;
      return OK;
    };
    f.planner.say(a, { text: 'For A.' });
    f.planner.say(b, { text: 'For B.' });
    await new Promise((resolve) => setImmediate(resolve));
    expect([f.planner.turnOf(a).state, f.planner.turnOf(b).state]).toEqual(['thinking', 'queued']);
    gate.resolve(OK);
    await f.planner.idle();
    expect(most).toBe(1);
    expect(f.session().prompts.map((prompt) => /plan "(Plan .)"/.exec(prompt)?.[1])).toEqual(['Plan A', 'Plan B']);
    expect([f.planner.turnOf(a).state, f.planner.turnOf(b).state]).toEqual(['idle', 'idle']);
  });

  it('keeps a message owed when she cannot start, says so once, and waits for the owner to retry', async () => {
    const f = fixture();
    const id = f.start();
    f.failStart(new Error('provider login expired\nstack line that must not show'));
    f.planner.say(id, { text: 'Hello?' });
    await f.planner.idle();
    expect(f.talk(id)).toEqual([
      ['owner', 'Hello?'],
      ['notice', 'Margo could not start (provider login expired). Your message is kept; try again when you are ready.'],
    ]);
    expect(f.ledger.pendingPlanMessages(id).map((message) => message.body)).toEqual(['Hello?']);
    expect(f.session().prompts).toEqual([]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.intents).toHaveLength(1);

    f.failStart(null);
    f.planner.retry(id);
    await f.planner.idle();
    expect(f.session().prompts).toHaveLength(1);
    expect(f.session().prompts[0]).toContain('The owner says:\n> Hello?');
    expect(f.talk(id).at(-1)).toEqual(['planner', 'Noted.']);
    const nothing = refusal(() => f.planner.retry(id));
    expect([nothing.code, nothing.status, nothing.message]).toEqual(
      ['nothing_owed', 409, 'Margo has replied to everything you said in this plan; send a new message instead']);
    expect(refusal(() => f.planner.retry('plan-000000000000')).code).toBe('plan_not_found');
  });

  it('keeps a message owed when her turn fails, whether it reports the failure or throws', async () => {
    const f = fixture();
    const id = f.start();
    f.session().script = (session) => {
      session.say('Half a rep');
      return { ok: false, error: `rate limited${String.fromCodePoint(0x202e)} until 15:00 ${'x'.repeat(300)}` };
    };
    f.planner.say(id, { text: 'First try.' });
    await f.planner.idle();
    const notice = f.talk(id).at(-1)!;
    expect(notice[0]).toBe('notice');
    expect(notice[1]).toBe(`Margo stopped before she finished (rate limited until 15:00 ${'x'.repeat(175)} […]). Your message is kept; try again when you are ready.`);
    expect(f.talk(id).map(([author]) => author)).toEqual(['owner', 'notice']);

    f.session().script = () => { throw new Error('the session ended'); };
    f.planner.retry(id);
    await f.planner.idle();
    expect(f.talk(id).at(-1)).toEqual(['notice', 'Margo stopped before she finished (the session ended). Your message is kept; try again when you are ready.']);
    expect(f.ledger.pendingPlanMessages(id)).toHaveLength(1);
    expect(f.session().listening).toBe(0);
    expect(f.planner.turnOf(id)).toEqual({ state: 'idle', partial: '' });
  });

  it('settles a turn that ends without a reply, and says where to look', async () => {
    const f = fixture();
    const id = f.start();
    f.session().script = () => OK;
    f.planner.say(id, { text: 'Just update the Blueprint.' });
    await f.planner.idle();
    expect(f.talk(id)).toEqual([
      ['owner', 'Just update the Blueprint.'],
      ['notice', 'Margo finished without a reply. The Blueprint and the questions show what she changed.'],
    ]);
    expect(f.ledger.pendingPlanMessages(id)).toEqual([]);
  });

  it('stores her reply without characters that reorder text, and cut when it is too long', async () => {
    const f = fixture();
    const id = f.start();
    f.session().script = (session) => {
      session.say(`  Safe${String.fromCodePoint(0x202e)} text\r\nnext line${String.fromCharCode(7)}  `);
      return OK;
    };
    f.planner.say(id, { text: 'One.' });
    await f.planner.idle();
    expect(f.talk(id).at(-1)).toEqual(['planner', 'Safe text\nnext line']);

    f.session().script = (session) => {
      session.say('y'.repeat(25_000));
      return OK;
    };
    f.planner.say(id, { text: 'Two.' });
    await f.planner.idle();
    const long = f.talk(id).at(-1)![1];
    expect(long.length).toBeLessThanOrEqual(20_000);
    expect(long.endsWith('\n\n[reply cut: it was too long to keep]')).toBe(true);
    expect(long.startsWith('y'.repeat(19_000))).toBe(true);
  });

  it('tells an open page that its plan changed, and no other plan\'s page', async () => {
    const f = fixture();
    const a = f.start('Plan A');
    const b = f.start('Plan B');
    const onA = f.watch(a);
    const onB: PlanStreamEvent[] = [];
    const stop = f.planner.subscribe(b, (event) => { onB.push(event); });
    f.ledger.recordPlanBlueprint(a, { body: 'Draft.' });
    f.ledger.askPlanQuestions(a, [{ key: 'q', kind: 'open', question: 'Anything?', context: 'c' }]);
    f.bus.publish({ seq: 1, ts: 't', kind: 'job.created', agentId: null, jobId: null, roundId: null, lens: null, payload: { planId: a } });
    f.bus.publish({ seq: 2, ts: 't', kind: 'plan.odd', agentId: null, jobId: null, roundId: null, lens: null, payload: null });
    expect(onA).toEqual([{ type: 'plan' }, { type: 'plan' }]);
    expect(onB).toEqual([]);
    f.ledger.recordPlanBlueprint(b, { body: 'B draft.' });
    expect(onB).toEqual([{ type: 'plan' }]);
    stop();
    f.ledger.recordPlanBlueprint(b, { body: 'B second.' });
    expect(onB).toHaveLength(1);
  });

  it('refuses a message for a plan that is unknown or archived, or about a card that does not exist', () => {
    const f = fixture();
    const id = f.start();
    const bad: [string, () => unknown][] = [
      ['plan_not_found', () => f.planner.say('plan-000000000000', { text: 'Hi.' })],
      ['question_not_found', () => f.planner.say(id, { text: 'About this.', questionKey: 'missing' })],
      ['plan_invalid', () => f.planner.say(id, { text: '   ' })],
      ['plan_invalid', () => f.planner.say(id, { text: 'Hi.', questionKey: 'Not A Key' })],
      ['plan_invalid', () => f.planner.say(id, { text: 'Hi.', from: 'planner' })],
      ['plan_invalid', () => f.planner.say(id, { text: 'x'.repeat(20_001) })],
      ['plan_invalid', () => f.planner.say(id, 'Hi.')],
    ];
    for (const [code, run] of bad) expect([code, refusal(run).code]).toEqual([code, code]);
    expect(f.talk(id)).toEqual([]);
    expect(f.planner.turnOf(id).state).toBe('idle');
    f.ledger.archivePlan(id);
    expect(refusal(() => f.planner.say(id, { text: 'Too late.' })).code).toBe('plan_archived');
    expect(f.intents).toEqual([]);
  });

  it('stops for good when the service shuts down: nothing queued runs and a late reply is not recorded', async () => {
    const f = fixture();
    const a = f.start('Plan A');
    const b = f.start('Plan B');
    const gate = deferred<PromptTurnVerdict>();
    f.session().script = (session) => {
      session.say('Almost');
      return gate.promise;
    };
    f.planner.say(a, { text: 'For A.' });
    f.planner.say(b, { text: 'For B.' });
    await new Promise((resolve) => setImmediate(resolve));
    f.planner.dispose();
    await f.planner.idle();
    gate.resolve(OK);
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.session().prompts).toHaveLength(1);
    expect(f.talk(a)).toEqual([['owner', 'For A.']]);
    expect(f.talk(b)).toEqual([['owner', 'For B.']]);
    expect(f.ledger.pendingPlanMessages(a)).toHaveLength(1);
    f.planner.say(a, { text: 'After the stop.' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(f.session().prompts).toHaveLength(1);
  });
});

describe('the planner\'s turn message', () => {
  it('names a project with no repository, and carries only what it was given', () => {
    const plan = { id: 'plan-0123456789ab', name: 'New thing', repo: null, status: 'planning' as const, blueprintRevision: 0, createdAt: 't', updatedAt: 't' };
    const owed = [{ id: 7, planId: plan.id, author: 'owner' as const, questionKey: 'gone', createdAt: 't', deliveredAt: null, body: 'About a card that is gone.' }];
    expect(buildPlannerPrompt({ plan, ops: OPS, owed, recap: [], answered: [], questions: [] })).toBe([
      'Plan room turn — plan "New thing" (plan-0123456789ab), a project that has no repository yet.',
      '',
      'GC is at http://127.0.0.1:7665. Its token is the [auth] token in /srv/gru/config.toml. Read it into a variable and never print it:',
      `  TOKEN=$(sed -n 's/^token = "\\(.*\\)"/\\1/p' /srv/gru/config.toml)`,
      '  curl -sf -H "Authorization: Bearer $TOKEN" http://127.0.0.1:7665/api/plans/plan-0123456789ab',
      'That call reads the plan. Make it before anything else.',
      '',
      'The owner says:',
      '> About a card that is gone.',
    ].join('\n'));
    const notice = { id: 3, planId: plan.id, author: 'notice' as const, questionKey: null, createdAt: 't', deliveredAt: null, body: 'Margo could not start.' };
    expect(buildPlannerPrompt({ plan, ops: OPS, owed, recap: [notice], answered: [], questions: [] })).toContain(
      'Earlier in this conversation (oldest first):\nGC: Margo could not start.\n\nThe owner says:');
  });
});
