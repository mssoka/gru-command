import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb, MIGRATIONS, type Migration } from '../src/ledger/db.js';
import {
  LedgerMigrationCopyError,
  LedgerMigrationError,
  MIGRATION_COMPLETED_EVENT,
  MIGRATION_STARTED_EVENT,
  migrationCopyName,
} from '../src/ledger/migration-copy.js';

/**
 * The copy of the ledger an update takes before it migrates
 * (src/ledger/migration-copy.ts, docs/LEDGER.md "Copy before a migration").
 * "The previous build" is this build's migrations minus the newest one, so
 * the cases stay one version behind whatever migration lands next. LedgerDb
 * has no in-memory mode (it always opens `<data_dir>/ledger/ledger.db`), so
 * there is no in-memory case to pin.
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

/**
 * A ledger the previous build wrote: two jobs with briefings and an event,
 * plus a table with no index whose middle row was deleted. A plain VACUUM
 * renumbers such a table's rowids (1, 3 become 1, 2); the ledger orders
 * several tables by rowid, so the copy must keep them.
 */
function seedPrevious(dir: string): void {
  const old = new LedgerDb(dir, { migrations: PREVIOUS });
  const api = new LedgerApi(old.handle, {});
  api.addJob({ id: 'job-a', repo: 'fixture-app', title: 'First heist', briefing: 'Build the first thing.' });
  api.addJob({ id: 'job-b', repo: 'fixture-app', title: 'Second heist', briefing: 'Build the second thing.' });
  api.appendCustomEvent({ kind: 'fixture.note', jobId: 'job-a', payload: { n: 1 } });
  old.handle.exec("CREATE TABLE fixture_plain (x TEXT); INSERT INTO fixture_plain VALUES ('one'), ('two'), ('three'); DELETE FROM fixture_plain WHERE x = 'two';");
  old.close();
}

/** A ledger on an older prefix with one row every schema since migration 1 accepts. */
function seedAt(dir: string, migrations: readonly Migration[]): void {
  const old = new LedgerDb(dir, { migrations });
  old.handle.prepare("INSERT INTO jobs (id, repo, title, status, created_at, updated_at) VALUES ('job-r', 'fixture-app', 'Kept', 'working', 't', 't')").run();
  old.close();
}

/** The migration list `migrations` with its newest step replaced by one that fails. */
function failingNewest(migrations: readonly Migration[]): Migration[] {
  const newest = migrations.at(-1)!;
  return [...migrations.slice(0, -1), { id: newest.id, name: newest.name, sql: 'INSERT INTO no_such_table VALUES (1);' }];
}

/** Schema version and every row of the tables the fixture writes, rowids included, read-only. */
function snapshot(path: string): { readonly version: number; readonly jobs: unknown[]; readonly events: unknown[]; readonly plain: unknown[] } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const hasPlain = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'fixture_plain'").get() !== undefined;
    return {
      version: (db.prepare('SELECT max(id) AS v FROM schema_migrations').get() as { v: number }).v,
      jobs: db.prepare('SELECT rowid AS row_id, * FROM jobs ORDER BY rowid').all(),
      events: db.prepare('SELECT * FROM events ORDER BY seq').all(),
      plain: hasPlain ? db.prepare('SELECT rowid AS row_id, x FROM fixture_plain ORDER BY rowid').all() : [],
    };
  } finally {
    db.close();
  }
}

function version(db: DatabaseSync): number {
  return (db.prepare('SELECT max(id) AS v FROM schema_migrations').get() as { v: number }).v;
}

function versionAt(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return version(db); } finally { db.close(); }
}

function records(path: string, kind: string): Record<string, unknown>[] {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare('SELECT payload FROM events WHERE kind = ? ORDER BY seq').all(kind) as { payload: string }[])
      .map((row) => JSON.parse(row.payload) as Record<string, unknown>);
  } finally {
    db.close();
  }
}

function copiesIn(dir: string): string[] {
  return readdirSync(join(dir, 'ledger')).filter((name) => name.includes('.before-migration-')).sort();
}

function copyName(from: number, to: number, at: Date): string {
  return migrationCopyName('ledger.db', from, to, at);
}

/** Put `copy` in place of a fresh data directory's ledger and open it with `migrations`. */
function opensWith(copy: string, migrations: readonly Migration[]): number {
  const back = tmpDir();
  mkdirSync(join(back, 'ledger'));
  copyFileSync(copy, join(back, 'ledger', 'ledger.db'));
  const db = new LedgerDb(back, { migrations });
  try { return version(db.handle); } finally { db.close(); }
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
    expect(before.plain.map((row) => (row as { row_id: number }).row_id)).toEqual([1, 3]);
    // The fixture tells VACUUM INTO from a plain VACUUM: the latter closes the gap.
    const scratch = join(tmpDir(), 'plain.db');
    copyFileSync(ledgerPath, scratch);
    const plain = new DatabaseSync(scratch);
    plain.exec('VACUUM');
    expect(plain.prepare('SELECT rowid AS r FROM fixture_plain ORDER BY rowid').all()).toEqual([{ r: 1 }, { r: 2 }]);
    plain.close();

    const logs: { level: string; msg: string; fields: Record<string, unknown> | undefined }[] = [];
    const db = new LedgerDb(dir, { log: (level, msg, fields) => logs.push({ level, msg, fields }), copyPorts: { now: () => AT } });
    const name = `ledger.db.before-migration-${LATEST - 1}-to-${LATEST}-20261129T120000000Z`;
    expect(copyName(LATEST - 1, LATEST, AT)).toBe(name);
    expect(copiesIn(dir)).toEqual([name]);
    const copyPath = join(dir, 'ledger', name);
    expect(db.migrationCopy).toMatchObject({ path: copyPath, fromVersion: LATEST - 1, toVersion: LATEST, kept: [name], prune: { removed: [], failed: [] } });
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

    // The migration ran, the migrated ledger still reads the rows, and it
    // records the update: started and completed, naming the copy.
    expect(version(db.handle)).toBe(LATEST);
    expect(new LedgerApi(db.handle, {}).getJobWithBriefing('job-a')?.briefing).toBe('Build the first thing.');
    db.close();
    expect(records(ledgerPath, MIGRATION_STARTED_EVENT)).toEqual([{ copy: copyPath, from_version: LATEST - 1, to_version: LATEST }]);
    expect(records(ledgerPath, MIGRATION_COMPLETED_EVENT)).toEqual([{
      copy: copyPath, previous_copy: null, from_version: LATEST - 1, to_version: LATEST, start_copy: copyPath, kept: [name], to_remove: [],
    }]);

    // The copy is the ledger exactly as it was (rowids included), at the previous schema version.
    expect(snapshot(copyPath)).toEqual(before);
    // The way back: the copy put in place of the ledger, opened by the previous build.
    expect(opensWith(copyPath, PREVIOUS)).toBe(LATEST - 1);
    // Without the copy, that same previous build refuses the migrated ledger.
    expect(() => new LedgerDb(dir, { migrations: PREVIOUS })).toThrow(/applied but unknown to this build/u);
  });

  it('a row a writer has committed but SQLite has not yet checkpointed (still only in the WAL) is in the copy', () => {
    const dir = tmpDir();
    seedPrevious(dir);
    const ledgerPath = join(dir, 'ledger', 'ledger.db');
    const writer = new DatabaseSync(ledgerPath);
    try {
      writer.exec('PRAGMA wal_autocheckpoint = 0');
      writer.prepare("INSERT INTO jobs (id, repo, title, status, created_at, updated_at) VALUES ('job-wal', 'fixture-app', 'Only in the WAL', 'queued', 't', 't')").run();
      // A copy of the main file alone does not have it: a plain file copy would miss it.
      const fileOnly = join(tmpDir(), 'file-only.db');
      copyFileSync(ledgerPath, fileOnly);
      const bare = new DatabaseSync(fileOnly);
      expect(bare.prepare("SELECT count(*) AS n FROM jobs WHERE id = 'job-wal'").get()).toEqual({ n: 0 });
      bare.close();

      const db = new LedgerDb(dir, { copyPorts: { now: () => AT } });
      const copyPath = db.migrationCopy!.path;
      db.close();
      const copy = new DatabaseSync(copyPath, { readOnly: true });
      expect(copy.prepare("SELECT title FROM jobs WHERE id = 'job-wal'").get()).toEqual({ title: 'Only in the WAL' });
      copy.close();
    } finally {
      writer.close();
    }
  });

  it('a copy that does not fit the free space throws the named error and leaves the ledger as the previous build left it', () => {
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
    expect(refused.previousBuildOpens).toBeNull();
    expect(refused.copy).toBe(join(dir, 'ledger', copyName(LATEST - 1, LATEST, AT)));
    expect(refused.message).toContain(`cannot copy the ledger before migrating it from schema version ${LATEST - 1} to ${LATEST}: not enough free space.`);
    expect(refused.message).toMatch(/The copy needs about \d+\.\d MiB in .+ \(0\.0 MiB free\)\./u);
    expect(refused.message).toContain(`This start migrated nothing: ${ledgerPath} is at schema version ${LATEST - 1}, as the build that ran before left it, and that build still opens it.`);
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
    // copy fails.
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
    expect(versionAt(ledgerPath)).toBe(LATEST - 1);
  });

  it('a new ledger, an up-to-date ledger and a ledger newer than the build make no copy and no record', () => {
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
    expect(records(join(dir, 'ledger', 'ledger.db'), MIGRATION_STARTED_EVENT)).toEqual([]);
  });

  it('copy_before_migration = false migrates without a copy, says so, and still records the update', () => {
    const dir = tmpDir();
    seedPrevious(dir);
    const logs: { level: string; msg: string }[] = [];
    const db = new LedgerDb(dir, { copyBeforeMigration: false, log: (level, msg) => logs.push({ level, msg }) });
    expect(db.migrationCopy).toBeNull();
    expect(version(db.handle)).toBe(LATEST);
    db.close();
    expect(copiesIn(dir)).toEqual([]);
    expect(logs).toContainEqual({ level: 'warn', msg: 'ledger migrating without a copy' });
    expect(records(join(dir, 'ledger', 'ledger.db'), MIGRATION_COMPLETED_EVENT)).toEqual([expect.objectContaining({ copy: null, start_copy: null })]);

    // The setting: on by default, false turns it off, anything else is refused.
    const home = tmpDir();
    expect(loadConfig({ GRU_COMMAND_HOME: home }, home).ledger).toEqual({ copyBeforeMigration: true });
    expect(loadConfig({ GRU_COMMAND_HOME: home }, home, '[ledger]\ncopy_before_migration = false\n').ledger).toEqual({ copyBeforeMigration: false });
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, home, '[ledger]\ncopy_before_migration = "no"\n')).toThrow(ConfigError);
    expect(() => loadConfig({ GRU_COMMAND_HOME: home }, home, '[ledger]\nkeep = 3\n')).toThrow(/unknown key `keep` in \[ledger\]/u);
  });

  it('a migration that fails at every start keeps one copy of its schema version, not one per start, removes nothing else, and each failure names its copy', () => {
    const dir = tmpDir();
    seedAt(dir, MIGRATIONS.slice(0, LATEST - 3));
    // Two completed updates first: their copies are what going back uses.
    new LedgerDb(dir, { migrations: MIGRATIONS.slice(0, LATEST - 2), copyPorts: { now: atMinute(1) } }).close();
    new LedgerDb(dir, { migrations: PREVIOUS, copyPorts: { now: atMinute(2) } }).close();
    const twoBack = copyName(LATEST - 3, LATEST - 2, atMinute(1)());
    const oneBack = copyName(LATEST - 2, LATEST - 1, atMinute(2)());
    expect(copiesIn(dir)).toEqual([twoBack, oneBack].sort());

    // A start every few seconds (launchd, systemd) with a migration that fails.
    const failing = failingNewest(MIGRATIONS);
    for (let minute = 3; minute <= 6; minute += 1) {
      const error = caught(() => new LedgerDb(dir, { migrations: failing, copyPorts: { now: atMinute(minute) } }));
      expect(error).toBeInstanceOf(LedgerMigrationError);
      const own = join(dir, 'ledger', copyName(LATEST - 1, LATEST, atMinute(minute)()));
      expect((error as LedgerMigrationError).copy).toBe(own);
      expect((error as Error).message).toContain(`rolled back, nothing applied; this start copied the ledger to ${own} first`);
      // One copy of the current version, the newest; the earlier updates' copies stay.
      expect(copiesIn(dir)).toEqual([twoBack, oneBack, copyName(LATEST - 1, LATEST, atMinute(minute)())].sort());
    }
    expect(versionAt(join(dir, 'ledger', 'ledger.db'))).toBe(LATEST - 1);
    expect(records(join(dir, 'ledger', 'ledger.db'), MIGRATION_STARTED_EVENT)).toHaveLength(2);
  });

  it('a start refused after an earlier start of the same update migrated part of it says so, names the copy the previous build opens, and the copies that hold space', () => {
    const dir = tmpDir();
    const ledgerPath = join(dir, 'ledger', 'ledger.db');
    // Build A ran at LATEST-2; the update brings LATEST-1 and LATEST, and LATEST fails.
    seedAt(dir, MIGRATIONS.slice(0, LATEST - 2));
    const failing = failingNewest(MIGRATIONS);
    const first = caught(() => new LedgerDb(dir, { migrations: failing, copyPorts: { now: atMinute(1) } }));
    const base = join(dir, 'ledger', copyName(LATEST - 2, LATEST, atMinute(1)()));
    expect(first).toBeInstanceOf(LedgerMigrationError);
    expect(versionAt(ledgerPath)).toBe(LATEST - 1);
    // Later starts copy LATEST-1 and fail; each names the copy build A opens.
    for (const minute of [2, 3]) {
      const later = caught(() => new LedgerDb(dir, { migrations: failing, copyPorts: { now: atMinute(minute) } }));
      expect((later as LedgerMigrationError).previousBuildOpens).toBe(base);
      expect((later as Error).message).toContain(`; the build that ran before this update opens ${base}`);
    }
    const failedStart = copyName(LATEST - 1, LATEST, atMinute(3)());
    expect(copiesIn(dir)).toEqual([copyName(LATEST - 2, LATEST, atMinute(1)()), failedStart].sort());

    const error = caught(() => new LedgerDb(dir, { migrations: failing, copyPorts: { now: atMinute(4), freeBytes: () => 0 } }));
    expect(error).toBeInstanceOf(LedgerMigrationCopyError);
    const refused = error as LedgerMigrationCopyError;
    expect(refused.message).toContain(
      `This start migrated nothing: ${ledgerPath} is at schema version ${LATEST - 1}, which an earlier start of this update migrated it to from ${LATEST - 2}. ` +
        `The build that ran before this update no longer opens it: it opens ${base}.`,
    );
    expect(refused.message).not.toContain('still opens it');
    expect(refused.message).toContain(`GC's own earlier copies there hold `);
    expect(refused.message).toContain(`${copyName(LATEST - 2, LATEST, atMinute(1)())} (`);
    expect(refused.message).toContain('what the build that ran before this update opens: keep it');
    expect(refused.message).toContain(`${failedStart} (`);
    expect(refused.message).toContain('removed when this update completes, so it can be deleted');
    expect(refused.message).toContain(`(going back to the previous build still uses ${base})`);
    expect(refused.previousBuildOpens).toBe(base);
    expect(refused.existingCopies).toEqual([base, join(dir, 'ledger', failedStart)]);
    // Build A opens that copy.
    expect(opensWith(base, MIGRATIONS.slice(0, LATEST - 2))).toBe(LATEST - 2);
  });

  it('when an update completes, the copies for the build that ran before it and the build before that stay; every other copy GC made goes, and nothing else is touched', () => {
    const dir = tmpDir();
    const ledgerDir = join(dir, 'ledger');
    const buildA = MIGRATIONS.slice(0, LATEST - 3);
    const buildB = PREVIOUS;
    seedAt(dir, buildA);

    // Update 1 (A to B) takes three starts: the first commits one migration
    // and fails the next, the second fails, the third (a fixed build) completes.
    caught(() => new LedgerDb(dir, { migrations: failingNewest(buildB), copyPorts: { now: atMinute(1) } }));
    caught(() => new LedgerDb(dir, { migrations: failingNewest(buildB), copyPorts: { now: atMinute(2) } }));
    const update1 = new LedgerDb(dir, { migrations: buildB, copyPorts: { now: atMinute(3) } });
    const forA = copyName(LATEST - 3, LATEST - 1, atMinute(1)());
    expect(update1.migrationCopy).toMatchObject({
      replaced: { removed: [copyName(LATEST - 2, LATEST - 1, atMinute(2)())], failed: [] },
      kept: [forA],
      prune: { removed: [copyName(LATEST - 2, LATEST - 1, atMinute(3)())], failed: [] },
    });
    update1.close();
    expect(copiesIn(dir)).toEqual([forA]);
    expect(records(join(ledgerDir, 'ledger.db'), MIGRATION_COMPLETED_EVENT).at(-1)).toMatchObject({ copy: join(ledgerDir, forA), previous_copy: null, from_version: LATEST - 3 });
    expect(opensWith(join(ledgerDir, forA), buildA)).toBe(LATEST - 3);

    // Update 2 (B to the latest build): both builds before it can come back.
    const update2 = new LedgerDb(dir, { copyPorts: { now: atMinute(4) } });
    const forB = copyName(LATEST - 1, LATEST, atMinute(4)());
    expect(update2.migrationCopy).toMatchObject({ kept: [forB, forA], prune: { removed: [], failed: [] } });
    update2.close();
    expect(copiesIn(dir)).toEqual([forA, forB].sort());
    expect(opensWith(join(ledgerDir, forB), buildB)).toBe(LATEST - 1);
    expect(opensWith(join(ledgerDir, forA), buildA)).toBe(LATEST - 3);

    // Files beside the ledger that GC did not write.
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

    // Update 3 (one more migration): the copy for build A goes.
    const extra: Migration[] = [...MIGRATIONS, { id: LATEST + 1, name: 'fixture-extra', sql: 'CREATE TABLE fixture_extra (x TEXT);' }];
    const update3 = new LedgerDb(dir, { migrations: extra, copyPorts: { now: atMinute(5) } });
    const forLatest = copyName(LATEST, LATEST + 1, atMinute(5)());
    expect(update3.migrationCopy).toMatchObject({ kept: [forLatest, forB], prune: { removed: [forA], failed: [] } });
    update3.close();
    expect(copiesIn(dir)).toEqual([
      'ledger.db.before-migration-1-to-2-20200101T000000000Z',
      'ledger.db.before-migration-1-to-2-by-hand',
      'ledger.db.before-migration-2-to-3-20200101T000000000Z',
      forB,
      forLatest,
      'other.db.before-migration-1-to-2-20200101T000000000Z',
    ].sort());
    expect(lstatSync(folder).isDirectory()).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(ownersOwn) && existsSync(nearMiss) && existsSync(otherLedger)).toBe(true);
    expect(opensWith(join(ledgerDir, forLatest), MIGRATIONS)).toBe(LATEST);
  });
});
