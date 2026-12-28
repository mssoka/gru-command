import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { PUBLIC_REVIEW_EXECUTABLE_PATHS } from '../src/runtime/review-executable-paths.js';
import { reviewRuntimeVersion } from '../src/runtime/review-build-identity.js';
import { createHash } from 'node:crypto';

/**
 * tools/prune-stale-dist.mjs contract. `tsc` never deletes outputs of a
 * removed source, and `gru roll` rebuilds the deploy clone in place
 * (no clean), so a deleted module's dist/*.js survived every roll until the
 * Perkins runtime fingerprint refused it as "an unproven executable path"
 * (owner incident 2026-10-07: dist/dispatch/perkins-review/hybrid.js). The
 * build must prune exactly those orphans — never a live output, never a
 * build-written extra, never through a symlink — and fail loud without dist/.
 */

const repoRoot = resolve(import.meta.dirname, '..');
const TOOL = join(repoRoot, 'tools', 'prune-stale-dist.mjs');

const created: string[] = [];

afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixtureRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-prune-stale-dist-'));
  created.push(dir);
  return dir;
}

function touch(root: string, path: string): void {
  const full = join(root, path);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, `// ${path}\n`);
}

function runTool(root: string) {
  return spawnSync(process.execPath, [TOOL, root], { encoding: 'utf-8' });
}

describe('prune-stale-dist', () => {
  it('audits every live compiler output name in the finite runtime catalog', () => {
    const outputs = readdirSync(join(repoRoot, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((path) => path.endsWith('.ts') && !path.endsWith('.d.ts'))
      .map((path) => `dist/${path.slice(0, -3)}.js`);
    const unaudited = outputs.filter((path) => !PUBLIC_REVIEW_EXECUTABLE_PATHS.has(path));
    expect(unaudited).toEqual([]);
  });
  it('catalogs exactly the live handoff executable and includes its bytes in identity while refusing unknown paths (contained B)', () => {
    expect(PUBLIC_REVIEW_EXECUTABLE_PATHS.has('dist/worktrees/handoff.js')).toBe(true);
    expect(PUBLIC_REVIEW_EXECUTABLE_PATHS.has('dist/dispatch/gitlab-conflict.js')).toBe(true);
    // GH270's handoff path plus main's supervision and scheduled-verification
    // helpers. PR312 adds the managed-names and runtime repository helpers;
    // PR289 the publication-evidence module; #382 its shared git-env module
    // (dist/git-env.js); #379/#380 the shared one-line error text
    // (dist/property/error-text.js); #364/#367 the shared line-safe escape
    // (dist/dispatch/line-safe.js); #424 the Claude directive permission
    // channel (dist/runtime/claude-directive.js); #427 the six onboarding
    // modules (dist/onboarding/*.js), then the onboarding proof
    // (dist/onboarding/proof.js), the shared credential redaction it
    // and the Perkins publication use (dist/redaction.js), and the proof
    // record its one reader lives in, which the ledger reads too
    // (dist/onboarding/proof-record.js); #429 the intake breakdown and
    // slicing modules (dist/intake/breakdown.js, dist/intake/slicing.js);
    // then lane slimming's shared reclaim checks (dist/worktrees/reclaim.js)
    // and the report-lane slimmer (dist/worktrees/slimming.js); #427 PR 2b
    // expiry and the moved-repository follow-through
    // (dist/maintenance/expiry.js, dist/maintenance/repo-moves.js) and
    // gru-service reset (dist/cli/reset.js) and its lock name, which the
    // ledger reads without loading SQLite (dist/ledger/reset-lock.js); #427
    // PR 3 the disk view, budget and floor (dist/maintenance/disk.js);
    // #351 the board's raid counts (dist/vector/board.js); #444 the
    // verdict-publication-identity prerequisite check
    // (dist/dispatch/verdict-publication-identity.js); #453 the durable
    // creation receipt the worktree manager writes before its ref
    // transaction (dist/worktrees/creation-intent.js); #446 the
    // default-branch CI alert (dist/repos/default-branch-ci.js); #455 the job
    // execution stop that proves (or refuses to claim) producer cessation
    // (dist/dispatch/job-stop.js); #463 the `gru` operator subcommands
    // (dist/cli/operator.js); #464 the review-owner dead-host proof
    // (dist/runtime/review-host-exit.js); #480 the GitLab overview transport
    // (dist/repos/gitlab-overview.js); #486 lane provenance and the paused
    // sweep's card and its follow-through (dist/worktrees/lane-provenance.js,
    // dist/worktrees/sweep-card.js, dist/worktrees/sweep-decisions.js); #494
    // the service boot's [env] step (dist/service-environment.js); #505
    // Nefario's briefing review (dist/briefing-review/*.js); the guarded
    // pre-bootstrap dependency patch reader
    // (dist/worktrees/prebootstrap-patch.js); and #523 the canceled-request
    // closeout (dist/dispatch/canceled-request-closeout.js and its ledger
    // persistence, dist/ledger/closeouts.js); #519 the GitLab merge-request
    // read behind a native round's CI evidence
    // (dist/dispatch/perkins-review/gitlab-mr-read.js); #568 the GitLab
    // merge-request signal poll that reads beside the GitHub one
    // (dist/dispatch/gitlab-poll.js); and #569 the shared OS
    // suspend evidence the supervisor's clock-gap classification and the
    // admission probe both read (dist/runtime/suspend-evidence.js); #560 the
    // interrupted-dispatch reconciler (dist/dispatch/interrupted-dispatch.js);
    // and the event-loop stall watchdog with its worker-thread entry
    // (dist/supervision/loop-stall-watchdog.js and -worker.js).
    // #521 replaced the installed
    // part with the pi 1.4 closure (pi-coding-agent and pi-ai 1.4.0 with
    // their pi-agent-core, pi-mcp, pi-codemode, pi-tui and pi-telemetry
    // packages): 151 catalogued names (142 of them ship executable files; the
    // rest are peers, optionals and type-only packages), from which the 0.85.1
    // shrinkwrap's esbuild, clipboard and AWS-crypto trees are gone.
    // PR media (docs/PR-MEDIA.md) added its store, HTTP surface and
    // publisher (dist/media/{store,server,publisher}.js), then GC's camera:
    // the capture globs, the shot list, the runner, its director and the
    // agent-browser adapter (dist/media/{capture-paths,shot-list,camera,
    // director,web-adapter}.js).
    // The thread capture a jammed libuv pool triggers
    // (dist/supervision/thread-capture.js), then #618's resume-transcript
    // guard (dist/runtime/session-tree.js).
    // #635's deterministic review checks: the verify-scope lint
    // (dist/verify/scope-lint.js) and the PR-body evidence checks
    // (dist/review-inputs/pr-evidence.js), then the new-defaults step for
    // existing configs (dist/config-defaults.js).
    // The FOR YOU withdrawal rules (dist/notifications/withdrawal.js).
    // The ledger copy taken before a migration (dist/ledger/migration-copy.js).
    // A job's own verify scopes (dist/verify/job-scopes.js, #665).
    // The pool-freeze watchdog and self-restart (dist/supervision/pool-freeze.js).
    // Asynchronous review requests (dist/dispatch/review-request.js, #678).
    // Job tokens (dist/job-token.js, #678).
    // The delivered-branch GitLab reader (dist/dispatch/gitlab-delivered-pr.js).
    // GitLab conflict eligibility is part of the installed executable identity.
    // The Plan room's decision board rules (dist/plans/board.js, #745).
    // The Plan room's storage and routes (dist/ledger/plans.js,
    // dist/plans/server.js, #693), then the planner's turns
    // (dist/plans/planner.js), then the Blueprint document
    // (dist/plans/blueprint-doc.js). Then what the machine was doing around
    // an event-loop stall (dist/supervision/stall-context.js, #705), a
    // lane's wait for its reviews and CI (dist/dispatch/review-wait.js, #704),
    // and the build plan's waves, words and holds (dist/plans/build-plan.js,
    // #693), then the owner's approval of a build: each heist's slice of the
    // plan and the hand-off to intake (dist/plans/build-slice.js,
    // dist/plans/build-handoff.js, #693), and the shape of a heist's status
    // the build view gives (dist/plans/build-status-types.js, #693); the
    // rules the route and the Plan page share (dist/plans/build-rules.js,
    // #693); and that status read from the records
    // (dist/plans/build-status.js, dist/plans/build-status-reader.js, #693).
    // Then the owner's notes on the Blueprint (dist/plans/notes.js, #693),
    // the running process's managed repositories (dist/repos/registry.js,
    // #693), GC's one write to managed_repos
    // (dist/config-managed-repos.js, #693), a plan's new repository
    // (dist/plans/new-repo.js, #693), and a heist's report that its plan
    // can't be built as written (dist/plans/plan-conflict.js, #693 phase 6),
    // Margo's reading of it (dist/plans/conflict-reader.js) and the resume
    // directive (dist/plans/conflict-resume.js). And automatic merging of
    // low-risk pull requests (dist/dispatch/auto-merge.js and its classifier
    // dist/dispatch/low-risk.js, #702). Then merging code Perkins passed in
    // a "reviewed" repository: its classifier
    // (dist/dispatch/reviewed-change.js) and its stops, Undo and main-branch
    // watch (dist/dispatch/reviewed-merge.js, #712). Then Challenge's runs
    // and findings (dist/plans/challenge.js) and its readers
    // (dist/plans/helpers.js, #693); and the Plan room's pictures: Margo's
    // drawings, read and written by GC (dist/plans/drawing.js, its type
    // widths dist/plans/drawing-type.js), what a plan holds
    // (dist/plans/pictures.js) and where its files are kept
    // (dist/plans/picture-store.js, #693). Then Research's page reader
    // (dist/plans/fetch-page.js) and Research's rules and checks
    // (dist/plans/research.js, #693), and Research filming with GC's camera
    // (dist/plans/film.js, dist/plans/film-runner.js, #722), and game-dev
    // mode and task-profile resolution (dist/game-dev.js) and its node-free
    // profile names shared with the web build (dist/plans/profile-names.js) and
    // its pure resolved-profile shapes (dist/task-profiles.js, #744), then the
    // game test checklist, renderer, PR section, evidence actions, gate and
    // mode seam (dist/game/*.js, #746). Then the Break Room's daily lesson
    // pick (dist/lessons/daily.js, #752). Then the Break Room's daily card,
    // its writer and its cache (dist/lessons/daily-card*.js). Silas's
    // never-wired action tool is gone (dist/dispatch/silas-model-action.js).
    // Jev, the outside decision provider, is gone (dist/decisions/{backtest,
    // cli,credentials,enforce,provider,runtime,shadow}.js and
    // dist/decisions/cases/*.js).
    // Its config section went with it (dist/decisions/{config-template,profile}.js).
    // What Jev left in the decisions folder moved to
    // dist/notifications/retired-provider-incidents.js, dist/redaction.js,
    // dist/supervision/failure-class.js, dist/supervision/guidance.js (part 4
    // of its removal). Then the "no checks at the head" read for FOR YOU's
    // ready row (dist/dispatch/head-checks.js). Then what a chat message
    // about a FOR YOU row reads (dist/chat/about.js). Then Gru's "How it
    // works" drawing, which that resolver reads (dist/explainers/explainer-doc.js),
    // and its routes (dist/explainers/server.js). Then the owner's MERGE on a
    // ready row (dist/dispatch/owner-merge.js).
    expect(PUBLIC_REVIEW_EXECUTABLE_PATHS.has('dist/dispatch/gitlab-delivered-pr.js')).toBe(true);
    // The primary-lane preservation predicate is live review-runtime code.
    expect(PUBLIC_REVIEW_EXECUTABLE_PATHS.has('dist/worktrees/release-protection.js')).toBe(true);
    expect(PUBLIC_REVIEW_EXECUTABLE_PATHS.has('dist/ledger/plans.js')).toBe(true);
    expect(PUBLIC_REVIEW_EXECUTABLE_PATHS.has('dist/plans/server.js')).toBe(true);
    expect(PUBLIC_REVIEW_EXECUTABLE_PATHS.size).toBe(5370);
    expect(createHash('sha256').update(`${[...PUBLIC_REVIEW_EXECUTABLE_PATHS].sort().join('\n')}\n`).digest('hex'))
      .toBe('3f70bf456a444132ab9b20b47264bf6316cfc660e2ec1c8ff433e1d78a3b4de5');
    const root = fixtureRoot();
    touch(root, 'src/worktrees/handoff.ts'); touch(root, 'dist/worktrees/handoff.js');
    touch(root, 'src/worktrees/release-protection.ts'); touch(root, 'dist/worktrees/release-protection.js');
    touch(root, 'src/dispatch/gitlab-conflict.ts'); touch(root, 'dist/dispatch/gitlab-conflict.js');
    writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '1.0.0', dependencies: {} }));
    writeFileSync(join(root, 'dist/review-dependency-identity.json'), JSON.stringify({ schemaVersion: 1, dependencySha256: 'a'.repeat(64) }));
    const pruned = runTool(root);
    expect(pruned.status, pruned.stderr).toBe(0); expect(existsSync(join(root, 'dist/worktrees/handoff.js'))).toBe(true);
    const original = reviewRuntimeVersion(root);
    writeFileSync(join(root, 'dist/worktrees/handoff.js'), '// changed handoff executable\n');
    const changed = reviewRuntimeVersion(root); expect(changed).not.toBe(original);
    writeFileSync(join(root, 'dist/dispatch/gitlab-conflict.js'), '// changed conflict executable\n');
    const conflictChanged = reviewRuntimeVersion(root); expect(conflictChanged).not.toBe(changed);
    writeFileSync(join(root, 'dist/worktrees/release-protection.js'), '// changed release guard\n');
    const guardChanged = reviewRuntimeVersion(root); expect(guardChanged).not.toBe(conflictChanged);
    touch(root, 'dist/worktrees/unregistered-handoff.js');
    expect(() => reviewRuntimeVersion(root)).toThrow(/unproven executable path/);
    rmSync(join(root, 'dist/worktrees/unregistered-handoff.js'));
    expect(reviewRuntimeVersion(root)).toBe(guardChanged);
  });
  it('removes every tsc output whose source is gone, and the directories it empties', () => {
    const root = fixtureRoot();
    touch(root, 'src/main.ts');
    for (const output of ['main.js', 'main.js.map', 'main.d.ts']) touch(root, `dist/${output}`);
    for (const output of ['hybrid.js', 'hybrid.js.map', 'hybrid.d.ts']) {
      touch(root, `dist/dispatch/perkins-review/${output}`);
    }
    touch(root, 'dist/retired/old.js');

    const result = runTool(root);

    expect(result.status, result.stderr).toBe(0);
    for (const output of ['hybrid.js', 'hybrid.js.map', 'hybrid.d.ts']) {
      expect(existsSync(join(root, 'dist/dispatch/perkins-review', output))).toBe(false);
      expect(result.stdout).toContain(
        `removed dist/dispatch/perkins-review/${output} (src/dispatch/perkins-review/hybrid.ts no longer exists)`,
      );
    }
    expect(existsSync(join(root, 'dist/dispatch'))).toBe(false);
    expect(existsSync(join(root, 'dist/retired'))).toBe(false);
    expect(result.stdout).toContain('removed 4 stale output(s)');
  });

  it('keeps live outputs and the files the build writes itself', () => {
    const root = fixtureRoot();
    touch(root, 'src/runtime/review-build-identity.ts');
    touch(root, 'src/runtime/review-mcp-server.mjs');
    const kept = [
      'dist/runtime/review-build-identity.js',
      'dist/runtime/review-build-identity.js.map',
      'dist/runtime/review-build-identity.d.ts',
      'dist/runtime/review-mcp-server.mjs',
      'dist/build-rev.json',
      'dist/review-dependency-identity.json',
    ];
    for (const path of kept) touch(root, path);

    const result = runTool(root);

    expect(result.status, result.stderr).toBe(0);
    for (const path of kept) expect(existsSync(join(root, path)), path).toBe(true);
    expect(result.stdout).toBe('');
  });

  it('never follows or removes a symlink inside dist', () => {
    const root = fixtureRoot();
    const outside = fixtureRoot();
    touch(outside, 'victim.js');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'dist'), { recursive: true });
    symlinkSync(outside, join(root, 'dist', 'linked-dir'), 'dir');
    symlinkSync(join(outside, 'victim.js'), join(root, 'dist', 'linked.js'));

    const result = runTool(root);

    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(join(outside, 'victim.js'))).toBe(true);
    expect(existsSync(join(root, 'dist', 'linked-dir'))).toBe(true);
    expect(existsSync(join(root, 'dist', 'linked.js'))).toBe(true);
  });

  it('fails loud when dist or src is missing', () => {
    const noDist = fixtureRoot();
    mkdirSync(join(noDist, 'src'));
    const distResult = runTool(noDist);
    expect(distResult.status).toBe(1);
    expect(distResult.stderr).toContain('is not a directory — run tsc before pruning');

    const noSrc = fixtureRoot();
    touch(noSrc, 'dist/main.js');
    const srcResult = runTool(noSrc);
    expect(srcResult.status).toBe(1);
    expect(srcResult.stderr).toContain('refusing to prune without sources');
    expect(existsSync(join(noSrc, 'dist/main.js'))).toBe(true);
  });

  it('runs in the build right after tsc, before any step that reads dist', () => {
    const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf-8')) as {
      scripts: Record<string, string>;
    };
    const steps = pkg.scripts.build!.split(' && ');
    expect(steps[0]).toBe('tsc');
    expect(steps[1]).toBe('node tools/prune-stale-dist.mjs .');
  });
});
