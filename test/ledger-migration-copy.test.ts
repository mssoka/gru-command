import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb, MIGRATIONS, type Migration } from '../src/ledger/db.js';
import { LedgerMigrationCopyError, migrationCopyName } from '../src/ledger/migration-copy.js';

/**
 * The copy of the ledger an update takes before it migrates
 * (src/ledger/migration-copy.ts, docs/LEDGER.md "Going back to the previous
 * build"). "The previous build" is this build's migrations minus the newest
 * one, so the cases stay one version behind whatever migration lands next.
 * LedgerDb has no in-memory mode (it always opens
 * `<data_dir>/ledger/ledger.db`), so there is no in-memory case to pin.
 */

const LATEST = MIGRATIONS.length;
const PREVIOUS: readonly Migration[] = MIGRATIONS.slice(0, LATEST - 1);
const AT = new Date('2026-11-29T12:00:00.000Z');
const atMinute = (minute: number): (() => Date) => () => new Date(Date.UTC(2026, 10, 29, 12, minute, 0, 0));
const runAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) {
    // A failed permission case must not leave a folder the cleanup cannot enter.
    try { chmodSync(join(dir, 'ledger'), 0o700); } catch { /* no ledger folder */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-ledger-copy-'));
  cleanupDirs.push(dir);
  return dir;
}

/** A ledger the previous build wrote: two jobs with briefings and an event.
 * A deleted row between the jobs leaves a rowid gap, which a plain VACUUM
 * would close; the ledger orders several tables by rowid, so the copy must not. */
function seedPrevious(dir: string): void {
  const old = new LedgerDb(dir, { migrations: PREVIOUS });
  const api = new LedgerApi(old.handle, {});
  api.addJob({ id: 'job-a', repo: 'fixture-app', title: 'First heist', briefing: 'Build the first thing.' });
  old.handle.prepare("INSERT INTO jobs (id, repo, title, status, created_at, updated_at) VALUES ('job-gap', 'fixture-app', 'Gone', 'queued', 't', 't')").run();
  api.addJob({ id: 'job-b', repo: 'fixture-app', title: 'Second heist', briefing: 'Build the second thing.' });
  old.handle.prepare("DELETE FROM jobs WHERE id = 'job-gap'").run();
  api.appendCustomEvent({ kind: 'fixture.note', jobId: 'job-a', payload: { n: 1 } });
  old.close();
}

/** A ledger on an older prefix with one row every schema since migration 1 accepts. */
function seedAt(dir: string, migrations: readonly Migration[]): void {
  const old = new LedgerDb(dir, { migrations });
  old.handle.prepare("INSERT INTO jobs (id, repo, title, status, created_at, updated_at) VALUES ('job-r', 'fixture-app', 'Kept', 'working', 't', 't')").run();
  old.close();
}

/** Schema version and every row of the tables the fixture writes, read-only. */
function snapshot(path: string): { readonly version: number; readonly jobs: unknown[]; readonly events: unknown[] } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return {
      version: (db.prepare('SELECT max(id) AS v FROM schema_migrations').get() as { v: number }).v,
      jobs: db.prepare('SELECT rowid AS row_id, * FROM jobs ORDER BY rowid').all(),
      events: db.prepare('SELECT * FROM events ORDER BY seq').all(),
    };
  } finally {
    db.close();
  }
}

function version(db: DatabaseSync): number {
  return (db.prepare('SELECT max(id) AS v FROM schema_migrations').get() as { v: number }).v;
}

function copiesIn(dir: string): string[] {
  return readdirSync(join(dir, 'ledger')).filter((name) => name.includes('.before-migration-')).sort();
}

function copyName(from: number, to: number, at: Date): string {
  return migrationCopyName('ledger.db', from, to, at);
}

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

describe('the ledger copy taken before a migration', () => {
  it('copies a ledger one version behind, with rows, before migrating it; the previous build opens the copy with the same rows', () => {
    const dir = tmpDir();
    seedPrevious(dir);
    const ledgerPath = join(dir, 'ledger', 'ledger.db');
    const before = snapshot(ledgerPath);
    expect(before.version).toBe(LATEST - 1);
    expect(before.jobs.map((job) => (job as { row_id: number }).row_id)).toEqual([1, 3]);

    const logs: { level: string; msg: string; fields: Record<string, unknown> | undefined }[] = [];
    const db = new LedgerDb(dir, { log: (level, msg, fields) => logs.push({ level, msg, fields }), copyPorts: { now: () => AT } });
    const name = `ledger.db.before-migration-${LATEST - 1}-to-${LATEST}-20261129T120000000Z`;
    expect(copyName(LATEST - 1, LATEST, AT)).toBe(name);
    expect(copiesIn(dir)).toEqual([name]);
    const copyPath = join(dir, 'ledger', name);
    expect(db.migrationCopy).toMatchObject({ path: copyPath, fromVersion: LATEST - 1, toVersion: LATEST, prune: { removed: [], failed: [] } });
    expect(db.migrationCopy?.bytes).toBe(lstatSync(copyPath).size);
    // Owner-only, like the rest of the data directory.
    expect(lstatSync(copyPath).mode & 0o777).toBe(0o600);
    expect(logs).toContainEqual({
      level: 'info',
      msg: 'ledger copied before migration',
      fields: expect.objectContaining({ copy: copyPath, from_version: LATEST - 1, to_version: LATEST }) as unknown,
    });
    // The copy was taken before the first migration ran.
    expect(logs.findIndex((line) => line.msg === 'ledger copied before migration'))
      .toBeLessThan(logs.findIndex((line) => line.msg === 'ledger migration applying'));

    // The migration ran, and the migrated ledger still reads the rows.
    expect(version(db.handle)).toBe(LATEST);
    expect(new LedgerApi(db.handle, {}).getJobWithBriefing('job-a')?.briefing).toBe('Build the first thing.');
    db.close();

    // The copy is the ledger exactly as it was, at the previous schema version.
    expect(snapshot(copyPath)).toEqual(before);
    // The way back: the copy put in place of the ledger, opened by the previous build.
    const back = tmpDir();
    mkdirSync(join(back, 'ledger'));
    copyFileSync(copyPath, join(back, 'ledger', 'ledger.db'));
    const previous = new LedgerDb(back, { migrations: PREVIOUS });
    expect(previous.migrationCopy).toBeNull();
    const api = new LedgerApi(previous.handle, {});
    expect(api.getJobWithBriefing('job-a')?.briefing).toBe('Build the first thing.');
    expect(api.getJobWithBriefing('job-b')?.briefing).toBe('Build the second thing.');
    previous.close();
    expect(snapshot(join(back, 'ledger', 'ledger.db'))).toEqual(before);
    // Without the copy, that same previous build refuses the migrated ledger.
    expect(() => new LedgerDb(dir, { migrations: PREVIOUS })).toThrow(/applied but unknown to this build/u);
  });

  it('a copy that does not fit the free space throws the named error and leaves the ledger unmigrated', () => {
    const dir = tmpDir();
    seedPrevious(dir);
    const ledgerPath = join(dir, 'ledger', 'ledger.db');
    const before = snapshot(ledgerPath);
    const error = caught(() => new LedgerDb(dir, { copyPorts: { now: () => AT, freeBytes: () => 0 } }));
    expect(error).toBeInstanceOf(LedgerMigrationCopyError);
    const refused = error as LedgerMigrationCopyError;
    expect(refused.name).toBe('LedgerMigrationCopyError');
    expect(refused.neededBytes).toBeGreaterThan(0);
    expect(refused.freeBytes).toBe(0);
    expect(refused.copy).toBe(join(dir, 'ledger', copyName(LATEST - 1, LATEST, AT)));
    expect(refused.message).toContain(`cannot copy the ledger before migrating it from schema version ${LATEST - 1} to ${LATEST}: not enough free space.`);
    expect(refused.message).toMatch(/The copy needs about \d+\.\d MiB in .+ \(0\.0 MiB free\)\./u);
    expect(refused.message).toContain('Nothing was migrated');
    expect(refused.message).toContain('copy_before_migration = false under [ledger] in config.toml');
    expect(copiesIn(dir)).toEqual([]);
    expect(snapshot(ledgerPath)).toEqual(before);
    // The previous build still opens it.
    new LedgerDb(dir, { migrations: PREVIOUS }).close();
  });

  it.skipIf(runAsRoot)('a copy that cannot be created (no permission in the ledger folder) throws the named error and leaves the ledger unmigrated', () => {
    const dir = tmpDir();
    seedPrevious(dir);
    const ledgerDir = join(dir, 'ledger');
    const ledgerPath = join(ledgerDir, 'ledger.db');
    const before = snapshot(ledgerPath);
    // An open reader keeps the WAL files in place, so the ledger itself still
    // opens and writes in a folder where no new file can be created: only the
    // copy fails, on SQLite's own error.
    const holder = new DatabaseSync(ledgerPath);
    holder.prepare('SELECT count(*) FROM jobs').get();
    chmodSync(ledgerDir, 0o500);
    let error: unknown;
    try {
      error = caught(() => new LedgerDb(dir, { copyPorts: { now: () => AT } }));
    } finally {
      chmodSync(ledgerDir, 0o700);
      holder.close();
    }
    expect(error).toBeInstanceOf(LedgerMigrationCopyError);
    expect((error as Error).message).toContain(`cannot create ${join(ledgerDir, copyName(LATEST - 1, LATEST, AT))}`);
    expect((error as Error).message).toContain('copy_before_migration = false under [ledger] in config.toml');
    expect(copiesIn(dir)).toEqual([]);
    expect(snapshot(ledgerPath)).toEqual(before);
  });

  it('a copy SQLite cannot make (a damaged page in the ledger) throws the named error, removes its partial file and migrates nothing', () => {
    const dir = tmpDir();
    seedPrevious(dir);
    const ledgerPath = join(dir, 'ledger', 'ledger.db');
    // Damage the jobs table's page in the closed ledger: the open and the
    // migration guards read other pages, VACUUM INTO reads every page.
    const probe = new DatabaseSync(ledgerPath, { readOnly: true });
    const { rootpage } = probe.prepare("SELECT rootpage FROM sqlite_master WHERE type = 'table' AND name = 'jobs'").get() as { rootpage: number };
    const { page_size: pageSize } = probe.prepare('PRAGMA page_size').get() as { page_size: number };
    probe.close();
    const fd = openSync(ledgerPath, 'r+');
    try { writeSync(fd, Buffer.alloc(pageSize, 0xff), 0, pageSize, (rootpage - 1) * pageSize); } finally { closeSync(fd); }

    const error = caught(() => new LedgerDb(dir, { copyPorts: { now: () => AT } }));
    expect(error).toBeInstanceOf(LedgerMigrationCopyError);
    expect((error as Error).message).toContain(`SQLite could not copy the ledger into ${join(dir, 'ledger', copyName(LATEST - 1, LATEST, AT))}`);
    expect((error as Error).message).toMatch(/malformed|corrupt/u);
    expect(copiesIn(dir)).toEqual([]);
    const unmigrated = new DatabaseSync(ledgerPath, { readOnly: true });
    try {
      expect(version(unmigrated)).toBe(LATEST - 1);
    } finally {
      unmigrated.close();
    }
  });

  it('a new ledger, an up-to-date ledger and a ledger newer than the build make no copy', () => {
    const dir = tmpDir();
    const fresh = new LedgerDb(dir, { copyPorts: { now: () => AT } });
    expect(fresh.migrationCopy).toBeNull();
    new LedgerApi(fresh.handle, {}).addJob({ id: 'job-new', repo: 'fixture-app', title: 'New', briefing: 'b' });
    fresh.close();
    const again = new LedgerDb(dir, { copyPorts: { now: () => AT } });
    expect(again.migrationCopy).toBeNull();
    again.close();
    // The previous build refuses this ledger before any copy is considered.
    expect(() => new LedgerDb(dir, { migrations: PREVIOUS, copyPorts: { now: () => AT } })).toThrow(/applied but unknown to this build/u);
    expect(readdirSync(join(dir, 'ledger')).filter((name) => !name.endsWith('-wal') && !name.endsWith('-shm'))).toEqual(['ledger.db']);
  });

  it('copy_before_migration = false migrates without a copy and says so', () => {
    const dir = tmpDir();
    seedPrevious(dir);
    const logs: { level: string; msg: string }[] = [];
    const db = new LedgerDb(dir, { copyBeforeMigration: false, log: (level, msg) => logs.push({ level, msg }) });
    expect(db.migrationCopy).toBeNull();
    expect(version(db.handle)).toBe(LATEST);
    db.close();
    expect(copiesIn(dir)).toEqual([]);
    expect(logs).toContainEqual({ level: 'warn', msg: 'ledger migrating without a copy' });

    // The setting: on by default, false turns it off, anything else is refused.
    const home = tmpDir();
    expect(loadConfig({ GRU_COMMAND_HOME: home }, home).ledger).toEqual({ copyBeforeMigration: true });
    expect(loadConfig({ GRU_COMMAND_HOME: home }, home, '[ledger]\ncopy_before_migration = false\n').ledger).toEqual({ copyBeforeMigration: false });
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, home, '[ledger]\ncopy_before_migration = "no"\n')).toThrow(ConfigError);
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, home, '[ledger]\nkeep = 3\n')).toThrow(/unknown key `keep` in \[ledger\]/u);
  });

  it('after a start that copied and migrated, the newest copy of each of the two newest versions stays and nothing else beside the ledger is touched', () => {
    const dir = tmpDir();
    const ledgerDir = join(dir, 'ledger');
    // Three updates of one version each, the middle one first failing.
    seedAt(dir, MIGRATIONS.slice(0, LATEST - 3));
    new LedgerDb(dir, { migrations: MIGRATIONS.slice(0, LATEST - 2), copyPorts: { now: atMinute(1) } }).close();
    const oldest = copyName(LATEST - 3, LATEST - 2, atMinute(1)());
    expect(copiesIn(dir)).toEqual([oldest]);

    // A start whose migration fails keeps its copy and removes nothing.
    const broken = MIGRATIONS[LATEST - 2]!;
    const failing: Migration[] = [...MIGRATIONS.slice(0, LATEST - 2), { id: broken.id, name: broken.name, sql: 'INSERT INTO no_such_table VALUES (1);' }];
    expect(() => new LedgerDb(dir, { migrations: failing, copyPorts: { now: atMinute(2) } })).toThrow(/rolled back, nothing applied/u);
    const failedStart = copyName(LATEST - 2, LATEST - 1, atMinute(2)());
    expect(copiesIn(dir)).toEqual([oldest, failedStart].sort());

    // The retry migrates; its copy replaces the failed start's copy of the same version.
    const retried = new LedgerDb(dir, { migrations: PREVIOUS, copyPorts: { now: atMinute(3) } });
    const middle = copyName(LATEST - 2, LATEST - 1, atMinute(3)());
    expect(retried.migrationCopy?.prune).toEqual({ removed: [failedStart], failed: [] });
    retried.close();
    expect(copiesIn(dir)).toEqual([oldest, middle].sort());

    // Files this mechanism did not write, beside the ledger, plus one old copy it did.
    const ownersOwn = join(ledgerDir, 'ledger.db.backup');
    writeFileSync(ownersOwn, 'the owner\'s own copy');
    const nearMiss = join(ledgerDir, 'ledger.db.before-migration-1-to-2-by-hand');
    writeFileSync(nearMiss, 'x');
    const otherLedger = join(ledgerDir, 'other.db.before-migration-1-to-2-20200101T000000000Z');
    writeFileSync(otherLedger, 'x');
    const folder = join(ledgerDir, 'ledger.db.before-migration-1-to-2-20200101T000000000Z');
    mkdirSync(folder);
    const link = join(ledgerDir, 'ledger.db.before-migration-2-to-3-20200101T000000000Z');
    symlinkSync(ownersOwn, link);
    const ancient = 'ledger.db.before-migration-5-to-6-20200101T000000000Z';
    writeFileSync(join(ledgerDir, ancient), 'x');

    const latest = new LedgerDb(dir, { copyPorts: { now: atMinute(4) } });
    const newest = copyName(LATEST - 1, LATEST, atMinute(4)());
    expect(latest.migrationCopy?.path).toBe(join(ledgerDir, newest));
    expect(latest.migrationCopy?.prune).toEqual({ removed: [ancient, oldest].sort(), failed: [] });
    latest.close();
    expect(copiesIn(dir)).toEqual([
      'ledger.db.before-migration-1-to-2-20200101T000000000Z',
      'ledger.db.before-migration-1-to-2-by-hand',
      'ledger.db.before-migration-2-to-3-20200101T000000000Z',
      middle,
      newest,
      'other.db.before-migration-1-to-2-20200101T000000000Z',
    ].sort());
    expect(lstatSync(folder).isDirectory()).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(ownersOwn)).toBe(true);
    expect(existsSync(nearMiss) && existsSync(otherLedger)).toBe(true);
    // Each kept copy is the ledger at its version.
    expect(snapshot(join(ledgerDir, middle)).version).toBe(LATEST - 2);
    expect(snapshot(join(ledgerDir, newest)).version).toBe(LATEST - 1);
  });
});
