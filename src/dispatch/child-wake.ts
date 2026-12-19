import type { BusEvent, EventBus } from '../events/bus.js';
import type { ChildWorkerRecord, LedgerApi } from '../ledger/api.js';
import { isJobTerminal } from '../ledger/states.js';
import type { LogLevel } from '../logger.js';

/**
 * Child-result wakes (issue #161 (6), docs/FLOW.md §4e "When a child ends
 * after its parent's turn"). A parent minion that ends its turn while a
 * child worker still runs would never hear the child's result: nothing
 * prompts an idle session. When a child ends and its parent is between
 * turns, GC wakes the parent with the result: one directive for every
 * ended child it has not read yet, sent through the existing #640
 * directive machinery (`main.ts` runs it with `executeAcceptedDirective`,
 * which resumes the live session or its recorded one).
 *
 * What is durable, so a restart neither repeats nor loses a wake:
 * - the child's result row;
 * - a seen mark when the parent read the result itself (its list or
 *   cancel tool), which no wake then carries;
 * - each wake, written with its directive request in one transaction.
 *   A child is carried while that request is live or settled; a failed or
 *   retired one leaves it to the next wake, and after
 *   {@link CHILD_WAKE_MAX_FAILED} such wakes GC stops and logs it.
 *
 * No wake starts while the parent is in a turn, errored, stopped by
 * supervision, or superseded; while its job is ended, parked or held for a
 * plan conflict; while a roll is under way; or while another directive,
 * re-brief or producer holds the lane (a sibling child still working
 * included, so one wake carries every child that ended meanwhile). Each of those ends with an event
 * the waker listens to, and a periodic sweep catches the rest.
 */

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/** Wakes that did not reach the parent before GC stops carrying a child. */
export const CHILD_WAKE_MAX_FAILED = 3;
/** The longest report text one child contributes to a wake. */
export const CHILD_WAKE_REPORT_MAX_CHARS = 4_000;
const DEFAULT_BATCH_MS = 5_000;
const DEFAULT_SWEEP_MS = 60_000;

/** Why a parent is not woken now; null when it may be. */
export type ChildWakeHold =
  | 'not-a-parent'
  | 'job-ended'
  | 'parked'
  | 'plan-held'
  | 'not-working'
  | 'stopped'
  | 'in-turn'
  | 'errored'
  | 'superseded'
  | 'roll'
  | 'directive-live'
  | 'producer-live';

/** The directive text of one wake: each ended child's purpose, outcome and
 * report, cut at {@link CHILD_WAKE_REPORT_MAX_CHARS}. */
export function renderChildResultWake(children: readonly ChildWorkerRecord[]): string {
  if (children.length === 0) throw new Error('a child-result wake carries at least one ended child');
  const one = children.length === 1;
  const lines = [
    one
      ? 'GC: a child worker on your job ended after your last turn did. Its result:'
      : 'GC: child workers on your job ended after your last turn did. Their results:',
  ];
  for (const child of children) {
    const report = child.resultSummary ?? '(no report)';
    const cut = report.length > CHILD_WAKE_REPORT_MAX_CHARS;
    lines.push(
      '',
      `Child ${child.id} (${child.authority}): ${child.resultState ?? 'ended'}`,
      `Purpose: ${child.purpose}`,
      'Report:',
      cut ? `${report.slice(0, CHILD_WAKE_REPORT_MAX_CHARS)}\n… (cut here; list_child_workers shows the whole report)` : report,
    );
  }
  lines.push('', 'Carry on with your task using these results. When you are done, end your turn as usual.');
  return lines.join('\n');
}

export interface ChildWakeLedger {
  childWakeCandidates: LedgerApi['childWakeCandidates'];
  getAgent: LedgerApi['getAgent'];
  getJob: LedgerApi['getJob'];
  getChildWorker: LedgerApi['getChildWorker'];
  listChildWorkers: LedgerApi['listChildWorkers'];
  listImplementerMinions: LedgerApi['listImplementerMinions'];
  childResultsSeen: LedgerApi['childResultsSeen'];
  childResultWakes: LedgerApi['childResultWakes'];
  childLifecycleSeqs: LedgerApi['childLifecycleSeqs'];
  childWakeEpoch: LedgerApi['childWakeEpoch'];
  latestJobEvent: LedgerApi['latestJobEvent'];
  beginChildResultWake: LedgerApi['beginChildResultWake'];
  getDirective: LedgerApi['getDirective'];
  listPendingDirectives: LedgerApi['listPendingDirectives'];
  listPendingRebriefs: LedgerApi['listPendingRebriefs'];
  liveProducerBlockers: LedgerApi['liveProducerBlockers'];
  latestSupervisionEvent: LedgerApi['latestSupervisionEvent'];
  planConflictHeld: LedgerApi['planConflictHeld'];
}

export interface ChildResultWakerOptions {
  readonly ledger: ChildWakeLedger;
  readonly bus: Pick<EventBus, 'subscribe'>;
  /** Run the accepted wake request in the #640 directive machinery
   * (main: executeAcceptedDirective). */
  readonly run: (input: { readonly jobId: string; readonly requestId: string }) => Promise<void>;
  /** True while a roll (update or restart) is under way: no wake starts. */
  readonly rollUnderWay: () => boolean;
  /** How long a child's end waits for its siblings before the wake. */
  readonly batchMs?: number;
  /** The periodic sweep; 0 = none (tests drive `sweep`). */
  readonly sweepMs?: number;
  readonly log?: Log;
}

export interface ChildResultWaker {
  /** Try every parent that may be owed a wake (boot, and the periodic
   * sweep). */
  sweep(): Promise<void>;
  /** Resolves when no wake is queued or running. */
  idle(): Promise<void>;
  dispose(): void;
}

const LIVE_DIRECTIVE_STATES = ['dispatching', 'admitted'] as const;
/** An agent's turn has ended: the parent's, or a child's session closing. */
const AGENT_OUT_OF_TURN: ReadonlySet<string> = new Set(['idle', 'disposed', 'error']);
/** A supervision stop on the parent has ended. */
const SUPERVISION_RELEASES: ReadonlySet<string> = new Set(['supervision.rearmed', 'supervision.stop-superseded', 'supervision.stop-closed']);
/** The newest supervision event that leaves the agent stopped. */
const SUPERVISION_STOPS: ReadonlySet<string> = new Set(['supervision.escalated', 'supervision.breaker', 'supervision.rearm-fenced']);
/** A job's status or its lane's directive has changed. */
const LANE_RELEASES: ReadonlySet<string> = new Set(['job.status', 'silas.directive-settled', 'silas.directive-failed', 'silas.directive-retired']);
/** A wake request that did not reach its parent: the parent is owed again. */
const WAKE_UNDELIVERED: ReadonlySet<string> = new Set(['silas.directive-failed', 'silas.directive-retired']);
const WAKE_REQUEST_PREFIX = 'child-results:';

/** The parent a child-result wake request was sent to, from its id
 * (`child-results:<parent agent id>:<n>`); null for any other request. */
function wakeParentOf(requestId: unknown): string | null {
  if (typeof requestId !== 'string' || !requestId.startsWith(WAKE_REQUEST_PREFIX)) return null;
  const rest = requestId.slice(WAKE_REQUEST_PREFIX.length);
  const cut = rest.lastIndexOf(':');
  return cut > 0 ? rest.slice(0, cut) : null;
}

export function createChildResultWaker(options: ChildResultWakerOptions): ChildResultWaker {
  const { ledger } = options;
  const log: Log = options.log ?? (() => {});
  const batchMs = options.batchMs ?? DEFAULT_BATCH_MS;
  const sweepMs = options.sweepMs ?? DEFAULT_SWEEP_MS;
  // The parents that may be owed a wake, with their jobs, and the agent ids
  // of their ended children (a child session closing may free the lane).
  // Every event is a lookup here; only an owed parent costs ledger reads,
  // and those are bounded by its own children and wakes.
  const owedParents = new Map<string, string>();
  const childSessions = new Map<string, string>();
  // Wakes for different parents run side by side (the pacing gate bounds
  // the turns); one parent has at most one wake in flight, and a reason
  // to wake it again while it runs is kept for when it ends.
  const inFlight = new Set<string>();
  const again = new Set<string>();
  const batching = new Map<string, ReturnType<typeof setTimeout>>();
  const exhaustedLogged = new Set<string>();
  const waiters: (() => void)[] = [];
  let disposed = false;

  function track(parentAgentId: string, jobId: string): void {
    owedParents.set(parentAgentId, jobId);
  }

  function forget(parentAgentId: string): void {
    owedParents.delete(parentAgentId);
    for (const [session, parent] of childSessions) if (parent === parentAgentId) childSessions.delete(session);
  }

  // The one durable mark of the waker's first start: a child that ended
  // before it ended under a build that had no waker, and is never carried.
  const epoch = ledger.childWakeEpoch();
  for (const candidate of ledger.childWakeCandidates(epoch)) track(candidate.parentAgentId, candidate.jobId);

  function hold(parentAgentId: string, jobId: string): ChildWakeHold | null {
    const parent = ledger.getAgent(parentAgentId);
    if (parent === null || parent.role !== 'minion' || parent.parentage === 'child' || parent.parentAgentId !== null || parent.jobId !== jobId) return 'not-a-parent';
    const job = ledger.getJob(jobId);
    if (job === null || isJobTerminal(job.status)) return 'job-ended';
    if (job.status === 'parked') return 'parked';
    if (ledger.planConflictHeld(job.id)) return 'plan-held';
    // A wake belongs to a lane its minion still works: a delivered or
    // in-review job is owned by Gru's report or the review, and a blocked
    // or not yet started one by whoever must unblock it.
    if (job.status !== 'working') return 'not-working';
    const supervision = ledger.latestSupervisionEvent(parentAgentId);
    if (supervision !== null && SUPERVISION_STOPS.has(supervision.kind)) return 'stopped';
    if (parent.state === 'spawning' || parent.state === 'streaming') return 'in-turn';
    if (parent.state === 'error') return 'errored';
    // The directive goes to the job's minion: a newer top-level minion on
    // the job would get a result it never asked for.
    if (ledger.listImplementerMinions(job.id)[0]?.id !== parentAgentId) return 'superseded';
    if (options.rollUnderWay()) return 'roll';
    if (ledger.listPendingDirectives({ jobId: job.id, states: LIVE_DIRECTIVE_STATES }).length > 0 || ledger.listPendingRebriefs({ jobId: job.id }).length > 0) return 'directive-live';
    // The directive machinery defers while any producer runs on the job
    // (a sibling child still working included): wait for the last of them,
    // so the wake carries every child that ended meanwhile.
    if (ledger.liveProducerBlockers(job.id).length > 0) return 'producer-live';
    return null;
  }

  /** The ended children a wake should carry now, and those GC gave up on.
   * A child queued before the job's latest delivery is past it: the turn
   * that delivered did not wait for it, so its result is not carried (the
   * parent can still list it). Nor is a child that ended before the
   * waker's first start. */
  function owed(parentAgentId: string, jobId: string): { readonly carry: readonly ChildWorkerRecord[]; readonly exhausted: readonly ChildWorkerRecord[] } {
    const finished = ledger.listChildWorkers({ parentAgentId }).filter((child) => child.resultState !== null);
    if (finished.length === 0) return { carry: [], exhausted: [] };
    const delivered = ledger.latestJobEvent(jobId, 'job.delivered')?.seq ?? 0;
    const seqs = ledger.childLifecycleSeqs(jobId);
    const ended = finished.filter((child) => {
      const seq = seqs.get(child.id);
      if (seq?.queued == null || seq.ended === null) {
        throw new Error(`child worker ${child.id} has no child.queued or child.result event — the ledger writes each with its change`);
      }
      return seq.queued > delivered && seq.ended > epoch;
    });
    if (ended.length === 0) return { carry: [], exhausted: [] };
    const seen = ledger.childResultsSeen(parentAgentId);
    const carried = new Set<string>();
    const failed = new Map<string, number>();
    for (const wake of ledger.childResultWakes(parentAgentId)) {
      const state = ledger.getDirective(wake.requestId)?.state;
      if (state === undefined) throw new Error(`child-result wake ${wake.requestId} has no directive request — the two are written together`);
      for (const id of wake.childIds) {
        if (state === 'failed' || state === 'retired') failed.set(id, (failed.get(id) ?? 0) + 1);
        else carried.add(id);
      }
    }
    const open = ended.filter((child) => !seen.has(child.id) && !carried.has(child.id));
    return {
      carry: open.filter((child) => (failed.get(child.id) ?? 0) < CHILD_WAKE_MAX_FAILED),
      exhausted: open.filter((child) => (failed.get(child.id) ?? 0) >= CHILD_WAKE_MAX_FAILED),
    };
  }

  /** Try one parent. True when GC sent a wake and its request ended
   * failed or retired: the next sweep or another release tries again. */
  async function wake(parentAgentId: string): Promise<boolean> {
    const jobId = owedParents.get(parentAgentId);
    if (jobId === undefined) return false;
    const { carry, exhausted } = owed(parentAgentId, jobId);
    for (const child of exhausted) {
      if (exhaustedLogged.has(child.id)) continue;
      exhaustedLogged.add(child.id);
      log('warn', 'child result never reached its parent; GC stopped waking it for this child', {
        parent: parentAgentId, child: child.id, failed_wakes: CHILD_WAKE_MAX_FAILED,
      });
    }
    if (carry.length === 0) {
      forget(parentAgentId);
      return false;
    }
    const reason = hold(parentAgentId, jobId);
    if (reason === 'job-ended' || reason === 'not-a-parent') {
      forget(parentAgentId);
      return false;
    }
    if (reason !== null) {
      log('debug', 'child result wake held', { parent: parentAgentId, hold: reason, children: carry.map((child) => child.id) });
      return false;
    }
    let requestId: string;
    try {
      requestId = ledger.beginChildResultWake({ parentAgentId, jobId, childIds: carry.map((child) => child.id), directive: renderChildResultWake(carry) }).requestId;
    } catch (error) {
      // A lane claimed between the hold check and the intent: the claim's
      // own end wakes the parent again.
      log('info', 'child result wake refused by the lane', { parent: parentAgentId, job: jobId, error: String(error) });
      return false;
    }
    log('info', 'child result wake began', { parent: parentAgentId, job: jobId, request: requestId, children: carry.map((child) => child.id) });
    try {
      await options.run({ jobId, requestId });
    } catch (error) {
      log('error', 'child result wake turn threw', { parent: parentAgentId, job: jobId, request: requestId, error: String(error) });
    }
    const after = ledger.getDirective(requestId);
    if (after?.state === 'failed' || after?.state === 'retired') {
      log('warn', 'child result wake did not reach the parent; the next sweep tries again', { parent: parentAgentId, request: requestId, state: after.state, reason: after.failReason });
      return true;
    }
    return false;
  }

  function schedule(parentAgentId: string): void {
    if (disposed || !owedParents.has(parentAgentId)) return;
    if (inFlight.has(parentAgentId)) {
      again.add(parentAgentId);
      return;
    }
    inFlight.add(parentAgentId);
    // This try covers every child that ended so far: a batch still timing
    // for the parent is spent, so it cannot send a second try behind it.
    const pending = batching.get(parentAgentId);
    if (pending !== undefined) {
      clearTimeout(pending);
      batching.delete(parentAgentId);
    }
    void wake(parentAgentId)
      .catch((error: unknown) => {
        log('error', 'child result wake failed inside GC', { parent: parentAgentId, error: String(error) });
        return false;
      })
      .then((undelivered) => {
        inFlight.delete(parentAgentId);
        // A wake that did not reach its parent is not sent again at once:
        // what asked for it while it ran was its own turn ending or its own
        // request failing, and one transient cause must not burn every
        // try in a second. The next sweep or a later release sends it.
        const rerun = again.delete(parentAgentId) && !undelivered;
        if (rerun) schedule(parentAgentId);
        settleWaiters();
      });
  }

  function settleWaiters(): void {
    if (inFlight.size === 0 && batching.size === 0) for (const done of waiters.splice(0)) done();
  }

  function batch(parentAgentId: string): void {
    if (disposed || batching.has(parentAgentId)) return;
    batching.set(parentAgentId, setTimeout(() => {
      batching.delete(parentAgentId);
      schedule(parentAgentId);
      settleWaiters();
    }, batchMs));
  }

  const unsubscribe = options.bus.subscribe((event: BusEvent) => {
    if (disposed) return;
    if (event.kind === 'child.result') {
      const childId = (event.payload as { childId?: unknown } | null)?.childId;
      const child = typeof childId === 'string' ? ledger.getChildWorker(childId) : null;
      if (child === null) return;
      track(child.parentAgentId, child.jobId);
      if (child.agentId !== null) childSessions.set(child.agentId, child.parentAgentId);
      batch(child.parentAgentId);
      return;
    }
    if (WAKE_UNDELIVERED.has(event.kind) && event.jobId !== null) {
      // A wake's own failure or retirement: the parent is owed again, but
      // only the sweep or another release sends it.
      const parent = wakeParentOf((event.payload as { request_id?: unknown } | null)?.request_id);
      if (parent !== null) {
        track(parent, event.jobId);
        return;
      }
    }
    const agentId = event.agentId;
    if (agentId !== null && (event.kind === 'agent.state' ? AGENT_OUT_OF_TURN.has(String((event.payload as { to?: unknown } | null)?.to)) : SUPERVISION_RELEASES.has(event.kind))) {
      // The parent's own turn ended, or a child's session closed (the
      // last producer on the lane may be gone).
      schedule(childSessions.get(agentId) ?? agentId);
      return;
    }
    const jobId = event.jobId;
    if (jobId !== null && LANE_RELEASES.has(event.kind)) {
      for (const [parent, parentJob] of owedParents) if (parentJob === jobId) schedule(parent);
    }
  });
  const timer = sweepMs > 0 ? setInterval(() => { void sweep(); }, sweepMs) : null;
  timer?.unref?.();

  async function sweep(): Promise<void> {
    for (const parent of owedParents.keys()) schedule(parent);
    await idle();
  }

  function idle(): Promise<void> {
    if (disposed || (inFlight.size === 0 && batching.size === 0)) return Promise.resolve();
    return new Promise((resolve) => { waiters.push(resolve); });
  }

  return {
    sweep,
    idle,
    dispose(): void {
      disposed = true;
      unsubscribe();
      if (timer !== null) clearInterval(timer);
      for (const pending of batching.values()) clearTimeout(pending);
      batching.clear();
      again.clear();
      for (const done of waiters.splice(0)) done();
    },
  };
}
