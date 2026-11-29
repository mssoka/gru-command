import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { WaveRunner } from '../src/dispatch/perkins.js';
import { reconcileReportClosures } from '../src/dispatch/durable-reconcile.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import type { DispatchService } from '../src/dispatch/service.js';
import { EventBus } from '../src/events/bus.js';
import { projectMailbox } from '../src/gru-mailbox/projection.js';
import { GruMailbox } from '../src/gru-mailbox/service.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { REPORT_COMMISSIONER_GRACE_MS, REPORT_RAISED_EVENT } from '../src/ledger/obligations.js';
import { NotificationCenter } from '../src/notifications/center.js';

/**
 * Issue #642: a report commissioned by another unfinished job stays with that
 * job. Its debt reaches Gru only at the two-hour bound, or once the
 * commissioning job has ended. The injected clock is the faked `Date`; no
 * timer runs and nothing sleeps.
 */

const START = Date.parse('2026-11-29T09:00:00.000Z');
const MINUTE = 60_000;
const DUE = START + 2 * 60 * MINUTE;
const DUE_ISO = new Date(DUE).toISOString();
const BUILDER = 'builder';
const REPORT = 'builder-review';
const KIND = `silas.report-handback.${REPORT}`;
const PR = 'https://git.example.invalid/o/r/pull/642';
const REVIEWED = 'a'.repeat(40);
const TOKEN = 'report-hold-token';

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
  vi.useRealTimers();
});

function fixture() {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(START);
  const dir = mkdtempSync(join(tmpdir(), 'gru-report-commissioner-hold-'));
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const ledger = new LedgerApi(db.handle, { bus });
  const notifications = new NotificationCenter({ ledger, bus });
  const mailbox = new GruMailbox(ledger);
  closers.push(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const startJob = (id: string): void => {
    ledger.addJob({ id, repo: 'demo', title: id });
    ledger.setJobStatus(id, 'working');
  };
  startJob(BUILDER);
  const addReport = (id: string, commissioner: string | null): void => {
    ledger.addJob({ id, repo: 'demo', title: `review ${id}`, deliverable: 'review', commissioner, targetRef: PR, targetSha: REVIEWED });
    ledger.setJobStatus(id, 'working');
    ledger.setJobStatus(id, 'delivered');
  };
  /** A delivered review report with its one debt open. */
  const deliver = (id = REPORT, commissioner: string | null = BUILDER) => {
    addReport(id, commissioner);
    const delivery = ledger.appendCustomEvent({ kind: 'job.delivered', jobId: id, payload: { report: 'findings' } });
    return ledger.openReportObligation({ jobId: id, observedAtSeq: delivery.seq }).obligation;
  };
  const pass = () => reconcileReportClosures({ ledger, notifications });
  /** Every mailbox item that puts this report in front of anyone, plus the
   * rechecks the same projection registered. */
  const gruView = (id = REPORT) => {
    const rechecks: number[] = [];
    const items = projectMailbox(ledger, Date.now(), (at) => rechecks.push(at))
      .filter((item) => item.jobId === id || item.reasons.some((reason) => reason.label === `silas.report-handback.${id}`));
    return { items, rechecks };
  };
  /** Every handback card ever posted for the report, resolved ones included. */
  const cards = (id = REPORT) => ledger.listNotifications({ limit: 200 }).filter((row) => row.kind === `silas.report-handback.${id}`);
  const raises = () => ledger.listJobEventsByKinds(REPORT, [REPORT_RAISED_EVENT]).map((event) => event.payload);
  const mergeBuilderPr = (): void => {
    ledger.setJobPr(BUILDER, PR);
    ledger.setJobStatus(BUILDER, 'in-review');
    ledger.setJobStatus(BUILDER, 'merged');
  };
  const observeBuilderHead = (sha: string): void => {
    ledger.appendCustomEvent({ kind: 'github.branch-state', jobId: BUILDER,
      payload: { sha, pr_url: PR, pr_open: true, mergeable_state: 'clean' } });
  };
  return { dir, db, ledger, mailbox, startJob, addReport, deliver, pass, gruView, cards, raises, mergeBuilderPr, observeBuilderHead };
}

/** The real disposition route over the fixture's ledger. */
async function dispositionRoute(f: ReturnType<typeof fixture>) {
  writeFileSync(join(f.dir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  const server = createDispatchServer({ pendingProducerBlockers: () => [], config: loadConfig({ GRU_COMMAND_HOME: f.dir }, f.dir),
    ledger: f.ledger, dispatch: {} as DispatchService, wave: {} as WaveRunner });
  const http = createServer((req, res) => {
    if (server.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => { http.close(() => resolve()); }));
  return async (jobId: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${(http.address() as AddressInfo).port}/api/jobs/${jobId}/disposition`, {
      method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
}

describe('a minion-commissioned report stays with its minion (issue #642)', () => {
  it('holds the debt of an unfinished commissioning job for two hours: nothing owed to Gru, one recheck, no card', () => {
    const f = fixture();
    const debt = f.deliver();

    expect(REPORT_COMMISSIONER_GRACE_MS).toBe(DUE - START);
    expect(debt).toMatchObject({ state: 'open', dueAt: DUE_ISO });
    const held = `the commissioner holds it, and it is raised to Gru if still unsettled at ${DUE_ISO} or once the commissioning job has ended`;
    expect(debt.nextAction).toEqual({ kind: 'gru-decision', decision:
      `commissioner ${BUILDER} owes the review report disposition: acted (route findings as a directive), dismissed (with a reason), or superseded; ${held}` });
    expect(debt.description).toBe(`report handback delivered — commissioner ${BUILDER} owes one disposition (job ${REPORT}, target ${PR}); ${held}`);
    expect(f.ledger.latestJobEvent(REPORT, 'job.obligation-recorded')?.payload).toMatchObject({ id: debt.id, due_at: DUE_ISO });

    expect(f.pass()).toMatchObject({ published: 0, raised: 0, superseded: 0, failed: 0 });
    const view = f.gruView();
    expect(view.items).toEqual([]);
    expect(view.rechecks).toContain(DUE);
    expect(f.mailbox.attentionPage(50)).toEqual([]);
    expect(f.cards()).toEqual([]);
  });

  it('hands an unsettled debt to Gru at its due time, with one card naming the two-hour bound', () => {
    const f = fixture();
    f.deliver();
    f.pass();
    vi.setSystemTime(DUE - 1);
    expect(f.mailbox.attentionPage(50)).toEqual([]);
    expect(f.pass()).toMatchObject({ published: 0 });

    vi.setSystemTime(DUE);
    expect(f.mailbox.attentionPage(50).map((item) => [item.jobId, item.state, item.owner])).toEqual([[REPORT, 'needs-gru', 'gru']]);
    expect(f.pass()).toMatchObject({ published: 1, raised: 0, failed: 0 });
    expect(f.cards()).toHaveLength(1);
    expect(f.cards()[0]).toMatchObject({ routing: 'action-required', resolvedAt: null });
    expect(f.cards()[0]!.detail).toMatch(new RegExp(`^Raised to Gru: commissioner ${BUILDER} did not settle it within 2 hours\\. Commissioner ${BUILDER} owes one disposition`, 'u'));

    vi.setSystemTime(DUE + 5 * MINUTE);
    expect(f.pass()).toMatchObject({ published: 0, raised: 0 });
    expect(f.cards()).toHaveLength(1);
    expect(f.raises()).toEqual([]);
  });

  it('makes a held debt due once the commissioning job ends, records why once, and keeps its plan and claim', () => {
    const f = fixture();
    const debt = f.deliver();
    const claimed = f.ledger.claimObligation({ obligationId: debt.id, requestId: 'builder-claim', holder: BUILDER,
      expiresAt: '2099-01-01T00:00:00.000Z', expectedGeneration: debt.generation });
    vi.setSystemTime(START + 20 * MINUTE);
    f.ledger.setJobStatus(BUILDER, 'done');
    expect(f.gruView().items).toEqual([]);

    expect(f.pass()).toMatchObject({ raised: 1, published: 1, superseded: 0, failed: 0 });
    const now = new Date(START + 20 * MINUTE).toISOString();
    expect(f.ledger.findReportObligation(REPORT)).toMatchObject({ id: debt.id, state: 'open', dueAt: now,
      planRevision: debt.planRevision, nextAction: debt.nextAction, claim: claimed.claim });
    expect(f.raises()).toEqual([{ id: debt.id, reason: `the commissioning job ${BUILDER} is done`, due_at: now, was_due_at: DUE_ISO }]);
    expect(f.cards()).toHaveLength(1);
    expect(f.cards()[0]!.detail).toContain(`Raised to Gru: the commissioning job ${BUILDER} is done. `);
    expect(f.gruView().items.some((item) => item.jobId === REPORT && item.state === 'needs-gru')).toBe(true);

    vi.setSystemTime(START + 25 * MINUTE);
    expect(f.pass()).toMatchObject({ raised: 0, published: 0 });
    expect(f.ledger.raiseReportObligation({ jobId: REPORT, reason: 'asked again' })).toMatchObject({ raised: false });
    expect(f.raises()).toHaveLength(1);
    expect(f.cards()).toHaveLength(1);
  });

  it('makes a held debt due when its commissioning job no longer exists', () => {
    const f = fixture();
    f.deliver();
    f.db.handle.exec('PRAGMA foreign_keys = OFF');
    f.db.handle.prepare('DELETE FROM jobs WHERE id = ?').run(BUILDER);

    expect(f.pass()).toMatchObject({ raised: 1, published: 1, failed: 0 });
    expect(f.cards()[0]!.detail).toContain(`Raised to Gru: the commissioning job ${BUILDER} no longer exists. `);
  });

  it('lets the commissioning job settle over HTTP before the due time: no card and no Gru-owed item ever exist', async () => {
    const f = fixture();
    const settle = await dispositionRoute(f);
    const owed: string[] = [];
    const look = (): void => {
      owed.push(...f.mailbox.snapshot().items
        .filter((item) => item.state === 'needs-gru' && (item.jobId === REPORT || item.reasons.some((reason) => reason.label === KIND)))
        .map((item) => item.id));
    };
    f.deliver();
    look();
    f.pass();
    look();

    vi.setSystemTime(START + 9 * MINUTE);
    const response = await settle(REPORT, { outcome: 'acted', directive_job_id: BUILDER, by: BUILDER });
    expect(response).toMatchObject({ status: 200, body: { status: 'done', obligation_state: 'settled' } });
    look();
    vi.setSystemTime(DUE + 60 * MINUTE);
    expect(f.pass()).toMatchObject({ published: 0, raised: 0, failed: 0 });
    look();

    expect(owed).toEqual([]);
    expect(f.cards()).toEqual([]);
    expect(f.ledger.getJob(REPORT)?.status).toBe('done');
  });

  it('lets Gru settle a held report early', async () => {
    const f = fixture();
    const settle = await dispositionRoute(f);
    f.deliver();

    const response = await settle(REPORT, { outcome: 'dismissed', note: 'covered by the owner hold', by: 'gru' });
    expect(response).toMatchObject({ status: 200, body: { status: 'done', obligation_state: 'closed' } });
    expect(f.pass()).toMatchObject({ published: 0, raised: 0, failed: 0 });
    expect(f.cards()).toEqual([]);
  });

  it('retires a held report with no card when the reviewed head moves before the due time', () => {
    const f = fixture();
    f.ledger.setJobPr(BUILDER, PR);
    f.observeBuilderHead(REVIEWED);
    f.deliver();
    expect(f.pass()).toMatchObject({ superseded: 0, published: 0 });
    f.observeBuilderHead('b'.repeat(40));

    expect(f.pass()).toMatchObject({ superseded: 1, published: 0, raised: 0, failed: 0 });
    expect(f.ledger.getJob(REPORT)?.status).toBe('done');
    expect(f.cards()).toEqual([]);
  });

  it('retires rather than raises when the commissioning job ended because its own reviewed PR merged', () => {
    const f = fixture();
    f.deliver();
    f.mergeBuilderPr();

    expect(f.pass()).toMatchObject({ superseded: 1, published: 0, raised: 0, failed: 0 });
    expect(f.ledger.getJob(REPORT)?.status).toBe('done');
    expect(f.cards()).toEqual([]);
    expect(f.raises()).toEqual([]);
  });

  it('still raises an ended commissioner\'s debt while live directive control defers the auto-supersede', () => {
    const f = fixture();
    f.deliver();
    f.ledger.beginDirectiveIntent({ jobId: REPORT, requestId: 'live-follow-up', directive: 'follow up on the report lane', holder: 'fixture' });
    f.mergeBuilderPr();

    expect(f.pass()).toMatchObject({ superseded: 0, raised: 1, published: 1, failed: 0 });
    expect(f.cards()[0]!.detail).toContain(`Raised to Gru: the commissioning job ${BUILDER} is merged. `);
    expect(f.ledger.listJobEventsByKinds(REPORT, ['report.supersede-deferred'])).toHaveLength(1);
  });

  it('keeps every debt with no unfinished commissioning job Gru\'s at once, as before', () => {
    const f = fixture();
    f.startJob('finished-builder');
    f.ledger.setJobStatus('finished-builder', 'done');
    const cases: readonly (readonly [string, string | null])[] = [
      ['by-gru', 'gru'], ['by-nobody', null], ['by-a-name', 'silas'], ['by-itself', 'by-itself'], ['by-finished', 'finished-builder'],
    ];
    for (const [id, commissioner] of cases) {
      const debt = f.deliver(id, commissioner);
      expect(debt.dueAt, id).toBeNull();
      expect(debt.nextAction, id).toEqual({ kind: 'gru-decision', decision:
        `commissioner ${commissioner ?? 'gru'} owes the review report disposition: acted (route findings as a directive), dismissed (with a reason), or superseded` });
      expect(debt.description, id).toBe(`report handback delivered — commissioner ${commissioner ?? 'gru'} owes one disposition (job ${id}, target ${PR})`);
      expect(f.gruView(id).items.map((item) => item.state), id).toEqual(['needs-gru']);
    }

    expect(f.pass()).toMatchObject({ published: cases.length, raised: 0, failed: 0 });
    for (const [id, commissioner] of cases) {
      expect(f.cards(id), id).toHaveLength(1);
      expect(f.cards(id)[0]!.detail, id).toMatch(new RegExp(`^Commissioner ${commissioner ?? 'gru'} owes one disposition`, 'u'));
    }
  });

  it('opens a backfilled debt with no due time even when its commissioner is an unfinished job', () => {
    const f = fixture();
    f.ledger.addJob({ id: 'legacy-report', repo: 'demo', title: 'legacy review' });
    f.ledger.setJobStatus('legacy-report', 'working');
    f.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'legacy-report', payload: { report: 'old findings' } });
    f.ledger.setJobStatus('legacy-report', 'delivered');

    f.ledger.applyReportBackfill({ jobId: 'legacy-report', deliverable: 'review', outcome: 'obligation-opened',
      reason: 'fixture backfill', commissioner: BUILDER });

    expect(f.ledger.findReportObligation('legacy-report')).toMatchObject({ state: 'open', dueAt: null });
    expect(f.pass()).toMatchObject({ published: 0, raised: 0, failed: 0 });
  });

  it('keeps the debt held while the commissioning job is blocked or in review and its minion is idle', () => {
    const f = fixture();
    f.ledger.registerAgent({ id: 'builder-minion', role: 'minion', jobId: BUILDER });
    f.ledger.setAgentState('builder-minion', 'idle');
    f.ledger.setJobStatus(BUILDER, 'blocked');
    f.startJob('reviewing-builder');
    f.ledger.setJobPr('reviewing-builder', 'https://git.example.invalid/o/r/pull/643');
    f.ledger.setJobStatus('reviewing-builder', 'in-review');
    const cases: readonly (readonly [string, string])[] = [['of-blocked', BUILDER], ['of-in-review', 'reviewing-builder']];
    for (const [id, commissioner] of cases) expect(f.deliver(id, commissioner).dueAt, id).toBe(DUE_ISO);

    vi.setSystemTime(DUE - MINUTE);
    expect(f.pass()).toMatchObject({ published: 0, raised: 0, failed: 0 });
    for (const [id] of cases) {
      expect(f.gruView(id).items, id).toEqual([]);
      expect(f.cards(id), id).toEqual([]);
      expect(f.ledger.findReportObligation(id)?.dueAt, id).toBe(DUE_ISO);
    }
  });

  it('does not bring a held debt back to Gru early after it surfaced beside another incident', () => {
    const f = fixture();
    const debt = f.deliver();
    f.ledger.registerAgent({ id: 'reviewer', role: 'minion', jobId: REPORT });
    const incident = f.ledger.recordNotification({ id: 'reviewer-incident', kind: 'fixture.reviewer-incident',
      routing: 'action-required', severity: 'error', title: 'reviewer needs a look', agentId: 'reviewer' });
    const surfaced = f.mailbox.snapshot().items.find((item) => item.jobId === REPORT)!;
    expect(surfaced.state).toBe('needs-gru');
    expect(surfaced.references).toContainEqual({ kind: 'obligation', id: debt.id });

    f.ledger.resolveNotificationById(incident.id, 'fixture');
    const retained = f.mailbox.snapshot().items.find((item) => item.jobId === REPORT)!;
    expect(retained).toMatchObject({ state: 'waiting', disposition: { sourceObligationId: debt.id, recheckAt: DUE_ISO } });
    expect(retained.disposition?.dependency).toContain(`commissioner ${BUILDER} owes the review report disposition`);
    expect(f.mailbox.attentionPage(50)).toEqual([]);
    expect(f.gruView().rechecks).toContain(DUE);

    vi.setSystemTime(DUE);
    expect(f.mailbox.attentionPage(50).map((item) => item.jobId)).toEqual([REPORT]);
  });
});
