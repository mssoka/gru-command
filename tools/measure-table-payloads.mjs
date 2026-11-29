#!/usr/bin/env node
/**
 * Which ledger table owes the bytes: per-table row count, total column bytes,
 * bytes per row and largest columns, plus the payload size of the event kinds
 * the on-loop reads touch most. Companion to docs/EVENT-LOOP-STALLS.md and
 * tools/measure-board-snapshot.mjs.
 *
 * usage: node tools/measure-table-payloads.mjs [--db <ledger.db>]
 */
import { existsSync } from 'node:fs';
import console from 'node:console';
import process from 'node:process';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const index = args.indexOf('--db');
const source = index === -1 ? `${process.env.HOME ?? ''}/.gru-command/ledger/ledger.db` : args[index + 1];
if (!existsSync(source)) {
  process.stderr.write(`no ledger at ${source} — pass --db <path>\n`);
  process.exit(2);
}
const db = new DatabaseSync(source, { readOnly: true });
const tables = ['jobs', 'job_briefings', 'worktrees', 'rounds', 'lens_states', 'agents', 'decisions', 'notifications', 'events', 'job_obligations', 'pending_directives'];
for (const table of tables) {
  const info = db.prepare(`PRAGMA table_info(${table})`).all();
  if (info.length === 0) continue; // a ledger on a schema without this table
  const cols = info.map((c) => c.name);
  const sums = cols.map((c) => `sum(length(${c})) as ${c}`).join(', ');
  const row = db.prepare(`SELECT count(*) as rows_, ${sums} FROM ${table}`).get();
  const total = cols.reduce((n, c) => n + Number(row[c] ?? 0), 0);
  const biggest = cols.map((c) => [c, Number(row[c] ?? 0)]).sort((a, b) => b[1] - a[1]).slice(0, 3);
  console.log(`${table.padEnd(19)} rows ${String(row.rows_).padStart(6)}  bytes ${(total / 1_048_576).toFixed(2).padStart(8)} MiB  per row ${(total / Math.max(1, row.rows_)).toFixed(0).padStart(6)}  top: ${biggest.map(([c, b]) => `${c}=${(b / 1024).toFixed(0)}KiB`).join(', ')}`);
}
const kinds = ['round.specialist-started', 'job.status', 'github.branch-state', 'github.pr-merged'];
for (const kind of kinds) {
  const row = db.prepare('SELECT count(*) n, sum(length(payload)) s, max(length(payload)) m FROM events WHERE kind = ?').get(kind);
  console.log(`events ${kind.padEnd(26)} rows ${String(row.n).padStart(6)}  payload ${((row.s ?? 0) / 1024).toFixed(0).padStart(7)} KiB  max ${String(row.m ?? 0).padStart(6)} B`);
}
