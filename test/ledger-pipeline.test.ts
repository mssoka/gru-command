import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, PipelineConflictError } from '../src/ledger/api.js';
import { LedgerDb, MIGRATIONS } from '../src/ledger/db.js';
import {
  evaluatePipelineEntry,
  pipelineBlockingReason,
  pipelineCorrectionVersion,
  prerequisiteCyclePath,
  type PipelineCapacityView,
  type PipelineEntryRecord,
} from '../src/ledger/pipeline.js';

/**
 * Durable pipeline queue — ledger boundary: idempotent enqueue with
 * immutable briefs, atomic claims, prerequisite milestones/reasons,
 * holds/cancel, and the evaluated board projection.
 */

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
});

function boot(): { db: LedgerDb; ledger: LedgerApi } {
  const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-ledger-'));
  cleanupDirs.push(dir);
  const db = new LedgerDb(dir);
  const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
  return { db, ledger };
}

const FULL_CAPACITY: PipelineCapacityView = { capacity: 4, occupied: 0, queued: 0, available: 4 };

function enqueue(ledger: LedgerApi, id: string, overrides: Record<string, unknown> = {}): PipelineEntryRecord {
  return ledger.enqueuePipelineEntry({
    id,
    repoPath: '/tmp/demo',
    title: `Entry ${id}`,
    briefing: `Briefing for ${id}`,
    ...overrides,
  }).record;
}

function entryOf(ledger: LedgerApi, id: string): PipelineEntryRecord {
  const record = ledger.getPipelineEntry(id);
  if (record === null) throw new Error(`missing entry ${id}`);
  return record;
}

describe('pipeline ledger — enqueue identity and immutability', () => {
  it('persists a durable waiting entry with order, priority and hold, emitting one event', () => {
    const { db, ledger } = boot();
    const record = enqueue(ledger, 'pipe-a', { priority: 2 });
    expect(record.state).toBe('waiting');
    expect(record.priority).toBe(2);
    expect(record.enqueueSeq).toBe(1);
    expect(record.holdReason).toBeNull();
    expect(record.repo).toBe('demo');
    const second = enqueue(ledger, 'pipe-b');
    expect(second.enqueueSeq).toBe(2);
    expect(second.priority).toBe(5);
    const held = enqueue(ledger, 'pipe-c', { holdReason: 'owner is deciding' });
    expect(held.holdReason).toBe('owner is deciding');
    const events = ledger.listEvents({ limit: 10 }).filter((event) => event.kind === 'pipeline.enqueued');
    expect(events).toHaveLength(3);
    expect(ledger.listPipelineEntries().map((entry) => entry.id)).toEqual(['pipe-a', 'pipe-b', 'pipe-c']);
    db.close();
  });

  it('replays an identical request to the SAME durable row without a second entry or event', () => {
    const { db, ledger } = boot();
    const first = enqueue(ledger, 'pipe-a', { requestId: 'req-1' });
    const replay = ledger.enqueuePipelineEntry({
      id: 'pipe-a',
      requestId: 'req-1',
      repoPath: '/tmp/demo',
      title: 'Entry pipe-a',
      briefing: 'Briefing for pipe-a',
    });
    expect(replay.created).toBe(false);
    expect(replay.record.id).toBe(first.id);
    expect(ledger.listPipelineEntries()).toHaveLength(1);
    expect(ledger.listEvents({ limit: 10 }).filter((event) => event.kind === 'pipeline.enqueued')).toHaveLength(1);
    db.close();
  });

  it('refuses a changed replay, an occupied id/request pair and a job-id collision', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a', { requestId: 'req-1' });
    expect(() =>
      ledger.enqueuePipelineEntry({
        id: 'pipe-a',
        requestId: 'req-1',
        repoPath: '/tmp/demo',
        title: 'Entry pipe-a',
        briefing: 'CHANGED BRIEFING',
      }),
    ).toThrow(PipelineConflictError);
    expect(() => enqueue(ledger, 'pipe-a', { requestId: 'req-2' })).toThrow(PipelineConflictError);
    ledger.addJob({ id: 'pipe-job', repo: 'demo', title: 'Existing job' });
    expect(() => enqueue(ledger, 'pipe-job')).toThrow(PipelineConflictError);
    expect(entryOf(ledger, 'pipe-a').briefing).toBe('Briefing for pipe-a');
    db.close();
  });

  it('keeps a profile-less request\'s payload hash as it was, and makes a named profile part of the accepted payload (#799)', () => {
    const { db, ledger } = boot();
    // The canonical payload a request was accepted with before entries
    // carried a profile: a replay accepted then must keep this hash.
    const before = createHash('sha256').update(JSON.stringify({
      id: 'pipe-old', repo_path: '/tmp/demo', repo: 'demo', title: 'Entry pipe-old', briefing: 'Briefing for pipe-old',
      priority: 5, prerequisites: [], exclusive_scopes: [], hold_reason: null,
    })).digest('hex');
    const old = enqueue(ledger, 'pipe-old');
    expect(old.payloadHash).toBe(before);
    expect(old.profile).toBeNull();
    expect(enqueue(ledger, 'pipe-old', { profile: null }).payloadHash).toBe(before);

    const named = enqueue(ledger, 'pipe-look', { profile: 'designer' });
    expect(named.profile).toBe('designer');
    expect(named.payloadHash).not.toBe(createHash('sha256').update(JSON.stringify({
      id: 'pipe-look', repo_path: '/tmp/demo', repo: 'demo', title: 'Entry pipe-look', briefing: 'Briefing for pipe-look',
      priority: 5, prerequisites: [], exclusive_scopes: [], hold_reason: null,
    })).digest('hex'));
    expect(ledger.latestEventOfKind('pipeline.enqueued')?.payload).toMatchObject({ entry_id: 'pipe-look', profile: 'designer' });
    // The same profile replays; another profile, or none, is changed content.
    expect(ledger.enqueuePipelineEntry({ id: 'pipe-look', repoPath: '/tmp/demo', title: 'Entry pipe-look', briefing: 'Briefing for pipe-look', profile: 'designer' }).created).toBe(false);
    expect(() => enqueue(ledger, 'pipe-look', { profile: 'engineer' })).toThrow(PipelineConflictError);
    expect(() => enqueue(ledger, 'pipe-look')).toThrow(PipelineConflictError);
    expect(() => enqueue(ledger, 'pipe-blank', { profile: '  ' })).toThrow(/profile must be a non-empty task profile name/u);
    expect(ledger.getPipelineEntry('pipe-blank')).toBeNull();
    db.close();
  });

  it('migrates a ledger from before migration 51: its entries keep their hash and read no profile, and new ones can name one (#799)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-ledger-'));
    cleanupDirs.push(dir);
    const old = new LedgerDb(dir, { migrations: MIGRATIONS.slice(0, 50) });
    const oldLedger = new LedgerApi(old.handle);
    const accepted = enqueue(oldLedger, 'pipe-before');
    // Before the column exists, a profile cannot be stored: refused loudly.
    expect(() => enqueue(oldLedger, 'pipe-named-early', { profile: 'designer' })).toThrow(/profile/u);
    expect(oldLedger.getPipelineEntry('pipe-named-early')).toBeNull();
    old.close();
    const db = new LedgerDb(dir);
    expect(MIGRATIONS.at(-1)).toMatchObject({ id: 51, name: 'pipeline-entry-profile' });
    const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
    const migrated = entryOf(ledger, 'pipe-before');
    expect(migrated.profile).toBeNull();
    expect(migrated.payloadHash).toBe(accepted.payloadHash);
    expect(ledger.enqueuePipelineEntry({ id: 'pipe-before', repoPath: '/tmp/demo', title: 'Entry pipe-before', briefing: 'Briefing for pipe-before' }).created).toBe(false);
    expect(enqueue(ledger, 'pipe-after', { profile: 'quick' }).profile).toBe('quick');
    db.close();
  });

  it('allows a forward prerequisite but refuses a cycle and self-dependency', () => {
    const { db, ledger } = boot();
    // Forward references are allowed: a dependency may be enqueued later.
    enqueue(ledger, 'pipe-a', { prerequisites: [{ id: 'pipe-c', milestone: 'admitted' }] });
    enqueue(ledger, 'pipe-b', { prerequisites: [{ id: 'pipe-a', milestone: 'admitted' }] });
    // pipe-c waiting for pipe-b would close a cycle (a → c, b → a, c → b).
    // The check reads what the prerequisites reach, by id, not the queue.
    const lists = vi.spyOn(ledger, 'listPipelineEntries');
    expect(() =>
      ledger.enqueuePipelineEntry({
        id: 'pipe-c',
        repoPath: '/tmp/demo',
        title: 'Cycle',
        briefing: 'Cycle',
        prerequisites: [{ id: 'pipe-b', milestone: 'admitted' }],
      }),
    ).toThrow(PipelineConflictError);
    expect(() =>
      ledger.enqueuePipelineEntry({
        id: 'pipe-self',
        repoPath: '/tmp/demo',
        title: 'Self',
        briefing: 'Self',
        prerequisites: [{ id: 'pipe-self', milestone: 'admitted' }],
      }),
    ).toThrow(/cannot depend on itself/);
    expect(lists).not.toHaveBeenCalled();
    db.close();
  });

  it('walks each prerequisite once when it looks for a cycle, so a ladder of waits (a big plan\'s build order) is checked at once', () => {
    const { db, ledger } = boot();
    // Each rung waits on the 8 before it: the paths down the ladder grow
    // about twofold per rung, its entries by one.
    const rungs = 22;
    for (let rung = 0; rung < rungs; rung += 1) {
      const below = Array.from({ length: Math.min(rung, 8) }, (_, back) => ({ id: `rung-${rung - 1 - back}`, milestone: 'admitted' }));
      enqueue(ledger, `rung-${rung}`, { prerequisites: below });
    }
    const byId = new Map(ledger.listPipelineEntries().map((entry) => [entry.id, entry] as const));
    let reads = 0;
    const counted = { get: (id: string): PipelineEntryRecord | undefined => ((reads += 1), byId.get(id)) };
    const top = byId.get(`rung-${rungs - 1}`)!;
    expect([prerequisiteCyclePath(top, counted), reads <= rungs]).toEqual([null, true]);
    // A loop through the whole ladder is still found, with its path.
    const looped = new Map(byId).set('rung-0', { ...byId.get('rung-0')!, prerequisites: [{ id: top.id, milestone: 'admitted' }] });
    reads = 0;
    const path = prerequisiteCyclePath(top, { get: (id) => ((reads += 1), looped.get(id)) });
    expect([path?.[0], path?.at(-2), path?.at(-1), reads <= rungs]).toEqual([top.id, 'rung-0', top.id, true]);
    db.close();
  });
});

describe('pipeline ledger — claims and admission', () => {
  it('claims atomically: one admitting claim, replays return null, holds refuse', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a', { holdReason: 'hold first' });
    expect(ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' })).toBeNull();
    ledger.clearPipelineHold({ id: 'pipe-a' });
    const claimed = ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    expect(claimed?.state).toBe('admitting');
    expect(claimed?.claim?.holder).toBe('silas');
    expect(ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' })).toBeNull();
    expect(() => ledger.cancelPipelineEntry({ id: 'pipe-a', reason: 'nope' })).toThrow(/live admission claim/);
    expect(() => ledger.holdPipelineEntry({ id: 'pipe-a', reason: 'nope' })).toThrow(/live admission claim/);
    db.close();
  });

  it('enforces the hold text bound, the hold/clear state matrix and the exclusive-scope bounds the doc states', () => {
    const { db, ledger } = boot();
    // Enqueue trims and cuts the hold reason to 500 characters.
    const held = enqueue(ledger, 'pipe-hold', { holdReason: `  ${'x'.repeat(600)}  ` });
    expect(held.holdReason).toBe('x'.repeat(500));
    // Holding a waiting entry replaces the reason; clear-hold is idempotent.
    expect(ledger.holdPipelineEntry({ id: 'pipe-hold', reason: 'second', by: 'gru' }).holdReason).toBe('second');
    expect(ledger.clearPipelineHold({ id: 'pipe-hold' }).holdReason).toBeNull();
    expect(ledger.clearPipelineHold({ id: 'pipe-hold' }).holdReason).toBeNull();
    // A cancelled entry refuses hold and clear-hold; a failed one refuses all three.
    enqueue(ledger, 'pipe-cancel');
    ledger.cancelPipelineEntry({ id: 'pipe-cancel', reason: 'withdrawn' });
    expect(() => ledger.holdPipelineEntry({ id: 'pipe-cancel', reason: 'nope' })).toThrow(/cancelled/);
    expect(() => ledger.clearPipelineHold({ id: 'pipe-cancel' })).toThrow(/cancelled/);
    enqueue(ledger, 'pipe-fail');
    ledger.claimPipelineEntry({ id: 'pipe-fail', holder: 'silas' });
    ledger.releasePipelineClaim({ id: 'pipe-fail', reason: 'admission failed: boom', outcome: 'failed' });
    expect(() => ledger.holdPipelineEntry({ id: 'pipe-fail', reason: 'nope' })).toThrow(/failed/);
    expect(() => ledger.clearPipelineHold({ id: 'pipe-fail' })).toThrow(/failed/);
    expect(() => ledger.cancelPipelineEntry({ id: 'pipe-fail', reason: 'nope' })).toThrow(/failed/);
    // An admitted entry is the job's; the queue refuses all three.
    enqueue(ledger, 'pipe-admit');
    ledger.claimPipelineEntry({ id: 'pipe-admit', holder: 'silas' });
    ledger.addJob({ id: 'pipe-admit', repo: 'demo', title: 'Entry pipe-admit', briefing: 'Briefing for pipe-admit' });
    ledger.markPipelineAdmitted({ id: 'pipe-admit', jobId: 'pipe-admit' });
    expect(() => ledger.holdPipelineEntry({ id: 'pipe-admit', reason: 'nope' })).toThrow(/admitted/);
    expect(() => ledger.clearPipelineHold({ id: 'pipe-admit' })).toThrow(/admitted/);
    expect(() => ledger.cancelPipelineEntry({ id: 'pipe-admit', reason: 'nope' })).toThrow(/admitted/);
    // Exclusive scopes: the 200-character boundary, padding and duplicates.
    expect(() => enqueue(ledger, 'pipe-scope-ok', { exclusiveScopes: ['s'.repeat(200)] })).not.toThrow();
    expect(() => enqueue(ledger, 'pipe-scope-long', { exclusiveScopes: ['s'.repeat(201)] })).toThrow(/200/);
    expect(() => enqueue(ledger, 'pipe-scope-pad', { exclusiveScopes: [' scoped'] })).toThrow(/whitespace-padded/);
    expect(() => enqueue(ledger, 'pipe-scope-dup', { exclusiveScopes: ['a', 'a'] })).toThrow(/listed twice/);
    db.close();
  });

  it('admits only against a job that carries the exact accepted briefing', () => {
    const { db, ledger } = boot();
    const entry = enqueue(ledger, 'pipe-a');
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    expect(() => ledger.markPipelineAdmitted({ id: 'pipe-a', jobId: 'pipe-a' })).toThrow(/requires job/);
    ledger.addJob({ id: 'pipe-a', repo: 'demo', title: 'Entry pipe-a', briefing: 'different' });
    expect(() => ledger.markPipelineAdmitted({ id: 'pipe-a', jobId: 'pipe-a' })).toThrow(/briefing\/repository/);
    ledger.setJobBriefing('pipe-a', entry.briefing);
    const admitted = ledger.markPipelineAdmitted({ id: 'pipe-a', jobId: 'pipe-a' });
    expect(admitted.state).toBe('admitted');
    expect(admitted.jobId).toBe('pipe-a');
    // Idempotent replay.
    expect(ledger.markPipelineAdmitted({ id: 'pipe-a', jobId: 'pipe-a' }).state).toBe('admitted');
    db.close();
  });

  it('release outcomes: requeue counts a failure, reconciled does not, failed is terminal', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a');
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    const requeued = ledger.releasePipelineClaim({
      id: 'pipe-a',
      reason: 'admission failed: boom',
      outcome: 'requeue',
      note: 'attempt 1/3',
    });
    expect(requeued.state).toBe('waiting');
    expect(requeued.failureCount).toBe(1);
    expect(requeued.failureReason).toContain('boom');
    expect(ledger.releasePipelineClaim({ id: 'pipe-a', reason: 'same', outcome: 'requeue' }).failureCount).toBe(1);
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    const reconciled = ledger.releasePipelineClaim({
      id: 'pipe-a',
      reason: 'service restart during admission',
      outcome: 'reconciled',
      note: 'no evidence',
    });
    expect(reconciled.failureCount).toBe(1);
    expect(reconciled.reconcileNote).toBe('no evidence');
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    const failed = ledger.releasePipelineClaim({ id: 'pipe-a', reason: 'admission failed: nope', outcome: 'failed' });
    expect(failed.state).toBe('failed');
    expect(failed.failureCount).toBe(2);
    expect(() => ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' })).not.toThrow();
    expect(ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' })).toBeNull();
    db.close();
  });

  it('a deferred release records the gate wait without counting a failure (#551)', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a');
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    const deferred = ledger.releasePipelineClaim({
      id: 'pipe-a',
      reason: 'review pending',
      outcome: 'deferred',
      deferReason: 'briefing_review_pending: review r1 has no verdict yet',
    });
    expect(deferred.state).toBe('waiting');
    expect(deferred.deferReason).toBe('briefing_review_pending: review r1 has no verdict yet');
    expect(deferred.failureCount).toBe(0);
    expect(deferred.failureReason).toBeNull();
    expect(deferred.claim).toBeNull();
    expect(ledger.listEvents({ limit: 10 }).filter((event) => event.kind === 'pipeline.deferred')).toHaveLength(1);
    // The reason is mandatory and never rides a non-deferred release.
    expect(() => ledger.releasePipelineClaim({ id: 'pipe-a', reason: 'no reason', outcome: 'deferred' })).toThrow(/defer reason/u);
    expect(() =>
      ledger.releasePipelineClaim({ id: 'pipe-a', reason: 'wrong outcome', outcome: 'reconciled', deferReason: 'x: y' }),
    ).toThrow(/only a deferred/u);
    db.close();
  });

  it('clears a deferral when the gate admits and refreshes a changed refusal code (#551)', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a');
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    ledger.releasePipelineClaim({
      id: 'pipe-a',
      reason: 'review pending',
      outcome: 'deferred',
      deferReason: 'briefing_review_pending: no verdict yet',
    });
    const refreshed = ledger.refreshPipelineDeferReason({
      id: 'pipe-a',
      reason: 'briefing_review_not_ready: review r1 holds CHANGES-NEEDED',
    });
    expect(refreshed.state).toBe('waiting');
    expect(refreshed.deferReason).toContain('briefing_review_not_ready');
    expect(refreshed.failureCount).toBe(0);
    expect(ledger.listEvents({ limit: 10 }).filter((event) => event.kind === 'pipeline.deferred-refreshed')).toHaveLength(1);
    const cleared = ledger.clearPipelineDeferReason({ id: 'pipe-a' });
    expect(cleared.state).toBe('waiting');
    expect(cleared.deferReason).toBeNull();
    expect(ledger.listEvents({ limit: 10 }).filter((event) => event.kind === 'pipeline.deferred-cleared')).toHaveLength(1);
    // A second clear is a no-op: no event, no state change.
    ledger.clearPipelineDeferReason({ id: 'pipe-a' });
    expect(ledger.listEvents({ limit: 10 }).filter((event) => event.kind === 'pipeline.deferred-cleared')).toHaveLength(1);
    expect(() => ledger.refreshPipelineDeferReason({ id: 'pipe-a', reason: 'x: y' })).toThrow(/no deferral to refresh/u);
    db.close();
  });

  it('cancels waiting work with a durable reason and refuses to resurrect it', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a');
    const cancelled = ledger.cancelPipelineEntry({ id: 'pipe-a', reason: 'owner withdrew it', by: 'owner' });
    expect(cancelled.state).toBe('cancelled');
    expect(cancelled.failureReason).toBe('owner withdrew it');
    expect(cancelled.claim).toBeNull();
    expect(ledger.cancelPipelineEntry({ id: 'pipe-a', reason: 'again' }).state).toBe('cancelled');
    // Admitted work is owned by its job lifecycle — no queue cancellation.
    enqueue(ledger, 'pipe-b');
    ledger.claimPipelineEntry({ id: 'pipe-b', holder: 'silas' });
    ledger.addJob({ id: 'pipe-b', repo: 'demo', title: 'Entry pipe-b', briefing: 'Briefing for pipe-b' });
    ledger.markPipelineAdmitted({ id: 'pipe-b', jobId: 'pipe-b' });
    expect(() => ledger.cancelPipelineEntry({ id: 'pipe-b', reason: 'too late' })).toThrow(/admitted/);
    db.close();
  });
});

describe('pipeline ledger — evaluation, order and projection', () => {
  it('orders the projection by priority, durable sequence, then stable id', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-b', { priority: 3 });
    enqueue(ledger, 'pipe-a', { priority: 3 });
    enqueue(ledger, 'pipe-c', { priority: 1 });
    const view = ledger.pipelineBoardView(FULL_CAPACITY);
    expect(view.entries.map((entry) => entry.id)).toEqual(['pipe-c', 'pipe-b', 'pipe-a']);
    expect(view.pending).toBe(3);
    expect(view.entries[0]?.state).toBe('ready');
    expect(view.entries[0]?.reason).toBeNull();
    db.close();
  });

  it('explains holds, missing/failed prerequisites, unmet milestones and cycles', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-hold', { holdReason: 'owner deciding' });
    enqueue(ledger, 'pipe-missing', { prerequisites: [{ id: 'pipe-ghost', milestone: 'merged' }] });
    enqueue(ledger, 'pipe-dep', { prerequisites: [{ id: 'pipe-dead', milestone: 'admitted' }] });
    enqueue(ledger, 'pipe-dead');
    ledger.cancelPipelineEntry({ id: 'pipe-dead', reason: 'withdrawn' });
    enqueue(ledger, 'pipe-unmet', { prerequisites: [{ id: 'pipe-dep', milestone: 'delivered' }] });
    // Hand-crafted cycle (the API refuses to create one; a pre-existing
    // ledger row must still be explained and never executed).
    db.handle
      .prepare(
        `INSERT INTO pipeline_entries
           (id, repo_path, repo, title, briefing, briefing_hash, priority, enqueue_seq, state,
            prerequisites, exclusive_scopes, request_id, payload_hash, failure_count, queued_at, updated_at)
         VALUES (?, '/tmp/demo', 'demo', 'Cyclic A', 'a', 'h', 5, 100, 'waiting', ?, '[]', 'req-cyc-a', 'p', 0, ?, ?)`,
      )
      .run('pipe-cyc-a', JSON.stringify([{ id: 'pipe-cyc-b', milestone: 'admitted' }]), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    db.handle
      .prepare(
        `INSERT INTO pipeline_entries
           (id, repo_path, repo, title, briefing, briefing_hash, priority, enqueue_seq, state,
            prerequisites, exclusive_scopes, request_id, payload_hash, failure_count, queued_at, updated_at)
         VALUES (?, '/tmp/demo', 'demo', 'Cyclic B', 'b', 'h', 5, 101, 'waiting', ?, '[]', 'req-cyc-b', 'p', 0, ?, ?)`,
      )
      .run('pipe-cyc-b', JSON.stringify([{ id: 'pipe-cyc-a', milestone: 'admitted' }]), '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    const view = ledger.pipelineBoardView(FULL_CAPACITY);
    const reasonOf = (id: string): string | null => view.entries.find((entry) => entry.id === id)?.reason ?? null;
    expect(reasonOf('pipe-hold')).toBe('owner hold: owner deciding');
    expect(reasonOf('pipe-missing')).toBe('waiting for pipe-ghost — not enqueued');
    expect(reasonOf('pipe-dep')).toBe('prerequisite pipe-dead cancelled');
    expect(reasonOf('pipe-unmet')).toBe('waiting for pipe-dep to be delivered (now waiting)');
    expect(reasonOf('pipe-cyc-a')).toContain('dependency cycle');
    expect(reasonOf('pipe-cyc-a')).toContain('pipe-cyc-a');
    db.close();
  });

  it('says in the owner\'s words what an entry waits on: the heist by its title, its id only where no title is known, while Gru keeps the ids', () => {
    const { db, ledger } = boot();
    const admitted = (id: string, title: string, path: readonly ('working' | 'in-review')[]): void => {
      enqueue(ledger, id, { title });
      ledger.claimPipelineEntry({ id, holder: 'silas' });
      ledger.addJob({ id, repo: 'demo', title, briefing: `Briefing for ${id}` });
      ledger.markPipelineAdmitted({ id, jobId: id });
      for (const status of path) ledger.setJobStatus(id, status);
    };
    admitted('intake-b09a0551980e', 'Live updates', ['working']);
    admitted('intake-e4cf9ef86fa2', 'Shared list', ['working', 'in-review']);
    enqueue(ledger, 'pipe-offline', { title: 'Offline ticks', prerequisites: [{ id: 'intake-b09a0551980e', milestone: 'merged' }] });
    enqueue(ledger, 'pipe-quick', { title: 'Quick add', prerequisites: [{ id: 'intake-e4cf9ef86fa2', milestone: 'merged' }] });
    enqueue(ledger, 'pipe-ghostly', { title: 'Ghostly', prerequisites: [{ id: 'pipe-ghost', milestone: 'merged' }] });
    enqueue(ledger, 'pipe-dead', { title: 'Dead end' });
    ledger.cancelPipelineEntry({ id: 'pipe-dead', reason: 'withdrawn' });
    enqueue(ledger, 'pipe-after-dead', { title: 'After the dead end', prerequisites: [{ id: 'pipe-dead', milestone: 'merged' }] });
    enqueue(ledger, 'pipe-first', { title: 'First' });
    enqueue(ledger, 'pipe-second', { title: 'Second', prerequisites: [{ id: 'pipe-first', milestone: 'admitted' }] });
    enqueue(ledger, 'pipe-hold', { title: 'Held one', holdReason: 'owner deciding' });
    const view = ledger.pipelineBoardView({ ...FULL_CAPACITY, available: 0 });
    const said = (id: string): readonly [string | null, string | null | undefined] => {
      const entry = view.entries.find((row) => row.id === id);
      return [entry?.reason ?? null, entry?.words];
    };
    // The board says the heist; Gru's reason keeps the id it acts on.
    expect(said('pipe-offline')).toEqual(['waiting for intake-b09a0551980e to be merged (now working)', 'waiting for Live updates to be merged (being built now)']);
    expect(said('pipe-quick')).toEqual(['waiting for intake-e4cf9ef86fa2 to be merged (now in-review)', 'waiting for Shared list to be merged (in review now)']);
    expect(said('pipe-ghostly')).toEqual(['waiting for pipe-ghost — not enqueued', 'waiting for pipe-ghost, which is not queued']);
    expect(said('pipe-after-dead')).toEqual(['prerequisite pipe-dead cancelled', 'waiting for Dead end, which was cancelled']);
    expect(said('pipe-second')).toEqual(['waiting for pipe-first to be admitted (now waiting)', 'waiting for First to start (queued)']);
    // A hold may be Gru's or Silas's as well as the owner's: the board says
    // "on hold". What names no entry reads the same in both.
    expect(said('pipe-hold')).toEqual(['owner hold: owner deciding', 'on hold: owner deciding']);
    expect(said('pipe-first')).toEqual(['waiting for a resident worker slot (0/4 busy)', 'waiting for a resident worker slot (0/4 busy)']);
    db.close();
  });

  it('an owner hold outranks a deferral, which outranks prerequisites and scopes (#551)', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-wait', { prerequisites: [{ id: 'pipe-ghost', milestone: 'merged' }] });
    ledger.claimPipelineEntry({ id: 'pipe-wait', holder: 'silas' });
    ledger.releasePipelineClaim({
      id: 'pipe-wait',
      reason: 'review pending',
      outcome: 'deferred',
      deferReason: 'briefing_review_pending: no verdict yet',
    });
    const reasonOf = (id: string): string | null =>
      ledger.pipelineBoardView(FULL_CAPACITY).entries.find((entry) => entry.id === id)?.reason ?? null;
    expect(reasonOf('pipe-wait')).toBe('briefing_review_pending: no verdict yet');
    ledger.holdPipelineEntry({ id: 'pipe-wait', reason: 'owner deciding' });
    expect(reasonOf('pipe-wait')).toBe('owner hold: owner deciding');
    ledger.clearPipelineHold({ id: 'pipe-wait' });
    expect(reasonOf('pipe-wait')).toBe('briefing_review_pending: no verdict yet');
    db.close();
  });

  it('R13 pipeline board keeps historical-only delivery fenced until a current candidate actually lands', () => {
    const { db, ledger } = boot();
    try {
      enqueue(ledger, 'r13-parent'); enqueue(ledger, 'r13-child', { prerequisites: [{ id: 'r13-parent', milestone: 'delivered' }] });
      ledger.claimPipelineEntry({ id: 'r13-parent', holder: 'silas' });
      ledger.addJob({ id: 'r13-parent', repo: 'demo', title: 'Entry r13-parent', briefing: 'Briefing for r13-parent' });
      ledger.markPipelineAdmitted({ id: 'r13-parent', jobId: 'r13-parent' });
      ledger.setJobStatus('r13-parent', 'working'); ledger.setJobStatus('r13-parent', 'delivered');
      const historical = ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'r13-parent', payload: {
        sha: 'original-completed-head', candidate_delivery_proven: false, historical_bookkeeping_only: true,
      } });
      expect(ledger.latestCandidateDelivery('r13-parent')).toBeNull();
      expect(ledger.pipelineBoardView(FULL_CAPACITY).entries.find((row) => row.id === 'r13-child')).toMatchObject({ state: 'waiting', reason: 'waiting for r13-parent to be delivered (now delivered)' });
      ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'r13-parent', payload: { sha: 'later-current-delivered-head' } });
      expect(ledger.pipelineBoardView(FULL_CAPACITY).entries.find((row) => row.id === 'r13-child')).toMatchObject({ state: 'ready', reason: null });
      expect(ledger.getEvent(historical.seq)).toEqual(historical);
    } finally { db.close(); }
  });

  it('resolves milestones admitted/delivered/merged/done and never invents one', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a');
    enqueue(ledger, 'pipe-b', { prerequisites: [{ id: 'pipe-a', milestone: 'delivered' }] });
    enqueue(ledger, 'pipe-c', { prerequisites: [{ id: 'pipe-a', milestone: 'done' }] });
    const ready = (id: string): boolean =>
      ledger.pipelineBoardView(FULL_CAPACITY).entries.find((entry) => entry.id === id)?.reason === null;
    expect(ready('pipe-b')).toBe(false);
    // The milestone is read from the ADMITTED prerequisite's job — not
    // from a same-id row that no admission ever bound.
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    ledger.addJob({ id: 'pipe-a', repo: 'demo', title: 'Entry pipe-a', briefing: 'Briefing for pipe-a' });
    ledger.markPipelineAdmitted({ id: 'pipe-a', jobId: 'pipe-a' });
    ledger.setJobStatus('pipe-a', 'working');
    ledger.setJobStatus('pipe-a', 'delivered');
    // The delivered milestone needs DURABLE delivery proof, not status
    // alone: without a recorded job.delivered event the dependent stays
    // waiting (status-only transitions never release dependents).
    expect(ready('pipe-b')).toBe(false);
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'pipe-a', payload: {} });
    expect(ready('pipe-b')).toBe(true); // delivered milestone satisfied
    expect(ready('pipe-c')).toBe(false); // done is NOT merged/other
    ledger.setJobStatus('pipe-a', 'in-review');
    expect(ready('pipe-b')).toBe(true);
    ledger.setJobStatus('pipe-a', 'merged');
    expect(ready('pipe-b')).toBe(true);
    expect(ready('pipe-c')).toBe(false);

    // A DISCARDED prerequisite deliberately does NOT release the
    // dependent: the premise was cancelled, so the dependent stalls with
    // the discard named in its reason for the operator — never a silent
    // release of approved work.
    enqueue(ledger, 'pipe-disc');
    enqueue(ledger, 'pipe-disc-child', { prerequisites: [{ id: 'pipe-disc', milestone: 'delivered' }] });
    ledger.claimPipelineEntry({ id: 'pipe-disc', holder: 'silas' });
    ledger.addJob({ id: 'pipe-disc', repo: 'demo', title: 'Entry pipe-disc', briefing: 'Briefing for pipe-disc' });
    ledger.markPipelineAdmitted({ id: 'pipe-disc', jobId: 'pipe-disc' });
    ledger.setJobStatus('pipe-disc', 'working');
    ledger.setJobStatus('pipe-disc', 'delivered');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'pipe-disc', payload: {} });
    expect(ready('pipe-disc-child')).toBe(true);
    ledger.setJobStatus('pipe-disc', 'binned');
    expect(ready('pipe-disc-child')).toBe(false);
    expect(ledger.pipelineBoardView(FULL_CAPACITY).entries.find((entry) => entry.id === 'pipe-disc-child')?.reason)
      .toBe('waiting for pipe-disc to be delivered (now binned)');
    db.close();
  });

  it('keeps merged and done separate endings and makes delivered need a delivery on record (docs/PIPELINE.md)', () => {
    const { db, ledger } = boot();
    const admitted = (id: string, path: readonly ('working' | 'in-review' | 'merged' | 'done')[]): void => {
      enqueue(ledger, id);
      ledger.claimPipelineEntry({ id, holder: 'silas' });
      ledger.addJob({ id, repo: 'demo', title: `Entry ${id}`, briefing: `Briefing for ${id}` });
      ledger.markPipelineAdmitted({ id, jobId: id });
      for (const status of path) ledger.setJobStatus(id, status);
    };
    admitted('pipe-m', ['working', 'in-review', 'merged']);
    admitted('pipe-d', ['working', 'done']);
    for (const [dependency, milestone] of [
      ['pipe-m', 'merged'],
      ['pipe-m', 'done'],
      ['pipe-d', 'merged'],
      ['pipe-d', 'done'],
      ['pipe-d', 'delivered'],
    ] as const) {
      enqueue(ledger, `dep-${milestone}-${dependency}`, { prerequisites: [{ id: dependency, milestone }] });
    }
    const reason = (id: string): string | null =>
      ledger.pipelineBoardView(FULL_CAPACITY).entries.find((entry) => entry.id === id)?.reason ?? null;
    // A job that ends merged releases only the merged dependent; one that ends done, only the done one.
    expect(reason('dep-merged-pipe-m')).toBeNull();
    expect(reason('dep-done-pipe-m')).toBe('waiting for pipe-m to be done (now merged)');
    expect(reason('dep-done-pipe-d')).toBeNull();
    expect(reason('dep-merged-pipe-d')).toBe('waiting for pipe-d to be merged (now done)');
    // delivered accepts either ending, but only with a recorded delivery: a job that closed
    // as done without one never satisfies it.
    expect(reason('dep-delivered-pipe-d')).toBe('waiting for pipe-d to be delivered (now done)');
    ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'pipe-d', payload: {} });
    expect(reason('dep-delivered-pipe-d')).toBeNull();
    db.close();
  });

  it('never releases an admitted milestone without durable worker-start evidence', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a');
    enqueue(ledger, 'pipe-b', { prerequisites: [{ id: 'pipe-a', milestone: 'admitted' }] });
    const blocked = (): string | null =>
      ledger.pipelineBoardView(FULL_CAPACITY).entries.find((entry) => entry.id === 'pipe-b')?.reason ?? null;
    // A dispatch that committed the job row but never started a worker
    // (no agent row, no minion-spawned event) is adopted per the approved
    // matrix — but its admitted milestone cannot release a dependent
    // until worker evidence exists.
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    ledger.addJob({ id: 'pipe-a', repo: 'demo', title: 'Entry pipe-a', briefing: 'Briefing for pipe-a' });
    ledger.markPipelineAdmitted({ id: 'pipe-a', jobId: 'pipe-a' });
    expect(blocked()).toContain('waiting for pipe-a to be admitted');
    // The failed-spawn trap (Perkins r1 blocker 1): real dispatch creates
    // the worktree BEFORE spawning and retains it as swept when the spawn
    // fails — a worktree row is NOT worker-start evidence.
    ledger.registerWorktree({
      id: 'lane-pipe-a',
      kind: 'job',
      repoPath: '/tmp/demo',
      repoName: 'demo',
      path: '/tmp/demo-lane',
      sha: '0'.repeat(40),
      jobId: 'pipe-a',
    });
    ledger.setWorktreeStatus('lane-pipe-a', 'swept', 'spawn failed');
    expect(blocked()).toContain('waiting for pipe-a to be admitted');
    // A job-bound Perkins reviewer row is NOT a started worker (r2 B1).
    ledger.registerAgent({ id: 'perkins_pipe_a', role: 'perkins', sessionFile: null, jobId: 'pipe-a' });
    expect(blocked()).toContain('waiting for pipe-a to be admitted');
    // A child identity (parented, pre-spawn) is NOT a started worker.
    ledger.registerAgent({ id: 'parent-1', role: 'minion', sessionFile: null, parentage: 'top-level' });
    ledger.registerAgent({ id: 'child_pipe_a', role: 'minion', sessionFile: null, jobId: 'pipe-a', parentAgentId: 'parent-1' });
    expect(blocked()).toContain('waiting for pipe-a to be admitted');
    // A TOP-LEVEL dispatch minion (registered only after a successful
    // spawn) is real evidence and releases the dependent.
    ledger.registerAgent({ id: 'minion_pipe_a', role: 'minion', sessionFile: null, jobId: 'pipe-a', parentage: 'top-level' });
    expect(blocked()).toBeNull();
    db.close();
  });

  it('serializes shared exclusive scopes while a claim or live job holds one', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a', { exclusiveScopes: ['repo:demo'] });
    enqueue(ledger, 'pipe-b', { exclusiveScopes: ['repo:demo'] });
    enqueue(ledger, 'pipe-c');
    const view = (): ReturnType<LedgerApi['pipelineBoardView']> => ledger.pipelineBoardView(FULL_CAPACITY);
    // Waiting entries hold nothing; the CLAIM (and the live job after it)
    // is what serializes the shared scope.
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    expect(view().entries.find((entry) => entry.id === 'pipe-b')?.reason).toContain(
      'exclusive scope "repo:demo" held by pipe-a',
    );
    expect(view().entries.find((entry) => entry.id === 'pipe-c')?.reason).toBeNull();
    ledger.addJob({ id: 'pipe-a', repo: 'demo', title: 'Entry pipe-a', briefing: 'Briefing for pipe-a' });
    ledger.markPipelineAdmitted({ id: 'pipe-a', jobId: 'pipe-a' });
    expect(view().entries.find((entry) => entry.id === 'pipe-b')?.reason).toContain('held by pipe-a');
    ledger.setJobStatus('pipe-a', 'working');
    ledger.setJobStatus('pipe-a', 'delivered');
    ledger.setJobStatus('pipe-a', 'in-review');
    ledger.setJobStatus('pipe-a', 'merged');
    expect(view().entries.find((entry) => entry.id === 'pipe-b')?.reason).toBeNull();

    // A DISCARDED (binned) entry releases its exclusive scope too — the
    // stall clears instead of blocking same-scope entries forever.
    enqueue(ledger, 'pipe-bin', { exclusiveScopes: ['repo:bin'] });
    enqueue(ledger, 'pipe-bin-next', { exclusiveScopes: ['repo:bin'] });
    ledger.claimPipelineEntry({ id: 'pipe-bin', holder: 'silas' });
    ledger.addJob({ id: 'pipe-bin', repo: 'demo', title: 'Entry pipe-bin', briefing: 'Briefing for pipe-bin' });
    ledger.markPipelineAdmitted({ id: 'pipe-bin', jobId: 'pipe-bin' });
    ledger.setJobStatus('pipe-bin', 'working');
    expect(view().entries.find((entry) => entry.id === 'pipe-bin-next')?.reason).toContain('held by pipe-bin');
    ledger.setJobStatus('pipe-bin', 'binned');
    expect(view().entries.find((entry) => entry.id === 'pipe-bin-next')?.reason).toBeNull();
    db.close();
  });

  it('excludes admitted and cancelled entries from the projection (no double count)', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a');
    enqueue(ledger, 'pipe-b');
    enqueue(ledger, 'pipe-c');
    ledger.claimPipelineEntry({ id: 'pipe-a', holder: 'silas' });
    ledger.addJob({ id: 'pipe-a', repo: 'demo', title: 'Entry pipe-a', briefing: 'Briefing for pipe-a' });
    ledger.markPipelineAdmitted({ id: 'pipe-a', jobId: 'pipe-a' });
    ledger.cancelPipelineEntry({ id: 'pipe-c', reason: 'withdrawn' });
    const view = ledger.pipelineBoardView(FULL_CAPACITY);
    expect(view.entries.map((entry) => entry.id)).toEqual(['pipe-b']);
    expect(view.pending).toBe(1);
    db.close();
  });

  it('shows the honest capacity wait through the shared-budget numbers', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'pipe-a');
    const blocked = ledger.pipelineBoardView({ capacity: 4, occupied: 4, queued: 0, available: 0 });
    expect(blocked.entries[0]?.state).toBe('ready');
    expect(blocked.entries[0]?.reason).toBe('waiting for a resident worker slot (4/4 busy)');
    // Queued-ahead is NOT capacity exhaustion: slots are free, an older
    // resident admission simply owns the turn — the reason says so.
    const queuedAhead = ledger.pipelineBoardView({ capacity: 4, occupied: 1, queued: 1, available: 3 });
    expect(queuedAhead.entries[0]?.reason).toBe('waiting behind 1 older resident admission in the shared queue');
    const queuedAheadMany = ledger.pipelineBoardView({ capacity: 4, occupied: 1, queued: 2, available: 3 });
    expect(queuedAheadMany.entries[0]?.reason).toBe('waiting behind 2 older resident admissions in the shared queue');
    expect(ledger.pipelineBoardView(FULL_CAPACITY).entries[0]?.reason).toBeNull();
    db.close();
  });

  it('keeps durable order and idempotency across a reopen', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-reopen-'));
    cleanupDirs.push(dir);
    const db = new LedgerDb(dir);
    const ledger = new LedgerApi(db.handle, { bus: new EventBus({}) });
    enqueue(ledger, 'pipe-a', { priority: 4 });
    enqueue(ledger, 'pipe-b', { priority: 4, prerequisites: [{ id: 'pipe-a', milestone: 'admitted' }] });
    db.close();
    const db2 = new LedgerDb(dir);
    const ledger2 = new LedgerApi(db2.handle, { bus: new EventBus({}) });
    expect(ledger2.listPipelineEntries().map((entry) => [entry.id, entry.enqueueSeq])).toEqual([
      ['pipe-a', 1],
      ['pipe-b', 2],
    ]);
    const replay = ledger2.enqueuePipelineEntry({
      id: 'pipe-a',
      repoPath: '/tmp/demo',
      title: 'Entry pipe-a',
      briefing: 'Briefing for pipe-a',
      priority: 4,
    });
    expect(replay.created).toBe(false);
    enqueue(ledger2, 'pipe-c');
    expect(entryOf(ledger2, 'pipe-c').enqueueSeq).toBe(3);
    db2.close();
  });

  it('reports the FIRST applicable reason in the documented order when several causes apply at once', () => {
    // docs/PIPELINE.md:162-173 is normative: "the first of these that applies,
    // checked in this order". A single-cause fixture cannot tell that order from
    // any other, so this one entry carries every cause at once and peels them
    // off one at a time, asserting the reason that survives each step.
    const { db, ledger } = boot();
    const holder = enqueue(ledger, 'ord-holder', { exclusiveScopes: ['shared-scope'] });
    // A hand-made cycle: the API refuses to create one, but a pre-existing row
    // must still be explained (and must outrank a missing prerequisite).
    const writeRow = (id: string, prerequisiteId: string, scopes: string): void => {
      db.handle
        .prepare(
          `INSERT INTO pipeline_entries
             (id, repo_path, repo, title, briefing, briefing_hash, priority, enqueue_seq, state,
              prerequisites, exclusive_scopes, request_id, payload_hash, failure_count, queued_at, updated_at)
           VALUES (?, '/tmp/demo', 'demo', 'T', 'b', 'h', 5, ?, 'waiting', ?, ?, ?, 'p', 0, ?, ?)`,
        )
        .run(id, id === 'ord-target' ? 900 : 901, JSON.stringify([{ id: prerequisiteId, milestone: 'merged' }]), scopes, `req-${id}`, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    };
    writeRow('ord-target', 'ord-cycle', '["shared-scope"]');
    writeRow('ord-cycle', 'ord-target', '[]');
    // A scope is HELD only once its holder is claiming or admitted (a waiting
    // entry holds nothing), so claim it up front: every step below then has all
    // four causes present except the ones already peeled, which is what makes a
    // reordering mutant fail rather than just a missing-reason mutant.
    ledger.claimPipelineEntry({ id: 'ord-holder', holder: 'silas' });
    const context = (): Parameters<typeof pipelineBlockingReason>[1] => ({
      entries: [holder, ...(ledger.listPipelineEntries() as readonly PipelineEntryRecord[])],
      jobStatusOf: () => null,
      jobDeliveredOf: () => false,
      jobStartedOf: () => false,
      capacity: FULL_CAPACITY,
    });
    const reason = (): string | null => pipelineBlockingReason(ledger.getPipelineEntry('ord-target')!, context());

    // 1. hold outranks everything else present.
    ledger.holdPipelineEntry({ id: 'ord-target', reason: 'owner deciding', by: 'owner' });
    expect(reason()).toBe('owner hold: owner deciding');
    // 2. with the hold gone, the cycle outranks the prerequisite and the scope.
    ledger.clearPipelineHold({ id: 'ord-target', by: 'owner' });
    expect(reason()).toContain('dependency cycle');
    // 3. cycle broken by cancelling the partner: its cancelled state is the
    //    prerequisite reason, still ahead of the exclusive scope.
    ledger.cancelPipelineEntry({ id: 'ord-cycle', reason: 'withdrawn' });
    expect(reason()).toBe('prerequisite ord-cycle cancelled');
    // 4. all that is left is the scope the held entry owns.
    db.handle.prepare("UPDATE pipeline_entries SET prerequisites = '[]' WHERE id = 'ord-target'").run();
    expect(reason()).toBe('exclusive scope "shared-scope" held by ord-holder');
    db.close();
  });

  it('evaluates pure blocking reasons without a capacity context (service use)', () => {
    const { db, ledger } = boot();
    const entry = enqueue(ledger, 'pipe-a', { prerequisites: [{ id: 'pipe-b', milestone: 'merged' }] });
    const reason = pipelineBlockingReason(entry, {
      entries: [entry],
      jobStatusOf: () => null,
      jobDeliveredOf: () => false,
      jobStartedOf: () => false,
      capacity: FULL_CAPACITY,
    });
    expect(reason).toBe('waiting for pipe-b — not enqueued');
    const evaluation = evaluatePipelineEntry(entry, {
      entries: [entry],
      jobStatusOf: () => null,
      jobDeliveredOf: () => false,
      jobStartedOf: () => false,
      capacity: { capacity: 1, occupied: 1, queued: 0, available: 0 },
    });
    expect(evaluation.state).toBe('waiting');
    db.close();
  });

  it('applies the pipeline migration over an existing pre-pipeline ledger without touching old rows', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-upgrade-'));
    cleanupDirs.push(dir);
    // A ledger frozen at the pre-pipeline schema (the shape an existing
    // installation boots with).
    // The frozen ledger carries every migration before the pipeline one
    // (display-name 17 included); the pipeline migration AND any later
    // migration (the deliverable kind) are absent.
    const pre = MIGRATIONS.filter((migration) => migration.id <= 17);
    const db13 = new LedgerDb(dir, { migrations: pre });
    const ledger13 = new LedgerApi(db13.handle, { bus: new EventBus({}) });
    ledger13.addJob({ id: 'legacy-job', repo: 'demo', title: 'Legacy', briefing: 'old brief' });
    db13.close();

    // Reboot with the full migration set: the pipeline and deliverable
    // migrations apply, old rows survive, and the queue is immediately
    // usable.
    const dbFull = new LedgerDb(dir);
    const ledgerFull = new LedgerApi(dbFull.handle, { bus: new EventBus({}) });
    expect(ledgerFull.getJobWithBriefing('legacy-job')?.briefing).toBe('old brief');
    enqueue(ledgerFull, 'pipe-new');
    expect(ledgerFull.listPipelineEntries().map((entry) => entry.id)).toEqual(['pipe-new']);
    const applied = dbFull.handle.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as { id: number }[];
    expect(applied.map((row) => row.id)).toEqual(Array.from({ length: MIGRATIONS.length }, (_, index) => index + 1));
    dbFull.close();
  });

  it('adds the correction column over an existing pipeline ledger: older entries carry none and can take one (#640)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-correction-upgrade-'));
    cleanupDirs.push(dir);
    const old = new LedgerDb(dir, { migrations: MIGRATIONS.filter((migration) => migration.id <= 40) });
    enqueue(new LedgerApi(old.handle, { bus: new EventBus({}) }), 'pipe-old');
    const columns = (db: LedgerDb) => db.handle.prepare('PRAGMA table_info(pipeline_entries)').all().map((row) => row['name']);
    expect(columns(old)).not.toContain('correction');
    old.close();

    const upgraded = new LedgerDb(dir);
    const ledger = new LedgerApi(upgraded.handle, { bus: new EventBus({}) });
    expect(columns(upgraded)).toContain('correction');
    expect(entryOf(ledger, 'pipe-old').correction).toBeNull();
    const correction = { body: 'Cover the empty case too.', approval: { by: 'gru', reference: 'journal j-1200' } };
    expect(ledger.attachPipelineCorrection({ id: 'pipe-old', correction }).correction)
      .toEqual({ ...correction, supersedes: [], attachedAt: expect.any(String) });
    // The stored shape is the documented one.
    expect(JSON.parse(String(upgraded.handle.prepare('SELECT correction FROM pipeline_entries').get()?.['correction'])))
      .toEqual({ ...correction, supersedes: [], attached_at: expect.any(String) });
    upgraded.close();
  });
});

describe('pipeline id reservation and adoption identity (Perkins r3)', () => {
  it('reserves accepted ids across the direct job-creation surface, opening only to the admission claim', () => {
    const { db, ledger } = boot();
    ledger.enqueuePipelineEntry({ id: 'reserved', repoPath: '/tmp/demo', title: 'R', briefing: 'R' });
    // A direct job creation cannot take an accepted entry's id.
    expect(() =>
      ledger.addJob({ id: 'reserved', repo: 'demo', title: 'R', briefing: 'R' }),
    ).toThrow(/reserved by an accepted pipeline entry/);
    // The claim's own admission seam is allowed through (the claim is
    // persisted BEFORE the dispatch side effect).
    expect(ledger.claimPipelineEntry({ id: 'reserved', holder: 'silas-pipeline' })?.state).toBe('admitting');
    const job = ledger.addJob({ id: 'reserved', repo: 'demo', title: 'R', briefing: 'R' });
    expect(job.id).toBe('reserved');
    // Terminal queue states stay reserved: an id never becomes available
    // for a competing direct creation.
    ledger.setJobStatus('reserved', 'working');
    ledger.markPipelineAdmitted({ id: 'reserved', jobId: 'reserved' });
    expect(() =>
      ledger.addJob({ id: 'reserved', repo: 'demo', title: 'R', briefing: 'R' }),
    ).toThrow(/already exists/);
    ledger.enqueuePipelineEntry({ id: 'cancelled-id', repoPath: '/tmp/demo', title: 'C', briefing: 'C' });
    ledger.cancelPipelineEntry({ id: 'cancelled-id', reason: 'withdrawn' });
    expect(() =>
      ledger.addJob({ id: 'cancelled-id', repo: 'demo', title: 'C', briefing: 'C' }),
    ).toThrow(/reserved by an accepted pipeline entry/);
    db.close();
  });

  it('refuses adoption of a same-briefing job from a DIFFERENT repository', () => {
    const { db, ledger } = boot();
    ledger.enqueuePipelineEntry({ id: 'repo-bound', repoPath: '/tmp/alpha', title: 'A', briefing: 'same brief' });
    ledger.claimPipelineEntry({ id: 'repo-bound', holder: 'silas-pipeline' });
    ledger.addJob({ id: 'repo-bound', repo: 'beta', title: 'A', briefing: 'same brief' });
    expect(() => ledger.markPipelineAdmitted({ id: 'repo-bound', jobId: 'repo-bound' })).toThrow(
      /briefing\/repository/,
    );
    expect(ledger.getPipelineEntry('repo-bound')?.state).toBe('admitting');
    db.close();
  });

  it('rejects prerequisite ids that the enqueue identity contract could never accept', () => {
    const { db, ledger } = boot();
    expect(() =>
      ledger.enqueuePipelineEntry({
        id: 'bad-prereq',
        repoPath: '/tmp/demo',
        title: 'B',
        briefing: 'B',
        prerequisites: [{ id: 'a/b', milestone: 'done' }],
      }),
    ).toThrow(/safe 128-character record identifier/);
    // Legitimate forward references (valid ids, not yet enqueued) stay accepted.
    const entry = ledger.enqueuePipelineEntry({
      id: 'good-prereq',
      repoPath: '/tmp/demo',
      title: 'G',
      briefing: 'G',
      prerequisites: [{ id: 'future.entry-1', milestone: 'done' }],
    });
    expect(entry.record.prerequisites).toEqual([{ id: 'future.entry-1', milestone: 'done' }]);
    db.close();
  });
});

const SUPERSESSION_BRIEF = 'Goal: process refunds.\nRequirement: always return an empty list for empty history.';
const VERSION_A = {
  body: 'Return an empty list for empty history. Obsolete A-only marker: kiwi-legacy.',
  supersedes: ['original:Requirement'],
  approval: { by: 'owner-a', reference: 'approval A' },
};
const VERSION_B = {
  body: 'Return an empty list for empty history. Also cap results at fifty.',
  supersedes: ['original:Goal'],
  approval: { by: 'owner-b', reference: 'approval B' },
};

function supersede(ledger: LedgerApi, id: string, witnesses: PipelineEntryRecord, correction = VERSION_B) {
  return ledger.supersedePipelineCorrection({
    id, correction, by: 'operator', expectedCorrectionVersion: witnesses.correctionVersion!,
    expectedHoldWitness: witnesses.holdWitness!,
  });
}

function snapshot(ledger: LedgerApi, id: string) {
  return {
    entry: ledger.getPipelineEntry(id),
    history: ledger.pipelineCorrectionHistory(id),
    events: ledger.listEventsAfter(0),
    jobs: ledger.listJobs(),
  };
}

describe('held pipeline correction supersession — durable ledger', () => {
  it('held supersession preserves correction history and hold after a baseline-schema upgrade', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-upgrade-'));
    cleanupDirs.push(dir);
    // Real pre-feature schema, with the entry and correction already written.
    const baseline = new LedgerDb(dir, { migrations: MIGRATIONS.filter((migration) => migration.id <= 43) });
    const old = new LedgerApi(baseline.handle);
    enqueue(old, 'older', { priority: 1, holdReason: 'other' });
    const original = enqueue(old, 'held-upgrade', {
      requestId: 'request-upgrade', priority: 4, briefing: SUPERSESSION_BRIEF,
      prerequisites: [{ id: 'older', milestone: 'done' }], exclusiveScopes: ['refunds'],
      holdReason: 'same owner reason', by: 'hold-owner',
    });
    old.attachPipelineCorrection({ id: 'held-upgrade', correction: VERSION_A, by: 'attacher' });
    enqueue(old, 'later', { holdReason: 'other' });
    const originalCorrection = old.getPipelineEntry('held-upgrade')!.correction;
    const beforeOrder = old.listPipelineEntries().map((entry) => entry.id);
    const holdEvent = old.listEventsAfter(0, { kinds: ['pipeline.enqueued'] }).find(
      (event) => (event.payload as Record<string, unknown>)['entry_id'] === 'held-upgrade',
    );
    expect(holdEvent!.payload).toMatchObject({ by: 'hold-owner', hold: true });
    baseline.close();

    const upgraded = new LedgerDb(dir);
    const ledger = new LedgerApi(upgraded.handle);
    const witnessed = ledger.getPipelineEntry('held-upgrade')!;
    expect(witnessed.holdWitness).toEqual(expect.any(String));
    expect(witnessed.correctionVersion).toBe(pipelineCorrectionVersion(VERSION_A));
    const result = supersede(ledger, 'held-upgrade', witnessed);
    expect(result).toMatchObject({
      id: original.id, requestId: original.requestId, payloadHash: original.payloadHash,
      briefing: SUPERSESSION_BRIEF, briefingHash: original.briefingHash, repoPath: original.repoPath,
      priority: original.priority, enqueueSeq: original.enqueueSeq, prerequisites: original.prerequisites,
      exclusiveScopes: original.exclusiveScopes, state: 'waiting', holdReason: 'same owner reason',
      holdWitness: witnessed.holdWitness, jobId: null, claim: null,
      correction: VERSION_B, correctionVersion: pipelineCorrectionVersion(VERSION_B),
    });
    expect(ledger.pipelineCorrectionHistory('held-upgrade')).toEqual([
      { version: witnessed.correctionVersion, predecessorVersion: null, correction: originalCorrection, by: 'attacher' },
      { version: result.correctionVersion, predecessorVersion: witnessed.correctionVersion, correction: result.correction, by: 'operator' },
    ]);
    expect(ledger.listPipelineEntries().map((entry) => entry.id)).toEqual(beforeOrder);
    expect(ledger.listEventsAfter(0, { kinds: ['pipeline.held', 'pipeline.hold-cleared', 'pipeline.claimed', 'pipeline.admitted'] })).toEqual([]);
    expect(ledger.listEventsAfter(0, { kinds: ['pipeline.correction-superseded'] })).toHaveLength(1);
    expect(ledger.getJob('held-upgrade')).toBeNull();
    const after = snapshot(ledger, 'held-upgrade');
    // Exact retry is permitted to refuse as stale; it may not write again.
    expect(() => supersede(ledger, 'held-upgrade', witnessed)).toThrow(/stale/u);
    expect(snapshot(ledger, 'held-upgrade')).toEqual(after);
    // Nor may a later distinct operation cycle B back to A.
    expect(() => supersede(ledger, 'held-upgrade', result, VERSION_A)).toThrow(/already been superseded/u);
    expect(snapshot(ledger, 'held-upgrade')).toEqual(after);
    upgraded.close();

    const reopened = new LedgerDb(dir);
    const readback = new LedgerApi(reopened.handle);
    expect(readback.getPipelineEntry('held-upgrade')).toEqual(result);
    expect(readback.pipelineCorrectionHistory('held-upgrade')).toEqual(after.history);
    expect(readback.pipelineCorrectionHistory('held-upgrade')[0]!.correction.body).toBe(VERSION_A.body);
    expect(readback.pipelineCorrectionHistory('held-upgrade')[1]!.correction.body).toBe(VERSION_B.body);
    expect(readback.listPipelineEntries().map((entry) => entry.id)).toEqual(beforeOrder);
    reopened.close();
  });

  it('rolls history, effective correction and audit back together on a mid-transition failure', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gru-pipeline-rollback-'));
    cleanupDirs.push(dir);
    const db = new LedgerDb(dir);
    const ledger = new LedgerApi(db.handle);
    enqueue(ledger, 'rollback', { briefing: SUPERSESSION_BRIEF, holdReason: 'unchanged', by: 'holder' });
    ledger.attachPipelineCorrection({ id: 'rollback', correction: VERSION_A, by: 'attacher' });
    const before = snapshot(ledger, 'rollback');
    // This fires after the history INSERT and effective-column UPDATE.
    db.handle.exec(`CREATE TRIGGER inject_supersession_failure BEFORE INSERT ON events
      WHEN NEW.kind = 'pipeline.correction-superseded'
      BEGIN SELECT RAISE(ABORT, 'injected transition failure'); END`);
    expect(() => supersede(ledger, 'rollback', before.entry!)).toThrow(/injected transition failure/u);
    expect(snapshot(ledger, 'rollback')).toEqual(before);
    db.close();
    const reopened = new LedgerDb(dir);
    const readback = new LedgerApi(reopened.handle);
    expect(snapshot(readback, 'rollback')).toEqual(before);
    expect(readback.pipelineCorrectionHistory('rollback')).toEqual([]);
    reopened.close();
  });

  it('supersession refuses stale witnesses and an admission claim without writing', () => {
    const { db, ledger } = boot();
    enqueue(ledger, 'stale', { briefing: SUPERSESSION_BRIEF, holdReason: 'same reason', by: 'holder' });
    ledger.attachPipelineCorrection({ id: 'stale', correction: VERSION_A });
    const first = entryOf(ledger, 'stale');
    // Obtain two real witnesses from canonical attached versions whose body
    // is byte-identical: one changes only approval, the other only anchors.
    for (const id of ['approval-source', 'anchor-source']) {
      enqueue(ledger, id, { briefing: SUPERSESSION_BRIEF, holdReason: 'fixture hold' });
    }
    const approvalVariant = { ...VERSION_A, approval: { ...VERSION_A.approval, reference: 'other approval' } };
    const anchorVariant = { ...VERSION_A, supersedes: ['original:Goal'] };
    const approvalEntry = ledger.attachPipelineCorrection({ id: 'approval-source', correction: approvalVariant });
    const anchorEntry = ledger.attachPipelineCorrection({ id: 'anchor-source', correction: anchorVariant });
    expect(approvalEntry.correction!.body).toBe(first.correction!.body);
    expect(anchorEntry.correction!.body).toBe(first.correction!.body);
    const approvalOnly = approvalEntry.correctionVersion!;
    const anchorOnly = anchorEntry.correctionVersion!;
    expect(approvalOnly).not.toBe(first.correctionVersion);
    expect(anchorOnly).not.toBe(first.correctionVersion);
    for (const version of [approvalOnly, anchorOnly]) {
      const before = snapshot(ledger, 'stale');
      expect(() => ledger.supersedePipelineCorrection({
        id: 'stale', correction: VERSION_B, by: 'operator', expectedCorrectionVersion: version,
        expectedHoldWitness: first.holdWitness!,
      })).toThrow(/stale/u);
      expect(snapshot(ledger, 'stale')).toEqual(before);
    }
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-12-08T00:00:00.000Z'));
      enqueue(ledger, 'frozen', { briefing: SUPERSESSION_BRIEF, holdReason: 'same reason', by: 'holder' });
      const held = ledger.attachPipelineCorrection({ id: 'frozen', correction: VERSION_A });
      ledger.clearPipelineHold({ id: 'frozen', by: 'holder' });
      ledger.holdPipelineEntry({ id: 'frozen', reason: 'same reason', by: 'holder' });
      const reheld = entryOf(ledger, 'frozen');
      expect(reheld.holdReason).toBe(held.holdReason);
      expect(reheld.updatedAt).toBe(held.updatedAt);
      const frozenHold = ledger.listEventsAfter(0, { kinds: ['pipeline.held'] }).find(
        (event) => (event.payload as Record<string, unknown>)['entry_id'] === 'frozen',
      );
      expect(frozenHold).toMatchObject({ ts: held.updatedAt, payload: { reason: 'same reason', by: 'holder' } });
      expect(reheld.holdWitness).not.toBe(held.holdWitness);
      const before = snapshot(ledger, 'frozen');
      expect(() => supersede(ledger, 'frozen', held)).toThrow(/stale/u);
      expect(snapshot(ledger, 'frozen')).toEqual(before);
      expect(supersede(ledger, 'frozen', reheld).correction).toMatchObject(VERSION_B);
    } finally {
      vi.useRealTimers();
    }

    enqueue(ledger, 'unheld', { briefing: SUPERSESSION_BRIEF });
    ledger.attachPipelineCorrection({ id: 'unheld', correction: VERSION_A });
    const waiting = entryOf(ledger, 'unheld');
    expect(ledger.pipelineBoardView({ capacity: 1, occupied: 1, queued: 0, available: 0 }).entries.find((e) => e.id === 'unheld')?.reason)
      .toContain('worker slot');
    const unheldBefore = snapshot(ledger, 'unheld');
    expect(() => supersede(ledger, 'unheld', { ...waiting, holdWitness: 'not-a-hold' })).toThrow(/explicitly held/u);
    expect(snapshot(ledger, 'unheld')).toEqual(unheldBefore);

    enqueue(ledger, 'claimed', { briefing: SUPERSESSION_BRIEF, holdReason: 'held' });
    ledger.attachPipelineCorrection({ id: 'claimed', correction: VERSION_A });
    const oldWitness = entryOf(ledger, 'claimed');
    ledger.clearPipelineHold({ id: 'claimed' });
    expect(ledger.claimPipelineEntry({ id: 'claimed', holder: 'winner' })?.state).toBe('admitting');
    const claimedBefore = snapshot(ledger, 'claimed');
    expect(() => supersede(ledger, 'claimed', oldWitness)).toThrow(/unclaimed/u);
    expect(snapshot(ledger, 'claimed')).toEqual(claimedBefore);
    db.close();
  });

  it('refuses terminal entries, a same-id working job, and invalid replacements with no partial changes', () => {
    const { db, ledger } = boot();
    for (const id of ['cancelled', 'failed', 'admitted', 'working-collision', 'invalid']) {
      enqueue(ledger, id, { briefing: SUPERSESSION_BRIEF, holdReason: 'held', by: 'holder' });
      ledger.attachPipelineCorrection({ id, correction: VERSION_A });
    }
    const witnessed = new Map(['cancelled', 'failed', 'admitted', 'working-collision', 'invalid'].map((id) => [id, entryOf(ledger, id)]));
    ledger.cancelPipelineEntry({ id: 'cancelled', reason: 'withdrawn' });
    for (const id of ['failed', 'admitted', 'working-collision']) {
      ledger.clearPipelineHold({ id });
      ledger.claimPipelineEntry({ id, holder: 'test' });
    }
    ledger.releasePipelineClaim({ id: 'failed', reason: 'failed', outcome: 'failed' });
    for (const id of ['admitted', 'working-collision']) {
      ledger.addJob({ id, repo: 'demo', title: `Entry ${id}`, briefing: SUPERSESSION_BRIEF });
    }
    ledger.markPipelineAdmitted({ id: 'admitted', jobId: 'admitted' });
    ledger.setJobStatus('working-collision', 'working');
    ledger.releasePipelineClaim({ id: 'working-collision', reason: 'pre-existing job', outcome: 'reconciled' });
    ledger.holdPipelineEntry({ id: 'working-collision', reason: 'held', by: 'holder' });
    expect(entryOf(ledger, 'working-collision')).toMatchObject({ state: 'waiting', jobId: null, holdReason: 'held' });
    expect(ledger.getJob('working-collision')?.status).toBe('working');
    for (const id of ['cancelled', 'failed', 'admitted', 'working-collision']) {
      const before = snapshot(ledger, id);
      const witnesses = id === 'working-collision' ? entryOf(ledger, id) : witnessed.get(id)!;
      expect(() => supersede(ledger, id, witnesses), id).toThrow(/explicitly held/u);
      expect(snapshot(ledger, id), id).toEqual(before);
    }
    const before = snapshot(ledger, 'invalid');
    expect(() => supersede(ledger, 'invalid', witnessed.get('invalid')!, {
      ...VERSION_B, supersedes: ['original:missing anchor'],
    })).toThrow(/does not occur in the original briefing/u);
    expect(snapshot(ledger, 'invalid')).toEqual(before);
    db.close();
  });
});
