import { describe, expect, it, vi } from 'vitest';
import {
  PLAN_STREAM_QUIET_MS,
  PlanClient,
  PlanClientError,
  PlanStreamParser,
  parseStreamEvent,
  type PlanQuestionJson,
  type PlanStreamEventJson,
} from './plan-client.js';

interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
}

function fakeFetch(answer: (call: Call) => Response | Promise<Response>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    return answer(call);
  }) as typeof fetch;
  return { fetch: impl, calls };
}

const ok = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const plan = { id: 'plan-0123456789ab', name: 'Pantry Pal', repo: null, status: 'planning', blueprintRevision: 0, createdAt: 't', updatedAt: 't' };
const question: PlanQuestionJson = {
  planId: plan.id,
  key: 'data storage/1',
  seq: 1,
  status: 'open',
  cardRevision: 2,
  card: { kind: 'keep', question: 'Sign in?', context: 'c', tag: null, options: [], recommendedOption: null, recommendation: 'r', keep: 'Email link' },
  answer: null,
  note: null,
  answeredBy: null,
  askedAt: 't',
  answeredAt: null,
  parkedAt: null,
};
const turn = { state: 'thinking', partial: '' };
const message = { id: 7, planId: plan.id, author: 'owner', questionKey: null, createdAt: 't', deliveredAt: null, body: 'hi' };

function client(answer: (call: Call) => Response | Promise<Response>, secure?: boolean) {
  const fake = fakeFetch(answer);
  return { client: new PlanClient({ token: 'tok', host: 'gc.local:7777', ...(secure === undefined ? {} : { secure }), fetch: fake.fetch }), calls: fake.calls };
}

describe('PlanClient routes', () => {
  it('sends each page route with the token, the right method, address and body, and returns what it answers', async () => {
    const { client: c, calls } = client((call) => {
      const path = new URL(call.url).pathname + new URL(call.url).search;
      if (path === '/api/plans' && call.method === 'GET') return ok({ plans: [{ ...plan, openQuestions: 2 }] });
      if (path === '/api/plans' && call.method === 'POST') return ok({ plan }, 201);
      if (path === `/api/plans/${plan.id}`) return ok({ plan, blueprint: null, questions: [question] });
      if (path.endsWith('/archive')) return ok({ plan: { ...plan, status: 'archived' } });
      if (path.endsWith('/answer') || path.endsWith('/park')) return ok({ question });
      if (path.endsWith('/messages/retry')) return ok({ turn }, 202);
      if (path.includes('/messages') && call.method === 'GET') return ok({ messages: [message], turn: { state: 'idle', partial: '' }, owed: 1, owedAnswers: 0 });
      if (path.endsWith('/messages')) return ok({ message, turn }, 202);
      if (path.endsWith('/blueprint/revisions')) return ok({ revisions: [{ revision: 1, createdAt: 't', format: 1 }, { revision: 2, createdAt: 't', format: 1 }] });
      if (path.includes('/blueprint/')) return ok({ blueprint: { planId: plan.id, revision: Number(path.split('/').at(-1)), createdAt: 't', format: 1, body: '# Old' } });
      if (path.endsWith('/keep')) return ok({ mark: { kind: 'kept', key: 'speed', text: 'A minute.', markedAt: 't' } });
      if (path.endsWith('/star')) return ok({ mark: (call.body as { starred: boolean }).starred ? { kind: 'starred', key: 'expiry/x', text: 'Later.', markedAt: 't' } : null });
      if (path.endsWith('/boards/board-layout/history')) return ok({ entries: [{ kind: 'approved', at: 't', approvalId: 'v1-x', optionId: 'list', note: null, says: 'A list' }] });
      if (path.endsWith('/build/approve')) return ok({ approval: { approvalId: 'v1-x', planId: plan.id, revision: 1, sha256: 'a'.repeat(64), selected: ['shared-list'], moved: [], cancelled: [], blueprintFile: false, repo: 'pantry', after: null, approvedAt: 't' }, handedOver: [], cancelled: [], again: false, words: 'ok' });
      return ok({ error: 'not_found' }, 404);
    });

    expect(await c.list()).toEqual([{ ...plan, openQuestions: 2 }]);
    expect(await c.create({ name: 'Pantry Pal' })).toEqual(plan);
    await c.create({ name: 'Shop', repo: 'gru-command' });
    expect((await c.view(plan.id)).questions).toEqual([question]);
    expect((await c.archive(plan.id)).status).toBe('archived');
    expect(await c.answer(plan.id, question.key, { answer: { kind: 'keep' }, note: 'cheap', cardRevision: 2 })).toEqual(question);
    await c.answer(plan.id, question.key, { answer: { kind: 'your-call' }, note: null, cardRevision: 2 });
    expect(await c.park(plan.id, question.key)).toEqual(question);
    expect((await c.messages(plan.id)).owed).toBe(1);
    await c.messages(plan.id, 41);
    expect(await c.say(plan.id, 'hello')).toEqual({ message, turn });
    await c.say(plan.id, 'why?', question.key);
    expect(await c.retry(plan.id)).toEqual(turn);
    const about = { kind: 'step', key: 'add', intent: 'change', revision: 3 } as const;
    expect(await c.sayAbout(plan.id, 'Scan it.', about)).toEqual({ message, turn });
    expect(await c.revisions(plan.id)).toEqual([{ revision: 1, createdAt: 't', format: 1 }, { revision: 2, createdAt: 't', format: 1 }]);
    expect(await c.blueprint(plan.id, 2)).toMatchObject({ revision: 2, format: 1, body: '# Old' });
    expect(await c.keep(plan.id, 'speed', 3)).toMatchObject({ kind: 'kept', key: 'speed' });
    expect(await c.star(plan.id, 'expiry/x', true)).toMatchObject({ kind: 'starred' });
    expect(await c.star(plan.id, 'expiry/x', false)).toBeNull();
    expect(await c.boardHistory(plan.id, 'board-layout')).toEqual([{ kind: 'approved', at: 't', approvalId: 'v1-x', optionId: 'list', note: null, says: 'A list' }]);
    expect((await c.approveBuild(plan.id, {
      revision: 1, sha256: 'a'.repeat(64), selected: ['shared-list'], blueprintFile: false,
      decision: { key: 'board-layout', optionId: 'list', note: 'Keep it simple.', cardRevision: 1 },
    })).words).toBe('ok');

    const card = `/api/plans/${plan.id}/questions/data%20storage%2F1`;
    expect(calls.map((call) => [call.method, call.url.replace('https://gc.local:7777', ''), call.body])).toEqual([
      ['GET', '/api/plans', undefined],
      ['POST', '/api/plans', { name: 'Pantry Pal' }],
      ['POST', '/api/plans', { name: 'Shop', repo: 'gru-command' }],
      ['GET', `/api/plans/${plan.id}`, undefined],
      ['POST', `/api/plans/${plan.id}/archive`, undefined],
      ['POST', `${card}/answer`, { answer: { kind: 'keep' }, note: 'cheap', cardRevision: 2 }],
      ['POST', `${card}/answer`, { answer: { kind: 'your-call' }, cardRevision: 2 }],
      ['POST', `${card}/park`, undefined],
      ['GET', `/api/plans/${plan.id}/messages`, undefined],
      ['GET', `/api/plans/${plan.id}/messages?after=41`, undefined],
      ['POST', `/api/plans/${plan.id}/messages`, { text: 'hello' }],
      ['POST', `/api/plans/${plan.id}/messages`, { text: 'why?', questionKey: question.key }],
      ['POST', `/api/plans/${plan.id}/messages/retry`, undefined],
      ['POST', `/api/plans/${plan.id}/messages`, { text: 'Scan it.', about }],
      ['GET', `/api/plans/${plan.id}/blueprint/revisions`, undefined],
      ['GET', `/api/plans/${plan.id}/blueprint/2`, undefined],
      ['POST', `/api/plans/${plan.id}/assumptions/speed/keep`, { revision: 3 }],
      ['POST', `/api/plans/${plan.id}/ideas/expiry%2Fx/star`, { starred: true }],
      ['POST', `/api/plans/${plan.id}/ideas/expiry%2Fx/star`, { starred: false }],
      ['GET', `/api/plans/${plan.id}/boards/board-layout/history`, undefined],
      ['POST', `/api/plans/${plan.id}/build/approve`, { surface: 'plan-room', revision: 1, sha256: 'a'.repeat(64), selected: ['shared-list'], blueprintFile: false, decision: { key: 'board-layout', optionId: 'list', note: 'Keep it simple.', cardRevision: 1 } }],
    ]);
    for (const call of calls) {
      expect(call.headers['authorization']).toBe('Bearer tok');
      expect(call.headers['content-type']).toBe(call.body === undefined ? undefined : 'application/json');
    }
  });

  it('sends the note routes with their bodies and returns the note, the withdrawal, or the message, notes and turn sent', async () => {
    const note = { id: 'N1', from: 'owner', text: 'Two lists.', status: 'draft', addedAt: 't', sent: null, closing: null, earlier: [],
      on: { part: 'section', key: 'what', quote: 'one list', occurrence: 1, revision: 3 } };
    const { client: c, calls } = client((call) => {
      if (call.url.endsWith('/notes/send')) return ok({ message, notes: [note], turn }, 202);
      if (call.url.endsWith('/withdraw')) return ok({ withdrawn: 'N 1' });
      return ok({ note }, call.url.endsWith('/notes') ? 201 : 200);
    });
    expect(await c.addNote(plan.id, 'Two lists.', note.on as Parameters<typeof c.addNote>[2])).toEqual(note);
    expect(await c.changeNote(plan.id, 'N 1', 'Three lists.')).toEqual(note);
    expect(await c.withdrawNote(plan.id, 'N 1')).toBeUndefined();
    expect(await c.reopenNote(plan.id, 'N 1')).toEqual(note);
    expect(await c.sendNotes(plan.id)).toEqual({ message, notes: [note], turn });
    const base = `https://gc.local:7777/api/plans/${plan.id}`;
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
      ['POST', `${base}/notes`, { text: 'Two lists.', on: note.on }],
      ['POST', `${base}/notes/N%201/change`, { text: 'Three lists.' }],
      ['POST', `${base}/notes/N%201/withdraw`, {}],
      ['POST', `${base}/notes/N%201/reopen`, {}],
      ['POST', `${base}/notes/send`, {}],
    ]);
  });

  it('checks a new repository\'s name under an owner, and the press names that owner; with none, neither does (#805)', async () => {
    const check = { name: 'cattery', host: 'github.com', kind: 'github', account: 'mona', hosts: [], ready: true, words: 'w', owner: 'octo-org', owners: [{ owner: 'mona', kind: 'account' }, { owner: 'octo-org', kind: 'organisation' }], ownersNote: null };
    const approved = { approval: { approvalId: 'v1-x', planId: plan.id, revision: 1, sha256: 'a'.repeat(64), selected: [], moved: [], cancelled: [], blueprintFile: false, repo: 'cattery', after: null, approvedAt: 't' }, handedOver: [], cancelled: [], again: false, words: 'ok' };
    const { client: c, calls } = client((call) => ok(call.method === 'GET' ? { check } : approved));
    expect(await c.checkRepository(plan.id, 'cattery', 'github.com', 'octo-org')).toEqual(check);
    await c.checkRepository(plan.id, 'cattery', null, null);
    const press = { revision: 1, sha256: 'a'.repeat(64), selected: [], blueprintFile: false };
    await c.approveBuild(plan.id, { ...press, repository: { name: 'cattery', host: 'github.com', owner: 'octo-org' } });
    await c.approveBuild(plan.id, { ...press, repository: { name: 'cattery', host: 'github.com' } });
    const base = `https://gc.local:7777/api/plans/${plan.id}/build`;
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
      ['GET', `${base}/repository?name=cattery&host=github.com&owner=octo-org`, undefined],
      ['GET', `${base}/repository?name=cattery`, undefined],
      ['POST', `${base}/approve`, { surface: 'plan-room', ...press, repository: { name: 'cattery', host: 'github.com', owner: 'octo-org' } }],
      ['POST', `${base}/approve`, { surface: 'plan-room', ...press, repository: { name: 'cattery', host: 'github.com' } }],
    ]);
  });

  it('agrees the version read as the owner, on the Plan page, and refuses an answer without the version GC wrote (#808)', async () => {
    const replies: unknown[] = [{ revision: 4 }, {}, { revision: 0 }];
    const { client: c, calls } = client(() => ok(replies.shift()));
    expect(await c.agreeBlueprint(plan.id, { revision: 3, sha256: 'a'.repeat(64) })).toEqual({ revision: 4 });
    for (let i = 0; i < 2; i += 1) {
      await expect(c.agreeBlueprint(plan.id, { revision: 3, sha256: 'a'.repeat(64) })).rejects.toMatchObject({ code: 'plan_failed', message: 'GC answered the agreement without the version it wrote.' });
    }
    expect(calls[0] && [calls[0].method, calls[0].url, calls[0].body]).toEqual(['POST', `https://gc.local:7777/api/plans/${plan.id}/blueprint/agree`, { surface: 'plan-room', revision: 3, sha256: 'a'.repeat(64) }]);
    // A refusal carries GC's code and words.
    const refused = client(() => ok({ error: 'agree_cards_waiting', detail: '“Where does the list live?” waits for your answer: answer it, then agree the Blueprint.' }, 409));
    await expect(refused.client.agreeBlueprint(plan.id, { revision: 3, sha256: 'a'.repeat(64) })).rejects.toMatchObject({ code: 'agree_cards_waiting', status: 409, message: '“Where does the list live?” waits for your answer: answer it, then agree the Blueprint.' });
  });

  it('defaults to https and speaks http only when told the page is not secure', async () => {
    const secure = client(() => ok({ plans: [] }));
    await secure.client.list();
    expect(secure.calls[0]!.url).toBe('https://gc.local:7777/api/plans');
    const plain = client(() => ok({ plans: [] }), false);
    await plain.client.list();
    expect(plain.calls[0]!.url).toBe('http://gc.local:7777/api/plans');
  });

  it('rejects a refusal with the API code, its detail and the status', async () => {
    const { client: c } = client(() => ok({ error: 'question_changed', detail: 'read the plan again' }, 409));
    const error = await c.answer(plan.id, 'k', { answer: { kind: 'keep' }, cardRevision: 1 }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PlanClientError);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ code: 'question_changed', message: 'read the plan again', status: 409 });
  });

  it('names a refusal that is not JSON by its status, and a lost request plan_unreachable', async () => {
    const html = client(() => new Response('<html>bad gateway</html>', { status: 502 }));
    expect(await html.client.list().catch((caught: unknown) => caught)).toMatchObject({ code: 'plan_failed', status: 502 });
    const lost = client(() => {
      throw new TypeError('Failed to fetch');
    });
    expect(await lost.client.list().catch((caught: unknown) => caught)).toMatchObject({ code: 'plan_unreachable', status: null });
  });

  it('lets a read go when the page aborts it (read_cancelled, not GC\'s failure), and still times it out when a signal is passed', async () => {
    // Hangs until its signal aborts, as a held GC request does.
    const hanging = (async (_input: RequestInfo | URL, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      const stop = (): void => reject(new DOMException('The operation was aborted.', 'AbortError'));
      if (signal?.aborted === true) stop();
      else signal?.addEventListener('abort', stop, { once: true });
    })) as typeof fetch;
    const reads = new PlanClient({ token: 'tok', host: 'gc.local:7777', fetch: hanging, timeoutMs: 1_000 });
    const cancel = new AbortController();
    const view = reads.view(plan.id, cancel.signal).catch((caught: unknown) => caught);
    cancel.abort();
    expect(await view).toMatchObject({ code: 'read_cancelled', status: null });
    // Every read a refresh makes takes the signal.
    const gone = AbortSignal.abort();
    const others = await Promise.all([
      reads.list(gone).catch((caught: unknown) => caught),
      reads.messages(plan.id, 3, gone).catch((caught: unknown) => caught),
      reads.build(plan.id, gone).catch((caught: unknown) => caught),
    ]);
    expect(others.map((caught) => (caught as PlanClientError).code)).toEqual(['read_cancelled', 'read_cancelled', 'read_cancelled']);
    // The request's own timeout still applies with a signal that never aborts.
    const timed = new PlanClient({ token: 'tok', host: 'gc.local:7777', fetch: hanging, timeoutMs: 20 });
    expect(await timed.view(plan.id, new AbortController().signal).catch((caught: unknown) => caught)).toMatchObject({ code: 'plan_unreachable' });
  });

  it('reads the managed repositories from the board overview, skipping rows without a name', async () => {
    const { client: c, calls } = client(() => ok({ repoOverview: { rows: [{ key: 'shop', displayName: 'Shop app' }, { key: 'api' }, { displayName: 'no key' }] } }));
    expect(await c.repositories()).toEqual([
      { name: 'shop', displayName: 'Shop app' },
      { name: 'api', displayName: 'api' },
    ]);
    expect(calls[0]!.url).toBe('https://gc.local:7777/api/board');
    const none = client(() => ok({ repoOverview: null }));
    expect(await none.client.repositories()).toEqual([]);
  });
});

describe('PlanStreamParser', () => {
  it('reads events split anywhere, a line and a field name included', () => {
    const parser = new PlanStreamParser();
    const whole = 'event: turn\ndata: {"type":"turn","state":"thinking","partial":"Hel"}\n\nevent: delta\ndata: {"type":"delta","text":"lo"}\n\n';
    const events: PlanStreamEventJson[] = [];
    for (const size of [1, 3, 7]) {
      for (let at = 0; at < whole.length; at += size) events.push(...parser.push(whole.slice(at, at + size)));
    }
    const once = [
      { type: 'turn', state: 'thinking', partial: 'Hel' },
      { type: 'delta', text: 'lo' },
    ];
    expect(events).toEqual([...once, ...once, ...once]);
  });

  it('skips keep-alive comments, between events and inside one', () => {
    const parser = new PlanStreamParser();
    expect(parser.push(': keep-alive\n\n')).toEqual([]);
    expect(parser.push('event: tool\n: keep-alive\ndata: {"type":"tool","name":"Bash"}\n\n: keep-alive\n\n')).toEqual([{ type: 'tool', name: 'Bash' }]);
  });

  it('ends a line at \\r\\n and \\r too, a \\r\\n split across chunks included', () => {
    const parser = new PlanStreamParser();
    expect(parser.push('event: plan\r\ndata: {"type":"plan"}\r')).toEqual([]);
    expect(parser.push('\n\r\n')).toEqual([{ type: 'plan' }]);
    expect(parser.push('event: plan\rdata: {"type":"plan"}\r\r')).toEqual([{ type: 'plan' }]);
    // The \n of a \r\n that ends the event line arrives in the next chunk:
    // it is that line's end, not a blank line that would end the event
    // before its data (the data carries no type of its own here).
    expect(parser.push('event: delta\r')).toEqual([]);
    expect(parser.push('\ndata: {"text":"hi"}\r\n\r\n')).toEqual([{ type: 'delta', text: 'hi' }]);
  });

  it('joins multi-line data and skips unknown types and data that is not the JSON its type carries', () => {
    const parser = new PlanStreamParser();
    expect(parser.push('event: delta\ndata: {"type":"delta",\ndata: "text":"a\\nb"}\n\n')).toEqual([{ type: 'delta', text: 'a\nb' }]);
    // Data lines join with a line feed, as the event-stream format says: a
    // JSON string split over two lines then holds a raw line feed, which
    // JSON refuses, so the event is skipped rather than read as "ab".
    expect(parser.push('event: delta\ndata: {"type":"delta","text":"a\ndata: b"}\n\n')).toEqual([]);
    expect(parser.push('event: weather\ndata: {"sun":true}\n\nevent: delta\ndata: not json\n\nevent: turn\ndata: {"state":"asleep"}\n\n')).toEqual([]);
    expect(parseStreamEvent('', '{"type":"plan"}')).toEqual({ type: 'plan' });
    expect(parseStreamEvent('delta', '{"text":5}')).toBeNull();
  });

  it('keeps a turn line\'s answersWakeAt, the quiet window armed after a card answer; one that is not a string is left out', () => {
    expect(parseStreamEvent('turn', '{"type":"turn","state":"idle","partial":"","answersWakeAt":"2026-12-15T12:01:30.000Z"}'))
      .toEqual({ type: 'turn', state: 'idle', partial: '', answersWakeAt: '2026-12-15T12:01:30.000Z' });
    expect(parseStreamEvent('turn', '{"type":"turn","state":"idle","partial":"","answersWakeAt":90}')).toEqual({ type: 'turn', state: 'idle', partial: '' });
    expect(parseStreamEvent('turn', '{"type":"turn","state":"thinking","partial":"So"}')).toEqual({ type: 'turn', state: 'thinking', partial: 'So' });
  });
});

describe('PlanClient.stream', () => {
  function body(chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
    return new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
  }

  it('reads with the token in the header and decodes a character split across chunks', async () => {
    const bytes = new TextEncoder().encode('event: delta\ndata: {"type":"delta","text":"café ✓"}\n\n: keep-alive\n\n');
    const split = bytes.indexOf(0xc3) + 1; // inside "é"
    const tick = bytes.indexOf(0xe2) + 2; // inside "✓"
    const { client: c, calls } = client(() => new Response(body([bytes.slice(0, split), bytes.slice(split, tick), bytes.slice(tick)]), { status: 200 }));
    const events: PlanStreamEventJson[] = [];
    await c.stream(plan.id, (event) => events.push(event), new AbortController().signal);
    expect(events).toEqual([{ type: 'delta', text: 'café ✓' }]);
    expect(calls[0]!.url).toBe(`https://gc.local:7777/api/plans/${plan.id}/stream`);
    expect(calls[0]!.headers['authorization']).toBe('Bearer tok');
  });

  it('rejects a refused stream with its code and resolves quietly when the page aborts it', async () => {
    const refused = client(() => ok({ error: 'shutting_down', detail: 'the service is stopping' }, 503));
    expect(await refused.client.stream(plan.id, () => {}, new AbortController().signal).catch((caught: unknown) => caught))
      .toMatchObject({ code: 'shutting_down', status: 503 });

    const controller = new AbortController();
    let pull!: ReadableStreamDefaultController<Uint8Array>;
    const open = new ReadableStream<Uint8Array>({ start(c) { pull = c; } });
    const live = client(() => new Response(open, { status: 200 }));
    const events: PlanStreamEventJson[] = [];
    const reading = live.client.stream(plan.id, (event) => {
      events.push(event);
      controller.abort();
      pull.error(new DOMException('aborted', 'AbortError'));
    }, controller.signal);
    pull.enqueue(new TextEncoder().encode('event: plan\ndata: {"type":"plan"}\n\n'));
    await expect(reading).resolves.toBeUndefined();
    expect(events).toEqual([{ type: 'plan' }]);
  });

  it('drops a stream that says nothing, not even a keep-alive, for well past the 25 s ping, and rejects it as plan_unreachable', async () => {
    vi.useFakeTimers();
    try {
      expect(PLAN_STREAM_QUIET_MS).toBe(60_000);
      let pull!: ReadableStreamDefaultController<Uint8Array>;
      let cancelled = false;
      const open = new ReadableStream<Uint8Array>({ start(c) { pull = c; }, cancel() { cancelled = true; } });
      const { client: c } = client(() => new Response(open, { status: 200 }));
      let outcome: unknown = 'still reading';
      const events: PlanStreamEventJson[] = [];
      void c.stream(plan.id, (event) => events.push(event), new AbortController().signal).then(() => { outcome = 'ended'; }, (caught: unknown) => { outcome = caught; });
      await vi.advanceTimersByTimeAsync(50_000);
      // A keep-alive comment is no event, but it says the line is up.
      pull.enqueue(new TextEncoder().encode(': keep-alive\n\n'));
      await vi.advanceTimersByTimeAsync(PLAN_STREAM_QUIET_MS - 1);
      expect(outcome).toBe('still reading');
      expect(cancelled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toMatchObject({ code: 'plan_unreachable', message: expect.stringContaining('said nothing for 60 s') });
      expect(cancelled).toBe(true);
      expect(events).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('rejects a stream that breaks mid-way as plan_unreachable', async () => {
    let pull!: ReadableStreamDefaultController<Uint8Array>;
    const open = new ReadableStream<Uint8Array>({ start(c) { pull = c; } });
    const { client: c } = client(() => new Response(open, { status: 200 }));
    const reading = c.stream(plan.id, () => {}, new AbortController().signal);
    pull.error(new Error('socket hang up'));
    expect(await reading.catch((caught: unknown) => caught)).toMatchObject({ code: 'plan_unreachable' });
  });

  it('refuses a malformed board history answer as plan_failed', async () => {
    const { client: c } = client(() => ok({ entries: [{ kind: 'approved', at: 't', approvalId: 'v1-x', optionId: 'list', note: null, says: 'A list', extra: 1 }] }));
    await expect(c.boardHistory(plan.id, 'board-layout')).rejects.toMatchObject({ code: 'plan_failed', message: 'GC sent a malformed board history.' });
    const huge = client(() => ok({ entries: Array.from({ length: 21 }, () => ({ kind: 'approved', at: 't', approvalId: 'v1-x', optionId: 'list', note: null, says: 'A list' })) }));
    await expect(huge.client.boardHistory(plan.id, 'board-layout')).rejects.toMatchObject({ code: 'plan_failed' });
    const missing = client(() => ok({ entries: null }));
    await expect(missing.client.boardHistory(plan.id, 'board-layout')).rejects.toMatchObject({ code: 'plan_failed' });
  });
});
