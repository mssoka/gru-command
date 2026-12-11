import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_SILAS_CONFIG, loadConfig } from '../src/config.js';
import { EventBus } from '../src/events/bus.js';
import { LedgerApi } from '../src/ledger/api.js';
import { LedgerDb } from '../src/ledger/db.js';
import { BRANCH_STATE_EVENT } from '../src/dispatch/github-poll.js';
import { DirectiveProgressService } from '../src/dispatch/directive-progress.js';
import { GITLAB_EVIDENCE_MAX_AGE_MS, GitLabSignalPoll } from '../src/dispatch/gitlab-poll.js';
import { createDispatchServer } from '../src/dispatch/server.js';
import { repoRemote } from '../src/dispatch/review-path.js';
import { ReviewInProgressError } from '../src/dispatch/perkins.js';
import { createSilasAutopilotOps } from '../src/dispatch/silas-autopilot-ops.js';
import { runSilasAutopilot, type SilasAutopilotOps } from '../src/dispatch/silas-autopilot.js';
import { computeSilasDigest } from '../src/dispatch/silas-driver.js';
import { GITLAB_MR_OBSERVED_EVENT, GITLAB_MR_READ_FAILED_EVENT } from '../src/review-inputs/ci-evidence.js';
import type { RetrySettlement } from '../src/runtime/pacing.js';
import type { AgentHandle } from '../src/runtime/types.js';
import { makeFixtureRepo, type FixtureRepo } from './helpers/fixture-repo.js';
import { InMemoryWorktreePort } from './helpers/in-memory-worktrees.js';
import { withNativeDirectiveFixture } from './helpers/directive-native-fixture.js';
import { nativeSeams } from './helpers/silas-native-seams.js';

const HOST = 'gitlab.example.test';
const PROJECT = 'acme/widget';
const MR_URL = `https://${HOST}/${PROJECT}/-/merge_requests/7`;
const GITHUB_URL = 'https://github.com/acme/widget/pull/9';
const JOB = 'gitlab-conflict';
const TOKEN = 'fixture-token';
const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.useRealTimers();
  while (cleanups.length > 0) cleanups.pop()?.();
});

async function fixture(registerMr = true) {
  const root = mkdtempSync(join(tmpdir(), 'gitlab-conflict-silas-'));
  const repo: FixtureRepo = makeFixtureRepo('gitlab-conflict-source');
  repo.git(['remote', 'add', 'origin', `https://${HOST}/${PROJECT}.git`]);
  const db = new LedgerDb(join(root, 'ledger'));
  cleanups.push(() => { db.close(); repo.cleanup(); rmSync(root, { recursive: true, force: true }); });
  const ledger = new LedgerApi(db.handle, { bus: new EventBus() });
  ledger.addJob({ id: JOB, repo: 'widget', title: 'fixture', briefing: 'implement the fixture' });
  ledger.setJobStatus(JOB, 'working');
  if (registerMr) ledger.setJobPr(JOB, MR_URL);
  const worktrees = new InMemoryWorktreePort(join(root, 'lanes'), ledger);
  const lane = await worktrees.createJobWorktree({ repoPath: repo.path, jobId: JOB });
  const head = lane.sha;
  let body: Record<string, unknown> = {};
  let status = 200;
  let beforeAnswer: (() => void) | null = null;
  const calls: { readonly url: string; readonly token: string | null }[] = [];
  const fetchDouble = (async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), token: headers.get('PRIVATE-TOKEN') });
    const responseBody = JSON.stringify(body);
    const responseStatus = status;
    beforeAnswer?.();
    return new Response(responseBody, { status: responseStatus });
  }) as typeof fetch;
  const baseBody = (): Record<string, unknown> => ({
    iid: 7, state: 'opened', sha: head, web_url: MR_URL,
    head_pipeline: { id: 10, sha: head, status: 'running', source: 'push', web_url: null },
    detailed_merge_status: 'conflict', has_conflicts: true,
    source_branch: lane.branch, source_project_id: 123, target_project_id: 123,
  });
  const poll = new GitLabSignalPoll({
    ledger, resolveRemote: repoRemote,
    deps: { fetch: fetchDouble, env: { GITLAB_TOKEN: TOKEN } }, now: Date.now,
  });
  const read = async (overrides: Record<string, unknown> = {}, httpStatus = 200) => {
    body = { ...baseBody(), ...overrides }; status = httpStatus;
    return poll.pollOnce();
  };
  const digest = () => computeSilasDigest({
    ledger, worktrees, blockersForRound: async () => ({ blockers: [], note: null }),
    config: DEFAULT_SILAS_CONFIG, trigger: 'sweep', now: Date.now,
  });
  const prompts: string[] = [];
  const rawHandle: AgentHandle = {
    id: 'fixture-minion', role: 'minion', sessionFile: null,
    capabilities: { streaming: true, steer: 'native', resume: 'file', images: false, thinking: false, thinkingLevelControl: false, followUp: false },
    async prompt(text) { prompts.push(text); },
    async steer() {}, async followUp() {}, subscribe: () => () => {},
    health: () => ({ state: 'idle', lastActivity: null, sessionFile: null }), async dispose() {},
  };
  const handle = withNativeDirectiveFixture(rawHandle, join(root, 'session', 'minion.jsonl'),
    (state) => { if (ledger.getAgent(rawHandle.id) !== null) ledger.setAgentState(rawHandle.id, state); },
    () => head, lane.path);
  ledger.registerAgent({ id: handle.id, role: 'minion', jobId: JOB, sessionFile: handle.sessionFile });
  ledger.setAgentState(handle.id, 'idle');
  const registry = { getHandle: () => handle, spawn: async () => handle, disposeHandle: async (target: AgentHandle) => { await target.dispose(); } };
  const wave = { assertWriterAdmissible: () => {}, clearLaneForWriter: async () => {}, requestReview: async () => { throw new Error('not used'); } };
  let retryHook: () => Promise<RetrySettlement> = async () => 'none';
  const retrySettlement = () => retryHook();
  const ops = createSilasAutopilotOps({
    ...nativeSeams, ledger, wave, registry, worktrees, retrySettlement,
    dispatch: { recordPr: () => ({ prUrl: null }) }, gh: { listPullsForHead: async () => [] }, resolveRemote: () => null,
  });
  return { root, repo, ledger, worktrees, lane, head, read, digest, ops, prompts, calls, registry, wave, retrySettlement,
    beforeAnswer: (hook: (() => void) | null) => { beforeAnswer = hook; },
    onRetry: (hook: () => Promise<RetrySettlement>) => { retryHook = hook; } };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
const mode = (ruleMode: 'enforce' | 'off' | 'dry-run' = 'enforce') => ({
  enabled: true, defaultMode: 'off' as const, rules: { 'pr-conflict-rebase': ruleMode },
});
const run = (h: Fixture, digest: Awaited<ReturnType<Fixture['digest']>>, ops: SilasAutopilotOps = h.ops, ruleMode: 'enforce' | 'off' | 'dry-run' = 'enforce') =>
  runSilasAutopilot({ ledger: h.ledger, digest, ops, config: mode(ruleMode) });
const sent = (h: Fixture) => h.ledger.latestJobEvent(JOB, 'silas.directive-sent');
const intents = (h: Fixture) => h.ledger.listPendingDirectives({ jobId: JOB });

function githubCursor(head: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { repo: 'acme/widget', branch: 'gru/gitlab-conflict', sha: head, merged: false, pr_open: true,
    mergeable_state: 'dirty', pr_number: 9, pr_url: GITHUB_URL, ...overrides };
}

async function modeledServer(h: Fixture) {
  writeFileSync(join(h.root, 'config.toml'), `[auth]\ntoken = "${TOKEN}"\n[server]\nhost = "127.0.0.1"\nport = 0\n`);
  const config = loadConfig({ GRU_COMMAND_HOME: h.root }, h.root);
  const app = createDispatchServer({
    config, ledger: h.ledger, dispatch: {} as never, wave: h.wave as never, pendingProducerBlockers: () => [],
    retrySettlement: h.retrySettlement,
    silasOps: { registry: h.registry, worktrees: h.worktrees, notifications: {} as never },
  });
  const server = createServer((req, res) => {
    if (!app.requestHook(req, res, new URL(req.url ?? '/', 'http://localhost').pathname)) { res.writeHead(404); res.end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    post: async (body: Record<string, unknown>) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/silas/directive`, {
        method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
    get: async (requestId: string) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/silas/directives/${encodeURIComponent(requestId)}`,
        { headers: { authorization: `Bearer ${TOKEN}` } });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

const ask = (head: string, requestId: string) => ({
  job_id: JOB, directive: 'Merge the base into the task branch; preserve both sides and record input SHAs.',
  rule_id: 'pr-conflict-rebase', blocker_fingerprint: `pr-conflict:${head}`, conflict_pr_url: MR_URL, request_id: requestId,
});

describe('GitLab conflict evidence through the Silas seams', () => {
  it('records blocker → exact conflict → blocker on one head despite unchanged coarse mergeability', async () => {
    const h = await fixture();
    for (const [status, conflicts, expected] of [
      ['checking', false, 0], ['conflict', true, 1], ['ci_still_running', false, 0],
      ['conflict', true, 1], ['conflict', false, 0], ['conflict', true, 1], ['conflict', undefined, 0],
      ['conflict', true, 1], ['checking', true, 0], ['conflict', true, 1], ['conflict', 'true', 0],
      ['conflict', true, 1],
    ] as const) {
      const result = await h.read({ detailed_merge_status: status, has_conflicts: conflicts });
      expect(result.observed, `${status}/${String(conflicts)}`).toBe(1);
      expect(h.ledger.latestJobEvent(JOB, GITLAB_MR_OBSERVED_EVENT)?.payload).toMatchObject({ mergeable: 'not-clean' });
      expect((await h.digest()).conflictingPrs, `${status}/${String(conflicts)}`).toHaveLength(expected);
    }
    expect(h.calls.every((call) => call.token === TOKEN && call.url === `https://${HOST}/api/v4/projects/acme%2Fwidget/merge_requests/7`)).toBe(true);
  });

  it('poll records every lane provenance loss and recovery with head, pipeline and conflict fixed', async () => {
    const h = await fixture();
    expect((await h.read()).observed).toBe(1);
    const failures: readonly Record<string, unknown>[] = [
      { source_project_id: undefined, target_project_id: undefined },
      { source_project_id: null, target_project_id: null },
      { source_project_id: '123', target_project_id: '123' },
      { source_project_id: 0, target_project_id: 0 },
      { source_project_id: Number.MAX_SAFE_INTEGER + 1, target_project_id: Number.MAX_SAFE_INTEGER + 1 },
      { source_project_id: 123, target_project_id: null },
      { source_project_id: 124, target_project_id: 123 },
      { source_branch: 'gru/same-name-from-another-lane' },
      { source_branch: null },
    ];
    for (const invalid of failures) {
      expect((await h.digest()).conflictingPrs).toHaveLength(1);
      const loss = await h.read(invalid);
      expect(loss.observed, JSON.stringify(invalid)).toBe(1);
      expect((await h.digest()).conflictingPrs, JSON.stringify(invalid)).toEqual([]);
      expect((await h.read()).observed, JSON.stringify(invalid)).toBe(1);
      expect((await h.digest()).conflictingPrs).toHaveLength(1);
    }
  });

  it('withholds legacy, mismatched, failed, closed, unknown and expired newest evidence without looking backward', async () => {
    const h = await fixture();
    h.ledger.appendCustomEvent({ kind: GITLAB_MR_OBSERVED_EVENT, jobId: JOB, payload: {
      host: HOST, project: PROJECT, mr_iid: 7, state: 'opened', head_sha: h.head, head_pipeline: null, mergeable: 'not-clean',
    } });
    expect((await h.digest()).conflictingPrs).toEqual([]);
    const invalid: readonly Record<string, unknown>[] = [
      { iid: 8 }, { web_url: `https://${HOST}/${PROJECT}/-/merge_requests/8` },
      { web_url: `https://${HOST}/acme/other/-/merge_requests/7` },
      { web_url: `http://${HOST}/${PROJECT}/-/merge_requests/7` },
      { web_url: `https://user@${HOST}/${PROJECT}/-/merge_requests/7` },
      { web_url: 'https://gitlab.other.test/acme/widget/-/merge_requests/7' },
      { state: 'closed' }, { detailed_merge_status: 'checking', has_conflicts: true }, { sha: '' }, { sha: ` ${h.head} ` },
    ];
    for (const fields of invalid) {
      await h.read(); expect((await h.digest()).conflictingPrs).toHaveLength(1);
      await h.read(fields); expect((await h.digest()).conflictingPrs, JSON.stringify(fields)).toEqual([]);
    }
    await h.read();
    await h.read({}, 503);
    expect(h.ledger.latestJobEvent(JOB, GITLAB_MR_READ_FAILED_EVENT)).not.toBeNull();
    expect((await h.digest()).conflictingPrs).toEqual([]);
    await h.read();
    const future = Date.now() + GITLAB_EVIDENCE_MAX_AGE_MS + 1;
    const expired = await computeSilasDigest({ ledger: h.ledger, worktrees: h.worktrees,
      blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep', now: () => future });
    expect(expired.conflictingPrs).toEqual([]);
    h.ledger.setJobPr(JOB, 'https://git.example.test/acme/widget/-/merge_requests/7');
    expect((await h.digest()).conflictingPrs).toEqual([]);
  });

  it('records exact malformed state/head losses and valid recoveries without changing the CI tuple', async () => {
    const h = await fixture();
    for (const invalid of [{ sha: ` ${h.head} ` }, { sha: 'not-a-valid-sha' }, { state: 'opened\n' }, { state: ' opened ' }]) {
      await h.read();
      expect((await h.digest()).conflictingPrs).toHaveLength(1);
      expect((await h.read(invalid)).observed).toBe(1);
      expect((await h.digest()).conflictingPrs, JSON.stringify(invalid)).toEqual([]);
      expect((await h.read()).observed, `recovery ${JSON.stringify(invalid)}`).toBe(1);
      expect((await h.digest()).conflictingPrs).toHaveLength(1);
    }
  });

  it('a response for another MR stays unproved after relinking until a fresh matched request', async () => {
    const h = await fixture();
    const mr8 = `https://${HOST}/${PROJECT}/-/merge_requests/8`;
    await h.read({ iid: 8, web_url: mr8 });
    expect((await h.digest()).conflictingPrs).toEqual([]);
    h.ledger.setJobPr(JOB, mr8);
    expect((await h.digest()).conflictingPrs).toEqual([]);
    expect((await h.read({ iid: 8, web_url: mr8 })).observed).toBe(1);
    expect((await h.digest()).conflictingPrs).toMatchObject([{ prNumber: 8, headSha: h.head }]);
  });

  it('a later completing clean or failed poll supersedes an interleaved conflict observation', async () => {
    for (const outcome of ['clean', 'failed'] as const) {
      const h = await fixture();
      await h.read();
      const conflict = h.ledger.latestJobEvent(JOB, GITLAB_MR_OBSERVED_EVENT)!;
      if (outcome === 'clean') await h.read({ detailed_merge_status: 'mergeable', has_conflicts: false });
      else await h.read({}, 503);
      h.beforeAnswer(() => h.ledger.appendCustomEvent({ kind: GITLAB_MR_OBSERVED_EVENT, jobId: JOB, payload: conflict.payload }));
      const result = outcome === 'clean'
        ? await h.read({ detailed_merge_status: 'mergeable', has_conflicts: false })
        : await h.read({}, 503);
      h.beforeAnswer(null);
      if (outcome === 'clean') expect(result.observed).toBe(1);
      const newestConflict = h.ledger.latestJobEvent(JOB, GITLAB_MR_OBSERVED_EVENT)!;
      if (outcome === 'failed') expect(h.ledger.latestJobEvent(JOB, GITLAB_MR_READ_FAILED_EVENT)!.seq).toBeGreaterThan(newestConflict.seq);
      expect((await h.digest()).conflictingPrs, outcome).toEqual([]);
    }
  });

  it('withholds a fresh cursor after the actual lane origin is lost even when polling skips it', async () => {
    const h = await fixture(); await h.read();
    expect((await h.digest()).conflictingPrs).toHaveLength(1);
    h.repo.git(['remote', 'remove', 'origin']);
    expect((await h.read()).reads).toBe(0);
    expect((await h.digest()).conflictingPrs).toEqual([]);
  });

  it('requires the active implementing worktree and its exact nonempty branch', async () => {
    const h = await fixture(); await h.read();
    expect((await h.digest()).conflictingPrs).toHaveLength(1);
    for (const changes of [{ status: 'paused' as const }, { status: 'swept' as const }, { branch: null }, { branch: 'gru/wrong' }]) {
      const worktrees = { listWorktrees: () => [{ ...h.lane, ...changes }] };
      const digest = await computeSilasDigest({ ledger: h.ledger, worktrees, blockersForRound: async () => ({ blockers: [], note: null }),
        config: DEFAULT_SILAS_CONFIG, trigger: 'sweep' });
      expect(digest.conflictingPrs, JSON.stringify(changes)).toEqual([]);
    }
    const noLane = await computeSilasDigest({ ledger: h.ledger, worktrees: { listWorktrees: () => [] },
      blockersForRound: async () => ({ blockers: [], note: null }), config: DEFAULT_SILAS_CONFIG, trigger: 'sweep' });
    expect(noLane.conflictingPrs).toEqual([]);
  });

  it('selects only the registered provider in mixed histories and never produces duplicate rows', async () => {
    const h = await fixture();
    h.ledger.appendCustomEvent({ kind: BRANCH_STATE_EVENT, jobId: JOB, payload: githubCursor(h.head) });
    expect((await h.digest()).conflictingPrs).toEqual([]);
    await h.read();
    let rows = (await h.digest()).conflictingPrs;
    expect(rows).toHaveLength(1); expect(rows[0]).toMatchObject({ prUrl: MR_URL, prNumber: 7, headSha: h.head });
    h.ledger.appendCustomEvent({ kind: BRANCH_STATE_EVENT, jobId: JOB, payload: githubCursor('b'.repeat(40)) });
    rows = (await h.digest()).conflictingPrs;
    expect(rows).toHaveLength(1); expect(rows[0]?.headSha).toBe(h.head);

    const other = await fixture();
    await other.read();
    other.ledger.setJobPr(JOB, GITHUB_URL);
    expect((await other.digest()).conflictingPrs).toEqual([]);
    other.ledger.appendCustomEvent({ kind: BRANCH_STATE_EVENT, jobId: JOB, payload: githubCursor(other.head) });
    expect((await other.digest()).conflictingPrs).toMatchObject([{ prUrl: GITHUB_URL, headSha: other.head }]);
    // A newer non-conflict GitLab record cannot suppress a GitHub dirty cursor.
    other.ledger.appendCustomEvent({ kind: GITLAB_MR_READ_FAILED_EVENT, jobId: JOB, payload: { error_kind: 'other' } });
    expect((await other.digest()).conflictingPrs).toMatchObject([{ prUrl: GITHUB_URL, headSha: other.head }]);
  });

  it('preserves GitHub suffix and unlinked dirty-cursor admission and retirement despite GitLab history', async () => {
    const linked = await fixture(); await linked.read();
    linked.ledger.setJobPr(JOB, `${GITHUB_URL}?diff=split#files`);
    expect((await linked.digest()).conflictingPrs).toEqual([]);
    linked.ledger.appendCustomEvent({ kind: BRANCH_STATE_EVENT, jobId: JOB, payload: githubCursor(linked.head) });
    const offered = await linked.digest();
    expect(offered.conflictingPrs).toMatchObject([{ prUrl: GITHUB_URL, headSha: linked.head }]);
    expect((await run(linked, offered)).enforced).toBe(1);
    await linked.ops.drain();
    expect(sent(linked)?.payload).toMatchObject({ blocker_fingerprint: `pr-conflict:${linked.head}` });
    expect((await linked.digest()).conflictingPrs).toEqual([]);

    const unlinked = await fixture(false);
    unlinked.ledger.appendCustomEvent({ kind: GITLAB_MR_READ_FAILED_EVENT, jobId: JOB, payload: { error_kind: 'other' } });
    expect((await unlinked.digest()).conflictingPrs).toEqual([]);
    unlinked.ledger.appendCustomEvent({ kind: BRANCH_STATE_EVENT, jobId: JOB, payload: githubCursor(unlinked.head) });
    expect((await unlinked.digest()).conflictingPrs).toMatchObject([{ headSha: unlinked.head }]);
    unlinked.ledger.appendCustomEvent({ kind: 'silas.directive-sent', jobId: JOB, payload: { blocker_fingerprint: `pr-conflict:${unlinked.head}` } });
    expect((await unlinked.digest()).conflictingPrs).toEqual([]);
  });

  it('renders only the canonical verified MR identity, not harmless registration display suffixes', async () => {
    const h = await fixture();
    h.ledger.setJobPr(JOB, `${MR_URL}?display=compact#notes`);
    await h.read();
    const digest = await h.digest();
    expect(digest.conflictingPrs).toMatchObject([{ prUrl: MR_URL }]);
    expect((await run(h, digest)).enforced).toBe(1);
    await h.ops.drain();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain(MR_URL);
    expect(h.prompts[0]).not.toContain('display=compact');
    expect(h.prompts[0]).not.toContain('#notes');
  });

  it('anchors and retires a continuous episode across over 100 advancing refreshes, unknowns, and a clean interval', async () => {
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T00:00:00.000Z'));
    const h = await fixture();
    // An older receipt and an unrelated later fingerprint do not retire this episode.
    h.ledger.appendCustomEvent({ kind: 'silas.directive-sent', jobId: JOB, payload: { blocker_fingerprint: `pr-conflict:${h.head}` } });
    await h.read();
    const first = h.ledger.latestJobEvent(JOB, GITLAB_MR_OBSERVED_EVENT)!;
    h.ledger.appendCustomEvent({ kind: 'silas.directive-sent', jobId: JOB, payload: { blocker_fingerprint: 'pr-conflict:other' } });
    await h.read({}, 503); expect((await h.digest()).conflictingPrs).toEqual([]);
    await h.read({ source_project_id: null }); expect((await h.digest()).conflictingPrs).toEqual([]);
    await h.read(); expect((await h.digest()).conflictingPrs[0]?.firstSeenAt).toBe(first.ts);
    for (let i = 0; i < 270; i += 1) {
      vi.setSystemTime(Date.now() + 1000);
      const pipeline = { id: 100 + i, sha: h.head, status: i % 2 ? 'running' : 'pending', source: 'push', web_url: null };
      expect((await h.read({ head_pipeline: pipeline })).observed).toBe(1);
    }
    const before = await h.digest();
    expect(before.conflictingPrs).toMatchObject([{ headSha: h.head, firstSeenAt: first.ts }]);
    expect((await run(h, before)).enforced).toBe(1);
    await h.ops.drain();
    expect(sent(h)?.payload).toMatchObject({ blocker_fingerprint: `pr-conflict:${h.head}`, rule_id: 'pr-conflict-rebase' });
    for (let i = 0; i < 130; i += 1) {
      vi.setSystemTime(Date.now() + 1000);
      expect((await h.read({ head_pipeline: { id: 1000 + i, sha: h.head, status: 'running' } })).observed).toBe(1);
    }
    expect((await h.digest()).conflictingPrs).toEqual([]);
    await h.read({}, 503); expect((await h.digest()).conflictingPrs).toEqual([]);
    await h.read({ detailed_merge_status: 'checking', has_conflicts: true }); expect((await h.digest()).conflictingPrs).toEqual([]);
    await h.read({ source_project_id: 999 }); expect((await h.digest()).conflictingPrs).toEqual([]);
    await h.read({ state: 'closed' }); expect((await h.digest()).conflictingPrs).toEqual([]);
    await h.read(); expect((await h.digest()).conflictingPrs).toEqual([]);
    vi.setSystemTime(Date.now() + GITLAB_EVIDENCE_MAX_AGE_MS + 1);
    expect((await h.digest()).conflictingPrs).toEqual([]);
    expect((await h.read()).observed).toBe(1); // the poll refreshes the expired proof
    expect((await h.digest()).conflictingPrs).toEqual([]); // reopening/age did not erase admission
    vi.setSystemTime(Date.now() + 1000);
    await h.read({ detailed_merge_status: 'mergeable', has_conflicts: false });
    vi.setSystemTime(Date.now() + 1000);
    await h.read();
    const restarted = h.ledger.latestJobEvent(JOB, GITLAB_MR_OBSERVED_EVENT)!;
    expect((await h.digest()).conflictingPrs).toMatchObject([{ headSha: h.head, firstSeenAt: restarted.ts }]);
    vi.setSystemTime(Date.now() + 1000);
    const nextHead = 'b'.repeat(40);
    await h.read({ sha: nextHead, head_pipeline: { id: 2000, sha: nextHead, status: 'pending' } });
    const moved = h.ledger.latestJobEvent(JOB, GITLAB_MR_OBSERVED_EVENT)!;
    expect((await h.digest()).conflictingPrs).toMatchObject([{ headSha: nextHead, firstSeenAt: moved.ts }]);
  });

  it('any matched read of another head ends the episode, so A → B → A conflict starts a new one', async () => {
    const other = 'b'.repeat(40);
    for (const between of [{ detailed_merge_status: 'mergeable', has_conflicts: false }, { detailed_merge_status: 'checking', has_conflicts: false }]) {
      const h = await fixture();
      await h.read();
      const firstA = h.ledger.latestJobEvent(JOB, GITLAB_MR_OBSERVED_EVENT)!;
      h.ledger.appendCustomEvent({ kind: 'silas.directive-sent', jobId: JOB, payload: { blocker_fingerprint: `pr-conflict:${h.head}`,
        conflict_pr_url: MR_URL, conflict_episode_start_seq: String(firstA.seq) } });
      expect((await h.digest()).conflictingPrs).toEqual([]); // the first A episode is directed
      await h.read({ ...between, sha: other, head_pipeline: { id: 50, sha: other, status: 'running' } });
      await h.read();
      const againA = h.ledger.latestJobEvent(JOB, GITLAB_MR_OBSERVED_EVENT)!;
      expect((await h.digest()).conflictingPrs, JSON.stringify(between))
        .toMatchObject([{ headSha: h.head, firstSeenAt: againA.ts, gitlabEpisodeStartSeq: againA.seq }]);
    }
  });

  it('connected authenticated poll → digest → production writer emits the exact-head receipt, while a blocker creates no intent', async () => {
    const h = await fixture();
    await h.read({ detailed_merge_status: 'checking', has_conflicts: false });
    expect((await run(h, await h.digest())).enforced).toBe(0);
    expect(intents(h)).toEqual([]); expect(h.prompts).toEqual([]);
    await h.read();
    const digest = await h.digest();
    expect(digest.conflictingPrs).toMatchObject([{ jobId: JOB, prUrl: MR_URL, branch: h.lane.branch, prNumber: 7, headSha: h.head }]);
    const result = await run(h, digest);
    expect(result.enforced).toBe(1); expect(result.failures).toBe(0);
    await h.ops.drain();
    expect(h.prompts).toHaveLength(1);
    expect(h.prompts[0]).toContain('actual input SHAs');
    expect(h.prompts[0]).toContain('never rebase, reset or');
    expect(h.prompts[0]).toContain('Do not change the agreed scope or merge the PR.');
    expect(sent(h)?.payload).toMatchObject({ rule_id: 'pr-conflict-rebase', source: 'silas-autopilot', blocker_fingerprint: `pr-conflict:${h.head}` });
    expect(intents(h)[0]?.state).toBe('settled');
  });

  it('production deterministic writer refuses an offer overtaken after planning by clean, different-head or different-MR evidence', async () => {
    for (const change of ['clean', 'head', 'mr'] as const) {
      const h = await fixture(); await h.read(); const published = await h.digest();
      let boundaryCalled = false;
      const ops: SilasAutopilotOps = { ...h.ops, sendDirective: async (input) => {
        boundaryCalled = true;
        if (change === 'clean') await h.read({ detailed_merge_status: 'mergeable', has_conflicts: false });
        else if (change === 'head') await h.read({ sha: 'b'.repeat(40), head_pipeline: { id: 99, sha: 'b'.repeat(40), status: 'running' } });
        else {
          h.ledger.setJobPr(JOB, `https://${HOST}/${PROJECT}/-/merge_requests/8`);
          await h.read({ iid: 8, web_url: `https://${HOST}/${PROJECT}/-/merge_requests/8` });
          expect((await h.digest()).conflictingPrs).toMatchObject([{ prNumber: 8, headSha: h.head }]);
        }
        await h.ops.sendDirective(input);
      } };
      const result = await run(h, published, ops);
      expect(boundaryCalled, change).toBe(true); expect(result.failures, change).toBe(1);
      expect(intents(h), change).toEqual([]); expect(h.prompts, change).toEqual([]); expect(sent(h), change).toBeNull();
    }
  });

  it('modeled tagged HTTP ask refuses stale head, changed MR and wrong fingerprint before intent; stored replay still reads back', async () => {
    const h = await fixture(); await h.read(); const published = await h.digest();
    expect(published.conflictingPrs).toHaveLength(1);
    const server = await modeledServer(h);
    try {
      // Each refusal names its cause: stale evidence says which fact moved.
      await h.read({ detailed_merge_status: 'mergeable', has_conflicts: false });
      const staleClean = await server.post(ask(h.head, 'stale-clean'));
      expect(staleClean).toMatchObject({ status: 409, body: { error: 'conflict_offer_stale' } });
      expect(staleClean.body['detail']).toContain(`the newest GitLab read of ${MR_URL} proves the MR has no conflict`);
      await h.read({ detailed_merge_status: 'checking', has_conflicts: false });
      expect((await server.post(ask(h.head, 'stale-unproved'))).body['detail']).toContain('proves neither a conflict nor a clean merge');
      await h.read({}, 503);
      expect((await server.post(ask(h.head, 'stale-failed'))).body['detail']).toContain(`the newest GitLab read of ${MR_URL} failed`);
      await h.read(); await h.read({ sha: 'b'.repeat(40), head_pipeline: { id: 77, sha: 'b'.repeat(40), status: 'running' } });
      const staleHead = await server.post(ask(h.head, 'stale-head'));
      expect(staleHead).toMatchObject({ status: 409, body: { error: 'conflict_offer_stale' } });
      expect(staleHead.body['detail']).toContain(`the MR head is now ${'b'.repeat(12)}`);
      await h.read();
      // A malformed ask is the caller's to fix: 400, with the expected shape.
      const wrongFingerprint = await server.post({ ...ask(h.head, 'wrong-fingerprint'), blocker_fingerprint: 'pr-conflict:wrong' });
      expect(wrongFingerprint).toMatchObject({ status: 400, body: { error: 'bad_request' } });
      expect(wrongFingerprint.body['detail']).toContain('blocker_fingerprint must be "pr-conflict:<head sha>"');
      const missingLink = await server.post({ ...ask(h.head, 'missing-link'), conflict_pr_url: undefined });
      expect(missingLink).toMatchObject({ status: 400, body: { error: 'bad_request' } });
      expect(missingLink.body['detail']).toContain('conflict_pr_url is required');
      h.ledger.setJobPr(JOB, 'https://gitlab.example.test/acme/widget/-/merge_requests/8');
      await h.read({ iid: 8, web_url: `https://${HOST}/${PROJECT}/-/merge_requests/8` });
      expect((await h.digest()).conflictingPrs).toMatchObject([{ prNumber: 8, headSha: h.head }]);
      const otherMr = await server.post(ask(h.head, 'other-mr'));
      expect(otherMr).toMatchObject({ status: 409, body: { error: 'conflict_offer_stale' } });
      expect(otherMr.body['detail']).toContain(`is registered to https://${HOST}/${PROJECT}/-/merge_requests/8`);
      expect(intents(h)).toEqual([]); expect(h.prompts).toEqual([]); expect(sent(h)).toBeNull();
      // Existing request-id readback is not re-proved as a new offer.
      const old = ask(h.head, 'stored');
      const record = h.ledger.beginDirectiveIntent({ jobId: JOB, requestId: 'stored', directive: old.directive,
        blockerFingerprint: old.blocker_fingerprint, holder: 'silas-ops', sourceContext: { ruleId: 'pr-conflict-rebase' } }).record;
      h.ledger.failDirective({ requestId: record.requestId, reason: 'fixture no-effect' });
      const replay = await server.post(old);
      expect(replay.status).toBe(200); expect(replay.body).toMatchObject({ request_id: 'stored', replay: true });
      expect(h.prompts).toEqual([]); expect(sent(h)).toBeNull();
    } finally { await server.close(); }
  });

  it('modeled tagged HTTP ask accepts a current GitLab offer and admits the exact-head directive', async () => {
    const h = await fixture(); await h.read();
    const server = await modeledServer(h);
    try {
      const result = await server.post(ask(h.head, 'valid-modeled'));
      expect(result.status).toBe(202);
      await vi.waitFor(() => expect(h.ledger.getDirective('valid-modeled')?.state).toBe('settled'), { timeout: 10_000 });
      expect(h.prompts).toHaveLength(1);
      expect(sent(h)?.payload).toMatchObject({ rule_id: 'pr-conflict-rebase', blocker_fingerprint: `pr-conflict:${h.head}` });
    } finally { await server.close(); }
  });

  it('preserves native review, live writer and rebrief admission fences for both GitLab writers', async () => {
    for (const guard of ['review', 'directive', 'rebrief'] as const) {
      const h = await fixture(); await h.read();
      if (guard === 'review') vi.spyOn(h.wave, 'assertWriterAdmissible').mockImplementation(() => { throw new ReviewInProgressError(JOB, ['fixture-round']); });
      if (guard === 'directive') h.ledger.beginDirectiveIntent({ jobId: JOB, requestId: 'existing-writer', directive: 'existing writer', holder: 'owner' });
      if (guard === 'rebrief') h.ledger.beginPendingRebrief({ jobId: JOB, note: 'existing rebrief', briefing: 'fixture' });
      await expect(h.ops.sendDirective({ jobId: JOB, ruleId: 'pr-conflict-rebase', directive: 'x',
        blockerFingerprint: `pr-conflict:${h.head}`, conflictPrUrl: MR_URL })).rejects.toThrow();
      const server = await modeledServer(h);
      try {
        const refused = await server.post(ask(h.head, `guard-${guard}`));
        expect(refused.status, guard).toBe(409);
        // The live writer is named, exactly as the ledger names it for a GitHub ask.
        if (guard === 'directive') {
          expect(refused.body).toMatchObject({ error: 'ambiguous_repeat' });
          expect(refused.body['detail']).toContain('is already live (request existing-writer, state dispatching)');
        }
        if (guard === 'rebrief') expect(refused.body).toMatchObject({ error: 'lane_fenced', detail: 'a re-brief request is unresolved on this lane' });
        if (guard === 'review') expect(refused.body).toMatchObject({ error: 'review_in_progress' });
      } finally { await server.close(); }
      expect(h.ledger.getDirective(`guard-${guard}`)).toBeNull();
      expect(h.prompts, guard).toEqual([]); expect(sent(h), guard).toBeNull();
    }
  });

  it('rechecks accepted GitLab identity and holds after writer clearance for both real writers', async () => {
    for (const writer of ['deterministic', 'modeled'] as const) {
      for (const change of ['unchanged', 'unproved', 'failed', 'clean', 'clean-behind-approval', 'clean-then-unproved', 'head', 'mr', 'hold'] as const) {
        const h = await fixture(); await h.read();
        const offered = (await h.digest()).conflictingPrs[0]!;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let entered = false;
        vi.spyOn(h.wave, 'clearLaneForWriter').mockImplementation(async () => { entered = true; await gate; });
        const server = writer === 'modeled' ? await modeledServer(h) : null;
        try {
          if (server === null) {
            await h.ops.sendDirective({ jobId: JOB, ruleId: 'pr-conflict-rebase', directive: 'Integrate the base.',
              blockerFingerprint: `pr-conflict:${h.head}`, conflictPrUrl: MR_URL });
          } else {
            expect((await server.post(ask(h.head, 'queued-modeled'))).status).toBe(202);
          }
          await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
          const request = intents(h)[0]!;
          expect(JSON.parse(request.payload)).toMatchObject({ blocker_fingerprint: `pr-conflict:${h.head}`,
            gitlab_conflict: { prUrl: MR_URL, episodeStartSeq: offered.gitlabEpisodeStartSeq } });
          expect(h.prompts).toEqual([]); expect(sent(h)).toBeNull();
          // GitLab rechecks an open MR after every push to its base: a failed
          // newest read, or one that proves neither a conflict nor a clean
          // merge, is not contrary proof.
          if (change === 'unproved') await h.read({ detailed_merge_status: 'checking', has_conflicts: false });
          if (change === 'failed') await h.read({}, 503);
          if (change === 'clean' || change === 'clean-then-unproved') await h.read({ detailed_merge_status: 'mergeable', has_conflicts: false });
          // Approval rules block the merge button, not the merge: still clean.
          if (change === 'clean-behind-approval') {
            await h.read({ detailed_merge_status: 'not_approved', merge_status: 'can_be_merged', has_conflicts: false });
          }
          if (change === 'clean-then-unproved') { await h.read({ detailed_merge_status: 'checking', has_conflicts: false }); await h.read({}, 503); }
          if (change === 'head') await h.read({ sha: 'b'.repeat(40) });
          if (change === 'mr') {
            const mr8 = `https://${HOST}/${PROJECT}/-/merge_requests/8`;
            h.ledger.setJobPr(JOB, mr8); await h.read({ iid: 8, web_url: mr8 });
          }
          if (change === 'hold') h.ledger.recordDecision({ subject: `job:${JOB}`, decision: 'hold', covers: ['pr-conflict'],
            reason: 'fixture hold after intent', by: 'silas', basisFingerprint: `pr-conflict:${h.head}` });
          release();
          if (server === null) await h.ops.drain();
          else await vi.waitFor(() => expect(h.ledger.listJobAdmissions(JOB)).toEqual([]), { timeout: 10_000 });
          if (change === 'unchanged' || change === 'unproved' || change === 'failed') {
            expect(h.prompts, `${writer}/${change}`).toHaveLength(1);
            expect(sent(h)?.payload, `${writer}/${change}`).toMatchObject({ blocker_fingerprint: `pr-conflict:${h.head}`,
              conflict_pr_url: MR_URL, conflict_episode_start_seq: String(offered.gitlabEpisodeStartSeq) });
            // It burns no attempt toward the episode's two-failure cutoff.
            expect(h.ledger.getDirective(request.requestId), `${writer}/${change}`).toMatchObject({ state: 'settled', failReason: null });
            expect(h.ledger.listPendingDirectives({ jobId: JOB, states: ['failed'] }), `${writer}/${change}`).toEqual([]);
          } else {
            expect(h.prompts, `${writer}/${change}`).toEqual([]);
            expect(sent(h), `${writer}/${change}`).toBeNull();
            expect(h.ledger.getDirective(request.requestId)?.admissionSeq, `${writer}/${change}`).toBeNull();
          }
          // The deterministic writer fails a refused request by name; the
          // modeled one defers it for reconciliation.
          if ((change === 'clean-then-unproved' || change === 'clean-behind-approval') && writer === 'deterministic') {
            expect(h.ledger.getDirective(request.requestId)?.failReason, `${writer}/${change}`)
              .toContain(`the newest decisive GitLab read of ${MR_URL} proves the MR has no conflict`);
          }
        } finally {
          release(); await h.ops.drain(); if (server !== null) await server.close();
        }
      }
    }
  });

  it('rechecks the same binding and hold after a later retry wait and on a deferred pre-prompt continuation', async () => {
    for (const writer of ['deterministic', 'modeled'] as const) {
      const h = await fixture(); await h.read();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let entered = false;
      h.onRetry(async () => { entered = true; await gate; return 'none'; });
      const server = writer === 'modeled' ? await modeledServer(h) : null;
      try {
        if (server === null) await h.ops.sendDirective({ jobId: JOB, ruleId: 'pr-conflict-rebase', directive: 'Integrate the base.',
          blockerFingerprint: `pr-conflict:${h.head}`, conflictPrUrl: MR_URL });
        else expect((await server.post(ask(h.head, 'retry-wait'))).status).toBe(202);
        await vi.waitFor(() => expect(entered).toBe(true), { timeout: 10_000 });
        const request = intents(h)[0]!;
        const hold = h.ledger.recordDecision({ subject: `job:${JOB}`, decision: 'hold', covers: ['pr-conflict'],
          reason: 'fixture hold during retry wait', by: 'silas', basisFingerprint: `pr-conflict:${h.head}` });
        release();
        if (server === null) await h.ops.drain();
        else await vi.waitFor(() => expect(h.ledger.listJobAdmissions(JOB)).toEqual([]), { timeout: 10_000 });
        expect(h.prompts).toEqual([]); expect(sent(h)).toBeNull();
        expect(h.ledger.hasDirectiveDispatchDeferral(request.requestId)).toBe(true);
        h.onRetry(async () => 'none');
        const progress = new DirectiveProgressService({ ...nativeSeams, ledger: h.ledger, worktrees: h.worktrees,
          registry: h.registry, signal: new AbortController().signal, retrySettlement: h.retrySettlement });
        try {
          const previous = h.ledger.latestJobEventByRequestId(JOB, 'silas.directive-dispatch-deferred', request.requestId)!;
          progress.reconsider(); await progress.settled();
          expect(h.ledger.latestJobEventByRequestId(JOB, 'silas.directive-dispatch-deferred', request.requestId)!.seq).toBeGreaterThan(previous.seq);
          expect(h.prompts).toEqual([]); expect(sent(h)).toBeNull();
          h.ledger.clearDecision({ id: hold.id, by: 'silas', reason: 'fixture hold released' });
          // A newest read that proves neither a conflict nor a clean merge,
          // then a failed one, is not contrary proof: the continuation is
          // admitted in the episode it was accepted for.
          await h.read({ detailed_merge_status: 'checking', has_conflicts: false });
          await h.read({}, 503);
          progress.reconsider(); await progress.settled();
          expect(h.prompts, writer).toHaveLength(1);
          expect(sent(h)?.payload, writer).toMatchObject({ blocker_fingerprint: `pr-conflict:${h.head}`, conflict_pr_url: MR_URL,
            conflict_episode_start_seq: String(JSON.parse(request.payload).gitlab_conflict.episodeStartSeq) });
        } finally { await progress.dispose(); }
      } finally { release(); await h.ops.drain(); if (server !== null) await server.close(); }
    }
  });

  it('scopes same-head receipts, failures and request replay to the accepted MR episode', async () => {
    const h = await fixture();
    const mr8 = `https://${HOST}/${PROJECT}/-/merge_requests/8`;
    h.ledger.setJobPr(JOB, mr8); await h.read({ iid: 8, web_url: mr8 });
    const first8 = h.ledger.latestJobEvent(JOB, GITLAB_MR_OBSERVED_EVENT)!;
    h.ledger.setJobPr(JOB, MR_URL); await h.read();
    const first7 = (await h.digest()).conflictingPrs[0]!.gitlabEpisodeStartSeq!;
    const server = await modeledServer(h);
    try {
      const old = ask(h.head, 'mr7-request');
      expect((await server.post(old)).status).toBe(202);
      await vi.waitFor(() => expect(h.ledger.getDirective('mr7-request')?.state).toBe('settled'), { timeout: 10_000 });
      expect(sent(h)!.seq).toBeGreaterThan(first8.seq);
      expect(sent(h)?.payload).toMatchObject({ blocker_fingerprint: `pr-conflict:${h.head}`,
        conflict_pr_url: MR_URL, conflict_episode_start_seq: String(first7) });
      for (const index of [1, 2]) {
        const bound = h.ledger.beginDirectiveIntent({ jobId: JOB, requestId: `mr7-failure-${index}`, directive: `failed ${index}`,
          blockerFingerprint: `pr-conflict:${h.head}`, holder: 'silas-ops', sourceContext: { ruleId: 'pr-conflict-rebase' },
          gitlabConflict: { prUrl: MR_URL, episodeStartSeq: first7 } }).record;
        h.ledger.failDirective({ requestId: bound.requestId, reason: 'fixture no-effect failure' });
        const legacy = h.ledger.beginDirectiveIntent({ jobId: JOB, requestId: `legacy-failure-${index}`, directive: `legacy ${index}`,
          blockerFingerprint: `pr-conflict:${h.head}`, holder: 'silas-ops', sourceContext: { ruleId: 'pr-conflict-rebase' } }).record;
        h.ledger.failDirective({ requestId: legacy.requestId, reason: 'fixture ambiguous legacy failure' });
      }
      h.ledger.setJobPr(JOB, mr8); await h.read({ iid: 8, web_url: mr8 });
      const offer = await h.digest();
      expect(offer.conflictingPrs).toMatchObject([{ prUrl: mr8, headSha: h.head, firstSeenAt: first8.ts, gitlabEpisodeStartSeq: first8.seq }]);
      expect((await server.get('mr7-request')).body).toMatchObject({ request_id: 'mr7-request', state: 'settled' });
      expect((await server.post(old)).body).toMatchObject({ request_id: 'mr7-request', replay: true });
      expect((await server.post({ ...old, conflict_pr_url: `${MR_URL}?display=compact#notes` })).body).toMatchObject({ replay: true });
      expect((await server.post({ ...old, conflict_pr_url: mr8 })).status).toBe(409);
      expect(h.prompts).toHaveLength(1);
      expect((await run(h, offer)).enforced).toBe(1);
      await h.ops.drain();
      expect(h.prompts).toHaveLength(2);
      expect(sent(h)?.payload).toMatchObject({ blocker_fingerprint: `pr-conflict:${h.head}`,
        conflict_pr_url: mr8, conflict_episode_start_seq: String(first8.seq) });
    } finally { await server.close(); }
  });

  it('keeps the existing same-head failure cutoff at both GitLab intent boundaries', async () => {
    const h = await fixture(); await h.read();
    const episodeStartSeq = (await h.digest()).conflictingPrs[0]!.gitlabEpisodeStartSeq!;
    for (const index of [1, 2]) {
      const record = h.ledger.beginDirectiveIntent({ jobId: JOB, requestId: `failed-${index}`, directive: `prior repair ${index}`,
        blockerFingerprint: `pr-conflict:${h.head}`, holder: 'silas-ops',
        sourceContext: { ruleId: 'pr-conflict-rebase' }, gitlabConflict: { prUrl: MR_URL, episodeStartSeq } }).record;
      h.ledger.failDirective({ requestId: record.requestId, reason: 'proven no-effect fixture failure' });
    }
    await expect(h.ops.sendDirective({ jobId: JOB, ruleId: 'pr-conflict-rebase', directive: 'x',
      blockerFingerprint: `pr-conflict:${h.head}`, conflictPrUrl: MR_URL })).rejects.toThrow(/already failed/);
    const server = await modeledServer(h);
    try {
      const refused = await server.post(ask(h.head, 'failure-cutoff'));
      expect(refused).toMatchObject({ status: 409, body: { error: 'lane_fenced' } });
      expect(refused.body['detail']).toContain('already failed 2 times');
    } finally { await server.close(); }
    expect(h.ledger.getDirective('failure-cutoff')).toBeNull(); expect(h.prompts).toEqual([]); expect(sent(h)).toBeNull();
  });

  it('preserves off/dry-run, verification and decision hold fences for GitLab conflict writers', async () => {
    const h = await fixture(); await h.read(); const digest = await h.digest();
    expect((await run(h, digest, h.ops, 'off')).decisions).toBe(0);
    expect((await run(h, digest, h.ops, 'dry-run')).enforced).toBe(0);
    expect(intents(h)).toEqual([]); expect(h.prompts).toEqual([]);
    h.ledger.appendCustomEvent({ kind: 'verification.started', jobId: JOB, payload: { run_id: 'v1', scope: 'full' } });
    await expect(h.ops.sendDirective({ jobId: JOB, ruleId: 'pr-conflict-rebase', directive: 'x', blockerFingerprint: `pr-conflict:${h.head}`, conflictPrUrl: MR_URL })).rejects.toThrow(/verification/);
    expect((await h.digest()).conflictingPrs).toEqual([]);
    const verifyingServer = await modeledServer(h);
    try {
      expect((await verifyingServer.post(ask(h.head, 'verifying')))).toMatchObject({ status: 409,
        body: { error: 'lane_fenced', detail: 'a verification run is in flight on this lane' } });
    } finally { await verifyingServer.close(); }
    h.ledger.appendCustomEvent({ kind: 'verification.completed', jobId: JOB, payload: { run_id: 'v1', scope: 'full' } });
    h.ledger.recordDecision({ subject: `job:${JOB}`, decision: 'hold', covers: ['pr-conflict'], reason: 'fixture hold', by: 'silas', basisFingerprint: `pr-conflict:${h.head}` });
    await expect(h.ops.sendDirective({ jobId: JOB, ruleId: 'pr-conflict-rebase', directive: 'x', blockerFingerprint: `pr-conflict:${h.head}`, conflictPrUrl: MR_URL })).rejects.toThrow(/active decision/);
    const server = await modeledServer(h);
    try { expect((await server.post(ask(h.head, 'held'))).status).toBe(409); } finally { await server.close(); }
    expect(intents(h)).toEqual([]); expect(h.prompts).toEqual([]);
  });

  it('a GitHub-linked lane keeps the GitHub cursor and its tagged HTTP ask is admitted, whatever the link form', async () => {
    for (const link of [GITHUB_URL, `${GITHUB_URL}/files`, GITHUB_URL.replace('https://', 'http://')]) {
      const h = await fixture(false);
      h.ledger.setJobPr(JOB, link);
      h.ledger.appendCustomEvent({ kind: BRANCH_STATE_EVENT, jobId: JOB, payload: githubCursor(h.head) });
      expect((await h.digest()).conflictingPrs, link).toMatchObject([{ prUrl: GITHUB_URL, headSha: h.head }]);
      const server = await modeledServer(h);
      try {
        const requestId = `github-${link.length}`;
        const result = await server.post({ ...ask(h.head, requestId), conflict_pr_url: undefined });
        expect(result.status, link).toBe(202);
        await vi.waitFor(() => expect(h.ledger.getDirective(requestId)?.state).toBe('settled'), { timeout: 10_000 });
        expect(h.prompts, link).toHaveLength(1);
        const payload = sent(h)?.payload as Record<string, unknown>;
        expect(payload, link).toMatchObject({ rule_id: 'pr-conflict-rebase', blocker_fingerprint: `pr-conflict:${h.head}` });
        expect(payload['conflict_pr_url'], link).toBeUndefined();
      } finally { await server.close(); }
    }
  });
});
