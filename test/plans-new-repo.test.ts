import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PipelineService } from '../src/dispatch/pipeline.js';
import { IntakeApprovalService } from '../src/intake/approval.js';
import { IntakeService } from '../src/intake/service.js';
import { createPlanServer } from '../src/plans/server.js';
import { createLiveManagedRepoIntakeResolver, managedRepoPathByName } from '../src/repos/managed-names.js';
import { ManagedRepoRegistry } from '../src/repos/registry.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { PlanError, planRepoCreatedOf } from '../src/ledger/plans.js';
import { BuildHandoffError, createBuildHandoff, type BuildHandoff } from '../src/plans/build-handoff.js';
import { addManagedRepo, managedRepoAddProblem, ManagedRepoWriteError } from '../src/config-managed-repos.js';
import { createBuildStatusReader } from '../src/plans/build-status-reader.js';
import { createNewRepoService, defaultGitRunner, gitFailure, NEW_REPO_MARKER, NEW_REPO_STEPS, NewRepoError, reservedNameProblem, SET_UP_CI_SILENT_MS, setUpCiNotRunWords, setUpCiReason, setUpCiWords, suggestRepoName, type NewRepoService, type NewRepoStep } from '../src/plans/new-repo.js';
import { GITLAB_MR_OBSERVED_EVENT, GITLAB_MR_READ_FAILED_EVENT } from '../src/review-inputs/ci-evidence.js';
import { assertNoRealHost, defaultSite, fakeCodeHost, fakeOrg, type FakeCodeHost, type FakeOrg, type FakeSite } from './helpers/fake-code-host.js';
import { BLUEPRINT_SECTION_MAX_CHARS, BUILD_HEIST_GOAL_MAX_CHARS, BUILD_HEIST_VERIFY_MAX_CHARS, type BlueprintDocument } from '../src/plans/blueprint-doc.js';
import {
  BLUEPRINT_FILE_HEIST,
  PLAN_BRIEFING_MAX_BYTES,
  planBuildCapture,
  planBuildIntakePlan,
  planHeistBriefing,
  SET_UP_ACCEPTANCE,
  SET_UP_SCOPE,
  SET_UP_VERIFICATION,
  type PlanBuildSource,
} from '../src/plans/build-slice.js';
import { buildFactsOf, canApprove, firstTicks } from '../src/plans/build-rules.js';
import { pantryPalAgreedDocument, pantryPalNewRepoDocument } from '../web/mock/plan-examples.js';
import { NEW_REPO_STEP_WORDS } from '../web/src/lib/plan-new-repo.js';
import { MANIFEST_RECLAIM_RULE, MANIFEST_SETUP_RULE, renderOnboardingBriefing } from '../src/onboarding/briefing.js';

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
function plan(ledger: LedgerApi, document: Record<string, unknown>, repo: string | null = null, game = false): string {
  const created = ledger.createPlan({ name: 'Pantry Pal', ...(repo === null ? {} : { repo }), ...(game ? { game } : {}) }, (name) => name === 'pantry');
  ledger.askPlanQuestions(created.id, [
    { key: 'data-storage', kind: 'open', question: 'Where should the list live?', context: 'One line is enough.' },
    { key: 'sign-in', kind: 'open', question: 'How should you sign in?', context: 'One line is enough.' },
  ]);
  ledger.answerPlanQuestion(created.id, 'data-storage', { answer: { kind: 'text', text: 'On a small server we rent' }, cardRevision: 1 });
  ledger.answerPlanQuestion(created.id, 'sign-in', { answer: { kind: 'text', text: 'An emailed link, no password' }, cardRevision: 1 });
  ledger.recordPlanBlueprint(created.id, { document }, undefined, { gameDev: game });
  return created.id;
}

const unused = (): never => { throw new Error('not used by the build view'); };

function viewOf(ledger: LedgerApi, planId: string) {
  return createBuildHandoff({
    ledger,
    intake: {
      previewPlan: unused, workflow: () => ({ id: 'w', sha256: 'f'.repeat(64) } as never),
      previewRequestFolder: unused, holdPreview: unused, markPreviewRefused: unused,
    },
    approval: { preparePlan: unused, commitPlan: unused },
    pipeline: { entry: unused, cancel: unused, assess: unused, atomically: unused },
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

    // Its title is GC's, whatever the owner names the repository.
    const named = structuredClone(pantryPalNewRepoDocument());
    (named['build'] as { heists: Record<string, unknown>[] }).heists[0]!['title'] = 'Set up pantry-pal';
    const renamed = (() => { try { plan(ledger, named); } catch (error) { return error; } return null; })();
    expect((renamed as PlanError).problems).toEqual([
      { path: 'document.build.heists[0].title', detail: 'is the heist that sets up the new repository: its title is GC\'s, "Set up the repository", whatever the repository is called' },
    ]);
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
    expect(setUp.acceptance).toEqual([{ text: SET_UP_ACCEPTANCE, traces: [], clarification: true, requirementIds: [] }]);
    expect(setUp.verification.map((statement) => statement.text)).toContain(SET_UP_VERIFICATION);
    expect(SET_UP_SCOPE).toContain('.gru-command/worktree.toml');
    expect(SET_UP_SCOPE).toContain('.github/workflows/ on GitHub, .gitlab-ci.yml on GitLab');
    // Onboarding's rules for any manifest, from the one place they stand in.
    const onboardingBriefing = renderOnboardingBriefing({ repo: 'kitchen', title: 'Onboard kitchen to GC', origin: null });
    for (const rule of [MANIFEST_SETUP_RULE, MANIFEST_RECLAIM_RULE]) {
      expect(SET_UP_SCOPE).toContain(rule);
      expect(onboardingBriefing).toContain(rule);
    }
    expect(SET_UP_VERIFICATION).toContain('setup commands twice');
    const sharedList = intake.heists.find((heist) => heist.id === 'shared-list')!;
    expect(sharedList.scope.map((statement) => statement.text)).not.toContain(SET_UP_SCOPE);
    expect(sharedList.dependencies.map((dependency) => [dependency.id, dependency.milestone])).toEqual([['set-up', 'merged']]);
    const copy = intake.heists.find((heist) => heist.id === BLUEPRINT_FILE_HEIST)!;
    expect(copy.dependencies.map((dependency) => [dependency.id, dependency.milestone])).toEqual([['set-up', 'merged']]);

    // A set-up heist that builds a requirement too gets GC's scope, and its
    // acceptance stays the plan's, with what it builds.
    const covering = ledger.planBuildSource(plan(ledger, oneFirstDocument()), 1);
    const first = planBuildIntakePlan(covering, planBuildCapture(covering)).heists.find((heist) => heist.id === 'shared-list')!;
    expect(first.scope.map((statement) => statement.text)[0]).toBe(SET_UP_SCOPE);
    expect(first.acceptance.map((statement) => [statement.text, statement.requirementIds])).toEqual([
      ['Two people, signed in on two phones, add to the list and both see the same items.', ['R1']],
    ]);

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

// ---------------------------------------------------------------------------
// Creating the repository, against a code host on disk.
// ---------------------------------------------------------------------------

const PLAN = { planId: 'plan-0123456789ab', planName: 'Pantry Pal', approvalId: 'v1-0123456789abcdef' };
const DESCRIPTION = 'Pantry Pal (Gru Command plan plan-0123456789ab)';

interface Sandbox {
  readonly root: string;
  readonly workspace: string;
  readonly configPath: string;
  readonly host: FakeCodeHost;
  readonly managed: string[];
  readonly service: NewRepoService;
}

function sandbox(hosts?: Record<string, FakeSite>, origins: Readonly<Record<string, string>> = {}, registry?: ManagedRepoRegistry): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'gc-new-repo-host-')));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  const instance = join(root, 'instance');
  mkdirSync(instance);
  const configPath = join(instance, 'config.toml');
  const managed = Object.keys(origins);
  writeFileSync(configPath, [`workspace_root = "${workspace}"`, `managed_repos = [${managed.map((name) => `"${name}"`).join(', ')}]`, '', '[auth]', 'token = "fake-pairing-token"', ''].join('\n'));
  chmodSync(configPath, 0o600);
  for (const [name, url] of Object.entries(origins)) {
    execFileSync('git', ['init', '-q', join(workspace, name)]);
    execFileSync('git', ['-C', join(workspace, name), 'remote', 'add', 'origin', url]);
  }
  const host = fakeCodeHost(root, hosts);
  const env = { GRU_COMMAND_HOME: instance };
  const service = createNewRepoService({
    workspaceRoot: workspace,
    managedRepos: () => registry?.names() ?? managed,
    gh: host.gh,
    glab: host.glab,
    git: host.git,
    configProblem: (name) => managedRepoAddProblem(configPath, name, { env, home: root }),
    addToConfig: (name) => addManagedRepo(configPath, name, { env, home: root, now: () => new Date('2026-12-16T12:00:00.000Z') }),
    manage: (name) => { if (!managed.includes(name)) managed.push(name); registry?.add(name); },
  });
  assertNoRealHost(host);
  return { root, workspace, configPath, host, managed, service };
}

const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const posts = (box: Sandbox): number => box.host.state().calls.filter((call) => call.includes('POST')).length;
const create = (box: Sandbox, steps: NewRepoStep[] = [], name = 'pantry-pal', host = 'github.com') =>
  box.service.create({ ...PLAN, name, host }, (step) => { steps.push(step); });
async function refusal(run: Promise<unknown>): Promise<NewRepoError> {
  try { await run; } catch (error) { if (error instanceof NewRepoError) return error; throw error; }
  throw new Error('expected a refusal, and none came');
}

describe('GC creates a plan\'s repository on the owner\'s approval', () => {
  it('never reaches a real gh, glab or network host: the stand-ins answer, and git may use the local transport only', async () => {
    const box = sandbox();
    expect(execFileSync('/bin/sh', ['-c', 'command -v gh; command -v glab'], { env: box.host.env, encoding: 'utf8' }).trim().split('\n'))
      .toEqual([join(box.host.bin, 'gh'), join(box.host.bin, 'glab')]);
    // A URL the rewriting does not cover fails on the spot.
    const out = await box.host.git(box.workspace, ['ls-remote', 'https://example.invalid/x.git']);
    expect(out.status).not.toBe(0);
    expect(out.stderr).toMatch(/transport 'https' not allowed/u);
    expect(suggestRepoName('Pantry Pal')).toBe('pantry-pal');
    expect(suggestRepoName('Café — Crème brûlée!')).toBe('cafe-creme-brulee');
    expect(suggestRepoName('???')).toBe('new-project');
  });

  it('proves the stand-ins win without forbidding real CLIs in later PATH dirs', () => {
    const box = sandbox();
    const real = join(box.root, 'real-bin');
    mkdirSync(real);
    for (const cli of ['gh', 'glab']) {
      const file = join(real, cli);
      writeFileSync(file, '#!/bin/sh\nexit 0\n');
      chmodSync(file, 0o755);
    }
    const path = box.host.env['PATH'] ?? '';
    // A real gh/glab in a later system dir cannot shadow the stand-ins.
    box.host.env['PATH'] = [path, real].join(delimiter);
    expect(() => assertNoRealHost(box.host)).not.toThrow();
    // One before the stand-ins can: the guard refuses it.
    box.host.env['PATH'] = [real, path].join(delimiter);
    expect(() => assertNoRealHost(box.host)).toThrow(/real gh/u);
  });

  it('says before the press, only reading, where it creates it and whether the name is free', async () => {
    const box = sandbox();
    const ready = await box.service.check({ ...PLAN, name: 'pantry-pal' });
    expect(ready).toMatchObject({ name: 'pantry-pal', host: 'github.com', kind: 'github', account: 'mona', ready: true, words: 'GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.' });
    expect(posts(box)).toBe(0);
    expect(readdirSync(box.workspace)).toEqual([]);
    const words = async (name: string): Promise<string> => (await box.service.check({ ...PLAN, name })).words;
    expect(await words('Pantry_Pal')).toBe('A repository name is lowercase letters, digits and dashes, at most 64, starting and ending with a letter or digit: change the name to fit.');
    mkdirSync(join(box.workspace, 'Taken-Here'));
    expect(await words('taken-here')).toBe('taken-here is taken in your workspace: a folder by that name is there already. Choose another name.');
    box.managed.push('listed');
    expect(await words('listed')).toBe('listed is one of GC\'s repositories already. Choose another name.');
    box.host.update((state) => { state.repos['github.com/mona/elsewhere'] = { private: true, description: 'Mine' }; });
    expect(await words('elsewhere')).toBe('elsewhere is taken on GitHub (mona/elsewhere). Choose another name.');
    box.host.update((state) => { state.hosts['github.com']!.scopes = 'repo'; });
    expect(await words('pantry-pal')).toBe('gh\'s sign-in can\'t push the CI file a new repository needs: run `gh auth refresh -h github.com -s workflow`, then check again.');
    // Over ssh the CI file is pushed with the machine's key, not gh's token.
    box.host.update((state) => { state.hosts['github.com']!.protocol = 'ssh'; });
    expect((await box.service.check({ ...PLAN, name: 'pantry-pal' })).ready).toBe(true);
    box.host.update((state) => { state.hosts['github.com']!.signedIn = false; });
    expect(await words('pantry-pal')).toBe('gh is signed out of github.com: run `gh auth login --hostname github.com`, then try again.');
    box.host.update((state) => { state.hosts['github.com']!.signedIn = true; state.hosts['github.com']!.down = true; });
    expect(await words('pantry-pal')).toBe('GitHub couldn\'t be reached: check the connection, then try again.');
    expect((await box.service.check({ ...PLAN, name: 'pantry-pal', host: 'example.invalid' })).words).toBe('GC doesn\'t create repositories on example.invalid: choose one of the hosts it offers.');
    writeFileSync(box.configPath, readFileSync(box.configPath, 'utf8').replace(/managed_repos = \[[^\]]*\]/u, 'managed_repos = "nothing"'));
    box.host.update((state) => { state.hosts['github.com']!.down = false; });
    expect(await words('pantry-pal')).toBe('GC can\'t add pantry-pal to its settings file, config.toml: managed_repos is not a list of names. Add pantry-pal to managed_repos in that file yourself, then check again.');
    // One GC may not write: said before the press, with no path.
    writeFileSync(box.configPath, readFileSync(box.configPath, 'utf8').replace('managed_repos = "nothing"', 'managed_repos = []'));
    chmodSync(box.configPath, 0o400);
    expect(await words('pantry-pal')).toBe('GC can\'t add pantry-pal to its settings file, config.toml: the file is read-only. Add pantry-pal to managed_repos in that file yourself, then check again.');
    chmodSync(box.configPath, 0o600);
    chmodSync(dirname(box.configPath), 0o500);
    try {
      expect(await words('pantry-pal')).toBe('GC can\'t add pantry-pal to its settings file, config.toml: GC may not write the folder it is in. Add pantry-pal to managed_repos in that file yourself, then check again.');
    } finally {
      chmodSync(dirname(box.configPath), 0o700);
    }
    expect(posts(box)).toBe(0);
  });

  it('creates it in order: GC\'s folder and README, a private repository, the push, config.toml, the registry', async () => {
    const box = sandbox();
    const steps: NewRepoStep[] = [];
    const made = await create(box, steps);
    expect(steps).toEqual(NEW_REPO_STEPS.map((entry) => entry.step));
    const path = join(box.workspace, 'pantry-pal');
    expect(made).toEqual({
      name: 'pantry-pal', path, host: 'github.com', kind: 'github', account: 'mona', owner: 'mona', url: 'https://github.com/mona/pantry-pal.git',
      commit: git(path, 'rev-parse', 'HEAD'), backup: 'config.toml.before-repo-pantry-pal-20261216T120000000Z', ci: null,
    });
    expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('# Pantry Pal\n\nPlanned in Gru Command.\n');
    expect(git(path, 'log', '--format=%an <%ae>|%cn <%ce>|%s')).toBe('Gru Command <gru-command@localhost>|Gru Command <gru-command@localhost>|Start Pantry Pal');
    expect(git(path, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(JSON.parse(readFileSync(join(path, '.git', NEW_REPO_MARKER), 'utf8'))).toEqual({ planId: PLAN.planId, name: 'pantry-pal', host: 'github.com', account: 'mona', owner: 'mona', remote: true });
    expect(box.host.state().repos['github.com/mona/pantry-pal']).toEqual({ private: true, description: DESCRIPTION });
    expect(git(box.host.remote('github.com', 'mona', 'pantry-pal'), 'rev-parse', 'refs/heads/main')).toBe(made.commit);
    expect(readFileSync(box.configPath, 'utf8')).toContain('managed_repos = ["pantry-pal"]');
    expect(box.managed).toEqual(['pantry-pal']);
    expect(readdirSync(box.workspace)).toEqual(['pantry-pal']);
    expect(posts(box)).toBe(1);
    assertNoRealHost(box.host);
  });

  it('a crash between any two steps: the next press finishes it, once, from where it stopped', async () => {
    for (const stop of NEW_REPO_STEPS.map((entry) => entry.step).filter((step) => step !== 'check')) {
      const box = sandbox();
      await expect(box.service.create({ ...PLAN, name: 'pantry-pal', host: 'github.com' }, (step) => {
        if (step === stop) throw new Error(`GC stopped at ${stop}`);
      })).rejects.toThrow(`GC stopped at ${stop}`);
      const made = await create(box);
      const path = join(box.workspace, 'pantry-pal');
      expect(made.commit, stop).toBe(git(path, 'rev-parse', 'HEAD'));
      expect(git(path, 'rev-list', '--count', 'HEAD'), stop).toBe('1');
      expect(posts(box), stop).toBe(1);
      expect(git(box.host.remote('github.com', 'mona', 'pantry-pal'), 'rev-parse', 'refs/heads/main'), stop).toBe(made.commit);
      expect(readdirSync(box.workspace), stop).toEqual(['pantry-pal']);
      expect(readdirSync(join(box.root, 'instance')).filter((entry) => entry.startsWith('config.toml.before-repo-')), stop).toHaveLength(1);
      expect(box.managed, stop).toEqual(['pantry-pal']);
      // And once more: nothing left to do, nothing done twice.
      await create(box);
      expect(posts(box), stop).toBe(1);
    }
  });

  it('never uses a folder or a repository it cannot prove its own, and never deletes one', async () => {
    const box = sandbox();
    mkdirSync(join(box.workspace, 'pantry-pal'));
    writeFileSync(join(box.workspace, 'pantry-pal', 'notes.txt'), 'mine\n');
    expect((await refusal(create(box))).message).toBe('pantry-pal is taken in your workspace: a folder by that name is there already. Choose another name.');
    expect(readFileSync(join(box.workspace, 'pantry-pal', 'notes.txt'), 'utf8')).toBe('mine\n');

    box.host.update((state) => { state.repos['github.com/mona/tins'] = { private: true, description: 'Someone else\'s' }; });
    const tins = await refusal(create(box, [], 'tins'));
    expect([tins.step, tins.message]).toEqual(['remote', 'tins is taken on GitHub (mona/tins). Choose another name.']);
    // Its folder is GC's and stays, for another try under this name.
    expect(existsSync(join(box.workspace, 'tins', '.git', NEW_REPO_MARKER))).toBe(true);

    // GC's description, but branches GC never pushed.
    const other = box.host.remote('github.com', 'mona', 'jars');
    box.host.update((state) => { state.repos['github.com/mona/jars'] = { private: true, description: DESCRIPTION }; });
    execFileSync('git', ['init', '-q', '--bare', other]);
    const seed = join(box.root, 'seed');
    execFileSync('git', ['init', '-q', '-b', 'dev', seed]);
    execFileSync('git', ['-C', seed, '-c', 'user.name=Someone', '-c', 'user.email=someone@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'theirs']);
    execFileSync('git', ['-C', seed, 'push', '-q', other, 'dev']);
    expect((await refusal(create(box, [], 'jars'))).message).toBe('jars on GitHub holds branches GC didn\'t push: choose another name.');

    // A half-made folder of another plan.
    const staging = join(box.workspace, '.gc-new-crates-0123456789ab');
    mkdirSync(join(staging, '.git'), { recursive: true });
    writeFileSync(join(staging, '.git', NEW_REPO_MARKER), JSON.stringify({ planId: 'plan-ffffffffffff', name: 'crates' }));
    expect((await refusal(create(box, [], 'crates'))).message).toBe('GC\'s half-made folder for crates belongs to another plan: choose another name.');
    expect(existsSync(staging)).toBe(true);
  });

  it('proves the repository private before the first push; a public one gets nothing and the config is not touched', async () => {
    const box = sandbox();
    box.host.update((state) => { state.hosts['github.com']!.createPublic = true; });
    const before = readFileSync(box.configPath, 'utf8');
    const refused = await refusal(create(box));
    expect([refused.step, refused.message]).toEqual(['private', 'GC created pantry-pal on GitHub, but GitHub shows it as public, so GC put nothing in it. Make it private in its Settings, under Danger Zone, then try again.']);
    expect(git(box.host.remote('github.com', 'mona', 'pantry-pal'), 'for-each-ref')).toBe('');
    expect(refused.stays).toBe('pantry-pal is on GitHub now, public and empty: make it private there, then Try again finishes it. With another name it stays there as it is, since GC never deletes a repository; you can delete it on GitHub, in its Settings, under Danger Zone.');
    expect(readFileSync(box.configPath, 'utf8')).toBe(before);
    expect(box.managed).toEqual([]);
    // Made private on the host, the next press finishes it.
    box.host.update((state) => { state.repos['github.com/mona/pantry-pal']!.private = true; });
    expect((await create(box)).name).toBe('pantry-pal');
    expect(posts(box)).toBe(1);
  });

  it('fails in one plain line: no right to create, no network, signed out', async () => {
    const box = sandbox();
    box.host.update((state) => { state.hosts['github.com']!.forbidCreate = true; });
    expect((await refusal(create(box))).message).toBe('GitHub refused to create pantry-pal: gh\'s sign-in may not create repositories for mona. Sign it in again with `gh auth login --hostname github.com`, or ask whoever manages mona on GitHub to allow it, then try again.');
    box.host.update((state) => { state.hosts['github.com']!.forbidCreate = false; state.hosts['github.com']!.down = true; });
    expect((await refusal(create(box))).message).toBe('GitHub couldn\'t be reached: check the connection, then try again.');
    box.host.update((state) => { state.hosts['github.com']!.down = false; state.hosts['github.com']!.signedIn = false; });
    expect((await refusal(create(box))).message).toBe('gh is signed out of github.com: run `gh auth login --hostname github.com`, then try again.');
    // A failure GC can't name a way out of still says what the owner can do.
    box.host.update((state) => { state.hosts['github.com']!.signedIn = true; state.hosts['github.com']!.createStatus = 500; });
    expect((await refusal(create(box))).message).toBe('GitHub refused to create pantry-pal (HTTP 500). Try again; if it fails the same way, ask Gru about it in the chat.');
    expect(posts(box)).toBe(2);
    expect(box.host.state().repos).toEqual({});
    // No CLI: where to get it.
    renameSync(join(box.root, 'fake-bin', 'gh'), join(box.root, 'gh-away'));
    expect((await refusal(create(box))).message).toBe('GC needs the GitHub CLI, gh, to create the repository, and it isn\'t installed on the computer GC runs on: install it from cli.github.com, then try again.');
    renameSync(join(box.root, 'gh-away'), join(box.root, 'fake-bin', 'gh'));

    // config.toml's folder made read-only once the repository is made: the
    // line names no path, and adding the name by hand lets Try again finish.
    const late = sandbox();
    const folder = dirname(late.configPath);
    const lateRun = late.service.create({ ...PLAN, name: 'pantry-pal', host: 'github.com' }, (step) => { if (step === 'config') chmodSync(folder, 0o500); });
    const lateFailure = await refusal(lateRun).finally(() => chmodSync(folder, 0o700));
    expect([lateFailure.step, lateFailure.message]).toEqual(['config', 'GC created pantry-pal on GitHub, but it can\'t add pantry-pal to its settings file, config.toml: GC may not write the folder it is in. Add pantry-pal to managed_repos in that file yourself, then try again.']);
    writeFileSync(late.configPath, readFileSync(late.configPath, 'utf8').replace('managed_repos = []', 'managed_repos = ["pantry-pal"]'));
    chmodSync(folder, 0o500);
    try {
      expect(await create(late)).toMatchObject({ name: 'pantry-pal', backup: null });
    } finally {
      chmodSync(folder, 0o700);
    }
    expect(posts(late)).toBe(1);
    // A write that fails with a temp path in its error: the owner sees no path.
    const unsaved = sandbox();
    const failedWrite = withRunners(unsaved, { addToConfig: () => { throw new ManagedRepoWriteError('write', "could not write the new config: EACCES: permission denied, open '/srv/fixture/instance/.config.toml.repo-1.tmp'", "GC couldn't write it"); } });
    const unsavedFailure = await refusal(failedWrite.create({ ...PLAN, name: 'pantry-pal', host: 'github.com' }, () => {}));
    expect([unsavedFailure.step, unsavedFailure.message]).toEqual(['config', "GC created pantry-pal on GitHub, but it can't add pantry-pal to its settings file, config.toml: GC couldn't write it. Add pantry-pal to managed_repos in that file yourself, then try again."]);
    expect(unsavedFailure.message).not.toContain('/srv/fixture');
    assertNoRealHost(box.host);
    assertNoRealHost(late.host);
    assertNoRealHost(unsaved.host);
  });

  it('a git failure says what to do: a host it doesn\'t know yet, a key or sign-in it lacks, no network, or ask Gru', () => {
    expect(gitFailure('Host key verification failed.\nfatal: Could not read from remote repository.', 'push to', 'github.com', 'github'))
      .toBe('The computer GC runs on doesn\'t know github.com\'s ssh key yet, so git couldn\'t push to the new repository: run `ssh -T git@github.com` and answer yes, then try again.');
    expect(gitFailure('git@gitlab.com: Permission denied (publickey).', 'read', 'gitlab.com', 'gitlab'))
      .toBe('git couldn\'t sign in to gitlab.com over ssh to read the new repository: add the ssh key of the computer GC runs on to your GitLab account (Preferences, under SSH Keys), then try again.');
    expect(gitFailure('fatal: could not read Username for \'https://github.com\': terminal prompts disabled', 'push to', 'github.com', 'github'))
      .toBe('git couldn\'t sign in to github.com to push to the new repository: run `gh auth setup-git --hostname github.com`, then try again.');
    expect(gitFailure('fatal: unable to access \'https://github.com/mona/pantry-pal.git/\': Could not resolve host: github.com', 'read', 'github.com', 'github'))
      .toBe('GitHub couldn\'t be reached: check the connection, then try again.');
    expect(gitFailure('remote: fatal error in commit_refs', 'push to', 'git.example.org', 'gitlab'))
      .toBe('git couldn\'t push to the new repository on git.example.org: remote: fatal error in commit_refs. Try again; if it fails the same way, ask Gru about it in the chat.');
    // A path in git's line is GC's business: never shown.
    expect(gitFailure('fatal: could not read \'/srv/fixture/workspace/pantry-pal/.git/config\': Permission denied\n', 'push to', 'github.com', 'github'))
      .toBe('git couldn\'t push to the new repository on GitHub: fatal: could not read a file: Permission denied. Try again; if it fails the same way, ask Gru about it in the chat.');
  });

  it('on GitLab, through glab, and on the host the managed repositories use; the owner picks when they use several', async () => {
    const lab = sandbox({ 'gitlab.com': defaultSite('glab', 'mona') }, { kitchen: 'https://gitlab.com/mona/kitchen.git' });
    expect(await lab.service.check({ ...PLAN, name: 'pantry-pal' })).toMatchObject({ host: 'gitlab.com', kind: 'gitlab', account: 'mona', ready: true, words: 'GC will create a private repository, pantry-pal, on GitLab as mona, when you approve.' });
    const made = await create(lab, [], 'pantry-pal', 'gitlab.com');
    expect(made).toMatchObject({ kind: 'gitlab', url: 'https://gitlab.com/mona/pantry-pal.git' });
    expect(lab.host.state().repos['gitlab.com/mona/pantry-pal']).toEqual({ private: true, description: DESCRIPTION });
    expect(git(lab.host.remote('gitlab.com', 'mona', 'pantry-pal'), 'rev-parse', 'refs/heads/main')).toBe(made.commit);
    lab.host.update((state) => { state.hosts['gitlab.com']!.scopes = 'read_api, write_repository'; });
    expect((await lab.service.check({ ...PLAN, name: 'jars' })).words).toBe('glab\'s sign-in can\'t create projects: sign it in again with a token that has the api scope, with `glab auth login --hostname gitlab.com`, then check again.');

    const both = sandbox({ 'github.com': defaultSite('gh', 'mona'), 'gitlab.com': defaultSite('glab', 'mona-lab') }, {
      kitchen: 'git@gitlab.com:mona-lab/kitchen.git', larder: 'https://github.com/mona/larder.git',
    });
    const offered = await both.service.check({ ...PLAN, name: 'pantry-pal' });
    expect(offered.hosts.map((choice) => [choice.host, choice.account, choice.problem])).toEqual([['github.com', 'mona', null], ['gitlab.com', 'mona-lab', null]]);
    expect(offered.host).toBe('github.com');
    expect((await both.service.check({ ...PLAN, name: 'pantry-pal', host: 'gitlab.com' })).words).toBe('GC will create a private repository, pantry-pal, on GitLab as mona-lab, when you approve.');
    // Its managed repository on GitLab is reached over ssh: so is the new one.
    expect((await create(both, [], 'pantry-pal', 'gitlab.com')).url).toBe('git@gitlab.com:mona-lab/pantry-pal.git');
  });

  it('says when the host says CI can\'t run in the new repository, and what to do, without stopping for it', async () => {
    const said = async (cli: 'gh' | 'glab', ci: FakeSite['ci']): Promise<string | null> => {
      const host = cli === 'gh' ? 'github.com' : 'gitlab.com';
      const box = sandbox({ [host]: { ...defaultSite(cli, 'mona'), ci } });
      const made = await create(box, [], 'pantry-pal', host);
      // Created in full whatever CI can do.
      expect(box.managed, `${cli} ${ci}`).toEqual(['pantry-pal']);
      expect(git(box.host.remote(host, 'mona', 'pantry-pal'), 'rev-parse', 'refs/heads/main'), `${cli} ${ci}`).toBe(made.commit);
      assertNoRealHost(box.host);
      return made.ci;
    };
    expect(await said('gh', 'on')).toBeNull();
    expect(await said('gh', 'off')).toBe('GitHub Actions is off for mona/pantry-pal, so its CI can\'t run and the set-up heist can\'t pass: turn Actions on in mona/pantry-pal\'s Settings, under Actions → General.');
    expect(await said('gh', 'local-only')).toBe('mona/pantry-pal may use only its own actions, so its CI can\'t run and the set-up heist can\'t pass: allow GitHub\'s actions in mona/pantry-pal\'s Settings, under Actions → General.');
    expect(await said('glab', 'on')).toBeNull();
    expect(await said('glab', 'off')).toBe('CI/CD is off for mona/pantry-pal, so its CI can\'t run and the set-up heist can\'t pass: turn CI/CD on in mona/pantry-pal\'s Settings, under General → Visibility, project features, permissions.');
    expect(await said('glab', 'no-runner')).toBe('mona/pantry-pal has no runner for its pipelines, so its CI can\'t run and the set-up heist can\'t pass: turn instance runners on in mona/pantry-pal\'s Settings, under CI/CD → Runners, or add a runner of your own.');
    // A reply GC can't read claims nothing: the set-up heist's review is the proof.
    expect(await said('gh', 'unreadable')).toBeNull();
    expect(await said('glab', 'unreadable')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Inside the owner's approval.
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// What GC makes on the host and on disk is its own (#693 review round 1).
// ---------------------------------------------------------------------------

const STAGING = '.gc-new-pantry-pal-0123456789ab';
const README = '# Pantry Pal\n\nPlanned in Gru Command.\n';
const AS = ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid'];
/** A press stopped by a crash as the step starts. */
const crashAt = (box: Sandbox, stop: NewRepoStep, host = 'github.com', name = 'pantry-pal'): Promise<string> =>
  box.service.create({ ...PLAN, name, host }, (step) => { if (step === stop) throw new Error(`stopped at ${stop}`); }).then(() => 'made', (error: Error) => error.message);
/** The sandbox's service with some CLI or git calls answered otherwise. */
function withRunners(box: Sandbox, wrap: { readonly gh?: (args: readonly string[]) => ReturnType<FakeCodeHost['gh']> | null; readonly glab?: (args: readonly string[]) => ReturnType<FakeCodeHost['glab']> | null; readonly git?: (cwd: string, args: readonly string[]) => ReturnType<FakeCodeHost['git']> | null; readonly addToConfig?: () => { readonly status: 'listed' } | { readonly status: 'added'; readonly backup: string } }, managed: () => readonly string[] = () => box.managed): NewRepoService {
  return createNewRepoService({
    workspaceRoot: box.workspace, managedRepos: managed,
    gh: (args) => wrap.gh?.(args) ?? box.host.gh(args), glab: (args) => wrap.glab?.(args) ?? box.host.glab(args),
    git: (cwd, args, options) => wrap.git?.(cwd, args) ?? box.host.git(cwd, args, options),
    configProblem: () => null, addToConfig: () => wrap.addToConfig?.() ?? { status: 'listed' }, manage: () => {},
  });
}
const forged = (path: string, marker: Record<string, unknown> = {}): void => {
  writeFileSync(join(path, '.git', NEW_REPO_MARKER), JSON.stringify({ planId: PLAN.planId, name: 'pantry-pal', host: 'github.com', account: 'mona', remote: false, ...marker }));
};

describe('what GC makes on the host and on disk is its own', () => {
  it('one host and one account: once GC asked a host for it, another host or account is refused by name, before anything is made there', async () => {
    const both = { 'github.com': defaultSite('gh', 'mona'), 'gitlab.com': defaultSite('glab', 'mona') };
    const box = sandbox(both);
    expect(await crashAt(box, 'push')).toBe('stopped at push');
    expect(JSON.parse(readFileSync(join(box.workspace, 'pantry-pal', '.git', NEW_REPO_MARKER), 'utf8'))).toEqual({ planId: PLAN.planId, name: 'pantry-pal', host: 'github.com', account: 'mona', owner: 'mona', remote: true });
    // Offered where it is, and only there.
    const offered = await box.service.check({ ...PLAN, name: 'pantry-pal' });
    expect([offered.hosts.map((choice) => choice.host), offered.ready, offered.words]).toEqual([['github.com'], true, 'GC will finish the private repository pantry-pal it started on GitHub as mona, when you approve.']);
    const elsewhere = 'GC already asked GitHub for pantry-pal as mona: check it on GitHub, or use another name.';
    expect(await box.service.check({ ...PLAN, name: 'pantry-pal', host: 'gitlab.com' })).toMatchObject({ ready: false, words: elsewhere });
    expect([(await refusal(create(box, [], 'pantry-pal', 'gitlab.com'))).message]).toEqual([elsewhere]);
    // Another account on the same host.
    box.host.update((state) => { state.hosts['github.com']!.login = 'mona-work'; });
    const other = 'GC already asked GitHub for pantry-pal as mona: sign gh in as mona again (`gh auth switch --hostname github.com --user mona`), then try again, or use another name.';
    expect((await box.service.check({ ...PLAN, name: 'pantry-pal' })).words).toBe(other);
    expect((await refusal(create(box))).message).toBe(other);
    // The page names the owner it last saw (#805): the sign-in words still come first.
    expect(await box.service.check({ ...PLAN, name: 'pantry-pal', owner: 'mona' })).toMatchObject({ owner: null, ready: false, words: other });
    expect((await refusal(box.service.create({ ...PLAN, name: 'pantry-pal', host: 'github.com', owner: 'mona' }, () => {}))).message).toBe(other);
    expect([posts(box), Object.keys(box.host.state().repos)]).toEqual([1, ['github.com/mona/pantry-pal']]);
    box.host.update((state) => { state.hosts['github.com']!.login = 'mona'; });
    expect((await create(box)).url).toBe('https://github.com/mona/pantry-pal.git');
    expect([posts(box), Object.keys(box.host.state().repos)]).toEqual([1, ['github.com/mona/pantry-pal']]);

    // The host made it, but its answer never came back: asked counts, so
    // another host is refused, and the next press finds it on GitHub.
    const lost = sandbox(both);
    const losing = withRunners(lost, { gh: (args) => (args.includes('POST') ? lost.host.gh(args).then(() => { throw new Error('the answer was lost'); }) : null) });
    expect(await losing.create({ ...PLAN, name: 'pantry-pal', host: 'github.com' }, () => {}).then(() => 'made', (error: Error) => error.message)).toBe('the answer was lost');
    expect(Object.keys(lost.host.state().repos)).toEqual(['github.com/mona/pantry-pal']);
    expect([(await refusal(create(lost, [], 'pantry-pal', 'gitlab.com'))).message]).toEqual([elsewhere]);
    expect((await create(lost)).url).toBe('https://github.com/mona/pantry-pal.git');
    expect(Object.keys(lost.host.state().repos)).toEqual(['github.com/mona/pantry-pal']);

    // Before the host was asked, or after it said no, another host is free.
    const early = sandbox(both);
    expect(await crashAt(early, 'commit')).toBe('stopped at commit');
    expect((await create(early, [], 'pantry-pal', 'gitlab.com')).url).toBe('https://gitlab.com/mona/pantry-pal.git');
    const refused = sandbox(both);
    refused.host.update((state) => { state.hosts['github.com']!.forbidCreate = true; });
    expect((await refusal(create(refused))).step).toBe('remote');
    expect((await refused.service.check({ ...PLAN, name: 'pantry-pal', host: 'gitlab.com' })).words).toBe('GC will create a private repository, pantry-pal, on GitLab as mona, when you approve.');
    for (const sand of [box, lost, early, refused]) assertNoRealHost(sand.host);
  });

  it('offers the pinned host even when the managed repositories are on another or its CLI is signed out, and after a lost answer says asked, not made', async () => {
    const both = { 'github.com': defaultSite('gh', 'mona'), 'gitlab.com': defaultSite('glab', 'mona') };
    // Made on GitHub; the only managed repository is on GitLab: GitHub is still offered.
    const github = sandbox(both, { kitchen: 'https://gitlab.com/mona/kitchen.git' });
    expect(await crashAt(github, 'push')).toBe('stopped at push');
    const offered = await github.service.check({ ...PLAN, name: 'pantry-pal' });
    expect([offered.hosts.map((choice) => choice.host), offered.host, offered.ready, offered.words]).toEqual([
      ['github.com'], 'github.com', true, 'GC will finish the private repository pantry-pal it started on GitHub as mona, when you approve.',
    ]);
    // The mirror: made on GitLab; the only managed repository is on GitHub.
    const gitlab = sandbox(both, { kitchen: 'https://github.com/mona/kitchen.git' });
    expect(await crashAt(gitlab, 'push', 'gitlab.com')).toBe('stopped at push');
    const mirrored = await gitlab.service.check({ ...PLAN, name: 'pantry-pal' });
    expect([mirrored.hosts.map((choice) => choice.host), mirrored.host, mirrored.ready, mirrored.words]).toEqual([
      ['gitlab.com'], 'gitlab.com', true, 'GC will finish the private repository pantry-pal it started on GitLab as mona, when you approve.',
    ]);
    // No managed repository: the pinned host is kept even when its CLI is signed out.
    const out = sandbox(both);
    expect(await crashAt(out, 'push')).toBe('stopped at push');
    out.host.update((state) => { state.hosts['github.com']!.signedIn = false; });
    const signedOut = await out.service.check({ ...PLAN, name: 'pantry-pal' });
    expect([signedOut.hosts.map((choice) => choice.host), signedOut.words]).toEqual([['github.com'], 'gh is signed out of github.com: run `gh auth login --hostname github.com`, then try again.']);
    expect((await out.service.check({ ...PLAN, name: 'pantry-pal', host: 'github.com' })).hosts.map((choice) => choice.host)).toEqual(['github.com']);
    // The answer was lost or the name is someone else's there: the other host
    // hears asked, not made, and GitHub itself says taken.
    const stranger = sandbox(both);
    expect(await crashAt(stranger, 'push')).toBe('stopped at push');
    stranger.host.update((state) => { state.repos['github.com/mona/pantry-pal'] = { private: true, description: 'Someone else\'s' }; });
    expect((await stranger.service.check({ ...PLAN, name: 'pantry-pal' })).words).toBe('pantry-pal is taken on GitHub (mona/pantry-pal). Choose another name.');
    const asked = 'GC already asked GitHub for pantry-pal as mona: check it on GitHub, or use another name.';
    expect((await stranger.service.check({ ...PLAN, name: 'pantry-pal', host: 'gitlab.com' })).words).toBe(asked);
    expect((await refusal(create(stranger, [], 'pantry-pal', 'gitlab.com'))).message).toBe(asked);
    for (const sand of [github, gitlab, out, stranger]) assertNoRealHost(sand.host);
  });

  it('goes on only where every file and commit is its own: the marker alone proves nothing, and a file it did not write is never written over', async () => {
    // The marker copied into a folder with the owner's own README: theirs.
    const copied = sandbox();
    const path = join(copied.workspace, 'pantry-pal');
    execFileSync('git', ['init', '-q', path]);
    writeFileSync(join(path, 'README.md'), 'My own notes, never committed.\n');
    forged(path);
    expect((await copied.service.check({ ...PLAN, name: 'pantry-pal' })).words).toBe('pantry-pal is taken in your workspace: a folder by that name is there already. Choose another name.');
    expect((await refusal(create(copied))).step).toBe('folder');
    expect(readFileSync(join(path, 'README.md'), 'utf8')).toBe('My own notes, never committed.\n');
    // GC's own folder, but another plan's: not this plan's to finish.
    const otherPlan = sandbox();
    expect(await crashAt(otherPlan, 'remote')).toBe('stopped at remote');
    forged(join(otherPlan.workspace, 'pantry-pal'), { planId: 'plan-ffffffffffff' });
    expect((await otherPlan.service.check({ ...PLAN, name: 'pantry-pal' })).words).toBe('pantry-pal is taken in your workspace: a folder by that name is there already. Choose another name.');
    expect((await refusal(create(otherPlan))).step).toBe('folder');
    expect(posts(otherPlan)).toBe(0);
    // Named in another case, or a link to a folder: not GC's.
    const cased = sandbox();
    execFileSync('git', ['init', '-q', join(cased.workspace, 'Pantry-Pal')]);
    forged(join(cased.workspace, 'Pantry-Pal'));
    expect((await refusal(create(cased))).message).toBe('pantry-pal is taken in your workspace: a folder by that name is there already. Choose another name.');
    const linked = sandbox();
    const away = join(linked.root, 'away');
    execFileSync('git', ['init', '-q', away]);
    forged(away);
    symlinkSync(away, join(linked.workspace, 'pantry-pal'));
    expect((await refusal(create(linked))).step).toBe('folder');
    // A half-made folder holding a file GC did not write, or whose .git leads elsewhere.
    const extra = sandbox();
    mkdirSync(join(extra.workspace, STAGING));
    writeFileSync(join(extra.workspace, STAGING, 'notes.txt'), 'mine\n');
    expect((await refusal(create(extra))).message).toBe('GC\'s half-made folder for pantry-pal holds files it did not write: choose another name.');
    const theirs = sandbox();
    const other = join(theirs.root, 'theirs');
    execFileSync('git', ['init', '-q', other]);
    mkdirSync(join(theirs.workspace, STAGING));
    symlinkSync(join(other, '.git'), join(theirs.workspace, STAGING, '.git'));
    expect((await refusal(create(theirs))).step).toBe('folder');
    expect(existsSync(join(other, '.git', NEW_REPO_MARKER))).toBe(false);

    // GC's folder, with a commit that is not GC's alone: a second file, a
    // second commit, or other words in README.md.
    const tampered = async (change: (folder: string) => void): Promise<string> => {
      const box = sandbox();
      expect(await crashAt(box, 'remote')).toBe('stopped at remote');
      const folder = join(box.workspace, 'pantry-pal');
      change(folder);
      const failure = await refusal(create(box));
      expect(posts(box)).toBe(0);
      return `${failure.step}: ${failure.message}`;
    };
    const notOurs = 'commit: pantry-pal\'s folder holds commits GC didn\'t make: choose another name.';
    expect(await tampered((folder) => {
      writeFileSync(join(folder, 'other.txt'), 'x\n');
      git(folder, 'add', 'other.txt');
      git(folder, ...AS, 'commit', '-q', '--amend', '--no-edit');
      rmSync(join(folder, 'other.txt'));
    })).toBe(notOurs);
    expect(await tampered((folder) => { git(folder, ...AS, 'commit', '-q', '--allow-empty', '-m', 'more'); })).toBe(notOurs);
    expect(await tampered((folder) => {
      writeFileSync(join(folder, 'README.md'), '# Something else\n');
      git(folder, 'add', 'README.md');
      git(folder, ...AS, 'commit', '-q', '--amend', '--no-edit');
      writeFileSync(join(folder, 'README.md'), README);
    })).toBe(notOurs);
    // A folder by the name that appears while GC works is never renamed over.
    const raced = sandbox();
    const racing = raced.service.create({ ...PLAN, name: 'pantry-pal', host: 'github.com' }, (step) => { if (step === 'commit') mkdirSync(join(raced.workspace, 'pantry-pal')); });
    expect((await refusal(racing)).message).toBe('pantry-pal is taken in your workspace: a folder by that name is there already. Choose another name.');
    expect(readdirSync(join(raced.workspace, 'pantry-pal'))).toEqual([]);
    expect(existsSync(join(raced.workspace, STAGING, 'README.md'))).toBe(true);
    for (const box of [copied, cased, linked, extra, theirs, raced]) expect(posts(box)).toBe(0);
  });

  it('the repository on the host is GC\'s only when private, so described, holding only GC\'s main, and the folder\'s origin is that repository', async () => {
    // An origin naming another owner's repository: refused before the host is asked.
    const elsewhere = sandbox();
    expect(await crashAt(elsewhere, 'remote')).toBe('stopped at remote');
    git(join(elsewhere.workspace, 'pantry-pal'), 'remote', 'add', 'origin', 'https://github.com/someone/pantry-pal.git');
    expect((await refusal(create(elsewhere))).message).toBe('pantry-pal\'s folder points at another repository: choose another name.');
    expect(posts(elsewhere)).toBe(0);
    // On the host, a main or a branch GC didn't push.
    const pushedBy = async (ref: string): Promise<string> => {
      const box = sandbox();
      expect(await crashAt(box, 'push')).toBe('stopped at push');
      const theirs = join(box.root, 'theirs');
      execFileSync('git', ['init', '-q', '-b', 'main', theirs]);
      git(theirs, ...AS, 'commit', '-q', '--allow-empty', '-m', 'theirs');
      git(theirs, 'push', '-q', box.host.remote('github.com', 'mona', 'pantry-pal'), `HEAD:${ref}`);
      return (await refusal(create(box))).message;
    };
    expect(await pushedBy('refs/heads/main')).toBe('pantry-pal on GitHub holds a main branch GC didn\'t push: choose another name.');
    expect(await pushedBy('refs/heads/notes')).toBe('pantry-pal on GitHub holds branches GC didn\'t push: choose another name.');
    // GC's own, made public by the host: the check and the press say the same.
    const shown = sandbox();
    shown.host.update((state) => { state.hosts['github.com']!.createPublic = true; });
    expect((await refusal(create(shown))).message).toBe('GC created pantry-pal on GitHub, but GitHub shows it as public, so GC put nothing in it. Make it private in its Settings, under Danger Zone, then try again.');
    expect((await shown.service.check({ ...PLAN, name: 'pantry-pal' })).words).toBe('GC made pantry-pal on GitHub, but GitHub shows it as public, so GC put nothing in it. Make it private in its Settings, under Danger Zone, then check again.');
    assertNoRealHost(shown.host);
  });

  it('the owner\'s git settings change nothing: no template, hook, signing or ignore rule of theirs reaches GC\'s commit', async () => {
    const box = sandbox();
    const template = join(box.root, 'template');
    mkdirSync(join(template, 'hooks'), { recursive: true });
    writeFileSync(join(template, 'config'), '[remote "origin"]\n\turl = https://github.com/someone/else.git\n');
    const hooks = join(box.root, 'hooks');
    mkdirSync(hooks);
    for (const hook of ['pre-commit', 'commit-msg', 'pre-push']) {
      writeFileSync(join(hooks, hook), '#!/bin/sh\nexit 1\n');
      chmodSync(join(hooks, hook), 0o755);
    }
    writeFileSync(join(box.root, 'ignore'), '*.md\n');
    writeFileSync(box.host.env['GIT_CONFIG_GLOBAL']!, `[init]\n\ttemplateDir = ${template}\n[core]\n\thooksPath = ${hooks}\n\texcludesFile = ${join(box.root, 'ignore')}\n[commit]\n\tgpgSign = true\n`);
    const made = await create(box);
    expect(made.url).toBe('https://github.com/mona/pantry-pal.git');
    const path = join(box.workspace, 'pantry-pal');
    expect(git(path, 'config', '--get', 'remote.origin.url')).toBe('https://github.com/mona/pantry-pal.git');
    expect(git(path, 'log', '--format=%G?')).toBe('N');
    expect(git(path, 'ls-tree', '-r', '--name-only', 'HEAD')).toBe('README.md');
    assertNoRealHost(box.host);
  });

  it('says what to do when it fails, in words with no command line and no path: too slow, a lock, git signed in as another account, a name the host keeps', async () => {
    // git's own runner says when it was stopped for time, and never its command line.
    const slow = await defaultGitRunner({ ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' })(tmpdir(), ['-c', 'alias.wait=!sleep 2', 'wait'], { timeoutMs: 200 });
    expect([slow.timedOut, slow.stderr.includes('Command failed'), slow.stderr.includes('core.hooksPath')]).toEqual([true, false, false]);
    const box = sandbox();
    const failing = (stderr: string, timedOut = false) => withRunners(box, { git: (_cwd, args) => (args.includes('push') ? Promise.resolve({ status: timedOut ? -1 : 128, stdout: '', stderr, ...(timedOut ? { timedOut: true } : {}) }) : null) });
    const said = async (service: NewRepoService): Promise<string> => (await refusal(service.create({ ...PLAN, name: 'pantry-pal', host: 'github.com' }, () => {}))).message;
    expect(await said(failing('', true))).toBe('git took too long to push to the new repository on GitHub: the connection may be slow, or the computer GC runs on was asleep. Try again.');
    expect(await said(failing('remote: Repository not found.\nfatal: repository \'https://github.com/mona/pantry-pal.git/\' not found\n'))).toBe('git signs in to github.com as another account than mona, so it can\'t see the new repository: run `gh auth setup-git --hostname github.com` so git signs in as gh does, then try again.');
    expect(await said(failing('fatal: the remote end hung up unexpectedly.\n'))).toBe('git couldn\'t push to the new repository on GitHub: fatal: the remote end hung up unexpectedly. Try again; if it fails the same way, ask Gru about it in the chat.');
    // A lock a stopped git left in GC's folder: a way on, and no path.
    const locked = sandbox();
    expect(await crashAt(locked, 'commit')).toBe('stopped at commit');
    writeFileSync(join(locked.workspace, STAGING, '.git', 'index.lock'), '');
    const lock = (await refusal(create(locked))).message;
    expect(lock).toBe('git couldn\'t make pantry-pal\'s first commit: a git command that stopped halfway left a lock in GC\'s folder for it. Ask Gru in the chat to remove the lock, then try again.');
    expect(lock).not.toContain(locked.root);
    // A name GitLab keeps for itself: refused before the press, and never suggested.
    const lab = sandbox({ 'gitlab.com': defaultSite('glab', 'mona') });
    expect(suggestRepoName('New')).toBe('new-project');
    expect((await lab.service.check({ ...PLAN, name: 'new' })).words).toBe('GitLab keeps new for its own pages, so no project can be called that: change the name.');
    expect((await refusal(create(lab, [], 'new', 'gitlab.com'))).message).toBe('GitLab keeps new for its own pages, so no project can be called that: change the name.');
    expect(posts(lab)).toBe(0);
    expect(reservedNameProblem('new', 'github')).toBeNull();
    // A host that won't take a name for a reason it keeps: never only "try again".
    lab.host.update((state) => { state.hosts['gitlab.com']!.createStatus = 400; });
    expect((await refusal(create(lab, [], 'pantry-pal', 'gitlab.com'))).message).toBe('GitLab wouldn\'t create pantry-pal, which usually means it doesn\'t take that name: choose another name.');
    // ...and the next host may still be chosen, since nothing was made.
    expect(JSON.parse(readFileSync(join(lab.workspace, 'pantry-pal', '.git', NEW_REPO_MARKER), 'utf8'))).toMatchObject({ remote: false });
    for (const sand of [box, locked, lab]) assertNoRealHost(sand.host);
  });

  it('reads before the press what the sign-in may do and which hosts it can use; a managed name, a config.toml it can\'t write and a CI read never get past it', async () => {
    // A sign-in without the repo scope.
    const scoped = sandbox({ 'github.com': { ...defaultSite('gh', 'mona'), scopes: 'workflow' } });
    expect((await scoped.service.check({ ...PLAN, name: 'pantry-pal' })).words).toBe('gh\'s sign-in can\'t create private repositories: run `gh auth refresh -h github.com -s repo`, then check again.');
    // With no managed repository to follow, a host GC can't use is no choice while another is.
    const half = sandbox({ 'github.com': defaultSite('gh', 'mona'), 'gitlab.com': { ...defaultSite('glab', 'mona'), signedIn: false } });
    expect((await half.service.check({ ...PLAN, name: 'pantry-pal' })).hosts.map((choice) => choice.host)).toEqual(['github.com']);
    // A name GC manages, with no folder: refused by the press too.
    const managed = sandbox();
    expect((await refusal(withRunners(managed, {}, () => ['pantry-pal']).create({ ...PLAN, name: 'pantry-pal', host: 'github.com' }, () => {}))).message).toBe('pantry-pal is one of GC\'s repositories already. Choose another name.');
    // config.toml that can't take the name: nothing is made on the host.
    const unlisted = sandbox();
    writeFileSync(unlisted.configPath, readFileSync(unlisted.configPath, 'utf8').replace('managed_repos = []', 'managed_repos = "nothing"'));
    expect((await refusal(create(unlisted))).step).toBe('check');
    // A reply that is no HTTP reply, though it names one, is a failure.
    const garbled = withRunners(sandbox(), { gh: (args) => (args.at(-1) === 'user' ? Promise.resolve({ status: 1, stdout: 'warning: HTTP/2.0 200 OK seen\n', stderr: 'gh: odd reply\n' }) : null) });
    expect((await garbled.check({ ...PLAN, name: 'pantry-pal' })).words).toBe('GitHub refused: gh: odd reply. Try again; if it fails the same way, ask Gru about it in the chat.');
    // The CI read failing outright never stops a creation.
    const box = sandbox();
    const quiet = withRunners(box, { gh: (args) => (args.some((arg) => arg.includes('actions/permissions')) ? Promise.resolve({ status: 1, stdout: '', stderr: 'gh: lost\n' }) : null) });
    expect(await quiet.create({ ...PLAN, name: 'pantry-pal', host: 'github.com' }, () => {})).toMatchObject({ name: 'pantry-pal', ci: null });
    for (const sand of [scoped, half, managed, unlisted, box]) expect(posts(sand)).toBe(sand === box ? 1 : 0);
  });
});

const TOKEN = 'new-repo-test-token';

async function approvalFixture(document: Record<string, unknown> = pantryPalNewRepoDocument(), hosts?: Record<string, FakeSite>, game: { readonly listed: boolean } | null = null) {
  const registry = new ManagedRepoRegistry([]);
  const box = sandbox(hosts, {}, registry);
  const dataDir = join(box.root, 'data');
  const db = new LedgerDb(dataDir);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus() });
  const pipeline = new PipelineService({
    ledger, dispatch: { dispatch: vi.fn(async () => ({ settled: Promise.resolve() })) }, capacity: () => ({ capacity: 1, occupied: 1, available: 0, queued: 0 }),
    // #799: the enqueue door asks the same game-repository lookup GC does.
    taskProfiles: {
      isGameRepo: (repo) => game !== null && (game.listed || ledger.gamePlanRepos().includes(repo)),
      resolve: (profile) => ({ profile, runtime: 'claude-code', model: 'opus', thinkingLevel: 'default' }),
      nameable: () => [],
    },
  });
  const intake = new IntakeService({
    dataDir, workspaceRoot: box.workspace, uploadsDir: join(dataDir, 'uploads'),
    managedRepos: createLiveManagedRepoIntakeResolver(box.workspace, registry),
    plans: (planId, revision) => planBuildCapture(ledger.planBuildSource(planId, revision)),
    ...(game === null ? {} : { isGameRepo: (repoPath: string) => game.listed || ledger.gamePlanRepos().includes(basename(repoPath)) }),
  });
  const approval = new IntakeApprovalService({ intake, ledger, pipeline });
  /** Called at each step, after the hand-off recorded it. */
  const atStep: { run: (step: NewRepoStep) => void | Promise<void> } = { run: () => {} };
  const steps: (string | null)[] = [];
  let build: BuildHandoff | null = null;
  const planId = plan(ledger, document, null, game !== null);
  build = createBuildHandoff({
    // As GC wires it: a game repository is in config, or GC created it for
    // a plan the owner marked a game.
    ...(game === null ? {} : {
      gameDev: {
        isGameRepo: (repo: string | null) => repo !== null && (game.listed || ledger.gamePlanRepos().includes(repo)),
        listedInConfig: () => game.listed,
        profileChoices: [
          { profile: 'designer', runtime: 'claude-code' as const, model: 'fable', thinkingLevel: 'default' },
          { profile: 'engineer', runtime: 'claude-code' as const, model: 'opus', thinkingLevel: 'default' },
          { profile: 'quick', runtime: 'claude-code' as const, model: 'sonnet', thinkingLevel: 'default' },
        ],
      },
    }),
    ledger, intake, approval, pipeline,
    repoPath: (name) => managedRepoPathByName(box.workspace, registry.names(), name),
    busy: () => null,
    notify: () => {},
    newRepo: {
      check: box.service.check,
      create: (input, onStep) => box.service.create(input, async (step) => {
        onStep(step);
        steps.push(build!.view(planId).newRepository?.creating?.step ?? null);
        await atStep.run(step);
      }),
    },
    now: () => new Date('2026-12-16T12:00:00.000Z'),
  });
  const plans = createPlanServer({
    config: { auth: { token: TOKEN }, dataDir },
    isManagedRepo: (name) => registry.has(name),
    ledger,
    helpers: { challenge: unused, research: unused, stop: unused, archived: unused, searchAvailable: false },
    films: { start: unused, stop: unused, archived: unused },
    planner: {
      say: () => { throw new Error('no planner in this test'); },
      sendNotes: () => { throw new Error('no planner in this test'); },
      retry: () => { throw new Error('no planner in this test'); },
      turnOf: () => ({ state: 'idle', partial: '' }),
      busy: () => null,
      subscribe: () => () => {},
    },
    build,
  });
  const server: Server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    req.resume();
    if (plans.requestHook(req, res, path)) return;
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.unshift(() => { plans.dispose(); server.close(); pipeline.dispose(); db.close(); });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<{ status: number; body: Record<string, unknown> }> => {
    const response = await fetch(`${base}${path}`, {
      method, headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), ...(signal === undefined ? {} : { signal }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  /** `repository` null: the body names none. */
  const bodyOf = (selected: readonly string[], repository: Record<string, unknown> | null = { name: 'pantry-pal', host: 'github.com' }, blueprintFile = true) => {
    const view = build!.view(planId);
    return { surface: 'plan-room', revision: view.revision, sha256: view.sha256, selected, blueprintFile, ...(repository === null ? {} : { repository }) };
  };
  const approve = (selected: readonly string[], repository?: Record<string, unknown> | null, blueprintFile?: boolean) => build!.approve(planId, bodyOf(selected, repository, blueprintFile));
  return { box, registry, db, ledger, pipeline, intake, build, planId, steps, atStep, call, bodyOf, approve };
}

/** Pantry Pal's agreed build plan with Shared list its one first heist:
 * Barcode scanning waits on it. */
function oneFirstDocument(): Record<string, unknown> {
  const document = structuredClone(pantryPalAgreedDocument());
  const heists = (document['build'] as { heists: Record<string, unknown>[] }).heists;
  heists[1] = { ...heists[1], after: ['shared-list'], because: 'it adds what you scan to the shared list' };
  return document;
}

async function handoffRefusal(run: Promise<unknown>): Promise<BuildHandoffError> {
  try { await run; } catch (error) { if (error instanceof BuildHandoffError) return error; throw error; }
  throw new Error('expected a refusal, and none came');
}

describe('the owner\'s approval creates the repository, then hands the heists over', () => {
  it('for a plan marked a game: its heists go with their profiles, and GC proposes adding the new repository to [game_dev] repos', async () => {
    const document = structuredClone(pantryPalNewRepoDocument());
    const heists = (document['build'] as { heists: Record<string, unknown>[] }).heists;
    for (const heist of heists) heist['profile'] = heist['key'] === 'set-up' ? 'engineer' : 'designer';
    const f = await approvalFixture(document, undefined, { listed: false });
    const before = f.build.view(f.planId);
    expect(before).toMatchObject({ repo: null, gameDev: true });
    expect(before.profiles?.map((choice) => choice.profile)).toEqual(['designer', 'engineer', 'quick']);
    const approved = await f.approve(['set-up']);
    expect(approved.words).toContain('GC created pantry-pal for this game. To make it a game repository in config.toml too, add "pantry-pal" to repos under [game_dev] and restart GC. Until then GC treats it as one, because you marked this plan a game.');
    const setUp = f.ledger.listPipelineEntries().find((row) => row.title === 'Set up the repository')!;
    expect((JSON.parse(setUp.briefing) as { heist: { profile?: string } }).heist.profile).toBe('engineer');
    expect(f.build.view(f.planId)).toMatchObject({ repo: 'pantry-pal', gameDev: true });
    // Listed already (the owner added it ahead): no proposal.
    const listed = await approvalFixture(document, undefined, { listed: true });
    expect((await listed.approve(['set-up'])).words).not.toContain('[game_dev]');
  });

  it('the page names GC\'s steps as GC does', () => {
    const said = (steps: typeof NEW_REPO_STEPS | typeof NEW_REPO_STEP_WORDS) => steps.map((entry) => [entry.step, entry.words('GitHub'), entry.words('git.example.org')]);
    expect(said(NEW_REPO_STEP_WORDS)).toEqual(said(NEW_REPO_STEPS));
  });

  it('names it before the press, creates it on the press with each step shown, and queues the set-up heist and the copy in it', async () => {
    const f = await approvalFixture();
    expect(f.build.view(f.planId)).toMatchObject({ repo: null, newRepository: { suggested: 'pantry-pal', creating: null, failure: null, created: null } });
    const checked = await f.call('GET', `/api/plans/${f.planId}/build/repository?name=pantry-pal`);
    expect(checked).toEqual({ status: 200, body: { check: expect.objectContaining({ ready: true, host: 'github.com', account: 'mona', words: 'GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.' }) } });

    const unnamed = await handoffRefusal(f.approve(['set-up'], null));
    expect([unnamed.code, unnamed.message]).toEqual(['build_no_repository', 'Pantry Pal has no repository yet: name it on the Plan page, and GC creates it when you approve.']);
    expect(posts(f.box)).toBe(0);

    const approved = await f.approve(['set-up']);
    expect(f.steps).toEqual(NEW_REPO_STEPS.map((entry) => entry.step));
    expect(approved.handedOver.map((item) => item.key).sort()).toEqual([BLUEPRINT_FILE_HEIST, 'set-up']);
    const view = f.build.view(f.planId);
    expect(view.repo).toBe('pantry-pal');
    expect(view.newRepository).toMatchObject({ creating: null, failure: null, created: { approvalId: approved.approval.approvalId, name: 'pantry-pal', host: 'github.com', account: 'mona', url: 'https://github.com/mona/pantry-pal.git', ci: null } });
    expect(approved.approval.repo).toBe('pantry-pal');
    expect(f.registry.has('pantry-pal')).toBe(true);
    expect(f.ledger.listEventsAfter(0, { kinds: ['plan.repo-created'], limit: 10 }).map((event) => event.payload)).toEqual([
      expect.objectContaining({ planId: f.planId, approvalId: approved.approval.approvalId, name: 'pantry-pal' }),
    ]);
    // The copy waits on the set-up, in the repository GC just made.
    const rows = new Map(f.ledger.listPipelineEntries().map((row) => [row.title, row]));
    expect([...rows.keys()].sort()).toEqual(['Put the Blueprint in the repository', 'Set up the repository']);
    expect(rows.get('Set up the repository')).toMatchObject({ repo: 'pantry-pal', repoPath: join(f.box.workspace, 'pantry-pal'), prerequisites: [] });
    expect(rows.get('Put the Blueprint in the repository')!.prerequisites).toEqual([expect.objectContaining({ id: rows.get('Set up the repository')!.id, milestone: 'merged' })]);

    // The same press again does nothing more.
    const again = await f.approve(['set-up']);
    expect(again.again).toBe(true);
    expect(posts(f.box)).toBe(1);
    // A press naming another repository for a plan that has one is refused.
    expect((await handoffRefusal(f.approve(['shared-list'], { name: 'other', host: 'github.com' }))).code).toBe('build_overtaken');
    assertNoRealHost(f.box.host);
  });

  it('checks everything else first: a held approval creates nothing', async () => {
    const f = await approvalFixture(pantryPalAgreedDocument());
    const held = await handoffRefusal(f.approve(['shared-list']));
    expect(held.code).toBe('build_held');
    expect(posts(f.box)).toBe(0);
    expect(readdirSync(f.box.workspace)).toEqual([]);

    // The copy alone waits on the set-up.
    const g = await approvalFixture();
    const copyAlone = await handoffRefusal(g.approve([]));
    expect([copyAlone.code, copyAlone.message, copyAlone.details]).toEqual([
      'build_selection', 'The copy of the Blueprint waits on Set up the repository: tick Set up the repository too, or leave the copy out for now.', { heists: ['set-up'] },
    ]);
    expect(posts(g.box)).toBe(0);
  });

  it('the set-up rule ends with the set-up: merged, the plan is an ordinary plan; failed or dropped, it stands and says so', async () => {
    const f = await approvalFixture();
    await f.approve(['set-up']);
    const entry = f.ledger.listPipelineEntries().find((row) => row.title === 'Set up the repository')!;
    const at = '2026-12-16T12:00:00.000Z';
    const job = (status: string | null, state = 'admitted'): void => {
      f.db.handle.prepare('DELETE FROM jobs WHERE id = ?').run('job-set-up');
      if (status !== null) f.db.handle.prepare('INSERT INTO jobs (id, repo, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)').run('job-set-up', 'pantry-pal', 'Set up the repository', status, at, at);
      f.db.handle.prepare('UPDATE pipeline_entries SET state = ?, job_id = ? WHERE id = ?').run(state, status === null ? null : 'job-set-up', entry.id);
    };
    // A second version with two first heists, written while it runs.
    f.ledger.recordPlanBlueprint(f.planId, { document: pantryPalAgreedDocument() });
    const words = (): readonly string[] => f.build.view(f.planId).limits.filter((limit) => limit.kind === 'setup').map((limit) => limit.words);
    const tail = 'so one heist sets it up first (how it is tested, a first test and CI) and every other heist waits on it: now Shared list and Barcode scanning wait on nothing.';
    job('working');
    expect(f.ledger.planSetUp(f.planId)).toEqual({ needed: true, before: null });
    expect(words()).toEqual([`Pantry Pal's repository is new, ${tail}`]);
    job(null, 'failed');
    expect(f.ledger.planSetUp(f.planId)).toEqual({ needed: true, before: 'failed' });
    expect(words()).toEqual([`Pantry Pal's repository isn't set up yet: the heist that set it up failed before it was merged, ${tail}`]);
    job(null, 'cancelled');
    expect(f.ledger.planSetUp(f.planId)).toEqual({ needed: true, before: 'dropped' });
    expect(words()).toEqual([`Pantry Pal's repository isn't set up yet: the heist that set it up was dropped before it was merged, ${tail}`]);
    job('binned');
    expect(words()).toEqual([`Pantry Pal's repository isn't set up yet: the heist that set it up was dropped before it was merged, ${tail}`]);
    // A job marked done closed without a merge: not an observed merge, so the rule stands.
    job('done');
    expect(f.ledger.planSetUp(f.planId)).toEqual({ needed: true, before: 'dropped' });
    expect(words()).toEqual([`Pantry Pal's repository isn't set up yet: the heist that set it up was dropped before it was merged, ${tail}`]);
    // Still set up first: a version whose first heist builds nothing is the set-up.
    expect(() => f.ledger.recordPlanBlueprint(f.planId, { document: pantryPalNewRepoDocument() })).not.toThrow();

    job('merged');
    expect(f.ledger.planSetUp(f.planId)).toEqual({ needed: false, before: null });
    expect(f.build.view(f.planId).limits).toEqual([]);
    // Merged: no hold for two first heists, a heist that builds nothing is
    // refused, and the one first heist gets no set-up briefing.
    f.ledger.recordPlanBlueprint(f.planId, { document: pantryPalAgreedDocument() });
    expect(f.build.view(f.planId).limits).toEqual([]);
    const refused = (() => { try { f.ledger.recordPlanBlueprint(f.planId, { document: pantryPalNewRepoDocument() }); } catch (error) { return error; } return null; })();
    expect((refused as PlanError).problems).toEqual([{ path: 'document.build.heists[0].covers', detail: 'names no requirement: every heist builds at least one (R1, R2, …)' }]);
    const latest = f.ledger.recordPlanBlueprint(f.planId, { document: oneFirstDocument() }).revision;
    const source = f.ledger.planBuildSource(f.planId, latest);
    expect([source.setUp, source.setUpBefore]).toEqual([false, undefined]);
    const intake = planBuildIntakePlan(source, planBuildCapture(source));
    expect(intake.heists.flatMap((heist) => heist.scope.map((statement) => statement.text))).not.toContain(SET_UP_SCOPE);
    expect(intake.heists.find((heist) => heist.id === BLUEPRINT_FILE_HEIST)!.dependencies).toEqual([]);
    assertNoRealHost(f.box.host);
  });

  /** The set-up's entry becomes a job with this status, as GC sees it move. */
  const setUpJob = (f: Awaited<ReturnType<typeof approvalFixture>>, status: string): void => {
    const entry = f.ledger.listPipelineEntries().find((row) => row.title === 'Set up the repository')!;
    f.db.handle.prepare('INSERT INTO jobs (id, repo, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET status = excluded.status')
      .run('job-set-up', 'pantry-pal', 'Set up the repository', status, '2026-12-16T12:00:00.000Z', '2026-12-16T12:00:00.000Z');
    f.db.handle.prepare('UPDATE pipeline_entries SET state = ?, job_id = ? WHERE id = ?').run('admitted', 'job-set-up', entry.id);
  };
  /** The page's answers and the summary's, from one reader that stays up. */
  const standing = (f: Awaited<ReturnType<typeof approvalFixture>>) => {
    const reader = createBuildStatusReader({ ledger: f.ledger, repoPath: (name) => managedRepoPathByName(f.box.workspace, f.registry.names(), name) });
    return () => {
      const { plan: record, blueprint } = f.ledger.getPlanView(f.planId);
      const document = blueprint?.format === 2 ? blueprint.document : null;
      const view = f.build.view(f.planId);
      const facts = buildFactsOf(document!.build!, view, true);
      return {
        setUp: view.heists.find((heist) => heist.key === 'set-up')?.handover,
        changes: view.heists.flatMap((heist) => heist.changes),
        ticks: [...firstTicks(facts)],
        copy: view.blueprintFile.current,
        limits: view.limits.length,
        page: canApprove(facts, { agreed: document!.shape === 'agreed', repo: true }),
        summary: reader.status(record)!.summary.approvable,
      };
    };
  };

  it('the copy names the profile the owner chose, and is current right after the approval (#815)', async () => {
    const document = structuredClone(pantryPalNewRepoDocument());
    const heists = (document['build'] as { heists: { key: string; profile?: string }[] }).heists;
    for (const heist of heists) heist.profile = 'engineer';
    const f = await approvalFixture(document, undefined, { listed: true });
    const press = { ...f.bodyOf(heists.map((heist) => heist.key)), profiles: { 'barcode-scanning': 'quick' } } as const;
    expect((await f.build.approve(f.planId, press)).again).toBe(false);
    expect(f.build.view(f.planId).blueprintFile.current).toBe(true);
    // The same press again reads the profiles it chose, too (#819).
    const entries = f.ledger.listPipelineEntries().length;
    expect((await f.build.approve(f.planId, press)).again).toBe(true);
    expect(f.ledger.listPipelineEntries()).toHaveLength(entries);
    const copy = f.ledger.listPipelineEntries().find((row) => row.title === 'Put the Blueprint in the repository')!;
    expect(copy.briefing).toContain('quick');
    const scanning = f.ledger.listPipelineEntries().find((row) => row.title === 'Barcode scanning')!;
    expect(JSON.parse(scanning.briefing)).toMatchObject({ heist: { profile: 'quick' } });
    assertNoRealHost(f.box.host);
  });

  it('a merged set-up reads handed over as it was, with nothing to approve, on the page and in the summary (#812)', async () => {
    for (const game of [null, { listed: true }]) {
      const document = structuredClone(pantryPalNewRepoDocument());
      const heists = (document['build'] as { heists: { key: string; profile?: string }[] }).heists;
      if (game !== null) for (const heist of heists) heist.profile = 'engineer';
      const f = await approvalFixture(document, undefined, game);
      await f.approve(heists.map((heist) => heist.key));
      const read = standing(f);
      const done = { setUp: 'handed-over', changes: [], ticks: [], copy: true, limits: 0, page: false, summary: false };
      setUpJob(f, 'working');
      expect(read()).toEqual(done);
      setUpJob(f, 'merged');
      expect(f.ledger.planSetUp(f.planId).needed).toBe(false);
      expect(read()).toEqual(done);
      assertNoRealHost(f.box.host);
    }
  });

  it('with only the copy left out, a merged set-up leaves only the copy to update (#812)', async () => {
    const f = await approvalFixture();
    const keys = f.build.view(f.planId).heists.map((heist) => heist.key);
    await f.approve(keys, undefined, false);
    setUpJob(f, 'merged');
    expect(standing(f)()).toEqual({ setUp: 'handed-over', changes: [], ticks: [], copy: false, limits: 0, page: false, summary: false });
    const copied = await f.approve([], null);
    expect(copied.handedOver.map((item) => item.key)).toEqual([BLUEPRINT_FILE_HEIST]);
    expect(standing(f)()).toMatchObject({ setUp: 'handed-over', ticks: [], copy: true });
  });

  it('a heist that waits on the merged set-up is approved without handing the set-up over again (#812)', async () => {
    const f = await approvalFixture();
    await f.approve(['set-up']);
    const read = standing(f);
    const before = read();
    setUpJob(f, 'merged');
    const after = read();
    expect(after).toEqual(before);
    expect(after.ticks).not.toContain('set-up');
    expect([after.page, after.summary]).toEqual([true, true]);
    const setUp = f.ledger.listPipelineEntries().find((row) => row.title === 'Set up the repository')!;
    const next = await f.approve(['shared-list'], null);
    expect(next.handedOver.map((item) => item.key)).toEqual(['shared-list']);
    const rows = f.ledger.listPipelineEntries();
    expect(rows.filter((row) => row.title === 'Set up the repository')).toHaveLength(1);
    expect(rows.find((row) => row.title === 'Shared list')!.prerequisites).toEqual([expect.objectContaining({ id: setUp.id, milestone: 'merged' })]);
  });

  it('a version the set-up rule held is offered by the summary too once the set-up merges (#812)', async () => {
    const f = await approvalFixture();
    await f.approve(['set-up']);
    f.ledger.recordPlanBlueprint(f.planId, { document: pantryPalAgreedDocument() });
    const read = standing(f);
    setUpJob(f, 'working');
    expect(read()).toMatchObject({ limits: 1, page: false, summary: false });
    setUpJob(f, 'merged');
    expect(read()).toMatchObject({ limits: 0, page: true, summary: true });
  });

  it('a merged set-up that builds a requirement stays handed over beside a new first heist (#812)', async () => {
    const f = await approvalFixture(oneFirstDocument());
    await f.approve(['shared-list']);
    const entry = f.ledger.listPipelineEntries().find((row) => row.title === 'Shared list')!;
    f.db.handle.prepare('INSERT INTO jobs (id, repo, title, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('job-set-up', 'pantry-pal', 'Shared list', 'merged', '2026-12-16T12:00:00.000Z', '2026-12-16T12:00:00.000Z');
    f.db.handle.prepare('UPDATE pipeline_entries SET state = ?, job_id = ? WHERE id = ?').run('admitted', 'job-set-up', entry.id);
    // Barcode scanning waits on nothing now: two first heists, Shared list as it was.
    f.ledger.recordPlanBlueprint(f.planId, { document: pantryPalAgreedDocument() });
    const read = standing(f);
    const now = read();
    expect(f.build.view(f.planId).heists.find((heist) => heist.key === 'shared-list')).toMatchObject({ handover: 'handed-over', changes: [] });
    expect(now.ticks).toContain('barcode-scanning');
    expect(now.ticks).not.toContain('shared-list');
    const approved = await f.approve(now.ticks, null);
    expect(approved.handedOver.map((item) => item.key)).not.toContain('shared-list');
    expect(read()).toMatchObject({ changes: [], ticks: [], copy: true, page: false, summary: false });
  });

  it('a set-up heist whose words changed still reads as a change after its merge (#812)', async () => {
    const f = await approvalFixture();
    await f.approve(['set-up']);
    const document = structuredClone(pantryPalNewRepoDocument());
    (document['build'] as { heists: Record<string, unknown>[] }).heists[0]!['goal'] = 'The repository is ready, with a linter too.';
    f.ledger.recordPlanBlueprint(f.planId, { document });
    setUpJob(f, 'merged');
    const now = standing(f)();
    expect(now.setUp).toBe('started');
    expect(now.ticks).toContain('set-up');
    expect(now.summary).toBe(true);
  });

  it('a failure is one line for the page, recorded, nothing queued; Try again or another name finishes it', async () => {
    const f = await approvalFixture();
    f.box.host.update((state) => { state.hosts['github.com']!.forbidCreate = true; });
    const failed = await handoffRefusal(f.approve(['set-up']));
    expect([failed.code, failed.status, failed.message, failed.details]).toEqual([
      'build_repository', 409, 'GitHub refused to create pantry-pal: gh\'s sign-in may not create repositories for mona. Sign it in again with `gh auth login --hostname github.com`, or ask whoever manages mona on GitHub to allow it, then try again.', { step: 'remote', name: 'pantry-pal', host: 'github.com' },
    ]);
    // Nothing made on the host: nothing stays there.
    expect(f.build.view(f.planId).newRepository?.failure).toMatchObject({ step: 'remote', name: 'pantry-pal', words: failed.message, stays: null });
    expect(f.ledger.listPipelineEntries()).toEqual([]);
    expect(f.ledger.listPlanBuildApprovals(f.planId)).toEqual([]);
    expect(f.registry.names()).toEqual([]);

    // Taken on the host by someone else: Use another name.
    f.box.host.update((state) => {
      state.hosts['github.com']!.forbidCreate = false;
      state.repos['github.com/mona/pantry-pal'] = { private: true, description: 'Someone else\'s' };
    });
    const taken = await f.call('POST', `/api/plans/${f.planId}/build/approve`, f.bodyOf(['set-up']));
    expect(taken).toEqual({ status: 409, body: { error: 'build_repository', detail: 'pantry-pal is taken on GitHub (mona/pantry-pal). Choose another name.', step: 'remote', name: 'pantry-pal', host: 'github.com' } });
    const approved = await f.approve(['set-up'], { name: 'pantry-pal-app', host: 'github.com' });
    expect(approved.approval.repo).toBe('pantry-pal-app');
    expect(f.build.view(f.planId).newRepository?.failure).toBeNull();
    // GC's folder for the first name stays: nothing is ever deleted.
    expect(readdirSync(f.box.workspace).sort()).toEqual(['pantry-pal', 'pantry-pal-app']);

    // A failure GC didn't name says what the computer said, in a word, with no path.
    const h = await approvalFixture();
    chmodSync(h.box.workspace, 0o500);
    const unnamed = await handoffRefusal(h.approve(['set-up'])).finally(() => chmodSync(h.box.workspace, 0o700));
    expect(unnamed.message).toBe('GC couldn\'t create pantry-pal: GC may not write in your workspace folder. Try again; if it fails the same way, ask Gru about it in the chat.');

    // Past the host's step, what GC made there stays: said before another name is chosen.
    const g = await approvalFixture();
    const remote = g.box.host.remote('github.com', 'mona', 'pantry-pal');
    g.atStep.run = (step) => { if (step === 'push') execFileSync('chmod', ['-R', 'a-w', join(remote, 'objects'), join(remote, 'refs')]); };
    const pushFailed = await handoffRefusal(g.approve(['set-up']));
    execFileSync('chmod', ['-R', 'u+w', remote]);
    expect(pushFailed.details).toMatchObject({ step: 'push' });
    expect(g.build.view(g.planId).newRepository?.failure?.stays).toBe('pantry-pal is on GitHub now, private and empty: Try again finishes it. With another name it stays there as it is, since GC never deletes a repository; you can delete it on GitHub, in its Settings, under Danger Zone.');
    expect(g.ledger.listEventsAfter(0, { kinds: ['plan.repo-failed'], limit: 10 }).map((event) => (event.payload as { stays: unknown }).stays)).toEqual([expect.stringContaining('stays there as it is')]);
    g.atStep.run = () => {};
    expect((await g.approve(['set-up'])).approval.repo).toBe('pantry-pal');
    expect(posts(g.box)).toBe(1);
  });

  it('turns the host\'s reason a CI job never started into plain words with what to do', () => {
    const billing = 'The job was not started because recent account payments have failed or your spending limit needs to be increased.';
    expect(setUpCiReason('github', [billing])).toBe('billing');
    expect(setUpCiWords('github', 'github.com', 'mona/pantry-pal', 'billing')).toBe("GitHub didn't start the job for mona/pantry-pal: the account's payments failed or its spending limit needs raising, so the set-up heist's CI can't run. In GitHub, open Settings → Billing and plans and fix the payment or raise the spending limit, then run the workflow again.");
    expect(setUpCiReason('gitlab', ['ci_quota_exceeded'])).toBe('minutes');
    expect(setUpCiWords('gitlab', 'gitlab.com', 'mona/pantry-pal', 'minutes')).toContain('the account has used its CI/CD minutes for this month');
    expect(setUpCiReason('gitlab', ['user_not_verified'])).toBe('identity');
    expect(setUpCiWords('gitlab', 'gitlab.com', 'mona/pantry-pal', 'identity')).toContain('verify its identity (or add a payment method)');
    expect(setUpCiReason('gitlab', ['no_matching_runner'])).toBe('no-runner');
    expect(setUpCiWords('gitlab', 'gitlab.com', 'mona/pantry-pal', 'no-runner')).toContain('no runner is available for it');
    expect(setUpCiWords('github', 'github.com', 'mona/pantry-pal', 'no-runner')).toContain('Settings → Actions → Runners');
    expect(setUpCiReason('github', ['something else'])).toBeNull();
    expect(setUpCiReason('github', [])).toBeNull();
    // An ordinary failing check run is not the host refusing to start a job.
    expect(setUpCiReason('github', ['The job failed: 3 tests failed in billing.test.ts'])).toBeNull();
    expect(setUpCiReason('github', ['Tests timed out after 12 minutes'])).toBeNull();
    expect(setUpCiReason('github', ['The job failed: quota exceeded'])).toBeNull();
    expect(setUpCiReason('gitlab', ['The job was not started because billing failed.'])).toBeNull();
    expect(setUpCiReason('github', ['The job was not started because the repository has used its Actions minutes.'])).toBe('minutes');
    expect(setUpCiReason('github', ['The job was not started: identity verification is required.'])).toBe('identity');
    expect(setUpCiReason('github', ['The job was not started because no matching runner is available.'])).toBe('no-runner');
    expect(setUpCiNotRunWords('gitlab', 'gitlab.com', 'mona/pantry-pal')).toBe("CI hasn't run on mona/pantry-pal's pull request yet: check the repository's CI settings in GitLab, then run the pipeline again.");
  });

  it('puts on the set-up card the host\'s reason its CI job never started, or that CI has not run', async () => {
    const readySetUp = async (hosts?: Record<string, FakeSite>, host = 'github.com') => {
      const f = await approvalFixture(pantryPalNewRepoDocument(), hosts);
      await f.approve(['set-up'], { name: 'pantry-pal', host });
      const entry = f.ledger.listPipelineEntries().find((row) => row.title === 'Set up the repository')!;
      f.db.handle.prepare('INSERT INTO jobs (id, repo, title, status, pr_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run('job-set-up', 'pantry-pal', 'Set up the repository', 'in-review', 'https://github.com/mona/pantry-pal/pull/1', '2026-12-16T12:00:00.000Z', '2026-12-16T12:00:00.000Z');
      f.db.handle.prepare('UPDATE pipeline_entries SET state = ?, job_id = ? WHERE id = ?').run('admitted', 'job-set-up', entry.id);
      const repoPath = (name: string): string | null => managedRepoPathByName(f.box.workspace, f.registry.names(), name);
      const statusAt = (nowMs: number) => {
        const reader = createBuildStatusReader({ ledger: f.ledger, repoPath, now: () => nowMs });
        return reader.status(f.ledger.getPlanView(f.planId).plan)!;
      };
      return { ...f, repoPath, statusAt };
    };
    const at = Date.parse('2026-12-16T12:00:00.000Z');
    const noteOf = (status: ReturnType<typeof readySetUp> extends Promise<infer T> ? T extends { statusAt: (ms: number) => infer S } ? S : never : never): string | undefined =>
      status.heists.find((heist) => heist.key === 'set-up')?.ciNote ?? undefined;

    // GitHub's check-run annotation: payments failed or spending limit.
    const github = await readySetUp();
    expect(noteOf(github.statusAt(at))).toBeUndefined();
    github.ledger.appendCustomEvent({
      kind: 'github.branch-state', jobId: 'job-set-up',
      payload: {
        repo: 'mona/pantry-pal', branch: 'gru/set-up', sha: 'a'.repeat(40), merged: false, pr_open: true, mergeable_state: 'clean',
        pr_number: 1, pr_url: 'https://github.com/mona/pantry-pal/pull/1', merge_commit_sha: null,
        ci: { sha: 'a'.repeat(40), status: 'failed', signature: 'test', failures: [{ name: 'test', conclusion: 'failure', url: null, annotation: 'The job was not started because recent account payments have failed or your spending limit needs to be increased.' }], checks: ['test'] },
      },
    });
    expect(noteOf(github.statusAt(at))).toBe(setUpCiWords('github', 'github.com', 'mona/pantry-pal', 'billing'));

    // A merged set-up keeps no note and the reader stops reading its history.
    github.db.handle.prepare('UPDATE jobs SET status = ? WHERE id = ?').run('merged', 'job-set-up');
    const latest = vi.spyOn(github.ledger, 'latestJobEvent');
    expect(noteOf(github.statusAt(at))).toBeUndefined();
    expect(latest).not.toHaveBeenCalled();
    latest.mockRestore();

    // The host's reason wins over the setting read when GC made the repository.
    const githubOff = await readySetUp({ 'github.com': { ...defaultSite('gh', 'mona'), ci: 'off' } });
    githubOff.ledger.appendCustomEvent({
      kind: 'github.branch-state', jobId: 'job-set-up',
      payload: {
        repo: 'mona/pantry-pal', branch: 'gru/set-up', sha: 'a'.repeat(40), merged: false, pr_open: true, mergeable_state: 'clean',
        pr_number: 1, pr_url: 'https://github.com/mona/pantry-pal/pull/1', merge_commit_sha: null,
        ci: { sha: 'a'.repeat(40), status: 'failed', signature: 'test', failures: [{ name: 'test', conclusion: 'failure', url: null, annotation: 'The job was not started because recent account payments have failed or your spending limit needs to be increased.' }], checks: ['test'] },
      },
    });
    expect(noteOf(githubOff.statusAt(at))).toBe(setUpCiWords('github', 'github.com', 'mona/pantry-pal', 'billing'));

    // GitLab's failure_reason from the failed pipeline's jobs.
    const gitlab = await readySetUp({ 'gitlab.com': defaultSite('glab', 'mona') }, 'gitlab.com');
    gitlab.ledger.appendCustomEvent({
      kind: GITLAB_MR_OBSERVED_EVENT, jobId: 'job-set-up',
      payload: {
        host: 'gitlab.com', project: 'mona/pantry-pal', mr_iid: 1, state: 'opened', head_sha: 'a'.repeat(40),
        head_pipeline: { id: 5, sha: 'a'.repeat(40), status: 'failed', source: 'merge_request_event', web_url: null, failure_reasons: ['user_not_verified'] },
        merge_commit_sha: null, mergeable: 'clean',
      },
    });
    expect(noteOf(gitlab.statusAt(at))).toBe(setUpCiWords('gitlab', 'gitlab.com', 'mona/pantry-pal', 'identity'));
    // A later GitLab read failure leaves the observation (and its reason)
    // standing; it never falls back to "CI hasn't run yet".
    gitlab.ledger.appendCustomEvent({
      kind: GITLAB_MR_READ_FAILED_EVENT, jobId: 'job-set-up',
      payload: { host: 'gitlab.com', project: 'mona/pantry-pal', mr_iid: 1, error_kind: 'other', detail: 'the read failed' },
    });
    expect(noteOf(gitlab.statusAt(at))).toBe(setUpCiWords('gitlab', 'gitlab.com', 'mona/pantry-pal', 'identity'));
    expect(noteOf(gitlab.statusAt(at + SET_UP_CI_SILENT_MS))).toBe(setUpCiWords('gitlab', 'gitlab.com', 'mona/pantry-pal', 'identity'));
    const gitlabNoRunner = await readySetUp({ 'gitlab.com': { ...defaultSite('glab', 'mona'), ci: 'no-runner' } }, 'gitlab.com');
    gitlabNoRunner.ledger.appendCustomEvent({
      kind: GITLAB_MR_OBSERVED_EVENT, jobId: 'job-set-up',
      payload: {
        host: 'gitlab.com', project: 'mona/pantry-pal', mr_iid: 1, state: 'opened', head_sha: 'a'.repeat(40),
        head_pipeline: { id: 5, sha: 'a'.repeat(40), status: 'failed', source: 'merge_request_event', web_url: null, failure_reasons: ['user_not_verified'] },
        merge_commit_sha: null, mergeable: 'clean',
      },
    });
    expect(noteOf(gitlabNoRunner.statusAt(at))).toBe(setUpCiWords('gitlab', 'gitlab.com', 'mona/pantry-pal', 'identity'));

    // No CI observation at all: after a while the card says so; and the
    // host's setting read when GC made the repository comes first.
    const silent = await readySetUp();
    expect(noteOf(silent.statusAt(at + SET_UP_CI_SILENT_MS - 1))).toBeUndefined();
    expect(noteOf(silent.statusAt(at + SET_UP_CI_SILENT_MS))).toBe(setUpCiNotRunWords('github', 'github.com', 'mona/pantry-pal'));
    const off = await readySetUp({ 'github.com': { ...defaultSite('gh', 'mona'), ci: 'off' } });
    expect(noteOf(off.statusAt(at))).toContain('GitHub Actions is off for mona/pantry-pal');
    for (const sand of [github, githubOff, gitlab, gitlabNoRunner, silent, off]) assertNoRealHost(sand.box.host);
  });

  it('a closed page changes nothing: the creation goes on, and the owner finds the result on return', async () => {
    const f = await approvalFixture();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let reached: () => void = () => {};
    const atPush = new Promise<void>((resolve) => { reached = resolve; });
    f.atStep.run = async (step) => { if (step === 'push') { reached(); await gate; } };
    const page = new AbortController();
    const pressed = f.call('POST', `/api/plans/${f.planId}/build/approve`, f.bodyOf(['set-up']), page.signal).catch((error: unknown) => error);
    await atPush;
    expect(f.build.view(f.planId).newRepository?.creating).toMatchObject({ step: 'push', name: 'pantry-pal', host: 'github.com', startedAt: '2026-12-16T12:00:00.000Z' });
    page.abort();
    expect(await pressed).toBeInstanceOf(Error);
    release();
    await vi.waitFor(() => { expect(f.build.view(f.planId).repo).toBe('pantry-pal'); });
    await vi.waitFor(() => { expect(f.ledger.listPlanBuildApprovals(f.planId)).toHaveLength(1); });
    expect(f.build.view(f.planId).newRepository?.creating).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Under an organisation (#805): the account, or one it belongs to.
// ---------------------------------------------------------------------------

/** The paths the CLIs were asked for, in order. */
const apiPaths = (box: Sandbox): string[] => box.host.state().calls.filter((call) => call[1] === 'api').map((call) => call.at(-1) ?? '');
const createUnder = (box: Sandbox, owner: string | undefined, name = 'pantry-pal', host = 'github.com', onStep: (step: NewRepoStep) => void = () => {}) =>
  box.service.create({ ...PLAN, name, host, ...(owner === undefined ? {} : { owner }) }, onStep);
const checkUnder = (box: Sandbox, owner?: string, name = 'pantry-pal', host?: string) =>
  box.service.check({ ...PLAN, name, ...(host === undefined ? {} : { host }), ...(owner === undefined ? {} : { owner }) });
const withOrgs = (orgs: FakeOrg[], change: Partial<FakeSite> = {}, cli: 'gh' | 'glab' = 'gh'): Record<string, FakeSite> =>
  ({ [cli === 'gh' ? 'github.com' : 'gitlab.com']: { ...defaultSite(cli, 'mona'), orgs, ...change } });

describe('#805: the owner chooses where the new repository lives', () => {
  it('with no organisations, the check reads as it always has and offers the account alone', async () => {
    const box = sandbox();
    expect(await checkUnder(box)).toMatchObject({
      account: 'mona', owner: 'mona', owners: [{ owner: 'mona', kind: 'account' }], ownersNote: null, ready: true,
      words: 'GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.',
    });
    const lab = sandbox({ 'gitlab.com': defaultSite('glab', 'mona') });
    expect(await checkUnder(lab)).toMatchObject({
      owner: 'mona', owners: [{ owner: 'mona', kind: 'account' }], ownersNote: null,
      words: 'GC will create a private repository, pantry-pal, on GitLab as mona, when you approve.',
    });
    // The account's own check reads no organisation's rights.
    expect(apiPaths(box).filter((path) => path.startsWith('orgs/') || path.startsWith('user/memberships'))).toEqual([]);
    // The press, with no owner, creates under the account through user/repos, as ever.
    expect((await createUnder(box, undefined)).owner).toBe('mona');
    expect(apiPaths(box)).toContain('user/repos');
    expect(apiPaths(box).some((path) => path.startsWith('orgs/'))).toBe(false);
    assertNoRealHost(box.host);
  });

  it('lists the account first, then its organisations by name; with one chosen the words name both, and the taken read is under it', async () => {
    const box = sandbox(withOrgs([fakeOrg('zeta-labs', 3), fakeOrg('Acme', 1), fakeOrg('octo-org', 2)]));
    const offered = await checkUnder(box);
    expect([offered.owner, offered.owners, offered.ownersNote]).toEqual(['mona', [
      { owner: 'mona', kind: 'account' }, { owner: 'Acme', kind: 'organisation' }, { owner: 'octo-org', kind: 'organisation' }, { owner: 'zeta-labs', kind: 'organisation' },
    ], null]);
    expect(offered.words).toBe('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
    const chosen = await checkUnder(box, 'octo-org');
    expect([chosen.owner, chosen.account, chosen.ready, chosen.words]).toEqual(['octo-org', 'mona', true, 'GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.']);
    // Taken under the organisation, not under the account, and the other way round.
    box.host.update((state) => {
      state.repos['github.com/octo-org/tins'] = { private: true, description: 'Theirs' };
      state.repos['github.com/mona/jars'] = { private: true, description: 'Mine' };
    });
    expect((await checkUnder(box, 'octo-org', 'tins')).words).toBe('tins is taken on GitHub (octo-org/tins). Choose another name.');
    expect((await checkUnder(box, undefined, 'tins')).ready).toBe(true);
    expect((await checkUnder(box, 'octo-org', 'jars')).ready).toBe(true);
    expect(apiPaths(box)).toContain('repos/octo-org/tins');
    expect(posts(box)).toBe(0);
  });

  it('creates it under the organisation: orgs/<org>/repos and never user/repos, and the origin, URL, marker, CI read and result name it', async () => {
    const box = sandbox(withOrgs([fakeOrg('octo-org', 2)], { ci: 'off' }));
    const made = await createUnder(box, 'octo-org');
    const path = join(box.workspace, 'pantry-pal');
    expect(made).toMatchObject({ account: 'mona', owner: 'octo-org', url: 'https://github.com/octo-org/pantry-pal.git' });
    expect(made.ci).toBe('GitHub Actions is off for octo-org/pantry-pal, so its CI can\'t run and the set-up heist can\'t pass: turn Actions on in octo-org/pantry-pal\'s Settings, under Actions → General.');
    expect(apiPaths(box)).toContain('orgs/octo-org/repos');
    expect(apiPaths(box)).not.toContain('user/repos');
    expect(box.host.state().repos).toEqual({ 'github.com/octo-org/pantry-pal': { private: true, description: DESCRIPTION } });
    expect(git(path, 'config', '--get', 'remote.origin.url')).toBe('https://github.com/octo-org/pantry-pal.git');
    expect(git(box.host.remote('github.com', 'octo-org', 'pantry-pal'), 'rev-parse', 'refs/heads/main')).toBe(made.commit);
    expect(JSON.parse(readFileSync(join(path, '.git', NEW_REPO_MARKER), 'utf8'))).toEqual({ planId: PLAN.planId, name: 'pantry-pal', host: 'github.com', account: 'mona', owner: 'octo-org', remote: true });
    // Pressed again: finished, nothing made twice.
    expect((await createUnder(box, 'octo-org')).owner).toBe('octo-org');
    expect(posts(box)).toBe(1);
    // git's sign-in words stay about the account.
    const failing = withRunners(sandbox(withOrgs([fakeOrg('octo-org', 2)])), { git: (_cwd, args) => (args.includes('push') ? Promise.resolve({ status: 128, stdout: '', stderr: 'remote: Repository not found.\n' }) : null) });
    expect((await refusal(failing.create({ ...PLAN, name: 'pantry-pal', host: 'github.com', owner: 'octo-org' }, () => {}))).message)
      .toBe('git signs in to github.com as another account than mona, so it can\'t see the new repository: run `gh auth setup-git --hostname github.com` so git signs in as gh does, then try again.');
    assertNoRealHost(box.host);
  });

  it('when the host won\'t list the organisations, offers the account alone and says why, and the check stays ready', async () => {
    // A classic token without read:org: not even asked.
    const scoped = sandbox(withOrgs([fakeOrg('octo-org', 2)], { scopes: 'repo, workflow' }));
    const hidden = 'GC can\'t see your organisations on GitHub: gh\'s sign-in may not read them. To create the repository in one of them, run `gh auth refresh -h github.com -s read:org`, then check again.';
    expect(await checkUnder(scoped)).toMatchObject({ owner: 'mona', owners: [{ owner: 'mona', kind: 'account' }], ownersNote: hidden, ready: true });
    expect(apiPaths(scoped).some((path) => path.startsWith('user/orgs'))).toBe(false);
    // A token that names no scopes, refused by the host.
    const refused = sandbox(withOrgs([fakeOrg('octo-org', 2)], { scopes: null, orgsStatus: 403 }));
    expect(await checkUnder(refused)).toMatchObject({ owners: [{ owner: 'mona', kind: 'account' }], ownersNote: hidden, ready: true, words: 'GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.' });
    // Any other failure of the read.
    const failed = sandbox(withOrgs([fakeOrg('octo-org', 2)], { orgsStatus: 500 }));
    expect(await checkUnder(failed)).toMatchObject({ owners: [{ owner: 'mona', kind: 'account' }], ownersNote: 'GitHub didn\'t list your organisations just now, so GC offers only mona\'s own account: check again to see them.', ready: true });
    // At the press, an organisation the short list lacks is refused with why.
    expect((await refusal(createUnder(failed, 'octo-org'))).message).toBe('GC doesn\'t create repositories under octo-org on GitHub: choose one of the owners it offers. GitHub didn\'t list your organisations just now, so GC offers only mona\'s own account: check again to see them.');
    const lab = sandbox(withOrgs([fakeOrg('team', 7)], { orgsStatus: 500 }, 'glab'));
    expect(await checkUnder(lab)).toMatchObject({ owners: [{ owner: 'mona', kind: 'account' }], ownersNote: 'GitLab didn\'t list your groups just now, so GC offers only mona\'s own account: check again to see them.', ready: true });
    // An organisation hidden from the token (single sign-on, restricted apps) is no choice.
    const hiddenOrg = sandbox(withOrgs([fakeOrg('octo-org', 2), fakeOrg('sso-org', 4, { listed: false })]));
    expect((await checkUnder(hiddenOrg)).owners.map((entry) => entry.owner)).toEqual(['mona', 'octo-org']);
    for (const box of [scoped, refused, failed, lab, hiddenOrg]) expect(posts(box)).toBe(0);
  });

  it('reads the chosen organisation\'s rights before the press, and only its: a certain no waits with the reason, anything else goes on', async () => {
    const said = async (org: Partial<FakeOrg>): Promise<{ readonly ready: boolean; readonly words: string; readonly paths: string[] }> => {
      const box = sandbox(withOrgs([fakeOrg('octo-org', 2, org), fakeOrg('other-org', 5, { state: 'pending' })]));
      const checked = await checkUnder(box, 'octo-org');
      return { ready: checked.ready, words: checked.words, paths: apiPaths(box) };
    };
    const pending = await said({ state: 'pending' });
    expect([pending.ready, pending.words]).toEqual([false, 'mona is invited to octo-org on GitHub but hasn\'t joined yet, so GC can\'t create repositories there: accept the invitation (https://github.com/orgs/octo-org/invitation), then check again.']);
    const ownersOnly = 'octo-org lets only its owners create private repositories on GitHub, and mona is a member: ask an owner of octo-org to allow members to create them (octo-org\'s Settings, under Member privileges), or choose another owner, then check again.';
    expect(await said({ membersCanCreatePrivate: false })).toMatchObject({ ready: false, words: ownersOnly });
    // A member without admin:org sees no private setting: none may be created at all still says no.
    expect(await said({ membersCanCreatePrivate: null, membersCanCreate: false })).toMatchObject({ ready: false, words: ownersOnly });
    // The membership's own right, when GitHub shows it, is a certain no, for an owner of the organisation too.
    const mayNot = 'GitHub says mona may not create repositories in octo-org: ask an owner of octo-org to allow members to create private repositories (octo-org\'s Settings, under Member privileges), or choose another owner, then check again.';
    expect(await said({ canCreateRepository: false })).toMatchObject({ ready: false, words: mayNot });
    expect(await said({ role: 'admin', canCreateRepository: false })).toMatchObject({ ready: false, words: mayNot });
    expect(await said({ canCreateRepository: true })).toMatchObject({ ready: true });
    // An owner of the organisation may, whatever members may; a setting GC can't see is left to the press.
    const admin = await said({ role: 'admin', membersCanCreatePrivate: false });
    expect([admin.ready, admin.paths.includes('orgs/octo-org')]).toEqual([true, false]);
    expect(await said({ membersCanCreatePrivate: null })).toMatchObject({ ready: true, words: 'GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.' });
    expect(await said({ membersCanCreatePrivate: true, membersCanCreate: false })).toMatchObject({ ready: true });
    // Only the chosen organisation is read; the account's check reads none.
    const read = await said({});
    expect(read.paths.filter((path) => path.includes('octo-org') || path.includes('other-org'))).toEqual(['repos/octo-org/pantry-pal', 'user/memberships/orgs/octo-org', 'orgs/octo-org']);
    const mine = sandbox(withOrgs([fakeOrg('octo-org', 2, { state: 'pending' })]));
    expect((await checkUnder(mine)).ready).toBe(true);
    expect(apiPaths(mine).filter((path) => path.includes('octo-org'))).toEqual([]);
    // A membership GC can't read means go on.
    const unread = withRunners(sandbox(withOrgs([fakeOrg('octo-org', 2, { state: 'pending' })])), { gh: (args) => (args.at(-1)?.startsWith('user/memberships') === true ? Promise.resolve({ status: 1, stdout: '', stderr: 'gh: lost\n' }) : null) });
    expect((await unread.check({ ...PLAN, name: 'pantry-pal', owner: 'octo-org' })).ready).toBe(true);
  });

  it('refuses an owner it does not offer, in the check and at the press, before any API path carries it', async () => {
    const box = sandbox(withOrgs([fakeOrg('octo-org', 2), fakeOrg('sso-org', 4, { listed: false })]));
    for (const owner of ['evil-org', '../../user', 'Octo-Org', 'sso-org', 'octo-org/x']) {
      const checked = await checkUnder(box, owner);
      expect([checked.ready, checked.owner, checked.words], owner).toEqual([false, null, `GC doesn't create repositories under ${owner} on GitHub: choose one of the owners it offers.`]);
      expect(checked.owners.map((entry) => entry.owner), owner).toEqual(['mona', 'octo-org']);
      const pressed = await refusal(createUnder(box, owner));
      expect([pressed.step, pressed.message], owner).toEqual(['check', `GC doesn't create repositories under ${owner} on GitHub: choose one of the owners it offers.`]);
      expect(box.host.state().calls.flat().some((arg) => arg.includes(owner)), owner).toBe(false);
    }
    expect([posts(box), readdirSync(box.workspace)]).toEqual([0, []]);
  });

  it('a half-made folder from before #805 (a marker naming no owner) finishes under the account, and only there', async () => {
    const box = sandbox(withOrgs([fakeOrg('octo-org', 2)]));
    expect(await crashAt(box, 'push')).toBe('stopped at push');
    const marker = join(box.workspace, 'pantry-pal', '.git', NEW_REPO_MARKER);
    writeFileSync(marker, JSON.stringify({ planId: PLAN.planId, name: 'pantry-pal', host: 'github.com', account: 'mona', remote: true }));
    expect(await checkUnder(box)).toMatchObject({
      owner: 'mona', owners: [{ owner: 'mona', kind: 'account' }], ready: true,
      words: 'GC will finish the private repository pantry-pal it started on GitHub as mona, when you approve.',
    });
    expect((await checkUnder(box, 'octo-org')).words).toBe('GC already asked GitHub for pantry-pal as mona: put it under mona again, or use another name.');
    expect((await refusal(createUnder(box, 'octo-org'))).message).toBe('GC already asked GitHub for pantry-pal as mona: put it under mona again, or use another name.');
    const made = await createUnder(box, undefined);
    expect([made.owner, made.url, posts(box)]).toEqual(['mona', 'https://github.com/mona/pantry-pal.git', 1]);
    assertNoRealHost(box.host);
  });

  it('pins the owner once GC asked the host under it: another is refused naming it, and it stays offered when the host lists it no more', async () => {
    const box = sandbox({ ...withOrgs([fakeOrg('octo-org', 2), fakeOrg('Acme', 1)]), 'gitlab.com': defaultSite('glab', 'mona') });
    expect(await createUnder(box, 'octo-org', 'pantry-pal', 'github.com', (step) => { if (step === 'push') throw new Error('stopped at push'); }).then(() => 'made', (error: Error) => error.message)).toBe('stopped at push');
    expect(await checkUnder(box)).toMatchObject({
      host: 'github.com', owner: 'octo-org', owners: [{ owner: 'octo-org', kind: 'organisation' }], ready: true,
      words: 'GC will finish the private repository pantry-pal it started on GitHub under octo-org, as mona, when you approve.',
    });
    const asked = 'GC already asked GitHub for pantry-pal under octo-org, as mona: put it under octo-org again, or use another name.';
    // A refused owner comes back as null: owner is null or one of owners (A1).
    expect(await checkUnder(box, 'mona')).toMatchObject({ owner: null, owners: [{ owner: 'octo-org', kind: 'organisation' }], ready: false, words: asked });
    expect(await checkUnder(box, 'Acme')).toMatchObject({ owner: null, words: asked });
    expect((await refusal(createUnder(box, 'mona'))).message).toBe(asked);
    expect((await refusal(createUnder(box, 'Acme'))).message).toBe(asked);
    expect((await checkUnder(box, undefined, 'pantry-pal', 'gitlab.com')).words).toBe('GC already asked GitHub for pantry-pal under octo-org, as mona: check it on GitHub, or use another name.');
    // Gone from the host's list: still offered, and the press finishes it.
    box.host.update((state) => { state.hosts['github.com']!.orgs = [fakeOrg('Acme', 1)]; });
    expect(await checkUnder(box)).toMatchObject({ owner: 'octo-org', owners: [{ owner: 'octo-org', kind: 'organisation' }], ready: true });
    // Under a pin there is nothing to choose: no note on the list either (A1).
    box.host.update((state) => { state.hosts['github.com']!.orgsStatus = 500; });
    expect(await checkUnder(box)).toMatchObject({ owner: 'octo-org', owners: [{ owner: 'octo-org', kind: 'organisation' }], ownersNote: null, ready: true });
    // A press naming no owner finishes it where GC asked (A2).
    const made = await createUnder(box, undefined);
    expect([made.owner, made.url, posts(box)]).toEqual(['octo-org', 'https://github.com/octo-org/pantry-pal.git', 1]);
    assertNoRealHost(box.host);
  });

  it('on GitLab, a group by its full path, its subgroups too, created with namespace_id', async () => {
    const box = sandbox(withOrgs([fakeOrg('team/kitchen', 42), fakeOrg('team', 7)], {}, 'glab'));
    const checked = await checkUnder(box, 'team/kitchen');
    expect([checked.owners, checked.ready, checked.words]).toEqual([
      [{ owner: 'mona', kind: 'account' }, { owner: 'team', kind: 'organisation' }, { owner: 'team/kitchen', kind: 'organisation' }], true,
      'GC will create a private repository, pantry-pal, on GitLab under team/kitchen, as mona, when you approve.',
    ]);
    const made = await createUnder(box, 'team/kitchen', 'pantry-pal', 'gitlab.com');
    expect([made.owner, made.url]).toEqual(['team/kitchen', 'https://gitlab.com/team/kitchen/pantry-pal.git']);
    const created = box.host.state().calls.find((call) => call.includes('POST'))!;
    expect([created.at(-1), created.includes('namespace_id=42')]).toEqual(['projects', true]);
    expect(box.host.state().repos['gitlab.com/team/kitchen/pantry-pal']).toEqual({ private: true, description: DESCRIPTION });
    expect(git(join(box.workspace, 'pantry-pal'), 'config', '--get', 'remote.origin.url')).toBe('https://gitlab.com/team/kitchen/pantry-pal.git');
    expect(apiPaths(box)).toContain(`projects/${encodeURIComponent('team/kitchen/pantry-pal')}`);
    // GitLab's rights are left to the press: no membership read.
    expect(apiPaths(box).some((path) => path.startsWith('user/memberships') || path.startsWith('orgs/'))).toBe(false);
    // The groups list asks for the role that may create projects.
    expect(apiPaths(box)).toContain('groups?min_access_level=30&per_page=100');
    assertNoRealHost(box.host);
  });

  it('the press\'s refusal in an organisation (GitHub\'s 403, GitLab\'s 400) says the sign-in may not create there, with the ways out, and releases the pin', async () => {
    const box = sandbox(withOrgs([fakeOrg('octo-org', 2, { forbidCreate: true })]));
    const refused = await refusal(createUnder(box, 'octo-org'));
    expect([refused.step, refused.message, refused.stays]).toEqual(['remote', 'GitHub refused to create pantry-pal in octo-org: gh\'s sign-in may not create repositories there. An owner of octo-org can allow members to create private repositories, in octo-org\'s Settings under Member privileges. If octo-org restricts apps, open your GitHub Settings, under Applications → Authorized OAuth Apps → GitHub CLI, and grant it access to octo-org (or request it, for an owner of octo-org to approve). If octo-org requires single sign-on, sign in at https://github.com/orgs/octo-org/sso, then run `gh auth refresh -h github.com`. Then try again.', null]);
    expect(JSON.parse(readFileSync(join(box.workspace, 'pantry-pal', '.git', NEW_REPO_MARKER), 'utf8'))).toMatchObject({ owner: 'octo-org', remote: false });
    expect(box.host.state().repos).toEqual({});
    // Nothing was made: the account may still be chosen.
    expect((await checkUnder(box, 'mona')).words).toBe('GC will create a private repository, pantry-pal, on GitHub as mona, when you approve.');
    expect((await createUnder(box, 'mona')).url).toBe('https://github.com/mona/pantry-pal.git');
    // GitLab says no with 400, the group "is not valid" as a namespace: the same words, not "choose another name".
    const lab = sandbox(withOrgs([fakeOrg('team', 7, { forbidCreate: true })], {}, 'glab'));
    expect((await refusal(createUnder(lab, 'team', 'pantry-pal', 'gitlab.com'))).message).toBe('GitLab refused to create pantry-pal in team: glab\'s sign-in may not create projects there. An owner of team can let your role create them, in its Settings under General → Permissions and group features, "Minimum role required to create projects". Then try again.');
    expect(JSON.parse(readFileSync(join(lab.workspace, 'pantry-pal', '.git', NEW_REPO_MARKER), 'utf8'))).toMatchObject({ host: 'gitlab.com', owner: 'team', remote: false });
    expect((await createUnder(lab, 'mona', 'pantry-pal', 'gitlab.com')).url).toBe('https://gitlab.com/mona/pantry-pal.git');
    assertNoRealHost(box.host);
    assertNoRealHost(lab.host);
  });

  it('remembers the owner a press chose though the host refused it: a check or a press naming none goes back to it, the half-made folder too', async () => {
    const box = sandbox(withOrgs([fakeOrg('octo-org', 2, { forbidCreate: true })]));
    expect((await refusal(createUnder(box, 'octo-org'))).step).toBe('remote');
    // The page reloads and checks with no owner: GC names the organisation, not the account.
    const under = 'GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.';
    expect(await checkUnder(box)).toMatchObject({ owner: 'octo-org', ready: true, words: under });
    // Try again names no owner: the organisation is asked again, never user/repos.
    expect((await refusal(createUnder(box, undefined))).message).toMatch(/^GitHub refused to create pantry-pal in octo-org: /u);
    expect([apiPaths(box).includes('user/repos'), posts(box)]).toEqual([false, 2]);
    // The owner picks the account: GC goes there, and remembers that.
    expect((await createUnder(box, 'mona')).url).toBe('https://github.com/mona/pantry-pal.git');
    expect((await checkUnder(box)).owner).toBe('mona');
    // Stopped in the half-made folder, before the host was asked.
    const half = sandbox(withOrgs([fakeOrg('octo-org', 2)]));
    expect(await createUnder(half, 'octo-org', 'pantry-pal', 'github.com', (step) => { if (step === 'commit') throw new Error('stopped at commit'); }).then(() => 'made', (error: Error) => error.message)).toBe('stopped at commit');
    expect(readdirSync(half.workspace).some((entry) => entry.startsWith('.gc-new-pantry-pal-'))).toBe(true);
    expect(await checkUnder(half)).toMatchObject({ owner: 'octo-org', ready: true, words: under });
    const made = await createUnder(half, undefined);
    expect([made.owner, made.url, apiPaths(half).includes('user/repos')]).toEqual(['octo-org', 'https://github.com/octo-org/pantry-pal.git', false]);
    assertNoRealHost(box.host);
    assertNoRealHost(half.host);
  });

  it('the host\'s other no\'s in an organisation: GitLab\'s "no one" before the press, and GitHub\'s 422 that makes nothing names both causes', async () => {
    const lab = sandbox(withOrgs([fakeOrg('team', 7, { projectCreationLevel: 'noone' }), fakeOrg('crew', 8, { projectCreationLevel: 'maintainer' })], {}, 'glab'));
    expect(await checkUnder(lab, 'team', 'pantry-pal', 'gitlab.com')).toMatchObject({
      owner: 'team', ready: false,
      words: 'team lets no one create projects in it on GitLab: ask an owner of team to choose who may, in its Settings under General → Permissions and group features, "Minimum role required to create projects", or choose another owner, then check again.',
    });
    // A level above Developer is left to the press: the list doesn't say the account's role there.
    expect((await checkUnder(lab, 'crew', 'pantry-pal', 'gitlab.com')).ready).toBe(true);
    expect(posts(lab)).toBe(0);
    const hub = sandbox(withOrgs([fakeOrg('octo-org', 2, { createStatus: 422 })]));
    const refused = await refusal(createUnder(hub, 'octo-org'));
    expect([refused.step, refused.message]).toEqual(['remote', 'GitHub wouldn\'t create pantry-pal in octo-org: either GitHub doesn\'t take that name, or octo-org doesn\'t let gh\'s sign-in create private repositories there. Choose another name; if it fails the same way, ask an owner of octo-org to allow members to create private repositories (octo-org\'s Settings, under Member privileges), then try again.']);
    expect(JSON.parse(readFileSync(join(hub.workspace, 'pantry-pal', '.git', NEW_REPO_MARKER), 'utf8'))).toMatchObject({ owner: 'octo-org', remote: false });
    // Under the account the same answer still means the name.
    const mine = sandbox({ 'github.com': { ...defaultSite('gh', 'mona'), createStatus: 422 } });
    expect((await refusal(createUnder(mine, undefined))).message).toBe('GitHub wouldn\'t create pantry-pal, which usually means it doesn\'t take that name: choose another name.');
    assertNoRealHost(lab.host);
    assertNoRealHost(hub.host);
  });

  it('says when the list is short though the host answered: GitHub left out organisations for single sign-on, or GC read only the first 100', async () => {
    const sso = sandbox(withOrgs([fakeOrg('octo-org', 2), fakeOrg('sso-org', 4, { listed: false })], { orgsSso: true }));
    const ssoNote = 'GitHub left out organisations that require single sign-on, since gh\'s sign-in isn\'t authorised for them: for each, sign in at https://github.com/orgs/<organisation>/sso, then run `gh auth refresh -h github.com` and check again.';
    expect(await checkUnder(sso)).toMatchObject({ owners: [{ owner: 'mona', kind: 'account' }, { owner: 'octo-org', kind: 'organisation' }], ownersNote: ssoNote, ready: true });
    // A token that names no scopes, and no header: no note.
    expect((await checkUnder(sandbox(withOrgs([fakeOrg('octo-org', 2)], { scopes: null })))).ownersNote).toBeNull();
    // A full page of 100 may have more behind it; 99 is the whole list.
    const many = Array.from({ length: 100 }, (_, index) => fakeOrg(`org-${String(index).padStart(3, '0')}`, 100 + index));
    const full = await checkUnder(sandbox(withOrgs(many)));
    expect([full.owners.length, full.ownersNote]).toEqual([101, 'GC read only the first 100 of your organisations on GitHub, so one you belong to may be missing from the list.']);
    expect((await checkUnder(sandbox(withOrgs(many, {}, 'glab')), undefined, 'pantry-pal', 'gitlab.com')).ownersNote).toBe('GC read only the first 100 of your groups on GitLab, so one you belong to may be missing from the list.');
    expect((await checkUnder(sandbox(withOrgs(many.slice(1))))).ownersNote).toBeNull();
    // Both at once: each sentence, in turn.
    const both = await checkUnder(sandbox(withOrgs(many, { orgsSso: true })));
    expect(both.ownersNote).toBe(`${ssoNote} GC read only the first 100 of your organisations on GitHub, so one you belong to may be missing from the list.`);
  });

  it('the host\'s list: sorted by name whatever the case, an entry GC can\'t use dropped, and a read that fails only shortens it', async () => {
    // A plain sort puts every capital first.
    expect((await checkUnder(sandbox(withOrgs([fakeOrg('Zeta', 3), fakeOrg('acme', 1), fakeOrg('Beta', 2)])))).owners.map((entry) => entry.owner)).toEqual(['mona', 'acme', 'Beta', 'Zeta']);
    const answering = (route: string, status: number, body: unknown) => (args: readonly string[]) => (args.at(-1) === route
      ? Promise.resolve({ status: status < 400 ? 0 : 1, stdout: `HTTP/2.0 ${String(status)} OK\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}`, stderr: '' })
      : null);
    const hub = withRunners(sandbox(), { gh: answering('user/orgs?per_page=100', 200, [
      { login: 'octo-org', id: 2 }, { login: 'octo-org', id: 2 }, { login: 'mona', id: 9 }, { login: '../evil', id: 5 }, { login: 'a/b', id: 6 }, { login: 7 }, { id: 3 }, null, 'text', { login: 'Acme', id: 1 },
    ]) });
    expect((await hub.check({ ...PLAN, name: 'pantry-pal' })).owners.map((entry) => entry.owner)).toEqual(['mona', 'Acme', 'octo-org']);
    const lab = withRunners(sandbox({ 'gitlab.com': defaultSite('glab', 'mona') }), { glab: answering('groups?min_access_level=30&per_page=100', 200, [
      { full_path: 'team', id: 7 }, { full_path: 'crew' }, { full_path: 'zero', id: 0 }, { full_path: 'half', id: 1.5 }, { full_path: 'odd', id: '8' }, { full_path: 'a//b', id: 4 }, { full_path: 'team', id: 7 }, { full_path: 'mona', id: 10 },
    ]) });
    expect((await lab.check({ ...PLAN, name: 'pantry-pal' })).owners.map((entry) => entry.owner)).toEqual(['mona', 'team']);
    // A reply that is no list, or a read that fails in the CLI: the account alone, with the note, still ready.
    const unlisted = 'GitHub didn\'t list your organisations just now, so GC offers only mona\'s own account: check again to see them.';
    const odd = withRunners(sandbox(withOrgs([fakeOrg('octo-org', 2)])), { gh: answering('user/orgs?per_page=100', 200, { message: 'odd' }) });
    expect(await odd.check({ ...PLAN, name: 'pantry-pal' })).toMatchObject({ owners: [{ owner: 'mona', kind: 'account' }], ownersNote: unlisted, ready: true });
    const lost = withRunners(sandbox(withOrgs([fakeOrg('octo-org', 2)])), { gh: (args) => (args.at(-1) === 'user/orgs?per_page=100' ? Promise.resolve({ status: 1, stdout: '', stderr: 'error connecting to api.github.com\n' }) : null) });
    expect(await lost.check({ ...PLAN, name: 'pantry-pal' })).toMatchObject({ owners: [{ owner: 'mona', kind: 'account' }], ownersNote: unlisted, ready: true });
  });

  it('on GitLab, a pinned group the host lists no more is pressed by its id, read by its path', async () => {
    const box = sandbox(withOrgs([fakeOrg('team/kitchen', 42)], { createStatus: 500 }, 'glab'));
    // Asked, and the answer lost: the marker pins the group.
    expect((await refusal(createUnder(box, 'team/kitchen', 'pantry-pal', 'gitlab.com'))).message).toMatch(/^GitLab refused to create pantry-pal \(HTTP 500\)/u);
    expect(JSON.parse(readFileSync(join(box.workspace, 'pantry-pal', '.git', NEW_REPO_MARKER), 'utf8'))).toMatchObject({ owner: 'team/kitchen', remote: true });
    box.host.update((state) => {
      const site = state.hosts['gitlab.com']!;
      site.createStatus = null;
      site.orgs = [fakeOrg('team/kitchen', 42, { listed: false })];
    });
    expect(await checkUnder(box, undefined, 'pantry-pal', 'gitlab.com')).toMatchObject({ owner: 'team/kitchen', owners: [{ owner: 'team/kitchen', kind: 'organisation' }], ready: true });
    const made = await createUnder(box, undefined, 'pantry-pal', 'gitlab.com');
    expect([made.owner, made.url]).toEqual(['team/kitchen', 'https://gitlab.com/team/kitchen/pantry-pal.git']);
    expect(apiPaths(box)).toContain(`groups/${encodeURIComponent('team/kitchen')}`);
    expect(box.host.state().calls.filter((call) => call.includes('POST')).map((call) => call.includes('namespace_id=42'))).toEqual([true, true]);
    assertNoRealHost(box.host);
  });

  it('the route and the press take the owner; the created record names it beside the account, and an older record reads as its account', async () => {
    const f = await approvalFixture(pantryPalNewRepoDocument(), withOrgs([fakeOrg('octo-org', 2)]));
    const checked = await f.call('GET', `/api/plans/${f.planId}/build/repository?name=pantry-pal&owner=octo-org`);
    expect(checked).toEqual({ status: 200, body: { check: expect.objectContaining({
      ready: true, account: 'mona', owner: 'octo-org', ownersNote: null,
      owners: [{ owner: 'mona', kind: 'account' }, { owner: 'octo-org', kind: 'organisation' }],
      words: 'GC will create a private repository, pantry-pal, on GitHub under octo-org, as mona, when you approve.',
    }) } });
    expect((await f.call('GET', `/api/plans/${f.planId}/build/repository?name=pantry-pal`)).body['check']).toMatchObject({ owner: 'mona' });
    expect((await f.call('GET', `/api/plans/${f.planId}/build/repository?name=pantry-pal&owner=`)).status).toBe(400);
    expect((await f.call('GET', `/api/plans/${f.planId}/build/repository?name=pantry-pal&owner=${'o'.repeat(201)}`)).status).toBe(400);
    // A body whose owner is no name is refused before the plan is read.
    const shaped = await f.call('POST', `/api/plans/${f.planId}/build/approve`, f.bodyOf(['set-up'], { name: 'pantry-pal', host: 'github.com', owner: 5 }));
    expect([shaped.status, shaped.body['error']]).toEqual([400, 'plan_invalid']);
    // An owner not offered: refused at the press, nothing made, recorded as a failure.
    const stray = await handoffRefusal(f.approve(['set-up'], { name: 'pantry-pal', host: 'github.com', owner: 'evil-org' }));
    expect([stray.code, stray.message]).toEqual(['build_repository', 'GC doesn\'t create repositories under evil-org on GitHub: choose one of the owners it offers.']);
    expect(posts(f.box)).toBe(0);

    const approved = await f.approve(['set-up'], { name: 'pantry-pal', host: 'github.com', owner: 'octo-org' });
    expect(f.build.view(f.planId).newRepository?.created).toMatchObject({ approvalId: approved.approval.approvalId, account: 'mona', owner: 'octo-org', url: 'https://github.com/octo-org/pantry-pal.git' });
    expect(f.ledger.listEventsAfter(0, { kinds: ['plan.repo-created'], limit: 10 }).map((event) => event.payload)).toEqual([expect.objectContaining({ account: 'mona', owner: 'octo-org' })]);
    // The set-up card's CI words name the repository by its owner.
    const entry = f.ledger.listPipelineEntries().find((row) => row.title === 'Set up the repository')!;
    f.db.handle.prepare('INSERT INTO jobs (id, repo, title, status, pr_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run('job-set-up', 'pantry-pal', 'Set up the repository', 'in-review', 'https://github.com/octo-org/pantry-pal/pull/1', '2026-12-16T12:00:00.000Z', '2026-12-16T12:00:00.000Z');
    f.db.handle.prepare('UPDATE pipeline_entries SET state = ?, job_id = ? WHERE id = ?').run('admitted', 'job-set-up', entry.id);
    const reader = createBuildStatusReader({ ledger: f.ledger, repoPath: (name) => managedRepoPathByName(f.box.workspace, f.registry.names(), name), now: () => Date.parse('2026-12-16T12:00:00.000Z') + SET_UP_CI_SILENT_MS });
    expect(reader.status(f.ledger.getPlanView(f.planId).plan)!.heists.find((heist) => heist.key === 'set-up')?.ciNote).toBe(setUpCiNotRunWords('github', 'github.com', 'octo-org/pantry-pal'));
    // A record written before #805 names no owner: it reads as its account.
    const before = { planId: 'plan-1', approvalId: 'v1-1', name: 'jars', host: 'github.com', account: 'mona', url: 'u', commit: 'c', backup: null, ci: null };
    expect(planRepoCreatedOf(before, 't')).toMatchObject({ account: 'mona', owner: 'mona' });
    expect(planRepoCreatedOf({ ...before, owner: 'octo-org' }, 't')).toMatchObject({ account: 'mona', owner: 'octo-org' });
    expect(() => planRepoCreatedOf({ ...before, owner: '' }, 't')).toThrow('a plan.repo-created event has no owner');
    assertNoRealHost(f.box.host);
  });
});
