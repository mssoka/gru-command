import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { BoardEngine } from '../src/board/engine.js';
import type { DeployDriftView } from '../src/board/deploy-drift.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { isValidSnapshot } from '../web/src/lib/board-protocol.js';

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function fresh(engineOptions: Partial<ConstructorParameters<typeof BoardEngine>[0]> = {}): {
  api: LedgerApi;
  engine: BoardEngine;
  db: LedgerDb;
} {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-board-v4-'));
  cleanupDirs.push(dir);
  const db = new LedgerDb(dir);
  const bus = new EventBus();
  const api = new LedgerApi(db.handle, { bus });
  return { api, engine: new BoardEngine({ ledger: api, bus, ...engineOptions }), db };
}

describe('board engine — v4 snapshot blocks', () => {
  it('ships null build/verify/selfHeal and an empty-but-real Silas view when unwired', () => {
    const { engine } = fresh({ now: () => Date.parse('2026-09-23T12:00:00.000Z') });
    const snapshot = engine.snapshot();
    expect(snapshot.build).toBeNull();
    expect(snapshot.verify).toBeNull();
    expect(snapshot.selfHeal).toBeNull();
    expect(snapshot.silas).toEqual({
      lastWakeAt: null,
      lastTickAt: null,
      lastReconcileAt: null,
      lastReconcileFailedAt: null,
      reconcileFailedNewer: false,
      lastUsefulActionAt: null,
      nextAction: null,
      openTurnSince: null,
      reconciliationsToday: 0,
      checkedAt: '2026-09-23T12:00:00.000Z',
    });
  });

  it('carries injected deploy-drift / verify-queue / self-heal views verbatim', () => {
    const drift: DeployDriftView = {
      buildRev: 'a'.repeat(40),
      buildCommittedAt: '2026-09-20T10:00:00.000Z',
      originMainRev: 'b'.repeat(40),
      originMainCommittedAt: '2026-09-22T08:00:00.000Z',
      commitsBehind: 43,
      latestTag: 'v1.0.1',
      buildTag: 'v1.0.0',
      updateAvailable: true,
      checkedAt: '2026-09-23T12:00:00.000Z',
      checkError: null,
    };
    const { engine } = fresh({
      buildDrift: () => drift,
      verifyQueue: () => ({ lockInUse: true, activeRuns: 1, queuedRuns: 2, workerBudget: 8, workersPerRun: 4 }),
      selfHeal: () => ({ sessionsResumed: 3, sessionsOrphaned: 1, since: '2026-09-23T09:00:00.000Z' }),
    });
    const snapshot = engine.snapshot();
    expect(snapshot.build).toEqual(drift);
    expect(snapshot.verify).toEqual({ lockInUse: true, activeRuns: 1, queuedRuns: 2, workerBudget: 8, workersPerRun: 4 });
    expect(snapshot.selfHeal).toEqual({ sessionsResumed: 3, sessionsOrphaned: 1, since: '2026-09-23T09:00:00.000Z' });
  });

  it('derives Silas health from the durable event stream: last wake + state corrections today', () => {
    const realNow = Date.now();
    const { api, engine } = fresh({ now: () => realNow });
    api.appendCustomEvent({ kind: 'silas.pr-registered', payload: { url: 'https://example.invalid/pr/1' } });
    api.appendCustomEvent({ kind: 'silas.wake', payload: { trigger: 'sweep', actionable: 2 } });
    api.appendCustomEvent({ kind: 'silas.rebrief', payload: {} });
    api.appendCustomEvent({ kind: 'some.other.kind', payload: {} });
    const view = engine.snapshot().silas;
    expect(view.lastWakeAt).not.toBeNull();
    expect(view.reconciliationsToday).toBe(2); // pr-registered + rebrief; the wake itself is not a reconciliation
    expect(view.checkedAt).toBe(new Date(realNow).toISOString());

    // The sweep-ack release receipt (issue #117) counts as a recorded
    // silas action: it advances both the last-useful-action timestamp and
    // the daily count, exactly like the other machine-action kinds.
    const { api: api2, engine: engine2 } = fresh({ now: () => realNow });
    api2.appendCustomEvent({ kind: 'silas.lane-released', payload: { rule_id: 'sweep-ack', by: 'silas' } });
    const releaseView = engine2.snapshot().silas;
    expect(releaseView.lastUsefulActionAt).not.toBeNull();
    expect(releaseView.reconciliationsToday).toBe(1);

    // An engine whose clock is two days ahead sees zero "today" events —
    // the day boundary is real, not a rolling total.
    const { engine: later } = fresh({ now: () => realNow + 48 * 60 * 60 * 1_000 });
    // Reuse the same ledger? fresh() mints one; assert on an empty ledger
    // instead: no events ⇒ null wake + zero count.
    expect(later.snapshot().silas).toMatchObject({ lastWakeAt: null, reconciliationsToday: 0 });

    // Same ledger, clock forwarded: today's window excludes yesterday's events.
    const forwarded = new BoardEngine({
      ledger: api,
      bus: new EventBus(),
      now: () => realNow + 48 * 60 * 60 * 1_000,
    });
    expect(forwarded.snapshot().silas.reconciliationsToday).toBe(0);
    expect(forwarded.snapshot().silas.lastWakeAt).not.toBeNull(); // the record outlives the day
  });

  it('separates tick/reconcile health by outcome and reports an open turn from supervision (#163)', () => {
    const stamp = '2026-09-23T12:00:00.000Z';
    const { api, engine } = fresh({
      now: () => Date.parse(stamp),
      // A live silas record with an open turn is the only source of
      // openTurnSince; the wake marker supplies the start timestamp.
      supervisionFor: (agentId) =>
        agentId === 'silas-live'
          ? {
              agentId,
              role: 'silas',
              slotId: 'silas-ops',
              state: 'watching',
              restarts: 0,
              breakerOpen: false,
              stopReason: null,
              openTurn: true,
              openControl: false,
              openToolCalls: 0,
              lastEventAt: stamp,
              lastFileBytes: 1,
            }
          : null,
    });
    api.registerAgent({ id: 'silas-live', role: 'silas' });
    api.setAgentState('silas-live', 'streaming');
    const wake = api.appendCustomEvent({ kind: 'silas.wake', payload: { trigger: 'sweep', actionable: 1 } });
    const tick = api.appendCustomEvent({ kind: 'silas.tick', payload: { trigger: 'sweep', wake_in_flight: true } });
    api.appendCustomEvent({ kind: 'silas.reconcile-failed', payload: { trigger: 'sweep', ok: false, error: 'oh no' } });
    const action = api.appendCustomEvent({ kind: 'silas.escalated', jobId: null, payload: {} });
    const down = engine.snapshot().silas;
    expect(down.lastTickAt).toBe(tick.ts);
    expect(down.lastReconcileAt).toBeNull(); // a failed pass is never a completed reconciliation
    expect(down.lastReconcileFailedAt).not.toBeNull();
    expect(down.reconcileFailedNewer).toBe(true); // a newer failure outranks the old success
    expect(down.lastUsefulActionAt).toBe(action.ts);
    expect(down.openTurnSince).toBe(wake.ts);

    api.appendCustomEvent({ kind: 'silas.reconcile', payload: { trigger: 'sweep', ok: true, counts: {} } });
    const recovered = engine.snapshot().silas;
    expect(recovered.lastReconcileAt).not.toBeNull();
    expect(recovered.lastReconcileFailedAt).not.toBeNull(); // history stays honest
    expect(recovered.reconcileFailedNewer).toBe(false); // the newest pass is the success
  });

  it('derives PR state from the record: none → open → merged (conflicting awaits its sweep)', () => {
    const { api, engine } = fresh();
    const job = api.addJob({ id: 'pr-state-job', repo: 'demo-repo', title: 'PR state' });
    api.setJobStatus(job.id, 'working');
    expect(engine.snapshot().repos.flatMap((r) => r.jobs).find((j) => j.id === job.id)?.prState).toBeNull();

    api.setJobPr(job.id, 'https://example.invalid/pr/7');
    api.setJobStatus(job.id, 'in-review');
    expect(engine.snapshot().repos.flatMap((r) => r.jobs).find((j) => j.id === job.id)?.prState).toBe('open');

    api.setJobStatus(job.id, 'merged');
    expect(engine.snapshot().repos.flatMap((r) => r.jobs).find((j) => j.id === job.id)?.prState).toBe('merged');
  });
  it('a done job never presents its registered PR as open (closed-without-merge receipt)', () => {
    const { api, engine } = fresh();
    const job = api.addJob({ id: 'closed-pr-job', repo: 'demo-repo', title: 'Closed PR' });
    api.setJobStatus(job.id, 'working');
    api.setJobPr(job.id, 'https://example.invalid/pr/9');
    api.setJobStatus(job.id, 'in-review');
    expect(engine.snapshot().repos.flatMap((r) => r.jobs).find((j) => j.id === job.id)?.prState).toBe('open');
    // A terminal lane is a closed receipt: its registered PR is never
    // presented as open, and closure never infers a merge.
    api.setJobStatus(job.id, 'done');
    expect(engine.snapshot().repos.flatMap((r) => r.jobs).find((j) => j.id === job.id)?.prState).toBeNull();
  });

  it('attributes only Silas-issued actions and projects the durable next action (#163 review)', () => {
    const { api, engine } = fresh({ now: () => Date.now() });
    const job = api.addJob({ id: 'job-next', repo: 'demo', title: 't', briefing: 'b' });
    api.setJobStatus(job.id, 'working');
    // An unrelated obligation write is machine debt, never a Silas action.
    api.recordBlockedObservation(job.id, {
      logicalStep: 'operation',
      category: { kind: 'unknown' },
      observedAtSeq: api.latestEventSeq(),
    });
    const machine = engine.snapshot().silas;
    expect(machine.lastUsefulActionAt).toBeNull();
    expect(machine.reconciliationsToday).toBe(0);
    expect(machine.nextAction).toContain('gru-decision');
    expect(machine.nextAction).toContain(job.id);

    // A Silas-issued machine action advances both the timestamp and today's
    // count.
    const settled = api.appendCustomEvent({ kind: 'silas.directive-settled', jobId: job.id, payload: {} });
    const silas = engine.snapshot().silas;
    expect(silas.lastUsefulActionAt).toBe(settled.ts);
    expect(silas.reconciliationsToday).toBe(1);

    // Pass-ATTRIBUTED progress is machine follow-through too; a generic
    // phase/obligation event from another lane is not credited to Silas.
    const advanced = api.appendCustomEvent({ kind: 'silas.reconcile-advanced', jobId: job.id, payload: { advanced: 1 } });
    const afterPhase = engine.snapshot().silas;
    expect(afterPhase.lastUsefulActionAt).toBe(advanced.ts);
    expect(afterPhase.reconciliationsToday).toBe(2);
  });

  it('keeps the durable next action visible behind settled history and names a verification wait (#163 review)', () => {
    const { api, engine } = fresh({ now: () => Date.now() });
    api.addJob({ id: 'job-history', repo: 'demo', title: 't', briefing: 'b' });
    api.setJobStatus('job-history', 'working');
    // 50 dispositioned (suspended) obligations precede the live one.
    for (let i = 0; i < 50; i += 1) {
      const row = api.recordBlockedObservation('job-history', {
        logicalStep: 'operation',
        category: { kind: 'unknown' },
        incidentKey: `settled-${i}`,
        observedAtSeq: api.latestEventSeq(),
      });
      api.suspendObligation(row.id, 'dispositioned history');
    }
    api.addJob({ id: 'job-live-next', repo: 'demo', title: 't', briefing: 'b' });
    api.setJobStatus('job-live-next', 'working');
    api.recordBlockedObservation('job-live-next', {
      logicalStep: 'operation',
      category: { kind: 'unknown' },
      observedAtSeq: api.latestEventSeq(),
    });
    const projected = engine.snapshot().silas.nextAction;
    expect(projected).toContain('job-live-next');
    expect(projected).toContain('gru-decision');

    // A recorded verification wait with no same-scope answer is named as
    // the wait reason.
    const { api: waitApi, engine: waitEngine } = fresh({ now: () => Date.now() });
    waitApi.addJob({ id: 'job-wait-health', repo: 'demo', title: 't', briefing: 'b' });
    waitApi.setJobStatus('job-wait-health', 'working');
    waitApi.appendCustomEvent({
      kind: 'verification.lock-timeout',
      jobId: 'job-wait-health',
      payload: { scope: 'full', request_id: 'req-h', head: 'head-h', wait_ms: 1_000 },
    });
    const waiting = waitEngine.snapshot().silas.nextAction;
    expect(waiting).toContain('verification wait');
    expect(waiting).toContain('full@head-h');
    // A same-scope completion answers it.
    waitApi.appendCustomEvent({
      kind: 'verification.completed',
      jobId: 'job-wait-health',
      payload: { ok: true, scope: 'full', run_id: 'run-h', sha: 'head-h' },
    });
    expect(waitEngine.snapshot().silas.nextAction).toBeNull();
  });

  it('a binned lane is a terminal closed receipt: prState null and bound machine rows are receipts', () => {
    const { api, engine } = fresh();
    api.addJob({ id: 'discard-receipt', repo: 'demo', title: 'Discarded lane', briefing: 'b' });
    api.setJobStatus('discard-receipt', 'working');
    api.setJobPr('discard-receipt', 'https://github.com/acme/demo/pull/9');
    api.registerAgent({ id: 'minion-discard', role: 'minion', jobId: 'discard-receipt', sessionFile: '/s.jsonl' });
    api.setAgentState('minion-discard', 'idle'); // stopped before the intentional discard
    api.setJobStatus('discard-receipt', 'binned');
    const job = engine
      .snapshot()
      .repos.flatMap((repo) => repo.jobs)
      .find((candidate) => candidate.id === 'discard-receipt');
    expect(job?.status).toBe('binned');
    // A discarded lane is a closed receipt exactly like done: never an
    // open-PR claim (and no fabricated merge either).
    expect(job?.prState).toBeNull();
    expect(engine.isClosedReceipt('minion-discard')).toBe(true);
    // The record keeps the full history: the PR registration and the
    // working hop are still on the event stream.
    expect(api.latestJobEvent('discard-receipt', 'job.pr')?.payload).toMatchObject({
      url: 'https://github.com/acme/demo/pull/9',
    });
    const hops = api
      .listJobEvents('discard-receipt')
      .filter((event) => event.kind === 'job.status')
      .map((event) => (event.payload as { to: string }).to);
    expect(hops).toEqual(['binned', 'working']); // newest first
  });

  it('projects every plan that is not archived for the PLANS band, with its shape, the cards that wait and the oldest wait (#693)', () => {
    const { api, engine } = fresh();
    const at = (minute: number): string => `2026-12-16T10:${String(minute).padStart(2, '0')}:00.000Z`;
    const sections = { what: 'Two people, one list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.' };
    const card = (key: string): Record<string, unknown> => ({
      key, kind: 'open', question: 'Is there anything this must never do?', context: 'One line is enough.',
    });
    const fresh1 = api.createPlan({ name: 'Fresh idea' }, () => false, at(1)).id;
    const deciding = api.createPlan({ name: 'Pantry Pal' }, () => false, at(2)).id;
    api.recordPlanBlueprint(deciding, { document: { sections } }, at(3));
    api.askPlanQuestions(deciding, [card('stakes')], at(4));
    api.askPlanQuestions(deciding, [card('sign-in')], at(5));
    // A parked card still waits for the owner.
    api.parkPlanQuestion(deciding, 'stakes', at(6));
    const agreed = api.createPlan({ name: 'Invoice export' }, () => false, at(7)).id;
    api.recordPlanBlueprint(agreed, { document: { shape: 'agreed', sections, requirements: [{ id: 'R1', text: 'One list.' }], build: { heists: [{ key: 'list', title: 'One list', goal: 'One list for both.', verify: 'Both phones show it.', covers: ['R1'] }] } } }, at(8));
    const archived = api.createPlan({ name: 'Old idea' }, () => false, at(9)).id;
    api.askPlanQuestions(archived, [card('stakes')], at(10));
    api.archivePlan(archived, at(11));

    // GC could not create the repository of a plan that has none: the newest try, in one line.
    api.recordPlanRepoFailed({ planId: fresh1, approvalId: 'v1-0123456789abcdef', name: 'fresh-idea', host: 'github.com', step: 'remote', words: 'GitHub refused to create fresh-idea: your account may not create repositories there.' });

    const snapshot = engine.snapshot();
    expect(snapshot.plans).toEqual([
      { id: agreed, name: 'Invoice export', blueprintRevision: 1, shape: 'agreed', openQuestions: 0, oldestWaitingAt: null, updatedAt: at(8), build: null, repoFailure: null },
      { id: deciding, name: 'Pantry Pal', blueprintRevision: 1, shape: 'drafting', openQuestions: 2, oldestWaitingAt: at(4), updatedAt: at(6), build: null, repoFailure: null },
      {
        id: fresh1, name: 'Fresh idea', blueprintRevision: 0, shape: null, openQuestions: 0, oldestWaitingAt: null, updatedAt: at(1), build: null,
        repoFailure: { name: 'fresh-idea', words: 'GitHub refused to create fresh-idea: your account may not create repositories there.', failedAt: expect.any(String) },
      },
    ]);
    // What the server sends is what the board takes.
    expect(isValidSnapshot(JSON.parse(JSON.stringify(snapshot)) as unknown)).toBe(true);
  });

  it('sends the plans as null when they cannot be read, never a broken snapshot nor "no plans", and logs the change once each way (#693)', () => {
    const logged: { level: string; message: string; fields: unknown }[] = [];
    const dir = mkdtempSync(join(tmpdir(), 'gru-command-board-v4-'));
    cleanupDirs.push(dir);
    const db = new LedgerDb(dir);
    const bus = new EventBus();
    const api = new LedgerApi(db.handle, { bus });
    // The board's plan read fails while `failing`; everything else reads as usual.
    let failing = true;
    const ledger = Object.create(api, {
      listPlansInPlanning: {
        value: () => {
          if (failing) throw new Error('plans table is locked');
          return api.listPlansInPlanning();
        },
      },
    }) as LedgerApi;
    const engine = new BoardEngine({ ledger, bus, log: (level, message, fields) => logged.push({ level, message, fields }) });
    const snapshot = engine.snapshot();
    expect(snapshot.plans).toBeNull();
    expect(snapshot.repos).toEqual([]);
    expect(isValidSnapshot(JSON.parse(JSON.stringify(snapshot)) as unknown)).toBe(true);
    // Every push while it fails sends null, but the failure is logged once.
    expect(engine.snapshot().plans).toBeNull();
    expect(engine.snapshot().plans).toBeNull();
    const failed = { level: 'error', message: 'plans view read failed; the PLANS band says so until it reads again', fields: { error: 'Error: plans table is locked' } };
    expect(logged).toEqual([failed]);
    // It reads again: logged once, then quiet.
    failing = false;
    expect(engine.snapshot().plans).toEqual([]);
    expect(engine.snapshot().plans).toEqual([]);
    const again = { level: 'info', message: 'plans view reads again', fields: undefined };
    expect(logged).toEqual([failed, again]);
    // A new failure is a new change: logged once more.
    failing = true;
    engine.snapshot();
    engine.snapshot();
    expect(logged).toEqual([failed, again, failed]);
  });

  it('leaves archived plans out in SQL, so an archived row this build cannot read never empties the band (#693)', () => {
    const { api, engine, db } = fresh();
    const sections = { what: 'Two people, one list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.' };
    const live = api.createPlan({ name: 'Pantry Pal' }, () => false, '2026-12-16T10:01:00.000Z').id;
    const old = api.createPlan({ name: 'Old idea' }, () => false, '2026-12-16T10:02:00.000Z').id;
    api.recordPlanBlueprint(old, { document: { sections } }, '2026-12-16T10:03:00.000Z');
    api.archivePlan(old, '2026-12-16T10:04:00.000Z');
    // A shape a newer build wrote, before a rollback to this one.
    db.handle.prepare(`UPDATE plan_blueprints SET body = json_set(body, '$.shape', 'shipped') WHERE plan_id = ?`).run(old);
    expect(() => api.listPlans()).toThrow('plan_blueprints row has unknown shape "shipped"');
    expect(engine.snapshot().plans?.map((plan) => plan.id)).toEqual([live]);
  });

  it('refuses a plan name with nothing visible, and a stored one still reaches the board as it is (#693)', () => {
    const { api, engine, db } = fresh();
    for (const name of ['\u200b', '\u2060', '\u0301', '\u200d\u200b', '\u3164', '\u115f\u1160', '\uffa0 \u2800', '\u034f']) {
      expect(() => api.createPlan({ name }, () => false), JSON.stringify(name)).toThrow(
        expect.objectContaining({ code: 'plan_invalid', message: 'plan name must carry a visible character; give the plan a name the owner can read' }),
      );
    }
    expect(api.listPlans()).toEqual([]);
    // A row stored before the rule: the board takes the snapshot, and the
    // band draws the name readably (web/src/ui/board-plans.test.ts).
    db.handle.prepare(`INSERT INTO plans (id, name, repo, status, blueprint_revision, created_at, updated_at)
      VALUES ('plan-0000000000aa', ?, NULL, 'planning', 0, '2026-12-16T10:00:00.000Z', '2026-12-16T10:00:00.000Z')`).run('\u2060');
    const snapshot = engine.snapshot();
    expect(snapshot.plans?.map((plan) => plan.name)).toEqual(['\u2060']);
    expect(isValidSnapshot(JSON.parse(JSON.stringify(snapshot)) as unknown)).toBe(true);
  });
});
