#!/usr/bin/env node
/**
 * Page reads of the job table before and after the briefing left the row
 * (migration 42), on a private fixture. See docs/EVENT-LOOP-STALLS.md.
 *
 * Builds a ledger with the migrations before `job-briefing-table`, seeds 1 157
 * jobs with an 11 200-character briefing each and every column added after it
 * set, then measures page-cache misses (`sqlite3`, `.stats on`, a new process
 * for each query) for `SELECT *`, for the SQL `LedgerApi.listJobs` runs, and
 * for the nine columns stored before `briefing`. It then opens the ledger with
 * all migrations and measures again, and once more on a `VACUUM`ed copy, which
 * the migration itself never does.
 *
 * Needs the build (dist/) and the `sqlite3` command-line tool.
 *
 * usage: node tools/measure-briefing-pages.mjs
 */
import { spawnSync } from 'node:child_process';
import console from 'node:console';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL, URL } from 'node:url';

const JOBS = 1157;
const BRIEFING_CHARS = 11_200;
const NINE = 'id, repo, title, status, base_branch, pr_url, note, created_at, updated_at';

function fail(message) {
  process.stderr.write(`measure-briefing-pages: ${message}\n`);
  process.exit(2);
}

const distRoot = new URL('../dist/', import.meta.url);
if (!existsSync(new URL('ledger/db.js', distRoot))) fail('dist/ is not built — run `npm run build` first');
if (spawnSync('sqlite3', ['-version']).status !== 0) fail('the sqlite3 command-line tool is needed (it reports page-cache misses)');
const load = (module) => import(pathToFileURL(new URL(module, distRoot).pathname).href);
const { LedgerDb, MIGRATIONS } = await load('ledger/db.js');
const { LedgerApi } = await load('ledger/api.js');
const sideTableAt = MIGRATIONS.findIndex((migration) => migration.name === 'job-briefing-table');
if (sideTableAt === -1) fail('this build has no job-briefing-table migration');

const work = mkdtempSync(join(tmpdir(), 'gru-briefing-pages-'));
mkdirSync(join(work, 'ledger'), { recursive: true });
const ledgerPath = join(work, 'ledger', 'ledger.db');

function seed(db) {
  const briefing = 'Acceptance item in a production-sized briefing. '.repeat(240).slice(0, BRIEFING_CHARS);
  db.exec('BEGIN');
  const insert = db.prepare(
    `INSERT INTO jobs (id, repo, title, status, base_branch, pr_url, note, briefing, display_name, deliverable,
       commissioner, target_ref, target_sha, parent_job_id, created_at, updated_at)
     VALUES (?, 'gru-command', ?, 'working', 'main', ?, NULL, ?, ?, 'pr', 'gru', ?, ?, ?, ?, ?)`,
  );
  for (let index = 0; index < JOBS; index += 1) {
    const id = `job-${String(index).padStart(4, '0')}`;
    const pr = `https://github.com/acme/gru-command/pull/${index + 1}`;
    const at = `2026-11-27T12:00:${String(index % 60).padStart(2, '0')}.000Z`;
    insert.run(id, `Heist ${id}`, pr, briefing, `Heist ${index}`, pr, 'a'.repeat(40), index === 0 ? null : 'job-0000', at, at);
  }
  db.exec('COMMIT');
}

/** The SQL `listJobs` runs on this ledger, so the measured read is the real one. */
function sharedReadSql(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  const seen = [];
  const original = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function patched(sql, ...rest) { seen.push(sql); return original.call(this, sql, ...rest); };
  try {
    new LedgerApi(db, {}).listJobs();
  } finally {
    DatabaseSync.prototype.prepare = original;
    db.close();
  }
  const read = seen.find((sql) => /\bFROM\s+jobs\b/iu.test(sql));
  if (read === undefined) fail('listJobs issued no jobs read');
  return read;
}

function misses(path, sql) {
  const run = spawnSync('sqlite3', [path], { input: `.stats on\n${sql};\n`, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const found = /Page cache misses:\s+(\d+)/u.exec(run.stdout ?? '');
  if (run.status !== 0 || found === null) fail(`sqlite3 gave no page-cache count: ${(run.stderr ?? '').slice(0, 300)}`);
  return Number(found[1]);
}

function report(label, path) {
  const shared = sharedReadSql(path);
  const db = new DatabaseSync(path, { readOnly: true });
  const pragma = (name) => Object.values(db.prepare(`PRAGMA ${name}`).get())[0];
  const jobPages = (pagetype) => db.prepare('SELECT count(*) AS n FROM dbstat WHERE name = \'jobs\' AND pagetype = ?').get(pagetype).n;
  const overflow = jobPages('overflow');
  const leaves = jobPages('leaf');
  const pageCount = pragma('page_count');
  const free = pragma('freelist_count');
  db.close();
  console.log(`\n${label}`);
  console.log(`  file ${(statSync(path).size / 1_048_576).toFixed(1)} MiB, ${pageCount} pages (${free} free); jobs holds ${leaves} leaf pages and ${overflow} overflow pages`);
  const rows = [
    ['SELECT *', 'SELECT * FROM jobs ORDER BY updated_at DESC, id'],
    ['the shared read (listJobs)', shared],
    ['the nine columns before briefing', `SELECT ${NINE} FROM jobs ORDER BY updated_at DESC, id`],
  ];
  for (const [name, sql] of rows) console.log(`  ${name.padEnd(34)} ${String(misses(path, sql)).padStart(6)} page-cache misses`);
}

try {
  const old = new LedgerDb(work, { migrations: MIGRATIONS.slice(0, sideTableAt), log: () => {} });
  seed(old.handle);
  old.close();
  console.log(`fixture: ${JOBS} jobs, a ${BRIEFING_CHARS}-character briefing each, every later column set (the first job has no parent)`);
  report(`before: schema ${sideTableAt}`, ledgerPath);

  // The migration alone: the copy taken before it is measured by
  // tools/measure-migration-copy.mjs.
  const started = performance.now();
  new LedgerDb(work, { log: () => {}, copyBeforeMigration: false }).close();
  console.log(`\nopening with every migration took ${(performance.now() - started).toFixed(0)} ms (no copy before it)`);
  report(`after migration ${sideTableAt + 1}, no VACUUM`, ledgerPath);

  const vacuumed = join(work, 'vacuumed.db');
  copyFileSync(ledgerPath, vacuumed);
  const copy = new DatabaseSync(vacuumed);
  copy.exec('VACUUM');
  copy.close();
  report('the same ledger after a VACUUM (for comparison; the migration never runs one)', vacuumed);
} finally {
  rmSync(work, { recursive: true, force: true });
}
