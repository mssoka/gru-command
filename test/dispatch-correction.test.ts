import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BriefingReviewService } from '../src/briefing-review/service.js';
import { lensJobId, type BriefingReviewLens } from '../src/briefing-review/types.js';
import { DEFAULT_SILAS_CONFIG, loadConfig } from '../src/config.js';
import { findBusyLanes } from '../src/dispatch/branch-idle.js';
import { PipelineService, type PipelineBriefingReviewGatePort, type PipelineDispatchPort } from '../src/dispatch/pipeline.js';
import { createDispatchServer, type DispatchServer } from '../src/dispatch/server.js';
import { DispatchService, renderMinionBriefing } from '../src/dispatch/service.js';
import { computeSilasDigest } from '../src/dispatch/silas-driver.js';
import { renderFreshRevisionNote, renderRevisionContinuation } from '../src/dispatch/work-revision.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { pipelineCorrectionVersion, type PipelineEntryRecord } from '../src/ledger/pipeline.js';
import { NotificationCenter } from '../src/notifications/center.js';
import { amendmentRequestSha256, amendmentSupersessions, pendingMaterialAmendments } from '../src/review-inputs/amendments.js';
import type { AgentHandle } from '../src/runtime/types.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';

/**
 * A dispatch carries its correction (#640, owner ruling 2026-11-29): one
 * material amendment committed with the job, given to the minion in its
 * first prompt, and proved by the dispatch delivery. Real ledger, real
 * DispatchService and pipeline, a scripted minion.
 */

const TOKEN = 'dispatch-correction-token';
const BRIEFING = 'Goal: add the refunds endpoint.\nAcceptance 1: it lists refunds newest first.';
const APPROVAL = { by: 'gru', reference: 'journal j-1200 (briefing review pushed back)' };
const CORRECTION = {
  body: 'Acceptance 1 also covers the empty history: answer an empty list, never a 404.',
  supersedes: ['original:Acceptance 1'],
  approval: APPROVAL,
};
const SECOND_BODY = 'Also page the list at fifty refunds.';

const cleanup: { dirs: string[]; repos: FixtureRepo[]; dbs: LedgerDb[]; pipelines: PipelineService[]; servers: HttpServer[]; hooks: DispatchServer[] } =
  { dirs: [], repos: [], dbs: [], pipelines: [], servers: [], hooks: [] };
afterEach(async () => {
  for (const pipeline of cleanup.pipelines.splice(0)) pipeline.dispose();
  for (const hook of cleanup.hooks.splice(0)) hook.dispose();
  for (const server of cleanup.servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const db of cleanup.dbs.splice(0)) db.close();
  for (const repo of cleanup.repos.splice(0)) repo.cleanup();
  for (const dir of cleanup.dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

interface Script {
  /** Runs once the minion is spawned, before its prompt is composed. */
  afterSpawn?: (jobId: string) => void;
  /** Runs while the briefing turn is in flight (the prompt is already sent). */
  duringTurn?: (jobId: string) => void;
}

function boot(script: Script = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gru-dispatch-correction-'));
  cleanup.dirs.push(dir);
  const repoPath = join(dir, 'demo-app');
  mkdirSync(repoPath);
  const db = new LedgerDb(dir);
  cleanup.dbs.push(db);
  const bus = new EventBus({});
  const ledger = new LedgerApi(db.handle, { bus });
  const worktrees = new InMemoryWorktreePort(join(dir, 'lanes'), ledger);
  const prompts: string[] = [];
  let spawned = 0;
  const dispatch = new DispatchService({
    ledger,
    worktrees,
    spawner: async (_role, options) => {
      spawned += 1;
      // The lane double names a job's checkout `job-<jobId>`.
      const jobId = basename(String(options?.cwd)).slice('job-'.length);
      script.afterSpawn?.(jobId);
      return {
        role: 'minion',
        id: `minion-${String(spawned)}`,
        sessionFile: null,
        async prompt(text: string) {
          prompts.push(text);
          script.duringTurn?.(jobId);
        },
        async steer() {},
        async followUp() {},
        subscribe() {
          return () => {};
        },
        health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }),
        async dispose() {},
      } as unknown as AgentHandle;
    },
  });
  return { dir, repoPath, db, bus, ledger, worktrees, prompts, dispatch };
}

type Harness = ReturnType<typeof boot>;

async function settle(h: Harness, input: Parameters<DispatchService['dispatch']>[0]) {
  const outcome = await h.dispatch.dispatch(input);
  expect((await outcome.settled).ok).toBe(true);
  return outcome;
}

function digestOf(h: Harness) {
  return computeSilasDigest({
    ledger: h.ledger,
    blockersForRound: async () => ({ blockers: [], note: null }),
    config: DEFAULT_SILAS_CONFIG,
    trigger: 'sweep',
  });
}

const payloadOf = (h: Harness, jobId: string, kind: string): Record<string, unknown> =>
  h.ledger.latestJobEvent(jobId, kind)!.payload as Record<string, unknown>;

/** The contract a job's first prompt must carry at `revision`. */
const firstPromptBlock = (h: Harness, jobId: string, revision: number): string =>
  `BRIEFING:\n${h.ledger.effectiveContract(jobId)!.text}\n\n${renderFreshRevisionNote(revision)}\n`;

function amend(h: Harness, jobId: string, body: string): void {
  const result = h.ledger.addJobAmendment({
    jobId, body, approval: APPROVAL, effect: 'material',
    expectedContractSha256: h.ledger.effectiveContract(jobId)!.contractSha256,
  });
  expect(result.status).toBe('accepted');
}

function pipelineOn(
  h: Harness,
  options: {
    readonly dispatch?: PipelineDispatchPort;
    readonly available?: () => number;
    readonly retryBackoffMs?: number;
    readonly briefingReview?: PipelineBriefingReviewGatePort;
  } = {},
): PipelineService {
  const pipeline = new PipelineService({
    ledger: h.ledger,
    dispatch: options.dispatch ?? h.dispatch,
    ...(options.briefingReview === undefined ? {} : { briefingReview: options.briefingReview }),
    ...(options.retryBackoffMs === undefined ? {} : { retryBackoffMs: options.retryBackoffMs }),
    capacity: () => {
      const available = options.available?.() ?? 4;
      return { capacity: 4, occupied: 4 - available, queued: 0, available };
    },
    bus: h.bus,
  });
  cleanup.pipelines.push(pipeline);
  return pipeline;
}

async function serve(h: Harness, pipeline: PipelineService, briefingReview?: BriefingReviewService) {
  writeFileSync(join(h.dir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  const hook = createDispatchServer({
    config: loadConfig({ GRU_COMMAND_HOME: h.dir }, h.dir),
    dispatch: h.dispatch,
    wave: {} as never,
    ledger: h.ledger,
    pipeline,
    ...(briefingReview === undefined ? {} : { briefingReview }),
    pendingProducerBlockers: () => [],
  });
  const server = createServer((req, res) => {
    if (hook.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) return;
    res.writeHead(404);
    res.end();
  });
  cleanup.hooks.push(hook);
  cleanup.servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return async (method: 'GET' | 'POST', path: string, body?: unknown, token: string | null = TOKEN) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(token === null ? {} : { authorization: `Bearer ${token}` }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
}

describe('a dispatch carries its correction (#640)', () => {
  it('commits the correction with the job, sends it in the first prompt, and records the delivery as revision 1', async () => {
    const h = boot();
    const repo = makeFixtureRepo('refunds-api');
    cleanup.repos.push(repo);
    await settle(h, { jobId: 'job-corrected', repoPath: repo.path, title: 'Refunds', briefing: BRIEFING, correction: CORRECTION });

    const amendments = h.ledger.listJobAmendments('job-corrected');
    expect(amendments).toHaveLength(1);
    const amendment = amendments[0]!;
    const contract = h.ledger.effectiveContract('job-corrected')!;
    // The same row and hash chain an amendment request writes, over the
    // exact reviewed text: the briefing itself is not edited.
    expect(amendment).toMatchObject({
      version: 1, effect: 'material', body: CORRECTION.body, supersedes: CORRECTION.supersedes, approval: APPROVAL,
      previousContractSha256: sha256(BRIEFING), contractSha256: contract.contractSha256, idempotencyKey: null,
      requestSha256: amendmentRequestSha256({ ...CORRECTION, expectedContractSha256: sha256(BRIEFING), effect: 'material' }),
    });
    expect(contract.baseSha256).toBe(sha256(BRIEFING));
    const accepted = h.ledger.latestJobEvent('job-corrected', 'job.amendment-accepted')!;
    expect(accepted.seq).toBe(h.ledger.latestJobEvent('job-corrected', 'job.created')!.seq + 1);
    expect(accepted.payload).toMatchObject({
      amendment_id: amendment.id, version: 1, effect: 'material', required_work_revision: 1, carried_by_dispatch: true,
      body_sha256: sha256(CORRECTION.body), approval_by: APPROVAL.by, approval_reference: APPROVAL.reference,
    });
    expect(accepted.payload).not.toHaveProperty('body');
    expect([...h.ledger.dispatchCarriedAmendmentIds('job-corrected')]).toEqual([amendment.id]);

    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain(firstPromptBlock(h, 'job-corrected', 1));
    expect(h.prompts[0]).toContain(CORRECTION.body);
    const delivered = payloadOf(h, 'job-corrected', 'job.delivered');
    expect(delivered).toMatchObject({ source: 'dispatch', work_revision: 1 });
    expect(h.ledger.workRevisionState('job-corrected')).toEqual({ required: 1, delivered: 1 });

    // Nothing is owed for the revision: no continuation, and no review fence
    // for it. The delivery that first carries a revision still owes its
    // exact-head verification (owner decision 2026-10-09, option A).
    const owed = await digestOf(h);
    expect(owed.revisionContinuations).toEqual([]);
    expect(owed.verificationsOwed).toMatchObject([{ jobId: 'job-corrected', revision: 1, head: delivered['sha'] }]);
    const blockers = () => findBusyLanes({ ledger: h.ledger, lanes: h.worktrees.listWorktrees(), targetBranch: 'gru/job-corrected' });
    expect(blockers()).toHaveLength(1);
    expect(blockers()[0]).not.toHaveProperty('revision');
    expect(blockers()[0]).toMatchObject({ verification: { revision: 1, head: delivered['sha'] } });
    h.ledger.appendCustomEvent({ kind: 'verification.completed', jobId: 'job-corrected', payload: { ok: true, sha: delivered['sha'] } });
    expect(blockers()).toEqual([]);
  });

  it('sends an uncorrected dispatch the briefing as dispatched and records revision 0, as before', async () => {
    // Even an amendment accepted before the prompt is composed stays out of it
    // and pending: only a dispatch-carried correction changes the first turn.
    const h = boot({ afterSpawn: (jobId) => { if (jobId === 'job-amended') amend(h, jobId, SECOND_BODY); } });
    for (const jobId of ['job-plain', 'job-amended']) {
      const outcome = await settle(h, { jobId, repoPath: h.repoPath, title: 'Refunds', briefing: BRIEFING });
      expect(h.prompts.at(-1)).toBe(renderMinionBriefing({
        jobId, repoName: 'demo-app', branch: `gru/${jobId}`, worktreePath: outcome.worktree.path, sha: outcome.worktree.sha,
        briefing: BRIEFING, agentId: outcome.agentId,
      }));
      expect(payloadOf(h, jobId, 'job.delivered')['work_revision']).toBe(0);
    }
    expect(h.ledger.workRevisionState('job-plain')).toEqual({ required: 0, delivered: 0 });
    expect(h.ledger.workRevisionState('job-amended')).toEqual({ required: 1, delivered: 0 });
  });

  it('reads the contract from the ledger when it composes the prompt: an amendment accepted before then rides it too', async () => {
    const h = boot({ afterSpawn: (jobId) => amend(h, jobId, SECOND_BODY) });
    await settle(h, { jobId: 'job-early', repoPath: h.repoPath, title: 'Refunds', briefing: BRIEFING, correction: CORRECTION });
    expect(h.prompts[0]).toContain(firstPromptBlock(h, 'job-early', 2));
    expect(h.prompts[0]).toContain(SECOND_BODY);
    expect(payloadOf(h, 'job-early', 'job.delivered')['work_revision']).toBe(2);
    expect(h.ledger.workRevisionState('job-early')).toEqual({ required: 2, delivered: 2 });
  });

  it('keeps an amendment accepted after the first prompt pending: required 2, delivered 1, and only it is owed', async () => {
    const h = boot({ duringTurn: (jobId) => amend(h, jobId, SECOND_BODY) });
    await settle(h, { jobId: 'job-mid', repoPath: h.repoPath, title: 'Refunds', briefing: BRIEFING, correction: CORRECTION });
    expect(h.prompts[0]).not.toContain(SECOND_BODY);
    expect(payloadOf(h, 'job-mid', 'job.delivered')['work_revision']).toBe(1);
    const state = h.ledger.workRevisionState('job-mid');
    expect(state).toEqual({ required: 2, delivered: 1 });
    expect((await digestOf(h)).revisionContinuations).toMatchObject([
      { jobId: 'job-mid', requiredRevision: 2, deliveredRevision: 1, pendingVersions: [2] },
    ]);
    // The pending-only block a resumed session gets, composed from the ledger.
    const amendments = h.ledger.listJobAmendments('job-mid');
    const block = renderRevisionContinuation({
      jobId: 'job-mid', revision: state.required, deliveredRevision: state.delivered,
      pending: pendingMaterialAmendments(amendments, state.delivered, state.required),
      supersededBy: amendmentSupersessions(amendments),
    });
    expect(block).toContain("your lane's last delivery carried contract revision 1.");
    expect(block).toContain('## Amendment #2 (material)');
    expect(block).toContain(SECOND_BODY);
    expect(block).not.toContain('## Amendment #1 (material)');
    expect(block).not.toContain(CORRECTION.body);
  });

  it('refuses an invalid correction on both routes before any job row, lane or entry change exists', async () => {
    const h = boot();
    const pipeline = pipelineOn(h, { available: () => 0 });
    const api = await serve(h, pipeline);
    // The oversize case passes every per-field bound: only the rendered
    // contract is too big.
    const longBriefing = `${BRIEFING}\n${'detail '.repeat(26_000)}`;
    const invalid: readonly { readonly name: string; readonly correction: unknown; readonly says: string; readonly briefing?: string }[] = [
      { name: 'null', correction: null, says: 'must be an object' },
      { name: 'no-approval', correction: { body: CORRECTION.body }, says: 'approval {by, reference} is required' },
      { name: 'no-reference', correction: { body: CORRECTION.body, approval: { by: 'gru' } }, says: 'approval {by, reference} is required' },
      { name: 'blank-body', correction: { body: '  ', approval: APPROVAL }, says: '.body must be a non-empty string' },
      { name: 'bad-supersedes', correction: { ...CORRECTION, supersedes: 'original:Acceptance 1' }, says: '.supersedes must be an array' },
      { name: 'misspelt-field', correction: { body: CORRECTION.body, approval: APPROVAL, supercedes: [] }, says: 'unknown field "supercedes"' },
      { name: 'absent-anchor', correction: { ...CORRECTION, supersedes: ['original:Acceptance 9'] }, says: 'does not occur in the original briefing' },
      { name: 'unknown-amendment', correction: { ...CORRECTION, supersedes: ['amendment:none'] }, says: 'unknown amendment' },
      { name: 'huge-body', correction: { ...CORRECTION, body: 'x'.repeat(33 * 1024) }, says: 'amendment body exceeds' },
      { name: 'huge-contract', correction: { ...CORRECTION, body: 'y'.repeat(30 * 1024) }, says: 'rendered effective contract would exceed', briefing: longBriefing },
    ];
    for (const entry of invalid) {
      const jobId = `job-${entry.name}`;
      const briefing = entry.briefing ?? BRIEFING;
      const direct = await api('POST', '/api/dispatch', { job_id: jobId, repo_path: h.repoPath, title: 'Refunds', briefing, correction: entry.correction });
      expect(direct.status, entry.name).toBe(400);
      expect(direct.body['error'], entry.name).toBe('correction_invalid');
      expect(String(direct.body['detail']), entry.name).toContain(entry.says);
      expect(h.ledger.getJob(jobId), entry.name).toBeNull();
      expect(h.ledger.listJobEvents(jobId), entry.name).toEqual([]);

      const entryId = `pipe-${entry.name}`;
      pipeline.enqueue({ id: entryId, repoPath: h.repoPath, title: 'Refunds', briefing, holdReason: 'review pending' });
      const body = entry.correction === null ? {} : entry.correction;
      const attached = await api('POST', `/api/pipeline/entries/${entryId}/correction`, body);
      expect(attached.status, entry.name).toBe(400);
      expect(attached.body['error'], entry.name).toBe('correction_invalid');
      if (entry.correction !== null) expect(String(attached.body['detail']), entry.name).toContain(entry.says);
      expect(h.ledger.getPipelineEntry(entryId)!.correction, entry.name).toBeNull();
    }
    expect(h.ledger.listEventsAfter(0, { kinds: ['pipeline.correction-attached', 'job.created', 'job.amendment-accepted'] })).toEqual([]);
    expect(h.worktrees.listWorktrees()).toEqual([]);
    expect(h.prompts).toEqual([]);
    // The durable write is one transaction: a correction the ledger refuses
    // takes the job row and its audit with it.
    expect(() => h.ledger.addJob({
      id: 'job-rolled-back', repo: 'demo-app', title: 'Refunds', briefing: BRIEFING,
      correction: { ...CORRECTION, supersedes: ['original:Acceptance 9'] },
    })).toThrow(/does not occur in the original briefing/u);
    expect(h.ledger.getJob('job-rolled-back')).toBeNull();
    expect(h.ledger.listJobEvents('job-rolled-back')).toEqual([]);
  });

  it('refuses a correction on anything but an ordinary implementation dispatch, with nothing created', async () => {
    const h = boot();
    const api = await serve(h, pipelineOn(h));
    const lanes: readonly { readonly name: string; readonly fields: Record<string, unknown>; readonly says: string }[] = [
      { name: 'review', fields: { deliverable: 'review', target_ref: 'https://git.example.invalid/o/r/pull/1', target_sha: 'a'.repeat(40) }, says: 'not deliverable "review"' },
      { name: 'investigation', fields: { deliverable: 'investigation' }, says: 'not deliverable "investigation"' },
      { name: 'artifact', fields: { deliverable: 'artifact' }, says: 'not deliverable "artifact"' },
      { name: 'child', fields: { parent_job_id: 'job-parent' }, says: 'not a child lane' },
    ];
    for (const lane of lanes) {
      const jobId = `job-${lane.name}`;
      const refused = await api('POST', '/api/dispatch', {
        job_id: jobId, repo_path: h.repoPath, title: 'Refunds', briefing: BRIEFING, correction: CORRECTION, ...lane.fields,
      });
      expect(refused.status, lane.name).toBe(400);
      expect(refused.body['error'], lane.name).toBe('correction_unsupported_lane');
      expect(String(refused.body['detail']), lane.name).toContain(lane.says);
      expect(h.ledger.getJob(jobId), lane.name).toBeNull();
    }
    const base = { repoPath: h.repoPath, title: 'Refunds', briefing: BRIEFING, correction: CORRECTION };
    await expect(h.dispatch.dispatch({ ...base, jobId: 'job-read-only', readOnly: true }))
      .rejects.toMatchObject({ code: 'correction_unsupported_lane' });
    await expect(h.dispatch.dispatch({ ...base, jobId: 'job-patched', preBootstrapPatch: { packageFile: 'p.json', packageSha256: 'a'.repeat(64) } as never }))
      .rejects.toMatchObject({ code: 'correction_unsupported_lane' });
    expect(h.ledger.getJob('job-read-only')).toBeNull();
    expect(h.ledger.getJob('job-patched')).toBeNull();
    expect(h.worktrees.listWorktrees()).toEqual([]);
    expect(h.prompts).toEqual([]);
    // An explicit "pr" deliverable is an ordinary implementation dispatch.
    const accepted = await api('POST', '/api/dispatch', {
      job_id: 'job-pr', repo_path: h.repoPath, title: 'Refunds', briefing: BRIEFING, deliverable: 'pr', correction: CORRECTION,
    });
    expect(accepted.status).toBe(202);
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('job-pr', 'job.delivered')).not.toBeNull());
    expect(payloadOf(h, 'job-pr', 'job.delivered')['work_revision']).toBe(1);
  });

  it('applies a correction attached to a held pipeline entry at admission: amendment, first prompt and delivery revision', async () => {
    const h = boot();
    const pipeline = pipelineOn(h);
    pipeline.enqueue({ id: 'pipe-fix', repoPath: h.repoPath, title: 'Refunds', briefing: BRIEFING, holdReason: 'review pending' });
    pipeline.attachCorrection('pipe-fix', CORRECTION, { by: 'gru' });
    await pipeline.whenIdle();
    expect(h.ledger.getJob('pipe-fix')).toBeNull(); // still held
    const attached = h.ledger.listEventsAfter(0, { kinds: ['pipeline.correction-attached'] });
    expect(attached.map((event) => event.payload)).toEqual([{
      entry_id: 'pipe-fix', body_sha256: sha256(CORRECTION.body), body_bytes: Buffer.byteLength(CORRECTION.body),
      supersedes: CORRECTION.supersedes, approval_by: APPROVAL.by, approval_reference: APPROVAL.reference, by: 'gru',
    }]);

    pipeline.clearHold('pipe-fix', 'pushed back', { by: 'gru' });
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('pipe-fix', 'job.delivered')).not.toBeNull());
    await pipeline.whenIdle();
    expect(h.ledger.getPipelineEntry('pipe-fix')).toMatchObject({ state: 'admitted', jobId: 'pipe-fix', briefing: BRIEFING });
    expect(h.ledger.listJobAmendments('pipe-fix')).toMatchObject([
      { version: 1, effect: 'material', body: CORRECTION.body, supersedes: CORRECTION.supersedes, approval: APPROVAL },
    ]);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain(firstPromptBlock(h, 'pipe-fix', 1));
    expect(payloadOf(h, 'pipe-fix', 'job.delivered')['work_revision']).toBe(1);
    expect((await digestOf(h)).revisionContinuations).toEqual([]);
  });

  it('sets a pipeline correction once, only before admission, over HTTP; the list shows its hash, size and approval, never its body', async () => {
    const h = boot();
    let available = 0;
    const pipeline = pipelineOn(h, { available: () => available });
    const api = await serve(h, pipeline);
    const enqueue = (id: string, holdReason?: string) =>
      pipeline.enqueue({ id, repoPath: h.repoPath, title: 'Refunds', briefing: BRIEFING, ...(holdReason === undefined ? {} : { holdReason }) });
    const attach = (id: string, correction: unknown = CORRECTION) => api('POST', `/api/pipeline/entries/${id}/correction`, correction);
    const tooLate = async (id: string, state: string, correction: unknown = CORRECTION) => {
      const refused = await attach(id, correction);
      expect(refused.status, state).toBe(409);
      expect(refused.body['error'], state).toBe('pipeline_correction_too_late');
      expect(String(refused.body['detail']), state).toContain(`is ${state}`);
      expect(String(refused.body['detail']), state).toContain('after admission use POST /api/dispatch/amendment');
      return String(refused.body['detail']);
    };

    enqueue('pipe-once', 'review pending');
    expect((await api('POST', '/api/pipeline/entries/pipe-once/correction', CORRECTION, null)).status).toBe(401);
    expect(await attach('pipe-ghost')).toMatchObject({ status: 404, body: { error: 'not_found' } });
    const first = await attach('pipe-once', { ...CORRECTION, by: 'gru' });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ id: 'pipe-once', briefing: BRIEFING, correction: { ...CORRECTION, attachedAt: expect.any(String) } });
    const replay = await attach('pipe-once');
    expect(replay.status).toBe(200);
    expect(replay.body['correction']).toEqual(first.body['correction']);
    for (const changed of [
      { ...CORRECTION, body: 'another fix' },
      { ...CORRECTION, supersedes: [] },
      { ...CORRECTION, approval: { ...APPROVAL, reference: 'another reference' } },
    ]) {
      expect(await attach('pipe-once', changed)).toMatchObject({ status: 409, body: { error: 'pipeline_correction_conflict' } });
    }
    expect(h.ledger.listEventsAfter(0, { kinds: ['pipeline.correction-attached'] })).toHaveLength(1);

    enqueue('pipe-bare', 'review pending');
    const list = await api('GET', '/api/pipeline');
    const rows = list.body['entries'] as Record<string, unknown>[];
    expect(rows.find((row) => row['id'] === 'pipe-once')!['correction'])
      .toEqual({ bodySha256: sha256(CORRECTION.body), bodyBytes: Buffer.byteLength(CORRECTION.body), approval: APPROVAL });
    expect(rows.find((row) => row['id'] === 'pipe-bare')!['correction']).toBeNull();
    expect(JSON.stringify(list.body)).not.toContain(CORRECTION.body);

    pipeline.cancel('pipe-bare', 'withdrawn');
    await tooLate('pipe-bare', 'cancelled');
    // A ready entry takes one; a claimed one is already being dispatched.
    enqueue('pipe-claimed');
    h.ledger.setPipelineEntryState({ id: 'pipe-claimed', state: 'ready' });
    expect((await attach('pipe-claimed')).status).toBe(200);
    h.ledger.claimPipelineEntry({ id: 'pipe-claimed', holder: 'test' });
    expect(await tooLate('pipe-claimed', 'admitting')).toContain('do not append it again');
    h.ledger.releasePipelineClaim({ id: 'pipe-claimed', reason: 'admission failed', outcome: 'failed' });
    expect(await tooLate('pipe-claimed', 'failed')).not.toContain('do not append it again');

    available = 4;
    pipeline.clearHold('pipe-once', 'pushed back');
    await vi.waitFor(() => expect(h.ledger.getPipelineEntry('pipe-once')!.state).toBe('admitted'));
    expect(await tooLate('pipe-once', 'admitted')).toContain('do not append it again');
    expect(await tooLate('pipe-once', 'admitted', { ...CORRECTION, body: 'a later fix' })).not.toContain('do not append it again');
    expect(h.ledger.listJobAmendments('pipe-once')).toHaveLength(1);
  });

  it('keeps the correction of an entry requeued after a failed admission, and applies it exactly once when it is admitted', async () => {
    const h = boot();
    const offered: unknown[] = [];
    const pipeline = pipelineOn(h, {
      // Long enough that only the explicit pass below retries.
      retryBackoffMs: 60_000,
      dispatch: {
        async dispatch(input) {
          offered.push(input.correction);
          if (offered.length === 1) throw new Error('admission failed before any job existed');
          return h.dispatch.dispatch(input);
        },
      },
    });
    pipeline.enqueue({ id: 'pipe-retry', repoPath: h.repoPath, title: 'Refunds', briefing: BRIEFING, holdReason: 'review pending' });
    const attached = pipeline.attachCorrection('pipe-retry', CORRECTION).correction;
    pipeline.clearHold('pipe-retry', 'pushed back');
    await pipeline.whenIdle();
    expect(h.ledger.getPipelineEntry('pipe-retry')).toMatchObject({ state: 'waiting', failureCount: 1, correction: attached });
    expect(h.ledger.getJob('pipe-retry')).toBeNull();
    expect(h.ledger.listEventsAfter(0, { kinds: ['job.amendment-accepted'] })).toEqual([]);

    pipeline.schedule();
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('pipe-retry', 'job.delivered')).not.toBeNull());
    await pipeline.whenIdle();
    expect(h.ledger.getPipelineEntry('pipe-retry')).toMatchObject({ state: 'admitted', correction: attached });
    expect(offered).toEqual([CORRECTION, CORRECTION]);
    expect(h.ledger.listJobAmendments('pipe-retry')).toMatchObject([{ version: 1, body: CORRECTION.body }]);
    expect(h.ledger.listEventsAfter(0, { kinds: ['job.amendment-accepted'] })).toHaveLength(1);
    expect(h.ledger.listEventsAfter(0, { kinds: ['pipeline.correction-attached'] })).toHaveLength(1);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]!.split(CORRECTION.body)).toHaveLength(2); // once
    expect(payloadOf(h, 'pipe-retry', 'job.delivered')['work_revision']).toBe(1);
  });

  it('keeps the amendment of a pipeline job that survives a kill after delivery, when boot adopts it', async () => {
    const h = boot();
    // The first process dispatches, then dies before it marks the entry admitted.
    const dying = pipelineOn(h, {
      dispatch: {
        async dispatch(input) {
          await (await h.dispatch.dispatch(input)).settled;
          return new Promise<never>(() => {});
        },
      },
    });
    dying.enqueue({ id: 'pipe-crash', repoPath: h.repoPath, title: 'Refunds', briefing: BRIEFING, holdReason: 'review pending' });
    dying.attachCorrection('pipe-crash', CORRECTION);
    dying.clearHold('pipe-crash', 'pushed back');
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('pipe-crash', 'job.delivered')).not.toBeNull());
    dying.dispose();
    expect(h.ledger.getPipelineEntry('pipe-crash')!.state).toBe('admitting');

    const restarted = pipelineOn(h, { dispatch: { dispatch: async () => { throw new Error('an adopted job is never dispatched again'); } } });
    expect(restarted.reconcileAtBoot()).toMatchObject({ examined: 1, adopted: 1, requeued: 0 });
    await restarted.whenIdle();
    expect(h.ledger.getPipelineEntry('pipe-crash')).toMatchObject({ state: 'admitted', jobId: 'pipe-crash' });
    expect(h.ledger.listJobAmendments('pipe-crash')).toMatchObject([{ version: 1, body: CORRECTION.body }]);
    expect(h.ledger.dispatchCarriedAmendmentIds('pipe-crash').size).toBe(1);
    expect(h.ledger.workRevisionState('pipe-crash')).toEqual({ required: 1, delivered: 1 });
  });
});

const OPERATIVE_REQUIREMENT = 'answer an empty list, never a 404';
const OBSOLETE_MARKER = 'obsolete-a-only-kiwi-marker';
const HELD_A = {
  body: `Acceptance 1 covers empty history: ${OPERATIVE_REQUIREMENT}. ${OBSOLETE_MARKER}`,
  supersedes: ['original:Acceptance 1'],
  approval: { by: 'review-owner', reference: 'approval A' },
};
const HELD_B = {
  body: `Acceptance 1 covers empty history: ${OPERATIVE_REQUIREMENT}. Also page at fifty.`,
  supersedes: ['original:Goal'],
  approval: { by: 'gru', reference: 'approval B — consolidated' },
};

/** Arm the real enforced gate before fixture setup; its lens jobs are not the
 * pipeline's worker. Results are submitted independently after release. */
async function armEnforcedReview(h: Harness) {
  const repo = makeFixtureRepo('refunds-reviewed');
  cleanup.repos.push(repo);
  const notifications = new NotificationCenter({ ledger: h.ledger, bus: h.bus });
  const review = new BriefingReviewService({
    config: { enabled: true, stage: 3 },
    ledger: h.ledger,
    notifications,
    dispatch: async (input) => {
      h.ledger.addJob({
        id: input.jobId, repo: basename(repo.path), title: input.title,
        briefing: input.briefing, deliverable: input.deliverable,
      });
      return { settled: Promise.resolve() };
    },
    apiBase: () => 'http://127.0.0.1:4100',
    headSha: () => repo.head(),
  });
  const armed = (await review.commission({
    repoPath: repo.path, title: 'Refunds', briefing: BRIEFING, tier: 'medium',
    justification: 'The fixture changes the refunds endpoint.',
  })).body;
  const ready = () => {
    for (const lens of armed.lenses) {
      review.submitResult({
        repoPath: repo.path, briefingSha256: armed.briefingSha256,
        jobId: lensJobId(armed.reviewId, lens as BriefingReviewLens),
        lens, verdict: 'READY', findings: [],
      });
    }
  };
  return { repo, review, armed, ready };
}

function attachAndSupersede(pipeline: PipelineService, repoPath: string, id: string): PipelineEntryRecord {
  pipeline.enqueue({ id, repoPath, title: 'Refunds', briefing: BRIEFING, holdReason: 'review pending', by: 'hold-owner' });
  const a = pipeline.attachCorrection(id, HELD_A, { by: 'attacher' });
  return pipeline.supersedeCorrection({
    id, expectedCorrectionVersion: a.correctionVersion!, expectedHoldWitness: a.holdWitness!,
    correction: HELD_B, by: 'operator',
  });
}

function assertDeliveredB(h: Harness, id: string): void {
  expect(h.ledger.getJobWithBriefing(id)).toMatchObject({ id, briefing: BRIEFING });
  expect(h.ledger.listJobAmendments(id)).toMatchObject([
    { version: 1, effect: 'material', body: HELD_B.body, supersedes: HELD_B.supersedes, approval: HELD_B.approval },
  ]);
  expect(h.ledger.listJobAmendments(id)).toHaveLength(1);
  expect(h.ledger.dispatchCarriedAmendmentIds(id).size).toBe(1);
  expect(h.prompts).toHaveLength(1);
  expect(h.prompts[0]).toContain(firstPromptBlock(h, id, 1));
  expect(h.prompts[0]).toContain(OPERATIVE_REQUIREMENT);
  expect(h.prompts[0]).toContain(HELD_B.body);
  expect(h.prompts[0]).not.toContain(OBSOLETE_MARKER);
  expect(payloadOf(h, id, 'job.delivered')).toMatchObject({ source: 'dispatch', work_revision: 1 });
  expect(h.ledger.workRevisionState(id)).toEqual({ required: 1, delivered: 1 });
}

describe('authenticated held correction supersession and protected admission', () => {
  it('only the consolidated correction reaches the first prompt through the enforced briefing gate', async () => {
    const h = boot();
    const { repo, review, armed, ready } = await armEnforcedReview(h);
    const pipeline = pipelineOn(h, { briefingReview: review });
    pipeline.enqueue({
      id: 'held-http', requestId: 'request-held', repoPath: repo.path, title: 'Refunds', briefing: BRIEFING,
      holdReason: 'review pending', by: 'hold-owner',
    });
    const a = pipeline.attachCorrection('held-http', HELD_A, { by: 'attacher' });
    await pipeline.whenIdle();
    const api = await serve(h, pipeline, review);
    const scheduled = vi.spyOn(pipeline, 'schedule');
    const before = h.ledger.getPipelineEntry('held-http')!;
    const forbidden = ['briefing.review-verdict', 'briefing.review-pushback', 'pipeline.held',
      'pipeline.hold-cleared', 'pipeline.claimed', 'pipeline.admitted', 'job.created'];
    const forbiddenBefore = h.ledger.listEventsAfter(0, { kinds: forbidden });
    const existingJobs = h.ledger.listJobs();
    const detail = await api('GET', '/api/pipeline/entries/held-http');
    expect(detail.status).toBe(200);
    const witnesses = detail.body['entry'] as PipelineEntryRecord;
    expect(witnesses).toMatchObject({ correctionVersion: pipelineCorrectionVersion(HELD_A), holdWitness: a.holdWitness });
    const request = {
      expected_correction_version: witnesses.correctionVersion, expected_hold_witness: witnesses.holdWitness,
      correction: HELD_B, by: 'operator',
    };
    const endpoint = '/api/pipeline/entries/held-http/correction/supersede';
    expect((await api('GET', '/api/pipeline/entries/held-http', undefined, null)).status).toBe(401);
    expect((await api('POST', endpoint, request, null)).status).toBe(401);
    expect(await api('POST', endpoint, { ...request, by: '' })).toMatchObject({ status: 400, body: { error: 'correction_invalid' } });
    expect(await api('POST', endpoint, { ...request, correction: { ...HELD_B, approval: null } }))
      .toMatchObject({ status: 400, body: { error: 'correction_invalid' } });
    expect(await api('POST', endpoint, { ...request, correction: { ...HELD_B, supersedes: ['original:missing'] } }))
      .toMatchObject({ status: 400, body: { error: 'correction_invalid' } });
    // State and both witnesses are checked before the replacement's content.
    expect(await api('POST', endpoint, {
      ...request, expected_hold_witness: 'stale-witness', correction: { ...HELD_B, supersedes: ['original:missing'] },
    })).toMatchObject({ status: 409, body: { error: 'pipeline_supersession_conflict' } });
    for (const stale of [
      pipelineCorrectionVersion({ ...HELD_A, approval: { ...HELD_A.approval, reference: 'different approval' } }),
      pipelineCorrectionVersion({ ...HELD_A, supersedes: ['original:Goal'] }),
    ]) {
      expect(await api('POST', endpoint, { ...request, expected_correction_version: stale }))
        .toMatchObject({ status: 409, body: { error: 'pipeline_supersession_conflict' } });
    }
    expect(h.ledger.getPipelineEntry('held-http')).toEqual(before);
    expect(h.ledger.pipelineCorrectionHistory('held-http')).toEqual([]);
    const accepted = await api('POST', endpoint, request);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({
      id: 'held-http', requestId: 'request-held', briefing: BRIEFING, briefingHash: before.briefingHash,
      holdReason: before.holdReason, holdWitness: before.holdWitness, correction: HELD_B,
      correctionVersion: pipelineCorrectionVersion(HELD_B), claim: null, jobId: null,
    });
    const acceptedEntry = h.ledger.getPipelineEntry('held-http');
    const acceptedEvents = h.ledger.listEventsAfter(0);
    expect(await api('POST', endpoint, request)).toMatchObject({ status: 409, body: { error: 'pipeline_supersession_conflict' } });
    expect(await api('POST', endpoint, { ...request, expected_correction_version: pipelineCorrectionVersion(HELD_B), correction: HELD_A }))
      .toMatchObject({ status: 409, body: { error: 'pipeline_supersession_conflict' } });
    expect(await api('POST', '/api/pipeline/entries/held-http/correction', HELD_A))
      .toMatchObject({ status: 409, body: { error: 'pipeline_correction_conflict' } });
    expect(h.ledger.getPipelineEntry('held-http')).toEqual(acceptedEntry);
    expect(h.ledger.listEventsAfter(0)).toEqual(acceptedEvents);
    const readback = await api('GET', '/api/pipeline/entries/held-http');
    expect(readback.body['correction_history']).toMatchObject([
      { version: pipelineCorrectionVersion(HELD_A), predecessorVersion: null, correction: HELD_A, by: 'attacher' },
      { version: pipelineCorrectionVersion(HELD_B), predecessorVersion: pipelineCorrectionVersion(HELD_A), correction: HELD_B, by: 'operator' },
    ]);
    const list = await api('GET', '/api/pipeline');
    expect(list.body['entries']).toMatchObject([{ id: 'held-http', correction: {
      bodySha256: sha256(HELD_B.body), bodyBytes: Buffer.byteLength(HELD_B.body), approval: HELD_B.approval,
    } }]);
    expect(JSON.stringify(list.body)).not.toContain(HELD_A.body);
    expect(JSON.stringify(list.body)).not.toContain(HELD_B.body);
    expect(h.ledger.listEventsAfter(0, { kinds: forbidden })).toEqual(forbiddenBefore);
    expect(h.ledger.listJobs()).toEqual(existingJobs);
    expect(scheduled).not.toHaveBeenCalled();
    expect(h.ledger.getJob('held-http')).toBeNull();
    expect(h.worktrees.listWorktrees()).toEqual([]);
    expect(h.prompts).toEqual([]);
    expect(h.ledger.listEventsAfter(0, { kinds: ['pipeline.enqueued'] }).find(
      (event) => (event.payload as Record<string, unknown>)['entry_id'] === 'held-http',
    )!.payload).toMatchObject({ by: 'hold-owner', hold: true });
    scheduled.mockRestore();

    // Separate ordinary release: the unchanged review still holds admission.
    expect((await api('POST', '/api/pipeline/entries/held-http/clear-hold', { reason: 'test release', by: 'hold-owner' })).status).toBe(200);
    await pipeline.whenIdle();
    expect(h.ledger.getPipelineEntry('held-http')).toMatchObject({ state: 'waiting', claim: null, jobId: null });
    expect(h.ledger.getPipelineEntry('held-http')!.deferReason).toContain('briefing_review_pending');
    expect(h.ledger.getJob('held-http')).toBeNull();
    expect(h.prompts).toEqual([]);
    ready(); // independent review result, not a side effect of supersession
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('held-http', 'job.delivered')).not.toBeNull());
    await pipeline.whenIdle();
    expect(h.ledger.getPipelineEntry('held-http')).toMatchObject({ state: 'admitted', jobId: 'held-http', briefing: BRIEFING });
    expect(h.ledger.latestJobEvent('held-http', 'briefing.review-dispatched')!.payload).toMatchObject({
      job_id: 'held-http', review_id: armed.reviewId, briefing_sha_256: armed.briefingSha256,
      round: armed.round, generation: armed.generation, tier: armed.tier, verdict: 'READY',
    });
    assertDeliveredB(h, 'held-http');
  });

  it('blocks a competing direct dispatch at the protected creation boundary during a live claim', async () => {
    const h = boot();
    const { repo, review, ready } = await armEnforcedReview(h);
    ready();
    let interleaved = 0;
    const pipeline = pipelineOn(h, {
      briefingReview: review,
      dispatch: {
        async dispatch(input) {
          interleaved += 1;
          expect(h.ledger.getPipelineEntry(input.jobId)).toMatchObject({ state: 'admitting', claim: { holder: 'silas-pipeline' } });
          expect(input.pipelineAdmission?.token).toEqual(expect.any(String));
          for (const correction of [undefined, HELD_A, HELD_B]) {
            const attempt = await api('POST', '/api/dispatch', {
              job_id: input.jobId, repo_path: repo.path, title: 'Refunds', briefing: BRIEFING,
              ...(correction === undefined ? {} : { correction }),
              // Even a guessed internal-looking field is not an HTTP capability.
              pipelineAdmission: { token: input.pipelineAdmission!.token },
            });
            expect(attempt.status).toBeGreaterThanOrEqual(400);
            expect(h.ledger.getJob(input.jobId)).toBeNull();
            expect(h.prompts).toEqual([]);
          }
          // Even the genuine capability cannot authorize the wrong correction
          // or a different full repository path with the same basename.
          await expect(h.dispatch.dispatch({ ...input, correction: HELD_A })).rejects.toThrow(/protected pipeline claim/u);
          await expect(h.dispatch.dispatch({ ...input, repoPath: join(h.dir, 'elsewhere', basename(repo.path)) }))
            .rejects.toThrow(/protected pipeline claim/u);
          expect(h.ledger.getJob(input.jobId)).toBeNull();
          return h.dispatch.dispatch(input);
        },
      },
    });
    attachAndSupersede(pipeline, repo.path, 'protected-race');
    await pipeline.whenIdle();
    const api = await serve(h, pipeline, review);
    pipeline.clearHold('protected-race', 'test release', { by: 'hold-owner' });
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('protected-race', 'job.delivered')).not.toBeNull());
    await pipeline.whenIdle();
    expect(interleaved).toBe(1);
    expect(h.ledger.getPipelineEntry('protected-race')).toMatchObject({ state: 'admitted', jobId: 'protected-race' });
    assertDeliveredB(h, 'protected-race');
  });

  it('retains B across a gate deferral and failed pre-job admission retry', async () => {
    const h = boot();
    const { repo, review, armed, ready } = await armEnforcedReview(h);
    const offers: unknown[] = [];
    const pipeline = pipelineOn(h, {
      briefingReview: review, retryBackoffMs: 60_000,
      dispatch: { async dispatch(input) {
        offers.push(input.correction);
        if (offers.length === 1) throw new Error('fixture failure before job creation');
        return h.dispatch.dispatch(input);
      } },
    });
    const effective = attachAndSupersede(pipeline, repo.path, 'protected-retry');
    pipeline.clearHold('protected-retry', 'test release');
    await pipeline.whenIdle();
    expect(h.ledger.getPipelineEntry('protected-retry')!.deferReason).toContain('briefing_review_pending');
    expect(offers).toEqual([]);
    expect(h.ledger.getJob('protected-retry')).toBeNull();
    ready();
    await pipeline.whenIdle();
    expect(h.ledger.getPipelineEntry('protected-retry')).toMatchObject({ state: 'waiting', failureCount: 1, correction: effective.correction });
    expect(h.ledger.getJob('protected-retry')).toBeNull();
    pipeline.schedule();
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('protected-retry', 'job.delivered')).not.toBeNull());
    await pipeline.whenIdle();
    expect(offers).toEqual([HELD_B, HELD_B]);
    expect(h.ledger.latestJobEvent('protected-retry', 'briefing.review-dispatched')!.payload)
      .toMatchObject({ review_id: armed.reviewId, briefing_sha_256: armed.briefingSha256, verdict: 'READY' });
    assertDeliveredB(h, 'protected-retry');
  });

  it('adopts only the proven B job after restart, without sending another prompt', async () => {
    const h = boot();
    const { repo, review, ready } = await armEnforcedReview(h);
    ready();
    const dying = pipelineOn(h, { briefingReview: review, dispatch: {
      async dispatch(input) {
        await (await h.dispatch.dispatch(input)).settled;
        return new Promise<never>(() => {});
      },
    } });
    attachAndSupersede(dying, repo.path, 'protected-crash');
    dying.clearHold('protected-crash', 'test release');
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('protected-crash', 'job.delivered')).not.toBeNull());
    dying.dispose();
    expect(h.ledger.getPipelineEntry('protected-crash')!.state).toBe('admitting');
    const reopened = new LedgerDb(h.dir);
    cleanup.dbs.push(reopened);
    const ledger = new LedgerApi(reopened.handle, { bus: h.bus });
    const restarted = new PipelineService({
      ledger, briefingReview: review,
      dispatch: { dispatch: async () => { throw new Error('an adopted job must never be dispatched again'); } },
      capacity: () => ({ capacity: 4, occupied: 0, queued: 0, available: 4 }),
    });
    cleanup.pipelines.push(restarted);
    expect(restarted.reconcileAtBoot()).toMatchObject({ examined: 1, adopted: 1, requeued: 0 });
    await restarted.whenIdle();
    expect(ledger.getPipelineEntry('protected-crash')).toMatchObject({ state: 'admitted', jobId: 'protected-crash' });
    assertDeliveredB(h, 'protected-crash');
  });

  it('preserves interrupted-startup recovery for a proven B job with no worker', async () => {
    const h = boot();
    const { repo, review, ready } = await armEnforcedReview(h);
    ready();
    vi.spyOn(h.worktrees, 'createJobWorktree').mockRejectedValueOnce(new Error('fixture worktree unavailable'));
    const pipeline = pipelineOn(h, { briefingReview: review });
    attachAndSupersede(pipeline, repo.path, 'protected-no-worker');
    pipeline.clearHold('protected-no-worker', 'test release');
    await vi.waitFor(() => expect(h.ledger.getPipelineEntry('protected-no-worker')!.state).toBe('admitted'));
    await pipeline.whenIdle();
    expect(h.ledger.getJobWithBriefing('protected-no-worker')).toMatchObject({
      status: 'blocked', briefing: BRIEFING, repo: basename(repo.path),
    });
    expect(h.ledger.jobHasWorkerStart('protected-no-worker')).toBe(false);
    expect(h.ledger.listJobAmendments('protected-no-worker')).toMatchObject([
      { version: 1, body: HELD_B.body, supersedes: HELD_B.supersedes, approval: HELD_B.approval },
    ]);
    expect(h.ledger.dispatchCarriedAmendmentIds('protected-no-worker').size).toBe(1);
    expect(h.prompts).toEqual([]);
    expect(h.ledger.latestJobEvent('protected-no-worker', 'job.delivered')).toBeNull();
  });

  it('refuses adoption without the protected proof and never repairs an already-sent prompt', async () => {
    const h = boot();
    const { repo, review, ready } = await armEnforcedReview(h);
    ready();
    const dying = pipelineOn(h, { briefingReview: review, dispatch: {
      async dispatch(input) {
        await (await h.dispatch.dispatch(input)).settled;
        return new Promise<never>(() => {});
      },
    } });
    attachAndSupersede(dying, repo.path, 'unproven-crash');
    dying.clearHold('unproven-crash', 'test release');
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('unproven-crash', 'job.delivered')).not.toBeNull());
    dying.dispose();
    // Simulate missing provenance after corruption: matching repo/briefing and
    // an actual B amendment are still not proof of protected admission.
    h.db.handle.prepare('DELETE FROM pipeline_protected_admissions WHERE entry_id = ?').run('unproven-crash');
    expect(() => h.ledger.markPipelineAdmitted({ id: 'unproven-crash', jobId: 'unproven-crash' })).toThrow(/lacks the protected claim/u);
    const restarted = pipelineOn(h, { briefingReview: review, retryBackoffMs: 60_000,
      dispatch: { dispatch: async () => { throw new Error('unproven job must not be re-dispatched'); } } });
    expect(restarted.reconcileAtBoot()).toMatchObject({ examined: 1, adopted: 0 });
    await restarted.whenIdle();
    expect(h.ledger.getPipelineEntry('unproven-crash')).toMatchObject({ state: 'admitting', jobId: null });
    expect(h.ledger.listEventsAfter(0, { kinds: ['pipeline.admitted'] })).toEqual([]);
    assertDeliveredB(h, 'unproven-crash');
  });

  it('releases at boot a protected claim that never created its job, then admits B under a fresh claim', async () => {
    const h = boot();
    const { repo, review, ready } = await armEnforcedReview(h);
    ready();
    let reached = 0;
    const dying = pipelineOn(h, { briefingReview: review, dispatch: {
      // The process dies after the claim and before any job row commits.
      dispatch: async () => { reached += 1; return new Promise<never>(() => {}); },
    } });
    attachAndSupersede(dying, repo.path, 'protected-no-job');
    dying.clearHold('protected-no-job', 'test release');
    await vi.waitFor(() => expect(reached).toBe(1));
    dying.dispose();
    expect(h.ledger.getPipelineEntry('protected-no-job')).toMatchObject({ state: 'admitting', claim: { holder: 'silas-pipeline' }, jobId: null });
    expect(h.ledger.getJob('protected-no-job')).toBeNull();
    const claimToken = (): unknown => (h.db.handle.prepare(
      'SELECT protected_claim_token FROM pipeline_entries WHERE id = ?',
    ).get('protected-no-job') as { protected_claim_token: unknown }).protected_claim_token;
    const staleToken = claimToken();
    expect(staleToken).toEqual(expect.any(String));
    const fresh: string[] = [];
    const restarted = pipelineOn(h, { briefingReview: review, dispatch: {
      async dispatch(input) {
        fresh.push(input.pipelineAdmission!.token);
        // The dead process's capability ended with its claim.
        await expect(h.dispatch.dispatch({ ...input, pipelineAdmission: { token: String(staleToken) } }))
          .rejects.toThrow(/protected pipeline claim/u);
        expect(h.ledger.getJob(input.jobId)).toBeNull();
        return h.dispatch.dispatch(input);
      },
    } });
    expect(restarted.reconcileAtBoot()).toMatchObject({ examined: 1, adopted: 0, requeued: 1 });
    await vi.waitFor(() => expect(h.ledger.latestJobEvent('protected-no-job', 'job.delivered')).not.toBeNull());
    await restarted.whenIdle();
    expect(h.ledger.listEventsAfter(0, { kinds: ['pipeline.reconciled'] }).map((event) => event.payload)).toMatchObject([
      { entry_id: 'protected-no-job', reason: 'admission recovery: no committed job for the claim' },
    ]);
    expect(h.ledger.listEventsAfter(0, { kinds: ['pipeline.claimed'] })).toHaveLength(2);
    expect(fresh).toHaveLength(1);
    expect(fresh[0]).not.toBe(staleToken);
    expect(claimToken()).toBe(fresh[0]);
    expect(h.db.handle.prepare('SELECT claim_token FROM pipeline_protected_admissions WHERE entry_id = ?').get('protected-no-job'))
      .toEqual({ claim_token: fresh[0] });
    expect(h.ledger.getPipelineEntry('protected-no-job')).toMatchObject({ state: 'admitted', jobId: 'protected-no-job', failureCount: 0 });
    assertDeliveredB(h, 'protected-no-job');
  });

  it('keeps the claim when a live dispatch fails after an unproven same-id job committed, and never dispatches again', async () => {
    const h = boot();
    const { repo, review, ready } = await armEnforcedReview(h);
    ready();
    let dispatched = 0;
    const pipeline = pipelineOn(h, { briefingReview: review, retryBackoffMs: 60_000, dispatch: {
      async dispatch(input) {
        dispatched += 1;
        await (await h.dispatch.dispatch(input)).settled;
        // Damaged provenance: the committed job no longer proves its protected admission.
        h.db.handle.prepare('DELETE FROM pipeline_protected_admissions WHERE entry_id = ?').run(input.jobId);
        throw new Error('fixture failure after the job committed');
      },
    } });
    attachAndSupersede(pipeline, repo.path, 'unproven-live');
    pipeline.clearHold('unproven-live', 'test release');
    await vi.waitFor(() => expect(dispatched).toBe(1));
    await pipeline.whenIdle();
    const kept = { state: 'admitting', claim: { holder: 'silas-pipeline' }, jobId: null, failureCount: 0 };
    expect(h.ledger.getPipelineEntry('unproven-live')).toMatchObject(kept);
    // A later pass meets the same claim as live recovery debt: still no adoption and no second dispatch.
    pipeline.schedule();
    await pipeline.whenIdle();
    expect(dispatched).toBe(1);
    expect(h.ledger.getPipelineEntry('unproven-live')).toMatchObject(kept);
    expect(h.ledger.listEventsAfter(0, {
      kinds: ['pipeline.admitted', 'pipeline.requeued', 'pipeline.failed', 'pipeline.reconciled'],
    })).toEqual([]);
    expect(h.ledger.listEventsAfter(0, { kinds: ['pipeline.claimed'] })).toHaveLength(1);
    assertDeliveredB(h, 'unproven-live');
  });

  it('preserves the ordinary direct-dispatch and adoption exception for entries never superseded', async () => {
    const h = boot();
    const { repo, review, ready } = await armEnforcedReview(h);
    ready();
    const pipeline = pipelineOn(h, { briefingReview: review, dispatch: {
      async dispatch(input) {
        const direct = await api('POST', '/api/dispatch', {
          job_id: input.jobId, repo_path: repo.path, title: 'Refunds', briefing: BRIEFING,
        });
        expect(direct.status).toBe(202);
        await vi.waitFor(() => expect(h.ledger.latestJobEvent(input.jobId, 'job.delivered')).not.toBeNull());
        throw new Error('pipeline lost the documented direct-dispatch race');
      },
    } });
    pipeline.enqueue({ id: 'ordinary-race', repoPath: repo.path, title: 'Refunds', briefing: BRIEFING, holdReason: 'held' });
    pipeline.attachCorrection('ordinary-race', HELD_A);
    await pipeline.whenIdle();
    const api = await serve(h, pipeline, review);
    pipeline.clearHold('ordinary-race', 'test release');
    await vi.waitFor(() => expect(h.ledger.getPipelineEntry('ordinary-race')!.state).toBe('admitted'));
    await pipeline.whenIdle();
    expect(h.ledger.listJobAmendments('ordinary-race')).toEqual([]);
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain(BRIEFING);
    expect(h.prompts[0]).not.toContain(HELD_A.body);
    expect(payloadOf(h, 'ordinary-race', 'job.delivered')['work_revision']).toBe(0);
  });
});
