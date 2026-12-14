import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GruCommandConfig } from '../src/config.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, type WorktreeRecord } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { WorktreeManager } from '../src/worktrees/manager.js';
import { createWorktreeServer } from '../src/worktrees/server.js';

// The release path and both manager locks are real. Custody and the actual
// destructive effect are replaced only in this file: there is no Git repo,
// linked worktree, live cleanup, or provider. Other suites exercise custody.
vi.mock('../src/worktrees/handoff.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/worktrees/handoff.js')>();
  return {
    ...original,
    rememberManagedLane: (lane: WorktreeRecord) => lane,
    captureCleanupHandoff: () => () => {},
  };
});

const NOW = '2030-01-01T00:00:00.000Z';
const PAST = '2029-12-31T23:59:00.000Z';
const SHA = 'a'.repeat(40);
const TOKEN = 'synthetic-release-token';
const cleanup: (() => void)[] = [];

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) }));
afterEach(() => {
  vi.restoreAllMocks();
  while (cleanup.length > 0) cleanup.pop()!();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

/** Private seams only replace custody/proof I/O and the actual removal, not
 * releaseLane, its lock waits, the release guard, or its receipt/state tail. */
interface ManagerSeams {
  withLaneLock<T>(laneId: string, run: () => Promise<T>): Promise<T>;
  withRepoLock<T>(repoPath: string, run: () => Promise<T>): Promise<T>;
  laneAdminGone(row: WorktreeRecord): boolean;
  assertNoOperationInProgress(row: WorktreeRecord): void;
  assertNotSparse(row: WorktreeRecord): void;
  assertSubmoduleWork(): { readonly discarded: readonly never[]; readonly untracked: readonly string[] };
  assertAutomaticReleaseProofsAsync(): Promise<{ readonly freshHead: string; readonly freshRemoteBranch: string | null }>;
  preserveUntracked(): Promise<null>;
  preserveRemains(): Promise<null>;
  buildSnapshot(): null;
  assertRemovalSettled(): void;
  resolveBase(): { readonly sha: string };
  disposeBudgetBranch(): 'none';
  removeWorktree(row: WorktreeRecord): void;
  removeWorktreeOffLoop(row: WorktreeRecord): Promise<string>;
  removeLaneRemains(row: WorktreeRecord): void;
}

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'gru-boundary-fixture-'));
  const repo = join(dir, 'repo');
  const lanePath = join(dir, 'lane');
  mkdirSync(repo);
  mkdirSync(lanePath);
  const db = new LedgerDb(dir);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  cleanup.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const jobId = 'synthetic-boundary-job';
  const laneId = 'synthetic-boundary-primary';
  ledger.addJob({ id: jobId, repo: 'fixture', title: 'Synthetic boundary' });
  ledger.setJobStatus(jobId, 'working');
  ledger.setJobStatus(jobId, 'in-review');
  ledger.setJobStatus(jobId, 'merged');
  ledger.registerWorktree({ id: laneId, kind: 'job', jobId, repoPath: repo, repoName: 'fixture', path: lanePath, sha: SHA });
  const manager = new WorktreeManager({
    ledger, root: join(dir, 'lanes'), preserveRoot: join(dir, 'preserves'),
    setupTimeoutMs: 1_000, enumerateProcesses: () => [],
  });
  const seams = manager as unknown as ManagerSeams;
  const adminGone = vi.spyOn(seams, 'laneAdminGone').mockReturnValue(false);
  const operations = vi.spyOn(seams, 'assertNoOperationInProgress').mockImplementation(() => {});
  vi.spyOn(seams, 'assertNotSparse').mockImplementation(() => {});
  vi.spyOn(seams, 'assertSubmoduleWork').mockReturnValue({ discarded: [], untracked: [] });
  vi.spyOn(seams, 'assertAutomaticReleaseProofsAsync').mockResolvedValue({ freshHead: SHA, freshRemoteBranch: null });
  const preserve = vi.spyOn(seams, 'preserveUntracked').mockResolvedValue(null);
  const preserveRemains = vi.spyOn(seams, 'preserveRemains').mockResolvedValue(null);
  vi.spyOn(seams, 'buildSnapshot').mockReturnValue(null);
  vi.spyOn(seams, 'assertRemovalSettled').mockImplementation(() => {});
  vi.spyOn(seams, 'resolveBase').mockReturnValue({ sha: SHA });
  vi.spyOn(seams, 'disposeBudgetBranch').mockReturnValue('none');
  const effects: string[] = [];
  const remove = vi.spyOn(seams, 'removeWorktree').mockImplementation(() => { effects.push('sync'); });
  const removeOffLoop = vi.spyOn(seams, 'removeWorktreeOffLoop').mockImplementation(() => {
    effects.push('async');
    return Promise.resolve('');
  });
  const removeRemains = vi.spyOn(seams, 'removeLaneRemains').mockImplementation(() => { effects.push('remains'); });
  return { ledger, manager, seams, jobId, laneId, repo, effects, adminGone, operations, preserve, preserveRemains, remove, removeOffLoop, removeRemains };
}

type Fixture = ReturnType<typeof fixture>;

function addMaskedHold(h: Fixture) {
  const common = { subject: `job:${h.jobId}`, decision: 'hold' as const, covers: ['sweep-ack'], basisFingerprint: 'status:merged', by: 'owner' as const };
  const hold = h.ledger.recordDecision({ ...common, reason: 'Synthetic durable hold' });
  h.ledger.recordDecision({ ...common, reason: 'Synthetic expired monitor', recheckAt: PAST });
  expect(h.ledger.coveringDecision({ subject: common.subject, signal: 'sweep-ack', basis: 'status:merged' })).toBeNull();
  return hold;
}

function successEvents(h: Fixture) {
  return h.ledger.listJobEventsByKinds(h.jobId, ['worktree.swept', 'silas.lane-released']);
}

function assertRetained(h: Fixture) {
  expect(h.effects).toEqual([]);
  expect(h.ledger.getWorktree(h.laneId)?.status).toBe('active');
  expect(successEvents(h)).toEqual([]);
}

async function direct(h: Fixture, body: Record<string, unknown>) {
  const endpoint = createWorktreeServer({ config: { auth: { token: TOKEN } } as GruCommandConfig, ledger: h.ledger, manager: h.manager });
  const server: Server = createServer((req, res) => {
    if (!endpoint.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) res.writeHead(404).end();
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

function unattended(h: Fixture, diskBudget = false) {
  return h.manager.release({ worktreeId: h.laneId, respectDurableSweepAckHold: true, onLiveProcess: 'refuse', ...(diskBudget ? { diskBudget: true, requireReleaseProofs: true } : {}) });
}

describe('durable sweep-ack at the manager removal boundary', () => {
  it('accepts a hold while waiting for the lane lock and refuses the direct Silas effect', async () => {
    const h = fixture();
    const acquired = deferred<void>();
    const unlock = deferred<void>();
    const occupying = h.seams.withLaneLock(h.laneId, async () => { acquired.resolve(); await unlock.promise; });
    await acquired.promise;
    const called = deferred<void>();
    const release = h.manager.release.bind(h.manager);
    vi.spyOn(h.manager, 'release').mockImplementation((input) => { called.resolve(); return release(input); });
    const pending = direct(h, { worktree_id: h.laneId, by: 'silas', rule_id: 'sweep-ack' });
    await called.promise;
    const hold = addMaskedHold(h);
    unlock.resolve();
    const response = await pending;
    await occupying;
    expect(response.status).toBe(409);
    expect(JSON.stringify(response.json)).toContain(hold.id);
    assertRetained(h);
  });

  it('accepts a hold while waiting for the repository lock and refuses removal', async () => {
    const h = fixture();
    const acquired = deferred<void>();
    const unlock = deferred<void>();
    const occupying = h.seams.withRepoLock(h.repo, async () => { acquired.resolve(); await unlock.promise; });
    await acquired.promise;
    const reached = deferred<void>();
    h.operations.mockImplementation(() => { reached.resolve(); });
    const pending = unattended(h);
    await reached.promise;
    const hold = addMaskedHold(h);
    unlock.resolve();
    await expect(pending).rejects.toThrow(hold.id);
    await occupying;
    assertRetained(h);
  });

  it('accepts a hold during asynchronous preservation and refuses the direct Silas effect', async () => {
    const h = fixture();
    const entered = deferred<void>();
    const resume = deferred<void>();
    h.preserve.mockImplementation(async () => { entered.resolve(); await resume.promise; return null; });
    const pending = direct(h, { job_id: h.jobId, by: 'silas', rule_id: 'sweep-ack' });
    await entered.promise;
    const hold = addMaskedHold(h);
    resume.resolve();
    const response = await pending;
    expect(response.status).toBe(409);
    expect(JSON.stringify(response.json)).toContain(hold.id);
    assertRetained(h);
  });

  it('accepts a hold during preparation before an asynchronous disk-budget removal', async () => {
    const h = fixture();
    const entered = deferred<void>();
    const resume = deferred<void>();
    h.preserve.mockImplementation(async () => { entered.resolve(); await resume.promise; return null; });
    const pending = unattended(h, true);
    await entered.promise;
    const hold = addMaskedHold(h);
    resume.resolve();
    await expect(pending).rejects.toThrow(hold.id);
    expect(h.removeOffLoop).not.toHaveBeenCalled();
    assertRetained(h);
  });

  it('checks again after preserving remnants before their removal starts', async () => {
    const h = fixture();
    h.adminGone.mockReturnValue(true);
    const entered = deferred<void>();
    const resume = deferred<void>();
    h.preserveRemains.mockImplementation(async () => { entered.resolve(); await resume.promise; return null; });
    const pending = unattended(h);
    await entered.promise;
    const hold = addMaskedHold(h);
    resume.resolve();
    await expect(pending).rejects.toThrow(hold.id);
    expect(h.removeRemains).not.toHaveBeenCalled();
    assertRetained(h);
  });

  it('an otherwise eligible direct Silas release starts its fake effect and records success', async () => {
    const h = fixture();
    const response = await direct(h, { job_id: h.jobId, by: 'silas', rule_id: 'sweep-ack' });
    expect(response.status).toBe(200);
    expect(h.effects).toEqual(['sync']);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
    expect(successEvents(h).map((event) => event.kind).sort()).toEqual(['silas.lane-released', 'worktree.swept']);
  });

  it('an otherwise eligible disk-budget release starts its fake async effect and records success', async () => {
    const h = fixture();
    const result = await unattended(h, true);
    expect(result.status).toBe('swept');
    expect(h.effects).toEqual(['async']);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
    expect(successEvents(h).map((event) => event.kind)).toEqual(['worktree.swept']);
  });

  it('does not yield between the final durable lookup and starting async removal', async () => {
    const h = fixture();
    const order: string[] = [];
    let recorded = false;
    const lookup = h.ledger.findDurableSweepAckDecision.bind(h.ledger);
    vi.spyOn(h.ledger, 'findDurableSweepAckDecision').mockImplementation((query) => {
      const result = lookup(query);
      queueMicrotask(() => { addMaskedHold(h); recorded = true; order.push('hold'); });
      return result;
    });
    h.removeOffLoop.mockImplementation(() => { h.effects.push('async'); order.push('removal'); return Promise.resolve(''); });
    expect((await unattended(h, true)).status).toBe('swept');
    expect(recorded).toBe(true);
    expect(order).toEqual(['removal', 'hold']);
    expect(h.effects).toEqual(['async']);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
    expect(successEvents(h).map((event) => event.kind)).toEqual(['worktree.swept']);
  });

  it('a hold recorded after async removal started does not undo its completed reconciliation', async () => {
    const h = fixture();
    const started = deferred<void>();
    const finish = deferred<string>();
    h.removeOffLoop.mockImplementation(() => { h.effects.push('async'); started.resolve(); return finish.promise; });
    const pending = unattended(h, true);
    await started.promise;
    const hold = addMaskedHold(h);
    expect(h.ledger.getDecision(hold.id)?.clearedAt).toBeNull();
    finish.resolve('');
    expect((await pending).status).toBe('swept');
    expect(h.effects).toEqual(['async']);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
    expect(successEvents(h).map((event) => event.kind)).toEqual(['worktree.swept']);
  });

  it('a hold after async removal starts does not interrupt its partial-removal reconciliation', async () => {
    const h = fixture();
    const started = deferred<void>();
    const finish = deferred<string>();
    h.removeOffLoop.mockImplementation(() => { h.effects.push('async'); started.resolve(); return finish.promise; });
    const pending = unattended(h, true);
    await started.promise;
    addMaskedHold(h);
    h.adminGone.mockReturnValue(true);
    finish.reject(new Error('synthetic partial removal'));
    expect((await pending).status).toBe('swept');
    expect(h.effects).toEqual(['async', 'remains']);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
    expect(successEvents(h).map((event) => event.kind)).toEqual(['worktree.swept']);
  });

  it('a plain operator release retains its existing controls despite the durable hold', async () => {
    const h = fixture();
    addMaskedHold(h);
    const response = await direct(h, { worktree_id: h.laneId });
    expect(response.status).toBe(200);
    expect(h.effects).toEqual(['sync']);
    expect(h.ledger.getWorktree(h.laneId)?.status).toBe('swept');
    expect(successEvents(h).map((event) => event.kind)).toEqual(['worktree.swept']);
  });
});
