import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync, appendFileSync, readFileSync, existsSync, readdirSync, statSync, utimesSync } from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { spawn, type execFileSync } from 'node:child_process';
import { join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { LockBusyError, LockUnreadableError, SessionStore, ShutdownRecordOwnedError } from '../src/sessions/store.js';
import { SessionLockCoordinationError, withSessionLockCoordination } from '../src/sessions/lock-coordination.js';
import { processIdentity, processIdentitySync, thisProcessIdentity } from '../src/runtime/review-host-exit.js';

/** chmod-based failures need a non-root runner: root bypasses DAC modes. */
const PRIVILEGED_USER = typeof process.getuid === 'function' && process.getuid() === 0;

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function tmpDataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-store-'));
  cleanupDirs.push(dir);
  return dir;
}

function seedSession(store: SessionStore, role = 'gru', text = '{"type":"session","version":3}\n'): string {
  const dir = store.sessionDirFor(role, '/tmp/workspace');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '2026-09-16T00-00-00-000Z_00000000-0000-0000-0000-000000000000.jsonl');
  writeFileSync(file, text, 'utf-8');
  return file;
}

/** A fresh lock on this host held by `pid`, with the start identity it
 * recorded (none for a lock an earlier build wrote). */
const heldBy = (pid: number, startIdentity: string | undefined): string => {
  const fresh = new Date().toISOString();
  return JSON.stringify({
    host: hostname(), pid, bootId: 'holder-before-the-restart', acquiredAt: fresh, heartbeatAt: fresh,
    ...(startIdentity === undefined ? {} : { startIdentity }),
  });
};

/** The same form of start identity, naming an earlier start. */
const earlierStart = (identity: string): string =>
  identity.startsWith('ps:') ? 'ps:Thu Jan  1 00:00:00 1970' : identity.replace(/[0-9]+$/u, '1');

/** One predecessor's shutdown record, as the carried-forward index takes it. */
const carriedRecord = (pid: number, bootId: string): Parameters<SessionStore['deferShutdownRecord']>[0] => ({
  version: 1,
  phase: 'shutdown-checkpoint',
  pid,
  host: hostname(),
  bootId,
  printedAt: '2026-11-29T10:00:00.000Z',
  startedAt: '2026-11-29T10:00:00.000Z',
  generation: 1,
  stage: 'chat',
  stages: [{ name: 'shutdown-begin', at: '2026-11-29T10:00:00.000Z' }, { name: 'chat', at: '2026-11-29T10:00:00.000Z' }],
  terminal: null,
  reported: null,
  sessions: {},
  pendingWork: [],
});

const DAY_MS = 24 * 60 * 60 * 1000;

/** One named source file in the role/cwd-scoped session dir. */
function seedSource(store: SessionStore, role: string, name: string, text: string): string {
  const dir = store.sessionDirFor(role, '/tmp/workspace');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, text, 'utf-8');
  return file;
}

/** Backup file names (no directory), sorted, as the pass left them. */
function backupNames(store: SessionStore): string[] {
  return readdirSync(join(store.sessionsDir, 'backups')).filter((name) => name.endsWith('.bak')).sort();
}

/** The named state file the changed-only pass records its baseline in. */
const baselinePath = (store: SessionStore): string => join(store.sessionsDir, 'backup-baseline.json');

/** The flattened source key the backup file name is built from. */
const relativeKey = (store: SessionStore, file: string): string =>
  relative(store.sessionsDir, file).replace(/[/\\]/g, '__');

interface ParsedBaseline {
  readonly version: number;
  readonly sources: Record<string, { size: number; mtimeMs: number; ctimeMs: number; backup: string }>;
}

const readBaseline = (store: SessionStore): ParsedBaseline =>
  JSON.parse(readFileSync(baselinePath(store), 'utf-8')) as ParsedBaseline;

describe('SessionStore', () => {
  function replacementForeignHostLockFixture() {
    const store = new SessionStore(tmpDataDir());
    const file = seedSession(store);
    store.acquireLock(file);
    const lock = store.lockFileFor(file);
    const owned = JSON.parse(readFileSync(lock, 'utf8'));
    const foreign = JSON.stringify({ ...owned, host: 'foreign-owner-must-not-be-mutated' }) + '\n';
    writeFileSync(lock, foreign);
    return { store, file, lock, foreign };
  }

  it('PR334 shard03 heartbeat preserves a replacement foreign owner with matching PID and boot', () => {
    vi.useFakeTimers();
    const f = replacementForeignHostLockFixture();
    try {
      vi.advanceTimersByTime(5001);
      expect(readFileSync(f.lock, 'utf8')).toBe(f.foreign);
    } finally { f.store.dispose(); vi.useRealTimers(); }
  });

  it('PR334 shard03 release preserves a replacement foreign owner with matching PID and boot', () => {
    const f = replacementForeignHostLockFixture();
    try {
      f.store.releaseLock(f.file);
      expect(existsSync(f.lock)).toBe(true);
      expect(readFileSync(f.lock, 'utf8')).toBe(f.foreign);
    } finally { f.store.dispose(); }
  });

  function assertOrdinaryOwnerFence(mode: 'live' | 'foreign' | 'legacy' | 'eperm' | 'changed') {
    const store = new SessionStore(tmpDataDir()); const file = seedSession(store);
    const holder = { host: mode === 'foreign' ? 'other-owner-host' : mode === 'legacy' ? undefined : hostname(), pid: mode === 'live' ? process.pid : 2_000_000_000, bootId: 'original-ordinary-owner', acquiredAt: '2000-01-01T00:00:00.000Z', heartbeatAt: '2000-01-01T00:00:00.000Z' };
    const bytes = JSON.stringify(holder); writeFileSync(`${file}.lock`, bytes);
    const changed = JSON.stringify({ ...holder, bootId: 'replacement-observed-during-probe' });
    const probe = mode === 'live' ? undefined : vi.spyOn(process, 'kill').mockImplementation(() => {
      if (mode === 'changed') writeFileSync(`${file}.lock`, changed);
      throw Object.assign(new Error(mode === 'eperm' ? 'permission denied' : 'absent local owner'), { code: mode === 'eperm' ? 'EPERM' : 'ESRCH' });
    });
    try {
      expect(() => store.acquireLock(file)).toThrow(LockBusyError);
      expect(store.isHeld(file)).toBe(false);
      expect(readFileSync(`${file}.lock`, 'utf8')).toBe(mode === 'changed' ? changed : bytes);
      if (mode === 'foreign' || mode === 'legacy') expect(probe).not.toHaveBeenCalled();
    } finally { probe?.mockRestore(); store.dispose(); }
  }
  it('P53 ordinary acquisition refuses a stale live original PID without changing its lock', () => assertOrdinaryOwnerFence('live'));
  it('P53 ordinary acquisition never probes or steals a stale foreign-host lock', () => assertOrdinaryOwnerFence('foreign'));
  it('P53 ordinary acquisition never probes or steals a stale unbound legacy owner', () => assertOrdinaryOwnerFence('legacy'));
  it('P53 ordinary acquisition treats EPERM as retained ownership, not absence', () => assertOrdinaryOwnerFence('eperm'));
  it('P53 ordinary acquisition preserves a changed owner observed during its absence probe', () => assertOrdinaryOwnerFence('changed'));
  it('P53 ordinary acquisition permits only a stale positively absent local bound owner', () => {
    const store = new SessionStore(tmpDataDir()); const file = seedSession(store);
    const holder = { host: hostname(), pid: 2_000_000_000, bootId: 'original-absent-ordinary-owner', acquiredAt: '2000-01-01T00:00:00.000Z', heartbeatAt: '2000-01-01T00:00:00.000Z' };
    writeFileSync(`${file}.lock`, JSON.stringify(holder));
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('exact local owner absent'), { code: 'ESRCH' }); });
    try { store.acquireLock(file); expect(probe).toHaveBeenCalledWith(holder.pid, 0); expect(store.ownedLockIdentity(file)).toMatchObject({ host: hostname(), pid: process.pid }); }
    finally { probe.mockRestore(); store.dispose(); }
  });
  it('native recovery refuses foreign, legacy and unbound current lock owners despite predecessor PID absence', () => {
    const store = new SessionStore(tmpDataDir()); const file = seedSession(store);
    const original = { host: hostname(), pid: 2_000_000_000, bootId: 'original-native-boot', acquiredAt: '2000-01-01T00:00:00.000Z', heartbeatAt: '2000-01-01T00:00:00.000Z' };
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('absent predecessor'), { code: 'ESRCH' }); });
    try {
      for (const holder of [{ ...original, host: 'foreign-storage-host' }, { ...original, host: undefined }, { ...original, bootId: 'later-same-pid-owner' }]) {
        const bytes = JSON.stringify(holder); writeFileSync(`${file}.lock`, bytes);
        expect(() => store.acquireLockAfterHostExit(file, original.pid, original)).toThrow(LockBusyError);
        expect(readFileSync(`${file}.lock`, 'utf8')).toBe(bytes);
      }
      writeFileSync(`${file}.lock`, JSON.stringify(original));
      expect(() => store.acquireLockAfterHostExit(file, original.pid)).toThrow(LockBusyError);
    } finally { probe.mockRestore(); store.dispose(); }
  });

  it('native lock recovery retains live and EPERM owners even when stale', () => {
    const store = new SessionStore(tmpDataDir()); const file = seedSession(store);
    const owner = { host: hostname(), pid: process.pid, bootId: 'live-native-boot', acquiredAt: '2000-01-01T00:00:00.000Z', heartbeatAt: '2000-01-01T00:00:00.000Z' };
    const bytes = JSON.stringify(owner); writeFileSync(`${file}.lock`, bytes);
    expect(() => store.acquireLockAfterHostExit(file, owner.pid, owner)).toThrow(LockBusyError);
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('permission denied'), { code: 'EPERM' }); });
    try { expect(() => store.acquireLockAfterHostExit(file, owner.pid, owner)).toThrow(/permission denied/); expect(readFileSync(`${file}.lock`, 'utf8')).toBe(bytes); }
    finally { probe.mockRestore(); store.dispose(); }
  });

  it('native lock recovery reclaims only a bound absent original owner and never steals a changed owner observed during its probe', () => {
    const store = new SessionStore(tmpDataDir()); const file = seedSession(store);
    const owner = { host: hostname(), pid: 2_000_000_000, bootId: 'original-bound-boot', acquiredAt: '2000-01-01T00:00:00.000Z', heartbeatAt: '2000-01-01T00:00:00.000Z' };
    writeFileSync(`${file}.lock`, JSON.stringify(owner));
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      writeFileSync(`${file}.lock`, JSON.stringify({ ...owner, bootId: 'changed-owner' }));
      throw Object.assign(new Error('absent predecessor'), { code: 'ESRCH' });
    });
    try {
      expect(() => store.acquireLockAfterHostExit(file, owner.pid, owner)).toThrow(LockBusyError);
      expect(JSON.parse(readFileSync(`${file}.lock`, 'utf8')).bootId).toBe('changed-owner');
      probe.mockImplementation(() => { throw Object.assign(new Error('absent predecessor'), { code: 'ESRCH' }); });
      writeFileSync(`${file}.lock`, JSON.stringify(owner)); store.acquireLockAfterHostExit(file, owner.pid, owner);
      expect(store.ownedLockIdentity(file)).toMatchObject({ host: hostname(), pid: process.pid });
    } finally { probe.mockRestore(); store.dispose(); }
  });

  it('serializes concurrent native lock reclaimers so neither can delete the replacement owner lock', () => {
    const dataDir = tmpDataDir(); const first = new SessionStore(dataDir); const second = new SessionStore(dataDir);
    const file = seedSession(first); const lockFile = first.lockFileFor(file);
    const predecessor = { host: hostname(), pid: 2_000_000_000, bootId: 'reclaim-race-original', acquiredAt: '2000-01-01T00:00:00.000Z', heartbeatAt: '2000-01-01T00:00:00.000Z' };
    writeFileSync(lockFile, JSON.stringify(predecessor));
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => { throw Object.assign(new Error('absent predecessor'), { code: 'ESRCH' }); });
    const lockFileAccess = first as unknown as { unlinkLockFile(path: string): void };
    const unlink = lockFileAccess.unlinkLockFile.bind(first);
    let nested = false; let secondError: unknown = null;
    const unlinkSpy = vi.spyOn(lockFileAccess, 'unlinkLockFile').mockImplementation((path) => {
      if (path === lockFile && !nested) {
        nested = true;
        try { second.acquireLockAfterHostExit(file, predecessor.pid, predecessor); } catch (error) { secondError = error; }
      }
      unlink(path);
    });
    try {
      first.acquireLockAfterHostExit(file, predecessor.pid, predecessor);
      expect(nested).toBe(true);
      expect(secondError).toBeInstanceOf(SessionLockCoordinationError);
      expect(second.isHeld(file)).toBe(false);
      expect(first.isHeld(file)).toBe(true);
      const owner = first.ownedLockIdentity(file);
      expect(JSON.parse(readFileSync(lockFile, 'utf8'))).toMatchObject(owner);
    } finally { unlinkSpy.mockRestore(); probe.mockRestore(); first.dispose(); second.dispose(); }
  });

  it('P49 refuses real SQLite contention without waiting or entering the native lock critical section', () => {
    const store = new SessionStore(tmpDataDir()); const file = seedSession(store);
    const bytes = JSON.stringify({ host: hostname(), pid: process.pid, bootId: 'still-owned' }); writeFileSync(`${file}.lock`, bytes);
    const coordinator = new DatabaseSync(`${file}.lock-coordination.sqlite`); coordinator.exec('BEGIN IMMEDIATE');
    const operation = vi.fn(() => 'serialized observation'); const pragmas: string[] = [];
    const exec = DatabaseSync.prototype.exec;
    const observe = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('PRAGMA busy_timeout')) pragmas.push(sql);
      return exec.call(this, sql);
    });
    try {
      expect(() => withSessionLockCoordination(file, operation)).toThrow(SessionLockCoordinationError);
      expect(operation).not.toHaveBeenCalled(); expect(readFileSync(`${file}.lock`, 'utf8')).toBe(bytes);
      // Check the actual SQLite no-wait configuration, not a flaky elapsed-time threshold.
      expect(pragmas).toEqual(['PRAGMA busy_timeout = 0']);
    } finally { observe.mockRestore(); coordinator.exec('ROLLBACK'); coordinator.close(); }
    expect(withSessionLockCoordination(file, operation)).toBe('serialized observation');
    expect(operation).toHaveBeenCalledTimes(1); expect(readFileSync(`${file}.lock`, 'utf8')).toBe(bytes); store.dispose();
  });

  it('derives the sessions dir from the instance data dir with pi-standard role/cwd scoping', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    expect(store.sessionsDir).toBe(join(dataDir, 'sessions'));
    const dashed = (cwd: string): string => {
      const resolved = resolve(cwd);
      const base = `--${resolved.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
      return `${base}-${createHash('sha256').update(resolved).digest('hex').slice(0, 8)}`;
    };
    expect(store.sessionDirFor('gru', '/tmp/ws')).toBe(
      join(dataDir, 'sessions', 'gru', dashed('/tmp/ws')),
    );
    expect(store.sessionDirFor('minion', '/tmp/ws')).toBe(
      join(dataDir, 'sessions', 'minion', dashed('/tmp/ws')),
    );
    // The hash suffix keeps dash-colliding cwds distinct (pi's own
    // transform collides these):
    const a = store.sessionDirFor('gru', '/tmp/a-b/c');
    const b = store.sessionDirFor('gru', '/tmp/a/b-c');
    expect(a).not.toBe(b);
  });

  it('acquires the exclusive lock and rejects a second writer loudly, naming the holder', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSession(store);
    store.acquireLock(file);
    const second = new SessionStore(store.dataDir);
    let caught: unknown;
    try {
      second.acquireLock(file);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LockBusyError);
    const busy = caught as LockBusyError;
    expect(busy.file).toBe(`${file}.lock`);
    expect((busy.holder as { pid: number }).pid).toBe(process.pid);
    // Re-entrant acquire by the SAME store is a no-op, not an error.
    expect(() => store.acquireLock(file)).not.toThrow();
    store.releaseLock(file);
    // After release the next writer acquires cleanly.
    expect(() => second.acquireLock(file)).not.toThrow();
    second.releaseLock(file);
  });

  it('reclaims stale local absent ownership but preserves a stale live PID lock', () => {
    const logs: { readonly msg: string; readonly fields?: Record<string, unknown> }[] = [];
    const store = new SessionStore(tmpDataDir(), {
      log: (level, msg, fields) => {
        if (level === 'warn') logs.push({ msg, ...(fields !== undefined ? { fields } : {}) });
      },
    });
    const file = seedSession(store);
    // Forge a stale lock: dead pid + heartbeat older than the steal threshold.
    const lockFile = store.lockFileFor(file);
    const heartbeatAgo = 120_000;
    const stale = {
      host: hostname(),
      pid: 999_999_999,
      bootId: 'dead-boot',
      acquiredAt: new Date(Date.now() - heartbeatAgo).toISOString(),
      heartbeatAt: new Date(Date.now() - heartbeatAgo).toISOString(),
    };
    writeFileSync(lockFile, `${JSON.stringify(stale)}\n`, 'utf-8');
    expect(() => store.acquireLock(file)).not.toThrow();
    const reclaim = logs.find((entry) => entry.msg.includes('local owner absence'));
    expect(reclaim).toBeDefined();
    // `heartbeat_age_ms` is the age, AT THE RECLAIM MOMENT, of the holder's
    // last recorded heartbeat (its last write to the lock file) — telemetry
    // that says how long the lock was left behind (amendment #19 / V1). It is
    // evidence, never the proof.
    expect(typeof reclaim?.fields?.['heartbeat_age_ms']).toBe('number');
    expect(reclaim?.fields?.['heartbeat_age_ms'] as number).toBeGreaterThanOrEqual(heartbeatAgo);
    expect(reclaim?.fields?.['heartbeat_age_ms'] as number).toBeLessThanOrEqual(heartbeatAgo + 5_000);
    store.releaseLock(file);
    // A stale heartbeat never revokes a LIVE owner's single-writer lock.
    writeFileSync(
      lockFile,
      `${JSON.stringify({ ...stale, pid: process.pid, bootId: 'old-boot' })}\n`,
      'utf-8',
    );
    const bytes = readFileSync(lockFile, 'utf8');
    expect(() => store.acquireLock(file)).toThrow(LockBusyError);
    expect(readFileSync(lockFile, 'utf8')).toBe(bytes); store.dispose();
  });

  it('reclaims a FRESH-heartbeat local lock whose recorded owner is positively absent, on the first attempt', () => {
    // The restart case: a predecessor exited without releasing its session
    // lock. Its heartbeat is seconds old, its pid is gone. Waiting for the
    // heartbeat age to pass is what blocked the next boot for a minute.
    const logs: string[] = [];
    const store = new SessionStore(tmpDataDir(), {
      log: (level, msg) => {
        if (level === 'warn') logs.push(msg);
      },
    });
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    const fresh = new Date().toISOString();
    const holder = {
      host: hostname(),
      pid: 999_999_997,
      bootId: 'fresh-absent-predecessor',
      acquiredAt: fresh,
      heartbeatAt: fresh,
    };
    writeFileSync(lockFile, `${JSON.stringify(holder)}\n`, 'utf-8');
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    try {
      // The fixture really is inside the old 60 s gate: on the base tree the
      // heartbeat age alone refuses this lock; here absence is the proof.
      expect(Date.now() - Date.parse(holder.heartbeatAt)).toBeLessThan(60_000);
      // FIRST attempt, no waiting and no retry loop. (The base tree refuses
      // this exact fixture on the heartbeat age; here absence is the proof.)
      expect(() => store.acquireLock(file)).not.toThrow();
      expect(probe).toHaveBeenCalledWith(holder.pid, 0);
      expect(logs).toContain('stale session lock reclaimed after local owner absence');
      expect(JSON.parse(readFileSync(lockFile, 'utf-8'))).toMatchObject({
        host: hostname(),
        pid: process.pid,
      });
      expect(store.ownedLockIdentity(file)).toMatchObject({ host: hostname(), pid: process.pid });
    } finally {
      probe.mockRestore();
      store.dispose();
    }
  });

  it('refuses a FRESH-heartbeat lock whose recorded owner is a LIVE pid (owner amendment #1 fixture)', () => {
    // The other side of the fresh-heartbeat fence: a live holder is refused
    // before and after the reclaim change — a fresh heartbeat never admits a
    // second writer.
    const store = new SessionStore(tmpDataDir());
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    const fresh = new Date().toISOString();
    const holder = {
      host: hostname(),
      pid: process.pid,
      bootId: 'live-owner-boot',
      acquiredAt: fresh,
      heartbeatAt: fresh,
    };
    const bytes = JSON.stringify(holder);
    writeFileSync(lockFile, bytes, 'utf-8');
    try {
      expect(() => store.acquireLock(file)).toThrow(LockBusyError);
      expect(store.isHeld(file)).toBe(false);
      expect(readFileSync(lockFile, 'utf-8')).toBe(bytes);
    } finally {
      store.dispose();
    }
  });

  it('never deletes a FRESH-heartbeat lock a replacement owner installed during the absence probe', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    const fresh = new Date().toISOString();
    const holder = {
      host: hostname(),
      pid: 999_999_996,
      bootId: 'fresh-original-owner',
      acquiredAt: fresh,
      heartbeatAt: fresh,
    };
    const original = JSON.stringify(holder);
    writeFileSync(lockFile, original, 'utf-8');
    // Phase 1: a replacement with DIFFERENT content in the same inode is
    // refused by the content re-check.
    const replacement = JSON.stringify({ ...holder, bootId: 'replacement-installed-during-probe' });
    const writeProbe = vi.spyOn(process, 'kill').mockImplementation(() => {
      writeFileSync(lockFile, replacement, 'utf-8');
      throw Object.assign(new Error('absent original owner'), { code: 'ESRCH' });
    });
    try {
      expect(() => store.acquireLock(file)).toThrow(LockBusyError);
      expect(store.isHeld(file)).toBe(false);
      expect(readFileSync(lockFile, 'utf-8')).toBe(replacement);
    } finally {
      writeProbe.mockRestore();
    }
    // Phase 2: a replacement with the SAME bytes installed by rename changes
    // the pathname's device/inode; only that half of the proof can refuse it.
    writeFileSync(lockFile, original, 'utf-8');
    const sameBytesReplacement = join(store.dataDir, 'replacement.lock');
    writeFileSync(sameBytesReplacement, original, 'utf-8');
    const renameProbe = vi.spyOn(process, 'kill').mockImplementation(() => {
      renameSync(sameBytesReplacement, lockFile);
      throw Object.assign(new Error('absent original owner'), { code: 'ESRCH' });
    });
    try {
      expect(() => store.acquireLock(file)).toThrow(LockBusyError);
      expect(store.isHeld(file)).toBe(false);
      expect(readFileSync(lockFile, 'utf-8')).toBe(original);
    } finally {
      renameProbe.mockRestore();
      store.dispose();
    }
  });

  it('records the holder\'s start identity in the lock it takes, and the heartbeat keeps it', () => {
    vi.useFakeTimers();
    const store = new SessionStore(tmpDataDir(), { log: () => {}, processStartIdentity: () => 'linux:boot-1:100' });
    const file = seedSession(store);
    try {
      store.acquireLock(file);
      const taken = JSON.parse(readFileSync(store.lockFileFor(file), 'utf-8')) as { startIdentity?: string; heartbeatAt: string };
      expect(taken.startIdentity).toBe('linux:boot-1:100');
      vi.advanceTimersByTime(5_000);
      const beaten = JSON.parse(readFileSync(store.lockFileFor(file), 'utf-8')) as { startIdentity?: string; heartbeatAt: string };
      expect(beaten.heartbeatAt).not.toBe(taken.heartbeatAt);
      expect(beaten.startIdentity).toBe('linux:boot-1:100');
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it('reclaims a lock whose pid is alive but belongs to a different process than the one that took it (a restart handed the pid on)', () => {
    // After a power cut or a host restart the recorded pid can be anyone's.
    // A live pid with another start identity is not the holder.
    for (const probeAnswer of ['alive', 'EPERM'] as const) {
      const logs: { readonly msg: string; readonly fields?: Record<string, unknown> }[] = [];
      const store = new SessionStore(tmpDataDir(), {
        log: (level, msg, fields) => {
          if (level === 'warn') logs.push({ msg, ...(fields !== undefined ? { fields } : {}) });
        },
        processStartIdentity: (pid) => (pid === 4_242 ? 'linux:boot-2:900' : 'linux:boot-2:1000'),
      });
      const file = seedSession(store);
      writeFileSync(store.lockFileFor(file), heldBy(4_242, 'linux:boot-1:100'), 'utf-8');
      const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
        if (probeAnswer === 'alive') return true;
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      });
      try {
        expect(() => store.acquireLock(file), probeAnswer).not.toThrow();
        expect(store.ownedLockIdentity(file), probeAnswer).toMatchObject({ pid: process.pid });
        // The same record the absent-pid path writes.
        const reclaim = logs.find((line) => line.msg === 'stale session lock reclaimed after local owner absence');
        expect(reclaim?.fields, probeAnswer).toMatchObject({ lockFile: store.lockFileFor(file), holder_pid: 4_242 });
        expect(typeof reclaim?.fields?.['heartbeat_age_ms'], probeAnswer).toBe('number');
      } finally {
        probe.mockRestore();
        store.dispose();
      }
    }
  });

  it('refuses a live pid whose start identity is the one the lock recorded', () => {
    const store = new SessionStore(tmpDataDir(), { log: () => {}, processStartIdentity: () => 'linux:boot-1:100' });
    const file = seedSession(store);
    const bytes = heldBy(4_242, 'linux:boot-1:100');
    writeFileSync(store.lockFileFor(file), bytes, 'utf-8');
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      expect(() => store.acquireLock(file)).toThrow(LockBusyError);
      expect(readFileSync(store.lockFileFor(file), 'utf-8')).toBe(bytes);
    } finally {
      probe.mockRestore();
      store.dispose();
    }
  });

  it('refuses a live pid when nothing proves it is a different process: no recorded identity, one that cannot be read, or one in another form', () => {
    const cases: {
      readonly name: string;
      readonly recorded: string | undefined;
      readonly read: () => string | null;
    }[] = [
      { name: 'a lock written by an earlier build records none', recorded: undefined, read: () => 'linux:boot-2:900' },
      { name: 'an empty recorded identity', recorded: '', read: () => 'linux:boot-2:900' },
      { name: 'the holder\'s identity cannot be read', recorded: 'linux:boot-1:100', read: () => null },
      { name: 'reading it fails', recorded: 'linux:boot-1:100', read: () => { throw new Error('ps is not available'); } },
      { name: 'recorded in another form', recorded: 'ps:Sun Nov 29 12:00:00 2026', read: () => 'linux:boot-2:900' },
    ];
    for (const variant of cases) {
      const store = new SessionStore(tmpDataDir(), { log: () => {}, processStartIdentity: variant.read });
      const file = seedSession(store);
      const bytes = heldBy(4_242, variant.recorded);
      writeFileSync(store.lockFileFor(file), bytes, 'utf-8');
      const probe = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        expect(() => store.acquireLock(file), variant.name).toThrow(LockBusyError);
        expect(readFileSync(store.lockFileFor(file), 'utf-8'), variant.name).toBe(bytes);
      } finally {
        probe.mockRestore();
        store.dispose();
      }
    }
  });

  it.skipIf(thisProcessIdentity() === null)('reclaims this service\'s own pid recorded by an earlier start, and refuses it under the same start (a container that always runs as one pid)', () => {
    const own = thisProcessIdentity()!;
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const file = seedSession(store);
    try {
      writeFileSync(store.lockFileFor(file), heldBy(process.pid, own), 'utf-8');
      expect(() => store.acquireLock(file)).toThrow(LockBusyError);
      writeFileSync(store.lockFileFor(file), heldBy(process.pid, earlierStart(own)), 'utf-8');
      expect(() => store.acquireLock(file)).not.toThrow();
      expect(store.ownedLockIdentity(file)).toMatchObject({ pid: process.pid });
    } finally {
      store.dispose();
    }
  });

  it.skipIf(thisProcessIdentity() === null)('reads a real running process: its own start keeps the lock, any other start is a reused pid', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)'], { stdio: 'ignore' });
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const file = seedSession(store);
    try {
      const running = await processIdentity(child.pid!);
      expect(running).not.toBeNull();
      writeFileSync(store.lockFileFor(file), heldBy(child.pid!, running!), 'utf-8');
      expect(() => store.acquireLock(file)).toThrow(LockBusyError);
      writeFileSync(store.lockFileFor(file), heldBy(child.pid!, earlierStart(running!)), 'utf-8');
      expect(() => store.acquireLock(file)).not.toThrow();
    } finally {
      child.kill('SIGKILL');
      store.dispose();
    }
  });

  it('reclaims an empty or cut-short lock only once it is older than the 60 s age gate', () => {
    // The lock is created and then written, so a power cut or a kill between
    // the two leaves it empty or half written: no owner can be read from it.
    const logs: { readonly msg: string; readonly fields?: Record<string, unknown> }[] = [];
    const store = new SessionStore(tmpDataDir(), {
      log: (level, msg, fields) => {
        if (level === 'warn') logs.push({ msg, ...(fields !== undefined ? { fields } : {}) });
      },
    });
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    const writtenAgo = (bytes: string, ageMs: number): void => {
      writeFileSync(lockFile, bytes, 'utf-8');
      const at = new Date(Date.now() - ageMs);
      utimesSync(lockFile, at, at);
    };
    try {
      for (const bytes of ['', '\u0000'.repeat(64), '{"host":"half-writ']) {
        writtenAgo(bytes, 30_000);
        expect(() => store.acquireLock(file), JSON.stringify(bytes)).toThrow(LockUnreadableError);
        expect(readFileSync(lockFile, 'utf-8'), JSON.stringify(bytes)).toBe(bytes);
        writtenAgo(bytes, 61_000);
        expect(() => store.acquireLock(file), JSON.stringify(bytes)).not.toThrow();
        expect(store.ownedLockIdentity(file)).toMatchObject({ pid: process.pid });
        store.releaseLock(file);
      }
      expect(logs.filter((line) => line.msg === 'unreadable session lock reclaimed after the age gate')).toHaveLength(3);
      expect(logs.at(-1)?.fields).toMatchObject({ lockFile });
      expect(logs.at(-1)?.fields?.['age_ms'] as number).toBeGreaterThan(60_000);
      // Text that parses but names no owner is not a cut write: it stays.
      writtenAgo('[]', 61_000);
      expect(() => store.acquireLock(file)).toThrow(LockUnreadableError);
      expect(readFileSync(lockFile, 'utf-8')).toBe('[]');
      // So does one that cannot be read at all, however old.
      rmSync(lockFile);
      mkdirSync(lockFile);
      const old = new Date(Date.now() - 61_000);
      utimesSync(lockFile, old, old);
      expect(() => store.acquireLock(file)).toThrow(LockUnreadableError);
      expect(statSync(lockFile).isDirectory()).toBe(true);
    } finally {
      store.dispose();
    }
  });

  it('never deletes an unreadable lock that changed while it was being judged', () => {
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    writeFileSync(lockFile, '', 'utf-8');
    const old = new Date(Date.now() - 61_000);
    utimesSync(lockFile, old, old);
    const replacement = heldBy(4_242, undefined);
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementationOnce(() => {
      writeFileSync(lockFile, replacement, 'utf-8');
      return realNow();
    });
    try {
      expect(() => store.acquireLock(file)).toThrow(LockUnreadableError);
      expect(readFileSync(lockFile, 'utf-8')).toBe(replacement);
    } finally {
      clock.mockRestore();
      store.dispose();
    }
  });

  it('a running holder restores its own unreadable lock at its next heartbeat', () => {
    vi.useFakeTimers();
    const logs: string[] = [];
    const store = new SessionStore(tmpDataDir(), { log: (level, msg) => { if (level === 'warn') logs.push(msg); } });
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    try {
      store.acquireLock(file);
      const mine = store.ownedLockIdentity(file);
      writeFileSync(lockFile, '', 'utf-8');
      vi.advanceTimersByTime(5_000);
      expect(JSON.parse(readFileSync(lockFile, 'utf-8'))).toMatchObject({ pid: mine.pid, bootId: mine.bootId, host: mine.host });
      expect(logs).toContain('unreadable session lock restored by its holder');
    } finally {
      store.dispose();
      vi.useRealTimers();
    }
  });

  it('leaves no half-made lock behind when writing it fails, so the store\'s own next attempt takes it', () => {
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    const full = vi.spyOn(store as unknown as { writeNewLockFile: (fd: number, content: string) => void }, 'writeNewLockFile')
      .mockImplementationOnce(() => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); });
    try {
      expect(() => store.acquireLock(file)).toThrow(/no space left on device/);
      expect(existsSync(lockFile)).toBe(false);
      expect(store.isHeld(file)).toBe(false);
      // Not refused as an unreadable lock for the next minute.
      expect(() => store.acquireLock(file)).not.toThrow();
      expect(store.ownedLockIdentity(file)).toMatchObject({ pid: process.pid });
    } finally {
      full.mockRestore();
      store.dispose();
    }
  });

  it('never deletes a lock whose bytes changed while it was judged, even with the same file and timestamps', () => {
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    writeFileSync(lockFile, '', 'utf-8');
    const old = new Date(Date.now() - 61_000);
    utimesSync(lockFile, old, old);
    const judged = statSync(lockFile);
    const replacement = heldBy(4_242, undefined);
    const realNow = Date.now.bind(Date);
    // While the age is read: the same file rewritten in place, its timestamps put back.
    const clock = vi.spyOn(Date, 'now').mockImplementationOnce(() => {
      writeFileSync(lockFile, replacement, 'utf-8');
      utimesSync(lockFile, old, old);
      return realNow();
    });
    try {
      expect(() => store.acquireLock(file)).toThrow(/it changed while it was being judged/);
      expect(readFileSync(lockFile, 'utf-8')).toBe(replacement);
      // Only the bytes could tell the two apart.
      expect([statSync(lockFile).ino, statSync(lockFile).dev, statSync(lockFile).mtimeMs])
        .toEqual([judged.ino, judged.dev, judged.mtimeMs]);
    } finally {
      clock.mockRestore();
      store.dispose();
    }
  });

  it.skipIf(PRIVILEGED_USER)('says once, not on every beat, when a holder cannot restore its unreadable lock', () => {
    vi.useFakeTimers();
    const warned: string[] = [];
    const store = new SessionStore(tmpDataDir(), { log: (level, msg) => { if (level === 'warn') warned.push(msg); } });
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    const failures = (): number => warned.filter((msg) => msg === 'unreadable session lock could not be restored by its holder').length;
    try {
      store.acquireLock(file);
      writeFileSync(lockFile, '', 'utf-8');
      chmodSync(lockFile, 0o400);
      vi.advanceTimersByTime(15_000);
      expect(failures()).toBe(1);
      expect(readFileSync(lockFile, 'utf-8')).toBe('');
      // The beats go on trying, and restore it once they can.
      chmodSync(lockFile, 0o600);
      vi.advanceTimersByTime(5_000);
      expect(JSON.parse(readFileSync(lockFile, 'utf-8'))).toMatchObject({ pid: process.pid });
      expect(failures()).toBe(1);
    } finally {
      if (existsSync(lockFile)) chmodSync(lockFile, 0o600);
      store.dispose();
      vi.useRealTimers();
    }
  });

  it('gives the start-time read of another process 2 s, because a lock is judged while the event loop waits', () => {
    const reads: { command: string; args: readonly string[]; timeout: number | undefined; zone: string | undefined }[] = [];
    const macOS = (answer: () => string): Parameters<typeof processIdentitySync>[1] => ({
      platform: 'darwin',
      run: ((command: string, args: readonly string[], options: { timeout?: number; env?: NodeJS.ProcessEnv }) => {
        reads.push({ command, args, timeout: options.timeout, zone: options.env?.['TZ'] });
        return answer();
      }) as unknown as typeof execFileSync,
    });
    expect(processIdentitySync(4_242, macOS(() => 'Sun Nov 29 12:00:00 2026\n'))).toBe('ps:Sun Nov 29 12:00:00 2026');
    expect(reads).toEqual([{ command: '/bin/ps', args: ['-o', 'lstart=', '-p', '4242'], timeout: 2_000, zone: 'UTC' }]);
    // A read that runs past it answers nothing, and a lock that needs it stays refused.
    expect(processIdentitySync(4_242, macOS(() => { throw Object.assign(new Error('spawnSync /bin/ps ETIMEDOUT'), { code: 'ETIMEDOUT' }); })))
      .toBeNull();
  });

  it('promises the 60 s reclaim of an unreadable lock only where it reclaims one', () => {
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    const refusal = (take: () => void): string => {
      try {
        take();
      } catch (error) {
        expect(error).toBeInstanceOf(LockUnreadableError);
        return (error as Error).message;
      }
      throw new Error('expected the unreadable lock to be refused');
    };
    const reclaimed = /reclaimed once it has gone unchanged for 60 s/;
    const kept = /It is not reclaimed by itself: remove it once no process holds it/;
    try {
      writeFileSync(lockFile, '', 'utf-8');
      expect(refusal(() => store.acquireLock(file))).toMatch(reclaimed);
      // The native host-exit path never reclaims, however old the lock.
      const old = new Date(Date.now() - 61_000);
      utimesSync(lockFile, old, old);
      const hostExit = refusal(() => store.acquireLockAfterHostExit(file, 4_242, { host: hostname(), pid: 4_242, bootId: 'gone' }));
      expect(hostExit).toMatch(kept);
      expect(hostExit).not.toMatch(reclaimed);
      // Neither does text that parses but names no owner, or a file that cannot be read.
      writeFileSync(lockFile, '[]', 'utf-8');
      expect(refusal(() => store.acquireLock(file))).toMatch(kept);
      rmSync(lockFile);
      mkdirSync(lockFile);
      expect(refusal(() => store.acquireLock(file))).toMatch(kept);
    } finally {
      store.dispose();
    }
  });

  it('refuses to steal a freshly written unreadable lock (loud)', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    writeFileSync(lockFile, 'not-json-at-all', 'utf-8');
    expect(() => store.acquireLock(file)).toThrow(LockUnreadableError);
    // And the corrupt file is left in place for the operator.
    expect(readFileSync(lockFile, 'utf-8')).toBe('not-json-at-all');
  });

  it('release does not delete a lock that a stealer has re-created', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSession(store);
    // Forge OUR-looking stale lock, then a second store steals it.
    store.acquireLock(file);
    // Simulate: our heartbeat stalled; the stealer replaced the lock file.
    const lockFile = store.lockFileFor(file);
    const stealerInfo = {
      pid: 424_242,
      bootId: 'stealer-boot',
      acquiredAt: new Date().toISOString(),
      heartbeatAt: new Date().toISOString(),
    };
    writeFileSync(lockFile, `${JSON.stringify(stealerInfo)}\n`, 'utf-8');
    // Our release must NOT delete the stealer's lock file.
    store.releaseLock(file);
    expect(readFileSync(lockFile, 'utf-8')).toContain('stealer-boot');
    // And a normal release (own lock intact) still deletes:
    rmSync(lockFile); // simulated stealer goes away
    store.acquireLock(file);
    store.releaseLock(file);
    expect(() => readFileSync(lockFile, 'utf-8')).toThrow();
  });

  it('refuses to mark a shutdown record that changed in ANY identity field, and marks the exact one (amendment #2, #19 V1)', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const recordPath = join(store.sessionsDir, 'store-shutdown-checkpoint.json');
    store.writeShutdownCheckpoint({ pending: [] });
    store.recordShutdownStage('chat');
    const parsed = store.readShutdownRecord();
    if (parsed.state !== 'ok') throw new Error(`expected a readable shutdown record, got ${parsed.state}`);
    const before = { record: parsed.record, raw: JSON.parse(readFileSync(recordPath, 'utf-8')) as Record<string, unknown> };
    const variants: { readonly name: string; readonly patch: Record<string, unknown> }[] = [
      { name: 'pid', patch: { pid: process.pid + 1 } },
      { name: 'startedAt', patch: { startedAt: '2000-01-01T00:00:00.000Z' } },
      { name: 'generation', patch: { generation: 99 } },
      { name: 'stage', patch: { stage: 'wave' } },
      { name: 'longer stage list', patch: { stages: [...before.record.stages, { name: 'wave', at: '2000-01-01T00:00:00.000Z' }] } },
      { name: 'shorter stage list', patch: { stages: before.record.stages.slice(0, 1) } },
      { name: 'terminal', patch: { terminal: { outcome: 'complete', stage: 'handle', at: '2000-01-01T00:00:00.000Z' } } },
      { name: 'already reported', patch: { reported: { at: '2000-01-01T00:00:00.000Z', by_pid: 1 } } },
    ];
    try {
      for (const variant of variants) {
        const changed = `${JSON.stringify({ ...before.raw, ...variant.patch })}\n`;
        writeFileSync(recordPath, changed, 'utf-8');
        expect(
          () => store.markShutdownRecordReported(process.pid, before.record),
          `${variant.name}: a changed record must never be marked`,
        ).toThrow(/changed while it was being reported/);
        expect(readFileSync(recordPath, 'utf-8'), `${variant.name}: the changed record is left as it was`).toBe(changed);
      }
      // Positive control: the EXACT record is marked.
      writeFileSync(recordPath, `${JSON.stringify(before.raw)}\n`, 'utf-8');
      store.markShutdownRecordReported(process.pid, before.record);
      expect((JSON.parse(readFileSync(recordPath, 'utf-8')) as { reported: unknown }).reported)
        .toMatchObject({ by_pid: process.pid });
    } finally {
      store.dispose();
    }
  });


  it('a store instance\'s own boot identity is unique in the SAME millisecond and is the id its lock carries (amendment #12)', () => {
    const dataDir = tmpDataDir();
    // Owner amendment #12 / W2: freeze the clock so both instances are built
    // in the same millisecond deterministically. Without the identity's random
    // suffix the two ids would then be identical and this test would fail —
    // it proves the guard, not the clock.
    const frozenNow = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    let first!: SessionStore;
    let second!: SessionStore;
    try {
      first = new SessionStore(dataDir, { log: () => {} });
      second = new SessionStore(dataDir, { log: () => {} });
    } finally {
      frozenNow.mockRestore();
    }
    try {
      expect(first.ownBootId).not.toBe(second.ownBootId);
      // Both were built in the frozen millisecond: the only difference is the
      // identity suffix.
      expect(first.ownBootId.startsWith(`${String(process.pid)}-1700000000000-`)).toBe(true);
      expect(first.ownBootId.slice(`${String(process.pid)}-1700000000000-`.length)).not.toBe('');
      const file = seedSession(first);
      first.acquireLock(file);
      const lock = JSON.parse(readFileSync(first.lockFileFor(file), 'utf-8')) as { bootId: string };
      expect(lock.bootId).toBe(first.ownBootId);
      first.releaseLock(file);
    } finally {
      first.dispose();
      second.dispose();
    }
  });

  it('the staging sweep leaves a still-draining predecessor\'s in-flight record alone (amendment #7)', () => {
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const livePid = 999_999_991;
    const deadPid = 999_999_990;
    const liveRecordStaging = join(store.sessionsDir, `store-shutdown-checkpoint.json.tmp-${livePid}`);
    const liveDeferredStaging = join(store.sessionsDir, `store-shutdown-deferred.json.tmp-${livePid}`);
    const deadRecordStaging = join(store.sessionsDir, `store-shutdown-checkpoint.json.tmp-${deadPid}`);
    // S5 (amendment #14): the backup-dir half of the live-writer guard — a
    // still-draining predecessor's in-flight copy must not be swept either.
    const backupsDir = join(store.sessionsDir, 'backups');
    mkdirSync(backupsDir, { recursive: true });
    const liveBackupStaging = join(backupsDir, `gru__a.jsonl.2026-11-29T08.bak.tmp-${livePid}`);
    const deadBackupStaging = join(backupsDir, `gru__b.jsonl.2026-11-29T08.bak.tmp-${deadPid}`);
    writeFileSync(liveRecordStaging, '{"in_flight":true}\n', 'utf-8');
    writeFileSync(liveDeferredStaging, '{"in_flight":true}\n', 'utf-8');
    writeFileSync(deadRecordStaging, '{"stale":true}\n', 'utf-8');
    writeFileSync(liveBackupStaging, 'partial-copy\n', 'utf-8');
    writeFileSync(deadBackupStaging, 'partial-copy\n', 'utf-8');
    const probe = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === livePid) return true;
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    try {
      store.runBackup();
      // The live writer's staging files are state in flight: kept untouched.
      expect(readFileSync(liveRecordStaging, 'utf-8')).toBe('{"in_flight":true}\n');
      expect(readFileSync(liveDeferredStaging, 'utf-8')).toBe('{"in_flight":true}\n');
      expect(readFileSync(liveBackupStaging, 'utf-8')).toBe('partial-copy\n');
      // A dead writer's staging file is ordinary sweep fodder.
      expect(existsSync(deadRecordStaging)).toBe(false);
      expect(existsSync(deadBackupStaging)).toBe(false);
    } finally {
      probe.mockRestore();
      store.dispose();
    }
  });

  it('the newest shutdown owns the main record by its claimed generation; an older draining writer stands down and is recorded (amendments #15, #19)', () => {
    const dataDir = tmpDataDir();
    const refusals: string[] = [];
    const older = new SessionStore(dataDir, {
      log: (level, msg) => {
        if (level === 'warn') refusals.push(msg);
      },
    });
    older.writeShutdownCheckpoint({ pending: [] });
    older.recordShutdownStage('chat');
    const newer = new SessionStore(dataDir, { log: () => {} });
    newer.writeShutdownCheckpoint({ pending: [] });
    newer.recordShutdownStage('wave');
    const recordPath = join(older.sessionsDir, 'store-shutdown-checkpoint.json');
    const read = (): { stage: string; generation: number } =>
      JSON.parse(readFileSync(recordPath, 'utf-8')) as { stage: string; generation: number };
    try {
      // The generations are claimed under the coordination lock, never from a
      // clock: the newer writer's is strictly higher even though both stores
      // were constructed in the same millisecond.
      expect(read().generation).toBe(2);
      expect(read().stage).toBe('wave');
      // The older, still-draining writer stands down: refused by name, and the
      // refusal is recorded (never silent). The newer stage survives.
      expect(() => older.recordShutdownStage('pipeline')).toThrow(ShutdownRecordOwnedError);
      expect(refusals).toContain('shutdown record write refused — a newer shutdown owns it');
      expect(read().generation).toBe(2);
      expect(read().stage).toBe('wave');
    } finally {
      older.dispose();
      newer.dispose();
    }
  });


  it('every main-record write takes the shared coordination lock: while another writer holds it, each is refused and the record is untouched (amendment #15)', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const starting = new SessionStore(dataDir, { log: () => {} });
    const crashing = new SessionStore(dataDir, { log: () => {} });
    const recordPath = join(store.sessionsDir, 'store-shutdown-checkpoint.json');
    try {
      store.writeShutdownCheckpoint({ pending: [] });
      const parsed = store.readShutdownRecord();
      if (parsed.state !== 'ok') throw new Error(`expected a readable shutdown record, got ${parsed.state}`);
      const bytes = readFileSync(recordPath, 'utf-8');
      // Without the lock, a check made here could be overtaken before its
      // write landed, and the older writer would win after all.
      withSessionLockCoordination(recordPath, () => {
        expect(() => store.markShutdownRecordReported(process.pid, parsed.record)).toThrow(SessionLockCoordinationError);
        expect(() => store.recordShutdownStage('chat')).toThrow(SessionLockCoordinationError);
        expect(() => store.finishShutdownRecord('complete')).toThrow(SessionLockCoordinationError);
        expect(() => starting.writeShutdownCheckpoint({ pending: [] })).toThrow(SessionLockCoordinationError);
        expect(() => crashing.finishShutdownRecord('fatal', 'boom')).toThrow(SessionLockCoordinationError);
      });
      expect(readFileSync(recordPath, 'utf-8')).toBe(bytes);
    } finally {
      store.dispose();
      starting.dispose();
      crashing.dispose();
    }
  });

  it('a terminal entry that never reached the disk can still be written by a later call; one that did stays first', () => {
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const recordPath = join(store.sessionsDir, 'store-shutdown-checkpoint.json');
    const terminal = (): unknown => {
      const read = store.readShutdownRecord();
      if (read.state !== 'ok') throw new Error(`expected a readable shutdown record, got ${read.state}`);
      return read.record.terminal;
    };
    try {
      store.writeShutdownCheckpoint({ pending: [] });
      // The staged write fails both times: nothing reached the disk.
      mkdirSync(`${recordPath}.tmp-${process.pid}`);
      expect(() => store.finishShutdownRecord('forced')).toThrow(/EISDIR/);
      expect(terminal()).toBeNull();
      rmSync(`${recordPath}.tmp-${process.pid}`, { recursive: true });
      store.finishShutdownRecord('complete');
      expect(terminal()).toMatchObject({ outcome: 'complete' });
      store.finishShutdownRecord('fatal', 'a late failure');
      expect(terminal()).toMatchObject({ outcome: 'complete' });
    } finally {
      store.dispose();
    }
  });

  it('replacing a finished predecessor\'s record is quiet; taking over one with no terminal entry says so', () => {
    const takeovers = (finish: 'complete' | 'failed' | 'forced' | 'fatal' | null): number => {
      const dataDir = tmpDataDir();
      const warned: string[] = [];
      const older = new SessionStore(dataDir, { log: () => {} });
      const newer = new SessionStore(dataDir, { log: (level, msg) => { if (level === 'warn') warned.push(msg); } });
      try {
        older.writeShutdownCheckpoint({ pending: [] });
        older.recordShutdownStage('handle');
        if (finish !== null) older.finishShutdownRecord(finish);
        newer.writeShutdownCheckpoint({ pending: [] });
        newer.recordShutdownStage('chat');
        return warned.filter((msg) => msg === 'shutdown record ownership taken over from an older shutdown').length;
      } finally {
        older.dispose();
        newer.dispose();
      }
    };
    // An ordinary restart replaces a record its writer finished.
    expect(takeovers('complete')).toBe(0);
    expect(takeovers('failed')).toBe(0);
    expect(takeovers('forced')).toBe(0);
    expect(takeovers('fatal')).toBe(0);
    // A writer that may still be going, or never finished, is worth a line.
    expect(takeovers(null)).toBe(1);
  });

  it('the first terminal entry is how the process left: a later one never rewrites it', () => {
    // A forced exit is followed by nothing in production. Where anything does
    // run on (a late completion or a crash), the record keeps the first.
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const terminal = (): unknown => {
      const read = store.readShutdownRecord();
      if (read.state !== 'ok') throw new Error(`expected a readable shutdown record, got ${read.state}`);
      return read.record.terminal;
    };
    try {
      store.writeShutdownCheckpoint({ pending: [] });
      store.recordShutdownStage('wave');
      store.finishShutdownRecord('forced');
      const first = terminal();
      expect(first).toMatchObject({ outcome: 'forced', stage: 'wave' });
      store.finishShutdownRecord('complete');
      store.finishShutdownRecord('fatal', 'a late failure');
      expect(terminal()).toEqual(first);
    } finally {
      store.dispose();
    }
  });

  it('generations, not clocks, order two writers: a stepped-back clock still takes over and an equal generation stands down (amendment #19 / X1)', () => {
    // Only the wall clock is faked. Every stamp below is chosen here, so a
    // rule that compared timestamps could not pass by timing.
    vi.useFakeTimers({ toFake: ['Date'] });
    const dataDir = tmpDataDir();
    const older = new SessionStore(dataDir, { log: () => {} });
    const newer = new SessionStore(dataDir, { log: () => {} });
    const recordPath = join(older.sessionsDir, 'store-shutdown-checkpoint.json');
    const read = (): Record<string, unknown> => JSON.parse(readFileSync(recordPath, 'utf-8')) as Record<string, unknown>;
    try {
      vi.setSystemTime(new Date('2026-11-29T10:00:00.000Z'));
      older.writeShutdownCheckpoint({ pending: [] });
      // The clock steps back an hour before the newer shutdown begins.
      vi.setSystemTime(new Date('2026-11-29T09:00:00.000Z'));
      newer.writeShutdownCheckpoint({ pending: [] });
      expect(read()).toMatchObject({ generation: 2, startedAt: '2026-11-29T09:00:00.000Z' });
      expect(() => older.recordShutdownStage('chat')).toThrow(ShutdownRecordOwnedError);
      expect(read()).toMatchObject({ generation: 2, stage: 'shutdown-begin' });
      // Equal keys: another writer's record at the same generation and the
      // same instant. This writer stands down; the file is left as it was.
      const equal = `${JSON.stringify({ ...read(), bootId: 'equal-generation-writer', stage: 'wave' })}\n`;
      writeFileSync(recordPath, equal, 'utf-8');
      expect(() => newer.recordShutdownStage('pipeline')).toThrow(ShutdownRecordOwnedError);
      expect(readFileSync(recordPath, 'utf-8')).toBe(equal);
    } finally {
      older.dispose();
      newer.dispose();
      vi.useRealTimers();
    }
  });

  it('a failed record write leaves the previous record whole: both files are staged and renamed, never written in place', () => {
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const recordPath = join(store.sessionsDir, 'store-shutdown-checkpoint.json');
    const indexPath = join(store.sessionsDir, 'store-shutdown-deferred.json');
    try {
      store.writeShutdownCheckpoint({ pending: [] });
      const parsed = store.readShutdownRecord();
      if (parsed.state !== 'ok') throw new Error(`expected a readable shutdown record, got ${parsed.state}`);
      store.deferShutdownRecord(parsed.record);
      const record = readFileSync(recordPath, 'utf-8');
      const index = readFileSync(indexPath, 'utf-8');
      // A directory where each staging file goes makes the staged write fail.
      // A write in place would not notice it, and would change the record.
      mkdirSync(`${recordPath}.tmp-${process.pid}`);
      mkdirSync(`${indexPath}.tmp-${process.pid}`);
      expect(() => store.recordShutdownStage('chat')).toThrow(/EISDIR/);
      expect(() => store.deferShutdownRecord({ ...parsed.record, stage: 'chat' })).toThrow(/EISDIR/);
      expect(() => store.markDeferredShutdownRecordReported(parsed.record, process.pid)).toThrow(/EISDIR/);
      expect(readFileSync(recordPath, 'utf-8')).toBe(record);
      expect(readFileSync(indexPath, 'utf-8')).toBe(index);
    } finally {
      store.dispose();
    }
  });

  it('a takeover that cannot carry the replaced record says so and still writes its own', () => {
    const logs: string[] = [];
    const dataDir = tmpDataDir();
    const older = new SessionStore(dataDir, { log: () => {} });
    const newer = new SessionStore(dataDir, { log: (level, msg) => { if (level === 'warn') logs.push(msg); } });
    try {
      older.writeShutdownCheckpoint({ pending: [] });
      older.recordShutdownStage('wave');
      const indexFile = join(older.sessionsDir, 'store-shutdown-deferred.json');
      // Another coordinator holds the carried index for the whole takeover.
      withSessionLockCoordination(indexFile, () => { newer.writeShutdownCheckpoint({ pending: [] }); });
      expect(logs).toContain('the replaced shutdown record could not be carried forward');
      const written = newer.readShutdownRecord();
      expect(written.state === 'ok' ? written.record.bootId : written.state).toBe(newer.ownBootId);
      expect(newer.readDeferredShutdownRecords().state).toBe('missing');
    } finally {
      older.dispose();
      newer.dispose();
    }
  });

  it('the carried index keeps eight predecessors and names the one it drops at the cap (amendment #10 / C3)', () => {
    const logs: { readonly msg: string; readonly fields?: Record<string, unknown> }[] = [];
    const store = new SessionStore(tmpDataDir(), {
      log: (level, msg, fields) => {
        if (level === 'warn') logs.push({ msg, ...(fields !== undefined ? { fields } : {}) });
      },
    });
    const evictions = (): unknown[] => logs
      .filter((line) => line.msg === 'carried-forward shutdown record evicted at the artifact cap')
      .map((line) => line.fields?.['dropped_pid']);
    try {
      for (let pid = 1; pid <= 8; pid += 1) store.deferShutdownRecord(carriedRecord(pid, `predecessor-${String(pid)}`));
      expect(evictions()).toEqual([]);
      store.deferShutdownRecord(carriedRecord(9, 'predecessor-9'));
      const index = store.readDeferredShutdownRecords();
      if (index.state !== 'ok') throw new Error(`expected the carried index, got ${index.state}`);
      expect(index.entries.map((entry) => entry.record.pid)).toEqual([2, 3, 4, 5, 6, 7, 8, 9]);
      expect(evictions()).toEqual([1]);
    } finally {
      store.dispose();
    }
  });

  it('a fresh lock is never reclaimed unless its recorded identity is complete and bound to this host, even with the pid gone', () => {
    // The proof that replaced the 60 s heartbeat gate: take away any part of
    // the recorded identity and the lock stays, without even a pid probe.
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    const file = seedSession(store);
    const lockFile = store.lockFileFor(file);
    const fresh = new Date().toISOString();
    const holder = { host: hostname(), pid: 999_999_988, bootId: 'complete-identity', acquiredAt: fresh, heartbeatAt: fresh };
    const incomplete: { readonly name: string; readonly patch: Record<string, unknown> }[] = [
      { name: 'another host', patch: { host: 'another-host' } },
      { name: 'no host', patch: { host: undefined } },
      { name: 'empty boot id', patch: { bootId: '  ' } },
      { name: 'no boot id', patch: { bootId: undefined } },
      { name: 'pid zero', patch: { pid: 0 } },
      { name: 'pid as text', patch: { pid: '999999988' } },
      { name: 'unreadable heartbeat', patch: { heartbeatAt: 'yesterday' } },
      { name: 'no heartbeat', patch: { heartbeatAt: undefined } },
    ];
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });
    try {
      for (const variant of incomplete) {
        const bytes = JSON.stringify({ ...holder, ...variant.patch });
        writeFileSync(lockFile, bytes, 'utf-8');
        expect(() => store.acquireLock(file), variant.name).toThrow(LockBusyError);
        expect(readFileSync(lockFile, 'utf-8'), variant.name).toBe(bytes);
      }
      expect(probe).not.toHaveBeenCalled();
      // Positive control: the complete identity IS reclaimed.
      writeFileSync(lockFile, JSON.stringify(holder), 'utf-8');
      expect(() => store.acquireLock(file)).not.toThrow();
      expect(probe).toHaveBeenCalledWith(holder.pid, 0);
    } finally {
      probe.mockRestore();
      store.dispose();
    }
  });

  it('the carried-forward index write is serialised: a concurrent deferral refuses loudly and loses no entry (amendment #20 / Y2)', () => {
    const store = new SessionStore(tmpDataDir(), { log: () => {} });
    try {
      store.deferShutdownRecord(carriedRecord(1, 'predecessor-a'));
      const indexFile = join(store.sessionsDir, 'store-shutdown-deferred.json');
      // A second coordinator holding the index lock makes the deferral refuse
      // LOUDLY rather than read a stale copy and rename over the other entry.
      expect(() => withSessionLockCoordination(indexFile, () => {
        store.deferShutdownRecord(carriedRecord(2, 'predecessor-b'));
      })).toThrow(SessionLockCoordinationError);
      const afterRefusal = store.readDeferredShutdownRecords();
      if (afterRefusal.state !== 'ok') throw new Error(`expected the carried index, got ${afterRefusal.state}`);
      expect(afterRefusal.entries.map((entry) => entry.record.bootId)).toEqual(['predecessor-a']);
      // Once the coordinator releases, the deferral reads the CURRENT index:
      // both entries survive.
      store.deferShutdownRecord(carriedRecord(2, 'predecessor-b'));
      const both = store.readDeferredShutdownRecords();
      if (both.state !== 'ok') throw new Error(`expected the carried index, got ${both.state}`);
      expect(both.entries.map((entry) => entry.record.bootId).sort()).toEqual(['predecessor-a', 'predecessor-b']);
    } finally {
      store.dispose();
    }
  });

  it('detects jsonl growth that happened while the service was down', () => {
    const dataDir = tmpDataDir();
    const first = new SessionStore(dataDir);
    const file = seedSession(first);
    first.persistSnapshot(); // what the previous process last saw

    // "Emergency console" writes while the service is down:
    appendFileSync(file, '{"type":"message"}\n', 'utf-8');

    const second = new SessionStore(dataDir);
    const report = second.detectGrowth();
    expect(report.findings.length).toBe(1);
    const finding = report.findings[0]!;
    expect(finding.file).toBe(file);
    expect(finding.grewByBytes).toBeGreaterThan(0);
    expect(finding.previousBytes).toBeLessThan(finding.currentBytes);
  });

  it('reports no growth on a clean boot with unchanged files', () => {
    const dataDir = tmpDataDir();
    const first = new SessionStore(dataDir);
    seedSession(first);
    first.persistSnapshot();
    const second = new SessionStore(dataDir);
    const report = second.detectGrowth();
    expect(report.findings).toEqual([]);
    expect(report.snapshotState).toBe('ok');
  });

  it('detects a TRUNCATED file (shrink) written while down', () => {
    const dataDir = tmpDataDir();
    const first = new SessionStore(dataDir);
    const file = seedSession(first, 'gru', 'line-one\nline-two\nline-three\n');
    first.persistSnapshot();
    writeFileSync(file, 'line-one\n', 'utf-8');
    const report = new SessionStore(dataDir).detectGrowth();
    expect(report.findings.length).toBe(1);
    expect(report.findings[0]!.kind).toBe('shrunk');
    expect(report.findings[0]!.grewByBytes).toBeLessThan(0);
  });

  it('a corrupt snapshot reports state corrupt instead of silently re-baselining', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    seedSession(store);
    store.persistSnapshot();
    writeFileSync(join(dataDir, 'sessions', 'store-state.json'), 'corrupted!', 'utf-8');
    const report = new SessionStore(dataDir).detectGrowth();
    expect(report.snapshotState).toBe('corrupt');
    // The existing file IS still reported (against the empty baseline) —
    // but the corrupt state is what the operator sees first.
    expect(report.findings.length).toBe(1);
  });

  it('treats a new file appearing while down as growth from zero', () => {
    const dataDir = tmpDataDir();
    const first = new SessionStore(dataDir);
    first.persistSnapshot();
    const second = new SessionStore(dataDir);
    seedSession(second);
    const report = second.detectGrowth();
    expect(report.findings.length).toBe(1);
    expect(report.findings[0]!.previousBytes).toBe(0);
  });

  it('backs up tracked files hourly-named and prunes beyond retention', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir, { retention: 2 });
    const file = seedSession(store, 'gru', 'one\n');
    expect(store.runBackup(new Date('2026-09-16T10:20:00Z')).created.length).toBe(1);
    appendFileSync(file, 'two\n', 'utf-8');
    const second = store.runBackup(new Date('2026-09-16T11:20:00Z'));
    appendFileSync(file, 'three\n', 'utf-8');
    const third = store.runBackup(new Date('2026-09-16T12:20:00Z'));
    // retention 2: the third pass prunes the first backup (same source)
    expect(third.pruned.length).toBe(1);
    expect(third.pruned[0]!).toContain('2026-09-16T10');
    // The surviving backups reflect real content at their copy time.
    const eleven = second.created.find((p) => p.includes('T11'))!;
    expect(readFileSync(eleven, 'utf-8')).toBe('one\ntwo\n');
    // Backup passes persist the size snapshot (growth baseline).
    const clean = new SessionStore(dataDir);
    expect(clean.detectGrowth().findings).toEqual([]);
  });

  it('dispose releases held locks and stops timers', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSession(store);
    store.acquireLock(file);
    store.startHourlyBackup();
    store.dispose();
    const fresh = new SessionStore(store.dataDir);
    expect(() => fresh.acquireLock(file)).not.toThrow();
    fresh.releaseLock(file);
  });

  it('dispose keeps releasing every other lock past one whose release meets coordination contention, then reports that failure (#363 S03-2-02)', () => {
    const store = new SessionStore(tmpDataDir());
    const contested = seedSession(store, 'gru');
    const other = seedSession(store, 'minion');
    store.acquireLock(contested);
    store.acquireLock(other);
    const release = store.releaseLock.bind(store);
    const spy = vi.spyOn(store, 'releaseLock').mockImplementation((file: string) => {
      if (file === contested) throw new SessionLockCoordinationError(file, new Error('coordination contention'));
      release(file);
    });
    let thrown: unknown = null;
    try { store.dispose(); } catch (error) { thrown = error; } finally { spy.mockRestore(); }
    expect(thrown).toBeInstanceOf(AggregateError);
    expect((thrown as AggregateError).errors).toEqual([expect.any(SessionLockCoordinationError)]);
    // The contested ownership is preserved; the other lock was still released.
    const fresh = new SessionStore(store.dataDir);
    expect(() => fresh.acquireLock(other)).not.toThrow();
    expect(() => fresh.acquireLock(contested)).toThrow();
    fresh.releaseLock(other);
  });
});

describe('Perkins r1 regressions', () => {
  it('W9: a second pass in the same ISO hour refreshes the slot (freshest wins)', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir, { retention: 5 });
    const file = seedSession(store, 'gru', 'early\n');
    const first = store.runBackup(new Date('2026-09-16T10:05:00Z'));
    appendFileSync(file, 'later\n', 'utf-8');
    const second = store.runBackup(new Date('2026-09-16T10:45:00Z'));
    // Same hour → same slot: no new backup file appears, and its content
    // is the freshest in-slot state.
    expect(second.created.length).toBe(1);
    expect(second.created[0]).toBe(first.created[0]);
    expect(readFileSync(second.created[0]!, 'utf-8')).toBe('early\nlater\n');
    // And the slot is one file, not a second generation.
    expect(backupNames(store)).toHaveLength(1);
    // The refreshed fingerprint is recorded: a further pass in the same hour
    // with no source change skips instead of re-copying.
    const third = store.runBackup(new Date('2026-09-16T10:50:00Z'));
    expect(third.created).toEqual([]);
    expect(third.skipped).toBe(1);
    expect(backupNames(store)).toHaveLength(1);
  });
  it('N28: a session file deleted while down is reported', () => {
    const dataDir = tmpDataDir();
    const first = new SessionStore(dataDir);
    const file = seedSession(first);
    first.persistSnapshot();
    rmSync(file);
    const report = new SessionStore(dataDir).detectGrowth();
    expect(report.findings.length).toBe(1);
    expect(report.findings[0]!.kind).toBe('deleted');
    expect(report.findings[0]!.currentBytes).toBe(0);
  });
});

describe('SessionStore changed-only backup pass', () => {
  it('copies a source on change and skips it on a later unchanged pass', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const first = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    expect(first.created.length).toBe(1);
    expect(first.skipped).toBe(0);

    const second = store.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(second.created).toEqual([]);
    expect(second.skipped).toBe(1);
    expect(backupNames(store)).toHaveLength(1); // no slot for an unchanged source

    appendFileSync(file, 'two\n', 'utf-8');
    const third = store.runBackup(new Date('2026-10-01T12:05:00Z'));
    expect(third.created.length).toBe(1);
    expect(third.created[0]).toContain('2026-10-01T12');
    expect(backupNames(store)).toHaveLength(2);
  });

  it('a second store over the same data dir reads the persisted baseline and copies nothing for unchanged sources', () => {
    const dataDir = tmpDataDir();
    const first = new SessionStore(dataDir);
    const gruFile = seedSource(first, 'gru', 'a.jsonl', 'one\n');
    seedSource(first, 'minion', 'b.jsonl', 'two\n');
    // Cold start: no baseline exists yet, so both sources are copied once.
    expect(first.runBackup(new Date('2026-10-01T10:05:00Z')).created.length).toBe(2);

    // A restart is a fresh store over the same data dir: it must read the
    // persisted baseline instead of re-copying everything.
    const restarted = new SessionStore(dataDir);
    const pass = restarted.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(pass.created).toEqual([]);
    expect(pass.skipped).toBe(2);
    expect(backupNames(restarted)).toHaveLength(2);

    appendFileSync(gruFile, 'more\n', 'utf-8');
    const changed = restarted.runBackup(new Date('2026-10-01T12:05:00Z'));
    expect(changed.created.length).toBe(1);
    expect(changed.skipped).toBe(1);
  });

  it('a missing baseline copies every source once and records a fresh one', () => {
    const store = new SessionStore(tmpDataDir());
    const gruFile = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    seedSource(store, 'minion', 'b.jsonl', 'two\n');
    expect(existsSync(baselinePath(store))).toBe(false);

    const pass = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    expect(pass.created.length).toBe(2);
    expect(pass.skipped).toBe(0);
    const baseline = readBaseline(store);
    expect(baseline.version).toBe(1);
    // Keys are sessions-relative source paths (never absolute machine paths),
    // and the recorded fingerprint is the copied content's size.
    const keys = Object.keys(baseline.sources).sort();
    expect(keys.every((key) => key.endsWith('.jsonl') && !key.startsWith('/'))).toBe(true);
    expect(keys).toHaveLength(2);
    const gruKey = keys.find((key) => key.startsWith('gru/'))!;
    const recorded = baseline.sources[gruKey]!;
    // The recorded shape is fixed: the copied content's fingerprint plus the
    // generation file name the pass verifies on every later skip.
    expect(Object.keys(recorded).sort()).toEqual(['backup', 'ctimeMs', 'mtimeMs', 'size']);
    expect(recorded.size).toBe(statSync(gruFile).size);
    expect(recorded.mtimeMs).toBe(statSync(gruFile).mtimeMs);
    expect(recorded.ctimeMs).toBe(statSync(gruFile).ctimeMs);
    expect(backupNames(store)).toContain(recorded.backup);
  });

  it('a baseline that is not valid JSON copies every source once and rewrites a valid one', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    writeFileSync(baselinePath(store), 'not-json-at-all', 'utf-8');

    const warnings: string[] = [];
    const restarted = new SessionStore(dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const pass = restarted.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(pass.created.length).toBe(1);
    expect(pass.skipped).toBe(0);
    expect(warnings.some((msg) => msg.includes('baseline is corrupt'))).toBe(true);
    const baseline = readBaseline(restarted);
    expect(baseline.version).toBe(1);
    expect(Object.keys(baseline.sources)).toHaveLength(1);
    // The rewritten baseline is trusted again: the next pass copies nothing.
    expect(restarted.runBackup(new Date('2026-10-01T12:05:00Z')).created).toEqual([]);
  });

  it('a malformed entry discards the whole baseline, including its valid sibling entries', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    seedSource(store, 'gru', 'a.jsonl', 'one\n');
    seedSource(store, 'minion', 'b.jsonl', 'two\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    // A would-be valid entry for one source and a malformed entry for the
    // other: half-trusting the file would skip one source, so it must copy
    // both. The keys must match the real sources for this to discriminate.
    const real = readBaseline(store).sources;
    const keys = Object.keys(real);
    expect(keys).toHaveLength(2);
    const [first, second] = keys as [string, string];
    const tampered = { version: 1, sources: { ...real, [first]: { ...real[first]!, size: 'nope' } } };
    writeFileSync(baselinePath(store), JSON.stringify(tampered), 'utf-8');
    expect(second).toBeDefined();

    const pass = new SessionStore(dataDir).runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(pass.created.length).toBe(2);
    expect(pass.skipped).toBe(0);
    const rewritten = readBaseline(store).sources;
    expect(Object.keys(rewritten).sort()).toEqual(keys.sort());
    for (const entry of Object.values(rewritten)) {
      expect(Object.keys(entry).sort()).toEqual(['backup', 'ctimeMs', 'mtimeMs', 'size']);
    }
  });

  it('an unknown baseline version copies every source once and rewrites version 1', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const valid = readBaseline(store);
    writeFileSync(baselinePath(store), JSON.stringify({ ...valid, version: 2 }), 'utf-8');

    const pass = new SessionStore(dataDir).runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(pass.created.length).toBe(1);
    expect(pass.skipped).toBe(0);
    expect(readBaseline(store).version).toBe(1);
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'a baseline the process cannot read takes the cold-start path',
    () => {
      const dataDir = tmpDataDir();
      const store = new SessionStore(dataDir);
      seedSource(store, 'gru', 'a.jsonl', 'one\n');
      store.runBackup(new Date('2026-10-01T10:05:00Z'));
      chmodSync(baselinePath(store), 0o000);

      const warnings: string[] = [];
      const restarted = new SessionStore(dataDir, {
        log: (level, msg) => {
          if (level === 'warn') warnings.push(msg);
        },
      });
      let pass: ReturnType<SessionStore['runBackup']>;
      try {
        pass = restarted.runBackup(new Date('2026-10-01T11:05:00Z'));
      } finally {
        chmodSync(baselinePath(store), 0o600);
      }
      expect(pass.created.length).toBe(1);
      expect(pass.skipped).toBe(0);
      expect(warnings.some((msg) => msg.includes('baseline is corrupt'))).toBe(true);
      expect(Object.keys(readBaseline(restarted).sources)).toHaveLength(1);
    },
  );

  it('one pass performs one tree walk, one stat per source and only flat backup listings', () => {
    const store = new SessionStore(tmpDataDir());
    const files = Array.from({ length: 6 }, (_, index) => seedSource(store, 'gru', `s${index}.jsonl`, `${index}\n`));
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    for (const file of files.slice(0, 2)) appendFileSync(file, 'changed\n', 'utf-8');

    const before = backupNames(store).length;
    const walk = vi.spyOn(store, 'listSessionFiles');
    const scan = vi.spyOn(store, 'scanSessionSources');
    const listing = vi.spyOn(store as unknown as { listBackupGenerations(): unknown }, 'listBackupGenerations');
    const sessionListing = vi.spyOn(store as unknown as { listSessionDirEntries(): unknown }, 'listSessionDirEntries');
    const stat = vi.spyOn(store as unknown as { statSource(file: string): unknown }, 'statSource');
    const generationStat = vi.spyOn(store as unknown as { statGeneration(name: string): unknown }, 'statGeneration');
    const pass = store.runBackup(new Date('2026-10-01T11:05:00Z'));
    // Exactly M copies for M changed sources — observed at the backup
    // DIRECTORY, not just the pass's return value; the rest are skipped.
    expect(backupNames(store).length - before).toBe(2);
    expect(pass.created.length).toBe(2);
    expect(pass.skipped).toBe(4);
    // Cost: one directory walk (it used to walk twice per pass), one scan, two
    // flat backup-dir listings (not tree walks: the pre-copy one feeds the
    // staging sweep, the prune's own runs after the copies), one stat per
    // source and one stat per SKIPPED source's recorded generation.
    expect(walk).toHaveBeenCalledTimes(1);
    expect(scan).toHaveBeenCalledTimes(1);
    expect(listing).toHaveBeenCalledTimes(2);
    expect(sessionListing).toHaveBeenCalledTimes(1); // the staging sweep's flat listing
    expect(stat).toHaveBeenCalledTimes(files.length);
    // The recorded generation of each SKIPPED source is stat'ed once (an
    // unusable snapshot is repaired); changed sources are not.
    expect(generationStat).toHaveBeenCalledTimes(4);
    walk.mockRestore();
    scan.mockRestore();
    listing.mockRestore();
    sessionListing.mockRestore();
    stat.mockRestore();
    generationStat.mockRestore();
  });

  it('re-creates only the missing recorded generation, not the whole backup set', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const sibling = seedSource(store, 'minion', 'b.jsonl', 'two\n');
    const first = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    expect(first.created.length).toBe(2);
    appendFileSync(file, 'more\n', 'utf-8');
    expect(store.runBackup(new Date('2026-10-01T11:05:00Z')).created.length).toBe(1);

    // Only the generation the baseline records for `file` disappears; the
    // older generation of the same source stays and must not be mistaken for
    // the recorded snapshot.
    const recorded = readBaseline(store).sources;
    const fileKey = Object.keys(recorded).find((key) => key.startsWith('gru/'))!;
    const removed = recorded[fileKey]!.backup;
    const older = backupNames(store).find((name) => name.includes('gru__') && name.includes('2026-10-01T10'))!;
    expect(backupNames(store)).toContain(removed);
    rmSync(join(store.sessionsDir, 'backups', removed));

    const warnings: string[] = [];
    const restarted = new SessionStore(dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const pass = restarted.runBackup(new Date('2026-10-01T12:05:00Z'));
    // Exactly the one source whose recorded generation vanished is copied; the
    // untouched sibling is skipped, so this is not a cold-start pass.
    expect(pass.created.length).toBe(1);
    expect(pass.skipped).toBe(1);
    expect(warnings.some((msg) => msg.includes('recorded session backup is missing or unusable'))).toBe(true);
    expect(existsSync(join(restarted.sessionsDir, 'backups', older))).toBe(true);
    const refreshed = backupNames(restarted).filter((name) => name.includes('gru__') && name.includes('2026-10-01T12'));
    expect(refreshed).toHaveLength(1);
    expect(readFileSync(join(restarted.sessionsDir, 'backups', refreshed[0]!), 'utf-8')).toBe('one\nmore\n');
    // Both sources are unchanged again: the next pass skips both.
    expect(restarted.runBackup(new Date('2026-10-01T13:05:00Z')).created).toEqual([]);
    expect(existsSync(sibling)).toBe(true);
  });

  it('copies a same-size rewrite even when the original mtime is restored', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'aaaa\n');
    // A whole-second mtime restores exactly, so the size and mtime a later
    // pass compares are identical to the recorded ones — only the ctime moves.
    const fixedSeconds = 1_790_000_000;
    utimesSync(file, fixedSeconds, fixedSeconds);
    const before = statSync(file);
    expect(before.mtimeMs).toBe(fixedSeconds * 1000);
    store.runBackup(new Date('2026-10-01T10:05:00Z'));

    writeFileSync(file, 'bbbb\n', 'utf-8'); // same length: the size does not move
    utimesSync(file, fixedSeconds, fixedSeconds); // the editor restores the mtime
    expect(statSync(file).size).toBe(before.size);
    expect(statSync(file).mtimeMs).toBe(before.mtimeMs);
    expect(statSync(file).ctimeMs).not.toBe(before.ctimeMs);

    const pass = store.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(pass.created.length).toBe(1);
    expect(readFileSync(pass.created[0]!, 'utf-8')).toBe('bbbb\n');
  });

  it('re-copies a metadata-only change to unchanged content (conservative direction)', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const later = new Date(Date.now() + 5_000);
    utimesSync(file, later, later);
    expect(store.runBackup(new Date('2026-10-01T11:05:00Z')).created.length).toBe(1);
  });
});

describe('SessionStore backup artifacts stay trustworthy', () => {
  it('re-copies when the recorded generation is not a regular file', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const first = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const recorded = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    rmSync(first.created[0]!);
    mkdirSync(join(store.sessionsDir, 'backups', recorded)); // a directory on the recorded name

    const warnings: string[] = [];
    const restarted = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const pass = restarted.runBackup(new Date('2026-10-01T11:05:00Z'));
    // The directory is not a snapshot: the pass re-copies instead of skipping.
    expect(pass.created.length).toBe(1);
    expect(pass.skipped).toBe(0);
    expect(warnings.some((msg) => msg.includes('recorded session backup is missing or unusable'))).toBe(true);
    expect(readFileSync(pass.created[0]!, 'utf-8')).toBe('one\n');
    expect(existsSync(file)).toBe(true);
  });

  it('refuses a baseline whose recorded generation names another source', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const other = seedSource(store, 'minion', 'b.jsonl', 'two\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const baseline = readBaseline(store);
    const keys = Object.keys(baseline.sources);
    const gruKey = keys.find((key) => key.startsWith('gru/'))!;
    const minionKey = keys.find((key) => key.startsWith('minion/'))!;
    // Point the gru entry at the minion's existing generation: name existence
    // alone must not satisfy it.
    const tampered = {
      version: 1,
      sources: { ...baseline.sources, [gruKey]: { ...baseline.sources[gruKey]!, backup: baseline.sources[minionKey]!.backup } },
    };
    writeFileSync(baselinePath(store), JSON.stringify(tampered), 'utf-8');

    const pass = new SessionStore(dataDir).runBackup(new Date('2026-10-01T11:05:00Z'));
    // Whole baseline discarded: both sources are copied once.
    expect(pass.created.length).toBe(2);
    expect(pass.skipped).toBe(0);
    expect(existsSync(other)).toBe(true);
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'a failed same-hour refresh leaves the recorded generation intact',
    () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const first = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    expect(first.created.length).toBe(1);
    const recorded = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    const recordedPath = join(store.sessionsDir, 'backups', recorded);

    appendFileSync(file, 'two\n', 'utf-8');
    chmodSync(file, 0o000); // the copy cannot read the source
    const warnings: string[] = [];
    const logging = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    let pass: ReturnType<SessionStore['runBackup']> | null = null;
    try {
      pass = logging.runBackup(new Date('2026-10-01T10:35:00Z')); // same ISO hour: same slot
    } finally {
      chmodSync(file, 0o600);
    }
    expect(pass?.created ?? []).toEqual([]);
    expect(warnings.some((msg) => /session backup (copy|rename) failed/u.test(msg))).toBe(true);
    // The staging+rename copy must not have truncated the recorded generation.
    expect(readFileSync(recordedPath, 'utf-8')).toBe('one\n');
    expect(existsSync(file)).toBe(true);
    },
  );

  it('a failed copy into a new slot keeps the previous recorded entry', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const first = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const recorded = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    appendFileSync(file, 'two\n', 'utf-8');
    // An obstruction on the NEW slot makes the copy fail.
    mkdirSync(join(store.sessionsDir, 'backups', `${relativeKey(store, file)}.2026-10-01T11.bak`));

    const failed = store.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(failed.created).toEqual([]);
    // The record still names the generation that exists (not the intended,
    // absent one), so a restore keyed on the baseline works.
    const entry = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!;
    expect(entry.backup).toBe(recorded);
    expect(existsSync(first.created[0]!)).toBe(true);
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'a failed same-slot refresh of a shrunk source retries instead of keeping stale bytes',
    () => {
      const store = new SessionStore(tmpDataDir());
      const file = seedSource(store, 'gru', 'a.jsonl', 'aaaaaaaa\n');
      store.runBackup(new Date('2026-10-01T10:05:00Z'));
      const recorded = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
      const recordedPath = join(store.sessionsDir, 'backups', recorded);

      // The source shrinks and its fingerprint changes, but the same-hour
      // refresh cannot read it: the slot keeps the OLD (larger) bytes.
      writeFileSync(file, 'bbbb\n', 'utf-8');
      chmodSync(file, 0o000);
      const warnings: string[] = [];
      const logging = new SessionStore(store.dataDir, {
        log: (level, msg) => {
          if (level === 'warn') warnings.push(msg);
        },
      });
      let failed: ReturnType<SessionStore['runBackup']> | null = null;
      try {
        failed = logging.runBackup(new Date('2026-10-01T10:35:00Z'));
      } finally {
        chmodSync(file, 0o600);
      }
      expect(failed?.created ?? []).toEqual([]);
      expect(warnings.some((msg) => /session backup (copy|rename) failed/u.test(msg))).toBe(true);
      // The pre-copy record keeps the OLD fingerprint, so the next pass sees
      // the changed source and copies instead of trusting the stale slot.
      expect(readFileSync(recordedPath, 'utf-8')).toBe('aaaaaaaa\n');
      const retried = store.runBackup(new Date('2026-10-01T11:05:00Z'));
      expect(retried.created.length).toBe(1);
      expect(readFileSync(retried.created[0]!, 'utf-8')).toBe('bbbb\n');
    },
  );

  it('a failure after the staging copy cannot truncate the recorded generation', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'aaaaaaaa\n');
    const first = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const recorded = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    const recordedPath = join(store.sessionsDir, 'backups', recorded);

    // Obstruct the STAGING path (this process's pid), not the destination: a
    // direct copy would have truncated the recorded generation by now.
    appendFileSync(file, 'bbbbbbbb\n', 'utf-8');
    const stagingObstruction = join(store.sessionsDir, 'backups', `${recorded}.tmp-${process.pid}`);
    mkdirSync(stagingObstruction);

    const pass = store.runBackup(new Date('2026-10-01T10:35:00Z')); // same ISO hour: same slot
    expect(pass.created).toEqual([]);
    expect(readFileSync(recordedPath, 'utf-8')).toBe('aaaaaaaa\n');
    rmSync(stagingObstruction, { recursive: true, force: true });
    expect(existsSync(first.created[0]!)).toBe(true);
  });

  it('defers a pass that cannot record its intentions', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const savedBaseline = readFileSync(baselinePath(store), 'utf-8');
    const before = backupNames(store);

    // The pre-copy record cannot be written: no copy and no prune may happen.
    mkdirSync(join(store.sessionsDir, 'backup-baseline.json.pending'));
    appendFileSync(file, 'two\n', 'utf-8');
    const warnings: string[] = [];
    const logging = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const deferred = logging.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(deferred.created).toEqual([]);
    expect(deferred.pruned).toEqual([]);
    expect(warnings.some((msg) => msg.includes('copies are deferred'))).toBe(true);
    expect(backupNames(store)).toEqual(before);
    expect(readFileSync(baselinePath(store), 'utf-8')).toBe(savedBaseline);

    rmSync(join(store.sessionsDir, 'backup-baseline.json.pending'), { recursive: true, force: true });
    const retried = store.runBackup(new Date('2026-10-01T12:05:00Z'));
    expect(retried.created.length).toBe(1);
  });

  it('does not abort a pass when the baseline target cannot be replaced', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    rmSync(baselinePath(store));
    mkdirSync(baselinePath(store)); // a directory where the baseline file belongs

    const warnings: string[] = [];
    const restarted = new SessionStore(dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    let thrown: unknown = null;
    let pass: ReturnType<SessionStore['runBackup']> | null = null;
    try {
      pass = restarted.runBackup(new Date('2026-10-01T11:05:00Z'));
    } catch (error) {
      thrown = error;
    }
    // The boot pass is unguarded: an un-replaceable baseline must be a warn,
    // never a refused startup.
    expect(thrown).toBeNull();
    expect(warnings.some((msg) => msg.includes('baseline could not be published'))).toBe(true);
    expect(pass?.created.length ?? 0).toBe(1); // the copy itself happened
    // The pending record survives the failed publish and is preferred next.
    expect(existsSync(join(store.sessionsDir, 'backup-baseline.json.pending'))).toBe(true);
    rmSync(baselinePath(store), { recursive: true, force: true });
    const published = restarted.runBackup(new Date('2026-10-01T12:05:00Z'));
    expect(published.created).toEqual([]); // unchanged since the pending record's copy
    expect(existsSync(join(store.sessionsDir, 'backup-baseline.json.pending'))).toBe(false);
    expect(Object.keys(readBaseline(restarted).sources)).toHaveLength(1);
  });

  it('does not publish the pre-copy record over the final baseline when the post-copy record cannot be written', () => {
    const warnings: string[] = [];
    const store = new SessionStore(tmpDataDir(), {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const file = seedSource(store, 'gru', 'gone.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z')); // the first generation, recorded and published
    const landed = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    expect(existsSync(join(store.sessionsDir, 'backups', landed))).toBe(true);
    appendFileSync(file, 'two\n', 'utf-8');
    // The copy into the NEW slot fails (staging obstruction) and so does the
    // post-copy baseline write (the second write of the pass): the pre-copy
    // record then names a generation that was never written.
    const intended = `${relativeKey(store, file)}.2026-10-01T11.bak`;
    const obstruction = join(store.sessionsDir, 'backups', `${intended}.tmp-${process.pid}`);
    mkdirSync(obstruction);
    type BaselineWriter = { writeBaseline(sources: object, path: string): void };
    const realWrite = (store as unknown as BaselineWriter).writeBaseline.bind(store);
    const write = vi.spyOn(store as unknown as BaselineWriter, 'writeBaseline');
    let writes = 0;
    write.mockImplementation((sources, path) => {
      writes += 1;
      if (writes === 2) throw new Error('ENOSPC: no space left on device');
      realWrite(sources, path);
    });
    const failed = store.runBackup(new Date('2026-10-01T11:05:00Z'));
    write.mockRestore();
    expect(writes).toBe(2);
    expect(failed.created).toEqual([]);
    expect(failed.pruned).toEqual([]);
    expect(warnings.some((msg) => msg.includes('could not be rewritten after the copies'))).toBe(true);
    // The final baseline still names the generation that exists.
    expect(Object.values(readBaseline(store).sources).map((entry) => entry.backup)).toEqual([landed]);

    // And that protection matters: with the source gone and a stale
    // later-named generation (a backwards clock step) the newest-name floor
    // protects only the stale one, so the last landed copy survives only
    // because the record still names it.
    rmSync(obstruction, { recursive: true, force: true });
    rmSync(file);
    const stale = join(store.sessionsDir, 'backups', `${relativeKey(store, file)}.2026-10-03T10.bak`);
    writeFileSync(stale, 'stale\n', 'utf-8');
    store.runBackup(new Date('2026-10-20T10:05:00Z')); // every generation is over-age
    expect(readFileSync(join(store.sessionsDir, 'backups', landed), 'utf-8')).toBe('one\n');
    expect(existsSync(stale)).toBe(true);
  });

  it('keeps the last copy when a pass cannot publish its baseline and the source then vanishes', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'gone.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z')); // G1 recorded
    appendFileSync(file, 'two\n', 'utf-8');
    store.runBackup(new Date('2026-10-03T10:05:00Z')); // G3 recorded (newest name)
    appendFileSync(file, 'three\n', 'utf-8');
    // The final baseline cannot be replaced, so this pass's copy (stamped
    // BEFORE the recorded name after a backwards clock) is only in the
    // pending record until it can be published.
    rmSync(baselinePath(store));
    mkdirSync(baselinePath(store));
    const last = store.runBackup(new Date('2026-10-02T10:05:00Z'));
    expect(last.created.length).toBe(1);
    expect(existsSync(join(store.sessionsDir, 'backup-baseline.json.pending'))).toBe(true);
    rmSync(file);

    // Every generation is over-age; the pending record names the actual last
    // copy, so it survives even though it sorts before a stale generation.
    const overAge = store.runBackup(new Date('2026-10-20T10:05:00Z'));
    expect(overAge.created).toEqual([]);
    expect(existsSync(last.created[0]!)).toBe(true);
    expect(readFileSync(last.created[0]!, 'utf-8')).toBe('one\ntwo\nthree\n');
  });
});

describe('SessionStore backup pass diagnostics', () => {
  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'warns when a session subdirectory cannot be listed, and still backs up the rest',
    () => {
      const store = new SessionStore(tmpDataDir());
      seedSource(store, 'gru', 'a.jsonl', 'one\n');
      const blocked = join(store.sessionsDir, 'minion');
      mkdirSync(blocked, { recursive: true });
      writeFileSync(join(blocked, 'b.jsonl'), 'two\n', 'utf-8');
      chmodSync(blocked, 0o000);

      const warnings: string[] = [];
      const logging = new SessionStore(store.dataDir, {
        log: (level, msg) => {
          if (level === 'warn') warnings.push(msg);
        },
      });
      let thrown: unknown = null;
      let pass: ReturnType<SessionStore['runBackup']> | null = null;
      try {
        pass = logging.runBackup(new Date('2026-10-01T10:05:00Z'));
      } catch (error) {
        thrown = error;
      } finally {
        chmodSync(blocked, 0o700);
      }
      // A subtree that cannot be listed must be named, never silently
      // dropped from the copy decision and the size snapshot.
      expect(thrown).toBeNull();
      expect(warnings.some((msg) => msg.includes('subtree is left out'))).toBe(true);
      expect(pass?.created.length ?? 0).toBe(1); // the readable source is still backed up
    },
  );
});

describe('SessionStore backup artifact integrity', () => {
  it('re-copies when the recorded generation is truncated', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const recorded = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    const recordedPath = join(store.sessionsDir, 'backups', recorded);
    writeFileSync(recordedPath, '', 'utf-8'); // a present but unusable snapshot

    const warnings: string[] = [];
    const restarted = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const pass = restarted.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(pass.created.length).toBe(1);
    expect(pass.skipped).toBe(0);
    expect(warnings.some((msg) => msg.includes('missing or unusable'))).toBe(true);
    expect(readFileSync(pass.created[0]!, 'utf-8')).toBe('one\n');
    expect(existsSync(file)).toBe(true);
  });

  it('sweeps staging files a hard stop left behind', () => {
    const store = new SessionStore(tmpDataDir());
    seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const staleBackupStaging = join(store.sessionsDir, 'backups', 'gru__a.jsonl.2026-10-01T10.bak.tmp-999999');
    const staleBaselineStaging = join(store.sessionsDir, 'backup-baseline.json.pending.tmp-999999');
    const staleStateStaging = join(store.sessionsDir, 'store-state.json.tmp-999999');
    const staleCheckpointStaging = join(store.sessionsDir, 'store-shutdown-checkpoint.json.tmp-999999');
    for (const path of [staleBackupStaging, staleBaselineStaging, staleStateStaging, staleCheckpointStaging]) {
      writeFileSync(path, 'partial', 'utf-8');
    }
    // A hand-made copy that merely starts with a staging prefix is an
    // operator's file, not this process's staging: the sweep must not touch it.
    const handMade = join(store.sessionsDir, 'store-state.json.tmp-before-upgrade');
    writeFileSync(handMade, 'kept', 'utf-8');

    store.runBackup(new Date('2026-10-01T11:05:00Z'));
    // A crashed copy or write must not accumulate in the backup dir or the
    // sessions dir.
    for (const path of [staleBackupStaging, staleBaselineStaging, staleStateStaging, staleCheckpointStaging]) {
      expect(existsSync(path)).toBe(false);
    }
    expect(existsSync(handMade)).toBe(true);
    expect(readFileSync(handMade, 'utf-8')).toBe('kept');
    expect(backupNames(store)).toHaveLength(1);
  });

  it('a generation stat is taken only for a skipped source', () => {
    const store = new SessionStore(tmpDataDir());
    seedSource(store, 'gru', 'a.jsonl', 'one\n');
    seedSource(store, 'minion', 'b.jsonl', 'two\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));

    const generationStat = vi.spyOn(store as unknown as { statGeneration(name: string): unknown }, 'statGeneration');
    const pass = store.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(pass.skipped).toBe(2);
    expect(generationStat).toHaveBeenCalledTimes(2);
    generationStat.mockRestore();
  });
});

describe('SessionStore prune liveness', () => {
  it('does not count-prune a source deleted between the scan and the prune', () => {
    const store = new SessionStore(tmpDataDir(), { retention: 2 });
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(file, 'two\n', 'utf-8');
    store.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(backupNames(store)).toHaveLength(2);

    // The source changes, the pass copies it, and then the transcript is
    // deleted BEFORE the prune's own listing: the count rule must see a gone
    // source (a dead source keeps its recent generations) rather than the
    // scan-time liveness.
    appendFileSync(file, 'three\n', 'utf-8');
    // Capture the REAL bound method before spying: `getMockImplementation()`
    // is undefined for a fresh spy, so relying on it would replace the
    // listing with an empty set and make this pin vacuous.
    const realListing = (store as unknown as { listBackupGenerations(): ReadonlySet<string> }).listBackupGenerations.bind(store);
    const listing = vi.spyOn(store as unknown as { listBackupGenerations(): unknown }, 'listBackupGenerations');
    let calls = 0;
    let removed = false;
    listing.mockImplementation(() => {
      calls += 1;
      if (calls === 2) {
        rmSync(file);
        removed = true;
      }
      return realListing();
    });
    const pass = store.runBackup(new Date('2026-10-01T12:05:00Z'));
    listing.mockRestore();
    expect(removed).toBe(true);
    expect(pass.created.length).toBe(1);
    expect(pass.pruned).toEqual([]);
    expect(backupNames(store)).toHaveLength(3);
  });
});

describe('SessionStore baseline recovery', () => {
  it('prefers the final baseline entry whose generation exists over intent-only pending entries', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const finalText = readFileSync(baselinePath(store), 'utf-8');
    // A pending record written before a copy that never landed: it names a
    // generation that does not exist.
    const pending = {
      version: 1,
      sources: {
        ...readBaseline(store).sources,
        ...Object.fromEntries(
          Object.keys(readBaseline(store).sources).map((key) => [
            key,
            { size: 4, mtimeMs: 1, ctimeMs: 1, backup: `${relativeKey(store, file)}.2026-10-01T11.bak` },
          ]),
        ),
      },
    };
    writeFileSync(join(store.sessionsDir, 'backup-baseline.json.pending'), JSON.stringify(pending), 'utf-8');
    writeFileSync(baselinePath(store), finalText, 'utf-8');

    // The next pass must use the entry whose generation exists: the source is
    // unchanged, so it skips rather than copying against the phantom name.
    const pass = store.runBackup(new Date('2026-10-01T12:05:00Z'));
    expect(pass.created).toEqual([]);
    expect(pass.skipped).toBe(1);
    const entry = Object.values(readBaseline(store).sources)[0]!;
    expect(existsSync(join(store.sessionsDir, 'backups', entry.backup))).toBe(true);
  });

  it('prefers the final entry when the pending entry names an unusable generation', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const key = Object.keys(readBaseline(store).sources)[0]!;
    const recorded = readBaseline(store).sources[key]!.backup;
    const stat = statSync(file);
    // The pending entry carries the source's CURRENT fingerprint but names a
    // generation that exists only as a directory: unusable, not absent.
    const pendingName = `${relativeKey(store, file)}.2026-10-01T11.bak`;
    mkdirSync(join(store.sessionsDir, 'backups', pendingName));
    writeFileSync(
      join(store.sessionsDir, 'backup-baseline.json.pending'),
      JSON.stringify({
        version: 1,
        sources: { [key]: { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, backup: pendingName } },
      }),
      'utf-8',
    );

    const pass = store.runBackup(new Date('2026-10-01T12:05:00Z'));
    // The final baseline's usable entry wins: the unchanged source is
    // skipped instead of repaired against the unusable pending name.
    expect(pass.created).toEqual([]);
    expect(pass.skipped).toBe(1);
    expect(readBaseline(store).sources[key]!.backup).toBe(recorded);
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    're-copies when the recorded generation cannot be read',
    () => {
      const store = new SessionStore(tmpDataDir());
      const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
      store.runBackup(new Date('2026-10-01T10:05:00Z'));
      const recorded = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
      const recordedPath = join(store.sessionsDir, 'backups', recorded);
      chmodSync(recordedPath, 0o000);

      const warnings: string[] = [];
      const restarted = new SessionStore(store.dataDir, {
        log: (level, msg) => {
          if (level === 'warn') warnings.push(msg);
        },
      });
      let pass: ReturnType<SessionStore['runBackup']> | null = null;
      try {
        pass = restarted.runBackup(new Date('2026-10-01T11:05:00Z'));
      } finally {
        chmodSync(recordedPath, 0o600);
      }
      // An unreadable snapshot is not a snapshot: repair it (and say so).
      expect(pass?.created.length ?? 0).toBe(1);
      expect(pass?.skipped ?? -1).toBe(0);
      expect(warnings.some((msg) => msg.includes('missing or unusable'))).toBe(true);
      expect(existsSync(file)).toBe(true);
    },
  );
});

describe('SessionStore interrupted-pass recovery', () => {
  it('does not trust a pre-existing same-hour slot after a failed cold-start copy', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    const file = seedSource(store, 'gru', 'a.jsonl', 'aaaaaaaa\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z')); // writes the 10-slot generation
    // Simulate an upgrade/corrupt-baseline pass in the same hour: no baseline
    // at all, the 10-slot generation still there, and the copy fails.
    rmSync(baselinePath(store));
    writeFileSync(file, 'bbbb\n', 'utf-8');
    const stagingObstruction = join(
      store.sessionsDir,
      'backups',
      `${relativeKey(store, file)}.2026-10-01T10.bak.tmp-${process.pid}`,
    );
    mkdirSync(stagingObstruction);
    const failed = store.runBackup(new Date('2026-10-01T10:35:00Z'));
    expect(failed.created).toEqual([]);
    rmSync(stagingObstruction, { recursive: true, force: true });
    // The next pass must copy the changed content instead of skipping the
    // stale 10-slot generation the pre-copy record must not have adopted.
    const retried = store.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(retried.created.length).toBe(1);
    expect(readFileSync(retried.created[0]!, 'utf-8')).toBe('bbbb\n');
  });

  it('promotes a complete staged copy the interrupted rename left behind', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(file, 'two\n', 'utf-8');
    // A complete staged copy of the next generation, as an interrupted rename
    // would leave it, plus the matching pre-copy record.
    const generation = `${relativeKey(store, file)}.2026-10-01T11.bak`;
    const staging = join(store.sessionsDir, 'backups', `${generation}.tmp-${process.pid}`);
    writeFileSync(staging, 'one\ntwo\n', 'utf-8');
    const baseline = readBaseline(store);
    const key = Object.keys(baseline.sources)[0]!;
    writeFileSync(
      join(store.sessionsDir, 'backup-baseline.json.pending'),
      JSON.stringify({
        version: 1,
        sources: { [key]: { size: Buffer.byteLength('one\ntwo\n'), mtimeMs: 1, ctimeMs: 1, backup: generation } },
      }),
      'utf-8',
    );
    rmSync(file); // the source is gone before the next pass

    store.runBackup(new Date('2026-10-01T12:05:00Z'));
    const promoted = join(store.sessionsDir, 'backups', generation);
    expect(existsSync(promoted)).toBe(true);
    expect(readFileSync(promoted, 'utf-8')).toBe('one\ntwo\n');
    expect(existsSync(staging)).toBe(false);
  });
});

describe('SessionStore staged-copy recovery', () => {
  it('promotes a complete staged copy over a present-but-truncated generation', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const generation = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    const recordedPath = join(store.sessionsDir, 'backups', generation);
    writeFileSync(recordedPath, '', 'utf-8'); // present but short
    const staging = join(store.sessionsDir, 'backups', `${generation}.tmp-${process.pid}`);
    writeFileSync(staging, 'one\n', 'utf-8'); // a complete staged copy
    rmSync(file);

    store.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(readFileSync(recordedPath, 'utf-8')).toBe('one\n');
    expect(existsSync(staging)).toBe(false);
  });

  it('promotes a complete staged copy holding newer bytes over a usable same-slot generation', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'aaaa\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const generation = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    const recordedPath = join(store.sessionsDir, 'backups', generation);
    // What a same-slot refresh leaves when its rename fails: the destination
    // still holds the recorded (older) bytes, and the staged copy holds the
    // newer ones. The record still names the older fingerprint.
    const staging = join(store.sessionsDir, 'backups', `${generation}.tmp-${process.pid}`);
    writeFileSync(staging, 'aaaa\nbbbb\n', 'utf-8');
    rmSync(file); // the only other copy of the newest bytes is gone

    store.runBackup(new Date('2026-10-01T10:35:00Z'));
    expect(readFileSync(recordedPath, 'utf-8')).toBe('aaaa\nbbbb\n');
    expect(existsSync(staging)).toBe(false);
  });

  it('deletes a staged copy that holds no more than the usable generation it would replace', () => {
    const store = new SessionStore(tmpDataDir());
    seedSource(store, 'gru', 'a.jsonl', 'aaaa\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const generation = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    const recordedPath = join(store.sessionsDir, 'backups', generation);
    const shorter = join(store.sessionsDir, 'backups', `${generation}.tmp-${process.pid}`);
    writeFileSync(shorter, 'aa', 'utf-8'); // a partial leftover

    store.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(readFileSync(recordedPath, 'utf-8')).toBe('aaaa\n');
    expect(existsSync(shorter)).toBe(false);
  });

  it('keeps a complete staged copy when the rename fails, and captures the bytes next pass', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(file, 'two\n', 'utf-8');
    const generation = `${relativeKey(store, file)}.2026-10-01T11.bak`;
    // A non-empty directory on the destination name makes the rename fail
    // after the copy has been staged.
    const obstruction = join(store.sessionsDir, 'backups', generation);
    mkdirSync(obstruction);
    writeFileSync(join(obstruction, 'keep'), 'x', 'utf-8');

    const warnings: string[] = [];
    const logging = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const failed = logging.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(failed.created).toEqual([]);
    expect(warnings.some((msg) => msg.includes('staged copy is kept for recovery'))).toBe(true);
    const staging = join(store.sessionsDir, 'backups', `${generation}.tmp-${process.pid}`);
    expect(existsSync(staging)).toBe(true);

    rmSync(obstruction, { recursive: true, force: true });
    const retried = store.runBackup(new Date('2026-10-01T12:05:00Z'));
    // The bytes are captured on the retry (the staging copy itself is covered
    // by the interrupted-rename test above).
    expect(retried.created.length).toBe(1);
    expect(readFileSync(retried.created[0]!, 'utf-8')).toBe('one\ntwo\n');
  });
});

describe('SessionStore backup pass preservation', () => {
  it('never modifies or removes a live session file', () => {
    const store = new SessionStore(tmpDataDir());
    const changed = seedSource(store, 'gru', 'changed.jsonl', 'one\n');
    const unchanged = seedSource(store, 'minion', 'unchanged.jsonl', 'two\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(changed, 'more\n', 'utf-8');

    const before = [changed, unchanged].map((file) => ({ file, bytes: readFileSync(file), stat: statSync(file) }));
    // Whatever the pass copies (both sources before changed-only copies, one
    // after), it must never write to or remove a live session file.
    store.runBackup(new Date('2026-10-01T11:05:00Z'));
    for (const snapshot of before) {
      expect(existsSync(snapshot.file)).toBe(true);
      expect(readFileSync(snapshot.file)).toEqual(snapshot.bytes);
      expect(statSync(snapshot.file).size).toBe(snapshot.stat.size);
      expect(statSync(snapshot.file).mtimeMs).toBe(snapshot.stat.mtimeMs);
    }
  });

  it('still writes the bare size snapshot growth detection reads', () => {
    const dataDir = tmpDataDir();
    const store = new SessionStore(dataDir);
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));

    const snapshot = JSON.parse(readFileSync(join(dataDir, 'sessions', 'store-state.json'), 'utf-8')) as Record<string, number>;
    // A bare size map keyed by session file — the new baseline is a separate
    // file precisely so this shape (and growth detection's input) is untouched.
    expect(Object.keys(snapshot)).toEqual([file]);
    expect(snapshot[file]).toBe(statSync(file).size);
    expect(new SessionStore(dataDir).detectGrowth().findings).toEqual([]);
  });

  it('writes the size snapshot once per pass, with or without copies', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const snapshot = vi.spyOn(
      store as unknown as { persistSnapshotFromSources(sources: readonly unknown[]): void },
      'persistSnapshotFromSources',
    );
    store.runBackup(new Date('2026-10-01T10:05:00Z')); // copies the source
    expect(snapshot).toHaveBeenCalledTimes(1);
    snapshot.mockClear();
    store.runBackup(new Date('2026-10-01T11:05:00Z')); // nothing changed
    expect(snapshot).toHaveBeenCalledTimes(1);
    snapshot.mockClear();
    appendFileSync(file, 'two\n', 'utf-8');
    // A pass that cannot record its intentions defers its copies but still
    // writes the snapshot, once.
    mkdirSync(join(store.sessionsDir, 'backup-baseline.json.pending'));
    store.runBackup(new Date('2026-10-01T12:05:00Z'));
    expect(snapshot).toHaveBeenCalledTimes(1);
    snapshot.mockRestore();
  });
});

describe('SessionStore backup prune safety', () => {
  it('age-prunes an over-age generation even below the retention count', () => {
    const store = new SessionStore(tmpDataDir(), { retention: 24, backupMaxAgeMs: 7 * DAY_MS });
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const first = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(file, 'two\n', 'utf-8');
    const second = store.runBackup(new Date('2026-10-10T10:05:00Z')); // nine days later

    expect(second.created.length).toBe(1);
    expect(second.pruned).toEqual([first.created[0]]);
    expect(backupNames(store)).toEqual([second.created[0]!.split('/').pop()!]);
  });

  it('never deletes the newest generation of a live source, however old it is', () => {
    const store = new SessionStore(tmpDataDir(), { backupMaxAgeMs: 7 * DAY_MS });
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const only = store.runBackup(new Date('2026-10-01T10:05:00Z')); // no baseline yet: copied once
    expect(existsSync(file)).toBe(true);

    // A month later the source is still live but unchanged: its single
    // generation is over-age, and it is that source's last snapshot.
    const later = store.runBackup(new Date('2026-11-01T10:05:00Z'));
    expect(later.created).toEqual([]);
    expect(later.pruned).toEqual([]);
    expect(backupNames(store)).toEqual([only.created[0]!.split('/').pop()!]);
  });

  it('a dead source keeps exactly its newest backup while older generations are age-pruned', () => {
    const store = new SessionStore(tmpDataDir(), { backupMaxAgeMs: 7 * DAY_MS });
    const file = seedSource(store, 'gru', 'gone.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(file, 'two\n', 'utf-8');
    store.runBackup(new Date('2026-10-01T12:05:00Z'));
    appendFileSync(file, 'three\n', 'utf-8');
    const third = store.runBackup(new Date('2026-10-01T14:05:00Z'));
    expect(backupNames(store)).toHaveLength(3);

    rmSync(file); // the live session file is gone
    const pass = store.runBackup(new Date('2026-11-01T10:05:00Z'));
    expect(pass.created).toEqual([]);
    expect(pass.pruned).toHaveLength(2);
    expect(backupNames(store)).toEqual([third.created[0]!.split('/').pop()!]);
    // Its recorded entry stays, naming the backup that is its last snapshot.
    const entries = Object.entries(readBaseline(store).sources);
    expect(entries).toHaveLength(1);
    expect(entries[0]![1].backup).toBe(third.created[0]!.split('/').pop()!);
  });

  it('a dead source keeps the copy it actually wrote last, even when the clock steps back', () => {
    const store = new SessionStore(tmpDataDir(), { backupMaxAgeMs: 7 * DAY_MS });
    const file = seedSource(store, 'gru', 'gone.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z')); // generation stamped 10-01T10
    appendFileSync(file, 'two\n', 'utf-8');
    store.runBackup(new Date('2026-10-03T10:05:00Z')); // newer name, older content
    appendFileSync(file, 'three\n', 'utf-8');
    const last = store.runBackup(new Date('2026-10-02T10:05:00Z')); // clock stepped back: the ACTUAL last copy
    expect(last.created.length).toBe(1);
    expect(existsSync(file)).toBe(true);
    rmSync(file); // now the source is gone

    // Every generation is over-age. The pass cannot tell which of the two
    // candidates (the recorded generation, the newest name) holds the last
    // bytes after a clock step, so both survive; only the older one ages out.
    const pruned = store.runBackup(new Date('2026-10-20T10:05:00Z'));
    expect(pruned.created).toEqual([]);
    expect(existsSync(last.created[0]!)).toBe(true);
    expect(readFileSync(last.created[0]!, 'utf-8')).toBe('one\ntwo\nthree\n');
    expect(backupNames(store)).toHaveLength(2);
    expect(backupNames(store)).toContain(last.created[0]!.split('/').pop()!);
  });

  it('keeps the newest generation of a source the baseline does not know', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(file, 'two\n', 'utf-8');
    store.runBackup(new Date('2026-10-01T11:05:00Z'));
    rmSync(file);
    // The upgrade / corrupt-baseline shape: generations exist, but no
    // recorded entry tells the prune which one to keep.
    rmSync(baselinePath(store));

    const pass = store.runBackup(new Date('2026-11-01T10:05:00Z'));
    expect(pass.created).toEqual([]);
    expect(pass.pruned).toHaveLength(1); // the older slot ages out
    const survivors = backupNames(store);
    expect(survivors).toHaveLength(1);
    expect(survivors[0]).toContain('2026-10-01T11');
  });

  it('keeps a completed copy the baseline never recorded, after the source is gone', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const savedBaseline = readFileSync(baselinePath(store), 'utf-8');
    appendFileSync(file, 'two\n', 'utf-8');
    // A pass copies to a new slot but cannot persist the baseline (the state a
    // hard stop between the copy and the baseline write leaves behind).
    rmSync(baselinePath(store));
    mkdirSync(baselinePath(store));
    const warnings: string[] = [];
    const failing = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const copied = failing.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(copied.created.length).toBe(1);
    expect(warnings.some((msg) => msg.includes('baseline could not be published'))).toBe(true);

    // Remove every record the copy could be named by (the pending record
    // survived the failed publish), so the final pass has no record of it;
    // the unrecorded copy must then survive on the newest-name floor alone.
    rmSync(baselinePath(store), { recursive: true, force: true });
    rmSync(join(store.sessionsDir, 'backup-baseline.json.pending'), { force: true });
    expect(savedBaseline.length).toBeGreaterThan(0);
    rmSync(file);
    const overAge = store.runBackup(new Date('2026-11-01T10:05:00Z'));
    expect(overAge.created).toEqual([]);
    expect(existsSync(copied.created[0]!)).toBe(true);
    expect(readFileSync(copied.created[0]!, 'utf-8')).toBe('one\ntwo\n');
  });

  it('a dead source keeps its recent generations: age bounds it, not the count rule', () => {
    const dataDir = tmpDataDir();
    const first = new SessionStore(dataDir);
    const file = seedSource(first, 'gru', 'gone.jsonl', 'one\n');
    first.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(file, 'two\n', 'utf-8');
    first.runBackup(new Date('2026-10-01T12:05:00Z'));
    appendFileSync(file, 'three\n', 'utf-8');
    first.runBackup(new Date('2026-10-01T14:05:00Z'));
    rmSync(file);

    // A narrowed count retention would prune two if the count rule applied
    // to a source that can no longer produce generations.
    const narrowed = new SessionStore(dataDir, { retention: 1 });
    const pass = narrowed.runBackup(new Date('2026-10-02T10:05:00Z')); // all within the age window
    expect(pass.created).toEqual([]);
    expect(pass.pruned).toEqual([]);
    expect(backupNames(narrowed)).toHaveLength(3);
  });

  it('never prunes a generation the pass just wrote when the clock steps backwards', () => {
    const store = new SessionStore(tmpDataDir(), { retention: 2 });
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(file, 'two\n', 'utf-8');
    store.runBackup(new Date('2026-10-01T11:05:00Z'));
    appendFileSync(file, 'three\n', 'utf-8');

    // The wall clock steps back past the existing slots: the fresh copy sorts
    // BEFORE them, so the count rule must not delete what it just wrote.
    const pass = store.runBackup(new Date('2026-10-01T09:05:00Z'));
    expect(pass.created.length).toBe(1);
    expect(pass.created[0]).toContain('2026-10-01T09');
    expect(pass.pruned).toEqual([]);
    expect(existsSync(pass.created[0]!)).toBe(true);
    expect(backupNames(store)).toContain(pass.created[0]!.split('/').pop()!);
    expect(readFileSync(pass.created[0]!, 'utf-8')).toBe('one\ntwo\nthree\n');

    // The next unchanged pass may not prune the generation the baseline now
    // records, even though it is the lexicographically oldest name.
    const next = store.runBackup(new Date('2026-10-01T09:35:00Z'));
    expect(next.created).toEqual([]);
    expect(next.pruned).toEqual([]);
    expect(existsSync(pass.created[0]!)).toBe(true);
    expect(Object.values(readBaseline(store).sources)[0]!.backup).toBe(pass.created[0]!.split('/').pop()!);
  });

  it('ages a generation out only when its ISO hour has ended more than the maximum age ago', () => {
    // No explicit option: this pins the DEFAULT maximum age at its boundary.
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const aged = store.runBackup(new Date('2026-10-01T10:05:00Z')); // slot 10:00-11:00
    appendFileSync(file, 'two\n', 'utf-8');
    store.runBackup(new Date('2026-10-03T10:05:00Z'));

    // 7 days minus a minute on the slot's end: still inside the window.
    const inside = store.runBackup(new Date('2026-10-08T10:59:00Z'));
    expect(inside.pruned).toEqual([]);
    expect(existsSync(aged.created[0]!)).toBe(true);

    // The slot's hour ended exactly 7 days ago: NOT more than the maximum age.
    const atBoundary = store.runBackup(new Date('2026-10-08T11:00:00Z'));
    expect(atBoundary.pruned).toEqual([]);
    expect(existsSync(aged.created[0]!)).toBe(true);

    // One minute past the boundary it ages out.
    const outside = store.runBackup(new Date('2026-10-08T11:01:00Z'));
    expect(outside.pruned).toEqual([aged.created[0]]);
  });

  it('applies an explicit backupMaxAgeMs shorter than the default', () => {
    const twoHours = 2 * 60 * 60 * 1000;
    const store = new SessionStore(tmpDataDir(), { backupMaxAgeMs: twoHours });
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const first = store.runBackup(new Date('2026-10-01T10:05:00Z')); // slot 10:00-11:00
    appendFileSync(file, 'two\n', 'utf-8');
    const second = store.runBackup(new Date('2026-10-01T14:05:00Z')); // its slot ended 3h ago
    // With the 2-hour option the first generation is over-age although the
    // 7-day default would keep it.
    expect(second.pruned).toContain(first.created[0]);
    expect(existsSync(second.created[0]!)).toBe(true);
  });

  it('applies the default 7-day maximum age to a store constructed without the option', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const day0 = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    appendFileSync(file, 'two\n', 'utf-8');
    const day6 = store.runBackup(new Date('2026-10-07T10:05:00Z'));
    expect(day6.pruned).toEqual([]); // six days: inside the DEFAULT window
    appendFileSync(file, 'three\n', 'utf-8');
    const day9 = store.runBackup(new Date('2026-10-09T10:05:00Z'));
    expect(day9.pruned).toContain(day0.created[0]); // eight days: aged out
    expect(existsSync(day6.created[0]!)).toBe(true);
  });

  it('protects recorded generations by membership, never by sweeping the recorded set once per source', () => {
    const store = new SessionStore(tmpDataDir());
    const names = Array.from({ length: 5 }, (_, index) => `gru__s${index}.jsonl.2026-10-01T10.bak`);
    // The recorded set holds one name per transcript ever, so a prune that
    // iterates it inside its per-source loop is quadratic in a synchronous
    // boot/hourly pass.
    const recorded = new Set(names);
    const realIterator = recorded[Symbol.iterator].bind(recorded);
    let iterations = 0;
    Object.defineProperty(recorded, Symbol.iterator, {
      value: () => {
        iterations += 1;
        return realIterator();
      },
    });
    const pruned = (
      store as unknown as {
        pruneBackups(live: ReadonlyMap<string, string>, recorded: ReadonlySet<string>, present: ReadonlySet<string>, now: Date): string[];
      }
    ).pruneBackups(new Map(), recorded, new Set(names), new Date('2026-10-01T12:05:00Z'));
    expect(pruned).toEqual([]);
    expect(iterations).toBeLessThanOrEqual(1);
  });
});

describe('SessionStore backup pass failure handling', () => {
  it('adopts nothing for a failed cold-start copy over an occupied slot and copies it next pass', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const stamp = '2026-10-01T11';
    const destName = `${relativeKey(store, file)}.${stamp}.bak`;
    mkdirSync(join(store.sessionsDir, 'backups'), { recursive: true });
    // A directory sitting on the destination name makes copyFileSync fail.
    mkdirSync(join(store.sessionsDir, 'backups', destName));

    const warnings: string[] = [];
    const logging = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const failed = logging.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(failed.created).toEqual([]);
    expect(warnings.some((msg) => /session backup (copy|rename) failed/u.test(msg))).toBe(true);
    // The destination is occupied by something that is not a copy, so no
    // entry is adopted: the next pass copies instead of trusting a slot this
    // pass did not write.
    expect(Object.keys(readBaseline(store).sources)).toEqual([]);

    rmSync(join(store.sessionsDir, 'backups', destName), { recursive: true, force: true });
    const retried = store.runBackup(new Date('2026-10-01T12:05:00Z'));
    expect(retried.created.length).toBe(1);
    expect(Object.keys(readBaseline(store).sources)).toHaveLength(1);
  });

  it('records nothing for a failed cold-start copy into an absent slot, and copies it next pass', () => {
    const store = new SessionStore(tmpDataDir());
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    mkdirSync(join(store.sessionsDir, 'backups'), { recursive: true });
    // No baseline and an absent destination. A directory on the STAGING name
    // makes the copy fail without touching the source or the slot.
    const stagingObstruction = join(
      store.sessionsDir,
      'backups',
      `${relativeKey(store, file)}.2026-10-01T11.bak.tmp-${process.pid}`,
    );
    mkdirSync(stagingObstruction);

    const warnings: string[] = [];
    const logging = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const failed = logging.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(failed.created).toEqual([]);
    expect(warnings.some((msg) => msg.includes('session backup copy failed'))).toBe(true);
    // The published record must not name a generation that was never written.
    for (const entry of Object.values(readBaseline(store).sources)) {
      expect(existsSync(join(store.sessionsDir, 'backups', entry.backup))).toBe(true);
    }
    expect(Object.keys(readBaseline(store).sources)).toEqual([]);

    rmSync(stagingObstruction, { recursive: true, force: true });
    const retried = store.runBackup(new Date('2026-10-01T12:05:00Z'));
    expect(retried.created.length).toBe(1);
    expect(Object.values(readBaseline(store).sources).map((entry) => entry.backup)).toEqual([
      `${relativeKey(store, file)}.2026-10-01T12.bak`,
    ]);
  });

  it('keeps the previous recorded generation when a copy fails', () => {
    const store = new SessionStore(tmpDataDir(), { retention: 1 });
    const file = seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const first = store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const recorded = readBaseline(store).sources[Object.keys(readBaseline(store).sources)[0]!]!.backup;
    expect(backupNames(store)).toContain(recorded);

    appendFileSync(file, 'two\n', 'utf-8');
    const destName = `${relativeKey(store, file)}.2026-10-01T11.bak`;
    mkdirSync(join(store.sessionsDir, 'backups', destName));
    const warnings: string[] = [];
    const logging = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const failed = logging.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(failed.created).toEqual([]);
    expect(warnings.some((msg) => /session backup (copy|rename) failed/u.test(msg))).toBe(true);
    // The previous baseline's generation is still protected from the prune
    // and survives, even though the record now names the intended copy.
    expect(existsSync(first.created[0]!)).toBe(true);
    expect(backupNames(store)).toContain(recorded);

    rmSync(join(store.sessionsDir, 'backups', destName), { recursive: true, force: true });
    expect(store.runBackup(new Date('2026-10-01T12:05:00Z')).created.length).toBe(1);
  });

  it('rejects invalid retention knobs instead of silently changing the policy', () => {
    expect(() => new SessionStore(tmpDataDir(), { backupMaxAgeMs: -1 })).toThrow(/backupMaxAgeMs/);
    expect(() => new SessionStore(tmpDataDir(), { backupMaxAgeMs: Number.NaN })).toThrow(/backupMaxAgeMs/);
    expect(() => new SessionStore(tmpDataDir(), { backupMaxAgeMs: 1.5 })).toThrow(/backupMaxAgeMs/);
    expect(() => new SessionStore(tmpDataDir(), { retention: -1 })).toThrow(/retention/);
    expect(() => new SessionStore(tmpDataDir(), { retention: Number.NaN })).toThrow(/retention/);
  });

  it('logs an unchanged pass, so a healthy idle hour is still a heartbeat', () => {
    const store = new SessionStore(tmpDataDir());
    seedSource(store, 'gru', 'a.jsonl', 'one\n');
    store.runBackup(new Date('2026-10-01T10:05:00Z'));
    const lines: { readonly msg: string; readonly fields?: Record<string, unknown> }[] = [];
    const logging = new SessionStore(store.dataDir, {
      log: (level, msg, fields) => {
        if (level === 'info') lines.push({ msg, fields });
      },
    });
    const quiet = logging.runBackup(new Date('2026-10-01T11:05:00Z'));
    expect(quiet.created).toEqual([]);
    expect(quiet.skipped).toBe(1);
    const passLine = lines.find((line) => line.msg === 'session backup pass');
    expect(passLine).toBeDefined();
    expect(passLine!.fields).toMatchObject({ created: 0, pruned: 0, unchanged: 1 });
  });

  it.skipIf(typeof process.getuid === 'function' && process.getuid() === 0)(
    'degrades to the repair path when the backup directory cannot be listed',
    () => {
      const store = new SessionStore(tmpDataDir());
      seedSource(store, 'gru', 'a.jsonl', 'one\n');
      store.runBackup(new Date('2026-10-01T10:05:00Z'));
      const backups = join(store.sessionsDir, 'backups');
      chmodSync(backups, 0o000);
      const warnings: string[] = [];
      const logging = new SessionStore(store.dataDir, {
        log: (level, msg) => {
          if (level === 'warn') warnings.push(msg);
        },
      });
      let thrown: unknown = null;
      let pass: ReturnType<SessionStore['runBackup']> | null = null;
      try {
        pass = logging.runBackup(new Date('2026-10-01T11:05:00Z'));
      } catch (error) {
        thrown = error;
      } finally {
        chmodSync(backups, 0o700);
      }
      // An unlistable backup dir must not abort the pass (the boot pass is
      // unguarded): it warns and treats every recorded generation as missing.
      expect(thrown).toBeNull();
      expect(warnings.some((msg) => msg.includes('could not be listed'))).toBe(true);
      expect(pass?.created ?? []).toEqual([]);
    },
  );

  it('warns when a live source cannot be inspected, and stays quiet for one that vanished', () => {
    const store = new SessionStore(tmpDataDir());
    seedSource(store, 'gru', 'a.jsonl', 'one\n');
    const warnings: string[] = [];
    const logging = new SessionStore(store.dataDir, {
      log: (level, msg) => {
        if (level === 'warn') warnings.push(msg);
      },
    });
    const stat = vi.spyOn(logging as unknown as { statSource(file: string): unknown }, 'statSource');
    stat.mockImplementation(() => {
      throw Object.assign(new Error('input/output error'), { code: 'EIO' });
    });
    expect(logging.runBackup(new Date('2026-10-01T10:05:00Z')).created).toEqual([]);
    expect(warnings.some((msg) => msg.includes('could not be inspected'))).toBe(true);

    warnings.length = 0;
    stat.mockImplementation(() => {
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    });
    expect(logging.runBackup(new Date('2026-10-01T11:05:00Z')).created).toEqual([]);
    expect(warnings).toEqual([]); // a vanished source is ordinary, not a warning
    stat.mockRestore();
  });
});
