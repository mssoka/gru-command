import {
  accessSync,
  closeSync,
  constants as fsConstants,
  copyFileSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  renameSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { withSessionLockCoordination } from './lock-coordination.js';
import { processIdentitySync } from '../runtime/review-host-exit.js';
import type { LogLevel } from '../logger.js';

/** Minimal structured-log sink the store depends on. */
export type StoreLog = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

export interface SessionLockInfo {
  readonly host?: string;
  readonly pid: number;
  readonly bootId: string;
  readonly acquiredAt: string;
  readonly heartbeatAt: string;
  /** When the holding process started, as the OS reports it (see
   * `processIdentitySync`). It tells the holder apart from a later process
   * given the same pid. Absent in a lock an earlier build wrote, and where
   * the platform cannot report it. */
  readonly startIdentity?: string;
}

const KEPT_LOCK_REMEDY = 'It is not reclaimed by itself: remove it once no process holds it';
const CUT_LOCK_REMEDY = 'A lock left empty or cut short is reclaimed once it has gone unchanged for 60 s';

export class LockBusyError extends Error {
  constructor(
    readonly file: string,
    readonly holder: SessionLockInfo,
  ) {
    super(
      `session file ${file} is locked by pid ${holder.pid} (acquired ${holder.acquiredAt}); ` +
        'refusing second writer — single-writer rule (SPEC ruling 1/12)',
    );
    this.name = 'LockBusyError';
  }
}

/** The lock file cannot be parsed — refuse to steal; loud, never silent. */
export class LockUnreadableError extends Error {
  constructor(
    readonly file: string,
    readonly detail: string,
    /** What becomes of the lock. Only the ordinary acquisition's cut-write
     * path passes the reclaim wording: nothing else ever reclaims one. */
    remedy: string = KEPT_LOCK_REMEDY,
  ) {
    super(`session lock ${file} is unreadable (${detail}); refusing to take it over. ${remedy}`);
    this.name = 'LockUnreadableError';
  }
}

/**
 * The main shutdown record already belongs to a NEWER shutdown (owner
 * amendment #15 / E1): exactly one writer owns it at a time, and an older
 * draining process stands down rather than erase the newer process's stage.
 * The message names the holder; the stand-down is also logged by the store.
 */
export class ShutdownRecordOwnedError extends Error {
  constructor(
    readonly file: string,
    readonly holder: ShutdownRecord,
    readonly writer: Pick<ShutdownRecord, 'pid' | 'startedAt' | 'generation'>,
  ) {
    super(
      `shutdown record ${file} is owned by pid ${String(holder.pid)} (generation ${String(holder.generation)}, ` +
        `stage ${holder.stage}); refusing the older writer pid ${String(writer.pid)} ` +
        `(generation ${String(writer.generation)}) — the older writer stands down`,
    );
    this.name = 'ShutdownRecordOwnedError';
  }
}

export interface GrowthFinding {
  readonly file: string;
  readonly kind: 'grew' | 'shrunk' | 'deleted';
  readonly grewByBytes: number;
  readonly previousBytes: number;
  readonly currentBytes: number;
}

export interface GrowthReport {
  /** Files that changed since the last persisted snapshot — normally while
   * the service was down; a hard stop during a pass can also cover bytes
   * written just before it. */
  readonly findings: readonly GrowthFinding[];
  /** ok = baseline read; missing = first boot ever; corrupt = baseline unreadable (degraded — findings are against an empty baseline). */
  readonly snapshotState: 'ok' | 'missing' | 'corrupt';
  readonly scannedAt: string;
}

/**
 * One tracked session file as the backup pass sees it: enumerated once and
 * stat'ed once, then reused for the copy decision, the prune and the size
 * snapshot (SPEC ruling 12).
 */
export interface SessionSourceScan {
  /** Absolute path of the live session file. */
  readonly file: string;
  /** Path relative to the sessions dir — the change-baseline key. */
  readonly key: string;
  /** Flattened key the backup file name is built from. */
  readonly backupKey: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly ctimeMs: number;
}

/** Fingerprint of the content last copied into a source's backup. */
export interface BackupBaselineEntry {
  /** Size of the source when the pass scanned it for the copy. */
  readonly size: number;
  /** Modification time when the pass scanned it for the copy. */
  readonly mtimeMs: number;
  /**
   * Status-change time when the pass scanned it. A write cannot restore it
   * through the filesystem API (unlike mtime), so a same-size rewrite with a
   * restored mtime still reads as changed.
   */
  readonly ctimeMs: number;
  /**
   * File name (inside the backup dir) of the generation this entry records.
   * The pass verifies it still exists: an out-of-band reclaim of the backup
   * dir must never silence a source's backups forever.
   */
  readonly backup: string;
}

/** Bumped when the shutdown record's shape changes incompatibly; an earlier
 * release's record (no version) is then read as legacy, never as progress. */
const SHUTDOWN_RECORD_VERSION = 1;

/** How many declined predecessor records the carried-forward index keeps:
 * one per still-draining predecessor, bounded so the artifact stays tiny. */
const DEFERRED_SHUTDOWN_RECORD_MAX = 8;

/** One entry of the carried-forward index (owner amendments #7, #10).
 * `reported_at` is the entry's idempotence marker (amendment #13 / Z2): a
 * report whose deferred-entry cleanup fails must never emit a second event. */
export interface DeferredShutdownRecordEntry {
  readonly deferred_at: string;
  readonly deferred_by: { readonly pid: number; readonly boot_id: string };
  readonly record: ShutdownRecord;
  readonly reported_at?: string;
  readonly reported_by_pid?: number;
}

/** The identity of ONE predecessor shutdown: written at its begin record and
 * never changed by its later stage/terminal writes (amendment #10 / C2). */
export function sameShutdownPredecessor(
  left: Pick<ShutdownRecord, 'pid' | 'startedAt' | 'bootId'>,
  right: Pick<ShutdownRecord, 'pid' | 'startedAt' | 'bootId'>,
): boolean {
  return left.pid === right.pid && left.startedAt === right.startedAt && left.bootId === right.bootId;
}

/** Whether a shutdown still owes a boot report: it has no terminal entry, or
 * it ended without finishing its stages (a forced or fatal exit). A `complete`
 * or `failed` entry is that shutdown's own account of itself (amendment #8). */
export function shutdownRecordNeedsReport(record: Pick<ShutdownRecord, 'terminal'>): boolean {
  return record.terminal === null || record.terminal.outcome === 'forced' || record.terminal.outcome === 'fatal';
}

/** The stage name a shutdown record begins with: the record's own creation at
 * `shutdown begin` (the pre-first-await checkpoint). */
export const SHUTDOWN_BEGIN_STAGE = 'shutdown-begin';

/** The stage name a fatal exit during ordinary operation opens its minimal
 * record with (owner amendment #20 / Y3): no shutdown checkpoint ran. */
export const SHUTDOWN_FATAL_EXIT_STAGE = 'fatal-exit';

/** One stage a shutdown entered, and when it began. */
export interface ShutdownStageEntry {
  readonly name: string;
  readonly at: string;
}

/** How a shutdown ended on its own process. `complete`, `failed` and `forced`
 * are the shutdown seam's terminal entries; `fatal` is the crash-forensics
 * handler's (amendment #2), naming the failure. A process ended from OUTSIDE
 * (SIGKILL, OOM, a forced stop) writes none of these: its record keeps
 * `terminal: null` and the next boot reports the silence. */
export type ShutdownTerminalOutcome = 'complete' | 'failed' | 'forced' | 'fatal';

/** The terminal entry the process writes when it ends. */
export interface ShutdownTerminalEntry {
  readonly outcome: ShutdownTerminalOutcome;
  /** The last stage the shutdown had entered when it ended. */
  readonly stage: string;
  readonly at: string;
  /** For a `fatal` exit: the failure that ended the process (bounded). */
  readonly reason?: string;
}

/** How long a terminal entry's failure text may be (a record stays tiny). */
const SHUTDOWN_TERMINAL_REASON_MAX = 500;

/**
 * `sessions/store-shutdown-checkpoint.json` — the durable shutdown record
 * (issue #243 F-H4, extended for restart forensics).
 *
 * It keeps the H4 fields (`phase`, `printedAt`, `sessions`, `pendingWork`) so
 * the pre-first-await checkpoint contract is unchanged, and adds the progress
 * cursor a restart needs: WHO began the shutdown, every stage it entered, and
 * the terminal entry its own seam wrote (if it reached one).
 */
export interface ShutdownRecord {
  readonly version: typeof SHUTDOWN_RECORD_VERSION;
  readonly phase: 'shutdown-checkpoint';
  /** The process that began the shutdown. */
  readonly pid: number;
  readonly host: string;
  readonly bootId: string;
  /** When the record was first written (the `shutdown begin` checkpoint). */
  readonly printedAt: string;
  /** When the shutdown began (the same instant, named by its own contract). */
  readonly startedAt: string;
  /**
   * The writer's ordering generation (owner amendment #19 / X1): a monotonic,
   * intrinsic counter claimed under the store's cross-process coordination
   * lock, NOT a wall-clock stamp. A new shutdown claims `onDisk + 1` inside
   * that lock, so two processes whose shutdowns begin in the same
   * millisecond (or after a backwards clock step) still get distinct,
   * ordered generations. Equal generations are refused deterministically.
   */
  readonly generation: number;
  /** The stage the shutdown is in (the last entry of {@link stages}). */
  readonly stage: string;
  /** Every stage the shutdown entered, in order. */
  readonly stages: readonly ShutdownStageEntry[];
  readonly terminal: ShutdownTerminalEntry | null;
  /** Set by the first boot that reported this record as unfinished, so one
   * predecessor is never reported by every later boot. */
  readonly reported: { readonly at: string; readonly by_pid: number } | null;
  readonly sessions: { readonly [file: string]: number };
  readonly pendingWork: readonly unknown[];
}

/** What a boot can read from the shutdown record file. */
export type ShutdownRecordRead =
  | { readonly state: 'ok'; readonly record: ShutdownRecord }
  /** No shutdown ever began (or a first-ever boot). */
  | { readonly state: 'missing' }
  /** Written by an earlier release: it proves a checkpoint happened but has no
   * stage/terminal progress, so it is never reported as unfinished. */
  | { readonly state: 'legacy'; readonly detail: string }
  | { readonly state: 'corrupt'; readonly detail: string };

/** What one backup pass did (`skipped` = unchanged sources left alone). */
export interface BackupPassResult {
  readonly created: string[];
  readonly pruned: string[];
  readonly skipped: number;
}

/**
 * `sessions/backup-baseline.json` — the recorded change baseline of the
 * hourly backup pass. Keys are source paths relative to the sessions dir.
 * Deliberately a SEPARATE file from `store-state.json`: that one is a bare
 * size map whose keys growth detection reads as session files.
 */
export interface BackupBaseline {
  readonly version: typeof BACKUP_BASELINE_VERSION;
  readonly sources: { readonly [relativePath: string]: BackupBaselineEntry };
}

interface SizeSnapshot {
  readonly [file: string]: number;
}

const LOCK_HEARTBEAT_MS = 5_000;
/** How long an unreadable lock must have gone unchanged before it can be
 * reclaimed: many times a running holder's heartbeat. */
const UNREADABLE_LOCK_RECLAIM_AGE_MS = 60_000;
/** The pause before a shutdown's terminal entry is written a second time. */
const SHUTDOWN_TERMINAL_RETRY_PAUSE_MS = 25;

/** The form of a start identity (`linux`, `ps`): two forms never compare. */
const identityForm = (identity: string): string => identity.slice(0, identity.indexOf(':') + 1);

/** Block this thread briefly. The one caller is on its way out. */
const pauseSync = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};
const BACKUP_INTERVAL_MS = 60 * 60 * 1000; // hourly (SPEC ruling 12)
/** One ISO-hour slot: the span a generation's stamp stands for. */
const BACKUP_SLOT_MS = 60 * 60 * 1000;
const BACKUP_SUFFIX = '.bak';
const BACKUP_BASELINE_VERSION = 1;
/**
 * Maximum backup-generation age. A source that stopped changing would
 * otherwise hold every generation it ever produced: the count retention only
 * bounds sources that keep producing. Seven days matches the measured idle
 * threshold of the live instance (sources idle longer than a week held the
 * bulk of the generations nobody would ever restore from).
 */
export const BACKUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** Generations kept per live source (the default the docs state). */
export const DEFAULT_BACKUP_RETENTION = 24;

/**
 * Durable session store (EPICS E2 story 3; SPEC ruling 12).
 *
 * Owns everything AROUND the session files: directory layout, the exclusive
 * inter-process lock for the active file, hourly rolling backups with
 * retention, and boot-time growth detection (the emergency-console reload
 * contract). The files themselves are written append-only by the runtime
 * adapter — this store never rewrites them.
 */
export class SessionStore {
  readonly sessionsDir: string;
  /** Identifies locks created by THIS store instance (release safety). The
   * random suffix keeps two instances created in the same millisecond apart:
   * the boot report compares a record's boot id with this one to tell its own
   * record from a predecessor's, so a collision would hide a predecessor. */
  private readonly bootId = `${process.pid}-${Date.now()}-${randomUUID()}`;
  /** This store instance's process-identity (pid + creation instant): the
   * `bootId` its locks carry and its shutdown record is written with, so a
   * boot can tell this process's own record from a predecessor's. */
  get ownBootId(): string {
    return this.bootId;
  }
  private readonly backupDir: string;
  private readonly stateFile: string;
  private readonly baselineFile: string;
  /** The intended baseline, written before the pass's copies (see runBackup). */
  private readonly baselinePendingFile: string;
  /** The durable shutdown record (extended H4 checkpoint artifact). */
  private readonly shutdownRecordFile: string;
  /** A predecessor record whose report was DECLINED (its pid was alive): it
   * survives this process's own checkpoint so a later boot still reports it. */
  private readonly deferredRecordFile: string;
  private readonly retention: number;
  private readonly backupMaxAgeMs: number;
  private readonly log: StoreLog;
  private readonly readStartIdentity: (pid: number) => string | null;
  private readonly heldLocks = new Set<string>();
  private readonly heartbeats = new Map<string, ReturnType<typeof setInterval>>();
  private backupTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;
  /** The shutdown record THIS process is writing, once its checkpoint landed. */
  private shutdownRecord: ShutdownRecord | null = null;

  constructor(
    readonly dataDir: string,
    opts: {
      retention?: number;
      backupMaxAgeMs?: number;
      log?: StoreLog;
      /** The OS start identity of the process holding a pid (tests supply one). */
      processStartIdentity?: (pid: number) => string | null;
    } = {},
  ) {
    if (opts.backupMaxAgeMs !== undefined && (!Number.isSafeInteger(opts.backupMaxAgeMs) || opts.backupMaxAgeMs < 0)) {
      throw new Error(
        `session store backupMaxAgeMs must be a non-negative safe integer of milliseconds (got ${String(opts.backupMaxAgeMs)})`,
      );
    }
    if (opts.retention !== undefined && (!Number.isSafeInteger(opts.retention) || opts.retention < 0)) {
      throw new Error(`session store retention must be a non-negative safe integer (got ${String(opts.retention)})`);
    }
    this.sessionsDir = join(dataDir, 'sessions');
    this.backupDir = join(this.sessionsDir, 'backups');
    this.stateFile = join(this.sessionsDir, 'store-state.json');
    this.baselineFile = join(this.sessionsDir, 'backup-baseline.json');
    this.baselinePendingFile = join(this.sessionsDir, 'backup-baseline.json.pending');
    this.shutdownRecordFile = join(this.sessionsDir, 'store-shutdown-checkpoint.json');
    this.deferredRecordFile = join(this.sessionsDir, 'store-shutdown-deferred.json');
    this.retention = opts.retention ?? DEFAULT_BACKUP_RETENTION;
    this.backupMaxAgeMs = opts.backupMaxAgeMs ?? BACKUP_MAX_AGE_MS;
    this.log = opts.log ?? (() => {});
    this.readStartIdentity = opts.processStartIdentity ?? processIdentitySync;
    // Session transcripts carry full prompt/tool content — the sessions
    // dir is owner-only; nothing else should traverse it.
    mkdirSync(this.sessionsDir, { recursive: true, mode: 0o700 });
  }

  /**
   * Role + cwd scoped session dir, mirroring the standard pi pattern
   * (`--<dashed-cwd>--`) under the instance data dir (SPEC rulings 7/12).
   * An 8-hex cwd-hash suffix makes distinct-but-dash-colliding cwds
   * (/a-b/c vs /a/b-c) unique while keeping the pi-flavored prefix.
   */
  sessionDirFor(role: string, cwd: string): string {
    const resolved = resolve(cwd);
    const dashed = `--${resolved.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
    const hash = createHash('sha256').update(resolved).digest('hex').slice(0, 8);
    return join(this.sessionsDir, role, `${dashed}-${hash}`);
  }

  lockFileFor(sessionFile: string): string {
    return `${sessionFile}.lock`;
  }

  private writeNewLockFile(fd: number, content: string): void {
    writeFileSync(fd, content, 'utf-8');
  }

  private unlinkLockFile(lockFile: string): void {
    unlinkSync(lockFile);
  }

  /** Whether THIS store instance currently holds the file's lock. */
  isHeld(sessionFile: string): boolean {
    return this.heldLocks.has(sessionFile);
  }

  /**
   * Acquire the exclusive lock for a session file. The lock is a sidecar
   * `.lock` file created with O_EXCL holding pid, heartbeat and start
   * identity; a second writer is rejected loudly (LockBusyError naming the
   * holder). Heartbeat age never frees a readable lock: reclaiming one needs
   * a bound local owner whose process is positively gone, at the exact
   * unchanged lock pathname (see `stealIfStale`). Only a lock that does not
   * parse is freed by age (see `reclaimUnreadableLock`).
   */
  acquireLock(sessionFile: string, allowStaleTakeover = true): void {
    if (this.disposed) throw new Error('session store disposed');
    withSessionLockCoordination(sessionFile, () => this.acquireLockWithinCoordination(sessionFile, allowStaleTakeover));
  }

  private acquireLockWithinCoordination(sessionFile: string, allowStaleTakeover: boolean): void {
    if (this.heldLocks.has(sessionFile)) return; // already ours (re-entrant)
    const lockFile = this.lockFileFor(sessionFile);
    const startIdentity = this.startIdentityOf(process.pid);
    const info: SessionLockInfo = {
      host: hostname(),
      pid: process.pid,
      bootId: this.bootId,
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
      ...(startIdentity === null ? {} : { startIdentity }),
    };
    // Each EEXIST either throws LockBusyError (genuinely held) or steals a
    // stale/unreadable lock; the bounded counter keeps a pathological
    // steal-lose-retry race from spinning forever.
    let steals = 0;
    for (;;) {
      let fd: number;
      try {
        fd = openSync(lockFile, 'wx');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (steals >= 3) {
          throw new Error(`cannot acquire session lock ${lockFile}: lock keeps reappearing`);
        }
        steals += 1;
        if (!allowStaleTakeover) throw new LockBusyError(lockFile, JSON.parse(readFileSync(lockFile, 'utf8')) as SessionLockInfo);
        this.stealIfStale(lockFile);
        continue;
      }
      try {
        try {
          this.writeNewLockFile(fd, `${JSON.stringify(info)}\n`);
        } finally {
          closeSync(fd);
        }
      } catch (error) {
        // This process created the file just now with O_EXCL, inside the
        // reservation, so it is its own. Left behind empty or half written it
        // would refuse this store's own retries until the age gate.
        try {
          this.unlinkLockFile(lockFile);
        } catch (cleanup) {
          this.log('warn', 'a half-written session lock could not be removed', { lockFile, error: String(cleanup) });
        }
        throw error;
      }
      break;
    }
    this.heldLocks.add(sessionFile);
    let restoreFailureSaid = false;
    const heartbeat = setInterval(() => {
      try {
        withSessionLockCoordination(sessionFile, () => {
          const text = readFileSync(lockFile, 'utf-8');
          let current: SessionLockInfo;
          try {
            current = JSON.parse(text) as SessionLockInfo;
          } catch {
            // Our lock, no longer readable. One that goes unchanged past the
            // age gate can be reclaimed, so its holder rewrites it.
            try {
              writeFileSync(lockFile, `${JSON.stringify({ ...info, heartbeatAt: new Date().toISOString() })}\n`, 'utf-8');
              this.log('warn', 'unreadable session lock restored by its holder', { lockFile });
            } catch (error) {
              // Said once for this lock; later beats try again quietly.
              if (!restoreFailureSaid) {
                restoreFailureSaid = true;
                this.log('warn', 'unreadable session lock could not be restored by its holder', {
                  lockFile,
                  error: String(error),
                });
              }
            }
            return;
          }
          if (current.host === info.host && current.pid === info.pid && current.bootId === info.bootId) {
            const next = `${JSON.stringify({ ...current, heartbeatAt: new Date().toISOString() })}\n`;
            // Fixed-length rewrite keeps the lock file tiny (pid, bootId
            // and ISO heartbeat timestamps are constant width); O_EXCL
            // ownership was proven above and the heartbeat owns this file.
            const wfd = openSync(lockFile, 'r+');
            writeFileSync(wfd, next, 'utf-8');
            closeSync(wfd);
          }
        });
      } catch {
        // A stolen/unreadable lock file is re-evaluated on release; never
        // take the process down from housekeeping.
      }
    }, LOCK_HEARTBEAT_MS);
    heartbeat.unref();
    this.heartbeats.set(sessionFile, heartbeat);
  }

  /** Bounded checkpoint recovery: reclaim only the exact absent original
   * PID's lock, never heartbeat expiry or logical-minion reuse. */
  ownedLockIdentity(sessionFile: string): { readonly host: string; readonly pid: number; readonly bootId: string } {
    return withSessionLockCoordination(sessionFile, () => {
      const lockFile = this.lockFileFor(sessionFile);
      const holder = JSON.parse(readFileSync(lockFile, 'utf8')) as SessionLockInfo;
      if (!this.heldLocks.has(sessionFile) || holder.host !== hostname() || holder.pid !== process.pid || holder.bootId !== this.bootId) {
        throw new LockBusyError(lockFile, holder);
      }
      return { host: holder.host, pid: holder.pid, bootId: holder.bootId };
    });
  }

  acquireLockAfterHostExit(sessionFile: string, expectedPid: number, expectedOwner?: { readonly host: string; readonly pid: number; readonly bootId: string }): void {
    if (this.disposed) throw new Error('session store disposed');
    withSessionLockCoordination(sessionFile, () => this.acquireLockAfterHostExitWithinCoordination(sessionFile, expectedPid, expectedOwner));
  }

  private acquireLockAfterHostExitWithinCoordination(sessionFile: string, expectedPid: number,
    expectedOwner?: { readonly host: string; readonly pid: number; readonly bootId: string }): void {
    const lockFile = this.lockFileFor(sessionFile);
    let holder: SessionLockInfo;
    try { holder = JSON.parse(readFileSync(lockFile, 'utf8')) as SessionLockInfo; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.acquireLockWithinCoordination(sessionFile, false); return; }
      throw new LockUnreadableError(lockFile, String(error));
    }
    const snapshot = statSync(lockFile);
    if (expectedOwner === undefined || expectedOwner.pid !== expectedPid || expectedOwner.host !== hostname() || holder.host !== expectedOwner.host ||
        holder.pid !== expectedOwner.pid || holder.bootId !== expectedOwner.bootId) throw new LockBusyError(lockFile, holder);
    try { process.kill(expectedPid, 0); throw new LockBusyError(lockFile, holder); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
    // Re-read exact content before unlink; the coordinator keeps replacement
    // owners from entering between this identity check and pathname removal.
    const current = statSync(lockFile);
    if (current.ino !== snapshot.ino || current.dev !== snapshot.dev || JSON.stringify(JSON.parse(readFileSync(lockFile, 'utf8'))) !== JSON.stringify(holder)) throw new LockBusyError(lockFile, holder);
    this.unlinkLockFile(lockFile);
    this.acquireLockWithinCoordination(sessionFile, false);
  }

  /**
   * Reclaim a lock file whose recorded holder is POSITIVELY ABSENT on this
   * host. The heartbeat's age is evidence in the log line, never the proof:
   * it only ever permitted bounded inspection, and a predecessor that left a
   * lock behind while its pid is gone must not block the next boot for a
   * minute. The proof is at least as strong as the age gate it replaces:
   *  - the recorded identity is complete and bound to THIS host (host, a
   *    positive safe-integer pid, a non-empty boot id, a parseable heartbeat);
   *  - the recorded PROCESS is positively gone: its pid is absent (ESRCH), or
   *    the process now holding it started at another time than the one the
   *    lock recorded (a pid handed on by a host restart, or a container whose
   *    service always runs as one pid and keeps its host name; a pid means
   *    something only inside one pid namespace). A live pid (EPERM included)
   *    with no recorded start, one that cannot be read, or one in another
   *    form is retained ownership, never absence;
   *  - the exact lock pathname is unchanged — device/inode AND complete
   *    content re-checked right before the unlink — so a replacement installed
   *    during observation is never deleted.
   * A live holder of a readable lock is still refused. A lock nothing can be
   * read from has no owner to prove: see {@link reclaimUnreadableLock}.
   */
  private stealIfStale(lockFile: string): void {
    let holder: SessionLockInfo;
    try {
      holder = JSON.parse(readFileSync(lockFile, 'utf-8')) as SessionLockInfo;
    } catch (firstError) {
      // Transient read failures (racing the holder's own heartbeat rewrite,
      // momentary I/O) must NOT unlink a live lock — retry once, then
      // refuse loudly. A lock that still does not parse is judged by age.
      let judged: Buffer | null = null;
      try {
        judged = readFileSync(lockFile);
        holder = JSON.parse(judged.toString('utf-8')) as SessionLockInfo;
      } catch (secondError) {
        // Text that does not parse can be a cut write; anything else that
        // stops the read stays refused.
        if (judged === null || !(secondError instanceof SyntaxError)) {
          throw new LockUnreadableError(lockFile, String(secondError ?? firstError));
        }
        this.reclaimUnreadableLock(lockFile, judged, String(secondError));
        return;
      }
    }
    if (typeof holder !== 'object' || holder === null || Array.isArray(holder)) throw new LockUnreadableError(lockFile, 'owner identity is not an object');
    const age = Date.now() - Date.parse(holder.heartbeatAt);
    if (holder?.host !== hostname() ||
        !Number.isSafeInteger(holder.pid) || holder.pid <= 0 ||
        typeof holder.bootId !== 'string' || holder.bootId.trim() === '' ||
        typeof holder.heartbeatAt !== 'string' || !Number.isFinite(age)) {
      throw new LockBusyError(lockFile, holder);
    }
    const snapshot = statSync(lockFile);
    let pidAlive = true;
    try {
      process.kill(holder.pid, 0);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') pidAlive = false;
      else if (code !== 'EPERM') throw new LockBusyError(lockFile, holder);
    }
    // A live pid is the holder only while it is the same process.
    if (pidAlive && !this.holderReplaced(holder)) throw new LockBusyError(lockFile, holder);
    // The coordinator serializes cooperative owners. Re-read the inode and
    // complete identity as well: absence of a predecessor never permits
    // deleting a replacement installed during observation.
    const current = statSync(lockFile);
    if (current.ino !== snapshot.ino || current.dev !== snapshot.dev ||
        JSON.stringify(JSON.parse(readFileSync(lockFile, 'utf8'))) !== JSON.stringify(holder)) {
      throw new LockBusyError(lockFile, holder);
    }
    this.unlinkLockFile(lockFile);
    this.log('warn', 'stale session lock reclaimed after local owner absence', {
      lockFile,
      holder_pid: holder.pid,
      // The age, at this reclaim moment, of the holder's last recorded
      // heartbeat (its last write to the lock file): telemetry that says how
      // long the lock was left behind, never the proof (amendment #19 / V1).
      heartbeat_age_ms: age,
    });
  }

  /** The start identity of the process now holding `pid`, or null when it
   * cannot be read: a failed read proves nothing. */
  private startIdentityOf(pid: number): string | null {
    try {
      return this.readStartIdentity(pid);
    } catch {
      return null;
    }
  }

  /** Whether a DIFFERENT process now holds the lock's live pid. Only a
   * recorded start and a readable one in the same form can show that; a lock
   * an earlier build wrote records none, so its live pid is its holder. */
  private holderReplaced(holder: SessionLockInfo): boolean {
    const recorded = holder.startIdentity;
    if (typeof recorded !== 'string' || recorded === '') return false;
    const current = this.startIdentityOf(holder.pid);
    return current !== null && identityForm(current) === identityForm(recorded) && current !== recorded;
  }

  /**
   * Reclaim a lock nothing can be read from, once it is old. A lock is created
   * and then written, not renamed into place, so a power cut or a kill in
   * between leaves it empty or half written, with no owner to prove absent.
   * Only age frees it. What is proven right before the unlink: the file has
   * the inode, device and modification time it had when its age was measured,
   * and holds exactly the bytes (`judged`) that failed to parse. Age is not
   * proof that no holder is left. A running holder rewrites its unreadable
   * lock at its next heartbeat, but one whose beats do not complete for the
   * whole gate, or one of an earlier build, which does not rewrite it, can
   * lose the lock here.
   */
  private reclaimUnreadableLock(lockFile: string, judged: Buffer, detail: string): void {
    const seen = statSync(lockFile);
    const age = Date.now() - seen.mtimeMs;
    if (!(age > UNREADABLE_LOCK_RECLAIM_AGE_MS)) throw new LockUnreadableError(lockFile, detail, CUT_LOCK_REMEDY);
    const current = statSync(lockFile);
    if (current.ino !== seen.ino || current.dev !== seen.dev || current.mtimeMs !== seen.mtimeMs ||
        !readFileSync(lockFile).equals(judged)) {
      throw new LockUnreadableError(lockFile, 'it changed while it was being judged', CUT_LOCK_REMEDY);
    }
    this.unlinkLockFile(lockFile);
    this.log('warn', 'unreadable session lock reclaimed after the age gate', {
      lockFile, bytes: judged.length, age_ms: Math.round(age), detail,
    });
  }

  releaseLock(sessionFile: string): void {
    if (!this.heldLocks.has(sessionFile) && !this.heartbeats.has(sessionFile)) return;
    withSessionLockCoordination(sessionFile, () => {
      const heartbeat = this.heartbeats.get(sessionFile);
      if (heartbeat !== undefined) {
        clearInterval(heartbeat);
        this.heartbeats.delete(sessionFile);
      }
      this.releaseLockWithinCoordination(sessionFile);
    });
  }

  private releaseLockWithinCoordination(sessionFile: string): void {
    if (!this.heldLocks.delete(sessionFile)) return;
    const lockFile = this.lockFileFor(sessionFile);
    // Only unlink OUR lock: if the lock was stolen while we were
    // unresponsive, the file now belongs to the stealer — deleting it
    // would admit a third writer while the second is active.
    let ours = false;
    try {
      const current = JSON.parse(readFileSync(lockFile, 'utf-8')) as SessionLockInfo;
      ours = current.host === hostname() && current.pid === process.pid && current.bootId === this.bootId;
    } catch {
      ours = false; // gone or unreadable — nothing safe to delete
    }
    if (ours) {
      try {
        this.unlinkLockFile(lockFile);
      } catch {
        // Already gone — nothing to do.
      }
    } else {
      this.log('warn', 'session lock not released: file is no longer ours', { lockFile });
    }
  }

  /**
   * Boot-time change detection (SPEC ruling 12): compare current session
   * file sizes against the persisted snapshot. Growth means the file was
   * written since the last snapshot — normally while the service was down
   * (emergency console), but a hard stop during a pass also covers writes
   * just before it — or by any other process; a SHRINK means the console
   * truncated or rewrote it. New files count as growth from zero.
   */
  detectGrowth(): GrowthReport {
    const { snapshot: previous, state: snapshotState } = this.readSnapshot();
    if (snapshotState === 'corrupt') {
      this.log('warn', 'session store-state.json is corrupt — growth baseline reset', {
        stateFile: this.stateFile,
      });
    }
    const findings: GrowthFinding[] = [];
    for (const file of this.listSessionFiles()) {
      let size: number;
      try {
        size = statSync(file).size;
      } catch {
        continue;
      }
      const prev = previous[file];
      if (prev === undefined && size > 0) {
        findings.push({
          file,
          kind: 'grew',
          grewByBytes: size,
          previousBytes: 0,
          currentBytes: size,
        });
      } else if (prev !== undefined && size > prev) {
        findings.push({
          file,
          kind: 'grew',
          grewByBytes: size - prev,
          previousBytes: prev,
          currentBytes: size,
        });
      } else if (prev !== undefined && size < prev) {
        findings.push({
          file,
          kind: 'shrunk',
          grewByBytes: size - prev,
          previousBytes: prev,
          currentBytes: size,
        });
      }
    }
    // Snapshot entries whose file VANISHED since the last snapshot are
    // findings too — a console delete must never pass silently.
    const present = new Set(this.listSessionFiles());
    for (const [file, prev] of Object.entries(previous)) {
      if (!present.has(file) && prev > 0) {
        findings.push({
          file,
          kind: 'deleted',
          grewByBytes: -prev,
          previousBytes: prev,
          currentBytes: 0,
        });
      }
    }
    return { findings, snapshotState, scannedAt: new Date().toISOString() };
  }

  /** Persist the current size snapshot (atomic write). */
  persistSnapshot(): void {
    const snapshot: Record<string, number> = {};
    for (const file of this.listSessionFiles()) {
      try {
        snapshot[file] = statSync(file).size;
      } catch {
        /* vanished mid-scan */
      }
    }
    this.writeSnapshot(snapshot);
  }

  /** The snapshot a backup pass persists, built from its single scan. */
  private persistSnapshotFromSources(sources: readonly SessionSourceScan[]): void {
    const snapshot: Record<string, number> = {};
    for (const source of sources) snapshot[source.file] = source.size;
    this.writeSnapshot(snapshot);
    // Deliberate: the scan is the pass's one traversal, so these sizes are
    // the pass's start-of-pass view, not a post-copy re-stat (Required 3 in
    // the approved intent forbids a second stat walk here). A hard stop
    // during the pass can therefore make the next boot's growth report
    // include bytes written (or a file removed) while the service was up —
    // the same class of window the pre-existing post-snapshot writes already
    // had. Do not "fix" this back into a second walk.
  }

  /** Bare size map at `sessions/store-state.json` (shape pinned by tests). */
  private writeSnapshot(snapshot: Record<string, number>): void {
    const staging = `${this.stateFile}.tmp-${process.pid}`;
    writeFileSync(staging, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf-8');
    renameSync(staging, this.stateFile);
  }

  /**
   * Issue #243 F-H4 — the DISTINCT durable shutdown checkpoint artifact. A
   * pre-first-await record of the still-owned pending autopilot producers
   * plus the last-seen session sizes, written while locks and the ledger
   * remain OPEN. It reuses the same atomic staging+rename mechanics as
   * {@link persistSnapshot} but writes a SEPARATE file, so the original final
   * snapshot's path/count/exactly-once semantics are untouched. The artifact
   * is recoverable on boot only as last-seen / pending debt — never as
   * successful delivery or proven cessation. It never releases a lock.
   *
   * It is also the shutdown's progress record (restart forensics): this write
   * begins it, {@link recordShutdownStage} moves its cursor before each
   * teardown stage, and {@link finishShutdownRecord} writes the terminal entry
   * the shutdown's own seam produces. A record left without one means the
   * process was ended from outside the seam, and the next boot reports it.
   */
  writeShutdownCheckpoint(input: { readonly pending: readonly unknown[] }): void {
    const at = new Date().toISOString();
    // The BEGIN fact is durable FIRST: a process killed during the scan below
    // must still leave the shutdown it began, or the next boot would read a
    // previous record's terminal entry as if nothing had started. The
    // generation is CLAIMED under the shared coordination lock (amendment
    // #19 / X1): `onDisk + 1`, never a clock.
    this.withShutdownRecordCoordination(() => {
      this.shutdownRecord = {
        version: SHUTDOWN_RECORD_VERSION,
        phase: 'shutdown-checkpoint',
        pid: process.pid,
        host: hostname(),
        bootId: this.bootId,
        printedAt: at,
        startedAt: at,
        generation: this.claimShutdownRecordGeneration(),
        stage: SHUTDOWN_BEGIN_STAGE,
        stages: [{ name: SHUTDOWN_BEGIN_STAGE, at }],
        terminal: null,
        reported: null,
        sessions: {},
        pendingWork: input.pending,
      };
      this.assertOwnsShutdownRecord(this.shutdownRecord);
      this.writeShutdownRecord(this.shutdownRecord);
    });
    // Then the H4 last-seen sizes (one synchronous scan) enrich the same
    // record; a scan failure is the caller's loud checkpoint failure and the
    // begin record stands.
    const snapshot: Record<string, number> = {};
    for (const file of this.listSessionFiles()) {
      try {
        snapshot[file] = statSync(file).size;
      } catch {
        /* vanished mid-scan */
      }
    }
    const claimed = this.shutdownRecord;
    if (claimed === null) throw new Error('shutdown record was not opened by its checkpoint');
    this.shutdownRecord = { ...claimed, sessions: snapshot };
    this.writeShutdownRecordFile();
  }

  /**
   * Move the durable shutdown record's progress cursor to a stage as it
   * BEGINS, so a process ended mid-shutdown leaves the last stage it reached.
   * The pre-first-await checkpoint is the first write; a record that write
   * could not land is created here instead, so stage progress still survives.
   * Never rescans the sessions dir (one synchronous write per stage).
   */
  recordShutdownStage(stage: string): void {
    const name = stage.trim();
    if (name === '') throw new Error('shutdown stage name must not be empty');
    const at = new Date().toISOString();
    const current = this.shutdownRecord ?? this.openFallbackShutdownRecord(at);
    this.shutdownRecord = { ...current, stage: name, stages: [...current.stages, { name, at }] };
    this.writeShutdownRecordFile();
  }

  /**
   * Write the terminal entry the shutdown's OWN seam produces (complete,
   * failed or forced exit) and name the stage it ended in. A process ended
   * from outside the seam never reaches this, which is exactly the silence
   * the next boot reports. A shutdown that never began (a signal during boot,
   * before this process's checkpoint) has no record to finish — that is not
   * an error: nothing began, and nothing is reported next boot.
   */
  finishShutdownRecord(outcome: ShutdownTerminalOutcome, reason?: string): void {
    try {
      this.writeShutdownTerminal(outcome, reason);
    } catch (error) {
      // One more try before the process leaves (a moment of lock contention, a
      // write that failed once): without a terminal entry a finished shutdown
      // reads as unfinished at the next start.
      this.log('warn', 'shutdown terminal entry could not be written — trying once more', {
        outcome,
        error: String(error),
      });
      pauseSync(SHUTDOWN_TERMINAL_RETRY_PAUSE_MS);
      this.writeShutdownTerminal(outcome, reason);
    }
  }

  /** One attempt at {@link finishShutdownRecord}. A terminal entry that does
   * not reach the disk is not kept, so a later attempt can still write it. */
  private writeShutdownTerminal(outcome: ShutdownTerminalOutcome, reason: string | undefined): void {
    let current = this.shutdownRecord;
    if (current === null) {
      // Owner amendment #20 / Y3: an uncaught exception or unhandled rejection
      // during ORDINARY operation happens before any shutdown checkpoint. Open
      // a minimal record for it, so the crash is durable and the next boot can
      // report it, instead of the claim holding only for a fatal exit during
      // shutdown. Other outcomes with no open record mean nothing began.
      if (outcome !== 'fatal') return;
      const at = new Date().toISOString();
      this.withShutdownRecordCoordination(() => {
        this.shutdownRecord = {
          version: SHUTDOWN_RECORD_VERSION,
          phase: 'shutdown-checkpoint',
          pid: process.pid,
          host: hostname(),
          bootId: this.bootId,
          printedAt: at,
          startedAt: at,
          generation: this.claimShutdownRecordGeneration(),
          stage: SHUTDOWN_FATAL_EXIT_STAGE,
          stages: [{ name: SHUTDOWN_FATAL_EXIT_STAGE, at }],
          terminal: null,
          reported: null,
          sessions: {},
          pendingWork: [],
        };
        this.assertOwnsShutdownRecord(this.shutdownRecord);
        this.writeShutdownRecord(this.shutdownRecord);
      });
      current = this.shutdownRecord;
    }
    if (current === null) return;
    // The FIRST terminal entry to reach the disk is how this process actually
    // left: a later "complete" after a forced exit (only reachable through a
    // test's recording exit, since production exits immediately) never
    // rewrites it.
    if (current.terminal !== null) return;
    const detail = reason === undefined ? '' : reason.trim().slice(0, SHUTDOWN_TERMINAL_REASON_MAX);
    const next: ShutdownRecord = {
      ...current,
      terminal: {
        outcome,
        stage: current.stage,
        at: new Date().toISOString(),
        ...(detail === '' ? {} : { reason: detail }),
      },
    };
    try {
      this.persistShutdownTerminal(next, outcome);
    } catch (error) {
      this.shutdownRecord = current;
      throw error;
    }
  }

  /** Put a terminal record on the disk: in the main record, or, when a newer
   * shutdown owns that, in the carried-forward index. */
  private persistShutdownTerminal(next: ShutdownRecord, outcome: ShutdownTerminalOutcome): void {
    this.shutdownRecord = next;
    try {
      this.writeShutdownRecordFile();
    } catch (error) {
      // Owner amendments #19 / V1.1 and #20 / Y1: a legitimate older writer's
      // terminal must still be recorded — its own main-record write is refused
      // because a newer shutdown owns the file, so the terminal lands in the
      // carried-forward index instead (which the next boot settles silently,
      // never as an unfinished shutdown).
      if (!(error instanceof ShutdownRecordOwnedError)) throw error;
      try {
        this.deferShutdownRecord(next);
        this.log('warn', 'terminal recorded in the carried-forward index — a newer shutdown owns the main record', {
          outcome,
          stage: next.stage,
          holder_pid: error.holder.pid,
          writer_pid: next.pid,
        });
        return;
      } catch (carryError) {
        this.log('warn', 'terminal could not be recorded in the carried-forward index', {
          outcome,
          error: String(carryError),
        });
      }
      throw error;
    }
  }

  /**
   * Read the durable shutdown record a previous process left, for the boot's
   * restart report. `missing` is a first-ever boot (or one killed before its
   * checkpoint); `legacy` is a record an earlier release wrote (no progress
   * cursor, so it proves nothing about how that shutdown ended); `corrupt` is
   * unparseable at this shape. The boot treats all three as "no predecessor
   * evidence" (it logs them at debug) and never blocks on them; none is ever
   * reported as an unfinished shutdown.
   */
  readShutdownRecord(): ShutdownRecordRead {
    let text: string;
    try {
      text = readFileSync(this.shutdownRecordFile, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
      return { state: 'corrupt', detail: `${this.shutdownRecordFile}: ${String(error)}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { state: 'corrupt', detail: `${this.shutdownRecordFile}: ${String(error)}` };
    }
    return this.validateShutdownRecord(parsed, this.shutdownRecordFile);
  }

  /** Validate one parsed shutdown record (the main file and the carried-forward
   * copy share exactly one schema). */
  private validateShutdownRecord(parsed: unknown, file: string): ShutdownRecordRead {
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { state: 'corrupt', detail: `${file}: record is not an object` };
    }
    const record = parsed as Record<string, unknown>;
    if (record['version'] !== SHUTDOWN_RECORD_VERSION) {
      return { state: 'legacy', detail: `${file}: record version ${String(record['version'])} is not ${String(SHUTDOWN_RECORD_VERSION)}` };
    }
    const stages = record['stages'];
    const pid = record['pid'];
    const terminal = record['terminal'];
    const reported = record['reported'];
    const validEntry = (entry: unknown): boolean =>
      typeof entry === 'object' && entry !== null &&
      typeof (entry as { name?: unknown }).name === 'string' &&
      typeof (entry as { at?: unknown }).at === 'string';
    const validTerminal = (entry: unknown): boolean => {
      if (entry === null) return true;
      if (typeof entry !== 'object') return false;
      const outcome = (entry as { outcome?: unknown }).outcome;
      const reason = (entry as { reason?: unknown }).reason;
      return (outcome === 'complete' || outcome === 'failed' || outcome === 'forced' || outcome === 'fatal') &&
        typeof (entry as { stage?: unknown }).stage === 'string' &&
        typeof (entry as { at?: unknown }).at === 'string' &&
        (reason === undefined || typeof reason === 'string');
    };
    const validReported = (entry: unknown): boolean =>
      entry === null ||
      (typeof entry === 'object' && entry !== null &&
        typeof (entry as { at?: unknown }).at === 'string' &&
        Number.isSafeInteger((entry as { by_pid?: unknown }).by_pid));
    if (
      !Array.isArray(stages) || !stages.every(validEntry) ||
      !Number.isSafeInteger(pid) || (pid as number) <= 0 || (pid as number) > 2_147_483_647 ||
      typeof record['host'] !== 'string' || record['host'] === '' ||
      typeof record['bootId'] !== 'string' || record['bootId'] === '' ||
      typeof record['startedAt'] !== 'string' ||
      !Number.isSafeInteger(record['generation']) || (record['generation'] as number) <= 0 ||
      typeof record['stage'] !== 'string' || record['stage'] === '' ||
      !validTerminal(terminal) || !validReported(reported) ||
      typeof record['sessions'] !== 'object' || record['sessions'] === null ||
      !Array.isArray(record['pendingWork'])
    ) {
      return { state: 'corrupt', detail: `${file}: record is missing its identity or stage progress` };
    }
    return { state: 'ok', record: parsed as ShutdownRecord };
  }

  /**
   * Record that a boot reported this unfinished record, so one predecessor is
   * never reported by every later boot. Reads the file (a freshly booted
   * store holds no in-memory record) and rewrites it atomically. Throws on a
   * record it cannot read: a report that cannot be marked would repeat, and
   * the caller says so.
   */
  markShutdownRecordReported(
    byPid: number,
    expected: Pick<ShutdownRecord, 'pid' | 'startedAt' | 'generation' | 'stage' | 'stages' | 'terminal'>,
  ): void {
    this.withShutdownRecordCoordination(() => {
      this.markShutdownRecordReportedWithinCoordination(byPid, expected);
    });
  }

  private markShutdownRecordReportedWithinCoordination(
    byPid: number,
    expected: Pick<ShutdownRecord, 'pid' | 'startedAt' | 'generation' | 'stage' | 'stages' | 'terminal'>,
  ): void {
    const read = this.readShutdownRecord();
    if (read.state !== 'ok') {
      throw new Error(`shutdown record ${this.shutdownRecordFile} cannot be marked reported (${read.state})`);
    }
    const current = read.record;
    // Mark only the EXACT record that was reported. A predecessor still
    // shutting down writes new records; a marker planted over one of its later
    // writes would suppress the report a genuinely unfinished shutdown owes.
    if (
      current.pid !== expected.pid ||
      current.startedAt !== expected.startedAt ||
      current.generation !== expected.generation ||
      current.stage !== expected.stage ||
      current.stages.length !== expected.stages.length ||
      current.stages.some((entry, index) => entry.name !== expected.stages[index]?.name) ||
      JSON.stringify(current.terminal) !== JSON.stringify(expected.terminal) ||
      current.reported !== null
    ) {
      throw new Error(
        `shutdown record ${this.shutdownRecordFile} changed while it was being reported; ` +
          'leaving the marker to the process that owns it',
      );
    }
    // Deliberately NOT this.shutdownRecord: the marker is a boot's forensics
    // write, not this process's own shutdown record. Writing it into the
    // in-memory record would let a signal during boot "finish" a
    // predecessor's record.
    this.writeShutdownRecord({
      ...current,
      reported: { at: new Date().toISOString(), by_pid: byPid },
    });
  }

  /**
   * Carry a DECLINED predecessor record forward (owner amendments #7 / S1,
   * #10 / C1-C3, #11 / V1). The boot report declines to report a record whose
   * pid is alive on this host because that shutdown may still be finishing;
   * this process's own shutdown checkpoint would then replace the main record.
   *
   * The artifact is INDEXED BY PREDECESSOR IDENTITY (`pid` + `startedAt` +
   * `bootId`, written once at that predecessor's begin record and never
   * changed by its later stage/terminal writes), so:
   *  - a refresh of the same predecessor replaces its entry in place (the
   *    current state, never a stale snapshot alongside it);
   *  - a second, DIFFERENT predecessor gets its own entry — it never destroys
   *    the first one's forensics claim;
   *  - the index is bounded: the oldest entry is evicted, with the store log
   *    naming what was dropped, only when the cap is reached.
   */
  deferShutdownRecord(record: ShutdownRecord): void {
    this.withDeferredRecordCoordination(() => {
      this.deferShutdownRecordWithinCoordination(record);
    });
  }

  private deferShutdownRecordWithinCoordination(record: ShutdownRecord): void {
    const existing = this.readDeferredShutdownRecords();
    const entries = existing.state === 'ok' ? [...existing.entries] : [];
    if (existing.state === 'corrupt' || existing.state === 'legacy') {
      this.log('warn', 'carried-forward shutdown record was unreadable and is replaced', {
        file: this.deferredRecordFile,
        detail: existing.detail,
      });
    }
    const index = entries.findIndex((entry) => sameShutdownPredecessor(entry.record, record));
    const previous = index >= 0 ? entries[index] : undefined;
    const entry = {
      deferred_at: new Date().toISOString(),
      deferred_by: { pid: process.pid, boot_id: this.bootId },
      record,
      // A reported entry stays reported through a refresh: the marker is the
      // reason a failed cleanup cannot re-emit its event (amendment #13).
      ...(previous?.reported_at === undefined ? {} : { reported_at: previous.reported_at }),
      ...(previous?.reported_by_pid === undefined ? {} : { reported_by_pid: previous.reported_by_pid }),
    };
    if (index >= 0) entries[index] = entry;
    else entries.push(entry);
    while (entries.length > DEFERRED_SHUTDOWN_RECORD_MAX) {
      const [dropped] = entries.splice(0, 1);
      this.log('warn', 'carried-forward shutdown record evicted at the artifact cap', {
        file: this.deferredRecordFile,
        cap: DEFERRED_SHUTDOWN_RECORD_MAX,
        dropped_pid: dropped?.record.pid ?? null,
        dropped_started_at: dropped?.record.startedAt ?? null,
        dropped_stage: dropped?.record.stage ?? null,
      });
    }
    const staging = `${this.deferredRecordFile}.tmp-${process.pid}`;
    writeFileSync(
      staging,
      `${JSON.stringify({ version: SHUTDOWN_RECORD_VERSION, entries }, null, 2)}\n`,
      'utf-8',
    );
    renameSync(staging, this.deferredRecordFile);
  }

  /** Read every carried-forward (declined) record, each validated like the
   * main one. `ok` carries the entries in deferral order; an unreadable file
   * is `corrupt` (or `legacy` for an earlier release's shape). */
  readDeferredShutdownRecords():
    | { readonly state: 'ok'; readonly entries: readonly DeferredShutdownRecordEntry[] }
    | { readonly state: 'missing' }
    | { readonly state: 'legacy'; readonly detail: string }
    | { readonly state: 'corrupt'; readonly detail: string } {
    let text: string;
    try {
      text = readFileSync(this.deferredRecordFile, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'missing' };
      return { state: 'corrupt', detail: `${this.deferredRecordFile}: ${String(error)}` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      return { state: 'corrupt', detail: `${this.deferredRecordFile}: ${String(error)}` };
    }
    const wrapper = parsed as { version?: unknown; entries?: unknown } | null;
    if (typeof parsed !== 'object' || wrapper === null || Array.isArray(parsed) || wrapper.version !== SHUTDOWN_RECORD_VERSION) {
      return { state: 'legacy', detail: `${this.deferredRecordFile}: not a current carried-forward record index` };
    }
    if (!Array.isArray(wrapper.entries)) {
      return { state: 'corrupt', detail: `${this.deferredRecordFile}: entries is not an array` };
    }
    const entries: DeferredShutdownRecordEntry[] = [];
    for (const raw of wrapper.entries) {
      const entry = raw as { record?: unknown; deferred_at?: unknown; deferred_by?: unknown; reported_at?: unknown; reported_by_pid?: unknown } | null;
      const by = (entry?.deferred_by ?? null) as { pid?: unknown; boot_id?: unknown } | null;
      if (
        typeof entry !== 'object' || entry === null ||
        typeof entry.deferred_at !== 'string' ||
        (entry.reported_at !== undefined && typeof entry.reported_at !== 'string') ||
        (entry.reported_by_pid !== undefined && !Number.isSafeInteger(entry.reported_by_pid)) ||
        by === null || typeof by !== 'object' ||
        !Number.isSafeInteger(by.pid) || typeof by.boot_id !== 'string'
      ) {
        return { state: 'corrupt', detail: `${this.deferredRecordFile}: malformed entry` };
      }
      const validated = this.validateShutdownRecord(entry.record, `${this.deferredRecordFile} (record)`);
      if (validated.state !== 'ok') {
        return { state: 'corrupt', detail: `${this.deferredRecordFile}: entry ${validated.state === 'corrupt' ? validated.detail : 'is not a current record'}` };
      }
      entries.push({
        deferred_at: entry.deferred_at,
        deferred_by: { pid: by.pid as number, boot_id: by.boot_id },
        record: validated.record,
        ...(entry.reported_at === undefined ? {} : { reported_at: entry.reported_at }),
        ...(entry.reported_by_pid === undefined ? {} : { reported_by_pid: entry.reported_by_pid as number }),
      });
    }
    return { state: 'ok', entries };
  }

  /**
   * Mark ONE carried-forward entry reported (amendment #13 / Z2): the durable
   * idempotence anchor for a snapshot-only report, so a failed cleanup after a
   * successful event cannot re-emit it. Throws when no entry for that
   * predecessor exists or the index cannot be rewritten.
   */
  markDeferredShutdownRecordReported(record: ShutdownRecord, byPid: number): void {
    this.withDeferredRecordCoordination(() => {
      this.markDeferredShutdownRecordReportedWithinCoordination(record, byPid);
    });
  }

  private markDeferredShutdownRecordReportedWithinCoordination(record: ShutdownRecord, byPid: number): void {
    const existing = this.readDeferredShutdownRecords();
    if (existing.state !== 'ok') {
      throw new Error(`carried-forward shutdown record ${this.deferredRecordFile} is not readable (${existing.state})`);
    }
    const index = existing.entries.findIndex((entry) => sameShutdownPredecessor(entry.record, record));
    if (index < 0) {
      throw new Error(`carried-forward shutdown record ${this.deferredRecordFile} no longer holds that predecessor`);
    }
    const entries = [...existing.entries];
    entries[index] = {
      ...entries[index]!,
      reported_at: new Date().toISOString(),
      reported_by_pid: byPid,
    };
    const staging = `${this.deferredRecordFile}.tmp-${process.pid}`;
    writeFileSync(
      staging,
      `${JSON.stringify({ version: SHUTDOWN_RECORD_VERSION, entries }, null, 2)}\n`,
      'utf-8',
    );
    renameSync(staging, this.deferredRecordFile);
  }

  /** Remove ONE carried-forward entry (it was reported, or it is settled). */
  clearDeferredShutdownRecord(record: ShutdownRecord): void {
    this.withDeferredRecordCoordination(() => {
      this.clearDeferredShutdownRecordWithinCoordination(record);
    });
  }

  private clearDeferredShutdownRecordWithinCoordination(record: ShutdownRecord): void {
    const existing = this.readDeferredShutdownRecords();
    if (existing.state !== 'ok') return;
    const remaining = existing.entries.filter((entry) => !sameShutdownPredecessor(entry.record, record));
    if (remaining.length === existing.entries.length) return;
    if (remaining.length === 0) {
      try {
        unlinkSync(this.deferredRecordFile);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      return;
    }
    const staging = `${this.deferredRecordFile}.tmp-${process.pid}`;
    writeFileSync(
      staging,
      `${JSON.stringify({ version: SHUTDOWN_RECORD_VERSION, entries: remaining }, null, 2)}\n`,
      'utf-8',
    );
    renameSync(staging, this.deferredRecordFile);
  }

  /** Atomic staging+rename write of a shutdown record. */
  private writeShutdownRecord(record: ShutdownRecord): void {
    const staging = `${this.shutdownRecordFile}.tmp-${process.pid}`;
    writeFileSync(staging, `${JSON.stringify(record, null, 2)}\n`, 'utf-8');
    renameSync(staging, this.shutdownRecordFile);
  }

  /** Run a main-record observation/transition under the shared cross-process
   * coordination lock (the same primitive the session locks use). */
  private withShutdownRecordCoordination<T>(operation: () => T): T {
    return withSessionLockCoordination(this.shutdownRecordFile, operation);
  }

  /** Run a carried-forward-index observation/transition under its own
   * cross-process coordination lock (owner amendment #20 / Y2): the index is a
   * shared read-modify-write file, so a plain read+rename can lose an entry. */
  private withDeferredRecordCoordination<T>(operation: () => T): T {
    return withSessionLockCoordination(this.deferredRecordFile, operation);
  }

  /** The next monotonic generation for this data dir: `onDisk + 1` (or 1 for a
   * missing/legacy/corrupt record). Called INSIDE the coordination lock, so two
   * writers can never claim the same generation. */
  private claimShutdownRecordGeneration(): number {
    const onDisk = this.readShutdownRecord();
    return onDisk.state === 'ok' ? onDisk.record.generation + 1 : 1;
  }

  /** The minimal record a writer opens when its checkpoint never landed (the
   * stage fallback, or a fatal exit during ordinary operation). Claimed under
   * the coordination lock. */
  private openFallbackShutdownRecord(at: string): ShutdownRecord {
    return this.withShutdownRecordCoordination(() => {
      const record: ShutdownRecord = {
        version: SHUTDOWN_RECORD_VERSION,
        phase: 'shutdown-checkpoint',
        pid: process.pid,
        host: hostname(),
        bootId: this.bootId,
        printedAt: at,
        startedAt: at,
        generation: this.claimShutdownRecordGeneration(),
        stage: SHUTDOWN_BEGIN_STAGE,
        stages: [{ name: SHUTDOWN_BEGIN_STAGE, at }],
        terminal: null,
        reported: null,
        sessions: {},
        pendingWork: [],
      };
      this.assertOwnsShutdownRecord(record);
      this.writeShutdownRecord(record);
      return record;
    });
  }

  /**
   * The main record's single-writer rule (owner amendments #15 / E1 and #19 /
   * X1). Generations are the ordering: a new shutdown CLAIMS `onDisk + 1`
   * under the coordination lock, so two writers that begin in the same
   * millisecond (or across a backwards clock step) still get distinct,
   * ordered generations. The writer whose generation is the record's may
   * refresh it; a writer with a higher generation takes the record over (the
   * takeover is logged); a writer with an EQUAL or lower generation stands
   * down with a named error and a recorded refusal. Equal generations are
   * therefore refused deterministically, never resolved by whoever compares
   * true first.
   */
  private assertOwnsShutdownRecord(record: ShutdownRecord): void {
    const onDisk = this.readShutdownRecord();
    if (onDisk.state === 'missing') return;
    if (onDisk.state !== 'ok') {
      // No readable owner evidence (an earlier release's record or a corrupt
      // one): take it over and say so.
      this.log('warn', 'shutdown record has no readable owner — replacing it', {
        file: this.shutdownRecordFile,
        state: onDisk.state,
      });
      return;
    }
    const holder = onDisk.record;
    if (sameShutdownPredecessor(holder, record)) return; // this writer's own record
    if (holder.generation < record.generation) {
      this.carryReplacedShutdownRecord(holder);
      // An ordinary restart replaces the record its predecessor finished. Only
      // one with no terminal entry (a writer still going, or one that never
      // finished) is worth a line.
      if (holder.terminal === null) {
        this.log('warn', 'shutdown record ownership taken over from an older shutdown', {
          file: this.shutdownRecordFile,
          previous_pid: holder.pid,
          previous_generation: holder.generation,
          owner_pid: record.pid,
          owner_generation: record.generation,
        });
      }
      return;
    }
    this.log('warn', 'shutdown record write refused — a newer shutdown owns it', {
      file: this.shutdownRecordFile,
      holder_pid: holder.pid,
      holder_generation: holder.generation,
      holder_stage: holder.stage,
      writer_pid: record.pid,
      writer_generation: record.generation,
    });
    throw new ShutdownRecordOwnedError(this.shutdownRecordFile, holder, record);
  }

  /**
   * A newer writer is about to replace `replaced`, the main record. Whatever
   * that record still tells a later boot goes to the carried-forward index
   * first, whoever the writer is (a shutdown, or a fatal exit during ordinary
   * operation, which runs no shutdown report first):
   *  - an unreported record that still owes a report is carried, so it is not
   *    lost with the file (amendments #6 / E1, #7 / S1);
   *  - one the index already holds is brought up to date, so a predecessor that
   *    finished after it was carried is never reported as unfinished from the
   *    stale copy (amendments #10 / C1-C2, #20 / Y1);
   *  - one already reported leaves the index.
   * A failure is logged and never stops the write: the writer is on its way
   * down.
   */
  private carryReplacedShutdownRecord(replaced: ShutdownRecord): void {
    try {
      const index = this.readDeferredShutdownRecords();
      const held = index.state === 'ok' && index.entries.some((entry) => sameShutdownPredecessor(entry.record, replaced));
      if (replaced.reported !== null) {
        if (held) this.clearDeferredShutdownRecord(replaced);
        return;
      }
      if (held || shutdownRecordNeedsReport(replaced)) this.deferShutdownRecord(replaced);
    } catch (error) {
      this.log('warn', 'the replaced shutdown record could not be carried forward', {
        file: this.deferredRecordFile,
        replaced_pid: replaced.pid,
        replaced_stage: replaced.stage,
        error: String(error),
      });
    }
  }

  /** Write THIS process's open shutdown record (never a record it only read),
   * with the ownership check and the write under the coordination lock. */
  private writeShutdownRecordFile(): void {
    const record = this.shutdownRecord;
    if (record === null) throw new Error('no shutdown record is open to write');
    this.withShutdownRecordCoordination(() => {
      this.assertOwnsShutdownRecord(record);
      this.writeShutdownRecord(record);
    });
  }

  /**
   * ONE directory walk plus ONE stat per source: the data the whole pass
   * reuses (copy decision, prune live-source test, size snapshot). A pass
   * that called this twice would pay a second full-tree stat walk.
   */
  scanSessionSources(): readonly SessionSourceScan[] {
    const sources: SessionSourceScan[] = [];
    for (const file of this.listSessionFiles()) {
      let stat: { readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number };
      try {
        stat = this.statSource(file);
      } catch (error) {
        // A vanished source is ordinary; any other failure is not — never
        // drop a live source from the pass without a trace.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.log('warn', 'session source could not be inspected — left out of this pass', {
            file,
            error: String(error),
          });
        }
        continue;
      }
      sources.push({
        file,
        key: relative(this.sessionsDir, file).replace(/\\/g, '/'),
        backupKey: this.backupKeyFor(file),
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        ctimeMs: stat.ctimeMs,
      });
    }
    return sources;
  }

  /** Stat seam: exactly one call per source per pass (the cost test counts it). */
  private statSource(file: string): { readonly size: number; readonly mtimeMs: number; readonly ctimeMs: number } {
    const stat = statSync(file);
    return { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs };
  }

  /** Flattened source key the backup file name is built from. */
  private backupKeyFor(file: string): string {
    return relative(this.sessionsDir, file).replace(/[/\\]/g, '__');
  }

  /** The only generation name shape this source's entry may record. */
  private backupNameFor(key: string): RegExp {
    const flattened = key.replace(/[/\\]/g, '__').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`^${flattened}\\.\\d{4}-\\d{2}-\\d{2}T\\d{2}\\.bak$`, 'u');
  }

  /**
   * Remove staging files a hard stop left behind (a mid-copy crash leaves a
   * partial `<generation>.bak.tmp-<pid>`, and a crashed baseline write leaves
   * `backup-baseline.json.tmp-<pid>`) so the backup dir cannot grow without
   * bound and recovery listings stay clean. Best effort: a cleanup failure
   * warns and the pass continues.
   */
  private sweepStagingArtifacts(
    backupNames: ReadonlySet<string>,
    recorded: ReadonlyMap<string, BackupBaselineEntry>,
  ): void {
    const targets: string[] = [];
    for (const name of backupNames) {
      const match = /^(.*)\.tmp-\d+$/u.exec(name);
      if (match === null) continue;
      // A predecessor that is still draining owns its in-flight staging file:
      // never sweep state out from under a live writer (amendment #7 / S3).
      if (this.stagingWriterAlive(name)) continue;
      const generation = match[1]!;
      const stagingPath = join(this.backupDir, name);
      const destination = join(this.backupDir, generation);
      const entry = recorded.get(generation);
      if (entry !== undefined) {
        // A staged copy left by an interrupted or failed rename is COMPLETE:
        // when the baseline records that generation, promote the staged file
        // into place if it holds more than the destination does (an unusable
        // destination holds nothing; a usable one still holds the OLDER bytes
        // of a same-slot refresh). Session files are append-only, so the
        // larger copy of the same source is the newer one. Anything else is a
        // stale or partial staging and is deleted below.
        const destinationSize = this.statGeneration(generation);
        try {
          const staged = statSync(stagingPath);
          if (staged.size >= entry.size && staged.size > (destinationSize ?? -1)) {
            renameSync(stagingPath, destination);
            continue;
          }
        } catch {
          /* fall through */
        }
        if (destinationSize === null || destinationSize < entry.size) {
          // The copy is recorded but cannot be promoted: keep it (and say so)
          // rather than deleting a possible only copy of the newest bytes.
          this.log('warn', 'session staging copy could not be promoted', { staging: name });
          continue;
        }
      }
      targets.push(stagingPath);
    }
    const stagingNames = [
      basename(this.baselineFile),
      basename(this.baselinePendingFile),
      basename(this.stateFile),
      basename(this.shutdownRecordFile),
      basename(this.deferredRecordFile),
    ].map(
      (name) => new RegExp(`^${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.tmp-\\d+$`, 'u'),
    );
    for (const name of this.listSessionDirEntries()) {
      // Only this process's own staging shape: a hand-made copy such as
      // `store-state.json.tmp-before-upgrade` (or a tracked `.jsonl` that
      // merely starts with a staging prefix) is never deleted. A live writer's
      // staging file is kept: it belongs to a still-draining predecessor.
      if (this.stagingWriterAlive(name)) continue;
      if (stagingNames.some((pattern) => pattern.test(name))) targets.push(join(this.sessionsDir, name));
    }
    for (const path of targets) {
      try {
        unlinkSync(path);
      } catch (error) {
        this.log('warn', 'session staging cleanup failed', { path, error: String(error) });
      }
    }
  }

  /** Whether a staging name's embedded writer pid is alive on this host (a
   * predecessor still draining owns its in-flight staging file). */
  private stagingWriterAlive(name: string): boolean {
    const match = /\.tmp-(\d+)$/u.exec(name);
    if (match === null) return false;
    const pid = Number(match[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'EPERM';
    }
  }

  /** Flat listing of the sessions dir (the staging sweep's seam, never a walk). */
  private listSessionDirEntries(): readonly string[] {
    try {
      return readdirSync(this.sessionsDir);
    } catch (error) {
      this.log('warn', 'session staging sweep could not list the sessions dir', { error: String(error) });
      return [];
    }
  }

  /**
   * One flat listing of the staged copies an interrupted rename can leave
   * (`<generation>.tmp-<pid>`): generation name -> largest staged size. Never
   * a per-entry rescan (the boot pass is synchronous and unguarded).
   */
  private stagedCompleteCopies(): ReadonlyMap<string, number> {
    const out = new Map<string, number>();
    let names: readonly string[];
    try {
      names = readdirSync(this.backupDir);
    } catch {
      return out;
    }
    for (const name of names) {
      const match = /^(.*)\.tmp-\d+$/u.exec(name);
      if (match === null) continue;
      try {
        const stat = statSync(join(this.backupDir, name));
        if (!stat.isFile()) continue;
        const generation = match[1]!;
        out.set(generation, Math.max(out.get(generation) ?? 0, stat.size));
      } catch {
        /* vanishing staging */
      }
    }
    return out;
  }

  /** Size of a readable recorded generation, or null when it is unusable. */
  private statGeneration(name: string): number | null {
    const path = join(this.backupDir, name);
    try {
      const stat = statSync(path);
      if (!stat.isFile()) return null;
      // A generation the service cannot read is not a snapshot it can
      // restore: force the repair path (and its warn) instead of skipping.
      accessSync(path, fsConstants.R_OK);
      return stat.size;
    } catch {
      return null;
    }
  }

  /** One flat listing of the backup dir's regular files — never a tree walk. */
  private listBackupGenerations(): ReadonlySet<string> {
    try {
      return new Set(
        readdirSync(this.backupDir, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => entry.name),
      );
    } catch (error) {
      // The directory can vanish between mkdirSync and here (an out-of-band
      // reclaim racing the scan). Treat it as empty so the pass takes the
      // recorded-generation repair path: the boot pass is NOT guarded, and a
      // throw here would refuse service startup.
      this.log('warn', 'session backup directory could not be listed — treating recorded generations as missing', {
        backupDir: this.backupDir,
        error: String(error),
      });
      return new Set();
    }
  }

  /**
   * One backup pass: copy the tracked session files whose content changed
   * since that source's last recorded backup into the backup dir with an
   * ISO-hour suffix (the slot IS the hour — a second pass in the same hour
   * refreshes the slot), prune, and persist both the size snapshot and the
   * change baseline. Unchanged sources are not copied at all, however
   * recently they were written — the one exception is a source whose
   * recorded generation has gone missing: that snapshot is re-created, not
   * copied on a time window.
   */
  runBackup(now: Date = new Date()): BackupPassResult {
    mkdirSync(this.backupDir, { recursive: true });
    const stamp = now.toISOString().replace(/[:.]/g, '-').slice(0, 13); // ISO hour
    const { baseline, state: baselineState } = this.readBackupBaseline();
    if (baselineState === 'corrupt') {
      this.log('warn', 'session backup baseline is corrupt — copying every source once and rewriting it', {
        baselineFile: this.baselineFile,
      });
    }
    const sources = this.scanSessionSources();
    const liveFiles = new Map(sources.map((source) => [source.backupKey, source.file]));
    // One flat listing taken BEFORE the copies, for the staging sweep (the
    // skip decision stats the recorded generation itself). The prune takes its
    // own fresh listing afterwards, so the count rule still sees the copies
    // this pass adds.
    const presentBefore = this.listBackupGenerations();
    this.sweepStagingArtifacts(
      presentBefore,
      new Map(Object.values(baseline).map((entry) => [entry.backup, entry])),
    );
    const scanned = new Set(sources.map((source) => source.key));
    const next: Record<string, BackupBaselineEntry> = {};
    // A source that is gone (or could not be inspected) keeps its recorded
    // entry: it names that source's last copy, which the prune must keep even
    // when a backwards clock makes an older generation sort later.
    for (const [key, entry] of Object.entries(baseline)) {
      if (!scanned.has(key)) next[key] = entry;
    }
    // Decide first, copy second: the baseline that records this pass's
    // intended copies is written BEFORE the copies, so a copy's identity is
    // durable before any prune can act on it. A crash, or an unpublishable
    // final baseline, then leaves a recorded generation that exists or that
    // the next pass repairs — never an unrecorded copy that a later prune can
    // delete.
    const copies: {
      readonly source: SessionSourceScan;
      readonly dest: string;
      readonly entry: BackupBaselineEntry;
    }[] = [];
    let skipped = 0;
    for (const source of sources) {
      const previous = baseline[source.key];
      if (
        previous !== undefined &&
        previous.size === source.size &&
        previous.mtimeMs === source.mtimeMs &&
        previous.ctimeMs === source.ctimeMs
      ) {
        // The recorded generation must still be a usable copy: present, a
        // regular file, and at least as large as the source was when the copy
        // was taken (a prefix/truncated file is not a snapshot). An
        // out-of-band reclaim or a damaged generation is re-created rather
        // than letting a live source run with no usable snapshot at all.
        const recordedSize = this.statGeneration(previous.backup);
        if (recordedSize !== null && recordedSize >= previous.size) {
          next[source.key] = previous; // unchanged since its last recorded backup
          skipped += 1;
          continue;
        }
        this.log('warn', 'recorded session backup is missing or unusable — re-copying its unchanged source', {
          file: source.file,
          backup: join(this.backupDir, previous.backup),
        });
      }
      const name = `${source.backupKey}.${stamp}${BACKUP_SUFFIX}`;
      const entry: BackupBaselineEntry = {
        size: source.size,
        mtimeMs: source.mtimeMs,
        ctimeMs: source.ctimeMs,
        backup: name,
      };
      // The pre-copy record must never pair the new fingerprint with a
      // generation this pass did not write: a same-slot refresh, or any
      // destination name that already exists (a same-hour pass after an
      // upgrade/corrupt baseline, or a backwards clock step), keeps the
      // PREVIOUS entry — or no entry at all. A failed or interrupted copy
      // then retries next pass instead of trusting stale bytes whose size
      // happens to satisfy the new fingerprint. A genuinely new slot is
      // recorded up front (a missing generation is repaired), so no completed
      // copy can ever be unrecorded.
      let destinationTaken: boolean;
      try {
        statSync(join(this.backupDir, name));
        destinationTaken = true; // a file or a directory already occupies it
      } catch (error) {
        // Absence is only proven by ENOENT: any other error refuses to adopt.
        destinationTaken = (error as NodeJS.ErrnoException).code !== 'ENOENT';
      }
      if (destinationTaken) {
        if (previous !== undefined) next[source.key] = previous;
        else delete next[source.key];
      } else {
        next[source.key] = entry;
      }
      copies.push({ source, dest: join(this.backupDir, name), entry });
    }
    // The size snapshot belongs to every pass, including a pass that cannot
    // record its copies and defers them.
    this.persistSnapshotFromSources(sources);
    try {
      this.writeBaseline(next, this.baselinePendingFile);
    } catch (error) {
      // A pass that cannot record what it is about to write must not write
      // it: no copies and no prune. The previous baseline (and its
      // generations) stay exactly as they were, and the next pass retries.
      this.log('warn', "session backup baseline could not be written — this pass's copies are deferred", {
        baselineFile: this.baselineFile,
        error: String(error),
      });
      return { created: [], pruned: [], skipped };
    }
    const created: string[] = [];
    for (const copy of copies) {
      // Copy to a staging name and rename into the slot: a failed copy (disk
      // full, source gone mid-copy) must never truncate the generation this
      // same slot may already hold and the baseline may already record.
      const staging = `${copy.dest}.tmp-${process.pid}`;
      try {
        copyFileSync(copy.source.file, staging);
      } catch (error) {
        try {
          unlinkSync(staging);
        } catch {
          /* nothing was written, or the cleanup raced the failure */
        }
        // The recorded generation is now missing; the next pass repairs it
        // from the recorded fingerprint. The previous generation is protected
        // this pass, so a failed copy never costs the source its last good
        // snapshot.
        const previous = baseline[copy.source.key];
        if (previous !== undefined) {
          // Publish the last generation that actually exists, not the
          // intended-but-absent one: the old fingerprint makes the next pass
          // retry.
          next[copy.source.key] = previous;
        } else {
          // A cold-start copy that did not land has no snapshot to point at:
          // drop the pre-copy intent so the baseline never names a generation
          // that does not exist. The next pass copies the source again.
          delete next[copy.source.key];
        }
        this.log('warn', 'session backup copy failed', { file: copy.source.file, error: String(error) });
        continue;
      }
      try {
        renameSync(staging, copy.dest);
        created.push(copy.dest);
        next[copy.source.key] = copy.entry;
      } catch (error) {
        // The staged copy is COMPLETE: keep it for the staging sweep to
        // promote (the record already names this generation when the slot was
        // new) instead of deleting the only copy of the newest bytes.
        this.log('warn', 'session backup rename failed — the staged copy is kept for recovery', {
          staging,
          dest: copy.dest,
          error: String(error),
        });
      }
    }
    let recordIsCurrent = true;
    try {
      this.writeBaseline(next, this.baselinePendingFile);
    } catch (error) {
      // The pre-copy record stays in the pending file, unpublished: it may
      // name a generation a failed copy never wrote, and publishing it would
      // replace the final baseline's entry for the last generation that
      // exists (the next pass reads the pending record first and falls back
      // to the final entry for an intent-only one). The prune is skipped too:
      // pruning against the un-recorded post-copy state could delete a
      // generation the record still names.
      recordIsCurrent = false;
      this.log('warn', 'session backup baseline could not be rewritten after the copies — the pre-copy record is kept unpublished and nothing is pruned', {
        baselineFile: this.baselineFile,
        error: String(error),
      });
    }
    // Every generation the baseline records — this pass's landed copies, an
    // unchanged source's recorded copy, and the previous generation of a
    // source whose copy failed — is protected from this pass's prune, so the
    // baseline never names a file the pass deleted and a failed copy never
    // costs the source its last good snapshot.
    const recordedGenerations = new Set(Object.values(next).map((entry) => entry.backup));
    // A fresh flat listing for the prune, taken AFTER the copies so the count
    // rule sees the generations this pass added.
    const pruned = recordIsCurrent
      ? this.pruneBackups(liveFiles, recordedGenerations, this.listBackupGenerations(), now)
      : [];
    if (recordIsCurrent) {
      try {
        this.publishBaseline();
      } catch (error) {
        // The unguarded boot pass must not refuse startup over an
        // un-replaceable final path: the pending record stays and is preferred
        // by the next pass, so no recorded identity is lost.
        this.log('warn', 'session backup baseline could not be published — the pending record is kept', {
          baselineFile: this.baselineFile,
          pendingFile: this.baselinePendingFile,
          error: String(error),
        });
      }
    }
    if (created.length > 0 || pruned.length > 0 || skipped > 0) {
      this.log('info', 'session backup pass', {
        created: created.length,
        pruned: pruned.length,
        unchanged: skipped,
      });
    }
    return { created, pruned, skipped };
  }

  /** Start the hourly rolling backup (unref'd — never holds the event
   * loop). A transient fs failure inside a pass logs an error; it must
   * never escape as an uncaughtException and kill the service. */
  startHourlyBackup(): void {
    if (this.backupTimer !== null || this.disposed) return;
    this.backupTimer = setInterval(() => {
      try {
        this.runBackup();
      } catch (error) {
        this.log('error', 'hourly session backup pass failed', { error: String(error) });
      }
    }, BACKUP_INTERVAL_MS);
    this.backupTimer.unref();
  }

  /**
   * Retention prune, two rules and two floors. Names parse as
   * `<flattened source>.<YYYY-MM-DDTHH>.bak` and sort chronologically.
   *
   * - **Count** (live sources only, unchanged): keep the newest `retention`
   *   generations. A source whose live file is gone can never produce
   *   another generation, so its generations are bounded by age instead.
   * - **Age**: delete a generation whose ISO-hour slot ended MORE than
   *   `backupMaxAgeMs` before this pass — an idle source would otherwise
   *   hold every generation it ever produced forever.
   * - **Floor**: the generation the baseline records (that source's last
   *   snapshot) survives both rules; a source the baseline does not know
   *   falls back to its newest name. A live source's last snapshot is never
   *   deleted, and a source that is gone keeps its newest backup while its
   *   older generations age out (up to a week of hourly generations).
   * - **Recorded generations** (the entry the baseline names, whether it was
   *   copied this pass, an unchanged source's recorded copy, or the last copy
   *   of a source that is gone) are never pruned either: after a backwards
   *   clock step a fresh slot sorts before the older names, and the count rule
   *   must not delete the very copy the baseline points at.
   */
  private pruneBackups(
    liveSources: ReadonlyMap<string, string>,
    recordedGenerations: ReadonlySet<string>,
    present: ReadonlySet<string>,
    now: Date,
  ): string[] {
    const BACKUP_NAME = /^(.*)\.(\d{4}-\d{2}-\d{2}T\d{2})\.bak$/;
    const bySource = new Map<string, string[]>();
    for (const name of present) {
      const match = BACKUP_NAME.exec(name);
      if (match === null) continue;
      const source = match[1]!;
      const list = bySource.get(source) ?? [];
      list.push(name);
      bySource.set(source, list);
    }
    const cutoff = now.getTime() - this.backupMaxAgeMs;
    const pruned: string[] = [];
    for (const [source, names] of bySource) {
      names.sort(); // ISO-hour stamps sort chronologically
      const newest = names[names.length - 1]!;
      const doomed = new Set<string>();
      const liveFile = liveSources.get(source);
      // Count rule for a live source — but re-test that the source is still
      // there: a transcript deleted after the scan must not be count-pruned
      // as if it were live.
      if (liveFile !== undefined && existsSync(liveFile)) {
        for (const name of names.slice(0, Math.max(0, names.length - this.retention))) doomed.add(name);
      }
      for (const name of names) {
        // A slot is current for its whole hour, so it ages out only once that
        // hour ended MORE than the maximum age ago.
        if (this.backupStampMs(name) + BACKUP_SLOT_MS < cutoff) doomed.add(name);
      }
      // Floor: both candidates for a source's last snapshot survive. The
      // baseline's recorded generation is the last copy the pass knows it
      // made; the newest generation name is the fallback for a source the
      // baseline does not know, and the survivor of a pass whose baseline
      // write never landed. A backwards clock makes the two differ, and the
      // pass cannot tell which holds the last bytes, so neither is deleted.
      doomed.delete(newest);
      // Never prune a recorded copy. Membership is tested per name: the
      // recorded set holds one entry per transcript ever, so sweeping it for
      // every source would make the pass quadratic.
      for (const name of names) if (recordedGenerations.has(name)) doomed.delete(name);
      for (const name of names) {
        if (!doomed.has(name)) continue;
        const target = join(this.backupDir, name);
        try {
          rmSync(target);
          pruned.push(target);
        } catch (error) {
          this.log('warn', 'backup prune failed', { target, error: String(error) });
        }
      }
    }
    return pruned;
  }

  /** Epoch ms of a backup name's ISO-hour stamp, parsed by hand (UTC). */
  private backupStampMs(name: string): number {
    const match = /^(.*)\.(\d{4})-(\d{2})-(\d{2})T(\d{2})\.bak$/.exec(name);
    if (match === null) return Number.NaN;
    return Date.UTC(Number(match[2]), Number(match[3]) - 1, Number(match[4]), Number(match[5]));
  }

  /**
   * The persisted change baseline. `missing` is the first-ever pass;
   * `corrupt` (unreadable, wrong version/shape, or any malformed entry) is
   * treated as no baseline at all — every source is copied once and the
   * baseline is rewritten, never silently half-trusted.
   */
  private readBackupBaseline(): {
    readonly baseline: { readonly [key: string]: BackupBaselineEntry };
    readonly state: 'ok' | 'missing' | 'corrupt';
  } {
    // A pending record is the previous pass's intended baseline, written
    // before its copies; it is preferred when it is valid (the final file may
    // be older, or unpublishable). An entry whose generation never landed is
    // intent-only: when the final baseline names a generation that does
    // exist for the same source, that entry wins, so a crash cannot make the
    // record point away from the real last copy.
    const pending = this.readBaselineFile(this.baselinePendingFile);
    if (pending.state !== 'ok') return this.readBaselineFile(this.baselineFile);
    const final = this.readBaselineFile(this.baselineFile);
    if (final.state !== 'ok') return pending;
    const staged = this.stagedCompleteCopies();
    const merged: Record<string, BackupBaselineEntry> = { ...pending.baseline };
    for (const [key, entry] of Object.entries(pending.baseline)) {
      const size = this.statGeneration(entry.backup);
      if (size !== null && size >= entry.size) continue;
      // An interrupted rename's complete staging copy is this entry's
      // generation: the sweep will promote it, so the pending entry stands.
      const stagedSize = staged.get(entry.backup);
      if (stagedSize !== undefined && stagedSize >= entry.size) continue;
      const fallback = Object.hasOwn(final.baseline, key) ? final.baseline[key] : undefined;
      if (fallback === undefined) continue;
      const fallbackSize = this.statGeneration(fallback.backup);
      if (fallbackSize !== null && fallbackSize >= fallback.size) merged[key] = fallback;
    }
    return { baseline: merged, state: 'ok' };
  }

  private readBaselineFile(file: string): {
    readonly baseline: { readonly [key: string]: BackupBaselineEntry };
    readonly state: 'ok' | 'missing' | 'corrupt';
  } {
    let text: string;
    try {
      text = readFileSync(file, 'utf-8');
    } catch (error) {
      return {
        baseline: {},
        state: (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'corrupt',
      };
    }
    try {
      const parsed = JSON.parse(text) as { version?: unknown; sources?: unknown } | null;
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return { baseline: {}, state: 'corrupt' };
      if (parsed.version !== BACKUP_BASELINE_VERSION) return { baseline: {}, state: 'corrupt' };
      const raw = parsed.sources;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { baseline: {}, state: 'corrupt' };
      const baseline: Record<string, BackupBaselineEntry> = {};
      for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const entry = value as { size?: unknown; mtimeMs?: unknown; ctimeMs?: unknown; backup?: unknown } | null;
        const size = entry?.size;
        const mtimeMs = entry?.mtimeMs;
        const ctimeMs = entry?.ctimeMs;
        const backup = entry?.backup;
        if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) return { baseline: {}, state: 'corrupt' };
        if (typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return { baseline: {}, state: 'corrupt' };
        if (typeof ctimeMs !== 'number' || !Number.isFinite(ctimeMs)) return { baseline: {}, state: 'corrupt' };
        // The recorded generation must be a generation OF THIS SOURCE (a
        // bare file name derived from the key), so a hand-edited baseline
        // cannot point one source at another's backup or outside the dir.
        if (typeof backup !== 'string' || !this.backupNameFor(key).test(backup)) {
          return { baseline: {}, state: 'corrupt' };
        }
        baseline[key] = { size, mtimeMs, ctimeMs, backup };
      }
      return { baseline, state: 'ok' };
    } catch {
      return { baseline: {}, state: 'corrupt' };
    }
  }

  /** Atomic write of a baseline record to `path` (staging + rename). */
  private writeBaseline(sources: { readonly [key: string]: BackupBaselineEntry }, path: string): void {
    const baseline: BackupBaseline = { version: BACKUP_BASELINE_VERSION, sources };
    const staging = `${path}.tmp-${process.pid}`;
    try {
      writeFileSync(staging, `${JSON.stringify(baseline, null, 2)}\n`, 'utf-8');
      renameSync(staging, path);
    } catch (error) {
      try {
        unlinkSync(staging);
      } catch {
        /* nothing to clean up */
      }
      throw error;
    }
  }

  /** Publish the pass's pending record as the baseline the next pass reads. */
  private publishBaseline(): void {
    renameSync(this.baselinePendingFile, this.baselineFile);
  }

  /** All session jsonl files under the sessions dir (backups/state excluded). */
  listSessionFiles(): string[] {
    const out: string[] = [];
    const walk = (dir: string): void => {
      let entries;
      try {
        entries = readdirSync(dir, { withFileTypes: true });
      } catch (error) {
        // A vanished directory is ordinary; any other failure silently drops
        // every source under it from the pass, so it is named.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          this.log('warn', 'session directory could not be listed — its subtree is left out of this pass', {
            dir,
            error: String(error),
          });
        }
        return;
      }
      for (const entry of entries) {
        if (entry.name === 'backups') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.jsonl')) out.push(full);
      }
    };
    walk(this.sessionsDir);
    return out.sort();
  }

  private readSnapshot(): { snapshot: SizeSnapshot; state: 'ok' | 'missing' | 'corrupt' } {
    let text: string;
    try {
      text = readFileSync(this.stateFile, 'utf-8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { snapshot: {}, state: 'missing' };
      }
      return { snapshot: {}, state: 'corrupt' };
    }
    try {
      const parsed = JSON.parse(text) as SizeSnapshot;
      return {
        snapshot: typeof parsed === 'object' && parsed !== null ? parsed : {},
        state: 'ok',
      };
    } catch {
      return { snapshot: {}, state: 'corrupt' };
    }
  }

  /** Release every held lock and stop timers. Idempotent. */
  dispose(): void {
    this.disposed = true;
    if (this.backupTimer !== null) {
      clearInterval(this.backupTimer);
      this.backupTimer = null;
    }
    const failures: unknown[] = [];
    for (const file of [...this.heldLocks]) {
      try { this.releaseLock(file); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw new AggregateError(failures, 'failed to release every session lock during disposal');
  }
}
