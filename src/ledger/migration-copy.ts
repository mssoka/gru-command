import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync, statfsSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import type { LedgerApi } from './api.js';

/**
 * The copy of the ledger taken before a migration (docs/LEDGER.md, "Going
 * back to the previous build"). A build refuses a ledger migrated past what
 * it knows, so going back after an update needs the ledger as it was before
 * the update migrated it. The service takes that copy itself, beside the
 * ledger, before the first pending migration runs; when it cannot, nothing is
 * migrated and the boot stops with {@link LedgerMigrationCopyError}.
 */

/** The setting that turns the copy off, as the owner writes it. */
export const MIGRATION_COPY_SETTING = 'copy_before_migration = false under [ledger] in config.toml';

/** The ledger event a migrating boot records once the migration committed. */
export const LEDGER_COPY_EVENT = 'ledger.copied-before-migration';

/** How many schema versions keep a copy: the newest copy of each of the two
 * most recent versions copies hold, so going back two builds stays possible. */
export const MIGRATION_COPIES_KEPT = 2;

const MIB = 1_048_576;

/** A copy this mechanism wrote: `<ledger file>.before-migration-<from>-to-<to>-<UTC time>`.
 * Nothing else beside the ledger is ever removed by retention. */
const COPY_NAME = /^(?<ledger>.+)\.before-migration-(?<from>\d+)-to-(?<to>\d+)-(?<at>\d{8}T\d{9}Z)$/u;

/** What a migrating boot copied (and, once it migrated, which older copies it removed). */
export interface MigrationCopy {
  /** Absolute path of the copy. */
  readonly path: string;
  /** The schema version the copy holds: the build that ran on it opens it. */
  readonly fromVersion: number;
  /** The schema version this build migrates the ledger to. */
  readonly toVersion: number;
  /** Size of the copy on disk. */
  readonly bytes: number;
  /** How long the copy (and reading it back) took. */
  readonly durationMs: number;
}

/** Retention's outcome after a boot that migrated. */
export interface MigrationCopyPrune {
  /** Names of the older copies removed. */
  readonly removed: readonly string[];
  /** Copies that should have gone but could not be removed, with why. */
  readonly failed: readonly { readonly file: string; readonly error: string }[];
}

/** The clock and the free-space read the copy uses (tests replace them). */
export interface MigrationCopyPorts {
  readonly now: () => Date;
  /** Bytes free to this user on the folder's filesystem; null when unknown. */
  readonly freeBytes: (dir: string) => number | null;
}

export const DEFAULT_MIGRATION_COPY_PORTS: MigrationCopyPorts = {
  now: () => new Date(),
  freeBytes: (dir) => {
    try {
      const stats = statfsSync(dir);
      return Number(stats.bavail) * Number(stats.bsize);
    } catch {
      // Unknown, not zero: the copy itself is the proof, and its own error
      // says what failed.
      return null;
    }
  },
};

/**
 * The copy could not be made, so the ledger was not migrated. The message
 * says what failed, how much space the copy needs, and the two ways on.
 */
export class LedgerMigrationCopyError extends Error {
  readonly ledger: string;
  readonly copy: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly neededBytes: number;
  readonly freeBytes: number | null;

  constructor(input: {
    readonly ledger: string;
    readonly copy: string;
    readonly fromVersion: number;
    readonly toVersion: number;
    readonly neededBytes: number;
    readonly freeBytes: number | null;
    readonly reason: string;
    readonly cause?: unknown;
  }) {
    const dir = dirname(input.ledger);
    const free = input.freeBytes === null ? 'free space unknown' : `${mib(input.freeBytes)} free`;
    super(
      `cannot copy the ledger before migrating it from schema version ${input.fromVersion} to ${input.toVersion}: ` +
        `${input.reason}. The copy needs about ${mib(input.neededBytes)} in ${dir} (${free}). ` +
        `Nothing was migrated: ${input.ledger} is as it was and the previous build still opens it. ` +
        `Free that space or make ${dir} writable, then start again; or set ${MIGRATION_COPY_SETTING} ` +
        'to migrate without a copy (going back to the previous build then needs a copy of the ledger folder ' +
        'you made yourself, with the service stopped).',
      input.cause === undefined ? undefined : { cause: input.cause },
    );
    this.name = 'LedgerMigrationCopyError';
    this.ledger = input.ledger;
    this.copy = input.copy;
    this.fromVersion = input.fromVersion;
    this.toVersion = input.toVersion;
    this.neededBytes = input.neededBytes;
    this.freeBytes = input.freeBytes;
  }
}

function mib(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

/** `ledger.db.before-migration-41-to-42-20261129T165012123Z`: the config
 * backup's style (`config.toml.before-defaults-<version>-<time>`). */
export function migrationCopyName(ledgerPath: string, fromVersion: number, toVersion: number, at: Date): string {
  const time = at.toISOString().replace(/[-:]/gu, '').replace('.', '');
  return `${basename(ledgerPath)}.before-migration-${String(fromVersion)}-to-${String(toVersion)}-${time}`;
}

/** The bytes the copy writes: SQLite's `VACUUM INTO` writes the used pages only. */
function usedBytes(db: DatabaseSync): number {
  const read = (pragma: string): number => Number(Object.values(db.prepare(`PRAGMA ${pragma}`).get() ?? {})[0] ?? 0);
  return (read('page_count') - read('freelist_count')) * read('page_size');
}

/** Make the new file and its folder entry durable: SQLite does not sync a
 * `VACUUM INTO` output, and the migration that follows commits durably. */
function syncCopy(path: string): void {
  const fd = openSync(path, 'r');
  try { fsyncSync(fd); } finally { closeSync(fd); }
  const dir = openSync(dirname(path), 'r');
  try {
    fsyncSync(dir);
  } catch (error) {
    // Some filesystems refuse fsync on a folder; the file itself is synced.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EINVAL' && code !== 'ENOTSUP') throw error;
  } finally {
    closeSync(dir);
  }
}

/** The copy opens, read-only, and holds exactly the applied migrations. */
function verifyCopy(path: string, applied: number, fromVersion: number): void {
  const copy = new DatabaseSync(path, { readOnly: true });
  try {
    const row = copy.prepare('SELECT count(*) AS n, max(id) AS top FROM schema_migrations').get() as { n: number; top: number | null };
    if (row.n !== applied || row.top !== fromVersion) {
      throw new Error(`it holds ${String(row.n)} migrations up to ${String(row.top)}, the ledger ${String(applied)} up to ${String(fromVersion)}`);
    }
    const check = copy.prepare('PRAGMA quick_check').all() as Record<string, unknown>[];
    const verdict = check.map((entry) => String(Object.values(entry)[0])).join('; ');
    if (verdict !== 'ok') throw new Error(`quick_check reports: ${verdict}`);
  } finally {
    copy.close();
  }
}

/**
 * Take a consistent copy of the open ledger beside it with SQLite's own
 * `VACUUM INTO` (a read transaction: a plain file copy of a WAL database can
 * miss the WAL or tear), sync it, and read it back. Unlike a plain `VACUUM`,
 * `VACUUM INTO` keeps every rowid, which the ledger orders several tables by;
 * it writes the used pages only, so the copy is no larger than the ledger.
 * It is synchronous: the boot copies before it listens. Throws
 * {@link LedgerMigrationCopyError} when any step fails. The file is created
 * here first, exclusively and owner-only, so a partial copy removed on failure
 * is always this call's own; a file that was already there is refused, never
 * touched.
 */
export function copyLedgerBeforeMigration(
  db: DatabaseSync,
  input: {
    readonly ledgerPath: string;
    readonly fromVersion: number;
    readonly toVersion: number;
    readonly applied: number;
    readonly ports?: Partial<MigrationCopyPorts>;
  },
): MigrationCopy {
  const ports = { ...DEFAULT_MIGRATION_COPY_PORTS, ...input.ports };
  const started = performance.now();
  const dir = dirname(input.ledgerPath);
  const path = join(dir, migrationCopyName(input.ledgerPath, input.fromVersion, input.toVersion, ports.now()));
  const neededBytes = usedBytes(db);
  const freeBytes = ports.freeBytes(dir);
  const refuse = (reason: string, cause?: unknown): LedgerMigrationCopyError => new LedgerMigrationCopyError({
    ledger: input.ledgerPath, copy: path, fromVersion: input.fromVersion, toVersion: input.toVersion, neededBytes, freeBytes, reason, cause,
  });
  if (freeBytes !== null && freeBytes < neededBytes) throw refuse('not enough free space');
  try {
    // Owner-only, like the rest of the data directory. SQLite writes into an
    // existing empty file; 'wx' refuses one that is already there.
    closeSync(openSync(path, 'wx', 0o600));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    throw refuse(code === 'EEXIST' ? `${path} already exists and is not this copy` : `cannot create ${path} (${(error as Error).message})`, error);
  }
  try {
    db.prepare('VACUUM INTO ?').run(path);
  } catch (error) {
    removePartial(path);
    throw refuse(`SQLite could not copy the ledger into ${path} (${(error as Error).message})`, error);
  }
  try {
    syncCopy(path);
    verifyCopy(path, input.applied, input.fromVersion);
  } catch (error) {
    removePartial(path);
    throw refuse(`the copy ${path} could not be made durable and read back (${(error as Error).message})`, error);
  }
  return {
    path,
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    bytes: lstatSync(path).size,
    durationMs: Math.round(performance.now() - started),
  };
}

/** Remove the file this call created; a failure here must not hide the copy's own error. */
function removePartial(path: string): void {
  try {
    if (existsSync(path)) unlinkSync(path);
  } catch {
    // The refusal names the path, so a leftover is findable.
  }
}

/**
 * Retention, run only after a boot that copied and then migrated: keep the
 * newest copy of each of the {@link MIGRATION_COPIES_KEPT} highest schema
 * versions the copies hold, and the copy this boot made; remove the other
 * copies. Only regular files named exactly as this mechanism names them, for
 * this ledger file, are ever considered. Never throws: the migration has
 * committed, and a copy that cannot be removed is reported, not fatal.
 */
export function pruneMigrationCopies(ledgerPath: string, keep: string): MigrationCopyPrune {
  const dir = dirname(ledgerPath);
  const ledgerName = basename(ledgerPath);
  const copies: { readonly file: string; readonly from: number; readonly at: string }[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    return { removed: [], failed: [{ file: dir, error: (error as Error).message }] };
  }
  for (const file of names) {
    const match = COPY_NAME.exec(file);
    if (match?.groups === undefined || match.groups['ledger'] !== ledgerName) continue;
    try {
      if (!lstatSync(join(dir, file)).isFile()) continue;
    } catch {
      continue;
    }
    copies.push({ file, from: Number(match.groups['from']), at: match.groups['at'] ?? '' });
  }
  const versions = [...new Set(copies.map((copy) => copy.from))].sort((a, b) => b - a).slice(0, MIGRATION_COPIES_KEPT);
  const kept = new Set<string>([basename(keep)]);
  for (const version of versions) {
    const newest = copies.filter((copy) => copy.from === version).sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))[0];
    if (newest !== undefined) kept.add(newest.file);
  }
  const removed: string[] = [];
  const failed: { file: string; error: string }[] = [];
  for (const copy of copies.filter((entry) => !kept.has(entry.file)).sort((a, b) => a.file.localeCompare(b.file))) {
    try {
      unlinkSync(join(dir, copy.file));
      removed.push(copy.file);
    } catch (error) {
      failed.push({ file: copy.file, error: (error as Error).message });
    }
  }
  return { removed, failed };
}

/** The durable record of a migrating boot's copy, written once the ledger is
 * open for the service (or a CLI) on the migrated schema. */
export function recordMigrationCopy(
  ledger: Pick<LedgerApi, 'appendCustomEvent'>,
  copy: MigrationCopy & { readonly prune: MigrationCopyPrune },
): void {
  ledger.appendCustomEvent({
    kind: LEDGER_COPY_EVENT,
    payload: {
      copy: copy.path,
      from_version: copy.fromVersion,
      to_version: copy.toVersion,
      bytes: copy.bytes,
      duration_ms: copy.durationMs,
      removed: copy.prune.removed,
      not_removed: copy.prune.failed,
    },
  });
}
