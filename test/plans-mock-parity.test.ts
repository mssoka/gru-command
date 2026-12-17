import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PlanError } from '../src/ledger/plans.js';
import { minimalPng } from './helpers/images.js';
import { createBuildStatusReader } from '../src/plans/build-status-reader.js';
import { setUpCiWords } from '../src/plans/new-repo.js';
import { entriesByHeist, handoffFixture, REPO, writeVersion } from './helpers/plans-handoff-fixture.js';

/**
 * The mock's build routes against the real route's shape (#693 phase 3):
 * GET /build and approve send the same keys, no field more, both typed by
 * the one shape the server exports (`src/plans/build-status-types.ts`).
 * Root-side so the server fixture's ledger imports stay out of the web
 * program (web has @types/node 20, without node:sqlite).
 */

const TOKEN = 'mock-plans-parity-token';
// Her words come 1 ms apart instead of 40: the order, not the pace, is tested.
process.env['GRU_MOCK_PLAN_DELTA_MS'] = '1';
const { handlePlanRequest, planControl, resetPlans } = await import('../web/mock/plans.js');

let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (req.method === 'POST' && planControl(url.pathname, url.searchParams)) {
      req.resume();
      res.end('{}');
      return;
    }
    if (!handlePlanRequest(req, res, url, TOKEN)) {
      res.statusCode = 404;
      res.end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (typeof address !== 'object' || address === null) throw new Error('the test server has no address');
  base = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  resetPlans();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => resetPlans());

async function call<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  expect(response.status, `${method} ${path}`).toBeLessThan(300);
  return (await response.json()) as T;
}

interface Conversation {
  readonly turn: { readonly state: string; readonly partial: string };
}

describe('the mock build view against the route (parity)', () => {
  it('sends the route\'s shape: the same keys, no field more, typed by the one shape the server exports', async () => {
    const keyPaths = (value: unknown, prefix = ''): string[] => {
      if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`));
      if (value === null || typeof value !== 'object') return [];
      return Object.keys(value).flatMap((key) => {
        const path = prefix === '' ? key : `${prefix}.${key}`;
        return [path, ...keyPaths((value as Record<string, unknown>)[key], path)];
      });
    };
    const pathsOf = (value: unknown): readonly string[] => [...new Set(keyPaths(value))].sort();
    const withoutStatus = (value: unknown): unknown => {
      const { status: _status, ...rest } = value as Record<string, unknown>;
      return rest;
    };
    // The mock: a plan agreed with its build plan, then one approval.
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const planId = plan.id;
    const turn = async (text: string): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.');
    await turn('Go on.');
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.');
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    const mockBefore = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
    const mockBody = { surface: 'plan-room', revision: mockBefore.build['revision'], sha256: mockBefore.build['sha256'], selected: ['shared-list'], blueprintFile: true };
    const mockApproved = await call<Record<string, unknown>>('POST', `/api/plans/${planId}/build/approve`, mockBody);
    const mockAfter = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
    // The route: the same plan and the same approval, over HTTP.
    const h = await handoffFixture();
    const realPlanId = h.agreedPlan();
    const realBefore = await h.buildView(realPlanId) as unknown as Record<string, unknown>;
    const realApproved = await h.approve(realPlanId, ['shared-list']);
    expect(realApproved.status).toBe(200);
    const realAfter = await h.buildView(realPlanId) as unknown as Record<string, unknown>;
    // Build view: every field the route sends; status is filled by the
    // status reader on the service and is null from this hand-off route.
    expect(Object.keys(mockBefore.build)).toContain('status');
    expect(realBefore).toHaveProperty('status');
    expect(pathsOf(withoutStatus(mockBefore.build))).toEqual(pathsOf(withoutStatus(realBefore)));
    expect(pathsOf(withoutStatus(mockAfter.build))).toEqual(pathsOf(withoutStatus(realAfter)));
    // Approval answer: the same keys, including the approval's `after`.
    expect(pathsOf(mockApproved)).toEqual(pathsOf(realApproved.body));
    expect(pathsOf(mockApproved['approval'])).toEqual(pathsOf(realApproved.body['approval']));
    expect(pathsOf(mockApproved['handedOver'])).toEqual(pathsOf(realApproved.body['handedOver']));
    // Nothing left to approve: no `heists` field in either refusal.
    const realRefusal = await h.call('POST', `/api/plans/${realPlanId}/build/approve`, {
      surface: 'plan-room', revision: realAfter['revision'], sha256: realAfter['sha256'], selected: [], blueprintFile: false,
    });
    expect(realRefusal).toMatchObject({ status: 409, body: { error: 'build_selection' } });
    expect(Object.keys(realRefusal.body).sort()).toEqual(['detail', 'error']);
    const mockResponse = await fetch(`${base}/api/plans/${planId}/build/approve`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ ...mockBody, selected: [], blueprintFile: false }),
    });
    const mockRefusal = { status: mockResponse.status, body: (await mockResponse.json()) as Record<string, unknown> };
    expect(mockRefusal).toMatchObject({ status: 409, body: { error: 'build_selection', detail: expect.stringContaining('There is nothing to approve') } });
    expect(Object.keys(mockRefusal.body).sort()).toEqual(Object.keys(realRefusal.body).sort());
  });

/** One request against the mock route, refusal included. */
async function attempt(method: 'POST', path: string, body: unknown): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

describe('the mock plan routes against GC (parity)', () => {
  it('takes and refuses owner media as GC does: magic numbers, names and message text', async () => {
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const mockId = plan.id;
    const h = await handoffFixture();
    const realId = h.ledger.createPlan({ name: 'Pantry Pal' }, () => false).id;
    let writes = 0;
    const writer = () => {
      writes += 1;
      return { file: `o-00000000-0000-4000-8000-${String(writes).padStart(12, '0')}.png`, sha256: 'a'.repeat(64) };
    };
    const png = minimalPng();
    const pngSignatureOnly = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(16)]);
    const cases: readonly { readonly name: string; readonly value: Record<string, unknown>; readonly status: number; readonly code: string }[] = [
      { name: 'PNG signature only', value: { text: 'x', media: { content_base64: pngSignatureOnly.toString('base64') } }, status: 415, code: 'media_unsupported' },
      { name: 'ftypheic', value: { text: 'x', media: { content_base64: heic.toString('base64') } }, status: 415, code: 'media_unsupported' },
      { name: 'NUL in name', value: { text: 'x', media: { content_base64: png.toString('base64'), name: 'shelf\u0000.png' } }, status: 400, code: 'plan_invalid' },
      { name: 'U+202E in name', value: { text: 'x', media: { content_base64: png.toString('base64'), name: 'shelf\u202e.png' } }, status: 400, code: 'plan_invalid' },
      { name: 'array text with media', value: { text: [], media: { content_base64: png.toString('base64') } }, status: 400, code: 'plan_invalid' },
    ];
    for (const one of cases) {
      const mock = await attempt('POST', `/api/plans/${mockId}/messages`, one.value);
      let real: { readonly status: number; readonly code: string };
      try {
        h.ledger.addPlanOwnerMessage(realId, one.value, undefined, writer);
        throw new Error(`${one.name}: real GC accepted it`);
      } catch (error) {
        if (!(error instanceof PlanError)) throw error;
        real = { status: error.status, code: error.code };
      }
      expect([one.name, mock.status, mock.body['error'], real.status, real.code]).toEqual([one.name, one.status, one.code, one.status, one.code]);
    }
    expect(writes).toBe(0);
    // The same valid picture is taken by both.
    const valid = { text: 'A shelf.', media: { content_base64: png.toString('base64'), name: 'shelf.png' } };
    const mockMessage = await call<{ message: { id: number; media: Record<string, unknown> } }>('POST', `/api/plans/${mockId}/messages`, valid);
    const realMessage = h.ledger.addPlanOwnerMessage(realId, valid, undefined, writer);
    expect([mockMessage.message.media['kind'], mockMessage.message.media['mediaType'], mockMessage.message.media['name']]).toEqual(['picture', 'image/png', 'shelf.png']);
    expect([realMessage.media?.kind, realMessage.media?.mediaType, realMessage.media?.name]).toEqual(['picture', 'image/png', 'shelf.png']);
  });

  it('closes a picture note with a version only after that picture key was redrawn after the send', async () => {
    const drawing = (title: string): string => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 844"><title>${title}</title><desc>The pantry screen.</desc><text x="20" y="60" font-size="20">Our pantry</text></svg>`;
    // The mock: seed pictures, add a like note, leave it sent with a failed turn, then redraw.
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const mockId = plan.id;
    await call('POST', `/api/plans/${mockId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${mockId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    await call('POST', '/__plan-pictures');
    interface MockView { readonly blueprint: { readonly revision: number } }
    const mockRevision = (await call<MockView>('GET', `/api/plans/${mockId}`)).blueprint.revision;
    const mockNote = await call<{ note: { id: string } }>('POST', `/api/plans/${mockId}/notes`, {
      text: 'Yes, like this.', on: { part: 'picture', key: 'pantry-home', quote: null, occurrence: null, revision: mockRevision, picture: { version: 1, reaction: 'like', spot: null } },
    });
    await call('POST', '/__plan-turn-fail');
    await call('POST', `/api/plans/${mockId}/notes/send`, {});
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${mockId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    const mockEarly = await attempt('POST', `/api/plans/${mockId}/notes/${mockNote.note.id}/resolve`, { how: 'version', reply: 'Redrawn.' });
    expect([mockEarly.status, mockEarly.body['error']]).toEqual([409, 'note_unchanged']);
    const redrawn = await fetch(`${base}/api/plans/${mockId}/pictures/pantry-home`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'image/svg+xml' }, body: drawing('Pantry Pal: the shared list, redrawn'),
    });
    expect(redrawn.status).toBe(201);
    const mockResolved = await call<{ note: { status: string; closing: { how: string; revision: number; reply: string } } }>('POST', `/api/plans/${mockId}/notes/${mockNote.note.id}/resolve`, { how: 'version', reply: 'I redrew it.' });
    // The real ledger: the same sequence, and the same refusals and closing.
    const h = await handoffFixture();
    const realId = h.ledger.createPlan({ name: 'Pantry Pal' }, () => false).id;
    h.ledger.recordPlanBlueprint(realId, { document: { sections: { what: 'A shared pantry list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.' } } });
    let pictureWrites = 0;
    const writeDrawing = () => ({ file: `p-00000000-0000-4000-8000-${String((pictureWrites += 1)).padStart(12, '0')}.json`, sha256: 'a'.repeat(64) });
    const input = (title: string) => ({ kind: 'drawing' as const, mediaType: 'image/svg+xml' as const, title, description: 'The pantry screen.', reads: ['Our pantry'], width: 390, height: 844, bytes: 10 });
    h.ledger.beginPlannerTurn(realId);
    h.ledger.addPlanPicture(realId, 'pantry-home', input('Pantry Pal: the shared list'), writeDrawing);
    h.ledger.endPlannerTurn(realId);
    const realNote = h.ledger.addPlanNote(realId, { text: 'Yes, like this.', on: { part: 'picture', key: 'pantry-home', quote: null, occurrence: null, revision: 1, picture: { version: 1, reaction: 'like', spot: null } } });
    h.ledger.sendPlanNotes(realId, {});
    let realEarly: PlanError | null = null;
    try {
      h.ledger.resolvePlanNote(realId, realNote.id, { how: 'version', reply: 'Redrawn.' });
    } catch (error) {
      if (error instanceof PlanError) realEarly = error;
      else throw error;
    }
    expect([realEarly?.status, realEarly?.code]).toEqual([409, 'note_unchanged']);
    h.ledger.beginPlannerTurn(realId);
    h.ledger.addPlanPicture(realId, 'pantry-home', input('Pantry Pal: the shared list, redrawn'), writeDrawing);
    h.ledger.endPlannerTurn(realId);
    const realResolved = h.ledger.resolvePlanNote(realId, realNote.id, { how: 'version', reply: 'I redrew it.' });
    expect([mockResolved.note.status, mockResolved.note.closing.how, mockResolved.note.closing.revision, mockResolved.note.closing.reply])
      .toEqual([realResolved.status, realResolved.closing?.how, realResolved.closing?.revision, realResolved.closing?.reply]);
    expect(mockResolved.note).toMatchObject({ status: 'done', closing: { how: 'version', revision: 2, reply: 'I redrew it.' } });
  });
});

  it('serves the set-up card\'s host CI reason from /__plan-build-ci and hides it once merged', async () => {
    type Build = { revision: number; sha256: string; status?: { heists: readonly { key: string; state: string; ciNote?: string | null }[] } };
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const planId = plan.id;
    await call('POST', '/__plan-new-repo?slow=0');
    const turn = async (text: string): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.');
    await turn('Go on.');
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.');
    const before = await call<{ build: Build }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: before.build.revision, sha256: before.build.sha256,
      selected: ['set-up', 'shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'], blueprintFile: true,
      repository: { name: 'pantry-pal', host: 'github.com' },
    });
    await call('POST', '/__plan-build-ci?reason=billing');
    const shown = await call<{ build: Build }>('GET', `/api/plans/${planId}/build`);
    expect(shown.build.status?.heists.find((heist) => heist.key === 'set-up')?.ciNote)
      .toBe(setUpCiWords('github', 'github.com', 'mona/pantry-pal', 'billing'));
    await call('POST', '/__plan-build-state?key=set-up&state=merged');
    const merged = await call<{ build: Build }>('GET', `/api/plans/${planId}/build`);
    expect(merged.build.status?.heists.find((heist) => heist.key === 'set-up')).toMatchObject({ state: 'merged' });
    expect(merged.build.status?.heists.find((heist) => heist.key === 'set-up')?.ciNote).toBeUndefined();
  });

  it('keeps the route\'s shape and status words past one approval: a follow-up on a merged base', async () => {
    const keyPaths = (value: unknown, prefix = ''): string[] => {
      if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`));
      if (value === null || typeof value !== 'object') return [];
      return Object.keys(value).flatMap((key) => {
        const path = prefix === '' ? key : `${prefix}.${key}`;
        return [path, ...keyPaths((value as Record<string, unknown>)[key], path)];
      });
    };
    const pathsOf = (value: unknown): readonly string[] => [...new Set(keyPaths(value))].sort();
    const withoutStatus = (value: unknown): unknown => {
      const { status: _status, ...rest } = value as Record<string, unknown>;
      return rest;
    };
    // Mock: agree, approve Shared list, merge its base, change it in a newer version, approve the follow-up.
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const planId = plan.id;
    const turn = async (text: string, revision: number): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<{ blueprint: { revision: number } }>('GET', `/api/plans/${planId}`)).blueprint.revision, { timeout: 5_000 }).toBe(revision);
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.', 1);
    await turn('Go on.', 2);
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.', 3);
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    let mock = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: mock.build['revision'], sha256: mock.build['sha256'], selected: ['shared-list'], blueprintFile: true });
    await call('POST', '/__plan-build-state?key=shared-list&state=merged');
    await turn('One change to the list.', 4);
    await call('POST', '/__plan-build-handover?key=shared-list&handover=started');
    await call('POST', `/__plan-build-change?key=shared-list&what=${encodeURIComponent('What it builds now says')}&now=${encodeURIComponent('A new goal.')}&before=${encodeURIComponent('An old goal.')}`);
    mock = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: mock.build['revision'], sha256: mock.build['sha256'], selected: ['shared-list'], blueprintFile: false });
    const mockAfter = await call<{ build: { heists: readonly { key: string; handover: string; base: { job: string | null } | null; changes: readonly unknown[] }[]; status: { heists: readonly { key: string; state: string; words: string; changed: string | null }[]; summary: { merged: number } } } }>('GET', `/api/plans/${planId}/build`);
    // Route: the same shape of work over HTTP with the real ledger, intake and status reader.
    const h = await handoffFixture();
    const realPlanId = h.agreedPlan();
    expect((await h.approve(realPlanId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const base = entriesByHeist(h).get('shared-list')!;
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitting' WHERE id = ?").run(base.id);
    h.ledger.addJob({ id: base.id, repo: REPO, title: 'Shared list', briefing: base.briefing });
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(base.id);
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(base.id);
    writeVersion(h, realPlanId, (doc) => {
      const build = doc['build'] as { heists: Record<string, unknown>[] };
      return { ...doc, build: { heists: build.heists.map((heist) => (heist['key'] === 'shared-list' ? { ...heist, goal: 'A new goal.' } : heist)) } };
    });
    expect((await h.approve(realPlanId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const realAfter = await h.buildView(realPlanId) as unknown as Record<string, unknown>;
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repos.pathOf, workflow: () => h.intake.workflow() });
    const realStatus = reader.status(h.ledger.getPlanView(realPlanId).plan)!;
    reader.dispose();
    expect(pathsOf(withoutStatus(mockAfter.build))).toEqual(pathsOf(withoutStatus(realAfter)));
    const norm = (words: string): string => words.replace(/version \d+/gu, 'version N');
    const mockHeist = mockAfter.build.heists.find((heist) => heist.key === 'shared-list')!;
    const realHeist = (realAfter['heists'] as readonly { key: string; handover: string; base: { job: string | null } | null; changes: readonly unknown[] }[]).find((heist) => heist.key === 'shared-list')!;
    expect([mockHeist.handover, mockHeist.base?.job ?? null, mockHeist.changes]).toEqual([realHeist.handover, realHeist.base?.job ?? null, realHeist.changes]);
    const mockStatusHeist = mockAfter.build.status.heists.find((heist) => heist.key === 'shared-list')!;
    const realStatusHeist = realStatus.heists.find((heist) => heist.key === 'shared-list')!;
    expect([mockStatusHeist.state, norm(mockStatusHeist.words), norm(mockStatusHeist.changed ?? '')]).toEqual([
      realStatusHeist.state, norm(realStatusHeist.words), norm(realStatusHeist.changed ?? ''),
    ]);
    expect(mockAfter.build.status.summary.merged).toBe(realStatus.summary.merged);
  });
});
