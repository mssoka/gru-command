import { pbkdf2, randomFill } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { LogLevel } from '../logger.js';
import type { NotificationCenter } from '../notifications/center.js';
import { RollBusyError, type RollInput } from '../roll/controller.js';
import type { RollState } from '../roll/state.js';

/**
 * Pool-freeze watchdog and the self-restart it asks for.
 *
 * The fault (first seen 2026-11-18, five times by 2026-11-30 on one
 * instance): work handed to Node's background thread pool stops coming
 * back. The event loop stays on time, so `/health` and the board answer,
 * but every `fs.promises` call and every DNS lookup waits for ever: repo
 * observation goes stale, in-process model calls time out, a new job sits
 * in the disk floor wait. Every thread capture taken during one shows all
 * pool threads idle, so no call is blocking them and nothing in this
 * process can be cancelled to clear it. Only a new process does.
 *
 * The cause is a macOS kernel fault (libuv/libuv#5280, Apple FB25289447),
 * in every libuv release up to 1.53.0. The pool threads park on one pthread
 * condition variable, and Darwin numbers each wait on it with a 32-bit
 * sequence that advances 0x100 a wait. Work handed over one job at a time
 * (a sequential directory walk does millions of jobs in minutes) keeps
 * waking the thread that parked last, so the others stay parked. Once one
 * of them is 2^23 waits behind, exactly half the sequence range, the kernel
 * stops waking anyone: every later signal is kept for a future waiter, and
 * userspace soon counts no waiters left and stops asking the kernel. The
 * work stays queued with every thread asleep. {@link startPoolWorkerRotation}
 * keeps any thread from falling that far behind; the watchdog below is what
 * catches a freeze it does not prevent, and its report says whether a pool
 * thread ever took the job that did not come back (`jobRan`).
 *
 * Detection is one no-op job handed to the pool and looked at once a
 * minute. A job that is still pending is counted; one that came back is
 * replaced by a fresh one. The count is of looks, not of clock time, so a
 * machine that slept through the night adds one look, not eight hours. A
 * busy pool or a loaded machine delays a no-op job by seconds, never by
 * {@link POOL_FREEZE_CONFIRM_CHECKS} looks in a row.
 *
 * The restart is the service's own roll in restart mode (the path `gru
 * restart` uses) with the drain skipped (as the board's Update Now does):
 * its preflight, record and marker use synchronous file calls and a child
 * process, none of which need the pool. It relaunches the build on disk.
 *
 * The process cannot leave through `process.exit`: on exit Node joins every
 * pool thread, so with threads that never finish the call never returns,
 * and it blocks the event loop while it waits, which no timer can end (the
 * shutdown's force-exit guard included). The service's exits therefore go
 * through {@link createFreezeAwareExit}: while the watchdog's job is
 * unanswered, or once a self-restart has begun, the process ends with
 * {@link killOwnProcess} instead. That covers the self-restart, a fatal
 * error during it, and a restart or stop an operator asks for while the
 * pool is frozen. Both shipped units relaunch a service that died that way.
 */

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/** How often the pending no-op job is looked at. */
export const POOL_FREEZE_CHECK_INTERVAL_MS = 60_000;

/** Consecutive looks that must find the same job pending before the pool is
 * called frozen (about 15 minutes), and again before each later report while
 * it stays frozen. */
export const POOL_FREEZE_CONFIRM_CHECKS = 15;

/** A second self-restart is refused this soon after the last one took
 * effect: a pool that froze again that quickly is not being cured by
 * restarts, and the owner is told instead. */
export const FREEZE_RESTART_MIN_GAP_MS = 60 * 60_000;

/** Consecutive reports that may find another roll running before the owner
 * is told: the first is given the time to relaunch the service itself. */
export const FREEZE_BUSY_GRACE_REPORTS = 1;

/** `requestedBy` of a roll the watchdog started (roll record and marker). */
export const FREEZE_RESTART_REQUESTED_BY = 'freeze-watchdog';

/** Board FYI posted by the boot that follows a self-restart. */
export const FREEZE_RESTART_NOTE_KIND = 'service.freeze-restart';

/** Owner notice: the pool is frozen and the service did not restart. */
export const FREEZE_UNRECOVERED_KIND = 'service-freeze-unrecovered';

export const FREEZE_UNRECOVERED_TITLE = 'Gru Command has stopped working and needs a restart';

/** One report of a frozen pool. */
export interface PoolFreeze {
  /** When the job that has not come back was handed to the pool. */
  readonly since: string;
  /** How long that job has been pending at this look. */
  readonly pendingMs: number;
  /** Consecutive looks that found it pending. */
  readonly checks: number;
  /** Whether a pool thread has run that job. `false`: no thread ever took
   * it from the queue, the macOS condition-variable fault. `true`: it ran,
   * but its answer never reached the event loop, which is a different
   * fault. `null`: the job cannot say. */
  readonly jobRan: boolean | null;
}

export interface PoolFreezeWatchdogOptions {
  /** Called every {@link POOL_FREEZE_CONFIRM_CHECKS} consecutive pending
   * looks. A throw is logged and never stops the watchdog. */
  readonly onFrozen: (freeze: PoolFreeze) => void;
  readonly log?: Log;
  readonly intervalMs?: number;
  readonly confirmChecks?: number;
  /** Hand one no-op job to the thread pool; `done` runs when it comes back.
   * It may return a reader that says, without the pool, whether a pool
   * thread has run the job yet ({@link PoolFreeze.jobRan}). */
  readonly submit?: (done: () => void) => (() => boolean) | void;
  readonly now?: () => number;
  /** A clock that does not jump and does not count time asleep
   * (`performance.now`), for the age {@link PoolFreezeWatchdog.unanswered}
   * reads. */
  readonly monotonic?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
  /** Run `run` after this loop turn has delivered finished pool work. */
  readonly afterIo?: (run: () => void) => void;
}

export interface PoolFreezeWatchdog {
  stop(): void;
  /** True while the current no-op job has not come back and either a look
   * found it pending or it has been out for a whole interval (what a look
   * would find, had `stop` not ended the looks). Stays readable after
   * `stop`: a shutdown reads it at its exit. A pool that froze less than an
   * interval before that exit is not seen. */
  unanswered(): boolean;
}

/**
 * End this process at once, without `process.exit`, which joins the pool
 * threads and never returns while one of them is stuck (see the file
 * comment). SIGKILL needs nothing from the process. launchd (`KeepAlive`
 * with `SuccessfulExit` false) and systemd (`Restart=on-failure`) both
 * relaunch a unit that was killed.
 */
export function killOwnProcess(): void {
  process.kill(process.pid, 'SIGKILL');
}

/**
 * The process exit every shutdown and fatal handler uses. `hard` is asked at
 * the moment of exit: true ends the process with `kill`, false leaves
 * through `exit` with the code as before. A stop asked for through the
 * service manager stays down either way (the manager has removed the job);
 * a bare SIGTERM during a freeze is relaunched instead of staying down.
 */
export function createFreezeAwareExit(opts: {
  readonly hard: () => boolean;
  readonly kill?: () => void;
  readonly exit?: (code: number) => void;
}): (code: number) => void {
  const kill = opts.kill ?? killOwnProcess;
  const exit = opts.exit ?? ((code: number) => { process.exit(code); });
  return (code) => {
    if (opts.hard()) kill();
    else exit(code);
  };
}

/** Hand one no-op job to the thread pool (sixteen random bytes); `done` runs
 * when it comes back. The pool thread writes the bytes straight into a
 * buffer this thread can read, before the answer is queued for the event
 * loop, so the returned reader says whether a pool thread ran the job even
 * when its answer never arrives. Sixteen zero bytes from the generator are
 * a 2^-128 chance. */
export function submitPoolNoop(done: () => void): () => boolean {
  const bytes = new Uint8Array(16);
  randomFill(bytes, () => done());
  return () => bytes.some((byte) => byte !== 0);
}

export function startPoolFreezeWatchdog(opts: PoolFreezeWatchdogOptions): PoolFreezeWatchdog {
  const log = opts.log ?? (() => {});
  const intervalMs = opts.intervalMs ?? POOL_FREEZE_CHECK_INTERVAL_MS;
  const confirmChecks = opts.confirmChecks ?? POOL_FREEZE_CONFIRM_CHECKS;
  if (!Number.isInteger(confirmChecks) || confirmChecks < 1) {
    throw new Error(`pool freeze watchdog: confirmChecks must be a positive whole number, got ${String(confirmChecks)}`);
  }
  const submit = opts.submit ?? submitPoolNoop;
  const now = opts.now ?? Date.now;
  const monotonic = opts.monotonic ?? (() => performance.now());
  const setTimer = opts.setTimer ?? ((run: () => void, ms: number) => {
    const timer = setTimeout(run, ms);
    // The watchdog never keeps a finished process alive.
    timer.unref();
    return timer;
  });
  const clearTimer = opts.clearTimer ?? ((timer: unknown) => { clearTimeout(timer as ReturnType<typeof setTimeout>); });
  const afterIo = opts.afterIo ?? ((run: () => void) => { setImmediate(run); });

  let stopped = false;
  let timer: unknown = null;
  let job: {
    readonly submittedAt: number;
    readonly submittedMono: number;
    answered: boolean;
    ran: (() => boolean) | null;
  } | null = null;
  let pendingChecks = 0;

  const submitJob = (): void => {
    const next: NonNullable<typeof job> = { submittedAt: now(), submittedMono: monotonic(), answered: false, ran: null };
    try {
      next.ran = submit(() => { next.answered = true; }) ?? null;
      job = next;
    } catch (error) {
      // No job is out, so nothing is counted; the next look tries again.
      job = null;
      log('error', 'pool freeze watchdog: the no-op job could not be handed to the thread pool', {
        error: String(error).slice(0, 300),
      });
    }
  };

  const look = (): void => {
    if (job === null || job.answered) {
      if (job !== null && pendingChecks > 0) {
        log('info', 'thread pool answered again', { pending_checks: pendingChecks, since: new Date(job.submittedAt).toISOString() });
      }
      pendingChecks = 0;
      submitJob();
      return;
    }
    pendingChecks += 1;
    let jobRan: boolean | null = null;
    try {
      jobRan = job.ran === null ? null : job.ran();
    } catch {
      // A reader that fails says nothing; the look goes on without it.
    }
    const freeze: PoolFreeze = {
      since: new Date(job.submittedAt).toISOString(),
      pendingMs: Math.max(0, now() - job.submittedAt),
      checks: pendingChecks,
      jobRan,
    };
    if (pendingChecks === 1) {
      log('warn', 'thread pool has not answered a no-op job — watching', {
        since: freeze.since,
        pending_ms: freeze.pendingMs,
        confirm_checks: confirmChecks,
        job_ran: freeze.jobRan,
      });
    }
    if (pendingChecks % confirmChecks !== 0) return;
    log('warn', 'thread pool frozen: a no-op job never came back', {
      since: freeze.since,
      pending_ms: freeze.pendingMs,
      checks: freeze.checks,
      job_ran: freeze.jobRan,
    });
    try {
      opts.onFrozen(freeze);
    } catch (error) {
      log('error', 'pool freeze watchdog: the frozen-pool handler threw', { error: String(error).slice(0, 300) });
    }
  };

  const arm = (): void => {
    timer = setTimer(() => {
      // Timers run before the loop's I/O phase, where finished pool work is
      // delivered. After a long main-thread block both are due at once, and
      // looking here would read a finished job as pending. So the look waits
      // for that phase to run first.
      afterIo(() => {
        if (stopped) return;
        try {
          look();
        } finally {
          arm();
        }
      });
    }, intervalMs);
  };

  submitJob();
  arm();
  return {
    stop(): void {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
    unanswered: () =>
      job !== null && !job.answered && (pendingChecks > 0 || monotonic() - job.submittedMono >= intervalMs),
  };
}

/** How often every pool thread is woken at once (see
 * {@link startPoolWorkerRotation}). For a thread to fall 2^23 waits behind
 * between two rotations, the pool would have to finish over half a million
 * jobs a second; a sequential directory walk does tens of thousands. */
export const POOL_ROTATION_INTERVAL_MS = 15_000;

/** PBKDF2 rounds of one rotation job: about 2 ms of one core on a 2024
 * laptop, more on slower machines. Handing the next job over takes
 * microseconds, so a thread woken by one job is still busy with it when the
 * next is handed over, and every job has to wake a thread of its own. */
export const POOL_ROTATION_JOB_ROUNDS = 20_000;

/** libuv's cap on the pool size. */
const MAX_THREAD_POOL_SIZE = 1024;

/**
 * The number of threads libuv gives the thread pool, read from
 * `UV_THREADPOOL_SIZE` the way libuv reads it (`atoi`): 4 when it is unset,
 * 1 when it reads as 0 (empty, not a number), at most 1024. A negative
 * number becomes a huge unsigned one in libuv, so it reads as the cap.
 */
export function threadPoolSize(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['UV_THREADPOOL_SIZE'];
  if (raw === undefined) return 4;
  const [, sign = '', digits = ''] = /^[\t\n\v\f\r ]*([+-]?)(\d*)/u.exec(raw) ?? [];
  const value = digits.replace(/^0+/u, '');
  if (value === '') return 1;
  if (sign === '-' || value.length > 4) return MAX_THREAD_POOL_SIZE;
  return Math.min(Number(value), MAX_THREAD_POOL_SIZE);
}

/** Hand one rotation job to the thread pool: a short PBKDF2 derivation
 * that keeps its thread busy for {@link POOL_ROTATION_JOB_ROUNDS} rounds. */
export function submitRotationJob(done: () => void): void {
  pbkdf2('gru-pool-rotation', 'gru-pool-rotation', POOL_ROTATION_JOB_ROUNDS, 32, 'sha256', () => done());
}

export interface PoolWorkerRotationOptions {
  readonly log?: Log;
  readonly intervalMs?: number;
  /** Jobs handed over at once: one per pool thread (default
   * {@link threadPoolSize}). */
  readonly size?: number;
  /** Hand one rotation job to the pool; `done` runs when it comes back. */
  readonly submit?: (done: () => void) => void;
  readonly setTimer?: (run: () => void, ms: number) => unknown;
  readonly clearTimer?: (timer: unknown) => void;
}

export interface PoolWorkerRotation {
  stop(): void;
}

/**
 * Keep the macOS condition-variable fault (see the file comment) from
 * freezing the pool: every {@link POOL_ROTATION_INTERVAL_MS}, hand the pool
 * one short job per thread at once. Each job keeps its thread busy longer
 * than handing over the rest takes, so each must wake a different parked
 * thread, the long-parked ones included, and each re-parks with a fresh
 * sequence number. libuv's own fix, a bounded wait in the pool thread
 * (libuv/libuv#5351), is not in any release.
 *
 * While any job of the last batch is still out, the next batch is skipped:
 * a pool that slow, or frozen, only queues more work behind it, and the
 * freeze watchdog reports a frozen one. The timer is unref'd, so the
 * rotation never keeps a finished process alive beyond a batch's few
 * milliseconds.
 */
export function startPoolWorkerRotation(opts: PoolWorkerRotationOptions = {}): PoolWorkerRotation {
  const log = opts.log ?? (() => {});
  const intervalMs = opts.intervalMs ?? POOL_ROTATION_INTERVAL_MS;
  const size = opts.size ?? threadPoolSize();
  if (!Number.isInteger(size) || size < 1) {
    throw new Error(`pool worker rotation: size must be a positive whole number, got ${String(size)}`);
  }
  const submit = opts.submit ?? submitRotationJob;
  const setTimer = opts.setTimer ?? ((run: () => void, ms: number) => {
    const timer = setTimeout(run, ms);
    timer.unref();
    return timer;
  });
  const clearTimer = opts.clearTimer ?? ((timer: unknown) => { clearTimeout(timer as ReturnType<typeof setTimeout>); });

  let stopped = false;
  let timer: unknown = null;
  let outstanding = 0;
  let refusalLogged = false;

  const rotate = (): void => {
    if (outstanding > 0) return;
    for (let index = 0; index < size; index += 1) {
      outstanding += 1;
      try {
        submit(() => { outstanding -= 1; });
      } catch (error) {
        outstanding -= 1;
        if (!refusalLogged) {
          refusalLogged = true;
          log('error', 'pool worker rotation: a job could not be handed to the thread pool', {
            error: String(error).slice(0, 300),
          });
        }
        return;
      }
    }
  };

  const arm = (): void => {
    timer = setTimer(() => {
      if (stopped) return;
      try {
        rotate();
      } finally {
        arm();
      }
    }, intervalMs);
  };

  log('info', 'thread pool rotation started', { pool_threads: size, interval_ms: intervalMs });
  arm();
  return {
    stop(): void {
      stopped = true;
      if (timer !== null) clearTimer(timer);
      timer = null;
    },
  };
}

export type FreezeRestartOutcome =
  | { readonly outcome: 'restarting'; readonly rollId: string }
  /** `[roll] restart_on_freeze = false`. */
  | { readonly outcome: 'off' }
  /** The last self-restart took effect less than the minimum gap ago. */
  | { readonly outcome: 'too-soon'; readonly lastRestartAt: string }
  /** Another roll is running in this process and is left to relaunch the
   * service. `ownerTold` once it has outlasted the grace. */
  | { readonly outcome: 'busy'; readonly ownerTold: boolean }
  /** The roll refused (its preflight, for example a foreign listener or an
   * incomplete build) or could not be started. */
  | { readonly outcome: 'failed'; readonly detail: string };

export interface FreezeRestartOptions {
  readonly enabled: () => boolean;
  readonly roll: (input: RollInput) => Promise<RollState>;
  /** The roll record on disk (the last roll this instance ran), or null. */
  readonly lastRoll: () => RollState | null;
  /** Tell the owner the service is frozen and did not restart. */
  readonly notifyUnrecovered: (notice: { readonly title: string; readonly detail: string }) => void;
  readonly now?: () => number;
  readonly minGapMs?: number;
  readonly log?: Log;
}

/** The roll reason a self-restart carries; the next boot shows it. */
export function freezeRestartReason(freeze: PoolFreeze): string {
  const ran =
    freeze.jobRan === false
      ? '; the check job was never started'
      : freeze.jobRan === true
        ? '; the check job ran but its result never came back'
        : '';
  return `background file and network work stopped answering at ${freeze.since} ` +
    `(still pending after ${Math.round(freeze.pendingMs / 60_000)} min, ${freeze.checks} checks${ran})`;
}

/** What the next boot tells the board after a self-restart. */
export function freezeRestartNote(marker: { readonly rollId: string; readonly reason: string | null; readonly markedAt: string }): {
  readonly id: string;
  readonly title: string;
  readonly detail: string;
} {
  return {
    id: `${FREEZE_RESTART_NOTE_KIND}.${marker.rollId}`,
    title: 'Gru Command restarted itself after its background work froze',
    detail:
      `Restarted at ${marker.markedAt}: ${marker.reason ?? 'background file and network work stopped answering'}. ` +
      'Turns that were cut are picked up by the usual restart recovery. ' +
      'To turn this off, set restart_on_freeze = false under [roll] in config.toml.',
  };
}

/**
 * Post or refresh the one open owner notice for a frozen service that did
 * not restart. A later report replaces the detail, so the card always shows
 * the newest reason and how long the freeze has lasted.
 */
export function postFreezeUnrecovered(
  notifications: Pick<NotificationCenter, 'openIncident' | 'updateDetail'>,
  notice: { readonly title: string; readonly detail: string },
): void {
  const { record, created } = notifications.openIncident({
    kind: FREEZE_UNRECOVERED_KIND,
    routing: 'needs-owner',
    severity: 'error',
    title: notice.title,
    detail: notice.detail,
    dedupe: 'active',
  });
  if (!created) notifications.updateDetail(record.id, notice.detail);
}

/**
 * Decide what a frozen pool leads to and do it. Never rejects. Every path
 * that does not restart the service tells the owner, because a frozen
 * service cannot tell anyone else; the one exception is the first report
 * that finds another roll already running, which is left to finish.
 */
export function createFreezeRestart(opts: FreezeRestartOptions): (freeze: PoolFreeze) => Promise<FreezeRestartOutcome> {
  const log = opts.log ?? (() => {});
  const now = opts.now ?? Date.now;
  const minGapMs = opts.minGapMs ?? FREEZE_RESTART_MIN_GAP_MS;
  /** Consecutive reports of one freeze that found another roll running. */
  let busyReports = 0;
  let busySince: string | null = null;

  const unrecovered = (freeze: PoolFreeze, why: string): void => {
    const detail =
      `Background file and network work stopped answering at ${freeze.since} ` +
      `(${Math.round(freeze.pendingMs / 60_000)} min ago). The board still opens, but nothing starts or finishes. ` +
      `${why} To restart it now, run: gru restart --now`;
    try {
      opts.notifyUnrecovered({ title: FREEZE_UNRECOVERED_TITLE, detail });
    } catch (error) {
      log('error', 'pool freeze: the owner notice could not be posted', { error: String(error).slice(0, 300) });
    }
  };

  /** When the last self-restart took effect (its boot adopted the roll), or
   * null. An unreadable record never blocks a restart. */
  const lastSelfRestartMs = (): number | null => {
    let last: RollState | null;
    try {
      last = opts.lastRoll();
    } catch (error) {
      log('warn', 'pool freeze: the roll record is unreadable — treating it as no earlier self-restart', {
        error: String(error).slice(0, 300),
      });
      return null;
    }
    if (last === null || last.requestedBy !== FREEZE_RESTART_REQUESTED_BY) return null;
    if (last.phase !== 'done' || last.verify === null) return null;
    const at = Date.parse(last.verify.at);
    return Number.isFinite(at) ? at : null;
  };

  return async (freeze) => {
    if (!opts.enabled()) {
      busyReports = 0;
      log('warn', 'thread pool frozen — self-restart is turned off, telling the owner', { since: freeze.since });
      unrecovered(freeze, 'Automatic restart is turned off (restart_on_freeze = false under [roll] in config.toml).');
      return { outcome: 'off' };
    }
    const lastMs = lastSelfRestartMs();
    // A gap below zero is a clock that was set back since that boot; it
    // says nothing about how recent the restart was, so it never blocks.
    const sinceLastMs = lastMs === null ? null : now() - lastMs;
    if (lastMs !== null && sinceLastMs !== null && sinceLastMs >= 0 && sinceLastMs < minGapMs) {
      busyReports = 0;
      const lastRestartAt = new Date(lastMs).toISOString();
      log('warn', 'thread pool frozen again soon after a self-restart — not restarting, telling the owner', {
        since: freeze.since,
        last_restart_at: lastRestartAt,
        min_gap_ms: minGapMs,
      });
      unrecovered(
        freeze,
        `It already restarted itself for this at ${lastRestartAt}, so it did not restart again; ` +
          `it tries once more when ${Math.round(minGapMs / 60_000)} minutes have passed since then.`,
      );
      return { outcome: 'too-soon', lastRestartAt };
    }
    let state: RollState;
    try {
      state = await opts.roll({
        mode: 'restart',
        now: true,
        reason: freezeRestartReason(freeze),
        requestedBy: FREEZE_RESTART_REQUESTED_BY,
      });
    } catch (error) {
      if (error instanceof RollBusyError) {
        // A new freeze gets its own grace.
        if (busySince !== freeze.since) busyReports = 0;
        busySince = freeze.since;
        busyReports += 1;
        if (busyReports <= FREEZE_BUSY_GRACE_REPORTS) {
          log('info', 'thread pool frozen — a roll is already in progress and is left to relaunch the service', { since: freeze.since });
          return { outcome: 'busy', ownerTold: false };
        }
        log('warn', 'thread pool frozen — the roll in progress has not relaunched the service, telling the owner', {
          since: freeze.since,
          busy_reports: busyReports,
        });
        unrecovered(freeze, 'A restart or update was already running and has still not finished, so it did not start another.');
        return { outcome: 'busy', ownerTold: true };
      }
      busyReports = 0;
      const detail = String(error).replace(/[\r\n]+/gu, ' ').slice(0, 500);
      log('error', 'thread pool frozen — the self-restart could not be started', { since: freeze.since, detail });
      unrecovered(freeze, `The automatic restart could not be started: ${detail}.`);
      return { outcome: 'failed', detail };
    }
    busyReports = 0;
    if (state.phase === 'failed') {
      const detail = state.error?.detail ?? 'the roll failed without a recorded reason';
      log('error', 'thread pool frozen — the self-restart was refused', { since: freeze.since, roll_id: state.rollId, detail });
      unrecovered(freeze, `The automatic restart was refused: ${detail}.`);
      return { outcome: 'failed', detail };
    }
    log('warn', 'thread pool frozen — restarting the service', { since: freeze.since, roll_id: state.rollId });
    return { outcome: 'restarting', rollId: state.rollId };
  };
}
