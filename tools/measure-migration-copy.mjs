#!/usr/bin/env node
/**
 * What the copy taken before a migration costs a boot (docs/LEDGER.md, "Copy
 * before a migration"), on a private fixture.
 *
 * Builds a ledger with every migration but the newest, seeds 1 300 jobs with
 * an 11 200-character briefing each and 8 events of about 1 KB per job (a
 * file of about 30 MiB), then opens copies of it with the full build, five
 * times without the copy and five times with it, and reports the median time
 * of each open, the copy's own time and the extra disk it takes.
 *
 * Needs the build (dist/).
 *
 * usage: node tools/measure-migration-copy.mjs [--runs <n>]
 */
import console from 'node:console';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL, URL } from 'node:url';

const JOBS = 1300;
const BRIEFING_CHARS = 11_200;
const EVENTS_PER_JOB = 8;
const PAYLOAD_CHARS = 1_000;

function fail(message) {
  process.stderr.write(`measure-migration-copy: ${message}\n`);
  process.exit(2);
}

const runsAt = process.argv.indexOf('--runs');
const RUNS = runsAt === -1 ? 5 : Number(process.argv[runsAt + 1]);
if (!Number.isInteger(RUNS) || RUNS < 1) fail('--runs takes a positive integer');

const distRoot = new URL('../dist/', import.meta.url);
if (!existsSync(new URL('ledger/migration-copy.js', distRoot))) fail('dist/ is not built with the migration copy — run `npm run build` first');
const load = (module) => import(pathToFileURL(new URL(module, distRoot).pathname).href);
const { LedgerDb, MIGRATIONS } = await load('ledger/db.js');

const work = mkdtempSync(join(tmpdir(), 'gru-migration-copy-'));
const MIB = 1_048_576;
const mib = (bytes) => `${(bytes / MIB).toFixed(1)} MiB`;
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];

/** The fixture on the previous build's schema, closed (so no WAL is left). */
function buildFixture(dataDir) {
  const db = new LedgerDb(dataDir, { migrations: MIGRATIONS.slice(0, -1), log: () => {} });
  const handle = db.handle;
  const sideTable = handle.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_briefings'").get() !== undefined;
  const briefing = 'Acceptance item in a production-sized briefing. '.repeat(240).slice(0, BRIEFING_CHARS);
  const payload = JSON.stringify({ detail: 'x'.repeat(PAYLOAD_CHARS) });
  handle.exec('BEGIN');
  const job = handle.prepare(
    `INSERT INTO jobs (id, repo, title, status, base_branch, pr_url, note${sideTable ? '' : ', briefing'}, created_at, updated_at)
     VALUES (?, 'fixture-app', ?, 'working', 'main', ?, NULL${sideTable ? '' : ', ?'}, ?, ?)`,
  );
  const side = sideTable ? handle.prepare('INSERT INTO job_briefings (job_id, briefing) VALUES (?, ?)') : null;
  const event = handle.prepare("INSERT INTO events (ts, kind, job_id, payload) VALUES (?, 'fixture.event', ?, ?)");
  for (let index = 0; index < JOBS; index += 1) {
    const id = `job-${String(index).padStart(4, '0')}`;
    const at = `2026-11-27T12:00:${String(index % 60).padStart(2, '0')}.000Z`;
    const pr = `https://example.invalid/pull/${index + 1}`;
    if (sideTable) {
      job.run(id, `Heist ${id}`, pr, at, at);
      side.run(id, briefing);
    } else {
      job.run(id, `Heist ${id}`, pr, briefing, at, at);
    }
    for (let n = 0; n < EVENTS_PER_JOB; n += 1) event.run(at, id, payload);
  }
  handle.exec('COMMIT');
  db.close();
}

function open(fixture, label, index, options) {
  const dataDir = join(work, `${label}-${String(index)}`);
  mkdirSync(join(dataDir, 'ledger'), { recursive: true });
  copyFileSync(fixture, join(dataDir, 'ledger', 'ledger.db'));
  const started = performance.now();
  const db = new LedgerDb(dataDir, { log: () => {}, ...options });
  const elapsed = performance.now() - started;
  const copy = db.migrationCopy;
  db.close();
  const ledgerBytes = statSync(join(dataDir, 'ledger', 'ledger.db')).size;
  const copies = readdirSync(join(dataDir, 'ledger')).filter((name) => name.includes('.before-migration-'));
  rmSync(dataDir, { recursive: true, force: true });
  return { elapsed, copy, ledgerBytes, copies };
}

try {
  const fixtureDir = join(work, 'fixture');
  buildFixture(fixtureDir);
  const fixture = join(fixtureDir, 'ledger', 'ledger.db');
  const before = statSync(fixture).size;
  console.log(`fixture: ${JOBS} jobs, a ${BRIEFING_CHARS}-character briefing and ${EVENTS_PER_JOB} events of ~${PAYLOAD_CHARS} bytes each; ` +
    `schema ${MIGRATIONS.length - 1}, ${mib(before)} (${before} bytes)`);
  console.log(`node ${process.version}, ${process.platform}/${process.arch}, ${RUNS} runs each, warm page cache\n`);

  const without = [];
  const withCopy = [];
  const copyTimes = [];
  let copyBytes = 0;
  let after = 0;
  for (let index = 0; index < RUNS; index += 1) {
    without.push(open(fixture, 'without', index, { copyBeforeMigration: false }).elapsed);
    const run = open(fixture, 'with', index, {});
    if (run.copy === null || run.copies.length !== 1) fail('the open with the copy on made no copy');
    withCopy.push(run.elapsed);
    copyTimes.push(run.copy.durationMs);
    copyBytes = run.copy.bytes;
    after = run.ledgerBytes;
  }
  console.log(`open + migrate, no copy:      median ${median(without).toFixed(0)} ms  (runs: ${without.map((ms) => ms.toFixed(0)).join(', ')})`);
  console.log(`open + copy + migrate:        median ${median(withCopy).toFixed(0)} ms  (runs: ${withCopy.map((ms) => ms.toFixed(0)).join(', ')})`);
  console.log(`the copy alone (as recorded): median ${median(copyTimes)} ms  (runs: ${copyTimes.join(', ')})`);
  console.log(`extra disk: the copy is ${mib(copyBytes)} (${copyBytes} bytes); the ledger is ${mib(before)} before and ${mib(after)} after the migration`);
  console.log('once an update completes, two such copies are kept (for the two builds before the current one)');
} finally {
  rmSync(work, { recursive: true, force: true });
}
