import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BuildView } from '../src/plans/build-handoff.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventBus } from '../src/events/bus.js';
import { INTAKE_SOURCE_POLICY } from '../src/intake/approval.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { CONFLICT_LEAVE_OPTION, PlanError } from '../src/ledger/plans.js';
import { buildHolds, conflictPartHeists } from '../src/plans/build-plan.js';
import { buildFactsOf, firstTicks } from '../src/plans/build-rules.js';
import { createConflictResumer, type ConflictResumer } from '../src/plans/conflict-resume.js';
import { executeAcceptedDirective } from '../src/dispatch/directive-progress.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { withNativeDirectiveFixture } from './helpers/directive-native-fixture.js';
import { makeFixtureRepo } from './helpers/fixture-repo.js';
import { createPlanner } from '../src/plans/planner.js';
import { createBuildStatusReader } from '../src/plans/build-status-reader.js';
import { planBuildCapture, planBuildIntakePlan, planVersionIdentities, renderPlanHeistBriefing } from '../src/plans/build-slice.js';
import { PlanConflictError } from '../src/plans/plan-conflict.js';
import { managedRepoPathByName } from '../src/repos/managed-names.js';
import type { AgentHandle, PromptOptions, PromptTurnVerdict, RuntimeEvent, RuntimeEventListener } from '../src/runtime/types.js';
import { ALL, entriesByHeist, handoffFixture, REPO, setState, writeVersion, type HandoffFixture } from './helpers/plans-handoff-fixture.js';
import { PANTRY_AGREED, exampleDocument } from '../web/mock/plan-examples.js';

/**
 * The rest of #693 phase 6: the conflict card's hold on the hand-off, the
 * held job and its words, and the directives that resume it (the owner
 * keeps the plan as it is; Margo answers from the plan).
 */

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0)) close(); });

const REPORT = {
  part: 'requirement-R3',
  says: 'Adding something takes one scan or a few typed letters.',
  instead: 'The barcode library in package.json reads only QR codes, so a scan can\'t add oat milk.',
  proof: 'package.json:14 "qr-only-reader": "^2.0.0"',
};

function loop(heists: readonly string[] = ['quick-add', 'barcode-scanning', 'shared-list']) {
  const dir = mkdtempSync(join(tmpdir(), 'gru-plans-conflict-loop-'));
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const ledger = new LedgerApi(db.handle, { bus });
  closes.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const planId = ledger.createPlan({ name: 'Pantry Pal', repo: 'pantry' }, (name) => name === 'pantry').id;
  ledger.askPlanQuestions(planId, PANTRY_AGREED.cards.map((card) => ({ key: card.key, kind: 'open', question: `What about ${card.key}?`, context: 'One line is enough.' })));
  for (const card of PANTRY_AGREED.cards) ledger.answerPlanQuestion(planId, card.key, { answer: { kind: 'your-call' }, cardRevision: 1 });
  ledger.recordPlanBlueprint(planId, { document: JSON.parse(JSON.stringify(PANTRY_AGREED.sent)) as Record<string, unknown> });
  const source = ledger.planBuildSource(planId, 1);
  const capture = planBuildCapture(source);
  const plan = planBuildIntakePlan(source, capture);
  const workflow = { id: 'w'.repeat(64), sha256: '0'.repeat(64) } as never;
  for (const [index, key] of heists.entries()) {
    const heist = plan.heists.find((candidate) => candidate.id === key)!;
    const briefing = renderPlanHeistBriefing({
      proposal: { snapshots: capture.snapshots, workflow }, heist, sourcePolicy: INTAKE_SOURCE_POLICY,
      approval: { intakeId: planId, requestId: `v1-${index}`, revisionId: '0'.repeat(64), selected: [key] },
    });
    const id = `job-${key}`;
    ledger.enqueuePipelineEntry({ id, repoPath: '/workspace/pantry', title: heist.title, briefing });
    ledger.claimPipelineEntry({ id, holder: 'test' });
    ledger.addJob({ id, repo: 'pantry', title: heist.title, briefing });
    ledger.markPipelineAdmitted({ id, jobId: id });
    ledger.setJobStatus(id, 'working');
  }
  const resumer = (): { readonly resumer: ConflictResumer; readonly runs: { readonly jobId: string; readonly requestId: string; readonly directive: string }[] } => {
    const runs: { jobId: string; requestId: string; directive: string }[] = [];
    const created = createConflictResumer({
      ledger, bus,
      run: async (input) => { runs.push(input); },
    });
    closes.push(() => created.dispose());
    return { resumer: created, runs };
  };
  return { ledger, bus, db, planId, resumer };
}

function refusal(run: () => unknown): { readonly code: string; readonly message: string } {
  try {
    run();
  } catch (error) {
    if (error instanceof PlanConflictError || error instanceof PlanError) return { code: error.code, message: error.message };
    throw error;
  }
  throw new Error('expected a refusal');
}

/** The card reading that words a conflict card in Margo's words. */
function reading(overrides: Record<string, unknown> = {}): unknown {
  return {
    card: {
      turnedOut: 'The barcode library shipped in package.json reads QR codes only.',
      buildable: true,
      options: [{ id: 'typed-only', label: 'Type it instead', consequence: 'Quick add loses scanning; the rest stays.' }],
      recommendedOption: 'typed-only',
      recommendation: 'Scanning cannot be built with this library.',
      ...overrides,
    },
  };
}

describe('plan conflicts: the hold on the build and the held job', () => {
  it('a conflict card holds only the heists whose part it is about, and none after the owner keeps the plan as it is', () => {
    const { ledger, planId } = loop();
    const doc = exampleDocument(PANTRY_AGREED);
    expect(conflictPartHeists(doc, 'requirement-R3')).toEqual(['barcode-scanning', 'quick-add']);
    expect(conflictPartHeists(doc, 'heist-live-updates')).toEqual(['live-updates']);
    expect(conflictPartHeists(doc, 'how')).toEqual(['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks']);
    expect(conflictPartHeists(doc, 'decision-sign-in')).toEqual(['shared-list', 'barcode-scanning', 'quick-add']);
    expect(conflictPartHeists(doc, 'assumption-sync-speed')).toEqual(['live-updates']);
    expect(conflictPartHeists(doc, 'requirement-R9')).toEqual([]);
    // A dropped requirement holds no heist through its step or its assumption.
    const dropped = JSON.parse(JSON.stringify(doc)) as { requirements: { id: string; dropped?: boolean }[]; build: { heists: { key: string; covers: string[] }[] } };
    dropped.requirements.find((requirement) => requirement.id === 'R2')!.dropped = true;
    for (const heist of dropped.build.heists) heist.covers = heist.covers.filter((id) => id !== 'R2');
    expect(conflictPartHeists(dropped as never, 'step-see')).toEqual([]);
    expect(conflictPartHeists(dropped as never, 'assumption-sync-speed')).toEqual([]);
    ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    const open = ledger.getPlanView(planId).questions;
    const holds = buildHolds(doc, open);
    expect(holds).toHaveLength(1);
    expect(holds[0]).toMatchObject({ reason: 'waiting', conflict: true, wholePlan: false, heists: ['barcode-scanning', 'quick-add'] });
    // With the card answered "Leave the plan as it is" there is no redraw
    // and no hold: the plan stays as written.
    const key = open.find((question) => question.card.kind === 'conflict')!.key;
    ledger.answerPlanQuestion(planId, key, { answer: { kind: 'option', optionId: CONFLICT_LEAVE_OPTION }, cardRevision: 1 });
    const answered = ledger.getPlanView(planId).questions;
    expect(answered.find((question) => question.key === key)?.changedSinceBlueprint).toBe(false);
    expect(buildHolds(doc, answered)).toEqual([]);
  });

  it('an open conflict card holds only its own heists, and another heist can be approved while it waits', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    const source = h.ledger.planBuildSource(planId, 1);
    const capture = planBuildCapture(source);
    const plan = planBuildIntakePlan(source, capture);
    const heist = plan.heists.find((candidate) => candidate.id === 'quick-add')!;
    const briefing = renderPlanHeistBriefing({
      proposal: { snapshots: capture.snapshots, workflow: h.intake.workflow() }, heist, sourcePolicy: INTAKE_SOURCE_POLICY,
      approval: { intakeId: planId, requestId: 'v1-0', revisionId: '0'.repeat(64), selected: ['quick-add'] },
    });
    h.ledger.addJob({ id: 'job-quick-add', repo: REPO, title: heist.title, briefing });
    h.ledger.setJobStatus('job-quick-add', 'working');
    expect(h.ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT }).state).toBe('carded');
    const view = await h.buildView(planId);
    expect(view.holds).toMatchObject([{ key: expect.stringContaining('conflict-requirement-r3-'), conflict: true, heists: ['barcode-scanning', 'quick-add'] }]);
    // Shared list does not build R3: the open conflict card holds it not.
    const reply = await h.approve(planId, ['shared-list']);
    expect(reply.status).toBe(200);
    expect((await h.buildView(planId)).heists.find((candidate) => candidate.key === 'shared-list')?.handover).toBe('handed-over');
  });

  it('holds a plan heist whose minion reported a conflict: blocked for the owner, its entry says why, never an unknown Gru obligation', () => {
    const { ledger, planId, db } = loop();
    ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    const hold = ledger.holdPlanConflictJob('job-quick-add');
    expect(hold).toMatchObject({
      planId, key: expect.stringContaining('conflict-requirement-r3-'), jobId: 'job-quick-add', part: 'requirement-R3', label: 'R3',
      reason: 'the plan and the code disagree about R3: decide on the Plan page', heldBy: 'owner',
    });
    expect(ledger.getJob('job-quick-add')?.status).toBe('blocked');
    expect(ledger.getPipelineEntry('job-quick-add')?.holdReason).toBe('the plan and the code disagree about R3: decide on the Plan page');
    const debts = ledger.listObligations({ jobId: 'job-quick-add' });
    expect(debts.map((debt) => [debt.category, debt.nextAction])).toEqual([
      [{ kind: 'known', category: 'plan-conflict' }, { kind: 'owner-decision', decision: 'the plan and the code disagree: decide on the Plan page' }],
    ]);
    expect(debts.some((debt) => debt.category.kind === 'unknown')).toBe(false);
    // The other heists go on; only this job is held.
    expect(ledger.getJob('job-shared-list')?.status).toBe('working');
    expect(ledger.getPipelineEntry('job-shared-list')?.holdReason).toBeNull();
    const held = ledger.listEvents({ limit: 1000 }).filter((event) => event.kind === 'pipeline.held');
    expect(held.at(-1)?.payload).toMatchObject({ entry_id: 'job-quick-add', reason: 'the plan and the code disagree about R3: decide on the Plan page', by: null });
    // Idempotent: the same hold again writes nothing more.
    const before = Number((db.handle.prepare('SELECT MAX(seq) AS seq FROM events').get() as { seq: number }).seq);
    expect(ledger.holdPlanConflictJob('job-quick-add')?.reason).toBe('the plan and the code disagree about R3: decide on the Plan page');
    expect(Number((db.handle.prepare('SELECT MAX(seq) AS seq FROM events').get() as { seq: number }).seq)).toBe(before);
  });

  it('the owner keeps the plan as it is: no new version, a directive with Margo\'s reason and the note, and a report refused with the answer', async () => {
    const { ledger, planId, resumer } = loop();
    const outcome = ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    const first = ledger.listPlanConflictReports(planId)[0]!;
    ledger.readPlanConflictReport(planId, first.reportId, reading());
    ledger.holdPlanConflictJob('job-quick-add');
    const card = ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    expect(card.card.recommendation).toBe('Scanning cannot be built with this library.');
    const { resumer: resume, runs } = resumer();
    ledger.answerPlanQuestion(planId, outcome.key, {
      answer: { kind: 'option', optionId: CONFLICT_LEAVE_OPTION }, cardRevision: card.cardRevision, note: 'Keep it as written for now.',
    });
    await resume.idle();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.jobId).toBe('job-quick-add');
    expect(runs[0]!.directive).toBe([
      'The owner keeps the plan as it is: build R3 as the plan says.',
      'Margo\'s reason: “Scanning cannot be built with this library.”',
      'The owner\'s note, for this work only: “Keep it as written for now.”',
      'Build the rest of the heist, then end your turn.',
    ].join('\n'));
    // No new version, no approval.
    expect(ledger.getPlanView(planId).blueprint?.revision).toBe(1);
    // The held job is working again, its hold cleared, the debt settled.
    expect(ledger.getJob('job-quick-add')?.status).toBe('working');
    expect(ledger.getPipelineEntry('job-quick-add')?.holdReason).toBeNull();
    expect(ledger.listObligations({ jobId: 'job-quick-add' }).filter((debt) => debt.state === 'open' || debt.state === 'waiting')).toEqual([]);
    const directive = ledger.getDirective(runs[0]!.requestId);
    expect(directive).toMatchObject({ jobId: 'job-quick-add', requestKind: 'directive', deliverySeq: null });
    expect(JSON.parse(directive!.payload)).toMatchObject({ directive: runs[0]!.directive });
    // Asked once: a new report on the same key for this job and version is
    // refused with the answer and the note.
    const refused = refusal(() => ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: { ...REPORT, instead: 'Still only QR codes.' } }));
    expect(refused.code).toBe('plan_conflict_decided');
    expect(refused.message).toBe('the owner decided this conflict already: Leave the plan as it is. Their note, for this work only: Keep it as written for now. Build from that decision');
  });

  it('Margo\'s answer from the plan reaches the held heist without it asking again, as a directive in GC\'s words', async () => {
    const { ledger, planId, resumer } = loop();
    const outcome = ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    const report = ledger.listPlanConflictReports(planId)[0]!;
    ledger.holdPlanConflictJob('job-quick-add');
    const { resumer: resume, runs } = resumer();
    expect(ledger.readPlanConflictReport(planId, report.reportId, {
      answer: { part: 'requirement-R3', quote: 'one scan or a few typed letters', words: 'Build the typed way and leave scanning for later.' },
    }).outcome).toBe('answered');
    await resume.idle();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.directive).toBe('Margo found that the plan answers this: "one scan or a few typed letters" (requirement-R3). Build the typed way and leave scanning for later.\nBuild that part as the plan says, then end your turn.');
    expect(ledger.getJob('job-quick-add')?.status).toBe('working');
    expect(ledger.getPipelineEntry('job-quick-add')?.holdReason).toBeNull();
    expect(ledger.getJob('job-quick-add')?.status).not.toBe('blocked');
    // Reporting again still reads the plan's answer with the state `answered`.
    const again = ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    expect(again).toMatchObject({ key: outcome.key, state: 'answered' });
  });

  it('re-holds a job whose turn ended before the answer arrived, then sends the leave directive', async () => {
    const { ledger, planId, resumer } = loop();
    const outcome = ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    const card = ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    // The owner answered while the minion was still working: nothing resumes yet.
    const { resumer: resume, runs } = resumer();
    ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'option', optionId: CONFLICT_LEAVE_OPTION }, cardRevision: card.cardRevision });
    await resume.idle();
    expect(runs).toEqual([]);
    // The turn ends: GC holds the job, and the waiting decision resumes it.
    expect(ledger.holdPlanConflictJob('job-quick-add')?.heldBy).toBe('gc');
    await resume.idle();
    expect(runs).toHaveLength(1);
    expect(runs[0]!.directive).toContain('The owner keeps the plan as it is: build R3 as the plan says.');
    expect(ledger.getJob('job-quick-add')?.status).toBe('working');
  });

  it('words the hold of a conflict that waits for a place as waiting, not decide on the Plan page', () => {
    const { ledger, planId } = loop();
    const briefing = ledger.getJobWithBriefing('job-quick-add')!.briefing;
    ledger.addJob({ id: 'job-third', repo: 'pantry', title: 'Third heist', briefing });
    ledger.setJobStatus('job-third', 'working');
    const quotes = ['one scan', 'a few typed letters', 'one scan or a few', 'Adding something', 'takes one scan'];
    const jobs = ['job-quick-add', 'job-barcode-scanning', 'job-quick-add', 'job-barcode-scanning', 'job-third'];
    const outcomes = quotes.map((says, index) => ledger.reportPlanConflict({
      jobId: jobs[index]!, by: 'minion', body: { ...REPORT, says, instead: `no ${index}`, proof: `p${index}` },
    }));
    expect(outcomes[4]!.state).toBe('waiting');
    const waiting = ledger.listPlanConflicts(planId).find((conflict) => conflict.card === null)!;
    const report = ledger.listPlanConflictReports(planId).find((candidate) => candidate.key === waiting.conflict.key)!;
    const hold = ledger.holdPlanConflictJob(report.jobId)!;
    expect(hold).toMatchObject({ heldBy: 'gc', reason: 'the conflict about R3 waits for a place among the conflicts the owner is shown' });
    expect(hold.reason).not.toContain('decide on the Plan page');
    const summary = ledger.listPlansInPlanning().find((plan) => plan.id === planId)!;
    expect(summary.conflicts).toHaveLength(4);
    expect(summary.conflicts?.some((conflict) => conflict.key === waiting.conflict.key)).toBe(false);
    // The view says which reports wait, in reported order, so the Plan page
    // can say how many.
    const view = ledger.getPlanView(planId);
    expect(view.waitingConflicts).toMatchObject([{ key: waiting.conflict.key, part: 'requirement-R3', label: 'R3' }]);
  });

  it('archiving a plan releases every conflict hold on its heists', () => {
    const { ledger, planId } = loop();
    ledger.reportPlanConflict({ jobId: 'job-quick-add', by: 'minion', body: REPORT });
    expect(ledger.holdPlanConflictJob('job-quick-add')?.heldBy).toBe('owner');
    expect(ledger.planConflictHeld('job-quick-add')).toBe(true);
    ledger.archivePlan(planId);
    expect(ledger.planConflictHeld('job-quick-add')).toBe(false);
    expect(ledger.getPipelineEntry('job-quick-add')?.holdReason).toBeNull();
    expect(ledger.listObligations({ jobId: 'job-quick-add' }).filter((debt) => debt.category.kind === 'known' && debt.category.category === 'plan-conflict'
      && ['open', 'waiting', 'suspended'].includes(debt.state))).toEqual([]);
    expect(ledger.getJob('job-quick-add')?.status).toBe('binned');
  });
});


describe('plan conflicts: the answer turn and the amendment', () => {
  /** Start a job for a heist entry, as a dispatched minion would be. */
  function start(h: HandoffFixture, key: string): { readonly id: string; readonly briefing: string } {
    const entry = entriesByHeist(h).get(key)!;
    expect(h.ledger.claimPipelineEntry({ id: entry.id, holder: 'test' })).not.toBeNull();
    h.ledger.addJob({ id: entry.id, repo: REPO, title: key, briefing: entry.briefing });
    h.ledger.markPipelineAdmitted({ id: entry.id, jobId: entry.id });
    h.ledger.setJobStatus(entry.id, 'working');
    return { id: entry.id, briefing: entry.briefing };
  }

  it('the held job reads "Held by you: the plan and the code disagree about R3: decide on the Plan page", and what waits on it says blocked now', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const shared = start(h, 'shared-list');
    const outcome = h.ledger.reportPlanConflict({
      jobId: shared.id, by: 'minion',
      body: { ...REPORT, part: 'requirement-R1', says: 'Both people see the same list on their own phone.' },
    });
    expect(outcome.state).toBe('carded');
    expect(h.ledger.holdPlanConflictJob(shared.id)).not.toBeNull();
    const statusReader = createBuildStatusReader({
      ledger: h.ledger, bus: h.bus, repoPath: (name) => managedRepoPathByName(join(h.root, 'workspace'), [REPO], name),
      workflow: () => h.intake.workflow(),
    });
    closes.push(() => statusReader.dispose());
    const status = statusReader.status(h.ledger.listPlansInPlanning().find((plan) => plan.id === planId)!);
    expect(status?.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({
      state: 'held', heldBy: 'owner',
      words: 'Held by you: the plan and the code disagree about R1: decide on the Plan page',
    });
    expect(status?.summary.held).toBe(1);
    const pipeline = h.pipeline.view();
    expect(JSON.stringify(pipeline)).toContain('waiting for Shared list to be merged (blocked now)');
    // The other heists' entries are unaffected; blocked is not terminal, so
    // its lane stays (sweep-ack releases terminal lanes only).
    expect(h.ledger.getPipelineEntry(shared.id)?.holdReason).toBe('the plan and the code disagree about R1: decide on the Plan page');
    // Once the owner decides, the hold words no longer say to decide.
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Both people see one list, on both phones.' }, cardRevision: card.cardRevision });
    expect(h.ledger.getPipelineEntry(shared.id)?.holdReason).toBe('the owner answered the conflict about R1: the change waits for your approval on the Plan page');
    expect(statusReader.status(h.ledger.listPlansInPlanning().find((plan) => plan.id === planId)!)?.heists.find((heist) => heist.key === 'shared-list')?.words)
      .toBe('Held by you: the owner answered the conflict about R1: the change waits for your approval on the Plan page');
  });

  it('marks the heist held for a plan conflict in the build status, the one archiving bins, and no other blocked heist', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const shared = start(h, 'shared-list');
    const quick = start(h, 'quick-add');
    h.ledger.reportPlanConflict({
      jobId: shared.id, by: 'minion',
      body: { ...REPORT, part: 'requirement-R1', says: 'Both people see the same list on their own phone.' },
    });
    expect(h.ledger.holdPlanConflictJob(shared.id)).not.toBeNull();
    // Blocked for another reason: held, but archiving leaves it be.
    h.ledger.setJobStatus(quick.id, 'blocked');
    const reader = createBuildStatusReader({
      ledger: h.ledger, bus: h.bus, repoPath: (name) => managedRepoPathByName(join(h.root, 'workspace'), [REPO], name),
      workflow: () => h.intake.workflow(),
    });
    closes.push(() => reader.dispose());
    const read = () => reader.status(h.ledger.getPlanView(planId).plan)!;
    const before = read();
    expect(before.heists.filter((heist) => heist.state === 'held').map((heist) => heist.key).sort()).toEqual(['quick-add', 'shared-list']);
    expect(before.heists.filter((heist) => heist.conflictHeld === true).map((heist) => heist.key)).toEqual(['shared-list']);
    expect(before.heists.find((heist) => heist.key === 'quick-add')).not.toHaveProperty('conflictHeld');
    h.ledger.archivePlan(planId);
    const after = read();
    expect(after.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({ state: 'failed', words: 'Failed: its job was binned' });
    expect(after.heists.find((heist) => heist.key === 'quick-add')?.state).toBe('held');
    expect(after.heists.some((heist) => heist.conflictHeld === true)).toBe(false);
  });

  it('the owner\'s answer starts a Margo turn that writes version N+1, and FOR YOU names the version and the heist', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const session: StubSession = new StubSession();
    const planner = createPlanner({
      ledger: h.ledger, bus: h.bus,
      slot: { ensure: async () => session as unknown as AgentHandle },
      ops: () => ({ baseUrl: 'http://127.0.0.1:7665', configPath: '/srv/gru/config.toml' }),
    });
    closes.push(() => planner.dispose());
    session.script = (self) => {
      const prompt = self.prompts.at(-1)!;
      expect(prompt).toContain(`Write version 2 of the Blueprint`);
      expect(prompt).toContain(`Name \`${outcome.key}\` in "decidedBy"`);
      // Margo writes version 2 from the answer: R3 says typed letters, and
      // the conflict card's key is in the steps' decidedBy.
      const doc = pantryPalAgreedDocument() as Doc;
      doc.requirements = doc.requirements.map((requirement) => requirement.id === 'R3'
        ? { ...requirement, text: 'Adding something takes a few typed letters.' } : requirement);
      doc.flow!.steps = doc.flow!.steps.map((step) => step.id === 'add'
        ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step);
      h.ledger.recordPlanBlueprint(planId, { document: doc });
      self.say('Version 2 is written: typing is enough for now.');
      return { ok: true, error: null };
    };
    const answer = await h.call('POST', `/api/plans/${planId}/questions/${outcome.key}/answer`, {
      answer: { kind: 'change', text: 'Typing is enough for now; scanning can wait.' }, note: 'Keep the scan for later.', cardRevision: 1,
    });
    expect(answer.status).toBe(200);
    await planner.idle();
    expect(session.prompts).toHaveLength(1);
    expect(h.ledger.getPlanView(planId).blueprint?.revision).toBe(2);
    expect(h.ledger.planConflictChange(planId)).toMatchObject({ revision: 2, key: outcome.key, heistKey: 'quick-add', heistTitle: 'Quick add' });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    expect([card.status, card.changedSinceBlueprint]).toEqual(['answered', false]);
  });

  it('keeps the plan as it is: no wake claim and no Margo turn', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    const session = new StubSession('margo-leave');
    const planner = createPlanner({
      ledger: h.ledger, bus: h.bus,
      slot: { ensure: async () => session as unknown as AgentHandle },
      ops: () => ({ baseUrl: 'http://127.0.0.1:7665', configPath: '/srv/gru/config.toml' }),
    });
    closes.push(() => planner.dispose());
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'option', optionId: CONFLICT_LEAVE_OPTION }, cardRevision: card.cardRevision });
    await planner.idle();
    expect(session.prompts).toEqual([]);
    expect(h.ledger.planAnswerWakeClaims(planId).filter((claim) => claim.key === outcome.key)).toEqual([]);
    expect(h.ledger.plannerUnreadOwnerAnswers(planId).filter((question) => question.key === outcome.key)).toEqual([]);
  });

  it('seeds a conflict answer recorded before wake claims existed on boot, once', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough.' }, cardRevision: card.cardRevision });
    // Model the previous release: no wake claim on any answer event.
    h.db.handle.prepare("UPDATE events SET payload = json_remove(payload, '$.wakeClaim') WHERE kind = 'plan.question.answered' AND json_extract(payload, '$.planId') = ?").run(planId);
    expect(h.ledger.planAnswerWakeClaims(planId)).toEqual([]);
    expect(h.ledger.plansWithPendingPlannerTurns()).toEqual([planId]);
    const session = new StubSession('margo-restart');
    session.script = (self) => { drawConflictAnswer(h, planId, outcome.key); self.say('Version 2 is written.'); return { ok: true, error: null }; };
    const planner = createPlanner({
      ledger: h.ledger, bus: h.bus,
      slot: { ensure: async () => session as unknown as AgentHandle },
      ops: () => ({ baseUrl: 'http://127.0.0.1:7665', configPath: '/srv/gru/config.toml' }),
      pendingTurnPlans: () => h.ledger.plansWithPendingPlannerTurns(),
    });
    closes.push(() => planner.dispose());
    planner.wakePendingTurns();
    await planner.idle();
    expect(session.prompts).toHaveLength(1);
    expect(session.prompts[0]).toContain('Write version 2 of the Blueprint');
  });

  it('gives the owner\'s conflict answer and note once in her turn\'s message', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const session = new StubSession('margo-conflict-once');
    session.script = (self) => { drawConflictAnswer(h, planId, outcome.key); self.say('Version 2 is written.'); return { ok: true, error: null }; };
    const planner = createPlanner({
      ledger: h.ledger, bus: h.bus,
      slot: { ensure: async () => session as unknown as AgentHandle },
      ops: () => ({ baseUrl: 'http://127.0.0.1:7665', configPath: '/srv/gru/config.toml' }),
    });
    closes.push(() => planner.dispose());
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough for the first release.' }, note: 'Scanning can come later.', cardRevision: card.cardRevision });
    await planner.idle();
    expect(session.prompts).toHaveLength(1);
    const prompt = session.prompts[0]!;
    expect([prompt.split('Typing is enough for the first release.').length - 1, prompt.split('Scanning can come later.').length - 1]).toEqual([1, 1]);
    expect(prompt).toContain('Write version 2 of the Blueprint');
  });

  it('follows up when her turn read a conflict answer but wrote no new version, then says so and keeps Ask her again', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    expect(h.ledger.holdPlanConflictJob(quick.id)).not.toBeNull();
    const session = new StubSession('margo-conflict-read');
    const planner = createPlanner({
      ledger: h.ledger, bus: h.bus,
      slot: { ensure: async () => session as unknown as AgentHandle },
      ops: () => ({ baseUrl: 'http://127.0.0.1:7665', configPath: '/srv/gru/config.toml' }),
    });
    closes.push(() => planner.dispose());
    session.script = (self) => {
      if (session.prompts.length === 1) {
        // The owner answers the conflict while she works on their message,
        // and she reads the plan again (as her role says) before she replies:
        // her turn read the answer, yet writes no version from it.
        h.ledger.plannerReadsPlan(planId);
        h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough for now.' }, cardRevision: 1 });
        h.ledger.plannerReadsPlan(planId);
      }
      // Asked again by the owner, she writes it.
      if (session.prompts.length === 4) drawConflictAnswer(h, planId, outcome.key);
      self.say('Answered your question about sharing.');
      return { ok: true, error: null };
    };
    planner.say(planId, { text: 'Can two people share one list?' });
    await planner.idle();
    // Two turns follow by themselves, each asked for version 2; then GC says so.
    expect(session.prompts).toHaveLength(3);
    for (const prompt of session.prompts.slice(1)) expect(prompt).toContain('Write version 2 of the Blueprint');
    expect(h.ledger.listPlanMessages(planId).at(-1)).toMatchObject({ author: 'notice', body: 'Margo has not drawn your latest answer into the plan yet. Try again when you are ready.' });
    expect(h.ledger.planConflictHeld(quick.id)).toBe(true);
    // What she owes counts the conflict answer, so the page offers Ask her again, and the retry carries it.
    expect(h.ledger.plannerUnreadOwnerAnswers(planId)).toEqual([]);
    expect(h.ledger.plannerOwedAnswers(planId).map((question) => question.key)).toEqual([outcome.key]);
    planner.retry(planId);
    await planner.idle();
    expect(session.prompts).toHaveLength(4);
    expect(session.prompts[3]).toContain('Write version 2 of the Blueprint');
    expect(h.ledger.getPlanView(planId).blueprint?.revision).toBe(2);
    expect(h.ledger.plannerOwedAnswers(planId)).toEqual([]);
  });

  it('keeps a conflict change immediate while another card waits, coalesced with the answer already pending', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    writeVersion(h, planId, (doc) => ({ ...doc, shape: 'drafting' }));
    h.ledger.askPlanQuestions(planId, [
      { key: 'one', kind: 'open', question: 'Question one?', context: 'One line.' },
      { key: 'two', kind: 'open', question: 'Question two?', context: 'One line.' },
    ]);
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const conflict = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    const session = new StubSession('margo-conflict-now');
    session.script = (self) => { drawConflictAnswer(h, planId, outcome.key); self.say('Drawn.'); return { ok: true, error: null }; };
    const planner = createPlanner({
      ledger: h.ledger, bus: h.bus,
      slot: { ensure: async () => session as unknown as AgentHandle },
      ops: () => ({ baseUrl: 'http://127.0.0.1:7665', configPath: '/srv/gru/config.toml' }),
    });
    closes.push(() => planner.dispose());
    h.ledger.answerPlanQuestion(planId, 'one', { answer: { kind: 'your-call' }, cardRevision: 1 });
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough.' }, cardRevision: conflict.cardRevision });
    await planner.idle();
    expect(session.prompts).toHaveLength(1);
    expect(session.prompts[0]).toContain('- one — Question one?:');
    expect(session.prompts[0]).toContain('Write version 3 of the Blueprint');
    expect(h.ledger.planAnswerWakeClaims(planId)).toEqual([]);
  });

  it('approves the answer as an amendment to the held raising heist, and step 6 for the other heists, with no deadlock', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    start(h, 'live-updates');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, {
      answer: { kind: 'change', text: 'Typing is enough for now; scanning can wait.' }, cardRevision: card.cardRevision, note: 'Keep the scan for later.',
    });
    h.ledger.holdPlanConflictJob(quick.id);
    const held = h.ledger.getJob(quick.id)!;
    expect(held.status).toBe('blocked');
    // Version 2 draws R3 from the answer, changes R2 too (a started heist's
    // follow-up), and names the conflict card on its steps.
    writeVersion(h, planId, (doc) => {
      const typed = doc as Doc;
      typed.requirements = typed.requirements.map((requirement) => requirement.id === 'R3'
        ? { ...requirement, text: 'Adding something takes a few typed letters.' }
        : requirement.id === 'R2' ? { ...requirement, text: `${String(requirement['text'])} Changes arrive within a minute.` } : requirement);
      typed.flow!.steps = typed.flow!.steps.map((step) => step.id === 'add'
        ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step);
      return typed;
    });
    const view = await h.buildView(planId);
    const quickView = view.heists.find((heist) => heist.key === 'quick-add')!;
    expect(quickView).toMatchObject({ handover: 'started', amend: true, base: { id: quick.id, job: 'blocked' } });
    const beforeReader = createBuildStatusReader({
      ledger: h.ledger, bus: h.bus, repoPath: (name) => managedRepoPathByName(join(h.root, 'workspace'), [REPO], name),
      workflow: () => h.intake.workflow(),
    });
    closes.push(() => beforeReader.dispose());
    const beforeStatus = beforeReader.status(h.ledger.listPlansInPlanning().find((plan) => plan.id === planId)!);
    expect(beforeStatus?.heists.find((heist) => heist.key === 'quick-add')?.changed).toContain('approving sends the change to its held minion now');
    expect(beforeStatus?.heists.find((heist) => heist.key === 'quick-add')?.changed).not.toContain('ticking it queues the change');
    // The change is ticked already on the page (first ticks).
    const blueprint2 = h.ledger.getPlanBlueprint(planId, 2);
    if (blueprint2.format !== 2 || blueprint2.document.build === null) throw new Error('expected version 2 with a build plan');
    const facts = buildFactsOf(blueprint2.document.build, {
      heists: view.heists, dropped: view.dropped, holds: view.holds, limits: view.limits, approvals: view.approvals,
    }, true);
    expect([...firstTicks(facts)]).toEqual(expect.arrayContaining(['quick-add', 'barcode-scanning', 'live-updates']));
    // The held job resumes by directive once the amendment lands.
    const runs: { jobId: string; requestId: string; directive: string }[] = [];
    const resumer = createConflictResumer({ ledger: h.ledger, bus: h.bus, run: async (input) => { runs.push(input); } });
    closes.push(() => resumer.dispose());
    const before = entriesByHeist(h);
    const reply = await h.approve(planId, ['quick-add', 'barcode-scanning', 'live-updates']);
    expect(reply.status).toBe(200);
    await resumer.idle();
    const approvalId = (reply.body['approval'] as { approvalId: string }).approvalId;
    // No follow-up waits on the raising heist's own blocked base: no entry
    // for quick-add other than the base, and the base is amended in place.
    const after = entriesByHeist(h);
    expect(after.get('quick-add')?.id).toBe(before.get('quick-add')?.id);
    const amendments = h.ledger.listJobAmendments(quick.id);
    expect(amendments).toHaveLength(1);
    expect(amendments[0]).toMatchObject({ effect: 'material', approval: { by: 'owner', reference: approvalId } });
    expect(amendments[0]!.body).toContain('R3 now says');
    expect(amendments[0]!.body).toContain('Adding something takes a few typed letters.');
    expect(h.ledger.effectiveContract(quick.id)?.text).toContain('Adding something takes a few typed letters.');
    expect(h.ledger.listPlanBuildAmendments(planId)).toMatchObject([{
      planId, key: 'quick-add', entryId: quick.id, revision: 2, approvalId,
      identity: planVersionIdentities(h.ledger.planBuildSource(planId, 2)).get('quick-add'),
    }]);
    // The approval's amendment facts and the status after it: handed-over,
    // resumed, no deadlock.
    expect(runs).toHaveLength(1);
    expect(runs[0]!.jobId).toBe(quick.id);
    expect(runs[0]!.directive).toContain('The owner answered the conflict about R3');
    expect(runs[0]!.directive).toContain('The owner\'s note, for this work only: “Keep the scan for later.”');
    expect(h.ledger.getJob(quick.id)?.status).toBe('working');
    expect(h.ledger.getPipelineEntry(quick.id)?.holdReason).toBeNull();
    expect((await h.buildView(planId)).heists.find((heist) => heist.key === 'quick-add')?.handover).toBe('handed-over');
    const statusReader = createBuildStatusReader({
      ledger: h.ledger, bus: h.bus, repoPath: (name) => managedRepoPathByName(join(h.root, 'workspace'), [REPO], name),
      workflow: () => h.intake.workflow(),
    });
    closes.push(() => statusReader.dispose());
    const status = statusReader.status(h.ledger.listPlansInPlanning().find((plan) => plan.id === planId)!);
    expect(status?.heists.find((heist) => heist.key === 'quick-add')).toMatchObject({ state: 'working', changed: null });
    // Step 6 for the other heists: barcode-scanning (not started) replaced;
    // live-updates (started) gets a follow-up waiting on its base; shared-list
    // and offline-ticks keep their entries untouched.
    expect(after.get('barcode-scanning')?.id).not.toBe(before.get('barcode-scanning')?.id);
    const liveEntries = h.ledger.listPipelineEntries().filter((entry) => (JSON.parse(entry.briefing) as { heist: { id: string } }).heist.id === 'live-updates');
    expect(liveEntries.filter((entry) => entry.state !== 'cancelled').length).toBeGreaterThan(1);
    expect(liveEntries.some((entry) => entry.prerequisites.some((prerequisite) => {
      const prior = h.ledger.listPipelineEntries().find((candidate) => candidate.id === prerequisite.id);
      return prior !== undefined && (JSON.parse(prior.briefing) as { heist: { id: string } }).heist.id === 'live-updates';
    }))).toBe(true);
    expect(after.get('shared-list')?.id).toBe(before.get('shared-list')?.id);
    // Offline ticks waited on live-updates, so step 6 moves it onto the follow-up.
    expect(after.get('offline-ticks')?.id).not.toBe(before.get('offline-ticks')?.id);
    expect(h.ledger.listJobAmendments(liveEntries[0]!.id)).toEqual([]);
    // A report after the amendment is checked against the amended version's
    // words and slice, not the original briefing's old bytes.
    const newReport = h.ledger.reportPlanConflict({
      jobId: quick.id, by: 'minion',
      body: { part: 'requirement-R3', says: 'Adding something takes a few typed letters.', instead: 'The library cannot type either.', proof: 'src/x.ts:1' },
    });
    expect(newReport).toMatchObject({ state: 'carded', again: false });
    expect(h.ledger.listPlanConflictReports(planId).filter((report) => report.key === newReport.key).at(-1)?.revision).toBe(2);
  });

  it('hands a raising heist whose job has merged an ordinary follow-up, never an amendment (#817)', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough for now.' }, cardRevision: card.cardRevision });
    writeVersion(h, planId, (doc) => {
      const typed = doc as Doc;
      typed.requirements = typed.requirements.map((requirement) => (requirement.id === 'R3' ? { ...requirement, text: 'Adding something takes a few typed letters.' } : requirement));
      typed.flow!.steps = typed.flow!.steps.map((step) => (step.id === 'add' ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step));
      return typed;
    });
    const quickAdd = async () => (await h.buildView(planId)).heists.find((heist) => heist.key === 'quick-add')!;
    expect(await quickAdd()).toMatchObject({ handover: 'started', amend: true });
    h.ledger.setJobStatus(quick.id, 'in-review');
    h.ledger.setJobStatus(quick.id, 'merged');
    const merged = await quickAdd();
    expect(merged).toMatchObject({ handover: 'started', base: { id: quick.id, job: 'merged' } });
    const reply = await h.approve(planId, ['quick-add', 'barcode-scanning']);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(merged).not.toHaveProperty('amend');
    expect(h.ledger.listJobAmendments(quick.id)).toEqual([]);
    expect(h.ledger.listPlanBuildAmendments(planId)).toEqual([]);
    const follow = entriesByHeist(h).get('quick-add')!;
    expect(follow.id).not.toBe(quick.id);
    expect(follow.prerequisites).toContainEqual({ id: quick.id, milestone: 'merged' });
    expect((JSON.parse(follow.briefing) as { plan: Record<string, unknown> }).plan).toHaveProperty('followUp');
    expect(await quickAdd()).toMatchObject({ handover: 'handed-over', entry: { id: follow.id } });
  });

  it('says a raising heist whose follow-up failed gets its change queued, as the approval does, never sent to its held minion (#817)', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    const goal = (text: string, key?: string) => (doc: Record<string, unknown>): Record<string, unknown> => {
      const typed = doc as Doc;
      if (key !== undefined) typed.flow!.steps = typed.flow!.steps.map((step) => (step.id === 'add' ? { ...step, decidedBy: [...step.decidedBy, key] } : step));
      const build = doc['build'] as { heists: Record<string, unknown>[] };
      return { ...typed, build: { heists: build.heists.map((heist) => (heist['key'] === 'quick-add' ? { ...heist, goal: text } : heist)) } };
    };
    const entries = () => h.ledger.listPipelineEntries().filter((entry) => (JSON.parse(entry.briefing) as { heist: { id: string } }).heist.id === 'quick-add');
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    writeVersion(h, planId, goal('Adding is quick, with one hand.'));
    expect((await h.approve(planId, ['quick-add'])).status).toBe(200);
    const follow = entries().find((entry) => entry.id !== quick.id)!;
    // Its first minion raises a conflict; the change waiting on it is cancelled.
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough.' }, cardRevision: card.cardRevision });
    h.ledger.holdPlanConflictJob(quick.id);
    writeVersion(h, planId, goal('Adding is quick, by typing.', outcome.key));
    const reader = createBuildStatusReader({
      ledger: h.ledger, bus: h.bus, repoPath: (name) => managedRepoPathByName(join(h.root, 'workspace'), [REPO], name),
      workflow: () => h.intake.workflow(),
    });
    closes.push(() => reader.dispose());
    const read = async () => ({
      heist: (await h.buildView(planId)).heists.find((heist) => heist.key === 'quick-add')!,
      changed: reader.status(h.ledger.listPlansInPlanning().find((plan) => plan.id === planId)!)?.heists.find((heist) => heist.key === 'quick-add')?.changed,
    });
    const before = await read();
    expect(before.heist).toMatchObject({ handover: 'changed', amend: true });
    expect(before.changed).toContain('version 3 changes it: approving sends the change to its held minion now');
    setState(h, follow.id, 'cancelled');
    const failed = await read();
    expect(failed.heist).toMatchObject({ handover: 'failed', base: { id: quick.id } });
    expect(failed.heist).not.toHaveProperty('amend');
    expect(failed.changed).toContain('version 3 changes it: ticking it queues the change');
    expect(failed.changed).not.toContain('held minion');
    // What the approval does: a new follow-up on that work, and no amendment.
    const reply = await h.approve(planId, ['quick-add', 'barcode-scanning']);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(h.ledger.listJobAmendments(quick.id)).toEqual([]);
    const retry = entries().find((entry) => entry.id !== quick.id && entry.id !== follow.id)!;
    expect([retry.state, retry.prerequisites.some((item) => item.id === quick.id)]).toEqual(['waiting', true]);
  });

  it('amending a raising heist moves what waits on its own waiting change, which that cancels, and nothing when none waits (#817)', async () => {
    for (const waits of [false, true]) {
      const h = await handoffFixture({ status: true });
      const planId = h.agreedPlan();
      const version = (goal: string, decided?: string) => (doc: Record<string, unknown>): Record<string, unknown> => {
        const typed = doc as Doc;
        const build = doc['build'] as { heists: Record<string, unknown>[] };
        return {
          ...typed,
          ...(decided === undefined ? {} : { flow: { ...typed.flow!, steps: typed.flow!.steps.map((step) => (step.id === 'save' ? { ...step, decidedBy: [...step.decidedBy, decided] } : step)) } }),
          build: { heists: build.heists.map((heist) => (heist['key'] === 'shared-list' ? { ...heist, goal } : heist)) },
        };
      };
      const ok = async (selected: readonly string[]): Promise<readonly string[]> => {
        const reply = await h.approve(planId, selected, { blueprintFile: false });
        expect(reply.status, JSON.stringify(reply.body)).toBe(200);
        return (reply.body['approval'] as { moved: readonly string[] }).moved;
      };
      const read = async () => {
        const view = await h.buildView(planId) as unknown as BuildView;
        const status = view.status!;
        return {
          handover: view.heists.find((heist) => heist.key === 'shared-list')!.handover,
          unreadable: status.summary.unreadable, merged: status.summary.merged,
          states: Object.fromEntries(status.heists.map((heist) => [heist.key, heist.state])),
        };
      };
      await ok(ALL);
      const base = start(h, 'shared-list');
      if (waits) {
        writeVersion(h, planId, version('One list on a server.'));
        expect(await ok(['shared-list'])).toEqual(['quick-add', 'live-updates', 'offline-ticks']);
      }
      const before = entriesByHeist(h);
      expect(before.get('live-updates')!.prerequisites).toEqual([{ id: before.get('shared-list')!.id, milestone: 'merged' }]);
      expect(before.get('shared-list')!.id === base.id).toBe(!waits);

      const says = (h.ledger.getPlanView(planId).blueprint as unknown as { document: Doc }).document.requirements.find((requirement) => requirement.id === 'R1')!.text;
      const outcome = h.ledger.reportPlanConflict({ jobId: base.id, by: 'minion', body: { ...REPORT, part: 'requirement-R1', says } });
      const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
      h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough.' }, cardRevision: card.cardRevision });
      h.ledger.holdPlanConflictJob(base.id);
      writeVersion(h, planId, version('One list, by typing.', outcome.key));

      expect(await ok(['shared-list'])).toEqual(waits ? ['quick-add', 'live-updates', 'offline-ticks'] : []);
      expect(h.ledger.listJobAmendments(base.id)).toHaveLength(1);
      const after = entriesByHeist(h);
      for (const key of ['quick-add', 'live-updates', 'offline-ticks']) expect(after.get(key)!.id === before.get(key)!.id, key).toBe(!waits);
      // Whatever waits on Shared list waits on the amended job itself.
      for (const key of ['quick-add', 'live-updates']) expect(after.get(key)!.prerequisites, key).toContainEqual({ id: base.id, milestone: 'merged' });
      if (waits) expect(h.pipeline.entry(before.get('shared-list')!.id)?.state).toBe('cancelled');
      expect(await read()).toMatchObject({ handover: 'handed-over', unreadable: false, states: { 'live-updates': 'waiting', 'offline-ticks': 'waiting' } });

      // The amended job merges: its heist reads merged, and what waited can start.
      for (const status of ['working', 'in-review', 'merged'] as const) if (h.ledger.getJob(base.id)!.status !== status) h.ledger.setJobStatus(base.id, status);
      expect(await read()).toMatchObject({ handover: 'handed-over', unreadable: false, merged: 1, states: { 'shared-list': 'merged', 'live-updates': 'queued', 'offline-ticks': 'waiting' } });
    }
  });

  it('tries an amended heist again when its job ended, with the very ticks that amended it; a double press still does nothing twice (#817)', async () => {
    for (const end of ['binned', 'done'] as const) {
      const h = await handoffFixture({ status: true });
      const planId = h.agreedPlan();
      expect((await h.approve(planId, ['shared-list', 'live-updates'], { blueprintFile: false })).status, end).toBe(200);
      const base = start(h, 'shared-list');
      const says = (h.ledger.getPlanView(planId).blueprint as unknown as { document: Doc }).document.requirements.find((requirement) => requirement.id === 'R1')!.text;
      const outcome = h.ledger.reportPlanConflict({ jobId: base.id, by: 'minion', body: { ...REPORT, part: 'requirement-R1', says } });
      const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
      h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough.' }, cardRevision: card.cardRevision });
      h.ledger.holdPlanConflictJob(base.id);
      writeVersion(h, planId, (doc) => {
        const typed = doc as Doc;
        const build = doc['build'] as { heists: Record<string, unknown>[] };
        return {
          ...typed,
          flow: { ...typed.flow!, steps: typed.flow!.steps.map((step) => (step.id === 'save' ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step)) },
          build: { heists: build.heists.map((heist) => (heist['key'] === 'shared-list' ? { ...heist, goal: 'One list, by typing.' } : heist)) },
        };
      });
      // One press, always the same: it amends Shared list and queues Barcode scanning.
      const press = async (): Promise<unknown[]> => {
        const { status, body } = await h.approve(planId, ['shared-list', 'barcode-scanning'], { blueprintFile: false });
        expect(status, `${end}: ${JSON.stringify(body)}`).toBe(200);
        return [body['again'], (body['handedOver'] as { key: string }[]).map((item) => item.key).sort(), h.ledger.listPipelineEntries().length, h.ledger.listJobAmendments(base.id).length];
      };
      expect(await press(), end).toEqual([false, ['barcode-scanning', 'shared-list'], 3, 1]);
      const amended = entriesByHeist(h);
      expect(await press(), end).toEqual([true, ['barcode-scanning'], 3, 1]);

      h.db.handle.prepare('UPDATE jobs SET status = ? WHERE id = ?').run(end, base.id);
      expect((await h.buildView(planId)).heists.find((heist) => heist.key === 'shared-list'), end).toMatchObject({ handover: 'failed' });
      // Shared list goes again, Live updates moves onto it, Barcode scanning stays.
      expect(await press(), end).toEqual([false, ['live-updates', 'shared-list'], 5, 1]);
      const retried = entriesByHeist(h);
      expect(retried.get('shared-list')!.id, end).not.toBe(base.id);
      expect(retried.get('shared-list')!.prerequisites, end).toEqual([]);
      expect(retried.get('live-updates')!.prerequisites, end).toEqual([{ id: retried.get('shared-list')!.id, milestone: 'merged' }]);
      expect(retried.get('barcode-scanning')!.id, end).toBe(amended.get('barcode-scanning')!.id);
      expect(await press(), end).toEqual([true, ['live-updates', 'shared-list'], 5, 1]);
      // Barcode scanning, which the retry left standing, stops later: the same again.
      start(h, 'barcode-scanning');
      h.db.handle.prepare('UPDATE jobs SET status = ? WHERE id = ?').run(end, retried.get('barcode-scanning')!.id);
      expect(await press(), end).toEqual([false, ['barcode-scanning'], 6, 1]);
    }
  });

  it('a raising heist whose job merges during the press is read again, as anything that moved in the queue (#817)', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough for now.' }, cardRevision: card.cardRevision });
    writeVersion(h, planId, (doc) => {
      const typed = doc as Doc;
      typed.requirements = typed.requirements.map((requirement) => (requirement.id === 'R3' ? { ...requirement, text: 'Adding something takes a few typed letters.' } : requirement));
      typed.flow!.steps = typed.flow!.steps.map((step) => (step.id === 'add' ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step));
      return typed;
    });
    // Barcode scanning goes too, so intake reads the plan before the write.
    const preview = h.intake.previewPlan.bind(h.intake);
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (...args) => {
      const proposal = await preview(...args);
      h.ledger.setJobStatus(quick.id, 'in-review');
      h.ledger.setJobStatus(quick.id, 'merged');
      return proposal;
    });
    const entries = h.ledger.listPipelineEntries().length;
    expect(await h.approve(planId, ['quick-add', 'barcode-scanning'])).toMatchObject({
      status: 409, body: { error: 'build_stale', heists: ['quick-add'], detail: 'Quick add changed in the queue a moment ago: read the plan again, then approve.' },
    });
    expect([h.ledger.listPipelineEntries().length, h.ledger.listJobAmendments(quick.id)]).toEqual([entries, []]);
    expect((await h.approve(planId, ['quick-add', 'barcode-scanning'])).status).toBe(200);
    expect(entriesByHeist(h).get('quick-add')!.prerequisites).toContainEqual({ id: quick.id, milestone: 'merged' });
  });

  it('approves a change while the raising minion is still working: one amendment, no follow-up, and the turn end does not deadlock', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, {
      answer: { kind: 'change', text: 'Typing is enough.' }, cardRevision: card.cardRevision,
    });
    writeVersion(h, planId, (doc) => {
      const typed = doc as Doc;
      typed.requirements = typed.requirements.map((requirement) => requirement.id === 'R3'
        ? { ...requirement, text: 'Adding something takes a few typed letters.' } : requirement);
      typed.flow!.steps = typed.flow!.steps.map((step) => step.id === 'add'
        ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step);
      return typed;
    });
    const runs: { jobId: string; requestId: string; directive: string }[] = [];
    const resumer = createConflictResumer({ ledger: h.ledger, bus: h.bus, run: async (input) => { runs.push(input); } });
    closes.push(() => resumer.dispose());
    const view = await h.buildView(planId);
    expect(view.heists.find((heist) => heist.key === 'quick-add')).toMatchObject({ handover: 'started', amend: true });
    const reply = await h.approve(planId, ['quick-add', 'barcode-scanning']);
    expect(reply.status).toBe(200);
    await resumer.idle();
    expect(h.ledger.listJobAmendments(quick.id)).toHaveLength(1);
    expect(h.ledger.listPlanBuildAmendments(planId)).toHaveLength(1);
    expect(entriesByHeist(h).get('quick-add')?.id).toBe(quick.id);
    const live = h.ledger.listPipelineEntries().filter((entry) => entry.state !== 'cancelled'
      && (JSON.parse(entry.briefing) as { heist: { id: string } }).heist.id === 'quick-add');
    expect(live).toHaveLength(1);
    // The turn ends while the job never left working: no follow-up waits, no
    // stale hold keeps it blocked.
    expect(h.ledger.holdPlanConflictJob(quick.id)).toBeNull();
    await resumer.idle();
    expect(h.ledger.getJob(quick.id)?.status).toBe('working');
    expect(h.ledger.planConflictHeld(quick.id)).toBe(false);
    expect(runs).toEqual([]);
  });

  it('FOR YOU names no change of a raising heist while a newer draft dashes a step it builds: it waits on the owner (#787)', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough.' }, cardRevision: card.cardRevision });
    const decided = (doc: Record<string, unknown>, unsure?: string): Record<string, unknown> => {
      const typed = doc as Doc;
      typed.flow!.steps = typed.flow!.steps.map((step) => step.id === 'add'
        ? { ...step, decidedBy: [...step.decidedBy, outcome.key], ...(unsure === undefined ? {} : { unsure }) } : step);
      return typed;
    };
    writeVersion(h, planId, (doc) => decided(doc));
    expect(h.ledger.planConflictChange(planId)).toMatchObject({ revision: 2, heistKey: 'quick-add' });
    // Margo drafts again, asks a card, and dashes the step Quick add builds on it.
    writeVersion(h, planId, (doc) => ({ ...decided(doc), shape: 'drafting' }));
    h.ledger.askPlanQuestions(planId, [{ key: 'colours', kind: 'open', question: 'What colour is a scanned item?', context: 'One line is enough.' }]);
    writeVersion(h, planId, (doc) => ({ ...decided(doc, 'colours'), shape: 'drafting' }));
    expect(h.ledger.planConflictChange(planId)).toBeNull();
  });

  it('FOR YOU stops naming the version once its raising heist is handed over, even while another change waits', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    start(h, 'live-updates');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough.' }, cardRevision: card.cardRevision });
    h.ledger.holdPlanConflictJob(quick.id);
    writeVersion(h, planId, (doc) => {
      const typed = doc as Doc;
      typed.requirements = typed.requirements.map((requirement) => requirement.id === 'R3'
        ? { ...requirement, text: 'Adding something takes a few typed letters.' }
        : requirement.id === 'R2' ? { ...requirement, text: `${String(requirement['text'])} Changes arrive within a minute.` } : requirement);
      typed.flow!.steps = typed.flow!.steps.map((step) => step.id === 'add'
        ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step);
      return typed;
    });
    expect(h.ledger.planConflictChange(planId)).toMatchObject({ revision: 2, heistKey: 'quick-add' });
    const resumer = createConflictResumer({ ledger: h.ledger, bus: h.bus, run: async () => {} });
    closes.push(() => resumer.dispose());
    expect((await h.approve(planId, ['quick-add', 'barcode-scanning'])).status).toBe(200);
    await resumer.idle();
    expect(h.ledger.planConflictChange(planId)).toBeNull();
    const after = await h.buildView(planId);
    expect(after.heists.find((heist) => heist.key === 'quick-add')?.handover).toBe('handed-over');
    expect(after.heists.find((heist) => heist.key === 'live-updates')?.handover).toBe('started');
  });

  it('resumes an approved amendment at boot from plan.build-amended, with no live event', async () => {
    const h = await handoffFixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = start(h, 'quick-add');
    const outcome = h.ledger.reportPlanConflict({ jobId: quick.id, by: 'minion', body: REPORT });
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === outcome.key)!;
    h.ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'change', text: 'Typing is enough.' }, cardRevision: card.cardRevision });
    h.ledger.holdPlanConflictJob(quick.id);
    writeVersion(h, planId, (doc) => {
      const typed = doc as Doc;
      typed.requirements = typed.requirements.map((requirement) => requirement.id === 'R3'
        ? { ...requirement, text: 'Adding something takes a few typed letters.' } : requirement);
      typed.flow!.steps = typed.flow!.steps.map((step) => step.id === 'add'
        ? { ...step, decidedBy: [...step.decidedBy, outcome.key] } : step);
      return typed;
    });
    // No resumer is listening when the approval records the amendment.
    expect((await h.approve(planId, ['quick-add', 'barcode-scanning'])).status).toBe(200);
    expect(h.ledger.planConflictHeld(quick.id)).toBe(true);
    expect(h.ledger.listPlanBuildAmendments(planId)).toHaveLength(1);
    const runs: { jobId: string; requestId: string; directive: string }[] = [];
    const resumer = createConflictResumer({ ledger: h.ledger, bus: h.bus, run: async (input) => { runs.push(input); } });
    closes.push(() => resumer.dispose());
    await resumer.resumeHeld();
    expect(runs.map((run) => run.jobId)).toEqual([quick.id]);
    expect(runs[0]!.directive).toContain('The owner answered the conflict about R3');
    expect(h.ledger.getJob(quick.id)?.status).toBe('working');
  });
});

/** A scripted planner session: the test's script runs on each prompt. */
class StubSession {
  readonly prompts: string[] = [];
  private readonly listeners = new Set<RuntimeEventListener>();
  script: (session: StubSession) => PromptTurnVerdict = () => ({ ok: true, error: null });
  constructor(readonly id = 'margo-conflict') {}
  subscribe(listener: RuntimeEventListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  say(text: string): void {
    for (const listener of [...this.listeners]) listener({ type: 'text_delta', delta: text } as RuntimeEvent);
  }
  async promptWithVerdict(text: string, _options?: PromptOptions): Promise<PromptTurnVerdict> {
    this.prompts.push(text);
    return this.script(this);
  }
  async endBackgroundWait(): Promise<void> {}
}

type Doc = {
  requirements: Record<string, unknown>[];
  flow: { steps: (Record<string, unknown> & { decidedBy: string[] })[] } | null;
};

function pantryPalAgreedDocument(): Record<string, unknown> {
  return JSON.parse(JSON.stringify(PANTRY_AGREED.sent)) as Record<string, unknown>;
}

/** Margo writes the next version from the owner's conflict answer about
 * R3: R3 says typed letters, and the card's key is in the steps' decidedBy. */
function drawConflictAnswer(h: HandoffFixture, planId: string, key: string): void {
  const blueprint = h.ledger.getPlanView(planId).blueprint;
  if (blueprint?.format !== 2) throw new Error('drawConflictAnswer needs a format-2 Blueprint');
  const doc = JSON.parse(JSON.stringify(blueprint.document)) as Doc;
  doc.requirements = doc.requirements.map((requirement) => requirement['id'] === 'R3'
    ? { ...requirement, text: 'Adding something takes a few typed letters.' } : requirement);
  doc.flow!.steps = doc.flow!.steps.map((step) => (step['requirements'] as string[]).includes('R3')
    ? { ...step, decidedBy: [...step.decidedBy, key] } : step);
  h.ledger.recordPlanBlueprint(planId, { document: doc });
}


describe('plan conflicts: the real directive resume path', () => {
  it('resumes the held minion in its worktree with a leave directive, through the native directive machinery', async () => {
    const repo = makeFixtureRepo('pantry-resume');
    const dir = mkdtempSync(join(tmpdir(), 'gru-plans-conflict-resume-'));
    const db = new LedgerDb(dir);
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    closes.push(() => { db.close(); repo.cleanup(); rmSync(dir, { recursive: true, force: true }); });
    const planId = ledger.createPlan({ name: 'Pantry Pal' }, () => false).id;
    ledger.askPlanQuestions(planId, PANTRY_AGREED.cards.map((card) => ({ key: card.key, kind: 'open', question: `What about ${card.key}?`, context: 'One line is enough.' })));
    for (const card of PANTRY_AGREED.cards) ledger.answerPlanQuestion(planId, card.key, { answer: { kind: 'your-call' }, cardRevision: 1 });
    ledger.recordPlanBlueprint(planId, { document: JSON.parse(JSON.stringify(PANTRY_AGREED.sent)) as Record<string, unknown> });
    const source = ledger.planBuildSource(planId, 1);
    const capture = planBuildCapture(source);
    const plan = planBuildIntakePlan(source, capture);
    const heist = plan.heists.find((candidate) => candidate.id === 'quick-add')!;
    const briefing = renderPlanHeistBriefing({
      proposal: { snapshots: capture.snapshots, workflow: { id: 'w'.repeat(64), sha256: '0'.repeat(64) } as never }, heist, sourcePolicy: INTAKE_SOURCE_POLICY,
      approval: { intakeId: planId, requestId: 'v1-0', revisionId: '0'.repeat(64), selected: ['quick-add'] },
    });
    const jobId = 'job-quick-add';
    ledger.addJob({ id: jobId, repo: 'pantry', title: heist.title, briefing });
    ledger.setJobStatus(jobId, 'working');
    const worktrees = new InMemoryWorktreePort(join(dir, 'lanes'), ledger);
    const lane = await worktrees.createJobWorktree({ repoPath: repo.path, jobId });
    const prompts: string[] = [];
    const raw: AgentHandle = {
      id: 'resume-minion', role: 'minion', sessionFile: null,
      capabilities: { streaming: true, steer: 'native', resume: 'file', images: false, thinking: false, thinkingLevelControl: false, followUp: false },
      async prompt(text) { prompts.push(text); },
      async steer() {}, async followUp() {}, subscribe: () => () => {},
      health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }),
      async dispose() {},
    };
    const handle = withNativeDirectiveFixture(raw, join(dir, 'session', 'minion.jsonl'),
      (state) => { if (ledger.getAgent(raw.id) !== null) ledger.setAgentState(raw.id, state); },
      () => lane.sha, lane.path);
    ledger.registerAgent({ id: handle.id, role: 'minion', jobId, sessionFile: handle.sessionFile });
    ledger.setAgentState(handle.id, 'idle');
    const registry = {
      getHandle: () => handle,
      spawn: async () => handle,
      disposeHandle: async (target: AgentHandle) => { await target.dispose(); },
    };
    const resumer = createConflictResumer({
      ledger, bus,
      run: async ({ requestId }) => {
        await executeAcceptedDirective({
          ledger, registry, worktrees, notifications: { postIncident: () => ({}) },
          signal: new AbortController().signal, pendingProducerBlockers: () => [],
          retrySettlement: async () => 'none',
        }, requestId);
      },
    });
    closes.push(() => resumer.dispose());
    const outcome = ledger.reportPlanConflict({ jobId, by: 'minion', body: REPORT });
    ledger.holdPlanConflictJob(jobId);
    ledger.answerPlanQuestion(planId, outcome.key, { answer: { kind: 'option', optionId: CONFLICT_LEAVE_OPTION }, cardRevision: 1, note: 'Keep it as written.' });
    await resumer.idle();
    expect(prompts).toHaveLength(1);
    expect(worktrees.listWorktrees({ jobId }).find((item) => item.kind === 'job')?.status).toBe('active');
    expect(prompts[0]).toContain('The owner keeps the plan as it is: build R3 as the plan says.');
    expect(prompts[0]).toContain('Keep it as written.');
    const directive = ledger.listPendingDirectives({ jobId })[0]!;
    expect(['admitted', 'settled']).toContain(directive.state);
    expect(ledger.getJob(jobId)?.status).toBe('working');
    expect(ledger.listObligations({ jobId }).filter((debt) => debt.category.kind === 'known' && debt.category.category === 'plan-conflict' && ['open', 'waiting'].includes(debt.state))).toEqual([]);
  });
});
