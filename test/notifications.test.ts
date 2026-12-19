import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, type NotificationRecord } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { BoardEngine } from '../src/board/engine.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { ownerDecisionFixture } from './helpers/owner-decision-fixture.js';

/**
 * Notification system tests (EPICS E7 story 2): the durable log, FYI
 * derivation from board events (once, at event time), display receipts
 * (shown:true doctrine — idempotent per surface), the human ack, and the
 * action-required chat callback.
 */

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function tmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-notifications-'));
  cleanupDirs.push(dir);
  return dir;
}

interface Rig {
  api: LedgerApi;
  bus: EventBus;
  center: NotificationCenter;
  actionRequired: NotificationRecord[];
}

function boot(): Rig {
  const db = new LedgerDb(tmpDir());
  const bus = new EventBus();
  const api = new LedgerApi(db.handle, { bus });
  const actionRequired: NotificationRecord[] = [];
  const center = new NotificationCenter({
    ledger: api,
    bus,
    onActionRequired: (notification) => actionRequired.push(notification),
  });
  return { api, bus, center, actionRequired };
}

describe('notification center — durable log + receipts + acks', () => {
  let rig: Rig;
  beforeAll(() => {
    rig = boot();
  });

  it('posts rows durably with kind/routing/severity; ids are unique ack ids', () => {
    const row = rig.center.post({
      kind: 'supervision.hang',
      routing: 'fyi',
      severity: 'error',
      title: 'Agent a1: turn hang',
      detail: 'silence 900s',
      agentId: 'a1',
    });
    expect(row.id).not.toBe('');
    const fetched = rig.api.getNotification(row.id);
    expect(fetched?.routing).toBe('fyi');
    expect(fetched?.severity).toBe('error');
    expect(fetched?.shownAt).toBeNull();
    expect(fetched?.ackedAt).toBeNull();
  });

  it('shown receipts are idempotent per surface — one event, never spam', () => {
    const row = rig.center.post({
      kind: 'test.shown',
      routing: 'fyi',
      severity: 'info',
      title: 'receipt test',
    });
    rig.center.markShown(row.id, 'web-toast');
    rig.center.markShown(row.id, 'web-toast'); // repeat: no-op
    rig.center.markShown(row.id, 'web-toast'); // repeat: no-op
    const afterFirst = rig.api.getNotification(row.id);
    expect(afterFirst?.shownAt).not.toBeNull();
    expect(afterFirst?.shownBy).toBe('web-toast');
    const shownEvents = rig.api
      .listEvents({ limit: 100 })
      .filter((e) => e.kind === 'notification.shown' && (e.payload as { id: string }).id === row.id);
    expect(shownEvents.length).toBe(1);
    // A DIFFERENT surface upgrades the receipt.
    rig.center.markShown(row.id, 'browser');
    const upgraded = rig.api.getNotification(row.id);
    expect(upgraded?.shownBy).toBe('browser,web-toast');
    expect(rig.api.getNotification(row.id)?.shownBy?.split(',').length).toBe(2);
  });

  it('ack round-trip: human ack persists, echoes on the bus, and is idempotent', () => {
    const seen: string[] = [];
    rig.bus.subscribe((event) => {
      if (event.kind === 'notification.acked') seen.push((event.payload as { id: string }).id);
    });
    const row = rig.center.post({
      kind: 'port-squat',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Another program is using the port Gru Command needs',
      detail: 'port 7665 is held by node (pid 123); stop it, then restart the service',
    });
    // Owner-required notices never enter the machine callback.
    expect(rig.actionRequired.map((n) => n.id)).not.toContain(row.id);
    const acked = rig.center.ack(row.id, 'web');
    expect(acked?.ackedAt).not.toBeNull();
    expect(acked?.ackedBy).toBe('web');
    expect(seen).toContain(row.id);
    rig.center.ack(row.id, 'web'); // idempotent — one event
    const ackEvents = rig.api
      .listEvents({ limit: 100 })
      .filter((e) => e.kind === 'notification.acked' && (e.payload as { id: string }).id === row.id);
    expect(ackEvents.length).toBe(1);
    // Unknown ids are a clean null (HTTP maps to 404).
    expect(rig.center.markShown('nope', 'web')).toBeNull();
    expect(rig.center.ack('nope', 'web')).toBeNull();
  });

  it('FYI derivation: board-worthy events post exactly once, at event time', () => {
    const rig2 = boot();
    // A job transitions to blocked (via the legal machine).
    rig2.api.addJob({ id: 'j1', repo: 'demo', title: 'Derivation job' });
    rig2.api.setJobStatus('j1', 'working');
    rig2.api.setJobStatus('j1', 'blocked');
    let blockedRows = rig2.api.listNotifications({ limit: 50 }).filter((n) => n.title.includes('j1'));
    expect(blockedRows.length).toBe(1);
    expect(blockedRows[0]?.routing).toBe('fyi');
    // Repeated snapshots NEVER derive again — the row is the feed.
    for (let i = 0; i < 5; i += 1) {
      rig2.api.listNotifications({ limit: 50 });
      rig2.bus.publish({ seq: 0, ts: new Date().toISOString(), kind: 'noise', agentId: null, jobId: null, roundId: null, lens: null, payload: {} });
    }
    blockedRows = rig2.api.listNotifications({ limit: 50 }).filter((n) => n.title.includes('j1'));
    expect(blockedRows.length).toBe(1);
    // A verdict derives as info severity (round goes live → verdict).
    const round = rig2.api.addRound({ jobId: 'j1' });
    rig2.api.setRoundStatus(round.id, 'live');
    rig2.api.setRoundVerdict(round.id, 'approved');
    const verdictRows = rig2.api.listNotifications({ limit: 50 }).filter((n) => n.kind === 'round.verdict');
    expect(verdictRows.length).toBe(1);
    expect(verdictRows[0]?.severity).toBe('info');
  });

  it('writes a blocked job\'s FYI row at event time, and nothing routes it again later', async () => {
    const rig = boot();
    rig.api.addJob({ id: 'sync-fyi', repo: 'demo', title: 'Synchronous event route' });
    rig.api.setJobStatus('sync-fyi', 'working');
    rig.api.setJobStatus('sync-fyi', 'blocked');
    const rows = (): NotificationRecord[] => rig.api.listNotifications({ limit: 50 }).filter((item) => item.title.includes('sync-fyi'));
    expect(rows()).toEqual([expect.objectContaining({ routing: 'fyi', detail: 'working → blocked' })]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(rows()).toEqual([expect.objectContaining({ routing: 'fyi', detail: 'working → blocked' })]);
    expect(rig.actionRequired).toEqual([]);
    expect(rig.api.listEvents({ limit: 100 }).some((event) => event.kind === 'notification.triaged')).toBe(false);
  });

  it('resolves literal incident prefixes without SQL wildcards and allows a later recurrence', () => {
    const incidents = boot();
    const literal = incidents.center.postIncident({
      kind: 'decisions.degraded.a_b%', routing: 'needs-owner', severity: 'error', title: 'literal', dedupe: 'unacked',
    });
    const neighbor = incidents.center.postIncident({
      kind: 'decisions.degraded.axbX', routing: 'needs-owner', severity: 'error', title: 'neighbor', dedupe: 'unacked',
    });
    expect(incidents.center.resolveIncidents('decisions.degraded.a_b%', 'runtime').map((item) => item.id)).toEqual([literal.id]);
    expect(incidents.api.getNotification(neighbor.id)?.resolvedAt).toBeNull();
    const recurrence = incidents.center.postIncident({
      kind: 'decisions.degraded.a_b%', routing: 'needs-owner', severity: 'error', title: 'literal again', dedupe: 'unacked',
    });
    expect(recurrence.id).not.toBe(literal.id);
    expect(recurrence.ackedAt).toBeNull();
    expect(recurrence.resolvedAt).toBeNull();
    expect(incidents.api.listNotifications({ limit: 20, unackedOnly: true }).map((item) => item.id)).not.toContain(literal.id);
    const resolutionEventsBefore = incidents.api.listEvents({ limit: 100 }).filter((event) =>
      event.kind === 'notification.resolved' && (event.payload as { id?: string }).id === literal.id,
    );
    incidents.center.resolveIncidents('decisions.degraded.a_b%', 'runtime');
    const resolutionEventsAfter = incidents.api.listEvents({ limit: 100 }).filter((event) =>
      event.kind === 'notification.resolved' && (event.payload as { id?: string }).id === literal.id,
    );
    expect(resolutionEventsAfter).toHaveLength(resolutionEventsBefore.length);
  });

  it('enforces the attention registry: routine stops stay machine, only registered kinds ring the owner', () => {
    const dir = tmpDir();
    const db = new LedgerDb(dir);
    const bus = new EventBus();
    const api = new LedgerApi(db.handle, { bus });
    const legacyKinds = [
      'decisions.degraded.credential_missing', 'supervision.provider-wall.a.authentication_wall',
      'supervision.breaker', 'port-squat', 'roll-port-squat', 'worktree-sweep-paused',
    ];
    for (const [index, kind] of legacyKinds.entries()) {
      api.recordNotification({ id: `legacy-${index}`, kind, routing: 'action-required', severity: 'error', title: kind });
    }
    // Historical human Acks already re-armed these stops; boot must not
    // turn any legacy row into a pending owner decision.
    db.handle.prepare("UPDATE notifications SET acked_at = '2026-01-01T00:00:00Z', acked_by = 'operator' WHERE id IN ('legacy-0', 'legacy-2')").run();
    api.recordNotification({ id: 'true-machine', kind: 'test.machine', routing: 'action-required', severity: 'error', title: 'Machine' });
    const center = new NotificationCenter({ ledger: api, bus });
    expect(api.countPendingNeedsOwner()).toBe(0);
    expect(api.countPendingActionRequiredIncludingReceipts()).toBe(legacyKinds.length - 1);
    const ownerSnapshot = new BoardEngine({ ledger: api, bus }).snapshot();
    expect(ownerSnapshot.unackedNeedsOwner).toBe(0);
    expect(ownerSnapshot.notifications.filter((row) => row.routing === 'needs-owner')).toHaveLength(0);
    for (const [index] of legacyKinds.entries()) {
      const row = api.getNotification(`legacy-${index}`);
      if (index === 0 || index === 2) expect(row).toMatchObject({ routing: 'action-required', ackedBy: 'operator', resolvedAt: null });
      else expect(row).toMatchObject({ routing: 'action-required', ackedAt: null, resolvedAt: null });
    }
    const reused = center.postIncident({ kind: legacyKinds[0]!, routing: 'needs-owner', severity: 'error', title: 'Same stop', dedupe: 'active' });
    expect(reused).toMatchObject({ id: 'legacy-0', ackedBy: 'operator' });
    // Owner-required kinds always ring the owner, regardless of the
    // producer's requested routing.
    for (const kind of ['port-squat', 'roll-port-squat', 'worktree-sweep-paused']) {
      expect(center.post({ kind, routing: 'action-required', severity: 'error', title: 'Owner remedy' }).routing).toBe('needs-owner');
    }
    // Routine/machine kinds can never ring the owner: a provider stop or a
    // crash-loop breaker stays MACHINE attention even when the producer
    // requests owner attention — decisions beyond Silas go to Gru.
    expect(
      center.post({ kind: 'supervision.provider-wall.a.quota_wall', routing: 'action-required', severity: 'error', title: 'Machine-owned' }).routing,
    ).toBe('action-required');
    expect(
      center.post({ kind: 'supervision.provider-wall.a.authentication_wall', routing: 'needs-owner', severity: 'error', title: 'Owner fallback' }).routing,
    ).toBe('action-required');
    expect(
      center.post({ kind: 'supervision.breaker', routing: 'needs-owner', severity: 'error', title: 'Crash loop' }).routing,
    ).toBe('action-required');
    // An unregistered kind requesting owner attention is TRIAGED by Gru,
    // never silently dropped and never a bare owner chore.
    expect(
      center.post({ kind: 'test.unknown.stop', routing: 'needs-owner', severity: 'error', title: 'Unknown stop' }).routing,
    ).toBe('action-required');
    // Owner escalations require typed reserved-decision metadata.
    expect(() =>
      center.post({ kind: 'gru.owner-escalation', routing: 'needs-owner', severity: 'error', title: 'Slim plan?', detail: 'evidence' }),
    ).toThrow(/typed decision metadata/);
    const escalation = center.post({
      kind: 'gru.owner-escalation',
      routing: 'needs-owner',
      severity: 'error',
      title: 'Approve the slim contract?',
      detail: 'full evidence',
      decision: ownerDecisionFixture(),
    });
    expect(escalation.routing).toBe('needs-owner');
    expect(escalation.decision?.reservedClass).toBe('scope-design');
    new NotificationCenter({ ledger: api, bus }); // repeat boot cannot promote old rows
    expect(api.countPendingNeedsOwner()).toBe(4); // 3 owner notices + the typed escalation
    expect(api.listEventsAfter(0, { kinds: ['notification.triaged'] })).toHaveLength(0);
  });

  it('honors the owner routing when an unacked legacy machine row dedupes a new owner-held stop (gh-97)', () => {
    const db = new LedgerDb(tmpDir());
    const bus = new EventBus();
    const api = new LedgerApi(db.handle, { bus });
    const needsOwner: NotificationRecord[] = [];
    const center = new NotificationCenter({
      ledger: api,
      bus,
      onNeedsOwner: (notification) => needsOwner.push(notification),
    });
    // Pre-routing-split ledger state: an UNRESOLVED machine-routed owner
    // kind — the exact kind a new owner-held stop would dedupe against.
    const kind = 'worktree-sweep-paused';
    api.recordNotification({
      id: 'legacy-provider-wall',
      kind,
      routing: 'action-required',
      severity: 'error',
      title: 'Legacy machine row',
    });
    const ownerStop = center.postIncident({
      kind,
      routing: 'needs-owner',
      severity: 'error',
      title: 'Worktree sweep paused: live processes',
      dedupe: 'unacked',
    });
    // The returned row honors the requested owner routing: a FRESH row that
    // rings the bell (the needs-owner hook fires) and is owner-Ack-able.
    expect(ownerStop.id).not.toBe('legacy-provider-wall');
    expect(ownerStop).toMatchObject({ routing: 'needs-owner', ackedAt: null, resolvedAt: null });
    expect(needsOwner.map((row) => row.id)).toEqual([ownerStop.id]);
    // The legacy machine row stays for Gru: unmigrated, unacked, unresolved,
    // and still refusing a human Ack — the exact strand gh-97 fixes.
    expect(api.getNotification('legacy-provider-wall')).toMatchObject({
      routing: 'action-required',
      ackedAt: null,
      resolvedAt: null,
    });
    expect(() => api.ackNotification('legacy-provider-wall', 'operator')).toThrow(
      'action-required notifications require a Gru disposition',
    );
    expect(api.countPendingActionRequiredIncludingReceipts()).toBe(1);
    // Deterministic dedupe around the split state: while the fresh owner row
    // is unacked it dedupes same-routing posts; once acked, the only unacked
    // row is the legacy machine one, so a NEW trip again honors the request
    // instead of returning the un-Ack-able legacy row.
    const repeated = center.postIncident({
      kind, routing: 'needs-owner', severity: 'error', title: 'repeat', dedupe: 'unacked',
    });
    expect(repeated.id).toBe(ownerStop.id);
    expect(center.ack(ownerStop.id, 'operator')).toMatchObject({ ackedBy: 'operator' });
    const nextTrip = center.postIncident({
      kind, routing: 'needs-owner', severity: 'error', title: 'next trip', dedupe: 'unacked',
    });
    expect(nextTrip.id).not.toBe('legacy-provider-wall');
    expect(nextTrip.id).not.toBe(ownerStop.id);
    expect(nextTrip.routing).toBe('needs-owner');
  });

  it('reuses the open owner row on a same-millisecond tie instead of duplicating the bell (Perkins R1)', () => {
    // Fixed clock: every row this test writes shares one millisecond, so
    // findNotificationByKind's ORDER BY ts DESC, id ASC tie-break always
    // selects the lexicographically-first id — the all-zeros LEGACY row,
    // never the minted UUID (hex digits are never all-zero).
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-27T12:00:00.000Z'));
    try {
      const db = new LedgerDb(tmpDir());
      const bus = new EventBus();
      const api = new LedgerApi(db.handle, { bus });
      const needsOwner: NotificationRecord[] = [];
      const center = new NotificationCenter({
        ledger: api,
        bus,
        onNeedsOwner: (notification) => needsOwner.push(notification),
      });
      const kind = 'decisions.degraded.provider_degraded';
      api.recordNotification({
        id: '00000000-0000-0000-0000-000000000000',
        kind,
        routing: 'action-required',
        severity: 'error',
        title: 'Legacy machine wall',
        agentId: 'minion-tie',
      });
      const first = center.postIncident({
        kind, routing: 'needs-owner', severity: 'error', title: 'stop one', agentId: 'minion-tie', dedupe: 'unacked',
      });
      expect(first.routing).toBe('needs-owner');
      expect(first.id).not.toBe('00000000-0000-0000-0000-000000000000');
      // SAME millisecond: the tie keeps selecting the legacy machine row,
      // so the repeat must REUSE the open owner incident — one owner row,
      // one bell ring — never a duplicate insert.
      const repeated = center.postIncident({
        kind, routing: 'needs-owner', severity: 'error', title: 'stop two', agentId: 'minion-tie', dedupe: 'unacked',
      });
      expect(repeated.id).toBe(first.id);
      const rows = api.listNotifications({ limit: 50 }).filter((row) => row.kind === kind);
      expect(rows).toHaveLength(2);
      expect(needsOwner.map((row) => row.id)).toEqual([first.id]);
      // The historical machine row is preserved untouched for Gru triage.
      expect(api.getNotification('00000000-0000-0000-0000-000000000000')).toMatchObject({
        routing: 'action-required',
        ackedAt: null,
        resolvedAt: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('active dedupe reuses an ACKed unresolved owner row on a tie instead of ringing the bell again (Perkins R2)', () => {
    // The decisions.degraded.* producer posts with dedupe 'active': an
    // acknowledgement records that a human SAW the incident — the row stays
    // the ONE active incident until recovery resolves it. Frozen clock +
    // all-zeros legacy id: the tie always selects the legacy machine row,
    // so the reuse must come from the routing-scoped lookup, which must be
    // mode-aware enough to see the ACKED-but-unresolved owner row.
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-09-27T12:00:00.000Z'));
    try {
      const db = new LedgerDb(tmpDir());
      const bus = new EventBus();
      const api = new LedgerApi(db.handle, { bus });
      const needsOwner: NotificationRecord[] = [];
      const center = new NotificationCenter({
        ledger: api,
        bus,
        onNeedsOwner: (notification) => needsOwner.push(notification),
      });
      const kind = 'decisions.degraded.credential_missing';
      api.recordNotification({
        id: '00000000-0000-0000-0000-000000000000',
        kind,
        routing: 'action-required',
        severity: 'error',
        title: 'Legacy machine degradation',
      });
      const first = center.postIncident({
        kind, routing: 'needs-owner', severity: 'error', title: 'Jev degraded', dedupe: 'active',
      });
      expect(first.routing).toBe('needs-owner');
      expect(center.ack(first.id, 'operator')).toMatchObject({ ackedBy: 'operator', resolvedAt: null });
      // SAME millisecond, legacy-first tie: the kind lookup selects the
      // legacy machine row; the repeated ACTIVE post must reuse the ACKED
      // unresolved owner incident — same id, still exactly one bell ring.
      const repeated = center.postIncident({
        kind, routing: 'needs-owner', severity: 'error', title: 'Jev degraded again', dedupe: 'active',
      });
      expect(repeated.id).toBe(first.id);
      const rows = api.listNotifications({ limit: 50 }).filter((row) => row.kind === kind);
      expect(rows).toHaveLength(2);
      expect(needsOwner.map((row) => row.id)).toEqual([first.id]);
      // The historical machine row is preserved untouched for Gru triage.
      expect(api.getNotification('00000000-0000-0000-0000-000000000000')).toMatchObject({
        routing: 'action-required',
        ackedAt: null,
        resolvedAt: null,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not duplicate an acknowledged but unresolved active incident', () => {
    const incidents = boot();
    const first = incidents.center.postIncident({
      kind: 'decisions.degraded.timeout', routing: 'needs-owner', severity: 'error', title: 'degraded', dedupe: 'active',
    });
    incidents.center.ack(first.id, 'operator');
    const repeated = incidents.center.postIncident({
      kind: 'decisions.degraded.timeout', routing: 'needs-owner', severity: 'error', title: 'degraded again', dedupe: 'active',
    });
    expect(repeated.id).toBe(first.id);
    incidents.center.resolveIncidents('decisions.degraded.', 'runtime');
    const recurrence = incidents.center.postIncident({
      kind: 'decisions.degraded.timeout', routing: 'needs-owner', severity: 'error', title: 'degraded later', dedupe: 'active',
    });
    expect(recurrence.id).not.toBe(first.id);
  });

  it('unackedOnly filters the pending surface (badge feed)', () => {
    const rig3 = boot();
    const a = rig3.center.post({ kind: 't.a', routing: 'fyi', severity: 'info', title: 'A' });
    const b = rig3.center.post({ kind: 't.b', routing: 'action-required', severity: 'error', title: 'B' });
    rig3.api.disposeMachineNotification(b.id, 'Done');
    const unacked = rig3.api.listNotifications({ limit: 10, unackedOnly: true });
    expect(unacked.map((n) => n.id)).toEqual([a.id]);
  });
});

describe('owner-attention registry vs main producers (PR306 B1)', () => {
  it('a reserved recovery owner-transfer stop keeps ringing the owner through the real center', () => {
    const rig = boot();
    for (const kind of ['directive', 'rebrief'] as const) {
      const row = rig.center.postIncident({
        kind: `silas.recovery-owner-transfer.${kind}.subject-1.1`,
        routing: 'needs-owner',
        severity: 'error',
        title: 'Reserved owner decision',
        detail: 'owner-only stop',
        dedupe: 'active',
      });
      expect(row.routing).toBe('needs-owner');
      expect(rig.api.getNotification(row.id)?.routing).toBe('needs-owner');
    }
  });
});
