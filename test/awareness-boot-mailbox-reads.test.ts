import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AWARENESS_STATE_NAME, GruAwareness } from '../src/chat/awareness.js';
import { WakePolicy } from '../src/chat/wake-policy.js';
import { EventBus } from '../src/events/bus.js';
import { GruMailbox } from '../src/gru-mailbox/service.js';
import type { MailboxItem } from '../src/gru-mailbox/types.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { NotificationCenter } from '../src/notifications/center.js';

/**
 * Boot resolves every key a historical `gru.wake` receipt names against ONE
 * mailbox read (#641 follow-up). Before, each mailbox key took a whole
 * `reconcileMailbox` transaction, so boot time grew with every wake and
 * every mailbox row the ledger ever held. The count is deterministic: the
 * test counts reconciles, it never reads a clock.
 */

const MAILBOX = '\u0000mailbox:';
const FAILURE = '\u0000mailbox-failure:';
const DECISION = '\u0000owner-decision:';
const T0 = new Date('2026-11-01T12:00:00.000Z');

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function ledger() {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-boot-reads-'));
  cleanupDirs.push(dir);
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const api = new LedgerApi(db.handle, { bus });
  const mailbox = new GruMailbox(api);
  return { dir, db, bus, api, mailbox };
}

type Fixture = ReturnType<typeof ledger>;

/** The live item for each blocked job, keyed by job id: the delivery key and the failure-budget key. */
function liveItems(f: Fixture): Map<string, { readonly key: string; readonly failureKey: string }> {
  const out = new Map<string, { readonly key: string; readonly failureKey: string }>();
  for (const row of f.mailbox.attentionRows(200, 0, true)) {
    const item = JSON.parse(row.detail!) as MailboxItem;
    if (item.jobId !== null) out.set(item.jobId, { key: MAILBOX + row.id, failureKey: FAILURE + JSON.stringify([item.id, item.basis]) });
  }
  return out;
}

function block(f: Fixture, id: string): void {
  f.api.addJob({ id, repo: 'r', title: id });
  f.api.setJobStatus(id, 'blocked');
}

function wake(f: Fixture, payload: Record<string, unknown>): void {
  f.api.appendCustomEvent({ kind: 'gru.wake', payload: { notification_ids: [], ...payload } });
}

/** Boot the awareness service over the seeded ledger and return what boot read and claimed. */
function bootOver(f: Fixture, wakeMode: 'action-required' | 'all') {
  const reconciles = vi.spyOn(f.api, 'reconcileMailbox');
  const fired = vi.spyOn(WakePolicy.prototype, 'fired');
  const awareness = new GruAwareness({ dir: f.dir, ledger: f.api, bus: f.bus, mailbox: f.mailbox, wakeMode, wakeMinIntervalMs: 0 });
  try {
    reconciles.mockClear();
    fired.mockClear();
    let sinkCalls = 0;
    awareness.setWakeSink(() => { sinkCalls += 1; });
    return {
      reconciles: reconciles.mock.calls.length,
      fired: fired.mock.calls.map(([ids, at, keys]) => ({ ids: [...ids], at, keys: [...(keys ?? [])] })),
      state: (JSON.parse(readFileSync(join(f.dir, AWARENESS_STATE_NAME), 'utf8')) as { wake: Record<string, unknown> }).wake,
      sinkCalls,
    };
  } finally {
    awareness.dispose();
    reconciles.mockRestore();
    fired.mockRestore();
  }
}

/** The owner's ledger in miniature: a few live items and a long history of resolved ones, every wake naming both. */
function historyLedger(wakes: number): Fixture {
  const f = ledger();
  for (let index = 0; index < 3; index += 1) block(f, `live-${index}`);
  const history = Array.from({ length: wakes }, (_, index) => `history-${String(index).padStart(4, '0')}`);
  for (const id of history) block(f, id);
  const items = liveItems(f);
  for (const id of history) f.api.setJobStatus(id, 'binned');
  const live = [...items.entries()].filter(([id]) => id.startsWith('live-')).map(([, item]) => item.key);
  expect(live).toHaveLength(3);
  const snapshot = f.mailbox.snapshot();
  expect(snapshot.items.filter((item) => item.state === 'resolved')).toHaveLength(wakes);
  for (let index = 0; index < wakes; index += 1) {
    const first = items.get(history[index]!)!.key;
    const second = items.get(history[(index + 1) % wakes]!)!.key;
    wake(f, { attention_keys: [first, second, live[index % live.length]!] });
  }
  return f;
}

describe('boot wake reconciliation reads the mailbox once (#641 follow-up)', () => {
  it('the number of mailbox reconciles during boot does not grow with the wake history', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    try {
      const small = bootOver(historyLedger(12), 'action-required');
      const large = bootOver(historyLedger(48), 'action-required');
      // Each run claims the three live items once, through the replay, never a wake turn.
      expect(small.fired.flatMap((call) => call.ids).sort()).toHaveLength(3);
      expect(large.fired.flatMap((call) => call.ids).sort()).toHaveLength(3);
      expect(small.sinkCalls).toBe(0);
      expect(large.sinkCalls).toBe(0);
      // 4× the receipts and 4× the resolved mailbox rows: the same constant number of reads.
      expect(large.reconciles).toBe(small.reconciles);
      expect(small.reconciles).toBeLessThanOrEqual(8);
    } finally { vi.useRealTimers(); }
  });

  it('claims, incident keys and the persisted wake state match the per-key reads on a mixed fixture', () => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
    try {
      const f = ledger();
      for (const id of ['live-a', 'live-b', 'gone-c', 'retry-d']) block(f, id);
      const items = liveItems(f);
      const key = (id: string): string => items.get(id)!.key;
      const bare = (id: string): string => key(id).slice(MAILBOX.length);
      f.api.setJobStatus('gone-c', 'binned');
      expect(f.mailbox.snapshot().items.find((item) => item.jobId === 'gone-c')?.state).toBe('resolved');
      // Built after the jobs, so their status notices are not owner rows of this fixture.
      const notifications = new NotificationCenter({ ledger: f.api, bus: f.bus });
      const ownerOpen = f.api.recordNotification({ id: 'owner-open', kind: 'owner-question', routing: 'needs-owner', severity: 'error', title: 'owner open' });
      const ownerAcked = f.api.recordNotification({ id: 'owner-acked', kind: 'owner-question', routing: 'needs-owner', severity: 'error', title: 'owner acked' });
      f.api.ackNotification(ownerAcked.id, 'owner');
      const machineResolved = f.api.recordNotification({ id: 'machine-resolved', kind: 'ops.alert', routing: 'action-required', severity: 'error', title: 'machine resolved' });
      f.api.resolveNotificationById(machineResolved.id, 'ops');
      const card = notifications.post({
        kind: 'gru.owner-escalation', routing: 'needs-owner', severity: 'error', title: 'Merge-ready decision', detail: 'evidence',
        decision: {
          question: 'Merge the ready pull request?', context: 'The exact head is READY.', recommendation: 'Merge it.',
          ifNothing: 'If you do nothing, nothing merges.', reservedClass: 'merge', whyNotDelegable: 'Every final merge is the owner’s call.',
          options: [
            { id: 'merge', label: 'Merge the PR', consequence: 'The PR merges.' },
            { id: 'hold', label: 'Hold the PR', consequence: 'Nothing merges.' },
          ],
          discussion: false,
        },
      });
      vi.advanceTimersByTime(1000);
      notifications.decide(card.id, 'merge', 'owner');
      const decidedAt = f.api.getNotification(card.id)!.decidedAt!;
      const decisionKey = DECISION + JSON.stringify([card.id, decidedAt]);

      vi.advanceTimersByTime(1000);
      wake(f, { notification_ids: [ownerAcked.id, machineResolved.id], attention_keys: [key('live-a'), key('gone-c'), ownerAcked.id, machineResolved.id] });
      vi.advanceTimersByTime(1000);
      wake(f, { notification_ids: [ownerOpen.id, card.id], attention_keys: [key('retry-d'), ownerOpen.id, decisionKey] });
      vi.advanceTimersByTime(1000);
      // The pre-attention-keys receipt shape: notification ids plus bare mailbox keys.
      wake(f, { notification_ids: [ownerOpen.id], mailbox_keys: [bare('live-b')] });
      vi.advanceTimersByTime(1000);
      wake(f, { attention_keys: [key('live-a')] });
      vi.advanceTimersByTime(1000);

      // retry-d sits in bounded failed-turn retry: pending, with one failed turn on its basis.
      writeFileSync(join(f.dir, AWARENESS_STATE_NAME), JSON.stringify({ coveredThroughSeq: 0, wake: {
        version: 2, woken: [], lastFiredAt: null, pending: [key('retry-d')], wakeFailures: { [items.get('retry-d')!.failureKey]: 1 },
      } }));

      const result = bootOver(f, 'all');
      const at = (offsetMs: number): number => T0.getTime() + offsetMs;
      // Recorded from main before the change (per-key reads), then held fixed.
      expect(result.fired).toEqual([
        { ids: [key('live-a')], at: at(2000), keys: [bare('live-a')] },
        { ids: [ownerOpen.id, decisionKey], at: at(3000), keys: ['owner-question:owner-open'] },
        { ids: [key('live-b')], at: at(4000), keys: [bare('live-b')] },
      ]);
      expect(result.state).toEqual({
        version: 2,
        woken: [key('live-a'), ownerOpen.id, decisionKey, key('live-b')],
        wokenIncidents: [bare('live-a'), 'owner-question:owner-open', bare('live-b')],
        lastFiredAt: at(4000),
        lastAttemptAt: null,
        pending: [key('retry-d')],
        wakeFailures: { [items.get('retry-d')!.failureKey]: 1 },
      });
      // The retry still owes its autonomous attempt: boot requests exactly one turn for it.
      expect(result.sinkCalls).toBe(1);
      f.db.close();
    } finally { vi.useRealTimers(); }
  });
});
