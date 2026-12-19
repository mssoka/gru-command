import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { LedgerDb } from '../src/ledger/db.js';
import { LedgerApi } from '../src/ledger/api.js';
import { EventBus } from '../src/events/bus.js';
import { afterElapsed, commandReferencesTree, LaneGitTimeoutError, LaneLiveProcessError, LaneRemoteTimeoutError, LaneSessionBusyError, processTableAsync, psEnumerator, slowRemovalNotice, slowRemovalNoticeId, sweepWorkNotice, WorktreeManager, type PausedProcess, type RemovalWatchClock, type SavedWork, type TreeProcess, type WorktreeManagerOptions } from '../src/worktrees/manager.js';
import { laneLifecycleHooks } from '../src/worktrees/slimming.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { redactCredentials, REDACTION_PLACEHOLDER } from '../src/redaction.js';
import { createHash } from 'node:crypto';
import { laneProvenanceFromLedger } from '../src/worktrees/lane-provenance.js';
import { loadConfig, type RuntimeId } from '../src/config.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import type { AgentRuntime, AgentState, SpawnOptions } from '../src/runtime/types.js';
import type { SessionStore } from '../src/sessions/store.js';
import { attachBareOrigin, makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { installGitShim, REAL_GIT, ticking } from './helpers/slow-git.js';
import { runWorktreePortContract } from './helpers/worktree-port-contract.js';
import { LANE_BASE_BRANCH_EVENT } from '../src/dispatch/worktree-port.js';

/**
 * Worktree manager (SPEC ruling 18): branch-for-jobs at a fresh sha,
 * detached-for-reviews, sequential same-repo creation, preserve-first
 * sweep with pause-and-ask, containment-verified branch delete,
 * registry-only sweeps.
 */

interface BaseFallbackNotice {
  worktreeId: string;
  jobId: string;
  repoPath: string;
  repoName: string;
  defaultBranch: string | null;
  sha: string;
  detail: string;
}

interface Harness {
  repos: FixtureRepo[];
  manager: WorktreeManager;
  ledger: LedgerApi;
  escalations: { title: string; detail: string }[];
  /** #486: each pause's id and what it said about each process; #534: the
   * processes the callback was handed beside them. */
  pauses: { pauseId: string; details: readonly PausedProcess[]; processes: readonly TreeProcess[] }[];
  /** The ledger database, for rows a test seeds below the ledger API. */
  ledgerDb: LedgerDb;
  swept: string[];
  baseFallbacks: BaseFallbackNotice[];
  logs: { level: string; msg: string; fields: Record<string, unknown> }[];
  enumerator: ReturnType<typeof vi.fn>;
  preserveRoot: string;
  make: (name?: string) => FixtureRepo;
  dispose: () => Promise<void>;
}

function makeHarness(useDefaultEnumerator = false, extra: Partial<WorktreeManagerOptions> = {}): Harness {
  const repos: FixtureRepo[] = [];
  const escalations: { title: string; detail: string }[] = [];
  const pauses: Harness['pauses'] = [];
  const swept: string[] = [];
  const baseFallbacks: BaseFallbackNotice[] = [];
  const logs: Harness['logs'] = [];
  const ledgerDb = new LedgerDb(mkdtempSync(join(tmpdir(), 'gru-command-wtdata-')));
  const ledger = new LedgerApi(ledgerDb.handle, { bus: new EventBus({}) });
  const enumerator = vi.fn<(treePath: string) => readonly TreeProcess[]>(() => []);
  const preserveRoot = mkdtempSync(join(tmpdir(), 'gru-command-wtpreserve-'));
  const manager = new WorktreeManager({
    ledger,
    root: mkdtempSync(join(tmpdir(), 'gru-command-wtroot-')),
    preserveRoot,
    setupTimeoutMs: 30_000,
    killGraceMs: 25, // real-signal tests stay fast; production default is 1.5 s
    onSweepPaused: ({ worktree, processes, pauseId, details }) => {
      escalations.push({
        title: `paused: ${worktree.id}`,
        detail: processes.map((p) => p.pid).join(','),
      });
      pauses.push({ pauseId, details, processes });
    },
    onSwept: ({ worktree }) => {
      swept.push(worktree.id);
    },
    onBaseFallback: (input) => baseFallbacks.push({ ...input }),
    log: (level, msg, fields) => logs.push({ level, msg, fields: fields ?? {} }),
    ...(useDefaultEnumerator ? {} : { enumerateProcesses: (treePath: string) => enumerator(treePath) }),
    ...extra,
  });
  return {
    repos,
    manager,
    ledger,
    ledgerDb,
    escalations,
    pauses,
    swept,
    baseFallbacks,
    logs,
    enumerator,
    preserveRoot,
    make(name?: string): FixtureRepo {
      const repo = makeFixtureRepo(name ?? 'fixture-wt');
      repos.push(repo);
      return repo;
    },
    async dispose(): Promise<void> {
      for (const repo of repos) repo.cleanup();
      ledgerDb.close();
    },
  };
}

const cleanups: Harness[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!.dispose();
});

function harness(useDefaultEnumerator = false, extra: Partial<WorktreeManagerOptions> = {}): Harness {
  const h = makeHarness(useDefaultEnumerator, extra);
  cleanups.push(h);
  return h;
}

function seedOfflineNpmFixture(repo: FixtureRepo): void {
  repo.commitFile('fixture-dep/package.json', JSON.stringify({ name: 'fixture-dep', version: '1.0.0', main: 'index.js' }));
  repo.commitFile('fixture-dep/index.js', 'module.exports = 1;\n');
  repo.commitFile('package.json', JSON.stringify({
    name: 'fixture-wt',
    version: '1.0.0',
    scripts: { test: 'node -e "if (require(\'fixture-dep\') !== 1) process.exit(1)"' },
    dependencies: { 'fixture-dep': 'file:./fixture-dep' },
  }));
  execFileSync('npm', ['install', '--package-lock-only', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], {
    cwd: repo.path,
    stdio: 'pipe',
  });
  repo.commitFile('package-lock.json', readFileSync(join(repo.path, 'package-lock.json'), 'utf-8'));
  // The fixture depends only on its local package. Real lane setup must not contact
  // npm's audit/funding services while proving npm ci actually installs that package.
  repo.commitFile('.npmrc', 'offline=true\naudit=false\nfund=false\n');
}

describe('worktree manager: creation (ruling 18a/b/d/e)', () => {
  it('creates a job worktree on its own branch at the CURRENT fresh head, registered in the ledger', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-alpha', repo);
    const shaBefore = repo.head();
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-alpha' });
    expect(row.branch).toBe('gru/job-alpha');
    expect(row.sha).toBe(shaBefore);
    expect(row.kind).toBe('job');
    expect(row.status).toBe('active');
    // The worktree exists on disk at the registered path, on the branch.
    expect(existsSync(join(row.path, 'README.md'))).toBe(true);
    expect(repo.git(['rev-parse', '--abbrev-ref', 'HEAD'], row.path)).toBe('gru/job-alpha');
    // Registry row is the map (ruling 18b).
    expect(h.ledger.getWorktree('job-alpha')?.path).toBe(row.path);
  });

  it('applies the bootstrap manifest automatically at creation', async () => {
    const h = harness();
    const repo = h.make('fixture-boot');
    // Lanes apply their own committed manifest (#427), so the fixture commits it.
    repo.commitFile('.gru-command/worktree.toml', '[[setup]]\ncommand = "echo ok > .boot-marker"');
    ledgerJob(h, 'job-boot', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-boot' });
    expect(existsSync(join(row.path, '.boot-marker'))).toBe(true);
  });

  it('applies the lane\'s own committed manifest, never an uncommitted local edit; the warn names both files (#427)', async () => {
    const h = harness();
    const repo = h.make('fixture-lane-manifest');
    repo.commitFile('.gru-command/worktree.toml', '[[setup]]\ncommand = "echo committed > .committed-marker"\n');
    writeFileSync(join(repo.path, '.gru-command', 'worktree.toml'), '[[setup]]\ncommand = "echo local > .local-marker"\n');
    ledgerJob(h, 'job-lane-manifest', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-lane-manifest' });
    expect(existsSync(join(row.path, '.committed-marker'))).toBe(true);
    expect(existsSync(join(row.path, '.local-marker'))).toBe(false);
    const warn = h.logs.find((line) => line.level === 'warn' && line.msg.includes('manifest differs'));
    expect(warn?.fields).toMatchObject({
      source_manifest: join(realpathSync(repo.path), '.gru-command', 'worktree.toml'),
      lane_manifest: join(row.path, '.gru-command', 'worktree.toml'),
      lane_has_manifest: true,
    });
  });

  it('an uncommitted manifest in the source checkout only runs no setup, and the warn says the lane has none (#427)', async () => {
    const h = harness();
    const repo = h.make('fixture-local-only');
    mkdirSync(join(repo.path, '.gru-command'), { recursive: true });
    writeFileSync(join(repo.path, '.gru-command', 'worktree.toml'), '[[setup]]\ncommand = "echo local > .local-marker"\n');
    ledgerJob(h, 'job-local-only', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-local-only' });
    expect(row.status).toBe('active');
    expect(existsSync(join(row.path, '.local-marker'))).toBe(false);
    expect(existsSync(join(row.path, '.gru-command', 'worktree.toml'))).toBe(false);
    const warn = h.logs.find((line) => line.level === 'warn' && line.msg.includes('manifest differs'));
    expect(warn?.fields).toMatchObject({
      source_manifest: join(realpathSync(repo.path), '.gru-command', 'worktree.toml'),
      lane_manifest: join(row.path, '.gru-command', 'worktree.toml'),
      lane_has_manifest: false,
    });
  });

  it('an unreadable source manifest beside a lane with none still warns, naming both files and the error (#427)', async () => {
    const h = harness();
    const repo = h.make('fixture-unreadable-source');
    // A directory where the manifest file belongs: it exists, and reading it fails.
    mkdirSync(join(repo.path, '.gru-command', 'worktree.toml'), { recursive: true });
    ledgerJob(h, 'job-unreadable-source', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-unreadable-source' });
    expect(row.status).toBe('active');
    const warn = h.logs.find((line) => line.level === 'warn' && line.msg.includes('manifest differs'));
    expect(warn?.fields).toMatchObject({
      source_manifest: join(realpathSync(repo.path), '.gru-command', 'worktree.toml'),
      lane_manifest: join(row.path, '.gru-command', 'worktree.toml'),
      lane_has_manifest: false,
    });
    expect(String(warn?.fields['source_error'])).toMatch(/EISDIR/u);
  });

  it('a manifest merged on origin runs its setup in the next lane before the checkout pulls it; copies still come from the checkout (#427)', async () => {
    const h = harness();
    const repo = h.make('fixture-merged-unpulled');
    const origin = attachBareOrigin(repo);
    const localHead = repo.head();
    repo.commitFile('.gru-command/worktree.toml', '[[copy]]\nfrom = ".env.local"\nto = ".env.local"\n[[setup]]\ncommand = "echo merged > .merged-marker"\n');
    repo.git(['push', '--quiet', 'origin', 'main']);
    repo.git(['symbolic-ref', 'HEAD', 'refs/heads/main'], origin);
    // The owner's checkout never pulled the merge.
    repo.git(['reset', '--quiet', '--hard', localHead]);
    repo.git(['update-ref', '-d', 'refs/remotes/origin/main']);
    expect(existsSync(join(repo.path, '.gru-command', 'worktree.toml'))).toBe(false);
    writeFileSync(join(repo.path, '.env.local'), 'TOKEN=from-the-checkout\n');
    ledgerJob(h, 'job-merged-unpulled', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-merged-unpulled' });
    expect(row.baseSource).toBe('origin');
    expect(readFileSync(join(row.path, '.merged-marker'), 'utf-8')).toBe('merged\n');
    expect(readFileSync(join(row.path, '.env.local'), 'utf-8')).toBe('TOKEN=from-the-checkout\n');
    expect(h.logs.some((line) => line.level === 'warn' && line.msg.includes('manifest differs'))).toBe(false);
  });

  it('provisions full verification in a fresh job lane without local BMAD onboarding', async () => {
    const h = harness();
    const repo = h.make('fixture-unonboarded');
    seedOfflineNpmFixture(repo);
    const root = join(import.meta.dirname, '..');
    repo.commitFile('.gru-command/worktree.toml', readFileSync(join(root, '.gru-command', 'worktree.toml'), 'utf-8'));
    repo.commitFile('.gru-command/bmad-bootstrap.mjs', readFileSync(join(root, '.gru-command', 'bmad-bootstrap.mjs'), 'utf-8'));
    ledgerJob(h, 'job-unonboarded', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-unonboarded' });
    expect(existsSync(join(row.path, '.gru-command', 'bmad-bootstrap.mjs'))).toBe(true);
    expect(existsSync(join(repo.path, 'node_modules'))).toBe(false);
    expect(existsSync(join(row.path, 'node_modules', 'fixture-dep', 'index.js'))).toBe(true);
    expect(execFileSync('npm', ['test'], { cwd: row.path, encoding: 'utf-8' })).toContain('fixture-wt');
    expect(row.status).toBe('active');
  });

  it('an invalid historical BMAD source is inert; fresh GC lanes verify normally and preserve old records', async () => {
    const h = harness();
    const repo = h.make('fixture-invalid-bmad');
    seedOfflineNpmFixture(repo);
    const root = join(import.meta.dirname, '..');
    repo.commitFile('.gru-command/worktree.toml', readFileSync(join(root, '.gru-command', 'worktree.toml'), 'utf-8'));
    repo.commitFile('.gru-command/bmad-bootstrap.mjs', readFileSync(join(root, '.gru-command', 'bmad-bootstrap.mjs'), 'utf-8'));
    const record = '{"managed_by":"foreign","keep":true}\n';
    repo.commitFile('.gru-command/bmad-install.json', record);
    const source = join(repo.path, 'missing-source');
    repo.git(['config', '--local', 'gru-command.bmad-source', source]);
    ledgerJob(h, 'job-invalid-bmad', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-invalid-bmad' });
    expect(row.status).toBe('active');
    expect(execFileSync('npm', ['test'], { cwd: row.path, encoding: 'utf-8' })).toContain('fixture-wt');
    expect(repo.git(['config', '--local', '--get', 'gru-command.bmad-source'])).toBe(source);
    for (const path of [repo.path, row.path]) {
      expect(readFileSync(join(path, '.gru-command/bmad-install.json'), 'utf-8')).toBe(record);
      for (const name of ['_bmad', '_bmad-output', '.agents', '.claude']) expect(existsSync(join(path, name)), name).toBe(false);
    }
  });

  it('a fetched job HEAD with retired bootstrap is refused even after local source retirement, with complete rollback', async () => {
    const h = harness();
    const repo = h.make('fixture-retired-fetched-head');
    const retired = '# BEGIN GRU COMMAND BMAD BOOTSTRAP\n[[setup]]\ncommand = "node .gru-command/bmad-bootstrap.mjs"\n# END GRU COMMAND BMAD BOOTSTRAP\n';
    const remoteHead = repo.commitFile('.gru-command/worktree.toml', retired);
    const origin = attachBareOrigin(repo);
    repo.git(['push', '--quiet', 'origin', 'main']);
    repo.git(['symbolic-ref', 'HEAD', 'refs/heads/main'], origin);
    const clean = '[[setup]]\ncommand = "echo user-setup > .boot-marker"\n';
    const localHead = repo.commitFile('.gru-command/worktree.toml', clean);
    expect(localHead).not.toBe(remoteHead);
    expect(repo.git(['status', '--porcelain'])).toBe('');
    expect(repo.git(['ls-remote', '--symref', 'origin', 'HEAD'])).toContain(`${remoteHead}\tHEAD`);
    // A populated remote-tracking ref after refusal must come from the
    // manager's fetch, not from push or the local checkout's clean HEAD.
    repo.git(['update-ref', '-d', 'refs/remotes/origin/main']);
    ledgerJob(h, 'job-retired-head', repo);
    await expect(h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-retired-head' }))
      .rejects.toThrow(/retired GC-managed BMAD bootstrap/u);
    expect(h.ledger.getWorktree('job-retired-head')).toBeNull();
    expect(repo.git(['worktree', 'list'])).not.toContain('job-retired-head');
    expect(repo.git(['branch', '--list', 'gru/job-retired-head'])).toBe('');
    expect(repo.git(['rev-parse', 'refs/remotes/origin/main'])).toBe(remoteHead);
    expect(repo.head()).toBe(localHead);
    expect(h.baseFallbacks).toEqual([]);
    expect(readFileSync(join(repo.path, '.gru-command/worktree.toml'), 'utf-8')).toBe(clean);
  });

  it('writer children refuse their parent committed retired manifest while read-only and existing lanes remain intact', async () => {
    const h = harness();
    const repo = h.make('fixture-retired-parent-head');
    repo.commitFile('.gru-command/worktree.toml', '[[setup]]\ncommand = "echo user-setup > .boot-marker"\n');
    ledgerJob(h, 'job-retired-parent', repo);
    const parent = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-retired-parent' });
    const retired = '# BEGIN GRU COMMAND BMAD BOOTSTRAP\n[[setup]]\ncommand = "node .gru-command/bmad-bootstrap.mjs"\n# END GRU COMMAND BMAD BOOTSTRAP\n[verify]\nfull = "npm test"\n';
    writeFileSync(join(parent.path, '.gru-command/worktree.toml'), retired);
    repo.git(['add', '.gru-command/worktree.toml'], parent.path);
    repo.git(['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'historical parent manifest'], parent.path);
    const gitDir = repo.git(['rev-parse', '--path-format=absolute', '--git-dir'], parent.path);
    mkdirSync(join(gitDir, 'gru-command'), { recursive: true });
    const binding = join(gitDir, 'gru-command/bmad-runtime.json');
    writeFileSync(binding, '{"runtime_id":"historical","keep":true}\n');
    const before = readFileSync(binding, 'utf-8');
    await expect(h.manager.createChildWorktree({ repoPath: repo.path, jobId: 'job-retired-parent',
      childId: 'refused-writer', parentPath: parent.path, authority: 'writer' }))
      .rejects.toThrow(/retired GC-managed BMAD bootstrap/u);
    expect(h.ledger.getWorktree('refused-writer')).toBeNull();
    expect(repo.git(['branch', '--list', 'gru/job-retired-parent-child-refused-writer'])).toBe('');
    const reader = await h.manager.createChildWorktree({ repoPath: repo.path, jobId: 'job-retired-parent',
      childId: 'historical-reader', parentPath: parent.path, authority: 'read-only' });
    expect(readFileSync(join(reader.path, '.gru-command/worktree.toml'), 'utf-8')).toBe(retired);
    expect(readFileSync(join(parent.path, '.gru-command/worktree.toml'), 'utf-8')).toBe(retired);
    expect(readFileSync(binding, 'utf-8')).toBe(before);
    expect(h.ledger.getWorktree(parent.id)?.status).toBe('active');
  });

  it('rolls the worktree back when the bootstrap manifest fails', async () => {
    const h = harness();
    const repo = h.make('fixture-bootfail');
    repo.commitFile('.gru-command/worktree.toml', '[[setup]]\ncommand = "exit 9"');
    ledgerJob(h, 'job-bootfail', repo);
    await expect(
      h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-bootfail' }),
    ).rejects.toThrowError(/exited 9/);
    expect(repo.git(['worktree', 'list'])).not.toContain('job-bootfail');
    expect(h.ledger.getWorktree('job-bootfail')).toBeNull();
  });

  it('resolves a FRESH head per creation — a later job starts at the advanced head, not a held sha', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-first', repo);
    ledgerJob(h, 'job-second', repo);
    const first = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-first' });
    const advanced = repo.commitFile('src/next.ts', 'export const next = 2;\n');
    const second = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-second' });
    expect(first.sha).not.toBe(second.sha);
    expect(second.sha).toBe(advanced);
  });

  it('serializes same-repo creation (ruling 18e): concurrent creates all land, each own lane', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-a', repo);
    ledgerJob(h, 'job-b', repo);
    ledgerJob(h, 'job-c', repo);
    const rows = await Promise.all(
      ['job-a', 'job-b', 'job-c'].map((jobId) => h.manager.createJobWorktree({ repoPath: repo.path, jobId })),
    );
    const paths = new Set(rows.map((row) => row.path));
    expect(paths.size).toBe(3);
    for (const row of rows) expect(existsSync(row.path)).toBe(true);
  });

  it('creates review worktrees DETACHED — no branch, ever (ruling 18d)', async () => {
    const h = harness();
    const repo = h.make();
    repo.commitFile('.gru-command/worktree.toml', '[[setup]]\ncommand = "echo bootstrap-output > .boot-marker"');
    ledgerJob(h, 'job-reviewable', repo);
    const jobRow = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-reviewable' });
    expect(existsSync(join(jobRow.path, '.boot-marker'))).toBe(true);
    h.ledger.addRound({ jobId: 'job-reviewable', targetRef: jobRow.branch });
    const review = await h.manager.createReviewWorktree({
      repoPath: repo.path,
      roundId: 'job-reviewable-r1',
      ref: jobRow.branch!,
    });
    expect(review.kind).toBe('review');
    expect(review.branch).toBeNull();
    const ref = repo.git(['rev-parse', '--abbrev-ref', 'HEAD'], review.path);
    expect(ref).toBe('HEAD'); // detached
    const branches = repo.git(['branch', '--list', 'gru/*']);
    expect(branches).not.toContain('r1');
    expect(existsSync(join(review.path, '.boot-marker'))).toBe(false);
    expect(repo.git(['status', '--porcelain=v1', '--untracked-files=all', '--ignored'], review.path)).toBe('');
  });

  it('refuses a reused branch or path for a second job lane', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-dup', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-dup' });
    await expect(
      h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-dup' }),
    ).rejects.toThrowError(/already exists/);
  });
});

const GIT_IDENTITY = ['-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid'];

/** A fixture with a real bare origin whose HEAD points at the pushed
 * default branch — the cached shape a host clone actually has. */
function originBacked(h: Harness, name: string, branch = 'main'): { repo: FixtureRepo; origin: string } {
  const repo = h.make(name);
  const origin = attachBareOrigin(repo);
  repo.git(['push', '--quiet', 'origin', `refs/heads/${branch}`]);
  execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`], { stdio: 'ignore' });
  repo.git(['remote', 'set-head', 'origin', branch]);
  return { repo, origin };
}

/** Advance `branch` on the bare origin from an isolated clone, leaving the
 * host clone's local checkout AND its origin/<branch> ref behind — the
 * exact "lane branched from a stale base" incident shape. Returns the live
 * origin tip. */
function advanceOrigin(origin: string, branch: string, rel: string, content: string): string {
  const clone = mkdtempSync(join(tmpdir(), 'gru-wt-origin-clone-'));
  try {
    execFileSync('git', ['clone', '--quiet', '--branch', branch, origin, clone], { stdio: 'ignore' });
    writeFileSync(join(clone, rel), content, 'utf-8');
    execFileSync('git', ['-C', clone, 'add', rel], { stdio: 'ignore' });
    execFileSync('git', ['-C', clone, ...GIT_IDENTITY, 'commit', '-m', 'advance origin head'], { stdio: 'ignore' });
    execFileSync('git', ['-C', clone, 'push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], { stdio: 'ignore' });
    return execFileSync('git', ['-C', clone, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
  } finally {
    rmSync(clone, { recursive: true, force: true });
  }
}

describe('base resolution (owner incident 2026-09-23): the lane branches from FETCHED origin, never the host clone', () => {
  it('freshHead fetches origin, then the created lane branches from the fetched sha', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-origin-fresh');
    ledgerJob(h, 'job-fetched', repo);
    const staleLocal = repo.head();
    const tip = advanceOrigin(origin, 'main', 'src/advanced.ts', 'export const advanced = 1;\n');
    expect(tip).not.toBe(staleLocal); // the host clone really is behind

    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-fetched' });
    expect(row.sha).toBe(tip);
    expect(row.baseSource).toBe('origin');
    // The ACTUAL branched-from commit is the fetched sha (on disk too).
    expect(repo.git(['rev-parse', 'HEAD'], row.path)).toBe(tip);
    // The fetch updated the tracking ref (the refs are FETCHED, not stale).
    expect(repo.git(['rev-parse', 'refs/remotes/origin/main'])).toBe(tip);
    expect(h.baseFallbacks).toEqual([]);
  });

  it('resolves the repo default branch (remote HEAD) — never a hardcoded main', async () => {
    const h = harness();
    const repo = h.make('fixture-origin-trunk');
    repo.git(['branch', '-m', 'main', 'trunk']);
    const origin = attachBareOrigin(repo);
    repo.git(['push', '--quiet', 'origin', 'refs/heads/trunk']);
    execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk'], { stdio: 'ignore' });
    repo.git(['remote', 'set-head', 'origin', 'trunk']);
    ledgerJob(h, 'job-trunk', repo);
    const tip = advanceOrigin(origin, 'trunk', 'src/trunk.ts', 'export const trunk = 1;\n');
    expect(repo.git(['branch', '--list', 'main'])).toBe(''); // no main anywhere

    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-trunk' });
    expect(row.sha).toBe(tip);
    expect(row.baseSource).toBe('origin');
  });

  it('fetch failure falls back to local HEAD with the degrade VISIBLE (registry + event + FYI sink)', async () => {
    const h = harness();
    const repo = h.make('fixture-origin-down');
    repo.git(['remote', 'add', 'origin', join(repo.path, '..', 'no-such-origin.git')]);
    ledgerJob(h, 'job-offline', repo);
    const local = repo.commitFile('src/local-work.ts', 'export const local = 1;\n');

    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-offline' });
    expect(row.sha).toBe(local);
    expect(row.baseSource).toBe('local-head-fallback');
    expect(repo.git(['rev-parse', 'HEAD'], row.path)).toBe(local);
    // Staleness becomes durable and visible — never silent.
    expect(h.ledger.getWorktree('job-offline')?.baseSource).toBe('local-head-fallback');
    const created = h.ledger.listEvents({ limit: 100 }).find((event) => event.kind === 'worktree.created');
    expect(created?.payload).toMatchObject({ baseSource: 'local-head-fallback', sha: local });
    expect(h.baseFallbacks).toHaveLength(1);
    expect(h.baseFallbacks[0]).toMatchObject({
      worktreeId: 'job-offline',
      jobId: 'job-offline',
      repoName: 'fixture-origin-down',
      sha: local,
    });
    expect(h.baseFallbacks[0]?.detail).toMatch(/no-such-origin|fetch/i);
  });

  it('records the branch a job lane was cut from only when its base came from a verified origin fetch (#644)', async () => {
    const recorded = (h: Harness, jobId: string): unknown => h.ledger.latestJobEvent(jobId, LANE_BASE_BRANCH_EVENT)?.payload ?? null;
    // Verified: the live default, here not `main`, fetched now.
    const h = harness();
    const trunk = h.make('fixture-base-record');
    trunk.git(['branch', '-m', 'main', 'trunk']);
    const origin = attachBareOrigin(trunk);
    trunk.git(['push', '--quiet', 'origin', 'refs/heads/trunk']);
    execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk'], { stdio: 'ignore' });
    trunk.git(['remote', 'set-head', 'origin', 'trunk']);
    ledgerJob(h, 'job-verified', trunk);
    const tip = advanceOrigin(origin, 'trunk', 'src/trunk.ts', 'export const trunk = 1;\n');
    const row = await h.manager.createJobWorktree({ repoPath: trunk.path, jobId: 'job-verified' });
    expect(row.baseSource).toBe('origin');
    expect(recorded(h, 'job-verified')).toEqual({ id: 'job-verified', base_branch: 'trunk', base_sha: tip });
    // It follows the creation record it belongs to.
    const kinds = h.ledger.listEvents({ limit: 100 }).filter((event) => event.jobId === 'job-verified').sort((a, b) => a.seq - b.seq).map((event) => event.kind);
    expect(kinds.indexOf('worktree.created')).toBeGreaterThan(-1);
    expect(kinds.indexOf(LANE_BASE_BRANCH_EVENT)).toBeGreaterThan(kinds.indexOf('worktree.created'));
    // A review lane is not cut from a base branch.
    h.ledger.addRound({ jobId: 'job-verified', targetRef: 'HEAD' });
    await h.manager.createReviewWorktree({ repoPath: trunk.path, roundId: 'job-verified-r1', ref: 'origin/trunk', jobId: 'job-verified' });
    expect(h.ledger.listJobEventsByKinds('job-verified', [LANE_BASE_BRANCH_EVENT], { limit: 10 })).toHaveLength(1);

    // Not verified: the origin default is only a cached guess (the remote is unreachable now).
    const offline = h.make('fixture-base-record-offline');
    attachBareOrigin(offline);
    offline.git(['push', '--quiet', 'origin', 'refs/heads/main']);
    offline.git(['remote', 'set-head', 'origin', 'main']);
    offline.git(['remote', 'set-url', 'origin', join(offline.path, '..', 'no-such-origin.git')]);
    ledgerJob(h, 'job-offline', offline);
    expect((await h.manager.createJobWorktree({ repoPath: offline.path, jobId: 'job-offline' })).baseSource).toBe('local-head-fallback');
    expect(recorded(h, 'job-offline')).toBeNull();

    // Not verified: no origin at all.
    const local = h.make('fixture-base-record-local');
    ledgerJob(h, 'job-local', local);
    expect((await h.manager.createJobWorktree({ repoPath: local.path, jobId: 'job-local' })).baseSource).toBe('local-head-fallback');
    expect(recorded(h, 'job-local')).toBeNull();
  });

  it('review lanes never check out a stale origin tip: the tracking ref is fetched first', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-review-origin');
    ledgerJob(h, 'job-review-origin', repo);
    h.ledger.addRound({ jobId: 'job-review-origin', targetRef: 'HEAD' });
    const stale = repo.git(['rev-parse', 'refs/remotes/origin/main']);
    const tip = advanceOrigin(origin, 'main', 'src/review.ts', 'export const review = 1;\n');
    expect(tip).not.toBe(stale);

    const review = await h.manager.createReviewWorktree({
      repoPath: repo.path,
      roundId: 'job-review-origin-r1',
      ref: 'origin/main',
    });
    expect(review.sha).toBe(tip);
    expect(review.baseSource).toBe('origin');
    expect(repo.git(['rev-parse', 'HEAD'], review.path)).toBe(tip);
  });

  it('a review ref that names origin REFUSES to degrade silently when the fetch fails', async () => {
    const h = harness();
    const repo = h.make('fixture-review-down');
    attachBareOrigin(repo);
    repo.git(['push', '--quiet', 'origin', 'refs/heads/main']);
    repo.git(['remote', 'set-url', 'origin', join(repo.path, '..', 'missing-origin.git')]);
    ledgerJob(h, 'job-review-down', repo);
    h.ledger.addRound({ jobId: 'job-review-down', targetRef: 'HEAD' });

    await expect(
      h.manager.createReviewWorktree({ repoPath: repo.path, roundId: 'job-review-down-r1', ref: 'origin/main' }),
    ).rejects.toThrowError(/origin\/main.*fetch|refusing to check out a possibly stale/);
    // No half-created lane: nothing registered, no review debris.
    expect(h.manager.getWorktree('job-review-down-r1')).toBeNull();
  });

  it('a review ref naming origin/HEAD resolves through the fetched default branch', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-review-head');
    ledgerJob(h, 'job-review-head', repo);
    h.ledger.addRound({ jobId: 'job-review-head', targetRef: 'HEAD' });
    const tip = advanceOrigin(origin, 'main', 'src/head-ref.ts', 'export const headRef = 1;\n');

    const review = await h.manager.createReviewWorktree({
      repoPath: repo.path,
      roundId: 'job-review-head-r1',
      ref: 'refs/remotes/origin/HEAD',
    });
    expect(review.sha).toBe(tip);
    expect(review.baseSource).toBe('origin');
    expect(repo.git(['rev-parse', 'HEAD'], review.path)).toBe(tip);
  });

  it('release re-resolves the FETCHED origin head — follow-on work starts from the fetched tip', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-release-fresh');
    ledgerJob(h, 'job-release-fresh', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-release-fresh' });
    const tip = advanceOrigin(origin, 'main', 'src/after-lane.ts', 'export const afterLane = 1;\n');

    const result = await h.manager.release({ worktreeId: 'job-release-fresh' });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') {
      expect(result.freshHead).toBe(tip);
    }
  });

  it('a remote default RENAME wins over the stale cached origin/HEAD (Perkins blocker)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-default-rename'); // origin HEAD=main, cached origin/HEAD -> main
    // The remote grows trunk FROM main, advances it, and renames its
    // default to trunk — while old main stays fetchable at its old tip.
    repo.git(['push', '--quiet', 'origin', 'refs/heads/main:refs/heads/trunk']);
    const staleMainTip = repo.git(['rev-parse', 'refs/remotes/origin/main']);
    const tip = advanceOrigin(origin, 'trunk', 'src/renamed-default.ts', 'export const renamedDefault = 1;\n');
    execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk'], { stdio: 'ignore' });
    // The host clone's cache still names the DEMOTED branch (stale).
    expect(repo.git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).toBe('origin/main');
    expect(tip).not.toBe(staleMainTip);
    ledgerJob(h, 'job-renamed-default', repo);

    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-renamed-default' });
    // The lane bases on the LIVE default (trunk), never the cached main.
    expect(row.sha).toBe(tip);
    expect(row.sha).not.toBe(staleMainTip);
    expect(row.baseSource).toBe('origin');
    expect(repo.git(['rev-parse', 'HEAD'], row.path)).toBe(tip);
    expect(repo.git(['rev-parse', 'refs/remotes/origin/trunk'])).toBe(tip);
    expect(h.baseFallbacks).toEqual([]);
  });

  it('a checked-out FEATURE branch is never taken for the default (no cached origin/HEAD, origin unreachable)', async () => {
    const h = harness();
    const repo = h.make('fixture-feature-checkout');
    repo.git(['checkout', '--quiet', '-b', 'gru/feature-x']);
    repo.git(['remote', 'add', 'origin', join(repo.path, '..', 'no-such-origin.git')]);
    ledgerJob(h, 'job-feature-offline', repo);
    const local = repo.head();

    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-feature-offline' });
    expect(row.sha).toBe(local);
    expect(row.baseSource).toBe('local-head-fallback');
    // The degrade is declared WITHOUT presenting the feature branch as a default.
    expect(h.baseFallbacks).toHaveLength(1);
    expect(h.baseFallbacks[0]?.defaultBranch).toBeNull();
    expect(h.baseFallbacks[0]?.detail).not.toContain('gru/feature-x');
  });

  it('a SUCCESSFUL probe without a HEAD symref is authoritative — the stale cached default is never fetched or labeled origin (Perkins R5)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-nosymref'); // bare HEAD=main, cached origin/HEAD -> main
    const local = repo.head();
    // The cached branch stays FETCHABLE on the remote but is not the default.
    const wrongTip = advanceOrigin(origin, 'main', 'src/wrong-default.ts', 'export const wrongDefault = 1;\n');
    expect(wrongTip).not.toBe(local);
    // The remote's HEAD names NO branch at all: the live probe succeeds
    // (exit 0) and carries no symref line.
    execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/never-created'], { stdio: 'ignore' });
    const probe = execFileSync('git', ['-C', repo.path, 'ls-remote', '--symref', 'origin', 'HEAD'], {
      encoding: 'utf-8',
    });
    expect(probe).not.toMatch(/^ref:/mu); // authoritative absence, proven at setup
    expect(repo.git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).toBe('origin/main'); // cache still names main
    ledgerJob(h, 'job-nosymref', repo);

    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-nosymref' });
    // The cached branch is NOT selected and NOT labeled origin: the lane
    // takes the DECLARED local-head fallback with null defaultBranch.
    expect(row.sha).toBe(local);
    expect(row.sha).not.toBe(wrongTip);
    expect(row.baseSource).toBe('local-head-fallback');
    expect(h.baseFallbacks).toHaveLength(1);
    expect(h.baseFallbacks[0]?.defaultBranch).toBeNull();
    expect(h.baseFallbacks[0]?.detail).toMatch(/names no branch|no branch symref/u);
    // main was never fetched for the base: the stale tracking ref stands.
    expect(repo.git(['rev-parse', 'refs/remotes/origin/main'])).not.toBe(wrongTip);
  });

  it('a FAILED live probe with a FETCHABLE cached default is declared fallback — never mislabeled origin (Perkins r6 B1)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-unverified-default'); // bare HEAD=main, cached origin/HEAD -> main
    const local = repo.head();
    // The remote renames its default to trunk; main stays FETCHABLE.
    repo.git(['push', '--quiet', 'origin', 'refs/heads/main:refs/heads/trunk']);
    execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk'], { stdio: 'ignore' });
    const wrongTip = advanceOrigin(origin, 'main', 'src/demoted.ts', 'export const demoted = 1;\n');
    expect(wrongTip).not.toBe(local);
    expect(repo.git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).toBe('origin/main'); // stale cache
    // Simulate the transient probe failure: every ls-remote fails, all
    // other git calls pass through to the real binary.
    const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
    const shimDir = mkdtempSync(join(tmpdir(), 'gru-wt-lsremote-shim-'));
    const shim = join(shimDir, 'git');
    writeFileSync(
      shim,
      '#!/bin/sh\n' +
        'if [ "$1" = \'ls-remote\' ]; then echo \'ls-remote unreachable (simulated)\' >&2; exit 1; fi\n' +
        'exec ' + JSON.stringify(realGit) + ' "$@"\n',
      'utf-8',
    );
    chmodSync(shim, 0o755);
    const priorPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${priorPath ?? ''}`;
    let row: Awaited<ReturnType<WorktreeManager['createJobWorktree']>>;
    try {
      ledgerJob(h, 'job-unverified', repo);
      row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-unverified' });
    } finally {
      process.env.PATH = priorPath;
      rmSync(shimDir, { recursive: true, force: true });
    }
    // A successful fetch of the demoted cached branch proves EXISTENCE,
    // not defaultness: the lane takes the DECLARED fallback, visibly.
    expect(row.sha).toBe(local);
    expect(row.sha).not.toBe(wrongTip);
    expect(row.baseSource).toBe('local-head-fallback');
    expect(h.baseFallbacks).toHaveLength(1);
    expect(h.baseFallbacks[0]?.defaultBranch).toBe('main');
    expect(h.baseFallbacks[0]?.detail).toMatch(/UNVERIFIED/u);
    expect(h.baseFallbacks[0]?.detail).toMatch(/proves the branch exists/u);
  });

  it('an UNTOUCHED lane based ahead of the host releases with its branch DELETED (Perkins r6 W1)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-release-ahead');
    const staleHost = repo.head();
    // Origin advances BEFORE lane creation: the lane bases on the fetched
    // tip, which the host checkout does not contain.
    const fetchedTip = advanceOrigin(origin, 'main', 'src/ahead.ts', 'export const ahead = 1;\n');
    expect(fetchedTip).not.toBe(staleHost);
    ledgerJob(h, 'job-release-ahead', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-release-ahead' });
    expect(row.sha).toBe(fetchedTip); // the lane really is ahead of the host

    const result = await h.manager.release({ worktreeId: 'job-release-ahead' });
    expect(result.status).toBe('swept');
    // The untouched branch is contained in its REGISTERED base — no
    // leftover debris blocking job-id reuse.
    expect(() => repo.git(['rev-parse', '--verify', '--quiet', 'refs/heads/gru/job-release-ahead'])).toThrow();
  });

  it('a credential-bearing fetch failure is REDACTED in the fallback FYI (Perkins r6 W3)', async () => {
    const h = harness();
    const repo = h.make('fixture-redact-fallback');
    repo.git(['remote', 'add', 'origin', 'https://user:hunter2@invalid.example/repo.git']);
    ledgerJob(h, 'job-redact', repo);
    const local = repo.head();

    const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
    const shimDir = mkdtempSync(join(tmpdir(), 'gru-wt-redacted-fetch-'));
    const shim = join(shimDir, 'git');
    writeFileSync(shim, '#!/bin/sh\n' +
      'if [ "$1" = "ls-remote" ] || [ "$1" = "fetch" ]; then\n' +
      '  echo "fatal: unable to access https://user:hunter2@invalid.example/repo.git: fixture transport refusal" >&2\n' +
      '  exit 128\nfi\n' +
      'exec ' + JSON.stringify(realGit) + ' "$@"\n', 'utf-8');
    chmodSync(shim, 0o755);
    const priorPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${priorPath ?? ''}`;
    try {
      const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-redact' });
      expect(row.baseSource).toBe('local-head-fallback');
      expect(row.sha).toBe(local);
      expect(h.baseFallbacks).toHaveLength(1);
      // Exercise the real stderr-redaction boundary, without external DNS/proxy timing.
      expect(h.baseFallbacks[0]?.detail).not.toContain('hunter2');
      expect(h.baseFallbacks[0]?.detail).toMatch(/redacted|invalid\.example/u);
    } finally {
      process.env.PATH = priorPath;
      rmSync(shimDir, { recursive: true, force: true });
    }
  });

  it('a review ref naming origin/HEAD REFUSES an UNVERIFIED cache-guessed default (the r6 B1 review arm, pinned)', async () => {
    const h = harness();
    const { repo } = originBacked(h, 'fixture-review-head-unverified'); // cached origin/HEAD -> main
    const realGit = execFileSync('which', ['git'], { encoding: 'utf-8' }).trim();
    const shimDir = mkdtempSync(join(tmpdir(), 'gru-wt-lsremote-shim2-'));
    const shim = join(shimDir, 'git');
    writeFileSync(
      shim,
      '#!/bin/sh\n' +
        'if [ "$1" = \'ls-remote\' ]; then echo \'ls-remote unreachable (simulated)\' >&2; exit 1; fi\n' +
        'exec ' + JSON.stringify(realGit) + ' "$@"\n',
      'utf-8',
    );
    chmodSync(shim, 0o755);
    const priorPath = process.env.PATH;
    process.env.PATH = `${shimDir}:${priorPath ?? ''}`;
    try {
      ledgerJob(h, 'job-review-head-unverified', repo);
      h.ledger.addRound({ jobId: 'job-review-head-unverified', targetRef: 'HEAD' });
      await expect(
        h.manager.createReviewWorktree({
          repoPath: repo.path,
          roundId: 'job-review-head-unverified-r1',
          ref: 'origin/HEAD',
        }),
      ).rejects.toThrowError(/origin\/HEAD.*could not be verified live|possibly non-default/u);
      expect(h.manager.getWorktree('job-review-head-unverified-r1')).toBeNull();
    } finally {
      process.env.PATH = priorPath;
      rmSync(shimDir, { recursive: true, force: true });
    }
  });

  it('a review ref naming origin/HEAD REFUSES when the default is unresolvable (the refusal arm, pinned)', async () => {
    const h = harness();
    const repo = h.make('fixture-review-head-down');
    repo.git(['remote', 'add', 'origin', join(repo.path, '..', 'no-such-origin.git')]);
    ledgerJob(h, 'job-review-head-down', repo);
    h.ledger.addRound({ jobId: 'job-review-head-down', targetRef: 'HEAD' });

    await expect(
      h.manager.createReviewWorktree({ repoPath: repo.path, roundId: 'job-review-head-down-r1', ref: 'origin/HEAD' }),
    ).rejects.toThrowError(/origin\/HEAD.*unresolvable|refusing to check out/u);
    expect(h.manager.getWorktree('job-review-head-down-r1')).toBeNull();
  });

  it('a force-pushed remote orphans the lane base — the branch is RETAINED and the old tip stays reachable (Perkins R7)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-forcepush');
    advanceOrigin(origin, 'main', 'src/ahead.ts', 'export const ahead = 1;\n');
    ledgerJob(h, 'job-forcepush', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-forcepush' });
    const laneTip = row.sha; // the fetched origin tip the lane branched from
    // The remote FORCE-PUSHES main to rewritten history after creation:
    // the lane's base tip no longer survives anywhere on the remote.
    const clone = mkdtempSync(join(tmpdir(), 'gru-wt-forcepush-clone-'));
    try {
      execFileSync('git', ['clone', '--quiet', '--branch', 'main', origin, clone], { stdio: 'ignore' });
      execFileSync(
        'git',
        ['-C', clone, ...GIT_IDENTITY, 'commit', '--allow-empty', '--amend', '-m', 'force-pushed history'],
        { stdio: 'ignore' },
      );
      execFileSync('git', ['-C', clone, 'push', '--quiet', '--force', 'origin', 'HEAD:refs/heads/main'], {
        stdio: 'ignore',
      });
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
    // Proven at setup: the rewritten remote main does NOT contain the tip.
    const rewrittenTip = execFileSync('git', ['-C', origin, 'rev-parse', 'refs/heads/main'], {
      encoding: 'utf-8',
    }).trim();
    expect(rewrittenTip).not.toBe(laneTip);

    const result = await h.manager.release({ worktreeId: 'job-forcepush' });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') {
      // Containment could not be proven in a CURRENT ref: the branch is
      // RETAINED and the release reports why — the lane's only copy of
      // the orphaned tip survives (the release fetch already overwrote
      // the tracking ref, so the branch is all that is left).
      expect(result.branch).toBe('retained');
    }
    expect(repo.git(['rev-parse', 'refs/heads/gru/job-forcepush'])).toBe(laneTip);
    const retainedEvent = h.ledger
      .listEvents({ limit: 100 })
      .find((event) => event.kind === 'worktree.branch-retained');
    expect(retainedEvent?.payload).toMatchObject({ branch: 'gru/job-forcepush' });
    expect(String((retainedEvent?.payload as Record<string, unknown>)?.reason ?? '')).toMatch(
      /current ref|force-pushed/u,
    );
  });

  /** The R8 loss shapes: a STALE remote-tracking ref (the tip's last
   * apparent witness) must never justify deleting the lane branch — only
   * a durable LOCAL ref or the remote default FRESHLY fetched for this
   * decision may witness. Each case leaves the old tip reachable. */
  const forcePushOrigin = (origin: string): string => {
    const clone = mkdtempSync(join(tmpdir(), 'gru-wt-r8-clone-'));
    try {
      execFileSync('git', ['clone', '--quiet', '--branch', 'main', origin, clone], { stdio: 'ignore' });
      execFileSync(
        'git',
        ['-C', clone, ...GIT_IDENTITY, 'commit', '--allow-empty', '--amend', '-m', 'force-pushed history'],
        { stdio: 'ignore' },
      );
      execFileSync('git', ['-C', clone, 'push', '--quiet', '--force', 'origin', 'HEAD:refs/heads/main'], {
        stdio: 'ignore',
      });
      return execFileSync('git', ['-C', clone, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  };

  it('an OFFLINE force-push release retains — the stale tracking ref witnesses nothing (Perkins R8)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-r8-offline');
    advanceOrigin(origin, 'main', 'src/ahead.ts', 'export const ahead = 1;\n');
    ledgerJob(h, 'job-r8-offline', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-r8-offline' });
    const laneTip = row.sha;
    forcePushOrigin(origin);
    // Origin becomes unreachable: the release fetch FALLS BACK, and the
    // stale refs/remotes/origin/main (still naming the tip) is the false
    // witness the old code deleted on.
    repo.git(['remote', 'set-url', 'origin', join(repo.path, '..', 'missing-origin.git')]);

    const result = await h.manager.release({ worktreeId: 'job-r8-offline' });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') expect(result.branch).toBe('retained');
    expect(repo.git(['rev-parse', 'refs/heads/gru/job-r8-offline'])).toBe(laneTip);
  });

  it('a DELETED remote default on release retains — the stale tracking ref witnesses nothing (Perkins R8)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-r8-default-gone');
    advanceOrigin(origin, 'main', 'src/ahead.ts', 'export const ahead = 1;\n');
    ledgerJob(h, 'job-r8-defaultgone', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-r8-defaultgone' });
    const laneTip = row.sha;
    // The remote deletes its default entirely; the local tracking ref
    // lingers, stale — and the live probe authoritatively finds no HEAD.
    execFileSync('git', ['-C', origin, 'update-ref', '-d', 'refs/heads/main'], { stdio: 'ignore' });

    const result = await h.manager.release({ worktreeId: 'job-r8-defaultgone' });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') expect(result.branch).toBe('retained');
    expect(repo.git(['rev-parse', 'refs/heads/gru/job-r8-defaultgone'])).toBe(laneTip);
  });

  it('a force-push through the SWEPT-ROW retry retains — fresh remote state is resolved before disposal (Perkins R8)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-r8-swept');
    advanceOrigin(origin, 'main', 'src/ahead.ts', 'export const ahead = 1;\n');
    ledgerJob(h, 'job-r8-swept', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-r8-swept' });
    const laneTip = row.sha;
    forcePushOrigin(origin);
    // The crash window: row flipped swept, tree gone, disposal skipped.
    repo.git(['worktree', 'remove', '--force', row.path]);
    h.ledger.setWorktreeStatus('job-r8-swept', 'swept');

    const healed = await h.manager.release({ worktreeId: 'job-r8-swept' });
    expect(healed.status).toBe('swept');
    if (healed.status === 'swept') expect(healed.branch).toBe('retained');
    expect(repo.git(['rev-parse', 'refs/heads/gru/job-r8-swept'])).toBe(laneTip);
  });

  it('a force-push through MISSING-TREE reconciliation retains — fresh remote state is resolved before disposal (Perkins R8)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-r8-reconcile');
    advanceOrigin(origin, 'main', 'src/ahead.ts', 'export const ahead = 1;\n');
    ledgerJob(h, 'job-r8-reconcile', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-r8-reconcile' });
    const laneTip = row.sha;
    forcePushOrigin(origin);
    // Crash window: tree gone, row never flipped.
    repo.git(['worktree', 'remove', '--force', row.path]);

    const reconciled = await h.manager.release({ worktreeId: 'job-r8-reconcile' });
    expect(reconciled.status).toBe('swept');
    if (reconciled.status === 'swept') expect(reconciled.branch).toBe('retained');
    expect(repo.git(['rev-parse', 'refs/heads/gru/job-r8-reconcile'])).toBe(laneTip);
  });

  it('a RENAMED default never lets the stale old default witness release (Perkins R8)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-r8-renamed');
    advanceOrigin(origin, 'main', 'src/ahead.ts', 'export const ahead = 1;\n');
    ledgerJob(h, 'job-r8-renamed', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-r8-renamed' });
    const rewrittenTip = forcePushOrigin(origin);
    execFileSync('git', ['-C', origin, 'update-ref', 'refs/heads/trunk', rewrittenTip]);
    execFileSync('git', ['-C', origin, 'symbolic-ref', 'HEAD', 'refs/heads/trunk']);
    // Release fetches trunk only; the stale origin/main still names the
    // lane's tip, but must not be mistaken for a freshly verified ref.
    expect(repo.git(['rev-parse', 'refs/remotes/origin/main'])).toBe(row.sha);

    const result = await h.manager.release({ worktreeId: row.id });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') expect(result.branch).toBe('retained');
    expect(repo.git(['rev-parse', `refs/heads/${row.branch}`])).toBe(row.sha);
    expect(repo.git(['rev-parse', 'refs/remotes/origin/trunk'])).toBe(rewrittenTip);
    expect(repo.git(['rev-parse', 'refs/remotes/origin/main'])).toBe(row.sha);
  });

  it('a STALE lane upstream cannot bypass containment via git branch -d (Perkins R8)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-r8-upstream');
    advanceOrigin(origin, 'main', 'src/ahead.ts', 'export const ahead = 1;\n');
    ledgerJob(h, 'job-r8-upstream', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-r8-upstream' });
    repo.git(['push', '--quiet', '--set-upstream', 'origin', `${row.branch}:${row.branch}`]);
    forcePushOrigin(origin);
    execFileSync('git', ['-C', origin, 'update-ref', '-d', `refs/heads/${row.branch}`]);
    // A normal worker push configured an upstream; its tracking ref
    // lingers after the remote deletes the lane. branch -d trusts that
    // stale upstream even though HEAD does not contain the tip.
    expect(repo.git(['rev-parse', `refs/remotes/origin/${row.branch}`])).toBe(row.sha);

    const result = await h.manager.release({ worktreeId: row.id });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') expect(result.branch).toBe('retained');
    expect(repo.git(['rev-parse', `refs/heads/${row.branch}`])).toBe(row.sha);
  });

  it('an explicit STALE remote base cannot bypass containment during an offline release (Perkins R8)', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-r8-explicit-base');
    advanceOrigin(origin, 'main', 'src/ahead.ts', 'export const ahead = 1;\n');
    ledgerJob(h, 'job-r8-explicit-base', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-r8-explicit-base' });
    forcePushOrigin(origin);
    repo.git(['remote', 'set-url', 'origin', join(repo.path, '..', 'missing-origin.git')]);

    const result = await h.manager.release({ worktreeId: row.id, baseBranch: 'origin/main' });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') expect(result.branch).toBe('retained');
    expect(repo.git(['rev-parse', `refs/heads/${row.branch}`])).toBe(row.sha);
  });

  it('an UNREACHABLE origin still consults the cached origin/HEAD as its declared offline guess (retained)', async () => {
    const h = harness();
    const { repo } = originBacked(h, 'fixture-offline-cache'); // cached origin/HEAD -> main
    const local = repo.head();
    repo.git(['remote', 'set-url', 'origin', join(repo.path, '..', 'missing-origin.git')]);
    ledgerJob(h, 'job-offline-cache', repo);

    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-offline-cache' });
    expect(row.sha).toBe(local);
    expect(row.baseSource).toBe('local-head-fallback');
    // The cache WAS consulted offline: the FYI names the cached branch as
    // the fetch guess that failed — the declared, never-silent degrade.
    expect(h.baseFallbacks).toHaveLength(1);
    expect(h.baseFallbacks[0]?.defaultBranch).toBe('main');
    expect(h.baseFallbacks[0]?.detail).toMatch(/missing-origin|fetch/iu);
  });

  it('a LOCAL BRANCH named origin/topic cannot shadow the remote — the fetched tip is frozen (Perkins R5)', async () => {
    const h = harness();
    const { repo } = originBacked(h, 'fixture-branch-shadow');
    const remoteTip = repo.head();
    repo.git(['push', '--quiet', 'origin', 'refs/heads/main:refs/heads/topic']);
    const shadow = repo.commitFile('src/shadow-branch.ts', 'export const shadowBranch = 1;\n');
    expect(shadow).not.toBe(remoteTip);
    // No local tracking ref: the shadow wins DWIM cleanly — the exact
    // exploitable shape (a tracking ref would make the lookup ambiguous).
    repo.git(['update-ref', '-d', 'refs/remotes/origin/topic']);
    repo.git(['branch', 'origin/topic', shadow]);
    expect(repo.git(['rev-parse', '--symbolic-full-name', '--verify', 'origin/topic'])).toBe(
      'refs/heads/origin/topic',
    );
    ledgerJob(h, 'job-branch-shadow', repo);
    h.ledger.addRound({ jobId: 'job-branch-shadow', targetRef: 'HEAD' });

    const review = await h.manager.createReviewWorktree({
      repoPath: repo.path,
      roundId: 'job-branch-shadow-r1',
      ref: 'origin/topic',
    });
    // The FETCHED remote tip freezes — never the shadowing local bytes.
    expect(review.sha).toBe(remoteTip);
    expect(review.sha).not.toBe(shadow);
    expect(review.baseSource).toBe('origin');
    expect(repo.git(['rev-parse', 'HEAD'], review.path)).toBe(remoteTip);
    expect(repo.git(['rev-parse', 'refs/remotes/origin/topic'])).toBe(remoteTip);
  });

  it('a TAG named origin/topic cannot shadow the remote — the fetched tip is frozen (Perkins R5)', async () => {
    const h = harness();
    const { repo } = originBacked(h, 'fixture-tag-shadow');
    const remoteTip = repo.head();
    repo.git(['push', '--quiet', 'origin', 'refs/heads/main:refs/heads/topic']);
    const shadow = repo.commitFile('src/shadow-tag.ts', 'export const shadowTag = 1;\n');
    expect(shadow).not.toBe(remoteTip);
    // Tags beat branches in DWIM order and no tracking ref competes:
    // the shadow wins cleanly.
    repo.git(['update-ref', '-d', 'refs/remotes/origin/topic']);
    repo.git(['tag', 'origin/topic', shadow]);
    expect(repo.git(['rev-parse', '--symbolic-full-name', '--verify', 'origin/topic'])).toBe(
      'refs/tags/origin/topic',
    );
    ledgerJob(h, 'job-tag-shadow', repo);
    h.ledger.addRound({ jobId: 'job-tag-shadow', targetRef: 'HEAD' });

    const review = await h.manager.createReviewWorktree({
      repoPath: repo.path,
      roundId: 'job-tag-shadow-r1',
      ref: 'origin/topic',
    });
    expect(review.sha).toBe(remoteTip);
    expect(review.sha).not.toBe(shadow);
    expect(review.baseSource).toBe('origin');
    expect(repo.git(['rev-parse', 'HEAD'], review.path)).toBe(remoteTip);
  });
});

describe('worktree manager: sweep (ruling 18c)', () => {
  it('PAUSES on live processes, escalates, and never kills silently', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-live', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-live' });
    h.enumerator.mockReturnValue([
      { pid: 424242, command: `node ${row.path}/server.js`, evidence: 'argv' },
      { pid: 424243, command: `vim ${row.path}/notes.txt`, evidence: 'argv' },
    ]);
    const kill = vi.spyOn(process, 'kill');
    try {
      const result = await h.manager.release({ worktreeId: 'job-live' });
      expect(result.status).toBe('paused');
      if (result.status === 'paused') {
        expect(result.processes).toHaveLength(2);
      }
      // The tree survives; the registry says paused; the ask went out.
      expect(existsSync(row.path)).toBe(true);
      expect(h.ledger.getWorktree('job-live')?.status).toBe('paused');
      expect(h.escalations).toHaveLength(1);
      expect(h.escalations[0]?.detail).toBe('424242,424243');
      // NO kill was issued — pause-and-ask, never a silent kill.
      expect(kill).not.toHaveBeenCalled();
    } finally {
      kill.mockRestore();
    }
  });

  it('a paused sweep whose processes exit on their own moves their rows to exited, audited, and a plain release sweeps (#464)', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-transient', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-transient' });
    // The live case's shape: a probe runner and its git by argv, then git's
    // ssh child by cwd (pids beyond pid_max: provably dead once "exited").
    const [probe, git, ssh] = [2147483641, 2147483642, 2147483643];
    // A process that left the tree but still runs elsewhere (alive).
    const wanderer = process.ppid;
    let rooted = [probe, git, ssh, wanderer];
    h.enumerator.mockImplementation(() => [
      { pid: probe, command: `node -e probe ${row.path}`, evidence: 'argv' as const },
      { pid: git, command: `git -C ${row.path} ls-remote --exit-code origin`, evidence: 'argv' as const },
      { pid: ssh, command: 'ssh git@github.com git-upload-pack', evidence: 'cwd' as const },
      { pid: wanderer, command: 'vitest', evidence: 'cwd' as const },
    ].filter((proc) => rooted.includes(proc.pid)));
    const states = () => Object.fromEntries(h.ledger.listWorktreeProcesses(row.id).map((proc) => [proc.pid, proc.state]));
    const exits = () => h.ledger.listEvents({ limit: 500 }).filter((event) => event.kind === 'worktree.processes-exited').map((event) => event.payload);
    const kill = vi.spyOn(process, 'kill');
    const signalled = () => kill.mock.calls.filter(([, signal]) => signal !== undefined && signal !== 0);
    try {
      expect((await h.manager.release({ worktreeId: row.id })).status).toBe('paused');
      expect(states()).toEqual({ [probe]: 'live', [git]: 'live', [ssh]: 'live', [wanderer]: 'live' });
      // The probe exits: the re-release still pauses on the rest; the gone
      // row leaves live. The wanderer leaves the tree but lives: it stays.
      rooted = [git, ssh];
      expect((await h.manager.release({ worktreeId: row.id })).status).toBe('paused');
      expect(states()).toEqual({ [probe]: 'exited', [git]: 'live', [ssh]: 'live', [wanderer]: 'live' });
      // All exit: a plain release sweeps, nothing was ever signalled, and
      // the sweep moves what is still recorded live.
      rooted = [];
      expect((await h.manager.release({ worktreeId: row.id })).status).toBe('swept');
      expect(states()).toEqual({ [probe]: 'exited', [git]: 'exited', [ssh]: 'exited', [wanderer]: 'exited' });
      expect(exits()).toEqual([ // newest first
        { id: row.id, pids: [wanderer], reason: 'worktree-swept' },
        { id: row.id, pids: [git, ssh], reason: 'not-enumerated' },
        { id: row.id, pids: [probe], reason: 'not-enumerated' },
      ]);
      expect(signalled()).toEqual([]);
    } finally {
      kill.mockRestore();
    }
    // The directive producer fence the live case hit counts none of them.
    h.ledger.beginDirectiveIntent({ jobId: 'job-transient', directive: 'rebuild', holder: 'silas-ops', requestId: 'req-transient' });
    expect(h.ledger.directiveProgressBlockers('req-transient', row.id).join('; ')).not.toContain('live lane process');
  });

  it('only a pause\'s fresh rooted enumeration returns an exited row to live, audited as revived (#464)', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-revived', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-revived' });
    const pid = 2147483644;
    const other = { pid: process.ppid, command: `node ${row.path}/b.js`, evidence: 'argv' as const };
    const listings = [
      [{ pid, command: `node ${row.path}/a.js`, evidence: 'argv' as const }, other],
      [other], // the first process exited; another still pauses the sweep
      [{ pid, command: `node ${row.path}/c.js`, evidence: 'argv' as const }, other], // a new process under that pid
    ];
    let pass = 0;
    h.enumerator.mockImplementation(() => listings[Math.min(pass, listings.length - 1)]!);
    const state = () => h.ledger.listWorktreeProcesses(row.id).find((proc) => proc.pid === pid);
    expect((await h.manager.release({ worktreeId: row.id })).status).toBe('paused');
    pass = 1;
    expect((await h.manager.release({ worktreeId: row.id })).status).toBe('paused');
    expect(state()?.state).toBe('exited');
    // A process rooted in the tree again under that pid is a lane process:
    // the pause records it live, and the event names the revival.
    pass = 2;
    expect((await h.manager.release({ worktreeId: row.id })).status).toBe('paused');
    expect(state()).toMatchObject({ state: 'live', command: `node ${row.path}/c.js` });
    expect(h.ledger.listEvents({ limit: 500 }).find((event) => event.kind === 'worktree.processes')?.payload)
      .toMatchObject({ state: 'live', revived: [pid] });
  });

  it('a tree that reaches swept leaves no process recorded live but the registry rows its reconcile owns (#464)', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-swept-rows', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-swept-rows' });
    h.ledger.recordWorktreeProcesses({ worktreeId: row.id, processes: [
      { pid: 7001, command: 'watcher', evidence: 'argv' }, { pid: 7002, command: 'server', evidence: 'cwd' },
      { pid: 7003, command: 'npm test', evidence: 'registry' },
    ], state: 'live' });
    h.ledger.recordWorktreeProcesses({ worktreeId: row.id, processes: [{ pid: 7002, command: 'server', evidence: 'cwd' }], state: 'killed' });
    expect(() => h.ledger.recordWorktreeProcessesExited({ worktreeId: row.id, reason: 'worktree-swept', pids: 'all-live' }))
      .toThrow(/not swept: its processes are not proven gone/u);
    h.ledger.setWorktreeStatus(row.id, 'swept', 'fixture sweep');
    expect(h.ledger.listWorktreeProcesses(row.id).map((proc) => [proc.pid, proc.state])).toEqual([[7001, 'exited'], [7002, 'killed'], [7003, 'live']]);
    expect(h.ledger.listEvents({ limit: 500 }).filter((event) => event.kind === 'worktree.processes-exited').map((event) => event.payload))
      .toEqual([{ id: row.id, pids: [7001], reason: 'worktree-swept' }]);
  });

  it('confirmKill kills EXACTLY the enumerated pids after re-check, then completes the sweep', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-confirm', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-confirm' });
    writeFileSync(join(row.path, 'deliverable.txt'), 'untracked gold');
    let live = true;
    h.enumerator.mockImplementation((treePath: string) =>
      live ? [{ pid: 999999, command: `watcher ${treePath}`, evidence: 'argv' as const }] : [],
    );
    const kill = vi.spyOn(process, 'kill').mockImplementation(((target: number) => {
      if (target === 999999) {
        live = false;
        return true;
      }
      return true;
    }) as typeof process.kill);
    try {
      const paused = await h.manager.release({ worktreeId: 'job-confirm' });
      expect(paused.status).toBe('paused');
      const swept = await h.manager.release({ worktreeId: 'job-confirm', confirmKill: true });
      expect(swept.status).toBe('swept');
      // The kill decision is on the record.
      const events = h.ledger.listEvents({ limit: 100 });
      expect(events.some((event) => event.kind === 'worktree.kill-confirmed')).toBe(true);
      expect(events.some((event) => event.kind === 'worktree.preserved')).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });

  it('preserves untracked deliverables FIRST, then removes the tree', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-deliver', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-deliver' });
    writeFileSync(join(row.path, 'notes-untracked.md'), 'deliverable');
    const result = await h.manager.release({ worktreeId: 'job-deliver' });
    expect(result.status).toBe('swept');
    expect(result.preserved?.count).toBe(1);
    expect(readFileSync(join(result.preserved!.destination, 'notes-untracked.md'), 'utf-8')).toBe(
      'deliverable',
    );
    expect(existsSync(row.path)).toBe(false);
    expect(repo.git(['worktree', 'list'])).not.toContain('job-deliver');
  });

  it('deletes a merged branch (containment-verified) but RETAINS an unmerged one', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-merged', repo);
    ledgerJob(h, 'job-unmerged', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-merged' });
    const unmerged = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-unmerged' });

    // merged: advance main to include the job branch's tip? The branch has
    // no extra commits — soft-deleting an untouched branch proves containment.
    const r1 = await h.manager.release({ worktreeId: 'job-merged' });
    expect(r1.status).toBe('swept');
    if (r1.status === 'swept') expect(r1.branch).toBe('deleted');
    expect(repo.git(['branch', '--list', 'gru/job-merged'])).toBe('');

    // unmerged: a commit on the job branch that main will never see.
    writeFileSync(join(unmerged.path, 'orphan.txt'), 'work main never receives');
    repo.git(['add', 'orphan.txt'], unmerged.path);
    repo.git(
      ['-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid', 'commit', '-m', 'orphan work'],
      unmerged.path,
    );
    const r2 = await h.manager.release({ worktreeId: 'job-unmerged' });
    expect(r2.status).toBe('swept');
    if (r2.status === 'swept') expect(r2.branch).toBe('retained');
    // The branch SURVIVES containment verification — nothing force-deleted.
    expect(repo.git(['branch', '--list', 'gru/job-unmerged'])).toContain('gru/job-unmerged');
  });

  it('re-resolves the fresh head at release (follow-on work starts from now)', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-fresh', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-fresh' });
    const advanced = repo.commitFile('src/advance.ts', 'export const v = 3;\n');
    const result = await h.manager.release({ worktreeId: 'job-fresh' });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') {
      expect(result.freshHead).toBe(advanced);
    }
  });

  it('refuses to sweep anything not in the registry (registry paths only, ruling 18b)', async () => {
    const h = harness();
    await expect(h.manager.release({ worktreeId: 'never-registered' })).rejects.toThrowError(
      /registry paths only/,
    );
  });
});

function ledgerJob(h: Harness, jobId: string, repo: FixtureRepo): void {
  h.ledger.addJob({ id: jobId, repo: repo.path.split('/').pop() ?? 'fixture', title: `job ${jobId}` });
}


describe('default process enumeration (the pause-and-ask mechanism, ruling 18c)', () => {
  it('finds a live process whose command line references the registered tree, and only that tree', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-ps', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-ps' });
    // A long-lived process with the worktree path in its argv — exactly
    // what a dev server or watcher spawned inside the tree looks like.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', row.path], {
      stdio: 'ignore',
    });
    try {
      let found: readonly TreeProcess[] = [];
      await vi.waitFor(
        () => {
          found = psEnumerator(row.path);
          expect(found.length).toBeGreaterThan(0);
        },
        { timeout: 5_000 },
      );
      expect(found.some((process) => process.pid === child.pid)).toBe(true);
      // Registry paths only: a tree path nobody references stays clear.
      expect(psEnumerator(join(row.path, '..', 'no-such-tree'))).toHaveLength(0);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('Perkins r1 B1: quoted deliverables are never destroyed', () => {
  it('preserves untracked files with spaces, quotes, and non-ASCII names exactly (--porcelain -z)', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-quoted', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-quoted' });
    // Names that C-quoting would mangle: spaces, an embedded quote, non-ASCII.
    const deliverables: readonly [string, string][] = [
      ['notes with spaces.md', 'space-deliverable'],
      ["quote's file.txt", 'quote-deliverable'],
      ['über-deliverable-✓.txt', 'unicode-deliverable'],
    ];
    for (const [name, content] of deliverables) {
      writeFileSync(join(row.path, name), content);
    }
    const result = await h.manager.release({ worktreeId: 'job-quoted' });
    expect(result.status).toBe('swept');
    expect(result.preserved?.count).toBe(deliverables.length);
    // Every name preserved VERBATIM — no C-quotes survived into the paths.
    for (const [name, content] of deliverables) {
      expect(readFileSync(join(result.preserved!.destination, name), 'utf-8')).toBe(content);
    }
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'aborts the sweep (tree intact) when a deliverable cannot be preserved — never sacrifices it — and withdraws the partial copy (#427)',
    async () => {
      const h = harness();
      const repo = h.make();
      ledgerJob(h, 'job-unpreservable', repo);
      const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-unpreservable' });
      // #427: the snapshot holds tracked work only, so the copy is what
      // meets the unreadable deliverable. One readable file is copied first:
      // the refusal withdraws that partial copy too.
      writeFileSync(join(row.path, 'a-first.txt'), 'copied before the failure');
      const guarded = join(row.path, 'guarded.txt');
      writeFileSync(guarded, 'must not be lost');
      chmodSync(guarded, 0o000); // copy will fail: present, but unreadable
      try {
        await expect(h.manager.release({ worktreeId: 'job-unpreservable' })).rejects.toThrowError(
          /sweep aborted: deliverable "guarded\.txt" could not be preserved .*the tree is retained/,
        );
        // ABORT means the tree is retained and the deliverable still exists.
        expect(existsSync(guarded)).toBe(true);
        expect(existsSync(join(row.path, 'a-first.txt'))).toBe(true);
        expect(h.ledger.getWorktree('job-unpreservable')?.status).toBe('active');
        // The partial copy is withdrawn: no new folder under the preserve root, no record.
        expect(readdirSync(h.preserveRoot)).toEqual([]);
        expect(h.ledger.listEvents({ limit: 200 }).filter((event) => event.kind === 'worktree.preserved')).toEqual([]);
      } finally {
        chmodSync(guarded, 0o644);
      }
    },
  );
});

describe('Perkins r1 B2: argv matching is path-boundary, sibling lanes are untouchable', () => {
  it('commandReferencesTree matches whole paths only', () => {
    const tree = '/root/repo/job-a';
    expect(commandReferencesTree(`node ${tree}/server.js`, tree)).toBe(true); // inside the tree
    expect(commandReferencesTree(`vim ${tree}`, tree)).toBe(true); // exactly the tree
    expect(commandReferencesTree(`cd "${tree}" && npm run dev`, tree)).toBe(true); // quoted
    expect(commandReferencesTree(`node --cwd=${tree} x.js`, tree)).toBe(true); // flag value
    expect(commandReferencesTree(`vim /root/repo/job-a-2/notes`, tree)).toBe(false); // SIBLING LANE
    expect(commandReferencesTree(`node /root/repo/job-a.tar/x`, tree)).toBe(false); // different name
    expect(commandReferencesTree(`node /other/root/repo/job-a`, tree)).toBe(false); // longer path
    expect(commandReferencesTree('node elsewhere.js', tree)).toBe(false);
  });

  it('a live process rooted in the SIBLING lane is invisible to this lane (real ps)', async () => {
    const h = harness(true); // default enumerator
    const repo = h.make();
    ledgerJob(h, 'job-a', repo);
    ledgerJob(h, 'job-a-2', repo);
    const lane = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-a' });
    const sibling = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-a-2' });
    // The process's argv names ONLY the sibling tree.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', sibling.path], {
      stdio: 'ignore',
    });
    try {
      await vi.waitFor(
        () => {
          expect(psEnumerator(sibling.path).some((p) => p.pid === child.pid)).toBe(true);
        },
        { timeout: 5_000 },
      );
      // The sibling's process does NOT tie to this lane by substring.
      const found = psEnumerator(lane.path);
      expect(found.some((p) => p.pid === child.pid)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('Perkins r1 B3: cwd-rooted processes are caught even with clean argv', () => {
  it('finds a process whose working directory is the tree but whose argv names no path', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-cwd', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-cwd' });
    // argv is just `node -e <script>` — no path anywhere in it.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      cwd: row.path,
      stdio: 'ignore',
    });
    try {
      let found: readonly TreeProcess[] = [];
      await vi.waitFor(
        () => {
          found = psEnumerator(row.path).filter((p) => p.pid === child.pid);
          expect(found.length).toBe(1);
        },
        { timeout: 5_000 },
      );
      expect(found[0]?.evidence).toBe('cwd');
    } finally {
      child.kill('SIGKILL');
    }
  });
});

describe('Perkins r1 B4: the pause-and-ask join against the DEFAULT enumerator', () => {
  it('release() pauses on a real cwd-rooted process: tree intact, no kill, registry evidence', async () => {
    const h = harness(true); // production enumerator — no injection anywhere in this path
    const repo = h.make();
    ledgerJob(h, 'job-join', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-join' });
    writeFileSync(join(row.path, 'deliverable.txt'), 'present through the pause');

    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      cwd: row.path,
      stdio: 'ignore',
    });
    const kill = vi.spyOn(process, 'kill');
    try {
      await vi.waitFor(
        () => {
          expect(psEnumerator(row.path).some((p) => p.pid === child.pid)).toBe(true);
        },
        { timeout: 5_000 },
      );

      // The join: release with live processes → PAUSE, never remove, never kill.
      const paused = await h.manager.release({ worktreeId: 'job-join' });
      expect(paused.status).toBe('paused');
      expect(existsSync(join(row.path, 'deliverable.txt'))).toBe(true);
      expect(existsSync(row.path)).toBe(true);
      expect(kill).not.toHaveBeenCalled();
      expect(h.escalations).toHaveLength(1);
      expect(h.ledger.getWorktree('job-join')?.status).toBe('paused');
      // Ruling 18b arm: the ask is grounded in registry rows, by pid.
      const recorded = h.ledger.listWorktreeProcesses('job-join');
      expect(recorded.some((p) => p.pid === child.pid && p.state === 'live')).toBe(true);

      // The process leaving clears the pause — the sweep then completes.
      child.kill('SIGKILL');
      await vi.waitFor(
        () => {
          expect(psEnumerator(row.path)).toHaveLength(0);
        },
        { timeout: 5_000 },
      );
      const swept = await h.manager.release({ worktreeId: 'job-join' });
      expect(swept.status).toBe('swept');
      expect(swept.preserved?.count).toBe(1);
      expect(readFileSync(join(swept.preserved!.destination, 'deliverable.txt'), 'utf-8')).toBe(
        'present through the pause',
      );
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        /* already gone */
      }
      kill.mockRestore();
    }
  });
});

describe('Perkins r2 B1: failed bootstrap rollback un-wedges the job id', () => {
  it('a failed setup deletes the branch it created — the SAME job id retries cleanly', async () => {
    const h = harness();
    const repo = h.make('fixture-unwedge');
    repo.commitFile('.gru-command/worktree.toml', '[[setup]]\ncommand = "exit 5"');
    ledgerJob(h, 'job-wedge', repo);
    await expect(
      h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-wedge' }),
    ).rejects.toThrowError(/exited 5/);
    // No leftover branch wedging the id…
    expect(repo.git(['branch', '--list', 'gru/job-wedge'])).toBe('');
    // …so the retry (with the manifest fixed) succeeds on the SAME id.
    repo.commitFile('.gru-command/worktree.toml', '[[setup]]\ncommand = "true"');
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-wedge' });
    expect(row.branch).toBe('gru/job-wedge');
    expect(existsSync(row.path)).toBe(true);
  });
});

describe('Perkins r2 B2/B3: confirmed kills hit exactly the acknowledged set, for real', () => {
  it('kill-confirmed event names the paused pid; the real process dies; the sweep completes', async () => {
    const h = harness(true); // default enumerator, real signals
    const repo = h.make();
    ledgerJob(h, 'job-ack', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-ack' });
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      cwd: row.path,
      stdio: 'ignore',
    });
    try {
      await vi.waitFor(
        () => {
          expect(psEnumerator(row.path).some((p) => p.pid === child.pid)).toBe(true);
        },
        { timeout: 5_000 },
      );
      const paused = await h.manager.release({ worktreeId: 'job-ack' });
      expect(paused.status).toBe('paused');
      const confirmed = await h.manager.release({ worktreeId: 'job-ack', confirmKill: true });
      expect(confirmed.status).toBe('swept');
      // The acknowledged pid — recorded at the pause — is the killed one.
      const killEvent = h.ledger
        .listEvents({ limit: 200 })
        .find((event) => event.kind === 'worktree.kill-confirmed');
      expect(killEvent?.payload).toMatchObject({ pids: [child.pid] });
      expect(h.ledger.listWorktreeProcesses('job-ack').find((p) => p.pid === child.pid)?.state).toBe(
        'killed',
      );
      expect(child.kill(0)).toBe(false); // gone for real
      expect(existsSync(row.path)).toBe(false);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        /* reaped by the confirmed kill */
      }
    }
  });

  it('a SIGTERM-trapping process gets the grace escalation: TERM ignored → SIGKILL → swept', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-stubborn', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-stubborn' });
    // Traps SIGTERM: only SIGKILL ends it — the grace ladder must engage.
    const child = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 60000)'],
      { cwd: row.path, stdio: 'ignore' },
    );
    try {
      await vi.waitFor(
        () => {
          expect(psEnumerator(row.path).some((p) => p.pid === child.pid)).toBe(true);
        },
        { timeout: 5_000 },
      );
      await expect(h.manager.release({ worktreeId: 'job-stubborn' })).resolves.toMatchObject({
        status: 'paused',
      });
      const confirmed = await h.manager.release({
        worktreeId: 'job-stubborn',
        confirmKill: true,
      });
      expect(confirmed.status).toBe('swept');
      expect(child.kill(0)).toBe(false);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        /* reaped */
      }
    }
  });

  it('survivors of BOTH signals re-pause the sweep (branch leg, OS-failure shape)', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-unkillable', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-unkillable' });
    h.enumerator.mockReturnValue([{ pid: 777777, command: 'unkillable watcher', evidence: 'argv' }]);
    await h.manager.release({ worktreeId: 'job-unkillable' }); // pause, records 777777
    // Simulate an OS that refuses both signals (kill "succeeds" as a call
    // but the pid survives every signal — EPERM-flavored reality).
    const kill = vi.spyOn(process, 'kill').mockImplementation(((target: number, signal?: string) => {
      void target;
      void signal;
      return true;
    }) as typeof process.kill);
    try {
      const result = await h.manager.release({ worktreeId: 'job-unkillable', confirmKill: true });
      expect(result.status).toBe('paused');
      if (result.status === 'paused') {
        expect(result.note).toMatch(/survived the acknowledged kill/);
        expect(result.processes.map((p) => p.pid)).toContain(777777);
      }
      expect(h.ledger.getWorktree('job-unkillable')?.status).toBe('paused');
      // #486: the survivor is asked about again, with its own card, and is on
      // the record for that answer.
      expect(h.escalations.map((escalation) => escalation.detail)).toEqual(['777777', '777777']);
      expect(h.ledger.listWorktreeProcesses('job-unkillable').find((proc) => proc.pid === 777777)?.state).toBe('live');
    } finally {
      kill.mockRestore();
    }
  });

  it('confirmKill is NEVER honored without a recorded pause — the ask comes first', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-noask', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-noask' });
    h.enumerator.mockReturnValue([{ pid: 555555, command: 'just appeared', evidence: 'argv' }]);
    const kill = vi.spyOn(process, 'kill');
    try {
      // First-ever release with confirmKill already set: no pause on record.
      const result = await h.manager.release({ worktreeId: 'job-noask', confirmKill: true });
      expect(result.status).toBe('paused'); // it asked instead of killing
      expect(kill).not.toHaveBeenCalled();
      // The ask is on the record for the NEXT call to answer.
      expect(
        h.ledger.listWorktreeProcesses('job-noask').some((p) => p.pid === 555555 && p.state === 'live'),
      ).toBe(true);
      expect(existsSync(row.path)).toBe(true);
    } finally {
      kill.mockRestore();
    }
  });
});

describe('Perkins r3: the kill contract discriminators (recorded set, not the living set)', () => {
  function cwdChild(cwd: string) {
    return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { cwd, stdio: 'ignore' });
  }

  it('DISCRIMINATOR: confirm kills ONLY the acknowledged pid — a later arrival gets its own ask', async () => {
    const h = harness(true); // default enumerator, real signals
    const repo = h.make();
    ledgerJob(h, 'job-disc', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-disc' });
    const first = cwdChild(row.path);
    try {
      await vi.waitFor(
        () => {
          expect(psEnumerator(row.path).some((p) => p.pid === first.pid)).toBe(true);
        },
        { timeout: 5_000 },
      );
      // Pause records EXACTLY the first process.
      const paused = await h.manager.release({ worktreeId: 'job-disc' });
      expect(paused.status).toBe('paused');
      if (paused.status === 'paused') expect(paused.processes.map((p) => p.pid)).toEqual([first.pid]);

      // A NEWCOMER arrives after the ask was recorded — never acknowledged.
      const newcomer = cwdChild(row.path);
      try {
        await vi.waitFor(
          () => {
            expect(psEnumerator(row.path).some((p) => p.pid === newcomer.pid)).toBe(true);
          },
          { timeout: 5_000 },
        );
        const confirmed = await h.manager.release({ worktreeId: 'job-disc', confirmKill: true });
        // The acknowledged pid was killed…
        expect(first.kill(0)).toBe(false);
        // …and ONLY it: the newcomer survives the first confirm…
        expect(confirmed.status).toBe('paused');
        if (confirmed.status === 'paused') {
          expect(confirmed.processes.map((p) => p.pid)).toEqual([newcomer.pid]);
          expect(confirmed.note).toMatch(/did not cover \(new since the pause/);
        }
        expect(newcomer.kill(0)).toBe(true);
        // …and gets its own ask on the record, answerable in turn.
        const asked = h.ledger.listWorktreeProcesses('job-disc');
        expect(asked.find((p) => p.pid === newcomer.pid)?.state).toBe('live');
        expect(asked.find((p) => p.pid === first.pid)?.state).toBe('killed');
        const second = await h.manager.release({ worktreeId: 'job-disc', confirmKill: true });
        expect(second.status).toBe('swept');
        expect(newcomer.kill(0)).toBe(false);
      } finally {
        try {
          newcomer.kill('SIGKILL');
        } catch {
          /* reaped */
        }
      }
    } finally {
      try {
        first.kill('SIGKILL');
      } catch {
        /* reaped */
      }
    }
  });

  it('DISCRIMINATOR: an acknowledged pid that left on its own kills nothing; the newcomer still re-asks', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-gone', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-gone' });
    const first = cwdChild(row.path);
    try {
      await vi.waitFor(
        () => {
          expect(psEnumerator(row.path).some((p) => p.pid === first.pid)).toBe(true);
        },
        { timeout: 5_000 },
      );
      await expect(h.manager.release({ worktreeId: 'job-gone' })).resolves.toMatchObject({
        status: 'paused',
      });
      // The acknowledged process leaves on its own; a different one arrives.
      first.kill('SIGKILL');
      const newcomer = cwdChild(row.path);
      try {
        await vi.waitFor(
          () => {
            expect(psEnumerator(row.path).some((p) => p.pid === newcomer.pid)).toBe(true);
          },
          { timeout: 5_000 },
        );
        const confirmed = await h.manager.release({ worktreeId: 'job-gone', confirmKill: true });
        // Nothing unacknowledged was touched: the newcomer is alive, re-asked.
        expect(confirmed.status).toBe('paused');
        expect(newcomer.kill(0)).toBe(true);
        expect(h.ledger.listWorktreeProcesses('job-gone').find((p) => p.pid === newcomer.pid)?.state).toBe(
          'live',
        );
      } finally {
        try {
          newcomer.kill('SIGKILL');
        } catch {
          /* reaped */
        }
      }
    } finally {
      try {
        first.kill('SIGKILL');
      } catch {
        /* reaped */
      }
    }
  });
});

describe('Perkins r4 B1: manifest [[link]] lanes are releasable (the link is a deliverable)', () => {
  it('DISCRIMINATOR: a symlinked dir lane releases; the link is preserved as a link, not fatal', async () => {
    const h = harness();
    const repo = h.make('fixture-linklane');
    // The manifest links a shared DIRECTORY into every fresh worktree —
    // the exact shape the bootstrap manifest exists for.
    mkdirSync(join(repo.path, '_shared'), { recursive: true });
    writeFileSync(join(repo.path, '_shared', 'knowledge.txt'), 'shared knowledge');
    repo.commitFile('.gru-command/worktree.toml', '[[link]]\nat = "_shared"\nto = "_shared"');
    ledgerJob(h, 'job-link', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-link' });
    // Lane reality: an untracked symlink + an untracked regular deliverable.
    writeFileSync(join(row.path, 'deliverable.txt'), 'plain deliverable');

    // BEFORE any fix this rejects (EISDIR through copyFileSync) and the
    // lane is unreleasable FOREVER. It must sweep and preserve BOTH.
    const result = await h.manager.release({ worktreeId: 'job-link' });
    expect(result.status).toBe('swept');
    expect(result.preserved?.count).toBe(2);
    // The regular deliverable…
    expect(readFileSync(join(result.preserved!.destination, 'deliverable.txt'), 'utf-8')).toBe(
      'plain deliverable',
    );
    // …and the link, preserved AS A LINK pointing where it pointed.
    const preservedLink = join(result.preserved!.destination, '_shared');
    expect(lstatSync(preservedLink).isSymbolicLink()).toBe(true);
    expect(readlinkSync(preservedLink)).toBe(join(realpathSync(repo.path), '_shared'));
    expect(existsSync(row.path)).toBe(false);
  });
});


describe('owner incident 2026-09-23: the sweep reaps its OWN spawned services', () => {
  it('DISCRIMINATOR: a registry-tracked lane service is reaped on release — no ask, killed for real', async () => {
    const h = harness(true); // production enumerator: the in-tree cross-check is real
    const repo = h.make();
    ledgerJob(h, 'job-track', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-track' });
    // A detached service the verification scheduler would spawn for the
    // lane: cwd = the tree, own process group.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      cwd: row.path,
      stdio: 'ignore',
      detached: true,
    });
    try {
      await vi.waitFor(
        () => {
          expect(psEnumerator(row.path).some((p) => p.pid === child.pid)).toBe(true);
        },
        { timeout: 5_000 },
      );
      // Exactly what POST /api/verify records at spawn (evidence 'registry').
      h.ledger.recordWorktreeProcesses({
        worktreeId: 'job-track',
        processes: [
          { pid: child.pid as number, command: `node -e track-${child.pid}`, evidence: 'registry' },
        ],
        state: 'live',
      });

      const swept = await h.manager.release({ worktreeId: 'job-track' });
      expect(swept.status).toBe('swept');
      // Our own child never became a human ask…
      expect(h.escalations).toHaveLength(0);
      // …and it is gone for real (SIGTERM grace → SIGKILL if needed).
      expect(child.kill(0)).toBe(false);
      expect(h.ledger.listWorktreeProcesses('job-track').find((p) => p.pid === child.pid)?.state).toBe(
        'killed',
      );
      const event = h.ledger
        .listEvents({ limit: 200 })
        .find((candidate) => candidate.kind === 'worktree.service-reaped');
      expect(event?.payload).toMatchObject({ pids: [child.pid] });
      expect(existsSync(row.path)).toBe(false);
    } finally {
      try {
        child.kill('SIGKILL');
      } catch {
        /* reaped by the sweep */
      }
    }
  });

  it('NEVER signals a tracked pid that is alive but no longer rooted in the tree (pid-reuse guard)', async () => {
    const h = harness(); // injected enumerator returns [] — nothing rooted in the lane
    const repo = h.make();
    ledgerJob(h, 'job-reuse', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-reuse' });
    const outsider = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      h.ledger.recordWorktreeProcesses({
        worktreeId: 'job-reuse',
        processes: [
          { pid: outsider.pid as number, command: `node -e reused-${outsider.pid}`, evidence: 'registry' },
        ],
        state: 'live',
      });
      const swept = await h.manager.release({ worktreeId: 'job-reuse' });
      expect(swept.status).toBe('swept');
      // The outsider was never signalled; the stale row is reconciled so it
      // can never be killed by a later confirm either.
      expect(outsider.kill(0)).toBe(true);
      expect(
        h.ledger.listWorktreeProcesses('job-reuse').find((p) => p.pid === outsider.pid)?.state,
      ).toBe('killed');
    } finally {
      try {
        outsider.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  });
});

describe('#486: lane provenance — the lane\'s own processes are reaped, the rest asked about by name', () => {
  const daemons: number[] = [];
  afterEach(() => {
    for (const pid of daemons.splice(0)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* reaped */ }
    }
  });
  const alive = (pid: number): boolean => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  /** The test process's environment without any lane variables it inherited
   * (a suite run inside a GC lane carries its lane's). */
  const cleanEnv = (): NodeJS.ProcessEnv => {
    const env = { ...process.env };
    delete env['GRU_LANE_TOKEN'];
    delete env['GRU_LANE_JOB'];
    return env;
  };
  /** A daemon that double-forks: its launcher exits, so it is reparented,
   * with its cwd in the tree and the environment it was given. */
  async function detachedDaemon(cwd: string, env: NodeJS.ProcessEnv, script = 'setTimeout(() => {}, 60000)'): Promise<number> {
    const launcher = spawn(process.execPath, ['-e', [
      "const { spawn } = require('node:child_process');",
      `const daemon = spawn(process.execPath, ['-e', ${JSON.stringify(script)}], { cwd: ${JSON.stringify(cwd)}, detached: true, stdio: 'ignore' });`,
      'daemon.unref();',
      'process.stdout.write(String(daemon.pid));',
    ].join('\n')], { env, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    launcher.stdout?.on('data', (chunk: Buffer) => { out += chunk.toString(); });
    await new Promise((resolveClose) => launcher.on('close', resolveClose));
    const pid = Number(out);
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    daemons.push(pid);
    return pid;
  }
  /** A {@link detachedDaemon} that ignores SIGTERM, returned once its
   * handler is installed (it says so in a file beside the tree). */
  async function stubbornDaemon(cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
    const ready = join(mkdtempSync(join(tmpdir(), 'gru-command-486-ready-')), 'ready');
    const pid = await detachedDaemon(cwd, env,
      `process.on('SIGTERM', () => {}); require('node:fs').writeFileSync(${JSON.stringify(ready)}, '1'); setTimeout(() => {}, 60000)`);
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true), { timeout: 5_000 });
    rmSync(dirname(ready), { recursive: true, force: true });
    return pid;
  }
  async function rooted(path: string, pids: readonly number[]): Promise<void> {
    await vi.waitFor(() => {
      const listed = psEnumerator(path).map((proc) => proc.pid);
      for (const pid of pids) expect(listed).toContain(pid);
    }, { timeout: 5_000 });
  }

  it('ACCEPTANCE: a detached, double-forked daemon the lane\'s session started is reaped at the sweep, with no card, recorded killed by lane-token', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-daemon', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-daemon' });
    const token = h.ledger.getWorktree('job-daemon')!.laneToken!;
    const pid = await detachedDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: token, GRU_LANE_JOB: 'job-daemon' });
    await rooted(row.path, [pid]);

    const result = await h.manager.release({ worktreeId: 'job-daemon' });
    expect(result.status).toBe('swept');
    expect(h.escalations).toEqual([]);
    expect(alive(pid)).toBe(false);
    expect(h.ledger.listWorktreeProcesses('job-daemon').find((proc) => proc.pid === pid)).toMatchObject({ evidence: 'lane-token', state: 'killed' });
    const reaped = h.ledger.listEvents({ limit: 200 }).find((event) => event.kind === 'worktree.lane-processes-reaped');
    expect(reaped?.payload).toMatchObject({ id: 'job-daemon', trigger: 'sweep', pids: [pid], survivors: [] });
    expect(existsSync(row.path)).toBe(false);
  });

  it('a process with no lane token, or another lane\'s, still pauses and asks, and the ask says which', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-mine', repo);
    ledgerJob(h, 'job-theirs', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-mine' });
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-theirs' });
    const theirs = h.ledger.getWorktree('job-theirs')!.laneToken!;
    const stranger = await detachedDaemon(row.path, cleanEnv());
    const neighbour = await detachedDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: theirs });
    await rooted(row.path, [stranger, neighbour]);

    const result = await h.manager.release({ worktreeId: 'job-mine' });
    expect(result.status).toBe('paused');
    expect(alive(stranger)).toBe(true);
    expect(alive(neighbour)).toBe(true);
    const details = h.pauses[0]!.details;
    expect(details.find((detail) => detail.pid === stranger)).toMatchObject({ provenance: 'no-token', otherLane: null, name: expect.stringMatching(/node/u) });
    // Where it runs, as the card names it (the OS reports the resolved path).
    expect(realpathSync(details.find((detail) => detail.pid === stranger)!.cwd!)).toBe(realpathSync(row.path));
    expect(details.find((detail) => detail.pid === neighbour)).toMatchObject({ provenance: 'other-lane', otherLane: 'job-theirs' });
    expect(details.every((detail) => detail.startedAt !== null)).toBe(true);
    // The pause's event carries the id the card is named by.
    const pause = h.ledger.listEvents({ limit: 200 }).find((event) => event.kind === 'worktree.paused');
    expect((pause?.payload as { pause_id?: string }).pause_id).toBe(h.pauses[0]!.pauseId);
    expect(h.ledger.listEvents({ limit: 200 }).some((event) => event.kind === 'worktree.lane-processes-reaped')).toBe(false);
  });

  it('a pid recycled between the enumeration and the kill is never signalled', async () => {
    let reads = 0;
    const h = harness(false, {
      // The first read sees the lane's token; by the read just before the
      // signal, the pid belongs to a process that carries none.
      readLaneTokens: async (procs) => {
        reads += 1;
        const token = reads === 1 ? h.ledger.getWorktree('job-recycled')!.laneToken : null;
        return new Map(procs.map((proc) => [proc.pid, { readable: true as const, token }]));
      },
    });
    const repo = h.make();
    ledgerJob(h, 'job-recycled', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-recycled' });
    const outsider = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', env: cleanEnv() });
    daemons.push(outsider.pid as number);
    h.enumerator.mockReturnValue([{ pid: outsider.pid as number, command: 'node -e recycled', evidence: 'cwd' }]);

    const result = await h.manager.release({ worktreeId: 'job-recycled' });
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(alive(outsider.pid as number)).toBe(true);
    expect(result.status).toBe('paused');
    expect(h.ledger.listEvents({ limit: 200 }).some((event) => event.kind === 'worktree.lane-processes-reaped')).toBe(false);
  });

  it('never reaps while a session GC runs in the lane is busy: its own processes carry the token too', async () => {
    const h = harness(true, { laneQuiet: () => false });
    const repo = h.make();
    ledgerJob(h, 'job-busy', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-busy' });
    const pid = await detachedDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: h.ledger.getWorktree('job-busy')!.laneToken! });
    await rooted(row.path, [pid]);

    expect(await h.manager.reapLaneAfterTurn('job-busy')).toEqual([]);
    const result = await h.manager.release({ worktreeId: 'job-busy' });
    expect(result.status).toBe('paused');
    expect(alive(pid)).toBe(true);
    expect(h.pauses[0]!.details.find((detail) => detail.pid === pid)?.provenance).toBe('this-lane');
  });

  it('when the lane\'s turns end, what they left running is reaped at once — unless a verification run owns the tree', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-turn', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-turn' });
    const env = { ...cleanEnv(), GRU_LANE_TOKEN: h.ledger.getWorktree('job-turn')!.laneToken! };
    const first = await detachedDaemon(row.path, env);
    await rooted(row.path, [first]);
    expect(await h.manager.reapLaneAfterTurn('job-turn')).toEqual([first]);
    expect(alive(first)).toBe(false);
    expect(h.ledger.getWorktree('job-turn')?.status).toBe('active');
    const reaped = h.ledger.listEvents({ limit: 200 }).find((event) => event.kind === 'worktree.lane-processes-reaped');
    expect(reaped?.payload).toMatchObject({ trigger: 'turn-settled', pids: [first] });

    // A verification run GC spawned is live in the lane: it may use what the
    // minion started, so nothing is reaped until it ends.
    const second = await detachedDaemon(row.path, env);
    await rooted(row.path, [second]);
    h.ledger.recordWorktreeProcesses({ worktreeId: 'job-turn', processes: [{ pid: 999_999, command: 'npm test', evidence: 'registry' }], state: 'live' });
    expect(await h.manager.reapLaneAfterTurn('job-turn')).toEqual([]);
    expect(alive(second)).toBe(true);
  });

  it('a session that turns busy just before the SIGTERM stops the reap: nothing is signalled', async () => {
    let checks = 0;
    const h = harness(true, { laneQuiet: () => (checks += 1) === 1 }); // quiet when the reap starts, busy at the signal
    const repo = h.make();
    ledgerJob(h, 'job-late-busy', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-late-busy' });
    const pid = await detachedDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: h.ledger.getWorktree('job-late-busy')!.laneToken! });
    await rooted(row.path, [pid]);
    const result = await h.manager.release({ worktreeId: 'job-late-busy' });
    expect(checks).toBe(2);
    expect(alive(pid)).toBe(true);
    expect(result.status).toBe('paused');
    expect(h.ledger.listEvents({ limit: 200 }).some((event) => event.kind === 'worktree.lane-processes-reaped')).toBe(false);
  });

  it('a session that turns busy during the grace stops the SIGKILL: the survivor is asked about', async () => {
    let checks = 0;
    const h = harness(true, { killGraceMs: 300, laneQuiet: () => (checks += 1) <= 2 }); // quiet through the SIGTERM, busy at the SIGKILL
    const repo = h.make();
    ledgerJob(h, 'job-grace', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-grace' });
    // A daemon that ignores SIGTERM: only a SIGKILL would stop it.
    const pid = await stubbornDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: h.ledger.getWorktree('job-grace')!.laneToken! });
    await rooted(row.path, [pid]);
    const result = await h.manager.release({ worktreeId: 'job-grace' });
    expect(checks).toBe(3);
    expect(alive(pid)).toBe(true);
    expect(result.status).toBe('paused');
    const reaped = h.ledger.listEvents({ limit: 200 }).find((event) => event.kind === 'worktree.lane-processes-reaped');
    expect(reaped?.payload).toMatchObject({ pids: [], survivors: [pid] });
  });

  it('a stop that comes during the grace stops the SIGKILL', async () => {
    const stop = new AbortController();
    let checks = 0;
    // The reap's busy checks: the after-turn gate, the reap's start, the
    // SIGTERM (where the service starts to stop), the SIGKILL.
    const h = harness(true, { killGraceMs: 300, laneQuiet: () => { checks += 1; if (checks === 3) stop.abort(); return true; } });
    const repo = h.make();
    ledgerJob(h, 'job-stop-grace', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-stop-grace' });
    const pid = await stubbornDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: h.ledger.getWorktree('job-stop-grace')!.laneToken! });
    await rooted(row.path, [pid]);
    expect(await h.manager.reapLaneAfterTurn('job-stop-grace', stop.signal)).toEqual([]);
    expect(checks).toBe(3);
    expect(alive(pid)).toBe(true);
    expect(h.ledger.listEvents({ limit: 200 }).find((event) => event.kind === 'worktree.lane-processes-reaped')?.payload)
      .toMatchObject({ trigger: 'turn-settled', pids: [], survivors: [pid] });
  });

  it('a reap the service\'s stop overtakes signals nothing', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-stopping', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-stopping' });
    const pid = await detachedDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: h.ledger.getWorktree('job-stopping')!.laneToken! });
    await rooted(row.path, [pid]);
    const stop = new AbortController();
    stop.abort();
    expect(await h.manager.reapLaneAfterTurn('job-stopping', stop.signal)).toEqual([]);
    expect(alive(pid)).toBe(true);
  });

  it('a release that does not pause (the disk budget\'s) reaps nothing, the lane\'s own processes included', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-refuse', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-refuse' });
    const pid = await detachedDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: h.ledger.getWorktree('job-refuse')!.laneToken! });
    await rooted(row.path, [pid]);
    await expect(h.manager.release({ worktreeId: 'job-refuse', onLiveProcess: 'refuse' })).rejects.toThrow(/does not pause to ask/u);
    expect(alive(pid)).toBe(true);
    expect(h.ledger.listEvents({ limit: 200 }).some((event) => event.kind === 'worktree.lane-processes-reaped')).toBe(false);
  });

  it('a reap by the token is recorded with lane-token evidence, even for a pid first recorded another way', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-evidence', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-evidence' });
    const pid = await detachedDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: h.ledger.getWorktree('job-evidence')!.laneToken! });
    await rooted(row.path, [pid]);
    h.ledger.recordWorktreeProcesses({ worktreeId: 'job-evidence', processes: [{ pid, command: 'node -e daemon', evidence: 'cwd' }], state: 'live' });
    expect(await h.manager.reapLaneAfterTurn('job-evidence')).toEqual([pid]);
    expect(h.ledger.listWorktreeProcesses('job-evidence').find((proc) => proc.pid === pid)).toMatchObject({ evidence: 'lane-token', state: 'killed' });
  });

  it('a late answer never reaches a paused pid that now runs another command (a recycled pid)', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-late', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-late' });
    const victim = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', env: cleanEnv() });
    daemons.push(victim.pid as number);
    h.enumerator.mockReturnValue([{ pid: victim.pid as number, command: 'node watcher.js', evidence: 'cwd' }]);
    expect((await h.manager.release({ worktreeId: 'job-late' })).status).toBe('paused');
    // By the time the answer comes, that pid runs something else.
    h.enumerator.mockReturnValue([{ pid: victim.pid as number, command: 'vim notes.txt', evidence: 'cwd' }]);
    const answered = await h.manager.release({ worktreeId: 'job-late', confirmKill: true });
    expect(alive(victim.pid as number)).toBe(true);
    expect(answered.status).toBe('paused');
    expect(h.pauses).toHaveLength(2);
    expect(h.ledger.listEvents({ limit: 200 }).some((event) => event.kind === 'worktree.kill-confirmed')).toBe(false);
  });

  it('wired as main.ts wires them: a busy session keeps its lane\'s processes, and its settled turn reaps them', async () => {
    const caps = { streaming: false, steer: 'queued' as const, resume: 'file' as const, images: false, thinking: false, thinkingLevelControl: false, followUp: false };
    const spawned: SpawnOptions[] = [];
    let state: AgentState = 'idle';
    let finishTurn = (): void => {};
    const adapter: AgentRuntime = {
      id: 'pi', capabilities: caps, health: () => ({ state: 'ok' }), dispose: async () => {},
      spawn: async (role, opts = {}) => {
        spawned.push(opts);
        return {
          id: 'minion-1', role, sessionFile: '/sessions/minion-1.jsonl', capabilities: caps,
          health: () => ({ state, lastActivity: null, sessionFile: '/sessions/minion-1.jsonl' }),
          cessationEvidence: () => 'unknown', subscribe: () => () => {},
          prompt: () => new Promise<void>((resolveTurn) => { state = 'streaming'; finishTurn = () => { state = 'idle'; resolveTurn(); }; }),
          steer: async () => {}, followUp: async () => {}, dispose: async () => {},
        };
      },
    };
    class TestRegistry extends RuntimeRegistry {
      override runtimeIdFor(): RuntimeId { return 'pi'; }
      override runtimeFor(): AgentRuntime { return adapter; }
    }
    const reaps: Promise<readonly number[]>[] = [];
    let registry: RuntimeRegistry | null = null;
    const h = harness(true, { laneQuiet: (laneId) => registry!.laneQuiet(laneId) });
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-486-wiring-'));
    onTestFinished(async () => {
      finishTurn(); // a failed assertion never leaves the turn pending
      await registry?.dispose();
      await Promise.allSettled(reaps); // the disposal's own quiet signal reaps too
      rmSync(dir, { recursive: true, force: true });
    });
    registry = new TestRegistry({
      config: { ...loadConfig({ GRU_COMMAND_HOME: dir }), concurrency: { maxWorkers: 4 } }, store: {} as SessionStore,
      laneProvenanceFor: laneProvenanceFromLedger(h.ledger, () => {}),
      onLaneQuiet: (laneId) => { reaps.push(h.manager.reapLaneAfterTurn(laneId)); },
    });
    const repo = h.make();
    ledgerJob(h, 'job-wired', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-wired' });
    const token = h.ledger.getWorktree('job-wired')!.laneToken!;
    const session = await registry.spawn('minion', { cwd: row.path });
    expect(spawned[0]?.laneProvenance).toEqual({ laneId: 'job-wired', jobId: 'job-wired', token });
    const turn = session.prompt('check the page in a browser');
    const pid = await detachedDaemon(row.path, { ...cleanEnv(), GRU_LANE_TOKEN: token });
    await rooted(row.path, [pid]);
    // Mid-turn: the daemon may be the session's own, so nothing is reaped.
    expect(await h.manager.reapLaneAfterTurn('job-wired')).toEqual([]);
    expect(alive(pid)).toBe(true);
    finishTurn();
    await turn;
    expect(reaps).toHaveLength(1);
    expect(await reaps[0]).toEqual([pid]);
    expect(alive(pid)).toBe(false);
    // main.ts binds the two sides exactly so (assembly alarm).
    const mainSource = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(mainSource).toMatch(/laneQuiet: \(laneId\) => registry\.laneQuiet\(laneId\)/u);
    expect(mainSource).toMatch(/onLaneQuiet: \(laneId\) => \{\s*if \(!serviceStop\.signal\.aborted\) void laneManager\?\.reapLaneAfterTurn\(laneId, serviceStop\.signal\);/u);
    expect(mainSource).toMatch(/laneProvenanceFor: \(cwd\) => laneProvenanceFromLedger\(ledger, /u);
  });

  it('an answer that names some of the paused pids kills only those; the rest are asked about again', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-named', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-named' });
    const a = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', env: cleanEnv() });
    const b = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore', env: cleanEnv() });
    daemons.push(a.pid as number, b.pid as number);
    const listed = (): TreeProcess[] => [a, b].filter((child) => alive(child.pid as number))
      .map((child) => ({ pid: child.pid as number, command: `node -e sleeper-${String(child.pid)}`, evidence: 'cwd' as const }));
    h.enumerator.mockImplementation(() => listed());
    expect((await h.manager.release({ worktreeId: 'job-named' })).status).toBe('paused');

    const answered = await h.manager.release({ worktreeId: 'job-named', confirmKill: true, confirmKillPids: [a.pid as number] });
    expect(alive(a.pid as number)).toBe(false);
    expect(alive(b.pid as number)).toBe(true);
    expect(answered.status).toBe('paused');
    expect(h.pauses).toHaveLength(2);
    expect(h.pauses[1]!.details.map((detail) => detail.pid)).toEqual([b.pid]);
  });
});

// Perkins r5: the REAL manager satisfies the core's WorktreePort contract
// (same suite the in-memory double runs on PR #12) — the cross-lane
// handshake. If the manager ever minted its own ids or invented statuses,
// it fails here, not in the core's flow.
{
  const repo = makeFixtureRepo('fixture-manager-contract');
  const dataDir = mkdtempSync(join(tmpdir(), 'gru-command-mcontract-'));
  const root = mkdtempSync(join(tmpdir(), 'gru-command-mcontractroot-'));
  const preserveRoot = mkdtempSync(join(tmpdir(), 'gru-command-mcontractpreserve-'));
  const ledgerDb = new LedgerDb(dataDir);
  const ledger = new LedgerApi(ledgerDb.handle, { bus: new EventBus({}) });
  const manager = new WorktreeManager({
    ledger,
    root,
    preserveRoot,
    setupTimeoutMs: 30_000,
    killGraceMs: 25,
  });
  runWorktreePortContract('the real WorktreeManager', async () => ({
    port: manager,
    repoPath: repo.path,
    async seedJob(jobId: string) {
      ledger.addJob({ id: jobId, repo: 'fixture-manager-contract', title: 'contract' });
      ledger.setJobStatus(jobId, 'working');
    },
    async seedRound(jobId: string, roundId: string) {
      ledger.addRound({ jobId, targetRef: 'HEAD' });
      void roundId; // the round id is the addRound-derived id (<jobId>-rN)
    },
    async cleanup() {
      ledgerDb.close();
      repo.cleanup();
      rmSync(dataDir, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
      rmSync(preserveRoot, { recursive: true, force: true });
    },
  }));
}

describe('Perkins lane-B r1: creation registration sits INSIDE the rollback guard', () => {
  it('DISCRIMINATOR: a registration failure rolls back tree AND branch — no unregistered debris', async () => {
    const h = harness();
    const repo = h.make('fixture-regfail');
    // NO job row seeded: registerWorktree will reject AFTER the tree and
    // branch exist on disk. Before the fix that debris wedged every retry.
    await expect(
      h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-never-registered' }),
    ).rejects.toThrowError(/not found/);
    // No tree, no branch, no wedge: the rollback guard covered registration.
    const debris = h.manager.listWorktrees().find((lane) => lane.id === 'job-never-registered');
    expect(debris).toBeUndefined();
    expect(repo.git(['branch', '--list', 'gru/job-never-registered'])).toBe('');
    // And the retry (with the row seeded) is clean.
    ledgerJob(h, 'job-never-registered', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-never-registered' });
    expect(row.branch).toBe('gru/job-never-registered');
  });
});

describe('Perkins lane-B r1: the sweep tail can never strand a non-swept row over a removed tree', () => {
  function detachMainHead(repo: FixtureRepo): void {
    // A detached-HEAD main checkout: symbolic-ref HEAD fails — the exact
    // post-removal tail hazard.
    repo.git(['checkout', '--detach']);
  }

  it('DISCRIMINATOR: a tail failure after removal still flips the row swept — no eternal wedge', async () => {
    const h = harness();
    const repo = h.make('fixture-tailfail');
    ledgerJob(h, 'job-tailfail', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-tailfail' });
    // An unmerged commit forces the branch-delete leg to resolve a base…
    writeFileSync(join(row.path, 'orphan.txt'), 'unmerged');
    repo.git(['add', 'orphan.txt'], row.path);
    repo.git(
      ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-m', 'orphan'],
      row.path,
    );
    // …and the detached main HEAD makes the fallback resolution fail.
    detachMainHead(repo);

    // Before the fix: remove succeeds, symbolic-ref throws, the release
    // REJECTS with the row stranded ACTIVE over a REMOVED tree — and every
    // retry dies in preserveUntracked. It must resolve swept instead.
    const result = await h.manager.release({ worktreeId: 'job-tailfail' });
    expect(result.status).toBe('swept');
    expect(h.ledger.getWorktree('job-tailfail')?.status).toBe('swept');
    expect(existsSync(row.path)).toBe(false);
    // No wedge: the retry is an idempotent swept, never a rejection.
    const again = await h.manager.release({ worktreeId: 'job-tailfail' });
    expect(again.status).toBe('swept');
  });

  it('DISCRIMINATOR: base_branch flows through the confirm-kill tail (no stranded lane on a detached repo)', async () => {
    const h = harness();
    const repo = h.make('fixture-basepass');
    ledgerJob(h, 'job-basepass', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-basepass' });
    // An UNMERGED lane commit + a detached main HEAD: without the explicit
    // baseBranch reaching the tail, the symbolic-ref fallback throws AFTER
    // removal (the stranded-row wedge). With it: containment is checked
    // against 'main', fails honestly, and the branch is RETAINED.
    writeFileSync(join(row.path, 'orphan.txt'), 'unmerged work');
    repo.git(['add', 'orphan.txt'], row.path);
    repo.git(
      ['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-m', 'orphan work'],
      row.path,
    );
    detachMainHead(repo);

    // The process stays "live" for every enumeration until the confirmed
    // kill lands — the confirm-kill TAIL is the code under test.
    let killed = false;
    h.enumerator.mockImplementation(() =>
      killed ? [] : [{ pid: 111111, command: 'watcher', evidence: 'argv' as const }],
    );
    const paused = await h.manager.release({ worktreeId: 'job-basepass' }); // pause (records the ask)
    expect(paused.status).toBe('paused');
    const kill = vi
      .spyOn(process, 'kill')
      .mockImplementation((() => {
        killed = true;
        return true;
      }) as typeof process.kill);
    try {
      const result = await h.manager.release({
        worktreeId: 'job-basepass',
        confirmKill: true,
        baseBranch: 'main',
      });
      expect(result.status).toBe('swept');
      if (result.status === 'swept') {
        // Containment verified against the GIVEN base — unmerged → retained.
        expect(result.branch).toBe('retained');
      }
      expect(repo.git(['branch', '--list', 'gru/job-basepass'])).toContain('gru/job-basepass');
    } finally {
      kill.mockRestore();
    }
  });
});

describe('Perkins lane-B r2: the sweep-tail catch leg is PINNED (fires on a real git failure)', () => {
  it('DISCRIMINATOR: a post-removal branch-delete failure still flips swept + records sweep-tail-failed', async () => {
    const h = harness();
    const repo = h.make('fixture-catchleg');
    ledgerJob(h, 'job-catchleg', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-catchleg' });
    // Contained work (merged into main) — and a STALE REF LOCK on the
    // lane's branch: after the lane's removal, `branch -D` genuinely
    // refuses ("cannot lock ref … File exists"). A real post-removal
    // tail failure, no mocks.
    writeFileSync(join(row.path, 'work.txt'), 'contained work');
    repo.git(['add', 'work.txt'], row.path);
    repo.git(['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-m', 'work'], row.path);
    repo.git(['merge', row.branch!]);
    const refDir = join(repo.path, '.git', 'refs', 'heads', 'gru');
    writeFileSync(join(refDir, `${'job-catchleg'}.lock`), '');

    const result = await h.manager.release({ worktreeId: 'job-catchleg', baseBranch: 'main' });
    expect(result.status).toBe('swept'); // the catch-and-mark held
    expect(h.ledger.getWorktree('job-catchleg')?.status).toBe('swept');
    // The catch leg's OWN record — deleting the try/catch must lose this.
    const events = h.ledger.listEvents({ limit: 200 });
    expect(events.some((event) => event.kind === 'worktree.sweep-tail-failed')).toBe(true);
    // The branch survives the failed delete (locked ref).
    expect(repo.git(['branch', '--list', row.branch!])).toContain(row.branch!);
    // Retry is an idempotent swept — no wedge.
    const again = await h.manager.release({ worktreeId: 'job-catchleg' });
    expect(again.status).toBe('swept');
  });
});

  it('the swept-row heal re-fires onSwept when the repo directory is gone too (owner release 2026-10-11)', async () => {
    const h = harness();
    const repo = h.make('fixture-heal-norepo');
    ledgerJob(h, 'job-heal-norepo', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-heal-norepo' });
    repo.git(['worktree', 'remove', '--force', row.path]);
    h.ledger.setWorktreeStatus('job-heal-norepo', 'swept');
    // The other half of the same crash window: the REPO directory is gone
    // too, so the ordinary pristine-home check must still fire the
    // producer-resolution callback (the scoped pause notice settles).
    rmSync(repo.path, { recursive: true, force: true });
    const result = await h.manager.release({ worktreeId: 'job-heal-norepo' });
    expect(result.status).toBe('swept');
    expect(h.swept).toContain('job-heal-norepo');
  });

describe('Perkins lane-B r2/r3: crash-window reconciliation (row stranded over a removed tree)', () => {
  it('DISCRIMINATOR: a CONTAINED lane reconciles swept WITH its branch deleted — no debris, no wedge', async () => {
    const h = harness();
    const repo = h.make('fixture-crashwin');
    ledgerJob(h, 'job-crashwin', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-crashwin' });
    // The lane's work is CONTAINED (merged into main), then the crash
    // window: the tree is removed out of band, the row never flipped.
    writeFileSync(join(row.path, 'work.txt'), 'merged work');
    repo.git(['add', 'work.txt'], row.path);
    repo.git(['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-m', 'work'], row.path);
    repo.git(['merge', row.branch!]);
    repo.git(['worktree', 'remove', '--force', row.path]);
    expect(existsSync(row.path)).toBe(false);
    expect(h.ledger.getWorktree('job-crashwin')?.status).toBe('active');

    // Before this fix the reconcile abandoned the branch ('none' + debris
    // left) — re-creating the job wedged on 'branch already exists'.
    const result = await h.manager.release({ worktreeId: 'job-crashwin', baseBranch: 'main' });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') {
      expect(result.branch).toBe('deleted'); // the TRUE outcome, not 'none'
    }
    expect(h.ledger.getWorktree('job-crashwin')?.status).toBe('swept');
    // NO BRANCH DEBRIS: the containment-verified disposal ran.
    expect(repo.git(['branch', '--list', row.branch!])).toBe('');
    expect(
      h.ledger.listEvents({ limit: 200 }).some((event) => event.kind === 'worktree.reconciled'),
    ).toBe(true);
    // The id is immediately reusable — no manual surgery.
    ledgerJob(h, 'job-crashwin-2', repo);
    const fresh = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-crashwin-2' });
    expect(existsSync(fresh.path)).toBe(true);
    // Retry of the reconciled lane is an idempotent swept.
    const again = await h.manager.release({ worktreeId: 'job-crashwin' });
    expect(again.status).toBe('swept');
  });

  it('the missing-tree reconcile fires onSwept so a paused sweep notice can resolve (owner release 2026-10-11)', async () => {
    const h = harness();
    const repo = h.make('fixture-crashwin-notice');
    ledgerJob(h, 'job-cw-notice', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-cw-notice' });
    // The crash window: the tree is removed out of band, the row stays
    // active. The paused-sweep owner notice (keyed to this worktree) must
    // resolve from the completed reconcile — the producer-evidence path.
    repo.git(['worktree', 'remove', '--force', row.path]);
    expect(existsSync(row.path)).toBe(false);
    const result = await h.manager.release({ worktreeId: 'job-cw-notice', baseBranch: 'main' });
    expect(result.status).toBe('swept');
    expect(h.swept).toContain('job-cw-notice');
    // The direct sweep path fires it too (one callback per completed sweep).
    const h2 = harness();
    const repo2 = h2.make('fixture-swept-notice');
    ledgerJob(h2, 'job-swept-notice', repo2);
    await h2.manager.createJobWorktree({ repoPath: repo2.path, jobId: 'job-swept-notice' });
    const direct = await h2.manager.release({ worktreeId: 'job-swept-notice' });
    expect(direct.status).toBe('swept');
    expect(h2.swept).toEqual(['job-swept-notice']);
  });

  it('DISCRIMINATOR: an UNCONTAINED lane reconciles swept with its branch RETAINED — never over-deleted', async () => {
    const h = harness();
    const repo = h.make('fixture-crashwin-unmerged');
    ledgerJob(h, 'job-cu', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-cu' });
    // Unmerged work + the crash window.
    writeFileSync(join(row.path, 'orphan.txt'), 'unmerged work');
    repo.git(['add', 'orphan.txt'], row.path);
    repo.git(['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-m', 'orphan'], row.path);
    repo.git(['worktree', 'remove', '--force', row.path]);

    const result = await h.manager.release({ worktreeId: 'job-cu', baseBranch: 'main' });
    expect(result.status).toBe('swept');
    if (result.status === 'swept') {
      expect(result.branch).toBe('retained'); // containment checked, honestly
    }
    expect(h.ledger.getWorktree('job-cu')?.status).toBe('swept');
    // The uncontained branch SURVIVES — nothing force-deleted on faith.
    expect(repo.git(['branch', '--list', row.branch!])).toContain(row.branch!);
    expect(
      h.ledger.listEvents({ limit: 200 }).some((event) => event.kind === 'worktree.branch-retained'),
    ).toBe(true);
  });
});

describe('Perkins lane-B r4: a swept row with a surviving branch HEALS on release (no silent debris)', () => {
  it('DISCRIMINATOR: swept + tree gone + branch present → release disposes it and reports the true outcome', async () => {
    const h = harness();
    const repo = h.make('fixture-heal');
    ledgerJob(h, 'job-heal', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-heal' });
    // Contained work; then the reconcile's OWN crash window: the row was
    // flipped swept but the branch disposal never ran (tree gone too).
    writeFileSync(join(row.path, 'work.txt'), 'merged work');
    repo.git(['add', 'work.txt'], row.path);
    repo.git(['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-m', 'work'], row.path);
    repo.git(['merge', row.branch!]);
    repo.git(['worktree', 'remove', '--force', row.path]);
    h.ledger.setWorktreeStatus('job-heal', 'swept'); // flipped, disposal skipped

    // Before the heal: every retry returned swept/branch:'none' silently
    // while `git branch --list` still printed the branch → same-id
    // re-creation wedged. The retry must HEAL: true outcome + no debris.
    const healed = await h.manager.release({ worktreeId: 'job-heal', baseBranch: 'main' });
    expect(healed.status).toBe('swept');
    if (healed.status === 'swept') expect(healed.branch).toBe('deleted');
    // The heal path also re-fires the sweep-completion hook: a scoped
    // sweep-pause notice whose first resolution was lost (crash between the
    // flip and the hook) settles on the retry (owner release 2026-10-11).
    expect(h.swept).toContain('job-heal');
    expect(repo.git(['branch', '--list', row.branch!])).toBe('');
    // The id is reusable immediately.
    ledgerJob(h, 'job-heal-2', repo);
    const fresh = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-heal-2' });
    expect(existsSync(fresh.path)).toBe(true);
    // A further retry is a clean no-op now (nothing left to heal).
    const clean = await h.manager.release({ worktreeId: 'job-heal' });
    expect(clean.status).toBe('swept');
  });

  it('DISCRIMINATOR: a disposal FAILURE during the heal is loud (tail-failed event) and heals on a later retry', async () => {
    const h = harness();
    const repo = h.make('fixture-heal-lock');
    ledgerJob(h, 'job-hl', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-hl' });
    writeFileSync(join(row.path, 'work.txt'), 'merged work');
    repo.git(['add', 'work.txt'], row.path);
    repo.git(['-c', 'user.name=F', '-c', 'user.email=f@example.invalid', 'commit', '-m', 'work'], row.path);
    repo.git(['merge', row.branch!]);
    repo.git(['worktree', 'remove', '--force', row.path]);
    h.ledger.setWorktreeStatus('job-hl', 'swept');
    // A stale ref lock makes the heal's disposal genuinely fail.
    const lockFile = join(repo.path, '.git', 'refs', 'heads', 'gru', 'job-hl.lock');
    writeFileSync(lockFile, '');

    const failed = await h.manager.release({ worktreeId: 'job-hl', baseBranch: 'main' });
    expect(failed.status).toBe('swept'); // the heal failure never wedges the release
    // LOUD, not silent: the failure is on the record (the r4 contract).
    expect(
      h.ledger.listEvents({ limit: 200 }).some((event) => event.kind === 'worktree.sweep-tail-failed'),
    ).toBe(true);
    expect(repo.git(['branch', '--list', row.branch!])).toContain(row.branch!); // survives

    // The obstruction clears — the NEXT retry heals.
    const { unlinkSync } = await import('node:fs');
    unlinkSync(lockFile);
    const healed = await h.manager.release({ worktreeId: 'job-hl', baseBranch: 'main' });
    expect(healed.status).toBe('swept');
    if (healed.status === 'swept') expect(healed.branch).toBe('deleted');
    expect(repo.git(['branch', '--list', row.branch!])).toBe('');
  });
});

// ------------------------------------------------------------------
// Issue #243 F-H1: automatic (unattended) release proofs
// ------------------------------------------------------------------

describe('issue #243 F-H1 automatic release proofs', () => {
  it('an UNATTENDED release of dirty tracked work snapshots it instead of refusing (#427 replaced the refusal)', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-fh1-dirty', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-fh1-dirty' });
    // A tracked modification `remove --force` would destroy (only `??`
    // untracked entries are preserved): the sweep saves it to a ref first.
    writeFileSync(join(row.path, 'README.md'), 'modified tracked content\n');
    const result = await h.manager.release({ worktreeId: 'job-fh1-dirty', requireReleaseProofs: true });
    expect(result.status).toBe('swept');
    expect(existsSync(row.path)).toBe(false);
    const snapshot = result.status === 'swept' ? result.snapshot : null;
    expect(snapshot?.ref).toMatch(/^refs\/gru\/preserved\/job-fh1-dirty\//u);
    expect(repo.git(['show', `${snapshot!.ref}:README.md`])).toBe('modified tracked content');
  });

  it('sweeps an UNATTENDED release of a clean lane (intact-positive control)', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-fh1-clean', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-fh1-clean' });
    const result = await h.manager.release({ worktreeId: 'job-fh1-clean', requireReleaseProofs: true });
    expect(result.status).toBe('swept');
    expect(existsSync(row.path)).toBe(false);
  });

  it('keeps the operator path authoritative: no proof flag still sweeps a dirty lane', async () => {
    const h = harness();
    const repo = h.make();
    ledgerJob(h, 'job-fh1-oper', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-fh1-oper' });
    writeFileSync(join(row.path, 'README.md'), 'operator chose to discard this\n');
    const result = await h.manager.release({ worktreeId: 'job-fh1-oper' });
    expect(result.status).toBe('swept');
    // Lossless since #427: the operator's sweep keeps the edit on a ref.
    expect(result.status === 'swept' ? result.snapshot?.files : null).toBe(1);
  });
});

// ------------------------------------------------------------------
// #427: a disk budget release disposes of the lane's branch
// ------------------------------------------------------------------

describe('a disk budget release disposes of the lane\'s branch under the same containment rule, its calls to origin off the event loop (#427)', () => {
  const budgetRelease = (h: Harness, worktreeId: string) =>
    h.manager.release({ worktreeId, requireReleaseProofs: true, onLiveProcess: 'refuse', diskBudget: true });
  const eventsOf = (h: Harness, kind: string) => h.ledger.listEvents({ limit: 500 }).filter((event) => event.kind === kind);
  const recorded = (h: Harness, kind: 'worktree.swept' | 'worktree.reconciled') =>
    eventsOf(h, kind).map((event) => event.payload as { readonly id: string; readonly branch: string }).map(({ id, branch }) => ({ id, branch }));
  const branchList = (repo: FixtureRepo, branch: string) => repo.git(['branch', '--list', branch]);

  async function lane(h: Harness, repo: FixtureRepo, jobId: string) {
    ledgerJob(h, jobId, repo);
    return h.manager.createJobWorktree({ repoPath: repo.path, jobId });
  }
  /** A job lane with one commit of its own. */
  async function committedLane(h: Harness, repo: FixtureRepo, jobId: string) {
    const row = await lane(h, repo, jobId);
    writeFileSync(join(row.path, `${jobId}.txt`), 'lane work\n');
    repo.git(['add', `${jobId}.txt`], row.path);
    repo.git([...GIT_IDENTITY, 'commit', '-m', 'lane work'], row.path);
    return { row, tip: repo.git(['rev-parse', 'HEAD'], row.path) };
  }
  /** Three lanes whose branches local main holds, one for each path a
   * release takes: the lane is there, its tree is gone under a live row (a
   * crash between removal and record), and its row is swept with the branch
   * left. */
  async function onEveryPath(h: Harness, repo: FixtureRepo) {
    const live = await lane(h, repo, 'job-live');
    const gone = await lane(h, repo, 'job-gone');
    const healed = await lane(h, repo, 'job-healed');
    repo.git(['worktree', 'remove', '--force', gone.path]);
    repo.git(['worktree', 'remove', '--force', healed.path]);
    h.ledger.setWorktreeStatus('job-healed', 'swept');
    return { live, gone, healed };
  }
  /** Make every call to origin take `seconds`. */
  function slowOrigin(seconds: number) {
    const shim = installGitShim(`case "$1" in ls-remote|fetch) sleep ${String(seconds)} ;; esac`);
    onTestFinished(shim.restore);
    return () => shim.calls().filter((call) => /^(?:ls-remote|fetch) /u.test(call));
  }

  it('deletes a branch contained in freshly fetched origin state (no ref the host already had holds it), recording "deleted" on worktree.swept', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-budget-merged');
    const { row, tip } = await committedLane(h, repo, 'job-merged');
    repo.git(['push', '--quiet', 'origin', 'HEAD:refs/heads/side'], row.path);
    // Merged into origin's main from another clone: the host has not fetched it.
    const clone = mkdtempSync(join(tmpdir(), 'gru-wt-origin-clone-'));
    onTestFinished(() => rmSync(clone, { recursive: true, force: true }));
    execFileSync('git', ['clone', '--quiet', '--branch', 'main', origin, clone], { stdio: 'ignore' });
    execFileSync('git', ['-C', clone, ...GIT_IDENTITY, 'merge', '--no-ff', '-m', 'merge side', 'origin/side'], { stdio: 'ignore' });
    execFileSync('git', ['-C', clone, 'push', '--quiet', 'origin', 'HEAD:refs/heads/main'], { stdio: 'ignore' });
    expect(() => repo.git(['merge-base', '--is-ancestor', tip, 'refs/remotes/origin/main'])).toThrow();

    expect(await budgetRelease(h, 'job-merged')).toMatchObject({ status: 'swept', branch: 'deleted' });

    expect(branchList(repo, row.branch!)).toBe('');
    expect(recorded(h, 'worktree.swept')).toEqual([{ id: 'job-merged', branch: 'deleted' }]);
  });

  it('retains a branch with commits origin does not have, even while the host\'s stale origin/main still names them: retained-budget, with the reason on the record', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-budget-unmerged');
    const base = repo.head();
    const { row, tip } = await committedLane(h, repo, 'job-unmerged');
    // Pushed to origin's main, then forced away again: only the host's tracking ref still names it.
    repo.git(['push', '--quiet', 'origin', 'HEAD:refs/heads/main'], row.path);
    execFileSync('git', ['-C', origin, 'update-ref', 'refs/heads/main', base], { stdio: 'ignore' });
    expect(repo.git(['rev-parse', 'refs/remotes/origin/main'])).toBe(tip);

    expect(await budgetRelease(h, 'job-unmerged')).toMatchObject({ status: 'swept', branch: 'retained' });

    expect(existsSync(row.path)).toBe(false);
    expect(repo.git(['rev-parse', `refs/heads/${row.branch!}`])).toBe(tip);
    expect(recorded(h, 'worktree.swept')).toEqual([{ id: 'job-unmerged', branch: 'retained-budget' }]);
    expect(eventsOf(h, 'worktree.branch-retained').map((event) => (event.payload as { readonly id: string }).id)).toEqual(['job-unmerged']);
  });

  it('retains the branch when origin does not answer within the fetch bound, even one local main holds, and the lane is swept either way; a release whose proof gets no answer removes nothing', async () => {
    const bound = 2_000;
    const h = harness(false, { fetchTimeoutMs: bound });
    const { repo } = originBacked(h, 'fixture-budget-silent');
    const { live, gone, healed } = await onEveryPath(h, repo);
    const asked = slowOrigin(8);

    const reconciled = await ticking(async () => {
      expect(await budgetRelease(h, 'job-gone')).toMatchObject({ status: 'swept', branch: 'retained' });
      expect(await budgetRelease(h, 'job-healed')).toMatchObject({ status: 'swept', branch: 'retained' });
      await expect(budgetRelease(h, 'job-live')).rejects.toThrow(LaneRemoteTimeoutError);
    });

    // Each asked origin once, gave up at the bound, and held no timer.
    expect(asked()).toEqual(Array.from({ length: 3 }, () => 'ls-remote --symref origin HEAD'));
    expect(reconciled.took).toBeGreaterThanOrEqual(3 * bound - 150);
    expect(reconciled.longest).toBeLessThan(bound);
    for (const row of [live, gone, healed]) expect(branchList(repo, row.branch!), row.id).toContain(row.branch!);
    expect(h.ledger.getWorktree('job-gone')?.status).toBe('swept');
    expect(recorded(h, 'worktree.reconciled')).toEqual([{ id: 'job-gone', branch: 'retained-budget' }]);
    expect(h.ledger.getWorktree('job-live')?.status).toBe('active');
    expect(existsSync(live.path)).toBe(true);
    expect(recorded(h, 'worktree.swept')).toEqual([]);
  });

  it('makes no synchronous origin call on any of its paths: with each call to origin taking 4 s, timers keep firing while the release, the missing-tree reconcile and the swept-row heal each delete a contained branch', async () => {
    const h = harness();
    const { repo } = originBacked(h, 'fixture-budget-slow');
    const rows = await onEveryPath(h, repo);
    const asked = slowOrigin(4);

    for (const row of [rows.live, rows.gone, rows.healed]) {
      const { took, longest } = await ticking(async () => {
        expect(await budgetRelease(h, row.id)).toMatchObject({ status: 'swept', branch: 'deleted' });
      });
      // ls-remote and fetch, 4 s each: a call on the event loop would hold the timer that long.
      expect(took, row.id).toBeGreaterThanOrEqual(7_900);
      expect(longest, row.id).toBeLessThan(3_000);
      expect(branchList(repo, row.branch!), row.id).toBe('');
    }
    // The release asks three times (#707): its proof's ls-remote and fetch,
    // and the fetch that judges the branch just before the removal.
    expect(asked()).toHaveLength(7);
    expect(recorded(h, 'worktree.reconciled')).toEqual([{ id: 'job-gone', branch: 'deleted' }]);
    expect(recorded(h, 'worktree.swept')).toEqual([{ id: 'job-live', branch: 'deleted' }]);
  });

  it('a branch git refuses to delete never fails the release: the lane is swept, the branch kept and recorded retained-budget, with the failure on the record', async () => {
    const h = harness();
    const { repo } = originBacked(h, 'fixture-budget-locked');
    const row = await lane(h, repo, 'job-locked');
    // A stale ref lock: `branch -D` genuinely refuses.
    writeFileSync(join(repo.path, '.git', 'refs', 'heads', 'gru', 'job-locked.lock'), '');

    expect(await budgetRelease(h, 'job-locked')).toMatchObject({ status: 'swept', branch: 'retained' });

    expect(h.ledger.getWorktree('job-locked')?.status).toBe('swept');
    expect(branchList(repo, row.branch!)).toContain(row.branch!);
    expect(recorded(h, 'worktree.swept')).toEqual([{ id: 'job-locked', branch: 'retained-budget' }]);
    expect(eventsOf(h, 'worktree.sweep-tail-failed')).toHaveLength(1);
  });
});

/**
 * #707: every release, not only the disk budget's, keeps git off the event
 * loop: its proof asks origin off the loop (a call past the fetch bound falls
 * back to the local HEAD and keeps the branch), its checks and the branch
 * judgement run off it, each call bounded, and its removal runs off it. From
 * the removal's end to the flip nothing is awaited.
 */
describe('a release keeps git off the event loop, and nothing runs between its removal and its flip (#707)', () => {
  const eventsOf = (h: Harness, kind: string) => h.ledger.listEvents({ limit: 500 }).filter((event) => event.kind === kind);
  const branchList = (repo: FixtureRepo, branch: string) => repo.git(['branch', '--list', branch]);
  async function lane(h: Harness, repo: FixtureRepo, jobId: string) {
    ledgerJob(h, jobId, repo);
    return h.manager.createJobWorktree({ repoPath: repo.path, jobId });
  }
  /** A lane on each path a release takes: there, its tree gone under a live
   * row (a crash between removal and flip), and its row swept with the
   * branch left. Local main holds each branch. */
  async function onEveryPath(h: Harness, repo: FixtureRepo) {
    const live = await lane(h, repo, 'job-live');
    const gone = await lane(h, repo, 'job-gone');
    const healed = await lane(h, repo, 'job-healed');
    repo.git(['worktree', 'remove', '--force', gone.path]);
    repo.git(['worktree', 'remove', '--force', healed.path]);
    h.ledger.setWorktreeStatus('job-healed', 'swept');
    return { live, gone, healed };
  }
  /** A shim whose `case "$*"` arms run before the real git. */
  function shim(arms: string) {
    const installed = installGitShim(`case "$*" in\n${arms}\nesac`);
    onTestFinished(installed.restore);
    return installed;
  }
  const originCalls = (calls: readonly string[]) => calls.filter((call) => /^(?:ls-remote|fetch) /u.test(call));

  it('an ordinary release, the missing-tree reconcile and the swept-row heal ask origin off the event loop: with each call to origin taking 3 s, a timer keeps firing and each contained branch is deleted', async () => {
    const h = harness();
    const { repo } = originBacked(h, 'fixture-707-slow-origin');
    const rows = await onEveryPath(h, repo);
    const git = shim('ls-remote*|fetch*) sleep 3 ;;');

    for (const row of [rows.live, rows.gone, rows.healed]) {
      const { took, longest } = await ticking(async () => {
        expect(await h.manager.release({ worktreeId: row.id })).toMatchObject({ status: 'swept', branch: 'deleted' });
      });
      // At least ls-remote and fetch, 3 s each: on the event loop they would hold the timer that long.
      expect(took, row.id).toBeGreaterThanOrEqual(5_900);
      expect(longest, row.id).toBeLessThan(2_000);
      expect(branchList(repo, row.branch!), row.id).toBe('');
    }
    // The release asks three times (its proof, and the fetch that judges the
    // branch just before the removal); the reconcile and the heal twice.
    expect(originCalls(git.calls())).toHaveLength(7);
    expect(h.ledger.getWorktree('job-live')?.status).toBe('swept');
    expect(h.ledger.getWorktree('job-gone')?.status).toBe('swept');
  });

  it('origin silent past the fetch bound: an ordinary or unattended release falls back to the local HEAD, removes the lane and keeps its branch, even one local main holds; origin is asked once per release', async () => {
    const bound = 1_000;
    const h = harness(false, { fetchTimeoutMs: bound });
    const { repo } = originBacked(h, 'fixture-707-silent');
    const rows = await onEveryPath(h, repo);
    const unattended = await lane(h, repo, 'job-unattended');
    const head = repo.head();
    const git = shim('ls-remote*|fetch*) sleep 6 ;;');

    const { longest } = await ticking(async () => {
      for (const row of [rows.live, rows.gone, rows.healed]) {
        expect(await h.manager.release({ worktreeId: row.id }), row.id).toMatchObject({ status: 'swept', branch: 'retained', freshHead: head });
      }
      expect(await h.manager.release({ worktreeId: unattended.id, requireReleaseProofs: true })).toMatchObject({ status: 'swept', branch: 'retained', freshHead: head });
    });

    expect(longest).toBeLessThan(bound);
    // One call each: once origin was silent, the fetch is not asked to wait again.
    expect(originCalls(git.calls())).toEqual(Array.from({ length: 4 }, () => 'ls-remote --symref origin HEAD'));
    for (const row of [rows.live, rows.gone, rows.healed, unattended]) {
      expect(branchList(repo, row.branch!), row.id).toContain(row.branch!);
      expect(h.ledger.getWorktree(row.id)?.status, row.id).toBe('swept');
    }
    expect(existsSync(rows.live.path)).toBe(false);
    expect(h.logs.filter((log) => log.msg === 'a lane\'s branch is retained: it could not be judged')).toHaveLength(4);
  });

  it('runs each of its checks, the untracked listing, the branch judgement and the removal off the event loop: with each of those git calls taking 2 s, a timer keeps firing', async () => {
    const h = harness();
    const repo = h.make('fixture-707-slow-local');
    const row = await lane(h, repo, 'job-slow-local');
    const git = shim([
      '"rev-parse --git-path MERGE_HEAD"*) sleep 2 ;;',
      '"config --bool --get core.sparseCheckout") sleep 2 ;;',
      '"config --file .gitmodules"*) sleep 2 ;;',
      '"merge-base --is-ancestor"*) sleep 2 ;;',
      '"worktree remove"*) sleep 2 ;;',
      '"status --porcelain -z --untracked-files=all") sleep 2 ;;',
    ].join('\n'));

    const { took, longest } = await ticking(async () => {
      expect(await h.manager.release({ worktreeId: row.id })).toMatchObject({ status: 'swept', branch: 'deleted' });
    });

    const slow = git.calls().filter((call) => /^(?:rev-parse --git-path MERGE_HEAD|config --bool --get core\.sparseCheckout|config --file \.gitmodules|merge-base --is-ancestor|worktree remove|status --porcelain -z --untracked-files=all$)/u.test(call));
    // The operation check three times (before the locks, before the copy,
    // before the removal), the sparse check and the submodule scan twice,
    // the untracked listing, the judgement and the removal once.
    expect(slow.map((call) => call.split(' ').slice(0, 2).join(' ')).sort()).toEqual([
      'config --bool', 'config --bool', 'config --file', 'config --file',
      'merge-base --is-ancestor', 'rev-parse --git-path', 'rev-parse --git-path', 'rev-parse --git-path', 'status --porcelain', 'worktree remove',
    ]);
    expect(took).toBeGreaterThanOrEqual(10 * 2_000 - 200);
    expect(longest).toBeLessThan(1_000);
    expect(branchList(repo, row.branch!)).toBe('');
  });

  it('a read past the local bound: one that judges the branch keeps it and the lane is still removed; a check past it refuses the release by name with the tree retained', async () => {
    const h = harness(false, { localGitTimeoutMs: 1_000 });
    const repo = h.make('fixture-707-local-bound');
    const judged = await lane(h, repo, 'job-judged');
    const checked = await lane(h, repo, 'job-checked');

    const slowJudge = shim('"merge-base --is-ancestor"*) sleep 4 ;;');
    expect(await h.manager.release({ worktreeId: judged.id })).toMatchObject({ status: 'swept', branch: 'retained' });
    slowJudge.restore();
    expect(existsSync(judged.path)).toBe(false);
    expect(branchList(repo, judged.branch!)).toContain(judged.branch!);
    expect(h.logs.find((log) => log.msg === 'a lane\'s branch is retained: it could not be judged')?.fields['reason']).toMatch(/^git merge-base --is-ancestor \S+ refs\/heads\/main did not finish within 1000 ms/u);

    shim('"rev-parse --git-path MERGE_HEAD"*) sleep 4 ;;');
    const refused = await h.manager.release({ worktreeId: checked.id }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(LaneGitTimeoutError);
    expect((refused as LaneGitTimeoutError).message).toMatch(/^sweep refused: git rev-parse --git-path MERGE_HEAD .* did not finish within 1000 ms for .* — the tree is retained/u);
    expect(h.ledger.getWorktree(checked.id)?.status).toBe('active');
    expect(existsSync(checked.path)).toBe(true);
  });

  it('nothing is awaited between the removal and the flip: the branch is deleted and the row flipped before the event loop turns again, for an ordinary and a disk budget release', async () => {
    const order: string[] = [];
    const h = harness(false, { log: (_level, msg) => { if (msg === 'lane tree removed') order.push('removed'); } });
    const repo = h.make('fixture-707-no-gap');
    const ordinary = await lane(h, repo, 'job-ordinary');
    const budget = await lane(h, repo, 'job-budget');
    const flip = h.ledger.setWorktreeStatus.bind(h.ledger);
    vi.spyOn(h.ledger, 'setWorktreeStatus').mockImplementation((id, status, note) => {
      if (status === 'swept') {
        const row = h.ledger.getWorktree(id)!;
        order.push(`flip ${id} (branch ${branchList(repo, row.branch!) === '' ? 'gone' : 'there'})`);
      }
      return flip(id, status, note);
    });
    // One entry per turn of the event loop while the releases run.
    let spinning = true;
    const turn = (): void => {
      order.push('turn');
      if (spinning) setImmediate(turn);
    };
    setImmediate(turn);
    try {
      expect(await h.manager.release({ worktreeId: ordinary.id })).toMatchObject({ status: 'swept', branch: 'deleted' });
      expect(await h.manager.release({ worktreeId: budget.id, requireReleaseProofs: true, onLiveProcess: 'refuse', diskBudget: true })).toMatchObject({ status: 'swept', branch: 'deleted' });
    } finally {
      spinning = false;
    }

    const stretches = order.flatMap((entry, index) => (entry === 'removed' ? [order.slice(index, index + 2)] : []));
    expect(stretches).toEqual([
      ['removed', 'flip job-ordinary (branch gone)'],
      ['removed', 'flip job-budget (branch gone)'],
    ]);
    // The loop did turn while each release waited on git.
    expect(order.indexOf('turn')).toBeLessThan(order.indexOf('removed'));
    expect(order.slice(order.indexOf('flip job-ordinary (branch gone)'), order.lastIndexOf('removed'))).toContain('turn');
  });

  it('while a removal runs, a lane creation in the repository, a second release of the lane and a turn\'s restore wait for it, and then find the row swept', async () => {
    const h = harness();
    const repo = h.make('fixture-707-claims');
    const row = await lane(h, repo, 'job-claimed');
    ledgerJob(h, 'job-next', repo);
    const marker = join(mkdtempSync(join(tmpdir(), 'gru-707-marker-')), 'removing');
    onTestFinished(() => rmSync(dirname(marker), { recursive: true, force: true }));
    shim(`"worktree remove"*) : > '${marker}'; sleep 2 ;;`);
    const order: string[] = [];
    const flip = h.ledger.setWorktreeStatus.bind(h.ledger);
    vi.spyOn(h.ledger, 'setWorktreeStatus').mockImplementation((id, status, note) => {
      if (status === 'swept') order.push(`flip ${id}`);
      return flip(id, status, note);
    });

    const release = h.manager.release({ worktreeId: row.id }).then((result) => { order.push('release'); return result; });
    while (!existsSync(marker)) await new Promise((resolveWait) => setTimeout(resolveWait, 10));
    expect(h.ledger.getWorktree(row.id)?.status).toBe('active');
    const claims = await Promise.all([
      h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-next' }).then((created) => { order.push('creation'); return created; }),
      h.manager.release({ worktreeId: row.id }).then((result) => { order.push('second release'); return result; }),
      h.manager.ensureReady(row.jobId!).then((restored) => { order.push('restore'); return restored; }),
    ]);

    expect(await release).toMatchObject({ status: 'swept', branch: 'deleted' });
    expect(order[0]).toBe('flip job-claimed');
    expect(order.slice(1).sort()).toEqual(['creation', 'release', 'restore', 'second release']);
    const [created, second, restored] = claims;
    expect(created.status).toBe('active');
    expect(second).toMatchObject({ status: 'swept', branch: 'none' });
    expect(restored).toEqual([{ id: row.id, status: 'ready' }]);
  });

  it('a branch whose tip moved after it was judged is kept, and the lane is still removed', async () => {
    const h = harness();
    const repo = h.make('fixture-707-moved');
    const row = await lane(h, repo, 'job-moved');
    const elsewhere = repo.git([...GIT_IDENTITY, 'commit-tree', '-m', 'elsewhere', `${repo.head()}^{tree}`]);
    // Just before the removal, after the judgement: something moves the branch.
    shim(`"worktree remove"*) '${REAL_GIT}' -C '${repo.path}' update-ref 'refs/heads/${row.branch!}' '${elsewhere}' ;;`);

    expect(await h.manager.release({ worktreeId: row.id })).toMatchObject({ status: 'swept', branch: 'retained' });

    expect(existsSync(row.path)).toBe(false);
    expect(repo.git(['rev-parse', `refs/heads/${row.branch!}`])).toBe(elsewhere);
    expect(h.logs.find((log) => log.msg === 'a lane\'s branch is retained: it could not be judged')?.fields['reason']).toBe(`the branch moved from ${row.sha} to ${elsewhere} after it was judged`);
  });

  it('judges the branch on origin as it is just before the removal: a default branch rewritten on origin after the release\'s proof no longer witnesses the lane\'s commits, so the branch is kept', async () => {
    const h = harness();
    const { repo, origin } = originBacked(h, 'fixture-707-rewritten');
    const base = repo.head();
    const tips = new Map<string, string>();
    for (const jobId of ['job-rewritten', 'job-rewritten-budget']) {
      const row = await lane(h, repo, jobId);
      writeFileSync(join(row.path, `${jobId}.txt`), 'lane work\n');
      repo.git(['add', `${jobId}.txt`], row.path);
      repo.git([...GIT_IDENTITY, 'commit', '-m', 'lane work'], row.path);
      tips.set(jobId, repo.git(['rev-parse', 'HEAD'], row.path));
    }
    const rewrite = (jobId: string) => {
      // Merged into origin's main: the proof's fetch sees the lane's commit there.
      repo.git(['push', '--quiet', 'origin', `refs/heads/gru/${jobId}:refs/heads/main`]);
      // While the release handles the lane's processes (after its proof), origin's main is rewritten without it.
      h.enumerator.mockImplementationOnce(() => {
        execFileSync('git', ['-C', origin, 'update-ref', 'refs/heads/main', base], { stdio: 'ignore' });
        return [];
      });
    };

    rewrite('job-rewritten');
    expect(await h.manager.release({ worktreeId: 'job-rewritten' })).toMatchObject({ status: 'swept', branch: 'retained' });
    rewrite('job-rewritten-budget');
    expect(await h.manager.release({ worktreeId: 'job-rewritten-budget', requireReleaseProofs: true, onLiveProcess: 'refuse', diskBudget: true })).toMatchObject({ status: 'swept', branch: 'retained' });

    for (const jobId of tips.keys()) {
      expect(repo.git(['rev-parse', `refs/heads/gru/${jobId}`]), jobId).toBe(tips.get(jobId));
    }
    expect(eventsOf(h, 'worktree.branch-retained').map((event) => (event.payload as { readonly id: string }).id).sort()).toEqual(['job-rewritten', 'job-rewritten-budget']);
  });

  it('the branch delete between the removal and the flip has 2 s in all: past it git is stopped, the branch kept, the failure recorded, and the row still flips', async () => {
    const h = harness();
    const repo = h.make('fixture-707-slow-delete');
    const row = await lane(h, repo, 'job-slow-delete');
    shim('"branch -D"*) sleep 6 >/dev/null 2>&1 </dev/null ;;');

    const started = Date.now();
    expect(await h.manager.release({ worktreeId: row.id })).toMatchObject({ status: 'swept', branch: 'retained' });

    expect(Date.now() - started).toBeLessThan(5_500);
    expect(h.ledger.getWorktree(row.id)?.status).toBe('swept');
    expect(existsSync(row.path)).toBe(false);
    expect(branchList(repo, row.branch!)).toContain(row.branch!);
    expect(eventsOf(h, 'worktree.sweep-tail-failed').map((event) => (event.payload as { readonly error: string }).error)).toEqual([
      `deleting branch ${row.branch!} took more than 2000 ms; git was stopped and the branch kept`,
    ]);
  });
});

/**
 * #707 round 1: a removal cut off part way is finished, never saved again;
 * the branch is judged first and the checks come last, before the listing;
 * a removal that runs long is not silent; git past its bound gets SIGTERM,
 * then SIGKILL; a vanished branch is told by git's exit code.
 */
describe('a release finishes a removal that was cut off, checks last, and says when a removal runs long (#707 round 1)', () => {
  const eventsOf = (h: Harness, kind: string) => h.ledger.listEvents({ limit: 500 }).filter((event) => event.kind === kind);
  const refsOf = (repo: FixtureRepo, laneId: string) => repo.git(['for-each-ref', '--format=%(refname)', `refs/gru/preserved/${laneId}/`]).split('\n').filter((ref) => ref !== '');
  function shim(arms: string) {
    const installed = installGitShim(`case "$*" in\n${arms}\nesac`);
    onTestFinished(installed.restore);
    return installed;
  }
  function marker(name: string): string {
    const dir = mkdtempSync(join(tmpdir(), 'gru-707r1-'));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    return join(dir, name);
  }
  /** A lane with an uncommitted edit of a tracked file and an untracked
   * file, whose first release is cut off during its removal: the git that
   * removes it runs `cut` (what it deleted before it was stopped), then
   * hangs, as when the service stops while it runs. A second manager over
   * the same ledger and folders, which has seen none of it, is the restart. */
  async function cutOff(name: string, cut: (lane: string) => string) {
    const saved: SavedWork[] = [];
    const root = mkdtempSync(join(tmpdir(), 'gru-707r1-root-'));
    const h = harness(false, { root });
    const repo = h.make(name);
    repo.commitFile('plan.md', 'the plan\n');
    ledgerJob(h, 'job-cut', repo);
    const lane = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-cut' });
    writeFileSync(join(lane.path, 'plan.md'), 'the plan, edited in the lane\n');
    writeFileSync(join(lane.path, 'draft.txt'), 'an untracked draft\n');
    const admin = repo.git(['rev-parse', '--absolute-git-dir'], lane.path);
    const hung = marker('git-pid');
    // `exec`: the pid is git's own, and killing it closes the output the first release waits on.
    const installed = shim(`"worktree remove"*) if [ ! -e '${hung}' ]; then ${cut(lane.path)} echo $$ > '${hung}'; exec sleep 600; fi ;;`);
    const first = h.manager.release({ worktreeId: lane.id }).then(() => null, (error: unknown) => error);
    while (!existsSync(hung) || readFileSync(hung, 'utf-8').trim() === '') await new Promise((settle) => setTimeout(settle, 20));
    onTestFinished(async () => {
      try { process.kill(Number(readFileSync(hung, 'utf-8').trim()), 'SIGKILL'); } catch { /* already gone */ }
      await first;
    });
    installed.restore();
    const started = h.ledger.latestEventByPayloadField('worktree.removal-started', 'id', lane.id);
    const record = started?.payload as { readonly snapshot: { readonly ref: string; readonly sha: string } | null; readonly preserved: { readonly destination: string } | null };
    const restarted = new WorktreeManager({ ledger: h.ledger, root, preserveRoot: h.preserveRoot, setupTimeoutMs: 30_000, killGraceMs: 25, enumerateProcesses: () => [], onWorkSaved: (work) => { saved.push(work); }, log: (level, msg, fields) => h.logs.push({ level, msg, fields: fields ?? {} }) });
    return { h, repo, lane, admin, record, restarted, saved };
  }

  it('git stopped part way with the lane\'s .git file still there: the next release finishes the removal and tells the first snapshot and copy, which hold the edit; nothing is saved again', async () => {
    const { h, repo, lane, admin, record, restarted, saved } = await cutOff('fixture-707-cut-git-kept', (path) => `rm -f '${path}/plan.md';`);
    expect(existsSync(join(lane.path, '.git')) && existsSync(admin) && !existsSync(join(lane.path, 'plan.md'))).toBe(true);
    expect(record.snapshot).not.toBeNull();
    expect(record.preserved).not.toBeNull();

    expect(await restarted.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept' });

    expect(existsSync(lane.path) || existsSync(admin)).toBe(false);
    expect(h.ledger.getWorktree(lane.id)?.status).toBe('swept');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ snapshot: { ref: record.snapshot!.ref, sha: record.snapshot!.sha }, preserved: { destination: record.preserved!.destination } });
    expect(repo.git(['show', `${record.snapshot!.ref}:plan.md`])).toBe('the plan, edited in the lane');
    expect(readFileSync(join(record.preserved!.destination, 'draft.txt'), 'utf-8')).toBe('an untracked draft\n');
    expect(refsOf(repo, lane.id)).toEqual([record.snapshot!.ref]);
    expect(readdirSync(join(h.preserveRoot, lane.id))).toHaveLength(1);
    expect(eventsOf(h, 'worktree.sweep-tail-failed').map((event) => (event.payload as { readonly stage?: string }).stage)).toContain('remove');
  });

  it('git stopped part way after it deleted the lane\'s .git file first: the next release finishes it the same way, where every git call in the lane would fail', async () => {
    const { h, repo, lane, admin, record, restarted, saved } = await cutOff('fixture-707-cut-git-first', (path) => `rm -f '${path}/.git' '${path}/plan.md';`);
    expect(!existsSync(join(lane.path, '.git')) && existsSync(admin)).toBe(true);

    expect(await restarted.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept' });

    expect(existsSync(lane.path) || existsSync(admin)).toBe(false);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ snapshot: { ref: record.snapshot!.ref }, preserved: { destination: record.preserved!.destination } });
    expect(repo.git(['show', `${record.snapshot!.ref}:plan.md`])).toBe('the plan, edited in the lane');
    expect(refsOf(repo, lane.id)).toEqual([record.snapshot!.ref]);
    expect(h.ledger.getWorktree(lane.id)?.status).toBe('swept');
  });

  it('a removal on the record as begun that deleted nothing (the tree whole): the next release is an ordinary one, reusing the work that removal rested on', async () => {
    const { h, repo, lane, record, restarted, saved } = await cutOff('fixture-707-cut-whole', () => '');

    expect(await restarted.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept' });

    expect(existsSync(lane.path)).toBe(false);
    expect(saved).toEqual([expect.objectContaining({ snapshot: expect.objectContaining({ ref: record.snapshot!.ref }), preserved: expect.objectContaining({ destination: record.preserved!.destination }) })]);
    expect(refsOf(repo, lane.id)).toEqual([record.snapshot!.ref]);
    expect(eventsOf(h, 'worktree.swept')).toHaveLength(1);
    expect(eventsOf(h, 'worktree.sweep-tail-failed')).toEqual([]);
    expect(h.logs.some((log) => log.msg === 'a lane\'s removal is on the record as begun, but its tree is whole; it is released as usual')).toBe(true);
  });

  it('refuses by name when the records of earlier removals cannot be read while the lane\'s tree and git folder stand: a release then could save a half-removed tree again', async () => {
    const { h, repo, lane, admin, restarted } = await cutOff('fixture-707-unreadable', (path) => `rm -f '${path}/plan.md';`);
    const read = h.ledger.listEventsAfter.bind(h.ledger);
    const down = vi.spyOn(h.ledger, 'listEventsAfter').mockImplementation((seq, opts) => {
      if (opts?.kinds?.includes('worktree.swept') === true) throw new Error('the ledger is down');
      return read(seq, opts);
    });

    await expect(restarted.release({ worktreeId: lane.id })).rejects.toThrow(/the records of earlier removals of .* could not be read \(the ledger is down\), and its tree and git folder stand/u);
    down.mockRestore();

    expect(existsSync(join(lane.path, '.git')) && existsSync(admin)).toBe(true);
    expect(refsOf(repo, lane.id)).toHaveLength(1);
    expect(h.ledger.getWorktree(lane.id)?.status).toBe('active');
  });

  it('a removal that completed, whose closing record could not be written, is told once across a restart: the notice its refusal posted names the work, so the reconcile does not tell it again', async () => {
    const told: SavedWork[] = [];
    const root = mkdtempSync(join(tmpdir(), 'gru-707r1-root-'));
    let recreate: string | null = null;
    let center: NotificationCenter | null = null;
    const h = harness(false, {
      root,
      // As the service does: each telling is a notice whose id names the work.
      onWorkSaved: (work) => { told.push(work); center?.post(sweepWorkNotice(work)); },
      log: (_level, msg) => {
        // Something stands at the lane's path again right after its removal: the residue refusal.
        if (msg === 'lane tree removed' && recreate !== null) {
          mkdirSync(recreate, { recursive: true });
          recreate = null;
        }
      },
    });
    center = new NotificationCenter({ ledger: h.ledger, bus: new EventBus({}) });
    const repo = h.make('fixture-707-closed-unrecorded');
    ledgerJob(h, 'job-closed', repo);
    const lane = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-closed' });
    writeFileSync(join(lane.path, 'README.md'), 'an uncommitted edit\n');
    recreate = lane.path;
    const append = h.ledger.appendCustomEvent.bind(h.ledger);
    const down = vi.spyOn(h.ledger, 'appendCustomEvent').mockImplementation((fields) => {
      if (fields.kind === 'worktree.sweep-tail-failed' && (fields.payload as { readonly stage?: string }).stage === 'verify') throw new Error('the ledger is down');
      return append(fields);
    });
    await expect(h.manager.release({ worktreeId: lane.id })).rejects.toMatchObject({ name: 'LaneResidueError' });
    down.mockRestore();
    expect(told).toHaveLength(1);
    rmSync(lane.path, { recursive: true, force: true });
    const toldAfter: SavedWork[] = [];
    const restarted = new WorktreeManager({ ledger: h.ledger, root, preserveRoot: h.preserveRoot, setupTimeoutMs: 30_000, killGraceMs: 25, enumerateProcesses: () => [], onWorkSaved: (work) => { toldAfter.push(work); }, log: () => {} });

    expect(await restarted.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept' });

    expect(toldAfter).toEqual([]);
    expect(eventsOf(h, 'worktree.reconciled')).toHaveLength(1);
  });

  it('a branch only origin witnessed, moved after it was judged, is kept when it is judged on origin again, though origin holds its new tip too', async () => {
    const h = harness();
    const { repo } = originBacked(h, 'fixture-707-moved-origin');
    const base = repo.head();
    ledgerJob(h, 'job-moved-origin', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-moved-origin' });
    writeFileSync(join(row.path, 'work.txt'), 'lane work\n');
    repo.git(['add', 'work.txt'], row.path);
    repo.git([...GIT_IDENTITY, 'commit', '-m', 'lane work'], row.path);
    const tip = repo.git(['rev-parse', 'HEAD'], row.path);
    // Merged on origin only: origin's default is the one witness of the lane's tip.
    repo.git(['push', '--quiet', 'origin', `refs/heads/${row.branch!}:refs/heads/main`]);
    shim(`"worktree remove"*) '${REAL_GIT}' "$@" && '${REAL_GIT}' -C '${repo.path}' update-ref 'refs/heads/${row.branch!}' '${base}'; exit $? ;;`);

    expect(await h.manager.release({ worktreeId: row.id })).toMatchObject({ status: 'swept', branch: 'retained' });

    expect(repo.git(['rev-parse', `refs/heads/${row.branch!}`])).toBe(base);
    expect(h.logs.find((log) => log.msg === 'a lane\'s branch is retained: it could not be judged')?.fields['reason']).toBe(`the branch moved from ${tip} to ${base} after it was judged`);
  });

  it('git finished the removal and GC stopped before the flip: the next release reconciles the lane and tells the work no notice named', async () => {
    const { h, lane, admin, record, restarted, saved } = await cutOff('fixture-707-finished-unflipped', () => `'${REAL_GIT}' "$@" >/dev/null 2>&1;`);
    expect(existsSync(lane.path) || existsSync(admin)).toBe(false);
    expect(h.ledger.getWorktree(lane.id)?.status).toBe('active');

    expect(await restarted.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept' });

    expect(eventsOf(h, 'worktree.reconciled')).toHaveLength(1);
    expect(saved).toEqual([expect.objectContaining({ snapshot: expect.objectContaining({ ref: record.snapshot!.ref }), preserved: expect.objectContaining({ destination: record.preserved!.destination }) })]);
  });

  it('work done in the lane after its removal was cut off is saved again, and both are told: a changed file and a new one, beside a deletion', async () => {
    const { h, repo, lane, record, restarted, saved } = await cutOff('fixture-707-worked-after', () => '');
    // After the restart the minion goes on: an edit, a new file, a deletion.
    writeFileSync(join(lane.path, 'plan.md'), 'the plan, v2\n');
    writeFileSync(join(lane.path, 'later.txt'), 'written after the cut-off\n');
    rmSync(join(lane.path, 'README.md'));

    expect(await restarted.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept' });

    expect(existsSync(lane.path)).toBe(false);
    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ snapshot: { ref: record.snapshot!.ref }, preserved: { destination: record.preserved!.destination } });
    const again = saved[1]!;
    expect(again.snapshot?.ref).not.toBe(record.snapshot!.ref);
    expect(again.preserved?.destination).not.toBe(record.preserved!.destination);
    expect(repo.git(['show', `${again.snapshot!.ref}:plan.md`])).toBe('the plan, v2');
    expect(readFileSync(join(again.preserved!.destination, 'later.txt'), 'utf-8')).toBe('written after the cut-off\n');
    expect(repo.git(['show', `${record.snapshot!.ref}:plan.md`])).toBe('the plan, edited in the lane');
    expect(h.ledger.getWorktree(lane.id)?.status).toBe('swept');
  });

  it('an untracked file written after a removal was cut off is saved again, though no tracked file changed but by the cut-off\'s deletion', async () => {
    const { lane, record, restarted, saved } = await cutOff('fixture-707-untracked-after', (path) => `rm -f '${path}/plan.md';`);
    writeFileSync(join(lane.path, 'later.txt'), 'written after the cut-off\n');

    expect(await restarted.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept' });

    expect(saved).toHaveLength(2);
    expect(saved[0]).toMatchObject({ snapshot: { ref: record.snapshot!.ref }, preserved: { destination: record.preserved!.destination } });
    expect(readFileSync(join(saved[1]!.preserved!.destination, 'later.txt'), 'utf-8')).toBe('written after the cut-off\n');
  });

  it('a save after a cut-off with a new copy but no tracked change takes its own snapshot ref, so its notice is its own and names the new copy', async () => {
    const { repo, lane, record, restarted, saved } = await cutOff('fixture-707-own-ref', (path) => `rm -f '${path}/draft.txt';`);
    writeFileSync(join(lane.path, 'later.txt'), 'written after the cut-off\n');

    expect(await restarted.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept' });

    expect(saved).toHaveLength(2);
    const again = saved[1]!;
    expect(again.snapshot?.ref).not.toBe(record.snapshot!.ref);
    expect(repo.git(['show', `${again.snapshot!.ref}:plan.md`])).toBe('the plan, edited in the lane');
    expect(readFileSync(join(again.preserved!.destination, 'later.txt'), 'utf-8')).toBe('written after the cut-off\n');
    expect(sweepWorkNotice(again).id).not.toBe(sweepWorkNotice(saved[0]!).id);
  });

  it('records the sweep and tells the saved work before the branch is judged on origin again: a stop during that judgement leaves nothing unnamed, the outcome is its own record, and a restarted release tells nothing again', async () => {
    const told: SavedWork[] = [];
    const root = mkdtempSync(join(tmpdir(), 'gru-707r3-root-'));
    const h = harness(false, { root, onWorkSaved: (work) => { told.push(work); } });
    const { repo } = originBacked(h, 'fixture-707-told-first');
    ledgerJob(h, 'job-told-first', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-told-first' });
    writeFileSync(join(row.path, 'work.txt'), 'lane work\n');
    repo.git(['add', 'work.txt'], row.path);
    repo.git([...GIT_IDENTITY, 'commit', '-m', 'lane work'], row.path);
    // Merged on origin only: the branch is judged on origin again after the flip.
    repo.git(['push', '--quiet', 'origin', `refs/heads/${row.branch!}:refs/heads/main`]);
    writeFileSync(join(row.path, 'README.md'), 'an uncommitted edit\n');
    const armed = marker('armed');
    const held = marker('held');
    const flip = h.ledger.setWorktreeStatus.bind(h.ledger);
    vi.spyOn(h.ledger, 'setWorktreeStatus').mockImplementation((id, status, note) => {
      if (status === 'swept') writeFileSync(armed, '');
      return flip(id, status, note);
    });
    // The second judgement's fetch hangs: the service stops there.
    const installed = shim(`"fetch --no-tags origin"*) if [ -e '${armed}' ]; then echo $$ > '${held}'; exec sleep 600; fi ;;`);
    const first = h.manager.release({ worktreeId: row.id });
    while (!existsSync(held) || readFileSync(held, 'utf-8').trim() === '') await new Promise((settle) => setTimeout(settle, 20));
    const pid = Number(readFileSync(held, 'utf-8').trim());
    onTestFinished(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } });

    expect(h.ledger.getWorktree(row.id)?.status).toBe('swept');
    expect(eventsOf(h, 'worktree.swept').map((event) => event.payload)).toEqual([expect.objectContaining({ branch: 'deleted', branchJudgedAgain: true })]);
    expect(told).toHaveLength(1);
    expect(told[0]?.snapshot?.ref).toMatch(/^refs\/gru\/preserved\//u);

    // The fetch fails: nothing fresh witnesses the branch, so it is kept after all, on its own record and line.
    process.kill(pid, 'SIGKILL');
    expect(await first).toMatchObject({ status: 'swept', branch: 'retained' });
    installed.restore();
    expect(eventsOf(h, 'worktree.branch-settled').map((event) => event.payload)).toEqual([{ id: row.id, name: row.branch, branch: 'retained' }]);
    expect(h.logs.some((log) => log.msg === 'a lane\'s branch is kept after all: judged on origin again before its delete, it was not deleted')).toBe(true);
    const toldAfter: SavedWork[] = [];
    const restarted = new WorktreeManager({ ledger: h.ledger, root, preserveRoot: h.preserveRoot, setupTimeoutMs: 30_000, killGraceMs: 25, enumerateProcesses: () => [], onWorkSaved: (work) => { toldAfter.push(work); }, log: () => {} });
    expect(await restarted.release({ worktreeId: row.id })).toMatchObject({ status: 'swept' });
    expect(toldAfter).toEqual([]);
    expect(told).toHaveLength(1);
  });

  it('lists the lane\'s processes after the branch is judged: a process that started while the judgement waited pauses the release', async () => {
    const h = harness();
    const repo = h.make('fixture-707-listing-last');
    ledgerJob(h, 'job-listed', repo);
    const lane = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-listed' });
    const started = marker('started');
    shim(`"merge-base --is-ancestor"*) : > '${started}' ;;`);
    h.enumerator.mockImplementation((treePath) => (treePath === lane.path && existsSync(started) ? [{ pid: 424242, command: 'claude --print a turn', evidence: 'cwd' }] : []));

    const result = await h.manager.release({ worktreeId: lane.id });

    expect(result).toMatchObject({ status: 'paused', processes: [{ pid: 424242 }] });
    expect(existsSync(lane.path)).toBe(true);
  });

  it('a disk budget release refuses by name when a session in the lane is busy after its listing, which ran off the event loop: a turn may have started its CLI meanwhile', async () => {
    let busy = false;
    const h = harness(false, { laneQuiet: () => !busy });
    const { repo } = originBacked(h, 'fixture-707-busy');
    ledgerJob(h, 'job-busy-turn', repo);
    const lane = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-busy-turn' });
    h.enumerator.mockImplementation(() => { busy = true; return []; });

    await expect(h.manager.release({ worktreeId: lane.id, requireReleaseProofs: true, onLiveProcess: 'refuse', diskBudget: true })).rejects.toBeInstanceOf(LaneSessionBusyError);

    expect(h.ledger.getWorktree(lane.id)?.status).toBe('active');
    expect(existsSync(lane.path)).toBe(true);
    expect(eventsOf(h, 'worktree.removal-started')).toEqual([]);
  });

  it('a removal that runs long is logged when it starts, warned about, told to Gru once with the repository it holds up, and closed when it ends; a later slow removal of the lane has its own row, and a start-up closes the rows the process before left open', async () => {
    const told: { readonly state: string; readonly elapsedMs: number; readonly removal: number }[] = [];
    const h = harness(false, { removalWarnMs: 300, removalNoticeMs: 800, onRemovalSlow: ({ state, elapsedMs, removal }) => { told.push({ state, elapsedMs, removal }); } });
    const repo = h.make('fixture-707-slow-removal');
    ledgerJob(h, 'job-slow-removal', repo);
    const lane = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-slow-removal' });
    shim('"worktree remove"*) sleep 2 ;;');

    expect(await h.manager.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept' });

    const said = h.logs.map((log) => `${log.level} ${log.msg}`);
    const at = (line: string) => said.indexOf(line);
    expect(at('info lane tree removal started')).toBeGreaterThan(-1);
    expect(at('info lane tree removal started')).toBeLessThan(at('warn a lane\'s removal is taking long; the lane and its repository wait for it'));
    expect(at('warn a lane\'s removal is taking long; the lane and its repository wait for it')).toBeLessThan(at('warn a lane\'s removal is still running; Gru is told'));
    expect(at('warn a lane\'s removal is still running; Gru is told')).toBeLessThan(at('info lane tree removed'));
    expect(h.logs.find((log) => log.msg === 'lane tree removal started')?.fields).toMatchObject({ id: lane.id, repo_path: lane.repoPath });
    expect(told.map(({ state }) => state)).toEqual(['running', 'ended']);
    expect(told[0]!.elapsedMs).toBeGreaterThanOrEqual(800);
    const first = h.ledger.latestEventByPayloadField('worktree.removal-started', 'id', lane.id)!.seq;
    expect(told.map(({ removal }) => removal)).toEqual([first, first]);

    // The service posts Gru's row while it runs and closes it when it ends.
    const hooks = laneLifecycleHooks({
      manager: () => null,
      notifications: new NotificationCenter({ ledger: h.ledger, bus: new EventBus({}) }),
      ledger: h.ledger,
      stopSignal: new AbortController().signal,
    });
    const row = h.ledger.getWorktree(lane.id)!;
    const open = (removal: number) => h.ledger.getNotification(slowRemovalNoticeId(lane.id, removal));
    hooks.onRemovalSlow({ worktree: row, elapsedMs: 11 * 60_000, state: 'running', removal: first });
    expect(open(first)).toMatchObject({ title: `Removing lane ${lane.id} has taken 11 minutes, and ${row.repoName} waits for it`, resolvedAt: null });
    expect(open(first)!.detail).toContain(lane.repoPath);
    hooks.onRemovalSlow({ worktree: row, elapsedMs: 12 * 60_000, state: 'ended', removal: first });
    expect(open(first)!.resolvedAt).not.toBeNull();
    // A later removal of the lane that runs long (a retry of one cut off) is told too: its own row.
    hooks.onRemovalSlow({ worktree: row, elapsedMs: 10 * 60_000, state: 'running', removal: first + 7 });
    expect(open(first + 7)?.resolvedAt).toBeNull();
    // The service stopped while it ran: the next start closes the row.
    hooks.closeStoppedRemovalRows();
    expect(open(first + 7)!.resolvedAt).not.toBeNull();
    expect(slowRemovalNotice({ worktree: row, elapsedMs: 11 * 60_000, removal: first }).routing).toBe('action-required');
    const mainSource = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(mainSource).toMatch(/onRemovalSlow: laneHooks\.onRemovalSlow/u);
    expect(mainSource).toMatch(/laneHooks\.closeStoppedRemovalRows\(\);/u);
  });

  it('a removal\'s warning and notice fire by the clock their elapsed time is told by: a timer that wakes a millisecond early waits out the rest, and the notice never says less than its threshold (CI on #777: 799 at 800)', () => {
    // A fake clock whose timers fire only when the test says, with the clock
    // reading whatever the test sets. Node counts a timer in whole
    // milliseconds of its loop's clock and can wake it up to a millisecond
    // before the watch's own clock has reached the delay.
    let now = 0;
    const timers: { readonly ms: number; readonly fire: () => void; cancelled: boolean; fired: boolean }[] = [];
    const clock: RemovalWatchClock = {
      now: () => now,
      setTimer: (fire, ms) => {
        const timer = { ms, fire, cancelled: false, fired: false };
        timers.push(timer);
        return { cancel: () => { timer.cancelled = true; } };
      },
    };
    const pending = () => timers.filter((timer) => !timer.cancelled && !timer.fired);
    const wake = (at: number): void => {
      const [next] = pending();
      if (next === undefined) throw new Error('no timer is armed');
      now = at;
      next.fired = true;
      next.fire();
    };

    for (const started of [1_000, 1_000.4]) {
      timers.length = 0;
      const told: number[] = [];
      now = started;
      afterElapsed(clock, started, 800, (elapsedMs) => told.push(elapsedMs));
      expect(pending().map(({ ms }) => ms)).toEqual([800]);
      // The wake-up comes with 799.x ms passed by the watch's clock.
      wake(started + 799.6);
      expect(told, `started ${started}: not told before its threshold`).toEqual([]);
      expect(pending(), `started ${started}: the rest is waited out`).toHaveLength(1);
      wake(started + 800.2);
      expect(told, `started ${started}: told once, at no less than the threshold`).toEqual([800]);
      expect(pending()).toEqual([]);
    }

    // Cancelled before its threshold (the removal ended): never told, even by a late wake-up.
    timers.length = 0;
    const told: number[] = [];
    now = 5_000;
    const watch = afterElapsed(clock, 5_000, 800, (elapsedMs) => told.push(elapsedMs));
    wake(5_799);
    watch.cancel();
    expect(pending()).toEqual([]);
    expect(told).toEqual([]);
  });

  it('git past its bound gets SIGTERM first, so it can drop its lock files on the way out', async () => {
    const h = harness(false, { localGitTimeoutMs: 1_000 });
    const repo = h.make('fixture-707-sigterm');
    ledgerJob(h, 'job-sigterm', repo);
    const lane = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-sigterm' });
    const told = marker('signal');
    // Short sleeps: a shell runs its trap only once the command it waits on ends.
    shim(`"rev-parse --git-path MERGE_HEAD"*) trap "echo TERM > '${told}'; exit 143" TERM; while :; do sleep 0.1; done ;;`);

    await expect(h.manager.release({ worktreeId: lane.id })).rejects.toBeInstanceOf(LaneGitTimeoutError);

    expect(readFileSync(told, 'utf-8').trim()).toBe('TERM');
    expect(existsSync(lane.path)).toBe(true);
  });

  it('git that ignores SIGTERM gets SIGKILL 2 s later', async () => {
    const h = harness(false, { localGitTimeoutMs: 1_000 });
    const repo = h.make('fixture-707-sigkill');
    ledgerJob(h, 'job-sigkill', repo);
    const lane = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-sigkill' });
    const pidFile = marker('git-pid');
    shim(`"rev-parse --git-path MERGE_HEAD"*) echo $$ > '${pidFile}'; trap "" TERM; while :; do sleep 0.1; done ;;`);
    const alive = (pid: number): boolean => {
      try { process.kill(pid, 0); return true; } catch { return false; }
    };
    onTestFinished(() => {
      const pid = Number(readFileSync(pidFile, 'utf-8').trim());
      if (alive(pid)) process.kill(pid, 'SIGKILL');
    });

    const started = Date.now();
    await expect(h.manager.release({ worktreeId: lane.id })).rejects.toBeInstanceOf(LaneGitTimeoutError);
    const took = Date.now() - started;

    // The bound (1 s), then the 2 s grace, then SIGKILL: git is gone when the release answers.
    expect(took).toBeGreaterThanOrEqual(2_900);
    expect(alive(Number(readFileSync(pidFile, 'utf-8').trim()))).toBe(false);
  });

  it('a branch deleted by someone else before its step is told by git\'s exit code, even from a git that warns on every command', async () => {
    const h = harness();
    const repo = h.make('fixture-707-vanished');
    ledgerJob(h, 'job-vanished', repo);
    const lane = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-vanished' });
    shim([
      // The tree goes first: git refuses to delete a branch a worktree has checked out.
      `"worktree remove"*) '${REAL_GIT}' "$@" && '${REAL_GIT}' -C '${repo.path}' branch -D '${lane.branch!}' >/dev/null; exit $? ;;`,
      '"rev-parse --verify --quiet refs/heads/"*) echo "warning: a setting this git does not know" >&2 ;;',
    ].join('\n'));

    expect(await h.manager.release({ worktreeId: lane.id })).toMatchObject({ status: 'swept', branch: 'deleted' });

    expect(eventsOf(h, 'worktree.sweep-tail-failed')).toEqual([]);
  });
});

/**
 * #534: a worktree process's command line reaches the ledger, an event, a
 * response and a card with its credentials masked, while the raw line stays
 * in memory for the checks that need it. The children are real: a long-lived
 * node whose cwd is in the tree and whose argv, after `--`, carries every
 * credential form the sweep's `ps` listing shows.
 */
const ARGV_SENTINEL = 'Kq7ZmW3xP9tR2vLd8Nc4';
const ARGV_CREDENTIALS: readonly string[] = [
  '-H', `Authorization: Bearer ${ARGV_SENTINEL}`,
  '-H', `PRIVATE-TOKEN: ${ARGV_SENTINEL}`,
  `--token=${ARGV_SENTINEL}`,
  '--token', ARGV_SENTINEL,
  '-u', `user:${ARGV_SENTINEL}`,
  // A child's argv keeps the quote; the bare `-u` value runs to whitespace.
  '-u', `deploy:it's-${ARGV_SENTINEL}`,
  '-H', `Authorization: token ${ARGV_SENTINEL}`,
  `https://user:${ARGV_SENTINEL}@host/x`,
];
const argvChildren: ChildProcess[] = [];
afterEach(() => {
  for (const child of argvChildren.splice(0)) {
    try { child.kill('SIGKILL'); } catch { /* reaped by the release */ }
  }
});

/** A long-lived child with `args` after `--`, and none of the lane variables
 * a suite run inside a GC lane inherited. */
function argvChild(cwd: string | undefined, args: readonly string[]): ChildProcess {
  const env = { ...process.env };
  delete env['GRU_LANE_TOKEN'];
  delete env['GRU_LANE_JOB'];
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', '--', ...args], {
    ...(cwd !== undefined ? { cwd } : {}),
    stdio: 'ignore',
    env,
  });
  argvChildren.push(child);
  return child;
}

async function listedBy(path: string, pid: number): Promise<TreeProcess> {
  let found: TreeProcess | undefined;
  await vi.waitFor(() => {
    found = psEnumerator(path).find((proc) => proc.pid === pid);
    expect(found).toBeDefined();
  }, { timeout: 5_000 });
  return found!;
}

function expectMasked(where: string, text: string | undefined): void {
  expect(text, where).toBeDefined();
  expect(text, where).not.toContain(ARGV_SENTINEL);
  expect(text, where).toContain(REDACTION_PLACEHOLDER);
}

it('redacts argv credentials in every recorded and returned process command', async () => {
  const h = harness(true);
  const repo = h.make();
  ledgerJob(h, 'job-argv', repo);
  const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-argv' });
  const child = argvChild(row.path, ARGV_CREDENTIALS);
  const pid = child.pid!;
  // The listing is raw: every form carries the sentinel in memory.
  expect((await listedBy(row.path, pid)).command).toContain(ARGV_SENTINEL);

  const paused = await h.manager.release({ worktreeId: 'job-argv' });
  expect(paused.status).toBe('paused');
  expect(() => process.kill(pid, 0)).not.toThrow();
  if (paused.status !== 'paused') return;

  expectMasked('the release() paused result', paused.processes.find((proc) => proc.pid === pid)?.command);
  expectMasked('the worktree_processes row', h.ledger.listWorktreeProcesses('job-argv').find((proc) => proc.pid === pid)?.command);
  const event = h.ledger.listEvents({ limit: 200 }).find((candidate) => candidate.kind === 'worktree.paused');
  const eventProcesses = (event?.payload as { processes?: readonly { pid: number; command: string }[] }).processes ?? [];
  expectMasked('the worktree.paused event payload', eventProcesses.find((proc) => proc.pid === pid)?.command);
  const details = h.pauses.flatMap((pause) => pause.details).filter((detail) => detail.pid === pid);
  expect(details).toHaveLength(1);
  for (const detail of details) expectMasked('a details[].command handed to onSweepPaused', detail.command);
  for (const handed of h.pauses.flatMap((pause) => pause.processes).filter((proc) => proc.pid === pid)) {
    expectMasked('a processes[].command handed to onSweepPaused', handed.command);
  }

  // Each credential form is masked, and nothing else the pause wrote or
  // returned carries the sentinel: not the result, not any event, not a row.
  const written = JSON.stringify([
    paused, h.pauses, h.ledger.listEvents({ limit: 500 }), h.ledger.listWorktreeProcesses('job-argv'),
    h.ledgerDb.handle.prepare('SELECT * FROM worktree_processes').all(),
  ]);
  expect(written).not.toContain(ARGV_SENTINEL);
  expect(JSON.stringify(h.logs)).not.toContain(ARGV_SENTINEL);
  // A release nobody answers refuses by name, and the error's processes carry no credential either.
  const refused = await h.manager.release({ worktreeId: 'job-argv', onLiveProcess: 'refuse' }).then(() => null, (thrown: unknown) => thrown);
  expect(refused).toBeInstanceOf(LaneLiveProcessError);
  expectMasked('LaneLiveProcessError.processes', (refused as LaneLiveProcessError).processes.find((proc) => proc.pid === pid)?.command);
  expect(JSON.stringify([(refused as LaneLiveProcessError).processes, (refused as LaneLiveProcessError).message])).not.toContain(ARGV_SENTINEL);
  // What was masked is only the credential: the executable, the flags and the host stay.
  const recorded = h.ledger.listWorktreeProcesses('job-argv').find((proc) => proc.pid === pid)!.command;
  for (const kept of [process.execPath, '-H', 'Authorization: Bearer', '--', 'host/x']) expect(recorded).toContain(kept);
});

it('redacts argv credentials: a raw live row from before the redaction is asked about again, not killed, and recorded redacted', async () => {
  const h = harness(true);
  const repo = h.make();
  ledgerJob(h, 'job-argv-old', repo);
  const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-argv-old' });
  const child = argvChild(row.path, ARGV_CREDENTIALS);
  const pid = child.pid!;
  const raw = (await listedBy(row.path, pid)).command;
  expect(raw).toContain(ARGV_SENTINEL);
  // The state an earlier build left: the lane paused, the process's row live with its raw command line.
  h.ledger.setWorktreeStatus('job-argv-old', 'paused', 'sweep paused: an earlier build recorded the raw line');
  h.ledgerDb.handle.prepare(`INSERT INTO worktree_processes (worktree_id, pid, command, evidence, state, first_seen, last_seen)
    VALUES ('job-argv-old', ?, ?, 'argv', 'live', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`).run(pid, raw);
  expect(h.ledger.listWorktreeProcesses('job-argv-old').find((proc) => proc.pid === pid)?.command).toBe(raw);

  const again = await h.manager.release({ worktreeId: 'job-argv-old', confirmKill: true, confirmKillPids: [pid] });
  expect(again.status).toBe('paused');
  expect(() => process.kill(pid, 0)).not.toThrow();
  expect(h.ledger.listEvents({ limit: 200 }).some((event) => event.kind === 'worktree.kill-confirmed')).toBe(false);
  const replaced = h.ledger.listWorktreeProcesses('job-argv-old').find((proc) => proc.pid === pid);
  expect(replaced).toMatchObject({ state: 'live' });
  expectMasked('the replaced row', replaced?.command);
  expect(JSON.stringify(h.ledgerDb.handle.prepare('SELECT * FROM worktree_processes').all())).not.toContain(ARGV_SENTINEL);

  // That ask is the one the owner answers: the recorded, masked pause is confirmed.
  const answered = await h.manager.release({ worktreeId: 'job-argv-old', confirmKill: true, confirmKillPids: [pid] });
  expect(answered.status).toBe('swept');
  expect(child.kill(0)).toBe(false);
});

describe('#534: raw in memory, masked on the way out', () => {
  it('A5: a recorded pause is still confirmed: the acknowledged pid is killed, though its recorded command is masked', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-argv-ack', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-argv-ack' });
    const child = argvChild(row.path, ARGV_CREDENTIALS);
    const pid = child.pid!;
    await listedBy(row.path, pid);

    expect((await h.manager.release({ worktreeId: 'job-argv-ack' })).status).toBe('paused');
    expect(h.ledger.listWorktreeProcesses('job-argv-ack').find((proc) => proc.pid === pid)).toMatchObject({ state: 'live' });
    const confirmed = await h.manager.release({ worktreeId: 'job-argv-ack', confirmKill: true, confirmKillPids: [pid] });
    expect(confirmed.status).toBe('swept');
    expect(h.ledger.listEvents({ limit: 200 }).find((event) => event.kind === 'worktree.kill-confirmed')?.payload).toMatchObject({ pids: [pid] });
    expect(h.ledger.listWorktreeProcesses('job-argv-ack').find((proc) => proc.pid === pid)).toMatchObject({ state: 'killed' });
    expect(child.kill(0)).toBe(false);
    expect(existsSync(row.path)).toBe(false);
  });

  it('A7: a process tied to the tree by a path in its argv that also carries --token is still matched by argv, and a token in its raw argv still names it', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-argv-match', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-argv-match' });
    const session = 'session-9b1d4c7e-argv-534';
    // Unique to this test: `naming` reads the whole system listing, and heavy files run in parallel workers whose
    // children carry the shared sentinel.
    const secret = `A7x${process.pid}y${Date.now().toString(36)}z`;
    // Its cwd is outside the tree: only the path in argv ties it to the lane.
    const child = argvChild(undefined, [row.path, `--token=${secret}`, session]);
    const pid = child.pid!;
    const matched = await listedBy(row.path, pid);
    expect(matched.evidence).toBe('argv');
    expect(matched.command).toContain(secret);

    const table = await processTableAsync({ onCwdError: (error) => { throw error; }, listCwds: async () => new Map([[pid, tmpdir()]]) });
    expect(table.naming(session)).toEqual([expect.objectContaining({ pid, evidence: 'argv', command: expect.stringContaining(secret) })]);
    expect(table.naming(secret).map((proc) => proc.pid)).toEqual([pid]);
    expect(table.rootedIn(row.path).find((proc) => proc.pid === pid)).toMatchObject({ evidence: 'argv', command: expect.stringContaining(secret) });
  });

  it('A8: the real lane-token read still reads the credential-bearing process, so its provenance is its credential-free twin\'s', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-argv-twins', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-argv-twins' });
    const credentialed = argvChild(row.path, ARGV_CREDENTIALS).pid!;
    const twin = argvChild(row.path, ['no', 'credentials', 'here']).pid!;
    await listedBy(row.path, credentialed);
    await listedBy(row.path, twin);

    expect((await h.manager.release({ worktreeId: 'job-argv-twins' })).status).toBe('paused');
    const details = h.pauses[0]!.details;
    const credentialedDetail = details.find((detail) => detail.pid === credentialed);
    const twinDetail = details.find((detail) => detail.pid === twin);
    expect(credentialedDetail).toBeDefined();
    expect(twinDetail).toBeDefined();
    expect(credentialedDetail!.provenance).toBe(twinDetail!.provenance);
    // Where GC can read a process's environment it did read it: a mask that
    // broke the macOS `ps -E` match would read `unreadable` here.
    if (process.platform === 'darwin' || process.platform === 'linux') expect(credentialedDetail!.provenance).toBe('no-token');
    expect(credentialedDetail!.name).toBe(twinDetail!.name);
  });
});

it('masks argv credentials in a later paused result (survivors and newcomers)', async () => {
  // The mask is applied once, in `release()`, over returns the first pause
  // never reaches: a process that survives the acknowledged kill, and one
  // that arrived after the pause. Both are exercised here with a credential.
  const h = harness();
  const repo = h.make();
  ledgerJob(h, 'job-argv-later', repo);
  await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-argv-later' });
  const credential = `curl -H 'Authorization: Bearer ${ARGV_SENTINEL}' --token ${ARGV_SENTINEL} https://host/x`;
  const attested = { pid: 880001, command: credential, evidence: 'argv' as const };
  const newcomer = { pid: 880002, command: `node server.js --token ${ARGV_SENTINEL}`, evidence: 'argv' as const };

  h.enumerator.mockReturnValue([attested]);
  expect((await h.manager.release({ worktreeId: 'job-argv-later' })).status).toBe('paused');

  // It survives both signals (the OS-failure shape): the second result is a
  // paused one the first pause never produced.
  const kill = vi.spyOn(process, 'kill').mockImplementation((() => true) as typeof process.kill);
  try {
    const survived = await h.manager.release({ worktreeId: 'job-argv-later', confirmKill: true });
    expect(survived.status).toBe('paused');
    if (survived.status !== 'paused') return;
    expect(survived.note).toMatch(/survived the acknowledged kill/);
    expectMasked('the survivor paused result', survived.processes.find((proc) => proc.pid === attested.pid)?.command);
  } finally {
    kill.mockRestore();
  }

  // The acknowledged pid leaves (an ESRCH for the fabricated pid: no real
  // process is ever signalled by this fixture), and a credential-bearing
  // newcomer is asked about on its own.
  h.enumerator.mockReturnValue([attested, newcomer]);
  const later = await (async () => {
    const gone = vi.spyOn(process, 'kill').mockImplementation((() => {
      const error = new Error('kill ESRCH') as NodeJS.ErrnoException;
      error.code = 'ESRCH';
      throw error;
    }) as typeof process.kill);
    try {
      return await h.manager.release({ worktreeId: 'job-argv-later', confirmKill: true });
    } finally {
      gone.mockRestore();
    }
  })();
  expect(later.status).toBe('paused');
  if (later.status !== 'paused') return;
  expect(later.note).toMatch(/the acknowledged kill did not cover/);
  expectMasked('the newcomer paused result', later.processes.find((proc) => proc.pid === newcomer.pid)?.command);

  // Each later pause's callback, event payload and row are masked too.
  const survivorPause = h.pauses[1]!;
  const newcomerPause = h.pauses[2]!;
  expectMasked('a survivor details[].command', survivorPause.details.find((detail) => detail.pid === attested.pid)?.command);
  expectMasked('a survivor processes[].command', survivorPause.processes.find((proc) => proc.pid === attested.pid)?.command);
  expectMasked('a newcomer details[].command', newcomerPause.details.find((detail) => detail.pid === newcomer.pid)?.command);
  expectMasked('a newcomer processes[].command', newcomerPause.processes.find((proc) => proc.pid === newcomer.pid)?.command);
  const events = h.ledger.listEvents({ limit: 500 });
  for (const pause of [survivorPause, newcomerPause]) {
    const event = events.find((candidate) => candidate.kind === 'worktree.paused'
      && (candidate.payload as { pause_id?: string }).pause_id === pause.pauseId);
    const processes = (event?.payload as { processes?: readonly { pid: number; command: string }[] } | undefined)?.processes ?? [];
    expect(processes.length, pause.pauseId).toBeGreaterThan(0);
    for (const proc of processes) expectMasked('a later worktree.paused payload', proc.command);
  }
  expectMasked('the newcomer row', h.ledger.listWorktreeProcesses('job-argv-later').find((proc) => proc.pid === newcomer.pid)?.command);
  expect(JSON.stringify([h.pauses.slice(1), events, h.ledger.listWorktreeProcesses('job-argv-later')])).not.toContain(ARGV_SENTINEL);
});

describe('#534 R1: a process is the recorded one by the digest of its raw command line, never its masked text', () => {
  const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
  const ANOTHER_SECRET = 'Zx5Hn2Bv8Qd4Wm7Lt3Pc';

  it('an answer recorded for another credential under the same masked command asks again and kills nothing', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-argv-swap', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-argv-swap' });
    const pid = argvChild(row.path, ARGV_CREDENTIALS).pid!;
    const raw = (await listedBy(row.path, pid)).command;
    expect((await h.manager.release({ worktreeId: 'job-argv-swap' })).status).toBe('paused');
    const asked = h.ledger.listWorktreeProcesses('job-argv-swap').find((proc) => proc.pid === pid)!;
    expect(asked.commandSha256).toBe(sha256(raw));

    // The pid as the answer's owner saw it: the same command with another
    // credential, which masks to exactly the text the live process masks to.
    const other = raw.split(ARGV_SENTINEL).join(ANOTHER_SECRET);
    expect(other).not.toBe(raw);
    expect(redactCredentials(other)).toBe(asked.command);
    h.ledger.recordWorktreeProcesses({ worktreeId: 'job-argv-swap', state: 'live', processes: [{ pid, command: other, evidence: 'argv' }] });
    const stale = h.ledger.listWorktreeProcesses('job-argv-swap').find((proc) => proc.pid === pid)!;
    expect(stale.command).toBe(asked.command);
    expect(stale.commandSha256).toBe(sha256(other));

    const again = await h.manager.release({ worktreeId: 'job-argv-swap', confirmKill: true, confirmKillPids: [pid] });
    expect(again.status).toBe('paused');
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(h.ledger.listEvents({ limit: 300 }).some((event) => event.kind === 'worktree.kill-confirmed')).toBe(false);
    // The fresh pause replaced the row with the live process's own digest, and that ask is the one an answer confirms.
    expect(h.ledger.listWorktreeProcesses('job-argv-swap').find((proc) => proc.pid === pid)).toMatchObject({ state: 'live', commandSha256: sha256(raw) });
    const answered = await h.manager.release({ worktreeId: 'job-argv-swap', confirmKill: true, confirmKillPids: [pid] });
    expect(answered.status).toBe('swept');
    expect(h.ledger.listWorktreeProcesses('job-argv-swap').find((proc) => proc.pid === pid)).toMatchObject({ state: 'killed', commandSha256: sha256(raw) });
  });

  it('a live row recorded without a digest is asked about again even when its masked text matches', async () => {
    const h = harness(true);
    const repo = h.make();
    ledgerJob(h, 'job-argv-nodigest', repo);
    const row = await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-argv-nodigest' });
    const pid = argvChild(row.path, ARGV_CREDENTIALS).pid!;
    const raw = (await listedBy(row.path, pid)).command;
    // A row written before the digest existed: paused, live, the masked line, no identity.
    h.ledger.setWorktreeStatus('job-argv-nodigest', 'paused', 'sweep paused: a row from before the digest');
    h.ledgerDb.handle.prepare(`INSERT INTO worktree_processes (worktree_id, pid, command, evidence, state, first_seen, last_seen)
      VALUES ('job-argv-nodigest', ?, ?, 'argv', 'live', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`).run(pid, redactCredentials(raw));
    expect(h.ledger.listWorktreeProcesses('job-argv-nodigest').find((proc) => proc.pid === pid)?.commandSha256).toBeNull();

    const again = await h.manager.release({ worktreeId: 'job-argv-nodigest', confirmKill: true, confirmKillPids: [pid] });
    expect(again.status).toBe('paused');
    expect(() => process.kill(pid, 0)).not.toThrow();
    expect(h.ledger.listEvents({ limit: 300 }).some((event) => event.kind === 'worktree.kill-confirmed')).toBe(false);
    expect(h.ledger.listWorktreeProcesses('job-argv-nodigest').find((proc) => proc.pid === pid)).toMatchObject({ state: 'live', commandSha256: sha256(raw) });

    // The happy path: the same raw command, recorded by the pause, is confirmed.
    const answered = await h.manager.release({ worktreeId: 'job-argv-nodigest', confirmKill: true, confirmKillPids: [pid] });
    expect(answered.status).toBe('swept');
    expect(h.ledger.listEvents({ limit: 300 }).find((event) => event.kind === 'worktree.kill-confirmed')?.payload).toMatchObject({ pids: [pid] });
  });
});

describe('worktree process rows recorded before the digest', () => {
  it('the sweep re-records a masked registry row that has no digest without masking its text a second time', async () => {
    const h = harness(); // injected enumerator returns []: the tracked pid is no longer rooted in the lane
    const repo = h.make();
    ledgerJob(h, 'job-argv-stale-mask', repo);
    await h.manager.createJobWorktree({ repoPath: repo.path, jobId: 'job-argv-stale-mask' });
    const outsider = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
    try {
      // A registry row written before the digest existed: its line is already masked, and the
      // placeholder is glued to `;`, so a second masking pass would rewrite the recorded text.
      const recorded = 'cli --token [REDACTED];echo done';
      h.ledgerDb.handle.prepare(`INSERT INTO worktree_processes (worktree_id, pid, command, evidence, state, first_seen, last_seen)
        VALUES ('job-argv-stale-mask', ?, ?, 'registry', 'live', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`).run(outsider.pid as number, recorded);
      const swept = await h.manager.release({ worktreeId: 'job-argv-stale-mask' });
      expect(swept.status).toBe('swept');
      // The stale row is reconciled to its end, and its audit text is the text it was recorded with.
      expect(h.ledger.listWorktreeProcesses('job-argv-stale-mask').find((proc) => proc.pid === outsider.pid))
        .toMatchObject({ state: 'killed', command: recorded, commandSha256: null });
      expect(outsider.kill(0)).toBe(true);
    } finally {
      try {
        outsider.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }
  });
});