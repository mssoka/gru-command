import { afterEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PipelineService } from '../src/dispatch/pipeline.js';
import { EventBus } from '../src/events/bus.js';
import { IntakeApprovalService } from '../src/intake/approval.js';
import { IntakeService } from '../src/intake/service.js';
import type { Heist } from '../src/intake/types.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { BLUEPRINT_SECTION_MAX_CHARS } from '../src/plans/blueprint-doc.js';
import {
  BLUEPRINT_FILE_HEIST,
  FOLLOW_UP_POLICY,
  planBuildCapture,
  planBuildIntakePlan,
  planChanges,
  planEntryIdentity,
  planHeistBriefing,
  planIntakeId,
  planTakeOutHeist,
  planVersionIdentities,
  TAKE_OUT_POLICY,
  type PlanBuildSource,
  type PlanChange,
} from '../src/plans/build-slice.js';
import { createManagedRepoIntakeResolver } from '../src/repos/managed-names.js';
import { pantryPalAgreedDocument } from '../web/mock/plan-examples.js';

/**
 * A change to a heist after building started (#693 phase 3, step 6,
 * docs/PLAN-ROOM.md): the work being built, or merged, stays as it was
 * approved, and the change is a follow-up. It waits for that work to be
 * merged, and its briefing says what differs, so its minion changes what is
 * there instead of building the heist again.
 */

const REPO = 'pantry';
const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

type Doc = Record<string, unknown> & { build: { heists: Record<string, unknown>[] }; requirements: Record<string, unknown>[] };

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gc-follow-up-')));
  const workspace = join(root, 'workspace');
  const repoPath = join(workspace, REPO);
  mkdirSync(repoPath, { recursive: true });
  const git = (...args: string[]): void => { execFileSync('git', ['-c', 'user.name=GC test', '-c', 'user.email=gc-test@example.invalid', ...args], { cwd: repoPath }); };
  git('init', '-q');
  writeFileSync(join(repoPath, 'README.md'), 'Pantry Pal\n');
  git('add', '.');
  git('commit', '-q', '-m', 'start');
  const dataDir = join(root, 'data');
  const db = new LedgerDb(dataDir);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus() });
  const dispatch = vi.fn(async () => ({ settled: Promise.resolve() }));
  // No free minion: an entry free to start reads `ready`, one that waits `waiting`.
  const pipeline = new PipelineService({ ledger, dispatch: { dispatch }, capacity: () => ({ capacity: 1, occupied: 1, available: 0, queued: 0 }) });
  const intake = new IntakeService({
    dataDir, workspaceRoot: workspace, uploadsDir: join(dataDir, 'uploads'),
    managedRepos: createManagedRepoIntakeResolver(workspace, [REPO]),
    plans: (planId, revision) => planBuildCapture(ledger.planBuildSource(planId, revision)),
  });
  const approval = new IntakeApprovalService({ intake, ledger, pipeline });
  cleanups.push(() => { pipeline.dispose(); db.close(); rmSync(root, { recursive: true, force: true }); });

  /** Pantry Pal, agreed as version 1, both cards answered by the owner. */
  const plan = (): string => {
    const created = ledger.createPlan({ name: 'Pantry Pal', repo: REPO }, (name) => name === REPO);
    ledger.askPlanQuestions(created.id, [
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
    ]);
    ledger.answerPlanQuestion(created.id, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
    ledger.answerPlanQuestion(created.id, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
    ledger.recordPlanBlueprint(created.id, { document: pantryPalAgreedDocument() });
    return created.id;
  };
  /** The next version, changed by `edit` from the newest. */
  const write = (planId: string, edit: (doc: Doc) => void): number => {
    const blueprint = ledger.getPlanBlueprint(planId, ledger.getPlanView(planId).plan.blueprintRevision);
    if (blueprint.format !== 2) throw new Error('expected a document revision');
    const doc = JSON.parse(JSON.stringify(blueprint.document)) as Doc;
    edit(doc);
    return ledger.recordPlanBlueprint(planId, { document: doc }).revision;
  };
  let requests = 0;
  let lastApproval: string | null = null;
  const handOvers: { key: string; title: string; entryId: string; identity: string; prerequisites: readonly string[]; approvalId: string }[] = [];
  /** An approval of `revision` through intake, as the Plan room makes it. */
  const approve = async (planId: string, revision: number, selected: readonly string[], builtOn: ReadonlyMap<string, string> = new Map(), extra: readonly Heist[] = []) => {
    requests += 1;
    const approvalId = `v${revision}-${String(requests).padStart(16, '0')}`;
    const requestId = approvalId;
    const intakeId = planIntakeId(planId, approvalId);
    const source = ledger.planBuildSource(planId, revision);
    const plan = planBuildIntakePlan(source, planBuildCapture(source));
    const proposal = await intake.previewPlan({ repoPath, intakeId, requestId, source: { kind: 'plan', planId, revision }, plan: { ...plan, heists: [...plan.heists, ...extra] } });
    const records = approval.preparePlan({ repoPath, intakeId, requestId, revisionId: proposal.revisionId, expectedToken: null, selected }, new Map(), builtOn);
    approval.commitPlan(records);
    const { approved } = records;
    for (const [index, entry] of approved.entries.entries()) {
      handOvers.push({ key: approved.selected[index]!, title: entry.title, entryId: entry.id, identity: planEntryIdentity(entry.briefing), prerequisites: entry.prerequisites.map((prerequisite) => prerequisite.id), approvalId });
    }
    ledger.recordPlanBuildApproval({
      approvalId, planId, revision, sha256: '0'.repeat(64), selected: approved.selected, moved: [], cancelled: [],
      blueprintFile: false, repo: REPO, after: lastApproval, handOvers: [...handOvers],
    });
    lastApproval = approvalId;
    return records;
  };
  /** The pipeline entries of a heist, oldest first. */
  const entries = (key: string) => ledger.listPipelineEntries().filter((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === key);
  /** Its minion has started. */
  const start = (entryId: string, title: string): void => {
    db.handle.prepare("UPDATE pipeline_entries SET state = 'admitting' WHERE id = ?").run(entryId);
    ledger.addJob({ id: entryId, repo: REPO, title, briefing: entries(title === BLUEPRINT_FILE_HEIST ? BLUEPRINT_FILE_HEIST : keyOf(title))[0]!.briefing });
    db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(entryId);
  };
  return { ledger, pipeline, approval, db, repoPath, plan, write, approve, entries, start };
}

function keyOf(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/gu, '-');
}

function briefingOf(briefing: string): { readonly heist: Heist; readonly plan: Record<string, unknown> & { readonly followUp?: { readonly policy: string; readonly builtAs: number; readonly changes: readonly PlanChange[] } } } {
  return JSON.parse(briefing) as never;
}

/** A heist's briefing in a version, as intake freezes it, pure. */
function render(source: PlanBuildSource, key: string, builtBefore?: string): string {
  const capture = planBuildCapture(source);
  const heist = planBuildIntakePlan(source, capture).heists.find((item) => item.id === key)!;
  return planHeistBriefing({ proposal: { snapshots: capture.snapshots, workflow: { id: 'w', sha256: 'f'.repeat(64) } as never }, heist, sourcePolicy: 'policy', approval: {}, ...(builtBefore === undefined ? {} : { builtBefore }) });
}

function thrown(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  throw new Error('expected a refusal, and none came');
}

describe('a change to a heist that has started', () => {
  it('waits for the work it changes to be merged, and is free to start once it is', async () => {
    const h = fixture();
    const planId = h.plan();
    await h.approve(planId, 1, ['shared-list']);
    const first = h.entries('shared-list')[0]!;
    h.start(first.id, 'Shared list');
    const v2 = h.write(planId, (doc) => { doc.build.heists[0]!['goal'] = 'One list for the household, on a server.'; });
    await h.approve(planId, v2, ['shared-list'], new Map([['shared-list', first.id]]));
    const change = h.entries('shared-list')[1]!;
    expect([change.prerequisites, change.state]).toEqual([[{ id: first.id, milestone: 'merged' }], 'waiting']);
    // Its first version is merged: the change is free to start.
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(first.id);
    h.pipeline.schedule();
    await h.pipeline.whenIdle();
    expect(h.pipeline.entry(change.id)?.state).toBe('ready');
  });

  it('tells its minion what differs from what was built, to check that work is there first, and to change it rather than build it again', async () => {
    const h = fixture();
    const planId = h.plan();
    await h.approve(planId, 1, ['shared-list']);
    const first = h.entries('shared-list')[0]!;
    h.start(first.id, 'Shared list');
    const v2 = h.write(planId, (doc) => { doc.build.heists[0]!['goal'] = 'One list for the household, on a server.'; });
    await h.approve(planId, v2, ['shared-list'], new Map([['shared-list', first.id]]));
    const briefing = briefingOf(h.entries('shared-list')[1]!.briefing);
    expect(briefing.plan.followUp).toEqual({
      policy: FOLLOW_UP_POLICY, builtAs: 1,
      changes: [{ what: 'What it builds now says', now: 'One list for the household, on a server.', before: 'One list on a small server that both phones open. Each of you signs in once with an emailed link; there is no password.' }],
    });
    // Checked first; built whole, and said so, when the earlier work is gone.
    expect(FOLLOW_UP_POLICY).toContain('First check that the earlier work is there.');
    expect(FOLLOW_UP_POLICY).toContain('If the earlier work is not there (it was undone, or it never reached the default branch), build this heist as this version of the plan says, and say so in your report.');
    // The same heist and slice as the version gives it: handed over as it reads now.
    expect(planEntryIdentity(h.entries('shared-list')[1]!.briefing)).toBe(planVersionIdentities(h.ledger.planBuildSource(planId, v2)).get('shared-list'));
  });

  it('keeps the Blueprint\'s copy waiting on the copy being written, with no list: it writes the file whole', async () => {
    const h = fixture();
    const planId = h.plan();
    await h.approve(planId, 1, [BLUEPRINT_FILE_HEIST]);
    const first = h.entries(BLUEPRINT_FILE_HEIST)[0]!;
    h.start(first.id, BLUEPRINT_FILE_HEIST);
    const v2 = h.write(planId, (doc) => { (doc['sections'] as Record<string, unknown>)['how'] = 'A web app on the home screen.'; });
    await h.approve(planId, v2, [BLUEPRINT_FILE_HEIST], new Map([[BLUEPRINT_FILE_HEIST, first.id]]));
    const copy = h.entries(BLUEPRINT_FILE_HEIST)[1]!;
    expect([copy.prerequisites, briefingOf(copy.briefing).plan.followUp]).toEqual([[{ id: first.id, milestone: 'merged' }], undefined]);
  });

  it('refuses by name to change work that is not there to change, and only the Plan room\'s approval names any', async () => {
    const h = fixture();
    const planId = h.plan();
    await h.approve(planId, 1, ['barcode-scanning', 'shared-list']);
    const [shared] = h.entries('shared-list');
    const [barcode] = h.entries('barcode-scanning');
    const v2 = h.write(planId, (doc) => { doc.build.heists[0]!['goal'] = 'One list for the household, on a server.'; });
    // Not started: the new version replaces it instead.
    await expect(h.approve(planId, v2, ['shared-list'], new Map([['shared-list', shared!.id]]))).rejects.toMatchObject({
      code: 'intake_follow_up_base', status: 409,
      message: `Heist shared-list would change the work of entry ${shared!.id}, which has not started: hand the heist over as it reads now instead`,
    });
    // Another heist's work.
    h.start(barcode!.id, 'Barcode scanning');
    await expect(h.approve(planId, v2, ['shared-list'], new Map([['shared-list', barcode!.id]]))).rejects.toMatchObject({
      code: 'intake_follow_up_base', message: `Heist shared-list would change the work of entry ${barcode!.id}, which no earlier approval of this intake handed over for that heist`,
    });
    // Failed: it would hold its follow-up for good.
    h.start(shared!.id, 'Shared list');
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'failed' WHERE id = ?").run(shared!.id);
    await expect(h.approve(planId, v2, ['shared-list'], new Map([['shared-list', shared!.id]]))).rejects.toMatchObject({
      code: 'intake_follow_up_base', message: `Heist shared-list would change the work of entry ${shared!.id}, which failed, was cancelled or never reached the pipeline: hand the heist over as it reads now instead`,
    });
    // Only a selected heist may name work it changes.
    const decision = { repoPath: h.repoPath, intakeId: planIntakeId(planId, 'v2-0000000000000009'), requestId: 'v2-0000000000000009', revisionId: 'a'.repeat(64), expectedToken: null, selected: ['shared-list'] };
    expect(thrown(() => h.approval.preparePlan(decision, new Map(), new Map([['quick-add', shared!.id]])))).toMatchObject({ code: 'intake_invalid_request', message: 'heist quick-add changes work built before only when it is selected' });
    expect(h.entries('shared-list')).toHaveLength(1);
  });
});

describe('taking out a heist the plan no longer has', () => {
  it('waits for that work to be merged, names it as it was built, and keeps what other heists build on', async () => {
    const h = fixture();
    const planId = h.plan();
    await h.approve(planId, 1, ['live-updates', 'offline-ticks', 'shared-list']);
    const offline = h.entries('offline-ticks')[0]!;
    h.start(offline.id, 'Offline ticks');
    // Version 2 has no Offline ticks: Live updates builds R4 too.
    const v2 = h.write(planId, (doc) => {
      doc.build.heists = doc.build.heists.filter((heist) => heist['key'] !== 'offline-ticks');
      doc.build.heists.find((heist) => heist['key'] === 'live-updates')!['covers'] = ['R2', 'R4'];
    });
    const takeOut = planTakeOutHeist('offline-ticks', 'Offline ticks');
    // Without the work it takes out, there is nothing to name.
    await expect(h.approve(planId, v2, [takeOut.id], new Map(), [takeOut])).rejects.toMatchObject({
      code: 'intake_follow_up_base', message: 'The heist that takes out offline-ticks needs the work it takes out: name the entry that built it',
    });
    await h.approve(planId, v2, [takeOut.id], new Map([[takeOut.id, offline.id]]), [takeOut]);
    const entry = h.entries(takeOut.id)[0]!;
    expect([entry.title, entry.prerequisites, entry.state]).toEqual(['Take out Offline ticks', [{ id: offline.id, milestone: 'merged' }], 'waiting']);
    const built = briefingOf(offline.briefing);
    expect(briefingOf(entry.briefing).plan['takeOut']).toEqual({
      policy: TAKE_OUT_POLICY, builtAs: 1,
      built: { title: 'Offline ticks', goal: built.heist.goal.text, requirements: [{ id: 'R4', text: 'Ticking off works with no signal and catches up later.' }], steps: built.plan['steps'] },
      keep: [{ title: 'Live updates', requirements: ['R4'] }],
    });
    // Checked first; nothing changes when that work is not there.
    expect(TAKE_OUT_POLICY).toContain('First check that it is there; if it is not (it was undone, or it never reached the default branch), change nothing and say so in your report.');
  });
});

describe('what changed, heist by heist', () => {
  it('says each difference in the plan\'s own words, whole, part by part, and nothing when nothing differs', () => {
    const h = fixture();
    const planId = h.plan();
    const long = `Both people see the same list on their own phone, ${'and it stays the same list wherever they are, '.repeat(9)}at once.`;
    const v2 = h.write(planId, (doc) => {
      const shared = doc.build.heists[0]!;
      shared['title'] = 'One shared list';
      shared['verify'] = 'Both phones show one list.';
      shared['covers'] = ['R1', 'R5'];
      doc.requirements[0]!['text'] = long;
      doc.requirements.push({ id: 'R5', text: 'The list keeps its order.', dropped: false });
      const steps = (doc['flow'] as { steps: Record<string, unknown>[] }).steps;
      steps.find((step) => step['id'] === 'save')!['sub'] = 'in the order you added it';
      (doc['sections'] as Record<string, unknown>)['how'] = 'A web app on the home screen.';
      (doc['assumptions'] as Record<string, unknown>[]).push({ key: 'one-list', says: 'A household keeps one list.', on: 'R1', quote: 'same list' });
    });
    const before = render(h.ledger.planBuildSource(planId, 1), 'shared-list');
    const after = render(h.ledger.planBuildSource(planId, v2), 'shared-list');
    expect(planChanges(before, after)).toEqual([
      { what: 'Its name now says', now: 'One shared list', before: 'Shared list' },
      { what: 'How to check it now says', now: 'Both phones show one list.', before: expect.any(String) },
      { what: 'R1 now says', now: long, before: 'Both people see the same list on their own phone.' },
      { what: 'It now also builds R5', now: 'The list keeps its order.', before: null },
      { what: 'How it is built now says', now: 'A web app on the home screen.', before: 'A web app you add to the home screen, with one shared list on a small server.' },
      { what: 'The step “It goes on the shared list” now says', now: expect.stringContaining('It goes on the shared list (in the order you added it)'), before: expect.not.stringContaining('in the order you added it') },
      { what: 'A new assumption', now: 'A household keeps one list.', before: null },
    ]);
    expect(planChanges(before, before)).toEqual([]);
  });

  it('says what it no longer builds, what it now waits on and why, and which part of its work another heist builds', () => {
    const h = fixture();
    const planId = h.plan();
    // Quick add builds R1 instead of R3, and waits on Live updates instead
    // of Barcode scanning.
    const v2 = h.write(planId, (doc) => {
      const quick = doc.build.heists.find((heist) => heist['key'] === 'quick-add')!;
      quick['covers'] = ['R1'];
      quick['after'] = ['shared-list', 'live-updates'];
      quick['because'] = 'it adds to the shared list';
    });
    expect(planChanges(render(h.ledger.planBuildSource(planId, 1), 'quick-add'), render(h.ledger.planBuildSource(planId, v2), 'quick-add'))).toEqual([
      { what: 'It now also builds R1', now: 'Both people see the same list on their own phone.', before: null },
      { what: 'It no longer builds R3', now: null, before: 'Adding something takes one scan or a few typed letters.' },
      { what: 'A new step: “It goes on the shared list”', now: 'Pantry Pal: It goes on the shared list (one list for both). Pantry Pal puts oat milk on the one list you both share.', before: null },
      { what: 'The step “You add oat milk” is no longer part of it', now: null, before: 'You: You add oat milk (scan it or type it). You open Pantry Pal from your home screen and add oat milk. You signed in once with an emailed link, so there is no password.' },
      { what: 'A new answer it builds on: “Where should the list live?”', now: 'On a small server we rent', before: null },
      { what: 'It now waits on “Live updates”', now: null, before: null },
      { what: 'It no longer waits on “Barcode scanning”', now: null, before: null },
      { what: 'Why it waits now says', now: 'it adds to the shared list', before: 'it puts what you scan on the shared list' },
      { what: 'It now shares part of its work with “Shared list”', now: 'R1, “It goes on the shared list”', before: null },
      { what: 'It no longer shares work with “Barcode scanning”', now: null, before: 'R3, “You add oat milk”' },
    ]);
  });

  it('says a step whose requirements changed, and a difference in the section or answer pictures, even when the words stay', () => {
    const h = fixture();
    const planId = h.plan();
    // A step's words stay the same while the requirements it builds change.
    const v2 = h.write(planId, (doc) => {
      const steps = (doc['flow'] as { steps: Record<string, unknown>[] }).steps;
      steps.find((step) => step['id'] === 'save')!['requirements'] = ['R1', 'R3'];
    });
    const before = render(h.ledger.planBuildSource(planId, 1), 'shared-list');
    const after = render(h.ledger.planBuildSource(planId, v2), 'shared-list');
    expect(planEntryIdentity(before)).not.toBe(planEntryIdentity(after));
    expect(planChanges(before, after)).toEqual([
      { what: 'The step “It goes on the shared list” now builds', now: 'R1, R3', before: 'R1' },
      { what: 'It now shares part of its work with “Barcode scanning”', now: '“It goes on the shared list”', before: null },
      { what: 'It now shares part of its work with “Quick add”', now: '“It goes on the shared list”', before: null },
    ]);
    // A section's pictures are part of the slice too: added, then redrawn.
    h.ledger.beginPlannerTurn(planId);
    const writePicture = (at: number) => ({ file: `p-00000000-0000-4000-8000-${String(at).padStart(12, '0')}.png`, sha256: String(at).repeat(64) });
    const picture = (description: string) => ({ kind: 'picture' as const, mediaType: 'image/png' as const, title: 'The list', description, reads: [], width: null, height: null, bytes: 10 });
    h.ledger.addPlanPicture(planId, 'front', picture('A list on a phone.'), () => writePicture(1));
    const v3 = h.write(planId, (doc) => { doc['pictures'] = { what: ['front'] }; });
    const withPicture = render(h.ledger.planBuildSource(planId, v3), 'shared-list');
    expect(planEntryIdentity(after)).not.toBe(planEntryIdentity(withPicture));
    expect(planChanges(after, withPicture)).toEqual([
      { what: 'The pictures on the Blueprint now say', now: 'what: The list (version 1): A list on a phone.', before: null },
    ]);
    h.ledger.addPlanPicture(planId, 'front', picture('A list on a phone, with pictures.'), () => writePicture(2));
    const v4 = h.write(planId, (doc) => { doc['pictures'] = { what: ['front'] }; });
    const redrawn = render(h.ledger.planBuildSource(planId, v4), 'shared-list');
    expect(planChanges(withPicture, redrawn)).toEqual([
      { what: 'The pictures on the Blueprint now say', now: 'what: The list (version 2): A list on a phone, with pictures.', before: 'what: The list (version 1): A list on a phone.' },
    ]);
    // An answer's pictures, compared as words.
    const briefing = (pictures: readonly { readonly key: string; readonly version: number; readonly title: string; readonly description: string }[]): string => JSON.stringify({
      heist: { id: 'shared-list', title: 'Shared list', goal: { text: 'g' }, acceptance: [{ text: 'v' }] },
      plan: {
        name: 'Pantry Pal', version: 1, requirements: [], architecture: null, steps: [],
        decisions: [{ question: 'How should the list look?', answer: 'A list', note: null, pictures }],
        sharedWith: [], waitsFor: [], blueprintFile: '.gru-command/plans/pantry.md',
      },
    });
    expect(planChanges(
      briefing([{ key: 'front', version: 1, title: 'The list', description: 'A list on a phone.' }]),
      briefing([{ key: 'front', version: 1, title: 'The list', description: 'A list on a phone, with pictures.' }]),
    )).toEqual([
      { what: 'The pictures on the answer to “How should the list look?” now say', now: 'The list (version 1): A list on a phone, with pictures.', before: 'The list (version 1): A list on a phone.' },
    ]);
  });

  it('says an answer changed in its words, and only that the owner\'s note changed, never the note', () => {
    const h = fixture();
    const planId = h.plan();
    const before = render(h.ledger.planBuildSource(planId, 1), 'shared-list');
    h.ledger.answerPlanQuestion(planId, 'data-storage', { answer: { kind: 'text', text: 'On the phones, synced through a server' }, note: 'Keep it cheap, my sister pays for the server.', cardRevision: 1 });
    const v2 = h.write(planId, () => {});
    const changes = planChanges(before, render(h.ledger.planBuildSource(planId, v2), 'shared-list'));
    expect(changes).toEqual([
      { what: 'The answer to “Where should the list live?” now says', now: 'On the phones, synced through a server', before: 'On a small server we rent' },
      { what: 'The owner\'s note on the answer to “Where should the list live?” changed: read it in this plan', now: null, before: null },
    ]);
    expect(JSON.stringify(changes)).not.toContain('sister');
  });

  it('says what the owner can do when what changed makes a heist too large for one minion', () => {
    const h = fixture();
    const planId = h.plan();
    // How it is built, at its limit in wide characters, then all of it
    // reworded: the slice, the words now and the words before.
    const wide = (char: string): string => char.repeat(BLUEPRINT_SECTION_MAX_CHARS);
    const v2 = h.write(planId, (doc) => { (doc['sections'] as Record<string, unknown>)['how'] = wide('中'); });
    const v3 = h.write(planId, (doc) => { (doc['sections'] as Record<string, unknown>)['how'] = wide('国'); });
    const built = render(h.ledger.planBuildSource(planId, v2), 'shared-list');
    expect(() => render(h.ledger.planBuildSource(planId, v3), 'shared-list')).not.toThrow();
    expect(thrown(() => render(h.ledger.planBuildSource(planId, v3), 'shared-list', built))).toMatchObject({
      code: 'intake_plan_briefing_bounds', status: 413,
      message: expect.stringMatching(/^"Shared list" with what changed since it was built is too much for one minion: its briefing needs \d+ KiB, and one heist's briefing holds at most 160 KiB\. Leave its change unticked, so it stays as it was built, or ask Margo to split it into smaller heists, or to shorten what it builds on\.$/u),
    });
  });
});
