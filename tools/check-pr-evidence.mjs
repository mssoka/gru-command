#!/usr/bin/env node
/**
 * Check a pull-request body's evidence against the repository (issue #635).
 *
 * The checks live in src/review-inputs/pr-evidence.ts (see its header for
 * the exact rules): `pr-body-ci-count` compares explicit CI check-count
 * claims with a recorded rollup, and `pr-body-cited-test` proves every test
 * the body cites next to a quoted name exists at the head with that name.
 * Perkins runs the same checks at review admission (and route-B review
 * dispatch runs them before a lens job exists); this CLI lets a minion check
 * a body before it requests the review. Built for GitHub pull requests on
 * npm/vitest repositories (GC's own). A body carrying
 * `<!-- gru-command: evidence-checks off -->` is not checked.
 *
 * usage: node tools/check-pr-evidence.mjs --body <file|-> [--repo <dir>]
 *          [--rev <commit>] [--rollup <json file>] [--statuses <n>]
 *   --body    the PR body (`-` reads stdin)
 *   --repo    the repository checkout (default: the current directory)
 *   --rev     read cited files at this commit instead of the working tree
 *   --rollup  the recorded CI rollup: a CI evidence record
 *             ({"state":"green","sourceKind":"github.ci-green","checks":[…]}),
 *             a github.ci-green payload ({"checks"|"runs":[…]}) or an array
 *             of check names. It is judged like admission's frozen record
 *             (rollupFromCiRecord): only a green GitHub check-run record of
 *             1–49 runs. Without one, count claims are not checked.
 *   --statuses the head's legacy commit-status count (`gh api
 *             repos/o/r/commits/<sha>/status --jq .total_count`): GitHub's
 *             "All N checks" counts them beside check runs. A claim above
 *             the check runs is refused only when it also exceeds runs plus
 *             statuses; without --statuses such a claim is noted, not refused.
 *
 * Exit 0 = no findings; 1 = findings; 2 = usage error or unreadable input.
 * Needs the build (it runs dist/review-inputs/pr-evidence.js).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOL = 'check-pr-evidence';
const here = dirname(fileURLToPath(import.meta.url));

function fail(message, code) {
  process.stderr.write(`${TOOL}: ${message}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
let bodyFile = null;
let repo = process.cwd();
let rev = null;
let rollupFile = null;
let statuses = null;
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '-h' || arg === '--help') {
    process.stdout.write(
      'usage: node tools/check-pr-evidence.mjs --body <file|-> [--repo <dir>] [--rev <commit>] [--rollup <json file>] [--statuses <n>]\n' +
        '  Checks pr-body-ci-count (claimed CI check counts) and pr-body-cited-test (cited tests exist at the head).\n',
    );
    process.exit(0);
  }
  if (!['--body', '--repo', '--rev', '--rollup', '--statuses'].includes(arg)) {
    fail(arg.startsWith('-') ? `unknown option: ${arg}` : `unexpected argument: ${arg}`, 2);
  }
  const value = args[index + 1];
  if (value === undefined || value === '') fail(`${arg} requires a value`, 2);
  index += 1;
  if (arg === '--body') bodyFile = value;
  else if (arg === '--repo') repo = resolve(value);
  else if (arg === '--rev') rev = value;
  else if (arg === '--statuses') {
    if (!/^\d+$/u.test(value)) fail('--statuses requires a non-negative integer', 2);
    statuses = Number(value);
  } else rollupFile = resolve(value);
}
if (bodyFile === null) fail('missing --body <file> (the PR body; - reads stdin)', 2);

const modulePath = join(here, '..', 'dist', 'review-inputs', 'pr-evidence.js');
if (!existsSync(modulePath)) fail('dist/review-inputs/pr-evidence.js is missing — run npm run build first', 2);
const { checkPrEvidence, rollupFromCiRecord } = await import(pathToFileURL(modulePath).href);

let body;
try {
  body = readFileSync(bodyFile === '-' ? 0 : resolve(bodyFile), 'utf-8');
} catch (error) {
  fail(`cannot read the body ${bodyFile}: ${error instanceof Error ? error.message : String(error)}`, 2);
}

let rollup = null;
if (rollupFile !== null) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(rollupFile, 'utf-8'));
  } catch (error) {
    fail(`cannot read the rollup ${rollupFile}: ${error instanceof Error ? error.message : String(error)}`, 2);
  }
  const list = Array.isArray(parsed) ? parsed : parsed?.runs ?? parsed?.checks;
  if (!Array.isArray(list)) fail(`the rollup ${rollupFile} carries no checks/runs array`, 2);
  const checks = list.map((entry) => ({ name: String(typeof entry === 'object' && entry !== null ? entry.name : entry), url: null }));
  // A full evidence record is judged as recorded; a bare payload or name list
  // is a green GitHub check-run observation.
  const record = !Array.isArray(parsed) && typeof parsed.state === 'string'
    ? { ...parsed, checks }
    : { state: 'green', sourceKind: 'github.ci-green', sha: Array.isArray(parsed) ? null : parsed.sha ?? null, checks };
  rollup = rollupFromCiRecord(record);
  if (rollup === null) {
    process.stderr.write(`${TOOL}: the rollup is not a green GitHub check-run record of 1-49 runs — count claims not checked\n`);
  }
}

function git(argv) {
  return spawnSync('git', ['-C', repo, ...argv], {
    encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, timeout: 30_000, env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C' },
  });
}

if (!existsSync(repo) || !statSync(repo).isDirectory()) fail(`--repo ${repo} is not a directory`, 2);
if (rev !== null) {
  const probe = git(['rev-parse', '--verify', `${rev}^{commit}`]);
  if (probe.status !== 0) fail(`--rev ${rev} does not name a commit in ${repo}`, 2);
}

const readFile = (path) => {
  if (rev !== null) {
    const result = git(['cat-file', 'blob', `${rev}:${path}`]);
    if (result.status === 0) return result.stdout;
    if (/does not exist|Not a valid object name|exists on disk, but not in|outside repository|is not a blob/u.test(result.stderr ?? '')) return null;
    throw new Error(`git cat-file ${rev}:${path} exited ${String(result.status)}: ${(result.stderr ?? '').trim()}`);
  }
  const full = resolve(repo, path);
  if (relative(repo, full).startsWith(`..${sep}`)) return null;
  if (!existsSync(full) || !statSync(full).isFile()) return null;
  return readFileSync(full, 'utf-8');
};

let tree;
/** Every path at the head, or null when it cannot be listed (bare test
 * names are then not checked). */
const listFiles = () => {
  if (tree !== undefined) return tree;
  const listed = rev !== null ? git(['ls-tree', '-r', '--name-only', rev]) : git(['ls-files', '--cached', '--others', '--exclude-standard']);
  if (listed.status === 0 && listed.error === undefined) {
    tree = listed.stdout.split('\n').filter((line) => line !== '');
    return tree;
  }
  if (rev !== null) {
    tree = null;
    return tree;
  }
  // Not a git checkout: walk the tree (skipping dependencies and builds).
  tree = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) tree.push(relative(repo, full).split(sep).join('/'));
    }
  };
  walk(repo);
  return tree;
};
const findFiles = (basename) => {
  const listed = listFiles();
  return listed === null ? null : listed.filter((path) => path === basename || path.endsWith(`/${basename}`));
};

const result = checkPrEvidence({ body, rollup, statuses, readFile, findFiles, head: rev });
if (result.optedOut) {
  process.stdout.write('the body carries <!-- gru-command: evidence-checks off -->: nothing checked\n');
  process.exit(0);
}
for (const note of result.notes) process.stderr.write(`${TOOL}: not checked: ${note}\n`);
for (const finding of result.findings) process.stdout.write(`[${finding.check}] ${finding.detail}\n`);
if (result.findings.length > 0) {
  process.stdout.write('A false positive? Add <!-- gru-command: evidence-checks off --> to the body to skip both checks.\n');
}
const summary = `${result.ciClaims} CI count claim(s) and ${result.citations} test citation(s) checked${rollup === null ? ' (no green rollup given: counts not compared)' : ''}`;
if (result.findings.length > 0) fail(`${result.findings.length} finding(s); ${summary}`, 1);
process.stdout.write(`${summary}: no findings\n`);
