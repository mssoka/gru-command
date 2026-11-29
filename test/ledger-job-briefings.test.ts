import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb, MIGRATIONS } from '../src/ledger/db.js';
import { planLegacyReportBackfill } from '../src/ledger/report-backfill.js';

/**
 * A job's briefing lives beside its row, in `job_briefings` (migration 42,
 * docs/EVENT-LOOP-STALLS.md). The migration is found by name, so on a tree
 * without it every case below fails on an assertion about where the text is.
 */
const sideTableAt = MIGRATIONS.findIndex((migration) => migration.name === 'job-briefing-table');
/** The migrations a build without the side table knows. */
const PREVIOUS = sideTableAt === -1 ? MIGRATIONS : MIGRATIONS.slice(0, sideTableAt);

const cleanupDirs: string[] = [];
afterAll(() => {
  for (const dir of cleanupDirs) rmSync(dir, { recursive: true, force: true });
});

function dataDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gru-command-job-briefings-'));
  cleanupDirs.push(dir);
  return dir;
}

function open(dir: string, migrations: typeof MIGRATIONS = MIGRATIONS): { readonly db: LedgerDb; readonly api: LedgerApi } {
  const db = new LedgerDb(dir, { migrations });
  return { db, api: new LedgerApi(db.handle, { bus: new EventBus() }) };
}

/** What the `jobs` row itself holds in its retired column. */
function columnText(db: LedgerDb, jobId: string): unknown {
  return db.handle.prepare('SELECT briefing FROM jobs WHERE id = ?').get(jobId)!['briefing'];
}

/** What the side table holds; undefined = no row. */
function besideText(db: LedgerDb, jobId: string): unknown {
  return db.handle.prepare('SELECT briefing FROM job_briefings WHERE job_id = ?').get(jobId)?.['briefing'];
}

const LARGE = 'Acceptance item in a production-sized briefing. '.repeat(240).slice(0, 11_200);

/** Rows written the way the previous schema kept them: the text in the column,
 * and every column added after it set. */
function seedPreviousSchema(db: LedgerDb, jobs: ReadonlyArray<readonly [string, string | null]>): void {
  const insert = db.handle.prepare(
    `INSERT INTO jobs (id, repo, title, status, base_branch, briefing, display_name, deliverable, commissioner,
       target_ref, target_sha, parent_job_id, created_at, updated_at)
     VALUES (?, 'demo', ?, 'working', 'main', ?, ?, 'pr', 'gru', 'refs/pull/7/head', ?, ?, 't', 't')`,
  );
  jobs.forEach(([id, briefing], index) => {
    insert.run(id, `Heist ${id}`, briefing, `Name ${id}`, 'a'.repeat(40), index === 0 ? null : jobs[0]![0]);
  });
}

function pages(db: LedgerDb, table: string, pagetype: string): number {
  return Number(db.handle.prepare('SELECT count(*) AS n FROM dbstat WHERE name = ? AND pagetype = ?').get(table, pagetype)!['n']);
}

describe('the briefing moves out of the jobs row (migration 42)', () => {
  const STORED: ReadonlyArray<readonly [string, string | null]> = [
    ['plain', 'Do the thing.\nSecond line.'],
    ['unicode', 'Zoë — 😀 “quotes”\ttab\r\nCRLF, and a trailing space '],
    ['empty', ''],
    ['blank', '   '],
    ['nul', 'before\u0000after'],
    ['large', LARGE],
    ['none', null],
  ];

  it('keeps every briefing of a ledger built by the previous migrations byte for byte, and leaves no text in jobs', () => {
    const dir = dataDir();
    const old = new LedgerDb(dir, { migrations: PREVIOUS });
    seedPreviousSchema(old, STORED);
    const bytes = 'SELECT id, hex(CAST(briefing AS BLOB)) AS bytes FROM jobs WHERE briefing IS NOT NULL ORDER BY id';
    const stored = old.handle.prepare(bytes).all();
    expect(stored).toHaveLength(6);
    // What each read returned before. `node:sqlite` reads TEXT only up to a
    // NUL, on either schema; the byte comparison below covers all of it.
    const oldApi = new LedgerApi(old.handle, {});
    const readBefore = new Map(STORED.map(([id]) => [id, oldApi.getJobWithBriefing(id)!.briefing]));
    for (const [id, briefing] of STORED) {
      if (id !== 'nul') expect(readBefore.get(id), id).toBe(briefing);
    }
    old.close();

    const { db, api } = open(dir);
    try {
      expect(db.handle.prepare('SELECT count(*) AS n FROM jobs WHERE briefing IS NOT NULL').get()!['n']).toBe(0);
      expect(db.handle.prepare('SELECT job_id AS id, hex(CAST(briefing AS BLOB)) AS bytes FROM job_briefings ORDER BY job_id').all())
        .toEqual(stored);
      expect(besideText(db, 'none')).toBeUndefined();
      for (const [id] of STORED) expect(api.getJobWithBriefing(id)?.briefing, id).toBe(readBefore.get(id));
      expect(new Map(api.listJobsWithBriefings().map((job) => [job.id, job.briefing]))).toEqual(readBefore);
      // The rest of each row is untouched.
      expect(api.getJob('large')).toMatchObject({ displayName: 'Name large', commissioner: 'gru', parentJobId: 'plain', updatedAt: 't' });
      expect(db.handle.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('leaves no jobs row with an overflow chain, large briefings and later columns set', () => {
    const dir = dataDir();
    const old = new LedgerDb(dir, { migrations: PREVIOUS });
    seedPreviousSchema(old, Array.from({ length: 40 }, (_, index) => [`job-${String(index).padStart(2, '0')}`, LARGE] as const));
    // Before: each 11 200-character briefing spills to overflow pages of `jobs`,
    // in front of the six later columns of its row.
    expect(pages(old, 'jobs', 'overflow')).toBeGreaterThanOrEqual(80);
    old.close();

    const { db } = open(dir);
    try {
      expect(pages(db, 'jobs', 'overflow')).toBe(0);
      expect(pages(db, 'job_briefings', 'overflow')).toBeGreaterThanOrEqual(80);
      expect(db.handle.prepare('SELECT count(*) AS n, sum(length(briefing)) AS chars FROM job_briefings').get())
        .toMatchObject({ n: 40, chars: 40 * LARGE.length });
    } finally {
      db.close();
    }
  });

  it('is refused by a build without the migration, before that build reads a job', () => {
    const dir = dataDir();
    open(dir).db.close();
    const id = String(PREVIOUS.length + 1);
    expect(() => new LedgerDb(dir, { migrations: PREVIOUS }))
      .toThrow(new RegExp(`ledger schema version ${id} is applied but unknown to this build`, 'u'));
  });
});

describe('job briefings are written and read beside the row', () => {
  const BRIEF = '# Brief\n\nAcceptance 1: keep these exact bytes — Zoë 😀\n';
  const APPROVAL = { by: 'gru', reference: 'journal j-1' } as const;

  it('stores a new job’s text beside the row and hands it back exactly', () => {
    const { db, api } = open(dataDir());
    try {
      const added = api.addJob({ id: 'a', repo: 'demo', title: 'A', briefing: BRIEF });
      expect(columnText(db, 'a')).toBeNull();
      expect(besideText(db, 'a')).toBe(BRIEF);
      expect(added.briefing).toBe(BRIEF);
      expect(api.getJobWithBriefing('a')?.briefing).toBe(BRIEF);
      expect(api.requireJobWithBriefing('a').briefing).toBe(BRIEF);
      expect(api.listJobsWithBriefings('demo').map((job) => job.briefing)).toEqual([BRIEF]);
      expect(api.getJob('a')).not.toHaveProperty('briefing');

      api.addJob({ id: 'bare', repo: 'demo', title: 'No briefing' });
      expect(besideText(db, 'bare')).toBeUndefined();
      expect(api.getJobWithBriefing('bare')?.briefing).toBeNull();

      // A later briefing, and its replacement, go to the same place.
      expect(api.setJobBriefing('bare', 'first').briefing).toBe('first');
      expect(api.setJobBriefing('bare', 'second').briefing).toBe('second');
      expect(columnText(db, 'bare')).toBeNull();
      expect(besideText(db, 'bare')).toBe('second');
    } finally {
      db.close();
    }
  });

  it('renders contracts and amendments, a dispatch correction included, from the exact stored text', () => {
    const { db, api } = open(dataDir());
    try {
      api.addJob({ id: 'a', repo: 'demo', title: 'A', briefing: BRIEF });
      expect(columnText(db, 'a')).toBeNull();
      const original = api.effectiveContract('a')!;
      expect(original.text).toBe(BRIEF);
      api.addJobAmendment({ jobId: 'a', body: 'Also cover the empty case.', approval: APPROVAL, expectedContractSha256: original.contractSha256, effect: 'material' });
      const amended = api.effectiveContract('a')!;
      expect(amended.baseSha256).toBe(original.baseSha256);
      expect(amended.text?.startsWith(BRIEF)).toBe(true);
      expect(amended.text).toContain('Also cover the empty case.');

      api.addJob({ id: 'b', repo: 'demo', title: 'B', briefing: BRIEF, correction: { body: 'Corrected acceptance.', approval: APPROVAL } });
      expect(besideText(db, 'b')).toBe(BRIEF);
      const corrected = api.effectiveContract('b')!;
      expect(corrected.baseSha256).toBe(original.baseSha256);
      expect(corrected.text?.startsWith(BRIEF)).toBe(true);
      expect(corrected.text).toContain('Corrected acceptance.');
    } finally {
      db.close();
    }
  });

  it('admits a pipeline entry only for the job that stores its exact briefing', () => {
    const { db, api } = open(dataDir());
    try {
      for (const id of ['match', 'differs']) {
        api.enqueuePipelineEntry({ id, repoPath: '/tmp/demo', title: id, briefing: BRIEF });
        expect(api.claimPipelineEntry({ id, holder: 'pipeline' })).not.toBeNull();
      }
      api.addJob({ id: 'match', repo: 'demo', title: 'match', briefing: BRIEF });
      expect(columnText(db, 'match')).toBeNull();
      expect(api.markPipelineAdmitted({ id: 'match', jobId: 'match' }).state).toBe('admitted');
      api.addJob({ id: 'differs', repo: 'demo', title: 'differs', briefing: `${BRIEF} changed` });
      expect(() => api.markPipelineAdmitted({ id: 'differs', jobId: 'differs' })).toThrow(/briefing/u);
    } finally {
      db.close();
    }
  });

  it('gives the legacy report backfill the exact text it classifies by', () => {
    const { db, api } = open(dataDir());
    try {
      api.addJob({ id: 'lane-without-a-pattern', repo: 'demo', title: 'Legacy', briefing: 'Deliver the review of the failing lens.' });
      api.setJobStatus('lane-without-a-pattern', 'working');
      api.setJobStatus('lane-without-a-pattern', 'delivered');
      expect(columnText(db, 'lane-without-a-pattern')).toBeNull();
      expect(api.listLegacyDeliveredJobs().map((job) => job.briefing)).toEqual(['Deliver the review of the failing lens.']);
      expect(planLegacyReportBackfill(api).proposals).toMatchObject([{ outcome: 'obligation-opened', deliverable: 'review' }]);
    } finally {
      db.close();
    }
  });

  it('refuses text written into the retired column by any writer', () => {
    const { db, api } = open(dataDir());
    try {
      api.addJob({ id: 'a', repo: 'demo', title: 'A', briefing: BRIEF });
      // What an older process still running against this ledger would issue.
      expect(() => db.handle.prepare("INSERT INTO jobs (id, repo, title, status, briefing, created_at, updated_at) VALUES ('old', 'demo', 't', 'dispatched', 'x', 't', 't')").run())
        .toThrow(/jobs\.briefing is retired/u);
      expect(() => db.handle.prepare("UPDATE jobs SET briefing = 'x' WHERE id = 'a'").run()).toThrow(/jobs\.briefing is retired/u);
      expect(columnText(db, 'a')).toBeNull();
      expect(api.getJob('old')).toBeNull();
      expect(besideText(db, 'a')).toBe(BRIEF);
    } finally {
      db.close();
    }
  });

  // A guard, true before the change too: the schema decides where the text is.
  it('still reads and writes the column on a ledger that is on the previous schema', () => {
    const dir = dataDir();
    const { db, api } = open(dir, PREVIOUS);
    try {
      api.addJob({ id: 'a', repo: 'demo', title: 'A', briefing: BRIEF });
      expect(columnText(db, 'a')).toBe(BRIEF);
      expect(api.getJobWithBriefing('a')?.briefing).toBe(BRIEF);
      expect(api.setJobBriefing('a', 'next').briefing).toBe('next');
    } finally {
      db.close();
    }
    // As the report backfill's dry run opens it: read-only, no migration.
    const readOnly = new DatabaseSync(join(dir, 'ledger', 'ledger.db'), { readOnly: true });
    try {
      expect(new LedgerApi(readOnly, {}).listJobsWithBriefings().map((job) => job.briefing)).toEqual(['next']);
    } finally {
      readOnly.close();
    }
  });
});
