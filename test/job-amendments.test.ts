import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi, type AddJobAmendmentResult } from '../src/ledger/api.js';
import { LedgerDb, MIGRATIONS } from '../src/ledger/db.js';
import { DatabaseSync } from 'node:sqlite';
import { laneIsBusy } from '../src/dispatch/branch-idle.js';
import { computeSilasDigest, silasWakeEvent } from '../src/dispatch/silas-driver.js';
import { DEFAULT_SILAS_CONFIG } from '../src/config.js';
import { requiredWorkRevision } from '../src/review-inputs/amendments.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function temp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

const BRIEFING = 'Goal: ship the label fix.\nAcceptance 1: use the fixed bmad-build entry point.';

function boot(dir = temp('gru-amendments-')): { api: LedgerApi; db: LedgerDb; dir: string } {
  const db = new LedgerDb(dir);
  const api = new LedgerApi(db.handle, { bus: new EventBus() });
  return { api, db, dir };
}

function accepted(result: AddJobAmendmentResult): Extract<AddJobAmendmentResult, { status: 'accepted' }> {
  if (result.status !== 'accepted') throw new Error(`expected accepted, got ${result.status}: ${result.reason}`);
  return result;
}

function amendment(
  api: LedgerApi,
  contractSha: string,
  body: string,
  overrides: Partial<Parameters<LedgerApi['addJobAmendment']>[0]> = {},
): AddJobAmendmentResult {
  return api.addJobAmendment({
    jobId: 'job-1',
    body,
    supersedes: [],
    approval: { by: 'owner', reference: 'epoch12 seq194760 client_msg_id feaf620e' },
    expectedContractSha256: contractSha,
    effect: 'material',
    ...overrides,
  });
}

describe('canonical job amendments', () => {
  it('renders the effective contract as the original briefing plus append-only amendments', () => {
    const { api } = boot();
    api.addJob({ id: 'job-1', repo: 'repo', title: 't', briefing: BRIEFING });
    const base = api.effectiveContract('job-1')!;
    expect(base.version).toBe(0);
    expect(base.text).toBe(BRIEFING);
    expect(base.contractSha256).toBe(sha256(BRIEFING));
    const added = accepted(amendment(api, base.contractSha256, 'Acceptance 1 is superseded: select task-relevant installed skills.', {
      supersedes: ['original:Acceptance 1'],
    }));
    expect(added.amendment.version).toBe(1);
    expect(added.idempotent).toBe(false);
    expect(added.contract.version).toBe(1);
    expect(added.contract.contractSha256).not.toBe(base.contractSha256);
    const text = added.contract.text!;
    expect(text.startsWith(BRIEFING)).toBe(true);
    expect(text).toContain('CANONICAL AMENDMENTS');
    expect(text).toContain('## Amendment #1');
    expect(text).toContain('approval: owner — epoch12 seq194760 client_msg_id feaf620e');
    expect(text).toContain('supersedes: original:Acceptance 1');
    expect(text).toContain('status: EFFECTIVE');
    expect(text).toContain('select task-relevant installed skills.');
    expect(api.effectiveContract('job-1')!.contractSha256).toBe(added.contract.contractSha256);
    expect(api.listJobAmendments('job-1')).toHaveLength(1);
    const events = api.listEvents().filter((entry) => entry.kind === 'job.amendment-accepted');
    expect(events).toHaveLength(1);
    expect((events[0]!.payload as { contract_sha256: string }).contract_sha256).toBe(added.contract.contractSha256);
    // The original job briefing row is untouched.
    expect(api.getJobWithBriefing('job-1')!.briefing).toBe(BRIEFING);
  });

  it('marks a superseded amendment NOT EFFECTIVE without deleting history', () => {
    const { api } = boot();
    api.addJob({ id: 'job-1', repo: 'repo', title: 't', briefing: BRIEFING });
    const first = accepted(amendment(api, sha256(BRIEFING), 'First amendment.'));
    const second = accepted(amendment(api, first.contract.contractSha256, 'Second amendment replaces the first.', {
      supersedes: [`amendment:${first.amendment.id}`],
    }));
    const text = second.contract.text!;
    expect(text).toContain('First amendment.');
    expect(text).toContain(`status: NOT EFFECTIVE — superseded by amendment #2`);
    expect(text).toContain('Second amendment replaces the first.');
  });

  it('rejects stale/concurrent writes with the current contract hash, and audits the refusal', () => {
    const { api } = boot();
    api.addJob({ id: 'job-1', repo: 'repo', title: 't', briefing: BRIEFING });
    const first = accepted(amendment(api, sha256(BRIEFING), 'First.'));
    const stale = amendment(api, sha256(BRIEFING), 'Concurrent writer.');
    expect(stale.status).toBe('rejected');
    if (stale.status !== 'rejected') throw new Error('unreachable');
    expect(stale.code).toBe('stale');
    expect(stale.currentContractSha256).toBe(first.contract.contractSha256);
    expect(stale.currentVersion).toBe(1);
    expect(api.listJobAmendments('job-1')).toHaveLength(1);
    const rejects = api.listEvents().filter((entry) => entry.kind === 'job.amendment-rejected');
    expect(rejects).toHaveLength(1);
    expect((rejects[0]!.payload as { code: string }).code).toBe('stale');
  });

  it('rejects a supersedes anchor absent from the briefing, and audits the refusal', () => {
    const { api } = boot();
    api.addJob({ id: 'job-1', repo: 'repo', title: 't', briefing: BRIEFING });
    const result = amendment(api, sha256(BRIEFING), 'Rewrite.', { supersedes: ['original:Acceptance 99'] });
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') throw new Error('unreachable');
    expect(result.code).toBe('invalid');
    expect(result.reason).toContain('Acceptance 99');
    expect(api.listJobAmendments('job-1')).toHaveLength(0);
    const rejects = api.listEvents().filter((entry) => entry.kind === 'job.amendment-rejected');
    expect(rejects.some((entry) => (entry.payload as { reason?: string }).reason?.includes('Acceptance 99'))).toBe(true);
  });

  it('refuses to rewrite a briefing that already carries accepted amendments', () => {
    const { api } = boot();
    api.addJob({ id: 'job-1', repo: 'repo', title: 't', briefing: BRIEFING });
    accepted(amendment(api, sha256(BRIEFING), 'First.'));
    expect(() => api.setJobBriefing('job-1', 'A rewritten briefing.')).toThrow(/accepted canonical amendments/u);
    expect(api.getJobWithBriefing('job-1')!.briefing).toBe(BRIEFING);
  });

  it('audits a job-not-found refusal instead of dropping it (events carry no job FK)', () => {
    const { api } = boot();
    const result = amendment(api, sha256(BRIEFING), 'Body.', { jobId: 'missing-job' });
    expect(result.status).toBe('rejected');
    if (result.status !== 'rejected') throw new Error('unreachable');
    expect(result.code).toBe('job-not-found');
    const rejects = api.listEvents().filter((entry) => entry.kind === 'job.amendment-rejected');
    expect(rejects.some((entry) => (entry.payload as { code?: string }).code === 'job-not-found')).toBe(true);
  });

  it('idempotent retries resolve deterministically; a key reused for another request conflicts', () => {
    const { api } = boot();
    api.addJob({ id: 'job-1', repo: 'repo', title: 't', briefing: BRIEFING });
    const request = {
      jobId: 'job-1',
      body: 'Approved correction.',
      supersedes: ['original:Goal'],
      approval: { by: 'owner', reference: 'j-969' },
      expectedContractSha256: sha256(BRIEFING),
      idempotencyKey: 'retry-1',
      effect: 'material' as const,
    };
    const first = accepted(api.addJobAmendment(request));
    const retry = accepted(api.addJobAmendment(request));
    expect(retry.idempotent).toBe(true);
    expect(retry.amendment.id).toBe(first.amendment.id);
    expect(api.listJobAmendments('job-1')).toHaveLength(1);
    const conflict = api.addJobAmendment({ ...request, body: 'A different request with the same key.' });
    expect(conflict.status).toBe('rejected');
    if (conflict.status !== 'rejected') throw new Error('unreachable');
    expect(conflict.code).toBe('idempotency-conflict');
    expect(api.listJobAmendments('job-1')).toHaveLength(1);
  });

  it('rejects improperly authorized, unknown-supersede, empty and oversized drafts', () => {
    const { api } = boot();
    api.addJob({ id: 'job-1', repo: 'repo', title: 't', briefing: BRIEFING });
    const hash = sha256(BRIEFING);
    const blankReference = api.addJobAmendment({
      jobId: 'job-1',
      body: 'x',
      approval: { by: 'owner', reference: '   ' },
      expectedContractSha256: hash,
      effect: 'material',
    });
    expect(blankReference.status).toBe('rejected');
    const unknownSupersede = api.addJobAmendment({
      jobId: 'job-1',
      body: 'x',
      supersedes: ['amendment:does-not-exist'],
      approval: { by: 'owner', reference: 'j-969' },
      expectedContractSha256: hash,
      effect: 'material',
    });
    expect(unknownSupersede.status).toBe('rejected');
    const badAnchor = api.addJobAmendment({
      jobId: 'job-1',
      body: 'x',
      supersedes: ['Goal'],
      approval: { by: 'owner', reference: 'j-969' },
      expectedContractSha256: hash,
      effect: 'material',
    });
    expect(badAnchor.status).toBe('rejected');
    const empty = amendment(api, hash, '   ');
    expect(empty.status).toBe('rejected');
    const oversized = amendment(api, hash, 'x'.repeat(32 * 1024 + 1));
    expect(oversized.status).toBe('rejected');
    expect(api.listJobAmendments('job-1')).toHaveLength(0);
  });

  it('refuses terminal jobs and jobs without a recorded briefing', () => {
    const { api } = boot();
    api.addJob({ id: 'job-1', repo: 'repo', title: 't', briefing: BRIEFING });
    api.setJobStatus('job-1', 'working');
    api.setJobStatus('job-1', 'in-review');
    api.setJobStatus('job-1', 'merged');
    const terminal = amendment(api, sha256(BRIEFING), 'late');
    expect(terminal.status).toBe('rejected');
    if (terminal.status !== 'rejected') throw new Error('unreachable');
    expect(terminal.code).toBe('job-terminal');
    // A binned (discarded) lane is terminal on the same contract.
    api.addJob({ id: 'job-3', repo: 'repo', title: 'discarded', briefing: BRIEFING });
    api.setJobStatus('job-3', 'working');
    api.setJobStatus('job-3', 'binned');
    const discarded = amendment(api, sha256(BRIEFING), 'too late', { jobId: 'job-3' });
    expect(discarded.status).toBe('rejected');
    if (discarded.status !== 'rejected') throw new Error('unreachable');
    expect(discarded.code).toBe('job-terminal');
    api.addJob({ id: 'job-2', repo: 'repo', title: 'no briefing' });
    const noBriefing = api.addJobAmendment({
      jobId: 'job-2',
      body: 'x',
      approval: { by: 'owner', reference: 'j-969' },
      expectedContractSha256: sha256(''),
      effect: 'material',
    });
    expect(noBriefing.status).toBe('rejected');
    if (noBriefing.status !== 'rejected') throw new Error('unreachable');
    expect(noBriefing.code).toBe('no-briefing');
  });

  it('survives restart: accepted amendments and the effective contract are durable and exact', () => {
    const dir = temp('gru-amendments-restart-');
    const first = boot(dir);
    first.api.addJob({ id: 'job-1', repo: 'repo', title: 't', briefing: BRIEFING });
    const added = accepted(amendment(first.api, sha256(BRIEFING), 'Durable amendment.'));
    first.db.close();
    const second = boot(dir);
    const rows = second.api.listJobAmendments('job-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(added.amendment.id);
    expect(rows[0]!.bodySha256).toBe(added.amendment.bodySha256);
    expect(second.api.effectiveContract('job-1')!.contractSha256).toBe(added.contract.contractSha256);
    second.db.close();
  });

  it('legacy jobs without amendments keep byte-identical specs (version 0)', () => {
    const { api } = boot();
    api.addJob({ id: 'job-legacy', repo: 'repo', title: 't', briefing: 'Old briefing bytes.\nWith newlines.  ' });
    const contract = api.effectiveContract('job-legacy')!;
    expect(contract.version).toBe(0);
    expect(contract.text).toBe('Old briefing bytes.\nWith newlines.  ');
    expect(contract.amendmentIds).toEqual([]);
  });
});

describe('#633 — evidence amendments', () => {
  it('update the contract and its reviewers, raise no work revision, and leave the material gate exactly as it was', async () => {
    const { api } = boot();
    api.addJob({ id: 'job-1', repo: 'r', title: 't', briefing: BRIEFING });
    api.setJobStatus('job-1', 'working');
    api.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-1', payload: { sha: 'a'.repeat(40) } });
    const material = accepted(amendment(api, api.effectiveContract('job-1')!.contractSha256, 'Also pin the stderr half.')).amendment;
    expect(api.workRevisionState('job-1')).toEqual({ required: 1, delivered: 0 });
    const evidence = accepted(amendment(api, api.effectiveContract('job-1')!.contractSha256,
      'The PR body says 16 checks; the recorded rollup has 15.', { effect: 'evidence' })).amendment;
    expect(evidence).toMatchObject({ version: 2, effect: 'evidence' });
    // Visible to every reviewer that freezes the effective contract…
    const text = api.effectiveContract('job-1')!.text!;
    expect(text).toContain('## Amendment #2');
    expect(text).toContain('effect: EVIDENCE — corrects the record only (PR body, docs, diagnosis, cited names or counts); no new work revision');
    // The two older lines are byte-identical to before evidence existed: already-frozen contract hashes never move.
    expect(text).toContain('\neffect: MATERIAL — requires implementation; the candidate must carry this revision before review\n');
    const administrative = boot().api;
    administrative.addJob({ id: 'job-1', repo: 'r', title: 't', briefing: BRIEFING });
    accepted(amendment(administrative, administrative.effectiveContract('job-1')!.contractSha256, 'Typo.', { effect: 'administrative' }));
    expect(administrative.effectiveContract('job-1')!.text).toContain('\neffect: ADMINISTRATIVE — no implementation required\n');
    expect(text).toContain('The PR body says 16 checks; the recorded rollup has 15.');
    expect(api.latestJobEvent('job-1', 'job.amendment-accepted')?.payload).toMatchObject({ effect: 'evidence', required_work_revision: 1 });
    // …without marking a revision pending, and without waking Silas for a continuation.
    expect(api.workRevisionState('job-1')).toEqual({ required: material.version, delivered: 0 });
    expect(requiredWorkRevision([{ version: 1, effect: 'evidence' }, { version: 2, effect: 'administrative' }])).toBe(0);
    expect(silasWakeEvent({ kind: 'job.amendment-accepted', payload: { effect: 'evidence' } })).toBe(false);
    expect(silasWakeEvent({ kind: 'job.amendment-accepted', payload: { effect: 'material' } })).toBe(true);
    // The gate still refuses a delivery that does not carry the material revision…
    expect(laneIsBusy(api, api.getJob('job-1')!)).toBe(true);
    // …and the one continuation owed names only the material version, never the evidence one.
    api.setJobPr('job-1', 'https://github.com/acme/fixture/pull/633');
    api.setJobStatus('job-1', 'in-review');
    const digest = await computeSilasDigest({ ledger: api, blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep' });
    expect(digest.revisionContinuations).toEqual([
      { jobId: 'job-1', repo: 'r', requiredRevision: 1, deliveredRevision: 0, pendingVersions: [1] },
    ]);
    // …and one that carries it owes nothing for the evidence version above it.
    api.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-1', payload: { sha: 'b'.repeat(40), work_revision: 1 } });
    expect(api.workRevisionState('job-1')).toEqual({ required: 1, delivered: 1 });
    const evidenceOnly = boot();
    evidenceOnly.api.addJob({ id: 'job-1', repo: 'r', title: 't', briefing: BRIEFING });
    evidenceOnly.api.setJobStatus('job-1', 'working');
    evidenceOnly.api.appendCustomEvent({ kind: 'job.delivered', jobId: 'job-1', payload: { sha: 'c'.repeat(40) } });
    accepted(amendment(evidenceOnly.api, evidenceOnly.api.effectiveContract('job-1')!.contractSha256, 'Cited test name is wrong.', { effect: 'evidence' }));
    expect(evidenceOnly.api.workRevisionState('job-1')).toEqual({ required: 0, delivered: 0 });
    expect(laneIsBusy(evidenceOnly.api, evidenceOnly.api.getJob('job-1')!)).toBe(false);
  });

  it('the effect migration keeps every earlier row and index, and admits evidence while refusing an unknown effect', () => {
    const dir = temp('gru-amendments-migration-');
    // Every migration before the evidence one: the ledger refuses a gap, so a
    // later migration (#640's) cannot stay in the older schema.
    const evidence = MIGRATIONS.find((migration) => migration.name === 'amendment-evidence-effect')!;
    const before = MIGRATIONS.filter((migration) => migration.id < evidence.id);
    expect(before).toHaveLength(evidence.id - 1);
    const old = new LedgerDb(dir, { migrations: before });
    const oldApi = new LedgerApi(old.handle, { bus: new EventBus() });
    oldApi.addJob({ id: 'job-1', repo: 'r', title: 't', briefing: BRIEFING });
    accepted(amendment(oldApi, oldApi.effectiveContract('job-1')!.contractSha256, 'Material row.', { idempotencyKey: 'k-1' }));
    accepted(amendment(oldApi, oldApi.effectiveContract('job-1')!.contractSha256, 'Administrative row.', { effect: 'administrative' }));
    const rowsBefore = old.handle.prepare('SELECT * FROM job_amendments ORDER BY version').all();
    // Before migration 40 the schema refuses the evidence effect outright.
    expect(() => old.handle.prepare("UPDATE job_amendments SET effect = 'evidence' WHERE version = 1").run()).toThrow(/CHECK constraint/);
    old.close();
    const raw = new DatabaseSync(join(dir, 'ledger', 'ledger.db'));
    raw.prepare('UPDATE job_amendments SET effect = NULL WHERE version = 2').run(); // an unclassified legacy row
    raw.close();
    const { api, db } = boot(dir);
    try {
      expect(db.handle.prepare('SELECT * FROM job_amendments ORDER BY version').all())
        .toEqual(rowsBefore.map((row, index) => (index === 1 ? { ...row, effect: null } : row)));
      expect(api.listJobAmendments('job-1').map((row) => row.effect)).toEqual(['material', null]);
      const indexes = (db.handle.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'job_amendments' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[]).map((row) => row.name);
      expect(indexes).toEqual(['idx_job_amendments_idempotency', 'idx_job_amendments_job']);
      // The idempotency index still binds a key to one request.
      expect(amendment(api, api.effectiveContract('job-1')!.contractSha256, 'A different body under k-1.', { idempotencyKey: 'k-1' }).status).toBe('rejected');
      accepted(amendment(api, api.effectiveContract('job-1')!.contractSha256, 'Evidence row.', { effect: 'evidence' }));
      expect(() => db.handle.prepare("UPDATE job_amendments SET effect = 'sometimes' WHERE version = 1").run()).toThrow(/CHECK constraint/);
    } finally { db.close(); }
  });
});
