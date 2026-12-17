import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GruCommandConfig } from '../src/config.js';
import { createSilasAutopilotOps } from '../src/dispatch/silas-autopilot-ops.js';
import { runSilasAutopilot, type SilasAutopilotOps } from '../src/dispatch/silas-autopilot.js';
import { createSilasAutopilotHook } from '../src/dispatch/silas-autopilot-pass.js';
import type { SilasOpsDigest } from '../src/dispatch/silas-driver.js';
import type { WorktreePort } from '../src/dispatch/worktree-port.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { isJobTerminal, type TerminalJobStatus } from '../src/ledger/states.js';
import { DISK_EVENTS, DISK_RECLAIM_KIND, DiskFloorGate, DiskService, GIB } from '../src/maintenance/disk.js';
import { NotificationCenter } from '../src/notifications/center.js';
import type { WorktreeManager } from '../src/worktrees/manager.js';
import { durableSweepAckHold } from '../src/worktrees/release-protection.js';
import { createWorktreeServer } from '../src/worktrees/server.js';
import { nativeSeams } from './helpers/silas-native-seams.js';

// These fixtures use a disposable ledger and a release port that only records
// calls. No Git worktree, repository, provider, or live owner route is touched.
const NOW = '2030-01-01T00:00:00.000Z';
const FINISHED = '2029-12-31T22:00:00.000Z';
const PAST = '2029-12-31T23:59:00.000Z';
const FUTURE = '2030-01-01T00:05:00.000Z';
const TOKEN = 'fixture-release-token';
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date(FINISHED) }));
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!();
  vi.useRealTimers();
});

function fixture(options: { readonly associatedLanes?: boolean; readonly blocker?: 'child' | 'review' | 'verification'; readonly nonTerminal?: boolean; readonly terminalStatus?: TerminalJobStatus } = {}) {
  vi.setSystemTime(new Date(FINISHED));
  const dir = mkdtempSync(join(tmpdir(), 'gru-release-protection-'));
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  cleanups.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const jobId = 'synthetic-job';
  const laneId = 'synthetic-primary-lane';
  ledger.addJob({ id: jobId, repo: 'fixture', title: 'Synthetic release' });
  ledger.setJobStatus(jobId, 'working');
  const round = options.associatedLanes === true || options.blocker === 'review' ? ledger.addRound({ jobId }) : null;
  if (round !== null && options.blocker !== 'review') ledger.setRoundStatus(round.id, 'aborted');
  if (options.blocker === 'child') {
    ledger.registerAgent({ id: 'synthetic-parent', role: 'minion', jobId });
    ledger.admitChildWorker({ id: 'synthetic-child-worker', parentAgentId: 'synthetic-parent', jobId,
      purpose: 'fixture', authority: 'read-only', task: 'fixture', idempotencyKey: 'fixture-child' });
  }
  if (options.nonTerminal !== true) {
    const status = options.terminalStatus ?? 'merged';
    if (status === 'merged') ledger.setJobStatus(jobId, 'in-review');
    ledger.setJobStatus(jobId, status);
  }
  mkdirSync(join(dir, 'lane'));
  ledger.registerWorktree({ id: laneId, kind: 'job', jobId, repoPath: join(dir, 'repo'), repoName: 'fixture', path: join(dir, 'lane'), branch: 'gru/synthetic', sha: 'a'.repeat(40) });
  if (options.associatedLanes === true && round !== null) {
    mkdirSync(join(dir, 'child')); mkdirSync(join(dir, 'review'));
    ledger.registerWorktree({ id: 'synthetic-child-lane', kind: 'child', jobId, repoPath: join(dir, 'repo'), repoName: 'fixture', path: join(dir, 'child'), sha: 'a'.repeat(40) });
    ledger.registerWorktree({ id: 'synthetic-review-lane', kind: 'review', roundId: round.id, repoPath: join(dir, 'repo'), repoName: 'fixture', path: join(dir, 'review'), sha: 'a'.repeat(40) });
  }
  if (options.blocker === 'verification') ledger.appendCustomEvent({ kind: 'verification.requested', jobId, payload: { run_id: 'synthetic-run' } });
  vi.setSystemTime(new Date(NOW));
  const effects: { readonly worktreeId: string; readonly requireReleaseProofs?: boolean; readonly diskBudget?: boolean; readonly respectDurableSweepAckHold?: boolean }[] = [];
  const manager = {
    getWorktree: (id: string) => ledger.getWorktree(id),
    listWorktrees: (opts: { jobId?: string; status?: string } = {}) => ledger.listWorktrees(opts),
    isSlim: () => false,
    release: async (input: { worktreeId: string; requireReleaseProofs?: boolean; diskBudget?: boolean; respectDurableSweepAckHold?: boolean }) => {
      effects.push(input);
      ledger.setWorktreeStatus(input.worktreeId, 'swept', 'fake release');
      return { status: 'swept' as const, preserved: null, branch: 'none' as const, freshHead: 'a'.repeat(40) };
    },
    slim: async () => { throw new Error('unexpected slim'); },
    slimRecordRefusal: () => null,
  };
  const notifications = new NotificationCenter({ ledger, bus });
  const ops = createSilasAutopilotOps({
    ...nativeSeams,
    ledger,
    wave: {
      assertWriterAdmissible: () => {},
      clearLaneForWriter: async () => undefined,
      requestReview: async () => { throw new Error('unexpected review'); },
    },
    registry: {} as never,
    worktrees: manager as unknown as WorktreePort,
    dispatch: { recordPr: () => ({ prUrl: null }) },
    gh: { listPullsForHead: async () => [] },
    resolveRemote: () => null,
  });
  return { dir, db, bus, ledger, jobId, laneId, manager, effects, notifications, ops };
}

type Fixture = ReturnType<typeof fixture>;

function decision(h: Fixture, input: {
  readonly decision?: 'hold' | 'dismissed' | 'covered';
  readonly basis?: string | null;
  readonly recheckAt?: string | null;
  readonly covers?: readonly string[];
  readonly subject?: string;
} = {}) {
  return h.ledger.recordDecision({
    subject: input.subject ?? `job:${h.jobId}`,
    decision: input.decision ?? 'hold',
    covers: input.covers ?? ['sweep-ack'],
    basisFingerprint: input.basis === undefined ? 'status:merged' : input.basis,
    recheckAt: input.recheckAt ?? null,
    by: 'owner',
    reason: 'synthetic decision',
  });
}

function covered(h: Fixture, signal = 'sweep-ack') {
  return h.ledger.coveringDecision({ subject: `job:${h.jobId}`, signal, basis: `status:${h.ledger.getJob(h.jobId)?.status ?? 'unknown'}` });
}

function receipts(h: Fixture) {
  return h.ledger.listJobEventsByKinds(h.jobId, ['silas.lane-released']);
}

function digest(h: Fixture): SilasOpsDigest {
  const status = h.ledger.getJob(h.jobId)?.status;
  return {
    computedAt: NOW, trigger: 'fixture', deliveredWithoutPr: [], prWithoutReview: [],
    verdictsAwaitingDirective: [], stalledWorking: [], minionErrors: [], verificationFailures: [],
    verificationWaits: [], providerRecoveryPending: [], conflictingPrs: [],
    releaseEligible: [{ jobId: h.jobId, repo: 'fixture', status: status !== undefined && isJobTerminal(status) ? status : 'merged', branch: 'gru/synthetic' }],
    revisionContinuations: [], verificationsOwed: [], currentInspections: [],
  };
}

async function plan(h: Fixture) {
  const calls: Parameters<SilasAutopilotOps['releaseLane']>[0][] = [];
  const reasons: string[] = [];
  const result = await runSilasAutopilot({
    digest: digest(h),
    config: { enabled: true, defaultMode: 'off', rules: { 'sweep-ack': 'enforce' } },
    ledger: h.ledger,
    ops: { ...h.ops, releaseLane: async (input) => { calls.push(input); } },
    log: (_level, _message, fields) => { if (typeof fields?.['reason'] === 'string') reasons.push(fields['reason']); },
  });
  return { result, calls, reasons };
}

async function direct(h: Fixture, body: Record<string, unknown>, manager: WorktreeManager = h.manager as unknown as WorktreeManager) {
  const endpoint = createWorktreeServer({
    config: { auth: { token: TOKEN } } as GruCommandConfig,
    ledger: h.ledger,
    manager,
  });
  const server: Server = createServer((req, res) => {
    if (!endpoint.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) {
      res.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api/dispatch/release`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, json: await response.json() as Record<string, unknown> };
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error === undefined ? resolve() : reject(error)));
  }
}

function disk(h: Fixture, options: {
  readonly mode?: 'automatic' | 'proposed';
  readonly pressure?: boolean;
  readonly usage?: (path: string) => Promise<{ bytes: number; sharedBytes: number }>;
} = {}) {
  const floor = new DiskFloorGate({
    floorGb: 0,
    volumes: [{ name: 'data_dir', path: h.dir }],
    statfs: async () => ({ freeBytes: 100 * GIB, totalBytes: 200 * GIB }),
    device: async () => 'fixture-device',
  });
  const disk = new DiskService({
    ledger: h.ledger, bus: h.bus, notifications: h.notifications,
    worktrees: h.manager as unknown as WorktreeManager,
    expiry: { expirableReviews: () => [], expireJobReviews: async () => null, reviewsInUse: () => null },
    floor, workerTurns: () => ({ held: 0, queued: 0 }), verificationBusy: () => false,
    budgetGb: options.pressure === true ? 1 : 0, mode: options.mode ?? 'automatic',
    paths: {
      dataDir: h.dir, lanes: join(h.dir, 'lanes'), reviews: join(h.dir, 'reviews'),
      preserves: join(h.dir, 'preserves'), probes: join(h.dir, 'probes'), plans: join(h.dir, 'plans'), ledger: join(h.dir, 'ledger'), logs: join(h.dir, 'logs'),
    },
    usage: options.usage ?? (async (path) => ({ bytes: path === join(h.dir, 'lane') ? 2 * GIB : 0, sharedBytes: 0 })),
    listProcesses: async () => ({ cwdsListed: true, rootedIn: () => [] }),
    now: () => Date.parse(NOW),
  });
  cleanups.push(() => disk.stop());
  return disk;
}

function diskSteps(h: Fixture) {
  return h.ledger.listJobEventsByKinds(h.jobId, [DISK_EVENTS.step]).map((event) => event.payload as Record<string, unknown>);
}

async function assertNoRelease(h: Fixture) {
  expect(h.effects).toEqual([]);
  expect(receipts(h)).toEqual([]);
  expect(h.ledger.getWorktree(h.laneId)?.status).toBe('active');
}

type Surface = 'planner' | 'ops' | 'housekeeping' | 'reclaim';
const genericSurfaces: readonly Surface[] = ['planner', 'ops', 'housekeeping', 'reclaim'];

/** Each generic site is exercised through its real public service boundary. */
async function attempt(h: Fixture, surface: Surface): Promise<{ allowed: boolean; reason: string }> {
  if (surface === 'planner') {
    const planned = await plan(h);
    return { allowed: planned.calls.length === 1, reason: planned.reasons.join(' ') };
  }
  if (surface === 'ops') {
    try {
      await h.ops.releaseLane({ jobId: h.jobId, ruleId: 'sweep-ack' });
      return { allowed: true, reason: '' };
    } catch (error) {
      return { allowed: false, reason: String(error) };
    }
  }
  const service = disk(h, { pressure: surface === 'reclaim' });
  await service.check('fixture');
  const step = diskSteps(h)[0];
  expect(step, `${surface} must evaluate the lane`).toBeDefined();
  return { allowed: step?.['outcome'] === 'done', reason: String(step?.['reason'] ?? '') };
}

async function assertSuccessful(h: Fixture, surface: Surface) {
  expect((await attempt(h, surface)).allowed, surface).toBe(true);
  if (surface === 'planner') {
    await assertNoRelease(h); // planning chooses a call, it does not perform it
    return;
  }
  expect(h.effects).toHaveLength(1);
  expect(h.effects[0]).toMatchObject({ worktreeId: h.laneId, requireReleaseProofs: true });
  expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
  expect(receipts(h)).toHaveLength(surface === 'ops' ? 1 : 0);
}

async function assertBlockedEverywhere(h: Fixture, durableId: string) {
  expect(covered(h)).toBeNull();
  for (const surface of genericSurfaces) {
    const result = await attempt(h, surface);
    expect(result.allowed, surface).toBe(false);
    expect(result.reason, surface).toContain(durableId);
  }
  const response = await direct(h, { job_id: h.jobId, by: 'silas', rule_id: 'sweep-ack' });
  expect(response.status).toBe(409);
  expect(JSON.stringify(response.json)).toContain(durableId);
  expect(diskSteps(h)).toHaveLength(2);
  await assertNoRelease(h);
}

describe('durable sweep-ack release protection (synthetic effects)', () => {
  async function incidentForBasis(basis: string | null) {
      const h = fixture();
      const durable = decision(h, { basis });
      decision(h, { recheckAt: PAST });
      expect(covered(h)).toBeNull();

      const planned = await plan(h);
      expect(planned.result.refusals).toBe(1);
      expect(planned.calls).toEqual([]);
      expect(planned.reasons.join(' ')).toContain(durable.id);
      await expect(h.ops.releaseLane({ jobId: h.jobId, ruleId: 'sweep-ack' })).rejects.toThrow(durable.id);
      for (const selector of [{ job_id: h.jobId }, { worktree_id: h.laneId, job_id: 'some-other-job' }]) {
        const response = await direct(h, { ...selector, by: 'silas', rule_id: 'sweep-ack' });
        expect(response.status).toBe(409);
        expect(JSON.stringify(response.json)).toContain(durable.id);
      }
      await disk(h).check('fixture');
      expect(diskSteps(h)).toMatchObject([{ step: 'release', outcome: 'skipped', reason: expect.stringContaining(durable.id) }]);
      await assertNoRelease(h);
  }

  it('exact-basis hold survives newer expired monitoring at unattended release surfaces', () => incidentForBasis('status:merged'));
  it('basisless hold survives newer expired monitoring at unattended release surfaces', () => incidentForBasis(null));

  async function incidentForTerminalStatus(status: 'done' | 'binned') {
    const h = fixture({ terminalStatus: status });
    const durable = decision(h, { basis: `status:${status}` });
    decision(h, { basis: `status:${status}`, recheckAt: PAST });
    await assertBlockedEverywhere(h, durable.id);
  }

  it('a masked exact-basis done hold protects every unattended surface', () => incidentForTerminalStatus('done'));
  it('a masked exact-basis binned hold protects every unattended surface', () => incidentForTerminalStatus('binned'));

  it('a masked multi-signal hold protects every unattended surface', async () => {
    const h = fixture();
    const durable = decision(h, { covers: ['pr-conflict', 'sweep-ack'] });
    expect(durable.covers).toEqual(['pr-conflict', 'sweep-ack']);
    decision(h, { recheckAt: PAST });
    await assertBlockedEverywhere(h, durable.id);
  });

  async function incidentBehindInterveningRow(row: { readonly decision?: 'dismissed'; readonly basis?: string }) {
    const h = fixture();
    const durable = decision(h);
    decision(h, row);
    decision(h, { recheckAt: PAST });
    await assertBlockedEverywhere(h, durable.id);
  }

  it('finds a durable hold behind an intervening no-recheck non-hold', () => incidentBehindInterveningRow({ decision: 'dismissed' }));
  it('finds a durable hold behind an intervening wrong-basis hold', () => incidentBehindInterveningRow({ basis: 'status:done' }));

  async function directSelectorRefuses(selector: 'job_id' | 'worktree_id') {
    const h = fixture();
    const durable = decision(h);
    decision(h, { recheckAt: PAST });
    expect(covered(h)).toBeNull();
    const response = await direct(h, { [selector]: selector === 'job_id' ? h.jobId : h.laneId, by: 'silas', rule_id: 'sweep-ack' });
    expect(response.status).toBe(409);
    expect(JSON.stringify(response.json)).toContain(durable.id);
    await assertNoRelease(h);
  }

  it('direct Silas release refuses the masked hold when selected by job_id', () => directSelectorRefuses('job_id'));
  it('direct Silas release refuses the masked hold when selected by worktree_id', () => directSelectorRefuses('worktree_id'));

  it('automatic reclaim under pressure also names the old hold and does not call the release port', async () => {
    const h = fixture();
    const durable = decision(h);
    decision(h, { recheckAt: PAST });
    await disk(h, { pressure: true }).check('fixture');
    expect(diskSteps(h)).toMatchObject([{ step: 'release', outcome: 'skipped', reason: expect.stringContaining(durable.id) }]);
    await assertNoRelease(h);
  });

  it('finds an old durable hold without materializing and sorting decision-list pages', () => {
    const h = fixture();
    const durable = decision(h);
    const insert = h.db.handle.prepare(`INSERT INTO decisions
      (id, subject, decision, covers, basis_fingerprint, reason, by, created_at, recheck_at)
      VALUES (?, ?, 'hold', '["sweep-ack"]', 'status:merged', 'synthetic monitor', 'owner', ?, ?)`);
    h.db.handle.exec('BEGIN');
    try {
      for (let i = 0; i < 5_000; i += 1) insert.run(`monitor-${String(i)}`, `job:${h.jobId}`, NOW, PAST);
      h.db.handle.exec('COMMIT');
    } catch (error) {
      h.db.handle.exec('ROLLBACK');
      throw error;
    }
    const pagedListing = vi.spyOn(h.ledger, 'listDecisions');
    expect(durableSweepAckHold(h.ledger, h.jobId)?.id).toBe(durable.id);
    h.ledger.clearDecision({ id: durable.id, by: 'owner', reason: 'synthetic clearance' });
    expect(durableSweepAckHold(h.ledger, h.jobId)).toBeNull();
    expect(pagedListing).not.toHaveBeenCalled();
  });

  it('finds the named durable hold past 1,000 newer active decisions', async () => {
    const h = fixture();
    const durable = decision(h);
    for (let i = 0; i < 1001; i += 1) decision(h, { recheckAt: PAST });
    expect(h.ledger.listDecisions({ subject: `job:${h.jobId}`, activeOnly: true, limit: 1000 }).some((row) => row.id === durable.id)).toBe(false);
    expect(covered(h)).toBeNull();
    const result = await plan(h);
    expect(result.result.refusals).toBe(1);
    expect(result.reasons.join(' ')).toContain(durable.id);
    const response = await direct(h, { worktree_id: h.laneId, by: 'silas', rule_id: 'sweep-ack' });
    expect(response.status).toBe(409);
    expect(JSON.stringify(response.json)).toContain(durable.id);
    await assertNoRelease(h);
  });

  it('re-proves a durable hold installed after an eligible release was planned', async () => {
    const h = fixture();
    const planned = await plan(h);
    expect(planned.calls).toHaveLength(1);
    const durable = decision(h);
    decision(h, { recheckAt: PAST });
    expect(covered(h)).toBeNull();
    await expect(h.ops.releaseLane(planned.calls[0]!)).rejects.toThrow(durable.id);
    await assertNoRelease(h);
  });

  it('uses the actual merged status rather than a caller-supplied status:done triple', async () => {
    const h = fixture();
    const planned = await plan(h);
    expect(planned.calls).toHaveLength(1);
    const durable = decision(h);
    decision(h, { recheckAt: PAST });
    expect(covered(h)).toBeNull();
    await expect(h.ops.releaseLane({ ...planned.calls[0]!, hold: { signal: 'sweep-ack', basis: 'status:done' } })).rejects.toThrow(durable.id);
    await assertNoRelease(h);
  });

  it('re-proves the hold after disk sizing awaited, before the release effect', async () => {
    const h = fixture();
    let entered!: () => void;
    let resume!: () => void;
    const enteredSizing = new Promise<void>((resolve) => { entered = resolve; });
    const sizing = new Promise<void>((resolve) => { resume = resolve; });
    const service = disk(h, { usage: async () => { entered(); await sizing; return { bytes: GIB, sharedBytes: 0 }; } });
    const pass = service.check('fixture');
    await enteredSizing;
    const durable = decision(h);
    decision(h, { recheckAt: PAST });
    resume();
    await pass;
    expect(diskSteps(h)).toMatchObject([{ step: 'release', outcome: 'skipped', reason: expect.stringContaining(durable.id) }]);
    await assertNoRelease(h);
  });

  it('a bounded sweep-ack pass eventually reaches an unheld row behind twenty persistent holds', async () => {
    const h = fixture();
    const held = Array.from({ length: 20 }, (_, index) => `held-${String(index).padStart(2, '0')}`);
    const unheld = 'unheld-later-row';
    for (const jobId of [...held, unheld]) {
      h.ledger.addJob({ id: jobId, repo: 'fixture', title: 'Synthetic queued release' });
      h.ledger.setJobStatus(jobId, 'working');
      h.ledger.setJobStatus(jobId, 'done');
      mkdirSync(join(h.dir, `lane-${jobId}`));
      h.ledger.registerWorktree({ id: `lane-${jobId}`, kind: 'job', jobId, repoPath: join(h.dir, 'repo'), repoName: 'fixture',
        path: join(h.dir, `lane-${jobId}`), branch: `gru/${jobId}`, sha: 'a'.repeat(40) });
      if (jobId !== unheld) {
        decision(h, { subject: `job:${jobId}`, basis: 'status:done' });
        decision(h, { subject: `job:${jobId}`, basis: 'status:done', recheckAt: PAST });
      }
    }
    const rows = [...held, unheld].map((jobId) => ({ jobId, repo: 'fixture', status: 'done' as const, branch: `gru/${jobId}` }));
    const hook = createSilasAutopilotHook({
      ledger: h.ledger,
      config: { enabled: true, defaultMode: 'off', rules: { 'sweep-ack': 'enforce' } },
      ops: h.ops,
      digest: async () => ({ ...digest(h), releaseEligible: rows.filter((row) => h.ledger.getWorktree(`lane-${row.jobId}`)?.status === 'active') }),
      now: () => Date.parse(NOW),
    });
    const first = await hook({ trigger: 'sweep', wakeInFlight: false });
    expect(first).toMatchObject({ ok: true, autopilot: { refusals: 20, enforced: 0 } });
    expect(h.effects).toEqual([]);
    const second = await hook({ trigger: 'sweep', wakeInFlight: false });
    expect(second).toMatchObject({ ok: true, autopilot: { enforced: 1, failures: 0 } });
    expect(h.effects).toEqual([expect.objectContaining({ worktreeId: `lane-${unheld}` })]);
    expect(h.ledger.getWorktree(`lane-${unheld}`)?.status).toBe('swept');
    expect(h.ledger.listJobEventsByKinds(unheld, ['silas.lane-released'])).toHaveLength(1);
    expect(held.every((jobId) => h.ledger.getWorktree(`lane-${jobId}`)?.status === 'active')).toBe(true);
    expect(held.every((jobId) => h.ledger.listJobEventsByKinds(jobId, ['silas.lane-released']).length === 0)).toBe(true);
  });

  it('keeps sweep rotation advancing when the saved next job disappears before the next pass', async () => {
    const h = fixture();
    const held = Array.from({ length: 20 }, (_, index) => `held-${String(index).padStart(2, '0')}`);
    const firstEligible = 'eligible-x';
    const laterEligible = 'eligible-y';
    for (const jobId of [...held, firstEligible, laterEligible]) {
      h.ledger.addJob({ id: jobId, repo: 'fixture', title: 'Synthetic queued release' });
      h.ledger.setJobStatus(jobId, 'working');
      h.ledger.setJobStatus(jobId, 'done');
      mkdirSync(join(h.dir, `lane-${jobId}`));
      h.ledger.registerWorktree({ id: `lane-${jobId}`, kind: 'job', jobId, repoPath: join(h.dir, 'repo'), repoName: 'fixture',
        path: join(h.dir, `lane-${jobId}`), branch: `gru/${jobId}`, sha: 'a'.repeat(40) });
      if (jobId !== firstEligible && jobId !== laterEligible) {
        decision(h, { subject: `job:${jobId}`, basis: 'status:done' });
        decision(h, { subject: `job:${jobId}`, basis: 'status:done', recheckAt: PAST });
      }
    }
    const rows = [...held, firstEligible, laterEligible].map((jobId) => ({
      jobId, repo: 'fixture', status: 'done' as const, branch: `gru/${jobId}`,
    }));
    const hook = createSilasAutopilotHook({
      ledger: h.ledger,
      config: { enabled: true, defaultMode: 'off', rules: { 'sweep-ack': 'enforce' } },
      ops: h.ops,
      digest: async () => ({ ...digest(h), releaseEligible: rows.filter((row) => h.ledger.getWorktree(`lane-${row.jobId}`)?.status === 'active') }),
      now: () => Date.parse(NOW),
    });
    const first = await hook({ trigger: 'sweep', wakeInFlight: false });
    expect(first).toMatchObject({ ok: true, autopilot: { refusals: 20, enforced: 0 } });
    expect(h.effects).toEqual([]);
    // Disk cleanup releases the saved next job between passes; the digest the
    // next pass sees no longer contains it.
    h.ledger.setWorktreeStatus(`lane-${firstEligible}`, 'swept', 'synthetic cleanup release');
    rmSync(join(h.dir, `lane-${firstEligible}`), { recursive: true, force: true });
    const second = await hook({ trigger: 'sweep', wakeInFlight: false });
    expect(second).toMatchObject({ ok: true, autopilot: { enforced: 1, failures: 0 } });
    expect(h.effects).toEqual([expect.objectContaining({ worktreeId: `lane-${laterEligible}` })]);
    expect(h.ledger.getWorktree(`lane-${laterEligible}`)?.status).toBe('swept');
    expect(held.every((jobId) => h.ledger.getWorktree(`lane-${jobId}`)?.status === 'active')).toBe(true);
  });

  it('reconciles an already-missing tree under a newest bare hold with no expired monitor', async () => {
    for (const surface of genericSurfaces) {
      const h = fixture();
      const hold = decision(h);
      expect(covered(h)?.id).toBe(hold.id);
      const standing = await attempt(h, 'planner');
      expect(standing.allowed).toBe(false);
      expect(standing.reason).toContain(hold.id);
      const lanePath = join(h.dir, 'lane');
      rmSync(lanePath, { recursive: true, force: true });
      h.ledger.appendCustomEvent({
        kind: 'worktree.removal-started', jobId: h.jobId,
        payload: { id: h.laneId, path: lanePath, preserved: null, snapshot: null, discarded: null },
      });
      const result = await attempt(h, surface);
      expect(result.allowed, surface).toBe(true);
      if (surface === 'planner') {
        expect(h.effects).toEqual([]);
        continue;
      }
      expect(h.effects).toEqual([expect.objectContaining({ worktreeId: h.laneId, requireReleaseProofs: true })]);
      expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
      if (surface === 'housekeeping' || surface === 'reclaim') {
        expect(diskSteps(h)).toMatchObject([{ step: 'release', outcome: 'done' }]);
      }
      expect(hold.id).not.toBe('');
    }
    const h = fixture();
    const hold = decision(h);
    expect(covered(h)?.id).toBe(hold.id);
    const lanePath = join(h.dir, 'lane');
    rmSync(lanePath, { recursive: true, force: true });
    h.ledger.appendCustomEvent({
      kind: 'worktree.removal-started', jobId: h.jobId,
      payload: { id: h.laneId, path: lanePath, preserved: null, snapshot: null, discarded: null },
    });
    const response = await direct(h, { job_id: h.jobId, by: 'silas', rule_id: 'sweep-ack' });
    expect(response.status).toBe(200);
    expect(h.effects).toEqual([expect.objectContaining({ worktreeId: h.laneId })]);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
    expect(receipts(h)).toHaveLength(1);
  });

  it('a newer superseded marker does not end a durable sweep-ack hold; only clearDecision does', async () => {
    const h = fixture();
    const hold = decision(h);
    const marker = h.ledger.recordDecision({
      subject: `job:${h.jobId}`, decision: 'superseded', covers: ['sweep-ack'],
      basisFingerprint: 'status:merged', reason: 'synthetic replacement marker', by: 'owner',
    });
    expect(marker.decision).toBe('superseded');
    expect(marker.clearedAt).toBeNull();
    expect(durableSweepAckHold(h.ledger, h.jobId)?.id).toBe(hold.id);
    const planned = await plan(h);
    expect(planned.calls).toEqual([]);
    expect(planned.reasons.join(' ')).toContain(hold.id);
    expect((await attempt(h, 'ops')).allowed).toBe(false);
    h.ledger.clearDecision({ id: hold.id, by: 'owner', reason: 'synthetic explicit clearance' });
    expect(durableSweepAckHold(h.ledger, h.jobId)).toBeNull();
  });

  it('reconciles an already-missing tree despite a later durable hold at every unattended surface', async () => {
    for (const surface of genericSurfaces) {
      const h = fixture();
      const durable = decision(h);
      decision(h, { recheckAt: PAST });
      expect(covered(h)).toBeNull();
      const lanePath = join(h.dir, 'lane');
      rmSync(lanePath, { recursive: true, force: true });
      h.ledger.appendCustomEvent({
        kind: 'worktree.removal-started', jobId: h.jobId,
        payload: { id: h.laneId, path: lanePath, preserved: null, snapshot: null, discarded: null },
      });
      const result = await attempt(h, surface);
      expect(result.allowed, surface).toBe(true);
      if (surface === 'planner') {
        expect(h.effects).toEqual([]);
        continue;
      }
      expect(h.effects).toEqual([expect.objectContaining({ worktreeId: h.laneId, requireReleaseProofs: true })]);
      expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
      if (surface === 'housekeeping' || surface === 'reclaim') {
        expect(diskSteps(h)).toMatchObject([{ step: 'release', outcome: 'done' }]);
      }
      expect(durable.id).not.toBe('');
    }
    const h = fixture();
    decision(h);
    decision(h, { recheckAt: PAST });
    const lanePath = join(h.dir, 'lane');
    rmSync(lanePath, { recursive: true, force: true });
    h.ledger.appendCustomEvent({
      kind: 'worktree.removal-started', jobId: h.jobId,
      payload: { id: h.laneId, path: lanePath, preserved: null, snapshot: null, discarded: null },
    });
    const response = await direct(h, { job_id: h.jobId, by: 'silas', rule_id: 'sweep-ack' });
    expect(response.status).toBe(200);
    expect(h.effects).toEqual([expect.objectContaining({ worktreeId: h.laneId })]);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
    expect(receipts(h)).toHaveLength(1);
  });
});

describe('ordinary coverage and authorized-path controls', () => {
  async function clearedHoldProceeds(surface: Surface) {
    const h = fixture();
    const durable = decision(h);
    decision(h, { recheckAt: PAST });
    expect(covered(h)).toBeNull();
    h.ledger.clearDecision({ id: durable.id, by: 'owner', reason: 'synthetic explicit clearance' });
    await assertSuccessful(h, surface);
  }

  it('planner proceeds after the durable hold is explicitly cleared', () => clearedHoldProceeds('planner'));
  it('ops proceeds after the durable hold is explicitly cleared', () => clearedHoldProceeds('ops'));
  it('housekeeping proceeds after the durable hold is explicitly cleared', () => clearedHoldProceeds('housekeeping'));
  it('reclaim proceeds after the durable hold is explicitly cleared', () => clearedHoldProceeds('reclaim'));

  async function durableThroughRecheck(surface: Surface) {
    const h = fixture();
    const durable = decision(h);
    const monitor = decision(h, { recheckAt: FUTURE });
    expect(covered(h)?.id).toBe(monitor.id);
    const before = await attempt(h, surface);
    expect(before.allowed).toBe(false);
    expect(before.reason).toContain(durable.id);
    vi.setSystemTime(new Date(FUTURE));
    expect(covered(h)).toBeNull();
    const after = await attempt(h, surface);
    expect(after.allowed).toBe(false);
    expect(after.reason).toContain(durable.id);
    await assertNoRelease(h);
  }

  it('planner names the durable hold before and after a fresh recheck expires', () => durableThroughRecheck('planner'));
  it('ops names the durable hold before and after a fresh recheck expires', () => durableThroughRecheck('ops'));
  it('housekeeping names the durable hold before and after a fresh recheck expires', () => durableThroughRecheck('housekeeping'));
  it('reclaim names the durable hold before and after a fresh recheck expires', () => durableThroughRecheck('reclaim'));

  async function temporaryHoldRechecks(surface: Surface) {
    const h = fixture();
    const temporary = decision(h, { recheckAt: FUTURE });
    expect(covered(h)?.id).toBe(temporary.id);
    const blocked = await attempt(h, surface);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain(temporary.id);
    await assertNoRelease(h);
    vi.setSystemTime(new Date(FUTURE));
    expect(covered(h)).toBeNull();
    await assertSuccessful(h, surface);
  }

  it('planner preserves a temporary hold until its recheck, then releases', () => temporaryHoldRechecks('planner'));
  it('ops preserves a temporary hold until its recheck, then releases', () => temporaryHoldRechecks('ops'));
  it('housekeeping preserves a temporary hold until its recheck, then releases', () => temporaryHoldRechecks('housekeeping'));
  it('reclaim preserves a temporary hold until its recheck, then releases', () => temporaryHoldRechecks('reclaim'));

  async function ordinaryNonHoldCoverage(surface: Surface) {
    const h = fixture();
    const nonHold = decision(h, { decision: 'dismissed' });
    expect(covered(h)?.id).toBe(nonHold.id);
    const blocked = await attempt(h, surface);
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toContain(nonHold.id);
    await assertNoRelease(h);
    decision(h, { recheckAt: PAST });
    expect(covered(h)).toBeNull();
    await assertSuccessful(h, surface);
  }

  it('planner retains ordinary coverage for a newest no-recheck non-hold', () => ordinaryNonHoldCoverage('planner'));
  it('ops retains ordinary coverage for a newest no-recheck non-hold', () => ordinaryNonHoldCoverage('ops'));
  it('housekeeping retains ordinary coverage for a newest no-recheck non-hold', () => ordinaryNonHoldCoverage('housekeeping'));
  it('reclaim retains ordinary coverage for a newest no-recheck non-hold', () => ordinaryNonHoldCoverage('reclaim'));

  async function temporaryNonHoldRechecks(surface: Surface) {
    const h = fixture();
    const nonHold = decision(h, { decision: 'covered', recheckAt: FUTURE });
    expect(covered(h)?.id).toBe(nonHold.id);
    expect((await attempt(h, surface)).allowed).toBe(false);
    await assertNoRelease(h);
    vi.setSystemTime(new Date(FUTURE));
    expect(covered(h)).toBeNull();
    await assertSuccessful(h, surface);
  }

  it('planner preserves temporary non-hold before and after recheck', () => temporaryNonHoldRechecks('planner'));
  it('ops preserves temporary non-hold before and after recheck', () => temporaryNonHoldRechecks('ops'));
  it('housekeeping preserves temporary non-hold before and after recheck', () => temporaryNonHoldRechecks('housekeeping'));
  it('reclaim preserves temporary non-hold before and after recheck', () => temporaryNonHoldRechecks('reclaim'));

  async function nonmatchingHoldAllows(hold: { subject?: string; basis?: string; covers?: readonly string[] }) {
    for (const surface of genericSurfaces) {
      const h = fixture();
      decision(h, hold);
      decision(h, { recheckAt: PAST });
      expect(covered(h)).toBeNull();
      await assertSuccessful(h, surface);
    }
  }

  it('a no-recheck hold for a different job is not permanent protection', () => nonmatchingHoldAllows({ subject: 'job:other-synthetic-job' }));
  it('a no-recheck hold for a different terminal basis is not permanent protection', () => nonmatchingHoldAllows({ basis: 'status:done' }));
  it('a no-recheck hold without sweep-ack is not permanent protection', () => nonmatchingHoldAllows({ covers: ['pr-conflict'] }));

  it('direct Silas release still accepts a covered temporary decision; the operator route ignores the new independent guard', async () => {
    const temporary = fixture();
    const row = decision(temporary, { recheckAt: FUTURE });
    expect(covered(temporary)?.id).toBe(row.id);
    const silas = await direct(temporary, { job_id: temporary.jobId, by: 'silas', rule_id: 'sweep-ack' });
    expect(silas.status).toBe(200);
    expect(temporary.effects).toHaveLength(1);
    expect(receipts(temporary)).toHaveLength(1);

    const operator = fixture();
    decision(operator);
    decision(operator, { recheckAt: PAST });
    expect(covered(operator)).toBeNull();
    const plain = await direct(operator, { worktree_id: operator.laneId });
    expect(plain.status).toBe(200);
    expect(operator.effects).toHaveLength(1);
    expect(receipts(operator)).toEqual([]);
  });

  it('only unattended primary-lane releases request the manager preservation gate', async () => {
    const ops = fixture();
    await ops.ops.releaseLane({ jobId: ops.jobId, ruleId: 'sweep-ack' });
    expect(ops.effects[0]).toMatchObject({ worktreeId: ops.laneId, respectDurableSweepAckHold: true });

    const automatic = fixture();
    await disk(automatic).check('fixture');
    expect(automatic.effects[0]).toMatchObject({ worktreeId: automatic.laneId, respectDurableSweepAckHold: true });

    const silas = fixture();
    expect((await direct(silas, { job_id: silas.jobId, by: 'silas', rule_id: 'sweep-ack' })).status).toBe(200);
    expect(silas.effects[0]).toMatchObject({ worktreeId: silas.laneId, respectDurableSweepAckHold: true });

    const operator = fixture();
    expect((await direct(operator, { worktree_id: operator.laneId })).status).toBe(200);
    expect(operator.effects[0]?.respectDurableSweepAckHold).not.toBe(true);

    const linked = fixture({ associatedLanes: true });
    await disk(linked).check('fixture');
    expect(linked.effects.find((row) => row.worktreeId === linked.laneId)?.respectDurableSweepAckHold).toBe(true);
    expect(linked.effects.filter((row) => row.worktreeId !== linked.laneId)).toHaveLength(2);
    expect(linked.effects.filter((row) => row.worktreeId !== linked.laneId).every((row) => row.respectDurableSweepAckHold !== true)).toBe(true);
  });

  it('direct Silas release accepts an expired temporary decision without an indefinite hold', async () => {
    const h = fixture();
    decision(h, { recheckAt: PAST });
    expect(covered(h)).toBeNull();
    const result = await direct(h, { job_id: h.jobId, by: 'silas', rule_id: 'sweep-ack' });
    expect(result.status).toBe(200);
    expect(h.effects).toEqual([expect.objectContaining({ worktreeId: h.laneId })]);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
    expect(receipts(h)).toHaveLength(1);
  });

  async function proposedReclaimPreservesControls(when: 'before proposal' | 'after proposal') {
    const h = fixture();
    if (when === 'before proposal') {
      decision(h);
      decision(h, { recheckAt: PAST });
      expect(covered(h)).toBeNull();
    }
    const service = disk(h, { mode: 'proposed', pressure: true });
    await service.check('fixture');
    const cards = h.ledger.listOpenNotificationsByKinds([DISK_RECLAIM_KIND]);
    expect(cards).toHaveLength(1);
    const proposal = h.ledger.listEventsAfter(0, { kinds: [DISK_EVENTS.proposed] })[0];
    expect(proposal?.payload).toMatchObject({ steps: expect.arrayContaining([expect.objectContaining({ step: 'release', lane: h.laneId })]) });
    expect(h.effects).toEqual([]);
    if (when === 'after proposal') {
      decision(h);
      decision(h, { recheckAt: PAST });
      expect(covered(h)).toBeNull();
    }
    h.notifications.decide(cards[0]!.id, 'accept', 'owner');
    await service.check('fixture-answer');
    expect(h.effects).toHaveLength(1);
    expect(h.effects[0]?.respectDurableSweepAckHold).not.toBe(true);
    expect(diskSteps(h)).toMatchObject([{ step: 'release', outcome: 'done' }]);
    expect(receipts(h)).toEqual([]);
  }

  it('proposed and accepted reclaim keep their controls when the hold predates the proposal', () => proposedReclaimPreservesControls('before proposal'));
  it('proposed and accepted reclaim keep their controls when the hold follows the proposal', () => proposedReclaimPreservesControls('after proposal'));

  it('an accepted card still re-proves its existing generic guard', async () => {
    const h = fixture();
    const service = disk(h, { mode: 'proposed', pressure: true });
    await service.check('fixture');
    const [card] = h.ledger.listOpenNotificationsByKinds([DISK_RECLAIM_KIND]);
    expect(card).toBeDefined();
    const temporary = decision(h, { recheckAt: FUTURE });
    h.notifications.decide(card!.id, 'accept', 'owner');
    await service.check('fixture-answer');
    expect(diskSteps(h)).toMatchObject([{ step: 'release', outcome: 'skipped', reason: expect.stringContaining(temporary.id) }]);
    await assertNoRelease(h);
  });

  it('automatic cleanup independently preserves only the primary lane, not linked child or review lanes', async () => {
    const h = fixture({ associatedLanes: true });
    const durable = decision(h);
    decision(h, { recheckAt: PAST });
    expect(covered(h)).toBeNull();
    await disk(h).check('fixture');
    expect(h.effects.map((effect) => effect.worktreeId).sort()).toEqual(['synthetic-child-lane', 'synthetic-review-lane']);
    expect(h.effects.every((effect) => effect.requireReleaseProofs === true && effect.diskBudget === true)).toBe(true);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('active');
    const skipped = diskSteps(h).find((step) => step['lane'] === h.laneId);
    expect(skipped).toMatchObject({ outcome: 'skipped', reason: expect.stringContaining(durable.id) });
    expect(receipts(h)).toEqual([]);
  });

  it('ordinary temporary coverage still protects associated child and review lanes in automatic cleanup', async () => {
    const h = fixture({ associatedLanes: true });
    const temporary = decision(h, { recheckAt: FUTURE });
    await disk(h).check('fixture');
    const skipped = diskSteps(h);
    expect(skipped).toHaveLength(3);
    expect(skipped.map((step) => step['lane']).sort()).toEqual([h.laneId, 'synthetic-child-lane', 'synthetic-review-lane'].sort());
    for (const step of skipped) expect(step).toMatchObject({ outcome: 'skipped', reason: expect.stringContaining(temporary.id) });
    await assertNoRelease(h);
  });

  it('terminality remains mandatory for planner, ops, disk and a direct Silas request', async () => {
    const h = fixture({ nonTerminal: true });
    expect((await plan(h)).result.refusals).toBe(1);
    await expect(h.ops.releaseLane({ jobId: h.jobId, ruleId: 'sweep-ack' })).rejects.toThrow(/only terminal lanes/u);
    const response = await direct(h, { job_id: h.jobId, by: 'silas', rule_id: 'sweep-ack' });
    expect(response.status).toBe(409);
    expect(response.json['error']).toBe('job_not_terminal');
    await disk(h).check('fixture');
    expect(diskSteps(h)).toEqual([]);
    await assertNoRelease(h);
  });

  async function existingFenceBlocks(blocker: 'child' | 'review' | 'verification') {
    const h = fixture({ blocker });
    await disk(h).check('fixture');
    expect(diskSteps(h)).toMatchObject([{ step: 'release', outcome: 'skipped', reason: expect.stringMatching(new RegExp(blocker, 'u')) }]);
    if (blocker === 'child') {
      await expect(h.ops.releaseLane({ jobId: h.jobId, ruleId: 'sweep-ack' })).rejects.toThrow(/child worker/u);
      const response = await direct(h, { worktree_id: h.laneId, by: 'silas', rule_id: 'sweep-ack' });
      expect(response.status).toBe(409);
      expect(response.json['error']).toBe('active_child_workers');
    }
    await assertNoRelease(h);
  }

  it('existing child fence still prevents automatic disk release', () => existingFenceBlocks('child'));
  it('existing review fence still prevents automatic disk release', () => existingFenceBlocks('review'));
  it('existing verification fence still prevents automatic disk release', () => existingFenceBlocks('verification'));

  it('the unrelated generic newest-decision and recheck rule is unchanged', () => {
    const h = fixture();
    decision(h, { covers: ['pr-conflict'] });
    const newer = decision(h, { decision: 'covered', covers: ['pr-conflict'], recheckAt: FUTURE });
    expect(covered(h, 'pr-conflict')?.id).toBe(newer.id);
    vi.setSystemTime(new Date(FUTURE));
    expect(covered(h, 'pr-conflict')).toBeNull();
    expect(h.ledger.coveringDecision({ subject: `job:${h.jobId}`, signal: 'pr-conflict', basis: 'status:done', now: NOW })).toBeNull();
  });
});
