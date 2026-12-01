import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { ownerAttentionFor } from '../src/notifications/attention.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { assertOwnerCardLanguage } from '../src/notifications/owner-language.js';
import { adoptRollMarker } from '../src/roll/adopt.js';
import { RollBusyError, RollController, type RollInput } from '../src/roll/controller.js';
import { readRollMarker, readRollState, type RollState } from '../src/roll/state.js';
import {
  FREEZE_RESTART_MIN_GAP_MS,
  FREEZE_RESTART_NOTE_KIND,
  FREEZE_RESTART_REQUESTED_BY,
  FREEZE_UNRECOVERED_KIND,
  FREEZE_UNRECOVERED_TITLE,
  POOL_FREEZE_CHECK_INTERVAL_MS,
  POOL_FREEZE_CONFIRM_CHECKS,
  POOL_ROTATION_INTERVAL_MS,
  createFreezeAwareExit,
  createFreezeRestart,
  freezeRestartNote,
  freezeRestartReason,
  postFreezeUnrecovered,
  startPoolFreezeWatchdog,
  startPoolWorkerRotation,
  submitPoolNoop,
  submitRotationJob,
  threadPoolSize,
  type PoolFreeze,
} from '../src/supervision/pool-freeze.js';

/**
 * Pool-freeze watchdog and self-restart: a no-op thread-pool job that never
 * comes back is counted in looks, reported after 15 in a row, and answered
 * by one restart-mode roll at most once an hour. Every path that does not
 * restart tells the owner. Clock, timer, loop phase and pool are all driven
 * by hand, so no case waits on real time.
 */

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

interface Harness {
  readonly frozen: PoolFreeze[];
  readonly logs: { level: string; msg: string }[];
  /** `done` callbacks of every job handed to the pool, oldest first. */
  readonly jobs: (() => void)[];
  readonly clock: { now: number };
  /** One interval passes: the timer fires, then the loop's I/O phase runs. */
  look(between?: () => void): void;
  armed(): number;
  unanswered(): boolean;
  stop(): void;
}

function harness(overrides: { onFrozen?: (freeze: PoolFreeze) => void; submit?: (done: () => void) => (() => boolean) | void } = {}): Harness {
  const frozen: PoolFreeze[] = [];
  const logs: { level: string; msg: string }[] = [];
  const jobs: (() => void)[] = [];
  const clock = { now: Date.parse('2026-11-30T04:27:40.000Z') };
  const timers: (() => void)[] = [];
  const deferred: (() => void)[] = [];
  const watchdog = startPoolFreezeWatchdog({
    onFrozen: overrides.onFrozen ?? ((freeze) => { frozen.push(freeze); }),
    submit: overrides.submit ?? ((done) => { jobs.push(done); }),
    now: () => clock.now,
    monotonic: () => clock.now,
    setTimer: (run, ms) => {
      expect(ms).toBe(POOL_FREEZE_CHECK_INTERVAL_MS);
      timers.push(run);
      return run;
    },
    clearTimer: (timer) => {
      const at = timers.indexOf(timer as () => void);
      if (at >= 0) timers.splice(at, 1);
    },
    afterIo: (run) => { deferred.push(run); },
    log: (level, msg) => { logs.push({ level, msg }); },
  });
  return {
    frozen,
    logs,
    jobs,
    clock,
    look(between) {
      clock.now += POOL_FREEZE_CHECK_INTERVAL_MS;
      const fire = timers.shift();
      if (fire === undefined) throw new Error('no timer is armed');
      fire();
      between?.();
      for (const run of deferred.splice(0)) run();
    },
    armed: () => timers.length,
    unanswered: () => watchdog.unanswered(),
    stop: () => watchdog.stop(),
  };
}

describe('pool freeze watchdog', () => {
  it('a pool that answers is never reported: each look replaces the answered job with a fresh one', () => {
    const h = harness();
    expect(h.jobs).toHaveLength(1);
    for (let i = 0; i < 40; i += 1) {
      h.jobs.at(-1)?.();
      h.look();
    }
    expect(h.jobs).toHaveLength(41);
    expect(h.frozen).toEqual([]);
    expect(h.logs).toEqual([]);
    expect(h.armed()).toBe(1);
  });

  it('reports a job still pending after 15 looks in a row, and again every 15 while it stays frozen', () => {
    const h = harness();
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS - 1; i += 1) h.look();
    expect(h.frozen).toEqual([]);
    h.look();
    expect(h.frozen).toEqual([{ since: '2026-11-30T04:27:40.000Z', pendingMs: 15 * 60_000, checks: 15, jobRan: null }]);
    // No second job is handed to a pool that has not returned the first.
    expect(h.jobs).toHaveLength(1);
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS; i += 1) h.look();
    expect(h.frozen).toHaveLength(2);
    expect(h.frozen[1]).toEqual({ since: '2026-11-30T04:27:40.000Z', pendingMs: 30 * 60_000, checks: 30, jobRan: null });
    expect(h.logs.filter((entry) => entry.msg.startsWith('thread pool has not answered'))).toHaveLength(1);
    expect(h.logs.filter((entry) => entry.msg.startsWith('thread pool frozen'))).toHaveLength(2);
  });

  it('a slow answer resets the count: 14 pending looks, an answer, then a full 15 are needed again', () => {
    const h = harness();
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS - 1; i += 1) h.look();
    h.jobs[0]?.();
    h.look();
    expect(h.logs.at(-1)).toEqual({ level: 'info', msg: 'thread pool answered again' });
    expect(h.jobs).toHaveLength(2);
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS - 1; i += 1) h.look();
    expect(h.frozen).toEqual([]);
    h.look();
    expect(h.frozen).toHaveLength(1);
    expect(h.frozen[0]?.checks).toBe(15);
    expect(h.frozen[0]?.since).toBe('2026-11-30T04:42:40.000Z');
  });

  it('looks only after the I/O phase: a job delivered in the same loop turn as the timer is read as answered', () => {
    const h = harness();
    // After a long main-thread block the timer and the finished job are due
    // together; the timer runs first, the job is delivered in the I/O phase.
    h.look(() => { h.jobs[0]?.(); });
    expect(h.logs).toEqual([]);
    expect(h.jobs).toHaveLength(2);
  });

  it('counts looks, not clock time: a night asleep with the job pending adds one look', () => {
    const h = harness();
    h.clock.now += 8 * 60 * 60_000;
    h.look();
    expect(h.frozen).toEqual([]);
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS - 2; i += 1) h.look();
    expect(h.frozen).toEqual([]);
  });

  it('a throwing handler and a refused job never stop the watchdog', () => {
    let calls = 0;
    const thrower = harness({ onFrozen: () => { calls += 1; throw new Error('handler down'); } });
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS * 2; i += 1) thrower.look();
    expect(calls).toBe(2);
    expect(thrower.logs.filter((entry) => entry.level === 'error').map((entry) => entry.msg)).toEqual([
      'pool freeze watchdog: the frozen-pool handler threw',
      'pool freeze watchdog: the frozen-pool handler threw',
    ]);
    expect(thrower.armed()).toBe(1);

    let refuse = true;
    const accepted: (() => void)[] = [];
    const refused = harness({ submit: (done) => { if (refuse) throw new Error('no pool'); accepted.push(done); } });
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS * 2; i += 1) refused.look();
    // A job that was never handed over is not a pending job.
    expect(refused.frozen).toEqual([]);
    refuse = false;
    refused.look();
    expect(accepted).toHaveLength(1);
  });

  it('stop ends it: the armed timer is cleared and a look already queued does nothing', () => {
    const h = harness();
    h.look();
    expect(h.armed()).toBe(1);
    h.stop();
    expect(h.armed()).toBe(0);

    const late = harness();
    late.look(() => { late.stop(); });
    expect(late.armed()).toBe(0);
    expect(late.logs).toEqual([]);
  });

  it('says whether the pool is unanswered right now: after one pending look, until the job comes back, and still after stop', () => {
    const h = harness();
    // A job that is merely out is not unanswered: it has had no look yet.
    expect(h.unanswered()).toBe(false);
    h.look();
    expect(h.unanswered()).toBe(true);
    // The answer counts at once, without waiting for the next look.
    h.jobs[0]?.();
    expect(h.unanswered()).toBe(false);
    h.look();
    expect(h.unanswered()).toBe(false);
    h.look();
    expect(h.unanswered()).toBe(true);
    // A shutdown stops the looks and reads this at its exit.
    h.stop();
    expect(h.unanswered()).toBe(true);
    h.jobs[1]?.();
    expect(h.unanswered()).toBe(false);

    // Stopped before any look: the job's age stands in for the look that
    // will never come, so a long shutdown still sees a pool that froze.
    const stopped = harness();
    stopped.stop();
    stopped.clock.now += POOL_FREEZE_CHECK_INTERVAL_MS - 1;
    expect(stopped.unanswered()).toBe(false);
    stopped.clock.now += 1;
    expect(stopped.unanswered()).toBe(true);
    stopped.jobs[0]?.();
    expect(stopped.unanswered()).toBe(false);
  });

  it('the process exit asks at the moment of exit: a kill while the pool is unanswered, the plain exit with its code otherwise', () => {
    const calls: string[] = [];
    let hard = false;
    const exit = createFreezeAwareExit({
      hard: () => hard,
      kill: () => { calls.push('kill'); },
      exit: (code) => { calls.push(`exit ${code}`); },
    });
    exit(0);
    exit(75);
    hard = true;
    exit(75);
    exit(1);
    hard = false;
    exit(1);
    expect(calls).toEqual(['exit 0', 'exit 75', 'kill', 'kill', 'exit 1']);
  });

  it('refuses a confirm count that could never confirm anything', () => {
    for (const confirmChecks of [0, -1, 1.5, Number.NaN]) {
      expect(() => startPoolFreezeWatchdog({ onFrozen: () => {}, confirmChecks }), String(confirmChecks))
        .toThrow(/confirmChecks must be a positive whole number/u);
    }
  });

  it('the real no-op job goes through the thread pool and comes back', async () => {
    await new Promise<void>((resolve) => { submitPoolNoop(resolve); });
  });

  it('each report says whether a pool thread ran the pending job, read when it is made', () => {
    let ran = false;
    const h = harness({ submit: () => () => ran });
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS; i += 1) h.look();
    expect(h.frozen.map((freeze) => freeze.jobRan)).toEqual([false]);
    // The job ran on a pool thread, but its answer never reached the loop.
    ran = true;
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS; i += 1) h.look();
    expect(h.frozen.map((freeze) => freeze.jobRan)).toEqual([false, true]);

    const broken = harness({ submit: () => () => { throw new Error('reader down'); } });
    for (let i = 0; i < POOL_FREEZE_CONFIRM_CHECKS; i += 1) broken.look();
    expect(broken.frozen.map((freeze) => freeze.jobRan)).toEqual([null]);
    expect(broken.armed()).toBe(1);
  });

  it('the restart reason says which of the two faults it was, and nothing when the job cannot tell', () => {
    const base = { since: '2026-11-30T04:27:40.000Z', pendingMs: 15 * 60_000, checks: 15 };
    expect(freezeRestartReason({ ...base, jobRan: false })).toBe(
      'background file and network work stopped answering at 2026-11-30T04:27:40.000Z ' +
        '(still pending after 15 min, 15 checks; the check job was never started)',
    );
    expect(freezeRestartReason({ ...base, jobRan: true })).toMatch(/15 checks; the check job ran but its result never came back\)$/u);
    expect(freezeRestartReason({ ...base, jobRan: null })).toMatch(/15 checks\)$/u);
  });

  it('the real no-op job reads as run once a pool thread has run it, before its answer reaches the event loop', async () => {
    let answered = false;
    let answer: () => void = () => {};
    const back = new Promise<void>((resolve) => { answer = resolve; });
    const ran = submitPoolNoop(() => { answered = true; answer(); });
    // This thread does not yield, so the answer cannot be delivered while it
    // waits: whatever the reader sees was done on a pool thread.
    const deadline = Date.now() + 10_000;
    while (!ran() && Date.now() < deadline) { /* wait for a pool thread */ }
    expect({ ran: ran(), answered }).toEqual({ ran: true, answered: false });
    await back;
    expect(answered).toBe(true);
  });
});

describe('pool worker rotation', () => {
  function rotationHarness(overrides: { size?: number; submit?: (done: () => void) => void } = {}) {
    const jobs: (() => void)[] = [];
    const timers: (() => void)[] = [];
    const logs: { level: string; msg: string; fields?: Record<string, unknown> }[] = [];
    const rotation = startPoolWorkerRotation({
      size: overrides.size ?? 4,
      submit: overrides.submit ?? ((done) => { jobs.push(done); }),
      setTimer: (run, ms) => {
        expect(ms).toBe(POOL_ROTATION_INTERVAL_MS);
        timers.push(run);
        return run;
      },
      clearTimer: (timer) => {
        const at = timers.indexOf(timer as () => void);
        if (at >= 0) timers.splice(at, 1);
      },
      log: (level, msg, fields) => { logs.push({ level, msg, fields }); },
    });
    return {
      jobs,
      logs,
      rotation,
      tick(): void {
        const fire = timers.shift();
        if (fire === undefined) throw new Error('no timer is armed');
        fire();
      },
      armed: () => timers.length,
    };
  }

  it('every interval hands the pool one job per thread at once, starting one interval in', () => {
    const h = rotationHarness();
    expect(h.logs).toEqual([{ level: 'info', msg: 'thread pool rotation started', fields: { pool_threads: 4, interval_ms: 15_000 } }]);
    expect(h.jobs).toHaveLength(0);
    h.tick();
    expect(h.jobs).toHaveLength(4);
    for (const done of h.jobs.splice(0)) done();
    h.tick();
    expect(h.jobs).toHaveLength(4);
    expect(h.armed()).toBe(1);
  });

  it('skips a batch while any job of the last one is still out, and hands a full one once they are all back', () => {
    const h = rotationHarness();
    h.tick();
    const first = h.jobs.splice(0);
    for (const done of first.slice(0, 3)) done();
    // One job of four is still out: a slow or frozen pool gets no more work.
    h.tick();
    h.tick();
    expect(h.jobs).toHaveLength(0);
    first[3]?.();
    h.tick();
    expect(h.jobs).toHaveLength(4);
    expect(h.armed()).toBe(1);
  });

  it('a refused job is logged once and never stops the rotation', () => {
    let refuse = true;
    const accepted: (() => void)[] = [];
    const h = rotationHarness({ submit: (done) => { if (refuse) throw new Error('no pool'); accepted.push(done); } });
    h.tick();
    h.tick();
    expect(h.logs.filter((entry) => entry.level === 'error').map((entry) => entry.msg)).toEqual([
      'pool worker rotation: a job could not be handed to the thread pool',
    ]);
    refuse = false;
    h.tick();
    expect(accepted).toHaveLength(4);
    expect(h.armed()).toBe(1);
  });

  it('stop clears the armed timer', () => {
    const h = rotationHarness();
    h.tick();
    h.rotation.stop();
    expect(h.armed()).toBe(0);
  });

  it('refuses a size that hands the pool nothing', () => {
    for (const size of [0, -2, 2.5, Number.NaN]) {
      expect(() => startPoolWorkerRotation({ size, setTimer: () => null }), String(size)).toThrow(/size must be a positive whole number/u);
    }
  });

  it('reads the pool size from UV_THREADPOOL_SIZE as libuv does', () => {
    const size = (value: string | undefined): number => threadPoolSize(value === undefined ? {} : { UV_THREADPOOL_SIZE: value });
    expect([undefined, '8', ' 16 threads', '+2', '0012'].map(size)).toEqual([4, 8, 16, 2, 12]);
    // atoi reads 0, and libuv starts one thread for that.
    expect(['', '0', 'many', '-0'].map(size)).toEqual([1, 1, 1, 1]);
    // Above the cap, and negative (a huge unsigned number in libuv).
    expect(['1024', '1025', '99999', '-3'].map(size)).toEqual([1024, 1024, 1024, 1024]);
  });

  it('the real rotation job goes through the thread pool and comes back', async () => {
    await Promise.all(Array.from({ length: 4 }, () => new Promise<void>((resolve) => { submitRotationJob(resolve); })));
  });
});

const FREEZE: PoolFreeze = { since: '2026-11-30T04:27:40.000Z', pendingMs: 15 * 60_000, checks: 15, jobRan: false };
const NOW = Date.parse('2026-11-30T04:42:40.000Z');

function rollState(patch: Partial<RollState>): RollState {
  return {
    schemaVersion: 1,
    rollId: 'roll-1',
    phase: 'swap',
    mode: 'restart',
    now: true,
    reason: null,
    requestedBy: FREEZE_RESTART_REQUESTED_BY,
    repoRoot: '/srv/deploy',
    fromSha: 'a'.repeat(40),
    toSha: 'a'.repeat(40),
    startedAt: new Date(NOW).toISOString(),
    updatedAt: new Date(NOW).toISOString(),
    preflight: null,
    drain: null,
    error: null,
    verify: null,
    ...patch,
  };
}

function restartHarness(overrides: {
  enabled?: boolean;
  lastRoll?: () => RollState | null;
  roll?: (input: RollInput) => Promise<RollState>;
  notify?: (notice: { title: string; detail: string }) => void;
  now?: number;
} = {}) {
  const rolls: RollInput[] = [];
  const notices: { title: string; detail: string }[] = [];
  const logs: { level: string; msg: string }[] = [];
  const clock = { now: overrides.now ?? NOW };
  const restart = createFreezeRestart({
    enabled: () => overrides.enabled ?? true,
    roll: async (input) => {
      rolls.push(input);
      return overrides.roll === undefined ? rollState({}) : overrides.roll(input);
    },
    lastRoll: overrides.lastRoll ?? (() => null),
    notifyUnrecovered: overrides.notify ?? ((notice) => { notices.push(notice); }),
    now: () => clock.now,
    log: (level, msg) => { logs.push({ level, msg }); },
  });
  return { restart, rolls, notices, logs, clock };
}

describe('pool freeze self-restart', () => {
  it('restarts through one restart-mode roll with no drain, and tells no one when it works', async () => {
    const h = restartHarness();
    expect(await h.restart(FREEZE)).toEqual({ outcome: 'restarting', rollId: 'roll-1' });
    expect(h.rolls).toEqual([{
      mode: 'restart',
      now: true,
      reason: 'background file and network work stopped answering at 2026-11-30T04:27:40.000Z (still pending after 15 min, 15 checks; the check job was never started)',
      requestedBy: 'freeze-watchdog',
    }]);
    expect(h.notices).toEqual([]);
  });

  it('turned off: never rolls, and the owner is told how to restart and where the switch is', async () => {
    const h = restartHarness({ enabled: false });
    expect(await h.restart(FREEZE)).toEqual({ outcome: 'off' });
    expect(h.rolls).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]?.title).toBe(FREEZE_UNRECOVERED_TITLE);
    expect(h.notices[0]?.detail).toContain('stopped answering at 2026-11-30T04:27:40.000Z (15 min ago)');
    expect(h.notices[0]?.detail).toContain('restart_on_freeze = false');
    expect(h.notices[0]?.detail).toContain('gru restart --now');
  });

  it('refuses a second self-restart within the hour, tells the owner, and restarts again once the hour has passed', async () => {
    const adoptedAt = NOW - 20 * 60_000;
    const last = rollState({ phase: 'done', verify: { at: new Date(adoptedAt).toISOString(), sha: null, pid: 1, uptimeMs: 0 } });
    const h = restartHarness({ lastRoll: () => last });
    expect(await h.restart(FREEZE)).toEqual({ outcome: 'too-soon', lastRestartAt: new Date(adoptedAt).toISOString() });
    expect(h.rolls).toEqual([]);
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]?.detail).toContain(`It already restarted itself for this at ${new Date(adoptedAt).toISOString()}`);
    expect(h.notices[0]?.detail).toContain('when 60 minutes have passed');

    h.clock.now = adoptedAt + FREEZE_RESTART_MIN_GAP_MS - 1;
    expect((await h.restart(FREEZE)).outcome).toBe('too-soon');
    h.clock.now = adoptedAt + FREEZE_RESTART_MIN_GAP_MS;
    expect((await h.restart(FREEZE)).outcome).toBe('restarting');
    expect(h.rolls).toHaveLength(1);
  });

  it('only a self-restart that took effect counts: an operator roll, a failed one and an unreadable record do not block', async () => {
    const recent = { at: new Date(NOW - 60_000).toISOString(), sha: null, pid: 1, uptimeMs: 0 };
    const operator = restartHarness({ lastRoll: () => rollState({ requestedBy: 'operator', phase: 'done', verify: recent }) });
    expect((await operator.restart(FREEZE)).outcome).toBe('restarting');
    const failed = restartHarness({ lastRoll: () => rollState({ phase: 'failed', error: { phase: 'preflight', detail: 'refused' } }) });
    expect((await failed.restart(FREEZE)).outcome).toBe('restarting');
    const neverAdopted = restartHarness({ lastRoll: () => rollState({ phase: 'swap' }) });
    expect((await neverAdopted.restart(FREEZE)).outcome).toBe('restarting');
    // A boot stamped ahead of the clock (set back since) says nothing about
    // how recent that restart was, so it never blocks.
    const ahead = { at: new Date(NOW + 6 * 60 * 60_000).toISOString(), sha: null, pid: 1, uptimeMs: 0 };
    const clockSetBack = restartHarness({ lastRoll: () => rollState({ phase: 'done', verify: ahead }) });
    expect((await clockSetBack.restart(FREEZE)).outcome).toBe('restarting');
    const unreadable = restartHarness({ lastRoll: () => { throw new Error('corrupt record'); } });
    expect((await unreadable.restart(FREEZE)).outcome).toBe('restarting');
    expect(unreadable.logs.map((entry) => entry.msg)).toContain(
      'pool freeze: the roll record is unreadable — treating it as no earlier self-restart',
    );
  });

  it('a refused roll tells the owner why; a roll already running is given one report to finish, then the owner is told', async () => {
    const refused = restartHarness({
      roll: async () => rollState({ phase: 'failed', error: { phase: 'preflight', detail: 'a restart needs a complete build, but dist/main.js is missing' } }),
    });
    expect(await refused.restart(FREEZE)).toEqual({
      outcome: 'failed',
      detail: 'a restart needs a complete build, but dist/main.js is missing',
    });
    expect(refused.notices[0]?.detail).toContain('The automatic restart was refused: a restart needs a complete build, but dist/main.js is missing.');

    let rollBusy = true;
    const busy = restartHarness({ roll: async () => { if (rollBusy) throw new RollBusyError(); return rollState({}); } });
    expect(await busy.restart(FREEZE)).toEqual({ outcome: 'busy', ownerTold: false });
    expect(busy.notices).toEqual([]);
    expect(await busy.restart(FREEZE)).toEqual({ outcome: 'busy', ownerTold: true });
    expect(busy.notices).toHaveLength(1);
    expect(busy.notices[0]?.detail).toContain('A restart or update was already running and has still not finished');
    // Anything but another busy report starts the grace again.
    rollBusy = false;
    expect((await busy.restart(FREEZE)).outcome).toBe('restarting');
    rollBusy = true;
    expect(await busy.restart(FREEZE)).toEqual({ outcome: 'busy', ownerTold: false });
    expect(await busy.restart(FREEZE)).toEqual({ outcome: 'busy', ownerTold: true });
    expect(busy.notices).toHaveLength(2);
    // A later freeze gets its own grace, whatever the last one ended on.
    const later: PoolFreeze = { ...FREEZE, since: '2026-11-30T09:00:00.000Z' };
    expect(await busy.restart(later)).toEqual({ outcome: 'busy', ownerTold: false });
    expect(busy.notices).toHaveLength(2);

    const broken = restartHarness({ roll: async () => { throw new Error('controller\ndown'); } });
    expect(await broken.restart(FREEZE)).toEqual({ outcome: 'failed', detail: 'Error: controller down' });
    expect(broken.notices[0]?.detail).toContain('could not be started: Error: controller down.');
  });

  it('never rejects, even when the owner notice itself cannot be posted', async () => {
    const h = restartHarness({ enabled: false, notify: () => { throw new Error('ledger closed'); } });
    expect(await h.restart(FREEZE)).toEqual({ outcome: 'off' });
    expect(h.logs.map((entry) => entry.msg)).toContain('pool freeze: the owner notice could not be posted');
  });

  it('the owner notice is a registered owner kind with guidance and a plain-language title', () => {
    expect(ownerAttentionFor(FREEZE_UNRECOVERED_KIND)).toBe('owner-required');
    expect(() => assertOwnerCardLanguage(FREEZE_UNRECOVERED_KIND, FREEZE_UNRECOVERED_TITLE, null)).not.toThrow();
    // The after-restart note is a board FYI, never an owner stop.
    expect(ownerAttentionFor(FREEZE_RESTART_NOTE_KIND)).toBe('owner-forbidden');
  });

  it('the notice through the real notification center: one open owner row, its detail replaced by the newest report, cleared at boot', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-pool-freeze-notice-'));
    cleanupDirs.push(dir);
    const db = new LedgerDb(dir);
    try {
      const bus = new EventBus();
      const api = new LedgerApi(db.handle, { bus });
      const rang: string[] = [];
      const center = new NotificationCenter({ ledger: api, bus, onNeedsOwner: (row) => { rang.push(row.id); } });
      postFreezeUnrecovered(center, { title: FREEZE_UNRECOVERED_TITLE, detail: 'first reason' });
      postFreezeUnrecovered(center, { title: FREEZE_UNRECOVERED_TITLE, detail: 'second reason' });
      const open = api.listOpenNotificationsByKinds([FREEZE_UNRECOVERED_KIND]);
      expect(open).toHaveLength(1);
      expect(open[0]).toMatchObject({ routing: 'needs-owner', severity: 'error', title: FREEZE_UNRECOVERED_TITLE, detail: 'second reason' });
      // One card, one ring: the second report refreshes it.
      expect(rang).toEqual([open[0]?.id]);
      center.resolveExactKind(FREEZE_UNRECOVERED_KIND, 'service-boot');
      expect(api.listOpenNotificationsByKinds([FREEZE_UNRECOVERED_KIND])).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('end to end on the real roll: marker and record carry the watchdog, the next boot notes it, and the hour guard reads that boot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'gru-command-pool-freeze-'));
    cleanupDirs.push(root);
    const dataDir = join(root, 'instance');
    const repoRoot = join(root, 'deploy');
    mkdirSync(dataDir, { recursive: true });
    for (const artifact of [
      'dist/main.js', 'dist/wizard/main.js', 'dist/cli/config-generate.js', 'dist/cli/service.js',
      'dist/runtime/review-mcp-server.mjs', 'resources/perkins-code-review/policy.json',
      'tools/verify-perkins-resource.mjs', 'web/dist/index.html',
    ]) {
      mkdirSync(dirname(join(repoRoot, artifact)), { recursive: true });
      writeFileSync(join(repoRoot, artifact), 'fixture\n', 'utf-8');
    }
    const sha = 'd'.repeat(40);
    writeFileSync(join(repoRoot, 'dist', 'build-rev.json'), `${JSON.stringify({ rev: sha, committedAt: '2026-11-30T00:00:00.000Z', builtAt: '2026-11-30T00:00:00.000Z' })}\n`, 'utf-8');

    const clock = { now: NOW };
    const swaps: string[] = [];
    const commands: string[] = [];
    const controller = new RollController({
      dataDir,
      repoRoot,
      drainTimeoutMs: 900_000,
      // A restart never runs a command: git and npm would need the pool-free
      // child path, and this proves none is asked for.
      run: async (command) => { commands.push(command); return { code: 1, stdout: '', stderr: 'unexpected' }; },
      // Work in flight is cut, not waited for: nothing finishes while frozen.
      probeInFlight: async () => [{ kind: 'minion', id: 'agent-1', status: 'streaming' }],
      readBuiltSha: () => sha,
      now: () => clock.now,
      sleep: async () => { throw new Error('a self-restart must not wait on the drain'); },
      newId: () => 'roll-freeze-1',
      onSwap: (state) => { swaps.push(state.rollId); },
    });
    const notices: { title: string; detail: string }[] = [];
    const restart = createFreezeRestart({
      enabled: () => true,
      roll: (input) => controller.roll(input),
      lastRoll: () => readRollState(dataDir),
      notifyUnrecovered: (notice) => { notices.push(notice); },
      now: () => clock.now,
    });

    expect(await restart(FREEZE)).toEqual({ outcome: 'restarting', rollId: 'roll-freeze-1' });
    expect(swaps).toEqual(['roll-freeze-1']);
    expect(commands).toEqual([]);
    const marker = readRollMarker(dataDir);
    expect(marker).toMatchObject({ rollId: 'roll-freeze-1', requestedBy: 'freeze-watchdog', toSha: sha });
    expect(readRollState(dataDir)).toMatchObject({
      mode: 'restart',
      now: true,
      drain: { drained: false, waitedMs: 0, abandoned: [{ kind: 'minion', id: 'agent-1', status: 'streaming' }] },
    });

    // The relaunched process adopts the marker; its note names the freeze.
    clock.now = NOW + 60_000;
    const adoption = adoptRollMarker({ dataDir, runningSha: sha, now: () => clock.now });
    expect(adoption.marker?.requestedBy).toBe(FREEZE_RESTART_REQUESTED_BY);
    if (adoption.marker === null) throw new Error('the marker was not adopted');
    const note = freezeRestartNote(adoption.marker);
    expect(note.id).toBe('service.freeze-restart.roll-freeze-1');
    expect(note.title).toBe('Gru Command restarted itself after its background work froze');
    expect(note.detail).toContain('stopped answering at 2026-11-30T04:27:40.000Z');
    expect(note.detail).toContain('restart_on_freeze = false');

    // Frozen again 30 minutes after that boot: no second restart, the owner is told.
    clock.now = NOW + 31 * 60_000;
    expect((await restart(FREEZE)).outcome).toBe('too-soon');
    expect(swaps).toHaveLength(1);
    expect(notices).toHaveLength(1);
    // An hour after that boot the guard opens again.
    clock.now = NOW + 61 * 60_000;
    expect((await restart(FREEZE)).outcome).toBe('restarting');
    expect(swaps).toHaveLength(2);
  });
});
