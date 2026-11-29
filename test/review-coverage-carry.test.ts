import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.js';
import type { WaveRunner } from '../src/dispatch/perkins.js';
import {
  COVERAGE_CARRIED_EVENT,
  COVERAGE_CARRIED_PATHS_MAX,
  COVERAGE_NOT_CARRIED_EVENT,
  parseCoverageDiff,
  REVIEW_DELTA_MAX_PATHS,
  type CoverageCarryAnswer,
} from '../src/dispatch/review-source.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import { DispatchService } from '../src/dispatch/service.js';
import { LANE_BASE_BRANCH_EVENT } from '../src/dispatch/worktree-port.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, type JobDeliverable } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { WorktreeManager } from '../src/worktrees/manager.js';
import { attachBareOrigin, makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';

/**
 * Issue #644: the service proves that a head move changed nothing reviewable,
 * so the last review's coverage stands. Every doubt answers "not carried".
 * Real git histories, the real ledger, no model calls.
 */

const TOKEN = 'coverage-carry-token';
const IDENTITY = ['-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid'];
const APP = 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n';
const APP_CHANGED = APP.replace('one', 'CHANGE');
const APP_BASE_FIX = APP.replace('seven', 'SECURITY FIX');
const MANIFEST = '.gru-command/worktree.toml';

const dirs: string[] = [];
const repos: FixtureRepo[] = [];
const databases: LedgerDb[] = [];
afterEach(() => {
  while (databases.length > 0) databases.pop()!.close();
  while (repos.length > 0) repos.pop()!.cleanup();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

/** Write (a string) or delete (null) files on the checked-out branch, then
 * commit whatever the index holds. */
function commit(repo: FixtureRepo, files: Readonly<Record<string, string | null>>, message = 'commit', cwd = repo.path): string {
  const written = Object.entries(files).filter((entry): entry is [string, string] => entry[1] !== null);
  for (const [rel, content] of written) {
    mkdirSync(dirname(join(cwd, rel)), { recursive: true });
    writeFileSync(join(cwd, rel), content, 'utf-8');
  }
  if (written.length > 0) repo.git(['add', '--', ...written.map(([rel]) => rel)], cwd);
  const removed = Object.keys(files).filter((rel) => files[rel] === null);
  if (removed.length > 0) repo.git(['rm', '--quiet', '--', ...removed], cwd);
  repo.git([...IDENTITY, 'commit', '--quiet', '--allow-empty', '-m', message], cwd);
  return repo.git(['rev-parse', 'HEAD'], cwd);
}

/** A real merge commit of `ref` into the checked-out branch. `amend` changes
 * files inside the merge itself (a conflict resolution, or an evil merge). */
function merge(repo: FixtureRepo, ref: string, options: readonly string[] = [], amend: Readonly<Record<string, string>> = {}): string {
  repo.git([...IDENTITY, 'merge', '--quiet', '--no-ff', '--no-edit', ...options, ref]);
  if (Object.keys(amend).length > 0) {
    for (const [rel, content] of Object.entries(amend)) {
      writeFileSync(join(repo.path, rel), content, 'utf-8');
      repo.git(['add', '--', rel]);
    }
    repo.git([...IDENTITY, 'commit', '--quiet', '--amend', '--no-edit']);
  }
  return repo.head();
}

const switchTo = (repo: FixtureRepo, ...args: readonly string[]): void => { repo.git(['switch', '--quiet', ...args]); };

/** The base branch as the repository knows it: origin's tracking ref. */
function trackBase(repo: FixtureRepo, sha: string, branch = 'main'): void {
  repo.git(['update-ref', `refs/remotes/origin/${branch}`, sha]);
}

/** Commit on the base branch, move its tracking ref, return to the change. */
function advanceBase(repo: FixtureRepo, files: Readonly<Record<string, string | null>>): string {
  switchTo(repo, 'main');
  const sha = commit(repo, files, 'base moved');
  trackBase(repo, sha);
  switchTo(repo, 'change');
  return sha;
}

/** Point a path at a submodule commit without any submodule checkout. */
function gitlink(repo: FixtureRepo, path: string, target: string, message = 'submodule pointer'): string {
  repo.git(['update-index', '--add', '--cacheinfo', `160000,${target},${path}`]);
  return commit(repo, {}, message);
}

interface World {
  readonly repo: FixtureRepo;
  /** The base the change branched from, also origin/main at the start. */
  readonly base: string;
  /** The reviewed head: the change adds src/feature.ts and edits line one of src/app.ts. */
  readonly reviewed: string;
}

function world(baseFiles: Readonly<Record<string, string>> = {}): World {
  const repo = makeFixtureRepo('carry-app');
  repos.push(repo);
  const base = commit(repo, { 'src/app.ts': APP, 'docs/guide.md': 'guide\n', ...baseFiles }, 'base');
  trackBase(repo, base);
  switchTo(repo, '-c', 'change');
  const reviewed = commit(repo, { 'src/feature.ts': 'export const feature = 1;\n', 'src/app.ts': APP_CHANGED }, 'the change');
  return { repo, base, reviewed };
}

interface Rig {
  readonly service: DispatchService;
  readonly ledger: LedgerApi;
  readonly worktrees: InMemoryWorktreePort;
  readonly home: string;
}

function rig(): Rig {
  const home = temp('gru-644-home-');
  writeFileSync(join(home, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  const db = new LedgerDb(home);
  databases.push(db);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
  const worktrees = new InMemoryWorktreePort(join(home, 'wt'), ledger);
  const service = new DispatchService({
    ledger, worktrees,
    spawner: async () => { throw new Error('the coverage carry spawns nothing'); },
  });
  return { service, ledger, worktrees, home };
}

/** An implementation job with its lane; `baseBranch` is the record the
 * worktree manager writes at creation (null: an older lane without it). */
async function job(
  r: Rig, repo: FixtureRepo, jobId = 'job-1',
  options: { readonly baseBranch?: string | null; readonly deliverable?: JobDeliverable; readonly lane?: boolean } = {},
): Promise<void> {
  r.ledger.addJob({ id: jobId, repo: 'carry-app', title: jobId, briefing: 'the change', ...(options.deliverable === undefined ? {} : { deliverable: options.deliverable }) });
  if (options.lane === false) return;
  const lane = await r.worktrees.createJobWorktree({ repoPath: repo.path, jobId });
  const branch = options.baseBranch === undefined ? 'main' : options.baseBranch;
  if (branch !== null) {
    r.ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId, payload: { id: jobId, base_branch: branch, base_sha: lane.sha } });
  }
}

function ask(r: Rig, lastReviewedSha: string, targetSha: string, baseSha?: string, jobId = 'job-1'): CoverageCarryAnswer {
  return r.service.coverageCarry(jobId, { lastReviewedSha, targetSha, ...(baseSha === undefined ? {} : { baseSha }) });
}

const notCarried = (reason: string): Record<string, unknown> => ({ carried: false, reason });

function records(r: Rig, kind: string, jobId = 'job-1'): readonly { readonly seq: number; readonly payload: unknown }[] {
  return r.ledger.listJobEventsByKinds(jobId, [kind], { limit: 100 });
}

/** What the PR shows: the target against its merge base with the base branch. */
function prDiff(repo: FixtureRepo, target: string): readonly string[] {
  return repo.git(['diff', '--name-status', '--no-renames', 'refs/remotes/origin/main...' + target]).split('\n').filter((line) => line !== '');
}

describe('coverage carry: documentation', () => {
  it('a head that changed only documentation carries, records the proof once and re-issues the same receipt', async () => {
    const { repo, reviewed } = world();
    const r = rig();
    await job(r, repo);
    const target = commit(repo, { 'docs/guide.md': 'guide, corrected\n', 'README.md': '# corrected\n' }, 'docs');

    const answer = ask(r, reviewed.slice(0, 12), target);
    const carried = records(r, COVERAGE_CARRIED_EVENT);
    expect(carried).toHaveLength(1);
    expect(answer).toEqual({ carried: true, class: 'documentation', receipt: carried[0]!.seq });
    expect(carried[0]!.payload).toEqual({
      range: `${reviewed}..${target}`, last_reviewed_sha: reviewed, target_sha: target, class: 'documentation',
      changed_path_count: 2, changed_paths: ['README.md', 'docs/guide.md'], manifest_blob: null,
    });

    // Asked again, by full ids and with a base_sha: the same answer, nothing new.
    expect(ask(r, reviewed, target, reviewed)).toEqual(answer);
    expect(records(r, COVERAGE_CARRIED_EVENT)).toHaveLength(1);
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(0);

    // The record counts every path and lists at most COVERAGE_CARRIED_PATHS_MAX of them.
    const many = commit(repo, Object.fromEntries(Array.from({ length: COVERAGE_CARRIED_PATHS_MAX + 3 }, (_unused, index) => [`docs/many/${index}.md`, `${index}\n`])), 'many docs');
    expect(ask(r, reviewed, many)).toMatchObject({ carried: true });
    const widest = records(r, COVERAGE_CARRIED_EVENT).map((event) => event.payload as { target_sha: string; changed_path_count: number; changed_paths: string[] })
      .find((payload) => payload.target_sha === many)!;
    expect(widest.changed_path_count).toBe(COVERAGE_CARRIED_PATHS_MAX + 5);
    expect(widest.changed_paths).toHaveLength(COVERAGE_CARRIED_PATHS_MAX);
  });

  it('one source file beside the documentation, or Markdown outside the documentation paths, is not carried', async () => {
    const { repo, reviewed } = world();
    const r = rig();
    await job(r, repo);
    const mixed = commit(repo, { 'docs/guide.md': 'corrected\n', 'src/feature.ts': 'export const feature = 2;\n' }, 'docs and source');
    expect(ask(r, reviewed, mixed)).toEqual(notCarried('not_documentation'));
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT).map((event) => event.payload)).toEqual([
      { last_reviewed_sha: reviewed, target_sha: mixed, reason: 'not_documentation' },
    ]);
    // Markdown is behaviour in many places: only the conventional places are documentation by default.
    for (const [index, path] of ['roles/lead.md', 'src/README.md', 'prompts/system.md', 'packages/a/docs/guide.md'].entries()) {
      switchTo(repo, '-C', `markdown-${index}`, reviewed);
      expect(ask(r, reviewed, commit(repo, { [path]: 'prose\n' })), path).toEqual(notCarried('not_documentation'));
    }
    // Every default place carries.
    switchTo(repo, '-C', 'defaults', reviewed);
    const defaults = commit(repo, { 'docs/deep/a/b.md': 'a\n', 'README.rst': 'r\n', 'CHANGELOG.md': 'c\n', LICENSE: 'l\n', 'CONTRIBUTING.md': 'c\n' });
    expect(ask(r, reviewed, defaults)).toMatchObject({ carried: true, class: 'documentation' });
    expect(records(r, COVERAGE_CARRIED_EVENT)).toHaveLength(1);
  });

  it('reads [review] from the manifest as it stood at the reviewed head, so a delta cannot widen its own exemption', async () => {
    const handbook = '[review]\ndocs = ["handbook/**"]\n';
    const { repo, reviewed } = world({ [MANIFEST]: handbook, 'handbook/start.md': 'start\n' });
    const r = rig();
    await job(r, repo);
    const inHandbook = commit(repo, { 'handbook/start.md': 'start, corrected\n' });
    expect(ask(r, reviewed, inHandbook)).toMatchObject({ carried: true, class: 'documentation' });
    expect(records(r, COVERAGE_CARRIED_EVENT)[0]!.payload).toMatchObject({ manifest_blob: repo.git(['rev-parse', `${reviewed}:${MANIFEST}`]) });
    switchTo(repo, '-C', 'elsewhere', reviewed);
    expect(ask(r, reviewed, commit(repo, { 'docs/guide.md': 'corrected\n' }))).toEqual(notCarried('not_documentation'));

    // A delta that widens the rule, or touches anything under .gru-command/.
    for (const [label, files] of [
      ['widens docs', { [MANIFEST]: '[review]\ndocs = ["**"]\n', 'src/feature.ts': 'export const feature = 3;\n' }],
      ['edits the manifest', { [MANIFEST]: `${handbook}# note\n` }],
      ['another file under the folder', { '.gru-command/notes.md': 'note\n' }],
      ['deletes the manifest', { [MANIFEST]: null }],
    ] as const) {
      switchTo(repo, '-C', 'widen', reviewed);
      expect(ask(r, reviewed, commit(repo, files)), label).toEqual(notCarried('gru_command_changed'));
    }
    // In another letter case a case-insensitive checkout reads the same folder. Written through the
    // index, so the tree holds exactly this spelling on every filesystem.
    switchTo(repo, '-C', 'widen', reviewed);
    repo.git(['update-index', '--add', '--cacheinfo', `100644,${repo.git(['rev-parse', `${reviewed}:docs/guide.md`])},.Gru-Command/notes.md`]);
    const otherCase = commit(repo, {});
    expect(repo.git(['diff', '--name-only', reviewed, otherCase])).toBe('.Gru-Command/notes.md');
    expect(ask(r, reviewed, otherCase)).toEqual(notCarried('gru_command_changed'));
  });

  it('a manifest at the reviewed head that cannot be read as one carries nothing', async () => {
    const r = rig();
    for (const [index, broken] of ['[review]\ndocs = "docs/**"\n', 'not toml [', '[unknown]\nkey = 1\n'].entries()) {
      const { repo, reviewed } = world({ [MANIFEST]: broken });
      await job(r, repo, `broken-${index}`);
      const target = commit(repo, { 'docs/guide.md': 'corrected\n' });
      expect(ask(r, reviewed, target, undefined, `broken-${index}`), broken).toEqual(notCarried('manifest_unreadable'));
    }
    // A symlinked manifest's blob is only the link's target, and a symlinked folder hides the file: neither is
    // "no manifest". Both lead to a real `carry = false`; the file link's target even parses, as a TOML comment.
    for (const [jobId, link, target, real] of [
      ['linked-file', MANIFEST, '#shared.toml', '.gru-command/#shared.toml'],
      ['linked-folder', '.gru-command', 'settings', 'settings/worktree.toml'],
    ] as const) {
      const { repo, base } = world({ [real]: '[review]\ncarry = false\n' });
      switchTo(repo, '-C', 'change', base);
      mkdirSync(dirname(join(repo.path, link)), { recursive: true });
      symlinkSync(target, join(repo.path, link));
      repo.git(['add', '--', link]);
      const reviewed = commit(repo, { 'src/feature.ts': 'export const feature = 1;\n' }, 'reviewed with a link');
      await job(r, repo, jobId);
      expect(ask(r, reviewed, commit(repo, { 'docs/guide.md': 'corrected\n' }), undefined, jobId), jobId).toEqual(notCarried('manifest_unreadable'));
    }
  });

  it('carry = false reviews every head move; docs = [] refuses documentation but still carries a base integration', async () => {
    const r = rig();
    const off = world({ [MANIFEST]: '[review]\ncarry = false\n' });
    await job(r, off.repo, 'off');
    const offBase = advanceBase(off.repo, { 'src/other.ts': 'other\n' });
    const offMerge = merge(off.repo, 'main');
    expect(ask(r, off.reviewed, offMerge, offBase, 'off')).toEqual(notCarried('disabled'));
    switchTo(off.repo, '-C', 'docs-only', off.reviewed);
    expect(ask(r, off.reviewed, commit(off.repo, { 'docs/guide.md': 'corrected\n' }), undefined, 'off')).toEqual(notCarried('disabled'));

    const { repo, reviewed } = world({ [MANIFEST]: '[review]\ndocs = []\n' });
    await job(r, repo);
    const docsOnly = commit(repo, { 'docs/guide.md': 'corrected\n' });
    expect(ask(r, reviewed, docsOnly)).toEqual(notCarried('documentation_off'));
    switchTo(repo, '-C', 'change', reviewed);
    const base = advanceBase(repo, { 'src/other.ts': 'other\n' });
    const target = merge(repo, 'main');
    expect(ask(r, reviewed, target, base)).toMatchObject({ carried: true, class: 'base-integration' });
  });
});

describe('coverage carry: base integration', () => {
  it('a merge of the base branch that leaves the change alone carries and records the merged base', async () => {
    const { repo, reviewed } = world();
    const r = rig();
    await job(r, repo);
    const base = advanceBase(repo, { 'src/other.ts': 'export const other = 1;\n', 'docs/guide.md': 'base docs\n' });
    const target = merge(repo, 'main');
    // The base branch has moved on since the merge: the merged commit is still the newest one the target holds.
    advanceBase(repo, { 'src/later.ts': 'later\n' });

    // Without a base_sha a merge is never judged by its files alone.
    expect(ask(r, reviewed, target)).toEqual(notCarried('not_documentation'));
    const answer = ask(r, reviewed, target, base.slice(0, 12));
    const carried = records(r, COVERAGE_CARRIED_EVENT);
    expect(answer).toEqual({ carried: true, class: 'base-integration', receipt: carried[0]!.seq });
    expect(carried[0]!.payload).toEqual({
      range: `${reviewed}..${target}`, last_reviewed_sha: reviewed, target_sha: target, class: 'base-integration',
      changed_path_count: 2, changed_paths: ['docs/guide.md', 'src/other.ts'], base_sha: base, base_branch: 'main', manifest_blob: null,
    });

    // A second merge on top of an earlier one is judged against the newest merged base.
    switchTo(repo, '-C', 'change', target);
    const newer = advanceBase(repo, { 'src/third.ts': 'third\n' });
    expect(ask(r, reviewed, merge(repo, 'main'), newer)).toMatchObject({ carried: true, class: 'base-integration' });
  });

  it('is refused when the change itself moved', async () => {
    const { repo, reviewed } = world();
    const r = rig();
    await job(r, repo);
    const base = advanceBase(repo, { 'src/other.ts': 'other\n' });
    // The merge resolution changed a file the change touches.
    const resolved = merge(repo, 'main', [], { 'src/feature.ts': 'export const feature = 99;\n' });
    expect(ask(r, reviewed, resolved, base)).toEqual(notCarried('change_files_differ'));
    // The merge, or a commit after it, changes a path the change did not.
    switchTo(repo, '-C', 'change', reviewed);
    const evil = merge(repo, 'main', [], { 'src/other.ts': 'rewritten inside the merge\n' });
    expect(ask(r, reviewed, evil, base)).toEqual(notCarried('change_paths_differ'));
    switchTo(repo, '-C', 'change', reviewed);
    merge(repo, 'main');
    expect(ask(r, reviewed, commit(repo, { 'src/extra.ts': 'extra\n' }), base)).toEqual(notCarried('change_paths_differ'));
  });

  it('is refused unless the merged commit is in the target and on the job\'s recorded base branch', async () => {
    const { repo, base: start, reviewed } = world();
    const r = rig();
    await job(r, repo);
    const base = advanceBase(repo, { 'src/other.ts': 'other\n' });
    const target = merge(repo, 'main');
    // A commit reachable only from another branch, merged into the target.
    switchTo(repo, '-C', 'release', start);
    const release = commit(repo, { 'src/release.ts': 'release\n' }, 'only on release');
    trackBase(repo, release, 'release');
    switchTo(repo, '-C', 'change', reviewed);
    const wrongBranch = merge(repo, 'release');
    expect(ask(r, reviewed, wrongBranch, release)).toEqual(notCarried('base_not_on_base_branch'));
    // base_sha that the target does not hold, or that the store does not have.
    expect(ask(r, reviewed, target, release)).toEqual(notCarried('base_not_in_target'));
    expect(ask(r, reviewed, target, 'ab'.repeat(20))).toEqual(notCarried('base_unknown'));

    // A job whose lane records no base branch (an older lane, or a base that was not a verified origin fetch).
    await job(r, repo, 'older', { baseBranch: null });
    expect(ask(r, reviewed, target, base, 'older')).toEqual(notCarried('base_branch_unrecorded'));
    // jobs.base_branch and the remote's default never stand in for the record.
    r.ledger.addJob({ id: 'column-only', repo: 'carry-app', title: 'column', briefing: 'x', baseBranch: 'main' });
    await r.worktrees.createJobWorktree({ repoPath: repo.path, jobId: 'column-only' });
    repo.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    expect(ask(r, reviewed, target, base, 'column-only')).toEqual(notCarried('base_branch_unrecorded'));
    // A recorded branch with no tracking ref, or a record that is revision syntax rather than a branch name.
    for (const [jobId, branch] of [['gone', 'deleted'], ['syntax', 'main^0']] as const) {
      await job(r, repo, jobId, { baseBranch: branch });
      expect(ask(r, reviewed, target, base, jobId), branch).toEqual(notCarried('base_branch_unresolved'));
    }
    expect(records(r, COVERAGE_CARRIED_EVENT)).toHaveLength(0);
    expect(ask(r, reviewed, target, base)).toMatchObject({ carried: true });
  });

  it('a file the base also edited is reviewed again even when the merge kept the change\'s copy', async () => {
    const { repo, reviewed } = world();
    const r = rig();
    await job(r, repo);
    const base = advanceBase(repo, { 'src/app.ts': APP_BASE_FIX, 'src/other.ts': 'other\n' });
    // Both edit src/app.ts; the resolution keeps the change's whole file.
    const target = merge(repo, 'main', [], { 'src/app.ts': APP_CHANGED });
    // The file is identical at both heads and the same paths changed, yet the PR now removes the base's fix.
    expect(repo.git(['rev-parse', `${target}:src/app.ts`])).toBe(repo.git(['rev-parse', `${reviewed}:src/app.ts`]));
    expect(repo.git(['diff', base, target, '--', 'src/app.ts'])).toContain('-SECURITY FIX');
    expect(ask(r, reviewed, target, base)).toEqual(notCarried('base_changed_change_files'));
  });

  it('a target that also took in a newer base commit is reviewed again, whichever base_sha is named', async () => {
    const { repo, reviewed } = world();
    const r = rig();
    await job(r, repo);
    const older = advanceBase(repo, { 'src/other.ts': 'other\n' });
    const newer = advanceBase(repo, { 'docs/guide.md': 'base docs\n', 'src/fix.ts': 'fix\n' });
    merge(repo, older);
    // `-s ours` takes the newer base commit into history and none of its files.
    const target = merge(repo, newer, ['-s', 'ours']);
    expect(prDiff(repo, target)).toEqual(['M\tdocs/guide.md', 'M\tsrc/app.ts', 'A\tsrc/feature.ts', 'D\tsrc/fix.ts']);
    expect(ask(r, reviewed, target, older)).toEqual(notCarried('newer_base_in_target'));
    expect(ask(r, reviewed, target, newer)).toEqual(notCarried('change_paths_differ'));
  });

  it('a merge that drops the base\'s changes is never carried as documentation', async () => {
    const { repo, reviewed } = world();
    const r = rig();
    await job(r, repo);
    const base = advanceBase(repo, { 'src/fix.ts': 'security fix\n' });
    const ours = merge(repo, 'main', ['-s', 'ours']);
    // No file differs from the reviewed head, and the PR now deletes the base's fix.
    expect(repo.git(['diff', '--name-only', reviewed, ours])).toBe('');
    expect(prDiff(repo, ours)).toContain('D\tsrc/fix.ts');
    expect(ask(r, reviewed, ours)).toEqual(notCarried('merge_in_range'));
    expect(ask(r, reviewed, ours, base)).toEqual(notCarried('change_paths_differ'));
    // The same with a documentation commit on top of it.
    const withDocs = commit(repo, { 'docs/guide.md': 'corrected\n' });
    expect(ask(r, reviewed, withDocs)).toEqual(notCarried('merge_in_range'));

    // An honest merge that brought in only documentation carries as a base integration, not as documentation.
    switchTo(repo, '-C', 'change', reviewed);
    switchTo(repo, 'main');
    repo.git(['reset', '--quiet', '--hard', `${base}~1`]);
    trackBase(repo, repo.head());
    switchTo(repo, 'change');
    const docsBase = advanceBase(repo, { 'docs/base.md': 'base docs\n' });
    const honest = merge(repo, 'main');
    expect(ask(r, reviewed, honest)).toEqual(notCarried('merge_in_range'));
    expect(ask(r, reviewed, honest, docsBase)).toMatchObject({ carried: true, class: 'base-integration' });
  });

  it('a change file whose mode or submodule pointer moved is not identical, even with the same blob', async () => {
    const r = rig();
    const mode = world();
    await job(r, mode.repo, 'mode');
    const base = advanceBase(mode.repo, { 'src/other.ts': 'other\n' });
    merge(mode.repo, 'main');
    mode.repo.git(['update-index', '--chmod=+x', 'src/feature.ts']);
    chmodSync(join(mode.repo.path, 'src/feature.ts'), 0o755);
    const executable = commit(mode.repo, {}, 'make it executable');
    expect(mode.repo.git(['rev-parse', `${executable}:src/feature.ts`])).toBe(mode.repo.git(['rev-parse', `${mode.reviewed}:src/feature.ts`]));
    expect(ask(r, mode.reviewed, executable, base, 'mode')).toEqual(notCarried('change_files_differ'));

    // The change adds a submodule; after the base merge its pointer moves.
    const linked = world();
    await job(r, linked.repo, 'linked');
    const reviewed = gitlink(linked.repo, 'vendor/lib', linked.base);
    const merged = advanceBase(linked.repo, { 'src/other.ts': 'other\n' });
    merge(linked.repo, 'main');
    const moved = gitlink(linked.repo, 'vendor/lib', merged);
    expect(ask(r, reviewed, moved, merged, 'linked')).toEqual(notCarried('change_files_differ'));
  });

  it('two merge bases leave the change ambiguous', async () => {
    const repo = makeFixtureRepo('carry-criss-cross');
    repos.push(repo);
    const r = rig();
    const start = repo.head();
    // Two commits with identical content, merged in both orders: neither is "the" merge base.
    const side = (branch: string): string => {
      switchTo(repo, '-C', branch, start);
      return commit(repo, { 'src/shared.ts': 'shared\n' }, branch);
    };
    const one = side('one');
    const two = side('two');
    switchTo(repo, '-C', 'change', one);
    merge(repo, two);
    const reviewed = commit(repo, { 'src/feature.ts': 'feature\n' }, 'the change');
    switchTo(repo, '-C', 'main', two);
    const base = merge(repo, one);
    trackBase(repo, base);
    switchTo(repo, 'change');
    await job(r, repo);
    const target = merge(repo, 'main');
    expect(repo.git(['merge-base', '--all', reviewed, base]).split('\n')).toHaveLength(2);
    expect(ask(r, reviewed, target, base)).toEqual(notCarried('merge_base_ambiguous'));
  });
});

describe('coverage carry: the object store as it is', () => {
  it('heads that prove nothing are refused, each by its own reason', async () => {
    const { repo, base, reviewed } = world({ 'docs/long.md': `${'a documentation line\n'.repeat(20)}` });
    const r = rig();
    await job(r, repo);
    const docs = commit(repo, { 'docs/guide.md': 'corrected\n' });
    expect(ask(r, reviewed, reviewed)).toEqual(notCarried('same_head'));
    expect(ask(r, reviewed, reviewed.slice(0, 10))).toEqual(notCarried('same_head'));
    expect(ask(r, docs, reviewed)).toEqual(notCarried('not_ancestor'));
    const rebased = repo.git([...IDENTITY, 'commit-tree', '-p', base, '-m', 'rebased', `${docs}^{tree}`]);
    expect(ask(r, reviewed, rebased)).toEqual(notCarried('not_ancestor'));
    expect(ask(r, 'ab'.repeat(20), docs)).toEqual(notCarried('last_reviewed_unknown'));
    expect(ask(r, reviewed, 'cd'.repeat(20))).toEqual(notCarried('target_unknown'));
    // A branch spelled like a commit id never stands in for that id.
    repo.git(['branch', 'feedface', docs]);
    expect(ask(r, reviewed, 'feedface')).toEqual(notCarried('target_unknown'));

    // A rename, and a copy of a file the range also edits, even inside documentation.
    switchTo(repo, '-C', 'rename', reviewed);
    repo.git(['mv', 'docs/long.md', 'docs/renamed.md']);
    expect(ask(r, reviewed, commit(repo, {}, 'rename'))).toEqual(notCarried('delta_rename_or_copy'));
    switchTo(repo, '-C', 'copy', reviewed);
    const body = 'a documentation line\n'.repeat(20);
    expect(ask(r, reviewed, commit(repo, { 'docs/copy.md': body, 'docs/long.md': `${body}one more\n` }, 'copy'))).toEqual(notCarried('delta_rename_or_copy'));

    // More files than a delta may list; exactly the bound still carries.
    const files = (count: number): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_unused, index) => [`docs/gen/${index}.md`, `${index}\n`]));
    switchTo(repo, '-C', 'wide', reviewed);
    expect(ask(r, reviewed, commit(repo, files(REVIEW_DELTA_MAX_PATHS + 1), 'wide'))).toEqual(notCarried('delta_too_large'));
    switchTo(repo, '-C', 'at-bound', reviewed);
    expect(ask(r, reviewed, commit(repo, files(REVIEW_DELTA_MAX_PATHS), 'at the bound'))).toMatchObject({ carried: true });

    // No job lane, and a lane whose repository cannot be read.
    await job(r, repo, 'no-lane', { lane: false });
    expect(ask(r, reviewed, docs, undefined, 'no-lane')).toEqual(notCarried('lane_unavailable'));
    r.ledger.addJob({ id: 'no-repo', repo: 'gone', title: 'gone', briefing: 'x' });
    await r.worktrees.createJobWorktree({ repoPath: temp('gru-644-not-a-repo-'), jobId: 'no-repo' });
    expect(ask(r, reviewed, docs, undefined, 'no-repo')).toEqual(notCarried('repository_unavailable'));
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT, 'no-repo').map((event) => event.payload)).toEqual([
      { last_reviewed_sha: reviewed, target_sha: docs, reason: 'repository_unavailable' },
    ]);
  });

  it('reads the commits as they are: git replace refs and grafts change nothing', async () => {
    const { repo, base, reviewed } = world();
    const r = rig();
    await job(r, repo);
    // A replace ref shows a source change as a documentation-only commit.
    const real = commit(repo, { 'src/feature.ts': 'export const feature = "unreviewed";\n' }, 'source change');
    switchTo(repo, '-C', 'disguise', reviewed);
    const disguise = commit(repo, { 'docs/guide.md': 'harmless\n' }, 'documentation');
    repo.git(['replace', real, disguise]);
    expect(repo.git(['diff', '--name-only', reviewed, real])).toBe('docs/guide.md');
    expect(ask(r, reviewed, real)).toEqual(notCarried('not_documentation'));
    repo.git(['replace', '--delete', real]);

    // A graft makes a rebased head look like a child of the reviewed one.
    const rebased = repo.git([...IDENTITY, 'commit-tree', '-p', base, '-m', 'rebased', `${disguise}^{tree}`]);
    mkdirSync(join(repo.path, '.git', 'info'), { recursive: true });
    writeFileSync(join(repo.path, '.git', 'info', 'grafts'), `${rebased} ${reviewed}\n`);
    expect(() => repo.git(['merge-base', '--is-ancestor', reviewed, rebased])).not.toThrow();
    expect(ask(r, reviewed, rebased)).toEqual(notCarried('not_ancestor'));
  });

  it('a repository\'s submodule ignore settings never hide a moved submodule, and a moved one is not documentation', async () => {
    const { repo, base } = world();
    const r = rig();
    const reviewed = gitlink(repo, 'vendor/lib', base);
    await job(r, repo);
    repo.git(['update-index', '--cacheinfo', `160000,${reviewed},vendor/lib`]);
    const moved = commit(repo, { 'docs/guide.md': 'corrected\n' }, 'docs and a moved submodule');
    // As in a checkout that is itself a submodule: core.worktree is set, so git reads its .gitmodules.
    repo.git(['config', 'core.worktree', repo.path]);
    writeFileSync(join(repo.path, '.gitmodules'), '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ./lib\n\tignore = all\n');
    expect(repo.git(['diff-tree', '-r', '--name-only', reviewed, moved], join(repo.path, '.git'))).toBe('docs/guide.md');
    expect(ask(r, reviewed, moved)).toEqual(notCarried('not_documentation'));

    // Even under a documentation path: what a submodule pointer names is not in this store to be judged.
    repo.git(['config', '--unset', 'core.worktree']);
    rmSync(join(repo.path, '.gitmodules'));
    switchTo(repo, '-C', 'in-docs', reviewed);
    expect(ask(r, reviewed, gitlink(repo, 'docs/theme', base))).toEqual(notCarried('submodule_changed'));
  });

  it('parses only plain records: renames, copies, other statuses, cut records and non-UTF-8 paths are refused', () => {
    const sha = 'a'.repeat(40);
    const raw = (text: string): Buffer => Buffer.from(text, 'utf-8');
    const entry = (status: string, path: string, oldMode = '100644', newMode = '100644'): string => `:${oldMode} ${newMode} ${sha} ${sha} ${status}\0${path}\0`;
    expect(parseCoverageDiff(raw(''))).toEqual({ kind: 'records', records: [] });
    expect(parseCoverageDiff(raw(entry('A', 'a b\n.md') + entry('M', 'm') + entry('D', 'd') + entry('T', 't', '100644', '120000') + entry('A', 's', '000000', '160000')))).toEqual({
      kind: 'records',
      records: [
        { status: 'A', path: 'a b\n.md', gitlink: false }, { status: 'M', path: 'm', gitlink: false },
        { status: 'D', path: 'd', gitlink: false }, { status: 'T', path: 't', gitlink: false }, { status: 'A', path: 's', gitlink: true },
      ],
    });
    for (const status of ['R100', 'C75']) {
      expect(parseCoverageDiff(raw(`:100644 100644 ${sha} ${sha} ${status}\0from\0to\0`)), status).toEqual({ kind: 'rename-or-copy' });
    }
    for (const [label, bytes] of [
      ['unmerged', raw(entry('U', 'u'))], ['unknown status', raw(entry('X', 'x'))], ['a scored modification', raw(entry('M90', 'm'))],
      ['no path', raw(`:100644 100644 ${sha} ${sha} M\0`)], ['empty path', raw(entry('M', ''))], ['no header', raw('docs/guide.md\0')],
      ['no final NUL', raw(entry('M', 'm').slice(0, -1))],
      ['a path that is not UTF-8', Buffer.concat([raw(`:100644 100644 ${sha} ${sha} M\0docs/`), Buffer.from([0xff, 0x00])])],
    ] as const) {
      expect(parseCoverageDiff(bytes), label).toEqual({ kind: 'unreadable' });
    }
  });
});

describe('coverage carry: the lane record', () => {
  it('the base branch the worktree manager records at creation is the one a real base merge carries against', async () => {
    const repo = makeFixtureRepo('carry-managed');
    repos.push(repo);
    const origin = attachBareOrigin(repo);
    repo.git(['push', '--quiet', 'origin', 'refs/heads/main']);
    repo.git(['remote', 'set-head', 'origin', 'main']);
    const r = rig();
    const manager = new WorktreeManager({
      ledger: r.ledger, root: temp('gru-644-wtroot-'), preserveRoot: temp('gru-644-preserve-'),
      setupTimeoutMs: 30_000, enumerateProcesses: () => [],
    });
    const service = new DispatchService({ ledger: r.ledger, worktrees: manager, spawner: async () => { throw new Error('the coverage carry spawns nothing'); } });
    r.ledger.addJob({ id: 'job-1', repo: 'carry-managed', title: 'managed', briefing: 'the change' });
    const lane = await manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-1' });
    expect(r.ledger.latestJobEvent('job-1', LANE_BASE_BRANCH_EVENT)!.payload).toEqual({ id: 'job-1', base_branch: 'main', base_sha: lane.sha });

    // The change in the lane; the base moves on origin; the lane fetches and merges it.
    const reviewed = commit(repo, { 'src/feature.ts': 'export const feature = 1;\n' }, 'the change', lane.path);
    const clone = join(temp('gru-644-clone-'), 'clone');
    repo.git(['clone', '--quiet', '--branch', 'main', origin, clone]);
    const base = commit(repo, { 'src/other.ts': 'other\n' }, 'base moved', clone);
    repo.git(['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], clone);
    repo.git(['fetch', '--quiet', 'origin'], lane.path);
    repo.git([...IDENTITY, 'merge', '--quiet', '--no-ff', '--no-edit', 'origin/main'], lane.path);
    const target = repo.git(['rev-parse', 'HEAD'], lane.path);

    expect(service.coverageCarry('job-1', { lastReviewedSha: reviewed, targetSha: target, baseSha: base })).toMatchObject({ carried: true, class: 'base-integration' });
    expect(r.ledger.latestJobEvent('job-1', COVERAGE_CARRIED_EVENT)!.payload).toMatchObject({ base_sha: base, base_branch: 'main' });
  });
});

describe('coverage carry (POST /api/dispatch/jobs/<job>/coverage-carry)', () => {
  it('answers 200 carried or not, 400 for malformed input, 404 for an unknown job, 409 for a finished or report job', async () => {
    const { repo, reviewed } = world();
    const r = rig();
    await job(r, repo);
    await job(r, repo, 'finished');
    r.ledger.setJobStatus('finished', 'binned');
    for (const deliverable of ['review', 'investigation', 'artifact'] as const) await job(r, repo, `report-${deliverable}`, { deliverable });
    const target = commit(repo, { 'docs/guide.md': 'corrected\n' });

    const server = createDispatchServer({
      config: loadConfig({ GRU_COMMAND_HOME: r.home }, r.home), dispatch: r.service, ledger: r.ledger, pendingProducerBlockers: () => [],
      wave: { requestReview: async () => ({ route: 'queued' }), resumeQueuedHandoffs: () => {}, shutdown: async () => {}, activeReview: () => null } as unknown as WaveRunner,
    });
    const http: HttpServer = createServer((req, res) => {
      if (server.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
      res.writeHead(404); res.end();
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const post = async (jobId: string, body: unknown, token = TOKEN): Promise<{ status: number; json: Record<string, unknown> }> => {
      const res = await fetch(`http://127.0.0.1:${(http.address() as AddressInfo).port}/api/dispatch/jobs/${jobId}/coverage-carry`, {
        method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
      return { status: res.status, json: (await res.json()) as Record<string, unknown> };
    };
    try {
      const good = { last_reviewed_sha: reviewed, target_sha: target };
      expect((await post('job-1', good, 'wrong')).status).toBe(401);
      const unknown = await post('nobody', good);
      expect(unknown).toMatchObject({ status: 404, json: { error: 'job_not_found' } });

      for (const [body, detail] of [
        ['{', 'request body is not valid JSON'],
        ['[]', 'request body must be a JSON object'],
        [{}, 'last_reviewed_sha must be an exact commit id'],
        [{ target_sha: target }, 'last_reviewed_sha must be an exact commit id'],
        [{ last_reviewed_sha: reviewed }, 'target_sha must be an exact commit id'],
        [{ ...good, target_sha: 'main' }, 'target_sha must be an exact commit id'],
        [{ ...good, last_reviewed_sha: '--output=x' }, 'last_reviewed_sha must be an exact commit id'],
        [{ ...good, target_sha: 42 }, 'target_sha must be an exact commit id'],
        [{ ...good, base_sha: null }, 'base_sha must be an exact commit id'],
        [{ ...good, base_sha: 'origin/main' }, 'base_sha must be an exact commit id'],
        [{ ...good, class: 'documentation' }, 'unknown field "class" (valid: last_reviewed_sha, target_sha, base_sha)'],
      ] as const) {
        const res = await post('job-1', body);
        expect(res.status, detail).toBe(400);
        expect(res.json['error'], detail).toBe('invalid_request');
        expect(String(res.json['detail']), detail).toContain(detail);
      }

      expect(await post('finished', good)).toMatchObject({ status: 409, json: { error: 'job_terminal' } });
      for (const deliverable of ['review', 'investigation', 'artifact']) {
        expect(await post(`report-${deliverable}`, good), deliverable).toMatchObject({ status: 409, json: { error: 'report_job' } });
      }
      // No refused request wrote a record.
      for (const jobId of ['job-1', 'finished', 'report-review']) {
        expect(records(r, COVERAGE_CARRIED_EVENT, jobId), jobId).toHaveLength(0);
        expect(records(r, COVERAGE_NOT_CARRIED_EVENT, jobId), jobId).toHaveLength(0);
      }

      const refused = await post('job-1', { last_reviewed_sha: target, target_sha: target });
      expect(refused).toEqual({ status: 200, json: { carried: false, reason: 'same_head' } });
      const carried = await post('job-1', good);
      expect(carried).toEqual({ status: 200, json: { carried: true, class: 'documentation', receipt: records(r, COVERAGE_CARRIED_EVENT)[0]!.seq } });
    } finally {
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });
});
