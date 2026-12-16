import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { freezeReviewInputs, type FrozenReview } from '../src/dispatch/perkins-review/artifacts.js';
import { deltaSince, integrationSince, parseRawChanges, rawChanges } from '../src/dispatch/perkins-review/convergence.js';
import { loadPerkinsPolicy } from '../src/dispatch/perkins-review/policy.js';
import { frozenPathDiff, PerkinsWholeReview, priorRevisionSelectedPaths } from '../src/dispatch/perkins-review/whole.js';
import { captureFallbackInput } from '../src/dispatch/perkins.js';
import { bindReviewDelta, gitReviewSourcePreflight } from '../src/dispatch/review-source.js';
import { fakeWholeSpawner, groundedFinding } from './helpers/perkins-whole-double.js';

/**
 * What a reviewer is shown of a change is computed by `git diff`, and git
 * reads settings GC does not control: the machine's config, the repository's
 * config, and tracked files the change itself can edit (`.gitmodules`,
 * `.gitattributes`). Each case below sets one such setting and requires the
 * changed-path lists and the frozen diff to stay exactly what default git
 * prints: a later round's delta paths (review-source), and native review's
 * changed-file list and frozen diff (perkins-review/artifacts).
 */

// CI runners have no git identity; fixture commits name one explicitly.
const IDENTITY = ['-c', 'user.name=Fixture Tests', '-c', 'user.email=tests@example.invalid'];
const POINTER_ONE = '1111111111111111111111111111111111111111';
const POINTER_TWO = '2222222222222222222222222222222222222222';
const JOB = 'job-diff-settings';

const dirs: string[] = [];
let globalConfig = '';
let rounds = 0;

function temp(prefix: string): string {
  const path = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push(path);
  return path;
}

beforeEach(() => {
  // Only the settings a case sets are in effect: no system or developer
  // config, and none of the service-environment overrides.
  globalConfig = join(temp('gru-diff-settings-home-'), 'gitconfig');
  writeFileSync(globalConfig, '');
  vi.stubEnv('GIT_CONFIG_GLOBAL', globalConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  for (const name of ['GIT_CONFIG_PARAMETERS', 'GIT_CONFIG_COUNT', 'GIT_DIFF_OPTS', 'GIT_EXTERNAL_DIFF']) vi.stubEnv(name, undefined);
});

afterEach(() => {
  vi.unstubAllEnvs();
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface Repo {
  readonly path: string;
  readonly git: (args: readonly string[]) => string;
  readonly write: (relative: string, content: string | Buffer) => void;
  /** Stage the whole tree (plus `lib` at `pointer`, when given) and commit. */
  readonly commit: (message: string, pointer?: string) => string;
}

function repo(): Repo {
  const path = temp('gru-diff-settings-');
  const git = (args: readonly string[]): string =>
    execFileSync('git', ['-C', path, ...IDENTITY, ...args], { encoding: 'utf8', env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
  const write = (relative: string, content: string | Buffer): void => {
    mkdirSync(dirname(join(path, relative)), { recursive: true });
    writeFileSync(join(path, relative), content);
  };
  const commit = (message: string, pointer?: string): string => {
    git(['add', '-A']);
    if (pointer !== undefined) {
      // A submodule nobody cloned: an empty directory at a gitlink path.
      mkdirSync(join(path, 'lib'), { recursive: true });
      git(['update-index', '--add', '--cacheinfo', `160000,${pointer},lib`]);
    }
    git(['commit', '-q', '--allow-empty', '-m', message]);
    return git(['rev-parse', 'HEAD']).trim();
  };
  git(['-c', 'init.defaultBranch=main', 'init', '-q']);
  return { path, git, write, commit };
}

const GITMODULES = '[submodule "lib"]\n\tpath = lib\n\turl = ./lib-origin\n';
const GITMODULES_IGNORED = `${GITMODULES}\tignore = all\n`;

/** Native review's frozen inputs for `base..target`, frozen from a clean
 * checkout of the target, as production freezes them. */
function freeze(r: Repo, base: string, target: string): { readonly changedFiles: readonly string[]; readonly diff: string } {
  r.git(['checkout', '-q', '--detach', target]);
  rounds += 1;
  const frozen = freezeReviewInputs({
    roundId: `diff-settings-${String(rounds)}`, repoPath: r.path, artifactRoot: temp('gru-diff-settings-round-'),
    baseRef: base, targetRef: target, noSpec: true,
  });
  return { changedFiles: frozen.changedFiles, diff: frozen.diff };
}

/** The paths a later round's brief lists for `base..target`. */
function deltaPaths(r: Repo, base: string, target: string): readonly string[] {
  const binding = gitReviewSourcePreflight({ jobId: JOB, repoPath: r.path, targetSha: target, targetBase: base });
  return bindReviewDelta(JOB, binding, { round: 2, lastReviewedSha: base, priorFindings: [], kind: 'round', outsideReviewed: [] }).deltaPaths;
}

/** A change that edits a.txt and moves the `lib` submodule pointer. */
function movedPointer(baseModules = GITMODULES, targetModules = baseModules): { readonly r: Repo; readonly base: string; readonly target: string } {
  const r = repo();
  r.write('a.txt', 'one\n');
  r.write('.gitmodules', baseModules);
  const base = r.commit('base', POINTER_ONE);
  r.write('a.txt', 'two\n');
  r.write('.gitmodules', targetModules);
  const target = r.commit('move the pointer', POINTER_TWO);
  return { r, base, target };
}

const POINTER_HUNK = `diff --git a/lib b/lib\nindex 1111111..2222222 160000\n--- a/lib\n+++ b/lib\n@@ -1 +1 @@\n-Subproject commit ${POINTER_ONE}\n+Subproject commit ${POINTER_TWO}\n`;

/** Freeze once with no setting, apply `configure`, freeze again: the two must
 * be byte-identical. Returns the unconfigured result for case assertions. */
function frozenIgnores(r: Repo, base: string, target: string, configure: () => void): { readonly changedFiles: readonly string[]; readonly diff: string } {
  const plain = freeze(r, base, target);
  configure();
  const configured = freeze(r, base, target);
  expect(configured.changedFiles).toEqual(plain.changedFiles);
  expect(configured.diff).toBe(plain.diff);
  return plain;
}

describe('a moved submodule pointer is always shown to a reviewer', () => {
  it('is in a later round\'s delta paths when repository or global config sets diff.ignoreSubmodules=all', () => {
    const { r, base, target } = movedPointer();
    r.git(['config', 'diff.ignoreSubmodules', 'all']);
    expect(deltaPaths(r, base, target)).toEqual(['a.txt', 'lib']);
    r.git(['config', '--unset', 'diff.ignoreSubmodules']);
    r.git(['config', '--file', globalConfig, 'diff.ignoreSubmodules', 'all']);
    expect(deltaPaths(r, base, target)).toEqual(['a.txt', 'lib']);
  });

  it('is in a later round\'s delta paths when .gitmodules says ignore = all and the git dir names its work tree', () => {
    // A submodule checkout's own git dir carries core.worktree: git run in
    // that git dir then reads the checkout's .gitmodules.
    const { r, base, target } = movedPointer(GITMODULES_IGNORED);
    r.git(['checkout', '-q', '--detach', target]);
    r.git(['config', 'core.worktree', r.path]);
    expect(deltaPaths(r, base, target)).toEqual(['a.txt', 'lib']);
  });

  it('is in native review\'s changed files and frozen diff when repository or global config sets diff.ignoreSubmodules=all', () => {
    const { r, base, target } = movedPointer();
    r.git(['config', 'diff.ignoreSubmodules', 'all']);
    const local = freeze(r, base, target);
    expect(local.changedFiles).toEqual(['a.txt', 'lib']);
    expect(local.diff).toContain(POINTER_HUNK);
    r.git(['config', '--unset', 'diff.ignoreSubmodules']);
    r.git(['config', '--file', globalConfig, 'diff.ignoreSubmodules', 'all']);
    const global = freeze(r, base, target);
    expect(global.changedFiles).toEqual(['a.txt', 'lib']);
    expect(global.diff).toContain(POINTER_HUNK);
  });

  it('is in native review\'s changed files and frozen diff when the change itself sets ignore = all in .gitmodules', () => {
    const { r, base, target } = movedPointer(GITMODULES, GITMODULES_IGNORED);
    const frozen = freeze(r, base, target);
    expect(frozen.changedFiles).toEqual(['.gitmodules', 'a.txt', 'lib']);
    expect(frozen.diff).toContain(POINTER_HUNK);
  });

  it('keeps its Subproject commit lines when diff.submodule asks for a log or an inline diff', () => {
    const { r, base, target } = movedPointer();
    for (const format of ['log', 'diff']) {
      r.git(['config', 'diff.submodule', format]);
      const frozen = freeze(r, base, target);
      expect(frozen.diff, format).toContain(POINTER_HUNK);
      expect(frozen.diff, format).not.toContain('Submodule lib');
    }
  });
});

describe('the frozen diff and its changed files ignore every other setting that rewrites them', () => {
  it('lists files in path order whatever diff.orderFile says', () => {
    const r = repo();
    r.write('a.txt', 'a\n');
    r.write('z.txt', 'z\n');
    const base = r.commit('base');
    r.write('a.txt', 'a2\n');
    r.write('z.txt', 'z2\n');
    const target = r.commit('change');
    const order = join(temp('gru-diff-settings-order-'), 'order');
    writeFileSync(order, 'z.txt\n');
    const plain = frozenIgnores(r, base, target, () => r.git(['config', 'diff.orderFile', order]));
    expect(plain.changedFiles).toEqual(['a.txt', 'z.txt']);
    expect(plain.diff.indexOf('diff --git a/a.txt')).toBeLessThan(plain.diff.indexOf('diff --git a/z.txt'));
  });

  it('reports the same renames whatever diff.renameLimit says', () => {
    const r = repo();
    const body = (n: number): string => Array.from({ length: 40 }, (_, line) => `file ${String(n)} line ${String(line)}\n`).join('');
    for (const n of [1, 2, 3]) r.write(`old${String(n)}.txt`, body(n));
    const base = r.commit('base');
    for (const n of [1, 2, 3]) {
      r.git(['mv', `old${String(n)}.txt`, `new${String(n)}.txt`]);
      r.write(`new${String(n)}.txt`, `${body(n)}one more line\n`);
    }
    const target = r.commit('rename with edits');
    const plain = frozenIgnores(r, base, target, () => r.git(['config', 'diff.renameLimit', '1']));
    expect(plain.changedFiles).toEqual(['new1.txt', 'new2.txt', 'new3.txt']);
    expect(plain.diff).toContain('rename from old1.txt\nrename to new1.txt\n');
  });

  it('shows the committed bytes, not a text conversion an attribute selects', () => {
    const r = repo();
    r.write('.gitattributes', '*.txt diff=shout\n');
    r.write('note.txt', 'quiet before\n');
    const base = r.commit('base');
    r.write('note.txt', 'quiet after\n');
    const target = r.commit('change');
    const plain = frozenIgnores(r, base, target, () => r.git(['config', 'diff.shout.textconv', 'sed s/quiet/LOUD/']));
    expect(plain.diff).toContain('-quiet before\n+quiet after\n');
  });

  it('shows text as text whatever core.bigFileThreshold says', () => {
    const r = repo();
    r.write('note.txt', 'old line\n');
    const base = r.commit('base');
    r.write('note.txt', 'new line\n');
    const target = r.commit('change');
    const plain = frozenIgnores(r, base, target, () => r.git(['config', 'core.bigFileThreshold', '1']));
    expect(plain.diff).toContain('-old line\n+new line\n');
    expect(plain.diff).not.toContain('Binary files');
  });

  it('keeps three lines of context when the service environment carries GIT_DIFF_OPTS', () => {
    const r = repo();
    const lines = (changed: string): string => Array.from({ length: 30 }, (_, n) => (n === 14 ? changed : `line ${String(n + 1)}`)).join('\n') + '\n';
    r.write('long.txt', lines('line 15'));
    const base = r.commit('base');
    r.write('long.txt', lines('LINE 15'));
    const target = r.commit('change');
    const plain = frozenIgnores(r, base, target, () => vi.stubEnv('GIT_DIFF_OPTS', '--unified=10'));
    expect(plain.diff).toContain('@@ -12,7 +12,7 @@');
  });

  it('places hunks as the default algorithm does whatever diff.algorithm says', () => {
    const r = repo();
    r.write('frob.c', [
      '#include <stdio.h>', '', '// Frobs foo heartily', 'int frobnitz(int foo)', '{', '    int i;', '    for(i = 0; i < 10; i++)', '    {',
      '        printf("Your answer is: ");', '        printf("%d\\n", foo);', '    }', '}', '', 'int fact(int n)', '{', '    if(n > 1)', '    {',
      '        return fact(n-1) * n;', '    }', '    return 1;', '}', '', 'int main(int argc, char **argv)', '{', '    frobnitz(fact(10));', '}', '',
    ].join('\n'));
    const base = r.commit('base');
    r.write('frob.c', [
      '#include <stdio.h>', '', 'int fib(int n)', '{', '    if(n > 2)', '    {', '        return fib(n-1) + fib(n-2);', '    }', '    return 1;', '}', '',
      '// Frobs foo heartily', 'int frobnitz(int foo)', '{', '    int i;', '    for(i = 0; i < 10; i++)', '    {', '        printf("%d\\n", foo);', '    }', '}', '',
      'int main(int argc, char **argv)', '{', '    frobnitz(fib(10));', '}', '',
    ].join('\n'));
    const target = r.commit('change');
    const plain = freeze(r, base, target);
    for (const algorithm of ['patience', 'histogram']) {
      r.git(['config', 'diff.algorithm', algorithm]);
      expect(freeze(r, base, target).diff, algorithm).toBe(plain.diff);
    }
  });

  it('places hunks with the indent heuristic whatever diff.indentHeuristic says', () => {
    const r = repo();
    r.write('spaces.txt', '1\n2\na\n\nb\n3\n4\n');
    const base = r.commit('base');
    r.write('spaces.txt', '1\n2\na\n\nb\na\n\nb\n3\n4\n');
    const target = r.commit('change');
    const plain = frozenIgnores(r, base, target, () => r.git(['config', 'diff.indentHeuristic', 'false']));
    expect(plain.diff).toContain('@@ -2,6 +2,9 @@\n 2\n a\n \n+b\n+a\n+\n b\n');
  });

  it('keeps separate hunks separate whatever diff.interHunkContext says', () => {
    const r = repo();
    const lines = (five: string, fifteen: string): string =>
      Array.from({ length: 30 }, (_, n) => (n === 4 ? five : n === 14 ? fifteen : `line ${String(n + 1)}`)).join('\n') + '\n';
    r.write('long.txt', lines('line 5', 'line 15'));
    const base = r.commit('base');
    r.write('long.txt', lines('LINE 5', 'LINE 15'));
    const target = r.commit('change');
    const plain = frozenIgnores(r, base, target, () => r.git(['config', 'diff.interHunkContext', '10']));
    expect(plain.diff.match(/^@@ /gmu)).toHaveLength(2);
  });

  it('writes a/ and b/ path prefixes whatever diff.noprefix, diff.mnemonicPrefix, diff.srcPrefix or diff.dstPrefix say', () => {
    const r = repo();
    r.write('note.txt', 'old\n');
    const base = r.commit('base');
    r.write('note.txt', 'new\n');
    const target = r.commit('change');
    const plain = freeze(r, base, target);
    expect(plain.diff).toContain('diff --git a/note.txt b/note.txt\n');
    const cases: readonly (readonly (readonly [string, string])[])[] = [
      [['diff.noprefix', 'true']], [['diff.mnemonicPrefix', 'true']], [['diff.srcPrefix', 'src/'], ['diff.dstPrefix', 'dst/']],
    ];
    for (const settings of cases) {
      for (const [key, value] of settings) r.git(['config', key, value]);
      expect(freeze(r, base, target).diff, JSON.stringify(settings)).toBe(plain.diff);
      for (const [key] of settings) r.git(['config', '--unset', key]);
    }
  });

  it('keeps the space before a blank context line whatever diff.suppressBlankEmpty says', () => {
    const r = repo();
    r.write('blank.txt', 'x\n\ny\n\nz\n');
    const base = r.commit('base');
    r.write('blank.txt', 'x\n\nY\n\nz\n');
    const target = r.commit('change');
    const plain = frozenIgnores(r, base, target, () => r.git(['config', 'diff.suppressBlankEmpty', 'true']));
    expect(plain.diff).toContain(' x\n \n-y\n+Y\n \n z\n');
  });

  it('quotes a non-ASCII path in diff headers whatever core.quotePath says', () => {
    const r = repo();
    r.write('café.txt', 'old\n');
    const base = r.commit('base');
    r.write('café.txt', 'new\n');
    const target = r.commit('change');
    const plain = frozenIgnores(r, base, target, () => r.git(['config', 'core.quotePath', 'false']));
    expect(plain.diff).toContain('diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\n');
    expect(plain.changedFiles).toEqual(['café.txt']);
  });

  it('abbreviates index lines as default git does whatever core.abbrev says', () => {
    const r = repo();
    r.write('note.txt', 'old\n');
    const base = r.commit('base');
    r.write('note.txt', 'new\n');
    const target = r.commit('change');
    const plain = frozenIgnores(r, base, target, () => r.git(['config', 'core.abbrev', '12']));
    expect(plain.diff).toMatch(/^index [0-9a-f]{7}\.\.[0-9a-f]{7} 100644$/mu);
  });
});

describe('with default git settings nothing a reviewer is given changes', () => {
  it('each changed-path list and the frozen diff are byte-identical to the calls before the settings were pinned', () => {
    const r = repo();
    r.write('.gitmodules', GITMODULES);
    r.write('keep.txt', Array.from({ length: 20 }, (_, n) => `keep ${String(n)}`).join('\n') + '\n');
    r.write('copy-source.txt', Array.from({ length: 20 }, (_, n) => `copied ${String(n)}`).join('\n') + '\n');
    r.write('move-me.txt', Array.from({ length: 20 }, (_, n) => `moved ${String(n)}`).join('\n') + '\n');
    r.write('gone.txt', 'deleted\n');
    r.write('blank.txt', 'x\n\ny\n\nz\n');
    r.write('tool.sh', '#!/bin/sh\necho hi\n');
    r.write('image.bin', Buffer.from([0, 1, 2, 3, 0, 255]));
    r.write('café.txt', 'old\n');
    const base = r.commit('base', POINTER_ONE);
    r.write('keep.txt', Array.from({ length: 20 }, (_, n) => (n === 10 ? 'KEEP 10' : `keep ${String(n)}`)).join('\n') + '\n');
    r.write('copy-source.txt', Array.from({ length: 20 }, (_, n) => (n === 0 ? 'COPIED 0' : `copied ${String(n)}`)).join('\n') + '\n');
    r.write('copy.txt', Array.from({ length: 20 }, (_, n) => `copied ${String(n)}`).join('\n') + '\n');
    r.git(['mv', 'move-me.txt', 'moved.txt']);
    r.git(['rm', '-q', 'gone.txt']);
    r.write('blank.txt', 'x\n\nY\n\nz\n');
    chmodSync(join(r.path, 'tool.sh'), 0o755);
    r.write('image.bin', Buffer.from([0, 1, 2, 4, 0, 255]));
    r.write('café.txt', 'new\n');
    r.write('added/new.txt', 'new file\n');
    const target = r.commit('change', POINTER_TWO);

    // The argv each call used before this change, run directly.
    const store = realpathSync(r.git(['rev-parse', '--path-format=absolute', '--git-common-dir']).trim());
    const before = (cwd: string, args: readonly string[]): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });
    const oldDelta = before(store, ['diff', '--name-only', '--no-renames', '-z', base, target]).split('\0').filter(Boolean).sort();
    const oldChanged = before(r.path, ['diff', '--no-ext-diff', '--no-color', '--find-renames', '--name-only', '-z', base, target, '--']).split('\0').filter(Boolean);
    const oldDiff = before(r.path, ['diff', '--no-ext-diff', '--no-color', '--find-renames', '--find-copies', '--unified=3', base, target, '--']);

    expect(deltaPaths(r, base, target)).toEqual(oldDelta);
    const frozen = freeze(r, base, target);
    expect(frozen.changedFiles).toEqual(oldChanged);
    expect(frozen.diff).toBe(oldDiff);
    // The fixture exercises what the pins touch: renames and copies, a
    // pointer, a mode change, a binary file, a quoted path, blank context.
    expect(oldChanged).toEqual(['added/new.txt', 'blank.txt', 'café.txt', 'copy-source.txt', 'copy.txt', 'gone.txt', 'image.bin', 'keep.txt', 'lib', 'moved.txt', 'tool.sh']);
    expect(oldDiff).toContain(POINTER_HUNK);
    expect(oldDiff).toContain('rename from move-me.txt\n');
    expect(oldDiff).toContain('copy from copy-source.txt\n');
    expect(oldDiff).toContain('old mode 100644\nnew mode 100755\n');
    expect(oldDiff).toContain('Binary files a/image.bin and b/image.bin differ\n');
    expect(oldDiff).toContain('"a/caf\\303\\251.txt"');
    expect(oldDiff).toContain(' x\n \n-y\n+Y\n \n z\n');
  });
});

/** The two settings that drop a moved pointer: repository config, and a
 * `.gitmodules` `ignore = all` the change itself sets (checked out). */
const POINTER_HIDERS: readonly { readonly name: string; readonly targetModules: string; readonly configure: (r: Repo) => void }[] = [
  { name: 'diff.ignoreSubmodules=all', targetModules: GITMODULES, configure: (r) => r.git(['config', 'diff.ignoreSubmodules', 'all']) },
  { name: '.gitmodules ignore = all', targetModules: GITMODULES_IGNORED, configure: () => undefined },
];

/** A later round of a pointer move: the frozen target is checked out on the
 * review branch, as a native round freezes it. */
function laterRound(targetModules: string): { readonly r: Repo; readonly base: string; readonly prior: string; readonly target: string } {
  const r = repo();
  r.write('a.txt', 'one\n');
  r.write('.gitmodules', GITMODULES);
  const base = r.commit('base', POINTER_ONE);
  r.git(['checkout', '-q', '-b', 'feature/later']);
  r.write('a.txt', 'two\n');
  const prior = r.commit('reviewed head', POINTER_ONE);
  r.write('.gitmodules', targetModules);
  const target = r.commit('move the pointer', POINTER_TWO);
  return { r, base, prior, target };
}

/** Run a second-round native review whose lead reads the prior revision of
 * `path` and may submit `finding`. */
async function secondRound(r: Repo, base: string, prior: string, target: string, path: string, finding?: ReturnType<typeof groundedFinding>) {
  rounds += 1;
  const root = temp('gru-diff-settings-prior-');
  const priorFile = join(root, 'prior.json');
  writeFileSync(priorFile, JSON.stringify({
    schemaVersion: 3, architecture: 'perkins-whole-pr', canonicalVerdict: 'READY TO MERGE', complete: true, headMoved: false,
    findings: [], frozen: { targetSha: prior, diffBaseSha: base },
  }));
  const frozen: FrozenReview = freezeReviewInputs({
    roundId: `diff-settings-${String(rounds)}`, repoPath: r.path, artifactRoot: root,
    baseRef: base, targetRef: target, movementRef: 'feature/later', spec: 'move the pointer',
  });
  const seen: {
    list: { readonly changes: readonly { readonly newPath: string | null }[] } | null;
    selected: { readonly diff: string } | null;
  } = { list: null, selected: null };
  const fake = fakeWholeSpawner(temp('gru-diff-settings-sessions-'), {
    childAnswer: () => '[]', specialists: [], preflight: { calls: 1 }, priorDisposition: () => [],
    onPriorRevision: (listed, read) => { seen.list = listed as typeof seen.list; seen.selected = read as typeof seen.selected; },
    priorRevisionPath: path,
    ...(finding === undefined ? {} : { leadFinding: finding }),
  });
  const engine = new PerkinsWholeReview({ spawner: fake.spawner, policy: loadPerkinsPolicy() });
  const result = await engine.run({
    roundId: frozen.manifest.roundId, roundNumber: 2, frozenReview: frozen, movementRef: 'feature/later', noSpec: false, priorConsolidatedFile: priorFile,
  });
  return { result, toolErrors: fake.toolErrors, list: seen.list, selected: seen.selected };
}

describe('later rounds and the fallback show a moved submodule pointer too', () => {
  it('a later round\'s delta and change set keep a moved pointer under diff.ignoreSubmodules=all or a .gitmodules ignore = all', () => {
    for (const hider of POINTER_HIDERS) {
      const { r, prior, target } = laterRound(hider.targetModules);
      hider.configure(r);
      const delta = deltaSince(r.path, prior, target);
      expect([...delta.touchedPaths].sort(), hider.name).toContain('lib');
      expect(delta.diff, hider.name).toContain(POINTER_HUNK);
      expect([...rawChanges(r.path, prior, target).keys()], hider.name).toContain('lib');
    }
  });

  it('an integration unit and its carry set keep a moved pointer under both settings', () => {
    for (const hider of POINTER_HIDERS) {
      const { r, base, prior, target } = laterRound(hider.targetModules);
      hider.configure(r);
      const unit = integrationSince(r.path, prior, base, base, target);
      expect(unit.integrationPaths, hider.name).toContain('lib');
      expect([...unit.carryPaths], hider.name).toContain('lib');
      expect(unit.diff, hider.name).toContain(POINTER_HUNK);
    }
  });

  it('the lead\'s prior-revision reader lists and reads a moved pointer under both settings', async () => {
    for (const hider of POINTER_HIDERS) {
      const { r, base, prior, target } = laterRound(hider.targetModules);
      hider.configure(r);
      const round = await secondRound(r, base, prior, target, 'lib');
      expect(round.toolErrors, hider.name).toEqual([]);
      expect(round.list?.changes.map((change) => change.newPath), hider.name).toContain('lib');
      expect(round.selected?.diff, hider.name).toContain(`-Subproject commit ${POINTER_ONE}\n+Subproject commit ${POINTER_TWO}\n`);
    }
  });

  it('a specialist finding that quotes a moved pointer is grounded in the frozen path diff under both settings', async () => {
    for (const hider of POINTER_HIDERS) {
      const { r, base, target } = laterRound(hider.targetModules);
      hider.configure(r);
      rounds += 1;
      const frozen = freezeReviewInputs({
        roundId: `diff-settings-${String(rounds)}`, repoPath: r.path, artifactRoot: temp('gru-diff-settings-round-'),
        baseRef: base, targetRef: target, movementRef: 'feature/later', spec: 'move the pointer',
      });
      const finding = groundedFinding('edge', 'warning', {
        title: 'The pointer moves to an unreviewed commit', location: 'lib:1', evidence: `+Subproject commit ${POINTER_TWO}`,
      });
      const fake = fakeWholeSpawner(temp('gru-diff-settings-sessions-'), {
        childAnswer: (prompt) => (prompt.includes('"source": "edge"') ? JSON.stringify([finding]) : '[]'), specialists: ['edge'],
      });
      const result = await new PerkinsWholeReview({ spawner: fake.spawner, policy: loadPerkinsPolicy() }).run({
        roundId: frozen.manifest.roundId, roundNumber: 1, frozenReview: frozen, movementRef: 'feature/later', noSpec: false,
      });
      expect(result.specialistRuns.filter((run) => run.lens === 'edge').map((run) => run.status), hider.name).toEqual(['valid']);
    }
  });

  it('the fallback working diff keeps a moved pointer under both settings', () => {
    for (const hider of POINTER_HIDERS) {
      const { r, base } = laterRound(hider.targetModules);
      hider.configure(r);
      const captured = captureFallbackInput(r.path, base);
      expect(captured.diff, hider.name).toContain(`-Subproject commit ${POINTER_ONE}\n+Subproject commit ${POINTER_TWO}\n`);
    }
  });

  it('the fallback working diff keeps three lines of context whatever diff.context says', () => {
    const r = repo();
    const lines = (changed: string): string => Array.from({ length: 30 }, (_, n) => (n === 14 ? changed : `line ${String(n + 1)}`)).join('\n') + '\n';
    r.write('long.txt', lines('line 15'));
    const base = r.commit('base');
    r.write('long.txt', lines('LINE 15'));
    r.commit('change');
    const plain = captureFallbackInput(r.path, base).diff;
    expect(plain).toContain('@@ -12,7 +12,7 @@');
    r.git(['config', 'diff.context', '10']);
    expect(captureFallbackInput(r.path, base).diff).toBe(plain);
  });

  it('diff.noprefix no longer breaks the delta parse: a path under a/ and a mode-only change keep their names', () => {
    const r = repo();
    r.write('a/inner.txt', 'one\n');
    r.write('tool.sh', '#!/bin/sh\n');
    const base = r.commit('base');
    r.write('a/inner.txt', 'two\n');
    chmodSync(join(r.path, 'tool.sh'), 0o755);
    const target = r.commit('change');
    const plain = deltaSince(r.path, base, target);
    expect([...plain.touchedPaths].sort()).toEqual(['a/inner.txt', 'tool.sh']);
    for (const [key, value] of [['diff.noprefix', 'true'], ['diff.srcPrefix', 'x/']] as const) {
      r.git(['config', key, value]);
      const configured = deltaSince(r.path, base, target);
      expect([...configured.touchedPaths].sort(), key).toEqual(['a/inner.txt', 'tool.sh']);
      expect(configured.hunks, key).toEqual(plain.hunks);
      r.git(['config', '--unset', key]);
    }
  });

  it('with default settings the later-round and fallback calls print what they printed before', async () => {
    const r = repo();
    r.write('.gitmodules', GITMODULES);
    r.write('keep.txt', Array.from({ length: 20 }, (_, n) => `keep ${String(n)}`).join('\n') + '\n');
    r.write('move-me.txt', Array.from({ length: 20 }, (_, n) => `moved ${String(n)}`).join('\n') + '\n');
    r.write('café.txt', 'old\n');
    const base = r.commit('base', POINTER_ONE);
    r.git(['checkout', '-q', '-b', 'feature/later']);
    r.write('keep.txt', Array.from({ length: 20 }, (_, n) => (n === 3 ? 'KEEP 3' : `keep ${String(n)}`)).join('\n') + '\n');
    const prior = r.commit('reviewed head', POINTER_ONE);
    r.write('keep.txt', Array.from({ length: 20 }, (_, n) => (n === 3 ? 'KEEP 3' : n === 15 ? 'KEEP 15' : `keep ${String(n)}`)).join('\n') + '\n');
    r.git(['mv', 'move-me.txt', 'moved.txt']);
    r.write('café.txt', 'new\n');
    const target = r.commit('change', POINTER_TWO);
    const before = (args: readonly string[]): string =>
      execFileSync('git', ['-C', r.path, ...args], { encoding: 'utf8', env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] });

    // The argv each call used before this change, run directly.
    expect(deltaSince(r.path, prior, target).diff).toBe(before(['diff', '--no-ext-diff', '--no-color', '--unified=3', prior, target, '--']));
    const oldRaw = execFileSync('git', ['-C', r.path, 'diff', '--raw', '-z', '--no-ext-diff', '--no-renames', '--abbrev=40', prior, target, '--'], { env: { ...process.env } });
    expect([...rawChanges(r.path, prior, target)]).toEqual([...parseRawChanges(oldRaw)]);
    const unit = integrationSince(r.path, prior, base, base, target);
    expect(unit.integrationPaths).toEqual(['café.txt', 'keep.txt', 'lib', 'move-me.txt', 'moved.txt']);
    expect(unit.diff).toBe(before(['diff', '--no-ext-diff', '--no-color', '--find-renames', '--find-copies', '--unified=3', base, target, '--',
      ...unit.integrationPaths.map((path) => `:(literal)${path}`)]));
    expect(priorRevisionSelectedPaths(r.path, prior, target, 'keep.txt')).toEqual(
      before(['diff', '--name-only', '-z', '--no-ext-diff', '--no-color', prior, target, '--', ':(literal)keep.txt']).split('\0').filter(Boolean));
    expect(priorRevisionSelectedPaths(r.path, prior, target, 'lib')).toEqual(['lib']);
    const round = await secondRound(r, base, prior, target, 'keep.txt');
    expect(round.toolErrors).toEqual([]);
    const frozen = freezeReviewInputs({
      roundId: `diff-settings-grounding-${String(rounds)}`, repoPath: r.path, artifactRoot: temp('gru-diff-settings-round-'),
      baseRef: base, targetRef: target, movementRef: 'feature/later', spec: 'move the pointer',
    });
    for (const path of ['keep.txt', 'lib', 'moved.txt', 'café.txt']) {
      expect(frozenPathDiff(frozen, path), path).toBe(before(['diff', '--no-ext-diff', '--no-color', '--unified=3', base, target, '--', `:(literal)${path}`]));
    }
    expect(round.selected?.diff).toBe(before(['diff', '--no-ext-diff', '--no-color', '--no-textconv', '--text', '--unified=3', prior, target, '--', ':(literal)keep.txt']));
    expect(round.list?.changes.map((change) => change.newPath).sort()).toEqual(['café.txt', 'keep.txt', 'lib', 'moved.txt']);
    r.write('uncommitted.txt', 'not yet added\n');
    const captured = captureFallbackInput(r.path, base);
    r.git(['add', '-N', '.']);
    const oldFallback = before(['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--binary', '--full-index', base]);
    r.git(['reset', '-q', '--']);
    expect(captured.diff).toBe(oldFallback);
    expect(oldFallback).toContain('rename from move-me.txt\n');
    expect(oldFallback).toContain('+not yet added\n');
  });
});
