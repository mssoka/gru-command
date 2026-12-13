import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GruCommandConfig } from '../src/config.js';
import { createSilasAutopilotOps } from '../src/dispatch/silas-autopilot-ops.js';
import { runSilasAutopilot, type SilasAutopilotOps } from '../src/dispatch/silas-autopilot.js';
import type { SilasOpsDigest } from '../src/dispatch/silas-driver.js';
import type { WorktreePort } from '../src/dispatch/worktree-port.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, type WorktreeRecord } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { DISK_EVENTS, DISK_RECLAIM_KIND, DiskFloorGate, DiskService, GIB } from '../src/maintenance/disk.js';
import { NotificationCenter } from '../src/notifications/center.js';
import type { WorktreeManager } from '../src/worktrees/manager.js';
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

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gru-release-protection-'));
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  cleanups.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const jobId = 'synthetic-job';
  const laneId = 'synthetic-primary-lane';
  ledger.addJob({ id: jobId, repo: 'fixture', title: 'Synthetic release' });
  ledger.setJobStatus(jobId, 'working');
  ledger.setJobStatus(jobId, 'in-review');
  ledger.setJobStatus(jobId, 'merged');
  ledger.registerWorktree({ id: laneId, kind: 'job', jobId, repoPath: join(dir, 'repo'), repoName: 'fixture', path: join(dir, 'lane'), branch: 'gru/synthetic', sha: 'a'.repeat(40) });
  vi.setSystemTime(new Date(NOW));
  const effects: { readonly worktreeId: string; readonly requireReleaseProofs?: boolean; readonly diskBudget?: boolean }[] = [];
  const manager = {
    getWorktree: (id: string) => ledger.getWorktree(id),
    listWorktrees: (opts: { jobId?: string; status?: string } = {}) => ledger.listWorktrees(opts),
    isSlim: () => false,
    release: async (input: { worktreeId: string; requireReleaseProofs?: boolean; diskBudget?: boolean }) => {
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
  return h.ledger.coveringDecision({ subject: `job:${h.jobId}`, signal, basis: 'status:merged' });
}

function receipts(h: Fixture) {
  return h.ledger.listJobEventsByKinds(h.jobId, ['silas.lane-released']);
}

function digest(h: Fixture): SilasOpsDigest {
  return {
    computedAt: NOW, trigger: 'fixture', deliveredWithoutPr: [], prWithoutReview: [],
    verdictsAwaitingDirective: [], stalledWorking: [], minionErrors: [], verificationFailures: [],
    verificationWaits: [], providerRecoveryPending: [], conflictingPrs: [],
    releaseEligible: [{ jobId: h.jobId, repo: 'fixture', status: 'merged', branch: 'gru/synthetic' }],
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

async function direct(h: Fixture, body: Record<string, unknown>) {
  const endpoint = createWorktreeServer({
    config: { auth: { token: TOKEN } } as GruCommandConfig,
    ledger: h.ledger,
    manager: h.manager as unknown as WorktreeManager,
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
      preserves: join(h.dir, 'preserves'), probes: join(h.dir, 'probes'), ledger: join(h.dir, 'ledger'), logs: join(h.dir, 'logs'),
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

describe('durable sweep-ack release protection (synthetic effects)', () => {
  it.each([['exact basis', 'status:merged'], ['basisless', null]] as const)(
    '%s hold survives newer expired monitoring on planner, final ops, direct selectors and automatic housekeeping', async (_label, basis) => {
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
    },
  );

  it('automatic reclaim under pressure also names the old hold and does not call the release port', async () => {
    const h = fixture();
    const durable = decision(h);
    decision(h, { recheckAt: PAST });
    await disk(h, { pressure: true }).check('fixture');
    expect(diskSteps(h)).toMatchObject([{ step: 'release', outcome: 'skipped', reason: expect.stringContaining(durable.id) }]);
    await assertNoRelease(h);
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

  it('re-proves a hold installed after planning, using the actual merged status rather than the caller triple', async () => {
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
});
