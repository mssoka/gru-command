import { randomUUID } from 'node:crypto';
import type { LogLevel } from '../logger.js';
import type {
  LedgerApi,
  PendingProviderRecoveryRecord,
  ProviderRouteRecord,
  ProviderWaitContinuation,
  ProviderWaitRecord,
} from '../ledger/api.js';
import type { ProviderRecoveryConfig } from '../config.js';
import {
  CLAUDE_NATIVE_PROVIDER,
  classifyProviderRejection,
  providerSupportsSensor,
  type ProviderRejectionEvidence,
  type TypedProviderResponse,
} from './classify.js';
import type { ProbeRoute, ProviderProbePort } from './probe.js';
import { blockedByOwnWallSettle } from './settle-attribution.js';
import { isJobTerminal } from '../ledger/states.js';

type Log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => void;

/**
 * Provider-recovery sensor (owner-approved 2026-09-28).
 *
 * Deterministic, in-service, provider-aware: it watches EXPLICIT durable
 * provider waits (established only from structured rejection evidence on
 * supported routes), probes each exact provider/model/credential binding
 * on a shared bounded cadence, and on completed producer evidence records
 * a deduplicated recovery + pending delivery, wakes Silas once through the
 * durable wake mechanism, and (for the Silas slot itself) performs the
 * guarded owned re-arm deterministically — the sensor never depends on the
 * stopped LLM to run.
 *
 * Hard invariants (briefing acceptance 1-8):
 * - No wait is ever inferred from generic blocked status, message prose,
 *   backlog membership, or the blanket `quota_wall` text class.
 * - One shared non-overlapping check per exact route; ≥300 s spacing; ≤12
 *   attempts/hour; durable cadence/budget across restarts.
 * - Only fresh completed provider-protocol producer evidence bound to the
 *   current incident and credential generation clears a wait.
 * - Owner control is preserved: auth/permission/billing/ambiguous
 *   failures and unsupported providers never become waits.
 */

/** The canonical route key: exact provider/model + credential binding. */
export function providerRouteKey(provider: string, model: string, fingerprint: string): string {
  return `${provider}/${model}@${fingerprint}`;
}

/** Whether a route key names the native claude.ai route. Exact and total:
 * provider ids never contain "/", so a key starts with the native provider
 * followed by "/" exactly when providerRouteKey built it for that provider.
 * Any other key (including a legacy or hand-written one) belongs to the
 * `enabled` switch — it never throws, so one odd persisted key cannot stall
 * settlement or boot reconciliation for every other route. */
export function isClaudeNativeRouteKey(routeKey: string): boolean {
  return routeKey.startsWith(`${CLAUDE_NATIVE_PROVIDER}/`);
}

/** The notifications surface the sensor needs (NotificationCenter fits).
 * r4 note: this port DECLARES postIncident, not post — the real center's
 * `post` carries no dedupe, so a `dedupe` field there was silently
 * ignored and every establishment/escalation stacked a new row. The
 * incident post is the center's durable dedupe-capable write path. */
export interface SensorNotifications {
  postIncident(input: {
    kind: string;
    routing: 'fyi' | 'action-required' | 'needs-owner';
    severity: 'info' | 'error';
    title: string;
    detail?: string | null;
    agentId?: string | null;
    dedupe: 'unacked' | 'active' | 'all';
  }): { id: string };
  resolveIncidents(kindPrefix: string, by: string): unknown;
  /** Refresh an open incident's detail in place (same id); the row as it
   * now stands — resolved if it closed first, and then never rewritten — or
   * null when it is gone. */
  updateDetail(id: string, detail: string): { readonly resolvedAt: string | null } | null;
}

/** The Silas wake surface: the existing durable wake mechanism (the
 * SilasDriver's coalescing one-slot queue). */
export interface RecoveryWakePort {
  trigger(input: { kind: 'provider.restored'; routeKey: string }): Promise<void>;
}

/** Guarded owned re-arm for the Silas logical slot (supervisor-owned
 * method; only ever re-arms the SAME slot a wait was established for). */
export interface SlotReArmPort {
  ownedProviderReArm(agentId: string, waitId: string): boolean;
}

/** A non-generation metadata reader mapped onto the probe vocabulary
 * (Codex/Claude adapters; zero generation). */
export interface MetadataReaderPort {
  read(route: ProbeRoute): Promise<import('./probe.js').ProbeOutcome>;
  /** A provider with no pi catalog route (the native claude.ai route)
   * resolves its own endpoint + credential fingerprint from the SAME
   * snapshot its reads verify; absent = the shared runtime catalog. */
  resolveRoute?(provider: string, model: string): Promise<import('./probe.js').ResolvedRoute | null>;
}

export interface ProviderRecoverySensorOptions {
  readonly config: ProviderRecoveryConfig;
  readonly ledger: LedgerApi;
  /** GLM bounded generation fallback probe (config-gated; the overlay
   * keeps it DISABLED in production). */
  readonly probe: ProviderProbePort;
  /** Non-generation metadata readers keyed by provider id. */
  readonly metadataReaders?: Readonly<Record<string, MetadataReaderPort>>;
  readonly notifications: SensorNotifications;
  readonly wake: RecoveryWakePort;
  readonly slotReArm?: SlotReArmPort;
  /** Whether the silas slot is hosted at all (config gate). */
  readonly silasHosted: () => boolean;
  readonly log?: Log;
  readonly now?: () => number;
  readonly setInterval?: typeof setInterval;
  readonly clearInterval?: typeof clearInterval;
}

/** One supervisor-observed provider wall, handed to the recorder. */
export interface ProviderWallObservation {
  readonly agentId: string;
  readonly role: string;
  readonly slotId: string | null;
  readonly jobId: string | null;
  readonly sessionFile: string | null;
  /** The supervisor's failure class ('quota_wall' | 'authentication_wall' | ...). */
  readonly failureClass: string;
  /** Structured provider identity when the runtime error carried one. */
  readonly provider: string | null;
  readonly model: string | null;
  /** The raw runtime error line (diagnostics; provider-message origin only). */
  readonly errorMessage: string;
  /** TYPED provider-response provenance (r1 #13) — required to establish a
   * wait: arbitrary turn exceptions carry none and stay owner-controlled. */
  readonly typed: TypedProviderResponse | null;
  /** The supervision incident id (the provider-wall notification). */
  readonly incidentId: string | null;
  /** The captured interrupted turn, when one existed. */
  readonly continuation: ProviderWaitContinuation | null;
}

/**
 * Establish (or decline) a provider wait from a supervisor wall stop.
 * PURE DECISION + LEDGER WRITE; no timers, no probes. Returns the wait
 * record when an eligible wait was established, null when owner control
 * is preserved (with the decision logged).
 *
 * Async only for the credential fingerprint lookup on the probe port.
 */
export async function establishProviderWait(
  sensor: ProviderRecoverySensor,
  observation: ProviderWallObservation,
): Promise<ProviderWaitRecord | null> {
  if (!sensor.enabled) return null;
  // Waiter scoping: job minions and the Silas ops slot. Everything else
  // (Gru chat, Bob consolidation, review-isolated attempts — which never
  // reach the wall stop anyway) stays owner-controlled.
  const isMinion = observation.role === 'minion' && observation.jobId !== null;
  const isSilas = observation.role === 'silas' && observation.slotId !== null;
  if (!isMinion && !isSilas) return null;
  if (observation.provider === null || observation.model === null) {
    sensor.debugLog('provider wall without structured provider identity — owner control preserved', {
      agent_id: observation.agentId,
    });
    return null;
  }
  if (!sensor.enabledFor(observation.provider)) {
    sensor.debugLog('automatic recovery is off for this provider — owner control preserved', {
      agent_id: observation.agentId,
      provider: observation.provider,
    });
    return null;
  }
  if (observation.typed === null) {
    // r1 #13: no TYPED provider-response provenance (arbitrary turn
    // exception, lost SDK shape) — never an eligible wait.
    sensor.debugLog('provider wall without typed provider-response provenance — owner control preserved', {
      agent_id: observation.agentId,
    });
    return null;
  }
  if (observation.failureClass !== 'quota_wall') {
    // The supervisor's own class already says auth/unknown/etc. — never a
    // wait. (quota_wall is necessary but NOT sufficient: the explicit
    // classifier below still decides.)
    return null;
  }
  // Typed provenance is authoritative (r1 #13). The composed-line parser
  // only refines a provider-message origin whose typed block lacked the
  // body code; it can never manufacture evidence on its own.
  const evidence: ProviderRejectionEvidence = {
    provider: observation.provider,
    model: observation.model,
    errorMessage: observation.errorMessage,
    ...(observation.typed.status !== undefined ? { status: observation.typed.status } : {}),
    ...(observation.typed.bodyCode !== undefined ? { bodyCode: observation.typed.bodyCode } : {}),
    ...(observation.typed.retryAfterMs !== undefined ? { retryAfterMs: observation.typed.retryAfterMs } : {}),
  };
  const limitClass = classifyProviderRejection(evidence);
  if (limitClass.kind !== 'temporary-recoverable') {
    sensor.debugLog('provider wall classified owner-controlled — no wait', {
      agent_id: observation.agentId,
      reason: limitClass.reason,
      status: evidence.status ?? null,
      body_code: evidence.bodyCode ?? null,
    });
    return null;
  }
  if (!providerSupportsSensor(evidence.provider)) {
    sensor.debugLog('provider has no verified sensor adapter — no wait', {
      agent_id: observation.agentId,
      provider: evidence.provider,
    });
    return null;
  }
  // Single route-truth source: the shared runtime catalog + auth snapshot
  // resolves BOTH the exact endpoint and the credential fingerprint (r1 #3).
  return sensor.resolveAndRecordWait(observation, evidence);
}

/** Service boot order (owner release 2026-10-11): the supervisor binds each
 * restored stop's re-arm control to the stop's open provider-wall row when it
 * starts, and the hand-back resolves that row when it cancels the wait. So
 * the hand-back runs FIRST: the stop then hydrates with no open control and
 * the supervisor raises a fresh re-arm control — Gru's "resume" — instead of
 * binding one the hand-back is about to resolve. A failure is logged, never
 * fatal, and never retried in this process (a cancel after hydration would
 * resolve a row the supervisor already bound): the next boot retries it. */
export function handBackThenStartSupervision(sensor: ProviderRecoverySensor, supervisor: { start(): void }, log: Log): void {
  try {
    sensor.handBackAtBoot();
  } catch (error) {
    log('error', 'provider wait hand-back failed before supervision start — kept for the next boot', { error: String(error) });
  }
  supervisor.start();
}

/** Service boot for provider recovery: the timer starts only while a switch
 * is on, and the boot reconciliation re-wakes undelivered recoveries (a no-op
 * with the whole sensor off). The hand-back of a provider whose switch is off
 * runs earlier, before supervision starts (`handBackThenStartSupervision`);
 * a boot that skipped it is logged loudly and tells Gru.
 * Returns the reconciliation so callers (and tests) can observe it settle. */
export function bootProviderRecovery(sensor: ProviderRecoverySensor, log: Log): Promise<void> {
  if (!sensor.bootHandBackClosed) {
    log('error', 'provider-recovery boot hand-back had not been attempted when provider recovery booted — open waits of a provider whose recovery is off are kept until a boot that runs it', {});
    sensor.noteBootHandBackSkipped();
  }
  if (sensor.enabled) {
    sensor.start();
  } else {
    log('info', 'provider-recovery sensor disabled — owner activation stays manual', {});
  }
  return sensor.reconcileAtBoot().then(
    () => undefined,
    (error: unknown) => { log('error', 'provider-recovery boot reconciliation failed', { error: String(error) }); },
  );
}

/** The single notice for a boot hand-back pass that failed or kept a wait. */
const HAND_BACK_FAILED = 'provider-recovery.hand-back-failed';

/** The ledger event sequence a boot hand-back failure notice was last
 * reported after — its detail ends with it, and each failing boot refreshes
 * it. Sequence order, never wall-clock time, so no clock step back can
 * reorder a report against a wait. NaN when missing or unreadable (no detail
 * at all, or another format), which the caller counts as reported. */
function lastReportedAfterSeq(row: { readonly detail: string | null }): number {
  const seq = row.detail?.match(/\(after ledger event (\d+)\)\.$/u)?.[1];
  return seq === undefined ? Number.NaN : Number(seq);
}

/** The `[provider_recovery]` switch that governs a provider. */
function switchFor(provider: string): 'claude_native' | 'enabled' {
  return provider === CLAUDE_NATIVE_PROVIDER ? 'claude_native' : 'enabled';
}

/** Rolling budget window (1 h, per the approval's 12/hour pin). */
const WINDOW_MS = 3_600_000;

/** Recorded reasons for retiring a `job-minion` wait whose agent is disposed
 * and whose job has no spawning/streaming agent left: the agent is gone and
 * nothing live owns the lane. Each disposition CALLER records its own reason
 * (`tickRoute` vs the probe's re-validation), so the audit trail says where
 * the retirement was seen. Distinct from `waiter-invalid` on purpose: the
 * audit trail must say the lane was empty, not that the waiter was malformed. */
const WAITER_GONE_WHY = 'waiter-gone';
const WAITER_GONE_DURING_CHECK_WHY = 'waiter-gone-during-check';

/** Recorded reasons for settling a slot wait that a later healthy session of
 * the same slot has outlived (#610), by the disposition caller as above. */
const OUTLIVED_WHY = 'outlived';
const OUTLIVED_DURING_CHECK_WHY = 'outlived-during-check';

/** A waiter's disposition: probe it, settle it one of the recorded ways, or
 * hold it; `outlivedBy` names the later session of its slot that outlived it. */
type WaiterDisposition = 'eligible' | 'cancel' | 'retire' | 'supersede' | 'hold' | { readonly outlivedBy: string };

export class ProviderRecoverySensor {
  readonly enabled: boolean;
  private readonly cfg: ProviderRecoveryConfig;
  private readonly ledger: LedgerApi;
  readonly probe: ProviderProbePort;
  private readonly metadataReaders: Readonly<Record<string, MetadataReaderPort>>;
  private readonly notifications: SensorNotifications;
  private readonly wake: RecoveryWakePort;
  private readonly slotReArm: SlotReArmPort | null;
  private readonly silasHosted: () => boolean;
  private readonly log: Log;
  private handBackClosed = false;
  private readonly now: () => number;
  private readonly setIntervalImpl: typeof setInterval;
  private readonly clearIntervalImpl: typeof clearInterval;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly probing = new Set<string>();
  private disposed = false;
  private lookedAt: string | null = null;

  constructor(opts: ProviderRecoverySensorOptions) {
    this.enabled = opts.config.enabled || opts.config.claudeNative;
    this.cfg = opts.config;
    this.ledger = opts.ledger;
    this.probe = opts.probe;
    this.metadataReaders = opts.metadataReaders ?? {};
    this.notifications = opts.notifications;
    this.wake = opts.wake;
    this.slotReArm = opts.slotReArm ?? null;
    this.silasHosted = opts.silasHosted;
    this.log = opts.log ?? (() => {});
    this.now = opts.now ?? Date.now;
    this.setIntervalImpl = opts.setInterval ?? setInterval;
    this.clearIntervalImpl = opts.clearInterval ?? clearInterval;
  }

  debugLog(msg: string, fields: Record<string, unknown>): void {
    this.log('info', msg, fields);
  }

  /** Reserve the observation BEFORE credential I/O: a stopped actor can
   * still have this producer pending, so its directive cannot retire yet. */
  async resolveAndRecordWait(observation: ProviderWallObservation, evidence: ProviderRejectionEvidence): Promise<ProviderWaitRecord | null> {
    let release: (() => void) | null = null;
    const authorityJobId = observation.role === 'minion' ? observation.jobId : null;
    let authorityEpoch: number | null = null;
    if (authorityJobId !== null) {
      const job = this.ledger.getJob(authorityJobId);
      if (job === null || isJobTerminal(job.status) || this.ledger.hasOpenDirectiveRecoveryHold(job.id)) {
        this.debugLog('provider observation has no current job authority — no wait', { agent_id: observation.agentId, job_id: authorityJobId });
        return null;
      }
      authorityEpoch = this.ledger.directiveRecoveryEpoch(job.id);
      release = this.ledger.beginJobAdmission(job.id, `provider wait establishment ${observation.agentId}`);
    }
    try {
      const resolved = await this.probeFor(evidence.provider).resolveRoute(evidence.provider, evidence.model);
      if (resolved === null || this.disposed || (authorityJobId !== null && this.ledger.directiveRecoveryEpoch(authorityJobId) !== authorityEpoch)) {
        this.debugLog('route/credential unavailable, sensor stopped, or authority changed — no wait', { agent_id: observation.agentId, provider: evidence.provider });
        return null;
      }
      return this.recordWait(observation, evidence, resolved.endpoint, resolved.credentialFingerprint);
    } finally {
      release?.();
    }
  }

  private retirementIdentity(wait: ProviderWaitRecord): 'current' | 'superseded' | 'unknown' {
    try {
      return this.ledger.providerWaitRetirementIdentity(wait);
    } catch (error) {
      this.log('error', 'provider retirement identity unreadable — wait held', { wait_id: wait.id, job_id: wait.jobId, error: String(error) });
      return 'unknown';
    }
  }

  /** The readiness port for a provider: a non-generation metadata reader
   * when one exists (Codex/Claude), else the GLM generation fallback ONLY
   * while config enables it (overlay: disabled in production). Returns null
   * (fail closed, no checks) when neither applies. */
  probeFor(provider: string): ProviderProbePort {
    const metadata = this.metadataReaders[provider];
    if (metadata !== undefined) {
      return {
        probe: (route) => metadata.read(route),
        resolveRoute: (p, m) => metadata.resolveRoute?.(p, m) ?? this.probe.resolveRoute(p, m),
      };
    }
    if (provider === 'zai-coding-cn' && this.cfg.glmGenerationFallback) {
      return this.probe;
    }
    // Fail-closed stub: a supported provider whose only readiness path is
    // the disabled GLM fallback resolves routes (wait establishment stays
    // possible) but every check reports a closed probe — never generation.
    return {
      probe: () =>
        Promise.resolve({
          kind: 'probe-failed',
          reason: 'no readiness path for this provider (GLM generation fallback disabled)',
          retryAfterMs: null,
        }),
      resolveRoute: (p, m) => this.probe.resolveRoute(p, m),
    };
  }

  /** Whether automatic recovery is on for a provider. The two switches are
   * independent: `claude_native` (on by default) alone governs the native
   * claude.ai route — `enabled = true` never overrides `claude_native =
   * false` — and `enabled` governs every other supported route. Routes of a
   * provider that is off are never waited on, probed or re-woken — exactly
   * as with the whole sensor off. */
  enabledFor(provider: string): boolean {
    return switchFor(provider) === 'claude_native' ? this.cfg.claudeNative : this.cfg.enabled;
  }

  /** A route (pending delivery marker) is judged by the SAME provider as its
   * waits: the recorded provider of a wait on the route, else the key. */
  private routeEnabled(routeKey: string): boolean {
    const provider = this.ledger.listProviderWaits({ routeKey })[0]?.provider;
    if (provider !== undefined) return this.enabledFor(provider);
    return isClaudeNativeRouteKey(routeKey) ? this.cfg.claudeNative : this.cfg.enabled;
  }

  /** Start the deterministic service timer (never an OS daemon). */
  start(): void {
    if (this.disposed || this.timer !== null) return;
    if (!this.enabled) {
      this.log('info', 'provider-recovery sensor disabled by config — no waits, no probes', {});
      return;
    }
    this.timer = this.setIntervalImpl(() => {
      void this.tick().catch((error: unknown) => {
        this.log('error', 'provider-recovery tick failed', { error: String(error) });
      });
    }, this.cfg.tickIntervalMs);
    this.timer.unref?.();
    this.log('info', 'provider-recovery sensor started', {
      tick_interval_ms: this.cfg.tickIntervalMs,
      cadence_min_ms: this.cfg.cadenceMinMs,
      max_attempts_per_hour: this.cfg.maxAttemptsPerHour,
    });
  }

  stop(): void {
    if (this.timer !== null) {
      this.clearIntervalImpl(this.timer);
      this.timer = null;
    }
    this.disposed = true;
  }

  /** When the sensor last completed an observation pass: that pass's start,
   * or null before its first since the service started. A lane's wait reads
   * it to tell a stop the sensor has looked at and left unresumed from one
   * it has not looked at since a restart or a sleep (#704). */
  get lastLookedAt(): string | null {
    return this.lookedAt;
  }

  /** One deterministic observation pass over every waiting route. */
  async tick(): Promise<void> {
    if (this.disposed || !this.enabled) return;
    const startedAt = new Date(this.now()).toISOString();
    const waiting = this.ledger.listProviderWaits({ status: 'waiting' }).filter((wait) => this.enabledFor(wait.provider));
    const byRoute = new Map<string, ProviderWaitRecord[]>();
    for (const wait of waiting) {
      const group = byRoute.get(wait.routeKey);
      if (group === undefined) byRoute.set(wait.routeKey, [wait]);
      else group.push(wait);
    }
    for (const [routeKey, waits] of byRoute) {
      try {
        await this.tickRoute(routeKey, waits);
      } catch (error) {
        this.log('error', 'provider-recovery route tick failed', {
          route: routeKey,
          error: String(error),
        });
      }
    }
    await this.settlePendingRecoveries();
    this.lookedAt = startedAt;
  }

  /** Re-validate waiters, then run the shared check when due. */
  private async tickRoute(routeKey: string, waits: readonly ProviderWaitRecord[]): Promise<void> {
    const eligible: ProviderWaitRecord[] = [];
    for (const wait of waits) {
      const disposition = this.validateWaiter(wait);
      if (disposition === 'eligible') eligible.push(wait);
      else if (disposition === 'cancel') {
        this.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: 'waiter-invalid' });
      } else if (disposition === 'retire') {
        this.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: WAITER_GONE_WHY });
      } else if (disposition === 'supersede') {
        this.ledger.setProviderWaitStatus(wait.id, 'superseded', { why: 'replaced' });
      } else if (typeof disposition === 'object') {
        this.settleOutlived(wait, disposition.outlivedBy, OUTLIVED_WHY);
      }
      // 'hold': kept, but not probed — ambiguous state never retires the
      // provider blocker and never spends a check on an unactionable wait.
    }
    // No eligible waiters on this route: stop polling it (demand-gated —
    // the reference's ungated default probe is deliberately not copied).
    if (eligible.length === 0) {
      const route = this.ledger.getProviderRoute(routeKey);
      if (route !== null && route.lastResult !== 'idle') {
        this.ledger.upsertProviderRoute(
          { ...route, lastResult: 'idle', updatedAt: new Date(this.now()).toISOString() },
          { kind: 'provider.route-idle', payload: { route: routeKey } },
        );
      }
      return;
    }
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    let route = this.ledger.getProviderRoute(routeKey);
    const first = eligible[0];
    if (route === null && first !== undefined) {
      route = {
        routeKey,
        provider: first.provider,
        model: first.model,
        endpoint: first.endpoint,
        credentialFingerprint: first.credentialFingerprint,
        incidentSeq: first.incidentGeneration,
        windowStart: nowIso,
        attemptsInWindow: 0,
        nextCheckAt: nowIso,
        lastAttemptAt: null,
        lastResult: null,
        consecutiveProbeFailures: 0,
        falseRecoveryCount: 0,
        suspendedUntil: null,
        updatedAt: nowIso,
      };
      this.ledger.upsertProviderRoute(route);
    }
    // Rolling window: a window older than an hour resets the budget.
    if (route === null) return; // no waiters carry this route's identity
    if (nowMs - Date.parse(route.windowStart) >= WINDOW_MS) {
      route = this.ledger.upsertProviderRoute(
        { ...route, windowStart: nowIso, attemptsInWindow: 0, updatedAt: nowIso },
      );
    }
    if (route.suspendedUntil !== null && Date.parse(route.suspendedUntil) > nowMs) return;
    if (route.attemptsInWindow >= this.cfg.maxAttemptsPerHour) {
      // Budget exhausted: next eligibility is the window rollover.
      const nextWindow = new Date(Date.parse(route.windowStart) + WINDOW_MS).toISOString();
      if (route.nextCheckAt !== nextWindow) {
        this.ledger.upsertProviderRoute({ ...route, nextCheckAt: nextWindow, updatedAt: nowIso });
      }
      return;
    }
    if (Date.parse(route.nextCheckAt) > nowMs) return;
    if (this.probing.has(routeKey)) return; // non-overlapping per route
    this.probing.add(routeKey);
    try {
      await this.checkRoute(routeKey, route, eligible);
    } finally {
      this.probing.delete(routeKey);
    }
  }

  /** Eligibility per waiter — TYPED distinction (r1 #1 phase3): the wait
   * itself is the durable record that THIS provider blocker stopped an
   * authorized unfinished continuation. Inputs are incident currency,
   * establishment-time evidence, replacement actors and explicit holds —
   * NEVER job.minion-error text, backlog membership, or `working` as
   * permission. Expected interrupted-turn churn (blocked/delivered/
   * in-review AFTER establishment) keeps the continuation ELIGIBLE;
   * pre-existing/generic blocks (those states AT establishment) HOLD with
   * zero I/O — EXCEPT a block that the ledger attributes to this wait's
   * OWN failed turn (the settle raced the wait): that is still this
   * blocker's churn, never a generic hold, and EXCEPT a DISPOSED waiter
   * with nothing live on the lane, which is retired instead of held.
   * Active review gates, stale incidents and suspensions also HOLD. The
   * disposed carve-out never pre-empts an otherwise eligible wait: a
   * normal wall stop establishes its wait before disposing its own minion,
   * so that continuation is still probed and recovered. A slot wait is
   * eligible while its slot is hosted, until a later healthy session of the
   * same slot outlives its disposed waiter (#610). */
  private validateWaiter(wait: ProviderWaitRecord): WaiterDisposition {
    if (wait.waiterKind === 'job-minion') {
      const job = wait.jobId !== null ? this.ledger.getJob(wait.jobId) : null;
      if (job === null || isJobTerminal(job.status)) return 'cancel';
      // Preserve retired debt; capacity checks cannot recreate authority.
      if (this.retirementIdentity(wait) !== 'current') return 'hold';
      if (job.status === 'parked') return 'cancel'; // explicit manual hold
      if (wait.jobId !== null) {
        // Supersession requires a newer IMPLEMENTER (Gru ruling
        // 2026-09-29 + #161 union): a newer review-only session (round-
        // or lens-bound) or a tracked child never replaces the job's
        // writer — listImplementerMinions applies all three exclusions.
        const newer = this.ledger
          .listImplementerMinions(wait.jobId)
          .find((agent) => agent.id !== wait.agentId && agent.createdAt >= wait.createdAt);
        if (newer !== undefined) return 'supersede';
      }
      // Incident currency (rotation/staleness fencing).
      const route = this.ledger.getProviderRoute(wait.routeKey);
      if (
        route === null ||
        route.credentialFingerprint !== wait.credentialFingerprint ||
        route.endpoint !== wait.endpoint
      ) {
        return 'hold'; // binding changed or is being re-established — zero I/O
      }
      if (route.suspendedUntil !== null && Date.parse(route.suspendedUntil) > this.now()) return 'hold';
      // Quality gate: an ACTIVE review round owns the lane (never cleared by
      // provider recovery). Delivered/in-review WITHOUT an active round is
      // expected churn (the round already settled or never opened).
      if (job.status === 'in-review' && this.hasActiveReviewRound(wait.jobId)) return 'hold';
      // Generic/unknown block: the job was ALREADY blocked/delivered/in-review
      // when the provider stop was classified — the interrupted-turn churn
      // explanation does not apply; hold with zero I/O until ruled otherwise.
      // The one exception: a `blocked` status the ledger attributes to THIS
      // wait's own failing turn (the dispatch settle raced the wait) is the
      // blocker's own settlement, not a foreign hold (r4 directive).
      const atEstablishment = wait.jobStatusAtEstablishment;
      const establishmentHold =
        atEstablishment === 'blocked'
          ? !blockedByOwnWallSettle(this.ledger, { jobId: wait.jobId, agentId: wait.agentId })
          : atEstablishment === 'delivered' || atEstablishment === 'in-review';
      if (establishmentHold) {
        // An ACTIVE review round owns the lane regardless of the job status
        // recorded at establishment (a delivered job can carry a pending/live
        // round): never retire under it.
        if (this.hasActiveReviewRound(wait.jobId)) return 'hold';
        // A wait whose recorded agent is DISPOSED protects no work when the
        // establishment-status hold is the only thing keeping it from probing:
        // the 2026-10-30T17:59Z wall left those minions gone and the wait only
        // fences the lane's next directive. Retire it through the normal waiter
        // disposition path, but ONLY while nothing live owns the lane: any
        // agent for the job in `spawning`/`streaming` — implementer, review-only
        // session or tracked child — keeps the wait. An ABSENT agent row is
        // unknown, never gone (fixtures and legacy rows establish waits without
        // a registered agent), and an `error` agent may still be resumed.
        //
        // This deliberately OUTRANKS the establishment-status hold: a job that
        // was already blocked/delivered/in-review when the wait was established
        // still has no owner once its agent is disposed, and the 2026-10-31
        // re-brief records three 25-hour waits fenced by exactly that ordering,
        // unrecoverable after the credential rotated. It does NOT pre-empt an
        // otherwise ELIGIBLE wait: a normal wall stop establishes the wait
        // before its own disposal, keeps its continuation, and must still be
        // probed and recovered. Every check ABOVE still wins — terminal, retired
        // debt, parked, newer implementer, incident currency, suspension and an
        // active review round all encode real work or real authority, and a live
        // agent vetoes retirement here.
        const waiterAgent = wait.agentId !== null ? this.ledger.getAgent(wait.agentId) : null;
        if (waiterAgent !== null && waiterAgent.state === 'disposed') {
          const live = this.ledger
            .listAgents()
            .some(
              (agent) =>
                agent.jobId === job.id &&
                (agent.state === 'spawning' || agent.state === 'streaming'),
            );
          if (!live) return 'retire';
        }
        return 'hold';
      }
      // Otherwise: current approved continuation — eligible through the
      // expected post-establishment status churn.
      return 'eligible';
    }
    if (!this.silasHosted()) return 'cancel';
    // #610: a slot wait whose stopped session is disposed, and which a later
    // session of the same slot outlived by completing a turn without an
    // error after the wait opened, owns nothing any more — the slot already
    // runs again. It settles as superseded, independent of any usage read
    // (one that cannot prove recovery never strands the slot's stop again),
    // and nothing is resumed, re-armed or replayed.
    const outlivedBy = this.outlivedBy(wait);
    return outlivedBy === null ? 'eligible' : { outlivedBy };
  }

  /** The later session that outlived a slot wait, or null — also when the
   * ledger cannot say (logged; the wait keeps waiting). */
  private outlivedBy(wait: ProviderWaitRecord): string | null {
    try {
      return this.ledger.providerWaitOutlivedBy(wait);
    } catch (error) {
      this.log('error', 'provider wait outlived check unreadable — wait kept', { wait_id: wait.id, error: String(error) });
      return null;
    }
  }

  /** Settle a slot wait a later healthy session outlived (#610): superseded
   * with the reason and that session recorded on the wait's
   * `provider.wait-status` event. No resume, no re-arm, no wake, no replay;
   * the terminal transition resolves the wait's own machine-owned stop alert
   * and frees the stop for a disposition. */
  private settleOutlived(wait: ProviderWaitRecord, outlivedBy: string, why: string): void {
    this.ledger.setProviderWaitStatus(wait.id, 'superseded', { why, outlived_by: outlivedBy });
    this.log('info', 'provider wait settled — a later healthy session of its slot outlived it', {
      wait_id: wait.id,
      slot: wait.slotId,
      agent_id: wait.agentId,
      outlived_by: outlivedBy,
    });
  }

  private hasActiveReviewRound(jobId: string | null): boolean {
    if (jobId === null) return false;
    try {
      return this.ledger.listRounds(jobId).some((round) => round.status === 'pending' || round.status === 'live');
    } catch {
      return false; // no rounds readable = no active gate
    }
  }

  /** r4 finding 2: settle an ASYNC check on the FRESH route row. Writing
   * the pre-charge snapshot back would refund the charged attempt and
   * revert incident_seq / false_recovery_count / suspended_until that a
   * concurrent establishment or escalation updated mid-check. */
  private settleRoute(
    routeKey: string,
    changes: Partial<ProviderRouteRecord>,
    nowIso: string,
    event?: { kind: string; payload?: Record<string, unknown> },
  ): void {
    const fresh = this.ledger.getProviderRoute(routeKey);
    if (fresh === null) return; // row gone mid-check — nothing to settle
    this.ledger.upsertProviderRoute({ ...fresh, ...changes, updatedAt: nowIso }, event);
  }

  /** The shared non-overlapping check for one route. */
  private async checkRoute(
    routeKey: string,
    route: ProviderRouteRecord,
    eligible: readonly ProviderWaitRecord[],
  ): Promise<void> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const attempts = route.attemptsInWindow + 1;
    const probeRoute: ProbeRoute = {
      provider: route.provider,
      model: route.model,
      endpoint: route.endpoint,
      credentialFingerprint: route.credentialFingerprint,
    };
    // r1 #5: reserve + CHARGE before the network I/O, in one transaction.
    // A crash after this point leaves the reservation (spent-unknown at
    // reconcile) — the budget and cadence were already advanced.
    const reservationExpiryMs = this.cfg.probeTimeoutMs + this.cfg.tickIntervalMs * 2 + 5_000;
    const blockedBy = this.ledger.reserveProviderProbe({
      routeKey,
      reservedAt: nowIso,
      expiresAt: new Date(nowMs + reservationExpiryMs).toISOString(),
    });
    if (blockedBy !== null) {
      if (Date.parse(blockedBy.expiresAt) <= nowMs) {
        // Interrupted mid-flight (crash): settle spent-unknown; the
        // previously-advanced cadence governs the next attempt.
        this.ledger.markProviderProbeSpentUnknown(routeKey);
        this.ledger.releaseProviderProbeReservation(routeKey);
        this.ledger.upsertProviderRoute(
          {
            ...route,
            lastResult: 'probe-unknown-crash',
            lastAttemptAt: nowIso,
            updatedAt: nowIso,
          },
          { kind: 'provider.probe-result', payload: { route: routeKey, result: 'probe-unknown-crash' } },
        );
      }
      return;
    }
    // The charge itself: budget + cadence advance BEFORE the I/O. Every
    // outcome class floors at the 300 s approval minimum (r1 #4).
    const provisionalDelay = this.cfg.cadenceMinMs;
    const base = {
      ...route,
      attemptsInWindow: attempts,
      lastAttemptAt: nowIso,
      consecutiveProbeFailures: 0,
      nextCheckAt: new Date(nowMs + provisionalDelay).toISOString(),
    };
    this.ledger.upsertProviderRoute(
      {
        ...base,
        updatedAt: nowIso,
      },
    );
    let outcome: Awaited<ReturnType<ProviderProbePort['probe']>>;
    try {
      outcome = await this.probeFor(route.provider).probe(probeRoute);
    } finally {
      this.ledger.releaseProviderProbeReservation(routeKey);
    }
    if (outcome.kind === 'completed') {
      // r1 #6: the check was ASYNC — reload and revalidate everything the
      // recovery is about to bind: fresh waiters (holds/completions/
      // replacements that landed mid-probe), incident currency, and the
      // route/credential binding (rotation = route change, fail closed).
      const revalidated = this.revalidateAfterCheck(route);
      if (revalidated === null) {
        // The route binding changed mid-check: never clobber the (new)
        // binding — mark the FRESH route row and recover nothing.
        const freshRoute = this.ledger.getProviderRoute(routeKey);
        if (freshRoute !== null) {
          this.ledger.upsertProviderRoute(
            { ...freshRoute, lastResult: 'route-changed-mid-check', updatedAt: nowIso },
            { kind: 'provider.probe-result', payload: { route: routeKey, result: 'route-changed-mid-check' } },
          );
        }
        return;
      }
      if (revalidated.length === 0) {
        // Valid evidence but every waiter settled mid-check: nothing to
        // deliver — record the outcome on the fresh route, commit nothing.
        this.settleRoute(routeKey, { lastResult: 'recovered-no-eligible-waiters' }, nowIso, {
          kind: 'provider.probe-result',
          payload: { route: routeKey, result: 'recovered-no-eligible-waiters' },
        });
        return;
      }
      await this.recoverRoute(route, revalidated, outcome.evidence as unknown as Record<string, unknown>, nowMs);
      return;
    }
    if (outcome.kind === 'still-limited') {
      const cadence = this.nextCheckDelay(outcome.retryAfterMs);
      this.settleRoute(
        routeKey,
        { lastResult: 'still-limited', nextCheckAt: new Date(nowMs + cadence).toISOString() },
        nowIso,
        {
          kind: 'provider.probe-result',
          payload: {
            route: routeKey,
            result: 'still-limited',
            status: outcome.status ?? null,
            body_code: outcome.bodyCode ?? null,
            next_check_at: new Date(nowMs + cadence).toISOString(),
          },
        },
      );
      return;
    }
    // probe-failed: transport/tool failure or closed-envelope failure —
    // backoff bounded, never a recovery. Credential rotation invalidates
    // the waits (route change) instead of probing against a new binding.
    const failures = route.consecutiveProbeFailures + 1;
    // r1 #4: backoff LENGTHENS beyond the cadence floor; it can never go
    // below it — 300 s minimum spacing on every outcome class.
    const backoff = Math.max(
      this.cfg.cadenceMinMs,
      Math.min(this.cfg.probeBackoffBaseMs * 2 ** (failures - 1), this.cfg.probeBackoffMaxMs),
    );
    this.settleRoute(
      routeKey,
      {
        lastResult: 'probe-failed',
        consecutiveProbeFailures: failures,
        nextCheckAt: new Date(nowMs + backoff).toISOString(),
      },
      nowIso,
      {
        kind: 'provider.probe-result',
        payload: {
          route: routeKey,
          result: 'probe-failed',
          reason: outcome.reason,
          retry_in_ms: backoff,
          // A read that failed closed on an unsupported body names what it
          // saw (#610): the failed check and the key names, never a value.
          ...(outcome.diagnostic !== undefined
            ? { diagnostic: { mismatch: outcome.diagnostic.mismatch, body_shape: outcome.diagnostic.bodyShape } }
            : {}),
        },
      },
    );
    if (outcome.reason.includes('credential rotated')) {
      for (const wait of eligible) {
        // The check was ASYNC: only a row still waiting is superseded — an
        // owner/completion transition that landed mid-check already settled
        // it and must not be re-transitioned (terminal guards).
        const current = this.ledger.getProviderWait(wait.id);
        if (current !== null && current.status === 'waiting') {
          this.ledger.setProviderWaitStatus(wait.id, 'superseded', { why: 'credential-rotated' });
        }
      }
    }
  }

  /** Trustworthy Retry-After honored within the approved cadence policy:
   * never below the 300 s floor, never above the retryAfter cap. */
  private nextCheckDelay(retryAfterMs: number | null): number {
    if (retryAfterMs === null || retryAfterMs <= 0) return this.cfg.cadenceMinMs;
    return Math.max(this.cfg.cadenceMinMs, Math.min(retryAfterMs, this.cfg.retryAfterMaxMs));
  }

  /** r1 #6: reload + revalidate AFTER the async check. Returns the
   * still-eligible waiters bound to the SAME route/credential binding, or
   * null when the route itself changed (rotation mid-check). Fresh
   * dispositions are APPLIED here (a hold/cancel/supersede that landed
   * mid-check settles now, never at some later tick). */
  private revalidateAfterCheck(route: ProviderRouteRecord): readonly ProviderWaitRecord[] | null {
    const freshRoute = this.ledger.getProviderRoute(route.routeKey);
    if (
      freshRoute === null ||
      freshRoute.credentialFingerprint !== route.credentialFingerprint ||
      freshRoute.endpoint !== route.endpoint
    ) {
      return null;
    }
    const fresh = this.ledger.listProviderWaits({ status: 'waiting', routeKey: route.routeKey });
    const eligible: ProviderWaitRecord[] = [];
    for (const wait of fresh) {
      const disposition = this.validateWaiter(wait);
      if (disposition === 'eligible') eligible.push(wait);
      else if (disposition === 'cancel') {
        this.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: 'waiter-invalid-during-check' });
      } else if (disposition === 'retire') {
        this.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: WAITER_GONE_DURING_CHECK_WHY });
      } else if (disposition === 'supersede') {
        this.ledger.setProviderWaitStatus(wait.id, 'superseded', { why: 'replaced-during-check' });
      } else if (typeof disposition === 'object') {
        this.settleOutlived(wait, disposition.outlivedBy, OUTLIVED_DURING_CHECK_WHY);
      }
    }
    return eligible;
  }

  /** Persist the ATOMIC recovery batch (r1 #7/#8): the marker, the single
   * `provider.restored` event (the ONE durable Silas delivery path — the
   * event bus wake rides the existing SilasDriver one-slot coalescing; no
   * second explicit trigger), and EVERY matching waiter's flip commit in
   * one ledger transaction. Duplicate batch = no-op. */
  private async recoverRoute(
    route: ProviderRouteRecord,
    eligible: readonly ProviderWaitRecord[],
    evidence: Record<string, unknown>,
    nowMs: number,
  ): Promise<void> {
    const nowIso = new Date(nowMs).toISOString();
    // r4 finding 2: settle on the FRESH route row — never write the
    // pre-charge snapshot back (it would refund the charged attempt and
    // revert mid-check incident/escalation updates).
    this.settleRoute(
      route.routeKey,
      { lastResult: 'recovered', nextCheckAt: new Date(nowMs + this.cfg.cadenceMinMs).toISOString() },
      nowIso,
      {
        kind: 'provider.probe-result',
        payload: { route: route.routeKey, result: 'recovered', evidence },
      },
    );
    const batchId = `recovery-${route.routeKey}-${nowMs}`;
    const generations = [...new Set(eligible.map((wait) => wait.incidentGeneration))];
    const recorded = this.ledger.commitProviderRecoveryBatch({
      id: batchId,
      routeKey: route.routeKey,
      incidentGenerations: generations,
      evidence,
      waiters: eligible.map((wait) => ({ id: wait.id, jobId: wait.jobId })),
    });
    if (recorded === null) return; // duplicate observation — never a second delivery
    this.notifications.resolveIncidents(`provider.waiting.${route.routeKey}`, 'provider-recovery-sensor');
    // The Silas logical slot re-arms deterministically through the guarded
    // owned transition — never depending on the stopped COO.
    for (const wait of eligible) {
      if (wait.waiterKind === 'silas-slot' && wait.agentId !== null && this.slotReArm !== null) {
        this.slotReArm.ownedProviderReArm(wait.agentId, wait.id);
      }
    }
    this.log('info', 'provider recovery batch committed — one durable event delivery', {
      route: route.routeKey,
      batch: batchId,
      waiters: eligible.length,
    });
  }

  /** Retire delivery markers whose every waiter settled or was superseded. */
  private async settlePendingRecoveries(): Promise<void> {
    for (const pending of this.ledger.listPendingProviderRecoveries().filter((p) => this.routeEnabled(p.routeKey))) {
      const open = this.pendingBatchWaits(pending);
      if (open.every((wait) => wait.recoveryBatchId !== null && this.retirementIdentity(wait) === 'superseded')) {
        this.ledger.clearPendingProviderRecovery(pending.id);
      }
    }
  }

  private pendingBatchWaits(pending: PendingProviderRecoveryRecord): readonly ProviderWaitRecord[] {
    return this.ledger.listProviderWaits({ routeKey: pending.routeKey }).filter((wait) =>
      wait.status === 'recovered-pending' && (wait.recoveryBatchId === pending.id || wait.recoveryBatchId === null));
  }

  /** The boot hand-back: once per sensor instance (main builds one), run by
   * `handBackThenStartSupervision` before the supervisor hydrates — the boot
   * reconciliation never hands back. A wait it cannot hand back is kept for
   * the NEXT boot, never cancelled after hydration (that would resolve a row
   * the supervisor already bound as the lane's re-arm control). A pass that
   * fails outright or keeps any wait tells Gru — one open notice, refreshed
   * (or raised) by each such boot, so no lane is left stopped in silence (a kept
   * wait may have no notice of its own) — and only a pass that keeps none
   * retires it. */
  handBackAtBoot(): number {
    if (this.handBackClosed) return 0;
    this.handBackClosed = true;
    let pass: { readonly handedBack: number; readonly kept: number };
    try {
      pass = this.handBackPass();
    } catch (error) {
      this.announceHandBackFailure('failed');
      throw error;
    }
    if (pass.kept > 0) {
      this.announceHandBackFailure('failed');
    } else {
      try {
        this.notifications.resolveIncidents(HAND_BACK_FAILED, 'provider-recovery-sensor');
      } catch (error) {
        this.log('error', 'retiring the hand-back failure notice failed', { error: String(error) });
      }
    }
    return pass.handedBack;
  }

  /** Whether this sensor's boot hand-back is closed: attempted (main
   * attempts it before supervision starts; a failed attempt counts) or
   * latched off by a skipped boot. */
  get bootHandBackClosed(): boolean {
    return this.handBackClosed;
  }

  /** A boot whose hand-back was never attempted: Gru is told (best effort),
   * so no lane is left stopped in silence, and the hand-back is latched off
   * for this process — an attempt after hydration would resolve rows the
   * supervisor already bound; the next boot runs it. */
  noteBootHandBackSkipped(): void {
    this.handBackClosed = true;
    this.announceHandBackFailure('skipped');
  }

  /** The action-required notice for a boot pass that failed outright or kept
   * a wait, or for a boot that never attempted the hand-back — ONE write per
   * boot, so a failure between steps never leaves Gru without it: an open
   * notice is refreshed in place (its detail changes, which wakes Gru again,
   * and says Gru was told before); with none open a fresh one is posted. Its
   * detail ends with the report time the repeat marker reads. Best effort: a
   * failed write is logged, never thrown. */
  private announceHandBackFailure(cause: 'failed' | 'skipped'): void {
    try {
      // The open notice, if any, is the one refreshed and the one the caveat
      // reads; with none open, the caveat reads the most recently inserted
      // notice (insertion order — a clock step back cannot reorder it; one
      // Gru disposed of was still seen).
      const open = this.ledger.findNotificationByKind(HAND_BACK_FAILED, 'active');
      const prior = open ?? this.ledger.latestNotificationByKind(HAND_BACK_FAILED);
      const what = cause === 'failed'
        ? 'Handing back the open waits of providers whose automatic recovery is off failed at boot (for some or all of them)'
        : 'The boot hand-back of providers whose automatic recovery is off was never attempted (a wiring fault — see the ' +
          '"had not been attempted" log line)';
      // The earliest report carries forward through refreshes and reposts.
      const since = prior?.detail?.match(/previously reported (\S+?)\)/u)?.[1] ?? prior?.ts;
      const told = prior === null ? ''
        : ` Gru was told before (previously reported ${since}) — check whether the lanes already resumed before you act.`;
      // Stamped with the ledger's event sequence BEFORE this write: every wait
      // established earlier has a sequence at or below it, every later one
      // above it (the write itself appends the next event).
      const detail = `${what}, so any such lane stays stopped until a restart's hand-back succeeds — see the service log.${told} ` +
        `Last reported ${new Date().toISOString()} (after ledger event ${this.ledger.latestEventSeq()}).`;
      // Refresh the open notice in place; with none open — or one closed
      // between the read and the write — post a fresh one.
      const refreshed = open !== null ? this.notifications.updateDetail(open.id, detail) : null;
      if (refreshed === null || refreshed.resolvedAt !== null) {
        this.notifications.postIncident({
          kind: HAND_BACK_FAILED,
          routing: 'action-required',
          severity: 'error',
          title: 'Provider waits not handed back at boot',
          detail,
          agentId: null,
          dedupe: 'active',
        });
      }
    } catch (error) {
      this.log('error', 'the hand-back failure notice could not be written', { error: String(error) });
    }
  }

  /** A provider's switch turned off across a restart (`claude_native` or
   * `enabled`) must never strand the waits it left open: each open wait of a
   * provider that is now off is cancelled (which resolves its own
   * machine-owned stop) and handed to Gru through one action-required notice
   * per wait (a provider stop is machine attention: Gru decides the
   * direction) — posted through the notification center, and deduped by kind
   * while unresolved, so a crash before the cancel never posts it twice while
   * it is open (once Gru has disposed of it, a boot that still finds the wait
   * open tells Gru again: a disposition does not prove the lane resumed; one
   * resolved because the switch came back on lets a later hand-back be
   * announced, marked as a repeat). No notice is posted when the owner
   * already holds the lane's stop (a legacy needs-owner row the boot's
   * re-triage left in place); an open wait is never assumed handled — a lane Gru already re-dispatched may get a
   * redundant notice, which is cheaper than a stranded one. A
   * route left with no open wait retires its "watching" notice and
   * pending delivery marker. Runs at every boot, even with the sensor off;
   * one failing wait is logged and kept for the next boot, never blocking
   * the rest. */
  handBackDisabledWaits(): number {
    return this.handBackPass().handedBack;
  }

  /** One hand-back pass: how many waits it handed back, and how many it
   * kept for the next boot. */
  private handBackPass(): { readonly handedBack: number; readonly kept: number } {
    let handedBack = 0;
    let kept = 0;
    for (const status of ['waiting', 'recovered-pending'] as const) {
      for (const wait of this.ledger.listProviderWaits({ status })) {
        if (this.enabledFor(wait.provider)) {
          // The switch is on (again): the wait is served, so a notice left by
          // an earlier hand-back that could not cancel it is not true.
          try {
            const stale = this.ledger.findNotificationByKind(`provider-recovery.recovery-off.${wait.id}`, 'active');
            if (stale !== null) this.ledger.resolveNotificationById(stale.id, 'provider-recovery-sensor');
          } catch (error) {
            this.log('error', 'resolving a stale recovery-off notice failed', { wait_id: wait.id, error: String(error) });
          }
          continue;
        }
        try {
          this.handBack(wait);
          handedBack += 1;
        } catch (error) {
          kept += 1;
          this.log('error', 'provider wait hand-back failed — kept for the next boot', { wait_id: wait.id, error: String(error) });
        }
      }
    }
    this.retireDisabledRoutes();
    if (handedBack > 0) {
      this.log('warn', 'open provider waits cancelled — automatic recovery is off for their provider', { cancelled: handedBack });
    }
    return { handedBack, kept };
  }

  /** From durable state at every boot — whichever boot cancelled the waits,
   * and even after an interrupted retirement: a route of a provider that is
   * off, with no open wait left, retires its "watching" notice and pending
   * delivery markers. */
  private retireDisabledRoutes(): void {
    const routes = new Set<string>();
    for (const wait of this.ledger.listProviderWaits()) {
      if (!this.enabledFor(wait.provider)) routes.add(wait.routeKey);
    }
    const markers = new Map<string, string[]>();
    for (const pending of this.ledger.listPendingProviderRecoveries()) {
      markers.set(pending.routeKey, [...(markers.get(pending.routeKey) ?? []), pending.id]);
      if (!this.routeEnabled(pending.routeKey)) routes.add(pending.routeKey);
    }
    for (const routeKey of routes) {
      try {
        // An exact-kind (indexed) lookup first: a long-retired route (no
        // watching notice, no marker) costs one lookup, never a scan.
        const watching = this.ledger.findNotificationByKind(`provider.waiting.${routeKey}`, 'active');
        const pendingIds = markers.get(routeKey) ?? [];
        if (watching === null && pendingIds.length === 0) continue;
        if (this.ledger.listProviderWaits({ routeKey }).some((wait) => wait.status === 'waiting' || wait.status === 'recovered-pending')) continue;
        // EXACT kind, every active row of it (never a prefix match: a legacy
        // key may prefix another live route's key). The center's prefix
        // resolve is a plain ledger call, so resolving by id loses nothing.
        // A resolved row leaves the active set; the seen-set bounds the loop
        // even if a resolve ever failed to take.
        const resolved = new Set<string>();
        let row = watching;
        for (; row !== null && !resolved.has(row.id); row = this.ledger.findNotificationByKind(`provider.waiting.${routeKey}`, 'active')) {
          resolved.add(row.id);
          this.ledger.resolveNotificationById(row.id, 'provider-recovery-sensor');
        }
        if (row !== null) {
          // A resolve that did not take: loud, and the route keeps its
          // markers (rows resolved before it stay resolved) so the next boot
          // finishes the retirement.
          throw new Error(`watching notice ${row.id} stayed active after its resolve`);
        }
        for (const id of pendingIds) this.ledger.clearPendingProviderRecovery(id);
      } catch (error) {
        this.log('error', 'retiring a handed-back route failed', { route: routeKey, error: String(error) });
      }
    }
  }

  private handBack(wait: ProviderWaitRecord): void {
    const key = switchFor(wait.provider);
    const recovered = wait.status === 'recovered-pending';
    // The wait's own quota-wall stop is the only kind a wait is established
    // for (establishProviderWait requires failureClass quota_wall). Only an
    // owner-held stop (a needs-owner row the boot's re-triage left in place;
    // the cancel never resolves owner attention) suppresses the notice. Any
    // machine stop gets it — linked (the cancel resolves it) or not (a failed
    // link write can leave the sensor-owned text on it): a redundant notice
    // to Gru is cheaper than a stranded lane. The center's per-kind dedupe
    // keeps one open stop per lane, so this one row decides.
    const laneStop = wait.agentId === null ? null
      : this.ledger.findNotificationByKind(`supervision.provider-wall.${wait.agentId}.quota_wall`, 'unacked');
    if (laneStop?.routing !== 'needs-owner') {
      const slot = wait.waiterKind === 'silas-slot';
      const subject = slot ? `Silas slot ${wait.slotId ?? wait.id}` : `Agent ${wait.agentId ?? wait.id}`;
      // Any Silas turn re-arms a stopped slot, so a directive resumes it; a
      // job lane is resumed through the re-arm control the supervisor raises
      // for its restored stop, or re-dispatched — a disposition of this
      // notice alone re-arms nothing. Machine attention: Gru decides, and
      // asks the owner only through a typed reserved decision.
      const resume = slot
        ? 'send Silas a directive (any Silas turn re-arms its slot)'
        : 'resume it (dispose its re-arm control once a live agent is adopted) or re-dispatch the job';
      // Told before — this wait's own notice (Gru disposed of it while the
      // wait stayed open, or the switch was on again in between), or a boot
      // hand-back failure reported since the wait opened, resolved or not
      // (Gru may have acted on it): say so, so a re-dispatch is not doubled.
      // "Since the wait opened" is ledger event order — the report's stamp
      // against the wait's `provider.wait-established` event — never
      // wall-clock time, so a clock step back in any direction cannot hide
      // a report. The latest stamp is on the most recently inserted notice:
      // only the open notice is ever refreshed, a new one is posted only when
      // none is open, and no notice is ever reopened. An unreadable stamp, or
      // a wait with no establishment event, counts as reported
      // (conservative).
      const announced = this.ledger.findNotificationByKind(`provider-recovery.recovery-off.${wait.id}`, 'any') !== null;
      const opened = this.ledger.providerWaitEstablishedSeq(wait.id);
      const failure = this.ledger.latestNotificationByKind(HAND_BACK_FAILED);
      const failureSince = failure !== null && (opened === null || !(lastReportedAfterSeq(failure) < opened));
      const repeat = announced
        ? 'Announced before and the wait is still open — check whether the lane already resumed before you act. '
        : failureSince
          ? 'A boot hand-back failure was reported since this wait opened — check whether the lane already resumed before you act. '
          : '';
      this.notifications.postIncident({
        kind: `provider-recovery.recovery-off.${wait.id}`,
        routing: 'action-required',
        severity: 'error',
        title: recovered
          ? `${subject}: provider recovered, automatic resume off`
          : `${subject} stopped: provider limit (automatic recovery off)`,
        detail: recovered
          ? `${repeat}The ${wait.provider} limit has cleared, but automatic provider recovery is now off ([provider_recovery] ${key} = false), ` +
            `so it was not resumed — ${resume}.`
          : `${repeat}Automatic provider recovery is off for ${wait.provider} ([provider_recovery] ${key} = false), so it stays ` +
            `stopped. Once the provider limit clears, ${resume}.`,
        agentId: wait.agentId,
        // Per-wait kind, deduped while unresolved: an open notice is never
        // re-posted by a later boot retrying a wait it could not cancel, and
        // one resolved (Gru's disposition, or the switch coming back on)
        // never blocks a later hand-back of a wait still open.
        dedupe: 'active',
      });
    }
    this.ledger.setProviderWaitStatus(wait.id, 'cancelled', { why: 'recovery-disabled' });
  }

  /** Boot/restart reconciliation: never silently re-baseline away an
   * outstanding wait or delivery. Routes keep their durable cadence; a
   * recovery that was recorded but never delivered re-wakes. It runs after
   * the supervisor hydrates, so it never hands a wait back — that is
   * `handBackAtBoot`'s, before supervision starts. */
  async reconcileAtBoot(): Promise<{ rewoken: number }> {
    if (!this.enabled) return { rewoken: 0 };
    let rewoken = 0;
    for (const pending of this.ledger.listPendingProviderRecoveries().filter((p) => this.routeEnabled(p.routeKey))) {
      const open = this.pendingBatchWaits(pending);
      if (open.every((wait) => wait.recoveryBatchId !== null && this.retirementIdentity(wait) === 'superseded')) {
        this.ledger.clearPendingProviderRecovery(pending.id);
        continue;
      }
      if (!open.some((wait) => wait.recoveryBatchId === pending.id && this.retirementIdentity(wait) === 'current')) continue;
      // The durable `provider.restored` event predates the restart; the ONE
      // delivery path is re-armed here — a single wake per open batch per
      // boot (request identity = the batch marker; the coalescer dedupes).
      await this.wake.trigger({ kind: 'provider.restored', routeKey: pending.routeKey }).catch(() => {});
      rewoken += 1;
    }
    if (rewoken > 0) {
      this.log('info', 'provider recovery deliveries reconciled at boot', { rewoken });
    }
    return { rewoken };
  }

  /** The wait-recorder half (called by establishProviderWait). */
  recordWait(
    observation: ProviderWallObservation,
    evidence: ProviderRejectionEvidence,
    endpoint: string,
    fingerprint: string,
  ): ProviderWaitRecord {
    const routeKey = providerRouteKey(evidence.provider, evidence.model, fingerprint);
    let route = this.ledger.getProviderRoute(routeKey);
    const nowIso = new Date(this.now()).toISOString();
    // Sink replays of the SAME incident are idempotent: the existing row
    // updates (never a second wait or seq bump).
    const replayed = this.ledger
      .listProviderWaits()
      .find((wait) => wait.incidentId === (observation.incidentId ?? `provider-wall.${observation.agentId}`));
    let generation = replayed?.incidentGeneration ?? 1;
    if (route === null) {
      route = {
        routeKey,
        provider: evidence.provider,
        model: evidence.model,
        endpoint,
        credentialFingerprint: fingerprint,
        incidentSeq: replayed?.incidentGeneration ?? 1,
        windowStart: nowIso,
        attemptsInWindow: 0,
        nextCheckAt: nowIso,
        lastAttemptAt: null,
        lastResult: null,
        consecutiveProbeFailures: 0,
        falseRecoveryCount: 0,
        suspendedUntil: null,
        updatedAt: nowIso,
      };
      this.ledger.upsertProviderRoute(route);
    } else if (replayed === undefined) {
      // A NEW incident on this route: the sequence advances so the next
      // recovery delivers exactly once for this incident.
      generation = route.incidentSeq + 1;
      // r4 note: if the catalog endpoint for this exact provider/model/
      // credential binding changed, re-bind the route row and retire any
      // waiting rows still bound to the old endpoint (they can never be
      // probed again) with a recorded reason — a new wait must not deadlock
      // the route on `route.endpoint !== wait.endpoint` forever.
      if (route.endpoint !== endpoint) {
        for (const stale of this.ledger.listProviderWaits({ status: 'waiting', routeKey })) {
          if (stale.endpoint !== endpoint) {
            this.ledger.setProviderWaitStatus(stale.id, 'superseded', {
              why: 'endpoint-rotated',
              from: stale.endpoint,
              to: endpoint,
            });
          }
        }
        route = this.ledger.upsertProviderRoute({
          ...route,
          endpoint,
          incidentSeq: generation,
          updatedAt: nowIso,
        });
      } else {
        route = this.ledger.upsertProviderRoute({ ...route, incidentSeq: generation, updatedAt: nowIso });
      }
    }
    // Renewed quota after a recovered continuation: a prior claimed or
    // still-pending wait for the same agent+route means the recovery was
    // false (the continuation re-hit the wall) — supersede the prior, climb
    // the bounded false-recovery ladder (escalation suspends the route
    // rather than looping).
    const lineage =
      observation.jobId !== null
        ? `job:${observation.jobId}`
        : observation.slotId !== null
          ? `slot:${observation.slotId}`
          : null;
    const prior = lineage !== null && replayed === undefined
      ? [
          ...this.ledger.listProviderWaits({ status: 'recovered-pending' }),
          ...this.ledger.listProviderWaits({ status: 'claimed' }),
        ].find((wait) => wait.lineageKey === lineage && wait.routeKey === routeKey)
      : undefined;
    if (prior !== undefined) {
      if (prior.status === 'recovered-pending') {
        this.ledger.setProviderWaitStatus(prior.id, 'superseded', { why: 'renewed-quota' });
      }
      // (a claimed prior stays claimed — history; only the ladder moves)
      const count = route.falseRecoveryCount + 1;
      this.ledger.upsertProviderRoute({ ...route, falseRecoveryCount: count, updatedAt: nowIso });
      route = { ...route, falseRecoveryCount: count };
      if (count >= this.cfg.falseRecoveryEscalateAt) {
        this.escalateFalseRecovery(route, observation);
      }
    }
    const jobAtStop = observation.jobId !== null ? this.ledger.getJob(observation.jobId) : null;
    const wait = this.ledger.recordProviderWait({
      id: randomUUID(),
      routeKey,
      provider: evidence.provider,
      model: evidence.model,
      endpoint,
      credentialFingerprint: fingerprint,
      jobStatusAtEstablishment: jobAtStop?.status ?? null,
      lineageKey:
        observation.jobId !== null
          ? `job:${observation.jobId}`
          : observation.slotId !== null
            ? `slot:${observation.slotId}`
            : null,
      waiterKind: observation.role === 'silas' ? 'silas-slot' : 'job-minion',
      jobId: observation.jobId,
      agentId: observation.agentId,
      slotId: observation.slotId,
      sessionFile: observation.sessionFile,
      continuation: observation.continuation,
      incidentId: observation.incidentId ?? `provider-wall.${observation.agentId}`,
      incidentGeneration: generation,
      reasonClass: `temporary-recoverable:${evidence.status ?? evidence.bodyCode ?? 'limit'}`,
    });
    // Concise attention surface (fyi; routine polling never chimes). The
    // incident post is deduped 'active': one row per route until the
    // recovery resolves it, never one row per establishment event.
    this.notifications.postIncident({
      kind: `provider.waiting.${routeKey}`,
      routing: 'fyi',
      severity: 'info',
      title: `Provider wait: ${evidence.provider}/${evidence.model}`,
      detail: `Automatic recovery watching ${evidence.provider}/${evidence.model}; next check at most every ${Math.round(this.cfg.cadenceMinMs / 1000)}s. Recovery will resume approved work without an owner ACK.`,
      dedupe: 'active',
    });
    this.log('info', 'provider wait established', {
      route: routeKey,
      agent_id: observation.agentId,
      waiter: observation.role,
      incident_generation: generation,
    });
    return wait;
  }

  /** Bounded false-recovery escalation: Gru (machine attention), not an
   * endless probe/continue loop. */
  private escalateFalseRecovery(route: ProviderRouteRecord, observation: ProviderWallObservation): void {
    const until = new Date(this.now() + this.cfg.suspensionMs).toISOString();
    this.ledger.upsertProviderRoute(
      { ...route, suspendedUntil: until, falseRecoveryCount: 0, updatedAt: until },
      {
        kind: 'provider.false-recovery-escalated',
        payload: { route: route.routeKey, suspended_until: until, agent_id: observation.agentId },
      },
    );
    this.notifications.postIncident({
      kind: `provider.false-recovery.${route.routeKey}`,
      routing: 'action-required',
      severity: 'error',
      title: `Repeated false provider recoveries: ${route.provider}/${route.model}`,
      detail:
        `The route recovered ${this.cfg.falseRecoveryEscalateAt} times but its continuations re-hit the provider limit. ` +
        `Route probing is suspended until ${until}. Gru should assess whether the limit is truly temporary.`,
      dedupe: 'active',
    });
    this.log('warn', 'false-recovery ladder escalated — route suspended', {
      route: route.routeKey,
      suspended_until: until,
    });
  }

  /** The concise sensor view for job/attention surfaces. */
  waitingView(): readonly {
    route: string;
    provider: string;
    model: string;
    waiters: number;
    nextCheckAt: string;
    lastResult: string | null;
    lastAttemptAt: string | null;
  }[] {
    const routes = new Map(
      this.ledger.listProviderRoutes().map((route) => [route.routeKey, route]),
    );
    const counts = new Map<string, number>();
    for (const wait of this.ledger.listProviderWaits({ status: 'waiting' })) {
      counts.set(wait.routeKey, (counts.get(wait.routeKey) ?? 0) + 1);
    }
    return [...counts.entries()].map(([routeKey, waiters]) => {
      const route = routes.get(routeKey);
      return {
        route: routeKey,
        provider: route?.provider ?? routeKey.split('/')[0] ?? '',
        model: route?.model ?? '',
        waiters,
        nextCheckAt: route?.nextCheckAt ?? '',
        lastResult: route?.lastResult ?? null,
        lastAttemptAt: route?.lastAttemptAt ?? null,
      };
    });
  }
}

/** Count a pending recovery's still-open waiters (digest surface). */
export function pendingRecoveryRows(
  ledger: Pick<LedgerApi, 'listProviderWaits' | 'listPendingProviderRecoveries'>,
): readonly {
  waitId: string;
  jobId: string | null;
  slotId: string | null;
  route: string;
  recoveredAt: string;
}[] {
  const created = new Map(
    ledger.listPendingProviderRecoveries().map((pending: PendingProviderRecoveryRecord) => [
      `${pending.routeKey}#${pending.incidentGeneration}`,
      pending.createdAt,
    ]),
  );
  return ledger
    .listProviderWaits({ status: 'recovered-pending' })
    .map((wait) => ({
      waitId: wait.id,
      jobId: wait.jobId,
      slotId: wait.slotId,
      route: wait.routeKey,
      recoveredAt: created.get(`${wait.routeKey}#${wait.incidentGeneration}`) ?? wait.updatedAt,
    }));
}
