import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SILAS_CONFIG, loadConfig } from '../src/config.js';
import { findBusyLanes } from '../src/dispatch/branch-idle.js';
import { PipelineService, type PipelineDispatchPort } from '../src/dispatch/pipeline.js';
import { createDispatchServer, type DispatchServer } from '../src/dispatch/server.js';
import { DispatchService, renderMinionBriefing } from '../src/dispatch/service.js';
import { computeSilasDigest } from '../src/dispatch/silas-driver.js';
import { renderFreshRevisionNote, renderRevisionContinuation } from '../src/dispatch/work-revision.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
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
  options: { readonly dispatch?: PipelineDispatchPort; readonly available?: () => number; readonly retryBackoffMs?: number } = {},
): PipelineService {
  const pipeline = new PipelineService({
    ledger: h.ledger,
    dispatch: options.dispatch ?? h.dispatch,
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

async function serve(h: Harness, pipeline: PipelineService) {
  writeFileSync(join(h.dir, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`, 'utf-8');
  const hook = createDispatchServer({
    config: loadConfig({ GRU_COMMAND_HOME: h.dir }, h.dir),
    dispatch: h.dispatch,
    wave: {} as never,
    ledger: h.ledger,
    pipeline,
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
