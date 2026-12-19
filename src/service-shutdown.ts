import { hostname } from 'node:os';
import type { VectorService } from './vector/service.js';
import type { VectorRaidRunner } from './vector/runner.js';
import type { OnboardingService } from './onboarding/service.js';
import type { OwnerApprovalService } from './dispatch/owner-approvals.js';
import type { ReportLaneSlimmer } from './worktrees/slimming.js';
import type { ExpiryService } from './maintenance/expiry.js';
import type { RepoMoveReconciler } from './maintenance/repo-moves.js';
import type { DiskService } from './maintenance/disk.js';
import type { ServiceHandle } from './server.js';
import type { RuntimeRegistry } from './runtime/registry.js';
import type { SessionStore } from './sessions/store.js';
import { SHUTDOWN_BEGIN_STAGE, sameShutdownPredecessor, shutdownRecordNeedsReport, type ShutdownRecord } from './sessions/store.js';
import type { ChatServer } from './chat/server.js';
import type { GruAwareness } from './chat/awareness.js';
import type { createBoardServer } from './board/server.js';
import type { LedgerDb } from './ledger/db.js';
import type { Supervisor } from './supervision/supervisor.js';
import type { DecisionRuntime } from './decisions/runtime.js';
import type { BobScheduler } from './dispatch/bob-scheduler.js';
import type { DreamScheduler } from './lessons/dream.js';
import type { SilasDriver } from './dispatch/silas-driver.js';
import type { ProviderRecoverySensor } from './provider-recovery/sensor.js';
import type { WaveRunner } from './dispatch/perkins.js';
import type { PropertyCampaignService } from './dispatch/property-campaigns.js';
import type { ChildWorkerService } from './dispatch/child-workers.js';
import type { createVerificationServer } from './verify/server.js';
import type { PipelineService } from './dispatch/pipeline.js';
import type { DeployDriftTracker } from './board/deploy-drift.js';
import type { ManagedRepoOverviewTracker } from './repos/overview.js';
import type { SilasAutopilotOpsHandle } from './dispatch/silas-autopilot-ops.js';
import type { LedgerApi } from './ledger/api.js';
import { disposeDirectiveResources, type DirectiveProgressService } from './dispatch/directive-progress.js';
import { CAMERA_STOP_WAIT_MS, DISK_RECLAIM_STOP_WAIT_MS, JOB_STOP_JOIN_WAIT_MS, LANE_SLIMMER_STOP_WAIT_MS, SHUTDOWN_FORCE_EXIT_MS } from './shutdown-budget.js';

/**
 * Graceful-shutdown orchestration (issue #341). Extracted from `main.ts` with
 * ONE production seam — the process-exit function — so the deadline/re-arm
 * contract can be executed in tests against the ACTUAL caller wiring rather
 * than a reconstructed model: `main.ts` invokes `startServiceShutdown` with its
 * live state bag, and the regression suite drives the same function with a
 * recording `exit` under controlled timers.
 */
export interface ServiceShutdownState {
  handle?: ServiceHandle;
  registry?: RuntimeRegistry;
  store?: SessionStore;
  chat?: ChatServer;
  /** The Plan room (#693): its open streams end and the planner's queue stops. */
  planRoom?: { dispose(): void };
  /** #161 (6): the child-result waker; its queued wakes stop and a wake
   * turn in flight is aborted before the runtime turns die. */
  childResultWaker?: { dispose(): void };
  /** #704: lanes' open waits for their reviews and CI. They answer
   * `service_stopping` just before the runtime stops the sessions that made
   * them, and every later wait is answered so at once. */
  reviewWaits?: { stop(): void };
  awareness?: GruAwareness;
  board?: Awaited<ReturnType<typeof createBoardServer>>;
  ledgerDb?: LedgerDb;
  supervisor?: Supervisor;
  decisions?: DecisionRuntime;
  bob?: BobScheduler;
  dream?: DreamScheduler;
  /** Vector's raid planning (#351): its plan cadence and decision follow-through stop. */
  vector?: Pick<VectorService, 'stop'>;
  /** Silas's raid queue (#351): a raid in flight stops at its next boundary. */
  vectorRaids?: Pick<VectorRaidRunner, 'stop'>;
  /** Onboarding (#427): its event follow-through and reconcile stop, and in-flight origin probes abort. */
  onboarding?: Pick<OnboardingService, 'stop'>;
  /** Owner approvals (#523): its decision follow-through and reconcile stop. */
  ownerApprovals?: Pick<OwnerApprovalService, 'stop'>;
  /** Lane slimming (#427): its event follow-through and reconcile stop,
   * and the shutdown waits for a slim pass that is running. */
  laneSlimmer?: Pick<ReportLaneSlimmer, 'stop'>;
  /** Expiry (#427 PR 2b): its hourly reconcile and decision follow-through stop. */
  expiry?: Pick<ExpiryService, 'stop'>;
  /** Moved repositories (#427 PR 2b): its decision follow-through stops. */
  repoMoves?: Pick<RepoMoveReconciler, 'stop'>;
  /** The disk budget and floor (#427 PR 3): its checks stop, the floor
   * stops polling, and the shutdown waits (bounded) for a running pass to
   * stop before its next step. */
  disk?: Pick<DiskService, 'stop'>;
  silas?: SilasDriver;
  /** Issue #243: the autopilot ops the shutdown checkpoints and drains. */
  autopilot?: SilasAutopilotOpsHandle;
  /** Issue #243 F-H4: the ledger the pre-wait checkpoint event lands in. */
  ledger?: Pick<LedgerApi, 'appendCustomEvent'>;
  providerRecovery?: ProviderRecoverySensor;
  wave?: WaveRunner;
  /** Issue #455: join an in-flight producer stop before the wave/registry
   * teardown it drives; a pass cut short is re-proved at the next boot. */
  jobExecutionStop?: { settled(): Promise<void> };
  propertyCampaigns?: PropertyCampaignService;
  childWorkers?: ChildWorkerService;
  verify?: ReturnType<typeof createVerificationServer>;
  /** PR media camera: its tick stops, and a run in flight ends its app and
   * releases its verification slot before the scheduler is disposed. */
  camera?: { stop(): Promise<void> };
  pipeline?: PipelineService;
  deployDrift?: DeployDriftTracker;
  directiveProgress?: DirectiveProgressService;
  repoOverview?: ManagedRepoOverviewTracker;
  /** Owner amendment #6 / E1: re-report an unmarked predecessor shutdown
   * record BEFORE this process's checkpoint replaces it (the boot report's
   * durable event may have failed). `main.ts` wires the boot report function
   * (store + ledger + logger); a failure is logged and never blocks. */
  predecessorReport?: () => void;
}

/** Run a stage's stop and wait for it at most `boundMs` (#427): a failure
 * is logged as `failed`, a stop that outlasts the bound as `late`, and the
 * shutdown goes on either way. */
async function stopWithin(
  logger: ServiceShutdownLogger,
  stop: () => Promise<void>,
  boundMs: number,
  failed: string,
  late: string,
): Promise<void> {
  let waited: ReturnType<typeof setTimeout> | undefined;
  try {
    const stopping = stop().then(
      () => true,
      (error: unknown) => {
        logger.error(failed, { error: String(error) });
        return true;
      },
    );
    const stopped = await Promise.race([
      stopping,
      new Promise<false>((resolveWait) => {
        waited = setTimeout(() => resolveWait(false), boundMs);
        waited.unref?.();
      }),
    ]);
    if (!stopped) logger.warn?.(late, { waited_ms: boundMs });
  } catch (error) {
    logger.error(failed, { error: String(error) });
  } finally {
    clearTimeout(waited);
  }
}

/** The logger surface the shutdown path uses; `Logger` satisfies it. */
export interface ServiceShutdownLogger {
  info(msg: string, fields?: Record<string, unknown>): void;
  debug?(msg: string, fields?: Record<string, unknown>): void;
  warn?(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export interface ServiceShutdownOptions {
  readonly signal: string;
  readonly exitCode: number;
  readonly logger: ServiceShutdownLogger;
  readonly state: ServiceShutdownState;
  /** Pacing signal owned by the caller: aborted once, at `shutdown begin`. */
  readonly serviceStop: AbortController;
  /** Process-exit seam. Production passes `process.exit`; tests record it.
   * Called at most once per shutdown. */
  readonly exit: (code: number) => void;
}

/** The durable service event a boot emits when its predecessor's shutdown never
 * reached a terminal record (`grep service.shutdown-unfinished` in the ledger). */
export const UNFINISHED_SHUTDOWN_EVENT = 'service.shutdown-unfinished';
/** The durable service event a boot emits when its predecessor ended in a fatal
 * error the previous process recorded (amendment #2): a terminal `fatal` entry. */
export const FATAL_SHUTDOWN_EVENT = 'service.shutdown-fatal';

export interface PredecessorShutdownReportOptions {
  readonly store: Pick<
    SessionStore,
    | 'readShutdownRecord'
    | 'markShutdownRecordReported'
    | 'ownBootId'
    | 'readDeferredShutdownRecords'
    | 'deferShutdownRecord'
    | 'clearDeferredShutdownRecord'
    | 'markDeferredShutdownRecordReported'
  >;
  /** The boot's logger; the report is a warning-level line by contract. */
  readonly logger: ServiceShutdownLogger & {
    debug(msg: string, fields?: Record<string, unknown>): void;
    warn(msg: string, fields?: Record<string, unknown>): void;
  };
  /** The boot's durable event sink (the effective contract names
   * `ledger.appendCustomEvent`; `main.ts` passes the ledger). */
  readonly ledger: Pick<LedgerApi, 'appendCustomEvent'>;
}

/**
 * Boot-time restart forensics (owner amendment #1): report a predecessor whose
 * shutdown began and never reached a terminal record. One explicit log line
 * and one durable service event (through `ledger.appendCustomEvent`) name the
 * predecessor's pid and the last stage it reached, then the record is marked
 * reported so a later boot does not report the same predecessor again. An
 * absent, legacy or unparseable record is "no predecessor evidence" and is
 * logged at debug; the check never blocks the boot.
 *
 * A record whose pid is still alive on THIS host belongs to a shutdown that is
 * still running (a second start racing a drain, e.g. `gru restart`): its own
 * terminal write is still to come, so the boot stays silent and leaves the
 * record untouched. Only positive absence (`ESRCH`; `EPERM` is retained
 * ownership) — the same proof the session lock reclaim uses — makes a
 * same-host record a predecessor.
 */
type PredecessorDecision =
  | { readonly kind: 'report'; readonly fatal: boolean; readonly reason: string | null; readonly stage: string }
  | { readonly kind: 'defer' }
  | { readonly kind: 'settle' }
  | { readonly kind: 'no-evidence'; readonly detail: string };

/**
 * Boot-time restart report (owner amendments #1-#9).
 *
 * One log line and one durable service event per predecessor that needs one:
 * a shutdown that never reached a terminal record, a fatal exit (with its
 * reason), or a forced exit (the guard interrupted its teardown). A `complete`
 * or `failed` terminal is a DECISION, not a silence: the process reached its
 * own end and its own log line is the record (owner amendment #8 / T1).
 *
 * A predecessor whose pid is alive on this host is a shutdown still in
 * progress: the record is carried forward (`deferShutdownRecord`) so this
 * process's own checkpoint cannot destroy it, and a later boot reports it once
 * the pid is gone. A durable event that cannot be appended leaves the record
 * unmarked so a later boot retries.
 */
export function reportUnfinishedPredecessorShutdown(options: PredecessorShutdownReportOptions): void {
  const { store, logger, ledger } = options;
  /**
   * Classify one record (owner amendments #2/#6/#7). `complete`/`failed` are
   * terminal, owner-visible outcomes and stay silent here (the briefing: "a
   * record with a terminal entry emits nothing"; the seam's own log line
   * explains a `failed` shutdown). `fatal` and `forced` are reported because
   * they mean the shutdown did not finish its stages. A live same-host pid
   * means a shutdown still in progress: DEFER the record so a later boot can
   * report it (never lose it to this process's checkpoint).
   */
  const decide = (record: ShutdownRecord): PredecessorDecision => {
    if (!shutdownRecordNeedsReport(record)) return { kind: 'settle' };
    const fatal = record.terminal !== null && record.terminal.outcome === 'fatal' ? record.terminal : null;
    const localHost = hostname();
    // This process's OWN record (same pid AND the store's own boot identity) is
    // not a predecessor. A record naming our pid with a DIFFERENT boot id was
    // written by an earlier process whose pid was reused (a reboot or in-place
    // re-exec): absence is proven by identity, not by a probe that would see
    // our own live pid.
    if (record.host === localHost && record.pid === process.pid && record.bootId === store.ownBootId) {
      return { kind: 'settle' };
    }
    if (record.host === localHost && record.pid !== process.pid) {
      try {
        process.kill(record.pid, 0);
        // Alive: a shutdown still in progress, not a predecessor.
        return { kind: 'defer' };
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EPERM') return { kind: 'defer' };
        if (code !== 'ESRCH') {
          // A probe that cannot answer (an absurd pid, an invalid argument) is
          // no predecessor evidence: debug, never silence (amendment #6 / E4).
          return { kind: 'no-evidence', detail: String(error) };
        }
      }
    }
    return {
      kind: 'report',
      fatal: fatal !== null,
      reason: fatal?.reason ?? null,
      stage: record.stage === '' ? SHUTDOWN_BEGIN_STAGE : record.stage,
    };
  };

  const emit = (record: ShutdownRecord, decision: Extract<PredecessorDecision, { kind: 'report' }>): boolean => {
    const localHost = hostname();
    const detail = decision.fatal
      ? `predecessor shutdown ended in a fatal error — pid ${String(record.pid)} on ${record.host}, ` +
        `stage ${decision.stage}: ${decision.reason ?? 'no reason recorded'}`
      : record.terminal?.outcome === 'forced'
        ? `predecessor shutdown was forced out — pid ${String(record.pid)} on ${record.host}, ` +
          `stage ${decision.stage} (the force guard interrupted its teardown)`
        : `predecessor shutdown did not finish — pid ${String(record.pid)} on ${record.host}, last stage ${decision.stage}`;
    const terminalField = record.terminal === null
      ? {}
      : { terminal: record.terminal.outcome, ...(decision.reason === null ? {} : { reason: decision.reason }) };
    logger.warn(detail, {
      predecessor_pid: record.pid,
      predecessor_host: record.host,
      local_host: localHost,
      stage: decision.stage,
      ...terminalField,
      started_at: record.startedAt,
      predecessor_boot_id: record.bootId,
    });
    try {
      ledger.appendCustomEvent({
        kind: record.terminal?.outcome === 'fatal' ? FATAL_SHUTDOWN_EVENT : UNFINISHED_SHUTDOWN_EVENT,
        payload: {
          pid: record.pid,
          host: record.host,
          stage: decision.stage,
          ...terminalField,
          started_at: record.startedAt,
          boot_id: record.bootId,
        },
      });
    } catch (error) {
      // The durable event is the record of record (amendment #1): without it the
      // report is unfinished, so the marker is NOT written and a later boot
      // reports again. The log line above already names this failure's subject.
      logger.error('unfinished-shutdown service event could not be recorded — leaving the record unmarked', {
        error: String(error),
      });
      return false;
    }
    return true;
  };

  const debugNoEvidence = (state: string, detail?: string, pid?: number): void => {
    logger.debug('shutdown record carries no predecessor evidence', {
      state,
      ...(detail === undefined ? {} : { detail }),
      ...(pid === undefined ? {} : { predecessor_pid: pid }),
    });
  };

  /** One predecessor reported once: the carried copy and the main record are
   * reconciled by IDENTITY (pid + startedAt + bootId), never by byte equality
   * (amendments #10 / C1-C2 and #11 / V1). */
  const handledByDeferredPass = new Set<string>();
  const identityKey = (record: ShutdownRecord): string =>
    `${String(record.pid)}\u0000${record.startedAt}\u0000${record.bootId}`;
  const markReported = (record: ShutdownRecord): boolean => {
    try {
      store.markShutdownRecordReported(process.pid, record);
      return true;
    } catch (error) {
      logger.error('shutdown record could not be marked reported', { error: String(error) });
      return false;
    }
  };
  const markCarried = (record: ShutdownRecord): boolean => {
    try {
      store.markDeferredShutdownRecordReported(record, process.pid);
      return true;
    } catch (error) {
      logger.error('carried-forward shutdown record could not be marked reported', { error: String(error) });
      return false;
    }
  };
  const clearCarried = (record: ShutdownRecord): boolean => {
    try {
      store.clearDeferredShutdownRecord(record);
      return true;
    } catch (error) {
      logger.error('carried-forward shutdown record could not be cleared — its report marker prevents a second event', {
        error: String(error),
      });
      return false;
    }
  };

  const mainRead = store.readShutdownRecord();
  const mainRecord = mainRead.state === 'ok' ? mainRead.record : null;
  const deferredRead = store.readDeferredShutdownRecords();

  // 1. Carried-forward (declined) predecessors, oldest first.
  if (deferredRead.state === 'ok') {
    for (const entry of deferredRead.entries) {
      const snapshot = entry.record;
      // Amendment #13 / Z2: EVERY path that can decide to report consults the
      // marker first. An entry (or the authoritative record) already reported
      // is never re-emitted when its cleanup failed.
      if (entry.reported_at !== undefined) {
        // When the main record is the same predecessor and its own marker
        // never landed, the main pass below must not report it again: write
        // that marker now, and keep the entry until it is written, because
        // until then the entry is all that remembers the report.
        if (mainRecord !== null && sameShutdownPredecessor(mainRecord, snapshot)) {
          handledByDeferredPass.add(identityKey(mainRecord));
          if (mainRecord.reported === null && !markReported(mainRecord)) continue;
        }
        clearCarried(snapshot);
        continue;
      }
      // The authoritative main record wins whenever it is the SAME
      // predecessor: the snapshot may be stale (that predecessor advanced or
      // finished after the deferral). Decide — and report — only the main
      // record's current state, never the snapshot's old one.
      const authoritative = mainRecord !== null && sameShutdownPredecessor(mainRecord, snapshot) ? mainRecord : null;
      if (authoritative !== null) {
        handledByDeferredPass.add(identityKey(authoritative));
        if (authoritative.reported !== null) {
          // Already reported, and the cleanup failed once: clear it now and
          // emit nothing.
          clearCarried(snapshot);
          continue;
        }
        const decision = decide(authoritative);
        if (decision.kind === 'report') {
          if (emit(authoritative, decision)) {
            // Mark BOTH the authoritative record and the carried entry first
            // (amendments #15 X3, #13 Z2): either marker alone would survive
            // the other's cleanup, so a failed cleanup can never re-emit.
            const mainMarked = markReported(authoritative);
            const entryMarked = markCarried(snapshot);
            if (mainMarked && entryMarked) clearCarried(snapshot);
          }
        } else if (decision.kind === 'settle') {
          clearCarried(snapshot);
        } else if (decision.kind === 'defer') {
          // Still draining: refresh the snapshot with the CURRENT state so a
          // later boot sees the latest known stage, not the deferral's.
          try {
            store.deferShutdownRecord(authoritative);
          } catch (error) {
            logger.error('declined predecessor shutdown record could not be refreshed', { error: String(error) });
          }
        } else {
          debugNoEvidence('unprobeable', decision.detail, authoritative.pid);
        }
        continue;
      }
      // No authoritative record for this predecessor (the main file was
      // replaced, is absent, or belongs to another predecessor): the snapshot
      // is the only evidence, and its stage is its last recorded one.
      const decision = decide(snapshot);
      if (decision.kind === 'report') {
        if (emit(snapshot, decision)) {
          // The entry is the only evidence on this path, so its own marker is
          // written before the cleanup (a failed cleanup then cannot re-emit),
          // and the cleanup runs even when the marker fails (a cleared entry
          // cannot re-emit either).
          markCarried(snapshot);
          clearCarried(snapshot);
        }
      } else if (decision.kind === 'settle') {
        clearCarried(snapshot);
      } else if (decision.kind === 'no-evidence') {
        debugNoEvidence('unprobeable', decision.detail, snapshot.pid);
      }
      // 'defer' leaves the entry in place for the next boot.
    }
  } else if (deferredRead.state !== 'missing') {
    debugNoEvidence(deferredRead.state, deferredRead.detail);
  }

  // 2. The current on-disk record.
  if (mainRead.state !== 'ok') {
    debugNoEvidence(mainRead.state, mainRead.state === 'missing' ? undefined : mainRead.detail);
    return;
  }
  const record = mainRead.record;
  if (record.reported !== null) return;
  // The predecessor was already decided above through its carried copy.
  if (handledByDeferredPass.has(identityKey(record))) return;
  const decision = decide(record);
  if (decision.kind === 'settle') return;
  if (decision.kind === 'no-evidence') {
    debugNoEvidence('unprobeable', decision.detail, record.pid);
    return;
  }
  if (decision.kind === 'defer') {
    // Carry the declined record forward, so this process's own checkpoint can
    // replace the main record without losing the predecessor (amendment #7).
    try {
      store.deferShutdownRecord(record);
    } catch (error) {
      logger.error('declined predecessor shutdown record could not be carried forward', { error: String(error) });
    }
    return;
  }
  if (!emit(record, decision)) return;
  markReported(record);
}

/** The process seams the fatal exit handlers drive (main.ts passes the real
 * `process.on` and `process.exit`; tests capture them). */
export interface FatalExitHandlerOptions {
  /** The live store, read lazily: handlers are registered before it exists. */
  readonly store: () => Pick<SessionStore, 'finishShutdownRecord' | 'persistSnapshot'> | undefined;
  readonly logger: ServiceShutdownLogger & { error(msg: string, fields?: Record<string, unknown>): void };
  readonly exit: (code: number) => void;
  readonly on: (
    event: 'uncaughtException' | 'unhandledRejection',
    handler: (value: unknown) => void,
  ) => void;
}

/**
 * The process's fatal exit handlers (owner amendment #2 / S2, corrected by
 * amendment #13 / Z1). A fatal error after the shutdown record exists used to
 * leave `terminal: null` and exit — indistinguishable to the next boot from an
 * external kill, while the real cause sat in the same log. Each handler logs
 * the fatal line, writes the shutdown record's terminal `fatal` entry NAMING
 * the failure WHEN THE RECORD IS WRITABLE, leaves the size snapshot honest
 * (best effort), and exits 1.
 *
 * A write failure on this path CANNOT leave a terminal entry: the durable file
 * is exactly what could not be written. That is stated rather than papered
 * over — the handler logs `fatal exit shutdown record write failed` and still
 * exits (a dying process is never kept alive by bookkeeping). During a
 * shutdown the record stays readable at its last stage, so the next boot
 * reports that unfinished shutdown and the fatal log line names the cause.
 * Outside a shutdown there is no record of this exit at all: only the log line
 * names it. It is extracted from `main.ts` so these writes execute in tests
 * rather than being asserted from source text.
 */
export function registerFatalExitHandlers(options: FatalExitHandlerOptions): void {
  const recordFatal = (label: string, value: unknown): void => {
    const detail = value instanceof Error ? `${label}: ${value.message}` : `${label}: ${String(value)}`;
    try {
      options.store()?.finishShutdownRecord('fatal', detail);
    } catch (error) {
      options.logger.error('fatal exit shutdown record write failed', { error: String(error) });
    }
    try {
      options.store()?.persistSnapshot();
    } catch {
      /* dying anyway */
    }
  };
  options.on('uncaughtException', (error) => {
    options.logger.error('uncaught exception', {
      error: String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
    recordFatal('uncaught exception', error);
    options.exit(1);
  });
  options.on('unhandledRejection', (reason) => {
    options.logger.error('unhandled rejection', { reason: String(reason) });
    recordFatal('unhandled rejection', reason);
    options.exit(1);
  });
}

/**
 * Run the graceful shutdown once. The caller owns the re-entrancy guard
 * (`shuttingDown`) and the pacing signal; this function performs the abort,
 * arms the force-exit guard, runs every stage isolated, re-arms the guard
 * immediately before the bounded runtime teardown, and exits exactly once.
 */
export function startServiceShutdown(options: ServiceShutdownOptions): void {
  const { signal, exitCode, logger, state, serviceStop, exit } = options;
  serviceStop.abort();
  logger.info('shutdown begin', { signal, exit_code: exitCode });
  /** The last teardown stage this shutdown entered — the cursor the durable
   * record moves before each stage and the guard names if it has to force the
   * exit. */
  let currentStage: string = SHUTDOWN_BEGIN_STAGE;
  /** Record a stage BEFORE its work begins, so a process ended mid-stage leaves
   * that stage as its last recorded one. A record failure is loud and never
   * stops the shutdown. */
  const recordStage = (stage: string): void => {
    currentStage = stage;
    try {
      state.store?.recordShutdownStage(stage);
    } catch (error) {
      logger.error('shutdown stage record failed', { stage, error: String(error) });
    }
  };
  /** Write the terminal entry this seam's own exit produces. A failure is loud
   * and never keeps the process from exiting. */
  const finishRecord = (outcome: 'complete' | 'failed' | 'forced'): void => {
    try {
      state.store?.finishShutdownRecord(outcome);
    } catch (error) {
      logger.error('shutdown record terminal write failed', { outcome, error: String(error) });
    }
  };
  const armForceExit = (): ReturnType<typeof setTimeout> => {
    const timer = setTimeout(() => {
      logger.error('shutdown timeout — forcing exit', { signal, stage: currentStage });
      // The process leaves through this seam, so it leaves a terminal record
      // naming the stage it interrupted (the next boot then stays quiet).
      finishRecord('forced');
      exit(1);
    }, SHUTDOWN_FORCE_EXIT_MS);
    // Real Node timers pin the loop until fired unless unref'd; the guard must
    // not keep a drained process alive. Fake timers (tests) may not expose
    // unref — the controlled clock drives the guard there.
    (timer as { unref?: () => void }).unref?.();
    return timer;
  };
  let forceExit = armForceExit();
  if (state.handle === undefined) {
    clearTimeout(forceExit);
    finishRecord('complete');
    logger.info('shutdown complete', { signal, note: 'signal arrived during boot' });
    exit(exitCode);
    return;
  }
  const handle = state.handle;
  // Owner amendment #6 / E1: the checkpoint below REPLACES the durable record.
  // An unmarked predecessor record (its boot report's durable event failed, or
  // its pid was alive at boot and has since died) would be lost with it, so it
  // is re-reported first. A failure is loud and never blocks the checkpoint.
  try {
    state.predecessorReport?.();
  } catch (error) {
    logger.error('predecessor shutdown re-report failed', { error: String(error) });
  }
  // Issue #243 F-H4: a DURABLE checkpoint BEFORE the first potentially-
  // unbounded await below (the chat/board/wave/child/verify/registry and
  // producer joins). It records the still-owned pending autopilot producers
  // plus the last-seen session sizes while locks and the ledger remain OPEN,
  // reusing the normal durable mechanics WITHOUT replacing the original
  // final snapshot. It never changes the watchdog/deadline/exit ordering,
  // never releases a lock, and never claims cessation.
  try {
    const pending = state.autopilot?.pendingSnapshot() ?? [];
    state.store?.writeShutdownCheckpoint({ pending });
    state.ledger?.appendCustomEvent({
      kind: 'silas.shutdown-checkpoint',
      payload: { pending_count: pending.length, pending },
    });
  } catch (error) {
    logger.error('shutdown checkpoint failed — pending ownership retained', { error: String(error) });
  }
  void Promise.resolve()
    .then(async () => {
      // Each stage isolated: a failure in one must never skip lock
      // release or the final snapshot — the next boot's growth detection
      // depends on the snapshot reflecting what this process last saw
      // (SPEC ruling 12). Chat clients go first (1001 going-away) so
      // they queue before the runtime turns die (E4); the board's
      // clients follow (E6).
      recordStage('chat');
      if (state.chat !== undefined) {
        try {
          await state.chat.dispose();
        } catch (error) {
          logger.error('chat server shutdown failed', { error: String(error) });
        }
      }
      // The Plan room is the other conversation surface: its streams end
      // with chat's, before the runtime turns die.
      if (state.planRoom !== undefined) {
        try {
          state.planRoom.dispose();
        } catch (error) {
          logger.error('plan room shutdown failed', { error: String(error) });
        }
      }
      if (state.childResultWaker !== undefined) {
        try {
          state.childResultWaker.dispose();
        } catch (error) {
          logger.error('child result waker shutdown failed', { error: String(error) });
        }
      }
      // After chat: the awareness layer's deferred-wake timer must not
      // outlive the sink it would call (idempotent, never fatal).
      recordStage('awareness');
      if (state.awareness !== undefined) {
        try {
          state.awareness.dispose();
        } catch (error) {
          logger.error('awareness shutdown failed', { error: String(error) });
        }
      }
      recordStage('board');
      if (state.board !== undefined) {
        try {
          await state.board.dispose();
        } catch (error) {
          logger.error('board server shutdown failed', { error: String(error) });
        }
      }
      recordStage('decisions');
      if (state.decisions !== undefined) {
        try {
          state.decisions.dispose();
        } catch (error) {
          logger.error('decision runtime dispose failed', { error: String(error) });
        }
      }
      recordStage('supervisor');
      if (state.supervisor !== undefined) {
        try {
          state.supervisor.dispose();
        } catch (error) {
          logger.error('supervisor dispose failed', { error: String(error) });
        }
      }
      recordStage('bob');
      if (state.bob !== undefined) {
        try {
          state.bob.stop();
        } catch (error) {
          logger.error('bob scheduler stop failed', { error: String(error) });
        }
      }
      recordStage('dream');
      if (state.dream !== undefined) {
        try {
          state.dream.stop();
        } catch (error) {
          logger.error('lesson dream scheduler stop failed', { error: String(error) });
        }
      }
      recordStage('vector');
      if (state.vector !== undefined) {
        try {
          state.vector.stop();
        } catch (error) {
          logger.error('vector raid planning stop failed', { error: String(error) });
        }
      }
      recordStage('vectorRaids');
      if (state.vectorRaids !== undefined) {
        try {
          state.vectorRaids.stop();
        } catch (error) {
          logger.error('vector raid runner stop failed', { error: String(error) });
        }
      }
      recordStage('onboarding');
      if (state.onboarding !== undefined) {
        try {
          state.onboarding.stop();
        } catch (error) {
          logger.error('onboarding stop failed', { error: String(error) });
        }
      }
      recordStage('ownerApprovals');
      if (state.ownerApprovals !== undefined) {
        try {
          state.ownerApprovals.stop();
        } catch (error) {
          logger.error('owner approvals stop failed', { error: String(error) });
        }
      }
      recordStage('laneSlimmer');
      if (state.laneSlimmer !== undefined) {
        // Bounded (#427): a slow pass never holds the rest of shutdown.
        const slimmer = state.laneSlimmer;
        await stopWithin(logger, () => slimmer.stop(), LANE_SLIMMER_STOP_WAIT_MS, 'lane slimming stop failed',
          'lane slimming did not stop in time; shutdown goes on (a lane slimmed part way is restored by its next turn)');
      }
      recordStage('expiry');
      if (state.expiry !== undefined) {
        try {
          state.expiry.stop();
        } catch (error) {
          logger.error('expiry stop failed', { error: String(error) });
        }
      }
      recordStage('repoMoves');
      if (state.repoMoves !== undefined) {
        try {
          state.repoMoves.stop();
        } catch (error) {
          logger.error('moved-repository follow-through stop failed', { error: String(error) });
        }
      }
      recordStage('disk');
      if (state.disk !== undefined) {
        // Bounded (#427 PR 3), as lane slimming: a reclaim step in flight
        // (a release, a slim) gets its bound to finish.
        const disk = state.disk;
        await stopWithin(logger, () => disk.stop(), DISK_RECLAIM_STOP_WAIT_MS, 'disk budget stop failed',
          'the disk budget did not stop in time; shutdown goes on (a release keeps its records first, and a lane slimmed part way is restored by its next turn)');
      }
      recordStage('silas');
      if (state.silas !== undefined) {
        try {
          state.silas.stop();
        } catch (error) {
          logger.error('silas driver stop failed', { error: String(error) });
        }
      }
      recordStage('providerRecovery');
      if (state.providerRecovery !== undefined) {
        try {
          state.providerRecovery.stop();
        } catch (error) {
          logger.error('provider-recovery sensor stop failed', { error: String(error) });
        }
      }
      recordStage('propertyCampaigns');
      if (state.propertyCampaigns !== undefined) {
        try {
          await state.propertyCampaigns.dispose();
        } catch (error) {
          logger.error('property campaign shutdown failed', { error: String(error) });
        }
      }
      recordStage('jobExecutionStop');
      if (state.jobExecutionStop !== undefined) {
        const jobStop = state.jobExecutionStop;
        await stopWithin(logger, () => jobStop.settled(), JOB_STOP_JOIN_WAIT_MS, 'job execution stop join failed',
          'the job execution stop did not settle in time; shutdown goes on (its requested record is re-proved at the next boot)');
      }
      recordStage('wave');
      if (state.wave !== undefined) {
        try {
          await state.wave.shutdown();
        } catch (error) {
          logger.error('Perkins review shutdown failed', { error: String(error) });
        }
      }
      recordStage('pipeline');
      if (state.pipeline !== undefined) {
        try {
          state.pipeline.dispose();
        } catch (error) {
          logger.error('pipeline dispose failed', { error: String(error) });
        }
      }
      recordStage('childWorkers');
      if (state.childWorkers !== undefined) {
        try {
          await state.childWorkers.dispose();
        } catch (error) {
          logger.error('child worker shutdown failed', { error: String(error) });
        }
      }
      recordStage('camera');
      if (state.camera !== undefined) {
        const camera = state.camera;
        await stopWithin(logger, () => camera.stop(), CAMERA_STOP_WAIT_MS, 'pr media camera stop failed',
          'the pr media camera did not stop in time; shutdown goes on (the next boot ends an app it left running)');
      }
      recordStage('verify');
      if (state.verify !== undefined) {
        try {
          await state.verify.dispose();
        } catch (error) {
          logger.error('verification scheduler shutdown failed', { error: String(error) });
        }
      }
      recordStage('deployDrift');
      state.deployDrift?.stop();
      recordStage('repoOverview');
      state.repoOverview?.stop();
      // The runtime teardown is the one bounded stage this guard supervises
      // directly (concurrent post-dispose idle proofs + adapter bridge
      // closes). Re-arm it here so elapsed time in the earlier stages cannot
      // eat into that budget and preempt a healthy bounded teardown — the
      // loss #341 exists to contain (issue #341).
      recordStage('runtime');
      clearTimeout(forceExit);
      forceExit = armForceExit();
      // #704: a lane's open wait gets its named answer while the session that
      // made it is still alive to read it; the turn it is in resumes at boot.
      if (state.reviewWaits !== undefined) {
        try {
          state.reviewWaits.stop();
        } catch (error) {
          logger.error('review waits stop failed', { error: String(error) });
        }
      }
      try {
        await disposeDirectiveResources(state.directiveProgress, state.registry);
      } catch (error) {
        logger.error('directive progress/registry dispose failed', { error: String(error) });
      }
      // Issue #243 F-H4 (corrected): registry disposal has released the
      // running producers' handles, so this plain join settles under the
      // existing approved shutdown watchdog; an unsettled producer is
      // reported, never fabricated as ceased.
      recordStage('autopilotDrain');
      if (state.autopilot !== undefined) {
        try {
          const drained = await state.autopilot.drain();
          if (!drained.settled) {
            logger.warn?.('silas autopilot producers unsettled after disposal — ownership retained for boot reconciliation', {
              pending: drained.pending,
            });
          }
        } catch (error) {
          logger.error('silas autopilot drain failed', { error: String(error) });
        }
      }
      recordStage('sessionStore');
      if (state.store !== undefined) {
        try {
          state.store.dispose();
          state.store.persistSnapshot();
        } catch (error) {
          logger.error('session store shutdown failed', { error: String(error) });
        }
      }
      recordStage('ledgerDb');
      if (state.ledgerDb !== undefined) {
        try {
          state.ledgerDb.close();
        } catch (error) {
          logger.error('ledger shutdown failed', { error: String(error) });
        }
      }
      recordStage('handle');
      await handle.stop();
    })
    .then(() => {
      clearTimeout(forceExit);
      finishRecord('complete');
      logger.info('shutdown complete', { signal });
      // A roll swap exits with ROLL_SWAP_EXIT_CODE (75, non-zero): the
      // shipped launchd/systemd units restart on an unsuccessful exit
      // and stay down on a clean one. A normal stop keeps exit 0.
      exit(exitCode);
    })
    .catch((error: unknown) => {
      clearTimeout(forceExit);
      finishRecord('failed');
      logger.error('shutdown failed', { signal, error: String(error) });
      exit(1);
    });
}
