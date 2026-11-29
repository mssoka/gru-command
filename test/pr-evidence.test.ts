import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { GITHUB_PR_IDENTITY_JQ, parseGitHubPrIdentity } from '../src/dispatch/perkins-review/fresh-head.js';
import type { CiEvidenceRecord } from '../src/review-inputs/ci-evidence.js';
import {
  checkPrEvidence,
  PR_EVIDENCE_CHECKS,
  rollupFromCiRecord,
  type PrEvidenceInput,
} from '../src/review-inputs/pr-evidence.js';

/**
 * PR-body evidence (issue #635): a body's CI check count must equal the
 * recorded rollup, and every test it cites next to a name must exist at the
 * head under that name. The cited files here are this repository's real
 * test files, read from the checkout the suite runs in.
 */

const ROOT = process.cwd();
const SCRIPT = join(ROOT, 'tools', 'check-pr-evidence.mjs');
const SHA = 'a'.repeat(40);
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function readHead(path: string): string | null {
  const full = join(ROOT, path);
  return existsSync(full) ? readFileSync(full, 'utf-8') : null;
}

function findHead(basename: string): readonly string[] {
  return existsSync(join(ROOT, 'test', basename)) ? [`test/${basename}`] : [];
}

function run(body: string, extra: Partial<PrEvidenceInput> = {}) {
  return checkPrEvidence({ body, rollup: { checkCount: 15, sha: SHA }, readFile: readHead, findFiles: findHead, ...extra });
}

function found(body: string, extra: Partial<PrEvidenceInput> = {}): string[] {
  return run(body, extra).findings.map((finding) => finding.check);
}

function greenRecord(checks: number, sha = SHA): CiEvidenceRecord {
  return {
    state: 'green', repo: 'acme/app', pr: 7, sha, observedAt: '2026-11-29T00:00:00Z', sourceKind: 'github.ci-green', sourceSeq: 1,
    checks: Array.from({ length: checks }, (_, index) => ({ name: `job ${index + 1}`, url: null })), failures: [], reason: null,
  };
}

/** A body written the way this repository's PRs cite their tests. */
const REAL_BODY = [
  '## Acceptance → test',
  '',
  '1. A matching tag passes — `release-version.test.ts` › **passes when the tag names the packaged version**',
  '   and **fails loudly on a mismatch and says how to fix it**.',
  '2. Usage: `test/release-version.test.ts:66` "reads GITHUB_REF_NAME when no tag is passed, and fails usage without one".',
  '3. `test/release-version.test.ts > release tag ↔ package.json rejects a non-semver or missing package version` pins the version shape.',
  '',
  '## Verification',
  '',
  'CI at the head is green: all 15 checks passed (15/15 checks).',
  '',
].join('\n');

describe('PR-body evidence (#635)', () => {
  it('pr-body-ci-count: a claimed count must equal the recorded green rollup, in every explicit claim form', () => {
    expect(PR_EVIDENCE_CHECKS).toEqual(['pr-body-ci-count', 'pr-body-cited-test']);
    for (const claim of ['all 16 checks are green', '16/16 checks', '16 of 16 checks passed', '16 checks passed', 'CI: **16** check runs, all success', 'all 16 CI checks']) {
      const result = run(`CI is green: ${claim}.`);
      expect(result.findings.map((finding) => finding.check), claim).toEqual(['pr-body-ci-count']);
      expect(result.findings[0]?.detail).toContain('claims 16 CI checks');
      expect(result.findings[0]?.detail).toContain(`recorded green rollup at ${SHA} holds 15 check runs`);
    }
    expect(found('CI is green: all 15 checks passed, 15/15 checks.')).toEqual([]);
    // No rollup recorded: nothing to compare with.
    expect(found('all 16 checks passed', { rollup: null })).toEqual([]);
    // Quotations, code, blockquotes and fenced blocks are not claims.
    expect(found('The old body said "all 16 checks" and `16/16 checks`.')).toEqual([]);
    expect(found('> all 16 checks passed\n\n```\n16/16 checks\n```\n<!-- all 16 checks -->')).toEqual([]);
    // Neither a test count nor a partial count is a CI-total claim.
    expect(found('302 tests passed; 3 check runs failed earlier; 73 of 73 classified files.')).toEqual([]);
  });

  it('rollupFromCiRecord binds only a green, head-bound, uncut record', () => {
    expect(rollupFromCiRecord(greenRecord(15), SHA)).toEqual({ checkCount: 15, sha: SHA });
    expect(rollupFromCiRecord(greenRecord(15), 'b'.repeat(40))).toBeNull();
    expect(rollupFromCiRecord({ ...greenRecord(15), state: 'pending' }, SHA)).toBeNull();
    expect(rollupFromCiRecord(greenRecord(0), SHA)).toBeNull();
    // A record at its 50-check bound may have been cut: its count is unknown.
    expect(rollupFromCiRecord(greenRecord(50), SHA)).toBeNull();
    expect(rollupFromCiRecord(null)).toBeNull();
  });

  it('pr-body-cited-test: a real body passes against the real test file at the head', () => {
    const result = run(REAL_BODY);
    expect(result.findings).toEqual([]);
    expect(result.citations).toBe(3);
    expect(result.ciClaims).toBe(2);
  });

  it('pr-body-cited-test: a wrong name, a missing file or a line past the end is refused with the check named', () => {
    const wrongName = run('- `test/release-version.test.ts` › **passes when the tag matches the version somehow**');
    expect(wrongName.findings.map((finding) => finding.check)).toEqual(['pr-body-cited-test']);
    expect(wrongName.findings[0]?.detail).toContain('"passes when the tag matches the version somehow" in test/release-version.test.ts');
    expect(found('- `release-version.test.ts` › **another kind is outside the route while its own withdrawal works** and **fails loudly on a mismatch and says how to fix it**'))
      .toEqual(['pr-body-cited-test']);
    const missing = run('- `test/no-such-file.test.ts` › **passes when the tag names the packaged version**');
    expect(missing.findings.map((finding) => finding.check)).toEqual(['pr-body-cited-test']);
    expect(missing.findings[0]?.detail).toContain('cites test/no-such-file.test.ts next to a test name, but no such test file exists');
    const pastEnd = run('`test/release-version.test.ts:9999` "passes when the tag names the packaged version"');
    expect(pastEnd.findings.map((finding) => finding.check)).toEqual(['pr-body-cited-test']);
    expect(pastEnd.findings[0]?.detail).toMatch(/cites test\/release-version\.test\.ts:9999, but that file has \d+ lines/u);
    expect(found('`test/release-version.test.ts > release tag ↔ package.json passes when nothing matches at all`')).toEqual(['pr-body-cited-test']);
  });

  it('pr-body-cited-test: text that is not a citation is never judged', () => {
    expect(found([
      // A quotation BEFORE a path is quoted text, not a test name.
      'Fixed the stale comment "the shape guard must pin all 28 cases" (`test/release-version.test.ts:12`).',
      '',
      // A path inside a command line is not a citation.
      'Ran `npx vitest run test/release-version.test.ts -t "a name that is not there"`.',
      '',
      // Emphasis right after a path needs an arrow to be a name.
      '`test/release-version.test.ts` **is now covered by the new release gate**.',
      '',
      // A paragraph about removing tests is not judged.
      '- Removed `test/old-gone.test.ts` › **the obsolete case that used to run**.',
      '',
      // Code, an error message and short spans are not names.
      '- `test/release-version.test.ts` › `spawnSync(process.execPath, [SCRIPT])` and `job-1 healed`.',
      '',
      '```',
      'test/release-version.test.ts › "a fenced output line that names nothing"',
      '```',
      '> `test/release-version.test.ts` › **a quoted reviewer comment names nothing**',
    ].join('\n'))).toEqual([]);
    // A bare file name the caller cannot resolve is skipped, not refused.
    expect(found('`release-version.test.ts` › **a name that cannot be resolved here**', { findFiles: undefined })).toEqual([]);
  });

  it('the GitHub head probe reads the description with the identity in one call', () => {
    expect(GITHUB_PR_IDENTITY_JQ).toBe('([.head.ref,.head.sha] | @tsv), (.body // "")');
    const url = 'https://github.com/acme/app/pull/7';
    expect(parseGitHubPrIdentity(`feature/x\t${'B'.repeat(40)}\nline one\n\nline\tthree\n`, url))
      .toEqual({ headRefName: 'feature/x', headSha: 'b'.repeat(40), body: 'line one\n\nline\tthree' });
    expect(parseGitHubPrIdentity(`feature/x\t${'b'.repeat(40)}\n\n`, url).body).toBe('');
    expect(() => parseGitHubPrIdentity('feature/x\tnot-a-sha\nbody\n', url)).toThrow(/did not report a commit head/u);
  });

  it('the CLI checks a body file against a checkout and a rollup, exiting 1 on findings, 0 when clean and 2 on usage', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-pr-evidence-'));
    dirs.push(dir);
    const good = join(dir, 'good.md');
    const bad = join(dir, 'bad.md');
    const rollup = join(dir, 'rollup.json');
    writeFileSync(good, REAL_BODY);
    writeFileSync(bad, `${REAL_BODY}\nAlso \`test/release-version.test.ts\` › **a test that was never written**; all 16 checks.\n`);
    writeFileSync(rollup, JSON.stringify(greenRecord(15)));
    const cli = (args: readonly string[]) => spawnSync(process.execPath, [SCRIPT, '--repo', ROOT, ...args], { encoding: 'utf-8' });

    const clean = cli(['--body', good, '--rollup', rollup]);
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toContain('2 CI count claim(s) and 3 test citation(s) checked: no findings');
    const refused = cli(['--body', bad, '--rollup', rollup]);
    expect(refused.status, refused.stderr).toBe(1);
    expect(refused.stdout).toContain('[pr-body-ci-count] the PR body claims 16 CI checks');
    expect(refused.stdout).toContain('[pr-body-cited-test] the PR body cites the test "a test that was never written"');
    const noRollup = cli(['--body', bad]);
    expect(noRollup.status).toBe(1);
    expect(noRollup.stdout).not.toContain('[pr-body-ci-count]');
    expect(noRollup.stderr).toContain('no green rollup given');
    const usage = cli([]);
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('missing --body');
    const badRev = cli(['--body', good, '--rev', 'no-such-revision']);
    expect(badRev.status).toBe(2);
    expect(badRev.stderr).toContain('does not name a commit');
  });
});
