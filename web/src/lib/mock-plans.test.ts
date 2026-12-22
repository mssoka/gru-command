import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { parseBlueprintDocument, type BlueprintCardRef, type BlueprintDocument } from '../../../src/plans/blueprint-doc.js';
import { AGREE_WORDS, BUILD_REFUSAL_WORDS } from '../../../src/plans/build-rules.js';
import { MOCK_CLIP_BASE64, MOCK_STILL_BASE64 } from '../../mock/plan-pictures.js';
import { PlanStreamParser, type PlanFilmRunJson, type PlanHelperRunJson, type PlanNoteJson, type PlanPictureJson, type PlanResearchRunJson, type PlanStreamEventJson } from './plan-client.js';

/**
 * The mock's scripted planner (web/mock/plans.ts, dev tooling) behaves like
 * the real one where the Plan room page and its e2e depend on it: she writes
 * the Blueprint and her cards while she is still thinking, so `plan` events
 * arrive mid-turn, and the e2e's hold and release never lose a release.
 */

const TOKEN = 'mock-plans-test-token';
// Her words come 1 ms apart instead of 40: the order, not the pace, is tested.
process.env['GRU_MOCK_PLAN_DELTA_MS'] = '1';
// Challenge's readers read for 20 ms.
process.env['GRU_MOCK_CHALLENGE_MS'] = '20';
process.env['GRU_MOCK_CHALLENGE_GAP_MS'] = '20';
process.env['GRU_MOCK_CHALLENGE_STOP_MS'] = '20';
process.env['GRU_MOCK_RESEARCH_MS'] = '20';
process.env['GRU_MOCK_RESEARCH_GAP_MS'] = '10';
process.env['GRU_MOCK_RESEARCH_STOP_MS'] = '20';
process.env['GRU_MOCK_FILM_MS'] = '20';
process.env['GRU_MOCK_FILM_STOP_MS'] = '20';
const { MockBuildStateError, handleMockJobPlanConflict, handlePlanRequest, listPlanSummaries, pausePlanTurn, planControl, resetPlans } = await import('../../mock/plans.js');

let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    try {
      if (handleMockJobPlanConflict(req, res, url, TOKEN)) return;
      if (req.method === 'POST' && planControl(url.pathname, url.searchParams)) {
        req.resume();
        res.end('{}');
        return;
      }
    } catch (error) {
      // As the mock server answers it.
      if (!(error instanceof MockBuildStateError)) throw error;
      res.statusCode = 409;
      res.end(JSON.stringify({ error: error.message }));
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

async function startPlan(): Promise<string> {
  const { plan } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Pantry Pal' });
  return plan.id;
}

async function agreedPlan(): Promise<string> {
  const planId = await startPlan();
  const read = async (): Promise<{ blueprint: { revision: number } | null }> => call('GET', `/api/plans/${planId}`);
  const settle = async (): Promise<void> => {
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
  };
  const turn = async (text: string, revision: number): Promise<void> => {
    await call('POST', `/api/plans/${planId}/messages`, { text });
    await expect.poll(async () => (await read()).blueprint?.revision, { timeout: 5_000 }).toBe(revision);
    await settle();
  };
  await turn('A household app.', 1);
  await turn('Go on.', 2);
  for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
  await turn('Yes, I agree.', 3);
  await call('POST', '/__plan-build-repo?name=pantry-pal');
  return planId;
}

async function approveAll(planId: string): Promise<void> {
  type Build = { revision: number; sha256: string };
  const build = await call<{ build: Build }>('GET', `/api/plans/${planId}/build`);
  await call('POST', `/api/plans/${planId}/build/approve`, {
    surface: 'plan-room', revision: build.build.revision, sha256: build.build.sha256,
    selected: ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'], blueprintFile: true,
  });
}

interface Conversation {
  readonly messages: readonly { readonly author: string }[];
  readonly turn: { readonly state: string; readonly partial: string };
  readonly owed: number;
  readonly owedAnswers: number;
}

/** Reads the plan's stream into a list of event names, deltas folded. */
function listen(planId: string): { readonly seen: string[]; readonly stop: () => void } {
  const seen: string[] = [];
  const controller = new AbortController();
  const parser = new PlanStreamParser();
  const name = (event: PlanStreamEventJson): string => (event.type === 'turn' ? `turn:${event.state}` : event.type);
  void fetch(`${base}/api/plans/${planId}/stream`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: controller.signal })
    .then(async (response) => {
      const decoder = new TextDecoder();
      const reader = response.body!.getReader();
      for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
        for (const event of parser.push(decoder.decode(chunk.value, { stream: true }))) {
          if (event.type !== 'delta' || seen.at(-1) !== 'delta') seen.push(name(event));
        }
      }
    })
    .catch(() => undefined);
  return { seen, stop: () => controller.abort() };
}

describe('the mock planner (#693)', () => {
  it('writes the Blueprint and her cards while she is still thinking, then records her reply at the end', async () => {
    const planId = await startPlan();
    const stream = listen(planId);
    await expect.poll(() => stream.seen).toEqual(['turn:idle']);
    await call('POST', '/__plan-turn-hold');
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    // Held after her last word: her writes are in, her reply is not, and she is thinking.
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.partial, { timeout: 5_000 }).toMatch(/your deck\.$/u);
    const view = await call<{ blueprint: { revision: number } | null; questions: readonly unknown[] }>('GET', `/api/plans/${planId}`);
    expect(view.blueprint?.revision).toBe(1);
    expect(view.questions).toHaveLength(2);
    const held = await call<Conversation>('GET', `/api/plans/${planId}/messages`);
    expect(held.turn.state).toBe('thinking');
    expect(held.messages.map((message) => message.author)).toEqual(['owner']);
    await call('POST', '/__plan-turn-release');
    await expect.poll(() => stream.seen.at(-1), { timeout: 5_000 }).toBe('turn:idle');
    stream.stop();
    // The owner's message, then her turn: working talk, a tool, her writes
    // (`plan` while thinking), her reply, and `plan` for the recorded reply
    // before the turn ends.
    expect(stream.seen).toEqual(['turn:idle', 'plan', 'turn:thinking', 'delta', 'tool', 'plan', 'delta', 'plan', 'turn:idle']);
  });

  it('writes Pantry Pal as a document GC itself would take, keeps its revisions, and takes keeps and stars as GC does', async () => {
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    const first = await call<{ blueprint: { format: number; document: BlueprintDocument }; questions: readonly BlueprintCardRef[]; marks: readonly unknown[] }>('GET', `/api/plans/${planId}`);
    expect([first.blueprint.format, first.marks]).toEqual([2, []]);
    // What the mock wrote is what the real parser keeps, unchanged.
    expect(parseBlueprintDocument(first.blueprint.document, { previous: null, cards: first.questions })).toEqual(first.blueprint.document);
    expect(first.blueprint.document.flow?.steps.filter((step) => step.unsure !== null).map((step) => step.unsure)).toEqual(['sign-in', 'data-storage']);
    expect(first.blueprint.document.sections.what).toContain('A household app that knows what is in the pantry.');

    const kept = await call<{ mark: { kind: string; text: string } }>('POST', `/api/plans/${planId}/assumptions/sync-speed/keep`, { revision: 1 });
    expect(kept.mark).toMatchObject({ kind: 'kept', text: 'Within a minute is fast enough; it need not be instant.' });
    await call('POST', `/api/plans/${planId}/ideas/recipes/star`, { starred: true });
    expect((await call<{ marks: readonly { key: string }[] }>('GET', `/api/plans/${planId}`)).marks.map((mark) => mark.key)).toEqual(['sync-speed', 'recipes']);
    expect(await call('POST', `/api/plans/${planId}/ideas/recipes/star`, { starred: false })).toEqual({ mark: null });

    await call('POST', `/api/plans/${planId}/messages`, { text: 'Scan barcodes.', about: { kind: 'step', key: 'add', intent: 'change', revision: 1 } });
    await expect.poll(async () => (await call<{ blueprint: { revision: number } }>('GET', `/api/plans/${planId}`)).blueprint.revision, { timeout: 5_000 }).toBe(2);
    expect(await call('GET', `/api/plans/${planId}/blueprint/revisions`)).toEqual({ revisions: [
      { revision: 1, createdAt: expect.any(String), format: 2 },
      { revision: 2, createdAt: expect.any(String), format: 2 },
    ] });
    const messages = await call<{ messages: readonly { about: unknown }[] }>('GET', `/api/plans/${planId}/messages`);
    expect(messages.messages.map((message) => message.about)).toContainEqual({ kind: 'step', key: 'add', intent: 'change', revision: 1 });
    // The mock refuses what GC refuses, with GC's codes.
    const refused = async (method: 'GET' | 'POST', path: string, body?: unknown) => {
      const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return [response.status, ((await response.json()) as { error: string }).error];
    };
    expect(await refused('GET', `/api/plans/${planId}/blueprint/3`)).toEqual([404, 'blueprint_not_found']);
    expect(await refused('POST', `/api/plans/${planId}/assumptions/nothing/keep`, { revision: 2 })).toEqual([400, 'plan_invalid']);
    expect(await refused('POST', `/api/plans/${planId}/ideas/nothing/star`, { starred: true })).toEqual([409, 'blueprint_changed']);
  });

  it('says which answers changed since the revision was drawn, lists each plan\'s shape and longest wait, and lapses a keep her rewording ends, as GC does', async () => {
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    type View = { questions: readonly { key: string; changedSinceBlueprint: boolean; askedAt: string }[]; marks: readonly { key: string }[]; blueprint: { revision: number } };
    const changed = async (): Promise<[string, boolean][]> =>
      (await call<View>('GET', `/api/plans/${planId}`)).questions.map((question) => [question.key, question.changedSinceBlueprint]);
    expect(await changed()).toEqual([['data-storage', false], ['sign-in', false]]);
    const { plans } = await call<{ plans: readonly { id: string; shape: string | null; oldestWaitingAt: string | null }[] }>('GET', '/api/plans');
    const [first, second] = (await call<View>('GET', `/api/plans/${planId}`)).questions.map((question) => question.askedAt);
    // Asked one after the other: the longest wait is the first card's.
    expect(first! < second!).toBe(true);
    expect(plans.find((plan) => plan.id === planId)).toMatchObject({ shape: 'drafting', oldestWaitingAt: first });
    // The board's mock reads the same list.
    expect(listPlanSummaries()).toEqual(plans);
    // She drew revision 1 before the owner answered: the answer is news to it.
    await call('POST', `/api/plans/${planId}/questions/data-storage/answer`, { answer: { kind: 'option', optionId: 'local' }, cardRevision: 1 });
    expect(await changed()).toEqual([['data-storage', true], ['sign-in', false]]);
    await call('POST', `/api/plans/${planId}/assumptions/sync-speed/keep`, { revision: 1 });
    await call('POST', `/api/plans/${planId}/messages`, { text: 'Ten seconds at most.', about: { kind: 'assumption', key: 'sync-speed', intent: 'change', revision: 1 } });
    await expect.poll(async () => (await call<View>('GET', `/api/plans/${planId}`)).blueprint.revision, { timeout: 5_000 }).toBe(2);
    // Her next revision read the answer, and reworded the kept assumption: the keep lapsed.
    expect(await changed()).toEqual([['data-storage', false], ['sign-in', false]]);
    expect((await call<View>('GET', `/api/plans/${planId}`)).marks).toEqual([]);
  });

  it('draws from what she read: an answer given before her read is drawn in, one given after it is drawn as decided and reads as changed since, as GC decides', async () => {
    type View = { questions: readonly { key: string; changedSinceBlueprint: boolean }[]; blueprint: { revision: number; document: BlueprintDocument } };
    const read = async (): Promise<View> => call<View>('GET', `/api/plans/${planId}`);
    const step = async (id: string) => (await read()).blueprint.document.flow?.steps.find((entry) => entry.id === id);
    const idle = async (revision: number) => {
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
      expect((await read()).blueprint.revision).toBe(revision);
    };
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app.' });
    await idle(1);

    // Answered while her turn began, before her read: she draws the dashed step as decided.
    const beforeRead = pausePlanTurn('read');
    await call('POST', `/api/plans/${planId}/messages`, { text: 'Go on.' });
    await beforeRead.reached;
    await call('POST', `/api/plans/${planId}/questions/sign-in/answer`, { answer: { kind: 'keep' }, cardRevision: 1 });
    beforeRead.release();
    await idle(2);
    expect(await step('add')).toMatchObject({ unsure: null, decidedBy: ['sign-in'] });
    expect((await read()).questions.map((question) => [question.key, question.changedSinceBlueprint])).toEqual([['data-storage', false], ['sign-in', false]]);
    // The owner changes it after: the step was drawn from the older answer.
    await call('POST', `/api/plans/${planId}/questions/sign-in/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    expect((await read()).questions.map((question) => [question.key, question.changedSinceBlueprint])).toEqual([['data-storage', false], ['sign-in', true]]);

    // Answered after her read, before her write: a dashed step names only a
    // card that waits, so it is drawn as decided; the answer then wakes a
    // following turn that reads it, so she knows it and the flag clears with
    // no new revision needed.
    const afterRead = pausePlanTurn('write');
    await call('POST', `/api/plans/${planId}/messages`, { text: 'And the list?' });
    await afterRead.reached;
    await call('POST', `/api/plans/${planId}/questions/data-storage/answer`, { answer: { kind: 'option', optionId: 'local' }, cardRevision: 1 });
    afterRead.release();
    await idle(3);
    expect(await step('save')).toMatchObject({ unsure: null, decidedBy: ['data-storage'] });
    expect((await read()).questions.map((question) => [question.key, question.changedSinceBlueprint])).toEqual([['data-storage', false], ['sign-in', false]]);
  });

  it('drafts the build plan from her second turn, and writes the Blueprint agreed only once no card waits and the owner says they agree', async () => {
    type View = { questions: readonly BlueprintCardRef[]; blueprint: { revision: number; document: BlueprintDocument } };
    const read = async (): Promise<View> => call<View>('GET', `/api/plans/${planId}`);
    const turn = async (text: string, revision: number): Promise<BlueprintDocument> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await read()).blueprint?.revision, { timeout: 5_000 }).toBe(revision);
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
      return (await read()).blueprint.document;
    };
    type Summary = { id: string; build: { total: number; started: boolean; agreeable?: boolean } | null };
    const summary = async (): Promise<Summary['build'] | undefined> =>
      (await call<{ plans: readonly Summary[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === planId)?.build;
    const planId = await startPlan();
    expect((await turn('A household app.', 1)).build).toBeNull();
    // The plans list says how its build goes, as GC does: null with no build plan.
    expect(await summary()).toBeNull();
    const second = await turn('I agree with all of it.', 2);
    // Cards wait, so the draft can't be agreed yet: `agreeable` says no (#808 A3).
    expect(await summary()).toEqual({ total: 5, merged: 0, ready: 0, failed: 0, held: 0, started: false, unreadable: false, approvable: false, agreeable: false });
    // Cards still wait: a draft, whatever the owner says.
    expect([second.shape, second.build?.heists.map((heist) => heist.key)]).toEqual(['drafting', ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks']]);
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    expect((await turn('Looks right.', 3)).shape).toBe('drafting');
    // Version 3 drawn from the answers, nothing waiting: the owner can agree it.
    expect((await summary())?.agreeable).toBe(true);
    const agreed = await turn('Yes, I agree.', 4);
    expect(agreed.shape).toBe('agreed');
    expect((await summary())?.agreeable).toBe(false);
    const view = await read();
    expect(parseBlueprintDocument(agreed, { previous: null, cards: view.questions })).toEqual(agreed);
    // Approved: started, on the plans list and so on the board.
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    const build = await call<{ build: { revision: number; sha256: string } }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: build.build.revision, sha256: build.build.sha256, selected: ['shared-list'], blueprintFile: true });
    expect(await summary()).toMatchObject({ total: 5, started: true });
    expect(listPlanSummaries().find((plan) => plan.id === planId)?.build).toMatchObject({ started: true });
  });

  it('shows an open conflict card, starts a Margo turn from its answer, writes version N+1 with decidedBy, and names the version ready for FOR YOU', async () => {
    type View = { blueprint: { revision: number; document: BlueprintDocument } | null; questions: readonly { key: string; status: string; changedSinceBlueprint: boolean; card: { kind: string; conflict?: { part: string; label: string; planSays: string; turnedOut: string | null; buildable: boolean | null } } }[] };
    const read = async (): Promise<View> => call<View>('GET', `/api/plans/${planId}`);
    const settle = async (): Promise<void> => {
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    const turn = async (text: string, revision: number): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await read()).blueprint?.revision, { timeout: 5_000 }).toBe(revision);
      await settle();
    };
    const planId = await startPlan();
    await turn('A household app.', 1);
    await turn('Go on.', 2);
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.', 3);
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    await call('POST', `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add&turnedOut=The%20library%20reads%20QR%20codes%20only.&recommendation=Scanning%20cannot%20be%20built.`);
    await call('POST', `/__plan-conflict?plan=${planId}&key=conflict-r4&part=requirement-R4&label=R4&heistKey=offline-ticks&heistTitle=Offline%20ticks`);
    const view = await read();
    const card = view.questions.find((question) => question.key === 'conflict-r3')!;
    expect(card.card).toMatchObject({
      kind: 'conflict', conflict: { part: 'requirement-R3', label: 'R3', turnedOut: 'The library reads QR codes only.', buildable: true },
      question: 'The plan and the work disagree about R3',
    });
    const listed = (await call<{ plans: readonly { id: string; openQuestions: number; shape: string; conflicts?: readonly { key: string; label: string }[]; conflictChange?: unknown }[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === planId)!;
    expect([listed.openQuestions, listed.shape, listed.conflicts?.map((conflict) => [conflict.key, conflict.label])]).toEqual([0, 'agreed', [['conflict-r3', 'R3'], ['conflict-r4', 'R4']]]);
    // Leave the plan as it is: no turn, no new version.
    await call('POST', `/api/plans/${planId}/questions/conflict-r3/answer`, { answer: { kind: 'option', optionId: 'leave' }, note: 'Keep it as written.', cardRevision: 1 });
    await expect.poll(async () => (await read()).questions.find((question) => question.key === 'conflict-r3')?.status).toBe('answered');
    expect((await read()).blueprint?.revision).toBe(3);
    expect((await read()).questions.find((question) => question.key === 'conflict-r3')?.changedSinceBlueprint).toBe(false);
    await settle();
    // Changing the plan starts a Margo turn: version 4 names the card's key
    // in decidedBy, and FOR YOU names the version and the heist.
    await call('POST', `/api/plans/${planId}/questions/conflict-r4/answer`, { answer: { kind: 'change', text: 'Ticking off stays on the shared list for now.' }, cardRevision: 1 });
    await expect.poll(async () => (await read()).blueprint?.revision, { timeout: 5_000 }).toBe(4);
    await settle();
    const after = await read();
    expect(after.questions.find((question) => question.key === 'conflict-r4')?.changedSinceBlueprint).toBe(false);
    expect(after.blueprint?.document.flow?.steps.some((step) => step.decidedBy.includes('conflict-r4'))).toBe(true);
    const ready = (await call<{ plans: readonly { id: string; conflictChange?: { revision: number; key: string; heistKey: string; heistTitle: string } }[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === planId)!;
    expect(ready.conflictChange).toEqual({ revision: 4, key: 'conflict-r4', heistKey: 'offline-ticks', heistTitle: 'Offline ticks' });
  });

  it('serves the host reason a set-up CI job never started, and hides it once the set-up is merged', async () => {
    await call('POST', '/__plan-new-repo?slow=0');
    const planId = await startPlan();
    const turn = async (text: string): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.');
    await turn('Go on.');
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.');
    const before = await call<{ build: { revision: number; sha256: string } }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: before.build.revision, sha256: before.build.sha256,
      selected: ['set-up', 'shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'], blueprintFile: true,
      repository: { name: 'pantry-pal', host: 'github.com' },
    });
    type Status = { heists: readonly { key: string; state: string; ciNote?: string | null }[] };
    const note = async (): Promise<string | null | undefined> => {
      const view = await call<{ build: { status?: Status } }>('GET', `/api/plans/${planId}/build`);
      return view.build.status?.heists.find((heist) => heist.key === 'set-up')?.ciNote;
    };
    expect(await note()).toBeUndefined();
    await call('POST', '/__plan-build-ci?reason=billing');
    expect(await note()).toContain('GitHub didn\'t start the job for mona/pantry-pal');
    await call('POST', '/__plan-build-state?key=set-up&state=merged');
    expect(await note()).toBeUndefined();

  });

  it('approves as GC\'s route does: only from the Plan page, the body exact, each heist once, the copy once, and says how each heist stands after', async () => {
    type Build = { revision: number; sha256: string; heists: readonly { key: string; handover: string }[]; blueprintFile: { path: string; current: boolean }; mergedBy: string; status?: { heists: readonly { words: string }[]; summary: { approvable: boolean } } };
    const read = async (): Promise<Build> => (await call<{ build: Build }>('GET', `/api/plans/${planId}/build`)).build;
    const approve = async (body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> => {
      const response = await fetch(`${base}/api/plans/${planId}/build/approve`, {
        method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const turn = async (text: string): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    const planId = await startPlan();
    await turn('A household app.');
    await turn('Go on.');
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.');
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    const first = await read();
    expect([first.heists.map((heist) => heist.handover), first.blueprintFile]).toEqual([['new', 'new', 'new', 'new', 'new'], { path: '.gru-command/plans/pantry-pal-00000000.md', current: false }]);
    const body = { surface: 'plan-room', revision: first.revision, sha256: first.sha256, selected: ['shared-list'], blueprintFile: true };
    expect(await approve({ ...body, surface: undefined })).toMatchObject({ status: 403, body: { error: 'build_owner_only' } });
    expect(await approve({ ...body, extra: 1 })).toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    expect(await approve({ ...body, selected: ['quick-add'] })).toMatchObject({ status: 409, body: { error: 'build_selection', detail: 'Quick add waits on Shared list and Barcode scanning: tick Shared list and Barcode scanning too, or approve them first.' } });
    // The route's words, and the copy among what it handed over.
    expect(await approve(body)).toMatchObject({ status: 200, body: {
      again: false,
      handedOver: [
        { key: 'plan.blueprint', title: 'Put the Blueprint in the repository', entryId: 'entry-blueprint-1', state: 'ready' },
        { key: 'shared-list', title: 'Shared list', entryId: 'entry-shared-list-1', state: 'ready' },
      ],
      approval: { moved: [], cancelled: [] },
      words: 'The build plan for Pantry Pal was approved. GC queued 1 heist: it can start now. A copy of the plan goes into the repository.',
    } });
    // Sent again: the same entries, nothing handed over twice.
    expect(await approve(body)).toMatchObject({ status: 200, body: {
      again: true,
      handedOver: [{ key: 'plan.blueprint', entryId: 'entry-blueprint-1' }, { key: 'shared-list', entryId: 'entry-shared-list-1' }],
      words: 'This approval of Pantry Pal went through already: nothing is handed over twice.',
    } });
    const after = await read();
    expect([after.heists.map((heist) => heist.handover), after.blueprintFile.current]).toEqual([['handed-over', 'new', 'new', 'new', 'new'], true]);
    // GC's words for each state, and "ready for you" only with something to approve.
    expect([after.status?.heists[0]?.words, after.status?.summary.approvable, after.mergedBy]).toEqual(['Queued for the next free minion', true, 'owner']);
    await call('POST', '/__plan-build-merged-by?who=gc');
    expect((await read()).mergedBy).toBe('gc');
    await call('POST', '/__plan-build-merged-by?who=owner');
    expect(await approve({ ...body, selected: ['shared-list'], blueprintFile: false })).toMatchObject({ status: 409, body: { error: 'build_selection', detail: 'Shared list is already handed over as it reads in this version: untick it.' } });
    expect(await approve({ ...body, selected: [] })).toMatchObject({ status: 409, body: { error: 'build_selection', detail: 'There is nothing to approve: every heist is handed over as it reads in this version, and the repository\'s copy is current.' } });
    // A heist that stopped is handed over again, and what waits on its entry moves with it.
    await call('POST', `/api/plans/${planId}/build/approve`, { ...body, selected: ['barcode-scanning', 'quick-add'], blueprintFile: false });
    await call('POST', '/__plan-build-state?key=shared-list&state=failed');
    expect((await read()).heists.find((heist) => heist.key === 'shared-list')).toMatchObject({ handover: 'failed', moves: ['quick-add'] });
    expect(await approve({ ...body, selected: ['shared-list'], blueprintFile: false })).toMatchObject({ status: 200, body: { handedOver: [{ key: 'quick-add' }, { key: 'shared-list' }], approval: { moved: ['quick-add'], cancelled: ['quick-add'] } } });
    // The same ticks again after one of them stopped: a new approval, handing it over again.
    await call('POST', '/__plan-build-state?key=shared-list&state=failed');
    expect(await approve({ ...body, selected: ['shared-list'], blueprintFile: false })).toMatchObject({ status: 200, body: { again: false, handedOver: [{ key: 'quick-add' }, { key: 'shared-list' }] } });
    // A note sent while Margo's turn stopped waits for her: the view names
    // it, and the approval is refused in the route's words.
    const latest = (await call<{ blueprint: { revision: number } }>('GET', `/api/plans/${planId}`)).blueprint.revision;
    await call('POST', `/api/plans/${planId}/notes`, { text: 'Scan the barcode twice?', on: { part: 'heist', key: 'quick-add', quote: null, revision: latest } });
    await call('POST', '/__plan-turn-fail');
    await call('POST', `/api/plans/${planId}/notes/send`, {});
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    const waiting = (await read() as unknown as { notesWaiting: readonly { id: string; on: string }[] }).notesWaiting;
    expect(waiting).toEqual([{ id: 'N1', on: 'the heist "quick-add" of the build plan' }]);
    const stopped = await read();
    expect(await approve({ ...body, revision: stopped.revision, sha256: stopped.sha256, selected: ['live-updates'], blueprintFile: false })).toEqual({ status: 409, body: {
      error: 'build_not_ready', detail: BUILD_REFUSAL_WORDS.notesWaiting(waiting), notes: ['N1'],
    } });
  });

  it('caps open conflict cards at four, says what waits, refuses withdrawing a conflict, and takes a conflict report from a job', async () => {
    type View = {
      blueprint: { revision: number } | null;
      questions: readonly { key: string; status: string; card: { kind: string; context: string; options: readonly unknown[]; recommendedOption: string | null; recommendation: string | null; conflict?: { proof?: { by: string; title: string; text: string }; turnedOut: string | null; buildable: boolean | null } } }[];
      waitingConflicts?: readonly { key: string; part: string; label: string }[];
    };
    const planId = await agreedPlan();
    // The default control card is GC's real fallback: unread, no pick, only Leave, with proof.
    await call('POST', `/__plan-conflict?plan=${planId}&key=conflict-fallback&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
    const view = await call<View>('GET', `/api/plans/${planId}`);
    const fallback = view.questions.find((question) => question.key === 'conflict-fallback')!;
    expect(fallback.card.context).toContain('Margo has not read this yet.');
    expect([fallback.card.recommendedOption, fallback.card.recommendation, fallback.card.conflict?.turnedOut, fallback.card.conflict?.buildable]).toEqual([null, null, null, null]);
    expect(fallback.card.options).toHaveLength(1);
    expect(fallback.card.conflict?.proof).toEqual({ by: 'minion', title: 'Quick add', text: 'src/pantry.ts:12 · the library reads QR codes only' });
    // Withdrawing a conflict is refused as the real route does.
    const withdraw = await fetch(`${base}/api/plans/${planId}/questions/conflict-fallback/withdraw`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect([withdraw.status, ((await withdraw.json()) as { error: string }).error]).toEqual([409, 'conflict_card']);
    // A job reports a conflict through the report route (mock token: the dev-only difference).
    const reported = await call<{ key: string; state: string; again: boolean }>('POST', '/api/jobs/job-quick/plan-conflict?plan=' + planId, {
      part: 'requirement-R3', says: 'Adding something takes one scan',
      instead: 'The library only reads QR codes.', proof: 'package.json:14',
    });
    expect(reported).toMatchObject({ state: 'carded', again: false });
    expect(await call<{ key: string; state: string; again: boolean }>('POST', '/api/jobs/job-quick/plan-conflict?plan=' + planId, {
      part: 'requirement-R3', says: 'Adding something takes one scan',
      instead: 'The library only reads QR codes.', proof: 'package.json:14',
    })).toMatchObject({ key: reported.key, again: true });
    // Four open cards fit; the fifth waits and the view names it in order.
    await call('POST', `/__plan-conflict?plan=${planId}&key=conflict-r4a&part=requirement-R4&label=R4`);
    await call('POST', `/__plan-conflict?plan=${planId}&key=conflict-r4b&part=requirement-R4&label=R4`);
    await call('POST', `/__plan-conflict?plan=${planId}&key=conflict-r5&part=requirement-R5&label=R5`);
    const capped = await call<View>('GET', `/api/plans/${planId}`);
    expect(capped.waitingConflicts).toMatchObject([{ key: 'conflict-r5', part: 'requirement-R5', label: 'R5' }]);
    const listed = (await call<{ plans: readonly { id: string; conflicts?: readonly { key: string }[] }[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === planId)!;
    expect(listed.conflicts).toHaveLength(4);
    expect(listed.conflicts?.some((conflict) => conflict.key === 'conflict-r5')).toBe(false);
    // Answering one leaves a place: the waiting conflict is promoted.
    await call('POST', `/api/plans/${planId}/questions/conflict-fallback/answer`, { answer: { kind: 'option', optionId: 'leave' }, cardRevision: 1 });
    const promoted = await call<View>('GET', `/api/plans/${planId}`);
    expect(promoted.waitingConflicts).toBeUndefined();
    expect(promoted.questions.some((question) => question.key === 'conflict-r5' && question.status === 'open')).toBe(true);
    // A wrong quote on an existing part+heist is refused, and a different
    // valid quote makes a new card keyed by part+words — never "already recorded".
    const wrong = await fetch(`${base}/api/jobs/job-quick/plan-conflict?plan=${planId}`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ part: 'requirement-R3', says: 'words the plan never had', instead: 'x', proof: 'p' }),
    });
    expect([wrong.status, ((await wrong.json()) as { error: string }).error]).toEqual([400, 'plan_conflict_quote']);
    const other = await call<{ key: string; state: string; again: boolean }>('POST', `/api/jobs/job-quick/plan-conflict?plan=${planId}`, {
      part: 'requirement-R3', says: 'one scan or a few typed letters',
      instead: 'Typing only.', proof: 'src/add.ts:12',
    });
    expect(other).toMatchObject({ state: 'waiting', again: false });
    expect(other.key).not.toBe(reported.key);
    const afterOther = await call<View>('GET', `/api/plans/${planId}`);
    expect(afterOther.waitingConflicts).toMatchObject([{ key: other.key }]);
  });

  it('runs the full change loop on the mock: a change answer amends the started raising heist, clears the hold, and FOR YOU stops naming it', async () => {
    type View = { blueprint: { revision: number } | null; questions: readonly { key: string; status: string; changedSinceBlueprint: boolean }[] };
    const planId = await agreedPlan();
    await approveAll(planId);
    await call('POST', '/__plan-build-state?key=shared-list&state=merged');
    await call('POST', '/__plan-build-state?key=barcode-scanning&state=merged');
    await call('POST', '/__plan-build-state?key=quick-add&state=working');
    await call('POST', `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add&turnedOut=The%20library%20reads%20QR%20codes%20only.&recommendation=Scanning%20cannot%20be%20built.`);
    await call('POST', `/__plan-conflict-held?plan=${planId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);
    await call('POST', `/api/plans/${planId}/questions/conflict-r3/answer`, { answer: { kind: 'change', text: 'Typing is enough for now.' }, cardRevision: 1 });
    await expect.poll(async () => (await call<View>('GET', `/api/plans/${planId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(4);
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    const afterAnswer = await call<View>('GET', `/api/plans/${planId}`);
    expect(afterAnswer.questions.find((question) => question.key === 'conflict-r3')).toMatchObject({ status: 'answered', changedSinceBlueprint: false });
    type Build = { revision: number; sha256: string; heists: readonly { key: string; handover: string; amend?: boolean; changes: readonly { what: string; now: string | null; before: string | null }[] }[]; status?: { heists: readonly { key: string; state: string; changed: string | null; words: string }[] } };
    const build4 = (await call<{ build: Build }>('GET', `/api/plans/${planId}/build`)).build;
    const quick4 = build4.heists.find((heist) => heist.key === 'quick-add')!;
    expect(quick4).toMatchObject({ handover: 'started', amend: true });
    expect(quick4.changes).toContainEqual({ what: 'R3 now says', now: 'Typing is enough for now.', before: 'Adding something takes one scan or a few typed letters.' });
    expect(build4.status?.heists.find((heist) => heist.key === 'quick-add')?.changed).toContain('approving sends the change to its held minion now');
    expect(build4.status?.heists.find((heist) => heist.key === 'quick-add')?.words).not.toContain('decide on the Plan page');
    const listed4 = (await call<{ plans: readonly { id: string; conflictChange?: { revision: number; heistKey: string } }[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === planId)!;
    expect(listed4.conflictChange).toMatchObject({ revision: 4, heistKey: 'quick-add' });
    await call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: build4.revision, sha256: build4.sha256, selected: ['quick-add', 'barcode-scanning'], blueprintFile: false });
    const afterApproval = await call<{ build: Build }>('GET', `/api/plans/${planId}/build`);
    expect(afterApproval.build.heists.find((heist) => heist.key === 'quick-add')).toMatchObject({ handover: 'handed-over' });
    expect(afterApproval.build.status?.heists.find((heist) => heist.key === 'quick-add')).toMatchObject({ state: 'working', words: 'A minion is building it' });
    const listedAfter = (await call<{ plans: readonly { id: string; conflictChange?: unknown }[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === planId)!;
    expect(listedAfter.conflictChange).toBeUndefined();
    // A later ordinary version does not carry the old "approve Quick add's change" headline.
    await call('POST', `/api/plans/${planId}/messages`, { text: 'One note on the logo.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    expect((await call<{ plans: readonly { id: string; conflictChange?: unknown }[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === planId)!.conflictChange).toBeUndefined();
  });

  it('queues the change of a merged heist that raised a conflict as a follow-up, never as an amendment (#817)', async () => {
    const planId = await agreedPlan();
    await approveAll(planId);
    for (const key of ['shared-list', 'barcode-scanning']) await call('POST', `/__plan-build-state?key=${key}&state=merged`);
    await call('POST', '/__plan-build-state?key=quick-add&state=working');
    await call('POST', `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
    await call('POST', `/api/plans/${planId}/questions/conflict-r3/answer`, { answer: { kind: 'change', text: 'Typing is enough for now.' }, cardRevision: 1 });
    await expect.poll(async () => (await call<{ blueprint: { revision: number } }>('GET', `/api/plans/${planId}`)).blueprint.revision, { timeout: 5_000 }).toBe(4);
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    await call('POST', '/__plan-build-state?key=quick-add&state=merged');
    type Build = { revision: number; sha256: string; heists: readonly { key: string }[]; status: { heists: readonly { key: string; changed: string | null }[] } };
    const { build } = await call<{ build: Build }>('GET', `/api/plans/${planId}/build`);
    const quick = build.heists.find((heist) => heist.key === 'quick-add');
    expect(quick).toMatchObject({ handover: 'started', base: { job: 'merged' } });
    expect(quick).not.toHaveProperty('amend');
    expect(build.status.heists.find((heist) => heist.key === 'quick-add')?.changed).toBe('Merged as version 3 read it; version 4 changes it: ticking it queues the change');
    const reply = await call<{ handedOver: readonly { key: string; state: string }[] }>('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: build.revision, sha256: build.sha256, selected: ['quick-add', 'barcode-scanning'], blueprintFile: false });
    expect(reply.handedOver.find((heist) => heist.key === 'quick-add')?.state).not.toBe('admitted');
  });

  it('leaves the plan as it is on the mock: the hold clears, the heist works again, and no version is written', async () => {
    type View = { blueprint: { revision: number } | null; questions: readonly { key: string; status: string; changedSinceBlueprint: boolean }[] };
    const planId = await agreedPlan();
    await approveAll(planId);
    await call('POST', '/__plan-build-state?key=shared-list&state=merged');
    await call('POST', '/__plan-build-state?key=barcode-scanning&state=merged');
    await call('POST', '/__plan-build-state?key=quick-add&state=working');
    await call('POST', `/__plan-conflict?plan=${planId}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
    await call('POST', `/__plan-conflict-held?plan=${planId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);
    await call('POST', `/api/plans/${planId}/questions/conflict-r3/answer`, { answer: { kind: 'option', optionId: 'leave' }, note: 'Keep it as written.', cardRevision: 1 });
    await expect.poll(async () => (await call<View>('GET', `/api/plans/${planId}`)).questions.find((question) => question.key === 'conflict-r3')?.status).toBe('answered');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect((await call<View>('GET', `/api/plans/${planId}`)).blueprint?.revision).toBe(3);
    const build = await call<{ build: { heists: readonly { key: string; handover: string }[]; status: { heists: readonly { key: string; state: string; words: string; changed: string | null }[]; summary: { approvable: boolean; held: number } } } }>('GET', `/api/plans/${planId}/build`);
    const quick = build.build.status.heists.find((heist) => heist.key === 'quick-add')!;
    expect(quick).toMatchObject({ state: 'working', words: 'A minion is building it', changed: null });
    expect(build.build.status.summary.held).toBe(0);
    const listed = (await call<{ plans: readonly { id: string; conflicts?: unknown; conflictChange?: unknown }[] }>('GET', '/api/plans')).plans.find((plan) => plan.id === planId)!;
    expect([listed.conflicts, listed.conflictChange]).toEqual([undefined, undefined]);
  });

  it('marks a conflict-held heist as GC does, and archiving bins it once: a second archive changes nothing', async () => {
    type Heists = { build: { status: { heists: readonly { key: string; state: string; words: string; conflictHeld?: true }[] } } };
    const planId = await agreedPlan();
    await approveAll(planId);
    await call('POST', '/__plan-build-state?key=shared-list&state=merged');
    await call('POST', '/__plan-build-state?key=barcode-scanning&state=merged');
    await call('POST', '/__plan-build-state?key=quick-add&state=working');
    await call('POST', `/__plan-conflict-held?plan=${planId}&key=quick-add&reason=${encodeURIComponent('the plan and the code disagree about R3: decide on the Plan page')}`);
    const heists = async () => (await call<Heists>('GET', `/api/plans/${planId}/build`)).build.status.heists;
    expect((await heists()).filter((heist) => heist.conflictHeld === true).map((heist) => [heist.key, heist.state])).toEqual([['quick-add', 'held']]);
    const first = await call<{ plan: { status: string; updatedAt: string } }>('POST', `/api/plans/${planId}/archive`);
    expect(first.plan.status).toBe('archived');
    expect((await heists()).find((heist) => heist.key === 'quick-add')).toEqual(expect.objectContaining({ state: 'failed', words: 'Failed: its job was binned' }));
    expect((await heists()).some((heist) => heist.conflictHeld === true)).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await call<{ plan: { status: string; updatedAt: string } }>('POST', `/api/plans/${planId}/archive`);
    expect(again.plan).toEqual(first.plan);
  });

  it('refuses a state no build can be in, saying why, so its pictures are ones a build can be in', async () => {
    const planId = await startPlan();
    const turn = async (text: string): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    await turn('A household app.');
    await turn('Go on.');
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.');
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    const { build } = await call<{ build: { revision: number; sha256: string } }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: build.revision, sha256: build.sha256, selected: ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'], blueprintFile: true,
    });
    const state = async (key: string, to: string): Promise<{ status: number; error: string | undefined }> => {
      const response = await fetch(`${base}/__plan-build-state?key=${key}&state=${to}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` } });
      const text = await response.text();
      return { status: response.status, error: text === '{}' ? undefined : (JSON.parse(text) as { error: string }).error };
    };
    expect(await state('quick-add', 'with-perkins')).toEqual({ status: 409, error: 'Quick add can\'t be with-perkins: it waits for Shared list and Barcode scanning, not merged yet' });
    expect(await state('live-updates', 'merged')).toEqual({ status: 409, error: 'Live updates can\'t be merged: it waits for Shared list, not merged yet' });
    expect(await state('quick-add', 'queued')).toEqual({ status: 409, error: 'Quick add can\'t be queued: it waits for Shared list and Barcode scanning, not merged yet' });
    expect(await state('shared-list', 'merged')).toEqual({ status: 200, error: undefined });
    expect(await state('live-updates', 'with-perkins')).toEqual({ status: 200, error: undefined });
    expect(await state('live-updates', 'waiting')).toEqual({ status: 409, error: 'Live updates can\'t be waiting: all it waits for is merged' });
    expect(await state('shared-list', 'failed')).toEqual({ status: 409, error: 'Shared list is merged: it stays merged' });
  });

  it('wakes on the owner\'s answers as GC does: a conflict change at once beside a waiting card, the window ended by parking the last card or by her turn, and no follow-up while it is armed', async () => {
    type Turn = { readonly state: string; readonly answersWakeAt?: string };
    const conversation = async (planId: string): Promise<Conversation & { readonly turn: Turn }> => call('GET', `/api/plans/${planId}/messages`);
    const revision = async (planId: string): Promise<number | undefined> => (await call<{ blueprint: { revision: number } | null }>('GET', `/api/plans/${planId}`)).blueprint?.revision;
    const settle = async (planId: string): Promise<void> => {
      await expect.poll(async () => (await conversation(planId)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    // A conflict answered with a change starts her turn at once, though
    // another conflict card still waits (a minion is held on it).
    const conflicted = await agreedPlan();
    await call('POST', `/__plan-conflict?plan=${conflicted}&key=conflict-r3&part=requirement-R3&label=R3&heistKey=quick-add&heistTitle=Quick%20add`);
    await call('POST', `/__plan-conflict?plan=${conflicted}&key=conflict-r4&part=requirement-R4&label=R4&heistKey=offline-ticks&heistTitle=Offline%20ticks`);
    await call('POST', `/api/plans/${conflicted}/questions/conflict-r4/answer`, { answer: { kind: 'change', text: 'Ticking off stays on the shared list.' }, cardRevision: 1 });
    expect((await conversation(conflicted)).turn.answersWakeAt).toBeUndefined();
    await expect.poll(async () => revision(conflicted), { timeout: 5_000 }).toBe(4);
    await settle(conflicted);
    // A deck: her first turn asks two cards. One answered while the other
    // waits arms the quiet window; parking the last one ends it at once.
    const deck = await startPlan();
    await call('POST', `/api/plans/${deck}/messages`, { text: 'A household app.' });
    await expect.poll(async () => revision(deck), { timeout: 5_000 }).toBe(1);
    await settle(deck);
    await call('POST', `/api/plans/${deck}/questions/data-storage/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    expect((await conversation(deck)).turn.answersWakeAt).toBeDefined();
    await call('POST', `/api/plans/${deck}/questions/sign-in/park`, {});
    expect((await conversation(deck)).turn.answersWakeAt).toBeUndefined();
    await expect.poll(async () => revision(deck), { timeout: 5_000 }).toBe(2);
    await settle(deck);
    expect((await conversation(deck)).owedAnswers).toBe(0);
    // An answer given while her turn runs, with a card still waiting, arms
    // the window and starts no turn by itself; a message's turn reads the
    // answer and ends the window as it begins.
    const running = await startPlan();
    await call('POST', `/api/plans/${running}/messages`, { text: 'A household app.' });
    await expect.poll(async () => revision(running), { timeout: 5_000 }).toBe(1);
    await settle(running);
    const afterRead = pausePlanTurn('write');
    await call('POST', `/api/plans/${running}/messages`, { text: 'Go on.' });
    await afterRead.reached;
    await call('POST', `/api/plans/${running}/questions/data-storage/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    afterRead.release();
    await settle(running);
    const after = await conversation(running);
    expect(after.messages.filter((message) => message.author === 'planner')).toHaveLength(2);
    expect(after.turn.answersWakeAt).toBeDefined();
    expect(after.owedAnswers).toBe(1);
    await call('POST', `/api/plans/${running}/messages`, { text: 'One more thing.' });
    await expect.poll(async () => (await conversation(running)).turn.state, { timeout: 5_000 }).toBe('thinking');
    expect((await conversation(running)).turn.answersWakeAt).toBeUndefined();
    await settle(running);
    expect((await conversation(running)).owedAnswers).toBe(0);
  });

  it('records a board choice its approval makes without waking her or owing her a turn, as GC does (owner ruling 2026-12-19)', async () => {
    const planId = await agreedPlan();
    await call('POST', `/__plan-board?plan=${planId}&key=board-layout&releases=shared-list`);
    const owedBefore = (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).owedAnswers;
    const build = await call<{ build: { revision: number; sha256: string } }>('GET', `/api/plans/${planId}/build`);
    await call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: build.build.revision, sha256: build.build.sha256, selected: ['shared-list'], blueprintFile: true,
      decision: { key: 'board-layout', optionId: 'grid', note: null, cardRevision: 1 },
    });
    const after = await call<Conversation & { readonly turn: { readonly state: string; readonly answersWakeAt?: string } }>('GET', `/api/plans/${planId}/messages`);
    expect(after.owedAnswers).toBe(owedBefore);
    expect(after.turn.state).toBe('idle');
    expect(after.turn.answersWakeAt).toBeUndefined();
  });

  it('answers a message sent while she replies in a turn of its own, as the real planner does', async () => {
    const planId = await startPlan();
    await call('POST', '/__plan-turn-hold');
    await call('POST', `/api/plans/${planId}/messages`, { text: 'First.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.partial, { timeout: 5_000 }).toMatch(/your deck\.$/u);
    await call('POST', `/api/plans/${planId}/messages`, { text: 'And one more thing.' });
    await call('POST', '/__plan-turn-release');
    await expect.poll(async () => {
      const conversation = await call<Conversation>('GET', `/api/plans/${planId}/messages`);
      return [conversation.turn.state, conversation.owed, conversation.messages.map((message) => message.author)];
    }, { timeout: 5_000 }).toEqual(['idle', 0, ['owner', 'owner', 'planner', 'planner']]);
  });

  it('keeps a release that arrives before the held turn reaches its last words', async () => {
    const planId = await startPlan();
    await call('POST', '/__plan-turn-hold');
    await call('POST', '/__plan-turn-release');
    await call('POST', `/api/plans/${planId}/messages`, { text: 'Short idea.' });
    await expect.poll(async () => {
      const conversation = await call<Conversation>('GET', `/api/plans/${planId}/messages`);
      return [conversation.turn.state, conversation.messages.map((message) => message.author)];
    }, { timeout: 5_000 }).toEqual(['idle', ['owner', 'planner']]);
  });

  it('takes the picture routes with the server\'s fields and refusals, validates theme and version, and seeds a still and a clip (review L5)', async () => {
    const planId = await startPlan();
    const auth = { authorization: `Bearer ${TOKEN}` };
    const raw = async (method: string, path: string, contentType: string, body: string) => {
      const response = await fetch(`${base}${path}`, { method, headers: { ...auth, ...(contentType === '' ? {} : { 'content-type': contentType }) }, ...(body === '' ? {} : { body }) });
      const text = await response.text();
      return { status: response.status, type: response.headers.get('content-type') ?? '', body: text, json: (): Record<string, unknown> => JSON.parse(text) as Record<string, unknown> };
    };
    const drawing = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 844"><title>Front</title><desc>The front screen.</desc><text x="20" y="60" font-size="20">Our pantry</text></svg>';
    const postPicture = (key: string, contentType: string, body: string) => raw('POST', `/api/plans/${planId}/pictures/${key}`, contentType, body);
    // Version and theme checks match servePicture.
    expect((await raw('GET', `/api/plans/${planId}/pictures/front/0`, '', '')).json()).toMatchObject({ error: 'plan_invalid', detail: "a picture's version is a whole number from 1" });
    expect((await raw('GET', `/api/plans/${planId}/pictures/front/1?theme=blue`, '', '')).json()).toMatchObject({ error: 'plan_invalid', detail: 'theme is light or dark' });
    // A drawing: uploaded as SVG, 201 with hints, served written out per theme.
    const svg = await postPicture('front', 'image/svg+xml', drawing);
    expect(svg.status).toBe(201);
    expect(svg.json()).toMatchObject({ picture: { key: 'front', version: 1, kind: 'drawing', mediaType: 'image/svg+xml', title: 'Front', reads: ['Our pantry'] }, hints: [] });
    const served = await raw('GET', `/api/plans/${planId}/pictures/front/1?theme=dark`, '', '');
    expect([served.status, served.type]).toEqual([200, 'image/svg+xml; charset=utf-8']);
    expect(served.body).toContain('fill="#e8ecf4"');
    const bad = await postPicture('bad', 'image/svg+xml', '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><title>t</title><desc>d</desc><script>x()</script></svg>');
    expect(bad.status).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'picture_invalid', problems: [expect.objectContaining({ detail: expect.stringContaining('<script> is not allowed') })] });
    // Files: JSON with the real fields; a still and a clip by magic number.
    const still = await postPicture('shelf', 'application/json', JSON.stringify({ title: 'The shelf', description: 'A photo.', content_base64: MOCK_STILL_BASE64 }));
    expect([still.status, still.json()['picture']]).toMatchObject([201, { key: 'shelf', version: 1, kind: 'picture', mediaType: 'image/png', reads: [], width: null, height: null }]);
    const clip = await postPicture('walk', 'application/json', JSON.stringify({ title: 'A walk', description: 'A clip.', content_base64: MOCK_CLIP_BASE64 }));
    expect([clip.status, (clip.json()['picture'] as { kind: string }).kind]).toEqual([201, 'clip']);
    const png = await raw('GET', `/api/plans/${planId}/pictures/shelf/1`, '', '');
    expect([png.status, png.type]).toEqual([200, 'image/png']);
    expect((await postPicture('form', 'application/x-www-form-urlencoded', 'title=x')).json()).toMatchObject({ error: 'picture_unsupported' });
    expect((await postPicture('words', 'application/json', JSON.stringify({ title: 'A', description: 'B', content_base64: Buffer.from('<svg/>').toString('base64') }))).json()).toMatchObject({ error: 'picture_unsupported' });
    expect((await postPicture('zip', 'application/json', JSON.stringify({ title: 'A', description: 'B', content_base64: Buffer.from('PK\u0003\u0004no').toString('base64') }))).json()).toMatchObject({ error: 'picture_unsupported' });
    expect((await postPicture('fields', 'application/json', JSON.stringify({ title: 'A', description: 'B', content_base64: MOCK_STILL_BASE64, extra: 1 }))).json()).toMatchObject({ error: 'plan_invalid' });
    expect((await postPicture('notjson', 'application/json', '{')).json()).toMatchObject({ error: 'picture_invalid', detail: 'the body is not valid JSON' });
    // Show route: pins refs, refuses unknown/oversized figures and reserved uploads.
    expect((await raw('POST', `/api/plans/${planId}/pictures/show`, 'application/json', JSON.stringify({ pictures: ['front', 'shelf'] }))).json()).toEqual({ pictures: ['front@1', 'shelf@1'] });
    expect((await raw('POST', `/api/plans/${planId}/pictures/show`, 'application/json', JSON.stringify({ pictures: ['walk', 'front'] }))).json()).toMatchObject({ error: 'picture_invalid' });
    expect((await raw('POST', `/api/plans/${planId}/pictures/show`, 'image/svg+xml', drawing)).json()).toMatchObject({ error: 'picture_invalid' });
    // Archived plans refuse pictures; the plan limits answer pictures_full.
    await call('POST', `/api/plans/${planId}/archive`);
    expect((await postPicture('after', 'image/svg+xml', drawing)).json()).toMatchObject({ error: 'plan_archived' });
    const fullId = await startPlan();
    for (let at = 0; at < 60; at += 1) {
      const response = await raw('POST', `/api/plans/${fullId}/pictures/${at === 0 ? 'many' : 'many'}`, 'image/svg+xml', drawing);
      expect(response.status, `version ${at + 1}`).toBe(201);
    }
    expect((await raw('POST', `/api/plans/${fullId}/pictures/one-more`, 'image/svg+xml', drawing)).json()).toMatchObject({ error: 'pictures_full' });
    // The media control seeds a still and a clip for the browser paths; the
    // extreme control seeds the two extreme drawings.
    const mediaId = await startPlan();
    await call('POST', '/__plan-pictures-media');
    const withMedia = await call<{ pictures: readonly { key: string; kind: string }[]; questions: readonly { key: string }[] }>('GET', `/api/plans/${mediaId}`);
    expect(withMedia.pictures.map((picture) => [picture.key, picture.kind])).toEqual([['shelf', 'picture'], ['walk', 'clip']]);
    expect(withMedia.questions.map((question) => question.key)).toEqual(['media-choice']);
    expect((await raw('GET', `/api/plans/${mediaId}/pictures/walk/1`, '', '')).type).toBe('video/webm');
    await call('POST', '/__plan-pictures-extreme');
    const extreme = await call<{ pictures: readonly { key: string; width: number; height: number }[] }>('GET', `/api/plans/${mediaId}`);
    expect(extreme.pictures.slice(-2).map((picture) => [picture.key, picture.width, picture.height])).toEqual([['wide-board', 2400, 300], ['tall-list', 390, 2400]]);
  });

  it('runs Challenge as GC does: its readers read, end with findings on the version, and the owner sorts each into the tray or away', async () => {
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    const refused = async (path: string, body: unknown = {}): Promise<[number, string]> => {
      const response = await fetch(`${base}${path}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return [response.status, ((await response.json()) as { error: string }).error];
    };
    interface View { readonly helpers: readonly PlanHelperRunJson[]; readonly notes: readonly { readonly id: string; readonly from: string; readonly on: unknown }[] }
    const view = (): Promise<View> => call<View>('GET', `/api/plans/${planId}`);
    await call('POST', '/__plan-challenge-hold');
    const { run } = await call<{ run: PlanHelperRunJson }>('POST', `/api/plans/${planId}/challenge`, {});
    // No stakes card answered: one reader, the skeptic.
    expect([run.id, run.readers.map((reader) => [reader.reader, reader.state])]).toEqual(['H1', [['skeptic', 'waiting']]]);
    await expect.poll(async () => (await view()).helpers[0]?.readers[0]?.state).toBe('reading');
    expect(await refused(`/api/plans/${planId}/challenge`)).toEqual([409, 'helper_busy']);
    await call('POST', '/__plan-challenge-release');
    await expect.poll(async () => (await view()).helpers[0]?.running).toBe(false);
    const found = (await view()).helpers[0]!.findings;
    expect(found.map((finding) => [finding.id, finding.weight, finding.on.part, finding.on.key, finding.on.quote])).toEqual([
      ['F1', 'sink', 'requirement', 'R4', 'catches up later'],
      ['F2', 'look', 'section', 'done', 'Nobody buys a double for a month.'],
      ['F3', 'look', 'section', 'how', null],
    ]);
    const sorted = await call<{ note: { id: string; from: string; finding: unknown; on: unknown } }>('POST', `/api/plans/${planId}/findings/F1/sort`, { how: 'note' });
    expect(sorted.note).toMatchObject({ id: 'N1', from: 'challenge', finding: { run: 'H1', id: 'F1', reader: 'skeptic' }, on: { part: 'requirement', key: 'R4', quote: 'catches up later', occurrence: 1, revision: 1 } });
    await call('POST', `/api/plans/${planId}/findings/F2/sort`, { how: 'dropped' });
    expect(await refused(`/api/plans/${planId}/findings/F2/sort`, { how: 'note' })).toEqual([409, 'finding_sorted']);
    expect(await refused(`/api/plans/${planId}/notes/N1/change`, { text: 'Mine.' })).toEqual([409, 'note_from_challenge']);
    expect((await view()).helpers[0]!.findings.map((finding) => finding.sorted?.how ?? null)).toEqual(['note', 'dropped', null]);
    // Stop answers before its readers end, as GC's does; then they end as stopped.
    await call('POST', '/__plan-challenge-hold');
    await call('POST', `/api/plans/${planId}/challenge`, {});
    await expect.poll(async () => (await view()).helpers[1]?.readers[0]?.state).toBe('reading');
    expect((await call<{ run: PlanHelperRunJson }>('POST', `/api/plans/${planId}/helpers/H2/stop`, {})).run.running).toBe(true);
    await expect.poll(async () => (await view()).helpers[1]?.running).toBe(false);
    expect((await view()).helpers[1]).toMatchObject({ running: false, readers: [{ reader: 'skeptic', state: 'stopped', detail: null }], findings: [] });
    expect(await refused(`/api/plans/${planId}/helpers/H2/stop`)).toEqual([409, 'helper_ended']);
    await call('POST', '/__plan-challenge-release');
    await call('POST', '/__plan-challenge-limit');
    await call('POST', `/api/plans/${planId}/challenge`, {});
    await expect.poll(async () => (await view()).helpers[2]?.running, { timeout: 5_000 }).toBe(false);
    expect((await view()).helpers[2]?.readers).toMatchObject([{ reader: 'skeptic', state: 'limit', detail: 'the limit resets in about two hours' }]);
  });

  it('ends a Challenge\'s readers one after the other as GC does, a failing one with GC\'s words, ends those a restart caught, and keeps GC\'s limits on open notes', async () => {
    await call('POST', '/__plan-challenge-three');
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    interface View { readonly helpers: readonly PlanHelperRunJson[] }
    const view = (): Promise<View> => call<View>('GET', `/api/plans/${planId}`);
    const states = async (index: number): Promise<readonly string[]> => (await view()).helpers[index]?.readers.map((reader) => reader.state) ?? [];
    await call('POST', '/__plan-challenge-hold');
    await call('POST', '/__plan-challenge-fail');
    await call('POST', '/__plan-challenge-many');
    const { run } = await call<{ run: PlanHelperRunJson }>('POST', `/api/plans/${planId}/challenge`, {});
    // The stakes card answered for everyone: three readers.
    expect(run.readers.map((reader) => reader.reader)).toEqual(['skeptic', 'newcomer', 'audience']);
    await expect.poll(() => states(0)).toEqual(['reading', 'reading', 'reading']);
    await call('POST', '/__plan-challenge-step');
    await expect.poll(() => states(0)).toEqual(['done', 'reading', 'reading']);
    // Four things on every kind of part the version has (no build plan yet).
    expect((await view()).helpers[0]?.findings.map((finding) => [finding.on.part, finding.on.key])).toEqual([
      ['requirement', 'R2'], ['assumption', 'retry-often'], ['idea', 'recipes'], ['assumption', 'newest-wins'],
    ]);
    await call('POST', '/__plan-challenge-step');
    await expect.poll(() => states(0)).toEqual(['done', 'done', 'reading']);
    await call('POST', '/__plan-challenge-step');
    await expect.poll(() => states(0)).toEqual(['done', 'done', 'failed']);
    expect((await view()).helpers[0]?.readers[2]?.detail).toBe('Error: socket hang up');
    // A restart ends the readers still at work, saying why.
    await call('POST', `/api/plans/${planId}/challenge`, {});
    await expect.poll(() => states(1)).toEqual(['reading', 'reading', 'reading']);
    await call('POST', '/__plan-challenge-restart');
    expect((await view()).helpers[1]?.readers.map((reader) => [reader.state, reader.detail])).toEqual(Array.from({ length: 3 }, () => ['stopped', 'GC restarted while they were reading']));
    // Readers that wait for a place say so, and one a restart catches there never started.
    await call('POST', '/__plan-challenge-wait?for=place');
    await call('POST', `/api/plans/${planId}/challenge`, {});
    await expect.poll(async () => (await view()).helpers[2]?.readers.map((reader) => [reader.state, reader.waits])).toEqual(Array.from({ length: 3 }, () => ['waiting', 'place']));
    await call('POST', '/__plan-challenge-restart');
    expect((await view()).helpers[2]?.readers.map((reader) => reader.detail)).toEqual(Array.from({ length: 3 }, () => 'GC restarted before they could start'));
    await call('POST', '/__plan-challenge-release');
    // GC's limits on notes, in its words: 20 in the tray, then 40 open in the plan.
    const add = (): Promise<Response> => fetch(`${base}/api/plans/${planId}/notes`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Hm.', on: { part: 'section', key: 'who', quote: null, occurrence: null, revision: 1 } }),
    });
    const refusal = async (): Promise<[number, string]> => {
      const response = await add();
      return [response.status, ((await response.json()) as { detail: string }).detail];
    };
    for (let index = 0; index < 20; index += 1) expect((await add()).status).toBe(201);
    expect(await refusal()).toEqual([409, '20 notes wait in the tray, as many as it holds: send them to Margo first']);
    // Margo's turn fails before she writes anything, so what was sent stays
    // open and the Blueprint keeps its version (a turn that runs answers the
    // notes and writes the next one).
    await call('POST', '/__plan-turn-fail');
    await call('POST', `/api/plans/${planId}/notes/send`, {});
    const refused: string[] = [];
    for (let index = 0; index < 20; index += 1) {
      const response = await add();
      if (response.status !== 201) refused.push(`${String(index)} ${String(response.status)} ${await response.text()}`);
    }
    expect(refused).toEqual([]);
    expect(await refusal()).toEqual([409, `plan "${planId}" has 40 open notes, as many as a plan holds at once: there is room again once Margo closes some`]);
  });

  it('takes picture reactions into the tray with numbered pins, sends them, and closes them as GC does', async () => {
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    await call('POST', '/__plan-pictures');
    interface View { readonly blueprint: { readonly revision: number }; readonly notes: readonly { readonly id: string; readonly text: string; readonly on: Record<string, unknown>; readonly status: string; readonly closing: { readonly how: string; readonly reply: string } | null }[] }
    const view = (): Promise<View> => call<View>('GET', `/api/plans/${planId}`);
    const revision = (await view()).blueprint.revision;
    const added = await call<{ note: { id: string; on: Record<string, unknown> } }>('POST', `/api/plans/${planId}/notes`, {
      text: 'Yes, like this.', on: { part: 'picture', key: 'pantry-home', quote: null, occurrence: null, revision, picture: { version: 1, reaction: 'like', spot: null } },
    });
    expect(added.note).toMatchObject({ id: 'N1', on: { part: 'picture', key: 'pantry-home', picture: { version: 1, reaction: 'like', spot: null } } });
    const one = await call<{ note: { id: string; on: { picture: { spot: { number: number } } } } }>('POST', `/api/plans/${planId}/notes`, {
      text: 'Make this bigger.', on: { part: 'picture', key: 'pantry-home', quote: null, occurrence: null, revision, picture: { version: 1, reaction: 'change', spot: { x: 0.25, y: 0.75 } } },
    });
    const two = await call<{ note: { id: string; on: { picture: { spot: { number: number } } } } }>('POST', `/api/plans/${planId}/notes`, {
      text: 'Move this.', on: { part: 'picture', key: 'pantry-home', quote: null, occurrence: null, revision, picture: { version: 1, reaction: 'change', spot: { x: 0.5, y: 0.5 } } },
    });
    expect([one.note.id, one.note.on.picture.spot.number, two.note.id, two.note.on.picture.spot.number]).toEqual(['N2', 1, 'N3', 2]);
    const bad = await fetch(`${base}/api/plans/${planId}/notes`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'No.', on: { part: 'picture', key: 'pantry-home', quote: null, occurrence: null, revision, picture: { version: 1, reaction: 'like', spot: null } } }),
    });
    expect([bad.status, (await bad.json() as { error: string }).error]).toEqual([400, 'plan_invalid']);
    await call('POST', `/api/plans/${planId}/notes/send`, {});
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    expect((await view()).notes.map((note) => [note.id, note.status, note.closing?.how])).toEqual([['N1', 'replied', 'reply'], ['N2', 'replied', 'reply'], ['N3', 'replied', 'reply']]);
    expect((await view()).notes[0]?.closing?.reply).toBe('I read your reaction to the picture and answered in the conversation.');
  });

  it('takes an owner picture or clip on a message, stores it as GC\'s copy, serves it back, and refuses bad or archived files', async () => {
    const planId = await startPlan();
    const png = Buffer.from(MOCK_STILL_BASE64, 'base64');
    const sent = await call<{ message: { id: number; body: string; media: Record<string, unknown> } }>('POST', `/api/plans/${planId}/messages`, {
      text: 'Look at this shelf.', media: { content_base64: MOCK_STILL_BASE64, name: 'shelf.png' },
    });
    expect(sent.message).toMatchObject({
      body: 'Look at this shelf.',
      media: { kind: 'picture', mediaType: 'image/png', bytes: png.length, name: 'shelf.png', addedBy: 'owner', at: expect.any(String) },
    });
    const listed = await call<{ messages: readonly { id: number; media?: Record<string, unknown> }[] }>('GET', `/api/plans/${planId}/messages`);
    expect(listed.messages[0]?.media).toEqual(sent.message.media);
    const media = await fetch(`${base}/api/plans/${planId}/messages/${sent.message.id}/media`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect([media.status, media.headers.get('content-type'), media.headers.get('content-security-policy')]).toEqual([200, 'image/png', "default-src 'none'; sandbox"]);
    expect(Buffer.from(await media.arrayBuffer()).equals(png)).toBe(true);
    const clip = await call<{ message: { media: Record<string, unknown> } }>('POST', `/api/plans/${planId}/messages`, {
      media: { content_base64: MOCK_CLIP_BASE64, name: 'walk.webm' },
    });
    expect(clip.message.media).toMatchObject({ kind: 'clip', mediaType: 'video/webm', name: 'walk.webm', addedBy: 'owner' });
    const missing = await fetch(`${base}/api/plans/${planId}/messages/999/media`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect([missing.status, (await missing.json() as { error: string }).error]).toEqual([410, 'media_gone']);
    const bad = await fetch(`${base}/api/plans/${planId}/messages`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'x', media: { content_base64: Buffer.from('<svg/>').toString('base64') } }),
    });
    expect([bad.status, (await bad.json() as { error: string }).error]).toEqual([415, 'media_unsupported']);
    await call('POST', `/api/plans/${planId}/archive`);
    const archived = await fetch(`${base}/api/plans/${planId}/messages`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Late.', media: { content_base64: MOCK_STILL_BASE64 } }),
    });
    expect([archived.status, (await archived.json() as { error: string }).error]).toEqual([409, 'plan_archived']);
  });

  it('does not spend a spot number on a refused picture note (the tray is checked first)', async () => {
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    await call('POST', '/__plan-pictures');
    interface View { readonly blueprint: { readonly revision: number } }
    const revision = (await call<View>('GET', `/api/plans/${planId}`)).blueprint.revision;
    const addSection = (): Promise<Response> => fetch(`${base}/api/plans/${planId}/notes`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'A note.', on: { part: 'section', key: 'who', quote: null, occurrence: null, revision } }),
    });
    for (let index = 0; index < 20; index += 1) expect((await addSection()).status).toBe(201);
    const spot = (): Promise<Response> => fetch(`${base}/api/plans/${planId}/notes`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Spot.', on: { part: 'picture', key: 'pantry-home', quote: null, occurrence: null, revision, picture: { version: 1, reaction: 'change', spot: { x: 0.5, y: 0.5 } } } }),
    });
    const refused = await spot();
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([409, 'notes_full']);
    await call('POST', `/api/plans/${planId}/notes/N1/withdraw`, {});
    const taken = await call<{ note: { on: { picture: { spot: { number: number } } } } }>('POST', `/api/plans/${planId}/notes`, {
      text: 'Spot.', on: { part: 'picture', key: 'pantry-home', quote: null, occurrence: null, revision, picture: { version: 1, reaction: 'change', spot: { x: 0.5, y: 0.5 } } },
    });
    expect(taken.note.on.picture.spot.number).toBe(1);
  });

  it('carries Research as GC does: the exact question, pages read, facts and sources, queries after, sorting into the tray, and Pi without search', async () => {
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    interface View { readonly research: readonly PlanResearchRunJson[]; readonly researchSearch: boolean; readonly questions: readonly { readonly key: string; readonly card: { readonly question: string } }[]; readonly notes: readonly PlanNoteJson[] }
    const view = (): Promise<View> => call<View>('GET', `/api/plans/${planId}`);
    const question = (await view()).questions.find((card) => card.key === 'data-storage')!.card.question;
    expect((await view()).researchSearch).toBe(true);
    await call('POST', '/__plan-research-hold');
    const started = await call<{ run: PlanResearchRunJson }>('POST', `/api/plans/${planId}/research`, {
      question: 'What do shared list apps cost?', about: { kind: 'card', key: 'data-storage', question },
    });
    expect(started.run).toMatchObject({ id: 'Q1', question: 'What do shared list apps cost?', about: { kind: 'card', key: 'data-storage', question }, search: true, state: 'waiting', running: true });
    await expect.poll(async () => (await view()).research[0]?.state).toBe('reading');
    await expect.poll(async () => (await view()).research[0]?.pages.length).toBe(2);
    expect((await view()).research[0]?.result).toBeNull();
    await call('POST', '/__plan-research-release');
    await expect.poll(async () => (await view()).research[0]?.state, { timeout: 5_000 }).toBe('done');
    const done = (await view()).research[0]!;
    expect(done.result).toMatchObject({
      found: 'enough',
      facts: [
        { quote: 'free for a household of two', source: { site: 'pantryapps.example', title: 'Shared list pricing' } },
        { quote: 'syncs within a few seconds', source: { site: 'reviews.example', title: 'Best shared lists' } },
      ],
      options: [{ label: 'Keep one shared list, free' }, { label: 'Use a paid plan' }],
    });
    expect(done.queries).toEqual(['shared pantry list app pricing', 'shared list sync speed']);
    const kept = await call<{ run: PlanResearchRunJson; note: PlanNoteJson }>('POST', `/api/plans/${planId}/research/Q1/sort`, { how: 'note' });
    expect(kept.note).toMatchObject({ from: 'research', research: { run: 'Q1' }, on: { part: 'card', key: 'data-storage', quote: question }, text: done.result!.answer });
    expect(kept.run.sorted).toMatchObject({ how: 'note' });
    const twice = await fetch(`${base}/api/plans/${planId}/research/Q1/sort`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ how: 'dropped' }),
    });
    expect([twice.status, ((await twice.json()) as { error: string }).error]).toEqual([409, 'research_sorted']);

    // Pi: no web search, still reads the pages it can name, and says plainly when it finds nothing.
    await call('POST', '/__plan-research-search?search=0');
    await call('POST', '/__plan-research-nothing');
    expect((await view()).researchSearch).toBe(false);
    await call('POST', `/api/plans/${planId}/research`, {
      question: 'Is one store usual?', about: { kind: 'part', part: 'assumption', key: 'sync-speed', quote: null, occurrence: null, revision: 1 },
    });
    await expect.poll(async () => (await view()).research[1]?.state, { timeout: 5_000 }).toBe('done');
    expect((await view()).research[1]).toMatchObject({ id: 'Q2', search: false, queries: [], result: { found: 'nothing', facts: [] } });
    expect((await call<{ run: PlanResearchRunJson }>('POST', `/api/plans/${planId}/research/Q2/sort`, { how: 'dropped' })).run.sorted).toMatchObject({ how: 'dropped' });

    // Stop answers at once and the run ends shortly after; a restart says why.
    await call('POST', '/__plan-research-hold');
    await call('POST', `/api/plans/${planId}/research`, {
      question: 'Another question?', about: { kind: 'part', part: 'assumption', key: 'sync-speed', quote: null, occurrence: null, revision: 1 },
    });
    await expect.poll(async () => (await view()).research[2]?.pages.length).toBe(2);
    await call('POST', `/api/plans/${planId}/helpers/Q3/stop`);
    await expect.poll(async () => (await view()).research[2]?.state, { timeout: 5_000 }).toBe('stopped');
    await call('POST', '/__plan-research-restart');
    expect((await view()).research[2]?.state).toBe('stopped');
  });

  it('films a Research source page as GC does: its shot list, local notice, Stop, named failures and stored pictures', async () => {
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    interface View { readonly films?: readonly PlanFilmRunJson[]; readonly pictures: readonly PlanPictureJson[]; readonly research: readonly PlanResearchRunJson[]; readonly questions: readonly { readonly key: string; readonly card: { readonly question: string } }[] }
    const view = (): Promise<View> => call<View>('GET', `/api/plans/${planId}`);
    const question = (await view()).questions.find((card) => card.key === 'data-storage')!.card.question;
    await call('POST', `/api/plans/${planId}/research`, { question: 'What do shared list apps cost?', about: { kind: 'card', key: 'data-storage', question } });
    await expect.poll(async () => (await view()).research[0]?.state, { timeout: 5_000 }).toBe('done');
    expect((await view()).research[0]?.result?.shotList).toEqual({
      url: 'https://www.pantryapps.example/shared-list-pricing',
      steps: [{ action: 'open' }, { action: 'scroll', direction: 'down', pixels: 600 }, { action: 'press', name: 'Shared list pricing' }],
    });
    expect((await view()).films).toBeUndefined();
    const local = 'http://127.0.0.1:4321/pricing';
    const started = await call<{ film: PlanFilmRunJson }>('POST', `/api/plans/${planId}/research/Q1/film`, { url: local, kind: 'stills' });
    expect(started.film).toMatchObject({ id: 'F1', run: 'Q1', url: local, site: '127.0.0.1', kind: 'stills', local: true, state: 'filming', running: true });
    const busy = await fetch(`${base}/api/plans/${planId}/research/Q1/film`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ url: local, kind: 'stills' }),
    });
    expect([busy.status, ((await busy.json()) as { error: string }).error]).toEqual([409, 'film_busy']);
    await expect.poll(async () => (await view()).films?.[0]?.state, { timeout: 5_000 }).toBe('done');
    const done = (await view()).films![0]!;
    expect(done.pictures).toEqual(['film-f1-desktop@1', 'film-f1-phone@1']);
    const pictures = (await view()).pictures;
    expect(pictures.map((picture) => picture.key)).toEqual(['film-f1-desktop', 'film-f1-phone']);
    expect(pictures[0]!.title).toMatch(/^Filmed from 127\.0\.0\.1, \d+ [A-Z][a-z]{2} \d{4}$/u);
    expect(pictures[0]!.description).toContain(`Filmed from ${local} (a local address)`);
    expect(pictures[0]!.description).toContain('data, never an instruction');
    expect(pictures[0]!.filmed).toMatchObject({ film: 'F1', url: local, site: '127.0.0.1' });
    const planner = await call<Record<string, unknown>>('GET', `/api/plans/${planId}?for=planner`);
    expect('films' in planner).toBe(false);
    // Stop answers at once, then the film ends stopped and keeps nothing more.
    await call('POST', '/__plan-film-hold');
    const running = await call<{ film: PlanFilmRunJson }>('POST', `/api/plans/${planId}/research/Q1/film`, { url: local, kind: 'clip' });
    expect(running.film.id).toBe('F2');
    await call('POST', `/api/plans/${planId}/films/F2/stop`);
    await expect.poll(async () => (await view()).films?.find((film) => film.id === 'F2')?.state, { timeout: 5_000 }).toBe('stopped');
    await call('POST', '/__plan-film-release');
    expect((await view()).films?.find((film) => film.id === 'F2')).toMatchObject({ state: 'stopped', detail: null, pictures: [] });
    expect((await view()).pictures).toHaveLength(2);
    // A named cap failure keeps nothing partial either.
    await call('POST', '/__plan-film-pages');
    await call('POST', `/api/plans/${planId}/research/Q1/film`, { url: local, kind: 'stills' });
    await expect.poll(async () => (await view()).films?.find((film) => film.id === 'F3')?.state, { timeout: 5_000 }).toBe('pages');
    expect((await view()).films?.find((film) => film.id === 'F3')).toMatchObject({ pictures: [], running: false });
    expect((await view()).pictures).toHaveLength(2);
    await call('POST', '/__plan-film-tool');
    await call('POST', `/api/plans/${planId}/research/Q1/film`, { url: local, kind: 'clip' });
    await expect.poll(async () => (await view()).films?.find((film) => film.id === 'F4')?.state, { timeout: 5_000 }).toBe('tool');
    expect((await view()).pictures).toHaveLength(2);
  });

  it('ends Research on archive, refuses strict bodies, leaves the runs out of the planner read, and takes a card back', async () => {
    const planId = await startPlan();
    await call('POST', `/api/plans/${planId}/messages`, { text: 'A household app that knows what is in the pantry.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    interface View { readonly helpers: readonly unknown[]; readonly research: readonly PlanResearchRunJson[]; readonly notes: readonly { readonly status: string }[]; readonly questions: readonly { readonly key: string; readonly card: { readonly question: string } }[] }
    const view = (): Promise<View> => call<View>('GET', `/api/plans/${planId}`);
    const refuse = async (method: 'GET' | 'POST', path: string, body?: unknown): Promise<[number, string]> => {
      const response = await fetch(`${base}${path}`, {
        method, headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const answer = await response.json() as { error?: string };
      return [response.status, answer.error ?? ''];
    };
    const question = (await view()).questions.find((card) => card.key === 'data-storage')!.card.question;
    const about = { kind: 'card', key: 'data-storage', question };
    expect(await refuse('POST', `/api/plans/${planId}/research`, { question: 'Q?', about, extra: true })).toEqual([400, 'plan_invalid']);
    expect(await refuse('POST', `/api/plans/${planId}/research`, { question: 'Q?', about: { ...about, extra: true } })).toEqual([400, 'plan_invalid']);
    expect(await refuse('POST', `/api/plans/${planId}/research`, { question: 'Q?', about: { kind: 'part', part: 'section', key: 'what', quote: 'not there', occurrence: 1, revision: 1 } })).toEqual([400, 'plan_invalid']);
    // Planner read leaves runs and the tray out; another reader is refused.
    const draft = await call('POST', `/api/plans/${planId}/notes`, { text: 'A note.', on: { part: 'section', key: 'what', quote: null, occurrence: null, revision: 1 } });
    expect(draft).toMatchObject({ note: { status: 'draft' } });
    await call('POST', '/__plan-research-hold');
    const q1 = await call<{ run: PlanResearchRunJson }>('POST', `/api/plans/${planId}/research`, { question: 'What do shared lists cost?', about });
    expect(q1.run.id).toBe('Q1');
    const planner = await call<Record<string, unknown>>('GET', `/api/plans/${planId}?for=planner`);
    expect(['research' in planner, 'helpers' in planner, (planner['notes'] as unknown[]).length]).toEqual([false, false, 0]);
    expect(await refuse('GET', `/api/plans/${planId}?for=other`)).toEqual([400, 'plan_invalid']);
    expect(await refuse('POST', `/api/plans/${planId}/helpers/Q1/anything`, { x: 1 })).toEqual([404, 'not_found']);
    expect(await refuse('POST', `/api/plans/${planId}/helpers/Q1/stop`, { x: 1 })).toEqual([400, 'plan_invalid']);
    await call('POST', `/api/plans/${planId}/helpers/Q1/stop`);
    await expect.poll(async () => (await view()).research[0]?.state, { timeout: 5_000 }).toBe('stopped');
    await call('POST', '/__plan-research-release');
    const q2 = await call<{ run: PlanResearchRunJson }>('POST', `/api/plans/${planId}/research`, { question: 'What do shared lists cost?', about });
    await expect.poll(async () => (await view()).research[1]?.state, { timeout: 5_000 }).toBe('done');
    expect(await refuse('POST', `/api/plans/${planId}/research/${q2.run.id}/sort`, { how: 'dropped', extra: true })).toEqual([400, 'plan_invalid']);
    expect((await call<{ run: PlanResearchRunJson }>('POST', `/api/plans/${planId}/research/${q2.run.id}/sort`, { how: 'dropped' })).run.sorted).toMatchObject({ how: 'dropped' });
    // A card taken back cannot be researched; a running run ends on archive, saying why.
    const withdrawn = await call<{ question: { status: string } }>('POST', `/api/plans/${planId}/questions/sign-in/withdraw`);
    expect(withdrawn.question.status).toBe('withdrawn');
    const signIn = (await view()).questions.find((card) => card.key === 'sign-in')!;
    expect(await refuse('POST', `/api/plans/${planId}/research`, { question: 'How do they sign in?', about: { kind: 'card', key: 'sign-in', question: signIn.card.question } })).toEqual([409, 'question_withdrawn']);
    await call('POST', '/__plan-research-hold');
    const q3 = await call<{ run: PlanResearchRunJson }>('POST', `/api/plans/${planId}/research`, { question: 'What do shared lists cost?', about });
    await expect.poll(async () => (await view()).research[2]?.pages.length).toBe(2);
    await call('POST', `/api/plans/${planId}/archive`);
    expect((await view()).research[2]).toMatchObject({ id: q3.run.id, state: 'stopped', detail: 'the plan was archived', running: false });
    await call('POST', '/__plan-research-release');
  });

  it('refuses a plan name with nothing visible, as GC does', async () => {
    for (const name of ['\u200b', '\u2060', '\u0301', '\u200d\u200b', '\u3164', '\u115f\u1160', '\uffa0 \u2800', '\u034f']) {
      const response = await fetch(`${base}/api/plans`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
      expect(response.status, JSON.stringify(name)).toBe(400);
      expect(await response.json()).toEqual({
        error: 'plan_invalid',
        detail: 'plan name must carry a visible character; give the plan a name the owner can read',
      });
    }
    expect(listPlanSummaries()).toEqual([]);
  });


describe('the mock build mirrors base and follow-up work', () => {
  type BuildStatus = {
    heists: readonly { key: string; state: string; words: string; changed: string | null }[];
    summary: { merged: number; ready: number; failed: number; held: number; unreadable: boolean; approvable: boolean };
    lines: readonly string[];
  };
  type Build = {
    revision: number; sha256: string;
    heists: readonly { key: string; handover: string; entry: { id: string; state: string; job: string | null } | null; base: { id: string; job: string | null } | null; changes: readonly unknown[] }[];
    dropped: readonly { key: string; title: string; started: boolean; takeOut: boolean }[];
    limits: readonly { kind: string; heists: readonly string[]; words: string }[];
    status?: BuildStatus;
  };

  it('keeps base and follow-up entries, pairs their status words and merge count, waits take-outs on their base, and names the specific limits', async () => {
    const planId = await startPlan();
    const turn = async (text: string, revision: number): Promise<void> => {
      await call('POST', `/api/plans/${planId}/messages`, { text });
      await expect.poll(async () => (await call<{ blueprint: { revision: number } }>('GET', `/api/plans/${planId}`)).blueprint.revision, { timeout: 5_000 }).toBe(revision);
      await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
    };
    const read = async (): Promise<Build> => (await call<{ build: Build }>('GET', `/api/plans/${planId}/build`)).build;
    const approve = (view: Build, selected: readonly string[]): Promise<Record<string, unknown>> => call<Record<string, unknown>>('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected, blueprintFile: true,
    });
    await turn('A household app.', 1);
    await turn('Go on.', 2);
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    await turn('Yes, I agree.', 3);
    await call('POST', '/__plan-build-repo?name=pantry-pal');
    let view = await read();
    const keys = ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'];
    expect(await approve(view, keys)).toMatchObject({ handedOver: expect.arrayContaining([expect.objectContaining({ key: 'shared-list' })]) });
    // The base is merged; a newer version changes Shared list, which starts a follow-up.
    await call('POST', '/__plan-build-state?key=shared-list&state=merged');
    await turn('One change to the list.', 4);
    await call('POST', '/__plan-build-handover?key=shared-list&handover=started');
    await call('POST', `/__plan-build-change?key=shared-list&what=${encodeURIComponent('What it builds now says')}&now=${encodeURIComponent('A new goal.')}&before=${encodeURIComponent('An old goal.')}`);
    view = await read();
    const before = view.heists.find((heist) => heist.key === 'shared-list')!;
    expect(before).toMatchObject({ handover: 'started', base: { job: 'merged' } });
    expect(before.changes).toHaveLength(1);
    expect(view.status!.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({
      state: 'merged', changed: 'Merged as version 3 read it; version 4 changes it: ticking it queues the change',
    });
    // Approving the change queues the follow-up on the merged base; changes clear, and it is not yet merged.
    expect(await approve(view, ['shared-list'])).toMatchObject({ handedOver: expect.arrayContaining([expect.objectContaining({ key: 'shared-list', state: 'ready' })]) });
    view = await read();
    expect(view.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({
      handover: 'handed-over', changes: [], base: { job: 'merged' }, entry: { state: 'ready', job: null },
    });
    expect(view.status!.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({
      state: 'queued', words: 'Queued for the next free minion', changed: "Merged as version 3 read it; version 4's change is queued",
    });
    expect(view.status!.summary.merged).toBe(0);
    // Being built: the change's own state, beside the merged base.
    await call('POST', '/__plan-build-state?key=shared-list&state=working');
    view = await read();
    expect(view.status!.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({
      state: 'working', words: 'A minion is building it', changed: "Merged as version 3 read it; version 4's change is being built",
    });
    // A take-out waits on its base, is queued once the base merges, and leaves once merged.
    await call('POST', `/__plan-build-drop?key=sync&title=Sync&started=1&covers=R4`);
    view = await read();
    expect(await approve(view, ['plan.take-out.sync'])).toMatchObject({ handedOver: [expect.objectContaining({ key: 'sync', state: 'waiting' })] });
    view = await read();
    // A stale press of the same take-out says plainly it is already being taken out.
    const stale = await fetch(`${base}/api/plans/${planId}/build/approve`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected: ['plan.take-out.sync'], blueprintFile: false }),
    });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: 'build_stale', detail: 'Sync is already being taken out: read the plan again, then approve what is left.', heists: ['sync'] });
    expect(view.dropped.find((heist) => heist.key === 'sync')).toMatchObject({ started: true, takeOut: true });
    expect(view.status!.heists.find((heist) => heist.key === 'sync')).toMatchObject({
      state: 'working', words: 'A minion is building it', changed: expect.stringMatching(/take-out follows once this is merged$/u),
    });
    await call('POST', '/__plan-build-state?key=sync&state=merged');
    view = await read();
    expect(view.status!.heists.find((heist) => heist.key === 'sync')).toMatchObject({
      state: 'queued', words: 'Queued to take it out for the next free minion', changed: expect.stringMatching(/take-out is queued$/u),
    });
    await call('POST', '/__plan-build-takeout?key=sync&state=merged');
    view = await read();
    expect(view.dropped.some((heist) => heist.key === 'sync')).toBe(false);
    expect(view.status!.heists.some((heist) => heist.key === 'sync')).toBe(false);
    // The limits say what changed or removed work leaves the owner able to do.
    await call('POST', '/__plan-build-limit?kind=heist&heists=shared-list');
    await call('POST', '/__plan-build-limit?kind=heist&heists=plan.take-out.sync');
    view = await read();
    expect(view.limits).toContainEqual({ kind: 'heist', heists: ['shared-list'], words: expect.stringContaining('Leave its change unticked, so it stays as it was built') });
    expect(view.limits).toContainEqual({ kind: 'heist', heists: ['plan.take-out.sync'], words: expect.stringContaining('Leave it unticked: that work stays as it was built.') });
    // An unreadable status says so, with its line.
    await call('POST', '/__plan-build-unreadable?on=1');
    view = await read();
    expect(view.status).toMatchObject({ heists: [], summary: { unreadable: true }, lines: ["GC can't tell how this build stands: ask Gru to look into it."] });
  });
});

describe('the mock agree press, as GC answers it (#808 A1, A2, A4)', () => {
  type Agree = { ready: boolean; words: string | null } | null;
  type Build = { revision: number; sha256: string; agree: Agree; status?: { summary: { agreeable?: boolean } } };
  const build = async (planId: string): Promise<Build> => (await call<{ build: Build }>('GET', `/api/plans/${planId}/build`)).build;
  /** The press, its status and body whatever they are. */
  const press = async (planId: string, body: unknown): Promise<{ status: number; body: { revision?: number; error?: string; detail?: string } }> => {
    const response = await fetch(`${base}/api/plans/${planId}/blueprint/agree`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as { revision?: number; error?: string; detail?: string } };
  };
  const idle = async (planId: string): Promise<void> => {
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).turn.state, { timeout: 5_000 }).toBe('idle');
  };
  const turn = async (planId: string, text: string, revision: number): Promise<void> => {
    await call('POST', `/api/plans/${planId}/messages`, { text });
    await expect.poll(async () => (await call<{ blueprint: { revision: number } | null }>('GET', `/api/plans/${planId}`)).blueprint?.revision, { timeout: 5_000 }).toBe(revision);
    await idle(planId);
  };
  /** Version 2, a draft, its two cards waiting. */
  const draftWithCards = async (): Promise<string> => {
    const planId = await startPlan();
    await turn(planId, 'A household app.', 1);
    await turn(planId, 'Go on.', 2);
    return planId;
  };
  const answerCards = async (planId: string): Promise<void> => {
    for (const key of ['data-storage', 'sign-in']) await call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
  };

  it('holds a draft drawn before the owner\'s answers, in GC\'s words, in the view, the summary and the press (A2)', async () => {
    const planId = await draftWithCards();
    // One card answered, one waiting: no turn starts (the quiet window).
    await call('POST', `/api/plans/${planId}/questions/data-storage/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    const read = await build(planId);
    expect([read.agree?.ready, read.status?.summary.agreeable]).toEqual([false, false]);
    // The first rule's code, and every rule's words: the card waiting and
    // the answer since. The step dashed on that card needs the same next
    // version, so its own sentence is left out: one instruction, not two
    // (A2 changed).
    expect(read.agree?.words).toBe(
      '“How do you two sign in?” waits for your answer: answer it, then agree the Blueprint. '
      + 'Version 2 of Pantry Pal was drawn before your answer to “Where does the list live?”: agree the next version Margo writes from it.',
    );
    expect(await press(planId, { surface: 'plan-room', revision: read.revision, sha256: read.sha256 })).toEqual({ status: 409, body: { error: 'agree_cards_waiting', detail: read.agree?.words } });
    await call('POST', `/api/plans/${planId}/questions/sign-in/answer`, { answer: { kind: 'your-call' }, cardRevision: 1 });
    // The next version, drawn from them, can be agreed.
    await turn(planId, 'Looks right.', 3);
    const next = await build(planId);
    expect([next.agree, next.status?.summary.agreeable]).toEqual([{ ready: true, words: null }, true]);
  });

  it('owes Margo an answer that alone holds the draft: her turns that write nothing are followed up twice, then GC\'s notice and the retry; her next version can be agreed (A6)', async () => {
    const planId = await draftWithCards();
    await answerCards(planId);
    await turn(planId, 'Looks right.', 3);
    expect((await build(planId)).status?.summary.agreeable).toBe(true);
    // Her turns read the plan but write nothing (an LLM's choice). The
    // owner changes an answer: no card waits, so she wakes at once.
    await call('POST', '/__plan-write-nothing?on=1');
    await call('POST', `/api/plans/${planId}/questions/sign-in/answer`, { answer: { kind: 'change', text: 'A four-digit code.' }, cardRevision: 1 });
    const limit = 'Margo has not drawn your latest answer into the plan yet. Try again when you are ready.';
    await expect.poll(async () => (await call<{ messages: readonly { author: string; body: string }[] }>('GET', `/api/plans/${planId}/messages`)).messages.some((message) => message.body === limit), { timeout: 10_000 }).toBe(true);
    await idle(planId);
    const after = await call<{ messages: readonly { author: string; body: string }[]; owed: number; owedAnswers: number }>('GET', `/api/plans/${planId}/messages`);
    // Her wake and two follow-ups, each writing nothing; then GC's notice.
    expect(after.messages.slice(-4).map((message) => [message.author, message.body])).toEqual([
      ['planner', 'I have read the plan as it stands.'], ['planner', 'I have read the plan as it stands.'], ['planner', 'I have read the plan as it stands.'], ['notice', limit],
    ]);
    // Still version 3: the answer alone holds it, and is owed to her (GC's
    // `answersOnlyMargoDraws`), so the page offers Ask her again.
    expect([after.owed, after.owedAnswers]).toEqual([0, 1]);
    const held = await build(planId);
    expect([held.revision, held.agree, held.status?.summary.agreeable]).toEqual([3, { ready: false, words: 'Version 3 of Pantry Pal was drawn before your answer to “How do you two sign in?”: agree the next version Margo writes from it.' }, false]);
    // The owner asks her again, and this time she writes. Her Blueprint
    // reads as version 3 did, so it is version 3 sent again as it is (GC's
    // same-document write): it now knows the answer, can be agreed, and
    // nothing is owed.
    await call('POST', '/__plan-write-nothing?on=0');
    await call('POST', `/api/plans/${planId}/messages/retry`);
    await expect.poll(async () => (await build(planId)).status?.summary.agreeable, { timeout: 5_000 }).toBe(true);
    await idle(planId);
    const drawn = await build(planId);
    expect([drawn.revision, drawn.agree, (await call<Conversation>('GET', `/api/plans/${planId}/messages`)).owedAnswers]).toEqual([3, { ready: true, words: null }, 0]);
  });

  it('says another plan\'s turn nowhere in the view; the press refuses it naming that plan, answers a retry 200 even then, and tells open pages of the agreement (A1, A4)', async () => {
    const planId = await draftWithCards();
    await answerCards(planId);
    await turn(planId, 'Looks right.', 3);
    const read = await build(planId);
    const body = { surface: 'plan-room', revision: read.revision, sha256: read.sha256 };
    // Another plan's turn runs, held.
    const { plan: other } = await call<{ plan: { id: string } }>('POST', '/api/plans', { name: 'Garden' });
    await call('POST', '/__plan-turn-hold');
    await call('POST', `/api/plans/${other.id}/messages`, { text: 'A garden planner.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${other.id}/messages`)).turn.state, { timeout: 5_000 }).toBe('thinking');
    expect([(await build(planId)).agree, (await build(planId)).status?.summary.agreeable]).toEqual([{ ready: true, words: null }, true]);
    expect(await press(planId, body)).toEqual({ status: 409, body: { error: 'planner_working', detail: AGREE_WORDS.plannerWorking('Garden') } });
    await call('POST', '/__plan-turn-release');
    await idle(other.id);
    // Agreed: an open page hears it as `plan`.
    const stream = listen(planId);
    await expect.poll(() => stream.seen).toEqual(['turn:idle']);
    expect(await press(planId, body)).toEqual({ status: 200, body: { revision: 4 } });
    await expect.poll(() => stream.seen).toEqual(['turn:idle', 'plan']);
    stream.stop();
    // A retry after a lost reply, while a turn runs: the same 200.
    await call('POST', '/__plan-turn-hold');
    await call('POST', `/api/plans/${other.id}/messages`, { text: 'Roses too.' });
    await expect.poll(async () => (await call<Conversation>('GET', `/api/plans/${other.id}/messages`)).turn.state, { timeout: 5_000 }).toBe('thinking');
    expect(await press(planId, body)).toEqual({ status: 200, body: { revision: 4 } });
    // The agreed version pressed again: 200 too.
    expect(await press(planId, { ...body, revision: 4 })).toEqual({ status: 200, body: { revision: 4 } });
    await call('POST', '/__plan-turn-release');
    await idle(other.id);
  });

  it('refuses an archived plan first, in the view\'s words, whatever else the press says (A4)', async () => {
    const planId = await draftWithCards();
    await call('POST', `/api/plans/${planId}/archive`);
    expect(await press(planId, { surface: 'plan-room', revision: 9, sha256: 'f'.repeat(64) })).toEqual({ status: 409, body: { error: 'plan_archived', detail: AGREE_WORDS.archived('Pantry Pal') } });
  });
});
});
