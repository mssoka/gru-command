import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LedgerDb } from '../src/ledger/db.js';
import { LedgerApi } from '../src/ledger/api.js';
import { EventBus } from '../src/events/bus.js';
import {
  CHILD_WAKE_MAX_FAILED,
  CHILD_WAKE_REPORT_MAX_CHARS,
  createChildResultWaker,
  renderChildResultWake,
  type ChildResultWaker,
} from '../src/dispatch/child-wake.js';

const dirs: string[] = [];
const wakers: ChildResultWaker[] = [];
const dbs: LedgerDb[] = [];

afterEach(() => {
  for (const waker of wakers.splice(0)) waker.dispose();
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Run { readonly jobId: string; readonly requestId: string; readonly directive: string }

/** One job with a top-level parent minion in its turn, and a waker over
 * the real ledger whose run records the accepted request. */
function scene() {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-child-wake-'));
  dirs.push(dir);
  const db = new LedgerDb(dir);
  dbs.push(db);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  ledger.addJob({ id: 'job-1', repo: 'fixture-child-wake', title: 'child wake', briefing: 'Build the feature.' });
  ledger.setJobStatus('job-1', 'working');
  ledger.registerAgent({ id: 'parent-1', role: 'minion', jobId: 'job-1', parentage: 'top-level' });
  ledger.setAgentState('parent-1', 'streaming');
  const runs: Run[] = [];
  const logs: { readonly level: string; readonly msg: string }[] = [];
  const flags = { roll: false };
  /** Ledger calls the waker made, by method, when started `counted`. */
  const calls = new Map<string, number>();
  const filters: unknown[] = [];
  let count = 0;
  const countedLedger = new Proxy(ledger, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        calls.set(String(property), (calls.get(String(property)) ?? 0) + 1);
        if (property === 'listChildWorkers') filters.push(args[0]);
        return (value as (...inner: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  /** A run for this job's wake stays open until the test resolves it. */
  const gates = new Map<string, Promise<void>>();
  const start = (options: { readonly counted?: boolean; readonly then?: (requestId: string) => void } = {}): ChildResultWaker => {
    const waker = createChildResultWaker({
      ledger: options.counted === true ? countedLedger : ledger, bus, batchMs: 0, sweepMs: 0,
      rollUnderWay: () => flags.roll,
      run: async ({ jobId, requestId }) => {
        runs.push({ jobId, requestId, directive: (JSON.parse(ledger.getDirective(requestId)!.payload) as { directive: string }).directive });
        await gates.get(jobId);
        options.then?.(requestId);
      },
      log: (level, msg) => { logs.push({ level, msg }); },
    });
    wakers.push(waker);
    return waker;
  };
  const child = (parentAgentId = 'parent-1', jobId = 'job-1'): string => {
    count += 1;
    const id = `child-${count}`;
    ledger.admitChildWorker({ id, parentAgentId, jobId, purpose: `purpose ${count}`, authority: 'read-only', task: 'Read src/.', idempotencyKey: `k-${count}` });
    return id;
  };
  /** As the child service ends one: its result, then its session closes. */
  const end = (id: string, summary: string): void => {
    ledger.recordChildResult(id, { state: 'done', summary, ref: null });
    ledger.setAgentState(id, 'disposed');
  };
  /** Old finished work, written straight into the tables in one
   * transaction (the ledger's own writes would take seconds): `jobs` done
   * jobs, each with a disposed parent and four ended children. */
  const history = (jobs: number): void => {
    const at = '2026-01-01T00:00:00.000Z';
    const sql = db.handle;
    const job = sql.prepare("INSERT INTO jobs (id, repo, title, status, created_at, updated_at) VALUES (?, 'fixture-child-wake', 'old work', 'done', ?, ?)");
    const agent = sql.prepare("INSERT INTO agents (id, role, job_id, state, parent_agent_id, parentage, created_at, updated_at) VALUES (?, 'minion', ?, 'disposed', ?, ?, ?, ?)");
    const child = sql.prepare(`INSERT INTO child_workers (id, agent_id, parent_agent_id, job_id, purpose, authority, task, idempotency_key, payload_hash, state,
      result_state, result_summary, created_at, finished_at, updated_at) VALUES (?, ?, ?, ?, 'old', 'read-only', 'Read src/.', ?, 'old', 'done', 'done', 'old report', ?, ?, ?)`);
    sql.exec('BEGIN');
    for (let index = 0; index < jobs; index += 1) {
      const jobId = `old-job-${index}`;
      const parent = `old-parent-${index}`;
      job.run(jobId, at, at);
      agent.run(parent, jobId, null, 'top-level', at, at);
      for (let slot = 0; slot < 4; slot += 1) {
        const id = `old-child-${index}-${slot}`;
        agent.run(id, jobId, parent, 'child', at, at);
        child.run(id, id, parent, jobId, id, at, at, at);
      }
    }
    sql.exec('COMMIT');
  };
  return { ledger, runs, logs, flags, calls, filters, gates, start, child, end, history };
}

/** The ledger methods that read every agent or every child ever made. */
const HISTORY_WIDE = ['listAgents', 'durableSupervisionStops'];

describe('child-result wakes (issue #161 (6))', () => {
  it('wakes a parent once its turn has ended, with every child that ended meanwhile, as one directive request', async () => {
    const s = scene();
    const waker = s.start();
    const first = s.child();
    const second = s.child();
    s.end(first, 'first report');
    s.end(second, 'second report');
    await waker.idle();
    expect(s.runs).toEqual([]); // the parent is still in its turn
    s.ledger.setAgentState('parent-1', 'idle');
    await waker.idle();
    expect(s.runs.map((run) => [run.jobId, run.requestId])).toEqual([['job-1', 'child-results:parent-1:1']]);
    expect(s.runs[0]!.directive).toContain('child workers on your job ended after your last turn did');
    for (const text of [first, 'first report', second, 'second report', 'purpose 1', 'purpose 2']) expect(s.runs[0]!.directive).toContain(text);
    expect(s.ledger.childResultWakes('parent-1')).toEqual([{ requestId: 'child-results:parent-1:1', childIds: [first, second] }]);
    const intent = s.ledger.listJobEvents('job-1', { kinds: ['silas.directive-intent'] })[0]!;
    expect(intent.payload).toMatchObject({ request_id: 'child-results:parent-1:1', holder: 'child-results' });
    await waker.sweep();
    expect(s.runs).toHaveLength(1);
  });

  it('waits while a sibling child still works, then one wake carries every child that ended', async () => {
    const s = scene();
    s.ledger.setAgentState('parent-1', 'idle');
    const waker = s.start();
    const quick = s.child();
    const slow = s.child();
    s.end(quick, 'quick report');
    await waker.idle();
    await waker.sweep();
    expect(s.runs).toEqual([]);
    s.end(slow, 'slow report');
    await waker.idle();
    expect(s.runs).toHaveLength(1);
    expect(s.ledger.childResultWakes('parent-1')).toEqual([{ requestId: 'child-results:parent-1:1', childIds: [quick, slow] }]);
  });

  it('never carries a result the parent read itself, and wakes an idle parent when a child ends', async () => {
    const s = scene();
    s.ledger.setAgentState('parent-1', 'idle');
    const waker = s.start();
    const read = s.child();
    const fresh = s.child();
    s.ledger.setAgentState('parent-1', 'streaming');
    s.end(read, 'read in the turn');
    s.ledger.recordChildResultsSeen('parent-1', [read, fresh], 'list'); // fresh has not ended: not marked
    expect([...s.ledger.childResultsSeen('parent-1')]).toEqual([read]);
    s.ledger.setAgentState('parent-1', 'idle');
    await waker.idle();
    expect(s.runs).toEqual([]);
    s.end(fresh, 'ended while idle');
    await waker.idle();
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]!.directive).toContain('a child worker on your job ended after your last turn did');
    expect(s.runs[0]!.directive).toContain('ended while idle');
    expect(s.runs[0]!.directive).not.toContain(read);
  });

  it('never wakes a parked, stopped or mid-roll parent, or one whose lane another directive holds; the end of each hold wakes it', async () => {
    const holds: readonly { readonly label: string; readonly hold: (s: ReturnType<typeof scene>) => void; readonly release: (s: ReturnType<typeof scene>, waker: ChildResultWaker) => Promise<void> }[] = [
      { label: 'parked', hold: (s) => { s.ledger.setJobStatus('job-1', 'parked'); },
        release: async (s) => { s.ledger.setJobStatus('job-1', 'working'); } },
      { label: 'stopped', hold: (s) => { s.ledger.appendCustomEvent({ kind: 'supervision.escalated', agentId: 'parent-1', jobId: 'job-1', payload: { class: 'crash_loop', restarts: 3, slot: null } }); },
        release: async (s) => { s.ledger.appendCustomEvent({ kind: 'supervision.rearmed', agentId: 'parent-1', jobId: 'job-1', payload: {} }); } },
      { label: 'roll', hold: (s) => { s.flags.roll = true; },
        release: async (s, waker) => { s.flags.roll = false; await waker.sweep(); } },
      { label: 'directive', hold: (s) => { s.ledger.beginDirectiveIntent({ jobId: 'job-1', directive: 'Fix the test.', holder: 'silas', requestId: 'other-1' }); },
        release: async (s) => { s.ledger.failDirective({ requestId: 'other-1', reason: 'test' }); } },
    ];
    for (const item of holds) {
      const s = scene();
      const waker = s.start();
      const id = s.child();
      item.hold(s);
      s.end(id, `report under ${item.label}`);
      s.ledger.setAgentState('parent-1', 'idle');
      await waker.idle();
      await waker.sweep();
      expect(s.runs, item.label).toEqual([]);
      await item.release(s, waker);
      await waker.idle();
      expect(s.runs.map((run) => run.directive.includes(`report under ${item.label}`)), item.label).toEqual([true]);
    }
  });

  it('is restart-safe: a new waker repeats no live wake, sends a failed one again, and stops after the failed wakes', async () => {
    const s = scene();
    s.ledger.setAgentState('parent-1', 'idle');
    const before = s.start();
    const id = s.child();
    s.end(id, 'the report');
    await before.idle();
    expect(s.runs.map((run) => run.requestId)).toEqual(['child-results:parent-1:1']);
    before.dispose();
    const after = s.start();
    await after.sweep();
    expect(s.runs).toHaveLength(1); // the live request still carries it
    // A wake's own failure sends nothing at once: each try waits for the
    // next sweep, so the tries span three sweeps (lead review3).
    for (let attempt = 1; attempt < CHILD_WAKE_MAX_FAILED; attempt += 1) {
      s.ledger.failDirective({ requestId: `child-results:parent-1:${attempt}`, reason: 'the turn failed' });
      await after.idle();
      expect(s.runs, `after failure ${attempt}`).toHaveLength(attempt);
      await after.sweep();
      expect(s.runs.at(-1)!.requestId).toBe(`child-results:parent-1:${attempt + 1}`);
    }
    s.ledger.failDirective({ requestId: `child-results:parent-1:${CHILD_WAKE_MAX_FAILED}`, reason: 'the turn failed' });
    await after.idle();
    await after.sweep();
    expect(s.runs).toHaveLength(CHILD_WAKE_MAX_FAILED);
    expect(s.logs.filter((entry) => entry.msg.startsWith('child result never reached its parent'))).toHaveLength(1);
    // A wake the lane refuses writes nothing: its record and its request
    // are one transaction.
    s.ledger.beginDirectiveIntent({ jobId: 'job-1', directive: 'Fix the test.', holder: 'silas', requestId: 'other-2' });
    const late = s.child();
    s.end(late, 'late report');
    await after.idle();
    expect(s.runs).toHaveLength(CHILD_WAKE_MAX_FAILED); // the lane is held
    expect(() => s.ledger.beginChildResultWake({ parentAgentId: 'parent-1', jobId: 'job-1', childIds: [late], directive: 'wake' })).toThrow(/already live/u);
    expect(s.ledger.childResultWakes('parent-1')).toHaveLength(CHILD_WAKE_MAX_FAILED);
  });

  it('a wake that fails in its own turn is not sent again at once: the sweep, another release or a restart sends it (lead review3)', async () => {
    const s = scene();
    s.ledger.setAgentState('parent-1', 'idle');
    const ledger = s.ledger;
    // The wake's own turn: it starts, ends, and its request fails.
    const waker = s.start({ then: (requestId) => {
      ledger.setAgentState('parent-1', 'streaming');
      ledger.setAgentState('parent-1', 'idle');
      ledger.failDirective({ requestId, reason: 'the provider refused the turn' });
    } });
    s.end(s.child(), 'the report');
    await waker.idle();
    expect(s.runs.map((run) => run.requestId)).toEqual(['child-results:parent-1:1']);
    expect(s.logs.some((entry) => entry.msg === 'child result wake did not reach the parent; the next sweep tries again')).toBe(true);
    await waker.sweep();
    expect(s.runs.map((run) => run.requestId)).toEqual(['child-results:parent-1:1', 'child-results:parent-1:2']);
    // Another release (here another directive's end) sends it too.
    ledger.beginDirectiveIntent({ jobId: 'job-1', directive: 'Fix the test.', holder: 'silas', requestId: 'other-1' });
    ledger.failDirective({ requestId: 'other-1', reason: 'test' });
    await waker.idle();
    expect(s.runs.map((run) => run.requestId)).toEqual(['child-results:parent-1:1', 'child-results:parent-1:2', 'child-results:parent-1:3']);
  });

  it('costs nothing when nothing is owed: no ledger read per event or sweep, with no children or thousands of old ones (lead review item 1)', async () => {
    for (const oldJobs of [0, 1000]) {
      const s = scene();
      s.history(oldJobs);
      const waker = s.start({ counted: true });
      expect(Object.fromEntries(s.calls), `${oldJobs} old jobs: the one boot read`).toEqual({ childWakeEpoch: 1, childWakeCandidates: 1 });
      s.calls.clear();
      s.ledger.setAgentState('parent-1', 'idle');
      if (oldJobs > 0) s.ledger.setAgentState('old-parent-7', 'idle');
      s.ledger.setJobStatus('job-1', 'blocked');
      s.ledger.appendCustomEvent({ kind: 'supervision.rearmed', agentId: 'parent-1', jobId: 'job-1', payload: {} });
      await waker.sweep();
      expect(Object.fromEntries(s.calls), `${oldJobs} old jobs`).toEqual({});
    }
  });

  it('a parent that is owed costs the same with thousands of old children and agents as with none (lead review item 1)', async () => {
    const costs: Record<string, number>[] = [];
    for (const oldJobs of [0, 1000]) {
      const s = scene();
      s.history(oldJobs);
      s.ledger.setAgentState('parent-1', 'idle');
      const waker = s.start({ counted: true });
      s.calls.clear();
      s.end(s.child(), 'the report');
      await waker.idle();
      await waker.sweep();
      expect(s.runs, `${oldJobs} old jobs`).toHaveLength(1);
      for (const name of HISTORY_WIDE) expect(s.calls.has(name), `${oldJobs} old jobs: ${name}`).toBe(false);
      expect(s.filters.every((filter) => typeof filter === 'object' && filter !== null && ('parentAgentId' in filter || 'jobId' in filter)), `${oldJobs} old jobs: every child read is scoped`).toBe(true);
      costs.push(Object.fromEntries(s.calls));
    }
    expect(costs[1]).toEqual(costs[0]);
  });

  it('wakes parents side by side: a parent whose wake turn is still open holds up no other parent, and gets one wake at a time (lead review item 2)', async () => {
    const s = scene();
    s.ledger.addJob({ id: 'job-2', repo: 'fixture-child-wake', title: 'second job', briefing: 'Build another feature.' });
    s.ledger.setJobStatus('job-2', 'working');
    s.ledger.registerAgent({ id: 'parent-2', role: 'minion', jobId: 'job-2', parentage: 'top-level' });
    s.ledger.setAgentState('parent-1', 'idle');
    s.ledger.setAgentState('parent-2', 'idle');
    let release = (): void => {};
    s.gates.set('job-1', new Promise<void>((resolve) => { release = resolve; }));
    const waker = s.start();
    s.end(s.child(), 'report for parent one');
    await vi.waitFor(() => { expect(s.runs.map((run) => run.jobId)).toEqual(['job-1']); });
    s.end(s.child('parent-2', 'job-2'), 'report for parent two');
    await vi.waitFor(() => { expect(s.runs.map((run) => run.jobId)).toEqual(['job-1', 'job-2']); });
    // Parent one's second child ends while its first wake turn is open:
    // it waits for that turn, then gets its own wake.
    s.end(s.child(), 'second report for parent one');
    await new Promise((resolve) => { setTimeout(resolve, 20); });
    expect(s.runs.map((run) => run.jobId)).toEqual(['job-1', 'job-2']);
    release();
    await waker.idle();
    expect(s.runs.map((run) => run.jobId)).toEqual(['job-1', 'job-2']);
    // The first wake's request ends (here it failed): the next sweep's
    // wake carries what parent one is still owed.
    s.ledger.failDirective({ requestId: s.runs[0]!.requestId, reason: 'the turn failed' });
    await waker.idle();
    expect(s.runs.map((run) => run.jobId)).toEqual(['job-1', 'job-2']);
    await waker.sweep();
    expect(s.runs.map((run) => run.jobId)).toEqual(['job-1', 'job-2', 'job-1']);
    expect(s.runs[2]!.directive).toContain('second report for parent one');
  });

  it('wakes only while the job is working, and never with a child its parent had already delivered past (lead review item 3)', async () => {
    const s = scene();
    const before = s.child();
    // The parent's turn ended with its delivery while the child worked.
    s.ledger.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-1', agentId: 'parent-1', payload: { sha: 'a'.repeat(40), work_revision: 0 } });
    s.ledger.setJobStatus('job-1', 'delivered');
    s.ledger.setAgentState('parent-1', 'idle');
    const waker = s.start();
    s.end(before, 'late report');
    const after = s.child();
    s.end(after, 'report after the delivery');
    for (const status of ['delivered', 'in-review', 'blocked'] as const) {
      if (s.ledger.getJob('job-1')?.status !== status) s.ledger.setJobStatus('job-1', status);
      await waker.sweep();
      expect(s.runs, status).toEqual([]);
    }
    s.ledger.setJobStatus('job-1', 'working');
    await waker.sweep();
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]!.directive).toContain('report after the delivery');
    expect(s.runs[0]!.directive).not.toContain('late report');
  });

  it('never carries a child that ended before the waker first started, across restarts; the mark is written once (lead review item 4)', async () => {
    const s = scene();
    s.ledger.setAgentState('parent-1', 'idle');
    const old = s.child();
    s.end(old, 'ended before the update');
    const first = s.start();
    await first.sweep();
    expect(s.runs).toEqual([]);
    const fresh = s.child();
    s.end(fresh, 'ended after the update');
    await first.idle();
    expect(s.runs).toHaveLength(1);
    expect(s.runs[0]!.directive).toContain('ended after the update');
    expect(s.runs[0]!.directive).not.toContain('ended before the update');
    first.dispose();
    s.ledger.failDirective({ requestId: s.runs[0]!.requestId, reason: 'the turn failed' });
    const second = s.start();
    await second.sweep();
    expect(s.runs).toHaveLength(2);
    expect(s.runs[1]!.directive).not.toContain('ended before the update');
    expect(s.ledger.listEvents({ limit: 1000 }).filter((event) => event.kind === 'child.wake-epoch')).toHaveLength(1);
  });

  it('names no one as the asker: a child may come from the parent or from the operator route (lead review item 4)', () => {
    const s = scene();
    const id = s.child();
    s.ledger.recordChildResult(id, { state: 'done', summary: 'r', ref: null });
    const one = renderChildResultWake([s.ledger.getChildWorker(id)!]);
    expect(one).toContain('GC: a child worker on your job ended after your last turn did.');
    expect(one).not.toContain('commissioned');
  });

  it('cuts a long report and says where the rest is', () => {
    const s = scene();
    const id = s.child();
    s.end(id, 'x'.repeat(CHILD_WAKE_REPORT_MAX_CHARS + 50));
    const text = renderChildResultWake([s.ledger.getChildWorker(id)!]);
    expect(text).toContain(`${'x'.repeat(CHILD_WAKE_REPORT_MAX_CHARS)}\n… (cut here; list_child_workers shows the whole report)`);
    expect(text).not.toContain('x'.repeat(CHILD_WAKE_REPORT_MAX_CHARS + 1));
  });

  it('main hosts the waker on the directive path, starts it after boot, and stops it on shutdown', () => {
    const main = readFileSync(join(import.meta.dirname, '..', 'src', 'main.ts'), 'utf-8');
    expect(main).toContain('const childResultWaker = createChildResultWaker({');
    expect(main).toContain('void childResultWaker.sweep();');
    expect(main).toContain('state.childResultWaker = {');
    const hosted = main.slice(main.indexOf('const childResultWaker = createChildResultWaker({'));
    expect(hosted.slice(0, hosted.indexOf('state.childResultWaker'))).toContain('executeAcceptedDirective(');
    const shutdown = readFileSync(join(import.meta.dirname, '..', 'src', 'service-shutdown.ts'), 'utf-8');
    expect(shutdown).toContain('state.childResultWaker.dispose();');
  });
});
