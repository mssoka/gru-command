import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { defaultPrHeadProbe, GITHUB_PR_IDENTITY_JQ, parseGitHubPrIdentity, runGh } from '../src/dispatch/perkins-review/fresh-head.js';
import { readGitHubCommitStatusCount, readGitHubPrBody } from '../src/dispatch/review-source.js';
import type { CiEvidenceRecord } from '../src/review-inputs/ci-evidence.js';
import {
  checkPrEvidence,
  PR_EVIDENCE_CHECKS,
  PR_EVIDENCE_OPT_OUT,
  rollupFromCiRecord,
  type PrEvidenceInput,
} from '../src/review-inputs/pr-evidence.js';

/**
 * PR-body evidence (issue #635): a body's CI check count must not exceed
 * the recorded rollup, and every test it cites next to a name must exist at
 * the head under that name. Every rule leans toward NOT refusing when it
 * cannot be sure. The cited files here are this repository's real test
 * files, read from the checkout the suite runs in.
 */

const ROOT = process.cwd();
const SCRIPT = join(ROOT, 'tools', 'check-pr-evidence.mjs');
const SHA = 'a'.repeat(40);
const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function readHead(path: string): string | null {
  const full = join(ROOT, path);
  return existsSync(full) ? readFileSync(full, 'utf-8') : null;
}

function findHead(basename: string): readonly string[] {
  return existsSync(join(ROOT, 'test', basename)) ? [`test/${basename}`] : [];
}

function run(body: string, extra: Partial<PrEvidenceInput> = {}) {
  return checkPrEvidence({ body, rollup: { checkCount: 15, sha: SHA }, statuses: 0, readFile: readHead, findFiles: findHead, ...extra });
}

function found(body: string, extra: Partial<PrEvidenceInput> = {}): string[] {
  return run(body, extra).findings.map((finding) => finding.check);
}

function greenRecord(checks: number, sha = SHA, sourceKind = 'github.ci-green'): CiEvidenceRecord {
  return {
    state: 'green', repo: 'acme/app', pr: 7, sha, observedAt: '2026-11-29T00:00:00Z', sourceKind, sourceSeq: 1,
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

/** A fake `gh` that answers the pull-request read with the real output
 * shape: what `gh api … --jq <program>` prints for `program`. */
function fakeGh(body: string): string {
  const dir = temp('gru-fake-gh-');
  const bodyFile = join(dir, 'body.txt');
  writeFileSync(bodyFile, body);
  writeFileSync(join(dir, 'gh'), [
    '#!/bin/sh',
    'for arg in "$@"; do jq="$arg"; done',
    `if [ "$jq" = '${GITHUB_PR_IDENTITY_JQ}' ]; then printf 'feature/x\\t%s\\n' '${'c'.repeat(40)}'; cat '${bodyFile}'; printf '\\n'; exit 0; fi`,
    `if [ "$jq" = '.body // ""' ]; then cat '${bodyFile}'; printf '\\n'; exit 0; fi`,
    `if [ "$jq" = '.total_count' ]; then printf '2\\n'; exit 0; fi`,
    'echo "unexpected jq: $jq" >&2; exit 3',
    '',
  ].join('\n'));
  chmodSync(join(dir, 'gh'), 0o755);
  return dir;
}

async function withPath<T>(dir: string, action: () => Promise<T>): Promise<T> {
  const previous = process.env['PATH'];
  process.env['PATH'] = `${dir}${delimiter}${previous ?? ''}`;
  try {
    return await action();
  } finally {
    process.env['PATH'] = previous;
  }
}

describe('PR-body evidence (#635)', () => {
  it('pr-body-ci-count: an overcount tied to CI is refused with its line, in every explicit claim form', () => {
    expect(PR_EVIDENCE_CHECKS).toEqual(['pr-body-ci-count', 'pr-body-cited-test']);
    for (const claim of ['CI is green: all 16 checks are green.', 'CI: 16/16 checks.', 'GitHub reports 16 of 16 checks passed.', 'At the head 16 checks passed.', 'CI: **16** check runs, all success.']) {
      const result = run(`Summary line.\n\n${claim}`);
      expect(result.findings.map((finding) => finding.check), claim).toEqual(['pr-body-ci-count']);
      expect(result.findings[0]?.line, claim).toBe(3);
      expect(result.findings[0]?.detail).toContain('line 3: the PR body claims 16 CI checks');
      expect(result.findings[0]?.detail).toContain(`the head ${SHA} has 15 recorded check runs and 0 commit statuses`);
    }
    // The total, or fewer (the successful count when some runs were skipped or neutral).
    expect(found('CI is green: all 15 checks passed, 15/15 checks.')).toEqual([]);
    expect(found('CI: 14 checks passed (+1 skipped).')).toEqual([]);
    // No rollup recorded: nothing to compare with.
    expect(found('CI: all 16 checks passed.', { rollup: null })).toEqual([]);
  });

  it('pr-body-ci-count: a claim above the check runs counts commit statuses too, and an unknown status count never refuses', () => {
    // GitHub's "All 17 checks" = 15 check runs + 2 commit statuses (Vercel, codecov).
    expect(found('CI: all 17 checks have passed.', { statuses: 2 })).toEqual([]);
    const beyond = run('CI: all 18 checks have passed.', { statuses: 2 });
    expect(beyond.findings.map((finding) => finding.check)).toEqual(['pr-body-ci-count']);
    expect(beyond.findings[0]?.detail).toContain('15 recorded check runs and 2 commit statuses');
    for (const statuses of [null, undefined]) {
      const unknown = run('CI: all 18 checks have passed.', { statuses });
      expect(unknown.findings).toEqual([]);
      expect(unknown.notes.join('\n')).toContain('commit statuses could not be read');
    }
  });

  it('pr-body-ci-count: only a claim tied to CI counts, history is not a claim, and only the last claim is judged', () => {
    expect(found([
      'I ran all 3 checks locally.',
      'The validator runs all 5 checks on every manifest.',
      'CI: all 3 required checks passed.',
      'Round 3: CI was green on all 14 checks passed.',
      'CI at the earlier head was green on all 17 checks.',
      'The old body said "CI: all 16 checks" and `CI: 16/16 checks`.',
      '',
      '> CI: all 16 checks passed',
      '',
      '```',
      'CI: 16/16 checks',
      '```',
      '<!-- CI: all 16 checks -->',
    ].join('\n'))).toEqual([]);
    expect(found('CI: all 17 checks passed.\n\nCI at the head: all 15 checks passed.')).toEqual([]);
    expect(found('CI at the head: all 15 checks passed.\n\nCI: all 17 checks passed.')).toEqual(['pr-body-ci-count']);
    expect(found('302 tests passed in CI; 73 of 73 classified files.')).toEqual([]);
  });

  it('rollupFromCiRecord binds only a green, head-bound, uncut GitHub check-run record', () => {
    expect(rollupFromCiRecord(greenRecord(15), SHA)).toEqual({ checkCount: 15, sha: SHA });
    expect(rollupFromCiRecord(greenRecord(15, SHA, 'github.branch-state'), SHA)).toEqual({ checkCount: 15, sha: SHA });
    // A GitLab record holds one synthetic `pipeline #id` entry: never a rollup.
    expect(rollupFromCiRecord(greenRecord(1, SHA, 'gitlab.mr-observed'), SHA)).toBeNull();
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
    expect(result.ciClaims).toBe(1);
    expect(result.notes).toEqual([]);
  });

  it('pr-body-cited-test: a wrong name, a missing file or a line past the end is refused with its body line', () => {
    const wrongName = run('Intro.\n\n- `test/release-version.test.ts` › **passes when the tag matches the version somehow**');
    expect(wrongName.findings.map((finding) => finding.check)).toEqual(['pr-body-cited-test']);
    expect(wrongName.findings[0]?.line).toBe(3);
    expect(wrongName.findings[0]?.detail).toContain('line 3: the PR body cites the test "passes when the tag matches the version somehow" in test/release-version.test.ts');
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

  it('pr-body-cited-test: curly quotes, placeholders, dynamic titles and a moved directory never refuse a real name', () => {
    const files: Record<string, string> = {
      'test/quotes.test.ts': "test('doesn\\'t refuse a \"quoted\" name at all', () => {});\n",
      'test/placeholder.test.ts': "test('accepts %s for every %d case', () => {});\ntest('names $kind in the title of a case', () => {});\n",
      'test/dynamic.test.ts': 'for (const name of names) test(name, () => {});\n',
      'web/src/ui/board.test.ts': "test('renders the board with every lane shown', () => {});\n",
    };
    const readFile = (path: string): string | null => files[path] ?? null;
    const findFiles = (basename: string): readonly string[] => Object.keys(files).filter((path) => path.endsWith(`/${basename}`));
    const check = (body: string) => checkPrEvidence({ body, rollup: null, readFile, findFiles }).findings.map((finding) => finding.check);
    expect(check('- `test/quotes.test.ts` › **doesn’t refuse a “quoted” name at all**')).toEqual([]);
    expect(check('- `test/placeholder.test.ts` › **accepts a lane for every 3 case** and **names gitlab in the title of a case**')).toEqual([]);
    expect(check('- `test/placeholder.test.ts` › **accepts nothing that the file declares**')).toEqual(['pr-body-cited-test']);
    // A file that builds its titles at run time proves nothing by omission.
    expect(check('- `test/dynamic.test.ts` › **a name built from the case table**')).toEqual([]);
    // A directory the body spells differently is found by suffix first.
    expect(check('- `src/ui/board.test.ts` › **renders the board with every lane shown**')).toEqual([]);
    expect(check('- `app/web/src/ui/board.test.ts` › **renders the board with every lane shown**')).toEqual([]);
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
      // Paragraphs about removing, moving, replacing, splitting or later work are not judged.
      '- Removed `test/old-gone.test.ts` › **the obsolete case that used to run**.',
      '- Moved `test/release-version.test.ts` › **a case that lives elsewhere now**.',
      '- Replaces `test/release-version.test.ts` › **a case that the old suite had**.',
      '- Superseded: `test/release-version.test.ts` › **a case from the earlier design**.',
      '- Split `test/release-version.test.ts` › **a case that went to two files**.',
      '- Follow-up: `test/release-version.test.ts` › **a case the next change will add**.',
      '- Upcoming `test/release-version.test.ts` › **a case that is planned next**.',
      '',
      // Code, an error message and short spans are not names.
      '- `test/release-version.test.ts` › `spawnSync(process.execPath, [SCRIPT])` and `job-1 healed`.',
      '',
      '```',
      'test/release-version.test.ts › "a fenced output line that names nothing"',
      '```',
      '1. A list item with a fence:',
      '',
      '       ```text',
      '       `test/release-version.test.ts` › **an indented fenced line names nothing**',
      '       ```',
      '> `test/release-version.test.ts` › **a quoted reviewer comment names nothing**',
    ].join('\n'))).toEqual([]);
    // A bare file name the caller cannot resolve is skipped, not refused.
    expect(found('`release-version.test.ts` › **a name that cannot be resolved here**', { findFiles: undefined })).toEqual([]);
  });

  it('an operational read failure or an unlistable tree leaves citations unchecked with a note, never a finding', () => {
    const unreadable = run('- `test/release-version.test.ts` › **a name nobody declared anywhere**', {
      readFile: () => { throw new Error('git cat-file timed out'); },
    });
    expect(unreadable.findings).toEqual([]);
    expect(unreadable.notes.join('\n')).toContain('git cat-file timed out');
    const unlisted = run('- `no-such-file.test.ts` › **a name nobody declared anywhere**', { findFiles: () => null });
    expect(unlisted.findings).toEqual([]);
    const thrown = run('- `src/elsewhere/no-such.test.ts` › **a name nobody declared anywhere**', {
      findFiles: () => { throw Object.assign(new Error('spawnSync git ENOBUFS'), { code: 'ENOBUFS' }); },
    });
    expect(thrown.findings).toEqual([]);
    expect(thrown.notes.join('\n')).toContain('ENOBUFS');
  });

  it('the opt-out marker skips both checks, and every finding sits on a real body line', () => {
    const body = `CI: all 99 checks passed.\n\n- \`test/no-such.test.ts\` › **a name nobody declared anywhere**\n\n${PR_EVIDENCE_OPT_OUT}\n`;
    const skipped = run(body);
    expect(skipped.optedOut).toBe(true);
    expect(skipped.findings).toEqual([]);
    expect(run(body.replace(PR_EVIDENCE_OPT_OUT, '<!--gru-command:  evidence-checks   OFF-->')).optedOut).toBe(true);
    const refused = run(body.replace(PR_EVIDENCE_OPT_OUT, ''));
    expect(refused.findings.map((finding) => [finding.check, finding.line])).toEqual([['pr-body-ci-count', 1], ['pr-body-cited-test', 3]]);
  });

  it('the GitHub head probe leaves the event loop free while gh answers, and keeps its failures (#705)', async () => {
    const url = 'https://github.com/acme/app/pull/7';
    const slow = temp('gru-slow-gh-');
    writeFileSync(join(slow, 'gh'), `#!/bin/sh\nsleep 0.4\nexec '${join(fakeGh('the body'), 'gh')}' "$@"\n`);
    chmodSync(join(slow, 'gh'), 0o755);
    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);
    try {
      const identity = await withPath(slow, () => defaultPrHeadProbe({ prUrl: url, repoPath: '', branchRef: '' }));
      expect(identity).toEqual({ headRefName: 'feature/x', headSha: 'c'.repeat(40), body: 'the body' });
    } finally {
      clearInterval(timer);
    }
    // A synchronous gh would have held every timer until it returned.
    expect(ticks).toBeGreaterThan(0);

    const failing = temp('gru-failing-gh-');
    writeFileSync(join(failing, 'gh'), '#!/bin/sh\necho "HTTP 404: Not Found" >&2\nexit 4\n');
    chmodSync(join(failing, 'gh'), 0o755);
    await expect(withPath(failing, () => defaultPrHeadProbe({ prUrl: url, repoPath: '', branchRef: '' })))
      .rejects.toThrow('gh api pull identity exited 4: HTTP 404: Not Found');
    // A gh a signal ended keeps the message it had, its stderr cut at 300.
    const killed = temp('gru-killed-gh-');
    writeFileSync(join(killed, 'gh'), `#!/bin/sh\nprintf 'x%.0s' $(seq 1 400) >&2\nkill -9 $$\n`);
    chmodSync(join(killed, 'gh'), 0o755);
    const signalled = await withPath(killed, () => defaultPrHeadProbe({ prUrl: url, repoPath: '', branchRef: '' })).then(
      () => null,
      (error: unknown) => (error as Error).message,
    );
    expect(signalled).toBe(`gh api pull identity exited null: ${'x'.repeat(300)}`);
    const previous = process.env['PATH'];
    process.env['PATH'] = temp('gru-no-gh-');
    try {
      await expect(defaultPrHeadProbe({ prUrl: url, repoPath: '', branchRef: '' }))
        .rejects.toThrow(/^gh is unavailable \(Error: spawn gh ENOENT\) — cannot verify the pull request head$/u);
    } finally {
      process.env['PATH'] = previous;
    }
  });

  it('the GitHub head probe gives gh 30 s, ends one that does not answer, and says so (#705)', async () => {
    const url = 'https://github.com/acme/app/pull/7';
    const bounds: number[] = [];
    const noAnswer = defaultPrHeadProbe({ prUrl: url, repoPath: '', branchRef: '' }, {
      runGh: async (_args, timeoutMs) => {
        bounds.push(timeoutMs);
        return { error: Object.assign(new Error('Command failed: gh api'), { killed: true, code: null, signal: 'SIGTERM' }), stdout: '', stderr: '' };
      },
    });
    await expect(noAnswer).rejects.toThrow('gh is unavailable (no answer within 30000 ms) — cannot verify the pull request head');
    expect(bounds).toEqual([30_000]);
    // The real runner ends a gh that never answers at the bound it is given
    // (200 ms here, against a gh that would sleep 30 s).
    const silent = temp('gru-silent-gh-');
    writeFileSync(join(silent, 'gh'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(join(silent, 'gh'), 0o755);
    const ended = await withPath(silent, () => runGh(['api', 'repos/acme/app/pulls/7'], 200));
    expect(ended.error?.killed).toBe(true);
  });

  it('the GitHub probes read the description through gh end to end: tabs, blank lines and CRLF survive', async () => {
    expect(GITHUB_PR_IDENTITY_JQ).toBe('([.head.ref,.head.sha] | @tsv), (.body // "")');
    const url = 'https://github.com/acme/app/pull/7';
    expect(parseGitHubPrIdentity(`feature/x\t${'B'.repeat(40)}\nline one\n\nline\tthree\n`, url))
      .toEqual({ headRefName: 'feature/x', headSha: 'b'.repeat(40), body: 'line one\n\nline\tthree' });
    expect(() => parseGitHubPrIdentity('feature/x\tnot-a-sha\nbody\n', url)).toThrow(/did not report a commit head/u);
    const body = 'Tests:\r\n- `test/a.test.ts` › **a\tname**\r\n\r\nCI: all 3 checks passed.';
    const gh = fakeGh(body);
    const identity = await withPath(gh, () => defaultPrHeadProbe({ prUrl: url, repoPath: '', branchRef: '' }));
    expect(identity).toEqual({ headRefName: 'feature/x', headSha: 'c'.repeat(40), body });
    expect(await withPath(gh, () => readGitHubPrBody(url))).toBe(body);
    expect(await withPath(fakeGh(''), () => readGitHubPrBody(url))).toBe('');
    expect(await withPath(gh, () => readGitHubCommitStatusCount(url, 'd'.repeat(40)))).toBe(2);
    expect(await withPath(gh, () => readGitHubCommitStatusCount(url, 'not-a-sha'))).toBeNull();
    // Not a GitHub pull request, or gh failing: no body (the gate fails open).
    expect(await readGitHubPrBody('https://gitlab.example.test/o/r/-/merge_requests/3')).toBeNull();
    const broken = temp('gru-broken-gh-');
    writeFileSync(join(broken, 'gh'), '#!/bin/sh\nexit 4\n');
    chmodSync(join(broken, 'gh'), 0o755);
    expect(await withPath(broken, () => readGitHubPrBody(url))).toBeNull();
    expect(await withPath(broken, () => readGitHubCommitStatusCount(url, 'd'.repeat(40)))).toBeNull();
  });

  it('ignores claims and citations inside GC host-owned PR sections (#746)', () => {
    const host = [
      '<!-- gc-test-checklist:begin (written by Gru Command; edits inside are replaced) -->',
      'Game test checklist — frozen at aaaaaaaaaaaa',
      '',
      'CI: all 99 checks passed.',
      '',
      '- `test/no-such.test.ts` › **a name nobody declared anywhere**',
      '<!-- gc-test-checklist:end -->',
    ].join('\n');
    expect(found(`${host}\n\nCI: all 15 checks passed.`)).toEqual([]);
    // The line count is preserved: a real claim after the section is judged on its real line.
    const body = `${host}\n\nCI: all 99 checks passed.`;
    const result = run(body);
    expect(result.findings.map((finding) => [finding.check, finding.line])).toEqual([['pr-body-ci-count', 9]]);
    // Damaged/stray markers still blank only host lines, never real prose.
    const media = '<!-- gc-media:begin (written by Gru Command; edits inside are replaced) -->\nCI: all 99 checks passed.\n<!-- gc-media:end -->';
    expect(found(`${media}\n\nNo findings.`)).toEqual([]);
  });

  it('the CLI checks a body file against a checkout and a rollup, exiting 1 on findings, 0 when clean and 2 on usage', () => {
    const dir = temp('gru-pr-evidence-');
    const good = join(dir, 'good.md');
    const bad = join(dir, 'bad.md');
    const rollup = join(dir, 'rollup.json');
    const gitlab = join(dir, 'gitlab.json');
    writeFileSync(good, REAL_BODY);
    writeFileSync(bad, `${REAL_BODY}\nAlso \`test/release-version.test.ts\` › **a test that was never written**.\n\nCI: all 16 checks passed.\n`);
    writeFileSync(rollup, JSON.stringify(greenRecord(15)));
    writeFileSync(gitlab, JSON.stringify(greenRecord(1, SHA, 'gitlab.mr-observed')));
    const cli = (args: readonly string[]) => spawnSync(process.execPath, [SCRIPT, '--repo', ROOT, ...args], { encoding: 'utf-8' });

    const clean = cli(['--body', good, '--rollup', rollup]);
    expect(clean.status, clean.stderr).toBe(0);
    expect(clean.stdout).toContain('1 CI count claim(s) and 3 test citation(s) checked: no findings');
    const refused = cli(['--body', bad, '--rollup', rollup, '--statuses', '0']);
    expect(refused.status, refused.stderr).toBe(1);
    expect(refused.stdout).toContain('[pr-body-ci-count] line 14: the PR body claims 16 CI checks');
    expect(refused.stdout).toContain('[pr-body-cited-test] line 12: the PR body cites the test "a test that was never written"');
    expect(refused.stdout).toContain(PR_EVIDENCE_OPT_OUT);
    // Without --statuses a claim above the check runs is noted, not refused;
    // with the head's real status count it may be true.
    const noStatuses = cli(['--body', bad, '--rollup', rollup]);
    expect(noStatuses.stdout).not.toContain('[pr-body-ci-count]');
    expect(noStatuses.stderr).toContain('commit statuses could not be read');
    expect(cli(['--body', bad, '--rollup', rollup, '--statuses', '1']).stdout).not.toContain('[pr-body-ci-count]');
    expect(cli(['--body', good, '--statuses', 'many']).status).toBe(2);
    const noRollup = cli(['--body', bad]);
    expect(noRollup.status).toBe(1);
    expect(noRollup.stdout).not.toContain('[pr-body-ci-count]');
    expect(noRollup.stderr).toContain('no green rollup given');
    const gitlabRollup = cli(['--body', bad, '--rollup', gitlab]);
    expect(gitlabRollup.stdout).not.toContain('[pr-body-ci-count]');
    expect(gitlabRollup.stderr).toContain('not a green GitHub check-run record');
    const optedOut = join(dir, 'opted-out.md');
    writeFileSync(optedOut, `${readFileSync(bad, 'utf-8')}\n${PR_EVIDENCE_OPT_OUT}\n`);
    const skipped = cli(['--body', optedOut, '--rollup', rollup]);
    expect(skipped.status, skipped.stderr).toBe(0);
    expect(skipped.stdout).toContain('nothing checked');
    const usage = cli([]);
    expect(usage.status).toBe(2);
    expect(usage.stderr).toContain('missing --body');
    const badRev = cli(['--body', good, '--rev', 'no-such-revision']);
    expect(badRev.status).toBe(2);
    expect(badRev.stderr).toContain('does not name a commit');
  });
});
