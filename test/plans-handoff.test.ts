import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { freezeReviewInputs, FROZEN_SPEC_MAX_BYTES } from '../src/dispatch/perkins-review/artifacts.js';
import { freezeDecision } from '../src/intake/approval.js';
import { validatePlan } from '../src/intake/planner.js';
import { IntakeSlicingService } from '../src/intake/slicing.js';
import { IntakeError } from '../src/intake/types.js';
import type { Heist } from '../src/intake/types.js';
import { createJobTokenAuthority } from '../src/job-token.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { blueprintMarkdown, BLUEPRINT_SECTION_MAX_CHARS, parseBlueprintDocument, type BlueprintDocument } from '../src/plans/blueprint-doc.js';
import { dashedHeistSteps, markdownLiteral } from '../src/plans/build-plan.js';
import { approvalLimits, buildPlanSha256 } from '../src/plans/build-handoff.js';
import { approvalEffect, buildFactsOf, canApprove, firstTicks, heldHeists } from '../src/plans/build-rules.js';
import type { BuildView } from '../src/plans/build-status-types.js';
import { createBuildStatusReader } from '../src/plans/build-status-reader.js';
import {
  BLUEPRINT_FILE_HEIST,
  BLUEPRINT_FILE_TITLE,
  blueprintFilePath,
  OWNER_NOTE_WITHHELD,
  PLAN_BRIEFING_MAX_BYTES,
  PLAN_POLICY,
  planBuildCapture,
  planIntakeId,
  planBuildIntakePlan,
  planHeistBriefing,
  planVersionIdentities,
  takeOutHeistId,
  type PlanBuildSource,
  withoutOwnerNotes,
} from '../src/plans/build-slice.js';
import { resolvedIntakePlan } from './helpers/intake-plan.js';
import {
  ALL,
  cleanups,
  entriesByHeist,
  git,
  handoffFixture as fixture,
  heistsWith,
  liveEntries,
  REPO,
  setState,
  writeVersion,
  type HandoffFixture as Fixture,
} from './helpers/plans-handoff-fixture.js';
import { largestBuildDocument, PANTRY_BUILD, pantryPalAgreedDocument, pantryPalDocument } from '../web/mock/plan-examples.js';

/**
 * The hand-off from the plan to the build (#693 phase 3, docs/PLAN-ROOM.md,
 * "From the plan to the build"): the owner approves heists of an agreed
 * build plan over HTTP, and the real intake and pipeline take them, each
 * heist with only its slice of the plan, each waiting for the heists it
 * needs to be merged. The fixture is ./helpers/plans-handoff-fixture.ts.
 */

function briefingOf(h: Fixture, key: string): Record<string, unknown> & { plan: Record<string, unknown>; heist: Heist; provenance: { snapshots: Record<string, unknown>[] } } {
  return JSON.parse(entriesByHeist(h).get(key)!.briefing) as never;
}
function thrown(run: () => unknown): unknown {
  try { run(); } catch (error) { return error; }
  throw new Error('expected a refusal, and none came');
}
/** Everything an approval writes, counted or listed. */
function written(h: Fixture, planId: string): unknown {
  return {
    entries: h.ledger.listPipelineEntries().map((entry) => [entry.id, entry.state]),
    intake: (h.db.handle.prepare('SELECT COUNT(*) AS count FROM intake_reviews').get() as { count: number }).count,
    events: (h.db.handle.prepare('SELECT MAX(seq) AS seq FROM events').get() as { seq: number }).seq,
    notices: h.ledger.listPlanMessages(planId).filter((message) => message.author === 'notice').length,
    feed: h.feed.length,
  };
}
/** A card asked after Pantry Pal was agreed, and the step it leaves dashed:
 * "Their phone keeps the tick" (R4, built by Offline ticks) waits on it, so
 * the version is a draft again (#787). */
const COLOURS = { key: 'colours', kind: 'open', question: 'What colour is a ticked item?', context: 'One line is enough.' };
function dashedOn(doc: Record<string, unknown>): Record<string, unknown> {
  const flow = doc['flow'] as { readonly lanes: unknown; readonly steps: readonly Record<string, unknown>[] };
  return { ...doc, shape: 'drafting', flow: { ...flow, steps: flow.steps.map((step) => (step['id'] === 'hold' ? { ...step, unsure: COLOURS.key } : step)) } };
}
/** Margo takes an agreed Pantry Pal back to drafting, asks COLOURS, then
 * dashes the step on it: three versions, the last a draft. */
function askAfterAgreed(h: Fixture, planId: string): void {
  writeVersion(h, planId, (doc) => ({ ...doc, shape: 'drafting' }));
  h.ledger.askPlanQuestions(planId, [COLOURS]);
}
/** `doc` with step `id` dashed on card `card`, its shape as it was. */
function dashStep(doc: Record<string, unknown>, id: string, card: string): Record<string, unknown> {
  const flow = doc['flow'] as { readonly lanes: unknown; readonly steps: readonly Record<string, unknown>[] };
  return { ...doc, flow: { ...flow, steps: flow.steps.map((step) => (step['id'] === id ? { ...step, unsure: card } : step)) } };
}
/** Margo's decision board on Pantry Pal, waiting while the plan stays agreed. */
const BOARD = {
  key: 'board-layout', kind: 'options', question: 'How should the pantry look?', context: 'The shared list is where you check what you have.',
  recommendation: 'A list reads quickest in the shop.', recommendedOption: 'list',
  options: ['list', 'grid'].map((id) => ({ id, label: id === 'list' ? 'A list' : 'A grid', consequence: `Choosing ${id} means this.`, tradeoffs: 'You give this up.' })),
};
const DASHED_WORDS = 'the step "Their phone keeps the tick" still waits on the owner\'s answer, so no heist that builds it can be handed over';
function planEvents(h: Fixture): number {
  return h.ledger.listEvents({ limit: 1000 }).filter((event) => event.kind === 'plan.build-approved').length;
}
/** The queue as `approvals` earlier approvals leave it: three heists each,
 * two admitted and finished with recorded jobs (admitted history), one
 * replaced and cancelled since. */
function history(h: Fixture, approvals: number): void {
  for (let index = 0; index < approvals; index += 1) {
    const ids = ['a', 'b', 'c'].map((part) => `old-${index}-${part}`);
    ids.forEach((id, at) => {
      h.ledger.enqueuePipelineEntry({
        id, repoPath: h.repoPath, title: `Earlier heist ${id}`, briefing: 'Work an earlier approval queued.',
        prerequisites: at === 0 ? [] : [{ id: ids[at - 1]!, milestone: 'merged' }],
        exclusiveScopes: ['history-scope'],
      });
    });
    for (const id of [ids[0]!, ids[1]!]) {
      const entry = h.ledger.getPipelineEntry(id)!;
      h.ledger.claimPipelineEntry({ id, holder: 'history' });
      h.ledger.addJob({ id, repo: REPO, title: entry.title, briefing: entry.briefing });
      h.ledger.appendCustomEvent({ kind: 'job.minion-spawned', jobId: id, payload: {} });
      h.ledger.markPipelineAdmitted({ id, jobId: id });
      h.ledger.setJobStatus(id, 'working');
      h.ledger.setJobStatus(id, 'done');
    }
    h.ledger.cancelPipelineEntry({ id: ids[2]!, reason: 'replaced by a newer approval' });
  }
}
/** The rows SQLite hands the ledger while `counting` is on, and those of
 * them read inside a ledger transaction of `atomically`. */
function rowsRead(h: Fixture): { counting: boolean; total: number; inWrite: number } {
  const count = { counting: false, total: 0, inWrite: 0 };
  let writing = false;
  const add = (rows: number): void => {
    if (!count.counting) return;
    count.total += rows;
    if (writing) count.inWrite += rows;
  };
  const handle = h.db.handle;
  const prepare = handle.prepare.bind(handle);
  vi.spyOn(handle, 'prepare').mockImplementation((sql: string) => new Proxy(prepare(sql), {
    get(target, property) {
      const value: unknown = Reflect.get(target, property);
      if (typeof value !== 'function') return value;
      const call = (args: unknown[]): unknown => (value as (...given: unknown[]) => unknown).apply(target, args);
      if (property === 'all') return (...args: unknown[]) => { const rows = call(args) as unknown[]; add(rows.length); return rows; };
      if (property === 'get') return (...args: unknown[]) => { const row = call(args); add(row === undefined ? 0 : 1); return row; };
      if (property === 'iterate') return function* iterate(...args: unknown[]) { for (const row of call(args) as Iterable<unknown>) { add(1); yield row; } };
      return (value as (...given: unknown[]) => unknown).bind(target);
    },
  }));
  const atomically = h.ledger.atomically.bind(h.ledger);
  vi.spyOn(h.ledger, 'atomically').mockImplementation(<T>(write: () => T): T => {
    writing = true;
    try {
      return atomically(write);
    } finally {
      writing = false;
    }
  });
  return count;
}

describe('the owner approves the build, and intake and the pipeline take it', () => {
  it('queues every heist ticked and the Blueprint heist, each waiting for the heists it needs to be merged', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const reply = await h.approve(planId, ALL);
    expect(reply.status).toBe(200);
    const handed = reply.body['handedOver'] as { key: string; title: string; state: string }[];
    expect(handed.map((item) => item.key).sort()).toEqual([...ALL, BLUEPRINT_FILE_HEIST].sort());
    expect(handed.find((item) => item.key === BLUEPRINT_FILE_HEIST)?.title).toBe('Put the Blueprint in the repository');
    // No minion is free: the queue holds them all, and none has started.
    // The states are the pipeline's once it has looked: what waits on
    // nothing can start now, the rest waits for others, and the words say
    // just that.
    expect(Object.fromEntries(handed.map((item) => [item.key, item.state]))).toEqual({
      'shared-list': 'ready', 'barcode-scanning': 'ready', [BLUEPRINT_FILE_HEIST]: 'ready', 'quick-add': 'waiting', 'live-updates': 'waiting', 'offline-ticks': 'waiting',
    });
    expect(reply.body['words']).toBe('The build plan for Pantry Pal was approved. GC queued 5 heists: 2 can start now, 3 wait for others. A copy of the plan goes into the repository.');
    expect(h.dispatch).not.toHaveBeenCalled();
    const entries = entriesByHeist(h);
    const id = (key: string): string => entries.get(key)!.id;
    const needs = (key: string): unknown => entries.get(key)!.prerequisites;
    // Wave 1 (and GC's Blueprint heist) waits on nothing; later waves wait
    // for the merge of what they build on.
    expect(needs('shared-list')).toEqual([]);
    expect(needs('barcode-scanning')).toEqual([]);
    expect(needs(BLUEPRINT_FILE_HEIST)).toEqual([]);
    expect(needs('quick-add')).toEqual([{ id: id('shared-list'), milestone: 'merged' }, { id: id('barcode-scanning'), milestone: 'merged' }]);
    expect(needs('live-updates')).toEqual([{ id: id('shared-list'), milestone: 'merged' }]);
    expect(needs('offline-ticks')).toEqual([{ id: id('live-updates'), milestone: 'merged' }]);
    expect([...entries.values()].every((entry) => entry.state === 'ready' || entry.state === 'waiting')).toBe(true);
    // The approval is recorded, and the build view lists it.
    const approval = reply.body['approval'] as { approvalId: string; revision: number; selected: string[]; blueprintFile: boolean; repo: string };
    expect(approval).toMatchObject({ revision: 1, selected: ALL, blueprintFile: true, repo: REPO });
    expect((await h.buildView(planId)).approvals.map((item) => item.approvalId)).toEqual([approval.approvalId]);
    expect(planEvents(h)).toBe(1);
  });

  it('gives each heist only its slice of the plan, under GC\'s plan policy, with hashes in place of the plan\'s other text', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(REPO, pantryPalAgreedDocument(), ['colours']);
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const quick = briefingOf(h, 'quick-add');
    const doc = pantryPalAgreedDocument() as { requirements: { id: string; text: string }[]; sections: { how: string } };
    const text = (id: string): string => doc.requirements.find((requirement) => requirement.id === id)!.text;
    // Calls for the whole plan: the assumptions only steps of no slice name
    // (or about no requirement), and an answer no step names.
    const everywhere = [
      { assumed: 'One household of two people; no sharing beyond it.' },
      { assumed: 'Your partner\'s phone buzzes quietly when you add something.' },
      { assumed: 'With no signal, the phone tries again every few seconds.' },
      { assumed: 'When two changes clash, the newest one wins.' },
    ];
    const colours = { question: 'What about colours?', answer: 'As you think best for colours', note: null };
    expect(quick.plan).toEqual({
      policy: PLAN_POLICY,
      name: 'Pantry Pal',
      version: 1,
      requirements: [{ id: 'R3', text: text('R3') }],
      architecture: doc.sections.how,
      steps: [{ title: 'You add oat milk', sub: 'scan it or type it', who: 'You', requirements: ['R3'], what: expect.stringContaining('emailed link') }],
      // R3 is split with Barcode scanning: it says so, and which steps both hold.
      sharedWith: [{ title: 'Barcode scanning', requirements: ['R3'], steps: [0] }],
      // The answer the step was drawn from; the other card decides a step
      // of another heist.
      decisions: [{ question: 'How should you sign in?', answer: 'An emailed link, no password', note: null }, colours, ...everywhere],
      waitsFor: [
        { title: 'Shared list', because: 'it puts what you scan on the shared list' },
        { title: 'Barcode scanning', because: 'it puts what you scan on the shared list' },
      ],
      blueprintFile: blueprintFilePath('Pantry Pal', planId),
    });
    const briefing = JSON.stringify(quick);
    for (const other of ['R1', 'R2', 'R4']) expect(briefing).not.toContain(text(other));
    expect(briefing).not.toContain('On a small server we rent');
    // Provenance names the parts it drew from by hash, never by their text.
    expect(quick.provenance.snapshots.map((snapshot) => snapshot['id']).sort()).toEqual([
      'assumption-household', 'assumption-newest-wins', 'assumption-quiet-buzz', 'assumption-retry-often',
      'blueprint', 'decision-colours', 'decision-sign-in', 'heist-barcode-scanning', 'heist-quick-add', 'heist-shared-list', 'how', 'requirement-R3', 'step-add',
    ]);
    expect(quick.provenance.snapshots.every((snapshot) => Object.keys(snapshot).sort().join() === 'id,kind,locator,revision,sha256')).toBe(true);
    // An assumption about a heist's requirement goes with the heists that
    // build it, and only them.
    const speed = { assumed: 'Within a minute is fast enough; it need not be instant.' };
    expect(briefingOf(h, 'live-updates').plan['decisions']).toEqual([colours, everywhere[0], speed, ...everywhere.slice(1)]);
    expect(briefingOf(h, 'offline-ticks').plan['decisions']).toEqual([colours, ...everywhere]);
    expect(briefingOf(h, 'shared-list').plan['sharedWith']).toEqual([]);
    // An answer goes to every heist whose steps it decides: signing in
    // decides the shared list too, and the list's home only that.
    const signIn = { question: 'How should you sign in?', answer: 'An emailed link, no password', note: null };
    const home = { question: 'Where should the list live?', answer: 'On a small server we rent', note: null };
    expect(briefingOf(h, 'shared-list').plan['decisions']).toEqual([home, signIn, colours, ...everywhere]);
    expect(briefingOf(h, 'barcode-scanning').plan['decisions']).toEqual([signIn, colours, ...everywhere]);
  });

  it('gives an assumption about a requirement that no step names to the heists that build it, and only them', async () => {
    const h = await fixture();
    const doc = pantryPalAgreedDocument();
    const flow = doc['flow'] as { lanes: unknown; steps: Record<string, unknown>[] };
    const steps = flow.steps.map((step) => {
      if (step['id'] !== 'see') return step;
      const { decidedBy: _named, ...rest } = step;
      return rest;
    });
    const planId = h.agreedPlan(REPO, { ...doc, flow: { ...flow, steps } });
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const speed = { assumed: 'Within a minute is fast enough; it need not be instant.' };
    expect(briefingOf(h, 'live-updates').plan['decisions']).toContainEqual(speed);
    for (const key of ['shared-list', 'barcode-scanning', 'quick-add', 'offline-ticks']) expect(briefingOf(h, key).plan['decisions']).not.toContainEqual(speed);
  });

  it('puts the Blueprint in the repository through a heist that names no tool, language or host', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    const file = briefingOf(h, BLUEPRINT_FILE_HEIST);
    const source = h.ledger.planBuildSource(planId, 1);
    expect(file.plan).toEqual({
      policy: PLAN_POLICY, name: 'Pantry Pal', version: 1,
      blueprintFile: { path: blueprintFilePath('Pantry Pal', planId), markdown: blueprintMarkdown(source.document, source.decisions, { title: 'Pantry Pal', repositoryCopy: true }) },
    });
    // Any language, either runtime, GitHub or GitLab: the words GC writes
    // for its heists assume none of them.
    for (const key of [BLUEPRINT_FILE_HEIST, 'shared-list']) {
      const { heist } = briefingOf(h, key);
      const words = JSON.stringify([heist.goal, heist.scope, heist.exclusions, heist.acceptance, heist.verification, heist.splitMergeRationale].flat().map((statement) => statement.text));
      expect(words).not.toMatch(/\b(?:npm|node|github|gitlab|claude|pi)\b/iu);
    }
  });

  it('carries a heist\'s requirement and decision into the spec Perkins freezes for it, and keeps the owner\'s note for the minion only', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const note = 'Our flat has bad signal; keep it cheap.';
    h.ledger.answerPlanQuestion(planId, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, note, cardRevision: 1 });
    h.ledger.recordPlanBlueprint(planId, { document: pantryPalAgreedDocument() });
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    const entry = entriesByHeist(h).get('shared-list')!;
    // The minion gets the note whole.
    expect(entry.briefing).toContain(note);
    // The job the pipeline would start from this entry carries its briefing.
    h.ledger.addJob({ id: 'shared-list-build', repo: REPO, title: 'Shared list', briefing: entry.briefing });
    const contract = h.ledger.effectiveContract('shared-list-build')!;
    const base = git(h.repoPath, 'rev-parse', 'HEAD');
    writeFileSync(join(h.repoPath, 'list.txt'), 'one list\n');
    git(h.repoPath, 'add', '.');
    git(h.repoPath, 'commit', '-q', '-m', 'shared list');
    const target = git(h.repoPath, 'rev-parse', 'HEAD');
    const acceptance = { contractText: contract.text!, version: contract.version, baseSha256: contract.baseSha256, amendmentIds: contract.amendmentIds };
    const frozen = freezeReviewInputs({ roundId: 'round-shared-list', repoPath: h.repoPath, artifactRoot: join(h.root, 'artifacts'), baseRef: base, targetRef: target, spec: `${contract.text!}\n\nCI: none yet.`, acceptance, jobId: 'shared-list-build' });
    const spec = readFileSync(join(frozen.directory, 'spec-context.md'), 'utf8');
    expect(spec).toContain('Both people see the same list on their own phone.');
    expect(spec).toContain('On a small server we rent');
    expect(spec).toContain(PLAN_POLICY);
    // A review quotes its spec on a pull request: the note is not in it.
    expect(spec).not.toContain(note);
    expect((JSON.parse(spec.split('\n')[0]!) as { plan: { decisions: unknown[] } }).plan.decisions).toContainEqual({ question: 'Where should the list live?', answer: 'On a small server we rent', note: OWNER_NOTE_WITHHELD });
    expect(OWNER_NOTE_WITHHELD).toBe('The owner added a note for the minion; it is not shown here.');
    // Everything after the briefing is as it was, and the acceptance still
    // binds the contract the minion has.
    expect(spec.endsWith('\n\nCI: none yet.\n')).toBe(true);
    expect(frozen.manifest.acceptance?.contractSha256).toBe(contract.contractSha256);
    expect(Buffer.byteLength(spec)).toBeLessThan(FROZEN_SPEC_MAX_BYTES);
    // A spec that is not a plan briefing is frozen as given.
    const other = 'Build the list.\n{"note":"kept"}';
    expect(withoutOwnerNotes(other)).toBe(other);
  });

  it('takes the same approval sent again once and hands nothing over twice; a later approval brings the rest', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const first = await h.approve(planId, ['barcode-scanning', 'shared-list']);
    expect(first.status).toBe(200);
    const again = await h.approve(planId, ['shared-list', 'barcode-scanning']);
    expect(again.status).toBe(200);
    expect(again.body['approval']).toEqual(first.body['approval']);
    expect(h.ledger.listPipelineEntries()).toHaveLength(3);
    expect(planEvents(h)).toBe(1);
    // Ticked again on their own, they are refused: they are handed over.
    const twice = await h.approve(planId, ['shared-list']);
    expect(twice).toMatchObject({ status: 409, body: { error: 'build_selection', detail: 'Shared list is already handed over as it reads in this version: untick it.' } });
    // Quick add waits on both, now handed over; the Blueprint heist is not
    // handed over twice.
    const rest = await h.approve(planId, ['quick-add']);
    expect(rest.status).toBe(200);
    expect(rest.body['approval']).toMatchObject({ selected: ['quick-add'], blueprintFile: false });
    const entries = entriesByHeist(h);
    expect(entries.get('quick-add')!.prerequisites).toEqual([{ id: entries.get('shared-list')!.id, milestone: 'merged' }, { id: entries.get('barcode-scanning')!.id, milestone: 'merged' }]);
    expect(h.ledger.listPipelineEntries()).toHaveLength(4);
  });

  it('writes an approval at once or not at all: cut at any write, nothing changed, nobody told, no pass, and sent again it goes through (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('quick-add', (heist) => ({ ...heist, goal: 'One scan adds it to the shared list.' })) }));
    const told: string[] = [];
    h.bus.subscribe((event) => { told.push(event.kind); });
    const run = vi.spyOn(h.pipeline as unknown as { run: () => Promise<void> }, 'run');
    const before = written(h, planId);
    const feedBefore = h.feed.length;
    // Quick add and the copy go again: two records, two entries queued, two
    // cancelled, the plan's record and its notice.
    const cuts: readonly (readonly [Record<string, unknown>, string, number])[] = [
      [h.ledger as never, 'recordIntakeReview', 1], [h.ledger as never, 'recordIntakeReview', 2], [h.pipeline as never, 'enqueue', 1], [h.pipeline as never, 'enqueue', 2],
      [h.pipeline as never, 'cancel', 1], [h.pipeline as never, 'cancel', 2], [h.ledger as never, 'recordPlanBuildApproval', 1], [h.ledger as never, 'recordPlanNotice', 1],
    ];
    for (const [target, method, nth] of cuts) {
      const real = (target[method] as (...args: unknown[]) => unknown).bind(target);
      let calls = 0;
      const cut = vi.spyOn(target as never, method as never).mockImplementation(((...args: unknown[]) => {
        calls += 1;
        if (calls === nth) throw new Error(`the machine went to sleep in ${method}`);
        return real(...args);
      }) as never);
      expect(await h.approve(planId, ['quick-add']), `${method} ${nth}`).toMatchObject({
        status: 503, body: { error: 'build_interrupted', detail: 'GC was interrupted while handing the heists over, and nothing changed: approve again.' },
      });
      cut.mockRestore();
      expect([written(h, planId), told, run.mock.calls.length], `${method} ${nth}`).toEqual([before, [], 0]);
    }
    // The last write, the FEED row, too.
    h.failures.feed = true;
    expect((await h.approve(planId, ['quick-add'])).status).toBe(503);
    expect([written(h, planId), told, run.mock.calls.length]).toEqual([before, [], 0]);
    h.failures.feed = false;
    // And the commit itself: the FEED row it held is never heard of.
    const exec = h.db.handle.exec.bind(h.db.handle);
    const commit = vi.spyOn(h.db.handle, 'exec').mockImplementation((sql: string) => {
      // Only the approval's commit: its FEED row is written by then.
      if (sql === 'COMMIT' && h.feed.length > feedBefore) throw new Error('the disk is full');
      return exec(sql);
    });
    expect(await h.approve(planId, ['quick-add'])).toMatchObject({ status: 503, body: { error: 'build_interrupted' } });
    commit.mockRestore();
    expect([written(h, planId), told, run.mock.calls.length]).toEqual([before, [], 0]);
    // Sent again, it goes through once, and is heard of only then.
    expect((await h.approve(planId, ['quick-add'])).status).toBe(200);
    expect(told).toEqual(expect.arrayContaining(['intake.reviewed', 'intake.approved', 'plan.build-approved', 'plan.message']));
    // Only this approval's: nothing the cut ones wrote is heard after it.
    expect(told.filter((kind) => kind === 'plan.build-approved' || kind === 'notification.created' || kind === 'intake.approved')).toEqual(['intake.approved', 'plan.build-approved', 'notification.created']);
    expect(run).toHaveBeenCalled();
    expect([...liveEntries(h).keys()].sort()).toEqual([...ALL, BLUEPRINT_FILE_HEIST].sort());
    expect([planEvents(h), h.feed.length]).toEqual([2, 2]);
  });

  it('refuses by name an approval whose queue changed while intake read the plan, and gives up a preview that hangs, with nothing changed (#721)', async () => {
    const h = await fixture({ previewTimeoutMs: 200 });
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const first = entriesByHeist(h);
    writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('quick-add', (heist) => ({ ...heist, goal: 'One scan adds it to the shared list.' })) }));
    const before = written(h, planId);
    // Quick add's minion starts, all the way, while intake reads the plan.
    const preview = h.intake.previewPlan.bind(h.intake);
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      setState(h, first.get('quick-add')!.id, 'admitted');
      return proposal;
    });
    expect(await h.approve(planId, ['quick-add'])).toMatchObject({
      status: 409, body: { error: 'build_stale', detail: 'Quick add changed in the queue a moment ago: read the plan again, then approve.', heists: ['quick-add'] },
    });
    setState(h, first.get('quick-add')!.id, 'waiting');
    expect(written(h, planId)).toEqual(before);
    // A turn of Margo's that starts meanwhile, or a version she writes, holds it too.
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      h.turn.busy = planId;
      return proposal;
    });
    expect(await h.approve(planId, ['quick-add'])).toMatchObject({ status: 409, body: { error: 'planner_working', detail: 'Margo is working on Pantry Pal right now. Approve once she has finished, so the plan you approve is the one you read.' } });
    h.turn.busy = null;
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('quick-add', (heist) => ({ ...heist, goal: 'One scan adds it to the list.' })) }));
      return proposal;
    });
    expect(await h.approve(planId, ['quick-add'])).toMatchObject({ status: 409, body: { error: 'build_stale', detail: 'Margo wrote version 3 a moment ago: read it, then approve it.', revision: 3 } });
    // Nor once the plan is archived meanwhile.
    const other = h.agreedPlan();
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      h.ledger.archivePlan(other);
      return proposal;
    });
    expect(await h.approve(other, ['shared-list'])).toMatchObject({ status: 409, body: { error: 'plan_archived' } });
    expect(h.ledger.listPipelineEntries().filter((entry) => entry.title === 'Shared list')).toHaveLength(1);
    expect({ ...(written(h, planId) as object), events: null }).toEqual({ ...(before as object), events: null });
    writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('quick-add', (heist) => ({ ...heist, goal: 'One scan adds it to the shared list.' })) }));
    // A preview that never answers is given up, and the next approval of
    // the plan is not held behind it.
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(() => new Promise(() => {}));
    expect(await h.approve(planId, ['quick-add'])).toMatchObject({
      status: 503, body: { error: 'build_interrupted', detail: 'GC took too long to read Pantry Pal\'s plan for the hand-over, and nothing changed: approve again.' },
    });
    expect({ ...(written(h, planId) as object), events: null }).toEqual({ ...(before as object), events: null });
    expect((await h.approve(planId, ['quick-add'])).status).toBe(200);
  });

  it('refuses at the write an answer given during the press, as a press after it would, and a repository no longer as the preview read it (#721)', async () => {
    const h = await fixture();
    const preview = h.intake.previewPlan.bind(h.intake);
    const prepare = h.approval.preparePlan.bind(h.approval);
    // Answered again while intake reads the plan, or between its records and the write.
    for (const window of ['preview', 'records'] as const) {
      const planId = h.agreedPlan();
      const before = written(h, planId);
      const answer = (): void => { h.ledger.answerPlanQuestion(planId, 'sign-in', { answer: { kind: 'text', text: 'A code by text message' }, cardRevision: 1 }); };
      if (window === 'preview') {
        vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
          const proposal = await preview(input);
          answer();
          return proposal;
        });
      } else {
        vi.spyOn(h.approval, 'preparePlan').mockImplementationOnce((...args) => {
          const records = prepare(...args);
          answer();
          return records;
        });
      }
      const during = await h.approve(planId, ALL);
      expect(during, window).toMatchObject({ status: 409, body: { error: 'build_held', holds: [expect.objectContaining({ key: 'sign-in', reason: 'newer' })] } });
      expect(during, window).toEqual(await h.approve(planId, ALL));
      expect({ ...(written(h, planId) as object), events: null }, window).toEqual({ ...(before as object), events: null });
    }
    // GC manages the repository no more, or finds it elsewhere, once intake read it.
    const planId = h.agreedPlan();
    const before = written(h, planId);
    const managed = h.repos.pathOf;
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      h.repos.pathOf = () => null;
      return proposal;
    });
    expect(await h.approve(planId, ALL)).toMatchObject({ status: 409, body: { error: 'build_no_repository', detail: "Pantry Pal's repository, pantry, is not one GC manages now, so its build can't start: put pantry back in managed_repos in GC's settings file, config.toml, and restart GC, then approve again." } });
    h.repos.pathOf = managed;
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      h.repos.pathOf = (name) => join(h.root, 'moved', name);
      return proposal;
    });
    expect(await h.approve(planId, ALL)).toMatchObject({ status: 409, body: { error: 'build_no_repository', detail: 'GC\'s settings for Pantry Pal\'s repository changed a moment ago: approve again.' } });
    h.repos.pathOf = managed;
    expect(written(h, planId)).toEqual(before);
    expect((await h.approve(planId, ALL)).status).toBe(200);
  });

  it('refuses at the write heists that build on an entry cancelled during the press, which would leave them waiting for ever (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list', 'barcode-scanning'])).status).toBe(200);
    const shared = entriesByHeist(h).get('shared-list')!;
    const queued = h.ledger.listPipelineEntries().length;
    const approvals = planEvents(h);
    const preview = h.intake.previewPlan.bind(h.intake);
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      h.pipeline.cancel(shared.id, 'Cancelled on the board.', { by: 'owner' });
      return proposal;
    });
    expect(await h.approve(planId, ['quick-add'])).toMatchObject({ status: 409, body: { error: 'build_stale', detail: 'Shared list changed in the queue a moment ago: read the plan again, then approve.', heists: ['shared-list'] } });
    expect([h.ledger.listPipelineEntries().length, planEvents(h)]).toEqual([queued, approvals]);
    // Read again, the plan asks for Shared list too.
    expect(await h.approve(planId, ['quick-add'])).toMatchObject({ status: 409, body: { error: 'build_selection', heists: ['shared-list'] } });
  });

  it('refuses an approval while a note the owner sent waits for Margo, before the preview and again at the write; no note reaches a briefing, the copy or Perkins\'s spec (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const revision = h.ledger.getPlanView(planId).plan.blueprintRevision;
    h.ledger.addPlanNote(planId, { text: 'Call it Basket.', on: { revision, part: 'heist', key: 'shared-list' } });
    h.ledger.sendPlanNotes(planId, {});
    // A note still in the tray waits for the owner, not for her.
    h.ledger.addPlanNote(planId, { text: 'Basket again.', on: { revision, part: 'section', key: 'what' } });
    const waiting = { status: 409, body: { error: 'build_not_ready', detail: 'Margo has not closed your note N1 on the heist "shared-list" of the build plan yet: approve once she has, so the plan you approve takes it in.', notes: ['N1'] } };
    const previews = vi.spyOn(h.intake, 'previewPlan');
    expect(await h.approve(planId, ALL)).toMatchObject(waiting);
    expect(previews).not.toHaveBeenCalled();
    expect((await h.buildView(planId))['notesWaiting']).toEqual([{ id: 'N1', on: 'the heist "shared-list" of the build plan' }]);
    h.ledger.resolvePlanNote(planId, 'N1', { how: 'reply', reply: 'Kept the name: Basket is taken.' });
    // One sent while intake reads the plan holds it at the write.
    const before = written(h, planId);
    const preview = h.intake.previewPlan.bind(h.intake);
    previews.mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      h.ledger.addPlanNote(planId, { text: 'Basket, really.', on: { revision, part: 'build', key: 'build' } });
      h.ledger.sendPlanNotes(planId, {});
      return proposal;
    });
    expect(await h.approve(planId, ALL)).toMatchObject({ status: 409, body: { error: 'build_not_ready', detail: 'Margo has not closed your notes N2 and N3 yet: approve once she has, so the plan you approve takes them in.', notes: ['N2', 'N3'] } });
    // Nothing changed but the notes' own events.
    expect({ ...(written(h, planId) as object), events: null }).toEqual({ ...(before as object), events: null });
    expect(planEvents(h)).toBe(0);
    for (const note of ['N2', 'N3']) h.ledger.resolvePlanNote(planId, note, { how: 'reply', reply: 'Basket is taken.' });
    expect((await h.buildView(planId))['notesWaiting']).toEqual([]);
    expect((await h.approve(planId, ALL)).status).toBe(200);
    // What the minions, the repository's copy and Perkins read holds no note.
    for (const entry of h.ledger.listPipelineEntries()) {
      h.ledger.addJob({ id: `${entry.id}-job`, repo: REPO, title: entry.title, briefing: entry.briefing });
      expect([entry.briefing, h.ledger.effectiveContract(`${entry.id}-job`)!.text].join('\n'), entry.title).not.toMatch(/Basket/u);
    }
    expect(h.ledger.listPipelineEntries().map((entry) => entry.title)).toContain(BLUEPRINT_FILE_TITLE);
  });

  it('reads as much in a press, its write and the pass after it, after 500 approvals as after 5: the queue they leave is not read again (#721, #727)', async () => {
    const cost = async (approvals: number): Promise<{ readonly press: number; readonly write: number }> => {
      const h = await fixture();
      history(h, approvals);
      await h.pipeline.whenIdle();
      const planId = h.agreedPlan();
      const count = rowsRead(h);
      // The pass the write asks for weighs only live work and its scope
      // holders now (#727), so it is counted with the press and write.
      count.counting = true;
      expect((await h.approve(planId, ALL)).status).toBe(200);
      await h.pipeline.whenIdle();
      count.counting = false;
      expect(h.ledger.listPipelineEntries()).toHaveLength(approvals * 3 + 6);
      return { press: count.total, write: count.inWrite };
    };
    const few = await cost(5);
    expect(few.write).toBeGreaterThan(0);
    expect(await cost(500)).toEqual(few);
  });

  it('lets the service do other work between the preview, the records and the write (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const order: string[] = [];
    // Work that comes in as each long step ends, as a request or a timer would.
    const other = (): void => { setTimeout(() => { order.push('other work'); }, 0); };
    const preview = h.intake.previewPlan.bind(h.intake);
    vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      other();
      return proposal;
    });
    const prepare = h.approval.preparePlan.bind(h.approval);
    vi.spyOn(h.approval, 'preparePlan').mockImplementationOnce((...args) => {
      order.push('records');
      const records = prepare(...args);
      other();
      return records;
    });
    const write = h.pipeline.atomically.bind(h.pipeline);
    vi.spyOn(h.pipeline, 'atomically').mockImplementationOnce(((work: () => unknown) => {
      order.push('write');
      return write(work as never);
    }) as never);
    expect((await h.approve(planId, ALL)).status).toBe(200);
    expect(order).toEqual(['other work', 'records', 'other work', 'write']);
  });

  it('lets no pass in between: with a minion free, the entry an approval replaces is cancelled, never started beside its replacement (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['barcode-scanning'])).status).toBe(200);
    const old = entriesByHeist(h).get('barcode-scanning')!;
    writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('barcode-scanning', (heist) => ({ ...heist, goal: 'A scan finds the name.' })) }));
    // A minion is free, and no pass has run since.
    h.room.free = 1;
    expect((await h.approve(planId, ['barcode-scanning'])).status).toBe(200);
    await h.pipeline.whenIdle();
    const now = liveEntries(h).get('barcode-scanning')!;
    const started = h.dispatch.mock.calls.map(([input]) => input.jobId);
    expect([h.pipeline.entry(old.id)?.state, started.includes(now.id), started.includes(old.id)]).toEqual(['cancelled', true, false]);
  });

  it('replaces a changed heist that has not started, and refreshes the Blueprint in the repository with each approved change', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const first = entriesByHeist(h);
    const heists = [...(PANTRY_BUILD['heists'] as Record<string, unknown>[])];
    heists[2] = { ...heists[2], goal: 'One scan adds it to the shared list.' };
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    const view = await h.buildView(planId) as unknown as { heists: { key: string; handover: string }[]; blueprintFile: { current: boolean } };
    expect(view.heists.map((heist) => [heist.key, heist.handover])).toEqual([
      ['shared-list', 'handed-over'], ['barcode-scanning', 'handed-over'], ['quick-add', 'changed'], ['live-updates', 'handed-over'], ['offline-ticks', 'handed-over'],
    ]);
    expect(view.blueprintFile.current).toBe(false);
    // The changed heist goes again, and its entry from version 1, not
    // started, is cancelled; so is the copy's. What it waits on is handed
    // over as it reads in this version.
    const next = await h.approve(planId, ['quick-add']);
    expect([next.status, next.body['approval']]).toMatchObject([200, { revision: 2, selected: ['quick-add'], moved: [], cancelled: ['quick-add', BLUEPRINT_FILE_HEIST], blueprintFile: true }]);
    expect(next.body['words']).toBe('The build plan for Pantry Pal was approved. GC queued 1 heist: it waits for others. A copy of the plan goes into the repository. Quick add replaces the one handed over before, which had not started.');
    expect(next.body['cancelled']).toEqual([
      { key: 'quick-add', title: 'Quick add', entryId: first.get('quick-add')!.id },
      { key: BLUEPRINT_FILE_HEIST, title: 'Put the Blueprint in the repository', entryId: first.get(BLUEPRINT_FILE_HEIST)!.id },
    ]);
    for (const key of ['quick-add', BLUEPRINT_FILE_HEIST]) expect(h.pipeline.entry(first.get(key)!.id)?.state).toBe('cancelled');
    const live = h.ledger.listPipelineEntries().filter((entry) => entry.state !== 'cancelled');
    expect(live).toHaveLength(ALL.length + 1);
    const now = new Map(live.map((entry) => [(JSON.parse(entry.briefing) as { heist: Heist }).heist.id, entry]));
    expect(now.get('quick-add')!.prerequisites).toEqual(first.get('quick-add')!.prerequisites);
    expect(String(((JSON.parse(now.get(BLUEPRINT_FILE_HEIST)!.briefing) as { plan: { blueprintFile: { markdown: string } } }).plan.blueprintFile.markdown))).toContain('One scan adds it to the shared list.');
    expect((await h.buildView(planId) as unknown as { blueprintFile: { current: boolean } }).blueprintFile.current).toBe(true);
  });

  it('hands a changed heist that has started a follow-up, and keeps its entry for it', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    const shared = entriesByHeist(h).get('shared-list')!;
    // Its minion has started.
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitting' WHERE id = ?").run(shared.id);
    h.ledger.addJob({ id: shared.id, repo: REPO, title: 'Shared list', briefing: shared.briefing });
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(shared.id);
    const heists = [...(PANTRY_BUILD['heists'] as Record<string, unknown>[])];
    heists[0] = { ...heists[0], goal: 'One list for the household, on a server.' };
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), build: { heists } } });
    const view = await h.buildView(planId) as unknown as { heists: { key: string; handover: string; entry: { id: string; state: string } | null }[] };
    expect(view.heists[0]).toMatchObject({ key: 'shared-list', handover: 'started', entry: { id: shared.id, state: 'admitted' } });
    // Its tick hands over a follow-up waiting for the started entry.
    const follow = await h.approve(planId, ['shared-list'], { blueprintFile: false });
    expect(follow.status, JSON.stringify(follow.body)).toBe(200);
    expect(follow.body['handedOver']).toEqual([expect.objectContaining({ key: 'shared-list', state: 'waiting' })]);
    expect(h.ledger.listPipelineEntries().filter((entry) => entry.title === 'Shared list')).toHaveLength(2);
    expect(h.pipeline.entry(shared.id)?.state).toBe('admitted');
    const next = await h.approve(planId, []);
    // Only the copy's earlier entry, not started, is replaced.
    expect([next.status, (next.body['cancelled'] as { key: string }[]).map((item) => item.key)]).toEqual([200, [BLUEPRINT_FILE_HEIST]]);
    // The started entry is still the one a follow-up changes, as intake froze it.
    expect(h.build.handedOverEntry(planId, 'shared-list', shared.id)).toMatchObject({ entry: { id: shared.id, briefing: shared.briefing }, row: { state: 'admitted' } });
    expect([h.build.handedOverEntry(planId, 'barcode-scanning', shared.id), h.build.handedOverEntry(planId, 'shared-list', 'intake-0')]).toEqual([null, null]);
    // A hand-over the plan's record names under another heist's key is not
    // that heist's: intake froze the entry for the copy.
    const state = h.ledger.planBuildState(planId)!;
    const copy = state.handOvers.find((item) => item.key === BLUEPRINT_FILE_HEIST)!;
    const { approval } = state;
    h.ledger.recordPlanBuildApproval({
      approvalId: `v2-${'f'.repeat(16)}`, planId, revision: approval.revision, sha256: approval.sha256, selected: [], moved: [], cancelled: [],
      blueprintFile: false, repo: approval.repo, after: approval.approvalId, handOvers: [...state.handOvers, { ...copy, key: 'shared-list' }],
    });
    expect(h.build.handedOverEntry(planId, BLUEPRINT_FILE_HEIST, copy.entryId)).toMatchObject({ entry: { id: copy.entryId } });
    expect(h.build.handedOverEntry(planId, 'shared-list', copy.entryId)).toBeNull();
  });
});

describe('who can approve', () => {
  it('takes only the owner\'s token: no token, a job token, or a call during any planner turn is refused, and nothing is queued', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, {}, null)).status).toBe(401);
    // A job token, even a current one, is refused before any plan route
    // sees it.
    const job = createJobTokenAuthority().mint('some-job').reveal();
    expect(await h.approve(planId, ALL, {}, job)).toMatchObject({ status: 403, body: { error: 'job_token_route_refused' } });
    // Margo holds the owner's token, so nothing is approved while a turn of
    // any plan runs: this one's or another's.
    for (const running of [planId, h.agreedPlan()]) {
      h.turn.busy = running;
      expect(await h.approve(planId, ALL)).toMatchObject({ status: 409, body: { error: 'planner_working', detail: 'Margo is working on Pantry Pal right now. Approve once she has finished, so the plan you approve is the one you read.' } });
    }
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect(planEvents(h)).toBe(0);
    h.turn.busy = null;
    expect((await h.approve(planId, ALL)).status).toBe(200);
  });

  it('keeps a plan\'s build off intake\'s own routes: no plan source there, and no decision on a plan\'s proposal', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    await expect(h.intake.preview({ repoPath: h.repoPath, intakeId: planId, requestId: 'r1', source: { kind: 'plan', planId, revision: 1 } }))
      .rejects.toMatchObject({ code: 'intake_invalid_request', message: expect.stringContaining('POST /api/plans/:id/build/approve') });
    // A proposal the Plan room made cannot be decided through intake.
    const source = h.ledger.planBuildSource(planId, 1);
    const proposal = await h.intake.previewPlan({ repoPath: h.repoPath, intakeId: planId, requestId: 'r2', source: { kind: 'plan', planId, revision: 1 }, plan: planBuildIntakePlan(source, planBuildCapture(source)) });
    const decision = { repoPath: h.repoPath, intakeId: planId, requestId: 'r2', revisionId: proposal.revisionId, expectedToken: null };
    for (const decide of [() => h.approval.review(decision), () => h.approval.reject(decision), () => h.approval.approve({ ...decision, selected: ['shared-list'] })]) {
      expect(thrown(decide)).toMatchObject({ code: 'intake_plan_source', status: 409 });
    }
    const slicing = new IntakeSlicingService({ intake: h.intake, ledger: h.ledger, dispatch: vi.fn(async () => ({})), notifications: { post: vi.fn() } });
    await expect(slicing.commission({ repoPath: h.repoPath, intakeId: planId, requestId: 'r2', revisionId: proposal.revisionId }))
      .rejects.toMatchObject({ code: 'intake_plan_source', status: 409, message: expect.stringContaining('never sliced again') });
    await expect(h.intake.revise({ repoPath: h.repoPath, intakeId: planId, requestId: 'r3', previousRequestId: 'r2', revisionId: proposal.revisionId, plan: proposal.plan }))
      .rejects.toMatchObject({ code: 'intake_invalid_request', message: expect.stringContaining('a plan\'s proposal is not refined here') });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });
});

describe('the approval binds to what the owner read', () => {
  it('refuses an older version in plain words, saying what changed', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const read = await h.buildView(planId);
    const next = pantryPalAgreedDocument() as { build: { heists: Record<string, unknown>[] } };
    const heists = [...(PANTRY_BUILD['heists'] as Record<string, unknown>[])];
    heists[2] = { ...heists[2], goal: 'One scan adds it to the shared list.' };
    heists.push({ key: 'stock-photos', title: 'Stock photos', goal: 'Each item shows a picture.', verify: 'Oat milk shows a carton.', covers: ['R1'] });
    h.ledger.recordPlanBlueprint(planId, { document: { ...next, build: { heists } } });
    const stale = await h.call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: read.revision, sha256: read.sha256, selected: ALL, blueprintFile: true });
    expect(stale).toMatchObject({
      status: 409,
      body: {
        error: 'build_stale',
        detail: 'Margo wrote version 2 after version 1, the one you read: Quick add changed; Stock photos is new. Read version 2, then approve it.',
        revision: 2,
        changes: [{ key: 'quick-add', title: 'Quick add', change: 'changed' }, { key: 'stock-photos', title: 'Stock photos', change: 'new' }],
      },
    });
    expect(await h.call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: 2, sha256: read.sha256, selected: ALL, blueprintFile: true }))
      .toMatchObject({ status: 409, body: { error: 'build_changed', detail: 'This is not the build plan of version 2 as GC keeps it: read it again, then approve what you see.' } });
    expect(await h.call('POST', `/api/plans/${planId}/build/approve`, { surface: 'plan-room', revision: 3, sha256: read.sha256, selected: ALL, blueprintFile: true }))
      .toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    expect((await h.approve(planId, ALL)).status).toBe(200);
  });

  it('approves only an agreed version with a build plan, for a plan whose repository GC manages', async () => {
    const h = await fixture();
    const drafting = h.agreedPlan(REPO, { ...pantryPalDocument(), flow: (pantryPalAgreedDocument() as { flow: unknown }).flow, build: PANTRY_BUILD });
    expect(await h.approve(drafting, ALL)).toMatchObject({ status: 409, body: { error: 'build_not_ready', detail: 'Version 1 of Pantry Pal is still a draft: agree the Blueprint first, on the Plan page or with Margo, then approve its build plan.' } });
    // A version agreed before Blueprints carried a build plan, as stored then.
    const unbuilt = h.agreedPlan();
    const { build: _, ...before } = pantryPalAgreedDocument();
    h.db.handle.prepare('UPDATE plan_blueprints SET body = ? WHERE plan_id = ? AND revision = 1').run(JSON.stringify(before), unbuilt);
    const view = await h.buildView(unbuilt);
    expect(view.sha256).toBeNull();
    expect(await h.call('POST', `/api/plans/${unbuilt}/build/approve`, { surface: 'plan-room', revision: 1, sha256: '0'.repeat(64), selected: ['shared-list'], blueprintFile: true }))
      .toMatchObject({ status: 409, body: { error: 'build_not_ready', detail: 'Version 1 of Pantry Pal was agreed before Blueprints carried a build plan: ask Margo to write it again with one, then approve that.' } });
    const homeless = h.agreedPlan(null);
    expect(await h.approve(homeless, ALL)).toMatchObject({ status: 409, body: { error: 'build_no_repository', detail: 'Pantry Pal has no repository yet: name it on the Plan page, and GC creates it when you approve.' } });
    const gone = h.agreedPlan('gone');
    expect(await h.approve(gone, ALL)).toMatchObject({ status: 409, body: { error: 'build_no_repository', detail: "Pantry Pal's repository, gone, is not one GC manages now, so its build can't start: put gone back in managed_repos in GC's settings file, config.toml, and restart GC, then approve again." } });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });

  it('refuses a heist ticked without the heists it waits on, and a heist the plan does not have', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect(await h.approve(planId, ['quick-add', 'shared-list'])).toMatchObject({
      status: 409, body: { error: 'build_selection', detail: 'Quick add waits on Barcode scanning: tick Barcode scanning too, or approve it first.' },
    });
    expect(await h.approve(planId, ['offline-ticks'])).toMatchObject({
      status: 409, body: { error: 'build_selection', detail: 'Offline ticks waits on Live updates: tick Live updates too, or approve it first.' },
    });
    expect(await h.approve(planId, ['shared-list', 'recipes'])).toMatchObject({ status: 400, body: { error: 'plan_invalid', detail: 'version 1\'s build plan has no heist "recipes"' } });
    expect(await h.approve(planId, ['shared-list', 'shared-list'])).toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    expect(await h.approve(planId, [], { blueprintFile: 'yes' })).toMatchObject({ status: 400, body: { error: 'plan_invalid' } });
    // No tick and the copy left out: nothing would happen.
    expect(await h.approve(planId, [], { blueprintFile: false })).toMatchObject({
      status: 409, body: { error: 'build_selection', detail: 'There is nothing to approve: every heist is handed over as it reads in this version, and the repository\'s copy is current.' },
    });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });
});

describe('open questions hold heists back', () => {
  it('refuses a ticked heist an answer given after the version holds, naming the question and why, and lets the rest through', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    // A new answer to "data-storage", from which "It goes on the shared list" (R1) was drawn.
    h.ledger.answerPlanQuestion(planId, 'data-storage', { answer: { kind: 'text', text: 'A spreadsheet we both open' }, cardRevision: 1 });
    expect((await h.buildView(planId)).holds).toEqual([expect.objectContaining({ key: 'data-storage', reason: 'newer', heists: ['shared-list'] })]);
    const held = await h.approve(planId, ['shared-list', 'barcode-scanning']);
    expect(held).toMatchObject({
      status: 409,
      body: {
        error: 'build_held',
        // The words the Blueprint page shows for the same hold.
        detail: 'Your answer to “Where should the list live?” is newer than this version. “It goes on the shared list” was drawn without it, so it holds Shared list until Margo redraws it. Untick Shared list to approve the rest now.',
        holds: [expect.objectContaining({ key: 'data-storage', reason: 'newer', heists: ['shared-list'] })],
      },
    });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    // What it does not hold goes through.
    expect((await h.approve(planId, ['barcode-scanning'])).status).toBe(200);
    // An answer named on several steps holds every heist that builds one.
    h.ledger.answerPlanQuestion(planId, 'sign-in', { answer: { kind: 'text', text: 'A code by text message' }, cardRevision: 1 });
    expect((await h.buildView(planId)).holds.find((hold) => hold.key === 'sign-in')).toMatchObject({ reason: 'newer', heists: ['shared-list', 'barcode-scanning', 'quick-add'] });
  });

  it('holds every heist with a newer answer to a question no step says it decides, and a question asked since takes the plan back to a draft', async () => {
    const h = await fixture();
    const planId = h.agreedPlan(REPO, pantryPalAgreedDocument(), ['colours']);
    h.ledger.answerPlanQuestion(planId, 'colours', { answer: { kind: 'text', text: 'Green, not blue' }, cardRevision: 1 });
    expect(await h.approve(planId, ['shared-list'])).toMatchObject({
      status: 409,
      body: { error: 'build_held', detail: 'Your answer to “What about colours?” is newer than this version. No step of How it works says what it changes, so it holds every heist until Margo writes the Blueprint again.' },
    });
    // A question that waits never meets an agreed version: asking one takes
    // the Blueprint back to a draft first, which is not approved.
    expect(() => h.ledger.askPlanQuestions(planId, [{ key: 'fonts', kind: 'open', question: 'Which fonts?', context: 'One line is enough.' }])).toThrow(expect.objectContaining({ code: 'blueprint_agreed' }));
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });
});

describe('the size of a plan heist\'s briefing', () => {
  it('fits every briefing of the largest plan the Blueprint allows in its own limit, and says before the press that it goes in two approvals', async () => {
    const h = await fixture();
    const largest = largestBuildDocument();
    const planId = h.agreedPlan(REPO, largest);
    const keys = ((largest['build'] as { heists: { key: string }[] }).heists).map((heist) => heist.key);
    expect((await h.buildView(planId) as unknown as { limits: unknown[] }).limits).toEqual([
      { kind: 'approval', heists: [], words: 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.' },
    ]);
    // Ticked all at once, it is refused in the owner's words, and nothing is
    // handed over.
    expect(await h.approve(planId, keys)).toMatchObject({
      status: 413, body: { error: 'build_too_large', detail: 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.' },
    });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    // In two approvals, the first half first: each waits on earlier heists.
    expect((await h.approve(planId, keys.slice(0, 15))).status).toBe(200);
    expect((await h.approve(planId, keys.slice(15))).status).toBe(200);
    const entries = h.ledger.listPipelineEntries();
    expect(entries).toHaveLength(keys.length + 1);
    const sizes = entries.map((entry) => Buffer.byteLength(entry.briefing));
    expect(Math.max(...sizes)).toBeLessThanOrEqual(PLAN_BRIEFING_MAX_BYTES);
    // Each heist's slice: its twelve requirements and How it is built, at
    // their longest.
    const one = JSON.parse(entries.find((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === 'heist-30')!.briefing) as { plan: { requirements: unknown[]; architecture: string } };
    expect(one.plan.requirements).toHaveLength(12);
    expect(one.plan.architecture).toHaveLength(BLUEPRINT_SECTION_MAX_CHARS);
  });

  it('measures the approval of the heists that fit with one over its own limit standing in for it, so the heists after it are measured too (#721)', async () => {
    const h = await fixture();
    // Shared list builds eleven more requirements, and 26 more steps build
    // them, in words of three bytes a letter: they reach its briefing only,
    // and take it over its own limit. How reaches every briefing.
    const extra = Array.from({ length: 11 }, (_, index) => ({ id: `R${index + 5}`, text: '棚'.repeat(500) }));
    const more = Array.from({ length: 26 }, (_, index) => ({
      id: `more-${index + 1}`, icon: 'list', lane: 'app', kind: 'step', title: `More ${index + 1}`, sub: '棚'.repeat(60), what: '棚'.repeat(600),
      next: index === 25 ? 'server' : `more-${index + 2}`, requirements: [extra[index % extra.length]!.id],
    }));
    const doc = pantryPalAgreedDocument() as { sections: Record<string, unknown>; requirements: readonly unknown[]; flow: { steps: readonly Record<string, unknown>[] }; build: { heists: readonly Record<string, unknown>[] } };
    const planId = h.agreedPlan(REPO, {
      ...doc,
      sections: { ...doc.sections, how: '計'.repeat(BLUEPRINT_SECTION_MAX_CHARS) },
      requirements: [...doc.requirements, ...extra],
      flow: { ...doc.flow, steps: doc.flow.steps.flatMap((step) => (step['id'] === 'save' ? [{ ...step, next: 'more-1' }, ...more] : [step])) },
      build: { ...doc.build, heists: doc.build.heists.map((heist) => (heist['key'] === 'shared-list' ? { ...heist, goal: '棚'.repeat(1_000), verify: '棚'.repeat(1_000), covers: [...(heist['covers'] as string[]), ...extra.map((requirement) => requirement.id)] } : heist)) },
    });
    // Quick add and Live updates wait on it and fit: the approval of all
    // that fits is measured with Shared list standing in, and it fits too.
    expect((await h.buildView(planId)).limits).toEqual([
      { kind: 'heist', heists: ['shared-list'], words: '“Shared list” carries too much of the plan for one minion: split it into smaller heists, or shorten what it builds on.' },
    ]);
    expect(await h.approve(planId, ['shared-list', 'barcode-scanning'])).toMatchObject({ status: 409, body: { error: 'build_held', limits: [expect.objectContaining({ kind: 'heist', heists: ['shared-list'] })] } });
    expect((await h.approve(planId, ['barcode-scanning'])).status).toBe(200);
  });

  it('measures an approval as intake does: a byte under its limit goes through, a byte over is refused, and the view says so before the press (#721)', async () => {
    const h = await fixture();
    const largest = largestBuildDocument() as { sections: Record<string, unknown>; build: { heists: { key: string }[] } };
    const keys = largest.build.heists.map((heist) => heist.key);
    // Thirty heists at their longest, How a little shorter (it reaches every
    // briefing), and "who", which only the copy carries, a byte a letter.
    const how = largest.sections['how'] as string;
    const sized = (shorter: number, who: number): Record<string, unknown> =>
      ({ ...largest, sections: { ...largest.sections, today: null, how: how.slice(0, how.length - shorter), who: 'A'.repeat(who) } });
    const under = h.agreedPlan(REPO, sized(0, 1));
    const over = h.agreedPlan(REPO, sized(0, 1));
    // The edge, found with intake's own freezeDecision on the plan as the
    // press will read it: the longest "who" whose approval intake takes.
    const fits = (shorter: number, who: number): boolean => {
      const source = { ...h.ledger.planBuildSource(under, 1), document: parseBlueprintDocument(sized(shorter, who), { previous: null, cards: [] }) };
      const capture = planBuildCapture(source);
      const plan = validatePlan(planBuildIntakePlan(source, capture), capture);
      const requestId = `v2-${'0'.repeat(16)}`;
      const intakeId = planIntakeId(under, requestId);
      const zero = '0'.repeat(64);
      const proposal = { schemaVersion: 1 as const, executable: false as const, projectKey: zero, repoPath: h.repoPath, intakeId, requestId, previousRequestId: null, workflow: h.intake.workflow(), ...capture, plan, revisionId: zero };
      try {
        freezeDecision(proposal, { repoPath: h.repoPath, intakeId, requestId, revisionId: zero, expectedToken: zero, selected: plan.heists.map((heist) => heist.id) }, 'approved', new Map());
        return true;
      } catch (error) {
        if (error instanceof IntakeError && error.code === 'intake_output_bounds') return false;
        throw error;
      }
    };
    /** The edge between `fail` and `pass` of a test that passes up to it. */
    const edge = (pass: number, fail: number, test: (value: number) => boolean): number => {
      expect([test(pass), test(fail)]).toEqual([true, false]);
      while (Math.abs(fail - pass) > 1) {
        const middle = Math.floor((pass + fail) / 2);
        if (test(middle)) pass = middle; else fail = middle;
      }
      return pass;
    };
    // The least How is shortened by, then the most "who" adds.
    const shorter = edge(2_000, 0, (value) => fits(value, 1));
    const who = edge(1, 200, (value) => fits(shorter, value));
    h.ledger.recordPlanBlueprint(under, { document: sized(shorter, who) });
    h.ledger.recordPlanBlueprint(over, { document: sized(shorter, who + 1) });
    const limitsOf = async (planId: string): Promise<unknown> => (await h.buildView(planId))['limits'];
    expect([await limitsOf(under), await limitsOf(over)]).toEqual([[], [{ kind: 'approval', heists: [], words: 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.' }]]);
    expect(await h.approve(over, keys)).toMatchObject({ status: 413, body: { error: 'build_too_large', detail: 'Together the heists carry more of the plan than GC hands over in one approval: approve them in parts.' } });
    expect((await h.approve(under, keys)).status).toBe(200);
    expect(liveEntries(h).size).toBe(keys.length + 1);
  });

  it('holds only the copy when the Blueprint is too long for it, in words that name nothing else, and hands the heists over without it (#721)', async () => {
    const h = await fixture();
    const wide = '中'.repeat(BLUEPRINT_SECTION_MAX_CHARS);
    const planId = h.agreedPlan(REPO, {
      shape: 'agreed', sections: { what: wide, who: 'A test.', done: wide, scope: 'All.', today: null, how: wide },
      requirements: [{ id: 'R1', text: 'One thing.', dropped: false }], assumptions: [], ideas: [], flow: null,
      build: { heists: [{ key: 'one', title: 'One', goal: 'Do it.', verify: 'It is done.', covers: ['R1'], after: [], because: null }] },
    });
    const words = 'The Blueprint is too long to put in the repository as one file: shorten it.';
    expect((await h.buildView(planId))['limits']).toEqual([{ kind: 'blueprint', heists: [], words }]);
    expect(await h.approve(planId, ['one'])).toMatchObject({ status: 409, body: { error: 'build_held', detail: `${words} Untick the copy to approve without it.` } });
    expect((await h.approve(planId, ['one'], { blueprintFile: false })).body['approval']).toMatchObject({ selected: ['one'], blueprintFile: false });
  });

  it('refuses in plain words a heist whose slice does not fit, and the Blueprint heist when the Blueprint does not', () => {
    const doc = (how: string, today: string | null, what = 'Big.', done = 'It is refused.'): BlueprintDocument => ({
      shape: 'agreed',
      sections: { what, who: 'A test.', done, scope: 'All.', today, how },
      requirements: [{ id: 'R1', text: 'One thing.', dropped: false }],
      assumptions: [], ideas: [], flow: null,
      build: { heists: [{ key: 'one', title: 'One', goal: 'Do it.', verify: 'It is done.', covers: ['R1'], after: [], because: null }] },
    });
    // Three bytes in UTF-8 for each unit the section limits count.
    const wide = (count: number): string => '中'.repeat(count);
    const briefing = (document: BlueprintDocument, heist: string): string => {
      const source: PlanBuildSource = { planId: 'plan-big', planName: 'Big', revision: 1, document, decisions: [], setUp: false };
      const capture = planBuildCapture(source);
      const plan = planBuildIntakePlan(source, capture);
      return planHeistBriefing({ proposal: { snapshots: capture.snapshots, workflow: { id: 'w', sha256: 'f'.repeat(64) } as never }, heist: plan.heists.find((item) => item.id === heist)!, sourcePolicy: 'policy', approval: {} });
    };
    const fits = doc(wide(BLUEPRINT_SECTION_MAX_CHARS), null);
    expect(Buffer.byteLength(briefing(fits, 'one'))).toBeLessThanOrEqual(PLAN_BRIEFING_MAX_BYTES);
    // The Blueprint heist carries the whole Blueprint (but "today"): three
    // long sections of wide characters are more than one briefing holds.
    const tooWide = doc(wide(BLUEPRINT_SECTION_MAX_CHARS), null, wide(BLUEPRINT_SECTION_MAX_CHARS), wide(BLUEPRINT_SECTION_MAX_CHARS));
    expect(thrown(() => briefing(tooWide, BLUEPRINT_FILE_HEIST))).toMatchObject({
      code: 'intake_plan_briefing_bounds', status: 413,
      message: expect.stringMatching(/^The Blueprint is too long to hand to one minion as a file: it needs \d+ KiB, and one heist's briefing holds at most 160 KiB\. Ask Margo to shorten it\.$/u),
    });
  });
});

describe('a plan version as intake reads it', () => {
  const source = (document: Record<string, unknown>, revision = 1, answered = true, waiting: readonly Record<string, unknown>[] = []): PlanBuildSource => {
    const ledgerRoot = mkdtempSync(join(tmpdir(), 'gc-handoff-source-'));
    const db = new LedgerDb(ledgerRoot);
    const ledger = new LedgerApi(db.handle);
    cleanups.push(() => { db.close(); rmSync(ledgerRoot, { recursive: true, force: true }); });
    const plan = ledger.createPlan({ name: 'Pantry Pal' }, () => false);
    ledger.askPlanQuestions(plan.id, [
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
    ]);
    for (const key of answered ? ['data-storage', 'sign-in'] : []) ledger.answerPlanQuestion(plan.id, key, { answer: { kind: 'text', text: `Answer to ${key}` }, cardRevision: 1 });
    if (waiting.length > 0) ledger.askPlanQuestions(plan.id, waiting);
    for (let at = 1; at <= revision; at += 1) ledger.recordPlanBlueprint(plan.id, { document: at === revision ? document : { ...document, sections: { ...(document['sections'] as object), what: `Draft ${at}.` } } });
    return ledger.planBuildSource(plan.id, revision);
  };

  it('maps an unchanged heist to the same intake heist in every version, so its earlier hand-over still counts', () => {
    const one = source(pantryPalAgreedDocument());
    const heists = [...(PANTRY_BUILD['heists'] as Record<string, unknown>[])];
    heists[4] = { ...heists[4], verify: 'Offline, a tick stays; online again, both phones show it.' };
    const two = source({ ...pantryPalAgreedDocument(), build: { heists } }, 2);
    const plan = (from: PlanBuildSource) => new Map(planBuildIntakePlan(from, planBuildCapture(from)).heists.map((heist) => [heist.id, JSON.stringify(heist)]));
    const before = plan(one);
    const after = plan(two);
    for (const key of ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates']) expect(after.get(key)).toBe(before.get(key));
    expect(after.get('offline-ticks')).not.toBe(before.get('offline-ticks'));
    // Every live requirement is the inventory, and every one is mapped.
    const capture = planBuildCapture(one);
    expect(capture.requirements.map((requirement) => requirement.id)).toEqual(['R1', 'R2', 'R3', 'R4']);
    expect(capture.snapshots.every((snapshot) => snapshot.kind === 'plan' && snapshot.raw === JSON.stringify(JSON.parse(snapshot.raw)))).toBe(true);
    expect(planBuildIntakePlan(one, capture).unmapped).toEqual([]);
  });

  it('never hands over a dashed step as settled', () => {
    const drafting = source(pantryPalDocument(), 1, false);
    const capture = planBuildCapture({ ...drafting, document: { ...drafting.document, build: { heists: [{ key: 'add', title: 'Add', goal: 'Add things.', verify: 'Things are added.', covers: ['R1', 'R2', 'R3', 'R4'], after: [], because: null }] } } });
    const heist = { id: 'add', title: 'Add' } as Heist;
    expect(thrown(() => planHeistBriefing({ proposal: { snapshots: capture.snapshots, workflow: {} as never }, heist, sourcePolicy: 'policy', approval: {} }))).toMatchObject({
      name: 'IntakeError', code: 'intake_invalid_plan', status: 409,
      message: 'the step "You add oat milk" still waits on the owner\'s answer, so no heist that builds it can be handed over',
    });
  });

  it('makes no slice for a heist a draft\'s dashed step holds, keeps every other heist\'s identity byte for byte, and still refuses its hand-over (#787)', () => {
    // Pantry Pal agreed, as GC gives its identities today: a hand-over
    // recorded with one of these reads as handed over by it.
    const pinned: Readonly<Record<string, string>> = {
      'shared-list': 'cda8d691178dfe9275f5d770acd5e9cf1d2ddfe1982400789ca881b39534fed8',
      'barcode-scanning': '85f939a3e340e9b7c5441e303431d72bcff655e64d44be99d2b1547303951ccd',
      'quick-add': 'db88764d69f79a80db0f730b8156c565a195f0e1f033edafa59aac926ac1cf4c',
      'live-updates': '32c01c1877a554f296a333d903a2c156a5c80ed7e74a138b255276e17c4a7e1f',
      'offline-ticks': '6a8a77d5e06fcbc9cb85751efe1021182206c155747d34b0cd7eb112c0b08607',
      [BLUEPRINT_FILE_HEIST]: '7072d96ac05587c48dbd09a9f85de18e7a3bab153de26d0623a23b31e157660c',
    };
    const agreed: PlanBuildSource = { ...source(pantryPalAgreedDocument()), planId: 'plan-787' };
    expect(Object.fromEntries(planVersionIdentities(agreed))).toEqual(pinned);
    expect(dashedHeistSteps(agreed.document).size).toBe(0);

    // A draft dashes the step Offline ticks builds: it has no identity, so
    // it never reads as handed over as it is; every other heist keeps its own.
    const draft: PlanBuildSource = { ...source(dashedOn(pantryPalAgreedDocument()), 1, true, [COLOURS]), planId: 'plan-787' };
    expect([...dashedHeistSteps(draft.document)]).toEqual([['offline-ticks', [{ id: 'hold', title: 'Their phone keeps the tick', unsure: 'colours' }]]]);
    const identities = planVersionIdentities(draft);
    expect(identities.has('offline-ticks')).toBe(false);
    const kept = (entries: Iterable<readonly [string, string]>): Record<string, string> =>
      Object.fromEntries([...entries].filter(([key]) => key !== 'offline-ticks' && key !== BLUEPRINT_FILE_HEIST));
    expect(kept(identities)).toEqual(kept(Object.entries(pinned)));
    // Its limits measure the rest and say nothing of it (in a repository
    // the plan has: no set-up heist to ask for).
    expect(approvalLimits({ ...draft, setUp: false }, { workflow: {} as never, repoPath: null })).toEqual([]);
    // The hand-over still refuses it: its briefing is never made.
    const capture = planBuildCapture(draft);
    const heist = planBuildIntakePlan(draft, capture).heists.find((entry) => entry.id === 'offline-ticks')!;
    expect(thrown(() => planHeistBriefing({ proposal: { snapshots: capture.snapshots, workflow: {} as never }, heist, sourcePolicy: 'policy', approval: {} }))).toMatchObject({
      name: 'IntakeError', code: 'intake_invalid_plan', status: 409, message: DASHED_WORDS,
    });
  });

  it('names the Blueprint\'s file from the plan\'s name and a piece of its id, so two plans never share one', () => {
    expect(blueprintFilePath('Pantry Pal', 'plan-0123456789ab')).toBe('.gru-command/plans/pantry-pal-01234567.md');
    expect(blueprintFilePath('PANTRY  pal!', 'plan-fedcba987654')).toBe('.gru-command/plans/pantry-pal-fedcba98.md');
    expect(blueprintFilePath('Crème brûlée & co!', 'plan-1')).toBe('.gru-command/plans/creme-brulee-co-1.md');
    expect(blueprintFilePath('../../etc', 'plan-1')).toBe('.gru-command/plans/etc-1.md');
    expect(blueprintFilePath('???', 'plan-1')).toBe('.gru-command/plans/plan-1.md');
    // A long name is kept to 64 characters of slug, not cut shorter.
    expect(blueprintFilePath('A shopping list for the whole household', 'plan-1')).toBe('.gru-command/plans/a-shopping-list-for-the-whole-household-1.md');
    expect(blueprintFilePath('x'.repeat(80), 'plan-1')).toBe(`.gru-command/plans/${'x'.repeat(64)}-1.md`);
    expect(buildPlanSha256({ heists: [] })).toMatch(/^[0-9a-f]{64}$/u);
  });
});


describe('who approved, and that everyone sees it', () => {
  it('takes an approval only from the Plan page, and shows each one as a FEED row and a line in the plan\'s conversation', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const view = await h.buildView(planId);
    const body = { revision: view.revision, sha256: view.sha256, selected: ['shared-list'], blueprintFile: true };
    for (const surface of [{}, { surface: 'chat' }, { surface: null }]) {
      expect(await h.call('POST', `/api/plans/${planId}/build/approve`, { ...body, ...surface })).toMatchObject({
        status: 403, body: { error: 'build_owner_only', detail: 'Only the owner approves a build plan, on the Plan page. Tell them it is ready.' },
      });
    }
    expect([h.ledger.listPipelineEntries(), h.feed]).toEqual([[], []]);
    const reply = await h.approve(planId, ['shared-list', 'barcode-scanning', 'quick-add']);
    const words = 'The build plan for Pantry Pal was approved. GC queued 3 heists: 2 can start now, 1 waits for others. A copy of the plan goes into the repository.';
    expect([reply.status, reply.body['words']]).toEqual([200, words]);
    expect(h.feed).toEqual([{ id: `plan-build-approved-${planId}-${(reply.body['approval'] as { approvalId: string }).approvalId}`, title: words }]);
    expect(h.ledger.listPlanMessages(planId).filter((message) => message.author === 'notice').map((message) => message.body)).toEqual([words]);
    // Sent again, it is the same approval: no second row.
    expect((await h.approve(planId, ['shared-list', 'barcode-scanning', 'quick-add'])).body['again']).toBe(true);
    expect(h.feed).toHaveLength(1);
  });

  it('hands a plan over only through the Plan page: intake refuses a plan\'s proposal, and a decision made around it under the plan\'s id counts for nothing (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const source = h.ledger.planBuildSource(planId, 1);
    const requestId = `v1-${'0'.repeat(16)}`;
    const intakeId = planIntakeId(planId, requestId);
    const proposal = await h.intake.previewPlan({ repoPath: h.repoPath, intakeId, requestId, source: { kind: 'plan', planId, revision: 1 }, plan: planBuildIntakePlan(source, planBuildCapture(source)) });
    expect(thrown(() => h.approval.review({ repoPath: h.repoPath, intakeId, requestId, revisionId: proposal.revisionId, expectedToken: null }))).toMatchObject({ code: 'intake_plan_source', status: 409 });
    // A spec approved under an approval's id of the plan is not the plan's:
    // the build reads only what the Plan page recorded.
    const sneakId = planIntakeId(planId, 'v1-1111111111111111');
    writeFileSync(join(h.repoPath, 'spec.md'), '# Spec\nA list.\n');
    const first = await h.intake.preview({ repoPath: h.repoPath, intakeId: sneakId, requestId: 'r1', source: { kind: 'spec', document: { path: 'spec.md' } } });
    const sneaked = await h.intake.revise({ repoPath: h.repoPath, intakeId: sneakId, requestId: 'r2', previousRequestId: 'r1', revisionId: first.revisionId, plan: resolvedIntakePlan(first) });
    const step = { repoPath: h.repoPath, intakeId: sneakId, requestId: 'r2', revisionId: sneaked.revisionId };
    const head = h.approval.review({ ...step, expectedToken: null });
    h.approval.approve({ ...step, expectedToken: head.review!.token, selected: sneaked.plan.heists.map((heist) => heist.id) });
    const view = await h.buildView(planId) as unknown as { heists: { handover: string }[]; approvals: unknown[] };
    expect([view.heists.every((heist) => heist.handover === 'new'), view.approvals]).toEqual([true, []]);
    expect((await h.approve(planId, ALL)).status).toBe(200);
    expect(liveEntries(h).size).toBe(ALL.length + 1 + sneaked.plan.heists.length);
  });
});

describe('the repository\'s copy of the plan', () => {
  it('leaves out notes on answers, parked ideas, dropped requirements and today; names its path before the press; and can be left out', async () => {
    const h = await fixture();
    const document = {
      ...pantryPalAgreedDocument(),
      sections: { ...(pantryPalAgreedDocument()['sections'] as Record<string, unknown>), today: 'A paper list on the fridge.' },
      requirements: [...(pantryPalAgreedDocument()['requirements'] as Record<string, unknown>[]), { id: 'R5', text: 'Recipes suggest what to buy.', dropped: true }],
      ideas: [{ key: 'recipes', text: 'Suggest recipes from the list.' }],
    };
    const planId = h.agreedPlan(REPO, document);
    h.ledger.answerPlanQuestion(planId, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, note: 'My partner forgets passwords.', cardRevision: 1 });
    h.ledger.recordPlanBlueprint(planId, { document });
    const view = await h.buildView(planId) as unknown as { revision: number; blueprintFile: { path: string; current: boolean } };
    expect(view.blueprintFile).toEqual({ path: blueprintFilePath('Pantry Pal', planId), current: false });
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const markdown = (briefingOf(h, BLUEPRINT_FILE_HEIST).plan['blueprintFile'] as { markdown: string }).markdown;
    for (const left of ['My partner forgets passwords.', 'Suggest recipes from the list.', 'Recipes suggest what to buy.', 'A paper list on the fridge.']) expect(markdown).not.toContain(left);
    expect(markdown).toContain('An emailed link, no password');
    // The note still reaches the heists its answer decides, for the work only.
    expect(briefingOf(h, 'quick-add').plan['decisions']).toContainEqual({ question: 'How should you sign in?', answer: 'An emailed link, no password', note: 'My partner forgets passwords.' });
    expect(PLAN_POLICY).toContain('A note the owner wrote on an answer is for this work only: never copy it into code, commits, pull requests or documents.');
    // The copy left out: no entry, and the approval says so.
    const other = h.agreedPlan();
    const without = await h.approve(other, ['shared-list'], { blueprintFile: false });
    expect([without.status, (without.body['approval'] as { blueprintFile: boolean }).blueprintFile]).toEqual([200, false]);
    expect(h.ledger.listPipelineEntries().filter((entry) => entry.title === 'Put the Blueprint in the repository')).toHaveLength(1);
  });

  it('quotes picture titles and descriptions as escaped data in the copy and the briefings, and never passes a drawing\'s reads (review L6)', async () => {
    const h = await fixture();
    const plan = h.ledger.createPlan({ name: 'Pantry Pal', repo: REPO }, (name) => name === REPO);
    const overviewTitle = 'Screen [x](https://evil.test/one) <img src=x onerror=alert(1)> `now`';
    const overviewDescription = 'Shows <b>this</b> & [that](https://evil.test/two) `run`';
    const chosenTitle = 'Tiles [pick](https://evil.test/tiles) <b>bold</b>';
    const chosenDescription = 'The <i>agreed</i> layout `x`';
    h.ledger.beginPlannerTurn(plan.id);
    const addPicture = (key: string, title: string, description: string, reads: readonly string[], at: number): void => {
      h.ledger.addPlanPicture(plan.id, key, { kind: 'picture', mediaType: 'image/png', title, description, reads, width: null, height: null, bytes: 10 },
        () => ({ file: `p-00000000-0000-4000-8000-00000000000${at}.png`, sha256: String(at).repeat(64) }));
    };
    addPicture('overview', overviewTitle, overviewDescription, ['Hidden words the minion must not hear'], 1);
    addPicture('chosen', chosenTitle, chosenDescription, ['Hidden chosen words'], 2);
    addPicture('other', 'Unchosen [layout](https://evil.test/other)', 'Never agreed', ['Hidden other words'], 3);
    h.ledger.endPlannerTurn(plan.id);
    h.ledger.askPlanQuestions(plan.id, [
      {
        key: 'layout', kind: 'options', question: 'How should the list look?', context: 'Two ways to show the pantry.', pictures: ['overview'],
        options: [
          { id: 'list', label: 'A list', consequence: 'One item a row.', pictures: ['other'] },
          { id: 'tiles', label: 'A grid', consequence: 'Pictures of each item.', pictures: ['chosen'] },
        ],
        recommendedOption: 'tiles', recommendation: 'Tiles show more at once.',
      },
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
    ]);
    h.ledger.answerPlanQuestion(plan.id, 'layout', { answer: { kind: 'option', optionId: 'tiles' }, cardRevision: 1 });
    h.ledger.answerPlanQuestion(plan.id, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
    h.ledger.answerPlanQuestion(plan.id, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
    h.ledger.recordPlanBlueprint(plan.id, { document: { ...pantryPalAgreedDocument(), pictures: { what: ['overview'] } } });
    expect((await h.approve(plan.id, ALL)).status).toBe(200);
    const pictureLine = (title: string, description: string): string => `Picture: **${markdownLiteral(title)}**: ${markdownLiteral(description)}`;
    const file = briefingOf(h, BLUEPRINT_FILE_HEIST);
    const markdown = (file.plan['blueprintFile'] as { readonly markdown: string }).markdown;
    expect(markdown).toContain(pictureLine(overviewTitle, overviewDescription));
    expect(markdown).toContain(pictureLine(chosenTitle, chosenDescription));
    expect(markdown).not.toContain('Unchosen');
    expect(markdown).not.toContain(overviewTitle);
    expect(markdown).not.toContain(chosenTitle);
    expect(markdown).not.toContain('<img src=x onerror=alert(1)>');
    expect(markdown).not.toContain('[x](https://evil.test/one)');
    expect(markdown).not.toContain('`now`');
    expect(JSON.stringify(file)).not.toContain('Hidden words the minion must not hear');
    const quick = briefingOf(h, 'quick-add');
    expect(quick.plan['pictures']).toEqual([
      { section: 'what', key: 'overview', version: 1, title: overviewTitle, description: overviewDescription },
    ]);
    expect(quick.plan['decisions']).toContainEqual({
      question: 'How should the list look?', answer: 'A grid', note: null,
      pictures: [
        { key: 'overview', version: 1, title: overviewTitle, description: overviewDescription },
        { key: 'chosen', version: 1, title: chosenTitle, description: chosenDescription },
      ],
    });
    const briefing = JSON.stringify(quick);
    expect(briefing).toContain(JSON.stringify(overviewTitle));
    expect(briefing).toContain(JSON.stringify(chosenDescription));
    expect(briefing).not.toContain('Unchosen');
    for (const hidden of ['Hidden words the minion must not hear', 'Hidden chosen words', 'Hidden other words']) expect(briefing).not.toContain(hidden);
    expect(quick.provenance.snapshots.map((snapshot) => snapshot['id'])).toContain('section-pictures');
  });
});

describe('a heist quotes the plan as the plan\'s', () => {
  it('gives the plan\'s words as the plan\'s in goal, acceptance, verification and reasons, never as GC\'s clarification, and GC\'s own check apart', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const heist = briefingOf(h, 'quick-add').heist;
    const quick = (PANTRY_BUILD['heists'] as { key: string; goal: string; verify: string; because: string }[]).find((item) => item.key === 'quick-add')!;
    expect(heist.goal).toMatchObject({ text: quick.goal, clarification: false });
    expect(heist.acceptance).toEqual([expect.objectContaining({ text: quick.verify, clarification: false })]);
    expect(heist.verification).toEqual([
      { text: 'Show that this heist\'s acceptance holds, with tests in the repository\'s own language and tools where it has any; otherwise show what you checked.', traces: [], clarification: true },
      expect.objectContaining({ text: quick.verify, clarification: false }),
    ]);
    expect(heist.dependencies.map((dependency) => [dependency.text, dependency.clarification])).toEqual([[quick.because, false], [quick.because, false]]);
    // No sentence of GC's carries the plan's text.
    for (const statement of [...heist.exclusions, heist.splitMergeRationale, heist.verification[0]!]) expect(statement.text).not.toContain(quick.goal);
    expect(PLAN_POLICY).toContain('The heist\'s goal, scope, acceptance, verification and dependencies quote the plan\'s own words');
  });
});

describe('what the owner approved last is what GC builds, each heist once', () => {
  it('refuses an older approval sent after a newer one', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const v1 = await h.buildView(planId);
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('barcode-scanning', (heist) => ({ ...heist, goal: 'A scan finds the name.' })) }));
    expect((await h.approve(planId, ['barcode-scanning'])).status).toBe(200);
    const old = { surface: 'plan-room', revision: v1.revision, sha256: v1.sha256, selected: ['barcode-scanning'], blueprintFile: true };
    expect(await h.call('POST', `/api/plans/${planId}/build/approve`, old)).toMatchObject({
      status: 409, body: { error: 'build_stale', detail: 'You approved a newer version of this plan since. Open it again.' },
    });
    expect(liveEntries(h).get('barcode-scanning')!.id).toBe(entriesByHeist(h).get('barcode-scanning')!.id);
  });

  it('keeps of each approval only what the next one needs: an intake id of its own, one hand-over per heist, and a view that reads no more after many approvals (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const reads = async (): Promise<number> => {
      const entry = vi.spyOn(h.pipeline, 'entry');
      await h.buildView(planId);
      const count = entry.mock.calls.length;
      entry.mockRestore();
      return count;
    };
    const change = (round: number): void => writeVersion(h, planId, (doc) => ({ ...doc, build: heistsWith('quick-add', (heist) => ({ ...heist, goal: `One scan adds it to the shared list, take ${round}.` })) }));
    change(1);
    expect((await h.approve(planId, ['quick-add'])).status).toBe(200);
    const early = await reads();
    for (let round = 2; round <= 6; round += 1) {
      change(round);
      expect((await h.approve(planId, ['quick-add'])).status).toBe(200);
    }
    expect(await reads()).toBe(early);
    // Each approval's records sit under its own intake id, none under the
    // plan's, so no history fills intake's bound on one id.
    const approvals = h.ledger.listPlanBuildApprovals(planId);
    expect(approvals).toHaveLength(7);
    expect(h.ledger.listApprovedIntakeReviews(h.repoPath, planId)).toEqual([]);
    const records = h.db.handle.prepare('SELECT intake_id AS id, COUNT(*) AS count FROM intake_reviews GROUP BY intake_id ORDER BY intake_id').all() as { id: string; count: number }[];
    expect(records).toEqual(approvals.map((approval) => ({ id: planIntakeId(planId, approval.approvalId), count: 2 })).sort((left, right) => left.id.localeCompare(right.id)));
    // The plan keeps one hand-over per heist, the copy's included.
    expect(h.ledger.planBuildState(planId)!.handOvers.map((item) => item.key).sort()).toEqual([...ALL, BLUEPRINT_FILE_HEIST].sort());
    // A heist the plan dropped whose entry failed is not kept either.
    setState(h, entriesByHeist(h).get('offline-ticks')!.id, 'failed');
    writeVersion(h, planId, (doc) => ({ ...doc, build: { heists: ((doc['build'] as Record<string, unknown>)['heists'] as Record<string, unknown>[]).map((heist) => (heist['key'] === 'offline-ticks' ? { ...heist, key: 'offline' } : heist)) } }));
    expect((await h.approve(planId, [])).status).toBe(200);
    expect(h.ledger.planBuildState(planId)!.handOvers.map((item) => item.key).sort()).toEqual([...ALL.filter((key) => key !== 'offline-ticks'), BLUEPRINT_FILE_HEIST].sort());
  });

  it('lists the newest 20 approvals, oldest first, and records one only after the newest (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    let after: string | null = null;
    for (let index = 1; index <= 22; index += 1) {
      const approvalId = `v1-${index.toString(16).padStart(16, '0')}`;
      h.ledger.recordPlanBuildApproval({ approvalId, planId, revision: 1, sha256: '0'.repeat(64), selected: [], moved: [], cancelled: [], blueprintFile: false, repo: REPO, after, handOvers: [] });
      after = approvalId;
    }
    const listed = h.ledger.listPlanBuildApprovals(planId);
    expect([listed.length, listed[0]!.approvalId, listed.at(-1)!.approvalId, h.ledger.planBuildState(planId)!.approval.approvalId]).toEqual([20, `v1-${(3).toString(16).padStart(16, '0')}`, after, after]);
    expect(thrown(() => h.ledger.recordPlanBuildApproval({ approvalId: 'v1-ffffffffffffffff', planId, revision: 1, sha256: '0'.repeat(64), selected: [], moved: [], cancelled: [], blueprintFile: false, repo: REPO, after: listed[0]!.approvalId, handOvers: [] })))
      .toMatchObject({ code: 'build_approved_since' });
  });

  it('hands over again a heist whose job was binned, as one that failed (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'])).status).toBe(200);
    const shared = entriesByHeist(h).get('shared-list')!;
    // Its minion started, and the owner binned the job.
    h.ledger.addJob({ id: 'shared-list-job', repo: REPO, title: 'Shared list', briefing: shared.briefing });
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = 'shared-list-job' WHERE id = ?").run(shared.id);
    h.ledger.setJobStatus('shared-list-job', 'binned');
    const view = await h.buildView(planId) as unknown as { heists: { key: string; handover: string; entry: { job: string | null } | null }[] };
    expect(view.heists[0]).toMatchObject({ key: 'shared-list', handover: 'failed', entry: { job: 'binned' } });
    const again = await h.approve(planId, ['shared-list']);
    expect([again.status, again.body['words']]).toEqual([200, 'The build plan for Pantry Pal was approved. GC queued 1 heist: it can start now. Shared list goes again: the earlier hand-over failed or was cancelled.']);
  });

  it('refuses to move a heist that changed onto what an approval hands over again: it must be ticked too (#721)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const goal = (key: string, text: string) => (heist: Record<string, unknown>): Record<string, unknown> => (heist['key'] === key ? { ...heist, goal: text } : heist);
    writeVersion(h, planId, (doc) => ({ ...doc, build: { heists: (PANTRY_BUILD['heists'] as Record<string, unknown>[]).map(goal('shared-list', 'One list both phones open.')).map(goal('live-updates', 'Changes show on the other phone in seconds.')) } }));
    expect(await h.approve(planId, ['shared-list'])).toMatchObject({
      status: 409, body: { error: 'build_selection', detail: 'Live updates waits on Shared list, which this approval hands over again: tick Live updates too, so it waits on what the plan says now.', heists: ['live-updates'] },
    });
    const both = await h.approve(planId, ['shared-list', 'live-updates']);
    expect([both.status, both.body['approval']]).toMatchObject([200, { selected: ['shared-list', 'live-updates'], moved: ['quick-add', 'offline-ticks'] }]);
  });

  it('moves the heists that waited on a failed heist onto its new entry; the same approval sent again hands over only what failed', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list', 'live-updates'])).status).toBe(200);
    const first = entriesByHeist(h);
    setState(h, first.get('shared-list')!.id, 'failed');
    const view = await h.buildView(planId) as unknown as { heists: { key: string; handover: string; moves: string[] }[] };
    expect(view.heists.slice(0, 1)).toEqual([expect.objectContaining({ key: 'shared-list', handover: 'failed', moves: ['live-updates'] })]);
    // The same ticks again: Shared list goes again, Live updates moves onto it.
    const again = await h.approve(planId, ['shared-list', 'live-updates']);
    expect([again.status, again.body['again'], again.body['words']]).toEqual([200, false,
      'The build plan for Pantry Pal was approved. GC queued 2 heists: 1 can start now, 1 waits for others. Shared list goes again: the earlier hand-over failed or was cancelled. Live updates replaces the one handed over before, which had not started.']);
    expect(again.body['approval']).toMatchObject({ selected: ['shared-list'], moved: ['live-updates'], cancelled: ['live-updates'] });
    const live = liveEntries(h);
    expect(live.get('live-updates')!.prerequisites.map((item) => item.id)).toEqual([live.get('shared-list')!.id]);
    expect(h.pipeline.entry(first.get('live-updates')!.id)?.state).toBe('cancelled');
    // The plan keeps the new hand-overs only: the failed one is done with.
    expect(h.ledger.planBuildState(planId)!.handOvers.map((item) => item.entryId).sort()).toEqual([...liveEntries(h).values()].map((entry) => entry.id).sort());
  });

  it('cancels a heist the plan dropped before it started, leaves an unticked changed heist in its place, and refuses one that started meanwhile by name', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const first = entriesByHeist(h);
    // Version 2 renames Offline ticks' key (dropped, and a new heist) and
    // changes Quick add.
    writeVersion(h, planId, (doc) => ({ ...doc, build: { heists: (heistsWith('quick-add', (heist) => ({ ...heist, goal: 'One scan adds it to the shared list.' }))['heists'] as Record<string, unknown>[]).map((heist) => (heist['key'] === 'offline-ticks' ? { ...heist, key: 'offline' } : heist)) } }));
    const view = await h.buildView(planId) as unknown as { heists: { key: string; handover: string }[]; dropped: unknown[] };
    expect(view.heists.map((heist) => heist.handover)).toEqual(['handed-over', 'handed-over', 'changed', 'handed-over', 'new']);
    expect(view.dropped).toEqual([{ key: 'offline-ticks', title: 'Offline ticks', entryId: first.get('offline-ticks')!.id, started: false, moves: [], sameWork: [], takeOut: false }]);
    const reply = await h.approve(planId, ['offline']);
    expect([reply.status, reply.body['words']]).toEqual([200,
      'The build plan for Pantry Pal was approved. GC queued 1 heist: it waits for others. A copy of the plan goes into the repository. Offline ticks is no longer in the plan and was cancelled before it started.']);
    expect(h.pipeline.entry(first.get('offline-ticks')!.id)?.state).toBe('cancelled');
    // Quick add, changed and not ticked, keeps its place.
    expect(h.pipeline.entry(first.get('quick-add')!.id)?.state).toBe('waiting');
    // Ticked now, it is refused by name when GC starts it meanwhile, and
    // again before the preview while it is still starting.
    const preview = h.intake.previewPlan.bind(h.intake);
    const previews = vi.spyOn(h.intake, 'previewPlan').mockImplementationOnce(async (input) => {
      const proposal = await preview(input);
      setState(h, first.get('quick-add')!.id, 'admitting');
      return proposal;
    });
    const starting = { status: 409, body: { error: 'build_stale', detail: 'GC is starting Quick add right now: look again in a moment.', heists: ['quick-add'] } };
    expect(await h.approve(planId, ['quick-add'])).toMatchObject(starting);
    expect(await h.approve(planId, ['quick-add'])).toMatchObject(starting);
    expect(previews).toHaveBeenCalledTimes(1);
    expect((await h.buildView(planId) as unknown as { heists: { key: string; handover: string }[] }).heists[2]).toMatchObject({ key: 'quick-add', handover: 'started' });
    // The rest of the plan still goes meanwhile.
    writeVersion(h, planId, (doc) => ({ ...doc, build: { heists: (heistsWith('quick-add', (heist) => ({ ...heist, goal: 'One scan adds it to the shared list.' }))['heists'] as Record<string, unknown>[]).map((heist) => (heist['key'] === 'offline-ticks' ? { ...heist, key: 'offline' } : heist)) }, sections: { ...(doc['sections'] as Record<string, unknown>), what: 'A shared shopping list.' } }));
    expect((await h.approve(planId, [])).body['approval']).toMatchObject({ selected: [], blueprintFile: true });
    // A claim can go back to waiting: this one had no dispatch in flight, so
    // the pass after that approval put it back. Then it is replaced as usual.
    await h.pipeline.whenIdle();
    expect(h.pipeline.entry(first.get('quick-add')!.id)?.state).toBe('waiting');
    expect((await h.approve(planId, ['quick-add'])).body['cancelled']).toEqual([expect.objectContaining({ key: 'quick-add', entryId: first.get('quick-add')!.id })]);
  });

  it('compares the whole slice: a changed requirement changes its heist, and a change elsewhere refreshes only the copy, with no tick', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL)).status).toBe(200);
    const first = entriesByHeist(h);
    writeVersion(h, planId, (doc) => ({ ...doc, requirements: (doc['requirements'] as { id: string; text: string }[]).map((requirement) => (requirement.id === 'R1' ? { ...requirement, text: 'Both people see the same list, on any phone.' } : requirement)) }));
    expect((await h.buildView(planId) as unknown as { heists: { handover: string }[] }).heists.map((heist) => heist.handover)).toEqual(['changed', 'handed-over', 'handed-over', 'handed-over', 'handed-over']);
    h.ledger.recordPlanBlueprint(planId, { document: { ...pantryPalAgreedDocument(), sections: { ...(pantryPalAgreedDocument()['sections'] as Record<string, unknown>), what: 'A shared shopping list.' } } });
    const view = await h.buildView(planId) as unknown as { heists: { handover: string }[]; blueprintFile: { current: boolean } };
    expect([view.heists.every((heist) => heist.handover === 'handed-over'), view.blueprintFile.current]).toEqual([true, false]);
    const reply = await h.approve(planId, []);
    expect([reply.status, reply.body['approval']]).toMatchObject([200, { selected: [], moved: [], cancelled: [BLUEPRINT_FILE_HEIST], blueprintFile: true }]);
    expect(h.pipeline.entry(first.get(BLUEPRINT_FILE_HEIST)!.id)?.state).toBe('cancelled');
    expect([...liveEntries(h).keys()]).toHaveLength(ALL.length + 1);
  });

  it('answers two approvals at once in plain words: the same one twice is one approval, another one is overtaken', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const view = await h.buildView(planId);
    const body = (selected: string[]) => ({ surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected, blueprintFile: true });
    const [one, two] = await Promise.all([h.build.approve(planId, body(['shared-list'])), h.build.approve(planId, body(['shared-list']))]);
    expect([one.again, two.again, two.approval]).toEqual([false, true, one.approval]);
    expect(two.words).toBe('This approval of Pantry Pal went through already: nothing is handed over twice.');
    const both = await Promise.allSettled([h.build.approve(planId, body(['barcode-scanning'])), h.build.approve(planId, body(['live-updates']))]);
    expect(both[0]).toMatchObject({ status: 'fulfilled' });
    expect(both[1]).toMatchObject({ status: 'rejected', reason: { code: 'build_overtaken', message: 'Another approval of Pantry Pal went through a moment ago: read the plan again, then approve what is left.' } });
    expect(planEvents(h)).toBe(2);
  });

  it('refuses an archived plan', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    h.ledger.archivePlan(planId);
    expect(await h.approve(planId, ['shared-list'])).toMatchObject({ status: 409, body: { error: 'plan_archived' } });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
  });
});

describe('what is too large to hand over is said before the press', () => {
  it('holds the heists the answers push over the limit, in words Margo reads and can act on, and never cuts them', async () => {
    const h = await fixture();
    const plan = h.ledger.createPlan({ name: 'Pantry Pal', repo: REPO }, (name) => name === REPO);
    // Long answers no step names go to every heist.
    const keys = Array.from({ length: 24 }, (_, index) => `long-${index}`);
    h.ledger.askPlanQuestions(plan.id, [
      { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
      { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
    ]);
    h.ledger.answerPlanQuestion(plan.id, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
    h.ledger.answerPlanQuestion(plan.id, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
    // A deck holds a few open cards at a time.
    for (let at = 0; at < keys.length; at += 6) {
      const some = keys.slice(at, at + 6);
      h.ledger.askPlanQuestions(plan.id, some.map((key) => ({ key, kind: 'open', question: `What about ${key}?`, context: 'Say as much as you like.' })));
      for (const key of some) h.ledger.answerPlanQuestion(plan.id, key, { answer: { kind: 'text', text: '食'.repeat(2_000) }, note: '食'.repeat(1_000), cardRevision: 1 });
    }
    h.turn.thinking = plan.id;
    const written = await h.call('POST', `/api/plans/${plan.id}/blueprint`, { document: pantryPalAgreedDocument() });
    h.turn.thinking = null;
    const answers = { kind: 'answers', heists: ALL, words: 'The answers are too long for a minion to read whole: fold them into the Blueprint.' };
    // Margo hears it as she writes the Blueprint, and on her next turn.
    expect([written.status, written.body['buildLimits']]).toEqual([200, [answers]]);
    expect(h.build.limits(plan.id)).toEqual([answers]);
    expect((await h.buildView(plan.id) as unknown as { limits: unknown[] }).limits).toEqual([answers]);
    expect(await h.approve(plan.id, ['shared-list'])).toMatchObject({
      status: 409, body: { error: 'build_held', detail: expect.stringContaining('The answers are too long for a minion to read whole: fold them into the Blueprint.'), limits: [answers] },
    });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    // The copy alone still goes, whole.
    const copy = await h.approve(plan.id, []);
    expect(copy.status).toBe(200);
    expect((briefingOf(h, BLUEPRINT_FILE_HEIST).plan['blueprintFile'] as { markdown: string }).markdown).toContain('食'.repeat(2_000));
  });

  it('says a preview over intake\'s bounds in the owner\'s words', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    vi.spyOn(h.intake, 'previewPlan').mockRejectedValueOnce(new IntakeError('intake_aggregate_bounds', 'capture exceeds 1 MiB', 413));
    expect(await h.approve(planId, ['shared-list'])).toMatchObject({
      status: 413, body: { error: 'build_too_large', detail: 'Pantry Pal\'s plan is too large to hand to the minions in one piece: ask Margo to shorten the Blueprint.' },
    });
  });
});


describe('changes after building started (#693 step 6)', () => {
  const entriesFor = (h: Fixture, key: string): readonly { readonly id: string; readonly state: string; readonly briefing: string; readonly prerequisites: readonly { readonly id: string; readonly milestone: string }[] }[] =>
    h.ledger.listPipelineEntries().filter((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === key);
  const start = (h: Fixture, entry: { readonly id: string; readonly briefing: string; readonly title: string }, status = 'working'): void => {
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitting' WHERE id = ?").run(entry.id);
    h.ledger.addJob({ id: entry.id, repo: REPO, title: entry.title, briefing: entry.briefing });
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'admitted', job_id = id WHERE id = ?").run(entry.id);
    if (status !== 'queued') h.db.handle.prepare('UPDATE jobs SET status = ? WHERE id = ?').run(status, entry.id);
  };
  const goalOf = (key: string, goal: string) => (doc: Record<string, unknown>): Record<string, unknown> => {
    const build = doc['build'] as { heists: Record<string, unknown>[] };
    return { ...doc, build: { heists: build.heists.map((heist) => (heist['key'] === key ? { ...heist, goal } : heist)) } };
  };

  it('hands a changed heist that started a follow-up that waits for its base, with the changes the owner and the minion each read', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const base = entriesFor(h, 'shared-list')[0]!;
    start(h, { ...base, title: 'Shared list' });
    const v1 = briefingOf(h, 'shared-list').heist.goal.text as string;
    const v2 = 'One list on a small server that both phones open; each phone keeps its copy.';
    writeVersion(h, planId, goalOf('shared-list', v2));
    const view = await h.buildView(planId) as unknown as { heists: { key: string; handover: string; entry: { id: string } | null; base: { id: string; job: string | null } | null; changes: { what: string; now: string | null; before: string | null }[] }[]; limits: unknown[] };
    expect(view.heists[0]).toMatchObject({ key: 'shared-list', handover: 'started', entry: { id: base.id }, base: { id: base.id, job: 'working' } });
    expect(view.heists[0]!.changes).toContainEqual({ what: 'What it builds now says', now: v2, before: v1 });
    expect(view.limits).toEqual([]);
    const reply = await h.approve(planId, ['shared-list'], { blueprintFile: false });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body['handedOver']).toEqual([expect.objectContaining({ key: 'shared-list', state: 'waiting' })]);
    const follow = entriesFor(h, 'shared-list').find((entry) => entry.id !== base.id)!;
    expect(follow.state).toBe('waiting');
    expect(follow.prerequisites).toContainEqual({ id: base.id, milestone: 'merged' });
    const briefing = JSON.parse(follow.briefing) as { plan: { followUp?: { policy: string; builtAs: number; changes: { what: string; now: string | null; before: string | null }[] } } };
    expect(briefing.plan.followUp).toMatchObject({ builtAs: 1 });
    expect(briefing.plan.followUp!.changes).toContainEqual({ what: 'What it builds now says', now: v2, before: v1 });
    const source = h.ledger.planBuildSource(planId, 2);
    expect(h.ledger.planBuildState(planId)!.handOvers.filter((item) => item.key === 'shared-list').map((item) => item.entryId).sort()).toEqual([base.id, follow.id].sort());
    expect(planVersionIdentities(source).get('shared-list')).toBeDefined();
    // The base is still the live started work; the follow-up is the current entry.
    expect((await h.buildView(planId) as unknown as { heists: { key: string; handover: string; entry: { id: string } | null; base: { id: string } | null }[] }).heists[0]).toMatchObject({ handover: 'handed-over', entry: { id: follow.id }, base: { id: base.id } });
    expect(h.pipeline.assess([follow.id]).get(follow.id)).toBe('waiting');
    // Once the base is merged the follow-up can go at once.
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(base.id);
    expect(h.pipeline.assess([follow.id]).get(follow.id)).toBe('ready');
  });

  it('starts a follow-up at once when the base is already merged', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const base = entriesFor(h, 'shared-list')[0]!;
    start(h, { ...base, title: 'Shared list' }, 'merged');
    writeVersion(h, planId, goalOf('shared-list', 'One list both phones open at once.'));
    const view = await h.buildView(planId) as unknown as { heists: { base: { job: string | null } | null }[] };
    expect(view.heists[0]!.base?.job).toBe('merged');
    const reply = await h.approve(planId, ['shared-list'], { blueprintFile: false });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body['handedOver']).toEqual([expect.objectContaining({ key: 'shared-list', state: 'ready' })]);
    const follow = entriesFor(h, 'shared-list').find((entry) => entry.id !== base.id)!;
    expect(follow.state).toBe('ready');
  });

  it('reads a follow-up whose base died as failed, and hands it again fresh when ticked', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const base = entriesFor(h, 'shared-list')[0]!;
    start(h, { ...base, title: 'Shared list' });
    writeVersion(h, planId, goalOf('shared-list', 'One list on a server.'));
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const follow = entriesFor(h, 'shared-list').find((entry) => entry.id !== base.id)!;
    // The base dies while the follow-up waits.
    h.db.handle.prepare("UPDATE pipeline_entries SET state = 'failed' WHERE id = ?").run(base.id);
    const view = await h.buildView(planId) as unknown as { heists: { handover: string; entry: { id: string } | null; base: unknown }[] };
    expect(view.heists[0]).toMatchObject({ key: 'shared-list', handover: 'failed', entry: { id: follow.id }, base: null });
    const reply = await h.approve(planId, ['shared-list'], { blueprintFile: false });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body['cancelled']).toEqual([expect.objectContaining({ key: 'shared-list', entryId: follow.id })]);
    const fresh = entriesFor(h, 'shared-list').find((entry) => entry.id !== base.id && entry.id !== follow.id)!;
    expect(fresh.state).toBe('ready');
    expect(fresh.prerequisites).toEqual([]);
    const briefing = JSON.parse(fresh.briefing) as { plan: { followUp?: unknown } };
    expect(briefing.plan.followUp).toBeUndefined();
  });

  it('a retry waits for the started work it changes until that is merged, as the page says before the press (#817)', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    /** Approves it: what the page says it waits for, and what its entry does. */
    const press = async (): Promise<{ readonly said: readonly string[]; readonly waits: readonly string[]; readonly state: string }> => {
      const view = await h.buildView(planId) as unknown as BuildView;
      const blueprint = h.ledger.getPlanView(planId).blueprint;
      if (blueprint?.format !== 2) throw new Error('expected a Blueprint document');
      const said = approvalEffect(buildFactsOf(blueprint.document.build!, view, true), new Set(['shared-list']), false).waits.get('shared-list')!;
      const reply = await h.approve(planId, ['shared-list'], { blueprintFile: false });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      const entry = entriesFor(h, 'shared-list').at(-1)!;
      return { said, waits: entry.prerequisites.filter((item) => h.ledger.getJob(item.id)?.status !== 'merged').map((item) => item.id), state: entry.state };
    };
    await press();
    const base = entriesFor(h, 'shared-list')[0]!;
    start(h, { ...base, title: 'Shared list' });
    writeVersion(h, planId, goalOf('shared-list', 'One list on a server.'));
    await press();
    setState(h, entriesFor(h, 'shared-list').at(-1)!.id, 'failed');
    expect(await press()).toEqual({ said: ['shared-list'], waits: [base.id], state: 'waiting' });
    // Once that work is merged, the next try starts at once.
    setState(h, entriesFor(h, 'shared-list').at(-1)!.id, 'failed');
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(base.id);
    expect(await press()).toEqual({ said: [], waits: [], state: 'ready' });
  });

  it("replaces a waiting follow-up when the version changes it again, and the minion's list still compares with the base", async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const base = entriesFor(h, 'shared-list')[0]!;
    start(h, { ...base, title: 'Shared list' });
    const v1 = briefingOf(h, 'shared-list').heist.goal.text as string;
    const v2 = 'One list on a server, take two.';
    const v3 = 'One list on a server, take three.';
    writeVersion(h, planId, goalOf('shared-list', v2));
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const follow = entriesFor(h, 'shared-list').find((entry) => entry.id !== base.id)!;
    writeVersion(h, planId, goalOf('shared-list', v3));
    const view = await h.buildView(planId) as unknown as { heists: { handover: string; base: { id: string } | null; changes: { what: string; now: string | null; before: string | null }[] }[] };
    // Rule 4: a change to a waiting follow-up is changed (a change of started work), and the owner sees only what changed since the follow-up.
    expect(view.heists[0]).toMatchObject({ handover: 'changed', base: { id: base.id } });
    expect(view.heists[0]!.changes).toContainEqual({ what: 'What it builds now says', now: v3, before: v2 });
    const reply = await h.approve(planId, ['shared-list'], { blueprintFile: false });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body['cancelled']).toEqual([expect.objectContaining({ key: 'shared-list', entryId: follow.id })]);
    const newest = entriesFor(h, 'shared-list').find((entry) => entry.id !== base.id && entry.id !== follow.id)!;
    expect(newest.prerequisites).toEqual([{ id: base.id, milestone: 'merged' }]);
    const briefing = JSON.parse(newest.briefing) as { plan: { followUp?: { changes: { what: string; now: string | null; before: string | null }[] } } };
    expect(briefing.plan.followUp!.changes).toContainEqual({ what: 'What it builds now says', now: v3, before: v1 });
  });

  it('moves the heists waiting on a started base onto its follow-up', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list', 'live-updates'], { blueprintFile: false })).status).toBe(200);
    const shared = entriesFor(h, 'shared-list')[0]!;
    const live = entriesFor(h, 'live-updates')[0]!;
    start(h, { ...shared, title: 'Shared list' });
    writeVersion(h, planId, goalOf('shared-list', 'One list both phones refresh.'));
    const view = await h.buildView(planId) as unknown as { heists: { key: string; handover: string; moves: string[] }[] };
    expect(view.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({ handover: 'started', moves: ['live-updates'] });
    const reply = await h.approve(planId, ['shared-list'], { blueprintFile: false });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body['approval']).toMatchObject({ selected: ['shared-list'], moved: ['live-updates'] });
    expect(h.pipeline.entry(live.id)?.state).toBe('cancelled');
    const follow = entriesFor(h, 'shared-list').find((entry) => entry.id !== shared.id)!;
    const moved = entriesFor(h, 'live-updates').find((entry) => entry.id !== live.id)!;
    expect(moved.prerequisites).toContainEqual({ id: follow.id, milestone: 'merged' });
  });

  it('takes out a dropped heist that started, with a tick of its own that is never in the first ticks', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    const offline = entriesFor(h, 'offline-ticks')[0]!;
    start(h, { ...offline, title: 'Offline ticks' }, 'merged');
    // Version 2 renames Offline ticks to Offline; the new heist covers the same requirement.
    writeVersion(h, planId, (doc) => {
      const build = doc['build'] as { heists: Record<string, unknown>[] };
      return { ...doc, build: { heists: build.heists.map((heist) => (heist['key'] === 'offline-ticks' ? { ...heist, key: 'offline' } : heist)) } };
    });
    const view = await h.buildView(planId) as unknown as { dropped: { key: string; title: string; entryId: string; started: boolean; moves: string[]; sameWork: string[]; takeOut: boolean }[] };
    expect(view.dropped).toEqual([{ key: 'offline-ticks', title: 'Offline ticks', entryId: offline.id, started: true, moves: [], sameWork: ['offline'], takeOut: false }]);
    const takeOutId = takeOutHeistId('offline-ticks');
    const reply = await h.approve(planId, [takeOutId], { blueprintFile: false });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body['approval']).toMatchObject({ selected: [takeOutId] });
    expect(reply.body['handedOver']).toEqual([expect.objectContaining({ key: 'offline-ticks', title: 'Offline ticks', state: 'ready' })]);
    const takeOut = h.ledger.listPipelineEntries().find((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === takeOutId)!;
    expect(JSON.parse(takeOut.briefing)).toMatchObject({ heist: { id: takeOutId, title: 'Take out Offline ticks' }, plan: { takeOut: { builtAs: 1, built: { title: 'Offline ticks' }, keep: [{ title: 'Offline ticks', requirements: ['R4'] }] } } });
    expect([h.pipeline.entry(offline.id)?.state, takeOut.state]).toEqual(['admitted', 'ready']);
    expect(takeOut.prerequisites).toEqual([{ id: offline.id, milestone: 'merged' }]);
    const after = await h.buildView(planId) as unknown as { dropped: { key: string; takeOut: boolean }[] };
    expect(after.dropped).toEqual([expect.objectContaining({ key: 'offline-ticks', takeOut: true })]);
    // The same approval sent again hands nothing over twice; with a new version, no second take-out tick is offered while it is under way.
    expect(await h.approve(planId, [takeOutId], { blueprintFile: false })).toMatchObject({ status: 200, body: { again: true } });
    expect(h.ledger.listPipelineEntries().filter((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === takeOutId)).toHaveLength(1);
    writeVersion(h, planId, (doc) => ({
      ...doc,
      sections: { ...(doc['sections'] as Record<string, unknown>), what: 'A shared shopping list.' },
      build: { heists: (doc['build'] as { heists: Record<string, unknown>[] }).heists.map((heist) => (heist['key'] === 'offline-ticks' ? { ...heist, key: 'offline' } : heist)) },
    }));
    expect(await h.approve(planId, [takeOutId], { blueprintFile: false })).toMatchObject({
      status: 409, body: { error: 'build_stale', detail: 'Offline ticks is already being taken out: read the plan again, then approve what is left.', heists: ['offline-ticks'] },
    });
  });

  it('measures a follow-up with what changed, and says what the owner can do when it passes the heist limit', async () => {
    const h = await fixture();
    const wide = (char: string): string => char.repeat(BLUEPRINT_SECTION_MAX_CHARS);
    const planId = h.agreedPlan(REPO, { ...pantryPalAgreedDocument(), sections: { ...(pantryPalAgreedDocument()['sections'] as Record<string, unknown>), how: wide('中') } });
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const base = entriesFor(h, 'shared-list')[0]!;
    start(h, { ...base, title: 'Shared list' });
    writeVersion(h, planId, (doc) => ({ ...doc, sections: { ...(doc['sections'] as Record<string, unknown>), how: wide('国') } }));
    const view = await h.buildView(planId) as unknown as { limits: { kind: string; heists: string[]; words: string }[] };
    expect(view.limits).toEqual([{
      kind: 'heist', heists: ['shared-list'],
      words: expect.stringMatching(/^"Shared list" with what changed since it was built is too much for one minion: its briefing needs \d+ KiB, and one heist's briefing holds at most 160 KiB\. Leave its change unticked, so it stays as it was built, or ask Margo to split it into smaller heists, or to shorten what it builds on\.$/u),
    }]);
    const refused = await h.approve(planId, ['shared-list'], { blueprintFile: false });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: 'build_held', detail: view.limits[0]!.words, limits: [view.limits[0]] });
    expect(entriesFor(h, 'shared-list')).toHaveLength(1);
  });

  it('keeps a dead base in the hand-overs through a later approval: the follow-up stays failed, status stays readable, and ticking it again goes fresh', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const base = entriesFor(h, 'shared-list')[0]!;
    start(h, { ...base, title: 'Shared list' });
    writeVersion(h, planId, goalOf('shared-list', 'One list on a server, for both phones.'));
    expect((await h.approve(planId, ['shared-list'], { blueprintFile: false })).status).toBe(200);
    const follow = entriesFor(h, 'shared-list').find((entry) => entry.id !== base.id)!;
    // The base dies while the follow-up waits.
    setState(h, base.id, 'failed');
    // A later, unrelated approval keeps the dead base with the waiting follow-up.
    writeVersion(h, planId, (doc) => {
      const build = doc['build'] as { heists: Record<string, unknown>[] };
      return { ...doc, build: { heists: build.heists.map((heist) => (heist['key'] === 'barcode-scanning' ? { ...heist, goal: 'Scanning a barcode finds its name.' } : heist)) } };
    });
    expect((await h.approve(planId, ['barcode-scanning'], { blueprintFile: false })).status).toBe(200);
    expect(h.ledger.planBuildState(planId)!.handOvers.filter((item) => item.key === 'shared-list').map((item) => item.entryId).sort()).toEqual([base.id, follow.id].sort());
    const view = await h.buildView(planId) as unknown as { heists: { key: string; handover: string; entry: { id: string } | null; base: unknown }[] };
    expect(view.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({ handover: 'failed', entry: { id: follow.id }, base: null });
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repos.pathOf, workflow: () => h.intake.workflow() });
    const status = reader.status(h.ledger.getPlanView(planId).plan)!;
    expect(status.summary.unreadable).toBe(false);
    expect(status.heists.find((heist) => heist.key === 'shared-list')).toMatchObject({ state: 'failed' });
    // Ticking the failed heist again cancels the waiting follow-up and hands over fresh.
    const again = await h.approve(planId, ['shared-list'], { blueprintFile: false });
    expect(again.status, JSON.stringify(again.body)).toBe(200);
    expect(again.body['cancelled']).toEqual([expect.objectContaining({ key: 'shared-list', entryId: follow.id })]);
    const fresh = entriesFor(h, 'shared-list').find((entry) => entry.id !== base.id && entry.id !== follow.id)!;
    expect([fresh.state, fresh.prerequisites]).toEqual(['ready', []]);
    expect((JSON.parse(fresh.briefing) as { plan: { followUp?: unknown } }).plan.followUp).toBeUndefined();
    reader.dispose();
  });

  /** Offline ticks handed over and merged, dropped by version 2, its
   * take-out approved and started, and back in version 3; with `beside`,
   * the heist that took its place is handed over too, and stays. */
  const broughtBack = async (beside = false) => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const key = 'offline-ticks';
    const ok = async (selected: readonly string[]): Promise<void> => {
      const reply = await h.approve(planId, selected, { blueprintFile: false });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    };
    const drop = (goal?: string): void => writeVersion(h, planId, (doc) => {
      const build = doc['build'] as { heists: Record<string, unknown>[] };
      return { ...doc, build: { heists: build.heists.map((heist) => (heist['key'] === key ? { ...heist, key: 'offline', title: 'Offline', ...(goal === undefined ? {} : { goal }) } : heist)) } };
    });
    await ok(ALL);
    const built = entriesFor(h, key)[0]!;
    start(h, { ...built, title: 'Offline ticks' }, 'merged');
    drop();
    const takeOutId = takeOutHeistId(key);
    await ok(beside ? ['offline', takeOutId] : [takeOutId]);
    const out = entriesFor(h, takeOutId)[0]!;
    start(h, { ...out, title: 'Take out Offline ticks' });
    writeVersion(h, planId, (doc) => {
      const heists = (doc['build'] as { heists: Record<string, unknown>[] }).heists;
      return beside ? { ...doc, build: { heists: [...heists, { ...heists.find((heist) => heist['key'] === key)!, key: 'offline', title: 'Offline' }] } } : doc;
    });
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repos.pathOf, workflow: () => h.intake.workflow() });
    const job = (id: string, status: string): void => { h.db.handle.prepare('UPDATE jobs SET status = ? WHERE id = ?').run(status, id); };
    /** The page's answer and the summary's, which always agree. */
    const read = async () => {
      const view = await h.buildView(planId) as unknown as BuildView;
      const { plan, blueprint } = h.ledger.getPlanView(planId);
      const document = blueprint?.format === 2 ? blueprint.document : null;
      const status = reader.status(plan)!;
      expect(status.summary.unreadable).toBe(false);
      expect(status.summary.approvable).toBe(canApprove(buildFactsOf(document!.build!, view, true), { agreed: document!.shape === 'agreed', repo: true }));
      return { view, heist: view.heists.find((heist) => heist.key === key), status: status.heists.find((heist) => heist.key === key), approvable: status.summary.approvable };
    };
    return { h, planId, key, built, out, ok, drop, job, read, dispose: () => reader.dispose() };
  };

  it('a heist brought back while its take-out runs is built from the start once that is merged (#814)', async () => {
    const f = await broughtBack();
    const back = await f.read();
    expect(back.view.limits).toEqual([]);
    expect(back.heist).toMatchObject({ handover: 'started', changes: [], base: { id: f.out.id } });
    await f.ok([f.key]);
    const again = entriesFor(f.h, f.key).find((entry) => entry.id !== f.built.id)!;
    expect(again.state).toBe('waiting');
    expect(again.prerequisites).toContainEqual({ id: f.out.id, milestone: 'merged' });
    expect((JSON.parse(again.briefing) as { plan: Record<string, unknown> }).plan).not.toHaveProperty('followUp');
    const waiting = await f.read();
    expect(waiting.heist).toMatchObject({ handover: 'handed-over' });
    expect(waiting.status?.changed).toBe('Being taken out as version 2 asked; version 3\'s new build follows once this is merged');
    // The take-out fails: what it would have removed still stands, so the
    // next try changes that work.
    f.job(f.out.id, 'binned');
    expect((await f.read()).heist).toMatchObject({ handover: 'failed', base: { id: f.built.id } });
    await f.ok([f.key]);
    const retry = entriesFor(f.h, f.key).at(-1)!;
    expect(retry.prerequisites).toContainEqual({ id: f.built.id, milestone: 'merged' });
    expect((JSON.parse(retry.briefing) as { plan: Record<string, unknown> }).plan).toHaveProperty('followUp');
    f.dispose();
  });

  it('a heist brought back after its take-out merged is not built, and its approval queues it (#814)', async () => {
    const f = await broughtBack();
    f.job(f.out.id, 'merged');
    const back = await f.read();
    expect(back.approvable).toBe(true);
    expect(back.status).toMatchObject({ state: 'planned', words: 'Not approved yet', changed: 'Taken out as version 2 asked; version 3 brings it back: ticking it queues it' });
    await f.ok([f.key]);
    const again = entriesFor(f.h, f.key).at(-1)!;
    expect(again.prerequisites).toContainEqual({ id: f.out.id, milestone: 'merged' });
    // Once the heist it builds on is merged too, it is free to start.
    for (const { id } of again.prerequisites.filter((item) => item.id !== f.out.id)) {
      const entry = f.h.ledger.listPipelineEntries().find((row) => row.id === id)!;
      start(f.h, entry, 'merged');
    }
    expect(f.h.pipeline.assess([again.id]).get(again.id)).toBe('ready');
    f.h.db.handle.prepare("UPDATE pipeline_entries SET state = 'ready' WHERE id = ?").run(again.id);
    expect((await f.read()).status?.changed).toBe('Taken out as version 2 asked; version 3\'s new build is queued');
    f.dispose();
  });

  it('a heist dropped again while its take-out runs only loses its waiting build (#814)', async () => {
    const f = await broughtBack();
    await f.ok([f.key]);
    const again = entriesFor(f.h, f.key).find((entry) => entry.id !== f.built.id)!;
    f.drop('Ticking off works with no signal, on both phones.');
    const dropped = await f.read();
    expect(dropped.view.dropped).toEqual([expect.objectContaining({ key: f.key, entryId: again.id, started: false, takeOut: false })]);
    await f.ok(['offline']);
    expect(f.h.pipeline.entry(again.id)?.state).toBe('cancelled');
    expect(f.h.pipeline.entry(f.out.id)?.state).toBe('admitted');
    expect((await f.read()).view.dropped).toEqual([expect.objectContaining({ key: f.key, started: true, takeOut: true })]);
    f.dispose();
  });

  it('a take-out that ended without a merge took nothing out: the heist brought back changes the work that stands (#814)', async () => {
    const f = await broughtBack();
    await f.ok([f.key]);
    f.job(f.out.id, 'done');
    const ended = await f.read();
    expect(ended.heist).toMatchObject({ handover: 'failed', base: { id: f.built.id } });
    expect(ended.heist?.base).not.toHaveProperty('takeOut');
    expect(ended.status).toMatchObject({ state: 'failed' });
    await f.ok([f.key]);
    const retry = entriesFor(f.h, f.key).at(-1)!;
    expect(retry.prerequisites).toContainEqual({ id: f.built.id, milestone: 'merged' });
    expect(retry.prerequisites).not.toContainEqual({ id: f.out.id, milestone: 'merged' });
    expect((JSON.parse(retry.briefing) as { plan: Record<string, unknown> }).plan).toHaveProperty('followUp');
    f.dispose();
  });

  it('keeps a running take-out of a dropped heist whose waiting build was cancelled (#814)', async () => {
    const f = await broughtBack();
    await f.ok([f.key]);
    const again = entriesFor(f.h, f.key).find((entry) => entry.id !== f.built.id)!;
    expect((await f.read()).heist?.base).toMatchObject({ id: f.out.id, takeOut: true });
    setState(f.h, again.id, 'cancelled');
    f.drop();
    await f.ok(['offline']);
    expect((await f.read()).view.dropped).toEqual([expect.objectContaining({ key: f.key, takeOut: true })]);
    writeVersion(f.h, f.planId, (doc) => doc);
    await f.ok([f.key]);
    expect(entriesFor(f.h, f.key).at(-1)!.prerequisites).toContainEqual({ id: f.out.id, milestone: 'merged' });
    f.dispose();
  });

  it('offers the approval that cancels a heist dropped again while its take-out runs, on the page and in the summary (#814)', async () => {
    const f = await broughtBack(true);
    await f.ok([f.key]);
    f.drop();
    const dropped = await f.read();
    expect(dropped.view.heists.map((heist) => heist.handover)).toEqual(dropped.view.heists.map(() => 'handed-over'));
    expect(dropped.view.dropped).toEqual([expect.objectContaining({ key: f.key, started: false })]);
    expect(dropped.approvable).toBe(true);
    await f.ok([]);
    expect((await f.read()).approvable).toBe(false);
    f.dispose();
  });

  /** Shared list handed over, with Live updates waiting on it, and what a
   * plan does next: versions, approvals, how its jobs end, and the page's
   * and the summary's answers. */
  const sharedList = async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    const key = 'shared-list';
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repos.pathOf, workflow: () => h.intake.workflow() });
    const ok = async (selected: readonly string[]): Promise<void> => {
      const reply = await h.approve(planId, selected, { blueprintFile: false });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    };
    const newest = (id = key) => entriesFor(h, id).at(-1)! as ReturnType<typeof entriesFor>[number] & { readonly title: string };
    const job = (id: string, status: string): void => { h.db.handle.prepare('UPDATE jobs SET status = ? WHERE id = ?').run(status, id); };
    /** The next version changes Shared list, and its change is approved. */
    const change = async (goal: string) => {
      writeVersion(h, planId, goalOf(key, goal));
      await ok([key]);
      return newest();
    };
    /** The next version has the same work under another key. */
    const drop = (also: (heist: Record<string, unknown>) => Record<string, unknown> = (heist) => heist): void => writeVersion(h, planId, (doc) => {
      const heists = (doc['build'] as { heists: Record<string, unknown>[] }).heists;
      return { ...doc, build: { heists: heists.map((heist) => also({ ...heist, ...(heist['key'] === key ? { key: 'one-list', title: 'One list' } : {}), ...(heist['after'] === undefined ? {} : { after: (heist['after'] as string[]).map((after) => (after === key ? 'one-list' : after)) }) })) } };
    });
    const read = async () => {
      const view = await h.buildView(planId) as unknown as BuildView;
      const { plan, blueprint } = h.ledger.getPlanView(planId);
      const document = blueprint?.format === 2 ? blueprint.document : null;
      const status = reader.status(plan)!;
      expect(status.summary.unreadable).toBe(false);
      expect(status.summary.approvable).toBe(canApprove(buildFactsOf(document!.build!, view, true), { agreed: document!.shape === 'agreed', repo: true }));
      return { view, heist: view.heists.find((heist) => heist.key === key), dropped: view.dropped, all: status, status: status.heists.find((heist) => heist.key === key) };
    };
    const kept = (): readonly string[] => h.ledger.planBuildState(planId)!.handOvers.filter((item) => item.key === key).map((item) => item.entryId);
    await ok([key, 'live-updates']);
    return { h, planId, key, first: newest(), ok, newest, job, change, drop, read, kept, dispose: () => reader.dispose() };
  };
  const hasFollowUp = (entry: { readonly briefing: string }): boolean => (JSON.parse(entry.briefing) as { plan: Record<string, unknown> }).plan['followUp'] !== undefined;

  it('a heist whose job ended without a merge goes again from the start, and what waited on it moves onto the new try (#817)', async () => {
    const f = await sharedList();
    start(f.h, f.first, 'done');
    const ended = await f.read();
    expect(ended.heist).toMatchObject({ handover: 'failed', base: null, moves: ['live-updates'] });
    expect(ended.status).toMatchObject({ state: 'failed', words: 'Failed: it ended without a pull request to merge' });
    const stuck = f.newest('live-updates');
    await f.ok([f.key]);
    const retry = f.newest();
    expect([retry.state, retry.prerequisites, hasFollowUp(retry)]).toEqual(['ready', [], false]);
    expect(f.h.pipeline.entry(stuck.id)?.state).toBe('cancelled');
    expect(f.newest('live-updates').prerequisites).toEqual([{ id: retry.id, milestone: 'merged' }]);
    f.dispose();
  });

  it('a follow-up waiting on work that ended without a merge reads failed, and its next try waits for nothing (#817)', async () => {
    const f = await sharedList();
    start(f.h, f.first);
    const follow = await f.change('One list on a server.');
    expect(follow.prerequisites).toEqual([{ id: f.first.id, milestone: 'merged' }]);
    f.job(f.first.id, 'done');
    const ended = await f.read();
    expect(ended.heist).toMatchObject({ handover: 'failed', base: null });
    expect(ended.status).toMatchObject({ state: 'failed' });
    await f.ok([f.key]);
    expect(f.h.pipeline.entry(follow.id)?.state).toBe('cancelled');
    expect([f.newest().state, f.newest().prerequisites, hasFollowUp(f.newest())]).toEqual(['ready', [], false]);
    f.dispose();
  });

  it('offers no take-out of a dropped heist whose job ended without a merge (#817)', async () => {
    const f = await sharedList();
    start(f.h, f.first, 'done');
    f.drop();
    const dropped = await f.read();
    expect(dropped.dropped).toEqual([]);
    expect(dropped.status).toBeUndefined();
    f.dispose();
  });

  it('a binned follow-up leaves the merged work under it: the next try changes that, not builds it again (#817)', async () => {
    const f = await sharedList();
    start(f.h, f.first, 'merged');
    const second = await f.change('One list on a server.');
    start(f.h, second);
    const third = await f.change('One list on a server, take three.');
    expect(f.kept()).toEqual([f.first.id, second.id, third.id]);
    f.job(second.id, 'binned');
    const binned = await f.read();
    expect(binned.heist).toMatchObject({ handover: 'failed', base: { id: f.first.id, job: 'merged' } });
    expect(binned.status).toMatchObject({ state: 'failed' });
    await f.ok([f.key]);
    const retry = f.newest();
    expect([retry.state, retry.prerequisites, hasFollowUp(retry)]).toEqual(['ready', [{ id: f.first.id, milestone: 'merged' }], true]);
    expect(f.kept()).toEqual([f.first.id, retry.id]);
    f.dispose();
  });

  it('offers the take-out of the merged work again when the one waiting on a binned follow-up can never start (#817)', async () => {
    const f = await sharedList();
    start(f.h, f.first, 'merged');
    const second = await f.change('One list on a server.');
    start(f.h, second);
    f.drop();
    const takeOutId = takeOutHeistId(f.key);
    await f.ok([takeOutId, 'one-list', 'live-updates']);
    const out = f.newest(takeOutId);
    expect(out.prerequisites).toEqual([{ id: second.id, milestone: 'merged' }]);
    expect((await f.read()).dropped).toEqual([expect.objectContaining({ key: f.key, entryId: second.id, takeOut: true })]);
    f.job(second.id, 'binned');
    const binned = await f.read();
    expect(binned.dropped).toEqual([expect.objectContaining({ key: f.key, entryId: f.first.id, started: true, takeOut: false })]);
    expect(binned.status).toMatchObject({ state: 'failed' });
    await f.ok([takeOutId]);
    expect(f.h.pipeline.entry(out.id)?.state).toBe('cancelled');
    expect([f.newest(takeOutId).state, f.newest(takeOutId).prerequisites]).toEqual(['ready', [{ id: f.first.id, milestone: 'merged' }]]);
    f.dispose();
  });

  it('forgets merged work a merged take-out removed: a new build of it that is binned starts from the beginning (#817)', async () => {
    const f = await broughtBack();
    f.job(f.out.id, 'merged');
    await f.ok([f.key]);
    const again = entriesFor(f.h, f.key).at(-1)!;
    start(f.h, { ...again, title: 'Offline ticks' });
    writeVersion(f.h, f.planId, goalOf(f.key, 'Ticking off works with no signal, on both phones.'));
    await f.ok([f.key]);
    const kept = f.h.ledger.planBuildState(f.planId)!.handOvers.filter((item) => item.key === f.key).map((item) => item.entryId);
    expect(kept).toEqual([again.id, entriesFor(f.h, f.key).at(-1)!.id]);
    f.job(again.id, 'binned');
    expect((await f.read()).heist).toMatchObject({ handover: 'failed', base: null });
    f.dispose();
  });

  it('keeps what a waiting heist still names after the plan dropped it, however it ended, and only while it waits (#817)', async () => {
    for (const end of ['done', 'binned', 'cancelled']) {
      const f = await sharedList();
      await f.ok(['offline-ticks']);
      if (end === 'cancelled') setState(f.h, f.first.id, 'cancelled');
      else start(f.h, f.first, end);
      const live = f.newest('live-updates');
      f.drop();
      const statusOf = async (key: string) => (await f.read()).all.heists.find((heist) => heist.key === key);
      for (const goal of ['One list.', 'One list, again.', 'One list, a third time.']) {
        await f.ok(['one-list']);
        // Live updates, left as it is, still waits on it; Offline ticks waits
        // on Live updates in turn. What ended is no dropped heist to handle.
        expect(f.kept(), end).toEqual([f.first.id]);
        expect(await statusOf('live-updates'), end).toMatchObject({ state: 'waiting', words: 'Waiting on Shared list: Shared list has failed' });
        expect(await statusOf('offline-ticks'), end).toMatchObject({ state: 'waiting' });
        const now = await f.read();
        expect([now.dropped, now.status], end).toEqual([[], undefined]);
        f.drop((heist) => (heist['key'] === 'one-list' ? { ...heist, goal } : heist));
      }
      // Its next approval waits on what the plan says now, and the record forgets it.
      await f.ok(['one-list', 'live-updates']);
      expect(f.h.pipeline.entry(live.id)?.state, end).toBe('cancelled');
      expect(f.newest('live-updates').prerequisites, end).toEqual([{ id: f.newest('one-list').id, milestone: 'merged' }]);
      expect(f.kept(), end).toEqual([]);
      expect(await statusOf('live-updates'), end).toMatchObject({ state: 'waiting', words: 'Waiting on One list' });
      f.dispose();
    }
  });

  it('asks for the heist that waits on the change of a dropped heist, which the approval cancels (#817)', async () => {
    const f = await sharedList();
    start(f.h, f.first);
    const change = await f.change('One list on a server.');
    const live = f.newest('live-updates');
    expect(live.prerequisites).toEqual([{ id: change.id, milestone: 'merged' }]);
    f.drop();
    const dropped = await f.read();
    expect(dropped.dropped).toEqual([expect.objectContaining({ key: f.key, started: true, changeWaits: true, moves: ['live-updates'] })]);
    expect(await f.h.approve(f.planId, ['one-list'], { blueprintFile: false })).toMatchObject({
      status: 409,
      body: { error: 'build_selection', heists: ['live-updates'], detail: 'Live updates waits on the change to Shared list, which this approval cancels: tick Live updates too, so it waits on what the plan says now.' },
    });
    expect(f.h.pipeline.entry(change.id)?.state).toBe('waiting');
    await f.ok(['one-list', 'live-updates']);
    expect([change.id, live.id].map((id) => f.h.pipeline.entry(id)?.state)).toEqual(['cancelled', 'cancelled']);
    expect(f.newest('live-updates').prerequisites).toEqual([{ id: f.newest('one-list').id, milestone: 'merged' }]);
    expect((await f.read()).dropped).toEqual([expect.not.objectContaining({ changeWaits: true })]);
    f.dispose();
  });

  it('opens a stopped heist ticked, on the page and in the summary, when it waits on the change of a dropped heist (#817)', async () => {
    const h = await fixture();
    const list = { key: 'shared-list', title: 'Shared list', goal: 'One list.', verify: 'Both phones show it.', covers: ['R1'], after: [] };
    const rest = { key: 'live-updates', title: 'Live updates', goal: 'Changes arrive.', verify: 'They arrive.', covers: ['R2', 'R3', 'R4'], after: ['shared-list'], because: 'it uses the list' };
    const version = (...heists: Record<string, unknown>[]) => (doc: Record<string, unknown>): Record<string, unknown> => ({ ...doc, build: { heists } });
    const planId = h.agreedPlan(REPO, version(list, rest)(pantryPalAgreedDocument()));
    const ok = async (selected: readonly string[]): Promise<void> => {
      const reply = await h.approve(planId, selected);
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    };
    await ok(['shared-list', 'live-updates']);
    const [first, live] = [entriesFor(h, 'shared-list')[0]!, entriesFor(h, 'live-updates')[0]!];
    start(h, { ...first, title: 'Shared list' });
    start(h, { ...live, title: 'Live updates' });
    writeVersion(h, planId, version({ ...list, goal: 'One list on a server.' }, { ...rest, goal: 'Changes arrive at once.' }));
    await ok(['shared-list', 'live-updates']);
    // Live updates' first work is binned, so its waiting change can't start;
    // then the plan drops Shared list, whose own change waits too.
    h.db.handle.prepare("UPDATE jobs SET status = 'binned' WHERE id = ?").run(live.id);
    writeVersion(h, planId, (doc) => { const { because: _because, ...alone } = rest; return version({ ...alone, covers: ['R1', 'R2', 'R3', 'R4'], after: [] })(doc); });
    const view = await h.buildView(planId) as unknown as BuildView;
    const { plan, blueprint } = h.ledger.getPlanView(planId);
    if (blueprint?.format !== 2) throw new Error('expected a Blueprint document');
    const facts = buildFactsOf(blueprint.document.build!, view, true);
    expect(view.heists[0]).toMatchObject({ key: 'live-updates', handover: 'failed' });
    expect([...firstTicks(facts)]).toEqual(['live-updates']);
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repos.pathOf, workflow: () => h.intake.workflow() });
    expect([canApprove(facts, { agreed: true, repo: true }), reader.status(plan)!.summary.approvable]).toEqual([true, true]);
    reader.dispose();
  });

  it('offers the Blueprint\'s copy again when its job ended without a merge, and asks for no approval by itself (#817)', async () => {
    const f = await sharedList();
    expect((await f.h.approve(f.planId, ALL.filter((key) => key !== f.key && key !== 'live-updates'))).status).toBe(200);
    const copy = f.newest(BLUEPRINT_FILE_HEIST);
    expect((await f.read()).view.blueprintFile.current).toBe(true);
    start(f.h, copy, 'done');
    const ended = await f.read();
    expect(ended.view.blueprintFile.current).toBe(false);
    expect(ended.all.summary.approvable).toBe(false);
    const reply = await f.h.approve(f.planId, []);
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(f.newest(BLUEPRINT_FILE_HEIST).id).not.toBe(copy.id);
    expect((await f.read()).view.blueprintFile.current).toBe(true);
    f.dispose();
  });

  it('keeps a dead base for a waiting take-out too, so status stays readable and tells the failed take-out', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    const base = entriesFor(h, 'offline-ticks')[0]!;
    start(h, { ...base, title: 'Offline ticks' });
    // Version 2 drops Offline ticks for Offline; the owner takes the old one out.
    writeVersion(h, planId, (doc) => {
      const build = doc['build'] as { heists: Record<string, unknown>[] };
      return { ...doc, build: { heists: build.heists.map((heist) => (heist['key'] === 'offline-ticks' ? { ...heist, key: 'offline' } : heist)) } };
    });
    const takeOutId = takeOutHeistId('offline-ticks');
    expect((await h.approve(planId, [takeOutId], { blueprintFile: false })).status).toBe(200);
    const out = h.ledger.listPipelineEntries().find((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === takeOutId)!;
    expect(out.state).toBe('waiting');
    // The base dies, then an unrelated approval goes through.
    setState(h, base.id, 'failed');
    writeVersion(h, planId, (doc) => {
      const build = doc['build'] as { heists: Record<string, unknown>[] };
      return { ...doc, build: { heists: build.heists.map((heist) => (heist['key'] === 'barcode-scanning' ? { ...heist, goal: 'Scanning a barcode finds its name.' } : heist)) } };
    });
    expect((await h.approve(planId, ['barcode-scanning'], { blueprintFile: false })).status).toBe(200);
    expect(h.ledger.planBuildState(planId)!.handOvers.filter((item) => item.key === 'offline-ticks').map((item) => item.entryId).sort()).toEqual([base.id, out.id].sort());
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repos.pathOf, workflow: () => h.intake.workflow() });
    const status = reader.status(h.ledger.getPlanView(planId).plan)!;
    expect(status.summary.unreadable).toBe(false);
    expect(status.heists.find((heist) => heist.key === 'offline-ticks')).toMatchObject({ state: 'failed' });
    expect(status.heists.find((heist) => heist.key === 'offline-ticks')?.words).toBe('Failed: the work it changes failed');
    reader.dispose();
  });

  it('cancels the waiting follow-up of a dropped started heist on approval, and words it as its change, not the heist never starting', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    const base = entriesFor(h, 'offline-ticks')[0]!;
    start(h, { ...base, title: 'Offline ticks' });
    writeVersion(h, planId, goalOf('offline-ticks', 'Ticking off works with no signal and catches up once online.'));
    expect((await h.approve(planId, ['offline-ticks'], { blueprintFile: false })).status).toBe(200);
    const follow = entriesFor(h, 'offline-ticks').find((entry) => entry.id !== base.id)!;
    expect(follow.state).toBe('waiting');
    // Version 3 drops Offline ticks for Offline; approving the new heist cancels the waiting change.
    writeVersion(h, planId, (doc) => {
      const build = doc['build'] as { heists: Record<string, unknown>[] };
      return { ...doc, build: { heists: build.heists.map((heist) => (heist['key'] === 'offline-ticks' ? { ...heist, key: 'offline' } : heist)) } };
    });
    const reply = await h.approve(planId, ['offline'], { blueprintFile: false });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(reply.body['cancelled']).toEqual([expect.objectContaining({ key: 'offline-ticks', entryId: follow.id })]);
    expect(reply.body['words']).toContain('Offline ticks is no longer in the plan: the change waiting for it was cancelled before it started.');
    expect(reply.body['words']).not.toContain('Offline ticks is no longer in the plan and was cancelled before it started.');
    expect(h.pipeline.entry(follow.id)?.state).toBe('cancelled');
    expect(h.pipeline.entry(base.id)?.state).toBe('admitted');
    // Merging the base starts nothing: the waiting change is gone.
    h.db.handle.prepare("UPDATE jobs SET status = 'merged' WHERE id = ?").run(base.id);
    h.pipeline.schedule();
    await h.pipeline.whenIdle();
    const own = h.ledger.listPipelineEntries().filter((entry) => (JSON.parse(entry.briefing) as { heist: Heist }).heist.id === 'offline-ticks');
    expect(own.map((entry) => entry.state).sort()).toEqual(['admitted', 'cancelled']);
  });
});

describe('a dashed step holds the heists that build it, on any card (#787)', () => {
  it('records the draft, shows its build plan with the heist held by the card, and hands nothing over', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    askAfterAgreed(h, planId);
    // Margo writes it during her turn: the reply says it is recorded.
    h.turn.thinking = planId;
    const saved = await h.call('POST', `/api/plans/${planId}/blueprint`, { document: dashedOn(pantryPalAgreedDocument()) });
    h.turn.thinking = null;
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect([(saved.body['blueprint'] as { revision: number }).revision, saved.body['buildLimits']]).toEqual([3, []]);
    // The build plan shows, with the card that holds Offline ticks and why.
    const view = await h.buildView(planId);
    expect([view.revision, view.holds]).toEqual([3, [{ key: 'colours', reason: 'waiting', steps: [{ id: 'hold', title: 'Their phone keeps the tick' }], wholePlan: false, heists: ['offline-ticks'] }]]);
    expect(view.heists.map((heist) => [heist.key, heist.handover])).toEqual(ALL.map((key) => [key, 'new']));
    expect(view.limits).toEqual([]);
    // The rules the page and the approval share read it as held on the owner's answer.
    expect([...heldHeists(view.holds, view.limits)]).toEqual([['offline-ticks', 'answer']]);
    // A draft is never approved, so nothing is handed over.
    expect(await h.approve(planId, ['offline-ticks'])).toMatchObject({ status: 409, body: { error: 'build_not_ready' } });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    // The status reads: nothing handed over, nothing GC can't tell.
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repos.pathOf, workflow: () => h.intake.workflow() });
    const status = reader.status(h.ledger.getPlanView(planId).plan)!;
    expect(status.summary).toMatchObject({ total: 5, merged: 0, held: 0, started: false, unreadable: false, approvable: false });
    expect(status.heists.map((heist) => [heist.key, heist.state, heist.changed])).toEqual(ALL.map((key) => [key, 'planned', null]));
    reader.dispose();
    expect(h.logs.filter((line) => line.level === 'error')).toEqual([]);
  });

  it('reads a heist handed over before as changed once a newer draft dashes a step it builds, never as handed over as it is, and the rest as they were', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ALL, { blueprintFile: false })).status).toBe(200);
    askAfterAgreed(h, planId);
    writeVersion(h, planId, dashedOn);
    const view = await h.buildView(planId);
    expect(view.heists.map((heist) => [heist.key, heist.handover])).toEqual(ALL.map((key) => [key, key === 'offline-ticks' ? 'changed' : 'handed-over']));
    expect(view.heists.find((heist) => heist.key === 'offline-ticks')?.changes).toEqual([]);
    expect(view.holds.map((hold) => [hold.key, hold.heists])).toEqual([['colours', ['offline-ticks']]]);
    const reader = createBuildStatusReader({ ledger: h.ledger, repoPath: h.repos.pathOf, workflow: () => h.intake.workflow() });
    const status = reader.status(h.ledger.getPlanView(planId).plan)!;
    expect(status.summary.unreadable).toBe(false);
    expect(status.heists.map((heist) => [heist.key, heist.changed])).toEqual(ALL.map((key) => [key, key === 'offline-ticks'
      ? 'Approved as version 1 read it; version 3 changes it: “Their phone keeps the tick” waits on your answer'
      : null]));
    reader.dispose();
  });

  /** A heist's minion at work, as the pipeline admits it. */
  const startJob = (h: Fixture, key: string): { readonly id: string } => {
    const entry = entriesByHeist(h).get(key)!;
    expect(h.ledger.claimPipelineEntry({ id: entry.id, holder: 'test' })).not.toBeNull();
    h.ledger.addJob({ id: entry.id, repo: REPO, title: key, briefing: entry.briefing });
    h.ledger.markPipelineAdmitted({ id: entry.id, jobId: entry.id });
    h.ledger.setJobStatus(entry.id, 'working');
    return { id: entry.id };
  };
  const SAVE = { id: 'save', title: 'It goes on the shared list' };
  const HOLD = { id: 'hold', title: 'Their phone keeps the tick' };

  it('holds the heist of a step an agreed version dashes on an open board, names the board and the step, lets the rest through, and holds it still once the board is answered', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    h.ledger.askPlanQuestions(planId, [{ ...BOARD, board: { releases: ['quick-add'] } }]);
    writeVersion(h, planId, (doc) => dashStep(doc, SAVE.id, BOARD.key));
    const view = await h.buildView(planId);
    expect([view.revision, view.holds]).toEqual([2, [{ key: BOARD.key, reason: 'waiting', steps: [SAVE], wholePlan: false, heists: ['quick-add', 'shared-list'], board: true }]]);
    // The rules offer no tick for it.
    expect([...heldHeists(view.holds, view.limits)]).toEqual([['quick-add', 'answer'], ['shared-list', 'answer']]);
    expect(await h.approve(planId, ['shared-list'], { blueprintFile: false })).toMatchObject({ status: 409, body: {
      error: 'build_held',
      detail: '“How should the pantry look?” waits for your choice. Choose an option on the board to release Quick add and Shared list. Margo isn\'t sure yet how “It goes on the shared list” works, so she draws it again once you do.',
      holds: [{ key: BOARD.key, heists: ['shared-list'] }],
    } });
    expect(h.ledger.listPipelineEntries()).toEqual([]);
    const rest = await h.approve(planId, ['barcode-scanning'], { blueprintFile: false });
    expect(rest.status, JSON.stringify(rest.body)).toBe(200);
    expect([...entriesByHeist(h).keys()]).toEqual(['barcode-scanning']);
    // Answered, the board releases Quick add; the step stays dashed until
    // Margo draws it, so Shared list waits for her.
    expect((await h.call('POST', `/api/plans/${planId}/questions/${BOARD.key}/answer`, { answer: { kind: 'option', optionId: 'grid' }, note: null, cardRevision: 1 })).status).toBe(200);
    const answered = await h.buildView(planId);
    expect(answered.holds).toEqual([{ key: BOARD.key, reason: 'newer', steps: [SAVE], wholePlan: false, heists: ['shared-list'] }]);
    expect(await h.approve(planId, ['shared-list'], { blueprintFile: false })).toMatchObject({ status: 409, body: {
      error: 'build_held',
      detail: 'Your answer to “How should the pantry look?” is newer than this version. “It goes on the shared list” was drawn without it, so it holds Shared list until Margo redraws it.',
    } });
    expect([...entriesByHeist(h).keys()]).toEqual(['barcode-scanning']);
  });

  it('holds the heist of a step an agreed version dashes on an open conflict card, beside the heists of its part, and lets the rest through', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['barcode-scanning'], { blueprintFile: false })).status).toBe(200);
    const scan = startJob(h, 'barcode-scanning');
    const outcome = h.ledger.reportPlanConflict({ jobId: scan.id, by: 'minion', body: {
      part: 'requirement-R3', says: 'Adding something takes one scan or a few typed letters.',
      instead: 'The barcode library in package.json reads only QR codes, so a scan can\'t add oat milk.', proof: 'package.json:14 "qr-only-reader": "^2.0.0"',
    } });
    writeVersion(h, planId, (doc) => dashStep(doc, HOLD.id, outcome.key));
    const view = await h.buildView(planId);
    // Its part is R3's, not the whole plan's: the dashed step adds only Offline ticks.
    expect([view.revision, view.holds]).toEqual([2, [{ key: outcome.key, reason: 'waiting', steps: [HOLD], wholePlan: false, heists: ['barcode-scanning', 'quick-add', 'offline-ticks'], conflict: true }]]);
    expect([...heldHeists(view.holds, view.limits).keys()]).toEqual(['barcode-scanning', 'quick-add', 'offline-ticks']);
    const refused = await h.approve(planId, ['shared-list', 'live-updates', 'offline-ticks'], { blueprintFile: false });
    expect(refused).toMatchObject({ status: 409, body: { error: 'build_held', holds: [{ key: outcome.key, heists: ['offline-ticks'] }] } });
    expect(refused.body['detail']).toMatch(/^“.+” waits for your answer\. The plan and the code disagree about one part of it, so it holds Barcode scanning, Quick add and Offline ticks until you decide it on the Plan page\. Margo isn't sure yet how “Their phone keeps the tick” works, so she draws it again once you do\. Untick Offline ticks to approve the rest now\.$/u);
    expect([...entriesByHeist(h).keys()]).toEqual(['barcode-scanning']);
    const rest = await h.approve(planId, ['shared-list', 'live-updates'], { blueprintFile: false });
    expect(rest.status, JSON.stringify(rest.body)).toBe(200);
    expect([...entriesByHeist(h).keys()].sort()).toEqual(['barcode-scanning', 'live-updates', 'shared-list']);
  });

  it('refuses by name, before intake reads anything, a ticked heist with no identity that no card\'s hold names', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    h.ledger.askPlanQuestions(planId, [{ ...BOARD, board: { releases: ['quick-add'] } }]);
    writeVersion(h, planId, (doc) => dashStep(doc, SAVE.id, BOARD.key));
    // The hand-off reads the plan without the board, as if its hold were lost.
    const read = h.ledger.getPlanView.bind(h.ledger);
    vi.spyOn(h.ledger, 'getPlanView').mockImplementation((id) => {
      const view = read(id);
      return { ...view, questions: view.questions.filter((question) => question.key !== BOARD.key) };
    });
    const view = await h.buildView(planId);
    expect([view.holds, view.heists.find((heist) => heist.key === 'shared-list')?.handover]).toEqual([[], 'new']);
    expect(await h.approve(planId, ['shared-list'], { blueprintFile: false })).toEqual({ status: 409, body: {
      error: 'build_held', detail: 'Shared list builds “It goes on the shared list”, which Margo isn\'t sure of yet. Untick it, or ask Margo to draw that step first.', heists: ['shared-list'],
    } });
    expect([h.ledger.listPipelineEntries(), h.ledger.listPlanBuildApprovals(planId)]).toEqual([[], []]);
  });
});

/** Pantry Pal as a draft that carries its build plan, both cards answered. */
function draftPlan(h: Fixture, change: (doc: Record<string, unknown>) => Record<string, unknown> = (doc) => doc): string {
  return h.agreedPlan(REPO, change({ ...pantryPalDocument(), flow: (pantryPalAgreedDocument() as { flow: unknown }).flow, build: PANTRY_BUILD }));
}
const agreedWords = (from: number, to: number): string => `You agreed version ${from} of Pantry Pal on the Plan page, so GC wrote it as version ${to}, agreed.`;
/** What an agreement writes, counted or listed. */
function agreements(h: Fixture, planId: string): unknown {
  return {
    versions: h.ledger.listPlanBlueprints(planId).length,
    events: (h.db.handle.prepare('SELECT MAX(seq) AS seq FROM events').get() as { seq: number }).seq,
    messages: h.ledger.listPlanMessages(planId).length,
    feed: h.agreedFeed.length,
  };
}

describe('the owner agrees the Blueprint on the Plan page (#808)', () => {
  it('writes the version the owner read as the next one, agreed and otherwise unchanged, drawn from what it was drawn from; no planner turn starts, and the approval takes it', async () => {
    const h = await fixture();
    const planId = draftPlan(h);
    const read = await h.buildView(planId);
    expect([read.revision, read.shape, read.agree]).toEqual([1, 'drafting', { ready: true, words: null }]);
    const owed = (): unknown => [h.ledger.pendingPlanMessages(planId), h.ledger.plannerOwedAnswers(planId).map((question) => question.key)];
    const owedBefore = owed();
    expect(await h.agree(planId)).toEqual({ status: 200, body: { revision: 2 } });
    const document = (revision: number): BlueprintDocument => {
      const blueprint = h.ledger.getPlanBlueprint(planId, revision);
      if (blueprint.format !== 2) throw new Error('a document revision was expected');
      return blueprint.document;
    };
    expect(document(2)).toEqual({ ...document(1), shape: 'agreed' });
    // Drawn from what version 1 was drawn from, not from the answers now.
    const knew = (revision: number): unknown => (h.db.handle.prepare('SELECT knew FROM plan_blueprints WHERE plan_id = ? AND revision = ?').get(planId, revision) as { knew: string }).knew;
    expect(knew(2)).toBe(knew(1));
    // No planner turn: nothing more is owed to her, and GC's line is the only one.
    expect(owed()).toEqual(owedBefore);
    expect(h.ledger.pendingPlanMessages(planId)).toEqual([]);
    expect(h.ledger.listPlanMessages(planId).map((message) => [message.author, message.body])).toEqual([['notice', agreedWords(1, 2)]]);
    // The version's history says the owner agreed it on the page, and the FEED shows it as it shows an approval.
    expect(h.agreedFeed).toEqual([{ id: `plan-blueprint-agreed-${planId}-2`, title: agreedWords(1, 2) }]);
    expect(h.feed).toEqual([]);
    expect(h.ledger.listEvents({ limit: 1000 }).filter((event) => event.kind === 'plan.blueprint.agreed').map((event) => event.payload))
      .toEqual([{ planId, revision: 2, from: 1, by: 'owner', surface: 'plan-room' }]);
    expect([h.ledger.planBlueprintAgreedFrom(planId, 2), h.ledger.planBlueprintAgreedFrom(planId, 1)]).toEqual([1, null]);
    const after = await h.buildView(planId);
    expect([after.revision, after.shape, after.agree, after.sha256]).toEqual([2, 'agreed', null, read.sha256]);
    const approved = await h.approve(planId, ALL);
    expect([approved.status, (approved.body['approval'] as { revision: number }).revision]).toEqual([200, 2]);
  });

  it('writes nothing when pressed again: the version it agreed answers, and so does an agreed version, even during a planner turn, until Margo writes a newer one', async () => {
    const h = await fixture();
    const planId = draftPlan(h);
    const garden = h.ledger.createPlan({ name: 'Garden' }, () => false).id;
    const read = await h.buildView(planId);
    const path = `/api/plans/${planId}/blueprint/agree`;
    const body = { surface: 'plan-room', revision: read.revision, sha256: read.sha256 };
    expect(await h.call('POST', path, body)).toEqual({ status: 200, body: { revision: 2 } });
    const once = agreements(h, planId);
    expect(await h.call('POST', path, body)).toEqual({ status: 200, body: { revision: 2 } });
    expect(await h.call('POST', path, { ...body, revision: 2 })).toEqual({ status: 200, body: { revision: 2 } });
    // A retry after a lost reply hears that the agreement stands, even
    // while a planner turn runs (#808 A4); a fresh press would be refused.
    h.turn.busy = garden;
    expect(await h.call('POST', path, body)).toEqual({ status: 200, body: { revision: 2 } });
    expect(await h.call('POST', path, { ...body, revision: 2 })).toEqual({ status: 200, body: { revision: 2 } });
    h.turn.busy = null;
    expect(agreements(h, planId)).toEqual(once);
    // Margo takes it back to a draft: the press of version 1 is stale now.
    writeVersion(h, planId, (doc) => ({ ...doc, shape: 'drafting' }));
    expect(await h.call('POST', path, body)).toMatchObject({
      status: 409, body: { error: 'build_stale', detail: 'Margo wrote version 3 after version 1, the one you read: read version 3, then agree it.', revision: 3 },
    });
    writeVersion(h, planId, (doc) => doc);
    expect(await h.call('POST', path, body)).toMatchObject({
      status: 409, body: { error: 'build_stale', detail: 'Margo wrote version 4 after version 1, the one you read, and agreed it: read it, then approve its build plan.', revision: 4 },
    });
    expect(h.agreedFeed).toHaveLength(1);
  });

  it('takes the press only from the owner on the Plan page, never during any planner turn (which the view does not carry), and only for the newest version as GC keeps it', async () => {
    const h = await fixture();
    const planId = draftPlan(h);
    const other = h.ledger.createPlan({ name: 'Garden' }, () => false).id;
    const read = await h.buildView(planId);
    const before = agreements(h, planId);
    expect((await h.agree(planId, {}, null)).status).toBe(401);
    // A job token is refused before any plan route sees it.
    expect(await h.agree(planId, {}, createJobTokenAuthority().mint('some-job').reveal())).toMatchObject({ status: 403, body: { error: 'job_token_route_refused' } });
    for (const surface of [{}, { surface: 'chat' }]) {
      expect(await h.call('POST', `/api/plans/${planId}/blueprint/agree`, { revision: read.revision, sha256: read.sha256, ...surface })).toMatchObject({
        status: 403, body: { error: 'build_owner_only', detail: 'Only the owner agrees the Blueprint, on the Plan page. Tell them it is ready to agree.' },
      });
    }
    expect(await h.agree(planId, { selected: [] })).toMatchObject({ status: 400, body: { error: 'plan_invalid', detail: 'the body has an unknown field "selected" (allowed: surface, revision, sha256)' } });
    expect(await h.agree(planId, { revision: 2 })).toMatchObject({ status: 400, body: { error: 'plan_invalid', detail: 'Pantry Pal has no version 2: its newest is version 1' } });
    expect(await h.agree(planId, { sha256: '0'.repeat(64) })).toMatchObject({
      status: 409, body: { error: 'build_changed', detail: 'This is not the build plan of version 1 as GC keeps it: read it again, then agree what you see.' },
    });
    // Margo holds the owner's token: no press while a turn of any plan runs,
    // and the words name the plan whose turn it is. The build view carries
    // no turn (#808 A1): nothing would tell this page when Garden's ends.
    const working = (name: string): string => `Margo is working on ${name} right now. Agree once she has finished, so the Blueprint you agree is the one you read.`;
    for (const [running, name] of [[planId, 'Pantry Pal'], [other, 'Garden']] as const) {
      h.turn.busy = running;
      expect((await h.buildView(planId)).agree).toEqual({ ready: true, words: null });
      expect(await h.agree(planId)).toMatchObject({ status: 409, body: { error: 'planner_working', detail: working(name) } });
    }
    h.turn.busy = null;
    expect(agreements(h, planId)).toEqual(before);
    expect((await h.buildView(planId)).agree).toEqual({ ready: true, words: null });
    // An archived plan takes no press, and says so.
    h.ledger.archivePlan(planId);
    expect((await h.buildView(planId)).agree).toEqual({ ready: false, words: 'Pantry Pal is archived and takes no more changes.' });
    expect(await h.agree(planId)).toMatchObject({ status: 409, body: { error: 'plan_archived', detail: 'Pantry Pal is archived and takes no more changes.' } });
    expect(h.ledger.listPlanBlueprints(planId)).toHaveLength(1);
  });

  it('refuses a draft an agreed Blueprint could not be, by the agreed Blueprint\'s rules, in words the owner can act on, said in the build view before the press', async () => {
    const h = await fixture();
    const refused = async (planId: string, code: string, words: string): Promise<void> => {
      const before = agreements(h, planId);
      expect((await h.buildView(planId)).agree, code).toEqual({ ready: false, words });
      expect(await h.agree(planId, { sha256: (await h.buildView(planId)).sha256 ?? '0'.repeat(64) }), code).toMatchObject({ status: 409, body: { error: code, detail: words } });
      expect(agreements(h, planId), code).toEqual(before);
    };
    // A card waits for the owner.
    const carded = draftPlan(h);
    h.ledger.askPlanQuestions(carded, [COLOURS]);
    const cardWords = '“What colour is a ticked item?” waits for your answer: answer it, then agree the Blueprint.';
    await refused(carded, 'agree_cards_waiting', cardWords);
    // Answered since version 1 was drawn: agree the next one, drawn from it (#808 A2).
    h.ledger.answerPlanQuestion(carded, COLOURS.key, { answer: { kind: 'text', text: 'Green' }, cardRevision: 1 });
    const sinceWords = 'Version 1 of Pantry Pal was drawn before your answer to “What colour is a ticked item?”: agree the next version Margo writes from it.';
    await refused(carded, 'agree_answers_since', sinceWords);
    writeVersion(h, carded, (doc) => ({ ...doc, shape: 'drafting' }));
    expect((await h.buildView(carded)).agree).toEqual({ ready: true, words: null });
    // A note the owner sent waits for Margo.
    const noted = draftPlan(h);
    h.ledger.addPlanNote(noted, { text: 'Call it Basket.', on: { revision: 1, part: 'heist', key: 'shared-list' } });
    h.ledger.sendPlanNotes(noted, {});
    await refused(noted, 'agree_notes_waiting', 'Margo has not closed your note N1 on the heist "shared-list" of the build plan yet: agree once she has, so the Blueprint you agree takes it in.');
    h.ledger.resolvePlanNote(noted, 'N1', { how: 'reply', reply: 'Basket is taken.' });
    expect((await h.buildView(noted)).agree).toEqual({ ready: true, words: null });
    // No build plan; with a card waiting too, both are said, the card first.
    const unbuilt = draftPlan(h, ({ build: _build, ...doc }) => doc);
    const noBuild = 'Version 1 of Pantry Pal has no build plan yet: ask Margo to write one, then agree it.';
    await refused(unbuilt, 'agree_no_build_plan', noBuild);
    h.ledger.askPlanQuestions(unbuilt, [COLOURS]);
    await refused(unbuilt, 'agree_cards_waiting', `${cardWords} ${noBuild}`);
    // A step dashed on a card answered since: the version no longer reads
    // against the plan either, but the version Margo writes from the answer
    // is the one to agree, so the owner is told only that (#808 A2).
    const dashed = draftPlan(h);
    h.ledger.askPlanQuestions(dashed, [COLOURS]);
    writeVersion(h, dashed, dashedOn);
    h.ledger.answerPlanQuestion(dashed, COLOURS.key, { answer: { kind: 'text', text: 'Green' }, cardRevision: 1 });
    expect(h.ledger.planBlueprintAgreeable(dashed)).toMatchObject({ answersSince: [COLOURS.key], redraw: true });
    await refused(dashed, 'agree_answers_since', 'Version 2 of Pantry Pal was drawn before your answer to “What colour is a ticked item?”: agree the next version Margo writes from it.');
    expect(h.agreedFeed).toEqual([]);
  });

  it('reads a draft as the agreed copy the press would write: ready exactly when the planner\'s own agreed write of that copy goes through; an agreed version is not parsed', async () => {
    const h = await fixture();
    const current = (planId: string): Record<string, unknown> => {
      const blueprint = h.ledger.getPlanBlueprint(planId, h.ledger.getPlanView(planId).plan.blueprintRevision);
      if (blueprint.format !== 2) throw new Error('a document revision was expected');
      return blueprint.document as unknown as Record<string, unknown>;
    };
    /** The view's answer, then whether Margo's agreed write of the same document goes through. */
    const both = async (planId: string): Promise<readonly boolean[]> => {
      const ready = (await h.buildView(planId)).agree?.ready === true;
      let written = true;
      try { h.ledger.recordPlanBlueprint(planId, { document: { ...current(planId), shape: 'agreed' } }); } catch { written = false; }
      return [ready, written];
    };
    expect(await both(draftPlan(h))).toEqual([true, true]);
    const carded = draftPlan(h);
    h.ledger.askPlanQuestions(carded, [COLOURS]);
    expect(await both(carded)).toEqual([false, false]);
    const noted = draftPlan(h);
    h.ledger.addPlanNote(noted, { text: 'Call it Basket.', on: { revision: 1, part: 'heist', key: 'shared-list' } });
    h.ledger.sendPlanNotes(noted, {});
    expect(await both(noted)).toEqual([false, false]);
    expect(await both(draftPlan(h, ({ build: _build, ...doc }) => doc))).toEqual([false, false]);
    // A step dashed on a card answered since: the copy fails the planner's
    // parse for a rule that is not the agree's own.
    const dashed = draftPlan(h);
    h.ledger.askPlanQuestions(dashed, [COLOURS]);
    writeVersion(h, dashed, dashedOn);
    h.ledger.answerPlanQuestion(dashed, COLOURS.key, { answer: { kind: 'text', text: 'Green' }, cardRevision: 1 });
    expect(await both(dashed)).toEqual([false, false]);
    // An agreed version is not parsed: its build view stands even when the
    // parse could not run, as a draft's can't.
    const agreed = h.agreedPlan();
    const draft = draftPlan(h);
    const parse = vi.spyOn(h.ledger as never, 'blueprintParseContext' as never).mockImplementation((() => { throw new Error('the parse ran'); }) as never);
    try {
      expect((await h.call('GET', `/api/plans/${agreed}/build`)).status).toBe(200);
      expect((await h.call('GET', `/api/plans/${draft}/build`)).status).toBe(500);
    } finally {
      parse.mockRestore();
    }
    expect((await h.buildView(agreed)).agree).toBeNull();
  });

  it('keeps the version\'s knowledge in the agreed copy: an answer that may be agreed over (a conflict card\'s) stays newer than it, and an ordinary answer since is refused by name', async () => {
    const h = await fixture();
    const planId = h.agreedPlan();
    expect((await h.approve(planId, ['barcode-scanning'], { blueprintFile: false })).status).toBe(200);
    const entry = entriesByHeist(h).get('barcode-scanning')!;
    h.ledger.claimPipelineEntry({ id: entry.id, holder: 'test' });
    h.ledger.addJob({ id: entry.id, repo: REPO, title: 'barcode-scanning', briefing: entry.briefing });
    h.ledger.markPipelineAdmitted({ id: entry.id, jobId: entry.id });
    h.ledger.setJobStatus(entry.id, 'working');
    const conflict = h.ledger.reportPlanConflict({ jobId: entry.id, by: 'minion', body: {
      part: 'requirement-R3', says: 'Adding something takes one scan or a few typed letters.',
      instead: 'The barcode library in package.json reads only QR codes, so a scan can\'t add oat milk.', proof: 'package.json:14 "qr-only-reader": "^2.0.0"',
    } });
    // Margo takes the plan back to a draft; then the owner answers the
    // conflict card, after the draft was drawn.
    writeVersion(h, planId, (doc) => ({ ...doc, shape: 'drafting' }));
    const card = h.ledger.getPlanView(planId).questions.find((question) => question.key === conflict.key)!;
    h.ledger.answerPlanQuestion(planId, conflict.key, { answer: { kind: 'change', text: 'Scanning a QR code is enough.' }, cardRevision: card.cardRevision });
    const read = await h.buildView(planId);
    expect([read.revision, read.shape, read.agree]).toEqual([2, 'drafting', { ready: true, words: null }]);
    expect(await h.agree(planId)).toEqual({ status: 200, body: { revision: 3 } });
    const knew = (revision: number): { answers: Record<string, unknown> } => JSON.parse((h.db.handle.prepare('SELECT knew FROM plan_blueprints WHERE plan_id = ? AND revision = ?').get(planId, revision) as { knew: string }).knew) as { answers: Record<string, unknown> };
    // Drawn from what version 2 was drawn from: the conflict's answer is not
    // among its decisions, and still newer than the agreed version.
    expect(knew(3)).toEqual(knew(2));
    expect(Object.keys(knew(3).answers)).not.toContain(conflict.key);
    expect(h.ledger.getPlanView(planId).questions.find((question) => question.key === conflict.key)?.changedSinceBlueprint).toBe(true);
    // An ordinary card answered since a draft holds it back.
    writeVersion(h, planId, (doc) => ({ ...doc, shape: 'drafting' }));
    h.ledger.askPlanQuestions(planId, [COLOURS]);
    h.ledger.answerPlanQuestion(planId, COLOURS.key, { answer: { kind: 'text', text: 'Green' }, cardRevision: 1 });
    const since = 'Version 4 of Pantry Pal was drawn before your answer to “What colour is a ticked item?”: agree the next version Margo writes from it.';
    expect((await h.buildView(planId)).agree).toEqual({ ready: false, words: since });
    expect(await h.agree(planId)).toMatchObject({ status: 409, body: { error: 'agree_answers_since', detail: since } });
  });

  it('writes nothing of the agreement when its FEED row can\'t be written: no version, no event, no line; the press again then agrees it once', async () => {
    const h = await fixture();
    const planId = draftPlan(h);
    const before = agreements(h, planId);
    h.failures.feed = true;
    expect((await h.agree(planId)).status).toBe(500);
    expect(agreements(h, planId)).toEqual(before);
    expect(h.ledger.listEvents({ limit: 1000 }).filter((event) => event.kind === 'plan.blueprint.agreed')).toEqual([]);
    expect(h.ledger.planBlueprintAgreedFrom(planId, 2)).toBeNull();
    h.failures.feed = false;
    expect(await h.agree(planId)).toEqual({ status: 200, body: { revision: 2 } });
    expect(h.agreedFeed).toEqual([{ id: `plan-blueprint-agreed-${planId}-2`, title: agreedWords(1, 2) }]);
    expect(h.ledger.listPlanMessages(planId).map((message) => message.body)).toEqual([agreedWords(1, 2)]);
  });

  it('says nothing of agreeing a plan with no Blueprint yet, and refuses the press by name', async () => {
    const h = await fixture();
    const planId = h.ledger.createPlan({ name: 'Pantry Pal', repo: REPO }, (name) => name === REPO).id;
    expect((await h.buildView(planId)).agree).toBeNull();
    expect(await h.call('POST', `/api/plans/${planId}/blueprint/agree`, { surface: 'plan-room', revision: 1, sha256: '0'.repeat(64) })).toMatchObject({
      status: 409, body: { error: 'agree_no_blueprint', detail: 'Pantry Pal has no Blueprint yet, so there is nothing to agree.' },
    });
    expect(h.ledger.listPlanBlueprints(planId)).toEqual([]);
  });
});
