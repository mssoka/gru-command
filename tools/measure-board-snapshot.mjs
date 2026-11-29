#!/usr/bin/env node
/**
 * Reproduction for docs/EVENT-LOOP-STALLS.md: what a board snapshot costs.
 *
 * Copies a ledger (never opens it for writing), or builds the regression
 * test's fixture, then reports on that private ledger:
 *
 *  - the shared job read: `SELECT * FROM jobs` against the projection without
 *    `briefing`. Before migration 42 `SELECT *` carries every briefing — the
 *    payload every on-loop pass used to materialise; after it, no `jobs` row
 *    holds one. The bytes and times are of the rows returned; for pages read
 *    see tools/measure-briefing-pages.mjs;
 *  - every SQL statement each on-loop pass issues, with the statements that
 *    select `briefing` counted separately: `BoardEngine.snapshot()` first
 *    (cold) and steady-state, then one mailbox projection, one GitHub poll's
 *    tracked-lane read and one Silas digest. The steady-state snapshot and
 *    the last two are also grouped by statement shape.
 *
 * `--fixture` seeds what `test/ledger-shared-reads.test.ts` seeds: 1 157
 * `working` jobs, each with an 11 200-byte briefing, a GitHub PR and
 * `--rounds` verdict-posted rounds and `--lanes` worktree rows (default 1 of
 * each). Run it on a candidate (after `npm run build`) and on the base commit
 * (copy this file into that tree) to see the difference: it seeds and reads
 * the briefing wherever that tree's schema keeps it.
 *
 * usage: node tools/measure-board-snapshot.mjs [--db <ledger.db>] [--keep]
 *        node tools/measure-board-snapshot.mjs --fixture [--rounds <n>] [--lanes <n>] [--keep]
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
const fixture = args.includes('--fixture');
const count = (name) => {
  const value = Number(opt(name) ?? 1);
  if (!Number.isInteger(value) || value < 0 || value > 9) {
    process.stderr.write(`${name} takes a whole number from 0 to 9, got ${opt(name)}\n`);
    process.exit(2);
  }
  return value;
};
const FIXTURE_JOBS = 1157;
const BRIEFING_BYTES = 11_200;
const roundsPerJob = count('--rounds');
const lanesPerJob = count('--lanes');
const source = fixture
  ? `the ${FIXTURE_JOBS}-job fixture (${roundsPerJob} round(s), ${lanesPerJob} lane(s) per job)`
  : opt('--db') ?? join(process.env.HOME ?? '', '.gru-command', 'ledger', 'ledger.db');
const distRoot = new URL('../dist/', import.meta.url);

if (!fixture && !existsSync(source)) {
  process.stderr.write(`no ledger at ${source} — pass --db <path> or --fixture\n`);
  process.exit(2);
}
const MODULES = ['board/engine.js', 'ledger/api.js', 'ledger/db.js', 'events/bus.js', 'gru-mailbox/projection.js',
  'dispatch/github-poll.js', 'dispatch/silas-driver.js', 'config.js'];
for (const module of MODULES) {
  if (!existsSync(new URL(module, distRoot))) {
    process.stderr.write(`dist/ is not built (missing ${module}) — run \`npm run build\` first\n`);
    process.exit(2);
  }
}

const load = (module) => import(pathToFileURL(new URL(module, distRoot).pathname).href);
const { BoardEngine } = await load('board/engine.js');
const { LedgerApi } = await load('ledger/api.js');
const { LedgerDb } = await load('ledger/db.js');
const { EventBus } = await load('events/bus.js');
const { projectMailbox } = await load('gru-mailbox/projection.js');
const { trackedLanes } = await load('dispatch/github-poll.js');
const { computeSilasDigest } = await load('dispatch/silas-driver.js');
const { DEFAULT_SILAS_CONFIG } = await load('config.js');

const workDir = mkdtempSync(join(tmpdir(), 'gru-board-snapshot-'));
mkdirSync(join(workDir, 'ledger'), { recursive: true });
const copyPath = join(workDir, 'ledger', 'ledger.db');

/** Whether this ledger keeps briefings beside the job row (migration 42). */
const briefingsBesideRow = (db) => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_briefings'").get() !== undefined;

/** The same rows `test/ledger-shared-reads.test.ts` seeds, in one transaction. */
function seedFixture() {
  new LedgerDb(workDir, { log: () => {} }).close();
  const db = new DatabaseSync(copyPath);
  const sentence = 'Acceptance item in a production-sized briefing. ';
  const briefing = `# Briefing\n\n${sentence.repeat(Math.ceil(BRIEFING_BYTES / sentence.length))}`.slice(0, BRIEFING_BYTES);
  db.exec('BEGIN');
  const beside = briefingsBesideRow(db);
  const job = db.prepare(`INSERT INTO jobs (id, repo, title, status, base_branch, pr_url, note, display_name, deliverable,
      commissioner, target_ref, target_sha, parent_job_id, created_at, updated_at)
    VALUES (?, 'gru-command', ?, 'working', 'main', ?, NULL, NULL, 'pr', NULL, NULL, NULL, NULL, ?, ?)`);
  const store = db.prepare(beside
    ? 'INSERT INTO job_briefings (briefing, job_id) VALUES (?, ?)'
    : 'UPDATE jobs SET briefing = ? WHERE id = ?');
  const round = db.prepare(`INSERT INTO rounds (id, job_id, seq, status, target_ref, verdict, lenses, created_at, updated_at)
    VALUES (?, ?, ?, 'verdict-posted', ?, 'READY', '[]', ?, ?)`);
  const lens = db.prepare('INSERT INTO lens_states (round_id, lens, state, agent_id, note, updated_at) VALUES (?, ?, ?, NULL, NULL, ?)');
  const lane = db.prepare(`INSERT INTO worktrees (id, kind, repo_path, repo_name, path, branch, sha, job_id, round_id, status, note,
      created_at, updated_at, lane_token)
    VALUES (?, 'job', '/tmp/repo', 'gru-command', ?, ?, 'sha', ?, NULL, ?, NULL, ?, ?, NULL)`);
  for (let index = 0; index < FIXTURE_JOBS; index += 1) {
    const id = `job-${String(index).padStart(4, '0')}`;
    const pr = `https://github.com/acme/gru-command/pull/${index + 1}`;
    const at = `2026-11-27T12:00:${String(index % 60).padStart(2, '0')}.000Z`;
    job.run(id, `Heist ${id}`, pr, at, at);
    store.run(briefing, id);
    for (let n = 0; n < roundsPerJob; n += 1) {
      round.run(`${id}-round-${n}`, id, n + 1, pr, '2026-11-27T12:10:00.000Z', '2026-11-27T12:20:00.000Z');
      lens.run(`${id}-round-${n}`, 'adversarial', 'clean', '2026-11-27T12:20:00.000Z');
    }
    for (let n = 0; n < lanesPerJob; n += 1) {
      const created = `2026-11-27T12:0${n}:00.000Z`;
      lane.run(`${id}-lane-${n}`, `/tmp/lanes/${id}/${n}`, `gru/${id}-${n}`, id, n === lanesPerJob - 1 ? 'active' : 'swept', created, created);
    }
  }
  db.exec('COMMIT');
  db.close();
}

if (fixture) {
  seedFixture();
} else {
  const live = new DatabaseSync(source, { readOnly: true });
  live.prepare('VACUUM INTO ?').run(copyPath);
  live.close();
}

/** The projection without `briefing`: every other `jobs` column, in schema order. */
const NARROW = 'id, repo, title, status, base_branch, pr_url, note, created_at, updated_at, display_name, deliverable, commissioner, target_ref, target_sha, parent_job_id';

function readCosts() {
  const db = new DatabaseSync(copyPath, { readOnly: true });
  const totals = db.prepare(briefingsBesideRow(db)
    ? 'SELECT (SELECT count(*) FROM jobs) AS jobs, sum(length(briefing)) AS briefing_bytes, max(length(briefing)) AS longest FROM job_briefings'
    : 'SELECT count(*) AS jobs, sum(length(briefing)) AS briefing_bytes, max(length(briefing)) AS longest FROM jobs').get();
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

async function statementCosts() {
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
  const report = (label, ms, extra) => {
    const briefing = statements.filter((sql) => /\b(?:FROM|JOIN)\s+job_briefings\b/iu.test(sql)
      || (/\bFROM\s+jobs\b/iu.test(sql) && (/\bbriefing\b/iu.test(sql) || /\bSELECT\s+(\*|[a-z_]+\.\*)/iu.test(sql))));
    process.stdout.write(`\n${label}: ${statements.length} statements, ${ms.toFixed(1)} ms, ${extra}, ${briefing.length} statement(s) selecting briefing\n`);
  };
  const pass = async (label, read) => {
    statements.length = 0;
    const started = performance.now();
    const extra = await read();
    report(label, performance.now() - started, extra);
    return [...statements];
  };
  const board = () => {
    const jobs = engine.snapshot().repos.reduce((total, repo) => total + repo.jobs.length, 0);
    return `${jobs} jobs on the board`;
  };
  const printShapes = (recorded, limit) => {
    const shapes = new Map();
    for (const sql of recorded) {
      const key = sql.replace(/\s+/gu, ' ').slice(0, 120);
      shapes.set(key, (shapes.get(key) ?? 0) + 1);
    }
    for (const [sql, times] of [...shapes.entries()].sort((left, right) => right[1] - left[1]).slice(0, limit)) {
      process.stdout.write(`  ${String(times).padStart(5)} × ${sql}\n`);
    }
  };
  await pass('first snapshot (cold: also reconciles the mailbox projection)', board);
  printShapes(await pass('steady-state snapshot', board), Infinity);
  await pass('one mailbox projection on its own', () => `${projectMailbox(api).length} mailbox item(s)`);
  printShapes(await pass("GitHub poll's tracked-lane read",
    () => `${trackedLanes({ ledger: api, resolveRemote: () => null }).length} tracked lane(s)`), 12);
  printShapes(await pass('one Silas digest', async () => {
    await computeSilasDigest({
      ledger: api, worktrees: api, config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
      blockersForRound: async () => ({ blockers: [], note: null }),
    });
    return 'built';
  }), 40);
  proto.prepare = prepare;
  proto.exec = exec;
}

try {
  readCosts();
  await statementCosts();
} finally {
  if (!keep) rmSync(workDir, { recursive: true, force: true });
  else process.stdout.write(`\nkept ${workDir}\n`);
}
