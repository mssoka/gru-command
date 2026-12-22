import { describe, expect, it } from 'vitest';
import { planHeistPartHashes } from '../src/plans/build-slice.js';
import { buildPlannerPrompt, changedSinceRead } from '../src/plans/planner.js';
import { ALL, entriesByHeist, handoffFixture, heistsWith, liveEntries, REPO, writeVersion, type HandoffFixture } from './helpers/plans-handoff-fixture.js';

/** Decision boards after a hand-over (#745 review, 2026-12-19): a board's
 * choice reaches only the heists it releases, a heist-published board is
 * approved from the board itself, its released heists wait for the choice
 * in the pipeline, and an answered board takes no second decision. */

const option = (id: string): Record<string, unknown> => ({
  id, label: id === 'list' ? 'A list' : 'A grid', consequence: `Choosing ${id} means this.`, tradeoffs: 'You give this up.',
});

const BOARD_BODY = {
  key: 'board-layout',
  question: 'How should the pantry look?',
  context: 'The shared list is where you check what you have.',
  recommendation: 'A list reads quickest in the shop.',
  recommendedOption: 'list',
  options: [option('list'), option('grid')],
};

/** Margo's board card on the plan, releasing `releases`. */
function askBoard(h: HandoffFixture, planId: string, releases: readonly string[]): void {
  h.ledger.askPlanQuestions(planId, [{ ...BOARD_BODY, kind: 'options', board: { releases } }]);
}

/** Admit a handed-over entry and start its job, as the pipeline would. */
function start(h: HandoffFixture, entry: { readonly id: string; readonly briefing: string }, title: string): void {
  h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitting' WHERE id = ?").run(entry.id);
  h.ledger.addJob({ id: entry.id, repo: REPO, title, briefing: entry.briefing });
  h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(entry.id);
  h.db.handle.prepare("UPDATE jobs SET status = 'working' WHERE id = ?").run(entry.id);
}

type HeistRow = { readonly key: string; readonly handover: string; readonly changes: readonly { readonly what: string }[] };

async function heists(h: HandoffFixture, planId: string): Promise<ReadonlyMap<string, HeistRow>> {
  const view = await h.buildView(planId) as unknown as { heists: HeistRow[] };
  return new Map(view.heists.map((heist) => [heist.key, heist]));
}

describe('a board decision reaches only the heists it releases (#745 review)', () => {
  it('keeps unrelated work as approved: no follow-up for a running heist, the choice only in released slices, and the Blueprint copy keeps it', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    askBoard(h, planId, ['shared-list']);
    // The heists the board does not release go while it waits, and one starts.
    expect((await h.approve(planId, ['barcode-scanning'], { blueprintFile: false })).status).toBe(200);
    start(h, entriesByHeist(h).get('barcode-scanning')!, 'Barcode scanning');
    const view = await h.buildView(planId);
    const decided = await h.call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected: ['shared-list'], blueprintFile: true,
      decision: { key: 'board-layout', optionId: 'grid', note: null, cardRevision: 1 },
    });
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    const after = await heists(h, planId);
    // The running heist the board never concerned is not offered a follow-up.
    expect(after.get('barcode-scanning')).toMatchObject({ handover: 'handed-over', changes: [] });
    expect(after.get('shared-list')).toMatchObject({ handover: 'handed-over' });
    // The choice is in the released heist's slice, not in the others'.
    const source = h.ledger.planBuildSource(planId, view.revision);
    expect([...planHeistPartHashes(source, 'shared-list')!.keys()]).toContain('decision-board-layout');
    for (const key of ['barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks']) {
      expect([...planHeistPartHashes(source, key)!.keys()], key).not.toContain('decision-board-layout');
    }
    expect(entriesByHeist(h).get('shared-list')!.briefing).toContain('A grid');
    const copy = JSON.parse(entriesByHeist(h).get('plan.blueprint')!.briefing) as { plan: { blueprintFile: { markdown: string } } };
    expect(copy.plan.blueprintFile.markdown).toContain('**How should the pantry look?** A grid.');
  });

  it('marks only the released heists changed when the board is answered separately after every heist was approved', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    askBoard(h, planId, ['quick-add', 'live-updates']);
    expect((await h.approve(planId, ['shared-list', 'barcode-scanning'], { blueprintFile: false })).status).toBe(200);
    start(h, entriesByHeist(h).get('shared-list')!, 'Shared list');
    const answered = await h.call('POST', `/api/plans/${planId}/questions/board-layout/answer`, {
      answer: { kind: 'option', optionId: 'grid' }, note: null, cardRevision: 1,
    });
    expect(answered.status).toBe(200);
    const after = await heists(h, planId);
    expect(after.get('shared-list')).toMatchObject({ handover: 'handed-over', changes: [] });
    expect(after.get('barcode-scanning')).toMatchObject({ handover: 'handed-over', changes: [] });
    expect(ALL.filter((key) => after.get(key)!.handover === 'new')).toEqual(['quick-add', 'live-updates', 'offline-ticks']);
  });
});

/** The designer heist, started, publishes its board with its own job token
 * (default releases: the heists that wait directly on it). */
async function publishFromDesigner(h: HandoffFixture): Promise<string> {
  const designer = entriesByHeist(h).get('shared-list')!;
  start(h, designer, 'Shared list');
  const token = h.jobTokens.mint(designer.id).reveal();
  const published = await h.call('POST', `/api/jobs/${designer.id}/plan-board`, BOARD_BODY, token);
  expect(published.status, JSON.stringify(published.body)).toBe(201);
  expect((published.body['question'] as { card: { board: { releases: string[] } } }).card.board.releases).toEqual(['quick-add', 'live-updates']);
  return designer.id;
}

/** The board's own approval, with the ticks the board sends. */
async function approveBoard(h: HandoffFixture, planId: string, selected: readonly string[], blueprintFile = false, cardRevision = 1): Promise<Awaited<ReturnType<HandoffFixture['call']>>> {
  const view = await h.buildView(planId);
  return h.call('POST', `/api/plans/${planId}/build/approve`, {
    surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected, blueprintFile,
    decision: { key: 'board-layout', optionId: 'grid', note: 'Grid for Sam.', cardRevision },
  });
}

describe('a heist-published board is approved from the board (#745 review)', () => {
  it('after every heist was approved: the approval itself hands the released heists over again with the choice, and what waits on them moves', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    const designerEntry = await publishFromDesigner(h);
    const before = entriesByHeist(h);
    // The board sends no ticks: its released heists read as handed over.
    const approved = await approveBoard(h, planId, []);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    const handed = (approved.body['handedOver'] as { key: string }[]).map((item) => item.key).sort();
    expect(handed).toEqual(['live-updates', 'offline-ticks', 'quick-add']);
    const after = entriesByHeist(h);
    for (const key of ['quick-add', 'live-updates']) {
      expect(after.get(key)!.id, key).not.toBe(before.get(key)!.id);
      expect(after.get(key)!.briefing, key).toContain('A grid');
      expect(after.get(key)!.briefing, key).toContain('Grid for Sam.');
    }
    // The publisher is not handed over again, and unrelated work stays.
    expect(after.get('shared-list')!.id).toBe(designerEntry);
    expect(after.get('barcode-scanning')!.id).toBe(before.get('barcode-scanning')!.id);
    const view = await heists(h, planId);
    expect(ALL.filter((key) => view.get(key)!.handover !== 'handed-over')).toEqual([]);
  });

  it('with only the designer approved first: the board ticks its released heists and the approval goes through', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list', 'barcode-scanning'], { blueprintFile: false })).status).toBe(200);
    await publishFromDesigner(h);
    const approved = await approveBoard(h, planId, ['quick-add', 'live-updates']);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect((approved.body['handedOver'] as { key: string }[]).map((item) => item.key).sort()).toEqual(['live-updates', 'quick-add']);
    const view = await heists(h, planId);
    expect(view.get('shared-list')).toMatchObject({ handover: 'handed-over', changes: [] });
    expect(entriesByHeist(h).get('quick-add')!.briefing).toContain('A grid');
  });
});

const merge = (h: HandoffFixture, entryId: string): void => {
  h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(entryId);
};

describe('released heists wait for the board\'s choice in the pipeline (#745 review)', () => {
  it('holds the not-started entries a heist-published board releases, so they never start before the choice; the approval replaces them', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    const designer = await publishFromDesigner(h);
    const held = entriesByHeist(h);
    for (const key of ['quick-add', 'live-updates']) {
      expect(h.ledger.getPipelineEntry(held.get(key)!.id)!.holdReason, key).toBe('the board “How should the pantry look?” decides it: approve your choice to start it');
    }
    expect(h.ledger.getPipelineEntry(held.get('offline-ticks')!.id)!.holdReason).toBeNull();
    // The designer merges while the board still waits: its dependents stay put.
    merge(h, designer);
    expect(h.pipeline.assess([held.get('live-updates')!.id]).get(held.get('live-updates')!.id)).toBe('waiting');
    const view = await heists(h, planId);
    expect(view.get('live-updates')).toMatchObject({ handover: 'handed-over' });
    // The board's approval replaces them with entries that carry the choice and start.
    expect((await approveBoard(h, planId, [])).status).toBe(200);
    const after = entriesByHeist(h);
    expect(h.ledger.getPipelineEntry(held.get('live-updates')!.id)!.state).toBe('cancelled');
    expect(h.ledger.getPipelineEntry(after.get('live-updates')!.id)!.holdReason).toBeNull();
    expect(h.pipeline.assess([after.get('live-updates')!.id]).get(after.get('live-updates')!.id)).toBe('ready');
  });

  it('holds at Margo\'s board ask too, and a withdrawn board, or an archived plan, lets its heists go as they are', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    askBoard(h, planId, ['barcode-scanning']);
    const entry = entriesByHeist(h).get('barcode-scanning')!;
    expect(h.ledger.getPipelineEntry(entry.id)!.holdReason).toContain('the board “How should the pantry look?” decides it');
    expect(h.pipeline.assess([entry.id]).get(entry.id)).toBe('waiting');
    h.ledger.withdrawPlanQuestion(planId, 'board-layout');
    expect(h.ledger.getPipelineEntry(entry.id)!.holdReason).toBeNull();
    expect(h.pipeline.assess([entry.id]).get(entry.id)).toBe('ready');
    // Asked again, it holds again; archiving the plan ends the board's hold.
    askBoard(h, planId, ['barcode-scanning']);
    expect(h.ledger.getPipelineEntry(entry.id)!.holdReason).toContain('decides it');
    h.ledger.archivePlan(planId);
    expect(h.ledger.getPipelineEntry(entry.id)!.holdReason).toBeNull();
  });

  it('follows a reworded board\'s releases and never takes over or clears someone else\'s hold', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    const entries = entriesByHeist(h);
    h.ledger.holdPipelineEntry({ id: entries.get('shared-list')!.id, reason: 'I want to see the design first', by: 'owner' });
    askBoard(h, planId, ['shared-list', 'barcode-scanning']);
    expect(h.ledger.getPipelineEntry(entries.get('shared-list')!.id)!.holdReason).toBe('I want to see the design first');
    expect(h.ledger.getPipelineEntry(entries.get('barcode-scanning')!.id)!.holdReason).toContain('decides it');
    // Margo narrows the board to Shared list: Barcode scanning goes as it is.
    askBoard(h, planId, ['shared-list']);
    expect(h.ledger.getPipelineEntry(entries.get('barcode-scanning')!.id)!.holdReason).toBeNull();
    h.ledger.withdrawPlanQuestion(planId, 'board-layout');
    expect(h.ledger.getPipelineEntry(entries.get('shared-list')!.id)!.holdReason).toBe('I want to see the design first');
  });
});

describe('an answered board takes no second decision (#745 review)', () => {
  it('refuses a different choice on a board already decided, in one line, and changes nothing', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    askBoard(h, planId, ['shared-list']);
    expect((await approveBoard(h, planId, ['shared-list'])).status).toBe(200);
    const approvals = h.ledger.planBuildState(planId)!.approval.approvalId;
    const entries = h.ledger.listPipelineEntries().length;
    const view = await h.buildView(planId);
    const again = await h.call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected: [], blueprintFile: false,
      decision: { key: 'board-layout', optionId: 'list', note: null, cardRevision: 1 },
    });
    expect(again.status).toBe(409);
    expect(again.body).toMatchObject({ error: 'question_answered' });
    expect(again.body['detail']).toBe('The board “How should the pantry look?” is already decided: A grid (note: Grid for Sam.). A different choice needs a new board: ask Margo for one.');
    expect(h.ledger.getPlanView(planId).questions.find((question) => question.key === 'board-layout')!.answer).toEqual({ kind: 'option', optionId: 'grid' });
    expect(h.ledger.planBuildState(planId)!.approval.approvalId).toBe(approvals);
    expect(h.ledger.listPipelineEntries().length).toBe(entries);
  });
});

const PICTURE = { kind: 'drawing', mediaType: 'image/svg+xml', description: 'What it looks like.', reads: [], width: 390, height: 600, bytes: 120 } as const;
let files = 0;
/** A picture file name as GC's store names one. */
const fileName = (): string => `p-00000000-0000-4000-8000-${String((files += 1)).padStart(12, '0')}.json`;

/** Margo draws `keys` in turns of at most eight. */
function margoDraws(h: HandoffFixture, planId: string, keys: readonly string[]): void {
  for (let at = 0; at < keys.length; at += 8) {
    h.ledger.beginPlannerTurn(planId);
    for (const key of keys.slice(at, at + 8)) {
      h.ledger.addPlanPicture(planId, key, { ...PICTURE, title: key }, () => ({ file: fileName(), sha256: 'b'.repeat(64) }));
    }
    h.ledger.endPlannerTurn(planId);
  }
}

/** How many of the plan's picture versions count against its budget, read
 * from the refusal of a picture too big for any plan. */
function counted(h: HandoffFixture, planId: string): number {
  h.ledger.beginPlannerTurn(planId);
  try {
    h.ledger.addPlanPicture(planId, 'probe', { ...PICTURE, title: 'probe', bytes: 300_000_000 }, () => ({ file: fileName(), sha256: 'c'.repeat(64) }));
  } catch (error) {
    const said = (error as Error).message;
    const pictures = /holds (\d+) pictures/u.exec(said);
    if (pictures !== null) return Number(pictures[1]);
    const bytes = /hold (\d+) bytes/u.exec(said);
    if (bytes !== null) return Number(bytes[1]) / PICTURE.bytes;
    throw error;
  } finally {
    h.ledger.endPlannerTurn(planId);
  }
  throw new Error('a picture too big for any plan was stored');
}

describe('a board\'s spent pictures leave the plan\'s picture budget (#745 review)', () => {
  it('stops counting versions only a decided, withdrawn or reworded board showed, or an ended heist posted, unless something live still names them', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    const designer = entriesByHeist(h).get('shared-list')!;
    start(h, designer, 'Shared list');
    const token = h.jobTokens.mint(designer.id).reveal();
    for (let n = 0; n < 12; n += 1) {
      h.ledger.addPlanPictureFromJob(designer.id, `d-${n}`, { ...PICTURE, title: `d-${n}` }, () => ({ file: fileName(), sha256: String(n).padStart(64, '0') }), String(n).padStart(64, '0'));
    }
    margoDraws(h, planId, Array.from({ length: 47 }, (_, n) => `m-${n}`));
    margoDraws(h, planId, ['m-board']);
    expect(counted(h, planId)).toBe(60);
    const board = (pictures: readonly string[]): Record<string, unknown> => ({
      ...BOARD_BODY, options: BOARD_BODY.options.map((item, at) => ({ ...item, pictures: [pictures[at]!] })),
    });
    expect((await h.call('POST', `/api/jobs/${designer.id}/plan-board`, board(['d-0', 'd-1']), token)).status).toBe(201);
    expect(counted(h, planId)).toBe(60);
    // Reworded past d-0 and d-1: nothing live names them now.
    expect((await h.call('POST', `/api/jobs/${designer.id}/plan-board`, board(['d-2', 'd-3']), token)).status).toBe(201);
    expect(counted(h, planId)).toBe(58);
    // Decided: the board's pictures are spent.
    const decided = await approveBoard(h, planId, [], false, 2);
    expect(decided.status, JSON.stringify(decided.body)).toBe(200);
    expect(counted(h, planId)).toBe(56);
    // The designer's work is over: what it posted and nothing names is spent.
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(designer.id);
    expect(counted(h, planId)).toBe(48);
    // Margo's own board, withdrawn: its picture is spent too.
    h.ledger.askPlanQuestions(planId, [{ ...BOARD_BODY, key: 'board-colour', options: BOARD_BODY.options.map((item) => ({ ...item, pictures: ['m-board'] })), kind: 'options', board: { releases: [] } }]);
    expect(counted(h, planId)).toBe(48);
    h.ledger.withdrawPlanQuestion(planId, 'board-colour');
    expect(counted(h, planId)).toBe(47);
    // A spent picture the Blueprint names again counts again.
    writeVersion(h, planId, (doc) => ({ ...doc, pictures: { what: ['d-2'] } }));
    expect(counted(h, planId)).toBe(48);
  });
});

describe('a board approval starts no Margo turn (owner ruling 2026-12-19)', () => {
  it('records the board choice with no wake claim, while a deck answer and a board answered on its own still claim', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    const answered = (key: string): readonly Record<string, unknown>[] => h.ledger.listEvents({ limit: 500 })
      .filter((event) => event.kind === 'plan.question.answered' && (event.payload as { key?: unknown }).key === key)
      .map((event) => event.payload as Record<string, unknown>);
    const claimed = (key: string, plan = planId): boolean => h.ledger.planAnswerWakeClaims(plan).some((claim) => claim.key === key);
    askBoard(h, planId, ['shared-list']);
    const approved = await approveBoard(h, planId, ['shared-list']);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(answered('board-layout')).toHaveLength(1);
    expect(answered('board-layout')[0]!['wakeClaim']).toBeUndefined();
    expect(claimed('board-layout')).toBe(false);
    // Nor does it count as owed: no Retry offer on the Plan page, no boot turn.
    const owedKeys = (): readonly string[] => h.ledger.plannerOwedAnswers(planId).map((question) => question.key);
    expect(owedKeys()).not.toContain('board-layout');
    // A board answered on its own, outside the approval, still wakes her.
    h.ledger.askPlanQuestions(planId, [{ ...BOARD_BODY, key: 'board-colour', kind: 'options', board: { releases: [] } }]);
    const own = await h.call('POST', `/api/plans/${planId}/questions/board-colour/answer`, { answer: { kind: 'option', optionId: 'list' }, note: null, cardRevision: 1 });
    expect(own.status, JSON.stringify(own.body)).toBe(200);
    expect(claimed('board-colour')).toBe(true);
    expect(owedKeys()).toContain('board-colour');
    // Her next turn is still told the approved choice, once.
    const begun = h.ledger.beginPlannerTurn(planId);
    expect(changedSinceRead(begun.view, begun.dealt).answered.map((question) => question.key)).toContain('board-layout');
    h.ledger.endPlannerTurn(planId);
    // So does an ordinary card answered in the deck (a plan still drafting).
    const drafting = h.ledger.createPlan({ name: 'Weekly shop', repo: null }, () => false).id;
    h.ledger.askPlanQuestions(drafting, [{ ...BOARD_BODY, key: 'shop-day', kind: 'options' }]);
    const deck = await h.call('POST', `/api/plans/${drafting}/questions/shop-day/answer`, { answer: { kind: 'option', optionId: 'grid' }, note: null, cardRevision: 1 });
    expect(deck.status, JSON.stringify(deck.body)).toBe(200);
    expect(claimed('shop-day', drafting)).toBe(true);
  });
});

describe('Ask for another take on a heist\'s board tells Margo who published it (#745 review)', () => {
  it('names the publishing heist, and whether it still runs, on the owner\'s words about its board; Margo\'s own board reads as before', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    const designer = await publishFromDesigner(h);
    h.ledger.askPlanQuestions(planId, [{ ...BOARD_BODY, key: 'board-colour', kind: 'options', board: { releases: [] } }]);
    h.ledger.addPlanOwnerMessage(planId, { text: 'Show me a darker list too.', questionKey: 'board-layout' });
    h.ledger.addPlanOwnerMessage(planId, { text: 'And a warmer colour.', questionKey: 'board-colour' });
    const prompt = (): string => {
      const view = h.ledger.getPlanView(planId);
      return buildPlannerPrompt({
        plan: view.plan, ops: { baseUrl: 'http://127.0.0.1:7665', configPath: 'config.toml' },
        owed: h.ledger.pendingPlanMessages(planId), recap: [], answered: [], questions: view.questions,
      });
    };
    expect(h.ledger.getPlanView(planId).questions.find((question) => question.key === 'board-layout')).toMatchObject({ publishedBy: { heist: 'shared-list', jobId: designer, running: true } });
    expect(prompt()).toContain('The owner says, about the card "board-layout", a decision board the heist "shared-list" published while it builds (GC has no way to pass your words to a running heist: you cannot make its stills again; reword the board with your own drawings, or tell the owner the heist made these options):');
    expect(prompt()).toContain('The owner says, about the card "board-colour":');
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(designer);
    expect(prompt()).toContain('The owner says, about the card "board-layout", a decision board the heist "shared-list" published, whose work has ended (');
  });
});

// ---------------------------------------------------------------------
// Several boards open at once (#819)
// ---------------------------------------------------------------------

const QUESTIONS: Readonly<Record<string, string>> = { 'board-a': 'How should A look?', 'board-b': 'How should B look?', 'board-c': 'How should C look?' };
const holdOf = (key: string): string => `the board “${QUESTIONS[key]}” decides it: approve your choice to start it`;

/** Margo's board `key`, releasing `releases`; asked again, it is reworded. */
function ask(h: HandoffFixture, planId: string, key: string, releases: readonly string[]): void {
  h.ledger.askPlanQuestions(planId, [{ ...BOARD_BODY, key, question: QUESTIONS[key], kind: 'options', board: { releases } }]);
}

/** Approve board `key` as its page does, over the route. */
async function choose(h: HandoffFixture, planId: string, key: string, selected: readonly string[] = [], more: Record<string, unknown> = {}): Promise<Awaited<ReturnType<HandoffFixture['call']>>> {
  const view = await h.buildView(planId);
  const cardRevision = h.ledger.getPlanView(planId).questions.find((question) => question.key === key)!.cardRevision;
  return h.call('POST', `/api/plans/${planId}/build/approve`, {
    surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected, blueprintFile: false,
    decision: { key, optionId: 'grid', note: `Chosen on ${key}.`, cardRevision }, ...more,
  });
}
const went = (reply: Awaited<ReturnType<HandoffFixture['call']>>): readonly string[] => {
  expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  return (reply.body['handedOver'] as { key: string }[]).map((item) => item.key).sort();
};
const entryOf = (h: HandoffFixture, key: string) => h.ledger.getPipelineEntry(liveEntries(h).get(key)!.id)!;
const stateOf = (h: HandoffFixture, key: string): string | undefined => h.pipeline.assess([entryOf(h, key).id]).get(entryOf(h, key).id);

async function handedOverPlan(): Promise<{ readonly h: HandoffFixture; readonly planId: string }> {
  const h = await handoffFixture();
  const planId = h.agreedPlan();
  expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
  return { h, planId };
}

/** Shared list and Barcode scanning run, and each publishes its board with
 * its default releases: Quick add waits on both, so both release it. */
async function twoDesigners(): Promise<{ readonly h: HandoffFixture; readonly planId: string }> {
  const { h, planId } = await handedOverPlan();
  for (const [key, heist, title] of [['board-a', 'shared-list', 'Shared list'], ['board-b', 'barcode-scanning', 'Barcode scanning']] as const) {
    const entry = entriesByHeist(h).get(heist)!;
    start(h, entry, title);
    const published = await h.call('POST', `/api/jobs/${entry.id}/plan-board`, { ...BOARD_BODY, key, question: QUESTIONS[key] }, h.jobTokens.mint(entry.id).reveal());
    expect(published.status, JSON.stringify(published.body)).toBe(201);
  }
  return { h, planId };
}

/** Both designers' boards approved, `first` first: Quick add waits for the
 * second choice whatever merges, then starts with both. */
async function bothOrders(first: 'board-a' | 'board-b', second: 'board-a' | 'board-b'): Promise<void> {
  const { h, planId } = await twoDesigners();
  expect(went(await choose(h, planId, first))).toContain('quick-add');
  expect(entryOf(h, 'quick-add').holdReason).toBe(holdOf(second));
  expect(entryOf(h, 'quick-add').briefing).toContain(`Chosen on ${first}.`);
  for (const key of ['shared-list', 'barcode-scanning']) merge(h, entriesByHeist(h).get(key)!.id);
  expect(stateOf(h, 'quick-add')).toBe('waiting');
  expect(went(await choose(h, planId, second))).toContain('quick-add');
  expect(entryOf(h, 'quick-add').holdReason).toBeNull();
  expect(entryOf(h, 'quick-add').briefing).toContain('Chosen on board-a.');
  expect(entryOf(h, 'quick-add').briefing).toContain('Chosen on board-b.');
  expect(stateOf(h, 'quick-add')).toBe('ready');
}

describe('several boards open at once (#819)', () => {
  it('two heist-published boards that release one heist: the first approved from Shared list\'s board, it starts only after both', async () => {
    await bothOrders('board-a', 'board-b');
  });

  it('two heist-published boards that release one heist: the first approved from Barcode scanning\'s board, it starts only after both', async () => {
    await bothOrders('board-b', 'board-a');
  });

  it('disjoint boards, one heist queued behind the other: the upstream board first hands the downstream heist over still held', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['live-updates']);
    ask(h, planId, 'board-b', ['offline-ticks']);
    expect(went(await choose(h, planId, 'board-a'))).toEqual(['live-updates', 'offline-ticks']);
    // Offline ticks only moved: the other board holds its new entry.
    expect(entryOf(h, 'live-updates').holdReason).toBeNull();
    expect(entryOf(h, 'offline-ticks').holdReason).toBe(holdOf('board-b'));
    expect(went(await choose(h, planId, 'board-b'))).toEqual(['offline-ticks']);
    expect(entryOf(h, 'offline-ticks').holdReason).toBeNull();
    expect(entryOf(h, 'live-updates').briefing).toContain('Chosen on board-a.');
  });

  it('disjoint boards, one heist queued behind the other: the downstream board first goes through too', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['live-updates']);
    ask(h, planId, 'board-b', ['offline-ticks']);
    expect(went(await choose(h, planId, 'board-b'))).toEqual(['offline-ticks']);
    expect(entryOf(h, 'live-updates').holdReason).toBe(holdOf('board-a'));
    expect(went(await choose(h, planId, 'board-a'))).toEqual(['live-updates', 'offline-ticks']);
    for (const key of ['live-updates', 'offline-ticks']) expect(entryOf(h, key).holdReason, key).toBeNull();
    expect(entryOf(h, 'offline-ticks').briefing).toContain('Chosen on board-b.');
  });

  it('a newer version that changes the released heist and one queued behind it: one approval of the board hands both over', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['live-updates']);
    writeVersion(h, planId, (doc) => ({ ...doc, build: { heists: (doc['build'] as { heists: Record<string, unknown>[] }).heists.map((heist) => (['live-updates', 'offline-ticks'].includes(heist['key'] as string) ? { ...heist, goal: `${heist['goal'] as string} And quickly.` } : heist)) } }));
    expect((await heists(h, planId)).get('offline-ticks')!.handover).toBe('changed');
    expect(went(await choose(h, planId, 'board-a'))).toEqual(['live-updates', 'offline-ticks']);
    for (const key of ['live-updates', 'offline-ticks']) expect(entryOf(h, key).briefing, key).toContain('And quickly.');
  });

  it('disjoint boards and a newer version that changes the upstream heist: the downstream board takes it along, still held by its own board', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['live-updates']);
    ask(h, planId, 'board-b', ['offline-ticks']);
    writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('live-updates', (heist) => ({ ...heist, goal: 'Both phones update at once.' })) }));
    expect(went(await choose(h, planId, 'board-b'))).toEqual(['live-updates', 'offline-ticks']);
    expect(entryOf(h, 'live-updates').holdReason).toBe(holdOf('board-a'));
    expect(entryOf(h, 'offline-ticks').holdReason).toBeNull();
    expect(went(await choose(h, planId, 'board-a'))).toEqual(['live-updates', 'offline-ticks']);
    expect(entryOf(h, 'live-updates').holdReason).toBeNull();
  });

  it('three boards on one heist never handed over: only the last choice starts it, with all three in its briefing', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    for (const key of ['board-a', 'board-b', 'board-c']) ask(h, planId, key, ['shared-list']);
    expect(went(await choose(h, planId, 'board-b', ['shared-list']))).toEqual(['shared-list']);
    expect(entryOf(h, 'shared-list').holdReason).toBe(holdOf('board-a'));
    expect(went(await choose(h, planId, 'board-a'))).toEqual(['shared-list']);
    expect(entryOf(h, 'shared-list').holdReason).toBe(holdOf('board-c'));
    expect(stateOf(h, 'shared-list')).toBe('waiting');
    expect(went(await choose(h, planId, 'board-c'))).toEqual(['shared-list']);
    expect(stateOf(h, 'shared-list')).toBe('ready');
    for (const key of ['board-a', 'board-b', 'board-c']) expect(entryOf(h, 'shared-list').briefing).toContain(`Chosen on ${key}.`);
  });

  it('with minions free and everything it waits for merged, the pass after the first approval starts what is free and never the shared heist', async () => {
    const { h, planId } = await twoDesigners();
    for (const key of ['shared-list', 'barcode-scanning']) merge(h, entriesByHeist(h).get(key)!.id);
    const started = (): readonly string[] => h.dispatch.mock.calls.map(([input]) => input.title);
    h.room.free = 5;
    expect(went(await choose(h, planId, 'board-a'))).toEqual(['live-updates', 'offline-ticks', 'quick-add']);
    await h.pipeline.whenIdle();
    expect(started()).toEqual(['Live updates']);
    expect(went(await choose(h, planId, 'board-b'))).toEqual(['quick-add']);
    await h.pipeline.whenIdle();
    expect(started()).toEqual(['Live updates', 'Quick add']);
  });

  it('a shared heist stays held by the other board when the one that held it is withdrawn, or reworded to release less', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['shared-list', 'barcode-scanning']);
    ask(h, planId, 'board-b', ['shared-list', 'barcode-scanning']);
    for (const key of ['shared-list', 'barcode-scanning']) expect(entryOf(h, key).holdReason, key).toBe(holdOf('board-a'));
    ask(h, planId, 'board-a', ['barcode-scanning']);
    expect(entryOf(h, 'shared-list').holdReason).toBe(holdOf('board-b'));
    expect(entryOf(h, 'barcode-scanning').holdReason).toBe(holdOf('board-a'));
    h.ledger.withdrawPlanQuestion(planId, 'board-a');
    expect(entryOf(h, 'barcode-scanning').holdReason).toBe(holdOf('board-b'));
    expect(stateOf(h, 'barcode-scanning')).toBe('waiting');
    h.ledger.withdrawPlanQuestion(planId, 'board-b');
    for (const key of ['shared-list', 'barcode-scanning']) expect(stateOf(h, key), key).toBe('ready');
  });

  it('a board answered on its own keeps the heist waiting for its choice, whichever board held it', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['quick-add']);
    ask(h, planId, 'board-b', ['quick-add']);
    const answer = (key: string) => h.call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'option', optionId: 'grid' }, note: null, cardRevision: 1 });
    // B decides while A holds the entry; A goes away: the entry lacks B's choice.
    expect((await answer('board-b')).status).toBe(200);
    h.ledger.withdrawPlanQuestion(planId, 'board-a');
    expect(entryOf(h, 'quick-add').holdReason).toBe(holdOf('board-b'));
    // A board asked again holds with it; its approval carries B's choice too.
    ask(h, planId, 'board-c', ['quick-add']);
    expect(went(await choose(h, planId, 'board-c'))).toEqual(['quick-add']);
    expect(entryOf(h, 'quick-add').holdReason).toBeNull();
    expect(entryOf(h, 'quick-add').briefing).toContain(QUESTIONS['board-b']!);
  });

  it('answering the board that holds the heist on its own leaves it held, and the other board\'s approval carries both', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['quick-add']);
    ask(h, planId, 'board-b', ['quick-add']);
    expect((await h.call('POST', `/api/plans/${planId}/questions/board-a/answer`, { answer: { kind: 'option', optionId: 'grid' }, note: null, cardRevision: 1 })).status).toBe(200);
    expect(entryOf(h, 'quick-add').holdReason).toBe(holdOf('board-a'));
    // The waves still wait for board B.
    const waves = await h.approve(planId, ['quick-add'], { blueprintFile: false });
    expect(waves.body).toMatchObject({ error: 'build_held' });
    expect(went(await choose(h, planId, 'board-b'))).toEqual(['quick-add']);
    expect(entryOf(h, 'quick-add').holdReason).toBeNull();
    for (const key of ['board-a', 'board-b']) expect(entryOf(h, 'quick-add').briefing).toContain(QUESTIONS[key]!);
  });

  it('a hold Gru or the owner placed goes with the heist onto its new entry; let go, an open board holds it', async () => {
    const { h, planId } = await handedOverPlan();
    h.ledger.holdPipelineEntry({ id: entryOf(h, 'offline-ticks').id, reason: 'Wait for the new phone', by: 'gru' });
    ask(h, planId, 'board-a', ['live-updates']);
    ask(h, planId, 'board-b', ['offline-ticks']);
    const before = entryOf(h, 'offline-ticks').id;
    expect(went(await choose(h, planId, 'board-a'))).toEqual(['live-updates', 'offline-ticks']);
    const moved = entryOf(h, 'offline-ticks');
    expect(moved.id).not.toBe(before);
    expect(moved.holdReason).toBe('Wait for the new phone');
    expect(h.ledger.latestEventByPayloadField('pipeline.held', 'entry_id', moved.id)!.payload).toMatchObject({ by: 'gru', reason: 'Wait for the new phone' });
    h.ledger.clearPipelineHold({ id: moved.id, by: 'gru' });
    expect(entryOf(h, 'offline-ticks').holdReason).toBe(holdOf('board-b'));
  });

  it('archiving the plan lets go every board\'s hold', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['shared-list']);
    ask(h, planId, 'board-b', ['shared-list']);
    h.ledger.archivePlan(planId);
    expect(entryOf(h, 'shared-list').holdReason).toBeNull();
  });

  it('other holds still block a board: a conflict card on its heist, and the waves while a board is open', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['live-updates']);
    ask(h, planId, 'board-b', ['offline-ticks']);
    // From the waves, a heist queued behind a board's heist waits as before.
    writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('offline-ticks', (heist) => ({ ...heist, goal: 'Ticks wait on the phone.' })) }));
    expect((await h.approve(planId, ['offline-ticks'], { blueprintFile: false })).body).toMatchObject({ error: 'build_held' });
    // An ordinary answer changed since the version holds its heists, whoever presses.
    expect((await h.call('POST', `/api/plans/${planId}/questions/sign-in/answer`, { answer: { kind: 'text', text: 'A code on the fridge' }, note: null, cardRevision: 1 })).status).toBe(200);
    const holds = (await h.buildView(planId)).holds.filter((hold) => hold.board !== true);
    expect(holds.length).toBeGreaterThan(0);
    ask(h, planId, 'board-c', [holds[0]!.heists[0]!]);
    const refused = await choose(h, planId, 'board-c');
    expect(refused.status).toBe(409);
    expect(refused.body['detail']).toContain('for Margo to redraw it with your answer');
  });

  /** The owner changes a board's answer on its card, outside an approval. */
  async function answer(h: HandoffFixture, planId: string, key: string, optionId: string, note: string | null = null): Promise<void> {
    const cardRevision = h.ledger.getPlanView(planId).questions.find((question) => question.key === key)!.cardRevision;
    const reply = await h.call('POST', `/api/plans/${planId}/questions/${key}/answer`, { answer: { kind: 'option', optionId }, note, cardRevision });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
  }

  it('an entry that carries an answered board\'s choice is not held for it, however often the answer went back and forth', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['quick-add']);
    ask(h, planId, 'board-b', ['quick-add']);
    expect(went(await choose(h, planId, 'board-a'))).toEqual(['quick-add']);
    await answer(h, planId, 'board-a', 'list');
    await answer(h, planId, 'board-a', 'grid', 'Chosen on board-a.');
    expect(entryOf(h, 'quick-add').holdReason).toBe(holdOf('board-b'));
    h.ledger.withdrawPlanQuestion(planId, 'board-b');
    expect((await heists(h, planId)).get('quick-add')!.handover).toBe('handed-over');
    expect(entryOf(h, 'quick-add').holdReason).toBeNull();
    // Changed for good while another board held it: the next hold is A's.
    ask(h, planId, 'board-c', ['quick-add']);
    await answer(h, planId, 'board-a', 'list');
    h.ledger.withdrawPlanQuestion(planId, 'board-c');
    expect(entryOf(h, 'quick-add').holdReason).toBe(holdOf('board-a'));
  });

  it('changing an answered board\'s answer holds the entries that carry the old one, until the waves hand them over again or it is changed back', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['shared-list']);
    expect(went(await choose(h, planId, 'board-a'))).toContain('shared-list');
    await answer(h, planId, 'board-a', 'list');
    const old = entryOf(h, 'shared-list');
    expect(old.holdReason).toBe(holdOf('board-a'));
    // Changed back, the entry carries the answer again and goes.
    await answer(h, planId, 'board-a', 'grid', 'Chosen on board-a.');
    expect(entryOf(h, 'shared-list')).toMatchObject({ id: old.id, holdReason: null });
    expect(stateOf(h, 'shared-list')).toBe('ready');
    // A note is part of the choice.
    await answer(h, planId, 'board-a', 'grid', 'With big photos.');
    expect(entryOf(h, 'shared-list').holdReason).toBe(holdOf('board-a'));
    expect((await heists(h, planId)).get('shared-list')!.handover).toBe('changed');
    const waves = await h.approve(planId, ['shared-list'], { blueprintFile: false });
    expect(went(waves)).toContain('shared-list');
    expect(entryOf(h, 'shared-list').id).not.toBe(old.id);
    expect(entryOf(h, 'shared-list').holdReason).toBeNull();
    expect(entryOf(h, 'shared-list').briefing).toContain('With big photos.');
    // Once it runs, a changed answer is a follow-up: nothing is held.
    const { id } = entryOf(h, 'shared-list');
    start(h, entryOf(h, 'shared-list'), 'Shared list');
    await answer(h, planId, 'board-a', 'list');
    expect(h.ledger.getPipelineEntry(id)).toMatchObject({ state: 'admitted', holdReason: null });
  });

  it('a board asked while its heist is being admitted holds it when the admission fails, so no retry starts it', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    h.dispatch.mockImplementationOnce(async () => {
      ask(h, planId, 'board-a', ['shared-list']);
      throw new Error('no worktree today');
    });
    h.room.free = 5;
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    await h.pipeline.whenIdle();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(entryOf(h, 'shared-list')).toMatchObject({ state: 'waiting', holdReason: holdOf('board-a') });
    h.pipeline.schedule();
    await h.pipeline.whenIdle();
    expect(h.dispatch).toHaveBeenCalledTimes(1);
    expect(went(await choose(h, planId, 'board-a'))).toEqual(['shared-list']);
    await h.pipeline.whenIdle();
    expect(h.dispatch).toHaveBeenCalledTimes(2);
    expect(h.dispatch.mock.calls[1]![0].briefing).toContain('Chosen on board-a.');
  });

  it('every released admission that goes back to waiting is held for the board; one that failed for good is not', async () => {
    const { h, planId } = await handedOverPlan();
    const claim = (key: string): string => {
      const { id } = entryOf(h, key);
      expect(h.ledger.claimPipelineEntry({ id, holder: 'test' })).not.toBeNull();
      return id;
    };
    const reconciled = claim('shared-list');
    const deferred = claim('barcode-scanning');
    const failed = claim('quick-add');
    ask(h, planId, 'board-a', ['shared-list', 'barcode-scanning', 'quick-add']);
    h.ledger.releasePipelineClaim({ id: reconciled, reason: 'no job for the claim', outcome: 'reconciled' });
    h.ledger.releasePipelineClaim({ id: deferred, reason: 'waits for a review', outcome: 'deferred', deferReason: 'pending: waits for a review' });
    h.ledger.releasePipelineClaim({ id: failed, reason: 'three attempts', outcome: 'failed' });
    for (const id of [reconciled, deferred]) expect(h.ledger.getPipelineEntry(id)).toMatchObject({ state: 'waiting', holdReason: holdOf('board-a') });
    expect(h.ledger.getPipelineEntry(failed)).toMatchObject({ state: 'failed', holdReason: null });
  });

  it('a heist let go from its boards by hand stays let go when its admission is released, except for a board asked since', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['shared-list']);
    ask(h, planId, 'board-b', ['shared-list']);
    const { id } = entryOf(h, 'shared-list');
    h.ledger.clearPipelineHold({ id, by: 'owner' });
    expect(h.ledger.claimPipelineEntry({ id, holder: 'test' })).not.toBeNull();
    h.ledger.releasePipelineClaim({ id, reason: 'no worktree', outcome: 'requeue' });
    expect(entryOf(h, 'shared-list').holdReason).toBeNull();
    expect(h.ledger.claimPipelineEntry({ id, holder: 'test' })).not.toBeNull();
    ask(h, planId, 'board-c', ['shared-list']);
    h.ledger.releasePipelineClaim({ id, reason: 'no worktree', outcome: 'requeue' });
    expect(entryOf(h, 'shared-list').holdReason).toBe(holdOf('board-c'));
  });

  /** Approve `ticks` from the waves twice at the same moment: one approval,
   * which hands `ticks` over and leaves nothing of them held or changed. */
  async function wavesTwice(h: HandoffFixture, planId: string, ticks: readonly string[], blueprintFile = false): Promise<void> {
    const [one, two] = await Promise.all([h.approve(planId, ticks, { blueprintFile }), h.approve(planId, ticks, { blueprintFile })]);
    expect([one.status, one.body['again'], two.status, two.body['again']], JSON.stringify([one.body, two.body])).toEqual([200, false, 200, true]);
    const entries = h.ledger.listPipelineEntries().length;
    expect((await h.approve(planId, ticks, { blueprintFile })).body).toMatchObject({ again: true, approval: one.body['approval'] });
    expect(h.ledger.listPipelineEntries()).toHaveLength(entries);
    const now = await heists(h, planId);
    for (const key of ticks) {
      expect(now.get(key)!.handover, key).toBe('handed-over');
      expect(entryOf(h, key).holdReason, key).toBeNull();
    }
  }

  it('the waves approve the same ticks again after each change of a board\'s answer or note, there and back; a double press is still one approval', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['shared-list']);
    expect(went(await choose(h, planId, 'board-a'))).toContain('shared-list');
    for (const [optionId, note, says] of [['list', null, 'A list'], ['grid', null, 'A grid'], ['grid', 'With big photos.', 'With big photos.'], ['list', null, 'A list']] as const) {
      await answer(h, planId, 'board-a', optionId, note);
      expect(entryOf(h, 'shared-list').holdReason).toBe(holdOf('board-a'));
      await wavesTwice(h, planId, ['shared-list']);
      expect(entryOf(h, 'shared-list').briefing).toContain(says);
    }
  });

  it('a board answered on its own, approved from the waves, then changed: the same ticks hand the heist over again', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['shared-list']);
    for (const optionId of ['grid', 'list', 'grid']) {
      await answer(h, planId, 'board-a', optionId);
      await wavesTwice(h, planId, ['shared-list']);
    }
  });

  it('the same ticks again after a changed answer make a started heist\'s follow-up, and refresh the repository\'s copy', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['shared-list']);
    await answer(h, planId, 'board-a', 'grid');
    await wavesTwice(h, planId, ['shared-list']);
    const base = entryOf(h, 'shared-list');
    start(h, base, 'Shared list');
    await answer(h, planId, 'board-a', 'list');
    expect(went(await h.approve(planId, ['shared-list'], { blueprintFile: false }))).toContain('shared-list');
    const newest = (key: string) => h.ledger.planBuildState(planId)!.handOvers.filter((item) => item.key === key).at(-1)!;
    const after = newest('shared-list');
    expect(after.entryId).not.toBe(base.id);
    expect(after.prerequisites).toContain(base.id);
    for (const [optionId, says] of [['list', 'A list'], ['grid', 'A grid'], ['list', 'A list']] as const) {
      await answer(h, planId, 'board-a', optionId, null);
      const copy = await h.approve(planId, [], { blueprintFile: true });
      expect([copy.status, copy.body['again']], JSON.stringify(copy.body)).toEqual([200, false]);
      expect(h.ledger.getPipelineEntry(newest('plan.blueprint').entryId)!.briefing).toContain(`**${QUESTIONS['board-a']}** ${says}.`);
      expect((await h.approve(planId, [], { blueprintFile: true })).body['again']).toBe(true);
    }
  });

  it('a late repeat of a board\'s own press never records its old choice again, whether its heist stands or failed', async () => {
    const { h, planId } = await handedOverPlan();
    ask(h, planId, 'board-a', ['shared-list']);
    const view = await h.buildView(planId);
    const press = () => h.call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected: ['shared-list'], blueprintFile: false,
      decision: { key: 'board-a', optionId: 'grid', note: null, cardRevision: 1 },
    });
    const choice = () => h.ledger.getPlanView(planId).questions.find((question) => question.key === 'board-a')!.answer;
    const fail = (): void => { h.db.handle.prepare("UPDATE pipeline_entries SET state = 'failed', hold_reason = NULL WHERE id = ?").run(entryOf(h, 'shared-list').id); };
    expect((await press()).body['again']).toBe(false);
    expect((await press()).body['again']).toBe(true);
    // Its heist failed: the press sent again tries it again with the choice.
    fail();
    expect((await press()).body).toMatchObject({ again: false });
    // The choice changed since: the press went through, and changes nothing.
    await answer(h, planId, 'board-a', 'list');
    expect((await press()).body['again']).toBe(true);
    expect(choice()).toEqual({ kind: 'option', optionId: 'list' });
    // Changed and failed: refused by name; the waves carry the new choice.
    fail();
    const late = await press();
    expect([late.status, late.body['error']], JSON.stringify(late.body)).toEqual([409, 'question_answered']);
    expect(choice()).toEqual({ kind: 'option', optionId: 'list' });
    await wavesTwice(h, planId, ['shared-list']);
    // A repeat after a newer version is the approval it was.
    const at = await h.buildView(planId);
    const body = { surface: 'plan-room', revision: at.revision, sha256: at.sha256, selected: ['shared-list'], blueprintFile: false };
    await answer(h, planId, 'board-a', 'grid');
    writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('offline-ticks', (heist) => ({ ...heist, goal: 'Ticks wait on the phone.' })) }));
    expect((await h.call('POST', `/api/plans/${planId}/build/approve`, body)).body['again']).toBe(true);
  });
});
