import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { REUSABLE_BUILD_STEP } from '../src/verify/build-reuse.js';
import {
  lintVerifyScope,
  scopeTestFiles,
  sourceSpawnsBuild,
  VERIFY_SCOPE_LINT_CHECKS,
  type VerifyScopeLintCheck,
  type VerifyScopeLintOptions,
} from '../src/verify/scope-lint.js';

/**
 * Verify-scope lint (issue #635): each class of scope mistake that review
 * lenses kept catching is a deterministic check. Every check fails on a
 * crafted scope that commits the mistake and passes the corrected form; the
 * repository's own scopes are linted in test-budgets.test.ts (with the named
 * grandfather list), and the CLI is exercised end to end here.
 */

const SCRIPT = join(process.cwd(), 'tools', 'lint-verify-scopes.mjs');
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const OPTIONS: VerifyScopeLintOptions = {
  heavyPaths: ['test/shutdown.test.ts', 'test/wizard.test.ts'],
  packageScripts: {
    build: 'tsc',
    wizard: 'node dist/wizard/main.js',
    e2e: 'npm run build && npm run e2e -w web',
    'test:heavy': 'vitest run --config vitest.heavy.config.ts',
    'test:fast': 'vitest run',
  },
  buildConsumers: ['test/shutdown.test.ts'],
};

function checks(command: string, options: VerifyScopeLintOptions = OPTIONS): VerifyScopeLintCheck[] {
  return [...new Set(lintVerifyScope('fixture', command, options).map((finding) => finding.check))].sort();
}

/** Each [command, the checks it must fail] pair, judged together. */
function expectCases(cases: readonly (readonly [string, readonly VerifyScopeLintCheck[]])[]): void {
  for (const [command, expected] of cases) expect(checks(command), command).toEqual([...expected].sort());
}

describe('verify-scope lint (#635)', () => {
  it('flags a grep pattern with a non-POSIX class and passes POSIX, -P and -F forms', () => {
    expectCases([
      [String.raw`grep -q '^\s*expect' test/a.test.ts`, ['posix-grep-class']],
      [String.raw`grep -qE "^\S+$" file`, ['posix-grep-class']],
      [String.raw`grep -c -e ok -e '\d+ passed' log`, ['posix-grep-class']],
      [String.raw`! grep -q "\w" file && echo fine`, ['posix-grep-class']],
      [String.raw`count=$(grep -o '\W' file | wc -l)`, ['posix-grep-class']],
      [String.raw`grep -qE '^[[:space:]]*it\(' test/a.test.ts`, []],
      [String.raw`grep -P '^\s*it' test/a.test.ts`, []],
      [String.raw`grep -F '\s' notes.txt`, []],
      [String.raw`grep -c '\\s' notes.txt`, []],
      [String.raw`grep -q "$pattern" file`, []],
      // Unquoted, the shell eats the backslash: grep sees a plain "s".
      [String.raw`grep -q \s file`, []],
    ]);
    const [finding] = lintVerifyScope('mutation-guard', String.raw`grep -q '^\s*expect' test/a.test.ts`);
    expect(finding?.detail).toContain('scope "mutation-guard"');
    expect(finding?.detail).toContain('[[:space:]]');
    // GNU and macOS grep accept \s; the finding says what is true of each.
    expect(finding?.detail).toContain('GNU and macOS grep accept it as an extension');
    expect(finding?.detail).toContain('stock BSD/macOS grep rejects -P');
    expect(finding?.detail).not.toContain('literal');
  });

  it('requires a report path to be fresh or removed before its producer, per loop iteration and between producers', () => {
    expectCases([
      ['npx vitest run --reporter=json --outputFile=_bmad-output/r.json test/a.test.ts; a=$?; node check.mjs _bmad-output/r.json; exit $a', ['report-path-cleared']],
      ['rm -f _bmad-output/r.json && npx vitest run --reporter=json --outputFile=_bmad-output/r.json test/a.test.ts', []],
      ['set -e; prep=out; rm -f "$prep"/*.json; npx vitest run --outputFile.json="$prep/r.json" test/a.test.ts', []],
      ['set -e; prep=out; npx vitest run --outputFile.json="${prep}/r.json" test/a.test.ts', ['report-path-cleared']],
      ['set -e; d=$(mktemp -d); npx vitest run --reporter=json --outputFile="$d/r.json" test/a.test.ts', []],
      ['set -e; d=$(mktemp -d); out="$d/sub"; npx vitest run --outputFile "$out/r.json" test/a.test.ts', []],
      ['set -e; d=$(mktemp -d); for i in 1 2; do npx vitest run --outputFile="$d/r.json" test/a.test.ts; done', ['report-path-cleared']],
      ['set -e; d=$(mktemp -d); for i in 1 2; do rm -f "$d/r.json"; npx vitest run --outputFile="$d/r.json" test/a.test.ts; done', []],
      ['set -e; d=$(mktemp -d); for i in 1 2; do npx vitest run --outputFile="$d/r.$i.json" test/a.test.ts; done', []],
      ['set -e; d=$(mktemp -d); npx vitest run --outputFile="$d/r.json" test/a.test.ts; npx vitest run --outputFile="$d/r.json" test/b.test.ts', ['report-path-cleared']],
      ['set -e; prep=out; while [ "$i" -lt 3 ]; do i=$((i+1)); npx vitest run --outputFile="$prep/before.$i.json" test/a.test.ts; done', ['report-path-cleared']],
      // A redirection truncates its file before the command runs.
      ['npx vitest run test/a.test.ts > out/run.log 2>&1', []],
    ]);
  });

  it('flags a named-case gate whose exit a pipe, || true or ; sequencing masks, and passes captured and propagated exits', () => {
    expectCases([
      ['npx vitest run test/a.test.ts -t "names the case" || true', ['producer-exit-asserted']],
      ['npx vitest run test/a.test.ts -t "names the case" || echo "expected red"', ['producer-exit-asserted']],
      ['npx vitest run test/a.test.ts --testNamePattern "names the case" | tail -5', ['producer-exit-asserted']],
      ['npx vitest run test/a.test.ts -t "names the case"; echo done', ['producer-exit-asserted']],
      ['set -e; npx vitest run test/a.test.ts -t "names the case" && echo ran; echo done', ['producer-exit-asserted']],
      ['set -e; d=$(mktemp -d); npx vitest run --outputFile="$d/r.json" test/a.test.ts | tee "$d/log"', ['producer-exit-asserted']],
      ['set -o pipefail; npx vitest run test/a.test.ts -t "names the case" | tail -5', []],
      ['set -e; npx vitest run test/a.test.ts -t "names the case"; echo done', []],
      // A later PIPESTATUS read, or a later explicit exit/false/test/$? read, still asserts.
      ['npx vitest run test/a.test.ts -t "names the case" | tee run.log; status=${PIPESTATUS[0]}; exit "$status"', []],
      ['npx vitest run test/a.test.ts -t "names the case" || echo "gate failed"; exit 1', []],
      ['npx vitest run test/a.test.ts -t "names the case" || echo "gate failed"; false', []],
      ['npx vitest run test/a.test.ts -t "names the case"; echo done; [ -s out/report.json ]', []],
      ['npx vitest run test/a.test.ts -t "names the case" || echo "gate failed"; echo summary', ['producer-exit-asserted']],
      ['set -eu; npx vitest run test/a.test.ts -t "names the case" && npx vitest run test/b.test.ts', []],
      ['npx vitest run test/a.test.ts -t "names the case"; a=$?; echo "exit=$a"; [ "$a" -ne 0 ]', []],
      ['status=0; { npx vitest run test/a.test.ts -t "names the case" || status=$?; } && exit "$status"', []],
      ['if npx vitest run test/a.test.ts -t "names the case"; then exit 2; fi; echo red', []],
      ['npx vitest run test/a.test.ts -t "names the case"', []],
      ['set +e; for i in 1 2; do npx vitest run test/a.test.ts -t "case" > "$out" 2>&1 || { fail=$((fail+1)); }; done; [ "$fail" -eq 0 ]', []],
      // An unfiltered run with no report is not a named-case gate.
      ['npx vitest run test/a.test.ts; echo done', []],
    ]);
  });

  it('requires a literal npm run build before a dist spawn, a dist-spawning npm script or a build-consuming test run', () => {
    expect(REUSABLE_BUILD_STEP).toBe('npm run build');
    expectCases([
      ['node dist/main.js --help', ['dist-needs-build']],
      ['./dist/cli/service.js status', ['dist-needs-build']],
      ['node --import ./dist/runtime/hook.js tools/probe.mjs', ['dist-needs-build']],
      ['npm run wizard', ['dist-needs-build']],
      ['npx vitest run --config vitest.heavy.config.ts test/shutdown.test.ts', ['dist-needs-build']],
      ['npx tsc && npx vitest run --config vitest.heavy.config.ts test/shutdown.test.ts', ['dist-needs-build']],
      ['npm run build && node dist/main.js --help', []],
      // A build whose failure does not stop the spawn declares nothing.
      ['npm run build || true; node dist/main.js --help', ['dist-needs-build']],
      ['npm run build; node dist/main.js --help', ['dist-needs-build']],
      ['npm run build | tee build.log && node dist/main.js --help', ['dist-needs-build']],
      ['npm run build && echo built; node dist/main.js --help', ['dist-needs-build']],
      ['set -e; npm run build; node dist/main.js --help', []],
      ['set -o pipefail; npm run build | tee build.log && node dist/main.js --help', []],
      ['npm run build && { node dist/main.js --help; }', []],
      ['node tools/patch-vitest-rpc-timeout.mjs && npm run build && npx vitest run --config vitest.heavy.config.ts test/shutdown.test.ts', []],
      ['npm run e2e', []],
      ['node -e "require(\'./dist/x.js\')"', []],
      ['npx vitest run --config vitest.heavy.config.ts test/wizard.test.ts', []],
    ]);
    // Without the repository's facts, only direct spawns are seen.
    expect(checks('npm run wizard', {})).toEqual([]);
    expect(checks('npx vitest run test/shutdown.test.ts', {})).toEqual([]);
    const [finding] = lintVerifyScope('scripted', 'npm run wizard', OPTIONS);
    expect(finding?.detail).toContain('dist/wizard/main.js (through npm script "wizard")');
  });

  it('routes heavy files through the heavy config and only heavy files, and skips without a heavy list', () => {
    expectCases([
      ['npx vitest run test/wizard.test.ts', ['heavy-config']],
      ['npx vitest run --config vitest.config.ts test/wizard.test.ts test/a.test.ts', ['heavy-config']],
      ['npx vitest run --config vitest.heavy.config.ts test/a.test.ts', ['heavy-config']],
      ['node node_modules/vitest/vitest.mjs run test/wizard.test.ts', ['heavy-config']],
      ['npx vitest run --config=./vitest.heavy.config.ts ./test/wizard.test.ts', []],
      ['npx vitest run test/a.test.ts && npx vitest run --config vitest.heavy.config.ts test/wizard.test.ts', []],
      ['cd web && ../node_modules/.bin/vitest run src/ui/board.test.ts', []],
      ['npx vitest run --root web test/wizard.test.ts', []],
      // Runners and script arguments the reader resolves exactly.
      ['pnpm vitest run test/wizard.test.ts', ['heavy-config']],
      ['pnpm exec vitest run --config vitest.heavy.config.ts test/wizard.test.ts', []],
      ['npm run test:fast -- test/wizard.test.ts', ['heavy-config']],
      ['npm run test:heavy -- test/wizard.test.ts', []],
      ['npx vitest run test/wiz*.test.ts', ['heavy-config']],
      // Commands it cannot resolve: the coarse rule of the test it replaced.
      [`bash -c 'npx vitest run test/wizard.test.ts'`, ['heavy-config']],
      [`sh -c 'npx vitest run --config vitest.heavy.config.ts test/wizard.test.ts'`, []],
      ['eval "npx vitest run test/wizard.test.ts"', ['heavy-config']],
      ['$VITEST run test/wizard.test.ts', ['heavy-config']],
      ['npm test -- test/wizard.test.ts', ['heavy-config']],
      // Data operations on a heavy file run nothing.
      ['cp test/wizard.test.ts "$d/test/" && git show "HEAD:test/wizard.test.ts" > /dev/null', []],
    ]);
    expect(checks('npx vitest run test/wizard.test.ts', { heavyPaths: null })).toEqual([]);
    expect(VERIFY_SCOPE_LINT_CHECKS).toEqual(['posix-grep-class', 'report-path-cleared', 'producer-exit-asserted', 'dist-needs-build', 'heavy-config']);
  });

  it('names the test files scopes run and sees only a literal dist spawn as a build consumer', () => {
    expect(scopeTestFiles('npx vitest run test/a.test.ts ./test/b.test.ts -t "x" && npx vitest run --root web test/c.test.ts')).toEqual(['test/a.test.ts', 'test/b.test.ts']);
    expect(sourceSpawnsBuild("const child = spawn(process.execPath, ['dist/main.js'], { cwd: root });")).toBe(true);
    expect(sourceSpawnsBuild("spawnSync(process.execPath, [join(repoRoot, 'dist/wizard/main.js'), '--answers', '{}'])")).toBe(true);
    expect(sourceSpawnsBuild("writeFileSync(join(root, '.gitignore'), 'dist/\\n'); touch(root, 'dist/worktrees/handoff.js');")).toBe(false);
    expect(sourceSpawnsBuild("const main = join(root, 'dist', 'main.js'); spawn(process.execPath, [main]);")).toBe(false);
  });

  it('the CLI prints each finding with its check and exits 1, exits 0 on clean scopes, and 2 on a usage error', () => {
    const root = mkdtempSync(join(tmpdir(), 'gru-scope-lint-'));
    dirs.push(root);
    mkdirSync(join(root, '.gru-command'));
    mkdirSync(join(root, 'test'));
    writeFileSync(join(root, 'test', 'boot.test.ts'), "spawn(process.execPath, ['dist/main.js'], {});\n");
    writeFileSync(join(root, 'test', 'slow.test.ts'), "test('runs a real process', () => {});\n");
    writeFileSync(join(root, 'package.json'), JSON.stringify({ scripts: { start: 'node dist/main.js' } }));
    writeFileSync(join(root, '.gru-command', 'worktree.toml'), [
      '[verify]',
      'clean = "npm run build && npx vitest run test/boot.test.ts"',
      String.raw`guard = "grep -q '^\\s*it' test/boot.test.ts"`,
      'boot = "npx vitest run test/boot.test.ts"',
      'start = "npm start"',
      'heavy = "npx vitest run test/slow.test.ts"',
      '',
    ].join('\n'));
    const run = (args: readonly string[]) => spawnSync(process.execPath, [SCRIPT, '--root', root, ...args], { encoding: 'utf-8' });

    const all = run(['--heavy', 'test/slow.test.ts']);
    expect(all.status, all.stderr).toBe(1);
    expect(all.stdout).toContain('guard: [posix-grep-class]');
    expect(all.stdout).toContain('boot: [dist-needs-build]');
    expect(all.stdout).toContain('start: [dist-needs-build]');
    expect(all.stdout).toContain('heavy: [heavy-config]');
    expect(all.stdout).not.toContain('clean:');
    expect(all.stderr).toContain('lint-verify-scopes: 4 finding(s) in 4 of 5 scope(s)');

    const clean = run(['--scope', 'clean']);
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toContain('1 verify scope(s) clean');
    expect(clean.stderr).toContain('heavy-config not checked');

    const unknown = run(['--scope', 'missing']);
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain('scope "missing" is not declared');
    const usage = run(['--bogus']);
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('unknown option: --bogus');
    const absent = spawnSync(process.execPath, [SCRIPT, '--manifest', join(root, 'nope.toml')], { encoding: 'utf-8' });
    expect(absent.status).toBe(2);
    expect(absent.stderr).toContain('cannot read the manifest');
  });
});
