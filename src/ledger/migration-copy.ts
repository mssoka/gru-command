import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readdirSync, statfsSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';

/**
 * The copy of the ledger taken before a migration (docs/LEDGER.md, "Copy
 * before a migration"). A build refuses a ledger migrated past what it knows,
 * so going back after an update needs the ledger as it was before the update
 * migrated it. The service takes that copy itself, beside the ledger, before
 * the first pending migration runs; when it cannot, nothing is migrated and
 * the boot stops with {@link LedgerMigrationCopyError}.
 *
 * An update can take several starts to complete (a migration that fails is
 * retried at every start). The ledger records the run in two events written
 * inside the migrations' own transactions: {@link MIGRATION_STARTED_EVENT}
 * with the first migration a run commits, naming the copy taken before it
 * (what the build that ran before the update opens), and
 * {@link MIGRATION_COMPLETED_EVENT} with the last, naming that copy and the
 * previous update's. Retention keeps exactly those two.
 */

/** The setting that turns the copy off, as the owner writes it. */
export const MIGRATION_COPY_SETTING = 'copy_before_migration = false under [ledger] in config.toml';

/** Written with the first migration a run commits: `{ copy, from_version, to_version }`. */
export const MIGRATION_STARTED_EVENT = 'ledger.migration-started';

/** Written with the last migration of a run: `{ copy, previous_copy,
 * from_version, to_version, start_copy, kept, to_remove }`. */
export const MIGRATION_COMPLETED_EVENT = 'ledger.migration-completed';

const MIB = 1_048_576;

/** A copy this mechanism wrote: `<ledger file>.before-migration-<from>-to-<to>-<UTC time>`.
 * Nothing else beside the ledger is ever removed. */
const COPY_NAME = /^(?<ledger>.+)\.before-migration-(?<from>\d+)-to-(?<to>\d+)-(?<at>\d{8}T\d{9}Z)$/u;

/** What a migrating start copied, and what it then removed. */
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

/** Removal of copies: what went and what could not. */
export interface MigrationCopyPrune {
  readonly removed: readonly string[];
  readonly failed: readonly { readonly file: string; readonly error: string }[];
}

/** A copy file this mechanism wrote, found beside the ledger. */
export interface MigrationCopyFile {
  readonly file: string;
  readonly path: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  /** The UTC time in its name (`20261129T165012123Z`), which sorts. */
  readonly at: string;
  readonly bytes: number;
}

/** An update whose migrations are not all applied yet: its started record. */
export interface MigrationRun {
  readonly seq: number;
  /** The schema version the ledger had before the run's first migration. */
  readonly fromVersion: number;
  readonly toVersion: number;
  /** The copy taken before the run's first migration; null when the copy was off. */
  readonly copy: string | null;
}

/** The last completed update, as its completed record names it. */
export interface CompletedMigrationRun {
  readonly seq: number;
  /** The copy the build that ran before that update opens. */
  readonly copy: string | null;
  /** The same copy of the update before it. */
  readonly previousCopy: string | null;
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

function mib(bytes: number): string {
  return `${(bytes / MIB).toFixed(1)} MiB`;
}

/** Where a refused start stands, for the owner. */
interface RefusalContext {
  readonly ledger: string;
  readonly copy: string;
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly neededBytes: number;
  readonly freeBytes: number | null;
  readonly run: MigrationRun | null;
  readonly previous: CompletedMigrationRun | null;
  readonly existing: readonly MigrationCopyFile[];
}

/** One existing copy, with what it is for. */
function describeCopy(copy: MigrationCopyFile, context: RefusalContext): string {
  const role = copy.file === basenameOrNull(context.run?.copy)
    ? 'what the build that ran before this update opens: keep it'
    : copy.file === basenameOrNull(context.previous?.copy)
      ? 'what the build before that opens: keep it'
      : 'not needed to go back; removed when this update completes, so it can be deleted';
  return `${copy.file} (${mib(copy.bytes)}, ${role})`;
}

function basenameOrNull(path: string | null | undefined): string | null {
  return path === null || path === undefined ? null : basename(path);
}

/**
 * The copy could not be made, so this start migrated nothing. The message
 * says what failed, how much space the copy needs, which of GC's own copies
 * hold space and what each is for, the ledger's schema version now, which
 * copy (or the ledger itself) the build that ran before opens, and the ways on.
 */
export class LedgerMigrationCopyError extends Error {
  readonly ledger: string;
  readonly copy: string;
  /** The ledger's schema version now. */
  readonly fromVersion: number;
  readonly toVersion: number;
  readonly neededBytes: number;
  readonly freeBytes: number | null;
  /** What the build that ran before this update opens: a copy, or the ledger itself (null). */
  readonly previousBuildOpens: string | null;
  /** GC's own copies beside the ledger, which hold space. */
  readonly existingCopies: readonly string[];

  constructor(context: RefusalContext & { readonly reason: string; readonly cause?: unknown }) {
    const dir = dirname(context.ledger);
    const free = context.freeBytes === null ? 'free space unknown' : `${mib(context.freeBytes)} free`;
    const held = context.existing.reduce((sum, copy) => sum + copy.bytes, 0);
    const copies = context.existing.length === 0
      ? ''
      : ` GC's own earlier copies there hold ${mib(held)}: ${context.existing.map((copy) => describeCopy(copy, context)).join('; ')}.`;
    const where = context.run === null
      ? ` This start migrated nothing: ${context.ledger} is at schema version ${context.fromVersion}, as the build that ran before left it, and that build still opens it.`
      : ` This start migrated nothing: ${context.ledger} is at schema version ${context.fromVersion}, which an earlier start of this update migrated it to from ${context.run.fromVersion}. ` +
        (context.run.copy === null
          ? 'The build that ran before this update no longer opens it, and no copy was taken before that start (copy_before_migration was off).'
          : `The build that ran before this update no longer opens it: it opens ${context.run.copy}.`);
    const goingBack = context.run === null || context.run.copy === null
      ? ' (going back to the previous build then needs a copy of the ledger folder you made yourself, with the service stopped)'
      : ` (going back to the previous build still uses ${context.run.copy})`;
    super(
      `cannot copy the ledger before migrating it from schema version ${context.fromVersion} to ${context.toVersion}: ` +
        `${context.reason}. The copy needs about ${mib(context.neededBytes)} in ${dir} (${free}).${copies}${where} ` +
        `Free that space or make ${dir} writable, then start again; or set ${MIGRATION_COPY_SETTING} ` +
        `to migrate without a copy${goingBack}.`,
      context.cause === undefined ? undefined : { cause: context.cause },
    );
    this.name = 'LedgerMigrationCopyError';
    this.ledger = context.ledger;
    this.copy = context.copy;
    this.fromVersion = context.fromVersion;
    this.toVersion = context.toVersion;
    this.neededBytes = context.neededBytes;
    this.freeBytes = context.freeBytes;
    this.previousBuildOpens = context.run === null ? null : context.run.copy;
    this.existingCopies = context.existing.map((copy) => copy.path);
  }
}

/**
 * A migration failed at boot (it rolled back). Names the copy this start
 * took first, if any, and the copy the build that ran before this update
 * opens, so the log line says where the way back is.
 */
export class LedgerMigrationError extends Error {
  readonly migrationId: number;
  /** The copy this start took before migrating; null when none. */
  readonly copy: string | null;
  /** What the build that ran before this update opens: a copy, or null when it is
   * the ledger itself (nothing of this update committed) or no copy was taken. */
  readonly previousBuildOpens: string | null;

  constructor(input: {
    readonly migration: { readonly id: number; readonly name: string };
    readonly cause: unknown;
    readonly copy: string | null;
    readonly previousBuildOpens: string | null;
  }) {
    const copy = input.copy === null ? '' : `; this start copied the ledger to ${input.copy} first`;
    const back = input.previousBuildOpens === null || input.previousBuildOpens === input.copy
      ? ''
      : `; the build that ran before this update opens ${input.previousBuildOpens}`;
    super(
      `ledger migration ${input.migration.id} (${input.migration.name}) failed: ${String(input.cause)} — rolled back, nothing applied${copy}${back}`,
      { cause: input.cause },
    );
    this.name = 'LedgerMigrationError';
    this.migrationId = input.migration.id;
    this.copy = input.copy;
    this.previousBuildOpens = input.previousBuildOpens;
  }
}

/** `ledger.db.before-migration-41-to-42-20261129T165012123Z`: the config
 * backup's style (`config.toml.before-defaults-<version>-<time>`). */
export function migrationCopyName(ledgerPath: string, fromVersion: number, toVersion: number, at: Date): string {
  const time = at.toISOString().replace(/[-:]/gu, '').replace('.', '');
  return `${basename(ledgerPath)}.before-migration-${String(fromVersion)}-to-${String(toVersion)}-${time}`;
}

/** Every copy this mechanism wrote beside the ledger: regular files named
 * exactly in its pattern for this ledger file, oldest first. */
export function listMigrationCopies(ledgerPath: string): MigrationCopyFile[] {
  const dir = dirname(ledgerPath);
  const ledgerName = basename(ledgerPath);
  const copies: MigrationCopyFile[] = [];
  for (const file of readdirSync(dir)) {
    const match = COPY_NAME.exec(file);
    if (match?.groups === undefined || match.groups['ledger'] !== ledgerName) continue;
    const path = join(dir, file);
    let stats;
    try {
      stats = lstatSync(path);
    } catch {
      continue;
    }
    if (!stats.isFile()) continue;
    copies.push({
      file,
      path,
      fromVersion: Number(match.groups['from']),
      toVersion: Number(match.groups['to']),
      at: match.groups['at'] ?? '',
      bytes: stats.size,
    });
  }
  return copies.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.file.localeCompare(b.file)));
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
    readonly run: MigrationRun | null;
    readonly previous: CompletedMigrationRun | null;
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
    ledger: input.ledgerPath,
    copy: path,
    fromVersion: input.fromVersion,
    toVersion: input.toVersion,
    neededBytes,
    freeBytes,
    run: input.run,
    previous: input.previous,
    existing: listMigrationCopies(input.ledgerPath),
    reason,
    cause,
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

function removeCopies(copies: readonly MigrationCopyFile[]): MigrationCopyPrune {
  const removed: string[] = [];
  const failed: { file: string; error: string }[] = [];
  for (const copy of copies) {
    try {
      unlinkSync(copy.path);
      removed.push(copy.file);
    } catch (error) {
      failed.push({ file: copy.file, error: (error as Error).message });
    }
  }
  return { removed, failed };
}

/**
 * Once a new copy has been read back: the other copies holding the same
 * schema version are older snapshots of what it holds, so they go. This is
 * what bounds the copies while a migration fails at every start (one per
 * schema version, not one per start). `protect` (the copies the open run and
 * the last completed update name) is never removed. Never throws.
 */
export function replaceSameVersionCopies(
  ledgerPath: string,
  copy: MigrationCopy,
  protect: readonly (string | null)[],
): MigrationCopyPrune {
  const keep = new Set([basename(copy.path), ...protect.flatMap((path) => (path === null ? [] : [basename(path)]))]);
  try {
    return removeCopies(listMigrationCopies(ledgerPath).filter((entry) => entry.fromVersion === copy.fromVersion && !keep.has(entry.file)));
  } catch (error) {
    return { removed: [], failed: [{ file: dirname(ledgerPath), error: (error as Error).message }] };
  }
}

/** Which copies a completed update keeps and which it removes. */
export interface MigrationRetentionPlan {
  readonly keep: readonly string[];
  readonly remove: readonly MigrationCopyFile[];
}

/**
 * Retention when an update completes: keep the copy taken before its first
 * start (what the build that ran before it opens) and the same copy of the
 * update before it; every other copy this mechanism wrote goes, the copies of
 * failed starts in between included.
 */
export function planMigrationRetention(ledgerPath: string, keep: readonly (string | null)[]): MigrationRetentionPlan {
  const names = [...new Set(keep.flatMap((path) => (path === null ? [] : [basename(path)])))];
  return { keep: names, remove: listMigrationCopies(ledgerPath).filter((copy) => !names.includes(copy.file)) };
}

/** Carry out a retention plan after the completing migration committed. Never throws. */
export function applyMigrationRetention(plan: MigrationRetentionPlan): MigrationCopyPrune {
  return removeCopies(plan.remove);
}

function recordPayload(seq: number, kind: string, payload: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch (error) {
    throw new Error(`ledger event ${String(seq)} (${kind}) does not hold JSON: ${(error as Error).message}`, { cause: error });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`ledger event ${String(seq)} (${kind}) is not a migration record this build can read`);
  }
  return parsed as Record<string, unknown>;
}

function pathOrNull(value: unknown, seq: number, kind: string, field: string): string | null {
  if (value === null || typeof value === 'string') return value;
  throw new Error(`ledger event ${String(seq)} (${kind}) has a ${field} that is neither a path nor null`);
}

function version(value: unknown, seq: number, kind: string, field: string): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return value;
  throw new Error(`ledger event ${String(seq)} (${kind}) has a ${field} that is not a schema version`);
}

function newest(db: DatabaseSync, kind: string): { readonly seq: number; readonly payload: string } | null {
  const row = db.prepare('SELECT seq, payload FROM events WHERE kind = ? ORDER BY seq DESC LIMIT 1').get(kind) as
    | { seq: number; payload: string }
    | undefined;
  return row ?? null;
}

/** The last completed update, from its completed record; null when none. */
export function readLastCompletedRun(db: DatabaseSync): CompletedMigrationRun | null {
  const row = newest(db, MIGRATION_COMPLETED_EVENT);
  if (row === null) return null;
  const payload = recordPayload(row.seq, MIGRATION_COMPLETED_EVENT, row.payload);
  return {
    seq: row.seq,
    copy: pathOrNull(payload['copy'], row.seq, MIGRATION_COMPLETED_EVENT, 'copy'),
    previousCopy: pathOrNull(payload['previous_copy'], row.seq, MIGRATION_COMPLETED_EVENT, 'previous_copy'),
  };
}

/** The update in progress: the newest started record with no completed record after it. */
export function readOpenMigrationRun(db: DatabaseSync, completed: CompletedMigrationRun | null): MigrationRun | null {
  const row = newest(db, MIGRATION_STARTED_EVENT);
  if (row === null || (completed !== null && completed.seq > row.seq)) return null;
  const payload = recordPayload(row.seq, MIGRATION_STARTED_EVENT, row.payload);
  return {
    seq: row.seq,
    fromVersion: version(payload['from_version'], row.seq, MIGRATION_STARTED_EVENT, 'from_version'),
    toVersion: version(payload['to_version'], row.seq, MIGRATION_STARTED_EVENT, 'to_version'),
    copy: pathOrNull(payload['copy'], row.seq, MIGRATION_STARTED_EVENT, 'copy'),
  };
}

/** Append a migration record inside the migration's own transaction (the
 * runner's transaction; migrations already write events in SQL). */
export function insertMigrationRecord(db: DatabaseSync, kind: string, payload: Record<string, unknown>, at: Date): void {
  db.prepare('INSERT INTO events (ts, kind, payload) VALUES (?, ?, ?)').run(at.toISOString(), kind, JSON.stringify(payload));
}
