import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { join } from 'node:path';
import { PlanError } from '../src/ledger/plans.js';
import { minimalPng } from './helpers/images.js';
import { createBuildStatusReader } from '../src/plans/build-status-reader.js';
import { createConflictResumer } from '../src/plans/conflict-resume.js';
import { createPlanner } from '../src/plans/planner.js';
import type { AgentHandle, PromptTurnVerdict, RuntimeEventListener } from '../src/runtime/types.js';
import { createNewRepoService, setUpCiWords } from '../src/plans/new-repo.js';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { assertNoRealHost, defaultSite, fakeCodeHost, fakeOrg } from './helpers/fake-code-host.js';
import { managedRepoPathByName } from '../src/repos/managed-names.js';
import { ALL, entriesByHeist, handoffFixture, REPO, writeVersion, type HandoffFixture } from './helpers/plans-handoff-fixture.js';
import { approvalEffect, openBoardPress, type BoardViewFacts } from '../src/plans/build-rules.js';
import type { BlueprintDocument } from '../src/plans/blueprint-doc.js';
import { writePictureFile } from '../src/plans/picture-store.js';
import { filmLabel, filmPictureDescription, filmPictures } from '../src/plans/film.js';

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
process.env['GRU_MOCK_RESEARCH_MS'] = '1';
process.env['GRU_MOCK_RESEARCH_GAP_MS'] = '1';
process.env['GRU_MOCK_FILM_MS'] = '1';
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

  it('keeps the mock\'s conflict change and leave loops matching the real routes', async () => {
    const REPORT = {
      part: 'requirement-R3',
      says: 'Adding something takes one scan or a few typed letters.',
      instead: 'The library reads QR codes only.',
      proof: 'package.json:14',
    };
    const CHANGE = 'Typing is enough for now; scanning can wait.';
    const turn = async (planId: string, text: string, revision?: number): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      if (revision !== undefined) {
        await expect.poll(async () => (await call<{ blueprint: { revision: number } | null }>('GET', `/api/plans/${planId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(revision);
      }
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    const mockAgreed = async (): Promise<string> => {
      const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
      const planId = plan.id;
      await turn(planId, 'A household app.', 1);
      await turn(planId, 'Go on.', 2);
      for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
      await turn(planId, 'Yes, I agree.', 3);
      await call('POST', '/__plan-build-repo?name=pantry-pal');
      const first = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${planId}/build`);
      await call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: first.build['revision'], sha256: first.build['sha256'], selected: ALL, blueprintFile: true });
      await call('POST', '/__plan-build-state?key=shared-list&state=merged');
      await call('POST', '/__plan-build-state?key=barcode-scanning&state=merged');
      await call('POST', '/__plan-build-state?key=quick-add&state=working');
      return planId;
    };
    const norm = (words: string | null): string | null => words === null ? null : words.replace(/version \d+/gu, 'version N');
    // ---- Change loop: the mock, then the real route with the same steps.
    const mockId = await mockAgreed();
    await call('POST', `/__plan-conflict?plan=${mockId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
    await call('POST', `/__plan-conflict-held?plan=${mockId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);
    await call('POST', `/api/plans/${mockId}/questions/conflict-r3/answer`, { answer: { kind: 'change', text: CHANGE }, cardRevision: 1 });
    await expect.poll(async () => (await call<{ blueprint: { revision: number } | null }>('GET', `/api/plans/${mockId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(4);
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${mockId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    type Build = { revision: number; sha256: string; heists: readonly { key: string; handover: string; amend?: boolean; changes: readonly unknown[] }[]; status: { heists: readonly { key: string; state: string; words: string; changed: string | null }[] } };
    const mockBefore = await call<{ build: Build }>('GET', `/api/plans/${mockId}/build`);
    const mockQuickBefore = mockBefore.build.heists.find((heist) => heist.key === 'quick-add')!;
    const mockStatusBefore = mockBefore.build.status.heists.find((heist) => heist.key === 'quick-add')!;
    await call('POST', `/api/plans/${mockId}/build/approve`, { surface: 'plan-room', revision: mockBefore.build.revision, sha256: mockBefore.build.sha256, selected: ['quick-add', 'barcode-scanning'], blueprintFile: false });
    const mockAfter = await call<{ build: Build }>('GET', `/api/plans/${mockId}/build`);
    const mockQuickAfter = mockAfter.build.heists.find((heist) => heist.key === 'quick-add')!;
    const mockStatusAfter = mockAfter.build.status.heists.find((heist) => heist.key === 'quick-add')!;
    const mockListedAfter = (await call<{ plans: readonly { id: string; conflictChange?: unknown }[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === mockId)!;

    const h = await handoffFixture();
    const realId = h.agreedPlan();
    expect((await h.approve(realId, ALL)).status).toBe(200);
    const quick = entriesByHeist(h).get('quick-add')!;
    h.ledger.claimPipelineEntry({ id: quick.id, holder: 'test' });
    h.ledger.addJob({ id: quick.id, repo: REPO, title: 'Quick add', briefing: quick.briefing });
    h.ledger.markPipelineAdmitted({ id: quick.id, jobId: quick.id });
    h.ledger.setJobStatus(quick.id, 'working');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    h.ledger.holdPlanConflictJob(quick.id);
    const card = h.ledger.getPlanView(realId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(realId, outcome.key, { answer: { kind: 'change', text: CHANGE }, cardRevision: card.cardRevision });
    writeVersion(h, realId, (doc) => {
      const typed = doc as { requirements: Record<string, unknown>[]; flow: { steps: (Record<string, unknown> & { decidedBy: string[] })[] } | null };
      typed.requirements = typed.requirements.map((requirement) => requirement['id'] === 'R3' ? { ...requirement, text: CHANGE } : requirement);
      typed.flow!.steps = typed.flow!.steps.map((step) => step['id'] === 'add' ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step);
      return typed;
    });
    const runner = createConflictResumer({ ledger: h.ledger, bus: h.bus, run: async () => {} });
    const realReader = createBuildStatusReader({
      ledger: h.ledger, bus: h.bus, repoPath: (name) => managedRepoPathByName(join(h.root, 'workspace'), [REPO], name),
      workflow: () => h.intake.workflow(),
    });
    const realBefore = await h.buildView(realId);
    const realStatusBefore = realReader.status(h.ledger.listPlansInPlanning().find((plan) => plan.id === realId)!);
    const realQuickBefore = realBefore.heists.find((heist) => heist.key === 'quick-add')!;
    const realStatusQuickBefore = realStatusBefore!.heists.find((heist) => heist.key === 'quick-add')!;
    expect([mockQuickBefore.handover, mockQuickBefore.amend ?? false, mockQuickBefore.changes]).toEqual([realQuickBefore.handover, realQuickBefore.amend ?? false, realQuickBefore.changes]);
    expect([mockStatusBefore.state, mockStatusBefore.words, norm(mockStatusBefore.changed)]).toEqual([
      realStatusQuickBefore.state, realStatusQuickBefore.words, norm(realStatusQuickBefore.changed),
    ]);
    expect((await h.approve(realId, ['quick-add', 'barcode-scanning'])).status).toBe(200);
    await runner.idle();
    const realAfter = await h.buildView(realId);
    const realStatusAfter = realReader.status(h.ledger.listPlansInPlanning().find((plan) => plan.id === realId)!);
    const realQuickAfter = realAfter.heists.find((heist) => heist.key === 'quick-add')!;
    const realStatusQuickAfter = realStatusAfter!.heists.find((heist) => heist.key === 'quick-add')!;
    runner.dispose();
    realReader.dispose();
    expect([mockQuickAfter.handover, mockStatusAfter.state, mockStatusAfter.words, norm(mockStatusAfter.changed)]).toEqual([
      realQuickAfter.handover, realStatusQuickAfter.state, realStatusQuickAfter.words, norm(realStatusQuickAfter.changed),
    ]);
    expect(h.ledger.planConflictChange(realId)).toBeNull();
    expect(mockListedAfter.conflictChange).toBeUndefined();
    // ---- Leave loop: no new version, hold cleared, heist working again.
    const mockLeaveId = await mockAgreed();
    await call('POST', `/__plan-conflict?plan=${mockLeaveId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
    await call('POST', `/__plan-conflict-held?plan=${mockLeaveId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);
    await call('POST', `/api/plans/${mockLeaveId}/questions/conflict-r3/answer`, { answer: { kind: 'option', optionId: 'leave' }, note: 'Keep it as written.', cardRevision: 1 });
    await expect.poll(async () => (await call<{ questions: readonly { key: string; status: string }[] }>('GET', `/api/plans/${mockLeaveId}`)).questions.find((question) => question.key === 'conflict-r3')?.status).toBe('answered');
    const mockLeave = await call<{ build: { revision: number; heists: readonly { key: string; handover: string }[]; status: { heists: readonly { key: string; state: string; words: string }[] } } }>('GET', `/api/plans/${mockLeaveId}/build`);
    const mockLeaveQuick = mockLeave.build.status.heists.find((heist) => heist.key === 'quick-add')!;

    const hLeave = await handoffFixture();
    const realLeaveId = hLeave.agreedPlan();
    expect((await hLeave.approve(realLeaveId, ALL)).status).toBe(200);
    const leaveEntry = entriesByHeist(hLeave).get('quick-add')!;
    hLeave.ledger.claimPipelineEntry({ id: leaveEntry.id, holder: 'test' });
    hLeave.ledger.addJob({ id: leaveEntry.id, repo: REPO, title: 'Quick add', briefing: leaveEntry.briefing });
    hLeave.ledger.markPipelineAdmitted({ id: leaveEntry.id, jobId: leaveEntry.id });
    hLeave.ledger.setJobStatus(leaveEntry.id, 'working');
    const leaveOutcome = hLeave.ledger.reportPlanConflict({ jobId: leaveEntry.id, by: 'minion', body: REPORT });
    hLeave.ledger.holdPlanConflictJob(leaveEntry.id);
    const leaveRunner = createConflictResumer({ ledger: hLeave.ledger, bus: hLeave.bus, run: async () => {} });
    hLeave.ledger.answerPlanQuestion(realLeaveId, leaveOutcome.key, { answer: { kind: 'option', optionId: 'leave' }, note: 'Keep it as written.', cardRevision: 1 });
    await leaveRunner.idle();
    const leaveReader = createBuildStatusReader({
      ledger: hLeave.ledger, bus: hLeave.bus, repoPath: (name) => managedRepoPathByName(join(hLeave.root, 'workspace'), [REPO], name),
      workflow: () => hLeave.intake.workflow(),
    });
    const realLeaveStatus = leaveReader.status(hLeave.ledger.listPlansInPlanning().find((plan) => plan.id === realLeaveId)!);
    const realLeaveQuick = realLeaveStatus!.heists.find((heist) => heist.key === 'quick-add')!;
    leaveRunner.dispose();
    leaveReader.dispose();
    expect([mockLeaveQuick.state, mockLeaveQuick.words]).toEqual([realLeaveQuick.state, realLeaveQuick.words]);
    expect(hLeave.ledger.getPlanView(realLeaveId).plan.blueprintRevision).toBe(1);
    expect(hLeave.ledger.planConflictChange(realLeaveId)).toBeNull();
    expect(mockLeave.build.revision).toBe(3);
  });

  it('stores a film run and its labelled pictures with the real route\'s shape (#722)', async () => {
    const keyPaths = (value: unknown, prefix = ''): string[] => {
      if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`));
      if (value === null || typeof value !== 'object') return [];
      return Object.keys(value).flatMap((key) => {
        const path = prefix === '' ? key : `${prefix}.${key}`;
        return [path, ...keyPaths((value as Record<string, unknown>)[key], path)];
      });
    };
    const pathsOf = (value: unknown): readonly string[] => [...new Set(keyPaths(value))].sort();
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const planId = plan.id;
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    interface MockView { readonly questions: readonly { readonly key: string; readonly card: { readonly question: string } }[]; readonly research: readonly { readonly id: string; readonly state: string; readonly result: { readonly shotList?: unknown } | null }[]; readonly films?: readonly Record<string, unknown>[]; readonly pictures: readonly Record<string, unknown>[] }
    const view = (): Promise<MockView> => call<MockView>('GET', `/api/plans/${planId}`);
    const question = (await view()).questions.find((card) => card.key === 'data-storage')!.card.question;
    await call('POST', `/api/plans/${planId}/research`, { question: 'What do shared list apps cost?', about: { kind: 'card', key: 'data-storage', question } });
    await expect.poll(async () => (await view()).research[0]?.state, { timeout: 5_000 }).toBe('done');
    expect((await view()).research[0]?.result?.shotList).toEqual({
      url: 'https://www.pantryapps.example/shared-list-pricing',
      steps: [{ action: 'open' }, { action: 'scroll', direction: 'down', pixels: 600 }, { action: 'press', name: 'Shared list pricing' }],
    });
    await call('POST', `/api/plans/${planId}/research/Q1/film`, { url: 'http://127.0.0.1:4321/pricing', kind: 'stills' });
    await expect.poll(async () => (await view()).films?.[0]?.['state'], { timeout: 5_000 }).toBe('done');
    const mockView = await view();
    const mockFilm = mockView.films![0]!;
    const mockPicture = mockView.pictures[0]!;
    const h = await handoffFixture();
    const realId = h.ledger.createPlan({ name: 'Pantry Pal' }, () => true).id;
    h.ledger.recordPlanBlueprint(realId, { document: { sections: { what: 'A list.', who: 'Two.', done: 'Done.', scope: 'In.' } } });
    const source = { url: 'http://127.0.0.1:4321/pricing', site: '127.0.0.1', title: 'Pricing' };
    const at = '2026-12-17T10:00:00.000Z';
    const run = h.ledger.startPlanResearch(realId, { question: 'What do shared list apps cost?', about: { kind: 'part', part: 'section', key: 'what', quote: null, occurrence: null, revision: 1 } }, false, at);
    h.ledger.endPlanResearch(realId, run.id, {
      outcome: 'done', detail: null, queries: [],
      result: {
        found: 'enough', answer: 'A shared list is usually free.', facts: [{ says: 'It is free.', quote: 'Free.', source }], options: [],
        shotList: { url: source.url, steps: [{ action: 'open' }, { action: 'scroll', direction: 'down', pixels: 600 }, { action: 'press', name: 'Shared list pricing' }] },
      },
    }, at);
    h.ledger.startPlanFilm(realId, run.id, { url: source.url, kind: 'stills' }, at);
    const png = minimalPng();
    h.ledger.storePlanFilmedPictures(realId, 'F1', filmPictures('F1', 'stills').map((spec) => ({
      key: spec.key,
      filmed: { film: 'F1', url: source.url, site: source.site, at },
      input: {
        kind: 'picture' as const, mediaType: 'image/png' as const, title: filmLabel(source.site, at),
        description: filmPictureDescription({ url: source.url, at, kind: 'picture', viewport: spec.viewport, local: true }),
        reads: [], width: null, height: null, bytes: png.length,
      },
    })), () => writePictureFile(join(h.root, 'data'), realId, 'png', png), at);
    const realView = h.ledger.getPlanView(realId);
    const realFilm = realView.films![0]!;
    const realPicture = realView.pictures[0]!;
    expect(pathsOf(mockFilm)).toEqual(pathsOf(realFilm));
    expect(pathsOf(mockPicture)).toEqual(pathsOf(realPicture));
    expect(mockPicture['key']).toBe(realPicture.key);
    expect(String(mockPicture['title'])).toMatch(/^Filmed from 127\.0\.0\.1, \d+ [A-Z][a-z]{2} \d{4}$/u);
    expect(Object.keys(mockPicture['filmed'] as Record<string, unknown>).sort()).toEqual(['at', 'film', 'site', 'url']);
  });

});

describe('the mock decision board against GC (#745)', () => {
  it('sends the same build view, approval and history shapes, and holds the same released heists', async () => {
    const pathsOf = (value: unknown, prefix = ''): readonly string[] => {
      const walk = (entry: unknown, at: string): string[] => {
        if (Array.isArray(entry)) return entry.flatMap((item) => walk(item, `${at}[]`));
        if (entry === null || typeof entry !== 'object') return [];
        return Object.keys(entry).flatMap((key) => {
          const path = at === '' ? key : `${at}.${key}`;
          return [path, ...walk((entry as Record<string, unknown>)[key], path)];
        });
      };
      return [...new Set(walk(value, prefix))].sort();
    };
    const withoutStatus = (value: unknown): unknown => {
      const { status: _status, ...rest } = value as Record<string, unknown>;
      return rest;
    };
    // The mock: agree a plan with its build plan, then publish a board.
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const mockId = plan.id;
    const turn = async (text: string): Promise<void> => {
      await call('POST', `/api/plans/${mockId}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${mockId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.');
    await turn('Go on.');
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${mockId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.');
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    const control = await fetch(`${base}/__plan-board?plan=${mockId}&key=board-layout&releases=shared-list`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(control.status).toBe(200);
    // The real fixture: the same agreed build and the same board card.
    const h = await handoffFixture();
    const realId = h.agreedPlan();
    h.ledger.beginPlannerTurn(realId);
    for (const [key, title] of [['board-list', 'The pantry as a list'], ['board-grid', 'The pantry as a grid'], ['board-scan', 'Pantry Pal: scanning an item']] as const) {
      h.ledger.addPlanPicture(realId, key, {
        kind: 'drawing', mediaType: 'image/svg+xml', title, description: 'What it looks like.', reads: [], width: 390, height: 600, bytes: 120,
      }, () => ({ file: `p-00000000-0000-4000-8000-${key.length.toString().padStart(12, '0')}.json`, sha256: 'b'.repeat(64) }));
    }
    h.ledger.endPlannerTurn(realId);
    const boardCard = {
      key: 'board-layout', kind: 'options',
      question: 'How should the pantry look?', context: 'The shared list is where you check what you have.', tag: 'look',
      options: [
        { id: 'list', label: 'A list', consequence: 'One item a row, running low on top: quickest to read in the shop.', tradeoffs: 'Slower to tap than cards.', pictures: ['board-list@1'] },
        { id: 'grid', label: 'A grid', consequence: 'Cards two across with bigger pictures: easiest to spot at a glance.', tradeoffs: 'Fewer items fit on one screen.', pictures: ['board-grid@1'] },
        { id: 'scan', label: 'Scan first', consequence: 'Opens the camera straight away: fastest to add something.', tradeoffs: 'Browsing what you have takes an extra tap.', pictures: ['board-scan@1'] },
      ],
      recommendedOption: 'list', recommendation: 'A list: the shop is where you check it, and one row reads quickest.',
      board: { releases: ['shared-list'] },
    };
    h.ledger.askPlanQuestions(realId, [boardCard]);
    // The plans list's metadata-only board summary matches.
    const plansMock = await call<{ plans: { id: string; boards?: Record<string, unknown>[] }[] }>('GET', '/api/plans');
    const mockBoard = plansMock.plans.find((entry) => entry.id === mockId)?.boards?.[0];
    const realBoard = h.ledger.listPlansInPlanning().find((entry) => entry.id === realId)?.boards?.[0];
    expect(Object.keys(mockBoard ?? {}).sort()).toEqual(Object.keys(realBoard ?? {}).sort());
    expect({ ...mockBoard, askedAt: 't' }).toEqual({ ...realBoard, askedAt: 't' });
    // Build views: same keys, same board hold.
    const mockBefore = await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${mockId}/build`);
    const realBefore = await h.buildView(realId) as unknown as Record<string, unknown>;
    expect(pathsOf(withoutStatus(mockBefore.build))).toEqual(pathsOf(withoutStatus(realBefore)));
    expect((mockBefore.build['holds'] as { key: string }[]).map((hold) => hold.key)).toEqual(['board-layout']);
    // One approval with the same decision: same answer keys.
    const approvalBody = (view: Record<string, unknown>): Record<string, unknown> => ({
      surface: 'plan-room', revision: view['revision'], sha256: view['sha256'], selected: ['shared-list'], blueprintFile: false,
      decision: { key: 'board-layout', optionId: 'grid', note: 'Grid for Sam.', cardRevision: 1 },
    });
    const mockApproved = await call<Record<string, unknown>>('POST', `/api/plans/${mockId}/build/approve`, approvalBody(mockBefore.build));
    const realApproved = await h.call('POST', `/api/plans/${realId}/build/approve`, approvalBody(realBefore));
    expect(realApproved.status).toBe(200);
    expect(pathsOf(mockApproved)).toEqual(pathsOf(realApproved.body));
    expect(pathsOf(mockApproved['approval'])).toEqual(pathsOf(realApproved.body['approval']));
    expect((mockApproved['approval'] as Record<string, unknown>)['boardDecision']).toEqual((realApproved.body['approval'] as Record<string, unknown>)['boardDecision']);
    // History: published, answered and approved entries, same keys.
    const mockHistory = await call<{ entries: Record<string, unknown>[] }>('GET', `/api/plans/${mockId}/boards/board-layout/history`);
    const realHistory = await h.call('GET', `/api/plans/${realId}/boards/board-layout/history`);
    expect(realHistory.status).toBe(200);
    const realEntries = realHistory.body['entries'] as Record<string, unknown>[];
    expect(mockHistory.entries.map((entry) => entry['kind'])).toEqual(['published', 'answered', 'approved']);
    expect(realEntries.map((entry) => entry['kind'])).toEqual(['published', 'answered', 'approved']);
    for (let at = 0; at < mockHistory.entries.length; at += 1) {
      expect(pathsOf(mockHistory.entries[at]), `entry ${at}`).toEqual(pathsOf(realEntries[at]));
    }
  });
});

describe('several open boards: the page, GC and the mock agree on every press (#819)', () => {
  interface Side {
    readonly view: () => Promise<Record<string, unknown>>;
    readonly document: () => Promise<BlueprintDocument>;
    readonly approve: (body: Record<string, unknown>) => Promise<{ readonly status: number; readonly body: Record<string, unknown> }>;
  }
  interface Scene {
    /** Each board by its key, with the heists it releases. */
    readonly boards: Readonly<Record<string, readonly string[]>>;
    /** Changed by a newer agreed version while the boards wait. */
    readonly changed?: readonly string[];
    /** Started before the boards were asked. */
    readonly started?: readonly string[];
    readonly first?: readonly string[];
  }
  const boardCard = (key: string, releases: readonly string[]): Record<string, unknown> => ({
    key, kind: 'options', question: `What about ${key}?`, context: 'Pick one.', recommendedOption: 'list', recommendation: 'A list reads quickest.',
    options: ['list', 'grid'].map((id) => ({ id, label: id, consequence: `It is a ${id}.`, tradeoffs: 'The other one.' })), board: { releases },
  });

  async function gcSide(scene: Scene): Promise<Side> {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, scene.first ?? ALL, { blueprintFile: false })).status).toBe(200);
    for (const key of scene.started ?? []) {
      const entry = entriesByHeist(h).get(key)!;
      h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitting' WHERE id = ?").run(entry.id);
      h.ledger.addJob({ id: entry.id, repo: REPO, title: key, briefing: entry.briefing });
      h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(entry.id);
      h.db.handle.prepare("UPDATE jobs SET status = 'working' WHERE id = ?").run(entry.id);
    }
    for (const [key, releases] of Object.entries(scene.boards)) h.ledger.askPlanQuestions(planId, [boardCard(key, releases)]);
    if (scene.changed !== undefined) {
      writeVersion(h, planId, (doc) => ({ ...doc, build: { heists: (doc['build'] as { heists: Record<string, unknown>[] }).heists.map((heist) => (scene.changed!.includes(heist['key'] as string) ? { ...heist, goal: `${heist['goal'] as string} And quickly.` } : heist)) } }));
    }
    return {
      view: async () => (await h.buildView(planId)) as unknown as Record<string, unknown>,
      document: async () => { const read = h.ledger.getPlanView(planId).blueprint!; if (read.format !== 2) throw new Error('not a document'); return read.document; },
      approve: (body) => h.call('POST', `/api/plans/${planId}/build/approve`, body),
    };
  }

  async function mockSide(scene: Scene): Promise<Side> {
    resetPlans();
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const at = `/api/plans/${plan.id}`;
    const turn = async (text: string): Promise<void> => {
      await call('POST', `${at}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `${at}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.');
    await turn('Go on.');
    for (const key of ['data-storage', 'sign-in']) await call('POST', `${at}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.');
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    const view = async (): Promise<Record<string, unknown>> => (await call<{ build: Record<string, unknown> }>('GET', `${at}/build`)).build;
    const approve: Side['approve'] = async (body) => {
      const response = await fetch(`${base}${at}/build/approve`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const now = await view();
    expect((await approve({ surface: 'plan-room', revision: now['revision'], sha256: now['sha256'], selected: scene.first ?? ALL, blueprintFile: false })).status).toBe(200);
    for (const key of scene.started ?? []) await call('POST', `/__plan-build-state?key=${key}&state=working`);
    for (const [key, releases] of Object.entries(scene.boards)) await call('POST', `/__plan-board?plan=${plan.id}&key=${key}&releases=${releases.join(',')}`);
    for (const key of scene.changed ?? []) await call('POST', `/__plan-build-handover?key=${key}&handover=changed`);
    return {
      view, approve,
      document: async () => (await call<{ blueprint: { document: BlueprintDocument } }>('GET', `${at}/blueprint/${(await view())['revision'] as number}`)).blueprint.document,
    };
  }

  /** Press `keys` in turn on one side, each as the board's page does, and
   * say what the page offered and what the approval answered. */
  async function pressed(side: Side, scene: Scene, keys: readonly string[]): Promise<readonly unknown[]> {
    const out: unknown[] = [];
    for (const key of keys) {
      const view = await side.view();
      const doc = await side.document();
      const press = openBoardPress(doc, doc.build!, view as unknown as BoardViewFacts, { key, releases: scene.boards[key]! });
      const effect = approvalEffect(press.facts, press.ticks, false, true);
      const offered = press.blocked.size === 0 && effect.refusal === null;
      const reply = await side.approve({
        surface: 'plan-room', revision: view['revision'], sha256: view['sha256'], selected: [...press.ticks], blueprintFile: false,
        decision: { key, optionId: 'grid', note: null, cardRevision: 1 },
      });
      expect({ key, offered }, JSON.stringify(reply.body)).toEqual({ key, offered: reply.status === 200 });
      const handed = ((reply.body['handedOver'] ?? []) as { key: string; state: string }[]).map(({ key: heist, state }) => `${heist}: ${state}`).sort();
      if (offered) expect(handed.map((item) => item.split(':')[0])).toEqual([...effect.going].sort());
      out.push({ key, offered, handed, said: reply.status === 200 ? null : reply.body['detail'] });
    }
    return out;
  }

  /** The same presses on GC and on the mock; what GC answered. */
  async function same(scene: Scene, keys: readonly string[]): Promise<readonly unknown[]> {
    const real = await pressed(await gcSide(scene), scene, keys);
    expect(await pressed(await mockSide(scene), scene, keys)).toEqual(real);
    return real;
  }
  const ok = (key: string, ...handed: readonly string[]): Record<string, unknown> => ({ key, offered: true, handed, said: null });

  it('two boards that release one heist, in either order', async () => {
    const scene: Scene = { boards: { 'board-a': ['barcode-scanning'], 'board-b': ['barcode-scanning'] }, first: ['barcode-scanning'] };
    expect(await same(scene, ['board-a', 'board-b'])).toEqual([ok('board-a', 'barcode-scanning: waiting'), ok('board-b', 'barcode-scanning: ready')]);
    expect(await same(scene, ['board-b', 'board-a'])).toEqual([ok('board-b', 'barcode-scanning: waiting'), ok('board-a', 'barcode-scanning: ready')]);
  });

  it('disjoint boards with one heist queued behind the other, in either order', async () => {
    const scene: Scene = { boards: { 'board-a': ['live-updates'], 'board-b': ['offline-ticks'] } };
    const both = ['live-updates: waiting', 'offline-ticks: waiting'];
    expect(await same(scene, ['board-a', 'board-b'])).toEqual([ok('board-a', ...both), ok('board-b', 'offline-ticks: waiting')]);
    expect(await same(scene, ['board-b', 'board-a'])).toEqual([ok('board-b', 'offline-ticks: waiting'), ok('board-a', ...both)]);
  });

  it('a newer version that changed a board\'s heist, the one behind it, or both, with one board open or two', async () => {
    const both = ['live-updates: waiting', 'offline-ticks: waiting'];
    expect(await same({ boards: { 'board-a': ['live-updates'] }, changed: ['live-updates', 'offline-ticks'] }, ['board-a'])).toEqual([ok('board-a', ...both)]);
    const two: Scene = { boards: { 'board-a': ['live-updates'], 'board-b': ['offline-ticks'] }, changed: ['live-updates'] };
    expect(await same(two, ['board-b', 'board-a'])).toEqual([ok('board-b', ...both), ok('board-a', ...both)]);
    expect(await same(two, ['board-a', 'board-b'])).toEqual([ok('board-a', ...both), ok('board-b', 'offline-ticks: waiting')]);
  });

  it('a board that releases heists never handed over, one of them another board\'s too', async () => {
    const scene: Scene = { boards: { 'board-a': ['live-updates', 'offline-ticks'], 'board-b': ['live-updates'] }, first: ['shared-list'] };
    const both = ['live-updates: waiting', 'offline-ticks: waiting'];
    expect(await same(scene, ['board-a', 'board-b'])).toEqual([ok('board-a', ...both), ok('board-b', ...both)]);
  });

  it('a released heist that has started, with one queued behind it that the board releases too', async () => {
    const scene: Scene = { boards: { 'board-a': ['shared-list', 'live-updates'] }, started: ['shared-list'] };
    const real = await same(scene, ['board-a']);
    expect(real).toMatchObject([{ offered: true }]);
  });
});

describe('the mock agree press against GC (#808)', () => {
  /** One press at the mock, its refusal included. */
  const attempt = async (method: 'POST', path: string, body: unknown): Promise<{ readonly status: number; readonly body: Record<string, unknown> }> => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const keyPaths = (value: unknown, prefix = ''): string[] => {
    if (Array.isArray(value)) return value.flatMap((item) => keyPaths(item, `${prefix}[]`));
    if (value === null || typeof value !== 'object') return [];
    return Object.keys(value).flatMap((key) => {
      const path = prefix === '' ? key : `${prefix}.${key}`;
      return [path, ...keyPaths((value as Record<string, unknown>)[key], path)];
    });
  };
  const pathsOf = (value: unknown): readonly string[] => [...new Set(keyPaths(value))].sort();
  const withoutStatus = (value: Record<string, unknown>): Record<string, unknown> => {
    const { status: _status, ...rest } = value;
    return rest;
  };

  /** The same Pantry Pal on both sides: the mock's plan through its turns,
   * and GC's ledger given the mock's own cards and each version the mock
   * wrote, in the order it wrote them, so both judge one state. With
   * `answered`, both cards are answered on both sides and the mock draws
   * them in with a turn that does not say "agree". */
  async function mirrored(answered: boolean) {
    const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
    const mockId = plan.id;
    const turn = async (text: string): Promise<void> => {
      await call('POST', `/api/plans/${mockId}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${mockId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.');
    await turn('Go on.');
    const h = await handoffFixture({ status: true });
    const realId = h.ledger.createPlan({ name: 'Pantry Pal', repo: REPO }, (name) => name === REPO).id;
    const read = await call<{ questions: { key: string; card: Record<string, unknown> }[] }>('GET', `/api/plans/${mockId}`);
    h.ledger.askPlanQuestions(realId, read.questions.map((question) => ({
      key: question.key, ...Object.fromEntries(Object.entries(question.card).filter(([, value]) => value !== null)),
    })));
    let replayed = 0;
    const replay = async (): Promise<void> => {
      const { revisions } = await call<{ revisions: { revision: number }[] }>('GET', `/api/plans/${mockId}/blueprint/revisions`);
      for (const { revision } of revisions.filter((item) => item.revision > replayed)) {
        const { blueprint } = await call<{ blueprint: { document: unknown } }>('GET', `/api/plans/${mockId}/blueprint/${revision}`);
        h.ledger.recordPlanBlueprint(realId, { document: blueprint.document });
        replayed = revision;
      }
    };
    await replay();
    if (answered) {
      for (const { key } of read.questions) {
        await call('POST', `/api/plans/${mockId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
        h.ledger.answerPlanQuestion(realId, key, { answer: { kind: 'your-call' }, cardRevision: 1 });
      }
      await turn('Draw those in, please.');
      await replay();
    }
    const mockView = (await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${mockId}/build`)).build;
    const realView = await h.buildView(realId) as unknown as Record<string, unknown>;
    // One state: the same version, shape and build plan on both sides.
    expect([realView['revision'], realView['shape'], realView['sha256']]).toEqual([mockView['revision'], mockView['shape'], mockView['sha256']]);
    return { h, mockId, realId, mockView, realView };
  }

  /** The summary's `agreeable` on each side (#808 A3), as the plans list
   * and the build view's status send it. */
  async function agreeable(h: HandoffFixture, mockId: string, realId: string): Promise<{ readonly mock: readonly unknown[]; readonly real: readonly unknown[] }> {
    type Listed = { plans: { id: string; build: { agreeable?: boolean } | null }[] };
    const listed = (plans: Listed['plans'], id: string): unknown => plans.find((item) => item.id === id)?.build?.agreeable;
    const summary = (view: Record<string, unknown>): unknown => (view['status'] as { summary: { agreeable?: boolean } } | null)?.summary.agreeable;
    const mockList = await call<Listed>('GET', '/api/plans');
    const realList = await h.call('GET', '/api/plans');
    const mockView = (await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${mockId}/build`)).build;
    const realView = await h.buildView(realId) as unknown as Record<string, unknown>;
    return {
      mock: [listed(mockList.plans, mockId), summary(mockView), (mockView['agree'] as { ready: boolean } | null)?.ready ?? false],
      real: [listed((realList.body as unknown as Listed).plans, realId), summary(realView), (realView['agree'] as { ready: boolean } | null)?.ready ?? false],
    };
  }
  const press = (view: Record<string, unknown>): Record<string, unknown> => ({ surface: 'plan-room', revision: view['revision'], sha256: view['sha256'] });

  /** GC's own planner on the real side, her session a stand-in: each turn
   * says what the mock's says when it writes nothing, and, when told to,
   * reads the plan and sends the Blueprint again as it is first. */
  function gcPlanner(h: HandoffFixture, planId: string) {
    let sendsAgain = false;
    const listeners = new Set<RuntimeEventListener>();
    const session = {
      id: 'margo-parity',
      subscribe: (listener: RuntimeEventListener): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
      promptWithVerdict: async (): Promise<PromptTurnVerdict> => {
        if (sendsAgain) {
          const view = h.ledger.plannerReadsPlan(planId);
          if (view.blueprint?.format === 2) h.ledger.recordPlanBlueprint(planId, { document: view.blueprint.document });
        }
        for (const listener of [...listeners]) listener({ type: 'text_delta', delta: 'I have read the plan as it stands.' });
        return { ok: true, error: null };
      },
      endBackgroundWait: async (): Promise<void> => {},
    };
    const planner = createPlanner({
      ledger: h.ledger, bus: h.bus,
      slot: { ensure: async () => session as unknown as AgentHandle },
      ops: () => ({ baseUrl: 'http://127.0.0.1:7665', configPath: 'config.toml' }),
    });
    return { planner, sendsAgain: (on: boolean): void => { sendsAgain = on; } };
  }

  it('says as GC does whether a draft can be agreed: a card waiting, in the same words, and the same refusal of the press', async () => {
    const { h, mockId, realId, mockView, realView } = await mirrored(false);
    expect(mockView['shape']).toBe('drafting');
    expect(realView['agree']).toMatchObject({ ready: false, words: expect.stringContaining('wait for your answers: answer them, then agree the Blueprint.') });
    expect(mockView['agree']).toEqual(realView['agree']);
    expect(pathsOf(withoutStatus(mockView))).toEqual(pathsOf(withoutStatus(realView)));
    const mockRefusal = await attempt('POST', `/api/plans/${mockId}/blueprint/agree`, press(mockView));
    const realRefusal = await h.call('POST', `/api/plans/${realId}/blueprint/agree`, press(realView));
    expect(realRefusal).toEqual({ status: 409, body: { error: 'agree_cards_waiting', detail: (realView['agree'] as { words: string }).words } });
    expect(mockRefusal).toEqual(realRefusal);
    // The summary says what the view says, on the plans list too.
    const sides = await agreeable(h, mockId, realId);
    expect(sides.real).toEqual([false, false, false]);
    expect(sides.mock).toEqual(sides.real);
  });

  it('agrees a ready draft as GC does: the same view, the same reply, the same line in the conversation, and the same answer to a second press', async () => {
    const { h, mockId, realId, mockView, realView } = await mirrored(true);
    expect(realView['agree']).toEqual({ ready: true, words: null });
    expect(mockView['agree']).toEqual(realView['agree']);
    expect(pathsOf(withoutStatus(mockView))).toEqual(pathsOf(withoutStatus(realView)));
    const ready = await agreeable(h, mockId, realId);
    expect(ready.real).toEqual([true, true, true]);
    expect(ready.mock).toEqual(ready.real);
    const mockAgreed = await attempt('POST', `/api/plans/${mockId}/blueprint/agree`, press(mockView));
    const realAgreed = await h.call('POST', `/api/plans/${realId}/blueprint/agree`, press(realView));
    expect(realAgreed).toEqual({ status: 200, body: { revision: (realView['revision'] as number) + 1 } });
    expect(mockAgreed).toEqual(realAgreed);
    const notice = (messages: readonly { author: string; body: string }[]): string | undefined => messages.filter((message) => message.author === 'notice').at(-1)?.body;
    const mockMessages = await call<{ messages: { author: string; body: string }[] }>('GET', `/api/plans/${mockId}/messages`);
    expect(notice(mockMessages.messages)).toBe(notice(h.ledger.listPlanMessages(realId)));
    expect(await attempt('POST', `/api/plans/${mockId}/blueprint/agree`, press(mockView))).toEqual(await h.call('POST', `/api/plans/${realId}/blueprint/agree`, press(realView)));
    const mockAfter = (await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${mockId}/build`)).build;
    const realAfter = await h.buildView(realId) as unknown as Record<string, unknown>;
    expect([mockAfter['revision'], mockAfter['shape'], mockAfter['agree']]).toEqual([realAfter['revision'], realAfter['shape'], realAfter['agree']]);
    expect(realAfter['agree']).toBeNull();
    const agreed = await agreeable(h, mockId, realId);
    expect(agreed.real).toEqual([false, false, false]);
    expect(agreed.mock).toEqual(agreed.real);
  });

  it('holds back a draft drawn before the owner\'s answers as GC does: agree_answers_since in the view and the press, the same code and words, and agreeable false (#808 A2)', async () => {
    const { h, mockId, realId, mockView: drawn } = await mirrored(false);
    // Her turn on the answers fails before she writes anything, so the
    // draft stays the one drawn before them, as GC's does until she wakes.
    await call('POST', '/__plan-turn-fail');
    const { questions } = await call<{ questions: { key: string }[] }>('GET', `/api/plans/${mockId}`);
    for (const { key } of questions) {
      await call('POST', `/api/plans/${mockId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
      h.ledger.answerPlanQuestion(realId, key, { answer: { kind: 'your-call' }, cardRevision: 1 });
    }
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${mockId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    const mockView = (await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${mockId}/build`)).build;
    const realView = await h.buildView(realId) as unknown as Record<string, unknown>;
    expect([mockView['revision'], realView['revision']]).toEqual([drawn['revision'], drawn['revision']]);
    // Its steps still wait on those cards, so it must be drawn again too,
    // but the owner is told only to agree the version Margo writes next.
    expect(realView['agree']).toEqual({ ready: false, words: `Version ${String(drawn['revision'])} of Pantry Pal was drawn before your answers to “Where does the list live?” and “How do you two sign in?”: agree the next version Margo writes from them.` });
    expect(mockView['agree']).toEqual(realView['agree']);
    const mockRefusal = await attempt('POST', `/api/plans/${mockId}/blueprint/agree`, press(mockView));
    const realRefusal = await h.call('POST', `/api/plans/${realId}/blueprint/agree`, press(realView));
    expect(realRefusal).toEqual({ status: 409, body: { error: 'agree_answers_since', detail: (realView['agree'] as { words: string }).words } });
    expect(mockRefusal).toEqual(realRefusal);
    const sides = await agreeable(h, mockId, realId);
    expect(sides.real).toEqual([false, false, false]);
    expect(sides.mock).toEqual(sides.real);
  });

  it('owes Margo an answer that alone holds the draft as GC does: the same owed count, the same turns that follow and limit notice, and a Blueprint sent again unchanged clears it in both (#808 A6)', async () => {
    const { h, mockId, realId, mockView: drawn } = await mirrored(true);
    const gc = gcPlanner(h, realId);
    type Talk = { messages: { id: number; author: string; body: string }[]; owed: number; owedAnswers: number };
    const talk = async (): Promise<{ readonly mock: Talk; readonly real: Talk }> => ({
      mock: await call<Talk>('GET', `/api/plans/${mockId}/messages`),
      real: (await h.call('GET', `/api/plans/${realId}/messages`)).body as unknown as Talk,
    });
    const owing = (side: Talk): readonly number[] => [side.owed, side.owedAnswers];
    const idle = async (): Promise<void> => {
      await gc.planner.idle();
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${mockId}/messages`)).turn.state, { timeout: 10_000 }).toBe('idle');
    };
    try {
      // GC's side has run no turn of hers: one reads the answers the mock's
      // turn drew from and sends the same version again, so both start even.
      gc.sendsAgain(true);
      gc.planner.retry(realId);
      await idle();
      const start = await talk();
      expect(owing(start.real)).toEqual([0, 0]);
      expect(owing(start.mock)).toEqual(owing(start.real));
      // Her turns read the plan and write nothing; the owner changes an
      // answer, no card waits, so she wakes at once on both sides.
      await call('POST', '/__plan-write-nothing?on=1');
      gc.sendsAgain(false);
      const { questions } = await call<{ questions: { key: string; card: { question: string } }[] }>('GET', `/api/plans/${mockId}`);
      const signIn = questions.find((question) => question.card.question === 'How do you two sign in?')!.key;
      const changed = { answer: { kind: 'change', text: 'A four-digit code.' }, cardRevision: 1 };
      await call('POST', `/api/plans/${mockId}/questions/${signIn}/answer`, changed);
      h.ledger.answerPlanQuestion(realId, signIn, changed);
      const limit = 'Margo has not drawn your latest answer into the plan yet. Try again when you are ready.';
      await expect.poll(async () => (await call<Talk>('GET', `/api/plans/${mockId}/messages`)).messages.some((message) => message.body === limit), { timeout: 10_000 }).toBe(true);
      await idle();
      const held = await talk();
      const since = (side: Talk, from: Talk): readonly (readonly string[])[] => side.messages.filter((message) => message.id > (from.messages.at(-1)?.id ?? 0)).map((message) => [message.author, message.body]);
      // Her wake and the two turns that follow by themselves, then the notice.
      const read = ['planner', 'I have read the plan as it stands.'];
      expect(since(held.real, start.real)).toEqual([read, read, read, ['notice', limit]]);
      expect(since(held.mock, start.mock)).toEqual(since(held.real, start.real));
      // Still owed (the page's retry row), and the draft held in one way.
      expect(owing(held.real)).toEqual([0, 1]);
      expect(owing(held.mock)).toEqual(owing(held.real));
      const mockHeld = (await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${mockId}/build`)).build;
      const realHeld = await h.buildView(realId) as unknown as Record<string, unknown>;
      expect(realHeld['agree']).toEqual({ ready: false, words: `Version ${String(drawn['revision'])} of Pantry Pal was drawn before your answer to “How do you two sign in?”: agree the next version Margo writes from it.` });
      expect([mockHeld['revision'], mockHeld['agree']]).toEqual([realHeld['revision'], realHeld['agree']]);
      const heldSides = await agreeable(h, mockId, realId);
      expect(heldSides.real).toEqual([false, false, false]);
      expect(heldSides.mock).toEqual(heldSides.real);
      // Asked again, she sends the same Blueprint again: drawn from the
      // answer now, on the same version, and nothing is owed.
      await call('POST', '/__plan-write-nothing?on=0');
      gc.sendsAgain(true);
      await call('POST', `/api/plans/${mockId}/messages/retry`);
      gc.planner.retry(realId);
      await idle();
      const cleared = await talk();
      expect(owing(cleared.real)).toEqual([0, 0]);
      expect(owing(cleared.mock)).toEqual(owing(cleared.real));
      const mockAfter = (await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${mockId}/build`)).build;
      const realAfter = await h.buildView(realId) as unknown as Record<string, unknown>;
      expect([realAfter['revision'], realAfter['agree']]).toEqual([drawn['revision'], { ready: true, words: null }]);
      expect([mockAfter['revision'], mockAfter['agree']]).toEqual([realAfter['revision'], realAfter['agree']]);
      const readySides = await agreeable(h, mockId, realId);
      expect(readySides.real).toEqual([true, true, true]);
      expect(readySides.mock).toEqual(readySides.real);
    } finally {
      gc.planner.dispose();
    }
  });

  it('leaves another plan\'s turn out of the view and the summary as GC does, and refuses the press naming the plan whose turn it is, in the same words (#808 A1)', async () => {
    const { h, mockId, realId, mockView, realView } = await mirrored(true);
    const { plan: garden } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Garden' });
    await call('POST', '/__plan-turn-hold');
    await call('POST', `/api/plans/${garden.id}/messages`, { text: 'A garden app.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${garden.id}/messages`)).turn.state, { timeout: 5_000 }).toBe('thinking');
    h.turn.busy = h.ledger.createPlan({ name: 'Garden' }, () => false).id;
    try {
      const sides = await agreeable(h, mockId, realId);
      expect(sides.real).toEqual([true, true, true]);
      expect(sides.mock).toEqual(sides.real);
      const mockNow = (await call<{ build: Record<string, unknown> }>('GET', `/api/plans/${mockId}/build`)).build;
      expect(mockNow['agree']).toEqual((await h.buildView(realId)).agree);
      const mockRefusal = await attempt('POST', `/api/plans/${mockId}/blueprint/agree`, press(mockView));
      const realRefusal = await h.call('POST', `/api/plans/${realId}/blueprint/agree`, press(realView));
      expect(realRefusal).toMatchObject({ status: 409, body: { error: 'planner_working', detail: 'Margo is working on Garden right now. Agree once she has finished, so the Blueprint you agree is the one you read.' } });
      expect(mockRefusal).toEqual(realRefusal);
    } finally {
      h.turn.busy = null;
      await call('POST', '/__plan-turn-release');
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${garden.id}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    }
  });
});

describe('the mock new-repository check against GC\'s (parity)', () => {
  it('answers as GC does, word for word: no organisations, an organisation chosen, an owner GC doesn\'t offer (#805)', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'gc-mock-parity-repo-')));
    try {
      const workspace = join(root, 'workspace');
      mkdirSync(workspace);
      const real = (orgs: readonly string[]) => {
        const host = fakeCodeHost(join(root, String(orgs.length)), { 'github.com': { ...defaultSite('gh', 'mona'), orgs: orgs.map((org, index) => fakeOrg(org, index + 1)) } });
        const service = createNewRepoService({
          workspaceRoot: workspace, managedRepos: () => [], gh: host.gh, glab: host.glab, git: host.git,
          configProblem: () => null, addToConfig: () => ({ status: 'listed' }), manage: () => {},
        });
        return { host, check: (owner?: string) => service.check({ planId: 'plan-0123456789ab', planName: 'Pantry Pal', name: 'pantry-pal', ...(owner === undefined ? {} : { owner }) }) };
      };
      const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
      await call('POST', '/__plan-new-repo');
      const mock = async (owner?: string): Promise<unknown> => (await call<{ check: unknown }>('GET', `/api/plans/${plan.id}/build/repository?name=pantry-pal${owner === undefined ? '' : `&owner=${owner}`}`)).check;
      for (const dir of ['0', '1']) mkdirSync(join(root, dir));
      const none = real([]);
      expect(await mock(), 'no organisations').toEqual(await none.check());
      await call('POST', '/__plan-new-repo-owners?orgs=octo-org');
      const some = real(['octo-org']);
      expect(await mock('octo-org'), 'an organisation chosen').toEqual(await some.check('octo-org'));
      expect(await mock('evil-org'), 'an owner GC doesn\'t offer').toEqual(await some.check('evil-org'));
      assertNoRealHost(none.host);
      assertNoRealHost(some.host);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
