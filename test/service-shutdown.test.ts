import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  FATAL_SHUTDOWN_EVENT,
  registerFatalExitHandlers,
  reportUnfinishedPredecessorShutdown,
  startServiceShutdown,
  type ServiceShutdownLogger,
  type ServiceShutdownState,
  UNFINISHED_SHUTDOWN_EVENT,
} from '../src/service-shutdown.js';
import { DISK_RECLAIM_STOP_WAIT_MS, LANE_SLIMMER_STOP_WAIT_MS, SHUTDOWN_FORCE_EXIT_MS } from '../src/shutdown-budget.js';
import { CESSATION_IDLE_TIMEOUT_MS } from '../src/runtime/pi-adapter.js';
import {
  createOwnerApprovalService,
  OWNER_APPROVAL_RECONCILE_INTERVAL_MS,
} from '../src/dispatch/owner-approvals.js';
import { SessionStore } from '../src/sessions/store.js';
import type { RuntimeRegistry } from '../src/runtime/registry.js';
import type { LedgerDb } from '../src/ledger/db.js';
import type { LedgerApi } from '../src/ledger/api.js';
import type { ServiceHandle } from '../src/server.js';
import type { WaveRunner } from '../src/dispatch/perkins.js';

/**
 * Issue #341 / R3-2: the shutdown deadline and its re-arm must be EXECUTED, not
 * asserted from source text. These tests drive the actual production
 * orchestration (`startServiceShutdown`, the function `main.ts` invokes) with a
 * recording exit and a controlled clock, so moving the re-arm after the awaited
 * runtime teardown — or shrinking the guard below a single idle bound — fails
 * here instead of passing a string check.
 */

interface LogLine {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly msg: string;
  readonly fields?: Record<string, unknown>;
}

function recordingLogger(): ServiceShutdownLogger & {
  readonly lines: LogLine[];
  debug(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
} {
  const lines: LogLine[] = [];
  return {
    lines,
    debug: (msg, fields) => { lines.push({ level: 'debug', msg, ...(fields !== undefined ? { fields } : {}) }); },
    info: (msg, fields) => { lines.push({ level: 'info', msg, ...(fields !== undefined ? { fields } : {}) }); },
    warn: (msg, fields) => { lines.push({ level: 'warn', msg, ...(fields !== undefined ? { fields } : {}) }); },
    error: (msg, fields) => { lines.push({ level: 'error', msg, ...(fields !== undefined ? { fields } : {}) }); },
  };
}

/** The ledger seam the boot report records its one durable event through. */
function recordingLedger(events: { kind: string; payload?: unknown }[]): Pick<LedgerApi, 'appendCustomEvent'> {
  return {
    appendCustomEvent: (fields: { kind: string; payload?: unknown }) => {
      events.push({ kind: fields.kind, ...(fields.payload !== undefined ? { payload: fields.payload } : {}) });
      return {} as never;
    },
  };
}

interface RunResult {
  readonly lines: readonly LogLine[];
  readonly exits: readonly number[];
  readonly exited: Promise<number>;
  readonly forced: () => boolean;
}

/** Invoke the REAL shutdown orchestration with a recording exit seam. */
function runShutdown(state: ServiceShutdownState, opts: { signal?: string; exitCode?: number } = {}): RunResult {
  const logger = recordingLogger();
  const exits: number[] = [];
  let resolveExit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
  startServiceShutdown({
    signal: opts.signal ?? 'SIGTERM',
    exitCode: opts.exitCode ?? 0,
    logger,
    state,
    serviceStop: new AbortController(),
    exit: (code) => { exits.push(code); resolveExit(code); },
  });
  return {
    lines: logger.lines,
    exits,
    exited,
    forced: () => logger.lines.some((line) => line.msg === 'shutdown timeout — forcing exit'),
  };
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

/** The teardown stages the shutdown enters, in the order it enters them (the
 * fixed plan; every stage is recorded even when its component is absent, so
 * the record is a progress cursor over the whole shutdown). */
const SHUTDOWN_STAGES = [
  'shutdown-begin',
  'chat', 'awareness', 'board', 'decisions', 'supervisor', 'bob', 'dream',
  'vector', 'vectorRaids', 'onboarding', 'ownerApprovals', 'laneSlimmer',
  'expiry', 'repoMoves', 'disk', 'silas', 'providerRecovery',
  'propertyCampaigns', 'jobExecutionStop', 'wave', 'pipeline', 'childWorkers',
  'camera', 'verify', 'deployDrift', 'repoOverview', 'runtime',
  'autopilotDrain', 'sessionStore', 'ledgerDb', 'handle',
] as const;

const shutdownRecordPath = (dataDir: string): string =>
  join(dataDir, 'sessions', 'store-shutdown-checkpoint.json');

interface DurableShutdownRecord {
  readonly pid: number;
  readonly stage: string;
  readonly stages: readonly { readonly name: string; readonly at: string }[];
  readonly terminal: { readonly outcome: string; readonly stage: string; readonly at: string } | null;
  readonly reported: { readonly at: string; readonly by_pid: number } | null;
}

const readShutdownRecord = (dataDir: string): DurableShutdownRecord =>
  JSON.parse(readFileSync(shutdownRecordPath(dataDir), 'utf-8')) as DurableShutdownRecord;

const tempDataDir = (): string => mkdtempSync(join(tmpdir(), 'gru-shutdown-record-'));
/** chmod-based failures need a non-root runner: root bypasses DAC modes. */
const PRIVILEGED_USER = typeof process.getuid === 'function' && process.getuid() === 0;

/** The store's line when a terminal write is about to be tried again. */
const TERMINAL_RETRY_LINE = 'shutdown terminal entry could not be written — trying once more';

/** The instant every forged predecessor record is stamped with. */
const FORGED_AT = '2026-11-28T19:55:26.205Z';

/** Write a predecessor's main shutdown record as that process would have left
 * it: unfinished at `chat` unless the overrides say otherwise. */
function writeForgedRecord(
  dataDir: string,
  pid: number,
  bootId: string,
  overrides: Record<string, unknown> = {},
): void {
  writeFileSync(shutdownRecordPath(dataDir), `${JSON.stringify({
    version: 1,
    phase: 'shutdown-checkpoint',
    pid,
    host: hostname(),
    bootId,
    printedAt: FORGED_AT,
    startedAt: FORGED_AT,
    generation: 1,
    stage: 'chat',
    stages: [{ name: 'shutdown-begin', at: FORGED_AT }, { name: 'chat', at: FORGED_AT }],
    terminal: null,
    reported: null,
    sessions: {},
    pendingWork: [],
    ...overrides,
  })}\n`, 'utf-8');
}

type ReportStore = Parameters<typeof reportUnfinishedPredecessorShutdown>[0]['store'];

/** Run one boot report with every probed pid answering `alive` or `gone`. */
function reportWithPids(
  answer: 'alive' | 'gone',
  store: ReportStore,
): { readonly lines: readonly LogLine[]; readonly events: readonly { kind: string; payload?: unknown }[] } {
  const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
    if (answer === 'alive') return true;
    throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
  });
  try {
    const logger = recordingLogger();
    const events: { kind: string; payload?: unknown }[] = [];
    reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) });
    return { lines: logger.lines, events };
  } finally {
    probe.mockRestore();
  }
}

/** The real store with some of the report's store calls replaced. */
function flakyStore(real: SessionStore, overrides: Partial<ReportStore>): ReportStore {
  return {
    readShutdownRecord: () => real.readShutdownRecord(),
    markShutdownRecordReported: (pid, record) => real.markShutdownRecordReported(pid, record),
    ownBootId: real.ownBootId,
    readDeferredShutdownRecords: () => real.readDeferredShutdownRecords(),
    deferShutdownRecord: (record) => real.deferShutdownRecord(record),
    clearDeferredShutdownRecord: (record) => real.clearDeferredShutdownRecord(record),
    markDeferredShutdownRecordReported: (record, pid) => real.markDeferredShutdownRecordReported(record, pid),
    ...overrides,
  };
}

/** Drive the REAL fatal handler against a store, as an uncaught error would. */
function fatalExit(store: SessionStore, error: Error): { readonly lines: readonly LogLine[]; readonly exits: readonly number[] } {
  const handlers = new Map<string, (value: unknown) => void>();
  const exits: number[] = [];
  const logger = recordingLogger();
  registerFatalExitHandlers({
    store: () => store,
    logger,
    exit: (code) => { exits.push(code); },
    on: (event, handler) => { handlers.set(event, handler); },
  });
  handlers.get('uncaughtException')?.(error);
  return { lines: logger.lines, exits };
}

function fakeStore(order: string[]): SessionStore {
  return {
    dispose: (): void => { order.push('store.dispose'); },
    persistSnapshot: (): void => { order.push('store.snapshot'); },
    // The progress record's stage/terminal writes are observed by the durable
    // record tests; these order-pinned tests only care about the teardown
    // order, so they are no-ops here rather than noise in `order`.
    recordShutdownStage: (): void => {},
    finishShutdownRecord: (): void => {},
  } as unknown as SessionStore;
}

function fakeHandle(order: string[]): ServiceHandle {
  return { stop: async (): Promise<void> => { order.push('handle.stop'); } } as unknown as ServiceHandle;
}

describe('service shutdown orchestration (issue #341, R3-2 executable)', () => {
  it('does not preempt a handle that consumes its full five-second idle bound', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const state: ServiceShutdownState = {
        registry: {
          dispose: async () => { order.push('registry.start'); await delay(CESSATION_IDLE_TIMEOUT_MS); order.push('registry.end'); },
        } as unknown as RuntimeRegistry,
        store: fakeStore(order),
        handle: fakeHandle(order),
      };
      const run = runShutdown(state);
      // The reconciled guard must outlast a single idle-proof bound, or the
      // guard's process.exit(1) fires while the (healthy, bounded) teardown is
      // still running.
      expect(SHUTDOWN_FORCE_EXIT_MS).toBeGreaterThan(CESSATION_IDLE_TIMEOUT_MS);
      await vi.advanceTimersByTimeAsync(CESSATION_IDLE_TIMEOUT_MS - 1);
      expect(run.exits).toEqual([]); // a moment before the proof, still running
      await vi.advanceTimersByTimeAsync(1);
      await run.exited;
      expect(run.exits).toEqual([0]);
      expect(run.forced()).toBe(false);
      expect(order).toEqual(['registry.start', 'registry.end', 'store.dispose', 'store.snapshot', 'handle.stop']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refreshes the runtime window so twelve seconds of earlier stages cannot consume the teardown budget', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const state: ServiceShutdownState = {
        wave: {
          shutdown: async () => { order.push('wave.start'); await delay(12_000); order.push('wave.end'); },
        } as unknown as WaveRunner,
        registry: {
          dispose: async () => { order.push('registry.start'); await delay(CESSATION_IDLE_TIMEOUT_MS); order.push('registry.end'); },
        } as unknown as RuntimeRegistry,
        store: fakeStore(order),
        handle: fakeHandle(order),
      };
      const run = runShutdown(state);
      await vi.advanceTimersByTimeAsync(12_000);
      expect(order).toContain('wave.end');
      expect(order).not.toContain('registry.end');
      expect(run.exits).toEqual([]); // the initial guard has not fired
      // Teardown runs 12s..17s; only the re-armed (refreshed) window covers it.
      await vi.advanceTimersByTimeAsync(CESSATION_IDLE_TIMEOUT_MS);
      await run.exited;
      expect(run.exits).toEqual([0]);
      expect(run.forced()).toBe(false);
      expect(order.slice(-2)).toEqual(['store.snapshot', 'handle.stop']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('still releases store resources and persists the snapshot after a disposal rejection', async () => {
    const order: string[] = [];
    const state: ServiceShutdownState = {
      registry: {
        dispose: async () => {
          order.push('registry.dispose');
          throw new AggregateError([new Error('agent-0: idle proof timed out')], 'disposal failed for 1 of 1 target(s)');
        },
      } as unknown as RuntimeRegistry,
      store: fakeStore(order),
      ledgerDb: { close: (): void => { order.push('ledger.close'); } } as unknown as LedgerDb,
      handle: fakeHandle(order),
    };
    const run = runShutdown(state);
    await run.exited;
    expect(run.exits).toEqual([0]);
    expect(run.forced()).toBe(false);
    // The registry failure must never skip lock/store release or the snapshot.
    expect(order).toEqual(['registry.dispose', 'store.dispose', 'store.snapshot', 'ledger.close', 'handle.stop']);
    expect(run.lines.some((line) => line.msg === 'directive progress/registry dispose failed')).toBe(true);
  });

  it('a genuinely stuck stage still reaches forced exit at the guard budget', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const state: ServiceShutdownState = {
        wave: { shutdown: () => new Promise<void>(() => {}) } as unknown as WaveRunner, // never settles
        registry: { dispose: async () => { order.push('registry.dispose'); } } as unknown as RuntimeRegistry,
        store: fakeStore(order),
        handle: fakeHandle(order),
      };
      const run = runShutdown(state);
      await vi.advanceTimersByTimeAsync(SHUTDOWN_FORCE_EXIT_MS - 1);
      expect(run.exits).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(run.exits).toEqual([1]);
      expect(run.forced()).toBe(true);
      expect(order).toEqual([]); // the later cleanup stages never ran
    } finally {
      vi.useRealTimers();
    }
  });

  it('a never-settling registry still reaches forced exit exactly once at the REFRESHED deadline (F60-P5)', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const state: ServiceShutdownState = {
        // An earlier stage completes well inside the first window.
        wave: {
          shutdown: async () => { order.push('wave'); await delay(5_000); },
        } as unknown as WaveRunner,
        // The runtime teardown never settles: the guard was re-armed at t=5s.
        registry: { dispose: () => new Promise<void>(() => {}) } as unknown as RuntimeRegistry,
        store: fakeStore(order),
        handle: fakeHandle(order),
      };
      const run = runShutdown(state);
      const priorStageMs = 5_000;
      await vi.advanceTimersByTimeAsync(priorStageMs);
      expect(order).toEqual(['wave']); // earlier stage done; re-arm landed here
      expect(run.exits).toEqual([]);
      // Refreshed deadline = prior-stage duration + the ORIGINAL
      // SHUTDOWN_FORCE_EXIT_MS. Minus 1ms: no early exit (a stale original
      // window would already have fired at t=15s).
      await vi.advanceTimersByTimeAsync(priorStageMs + SHUTDOWN_FORCE_EXIT_MS - 1 - priorStageMs);
      expect(run.exits).toEqual([]);
      expect(run.forced()).toBe(false);
      // ...plus 1ms: exactly ONE forced exit at the refreshed deadline.
      await vi.advanceTimersByTimeAsync(1);
      expect(run.exits).toEqual([1]);
      expect(run.forced()).toBe(true);
      // Controlled post-deadline observation: no further exit and no later
      // store/snapshot/persistence side effects.
      await vi.advanceTimersByTimeAsync(SHUTDOWN_FORCE_EXIT_MS);
      expect(run.exits).toEqual([1]);
      expect(order).toEqual(['wave']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('checkpoints pending autopilot producers before the first await and drains them only after registry disposal (#368)', async () => {
    const order: string[] = [];
    const warnings: string[] = [];
    let releaseChat!: () => void;
    const chatGate = new Promise<void>((resolve) => { releaseChat = resolve; });
    const pending = [{ operation: 'directive', jobId: 'job-1', ruleId: 'verdict-rung-fix', requestRefs: ['req-1'], agentId: null }];
    const state: ServiceShutdownState = {
      chat: { dispose: async () => { order.push('chat.dispose'); await chatGate; } } as unknown as NonNullable<ServiceShutdownState['chat']>,
      // The Plan room's streams end after chat's and before the runtime turns
      // die; a failure there never blocks the stages after it (#693).
      planRoom: { dispose: () => { order.push('planRoom.dispose'); throw new Error('a stream would not end'); } },
      autopilot: {
        pendingSnapshot: () => { order.push('autopilot.snapshot'); return pending; },
        drain: async () => { order.push('autopilot.drain'); return { settled: false, pending: 1 }; },
      } as unknown as NonNullable<ServiceShutdownState['autopilot']>,
      ledger: { appendCustomEvent: (event: { kind: string; payload: unknown }) => { order.push(`ledger.${event.kind}`); return event; } } as unknown as NonNullable<ServiceShutdownState['ledger']>,
      registry: { dispose: async () => { order.push('registry.dispose'); } } as unknown as RuntimeRegistry,
      store: {
        writeShutdownCheckpoint: (input: { pending: readonly unknown[] }) => { order.push(`store.checkpoint:${String(input.pending.length)}`); },
        recordShutdownStage: (): void => {},
        finishShutdownRecord: (): void => {},
        dispose: (): void => { order.push('store.dispose'); },
        persistSnapshot: (): void => { order.push('store.snapshot'); },
      } as unknown as SessionStore,
      handle: fakeHandle(order),
    };
    const logger = recordingLogger();
    const exits: number[] = [];
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
    startServiceShutdown({
      signal: 'SIGTERM',
      exitCode: 0,
      logger: { ...logger, warn: (msg) => { warnings.push(msg); } },
      state,
      serviceStop: new AbortController(),
      exit: (code) => { exits.push(code); resolveExit(code); },
    });
    // Synchronously, before any stage awaited: the durable checkpoint landed.
    expect(order).toEqual(['autopilot.snapshot', 'store.checkpoint:1', 'ledger.silas.shutdown-checkpoint']);
    await delay(0);
    expect(order.at(-1)).toBe('chat.dispose');
    releaseChat();
    await exited;
    expect(exits).toEqual([0]);
    expect(order.slice(3)).toEqual(['chat.dispose', 'planRoom.dispose', 'registry.dispose', 'autopilot.drain', 'store.dispose', 'store.snapshot', 'handle.stop']);
    expect(logger.lines.filter((line) => line.level === 'error')).toEqual([
      { level: 'error', msg: 'plan room shutdown failed', fields: { error: 'Error: a stream would not end' } },
    ]);
    expect(warnings).toEqual(['silas autopilot producers unsettled after disposal — ownership retained for boot reconciliation']);
  });

  it('answers the lanes\' open review waits in the runtime stage, just before the registry stops their sessions; a failure never blocks it (#704)', async () => {
    const order: string[] = [];
    const state: ServiceShutdownState = {
      chat: { dispose: async () => { order.push('chat.dispose'); } } as unknown as NonNullable<ServiceShutdownState['chat']>,
      reviewWaits: { stop: () => { order.push('reviewWaits.stop'); throw new Error('a connection would not take its answer'); } },
      registry: { dispose: async () => { order.push('registry.dispose'); } } as unknown as RuntimeRegistry,
      handle: fakeHandle(order),
    };
    const logger = recordingLogger();
    const exits: number[] = [];
    let resolveExit!: (code: number) => void;
    const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
    startServiceShutdown({
      signal: 'SIGTERM', exitCode: 0, logger, state, serviceStop: new AbortController(),
      exit: (code) => { exits.push(code); resolveExit(code); },
    });
    await exited;
    expect(exits).toEqual([0]);
    expect(order).toEqual(['chat.dispose', 'reviewWaits.stop', 'registry.dispose', 'handle.stop']);
    expect(logger.lines.filter((line) => line.level === 'error')).toEqual([
      { level: 'error', msg: 'review waits stop failed', fields: { error: 'Error: a connection would not take its answer' } },
    ]);
  });

  it('a failed checkpoint is logged and never blocks the shutdown (#368)', async () => {
    const order: string[] = [];
    const state: ServiceShutdownState = {
      autopilot: {
        pendingSnapshot: () => { throw new Error('snapshot unavailable'); },
        drain: async () => { order.push('autopilot.drain'); return { settled: true, pending: 0 }; },
      } as unknown as NonNullable<ServiceShutdownState['autopilot']>,
      handle: fakeHandle(order),
    };
    const run = runShutdown(state);
    await run.exited;
    expect(run.exits).toEqual([0]);
    expect(order).toEqual(['autopilot.drain', 'handle.stop']);
    expect(run.lines.some((line) => line.msg === 'shutdown checkpoint failed — pending ownership retained')).toBe(true);
  });

  it('stops Vector\'s raid planning and raid queue; one failing to stop never skips the other (#351)', async () => {
    const order: string[] = [];
    const state: ServiceShutdownState = {
      vector: { stop: () => { order.push('vector.stop'); throw new Error('planning timer gone'); } },
      vectorRaids: { stop: () => { order.push('vectorRaids.stop'); } },
      handle: fakeHandle(order),
    };
    const run = runShutdown(state);
    await run.exited;
    expect(run.exits).toEqual([0]);
    expect(order).toEqual(['vector.stop', 'vectorRaids.stop', 'handle.stop']);
    expect(run.lines.filter((line) => line.level === 'error').map((line) => line.msg)).toEqual(['vector raid planning stop failed']);
  });

  it('stops onboarding after the raid halves, so a stop mid-scan aborts its origin probes; a failing stop never skips what follows (#427)', async () => {
    const order: string[] = [];
    const state: ServiceShutdownState = {
      vectorRaids: { stop: () => { order.push('vectorRaids.stop'); } },
      onboarding: { stop: () => { order.push('onboarding.stop'); throw new Error('probe already gone'); } },
      handle: fakeHandle(order),
    };
    const run = runShutdown(state);
    await run.exited;
    expect(run.exits).toEqual([0]);
    expect(order).toEqual(['vectorRaids.stop', 'onboarding.stop', 'handle.stop']);
    expect(run.lines.filter((line) => line.level === 'error').map((line) => line.msg)).toEqual(['onboarding stop failed']);
  });

  it('stops the REAL owner-approval service after onboarding; its interval is cleared and a failing stop never skips what follows (#523)', async () => {
    // The object main.ts hands the shutdown orchestration is the real service,
    // so the REAL stop() must run: its reconcile interval is cleared. The
    // wrapper then throws (a stop that fails) and the stops after it still run.
    const order: string[] = [];
    const cleared: unknown[] = [];
    const armed: unknown[] = [];
    const service = createOwnerApprovalService({
      ledger: {
        listActiveOwnerApprovalIds: () => [],
        listEndedOwnerApprovalIdsWithOpenCard: () => [],
      } as unknown as Parameters<typeof createOwnerApprovalService>[0]['ledger'],
      notifications: { post: () => { throw new Error('the shutdown pin never posts a card'); } },
      bus: { subscribe: () => () => {} },
      worktrees: { listWorktrees: () => [] },
      pendingProducerBlockers: () => [],
      setInterval: ((fn: () => void, ms?: number) => {
        armed.push([fn, ms]);
        return 1 as unknown as NodeJS.Timeout;
      }) as unknown as typeof setInterval,
      clearInterval: ((timer: NodeJS.Timeout) => { cleared.push(timer); }) as unknown as typeof clearInterval,
    });
    service.start();
    expect(armed).toHaveLength(1);
    expect(armed[0]).toEqual([expect.any(Function), OWNER_APPROVAL_RECONCILE_INTERVAL_MS]);
    const state: ServiceShutdownState = {
      onboarding: { stop: () => { order.push('onboarding.stop'); } },
      ownerApprovals: { stop: () => { service.stop(); order.push('ownerApprovals.stop'); throw new Error('timer already cleared'); } },
      laneSlimmer: { stop: async () => { order.push('laneSlimmer.stop'); } },
      handle: fakeHandle(order),
    };
    const run = runShutdown(state);
    await run.exited;
    expect(run.exits).toEqual([0]);
    expect(order).toEqual(['onboarding.stop', 'ownerApprovals.stop', 'laneSlimmer.stop', 'handle.stop']);
    // The real stop cleared the real reconcile interval exactly once.
    expect(cleared).toEqual([1]);
    expect(run.lines.filter((line) => line.level === 'error').map((line) => line.msg)).toEqual(['owner approvals stop failed']);
    // Idempotent: a second stop clears nothing twice.
    service.stop();
    expect(cleared).toEqual([1]);
  });

  it('stops lane slimming after onboarding and waits for the slim pass that is running; a failing stop never skips what follows (#427)', async () => {
    const order: string[] = [];
    let finishPass!: () => void;
    const state: ServiceShutdownState = {
      onboarding: { stop: () => { order.push('onboarding.stop'); } },
      laneSlimmer: {
        stop: async () => {
          order.push('laneSlimmer.stop');
          await new Promise<void>((resolvePass) => { finishPass = resolvePass; });
          order.push('laneSlimmer.pass-finished');
          throw new Error('the pass ended in error');
        },
      },
      handle: fakeHandle(order),
    };
    const run = runShutdown(state);
    await vi.waitFor(() => expect(order).toContain('laneSlimmer.stop'));
    for (let i = 0; i < 10; i += 1) await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    expect(order).toEqual(['onboarding.stop', 'laneSlimmer.stop']);
    finishPass();
    await run.exited;
    expect(run.exits).toEqual([0]);
    expect(order).toEqual(['onboarding.stop', 'laneSlimmer.stop', 'laneSlimmer.pass-finished', 'handle.stop']);
    expect(run.lines.filter((line) => line.level === 'error').map((line) => line.msg)).toEqual(['lane slimming stop failed']);
  });

  it('stops expiry and the moved-repository follow-through after lane slimming; a failing stop never skips what follows (#427 PR 2b)', async () => {
    const order: string[] = [];
    const state: ServiceShutdownState = {
      laneSlimmer: { stop: async () => { order.push('laneSlimmer.stop'); } },
      expiry: { stop: () => { order.push('expiry.stop'); throw new Error('timer gone'); } },
      repoMoves: { stop: () => { order.push('repoMoves.stop'); } },
      handle: fakeHandle(order),
    };
    const run = runShutdown(state);
    await run.exited;
    expect(run.exits).toEqual([0]);
    expect(order).toEqual(['laneSlimmer.stop', 'expiry.stop', 'repoMoves.stop', 'handle.stop']);
    expect(run.lines.filter((line) => line.level === 'error').map((line) => line.msg)).toEqual(['expiry stop failed']);
  });

  it('stops the disk budget after the moved-repository follow-through and waits for its reclaim step in flight; a failing stop never skips what follows (#427 PR 3)', async () => {
    const order: string[] = [];
    let finishStep!: () => void;
    const state: ServiceShutdownState = {
      repoMoves: { stop: () => { order.push('repoMoves.stop'); } },
      disk: {
        stop: async () => {
          order.push('disk.stop');
          await new Promise<void>((resolveStep) => { finishStep = resolveStep; });
          order.push('disk.step-finished');
          throw new Error('the step ended in error');
        },
      },
      handle: fakeHandle(order),
    };
    const run = runShutdown(state);
    await vi.waitFor(() => expect(order).toContain('disk.stop'));
    for (let i = 0; i < 10; i += 1) await new Promise((resolveTick) => setTimeout(resolveTick, 0));
    expect(order).toEqual(['repoMoves.stop', 'disk.stop']);
    finishStep();
    await run.exited;
    expect(run.exits).toEqual([0]);
    expect(order).toEqual(['repoMoves.stop', 'disk.stop', 'disk.step-finished', 'handle.stop']);
    expect(run.lines.filter((line) => line.level === 'error').map((line) => line.msg)).toEqual(['disk budget stop failed']);
  });

  it('waits for a slow disk reclaim step at most its bound, well inside the force-exit budget, then goes on (#427 PR 3)', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const state: ServiceShutdownState = {
        // A release whose git never returns in time.
        disk: { stop: async () => { order.push('disk.stop'); await new Promise<void>(() => {}); } },
        handle: fakeHandle(order),
      };
      expect(DISK_RECLAIM_STOP_WAIT_MS).toBeLessThan(SHUTDOWN_FORCE_EXIT_MS / 2);
      const run = runShutdown(state);
      await vi.advanceTimersByTimeAsync(DISK_RECLAIM_STOP_WAIT_MS - 1);
      expect(order).toEqual(['disk.stop']);
      await vi.advanceTimersByTimeAsync(1);
      await run.exited;
      expect(run.exits).toEqual([0]);
      expect(run.forced()).toBe(false);
      expect(order).toEqual(['disk.stop', 'handle.stop']);
      expect(run.lines.filter((line) => line.level === 'warn').map((line) => line.msg)).toEqual([
        'the disk budget did not stop in time; shutdown goes on (a release keeps its records first, and a lane slimmed part way is restored by its next turn)',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits for a slow lane-slimming pass at most its bound, well inside the force-exit budget, then goes on (#427)', async () => {
    vi.useFakeTimers();
    try {
      const order: string[] = [];
      const state: ServiceShutdownState = {
        // A pass deleting a huge folder that never finishes in time.
        laneSlimmer: { stop: async () => { order.push('laneSlimmer.stop'); await new Promise<void>(() => {}); } },
        handle: fakeHandle(order),
      };
      expect(LANE_SLIMMER_STOP_WAIT_MS).toBeLessThan(SHUTDOWN_FORCE_EXIT_MS / 2);
      const run = runShutdown(state);
      await vi.advanceTimersByTimeAsync(LANE_SLIMMER_STOP_WAIT_MS - 1);
      expect(order).toEqual(['laneSlimmer.stop']);
      await vi.advanceTimersByTimeAsync(1);
      await run.exited;
      expect(run.exits).toEqual([0]);
      expect(run.forced()).toBe(false);
      expect(order).toEqual(['laneSlimmer.stop', 'handle.stop']);
      expect(run.lines.filter((line) => line.level === 'warn').map((line) => line.msg)).toEqual([
        'lane slimming did not stop in time; shutdown goes on (a lane slimmed part way is restored by its next turn)',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('records every teardown stage as it begins, and a process stopped mid-way leaves the last stage it reached', async () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    let releaseWave!: () => void;
    const waveGate = new Promise<void>((resolveWave) => { releaseWave = resolveWave; });
    try {
      const state: ServiceShutdownState = {
        store,
        wave: { shutdown: () => waveGate } as unknown as WaveRunner,
        handle: fakeHandle([]),
      };
      const run = runShutdown(state);
      // The wave stage is running and has not settled: the durable record's
      // LAST stage is exactly the stage the process is in.
      await vi.waitFor(() => {
        expect(readShutdownRecord(dataDir).stages.at(-1)?.name).toBe('wave');
      });
      const midWay = readShutdownRecord(dataDir);
      expect(midWay.terminal).toBeNull();
      expect(midWay.stages.map((entry) => entry.name)).toEqual([
        ...SHUTDOWN_STAGES.slice(0, SHUTDOWN_STAGES.indexOf('wave') + 1),
      ]);
      expect(midWay.pid).toBe(process.pid);
      releaseWave();
      await run.exited;
      expect(run.exits).toEqual([0]);
      const finished = readShutdownRecord(dataDir);
      expect(finished.stages.map((entry) => entry.name)).toEqual([...SHUTDOWN_STAGES]);
      expect(finished.terminal).toMatchObject({ outcome: 'complete', stage: 'handle' });
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('the forced-exit guard names the stage it interrupted and records a forced terminal entry', async () => {
    vi.useFakeTimers();
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    try {
      const state: ServiceShutdownState = {
        store,
        wave: { shutdown: () => new Promise<void>(() => {}) } as unknown as WaveRunner,
        handle: fakeHandle([]),
      };
      const run = runShutdown(state);
      await vi.advanceTimersByTimeAsync(SHUTDOWN_FORCE_EXIT_MS - 1);
      expect(run.exits).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(run.exits).toEqual([1]);
      const forced = run.lines.find((line) => line.msg === 'shutdown timeout — forcing exit');
      expect(forced?.level).toBe('error');
      expect(forced?.fields).toMatchObject({ signal: 'SIGTERM', stage: 'wave' });
      expect(readShutdownRecord(dataDir).terminal).toMatchObject({ outcome: 'forced', stage: 'wave' });
    } finally {
      vi.useRealTimers();
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a boot reports a predecessor whose shutdown never reached a terminal record — once, naming pid and last stage', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const startedAt = '2026-11-28T19:55:26.205Z';
    // A pid no process can hold: the predecessor is positively absent, the
    // same proof the lock reclaim uses.
    const absentPid = 2_000_000_000;
    writeFileSync(recordPath, `${JSON.stringify({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid: absentPid,
      host: hostname(),
      bootId: 'predecessor-boot',
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'wave',
      stages: [
        { name: 'shutdown-begin', at: startedAt },
        { name: 'chat', at: '2026-11-28T19:55:26.400Z' },
        { name: 'wave', at: '2026-11-28T19:55:27.000Z' },
      ],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
    })}\n`, 'utf-8');
    try {
      const logger = recordingLogger();
      const events: { kind: string; payload?: unknown }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) });
      // One explicit line, naming the pid and the last recorded stage.
      expect(logger.lines).toHaveLength(1);
      const line = logger.lines[0]!;
      expect(line.level).toBe('warn');
      expect(line.msg).toContain(String(absentPid));
      expect(line.msg).toContain('wave');
      expect(line.fields).toMatchObject({
        predecessor_pid: absentPid,
        predecessor_host: hostname(),
        local_host: hostname(),
        stage: 'wave',
        started_at: startedAt,
      });
      // One service event through the ledger, naming the process and the host.
      expect(events).toEqual([{
        kind: UNFINISHED_SHUTDOWN_EVENT,
        payload: {
          pid: absentPid,
          host: hostname(),
          stage: 'wave',
          started_at: startedAt,
          boot_id: 'predecessor-boot',
        },
      }]);
      // Marked reported, so the next boot does not repeat it.
      expect(readShutdownRecord(dataDir).reported).toMatchObject({ by_pid: process.pid });
      const secondLogger = recordingLogger();
      const secondEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({
        store,
        logger: secondLogger,
        ledger: recordingLedger(secondEvents),
      });
      expect(secondLogger.lines).toEqual([]);
      expect(secondEvents).toEqual([]);
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a boot stays silent for a record whose pid is alive on this host, and reports the same record once it is absent', () => {
    // A second start can reach the boot check while the previous process is
    // still draining (gru restart). A live pid means the shutdown is still in
    // progress: no report and no marker. The same record with a positively
    // absent pid IS a predecessor and is reported.
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const startedAt = '2026-11-28T19:55:26.205Z';
    const drainingPid = 999_999_995;
    const writeRecord = (overrides: Record<string, unknown> = {}): void => {
      writeFileSync(recordPath, `${JSON.stringify({
        version: 1,
        phase: 'shutdown-checkpoint',
        pid: drainingPid,
        host: hostname(),
        bootId: 'still-draining-boot',
        printedAt: startedAt,
        startedAt,
        generation: 1,
        stage: 'chat',
        stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'chat', at: startedAt }],
        terminal: null,
        reported: null,
        sessions: {},
        pendingWork: [],
        ...overrides,
      })}\n`, 'utf-8');
    };
    try {
      writeRecord();
      const alive = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        const logger = recordingLogger();
        const events: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) });
        expect(logger.lines).toEqual([]);
        expect(events).toEqual([]);
        expect(readShutdownRecord(dataDir).reported).toBeNull();
      } finally {
        alive.mockRestore();
      }
      // The same record, same host and stage, with a positively absent pid.
      writeRecord();
      const absent = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
      });
      try {
        const logger = recordingLogger();
        const events: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) });
        expect(logger.lines).toHaveLength(1);
        expect(logger.lines[0]?.fields).toMatchObject({ predecessor_pid: drainingPid, stage: 'chat' });
        expect(events).toEqual([expect.objectContaining({ kind: UNFINISHED_SHUTDOWN_EVENT })]);
        expect(readShutdownRecord(dataDir).reported).not.toBeNull();
      } finally {
        absent.mockRestore();
      }
      // S4: EPERM means the process EXISTS and is not ours — alive. The boot
      // must neither report it nor mark it; the record is carried forward so
      // this process's checkpoint cannot destroy it.
      writeRecord({ pid: 999_999_994 });
      const denied = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      });
      try {
        const logger = recordingLogger();
        const events: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) });
        expect(logger.lines).toEqual([]);
        expect(events).toEqual([]);
        expect(readShutdownRecord(dataDir).reported).toBeNull();
        const carried = store.readDeferredShutdownRecords();
        if (carried.state !== 'ok') throw new Error(`expected a carried entry, got ${carried.state}`);
        const carriedEntry = carried.entries.find((entry) => entry.record.pid === 999_999_994);
        expect(carriedEntry).toBeDefined();
        // Fixture cleanup: this phase's carried entry is not the foreign
        // phase's subject.
        store.clearDeferredShutdownRecord(carriedEntry!.record);
      } finally {
        denied.mockRestore();
      }
      // A record from ANOTHER host cannot be a live local predecessor: it is
      // reported, and both hosts are named so the pid is never mistaken for a
      // local one.
      writeRecord({ host: 'other-host.example', pid: process.pid, bootId: 'foreign-predecessor' });
      const foreignLogger = recordingLogger();
      const foreignEvents: { kind: string; payload?: unknown }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger: foreignLogger, ledger: recordingLedger(foreignEvents) });
      expect(foreignLogger.lines).toHaveLength(1);
      expect(foreignLogger.lines[0]?.msg).toContain('other-host.example');
      expect(foreignLogger.lines[0]?.fields).toMatchObject({
        predecessor_host: 'other-host.example',
        local_host: hostname(),
      });
      expect(foreignEvents).toEqual([
        expect.objectContaining({ kind: UNFINISHED_SHUTDOWN_EVENT }),
      ]);
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a record naming this process\'s own pid is a predecessor (pid reuse), not a live drain', () => {
    // A reboot or an in-place re-exec can hand this boot the dead
    // predecessor's pid. A successful self-probe must not hide that record:
    // this process has not begun a shutdown at boot, so the record is an
    // earlier process's.
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const startedAt = '2026-11-28T19:55:26.205Z';
    writeFileSync(recordPath, `${JSON.stringify({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid: process.pid,
      host: hostname(),
      bootId: 'predecessor-with-a-reused-pid',
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'wave',
      stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'wave', at: startedAt }],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
    })}\n`, 'utf-8');
    try {
      const logger = recordingLogger();
      const events: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) });
      expect(logger.lines).toHaveLength(1);
      expect(logger.lines[0]?.fields).toMatchObject({ predecessor_pid: process.pid, stage: 'wave' });
      expect(events).toEqual([expect.objectContaining({ kind: UNFINISHED_SHUTDOWN_EVENT })]);
      // A record carrying THIS store's own boot identity is this process's own
      // record, not a predecessor (defensive: the boot has not begun one).
      writeFileSync(recordPath, `${JSON.stringify({
        version: 1,
        phase: 'shutdown-checkpoint',
        pid: process.pid,
        host: hostname(),
        bootId: store.ownBootId,
        printedAt: startedAt,
        startedAt,
        generation: 1,
        stage: 'wave',
        stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'wave', at: startedAt }],
        terminal: null,
        reported: null,
        sessions: {},
        pendingWork: [],
      })}\n`, 'utf-8');
      const ownLogger = recordingLogger();
      const ownEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger: ownLogger, ledger: recordingLedger(ownEvents) });
      expect(ownLogger.lines).toEqual([]);
      expect(ownEvents).toEqual([]);
      expect(readShutdownRecord(dataDir).reported).toBeNull();
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a declined predecessor record is carried forward and the next boot reports it after this process\'s shutdown (amendment #7)', async () => {
    const dataDir = tempDataDir();
    const writer = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const deferredPath = join(dataDir, 'sessions', 'store-shutdown-deferred.json');
    const startedAt = '2026-11-28T19:55:26.205Z';
    const drainingPid = 999_999_993;
    writeFileSync(recordPath, `${JSON.stringify({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid: drainingPid,
      host: hostname(),
      bootId: 'draining-predecessor',
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'chat',
      stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'chat', at: startedAt }],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
    })}\n`, 'utf-8');
    const alive = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      // Boot 1: the recorded pid is alive -> the report DECLINES and carries
      // the record forward.
      const bootLogger = recordingLogger();
      const bootEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store: writer, logger: bootLogger, ledger: recordingLedger(bootEvents) });
      expect(bootLogger.lines).toEqual([]);
      expect(bootEvents).toEqual([]);
      expect(existsSync(deferredPath)).toBe(true);
      // This process's own shutdown replaces the MAIN record; the carried copy
      // must survive it (the shutdown's own re-report also declines while the
      // pid is still alive).
      const state: ServiceShutdownState = {
        store: writer,
        predecessorReport: () => {
          reportUnfinishedPredecessorShutdown({ store: writer, logger: bootLogger, ledger: recordingLedger(bootEvents) });
        },
        handle: fakeHandle([]),
      };
      const run = runShutdown(state);
      await run.exited;
      expect(run.exits).toEqual([0]);
      expect(existsSync(deferredPath)).toBe(true);
      expect(readShutdownRecord(dataDir).terminal).toMatchObject({ outcome: 'complete' });
    } finally {
      alive.mockRestore();
    }
    // A later boot proves the pid gone: it reports the carried record once and
    // clears the copy; the main record (our complete shutdown) stays silent.
    const nextBoot = new SessionStore(dataDir, { log: () => {} });
    const gone = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
    });
    try {
      const laterLogger = recordingLogger();
      const laterEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store: nextBoot, logger: laterLogger, ledger: recordingLedger(laterEvents) });
      expect(laterLogger.lines).toHaveLength(1);
      expect(laterLogger.lines[0]?.fields).toMatchObject({ predecessor_pid: drainingPid, stage: 'chat' });
      expect(laterEvents).toEqual([expect.objectContaining({ kind: UNFINISHED_SHUTDOWN_EVENT })]);
      expect(existsSync(deferredPath)).toBe(false);
      // A second later boot has nothing left to report.
      const quietLogger = recordingLogger();
      const quietEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store: nextBoot, logger: quietLogger, ledger: recordingLedger(quietEvents) });
      expect(quietLogger.lines).toEqual([]);
      expect(quietEvents).toEqual([]);
    } finally {
      gone.mockRestore();
      writer.dispose();
      nextBoot.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a predecessor that advances or finishes after the deferral is reported once with its CURRENT state, never as unfinished (amendment #10)', () => {
    const startedAt = '2026-11-28T19:55:26.205Z';
    const drainingPid = 999_999_992;
    const record = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid: drainingPid,
      host: hostname(),
      bootId: 'draining-predecessor',
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'chat',
      stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'chat', at: startedAt }],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
      ...overrides,
    });
    const deferredPath = (dataDir: string): string => join(dataDir, 'sessions', 'store-shutdown-deferred.json');

    // Phase 1: a predecessor deferred at 'chat' that then ADVANCES to 'wave'
    // and dies without a terminal. The main record is authoritative.
    const dataDir = tempDataDir();
    const writer = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    try {
      writeFileSync(recordPath, `${JSON.stringify(record())}\n`, 'utf-8');
      const alive = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        reportUnfinishedPredecessorShutdown({
          store: writer,
          logger: recordingLogger(),
          ledger: recordingLedger([]),
        });
      } finally {
        alive.mockRestore();
      }
      expect(existsSync(deferredPath(dataDir))).toBe(true);
      // The predecessor advanced after the deferral and died at 'wave'.
      writeFileSync(recordPath, `${JSON.stringify(record({
        stage: 'wave',
        stages: [
          { name: 'shutdown-begin', at: startedAt },
          { name: 'chat', at: startedAt },
          { name: 'wave', at: '2026-11-28T19:55:27.000Z' },
        ],
      }))}\n`, 'utf-8');
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      const gone = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
      });
      try {
        const logger = recordingLogger();
        const events: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store: nextBoot, logger, ledger: recordingLedger(events) });
        // One line, with the CURRENT stage (never the stale snapshot's 'chat').
        expect(logger.lines).toHaveLength(1);
        expect(logger.lines[0]?.fields).toMatchObject({ predecessor_pid: drainingPid, stage: 'wave' });
        expect(events).toEqual([expect.objectContaining({ kind: UNFINISHED_SHUTDOWN_EVENT })]);
        expect(existsSync(deferredPath(dataDir))).toBe(false);
        // A second boot reports nothing more: never twice.
        const againLogger = recordingLogger();
        const againEvents: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store: nextBoot, logger: againLogger, ledger: recordingLedger(againEvents) });
        expect(againLogger.lines).toEqual([]);
        expect(againEvents).toEqual([]);
      } finally {
        gone.mockRestore();
        nextBoot.dispose();
      }
    } finally {
      writer.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }

    // Phase 2: the predecessor FINISHES after the deferral. The snapshot must
    // not be reported as an unfinished shutdown.
    const finishedDir = tempDataDir();
    const finishedWriter = new SessionStore(finishedDir, { log: () => {} });
    const finishedRecordPath = shutdownRecordPath(finishedDir);
    try {
      writeFileSync(finishedRecordPath, `${JSON.stringify(record())}\n`, 'utf-8');
      const alive = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        reportUnfinishedPredecessorShutdown({
          store: finishedWriter,
          logger: recordingLogger(),
          ledger: recordingLedger([]),
        });
      } finally {
        alive.mockRestore();
      }
      expect(existsSync(deferredPath(finishedDir))).toBe(true);
      writeFileSync(finishedRecordPath, `${JSON.stringify(record({
        stage: 'handle',
        stages: [
          { name: 'shutdown-begin', at: startedAt },
          { name: 'chat', at: startedAt },
          { name: 'handle', at: '2026-11-28T19:55:29.000Z' },
        ],
        terminal: { outcome: 'complete', stage: 'handle', at: '2026-11-28T19:55:29.500Z' },
      }))}\n`, 'utf-8');
      const nextBoot = new SessionStore(finishedDir, { log: () => {} });
      const gone = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
      });
      try {
        const logger = recordingLogger();
        const events: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store: nextBoot, logger, ledger: recordingLedger(events) });
        expect(logger.lines).toEqual([]);
        expect(events).toEqual([]);
        expect(existsSync(deferredPath(finishedDir))).toBe(false);
      } finally {
        gone.mockRestore();
        nextBoot.dispose();
      }
    } finally {
      finishedWriter.dispose();
      rmSync(finishedDir, { recursive: true, force: true });
    }
  });

  it('a second deferral of a DIFFERENT predecessor never destroys the first (amendment #10)', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const deferredPath = join(dataDir, 'sessions', 'store-shutdown-deferred.json');
    const startedAt = '2026-11-28T19:55:26.205Z';
    const forged = (pid: number, bootId: string): Record<string, unknown> => ({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid,
      host: hostname(),
      bootId,
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'chat',
      stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'chat', at: startedAt }],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
    });
    const alive = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      // Predecessor A is declined and carried forward...
      writeFileSync(recordPath, `${JSON.stringify(forged(999_999_980, 'predecessor-a'))}\n`, 'utf-8');
      reportUnfinishedPredecessorShutdown({ store, logger: recordingLogger(), ledger: recordingLedger([]) });
      // ...then predecessor B is declined too: A's entry must survive.
      writeFileSync(recordPath, `${JSON.stringify(forged(999_999_981, 'predecessor-b'))}\n`, 'utf-8');
      reportUnfinishedPredecessorShutdown({ store, logger: recordingLogger(), ledger: recordingLedger([]) });
      const deferred = store.readDeferredShutdownRecords();
      if (deferred.state !== 'ok') throw new Error(`expected a carried-forward index, got ${deferred.state}`);
      expect(deferred.entries.map((entry) => entry.record.bootId).sort()).toEqual(['predecessor-a', 'predecessor-b']);
    } finally {
      alive.mockRestore();
    }
    // Both are reported once each when both pids are gone.
    const gone = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
    });
    try {
      const logger = recordingLogger();
      const events: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) });
      expect(logger.lines).toHaveLength(2);
      expect(logger.lines.map((line) => line.fields?.['predecessor_pid']).sort()).toEqual([999_999_980, 999_999_981]);
      expect(events).toHaveLength(2);
      expect(existsSync(deferredPath)).toBe(false);
    } finally {
      gone.mockRestore();
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a predecessor that advances after the deferral is carried forward as its CURRENT stage through this process\'s shutdown (amendment #14 / S3)', async () => {
    const dataDir = tempDataDir();
    const writer = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const deferredPath = join(dataDir, 'sessions', 'store-shutdown-deferred.json');
    const startedAt = '2026-11-28T19:55:26.205Z';
    const drainingPid = 999_999_989;
    const writeMain = (stage: string, stages: { name: string; at: string }[]): void => {
      writeFileSync(recordPath, `${JSON.stringify({
        version: 1,
        phase: 'shutdown-checkpoint',
        pid: drainingPid,
        host: hostname(),
        bootId: 'refreshed-predecessor',
        printedAt: startedAt,
        startedAt,
        generation: 1,
        stage,
        stages,
        terminal: null,
        reported: null,
        sessions: {},
        pendingWork: [],
      })}\n`, 'utf-8');
    };
    const alive = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      // Boot 1 defers the predecessor while it is at 'chat'.
      writeMain('chat', [{ name: 'shutdown-begin', at: startedAt }, { name: 'chat', at: startedAt }]);
      reportUnfinishedPredecessorShutdown({ store: writer, logger: recordingLogger(), ledger: recordingLedger([]) });
      expect(existsSync(deferredPath)).toBe(true);
      // The predecessor ADVANCES (still draining) before this process shuts
      // down: the shutdown-time re-report must refresh the carried copy with
      // the current state, or the next boot would name the stale stage.
      writeMain('wave', [
        { name: 'shutdown-begin', at: startedAt },
        { name: 'chat', at: startedAt },
        { name: 'wave', at: '2026-11-28T19:55:27.000Z' },
      ]);
      const shutdownLogger = recordingLogger();
      // The report itself brings the carried copy up to date, before anything
      // replaces the main record.
      reportUnfinishedPredecessorShutdown({ store: writer, logger: shutdownLogger, ledger: recordingLedger([]) });
      const refreshed = writer.readDeferredShutdownRecords();
      if (refreshed.state !== 'ok') throw new Error(`expected the carried index, got ${refreshed.state}`);
      expect(refreshed.entries.map((entry) => entry.record.stage)).toEqual(['wave']);
      const state: ServiceShutdownState = {
        store: writer,
        predecessorReport: () => {
          reportUnfinishedPredecessorShutdown({ store: writer, logger: shutdownLogger, ledger: recordingLedger([]) });
        },
        handle: fakeHandle([]),
      };
      const run = runShutdown(state);
      await run.exited;
      expect(run.exits).toEqual([0]);
    } finally {
      alive.mockRestore();
    }
    // The next boot proves the predecessor gone and names the ADVANCED stage.
    const nextBoot = new SessionStore(dataDir, { log: () => {} });
    const gone = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
    });
    try {
      const logger = recordingLogger();
      const events: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store: nextBoot, logger, ledger: recordingLedger(events) });
      expect(logger.lines).toHaveLength(1);
      expect(logger.lines[0]?.fields).toMatchObject({ predecessor_pid: drainingPid, stage: 'wave' });
      expect(events).toEqual([expect.objectContaining({ kind: UNFINISHED_SHUTDOWN_EVENT })]);
      expect(existsSync(deferredPath)).toBe(false);
    } finally {
      gone.mockRestore();
      writer.dispose();
      nextBoot.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a boot says nothing for a terminal record, and logs absent or unparseable evidence only at debug', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const base = {
      version: 1,
      phase: 'shutdown-checkpoint',
      pid: 2_000_000_000,
      host: hostname(),
      bootId: 'finished-predecessor',
      printedAt: '2026-11-24T18:43:05.000Z',
      startedAt: '2026-11-24T18:43:05.000Z',
      generation: 1,
      stage: 'handle',
      stages: [{ name: 'shutdown-begin', at: '2026-11-24T18:43:05.000Z' }, { name: 'handle', at: '2026-11-24T18:43:08.000Z' }],
      reported: null,
      sessions: {},
      pendingWork: [],
    };
    try {
      writeFileSync(recordPath, `${JSON.stringify({
        ...base,
        terminal: { outcome: 'complete', stage: 'handle', at: '2026-11-24T18:43:09.000Z' },
      })}\n`, 'utf-8');
      const terminalLogger = recordingLogger();
      const terminalEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger: terminalLogger, ledger: recordingLedger(terminalEvents) });
      expect(terminalLogger.lines).toEqual([]);
      expect(terminalEvents).toEqual([]);
      // An earlier release's checkpoint carries no progress cursor: no
      // predecessor evidence, debug only.
      writeFileSync(recordPath, `${JSON.stringify({
        phase: 'shutdown-checkpoint',
        printedAt: '2026-11-01T00:00:00.000Z',
        bootId: 'legacy-process',
        sessions: {},
        pendingWork: [],
      })}\n`, 'utf-8');
      const legacyLogger = recordingLogger();
      reportUnfinishedPredecessorShutdown({ store, logger: legacyLogger, ledger: recordingLedger([]) });
      expect(legacyLogger.lines).toEqual([expect.objectContaining({ level: 'debug' })]);
      expect(legacyLogger.lines[0]?.fields).toMatchObject({ state: 'legacy' });
      // An unparseable record is no predecessor evidence either, and the debug
      // line names the file an operator must inspect. It is never rewritten.
      writeFileSync(recordPath, 'not-json-at-all', 'utf-8');
      const corruptLogger = recordingLogger();
      const corruptEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger: corruptLogger, ledger: recordingLedger(corruptEvents) });
      expect(corruptLogger.lines).toEqual([expect.objectContaining({ level: 'debug' })]);
      expect(corruptLogger.lines[0]?.fields).toMatchObject({ state: 'corrupt' });
      expect(String(corruptLogger.lines[0]?.fields?.['detail'])).toContain(recordPath);
      expect(readFileSync(recordPath, 'utf-8')).toBe('not-json-at-all');
      expect(corruptEvents).toEqual([]);
      // A pid outside the OS pid range cannot be a real predecessor identity.
      writeFileSync(recordPath, `${JSON.stringify({
        version: 1,
        phase: 'shutdown-checkpoint',
        pid: 2_147_483_648,
        host: hostname(),
        bootId: 'out-of-range',
        printedAt: '2026-11-01T00:00:00.000Z',
        startedAt: '2026-11-01T00:00:00.000Z',
        generation: 1,
        stage: 'shutdown-begin',
        stages: [{ name: 'shutdown-begin', at: '2026-11-01T00:00:00.000Z' }],
        terminal: null,
        reported: null,
        sessions: {},
        pendingWork: [],
      })}\n`, 'utf-8');
      const rangeLogger = recordingLogger();
      const rangeEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger: rangeLogger, ledger: recordingLedger(rangeEvents) });
      expect(rangeLogger.lines).toEqual([expect.objectContaining({ level: 'debug' })]);
      expect(rangeLogger.lines[0]?.fields).toMatchObject({ state: 'corrupt' });
      expect(rangeEvents).toEqual([]);
      // First boot: the absent case.
      rmSync(recordPath);
      const missingLogger = recordingLogger();
      reportUnfinishedPredecessorShutdown({ store, logger: missingLogger, ledger: recordingLedger([]) });
      expect(missingLogger.lines).toEqual([expect.objectContaining({ level: 'debug' })]);
      expect(missingLogger.lines[0]?.fields).toMatchObject({ state: 'missing' });
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a failed durable service-event append leaves the record unmarked so a later boot retries the event', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const startedAt = '2026-11-28T19:55:26.205Z';
    writeFileSync(recordPath, `${JSON.stringify({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid: 2_000_000_000,
      host: hostname(),
      bootId: 'predecessor-boot',
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'wave',
      stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'wave', at: startedAt }],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
    })}\n`, 'utf-8');
    try {
      const logger = recordingLogger();
      const failingLedger = {
        appendCustomEvent: () => { throw new Error('ledger closed'); },
      } as unknown as Pick<LedgerApi, 'appendCustomEvent'>;
      reportUnfinishedPredecessorShutdown({ store, logger, ledger: failingLedger });
      expect(logger.lines.map((line) => line.level)).toEqual(['warn', 'error']);
      expect(logger.lines[1]?.msg).toContain('leaving the record unmarked');
      // The durable event is the record of record: without it the report is
      // unfinished, so the marker is absent and a later boot reports again.
      expect(readShutdownRecord(dataDir).reported).toBeNull();
      const retryLogger = recordingLogger();
      const retryEvents: { kind: string; payload?: unknown }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger: retryLogger, ledger: recordingLedger(retryEvents) });
      expect(retryLogger.lines).toHaveLength(1);
      expect(retryEvents).toHaveLength(1);
      expect(readShutdownRecord(dataDir).reported).toMatchObject({ by_pid: process.pid });
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a marker that cannot be written is logged and never throws into the boot', () => {
    const dataDir = tempDataDir();
    const real = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const startedAt = '2026-11-28T19:55:26.205Z';
    writeFileSync(recordPath, `${JSON.stringify({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid: 2_000_000_000,
      host: hostname(),
      bootId: 'predecessor-boot',
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'wave',
      stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'wave', at: startedAt }],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
    })}\n`, 'utf-8');
    const read = real.readShutdownRecord();
    expect(read.state).toBe('ok');
    const store = {
      readShutdownRecord: () => read,
      markShutdownRecordReported: () => { throw new Error('sessions dir is read-only'); },
      ownBootId: 'next-boot-identity',
      readDeferredShutdownRecords: () => ({ state: 'missing' as const }),
      deferShutdownRecord: () => {},
      clearDeferredShutdownRecord: () => {},
      markDeferredShutdownRecordReported: () => {},
    } as unknown as Pick<
      SessionStore,
      | 'readShutdownRecord'
      | 'markShutdownRecordReported'
      | 'ownBootId'
      | 'readDeferredShutdownRecords'
      | 'deferShutdownRecord'
      | 'clearDeferredShutdownRecord'
      | 'markDeferredShutdownRecordReported'
    >;
    try {
      const logger = recordingLogger();
      const events: { kind: string }[] = [];
      expect(() => reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) }))
        .not.toThrow();
      expect(logger.lines.map((line) => line.level)).toEqual(['warn', 'error']);
      expect(logger.lines[1]?.msg).toContain('could not be marked reported');
      expect(events).toHaveLength(1);
    } finally {
      real.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a failing stage record is logged and never stops the shutdown or skips a later stage', async () => {
    const order: string[] = [];
    const state: ServiceShutdownState = {
      store: {
        recordShutdownStage: (stage: string) => {
          if (stage === 'board') throw new Error('sessions dir is full');
        },
        finishShutdownRecord: (outcome: string) => { order.push(`record.terminal:${outcome}`); },
        dispose: (): void => { order.push('store.dispose'); },
        persistSnapshot: (): void => { order.push('store.snapshot'); },
      } as unknown as SessionStore,
      board: { dispose: async () => { order.push('board.dispose'); } } as unknown as NonNullable<ServiceShutdownState['board']>,
      pipeline: { dispose: () => { order.push('pipeline.dispose'); } } as unknown as NonNullable<ServiceShutdownState['pipeline']>,
      handle: fakeHandle(order),
    };
    const run = runShutdown(state);
    await run.exited;
    expect(run.exits).toEqual([0]);
    expect(run.lines.filter((line) => line.msg === 'shutdown stage record failed').map((line) => line.fields?.['stage']))
      .toEqual(['board']);
    expect(order).toEqual([
      'board.dispose',
      'pipeline.dispose',
      'store.dispose',
      'store.snapshot',
      'handle.stop',
      'record.terminal:complete',
    ]);
  });

  it('a failing terminal write never keeps a forced exit from happening', async () => {
    vi.useFakeTimers();
    try {
      const state: ServiceShutdownState = {
        store: {
          recordShutdownStage: (): void => {},
          finishShutdownRecord: (): void => { throw new Error('shutdown record file vanished'); },
          dispose: (): void => {},
          persistSnapshot: (): void => {},
        } as unknown as SessionStore,
        wave: { shutdown: () => new Promise<void>(() => {}) } as unknown as WaveRunner,
        handle: fakeHandle([]),
      };
      const run = runShutdown(state);
      await vi.advanceTimersByTimeAsync(SHUTDOWN_FORCE_EXIT_MS);
      expect(run.exits).toEqual([1]);
      expect(run.lines.some((line) => line.msg === 'shutdown timeout — forcing exit')).toBe(true);
      expect(run.lines.filter((line) => line.msg === 'shutdown record terminal write failed').map((line) => line.fields?.['outcome']))
        .toEqual(['forced']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failed teardown records the failed terminal entry, and the next boot stays silent about it', async () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    try {
      const state: ServiceShutdownState = {
        store,
        handle: { stop: async () => { throw new Error('handle teardown refused'); } } as unknown as ServiceHandle,
      };
      const run = runShutdown(state);
      await run.exited;
      expect(run.exits).toEqual([1]);
      expect(run.lines.some((line) => line.msg === 'shutdown failed')).toBe(true);
      const record = readShutdownRecord(dataDir);
      expect(record.stage).toBe('handle');
      expect(record.terminal).toMatchObject({ outcome: 'failed', stage: 'handle' });
      // A `failed` outcome is TERMINAL BY DECISION (amendment #8 / T1): that
      // shutdown reached its own end, its own `shutdown failed` line is the
      // record, and this report never re-blames it. A FRESH store (the next
      // boot, different boot identity) exercises the terminal branch itself,
      // not the own-record guard.
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      const logger = recordingLogger();
      const events: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store: nextBoot, logger, ledger: recordingLedger(events) });
      expect(logger.lines).toEqual([]);
      expect(events).toEqual([]);
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('both fatal exit handlers write a fatal terminal entry naming the failure before exiting (amendment #2)', () => {
    const handlers = new Map<string, (value: unknown) => void>();
    const terminals: { outcome: string; reason?: string }[] = [];
    const exits: number[] = [];
    const logger = recordingLogger();
    registerFatalExitHandlers({
      store: () => ({
        finishShutdownRecord: (outcome: string, reason?: string) => {
          terminals.push({ outcome, ...(reason !== undefined ? { reason } : {}) });
        },
        persistSnapshot: () => {},
      }) as unknown as Pick<SessionStore, 'finishShutdownRecord' | 'persistSnapshot'>,
      logger,
      exit: (code) => { exits.push(code); },
      on: (event, handler) => { handlers.set(event, handler); },
    });
    expect([...handlers.keys()].sort()).toEqual(['uncaughtException', 'unhandledRejection']);
    handlers.get('uncaughtException')?.(new Error('boom'));
    handlers.get('unhandledRejection')?.(new Error('rejected promise'));
    expect(terminals).toEqual([
      { outcome: 'fatal', reason: expect.stringContaining('uncaught exception: boom') },
      { outcome: 'fatal', reason: expect.stringContaining('unhandled rejection: rejected promise') },
    ]);
    expect(exits).toEqual([1, 1]);
    expect(logger.lines.map((line) => line.msg)).toEqual(['uncaught exception', 'unhandled rejection']);
  });

  it('a boot reports a predecessor that ended in a fatal error, naming the reason (amendment #2)', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    store.writeShutdownCheckpoint({ pending: [] });
    store.recordShutdownStage('chat');
    store.finishShutdownRecord('fatal', 'uncaught exception: boom');
    // The next boot runs after this process died: the record's pid (this test
    // process) is provably absent to it.
    // The next boot is a FRESH store instance: its own boot identity differs
    // from the writer's, so the record is a predecessor whatever its pid.
    const nextBoot = new SessionStore(dataDir, { log: () => {} });
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
    });
    try {
      const logger = recordingLogger();
      const events: { kind: string; payload?: unknown }[] = [];
      reportUnfinishedPredecessorShutdown({ store: nextBoot, logger, ledger: recordingLedger(events) });
      expect(logger.lines).toHaveLength(1);
      expect(logger.lines[0]?.level).toBe('warn');
      expect(logger.lines[0]?.msg).toContain('ended in a fatal error');
      expect(logger.lines[0]?.msg).toContain('uncaught exception: boom');
      expect(logger.lines[0]?.fields).toMatchObject({
        predecessor_pid: process.pid,
        predecessor_host: hostname(),
        stage: 'chat',
        terminal: 'fatal',
        reason: 'uncaught exception: boom',
      });
      expect(events).toEqual([{
        kind: FATAL_SHUTDOWN_EVENT,
        payload: {
          pid: process.pid,
          host: hostname(),
          stage: 'chat',
          terminal: 'fatal',
          reason: 'uncaught exception: boom',
          started_at: expect.any(String),
          boot_id: expect.any(String),
        },
      }]);
      // Reported once: a later boot stays quiet.
      const secondLogger = recordingLogger();
      const secondEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger: secondLogger, ledger: recordingLedger(secondEvents) });
      expect(secondLogger.lines).toEqual([]);
      expect(secondEvents).toEqual([]);
    } finally {
      probe.mockRestore();
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a boot reports a predecessor that a force guard interrupted, naming its stage (amendment #6)', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    store.writeShutdownCheckpoint({ pending: [] });
    store.recordShutdownStage('wave');
    store.finishShutdownRecord('forced');
    // The next boot runs after the forced process exited.
    const nextBoot = new SessionStore(dataDir, { log: () => {} });
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
    });
    try {
      const logger = recordingLogger();
      const events: { kind: string; payload?: unknown }[] = [];
      reportUnfinishedPredecessorShutdown({ store: nextBoot, logger, ledger: recordingLedger(events) });
      expect(logger.lines).toHaveLength(1);
      expect(logger.lines[0]?.msg).toContain('was forced out');
      expect(logger.lines[0]?.msg).toContain('stage wave');
      expect(logger.lines[0]?.fields).toMatchObject({ stage: 'wave', terminal: 'forced' });
      expect(events).toEqual([{
        kind: UNFINISHED_SHUTDOWN_EVENT,
        payload: expect.objectContaining({ stage: 'wave', terminal: 'forced' }),
      }]);
      expect(readShutdownRecord(dataDir).reported).not.toBeNull();
    } finally {
      probe.mockRestore();
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a probe that cannot answer is no predecessor evidence at debug, never silence (amendment #6)', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const startedAt = '2026-11-28T19:55:26.205Z';
    writeFileSync(recordPath, `${JSON.stringify({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid: 999_999_995,
      host: hostname(),
      bootId: 'unprobeable-predecessor',
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'chat',
      stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'chat', at: startedAt }],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
    })}\n`, 'utf-8');
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('invalid pid argument'), { code: 'ERR_INVALID_ARG_TYPE' });
    });
    try {
      const logger = recordingLogger();
      const events: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) });
      expect(logger.lines).toEqual([expect.objectContaining({ level: 'debug' })]);
      expect(logger.lines[0]?.fields).toMatchObject({ state: 'unprobeable', predecessor_pid: 999_999_995 });
      expect(events).toEqual([]);
      expect(readShutdownRecord(dataDir).reported).toBeNull();
    } finally {
      probe.mockRestore();
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a shutdown re-reports an unmarked predecessor record before its checkpoint replaces it, and a report failure never blocks (amendment #6)', async () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const startedAt = '2026-11-28T19:55:26.205Z';
    writeFileSync(recordPath, `${JSON.stringify({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid: 2_000_000_000,
      host: hostname(),
      bootId: 'unreported-predecessor',
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'chat',
      stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'chat', at: startedAt }],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
    })}\n`, 'utf-8');
    try {
      const logger = recordingLogger();
      const events: { kind: string }[] = [];
      const state: ServiceShutdownState = {
        store,
        predecessorReport: () => {
          reportUnfinishedPredecessorShutdown({ store, logger, ledger: recordingLedger(events) });
        },
        handle: fakeHandle([]),
      };
      const run = runShutdown(state);
      await run.exited;
      expect(run.exits).toEqual([0]);
      // The predecessor's durable event reached the ledger before this
      // process's checkpoint replaced the record.
      expect(events).toEqual([expect.objectContaining({ kind: UNFINISHED_SHUTDOWN_EVENT })]);
      expect(logger.lines.filter((line) => line.msg.includes('predecessor shutdown did not finish'))).toHaveLength(1);
      const finished = readShutdownRecord(dataDir);
      expect(finished.pid).toBe(process.pid);
      expect(finished.terminal).toMatchObject({ outcome: 'complete' });
      // A throwing re-report is logged and never blocks the checkpoint/exit.
      const failingLogger = recordingLogger();
      const failingState: ServiceShutdownState = {
        store: {
          writeShutdownCheckpoint: () => {},
          recordShutdownStage: () => {},
          finishShutdownRecord: () => {},
          dispose: () => {},
          persistSnapshot: () => {},
        } as unknown as SessionStore,
        predecessorReport: () => { throw new Error('report seam broke'); },
        handle: fakeHandle([]),
      };
      const failingRun = (() => {
        const exits: number[] = [];
        let resolveExit!: (code: number) => void;
        const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
        startServiceShutdown({
          signal: 'SIGTERM',
          exitCode: 0,
          logger: failingLogger,
          state: failingState,
          serviceStop: new AbortController(),
          exit: (code) => { exits.push(code); resolveExit(code); },
        });
        return { exits, exited };
      })();
      await failingRun.exited;
      expect(failingRun.exits).toEqual([0]);
      expect(failingLogger.lines.some((line) => line.msg === 'predecessor shutdown re-report failed')).toBe(true);
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a death between the begin record and the session scan still leaves a record the next boot reports (amendment #2)', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    // The scan is where the process dies: the begin record is already durable.
    store.listSessionFiles = () => { throw new Error('process died mid-scan'); };
    expect(() => store.writeShutdownCheckpoint({ pending: [] })).toThrow(/died mid-scan/);
    const onDisk = readShutdownRecord(dataDir);
    expect(onDisk.stage).toBe('shutdown-begin');
    expect(onDisk.terminal).toBeNull();
    // The next boot runs after this process died: a fresh store (its own boot
    // identity differs) and a provably absent pid.
    const nextBoot = new SessionStore(dataDir, { log: () => {} });
    const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
    });
    try {
      const logger = recordingLogger();
      const events: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store: nextBoot, logger, ledger: recordingLedger(events) });
      expect(logger.lines).toHaveLength(1);
      expect(logger.lines[0]?.fields).toMatchObject({
        predecessor_pid: process.pid,
        stage: 'shutdown-begin',
      });
      expect(events).toEqual([expect.objectContaining({ kind: UNFINISHED_SHUTDOWN_EVENT })]);
    } finally {
      probe.mockRestore();
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.skipIf(PRIVILEGED_USER)('a real stage-record write failure is logged, the shutdown still reaches its terminal state, and the next boot reads the record (amendment #8)', async () => {
    const dataDir = tempDataDir();
    const sessionsDir = join(dataDir, 'sessions');
    const store = new SessionStore(dataDir, { log: () => {} });
    const logger = recordingLogger();
    // Real filesystem failure: the sessions dir is unwritable while the first
    // stage record is written (EACCES). The logger restores it when the failure
    // is reported, so the rest of the shutdown writes for real.
    const wrapped = {
      ...logger,
      error: (msg: string, fields?: Record<string, unknown>) => {
        logger.error(msg, fields);
        if (msg === 'shutdown stage record failed') chmodSync(sessionsDir, 0o700);
      },
    };
    try {
      const exits: number[] = [];
      let resolveExit!: (code: number) => void;
      const exited = new Promise<number>((resolve) => { resolveExit = resolve; });
      startServiceShutdown({
        signal: 'SIGTERM',
        exitCode: 0,
        logger: wrapped,
        state: { store, handle: fakeHandle([]) },
        serviceStop: new AbortController(),
        exit: (code) => { exits.push(code); resolveExit(code); },
      });
      // The checkpoint landed synchronously; make the directory unwritable
      // before the first stage record (its microtask runs after this block).
      chmodSync(sessionsDir, 0o500);
      await exited;
      expect(exits).toEqual([0]);
      expect(logger.lines.some((line) => line.msg === 'shutdown stage record failed')).toBe(true);
      chmodSync(sessionsDir, 0o700);
      // The shutdown still reached its terminal state, and the next boot can
      // read what was written.
      const record = JSON.parse(readFileSync(shutdownRecordPath(dataDir), 'utf-8')) as {
        terminal: { outcome: string } | null;
        stages: { name: string }[];
      };
      expect(record.terminal).toMatchObject({ outcome: 'complete' });
      expect(record.stages.at(-1)?.name).toBe('handle');
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      const nextLogger = recordingLogger();
      const nextEvents: { kind: string }[] = [];
      reportUnfinishedPredecessorShutdown({ store: nextBoot, logger: nextLogger, ledger: recordingLedger(nextEvents) });
      expect(nextLogger.lines).toEqual([]);
      expect(nextEvents).toEqual([]);
      nextBoot.dispose();
    } finally {
      chmodSync(sessionsDir, 0o700);
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.skipIf(PRIVILEGED_USER)('a fatal handler whose record write fails for real logs, exits, and leaves the record readable at its last stage — no terminal entry is claimed (amendment #13)', () => {
    const dataDir = tempDataDir();
    const sessionsDir = join(dataDir, 'sessions');
    const store = new SessionStore(dataDir, { log: () => {} });
    store.writeShutdownCheckpoint({ pending: [] });
    const handlers = new Map<string, (value: unknown) => void>();
    const exits: number[] = [];
    const logger = recordingLogger();
    registerFatalExitHandlers({
      store: () => store,
      logger,
      exit: (code) => { exits.push(code); },
      on: (event, handler) => { handlers.set(event, handler); },
    });
    try {
      chmodSync(sessionsDir, 0o500);
      try {
        handlers.get('uncaughtException')?.(new Error('boom'));
      } finally {
        chmodSync(sessionsDir, 0o700);
      }
      // The containment: the failure is named, the process still exits, and
      // the on-disk record is untouched and readable.
      expect(exits).toEqual([1]);
      expect(logger.lines.some((line) => line.msg === 'fatal exit shutdown record write failed')).toBe(true);
      const record = readShutdownRecord(dataDir);
      expect(record.terminal).toBeNull();
      expect(record.stage).toBe('shutdown-begin');
      // The next boot reads the record and reports the (still unfinished)
      // predecessor rather than a corrupt file.
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      const probe = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
      });
      try {
        const nextLogger = recordingLogger();
        const nextEvents: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store: nextBoot, logger: nextLogger, ledger: recordingLedger(nextEvents) });
        expect(nextLogger.lines).toHaveLength(1);
        expect(nextLogger.lines[0]?.fields).toMatchObject({ stage: 'shutdown-begin' });
        expect(nextEvents).toEqual([expect.objectContaining({ kind: UNFINISHED_SHUTDOWN_EVENT })]);
      } finally {
        probe.mockRestore();
        nextBoot.dispose();
      }
    } finally {
      chmodSync(sessionsDir, 0o700);
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a reported predecessor is never re-emitted when its carried-copy cleanup fails (amendment #13)', () => {
    const dataDir = tempDataDir();
    const real = new SessionStore(dataDir, { log: () => {} });
    const recordPath = shutdownRecordPath(dataDir);
    const deferredPath = join(dataDir, 'sessions', 'store-shutdown-deferred.json');
    const startedAt = '2026-11-28T19:55:26.205Z';
    const forged = (pid: number, bootId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
      version: 1,
      phase: 'shutdown-checkpoint',
      pid,
      host: hostname(),
      bootId,
      printedAt: startedAt,
      startedAt,
      generation: 1,
      stage: 'chat',
      stages: [{ name: 'shutdown-begin', at: startedAt }, { name: 'chat', at: startedAt }],
      terminal: null,
      reported: null,
      sessions: {},
      pendingWork: [],
      ...overrides,
    });
    // A store whose carried-entry cleanup always fails, everything else real.
    const flaky = {
      readShutdownRecord: () => real.readShutdownRecord(),
      markShutdownRecordReported: (pid: number, record: Parameters<SessionStore['markShutdownRecordReported']>[1]) =>
        real.markShutdownRecordReported(pid, record),
      ownBootId: real.ownBootId,
      readDeferredShutdownRecords: () => real.readDeferredShutdownRecords(),
      deferShutdownRecord: (record: Parameters<SessionStore['deferShutdownRecord']>[0]) => real.deferShutdownRecord(record),
      markDeferredShutdownRecordReported: (
        record: Parameters<SessionStore['markDeferredShutdownRecordReported']>[0],
        pid: number,
      ) => real.markDeferredShutdownRecordReported(record, pid),
      clearDeferredShutdownRecord: () => { throw new Error('cleanup failed'); },
    } as unknown as Parameters<typeof reportUnfinishedPredecessorShutdown>[0]['store'];
    try {
      // Defer predecessor P while it is alive.
      writeFileSync(recordPath, `${JSON.stringify(forged(999_999_979, 'carried-p'))}\n`, 'utf-8');
      const alive = vi.spyOn(process, 'kill').mockImplementation(() => true);
      try {
        reportUnfinishedPredecessorShutdown({ store: real, logger: recordingLogger(), ledger: recordingLedger([]) });
      } finally {
        alive.mockRestore();
      }
      expect(existsSync(deferredPath)).toBe(true);

      // P is gone; the report succeeds (event + main marker) but the carried
      // entry's cleanup FAILS.
      const gone = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
      });
      try {
        const logger = recordingLogger();
        const events: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store: flaky, logger, ledger: recordingLedger(events) });
        // One warn for the predecessor, one error naming the failed cleanup.
        expect(logger.lines.map((line) => line.level)).toEqual(['warn', 'error']);
        expect(events).toHaveLength(1);
        expect(readShutdownRecord(dataDir).reported).not.toBeNull();
        // The cleanup failed, so the entry is still there. BOTH markers exist:
        // the main record's `reported` and the entry's own `reported_at`
        // (amendment #19 / X3), so either cleanup failing cannot re-emit.
        expect(existsSync(deferredPath)).toBe(true);
        const markedEntry = real.readDeferredShutdownRecords();
        if (markedEntry.state !== 'ok') throw new Error(`expected the carried index, got ${markedEntry.state}`);
        expect(markedEntry.entries.find((entry) => entry.record.pid === 999_999_979)?.reported_at).toBeTypeOf('string');

        // A later boot must consult the marker and NOT emit a second event.
        const fresh = new SessionStore(dataDir, { log: () => {} });
        const laterLogger = recordingLogger();
        const laterEvents: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store: fresh, logger: laterLogger, ledger: recordingLedger(laterEvents) });
        expect(laterLogger.lines).toEqual([]);
        expect(laterEvents).toEqual([]);
        expect(existsSync(deferredPath)).toBe(false);
        fresh.dispose();

        // Snapshot-only path: a deferred entry whose authoritative record has
        // been replaced. A successful event + failed cleanup must be recorded
        // on the ENTRY, so a later boot does not re-emit it either.
        writeFileSync(recordPath, `${JSON.stringify(forged(999_999_978, 'carried-q'))}\n`, 'utf-8');
        const aliveQ = vi.spyOn(process, 'kill').mockImplementation((pid) => {
          if (pid === 999_999_978) return true;
          throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
        });
        try {
          reportUnfinishedPredecessorShutdown({ store: real, logger: recordingLogger(), ledger: recordingLedger([]) });
        } finally {
          aliveQ.mockRestore();
        }
        // Replace the main record with a DIFFERENT, settled predecessor so Q's
        // snapshot is the only evidence for Q.
        writeFileSync(recordPath, `${JSON.stringify(forged(999_999_977, 'other-predecessor', {
          stage: 'handle',
          terminal: { outcome: 'complete', stage: 'handle', at: '2026-11-28T19:55:29.000Z' },
        }))}\n`, 'utf-8');
        const snapshotLogger = recordingLogger();
        const snapshotEvents: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store: flaky, logger: snapshotLogger, ledger: recordingLedger(snapshotEvents) });
        expect(snapshotLogger.lines.map((line) => line.level)).toEqual(['warn', 'error']);
        expect(snapshotEvents).toHaveLength(1);
        const marked = real.readDeferredShutdownRecords();
        if (marked.state !== 'ok') throw new Error(`expected the carried index, got ${marked.state}`);
        expect(marked.entries.find((entry) => entry.record.pid === 999_999_978)?.reported_at).toBeTypeOf('string');
        // A later boot reads the marker and emits nothing.
        const fresh2 = new SessionStore(dataDir, { log: () => {} });
        const afterLogger = recordingLogger();
        const afterEvents: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store: fresh2, logger: afterLogger, ledger: recordingLedger(afterEvents) });
        expect(afterLogger.lines).toEqual([]);
        expect(afterEvents).toEqual([]);
        fresh2.dispose();
      } finally {
        gone.mockRestore();
      }
    } finally {
      real.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a completed older shutdown lands in the carried index as completed and is never reported as unfinished (amendment #20 / Y1)', () => {
    const dataDir = tempDataDir();
    const older = new SessionStore(dataDir, { log: () => {} });
    const newer = new SessionStore(dataDir, { log: () => {} });
    try {
      // The older shutdown begins; a newer one then takes the record over.
      older.writeShutdownCheckpoint({ pending: [] });
      older.recordShutdownStage('chat');
      newer.writeShutdownCheckpoint({ pending: [] });
      newer.recordShutdownStage('wave');
      // The older process finishes normally: its own main-record write is
      // refused (the newer owner), so its terminal must land durably in the
      // carried-forward index — never be lost, and never read as unfinished.
      expect(() => older.finishShutdownRecord('complete')).not.toThrow();
      const carried = older.readDeferredShutdownRecords();
      if (carried.state !== 'ok') throw new Error(`expected the carried index, got ${carried.state}`);
      expect(carried.entries).toHaveLength(1);
      expect(carried.entries[0]?.record.terminal).toMatchObject({ outcome: 'complete', stage: 'chat' });
      // With the carried entry as the only evidence, the next boot settles it
      // silently: a completed predecessor is not an unfinished shutdown.
      rmSync(join(dataDir, 'sessions', 'store-shutdown-checkpoint.json'));
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      try {
        const logger = recordingLogger();
        const events: { kind: string }[] = [];
        reportUnfinishedPredecessorShutdown({ store: nextBoot, logger, ledger: recordingLedger(events) });
        // The missing main record is debug-only "no predecessor evidence";
        // NOTHING is reported about the completed predecessor.
        expect(logger.lines.filter((line) => line.level !== 'debug')).toEqual([]);
        expect(events).toEqual([]);
      } finally {
        nextBoot.dispose();
      }
    } finally {
      older.dispose();
      newer.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a fatal exit during ordinary operation opens a minimal record and the next boot reports it (amendment #20 / Y3)', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const handlers = new Map<string, (value: unknown) => void>();
    const exits: number[] = [];
    try {
      registerFatalExitHandlers({
        store: () => store,
        logger: recordingLogger(),
        exit: (code) => { exits.push(code); },
        on: (event, handler) => { handlers.set(event, handler); },
      });
      // No shutdown checkpoint ever ran: an uncaught exception during normal
      // operation is the common crash shape.
      handlers.get('uncaughtException')?.(new Error('crash before any shutdown'));
      expect(exits).toEqual([1]);
      const record = readShutdownRecord(dataDir);
      expect(record.stage).toBe('fatal-exit');
      expect(record.terminal).toMatchObject({
        outcome: 'fatal',
        stage: 'fatal-exit',
        reason: expect.stringContaining('crash before any shutdown'),
      });
      // The next boot reads the fatal terminal and reports it with its reason.
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      try {
        const logger = recordingLogger();
        const events: { kind: string; payload?: unknown }[] = [];
        reportUnfinishedPredecessorShutdown({ store: nextBoot, logger, ledger: recordingLedger(events) });
        expect(logger.lines).toHaveLength(1);
        expect(logger.lines[0]?.msg).toContain('ended in a fatal error');
        expect(String(logger.lines[0]?.fields?.['reason'])).toContain('crash before any shutdown');
        expect(events).toEqual([expect.objectContaining({ kind: FATAL_SHUTDOWN_EVENT })]);
      } finally {
        nextBoot.dispose();
      }
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a report the carried entry recorded is never repeated from the main record whose own marker failed (amendments #13 / Z2, #19 / X3)', () => {
    const dataDir = tempDataDir();
    const real = new SessionStore(dataDir, { log: () => {} });
    const deferredPath = join(dataDir, 'sessions', 'store-shutdown-deferred.json');
    // The main record's marker cannot be written; the carried entry's can.
    const mainMarkerFails = flakyStore(real, {
      markShutdownRecordReported: () => { throw new Error('main record is busy'); },
    });
    try {
      writeForgedRecord(dataDir, 999_999_971, 'marker-less-predecessor');
      reportWithPids('alive', real);
      const first = reportWithPids('gone', mainMarkerFails);
      expect(first.events).toHaveLength(1);
      expect(readShutdownRecord(dataDir).reported).toBeNull();
      // A later boot whose main marker still fails emits nothing and keeps the
      // entry: it is the only thing that remembers the report.
      const second = reportWithPids('gone', mainMarkerFails);
      expect(second.events).toEqual([]);
      expect(existsSync(deferredPath)).toBe(true);
      // Once the marker can be written it lands, and only then is the entry
      // cleared. Still no second event, on this boot or the one after it.
      const third = reportWithPids('gone', real);
      expect(third.events).toEqual([]);
      expect(readShutdownRecord(dataDir).reported).not.toBeNull();
      expect(existsSync(deferredPath)).toBe(false);
      expect(reportWithPids('gone', real).events).toEqual([]);
    } finally {
      real.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a snapshot-only report whose entry marker fails is still cleared, so it is never repeated (amendment #13 / Z2)', () => {
    const dataDir = tempDataDir();
    const real = new SessionStore(dataDir, { log: () => {} });
    const deferredPath = join(dataDir, 'sessions', 'store-shutdown-deferred.json');
    const entryMarkerFails = flakyStore(real, {
      markDeferredShutdownRecordReported: () => { throw new Error('carried index is busy'); },
    });
    try {
      writeForgedRecord(dataDir, 999_999_970, 'snapshot-only-predecessor');
      reportWithPids('alive', real);
      // The main file now belongs to another, finished shutdown: the carried
      // snapshot is the only evidence left for the first predecessor.
      writeForgedRecord(dataDir, 999_999_969, 'finished-successor', {
        stage: 'handle',
        terminal: { outcome: 'complete', stage: 'handle', at: FORGED_AT },
      });
      const first = reportWithPids('gone', entryMarkerFails);
      expect(first.events).toHaveLength(1);
      // The next boot, with a working index, must have nothing left to say.
      expect(reportWithPids('gone', real).events).toEqual([]);
      expect(existsSync(deferredPath)).toBe(false);
      expect(first.lines.some((line) => line.msg === 'carried-forward shutdown record could not be marked reported')).toBe(true);
    } finally {
      real.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a predecessor that finished after the deferral stays finished when a fatal exit replaces its record (amendment #20 / Y1)', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const deferredPath = join(dataDir, 'sessions', 'store-shutdown-deferred.json');
    try {
      // This boot declines the still-draining predecessor...
      writeForgedRecord(dataDir, 999_999_968, 'finishing-predecessor');
      reportWithPids('alive', store);
      // ...which then finishes, in its own main record.
      writeForgedRecord(dataDir, 999_999_968, 'finishing-predecessor', {
        stage: 'handle',
        stages: [{ name: 'shutdown-begin', at: FORGED_AT }, { name: 'chat', at: FORGED_AT }, { name: 'handle', at: FORGED_AT }],
        terminal: { outcome: 'complete', stage: 'handle', at: FORGED_AT },
      });
      // This process later crashes in ordinary operation: no shutdown report
      // runs before its fatal record replaces the finished one.
      fatalExit(store, new Error('crash while running'));
      expect(readShutdownRecord(dataDir).terminal).toMatchObject({ outcome: 'fatal' });
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      try {
        const report = reportWithPids('gone', nextBoot);
        // Only this crash is reported. The finished predecessor is not.
        expect(report.events.map((event) => event.kind)).toEqual([FATAL_SHUTDOWN_EVENT]);
        expect(report.lines.some((line) => line.msg.includes('did not finish'))).toBe(false);
        expect(existsSync(deferredPath)).toBe(false);
      } finally {
        nextBoot.dispose();
      }
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('an unreported predecessor survives the fatal exit that replaces its record, and a reported one is not carried (amendments #6 / E1, #20 / Y3)', () => {
    const dataDir = tempDataDir();
    const store = new SessionStore(dataDir, { log: () => {} });
    const deferredPath = join(dataDir, 'sessions', 'store-shutdown-deferred.json');
    try {
      // The boot report's durable event fails, so the record stays unmarked...
      writeForgedRecord(dataDir, 999_999_967, 'unreported-before-crash');
      const gone = vi.spyOn(process, 'kill').mockImplementation(() => {
        throw Object.assign(new Error('process gone'), { code: 'ESRCH' });
      });
      try {
        reportUnfinishedPredecessorShutdown({
          store,
          logger: recordingLogger(),
          ledger: { appendCustomEvent: () => { throw new Error('ledger busy'); } } as unknown as Pick<LedgerApi, 'appendCustomEvent'>,
        });
      } finally {
        gone.mockRestore();
      }
      expect(readShutdownRecord(dataDir).reported).toBeNull();
      // ...and this process then crashes before any graceful shutdown could
      // report it again.
      fatalExit(store, new Error('crash before the retry'));
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      try {
        const report = reportWithPids('gone', nextBoot);
        expect(report.events.map((event) => [event.kind, (event.payload as { boot_id: string }).boot_id === 'unreported-before-crash']))
          .toEqual([[UNFINISHED_SHUTDOWN_EVENT, true], [FATAL_SHUTDOWN_EVENT, false]]);
        expect(existsSync(deferredPath)).toBe(false);
        // A record that WAS reported is history: replacing it carries nothing.
        const later = new SessionStore(dataDir, { log: () => {} });
        try {
          expect(readShutdownRecord(dataDir).reported).not.toBeNull();
          later.writeShutdownCheckpoint({ pending: [] });
          expect(existsSync(deferredPath)).toBe(false);
        } finally {
          later.dispose();
        }
      } finally {
        nextBoot.dispose();
      }
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('the boot report never fails a start: a refused deferral or refresh and an unreadable carried index are logged and it goes on', () => {
    const dataDir = tempDataDir();
    const real = new SessionStore(dataDir, { log: () => {} });
    const deferredPath = join(dataDir, 'sessions', 'store-shutdown-deferred.json');
    const deferralRefused = flakyStore(real, {
      deferShutdownRecord: () => { throw new Error('carried index is busy'); },
    });
    const errorsOf = (lines: readonly LogLine[]): string[] =>
      lines.filter((line) => line.level === 'error').map((line) => line.msg);
    try {
      // A live predecessor that cannot be carried forward the first time...
      writeForgedRecord(dataDir, 999_999_966, 'uncarried-predecessor');
      expect(errorsOf(reportWithPids('alive', deferralRefused).lines))
        .toEqual(['declined predecessor shutdown record could not be carried forward']);
      // ...and one already carried whose copy cannot be refreshed.
      reportWithPids('alive', real);
      expect(errorsOf(reportWithPids('alive', deferralRefused).lines))
        .toEqual(['declined predecessor shutdown record could not be refreshed']);
      // An unreadable carried index is debug evidence only; the main record is
      // still reported.
      writeFileSync(deferredPath, 'not-json-at-all', 'utf-8');
      const unreadable = reportWithPids('gone', real);
      expect(unreadable.lines.filter((line) => line.level === 'debug').map((line) => line.fields?.['state']))
        .toEqual(['corrupt']);
      expect(unreadable.events).toHaveLength(1);
      expect(errorsOf(unreadable.lines)).toEqual([]);
    } finally {
      real.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it.skipIf(PRIVILEGED_USER)('a fatal exit outside a shutdown whose record write fails leaves the earlier record untouched, and only the log names the crash (amendments #13 / Z1, #20 / Y3)', () => {
    const dataDir = tempDataDir();
    const sessionsDir = join(dataDir, 'sessions');
    const store = new SessionStore(dataDir, { log: () => {} });
    try {
      writeForgedRecord(dataDir, 999_999_965, 'earlier-clean-stop', {
        stage: 'handle',
        terminal: { outcome: 'complete', stage: 'handle', at: FORGED_AT },
      });
      const before = readFileSync(shutdownRecordPath(dataDir), 'utf-8');
      chmodSync(sessionsDir, 0o500);
      let crash: ReturnType<typeof fatalExit>;
      try {
        crash = fatalExit(store, new Error('crash on a full disk'));
      } finally {
        chmodSync(sessionsDir, 0o700);
      }
      expect(crash.exits).toEqual([1]);
      expect(crash.lines.map((line) => line.msg)).toEqual(['uncaught exception', 'fatal exit shutdown record write failed']);
      expect(readFileSync(shutdownRecordPath(dataDir), 'utf-8')).toBe(before);
      // The next boot has no record of that crash to report: the narrowed
      // claim the docs make, pinned.
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      try {
        expect(reportWithPids('gone', nextBoot).events).toEqual([]);
      } finally {
        nextBoot.dispose();
      }
    } finally {
      chmodSync(sessionsDir, 0o700);
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a terminal entry that fails to write once is written on the retry, so the next boot has nothing to report', async () => {
    const dataDir = tempDataDir();
    const staging = `${shutdownRecordPath(dataDir)}.tmp-${process.pid}`;
    const storeLines: string[] = [];
    // The store announces its retry. The fault clears there, so on the real
    // filesystem the first write fails and the second succeeds.
    const store = new SessionStore(dataDir, {
      log: (_level, msg) => {
        storeLines.push(msg);
        if (msg === TERMINAL_RETRY_LINE) rmSync(staging, { recursive: true, force: true });
      },
    });
    try {
      const run = runShutdown({
        store,
        // The last step before the terminal write: make its staged write fail.
        handle: { stop: async () => { mkdirSync(staging); } } as unknown as ServiceHandle,
      });
      await run.exited;
      expect(run.exits).toEqual([0]);
      expect(readShutdownRecord(dataDir).terminal).toMatchObject({ outcome: 'complete', stage: 'handle' });
      expect(storeLines.filter((msg) => msg === TERMINAL_RETRY_LINE)).toHaveLength(1);
      expect(run.lines.some((line) => line.msg === 'shutdown record terminal write failed')).toBe(false);
      const nextBoot = new SessionStore(dataDir, { log: () => {} });
      try {
        const report = reportWithPids('gone', nextBoot);
        expect(report.events).toEqual([]);
        expect(report.lines.filter((line) => line.level !== 'debug')).toEqual([]);
      } finally {
        nextBoot.dispose();
      }
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('a fatal exit during ordinary operation whose first write fails is recorded on the retry', () => {
    const dataDir = tempDataDir();
    const staging = `${shutdownRecordPath(dataDir)}.tmp-${process.pid}`;
    const store = new SessionStore(dataDir, {
      log: (_level, msg) => {
        if (msg === TERMINAL_RETRY_LINE) rmSync(staging, { recursive: true, force: true });
      },
    });
    try {
      mkdirSync(staging);
      const crash = fatalExit(store, new Error('crash on a busy disk'));
      expect(crash.exits).toEqual([1]);
      expect(crash.lines.map((line) => line.msg)).toEqual(['uncaught exception']);
      expect(readShutdownRecord(dataDir).terminal).toMatchObject({ outcome: 'fatal' });
    } finally {
      store.dispose();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('is the orchestration main.ts actually invokes (wiring alarm)', () => {
    const mainSource = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(mainSource).toContain("from './service-shutdown.js'");
    expect(mainSource).toMatch(/startServiceShutdown\(\{\s*signal,\s*exitCode/);
    // #368: the autopilot handle and the checkpoint ledger reach the state bag.
    expect(mainSource).toMatch(/\bstate\.autopilot = autopilotOps;/);
    expect(mainSource).toMatch(/\bstate\.ledger = ledger;/);
    // #351: both raid halves reach the state bag before either starts, so a failed start still stops.
    const registered = Math.max(mainSource.indexOf('state.vector = vector;'), mainSource.indexOf('state.vectorRaids = vectorRaids;'));
    expect(mainSource.indexOf('state.vector = vector;')).toBeGreaterThan(-1);
    expect(mainSource.indexOf('state.vectorRaids = vectorRaids;')).toBeGreaterThan(-1);
    expect(mainSource.indexOf('startVectorHalves({ planning: vector, runner: vectorRaids }')).toBeGreaterThan(registered);
    // #427: onboarding reaches the state bag before it starts scanning.
    expect(mainSource.indexOf('state.onboarding = onboarding;')).toBeGreaterThan(-1);
    expect(mainSource.indexOf('startOnboarding(onboarding,')).toBeGreaterThan(mainSource.indexOf('state.onboarding = onboarding;'));
    // #427: lane slimming reaches the state bag before it starts.
    expect(mainSource.indexOf('state.laneSlimmer = laneSlimmer;')).toBeGreaterThan(-1);
    expect(mainSource.indexOf('startLaneSlimmer(laneSlimmer,')).toBeGreaterThan(mainSource.indexOf('state.laneSlimmer = laneSlimmer;'));
    // Restart forensics (amendment #1): main.ts is the caller, the boot store
    // and the ledger are its seams, and the check runs before the service
    // reports listening. Removing the call fails this test.
    // Amendment #12 / W1: the BOOT call is a bare statement, matched by its
    // own shape — the shutdown-time arrow that calls the same function must
    // not satisfy this alarm.
    expect(mainSource).toContain('\n  reportUnfinishedPredecessorShutdown({ store, logger, ledger });');
    expect(mainSource.indexOf('reportUnfinishedPredecessorShutdown({')).toBeGreaterThan(-1);
    expect(mainSource.indexOf('reportUnfinishedPredecessorShutdown({')).toBeLessThan(
      mainSource.indexOf("logger.info('listening'"),
    );
    expect(mainSource.indexOf('reportUnfinishedPredecessorShutdown({')).toBeLessThan(
      mainSource.indexOf('state.handle = await service.start()'),
    );
    // Amendment #8 / T3 (and #9 / B3, V1): the OTHER two wirings have alarms
    // too — removing the fatal handlers or the shutdown-time re-report must
    // fail a test.
    expect(mainSource).toMatch(/registerFatalExitHandlers\(\{\s*store: \(\) => state\.store,\s*logger,\s*exit: exitProcess,/);
    // Pool freeze: `process.exit` never returns while a pool thread is stuck,
    // so the fatal handlers and the shutdown seam both leave through the one
    // exit that asks the freeze watchdog first, and the watchdog is what it
    // asks. Handing either of them `process.exit` again fails this test.
    expect(mainSource).toMatch(/const exitProcess = createFreezeAwareExit\(\{ hard: \(\) => freezeRestartBegun \|\| poolUnanswered\(\) \}\);/);
    expect(mainSource).toMatch(/startServiceShutdown\(\{ signal, exitCode, logger, state, serviceStop, exit: exitProcess \}\);/);
    expect(mainSource).toContain('poolUnanswered = () => poolFreezeWatchdog.unanswered();');
    expect(mainSource).not.toMatch(/exit: process\.exit\b/);
    expect(mainSource).toContain(
      'state.predecessorReport = () => reportUnfinishedPredecessorShutdown({ store, logger, ledger });',
    );
  });
});
