#!/usr/bin/env node
/**
 * Reproduction for docs/EVENT-LOOP-STALLS.md: what a board snapshot costs.
 *
 * Copies the live ledger (never opens it for writing), then reports two things
 * on that copy:
 *
 *  - the shared job read: `SELECT * FROM jobs` (every column, briefing
 *    included) against the same projection without `briefing` — the payload
 *    every on-loop pass used to materialise, and what the callers use;
 *  - every SQL statement one `BoardEngine.snapshot()` issues, counted and
 *    grouped by shape, split into the first (cold) pass and the steady-state
 *    one, with the statements that select `briefing` named separately.
 *
 * Run it on a candidate (`node tools/measure-board-snapshot.mjs` after
 * `npm run build`) and on the base commit to see the difference the narrowing
 * and the batched reads make.
 *
 * usage: node tools/measure-board-snapshot.mjs [--db <ledger.db>] [--keep]
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';

const args = process.argv.slice(2);
const opt = (name) => {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
};
const keep = args.includes('--keep');
const source = opt('--db') ?? join(process.env.HOME ?? '', '.gru-command', 'ledger', 'ledger.db');
const distRoot = new URL('../dist/', import.meta.url);

if (!existsSync(source)) {
  process.stderr.write(`no ledger at ${source} — pass --db <path>\n`);
  process.exit(2);
}
for (const module of ['board/engine.js', 'ledger/api.js', 'ledger/db.js', 'events/bus.js']) {
  if (!existsSync(new URL(module, distRoot))) {
    process.stderr.write(`dist/ is not built (missing ${module}) — run \`npm run build\` first\n`);
    process.exit(2);
  }
}

const { BoardEngine } = await import(pathToFileURL(new URL('board/engine.js', distRoot).pathname).href);
const { LedgerApi } = await import(pathToFileURL(new URL('ledger/api.js', distRoot).pathname).href);
const { LedgerDb } = await import(pathToFileURL(new URL('ledger/db.js', distRoot).pathname).href);
const { EventBus } = await import(pathToFileURL(new URL('events/bus.js', distRoot).pathname).href);

const workDir = mkdtempSync(join(tmpdir(), 'gru-board-snapshot-'));
mkdirSync(join(workDir, 'ledger'), { recursive: true });
const copyPath = join(workDir, 'ledger', 'ledger.db');
const live = new DatabaseSync(source, { readOnly: true });
live.prepare('VACUUM INTO ?').run(copyPath);
live.close();

/** The projection without `briefing`: every other `jobs` column, in schema order. */
const NARROW = 'id, repo, title, status, base_branch, pr_url, note, created_at, updated_at, display_name, deliverable, commissioner, target_ref, target_sha, parent_job_id';

function readCosts() {
  const db = new DatabaseSync(copyPath, { readOnly: true });
  const totals = db.prepare('SELECT count(*) AS jobs, sum(length(briefing)) AS briefing_bytes, max(length(briefing)) AS longest FROM jobs').get();
  const time = (label, sql) => {
    const started = performance.now();
    const rows = db.prepare(sql).all();
    const ms = performance.now() - started;
    const bytes = rows.reduce((total, row) => total + JSON.stringify(row).length, 0);
    process.stdout.write(`  ${label.padEnd(18)} ${ms.toFixed(1).padStart(7)} ms  ${String(rows.length).padStart(5)} rows  ${(bytes / 1_048_576).toFixed(1)} MB of JS rows\n`);
    return ms;
  };
  process.stdout.write(`\nledger: ${source}\n  ${totals.jobs} jobs, ${(Number(totals.briefing_bytes) / 1_048_576).toFixed(1)} MB of briefing (longest ${totals.longest} bytes), copy ${(statSync(copyPath).size / 1_048_576).toFixed(0)} MB\n`);
  process.stdout.write('\nthe shared job read (warm page cache):\n');
  time('SELECT *', 'SELECT * FROM jobs ORDER BY updated_at DESC, id');
  time('without briefing', `SELECT ${NARROW} FROM jobs ORDER BY updated_at DESC, id`);
  db.close();
}

function statementCosts() {
  const statements = [];
  const proto = DatabaseSync.prototype;
  const prepare = proto.prepare;
  const exec = proto.exec;
  proto.prepare = function patched(sql, ...rest) { statements.push(sql); return prepare.call(this, sql, ...rest); };
  proto.exec = function patched(sql, ...rest) { statements.push(sql); return exec.call(this, sql, ...rest); };
  const db = new LedgerDb(workDir, { log: () => {} });
  const bus = new EventBus();
  const api = new LedgerApi(db.handle, { bus });
  const engine = new BoardEngine({ ledger: api, bus });
  const pass = (label) => {
    statements.length = 0;
    const started = performance.now();
    const snapshot = engine.snapshot();
    const ms = performance.now() - started;
    const jobs = snapshot.repos.reduce((total, repo) => total + repo.jobs.length, 0);
    const briefing = statements.filter((sql) => /\bFROM\s+jobs\b/iu.test(sql) && (/\bbriefing\b/iu.test(sql) || /\bSELECT\s+(\*|[a-z_]+\.\*)/iu.test(sql)));
    process.stdout.write(`\n${label}: ${statements.length} statements, ${ms.toFixed(1)} ms, ${jobs} jobs on the board, ${briefing.length} statement(s) selecting briefing\n`);
    return [...statements];
  };
  pass('first snapshot (cold: also reconciles the mailbox projection)');
  const steady = pass('steady-state snapshot');
  const shapes = new Map();
  for (const sql of steady) {
    const key = sql.replace(/\s+/gu, ' ').slice(0, 120);
    shapes.set(key, (shapes.get(key) ?? 0) + 1);
  }
  for (const [sql, count] of [...shapes.entries()].sort((left, right) => right[1] - left[1])) {
    process.stdout.write(`  ${String(count).padStart(5)} × ${sql}\n`);
  }
  proto.prepare = prepare;
  proto.exec = exec;
}

try {
  readCosts();
  statementCosts();
} finally {
  if (!keep) rmSync(workDir, { recursive: true, force: true });
  else process.stdout.write(`\nkept ${workDir}\n`);
}
