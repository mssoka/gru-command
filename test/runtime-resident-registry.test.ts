import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, type Role, type RuntimeId } from '../src/config.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { Supervisor } from '../src/supervision/supervisor.js';
import { RuntimeRegistry } from '../src/runtime/registry.js';
import { observeDisposalSettlement } from '../src/runtime/disposal-observation.js';
import { withFallbacks } from '../src/runtime/fallbacks.js';
import { stageSpawnRegistration } from '../src/runtime/spawn-registration.js';
import { QuarantinedPublicationError, WorkerDisposalInProgressError } from '../src/runtime/worker-errors.js';
import type { AgentHandle, AgentRuntime, RuntimeEvent, RuntimeEventListener, SpawnOptions } from '../src/runtime/types.js';
import type { SessionStore } from '../src/sessions/store.js';

const caps = { streaming: false, steer: 'queued' as const, resume: 'file' as const, images: false, thinking: false, thinkingLevelControl: false, followUp: false };

function harness(capacity: number, shouldFail?: (role: Role) => boolean, closeSettleMs?: number) {
  const dir = mkdtempSync(join(tmpdir(), 'gru-resident-'));
  const config = { ...loadConfig({ GRU_COMMAND_HOME: dir }), concurrency: { maxWorkers: capacity } };
  let next = 0;
  let live = 0;
  let peak = 0;
  /** Optional hold for verdict-bearing prompts (pending-work assertions). */
  let verdictHold: Promise<void> | null = null;
  const controllers = new Map<string, { active: boolean; disposed: boolean; evidence: 'ceased' | 'unknown' }>();
  const events = new Map<string, (event: RuntimeEvent) => void>();
  const made: Array<{ id: string; adapter: string; resumeFile?: string }> = [];
  const adapter = (id: RuntimeId): AgentRuntime => ({
    id, capabilities: caps, health: () => ({ state: 'ok' }), dispose: async () => {},
    spawn: async (role: Role, opts: SpawnOptions = {}): Promise<AgentHandle> => {
      if (shouldFail?.(role) === true) throw new Error('fake adapter refused spawn');
      const agentId = `worker-${++next}`;
      const activity = { active: false, disposed: false, evidence: 'unknown' as 'ceased' | 'unknown' };
      controllers.set(agentId, activity);
      made.push({ id: agentId, adapter: id, ...(opts.resumeFile === undefined ? {} : { resumeFile: opts.resumeFile }) });
      live += 1;
      peak = Math.max(peak, live);
      const listeners = new Set<RuntimeEventListener>();
      const emit = (event: RuntimeEvent) => { for (const listener of listeners) listener(event); };
      events.set(agentId, emit);
      return {
        id: agentId, role, sessionFile: `${dir}/${agentId}.jsonl`, capabilities: caps,
        health: () => ({ state: activity.disposed ? 'disposed' : 'idle', lastActivity: null, sessionFile: `${dir}/${agentId}.jsonl` }),
        // Adapter-owned cessation evidence (Option A): this fixture attests
        // 'ceased' only when its own disposal completed. Tests may leave it
        // 'unknown' (or point at a throwing method) to model the new timeout.
        cessationEvidence: () => activity.evidence,
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        prompt: async () => {}, steer: async () => {}, followUp: async () => {},
        promptWithVerdict: async () => {
          if (verdictHold !== null) await verdictHold;
          return { ok: true, error: null };
        },
        hasLiveProcess: () => false, isCompacting: () => false,
        dispose: async () => {
          if (activity.disposed) return;
          activity.disposed = true;
          activity.evidence = 'ceased';
          live -= 1;
          emit({ type: 'state', state: 'disposed' });
          emit({ type: 'cessation_evidence', evidence: 'ceased' });
        },
      };
    },
  });
  const pi = adapter('pi');
  const claude = adapter('claude-code');
  class TestRegistry extends RuntimeRegistry {
    override runtimeIdFor(role: Role): RuntimeId { return role === 'perkins' ? 'claude-code' : 'pi'; }
    override runtimeFor(id: RuntimeId): AgentRuntime { return id === 'pi' ? pi : claude; }
  }
  const registry = new TestRegistry({
    config, store: {} as SessionStore,
    canReclaim: (id) => controllers.get(id)?.active === false,
    ...(closeSettleMs === undefined ? {} : { closeSettleMs }),
  });
  return { registry, controllers, events, config, dir, made, setVerdictHold: (hold: Promise<void> | null) => { verdictHold = hold; }, get peak() { return peak; }, get live() { return live; }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

async function tick() { await new Promise<void>((resolve) => setImmediate(resolve)); }

describe('registry resident boundary across adapters', () => {
  it('refuses to evict a display-idle minion with supervisor.openTurn=true, then admits after turn end', async () => {
    const h = harness(1);
    const db = new LedgerDb(h.dir);
    const bus = new EventBus();
    const ledger = new LedgerApi(db.handle, { bus });
    const notifications = new NotificationCenter({ ledger, bus });
    const supervisor = new Supervisor({ registry: h.registry, config: h.config.supervision, ledger, notifications });
    h.registry.setReclaimProbe((id) => {
      const view = supervisor.viewFor(id);
      return view !== null && view.state === 'watching' && !view.openTurn &&
        view.openControl === false && view.openToolCalls === 0;
    });
    try {
      const old = await h.registry.spawn('minion');
      await old.prompt('previous turn');
      h.events.get(old.id)!({ type: 'turn_start' });
      expect(old.health().state).toBe('idle');
      expect(supervisor.viewFor(old.id)?.openTurn).toBe(true);
      const waiting = h.registry.spawn('minion');
      await tick();
      expect(h.registry.getHandle(old.id)).toBe(old);
      expect(h.registry.residents.queued).toBe(1);
      h.events.get(old.id)!({ type: 'turn_end' });
      const next = await waiting;
      expect(h.registry.getHandle(old.id)).toBeNull();
      await next.dispose();
    } finally { supervisor.dispose(); db.close(); h.cleanup(); }
  });

  it('never reclaims a new handle before its owner has completed a first prompt', async () => {
    const h = harness(1);
    try {
      const newMinion = await h.registry.spawn('minion');
      const queued = h.registry.spawn('minion');
      await tick();
      expect(h.registry.getHandle(newMinion.id)).toBe(newMinion);
      expect(h.registry.residents.queued).toBe(1);
      await newMinion.prompt('first turn');
      const admitted = await queued;
      expect(h.registry.getHandle(newMinion.id)).toBeNull();
      await admitted.dispose();
    } finally { h.cleanup(); }
  });

  it('revokes lookup eligibility for a quarantined handle until disposal (GH-280) #contract:stale-spawn-quarantine:neutral', async () => {
    const h = harness(2);
    try {
      const minion = await h.registry.spawn('minion');
      expect(h.registry.getHandle(minion.id)).toBe(minion);
      // A supervisor-refused producer must be invisible to every dispatch
      // lookup the moment it is quarantined — even while it is still live
      // because its cleanup has not settled.
      h.registry.quarantineHandle(minion);
      expect(h.registry.getHandle(minion.id)).toBeNull();
      await minion.dispose();
      expect(h.registry.getHandle(minion.id)).toBeNull();
    } finally { h.cleanup(); }
  });

  it('decorates promptWithVerdict with first-prompt reclaim and the disposal fence (r6 architecture)', async () => {
    const h = harness(1);
    try {
      const newMinion = await h.registry.spawn('minion');
      // The optional per-turn verdict surface is wrapped by the residency
      // decorator: no bypass of pending/reclaim accounting.
      expect(typeof newMinion.promptWithVerdict).toBe('function');
      const queued = h.registry.spawn('minion');
      await tick();
      expect(h.registry.getHandle(newMinion.id)).toBe(newMinion);
      expect(h.registry.residents.queued).toBe(1);
      // Pending work: an IN-FLIGHT verdict prompt charges the resident and
      // blocks reclaim until it settles.
      let release!: () => void;
      h.setVerdictHold(new Promise<void>((resolve) => { release = resolve; }));
      const pending = newMinion.promptWithVerdict!('first turn');
      for (let i = 0; i < 3; i += 1) await tick();
      expect(h.registry.getHandle(newMinion.id)).toBe(newMinion);
      expect(h.registry.residents.queued).toBe(1);
      release();
      h.setVerdictHold(null);
      // A verdict-carrying prompt is a REAL first prompt: settling it makes
      // the handle reclaimable exactly like prompt() does.
      await expect(pending).resolves.toEqual({ ok: true, error: null });
      const admitted = await queued;
      expect(h.registry.getHandle(newMinion.id)).toBeNull();
      // The same disposal fence guards late verdict prompts.
      await admitted.dispose();
      await expect(newMinion.promptWithVerdict!('late')).rejects.toThrow(WorkerDisposalInProgressError);
    } finally { h.cleanup(); }
  });

  it('releases a failed spawn exactly once and never starts a cancelled queued spawn', async () => {
    let fail = true;
    const h = harness(2, () => { const result = fail; fail = false; return result; });
    try {
      await expect(h.registry.spawn('minion')).rejects.toThrow(/refused spawn/);
      expect(h.registry.residents.occupied).toBe(0);
      const first = await h.registry.spawn('minion');
      const second = await h.registry.spawn('minion');
      h.controllers.get(first.id)!.active = true;
      h.controllers.get(second.id)!.active = true;
      const controller = new AbortController();
      const blocked = h.registry.spawn('minion', { signal: controller.signal });
      controller.abort();
      await expect(blocked).rejects.toThrow(/cancelled/);
      expect(h.made).toHaveLength(2);
      expect(h.registry.residents.occupied).toBe(2);
      await first.dispose(); await second.dispose();
      expect(h.registry.residents.occupied).toBe(0);
    } finally { h.cleanup(); }
  });

  it('takes a place only when one is free and nobody waits for one, and a place so taken carries a session as a reserved one does (#693)', async () => {
    const h = harness(2);
    try {
      // Free: taken, and spawned on, then given back once by its session.
      const place = h.registry.tryReserveResident();
      expect([place === null, h.registry.residents.occupied]).toEqual([false, 1]);
      const reader = await h.registry.spawnWithResident('margo', {}, place!);
      place!();
      expect(h.registry.residents.occupied).toBe(1);
      // Full: null, and nothing is charged.
      const other = h.registry.tryReserveResident();
      expect([other === null, h.registry.tryReserveResident(), h.registry.residents.occupied]).toEqual([false, null, 2]);
      // Someone waits for a place: one freed goes to them, not to a try.
      const waiting = h.registry.reserveResident();
      await tick();
      other!();
      const theirs = await waiting;
      expect([h.registry.tryReserveResident(), h.registry.residents.occupied]).toEqual([null, 2]);
      theirs();
      await reader.dispose();
      expect(h.registry.residents.occupied).toBe(0);
    } finally { h.cleanup(); }
  });

  it('holds the queued review lead and child atomically while later minion arrivals wait', async () => {
    const h = harness(4);
    try {
      const minions = await Promise.all(Array.from({ length: 4 }, () => h.registry.spawn('minion')));
      for (const minion of minions) { await minion.prompt('previous turn'); h.controllers.get(minion.id)!.active = true; }
      const reservation = h.registry.reserveReviewRound();
      const fifth = h.registry.spawn('minion');
      await tick();
      expect(h.registry.residents.queued).toBe(2);
      expect(h.peak).toBe(4);
      await minions[0]!.dispose();
      await tick();
      expect(h.registry.residents.queued).toBe(2);
      await minions[1]!.dispose();
      const round = await reservation;
      const lead = await round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } });
      const batch = round.beginChildren(2);
      expect(batch.concurrency).toBe(1); // two implementers still resident
      const child = await round.spawn({ isolatedReview: { systemPrompt: 'child', tools: [] } });
      expect(h.peak).toBe(4);
      expect(h.made.at(-1)?.adapter).toBe('claude-code');
      await child.dispose();
      batch.finish();
      await lead.dispose();
      await round.close();
      const worker = await fifth;
      await worker.dispose();
      for (const minion of minions.slice(2)) await minion.dispose();
      expect(h.live).toBe(0);
      expect(h.peak).toBe(4);
    } finally { h.cleanup(); }
  });

  it('runs two children beside one implementer at 4/2, but only serial children at 2/1', async () => {
    for (const cap of [4, 2]) {
      const h = harness(cap);
      try {
        const implementer = await h.registry.spawn('minion');
        await implementer.prompt('previous turn');
        const roundPromise = h.registry.reserveReviewRound();
        if (cap === 2) await implementer.dispose();
        const round = await roundPromise;
        const lead = await round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } });
        const batch = round.beginChildren(cap === 4 ? 2 : 1);
        expect(batch.concurrency).toBe(cap === 4 ? 2 : 1);
        const children = await Promise.all(Array.from({ length: batch.concurrency }, () =>
          round.spawn({ isolatedReview: { systemPrompt: 'lens', tools: [] } }),
        ));
        expect(h.peak).toBeLessThanOrEqual(cap);
        await Promise.all(children.map((child) => child.dispose()));
        batch.finish();
        const nextBatch = round.beginChildren(1);
        const nextLens = await round.spawn({ isolatedReview: { systemPrompt: 'next lens', tools: [] } });
        await nextLens.dispose();
        nextBatch.finish();
        await lead.dispose();
        await round.close();
        await implementer.dispose();
        expect(h.live).toBe(0);
      } finally { h.cleanup(); }
    }
  });

  it('notices newly idle workers after a queued round, without requiring another arrival', async () => {
    const h = harness(2);
    try {
      const first = await h.registry.spawn('minion');
      const second = await h.registry.spawn('minion');
      await first.prompt('previous turn'); await second.prompt('previous turn');
      h.controllers.get(first.id)!.active = true;
      h.controllers.get(second.id)!.active = true;
      const review = h.registry.reserveReviewRound();
      h.controllers.get(first.id)!.active = false;
      h.registry.residents.changed();
      await tick();
      expect(h.registry.getHandle(first.id)).toBeNull();
      expect(h.registry.residents.queued).toBe(1);
      h.controllers.get(second.id)!.active = false;
      h.registry.residents.changed();
      const round = await review;
      await round.close();
      expect(h.live).toBe(0);
    } finally { h.cleanup(); }
  });

  it('protects an observed idle label with active supervisor work and preserves a released session file for resume', async () => {
    const h = harness(2);
    try {
      const old = await h.registry.spawn('minion');
      const young = await h.registry.spawn('minion');
      await old.prompt('previous turn'); await young.prompt('previous turn');
      h.controllers.get(old.id)!.active = true;
      const queued = h.registry.spawn('minion');
      const admitted = await queued;
      expect(h.registry.getHandle(old.id)).toBe(old);
      expect(h.registry.getHandle(young.id)).toBeNull();
      expect(h.peak).toBe(2);
      await old.dispose();
      const resumed = await h.registry.spawn('minion', { resumeFile: young.sessionFile! });
      expect(h.made.at(-1)?.resumeFile).toBe(young.sessionFile);
      await admitted.dispose(); await resumed.dispose();
    } finally { h.cleanup(); }
  });

  it('never charges Gru, Silas, Bob or Margo to the resident pool, even at full saturation', async () => {
    const h = harness(2);
    try {
      const busyA = await h.registry.spawn('minion');
      const busyB = await h.registry.spawn('minion');
      await busyA.prompt('turn'); await busyB.prompt('turn');
      h.controllers.get(busyA.id)!.active = true;
      h.controllers.get(busyB.id)!.active = true;
      expect(h.registry.residents.occupied).toBe(2);
      expect(h.registry.residents.queued).toBe(0);
      // Core sessions resolve immediately at saturation: no permit charge,
      // no queue wait, and no idle worker is reclaimed to make room.
      const gru = await h.registry.spawn('gru');
      const silas = await h.registry.spawn('silas');
      const bob = await h.registry.spawn('bob');
      // The planner answers the owner: she never waits behind the workers.
      const margo = await h.registry.spawn('margo');
      expect(h.registry.residents.occupied).toBe(2);
      expect(h.registry.residents.queued).toBe(0);
      expect(h.registry.getHandle(busyA.id)).toBe(busyA);
      expect(h.registry.getHandle(busyB.id)).toBe(busyB);
      // A queued minion still waits behind the saturated pool — the
      // exemption covers core roles only.
      const queued = h.registry.spawn('minion');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.registry.residents.queued).toBe(1);
      h.controllers.get(busyA.id)!.active = false;
      h.registry.residents.changed();
      await new Promise<void>((resolve) => setImmediate(resolve));
      const admitted = await queued;
      expect(h.registry.getHandle(busyA.id)).toBeNull();
      await Promise.all([gru.dispose(), silas.dispose(), bob.dispose(), margo.dispose(), admitted.dispose(), busyB.dispose()]);
    } finally { h.cleanup(); }
  });

  it('names the round misuse errors: duplicate lead, over-parallel child, overlapping batch', async () => {
    const h = harness(4);
    try {
      const round = await h.registry.reserveReviewRound();
      const leadOpts = { reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } };
      await round.spawn(leadOpts);
      await expect(round.spawn(leadOpts)).rejects.toThrow(/review reservation already has a lead/);
      // First child takes the pair's child slot; with no extras admitted, a
      // second concurrent child exceeds admitted parallelism.
      const first = await round.spawn({ isolatedReview: { systemPrompt: 'lens', tools: [] } });
      await expect(round.spawn({ isolatedReview: { systemPrompt: 'lens 2', tools: [] } }))
        .rejects.toThrow(/review child exceeded admitted parallelism/);
      // A new batch requires the previous child to have settled.
      await expect(() => round.beginChildren(2)).toThrow(/review child batch overlaps an active batch/);
      await first.dispose();
      const batch = round.beginChildren(2);
      expect(() => round.beginChildren(2)).toThrow(/review child batch overlaps an active batch/);
      batch.finish();
      await round.close();
    } finally { h.cleanup(); }
  });

  it('a failed review child spawn is delivered to its caller, never an unhandled rejection', async () => {
    let failPerkins = false;
    const h = harness(4, (role) => role === 'perkins' && failPerkins);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const round = await h.registry.reserveReviewRound();
      const lead = await round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } });
      const batch = round.beginChildren(1);
      failPerkins = true;
      await expect(round.spawn({ isolatedReview: { systemPrompt: 'lens', tools: [] } }))
        .rejects.toThrow(/refused spawn/);
      failPerkins = false;
      // Node reports an unobserved rejection after the microtask queue
      // drains; both ticks must see nothing.
      await tick();
      await tick();
      expect(unhandled).toEqual([]);
      // Graceful degradation: the failed child released its in-flight slot,
      // so the same round still admits the child it needs.
      const child = await round.spawn({ isolatedReview: { systemPrompt: 'lens', tools: [] } });
      await child.dispose();
      batch.finish();
      await lead.dispose();
      await round.close();
      expect(h.registry.residents.occupied).toBe(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
      h.cleanup();
    }
  });

  it('holds the pair for an unproven live handle at close, then releases exactly once on proven cessation', async () => {
    const h = harness(4);
    try {
      const round = await h.registry.reserveReviewRound();
      const lead = await round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } });
      await round.spawn({ isolatedReview: { systemPrompt: 'lens', tools: [] } });
      expect(h.registry.residents.occupied).toBe(2 + 0); // pair only (capacity 4)
      // The lead's dispose REJECTS while its health is still live: the pair
      // is NOT released — the live handle owns its backing count.
      h.events.get(lead.id)!({ type: 'state', state: 'idle' });
      Object.defineProperty(lead, 'dispose', { value: () => Promise.reject(new Error('lead disposal failed')), configurable: true });
      await expect(round.close()).rejects.toThrow(/owned capacity not proven ceased \(worker-1\); retained as cleanup debt/);
      expect(round.cleanupDebt()).toContain(lead.id);
      expect(h.registry.residents.occupied).toBe(2); // debt counted, cap intact
      // A queued implementer can never be admitted above the cap by the debt.
      const leadActivity = h.controllers.get(lead.id)!;
      h.controllers.clear();
      // Proven cessation is ADAPTER-OWNED (Option A, F60-P1): terminal health
      // alone is metadata, so the fixture supplies the explicit adapter
      // attestation a completed stop produces; reconcile then releases ONCE.
      leadActivity.disposed = true;
      leadActivity.evidence = 'ceased';
      round.reconcileCleanup();
      expect(round.cleanupDebt()).toHaveLength(0);
      expect(h.registry.residents.occupied).toBe(0);
      round.reconcileCleanup(); // idempotent: no double release
      expect(h.registry.residents.occupied).toBe(0);
    } finally { h.cleanup(); }
  });

  it('never-settling disposal hits the whole-close deadline and holds capacity as owned debt', async () => {
    const h = harness(2, undefined, 60);
    try {
      const round = await h.registry.reserveReviewRound();
      const lead = await round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } });
      Object.defineProperty(lead, 'dispose', { value: () => new Promise<void>(() => {}), configurable: true });
      await expect(round.close()).rejects.toThrow(/close settle window exceeded: capacity retained as owned cleanup debt/);
      expect(h.registry.residents.occupied).toBe(2);
      expect(round.cleanupDebt()).toContain(lead.id);
    } finally { h.cleanup(); }
  });

  it('releases the paired permits even when a round handle disposal fails at close', async () => {
    const h = harness(2);
    try {
      const round = await h.registry.reserveReviewRound();
      const lead = await round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } });
      await round.spawn({ isolatedReview: { systemPrompt: 'lens', tools: [] } });
      expect(h.registry.residents.occupied).toBe(2);
      // The lead's adapter refuses disposal; the round's paired permits must
      // still release — the failed handle keeps only what it truly holds.
      Object.defineProperty(lead, 'dispose', {
        value: () => Promise.reject(new Error('lead disposal failed')),
        configurable: true,
      });
      // The adapter refused the dispose CALL, but it attests the stop itself
      // completed (adapter-owned evidence, NOT health): the pair must release,
      // and the close still reports the disposal failure.
      h.controllers.get(lead.id)!.disposed = true;
      h.controllers.get(lead.id)!.evidence = 'ceased';
      await expect(round.close()).rejects.toThrow(/review reservation disposal failed/);
      // The pair is free again: a queued single worker is admitted at once.
      const admitted = h.registry.spawn('minion');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.registry.residents.queued).toBe(0);
      const handle = await Promise.race([admitted, new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('pair permit was not released')), 2_000))]);
      await handle.dispose();
    } finally { h.cleanup(); }
  });

  it('reclaims a truthful-probe handle on demand and exposes read-only residency snapshot facts', async () => {
    const h = harness(2);
    try {
      const first = await h.registry.spawn('minion');
      await first.prompt('previous turn');
      const second = await h.registry.spawn('minion');
      await second.prompt('previous turn');
      const snapshot = h.registry.residencySnapshot();
      expect(snapshot).toMatchObject({ capacity: 2, occupied: 2, queued: 0, reclaimFailures: 0 });
      expect(snapshot.handles.map((entry) => entry.agentId).sort()).toEqual([first.id, second.id].sort());
      // The snapshot is facts only: no admission record, no fan-out flag.
      expect(Object.keys(snapshot).sort()).toEqual(['capacity', 'handles', 'occupied', 'queued', 'reclaimFailures']);
      // Truthful probes (hasLiveProcess/isCompacting present and false) keep
      // the handle reclaimable; absent probes are ineligible by contract.
      h.controllers.get(first.id)!.active = false;
      const queued = h.registry.spawn('minion');
      await tick();
      expect(h.registry.getHandle(first.id)).toBeNull(); // reclaimed with truthful evidence
      const admitted = await queued;
      await admitted.dispose();
      await second.dispose();
    } finally { h.cleanup(); }
  });

  it('close settles late spawn success within the bound and releases exactly once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resident-close-late-'));
    const config = { ...loadConfig({ GRU_COMMAND_HOME: dir }), concurrency: { maxWorkers: 4 }, };
    const slow: AgentRuntime = {
      id: 'pi', capabilities: caps, health: () => ({ state: 'ok' }), dispose: async () => {},
      spawn: async (role: Role): Promise<AgentHandle> => {
        await new Promise<void>((resolve) => setTimeout(resolve, 5)); // late but inside the settle window
        return {
          id: 'late-child', role, sessionFile: `${dir}/late.jsonl`, capabilities: caps,
          health: () => ({ state: 'idle', lastActivity: null, sessionFile: `${dir}/late.jsonl` }),
          cessationEvidence: () => 'ceased',
          prompt: async () => {}, steer: async () => {}, followUp: async () => {},
          hasLiveProcess: () => false, isCompacting: () => false,
          subscribe: () => () => {}, dispose: async () => {},
        };
      },
    };
    class SlowRegistry extends RuntimeRegistry {
      override runtimeIdFor(): RuntimeId { return 'pi'; }
      override runtimeFor(): AgentRuntime { return slow; }
    }
    const registry = new SlowRegistry({ config, store: {} as SessionStore, closeSettleMs: 250 });
    try {
      const round = await registry.reserveReviewRound();
      const spawnPromise = round.spawn({ isolatedReview: { systemPrompt: 'lens', tools: [] } });
      void spawnPromise; // settles after close begins, within the window
      await round.close(); // no throw: late spawn settled inside the bound
      expect(registry.residents.occupied).toBe(0);
      await registry.dispose();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('close settle expiry fails CLOSED: capacity retained as cleanup debt, never released while a spawn may live', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resident-close-expiry-'));
    const config = { ...loadConfig({ GRU_COMMAND_HOME: dir }), concurrency: { maxWorkers: 2 }, };
    const never: AgentRuntime = {
      id: 'pi', capabilities: caps, health: () => ({ state: 'ok' }), dispose: async () => {},
      spawn: (): Promise<AgentHandle> => new Promise<AgentHandle>(() => {}), // never settles
    };
    class NeverRegistry extends RuntimeRegistry {
      override runtimeIdFor(): RuntimeId { return 'pi'; }
      override runtimeFor(): AgentRuntime { return never; }
    }
    const registry = new NeverRegistry({ config, store: {} as SessionStore, closeSettleMs: 10 });
    try {
      const round = await registry.reserveReviewRound();
      void round.spawn({ isolatedReview: { systemPrompt: 'lens', tools: [] } }).catch(() => {});
      await expect(round.close()).rejects.toThrow(/close settle window exceeded: capacity retained/);
      expect(registry.residents.occupied).toBe(2); // permits NOT released — truthful cleanup debt
      const again = round.close(); // repeated close is memoized: same failure, no double effect
      await expect(again).rejects.toThrow(/close settle window exceeded/);
      expect(registry.residents.occupied).toBe(2);
      await registry.dispose();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('treats missing, undefined-returning, throwing and alive probes as unknown (ineligible); only explicit false reclaims', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resident-probe-variants-'));
    const config = { ...loadConfig({ GRU_COMMAND_HOME: dir }), concurrency: { maxWorkers: 1 } };
    const caps2 = caps;
    const made: Array<{ id: string; probe: () => boolean | undefined; disposed: boolean; evidence: 'ceased' | 'unknown' }> = [];
    const listeners = new Map<string, (event: RuntimeEvent) => void>();
    const adapter: AgentRuntime = {
      id: 'pi', capabilities: caps2, health: () => ({ state: 'ok' }), dispose: async () => {},
      spawn: async (role: Role): Promise<AgentHandle> => {
        const id = `variant-${made.length + 1}`;
        made.push({ id, probe: () => undefined, disposed: false, evidence: 'unknown' });
        const entry = made.at(-1)!;
        return {
          id, role, sessionFile: null, capabilities: caps2,
          health: () => ({ state: entry.disposed ? 'disposed' : 'idle', lastActivity: null, sessionFile: null }),
          cessationEvidence: () => entry.evidence,
          prompt: async () => {}, steer: async () => {}, followUp: async () => {},
          // Deliberately malformed probe return (models "cannot tell"): the
          // runtime contract declares boolean, the reclaim contract must
          // treat anything but literal false as unknown.
          hasLiveProcess: () => entry.probe() as boolean,
          isCompacting: () => false,
          subscribe: (listener) => { listeners.set(id, listener); return () => { listeners.delete(id); }; },
          dispose: async () => { entry.disposed = true; entry.evidence = 'ceased'; listeners.get(id)?.({ type: 'state', state: 'disposed' }); },
        };
      },
    };
    class VariantRegistry extends RuntimeRegistry {
      override runtimeIdFor(): RuntimeId { return 'pi'; }
      override runtimeFor(): AgentRuntime { return adapter; }
    }
    const registry = new VariantRegistry({ config, store: {} as SessionStore, canReclaim: () => true });
    try {
      const missing = await registry.spawn('minion');
      await missing.prompt('turn');
      // A competing request is what forces the drain to consider reclaiming;
      // while probes are unknown/alive the slot must be kept.
      const queued = registry.spawn('minion');
      await tick();
      expect(registry.residents.queued).toBe(1);
      // Variant matrix on the SAME logical slot: undefined / throwing / alive all block reclaim.
      for (const variant of [() => undefined, () => { throw new Error('probe blew up'); }, () => true]) {
        made[0]!.probe = variant;
        registry.residents.changed();
        await tick();
        expect(registry.getHandle(missing.id)).toBe(missing); // never reclaimed on unknown/alive
        expect(registry.residents.queued).toBe(1);
      }
      made[0]!.probe = () => false; // explicit false = proof
      registry.residents.changed();
      await tick();
      expect(registry.getHandle(missing.id)).toBeNull(); // reclaimed only now
      const admitted = await queued;
      await admitted.dispose();
      void made; void listeners;
      await registry.dispose();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('OPEN-round child disposal never releases the pair; another implementer cannot borrow it', async () => {
    const h = harness(2);
    try {
      const round = await h.registry.reserveReviewRound();
      const lead = await round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } });
      const first = await round.spawn({ isolatedReview: { systemPrompt: 'lens', tools: [] } });
      expect(h.registry.residents.occupied).toBe(2);
      await first.dispose(); // child settles during an OPEN round
      await tick();
      expect(h.registry.residents.occupied).toBe(2); // pair STILL reserved for the live lead
      const queued = h.registry.spawn('minion');
      await tick();
      expect(h.registry.residents.queued).toBe(1);  // the pair cannot be borrowed
      await lead.dispose();
      await round.close();
      const admitted = await queued;
      await admitted.dispose();
      expect(h.registry.residents.occupied).toBe(0);
    } finally { h.cleanup(); }
  });

  it('a pending pair spawn stays counted through the close deadline; settling one member cannot release another', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resident-pending-counted-'));
    const config = { ...loadConfig({ GRU_COMMAND_HOME: dir }), concurrency: { maxWorkers: 2 } };
    const late = { release: null as (() => void) | null };
    const slow: AgentRuntime = {
      id: 'pi', capabilities: caps, health: () => ({ state: 'ok' }), dispose: async () => {},
      spawn: () => new Promise<AgentHandle>((resolve) => {
        late.release = () => resolve({
          id: 'late-pair', role: 'perkins', sessionFile: null, capabilities: caps,
          hasLiveProcess: () => false, isCompacting: () => false,
          cessationEvidence: () => 'ceased',
          health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }),
          prompt: async () => {}, steer: async () => {}, followUp: async () => {},
          subscribe: () => () => {}, dispose: async () => {},
        });
      }),
    };
    class SlowRegistry extends RuntimeRegistry {
      override runtimeIdFor(): RuntimeId { return 'pi'; }
      override runtimeFor(): AgentRuntime { return slow; }
    }
    const registry = new SlowRegistry({ config, store: {} as SessionStore, closeSettleMs: 40 });
    try {
      const round = await registry.reserveReviewRound();
      void round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } }).catch(() => {});
      await tick();
      await expect(round.close()).rejects.toThrow(/close settle window exceeded/);
      expect(registry.residents.occupied).toBe(2); // pending pair spawn stays counted
      late.release?.(); // LATE success AFTER deadline: owned cleanup, counted until proven
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
      round.reconcileCleanup();
      expect(registry.residents.occupied).toBe(0); // proven ceased (adapter evidence) releases ONCE
      round.reconcileCleanup();
      expect(registry.residents.occupied).toBe(0);
      await registry.dispose();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('a fulfilled dispose with MISSING adapter evidence does NOT release; explicit adapter cessation releases once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'resident-fulfilled-unknown-'));
    const config = { ...loadConfig({ GRU_COMMAND_HOME: dir }), concurrency: { maxWorkers: 2 } };
    const state = { live: 'unknown' as 'unknown' | 'false', disposed: false, evidence: 'unknown' as 'ceased' | 'unknown' };
    const handle: AgentHandle = {
      id: 'opaque', role: 'perkins', sessionFile: null, capabilities: caps,
      // Deliberately malformed probe return (models "cannot tell"): not
      // literal false, so it must never be read as proven cessation.
      hasLiveProcess: () => (state.live === 'false' ? false : undefined) as boolean,
      isCompacting: () => false,
      // Adapter-owned cessation evidence: starts UNKNOWN and is supplied
      // EXPLICITLY by the test — never derived from health or settlement.
      cessationEvidence: () => state.evidence,
      health: () => ({ state: state.disposed ? 'disposed' : 'idle', lastActivity: null, sessionFile: null }),
      prompt: async () => {}, steer: async () => {}, followUp: async () => {},
      // Fulfills WITHOUT proving cessation: the debt path, not a positive release.
      subscribe: () => () => {}, dispose: async () => { state.disposed = true; },
    };
    class OneRegistry extends RuntimeRegistry {
      override runtimeIdFor(): RuntimeId { return 'pi'; }
      override runtimeFor(): AgentRuntime { return { id: 'pi', capabilities: caps, health: () => ({ state: 'ok' }), dispose: async () => {}, spawn: async () => handle }; }
    }
    const registry = new OneRegistry({ config, store: {} as SessionStore, closeSettleMs: 250 });
    try {
      const round = await registry.reserveReviewRound();
      await round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } });
      await expect(round.close()).rejects.toThrow(/not proven ceased/); // dispose fulfilled, evidence UNKNOWN -> debt, reported
      expect(registry.residents.occupied).toBe(2); // unknown evidence retains capacity
      state.evidence = 'ceased'; // real later cessation: the ADAPTER attests 'ceased'
      round.reconcileCleanup();
      expect(registry.residents.occupied).toBe(0); // adapter evidence releases ONCE
      await registry.dispose();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it('multiple pair members and consumed extras all participate; the queued implementer never exceeds the cap', async () => {
    const h = harness(4);
    try {
      const implementer = await h.registry.spawn('minion');
      await implementer.prompt('previous turn');
      h.controllers.get(implementer.id)!.active = true; // genuinely busy: not reclaimable
      const round = await h.registry.reserveReviewRound();
      const lead = await round.spawn({ reviewLead: { systemPrompt: 'lead', tools: [], nativeTools: [] } });
      const batch = round.beginChildren(2);
      const first = await round.spawn({ isolatedReview: { systemPrompt: 'lens 1', tools: [] } });
      const extra = await round.spawn({ isolatedReview: { systemPrompt: 'lens 2', tools: [] } });
      expect(batch.concurrency).toBe(2);
      expect(h.peak).toBeLessThanOrEqual(4);
      const queued = h.registry.spawn('minion');
      await tick();
      expect(h.registry.residents.queued).toBe(1); // at cap: 4/4 with implementer+lead+pair child+extra
      await Promise.all([extra.dispose(), first.dispose(), lead.dispose()]);
      batch.finish();
      await round.close();
      const admitted = await queued;
      await admitted.dispose();
      await implementer.dispose();
      expect(h.registry.residents.occupied).toBe(0);
    } finally { h.cleanup(); }
  });
});

describe('registry resident release notifications (Perkins r3 blocker 4)', () => {
  it('notifies capacity consumers only AFTER the permit is actually released', async () => {
    const h = harness(2);
    try {
      const released: Array<{ occupied: number }> = [];
      const unsubscribe = h.registry.onResidentReleased(() => {
        released.push({ occupied: h.registry.residents.occupied });
      });
      const minion = await h.registry.spawn('minion');
      expect(h.registry.residents.occupied).toBe(1);
      await minion.dispose();
      await tick();
      // The disposed envelope fired during the proxy disposal while the
      // permit was still held; the RELEASE notification arrived after the
      // permit was actually freed (no queued demand in this fixture, so
      // the post-release state is observable).
      expect(h.registry.residents.occupied).toBe(0);
      expect(released).toHaveLength(1);
      expect(released[0]?.occupied).toBe(0);
      unsubscribe();
      h.cleanup();
    } finally {
      h.cleanup();
    }
  });

  it('a listener failure never breaks the release path (contained)', async () => {
    const h = harness(1);
    try {
      const unsubscribe = h.registry.onResidentReleased(() => {
        throw new Error('listener failure');
      });
      const minion = await h.registry.spawn('minion');
      await minion.dispose();
      await tick();
      expect(h.registry.residents.occupied).toBe(0);
      unsubscribe();
      h.cleanup();
    } finally {
      h.cleanup();
    }
  });
});

describe('registry publication taps (#352, #353)', () => {
  /** Native generations whose frames the test emits, whose disposal may
   * reject, and whose adapter attests cessation only when the test says so —
   * behind the fallback wrapper the registry puts on every production native. */
  function generations(options: { readonly rejectDispose?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'gru-publication-'));
    const emitters = new Map<string, (event: RuntimeEvent) => void>();
    const ceased = new Set<string>();
    let next = 0;
    const adapter: AgentRuntime = {
      id: 'pi', capabilities: caps, health: () => ({ state: 'ok' }), dispose: async () => {},
      spawn: async (role: Role): Promise<AgentHandle> => {
        const id = `generation-${String(++next)}`;
        const listeners = new Set<RuntimeEventListener>();
        emitters.set(id, (event) => { for (const listener of [...listeners]) listener(event); });
        return {
          id, role, sessionFile: null, capabilities: caps,
          health: () => ({ state: ceased.has(id) ? 'disposed' : 'idle', lastActivity: null, sessionFile: null }),
          cessationEvidence: () => (ceased.has(id) ? 'ceased' : 'unknown'),
          subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
          prompt: async () => {}, steer: async () => {}, followUp: async () => {},
          hasLiveProcess: () => !ceased.has(id), isCompacting: () => false,
          dispose: async () => { if (options.rejectDispose === true) throw new Error('native disposal rejected'); },
        };
      },
    };
    const wrapped = withFallbacks(adapter);
    class Registry extends RuntimeRegistry {
      override runtimeIdFor(): RuntimeId { return 'pi'; }
      override runtimeFor(): AgentRuntime { return wrapped; }
    }
    const registry = new Registry({ config: { ...loadConfig({ GRU_COMMAND_HOME: dir }), concurrency: { maxWorkers: 4 } }, store: {} as SessionStore });
    /** What tap consumers saw, per agent: phases, and frames by their text or type. */
    const tapped = new Map<string, string[]>();
    registry.onAgentEvent((envelope) => {
      const label = envelope.phase !== 'event' ? envelope.phase : envelope.event?.type === 'text_delta' ? envelope.event.delta : envelope.event?.type ?? 'unknown';
      tapped.set(envelope.agentId, [...(tapped.get(envelope.agentId) ?? []), label]);
    });
    const emit = (handle: AgentHandle, event: RuntimeEvent): void => { emitters.get(handle.id)?.(event); };
    const held = (handle: AgentHandle): number | undefined => registry.residencySnapshot().handles.find((row) => row.agentId === handle.id)?.heldEvents;
    const staged = async (): Promise<{ readonly handle: AgentHandle; readonly publish: () => void }> => {
      let publish: (() => void) | undefined;
      const handle = await registry.spawn('minion', stageSpawnRegistration({}, (_handle, stage) => { publish = stage; }));
      if (publish === undefined) throw new Error('fixture owner never received its publication stage');
      return { handle, publish };
    };
    const cease = (handle: AgentHandle): void => {
      ceased.add(handle.id);
      emit(handle, { type: 'state', state: 'disposed' });
      emit(handle, { type: 'cessation_evidence', evidence: 'ceased' });
    };
    return { registry, tapped, emit, held, staged, cease, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  }

  it('#353 publication shows spawned first, then held frames in order, then frames listeners made while it published — never ahead of a held one', async () => {
    const g = generations();
    try {
      // An ordinary spawn publishes at once: spawned is its first frame, nothing is held.
      const ordinary = await g.registry.spawn('minion');
      g.emit(ordinary, { type: 'text_delta', delta: 'live' });
      expect(g.tapped.get(ordinary.id)).toEqual(['spawned', 'live']);
      expect(g.held(ordinary)).toBe(0);
      // A held publication: a `spawned` listener that makes a frame on the same handle.
      const { handle, publish } = await g.staged();
      let reentered = false;
      let drained = false;
      g.registry.onAgentEvent((envelope) => {
        if (envelope.agentId !== handle.id) return;
        // A `spawned` listener, and a listener of the first drained frame, both make a frame on the same handle.
        if (envelope.phase === 'spawned' && !reentered) { reentered = true; g.emit(handle, { type: 'text_delta', delta: 'reentrant' }); }
        if (envelope.phase === 'event' && envelope.event?.type === 'text_delta' && envelope.event.delta === 'held-1' && !drained) { drained = true; g.emit(handle, { type: 'text_delta', delta: 'during drain' }); }
        // ...and a listener of the LAST held frame too: still after every held one.
        if (envelope.phase === 'event' && envelope.event?.type === 'text_delta' && envelope.event.delta === 'held-2') g.emit(handle, { type: 'text_delta', delta: 'after held-2' });
      });
      g.emit(handle, { type: 'text_delta', delta: 'held-1' });
      g.emit(handle, { type: 'state', state: 'idle' });
      g.emit(handle, { type: 'text_delta', delta: 'held-2' });
      expect(g.tapped.get(handle.id)).toBeUndefined();
      expect(g.held(handle)).toBe(3);
      publish();
      g.emit(handle, { type: 'text_delta', delta: 'live' });
      expect(g.tapped.get(handle.id)).toEqual(['spawned', 'held-1', 'state', 'held-2', 'reentrant', 'during drain', 'after held-2', 'live']);
      expect(g.held(handle)).toBe(0);
      // With ONE held frame, a frame its listener makes arrives when the queue is
      // otherwise empty: still drained before publication ends, still before live frames.
      const single = await g.staged();
      g.registry.onAgentEvent((envelope) => {
        if (envelope.agentId === single.handle.id && envelope.phase === 'event' && envelope.event?.type === 'text_delta' && envelope.event.delta === 'only') g.emit(single.handle, { type: 'text_delta', delta: 'after only' });
      });
      g.emit(single.handle, { type: 'text_delta', delta: 'only' });
      single.publish();
      g.emit(single.handle, { type: 'text_delta', delta: 'live' });
      expect(g.tapped.get(single.handle.id)).toEqual(['spawned', 'only', 'after only', 'live']);
    } finally {
      g.cleanup();
    }
  });

  it('#352 a generation quarantined before publication holds no frames and is never published, while its disposal and cessation custody stand — rejected disposal included', async () => {
    for (const rejectDispose of [false, true]) {
      const g = generations({ rejectDispose });
      try {
        const { handle, publish } = await g.staged();
        g.emit(handle, { type: 'text_delta', delta: 'startup' });
        g.emit(handle, { type: 'state', state: 'idle' });
        expect(g.held(handle), String(rejectDispose)).toBe(2);
        g.registry.quarantineHandle(handle);
        // The handle's own subscribers — as an owner's cessation and disposal observers — still hear everything.
        const heard: string[] = [];
        handle.subscribe((event) => { heard.push(event.type === 'text_delta' ? event.delta : event.type); });
        const acknowledgements: boolean[] = [];
        observeDisposalSettlement(handle, (acknowledged) => { acknowledgements.push(acknowledged); });
        // The held frames are released; a previously started turn's late frames are never held.
        expect(g.held(handle)).toBe(0);
        g.emit(handle, { type: 'text_delta', delta: 'late turn' });
        g.emit(handle, { type: 'turn_end' });
        expect(g.held(handle)).toBe(0);
        // Never published, never prompted, never found — and every retry is refused alike.
        expect(publish).toThrow(new QuarantinedPublicationError(handle.id));
        expect(publish).toThrow(QuarantinedPublicationError);
        await expect(handle.prompt('never')).rejects.toBeInstanceOf(QuarantinedPublicationError);
        expect(g.registry.getHandle(handle.id)).toBeNull();
        // Disposal, acknowledged or rejected, is not cessation: its capacity is retained.
        if (rejectDispose) await expect(handle.dispose()).rejects.toThrow('native disposal rejected');
        else await handle.dispose();
        expect(acknowledgements).toEqual([!rejectDispose]);
        expect(g.registry.residencySnapshot().occupied).toBe(1);
        // Late adapter-owned cessation still reaches the release listener: released once.
        g.cease(handle);
        expect(g.registry.residencySnapshot()).toMatchObject({ occupied: 0, handles: [] });
        expect(heard).toEqual(expect.arrayContaining(['late turn', 'turn_end', 'state', 'cessation_evidence']));
        expect(heard.indexOf('late turn')).toBeLessThan(heard.indexOf('cessation_evidence'));
        expect(g.tapped.get(handle.id)).toBeUndefined();
      } finally {
        g.cleanup();
      }
    }
  });

  it('#352 a quarantine once publication has begun changes no tap delivery and never refuses it — after it, or from a spawned listener', async () => {
    const g = generations();
    try {
      // After publication.
      const after = await g.staged();
      g.emit(after.handle, { type: 'text_delta', delta: 'held' });
      after.publish();
      g.registry.quarantineHandle(after.handle);
      g.emit(after.handle, { type: 'text_delta', delta: 'after quarantine' });
      expect(g.tapped.get(after.handle.id)).toEqual(['spawned', 'held', 'after quarantine']);
      expect(() => after.publish()).not.toThrow();
      expect(g.registry.getHandle(after.handle.id)).toBeNull();
      // From a `spawned` listener, mid-publication: the publication completes, held frames included.
      const during = await g.staged();
      g.registry.onAgentEvent((envelope) => { if (envelope.phase === 'spawned' && envelope.agentId === during.handle.id) g.registry.quarantineHandle(during.handle); });
      g.emit(during.handle, { type: 'text_delta', delta: 'held' });
      during.publish();
      g.emit(during.handle, { type: 'text_delta', delta: 'after quarantine' });
      expect(g.tapped.get(during.handle.id)).toEqual(['spawned', 'held', 'after quarantine']);
      expect(() => during.publish()).not.toThrow();
      expect(g.registry.getHandle(during.handle.id)).toBeNull();
      // From a listener of a drained held frame: the drain completes, every held frame included.
      const draining = await g.staged();
      g.registry.onAgentEvent((envelope) => {
        if (envelope.agentId === draining.handle.id && envelope.phase === 'event' && envelope.event?.type === 'text_delta' && envelope.event.delta === 'held-a') g.registry.quarantineHandle(draining.handle);
      });
      g.emit(draining.handle, { type: 'text_delta', delta: 'held-a' });
      g.emit(draining.handle, { type: 'text_delta', delta: 'held-b' });
      draining.publish();
      g.emit(draining.handle, { type: 'text_delta', delta: 'after quarantine' });
      expect(g.tapped.get(draining.handle.id)).toEqual(['spawned', 'held-a', 'held-b', 'after quarantine']);
      expect(g.held(draining.handle)).toBe(0);
      expect(g.registry.getHandle(draining.handle.id)).toBeNull();
      for (const handle of [after.handle, during.handle, draining.handle]) { await handle.dispose(); g.cease(handle); }
      expect(g.registry.residencySnapshot().occupied).toBe(0);
    } finally {
      g.cleanup();
    }
  });
});
