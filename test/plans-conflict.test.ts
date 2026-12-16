import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createJobTokenAuthority, jobTokenRouteGate } from '../src/job-token.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { PlanError } from '../src/ledger/plans.js';
import { INTAKE_SOURCE_POLICY } from '../src/intake/approval.js';
import { PLAN_POLICY, planBuildCapture, planBuildIntakePlan, renderPlanHeistBriefing } from '../src/plans/build-slice.js';
import { createPlanServer } from '../src/plans/server.js';
import {
  jobPlanSlice,
  parsePlanConflictReport,
  planConflictKey,
  PLAN_CONFLICT_OPEN_MAX,
  PLAN_CONFLICT_REPORTS_PER_JOB,
  PlanConflictError,
} from '../src/plans/plan-conflict.js';
import { PANTRY_AGREED } from '../web/mock/plan-examples.js';

/**
 * A heist that finds its plan can't be built as written (#693 phase 6,
 * docs/PLAN-ROOM.md "When the work and the plan disagree"): its report is
 * checked against the slice the job was handed, and each contradiction is
 * one card in the plan's deck, however many heists run into it.
 */

const closes: (() => void)[] = [];
afterEach(() => {
  for (const close of closes.splice(0)) close();
});

/** Pantry Pal agreed, and a job per heist named, each with the briefing the
 * hand-off gives it. */
function pantry(heists: readonly string[] = ['quick-add', 'shared-list']): { readonly ledger: LedgerApi; readonly planId: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gru-plans-conflict-'));
  const db = new LedgerDb(dir);
  closes.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const ledger = new LedgerApi(db.handle);
  const planId = ledger.createPlan({ name: 'Pantry Pal' }, () => false).id;
  ledger.askPlanQuestions(planId, PANTRY_AGREED.cards.map((card) => ({ key: card.key, kind: 'open', question: `What about ${card.key}?`, context: 'One line is enough.' })));
  for (const card of PANTRY_AGREED.cards) ledger.answerPlanQuestion(planId, card.key, { answer: { kind: 'your-call' }, cardRevision: 1 });
  ledger.recordPlanBlueprint(planId, { document: PANTRY_AGREED.sent });
  const source = ledger.planBuildSource(planId, 1);
  const capture = planBuildCapture(source);
  const plan = planBuildIntakePlan(source, capture);
  const workflow = { id: 'w'.repeat(64), sha256: '0'.repeat(64) } as never;
  for (const key of heists) {
    const heist = plan.heists.find((candidate) => candidate.id === key)!;
    const briefing = renderPlanHeistBriefing({
      proposal: { snapshots: capture.snapshots, workflow }, heist, sourcePolicy: INTAKE_SOURCE_POLICY,
      approval: { intakeId: planId, requestId: 'v1-0', revisionId: '0'.repeat(64), selected: [key] },
    });
    ledger.addJob({ id: `job-${key}`, repo: 'pantry-pal', title: heist.title, briefing });
  }
  return { ledger, planId };
}

const REPORT = {
  part: 'requirement-R3',
  says: 'Adding something takes one scan or a few typed letters.',
  instead: 'The barcode library in package.json reads only QR codes, so a scan can\'t add oat milk.',
  proof: 'package.json:14 "qr-only-reader": "^2.0.0"',
};

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (error instanceof PlanConflictError || error instanceof PlanError) return error.code;
    throw error;
  }
  throw new Error('expected a refusal');
}

describe('plan conflicts: the report', () => {
  it('reads a heist\'s slice from its briefing, and nothing from a briefing that is no plan\'s', () => {
    const { ledger, planId } = pantry(['quick-add']);
    const slice = jobPlanSlice(ledger.getJobWithBriefing('job-quick-add')!.briefing);
    expect(slice).toMatchObject({ planId, revision: 1, heist: 'quick-add', title: 'Quick add' });
    expect([...slice!.parts.keys()]).toEqual(expect.arrayContaining(['requirement-R3', 'step-add', 'heist-quick-add']));
    expect(jobPlanSlice('Fix the login page.')).toBeNull();
    expect(jobPlanSlice(JSON.stringify({ heist: { id: 'x', title: 'X' } }))).toBeNull();
    expect(jobPlanSlice(null)).toBeNull();
  });

  it('holds a report to its shape: every field named, text without control characters, a proof of at most 8 KiB', () => {
    expect(parsePlanConflictReport({ ...REPORT, proposal: null })).toEqual({ ...REPORT, proposal: null });
    const invalid = (body: unknown): string => refusal(() => parsePlanConflictReport(body));
    expect(invalid([])).toBe('plan_conflict_invalid');
    expect(invalid({ ...REPORT, extra: 1 })).toBe('plan_conflict_invalid');
    expect(invalid({ ...REPORT, part: 'R3 and R4' })).toBe('plan_conflict_invalid');
    expect(invalid({ ...REPORT, says: ' ' })).toBe('plan_conflict_invalid');
    expect(invalid({ ...REPORT, instead: 'one\u202etwo' })).toBe('plan_conflict_invalid');
    expect(invalid({ ...REPORT, proof: 'é'.repeat(4097) })).toBe('plan_conflict_invalid');
    expect(invalid({ ...REPORT, proposal: 3 })).toBe('plan_conflict_invalid');
  });

  it('takes the plan\'s own words only: a part the heist was not handed, or a quote not in it, is refused by name', () => {
    const { ledger } = pantry(['quick-add']);
    const report = (body: Record<string, unknown>): string =>
      refusal(() => ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body }));
    // Shared list's requirement is not in Quick add's slice; neither is the whole Blueprint.
    expect(report({ ...REPORT, part: 'requirement-R1' })).toBe('plan_conflict_part');
    expect(report({ ...REPORT, part: 'blueprint' })).toBe('plan_conflict_part');
    expect(report({ ...REPORT, says: 'Adding something takes two scans.' })).toBe('plan_conflict_quote');
    expect(refusal(() => ledger.reportPlanConflict({ jobId: 'job-ghost', by: 'gru', body: REPORT }))).toBe('plan_conflict_job');
    ledger.addJob({ id: 'job-plain', repo: 'pantry-pal', title: 'Fix the login page', briefing: 'Fix the login page.' });
    expect(refusal(() => ledger.reportPlanConflict({ jobId: 'job-plain', by: 'gru', body: REPORT }))).toBe('plan_conflict_not_plan');
    ledger.setJobStatus('job-quick-add', 'binned');
    expect(report(REPORT)).toBe('plan_conflict_ended');
    expect(ledger.listPlanConflictReports(ledger.listPlans()[0]!.id)).toEqual([]);
  });

  it('matches the quote as the owner reads it, wherever the part keeps it: a step\'s words beyond its title, line breaks aside', () => {
    const { ledger, planId } = pantry(['quick-add']);
    const outcome = ledger.reportPlanConflict({
      jobId: 'job-quick-add', by: 'minion',
      body: { ...REPORT, part: 'step-add', says: 'You signed in once with an\nemailed link, so there is no password.' },
    });
    expect(outcome).toMatchObject({ planId, state: 'carded', again: false, reportsLeft: PLAN_CONFLICT_REPORTS_PER_JOB - 1 });
    expect(outcome.key).toBe(planConflictKey('step-add', 'You signed in once with an emailed link, so there is no password.'));
  });
});

describe('plan conflicts: one card per contradiction', () => {
  it('puts a card in the deck from the facts alone, in GC\'s words, quoting the plan and not the report', () => {
    const { ledger, planId } = pantry(['quick-add']);
    const outcome = ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    const card = ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    expect(card).toMatchObject({ status: 'open', cardRevision: 1 });
    expect(card.card).toEqual({
      kind: 'conflict',
      question: 'The plan and the work disagree about R3',
      context: 'Quick add\'s minion found that the plan can\'t be built as it says here. Margo has not read this yet.',
      tag: null,
      options: [{ id: 'leave', label: 'Leave the plan as it is', consequence: 'Quick add\'s minion builds it as the plan says. If it can\'t be built as written, Quick add stops and is not merged.' }],
      recommendedOption: null,
      recommendation: null,
      keep: null,
      conflict: {
        part: 'requirement-R3', revision: 1, planSays: 'R3: Adding something takes one scan or a few typed letters.',
        ifNothing: 'Quick add stays stopped at this point, and the heists that wait on it wait. The rest of the build goes on.',
        turnedOut: null, buildable: null,
      },
    });
    expect(JSON.stringify(card.card)).not.toContain('qr-only-reader');
  });

  it('joins a second report of the same words to the open card, from another heist or the same one, and records the same report once', () => {
    const { ledger, planId } = pantry(['quick-add', 'shared-list']);
    const first = ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    expect(ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT })).toEqual({ ...first, again: true });
    // Gru files the same contradiction for the same heist, from its last words.
    const gru = ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'gru', body: { ...REPORT, says: 'Adding something takes\none scan or a few typed letters.' } });
    expect(gru).toMatchObject({ key: first.key, state: 'carded', again: false, reportsLeft: PLAN_CONFLICT_REPORTS_PER_JOB - 2 });
    const conflicts = ledger.listPlanConflicts(planId);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]!.conflict.reports.map((report) => [report.jobId, report.by])).toEqual([['job-quick-add', 'minion'], ['job-quick-add', 'gru']]);
    expect(ledger.getPlanView(planId).questions.filter((question) => question.card.kind === 'conflict')).toHaveLength(1);
  });

  it('keeps conflict cards apart from the deck\'s eight, at most four open: the fifth waits in order, and takes the place an answer leaves', () => {
    const { ledger, planId } = pantry(['quick-add', 'shared-list']);
    // Three from Quick add, the most one heist may, and two from Shared list.
    const reports = [
      ['job-quick-add', 'requirement-R3', 'Adding something takes one scan'],
      ['job-quick-add', 'requirement-R3', 'a few typed letters'],
      ['job-quick-add', 'requirement-R3', 'one scan or a few typed letters'],
      ['job-shared-list', 'requirement-R1', 'Both people see the same list'],
      ['job-shared-list', 'requirement-R1', 'on their own phone'],
    ] as const;
    const outcomes = reports.map(([jobId, part, says]) => ledger.reportPlanConflict({ jobId, by: 'minion', body: { ...REPORT, part, says } }));
    expect(outcomes.map((outcome) => outcome.state)).toEqual(['carded', 'carded', 'carded', 'carded', 'waiting']);
    expect(PLAN_CONFLICT_OPEN_MAX).toBe(4);
    // The deck's own cards are not counted against them, nor they against the deck.
    ledger.recordPlanBlueprint(planId, { document: { ...PANTRY_AGREED.sent, shape: 'drafting' } });
    ledger.askPlanQuestions(planId, Array.from({ length: 8 }, (_, index) => ({ key: `ask-${index}`, kind: 'open', question: `Question ${index}?`, context: 'One line.' })));
    const answered = outcomes[1]!;
    ledger.answerPlanQuestion(planId, answered.key, { answer: { kind: 'option', optionId: 'leave' }, cardRevision: 1 });
    expect(ledger.listPlanConflicts(planId).map(({ card }) => card?.status ?? 'waiting')).toEqual(['open', 'answered', 'open', 'open', 'open']);
  });

  it('allows at most three reports per heist for one approval of it, and refuses one the owner already decided', () => {
    const { ledger, planId } = pantry(['quick-add']);
    const report = (says: string): string | ReturnType<LedgerApi['reportPlanConflict']> => {
      try {
        return ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: { ...REPORT, says } });
      } catch (error) {
        if (error instanceof PlanConflictError) return `${error.code}: ${error.message}`;
        throw error;
      }
    };
    const first = report('Adding something takes one scan') as ReturnType<LedgerApi['reportPlanConflict']>;
    report('a few typed letters');
    ledger.answerPlanQuestion(planId, first.key, { answer: { kind: 'option', optionId: 'leave' }, cardRevision: 1 });
    // The same report again is the one recorded; new words about it are refused.
    expect(report('Adding something takes one scan')).toMatchObject({ key: first.key, state: 'decided', again: true });
    expect(refusal(() => ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: { ...REPORT, says: 'Adding something takes one scan', instead: 'Still only QR codes.' } }))).toBe('plan_conflict_decided');
    const decided = (() => {
      try {
        ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'gru', body: { ...REPORT, says: 'Adding something takes one scan', instead: 'Still only QR codes.' } });
        return '';
      } catch (error) {
        return error instanceof PlanConflictError ? `${error.code}: ${error.message}` : String(error);
      }
    })();
    expect(decided).toBe(
      'plan_conflict_decided: the owner decided this conflict already: Leave the plan as it is. Build from that decision');
    // Gru's reports for the heist count toward its three.
    ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'gru', body: { ...REPORT, says: 'one scan or a few typed letters' } });
    expect(report('takes one scan or a few')).toBe(
      'plan_conflict_limit: "Quick add" reported 3 conflicts with its plan already, the most one heist may: stop its work and end the turn saying so; the owner talks the plan over with Margo');
  });

  it('is the owner\'s to answer: Margo neither settles nor withdraws it, and it is answered with an option or the owner\'s own words of the change', () => {
    const { ledger, planId } = pantry(['quick-add']);
    const { key } = ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    expect(refusal(() => ledger.withdrawPlanQuestion(planId, key))).toBe('conflict_card');
    expect(refusal(() => ledger.answerPlanQuestion(planId, key, { answer: { kind: 'option', optionId: 'leave' }, cardRevision: 1, note: 'leave it' }, 'planner'))).toBe('conflict_card');
    // No pick yet, so nothing to hand back; text is not how a conflict is answered.
    expect(refusal(() => ledger.answerPlanQuestion(planId, key, { answer: { kind: 'your-call' }, cardRevision: 1 }))).toBe('plan_invalid');
    expect(refusal(() => ledger.answerPlanQuestion(planId, key, { answer: { kind: 'text', text: 'hm' }, cardRevision: 1 }))).toBe('plan_invalid');
    const answered = ledger.answerPlanQuestion(planId, key, { answer: { kind: 'change', text: 'Typing is enough for now; scanning can wait.' }, cardRevision: 1 });
    expect(answered).toMatchObject({ status: 'answered', answeredBy: 'owner', answer: { kind: 'change', text: 'Typing is enough for now; scanning can wait.' } });
  });

  it('never keeps a version from being agreed: with a conflict open, Margo can write the agreed version its answer needs', () => {
    const { ledger, planId } = pantry(['quick-add']);
    ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: { ...REPORT, says: 'a few typed letters' } });
    const sections = PANTRY_AGREED.sent['sections'] as Record<string, unknown>;
    const reworded = { ...PANTRY_AGREED.sent, sections: { ...sections, what: `${String(sections['what'])} Typing is enough for now.` } };
    expect(ledger.recordPlanBlueprint(planId, { document: reworded }).revision).toBe(2);
    // An open card of her own still keeps it from being agreed.
    ledger.recordPlanBlueprint(planId, { document: { ...PANTRY_AGREED.sent, shape: 'drafting' } });
    ledger.askPlanQuestions(planId, [{ key: 'colour', kind: 'open', question: 'Which colour?', context: 'One line.' }]);
    expect(() => ledger.recordPlanBlueprint(planId, { document: PANTRY_AGREED.sent })).toThrow(/cannot be "agreed" while cards wait for the owner \(colour\)/u);
  });
});

const TOKEN = 'conflict-test-token';

/** The plan routes over HTTP, behind the service's job-token gate, as the
 * service runs them; the log kept. */
const JOB_TOKENS = createJobTokenAuthority();

async function served(ledger: LedgerApi): Promise<{
  readonly call: (method: string, path: string, body: unknown, auth: string | null) => Promise<{ readonly status: number; readonly body: Record<string, unknown> }>;
  readonly logs: readonly Record<string, unknown>[];
}> {
  const logs: Record<string, unknown>[] = [];
  const plans = createPlanServer({
    config: { auth: { token: TOKEN }, managedRepos: ['pantry-pal'] },
    ledger,
    planner: { say: () => { throw new Error('no turns here'); }, retry: () => {}, turnOf: () => ({ state: 'idle', partial: '' }), subscribe: () => () => {} },
    jobTokens: JOB_TOKENS,
    log: (level, msg, fields) => { logs.push({ level, msg, ...fields }); },
  });
  const gate = jobTokenRouteGate({ instanceToken: TOKEN, log: () => {} });
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    req.resume();
    if (gate(req, res, path) || plans.requestHook(req, res, path)) return;
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closes.push(() => { plans.dispose(); server.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    logs,
    call: async (method, path, body, auth) => {
      const response = await fetch(`${base}${path}`, {
        method,
        headers: { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    },
  };
}

describe('plan conflicts: the route', () => {
  it('takes Gru\'s report with the instance token and says what to do next, logging ids and never the report\'s words', async () => {
    const { ledger } = pantry(['quick-add']);
    const { call, logs } = await served(ledger);
    const first = await call('POST', '/api/jobs/job-quick-add/plan-conflict', REPORT, TOKEN);
    expect(first.status).toBe(201);
    expect(first.body).toMatchObject({ state: 'carded', again: false, reportsLeft: 2 });
    expect(first.body['detail']).toBe('Reported: the owner sees it on the Plan page. Leave that part as it is, build the rest of this heist, ' +
      'and end your turn saying what you left and why; the owner\'s answer comes to this heist.');
    const again = await call('POST', '/api/jobs/job-quick-add/plan-conflict', REPORT, TOKEN);
    expect(again).toMatchObject({ status: 200, body: { key: first.body['key'], again: true } });
    expect(ledger.listPlanConflictReports(String(first.body['planId'])).map((report) => report.by)).toEqual(['gru']);
    expect(logs.filter((line) => line['msg'] === 'plan conflict reported')).toEqual([
      { level: 'info', msg: 'plan conflict reported', job: 'job-quick-add', by: 'gru', plan: first.body['planId'], key: first.body['key'], state: 'carded', again: false },
      { level: 'info', msg: 'plan conflict reported', job: 'job-quick-add', by: 'gru', plan: first.body['planId'], key: first.body['key'], state: 'carded', again: true },
    ]);
    expect(JSON.stringify(logs)).not.toContain('qr-only-reader');
  });

  it('refuses by name: no token, another verb, a quote not in the plan, a job that is none of a plan\'s', async () => {
    const { ledger } = pantry(['quick-add']);
    const { call } = await served(ledger);
    expect((await call('POST', '/api/jobs/job-quick-add/plan-conflict', REPORT, null)).status).toBe(401);
    expect((await call('GET', '/api/jobs/job-quick-add/plan-conflict', undefined, TOKEN)).status).toBe(405);
    expect(await call('POST', '/api/jobs/job-quick-add/plan-conflict', { ...REPORT, says: 'two scans' }, TOKEN)).toMatchObject({
      status: 409, body: { error: 'plan_conflict_quote', detail: expect.stringContaining('"says" is not in R3 as this heist\'s briefing gives it') },
    });
    expect(await call('POST', '/api/jobs/job-ghost/plan-conflict', REPORT, TOKEN)).toMatchObject({ status: 404, body: { error: 'plan_conflict_job' } });
    expect(await call('POST', '/api/jobs/job-quick-add/plan-conflict', { ...REPORT, extra: true }, TOKEN)).toMatchObject({ status: 400, body: { error: 'plan_conflict_invalid' } });
  });

  it('says so when a report waits for a place, and when it was the heist\'s last', async () => {
    const { ledger } = pantry(['quick-add', 'shared-list']);
    const { call } = await served(ledger);
    const says = ['Adding something takes one scan', 'a few typed letters', 'one scan or a few typed letters'];
    const replies = [];
    for (const words of says) replies.push(await call('POST', '/api/jobs/job-quick-add/plan-conflict', { ...REPORT, says: words }, TOKEN));
    await call('POST', '/api/jobs/job-shared-list/plan-conflict', { ...REPORT, part: 'requirement-R1', says: 'Both people see the same list' }, TOKEN);
    const fifth = await call('POST', '/api/jobs/job-shared-list/plan-conflict', { ...REPORT, part: 'requirement-R1', says: 'on their own phone' }, TOKEN);
    expect(fifth).toMatchObject({ status: 201, body: { state: 'waiting', reportsLeft: 1 } });
    expect(fifth.body['detail']).toBe('Reported. It waits for a place among the conflicts the owner is shown at once, in the order reported. ' +
      'Leave that part as it is, build the rest of this heist, and end your turn saying what you left and why; the owner\'s answer comes to this heist.');
    expect(replies.at(-1)!.body['detail']).toContain('That was this heist\'s last report for this approval: if more of the plan can\'t be built, stop its work and end your turn saying so; the owner talks the plan over with Margo.');
  });

  it('takes the minion\'s report with its own job token, for its own heist only, and refuses a token of another boot', async () => {
    const { ledger, planId } = pantry(['quick-add', 'shared-list']);
    const { call } = await served(ledger);
    const minion = JOB_TOKENS.mint('job-quick-add').reveal();
    expect(await call('POST', '/api/jobs/job-quick-add/plan-conflict', REPORT, minion)).toMatchObject({ status: 201, body: { state: 'carded' } });
    expect(ledger.listPlanConflictReports(planId).map((report) => [report.jobId, report.by])).toEqual([['job-quick-add', 'minion']]);
    expect(await call('POST', '/api/jobs/job-shared-list/plan-conflict', { ...REPORT, part: 'requirement-R1', says: 'Both people see the same list' }, minion))
      .toMatchObject({ status: 403, body: { error: 'job_token_scope_refused', job_id: 'job-quick-add' } });
    const stale = createJobTokenAuthority().mint('job-quick-add').reveal();
    expect(await call('POST', '/api/jobs/job-quick-add/plan-conflict', REPORT, stale)).toMatchObject({ status: 401, body: { error: 'job_token_invalid' } });
    // The minion learns the door from its plan policy, and the old way stays
    // for when GC refuses or can't be reached: Gru files it from its last words.
    expect(PLAN_POLICY).toContain('stop that part and report it with POST /api/jobs/<your job id>/plan-conflict and your job token: ' +
      'the part by its id in the provenance below, the plan\'s exact words, what is so instead and the proof; then build the rest. ' +
      'If GC refuses or can\'t be reached, put both exact quotes in your completion report, so Gru reports it for you.');
    // Its token still opens no plan route.
    expect(await call('GET', `/api/plans/${planId}`, undefined, minion)).toMatchObject({ status: 403, body: { error: 'job_token_route_refused' } });
    expect(ledger.listPlanConflictReports(planId)).toHaveLength(1);
  });
});
