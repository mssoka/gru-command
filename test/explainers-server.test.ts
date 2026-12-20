import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus } from '../src/events/bus.js';
import { ExplainerDocumentError, type ExplainerDocument } from '../src/explainers/explainer-doc.js';
import { createExplainerServer, EXPLAINER_MAX_BODY_BYTES, type ExplainerChat } from '../src/explainers/server.js';
import { createJobTokenAuthority, jobTokenRouteGate } from '../src/job-token.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';

/**
 * Gru's "How it works" drawings (2026-12-20): the ledger's store and the
 * routes Gru draws with (`POST /api/explainers`, `GET /api/explainers/:id`).
 */

const TOKEN = 'explainer-test-token-0123456789abcdef';

type Raw = Record<string, unknown>;
interface Reply { readonly status: number; readonly body: Raw }

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

function drawingBody(more: Raw = {}): Raw {
  return {
    title: 'How a heist gets merged',
    asked: 'how does a change get merged?',
    sources: ['docs/HEISTS.md', 'the board'],
    flow: {
      lanes: [{ id: 'you', name: 'You' }, { id: 'gru', name: 'Gru' }, { id: 'app', name: 'Gru Command', app: true }],
      steps: [
        { id: 'ask', lane: 'you', kind: 'start', title: 'You ask for a change', icon: 'message', next: 'brief' },
        { id: 'brief', lane: 'gru', kind: 'step', title: 'Gru briefs a minion', next: 'stamp' },
        { id: 'stamp', kind: 'step', behind: true, title: 'GC stamps the lane', next: 'review' },
        { id: 'review', lane: 'app', kind: 'decision', title: 'Perkins reviews it', branches: [{ label: 'Passes', to: 'merge' }, { label: 'Finds a bug', to: 'brief', side: true }] },
        { id: 'merge', lane: 'you', kind: 'end', title: 'You merge it', icon: 'done' },
      ],
    },
    ...more,
  };
}

function ledgerFixture(): { readonly ledger: LedgerApi; readonly db: LedgerDb; readonly dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gru-explainers-'));
  const db = new LedgerDb(dir);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus() });
  closes.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  return { ledger, db, dir };
}

async function routes(options: { chat?: ExplainerChat } = {}) {
  const { ledger, db } = ledgerFixture();
  const cards: { readonly id: string; readonly title: string; readonly steps: number }[] = [];
  const chat: ExplainerChat = options.chat ?? { surfaceExplainer: (card) => { cards.push(card); return true; } };
  const explainers = createExplainerServer({ config: { auth: { token: TOKEN } }, ledger, chat });
  const gate = jobTokenRouteGate({ instanceToken: TOKEN, log: () => {} });
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    // The real service resumes the request before any hook sees it, and its
    // job-token gate runs first (src/main.ts).
    req.resume();
    if (gate(req, res, path) || explainers.requestHook(req, res, path)) return;
    res.writeHead(404);
    res.end('{"error":"unclaimed"}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closes.unshift(() => { server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, auth: string | null = TOKEN): Promise<Reply> => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Raw };
  };
  const rows = (): number => (db.handle.prepare('SELECT count(*) AS n FROM explainers').get() as { n: number }).n;
  const events = (): number => (db.handle.prepare("SELECT count(*) AS n FROM events WHERE kind = 'explainer.drawn'").get() as { n: number }).n;
  return { ledger, db, call, cards, rows, events };
}

describe('the ledger keeps Gru\'s drawings', () => {
  it('stores a drawing under a new id and reads it back whole; a correction is a new drawing', () => {
    const { ledger, db } = ledgerFixture();
    const first = ledger.recordExplainer(drawingBody(), '2026-12-20T10:00:00.000Z');
    expect(first.id).toMatch(/^exp-[0-9a-f]{12}$/u);
    expect(first).toMatchObject({ title: 'How a heist gets merged', asked: 'how does a change get merged?', sources: ['docs/HEISTS.md', 'the board'], createdAt: '2026-12-20T10:00:00.000Z' });
    expect(ledger.getExplainer(first.id)).toEqual(first);
    // The same drawing again is a new one, never an edit of the first.
    const again = ledger.recordExplainer(drawingBody());
    expect(again.id).not.toBe(first.id);
    expect(ledger.getExplainer(first.id)).toEqual(first);
    // Ids and counts reach the event log, never the drawing's words.
    const event = db.handle.prepare("SELECT payload FROM events WHERE kind = 'explainer.drawn' ORDER BY seq LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload)).toEqual({ id: first.id, steps: 5, shown: 4, sources: 2 });
    expect(ledger.getExplainer('exp-ffffffffffff')).toBeNull();
    expect(ledger.getExplainer('not-an-id')).toBeNull();
  });

  it('stores nothing for a refused drawing, and names a stored row that no longer reads', () => {
    const { ledger, db } = ledgerFixture();
    expect(() => ledger.recordExplainer(drawingBody({ title: '' }))).toThrow(ExplainerDocumentError);
    expect(db.handle.prepare('SELECT count(*) AS n FROM explainers').get()).toEqual({ n: 0 });
    expect(db.handle.prepare("SELECT count(*) AS n FROM events WHERE kind = 'explainer.drawn'").get()).toEqual({ n: 0 });
    const drawing: ExplainerDocument = ledger.recordExplainer(drawingBody());
    db.handle.prepare("UPDATE explainers SET flow = '{\"lanes\": []}' WHERE id = ?").run(drawing.id);
    expect(() => ledger.getExplainer(drawing.id)).toThrow(`the stored drawing ${drawing.id} cannot be read: the drawing has`);
  });
});

describe('POST /api/explainers and GET /api/explainers/:id', () => {
  it('stores a drawing, posts its card into the chat with the steps drawn by default, and serves it whole', async () => {
    const h = await routes();
    const drawn = await h.call('POST', '/api/explainers', drawingBody());
    expect(drawn.status).toBe(201);
    const id = drawn.body['id'] as string;
    expect(drawn.body).toEqual({ id, title: 'How a heist gets merged', steps: 4, createdAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/u) });
    expect(h.cards).toEqual([{ id, title: 'How a heist gets merged', steps: 4 }]);
    const read = await h.call('GET', `/api/explainers/${id}`);
    expect(read.status).toBe(200);
    expect(read.body).toEqual(JSON.parse(JSON.stringify(h.ledger.getExplainer(id))));
    expect(read.body).toMatchObject({ id, asked: 'how does a change get merged?', sources: ['docs/HEISTS.md', 'the board'] });
    expect((read.body['flow'] as { steps: Raw[] }).steps[2]).toMatchObject({ id: 'stamp', lane: null, behind: true, unsure: null, decidedBy: [], requirements: [] });
    expect(await h.call('GET', '/api/explainers/exp-ffffffffffff')).toEqual({ status: 404, body: { error: 'explainer_not_found', detail: 'GC has no such drawing' } });
  });

  it('refuses a bad drawing with every problem by path: nothing stored, no card', async () => {
    const h = await routes();
    const steps = (drawingBody()['flow'] as { steps: Raw[] }).steps.map((step) => (step['id'] === 'brief' ? { ...step, next: 'nowhere', decidedBy: ['x'] } : step));
    const refused = await h.call('POST', '/api/explainers', drawingBody({ title: '', sources: [], flow: { lanes: [{ id: 'you', name: 'You' }], steps } }));
    expect(refused).toEqual({
      status: 400,
      body: {
        error: 'bad_explainer',
        more: 0,
        problems: [
          { at: 'title', message: 'must not be blank' },
          { at: 'sources', message: 'has 0; it needs at least 1' },
          { at: 'flow.steps[1].decidedBy', message: 'is a plan\'s field (the cards and assumptions a step comes from); a drawing of what exists has neither, so leave it out' },
        ],
      },
    });
    expect(await h.call('POST', '/api/explainers', '{"title": ')).toEqual({
      status: 400, body: { error: 'bad_explainer', more: 0, problems: [{ at: 'body', message: 'is not valid JSON' }] },
    });
    expect(await h.call('POST', '/api/explainers', [])).toEqual({
      status: 400, body: { error: 'bad_explainer', more: 0, problems: [{ at: 'body', message: 'must be an object with title, asked, sources, flow' }] },
    });
    const huge = await h.call('POST', '/api/explainers', drawingBody({ asked: 'x'.repeat(EXPLAINER_MAX_BODY_BYTES) }));
    expect(huge.status).toBe(413);
    expect(huge.body['error']).toBe('explainer_too_large');
    expect(h.rows()).toBe(0);
    expect(h.events()).toBe(0);
    expect(h.cards).toEqual([]);
  });

  it('takes the instance token only: no token, a wrong one and a job token are refused, and a drawing is never edited', async () => {
    const h = await routes();
    expect(await h.call('POST', '/api/explainers', drawingBody(), null)).toEqual({ status: 401, body: { error: 'unauthorized' } });
    expect(await h.call('GET', '/api/explainers/exp-ffffffffffff', undefined, 'wrong-token')).toEqual({ status: 401, body: { error: 'unauthorized' } });
    const jobToken = createJobTokenAuthority().mint('some-job').reveal();
    for (const [method, path] of [['POST', '/api/explainers'], ['GET', '/api/explainers/exp-ffffffffffff']] as const) {
      const refused = await h.call(method, path, method === 'POST' ? drawingBody() : undefined, jobToken);
      expect([method, path, refused.status, refused.body['error']]).toEqual([method, path, 403, 'job_token_route_refused']);
    }
    expect(h.rows()).toBe(0);
    const id = (await h.call('POST', '/api/explainers', drawingBody())).body['id'] as string;
    expect((await h.call('POST', `/api/explainers/${id}`, drawingBody())).body).toMatchObject({ error: 'method_not_allowed' });
    expect((await h.call('PUT', '/api/explainers', drawingBody())).body).toMatchObject({ error: 'method_not_allowed' });
    expect(await h.call('GET', `/api/explainers/${id}/steps`)).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(h.rows()).toBe(1);
  });

  it('answers 503 by name, with the id it stored, when the chat does not take the card', async () => {
    const refusing = await routes({ chat: { surfaceExplainer: () => false } });
    const refused = await refusing.call('POST', '/api/explainers', drawingBody());
    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({ error: 'explainer_not_posted', id: expect.stringMatching(/^exp-/u) });
    expect(refused.body['detail']).toContain('the service is stopping');
    expect(refusing.rows()).toBe(1);
    const failing = await routes({ chat: { surfaceExplainer: () => { throw new Error('disk full'); } } });
    const failed = await failing.call('POST', '/api/explainers', drawingBody());
    expect(failed).toMatchObject({ status: 503, body: { error: 'explainer_not_posted' } });
    expect(failed.body['detail']).toContain('disk full');
  });

  it('is wired in the service: behind the job-token gate, and the chat resolves a step from the ledger', () => {
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf-8');
    expect(main).toMatch(/\n +jobTokenGate\(req, res, path\) \|\|(?:\n +\w+\.requestHook\(req, res, path\) \|\|)*\n +explainerServer\.requestHook\(req, res, path\) \|\|\n/u);
    expect(main).toContain('      explainer: (id) => ledger.getExplainer(id),\n');
    expect(main.match(/createExplainerServer\(/gu)).toHaveLength(1);
  });
});
