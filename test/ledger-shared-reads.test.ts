import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_SILAS_CONFIG } from '../src/config.js';
import { BoardEngine, type BoardSnapshot } from '../src/board/engine.js';
import { trackedLanes } from '../src/dispatch/github-poll.js';
import { computeSilasDigest } from '../src/dispatch/silas-driver.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { planLegacyReportBackfill } from '../src/ledger/report-backfill.js';
import { briefingReads, jobReads, spyOnSql, type SpiedStatement, type SqlSpy } from './helpers/sql-spy.js';

/**
 * The shared job reads, at the live ledger's shape (docs/EVENT-LOOP-STALLS.md).
 *
 * The 1 157-job fixture carries a production-sized briefing per row (≈11 KB,
 * ≈13 MB together) because that column is most of the table's bytes, and
 * `SELECT *` copied all of it into the process on the event loop. What is
 * asserted here is therefore the SHAPE of the SQL and of what it returns —
 * which columns, which statements, how many — never a wall-clock bound: on an
 * idle host even the base commit reads 13 MB in tens of milliseconds, so a
 * timing assertion could not fail before the fix and would not prove anything
 * after it. The pages a read touches are asserted where the text is stored,
 * in test/ledger-job-briefings.test.ts (docs/EVENT-LOOP-STALLS.md).
 */
const JOB_COUNT = 1157;
const BRIEFING_BYTES = 11_200;

/** Every field the board shows for a job today. A view that loses one is a
 * board regression, whatever the queries look like. */
const JOB_VIEW_FIELDS = [
  'baseBranch', 'displayName', 'id', 'lane', 'lastAgentActivity', 'note', 'parentJobId',
  'plan', 'prState', 'prUrl', 'repo', 'rounds', 'status', 'title', 'updatedAt',
] as const;

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

interface Fixture {
  readonly dataDir: string;
  readonly api: LedgerApi;
  readonly engine: BoardEngine;
}

function keepsBriefingsBesideRow(db: DatabaseSync): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'job_briefings'").get() !== undefined;
}

/**
 * Seed the live shape directly through the ledger's own connection, in ONE
 * transaction: the fixture is the state under test, and 1 157 individual
 * `addJob` commits would spend the whole test's budget on fsyncs.
 */
function seed(dataDir: string, roundsPerJob: number, lanesPerJob: number): void {
  const db = new DatabaseSync(join(dataDir, 'ledger', 'ledger.db'));
  const sentence = 'Acceptance item in a production-sized briefing. ';
  const briefing = `# Briefing\n\n${sentence.repeat(Math.ceil(BRIEFING_BYTES / sentence.length))}`.slice(0, BRIEFING_BYTES);
  db.exec('BEGIN');
  const insertJob = db.prepare(
    `INSERT INTO jobs (id, repo, title, status, base_branch, pr_url, note, display_name, deliverable,
                       commissioner, target_ref, target_sha, parent_job_id, created_at, updated_at)
     VALUES (?, 'gru-command', ?, 'working', 'main', ?, NULL, NULL, 'pr', NULL, NULL, NULL, NULL, ?, ?)`,
  );
  // Where this tree's schema keeps the text, so the same fixture also seeds the
  // base trees the fails-before runs overlay this file on.
  const insertBriefing = db.prepare(keepsBriefingsBesideRow(db)
    ? 'INSERT INTO job_briefings (briefing, job_id) VALUES (?, ?)'
    : 'UPDATE jobs SET briefing = ? WHERE id = ?');
  const insertRound = db.prepare(
    `INSERT INTO rounds (id, job_id, seq, status, target_ref, verdict, lenses, created_at, updated_at)
     VALUES (?, ?, ?, 'verdict-posted', ?, 'READY', '[]', ?, ?)`,
  );
  const insertLens = db.prepare(
    'INSERT INTO lens_states (round_id, lens, state, agent_id, note, updated_at) VALUES (?, ?, ?, NULL, NULL, ?)',
  );
  const insertLane = db.prepare(
    `INSERT INTO worktrees (id, kind, repo_path, repo_name, path, branch, sha, job_id, round_id, status, note,
                            created_at, updated_at, lane_token)
     VALUES (?, 'job', '/tmp/repo', 'gru-command', ?, ?, 'sha', ?, NULL, ?, NULL, ?, ?, NULL)`,
  );
  for (let index = 0; index < JOB_COUNT; index += 1) {
    const id = fixtureJobId(index);
    const timestamp = `2026-11-27T12:00:${String(index % 60).padStart(2, '0')}.000Z`;
    insertJob.run(
      id, `Heist ${id}`, `https://github.com/acme/gru-command/pull/${String(index + 1)}`, timestamp, timestamp,
    );
    insertBriefing.run(briefing, id);
    for (let round = 0; round < roundsPerJob; round += 1) {
      const roundId = `${id}-round-${String(round)}`;
      insertRound.run(
        roundId, id, round + 1, `https://github.com/acme/gru-command/pull/${String(index + 1)}`,
        '2026-11-27T12:10:00.000Z', '2026-11-27T12:20:00.000Z',
      );
      insertLens.run(roundId, 'adversarial', 'clean', '2026-11-27T12:20:00.000Z');
    }
    for (let lane = 0; lane < lanesPerJob; lane += 1) {
      const createdAt = `2026-11-27T12:0${String(lane)}:00.000Z`;
      insertLane.run(
        `${id}-lane-${String(lane)}`, `/tmp/lanes/${id}/${String(lane)}`, `gru/${id}-${String(lane)}`, id,
        lane === lanesPerJob - 1 ? 'active' : 'swept', createdAt, createdAt,
      );
    }
  }
  db.exec('COMMIT');
  db.close();
}

function fixtureJobId(index: number): string {
  return `job-${String(index).padStart(4, '0')}`;
}

function boot(roundsPerJob: number, lanesPerJob: number, plans = 0): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-shared-reads-'));
  cleanupDirs.push(dir);
  const ledgerDb = new LedgerDb(dir, { log: () => {} });
  seed(dir, roundsPerJob, lanesPerJob);
  const bus = new EventBus();
  const api = new LedgerApi(ledgerDb.handle, { bus });
  seedPlans(api, plans);
  return { dataDir: dir, api, engine: new BoardEngine({ ledger: api, bus }) };
}

/** Plans in planning for the PLANS band (#693), each with a Blueprint and
 * a card waiting, and one archived: a read per plan would show in the
 * statement count. */
function seedPlans(api: LedgerApi, count: number): void {
  const sections = { what: 'Two people, one list.', who: 'Two people.', done: 'No doubles.', scope: 'The list.' };
  const card = { key: 'stakes', kind: 'open', question: 'Is there anything this must never do?', context: 'One line is enough.' };
  for (let index = 0; index < count; index += 1) {
    const id = api.createPlan({ name: `Plan ${index}` }, () => false).id;
    api.recordPlanBlueprint(id, { document: { sections } });
    api.askPlanQuestions(id, [card]);
    if (index === 0) api.archivePlan(api.createPlan({ name: 'Old plan' }, () => false).id);
  }
}

/** Give a fixture job the shape the interrupted-dispatch scans look for: a
 * recorded handoff and no worker. `laneless` also removes its lane row. */
function interruptDispatch(fixture: Fixture, jobId: string, shape: 'with-lane' | 'laneless'): void {
  if (shape === 'laneless') {
    const db = new DatabaseSync(join(fixture.dataDir, 'ledger', 'ledger.db'));
    try {
      db.prepare('DELETE FROM worktrees WHERE job_id = ?').run(jobId);
    } finally {
      db.close();
    }
  }
  fixture.api.appendCustomEvent({ kind: 'job.handoff', jobId, payload: { repo: 'gru-command', repoPath: '/tmp/repo' } });
}

function jobCount(snapshot: BoardSnapshot): number {
  return snapshot.repos.reduce((total, repo) => total + repo.jobs.length, 0);
}

/** One measured pass: every statement it issued, in order. */
function measure(spy: SqlSpy, read: () => BoardSnapshot): readonly SpiedStatement[] {
  spy.clear();
  read();
  return [...spy.statements];
}

describe('shared job reads — no shared read copies the briefing', () => {
  let live: Fixture;

  beforeAll(() => {
    live = boot(1, 1);
    // One job of each interrupted-dispatch shape, so both candidate scans
    // return a row whose shape can be looked at.
    interruptDispatch(live, fixtureJobId(0), 'with-lane');
    interruptDispatch(live, fixtureJobId(1), 'laneless');
  });

  it('no on-loop read selects the briefing column', async () => {
    const api = live.api;
    const spy = spyOnSql();
    try {
      const snapshot = live.engine.snapshot();
      live.engine.mailbox.snapshot();
      live.engine.mailbox.getAttentionRow('nothing');
      trackedLanes({ ledger: api, resolveRemote: () => null });
      // The other recurring stack in the record: one Silas digest pass.
      await computeSilasDigest({
        ledger: api, worktrees: api, config: DEFAULT_SILAS_CONFIG, trigger: 'sweep',
        blockersForRound: async () => ({ blockers: [], note: null }),
      });
      const jobs = api.listJobs();
      api.getJob(jobs[0]!.id);
      // The two shared CANDIDATE scans (the boot adoption and the
      // interrupted-dispatch reconciler); what they return is checked below.
      const interrupted = api.listInterruptedDispatchCandidates(10);
      const laneless = api.listInterruptedLaneLessDispatchCandidates(10);

      // The explicit full reads are the only ones that select the text:
      // getJobWithBriefing, listJobsWithBriefings and the backfill's
      // listLegacyDeliveredJobs — each a one-shot read, none of them here.
      // Not vacuous: these paths do read the job table.
      expect(jobReads(spy.statements).length).toBeGreaterThan(0);
      // …and not one of those reads carries the briefing, by name or by `*`.
      expect(briefingReads(spy.statements)).toEqual([]);
      // The whole pass still sees every job, briefing or not.
      expect(jobCount(snapshot)).toBe(JOB_COUNT);
      expect(jobs).toHaveLength(JOB_COUNT);
      // Each candidate scan found the job of its shape, so there is a row to
      // look at, and neither row has the field. A full-row mapper here would add
      // `briefing: null` although the SQL selects no briefing, which the
      // statement check above cannot see.
      expect(interrupted.map((job) => job.id)).toEqual([fixtureJobId(0)]);
      expect(laneless.map((job) => job.id)).toEqual([fixtureJobId(1)]);
      expect([...interrupted, ...laneless].filter((job) => 'briefing' in job)).toEqual([]);
    } finally {
      spy.restore();
    }
  });

  it('materialises a bounded payload over the stored briefing text — the text the pass used to copy', () => {
    // About 13 MB of `briefing` text over 1 157 rows, which `SELECT *` copied
    // into the process inside one uninterruptible native call. A shared read
    // may carry the rows, never that text.
    const db = new DatabaseSync(join(live.dataDir, 'ledger', 'ledger.db'), { readOnly: true });
    let stored: number;
    try {
      const table = keepsBriefingsBesideRow(db) ? 'job_briefings' : 'jobs';
      stored = Number((db.prepare(`SELECT sum(length(briefing)) AS bytes FROM ${table}`).get() as { bytes: number }).bytes);
    } finally {
      db.close();
    }
    expect(stored).toBeGreaterThan(12_000_000); // the fixture really is the live shape
    const jobs = live.api.listJobs();
    const materialised = jobs.reduce((total, job) => total + JSON.stringify(job).length, 0);
    // Base commit: ≈13.4 MB, because every row carried its briefing. The
    // shared row is ≈0.4 MiB over the same 1 157 jobs.
    expect(materialised).toBeLessThan(1_048_576);
    expect(jobs).toHaveLength(JOB_COUNT);
  });

  it('the explicit full read still carries the briefing — the narrowing is a choice, not a dropped column', () => {
    const spy = spyOnSql();
    try {
      const job = live.api.getJobWithBriefing(fixtureJobId(0));
      expect(job?.briefing?.length).toBe(BRIEFING_BYTES);
      expect(briefingReads(spy.statements)).toHaveLength(1);
      spy.clear();
      expect(live.api.getJob(fixtureJobId(0))?.id).toBe(fixtureJobId(0));
      expect(briefingReads(spy.statements)).toEqual([]);
      expect(live.api.listJobsWithBriefings()).toHaveLength(JOB_COUNT);
    } finally {
      spy.restore();
    }
  });

  it('the shared projection is every jobs column but the briefing — a new column cannot silently drop out', () => {
    const db = new DatabaseSync(join(live.dataDir, 'ledger', 'ledger.db'), { readOnly: true });
    let schema: string[];
    try {
      schema = (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map((column) => column.name);
    } finally {
      db.close();
    }
    const spy = spyOnSql();
    try {
      live.api.listJobs();
    } finally {
      spy.restore();
    }
    const projection = jobReads(spy.statements)[0];
    expect(projection).toBeDefined();
    const columns = /^SELECT (.+) FROM jobs/u.exec(projection!)![1]!.split(',').map((column) => column.trim());
    expect(columns).not.toContain('briefing');
    expect([...columns].sort()).toEqual(schema.filter((column) => column !== 'briefing').sort());
  });

  it('the legacy report backfill still receives the briefing it classifies by', () => {
    // A legacy row: delivered, PR-less, no recorded deliverable, and an id
    // that matches no classifier pattern — its KIND can only come from the
    // briefing text, so a plan built on a shared read would list it for the
    // owner instead of proposing the report obligation.
    const legacy = live.api.addJob({
      id: 'legacy-lane-without-a-pattern',
      repo: 'gru-command',
      title: 'Legacy report lane',
      briefing: 'Deliver the review of the failing lens.',
    });
    live.api.setJobStatus(legacy.id, 'working');
    live.api.setJobStatus(legacy.id, 'delivered');
    const spy = spyOnSql();
    let plan;
    try {
      plan = planLegacyReportBackfill(live.api);
    } finally {
      spy.restore();
    }
    const proposal = plan.proposals.find((entry) => entry.job.id === legacy.id);
    expect(proposal).toMatchObject({ outcome: 'obligation-opened', deliverable: 'review' });
    expect(briefingReads(spy.statements).length).toBeGreaterThan(0);
  });
});

describe('a board snapshot over the live shape is bounded', () => {
  let oneEach: Fixture;
  let fiveEach: Fixture;

  beforeAll(() => {
    oneEach = boot(1, 1, 1);
    fiveEach = boot(5, 5, 5);
  });

  it('issues the same, bounded statement count however many rounds and lanes each job carries', () => {
    const spy = spyOnSql();
    try {
      // Warm the mailbox projection (the board's own cold first pass also
      // reconciles the mailbox once), then measure the steady-state pass.
      oneEach.engine.snapshot();
      fiveEach.engine.snapshot();

      const one = measure(spy, () => oneEach.engine.snapshot());
      const five = measure(spy, () => fiveEach.engine.snapshot());

      // 40 statements: one batched read per relation (jobs, agents, children,
      // rounds, lens states, worktrees, specialist starts), the bounded
      // notification/decision/event pages, the mailbox's cached reads, and
      // the PLANS band's one read of the plans in planning, its one batched
      // read of their open conflict cards (`selectPlanSummaries`, #693 phase
      // 6: one statement for the whole pass, not one plan at a time), and
      // its one batched read of their newest repository-creation failures
      // (`latestPlanRepoFailuresOf`, #693: one plan in the first fixture,
      // five in the second, so a read per plan would move it). The
      // number must NOT move when each of the 1 157 jobs gains four more rounds
      // and four more lanes — that is the per-job round/lane/specialist-start
      // fan-out (9 256 of the base commit's 9 289 statements over this fixture,
      // and more with every round) staying gone.
      expect(one).toHaveLength(40);
      expect(five).toHaveLength(one.length);
      expect(oneEach.engine.snapshot().plans).toHaveLength(1);
      expect(fiveEach.engine.snapshot().plans).toHaveLength(5);
      expect(briefingReads(spy.statements)).toEqual([]);
    } finally {
      spy.restore();
    }
  });

  it('keeps a cold pass bounded per job, including the mailbox evidence reads', () => {
    const fresh = boot(1, 1);
    const spy = spyOnSql();
    try {
      const cold = measure(spy, () => fresh.engine.snapshot());
      // The first pass ALSO runs the mailbox projection, whose per-job
      // evidence reads (implementer, obligations, decisions, directives,
      // latest events) remain one small indexed read each — ≤ 6 per job on
      // this fixture, and never a briefing read.
      expect(cold.length).toBeLessThanOrEqual(6 * JOB_COUNT + 40);
      expect(briefingReads(cold)).toEqual([]);
    } finally {
      spy.restore();
    }
  });

  it('shows every job with the fields it shows today, and every trackable lane', () => {
    const snapshot = oneEach.engine.snapshot();
    expect(jobCount(snapshot)).toBe(JOB_COUNT);
    const seen = new Set<string>();
    for (const repo of snapshot.repos) {
      for (const job of repo.jobs) {
        expect(Object.keys(job).sort()).toEqual([...JOB_VIEW_FIELDS].sort());
        expect(seen.has(job.id)).toBe(false);
        seen.add(job.id);
        expect(job.rounds).toHaveLength(1);
        expect(job.lane).toMatchObject({ branch: `gru/${job.id}-0`, status: 'active' });
        expect(job.prUrl).toBe(`https://github.com/acme/gru-command/pull/${String(Number(job.id.slice(4)) + 1)}`);
        expect(job.prState).toBe('open');
      }
    }
    expect(seen.size).toBe(JOB_COUNT);
    for (let index = 0; index < JOB_COUNT; index += 1) expect(seen.has(fixtureJobId(index))).toBe(true);

    // The poller's act set is complete at this scale: every fixture job is a
    // live lane with a GitHub PR, so every one of them is tracked.
    const lanes = trackedLanes({ ledger: oneEach.api, resolveRemote: () => null });
    expect(lanes).toHaveLength(JOB_COUNT);
    expect(new Set(lanes.map((lane) => lane.jobId))).toEqual(seen);

    // Every round is rendered, whatever the fan-out looked like underneath.
    const rounds = fiveEach.engine.snapshot().repos.flatMap((repo) => repo.jobs).flatMap((job) => job.rounds);
    expect(rounds).toHaveLength(JOB_COUNT * 5);
  });
});
