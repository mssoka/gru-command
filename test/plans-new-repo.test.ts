import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { PlanError } from '../src/ledger/plans.js';
import { createBuildHandoff } from '../src/plans/build-handoff.js';
import { BLUEPRINT_SECTION_MAX_CHARS, BUILD_HEIST_GOAL_MAX_CHARS, BUILD_HEIST_VERIFY_MAX_CHARS, type BlueprintDocument } from '../src/plans/blueprint-doc.js';
import {
  BLUEPRINT_FILE_HEIST,
  PLAN_BRIEFING_MAX_BYTES,
  planBuildCapture,
  planBuildIntakePlan,
  planHeistBriefing,
  SET_UP_SCOPE,
  SET_UP_VERIFICATION,
  type PlanBuildSource,
} from '../src/plans/build-slice.js';
import { pantryPalAgreedDocument, pantryPalNewRepoDocument } from '../web/mock/plan-examples.js';

/**
 * A plan without a repository (#693 phase 3, docs/PLAN-ROOM.md, "A plan
 * without a repository"): GC creates one when the owner approves, and the
 * plan's first heist sets it up, so its first pull request can become ready
 * to merge.
 */

const cleanups: (() => void)[] = [];
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); });

function ledgerFixture(): LedgerApi {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gc-new-repo-')));
  const db = new LedgerDb(join(root, 'data'));
  cleanups.push(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  return new LedgerApi(db.handle, { bus: new EventBus() });
}

/** Pantry Pal with its cards answered and `document` written. */
function plan(ledger: LedgerApi, document: Record<string, unknown>, repo: string | null = null): string {
  const created = ledger.createPlan({ name: 'Pantry Pal', ...(repo === null ? {} : { repo }) }, (name) => name === 'pantry');
  ledger.askPlanQuestions(created.id, [
    { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
    { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
  ]);
  ledger.answerPlanQuestion(created.id, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
  ledger.answerPlanQuestion(created.id, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
  ledger.recordPlanBlueprint(created.id, { document });
  return created.id;
}

const unused = (): never => { throw new Error('not used by the build view'); };

function viewOf(ledger: LedgerApi, planId: string) {
  return createBuildHandoff({
    ledger,
    intake: { previewPlan: unused, read: unused },
    approval: { review: unused, approve: unused },
    pipeline: { entry: unused, cancel: unused },
    repoPath: () => null,
    busy: () => null,
    notify: () => {},
  }).view(planId);
}

describe('a plan without a repository starts by setting one up', () => {
  it('its one first heist may build no requirement; any other heist, or a plan with a repository, still builds one', () => {
    const ledger = ledgerFixture();
    const planId = plan(ledger, pantryPalNewRepoDocument());
    expect(ledger.getPlanView(planId).blueprint?.revision).toBe(1);

    const twoFirsts = structuredClone(pantryPalNewRepoDocument());
    const heists = (twoFirsts['build'] as { heists: Record<string, unknown>[] }).heists;
    heists.push({ key: 'tidy', title: 'Tidy up', goal: 'Nothing yet.', verify: 'Nothing.', covers: [] });
    const refused = (() => { try { plan(ledger, twoFirsts); } catch (error) { return error; } return null; })();
    expect(refused).toBeInstanceOf(PlanError);
    expect((refused as PlanError).problems).toEqual([
      { path: 'document.build.heists[0].covers', detail: 'names no requirement: every heist builds at least one (R1, R2, …), except the one heist that sets up the new repository, which every other heist waits on' },
      { path: 'document.build.heists[6].covers', detail: 'names no requirement: every heist builds at least one (R1, R2, …), except the one heist that sets up the new repository, which every other heist waits on' },
    ]);
    const withRepo = (() => { try { plan(ledger, pantryPalNewRepoDocument(), 'pantry'); } catch (error) { return error; } return null; })();
    expect((withRepo as PlanError).problems).toEqual([{ path: 'document.build.heists[0].covers', detail: 'names no requirement: every heist builds at least one (R1, R2, …)' }]);
  });

  it('holds every heist, in words Margo and the owner read, until one heist sets the repository up and the others wait on it', () => {
    const ledger = ledgerFixture();
    const two = viewOf(ledger, plan(ledger, pantryPalAgreedDocument()));
    expect(two.limits).toEqual([{
      kind: 'setup',
      heists: ['shared-list', 'barcode-scanning', 'quick-add', 'live-updates', 'offline-ticks'],
      words: 'Pantry Pal\'s repository is new, so one heist sets it up first (how it is tested, a first test and CI) and every other heist waits on it: now Shared list and Barcode scanning wait on nothing.',
    }]);
    expect(viewOf(ledger, plan(ledger, pantryPalNewRepoDocument())).limits).toEqual([]);
    // A plan built in a repository GC did not create is not held.
    expect(viewOf(ledger, plan(ledger, pantryPalAgreedDocument(), 'pantry')).limits).toEqual([]);
  });

  it('gives the set-up heist GC\'s words on what a new repository needs, and makes the Blueprint\'s copy wait on it', () => {
    const ledger = ledgerFixture();
    const planId = plan(ledger, pantryPalNewRepoDocument());
    const source = ledger.planBuildSource(planId, 1);
    expect(source.setUp).toBe(true);
    const intake = planBuildIntakePlan(source, planBuildCapture(source));
    const setUp = intake.heists.find((heist) => heist.id === 'set-up')!;
    expect(setUp.scope.map((statement) => statement.text)).toEqual([SET_UP_SCOPE]);
    expect(setUp.verification.map((statement) => statement.text)).toContain(SET_UP_VERIFICATION);
    expect(SET_UP_SCOPE).toContain('.gru-command/worktree.toml');
    expect(SET_UP_SCOPE).toContain('.github/workflows/ on GitHub, .gitlab-ci.yml on GitLab');
    const sharedList = intake.heists.find((heist) => heist.id === 'shared-list')!;
    expect(sharedList.scope.map((statement) => statement.text)).not.toContain(SET_UP_SCOPE);
    expect(sharedList.dependencies.map((dependency) => [dependency.id, dependency.milestone])).toEqual([['set-up', 'merged']]);
    const copy = intake.heists.find((heist) => heist.id === BLUEPRINT_FILE_HEIST)!;
    expect(copy.dependencies.map((dependency) => [dependency.id, dependency.milestone])).toEqual([['set-up', 'merged']]);

    // In a repository GC did not create, nothing of it.
    const other = ledger.planBuildSource(plan(ledger, pantryPalAgreedDocument(), 'pantry'), 1);
    expect(other.setUp).toBe(false);
    const plain = planBuildIntakePlan(other, planBuildCapture(other));
    expect(plain.heists.flatMap((heist) => heist.scope.map((statement) => statement.text))).not.toContain(SET_UP_SCOPE);
    expect(plain.heists.find((heist) => heist.id === BLUEPRINT_FILE_HEIST)!.dependencies).toEqual([]);
  });

  it('the set-up heist\'s briefing, GC\'s words included, fits with the plan at its largest', () => {
    // Three bytes in UTF-8 for each unit the limits count.
    const wide = (count: number): string => '中'.repeat(count);
    const document: BlueprintDocument = {
      shape: 'agreed',
      sections: { what: wide(BLUEPRINT_SECTION_MAX_CHARS), who: 'A test.', done: 'It is set up.', scope: 'All.', today: null, how: wide(BLUEPRINT_SECTION_MAX_CHARS) },
      requirements: [{ id: 'R1', text: 'One thing.', dropped: false }],
      assumptions: [], ideas: [], flow: null,
      build: { heists: [
        { key: 'set-up', title: 'Set up big', goal: wide(BUILD_HEIST_GOAL_MAX_CHARS), verify: wide(BUILD_HEIST_VERIFY_MAX_CHARS), covers: [], after: [], because: null },
        { key: 'one', title: 'One', goal: 'Do it.', verify: 'It is done.', covers: ['R1'], after: ['set-up'], because: 'it needs the tests' },
      ] },
    };
    const source: PlanBuildSource = { planId: 'plan-big', planName: 'Big', revision: 1, document, decisions: [], setUp: true };
    const capture = planBuildCapture(source);
    const heist = planBuildIntakePlan(source, capture).heists.find((item) => item.id === 'set-up')!;
    const briefing = planHeistBriefing({ proposal: { snapshots: capture.snapshots, workflow: { id: 'w', sha256: 'f'.repeat(64) } as never }, heist, sourcePolicy: 'policy', approval: {} });
    expect(briefing).toContain(JSON.stringify(SET_UP_SCOPE).slice(1, -1));
    expect(Buffer.byteLength(briefing)).toBeLessThanOrEqual(PLAN_BRIEFING_MAX_BYTES);
  });
});
