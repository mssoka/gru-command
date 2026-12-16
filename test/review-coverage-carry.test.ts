import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { loadConfig } from '../src/config.js';
import type { WaveRunner } from '../src/dispatch/perkins.js';
import {
  carryReviewCoverage,
  COVERAGE_CARRIED_EVENT,
  COVERAGE_CARRIED_PATHS_MAX,
  COVERAGE_CARRIED_PATHS_MAX_BYTES,
  COVERAGE_COOL_DOWN_MS,
  COVERAGE_GIT_OUTPUT_MAX_BYTES,
  COVERAGE_MANIFEST_MAX_BYTES,
  COVERAGE_MEMO_TTL_MS,
  COVERAGE_NOT_CARRIED_EVENT,
  COVERAGE_PATH_MAX_BYTES,
  COVERAGE_RECORDED_ANSWERS_PER_HOUR,
  COVERAGE_SLOW_ASK_MS,
  CoverageCarryMemory,
  parseCoverageDiff,
  REVIEW_DELTA_MAX_PATHS,
  type CoverageCarryAnswer,
} from '../src/dispatch/review-source.js';
import { BLIND_ACCESS_EVENT, BLIND_ADMITTED_EVENT, BLIND_RELEASED_EVENT } from '../src/dispatch/blind-review.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import { DispatchService } from '../src/dispatch/service.js';
import { LANE_BASE_BRANCH_EVENT, type WorktreeLane } from '../src/dispatch/worktree-port.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, type JobDeliverable } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { WorktreeManager } from '../src/worktrees/manager.js';
import { attachBareOrigin, makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { installGitShim } from './helpers/slow-git.js';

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
/** These tests run git synchronously throughout. Between steps they hand the
 * event loop back, or the runner's own messages wait until it times out. */
const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
afterEach(async () => {
  while (databases.length > 0) databases.pop()!.close();
  while (repos.length > 0) repos.pop()!.cleanup();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
  await breathe();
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

/** Commit a symlink at `path` pointing at `target`, whatever was there. */
function link(repo: FixtureRepo, path: string, target: string, message = 'link'): string {
  mkdirSync(dirname(join(repo.path, path)), { recursive: true });
  rmSync(join(repo.path, path), { force: true });
  symlinkSync(target, join(repo.path, path));
  repo.git(['add', '--', path]);
  return commit(repo, {}, message);
}

/** Commit an executable-bit change of one file. */
function setExecutable(repo: FixtureRepo, path: string, executable: boolean): string {
  repo.git(['update-index', `--chmod=${executable ? '+' : '-'}x`, '--', path]);
  chmodSync(join(repo.path, path), executable ? 0o755 : 0o644);
  return commit(repo, {}, 'mode');
}

/** Commit a new file that is executable from the start. */
function addExecutable(repo: FixtureRepo, path: string): string {
  writeFileSync(join(repo.path, path), 'run\n');
  chmodSync(join(repo.path, path), 0o755);
  repo.git(['add', '--', path]);
  return commit(repo, {}, 'a new executable');
}

/** Index an entry exactly as spelled, without touching the working tree (so
 * a case-insensitive filesystem cannot fold its name). */
function indexEntry(repo: FixtureRepo, path: string, content: string): void {
  const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo.path, input: content, encoding: 'utf-8' }).trim();
  repo.git(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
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
/** A branch `name` at `from`, so each case starts from the same head. */
const branch = (repo: FixtureRepo, name: string, from: string): void => { switchTo(repo, '-C', name, from); };

/** The base branch as the repository knows it: origin's tracking ref. */
function trackBase(repo: FixtureRepo, sha: string, name = 'main'): void {
  repo.git(['update-ref', `refs/remotes/origin/${name}`, sha]);
}

/** Commit on the base branch, move its tracking ref, return to the change. */
function advanceBase(repo: FixtureRepo, files: Readonly<Record<string, string | null>>): string {
  switchTo(repo, 'main');
  const sha = commit(repo, files, 'base moved');
  trackBase(repo, sha);
  switchTo(repo, 'change');
  return sha;
}

/** A commit on `parent` that adds `paths`, built in a scratch index and never
 * checked out: a path may be longer than the filesystem allows. */
function commitPaths(repo: FixtureRepo, parent: string, paths: readonly string[], message = 'index-only paths'): string {
  const env = { ...process.env, GIT_INDEX_FILE: join(temp('gru-644-index-'), 'index') };
  const run = (args: readonly string[], input?: string): string =>
    execFileSync('git', [...args], { cwd: repo.path, env, input, encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 }).trim();
  run(['read-tree', parent]);
  const blob = run(['hash-object', '-w', '--stdin'], 'prose\n');
  run(['update-index', '--index-info'], paths.map((path) => `100644 ${blob}\t${path}\n`).join(''));
  return run([...IDENTITY, 'commit-tree', '-p', parent, '-m', message, run(['write-tree'])]);
}

/** A base manifest whose `[review] docs` globs are slow to match: 63 that
 * never match a long segment without a `b`, then one that does. */
const SLOW_GLOBS_MANIFEST = `[review]\ndocs = [${[
  ...Array.from({ length: 63 }, (_unused, index) => `"docs/**/${'*a'.repeat(94)}*b${index}"`),
  '"docs/**/*.md"',
].join(', ')}]\n`;

/** Point a path at a submodule commit without any submodule checkout. */
function gitlink(repo: FixtureRepo, path: string, target: string, message = 'submodule pointer'): string {
  repo.git(['update-index', '--add', '--cacheinfo', `160000,${target},${path}`]);
  return commit(repo, {}, message);
}

interface World {
  readonly repo: FixtureRepo;
  /** The base the lane was cut from, also origin/main at the start. */
  readonly base: string;
  /** The reviewed head: the change adds src/feature.ts and edits line one of src/app.ts. */
  readonly reviewed: string;
}

function world(baseFiles: Readonly<Record<string, string>> = {}, indexOnly: Readonly<Record<string, string>> = {}): World {
  const repo = makeFixtureRepo('carry-app');
  repos.push(repo);
  for (const [path, content] of Object.entries(indexOnly)) indexEntry(repo, path, content);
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
    // A loaded runner can take a second over a question, and these tests ask far more than an hour's answers:
    // the cool-down and the answer budget have their own tests.
    coverageCarryMemory: new CoverageCarryMemory({ slowMs: Number.POSITIVE_INFINITY, answersPerHour: Number.POSITIVE_INFINITY }),
  });
  return { service, ledger, worktrees, home };
}

let lenses = 0;

/** A review job `parent` commissioned on `head`, in the state named. */
function reviewJob(
  r: Rig, parent: string, head: string,
  options: {
    readonly state?: 'delivered' | 'working' | 'binned' | 'finished' | 'finished-undelivered';
    readonly deliverable?: 'review' | 'investigation';
    /** Admitted as a blind review, with its coverage as `GET .../blind-coverage` would read it. */
    readonly blind?: 'qualifying' | 'released' | 'invalidated';
  } = {},
): string {
  lenses += 1;
  const id = `lens-${lenses}`;
  r.ledger.addJob({ id, repo: 'carry-app', title: id, briefing: 'review', deliverable: options.deliverable ?? 'review', parentJobId: parent, targetSha: head });
  if (options.blind !== undefined) {
    r.ledger.appendCustomEvent({ kind: BLIND_ADMITTED_EVENT, jobId: id, payload: { role: 'blind', attested: true, target_sha: head } });
    if (options.blind === 'released') r.ledger.appendCustomEvent({ kind: BLIND_RELEASED_EVENT, jobId: id, payload: { by: 'gru', reason: 'the report cannot serve as a completed review' } });
    if (options.blind === 'invalidated') {
      r.ledger.appendCustomEvent({
        kind: BLIND_ACCESS_EVENT, jobId: id,
        payload: { source: 'operator', session: null, scanned: 1, rule_sha256: 'r', prohibited: [{ index: 0, toolName: 'read', code: 'excluded', path: 'x', excerptSha256: 'e' }] },
      });
    }
  }
  r.ledger.setJobStatus(id, 'working');
  const state = options.state ?? 'delivered';
  if (state === 'working') return id;
  if (state === 'binned' || state === 'finished-undelivered') {
    r.ledger.setJobStatus(id, state === 'binned' ? 'binned' : 'done');
    return id;
  }
  r.ledger.setJobStatus(id, 'delivered');
  if (state === 'finished') {
    r.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: id, payload: {} });
    r.ledger.setJobStatus(id, 'done');
  }
  return id;
}

/** An implementation job with its lane, the base record the worktree manager
 * writes at creation (`base: null`: an older lane without one), and a
 * delivered review on each of `reviews` (the reviewed head by default). */
async function job(
  r: Rig, w: World, jobId = 'job-1',
  options: {
    readonly base?: { readonly branch?: string; readonly sha?: string } | null;
    readonly reviews?: readonly string[];
    readonly deliverable?: JobDeliverable;
    readonly lane?: boolean;
  } = {},
): Promise<void> {
  await breathe();
  r.ledger.addJob({ id: jobId, repo: 'carry-app', title: jobId, briefing: 'the change', ...(options.deliverable === undefined ? {} : { deliverable: options.deliverable }) });
  if (options.lane === false) return;
  await r.worktrees.createJobWorktree({ repoPath: w.repo.path, jobId });
  if (options.base !== null) {
    r.ledger.appendCustomEvent({
      kind: LANE_BASE_BRANCH_EVENT, jobId,
      payload: { id: jobId, base_branch: options.base?.branch ?? 'main', base_sha: options.base?.sha ?? w.base },
    });
  }
  if (options.deliverable === undefined) {
    for (const head of options.reviews ?? [w.reviewed]) reviewJob(r, jobId, head);
  }
}

/** The lane's branch is at `sha`: where the minion's commits leave it. */
function laneHead(repo: FixtureRepo, jobId: string, sha: string): void {
  repo.git(['update-ref', `refs/heads/gru/${jobId}`, sha]);
}

/** Ask with the lane at the target, as a minion does after committing. */
function ask(r: Rig, w: World, lastReviewedSha: string, targetSha: string, baseSha?: string, jobId = 'job-1'): CoverageCarryAnswer {
  const target = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${targetSha}^{commit}`], { cwd: w.repo.path, encoding: 'utf-8' }).stdout.trim();
  if (target !== '') laneHead(w.repo, jobId, target);
  return r.service.coverageCarry(jobId, { lastReviewedSha, targetSha, ...(baseSha === undefined ? {} : { baseSha }) });
}

const notCarried = (reason: string): Record<string, unknown> => ({ carried: false, reason });

function records(r: Rig, kind: string, jobId = 'job-1'): readonly { readonly seq: number; readonly payload: unknown }[] {
  return r.ledger.listJobEventsByKinds(jobId, [kind], { limit: 100 });
}

/** The SHA-256 a carried record keeps of its whole path list. */
function pathsDigest(paths: readonly string[]): string {
  const digest = createHash('sha256');
  for (const path of paths) digest.update(path, 'utf-8').update('\0');
  return digest.digest('hex');
}

/** What the PR shows: the target against its merge base with the base branch. */
function prDiff(repo: FixtureRepo, target: string): readonly string[] {
  return repo.git(['diff', '--name-status', '--no-renames', `refs/remotes/origin/main...${target}`]).split('\n').filter((line) => line !== '');
}

describe('coverage carry: documentation', () => {
  it('a head that changed only documentation carries, records the proof once and re-issues the same receipt', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const target = commit(repo, { 'docs/guide.md': 'guide, corrected\n', 'README.md': '# corrected\n' }, 'docs');

    const answer = ask(r, w, reviewed.slice(0, 12), target);
    const carried = records(r, COVERAGE_CARRIED_EVENT);
    expect(carried).toHaveLength(1);
    expect(answer).toEqual({ carried: true, class: 'documentation', receipt: carried[0]!.seq, source_kind: 'round' });
    expect(carried[0]!.payload).toEqual({
      range: `${reviewed}..${target}`, last_reviewed_sha: reviewed, target_sha: target, class: 'documentation',
      changed_path_count: 2, changed_paths: ['README.md', 'docs/guide.md'], changed_paths_sha256: pathsDigest(['README.md', 'docs/guide.md']),
      manifest_blob: null, lane_base_sha: w.base, source_kind: 'round',
    });

    // Asked again, by full ids and with a base_sha: the same answer, nothing new.
    expect(ask(r, w, reviewed, target, reviewed)).toEqual(answer);
    // The receipt is re-issued only while its pair is tied to the job: with the lane moved on it is not,
    // and its record stands; back at the target, the same receipt.
    laneHead(repo, 'job-1', commit(repo, { 'src/feature.ts': 'export const feature = 2;\n' }, 'more'));
    expect(r.service.coverageCarry('job-1', { lastReviewedSha: reviewed, targetSha: target })).toEqual(notCarried('target_not_lane_head'));
    laneHead(repo, 'job-1', target);
    expect(r.service.coverageCarry('job-1', { lastReviewedSha: reviewed, targetSha: target })).toEqual(answer);
    expect(records(r, COVERAGE_CARRIED_EVENT)).toHaveLength(1);
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(1);

    // The record counts every path and lists at most COVERAGE_CARRIED_PATHS_MAX of them.
    branch(repo, 'many', reviewed);
    const many = commit(repo, Object.fromEntries(Array.from({ length: COVERAGE_CARRIED_PATHS_MAX + 3 }, (_unused, index) => [`docs/many/${index}.md`, `${index}\n`])), 'many docs');
    expect(ask(r, w, reviewed, many)).toMatchObject({ carried: true });
    const widest = records(r, COVERAGE_CARRIED_EVENT).map((event) => event.payload as { target_sha: string; changed_path_count: number; changed_paths: string[] })
      .find((payload) => payload.target_sha === many)!;
    expect(widest.changed_path_count).toBe(COVERAGE_CARRIED_PATHS_MAX + 3);
    expect(widest.changed_paths).toHaveLength(COVERAGE_CARRIED_PATHS_MAX);
    // And at most COVERAGE_CARRIED_PATHS_MAX_BYTES of them, with a digest of the whole list.
    const long = Array.from({ length: 10 }, (_unused, index) => `docs/${index}${'a'.repeat(990)}.md`);
    const longTarget = commitPaths(repo, reviewed, long);
    expect(ask(r, w, reviewed, longTarget)).toMatchObject({ carried: true });
    const longest = records(r, COVERAGE_CARRIED_EVENT).map((event) => event.payload as Record<string, unknown>).find((payload) => payload['target_sha'] === longTarget)!;
    const fits = Math.floor(COVERAGE_CARRIED_PATHS_MAX_BYTES / Buffer.byteLength(long[0]!));
    expect(longest).toMatchObject({ changed_path_count: 10, changed_paths: long.slice(0, fits), changed_paths_sha256: pathsDigest(long) });
    expect(fits).toBe(4);
  });

  it('documentation is prose in the conventional places: code, build files and other Markdown are not', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    branch(repo, 'mixed', reviewed);
    const mixed = commit(repo, { 'docs/guide.md': 'corrected\n', 'src/feature.ts': 'export const feature = 2;\n' }, 'docs and source');
    expect(ask(r, w, reviewed, mixed)).toEqual(notCarried('not_documentation'));
    for (const [index, path] of [
      'roles/lead.md', 'src/README.md', 'prompts/system.md', 'packages/a/docs/guide.md',
      'docs/package.json', 'docs/conf.py', 'docs/scripts/build.sh', 'docs/requirements.txt', 'docs/logo.svg',
      'README.sh', 'CHANGELOG.ts', 'LICENSE-check.mjs',
      // MDX runs in the docs build; a licence or notice is a legal change.
      'docs/intro.mdx', 'LICENSE', 'LICENSE.md', 'LICENSE.txt', 'NOTICE',
    ].entries()) {
      await breathe();
      branch(repo, `other-${index}`, reviewed);
      expect(ask(r, w, reviewed, commit(repo, { [path]: 'content\n' })), path).toEqual(notCarried('not_documentation'));
    }
    // Every default place carries. README.md exists already, so README and its variants are added beside it.
    branch(repo, 'defaults', reviewed);
    const prose = ['md', 'markdown', 'rst', 'adoc', 'png', 'jpg', 'jpeg', 'gif', 'webp'].map((extension) => `docs/deep/a/file.${extension}`);
    const roots = ['README', 'README.md', 'README.rst', 'README.txt', 'CHANGELOG', 'CHANGELOG.md'];
    const defaults = commit(repo, Object.fromEntries([...prose, ...roots].map((path) => [path, `${path}\n`])));
    expect(ask(r, w, reviewed, defaults)).toMatchObject({ carried: true, class: 'documentation' });
    // A rename is a deletion and an addition, each judged by its own path.
    branch(repo, 'renamed', reviewed);
    repo.git(['mv', 'docs/guide.md', 'docs/renamed.md']);
    expect(ask(r, w, reviewed, commit(repo, {}, 'rename inside docs'))).toMatchObject({ carried: true, class: 'documentation' });
    branch(repo, 'moved-source', reviewed);
    repo.git(['mv', 'src/feature.ts', 'docs/feature.md']);
    expect(ask(r, w, reviewed, commit(repo, {}, 'source renamed into docs'))).toEqual(notCarried('not_documentation'));
  });

  it('an instruction file or a hidden path is never documentation, at any depth and whatever the globs say', async () => {
    for (const manifest of [undefined, '[review]\ndocs = ["**"]\n']) {
      const label = manifest === undefined ? 'default' : 'widened';
      const widened = manifest !== undefined;
      const w = world(widened ? { [MANIFEST]: manifest } : {});
      const { repo, reviewed } = w;
      const r = rig();
      await job(r, w);
      // Index-only commits: each name is stored exactly as spelled, whatever the filesystem folds.
      const refused = async (path: string, reason: string): Promise<void> => {
        await breathe();
        expect(ask(r, w, reviewed, commitPaths(repo, reviewed, [path, 'docs/beside.md'])), `${label}: ${path}`).toEqual(notCarried(reason));
      };
      for (const path of [
        'docs/AGENTS.md', 'docs/CLAUDE.md', 'docs/CONTRIBUTING.md', 'docs/deep/agents.md', 'CONTRIBUTING.md',
        // The family: a name that is or starts with AGENTS., CLAUDE. or GEMINI., and SKILL.md.
        'docs/CLAUDE.local.md', 'docs/AGENTS.override.md', 'docs/GEMINI.md', 'docs/skills/x/SKILL.md', 'docs/Skill.md',
        // Compared after compatibility normalisation and full case folding: a long s, fullwidth letters.
        'docs/AGENT\u017F.md', 'docs/\uFF21\uFF27\uFF25\uFF2E\uFF34\uFF33.md',
        ...(widened ? ['AGENTS.md', 'CLAUDE', 'src/CLAUDE.md', 'web/Contributing.md', 'GEMINI.txt'] : []),
      ]) await refused(path, 'instruction_file');
      // A dotfile or anything under a hidden folder is configuration, whatever its extension.
      for (const path of [
        'docs/.claude/skills/x/SKILL.md', 'docs/.claude/rules/x.md', 'docs/.claude/agents/x.md', 'docs/.claude/commands/x.md', 'docs/.notes.md',
        'docs/.github/workflows/x.yml',
        ...(widened ? ['.github/workflows/x.md', '.env', 'src/.config/x.md'] : []),
      ]) await refused(path, 'hidden_path');
      // Beside them, what the globs name still carries, names that only resemble the family included (with "**", source too).
      const prose = commitPaths(repo, reviewed, ['docs/deep/guide.md', 'docs/agents-guide.md', 'docs/MYCLAUDE.md', 'docs/skills.md', ...(widened ? ['src/notes.ts'] : [])]);
      expect(ask(r, w, reviewed, prose), label).toMatchObject({ carried: true, class: 'documentation' });
    }
  });

  it('only regular, non-executable files are documentation, whatever the globs', async () => {
    for (const manifest of [undefined, '[review]\ndocs = ["docs/**"]\n']) {
      const w = world({ 'docs/tool.md': 'tool\n', ...(manifest === undefined ? {} : { [MANIFEST]: manifest }) });
      const { repo } = w;
      // A reviewed head with a symlink and an executable, so that losing either is judged too.
      link(repo, 'docs/alias.md', 'guide.md', 'a link');
      const reviewed = setExecutable(repo, 'docs/tool.md', true);
      const r = rig();
      await job(r, w, 'job-1', { reviews: [reviewed] });
      const cases: readonly (readonly [string, () => string])[] = [
        ['a new symlink to source', () => link(repo, 'docs/app-link.md', '../src/app.ts')],
        ['a file turned into a symlink', () => link(repo, 'docs/guide.md', '../src/app.ts')],
        ['a symlink turned into a file', () => { unlinkSync(join(repo.path, 'docs/alias.md')); return commit(repo, { 'docs/alias.md': 'prose\n' }); }],
        ['a deleted symlink', () => commit(repo, { 'docs/alias.md': null })],
        ['an executable bit added', () => setExecutable(repo, 'docs/guide.md', true)],
        ['an executable bit removed', () => setExecutable(repo, 'docs/tool.md', false)],
        ['an edited executable', () => commit(repo, { 'docs/tool.md': 'edited\n' })],
        ['a new executable', () => addExecutable(repo, 'docs/run.md')],
        // What a submodule pointer names is not in this store to be judged.
        ['a submodule', () => gitlink(repo, 'docs/theme.md', w.base)],
      ];
      for (const [index, [label, change]] of cases.entries()) {
        await breathe();
        branch(repo, `plain-${index}`, reviewed);
        expect(ask(r, w, reviewed, change()), `${manifest === undefined ? 'default' : 'widened'}: ${label}`).toEqual(notCarried('not_a_plain_file'));
      }
      branch(repo, 'plain-edit', reviewed);
      expect(ask(r, w, reviewed, commit(repo, { 'docs/guide.md': 'prose\n' }))).toMatchObject({ carried: true });
    }
  });

  it('takes [review] from the manifest at the lane\'s base, so a change never brings its own exemption', async () => {
    const handbook = '[review]\ndocs = ["handbook/**"]\n';
    const w = world({ [MANIFEST]: handbook, 'handbook/start.md': 'start\n' });
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const inHandbook = commit(repo, { 'handbook/start.md': 'start, corrected\n' });
    expect(ask(r, w, reviewed, inHandbook)).toMatchObject({ carried: true, class: 'documentation' });
    expect(records(r, COVERAGE_CARRIED_EVENT)[0]!.payload).toMatchObject({ manifest_blob: repo.git(['rev-parse', `${w.base}:${MANIFEST}`]) });
    branch(repo, 'elsewhere', reviewed);
    expect(ask(r, w, reviewed, commit(repo, { 'docs/guide.md': 'corrected\n' }))).toEqual(notCarried('not_documentation'));

    // A delta that touches anything under .gru-command/ is reviewed, in any letter case.
    for (const [label, files] of [
      ['widens docs', { [MANIFEST]: '[review]\ndocs = ["**"]\n', 'src/feature.ts': 'export const feature = 3;\n' }],
      ['edits the manifest', { [MANIFEST]: `${handbook}# note\n` }],
      ['another file under the folder', { '.gru-command/notes.md': 'note\n' }],
      ['deletes the manifest', { [MANIFEST]: null }],
    ] as const) {
      branch(repo, 'widen', reviewed);
      expect(ask(r, w, reviewed, commit(repo, files)), label).toEqual(notCarried('gru_command_changed'));
    }
    branch(repo, 'widen', reviewed);
    indexEntry(repo, '.Gru-Command/notes.md', 'note\n');
    expect(ask(r, w, reviewed, commit(repo, {}))).toEqual(notCarried('gru_command_changed'));

    // The change's own manifest, reviewed as part of it, exempts nothing: the rules are the base's.
    const own = world();
    const widened = commit(own.repo, { [MANIFEST]: '[review]\ndocs = ["src/**"]\n' }, 'the change widens its own rules');
    const r2 = rig();
    await job(r2, own, 'job-1', { reviews: [widened] });
    expect(ask(r2, own, widened, commit(own.repo, { 'src/feature.ts': 'export const feature = 9;\n' }))).toEqual(notCarried('not_documentation'));
    // Nor can an unreviewed commit that widens them be the head a carry starts from.
    const unreviewed = commit(own.repo, { [MANIFEST]: '[review]\ndocs = ["**"]\n' }, 'unreviewed');
    expect(ask(r2, own, unreviewed, commit(own.repo, { 'src/feature.ts': 'export const feature = 10;\n' }))).toEqual(notCarried('last_not_reviewed'));

    // A rule changed on the base branch applies to lanes cut after it.
    const later = world();
    const r3 = rig();
    await job(r3, later);
    advanceBase(later.repo, { [MANIFEST]: '[review]\ncarry = false\n' });
    expect(ask(r3, later, later.reviewed, commit(later.repo, { 'docs/guide.md': 'corrected\n' }))).toMatchObject({ carried: true });
  });

  it('a lane without a recorded verified base carries nothing, in either class', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w, 'older', { base: null });
    await job(r, w, 'gone-base', { base: { sha: 'ab'.repeat(20) } });
    const docs = commit(repo, { 'docs/guide.md': 'corrected\n' });
    branch(repo, 'change', reviewed);
    const base = advanceBase(repo, { 'src/other.ts': 'other\n' });
    const merged = merge(repo, 'main');
    for (const jobId of ['older', 'gone-base']) {
      expect(ask(r, w, reviewed, docs, undefined, jobId), jobId).toEqual(notCarried('lane_base_unrecorded'));
      expect(ask(r, w, reviewed, merged, base, jobId), jobId).toEqual(notCarried('lane_base_unrecorded'));
    }
    // jobs.base_branch and the remote's default never stand in for the record.
    r.ledger.addJob({ id: 'column-only', repo: 'carry-app', title: 'column', briefing: 'x', baseBranch: 'main' });
    await r.worktrees.createJobWorktree({ repoPath: repo.path, jobId: 'column-only' });
    reviewJob(r, 'column-only', reviewed);
    repo.git(['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);
    expect(ask(r, w, reviewed, merged, base, 'column-only')).toEqual(notCarried('lane_base_unrecorded'));
  });

  it('a manifest at the lane\'s base that cannot be read as the manifest carries nothing', async () => {
    const r = rig();
    const refused = async (jobId: string, w: World): Promise<void> => {
      await job(r, w, jobId);
      expect(ask(r, w, w.reviewed, commit(w.repo, { 'docs/guide.md': 'corrected\n' }), undefined, jobId), jobId).toEqual(notCarried('manifest_unreadable'));
    };
    for (const [index, broken] of ['[review]\ndocs = "docs/**"\n', 'not toml [', '[unknown]\nkey = 1\n'].entries()) {
      await refused(`broken-${index}`, world({ [MANIFEST]: broken }));
    }
    // Larger than the carry reads, though it would parse as a manifest with the defaults.
    await refused('oversized', world({ [MANIFEST]: `# ${'x'.repeat(COVERAGE_MANIFEST_MAX_BYTES)}\n` }));
    // The folder or the file in another letter case: a case-insensitive checkout reads it, opt-out included.
    const off = '[review]\ncarry = false\n';
    await refused('folder-case', world({}, { '.Gru-Command/worktree.toml': off }));
    await refused('file-case', world({}, { '.gru-command/Worktree.toml': off }));
    await refused('two-folders', world({}, { [MANIFEST]: '# defaults\n', '.GRU-COMMAND/other.toml': off }));
    // A symlinked manifest's blob is only the link's target, and a symlinked folder hides the file. Both lead
    // to a real `carry = false`; the file link's target even parses, as a TOML comment.
    for (const [jobId, at, target, real] of [
      ['linked-file', MANIFEST, '#shared.toml', '.gru-command/#shared.toml'],
      ['linked-folder', '.gru-command', 'settings', 'settings/worktree.toml'],
    ] as const) {
      const w = world({ [real]: off });
      switchTo(w.repo, 'main');
      const base = link(w.repo, at, target, 'a linked manifest');
      trackBase(w.repo, base);
      branch(w.repo, 'change', base);
      const reviewed = commit(w.repo, { 'src/feature.ts': 'export const feature = 1;\n' }, 'the change');
      await refused(jobId, { repo: w.repo, base, reviewed });
    }
    // Just under the bound is read.
    const w = world({ [MANIFEST]: `# ${'x'.repeat(COVERAGE_MANIFEST_MAX_BYTES - 100)}\n` });
    await job(r, w, 'large');
    expect(ask(r, w, w.reviewed, commit(w.repo, { 'docs/guide.md': 'corrected\n' }), undefined, 'large')).toMatchObject({ carried: true });
  });

  it('carry = false reviews every head move; docs = [] refuses documentation, even an empty commit, but still carries a base integration', async () => {
    const r = rig();
    const off = world({ [MANIFEST]: '[review]\ncarry = false\n' });
    await job(r, off, 'off');
    const offBase = advanceBase(off.repo, { 'src/other.ts': 'other\n' });
    const offMerge = merge(off.repo, 'main');
    expect(ask(r, off, off.reviewed, offMerge, offBase, 'off')).toEqual(notCarried('disabled'));
    branch(off.repo, 'docs-only', off.reviewed);
    expect(ask(r, off, off.reviewed, commit(off.repo, { 'docs/guide.md': 'corrected\n' }), undefined, 'off')).toEqual(notCarried('disabled'));

    const w = world({ [MANIFEST]: '[review]\ndocs = []\n' });
    const { repo, reviewed } = w;
    await job(r, w);
    expect(ask(r, w, reviewed, commit(repo, { 'docs/guide.md': 'corrected\n' }))).toEqual(notCarried('documentation_off'));
    // An empty commit changes no file at all: with the class off it still does not carry as documentation.
    branch(repo, 'empty', reviewed);
    expect(ask(r, w, reviewed, commit(repo, {}, 'empty'))).toEqual(notCarried('documentation_off'));
    branch(repo, 'change', reviewed);
    const base = advanceBase(repo, { 'src/other.ts': 'other\n' });
    expect(ask(r, w, reviewed, merge(repo, 'main'), base)).toMatchObject({ carried: true, class: 'base-integration' });
  });
});

describe('coverage carry: base integration', () => {
  it('a merge of the base branch that leaves the change alone carries and records the merged base, renames in it included', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    switchTo(repo, 'main');
    repo.git(['mv', 'src/main.ts', 'src/renamed.ts']);
    const base = commit(repo, { 'src/other.ts': 'export const other = 1;\n', 'docs/guide.md': 'base docs\n' }, 'base renames and edits');
    trackBase(repo, base);
    switchTo(repo, 'change');
    const target = merge(repo, 'main');
    // The base branch has moved on since the merge: the merged commit is still the newest one the target holds.
    advanceBase(repo, { 'src/later.ts': 'later\n' });

    // Without a base_sha a merge is never judged by its files alone.
    expect(ask(r, w, reviewed, target)).toEqual(notCarried('not_documentation'));
    const answer = ask(r, w, reviewed, target, base.slice(0, 12));
    const carried = records(r, COVERAGE_CARRIED_EVENT);
    expect(answer).toEqual({ carried: true, class: 'base-integration', receipt: carried[0]!.seq, source_kind: 'round' });
    expect(carried[0]!.payload).toEqual({
      range: `${reviewed}..${target}`, last_reviewed_sha: reviewed, target_sha: target, class: 'base-integration',
      changed_path_count: 4, changed_paths: ['docs/guide.md', 'src/main.ts', 'src/other.ts', 'src/renamed.ts'],
      changed_paths_sha256: pathsDigest(['docs/guide.md', 'src/main.ts', 'src/other.ts', 'src/renamed.ts']),
      base_sha: base, base_branch: 'main', manifest_blob: null, lane_base_sha: w.base, source_kind: 'round',
    });

    // A second merge on top of an earlier one is judged against the newest merged base.
    branch(repo, 'change', target);
    const newer = advanceBase(repo, { 'src/third.ts': 'third\n' });
    expect(ask(r, w, reviewed, merge(repo, 'main'), newer)).toMatchObject({ carried: true, class: 'base-integration' });
  });

  it('is refused when the change itself moved', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const base = advanceBase(repo, { 'src/other.ts': 'other\n' });
    // The merge resolution changed a file the change touches.
    const resolved = merge(repo, 'main', [], { 'src/feature.ts': 'export const feature = 99;\n' });
    expect(ask(r, w, reviewed, resolved, base)).toEqual(notCarried('change_files_differ'));
    // The merge, or a commit after it, changes a path the change did not.
    branch(repo, 'change', reviewed);
    const evil = merge(repo, 'main', [], { 'src/other.ts': 'rewritten inside the merge\n' });
    expect(ask(r, w, reviewed, evil, base)).toEqual(notCarried('change_paths_differ'));
    branch(repo, 'change', reviewed);
    merge(repo, 'main');
    expect(ask(r, w, reviewed, commit(repo, { 'src/extra.ts': 'extra\n' }), base)).toEqual(notCarried('change_paths_differ'));
  });

  it('is refused unless the merged commit is in the target and on the lane\'s recorded base branch', async () => {
    const w = world();
    const { repo, base: start, reviewed } = w;
    const r = rig();
    await job(r, w);
    const base = advanceBase(repo, { 'src/other.ts': 'other\n' });
    const target = merge(repo, 'main');
    // A commit reachable only from another branch, merged into the target: a pull request aimed elsewhere.
    branch(repo, 'release', start);
    const release = commit(repo, { 'src/release.ts': 'release\n' }, 'only on release');
    trackBase(repo, release, 'release');
    branch(repo, 'change', reviewed);
    const wrongBranch = merge(repo, 'release');
    expect(ask(r, w, reviewed, wrongBranch, release)).toEqual(notCarried('base_not_on_base_branch'));
    // base_sha that the target does not hold, or that the store does not have.
    expect(ask(r, w, reviewed, target, release)).toEqual(notCarried('base_not_in_target'));
    expect(ask(r, w, reviewed, target, 'ab'.repeat(20))).toEqual(notCarried('base_unknown'));
    // A recorded branch with no tracking ref, or a record that is revision syntax rather than a branch name.
    for (const [jobId, name] of [['gone', 'deleted'], ['syntax', 'main^0']] as const) {
      await job(r, w, jobId, { base: { branch: name } });
      expect(ask(r, w, reviewed, target, base, jobId), name).toEqual(notCarried('base_branch_unresolved'));
    }
    expect(records(r, COVERAGE_CARRIED_EVENT)).toHaveLength(0);
    expect(ask(r, w, reviewed, target, base)).toMatchObject({ carried: true });
  });

  it('a file the base also edited is reviewed again even when the merge kept the change\'s copy', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const base = advanceBase(repo, { 'src/app.ts': APP_BASE_FIX, 'src/other.ts': 'other\n' });
    // Both edit src/app.ts; the resolution keeps the change's whole file.
    const target = merge(repo, 'main', [], { 'src/app.ts': APP_CHANGED });
    // The file is identical at both heads and the same paths changed, yet the PR now removes the base's fix.
    expect(repo.git(['rev-parse', `${target}:src/app.ts`])).toBe(repo.git(['rev-parse', `${reviewed}:src/app.ts`]));
    expect(repo.git(['diff', base, target, '--', 'src/app.ts'])).toContain('-SECURITY FIX');
    expect(ask(r, w, reviewed, target, base)).toEqual(notCarried('base_changed_change_files'));
  });

  it('a target that also took in a newer base commit is reviewed again, whichever base_sha is named', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const older = advanceBase(repo, { 'src/other.ts': 'other\n' });
    const newer = advanceBase(repo, { 'docs/guide.md': 'base docs\n', 'src/fix.ts': 'fix\n' });
    merge(repo, older);
    // `-s ours` takes the newer base commit into history and none of its files.
    const target = merge(repo, newer, ['-s', 'ours']);
    expect(prDiff(repo, target)).toEqual(['M\tdocs/guide.md', 'M\tsrc/app.ts', 'A\tsrc/feature.ts', 'D\tsrc/fix.ts']);
    expect(ask(r, w, reviewed, target, older)).toEqual(notCarried('newer_base_in_target'));
    expect(ask(r, w, reviewed, target, newer)).toEqual(notCarried('change_paths_differ'));
  });

  it('a merge that drops the base\'s changes is never carried as documentation', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const base = advanceBase(repo, { 'src/fix.ts': 'security fix\n' });
    const ours = merge(repo, 'main', ['-s', 'ours']);
    // No file differs from the reviewed head, and the PR now deletes the base's fix.
    expect(repo.git(['diff', '--name-only', reviewed, ours])).toBe('');
    expect(prDiff(repo, ours)).toContain('D\tsrc/fix.ts');
    expect(ask(r, w, reviewed, ours)).toEqual(notCarried('merge_in_range'));
    expect(ask(r, w, reviewed, ours, base)).toEqual(notCarried('change_paths_differ'));
    // The same with a documentation commit on top of it.
    expect(ask(r, w, reviewed, commit(repo, { 'docs/guide.md': 'corrected\n' }))).toEqual(notCarried('merge_in_range'));

    // An honest merge that brought in only documentation carries as a base integration, not as documentation.
    const clean = world();
    const r2 = rig();
    await job(r2, clean);
    const docsBase = advanceBase(clean.repo, { 'docs/base.md': 'base docs\n' });
    const honest = merge(clean.repo, 'main');
    expect(ask(r2, clean, clean.reviewed, honest)).toEqual(notCarried('merge_in_range'));
    expect(ask(r2, clean, clean.reviewed, honest, docsBase)).toMatchObject({ carried: true, class: 'base-integration' });
  });

  it('a change file whose mode or submodule pointer moved is not identical, even with the same blob', async () => {
    const r = rig();
    const mode = world();
    await job(r, mode, 'mode');
    const base = advanceBase(mode.repo, { 'src/other.ts': 'other\n' });
    merge(mode.repo, 'main');
    const executable = setExecutable(mode.repo, 'src/feature.ts', true);
    expect(mode.repo.git(['rev-parse', `${executable}:src/feature.ts`])).toBe(mode.repo.git(['rev-parse', `${mode.reviewed}:src/feature.ts`]));
    expect(ask(r, mode, mode.reviewed, executable, base, 'mode')).toEqual(notCarried('change_files_differ'));

    // The change adds a submodule; after the base merge its pointer moves.
    const linked = world();
    const reviewed = gitlink(linked.repo, 'vendor/lib', linked.base);
    await job(r, linked, 'linked', { reviews: [reviewed] });
    const merged = advanceBase(linked.repo, { 'src/other.ts': 'other\n' });
    merge(linked.repo, 'main');
    const moved = gitlink(linked.repo, 'vendor/lib', merged);
    expect(ask(r, linked, reviewed, moved, merged, 'linked')).toEqual(notCarried('change_files_differ'));
  });

  it('two merge bases leave the change ambiguous', async () => {
    const repo = makeFixtureRepo('carry-criss-cross');
    repos.push(repo);
    const r = rig();
    const start = repo.head();
    // Two commits with identical content, merged in both orders: neither is "the" merge base.
    const side = (name: string): string => {
      branch(repo, name, start);
      return commit(repo, { 'src/shared.ts': 'shared\n' }, name);
    };
    const one = side('one');
    const two = side('two');
    branch(repo, 'change', one);
    merge(repo, two);
    const reviewed = commit(repo, { 'src/feature.ts': 'feature\n' }, 'the change');
    branch(repo, 'main', two);
    const base = merge(repo, one);
    trackBase(repo, base);
    switchTo(repo, 'change');
    const w = { repo, base: start, reviewed };
    await job(r, w);
    const target = merge(repo, 'main');
    expect(repo.git(['merge-base', '--all', reviewed, base]).split('\n')).toHaveLength(2);
    expect(ask(r, w, reviewed, target, base)).toEqual(notCarried('merge_base_ambiguous'));
  });
});

describe('coverage carry: tied to the job', () => {
  it('only a head one of this job\'s review jobs delivered on lends its coverage, so carries never chain', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    await job(r, w, 'other-job', { reviews: [] });
    const first = commit(repo, { 'docs/guide.md': 'one\n' });
    expect(ask(r, w, reviewed, first)).toMatchObject({ carried: true });
    // `first` was only carried: no lens reviewed it.
    expect(ask(r, w, first, commit(repo, { 'docs/guide.md': 'two\n' }))).toEqual(notCarried('last_not_reviewed'));

    // Each case is its own head with one review job; only the three before the last count.
    const cases: readonly (readonly [string, (head: string) => void, boolean])[] = [
      ['still working', (head) => reviewJob(r, 'job-1', head, { state: 'working' }), false],
      ['binned', (head) => reviewJob(r, 'job-1', head, { state: 'binned' }), false],
      ['finished without delivering', (head) => reviewJob(r, 'job-1', head, { state: 'finished-undelivered' }), false],
      ['an investigation, not a review', (head) => reviewJob(r, 'job-1', head, { deliverable: 'investigation' }), false],
      ['another job\'s review', (head) => reviewJob(r, 'other-job', head), false],
      // A blind review lends coverage only while its blind coverage qualifies.
      ['a blind review whose coverage was released', (head) => reviewJob(r, 'job-1', head, { blind: 'released' }), false],
      ['a blind review invalidated by observed access', (head) => reviewJob(r, 'job-1', head, { blind: 'invalidated' }), false],
      ['a blind review whose coverage qualifies', (head) => reviewJob(r, 'job-1', head, { blind: 'qualifying' }), true],
      ['delivered, then finished', (head) => reviewJob(r, 'job-1', head, { state: 'finished' }), true],
      // Only the full id: git would resolve a branch named like a short one first.
      ['recorded by a short id', (head) => reviewJob(r, 'job-1', head.slice(0, 12)), false],
    ];
    for (const [index, [label, commission, counts]] of cases.entries()) {
      await breathe();
      branch(repo, `binding-${index}`, reviewed);
      const head = commit(repo, { 'src/feature.ts': `export const feature = ${index + 2};\n` }, label);
      commission(head);
      const answer = ask(r, w, head, commit(repo, { 'docs/guide.md': `${label}\n` }));
      expect(answer, label).toMatchObject(counts ? { carried: true } : notCarried('last_not_reviewed'));
    }
    // Two commits unrelated to the job are not recorded as carried on it.
    repo.git(['switch', '--quiet', '--orphan', 'unrelated']);
    const stranger = commit(repo, { 'src/stranger.ts': 'stranger\n' }, 'unrelated');
    const strangerDocs = commit(repo, { 'docs/stranger.md': 'docs\n' }, 'unrelated docs');
    expect(ask(r, w, stranger, strangerDocs)).toEqual(notCarried('last_not_reviewed'));
  });

  it('a stored receipt is re-issued only while its review still lends coverage and its target is still the lane head', async () => {
    const w = world();
    const { repo } = w;
    const r = rig();
    await job(r, w, 'job-1', { reviews: [] });
    const lens = reviewJob(r, 'job-1', w.reviewed);
    const target = commit(repo, { 'docs/guide.md': 'corrected\n' });
    const carried = ask(r, w, w.reviewed, target);
    expect(carried).toMatchObject({ carried: true });
    // Asked without the service's memory, which would answer a repeated refusal itself.
    const again = (): CoverageCarryAnswer => carryReviewCoverage(r.ledger, r.worktrees.listWorktrees({ jobId: 'job-1' }), 'job-1', { lastReviewedSha: w.reviewed, targetSha: target });
    // The lane moved on to a code head: not carried; back at the target, the same receipt.
    laneHead(repo, 'job-1', commit(repo, { 'src/feature.ts': 'export const feature = 2;\n' }));
    expect(again()).toEqual(notCarried('target_not_lane_head'));
    laneHead(repo, 'job-1', target);
    expect(again()).toEqual(carried);
    // A newer recorded base whose manifest turns the carry off: the pair is judged again under its rules.
    const off = advanceBase(repo, { [MANIFEST]: '[review]\ncarry = false\n' });
    const recordBase = (sha: string): void => {
      r.ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId: 'job-1', payload: { id: 'job-1', base_branch: 'main', base_sha: sha } });
    };
    recordBase(off);
    expect(again()).toEqual(notCarried('disabled'));
    // Under the base it was judged by, the same receipt again.
    recordBase(w.base);
    expect(again()).toEqual(carried);
    // Every review of the job binned: the receipt is not re-issued, and its record stands.
    r.ledger.setJobStatus(lens, 'binned');
    expect(again()).toEqual(notCarried('last_not_reviewed'));
    expect(records(r, COVERAGE_CARRIED_EVENT)).toHaveLength(1);
  });

  it('only the current head of the lane\'s branch can be carried to', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const target = commit(repo, { 'docs/guide.md': 'corrected\n' });
    const direct = (): CoverageCarryAnswer => r.service.coverageCarry('job-1', { lastReviewedSha: reviewed, targetSha: target });
    // The lane's branch has not reached it, or has moved past it.
    laneHead(repo, 'job-1', reviewed);
    expect(direct()).toEqual(notCarried('target_not_lane_head'));
    laneHead(repo, 'job-1', commit(repo, { 'src/feature.ts': 'export const feature = 2;\n' }));
    expect(direct()).toEqual(notCarried('target_not_lane_head'));
    laneHead(repo, 'job-1', target);
    expect(direct()).toMatchObject({ carried: true });
  });
});

describe('coverage carry: the object store as it is', () => {
  it('heads that prove nothing are refused, each by its own reason', async () => {
    const w = world();
    const { repo, base, reviewed } = w;
    const r = rig();
    await job(r, w);
    const docs = commit(repo, { 'docs/guide.md': 'corrected\n' });
    reviewJob(r, 'job-1', docs);
    expect(ask(r, w, reviewed, reviewed)).toEqual(notCarried('same_head'));
    expect(ask(r, w, reviewed, reviewed.slice(0, 10))).toEqual(notCarried('same_head'));
    expect(ask(r, w, docs, reviewed)).toEqual(notCarried('not_ancestor'));
    const rebased = repo.git([...IDENTITY, 'commit-tree', '-p', base, '-m', 'rebased', `${docs}^{tree}`]);
    expect(ask(r, w, reviewed, rebased)).toEqual(notCarried('not_ancestor'));
    expect(ask(r, w, 'ab'.repeat(20), docs)).toEqual(notCarried('last_reviewed_unknown'));
    expect(ask(r, w, reviewed, 'cd'.repeat(20))).toEqual(notCarried('target_unknown'));
    // A branch spelled like a commit id never stands in for that id.
    repo.git(['branch', 'feedface', docs]);
    expect(ask(r, w, reviewed, 'feedface')).toEqual(notCarried('target_unknown'));

    // More files than a delta may list; exactly the bound still carries.
    const files = (count: number): Record<string, string> => Object.fromEntries(Array.from({ length: count }, (_unused, index) => [`docs/gen/${index}.md`, `${index}\n`]));
    branch(repo, 'wide', reviewed);
    expect(ask(r, w, reviewed, commit(repo, files(REVIEW_DELTA_MAX_PATHS + 1), 'wide'))).toEqual(notCarried('delta_too_large'));
    branch(repo, 'at-bound', reviewed);
    expect(ask(r, w, reviewed, commit(repo, files(REVIEW_DELTA_MAX_PATHS), 'at the bound'))).toMatchObject({ carried: true });

    // No job lane, and a lane whose repository cannot be read.
    await job(r, w, 'no-lane', { lane: false });
    expect(ask(r, w, reviewed, docs, undefined, 'no-lane')).toEqual(notCarried('lane_unavailable'));
    r.ledger.addJob({ id: 'no-repo', repo: 'gone', title: 'gone', briefing: 'x' });
    await r.worktrees.createJobWorktree({ repoPath: temp('gru-644-not-a-repo-'), jobId: 'no-repo' });
    expect(r.service.coverageCarry('no-repo', { lastReviewedSha: reviewed, targetSha: docs })).toEqual(notCarried('repository_unavailable'));
  });

  it('records a refusal only once both heads resolve: ids that name no commit, or a job with no lane, append nothing', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    await job(r, w, 'no-lane', { lane: false });
    r.ledger.addJob({ id: 'no-repo', repo: 'gone', title: 'gone', briefing: 'x' });
    await r.worktrees.createJobWorktree({ repoPath: temp('gru-644-not-a-repo-'), jobId: 'no-repo' });
    const docs = commit(repo, { 'docs/guide.md': 'corrected\n' });
    const id = (index: number): string => createHash('sha1').update(`unknown ${index}`).digest('hex');
    for (let index = 0; index < 25; index += 1) {
      expect(ask(r, w, id(index), docs)).toEqual(notCarried('last_reviewed_unknown'));
      expect(ask(r, w, reviewed, id(index + 100))).toEqual(notCarried('target_unknown'));
      expect(ask(r, w, id(index + 200), docs, undefined, 'no-lane')).toEqual(notCarried('lane_unavailable'));
      expect(r.service.coverageCarry('no-repo', { lastReviewedSha: id(index + 300), targetSha: docs })).toEqual(notCarried('repository_unavailable'));
    }
    for (const jobId of ['job-1', 'no-lane', 'no-repo']) expect(records(r, COVERAGE_NOT_CARRIED_EVENT, jobId), jobId).toHaveLength(0);
    // Once both resolve, a refusal is recorded.
    expect(ask(r, w, reviewed, reviewed)).toEqual(notCarried('same_head'));
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT).map((event) => event.payload)).toEqual([
      { last_reviewed_sha: reviewed, target_sha: reviewed, reason: 'same_head', refusal: `${reviewed}..${reviewed} same_head` },
    ]);
  });

  it('records the same refusal once, however often it is asked', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const source = commit(repo, { 'src/feature.ts': 'export const feature = 2;\n' });
    // Spelled differently each time, so that none is answered from memory.
    for (const length of [12, 20, 40]) expect(ask(r, w, reviewed.slice(0, length), source)).toEqual(notCarried('not_documentation'));
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(1);
    // Another reason for the same pair is news; both again, in any order, are not.
    expect(ask(r, w, reviewed, source, reviewed)).toEqual(notCarried('base_not_on_base_branch'));
    expect(ask(r, w, reviewed.slice(0, 16), source)).toEqual(notCarried('not_documentation'));
    expect(ask(r, w, reviewed.slice(0, 16), source, reviewed)).toEqual(notCarried('base_not_on_base_branch'));
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(2);
    expect(ask(r, w, reviewed, commit(repo, { 'src/feature.ts': 'export const feature = 3;\n' }))).toEqual(notCarried('not_documentation'));
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(3);
  });

  it('an identical refused question is refused again from memory, with no git call and no ledger read, until the lane branch moves or the memory expires', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const source = commit(repo, { 'src/feature.ts': 'export const feature = 2;\n' });
    laneHead(repo, 'job-1', source);
    let clock = 0;
    const memory = new CoverageCarryMemory({ now: () => clock });
    const reads: string[] = [];
    const ledger = new Proxy(r.ledger, {
      get(target, property, receiver) {
        const value: unknown = Reflect.get(target, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          reads.push(String(property));
          return (value as (...parameters: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    const lanes = r.worktrees.listWorktrees({ jobId: 'job-1' });
    const question = (last = reviewed, target = source): CoverageCarryAnswer =>
      carryReviewCoverage(ledger, lanes, 'job-1', { lastReviewedSha: last, targetSha: target }, { memory });
    const counted = (run: () => CoverageCarryAnswer): { readonly answer: CoverageCarryAnswer; readonly git: number; readonly ledger: readonly string[] } => {
      const shim = installGitShim('');
      reads.length = 0;
      try {
        const answer = run();
        return { answer, git: shim.calls().length, ledger: [...reads] };
      } finally {
        shim.restore();
      }
    };
    const first = counted(() => question());
    expect(first.answer).toEqual(notCarried('not_documentation'));
    expect(first.git).toBeGreaterThan(0);
    // Only the job lookup every request makes.
    expect(counted(() => question())).toEqual({ answer: notCarried('not_documentation'), git: 0, ledger: ['getJob'] });
    // The lane branch moved and came back: asked in full once, then remembered again.
    laneHead(repo, 'job-1', reviewed);
    expect(counted(() => question()).answer).toEqual(notCarried('target_not_lane_head'));
    laneHead(repo, 'job-1', source);
    expect(counted(() => question()).git).toBeGreaterThan(0);
    expect(counted(() => question()).git).toBe(0);
    // Past its time, asked in full.
    clock += COVERAGE_MEMO_TTL_MS + 1;
    expect(counted(() => question()).git).toBeGreaterThan(0);
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(2);
    // A packed lane ref has no file to read without git: never remembered.
    repo.git(['pack-refs', '--all']);
    for (let attempt = 0; attempt < 2; attempt += 1) expect(counted(() => question())).toMatchObject({ answer: notCarried('not_documentation'), git: expect.any(Number) });
    expect(counted(() => question()).git).toBeGreaterThan(0);
    repo.git(['update-ref', 'refs/heads/gru/job-1', source]);
    // A head no review delivered on is asked again, since a delivery lifts that refusal; a carried answer is never remembered.
    const docs = commit(repo, { 'docs/guide.md': 'corrected\n' });
    const later = commit(repo, { 'docs/guide.md': 'corrected again\n' });
    laneHead(repo, 'job-1', later);
    expect(question(docs, later)).toEqual(notCarried('last_not_reviewed'));
    reviewJob(r, 'job-1', docs);
    expect(question(docs, later)).toMatchObject({ carried: true });
    expect(counted(() => question(docs, later)).git).toBeGreaterThan(0);
  });

  it('when a job\'s questions have run for more than a second in total inside a minute, its next ones are refused before any git call', async () => {
    expect([COVERAGE_SLOW_ASK_MS, COVERAGE_COOL_DOWN_MS]).toEqual([1_000, 60_000]);
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    await job(r, w, 'job-2');
    const target = commit(repo, { 'docs/guide.md': 'corrected\n' });
    laneHead(repo, 'job-1', target);
    laneHead(repo, 'job-2', target);
    // Each question reads its job's review jobs once: that read is where the clock moves, by `cost`.
    let clock = 0;
    let cost = 0;
    const ledger = new Proxy(r.ledger, {
      get(subject, property, receiver) {
        const value: unknown = Reflect.get(subject, property, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]): unknown => {
          if (property === 'listChildJobs') clock += cost;
          return (value as (...parameters: unknown[]) => unknown).apply(subject, args);
        };
      },
    });
    const memory = new CoverageCarryMemory({ now: () => clock, answersPerHour: Number.POSITIVE_INFINITY });
    const question = (jobId = 'job-1'): CoverageCarryAnswer =>
      carryReviewCoverage(ledger, r.worktrees.listWorktrees({ jobId }), jobId, { lastReviewedSha: reviewed, targetSha: target }, { memory });
    const refusedBeforeGit = (): void => {
      const shim = installGitShim('');
      try {
        expect(question()).toEqual(notCarried('cooling_down'));
        expect(shim.calls()).toEqual([]);
      } finally {
        shim.restore();
      }
    };
    // Questions of 800 ms each: two run (1.6 s in the minute), the rest of that minute is refused.
    cost = 800;
    const carried = question();
    expect(carried).toMatchObject({ carried: true });
    expect(question()).toEqual(carried);
    for (let attempt = 0; attempt < 4; attempt += 1) refusedBeforeGit();
    // Another job is not held back, and nothing was recorded for the refusals.
    expect(question('job-2')).toMatchObject({ carried: true });
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(0);
    // Once the first has left the minute, 800 ms remain in it: a question of 300 ms runs, and with 1.1 s in the
    // minute the next is refused.
    clock = 800 + COVERAGE_COOL_DOWN_MS;
    cost = 300;
    expect(question()).toEqual(carried);
    refusedBeforeGit();
    // A single question over a second refuses the next ones for a minute.
    clock += 2 * COVERAGE_COOL_DOWN_MS;
    cost = 1_500;
    expect(question()).toEqual(carried);
    cost = 0;
    clock += COVERAGE_COOL_DOWN_MS / 2;
    refusedBeforeGit();
    clock += COVERAGE_COOL_DOWN_MS;
    expect(question()).toEqual(carried);
  });

  it('past its hourly budget of recorded answers, a job\'s questions are refused before any git call', async () => {
    expect(COVERAGE_RECORDED_ANSWERS_PER_HOUR).toBe(20);
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    let hours = 0;
    const memory = new CoverageCarryMemory({ answersPerHour: 3, slowMs: Number.POSITIVE_INFINITY, wallClock: () => Date.now() + hours * 3_600_000 });
    const question = (target: string): CoverageCarryAnswer =>
      carryReviewCoverage(r.ledger, r.worktrees.listWorktrees({ jobId: 'job-1' }), 'job-1', { lastReviewedSha: reviewed, targetSha: target }, { memory });
    // Distinct real heads that are not the lane's: each refusal is recorded.
    const heads = [1, 2, 3, 4].map((index) => commit(repo, { 'src/feature.ts': `export const feature = ${index + 10};\n` }));
    for (const head of heads.slice(0, 3)) expect(question(head)).toEqual(notCarried('target_not_lane_head'));
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(3);
    const shim = installGitShim('');
    try {
      expect(question(heads[3]!)).toEqual(notCarried('answer_budget_spent'));
      expect(shim.calls()).toEqual([]);
    } finally {
      shim.restore();
    }
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(3);
    // An hour on, the budget is back.
    hours = 1.01;
    expect(question(heads[3]!)).toEqual(notCarried('target_not_lane_head'));
    expect(records(r, COVERAGE_NOT_CARRIED_EVENT)).toHaveLength(4);
    expect(() => new CoverageCarryMemory({ answersPerHour: 0 })).toThrow('answersPerHour must be a positive integer or Infinity');
  });

  it('reads the lane branch\'s ref file only when it is a regular file: a FIFO there cannot hold the event loop', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const target = commit(repo, { 'docs/guide.md': 'corrected\n' });
    laneHead(repo, 'job-1', target);
    const refFile = join(repo.path, '.git', 'refs', 'heads', 'gru', 'job-1');
    rmSync(refFile);
    execFileSync('mkfifo', [refFile]);
    // A writer that fills the FIFO three seconds from now: a read of it waits that long.
    const writer = spawn('sh', ['-c', `sleep 3; printf '%s\\n' ${target} > '${refFile}'`], { stdio: 'ignore' });
    try {
      const started = Date.now();
      const answer = carryReviewCoverage(r.ledger, r.worktrees.listWorktrees({ jobId: 'job-1' }), 'job-1', { lastReviewedSha: reviewed, targetSha: target }, { deadlineMs: 1_000 });
      // git itself waits on the FIFO until the deadline cuts it off.
      expect(answer).toMatchObject({ carried: false });
      expect(Date.now() - started).toBeLessThan(2_500);
    } finally {
      writer.kill('SIGKILL');
      rmSync(refFile, { force: true });
    }
  });

  it('reads the commits as they are: git replace refs and grafts change nothing', async () => {
    const w = world();
    const { repo, base, reviewed } = w;
    const r = rig();
    await job(r, w);
    // A replace ref shows a source change as a documentation-only commit.
    const real = commit(repo, { 'src/feature.ts': 'export const feature = "unreviewed";\n' }, 'source change');
    branch(repo, 'disguise', reviewed);
    const disguise = commit(repo, { 'docs/guide.md': 'harmless\n' }, 'documentation');
    repo.git(['replace', real, disguise]);
    expect(repo.git(['diff', '--name-only', reviewed, real])).toBe('docs/guide.md');
    expect(ask(r, w, reviewed, real)).toEqual(notCarried('not_documentation'));
    repo.git(['replace', '--delete', real]);

    // A graft makes a rebased head look like a child of the reviewed one.
    const rebased = repo.git([...IDENTITY, 'commit-tree', '-p', base, '-m', 'rebased', `${disguise}^{tree}`]);
    mkdirSync(join(repo.path, '.git', 'info'), { recursive: true });
    writeFileSync(join(repo.path, '.git', 'info', 'grafts'), `${rebased} ${reviewed}\n`);
    expect(() => repo.git(['merge-base', '--is-ancestor', reviewed, rebased])).not.toThrow();
    expect(ask(r, w, reviewed, rebased)).toEqual(notCarried('not_ancestor'));
  });

  it('refuses a shallow repository, whose hidden parents would pass over a newer base commit', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const older = advanceBase(repo, { 'src/other.ts': 'other\n' });
    const newer = advanceBase(repo, { 'src/fix.ts': 'fix\n' });
    // A side commit on the newer base, taken in with `-s ours`.
    branch(repo, 'side', newer);
    const side = commit(repo, {}, 'side');
    switchTo(repo, 'change');
    merge(repo, older);
    const target = merge(repo, side, ['-s', 'ours']);
    expect(ask(r, w, reviewed, target, older)).toEqual(notCarried('newer_base_in_target'));
    // A shallow file cuts the side commit's parents: the newer base is no longer in the target's history.
    writeFileSync(join(repo.path, '.git', 'shallow'), `${side}\n`);
    expect(repo.git(['merge-base', target, 'refs/remotes/origin/main'])).toBe(older);
    // Spelled differently, so that the refusal above is not answered from memory.
    expect(ask(r, w, reviewed, target, older.slice(0, 12))).toEqual(notCarried('shallow_repository'));
  });

  it('the service\'s repository-routing variables never reach its git reads', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const target = commit(repo, { 'docs/guide.md': 'corrected\n' });
    laneHead(repo, 'job-1', target);
    const shallow = join(temp('gru-644-shallow-'), 'shallow');
    writeFileSync(shallow, `${reviewed}\n`);
    const before = process.env['GIT_SHALLOW_FILE'];
    process.env['GIT_SHALLOW_FILE'] = shallow;
    try {
      expect(r.service.coverageCarry('job-1', { lastReviewedSha: reviewed, targetSha: target })).toMatchObject({ carried: true });
    } finally {
      if (before === undefined) delete process.env['GIT_SHALLOW_FILE'];
      else process.env['GIT_SHALLOW_FILE'] = before;
    }
  });

  it('never fetches into a partial clone: a missing object is not carried', async () => {
    const source = world({ [MANIFEST]: '# the defaults\n' });
    const target = commit(source.repo, { 'docs/guide.md': 'corrected\n' });
    source.repo.git(['config', 'uploadpack.allowFilter', 'true']);
    source.repo.git(['config', 'uploadpack.allowAnySHA1InWant', 'true']);
    const clone = join(temp('gru-644-partial-'), 'clone');
    // No blob is downloaded: not by the clone, and there is no checkout.
    execFileSync('git', ['clone', '--quiet', '--filter=blob:none', '--no-checkout', `file://${source.repo.path}`, clone], { stdio: 'ignore' });
    const inClone = (...args: readonly string[]): string => execFileSync('git', ['-C', clone, ...args], { encoding: 'utf-8' }).trim();
    inClone('update-ref', 'refs/remotes/origin/main', source.base);
    inClone('update-ref', 'refs/heads/gru/job-1', target);
    const manifest = source.repo.git(['rev-parse', `${source.base}:${MANIFEST}`]);
    const missing = (): boolean => inClone('rev-list', '--objects', '--missing=print', '--all').split('\n').includes(`?${manifest}`);
    expect(missing()).toBe(true);
    const r = rig();
    r.ledger.addJob({ id: 'job-1', repo: 'carry-app', title: 'partial', briefing: 'x' });
    r.ledger.appendCustomEvent({ kind: LANE_BASE_BRANCH_EVENT, jobId: 'job-1', payload: { id: 'job-1', base_branch: 'main', base_sha: source.base } });
    reviewJob(r, 'job-1', source.reviewed);
    const lane: WorktreeLane = {
      id: 'job-1', kind: 'job', repoPath: clone, repoName: 'carry-app', path: clone, branch: 'gru/job-1',
      sha: source.base, jobId: 'job-1', roundId: null, status: 'active',
    };
    expect(carryReviewCoverage(r.ledger, [lane], 'job-1', { lastReviewedSha: source.reviewed, targetSha: target }))
      .toEqual(notCarried('manifest_unreadable'));
    expect(missing(), 'nothing was fetched').toBe(true);
  });

  it('past its deadline a question is not carried, and a git call that would overrun it is cut off', async () => {
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    const target = commit(repo, { 'docs/guide.md': 'corrected\n' });
    laneHead(repo, 'job-1', target);
    const asked = (deadlineMs: number): CoverageCarryAnswer => carryReviewCoverage(
      r.ledger, r.worktrees.listWorktrees({ jobId: 'job-1' }), 'job-1', { lastReviewedSha: reviewed, targetSha: target }, { deadlineMs },
    );
    expect(asked(0)).toEqual(notCarried('deadline_exceeded'));
    const shim = installGitShim('case "$*" in *diff-tree*) exec sleep 30 >/dev/null 2>&1 ;; esac');
    try {
      const started = Date.now();
      expect(asked(3_000)).toEqual(notCarried('deadline_exceeded'));
      expect(Date.now() - started).toBeLessThan(20_000);
      expect(shim.calls().some((call) => call.includes('diff-tree'))).toBe(true);
    } finally {
      shim.restore();
    }
    expect(asked(30_000)).toMatchObject({ carried: true });
  });

  it('the deadline also cuts off the matching of paths against the globs', async () => {
    const w = world({ [MANIFEST]: SLOW_GLOBS_MANIFEST });
    const r = rig();
    await job(r, w);
    // 200 paths that only the last of 64 globs matches, each with a long segment the other 63 crawl over.
    const paths = Array.from({ length: 200 }, (_unused, index) => `docs/${String(index).padStart(4, '0')}${'a'.repeat(3_900)}.md`);
    const target = commitPaths(w.repo, w.reviewed, paths);
    laneHead(w.repo, 'job-1', target);
    const started = Date.now();
    expect(carryReviewCoverage(r.ledger, r.worktrees.listWorktrees({ jobId: 'job-1' }), 'job-1', { lastReviewedSha: w.reviewed, targetSha: target }, { deadlineMs: 1_500 }))
      .toEqual(notCarried('deadline_exceeded'));
    expect(Date.now() - started).toBeLessThan(6_000);
  });

  it('refuses a changed path longer than 4096 bytes before any glob sees it', async () => {
    const w = world({ [MANIFEST]: SLOW_GLOBS_MANIFEST });
    const r = rig();
    await job(r, w);
    // One path whose matching alone would run past the deadline.
    const long = commitPaths(w.repo, w.reviewed, [`docs/${'a'.repeat(100_000)}.md`]);
    const started = Date.now();
    expect(ask(r, w, w.reviewed, long)).toEqual(notCarried('path_too_long'));
    expect(Date.now() - started).toBeLessThan(2_000);
    // Exactly at the bound, and under the default globs, a path is matched and carries.
    const plain = world();
    const r2 = rig();
    await job(r2, plain);
    const atBound = `docs/${'a'.repeat(COVERAGE_PATH_MAX_BYTES - 'docs/'.length - '.md'.length)}.md`;
    expect(Buffer.byteLength(atBound)).toBe(COVERAGE_PATH_MAX_BYTES);
    expect(ask(r2, plain, plain.reviewed, commitPaths(plain.repo, plain.reviewed, [atBound]))).toMatchObject({ carried: true, class: 'documentation' });
    expect(ask(r2, plain, plain.reviewed, commitPaths(plain.repo, plain.reviewed, [`${atBound.slice(0, -3)}a.md`]))).toEqual(notCarried('path_too_long'));
  });

  it('a diff larger than its read, even of fewer than 500 paths, is too large and never parsed', async () => {
    const w = world();
    const r = rig();
    await job(r, w);
    // 450 paths of 10,000 bytes: about 4.5 MB of records, more than one read holds.
    const paths = Array.from({ length: 450 }, (_unused, index) => `docs/${String(index).padStart(4, '0')}${'a'.repeat(9_990)}.md`);
    expect(paths.reduce((total, path) => total + Buffer.byteLength(path), 0)).toBeGreaterThan(COVERAGE_GIT_OUTPUT_MAX_BYTES);
    expect(ask(r, w, w.reviewed, commitPaths(w.repo, w.reviewed, paths))).toEqual(notCarried('delta_too_large'));
  });

  it('a repository\'s submodule ignore settings never hide a moved submodule', async () => {
    const w = world();
    const { repo, base } = w;
    const r = rig();
    const reviewed = gitlink(repo, 'vendor/lib', base);
    await job(r, w, 'job-1', { reviews: [reviewed] });
    repo.git(['update-index', '--cacheinfo', `160000,${reviewed},vendor/lib`]);
    const moved = commit(repo, { 'docs/guide.md': 'corrected\n' }, 'docs and a moved submodule');
    laneHead(repo, 'job-1', moved);
    // As in a checkout that is itself a submodule: core.worktree is set, so git reads its .gitmodules.
    repo.git(['config', 'core.worktree', repo.path]);
    writeFileSync(join(repo.path, '.gitmodules'), '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = ./lib\n\tignore = all\n');
    expect(repo.git(['diff-tree', '-r', '--name-only', reviewed, moved], join(repo.path, '.git'))).toBe('docs/guide.md');
    expect(r.service.coverageCarry('job-1', { lastReviewedSha: reviewed, targetSha: moved })).toEqual(notCarried('not_documentation'));
    repo.git(['config', '--unset', 'core.worktree']);
    rmSync(join(repo.path, '.gitmodules'));
  });

  it('parses only plain records: renames, copies, other statuses, cut records and non-UTF-8 paths are refused', () => {
    const sha = 'a'.repeat(40);
    const raw = (text: string): Buffer => Buffer.from(text, 'utf-8');
    const entry = (status: string, path: string, oldMode = '100644', newMode = '100644'): string => `:${oldMode} ${newMode} ${sha} ${sha} ${status}\0${path}\0`;
    expect(parseCoverageDiff(raw(''))).toEqual([]);
    expect(parseCoverageDiff(raw(entry('A', 'a b\n.md', '000000') + entry('M', 'm') + entry('D', 'd', '100755', '000000') + entry('T', 't', '100644', '120000')))).toEqual([
      { status: 'A', path: 'a b\n.md', oldMode: '000000', newMode: '100644' }, { status: 'M', path: 'm', oldMode: '100644', newMode: '100644' },
      { status: 'D', path: 'd', oldMode: '100755', newMode: '000000' }, { status: 'T', path: 't', oldMode: '100644', newMode: '120000' },
    ]);
    for (const [label, bytes] of [
      ['a rename', raw(`:100644 100644 ${sha} ${sha} R100\0from\0to\0`)], ['a copy', raw(`:100644 100644 ${sha} ${sha} C75\0from\0to\0`)],
      ['unmerged', raw(entry('U', 'u'))], ['unknown status', raw(entry('X', 'x'))], ['a scored modification', raw(entry('M90', 'm'))],
      ['no path', raw(`:100644 100644 ${sha} ${sha} M\0`)], ['empty path', raw(entry('M', ''))], ['no header', raw('docs/guide.md\0')],
      ['no final NUL', raw(entry('M', 'm').slice(0, -1))],
      ['a path that is not UTF-8', Buffer.concat([raw(`:100644 100644 ${sha} ${sha} M\0docs/`), Buffer.from([0xff, 0x00])])],
    ] as const) {
      expect(parseCoverageDiff(bytes), label).toBeNull();
    }
    // The question's deadline is checked before each record.
    let checks = 0;
    const deadline = (): void => {
      checks += 1;
      if (checks === 2) throw new Error('past the deadline');
    };
    expect(() => parseCoverageDiff(raw(entry('M', 'a') + entry('M', 'b') + entry('M', 'c')), deadline)).toThrow('past the deadline');
    expect(checks).toBe(2);
  });
});

describe('coverage carry: the lane record', () => {
  it('the base the worktree manager records at creation is the one a real base merge carries against', async () => {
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
    r.ledger.addJob({ id: 'job-1', repo: 'carry-app', title: 'managed', briefing: 'the change' });
    const lane = await manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-1' });
    expect(r.ledger.latestJobEvent('job-1', LANE_BASE_BRANCH_EVENT)!.payload).toEqual({ id: 'job-1', base_branch: 'main', base_sha: lane.sha });

    // The change in the lane, reviewed there; the base moves on origin; the lane fetches and merges it.
    const reviewed = commit(repo, { 'src/feature.ts': 'export const feature = 1;\n' }, 'the change', lane.path);
    reviewJob(r, 'job-1', reviewed);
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
    const w = world();
    const { repo, reviewed } = w;
    const r = rig();
    await job(r, w);
    await job(r, w, 'finished');
    r.ledger.setJobStatus('finished', 'binned');
    for (const deliverable of ['review', 'investigation', 'artifact'] as const) await job(r, w, `report-${deliverable}`, { deliverable });
    const target = commit(repo, { 'docs/guide.md': 'corrected\n' });
    laneHead(repo, 'job-1', target);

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
      expect(carried).toEqual({ status: 200, json: { carried: true, class: 'documentation', receipt: records(r, COVERAGE_CARRIED_EVENT)[0]!.seq, source_kind: 'round' } });
    } finally {
      await new Promise<void>((resolve) => http.close(() => resolve()));
    }
  });
});
