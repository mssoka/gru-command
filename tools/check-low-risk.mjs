#!/usr/bin/env node
/**
 * Judge whether a change is low-risk the way GC's automatic merge does
 * (issues #702 and #711; docs/CONFIG.md, "Automatic merging"): only
 * documentation, tests or wording (a mechanical first filter; a wording
 * change still needs Perkins's confirmation). The rules live in
 * src/dispatch/low-risk.ts.
 *
 * usage: node tools/check-low-risk.mjs [--repo <dir>] [--rules-at <commit>] [--target <commit>] <base> <head>
 *   Judges base..head, the way a pull request whose head is <head> and whose
 *   merge base with its target is <base> is judged. --rules-at names the
 *   commit whose .gru-command/worktree.toml gives the documentation globs
 *   (GC uses the commit the work started from; default: <base>). --target
 *   names the target branch's newest commit, which proves <base> is the only
 *   merge base when the change holds a merge commit. Prints the judgement as
 *   JSON. Exit 0 = low-risk, 1 = not low-risk, 2 = usage error.
 *
 * usage: node tools/check-low-risk.mjs [--repo <dir>] --merges-since <YYYY-MM-DD> [--branch <name>] [--json]
 *   Judges every merge commit on <branch>'s first-parent line since the date
 *   (default branch: main), each as merge-base(first parent, second parent)
 *   .. second parent, with the first parent as the target and the rules at
 *   that merge base. Prints counts only: how many
 *   would qualify in each class and the most common first reasons for a
 *   refusal (--json adds one line per merge, with commit ids and the first
 *   path that waits). It reads local commits only and never fetches.
 *
 * Needs the build (it runs dist/dispatch/low-risk.js).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const TOOL = 'check-low-risk';
const here = dirname(fileURLToPath(import.meta.url));
/** A judgement on the command line may take longer than the service's. */
const DEADLINE_MS = 60_000;

function fail(message, code) {
  process.stderr.write(`${TOOL}: ${message}\n`);
  process.exit(code);
}

const args = process.argv.slice(2);
let repo = process.cwd();
let rulesAt = null;
let target = null;
let since = null;
let branch = 'main';
let json = false;
const commits = [];
for (let index = 0; index < args.length; index += 1) {
  const arg = args[index];
  if (arg === '-h' || arg === '--help') {
    process.stdout.write(
      'usage: node tools/check-low-risk.mjs [--repo <dir>] [--rules-at <commit>] [--target <commit>] <base> <head>\n' +
        '       node tools/check-low-risk.mjs [--repo <dir>] --merges-since <YYYY-MM-DD> [--branch <name>] [--json]\n',
    );
    process.exit(0);
  }
  if (arg === '--json') {
    json = true;
    continue;
  }
  if (!arg.startsWith('-')) {
    commits.push(arg);
    continue;
  }
  if (!['--repo', '--rules-at', '--target', '--merges-since', '--branch'].includes(arg)) fail(`unknown option: ${arg}`, 2);
  const value = args[index + 1];
  if (value === undefined || value === '') fail(`${arg} requires a value`, 2);
  index += 1;
  if (arg === '--repo') repo = resolve(value);
  else if (arg === '--rules-at') rulesAt = value;
  else if (arg === '--target') target = value;
  else if (arg === '--branch') branch = value;
  else {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) fail('--merges-since requires a date as YYYY-MM-DD', 2);
    since = value;
  }
}
if (!existsSync(repo) || !statSync(repo).isDirectory()) fail(`--repo ${repo} is not a directory`, 2);
if (since === null && commits.length !== 2) fail('give two commits, <base> <head>, or --merges-since <date>', 2);
if (since !== null && (commits.length > 0 || rulesAt !== null || target !== null)) fail('--merges-since takes no commits, no --rules-at and no --target', 2);

const modulePath = join(here, '..', 'dist', 'dispatch', 'low-risk.js');
if (!existsSync(modulePath)) fail('dist/dispatch/low-risk.js is missing — run npm run build first', 2);
const { classifyLowRiskChange } = await import(pathToFileURL(modulePath).href);

function git(argv) {
  const result = spawnSync('git', ['-C', repo, ...argv], {
    encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024, timeout: 60_000, env: { ...process.env, LC_ALL: 'C', LANGUAGE: 'C', GIT_NO_LAZY_FETCH: '1' },
  });
  if (result.status !== 0) fail(`git ${argv.join(' ')} exited ${String(result.status)}: ${(result.stderr ?? '').trim()}`, 2);
  return result.stdout.trim();
}

function judge(base, head, rules, tip) {
  return classifyLowRiskChange({ repoPath: repo, base, head, target: tip, rulesAt: rules, deadlineMs: DEADLINE_MS });
}

if (since === null) {
  const [base, head] = commits;
  const judgement = judge(base, head, rulesAt ?? base, target);
  process.stdout.write(`${JSON.stringify(judgement, null, 2)}\n`);
  process.exit(judgement.lowRisk ? 0 : 1);
}

const merges = git(['log', '--first-parent', '--merges', `--since=${since}T00:00:00`, '--format=%H %P', branch])
  .split('\n').filter((line) => line !== '').map((line) => line.split(' '));
const qualify = { documentation: 0, test: 0, wording: 0, mixed: 0 };
const reasons = new Map();
let judged = 0;
let lowRisk = 0;
for (const [merge, first, second] of merges) {
  if (second === undefined) continue;
  const base = git(['merge-base', first, second]);
  const judgement = judge(base, second, base, first);
  judged += 1;
  if (judgement.lowRisk) {
    lowRisk += 1;
    const classes = new Set(judgement.files.map((file) => file.class));
    qualify[classes.size === 1 ? [...classes][0] : 'mixed'] += 1;
  } else {
    reasons.set(judgement.reason, (reasons.get(judgement.reason) ?? 0) + 1);
  }
  if (json) {
    process.stdout.write(`${JSON.stringify({ merge, base, head: second, lowRisk: judgement.lowRisk, reason: judgement.lowRisk ? null : judgement.reason, path: judgement.lowRisk ? null : judgement.path })}\n`);
  }
}
const summary = {
  since,
  branch,
  merges: judged,
  lowRisk,
  byClass: qualify,
  firstRefusals: [...reasons.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).map(([reason, count]) => ({ reason, count })),
};
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
