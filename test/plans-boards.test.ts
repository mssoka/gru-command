import { describe, expect, it } from 'vitest';
import { readPictureAdded, PLAN_PICTURE_ADDED } from '../src/plans/pictures.js';
import { PlanError, parsePlanQuestion } from '../src/ledger/plans.js';
import { foldBoardHistory } from '../src/plans/board.js';
import { jobTokenRoute } from '../src/job-token.js';
import { entriesByHeist, handoffFixture, REPO, type HandoffFixture } from './helpers/plans-handoff-fixture.js';
import { minimalPng } from './helpers/images.js';
import { spyOnSql } from './helpers/sql-spy.js';
import { PLAN_PICTURE_ADDED as PICTURE_ADDED_EVENT } from '../src/plans/pictures.js';
import { createBuildStatusReader } from '../src/plans/build-status-reader.js';

/** Slice 2 (#745): native decision boards — board cards, the heist job-token
 * routes for Pictures and the board, one atomic approval with the choice,
 * holds that release only the named heists, and history. */

const DRAWING = (title = 'Option A', body = '<rect x="0" y="0" width="390" height="600" fill="paper"/><text x="20" y="60" font-size="22">A list</text>'): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 600"><title>${title}</title><desc>What option A looks like.</desc>${body}</svg>`;

const option = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, label: id === 'list' ? 'A list' : 'A grid', consequence: `Choosing ${id} means this.`, tradeoffs: 'You give this up.', ...extra,
});

const boardCard = (key = 'board-layout', extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  key,
  kind: 'options',
  question: 'How should the pantry look?',
  context: 'The shared list is where you check what you have.',
  tag: 'look',
  options: [option('list', { pictures: ['look-list@1'] }), option('grid', { pictures: ['look-grid@1'] })],
  recommendedOption: 'list',
  recommendation: 'A list reads quickest in the shop.',
  board: { releases: ['shared-list', 'barcode-scanning'] },
  ...extra,
});

const jobBriefing = (planId: string, heist = 'shared-list', title = 'Shared list'): string => JSON.stringify({
  plan: {},
  heist: { id: heist, title },
  provenance: { snapshots: [{ id: `heist-${heist}`, kind: 'plan', locator: `plan:${planId}@1/heist-${heist}`, sha256: 'a'.repeat(64) }] },
});

function boardJob(h: HandoffFixture, planId: string, jobId = 'job-design', heist = 'shared-list', title = 'Shared list'): { jobId: string; token: string } {
  h.ledger.addJob({ id: jobId, repo: REPO, title, briefing: jobBriefing(planId, heist, title) });
  return { jobId, token: h.jobTokens.mint(jobId).reveal() };
}

/** Seed two pinned pictures on the plan through Margo's own route path. */
function seedPictures(h: HandoffFixture, planId: string): void {
  h.ledger.beginPlannerTurn(planId);
  const add = (key: string, title: string): void => {
    h.ledger.addPlanPicture(planId, key, {
      kind: 'drawing', mediaType: 'image/svg+xml', title, description: 'What it looks like.',
      reads: [], width: 390, height: 600, bytes: 120,
    }, () => ({ file: `p-00000000-0000-4000-8000-${String(Date.parse('2026-01-01T00:00:00.000Z') + key.length).slice(-12)}.json`, sha256: 'b'.repeat(64) }));
  };
  add('look-list', 'Option: a list');
  add('look-grid', 'Option: a grid');
  h.ledger.endPlannerTurn(planId);
}

function planEvents(h: HandoffFixture, kind: string): readonly Record<string, unknown>[] {
  return h.ledger.listEvents({ limit: 500 }).filter((event) => event.kind === kind).map((event) => event.payload as Record<string, unknown>).reverse();
}

function refusal(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  throw new Error('expected a refusal, and none came');
}

function everythingWritten(h: HandoffFixture, planId: string): unknown {
  return {
    entries: h.ledger.listPipelineEntries().map((entry) => [entry.id, entry.state]),
    approvals: planEvents(h, 'plan.build-approved').length,
    answers: planEvents(h, 'plan.question.answered').length,
    boardEvents: planEvents(h, 'plan.board.published').length,
    notices: h.ledger.listPlanMessages(planId).filter((message) => message.author === 'notice').length,
    feed: h.feed.length,
  };
}

describe('decision board cards (#745)', () => {
  it('parses a board card with tradeoffs and released heists, and refuses anything outside its bounds', () => {
    const parsed = parsePlanQuestion(boardCard());
    expect(parsed.card.board).toEqual({ releases: ['shared-list', 'barcode-scanning'] });
    expect(parsed.card.options[0]).toMatchObject({ id: 'list', tradeoffs: 'You give this up.' });
    const cases: readonly [string, unknown][] = [
      ['question "k" option 1 has an unknown field "tradeoff" (allowed: id, label, consequence, tradeoffs, pictures)', boardCard('k', { options: [{ ...option('list'), tradeoff: 'x' }, option('grid')] })],
      ['question "k" option "list" tradeoffs must be at most 300 characters', boardCard('k', { options: [option('list', { tradeoffs: 'x'.repeat(301) }), option('grid')] })],
      ['question "k" board has an unknown field "slots" (allowed: releases)', boardCard('k', { board: { releases: [], slots: 2 } })],
      ['question "k" board needs "releases": the heist keys your choice releases ([] for none)', boardCard('k', { board: {} })],
      ['question "k" board releases has 13 releases; at most 12 heists are released by one choice', boardCard('k', { board: { releases: Array.from({ length: 13 }, (_unused, index) => `h-${index}`) } })],
      ['question "k" board releases names "shared-list" twice', boardCard('k', { board: { releases: ['shared-list', 'shared-list'] } })],
      ['question "k" board releases must list lowercase slug heist keys (a-z, 0-9, hyphen)', boardCard('k', { board: { releases: ['Shared List'] } })],
      ['question "k": only an options card carries "board"', { key: 'k', kind: 'keep', question: 'Keep it?', context: 'Context.', keep: 'A web app', board: { releases: [] } }],
    ];
    for (const [message, value] of cases) {
      const refused = refusal(() => parsePlanQuestion(value));
      expect(refused).toBeInstanceOf(PlanError);
      expect((refused as PlanError).message).toBe(message);
    }
    expect(parsePlanQuestion(boardCard('empty', { board: { releases: [] } })).card.board).toEqual({ releases: [] });
    // History folds published snapshots, answers and approvals, newest 20 only.
    const published = (index: number) => ({
      kind: 'plan.board.published',
      payload: {
        planId: 'plan-x', key: 'board-x', cardRevision: index + 1, by: { kind: 'planner' }, releases: [],
        card: { question: 'Which?', context: 'Look.', tag: null, options: [option('a'), option('b')], recommendedOption: 'a', recommendation: 'A.' },
      },
      ts: `2026-01-01T00:00:${String(index).padStart(2, '0')}.000Z`,
    });
    const folded = foldBoardHistory(Array.from({ length: 25 }, (_unused, index) => published(index)), 'board-x');
    expect(folded).toHaveLength(20);
    expect(folded[0]).toMatchObject({ kind: 'published', cardRevision: 6 });
    expect(folded.at(-1)).toMatchObject({ kind: 'published', cardRevision: 25 });
  });

  it('lets Margo ask a board card while the Blueprint is agreed, still refuses ordinary cards, counts boards in the deck cap, and checks releases against the build plan', () => {
    return (async () => {
      const h = await handoffFixture();
      const planId = h.agreedPlan();
      seedPictures(h, planId);
      const asked = h.ledger.askPlanQuestions(planId, [boardCard('board-layout', { board: { releases: ['shared-list'] } })]);
      expect(asked[0]!.card.board).toEqual({ releases: ['shared-list'] });
      const ordinary = refusal(() => h.ledger.askPlanQuestions(planId, [{ key: 'new-question', kind: 'open', question: 'Anything else?', context: 'One line.' }]));
      expect(ordinary).toMatchObject({ code: 'blueprint_agreed' });
      const unknown = refusal(() => h.ledger.askPlanQuestions(planId, [boardCard('board-bad', { board: { releases: ['gone-heist'] } })]));
      expect(unknown).toMatchObject({ code: 'plan_invalid', message: expect.stringContaining('"gone-heist"') });
      // Board cards count against the existing eight-card deck cap.
      for (let index = 0; index < 7; index += 1) {
        h.ledger.askPlanQuestions(planId, [boardCard(`board-${index}`, { board: { releases: [] } })]);
      }
      const full = refusal(() => h.ledger.askPlanQuestions(planId, [boardCard('board-over', { board: { releases: [] } })]));
      expect(full).toMatchObject({ code: 'deck_full' });
    })();
  });
});

describe('heist job-token board routes (#745)', () => {
  it('adds both routes to the job-token allowlist and accepts only the job\'s own token or the instance token', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    expect(jobTokenRoute('POST', '/api/jobs/job-a/plan-board')).toEqual({ kind: 'plan-board', jobId: 'job-a' });
    expect(jobTokenRoute('POST', '/api/jobs/job-a/plan-pictures/hero')).toEqual({ kind: 'plan-picture', jobId: 'job-a' });
    const mine = boardJob(h, planId, 'job-mine');
    const other = boardJob(h, planId, 'job-other', 'barcode-scanning', 'Barcode scanning');
    const wrong = await h.call('POST', '/api/jobs/job-mine/plan-board', { key: 'board-1' }, other.token);
    expect(wrong).toMatchObject({ status: 403, body: { error: 'job_token_scope_refused', job_id: 'job-other' } });
    const wrongPicture = await h.raw('POST', '/api/jobs/job-mine/plan-pictures/pic', DRAWING(), 'image/svg+xml', other.token);
    expect(wrongPicture.status).toBe(403);
    expect(wrongPicture.body).toMatchObject({ error: 'job_token_scope_refused', job_id: 'job-other' });
    const forged = await h.call('POST', '/api/jobs/job-mine/plan-board', {}, `${mine.token.slice(0, -4)}AAAA`);
    expect(forged).toMatchObject({ status: 401, body: { error: 'job_token_invalid' } });
    // A job that is not a plan heist is refused by name; a terminal job too.
    h.ledger.addJob({ id: 'job-plain', repo: REPO, title: 'Plain', briefing: 'Build the thing.' });
    const plain = await h.call('POST', '/api/jobs/job-plain/plan-board', { key: 'x' }, h.jobTokens.mint('job-plain').reveal());
    expect(plain).toMatchObject({ status: 409, body: { error: 'plan_board_not_plan' } });
    h.ledger.setJobStatus('job-mine', 'binned');
    const ended = await h.call('POST', '/api/jobs/job-mine/plan-board', {}, mine.token);
    expect(ended).toMatchObject({ status: 409, body: { error: 'plan_board_ended' } });
    const endedPicture = await h.raw('POST', '/api/jobs/job-mine/plan-pictures/pic', DRAWING(), 'image/svg+xml', mine.token);
    expect(endedPicture.status).toBe(409);
    expect(endedPicture.body).toMatchObject({ error: 'plan_board_ended' });
    // The instance token (Gru for the heist) still works.
    boardJob(h, planId, 'job-gru');
    const published = await h.call('POST', '/api/jobs/job-gru/plan-board', { key: 'board-1', question: 'Which?', context: 'Look.', options: [option('list'), option('grid')], recommendedOption: 'list', recommendation: 'A list.', releases: [] });
    expect(published.status).toBe(201);
  });

  it('stores a heist\'s board picture through the Pictures checks and limits, idempotently for the same job and content', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    const { token } = boardJob(h, planId, 'job-art');
    const svg = DRAWING('Option A');
    const first = await h.raw('POST', '/api/jobs/job-art/plan-pictures/look-list', svg, 'image/svg+xml', token);
    expect(first.status).toBe(201);
    expect(first.body['picture']).toMatchObject({ key: 'look-list', version: 1, kind: 'drawing', mediaType: 'image/svg+xml' });
    expect(Array.isArray(first.body['hints'])).toBe(true);
    const replay = await h.raw('POST', '/api/jobs/job-art/plan-pictures/look-list', svg, 'image/svg+xml', token);
    expect(replay.status).toBe(200);
    expect(replay.body).toMatchObject({ again: true, picture: { key: 'look-list', version: 1 } });
    // The event records the job and heist, and turn 0 (tolerated by the reader).
    const pictureEvents = h.ledger.listEvents({ limit: 500 }).filter((event) => event.kind === PLAN_PICTURE_ADDED);
    const stored = readPictureAdded({ seq: 1, kind: PICTURE_ADDED_EVENT, payload: pictureEvents.at(-1)!.payload, ts: 't' });
    expect(stored?.turn).toBe(0);
    expect(stored?.by).toEqual({ jobId: 'job-art', heist: 'shared-list' });
    // The file is served through the existing picture route with its locks.
    const served = await h.raw('GET', `/api/plans/${planId}/pictures/look-list/1?theme=dark`);
    expect(served.status).toBe(200);
    expect(served.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8');
    expect(served.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox");
    // Magic/SVG checks, reserved key and the per-job cap reuse the Pictures store.
    const script = await h.raw('POST', '/api/jobs/job-art/plan-pictures/bad', DRAWING('Bad', '<script>alert(1)</script>'), 'image/svg+xml', token);
    expect(script.status).toBe(400);
    expect(script.body).toMatchObject({ error: 'picture_invalid' });
    const text = await h.raw('POST', '/api/jobs/job-art/plan-pictures/not-pic', JSON.stringify({ title: 'x', description: 'y', content_base64: Buffer.from('<svg/>').toString('base64') }), 'application/json', token);
    expect(text.body).toMatchObject({ error: 'picture_unsupported' });
    const reserved = await h.raw('POST', '/api/jobs/job-art/plan-pictures/show', DRAWING(), 'image/svg+xml', token);
    expect(reserved.body).toMatchObject({ error: 'picture_invalid' });
    const traversal = await h.raw('POST', '/api/jobs/job-art/plan-pictures/..%2F..%2Fescape', DRAWING(), 'image/svg+xml', token);
    expect(traversal.status).toBe(400);
    expect(traversal.body).toMatchObject({ error: 'picture_invalid' });
    const png = minimalPng();
    for (let index = 1; index < 12; index += 1) {
      const body = await h.raw('POST', `/api/jobs/job-art/plan-pictures/still-${index}`, JSON.stringify({ title: `Still ${index}`, description: 'A still.', content_base64: png.toString('base64') }), 'application/json', token);
      expect(body.status, `still ${index}`).toBe(201);
    }
    const over = await h.raw('POST', '/api/jobs/job-art/plan-pictures/still-12', JSON.stringify({ title: 'One too many', description: 'A still.', content_base64: png.toString('base64') }), 'application/json', token);
    expect(over.status).toBe(409);
    expect(over.body).toMatchObject({ error: 'pictures_full' });
    // Another job on the same plan still has its own room.
    const second = boardJob(h, planId, 'job-art-2', 'barcode-scanning', 'Barcode scanning');
    const otherJob = await h.raw('POST', '/api/jobs/job-art-2/plan-pictures/other-pic', JSON.stringify({ title: 'Other', description: 'By the second job.', content_base64: png.toString('base64') }), 'application/json', second.token);
    expect(otherJob.status).toBe(201);
    // A job's own 80 MB cap is enforced before the plan's cap.
    const weightPlan = h.ledger.createPlan({ name: 'Weight' }, () => true).id;
    h.ledger.addJob({ id: 'job-weight', repo: REPO, title: 'Weight', briefing: jobBriefing(weightPlan) });
    let files = 0;
    const write = (_planId: string) => ({ file: `p-00000000-0000-4000-8000-${String(++files).padStart(12, '0')}.png`, sha256: 'c'.repeat(64) });
    const large = (bytes: number) => ({ kind: 'picture' as const, mediaType: 'image/png' as const, title: 'Big still', description: 'A big still.', reads: [], width: null, height: null, bytes });
    expect(h.ledger.addPlanPictureFromJob('job-weight', 'big-1', large(70_000_000), write, 'c'.repeat(64)).again).toBe(false);
    const tooBig = refusal(() => h.ledger.addPlanPictureFromJob('job-weight', 'big-2', large(11_000_000), write, 'c'.repeat(64)));
    expect(tooBig).toBeInstanceOf(PlanError);
    expect((tooBig as PlanError).code).toBe('pictures_full');
  });

  it('publishes and rewords a board idempotently, defaults releases to direct dependents, and keeps history bounded and media-free', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    const { token, jobId } = boardJob(h, planId, 'job-design', 'shared-list', 'Shared list');
    const body = {
      key: 'board-layout',
      question: 'How should the pantry look?',
      context: 'The shared list is where you check what you have.',
      recommendation: 'A list reads quickest in the shop.',
      recommendedOption: 'list',
      options: [option('list', { pictures: ['look-list'] }), option('grid', { pictures: ['look-grid'] })],
    };
    const created = await h.call('POST', `/api/jobs/${jobId}/plan-board`, body, token);
    expect(created.status).toBe(201);
    const question = created.body['question'] as { card: { board: { releases: string[] }; options: { pictures?: string[] }[] }; cardRevision: number };
    expect(question.card.board.releases).toEqual(['quick-add', 'live-updates']);
    expect(question.card.options[0]!.pictures).toEqual(['look-list@1']);
    const again = await h.call('POST', `/api/jobs/${jobId}/plan-board`, body, token);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ again: true, question: { key: 'board-layout', cardRevision: 1 } });
    // A reword while open bumps the card revision and records a new snapshot.
    const reworded = await h.call('POST', `/api/jobs/${jobId}/plan-board`, { ...body, recommendation: 'A grid reads quickest in the shop.' }, token);
    expect(reworded.status).toBe(201);
    expect(reworded.body).toMatchObject({ question: { key: 'board-layout', cardRevision: 2 } });
    const published = planEvents(h, 'plan.board.published');
    expect(published).toHaveLength(2);
    expect(published[0]).toMatchObject({ key: 'board-layout', cardRevision: 1, by: { kind: 'heist', jobId, heist: 'shared-list' }, releases: ['quick-add', 'live-updates'] });
    const serialized = JSON.stringify(published);
    expect(serialized).not.toContain('content_base64');
    expect(serialized).not.toContain('data:image');
    // Explicit unknown releases fail loud; answered keys are refused.
    const unknown = await h.call('POST', `/api/jobs/${jobId}/plan-board`, { ...body, key: 'board-bad', releases: ['gone-heist'] }, token);
    expect(unknown).toMatchObject({ status: 409, body: { error: 'plan_board_releases' } });
    const badField = await h.call('POST', `/api/jobs/${jobId}/plan-board`, { ...body, key: 'board-unknown', html: '<b>x</b>' }, token);
    expect(badField).toMatchObject({ status: 400, body: { error: 'plan_board_invalid' } });
    // History includes both publishes, newest 20, never bytes.
    const history = await h.call('GET', `/api/plans/${planId}/boards/board-layout/history`);
    expect(history.status).toBe(200);
    const entries = history.body['entries'] as { kind: string; cardRevision?: number }[];
    expect(entries.map((entry) => [entry.kind, entry.cardRevision])).toEqual([['published', 1], ['published', 2]]);
    expect(JSON.stringify(history.body)).not.toContain('content_base64');
    // Answering separately refuses a later reword with question_answered.
    h.ledger.answerPlanQuestion(planId, 'board-layout', { answer: { kind: 'option', optionId: 'grid' }, note: null, cardRevision: 2 });
    const answered = await h.call('POST', `/api/jobs/${jobId}/plan-board`, body, token);
    expect(answered).toMatchObject({ status: 409, body: { error: 'question_answered' } });
    const historyAfter = await h.call('GET', `/api/plans/${planId}/boards/board-layout/history`);
    expect((historyAfter.body['entries'] as { kind: string }[]).map((entry) => entry.kind)).toEqual(['published', 'published', 'answered']);
  });
});

describe('board holds and one approval codes (#745)', () => {
  it('holds only the board\'s released heists while it waits, parked or open, and reports them in words', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    h.ledger.askPlanQuestions(planId, [boardCard('board-layout', { board: { releases: ['shared-list'] } })]);
    const view = await h.buildView(planId);
    expect(view.holds).toEqual([{ key: 'board-layout', reason: 'waiting', steps: [], wholePlan: false, heists: ['shared-list'], board: true }]);
    // The heists the board does not release can still be approved.
    const free = await h.approve(planId, ['barcode-scanning'], { blueprintFile: false });
    expect(free.status).toBe(200);
    // Parked still holds; answering separately releases the hold.
    h.ledger.parkPlanQuestion(planId, 'board-layout');
    expect((await h.buildView(planId)).holds).toHaveLength(1);
    h.ledger.answerPlanQuestion(planId, 'board-layout', { answer: { kind: 'option', optionId: 'list' }, note: null, cardRevision: 1 });
    expect((await h.buildView(planId)).holds).toEqual([]);
  });

  it('approves the choice and its released heists in one atomic request, carrying the choice into decisions and briefings', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    h.ledger.askPlanQuestions(planId, [boardCard('board-layout', { board: { releases: ['shared-list', 'barcode-scanning'] } })]);
    const before = await h.buildView(planId);
    const note = 'Keep it one tap in the shop.';
    const result = await h.call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: before.revision, sha256: before.sha256, selected: ['shared-list', 'barcode-scanning'], blueprintFile: true,
      decision: { key: 'board-layout', optionId: 'list', note, cardRevision: 1 },
    });
    expect(result.status).toBe(200);
    const approval = result.body['approval'] as Record<string, unknown>;
    expect(approval['boardDecision']).toEqual({ key: 'board-layout', optionId: 'list', note, says: 'A list' });
    const questions = (await h.call('GET', `/api/plans/${planId}`)).body['questions'] as { key: string; status: string; answer: unknown; note: string | null }[];
    expect(questions.find((question) => question.key === 'board-layout')).toMatchObject({ status: 'answered', answer: { kind: 'option', optionId: 'list' }, note });
    expect(planEvents(h, 'plan.question.answered').filter((payload) => payload['key'] === 'board-layout')).toHaveLength(1);
    // The minion's briefing carries the chosen option and note; the
    // repository copy carries the decision with the note withheld.
    const briefing = entriesByHeist(h).get('shared-list')!.briefing;
    expect(briefing).toContain('A list');
    expect(briefing).toContain(note);
    expect(briefing).toContain('How should the pantry look?');
    const blueprintHeist = JSON.parse(entriesByHeist(h).get('plan.blueprint')!.briefing) as { plan: { blueprintFile: { markdown: string } } };
    expect(blueprintHeist.plan.blueprintFile.markdown).toContain('**How should the pantry look?** A list.');
    expect(blueprintHeist.plan.blueprintFile.markdown).not.toContain(note);
    // History carries the approval too.
    const history = await h.call('GET', `/api/plans/${planId}/boards/board-layout/history`);
    expect((history.body['entries'] as { kind: string }[]).map((entry) => entry.kind)).toEqual(['published', 'answered', 'approved']);
  });

  it('replays the same choice approval without a second answer or hand-over', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    h.ledger.askPlanQuestions(planId, [boardCard()]);
    const view = await h.buildView(planId);
    const body = {
      surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected: ['shared-list', 'barcode-scanning'], blueprintFile: false,
      decision: { key: 'board-layout', optionId: 'list', note: 'Once.', cardRevision: 1 },
    };
    const first = await h.call('POST', `/api/plans/${planId}/build/approve`, body);
    expect(first.status).toBe(200);
    const written = everythingWritten(h, planId);
    const again = await h.call('POST', `/api/plans/${planId}/build/approve`, body);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ again: true, approval: first.body['approval'] });
    expect(everythingWritten(h, planId)).toEqual(written);
  });

  it('rolls everything back on a stale cardRevision, a stale Blueprint sha, a missing released tick, an unknown release or a rival approval', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    h.ledger.askPlanQuestions(planId, [boardCard()]);
    const base = await h.buildView(planId);
    const attempt = (extra: Record<string, unknown>, decision: Record<string, unknown> = {}) => h.call('POST', `/api/plans/${planId}/build/approve`, {
      surface: 'plan-room', revision: base.revision, sha256: base.sha256, selected: ['shared-list', 'barcode-scanning'], blueprintFile: false,
      decision: { key: 'board-layout', optionId: 'list', note: null, cardRevision: 1, ...decision }, ...extra,
    });
    const start = everythingWritten(h, planId);
    // Stale cardRevision.
    const staleCard = await attempt({}, { cardRevision: 2 });
    expect(staleCard).toMatchObject({ status: 409, body: { error: 'question_changed' } });
    expect(everythingWritten(h, planId)).toEqual(start);
    // Stale Blueprint sha.
    const staleSha = await attempt({ sha256: 'f'.repeat(64) });
    expect(staleSha).toMatchObject({ status: 409, body: { error: 'build_changed' } });
    expect(everythingWritten(h, planId)).toEqual(start);
    // Missing a released heist's tick.
    const missing = await attempt({ selected: ['shared-list'] });
    expect(missing).toMatchObject({ status: 409, body: { error: 'build_selection', detail: expect.stringContaining('Barcode scanning') } });
    expect(everythingWritten(h, planId)).toEqual(start);
    // Unknown option.
    const badOption = await attempt({}, { optionId: 'nope' });
    expect(badOption).toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    expect(everythingWritten(h, planId)).toEqual(start);
    // An unknown release after the build plan loses the key.
    const other = h.ledger.createPlan({ name: 'Other', repo: REPO }, (name) => name === REPO).id;
    seedPictures(h, other);
    h.ledger.recordPlanBlueprint(other, { document: pantryAgreed('shared-list') });
    h.ledger.askPlanQuestions(other, [boardCard('board-gone', { board: { releases: ['shared-list'] } })]);
    h.ledger.recordPlanBlueprint(other, { document: pantryAgreed('renamed-list') });
    const otherView = await h.buildView(other);
    // An ordinary approval (no decision) refuses an open board whose release
    // left the build plan too: never a silent hold loss.
    const ordinary = await h.call('POST', `/api/plans/${other}/build/approve`, {
      surface: 'plan-room', revision: otherView.revision, sha256: otherView.sha256, selected: ['renamed-list'], blueprintFile: false,
    });
    expect(ordinary).toMatchObject({ status: 409, body: { error: 'plan_board_releases', detail: expect.stringContaining('"shared-list"') } });
    // The words point at what the board offers (#745 review): Ask for another take.
    expect(ordinary.body['detail']).toMatch(/: ask for another take on the board, so Margo names heists this build plan has$/u);
    expect(h.ledger.getPlanView(other).questions[0]!.status).toBe('open');
    expect(planEvents(h, 'plan.build-approved').filter((event) => event['planId'] === other)).toHaveLength(0);
    const unknown = await h.call('POST', `/api/plans/${other}/build/approve`, {
      surface: 'plan-room', revision: otherView.revision, sha256: otherView.sha256, selected: ['renamed-list'], blueprintFile: false,
      decision: { key: 'board-gone', optionId: 'list', note: null, cardRevision: 1 },
    });
    expect(unknown).toMatchObject({ status: 409, body: { error: 'plan_board_releases' } });
    expect(unknown.body['detail']).toMatch(/: ask for another take on the board, so Margo names heists this build plan has$/u);
    expect(h.ledger.getPlanView(other).questions[0]!.status).toBe('open');
    expect(planEvents(h, 'plan.build-approved').filter((event) => event['planId'] === other)).toHaveLength(0);
    // Two approvals racing: the second is overtaken, nothing of it lands.
    const [first, second] = await Promise.all([
      attempt({ selected: ['shared-list', 'barcode-scanning'] }),
      attempt({ selected: ['shared-list', 'barcode-scanning'] }, { optionId: 'grid' }),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 409]);
    const loser = first.status === 409 ? first : second;
    expect(loser.body).toMatchObject({ error: 'build_overtaken' });
    expect(planEvents(h, 'plan.build-approved')).toHaveLength(1);
    expect(planEvents(h, 'plan.question.answered').filter((payload) => payload['key'] === 'board-layout')).toHaveLength(1);
  });

  it('lets the owner answer the board separately: holds release and a later approval still carries the choice', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    h.ledger.askPlanQuestions(planId, [boardCard()]);
    const answer = await h.call('POST', `/api/plans/${planId}/questions/board-layout/answer`, {
      answer: { kind: 'option', optionId: 'grid' }, note: 'Grid is easier for Sam.', cardRevision: 1,
    });
    expect(answer.status).toBe(200);
    expect((await h.buildView(planId)).holds).toEqual([]);
    const approved = await h.approve(planId, ['shared-list', 'barcode-scanning'], { blueprintFile: false });
    expect(approved.status).toBe(200);
    expect(approved.body['approval']).not.toHaveProperty('boardDecision');
    const briefing = entriesByHeist(h).get('shared-list')!.briefing;
    expect(briefing).toContain('A grid');
    expect(briefing).toContain('Grid is easier for Sam.');
  });

  it('keeps a software plan without boards unchanged: no boards summary, no board events, no media in views', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    const summaries = h.ledger.listPlansInPlanning();
    expect(summaries.find((plan) => plan.id === planId)?.boards).toBeUndefined();
    const view = await h.call('GET', `/api/plans/${planId}`);
    expect(JSON.stringify(view.body)).not.toContain('content_base64');
    expect(view.body['plan']).not.toHaveProperty('boards');
    // A plan with a waiting board has one metadata-only summary.
    seedPictures(h, planId);
    h.ledger.askPlanQuestions(planId, [boardCard()]);
    const withBoard = h.ledger.listPlansInPlanning().find((plan) => plan.id === planId)!;
    expect(withBoard.boards).toEqual([{
      key: 'board-layout', question: 'How should the pantry look?', optionCount: 2, recommendedLabel: 'A list',
      askedAt: expect.any(String), releaseCount: 2,
    }]);
    // A board that releases no heist says so: FOR YOU's row then says nothing starts.
    const recordsOnly = h.agreedPlan();
    seedPictures(h, recordsOnly);
    h.ledger.askPlanQuestions(recordsOnly, [boardCard('board-none', { board: { releases: [] } })]);
    expect(h.ledger.listPlansInPlanning().find((plan) => plan.id === recordsOnly)?.boards?.[0]?.releaseCount).toBe(0);
    const shown = await h.call('GET', `/api/plans/${planId}`);
    const serialized = JSON.stringify(shown.body);
    expect(serialized).not.toContain('content_base64');
    expect(serialized).not.toContain('data:image');
    expect((shown.body['plan'] as Record<string, unknown>)).not.toHaveProperty('boards');
  });
});

describe('build-status cache with decision boards (#745)', () => {
  it('exposes board releases and answers to the cache, so a board change invalidates it without a new Blueprint version', async () => {
    const h = await handoffFixture();
    const reader = createBuildStatusReader({
      ledger: h.ledger,
      repoPath: (name) => (name === REPO ? h.repoPath : null),
    });
    try {
      // Answering separately releases the hold: the status reads approvable after.
      const answeredPlan = h.agreedPlan();
      seedPictures(h, answeredPlan);
      h.ledger.askPlanQuestions(answeredPlan, [boardCard('board-layout', { board: { releases: ['shared-list', 'barcode-scanning'] } })]);
      const cards = h.ledger.planBuildCardsOf([answeredPlan]).get(answeredPlan)!;
      expect(cards.find((entry) => entry.key === 'board-layout')!.card.board).toEqual({ releases: ['shared-list', 'barcode-scanning'], answer: null });
      const answeredStatusPlan = h.ledger.listPlansInPlanning().find((entry) => entry.id === answeredPlan)!;
      expect(reader.status(answeredStatusPlan)?.summary.approvable).toBe(false);
      h.ledger.answerPlanQuestion(answeredPlan, 'board-layout', { answer: { kind: 'option', optionId: 'list' }, note: 'List please.', cardRevision: 1 });
      expect(h.ledger.planBuildCardsOf([answeredPlan]).get(answeredPlan)!.find((entry) => entry.key === 'board-layout')!.card.board?.answer).toContain('list');
      expect(reader.status(answeredStatusPlan)?.summary.approvable).toBe(true);
      // Rewording an open board's releases invalidates the cache too.
      const rewordedPlan = h.agreedPlan();
      seedPictures(h, rewordedPlan);
      h.ledger.askPlanQuestions(rewordedPlan, [boardCard('board-layout', { board: { releases: ['shared-list', 'barcode-scanning'] } })]);
      const rewordedStatusPlan = h.ledger.listPlansInPlanning().find((entry) => entry.id === rewordedPlan)!;
      expect(reader.status(rewordedStatusPlan)?.summary.approvable).toBe(false);
      h.ledger.askPlanQuestions(rewordedPlan, [boardCard('board-layout', { question: 'How should the pantry look now?', board: { releases: ['shared-list'] } })]);
      expect(h.ledger.planBuildCardsOf([rewordedPlan]).get(rewordedPlan)!.find((entry) => entry.key === 'board-layout')!.card.board?.releases).toEqual(['shared-list']);
      expect(reader.status(rewordedStatusPlan)?.summary.approvable).toBe(true);
    } finally {
      reader.dispose();
    }
  });
});

describe('decision board ownership, retries and bounded history (#745)', () => {
  it('lets a job publish a new board or reword its own, never Margo\'s card, a conflict card, another heist\'s board or an assumption key', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    // Drafting plan for Margo's open/keep cards and an assumption key.
    const drafting = h.ledger.createPlan({ name: 'Drafting', repo: REPO }, (name) => name === REPO).id;
    h.ledger.recordPlanBlueprint(drafting, { document: { sections: { what: 'A list.', who: 'Two people.', done: 'It works.', scope: 'The list.' }, assumptions: [{ key: 'speed', says: 'A minute is fast enough.' }] } });
    h.ledger.askPlanQuestions(drafting, [
      { key: 'margo-open', kind: 'open', question: 'Anything else?', context: 'One line.' },
      { key: 'margo-board', kind: 'options', question: 'Margo board?', context: 'Look.', options: [option('a'), option('b')], recommendedOption: 'a', recommendation: 'A.', board: { releases: [] } },
    ]);
    const { token, jobId } = boardJob(h, drafting, 'job-designer');
    const bodyFor = (key: string) => ({ key, question: 'Designer board?', context: 'Look.', recommendation: 'A.', recommendedOption: 'a', options: [option('a'), option('b')], releases: [] });
    const nonBoard = await h.call('POST', `/api/jobs/${jobId}/plan-board`, bodyFor('margo-open'), token);
    expect(nonBoard).toMatchObject({ status: 409, body: { error: 'plan_board_owned' } });
    expect(String(nonBoard.body['detail'])).toContain('open card');
    const margoBoard = await h.call('POST', `/api/jobs/${jobId}/plan-board`, bodyFor('margo-board'), token);
    expect(margoBoard).toMatchObject({ status: 409, body: { error: 'plan_board_owned' } });
    expect(String(margoBoard.body['detail'])).toContain('published by Margo');
    const assumption = await h.call('POST', `/api/jobs/${jobId}/plan-board`, bodyFor('speed'), token);
    expect(assumption).toMatchObject({ status: 400, body: { error: 'plan_board_invalid' } });
    expect(String(assumption.body['detail'])).toContain('assumption');
    // Its own board publishes and rewords; another heist's job cannot.
    const own = await h.call('POST', `/api/jobs/${jobId}/plan-board`, bodyFor('designer-board'), token);
    expect(own.status).toBe(201);
    const ownReword = await h.call('POST', `/api/jobs/${jobId}/plan-board`, { ...bodyFor('designer-board'), recommendation: 'B now.' }, token);
    expect(ownReword.status).toBe(201);
    expect(ownReword.body).toMatchObject({ question: { key: 'designer-board', cardRevision: 2 } });
    const otherJob = boardJob(h, drafting, 'job-other', 'barcode-scanning', 'Barcode scanning');
    const stolen = await h.call('POST', `/api/jobs/${otherJob.jobId}/plan-board`, { ...bodyFor('designer-board'), recommendation: 'Hijacked.' }, otherJob.token);
    expect(stolen).toMatchObject({ status: 409, body: { error: 'plan_board_owned' } });
    expect(String(stolen.body['detail'])).toContain('another heist');
    expect(h.ledger.getPlanView(drafting).questions.find((question) => question.key === 'designer-board')?.cardRevision).toBe(2);
    // A conflict card cannot be rewritten by a heist either.
    const c = await handoffFixture();
    const conflictPlan = c.agreedPlan();
    expect((await c.approve(conflictPlan, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const briefing = entriesByHeist(c).get('shared-list')!.briefing;
    c.ledger.addJob({ id: 'job-conflict', repo: REPO, title: 'Shared list', briefing });
    const text = 'Both people see the same list on their own phone.';
    const outcome = c.ledger.reportPlanConflict({ jobId: 'job-conflict', by: 'minion', body: { part: 'requirement-R1', says: text, instead: 'Something else.', proof: 'src/list.ts:1' } });
    expect(outcome.state).toBe('carded');
    const conflictToken = c.jobTokens.mint('job-conflict').reveal();
    const conflictBody = { key: outcome.key, question: 'Designer board?', context: 'Look.', recommendation: 'A.', recommendedOption: 'a', options: [option('a'), option('b')], releases: [] };
    const overwrite = await c.call('POST', '/api/jobs/job-conflict/plan-board', conflictBody, conflictToken);
    expect(overwrite).toMatchObject({ status: 409, body: { error: 'plan_board_owned' } });
    expect(String(overwrite.body['detail'])).toContain('conflict card');
    expect(c.ledger.getPlanView(conflictPlan).questions.find((question) => question.key === outcome.key)?.card.kind).toBe('conflict');
  });

  it('keeps an identical retry with default releases as the same board, even after the Blueprint adds another direct dependent', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    const { token, jobId } = boardJob(h, planId, 'job-design', 'shared-list', 'Shared list');
    const body = { key: 'board-layout', question: 'How should the pantry look?', context: 'Look.', recommendation: 'A list.', recommendedOption: 'list', options: [option('list'), option('grid')] };
    const first = await h.call('POST', `/api/jobs/${jobId}/plan-board`, body, token);
    expect(first.status).toBe(201);
    expect((first.body['question'] as { card: { board: { releases: string[] } } }).card.board.releases).toEqual(['quick-add', 'live-updates']);
    const document = JSON.parse(JSON.stringify(h.ledger.getPlanBlueprint(planId, 1).format === 2 ? (h.ledger.getPlanBlueprint(planId, 1) as Extract<ReturnType<typeof h.ledger.getPlanBlueprint>, { format: 2 }>).document : {})) as {
      build: { heists: { key: string; title: string; goal: string; verify: string; covers: string[]; after: string[]; because: string }[] };
    };
    document.build.heists.push({ key: 'art-pass', title: 'Art pass', goal: 'A pass on the art.', verify: 'The art is checked.', covers: ['R1'], after: ['shared-list'], because: 'it follows the shared list' });
    h.ledger.recordPlanBlueprint(planId, { document });
    const retry = await h.call('POST', `/api/jobs/${jobId}/plan-board`, body, token);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ again: true, question: { key: 'board-layout', cardRevision: 1 } });
    expect((retry.body['question'] as { card: { board: { releases: string[] } } }).card.board.releases).toEqual(['quick-add', 'live-updates']);
    expect(planEvents(h, 'plan.board.published')).toHaveLength(1);
  });

  it('bounds history to the newest 20 by plan and key in SQL, and refuses job routes on archived plans', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    seedPictures(h, planId);
    const { token, jobId } = boardJob(h, planId, 'job-design', 'shared-list', 'Shared list');
    const base = { key: 'board-layout', question: 'How should the pantry look?', context: 'Look.', recommendation: 'A list.', recommendedOption: 'list', options: [option('list'), option('grid')], releases: ['shared-list'] };
    expect((await h.call('POST', `/api/jobs/${jobId}/plan-board`, base, token)).status).toBe(201);
    for (let index = 1; index <= 21; index += 1) {
      const reworded = await h.call('POST', `/api/jobs/${jobId}/plan-board`, { ...base, recommendation: `A list, take ${index}.` }, token);
      expect(reworded.status, `take ${index}`).toBe(201);
    }
    const spy = spyOnSql();
    let history: readonly Record<string, unknown>[];
    try {
      history = h.ledger.listPlanBoardHistory(planId, 'board-layout') as unknown as readonly Record<string, unknown>[];
      const reads = spy.statements.filter((statement) => /FROM events/u.test(statement.sql));
      expect(reads).toHaveLength(1);
      expect(reads[0]!.sql).toContain('$.key');
      expect(reads[0]!.sql).toContain('$.boardDecision.key');
      expect(reads[0]!.sql).toContain('LIMIT');
    } finally {
      spy.restore();
    }
    expect(history).toHaveLength(20);
    expect(history[0]).toMatchObject({ kind: 'published', cardRevision: 3 });
    expect(history.at(-1)).toMatchObject({ kind: 'published', cardRevision: 22 });
    const route = await h.call('GET', `/api/plans/${planId}/boards/board-layout/history`);
    expect(route.status).toBe(200);
    expect((route.body['entries'] as unknown[]).length).toBe(20);
    // An archived plan refuses both job routes by name.
    h.ledger.archivePlan(planId);
    const archivedBoard = await h.call('POST', `/api/jobs/${jobId}/plan-board`, { ...base, key: 'board-later' }, token);
    expect(archivedBoard).toMatchObject({ status: 409, body: { error: 'plan_archived' } });
    const archivedPicture = await h.raw('POST', `/api/jobs/${jobId}/plan-pictures/later`, DRAWING(), 'image/svg+xml', token);
    expect(archivedPicture.status).toBe(409);
    expect(archivedPicture.body).toMatchObject({ error: 'plan_archived' });
  });
});

/** A minimal agreed document with one requirement and the given heist key. */
function pantryAgreed(heistKey: string): Record<string, unknown> {
  return {
    shape: 'agreed',
    sections: { what: 'A shared list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.', how: 'A web app.' },
    requirements: [{ id: 'R1', text: 'Both see the same list.' }],
    flow: null,
    assumptions: [],
    ideas: [],
    build: { heists: [{ key: heistKey, title: 'Shared list', goal: 'One list for both.', verify: 'Both phones show it.', covers: ['R1'] }] },
  };
}
