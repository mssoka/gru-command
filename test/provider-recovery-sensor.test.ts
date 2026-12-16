import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, type ProviderWaitRecord } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { projectMailbox } from '../src/gru-mailbox/projection.js';
import { DEFAULT_PROVIDER_RECOVERY_CONFIG, type ProviderRecoveryConfig } from '../src/config.js';
import {
  establishProviderWait,
  ProviderRecoverySensor,
  bootProviderRecovery,
  handBackThenStartSupervision,
  isClaudeNativeRouteKey,
  providerRouteKey,
  type MetadataReaderPort,
  type ProviderWallObservation,
  type RecoveryWakePort,
  type SlotReArmPort,
} from '../src/provider-recovery/sensor.js';
import { providerStopOverdue, PROVIDER_OVERDUE_MS } from '../src/dispatch/review-wait.js';
import { claudeSnapshot, composeMetadataReaders, type NativeCommandPort } from '../src/provider-recovery/composition.js';
import { CLAUDE_METADATA_ENDPOINT, type MetadataFetchPort } from '../src/provider-recovery/metadata.js';
import type { ProbeOutcome, ProviderProbePort, ProbeRoute } from '../src/provider-recovery/probe.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { directiveRetirementInputs } from './helpers/directive-native-fixture.js';

/**
 * The provider-recovery sensor contract (owner-approved 2026-09-28),
 * deterministic throughout: a fake clock drives the shared cadence, a
 * scriptable fake probe plays the provider, and the REAL ledger +
 * notification center persist every transition. No live provider calls,
 * no ambient credentials.
 */

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

class Harness {
  readonly ledger: LedgerApi;
  readonly bus = new EventBus();
  readonly notifications: NotificationCenter;
  private clockMs = Date.parse('2026-09-28T10:00:00Z');
  readonly probe: FakeProbe;
  readonly wakes: { kind: string; routeKey: string }[] = [];
  readonly reArms: { agentId: string; waitId: string; result: boolean }[] = [];
  private reArmDecision: (agentId: string) => boolean = () => true;
  silasEnabled = true;
  readonly worktrees = new InMemoryWorktreePort(mkdtempSync(join(tmpdir(), 'pr-sensor-wt-')));

  constructor(config: Partial<ProviderRecoveryConfig> = {}, metadataReaders?: Readonly<Record<string, MetadataReaderPort>>) {
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-pr-sensor-'));
    cleanupDirs.push(dir);
    const db = new LedgerDb(dir);
    this.ledger = new LedgerApi(db.handle, { bus: this.bus });
    this.notifications = new NotificationCenter({ ledger: this.ledger, bus: this.bus });
    this.probe = new FakeProbe();
    const full: ProviderRecoveryConfig = {
      ...DEFAULT_PROVIDER_RECOVERY_CONFIG,
      enabled: true,
      // The GLM generation fallback is an explicit ACTIVATION guard
      // (default OFF = zero generation, fail closed). Activated-path tests
      // opt in; the guard's default-off behavior has its own test.
      glmGenerationFallback: true,
      ...config,
    };
    this.sensor = new ProviderRecoverySensor({
      config: full,
      ledger: this.ledger,
      probe: this.probe,
      notifications: this.notifications,
      wake: this.wakePort(),
      slotReArm: this.reArmPort(),
      silasHosted: () => this.silasEnabled,
      now: () => this.clockMs,
      ...(metadataReaders !== undefined ? { metadataReaders } : {}),
    });
  }

  readonly sensor: ProviderRecoverySensor;

  wakePort(): RecoveryWakePort {
    return {
      trigger: async (input) => {
        this.wakes.push({ ...input });
      },
    };
  }

  reArmPort(): SlotReArmPort {
    return {
      ownedProviderReArm: (agentId, waitId) => {
        const result = this.reArmDecision(agentId);
        this.reArms.push({ agentId, waitId, result });
        return result;
      },
    };
  }

  setReArmDecision(decision: (agentId: string) => boolean): void {
    this.reArmDecision = decision;
  }

  get now(): number {
    return this.clockMs;
  }

  advance(ms: number): void {
    this.clockMs += ms;
  }

  /** A job lane the way the dispatch flow makes one. */
  makeJob(id: string, status = 'working'): void {
    this.ledger.addJob({ id, repo: 'https://github.com/example/repo', title: `job ${id}` });
    if (status !== 'dispatched') this.ledger.setJobStatus(id, status);
  }

  minionObservation(overrides: Partial<ProviderWallObservation> = {}): ProviderWallObservation {
    return {
      agentId: 'agent-minion-1',
      role: 'minion',
      slotId: null,
      jobId: 'job-1',
      sessionFile: '/tmp/minion-1.jsonl',
      failureClass: 'quota_wall',
      provider: 'zai-coding-cn',
      model: 'glm-5.3',
      typed: { origin: 'provider-message', status: 429, bodyCode: '1302' },
      errorMessage: '429: {"error":{"code":"1302","message":"usage window limit"}}',
      incidentId: 'supervision.provider-wall.agent-minion-1.quota_wall',
      continuation: { promptText: 'continue the work', promptOwner: 'minion-brief', hadOpenTurn: true },
      ...overrides,
    };
  }

  async establishMinionWait(overrides: Partial<ProviderWallObservation> = {}) {
    return await establishProviderWait(this.sensor, this.minionObservation(overrides));
  }
}

/** Deterministic fake provider: scripted outcomes + envelope recording. */
class FakeProbe implements ProviderProbePort {
  fingerprint = 'fp00000000000001';
  outcomes: ProbeOutcome[] = [];
  readonly calls: ProbeRoute[] = [];
  /** Test hook: observe when a check actually reaches the transport. */
  onProbeStart?: () => void;
  /** Test hook: override the live route resolution (rotation mid-check). */
  resolveRouteImpl?: (provider: string, model: string) => Promise<{ endpoint: string; credentialFingerprint: string } | null>;

  probe(route: ProbeRoute): Promise<ProbeOutcome> {
    this.calls.push(route);
    this.onProbeStart?.();
    const outcome = this.outcomes.shift();
    if (outcome === undefined) {
      return Promise.resolve({
        kind: 'still-limited',
        status: 429,
        retryAfterMs: null,
        detail: 'still limited',
      });
    }
    return Promise.resolve(outcome);
  }

  endpoint = 'https://open.bigmodel.cn/api/coding/paas/v4';

  resolveRoute(provider: string, model: string): Promise<{ endpoint: string; credentialFingerprint: string } | null> {
    if (this.resolveRouteImpl !== undefined) return this.resolveRouteImpl(provider, model);
    return Promise.resolve({ endpoint: this.endpoint, credentialFingerprint: this.fingerprint });
  }

  queueCompleted(): void {
    this.outcomes.push({
      kind: 'completed',
      evidence: {
        provider: 'zai-coding-cn',
        model: 'glm-5.3',
        stopReason: 'stop',
        outputTokens: 1,
        totalTokens: 4,
        responseId: 'resp-1',
        responseModel: 'glm-5.3',
        completedAt: '2026-09-28T10:05:00Z',
      },
    });
  }

  /** A check that never settles until RELEASED (crash simulation). */
  queueDeferred(): { resolve: (outcome: ProbeOutcome) => void } {
    let releaseFn!: (outcome: ProbeOutcome) => void;
    const promise = new Promise<ProbeOutcome>((resolve) => {
      releaseFn = resolve;
    });
    this.outcomes.push(promise as unknown as ProbeOutcome);
    return { resolve: (outcome) => releaseFn(outcome) };
  }
}

describe('wait establishment (acceptance 1) — explicit evidence only', () => {
  it('keeps held and superseded debt quiet without erasing its wait, then observes a genuinely new waiter', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    const begun = h.ledger.beginDirectiveIntent({ jobId: 'job-1', directive: 'old request', holder: 'silas-ops', requestId: 'sensor-retired' });
    h.ledger.retireInterruptedDirective({ requestId: begun.record.requestId, expectedJobId: 'job-1', expectedState: 'dispatching',
      expectedPayloadHash: begun.record.payloadHash, expectedHead: 'a'.repeat(40), ...directiveRetirementInputs(h.ledger, begun.record.requestId),
      lane: { id: 'sensor-fixture-lane', resolvedHead: 'a'.repeat(40) }, reason: 'fixture producer ceased', by: 'silas-ops' });
    const observation = h.minionObservation();
    const wait = h.sensor.recordWait(observation, { provider: 'zai-coding-cn', model: 'glm-5.3', errorMessage: observation.errorMessage,
      status: 429, bodyCode: '1302' }, h.probe.endpoint, h.probe.fingerprint);
    await h.sensor.tick();
    expect(h.probe.calls).toEqual([]);
    expect(h.ledger.getProviderWait(wait.id)).toEqual(wait);
    h.ledger.commitProviderRecoveryBatch({ id: 'sensor-late-batch', routeKey: wait.routeKey, incidentGenerations: [wait.incidentGeneration],
      evidence: { stopReason: 'stop' }, waiters: [{ id: wait.id, jobId: 'job-1' }] });
    const recovered = h.ledger.getProviderWait(wait.id);
    expect(await h.sensor.reconcileAtBoot()).toEqual({ rewoken: 0 });
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(1);
    h.ledger.beginDirectiveIntent({ jobId: 'job-1', directive: 'new authority', holder: 'silas-ops', requestId: 'sensor-fresh' });
    h.ledger.failDirective({ requestId: 'sensor-fresh', reason: 'fixture no-effect proof' });
    expect(await h.sensor.reconcileAtBoot()).toEqual({ rewoken: 0 });
    await h.sensor.tick();
    expect(h.ledger.listPendingProviderRecoveries()).toEqual([]);
    expect(h.ledger.getProviderWait(wait.id)).toEqual(recovered);
    expect(h.wakes).toEqual([]);
    expect(h.probe.calls).toEqual([]);
    const fresh = await h.establishMinionWait({ agentId: 'agent-fresh-waiter', sessionFile: '/tmp/fresh-waiter.jsonl',
      incidentId: 'supervision.provider-wall.agent-fresh-waiter.quota_wall' });
    expect(fresh).not.toBeNull();
    expect(fresh!.id).not.toBe(wait.id);
    expect(h.ledger.providerWaitRetirementIdentity(fresh!)).toBe('current');
    // Honor the saved idle cadence; a fresh waiter does not refund it.
    h.advance(Math.max(0, Date.parse(h.ledger.getProviderRoute(fresh!.routeKey)!.nextCheckAt) - h.now) + 1);
    h.probe.queueCompleted();
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(1);
    expect(h.ledger.getProviderWait(fresh!.id)?.status).toBe('recovered-pending');
    expect(await h.sensor.reconcileAtBoot()).toEqual({ rewoken: 1 });
    h.sensor.stop();
  });

  it('a structured 429/GLM-1302 rejection on a supported route establishes a durable wait', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    h.ledger.registerAgent({ id: 'agent-minion-1', role: 'minion', jobId: 'job-1' });
    const wait = await h.establishMinionWait();
    expect(wait).not.toBeNull();
    expect(wait?.routeKey).toBe(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(wait?.status).toBe('waiting');
    expect(wait?.continuation?.promptText).toBe('continue the work');
    expect(wait?.incidentGeneration).toBe(1);
    const waiting = h.ledger.listProviderWaits({ status: 'waiting' });
    expect(waiting).toHaveLength(1);
    // FYI attention row, never an owner chime.
    const notice = h.ledger.findNotificationByKind(
      `provider.waiting.zai-coding-cn/glm-5.3@${h.probe.fingerprint}`,
      'active',
    );
    expect(notice?.routing).toBe('fyi');
  });

  it('auth walls, billing walls, and ambiguous failures never become waits', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    expect(
      await h.establishMinionWait({
        failureClass: 'authentication_wall',
        errorMessage: '401: unauthorized',
        typed: { origin: 'provider-message', status: 401 },
      }),
    ).toBeNull();
    expect(
      await h.establishMinionWait({
        errorMessage: '402: {"error":{"code":"1113","message":"Insufficient Balance"}}',
        typed: { origin: 'provider-message', status: 402, bodyCode: '1113' },
      }),
    ).toBeNull();
    expect(
      await h.establishMinionWait({ errorMessage: 'something exploded', typed: { origin: 'provider-message' } }),
    ).toBeNull();
    expect(await h.establishMinionWait({ provider: null, model: null })).toBeNull();
    expect(h.ledger.listProviderWaits()).toHaveLength(0);
  });

  it('unsupported providers and non-quota classes stay owner-controlled', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    expect(await h.establishMinionWait({ provider: 'openai', model: 'gpt-x' })).toBeNull();
    expect(await h.establishMinionWait({ failureClass: 'unknown' })).toBeNull();
  });

  it('roles outside the waiter scope (gru chat, bob) never become waits', async () => {
    const h = new Harness();
    expect(await h.establishMinionWait({ role: 'gru', jobId: null })).toBeNull();
    expect(await h.establishMinionWait({ role: 'bob', jobId: null })).toBeNull();
  });

  it('a prose-only quota wall (no structured provider identity) never becomes a wait', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    expect(await h.establishMinionWait({ provider: null, model: 'glm-5.3', errorMessage: 'quota issues reported in text' })).toBeNull();
  });

  it('disabled config = fully inert recorder', async () => {
    // Both switches off (claude_native defaults ON since 2026-10-15).
    const h = new Harness({ enabled: false, claudeNative: false });
    expect(h.sensor.enabled).toBe(false);
    h.makeJob('job-1');
    expect(await h.establishMinionWait()).toBeNull();
    expect(h.ledger.listProviderWaits()).toHaveLength(0);
  });

  it('the GLM generation fallback is an activation guard: default OFF performs ZERO provider I/O', async () => {
    const h = new Harness({ glmGenerationFallback: false });
    h.makeJob('job-guard');
    // Establishment is independent of the readiness path — the wait is
    // durable and explicit either way...
    const wait = await h.establishMinionWait({ jobId: 'job-guard' });
    expect(wait).not.toBeNull();
    // ...but the check fails CLOSED without a readiness path: no probe I/O.
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(0);
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(route?.lastResult).toBe('probe-failed');
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
  });

  it('the silas logical slot can establish a wait (COO provider-stopped)', async () => {
    const h = new Harness();
    const wait = await establishProviderWait(h.sensor, {
      agentId: 'agent-silas',
      role: 'silas',
      slotId: 'silas-ops',
      jobId: null,
      sessionFile: '/tmp/silas.jsonl',
      failureClass: 'quota_wall',
      provider: 'zai-coding-cn',
      model: 'glm-5.3',
      typed: { origin: 'provider-message', status: 429, bodyCode: '1302' },
      errorMessage: '429: {"error":{"code":"1302"}}',
      incidentId: 'supervision.provider-wall.agent-silas.quota_wall',
      continuation: { promptText: 'run the sweep', promptOwner: 'silas-driver', hadOpenTurn: true },
    });
    expect(wait?.waiterKind).toBe('silas-slot');
    expect(wait?.slotId).toBe('silas-ops');
  });
});

describe('when the sensor last looked (#704)', () => {
  it('says it has not looked until its first pass since the start, then that pass\'s start, so a check due 31 minutes ago is overdue only once a pass has looked late and left it', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    expect(h.sensor.lastLookedAt).toBeNull();
    await h.establishMinionWait();
    // The pass starts now; its check takes a minute.
    const started = h.now;
    h.probe.onProbeStart = () => h.advance(60_000);
    await h.sensor.tick();
    expect(h.sensor.lastLookedAt).toBe(new Date(started).toISOString());
    const routeKey = `zai-coding-cn/glm-5.3@${h.probe.fingerprint}`;
    const due = h.ledger.getProviderRoute(routeKey)?.nextCheckAt ?? '';
    expect(providerStopOverdue(due, h.sensor.lastLookedAt)).toBe(false);
    // A sleep or a downtime: the next check is now 31 minutes past.
    h.advance(Date.parse(due) - h.now + PROVIDER_OVERDUE_MS + 60_000);
    // After a restart the sensor has not looked yet: not overdue.
    const restarted = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: true, glmGenerationFallback: true },
      ledger: h.ledger, probe: h.probe, notifications: h.notifications, wake: h.wakePort(), slotReArm: h.reArmPort(),
      silasHosted: () => true, now: () => h.now,
    });
    expect(restarted.lastLookedAt).toBeNull();
    expect(providerStopOverdue(due, restarted.lastLookedAt)).toBe(false);
    // One pass checks it and moves the next check on: still not overdue.
    const looked = h.now;
    await restarted.tick();
    expect(restarted.lastLookedAt).toBe(new Date(looked).toISOString());
    const next = h.ledger.getProviderRoute(routeKey)?.nextCheckAt ?? '';
    expect(Date.parse(next)).toBeGreaterThan(looked);
    expect(providerStopOverdue(next, restarted.lastLookedAt)).toBe(false);
    // Had the pass looked late and left the old time, it would be overdue.
    expect(providerStopOverdue(due, restarted.lastLookedAt)).toBe(true);
    expect(providerStopOverdue(due, new Date(Date.parse(due) + PROVIDER_OVERDUE_MS - 1).toISOString())).toBe(false);
    // A sensor switched off never looks.
    const off = new Harness({ enabled: false, claudeNative: false });
    await off.sensor.tick();
    expect(off.sensor.lastLookedAt).toBeNull();
  });
});

describe('shared cadence + budget (acceptance 3)', () => {
  it('multiple eligible waiters on one exact route share ONE check per cadence window', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    h.makeJob('job-2');
    h.ledger.registerAgent({ id: 'agent-minion-1', role: 'minion', jobId: 'job-1' });
    h.ledger.registerAgent({ id: 'agent-minion-2', role: 'minion', jobId: 'job-2' });
    await h.establishMinionWait();
    await h.establishMinionWait({
      agentId: 'agent-minion-2',
      jobId: 'job-2',
      sessionFile: '/tmp/minion-2.jsonl',
      incidentId: 'supervision.provider-wall.agent-minion-2.quota_wall',
    });
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(1);
    // Not due again inside the 300 s floor...
    h.advance(299_999);
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(1);
    // ...but exactly one more shared check after it.
    h.advance(1);
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(2);
  });

  it('the rolling budget caps attempts per hour/route (configurable cap, approval ceiling 12)', async () => {
    const h = new Harness({ maxAttemptsPerHour: 2 });
    h.makeJob('job-1');
    await h.establishMinionWait();
    // Budget 2: probes at t=300s and t=600s; t=900s and t=1200s are blocked.
    for (let i = 0; i < 4; i += 1) {
      h.advance(300_000);
      await h.sensor.tick();
    }
    expect(h.probe.calls).toHaveLength(2);
    const capped = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    // The next eligibility is the window rollover, not the cadence.
    expect(Date.parse(capped?.nextCheckAt ?? '')).toBe(Date.parse(capped?.windowStart ?? '') + 3_600_000);
    // A new hour window re-opens the budget.
    h.advance(3_600_000);
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(3);
  });

  it('a trustworthy Retry-After hint schedules within [cadence, cap]', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.probe.outcomes.push({ kind: 'still-limited', status: 429, retryAfterMs: 900_000, detail: 'retry later' });
    await h.sensor.tick();
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(Date.parse(route?.nextCheckAt ?? '')).toBe(h.now + 900_000);
    // Below the cadence floor it clamps UP; above the cap it clamps DOWN.
    h.probe.outcomes.push({ kind: 'still-limited', status: 429, retryAfterMs: 10_000, detail: 'soon' });
    h.advance(900_000);
    await h.sensor.tick();
    const clamped = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(Date.parse(clamped?.nextCheckAt ?? '')).toBe(h.now + 300_000);
    h.probe.outcomes.push({ kind: 'still-limited', status: 429, retryAfterMs: 86_400_000, detail: 'a day' });
    h.advance(300_000);
    await h.sensor.tick();
    const capped = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(Date.parse(capped?.nextCheckAt ?? '')).toBe(h.now + 3_600_000);
  });

  it('probe (transport) failures back off boundedly and never clear the wait', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.probe.outcomes.push({ kind: 'probe-failed', reason: 'fetch failed', retryAfterMs: null });
    await h.sensor.tick();
    const route1 = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(route1?.lastResult).toBe('probe-failed');
    // r1 #4: the 60 s base backoff is BELOW the 300 s approval floor — the
    // floor wins on every outcome class (no 60 s path).
    expect(Date.parse(route1?.nextCheckAt ?? '')).toBe(h.now + 300_000);
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
    // The base doubles per consecutive failure (60 → 120 → 240 → 480 s):
    // still floored at 300 s until it passes the floor.
    let lastDelay = 300_000;
    for (const expected of [300_000, 300_000, 480_000]) {
      h.advance(lastDelay);
      h.probe.outcomes.push({ kind: 'probe-failed', reason: 'timeout', retryAfterMs: null });
      await h.sensor.tick();
      const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
      expect(Date.parse(route?.nextCheckAt ?? '')).toBe(h.now + expected);
      lastDelay = expected;
    }
  });

  it('credential rotation during a probe supersedes the waits (route change)', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.probe.outcomes.push({ kind: 'probe-failed', reason: 'credential rotated since the wait was established', retryAfterMs: null });
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(0);
    expect(h.ledger.listProviderWaits({ status: 'superseded' })).toHaveLength(1);
  });

  it('zero eligible waiters stop polling (demand-gated)', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(1);
    // The job completes (done): no eligible waiters remain, no more probes.
    h.ledger.setJobStatus('job-1', 'done');
    h.advance(300_000);
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(1);
    h.advance(300_000);
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(1);
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(route?.lastResult).toBe('idle');
  });
});

describe('eligibility invalidation (acceptance 2)', () => {
  it('parked (owner hold) cancels; a provider-settled BLOCKED job stays eligible through the churn', async () => {
    for (const status of ['parked', 'blocked'] as const) {
      const h = new Harness();
      h.makeJob('job-1');
      await h.establishMinionWait();
      h.ledger.setJobStatus('job-1', status);
      await h.sensor.tick();
      if (status === 'parked') {
        expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(1);
        expect(h.probe.calls).toHaveLength(0);
      } else {
        // r1 #1: a dispatch-settled BLOCKED job after a provider stop is
        // expected interrupted-turn churn — still checked, never cancelled.
        expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(0);
        expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
        expect(h.probe.calls).toHaveLength(1);
      }
    }
  });

  it('cancellation/merging (terminal job states) retire the wait', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.ledger.setJobStatus('job-1', 'done');
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(1);

    // A binned (discarded) lane retires its wait too — no resurrection.
    const discarded = new Harness();
    discarded.makeJob('job-bin');
    await discarded.establishMinionWait({ jobId: 'job-bin' });
    discarded.ledger.setJobStatus('job-bin', 'binned');
    await discarded.sensor.tick();
    expect(discarded.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(1);
  });

  it('an already-live replacement minion supersedes the wait', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    h.ledger.registerAgent({ id: 'agent-minion-1', role: 'minion', jobId: 'job-1' });
    await h.establishMinionWait();
    // A NEWER minion agent for the same lane appears after the wait.
    h.ledger.registerAgent({ id: 'agent-minion-new', role: 'minion', jobId: 'job-1' });
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'superseded' })).toHaveLength(1);
    expect(h.probe.calls).toHaveLength(0);
  });

  it('a newer REVIEW-ONLY session never supersedes the implementer\'s wait (2026-10-05 review)', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    h.ledger.registerAgent({ id: 'agent-minion-1', role: 'minion', jobId: 'job-1' });
    await h.establishMinionWait();
    // Newer review-only rows for the same job — round-bound, perkins-role
    // and lens-bound — plus a tracked child: none of them is the lane's
    // writer, so the interrupted implementer keeps its recovery.
    const round = h.ledger.addRound({ jobId: 'job-1', lenses: ['blind'] });
    h.ledger.registerAgent({ id: 'agent-review-lead', role: 'perkins', jobId: 'job-1', roundId: round.id });
    h.ledger.registerAgent({ id: 'agent-review-round', role: 'minion', jobId: 'job-1', roundId: round.id });
    h.ledger.registerAgent({ id: 'agent-review-lens', role: 'minion', jobId: 'job-1' });
    h.ledger.bindLens(round.id, 'blind', 'agent-review-lens');
    h.ledger.registerAgent({ id: 'agent-child', role: 'minion', jobId: 'job-1', parentage: 'child', parentAgentId: 'agent-minion-1' });
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'superseded' })).toHaveLength(0);
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
  });

  it('a silas-slot wait retires when silas is no longer hosted', async () => {
    const h = new Harness();
    await establishProviderWait(h.sensor, {
      agentId: 'agent-silas',
      role: 'silas',
      slotId: 'silas-ops',
      jobId: null,
      sessionFile: '/tmp/silas.jsonl',
      failureClass: 'quota_wall',
      provider: 'zai-coding-cn',
      model: 'glm-5.3',
      errorMessage: '429: {"error":{"code":"1302"}}',
      typed: { origin: 'provider-message', status: 429, bodyCode: '1302' },
      incidentId: 'i-silas',
      continuation: null,
    });
    h.silasEnabled = false;
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(1);
  });

  it('waits survive a service restart without re-baselining (durable cadence)', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    await h.sensor.tick(); // one attempt spent
    // Simulate the restart: a FRESH sensor instance over the SAME durable
    // ledger (the timer state, wait rows, and budget all reload from it).
    const restartedClock = { ms: h.now + 60_000 };
    const sensor2 = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: true, glmGenerationFallback: true },
      ledger: h.ledger,
      probe: h.probe,
      notifications: h.notifications,
      wake: h.wakePort(),
      slotReArm: h.reArmPort(),
      silasHosted: () => true,
      now: () => restartedClock.ms,
    });
    // Immediately after the restart the durable cadence is still respected.
    await sensor2.tick();
    expect(h.probe.calls).toHaveLength(1);
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(route?.attemptsInWindow).toBe(1);
    restartedClock.ms += 240_001;
    await sensor2.tick();
    expect(h.probe.calls).toHaveLength(2);
  });
});

describe('disposed waiter retirement (waiter-gone)', () => {
  /** The recorded `provider.wait-status` rows for one wait (oldest last). */
  const statusEvents = (h: Harness, waitId: string): { from: string; to: string; why: string }[] =>
    h.ledger
      .listEvents({ limit: 1000 })
      .filter((event) => event.kind === 'provider.wait-status')
      .map((event) => event.payload as Record<string, unknown>)
      .filter((payload) => payload['id'] === waitId)
      .map((payload) => ({
        from: String(payload['from']),
        to: String(payload['to']),
        why: String(payload['why'] ?? ''),
      }));

  it('keeps probing a normal wall stop whose minion was disposed after establishment', async () => {
    const h = new Harness();
    h.makeJob('job-normal-wall');
    const wait = await h.establishMinionWait({
      jobId: 'job-normal-wall',
      agentId: 'agent-normal-wall',
      sessionFile: '/tmp/agent-normal-wall.jsonl',
    });
    if (wait === null) throw new Error('fixture: no wait established');
    // The supervisor establishes the wait during the wall stop, then disposes
    // its own minion; the saved continuation still belongs to the lane and
    // must be probed, not retired by the elapsed disposal.
    h.ledger.registerAgent({ id: 'agent-normal-wall', role: 'minion', jobId: 'job-normal-wall' });
    h.ledger.setAgentState('agent-normal-wall', 'disposed');
    h.ledger.setJobStatus('job-normal-wall', 'blocked');

    await h.sensor.tick();

    expect(wait.jobStatusAtEstablishment).toBe('working');
    expect(h.ledger.getProviderWait(wait.id)?.status).toBe('waiting');
    expect(statusEvents(h, wait.id)).toEqual([]);
    expect(h.probe.calls).toHaveLength(1);
    h.sensor.stop();
  });

  it('retires a blocked-at-establishment wait whose agent is disposed on the tick', async () => {
    const h = new Harness();
    h.makeJob('job-blocked-at-est');
    h.ledger.setJobStatus('job-blocked-at-est', 'blocked');
    h.ledger.registerAgent({ id: 'agent-blocked-at-est', role: 'minion', jobId: 'job-blocked-at-est' });
    const wait = await h.establishMinionWait({
      jobId: 'job-blocked-at-est',
      agentId: 'agent-blocked-at-est',
      sessionFile: '/tmp/agent-blocked-at-est.jsonl',
    });
    if (wait === null) throw new Error('fixture: no wait established');
    // The establishment-status hold used to keep this wait before the
    // 2026-10-31 re-brief; the disposed agent must now win over it.
    expect(wait.jobStatusAtEstablishment).toBe('blocked');
    h.ledger.setAgentState('agent-blocked-at-est', 'disposed');

    await h.sensor.tick();

    expect(h.ledger.getProviderWait(wait.id)?.status).toBe('cancelled');
    expect(statusEvents(h, wait.id).map((event) => event.why)).toEqual(['waiter-gone']);
    expect(h.ledger.listOpenProviderWaitsForJob('job-blocked-at-est')).toEqual([]);
    expect(h.probe.calls).toEqual([]);
    expect(h.reArms).toEqual([]);
    h.sensor.stop();
  });

  it('retires a blocked-at-establishment wait whose agent is disposed during the probe re-validation', async () => {
    const h = new Harness();
    h.makeJob('job-blocked-recheck');
    h.ledger.registerAgent({ id: 'agent-blocked-recheck', role: 'minion', jobId: 'job-blocked-recheck' });
    h.ledger.setAgentState('agent-blocked-recheck', 'idle');
    // The block is this wait's own wall settle, so the establishment hold is
    // bypassed and the tick admits the wait; the probe then runs.
    h.ledger.appendCustomEvent({
      kind: 'job.minion-error',
      jobId: 'job-blocked-recheck',
      payload: { agentId: 'agent-blocked-recheck', error: 'runtime error: 429: ...' },
    });
    h.ledger.setJobStatus('job-blocked-recheck', 'blocked');
    const wait = await h.establishMinionWait({
      jobId: 'job-blocked-recheck',
      agentId: 'agent-blocked-recheck',
      sessionFile: '/tmp/agent-blocked-recheck.jsonl',
    });
    if (wait === null) throw new Error('fixture: no wait established');
    expect(wait.jobStatusAtEstablishment).toBe('blocked');
    h.probe.onProbeStart = () => {
      // Mid-check: the minion is disposed and an owner re-open/re-block
      // lands, so the block no longer attributes to this wait's own turn.
      h.ledger.setAgentState('agent-blocked-recheck', 'disposed');
      h.ledger.setJobStatus('job-blocked-recheck', 'working');
      h.ledger.setJobStatus('job-blocked-recheck', 'blocked');
    };
    h.probe.queueCompleted();

    await h.sensor.tick();

    expect(h.probe.calls).toHaveLength(1);
    expect(h.ledger.getProviderWait(wait.id)?.status).toBe('cancelled');
    expect(statusEvents(h, wait.id).map((event) => event.why)).toEqual(['waiter-gone-during-check']);
    expect(h.ledger.listOpenProviderWaitsForJob('job-blocked-recheck')).toEqual([]);
    // The completed probe never delivered a recovery for a lane nobody owns.
    expect(h.ledger.listPendingProviderRecoveries()).toEqual([]);
    expect(h.reArms).toEqual([]);
    h.sensor.stop();
  });

  it('retires delivered-at-establishment and in-review-at-establishment waits whose agent is disposed and no round is live', async () => {
    for (const status of ['delivered', 'in-review'] as const) {
      const h = new Harness();
      const jobId = `job-at-est-${status}`;
      const agentId = `agent-at-est-${status}`;
      h.makeJob(jobId);
      h.ledger.setJobStatus(jobId, status);
      h.ledger.registerAgent({ id: agentId, role: 'minion', jobId });
      const wait = await h.establishMinionWait({ jobId, agentId, sessionFile: `/tmp/${agentId}.jsonl` });
      if (wait === null) throw new Error(`fixture: no wait established for ${status}`);
      expect(wait.jobStatusAtEstablishment, status).toBe(status);
      h.ledger.setAgentState(agentId, 'disposed');

      await h.sensor.tick();

      expect(h.ledger.getProviderWait(wait.id)?.status, status).toBe('cancelled');
      expect(statusEvents(h, wait.id).map((event) => event.why), status).toEqual(['waiter-gone']);
      expect(h.ledger.listOpenProviderWaitsForJob(jobId), status).toEqual([]);
      expect(h.reArms, status).toEqual([]);
      h.sensor.stop();
    }
  });

  it('holds a delivered-at-establishment disposed waiter while an active review round owns the lane', async () => {
    const h = new Harness();
    h.makeJob('job-delivered-round');
    h.ledger.setJobStatus('job-delivered-round', 'delivered');
    h.ledger.registerAgent({ id: 'agent-delivered-round', role: 'minion', jobId: 'job-delivered-round' });
    const wait = await h.establishMinionWait({
      jobId: 'job-delivered-round',
      agentId: 'agent-delivered-round',
      sessionFile: '/tmp/agent-delivered-round.jsonl',
    });
    if (wait === null) throw new Error('fixture: no wait established');
    expect(wait.jobStatusAtEstablishment).toBe('delivered');
    h.ledger.setAgentState('agent-delivered-round', 'disposed');
    h.ledger.addRound({ jobId: 'job-delivered-round', lenses: ['blind'] });

    await h.sensor.tick();

    expect(h.ledger.getProviderWait(wait.id)?.status).toBe('waiting');
    expect(statusEvents(h, wait.id)).toEqual([]);
    expect(h.probe.calls).toEqual([]);
    expect(h.reArms).toEqual([]);
    h.sensor.stop();
  });

  it('keeps probing a blocked-at-establishment wait whose own wall settle explains the block', async () => {
    const h = new Harness();
    h.makeJob('job-own-settle');
    h.ledger.registerAgent({ id: 'agent-own-settle', role: 'minion', jobId: 'job-own-settle' });
    // The documented dispatch order: the failing turn's minion error lands,
    // then the job flips blocked. That block is this wait's own settlement.
    h.ledger.appendCustomEvent({
      kind: 'job.minion-error',
      jobId: 'job-own-settle',
      payload: { agentId: 'agent-own-settle', error: 'runtime error: 429: ...' },
    });
    h.ledger.setJobStatus('job-own-settle', 'blocked');
    const wait = await h.establishMinionWait({
      jobId: 'job-own-settle',
      agentId: 'agent-own-settle',
      sessionFile: '/tmp/agent-own-settle.jsonl',
    });
    if (wait === null) throw new Error('fixture: no wait established');
    expect(wait.jobStatusAtEstablishment).toBe('blocked');
    h.ledger.setAgentState('agent-own-settle', 'disposed');

    await h.sensor.tick();

    expect(h.ledger.getProviderWait(wait.id)?.status).toBe('waiting');
    expect(statusEvents(h, wait.id)).toEqual([]);
    expect(h.probe.calls).toHaveLength(1);
    h.sensor.stop();
  });

  it('retires a blocked-at-establishment disposed waiter while idle or errored siblings own no live work', async () => {
    for (const siblingState of ['idle', 'error'] as const) {
      const h = new Harness();
      const jobId = `job-sibling-${siblingState}`;
      const agentId = `agent-sibling-${siblingState}`;
      h.makeJob(jobId);
      h.ledger.setJobStatus(jobId, 'blocked');
      // A present but non-live sibling: an idle/errored review worker on the
      // same job. It owns no work and must not veto the disposed waiter.
      h.ledger.registerAgent({ id: `agent-old-${siblingState}`, role: 'perkins', jobId });
      h.ledger.setAgentState(`agent-old-${siblingState}`, siblingState);
      const wait = await h.establishMinionWait({ jobId, agentId, sessionFile: `/tmp/${agentId}.jsonl` });
      if (wait === null) throw new Error(`fixture: no wait established for ${siblingState}`);
      h.ledger.registerAgent({ id: agentId, role: 'minion', jobId });
      h.ledger.setAgentState(agentId, 'disposed');

      await h.sensor.tick();

      expect(h.ledger.getProviderWait(wait.id)?.status, siblingState).toBe('cancelled');
      expect(statusEvents(h, wait.id).map((event) => event.why), siblingState).toEqual(['waiter-gone']);
      expect(h.ledger.listOpenProviderWaitsForJob(jobId), siblingState).toEqual([]);
      expect(h.reArms, siblingState).toEqual([]);
      h.sensor.stop();
    }
  });

  it('keeps the terminal cancel reason instead of retiring a disposed waiter', async () => {
    const h = new Harness();
    h.makeJob('job-terminal');
    const wait = await h.establishMinionWait({
      jobId: 'job-terminal',
      agentId: 'agent-terminal',
      sessionFile: '/tmp/agent-terminal.jsonl',
    });
    if (wait === null) throw new Error('fixture: no wait established');
    h.ledger.registerAgent({ id: 'agent-terminal', role: 'minion', jobId: 'job-terminal' });
    h.ledger.setAgentState('agent-terminal', 'disposed');
    h.ledger.setJobStatus('job-terminal', 'done');

    await h.sensor.tick();

    expect(h.ledger.getProviderWait(wait.id)?.status).toBe('cancelled');
    expect(statusEvents(h, wait.id).map((event) => event.why)).toEqual(['waiter-invalid']);
    expect(h.probe.calls).toEqual([]);
    h.sensor.stop();
  });

  it('holds a disposed waiter whose retirement identity is no longer current', async () => {
    const h = new Harness();
    h.makeJob('job-identity-hold');
    const begun = h.ledger.beginDirectiveIntent({
      jobId: 'job-identity-hold',
      directive: 'old request',
      holder: 'silas-ops',
      requestId: 'sensor-waiter-gone-hold',
    });
    h.ledger.retireInterruptedDirective({
      requestId: begun.record.requestId,
      expectedJobId: 'job-identity-hold',
      expectedState: 'dispatching',
      expectedPayloadHash: begun.record.payloadHash,
      expectedHead: 'a'.repeat(40),
      ...directiveRetirementInputs(h.ledger, begun.record.requestId),
      lane: { id: 'waiter-gone-lane', resolvedHead: 'a'.repeat(40) },
      reason: 'fixture producer ceased',
      by: 'silas-ops',
    });
    const observation = h.minionObservation({
      jobId: 'job-identity-hold',
      agentId: 'agent-identity-hold',
      sessionFile: '/tmp/agent-identity-hold.jsonl',
      incidentId: 'supervision.provider-wall.agent-identity-hold.quota_wall',
    });
    // Establishment itself refuses an open recovery hold; record the wait
    // directly to prove the validator preserves retired debt.
    const wait = h.sensor.recordWait(
      observation,
      { provider: 'zai-coding-cn', model: 'glm-5.3', errorMessage: observation.errorMessage, status: 429, bodyCode: '1302' },
      h.probe.endpoint,
      h.probe.fingerprint,
    );
    h.ledger.registerAgent({ id: 'agent-identity-hold', role: 'minion', jobId: 'job-identity-hold' });
    h.ledger.setAgentState('agent-identity-hold', 'disposed');
    expect(h.ledger.providerWaitRetirementIdentity(wait)).not.toBe('current');

    await h.sensor.tick();

    expect(h.ledger.getProviderWait(wait.id)?.status).toBe('waiting');
    expect(statusEvents(h, wait.id)).toEqual([]);
    expect(h.probe.calls).toEqual([]);
    h.sensor.stop();
  });

  it('never retires an errored agent — it may still be resumed', async () => {
    const h = new Harness();
    h.makeJob('job-errored');
    const wait = await h.establishMinionWait({
      jobId: 'job-errored',
      agentId: 'agent-errored',
      sessionFile: '/tmp/agent-errored.jsonl',
    });
    if (wait === null) throw new Error('fixture: no wait established');
    h.ledger.registerAgent({ id: 'agent-errored', role: 'minion', jobId: 'job-errored' });
    h.ledger.setAgentState('agent-errored', 'error');
    h.ledger.setJobStatus('job-errored', 'blocked');

    await h.sensor.tick();

    expect(h.ledger.getProviderWait(wait.id)?.status).toBe('waiting');
    expect(statusEvents(h, wait.id)).toEqual([]);
    expect(h.probe.calls).toHaveLength(1);
    h.sensor.stop();
  });

  it('keeps and probes a wait whose agent is spawning, streaming or idle', async () => {
    for (const state of ['spawning', 'streaming', 'idle'] as const) {
      const h = new Harness();
      const jobId = `job-live-${state}`;
      const agentId = `agent-live-${state}`;
      h.makeJob(jobId);
      const wait = await h.establishMinionWait({
        jobId,
        agentId,
        sessionFile: `/tmp/${agentId}.jsonl`,
      });
      if (wait === null) throw new Error(`fixture: no wait established for ${state}`);
      h.ledger.registerAgent({ id: agentId, role: 'minion', jobId });
      h.ledger.setAgentState(agentId, state);

      await h.sensor.tick();

      expect(h.ledger.getProviderWait(wait.id)?.status, state).toBe('waiting');
      expect(statusEvents(h, wait.id), state).toEqual([]);
      expect(h.probe.calls, state).toHaveLength(1);
      h.sensor.stop();
    }
  });

  it('never retires a disposed waiter while any agent for the job is spawning or streaming', async () => {
    for (const shape of ['review-only', 'tracked-child'] as const) {
      const h = new Harness();
      const jobId = `job-live-${shape}`;
      h.makeJob(jobId);
      // Block at establishment so the disposed rule is actually evaluated;
      // the live sibling must still veto it.
      h.ledger.setJobStatus(jobId, 'blocked');
      const wait = await h.establishMinionWait({
        jobId,
        agentId: 'agent-writer',
        sessionFile: '/tmp/agent-writer.jsonl',
      });
      if (wait === null) throw new Error(`fixture: no wait established for ${shape}`);
      h.ledger.registerAgent({ id: 'agent-writer', role: 'minion', jobId });
      h.ledger.setAgentState('agent-writer', 'disposed');
      if (shape === 'review-only') {
        // A review worker is excluded from listImplementerMinions by role;
        // no round is needed here, so this exercises the live-agent veto
        // rather than the separate active-round gate.
        h.ledger.registerAgent({ id: 'agent-review', role: 'perkins', jobId });
      } else {
        h.ledger.registerAgent({
          id: 'agent-child',
          role: 'minion',
          jobId,
          parentage: 'child',
          parentAgentId: 'agent-writer',
        });
        h.ledger.setAgentState('agent-child', 'streaming');
      }

      await h.sensor.tick();

      // A live non-implementer owner (review worker or tracked child) is
      // still work in the lane: the disposed writer's wait stays held and
      // is not probed.
      expect(h.ledger.getProviderWait(wait.id)?.status, shape).toBe('waiting');
      expect(statusEvents(h, wait.id), shape).toEqual([]);
      expect(h.probe.calls, shape).toEqual([]);
      h.sensor.stop();
    }
  });

  it('keeps a parked lane cancel reason exactly as today through both callers', async () => {
    // The tick path: parked before admission -> waiter-invalid.
    const tick = new Harness();
    tick.makeJob('job-parked');
    const tickWait = await tick.establishMinionWait({
      jobId: 'job-parked',
      agentId: 'agent-parked',
      sessionFile: '/tmp/agent-parked.jsonl',
    });
    if (tickWait === null) throw new Error('fixture: no wait established');
    tick.ledger.registerAgent({ id: 'agent-parked', role: 'minion', jobId: 'job-parked' });
    tick.ledger.setAgentState('agent-parked', 'disposed');
    tick.ledger.setJobStatus('job-parked', 'parked');
    await tick.sensor.tick();
    expect(tick.ledger.getProviderWait(tickWait.id)?.status).toBe('cancelled');
    expect(statusEvents(tick, tickWait.id).map((event) => event.why)).toEqual(['waiter-invalid']);
    expect(tick.probe.calls).toEqual([]);
    tick.sensor.stop();

    // The probe re-validation path: parked mid-check -> the during-check reason.
    const recheck = new Harness();
    recheck.makeJob('job-parked-late');
    const recheckWait = await recheck.establishMinionWait({
      jobId: 'job-parked-late',
      agentId: 'agent-parked-late',
      sessionFile: '/tmp/agent-parked-late.jsonl',
    });
    if (recheckWait === null) throw new Error('fixture: no wait established');
    recheck.ledger.registerAgent({ id: 'agent-parked-late', role: 'minion', jobId: 'job-parked-late' });
    recheck.probe.onProbeStart = () => {
      // The parked branch must still win even when the agent is disposed
      // mid-check: an explicit manual hold is never turned into retirement.
      recheck.ledger.setAgentState('agent-parked-late', 'disposed');
      recheck.ledger.setJobStatus('job-parked-late', 'parked');
    };
    recheck.probe.queueCompleted();
    await recheck.sensor.tick();
    expect(recheck.ledger.getProviderWait(recheckWait.id)?.status).toBe('cancelled');
    expect(statusEvents(recheck, recheckWait.id).map((event) => event.why)).toEqual([
      'waiter-invalid-during-check',
    ]);
    recheck.sensor.stop();
  });

  it('one tick retires only the disposed waiter — every existing supersede and hold keeps its status and reason', async () => {
    const h = new Harness();
    const waits = new Map<string, ProviderWaitRecord>();

    const seedRow = async (jobId: string, agentId: string, model: string): Promise<ProviderWaitRecord> => {
      h.makeJob(jobId);
      const wait = await h.establishMinionWait({
        jobId,
        agentId,
        model,
        sessionFile: `/tmp/${agentId}.jsonl`,
        incidentId: `supervision.provider-wall.${agentId}.quota_wall`,
      });
      if (wait === null) throw new Error(`fixture: ${jobId} established no wait`);
      h.ledger.registerAgent({ id: agentId, role: 'minion', jobId });
      return wait;
    };

    // A1: disposed agent, blocked AT establishment, nothing live.
    h.makeJob('job-m-gone');
    h.ledger.setJobStatus('job-m-gone', 'blocked');
    const goneAtEstablishment = await h.establishMinionWait({
      jobId: 'job-m-gone',
      agentId: 'agent-m-gone',
      model: 'glm-m-gone',
      sessionFile: '/tmp/agent-m-gone.jsonl',
      incidentId: 'supervision.provider-wall.agent-m-gone.quota_wall',
    });
    if (goneAtEstablishment === null) throw new Error('fixture: gone lane established no wait');
    waits.set('gone', goneAtEstablishment);
    h.ledger.registerAgent({ id: 'agent-m-gone', role: 'minion', jobId: 'job-m-gone' });
    h.ledger.setAgentState('agent-m-gone', 'disposed');
    // A1b: an errored agent may still be resumed.
    waits.set('errored', await seedRow('job-m-errored', 'agent-m-errored', 'glm-m-errored'));
    h.ledger.setAgentState('agent-m-errored', 'error');
    h.ledger.setJobStatus('job-m-errored', 'blocked');
    // A2: an idle agent is not gone.
    waits.set('idle', await seedRow('job-m-idle', 'agent-m-idle', 'glm-m-idle'));
    h.ledger.setAgentState('agent-m-idle', 'idle');
    // A3: a tracked child still streams — the lane has a live owner.
    waits.set('child', await seedRow('job-m-child', 'agent-m-child', 'glm-m-child'));
    h.ledger.setAgentState('agent-m-child', 'disposed');
    h.ledger.registerAgent({
      id: 'agent-m-child-worker',
      role: 'minion',
      jobId: 'job-m-child',
      parentage: 'child',
      parentAgentId: 'agent-m-child',
    });
    h.ledger.setAgentState('agent-m-child-worker', 'streaming');
    // Existing check 1: a live replacement implementer supersedes (the
    // disposed waiter would otherwise be retired by the rule below).
    waits.set('newer', await seedRow('job-m-newer', 'agent-m-newer', 'glm-m-newer'));
    h.ledger.setAgentState('agent-m-newer', 'disposed');
    h.ledger.registerAgent({ id: 'agent-m-newer-2', role: 'minion', jobId: 'job-m-newer' });
    h.ledger.setAgentState('agent-m-newer-2', 'streaming');
    // Existing check 2: a rotated route binding holds.
    waits.set('rotated', await seedRow('job-m-rotated', 'agent-m-rotated', 'glm-m-rotated'));
    h.ledger.setAgentState('agent-m-rotated', 'disposed');
    const rotatedRoute = h.ledger.getProviderRoute(waits.get('rotated')!.routeKey);
    if (rotatedRoute === null) throw new Error('fixture: rotated route missing');
    h.ledger.upsertProviderRoute({
      ...rotatedRoute,
      endpoint: 'https://rotated.invalid/api',
      updatedAt: new Date().toISOString(),
    });
    // Existing check 3: a suspended route holds.
    waits.set('suspended', await seedRow('job-m-suspended', 'agent-m-suspended', 'glm-m-suspended'));
    h.ledger.setAgentState('agent-m-suspended', 'disposed');
    const suspendedRoute = h.ledger.getProviderRoute(waits.get('suspended')!.routeKey);
    if (suspendedRoute === null) throw new Error('fixture: suspended route missing');
    h.ledger.upsertProviderRoute({
      ...suspendedRoute,
      suspendedUntil: new Date(h.now + 60_000).toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // Existing check 4: an active review round holds.
    waits.set('round', await seedRow('job-m-round', 'agent-m-round', 'glm-m-round'));
    h.ledger.setAgentState('agent-m-round', 'disposed');
    h.ledger.addRound({ jobId: 'job-m-round', lenses: ['blind'] });
    h.ledger.setJobStatus('job-m-round', 'in-review');
    // Existing check 5: a job blocked AT establishment still holds when the
    // waiter agent is not gone (an errored agent may still be resumed).
    h.makeJob('job-m-blocked');
    h.ledger.setJobStatus('job-m-blocked', 'blocked');
    const blockedAtEstablishment = await h.establishMinionWait({
      jobId: 'job-m-blocked',
      agentId: 'agent-m-blocked',
      model: 'glm-m-blocked',
      sessionFile: '/tmp/agent-m-blocked.jsonl',
      incidentId: 'supervision.provider-wall.agent-m-blocked.quota_wall',
    });
    if (blockedAtEstablishment === null) throw new Error('fixture: blocked lane established no wait');
    waits.set('blocked', blockedAtEstablishment);
    h.ledger.registerAgent({ id: 'agent-m-blocked', role: 'minion', jobId: 'job-m-blocked' });
    h.ledger.setAgentState('agent-m-blocked', 'error');
    // Existing check 5, delivered variant: a non-disposed waiter still holds.
    h.makeJob('job-m-delivered');
    h.ledger.setJobStatus('job-m-delivered', 'delivered');
    const deliveredAtEstablishment = await h.establishMinionWait({
      jobId: 'job-m-delivered',
      agentId: 'agent-m-delivered',
      model: 'glm-m-delivered',
      sessionFile: '/tmp/agent-m-delivered.jsonl',
      incidentId: 'supervision.provider-wall.agent-m-delivered.quota_wall',
    });
    if (deliveredAtEstablishment === null) throw new Error('fixture: delivered lane established no wait');
    waits.set('delivered', deliveredAtEstablishment);
    h.ledger.registerAgent({ id: 'agent-m-delivered', role: 'minion', jobId: 'job-m-delivered' });
    h.ledger.setAgentState('agent-m-delivered', 'error');
    // Existing check 5, in-review variant with no live round: still holds.
    h.makeJob('job-m-in-review');
    h.ledger.setJobStatus('job-m-in-review', 'in-review');
    const inReviewAtEstablishment = await h.establishMinionWait({
      jobId: 'job-m-in-review',
      agentId: 'agent-m-in-review',
      model: 'glm-m-in-review',
      sessionFile: '/tmp/agent-m-in-review.jsonl',
      incidentId: 'supervision.provider-wall.agent-m-in-review.quota_wall',
    });
    if (inReviewAtEstablishment === null) throw new Error('fixture: in-review lane established no wait');
    waits.set('inReview', inReviewAtEstablishment);
    h.ledger.registerAgent({ id: 'agent-m-in-review', role: 'minion', jobId: 'job-m-in-review' });
    h.ledger.setAgentState('agent-m-in-review', 'error');

    await h.sensor.tick();

    // The one row this rule changes.
    expect(h.ledger.getProviderWait(waits.get('gone')!.id)?.status).toBe('cancelled');
    expect(statusEvents(h, waits.get('gone')!.id).map((event) => event.why)).toEqual(['waiter-gone']);
    expect(h.ledger.listOpenProviderWaitsForJob('job-m-gone')).toEqual([]);
    // The existing supersede row changes too, separately and with its reason.
    expect(h.ledger.getProviderWait(waits.get('newer')!.id)?.status).toBe('superseded');
    expect(statusEvents(h, waits.get('newer')!.id).map((event) => event.why)).toEqual(['replaced']);
    // Every other row keeps waiting and records no status change at all.
    for (const key of ['errored', 'idle', 'child', 'rotated', 'suspended', 'round', 'blocked', 'delivered', 'inReview'] as const) {
      const wait = waits.get(key)!;
      expect(h.ledger.getProviderWait(wait.id)?.status, key).toBe('waiting');
      expect(statusEvents(h, wait.id), key).toEqual([]);
    }
    // Only the three eligible rows were probed.
    expect(h.probe.calls.map((call) => call.model).sort()).toEqual(['glm-m-child', 'glm-m-errored', 'glm-m-idle']);
    h.sensor.stop();
  });
});

describe('recovery + delivery (acceptance 5/6)', () => {
  it('completed producer evidence recovers the route once: event, marker, wake, waiter flip', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.probe.queueCompleted();
    await h.sensor.tick();
    const waits = h.ledger.listProviderWaits({ status: 'recovered-pending' });
    expect(waits).toHaveLength(1);
    const restored = h.ledger.listEvents({ limit: 10 }).filter((e) => e.kind === 'provider.restored');
    expect(restored).toHaveLength(1);
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(1);
    // r1 #9: ONE delivery path — the durable `provider.restored` event
    // rides the ledger bus into the SilasDriver; the sensor never triggers
    // a second explicit wake.
    expect(h.wakes).toHaveLength(0);
    // The fyi waiting notice resolves (no stale attention row).
    const waiting = h.ledger.findNotificationByKind(
      `provider.waiting.zai-coding-cn/glm-5.3@${h.probe.fingerprint}`,
      'any',
    );
    expect(waiting?.resolvedAt).not.toBeNull();
  });

  it('a duplicate recovery observation never double-delivers', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.probe.queueCompleted();
    await h.sensor.tick();
    // The waiter is claimed → settled; the marker clears.
    h.ledger.setProviderWaitStatus(h.ledger.listProviderWaits({ status: 'recovered-pending' })[0]!.id, 'claimed');
    await h.sensor.tick(); // settlePendingRecoveries clears the marker
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(0);
  });

  it('still-limited and probe-failed outcomes never recover anything', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.probe.outcomes.push({ kind: 'still-limited', status: 429, retryAfterMs: null, detail: 'no' });
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
    expect(h.ledger.listEvents({ limit: 10 }).filter((e) => e.kind === 'provider.restored')).toHaveLength(0);
    expect(h.wakes).toHaveLength(0);
  });

  it('a silas-slot wait re-arms its own slot deterministically (no LLM needed)', async () => {
    const h = new Harness();
    await establishProviderWait(h.sensor, {
      agentId: 'agent-silas',
      role: 'silas',
      slotId: 'silas-ops',
      jobId: null,
      sessionFile: '/tmp/silas.jsonl',
      failureClass: 'quota_wall',
      provider: 'zai-coding-cn',
      model: 'glm-5.3',
      errorMessage: '429: {"error":{"code":"1302"}}',
      typed: { origin: 'provider-message', status: 429, bodyCode: '1302' },
      incidentId: 'i-silas',
      continuation: null,
    });
    h.probe.queueCompleted();
    await h.sensor.tick();
    expect(h.reArms).toHaveLength(1);
    expect(h.reArms[0]?.agentId).toBe('agent-silas');
    // The durable event is the single delivery path (no explicit wake).
    expect(h.wakes).toHaveLength(0);
    expect(h.ledger.listEvents({ limit: 10 }).some((e) => e.kind === 'provider.restored')).toBe(true);
  });

  it('boot reconciliation re-wakes an un-delivered recovery (lost wake)', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.probe.queueCompleted();
    await h.sensor.tick();
    expect(h.wakes).toHaveLength(0); // delivery rides the durable event
    const result = await h.sensor.reconcileAtBoot();
    expect(result.rewoken).toBe(1);
    expect(h.wakes).toHaveLength(1);
  });

  it('boot reconciliation clears markers whose waiters all settled', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.probe.queueCompleted();
    await h.sensor.tick();
    h.ledger.setProviderWaitStatus(h.ledger.listProviderWaits({ status: 'recovered-pending' })[0]!.id, 'claimed');
    await h.sensor.reconcileAtBoot();
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(0);
  });
});

describe('renewed quota + bounded false-recovery escalation (acceptance 7)', () => {
  it('a renewed limit records a new incident, keeps the claimed history, and climbs the ladder', async () => {
    const h = new Harness({ falseRecoveryEscalateAt: 2 });
    h.makeJob('job-1');
    await h.establishMinionWait();
    h.probe.queueCompleted();
    await h.sensor.tick();
    const recoveredId = h.ledger.listProviderWaits({ status: 'recovered-pending' })[0]!.id;
    h.ledger.setProviderWaitStatus(recoveredId, 'claimed');
    // The continuation re-hits the wall: a NEW wait for the same agent.
    const renewed = await h.establishMinionWait({ incidentId: 'supervision.provider-wall.agent-minion-1.quota_wall.2' });
    expect(renewed?.status).toBe('waiting');
    expect(renewed?.incidentGeneration).toBe(2); // a new incident sequence
    // The claimed prior stays claimed (history) — no state laundering.
    expect(h.ledger.getProviderWait(recoveredId)?.status).toBe('claimed');
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(route?.falseRecoveryCount).toBe(1);
    expect(route?.incidentSeq).toBe(2);
  });

  it('repeated false recoveries escalate to Gru and suspend the route', async () => {
    const h = new Harness({ falseRecoveryEscalateAt: 2 });
    h.makeJob('job-1');
    // Cycle 1: recover → claim → re-hit.
    await h.establishMinionWait();
    h.probe.queueCompleted();
    await h.sensor.tick();
    const first = h.ledger.listProviderWaits({ status: 'recovered-pending' })[0]!;
    h.ledger.setProviderWaitStatus(first.id, 'claimed');
    await h.establishMinionWait({ incidentId: 'incident-2' });
    // Cycle 2: recover → claim → re-hit → escalation.
    h.advance(300_000);
    h.probe.queueCompleted();
    await h.sensor.tick();
    const second = h.ledger.listProviderWaits({ status: 'recovered-pending' })[0]!;
    h.ledger.setProviderWaitStatus(second.id, 'claimed');
    await h.establishMinionWait({ incidentId: 'incident-3' });
    const escalated = h.ledger.listEvents({ limit: 20 }).find((e) => e.kind === 'provider.false-recovery-escalated');
    expect(escalated).toBeDefined();
    const notice = h.ledger.listNotifications({ unackedOnly: true }).find((n) => n.kind.startsWith('provider.false-recovery.'));
    expect(notice?.routing).toBe('action-required');
    // The route suspends: no probes until suspension_ms elapses.
    h.advance(300_000);
    await h.sensor.tick();
    const after = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(Date.parse(after?.suspendedUntil ?? '')).toBeGreaterThan(h.now);
    expect(h.probe.calls).toHaveLength(2);
  });
});

describe('sensor lifecycle', () => {
  it('start() is inert when disabled; ticks no-op', async () => {
    const h = new Harness({ enabled: false, claudeNative: false });
    expect(h.sensor.enabled).toBe(false);
    h.sensor.start();
    h.makeJob('job-1');
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(0);
    h.sensor.stop();
  });

  it('the waiting view names route, waiters, next check, and last result', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    await h.establishMinionWait();
    await h.sensor.tick();
    const view = h.sensor.waitingView();
    expect(view).toHaveLength(1);
    expect(view[0]).toMatchObject({
      provider: 'zai-coding-cn',
      model: 'glm-5.3',
      waiters: 1,
      lastResult: 'still-limited',
    });
    expect(typeof view[0]?.nextCheckAt).toBe('string');
  });
});


// ---------------------------------------------------------------------------
// PHASE2 test sources (ruling item 1): 300s floor on ALL outcomes, pre-I/O
// reservation crash/no-refund/idempotency, post-I/O revalidation, atomic
// batch binding, no-eligible-waiter zero I/O, typed-only establishment.
// WRITTEN SOURCE ONLY under the phase ruling — execution deferred.
// ---------------------------------------------------------------------------

describe('phase2 — 300 second floor on ALL outcome classes (r1 #4)', () => {
  it('probe-failed backoff floors at cadenceMinMs (no 60s path)', async () => {
    const h = new Harness();
    h.makeJob('job-f1');
    await h.establishMinionWait({ jobId: 'job-f1' });
    h.probe.outcomes.push({ kind: 'probe-failed', reason: 'fetch failed', retryAfterMs: null });
    await h.sensor.tick();
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(Date.parse(route?.nextCheckAt ?? '')).toBe(h.now + 300_000);
  });

  it('still-limited WITHOUT Retry-After waits the full cadence', async () => {
    const h = new Harness();
    h.makeJob('job-f2');
    await h.establishMinionWait({ jobId: 'job-f2' });
    await h.sensor.tick();
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(Date.parse(route?.nextCheckAt ?? '')).toBe(h.now + 300_000);
  });
});

describe('phase2 — pre-I/O reservation (r1 #5)', () => {
  it('the attempt is CHARGED before the I/O: crash mid-probe never refunds or duplicates', async () => {
    const h = new Harness();
    h.makeJob('job-r1');
    await h.establishMinionWait({ jobId: 'job-r1' });
    // A probe that never settles until released: the reservation stays open.
    const gate = h.probe.queueDeferred();
    const inFlight = h.sensor.tick();
    await new Promise((resolve) => setTimeout(resolve, 0)); // charge + probe started
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(route?.attemptsInWindow).toBe(1); // charged BEFORE the I/O
    expect(Date.parse(route?.nextCheckAt ?? '')).toBe(h.now + 300_000); // cadence advanced pre-I/O
    // A second tick while the (unexpired) reservation is open: no new I/O.
    h.advance(299_999);
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(1);
    // Release the hung check so the sensor settles deterministically.
    gate.resolve({ kind: 'probe-failed', reason: 'crash-sim released', retryAfterMs: null });
    await inFlight;
  });

  it('an EXPIRED reservation settles spent-unknown: budget stays charged, next check honors the advanced cadence', async () => {
    const h = new Harness();
    h.makeJob('job-r2');
    await h.establishMinionWait({ jobId: 'job-r2' });
    const gate = h.probe.queueDeferred();
    const inFlight = h.sensor.tick();
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Simulate the crash + a later boot past the reservation expiry (the
    // reservation expires at ~95 s; 10 min later is still inside the
    // one-hour budget window, so the charge must survive): a FRESH sensor
    // over the same ledger settles the reservation as spent-unknown; the
    // charge is never refunded and the next check honors the advanced
    // cadence.
    h.advance(600_000);
    const restarted = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: true, glmGenerationFallback: true },
      ledger: h.ledger,
      probe: h.probe,
      notifications: h.notifications,
      wake: h.wakePort(),
      slotReArm: h.reArmPort(),
      silasHosted: () => true,
      now: () => h.now,
    });
    await restarted.tick();
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(route?.lastResult).toBe('probe-unknown-crash');
    expect(route?.attemptsInWindow).toBeGreaterThanOrEqual(1); // never refunded
    gate.resolve({ kind: 'probe-failed', reason: 'crash-sim released', retryAfterMs: null });
    await inFlight;
  });
});

describe('phase2 — post-I/O revalidation (r1 #6)', () => {
  it('a credential rotation landing mid-check fails closed: no recovery, route flagged', async () => {
    const h = new Harness();
    h.makeJob('job-v1');
    await h.establishMinionWait({ jobId: 'job-v1' });
    h.probe.queueCompleted();
    // The binding rotates WHILE the check is in flight (the durable route
    // row is re-bound before the completed outcome lands).
    h.probe.onProbeStart = () => {
      const current = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
      if (current !== null) {
        h.ledger.upsertProviderRoute({
          ...current,
          credentialFingerprint: 'fp00000000000002',
          updatedAt: new Date(h.now).toISOString(),
        });
      }
    };
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'recovered-pending' })).toHaveLength(0);
    expect(h.ledger.listEvents({ limit: 20 }).some((e) => e.kind === 'provider.restored')).toBe(false);
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    expect(route?.lastResult).toBe('route-changed-mid-check');
    // The rotation is NOT clobbered by the stale pre-check binding.
    expect(route?.credentialFingerprint).toBe('fp00000000000002');
  });

  it('an owner park landing mid-check keeps the wait un-recovered (revalidated post-I/O)', async () => {
    const h = new Harness();
    h.makeJob('job-v2');
    await h.establishMinionWait({ jobId: 'job-v2' });
    h.probe.queueCompleted();
    h.probe.onProbeStart = () => h.ledger.setJobStatus('job-v2', 'parked');
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'recovered-pending' })).toHaveLength(0);
    expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(1);
  });
});

describe('phase2 — atomic recovery batch binds ALL matching waiters (r1 #7/#8)', () => {
  it('two same-route incidents recover together: every waiter carries the SAME batch id and is claimable', async () => {
    const h = new Harness();
    h.makeJob('job-b1');
    h.makeJob('job-b2');
    await h.establishMinionWait({ jobId: 'job-b1', incidentId: 'incident-b1' });
    await h.establishMinionWait({
      agentId: 'agent-minion-2',
      jobId: 'job-b2',
      incidentId: 'incident-b2',
      sessionFile: '/tmp/minion-b2.jsonl',
    });
    h.probe.queueCompleted();
    await h.sensor.tick();
    const recovered = h.ledger.listProviderWaits({ status: 'recovered-pending' });
    expect(recovered).toHaveLength(2);
    const batches = new Set(recovered.map((wait) => wait.recoveryBatchId));
    expect(batches.size).toBe(1);
    const restored = h.ledger.listEvents({ limit: 10 }).filter((e) => e.kind === 'provider.restored');
    expect(restored).toHaveLength(1);
    expect((restored[0]?.payload as { waiters?: string[] }).waiters).toHaveLength(2);
  });

  it('ONE delivery path: no explicit second wake — the durable event is the wake', async () => {
    const h = new Harness();
    h.makeJob('job-b3');
    await h.establishMinionWait({ jobId: 'job-b3' });
    h.probe.queueCompleted();
    await h.sensor.tick();
    expect(h.wakes).toHaveLength(0); // bus event rides SilasDriver; no double trigger
    expect(h.ledger.listEvents({ limit: 10 }).some((e) => e.kind === 'provider.restored')).toBe(true);
  });
});

describe('phase2 — provider blocker vs generic state churn (r1 #1)', () => {
  it('a provider-settled BLOCKED job remains eligible through the churn (checked, never cancelled)', async () => {
    const h = new Harness();
    h.makeJob('job-h1');
    await h.establishMinionWait({ jobId: 'job-h1' });
    h.ledger.setJobStatus('job-h1', 'blocked');
    h.ledger.appendCustomEvent({
      kind: 'job.minion-error',
      jobId: 'job-h1',
      payload: { error: 'runtime error: 429: ...' },
    });
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(1); // eligible: the provider blocker owns this stop
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
    expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(0);
  });

  it('a job ALREADY blocked at establishment stays held with zero I/O (generic block)', async () => {
    const h = new Harness();
    h.makeJob('job-hb');
    h.ledger.setJobStatus('job-hb', 'blocked');
    await h.establishMinionWait({ jobId: 'job-hb' });
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(0);
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
    expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(0);
  });

  it('a job settled BLOCKED by this wall\'s own failing turn before establishment stays eligible (r4)', async () => {
    const h = new Harness();
    h.makeJob('job-hw');
    h.ledger.registerAgent({ id: 'agent-hw', role: 'minion', jobId: 'job-hw' });
    // The dispatch settle raced the wait: the failing turn's minion error
    // lands first, then the job flips blocked — that block IS this
    // blocker's own settlement, not a generic hold.
    h.ledger.appendCustomEvent({
      kind: 'job.minion-error',
      jobId: 'job-hw',
      payload: { agentId: 'agent-hw', error: 'runtime error: 429: ...' },
    });
    h.ledger.setJobStatus('job-hw', 'blocked');
    const wait = await h.establishMinionWait({ jobId: 'job-hw', agentId: 'agent-hw' });
    expect(wait?.jobStatusAtEstablishment).toBe('blocked');
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(1); // eligible: this blocker owns the block
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
    expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(0);
  });

  it('a block separated from the failing turn by another status hop is never attributed (held)', async () => {
    const h = new Harness();
    h.makeJob('job-hx');
    h.ledger.registerAgent({ id: 'agent-hx', role: 'minion', jobId: 'job-hx' });
    h.ledger.appendCustomEvent({
      kind: 'job.minion-error',
      jobId: 'job-hx',
      payload: { agentId: 'agent-hx', error: 'runtime error: 429: ...' },
    });
    h.ledger.setJobStatus('job-hx', 'blocked');
    // An owner re-opens and re-blocks with no new failing turn: the current
    // block does NOT directly follow the minion error — hold, zero I/O.
    h.ledger.setJobStatus('job-hx', 'working');
    h.ledger.setJobStatus('job-hx', 'blocked');
    await h.establishMinionWait({ jobId: 'job-hx', agentId: 'agent-hx' });
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(0);
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
  });

  it('an unchanged-head late DELIVERY stays eligible and is not superseded', async () => {
    const h = new Harness();
    h.makeJob('job-h2');
    await h.establishMinionWait({ jobId: 'job-h2' });
    h.ledger.setJobStatus('job-h2', 'delivered');
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
    expect(h.ledger.listProviderWaits({ status: 'superseded' })).toHaveLength(0);
    expect(h.probe.calls).toHaveLength(1);
  });

  it('a job ALREADY delivered at establishment stays held with zero I/O', async () => {
    const h = new Harness();
    h.makeJob('job-hd');
    h.ledger.setJobStatus('job-hd', 'delivered');
    await h.establishMinionWait({ jobId: 'job-hd' });
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(0);
    expect(h.ledger.listProviderWaits({ status: 'waiting' })).toHaveLength(1);
  });

  it('parked (explicit manual hold) still retires the wait; done/merged still cancel', async () => {
    const h = new Harness();
    h.makeJob('job-h3');
    await h.establishMinionWait({ jobId: 'job-h3' });
    h.ledger.setJobStatus('job-h3', 'parked');
    await h.sensor.tick();
    expect(h.ledger.listProviderWaits({ status: 'cancelled' })).toHaveLength(1);
  });
});

describe('phase2 — machine-owned incidents resolve with their wait lifecycle (r1 #2)', () => {
  it('a linked machine-owned (action-required) incident resolves when its wait settles — never an ACK', async () => {
    const h = new Harness();
    h.makeJob('job-i1');
    const wait = await h.establishMinionWait({ jobId: 'job-i1', incidentId: null });
    h.ledger.recordNotification({
      id: 'incident-i1',
      kind: 'supervision.provider-wall.agent-minion-1.quota_wall',
      routing: 'action-required',
      severity: 'error',
      title: 'stopped',
    });
    h.ledger.setProviderWaitIncident(wait!.id, 'incident-i1');
    h.ledger.setProviderWaitStatus(wait!.id, 'cancelled', { why: 'test-settle' });
    const incident = h.ledger.getNotification('incident-i1');
    expect(incident?.resolvedAt).not.toBeNull();
    expect(incident?.ackedAt).toBeNull(); // lifecycle resolution, never an owner ACK
  });

  it('an owner-held (needs-owner) stop linked to a wait is NEVER resolved by the machine lifecycle', async () => {
    const h = new Harness();
    h.makeJob('job-i2');
    const wait = await h.establishMinionWait({ jobId: 'job-i2', incidentId: null });
    h.ledger.recordNotification({
      id: 'incident-historic',
      kind: 'supervision.provider-wall.agent-minion-1.quota_wall',
      routing: 'needs-owner',
      severity: 'error',
      title: 'historic owner stop',
    });
    h.ledger.setProviderWaitIncident(wait!.id, 'incident-historic');
    h.ledger.setProviderWaitStatus(wait!.id, 'cancelled', { why: 'test-settle' });
    const incident = h.ledger.getNotification('incident-historic');
    expect(incident?.resolvedAt).toBeNull(); // owner control preserved
  });
});

describe('r4 — async settlement preserves the charge and mid-check updates (finding 4)', () => {
  it('a completed recovery keeps the pre-I/O charge and never reverts mid-check route updates', async () => {
    const h = new Harness();
    h.makeJob('job-w2');
    await h.establishMinionWait({ jobId: 'job-w2' });
    h.probe.queueCompleted();
    // A concurrent establishment/escalation lands MID-CHECK: the route's
    // incident sequence and false-recovery ladder advance while the probe
    // is in flight (a PAST suspension proves the field is preserved too
    // without legitimately holding the waiter).
    h.probe.onProbeStart = () => {
      const current = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
      if (current !== null) {
        h.ledger.upsertProviderRoute({
          ...current,
          incidentSeq: 7,
          falseRecoveryCount: 2,
          suspendedUntil: '2026-09-27T00:00:00Z',
        });
      }
    };
    await h.sensor.tick();
    const route = h.ledger.getProviderRoute(`zai-coding-cn/glm-5.3@${h.probe.fingerprint}`);
    // The check was CHARGED before the I/O: the recovery write must not
    // refund the attempt (the 12/hour pin would undercount) ...
    expect(route?.attemptsInWindow).toBe(1);
    expect(route?.lastAttemptAt).not.toBeNull();
    // ... and the mid-check updates survive the recovery settle.
    expect(route?.incidentSeq).toBe(7);
    expect(route?.falseRecoveryCount).toBe(2);
    expect(route?.suspendedUntil).toBe('2026-09-27T00:00:00Z');
    expect(route?.lastResult).toBe('recovered');
    // The recovery itself still landed.
    expect(h.ledger.listProviderWaits({ status: 'recovered-pending' })).toHaveLength(1);
  });
});

describe('r4 — endpoint rotation re-binds the route and retires stale waits (finding 8)', () => {
  it('a catalog endpoint change re-binds the route and supersedes waits bound to the old endpoint', async () => {
    const h = new Harness();
    h.makeJob('job-e1');
    const first = await h.establishMinionWait({ jobId: 'job-e1' });
    expect(first?.endpoint).toBe(h.probe.endpoint);
    // The catalog moves the endpoint for the SAME provider/model/credential
    // binding (routeKey unchanged): the old endpoint can never be probed.
    h.probe.endpoint = 'https://open.bigmodel.cn/api/coding/paas/v4-v2';
    h.makeJob('job-e2');
    const second = await h.establishMinionWait({
      agentId: 'agent-minion-2',
      jobId: 'job-e2',
      sessionFile: '/tmp/minion-2.jsonl',
      incidentId: 'supervision.provider-wall.agent-minion-2.quota_wall',
    });
    // The stale wait is retired with a recorded reason; the new wait holds
    // the new binding; the route row is re-bound.
    const stale = h.ledger.getProviderWait(first!.id);
    expect(stale?.status).toBe('superseded');
    expect(second?.endpoint).toBe('https://open.bigmodel.cn/api/coding/paas/v4-v2');
    const route = h.ledger.getProviderRoute(first!.routeKey);
    expect(route?.endpoint).toBe('https://open.bigmodel.cn/api/coding/paas/v4-v2');
    // The next shared check probes the RE-BOUND endpoint — never held forever.
    await h.sensor.tick();
    expect(h.probe.calls).toHaveLength(1);
    expect(h.probe.calls[0]?.endpoint).toBe('https://open.bigmodel.cn/api/coding/paas/v4-v2');
  });
});

describe('r4 — the notifications port uses the dedupe-capable incident path (finding 7)', () => {
  it('two establishments on one route keep exactly ONE waiting row (not one per event)', async () => {
    const h = new Harness();
    h.makeJob('job-d1');
    h.makeJob('job-d2');
    await h.establishMinionWait({ jobId: 'job-d1' });
    await h.establishMinionWait({
      agentId: 'agent-minion-2',
      jobId: 'job-d2',
      sessionFile: '/tmp/minion-d2.jsonl',
      incidentId: 'supervision.provider-wall.agent-minion-2.quota_wall',
    });
    const waitingRows = h.ledger
      .listNotifications()
      .filter((notification) => notification.kind.startsWith('provider.waiting.'));
    expect(waitingRows).toHaveLength(1);
    expect(waitingRows[0]?.routing).toBe('fyi');
  });

  it('repeated false-recovery escalations reuse ONE durable machine row', async () => {
    const h = new Harness({ falseRecoveryEscalateAt: 1, suspensionMs: 1_000 });
    h.makeJob('job-d3');
    await h.establishMinionWait({ jobId: 'job-d3' });
    h.probe.queueCompleted();
    await h.sensor.tick();
    const recovered = h.ledger.listProviderWaits({ status: 'recovered-pending' })[0]!;
    h.ledger.setProviderWaitStatus(recovered.id, 'claimed');
    // Two separate renewals each climb the ladder to the escalation.
    await h.establishMinionWait({ jobId: 'job-d3', incidentId: 'incident-d3-2' });
    await h.establishMinionWait({ jobId: 'job-d3', incidentId: 'incident-d3-3' });
    const rows = h.ledger
      .listNotifications()
      .filter((notification) => notification.kind.startsWith('provider.false-recovery.'));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.routing).toBe('action-required');
  });
});

describe('native Claude quota walls (claude-code lanes)', () => {
  const keychain: NativeCommandPort = {
    findGenericPassword: () => Promise.resolve({ exitCode: 0, stdout: JSON.stringify({
      claudeAiOauth: { accessToken: 'claude-access-token', expiresAt: Date.now() + 3_600_000, subscription: 'max' },
    }) }),
  };
  const readers = (
    overridesPresent: boolean,
    command: NativeCommandPort = keychain,
    fetch: MetadataFetchPort = { get: () => Promise.reject(new Error('establishment never reads usage metadata')) },
  ) => composeMetadataReaders({
    config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, probeTimeoutMs: 30_000 },
    fetch,
    claude: { command, context: () => ({ overridesPresent }), account: () => 'fixture-user' },
  });
  // Exactly what a claude-code lane's usage-limit error now carries.
  const claudeWall: Partial<ProviderWallObservation> = {
    provider: 'anthropic-claude-native',
    model: 'claude-opus-5-5',
    typed: { origin: 'provider-message', status: 429, bodyCode: 'rate_limit' },
    errorMessage: "You've hit your limit · resets 3pm (UTC) (HTTP 429, rate_limit)",
  };

  it('a claude.ai usage-limit wall establishes a wait bound to the native usage endpoint and keychain credential', async () => {
    const h = new Harness({}, readers(false));
    // Production truth: pi's model catalog has no route for the native login.
    h.probe.resolveRouteImpl = () => Promise.resolve(null);
    h.makeJob('job-1');
    const wait = await h.establishMinionWait(claudeWall);
    const snapshot = await claudeSnapshot({ command: keychain, context: { overridesPresent: false }, account: 'fixture-user' });
    if (typeof snapshot === 'string') throw new Error('fixture snapshot unexpectedly rejected');
    expect(wait).toMatchObject({
      provider: 'anthropic-claude-native',
      model: 'claude-opus-5-5',
      endpoint: CLAUDE_METADATA_ENDPOINT,
      credentialFingerprint: snapshot.credentialFingerprint,
      jobId: 'job-1',
    });
  });

  it('Claude recovery is on by default while GLM/Codex stay owner-activated (claude_native, owner 2026-10-15)', async () => {
    expect(DEFAULT_PROVIDER_RECOVERY_CONFIG).toMatchObject({ enabled: false, claudeNative: true });
    // Shipped defaults: the master switch is off.
    const h = new Harness({ enabled: false, glmGenerationFallback: false }, readers(false));
    h.probe.resolveRouteImpl = () => Promise.resolve(null);
    h.makeJob('job-1');
    h.makeJob('job-2');
    expect(h.sensor.enabled).toBe(true); // the sensor runs — for Claude
    expect(h.sensor.enabledFor('anthropic-claude-native')).toBe(true);
    expect(h.sensor.enabledFor('zai-coding-cn')).toBe(false);
    expect(h.sensor.enabledFor('openai-codex')).toBe(false);
    expect(await h.establishMinionWait(claudeWall)).not.toBeNull();
    // A GLM wall under the same defaults never becomes a wait.
    expect(await h.establishMinionWait({ agentId: 'agent-minion-2', jobId: 'job-2' })).toBeNull();
    // claude_native = false keeps Claude owner-controlled too.
    const off = new Harness({ enabled: false, claudeNative: false }, readers(false));
    off.probe.resolveRouteImpl = () => Promise.resolve(null);
    off.makeJob('job-1');
    expect(off.sensor.enabled).toBe(false);
    expect(await off.establishMinionWait(claudeWall)).toBeNull();
  });

  /** GLM debt recorded while the owner had GLM recovery armed: one route
   * already recovered with its delivery pending, one still waiting. */
  async function glmDebt(h: Harness) {
    h.makeJob('job-1');
    h.makeJob('job-2');
    h.ledger.registerAgent({ id: 'agent-minion-1', role: 'minion', jobId: 'job-1' });
    h.ledger.registerAgent({ id: 'agent-minion-2', role: 'minion', jobId: 'job-2' });
    const recovered = await h.establishMinionWait();
    h.advance(Math.max(0, Date.parse(h.ledger.getProviderRoute(recovered!.routeKey)!.nextCheckAt) - h.now) + 1);
    h.probe.queueCompleted();
    await h.sensor.tick();
    expect(h.ledger.getProviderWait(recovered!.id)?.status).toBe('recovered-pending');
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(1);
    const waiting = await h.establishMinionWait({ agentId: 'agent-minion-2', jobId: 'job-2', model: 'glm-5.3-flash',
      sessionFile: '/tmp/minion-2.jsonl', incidentId: 'supervision.provider-wall.agent-minion-2.quota_wall' });
    expect(waiting?.routeKey).not.toBe(recovered!.routeKey);
    return { recovered: recovered!, waiting: waiting! };
  }

  /** A service restarted with only Claude recovery on (GLM's switch off),
   * sharing the ledger, an hour on so every GLM route is due. */
  function claudeOnlySensor(h: Harness) {
    return new ProviderRecoverySensor({
      // The GLM fallback stays armed so a GLM check WOULD reach the fake
      // probe: only the provider switch keeps it away.
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, glmGenerationFallback: true, enabled: false, claudeNative: true },
      ledger: h.ledger,
      probe: h.probe,
      notifications: h.notifications,
      wake: h.wakePort(),
      slotReArm: h.reArmPort(),
      silasHosted: () => true,
      now: () => h.now + 3_600_000,
    });
  }

  it('a Claude-only sensor tick never probes, settles or re-wakes routes of providers that are off', async () => {
    const h = new Harness();
    const { recovered, waiting } = await glmDebt(h);
    // The recovered waiter left its batch: the pending marker is now
    // settleable — by a sensor whose switch covers the route.
    h.ledger.setProviderWaitStatus(recovered.id, 'cancelled', { why: 'test: batch member gone' });
    const route = h.ledger.getProviderRoute(waiting.routeKey);
    const wakes = h.wakes.length;
    const calls = h.probe.calls.length;
    await claudeOnlySensor(h).tick();
    expect(h.probe.calls).toHaveLength(calls);
    expect(h.wakes).toHaveLength(wakes);
    expect(h.ledger.getProviderRoute(waiting.routeKey)).toEqual(route);
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(1);
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('waiting');
    // Control: a GLM-armed sensor checks the due route and settles the marker.
    h.advance(3_600_000);
    await h.sensor.tick();
    expect(h.probe.calls.length).toBeGreaterThan(calls);
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(0);
  });

  /** The claude-only sensor with its own center, so Gru's machine-attention
   * wake (action-required) is observable — and an owner bell would be too. */
  function surfacingClaudeOnly(h: Harness) {
    const surfaced: string[] = [];
    const logs: { readonly msg: string; readonly fields: Record<string, unknown> | undefined }[] = [];
    const notifications = new NotificationCenter({ ledger: h.ledger, bus: h.bus,
      onActionRequired: (record) => surfaced.push(record.kind), onNeedsOwner: (record) => surfaced.push(`owner:${record.kind}`) });
    const sensor = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, glmGenerationFallback: true, enabled: false, claudeNative: true },
      ledger: h.ledger, probe: h.probe, notifications, wake: h.wakePort(), slotReArm: h.reArmPort(),
      silasHosted: () => true, now: () => h.now + 3_600_000,
      log: (_level, msg, fields) => logs.push({ msg, fields }),
    });
    return { sensor, surfaced, logs };
  }

  /** The supervisor's machine-owned stop for a lane, linked to its wait the
   * way main wires it. */
  function linkedStop(h: Harness, agentId: string, waitId: string) {
    const stop = h.notifications.postIncident({ kind: `supervision.provider-wall.${agentId}.quota_wall`, routing: 'action-required',
      severity: 'error', title: `Agent ${agentId} stopped: quota wall`, agentId, dedupe: 'unacked' });
    h.ledger.setProviderWaitIncident(waitId, stop.id);
    return stop;
  }

  it('boot hands the open waits of a provider that is now off to Gru — never stranded', async () => {
    const h = new Harness();
    const { recovered, waiting } = await glmDebt(h);
    const stop = linkedStop(h, 'agent-minion-2', waiting.id);
    h.notifications.postIncident({ kind: `provider.waiting.${waiting.routeKey}`, routing: 'fyi', severity: 'info',
      title: 'watching', detail: 'Automatic recovery watching', dedupe: 'active' });
    const wakes = h.wakes.length;
    const calls = h.probe.calls.length;
    const { sensor, surfaced, logs } = surfacingClaudeOnly(h);
    expect(sensor.handBackAtBoot()).toBe(2);
    expect(await sensor.reconcileAtBoot()).toEqual({ rewoken: 0 });
    expect(logs).toContainEqual({ msg: 'open provider waits cancelled — automatic recovery is off for their provider', fields: { cancelled: 2 } });
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('cancelled');
    expect(h.ledger.getProviderWait(recovered.id)?.status).toBe('cancelled');
    // The machine-owned stop is no longer the sensor's: resolved with its wait.
    expect(h.ledger.getNotification(stop.id)?.resolvedAt).not.toBeNull();
    // One machine-attention notice per lane, waking Gru (never the owner's
    // bell: a provider stop is Gru's to direct), naming a real action.
    const stopped = h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${waiting.id}`, 'unacked');
    expect(stopped).toMatchObject({ routing: 'action-required', agentId: 'agent-minion-2' });
    expect(stopped?.detail).toContain('[provider_recovery] enabled = false');
    expect(stopped?.detail).toContain('Once the provider limit clears, resume it (dispose its re-arm control once a live agent is adopted) or re-dispatch the job.');
    expect(stopped?.detail).not.toContain('ask Gru');
    expect(stopped?.detail).not.toContain('Announced before');
    const resumed = h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${recovered.id}`, 'unacked');
    expect(resumed?.title).toContain('provider recovered, automatic resume off');
    expect(resumed?.routing).toBe('action-required');
    expect(resumed?.detail).toContain('limit has cleared');
    expect(surfaced.sort()).toEqual([`provider-recovery.recovery-off.${recovered.id}`, `provider-recovery.recovery-off.${waiting.id}`].sort());
    // Nothing left to watch: the "watching" notice and the pending delivery retire.
    expect(h.ledger.findNotificationByKind(`provider.waiting.${waiting.routeKey}`, 'active')).toBeNull();
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(0);
    expect(h.wakes).toHaveLength(wakes);
    expect(h.probe.calls).toHaveLength(calls);
    // Idempotent: a second boot hands nothing back and posts nothing new.
    const open = h.ledger.listNotifications({ unackedOnly: true }).length;
    expect(sensor.handBackDisabledWaits()).toBe(0);
    expect(h.ledger.listNotifications({ unackedOnly: true })).toHaveLength(open);
    expect(surfaced.sort()).toEqual([`provider-recovery.recovery-off.${recovered.id}`, `provider-recovery.recovery-off.${waiting.id}`].sort());
  });

  it('Gru is told once: never twice after a crash, never beside a legacy owner-held stop', async () => {
    const h = new Harness();
    const { recovered, waiting } = await glmDebt(h);
    // A boot that posted the notice for the waiting lane, then crashed before
    // cancelling its wait.
    linkedStop(h, 'agent-minion-2', waiting.id);
    const { sensor, surfaced } = surfacingClaudeOnly(h);
    h.notifications.postIncident({ kind: `provider-recovery.recovery-off.${waiting.id}`, routing: 'action-required', severity: 'error',
      title: 'posted before a crash', agentId: 'agent-minion-2', dedupe: 'unacked' });
    // The recovered lane's owner still holds a legacy stop (a needs-owner
    // provider-wall row from before the attention registry, which the boot's
    // re-triage left in place) — written as history, never through the center.
    h.ledger.recordNotification({ id: 'legacy-owner-stop', kind: 'supervision.provider-wall.agent-minion-1.quota_wall',
      routing: 'needs-owner', severity: 'error', title: 'owner stop', agentId: 'agent-minion-1' });
    expect(sensor.handBackDisabledWaits()).toBe(2);
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('cancelled');
    expect(h.ledger.getProviderWait(recovered.id)?.status).toBe('cancelled');
    // The pre-crash notice stands untouched, nothing new wakes Gru, and no
    // notice joins the legacy owner stop.
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${waiting.id}`, 'unacked')?.title).toBe('posted before a crash');
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${recovered.id}`, 'any')).toBeNull();
    expect(surfaced).toEqual([]);
    // A Gru disposition of the machine stop does not prove the lane resumed:
    // its wait is still open, so Gru is still told (never stranded).
    const h2 = new Harness();
    const debt = await glmDebt(h2);
    const disposed = linkedStop(h2, 'agent-minion-2', debt.waiting.id);
    expect(h2.ledger.disposeMachineNotification(disposed.id, 'Gru noted the stop')?.resolvedAt).not.toBeNull();
    expect(surfacingClaudeOnly(h2).sensor.handBackDisabledWaits()).toBe(2);
    expect(h2.ledger.findNotificationByKind(`provider-recovery.recovery-off.${debt.waiting.id}`, 'unacked')).not.toBeNull();
    expect(h2.ledger.findNotificationByKind(`provider-recovery.recovery-off.${debt.recovered.id}`, 'unacked')).not.toBeNull();
    // An unlinked machine stop (a failed link write leaves the sensor-owned
    // text on it), posted through the center, survives the cancel — and Gru
    // is still told: a redundant notice is cheaper than a stranded lane.
    const h3 = new Harness();
    const debt3 = await glmDebt(h3);
    h3.notifications.postIncident({ kind: 'supervision.provider-wall.agent-minion-1.quota_wall', routing: 'action-required',
      severity: 'error', title: 'Agent agent-minion-1 stopped: quota wall', agentId: 'agent-minion-1', dedupe: 'unacked' });
    const s3 = surfacingClaudeOnly(h3);
    expect(s3.sensor.handBackDisabledWaits()).toBe(2);
    expect(h3.ledger.findNotificationByKind('supervision.provider-wall.agent-minion-1.quota_wall', 'unacked')).not.toBeNull();
    expect(s3.surfaced.sort()).toEqual([`provider-recovery.recovery-off.${debt3.recovered.id}`, `provider-recovery.recovery-off.${debt3.waiting.id}`].sort());
    // A needs-owner stop LINKED to the wait (the re-triage left it in place):
    // the cancel never resolves owner attention, so the owner still holds the
    // lane and no notice joins it.
    const h5 = new Harness();
    const debt5 = await glmDebt(h5);
    h5.ledger.recordNotification({ id: 'linked-owner-stop', kind: 'supervision.provider-wall.agent-minion-2.quota_wall',
      routing: 'needs-owner', severity: 'error', title: 'owner stop', agentId: 'agent-minion-2' });
    h5.ledger.setProviderWaitIncident(debt5.waiting.id, 'linked-owner-stop');
    const s5 = surfacingClaudeOnly(h5);
    expect(s5.sensor.handBackDisabledWaits()).toBe(2);
    expect(h5.ledger.findNotificationByKind(`provider-recovery.recovery-off.${debt5.waiting.id}`, 'any')).toBeNull();
    expect(h5.ledger.getNotification('linked-owner-stop')?.resolvedAt).toBeNull();
    expect(s5.surfaced).toEqual([`provider-recovery.recovery-off.${debt5.recovered.id}`]);
    // An owner-ACKED legacy stop is not held (the re-triage skips acked
    // rows, so it survives as history): the lane is still handed to Gru.
    const h4 = new Harness();
    const debt4 = await glmDebt(h4);
    h4.ledger.recordNotification({ id: 'acked-legacy-stop', kind: 'supervision.provider-wall.agent-minion-1.quota_wall',
      routing: 'needs-owner', severity: 'error', title: 'owner stop', agentId: 'agent-minion-1' });
    expect(h4.ledger.ackNotification('acked-legacy-stop', 'owner')?.ackedAt).not.toBeNull();
    const s4 = surfacingClaudeOnly(h4);
    expect(s4.sensor.handBackDisabledWaits()).toBe(2);
    expect(s4.surfaced.sort()).toEqual([`provider-recovery.recovery-off.${debt4.recovered.id}`, `provider-recovery.recovery-off.${debt4.waiting.id}`].sort());
  });

  it('with the whole sensor off, service boot still hands every open wait back — job lanes and Silas slots', async () => {
    const h = new Harness();
    const { recovered, waiting } = await glmDebt(h);
    const slot = h.ledger.recordProviderWait({ id: 'wait-silas-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-slot'),
      provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-slot', waiterKind: 'silas-slot',
      jobId: null, agentId: null, slotId: 'ops-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
      lineageKey: 'slot:ops-slot', incidentId: 'provider-wall.silas', incidentGeneration: 1, reasonClass: 'temporary-limit' });
    const surfaced: string[] = [];
    const off = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: false, claudeNative: false },
      ledger: h.ledger, probe: h.probe,
      notifications: new NotificationCenter({ ledger: h.ledger, bus: h.bus, onActionRequired: (record) => surfaced.push(record.kind) }),
      wake: h.wakePort(), slotReArm: h.reArmPort(), silasHosted: () => true, now: () => h.now,
    });
    expect(off.enabled).toBe(false);
    const logs: string[] = [];
    handBackThenStartSupervision(off, { start: () => {} }, (_level, msg) => logs.push(msg));
    await bootProviderRecovery(off, (_level, msg) => logs.push(msg));
    expect(logs.filter((msg) => msg.startsWith('provider-recovery boot hand-back had not been attempted'))).toEqual([]);
    expect(logs).toContain('provider-recovery sensor disabled — owner activation stays manual');
    for (const wait of [recovered, waiting, slot]) expect(h.ledger.getProviderWait(wait.id)?.status).toBe('cancelled');
    expect(surfaced).toHaveLength(3);
    const recoveredSlot = h.ledger.recordProviderWait({ id: 'wait-silas-recovered', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-slot2'),
      provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-slot2', waiterKind: 'silas-slot',
      jobId: null, agentId: null, slotId: 'ops-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
      lineageKey: 'slot:ops-slot', incidentId: 'provider-wall.silas2', incidentGeneration: 1, reasonClass: 'temporary-limit' });
    h.ledger.commitProviderRecoveryBatch({ id: 'batch-silas', routeKey: recoveredSlot.routeKey, incidentGenerations: [1],
      evidence: { stopReason: 'stop' }, waiters: [{ id: recoveredSlot.id, jobId: null }] });
    expect(off.handBackDisabledWaits()).toBe(1);
    const recoveredNotice = h.ledger.findNotificationByKind('provider-recovery.recovery-off.wait-silas-recovered', 'unacked');
    expect(recoveredNotice?.title).toBe('Silas slot ops-slot: provider recovered, automatic resume off');
    expect(recoveredNotice?.detail).toContain('so it was not resumed — send Silas a directive (any Silas turn re-arms its slot).');
    expect(recoveredNotice?.detail).not.toContain('re-dispatch');
    const slotNotice = h.ledger.findNotificationByKind('provider-recovery.recovery-off.wait-silas-slot', 'unacked');
    expect(slotNotice).toMatchObject({ routing: 'action-required', agentId: null });
    expect(slotNotice?.title).toBe('Silas slot ops-slot stopped: provider limit (automatic recovery off)');
    expect(slotNotice?.detail).toContain('Once the provider limit clears, send Silas a directive (any Silas turn re-arms its slot).');
    expect(slotNotice?.detail).not.toContain('re-dispatch the job');
    off.stop();
  });

  it('a boot hand-back that fails outright is attempted before supervision starts, tells Gru, never blocks supervision, and waits for the next boot', async () => {
    const h = new Harness();
    const { waiting } = await glmDebt(h);
    const { sensor, surfaced } = surfacingClaudeOnly(h);
    const order: string[] = [];
    const failing = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => {
      order.push('hand-back');
      throw new Error('ledger read failed');
    });
    const errors: string[] = [];
    handBackThenStartSupervision(sensor, { start: () => { order.push('start'); } }, (_level, msg) => errors.push(msg));
    failing.mockRestore();
    expect(order).toEqual(['hand-back', 'start']);
    expect(errors).toEqual(['provider wait hand-back failed before supervision start — kept for the next boot']);
    // Gru is told: no lane is left stopped in silence.
    expect(surfaced).toEqual(['provider-recovery.hand-back-failed']);
    // The boot reconciliation never hands back (it runs after hydration):
    // the wait is kept for the next boot's pre-start hand-back.
    expect(await sensor.reconcileAtBoot()).toEqual({ rewoken: 0 });
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('waiting');
    // The next boot hands it back and retires the failure notice.
    expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')).not.toBeNull();
    expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(2);
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('cancelled');
    expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')).toBeNull();
  });

  it('a wait whose boot hand-back fails is kept for the next boot — the boot reconciliation never cancels it after hydration', async () => {
    const h = new Harness();
    const { waiting, recovered } = await glmDebt(h);
    const { sensor } = surfacingClaudeOnly(h);
    const original = h.ledger.setProviderWaitStatus.bind(h.ledger);
    const failing = vi.spyOn(h.ledger, 'setProviderWaitStatus').mockImplementation((id, status, payload) => {
      if (id === waiting.id) throw new Error('ledger write failed');
      return original(id, status, payload);
    });
    handBackThenStartSupervision(sensor, { start: () => {} }, () => {});
    failing.mockRestore();
    expect(h.ledger.getProviderWait(recovered.id)?.status).toBe('cancelled');
    // A reconciliation never hands back — even on a sensor whose boot
    // hand-back never ran (no once-guard to hide behind).
    expect(await surfacingClaudeOnly(h).sensor.reconcileAtBoot()).toEqual({ rewoken: 0 });
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('waiting');
    // Gru was told before the failed cancel, and the kept wait raised the
    // boot failure notice (never stranded).
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${waiting.id}`, 'active')).not.toBeNull();
    expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')).not.toBeNull();
  });

  it('the boot failure notice stays while a pass keeps any wait, and the notices after it are marked as repeats', async () => {
    const h = new Harness();
    const { waiting, recovered } = await glmDebt(h);
    // Boot 1 fails outright: Gru is told once.
    const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
    expect(() => surfacingClaudeOnly(h).sensor.handBackAtBoot()).toThrow('ledger read failed');
    reads.mockRestore();
    const first = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
    expect(first).not.toBeNull();
    // Boot 2 keeps the waiting lane (its own notice cannot be written): the
    // open failure notice is refreshed in place — its detail changes, which
    // wakes Gru again (the mailbox basis hashes the detail) — and says Gru
    // was told before.
    const original = h.ledger.recordNotification.bind(h.ledger);
    const posts = vi.spyOn(h.ledger, 'recordNotification').mockImplementation((input) => {
      if (input.kind === `provider-recovery.recovery-off.${waiting.id}`) throw new Error('ledger write failed');
      return original(input);
    });
    expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(1);
    posts.mockRestore();
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('waiting');
    const refreshed = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
    expect(refreshed).not.toBeNull();
    expect(refreshed?.id).toBe(first!.id);
    expect(refreshed?.detail).not.toBe(first!.detail);
    expect(refreshed?.detail).toContain(`Gru was told before (previously reported ${first!.ts})`);
    // Gru was told at boot 1 and may have acted: the recovered lane's notice
    // says a failure was reported since its wait opened.
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${recovered.id}`, 'active')?.detail)
      .toContain('A boot hand-back failure was reported since this wait opened');
    // Boot 3 hands the last wait back — its notice is marked the same way —
    // and retires the failure notice.
    expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(1);
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${waiting.id}`, 'active')?.detail)
      .toContain('A boot hand-back failure was reported since this wait opened');
    expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')).toBeNull();
  });

  it('the boot failure notice is raised again after a retirement, and retired by a clean pass that hands nothing back', async () => {
    const h = new Harness();
    await glmDebt(h);
    const failingBoot = (): string[] => {
      const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
      try {
        const { sensor, surfaced } = surfacingClaudeOnly(h);
        expect(() => sensor.handBackAtBoot()).toThrow('ledger read failed');
        return surfaced;
      } finally {
        reads.mockRestore();
      }
    };
    expect(failingBoot()).toEqual(['provider-recovery.hand-back-failed']);
    const first = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
    expect(first).toMatchObject({
      routing: 'action-required', severity: 'error', agentId: null, title: 'Provider waits not handed back at boot',
      detail: expect.stringContaining('(for some or all of them)'),
    });
    expect(first?.detail).toContain("until a restart's hand-back succeeds — see the service log.");
    expect(first?.detail).toMatch(/Last reported \S+ \(after ledger event \d+\)\.$/u);
    expect(first?.detail).not.toContain('Gru was told before');
    // Every provider back on: a clean pass hands nothing back — and retires it.
    expect(h.sensor.handBackAtBoot()).toBe(0);
    expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')).toBeNull();
    // A later failing boot tells Gru again — a new row, never folded into
    // the retired one.
    expect(failingBoot()).toEqual(['provider-recovery.hand-back-failed']);
    const again = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
    expect(again).not.toBeNull();
    expect(again?.id).not.toBe(first!.id);
    expect(again?.detail).toContain(`Gru was told before (previously reported ${first!.ts})`);
    expect(h.ledger.getNotification(first!.id)).toMatchObject({ resolvedAt: expect.any(String) });
  });

  it('a failure reported since a wait opened marks its notice — even once Gru disposed of it — and a wait opened later is unmarked', async () => {
    try {
      const h = new Harness();
      const { waiting } = await glmDebt(h);
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
      expect(() => surfacingClaudeOnly(h).sensor.handBackAtBoot()).toThrow('ledger read failed');
      reads.mockRestore();
      // Gru acts on the failure and disposes of it.
      const failure = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(failure).not.toBeNull();
      expect(h.ledger.disposeMachineNotification(failure!.id, 'Gru re-dispatched the stopped lanes'))
        .toMatchObject({ resolvedAt: expect.any(String) });
      expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')).toBeNull();
      // A wait opened after the failure.
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const late = h.ledger.recordProviderWait({ id: 'wait-late-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-late'),
        provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-late', waiterKind: 'silas-slot',
        jobId: null, agentId: null, slotId: 'late-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
        lineageKey: 'slot:late-slot', incidentId: 'provider-wall.late', incidentGeneration: 1, reasonClass: 'temporary-limit' });
      expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(3);
      expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${waiting.id}`, 'active')?.detail)
        .toContain('A boot hand-back failure was reported since this wait opened');
      const lateDetail = h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${late.id}`, 'active')?.detail;
      expect(lateDetail).toContain('Automatic provider recovery is off');
      expect(lateDetail).not.toContain('reported since');
      expect(lateDetail).not.toContain('Announced before');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failure notice whose report time cannot be read counts as reported', async () => {
    try {
      const h = new Harness();
      await glmDebt(h);
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
      expect(() => surfacingClaudeOnly(h).sensor.handBackAtBoot()).toThrow('ledger read failed');
      reads.mockRestore();
      const failure = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(failure).not.toBeNull();
      // A wait opened after the failure — then the report time is unreadable.
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const late = h.ledger.recordProviderWait({ id: 'wait-late-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-late'),
        provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-late', waiterKind: 'silas-slot',
        jobId: null, agentId: null, slotId: 'late-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
        lineageKey: 'slot:late-slot', incidentId: 'provider-wall.late', incidentGeneration: 1, reasonClass: 'temporary-limit' });
      h.ledger.updateNotificationDetail(failure!.id, 'Handing back failed. Last reported not-a-time.');
      expect(h.ledger.getNotification(failure!.id)?.detail).toBe('Handing back failed. Last reported not-a-time.');
      expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(3);
      expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${late.id}`, 'active')?.detail)
        .toContain('A boot hand-back failure was reported since this wait opened');
    } finally {
      vi.useRealTimers();
    }
  });

  it('every failing boot refreshes the open failure notice in place — a new detail for the Gru mailbox — and a wait stranded between two failing boots is marked', async () => {
    try {
      const h = new Harness();
      await glmDebt(h);
      const failingBoot = (): string[] => {
        const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
        try {
          const { sensor, surfaced } = surfacingClaudeOnly(h);
          expect(() => sensor.handBackAtBoot()).toThrow('ledger read failed');
          return surfaced;
        } finally {
          reads.mockRestore();
        }
      };
      vi.setSystemTime(new Date(Date.now() + 60_000));
      expect(failingBoot()).toEqual(['provider-recovery.hand-back-failed']);
      const first = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(first).not.toBeNull();
      const mailboxItem = () => projectMailbox(h.ledger).find((item) => item.notificationIds.includes(first!.id));
      const before = mailboxItem();
      expect(before).toBeDefined();
      // A wait opened between the two failing boots.
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const between = h.ledger.recordProviderWait({ id: 'wait-between-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-between'),
        provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-between', waiterKind: 'silas-slot',
        jobId: null, agentId: null, slotId: 'between-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
        lineageKey: 'slot:between-slot', incidentId: 'provider-wall.between', incidentGeneration: 1, reasonClass: 'temporary-limit' });
      vi.setSystemTime(new Date(Date.now() + 60_000));
      // Refreshed in place (one write — never a resolve then a post): no new
      // post, but the detail changes and with it the Gru mailbox basis —
      // which is what wakes Gru again.
      expect(failingBoot()).toEqual([]);
      const after = mailboxItem();
      expect(after).toBeDefined();
      expect(after!.basis).not.toBe(before!.basis);
      const second = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(second).not.toBeNull();
      expect(second?.id).toBe(first!.id);
      expect(second?.detail).not.toBe(first!.detail);
      expect(second?.detail).toContain(`Gru was told before (previously reported ${first!.ts})`);
      expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(3);
      expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${between.id}`, 'active')?.detail)
        .toContain('A boot hand-back failure was reported since this wait opened');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a wait whose own notice was posted before reads "Announced before", even with a failure reported since', async () => {
    const h = new Harness();
    const { waiting } = await glmDebt(h);
    // Boot 1 posts the lane's notice, then its cancel fails: the wait is
    // kept and the failure notice is raised too.
    const original = h.ledger.setProviderWaitStatus.bind(h.ledger);
    const cancels = vi.spyOn(h.ledger, 'setProviderWaitStatus').mockImplementation((id, status, payload) => {
      if (id === waiting.id) throw new Error('ledger write failed');
      return original(id, status, payload);
    });
    surfacingClaudeOnly(h).sensor.handBackAtBoot();
    cancels.mockRestore();
    expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')).not.toBeNull();
    const own = h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${waiting.id}`, 'active');
    expect(own).not.toBeNull();
    // Gru disposes of the lane's own notice; the next boot hands the wait back.
    expect(h.ledger.disposeMachineNotification(own!.id, 'Gru checked the lane')).toMatchObject({ resolvedAt: expect.any(String) });
    expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(1);
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${waiting.id}`, 'active')?.detail)
      .toContain('Announced before and the wait is still open');
  });

  it('a boot whose hand-back was never attempted is logged at error, tells Gru, and latches the hand-back off for the process', async () => {
    const h = new Harness();
    const { waiting } = await glmDebt(h);
    const { sensor, surfaced } = surfacingClaudeOnly(h);
    const logs: string[] = [];
    await bootProviderRecovery(sensor, (level, msg) => logs.push(`${level}:${msg}`));
    expect(logs.filter((line) => line.includes('had not been attempted'))).toEqual(['error:provider-recovery boot hand-back had not been attempted when provider recovery booted — open waits of a provider whose recovery is off are kept until a boot that runs it']);
    expect(surfaced).toEqual(['provider-recovery.hand-back-failed']);
    expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')?.detail).toContain('was never attempted');
    // Latched: an attempt after hydration would resolve rows the supervisor
    // already bound — the next boot runs it.
    expect(sensor.handBackAtBoot()).toBe(0);
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('waiting');
    expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')?.detail).toContain('was never attempted');
  });

  it('in main order a boot hand-back that failed still counts as attempted — no skip alarm, and Gru is told once', async () => {
    const h = new Harness();
    await glmDebt(h);
    const { sensor, surfaced } = surfacingClaudeOnly(h);
    const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
    handBackThenStartSupervision(sensor, { start: () => {} }, () => {});
    reads.mockRestore();
    const logs: string[] = [];
    await bootProviderRecovery(sensor, (level, msg) => logs.push(`${level}:${msg}`));
    expect(logs.filter((line) => line.includes('had not been attempted'))).toEqual([]);
    expect(surfaced).toEqual(['provider-recovery.hand-back-failed']);
    // Told once: the notice is the failed pass's, never rewritten that boot.
    const notice = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')?.detail;
    expect(notice).toContain('(for some or all of them)');
    expect(notice).not.toContain('was never attempted');
    expect(notice).not.toContain('Gru was told before');
  });

  it('an open failure notice that cannot be refreshed is logged, never thrown, and stays open; one closed or gone before the refresh is replaced', async () => {
    const h = new Harness();
    await glmDebt(h);
    const earlier = 'earlier. Last reported 2026-01-01T00:00:00.000Z.';
    const open = h.notifications.postIncident({ kind: 'provider-recovery.hand-back-failed', routing: 'action-required',
      severity: 'error', title: 'Provider waits not handed back at boot', detail: earlier, dedupe: 'active' });
    const logs: { readonly msg: string; readonly fields: Record<string, unknown> | undefined }[] = [];
    const sensorWith = (updateDetail: (id: string, detail: string) => { readonly resolvedAt: string | null } | null,
      posts: string[] = []) => new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: false, claudeNative: true },
      ledger: h.ledger, probe: h.probe, wake: h.wakePort(), slotReArm: h.reArmPort(), silasHosted: () => true, now: () => h.now,
      notifications: {
        postIncident: (input) => { posts.push(input.kind); return h.notifications.postIncident(input); },
        resolveIncidents: (prefix, by) => h.notifications.resolveIncidents(prefix, by),
        updateDetail,
      },
      log: (_level, msg, fields) => logs.push({ msg, fields }),
    });
    const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
    try {
      expect(() => sensorWith(() => { throw new Error('center down'); }).handBackAtBoot()).toThrow('ledger read failed');
    } finally {
      reads.mockRestore();
    }
    expect(logs).toContainEqual({ msg: 'the hand-back failure notice could not be written', fields: { error: 'Error: center down' } });
    expect(h.ledger.getNotification(open.id)).toMatchObject({ resolvedAt: null, detail: earlier });
    // A refresh that reports the row gone (null) falls through to a post.
    const posts: string[] = [];
    sensorWith(() => null, posts).noteBootHandBackSkipped();
    expect(posts).toEqual(['provider-recovery.hand-back-failed']);
    // A notice closed between the read and the refresh: a fresh one is
    // posted, it still says Gru was told before, and the closed row is never
    // rewritten.
    const original = h.ledger.updateNotificationDetail.bind(h.ledger);
    const closing = vi.spyOn(h.ledger, 'updateNotificationDetail').mockImplementation((id, detail, title) => {
      h.ledger.resolveNotificationById(id, 'gru');
      return original(id, detail, title);
    });
    try {
      surfacingClaudeOnly(h).sensor.noteBootHandBackSkipped();
    } finally {
      closing.mockRestore();
    }
    const fresh = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
    expect(fresh).not.toBeNull();
    expect(fresh?.id).not.toBe(open.id);
    expect(fresh?.detail).toContain('was never attempted');
    expect(fresh?.detail).toContain(`Gru was told before (previously reported ${open.ts})`);
    expect(h.ledger.getNotification(open.id)).toMatchObject({ resolvedAt: expect.any(String), detail: earlier });
  });

  it('a failure notice whose detail carries no report stamp, or no detail at all, counts as reported', async () => {
    try {
      const h = new Harness();
      await glmDebt(h);
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const early = h.ledger.recordProviderWait({ id: 'wait-early-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-early'),
        provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-early', waiterKind: 'silas-slot',
        jobId: null, agentId: null, slotId: 'early-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
        lineageKey: 'slot:early-slot', incidentId: 'provider-wall.early', incidentGeneration: 1, reasonClass: 'temporary-limit' });
      vi.setSystemTime(new Date(Date.now() + 60_000));
      // A row with no detail at all (written as history): no stamp to read.
      h.ledger.recordNotification({ id: 'bare-failure', kind: 'provider-recovery.hand-back-failed', routing: 'action-required',
        severity: 'error', title: 'Provider waits not handed back at boot' });
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const late = h.ledger.recordProviderWait({ id: 'wait-late-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-late'),
        provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-late', waiterKind: 'silas-slot',
        jobId: null, agentId: null, slotId: 'late-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
        lineageKey: 'slot:late-slot', incidentId: 'provider-wall.late', incidentGeneration: 1, reasonClass: 'temporary-limit' });
      expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(4);
      expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${early.id}`, 'active')?.detail)
        .toContain('A boot hand-back failure was reported since this wait opened');
      expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${late.id}`, 'active')?.detail)
        .toContain('A boot hand-back failure was reported since this wait opened');
      // A detail without its report stamp is unreadable: counted as reported.
      const h2 = new Harness();
      await glmDebt(h2);
      h2.ledger.recordNotification({ id: 'unstamped-failure', kind: 'provider-recovery.hand-back-failed', routing: 'action-required',
        severity: 'error', title: 'Provider waits not handed back at boot', detail: 'Handing back failed.' });
      vi.setSystemTime(new Date(Date.now() + 60_000));
      const later = h2.ledger.recordProviderWait({ id: 'wait-later-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-later'),
        provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-later', waiterKind: 'silas-slot',
        jobId: null, agentId: null, slotId: 'later-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
        lineageKey: 'slot:later-slot', incidentId: 'provider-wall.later', incidentGeneration: 1, reasonClass: 'temporary-limit' });
      expect(surfacingClaudeOnly(h2).sensor.handBackAtBoot()).toBe(3);
      expect(h2.ledger.findNotificationByKind(`provider-recovery.recovery-off.${later.id}`, 'active')?.detail)
        .toContain('A boot hand-back failure was reported since this wait opened');
    } finally {
      vi.useRealTimers();
    }
  });

  it('after a clock step back the open notice is refreshed, and a wait opened before its latest report is marked', async () => {
    try {
      const h = new Harness();
      await glmDebt(h);
      const failingBoot = (): void => {
        const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
        try {
          expect(() => surfacingClaudeOnly(h).sensor.handBackAtBoot()).toThrow('ledger read failed');
        } finally {
          reads.mockRestore();
        }
      };
      const now = Date.now();
      vi.setSystemTime(new Date(now + 3_600_000));
      failingBoot();
      const ahead = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(h.ledger.disposeMachineNotification(ahead!.id, 'Gru re-dispatched the lanes')).toMatchObject({ resolvedAt: expect.any(String) });
      // The clock steps back: the next notice sorts OLDER than the resolved one.
      vi.setSystemTime(new Date(now + 60_000));
      failingBoot();
      const open = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(open).not.toBeNull();
      expect(open?.id).not.toBe(ahead!.id);
      expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'any')?.id).toBe(ahead!.id);
      // A wait opened, then a failing boot reports again — on the open row.
      vi.setSystemTime(new Date(now + 5_400_000));
      const late = h.ledger.recordProviderWait({ id: 'wait-late-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-late'),
        provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-late', waiterKind: 'silas-slot',
        jobId: null, agentId: null, slotId: 'late-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
        lineageKey: 'slot:late-slot', incidentId: 'provider-wall.late', incidentGeneration: 1, reasonClass: 'temporary-limit' });
      vi.setSystemTime(new Date(now + 7_200_000));
      failingBoot();
      const refreshed = h.ledger.getNotification(open!.id);
      expect(refreshed?.resolvedAt).toBeNull();
      expect(refreshed?.detail).not.toBe(open!.detail);
      expect(h.ledger.latestNotificationByKind('provider-recovery.hand-back-failed')?.id).toBe(open!.id); // nothing new posted
      // Even once Gru disposed of it too, the wait's notice reads that latest
      // report (insertion order), though the newest-ts row still predates
      // the wait.
      expect(h.ledger.disposeMachineNotification(open!.id, 'Gru checked')).toMatchObject({ resolvedAt: expect.any(String) });
      expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'any')?.id).toBe(ahead!.id);
      expect(Date.parse(ahead!.ts)).toBeLessThan(Date.parse(late.createdAt));
      vi.setSystemTime(new Date(now + 10_800_000));
      // The two waits glmDebt opened and the late one.
      expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(3);
      expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${late.id}`, 'active')?.detail)
        .toContain('A boot hand-back failure was reported since this wait opened');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a report made after a wait opened marks it even when the clock stepped back in between (ledger order, not wall-clock time)', async () => {
    try {
      const h = new Harness();
      await glmDebt(h);
      const now = Date.now();
      vi.setSystemTime(new Date(now + 7_200_000));
      const late = h.ledger.recordProviderWait({ id: 'wait-late-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-late'),
        provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-late', waiterKind: 'silas-slot',
        jobId: null, agentId: null, slotId: 'late-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
        lineageKey: 'slot:late-slot', incidentId: 'provider-wall.late', incidentGeneration: 1, reasonClass: 'temporary-limit' });
      // The clock steps back BEFORE the failing boot reports: its wall-clock
      // time is earlier than the wait's, its ledger order later.
      vi.setSystemTime(new Date(now + 60_000));
      const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
      try {
        expect(() => surfacingClaudeOnly(h).sensor.handBackAtBoot()).toThrow('ledger read failed');
      } finally {
        reads.mockRestore();
      }
      const reported = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(Date.parse(reported!.ts)).toBeLessThan(Date.parse(late.createdAt));
      expect(h.ledger.disposeMachineNotification(reported!.id, 'Gru checked')).toMatchObject({ resolvedAt: expect.any(String) });
      vi.setSystemTime(new Date(now + 10_800_000));
      // The two waits glmDebt opened and the late one.
      expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(3);
      expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${late.id}`, 'active')?.detail)
        .toContain('A boot hand-back failure was reported since this wait opened');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a wait is ordered against a report by its establishment event; a wait with no such event counts as reported', async () => {
    const h = new Harness();
    const { waiting } = await glmDebt(h);
    const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
    try {
      expect(() => surfacingClaudeOnly(h).sensor.handBackAtBoot()).toThrow('ledger read failed');
    } finally {
      reads.mockRestore();
    }
    // The stamp the sensor reads: the most recently inserted notice — here
    // also the open one.
    const failure = h.ledger.latestNotificationByKind('provider-recovery.hand-back-failed');
    expect(failure).not.toBeNull();
    expect(h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active')?.id).toBe(failure!.id);
    const stamp = Number(failure!.detail?.match(/\(after ledger event (\d+)\)\.$/u)?.[1]);
    expect(Number.isInteger(stamp)).toBe(true);
    // Two waits opened after the report.
    const later = h.ledger.recordProviderWait({ id: 'wait-later-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-wait-later-slot'),
      provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-wait-later-slot', waiterKind: 'silas-slot',
      jobId: null, agentId: null, slotId: 'wait-later-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
      lineageKey: 'slot:wait-later-slot', incidentId: 'provider-wall.wait-later-slot', incidentGeneration: 1, reasonClass: 'temporary-limit' });
    const unlocatable = h.ledger.recordProviderWait({ id: 'wait-unlocatable-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-wait-unlocatable-slot'),
      provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-wait-unlocatable-slot', waiterKind: 'silas-slot',
      jobId: null, agentId: null, slotId: 'wait-unlocatable-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
      lineageKey: 'slot:wait-unlocatable-slot', incidentId: 'provider-wall.wait-unlocatable-slot', incidentGeneration: 1, reasonClass: 'temporary-limit' });
    // Ledger order: the earlier wait at or below the report's stamp, both
    // later ones above it; a wait id the ledger never recorded has none.
    expect(h.ledger.providerWaitEstablishedSeq(waiting.id)).toBeLessThanOrEqual(stamp);
    expect(h.ledger.providerWaitEstablishedSeq(later.id)).toBeGreaterThan(stamp);
    expect(h.ledger.providerWaitEstablishedSeq(unlocatable.id)).toBeGreaterThan(stamp);
    expect(h.ledger.providerWaitEstablishedSeq('no-such-wait')).toBeNull();
    // One later wait's establishment event cannot be found: it counts as
    // reported, while its unmocked twin stays unmarked (the control).
    const original = h.ledger.providerWaitEstablishedSeq.bind(h.ledger);
    const seqs = vi.spyOn(h.ledger, 'providerWaitEstablishedSeq').mockImplementation((id) => (id === unlocatable.id ? null : original(id)));
    try {
      // The two waits glmDebt opened and the two later ones.
      expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(4);
    } finally {
      seqs.mockRestore();
    }
    const marker = 'A boot hand-back failure was reported since this wait opened';
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${waiting.id}`, 'active')?.detail).toContain(marker);
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${later.id}`, 'active')?.detail).not.toContain(marker);
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${unlocatable.id}`, 'active')?.detail).toContain(marker);
  });

  it('a clock step back the other way — a report after the wait opened, then a repost that sorts older — still marks the wait', async () => {
    try {
      const h = new Harness();
      await glmDebt(h);
      const failingBoot = (): void => {
        const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
        try {
          expect(() => surfacingClaudeOnly(h).sensor.handBackAtBoot()).toThrow('ledger read failed');
        } finally {
          reads.mockRestore();
        }
      };
      const now = Date.now();
      vi.setSystemTime(new Date(now + 7_200_000));
      const late = h.ledger.recordProviderWait({ id: 'wait-late-slot', routeKey: providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-late'),
        provider: 'zai-coding-cn', model: 'glm-5.3', endpoint: 'e', credentialFingerprint: 'fp-late', waiterKind: 'silas-slot',
        jobId: null, agentId: null, slotId: 'late-slot', sessionFile: null, continuation: null, jobStatusAtEstablishment: null,
        lineageKey: 'slot:late-slot', incidentId: 'provider-wall.late', incidentGeneration: 1, reasonClass: 'temporary-limit' });
      // A failing boot reports after the wait opened; Gru disposes of it.
      vi.setSystemTime(new Date(now + 10_800_000));
      failingBoot();
      const reported = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(h.ledger.disposeMachineNotification(reported!.id, 'Gru checked')).toMatchObject({ resolvedAt: expect.any(String) });
      // The clock steps back; a failing boot reposts — the latest inserted row
      // now carries an EARLIER time than the wait.
      vi.setSystemTime(new Date(now + 60_000));
      failingBoot();
      const repost = h.ledger.latestNotificationByKind('provider-recovery.hand-back-failed');
      expect(repost?.id).not.toBe(reported!.id);
      expect(Date.parse(repost!.ts)).toBeLessThan(Date.parse(late.createdAt));
      vi.setSystemTime(new Date(now + 14_400_000));
      // The two waits glmDebt opened and the late one.
      expect(surfacingClaudeOnly(h).sensor.handBackAtBoot()).toBe(3);
      expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${late.id}`, 'active')?.detail)
        .toContain('A boot hand-back failure was reported since this wait opened');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a failure notice posted after Gru disposed of the previous one still says Gru was told before', async () => {
    try {
      const h = new Harness();
      await glmDebt(h);
      const failingBoot = (): void => {
        const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
        try {
          expect(() => surfacingClaudeOnly(h).sensor.handBackAtBoot()).toThrow('ledger read failed');
        } finally {
          reads.mockRestore();
        }
      };
      vi.setSystemTime(new Date(Date.now() + 60_000));
      failingBoot();
      const first = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(first).not.toBeNull();
      expect(h.ledger.disposeMachineNotification(first!.id, 'Gru re-dispatched the lanes')).toMatchObject({ resolvedAt: expect.any(String) });
      vi.setSystemTime(new Date(Date.now() + 60_000));
      failingBoot();
      const second = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(second).not.toBeNull();
      expect(second?.id).not.toBe(first!.id);
      expect(second?.ts).not.toBe(first!.ts);
      expect(second?.detail).toContain(`Gru was told before (previously reported ${first!.ts})`);
      // A further failing boot refreshes that repost in place, and the
      // earliest report time carries forward (never the repost's own).
      vi.setSystemTime(new Date(Date.now() + 60_000));
      failingBoot();
      const third = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(third?.id).toBe(second!.id);
      expect(third?.detail).not.toBe(second!.detail);
      expect(third?.detail).toContain(`Gru was told before (previously reported ${first!.ts})`);
      expect(third?.detail).not.toContain(`previously reported ${second!.ts}`);
      // Disposed again: the next repost reads the caveat the disposed notice
      // carried, so the earliest report still carries forward.
      expect(h.ledger.disposeMachineNotification(second!.id, 'Gru checked again')).toMatchObject({ resolvedAt: expect.any(String) });
      vi.setSystemTime(new Date(Date.now() + 60_000));
      failingBoot();
      const fourth = h.ledger.findNotificationByKind('provider-recovery.hand-back-failed', 'active');
      expect(fourth).not.toBeNull();
      expect(fourth?.id).not.toBe(second!.id);
      expect(fourth?.detail).toContain(`Gru was told before (previously reported ${first!.ts})`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('a boot failure notice that cannot be posted, or retired, is logged with its cause — never thrown in its place', () => {
    const logs: { readonly msg: string; readonly fields: Record<string, unknown> | undefined }[] = [];
    const broken = (h: Harness) => new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: false, claudeNative: true },
      ledger: h.ledger, probe: h.probe, wake: h.wakePort(), slotReArm: h.reArmPort(), silasHosted: () => true, now: () => h.now,
      notifications: {
        postIncident: () => { throw new Error('center down'); },
        resolveIncidents: () => { throw new Error('center down'); },
        updateDetail: () => { throw new Error('center down'); },
      },
      log: (_level, msg, fields) => logs.push({ msg, fields }),
    });
    const h = new Harness();
    const reads = vi.spyOn(h.ledger, 'listProviderWaits').mockImplementation(() => { throw new Error('ledger read failed'); });
    expect(() => broken(h).handBackAtBoot()).toThrow('ledger read failed');
    reads.mockRestore();
    expect(logs).toContainEqual({ msg: 'the hand-back failure notice could not be written', fields: { error: 'Error: center down' } });
    // A clean pass whose retirement fails is logged too.
    expect(broken(new Harness()).handBackAtBoot()).toBe(0);
    expect(logs).toContainEqual({ msg: 'retiring the hand-back failure notice failed', fields: { error: 'Error: center down' } });
  });

  it('route retirement works from durable state: a route whose waits an earlier boot cancelled still retires', async () => {
    const h = new Harness();
    const { recovered, waiting } = await glmDebt(h);
    h.notifications.postIncident({ kind: `provider.waiting.${waiting.routeKey}`, routing: 'fyi', severity: 'info',
      title: 'watching', detail: 'Automatic recovery watching', dedupe: 'active' });
    // An earlier boot cancelled both waits, then died before retiring routes.
    h.ledger.setProviderWaitStatus(recovered.id, 'cancelled', { why: 'recovery-disabled' });
    h.ledger.setProviderWaitStatus(waiting.id, 'cancelled', { why: 'recovery-disabled' });
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(1);
    const { sensor } = surfacingClaudeOnly(h);
    expect(sensor.handBackDisabledWaits()).toBe(0);
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(0);
    expect(h.ledger.findNotificationByKind(`provider.waiting.${waiting.routeKey}`, 'active')).toBeNull();
  });

  it('a wait kept after a failed cancel is never announced twice while its notice is open, again only after Gru disposed of it, and its notice resolves when the switch is back on', async () => {
    const h = new Harness();
    const { waiting } = await glmDebt(h);
    const { sensor, surfaced } = surfacingClaudeOnly(h);
    const original = h.ledger.setProviderWaitStatus.bind(h.ledger);
    const failing = vi.spyOn(h.ledger, 'setProviderWaitStatus').mockImplementation((id, status, payload) => {
      if (id === waiting.id) throw new Error('ledger write failed');
      return original(id, status, payload);
    });
    sensor.handBackDisabledWaits();
    const kind = `provider-recovery.recovery-off.${waiting.id}`;
    const notice = h.ledger.findNotificationByKind(kind, 'unacked');
    expect(notice).not.toBeNull();
    sensor.handBackDisabledWaits(); // the next boot retries the kept wait...
    expect(h.ledger.findNotificationByKind(kind, 'active')?.id).toBe(notice!.id); // ...never posting it twice
    expect(surfaced.filter((posted) => posted === kind)).toHaveLength(1);
    expect(h.ledger.findNotificationByKind(kind, 'active')?.detail).not.toContain('Announced before');
    // Gru disposes of it, but the wait is still open (its cancel failed): a
    // disposition does not prove the lane resumed, so the next boot tells
    // Gru again — never stranded.
    expect(h.ledger.disposeMachineNotification(notice!.id, 'Gru re-dispatched the job')?.resolvedAt).not.toBeNull();
    sensor.handBackDisabledWaits();
    const again = h.ledger.findNotificationByKind(kind, 'active');
    expect(again).not.toBeNull();
    expect(again?.id).not.toBe(notice!.id);
    expect(surfaced.filter((posted) => posted === kind)).toHaveLength(2);
    // ...marked as a repeat, so Gru checks before it re-dispatches anything.
    expect(again?.detail).toContain('Announced before and the wait is still open — check whether the lane already resumed before you act.');
    failing.mockRestore();
    // The owner turns GLM recovery back on: the kept wait is served again,
    // so its notice is no longer true.
    expect(h.sensor.handBackDisabledWaits()).toBe(0);
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('waiting');
    expect(h.ledger.findNotificationByKind(kind, 'active')).toBeNull();
    // ...and off again: this new hand-back is announced, never silent.
    expect(sensor.handBackDisabledWaits()).toBe(1);
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('cancelled');
    expect(h.ledger.findNotificationByKind(kind, 'active')).toMatchObject({ routing: 'action-required' });
  });

  it('service boot with recovery on starts the timer and re-wakes; a failed reconciliation is logged, never thrown', async () => {
    const h = new Harness();
    await glmDebt(h); // one recovered GLM route with its delivery pending
    const wakes = h.wakes.length;
    const logs: string[] = [];
    let intervals = 0;
    const on = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: true, glmGenerationFallback: true },
      ledger: h.ledger, probe: h.probe, notifications: h.notifications, wake: h.wakePort(), slotReArm: h.reArmPort(),
      silasHosted: () => true, now: () => h.now, log: (_level, msg) => logs.push(msg),
      setInterval: ((() => { intervals += 1; return { unref: () => {} }; }) as unknown) as typeof setInterval,
      clearInterval: (() => {}) as typeof clearInterval,
    });
    expect(on.handBackAtBoot()).toBe(0); // main's order: the hand-back runs before boot
    await bootProviderRecovery(on, (_level, msg) => logs.push(msg));
    expect(intervals).toBe(1);
    expect(logs).toContain('provider-recovery sensor started');
    expect(h.wakes.length).toBe(wakes + 1);
    on.stop();
    // A reconciliation that rejects is logged; boot itself never rejects.
    const failing = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: false, claudeNative: false },
      ledger: h.ledger, probe: h.probe, notifications: h.notifications, wake: h.wakePort(), slotReArm: h.reArmPort(),
      silasHosted: () => true, now: () => h.now,
    });
    vi.spyOn(failing, 'reconcileAtBoot').mockRejectedValue(new Error('ledger unavailable'));
    const failed: { msg: string; fields?: Record<string, unknown> }[] = [];
    await expect(bootProviderRecovery(failing, (_level, msg, fields) => failed.push({ msg, ...(fields !== undefined ? { fields } : {}) })))
      .resolves.toBeUndefined();
    expect(failed).toContainEqual({ msg: 'provider-recovery boot reconciliation failed', fields: { error: 'Error: ledger unavailable' } });
  });

  it('a route keeps its watching notice and pending marker while a hand-back on it is still open', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    h.makeJob('job-2');
    const first = await h.establishMinionWait();
    const second = await h.establishMinionWait({ agentId: 'agent-minion-2', jobId: 'job-2', sessionFile: '/tmp/minion-2.jsonl',
      incidentId: 'supervision.provider-wall.agent-minion-2.quota_wall' });
    expect(second?.routeKey).toBe(first?.routeKey); // one route, two waiters
    // The route recovered while GLM was armed: both waiters are pending delivery.
    h.advance(Math.max(0, Date.parse(h.ledger.getProviderRoute(first!.routeKey)!.nextCheckAt) - h.now) + 1);
    h.probe.queueCompleted();
    await h.sensor.tick();
    expect(h.ledger.getProviderWait(second!.id)?.status).toBe('recovered-pending');
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(1);
    h.notifications.postIncident({ kind: `provider.waiting.${first!.routeKey}`, routing: 'fyi', severity: 'info',
      title: 'watching', detail: 'Automatic recovery watching', dedupe: 'active' });
    const original = h.ledger.setProviderWaitStatus.bind(h.ledger);
    vi.spyOn(h.ledger, 'setProviderWaitStatus').mockImplementation((id, status, payload) => {
      if (id === second!.id) throw new Error('ledger write failed');
      return original(id, status, payload);
    });
    expect(surfacingClaudeOnly(h).sensor.handBackDisabledWaits()).toBe(1);
    expect(h.ledger.getProviderWait(second!.id)?.status).toBe('recovered-pending');
    // The kept wait still needs its route: nothing on it is retired yet.
    expect(h.ledger.findNotificationByKind(`provider.waiting.${first!.routeKey}`, 'active')).not.toBeNull();
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(1);
  });

  it('a route is judged by its waits\' recorded provider, not by how its key is spelled', async () => {
    const h = new Harness({ enabled: false, claudeNative: true });
    h.makeJob('job-legacy');
    // A legacy, free-form key whose waiter is the native Claude route.
    h.ledger.recordProviderWait({ id: 'wait-legacy', routeKey: 'legacy-claude-route', provider: 'anthropic-claude-native',
      model: 'claude-opus-5-5', endpoint: 'e', credentialFingerprint: 'fp', waiterKind: 'job-minion', jobId: 'job-legacy',
      agentId: null, slotId: null, sessionFile: null, continuation: null, jobStatusAtEstablishment: 'working', lineageKey: null,
      incidentId: 'provider-wall.legacy', incidentGeneration: 1, reasonClass: 'temporary-limit' });
    h.ledger.commitProviderRecoveryBatch({ id: 'batch-legacy', routeKey: 'legacy-claude-route', incidentGenerations: [1],
      evidence: { stopReason: 'stop' }, waiters: [{ id: 'wait-legacy', jobId: 'job-legacy' }] });
    // claude_native covers it (its waiter's provider), so boot re-wakes it —
    // judged by its key alone it would be GLM/Codex's, which is off.
    expect(await h.sensor.reconcileAtBoot()).toEqual({ rewoken: 1 });
  });

  it('a route with no waits left is judged by its key: native routes by claude_native, every other by enabled', async () => {
    const watching = (h: Harness, routeKey: string) => {
      h.notifications.postIncident({ kind: `provider.waiting.${routeKey}`, routing: 'fyi', severity: 'info',
        title: 'watching', detail: 'Automatic recovery watching', dedupe: 'active' });
      h.ledger.commitProviderRecoveryBatch({ id: `batch-${routeKey}`, routeKey, incidentGenerations: [1], evidence: { stopReason: 'stop' }, waiters: [] });
    };
    const sensorWith = (h: Harness, config: Partial<ProviderRecoveryConfig>) => new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, ...config }, ledger: h.ledger, probe: h.probe, notifications: h.notifications,
      wake: h.wakePort(), slotReArm: h.reArmPort(), silasHosted: () => true, now: () => h.now,
    });
    const glmKey = providerRouteKey('zai-coding-cn', 'glm-5.3', 'fp-marker');
    const claudeKey = providerRouteKey('anthropic-claude-native', 'claude-opus-5-5', 'fp-marker');
    for (const [config, retiredGlm, retiredClaude] of [
      [{ enabled: false, claudeNative: true }, true, false],
      [{ enabled: true, claudeNative: false }, false, true],
    ] as const) {
      const h = new Harness();
      watching(h, glmKey);
      watching(h, claudeKey);
      sensorWith(h, config).handBackDisabledWaits();
      expect(h.ledger.findNotificationByKind(`provider.waiting.${glmKey}`, 'active') === null).toBe(retiredGlm);
      expect(h.ledger.findNotificationByKind(`provider.waiting.${claudeKey}`, 'active') === null).toBe(retiredClaude);
      // The pending delivery markers retire with exactly the same routes.
      expect(h.ledger.listPendingProviderRecoveries().map((pending) => pending.routeKey).sort())
        .toEqual([...(retiredGlm ? [] : [glmKey]), ...(retiredClaude ? [] : [claudeKey])].sort());
    }
  });

  it('a failing stale-notice lookup for a served wait never stops the hand-back of others', async () => {
    const h = new Harness({ enabled: true, claudeNative: false });
    h.makeJob('job-1');
    h.makeJob('job-2');
    const served = await h.establishMinionWait(); // GLM: its switch is on
    const offWait = h.ledger.recordProviderWait({ id: 'wait-claude-off', routeKey: providerRouteKey('anthropic-claude-native', 'claude-opus-5-5', 'fp'),
      provider: 'anthropic-claude-native', model: 'claude-opus-5-5', endpoint: 'e', credentialFingerprint: 'fp', waiterKind: 'job-minion',
      jobId: 'job-2', agentId: 'agent-minion-2', slotId: null, sessionFile: null, continuation: null, jobStatusAtEstablishment: 'working',
      lineageKey: null, incidentId: 'provider-wall.claude', incidentGeneration: 1, reasonClass: 'temporary-limit' });
    const logs: string[] = [];
    const sensor = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: true, claudeNative: false, glmGenerationFallback: true },
      ledger: h.ledger, probe: h.probe, notifications: h.notifications, wake: h.wakePort(), slotReArm: h.reArmPort(),
      silasHosted: () => true, now: () => h.now, log: (_level, msg) => logs.push(msg),
    });
    const original = h.ledger.findNotificationByKind.bind(h.ledger);
    vi.spyOn(h.ledger, 'findNotificationByKind').mockImplementation((kind, mode) => {
      if (kind === `provider-recovery.recovery-off.${served!.id}`) throw new Error('ledger read failed');
      return original(kind, mode);
    });
    expect(sensor.handBackDisabledWaits()).toBe(1);
    expect(logs).toContain('resolving a stale recovery-off notice failed');
    expect(h.ledger.getProviderWait(offWait.id)?.status).toBe('cancelled');
    expect(h.ledger.getProviderWait(served!.id)?.status).toBe('waiting');
  });

  it('retiring a route never resolves the watching notice of a live route whose key it prefixes', async () => {
    const h = new Harness({ enabled: false, claudeNative: true });
    h.makeJob('job-live');
    for (const routeKey of ['legacy-route', 'legacy-route2']) {
      h.notifications.postIncident({ kind: `provider.waiting.${routeKey}`, routing: 'fyi', severity: 'info',
        title: 'watching', detail: 'Automatic recovery watching', dedupe: 'active' });
    }
    // legacy-route2 still serves an open Claude wait (claude_native on);
    // legacy-route is a GLM marker-only route (GLM off): it retires alone.
    h.ledger.recordProviderWait({ id: 'wait-live', routeKey: 'legacy-route2', provider: 'anthropic-claude-native', model: 'claude-opus-5-5',
      endpoint: 'e', credentialFingerprint: 'fp', waiterKind: 'job-minion', jobId: 'job-live', agentId: null, slotId: null,
      sessionFile: null, continuation: null, jobStatusAtEstablishment: 'working', lineageKey: null,
      incidentId: 'provider-wall.live', incidentGeneration: 1, reasonClass: 'temporary-limit' });
    h.ledger.commitProviderRecoveryBatch({ id: 'batch-legacy', routeKey: 'legacy-route', incidentGenerations: [1],
      evidence: { stopReason: 'stop' }, waiters: [] });
    h.sensor.handBackDisabledWaits();
    expect(h.ledger.findNotificationByKind('provider.waiting.legacy-route', 'active')).toBeNull();
    expect(h.ledger.findNotificationByKind('provider.waiting.legacy-route2', 'active')).not.toBeNull();
  });

  /** A GLM marker-only route (GLM off) with two active watching rows of its
   * exact kind (written past the center's dedupe, as a legacy or racing
   * producer could) and two undelivered batches; plus a neighbor kind that
   * merely extends it. */
  function retiringRoute(h: Harness) {
    for (const [id, kind] of [['watch-1', 'provider.waiting.legacy-route'], ['watch-2', 'provider.waiting.legacy-route'],
      ['watch-neighbor', 'provider.waiting.legacy-route2']] as const) {
      h.ledger.recordNotification({ id, kind, routing: 'fyi', severity: 'info', title: 'watching' });
    }
    for (const [id, generation] of [['batch-legacy-1', 1], ['batch-legacy-2', 2]] as const) {
      h.ledger.commitProviderRecoveryBatch({ id, routeKey: 'legacy-route', incidentGenerations: [generation], evidence: { stopReason: 'stop' }, waiters: [] });
    }
    for (const id of ['watch-1', 'watch-2', 'watch-neighbor']) expect(h.ledger.getNotification(id)).toMatchObject({ resolvedAt: null });
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(2);
  }

  it('retiring a route resolves every active watching row of its exact kind — never a neighbor kind', () => {
    const h = new Harness({ enabled: false, claudeNative: true });
    retiringRoute(h);
    h.sensor.handBackDisabledWaits();
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(0);
    expect(h.ledger.getNotification('watch-1')?.resolvedAt).toEqual(expect.any(String));
    expect(h.ledger.getNotification('watch-2')?.resolvedAt).toEqual(expect.any(String));
    expect(h.ledger.getNotification('watch-neighbor')).toMatchObject({ resolvedAt: null });
  });

  it('a watching resolve that does not take ends the loop loudly and keeps the route for the next boot', () => {
    const logs: string[] = [];
    const h = new Harness({ enabled: false, claudeNative: true });
    retiringRoute(h);
    const sensor = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: false, claudeNative: true },
      ledger: h.ledger, probe: h.probe, notifications: h.notifications, wake: h.wakePort(), slotReArm: h.reArmPort(),
      silasHosted: () => true, now: () => h.now, log: (_level, msg) => logs.push(msg),
    });
    // A resolve that does nothing (bounded, so an unbounded loop fails fast).
    let resolves = 0;
    vi.spyOn(h.ledger, 'resolveNotificationById').mockImplementation((id) => {
      resolves += 1;
      if (resolves > 10) throw new Error('resolve loop did not stop');
      return h.ledger.getNotification(id);
    });
    sensor.handBackDisabledWaits();
    expect(resolves).toBe(1); // the seen-set ends the loop at the first repeat
    expect(logs).toContain('retiring a handed-back route failed');
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(2);
    // The next boot — a fresh sensor over the same ledger, resolves working
    // again — finishes the retirement.
    vi.restoreAllMocks();
    new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: false, claudeNative: true },
      ledger: h.ledger, probe: h.probe, notifications: h.notifications, wake: h.wakePort(), slotReArm: h.reArmPort(),
      silasHosted: () => true, now: () => h.now,
    }).handBackDisabledWaits();
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(0);
    expect(h.ledger.findNotificationByKind('provider.waiting.legacy-route', 'active')).toBeNull();
    expect(h.ledger.getNotification('watch-neighbor')).toMatchObject({ resolvedAt: null });
  });

  it('one failing hand-back never stalls the boot hand-back for the rest', async () => {
    const h = new Harness();
    const { recovered, waiting } = await glmDebt(h);
    const { sensor } = surfacingClaudeOnly(h);
    const original = h.ledger.setProviderWaitStatus.bind(h.ledger);
    vi.spyOn(h.ledger, 'setProviderWaitStatus').mockImplementation((id, status, payload) => {
      if (id === waiting.id) throw new Error('ledger write failed');
      return original(id, status, payload);
    });
    expect(sensor.handBackAtBoot()).toBe(1);
    expect(h.ledger.getProviderWait(recovered.id)?.status).toBe('cancelled');
    expect(h.ledger.getProviderWait(waiting.id)?.status).toBe('waiting'); // kept for the next boot
  });

  it('enabled = true never overrides claude_native = false: no Claude wait and no keychain read', async () => {
    let keychainReads = 0;
    const counted: NativeCommandPort = { findGenericPassword: (input) => { keychainReads += 1; return keychain.findGenericPassword(input); } };
    const h = new Harness({ enabled: true, claudeNative: false }, readers(false, counted));
    h.makeJob('job-1');
    h.makeJob('job-2');
    expect(h.sensor.enabledFor('anthropic-claude-native')).toBe(false);
    expect(h.sensor.enabledFor('zai-coding-cn')).toBe(true);
    expect(await h.establishMinionWait(claudeWall)).toBeNull();
    expect(keychainReads).toBe(0);
    // GLM still recovers under its own switch.
    expect(await h.establishMinionWait({ agentId: 'agent-minion-2', jobId: 'job-2', sessionFile: '/tmp/minion-2.jsonl',
      incidentId: 'supervision.provider-wall.agent-minion-2.quota_wall' })).not.toBeNull();
  });

  it('Claude waits left by the defaults are never read or re-woken once claude_native = false, even with enabled = true', async () => {
    const reads: string[] = [];
    const usage = JSON.stringify({ windows: {
      five_hour: { utilization: 0.2, resetsAtUtc: '2026-09-28T15:40:00Z' },
      seven_day: { utilization: 0.1, resetsAtUtc: '2026-09-29T19:00:00Z' },
    } });
    const fetch: MetadataFetchPort = { get: ({ url }) => { reads.push(url); return Promise.resolve({ status: 200, body: usage }); } };
    const h = new Harness({ enabled: false, claudeNative: true, glmGenerationFallback: false }, readers(false, keychain, fetch));
    h.probe.resolveRouteImpl = () => Promise.resolve(null);
    h.makeJob('job-1');
    h.makeJob('job-2');
    const recovered = await h.establishMinionWait(claudeWall);
    h.advance(Math.max(0, Date.parse(h.ledger.getProviderRoute(recovered!.routeKey)!.nextCheckAt) - h.now) + 1);
    await h.sensor.tick();
    expect(h.ledger.getProviderWait(recovered!.id)?.status).toBe('recovered-pending');
    const waiting = await h.establishMinionWait({ ...claudeWall, agentId: 'agent-minion-2', jobId: 'job-2',
      sessionFile: '/tmp/minion-2.jsonl', incidentId: 'supervision.provider-wall.agent-minion-2.quota_wall' });
    expect(waiting?.status).toBe('waiting');
    const readsBefore = reads.length;
    const wakes = h.wakes.length;
    // The owner opts Claude out (and arms GLM/Codex) across a restart.
    const off = new ProviderRecoverySensor({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, enabled: true, claudeNative: false },
      ledger: h.ledger, probe: h.probe, notifications: h.notifications, wake: h.wakePort(), slotReArm: h.reArmPort(),
      silasHosted: () => true, metadataReaders: readers(false, keychain, fetch), now: () => h.now + 3_600_000,
    });
    await off.tick();
    expect(reads).toHaveLength(readsBefore);
    expect(h.probe.calls).toEqual([]);
    expect(h.wakes).toHaveLength(wakes);
    expect(h.ledger.getProviderWait(waiting!.id)?.status).toBe('waiting');
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(1);
    expect(off.handBackAtBoot()).toBe(2);
    expect(await off.reconcileAtBoot()).toEqual({ rewoken: 0 });
    expect(h.wakes).toHaveLength(wakes);
    expect(reads).toHaveLength(readsBefore);
    expect(h.ledger.getProviderWait(recovered!.id)?.status).toBe('cancelled');
    expect(h.ledger.getProviderWait(waiting!.id)?.status).toBe('cancelled');
    expect(h.ledger.findNotificationByKind(`provider-recovery.recovery-off.${waiting!.id}`, 'unacked')?.detail)
      .toContain('[provider_recovery] claude_native = false');
  });

  it('a Claude wait under the shipped defaults reads claude.ai usage and recovers the lane', async () => {
    const usage = JSON.stringify({ windows: {
      five_hour: { utilization: 0.2, resetsAtUtc: '2026-09-28T15:40:00Z' },
      seven_day: { utilization: 0.1, resetsAtUtc: '2026-09-29T19:00:00Z' },
    } });
    const reads: string[] = [];
    const h = new Harness({ enabled: false, claudeNative: true, glmGenerationFallback: false }, readers(false, keychain, {
      get: ({ url }) => { reads.push(url); return Promise.resolve({ status: 200, body: usage }); },
    }));
    h.probe.resolveRouteImpl = () => Promise.resolve(null);
    h.makeJob('job-1');
    const wait = await h.establishMinionWait(claudeWall);
    expect(wait?.endpoint).toBe(CLAUDE_METADATA_ENDPOINT);
    h.advance(Math.max(0, Date.parse(h.ledger.getProviderRoute(wait!.routeKey)!.nextCheckAt) - h.now) + 1);
    await h.sensor.tick();
    expect(reads).toEqual([CLAUDE_METADATA_ENDPOINT]); // a usage read, never generation
    expect(h.probe.calls).toEqual([]);
    expect(h.ledger.getProviderWait(wait!.id)?.status).toBe('recovered-pending');
    expect(h.ledger.listPendingProviderRecoveries()).toHaveLength(1);
    expect(await h.sensor.reconcileAtBoot()).toEqual({ rewoken: 1 });
    expect(h.wakes.filter((wake) => wake.routeKey === wait!.routeKey).length).toBeGreaterThan(0);
  });

  it('route keys classify exactly and never throw: only a native-provider key is the claude_native route', () => {
    expect(isClaudeNativeRouteKey(providerRouteKey('anthropic-claude-native', 'claude-opus-5-5', 'fp'))).toBe(true);
    expect(isClaudeNativeRouteKey(providerRouteKey('zai-coding-plan', 'glm-5', 'fp'))).toBe(false);
    expect(isClaudeNativeRouteKey(providerRouteKey('anthropic-claude-native-x', 'm', 'fp'))).toBe(false);
    expect(isClaudeNativeRouteKey('no-provider-segment')).toBe(false);
    expect(isClaudeNativeRouteKey('anthropic-claude-native')).toBe(false);
  });

  it('API-key/override and missing-keychain contexts resolve no native route — owner control preserved', async () => {
    for (const reader of [readers(true), readers(false, { findGenericPassword: () => Promise.resolve(null) })]) {
      const h = new Harness({}, reader);
      h.probe.resolveRouteImpl = () => Promise.resolve(null);
      h.makeJob('job-1');
      expect(await h.establishMinionWait(claudeWall)).toBeNull();
    }
  });

  /** The usage body the endpoint serves today (#610): its keys as read on
   * 2026-12-10 (key names only), synthetic values. */
  const liveUsage = (sevenDayPercent: number): string => {
    const window = { utilization: sevenDayPercent, utilization_precise: sevenDayPercent, resets_at: '2026-10-05T19:00:00Z',
      limit_dollars: null, used_dollars: null, remaining_dollars: null, locked_reason: null };
    return JSON.stringify({
      five_hour: null, seven_day: window, seven_day_oauth_apps: null, seven_day_opus: null, seven_day_sonnet: null,
      seven_day_cowork: null, seven_day_omelette: null, tangelo: null, iguana_necktie: null, cedar_ember: null, usage_scopes: null,
      extra_usage: { is_enabled: false, monthly_limit: null, used_credits: null, utilization: null, user_disabled: false },
      limits: [{ kind: 'fixture', group: 'fixture', percent: sevenDayPercent, severity: 'fixture', resets_at: '2026-10-05T19:00:00Z',
        scope: null, is_active: true, percent_precise: sevenDayPercent }],
      meter: { show_from: 50, warning: 75, critical: 90 },
      spend: { used: { amount_minor: 0, currency: 'USD', exponent: 2 }, limit: null },
    });
  };

  it('a Claude wait reads the usage body the endpoint serves today: held at the cap, recovered when the window reopens (#610)', async () => {
    const bodies = [liveUsage(100), liveUsage(3)];
    const reads: string[] = [];
    const h = new Harness({ enabled: false, claudeNative: true, glmGenerationFallback: false }, readers(false, keychain, {
      get: ({ url }) => { reads.push(url); return Promise.resolve({ status: 200, body: bodies.shift()! }); },
    }));
    h.probe.resolveRouteImpl = () => Promise.resolve(null);
    h.makeJob('job-1');
    const wait = await h.establishMinionWait(claudeWall);
    const due = () => h.advance(Math.max(0, Date.parse(h.ledger.getProviderRoute(wait!.routeKey)!.nextCheckAt) - h.now) + 1);
    due();
    await h.sensor.tick();
    expect(h.ledger.getProviderRoute(wait!.routeKey)?.lastResult).toBe('still-limited');
    expect(h.ledger.getProviderWait(wait!.id)?.status).toBe('waiting');
    due();
    await h.sensor.tick();
    expect(reads).toEqual([CLAUDE_METADATA_ENDPOINT, CLAUDE_METADATA_ENDPOINT]);
    expect(h.probe.calls).toEqual([]); // usage reads, never generation
    expect(h.ledger.getProviderWait(wait!.id)?.status).toBe('recovered-pending');
    const recovered = h.ledger.listEvents({ limit: 50 }).find((event) =>
      event.kind === 'provider.probe-result' && (event.payload as Record<string, unknown>)['result'] === 'recovered');
    expect((recovered?.payload as Record<string, unknown>)['evidence']).toMatchObject({ adapter: 'claude-oauth-usage', contract: 'root-windows' });
    expect(h.ledger.listEvents({ limit: 50 }).some((event) => event.kind === 'provider.restored')).toBe(true);
  });

  it('a usage body of no supported shape holds the wait and records its key names on the probe-result event and the log — never a value (#610)', async () => {
    const unknownBody = JSON.stringify({
      quota: { remaining_pct: 0.375, resets: '2026-10-05T19:00:00Z', holder: 'fixture-person@example.invalid' },
      account_id: 'acct-secret-4f2a',
      'fixture-person@example.invalid': { tier: 'secret-tier' },
    });
    const logs: { msg: string; fields?: Record<string, unknown> }[] = [];
    const composed = composeMetadataReaders({
      config: { ...DEFAULT_PROVIDER_RECOVERY_CONFIG, probeTimeoutMs: 30_000 },
      fetch: { get: () => Promise.resolve({ status: 200, body: unknownBody }) },
      claude: { command: keychain, context: () => ({ overridesPresent: false }), account: () => 'fixture-user' },
      log: (_level, msg, fields) => logs.push({ msg, ...(fields !== undefined ? { fields } : {}) }),
    });
    const h = new Harness({ enabled: false, claudeNative: true, glmGenerationFallback: false }, composed);
    h.probe.resolveRouteImpl = () => Promise.resolve(null);
    h.makeJob('job-1');
    const wait = await h.establishMinionWait(claudeWall);
    h.advance(Math.max(0, Date.parse(h.ledger.getProviderRoute(wait!.routeKey)!.nextCheckAt) - h.now) + 1);
    await h.sensor.tick();
    expect(h.ledger.getProviderWait(wait!.id)?.status).toBe('waiting');
    const failed = h.ledger.listEvents({ limit: 50 }).find((event) =>
      event.kind === 'provider.probe-result' && (event.payload as Record<string, unknown>)['result'] === 'probe-failed');
    expect(failed?.payload).toMatchObject({
      reason: 'owner-controlled (unsupported-contract) — hold preserved',
      diagnostic: {
        mismatch: 'neither a `windows` object (traced shape) nor a root `seven_day` window (2026-12 shape)',
        body_shape: ['<root>: object', 'quota: object', 'quota.remaining_pct: number', 'quota.resets: string', 'quota.holder: string',
          'account_id: string', '<key>: object', '<key>.tier: string'],
      },
    });
    const logged = logs.find((entry) => entry.msg.includes('fits no supported contract'));
    expect(logged?.fields).toMatchObject({ provider: 'anthropic-claude-native', body_shape: expect.arrayContaining(['quota.resets: string']) });
    const recorded = JSON.stringify([h.ledger.listEvents({ limit: 200 }), logs]);
    for (const value of ['0.375', '2026-10-05', 'fixture-person', 'example.invalid', 'acct-secret', 'secret-tier', 'claude-access-token']) {
      expect(recorded).not.toContain(value);
    }
  });
});

describe('#610 — a slot wait outlived by a later healthy session of its slot settles', () => {
  const silasWall = (agentId: string): ProviderWallObservation => ({
    agentId,
    role: 'silas',
    slotId: 'silas-ops',
    jobId: null,
    sessionFile: `/tmp/${agentId}.jsonl`,
    failureClass: 'quota_wall',
    provider: 'zai-coding-cn',
    model: 'glm-5.3',
    errorMessage: '429: {"error":{"code":"1302"}}',
    typed: { origin: 'provider-message', status: 429, bodyCode: '1302' },
    incidentId: `supervision.provider-wall.${agentId}.quota_wall`,
    continuation: { promptText: 'run the sweep', promptOwner: 'silas-driver', hadOpenTurn: true },
  });
  /** One turn as the board records it: streaming, then idle. */
  const turn = (h: Harness, agentId: string): void => {
    h.ledger.setAgentState(agentId, 'streaming');
    h.ledger.setAgentState(agentId, 'idle');
  };

  it('superseded with the outliving session recorded, its stop alert resolved — nothing resumed, re-armed, woken or replayed', async () => {
    const h = new Harness();
    h.ledger.registerAgent({ id: 'agent-silas-old', role: 'silas' });
    const wait = await establishProviderWait(h.sensor, silasWall('agent-silas-old'));
    const stop = h.notifications.postIncident({ kind: 'supervision.provider-wall.agent-silas-old.quota_wall', routing: 'action-required',
      severity: 'error', title: 'Agent agent-silas-old stopped: quota wall', agentId: 'agent-silas-old', dedupe: 'unacked' });
    h.ledger.setProviderWaitIncident(wait!.id, stop.id);
    h.ledger.setAgentState('agent-silas-old', 'disposed');
    // A later session of the slot whose turn ended in a provider error
    // (idle, then error) has not outlived it: the wait stays and is read.
    h.ledger.registerAgent({ id: 'agent-silas-new', role: 'silas' });
    turn(h, 'agent-silas-new');
    h.ledger.setAgentState('agent-silas-new', 'error', 'fixture provider wall');
    await h.sensor.tick();
    expect(h.ledger.getProviderWait(wait!.id)?.status).toBe('waiting');
    expect(h.probe.calls).toHaveLength(1);
    // Its next turn completes without an error: the slot runs again.
    turn(h, 'agent-silas-new');
    await h.sensor.tick();
    expect(h.ledger.getProviderWait(wait!.id)?.status).toBe('superseded');
    const settled = h.ledger.listEvents({ limit: 100 }).find((event) => event.kind === 'provider.wait-status' &&
      (event.payload as Record<string, unknown>)['id'] === wait!.id);
    expect(settled?.payload).toEqual({ id: wait!.id, from: 'waiting', to: 'superseded', why: 'outlived', outlived_by: 'agent-silas-new' });
    // The stop is freed and its alert resolved by the wait's own lifecycle.
    expect(h.ledger.openProviderWaitForAgent('agent-silas-old')).toBeNull();
    expect(h.ledger.getNotification(stop.id)?.resolvedAt).not.toBeNull();
    // Nothing resumed, re-armed, woken or replayed, and no further read.
    expect(h.probe.calls).toHaveLength(1);
    expect(h.reArms).toEqual([]);
    expect(h.wakes).toEqual([]);
    expect(h.ledger.listPendingProviderRecoveries()).toEqual([]);
    expect(h.ledger.listEvents({ limit: 100 }).some((event) => event.kind === 'provider.restored')).toBe(false);
  });

  it('never by a session that predates the waiter, a turn before the wait opened, another role, or while the waiter is not disposed', async () => {
    const h = new Harness();
    h.makeJob('job-1');
    h.ledger.registerAgent({ id: 'agent-silas-early', role: 'silas' }); // predates the waiter
    h.ledger.registerAgent({ id: 'agent-silas-old', role: 'silas' }); // the waiter
    h.ledger.registerAgent({ id: 'agent-silas-pre', role: 'silas' }); // later, but its turn predates the wait
    turn(h, 'agent-silas-pre');
    const wait = await establishProviderWait(h.sensor, silasWall('agent-silas-old'));
    h.ledger.registerAgent({ id: 'agent-minion-1', role: 'minion', jobId: 'job-1' }); // another role
    turn(h, 'agent-silas-early');
    turn(h, 'agent-minion-1');
    h.ledger.setAgentState('agent-silas-old', 'error', 'fixture provider wall');
    h.ledger.registerAgent({ id: 'agent-silas-new', role: 'silas' });
    turn(h, 'agent-silas-new');
    // A later healthy session exists, but the waiter is not disposed.
    await h.sensor.tick();
    expect(h.ledger.getProviderWait(wait!.id)?.status).toBe('waiting');
    // Disposed: the wait settles, and only the later session of the slot
    // whose turn came after the wait counts — every other session above
    // was registered before it, so any of them counting would be named.
    h.ledger.setAgentState('agent-silas-old', 'disposed');
    await h.sensor.tick();
    const settled = h.ledger.listEvents({ limit: 100 }).find((event) => event.kind === 'provider.wait-status' &&
      (event.payload as Record<string, unknown>)['id'] === wait!.id);
    expect(settled?.payload).toMatchObject({ to: 'superseded', why: 'outlived', outlived_by: 'agent-silas-new' });
  });
});
