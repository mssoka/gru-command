import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb, MIGRATIONS } from '../src/ledger/db.js';
import { MIGRATION_COMPLETED_EVENT } from '../src/ledger/migration-copy.js';
import { startRealService } from './helpers/real-service.mjs';

/**
 * The ledger copy taken before a migration, through the compiled service
 * boot (dist/main.js): a ledger one version behind is copied, migrated, and
 * the copy is logged and recorded; `[ledger] copy_before_migration = false`
 * in config.toml migrates without one; a copy that cannot be made, and a
 * migration that fails after the copy, stop the boot before it listens, named
 * in the service log with where the way back is.
 */

const LATEST = MIGRATIONS.length;
const runAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) {
    try { chmodSync(join(dir, 'home', 'ledger'), 0o700); } catch { /* no ledger folder */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A data directory whose ledger the previous build wrote, with one job. */
function previousInstance(): { readonly root: string; readonly home: string; readonly workspace: string; readonly ledger: string } {
  const root = mkdtempSync(join(tmpdir(), 'gru-command-ledger-copy-service-'));
  cleanupDirs.push(root);
  const home = join(root, 'home');
  const workspace = join(root, 'workspace');
  mkdirSync(home);
  mkdirSync(workspace);
  const previous = new LedgerDb(home, { migrations: MIGRATIONS.slice(0, LATEST - 1) });
  new LedgerApi(previous.handle, {}).addJob({ id: 'job-kept', repo: 'fixture-app', title: 'Kept heist', briefing: 'Keep me.' });
  previous.close();
  return { root, home, workspace, ledger: join(home, 'ledger', 'ledger.db') };
}

function serviceLog(home: string): Record<string, unknown>[] {
  return readFileSync(join(home, 'logs', 'service.log'), 'utf8')
    .split('\n').filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
}

function schemaVersion(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare('SELECT max(id) AS v FROM schema_migrations').get() as { v: number }).v;
  } finally {
    db.close();
  }
}

function copiesIn(home: string): string[] {
  return readdirSync(join(home, 'ledger')).filter((name) => name.includes('.before-migration-'));
}

describe('the ledger copy before a migration, in the compiled service boot', () => {
  it('a service started on a ledger one version behind copies it, migrates, logs where the copy is and records it', async () => {
    const { home, workspace, ledger } = previousInstance();
    const service = await startRealService({ port: 0, home, workspace, requireWebDist: false });
    try {
      const copies = copiesIn(home).filter((name) => name.startsWith(`ledger.db.before-migration-${LATEST - 1}-to-${LATEST}-`));
      expect(copies).toHaveLength(1);
      const copy = join(home, 'ledger', copies[0]!);
      expect(schemaVersion(copy)).toBe(LATEST - 1);
      expect(schemaVersion(ledger)).toBe(LATEST);
      const logged = serviceLog(home).find((line) => line['msg'] === 'ledger copied before migration');
      expect(logged).toMatchObject({ level: 'info', copy, from_version: LATEST - 1, to_version: LATEST });
      const db = new DatabaseSync(ledger, { readOnly: true });
      try {
        const events = db.prepare('SELECT payload FROM events WHERE kind = ?').all(MIGRATION_COMPLETED_EVENT) as { payload: string }[];
        expect(events.map((event) => JSON.parse(event.payload) as unknown)).toEqual([expect.objectContaining({ copy, from_version: LATEST - 1, to_version: LATEST })]);
      } finally {
        db.close();
      }
    } finally {
      await service.stop();
    }
  }, 90_000);

  it('[ledger] copy_before_migration = false in config.toml reaches the boot: it migrates without a copy and says so in the service log', async () => {
    const { home, workspace, ledger } = previousInstance();
    const service = await startRealService({
      port: 0, home, workspace, requireWebDist: false, extraConfig: ['[ledger]', 'copy_before_migration = false'],
    });
    try {
      expect(schemaVersion(ledger)).toBe(LATEST);
      expect(copiesIn(home)).toEqual([]);
      expect(serviceLog(home).find((line) => line['msg'] === 'ledger migrating without a copy'))
        .toMatchObject({ level: 'warn', from_version: LATEST - 1, to_version: LATEST });
    } finally {
      await service.stop();
    }
  }, 90_000);

  it.skipIf(runAsRoot)('a service whose ledger copy cannot be written exits 1 before it listens, names the error in its log, and migrates nothing', async () => {
    const { home, workspace, ledger } = previousInstance();
    const ledgerDir = join(home, 'ledger');
    // An open reader keeps the WAL files, so the service still opens its
    // ledger in a folder where the copy cannot be created.
    const holder = new DatabaseSync(ledger);
    holder.prepare('SELECT count(*) FROM jobs').get();
    chmodSync(ledgerDir, 0o500);
    let refused: unknown = null;
    try {
      await startRealService({ port: 0, home, workspace, requireWebDist: false });
    } catch (error) {
      refused = error;
    } finally {
      chmodSync(ledgerDir, 0o700);
      holder.close();
    }
    expect(String(refused)).toContain('service exited before listening (code 1)');
    const line = serviceLog(home).find((entry) => entry['msg'] === 'ledger copy before migration failed — this start migrated nothing, refusing to start');
    expect(line).toMatchObject({
      level: 'error', error: 'LedgerMigrationCopyError', ledger, schema_version: LATEST - 1, previous_build_opens: ledger, needed_bytes: expect.any(Number) as unknown,
    });
    expect(String(line?.['detail'])).toContain(`cannot copy the ledger before migrating it from schema version ${LATEST - 1} to ${LATEST}`);
    expect(String(line?.['detail'])).toContain('copy_before_migration = false under [ledger] in config.toml');
    expect(copiesIn(home)).toEqual([]);
    expect(schemaVersion(ledger)).toBe(LATEST - 1);
  }, 90_000);

  it('a migration that fails after the copy stops the boot before it listens, named in the service log with the copy', async () => {
    const { home, workspace, ledger } = previousInstance();
    // Whatever the newest migration is, recording it fails.
    const db = new DatabaseSync(ledger);
    db.exec("CREATE TRIGGER fixture_refuse_migration BEFORE INSERT ON schema_migrations BEGIN SELECT RAISE(ABORT, 'fixture: this migration is refused'); END;");
    db.close();
    let refused: unknown = null;
    try {
      await startRealService({ port: 0, home, workspace, requireWebDist: false });
    } catch (error) {
      refused = error;
    }
    expect(String(refused)).toContain('service exited before listening (code 1)');
    const copies = copiesIn(home);
    expect(copies).toHaveLength(1);
    const copy = join(home, 'ledger', copies[0]!);
    const line = serviceLog(home).find((entry) => entry['msg'] === 'ledger did not open — refusing to start');
    expect(line).toMatchObject({ level: 'error', error: 'LedgerMigrationError', copy });
    expect(String(line?.['detail'])).toContain('fixture: this migration is refused');
    expect(String(line?.['detail'])).toContain(`rolled back, nothing applied; this start copied the ledger to ${copy} first`);
    expect(schemaVersion(ledger)).toBe(LATEST - 1);
    expect(schemaVersion(copy)).toBe(LATEST - 1);
  }, 90_000);
});
